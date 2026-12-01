// What AGY has already seen of a pi conversation, and how the rest is written into an ACP prompt.
//
// AGY keeps its own history of a session. pi sends the whole conversation with each request. A chain of hashes over
// pi's messages tells which start of the conversation AGY has already seen, so only the rest is sent.

import { createHash } from "node:crypto";
import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { renderSystemMessageUpdate } from "@earendil-works/pi-ai";

/** One ACP content block of a prompt. */
export type PromptBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** The part of a message that counts: what the model reads. Timestamps and pi's own bookkeeping do not. */
function essence(message: Message): unknown {
  switch (message.role) {
    case "system":
      return ["system", message.content, message.sections ?? null, (message.toolsAdded ?? []).map((tool) => tool.name), (message.toolsRemoved ?? []).map((tool) => tool.name)];
    case "user":
      return ["user", message.content];
    case "toolResult":
      return ["toolResult", message.toolCallId, message.content, message.isError];
    case "assistant":
      return ["assistant", message.content.map((part) => (part.type === "toolCall" ? ["toolCall", part.id, part.name, part.arguments] : part.type === "text" ? ["text", part.text] : ["thinking"]))];
  }
}

/** The hash chain after each message: chain[i] covers messages[0..i]. */
export function chain(messages: readonly Message[], from = "", start = 0): string[] {
  const out: string[] = [];
  let last = from;
  for (let index = start; index < messages.length; index++) {
    last = createHash("sha256").update(last).update(JSON.stringify(essence(messages[index]!))).digest("base64url").slice(0, 22);
    out.push(last);
  }
  return out;
}

/** The chain value after one more message. */
export function extend(from: string, message: Message): string {
  return chain([message], from)[0]!;
}

/** Whether the conversation starts with what AGY has seen: `count` messages whose chain ends in `hash`. */
export function startsWith(messages: readonly Message[], count: number, hash: string): boolean {
  if (count === 0) return true;
  if (messages.length < count) return false;
  return chain(messages.slice(0, count)).at(-1) === hash;
}

/** A user's text, with a leading slash escaped: AGY runs "/usage" or "/logout" as its own commands. */
export function escapeSlash(text: string): string {
  return text.startsWith("/") ? `\u200b${text}` : text;
}

function textOf(content: string | readonly (TextContent | ImageContent)[]): string {
  return typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : ["[image]"])).join("\n");
}

function blocksOf(content: string | readonly (TextContent | ImageContent)[], escape: boolean): PromptBlock[] {
  if (typeof content === "string") return [{ type: "text", text: escape ? escapeSlash(content) : content }];
  return content.map((part, index) =>
    part.type === "text" ? { type: "text", text: escape && index === 0 ? escapeSlash(part.text) : part.text } : { type: "image", data: part.data, mimeType: part.mimeType },
  );
}

/** A tool result as text for AGY, when no tool call of AGY waits for it. */
export function resultText(result: ToolResultMessage): string {
  return `Result of ${result.toolName} (call ${result.toolCallId})${result.isError ? ", an error" : ""}:\n${textOf(result.content)}`;
}

/**
 * The messages AGY has not seen, as prompt blocks: system changes as pi words them for providers that take system
 * messages in the middle of a conversation, user messages as they are, tool results whose call no longer waits, with
 * their images, and the answers of another model this conversation used meanwhile, with their tool calls.
 */
export function promptBlocks(messages: readonly Message[]): PromptBlock[] {
  const blocks: PromptBlock[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = renderSystemMessageUpdate(message);
      if (text) blocks.push({ type: "text", text });
    } else if (message.role === "user") {
      blocks.push(...blocksOf((message as UserMessage).content, blocks.length === 0));
    } else if (message.role === "toolResult") {
      const result = message as ToolResultMessage;
      blocks.push({ type: "text", text: resultText({ ...result, content: result.content.filter((part) => part.type === "text") }) });
      for (const part of result.content) if (part.type === "image") blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
    } else if (message.role === "assistant") {
      const text = historyText([message]);
      if (text) blocks.push({ type: "text", text: `Meanwhile, with another model:\n${text}` });
    }
  }
  return blocks;
}

const time = (at: number) => (at > 0 ? new Date(at).toISOString().replace("T", " ").slice(0, 16) : "");

/**
 * A conversation's history as one structured text, for a new AGY session that must know it: who said what, in order,
 * with the tool calls and their results. Nothing is left out or marked as untrusted: it is the agent's own history.
 */
export function historyText(messages: readonly Message[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = renderSystemMessageUpdate(message);
      if (text) lines.push(`[system${time(message.timestamp) ? `, ${time(message.timestamp)}` : ""}]\n${text}`);
    } else if (message.role === "user") {
      lines.push(`[user, ${time(message.timestamp)}]\n${textOf(message.content)}`);
    } else if (message.role === "assistant") {
      const assistant = message as AssistantMessage;
      for (const part of assistant.content) {
        if (part.type === "text" && part.text.trim()) lines.push(`[you]\n${part.text}`);
        else if (part.type === "toolCall") lines.push(`[you called ${part.name}, call ${part.id}]\n${JSON.stringify(part.arguments)}`);
        else if (part.type === "thinking" && part.thinking.startsWith("[agy]")) lines.push(`[you, with your own tools]\n${part.thinking.slice(6)}`);
      }
    } else if (message.role === "toolResult") {
      const result = message as ToolResultMessage;
      lines.push(`[result of ${result.toolName}, call ${result.toolCallId}${result.isError ? ", an error" : ""}]\n${textOf(result.content)}`);
    }
  }
  return lines.join("\n\n");
}
