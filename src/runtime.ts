// The provider's runtime: one `agy acp` process for this host process, one AGY session for each pi conversation, and
// one AGY turn for each run of pi. AGY runs its own agent loop with its own tools. When it calls one of the host's
// tools over MCP, the call waits ("parks"); the current model request of pi ends with that tool call; pi runs the
// tool; its next request brings the result, which goes back to the waiting call, and the same AGY turn goes on.

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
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
  type Tool,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  AgyError,
  agyLogFile,
  AgyProcess,
  type ConfigOption,
  creditsProblem,
  type FailedAttempt,
  findAgy,
  INSTALL,
  offersLogFile,
  type PromptResponse,
  type SessionInfo,
  type SessionUpdate,
} from "./acp.ts";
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
const NATIVE_FILE_TOOLS = ["read_file", "write_file", "edit_file", "run_command", "manage_task"];
/** The MCP server name of the host's tools: AGY calls them mcp_pi_<name>. */
const SERVER = "pi";
/** How long a parked call of the host's tools waits before AGY hears that it still runs (AGY gives up at 3 minutes). */
const PARK_LIMIT_MS = 150_000;
/** How long parallel calls of one AGY step may come apart. */
const BATCH_GRACE_MS = 40;
const BATCH_WAIT_MS = 1_500;
/** A turn that waits this long for the host with no request of pi is cancelled. */
const STALE_TURN_MS = 6 * 3_600_000;
/** A conversation without a turn, unused this long, gives its endpoint and session in agy back (its state stays on disk). */
const IDLE_RELEASE_MS = 3_600_000;
/** How long a cancelled turn may take to end before its session is taken back from agy. */
const CANCEL_WAIT_MS = 5_000;
/** What AGY's own tools may show of their input and output in pi's record. */
const NOTE_INPUT = 300;
const NOTE_OUTPUT = 400;
/** The largest file that a hook reads to mask secrets in what AGY shows of it: the host waits meanwhile. */
const LARGEST_CHECK = 10_000_000;
/** AGY's notice, instead of an error, when the subscription's quota is used up. */
const QUOTA_NOTICE = /^\s*Usage Limit Reached\s*\n+\s*You have reached your current quota/;
const QUOTA_ERROR = /exhausted your quota|reached your current quota|Usage Limit Reached|Individual quota reached|exhausted your capacity/i;
/** When a used-up quota resets, in Google's words: "Resets in 87h37m40s.", "Resets in 20m10s.", "Resets in 30s." */
const QUOTA_RESET = /\bResets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/;
/**
 * How agy acp reports that a turn failed: one message chunk "\n⚠ <error>\n", and the turn ends as if it had answered.
 * A failed model request does so after agy's own retries, such as 9 attempts in about 2.5 minutes for HTTP 503.
 */
const AGY_NOTICE = /^\n⚠ ([\s\S]+)\n$/;
/**
 * How long agy may keep retrying a model request that Google answers with HTTP 429 or a server error (5xx) before
 * pi-agy stops the turn. agy tells no one but its log, and each attempt sends the whole request again. It retries a 429
 * for many minutes; Google answers 429 when the quota is used up, and also when it refuses a request. It retries a 503
 * ("No capacity available for model …") 9 times in about 2.5 minutes.
 */
const RETRY_LIMIT_MS = 60_000;
/** Google's HTTP status in agy's words for a failed attempt: "(…, HTTP 503): …", "(code 503)", "Error 503, Message: …". */
const HTTP_STATUS = /\bHTTP (\d{3})\b|\(code (\d{3})\)|\bError (\d{3}),/;
/** What AGY sends while its model works: news of a turn. */
const NEWS = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"]);
/** How long before AGY's report of a failed turn agy's log may have reported the error. */
const REPORT_LOGGED_MS = 30_000;
/** How long pi-agy waits for agy's log to report the error of AGY's report of a failed turn. */
const REPORT_WAIT_MS = 1_000;

type TurnEvent =
  | { kind: "text"; text: string }
  | { kind: "thought"; text: string }
  | { kind: "native"; text: string }
  | { kind: "call"; call: Parked }
  | { kind: "end"; response: PromptResponse }
  | { kind: "error"; error: Error; response?: PromptResponse };

/**
 * A call of the host's tools that AGY made. parked: it waits for pi's result; claimed: its result is on its way;
 * answered: AGY has its result; interim: AGY heard that it still runs, its result comes later as a message;
 * abandoned: AGY gave up on it before pi took it.
 */
interface Parked {
  id: string;
  name: string;
  args: Record<string, unknown>;
  state: "parked" | "claimed" | "answered" | "interim" | "abandoned";
  /** pi has the call: an answer of pi-agy ended with it. */
  handed: boolean;
  answer(result: McpResult): void;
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

  /** What waits now, taken out. */
  drain(): T[] {
    return this.#items.splice(0);
  }

