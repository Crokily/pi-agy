// One answer to pi: the part of an AGY turn that one model request of pi gets, as pi's assistant message events.

import type { Api, AssistantMessage, AssistantMessageEventStream, Model, SimpleStreamOptions, ToolCall, Usage } from "@earendil-works/pi-ai";
import { AgyError } from "./acp.ts";

const zero = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

export class SliceWriter {
  readonly message: AssistantMessage;
  #open: { type: "text" | "thinking"; index: number } | undefined;
  #started = false;
  #ended = false;

  readonly #stream: AssistantMessageEventStream;
  readonly #model: Model<Api>;
  readonly #onResponse: SimpleStreamOptions["onResponse"];

  constructor(stream: AssistantMessageEventStream, model: Model<Api>, onResponse: SimpleStreamOptions["onResponse"]) {
    this.#stream = stream;
    this.#model = model;
    this.#onResponse = onResponse;
    this.message = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: zero(),
      stopReason: "stop",
      timestamp: Date.now(),
    };
  }

  get ended(): boolean {
    return this.#ended;
  }

  /** Whether anything was written yet. */
  get empty(): boolean {
    return this.message.content.length === 0;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#stream.push({ type: "start", partial: this.message });
  }

  text(delta: string): void {
    this.#append("text", delta);
  }

  thinking(delta: string): void {
    this.#append("thinking", delta);
  }

  /** A block of its own in the thinking, such as a record of a tool AGY ran itself. */
  note(text: string): void {
    this.#close();
    this.#append("thinking", text);
    this.#close();
  }

  toolCall(call: ToolCall): void {
    this.start();
    this.#close();
    const index = this.message.content.length;
    this.message.content.push(call);
    this.#stream.push({ type: "toolcall_start", contentIndex: index, partial: this.message });
    this.#stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(call.arguments), partial: this.message });
    this.#stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: this.message });
  }

  usage(usage: Partial<Usage>): void {
    Object.assign(this.message.usage, usage);
  }

  done(reason: "stop" | "toolUse" | "length"): AssistantMessage {
    this.start();
    this.#close();
    this.#ended = true;
    this.message.stopReason = reason;
    this.#stream.push({ type: "done", reason, message: this.message });
    this.#stream.end();
    return this.message;
  }

  /**
   * End with an error. For a used-up quota whose reset Google names, pi first hears of the 429, as from any provider:
   * the host then knows when to ask again, and does not ask before.
   */
  async fail(error: unknown, aborted = false): Promise<void> {
    if (this.#ended) return;
    this.start();
    this.#close();
    this.#ended = true;
    if (error instanceof AgyError && error.resetsIn !== undefined) {
      try {
        await this.#onResponse?.({ status: 429, headers: { "retry-after": String(error.resetsIn) } }, this.#model);
      } catch {
        // The request fails with its own error, not with the listener's.
      }
    }
    this.message.stopReason = aborted ? "aborted" : "error";
    this.message.errorMessage = error instanceof Error ? error.message : String(error);
    this.#stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: this.message });
    this.#stream.end();
  }

  #append(type: "text" | "thinking", delta: string): void {
    if (this.#ended || delta === "") return;
    this.start();
    if (this.#open?.type !== type) {
      this.#close();
      const index = this.message.content.length;
      this.message.content.push(type === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
      this.#open = { type, index };
      this.#stream.push({ type: type === "text" ? "text_start" : "thinking_start", contentIndex: index, partial: this.message });
    }
    const index = this.#open.index;
    const part = this.message.content[index]!;
    if (part.type === "text") part.text += delta;
    else if (part.type === "thinking") part.thinking += delta;
    this.#stream.push({ type: type === "text" ? "text_delta" : "thinking_delta", contentIndex: index, delta, partial: this.message });
  }

  #close(): void {
    const open = this.#open;
    if (!open) return;
    this.#open = undefined;
    const part = this.message.content[open.index]!;
    if (part.type === "text") this.#stream.push({ type: "text_end", contentIndex: open.index, content: part.text, partial: this.message });
    else if (part.type === "thinking") this.#stream.push({ type: "thinking_end", contentIndex: open.index, content: part.thinking, partial: this.message });
  }
}
