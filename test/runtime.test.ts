import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { creditsProblem } from "../src/acp.ts";
import { FALLBACK, parseModels, toPiModel } from "../src/models.ts";
import { AgyRuntime, httpStatus, powerShellEnv } from "../src/runtime.ts";
import { chain, escapeSlash, startsWith } from "../src/transcript.ts";

const fake = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
chmodSync(fake, 0o755);
const model = { ...toPiModel({ id: "fake-model", name: "Fake", levels: ["low", "high"] }) };
const send = { name: "send", description: "Say something.", parameters: { type: "object", properties: { to: { type: "string" }, text: { type: "string" } } } };
const system = (): Message => ({ role: "system", content: "You are a test bot.", toolsAdded: [send], timestamp: 1 });
const user = (text: string): Message => ({ role: "user", content: text, timestamp: Date.now() });

let home: string;
let logFile: string;
let runtimes: AgyRuntime[] = [];
const realHome = process.env.HOME;

function runtime(options: { retryLimitMs?: number } = {}): AgyRuntime {
  const created = new AgyRuntime({ log: () => {}, ...options });
  runtimes.push(created);
  return created;
}

function events(): { method?: string; params?: { prompt?: { text?: string }[]; sessionId?: string }; toolResult?: string }[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function answer(agy: AgyRuntime, messages: Message[], options: Record<string, unknown> = {}): Promise<AssistantMessage> {
  const stream = agy.stream(model, { messages } as unknown as TranscriptContext, { sessionId: "s1", reasoning: "high", ...options });
  return stream.result();
}

function resultFor(message: AssistantMessage, text: string): Message[] {
  return message.content.flatMap((part) =>
    part.type === "toolCall" ? [{ role: "toolResult", toolCallId: part.id, toolName: part.name, content: [{ type: "text", text }], isError: false, timestamp: Date.now() } as Message] : [],
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pi-agy-test-"));
  logFile = join(home, "agy.log");
  process.env.PI_AGY_HOME = home;
  process.env.FAKE_AGY_LOG = logFile;
  // agy's own folder (its settings, its log) in the test's folder.
  process.env.HOME = home;
  delete process.env.FAKE_AGY_NO_LOG_FILE;
  writeFileSync(join(home, "settings.json"), JSON.stringify({ command: fake }));
});

afterEach(() => {
  for (const each of runtimes) each.cleanup();
  runtimes = [];
  process.env.HOME = realHome;
});

describe("one AGY turn for one run of pi", () => {
  it("parks a host tool call, and the end of pi's request does not cancel the turn", async () => {
    const agy = runtime();
    const messages = [system(), user('call send {"to":"x","text":"hi"}\nsay done')];
    const controller = new AbortController();
    const first = await answer(agy, messages, { signal: controller.signal });
    expect(first.stopReason).toBe("toolUse");
    expect(first.content.find((part) => part.type === "toolCall")).toMatchObject({ name: "send", arguments: { to: "x", text: "hi" } });
    // pi-durable ends every request's signal once the request is done.
    controller.abort(new Error("Task 4 invocation has ended"));
    await new Promise((done) => setTimeout(done, 100));
    messages.push(first, ...resultFor(first, "sent: m1"));
    const second = await answer(agy, messages);
    expect(second.stopReason).toBe("stop");
    expect(second.content).toContainEqual(expect.objectContaining({ type: "text", text: "done" }));
    const log = events();
    expect(log.filter((entry) => entry.method === "session/prompt")).toHaveLength(1);
    expect(log.some((entry) => entry.method === "session/cancel")).toBe(false);
    expect(log.some((entry) => entry.toolResult === "send")).toBe(true);
  });

  it("cancels AGY's turn when pi aborts a request that still runs", async () => {
    const agy = runtime();
    const controller = new AbortController();
    const pending = answer(agy, [system(), user("sleep 3000\nsay late")], { signal: controller.signal });
    setTimeout(() => controller.abort(), 1500);
    const message = await pending;
    expect(message.stopReason).toBe("aborted");
    expect(events().some((entry) => entry.method === "session/cancel")).toBe(true);
  });

  it("steers the turn with new messages before the waiting call gets its result", async () => {
    const agy = runtime();
    const messages = [system(), user('call send {"to":"x","text":"one"}\nsay first')];
    const first = await answer(agy, messages);
    messages.push(first, ...resultFor(first, "sent"), user("say steered"));
    const second = await answer(agy, messages);
    expect(second.stopReason).toBe("stop");
    const log = events();
    const prompts = log.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.entry.params?.prompt?.[0]?.text).toBe("say steered");
    const result = log.findIndex((entry) => entry.toolResult === "send");
    expect(prompts[1]!.index).toBeLessThan(result);
  });
});

