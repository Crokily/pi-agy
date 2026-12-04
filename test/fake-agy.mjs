#!/usr/bin/env node
// A scripted stand-in for `agy acp`, for pi-agy's tests: ACP over stdio, and calls of the host's MCP tools.
// A prompt's text names what the fake agent does, one step per line:
//   call <tool> <json args>   call a host tool over MCP and wait for its result
//   say <text>                send a message chunk
//   native <name>             report one of AGY's own tool calls
//   sleep <ms>
//   fail429 <count> <ms>      fail the model request with HTTP 429 <count> times, <ms> apart, as agy's log says (--log-file)
//   fail<status> <count> <ms> the same with another HTTP status, such as 503, Google's "No capacity available"; fail000:
//                             a network error. Consecutive fail lines are one request, whose attempts go on counting.
//   notice <text>             report a failed turn as agy acp does: the error in agy's log, and a message chunk
//                             "\n⚠ <text>\n"
//   warn <text>               the model's own words in that form, not in the log
//   stopreason <reason>       end the turn with this stopReason instead of end_turn
// Every request and notification it gets is appended to $FAKE_AGY_LOG as a JSON line.
// FAKE_AGY_NO_LOG_FILE=1: an agy without --log-file.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const noLogFile = Boolean(process.env.FAKE_AGY_NO_LOG_FILE);
if (process.argv.includes("--help")) {
  console.log(`Usage: agy acp [flags]\n\nFlags:\n  --disable-telemetry   If true, disable telemetry\n${noLogFile ? "" : "  --log-file            Override ACP log file path\n"}`);
  process.exit(0);
}
const logFlag = process.argv.indexOf("--log-file");
if (logFlag >= 0 && noLogFile) {
  console.error("Error: flags provided but not defined: -log-file");
  process.exit(1);
}
const agyLog = logFlag >= 0 ? process.argv[logFlag + 1] : undefined;
const glog = (thread, text, source = "run.go:308", level = "I") => {
  if (!agyLog) return;
  const now = new Date();
  const two = (value) => String(value).padStart(2, "0");
  appendFileSync(agyLog, `${level}${two(now.getMonth() + 1)}${two(now.getDate())} ${now.toTimeString().slice(0, 8)}.000000     ${thread} ${source}] ${text}\n`);
};
// What agy's log says of a failed attempt, by Google's status, as agy 1.5.21–1.5.23 wrote it.
const FAILURES = {
  429: ["run.go:308", "transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)."],
  503: ["machine_generate.go:596", "transport error (Unavailable, HTTP 503): No capacity available for model fake-model-high on the server: UNAVAILABLE (code 503): No capacity available for model fake-model-high on the server"],
  "000": ["machine_generate.go:596", 'Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": read tcp 10.0.0.2:51234->142.250.1.1:443: read: connection reset by peer'],
};
const failure = (status) => FAILURES[status] ?? ["machine_generate.go:596", `transport error (Unknown, HTTP ${status}): status ${status}: UNKNOWN (code ${status})`];
glog(1, "fake agy acp started");

const log = (entry) => process.env.FAKE_AGY_LOG && appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const sessions = new Map();
let nextSession = 1;

const models = ["fake-model-low", "fake-model-high"].map((modelId) => ({ modelId, name: modelId }));
const config = (model = "fake-model", level = "high") => [
  { id: "model", currentValue: model, options: [{ value: "fake-model" }] },
  { id: "thought_level", currentValue: level, options: [{ value: "low" }, { value: "high" }] },
];

async function mcp(session, method, params) {
  const server = session.mcp[0];
  const headers = Object.fromEntries((server.headers ?? []).map((header) => [header.name, header.value]));
  const post = async (body) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const text = await response.text();
    if (!text) return undefined;
    const data = text.includes("data:") ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5))).find((each) => each.result || each.error) : JSON.parse(text);
    if (data?.error) log({ mcpError: data.error });
    return data?.result;
  };
  await post({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "0" } } });
  return post({ id: Math.floor(Math.random() * 1e9), method, params });
}

