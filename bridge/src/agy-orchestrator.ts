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

export class AgyOrchestrator implements AgentOrchestrator {
  readonly backendName = "antigravity" as const;
  readonly serverName = "agy-agents";
  readonly serverTitle = "Antigravity Agents MCP";

  private readonly store: WorkerStore;
  private client: JsonRpcClient | null = null;
  private startPromise: Promise<void> | null = null;
  private agentInfo: Record<string, unknown> | null = null;
  private availableModels: unknown[] | null = null;
  private availableModes: unknown[] | null = null;
  private turnSeq = 0;
  private closed = false;

  constructor() {
    this.store = new WorkerStore({
      idPrefix: "agy",
      onWatchdogExpire: (agentId) => {
        void this.interrupt(agentId).catch(() => {});
      },
    });
  }

  private async ensureStarted(): Promise<JsonRpcClient> {
    if (this.closed) {
      throw new Error("AgyOrchestrator is closed.");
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
      throw new Error("Failed to start agy acp client.");
    }
    return this.client;
  }

  private async connect(): Promise<void> {
    const command = resolveBinary("AGY_BIN", "agy", [
      `${process.env.HOME}/.local/bin/agy`,
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ]);
    const client = new JsonRpcClient({
      command,
      args: ["acp", "--stdio", "--process-per-session"],
      cwd: process.cwd(),
      env: this.store.childBridgeEnv(),
      requestTimeoutMs: 60_000,
      label: "agy acp",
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
            worker.queuedPrompts.length = 0;
            worker.error = { message: err.message };
            this.store.clearPendingApprovalsForWorker(worker);
            this.store.recordEvent(worker, "server:exit", err.message);
            this.store.setStatus(worker, "failed");
          }
        }
      }
    });

    await client.start();
    const initRes = asObject(
      await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: {
          name: "agy_bridge_mcp",
          version: "0.6.0",
        },
      }),
    );
    this.agentInfo = asObject(initRes.agentInfo);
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
      agentInfo: this.agentInfo,
      availableModels: this.availableModels,
      availableModes: this.availableModes,
      stderrTail: this.client?.stderrTail || undefined,
    };
  }

  async startAgent(opts: StartAgentOptions): Promise<Record<string, unknown>> {
    this.store.assertBridgeDepth();
    this.store.assertCanCreateWorker();
    const client = await this.ensureStarted();

    const cwd = opts.cwd ?? process.cwd();
    const sessionRes = asObject(await client.request("session/new", { cwd, mcpServers: [] }));
    const sessionId = asString(sessionRes.sessionId);
    if (!sessionId) {
      throw new Error("agy session/new returned no sessionId.");
    }
    this.cacheCapabilities(sessionRes);

    if (opts.model) {
      await client.request("session/set_model", { sessionId, modelId: opts.model });
    }
    if (opts.mode) {
      await client.request("session/set_mode", { sessionId, modeId: opts.mode });
    }

    const worker = this.store.createWorker({
      threadId: sessionId,
      label: opts.label ?? null,
      cwd,
      model: opts.model ?? asString(asObject(sessionRes.models).currentModelId),
      modeOrSandbox: opts.mode ?? asString(asObject(sessionRes.modes).currentModeId),
      watchdogSeconds: opts.watchdogSeconds,
      status: "starting",
    });

    // Fire asynchronously so agent_start returns immediately (non-blocking dispatch).
    this.dispatchPrompt(client, worker, opts.prompt);
    return this.store.snapshot(worker);
  }

  async startReview(opts: StartReviewOptions): Promise<Record<string, unknown>> {
    this.store.assertBridgeDepth();
    this.store.assertCanCreateWorker();
    if (opts.scope === "base-branch" && !opts.baseBranch) {
      throw new Error('baseBranch is required when scope is "base-branch".');
    }

    const diffInstruction =
      opts.scope === "base-branch" || opts.baseBranch
        ? `Review the changes on the current branch compared to "${opts.baseBranch}" (use \`git status\` and \`git diff ${opts.baseBranch}...HEAD\`).`
        : "Review the uncommitted changes in the working tree (use `git status` and `git diff` / `git diff --cached`).";

    const reviewPrompt = [
      "Perform a thorough, read-only code review in the workspace.",
      diffInstruction,
      "Do NOT edit or modify any files.",
      "Report prioritized findings (critical bugs, regressions, security/edge-case risks, missing tests), referencing exact file paths and line numbers when possible.",
      "If there are no issues, explicitly state that the diff looks good and note any residual verification gaps.",
    ].join("\n\n");

    return this.startAgent({
      prompt: reviewPrompt,
      cwd: opts.cwd,
      label: opts.label ?? "agy-review",
      model: opts.model,
      mode: "plan",
      watchdogSeconds: opts.watchdogSeconds,
    });
  }

  async resumeAgent(opts: ResumeAgentOptions): Promise<Record<string, unknown>> {
    this.store.assertBridgeDepth();
    const client = await this.ensureStarted();
    const cwd = opts.cwd ?? process.cwd();

    let sessionRes: Record<string, unknown>;
    try {
      sessionRes = asObject(await client.request("session/resume", { sessionId: opts.threadId, cwd, mcpServers: [] }));
    } catch {
      sessionRes = asObject(await client.request("session/load", { sessionId: opts.threadId, cwd, mcpServers: [] }));
    }
    this.cacheCapabilities(sessionRes);

    if (opts.model) {
      await client.request("session/set_model", { sessionId: opts.threadId, modelId: opts.model });
    }
    if (opts.mode) {
      await client.request("session/set_mode", { sessionId: opts.threadId, modeId: opts.mode });
    }

    const worker = this.store.createWorker({
      threadId: opts.threadId,
      label: opts.label,
      cwd,
      model: opts.model,
      modeOrSandbox: opts.mode,
      watchdogSeconds: opts.watchdogSeconds,
      status: "completed",
    });
    this.store.recordEvent(worker, "session/resume", `Resumed session ${opts.threadId}.`);

    if (opts.prompt) {
      this.dispatchPrompt(client, worker, opts.prompt);
    }
    return this.store.snapshot(worker);
  }

  async send(agentId: string, prompt: string, opts?: SendOptions): Promise<Record<string, unknown>> {
    const client = await this.ensureStarted();
    const worker = this.store.requireWorker(agentId);
    this.store.armWatchdog(worker);

    if (!worker.activeTurnId) {
      this.dispatchPrompt(client, worker, prompt);
    } else if (opts?.interrupt) {
      worker.queuedPrompts.unshift(prompt);
      client.notify("session/cancel", { sessionId: worker.threadId });
      this.store.recordEvent(
        worker,
        "steer:cancel-and-send",
        "Cancelled active turn and queued priority prompt to run immediately.",
        worker.activeTurnId,
      );
    } else {
      worker.queuedPrompts.push(prompt);
      this.store.recordEvent(
        worker,
        "queued_followup",
        `Queued follow-up prompt (${worker.queuedPrompts.length} pending).`,
        worker.activeTurnId,
      );
    }
    return this.store.snapshot(worker);
  }

  async steer(agentId: string, prompt: string, opts?: SteerOptions): Promise<Record<string, unknown>> {
    const mode = opts?.mode ?? "cancel-and-send";
    return this.send(agentId, prompt, { interrupt: mode === "cancel-and-send" });
  }

  async interrupt(agentId: string): Promise<Record<string, unknown>> {
    const client = await this.ensureStarted();
    const worker = this.store.requireWorker(agentId);
    this.store.armWatchdog(worker);
    worker.queuedPrompts.length = 0;
    if (!worker.activeTurnId) {
      return this.store.snapshot(worker);
    }
    client.notify("session/cancel", { sessionId: worker.threadId });
    this.store.recordEvent(worker, "session/cancel", "Cancel notification sent.", worker.activeTurnId);
    return this.store.snapshot(worker);
  }

  async archive(agentId: string): Promise<Record<string, unknown>> {
    const client = await this.ensureStarted();
    const worker = this.store.requireWorker(agentId);
    if (worker.activeTurnId) {
      throw new Error(`Worker "${agentId}" has an active turn; interrupt it before archiving.`);
    }
    worker.queuedPrompts.length = 0;
    await client.request("session/close", { sessionId: worker.threadId });
    this.store.clearPendingApprovalsForWorker(worker);
    this.store.recordEvent(worker, "session/close", "Session closed.");
    this.store.setStatus(worker, "archived");
    return this.store.snapshot(worker);
  }

  async approveOnce(agentId: string, requestId: string, toolCallId: string): Promise<Record<string, unknown>> {
    const worker = this.store.requireWorker(agentId);
    const pending = this.store.getPendingApproval(requestId);
    if (!pending || pending.agentId !== agentId || worker.status !== "waiting" ||
        pending.method !== "session/request_permission" || pending.params.sessionId !== worker.threadId ||
        !asString(toolCallId) || asObject(pending.params.toolCall).toolCallId !== toolCallId) {
      throw new Error("Unknown or mismatched permission request");
    }
    const options = Array.isArray(pending.params.options) ? pending.params.options.map(asObject) : [];
    const once = options.filter(o => o.kind === "allow_once");
    const optionId = asString(once[0]?.optionId);
    if (!optionId || once.length !== 1 || options.filter(o => o.optionId === optionId).length !== 1) {
      throw new Error("Expected one unambiguous allow_once option");
    }
    return this.resolveRequest(requestId, {optionId});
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
    } else if (payload.optionId) {
      client.respond(pending.rpcId, {
        outcome: { outcome: "selected", optionId: payload.optionId },
      });
    } else if (payload.decision === "decline" || payload.decision === "cancel") {
      client.respond(pending.rpcId, { outcome: { outcome: "cancelled" } });
    } else if (payload.decision === "accept") {
      const options = Array.isArray(pending.params.options) ? pending.params.options : [];
      const allowOpt =
        options.find((o) => {
          const obj = asObject(o);
          const kind = asString(obj.kind) ?? "";
          return kind.startsWith("allow");
        }) ?? options[0];
      const optionId = asString(asObject(allowOpt).optionId) ?? asString(asObject(allowOpt).id);
      if (!optionId) {
        throw new Error(`No selectable optionId found on pending request "${requestId}".`);
      }
      client.respond(pending.rpcId, {
        outcome: { outcome: "selected", optionId },
      });
    } else {
      throw new Error('Provide optionId, decision ("accept" | "decline" | "cancel"), result, or error.');
    }

    this.store.removePendingApproval(requestId);
    const worker = this.store.getWorker(pending.agentId);
    if (worker) {
      this.store.recordEvent(
        worker,
        "approval:resolved",
        `Resolved ${pending.method} (${requestId})${payload.optionId ? ` -> ${payload.optionId}` : payload.decision ? ` -> ${payload.decision}` : ""}.`,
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

  private cacheCapabilities(sessionRes: Record<string, unknown>): void {
    const models = asObject(sessionRes.models);
    if (Array.isArray(models.availableModels) && !this.availableModels) {
      this.availableModels = models.availableModels;
    }
    const modes = asObject(sessionRes.modes);
    if (Array.isArray(modes.availableModes) && !this.availableModes) {
      this.availableModes = modes.availableModes;
    }
  }

  private dispatchPrompt(client: JsonRpcClient, worker: WorkerRecord, prompt: string): void {
    this.store.assertCanActivate(worker.agentId);
    const turnId = `turn-${++this.turnSeq}`;
    worker.activeTurnId = turnId;
    worker.lastTurnId = turnId;
    worker.lastTurnStatus = "inProgress";
    worker.lastMessage = "";
    worker.finalMessage = "";
    worker.error = null;
    this.store.setStatus(worker, "running");
    this.store.recordEvent(worker, "turn/started", `Turn ${turnId} started.`, turnId);
    this.store.armWatchdog(worker);

    // timeoutMs: 0 because ACP session/prompt stays open for the entire agent turn.
    client
      .request(
        "session/prompt",
        {
          sessionId: worker.threadId,
          prompt: [{ type: "text", text: prompt }],
        },
        { timeoutMs: 0 },
      )
      .then((res) => {
        const resObj = asObject(res);
        if (resObj.usage !== undefined) {
          worker.tokenUsage = resObj.usage;
        }
        if (!worker.finalMessage) {
          worker.finalMessage = worker.lastMessage;
        }
        worker.activeTurnId = null;
        this.store.clearPendingApprovalsForWorker(worker);

        const stopReason = asString(resObj.stopReason) ?? "end_turn";
        worker.lastTurnStatus = stopReason;

        if (worker.status === "archived") {
          return;
        }

        if (stopReason === "cancelled") {
          this.store.recordEvent(worker, "turn/completed", `Turn ${turnId} interrupted.`, turnId);
          this.store.setStatus(worker, "interrupted");
        } else {
          this.store.recordEvent(worker, "turn/completed", `Turn ${turnId} completed (${stopReason}).`, turnId);
          this.store.setStatus(worker, "completed");
        }

        // Dispatch queued follow-up / steering prompt if any remain.
        if (worker.queuedPrompts.length > 0 && !this.closed) {
          const nextPrompt = worker.queuedPrompts.shift()!;
          this.dispatchPrompt(client, worker, nextPrompt);
        }
      })
      .catch((err) => {
        worker.activeTurnId = null;
        worker.lastTurnStatus = "failed";
        worker.error = { message: errorText(err) };
        this.store.clearPendingApprovalsForWorker(worker);
        this.store.recordEvent(worker, "turn/failed", errorText(err), turnId);
        if (worker.status !== "archived") {
          this.store.setStatus(worker, "failed");
        }
      });
  }

  private handleNotification(msg: RpcNotification): void {
    if (msg.method !== "session/update") return;
    const sessionId = asString(msg.params.sessionId);
    if (!sessionId) return;
    const worker = this.store.getWorkerByThreadId(sessionId);
    if (!worker) return;

    const update = asObject(msg.params.update);
    const kind = asString(update.sessionUpdate);
    const turnId = worker.activeTurnId ?? undefined;

    switch (kind) {
      case "agent_message_chunk": {
        const content = asObject(update.content);
        const text = typeof content.text === "string" ? content.text : "";
        if (text) {
          worker.lastMessage = tailText(worker.lastMessage + text, this.store.maxTextChars);
          worker.finalMessage = worker.lastMessage;
          this.store.touch(worker);
        }
        return;
      }
      case "agent_thought_chunk":
      case "available_commands_update":
      case "config_option_update":
        return;
      case "tool_call":
      case "tool_call_update": {
        const title = asString(update.title) ?? asString(update.name) ?? asString(update.kind) ?? "tool";
        const status = asString(update.status);
        this.store.recordEvent(worker, kind, `${title}${status ? ` [${status}]` : ""}`.slice(0, 180), turnId);
        return;
      }
      case "plan": {
        worker.lastPlan = update.entries ?? update;
        this.store.recordEvent(worker, "plan", "Plan updated.", turnId);
        return;
      }
      case "usage_update": {
        const meta = asObject(update._meta);
        const agyMeta = asObject(meta.antigravity);
        worker.tokenUsage = agyMeta.turnUsage ?? { used: update.used, size: update.size };
        this.store.touch(worker);
        return;
      }
      default:
        return;
    }
  }

  private handleServerRequest(req: RpcRequest): void {
    const sessionId = asString(req.params.sessionId);
    const worker = sessionId ? this.store.getWorkerByThreadId(sessionId) : undefined;
    if (!worker) {
      this.client?.respondError(req.id, -32004, `No managed worker for ACP request "${req.method}".`);
      return;
    }
    const toolCall = asObject(req.params.toolCall);
    const summary =
      asString(toolCall.title) ??
      asString(req.params.message) ??
      `Permission requested (${req.method})`;
    this.store.addPendingApproval({
      rpcId: req.id,
      worker,
      method: req.method,
      summary: summary.slice(0, 200),
      requestParams: req.params,
    });
  }
}