describe("aborts and retries", () => {
  it("ends at once, and sends nothing, when pi aborts the request before it starts", async () => {
    const agy = runtime();
    const controller = new AbortController();
    controller.abort();
    const message = await answer(agy, [system(), user("say hi")], { signal: controller.signal });
    expect(message.stopReason).toBe("aborted");
    expect(events().some((entry) => entry.method === "session/prompt")).toBe(false);
  });

  it("does not start over when pi asks again for an answer a crash kept it from keeping", async () => {
    const messages = [system(), user("say one")];
    await answer(runtime(), messages);
    for (const each of runtimes) each.cleanup();
    // pi did not keep the answer: it asks with the same messages.
    const again = await answer(runtime(), messages);
    expect(again.stopReason).toBe("stop");
    const log = events();
    expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(1);
    expect(log.filter((entry) => entry.method === "session/prompt").at(-1)?.params?.prompt?.[0]?.text).toMatch(/did not get your last answer/);
  });
});

describe("sessions", () => {
  it("resumes the AGY session after a restart, and sends only what AGY has not seen", async () => {
    const messages = [system(), user("say one")];
    const first = await answer(runtime(), messages);
    expect(first.stopReason).toBe("stop");
    for (const each of runtimes) each.cleanup();
    messages.push(first, user("say two"));
    const second = await answer(runtime(), messages);
    expect(second.stopReason).toBe("stop");
    const log = events();
    expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(1);
    const resume = log.find((entry) => entry.method === "session/resume");
    expect(resume?.params?.sessionId).toBe("fake-1");
    expect(log.filter((entry) => entry.method === "session/prompt").at(-1)?.params?.prompt?.map((block) => block.text)).toEqual(["say two"]);
  });

  it("gives a rewritten conversation a new session with the whole history", async () => {
    const agy = runtime();
    const messages = [system(), user("say one")];
    const first = await answer(agy, messages);
    const rewritten = [system(), user("say one, rewritten"), first, user("say two")];
    const second = await answer(agy, rewritten);
    expect(second.stopReason).toBe("stop");
    const log = events();
    expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(2);
    const prompt = log.filter((entry) => entry.method === "session/prompt").at(-1)?.params?.prompt ?? [];
    expect(prompt[0]?.text).toContain("<conversation_history>");
    expect(prompt[0]?.text).toContain("say one, rewritten");
    expect(prompt.at(-1)?.text).toBe("say two");
  });

  it("answers a request without host tools, such as a summary for compaction, in a session of its own, closed after", async () => {
    const agy = runtime();
    const message = await answer(agy, [{ role: "system", content: "Summarize.", timestamp: 1 }, user("say summary")]);
    expect(message.stopReason).toBe("stop");
    // The session closes right after the answer.
    await new Promise((done) => setTimeout(done, 300));
    const log = events();
    expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(1);
    expect(log.some((entry) => entry.method === "session/close")).toBe(true);
    expect((log.find((entry) => entry.method === "session/new")?.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } })._meta?.antigravity?.systemPrompt?.append).toMatch(/your own tools for files and commands are off/);
  });

  it("keeps a fork of the same session ID apart from the conversation it came from", async () => {
    const agy = runtime();
    const messages = [system(), user("say one")];
    await answer(agy, messages, { toolEnvironment: { conversation: "1" } });
    await answer(agy, [...messages, user("say fork")], { toolEnvironment: { conversation: "7" } });
    expect(events().filter((entry) => entry.method === "session/new")).toHaveLength(2);
  });

  it("replaces the process on reset and resumes the conversation in the new one", async () => {
    const agy = runtime();
    const messages = [system(), user("say one")];
    const first = await answer(agy, messages);
    await agy.resetProcess();
    messages.push(first, user("say two"));
    const second = await answer(agy, messages);
    expect(second.stopReason).toBe("stop");
    const log = events();
    expect(log.filter((entry) => entry.method === "initialize")).toHaveLength(2);
    expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(1);
    expect(log.find((entry) => entry.method === "session/resume")?.params?.sessionId).toBe("fake-1");
    expect(log.filter((entry) => entry.method === "session/prompt").at(-1)?.params?.prompt?.map((block) => block.text)).toEqual(["say two"]);
  });

  it("ends a reply in progress on reset with an error pi retries, and the retry resumes the session", async () => {
    const agy = runtime();
    const messages = [system(), user("sleep 3000\nsay late")];
    const pending = answer(agy, messages);
    await vi.waitFor(() => expect(events().some((entry) => entry.method === "session/prompt")).toBe(true), 5000);
    await agy.resetProcess();
    const cut = await pending;
    expect(cut.stopReason).toBe("error");
    expect(isRetryableAssistantError(cut)).toBe(true);
    const again = await answer(agy, messages);
    expect(again.stopReason).toBe("stop");
    const log = events();
    expect(log.filter((entry) => entry.method === "session/new")).toHaveLength(1);
    expect(log.find((entry) => entry.method === "session/resume")?.params?.sessionId).toBe("fake-1");
  });
});

