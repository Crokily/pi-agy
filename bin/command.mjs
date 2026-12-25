#!/usr/bin/env node
// Runs one of AGY's commands, and masks the host's known secrets in what it prints before AGY gets it. AGY shows its
// model the newest output of a command that goes to the background, and runs no hook then, so a hook cannot mask that.
// Arguments: the folder agy acp runs in, whose hook.json names pi-agy's local endpoint and its token; then the command.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

/** How long the start of a line waits for the rest of it: a question, such as "Password: ", ends without one. */
const PAUSE_MS = 100;
/** After the command ended, how often its output is still read: all it printed is in one pipe, a few reads long. */
const LAST_READS = 16;
const LONGEST_LINE = 1 << 20;
/**
 * AGY moves a command to the background after 10 seconds at most. What it shows of the command later passes pi-agy's
 * hooks, so past that point a large output goes on as it is: to mask all of it would keep the host busy for nothing.
 */
const LARGE = 10_000_000;
const HANDED_OVER_MS = 15_000;

const [home, ...command] = process.argv.slice(2);
const { url, token } = JSON.parse(readFileSync(join(home, "hook.json"), "utf8"));

async function masked(text) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ hookEventName: "CommandOutput", conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID, text }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()).text;
  } catch {
    return "[withheld: pi-agy could not check this output for the host's secrets]\n";
  }
}

// sh joins the command's two outputs in one pipe, so their order stays. Its input is AGY's terminal, as without pi-agy.
// Python keeps what it prints to a pipe to itself until it ends, unless it is told not to.
const child = spawn("/bin/sh", ["-c", 'exec "$@" 2>&1', "sh", ...command], { stdio: ["inherit", "pipe", "inherit"], env: { PYTHONUNBUFFERED: "1", ...process.env } });
// A Ctrl-C in that terminal reaches the command too, which decides what it does with it.
process.on("SIGINT", () => {});
process.on("SIGQUIT", () => {});

const decoder = new StringDecoder("utf8");
let text = "";
let open = true;
let busy = false;
let ended;
let reads = LAST_READS;
let timer;
let size = 0;

child.stdout.on("data", (chunk) => {
  text += decoder.write(chunk);
  if (ended && --reads === 0) child.stdout.destroy();
  void pass();
});
child.stdout.on("close", () => {
  open = false;
  void pass();
});
child.on("exit", (code, signal) => {
  ended = { code, signal };
  void pass();
});

/** Give AGY the whole lines that came; after a pause, or at the end, all that came. What the command left running does not hold up its end. */
async function pass(paused = false) {
  if (busy) return;
  busy = true;
  clearTimeout(timer);
  child.stdout.pause();
  const all = paused || !open || text.length > LONGEST_LINE;
  const ready = all ? text : text.slice(0, text.lastIndexOf("\n") + 1);
  text = text.slice(ready.length);
  if (ready) {
    size += ready.length;
    const output = size > LARGE && performance.now() > HANDED_OVER_MS ? ready : await masked(ready);
    await new Promise((done) => process.stdout.write(output, done));
  }
  busy = false;
  if (!open && text) return void pass();
  if (ended && (paused || !open)) process.exit(ended.code ?? 128 + constants.signals[ended.signal]);
  if (!open) return;
  child.stdout.resume();
  // setImmediate: on a busy computer, what waits in the pipe is read before the pause counts.
  if (text || ended) timer = setTimeout(() => setImmediate(() => pass(true)), PAUSE_MS);
}
