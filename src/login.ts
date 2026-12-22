// Setting up AGY for pi: Google's own install script when agy is missing, and AGY's own sign-in (agy login --no-browser, the
// code flow that also works over SSH and from a phone). pi-agy shows AGY's link and passes the code to AGY; the token
// stays with AGY.

import { spawn } from "node:child_process";
import type { ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { creditsProblem, findAgy, INSTALL, installedAgy } from "./acp.ts";
import { listModels } from "./models.ts";

/** Run Google's install script for the Antigravity CLI. */
async function install(interaction: ProviderAuthInteraction): Promise<void> {
  interaction.notify({ type: "progress", message: `Installing the Antigravity CLI with Google's script: ${INSTALL}` });
  const [command, args] = process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-Command", INSTALL]] : ["bash", ["-c", `set -o pipefail; ${INSTALL}`]];
  interaction.signal.throwIfAborted();
  const installOutput = await run(command, args as string[], interaction.signal);
  if (installOutput.code !== 0) throw new Error(`Could not install the Antigravity CLI (exit code ${installOutput.code}): ${installOutput.text.trim().split("\n").slice(-3).join(" ")}`);
}

function run(command: string, args: string[], signal: AbortSignal): Promise<{ code: number | null; text: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (text += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, text }));
  });
}

/** AGY's own sign-in: its link, then the code or the address of the page the person lands on. */
async function signIn(command: string, interaction: ProviderAuthInteraction): Promise<void> {
  interaction.signal.throwIfAborted();
  const child = spawn(command, ["login", "--no-browser"], { stdio: ["pipe", "pipe", "pipe"] });
  const failed = new Promise<never>((_, reject) => child.on("error", (error) => reject(new Error(`Could not start AGY's sign-in: ${error.message}`))));
  failed.catch(() => {});
  const abort = () => child.kill();
  interaction.signal.addEventListener("abort", abort, { once: true });
  let text = "";
  let asked = false;
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  const onData = (chunk: Buffer) => {
    text += chunk.toString();
    const url = /https:\/\/accounts\.google\.com\/\S+/.exec(text)?.[0];
    if (!asked && url && /paste/i.test(text)) {
      asked = true;
      interaction.notify({ type: "auth_url", url, instructions: "sign in with the Google account of your AI Pro or Ultra subscription" });
      interaction
        .prompt({ type: "manual_code", message: "Paste the code from the page, or the address of the page you land on", placeholder: "4/0A…", signal: interaction.signal })
        .then((code) => child.stdin.end(`${code.trim()}\n`))
        .catch(() => child.kill());
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  try {
    const code = await Promise.race([exited, failed]);
    if (interaction.signal.aborted) throw new Error("Sign-in cancelled");
    if (code !== 0) throw new Error(`AGY's sign-in failed (exit code ${code}).`);
  } finally {
    interaction.signal.removeEventListener("abort", abort);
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
    if (answer !== "yes") throw new Error(`pi-agy needs the Antigravity CLI. Install it with: ${INSTALL}`);
    await install(interaction);
    command = findAgy(configured);
    if (!command) throw new Error(`The install script finished, but pi-agy still cannot find agy at ${installedAgy()} or on PATH.`);
  }
  interaction.notify({ type: "progress", message: "Checking AGY's sign-in…" });
  const current = await run(command, ["login", "--status"], interaction.signal);
  if (current.code !== 0 && !(current.code === 1 && /not signed in/i.test(current.text))) throw new Error(`Could not check whether AGY is signed in (exit code ${current.code}).`);
  const signedIn = current.code === 0;
  const account = /Signed in as ([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i.exec(current.text)?.[1];
  let signInRequested = !signedIn;
  if (signedIn) {
    const answer = await interaction.prompt({
      type: "select",
      message: `AGY is signed in${account ? ` as ${account}` : " on this computer"}. Keep this sign-in, or sign in with a different Google account?`,
      options: [
        { id: "keep", label: account ? `Keep ${account}` : "Keep the current sign-in", description: "Use the Google account AGY is already signed in with." },
        { id: "switch", label: "Sign in with a different Google account", description: "Sign in again with a different Google account." },
      ],
    });
    if (answer === "switch") signInRequested = true;
    else if (answer === "keep") {
      try {
        await listModels(command, interaction.signal);
      } catch (error) {
        throw new Error(`Could not use the current sign-in: ${error instanceof Error ? error.message : String(error)}`);
      }
      interaction.notify({ type: "info", message: account ? `AGY is still signed in as ${account}.` : "AGY is still signed in." });
    } else throw new Error("Sign-in cancelled");
  }
  if (signInRequested) {
    await signIn(command, interaction);
    // The running agy acp process still holds the previous sign-in; reset it before the model check, so a failed
    // check cannot leave it serving requests.
    await onSignIn();
    await listModels(command, interaction.signal);
    interaction.notify({ type: "info", message: "AGY is signed in." });
  }
  const credits = creditsProblem();
  if (credits) throw new Error(credits);
  interaction.notify({
    type: "info",
    message:
      "AI credits are off in AGY, so it cannot spend money when the subscription's quota runs out; keep them off. Google may use what AGY sees to improve its products unless you turn that off: in agy, /config → Enable Telemetry.",
  });
}
