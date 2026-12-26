// The one `agy acp` process of this host process, and the ACP connection to it. Google's own CLI, as the user installed
// it with Google's install script, unmodified: pi-agy starts it with documented flags only and talks ACP to it. The
// sign-in is AGY's own; pi-agy never reads its tokens.

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { client, ndJsonStream } from "@agentclientprotocol/sdk";

/** pi-agy's own version, as AGY's client info. */
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** What a session/update notification carries, as far as pi-agy reads it. */
export interface SessionUpdate {
  sessionUpdate: string;
  content?: { type: string; text?: string };
  toolCallId?: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  used?: number;
  size?: number;
  [key: string]: unknown;
}

export interface PromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface PromptResponse {
  stopReason: string;
  usage?: PromptUsage;
}

export interface ConfigOption {
  id: string;
  currentValue?: string;
  options?: { value: string; name?: string }[];
}

export interface SessionInfo {
  sessionId: string;
  models?: { availableModels?: { modelId: string; name?: string }[]; currentModelId?: string };
  configOptions?: ConfigOption[];
}

/** An error from the ACP connection or from AGY, with AGY's JSON-RPC code when it gave one. */
export class AgyError extends Error {
  readonly code: number | undefined;
  /** For a used-up quota: in how many seconds it resets, when Google names it. */
  readonly resetsIn: number | undefined;
  constructor(message: string, code?: number, resetsIn?: number) {
    super(message);
    this.code = code;
    this.resetsIn = resetsIn;
  }
}

/** A model request that failed and that agy tries again, as its log tells: over ACP, agy says nothing of it. */
export interface FailedAttempt {
  /** The thread in agy's log: the attempts of one request share it. */
  thread: string;
  attempt: number;
  /** agy's words, such as "transport error (ResourceExhausted, HTTP 429): …". */
  error: string;
}

/** The handlers the runtime gives: updates of a session, and the permission AGY asks for a tool call. */
export interface AgyHandlers {
  update(sessionId: string, update: SessionUpdate): void;
  permission(sessionId: string, toolCall: Record<string, unknown>): "allow" | "deny";
  exited(process: AgyProcess, reason: string): void;
  failedAttempt?(process: AgyProcess, attempt: FailedAttempt): void;
}

/** Google's install script for the Antigravity CLI, as its install page gives it for this system. */
export const INSTALL = process.platform === "win32" ? "irm https://antigravity.google/cli/install.ps1 | iex" : "curl -fsSL https://antigravity.google/cli/install.sh | bash";

/**
 * Where Google's install script puts agy: ~/.local/bin/agy, and %LOCALAPPDATA%\agy\bin\agy.exe on Windows. The script
 * adds that folder to the PATH of new terminals only, and a service keeps the PATH it was installed with.
 */
export function installedAgy(): string {
  return process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "agy", "bin", "agy.exe") : join(homedir(), ".local", "bin", "agy");
}

/** Where the agy command is: settings, PATH, then where Google's install script puts it. */
export function findAgy(configured?: string): string | undefined {
  if (configured) return existsSync(configured) ? configured : undefined;
  const names = process.platform === "win32" ? ["agy.exe"] : ["agy"];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    for (const name of names) if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  const installed = installedAgy();
  return existsSync(installed) ? installed : undefined;
}

