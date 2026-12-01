// The provider's runtime: one `agy acp` process for this host process, one AGY session for each pi conversation, and
// one AGY turn for each run of pi. AGY runs its own agent loop with its own tools. When it calls one of the host's
// tools over MCP, the call waits ("parks"); the current model request of pi ends with that tool call; pi runs the
// tool; its next request brings the result, which goes back to the waiting call, and the same AGY turn goes on.

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Api,
  type AssistantMessageEventStream,
  clampThinkingLevel,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AgyError, AgyProcess, type ConfigOption, creditsProblem, findAgy, type PromptResponse, type SessionInfo, type SessionUpdate } from "./acp.ts";
import { Bridge, type McpResult, type McpTool } from "./bridge.ts";
import { SliceWriter } from "./slice.ts";
import { AGY_AGENT_TOOLS, NATIVE_TOOLS, readSettings, type Settings, stateDir } from "./settings.ts";
import { chain, extend, historyText, type PromptBlock, promptBlocks } from "./transcript.ts";

/**
 * Where the host's tools run for one conversation, and what protects them. A host that runs several agents in one
 * process passes it with each request as `toolEnvironment`, so AGY's own tools run where the host's would. Without it,
 * they run in this process's folder and environment.
 */
export interface ToolEnvironment {
  /** The host's name for the conversation, when one session ID can serve more than one, such as a fork. */
  conversation?: string;
  /** The working folder. */
  cwd?: string;
  /** The environment of the host's shell commands. */
  env?: Record<string, string>;
  /** The host's masking of known secrets in tool output. */
  mask?: (text: string) => string;
  /** Paths that AGY's own tools must not read or change, such as a folder of secrets. */
  protect?: readonly string[];
  /**
   * false: AGY's own tools for files and commands are off for this conversation, and the host's own (read, write,
   * edit, bash…) go to AGY instead, so the host's rules for them apply, such as a tool policy. Default true.
   */
  native?: boolean;
}

/** AGY's own tools for files and commands. */
const NATIVE_FILE_TOOLS = ["read_file", "write_file", "edit_file", "run_command"];

/** The MCP server name of the host's tools: AGY calls them mcp_pi_<name>. */
const SERVER = "pi";
/** How long a parked call of the host's tools waits before AGY hears that it still runs (AGY gives up at 3 minutes). */
const PARK_LIMIT_MS = 150_000;
/** How long parallel calls of one AGY step may come apart. */
const BATCH_GRACE_MS = 40;
const BATCH_WAIT_MS = 1_500;
/** A turn that waits this long for the host with no request of pi is cancelled. */
const STALE_TURN_MS = 6 * 3_600_000;

type TurnEvent =
  | { kind: "text"; text: string }
  | { kind: "thought"; text: string }
  | { kind: "native"; text: string }
  | { kind: "call"; call: Parked }
  | { kind: "end"; response: PromptResponse }
  | { kind: "error"; error: Error };

interface Parked {
  id: string;
  name: string;
  args: Record<string, unknown>;
  at: number;
  settled: boolean;
  resolve(result: McpResult): void;
}

class Queue<T> {
  readonly #items: T[] = [];
  #waiter: ((item: T | undefined) => void) | undefined;

  push(item: T): void {
    const waiter = this.#waiter;
    if (waiter) {
      this.#waiter = undefined;
      waiter(item);
    } else this.#items.push(item);
  }

  /** The next item, or undefined after `ms` or when the signal aborts. */
  next(ms?: number, signal?: AbortSignal): Promise<T | undefined> {
    if (this.#items.length > 0) return Promise.resolve(this.#items.shift());
    return new Promise((done) => {
      let timer: NodeJS.Timeout | undefined;
      const finish = (item: T | undefined) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (this.#waiter === finish) this.#waiter = undefined;
        done(item);
      };
      const onAbort = () => finish(undefined);
      if (ms !== undefined) timer = setTimeout(() => finish(undefined), ms);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiter = finish;
    });
  }
}

class Turn {
  readonly events = new Queue<TurnEvent>();
  readonly parked = new Map<string, Parked>();
  /** Calls of the host's tools AGY announced in tool_call updates and has not made yet. */
  announced = 0;
  seq = 0;
  ended = false;
  /** When a request of pi last read this turn. */
  touched = Date.now();
  readonly natives = new Map<string, { name: string; title: string; input: string; started: number; span?: () => void }>();
}

/** What pi-agy keeps of a conversation across restarts. */
interface Stored {
  agyId?: string;
  /** The start of the conversation AGY has seen: how many of pi's messages, and the hash chain over them. */
  count: number;
  hash: string;
}

class Binding {
  agyId: string | undefined;
  count = 0;
  hash = "";
  process: AgyProcess | undefined;
  endpoint: { id: string; server: object } | undefined;
  tools: McpTool[] = [];
  env: ToolEnvironment | undefined;
  config: ConfigOption[] = [];
  models: string[] = [];
  turn: Turn | undefined;
  /** The command environment last written for the session. */
  envFile: string | undefined;
  used = 0;
  size = 0;
  telemetry: SimpleStreamOptions["telemetry"];
  #chainOf: { messages: readonly Message[]; chain: string[] } | undefined;
  #lock: Promise<void> = Promise.resolve();

