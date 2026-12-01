#!/usr/bin/env node
// A scripted stand-in for `agy acp`, for pi-agy's tests: ACP over stdio, and calls of the host's MCP tools.
// A prompt's text names what the fake agent does, one step per line:
//   call <tool> <json args>   call a host tool over MCP and wait for its result
//   say <text>                send a message chunk
//   native <name>             report one of AGY's own tool calls
//   sleep <ms>
// Every request and notification it gets is appended to $FAKE_AGY_LOG as a JSON line.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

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
  for (const line of text.split("\n")) {
    if (turn.cancelled) return;
    const [verb, ...rest] = line.trim().split(" ");
    if (verb === "say") update(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: rest.join(" ") } });
    else if (verb === "sleep") await new Promise((done) => setTimeout(done, Number(rest[0])));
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
      sessions.set(id, { id, mcp: message.params.mcpServers, turn: undefined });
      return reply({ sessionId: id, models: { availableModels: models }, configOptions: config() });
    }
    case "session/resume": {
      const id = message.params.sessionId;
      if (!id.startsWith("fake-")) return send({ id: message.id, error: { code: -32002, message: "not found" } });
      sessions.set(id, { id, mcp: message.params.mcpServers, turn: undefined });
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
      return send({ id: message.id, result: { stopReason: turn.cancelled ? "cancelled" : "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 100 } } });
    }
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "unknown" } });
  }
});