async function run(session, prompt, turn) {
  const text = prompt.map((block) => block.text ?? "").join("\n");
  // agy logs a session's model requests on one thread; a request's attempts count from 1.
  let attempt = 0;
  for (const line of text.split("\n")) {
    if (turn.cancelled) return;
    const [verb, ...rest] = line.trim().split(" ");
    const failing = /^fail(\d{3})$/.exec(verb);
    if (!failing) attempt = 0;
    if (verb === "say") update(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: rest.join(" ") } });
    else if (verb === "notice" || verb === "warn") {
      if (verb === "notice") glog(session.thread, rest.join(" "), "errorreport.go:282", "E");
      update(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n⚠ ${rest.join(" ")}\n` } });
    } else if (verb === "stopreason") turn.stopReason = rest[0];
    else if (verb === "sleep") await new Promise((done) => setTimeout(done, Number(rest[0])));
    else if (failing) {
      const [source, error] = failure(failing[1]);
      for (let count = 0; count < Number(rest[0]) && !turn.cancelled; count++) {
        glog(session.thread, `Run: attempt ${++attempt} failed (${error}), retrying in ${rest[1]}ms`, source);
        await new Promise((done) => setTimeout(done, Number(rest[1])));
      }
    }
    else if (verb === "native") {
      update(session.id, { sessionUpdate: "tool_call", toolCallId: `n${Math.random()}`, name: rest[0], title: rest[0], status: "in_progress", rawInput: { x: 1 } });
    } else if (verb === "call") {
      const [tool, ...json] = rest;
      update(session.id, { sessionUpdate: "tool_call", toolCallId: `c${Math.random()}`, name: `mcp_pi_${tool}`, status: "in_progress" });
      const result = await mcp(session, "tools/call", { name: tool, arguments: JSON.parse(json.join(" ") || "{}") });
      log({ toolResult: tool, result });
    }
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const message = JSON.parse(line);
  log({ method: message.method, params: message.params });
  const reply = (result) => send({ id: message.id, result });
  switch (message.method) {
    case "initialize":
      return reply({ protocolVersion: 1, agentInfo: { name: "fake", version: "0.0.1" }, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
    case "session/new": {
      const id = `fake-${nextSession++}`;
      sessions.set(id, { id, mcp: message.params.mcpServers, turn: undefined, thread: 100 + nextSession });
      return reply({ sessionId: id, models: { availableModels: models }, configOptions: config() });
    }
    case "session/resume": {
      const id = message.params.sessionId;
      if (!id.startsWith("fake-")) return send({ id: message.id, error: { code: -32002, message: "not found" } });
      sessions.set(id, { id, mcp: message.params.mcpServers, turn: undefined, thread: 500 + Math.floor(Math.random() * 400) });
      return reply({ configOptions: config() });
    }
    case "session/set_config_option":
      return reply({ configOptions: config(String(message.params.value).replace(/-(low|high)$/, ""), /-(low|high)$/.exec(String(message.params.value))?.[1] ?? "high") });
    case "session/close":
      return reply({});
    case "session/cancel": {
      const session = sessions.get(message.params.sessionId);
      if (session?.turn) session.turn.cancelled = true;
      return;
    }
    case "session/prompt": {
      const session = sessions.get(message.params.sessionId);
      const previous = session.turn;
      const turn = { cancelled: false, id: message.id, steered: false };
      if (previous && !previous.done) {
        // A prompt during a turn steers it: the earlier request ends, the turn goes on in this one.
        previous.steered = true;
        send({ id: previous.id, result: { stopReason: "end_turn" } });
        turn.parent = previous;
        session.turn = turn;
        await previous.running;
      }
      session.turn = turn;
      turn.running = run(session, message.params.prompt, turn);
      await turn.running;
      turn.done = true;
      if (turn.steered) return;
      update(session.id, { sessionUpdate: "usage_update", used: 1234, size: 100000 });
      return send({ id: message.id, result: { stopReason: turn.cancelled ? "cancelled" : (turn.stopReason ?? "end_turn"), usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 100 } } });
    }
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "unknown" } });
  }
});
