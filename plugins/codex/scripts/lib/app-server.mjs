/**
 * @typedef {Error & { data?: unknown, rpcCode?: number }} ProtocolError
 * @typedef {import("./app-server-protocol").AppServerMethod} AppServerMethod
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").AppServerNotificationHandler} AppServerNotificationHandler
 * @typedef {import("./app-server-protocol").ClientInfo} ClientInfo
 * @typedef {import("./app-server-protocol").CodexAppServerClientOptions} CodexAppServerClientOptions
 * @typedef {import("./app-server-protocol").InitializeCapabilities} InitializeCapabilities
 */
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { spawn } from "node:child_process";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { ensureBrokerSession, loadBrokerSession } from "./broker-lifecycle.mjs";
import { buildLaunch, notFound, resolveExecutable, terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../../.claude-plugin/plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

export const BROKER_ENDPOINT_ENV = "CODEX_COMPANION_APP_SERVER_ENDPOINT";
export const BROKER_BUSY_RPC_CODE = -32001;

const NON_INTERACTIVE_DENIAL_REASON = "Non-interactive Codex runner: no operator to approve.";

/** @type {ClientInfo} */
const DEFAULT_CLIENT_INFO = {
  title: "Codex Plugin",
  name: "Claude Code",
  version: PLUGIN_MANIFEST.version ?? "0.0.0"
};

/** @type {InitializeCapabilities} */
const DEFAULT_CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta"
  ]
};

export function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = /** @type {ProtocolError} */ (new Error(message));
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

export class AppServerClientBase {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.acceptedRequest = false;
    this.stderr = "";
    this.closed = false;
    this.exitError = null;
    /** @type {AppServerNotificationHandler | null} */
    this.notificationHandler = null;
    this.lineBuffer = "";
    this.transport = "unknown";

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  async initializeProtocol() {
    const response = this.request("initialize", {
      clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
    });
    const timeoutMs = this.options.initializeTimeoutMs;
    if (timeoutMs) {
      let timer;
      try {
        await Promise.race([
          response,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Codex app-server initialize timed out.")), timeoutMs);
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      await response;
    }
    this.notify("initialized", {});
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * @template {AppServerMethod} M
   * @param {M} method
   * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<import("./app-server-protocol").AppServerResponse<M>>}
   */
  request(method, params, options = {}) {
    if (this.closed || this.exitResolved) {
      throw new Error("codex app-server client is closed.");
    }

    const id = this.nextId;
    this.nextId += 1;

    let timer;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      if (options.timeoutMs) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(Object.assign(new Error(`Codex app-server ${method} timed out after ${options.timeoutMs} ms.`), { rpcTimedOut: true }));
        }, options.timeoutMs);
      }
      try {
        this.sendMessage({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    }).finally(() => clearTimeout(timer));
  }

  notify(method, params = {}) {
    if (this.closed) {
      return;
    }
    this.sendMessage({ method, params });
  }

  handleChunk(chunk) {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(createProtocolError(message.error.message ?? `codex app-server ${pending.method} failed.`, message.error));
      } else {
        if (pending.method !== "initialize") this.acceptedRequest = true;
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(/** @type {AppServerNotification} */ (message));
    }
  }

