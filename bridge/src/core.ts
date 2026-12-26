// One process per trusted project. Only a short connection ticket crosses the
// shared FIFO. Each client gets two private streams, so long frames cannot mix.
import { constants as F, openSync, lstatSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { AgyOrchestrator } from "./agy-orchestrator.js";
import { CodexOrchestrator } from "./codex-orchestrator.js";
import type { AgentOrchestrator } from "./orchestrator-types.js";

const [, , directory, controlFd] = process.argv;
const pools = { codex: new AgyOrchestrator(), gemini: new CodexOrchestrator() };
const control = new Socket({fd: Number(controlFd), readable: true, writable: false});
let clients = 0;
let idle: NodeJS.Timeout;
let stopping = false;

async function stop() {
  if (stopping) return;
  stopping = true;
  control.destroy();
  setTimeout(() => process.exit(1), 6000).unref();
  await Promise.allSettled(Object.values(pools).map(pool => pool.close()));
  process.exit(0);
}
function checkIdle() {
  clearTimeout(idle);
  if (!clients) idle = setTimeout(stop, 5000);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
checkIdle();

type Args = {agentId: string; agentIds: string[]; prompt: string; threadId: string;
  requestId: string; toolCallId: string; mode?: string; sandbox?: string; afterSeq?: number; timeoutSeconds?: number};

async function dispatch(pool: AgentOrchestrator, name: string, args: Args) {
  switch (name) {
    case "server_info": {
      const {backend, running, workers} = await pool.serverInfo();
      return {backend, running, workers, corePid: process.pid, rssBytes: process.memoryUsage.rss()};
    }
    case "agent_start":
    case "agent_resume": {
      const options = {
        cwd: process.cwd(), watchdogSeconds: 180,
        mode: args.mode === "accept-edits" ? "accept-edits" as const : "plan" as const,
        sandbox: args.sandbox === "workspace-write" ? "workspace-write" as const : "read-only" as const,
      };
      return name === "agent_start" ? pool.startAgent({...options, prompt: args.prompt})
        : pool.resumeAgent({...options, threadId: args.threadId});
    }
    case "agent_result": return {workers: pool.results(args.agentIds)};
    case "agent_wait": return pool.wait(args.agentIds, "all", args.timeoutSeconds ?? 15);
    case "agent_send": return pool.send(args.agentId, args.prompt);
    case "agent_steer": return pool.steer(args.agentId, args.prompt);
    case "agent_events": return pool.events(args.agentId, args.afterSeq);
    case "agent_interrupt": return pool.interrupt(args.agentId);
    case "agent_approve_once":
      if (!(pool instanceof AgyOrchestrator)) throw new Error("Antigravity only");
      return pool.approveOnce(args.agentId, args.requestId, args.toolCallId);
    case "agent_request_resolve": return pool.resolveRequest(args.requestId, {decision: "decline"});
    case "agent_archive": return pool.archive(args.agentId);
    default: throw new Error("Unsupported bridge operation");
  }
}

function pipe(path: string, read: boolean) {
  if (!lstatSync(path).isFIFO()) throw new Error("Invalid pipe");
  const fd = openSync(path, F.O_NOFOLLOW | F.O_NONBLOCK | (read ? F.O_RDONLY : F.O_WRONLY));
  return new Socket({fd, readable: read, writable: !read});
}

async function connect(ticket: string) {
  const match = /^(codex|gemini) ([a-f0-9]{32})$/.exec(ticket);
  if (!match || stopping) return;
  const pool = match[1] === "codex" ? pools.codex : pools.gemini;
  const base = join(directory, match[2]);
  clients++;
  checkIdle();
  let input: Socket | undefined, output: Socket | undefined;
  let pulse: NodeJS.Timeout | undefined;
  try {
    input = pipe(base + ".in", true);
    output = pipe(base + ".out", false);
    // Probe for vanished hosts even on platforms that miss FIFO EOF after unlink.
    output.on("error", () => { input?.destroy(); });
    pulse = setInterval(() => {
      if (output?.writable && !output.writableNeedDrain) output.write("\n");
    }, 2000);
    const lines = createInterface({input, crlfDelay: Infinity});
    input.on("close", () => lines.close());
    output.write('{"ready":true}\n');
    for await (const line of lines) {
      if (line === "close") break;
      const {id, name, args} = JSON.parse(line);
      try {
        const result = await dispatch(pool, name, args);
        output.write(JSON.stringify({id, result}) + "\n");
      } catch (error) {
        output.write(JSON.stringify({id, error: String(error).slice(0, 500)}) + "\n");
      }
    }
  } finally {
    clearInterval(pulse);
    input?.destroy();
    output?.destroy();
    clients--;
    checkIdle();
  }
}
createInterface({input: control}).on("line", ticket => {
  void connect(ticket).catch(() => {}); // A vanished client must not stop its peers.
});
