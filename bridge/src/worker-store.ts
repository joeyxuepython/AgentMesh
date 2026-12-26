import process from "node:process";
import type { RpcId } from "./jsonrpc-client.js";

export type WorkerStatus =
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "interrupted"
  | "archived";

export interface WorkerEvent {
  seq: number;
  ts: string;
  type: string;
  summary: string;
  turnId?: string;
  data?: unknown;
}

export interface PendingApproval {
  requestId: string;
  rpcId: RpcId;
  agentId: string;
  threadId: string;
  method: string;
  summary: string;
  params: Record<string, unknown>;
  createdAt: string;
}

export interface WorkerRecord {
  agentId: string;
  threadId: string;
  label: string | null;
  cwd: string | null;
  model: string | null;
  modeOrSandbox: string | null;
  status: WorkerStatus;
  activeTurnId: string | null;
  lastTurnId: string | null;
  lastTurnStatus: string | null;
  lastMessage: string;
  finalMessage: string;
  messageBuffers: Map<string, string>;
  lastPlan: unknown;
  lastDiff: string;
  tokenUsage: unknown;
  error: unknown;
  queuedPrompts: string[];
  pendingRequestIds: Set<string>;
  events: WorkerEvent[];
  nextSeq: number;
  watchdogMs: number | null;
  watchdogTimer: NodeJS.Timeout | null;
  createdAt: string;
  updatedAt: string;
}

export interface LeanWorkerResult {
  agentId: string;
  threadId: string;
  label: string | null;
  status: WorkerStatus;
  done: boolean;
  message: string;
  error: unknown;
  pendingRequests: Array<{
    requestId: string;
    method: string;
    summary: string;
    params: Record<string, unknown>;
  }>;
  tokens: unknown;
  queuedPromptsCount: number;
  updatedAt: string;
}

export interface WaitResult {
  timedOut: boolean;
  aborted: boolean;
  readyAgentIds: string[];
  workers: LeanWorkerResult[];
}

export interface WorkerStoreOptions {
  idPrefix: string;
  maxWorkers?: number;
  maxActive?: number;
  maxEvents?: number;
  maxTextChars?: number;
  onWatchdogExpire?: (agentId: string) => void | Promise<void>;
}

const DEFAULT_MAX_WORKERS = 32;
const DEFAULT_MAX_ACTIVE = 10;
const DEFAULT_MAX_EVENTS = 200;
const DEFAULT_MAX_TEXT_CHARS = 32_000;
const EXTRA_PATH_DIRS = ["/opt/homebrew/bin", `${process.env.HOME}/.local/bin`, "/usr/local/bin"];

export function isTerminalStatus(status: WorkerStatus): boolean {
  return status === "completed" || status === "failed" || status === "interrupted" || status === "archived";
}

export function isReadyStatus(status: WorkerStatus): boolean {
  return isTerminalStatus(status) || status === "waiting";
}

export function isActiveStatus(status: WorkerStatus): boolean {
  return status === "starting" || status === "running" || status === "waiting";
}

export function tailText(text: string, limit = DEFAULT_MAX_TEXT_CHARS): string {
  return text.length <= limit ? text : text.slice(-limit);
}

export function ensurePath(currentPath?: string): string {
  const existing = (currentPath ?? "").split(":").filter(Boolean);
  const missing = EXTRA_PATH_DIRS.filter((dir) => !existing.includes(dir));
  return [...missing, ...existing].join(":");
}

export function readBridgeDepth(): { depth: number; maxDepth: number } {
  const rawDepth = Number.parseInt(process.env.AGENT_BRIDGE_DEPTH ?? "0", 10);
  const rawMax = Number.parseInt(process.env.AGENT_BRIDGE_MAX_DEPTH ?? "1", 10);
  return {
    depth: Number.isFinite(rawDepth) && rawDepth >= 0 ? rawDepth : 0,
    maxDepth: Number.isFinite(rawMax) && rawMax >= 1 ? rawMax : 1,
  };
}