describe("Google's HTTP 429", () => {
  it("stops a turn whose model request agy keeps retrying on HTTP 429, with an error pi does not retry", async () => {
    const agy = runtime({ retryLimitMs: 1_000 });
    const message = await answer(agy, [system(), user("fail429 40 200\nsay late")]);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(/HTTP 429/);
    expect(message.errorMessage).toMatch(/quota is used up.*refused this request/);
    expect(isRetryableAssistantError(message)).toBe(false);
    expect(message.content).not.toContainEqual(expect.objectContaining({ type: "text", text: "late" }));
    expect(events().some((entry) => entry.method === "session/cancel")).toBe(true);
    // agy's log is in agy's own log folder, where the error says.
    const logs = readdirSync(join(home, ".gemini", "antigravity-cli", "log"));
    expect(logs).toHaveLength(1);
    expect(message.errorMessage).toContain(logs[0]);
  });

  it("lets a turn be when agy's retries end in an answer", async () => {
    const agy = runtime({ retryLimitMs: 1_000 });
    const message = await answer(agy, [system(), user("fail429 3 200\nsay fine")]);
    expect(message.stopReason).toBe("stop");
    expect(message.content).toContainEqual(expect.objectContaining({ type: "text", text: "fine" }));
  });

  it("stops the turn whose request gets the 429s, not another turn that waits for the model meanwhile", async () => {
    const agy = runtime({ retryLimitMs: 1_000 });
    const quiet = answer(agy, [system(), user("sleep 2500\nsay done")], { sessionId: "quiet" });
    await new Promise((done) => setTimeout(done, 300));
    const refused = await answer(agy, [system(), user("fail429 40 200\nsay late")], { sessionId: "refused" });
    expect(refused.stopReason).toBe("error");
    const other = await quiet;
    expect(other.stopReason).toBe("stop");
    expect(other.content).toContainEqual(expect.objectContaining({ type: "text", text: "done" }));
  });

  it("runs an agy without --log-file as before", async () => {
    process.env.FAKE_AGY_NO_LOG_FILE = "1";
    const message = await answer(runtime({ retryLimitMs: 1_000 }), [system(), user("say hi")]);
    expect(message.stopReason).toBe("stop");
    expect(existsSync(join(home, ".gemini", "antigravity-cli", "log"))).toBe(false);
  });
});

