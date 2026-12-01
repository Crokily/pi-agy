// Setting up AGY for pi: Google's own install script when agy is missing, and AGY's own sign-in (agy acp --login, the
// code flow that also works over SSH and from a phone). pi-agy shows AGY's link and passes the code to AGY; the token
// stays with AGY.

import { spawn } from "node:child_process";
import type { ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { creditsProblem, findAgy } from "./acp.ts";
import { listModels } from "./models.ts";

const INSTALL = process.platform === "win32" ? "irm https://antigravity.google/cli/install.ps1 | iex" : "curl -fsSL https://antigravity.google/cli/install.sh | bash";

/** Run Google's install script for the Antigravity CLI. */
async function install(interaction: ProviderAuthInteraction): Promise<void> {
  interaction.notify({ type: "progress", message: `Installing the Antigravity CLI with Google's script: ${INSTALL}` });
  const [command, args] = process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-Command", INSTALL]] : ["bash", ["-c", `set -o pipefail; ${INSTALL}`]];
  interaction.signal.throwIfAborted();
  const output = await run(command, args as string[], interaction.signal);
  if (output.code !== 0) throw new Error(`The Antigravity CLI could not be installed (exit ${output.code}): ${output.text.trim().split("\n").slice(-3).join(" ")}`);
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
  const child = spawn(command, ["acp", "--login"], { stdio: ["pipe", "pipe", "pipe"] });
  const failed = new Promise<never>((_, reject) => child.on("error", (error) => reject(new Error(`AGY's sign-in could not start: ${error.message}`))));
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
    if (code !== 0) throw new Error(`AGY's sign-in failed: ${text.trim().split("\n").slice(-2).join(" ")}`);
  } finally {
    interaction.signal.removeEventListener("abort", abort);
  }
}

/**
 * Make AGY usable for pi: install it when it is missing (the person agrees first), sign in when it is not signed in,
 * and say what pi-agy needs of AGY's settings. Returns the agy command.
 */
export async function setUp(interaction: ProviderAuthInteraction, configured?: string): Promise<string> {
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
    if (!command) throw new Error("The install script ran, but agy is not in ~/.local/bin or on PATH.");
  }
  interaction.notify({ type: "progress", message: "Checking AGY's sign-in…" });
  const signedIn = await listModels(command, interaction.signal).then(
    () => true,
    () => false,
  );
  if (!signedIn) {
    await signIn(command, interaction);
    await listModels(command, interaction.signal);
  } else {
    interaction.notify({ type: "info", message: "AGY is already signed in on this computer; pi-agy uses that sign-in." });
  }
  const credits = creditsProblem();
  if (credits) throw new Error(credits);
  interaction.notify({
    type: "info",
    message:
      "AI credits are off in AGY, so it cannot spend money when the subscription's quota runs out; keep them off. Google may use what AGY sees to improve its products unless you turn that off: in agy, /config → Enable Telemetry.",
  });
  return command;
}