export function assertBridgeDepth(): void {
  const { depth, maxDepth } = readBridgeDepth();
  if (depth >= maxDepth) {
    throw new Error(
      `Bridge recursion limit reached (AGENT_BRIDGE_DEPTH=${depth}, AGENT_BRIDGE_MAX_DEPTH=${maxDepth}). ` +
        `Refusing to spawn nested cross-agent worker to prevent infinite recursion.`,
    );
  }
}

export function childBridgeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { depth } = readBridgeDepth();
  return {
    ...base,
    AGENT_BRIDGE_DEPTH: String(depth + 1),
    PATH: ensurePath(base.PATH),
  };
}

function rpcKey(id: RpcId): string {
  return `${typeof id}:${String(id)}`;
}

export class WorkerStore {
  readonly idPrefix: string;
  readonly maxWorkers: number;
  readonly maxActive: number;
  readonly maxEvents: number;
  readonly maxTextChars: number;
  private readonly onWatchdogExpire?: (agentId: string) => void | Promise<void>;

  private nextWorkerNum = 1;
  private nextRequestNum = 1;
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly agentByThread = new Map<string, string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly requestIdByRpcKey = new Map<string, string>();
  private readonly changeListeners = new Set<() => void>();

  constructor(options: WorkerStoreOptions) {
    this.idPrefix = options.idPrefix;
    this.maxWorkers = options.maxWorkers ?? (Number.parseInt(process.env.AGENT_BRIDGE_MAX_WORKERS ?? "", 10) || DEFAULT_MAX_WORKERS);
    this.maxActive = options.maxActive ?? (Number.parseInt(process.env.AGENT_BRIDGE_MAX_ACTIVE ?? "", 10) || DEFAULT_MAX_ACTIVE);
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
    this.onWatchdogExpire = options.onWatchdogExpire;
  }

  get totalCount(): number {
    return this.workers.size;
  }

  get activeCount(): number {
    let count = 0;
    for (const w of this.workers.values()) {
      if (isActiveStatus(w.status)) count += 1;
    }
    return count;
  }

  get pendingApprovalCount(): number {
    return this.pendingApprovals.size;
  }

  assertBridgeDepth(): void {
    assertBridgeDepth();
  }

  childBridgeEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return childBridgeEnv(base);
  }

  assertCanCreateWorker(): void {
    if (this.workers.size >= this.maxWorkers) {
      throw new Error(`Maximum worker count (${this.maxWorkers}) reached. Archive idle workers first.`);
    }
    if (this.activeCount >= this.maxActive) {
      throw new Error(`Maximum active worker count (${this.maxActive}) reached. Wait for or interrupt active workers first.`);
    }
  }

  assertCanActivate(excludeAgentId?: string): void {
    let count = 0;
    for (const w of this.workers.values()) {
      if (w.agentId !== excludeAgentId && isActiveStatus(w.status)) count += 1;
    }
    if (count >= this.maxActive) {
      throw new Error(`Maximum active worker count (${this.maxActive}) reached.`);
    }
  }

  createWorker(params: {
    threadId: string;
    label?: string | null;
    cwd?: string | null;
    model?: string | null;
    modeOrSandbox?: string | null;
    watchdogSeconds?: number;
    status?: WorkerStatus;
  }): WorkerRecord {
    const existingId = this.agentByThread.get(params.threadId);
    if (existingId) {
      const existing = this.workers.get(existingId)!;
      if (params.label !== undefined) existing.label = params.label;
      if (params.cwd !== undefined) existing.cwd = params.cwd;
      if (params.model !== undefined) existing.model = params.model;
      if (params.modeOrSandbox !== undefined) existing.modeOrSandbox = params.modeOrSandbox;
      if (params.watchdogSeconds !== undefined) {
        existing.watchdogMs = Math.max(10, Math.min(86_400, params.watchdogSeconds)) * 1000;
      }
      this.touch(existing);
      return existing;
    }

    const now = new Date().toISOString();
    const agentId = `${this.idPrefix}-${this.nextWorkerNum++}`;
    const worker: WorkerRecord = {
      agentId,
      threadId: params.threadId,
      label: params.label ?? null,
      cwd: params.cwd ?? null,
      model: params.model ?? null,
      modeOrSandbox: params.modeOrSandbox ?? null,
      status: params.status ?? "starting",
      activeTurnId: null,
      lastTurnId: null,
      lastTurnStatus: null,
      lastMessage: "",
      finalMessage: "",
      messageBuffers: new Map(),
      lastPlan: null,
      lastDiff: "",
      tokenUsage: null,
      error: null,
      queuedPrompts: [],
      pendingRequestIds: new Set(),
      events: [],
      nextSeq: 1,
      watchdogMs:
        params.watchdogSeconds !== undefined
          ? Math.max(10, Math.min(86_400, params.watchdogSeconds)) * 1000
          : null,
      watchdogTimer: null,
      createdAt: now,
      updatedAt: now,
    };
    this.workers.set(agentId, worker);
    this.agentByThread.set(params.threadId, agentId);
    this.emitChange();
    return worker;
  }

  requireWorker(agentId: string): WorkerRecord {
    const worker = this.workers.get(agentId);
    if (!worker) {
      throw new Error(`Unknown worker: "${agentId}".`);
    }
    return worker;
  }

  getWorker(agentId: string): WorkerRecord | undefined {
    return this.workers.get(agentId);
  }

  getWorkerByThreadId(threadId: string): WorkerRecord | undefined {
    const agentId = this.agentByThread.get(threadId);
    return agentId ? this.workers.get(agentId) : undefined;
  }

  allWorkers(): WorkerRecord[] {
    return [...this.workers.values()];
  }

  touch(worker: WorkerRecord): void {
    worker.updatedAt = new Date().toISOString();
  }

  setStatus(worker: WorkerRecord, status: WorkerStatus): void {
    worker.status = status;
    this.touch(worker);
    if (isTerminalStatus(status)) {
      this.clearWatchdog(worker);
    }
    this.emitChange();
  }

  recordEvent(worker: WorkerRecord, type: string, summary: string, turnId?: string, data?: unknown): WorkerEvent {
    const ev: WorkerEvent = {
      seq: worker.nextSeq++,
      ts: new Date().toISOString(),
      type,
      summary,
      ...(turnId ? { turnId } : {}),
      ...(data !== undefined ? { data } : {}),
    };
    worker.events.push(ev);
    if (worker.events.length > this.maxEvents) {
      worker.events.splice(0, worker.events.length - this.maxEvents);
    }
    this.touch(worker);
    this.emitChange();
    return ev;
  }

  addPendingApproval(params: {
    rpcId: RpcId;
    worker: WorkerRecord;
    method: string;
    summary: string;
    requestParams: Record<string, unknown>;
  }): PendingApproval {
    const requestId = `req-${this.nextRequestNum++}`;
    const record: PendingApproval = {
      requestId,
      rpcId: params.rpcId,
      agentId: params.worker.agentId,
      threadId: params.worker.threadId,
      method: params.method,
      summary: params.summary,
      params: params.requestParams,
      createdAt: new Date().toISOString(),
    };
    this.pendingApprovals.set(requestId, record);
    this.requestIdByRpcKey.set(rpcKey(params.rpcId), requestId);
    params.worker.pendingRequestIds.add(requestId);
    params.worker.status = "waiting";
    this.recordEvent(params.worker, "approval:requested", `${params.method}: ${params.summary}`, params.worker.activeTurnId ?? undefined, {
      requestId,
    });
    return record;
  }

  getPendingApproval(requestId: string): PendingApproval | undefined {
    return this.pendingApprovals.get(requestId);
  }

  removePendingApprovalByRpcId(rpcId: RpcId): PendingApproval | undefined {
    const requestId = this.requestIdByRpcKey.get(rpcKey(rpcId));
    if (!requestId) return undefined;
    return this.removePendingApproval(requestId);
  }

  removePendingApproval(requestId: string): PendingApproval | undefined {
    const record = this.pendingApprovals.get(requestId);
    if (!record) return undefined;
    this.pendingApprovals.delete(requestId);
    this.requestIdByRpcKey.delete(rpcKey(record.rpcId));
    const worker = this.workers.get(record.agentId);
    if (worker) {
      worker.pendingRequestIds.delete(requestId);
      if (worker.status === "waiting" && worker.pendingRequestIds.size === 0) {
        worker.status = worker.activeTurnId ? "running" : worker.status;
      }
      this.touch(worker);
    }
    this.emitChange();
    return record;
  }

  clearPendingApprovalsForWorker(worker: WorkerRecord): void {
    for (const reqId of [...worker.pendingRequestIds]) {
      this.removePendingApproval(reqId);
    }
  }

  listPendingApprovals(worker: WorkerRecord): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const reqId of worker.pendingRequestIds) {
      const rec = this.pendingApprovals.get(reqId);
      if (rec) out.push(rec);
    }
    return out;
  }

  armWatchdog(worker: WorkerRecord): void {
    this.clearWatchdog(worker);
    if (worker.watchdogMs === null || !isActiveStatus(worker.status)) {
      return;
    }
    const timer = setTimeout(() => {
      worker.watchdogTimer = null;
      if (!isActiveStatus(worker.status)) return;
      this.recordEvent(
        worker,
        "watchdog:expired",
        `Worker went unread for ${Math.round(worker.watchdogMs! / 1000)}s; requesting interrupt.`,
        worker.activeTurnId ?? undefined,
      );
      void this.onWatchdogExpire?.(worker.agentId);
    }, worker.watchdogMs);
    timer.unref?.();
    worker.watchdogTimer = timer;
  }

  clearWatchdog(worker: WorkerRecord): void {
    if (worker.watchdogTimer) {
      clearTimeout(worker.watchdogTimer);
      worker.watchdogTimer = null;
    }
  }

  clearAllWatchdogs(): void {
    for (const worker of this.workers.values()) {
      this.clearWatchdog(worker);
    }
  }

  snapshot(worker: WorkerRecord): Record<string, unknown> {
    const pending = this.listPendingApprovals(worker).map((p) => ({
      requestId: p.requestId,
      method: p.method,
      summary: p.summary,
      params: p.params,
      createdAt: p.createdAt,
    }));
    return {
      agentId: worker.agentId,
      threadId: worker.threadId,
      label: worker.label,
      cwd: worker.cwd,
      model: worker.model,
      modeOrSandbox: worker.modeOrSandbox,
      status: worker.status,
      done: isTerminalStatus(worker.status),
      activeTurnId: worker.activeTurnId,
      lastTurnId: worker.lastTurnId,
      lastTurnStatus: worker.lastTurnStatus,
      message: worker.finalMessage || worker.lastMessage,
      error: worker.error,
      plan: worker.lastPlan,
      diff: worker.lastDiff || undefined,
      tokens: worker.tokenUsage,
      queuedPromptsCount: worker.queuedPrompts.length,
      pendingRequests: pending,
      eventCount: worker.events.length,
      nextSeq: worker.nextSeq,
      watchdogSeconds: worker.watchdogMs !== null ? Math.round(worker.watchdogMs / 1000) : null,
      createdAt: worker.createdAt,
      updatedAt: worker.updatedAt,
    };
  }

  leanResult(worker: WorkerRecord): LeanWorkerResult {
    return {
      agentId: worker.agentId,
      threadId: worker.threadId,
      label: worker.label,
      status: worker.status,
      done: isTerminalStatus(worker.status),
      message: worker.finalMessage || worker.lastMessage,
      error: worker.error,
      pendingRequests: this.listPendingApprovals(worker).map((p) => ({
        requestId: p.requestId,
        method: p.method,
        summary: p.summary,
        params: p.params,
      })),
      tokens: worker.tokenUsage,
      queuedPromptsCount: worker.queuedPrompts.length,
      updatedAt: worker.updatedAt,
    };
  }

  fleetResults(agentIds?: string[]): LeanWorkerResult[] {
    const targets = agentIds && agentIds.length > 0 ? agentIds.map((id) => this.requireWorker(id)) : this.allWorkers();
    for (const w of targets) {
      this.armWatchdog(w);
    }
    return targets.map((w) => this.leanResult(w));
  }

  listWorkers(): Record<string, unknown> {
    return {
      total: this.workers.size,
      active: this.activeCount,
      pendingApprovals: this.pendingApprovalCount,
      workers: this.allWorkers().map((w) => ({
        agentId: w.agentId,
        threadId: w.threadId,
        label: w.label,
        cwd: w.cwd,
        model: w.model,
        status: w.status,
        done: isTerminalStatus(w.status),
        pendingApprovalCount: w.pendingRequestIds.size,
        queuedPromptsCount: w.queuedPrompts.length,
        updatedAt: w.updatedAt,
      })),
    };
  }

  readEvents(agentId: string, afterSeq = 0, limit = 50): Record<string, unknown> {
    const worker = this.requireWorker(agentId);
    this.armWatchdog(worker);
    const clampedLimit = Math.max(1, Math.min(200, limit));
    const filtered = worker.events.filter((e) => e.seq > afterSeq).slice(0, clampedLimit);
    const lastSeq = filtered.length > 0 ? filtered[filtered.length - 1].seq : afterSeq;
    return {
      agentId: worker.agentId,
      status: worker.status,
      events: filtered,
      nextSeq: lastSeq,
      latestSeq: worker.nextSeq - 1,
    };
  }

  async waitFor(
    agentIds: string[],
    mode: "any" | "all" = "all",
    timeoutSeconds = 55,
    signal?: AbortSignal,
  ): Promise<WaitResult> {
    if (agentIds.length === 0) {
      throw new Error("agentIds must contain at least one worker ID.");
    }
    const targets = agentIds.map((id) => this.requireWorker(id));
    for (const w of targets) this.armWatchdog(w);

    const clampedMs = Math.max(1, Math.min(55, timeoutSeconds)) * 1000;

    const checkReady = (): string[] => targets.filter((w) => isReadyStatus(w.status)).map((w) => w.agentId);
    const isSatisfied = (ready: string[]): boolean =>
      mode === "any" ? ready.length > 0 : ready.length === targets.length;

    const initialReady = checkReady();
    if (isSatisfied(initialReady)) {
      return {
        timedOut: false,
        aborted: false,
        readyAgentIds: initialReady,
        workers: targets.map((w) => this.leanResult(w)),
      };
    }

    if (signal?.aborted) {
      return {
        timedOut: false,
        aborted: true,
        readyAgentIds: initialReady,
        workers: targets.map((w) => this.leanResult(w)),
      };
    }

    return new Promise<WaitResult>((resolve) => {
      let settled = false;
      const finish = (timedOut: boolean, aborted: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.changeListeners.delete(onChange);
        signal?.removeEventListener("abort", onAbort);
        for (const w of targets) this.armWatchdog(w);
        resolve({
          timedOut,
          aborted,
          readyAgentIds: checkReady(),
          workers: targets.map((w) => this.leanResult(w)),
        });
      };

      const onChange = (): void => {
        if (isSatisfied(checkReady())) {
          finish(false, false);
        }
      };
      const onAbort = (): void => finish(false, true);

      const timer = setTimeout(() => finish(true, false), clampedMs);
      timer.unref?.();

      this.changeListeners.add(onChange);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  emitChange(): void {
    for (const listener of this.changeListeners) {
      listener();
    }
  }
}
