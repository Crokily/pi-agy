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
//   run <wait ms> <command>   run a shell command as agy does: when it still runs after the wait, it goes to the
//                             background, and the model is shown its newest 1,000 characters (handedOver in the log);
//                             ran in the log: all it printed, and how it ended
// Every request and notification it gets is appended to $FAKE_AGY_LOG as a JSON line, with this process's ID.
// SIGTERM, as agy 1.6.4: it says so in its log, ends every open turn with end_turn, refuses new requests, and exits a
// moment later with code 0.
// FAKE_AGY_NO_LOG_FILE=1: an agy without --log-file.
//
// The sign-in, with agy 1.6.1's words: `login --status`, `login --no-browser`, `acp --login`, `models` and `--help`. The
// account and the kind of its sign-in are in $FAKE_AGY_SIGN_IN ({ account, kind: "login" | "acp" }; no file: not signed
// in). The code "4/<name>" signs in as <name>@example.com; any other code is wrong.
// FAKE_AGY_OLD=1: an agy before 1.5.28, without `login`. FAKE_AGY_OFFLINE=1: Google cannot be reached.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2).join(" ");
const signInFile = process.env.FAKE_AGY_SIGN_IN;
if (signInFile && !(args.startsWith("acp") && args !== "acp --login")) await signInCommand();

async function signInCommand() {
  const old = Boolean(process.env.FAKE_AGY_OLD);
  const end = (code, text) => {
    (code === 0 ? process.stdout : process.stderr).write(`${text}\n`);
    process.exit(code);
  };
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const ask = async (question) => {
    process.stdout.write(question);
    return (await lines.next()).value;
  };
  const current = existsSync(signInFile) ? JSON.parse(readFileSync(signInFile, "utf8")) : undefined;
  if (args === "--help") end(0, `Usage of agy:\n  --add-dir  Add a directory\n\nAvailable subcommands:\n  acp        Start the Agent Client Protocol (ACP) stdio server\n${old ? "" : "  login      Sign in to your account\n"}  models     List available models`);
  if (args === "models") {
    if (!current) end(1, "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.");
    end(0, "Fetching available models...\nfake-model-high\tFake (High)");
  }
  if (old && args.startsWith("login")) end(2, "flags provided but not defined");
  if (args === "login --status") {
    if (process.env.FAKE_AGY_OFFLINE) end(1, 'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": connection refused');
    if (!current) end(1, "Error: not signed in; run 'agy login' to sign in");
    end(0, `Signed in as ${current.account} (Google OAuth).`);
  }
  const kind = args === "acp --login" ? "acp" : "login";
  if (kind === "acp" && current?.kind === "login") end(1, "unified Google session is active; run 'agy login' to sign in again");
  const code = await ask(`Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=${kind}\n\nPaste the authorization code (or full callback URL) and press Enter:\n`);
  const name = /^4\/(\w+)$/.exec(code ?? "")?.[1];
  const refused = 'token exchange failed: oauth2: "invalid_grant" "Malformed auth code."';
  if (!name) end(1, kind === "acp" ? `couldn't log in: ${refused}` : `E1222 08:33:07.389446       1 unified_oauth.go:278] unifiedOAuth: token exchange failed\nError: ${refused}`);
  const account = `${name}@example.com`;
  const plans = ["g1-pro-tier", "g1-ultra-tier"];
  let plan;
  if (kind === "login") {
    plan = plans[Number(await ask(`Select a plan for ${account}:\n${plans.map((each, index) => `  ${index + 1}. ${each}\n`).join("")}Enter plan number (1-${plans.length}, or q to cancel): `)) - 1];
    if (!plan) end(1, "Error: login cancelled");
  }
  writeFileSync(signInFile, JSON.stringify({ account, kind, ...(plan ? { plan } : {}) }));
  end(0, kind === "acp" ? `Logged in as ${account}.` : `Signed in as ${account} (${plan}).`);
}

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

const log = (entry) => process.env.FAKE_AGY_LOG && appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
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

let stopping = false;
process.on("SIGTERM", () => {
  stopping = true;
  glog(68, "Received signal terminated, shutting down", "serve.go:74");
  for (const { turn } of sessions.values()) if (turn && !turn.done) send({ id: turn.id, result: { stopReason: "end_turn" } });
  setTimeout(() => process.exit(0), 300);
});

function runCommand(session, wait, command) {
  return new Promise((done) => {
    const child = spawn("bash", ["-c", command], { env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: session.id }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => (output += text));
    const timer = setTimeout(() => {
      log({ handedOver: output.slice(-1000) });
      done();
    }, wait);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      // What the command left running dies with its terminal.
      setTimeout(() => {
        log({ ran: output, code, signal });
        done();
      }, 20);
    });
  });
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
    else if (verb === "run") await runCommand(session, Number(rest[0]), rest.slice(1).join(" "));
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
  if (stopping && message.id !== undefined) return send({ id: message.id, error: { code: -32603, message: "context canceled" } });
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
      if (turn.steered || stopping) return;
      update(session.id, { sessionUpdate: "usage_update", used: 1234, size: 100000 });
      return send({ id: message.id, result: { stopReason: turn.cancelled ? "cancelled" : (turn.stopReason ?? "end_turn"), usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 100 } } });
    }
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "unknown" } });
  }
});
