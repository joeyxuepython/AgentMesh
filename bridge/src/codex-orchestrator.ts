import process from "node:process";
import { JsonRpcClient, resolveBinary, type RpcNotification, type RpcRequest } from "./jsonrpc-client.js";
import type {
  AgentOrchestrator,
  ResolveRequestPayload,
  ResumeAgentOptions,
  SendOptions,
  StartAgentOptions,
  StartReviewOptions,
  SteerOptions,
} from "./orchestrator-types.js";
import {
  isTerminalStatus,
  readBridgeDepth,
  tailText,
  WorkerStore,
  type LeanWorkerResult,
  type WaitResult,
  type WorkerRecord,
} from "./worker-store.js";

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const MAX_MESSAGE_BUFFERS = 32;

export class CodexOrchestrator implements AgentOrchestrator {
  readonly backendName = "codex" as const;
  readonly serverName = "codex-bridge";
  readonly serverTitle = "Codex Bridge MCP";

  private readonly store: WorkerStore;
  private client: JsonRpcClient | null = null;
  private startPromise: Promise<void> | null = null;
  private serverInitInfo: Record<string, unknown> | null = null;
  private closed = false;

  constructor() {
    this.store = new WorkerStore({
      idPrefix: "codex",
      onWatchdogExpire: (agentId) => {
        void this.interrupt(agentId).catch(() => {});
      },
    });
  }

  private async ensureStarted(): Promise<JsonRpcClient> {
    if (this.closed) {
      throw new Error("CodexOrchestrator is closed.");
    }
    if (this.client?.isRunning) {
      return this.client;
    }
    if (!this.startPromise) {
      this.startPromise = this.connect().finally(() => {
        this.startPromise = null;
      });
    }
    await this.startPromise;
    if (!this.client) {
      throw new Error("Failed to start codex app-server client.");
    }
    return this.client;
  }

