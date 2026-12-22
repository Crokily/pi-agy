// Setting up AGY for pi: Google's own install script when agy is missing, and AGY's own sign-in (agy login
// --no-browser, the code flow that also works over SSH and from a phone). pi-agy shows AGY's link and questions and passes
// the answers to AGY; the token stays with AGY.

import { spawn } from "node:child_process";
import type { ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { creditsProblem, findAgy, INSTALL, installedAgy } from "./acp.ts";
import { listModels } from "./models.ts";

/** How long agy may take to say whether it is signed in. */
const CHECK_MS = 30_000;

/** Run Google's install script for the Antigravity CLI. */
async function install(interaction: ProviderAuthInteraction): Promise<void> {
  interaction.notify({ type: "progress", message: `Installing the Antigravity CLI with Google's script: ${INSTALL}` });
  const [command, args] = process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-Command", INSTALL]] : ["bash", ["-c", `set -o pipefail; ${INSTALL}`]];
  interaction.signal.throwIfAborted();
  const output = await run(command, args as string[], interaction.signal);
  if (output.code !== 0) throw new Error(`The Antigravity CLI could not be installed (exit ${output.code}): ${output.text.trim().split("\n").slice(-3).join(" ")}`);
}

function run(command: string, args: string[], signal: AbortSignal, timeout?: number): Promise<{ code: number | null; text: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], signal, timeout });
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, text }));
  });
}