  // `--write` runs use `approvalPolicy: "on-request"`, so app-server sends
  // server->client approval requests. Rejecting them with -32601 makes the turn
  // error out or hang. This client runs Codex non-interactively — there is no
  // operator to ask — so every approval is answered with that request type's own
  // refusal variant. The generated types disagree on shape: the v1 approvals take
  // a `ReviewDecision` (refusal `{ denied: { rejection } }`), the v2 item
  // approvals take a plain `"decline"` enum with no room for a reason, and
  // `PermissionsRequestApprovalResponse` has no refusal variant at all, so
  // granting nothing for the turn is its fail-closed answer.
  handleServerRequest(message) {
    switch (message.method) {
      case "execCommandApproval":
      case "applyPatchApproval":
        this.sendMessage({
          id: message.id,
          result: { decision: { denied: { rejection: NON_INTERACTIVE_DENIAL_REASON } } }
        });
        return;

      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this.sendMessage({ id: message.id, result: { decision: "decline" } });
        return;

      case "item/permissions/requestApproval":
        this.sendMessage({ id: message.id, result: { permissions: {}, scope: "turn" } });
        return;

      // MCP servers (e.g. ChatGPT connectors surfaced as `codex_apps`) ask for
      // the operator's consent via an elicitation. Accepting one fabricates that
      // consent: a url-mode accept tells the MCP server an out-of-band
      // authorization succeeded when nobody completed it, and a form-mode accept
      // with `content: null` lets the tool call proceed without the values it
      // asked for. Decline every mode — url/form flows must be completed in an
      // interactive Codex session.
      case "mcpServer/elicitation/request":
        this.sendMessage({ id: message.id, result: { action: "decline" } });
        return;

      default:
        this.sendMessage({
          id: message.id,
          error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
        });
    }
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.exitError = error ?? null;

    for (const pending of this.pending.values()) {
      pending.reject(this.exitError ?? new Error("codex app-server connection closed."));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  sendMessage(_message) {
    throw new Error("sendMessage must be implemented by subclasses.");
  }
}

// Closing a direct app-server is a teardown step, not a negotiation: the turn
// timeout calls it precisely because the child is misbehaving. Ask (stdin EOF),
// then tell (SIGTERM), then insist (SIGKILL), and in the worst case return to the
// caller anyway — a leaked child process is a smaller problem than a companion
// that never finishes writing the job record.
const CLOSE_TERM_MS = 50;
const CLOSE_KILL_MS = 2000;
const CLOSE_DEADLINE_MS = 5000;

class SpawnedCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "direct";
  }

  async initialize() {
    const env = this.options.env ?? process.env;
    // No shell on Windows either: resolve codex.cmd/codex.exe and launch it the
    // way runCommand does. Unresolved fails as ENOENT without spawning, so a
    // codex.exe planted in the workspace never runs.
    let launch = { file: "codex", args: ["app-server"], env, windowsVerbatimArguments: false };
    if (process.platform === "win32") {
      const resolved = resolveExecutable("codex", { cwd: this.cwd, env });
      if (resolved === null) {
        throw notFound("codex");
      }
      launch = buildLaunch(resolved, ["app-server"], env);
    }
    this.proc = spawn(launch.file, launch.args, {
      cwd: this.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      this.handleExit(error);
    });

    this.proc.on("exit", (code, signal) => {
      const stderr = this.stderr.trim();
      const detail =
        code === 0
          ? null
          : createProtocolError(
              `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${stderr ? `\n${stderr}` : ""}`
            );
      this.handleExit(detail);
    });

    // Frames end at "\n" only. `readline` also breaks lines at U+2028/U+2029,
    // which JSON leaves raw inside strings, so a notification carrying either
    // arrived as two unparsable halves and the app-server was declared dead.
    this.proc.stdout.on("data", (chunk) => {
      this.handleChunk(chunk);
    });

    await this.initializeProtocol();
  }

  // On Windows a codex.cmd shim makes the direct child cmd.exe (running node,
  // running codex), so the whole tree has to go — `taskkill /T /F` on the live
  // handle's pid is the only escalation available there.
  terminateChild(signal) {
    if (!this.proc || this.proc.exitCode !== null || this.proc.signalCode !== null) {
      return;
    }
    try {
      if (process.platform === "win32") {
        terminateProcessTree(this.proc.pid);
      } else {
        this.proc.kill(signal);
      }
    } catch {
      // Best-effort teardown: never throw on the way out.
    }
  }

  // One bounded close per client, memoized: a second call must return the first
  // call's outcome, never fall through to an unbounded wait on a process that may
  // have outlived the deadline. The timeout path closes twice by design.
  close() {
    if (!this.closePromise) {
      this.closePromise = this.closeOnce();
    }
    return this.closePromise;
  }

  async closeOnce() {
    this.closed = true;

    const timers = [];
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.stdin.end();
      timers.push(setTimeout(() => this.terminateChild("SIGTERM"), CLOSE_TERM_MS));
      timers.push(setTimeout(() => this.terminateChild("SIGKILL"), CLOSE_KILL_MS));
    }