describe("Google's HTTP 503 and other server errors", () => {
  it("stops a turn whose model request agy keeps retrying on HTTP 503, with Google's answer, for pi's retry rules", async () => {
    const agy = runtime({ retryLimitMs: 1_000 });
    const message = await answer(agy, [system(), user("say working\nfail503 40 200\nsay late")]);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(/^Google answered HTTP 503, a server error, to AGY's model requests for \d+ s \(\d+ attempts\), so pi-agy stopped the turn/);
    expect(message.errorMessage).toContain("No capacity available for model fake-model-high on the server");
    expect(message.errorMessage).not.toMatch(/quota/i);
    // A 503 is Google's state now, not this request's fault: pi's rules let the host try again later.
    expect(isRetryableAssistantError(message)).toBe(true);
    expect(message.content).toContainEqual(expect.objectContaining({ type: "text", text: "working" }));
    expect(message.content).not.toContainEqual(expect.objectContaining({ type: "text", text: "late" }));
    expect(events().some((entry) => entry.method === "session/cancel")).toBe(true);
    expect(message.errorMessage).toContain(readdirSync(join(home, ".gemini", "antigravity-cli", "log"))[0]);
  });

  it("lets a turn be when agy's retries end in an answer", async () => {
    const message = await answer(runtime({ retryLimitMs: 1_000 }), [system(), user("fail503 3 200\nsay fine")]);
    expect(message.stopReason).toBe("stop");
    expect(message.content).toContainEqual(expect.objectContaining({ type: "text", text: "fine" }));
  });

  // In these, each run of one answer spans 1 s of attempts, read up to 0.5 s late: under the limit of 2 s. Counted
  // together, they would pass it.
  it("counts the time of one request's 503s and 429s apart", async () => {
    const message = await answer(runtime({ retryLimitMs: 2_000 }), [system(), user("fail503 3 500\nfail429 3 500\nsay fine")]);
    expect(message.stopReason).toBe("stop");
  });

  it("counts each request of a session on its own", async () => {
    // Two requests of one session on one thread of agy's log, with no news between them: the second starts again at attempt 1.
    const message = await answer(runtime({ retryLimitMs: 2_000 }), [system(), user("fail503 3 500\nsleep 1\nfail503 3 500\nsay fine")]);
    expect(message.stopReason).toBe("stop");
  });

  it("starts the count again after another failure, such as a network error", async () => {
    const message = await answer(runtime({ retryLimitMs: 2_000 }), [system(), user("fail429 3 500\nfail000 3 500\nfail429 3 500\nsay fine")]);
    expect(message.stopReason).toBe("stop");
  });

  it("gives a server error that pi knows by no number to pi's retry rules too", async () => {
    const message = await answer(runtime({ retryLimitMs: 1_000 }), [system(), user("fail507 40 200\nsay late")]);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(/^Google answered HTTP 507, a server error/);
    expect(isRetryableAssistantError(message)).toBe(true);
  });

  it("reads Google's status in agy's words", () => {
    expect(httpStatus("transport error (Unavailable, HTTP 503): No capacity available for model m on the server: UNAVAILABLE (code 503): No capacity")).toBe(503);
    expect(httpStatus("Error 503, Message: No capacity available for model m on the server, Status: UNAVAILABLE, Details: []")).toBe(503);
    expect(httpStatus("transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).")).toBe(429);
    expect(httpStatus("RESOURCE_EXHAUSTED: Resource has been exhausted")).toBe(429);
    expect(httpStatus("INTERNAL (code 500): Internal error encountered.")).toBe(500);
    expect(httpStatus("read tcp 10.0.0.2:51234->142.250.1.1:443: read: connection reset by peer")).toBeUndefined();
  });
});

describe("AGY's report of a failed turn", () => {
  it("is the request's error, not the model's answer", async () => {
    const message = await answer(runtime(), [
      system(),
      user("say working\nnotice agent executor error: generating and executing: Error 503, Message: No capacity available for model fake on the server, Status: UNAVAILABLE, Details: []"),
    ]);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe(
      "AGY ended the turn with an error: agent executor error: generating and executing: Error 503, Message: No capacity available for model fake on the server, Status: UNAVAILABLE, Details: []",
    );
    expect(isRetryableAssistantError(message)).toBe(true);
    expect(message.content).toContainEqual(expect.objectContaining({ type: "text", text: "working" }));
    expect(JSON.stringify(message.content)).not.toContain("⚠");
    expect(message.usage.output).toBe(5);
  });

  it("is an error by its form alone when agy has no log to ask", async () => {
    process.env.FAKE_AGY_NO_LOG_FILE = "1";
    const message = await answer(runtime(), [system(), user("notice failed to construct executor: plan model not specified; you must specify a valid model")]);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe("AGY ended the turn with an error: failed to construct executor: plan model not specified; you must specify a valid model");
  });

  it("is the model's text when agy's log has no such error", async () => {
    const message = await answer(runtime(), [system(), user("say Done.\nwarn Back up your files first.")]);
    expect(message.stopReason).toBe("stop");
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    expect(text).toBe("Done.\n⚠ Back up your files first.\n");
  });

  it("is the model's text when the turn ends for another reason", async () => {
    const message = await answer(runtime(), [system(), user("notice careful\nstopreason max_tokens")]);
    expect(message.stopReason).toBe("length");
    expect(message.content).toContainEqual(expect.objectContaining({ type: "text", text: "\n⚠ careful\n" }));
  });

  it("keeps a used-up quota final", async () => {
    const message = await answer(runtime(), [system(), user("notice Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h33m33s.")]);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(/^AGY quota exceeded: .*Individual quota reached/);
    expect(isRetryableAssistantError(message)).toBe(false);
  });

  it("is the model's text when more follows it", async () => {
    const message = await answer(runtime(), [system(), user("notice careful\nsay done")]);
    expect(message.stopReason).toBe("stop");
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    expect(text).toBe("\n⚠ careful\ndone");
  });

  it("ends the request that brings a tool's result when the turn then fails", async () => {
    const agy = runtime();
    const first = await answer(agy, [system(), user('call send {"to":"x","text":"hi"}\nnotice NOT_FOUND (code 404): Requested entity was not found.')]);
    expect(first.stopReason).toBe("toolUse");
    await new Promise((done) => setTimeout(done, 300));
    const next = await answer(agy, [system(), user('call send {"to":"x","text":"hi"}\nnotice NOT_FOUND (code 404): Requested entity was not found.'), first, ...resultFor(first, "sent")]);
    expect(next.stopReason).toBe("error");
    expect(next.errorMessage).toContain("NOT_FOUND (code 404)");
  });
});

describe("pi-agy's hooks", () => {
  async function hook(agy: AgyRuntime, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const run = readdirSync(join(home, "run"))[0]!;
    const { url, token } = JSON.parse(readFileSync(join(home, "run", run, "hook.json"), "utf8"));
    const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(input) });
    return (await response.json()) as Record<string, unknown>;
  }

  it("denies AGY's own tools what the host protects, and its agents unless they are on", async () => {
    const agy = runtime();
    const secrets = join(home, "secrets");
    mkdirSync(secrets);
    await answer(agy, [system(), user("say hi")], { toolEnvironment: { conversation: "1", protect: [secrets] } });
    const sessionId = events().find((entry) => entry.method === "session/prompt")?.params?.sessionId;
    const read = await hook(agy, { hookEventName: "PreToolUse", conversationId: sessionId, toolCall: { name: "read_file", args: { Path: join(secrets, "a.env") } } });
    expect(read.decision).toBe("deny");
    const command = await hook(agy, { hookEventName: "PreToolUse", conversationId: sessionId, toolCall: { name: "run_command", args: { CommandLine: `cat ${secrets}/a.env` } } });
    expect(command.decision).toBe("deny");
    const other = await hook(agy, { hookEventName: "PreToolUse", conversationId: sessionId, toolCall: { name: "read_file", args: { Path: join(home, "settings.json") } } });
    expect(other.decision).toBe("auto_approve");
    const agent = await hook(agy, { hookEventName: "PreToolUse", conversationId: sessionId, toolCall: { name: "invoke_subagent", args: {} } });
    expect(agent.decision).toBe("deny");
    const question = await hook(agy, { hookEventName: "PreToolUse", conversationId: sessionId, toolCall: { name: "ask_question", args: {} } });
    expect(question.decision).toBe("deny");
  });

  it("gives a conversation the host's own tools, and denies AGY's, when the host says native: false", async () => {
    const agy = runtime();
    const withBash: Message = { role: "system", content: "You are a test bot.", toolsAdded: [send, { ...send, name: "bash" }], timestamp: 1 };
    await answer(agy, [withBash, user("say hi")], { toolEnvironment: { conversation: "9", native: false } });
    const sessionId = events().find((entry) => entry.method === "session/prompt")?.params?.sessionId;
    const command = await hook(agy, { hookEventName: "PreToolUse", conversationId: sessionId, toolCall: { name: "run_command", args: { CommandLine: "ls" } } });
    expect(command.decision).toBe("deny");
    expect(command.reason).toContain("mcp_pi_");
  });

  it("masks known secrets in the output of AGY's commands", async () => {
    const agy = runtime();
    await answer(agy, [system(), user("say hi")], { toolEnvironment: { conversation: "1", mask: (text: string) => text.replaceAll("hunter2-secret", "[secret]") } });
    const sessionId = events().find((entry) => entry.method === "session/prompt")?.params?.sessionId;
    const artifacts = join(home, "brain");
    mkdirSync(join(artifacts, ".system_generated", "steps", "3"), { recursive: true });
    writeFileSync(join(artifacts, ".system_generated", "steps", "3", "output.txt"), "Command output:\nhunter2-secret\n");
    const masked = await hook(agy, { hookEventName: "PostToolUse", conversationId: sessionId, stepIdx: 3, artifactDirectoryPath: artifacts, toolCall: { name: "run_command", args: {} } });
    expect(masked.overwriteResult).toBe("Command output:\n[secret]\n");
    writeFileSync(join(artifacts, ".system_generated", "steps", "3", "output.txt"), "nothing secret\n");
    expect(await hook(agy, { hookEventName: "PostToolUse", conversationId: sessionId, stepIdx: 3, artifactDirectoryPath: artifacts, toolCall: { name: "run_command", args: {} } })).toEqual({});
  });
});

