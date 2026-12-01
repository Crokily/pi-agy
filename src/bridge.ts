// The local HTTP server between AGY and the host: one MCP endpoint per session for the host's tools that AGY has no tool
// of its own for, and the endpoint pi-agy's hooks call. Only on 127.0.0.1, and every request needs a random token that
// only AGY and its hooks are given.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/** A tool as MCP lists it. */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A tool call's result as MCP returns it. */
export interface McpResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

/** What one MCP endpoint serves: the tools of one session, and their calls. */
export interface McpEndpoint {
  tools(): McpTool[];
  /** progress: tell AGY the call still runs, so it waits. */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal, progress: () => void): Promise<McpResult>;
}

const PROGRESS_MS = 30_000;

export class Bridge {
  readonly #server: HttpServer;
  readonly #endpoints = new Map<string, McpEndpoint>();
  readonly #hookToken = randomBytes(24).toString("base64url");
  #port = 0;
  readonly ready: Promise<void>;

  readonly #hook: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly #log: (message: string) => void;

  constructor(hook: (input: Record<string, unknown>) => Promise<Record<string, unknown>>, log: (message: string) => void) {
    this.#hook = hook;
    this.#log = log;
    this.#server = createServer((request, response) => {
      this.#handle(request, response).catch((error: unknown) => {
        this.#log(`bridge: ${error instanceof Error ? error.message : String(error)}`);
        if (!response.headersSent) response.writeHead(500).end();
      });
    });
    // A call of the host's tools can take hours, such as a child's wait: no timeout of Node's ends it.
    this.#server.requestTimeout = 0;
    this.#server.headersTimeout = 0;
    this.#server.timeout = 0;
    this.#server.keepAliveTimeout = 60_000;
    this.ready = new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => {
        this.#port = (this.#server.address() as AddressInfo).port;
        resolve();
      });
    });
    // Neither the server nor AGY's kept-alive connections keep the host process alive: a turn in flight does (AgyProcess).
    this.#server.unref();
    this.#server.on("connection", (socket) => socket.unref());
  }

  /** The hook endpoint, for the environment of agy's hook commands. */
  get hookUrl(): string {
    return `http://127.0.0.1:${this.#port}/hook`;
  }

  get hookToken(): string {
    return this.#hookToken;
  }

  /** A new MCP endpoint; its ACP description for session/new and session/resume. */
  open(name: string, endpoint: McpEndpoint): { id: string; server: { type: "http"; name: string; url: string; headers: { name: string; value: string }[] } } {
    const id = randomBytes(24).toString("base64url");
    this.#endpoints.set(id, endpoint);
    return { id, server: { type: "http", name, url: `http://127.0.0.1:${this.#port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${id}` }] } };
  }

  closeEndpoint(id: string): void {
    this.#endpoints.delete(id);
  }

  close(): void {
    this.#server.close();
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";
    if (url.pathname === "/hook" && request.method === "POST") {
      if (!same(token, this.#hookToken)) return void response.writeHead(401).end();
      const input = JSON.parse((await body(request)) || "{}") as Record<string, unknown>;
      const output = await this.#hook(input);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(output));
      return;
    }
    if (url.pathname !== "/mcp") return void response.writeHead(404).end();
    const endpoint = this.#endpoints.get(token);
    if (!endpoint) return void response.writeHead(401).end();
    // Stateless: AGY's MCP client sends each request on its own; one MCP server per request answers it.
    const server = new Server({ name: "pi", version: "0.1.0" }, { capabilities: { tools: { listChanged: true } } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      // Loaded up front: AGY gives the model these tools directly, without a step that reads their schemas first.
      tools: endpoint.tools().map((tool) => ({ ...tool, _meta: { "antigravity/alwaysLoad": true } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
      const progressToken = call.params._meta?.progressToken;
      let count = 0;
      const progress = () => {
        if (progressToken === undefined) return;
        count++;
        extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: count } }).catch(() => {});
      };
      const timer = setInterval(progress, PROGRESS_MS);
      try {
        return (await endpoint.call(call.params.name, (call.params.arguments ?? {}) as Record<string, unknown>, extra.signal, progress)) as never;
      } finally {
        clearInterval(timer);
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    const text = request.method === "POST" ? await body(request) : "";
    await transport.handleRequest(request, response, text ? JSON.parse(text) : undefined);
  }
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function body(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      text += chunk;
    });
    request.on("end", () => resolve(text));
    request.on("error", reject);
  });
}
