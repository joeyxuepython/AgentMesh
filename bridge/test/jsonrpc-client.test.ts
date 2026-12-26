import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { JsonRpcClient, JsonRpcTimeoutError } from "../src/jsonrpc-client.js";

function mockPeerScript(): string {
  return `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "echo_codex") {
    // Omit "jsonrpc" field intentionally to match codex app-server quirk.
    process.stdout.write(JSON.stringify({ id: msg.id, result: { echoed: msg.params } }) + "\\n");
  } else if (msg.method === "echo_acp") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { echoed: msg.params } }) + "\\n");
  } else if (msg.method === "emit_notif") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "test/notif", params: msg.params }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
  } else if (msg.method === "trigger_server_req") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "srv-1", method: "approval/ask", params: { why: "check" } }) + "\\n");
    rl.once("line", (reply) => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { gotReply: JSON.parse(reply) } }) + "\\n");
    });
  } else if (msg.method === "slow") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { late: true } }) + "\\n");
    }, msg.params.delayMs || 150);
  }
});
`;
}

test("JsonRpcClient handles responses with and without jsonrpc field, notifications, and server requests", async () => {
  const client = new JsonRpcClient({
    command: process.execPath,
    args: ["-e", mockPeerScript()],
    requestTimeoutMs: 2_000,
    label: "mock-peer",
  });

  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  client.onNotification((n) => notifications.push(n));
  client.onServerRequest((req) => {
    assert.equal(req.method, "approval/ask");
    client.respond(req.id, { decision: "accept" });
  });

  await client.start();
  try {
    const r1 = (await client.request("echo_codex", { a: 1 })) as { echoed: { a: number } };
    assert.deepEqual(r1, { echoed: { a: 1 } });

    const r2 = (await client.request("echo_acp", { b: 2 })) as { echoed: { b: number } };
    assert.deepEqual(r2, { echoed: { b: 2 } });

    await client.request("emit_notif", { ping: true });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].method, "test/notif");
    assert.deepEqual(notifications[0].params, { ping: true });

    const r3 = (await client.request("trigger_server_req", {})) as {
      gotReply: { id: string; result: { decision: string } };
    };
    assert.equal(r3.gotReply.id, "srv-1");
    assert.deepEqual(r3.gotReply.result, { decision: "accept" });
  } finally {
    await client.close();
  }
});

test("JsonRpcClient enforces positive timeoutMs and disables timeout when timeoutMs is 0", async () => {
  const client = new JsonRpcClient({
    command: process.execPath,
    args: ["-e", mockPeerScript()],
    requestTimeoutMs: 50,
    label: "mock-timeout",
  });

  await client.start();
  try {
    await assert.rejects(
      () => client.request("slow", { delayMs: 200 }, { timeoutMs: 40 }),
      (err: unknown) => err instanceof JsonRpcTimeoutError,
    );

    const noTimeoutRes = (await client.request("slow", { delayMs: 120 }, { timeoutMs: 0 })) as { late: boolean };
    assert.deepEqual(noTimeoutRes, { late: true });
  } finally {
    await client.close();
  }
});