describe("small parts", () => {
  it("refuses to run with AI credits on", () => {
    const file = join(home, "agy-settings.json");
    writeFileSync(file, JSON.stringify({ useG1Credits: true }));
    expect(creditsProblem(file)).toMatch(/AI credits are on/);
    writeFileSync(file, JSON.stringify({ useG1Credits: false }));
    expect(creditsProblem(file)).toBeUndefined();
    expect(creditsProblem(join(home, "missing.json"))).toBeUndefined();
  });

  it("reads AGY's model list as one model per AGY model, with its thinking levels", () => {
    const models = parseModels("gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n");
    expect(models).toEqual([
      { id: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "high", "xhigh"] },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", levels: [] },
    ]);
    const neon = toPiModel(FALLBACK[0]!);
    expect(neon.thinkingLevelMap).toMatchObject({ off: null, minimal: null, low: "low", xhigh: "xhigh", max: null });
  });

  it("gives a Windows command its session's environment in PowerShell", () => {
    const base = { Path: "C:\\Windows", POTS_HOME: "C:\\h", DISPLAY: ":0", BASH_ENV: "x" };
    expect(powerShellEnv(base, { PATH: "C:\\h\\bin;C:\\Windows", POTS_HOME: "C:\\h", POTS_BOT: "a'b" })).toBe(
      "Remove-Item Env:DISPLAY -ErrorAction SilentlyContinue; $env:PATH = 'C:\\h\\bin;' + $env:PATH; $env:POTS_BOT = 'a''b'; ",
    );
    expect(powerShellEnv(base, { Path: "C:\\Windows", POTS_HOME: "C:\\h", DISPLAY: ":0" })).toBe("");
  });

  it("knows the start of a conversation AGY has seen", () => {
    const messages = [system(), user("a"), user("b")];
    const hashes = chain(messages);
    expect(startsWith(messages, 2, hashes[1]!)).toBe(true);
    expect(startsWith([system(), user("x"), user("b")], 2, hashes[1]!)).toBe(false);
    expect(escapeSlash("/usage")).toBe("\u200b/usage");
  });
});
