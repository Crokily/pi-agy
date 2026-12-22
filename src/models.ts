// AGY's models as pi models: one pi model per AGY model, with the thinking levels AGY offers for it. The list comes from
// AGY itself (`agy models`), for the account that is signed in; until pi-agy has asked, a list from December 2026.

import { execFile } from "node:child_process";
import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";

export const PROVIDER = "agy";
export const API = "agy-acp";

const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** One AGY model and the thinking levels AGY offers for it. */
export interface AgyModel {
  id: string;
  name: string;
  levels: string[];
}

/** What the Google AI Pro account offered on 2026-12-01; the real list replaces it at the first refresh. */
export const FALLBACK: AgyModel[] = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", levels: ["low", "medium", "high"] },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", levels: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", levels: [] },
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", levels: [] },
  { id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)", levels: [] },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", levels: ["low", "medium", "high"] },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", levels: ["low", "medium", "high"] },
];

/** AGY's list ("<id>\t<name>" lines, an id per thinking level) as one entry per model. */
export function parseModels(text: string): AgyModel[] {
  const found = new Map<string, AgyModel>();
  for (const line of text.split("\n")) {
    const [id, name] = line.split("\t").map((part) => part?.trim());
    if (!id || !name || !/^[a-z0-9.-]+$/.test(id)) continue;
    const level = LEVELS.find((each) => id.endsWith(`-${each}`) && / \((Low|Medium|High|XHigh|Extra|Max)\)$/i.test(name));
    const base = level ? id.slice(0, -(level.length + 1)) : id;
    const entry = found.get(base) ?? { id: base, name: name.replace(/ \((Low|Medium|High|XHigh|Extra|Max)\)$/i, ""), levels: [] };
    if (level && !entry.levels.includes(level)) entry.levels.push(level);
    found.set(base, entry);
  }
  for (const entry of found.values()) entry.levels.sort((a, b) => LEVELS.indexOf(a as never) - LEVELS.indexOf(b as never));
  return [...found.values()];
}

/** Ask the signed-in agy for its models. */
export function listModels(command: string, signal?: AbortSignal): Promise<AgyModel[]> {
  return new Promise((resolve, reject) => {
    execFile(command, ["models"], { timeout: 30_000, signal, maxBuffer: 1_000_000 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`AGY could not list its models: ${(stderr || error.message).trim()}`));
      const models = parseModels(stdout);
      if (models.length === 0) return reject(new Error(`AGY listed no models: ${(stdout || stderr).trim().slice(0, 300)}`));
      resolve(models);
    });
  });
}

/** pi's thinking levels mapped to AGY's: a level AGY does not offer is null, so pi takes the nearest one it does. */
function levelMap(levels: readonly string[]): ThinkingLevelMap {
  const map: Record<string, string | null> = { off: null, minimal: null };
  for (const level of LEVELS) map[level] = levels.includes(level) ? level : null;
  return map as ThinkingLevelMap;
}

export function toPiModel(entry: AgyModel): Model<typeof API> {
  return {
    id: entry.id,
    name: `${entry.name} (Antigravity)`,
    api: API,
    provider: PROVIDER,
    baseUrl: "acp:agy",
    reasoning: entry.levels.length > 0,
    ...(entry.levels.length > 0 ? { thinkingLevelMap: levelMap(entry.levels) } : {}),
    input: ["text", "image"],
    // The subscription's quota, not money: AGY shows it with /usage.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // AGY reports 1,048,576 for its Gemini models and compacts its own sessions; pi compacts only when that is reached.
    contextWindow: entry.id.startsWith("claude") ? 200_000 : 1_048_576,
    maxTokens: 65_536,
  };
}