    let deadlineTimer = null;
    try {
      await Promise.race([
        this.exitPromise,
        new Promise((resolve) => {
          deadlineTimer = setTimeout(resolve, CLOSE_DEADLINE_MS);
        })
      ]);
    } finally {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
      }
    }
    // What close() saw, not what it asked for: `exitPromise` also settles on a
    // spawn 'error' or a JSONL parse error while the child is still running.
    // No proc: nothing to observe; never reaches a record (the catch path
    // discards the close result).
    return { exited: !this.proc || this.proc.exitCode !== null || this.proc.signalCode !== null };
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (!stdin) {
      throw new Error("codex app-server stdin is not available.");
    }
    stdin.write(line);
  }
}

export class BrokerCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "broker";
    this.endpoint = options.brokerEndpoint;
  }

  async initialize() {
    await new Promise((resolve, reject) => {
      const target = parseBrokerEndpoint(this.endpoint);
      const connectImpl = this.options.connectImpl ?? ((socketPath) => net.createConnection({ path: socketPath }));
      const connectTimeoutMs = this.options.connectTimeoutMs ?? 2000;
      this.socket = connectImpl(target.path);
      this.socket.setEncoding("utf8");
      // A socket stuck in `connecting` fires neither connect nor error (#773).
      const timer = setTimeout(() => {
        const error = Object.assign(new Error(`codex app-server broker connect timed out after ${connectTimeoutMs} ms.`), {
          code: "ETIMEDOUT"
        });
        this.socket.destroy();
        reject(error);
      }, connectTimeoutMs);
      this.socket.on("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      this.socket.on("data", (chunk) => {
        this.handleChunk(chunk);
      });
      this.socket.on("error", (error) => {
        clearTimeout(timer);
        if (!this.exitResolved) {
          reject(error);
        }
        this.handleExit(error);
      });
      this.socket.on("close", () => {
        this.handleExit(this.exitError);
      });
    });

    await this.initializeProtocol();
  }

  // A broker client owns no process: releasing the socket is its whole exit.
  async close() {
    if (!this.closed) {
      this.closed = true;
      if (this.socket) this.socket.destroy();
      else this.handleExit(null);
    }
    await this.exitPromise;
    return { exited: true };
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const socket = this.socket;
    if (!socket) {
      throw new Error("codex app-server broker connection is not connected.");
    }
    socket.write(line);
  }
}

// The connection went away underneath us: reset by the peer, a write to a closed
// pipe, or our own "connection closed" error, which carries no errno at all.
function isConnectionDropped(error) {
  if (error?.code) {
    return error.code === "ECONNRESET" || error.code === "EPIPE";
  }
  return /connection closed/i.test(error?.message ?? "");
}

export class CodexAppServerClient {
  static async connect(cwd, options = {}) {
    let brokerEndpoint = null;
    if (!options.disableBroker) {
      brokerEndpoint = options.brokerEndpoint ?? options.env?.[BROKER_ENDPOINT_ENV] ?? process.env[BROKER_ENDPOINT_ENV] ?? null;
      if (!brokerEndpoint && options.reuseExistingBroker) {
        brokerEndpoint = loadBrokerSession(cwd)?.endpoint ?? null;
      }
      if (!brokerEndpoint && !options.reuseExistingBroker) {
        const brokerSession = await ensureBrokerSession(cwd, { env: options.env });
        brokerEndpoint = brokerSession?.endpoint ?? null;
      }
    }
    const connectDirect = async () => {
      const direct = new SpawnedCodexAppServerClient(cwd, options);
      try {
        await (options.startDirect
          ? options.startDirect(() => direct.initialize())
          : direct.initialize());
        return direct;
      } catch (error) {
        await direct.close().catch(() => {});
        throw error;
      }
    };
    if (!brokerEndpoint) return connectDirect();

    const client = new BrokerCodexAppServerClient(cwd, { ...options, brokerEndpoint });
    try {
      await client.initialize();
      return client;
    } catch (error) {
      // A broker that is shutting down accepts the connection and drops it before
      // answering `initialize`. That is a race with someone else's SessionEnd, not
      // a reason to fail a background job — run on our own app-server instead.
      if (!isConnectionDropped(error)) {
        if (options.initializeTimeoutMs) await client.close().catch(() => {});
        throw error;
      }
      await client.close().catch(() => {});
      return connectDirect();
    }
  }
}
