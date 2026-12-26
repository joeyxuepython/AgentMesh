import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import process from "node:process";
import readline from "node:readline";

export type RpcId = number | string;

export interface RpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface RpcRequest {
  id: RpcId;
  method: string;
  params: Record<string, unknown>;
}

export interface RpcNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface RequestOptions {
  /** Overrides default timeout. Set to 0 to disable timeout (e.g. ACP session/prompt). */
  timeoutMs?: number;
}

export interface JsonRpcClientOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  label?: string;
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export class JsonRpcTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms.`);
    this.name = "JsonRpcTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_STDERR_CHARS = 32_768;
const SIGTERM_GRACE_MS = 1_000;
const SIGKILL_GRACE_MS = 2_000;

function appendTail(current: string, addition: string, limit: number): string {
  const combined = current + addition;
  return combined.length <= limit ? combined : combined.slice(-limit);
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function resolveBinary(envVar: string, name: string, fallbacks: string[]): string {
  const fromEnv = process.env[envVar]?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return fromEnv || name;
}

/**
 * Stdio newline-delimited JSON-RPC 2.0 client.
 *
 * Wire quirk: `codex app-server` omits `"jsonrpc": "2.0"` on responses, so
 * incoming messages are dispatched by inspecting `id` and `method` rather
 * than strictly checking `jsonrpc`.
 */
export class JsonRpcClient {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly requestTimeoutMs: number;
  readonly label: string;

  private child: ChildProcessWithoutNullStreams | null = null;
  private lines: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<RpcId, PendingRequest>();
  private readonly notificationHandlers = new Set<(msg: RpcNotification) => void>();
  private readonly serverRequestHandlers = new Set<(msg: RpcRequest) => void>();
  private readonly closeHandlers = new Set<(err: Error | null) => void>();
  private startPromise: Promise<void> | null = null;
  private exitPromise: Promise<void> | null = null;
  private resolveExit: (() => void) | null = null;
  private closed = false;
  private closing = false;
  private exited = false;
  private capturedStderr = "";
  private detachParentExitGuard: (() => void) | null = null;

  constructor(options: JsonRpcClientOptions) {
    this.command = options.command;
    this.args = options.args;
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.label = options.label ?? `${options.command} ${options.args.join(" ")}`.trim();
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.exited && !this.closed;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  get stderrTail(): string {
    return this.capturedStderr.trim();
  }

  start(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = this.spawnProcess();
    }
    return this.startPromise;
  }

  private async spawnProcess(): Promise<void> {
    if (this.closed) {
      throw new Error(`JsonRpcClient (${this.label}) is closed.`);
    }

    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    this.child = child;
    this.exited = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });

    child.stderr.on("data", (chunk: string) => {
      this.capturedStderr = appendTail(this.capturedStderr, chunk, MAX_STDERR_CHARS);
    });

    const parentExitGuard = (): void => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    };
    process.on("exit", parentExitGuard);
    this.detachParentExitGuard = () => process.removeListener("exit", parentExitGuard);

    child.on("error", (err) => {
      this.handleExit(new Error(`Failed to spawn "${this.label}": ${err.message}`));
    });

    child.on("exit", (code, signal) => {
      this.exited = true;
      this.detachParentExitGuard?.();
      this.detachParentExitGuard = null;
      const expected = this.closing || code === 0;
      const detail = expected
        ? null
        : new Error(
            `"${this.label}" exited ${signal ? `with signal ${signal}` : `with code ${String(code)}`}${
              this.stderrTail ? `: ${this.stderrTail.slice(-1000)}` : ""
            }`,
          );
      this.handleExit(detail);
    });

    this.lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lines.on("line", (line) => this.handleLine(line));
  }

  onNotification(handler: (msg: RpcNotification) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  onServerRequest(handler: (msg: RpcRequest) => void): () => void {
    this.serverRequestHandlers.add(handler);
    return () => this.serverRequestHandlers.delete(handler);
  }

  onClose(handler: (err: Error | null) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<unknown> {
    if (!this.child || this.closed || this.exited) {
      return Promise.reject(new Error(`JsonRpcClient (${this.label}) is not running.`));
    }
    const id = this.nextId++;
    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : this.requestTimeoutMs;

    return new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new JsonRpcTimeoutError(method, timeoutMs));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  respond(id: RpcId, result: unknown): void {
    this.writeMessage({ jsonrpc: "2.0", id, result });
  }

  respondError(id: RpcId, code: number, message: string, data?: unknown): void {
    const error: RpcErrorObject = data === undefined ? { code, message } : { code, message, data };
    this.writeMessage({ jsonrpc: "2.0", id, error });
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.child || this.closed || this.exited || !this.child.stdin.writable) {
      throw new Error(`JsonRpcClient (${this.label}) stdin is not writable.`);
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.capturedStderr = appendTail(this.capturedStderr, `\n[non-json stdout] ${line}`, MAX_STDERR_CHARS);
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    const msg = parsed as Record<string, unknown>;
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      const id = msg.id as RpcId;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error !== undefined && msg.error !== null) {
        const errObj = asObject(msg.error);
        const code = typeof errObj.code === "number" ? errObj.code : -32000;
        const message = typeof errObj.message === "string" ? errObj.message : `JSON-RPC error ${code}`;
        pending.reject(new JsonRpcError(message, code, errObj.data));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      const req: RpcRequest = {
        id: msg.id as RpcId,
        method: msg.method as string,
        params: asObject(msg.params),
      };
      for (const handler of this.serverRequestHandlers) {
        handler(req);
      }
      return;
    }

    if (hasMethod) {
      const notif: RpcNotification = {
        method: msg.method as string,
        params: asObject(msg.params),
      };
      for (const handler of this.notificationHandlers) {
        handler(notif);
      }
    }
  }

  private handleExit(err: Error | null): void {
    this.lines?.close();
    this.lines = null;
    this.resolveExit?.();
    this.resolveExit = null;

    const closeErr = err ?? new Error(`JsonRpcClient (${this.label}) closed.`);
    for (const [id, pending] of this.pending.entries()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(closeErr);
      this.pending.delete(id);
    }

    for (const handler of this.closeHandlers) {
      handler(err);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    this.closed = true;
    this.detachParentExitGuard?.();
    this.detachParentExitGuard = null;

    const child = this.child;
    if (!child || this.exited || child.exitCode !== null) {
      this.handleExit(null);
      return;
    }

    try {
      child.stdin.end();
    } catch {
      // ignore
    }

    const waitFor = async (ms: number): Promise<boolean> => {
      if (!this.exitPromise || this.exited) return true;
      return Promise.race([
        this.exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), ms);
          t.unref?.();
        }),
      ]);
    };

    if (!(await waitFor(SIGTERM_GRACE_MS))) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (!(await waitFor(SIGKILL_GRACE_MS))) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        await waitFor(500);
      }
    }
  }
}