  private async connect(): Promise<void> {
    const command = resolveBinary("CODEX_BIN", "codex", ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"]);
    const client = new JsonRpcClient({
      command,
      args: ["app-server", "--stdio"],
      cwd: process.cwd(),
      env: this.store.childBridgeEnv(),
      requestTimeoutMs: 60_000,
      label: "codex app-server",
    });

    client.onNotification((msg) => this.handleNotification(msg));
    client.onServerRequest((req) => this.handleServerRequest(req));
    client.onClose((err) => {
      if (this.client === client) {
        this.client = null;
      }
      if (err) {
        for (const worker of this.store.allWorkers()) {
          if (!isTerminalStatus(worker.status)) {
            worker.activeTurnId = null;
            worker.error = { message: err.message };
            this.store.clearPendingApprovalsForWorker(worker);
            this.store.recordEvent(worker, "server:exit", err.message);
            this.store.setStatus(worker, "failed");
          }
        }
      }
    });

    await client.start();
    const initRes = await client.request("initialize", {
      clientInfo: {
        name: "codex_bridge_mcp",
        title: "Codex Bridge MCP",
        version: "0.6.0",
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods: [
          "item/reasoning/summaryTextDelta",
          "item/reasoning/summaryPartAdded",
          "item/reasoning/textDelta",
        ],
      },
    });
    client.notify("initialized", {});
    this.serverInitInfo = asObject(initRes);
    this.client = client;
  }

  async serverInfo(): Promise<Record<string, unknown>> {
    const { depth, maxDepth } = readBridgeDepth();
    return {
      backend: this.backendName,
      serverName: this.serverName,
      running: this.client?.isRunning ?? false,
      pid: this.client?.pid ?? null,
      bridgeDepth: depth,
      bridgeMaxDepth: maxDepth,
      workers: {
        total: this.store.totalCount,
        active: this.store.activeCount,
        pendingApprovals: this.store.pendingApprovalCount,
        maxWorkers: this.store.maxWorkers,
        maxActive: this.store.maxActive,
      },
      initInfo: this.serverInitInfo,
      stderrTail: this.client?.stderrTail || undefined,
    };
  }

  async startAgent(opts: StartAgentOptions): Promise<Record<string, unknown>> {
    this.store.assertBridgeDepth();
    this.store.assertCanCreateWorker();
    const client = await this.ensureStarted();

    const threadParams: Record<string, unknown> = { ...(opts.threadOptions ?? {}) };
    if (opts.cwd) threadParams.cwd = opts.cwd;
    if (opts.model) threadParams.model = opts.model;
    if (opts.sandbox) threadParams.sandbox = opts.sandbox;

    const threadRes = asObject(await client.request("thread/start", threadParams));
    const threadObj = asObject(threadRes.thread);
    const threadId = asString(threadObj.id);
    if (!threadId) {
      throw new Error("codex thread/start returned no thread.id.");
    }

    const worker = this.store.createWorker({
      threadId,
      label: opts.label ?? null,
      cwd: opts.cwd ?? asString(threadObj.cwd),
      model: opts.model ?? asString(threadObj.model),
      modeOrSandbox: opts.sandbox ?? null,
      watchdogSeconds: opts.watchdogSeconds,
      status: "starting",
    });

    await this.trySetThreadName(client, worker, opts.label);

    try {
      await this.startTurn(client, worker, opts.prompt, opts.turnOptions);
    } catch (err) {
      if (!isTerminalStatus(worker.status)) {
        worker.error = { message: errorText(err) };
        this.store.recordEvent(worker, "turn/start:error", errorText(err));
        this.store.setStatus(worker, "failed");
      }
      throw err;
    }

    return this.store.snapshot(worker);
  }

  async startReview(opts: StartReviewOptions): Promise<Record<string, unknown>> {
    this.store.assertBridgeDepth();
    this.store.assertCanCreateWorker();
    if (opts.scope === "base-branch" && !opts.baseBranch && !opts.target) {
      throw new Error('baseBranch is required when scope is "base-branch".');
    }
    const client = await this.ensureStarted();

    const threadParams: Record<string, unknown> = {
      sandbox: "read-only",
      ...(opts.threadOptions ?? {}),
    };
    if (opts.cwd) threadParams.cwd = opts.cwd;
    if (opts.model) threadParams.model = opts.model;

    const threadRes = asObject(await client.request("thread/start", threadParams));
    const threadObj = asObject(threadRes.thread);
    const threadId = asString(threadObj.id);
    if (!threadId) {
      throw new Error("codex thread/start (review) returned no thread.id.");
    }

    const worker = this.store.createWorker({
      threadId,
      label: opts.label ?? "codex-review",
      cwd: opts.cwd ?? asString(threadObj.cwd),
      model: opts.model ?? asString(threadObj.model),
      modeOrSandbox: asString(threadParams.sandbox) ?? "read-only",
      watchdogSeconds: opts.watchdogSeconds,
      status: "starting",
    });

    await this.trySetThreadName(client, worker, opts.label ?? "codex-review");

    const target =
      opts.target ??
      (opts.scope === "base-branch" || opts.baseBranch
        ? { type: "baseBranch", branch: opts.baseBranch }
        : { type: "uncommittedChanges" });
    const delivery = opts.delivery ?? "inline";

    worker.finalMessage = "";
    worker.lastMessage = "";
    worker.messageBuffers.clear();
    worker.error = null;
    this.store.armWatchdog(worker);

    try {
      const reviewRes = asObject(
        await client.request("review/start", { threadId: worker.threadId, delivery, target }),
      );
      const turnId = asString(asObject(reviewRes.turn).id);
      if (turnId && !worker.activeTurnId) {
        worker.activeTurnId = turnId;
        worker.lastTurnId = turnId;
        worker.lastTurnStatus = "inProgress";
      }
      if (worker.status === "starting" && worker.pendingRequestIds.size === 0) {
        this.store.setStatus(worker, "running");
      }
      this.store.recordEvent(worker, "review/start", `Codex native review started (${delivery}).`, turnId ?? undefined);
    } catch (err) {
      if (!isTerminalStatus(worker.status)) {
        worker.error = { message: errorText(err) };
        this.store.recordEvent(worker, "review/start:error", errorText(err));
        this.store.setStatus(worker, "failed");
      }
      throw err;
    }

    return this.store.snapshot(worker);
  }

  async resumeAgent(opts: ResumeAgentOptions): Promise<Record<string, unknown>> {
    this.store.assertBridgeDepth();
    const client = await this.ensureStarted();

    const params: Record<string, unknown> = { threadId: opts.threadId };
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.model) params.model = opts.model;
    if (opts.sandbox) params.sandbox = opts.sandbox;

    const res = asObject(await client.request("thread/resume", params));
    const threadObj = asObject(res.thread);
    const threadId = asString(threadObj.id) ?? opts.threadId;

    const worker = this.store.createWorker({
      threadId,
      label: opts.label,
      cwd: opts.cwd ?? asString(threadObj.cwd),
      model: opts.model ?? asString(threadObj.model),
      modeOrSandbox: opts.sandbox,
      watchdogSeconds: opts.watchdogSeconds,
      status: "completed",
    });
    this.store.recordEvent(worker, "thread/resume", `Resumed thread ${threadId}.`);

    if (opts.prompt) {
      await this.startTurn(client, worker, opts.prompt);
    }
    return this.store.snapshot(worker);
  }

