#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, buildJsonRpcError, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import { clearBrokerSessionIfEndpoint, registerBrokerProcess } from "./lib/broker-lifecycle.mjs";

const SUBSCRIBING_METHODS = new Set(["thread/start", "thread/resume", "thread/fork"]);
const UNSUBSCRIBE_TIMEOUT_MS = 2000;
const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);

// Broker-side idle timeout. When no client has been connected for this long the
// broker self-terminates. This is the correctness backstop for stale ownership
// records in broker.json: a co-owning session that exits without running its
// SessionEnd hook (SIGKILL, OOM, crash, host reboot) or whose teardown skips the
// entry on lock contention leaves its sessionId behind forever, so no future hook
// will ever tear the broker down. Self-termination on idle is platform-independent
// and needs no PID/liveness signal, so it covers the abnormal-exit orphan, the
// dead-co-owner orphan, and the lock-contention skip in one mechanism. See #108,
// #380, and #450.
// How long a client is given to close its side once the broker has said goodbye.
// `socket.end()` is a graceful half-close, so a peer that never answers the FIN —
// one that is wedged, or one whose process is gone but whose close event has not
// been processed yet — leaves the connection open. Anything still open after this
// is closed outright.
const SHUTDOWN_SOCKET_GRACE_MS = 1000;
// The broker's own record writes (registration once bound, clear at shutdown) wait at most this long for the state lock.
const OWN_RECORD_CLEAR_WAIT_MS = 1500;

const IDLE_TIMEOUT_ENV = "CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS";
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