  readonly key: string;
  readonly file: string | undefined;

  constructor(key: string, file: string | undefined) {
    this.key = key;
    this.file = file;
    if (file && existsSync(file)) {
      try {
        const stored = JSON.parse(readFileSync(file, "utf8")) as Stored;
        this.agyId = stored.agyId;
        this.count = stored.count;
        this.hash = stored.hash;
      } catch {
        // A broken file: the conversation starts a new AGY session, with its whole history.
      }
    }
  }

  /** Run one request at a time for this conversation. */
  locked<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#lock.then(work);
    this.#lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The hash chain over the messages, reusing what the last request computed for the same message objects. */
  chain(messages: readonly Message[]): string[] {
    const last = this.#chainOf;
    let same = 0;
    if (last) while (same < messages.length && same < last.messages.length && messages[same] === last.messages[same]) same++;
    const out = [...(last?.chain.slice(0, same) ?? []), ...chain(messages, same > 0 ? last!.chain[same - 1] : "", same)];
    // A copy: the caller may add to its array later.
    this.#chainOf = { messages: [...messages], chain: out };
    return out;
  }

  /** Whether the conversation goes on from what AGY has seen. */
  continues(messages: readonly Message[]): boolean {
    if (this.count === 0) return true;
    return messages.length >= this.count && this.chain(messages)[this.count - 1] === this.hash;
  }

  saw(count: number, hash: string): void {
    this.count = count;
    this.hash = hash;
    this.save();
  }

  save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const stored: Stored = { ...(this.agyId ? { agyId: this.agyId } : {}), count: this.count, hash: this.hash };
    writeFileSync(`${this.file}.tmp`, JSON.stringify(stored));
    renameSync(`${this.file}.tmp`, this.file);
  }
}