  async send(agentId: string, prompt: string, _opts?: SendOptions): Promise<Record<string, unknown>> {
    const client = await this.ensureStarted();
    const worker = this.store.requireWorker(agentId);
    this.store.armWatchdog(worker);

    if (worker.activeTurnId) {
      await client.request("turn/steer", {
        threadId: worker.threadId,
        expectedTurnId: worker.activeTurnId,
        input: [{ type: "text", text: prompt }],
      });
      this.store.recordEvent(worker, "turn/steer", "Appended follow-up guidance to active turn.", worker.activeTurnId);
    } else {
      await this.startTurn(client, worker, prompt);
    }
    return this.store.snapshot(worker);
  }

  async steer(agentId: string, prompt: string, _opts?: SteerOptions): Promise<Record<string, unknown>> {
    const client = await this.ensureStarted();
    const worker = this.store.requireWorker(agentId);
    this.store.armWatchdog(worker);
    if (!worker.activeTurnId) {
      throw new Error(`Worker "${agentId}" has no active turn to steer. Use agent_send to start a follow-up turn.`);
    }
    await client.request("turn/steer", {
      threadId: worker.threadId,
      expectedTurnId: worker.activeTurnId,
      input: [{ type: "text", text: prompt }],
    });
    this.store.recordEvent(worker, "turn/steer", "Appended guidance to active turn.", worker.activeTurnId);
    return this.store.snapshot(worker);
  }

  async interrupt(agentId: string): Promise<Record<string, unknown>> {
    const client = await this.ensureStarted();
    const worker = this.store.requireWorker(agentId);
    this.store.armWatchdog(worker);
    if (!worker.activeTurnId) {
      return this.store.snapshot(worker);
    }
    await client.request("turn/interrupt", {
      threadId: worker.threadId,
      turnId: worker.activeTurnId,
    });
    this.store.recordEvent(worker, "turn/interrupt", "Interrupt requested for active turn.", worker.activeTurnId);
    return this.store.snapshot(worker);
  }

  async archive(agentId: string): Promise<Record<string, unknown>> {
    const client = await this.ensureStarted();
    const worker = this.store.requireWorker(agentId);
    if (worker.activeTurnId) {
      throw new Error(`Worker "${agentId}" has an active turn; interrupt it before archiving.`);
    }
    await client.request("thread/archive", { threadId: worker.threadId });
    this.store.clearPendingApprovalsForWorker(worker);
    this.store.recordEvent(worker, "thread/archive", "Thread archived.");
    this.store.setStatus(worker, "archived");
    return this.store.snapshot(worker);
  }

  async resolveRequest(requestId: string, payload: ResolveRequestPayload): Promise<Record<string, unknown>> {
    const client = await this.ensureStarted();
    const pending = this.store.getPendingApproval(requestId);
    if (!pending) {
      throw new Error(`Unknown or already resolved requestId: "${requestId}".`);
    }

    if (payload.error) {
      client.respondError(pending.rpcId, payload.error.code ?? -32000, payload.error.message);
    } else if (payload.result !== undefined) {
      client.respond(pending.rpcId, payload.result);
    } else if (payload.decision) {
      client.respond(pending.rpcId, { decision: payload.decision });
    } else {
      client.respond(pending.rpcId, {});
    }

    this.store.removePendingApproval(requestId);
    const worker = this.store.getWorker(pending.agentId);
    if (worker) {
      this.store.recordEvent(
        worker,
        "approval:resolved",
        `Resolved ${pending.method} (${requestId})${payload.decision ? ` -> ${payload.decision}` : ""}.`,
        worker.activeTurnId ?? undefined,
      );
      this.store.armWatchdog(worker);
      return this.store.snapshot(worker);
    }
    return { requestId, resolved: true };
  }

