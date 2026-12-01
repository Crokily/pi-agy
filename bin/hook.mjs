#!/usr/bin/env node
// pi-agy's hook command for AGY's hooks.json: hands the hook's input to pi-agy in the host process and prints its
// answer. Argument: the folder agy acp runs in, whose hook.json names pi-agy's local endpoint and its token.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const home = process.argv[2] ?? "";
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;

let event = "";
try {
  event = JSON.parse(input).hookEventName ?? "";
} catch {}
// When pi-agy cannot answer, the call goes on as AGY would run it without pi-agy's hooks.
const fallback = event === "PreToolUse" ? { decision: "allow" } : {};

try {
  const { url, token } = JSON.parse(readFileSync(join(home, "hook.json"), "utf8"));
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: input,
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  process.stdout.write(await response.text());
} catch (error) {
  process.stderr.write(`pi-agy hook: ${error instanceof Error ? error.message : String(error)}\n`);
  process.stdout.write(JSON.stringify(fallback));
}