/** The thinking level AGY offers for a model, for pi's level. */
function agyLevel(model: Model<Api>, reasoning: SimpleStreamOptions["reasoning"]): string | undefined {
  if (!model.reasoning) return undefined;
  const level = clampThinkingLevel(model, reasoning ?? "high");
  const mapped = model.thinkingLevelMap?.[level];
  return typeof mapped === "string" ? mapped : undefined;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The host's tools as MCP lists them, without those AGY's own tools replace. */
function forwarded(messages: readonly Message[], native: readonly string[]): McpTool[] {
  return getCurrentTools(messages)
    .filter((tool) => !native.includes(tool.name))
    .map((tool) => ({ name: tool.name, description: tool.description, inputSchema: JSON.parse(JSON.stringify(tool.parameters)) as Record<string, unknown> }));
}

/** A tool result of pi as MCP gives it back to AGY. */
function mcpResult(result: ToolResultMessage): McpResult {
  const content = result.content.map((part) => (part.type === "text" ? { type: "text" as const, text: part.text } : { type: "image" as const, data: part.data, mimeType: part.mimeType }));
  return { content: content.length > 0 ? content : [{ type: "text", text: "(no output)" }], isError: result.isError };
}

function summary(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text;
}

export class AgyRuntime {
  #state: string | undefined;
  #settings: Settings = {};
  #process: AgyProcess | undefined;
  #bridge: Bridge | undefined;
  #home: string | undefined;
  #baseEnv: NodeJS.ProcessEnv = {};
  readonly #bindings = new Map<string, Binding>();
  readonly #byAgyId = new Map<string, Binding>();
  #starting: Promise<AgyProcess> | undefined;
  #sweeper: NodeJS.Timeout | undefined;
  readonly log: (message: string) => void;

  constructor(log?: (message: string) => void) {
    this.log = log ?? ((message) => process.env.PI_AGY_DEBUG && console.error(`[pi-agy] ${message}`));
  }

  /** The agy command, when agy is installed. */
  async command(): Promise<string | undefined> {
    await this.#loadSettings();
    return findAgy(this.#settings.command);
  }

  /** The agy command the settings name, if they name one. */
  async configuredCommand(): Promise<string | undefined> {
    await this.#loadSettings();
    return this.#settings.command;
  }

  async #loadSettings(): Promise<string> {
    this.#state ??= await stateDir();
    this.#settings = readSettings(this.#state);
    return this.#state;
  }

  stream(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const writer = new SliceWriter(stream, model, undefined);
    this.#serve(model, context.messages, options ?? {}, writer).catch((error: unknown) => {
      this.log(`request failed: ${error instanceof Error ? error.stack : String(error)}`);
      writer.fail(error);
    });
    return stream;
  }

  /** Start agy acp, or give the one that runs. */
  async #ensureProcess(): Promise<AgyProcess> {
    if (this.#process && this.#process.exited === undefined) return this.#process;
    this.#starting ??= (async () => {
      try {
        const state = await this.#loadSettings();
        const command = findAgy(this.#settings.command);
        if (!command) throw new AgyError("The Antigravity CLI (agy) is not installed. Install it with Google's script: curl -fsSL https://antigravity.google/cli/install.sh | bash");
        if (!this.#bridge) {
          this.#bridge = new Bridge((input) => this.#hook(input), this.log);
          await this.#bridge.ready;
        }
        const home = this.#prepareHome(state);
        const env: NodeJS.ProcessEnv = { ...process.env, BASH_ENV: join(home, "bash-env.sh") };
        if (process.env.BASH_ENV) env.PI_AGY_HOST_BASH_ENV = process.env.BASH_ENV;
        this.#baseEnv = env;
        const started = new AgyProcess({
          command,
          home,
          env,
          log: this.log,
          handlers: {
            update: (sessionId, update) => this.#update(sessionId, update),
            permission: () => "allow",
            exited: (exited, reason) => this.#exited(exited, reason),
          },
        });
        const ready = await started.ready;
        if (!ready.appendSystemPrompt) {
          started.kill();
          throw new AgyError(`agy ${ready.version} does not offer the system prompt extension pi-agy needs (_meta.antigravity.systemPrompt.append). Update agy.`);
        }
        this.log(`agy acp ${ready.version} started, pid ${started.pid}`);
        this.#process = started;
        this.#sweeper ??= setInterval(() => this.#sweep(), 600_000).unref();
        return started;
      } finally {
        this.#starting = undefined;
      }
    })();
    return this.#starting;
  }

  /** The folder agy acp runs in: its .agents/hooks.json, and the shell setup that gives commands the host's environment. */
  #prepareHome(state: string): string {
    const home = join(state, "home");
    this.#home = home;
    mkdirSync(join(home, ".agents"), { recursive: true });
    mkdirSync(join(home, "env"), { recursive: true, mode: 0o700 });
    const bridge = this.#bridge!;
    writeFileSync(join(home, "hook.json"), JSON.stringify({ url: bridge.hookUrl, token: bridge.hookToken }), { mode: 0o600 });
    chmodSync(join(home, "hook.json"), 0o600);
    const hookScript = fileURLToPath(new URL("../bin/hook.mjs", import.meta.url));
    const command = `${shellQuote(process.execPath)} ${shellQuote(hookScript)} ${shellQuote(home)}`;
    const handler = [{ type: "command", command, timeout: 10 }];
    const pre = ["read_file", "write_file", "edit_file", "run_command", "ask_question", `mcp_${SERVER}_.*`, ...AGY_AGENT_TOOLS].join("|");
    writeFileSync(
      join(home, ".agents", "hooks.json"),
      `${JSON.stringify({ "pi-agy": { PreToolUse: [{ matcher: pre, hooks: handler }], PostToolUse: [{ matcher: "run_command|manage_task|read_file", hooks: handler }] } }, null, 2)}\n`,
    );
    writeFileSync(
      join(home, "bash-env.sh"),
      [
        "# pi-agy: the host's environment for the commands of one AGY session. agy acp runs with BASH_ENV set to this file.",
        '[ -n "$PI_AGY_HOST_BASH_ENV" ] && . "$PI_AGY_HOST_BASH_ENV"',
        `__pi_agy_env=${shellQuote(join(home, "env"))}/"\${ANTIGRAVITY_CONVERSATION_ID:-none}.sh"`,
        '[ -f "$__pi_agy_env" ] && . "$__pi_agy_env"',
        "unset __pi_agy_env PI_AGY_HOST_BASH_ENV BASH_ENV",
        "",
      ].join("\n"),
    );
    return home;
  }

  #exited(exited: AgyProcess, reason: string): void {
    this.log(reason);
    if (this.#process === exited) this.#process = undefined;
    for (const binding of this.#bindings.values()) {
      if (binding.process !== exited) continue;
      binding.process = undefined;
      const turn = binding.turn;
      if (turn && !turn.ended) {
        turn.ended = true;
        turn.events.push({ kind: "error", error: new AgyError(reason) });
      }
      binding.turn = undefined;
    }
  }

  #binding(key: string, persistent: boolean): Binding {
    let binding = this.#bindings.get(key);
    if (!binding) {
      const file = persistent && this.#state ? join(this.#state, "sessions", `${Buffer.from(key).toString("base64url")}.json`) : undefined;
      binding = new Binding(key, file);
      this.#bindings.set(key, binding);
    }
    return binding;
  }

  async #serve(model: Model<Api>, messages: readonly Message[], options: SimpleStreamOptions, writer: SliceWriter): Promise<void> {
    await this.#loadSettings();
    const env = (options as { toolEnvironment?: ToolEnvironment }).toolEnvironment;
    const persistent = options.sessionId !== undefined;
    const key = `${options.sessionId ?? `once-${randomUUID()}`}${env?.conversation !== undefined ? `#${env.conversation}` : ""}`;
    const binding = this.#binding(key, persistent);
    await binding.locked(async () => {
      try {
        await this.#answer(binding, model, messages, options, env, writer);
      } finally {
        if (!persistent && !binding.turn) await this.#forget(binding);
      }
    });
  }

  async #answer(binding: Binding, model: Model<Api>, messages: readonly Message[], options: SimpleStreamOptions, env: ToolEnvironment | undefined, writer: SliceWriter): Promise<void> {
    const credits = creditsProblem();
    if (credits) throw new AgyError(credits);
    const signal = options.signal;
    if (signal?.aborted) return writer.fail("aborted", true);
    const agy = await this.#ensureProcess();
    const native = env?.native === false ? [] : (this.#settings.nativeTools ?? NATIVE_TOOLS);
    binding.env = env;
    // A request without a session, such as a check that the model answers, cannot be continued: no host tools.
    binding.tools = options.sessionId !== undefined ? forwarded(messages, native) : [];
    binding.telemetry = options.telemetry;

    // What AGY has not seen. A conversation that pi rewrote (compaction, a new page) gets a new AGY session.
    let fresh = !binding.agyId;
    if (!fresh && !binding.continues(messages)) {
      this.log(`${binding.key}: the conversation no longer continues what AGY saw; new AGY session`);
      await this.#dropSession(binding);
      fresh = true;
    }
    const system = this.#systemPrompt(messages, native);
    if (binding.process !== agy || !binding.agyId) {
      if (await this.#attach(binding, agy, system, env)) fresh = true;
    }
    if (fresh) binding.count = 0;
    this.#writeEnv(binding, env?.env);
    const level = agyLevel(model, options.reasoning);
    if (!binding.turn) await this.#configure(binding, model, level);
    writer.message.providerThinkingLevel = level;

    const tail = messages.slice(binding.count);
    const live = binding.turn && !binding.turn.ended ? binding.turn : undefined;
    let turn: Turn;
    if (fresh) {
      // The whole history AGY needs, then what to answer: everything after the last answer.
      const last = messages.findLastIndex((message) => message.role === "assistant");
      const past = messages.slice(0, last + 1).filter((message) => message.role !== "system");
      const input = messages.slice(last + 1).filter((message) => message.role !== "system");
      const blocks: PromptBlock[] = [];
      if (past.length > 0) blocks.push({ type: "text", text: `<conversation_history>\nThe conversation so far, from the host's record:\n\n${historyText(past)}\n</conversation_history>` });
      blocks.push(...promptBlocks(input));
      if (blocks.length === 0) blocks.push({ type: "text", text: "Go on." });
      turn = await this.#newTurn(binding, agy, blocks);
    } else if (tail.length === 0) {
      // pi asks again for an answer it did not get, after an error or a restart.
      turn = live ?? (await this.#newTurn(binding, agy, [{ type: "text", text: "The host did not get your last answer. Go on from where you were." }]));
    } else {
      const results = [] as ToolResultMessage[];
      for (const message of tail) {
        if (message.role !== "toolResult") break;
        results.push(message as ToolResultMessage);
      }
      const rest = tail.slice(results.length);
      if (live) {
        // The same AGY turn goes on. Results whose call still waits go back to it; anything else (new messages, and
        // results AGY no longer waits for) steers the turn first, as a person's message would.
        const waiting = results.filter((result) => live.parked.has(result.toolCallId));
        const steer = promptBlocks([...results.filter((result) => !live.parked.has(result.toolCallId)), ...rest]);
        if (steer.length > 0) {
          this.#prompt(binding, agy, live, steer);
          // So that AGY has the steer before the results let its next step start.
          if (waiting.length > 0) await new Promise((done) => setTimeout(done, 100));
        }
        for (const result of waiting) this.#settle(live, result.toolCallId, mcpResult(result));
        turn = live;
      } else {
        turn = await this.#newTurn(binding, agy, promptBlocks(tail));
      }
    }
    turn.touched = Date.now();
    await this.#consume(binding, agy, turn, messages, writer, signal);
  }

  /** Load the conversation's AGY session into this agy process: resume it, or start a new one. Whether it is new. */
  async #attach(binding: Binding, agy: AgyProcess, system: string, env: ToolEnvironment | undefined): Promise<boolean> {
    const bridge = this.#bridge!;
    if (!binding.endpoint) {
      binding.endpoint = bridge.open(SERVER, {
        tools: () => binding.tools,
        call: (name, args, signal) => this.#call(binding, name, args, signal),
      });
    }
    const params = {
      cwd: env?.cwd ?? process.cwd(),
      mcpServers: [binding.endpoint.server],
      _meta: { antigravity: { systemPrompt: { append: system } } },
    };
    let info: SessionInfo | undefined;
    let fresh = false;
    if (binding.agyId) {
      try {
        info = await agy.request<SessionInfo>("session/resume", { ...params, sessionId: binding.agyId });
        info.sessionId ??= binding.agyId;
      } catch (error) {
        this.log(`${binding.key}: cannot resume AGY session ${binding.agyId}: ${(error as Error).message}; new session`);
        this.#byAgyId.delete(binding.agyId);
        binding.agyId = undefined;
      }
    }
    if (!info) {
      try {
        info = await agy.request<SessionInfo>("session/new", params);
      } catch (error) {
        throw signInError(error);
      }
      fresh = true;
    }
    binding.agyId = info.sessionId;
    binding.process = agy;
    binding.config = info.configOptions ?? [];
    binding.models = (info.models?.availableModels ?? []).map((entry) => entry.modelId);
    this.#byAgyId.set(info.sessionId, binding);
    binding.envFile = undefined;
    if (fresh) binding.saw(0, "");
    else binding.save();
    return fresh;
  }

  /** Model and thinking level of the session, set only when they change. */
  async #configure(binding: Binding, model: Model<Api>, level: string | undefined): Promise<void> {
    const option = (id: string) => binding.config.find((each) => each.id === id)?.currentValue;
    if (option("model") === model.id && (!level || option("thought_level") === level)) return;
    const combined = level ? `${model.id}-${level}` : undefined;
    const value = combined && binding.models.includes(combined) ? combined : model.id;
    const set = async (configId: string, value: string) => {
      const result = await binding.process!.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId: binding.agyId, configId, value });
      if (result.configOptions) binding.config = result.configOptions;
    };
    await set("model", value);
    if (level && option("thought_level") !== undefined && option("thought_level") !== level) await set("thought_level", level);
  }

  #systemPrompt(messages: readonly Message[], native: readonly string[]): string {
    const prompt = getCurrentSystemPrompt([...messages]);
    const names = new Set(getCurrentTools([...messages]).map((tool) => tool.name));
    const replaced = native.filter((name) => names.has(name));
    if (replaced.length === 0) return prompt;
    return `In the instructions below, the host's tools ${replaced.join(", ")} are your own tools for files and commands (read_file, write_file, edit_file, run_command); the host's other tools are yours as mcp_${SERVER}_<name>.\n\n${prompt}`;
  }

  async #newTurn(binding: Binding, agy: AgyProcess, blocks: PromptBlock[]): Promise<Turn> {
    const turn = new Turn();
    binding.turn = turn;
    this.#prompt(binding, agy, turn, blocks);
    return turn;
  }

  /** Send a prompt in the turn. The newest prompt carries the turn: an older one that ends was handed over (a steer). */
  #prompt(binding: Binding, agy: AgyProcess, turn: Turn, blocks: PromptBlock[]): void {
    const seq = ++turn.seq;
    agy.request<PromptResponse>("session/prompt", { sessionId: binding.agyId, prompt: blocks }).then(
      (response) => {
        if (seq !== turn.seq || turn.ended) return;
        turn.ended = true;
        turn.events.push({ kind: "end", response });
      },
      (error: unknown) => {
        if (seq !== turn.seq || turn.ended) return;
        turn.ended = true;
        turn.events.push({ kind: "error", error: turnError(error) });
      },
    );
  }

  async #cancel(binding: Binding, agy: AgyProcess, turn: Turn, why: string): Promise<void> {
    this.log(`${binding.key}: cancel the AGY turn (${why})`);
    for (const parked of turn.parked.values()) this.#settle(turn, parked.id, { content: [{ type: "text", text: "Cancelled by the host." }], isError: true });
    if (!turn.ended) {
      await agy.notify("session/cancel", { sessionId: binding.agyId }).catch(() => {});
      // The cancelled prompt ends soon after; its end is not an answer anyone waits for.
      for (let waited = 0; !turn.ended && waited < 50; waited++) await new Promise((done) => setTimeout(done, 100));
      turn.ended = true;
    }
    if (binding.turn === turn) binding.turn = undefined;
  }

  #settle(turn: Turn, id: string, result: McpResult): void {
    const parked = turn.parked.get(id);
    if (!parked) return;
    turn.parked.delete(id);
    if (parked.settled) return;
    parked.settled = true;
    parked.resolve(result);
  }

  /** A call of the host's tools from AGY: it parks until pi brings the result. */
  #call(binding: Binding, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpResult> {
    const turn = binding.turn;
    if (!turn || turn.ended) return Promise.resolve({ content: [{ type: "text", text: "The host has no turn that waits for this call." }], isError: true });
    turn.announced = Math.max(0, turn.announced - 1);
    return new Promise((resolve) => {
      const parked: Parked = { id: `agy_${randomUUID().replaceAll("-", "").slice(0, 20)}`, name, args, at: Date.now(), settled: false, resolve };
      turn.parked.set(parked.id, parked);
      // AGY gives up on a tool call after 3 minutes: before that, it hears that the call still runs in the host, and
      // the result comes later as a message of its own.
      const limit = setTimeout(() => {
        if (parked.settled) return;
        parked.settled = true;
        turn.parked.delete(parked.id);
        resolve({ content: [{ type: "text", text: `The host is still running ${name} after ${PARK_LIMIT_MS / 1000} seconds. Its result will come in a later message.` }] });
      }, PARK_LIMIT_MS);
      parked.resolve = (result) => {
        clearTimeout(limit);
        resolve(result);
      };
      signal.addEventListener("abort", () => {
        clearTimeout(limit);
        parked.settled = true;
        turn.parked.delete(parked.id);
      });
      turn.events.push({ kind: "call", call: parked });
    });
  }

  /** Read the turn until AGY calls the host's tools, or ends the turn; write it as pi's answer. */
  async #consume(binding: Binding, agy: AgyProcess, turn: Turn, messages: readonly Message[], writer: SliceWriter, signal: AbortSignal | undefined): Promise<void> {
    writer.start();
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const calls: Parked[] = [];
    try {
      for (;;) {
        const wait = calls.length === 0 ? undefined : turn.announced > 0 ? BATCH_WAIT_MS : BATCH_GRACE_MS;
        const event = await turn.events.next(wait, abort.signal);
        if (abort.signal.aborted) {
          // A real cancel: the request is still open, so this is not the end of a request that pi-durable signals.
          await this.#cancel(binding, agy, turn, "pi aborted the request");
          return writer.fail("aborted", true);
        }
        if (!event) {
          // The calls of this step are all here: pi runs them, and the turn waits.
          for (const call of calls) writer.toolCall({ type: "toolCall", id: call.id, name: call.name, arguments: call.args as never });
          writer.usage({ totalTokens: binding.used });
          const answer = writer.done("toolUse");
          const hashes = binding.chain(messages);
          binding.saw(messages.length + 1, extend(hashes.at(-1) ?? "", answer));
          return;
        }
        switch (event.kind) {
          case "text":
            writer.text(event.text);
            break;
          case "thought":
            writer.thinking(event.text);
            break;
          case "native":
            writer.note(event.text);
            break;
          case "call":
            // Also a call AGY already heard "still running" about, before any request of pi took it: pi runs it, and
            // its result comes to AGY as a message.
            calls.push(event.call);
            break;
          case "error":
            if (binding.turn === turn) binding.turn = undefined;
            return writer.fail(event.error);
          case "end": {
            if (binding.turn === turn) binding.turn = undefined;
            const usage = event.response.usage ?? {};
            writer.usage({
              // AGY's inputTokens leave out what its cache served.
              input: usage.inputTokens ?? 0,
              cacheRead: usage.cachedReadTokens ?? 0,
              cacheWrite: usage.cachedWriteTokens ?? 0,
              output: usage.outputTokens ?? 0,
              ...(usage.thoughtTokens !== undefined ? { reasoning: usage.thoughtTokens } : {}),
              totalTokens: binding.used || usage.totalTokens || 0,
            });
            if (event.response.stopReason === "cancelled") return writer.fail("The AGY turn was cancelled", true);
            // AGY answers with a notice instead of an error when the subscription's quota is used up.
            const said = writer.message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
            if (/Usage Limit Reached|reached your current quota/i.test(said)) return writer.fail(new AgyError(`AGY quota exceeded: ${said.trim().slice(0, 400)}`));
            if (event.response.stopReason === "refusal") return writer.fail("AGY refused to answer (refusal)");
            const answer = writer.done("stop");
            const hashes = binding.chain(messages);
            binding.saw(messages.length + 1, extend(hashes.at(-1) ?? "", answer));
            return;
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      binding.telemetry = undefined;
    }
  }

  #update(sessionId: string, update: SessionUpdate): void {
    const binding = this.#byAgyId.get(sessionId);
    if (!binding) return;
    if (update.sessionUpdate === "usage_update") {
      if (typeof update.used === "number") binding.used = update.used;
      if (typeof update.size === "number") binding.size = update.size;
      return;
    }
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      binding.config = update.configOptions as ConfigOption[];
      return;
    }
    const turn = binding.turn;
    if (!turn || turn.ended) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text" && update.content.text) turn.events.push({ kind: "text", text: update.content.text });
        return;
      case "agent_thought_chunk":
        if (update.content?.type === "text" && update.content.text) turn.events.push({ kind: "thought", text: update.content.text });
        return;
      case "tool_call":
      case "tool_call_update":
        return this.#toolUpdate(binding, turn, update);
    }
  }

  /** AGY's own tool calls: a span in the host's trace, and a line in the answer's thinking. The host's calls: counted. */
  #toolUpdate(binding: Binding, turn: Turn, update: SessionUpdate): void {
    const id = update.toolCallId ?? "";
    const name = String(update.name ?? update.title ?? "tool");
    const ours = name.startsWith(`mcp_${SERVER}_`);
    const known = turn.natives.get(id);
    if (update.sessionUpdate === "tool_call" && !known) {
      if (ours) {
        turn.announced++;
        turn.natives.set(id, { name, title: "", input: "", started: Date.now() });
        return;
      }
      const input = summary(Object.fromEntries(Object.entries(update.rawInput ?? {}).filter(([key]) => key !== "toolSummary")), 300);
      const record = { name, title: String(update.title ?? name), input, started: Date.now() } as { name: string; title: string; input: string; started: number; span?: () => void };
      turn.natives.set(id, record);
      const telemetry = binding.telemetry;
      if (telemetry) {
        let end: (() => void) | undefined;
        const ended = new Promise<void>((done) => (end = done));
        record.span = end;
        void telemetry
          .startSpan({ name: "agy.tool", attributes: { "tool.name": name, "tool.title": record.title, "tool.input": input } }, async (span) => {
            await ended;
            const status = (record as { status?: string }).status;
            span.setAttributes({ "tool.status": status ?? "unknown" });
            if (status === "failed") span.setStatus({ status: "error", error: { name: "ToolFailed", message: summary((record as { output?: string }).output ?? "", 300) } });
          })
          .catch(() => {});
      }
      return;
    }
    if (update.status !== "completed" && update.status !== "failed") return;
    if (!known) return;
    turn.natives.delete(id);
    if (ours) {
      if (update.status === "failed") turn.announced = Math.max(0, turn.announced - 1);
      return;
    }
    const output = summary(update.rawOutput ?? "", 400);
    Object.assign(known, { status: update.status, output });
    known.span?.();
    const seconds = ((Date.now() - known.started) / 1000).toFixed(1);
    turn.events.push({ kind: "native", text: `[agy] ${known.name}${known.input ? ` ${known.input}` : ""} → ${update.status} in ${seconds} s${output ? `\n${output}` : ""}` });
  }

  /** Write the host's environment for the commands of one AGY session: what differs from agy acp's own environment. */
  #writeEnv(binding: Binding, env: Record<string, string> | undefined): void {
    const agyId = binding.agyId;
    if (!this.#home || !agyId || !/^[\w-]+$/.test(agyId)) return;
    const file = join(this.#home, "env", `${agyId}.sh`);
    if (!env) {
      if (binding.envFile !== "") rmSync(file, { force: true });
      binding.envFile = "";
      return;
    }
    const base = this.#baseEnv;
    const lines: string[] = [];
    for (const name of Object.keys(base)) {
      if (!(name in env) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name !== "BASH_ENV" && name !== "PI_AGY_HOST_BASH_ENV") lines.push(`unset ${name}`);
    }
    for (const [name, value] of Object.entries(env)) {
      if (base[name] !== value && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) lines.push(`export ${name}=${shellQuote(value)}`);
    }
    const text = `${lines.join("\n")}\n`;
    if (binding.envFile === text) return;
    writeFileSync(file, text, { mode: 0o600 });
    binding.envFile = text;
  }

  /** pi-agy's hooks in AGY: what AGY's own tools may touch, which of its tools are off, and secrets in their output. */
  async #hook(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const event = input.hookEventName;
    const call = (input.toolCall ?? {}) as { name?: string; args?: Record<string, unknown> };
    const name = call.name ?? "";
    const args = call.args ?? {};
    const binding = typeof input.conversationId === "string" ? this.#byAgyId.get(input.conversationId) : undefined;
    const env = binding?.env;
    if (event === "PreToolUse") {
      // No one sits at an ACP form here: a question for a person goes through the host's own channels.
      if (name === "ask_question") return { decision: "deny", reason: "No one can answer ask_question here. Ask people with the host's tools, such as mcp_pi_send, and end your turn; their answer comes as a new message." };
      if (AGY_AGENT_TOOLS.includes(name) && this.#settings.agyAgents !== true) {
        return {
          decision: "deny",
          reason: `${name} is off in this setup: AGY's subagents, workflows, schedules and swarms end with the turn, and the host does not see them. Use the host's tools for this (its task tool for helpers, its timers for later work).`,
        };
      }
      if (env?.native === false && NATIVE_FILE_TOOLS.includes(name)) {
        return { decision: "deny", reason: `In this conversation the host's own tools do this, under its rules: use mcp_${SERVER}_read, mcp_${SERVER}_write, mcp_${SERVER}_edit or mcp_${SERVER}_bash.` };
      }
      const protect = [...(env?.protect ?? []), ...(this.#settings.protect ?? [])].map((path) => resolve(path.replace(/^~(?=$|\/)/, homedir())));
      const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : (env?.cwd ?? process.cwd());
      const touched = typeof args.Path === "string" ? [resolve(cwd, args.Path.replace(/^~(?=$|\/)/, homedir()))] : [];
      const command = typeof args.CommandLine === "string" ? args.CommandLine : "";
      for (const path of protect) {
        const hit = touched.some((each) => each === path || each.startsWith(path + sep)) || (command !== "" && mentions(command, path));
        if (hit) return { decision: "deny", reason: `${path} holds the host's secrets: your own tools must not read or change it.` };
      }
      // The host's own tools run without asking anyone, and so do these: AGY's permission prompt has no one to answer it.
      return { decision: "auto_approve" };
    }
    if (event === "PostToolUse") {
      const mask = env?.mask;
      if (!mask) return {};
      try {
        if (name === "read_file" && typeof args.Path === "string") {
          const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : (env?.cwd ?? process.cwd());
          const path = isAbsolute(args.Path) ? args.Path : resolve(cwd, args.Path);
          const lines = readFileSync(path, "utf8").split("\n");
          const first = typeof args.StartLine === "number" ? Math.max(1, args.StartLine) : 1;
          const last = typeof args.EndLine === "number" ? args.EndLine : lines.length;
          const text = lines.slice(first - 1, last).join("\n");
          const masked = mask(text);
          if (masked === text) return {};
          const shown = masked.length > 200_000 ? `${masked.slice(0, 200_000)}\n… (cut at 200,000 characters)` : masked;
          return { overwriteResult: `${path}, lines ${first} to ${Math.min(last, lines.length)}, with the host's known secrets masked:\n${shown}` };
        }
        const dir = typeof input.artifactDirectoryPath === "string" ? input.artifactDirectoryPath : undefined;
        if (dir && typeof input.stepIdx === "number") {
          const file = join(dir, ".system_generated", "steps", String(input.stepIdx), "output.txt");
          if (!existsSync(file)) return {};
          const text = readFileSync(file, "utf8");
          const masked = mask(text);
          if (masked !== text) return { overwriteResult: masked };
        }
      } catch (error) {
        this.log(`hook ${name}: ${(error as Error).message}`);
      }
      return {};
    }
    return {};
  }

  /** The conversation is gone from AGY's point of view: close its session and forget it. */
  async #dropSession(binding: Binding): Promise<void> {
    const turn = binding.turn;
    if (turn && !turn.ended && binding.process) await this.#cancel(binding, binding.process, turn, "the conversation was rewritten");
    if (binding.agyId && binding.process) await binding.process.request("session/close", { sessionId: binding.agyId }).catch(() => {});
    if (binding.agyId) this.#byAgyId.delete(binding.agyId);
    binding.agyId = undefined;
    binding.process = undefined;
    binding.turn = undefined;
    binding.saw(0, "");
  }

  async #forget(binding: Binding): Promise<void> {
    await this.#dropSession(binding);
    if (binding.endpoint) this.#bridge?.closeEndpoint(binding.endpoint.id);
    this.#bindings.delete(binding.key);
  }

  /** Cancel turns that have waited for the host far too long. */
  #sweep(): void {
    const now = Date.now();
    for (const binding of this.#bindings.values()) {
      const turn = binding.turn;
      if (turn && !turn.ended && now - turn.touched > STALE_TURN_MS && binding.process) {
        void this.#cancel(binding, binding.process, turn, "no request of pi for 6 hours");
      }
    }
  }

  /** pi's cleanup: one conversation's session, or all of them and the agy process. */
  cleanup(sessionId?: string): void {
    if (sessionId !== undefined) {
      // The host closed the conversation: a turn that still waits for its tools has no one to answer it.
      for (const binding of this.#bindings.values()) {
        const turn = binding.turn;
        if ((binding.key === sessionId || binding.key.startsWith(`${sessionId}#`)) && turn && !turn.ended && binding.process) {
          void this.#cancel(binding, binding.process, turn, "the host closed the conversation");
        }
      }
      return;
    }
    this.#process?.kill();
    this.#bridge?.close();
    if (this.#sweeper) clearInterval(this.#sweeper);
  }
}

/** Whether a command line names a path: as it is, from ~, or from $HOME. */
function mentions(command: string, path: string): boolean {
  const home = homedir();
  const forms = [path];
  if (path.startsWith(home + sep)) {
    const rest = path.slice(home.length + 1);
    forms.push(`~/${rest}`, `$HOME/${rest}`, `\${HOME}/${rest}`);
  }
  return forms.some((form) => command.includes(form));
}

/** A turn's error for pi: a missing sign-in or the quota is final; a dropped connection is tried again. */
function turnError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (/quota|resource.?exhausted|usage limit|rate limit/i.test(message) && !/temporar/i.test(message)) return new AgyError(`AGY quota exceeded: ${message}`);
  return signInError(error);
}

function signInError(error: unknown): Error {
  const code = (error as { code?: unknown }).code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === -32000 || /authentication required|not logged in/i.test(message)) {
    return new AgyError("Antigravity is not signed in on this computer. Sign in with pots login (Google AI subscription), or run agy once and sign in with Google.");
  }
  return error instanceof Error ? error : new Error(message);
}