  status(agentId: string): Record<string, unknown> {
    const worker = this.store.requireWorker(agentId);
    this.store.armWatchdog(worker);
    return this.store.snapshot(worker);
  }

  results(agentIds?: string[]): LeanWorkerResult[] {
    return this.store.fleetResults(agentIds);
  }

  list(): Record<string, unknown> {
    return this.store.listWorkers();
  }

  events(agentId: string, afterSeq = 0, limit = 50): Record<string, unknown> {
    return this.store.readEvents(agentId, afterSeq, limit);
  }

  wait(agentIds: string[], mode: "any" | "all", timeoutSeconds: number, signal?: AbortSignal): Promise<WaitResult> {
    return this.store.waitFor(agentIds, mode, timeoutSeconds, signal);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.store.clearAllWatchdogs();
    const client = this.client;
    this.client = null;
    if (client) {
      await client.close();
    }
  }

  private async trySetThreadName(client: JsonRpcClient, worker: WorkerRecord, label?: string): Promise<void> {
    if (!label) return;
    try {
      await client.request("thread/name/set", { threadId: worker.threadId, name: label });
    } catch (err) {
      this.store.recordEvent(worker, "thread/name/set:error", `Could not name thread: ${errorText(err)}`);
    }
  }

  private async startTurn(
    client: JsonRpcClient,
    worker: WorkerRecord,
    prompt: string,
    turnOptions?: Record<string, unknown>,
  ): Promise<void> {
    if (worker.activeTurnId) {
      throw new Error(`Worker "${worker.agentId}" already has active turn ${worker.activeTurnId}.`);
    }
    this.store.assertCanActivate(worker.agentId);
    worker.finalMessage = "";
    worker.lastMessage = "";
    worker.messageBuffers.clear();
    worker.error = null;
    this.store.setStatus(worker, "starting");
    this.store.armWatchdog(worker);

    const res = asObject(
      await client.request("turn/start", {
        ...(turnOptions ?? {}),
        threadId: worker.threadId,
        input: [{ type: "text", text: prompt }],
      }),
    );

    const turn = asObject(res.turn);
    const turnId = asString(turn.id);
    if (!turnId) {
      throw new Error("codex turn/start returned no turn.id.");
    }
    // Race guard: if notifications already settled this turn, don't clobber terminal state.
    if (worker.lastTurnId === turnId && isTerminalStatus(worker.status)) {
      return;
    }
    worker.activeTurnId = turnId;
    worker.lastTurnId = turnId;
    worker.lastTurnStatus = asString(turn.status) ?? "inProgress";
    // Race guard: if a server approval request already moved worker to "waiting", keep it waiting.
    if (worker.pendingRequestIds.size === 0 && !isTerminalStatus(worker.status)) {
      this.store.setStatus(worker, "running");
    } else {
      this.store.touch(worker);
    }
  }