/** AGY's settings file, where its AI credits switch (useG1Credits) lives. */
export function agySettingsPath(): string {
  return join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

/**
 * A new file for the log of an agy acp that pi-agy starts: in agy's own log folder, named as agy names its own, so it
 * is where people look for it. With milliseconds, so an agy that replaces another at once does not go on in its log,
 * where that one says that it stops.
 */
export function agyLogFile(): string {
  const dir = join(homedir(), ".gemini", "antigravity-cli", "log");
  mkdirSync(dir, { recursive: true });
  const now = new Date();
  const two = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}_${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, "0")}`;
  return join(dir, `acp-server-${stamp}-pi-agy-${process.pid}.log`);
}

/** Whether this agy acp takes --log-file. */
export function offersLogFile(command: string): Promise<boolean> {
  return new Promise((done) => {
    execFile(command, ["acp", "--help"], { timeout: 15_000, windowsHide: true }, (_error, stdout, stderr) => done(`${stdout}${stderr}`.includes("--log-file")));
  });
}

/**
 * Why pi-agy must not run: AI credits are on, so AGY could spend paid credits when the subscription's quota runs out.
 * pi-agy never turns them on or off itself; the person decides, at AGY's /config. Undefined when they are off.
 */
export function creditsProblem(path = agySettingsPath()): string | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    // No settings file: AGY's default, credits off. A file pi-agy cannot read could hold anything.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return `pi-agy cannot read AGY's settings (${path}), so it cannot tell whether AI credits are off: ${(error as Error).message}`;
  }
  let settings: { useG1Credits?: unknown } | null;
  try {
    settings = JSON.parse(withoutComments(text.replace(/^\uFEFF/, ""))) as { useG1Credits?: unknown } | null;
  } catch {
    settings = null;
  }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return `pi-agy cannot read AGY's settings (${path}), so it cannot tell whether AI credits are off`;
  if (settings.useG1Credits === undefined || settings.useG1Credits === false) return undefined;
  return `AI credits are on in AGY (useG1Credits in ${path}): when the subscription's quota runs out, AGY would spend paid credits. pi-agy does not run with them on. Turn "Use AI Credits" off in agy's /config, or set "useG1Credits": false.`;
}

/** JSON with comments (AGY's schema allows them) as plain JSON: // and /* *\/ outside strings go, and trailing commas. */
function withoutComments(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"') {
      const end = /"(?:[^"\\]|\\.)*"/y;
      end.lastIndex = index;
      const string = end.exec(text)?.[0] ?? text.slice(index);
      out += string;
      index += string.length - 1;
    } else if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n" && text[index] !== "\r") index++;
      out += "\n";
    } else if (char === "/" && text[index + 1] === "*") {
      const close = text.indexOf("*/", index + 2);
      index = close < 0 ? text.length : close + 1;
    } else out += char;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export interface AgyProcessOptions {
  command: string;
  /** The folder agy acp starts in. AGY reads its .agents/ as a workspace of every session: pi-agy's hooks are there. */
  home: string;
  env: NodeJS.ProcessEnv;
  /** More documented flags of agy acp. */
  args?: string[];
  /** Where agy writes its log (--log-file); pi-agy reads it while requests run. */
  logFile?: string;
  handlers: AgyHandlers;
  log: (message: string) => void;
}

const START_TIMEOUT_MS = 60_000;
/** How often pi-agy reads what agy's log gained, while requests run. */
const LOG_POLL_MS = 500;
/** A line of agy's log on a failed attempt: I1202 08:14:07.806013     519 run.go:308] Run: attempt 1 failed (…), retrying in 4s */
const FAILED_ATTEMPT = /^[IWEF]\d{4} [\d:.]+\s+(\d+) [^\]]*\] Run: attempt (\d+) failed \((.*)\), retrying in /;
/** A line of agy's log on an error it reports: E1204 14:44:39.169616     142 errorreport.go:282] agent executor error: … */
const ERROR_REPORT = /^E\d{4} [\d:.]+\s+\d+ errorreport\.go:\d+\] (.*)$/;
/** A line of agy's log when it is told to stop: I1225 18:02:00.385730      66 serve.go:74] Received signal terminated, shutting down */
const STOPPING = /^[IWEF]\d{4} [\d:.]+\s+\d+ [^\]]*\] (?:Received|Got) signal (\w+), shutting down/;
/** How many of agy's newest error reports pi-agy keeps. */
const ERRORS_KEPT = 50;

