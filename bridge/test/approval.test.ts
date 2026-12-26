import assert from "node:assert/strict";
import test from "node:test";
import { AgyOrchestrator } from "../src/agy-orchestrator.js";

test("only the matching ACP call may select an unambiguous one-time grant", async () => {
  const pool = new AgyOrchestrator();
  const store = pool["store"];
  const worker = store.createWorker({threadId: "t", status: "running"});
  const other = store.createWorker({threadId: "other", status: "running"});
  const replies: unknown[] = [];
  Object.assign(pool, {client: {isRunning: true, respond: (...args: unknown[]) => replies.push(args)}});
  const always = {kind: "allow_always", optionId: "persist"};
  const once = {kind: "allow_once", optionId: "single"};
  const options = [always];
  const {requestId} = store.addPendingApproval({
    worker, rpcId: 123, method: "session/request_permission", summary: "read",
    requestParams: {sessionId: "t", toolCall: {toolCallId: "call"}, options},
  });
  const approve = () => pool.approveOnce(worker.agentId, requestId, "call");
  await assert.rejects(approve(), /allow_once/);
  options.push({...once, optionId: "persist"});
  await assert.rejects(approve(), /allow_once/);
  options[1] = once;
  await assert.rejects(pool.approveOnce(other.agentId, requestId, "call"), /mismatched/);
  await assert.rejects(pool.approveOnce(worker.agentId, requestId, "stale"), /mismatched/);
  assert.deepEqual(replies, []);
  await approve();
  await assert.rejects(approve(), /mismatched/);
  assert.deepEqual(replies, [[123, {outcome: {outcome: "selected", optionId: "single"}}]]);
  store.clearWatchdog(worker);
});
