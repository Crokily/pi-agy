// The pi provider "agy": the models of a Google AI subscription through Google's own Antigravity CLI.

import type { Model, Provider, RefreshModelsContext } from "@earendil-works/pi-ai";
import { setUp } from "./login.ts";
import { type AgyModel, API, FALLBACK, listModels, PROVIDER, toPiModel } from "./models.ts";
import type { AgyRuntime } from "./runtime.ts";

/** pi's stored credential after a sign-in: only a marker, as the token stays with AGY. */
const MARKER = "agy-sign-in";

export function createProvider(runtime: AgyRuntime): Provider<typeof API> {
  let models: Model<typeof API>[] = FALLBACK.map(toPiModel);
  const publish = async (context: RefreshModelsContext, entries: readonly AgyModel[], persist: boolean) => {
    const next = entries.map(toPiModel);
    await context.publish({
      ...(persist ? { persist: { models: next, checkedAt: Date.now() } } : {}),
      update: () => {
        models = next;
      },
    });
  };
  return {
    id: PROVIDER,
    name: "Google Antigravity (agy)",
    auth: {
      // Configured wherever agy is installed: its sign-in is its own, and a request without it says how to sign in.
      apiKey: {
        name: "Antigravity CLI (agy) on this computer",
        check: async () => ((await runtime.command()) ? { type: "oauth", source: "agy" } : undefined),
        resolve: async () => ((await runtime.command()) ? { auth: {}, source: "agy" } : undefined),
      },
      oauth: {
        name: "Google AI subscription (Antigravity)",
        isSubscription: true,
        loginLabel: "Google AI Pro or Ultra: Gemini and more through Antigravity (agy)",
        login: async (interaction) => {
          await setUp(interaction, await runtime.configuredCommand(), () => runtime.resetProcess());
          // Its own for each sign-in: a host that waits for a quota's reset sees by it that the account may be another one.
          return { type: "oauth", access: `${MARKER}-${Date.now()}`, refresh: MARKER, expires: Number.MAX_SAFE_INTEGER };
        },
        refresh: async (credential) => credential,
        toAuth: async () => ({}),
      },
    },
    getModels: () => models,
    // AGY lists the models of the account that is signed in; the network phase runs when agy is there.
    refreshModelsAuth: "configured",
    async refreshModels(context) {
      if (!context.allowNetwork) {
        const stored = (context.stored?.models ?? []) as Model<typeof API>[];
        if (stored.length > 0) await publish(context, stored.map((model) => ({ id: model.id, name: model.name.replace(/ \(Antigravity\)$/, ""), levels: levelsOf(model) })), false);
        return;
      }
      const command = await runtime.command();
      if (!command) return;
      await publish(context, await listModels(command, context.signal), true);
    },
    stream: (model, context, options) => runtime.stream(model, context, options),
    streamSimple: (model, context, options) => runtime.stream(model, context, options),
  };
}

function levelsOf(model: Model<typeof API>): string[] {
  return Object.entries(model.thinkingLevelMap ?? {}).flatMap(([, value]) => (typeof value === "string" ? [value] : []));
}