/** One running `agy acp`. Its sessions die with it; a new one resumes them. */
export class AgyProcess {
  readonly #child: ChildProcess;
  readonly #agent: { request: <R>(method: string, params?: unknown) => Promise<R>; notify: (method: string, params?: unknown) => Promise<void> };
  readonly #handlers: AgyHandlers;
  #exited: string | undefined;
  /** Requests in flight. Only they keep the host process alive: an idle agy acp does not keep `pi -p` from exiting. */
  #inFlight = 0;
  /** agy's log, and how far pi-agy has read it. */
  readonly #log: { file: string; offset: number; decoder: StringDecoder; rest: string; timer?: NodeJS.Timeout } | undefined;
  /** The newest errors agy's log reported, and when pi-agy read them. */
  readonly #errors: { at: number; text: string }[] = [];
  /** The signal that told agy to stop, as its log names it. */
  #stopping: string | undefined;
  readonly ready: Promise<{ version: string; appendSystemPrompt: boolean; resume: boolean; close: boolean }>;

  constructor(options: AgyProcessOptions) {
    this.#handlers = options.handlers;
    const logArgs = options.logFile ? ["--log-file", options.logFile] : [];
    this.#log = options.logFile ? { file: options.logFile, offset: 0, decoder: new StringDecoder("utf8"), rest: "" } : undefined;
    this.#child = spawn(options.command, ["acp", "--disable-telemetry", ...logArgs, ...(options.args ?? [])], { cwd: options.home, env: options.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#hold(false);
    let stderr = "";
    this.#child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4_000);
    });
    const app = client({ name: "pi-agy" })
      .onNotification("session/update", async ({ params }) => {
        const { sessionId, update } = params as unknown as { sessionId: string; update: SessionUpdate };
        this.#handlers.update(sessionId, update);
      })
      .onRequest("session/request_permission", async ({ params }) => {
        const { sessionId, toolCall, options: choices } = params as unknown as { sessionId: string; toolCall: Record<string, unknown>; options: { optionId: string; kind: string }[] };
        const decision = this.#handlers.permission(sessionId, toolCall);
        const choice = choices.find((option) => option.kind === (decision === "allow" ? "allow_once" : "reject_once")) ?? choices.find((option) => option.kind.startsWith(decision === "allow" ? "allow" : "reject"));
        return choice ? { outcome: { outcome: "selected", optionId: choice.optionId } } : { outcome: { outcome: "cancelled" } };
      })
      .onRequest("*", async (context) => {
        // fs, terminal and forms were not offered in initialize; anything else is unknown.
        throw new AgyError(`pi-agy does not handle ${context.method}`, -32601);
      })
      .onNotification("*", async () => {});
    const connection = app.connect(ndJsonStream(Writable.toWeb(this.#child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(this.#child.stdout!) as ReadableStream<Uint8Array>));
    this.#agent = connection.agent as unknown as { request: <R>(method: string, params?: unknown) => Promise<R>; notify: (method: string, params?: unknown) => Promise<void> };
    const ended = (reason: string) => {
      if (this.#exited !== undefined) return;
      this.#exited = reason;
      clearInterval(this.#log?.timer);
      connection.close(new AgyError(reason));
      this.#handlers.exited(this, reason);
    };
    this.#child.on("error", (error) => ended(`agy acp could not start: ${error.message}`));
    this.#child.on("exit", (code, signal) => ended(`agy acp exited (${signal ?? `code ${code}`}); connection closed${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1)}` : ""}`));
    // agy acp ends with its host process, also when that one exits without closing it.
    const stop = () => this.kill();
    process.once("exit", stop);
    this.#child.once("exit", () => process.off("exit", stop));
    // An agy that does not answer initialize in time is ended, not left waiting.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AgyError(`agy acp did not start within ${START_TIMEOUT_MS / 1000} seconds`)), START_TIMEOUT_MS);
    });
    this.ready = Promise.race([this.#initialize(), late]).finally(() => clearTimeout(timer));
    this.ready.catch(() => this.kill());
  }

  get exited(): string | undefined {
    return this.#exited;
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  get logFile(): string | undefined {
    return this.#log?.file;
  }

  async #initialize() {
    const result = await this.request<{
      agentInfo?: { version?: string };
      agentCapabilities?: { sessionCapabilities?: { resume?: object; close?: object }; _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } } };
    }>("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "pi-agy", title: "pi-agy (pi and Pots)", version: VERSION },
    });
    const capabilities = result.agentCapabilities ?? {};
    return {
      version: result.agentInfo?.version ?? "unknown",
      appendSystemPrompt: capabilities._meta?.antigravity?.systemPrompt?.append === true,
      resume: capabilities.sessionCapabilities?.resume !== undefined,
      close: capabilities.sessionCapabilities?.close !== undefined,
    };
  }

  /**
   * A request to AGY; its JSON-RPC errors come back as AgyError with their code. An agy that is told to stop (SIGTERM,
   * such as when memory runs out) ends every open turn as if its model had answered, and exits a moment later: only its
   * log, written first, tells. What it answers then is an error, in the words pi retries.
   */
  async request<R>(method: string, params?: unknown): Promise<R> {
    if (this.#exited !== undefined) throw new AgyError(this.#exited);
    if (this.#inFlight++ === 0) this.#hold(true);
    let result: R;
    try {
      result = await this.#agent.request<R>(method, params);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      throw new AgyError(this.#exited ?? this.#stopped() ?? (error instanceof Error ? error.message : String(error)), typeof code === "number" ? code : undefined);
    } finally {
      if (--this.#inFlight === 0) this.#hold(false);
    }
    const stopped = this.#stopped();
    if (stopped) throw new AgyError(stopped);
    return result;
  }

  /** Whether the agy process and its pipes keep the host process alive. The log is read while they do. */
  #hold(on: boolean): void {
    for (const handle of [this.#child, this.#child.stdin, this.#child.stdout, this.#child.stderr] as unknown as ({ ref?: () => void; unref?: () => void } | null)[]) {
      if (on) handle?.ref?.();
      else handle?.unref?.();
    }
    const log = this.#log;
    if (!log) return;
    if (on && !log.timer && this.#exited === undefined) log.timer = setInterval(() => this.#readLog(), LOG_POLL_MS).unref();
    else if (!on && log.timer) {
      clearInterval(log.timer);
      log.timer = undefined;
    }
  }

  /** Why what agy says does not count any more: it was told to stop, as its log says, the log read up to now. */
  #stopped(): string | undefined {
    if (this.#log) this.#readLog();
    return this.#stopping && `agy acp was told to stop (${this.#stopping}); connection closed`;
  }

  /** The errors agy's log reported since a time, the log read up to now. Undefined without a log. */
  errorsSince(since: number): string[] | undefined {
    if (!this.#log) return undefined;
    this.#readLog();
    return this.#errors.filter((each) => each.at >= since).map((each) => each.text);
  }

  /** What agy's log gained: its failed attempts go to the handler; its error reports are kept. */
  #readLog(): void {
    const log = this.#log!;
    let text = "";
    try {
      const fd = openSync(log.file, "r");
      try {
        const size = fstatSync(fd).size;
        if (size < log.offset) log.offset = 0;
        while (log.offset < size) {
          const buffer = Buffer.alloc(Math.min(size - log.offset, 1 << 20));
          const read = readSync(fd, buffer, 0, buffer.length, log.offset);
          if (read <= 0) break;
          log.offset += read;
          text += log.decoder.write(buffer.subarray(0, read));
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // Not there yet, or gone: nothing to read.
      return;
    }
    if (text === "") return;
    const lines = (log.rest + text).split("\n");
    log.rest = lines.pop() ?? "";
    for (const line of lines) {
      const match = FAILED_ATTEMPT.exec(line);
      if (match) this.#handlers.failedAttempt?.(this, { thread: match[1]!, attempt: Number(match[2]), error: match[3]! });
      this.#stopping ??= STOPPING.exec(line)?.[1];
      const reported = ERROR_REPORT.exec(line);
      if (reported) {
        this.#errors.push({ at: Date.now(), text: reported[1]! });
        if (this.#errors.length > ERRORS_KEPT) this.#errors.shift();
      }
    }
  }

  /** A notification to AGY, such as session/cancel. */
  async notify(method: string, params?: unknown): Promise<void> {
    if (this.#exited !== undefined) return;
    await this.#agent.notify(method, params);
  }

  kill(): void {
    if (this.#exited === undefined) this.#child.kill();
  }
}
