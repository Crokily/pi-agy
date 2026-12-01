// pi-agy's settings and folders. Settings are optional, in <state>/settings.json:
//   command      the agy command, when it is not on PATH or in ~/.local/bin
//   agyAgents    true: AGY's own subagents, workflows, schedules and swarms may run (off by default: they live only as
//                long as one AGY turn and the agy process, and the host does not see them)
//   nativeTools  the host's tools that AGY's own tools replace; the host's other tools go to AGY over MCP
//   protect      more paths that AGY's own tools must not read or change, besides what the host names

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Settings {
  command?: string;
  agyAgents?: boolean;
  nativeTools?: string[];
  protect?: string[];
}

/** pi's coding tools, for which AGY has its own: read_file, write_file, edit_file and run_command. */
export const NATIVE_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];

/** AGY's tools that start work which outlives a turn: off unless agyAgents is true. */
export const AGY_AGENT_TOOLS = ["invoke_subagent", "define_subagent", "send_message", "manage_subagents", "schedule", "run_workflow", "swarm"];

let agentDir: string | undefined;
/** pi's agent folder, as the pi command line finds it, and Pots with it. */
export async function piAgentDir(): Promise<string> {
  if (agentDir) return agentDir;
  try {
    const { getAgentDir } = (await import("@earendil-works/pi-coding-agent")) as { getAgentDir(): string };
    agentDir = getAgentDir();
  } catch {
    agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  }
  return agentDir;
}

/** Where pi-agy keeps its state: PI_AGY_HOME, or pi-agy in pi's agent folder. */
export async function stateDir(): Promise<string> {
  return process.env.PI_AGY_HOME ?? join(await piAgentDir(), "pi-agy");
}

export function readSettings(state: string): Settings {
  const file = join(state, "settings.json");
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Settings;
  } catch (error) {
    throw new Error(`pi-agy cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