// Resolve the idle timeout from the CLI flag, then the environment, then the
// default. Exactly `0` disables the timeout so the broker never self-terminates,
// which keeps the old behavior available for callers that manage lifecycle
// themselves; a negative or non-finite override is treated as garbage and falls
// back to the default.
function resolveIdleTimeoutMs(optionValue, env = process.env) {
  const raw = optionValue ?? env[IDLE_TIMEOUT_ENV];
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  return parsed;
}

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function isInterruptRequest(message) {
  return message?.method === "turn/interrupt";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>] [--idle-timeout <ms>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint", "idle-timeout"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  const idleTimeoutMs = resolveIdleTimeoutMs(options["idle-timeout"]);
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequest = null;
  const threadOwners = new Map();
  const socketThreads = new Map();
  const pendingResumes = new Map();
  const unsubscribes = new Map();
  let supportsUnsubscribe = true;
  let activeStreamSocket = null;
  let activeStreamThreadIds = null;
  const sockets = new Set();
  let idleTimer = null;
  // One shutdown, one exit. Both are memoized: every trigger — either signal, the
  // `broker/shutdown` RPC, the idle timeout — joins the same teardown and the
  // process leaves only when that teardown is done.
  let shutdownPromise = null;
  let exitPromise = null;

  function disarmIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  // Arm the idle timer whenever the broker has no connected clients. A live
  // client connection means the broker is still in use, so we only count down
  // while idle and cancel the moment a client connects. When the timer fires we
  // shut the broker down gracefully and exit.
  function armIdleTimer() {
    disarmIdleTimer();
    if (idleTimeoutMs <= 0 || sockets.size > 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      void shutdownAndExit(server);
    }, idleTimeoutMs);
  }

  function clearSocketOwnership(socket) {
    if (activeRequest?.socket === socket && !activeRequest.archiving) {
      activeRequest = null;
    }
    const threads = socketThreads.get(socket);
    socketThreads.delete(socket);
    for (const threadId of threads ?? []) {
      releaseThread(socket, threadId);
    }
    if (activeStreamSocket === socket) {
      activeStreamSocket = null;
      activeStreamThreadIds = null;
    }
  }

  function unsubscribeOrphan(threadId) {
    if (!supportsUnsubscribe || shutdownPromise || appClient.closed || threadOwners.has(threadId) ||
        pendingResumes.has(threadId) || unsubscribes.has(threadId)) {
      return;
    }
    const cleanup = appClient.request("thread/unsubscribe", { threadId }, { timeoutMs: UNSUBSCRIBE_TIMEOUT_MS })
      .catch((error) => {
        if (error.rpcCode === -32601) {
          supportsUnsubscribe = false;
        } else if (!shutdownPromise) {
          process.stderr.write(`[broker] thread unsubscribe failed: ${error.message}\n`);
          throw error;
        }
      });
    unsubscribes.set(threadId, cleanup);
    void cleanup.catch(() => {}).finally(() => {
      unsubscribes.delete(threadId);
    });
  }

  function claimThread(socket, threadId) {
    if (!threadId) return;
    if (!sockets.has(socket)) {
      unsubscribeOrphan(threadId);
      return;
    }
    if (!socketThreads.has(socket)) socketThreads.set(socket, new Set());
    if (!threadOwners.has(threadId)) threadOwners.set(threadId, new Set());
    socketThreads.get(socket).add(threadId);
    threadOwners.get(threadId).add(socket);
  }

  function releaseThread(socket, threadId) {
    const owners = threadOwners.get(threadId);
    socketThreads.get(socket)?.delete(threadId);
    if (!owners?.delete(socket) || owners.size) return;
    threadOwners.delete(threadId);
    unsubscribeOrphan(threadId);
  }

  function routeNotification(message) {
    const params = message.params;
    const thread = message.method === "thread/started" ? params?.thread : null;
    const parentId = thread?.parentThreadId ?? thread?.source?.subagent?.thread_spawn?.parent_thread_id;
    for (const owner of threadOwners.get(parentId) ?? []) claimThread(owner, thread.id);

    const target = activeRequest?.socket ?? activeStreamSocket;
    if (!target) return;

    const threadId = params?.threadId ?? thread?.id;
    const owners = threadOwners.get(threadId);
    if (owners && !owners.has(target)) return;
    if (threadId && !owners && message.method !== "thread/started" &&
        !activeRequest?.streaming && !activeStreamThreadIds?.has(threadId)) return;
    const item = params?.item;
    if (owners?.has(target) && item?.type === "collabAgentToolCall") {
      for (const childId of item.receiverThreadIds ?? []) {
        for (const owner of owners) claimThread(owner, childId);
      }
    }

    send(target, message);
    if (message.method === "turn/completed") {
      if (activeRequest?.streaming && threadId) activeRequest.completed.add(threadId);
      if (activeStreamSocket === target && (threadId ? activeStreamThreadIds?.has(threadId) : true)) {
        activeStreamSocket = null;
        activeStreamThreadIds = null;
      }
    }
  }

  // The ownership record in broker.json outlives the process unless we drop it:
  // after an idle self-terminate a later SessionEnd hook would load it and
  // signal a PID the OS may have recycled, and `status`/`reuseExistingBroker`
  // would advertise or dial an endpoint nothing is listening on. Only clear a
  // record that still points at this broker — a newer broker may have replaced
  // us in it. The state dir derives from --cwd plus the inherited environment,
  // exactly as it did in the process that spawned us.
  // Best-effort and bounded: never block shutdown for long on state-file cleanup.
  function clearOwnSessionRecord() {
    try {
      clearBrokerSessionIfEndpoint(cwd, endpoint, { waitMs: OWN_RECORD_CLEAR_WAIT_MS });
    } catch (error) {
      process.stderr.write(`[codex] broker record not cleared: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  // Once bound, the broker writes its own pid into its record (state untouched):
  // a broker that answers is never behind a pid-less record, whatever happened
  // to its starter's saves. No identity probe here — on win32 it would block the
  // event loop for seconds right after bind. Best-effort and bounded like the
  // clear above.
  function registerOwnSessionRecord() {
    try {
      registerBrokerProcess(cwd, endpoint, process.pid, { waitMs: OWN_RECORD_CLEAR_WAIT_MS });
    } catch (error) {
      process.stderr.write(`[codex] broker pid not registered: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  // Closing the app-server child can take a while. Stop listening before the
  // first await instead of after it: a client accepted in that window would be
  // served the broker-local `initialize` and then fail its first real RPC with
  // "codex app-server client is closed", which callers do not retry.
  function shutdown(server) {
    if (!shutdownPromise) {
      shutdownPromise = runShutdown(server);
    }
    return shutdownPromise;
  }

  // The one place the process is allowed to leave from. A trigger that arrives
  // while the teardown is running joins it instead of exiting out from under it —
  // which used to orphan the app-server child and leave the endpoint, the pid file
  // and the ownership record behind.
  function shutdownAndExit(server) {
    if (!exitPromise) {
      exitPromise = shutdown(server)
        .catch((error) => {
          process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        })
        .then(() => process.exit(0));
    }
    return exitPromise;
  }

  async function runShutdown(server) {
    disarmIdleTimer();
    const serverClosed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) {
      socket.end();
    }
    await appClient.close().catch(() => {});
    // Never wait on a client indefinitely. SIGTERM is handled here, so a shutdown
    // that does not return is a broker that ignores SIGTERM — a SessionEnd could
    // signal it, get on with its teardown, and leave the process running forever.
    let graceTimer = null;
    await Promise.race([
      serverClosed,
      new Promise((resolve) => {
        graceTimer = setTimeout(resolve, SHUTDOWN_SOCKET_GRACE_MS);
      })
    ]);
    clearTimeout(graceTimer);
    for (const socket of sockets) {
      socket.destroy();
    }
    // Last: stop advertising this broker. Doing it first would leave the record
    // gone while the process is still serving its own teardown.
    clearOwnSessionRecord();
    if (listenTarget.kind === "unix" && fs.existsSync(listenTarget.path)) {
      fs.unlinkSync(listenTarget.path);
    }
    if (pidFile && fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
    }
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    if (shutdownPromise) {
      // Already accepted before the listener finished closing: reset it so the
      // client retries or reports a connection error instead of half-working.
      socket.destroy();
      return;
    }
    sockets.add(socket);
    disarmIdleTimer();
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", (chunk) => {
      buffer += chunk;
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        void handleRequest(line).catch((error) => {
          process.stderr.write(`[broker] client request failed: ${error.message}\n`);
          socket.destroy();
        });
      }
    });

    async function handleRequest(line) {
      if (!line.trim()) {
        return;
      }

      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        send(socket, {
          id: null,
          error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
        });
        return;
      }

      if (!message || typeof message !== "object" || Array.isArray(message)) {
        send(socket, { id: null, error: buildJsonRpcError(-32600, "Invalid Request") });
        return;
      }

      if (message.id !== undefined && message.method === "initialize") {
        send(socket, {
          id: message.id,
          result: {
            userAgent: "codex-companion-broker"
          }
        });
        return;
      }

      if (message.method === "initialized" && message.id === undefined) {
        return;
      }

      if (message.id !== undefined && message.method === "broker/shutdown") {
        // The caller (a SessionEnd hook) decides to shut the broker down from a
        // snapshot of the job index, and another session can enqueue a job and
        // connect in the gap between that snapshot and this request. Only the
        // broker knows whether it is actually idle, so it refuses while anyone
        // else is connected at all: a client is a client from the moment it is
        // accepted, and `CodexAppServerClient` connects before it writes its
        // first line. The requester's own connection is the one that does not
        // count. Refusing is fail-safe and costs nothing that the idle timer
        // does not already cost — that timer is likewise held off by any open
        // socket, so a client that hangs up lets both mechanisms proceed.
        const busy =
          (activeRequest && activeRequest.socket !== socket) ||
          (activeStreamSocket && activeStreamSocket !== socket) ||
          [...sockets].some((other) => other !== socket);
        if (busy) {
          send(socket, { id: message.id, result: { busy: true } });
          return;
        }
        // Test knob (Windows E2E only): acknowledge the shutdown and stay up,
        // so SessionEnd has to go through the recorded-pid kill path.
        if (process.platform === "win32" && process.env.CODEX_COMPANION_BROKER_HANG_ON_SHUTDOWN === "1") {
          send(socket, { id: message.id, result: {} });
          process.stderr.write("[broker] test knob: acknowledged shutdown, staying up\n");
          return;
        }
        send(socket, { id: message.id, result: {} });
        await shutdownAndExit(server);
        return;
      }

      if (message.id === undefined) {
        return;
      }

      const isInterrupt = isInterruptRequest(message);
      const streaming = STREAMING_METHODS.has(message.method);
      if (!isInterrupt && (activeRequest || (activeStreamSocket && (activeStreamSocket !== socket || streaming)))) {
        send(socket, { id: message.id, error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.") });
        return;
      }

      const params = message.params ?? {};
      if (isInterrupt) {
        try {
          const result = await appClient.request(message.method, params);
          send(socket, { id: message.id, result });
        } catch (error) {
          send(socket, { id: message.id, error: buildJsonRpcError(error.rpcCode ?? -32000, error.message) });
        }
        return;
      }
      if (message.method === "thread/unsubscribe") {
        if (activeStreamThreadIds?.has(params.threadId)) {
          send(socket, { id: message.id, error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Thread still has an active turn.") });
          return;
        }
        releaseThread(socket, params.threadId);
        send(socket, { id: message.id, result: { status: "unsubscribed" } });
        return;
      }

      const request = { socket, streaming, archiving: message.method === "thread/archive", completed: new Set() };
      activeRequest = request;
      const resumeId = message.method === "thread/resume" ? params.threadId : null;
      const archiveId = message.method === "thread/archive" ? params.threadId : null;
      if (resumeId) pendingResumes.set(resumeId, (pendingResumes.get(resumeId) ?? 0) + 1);
      try {
        if (archiveId && (threadOwners.has(archiveId) || pendingResumes.has(archiveId) || activeStreamThreadIds?.has(archiveId))) {
          send(socket, { id: message.id, error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Thread still has a broker owner.") });
          return;
        }
        if (resumeId || archiveId) await unsubscribes.get(resumeId ?? archiveId);
        if (!sockets.has(socket)) return;
        const result = await appClient.request(message.method, params);
        if (SUBSCRIBING_METHODS.has(message.method)) claimThread(socket, result?.thread?.id);
        if (message.method === "review/start") claimThread(socket, result?.reviewThreadId);
        if (streaming && activeRequest === request && (!result?.turn?.status || result.turn.status === "inProgress")) {
          const threadIds = buildStreamThreadIds(message.method, params, result);
          if (![...threadIds].some((id) => request.completed.has(id))) {
            activeStreamSocket = socket;
            activeStreamThreadIds = threadIds;
          }
        }
        send(socket, { id: message.id, result });
      } catch (error) {
        send(socket, { id: message.id, error: buildJsonRpcError(error.rpcCode ?? -32000, error.message) });
      } finally {
        if (activeRequest === request) activeRequest = null;
        if (resumeId) {
          const remaining = pendingResumes.get(resumeId) - 1;
          if (remaining > 0) pendingResumes.set(resumeId, remaining);
          else {
            pendingResumes.delete(resumeId);
            unsubscribeOrphan(resumeId);
          }
        }
      }
    }

    socket.on("close", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
      // Observable marker for callers (tests, operators) that need to know the
      // broker has actually processed this socket's close — not just that the
      // OS closed it — before a busy/idle check that counts `sockets` can be
      // trusted.
      process.stderr.write(`[broker] client disconnected (${sockets.size} remaining)\n`);
      armIdleTimer();
    });

    socket.on("error", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
      armIdleTimer();
    });
  });

  process.on("SIGTERM", () => {
    void shutdownAndExit(server);
  });

  process.on("SIGINT", () => {
    void shutdownAndExit(server);
  });

  // The shared app-server dying takes the broker with it: every client sees its
  // socket close and ends its turn as failed instead of waiting on a runtime
  // that no longer exists.
  void appClient.exitPromise.then(() => {
    process.stderr.write(`[broker] app-server exited${appClient.exitError ? ` (${appClient.exitError.message})` : ""}; shutting down\n`);
    void shutdownAndExit(server);
  });

  server.listen(listenTarget.path, () => {
    // Start counting down immediately: a broker that is spawned but never
    // receives a client (or whose only client connects briefly during the
    // readiness probe) must still self-terminate instead of lingering.
    armIdleTimer();
    registerOwnSessionRecord();
  });
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