  private handleNotification(msg: RpcNotification): void {
    const params = msg.params;
    const threadId = asString(params.threadId) ?? asString(asObject(params.thread).id);
    if (!threadId) return;

    const worker = this.store.getWorkerByThreadId(threadId);
    if (!worker) return;

    const turn = asObject(params.turn);
    const item = asObject(params.item);
    const turnId = asString(params.turnId) ?? asString(turn.id) ?? worker.activeTurnId ?? undefined;

    switch (msg.method) {
      case "turn/started": {
        const startedId = asString(turn.id);
        if (startedId) {
          worker.activeTurnId = startedId;
          worker.lastTurnId = startedId;
          worker.lastTurnStatus = asString(turn.status) ?? "inProgress";
          if (worker.pendingRequestIds.size === 0) {
            this.store.setStatus(worker, "running");
          }
          this.store.recordEvent(worker, "turn/started", `Turn ${startedId} started.`, startedId);
        }
        return;
      }
      case "turn/completed": {
        const completedId = asString(turn.id) ?? worker.activeTurnId;
        const statusStr = asString(turn.status) ?? "completed";
        worker.lastTurnId = completedId;
        worker.lastTurnStatus = statusStr;
        if (!completedId || completedId === worker.activeTurnId) {
          worker.activeTurnId = null;
        }
        if (turn.error !== undefined && turn.error !== null) {
          worker.error = turn.error;
        }
        if (!worker.finalMessage) {
          worker.finalMessage = worker.lastMessage;
        }
        this.store.clearPendingApprovalsForWorker(worker);
        const mapped = statusStr === "failed" ? "failed" : statusStr === "interrupted" ? "interrupted" : "completed";
        this.store.recordEvent(worker, "turn/completed", `Turn ${completedId ?? ""} ${mapped}.`.trim(), completedId ?? undefined);
        this.store.setStatus(worker, mapped);
        return;
      }
      case "item/agentMessage/delta": {
        const itemId = asString(params.itemId) ?? "current";
        const delta = typeof params.delta === "string" ? params.delta : "";
        const accumulated = tailText((worker.messageBuffers.get(itemId) ?? "") + delta, this.store.maxTextChars);
        worker.messageBuffers.set(itemId, accumulated);
        while (worker.messageBuffers.size > MAX_MESSAGE_BUFFERS) {
          const oldest = worker.messageBuffers.keys().next();
          if (oldest.done || oldest.value === itemId) break;
          worker.messageBuffers.delete(oldest.value);
        }
        worker.lastMessage = accumulated;
        this.store.touch(worker);
        return;
      }
      case "item/completed": {
        const itemType = asString(item.type) ?? "item";
        if (itemType === "agentMessage") {
          const itemId = asString(item.id) ?? "";
          const text = asString(item.text) ?? worker.messageBuffers.get(itemId) ?? worker.lastMessage;
          worker.lastMessage = tailText(text, this.store.maxTextChars);
          worker.finalMessage = worker.lastMessage;
          if (itemId) worker.messageBuffers.delete(itemId);
          this.store.recordEvent(
            worker,
            "item/completed:agentMessage",
            `Agent message (${worker.finalMessage.length} chars).`,
            turnId,
          );
        } else {
          const detail = asString(item.command) ?? asString(item.name) ?? asString(item.title) ?? asString(item.status) ?? "";
          this.store.recordEvent(
            worker,
            `item/completed:${itemType}`,
            `${itemType}${detail ? `: ${detail.slice(0, 140)}` : ""}`,
            turnId,
          );
        }
        return;
      }
      case "turn/plan/updated": {
        worker.lastPlan = params.plan ?? null;
        this.store.recordEvent(worker, "turn/plan/updated", "Plan updated.", turnId);
        return;
      }
      case "turn/diff/updated": {
        worker.lastDiff = tailText(asString(params.diff) ?? "", this.store.maxTextChars);
        this.store.recordEvent(worker, "turn/diff/updated", `Diff updated (${worker.lastDiff.length} chars).`, turnId);
        return;
      }
      case "thread/tokenUsage/updated": {
        worker.tokenUsage = params.tokenUsage ?? params;
        this.store.touch(worker);
        return;
      }
      case "thread/archived": {
        this.store.recordEvent(worker, "thread/archived", "Thread archived.");
        this.store.setStatus(worker, "archived");
        return;
      }
      case "error": {
        worker.error = params.error ?? params;
        this.store.recordEvent(worker, "error", errorText(asObject(params.error).message ?? params.error), turnId);
        return;
      }
      case "serverRequest/resolved": {
        const rpcId = params.requestId;
        if (typeof rpcId === "string" || typeof rpcId === "number") {
          const removed = this.store.removePendingApprovalByRpcId(rpcId);
          if (removed) {
            this.store.recordEvent(worker, "approval:resolved", `Server resolved ${removed.requestId}.`, turnId);
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private handleServerRequest(req: RpcRequest): void {
    const threadId = asString(req.params.threadId) ?? asString(asObject(req.params.thread).id);
    const worker = threadId ? this.store.getWorkerByThreadId(threadId) : undefined;
    if (!worker) {
      this.client?.respondError(req.id, -32004, `No managed worker for server request "${req.method}".`);
      return;
    }
    const summary =
      asString(req.params.reason) ??
      asString(req.params.command) ??
      asString(req.params.message) ??
      `Approval requested (${req.method})`;
    this.store.addPendingApproval({
      rpcId: req.id,
      worker,
      method: req.method,
      summary: summary.slice(0, 200),
      requestParams: req.params,
    });
  }
}
