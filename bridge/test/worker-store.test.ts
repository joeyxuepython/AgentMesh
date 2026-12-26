import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { assertBridgeDepth, childBridgeEnv, WorkerStore } from "../src/worker-store.js";

test("WorkerStore waitFor supports any/all modes, approval wakeup, and AbortSignal", async () => {
  const store = new WorkerStore({ idPrefix: "w" });
  const w1 = store.createWorker({ threadId: "t1", status: "running" });
  const w2 = store.createWorker({ threadId: "t2", status: "running" });

  // mode: any wakes when w1 pauses for approval ("waiting")
  setTimeout(() => {
    store.addPendingApproval({
      rpcId: 99,
      worker: w1,
      method: "session/request_permission",
      summary: "Run ls",
      requestParams: { options: [] },
    });
  }, 20);

  const anyRes = await store.waitFor([w1.agentId, w2.agentId], "any", 2);
  assert.equal(anyRes.timedOut, false);
  assert.equal(anyRes.aborted, false);
  assert.deepEqual(anyRes.readyAgentIds, [w1.agentId]);

  // Resolve approval -> w1 back to running, then complete both for mode: all
  const pending = store.listPendingApprovals(w1)[0];
  w1.activeTurnId = "turn-1";
  store.removePendingApproval(pending.requestId);
  assert.equal(w1.status, "running");

  setTimeout(() => store.setStatus(w1, "completed"), 15);
  setTimeout(() => store.setStatus(w2, "completed"), 35);

  const allRes = await store.waitFor([w1.agentId, w2.agentId], "all", 2);
  assert.equal(allRes.timedOut, false);
  assert.deepEqual(allRes.readyAgentIds.sort(), [w1.agentId, w2.agentId].sort());

  // AbortSignal wakes immediately
  const w3 = store.createWorker({ threadId: "t3", status: "running" });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 15);
  const abortedRes = await store.waitFor([w3.agentId], "all", 5, ac.signal);
  assert.equal(abortedRes.aborted, true);
  assert.equal(abortedRes.timedOut, false);
});

test("WorkerStore bounds event history and pages with afterSeq cursor", () => {
  const store = new WorkerStore({ idPrefix: "ev", maxEvents: 5 });
  const w = store.createWorker({ threadId: "t-ev", status: "running" });

  for (let i = 1; i <= 8; i++) {
    store.recordEvent(w, "tick", `event-${i}`);
  }

  const page1 = store.readEvents(w.agentId, 0, 2) as { events: Array<{ seq: number }>; nextSeq: number; latestSeq: number };
  assert.equal(page1.events.length, 2);
  assert.deepEqual(
    page1.events.map((e) => e.seq),
    [4, 5],
  );
  assert.equal(page1.nextSeq, 5);
  assert.equal(page1.latestSeq, 8);

  const page2 = store.readEvents(w.agentId, page1.nextSeq, 10) as { events: Array<{ seq: number }>; nextSeq: number };
  assert.deepEqual(
    page2.events.map((e) => e.seq),
    [6, 7, 8],
  );
  assert.equal(page2.nextSeq, 8);
});

test("WorkerStore watchdog expires when unread and resets on reads", async () => {
  let expiredAgentId: string | null = null;
  const store = new WorkerStore({
    idPrefix: "wd",
    onWatchdogExpire: (id) => {
      expiredAgentId = id;
    },
  });

  const w = store.createWorker({ threadId: "t-wd", status: "running" });
  // Directly set a short watchdog for fast unit testing (public API clamps to >=10s).
  w.watchdogMs = 60;
  store.armWatchdog(w);

  await new Promise((r) => setTimeout(r, 35));
  store.fleetResults([w.agentId]); // resets watchdog
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(expiredAgentId, null);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(expiredAgentId, w.agentId);
  store.clearAllWatchdogs();
});

test("assertBridgeDepth blocks nested invocation when depth >= maxDepth", () => {
  const prevDepth = process.env.AGENT_BRIDGE_DEPTH;
  const prevMax = process.env.AGENT_BRIDGE_MAX_DEPTH;
  try {
    process.env.AGENT_BRIDGE_DEPTH = "0";
    process.env.AGENT_BRIDGE_MAX_DEPTH = "1";
    assert.doesNotThrow(() => assertBridgeDepth());

    const childEnv = childBridgeEnv(process.env);
    assert.equal(childEnv.AGENT_BRIDGE_DEPTH, "1");
    assert.ok((childEnv.PATH ?? "").includes("/opt/homebrew/bin"));

    process.env.AGENT_BRIDGE_DEPTH = "1";
    assert.throws(() => assertBridgeDepth(), /recursion limit/i);
  } finally {
    if (prevDepth === undefined) delete process.env.AGENT_BRIDGE_DEPTH;
    else process.env.AGENT_BRIDGE_DEPTH = prevDepth;
    if (prevMax === undefined) delete process.env.AGENT_BRIDGE_MAX_DEPTH;
    else process.env.AGENT_BRIDGE_MAX_DEPTH = prevMax;
  }
});
