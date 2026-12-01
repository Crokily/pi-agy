// pi-agy: Gemini and the other models of a Google AI subscription in pi and Pots, through Google's unmodified
// Antigravity CLI (`agy acp`), as AGY's terms allow: a third-party interface over ACP, with the host's tools as an MCP
// server. One agy process serves every conversation of the host process.

import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { createProvider } from "./provider.ts";
import { AgyRuntime } from "./runtime.ts";

export type { ToolEnvironment } from "./runtime.ts";

/** One runtime per process: pi loads an extension anew for each session, and every one shares the agy process. */
const KEY = Symbol.for("pi-agy.runtime");
const slots = globalThis as unknown as Record<symbol, AgyRuntime | undefined>;

export function sharedRuntime(): AgyRuntime {
  let runtime = slots[KEY];
  if (!runtime) {
    runtime = new AgyRuntime();
    slots[KEY] = runtime;
    registerSessionResourceCleanup((sessionId) => runtime!.cleanup(sessionId));
  }
  return runtime;
}

export default function piAgy(pi: { registerProvider(provider: ReturnType<typeof createProvider>): void }): void {
  pi.registerProvider(createProvider(sharedRuntime()));
}