/** The account in AGY's words, "Signed in as …" (agy login) or "Logged in as …" (agy acp --login). */
function accountIn(text: string): string | undefined {
  return /(?:Signed|Logged) in as ([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i.exec(text)?.[1];
}

/** Why agy failed: the last line it wrote. */
function reasonIn(text: string, code: number | null): string {
  return text.trim().split("\n").at(-1)!.replace(/^.*?\bError: /, "") || (code === null ? "agy gave no answer" : `exit code ${code}`);
}

/** Whether this agy has the `login` command (agy 1.5.28 and newer). */
async function offersLogin(command: string, signal: AbortSignal): Promise<boolean> {
  return /^\s+login\s/m.test((await run(command, ["--help"], signal, CHECK_MS)).text);
}

/** AGY's present sign-in, with the account when agy names it; undefined when AGY is not signed in. */
async function currentSignIn(command: string, hasLogin: boolean, signal: AbortSignal): Promise<{ account?: string } | undefined> {
  if (!hasLogin) {
    return listModels(command, signal).then(
      () => ({}),
      () => undefined,
    );
  }
  const { code, text } = await run(command, ["login", "--status"], signal, CHECK_MS);
  if (code === 0) return { account: accountIn(text) };
  if (code === 1 && /not signed in/i.test(text)) return undefined;
  throw new Error(`Could not check whether AGY is signed in: ${reasonIn(text, code)}`);
}

/**
 * AGY's own sign-in: its link, then the code or the address of the page the person lands on, then the plan when agy asks
 * for one. Returns the account when agy names it. agy keeps its present sign-in until the new one is complete.
 */
async function signIn(command: string, args: string[], interaction: ProviderAuthInteraction): Promise<string | undefined> {
  interaction.signal.throwIfAborted();
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  let text = "";
  const onData = (chunk: Buffer) => (text += chunk.toString());
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  // An answer to an agy that has just ended: its exit says why it ended.
  child.stdin.on("error", () => {});
  const ended = new Promise<number | null>((resolve, reject) => {
    child.on("error", (error) => reject(new Error(`AGY's sign-in could not start: ${error.message}`)));
    child.on("close", resolve);
  });
  const says = (pattern: RegExp) =>
    new Promise<RegExpExecArray>((resolve) => {
      const look = () => {
        const found = pattern.exec(text);
        if (found) resolve(found);
      };
      child.stdout.on("data", look);
      child.stderr.on("data", look);
    });
  const answerAgy = async () => {
    const [, url] = await says(/(https:\/\/accounts\.google\.com\/\S+)\s[^]*paste/i);
    interaction.notify({ type: "auth_url", url: url!, instructions: "sign in with the Google account of your AI Pro or Ultra subscription" });
    const code = await interaction.prompt({ type: "manual_code", message: "Paste the code from the page, or the address of the page you land on", placeholder: "4/0A…", signal: interaction.signal });
    const planQuestion = says(/(Select a plan[^\n]*?):?\s*\n((?:\s*\d+\. [^\n]*\n)+)\s*Enter plan number/);
    child.stdin.write(`${code.trim()}\n`);
    const [, message, plans] = await planQuestion;
    const options = [...plans!.matchAll(/(\d+)\. (.*\S)/g)].map(([, id, label]) => ({ id: id!, label: label! }));
    child.stdin.write(`${await interaction.prompt({ type: "select", message: message!, options, signal: interaction.signal })}\n`);
  };
  const abort = () => child.kill();
  interaction.signal.addEventListener("abort", abort, { once: true });
  try {
    const code = await Promise.race([ended, answerAgy().then(() => ended)]);
    if (code !== 0) throw new Error(`AGY's sign-in failed: ${reasonIn(text, code)}`);
    return accountIn(text);
  } catch (error) {
    throw interaction.signal.aborted ? new Error("Sign-in cancelled") : error;
  } finally {
    interaction.signal.removeEventListener("abort", abort);
    child.kill();
  }
}

/**
 * Make AGY usable for pi: install it when it is missing (the person agrees first), sign in when it is not signed in,
 * offer to keep or replace an existing sign-in, and say what pi-agy needs of AGY's settings.
 */
export async function setUp(interaction: ProviderAuthInteraction, configured: string | undefined, onSignIn: () => Promise<void>): Promise<void> {
  let command = findAgy(configured);
  if (!command) {
    const answer = await interaction.prompt({
      type: "select",
      message: "The Antigravity CLI (agy) is not installed. Install it now with Google's own install script?",
      options: [
        { id: "yes", label: "Install it", description: INSTALL },
        { id: "no", label: "Not now" },
      ],
    });
    if (answer !== "yes") throw new Error(`The Antigravity CLI is needed. Install it with: ${INSTALL}`);
    await install(interaction);
    command = findAgy(configured);
    if (!command) throw new Error(`The install script ran, but agy is neither at ${installedAgy()} nor on PATH.`);
  }
  interaction.notify({ type: "progress", message: "Checking AGY's sign-in…" });
  const hasLogin = await offersLogin(command, interaction.signal);
  const current = await currentSignIn(command, hasLogin, interaction.signal);
  let account = current?.account;
  let answer = "switch";
  if (current) {
    answer = await interaction.prompt({
      type: "select",
      message: `AGY is signed in${account ? ` as ${account}` : " on this computer"}. Keep this sign-in, or sign in with a different Google account?`,
      options: [
        { id: "keep", label: account ? `Keep ${account}` : "Keep the current sign-in" },
        { id: "switch", label: "Sign in with a different Google account" },
      ],
    });
    if (answer !== "keep" && answer !== "switch") throw new Error("Sign-in cancelled");
  }
  if (answer === "switch") {
    // agy acp --login refuses to replace a sign-in made with agy login; an agy without agy login has no such sign-in.
    account = await signIn(command, hasLogin ? ["login", "--no-browser"] : ["acp", "--login"], interaction);
    // The running agy acp process still holds the previous sign-in; reset it before the model check, so a failed
    // check cannot leave it serving requests.
    await onSignIn();
  }
  const signedIn = `AGY is signed in${account ? ` as ${account}` : ""}`;
  try {
    await listModels(command, interaction.signal);
  } catch (error) {
    throw new Error(`${signedIn}, but ${error instanceof Error ? error.message : String(error)}`);
  }
  interaction.notify({ type: "info", message: `${signedIn}.` });
  const credits = creditsProblem();
  if (credits) throw new Error(credits);
  interaction.notify({
    type: "info",
    message:
      "AI credits are off in AGY, so it cannot spend money when the subscription's quota runs out; keep them off. Google may use what AGY sees to improve its products unless you turn that off: in agy, /config → Enable Telemetry.",
  });
}