  /** The next item, or undefined after `ms` or when the signal aborts. */
  next(ms?: number, signal?: AbortSignal): Promise<T | undefined> {
    if (this.#items.length > 0) return Promise.resolve(this.#items.shift());
    if (signal?.aborted) return Promise.resolve(undefined);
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

interface NativeCall {
  name: string;
  title: string;
  input: string;
  started: number;
  ours: boolean;
  status?: string;
  output?: string;
  span?: () => void;
}

class Turn {
  readonly events = new Queue<TurnEvent>();
  readonly parked = new Map<string, Parked>();
  /** Calls of the host's tools AGY announced in tool_call updates and has not made yet. */
  announced = 0;
  seq = 0;
  ended = false;
  /** A request of pi reads the turn now. */
  consuming = false;
  /** When a request of pi last read this turn. */
  touched = Date.now();
  /** When AGY's model last showed that it works on this turn: its output, its tool calls, a result it got. */
  heard = Date.now();
  /** Why pi-agy stopped the turn: its end is this error. */
  failure: Error | undefined;
  /** A message chunk in the form of AGY's report of a failed turn, and when it came: the report if the turn ends after it. */
  notice: { text: string; at: number } | undefined;
  readonly natives = new Map<string, NativeCall>();
}

/** The failed attempts of one model request that agy retries, as its log tells, with the same kind of answer. */
interface Retries {
  first: number;
  last: number;
  attempts: number;
  /** Google's HTTP status of the newest one. */
  status: number;
  error: string;
  stopped: boolean;
}

/** What pi-agy keeps of a conversation across restarts. */
interface Stored {
  agyId?: string;
  /** The start of the conversation AGY has seen: how many of pi's messages, and the hash chain over them. */
  count: number;
  hash: string;
  /** Messages sent to AGY whose answer pi did not get yet: after a crash, AGY may or may not have them. */
  pending?: { count: number; hash: string };
  /** The messages the last answer answered: pi may ask again for it when a crash came before it kept the answer. */
  answered?: { count: number; hash: string };
}

class Binding {
  readonly key: string;
  readonly file: string | undefined;
  agyId: string | undefined;
  count = 0;
  hash = "";
  pending: { count: number; hash: string } | undefined;
  answered: { count: number; hash: string } | undefined;
  /** The turn that has the pending messages, in this process. */
  pendingTurn: Turn | undefined;
  process: AgyProcess | undefined;
  endpoint: { id: string; server: object } | undefined;
  tools: McpTool[] = [];
  env: ToolEnvironment | undefined;
  /** AGY's own tools for files and commands are off: the host said so, or the conversation has no host tools. */
  nativeOff = false;
  config: ConfigOption[] = [];
  turn: Turn | undefined;
  /** The command environment last written for the session. */
  envFile: string | undefined;
  used = 0;
  size = 0;
  lastUsed = Date.now();
  telemetry: SimpleStreamOptions["telemetry"];
  #chainOf: { messages: readonly Message[]; chain: string[] } | undefined;
  #lock: Promise<void> = Promise.resolve();

  constructor(key: string, file: string | undefined) {
    this.key = key;
    this.file = file;
    if (file && existsSync(file)) {
      try {
        const stored = JSON.parse(readFileSync(file, "utf8")) as Stored;
        this.agyId = stored.agyId;
        this.count = stored.count;
        this.hash = stored.hash;
        this.pending = stored.pending;
        this.answered = stored.answered;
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

  /** AGY has seen the conversation up to here, its answer included; `input`: the messages it answered. */
  saw(count: number, hash: string, input?: readonly Message[]): void {
    this.count = count;
    this.hash = hash;
    this.pending = undefined;
    this.pendingTurn = undefined;
    this.answered = input ? { count: input.length, hash: this.chain(input).at(-1) ?? "" } : undefined;
    this.save();
  }

  /** Whether pi asks again for the last answer, which a crash kept it from keeping. */
  asksAgain(messages: readonly Message[]): boolean {
    return this.answered !== undefined && this.answered.count === messages.length && this.answered.hash === (this.chain(messages).at(-1) ?? "");
  }

  /** These messages go to AGY now: written down first, so a crash leaves a record of them. */
  sending(messages: readonly Message[], turn: Turn): void {
    const before = this.pending;
    this.pending = { count: messages.length, hash: this.chain(messages).at(-1) ?? "" };
    try {
      this.save();
    } catch (error) {
      this.pending = before;
      throw error;
    }
    this.pendingTurn = turn;
  }

  /** Whether the messages that went to AGY last, without an answer, are these (`exactly`) or their start. */
  sent(messages: readonly Message[], exactly: boolean): boolean {
    const pending = this.pending;
    if (!pending || pending.count === 0 || messages.length < pending.count || (exactly && messages.length !== pending.count)) return false;
    return this.chain(messages)[pending.count - 1] === pending.hash;
  }

  save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const stored: Stored = {
      ...(this.agyId ? { agyId: this.agyId } : {}),
      count: this.count,
      hash: this.hash,
      ...(this.pending ? { pending: this.pending } : {}),
      ...(this.answered ? { answered: this.answered } : {}),
    };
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

/**
 * A hook's command line for the shell agy runs it with: sh, or cmd.exe on Windows. cmd.exe takes the first and the last
 * quote off a line that starts with one, so the line starts with call.
 */
function hookCommand(args: readonly string[]): string {
  return process.platform === "win32" ? `call ${args.map((arg) => `"${arg}"`).join(" ")}` : args.map(shellQuote).join(" ");
}

/** The host's tools as MCP lists them, without those AGY's own tools replace. */
function forwarded(tools: readonly Tool[], native: readonly string[]): McpTool[] {
  return tools
    .filter((tool) => !native.includes(tool.name))
    .map((tool) => ({ name: tool.name, description: tool.description, inputSchema: JSON.parse(JSON.stringify(tool.parameters)) as Record<string, unknown> }));
}

/** A tool result of pi as MCP gives it back to AGY. */
function mcpResult(result: ToolResultMessage): McpResult {
  const content = result.content.map((part) => (part.type === "text" ? { type: "text" as const, text: part.text } : { type: "image" as const, data: part.data, mimeType: part.mimeType }));
  return { content: content.length > 0 ? content : [{ type: "text", text: "(no output)" }], isError: result.isError };
}

function summary(value: unknown, max: number, mask: (text: string) => string = (text) => text): string {
  const text = mask(typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
  return text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text;
}

/** A path as the file system sees it: with links resolved, also a link to a file that does not exist yet. */
function realPath(path: string, depth = 0): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    const inParent = parent === path ? path : join(realPath(parent, depth), basename(path));
    try {
      if (depth < 20 && lstatSync(inParent).isSymbolicLink()) return realPath(resolve(dirname(inParent), readlinkSync(inParent)), depth + 1);
    } catch {
      // Not there at all: the path as it is.
    }
    return inParent;
  }
}

/** Delete a folder; one that is still in use (on Windows, the folder of a process that has not ended yet) stays. */
function removeFolder(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Still in use: the next start deletes it.
  }
}

/** Whether a process with this ID runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface RuntimeOptions {
  log?: (message: string) => void;
  /** For tests: how long a host tool call parks before AGY hears that it still runs. */
  parkLimitMs?: number;
  /** For tests: how long agy may keep retrying a model request that Google answers with 429 or 5xx before the turn stops. */
  retryLimitMs?: number;
}

export class AgyRuntime {
  #state: string | undefined;
  #settings: Settings = {};
  #process: AgyProcess | undefined;
  #bridge: Bridge | undefined;
  /** This process's own folder for agy acp: its hooks, the hook endpoint's token, the sessions' environments. */
  #home: string | undefined;
  /** The folder of every host's such folder, which AGY's own tools may not touch. */
  #runs: string | undefined;
  #removeHome: (() => void) | undefined;
  #baseEnv: NodeJS.ProcessEnv = {};
  readonly #bindings = new Map<string, Binding>();
  readonly #byAgyId = new Map<string, Binding>();
  #starting: Promise<AgyProcess> | undefined;
  #sweeper: NodeJS.Timeout | undefined;
  /** The model requests that agy retries now, by their thread in its log. */
  readonly #retries = new Map<string, Retries>();
  readonly #parkLimitMs: number;
  readonly #retryLimitMs: number;
  readonly log: (message: string) => void;

  constructor(options: RuntimeOptions | ((message: string) => void) = {}) {
    const resolved = typeof options === "function" ? { log: options } : options;
    this.log = resolved.log ?? ((message) => process.env.PI_AGY_DEBUG && console.error(`[pi-agy] ${message}`));
    this.#parkLimitMs = resolved.parkLimitMs ?? PARK_LIMIT_MS;
    this.#retryLimitMs = resolved.retryLimitMs ?? RETRY_LIMIT_MS;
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
    const writer = new SliceWriter(stream, model, options?.onResponse);
    this.#serve(model, context.messages, options ?? {}, writer).catch((error: unknown) => {
      this.log(`request failed: ${error instanceof Error ? error.stack : String(error)}`);
      return writer.fail(error);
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
        if (!command) throw new AgyError(`The Antigravity CLI (agy) is not installed. Install it with Google's script: ${INSTALL}`);
        if (!this.#bridge) {
          const bridge = new Bridge((input) => this.#hook(input), this.log);
          await bridge.ready;
          this.#bridge = bridge;
        }
        const home = this.#prepareHome(state);
        const env: NodeJS.ProcessEnv = { ...process.env, BASH_ENV: join(home, "bash-env.sh") };
        delete env.PI_AGY_HOST_BASH_ENV;
        if (process.env.BASH_ENV) env.PI_AGY_HOST_BASH_ENV = process.env.BASH_ENV;
        this.#baseEnv = env;
        // agy says only in its log that it retries a failed model request: pi-agy names the log, to read it.
        let logFile: string | undefined;
        try {
          if (await offersLogFile(command)) logFile = agyLogFile();
        } catch (error) {
          this.log(`no log file for agy: ${(error as Error).message}`);
        }
        const started = new AgyProcess({
          command,
          home,
          env,
          ...(logFile ? { logFile } : {}),
          log: this.log,
          handlers: {
            update: (sessionId, update) => this.#update(sessionId, update),
            // pi-agy's own hook decides what AGY's tools may do; what still asks is allowed, as the host's own tools run.
            permission: () => "allow",
            exited: (exited, reason) => this.#exited(exited, reason),
            failedAttempt: (agy, attempt) => this.#failedAttempt(agy, attempt),
          },
        });
        const ready = await started.ready;
        if (!ready.appendSystemPrompt) {
          started.kill();
          throw new AgyError(`agy ${ready.version} does not offer the system prompt extension pi-agy needs (_meta.antigravity.systemPrompt.append). Update agy.`);
        }
        this.log(`agy acp ${ready.version} started, pid ${started.pid}${logFile ? `, log ${logFile}` : ""}`);
        this.#process = started;
        this.#sweeper ??= setInterval(() => this.#sweep(), 600_000).unref();
        return started;
      } finally {
        this.#starting = undefined;
      }
    })();
    return this.#starting;
  }

  /**
   * The folder agy acp runs in, this process's own: its .agents/hooks.json, which applies to every session of that agy
   * process and to nothing else, the hook endpoint's address and token, and the shell setup that gives AGY's commands
   * the host's environment. It goes when this process ends; folders of processes that are gone go at the next start.
   */
  #prepareHome(state: string): string {
    if (this.#home && existsSync(this.#home)) return this.#home;
    const runs = join(state, "run");
    mkdirSync(runs, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(runs)) {
      const pid = Number(entry.split("-")[0]);
      if (Number.isInteger(pid) && pid !== process.pid && !alive(pid)) removeFolder(join(runs, entry));
    }
    const home = join(runs, `${process.pid}-${randomBytes(4).toString("hex")}`);
    try {
      this.#writeHome(home);
    } catch (error) {
      rmSync(home, { recursive: true, force: true });
      throw error;
    }
    this.#home = home;
    this.#runs = runs;
    // agy acp runs in this folder, and Windows does not delete a folder that a running process works in: agy goes
    // first, and what is left goes at the next start.
    const remove = () => {
      this.#process?.kill();
      removeFolder(home);
    };
    process.once("exit", remove);
    this.#removeHome = () => {
      process.off("exit", remove);
      remove();
    };
    return home;
  }

  #writeHome(home: string): void {
    mkdirSync(join(home, ".agents"), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, "env"), { recursive: true, mode: 0o700 });
    const bridge = this.#bridge!;
    writeFileSync(join(home, "hook.json"), JSON.stringify({ url: bridge.hookUrl, token: bridge.hookToken }), { mode: 0o600 });
    const hookScript = fileURLToPath(new URL("../bin/hook.mjs", import.meta.url));
    const command = hookCommand([process.execPath, hookScript, home]);
    const handler = [{ type: "command", command, timeout: 10 }];
    const pre = [...NATIVE_FILE_TOOLS, "ask_question", `mcp_${SERVER}_.*`, ...AGY_AGENT_TOOLS].join("|");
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
        "unset __pi_agy_env PI_AGY_HOST_BASH_ENV BASH_ENV PI_AGY_MASKED",
        "",
      ].join("\n"),
    );
  }

  #exited(exited: AgyProcess, reason: string): void {
    this.log(reason);
    if (this.#process === exited) {
      this.#process = undefined;
      this.#retries.clear();
    }
    for (const binding of this.#bindings.values()) {
      if (binding.process !== exited) continue;
      binding.process = undefined;
      const turn = binding.turn;
      if (turn && !turn.ended) {
        turn.ended = true;
        turn.events.push({ kind: "error", error: new AgyError(reason) });
      }
      for (const parked of turn?.parked.values() ?? []) this.#answerCall(parked, "answered", { content: [{ type: "text", text: reason }], isError: true });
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
    // A request without a session, or without host tools (a summary for compaction, a judge, a check that the model
    // answers), is one answer: an AGY session of its own, without AGY's file and command tools, closed after it.
    const tools = getCurrentTools([...messages]);
    const once = options.sessionId === undefined || tools.length === 0;
    const key = once ? `once-${randomUUID()}` : `${options.sessionId}${env?.conversation !== undefined ? `#${env.conversation}` : ""}`;
    const binding = this.#binding(key, !once);
    await binding.locked(async () => {
      try {
        await this.#answer(binding, model, messages, tools, options, env, once, writer);
      } finally {
        if (once) await this.#release(binding, true);
      }
    });
  }

  async #answer(
    binding: Binding,
    model: Model<Api>,
    messages: readonly Message[],
    tools: readonly Tool[],
    options: SimpleStreamOptions,
    env: ToolEnvironment | undefined,
    once: boolean,
    writer: SliceWriter,
  ): Promise<void> {
    const signal = options.signal;
    const credits = creditsProblem();
    if (credits) {
      // Nothing more may run: no turn of any conversation, also not one that waits for a tool's result.
      for (const each of [...this.#bindings.values()]) {
        if (each.turn && !each.turn.ended && each.process) await this.#cancel(each, each.process, each.turn, "AI credits are on");
      }
      throw new AgyError(credits);
    }
    if (signal?.aborted) return writer.fail("aborted", true);
    const agy = await this.#ensureProcess();
    if (signal?.aborted) return writer.fail("aborted", true);
    binding.env = env;
    binding.nativeOff = env?.native === false || once;
    binding.lastUsed = Date.now();
    const native = binding.nativeOff ? [] : (this.#settings.nativeTools ?? NATIVE_TOOLS);
    binding.tools = once ? [] : forwarded(tools, native);
    binding.telemetry = options.telemetry;

    // What AGY has not seen. A conversation that pi rewrote (compaction, a new page) gets a new AGY session; pi asking
    // again for an answer that a crash kept it from keeping is not a rewrite.
    let fresh = !binding.agyId;
    const askedAgain = !fresh && binding.asksAgain(messages);
    if (!fresh && !askedAgain && !binding.continues(messages)) {
      this.log(`${binding.key}: the conversation no longer continues what AGY saw; new AGY session`);
      await this.#dropSession(binding);
      fresh = true;
    }
    if (binding.process !== agy || !binding.agyId) {
      if (await this.#attach(binding, agy, this.#systemPrompt(messages, tools, native, binding.nativeOff), env)) fresh = true;
    }
    if (fresh) {
      binding.count = 0;
      binding.hash = "";
    }
    this.#writeEnv(binding, env);
    if (signal?.aborted) return writer.fail("aborted", true);

    // A turn that ended while no request of pi read it: what it said is in this answer, before the new turn's, and the
    // calls it made that pi did not take yet go to pi with it.
    const leftover: Parked[] = [];
    if (binding.turn?.ended) {
      for (const event of binding.turn.events.drain()) {
        if (event.kind === "text" || event.kind === "native") writer.note(`[agy, earlier] ${event.text}`);
        else if (event.kind === "error") writer.note(`[agy, earlier] The turn ended with an error: ${event.error.message}`);
        else if (event.kind === "call" && !event.call.handed && event.call.state === "interim") leftover.push(event.call);
      }
      binding.turn = undefined;
    }
    const live = binding.turn;
    const level = agyLevel(model, options.reasoning);
    if (!live) await this.#configure(binding, model, level);
    writer.message.providerThinkingLevel = level;

    const tail = messages.slice(binding.count);
    // Messages went to AGY before and pi got no answer: after a crash AGY may have them already.
    const again = binding.sent(messages, false);
    const note: PromptBlock[] = again ? [{ type: "text", text: "(Sent again after an interruption: this may have reached you before. If you already did what it asks, do not do it twice.)" }] : [];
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
      if (signal?.aborted) return writer.fail("aborted", true);
      turn = this.#newTurn(binding, agy, messages, blocks);
    } else if (askedAgain || tail.length === 0 || (live && binding.pendingTurn === live && binding.sent(messages, true))) {
      // pi asks again for an answer it did not get, after an error or a crash: AGY has the messages already.
      if (signal?.aborted) return writer.fail("aborted", true);
      turn = live ?? this.#newTurn(binding, agy, messages, [{ type: "text", text: "The host did not get your last answer. Give it again, from where you were." }]);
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
        // Written down first: a failed write leaves the waiting calls as they were.
        binding.sending(messages, live);
        const claimed: [Parked, ToolResultMessage][] = [];
        for (const result of results) {
          const parked = live.parked.get(result.toolCallId);
          if (parked?.state !== "parked") continue;
          parked.state = "claimed";
          live.parked.delete(parked.id);
          claimed.push([parked, result]);
        }
        const taken = new Set(claimed.map(([parked]) => parked.id));
        const steer = promptBlocks([...results.filter((result) => !taken.has(result.toolCallId)), ...rest]);
        if (signal?.aborted) {
          for (const [parked] of claimed) this.#answerCall(parked, "answered", { content: [{ type: "text", text: "Cancelled by the host." }], isError: true });
          await this.#cancel(binding, agy, live, "pi aborted the request");
          return writer.fail("aborted", true);
        }
        if (steer.length > 0) {
          this.#prompt(binding, agy, live, [...note, ...steer]);
          // So that AGY has the steer before the results let its next step start.
          if (claimed.length > 0) await new Promise((done) => setTimeout(done, 100));
        }
        // A result whose call AGY gave up on meanwhile reaches it as a message.
        const late = claimed.filter(([parked]) => parked.state === "abandoned").map(([, result]) => result);
        if (late.length > 0) this.#prompt(binding, agy, live, promptBlocks(late));
        for (const [parked, result] of claimed) this.#answerCall(parked, "answered", mcpResult(result));
        turn = live;
      } else {
        if (signal?.aborted) return writer.fail("aborted", true);
        turn = this.#newTurn(binding, agy, messages, [...note, ...promptBlocks(tail)]);
      }
    }
    turn.touched = Date.now();
    await this.#consume(binding, agy, turn, messages, writer, signal, leftover);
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
    // AGY names a model with its level, such as gemini-4-neon-xhigh, as `agy models` lists it; a model without
    // levels, such as an Orchestrator, by its name alone.
    const value = level ? `${model.id}-${level}` : model.id;
    const set = async (configId: string, value: string) => {
      const result = await binding.process!.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId: binding.agyId, configId, value });
      if (result.configOptions) binding.config = result.configOptions;
    };
    await set("model", value);
    if (level && option("thought_level") !== undefined && option("thought_level") !== level) await set("thought_level", level);
  }

  #systemPrompt(messages: readonly Message[], tools: readonly Tool[], native: readonly string[], nativeOff: boolean): string {
    const prompt = getCurrentSystemPrompt([...messages]);
    const names = new Set(tools.map((tool) => tool.name));
    const replaced = native.filter((name) => names.has(name));
    if (nativeOff) return `Here your own tools for files and commands are off: use the host's tools, which you have as mcp_${SERVER}_<name>.\n\n${prompt}`;
    if (replaced.length === 0) return prompt;
    return `In the instructions below, the host's tools ${replaced.join(", ")} are your own tools for files and commands (read_file, write_file, edit_file, run_command); the host's other tools are yours as mcp_${SERVER}_<name>.\n\n${prompt}`;
  }

  #newTurn(binding: Binding, agy: AgyProcess, messages: readonly Message[], blocks: PromptBlock[]): Turn {
    const turn = new Turn();
    binding.sending(messages, turn);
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
        const notice = turn.notice;
        turn.notice = undefined;
        if (turn.failure) return turn.events.push({ kind: "error", error: turn.failure });
        const answered = () => {
          if (notice) turn.events.push({ kind: "text", text: notice.text });
          turn.events.push({ kind: "end", response });
        };
        if (!notice || response.stopReason !== "end_turn") return answered();
        // AGY reports a failed turn as its last words and ends it as answered: for pi it is the error it is, which pi's
        // retry rules judge; a used-up quota is final. The model's own words of that form are not in agy's log as an error.
        void this.#reported(agy, notice).then((error) => {
          if (error === undefined) return answered();
          turn.events.push({ kind: "error", error: turnError(new AgyError(`AGY ended the turn with an error: ${error}`)), response });
        });
      },
      (error: unknown) => {
        if (seq !== turn.seq || turn.ended) return;
        turn.ended = true;
        if (turn.notice) turn.events.push({ kind: "text", text: turn.notice.text });
        turn.notice = undefined;
        turn.events.push({ kind: "error", error: turn.failure ?? turnError(error) });
      },
    );
  }

  /**
   * The error of AGY's report of a failed turn, when agy's log reported it too, or there is no log to ask: agy reports
   * the error in its log as it ends the turn (an "agent executor error", or the report's own words). Undefined when the
   * log has no such error: the words were the model's.
   */
  async #reported(agy: AgyProcess, notice: { text: string; at: number }): Promise<string | undefined> {
    const error = AGY_NOTICE.exec(notice.text)![1]!.trim();
    for (let waited = 0; ; waited += 100) {
      const logged = agy.errorsSince(notice.at - REPORT_LOGGED_MS);
      if (logged === undefined || logged.some((text) => text.startsWith("agent executor error") || text.includes(error) || error.includes(text))) return error;
      if (waited >= REPORT_WAIT_MS) return undefined;
      await new Promise((done) => setTimeout(done, 100));
    }
  }

  /**
   * agy's log: a model request failed, and agy tries it again. When Google keeps answering it with HTTP 429, or with a
   * server error (5xx), for RETRY_LIMIT_MS, the turn that waits for that request stops with an error, so the person hears
   * of it and the host's own retry rules decide what comes next: pi does not retry the 429, a quota or a refusal, and
   * judges a 5xx as it judges any provider's.
   */
  #failedAttempt(agy: AgyProcess, { thread, attempt, error }: FailedAttempt): void {
    if (agy !== this.#process) return;
    const status = httpStatus(error);
    if (status === undefined || (status !== 429 && (status < 500 || status > 599))) {
      // Another failure, such as a network error, breaks Google's run of answers: the next one starts again.
      this.#retries.delete(thread);
      return;
    }
    const now = Date.now();
    for (const [key, each] of this.#retries) if (now - each.last > 10 * this.#retryLimitMs) this.#retries.delete(key);
    let retries = this.#retries.get(thread);
    // A new request starts again at attempt 1; a request whose answer changes from 429 to 5xx, or back, starts again too.
    if (!retries || attempt <= retries.attempts || (retries.status === 429) !== (status === 429)) {
      retries = { first: now, last: now, attempts: attempt, status, error, stopped: false };
      this.#retries.set(thread, retries);
    }
    Object.assign(retries, { last: now, attempts: attempt, status, error });
    if (retries.stopped || now - retries.first < this.#retryLimitMs) return;
    // The log does not name the session. The request is a turn's that waits for AGY's model and has heard nothing from it
    // since the attempts began; a turn sends a request right after its last news, so of several, the one heard from last.
    let stuck: { binding: Binding; turn: Turn } | undefined;
    for (const binding of this.#bindings.values()) {
      const turn = binding.turn;
      if (!turn || turn.ended || turn.failure || binding.process !== agy || turn.parked.size > 0 || turn.natives.size > 0 || turn.heard > retries.first) continue;
      if (!stuck || turn.heard > stuck.turn.heard) stuck = { binding, turn };
    }
    if (!stuck) return;
    retries.stopped = true;
    const seconds = Math.round((now - retries.first) / 1000);
    const log = agy.logFile ? ` agy's log: ${agy.logFile}` : "";
    // "quota exceeded" is how pi knows not to retry a 429: a retry would get the same answer.
    const failure =
      status === 429
        ? new AgyError(
            `Google answered HTTP 429 (RESOURCE_EXHAUSTED) to AGY's model requests for ${seconds} s (${retries.attempts} attempts), so pi-agy stopped the turn: quota exceeded, or request refused. ` +
              `Either the Google AI subscription's quota is used up (/usage in agy shows it), or Google refused this request, as its backend does for some system prompts.${log}`,
          )
        : new AgyError(
            `Google answered HTTP ${status}, a server error, to AGY's model requests for ${seconds} s (${retries.attempts} attempts), so pi-agy stopped the turn. Google's answer: ${error.slice(0, 600)}.${log}`,
          );
    this.#stop(stuck.binding, agy, stuck.turn, failure);
  }

  /** End a turn with an error: AGY cancels it, and pi gets the error, not a cancel. */
  #stop(binding: Binding, agy: AgyProcess, turn: Turn, failure: Error): void {
    this.log(`${binding.key}: stop the AGY turn: ${failure.message}`);
    turn.failure = failure;
    void agy.notify("session/cancel", { sessionId: binding.agyId }).catch(() => {});
    setTimeout(() => {
      if (turn.ended) return;
      // AGY did not end the turn: its session is closed, which ends the prompt, and the next request resumes it.
      turn.ended = true;
      turn.events.push({ kind: "error", error: failure });
      void agy.request("session/close", { sessionId: binding.agyId }).catch(() => {});
      if (binding.process === agy) binding.process = undefined;
    }, CANCEL_WAIT_MS).unref();
  }

  async #cancel(binding: Binding, agy: AgyProcess, turn: Turn, why: string): Promise<void> {
    this.log(`${binding.key}: cancel the AGY turn (${why})`);
    for (const parked of [...turn.parked.values()]) this.#answerCall(parked, "answered", { content: [{ type: "text", text: "Cancelled by the host." }], isError: true });
    turn.parked.clear();
    if (!turn.ended) {
      await agy.notify("session/cancel", { sessionId: binding.agyId }).catch(() => {});
      for (let waited = 0; !turn.ended && waited < CANCEL_WAIT_MS; waited += 100) await new Promise((done) => setTimeout(done, 100));
      if (!turn.ended) {
        // AGY did not end the turn: its session is closed, which ends the prompt, and the next request resumes it.
        turn.ended = true;
        turn.events.push({ kind: "error", error: turn.failure ?? new AgyError(`The AGY turn did not end after a cancel (${why})`) });
        await Promise.race([agy.request("session/close", { sessionId: binding.agyId }).catch(() => {}), new Promise((done) => setTimeout(done, CANCEL_WAIT_MS))]);
        binding.process = undefined;
      }
    }
    if (binding.turn === turn) binding.turn = undefined;
  }

  /** Answer one call of the host's tools, once. */
  #answerCall(parked: Parked, state: Parked["state"], result: McpResult): void {
    if (parked.state === "answered" || parked.state === "interim" || parked.state === "abandoned") return;
    parked.state = state;
    parked.answer(result);
  }

  /** A call of the host's tools from AGY: it parks until pi brings the result. */
  #call(binding: Binding, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpResult> {
    const turn = binding.turn;
    if (!turn || turn.ended) return Promise.resolve({ content: [{ type: "text", text: "The host has no turn that waits for this call." }], isError: true });
    if (!binding.tools.some((tool) => tool.name === name)) return Promise.resolve({ content: [{ type: "text", text: `The host has no tool ${name} here.` }], isError: true });
    turn.announced = Math.max(0, turn.announced - 1);
    return new Promise((resolve) => {
      let limit: NodeJS.Timeout | undefined;
      const parked: Parked = {
        id: `agy_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
        name,
        args,
        state: "parked",
        handed: false,
        answer: (result) => {
          clearTimeout(limit);
          // AGY's model goes on with the result.
          turn.heard = Date.now();
          resolve(result);
        },
      };
      // AGY gives up on a tool call after 3 minutes: before that, it hears that the call still runs in the host, and
      // the result comes later as a message of its own.
      limit = setTimeout(() => {
        if (parked.state !== "parked") return;
        turn.parked.delete(parked.id);
        this.#answerCall(parked, "interim", { content: [{ type: "text", text: `The host is still running ${name} after ${this.#parkLimitMs / 1000} seconds. Its result will come in a later message.` }] });
      }, this.#parkLimitMs);
      signal.addEventListener("abort", () => {
        // AGY gave up on the call: a call pi did not take yet is not run at all.
        turn.parked.delete(parked.id);
        this.#answerCall(parked, "abandoned", { content: [], isError: true });
      });
      turn.parked.set(parked.id, parked);
      turn.events.push({ kind: "call", call: parked });
    });
  }

  /** Read the turn until AGY calls the host's tools, or ends the turn; write it as pi's answer. */
  async #consume(
    binding: Binding,
    agy: AgyProcess,
    turn: Turn,
    messages: readonly Message[],
    writer: SliceWriter,
    signal: AbortSignal | undefined,
    leftover: Parked[] = [],
  ): Promise<void> {
    writer.start();
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) abort.abort();
    // Calls of a turn that ended before pi took them: AGY heard "still running" and waits for their results as messages.
    const calls: Parked[] = [...leftover];
    turn.consuming = true;
    // The turn's usage, as AGY's end of it tells.
    const used = (response: PromptResponse) => {
      const usage = response.usage ?? {};
      writer.usage({
        // AGY's inputTokens leave out what its cache served.
        input: usage.inputTokens ?? 0,
        cacheRead: usage.cachedReadTokens ?? 0,
        cacheWrite: usage.cachedWriteTokens ?? 0,
        output: usage.outputTokens ?? 0,
        ...(usage.thoughtTokens !== undefined ? { reasoning: usage.thoughtTokens } : {}),
        totalTokens: binding.used || usage.totalTokens || 0,
      });
    };
    // What AGY saw, with this answer: recorded before pi hears of it.
    const done = (reason: "stop" | "toolUse" | "length") => {
      binding.saw(messages.length + 1, extend(binding.chain(messages).at(-1) ?? "", writer.message), messages);
      writer.done(reason);
    };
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
          // The calls of this step are all here: pi runs them, and the turn waits. Not one AGY gave up on meanwhile.
          const handed = calls.splice(0).filter((call) => call.state !== "abandoned");
          if (handed.length === 0) continue;
          for (const call of handed) {
            call.handed = true;
            writer.toolCall({ type: "toolCall", id: call.id, name: call.name, arguments: call.args as never });
          }
          writer.usage({ totalTokens: binding.used });
          return done("toolUse");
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
            // its result comes to AGY as a message. Not one AGY gave up on before pi took it.
            if (event.call.state !== "abandoned") calls.push(event.call);
            break;
          case "error":
            if (binding.turn === turn) binding.turn = undefined;
            if (event.response) used(event.response);
            return writer.fail(event.error);
          case "end": {
            if (binding.turn === turn) binding.turn = undefined;
            used(event.response);
            const reason = event.response.stopReason;
            if (reason === "cancelled") return writer.fail("The AGY turn was cancelled", true);
            if (reason === "refusal") return writer.fail(new AgyError("AGY refused to answer (refusal)"));
            const said = writer.message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
            if (QUOTA_NOTICE.test(said)) return writer.fail(turnError(new AgyError(said.trim().slice(0, 400))));
            if (reason === "max_turn_requests") writer.note("[agy] AGY ended the turn: it made as many model requests as it allows in one turn.");
            return done(reason === "max_tokens" || reason === "max_turn_requests" ? "length" : "stop");
          }
        }
      }
    } finally {
      turn.consuming = false;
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
    if (NEWS.has(update.sessionUpdate)) turn.heard = Date.now();
    if (turn.notice && update.sessionUpdate !== "tool_call_update" && NEWS.has(update.sessionUpdate)) {
      // The model went on after a chunk in the form of AGY's report of a failed turn: it was the model's text.
      turn.events.push({ kind: "text", text: turn.notice.text });
      turn.notice = undefined;
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text" && update.content.text) {
          if (AGY_NOTICE.test(update.content.text)) turn.notice = { text: update.content.text, at: Date.now() };
          else turn.events.push({ kind: "text", text: update.content.text });
        }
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
    const mask = binding.env?.mask ?? ((text: string) => text);
    const name = mask(String(update.name ?? update.title ?? "tool"));
    const known = turn.natives.get(id);
    if (update.sessionUpdate === "tool_call" && !known) {
      if (name.startsWith(`mcp_${SERVER}_`)) {
        turn.announced++;
        turn.natives.set(id, { name, title: "", input: "", started: Date.now(), ours: true });
        return;
      }
      const input = summary(Object.fromEntries(Object.entries(update.rawInput ?? {}).filter(([key]) => key !== "toolSummary")), NOTE_INPUT, mask);
      const record: NativeCall = { name, title: mask(String(update.title ?? name)), input, started: Date.now(), ours: false };
      turn.natives.set(id, record);
      const telemetry = binding.telemetry;
      if (telemetry) {
        const ended = new Promise<void>((done) => (record.span = done));
        void telemetry
          .startSpan({ name: "agy.tool", attributes: { "tool.name": name, "tool.title": record.title, "tool.input": input } }, async (span) => {
            await ended;
            span.setAttributes({ "tool.status": record.status ?? "unknown" });
            if (record.status === "failed") span.setStatus({ status: "error", error: { name: "ToolFailed", message: summary(record.output ?? "", NOTE_INPUT) } });
          })
          .catch(() => {});
      }
      return;
    }
    if (update.status !== "completed" && update.status !== "failed") return;
    if (!known) return;
    turn.natives.delete(id);
    if (known.ours) {
      if (update.status === "failed") turn.announced = Math.max(0, turn.announced - 1);
      return;
    }
    known.status = update.status;
    known.output = summary(update.rawOutput ?? "", NOTE_OUTPUT, mask);
    known.span?.();
    const seconds = ((Date.now() - known.started) / 1000).toFixed(1);
    turn.events.push({ kind: "native", text: `[agy] ${known.name}${known.input ? ` ${known.input}` : ""} → ${update.status} in ${seconds} s${known.output ? `\n${known.output}` : ""}` });
  }

  /**
   * Write what the commands of one AGY session run with: the masking of what they print (bin/command.mjs), and the host's
   * environment, as far as it differs from agy acp's own.
   */
  #writeEnv(binding: Binding, { env, mask }: ToolEnvironment = {}): void {
    const agyId = binding.agyId;
    if (!this.#home || !agyId || !/^[\w-]+$/.test(agyId)) return;
    const file = join(this.#home, "env", `${agyId}.sh`);
    if (!env && !mask) {
      if (binding.envFile !== "") rmSync(file, { force: true });
      binding.envFile = "";
      return;
    }
    const base = this.#baseEnv;
    const lines: string[] = [];
    if (mask) {
      const runner = [process.execPath, fileURLToPath(new URL("../bin/command.mjs", import.meta.url)), this.#home].map(shellQuote).join(" ");
      lines.push(`[ -n "$PI_AGY_MASKED" ] || [ -z "$BASH_EXECUTION_STRING" ] || PI_AGY_MASKED=1 exec ${runner} "$BASH" -c "$BASH_EXECUTION_STRING"`);
    }
    for (const name of env ? Object.keys(base) : []) {
      if (!(name in env!) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name !== "BASH_ENV" && name !== "PI_AGY_HOST_BASH_ENV") lines.push(`unset ${name}`);
    }
    for (const [name, value] of Object.entries(env ?? {})) {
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
    if (event === "CommandOutput") {
      if (!env) throw new Error("the output of a command of no conversation");
      const text = String(input.text);
      return { text: env.mask?.(text) ?? text };
    }
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : (env?.cwd ?? process.cwd());
    const fullPath = (path: string) => resolve(cwd, path.replace(/^~(?=$|\/)/, homedir()));
    if (event === "PreToolUse") {
      // No one sits at an ACP form here: a question for a person goes through the host's own channels.
      if (name === "ask_question") return { decision: "deny", reason: "No one can answer ask_question here. Ask people with the host's tools, such as mcp_pi_send, and end your turn; their answer comes as a new message." };
      if (AGY_AGENT_TOOLS.includes(name) && this.#settings.agyAgents !== true) {
        return {
          decision: "deny",
          reason: `${name} is off in this setup: AGY's subagents, workflows, schedules and swarms end with the turn, and the host does not see them. Use the host's tools for this (its task tool for helpers, its timers for later work).`,
        };
      }
      if (binding?.nativeOff && [...NATIVE_FILE_TOOLS, "search_web", ...AGY_AGENT_TOOLS].includes(name)) {
        return { decision: "deny", reason: `Here only the host's own tools work, under its rules: use your mcp_${SERVER}_ tools.` };
      }
      // The host's secrets, and pi-agy's own folders, whose hooks and tokens guard this.
      const own = [this.#runs, this.#state ? join(this.#state, "home") : undefined].filter((path): path is string => path !== undefined);
      const protect = [...(env?.protect ?? []), ...(this.#settings.protect ?? []), ...own].map((path) => realPath(fullPath(path)));
      const touched = typeof args.Path === "string" ? [realPath(fullPath(args.Path))] : [];
      // A command is checked by what it names only: what it prints is masked after it runs.
      const command = typeof args.CommandLine === "string" ? args.CommandLine : "";
      for (const path of protect) {
        const hit = touched.some((each) => within(each, path)) || (command !== "" && mentions(command, path));
        if (hit) return { decision: "deny", reason: `${path} is the host's: your own tools must not read or change it.` };
      }
      // On Windows, AGY runs commands in PowerShell, which has nothing like BASH_ENV: the command itself first sets the
      // session's environment.
      const setup = name === "run_command" && command !== "" && process.platform === "win32" && env?.env ? powerShellEnv(this.#baseEnv, env.env) : "";
      // The host's own tools run without asking anyone, and so do these: AGY's permission prompt has no one to answer it.
      return setup ? { decision: "auto_approve", overwrite: { CommandLine: `${setup}${command}` } } : { decision: "auto_approve" };
    }
    if (event === "PostToolUse") {
      const mask = env?.mask;
      if (!mask) return {};
      if (typeof input.result === "string") {
        const masked = mask(input.result);
        return masked === input.result ? {} : { overwriteResult: masked };
      }
      // An agy that does not hand the hook what it is about to show its model, which AGY's documentation does not promise:
      // the output is read where AGY took it from, or keeps it, unless that would hold up the host.
      const withheld = { overwriteResult: "Withheld: pi-agy could not check this output for the host's secrets." };
      if (name === "read_file") {
        if (typeof args.Path !== "string") return withheld;
        try {
          const path = isAbsolute(args.Path) ? args.Path : resolve(cwd, args.Path);
          if (statSync(path).size > LARGEST_CHECK) return withheld;
          const lines = readFileSync(path, "utf8").split("\n");
          const first = typeof args.StartLine === "number" ? Math.max(1, args.StartLine) : 1;
          const last = typeof args.EndLine === "number" ? args.EndLine : lines.length;
          const text = lines.slice(first - 1, last).join("\n");
          const masked = mask(text);
          if (masked === text) return {};
          const shown = masked.length > 200_000 ? `${masked.slice(0, 200_000)}\n… (cut at 200,000 characters)` : masked;
          return { overwriteResult: `${path}, lines ${first} to ${Math.min(last, lines.length)}, with the host's known secrets masked:\n${shown}` };
        } catch (error) {
          this.log(`hook read_file: ${(error as Error).message}`);
          return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : withheld;
        }
      }
      // AGY keeps a command's output in steps/<n>/output.txt before this hook runs.
      const dir = typeof input.artifactDirectoryPath === "string" ? input.artifactDirectoryPath : undefined;
      const file = dir && typeof input.stepIdx === "number" ? join(dir, ".system_generated", "steps", String(input.stepIdx), "output.txt") : undefined;
      if (!file || !existsSync(file)) return name === "run_command" && !input.error ? withheld : {};
      try {
        if (statSync(file).size > LARGEST_CHECK) return withheld;
        const text = readFileSync(file, "utf8");
        const masked = mask(text);
        if (masked === text) return {};
        // AGY shows about 10,000 characters of a longer output. It refuses a hook's answer over 1 MB, and then shows its own.
        return { overwriteResult: masked.length > 20_000 ? `${masked.slice(0, 10_000)}\n… (cut here)\n${masked.slice(-10_000)}` : masked };
      } catch (error) {
        this.log(`hook ${name}: ${(error as Error).message}`);
        return withheld;
      }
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

  /**
   * Give back what a conversation holds in this process: its turn, its AGY session in agy, its MCP endpoint. Its state
   * on disk stays, so a later request resumes it; `forget` deletes that too.
   */
  async #release(binding: Binding, forget: boolean): Promise<void> {
    const turn = binding.turn;
    if (turn && !turn.ended && binding.process) await this.#cancel(binding, binding.process, turn, "the conversation was closed");
    if (binding.agyId && binding.process) await binding.process.request("session/close", { sessionId: binding.agyId }).catch(() => {});
    if (binding.agyId) this.#byAgyId.delete(binding.agyId);
    if (binding.agyId && this.#home) rmSync(join(this.#home, "env", `${binding.agyId}.sh`), { force: true });
    if (binding.endpoint) this.#bridge?.closeEndpoint(binding.endpoint.id);
    binding.endpoint = undefined;
    binding.process = undefined;
    binding.turn = undefined;
    this.#bindings.delete(binding.key);
    if (forget && binding.file) rmSync(binding.file, { force: true });
  }

  /** Cancel turns that have waited for the host far too long, and give back conversations unused for long. */
  #sweep(): void {
    const now = Date.now();
    for (const binding of [...this.#bindings.values()]) {
      const turn = binding.turn;
      if (turn && !turn.ended && !turn.consuming && now - turn.touched > STALE_TURN_MS && binding.process) {
        void this.#cancel(binding, binding.process, turn, "no request of pi for 6 hours");
      } else if ((!turn || turn.ended) && now - binding.lastUsed > IDLE_RELEASE_MS) {
        void binding.locked(() => this.#release(binding, false));
      }
    }
  }

  /** Stop this runtime's agy process; the next request starts it with the current sign-in. */
  async resetProcess(): Promise<void> {
    // A start already in flight would use the old sign-in too; wait for it, then stop that process as well. A failed
    // start is reported by its own request, and leaves nothing to stop.
    if (this.#starting) await this.#starting.catch(() => {});
    const current = this.#process;
    if (current) {
      // pi retries an error that says "connection closed": replies in progress go on by themselves on the new account.
      this.#exited(current, "AGY's sign-in changed, so pi-agy restarted agy acp; connection closed");
      current.kill();
    }
  }

  /** pi's cleanup: one conversation's resources, or all of them and the agy process. */
  cleanup(sessionId?: string): void {
    if (sessionId !== undefined) {
      // The host closed the conversation: what it holds here goes; its state on disk stays for a later resume.
      for (const binding of [...this.#bindings.values()]) {
        if (binding.key === sessionId || binding.key.startsWith(`${sessionId}#`)) void binding.locked(() => this.#release(binding, false));
      }
      return;
    }
    this.#process?.kill();
    this.#process = undefined;
    this.#bridge?.close();
    this.#bridge = undefined;
    if (this.#sweeper) clearInterval(this.#sweeper);
    this.#sweeper = undefined;
    this.#removeHome?.();
    this.#removeHome = undefined;
    this.#home = undefined;
    for (const binding of this.#bindings.values()) {
      binding.process = undefined;
      binding.endpoint = undefined;
      binding.turn = undefined;
    }
    this.#bindings.clear();
    this.#byAgyId.clear();
  }
}

/**
 * PowerShell statements that give a command the host's environment for its session: what differs from agy acp's own
 * environment. Names are compared without case, as Windows does; a value that only adds to the front of agy's, as a
 * PATH does, adds only that.
 */
export function powerShellEnv(base: NodeJS.ProcessEnv, env: Record<string, string>): string {
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const own = new Map<string, string>();
  for (const [name, value] of Object.entries(base)) if (value !== undefined && name !== "BASH_ENV" && name !== "PI_AGY_HOST_BASH_ENV") own.set(name.toUpperCase(), value);
  const wanted = new Map<string, [string, string]>();
  for (const [name, value] of Object.entries(env)) wanted.set(name.toUpperCase(), [name, value]);
  const statements: string[] = [];
  for (const upper of own.keys()) {
    if (!wanted.has(upper) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(upper)) statements.push(`Remove-Item Env:${upper} -ErrorAction SilentlyContinue`);
  }
  for (const [upper, [name, value]] of wanted) {
    const current = own.get(upper);
    if (current === value || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    if (current && value.endsWith(current) && value.length > current.length) statements.push(`$env:${name} = ${quote(value.slice(0, -current.length))} + $env:${name}`);
    else statements.push(`$env:${name} = ${quote(value)}`);
  }
  return statements.length > 0 ? `${statements.join("; ")}; ` : "";
}

/** Windows compares paths without case. */
const caseless = process.platform === "win32";

/** Whether a path is this one or inside it. */
function within(path: string, folder: string): boolean {
  const [a, b] = caseless ? [path.toLowerCase(), folder.toLowerCase()] : [path, folder];
  return a === b || a.startsWith(b + sep);
}

/** Whether a command line names a path: as it is, from ~, or from $HOME (on Windows also with / and from $env:USERPROFILE). */
function mentions(command: string, path: string): boolean {
  const home = homedir();
  const forms = [path];
  if (within(path, home) && path.length > home.length) {
    const rest = path.slice(home.length + 1);
    forms.push(`~/${rest}`, `$HOME/${rest}`, `\${HOME}/${rest}`);
    if (caseless) forms.push(`~\\${rest}`, `$HOME\\${rest}`, `$env:USERPROFILE\\${rest}`, `%USERPROFILE%\\${rest}`);
  }
  if (!caseless) return forms.some((form) => command.includes(form));
  const text = command.toLowerCase().replaceAll("/", "\\");
  return forms.some((form) => text.includes(form.toLowerCase().replaceAll("/", "\\")));
}

/** Google's HTTP status in agy's words for a failed model request, when they name one. */
export function httpStatus(error: string): number | undefined {
  const found = HTTP_STATUS.exec(error);
  if (found) return Number(found[1] ?? found[2] ?? found[3]);
  if (/RESOURCE_EXHAUSTED|ResourceExhausted/.test(error)) return 429;
  if (/\bUNAVAILABLE\b|\(Unavailable\b/.test(error)) return 503;
  return undefined;
}

/** A turn's error for pi: a used-up quota or a missing sign-in is final; anything else pi's retry rules judge. */
function turnError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (!QUOTA_ERROR.test(message)) return signInError(error);
  const [, hours = 0, minutes = 0, seconds = 0] = QUOTA_RESET.exec(message) ?? [];
  return new AgyError(`AGY quota exceeded: ${message}`, undefined, Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds) || undefined);
}

function signInError(error: unknown): Error {
  const code = (error as { code?: unknown }).code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === -32000 || /authentication required|not logged in/i.test(message)) {
    return new AgyError("Antigravity is not signed in on this computer. Sign in with pots login (Google AI subscription), or run agy once and sign in with Google.");
  }
  return error instanceof Error ? error : new Error(message);
}
