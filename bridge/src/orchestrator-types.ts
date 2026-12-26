import type { LeanWorkerResult, WaitResult } from "./worker-store.js";

export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";
export type AgyMode = "default" | "accept-edits" | "auto" | "plan";

export interface StartAgentOptions {
  prompt: string;
  cwd?: string;
  label?: string;
  model?: string;
  sandbox?: CodexSandbox;
  mode?: AgyMode;
  watchdogSeconds?: number;
  threadOptions?: Record<string, unknown>;
  turnOptions?: Record<string, unknown>;
}

export interface StartReviewOptions {
  scope?: "uncommitted" | "base-branch";
  baseBranch?: string;
  cwd?: string;
  label?: string;
  model?: string;
  delivery?: "inline" | "detached";
  watchdogSeconds?: number;
  target?: Record<string, unknown>;
  threadOptions?: Record<string, unknown>;
}

export interface ResumeAgentOptions {
  threadId: string;
  prompt?: string;
  cwd?: string;
  label?: string;
  model?: string;
  sandbox?: CodexSandbox;
  mode?: AgyMode;
  watchdogSeconds?: number;
}

export interface SendOptions {
  interrupt?: boolean;
}

export interface SteerOptions {
  mode?: "cancel-and-send" | "queue";
}

export interface ResolveRequestPayload {
  decision?: "accept" | "decline" | "cancel";
  optionId?: string;
  result?: Record<string, unknown>;
  error?: { code?: number; message: string };
}

export interface AgentOrchestrator {
  readonly backendName: "codex" | "antigravity";
  readonly serverName: string;
  readonly serverTitle: string;

  serverInfo(): Promise<Record<string, unknown>>;
  startAgent(opts: StartAgentOptions): Promise<Record<string, unknown>>;
  startReview(opts: StartReviewOptions): Promise<Record<string, unknown>>;
  resumeAgent(opts: ResumeAgentOptions): Promise<Record<string, unknown>>;
  send(agentId: string, prompt: string, opts?: SendOptions): Promise<Record<string, unknown>>;
  steer(agentId: string, prompt: string, opts?: SteerOptions): Promise<Record<string, unknown>>;
  interrupt(agentId: string): Promise<Record<string, unknown>>;
  archive(agentId: string): Promise<Record<string, unknown>>;
  resolveRequest(requestId: string, payload: ResolveRequestPayload): Promise<Record<string, unknown>>;
  status(agentId: string): Record<string, unknown>;
  results(agentIds?: string[]): LeanWorkerResult[];
  list(): Record<string, unknown>;
  events(agentId: string, afterSeq?: number, limit?: number): Record<string, unknown>;
  wait(agentIds: string[], mode: "any" | "all", timeoutSeconds: number, signal?: AbortSignal): Promise<WaitResult>;
  close(): Promise<void>;
}
