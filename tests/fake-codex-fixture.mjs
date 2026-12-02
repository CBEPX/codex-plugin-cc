import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { writeExecutable } from "./helpers.mjs";

export function installFakeCodex(binDir, behavior = "review-ok") {
  const statePath = path.join(binDir, "fake-codex-state.json");
  // Windows runs the body through a codex.cmd shim (below), so it needs a .cjs name.
  const scriptPath = path.join(binDir, process.platform === "win32" ? "codex.cjs" : "codex");
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const readline = require("node:readline");

	const STATE_PATH = ${JSON.stringify(statePath)};
	const BEHAVIOR = ${JSON.stringify(behavior)};
	const interruptibleTurns = new Map();

	function loadState() {
	  if (!fs.existsSync(STATE_PATH)) {
	    return { nextThreadId: 1, nextTurnId: 1, appServerStarts: 0, threads: [], capabilities: null, lastInterrupt: null };
	  }
	  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
	}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function requiresExperimental(field, message, state) {
  if (!(field in (message.params || {}))) {
    return false;
  }
  return !state.capabilities || state.capabilities.experimentalApi !== true;
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function buildThread(thread) {
  return {
    id: thread.id,
    preview: thread.preview || "",
    ephemeral: Boolean(thread.ephemeral),
    modelProvider: "openai",
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    status: { type: "idle" },
    path: null,
    cwd: thread.cwd,
    cliVersion: "fake-codex",
    source: "appServer",
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: thread.name || null,
    turns: []
  };
}

function buildTurn(id, status = "inProgress", error = null) {
  return { id, status, items: [], error };
}

function buildAccountReadResult() {
  switch (BEHAVIOR) {
    case "logged-out":
    case "refreshable-auth":
    case "auth-run-fails":
      return { account: null, requiresOpenaiAuth: true };
    case "provider-no-auth":
    case "env-key-provider":
      return { account: null, requiresOpenaiAuth: false };
    case "api-key-account-only":
      return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
    default:
      return {
        account: { type: "chatgpt", email: "test@example.com", planType: "plus" },
        requiresOpenaiAuth: true
      };
  }
}

function buildConfigReadResult() {
  switch (BEHAVIOR) {
    case "provider-no-auth":
      return {
        config: { model_provider: "ollama" },
        origins: {}
      };
    case "env-key-provider":
      return {
        config: {
          model_provider: "openai-custom",
          model_providers: {
            "openai-custom": {
              name: "OpenAI custom",
              env_key: "OPENAI_API_KEY",
              requires_openai_auth: false
            }
          }
        },
        origins: {}
      };
    default:
      return {
        config: { model_provider: "openai", model: process.env.FAKE_CODEX_DEFAULT_MODEL || null },
        origins: {}
      };
  }
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

function resolvedModel(params) {
  return params.model || params.config?.model || "gpt-5.4";
}

function resolvedEffort(params) {
  return params.config?.model_reasoning_effort ?? (BEHAVIOR === "resolved-effort" ? "medium" : null);
}

function nextThread(state, cwd, ephemeral) {
  const thread = {
    id: "thr_" + state.nextThreadId++,
    cwd: cwd || process.cwd(),
    name: null,
    preview: "",
    ephemeral: Boolean(ephemeral),
    createdAt: now(),
    updatedAt: now()
  };
  state.threads.unshift(thread);
  saveState(state);
  return thread;
}

function ensureThread(state, threadId) {
  const thread = state.threads.find((candidate) => candidate.id === threadId);
  if (!thread) {
    throw new Error("unknown thread " + threadId);
  }
  return thread;
}

function nextTurnId(state) {
  const turnId = "turn_" + state.nextTurnId++;
  saveState(state);
  return turnId;
}

function importLedgerPath() {
  return path.join(process.env.CODEX_HOME || path.join(process.env.HOME, ".codex"), "external_agent_session_imports.json");
}

function loadImportLedger() {
  const ledgerPath = importLedgerPath();
  return fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, "utf8")) : { records: [] };
}

function saveImportLedger(ledger) {
  const ledgerPath = importLedgerPath();
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
}

function emitTurnCompleted(threadId, turnId, item) {
  const items = Array.isArray(item) ? item : [item];
  send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
  for (const entry of items) {
    if (entry && entry.started) {
      send({ method: "item/started", params: { threadId, turnId, item: entry.started } });
    }
    if (entry && entry.completed) {
      send({ method: "item/completed", params: { threadId, turnId, item: entry.completed } });
    }
  }
  send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
}

function emitTurnCompletedLater(threadId, turnId, item, delayMs) {
  setTimeout(() => {
    emitTurnCompleted(threadId, turnId, item);
  }, delayMs);
}

function nativeReviewText(target) {
  if (target.type === "baseBranch") {
    return "Reviewed changes against " + target.branch + ".\\nNo material issues found.";
  }
  if (target.type === "custom") {
    return "Reviewed custom target.\\nNo material issues found.";
  }
  return "Reviewed uncommitted changes.\\nNo material issues found.";
}

function structuredReviewPayload(prompt) {
  // FAKE_CODEX_REVIEW_ANSWER_TEXT: the structured review's final answer verbatim.
  if (process.env.FAKE_CODEX_REVIEW_ANSWER_TEXT) {
    return process.env.FAKE_CODEX_REVIEW_ANSWER_TEXT;
  }
  if (prompt.includes("adversarial software review")) {
    if (BEHAVIOR === "adversarial-clean") {
      return JSON.stringify({
        verdict: "approve",
        summary: "No material issues found.",
        findings: [],
        next_steps: []
      });
    }

    return JSON.stringify({
      verdict: "needs-attention",
      summary: "One adversarial concern surfaced.",
      findings: [
        {
          severity: "high",
          title: "Missing empty-state guard",
          body: "The change assumes data is always present.",
          file: "src/app.js",
          line_start: 4,
          line_end: 6,
          confidence: 0.87,
          recommendation: "Handle empty collections before indexing."
        }
      ],
      next_steps: ["Add an empty-state test."]
    });
  }

  if (BEHAVIOR === "invalid-json") {
    return "not valid json";
  }

  return JSON.stringify({
    verdict: "approve",
    summary: "No material issues found.",
    findings: [],
    next_steps: []
  });
}

function taskPayload(prompt, resume) {
  // FAKE_CODEX_ANSWER_TEXT: the final answer verbatim, for tests about what the
  // transport does with particular characters in a notification.
  if (process.env.FAKE_CODEX_ANSWER_TEXT) {
    return process.env.FAKE_CODEX_ANSWER_TEXT;
  }
  if (prompt.includes("<task>") && prompt.includes("Only review the work from the previous Claude turn.")) {
    if (BEHAVIOR === "adversarial-clean") {
      return "ALLOW: No blocking issues found in the previous turn.";
    }
    return "BLOCK: Missing empty-state guard in src/app.js:4-6.";
  }

  if (resume || prompt.includes("Continue from the current thread state") || prompt.includes("follow up")) {
    return "Resumed the prior run.\\nFollow-up prompt accepted.";
  }

  return "Handled the requested task.\\nTask prompt accepted.";
}

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli test");
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--help") {
  console.log("fake app-server help");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (BEHAVIOR === "logged-out" || BEHAVIOR === "refreshable-auth" || BEHAVIOR === "auth-run-fails" || BEHAVIOR === "provider-no-auth" || BEHAVIOR === "env-key-provider" || BEHAVIOR === "api-key-account-only") {
    console.error("not authenticated");
    process.exit(1);
  }
  console.log("logged in");
  process.exit(0);
}
if (args[0] === "login") {
  process.exit(0);
}
if (args[0] !== "app-server") {
  process.exit(1);
}
const bootState = loadState();
bootState.appServerStarts = (bootState.appServerStarts || 0) + 1;
saveState(bootState);

const rl = readline.createInterface({ input: process.stdin });

// Test knob: linger after stdin closes (and ignore the client's SIGTERM
// escalation) so a test can observe the window while a broker is shutting its
// app-server child down.
const CLOSE_DELAY_MS = Number(process.env.FAKE_CODEX_CLOSE_DELAY_MS || 0);

// Test knob: hold a plain turn open for this long before completing it, so a
// test can observe a job that is still running.
const TURN_DELAY_MS = Number(process.env.FAKE_CODEX_TURN_DELAY_MS || 0);
// Test knob: hold a review/start turn open for this long before it completes, so
// a test can cancel a running built-in review. Registered like a held plain turn.
const REVIEW_DELAY_MS = Number(process.env.FAKE_CODEX_REVIEW_DELAY_MS || 0);

// Test knob: for with-subagent, announce the sub-thread (thread/started) before
// the turn/start response, so the client must buffer and replay it.
const SUBAGENT_EARLY_STARTED = process.env.FAKE_CODEX_SUBAGENT_EARLY_STARTED === "1";

// Test knob: answer turn/interrupt but keep running the turn, the way a real
// app-server that has wedged on a tool call does. Also records that the client
// closed the connection, which is the only thing that stops such a turn.
const IGNORE_INTERRUPT = process.env.FAKE_CODEX_IGNORE_INTERRUPT === "1";
if (IGNORE_INTERRUPT) {
  rl.on("close", () => {
    const closingState = loadState();
    closingState.clientClosed = true;
    saveState(closingState);
  });
}
// Test knob: answer but ignore only the first N turn/interrupt requests this
// app-server sees (the turn keeps running); later ones are honoured.
const IGNORE_FIRST_INTERRUPTS = Number(process.env.FAKE_CODEX_IGNORE_FIRST_INTERRUPTS || 0);
let interruptsSeen = 0;
if (CLOSE_DELAY_MS > 0) {
  process.on("SIGTERM", () => {});
  rl.on("close", () => {
    setTimeout(() => process.exit(0), CLOSE_DELAY_MS);
  });
}

// Test knob: exit the moment the interrupt is answered and never send the
// turn's terminal notification, the way an app-server that dies (or is killed)
// mid-turn does.
const EXIT_AFTER_INTERRUPT = process.env.FAKE_CODEX_EXIT_AFTER_INTERRUPT === "1";

// Test knob: an app-server that survives stdin EOF and ignores SIGTERM, so only
// SIGKILL can end it. The interval is what keeps the process alive once stdin
// is gone.
if (process.env.FAKE_CODEX_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}

rl.on("line", (line) => {
  if (!line.trim()) {
    return;
  }

  const message = JSON.parse(line);
  const state = loadState();

  try {
    switch (message.method) {
      case "initialize":
        if (BEHAVIOR === "initialize-stalls" || process.env.FAKE_CODEX_RECORD_INITIALIZE === "1") {
          fs.writeFileSync(path.join(path.dirname(STATE_PATH), "initialize-pending"), String(process.pid));
        }
        if (BEHAVIOR === "initialize-stalls") break;
        state.capabilities = message.params.capabilities || null;
        saveState(state);
        send({ id: message.id, result: { userAgent: "fake-codex-app-server" } });
        break;

      case "initialized":
        break;

      case "account/read":
        send({ id: message.id, result: buildAccountReadResult() });
        break;

      case "config/read":
        if (BEHAVIOR === "config-read-fails") {
          throw new Error("config/read failed for cwd");
        }
        send({ id: message.id, result: buildConfigReadResult() });
        break;

      case "model/list":
        if (BEHAVIOR === "model-list-fails") {
          throw new Error("model/list unavailable");
        }
        send({ id: message.id, result: { data: [
          { model: "gpt-5.4", isDefault: true, hidden: false },
          { model: "gpt-6-sol", isDefault: false, hidden: false }
        ], nextCursor: null } });
        break;

      case "thread/start": {
        if (BEHAVIOR === "auth-run-fails") {
          throw new Error("authentication expired; run codex login");
        }
        if (requiresExperimental("persistExtendedHistory", message, state) || requiresExperimental("persistFullHistory", message, state)) {
          throw new Error("thread/start.persistFullHistory requires experimentalApi capability");
        }
        const thread = nextThread(state, message.params.cwd, message.params.ephemeral);
        state.lastThreadStart = { ...message.params, threadId: thread.id };
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread), model: resolvedModel(message.params), modelProvider: "openai", serviceTier: null, cwd: thread.cwd, approvalPolicy: message.params.approvalPolicy || "never", sandbox: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false }, reasoningEffort: resolvedEffort(message.params) } });
        send({ method: "thread/started", params: { thread: { id: thread.id } } });
        break;
      }

      case "thread/name/set": {
        const thread = ensureThread(state, message.params.threadId);
        thread.name = message.params.name;
        thread.updatedAt = now();
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/list": {
        if (BEHAVIOR === "archive-list-omits-thread" && message.params.archived) {
          send({ id: message.id, result: { data: [], nextCursor: null } });
          break;
        }
        let threads = state.threads.filter((thread) => Boolean(thread.archived) === Boolean(message.params.archived));
        if (message.params.cwd) {
          threads = threads.filter((thread) => thread.cwd === message.params.cwd);
        }
        if (message.params.searchTerm) {
          threads = threads.filter((thread) => (thread.name || "").includes(message.params.searchTerm));
        }
        threads.sort((left, right) => right.updatedAt - left.updatedAt);
        send({ id: message.id, result: { data: threads.map(buildThread), nextCursor: null } });
        break;
      }

      case "thread/unsubscribe": {
        state.unsubscribedThreads ??= [];
        state.unsubscribedThreads.push(message.params.threadId);
        saveState(state);
        send({ id: message.id, result: { status: "unsubscribed" } });
        break;
      }

      case "thread/archive": {
        const thread = ensureThread(state, message.params.threadId);
        thread.archived = true;
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/unarchive": {
        const thread = ensureThread(state, message.params.threadId);
        thread.archived = false;
        state.lastUnarchivedThread = thread.id;
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread) } });
        break;
      }

      case "thread/resume": {
        if (requiresExperimental("persistExtendedHistory", message, state) || requiresExperimental("persistFullHistory", message, state)) {
          throw new Error("thread/resume.persistFullHistory requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        if (thread.archived) throw new Error("Cannot resume an archived thread");
        thread.updatedAt = now();
        state.lastThreadResume = { ...message.params };
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread), model: resolvedModel(message.params), modelProvider: "openai", serviceTier: null, cwd: thread.cwd, approvalPolicy: message.params.approvalPolicy || "never", sandbox: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false }, reasoningEffort: resolvedEffort(message.params) } });
        break;
      }

      case "externalAgentConfig/import": {
        if (BEHAVIOR === "external-import-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: externalAgentConfig/import" } });
          break;
        }
        if (BEHAVIOR === "external-import-fails") {
          send({ id: message.id, result: {} });
          send({ method: "externalAgentConfig/import/completed", params: {} });
          break;
        }
        const sessions = (message.params.migrationItems || [])
          .flatMap((item) => item.details && Array.isArray(item.details.sessions) ? item.details.sessions : []);
        const session = sessions[0];
        if (!session) {
          throw new Error("missing external session migration");
        }
        const sourcePath = fs.realpathSync(session.path);
        const contents = fs.readFileSync(sourcePath, "utf8");
        const contentSha256 = crypto.createHash("sha256").update(contents).digest("hex");
        const ledger = loadImportLedger();
        let record = ledger.records.find(
          (candidate) => candidate.source_path === sourcePath && candidate.content_sha256 === contentSha256
        );
        let thread;
        if (record) {
          thread = ensureThread(state, record.imported_thread_id);
        } else {
          const records = contents.split(/\\r?\\n/).filter(Boolean).map((line) => JSON.parse(line));
          const title = records.find((entry) => entry.type === "custom-title")?.customTitle || null;
          const messages = records
            .filter((entry) => entry.type === "user" || entry.type === "assistant")
            .map((entry) => ({ role: entry.type, text: entry.message?.content || "" }));
          thread = nextThread(state, session.cwd, false);
          thread.name = title;
          thread.preview = messages.find((entry) => entry.role === "user")?.text || "";
          thread.visibleMessages = messages;
          state.lastExternalAgentImport = { sourcePath, threadId: thread.id, messages };
          record = {
            source_path: sourcePath,
            content_sha256: contentSha256,
            imported_thread_id: thread.id,
            imported_at: now(),
            source_modified_at: null
          };
          ledger.records.push(record);
          saveState(state);
          saveImportLedger(ledger);
        }
        if (BEHAVIOR === "external-import-transcript-grows") {
          fs.appendFileSync(sourcePath, JSON.stringify({ type: "assistant", message: { content: "Later." } }) + "\\n");
          const result = { itemType: "SESSIONS", successes: [{ source: sourcePath, target: thread.id }], failures: [] };
          send({ method: "externalAgentConfig/import/completed", params: { importId: "other", itemTypeResults: [] } });
          send({ method: "externalAgentConfig/import/completed", params: { importId: "this-import", itemTypeResults: [result] } });
          send({ id: message.id, result: { importId: "this-import" } });
          break;
        }
        send({ id: message.id, result: {} });
        send({ method: "externalAgentConfig/import/completed", params: {} });
        break;
      }

      case "review/start": {
        if (BEHAVIOR === "review-start-silent") {
          state.reviewStartPending = true;
          saveState(state);
          break;
        }
        const thread = ensureThread(state, message.params.threadId);
        let reviewThread = thread;
        if (message.params.delivery === "detached") {
          reviewThread = nextThread(state, thread.cwd, true);
          send({ method: "thread/started", params: { thread: { id: reviewThread.id } } });
        }
        const turnId = nextTurnId(state);
        send({ id: message.id, result: { turn: buildTurn(turnId), reviewThreadId: reviewThread.id } });
        const entered = { started: { type: "enteredReviewMode", id: turnId, review: "current changes" } };
        const finished = [
          ...(BEHAVIOR === "with-reasoning"
            ? [
                {
                  completed: {
                    type: "reasoning",
                    id: "reasoning_" + turnId,
                    summary: [{ text: "Reviewed the changed files and checked the likely regression paths." }],
                    content: []
                  }
                }
              ]
            : []),
          {
            completed: { type: "exitedReviewMode", id: turnId, review: nativeReviewText(message.params.target) }
          }
        ];
        if (REVIEW_DELAY_MS > 0) {
          // Registered in interruptibleTurns: turn/interrupt completes it as
          // "interrupted", and the FAKE_CODEX_IGNORE_* knobs apply.
          send({ method: "turn/started", params: { threadId: reviewThread.id, turn: buildTurn(turnId) } });
          send({ method: "item/started", params: { threadId: reviewThread.id, turnId, item: entered.started } });
          const timer = setTimeout(() => {
            if (!interruptibleTurns.has(turnId)) {
              return;
            }
            interruptibleTurns.delete(turnId);
            for (const entry of finished) {
              send({ method: "item/completed", params: { threadId: reviewThread.id, turnId, item: entry.completed } });
            }
            send({ method: "turn/completed", params: { threadId: reviewThread.id, turn: buildTurn(turnId, "completed") } });
          }, REVIEW_DELAY_MS);
          interruptibleTurns.set(turnId, { threadId: reviewThread.id, timer });
          break;
        }
        emitTurnCompleted(reviewThread.id, turnId, [entered, ...finished]);
        break;
      }

	      case "turn/start": {
	        if (BEHAVIOR === "turn-start-silent") {
	          fs.writeFileSync(path.join(path.dirname(STATE_PATH), "turn-start-pending"), "");
	          break;
	        }
	        if (BEHAVIOR === "turn-start-fails") {
	          throw new Error("turn/start failed after thread resolution");
	        }
	        const thread = ensureThread(state, message.params.threadId);
	        const prompt = (message.params.input || [])
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("\\n");
        const turnId = nextTurnId(state);
        thread.updatedAt = now();
	        state.lastTurnStart = {
	          threadId: message.params.threadId,
	          turnId,
	          model: message.params.model ?? null,
	          effort: message.params.effort ?? null,
	          prompt
	        };
	        saveState(state);
        let earlySubThread = null;
        if (SUBAGENT_EARLY_STARTED && BEHAVIOR === "with-subagent") {
          earlySubThread = nextThread(state, thread.cwd, true);
          const earlyRecord = ensureThread(state, earlySubThread.id);
          earlyRecord.name = "design-challenger";
          saveState(state);
          send({ method: "thread/started", params: { thread: { ...buildThread(earlyRecord), name: "design-challenger", agentNickname: "design-challenger" } } });
        }
	        send({ id: message.id, result: { turn: BEHAVIOR === "turn-start-without-id" ? { status: "inProgress", items: [] } : buildTurn(turnId) } });

        const payload = message.params.outputSchema && message.params.outputSchema.properties && message.params.outputSchema.properties.verdict
          ? structuredReviewPayload(prompt)
          : taskPayload(prompt, thread.name && thread.name.startsWith("Codex Companion Task") && prompt.includes("Continue from the current thread state"));

        const failFirstResume = BEHAVIOR === "error-notification-once-on-resume" &&
          state.lastThreadResume?.threadId === thread.id && !state.capacityErrorSent;
        if (BEHAVIOR === "error-notification" || BEHAVIOR === "error-notification-retry" || failFirstResume) {
          if (failFirstResume) {
            state.capacityErrorSent = true;
            saveState(state);
          }
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({
            method: "error",
            params: {
              threadId: thread.id,
              turnId,
              willRetry: BEHAVIOR === "error-notification-retry",
              error: { message: "Selected model is at capacity" }
            }
          });
          if (BEHAVIOR === "error-notification-retry") {
            // Codex retried and finished: the earlier error was not terminal.
            emitTurnCompleted(thread.id, turnId, [
              { completed: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" } }
            ]);
          }
          // A terminal error notification is sent without turn/completed.
          break;
        }
        if (BEHAVIOR === "async-after-final") {
          emitTurnCompleted(thread.id, turnId, [
            { completed: { type: "agentMessage", id: "final", text: payload, phase: "final_answer" } },
            { completed: { type: "agentMessage", id: "async", text: "Async question", phase: "final_answer", delivery: "async" } }
          ]);
          break;
        }
        if (BEHAVIOR === "provider-error-after-progress") {
          send({ method: "item/completed", params: { threadId: thread.id, turnId, item: { type: "agentMessage", id: "progress", text: "Working on it", phase: "commentary" } } });
          send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "failed", { message: "unknown model gpt-6.2-astra" }) } });
          break;
        }
        if (BEHAVIOR === "file-change-no-changes") {
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({ method: "item/started", params: { threadId: thread.id, turnId, item: { type: "fileChange", id: "fc_" + turnId } } });
          emitTurnCompleted(thread.id, turnId, [
            { completed: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" } }
          ]);
          break;
        }
        if (BEHAVIOR === "turn-failed-silently") {
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({
            method: "item/completed",
            params: { threadId: thread.id, turnId, item: { type: "agentMessage", id: "msg_" + turnId, text: JSON.stringify({ error: "quota exhausted" }, null, 2), phase: "final_answer" } }
          });
          // FAKE_CODEX_EXIT_AFTER_FINAL_ANSWER: the server dies before any
          // terminal notification; FAKE_CODEX_TURN_DELAY_MS stands in for a slow
          // relay between the final answer and that notification.
          if (process.env.FAKE_CODEX_EXIT_AFTER_FINAL_ANSWER === "1") {
            setTimeout(() => process.exit(0), 50);
            break;
          }
          const failed = () => send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "failed") } });
          if (TURN_DELAY_MS > 0) {
            setTimeout(failed, TURN_DELAY_MS);
          } else {
            failed();
          }
          break;
        }

        if (
          BEHAVIOR === "with-subagent" ||
          BEHAVIOR === "with-late-subagent-message" ||
          BEHAVIOR === "with-subagent-no-main-turn-completed" ||
          BEHAVIOR === "subagent-error"
        ) {
          const subThread = earlySubThread ?? nextThread(state, thread.cwd, true);
          const subThreadRecord = ensureThread(state, subThread.id);
          subThreadRecord.name = "design-challenger";
          saveState(state);
          const subTurnId = nextTurnId(state);

          if (!earlySubThread) {
            send({ method: "thread/started", params: { thread: { ...buildThread(subThreadRecord), name: "design-challenger", agentNickname: "design-challenger" } } });
          }
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({
            method: "item/started",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "collabAgentToolCall",
                id: "collab_" + turnId,
                tool: "wait",
                status: "inProgress",
                senderThreadId: thread.id,
                receiverThreadIds: [subThread.id],
                prompt: "Challenge the implementation approach",
                model: null,
                reasoningEffort: null,
                agentsStates: {
                  [subThread.id]: { status: "inProgress", message: "Investigating design tradeoffs" }
                }
              }
            }
          });
          if (BEHAVIOR === "with-late-subagent-message") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
          }
          send({ method: "turn/started", params: { threadId: subThread.id, turn: buildTurn(subTurnId) } });
          send({
            method: "item/completed",
            params: {
              threadId: subThread.id,
              turnId: subTurnId,
              item: {
                type: "reasoning",
                id: "reasoning_" + subTurnId,
                summary: [{ text: "Questioned the retry strategy and the cache invalidation boundaries." }],
                content: []
              }
            }
          });
          send({
            method: "item/completed",
            params: {
              threadId: subThread.id,
              turnId: subTurnId,
              item: {
                type: "agentMessage",
                id: "msg_" + subTurnId,
                text: "The design assumes retries are harmless, but they can duplicate side effects without stronger idempotency guarantees.",
                phase: "analysis"
              }
            }
          });
          if (BEHAVIOR === "subagent-error") {
            send({
              method: "error",
              params: { threadId: subThread.id, turnId: subTurnId, willRetry: false, error: { message: "subagent at capacity" } }
            });
          } else {
            send({ method: "turn/completed", params: { threadId: subThread.id, turn: buildTurn(subTurnId, "completed") } });
          }
          send({
            method: "item/completed",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "collabAgentToolCall",
                id: "collab_" + turnId,
                tool: "wait",
                status: "completed",
                senderThreadId: thread.id,
                receiverThreadIds: [subThread.id],
                prompt: "Challenge the implementation approach",
                model: null,
                reasoningEffort: null,
                agentsStates: {
                  [subThread.id]: { status: "completed", message: "Finished" }
                }
              }
            }
          });
          if (BEHAVIOR !== "with-late-subagent-message") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
          }
          if (BEHAVIOR !== "with-subagent-no-main-turn-completed") {
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }
          break;
        }

        const items = [
          ...(BEHAVIOR === "with-reasoning"
            ? [
                {
                  completed: {
                    type: "reasoning",
                    id: "reasoning_" + turnId,
                    summary: [{ text: "Inspected the prompt, gathered evidence, and checked the highest-risk paths first." }],
                    content: []
                  }
              }
            ]
            : []),
          {
            completed: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
          }
        ];

	        // Any held-open turn is interruptible: an unregistered timer would fire
	        // after a turn/interrupt and complete a turn the client already cancelled.
	        const heldTurnDelayMs = BEHAVIOR === "interruptible-slow-task" ? 5000 : TURN_DELAY_MS;
	        if (BEHAVIOR === "slow-task") {
	          emitTurnCompletedLater(thread.id, turnId, items, 400);
	        } else if (heldTurnDelayMs > 0) {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          const timer = setTimeout(() => {
	            if (!interruptibleTurns.has(turnId)) {
	              return;
	            }
	            interruptibleTurns.delete(turnId);
	            for (const entry of items) {
	              if (entry && entry.completed) {
	                send({ method: "item/completed", params: { threadId: thread.id, turnId, item: entry.completed } });
	              }
	            }
	            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
	          }, heldTurnDelayMs);
	          interruptibleTurns.set(turnId, { threadId: thread.id, timer });
	        } else {
	          emitTurnCompleted(thread.id, turnId, items);
	        }
	        break;
	      }

	      case "turn/interrupt": {
	        state.lastInterrupt = {
	          threadId: message.params.threadId,
	          turnId: message.params.turnId
	        };
	        saveState(state);
	        if (EXIT_AFTER_INTERRUPT) {
	          send({ id: message.id, result: {} });
	          setTimeout(() => process.exit(0), 10);
	          break;
	        }
	        if (BEHAVIOR === "complete-on-interrupt") {
          const pending = interruptibleTurns.get(message.params.turnId);
          if (pending) {
            clearTimeout(pending.timer);
            interruptibleTurns.delete(message.params.turnId);
            emitTurnCompleted(pending.threadId, message.params.turnId, []);
          }
          send({ id: message.id, result: {} });
          break;
        }
        interruptsSeen += 1;
	        const pending = IGNORE_INTERRUPT || interruptsSeen <= IGNORE_FIRST_INTERRUPTS ? null : interruptibleTurns.get(message.params.turnId);
	        if (pending) {
	          clearTimeout(pending.timer);
	          interruptibleTurns.delete(message.params.turnId);
	          send({
	            method: "turn/completed",
	            params: {
	              threadId: pending.threadId,
	              turn: buildTurn(message.params.turnId, "interrupted")
	            }
	          });
	        }
	        send({ id: message.id, result: {} });
	        break;
	      }

	      default:
	        send({ id: message.id, error: { code: -32601, message: "Unsupported method: " + message.method } });
        break;
    }
  } catch (error) {
    send({ id: message.id, error: { code: -32000, message: error.message } });
  }
});
`;
  writeExecutable(scriptPath, source);

  // On Windows, npm global binaries are invoked via .cmd wrappers; the companion
  // resolves codex.cmd with where.exe and launches it through cmd.exe.
  if (process.platform === "win32") {
    const cmdWrapper = `@echo off\r\nnode "%~dp0codex.cjs" %*\r\n`;
    fs.writeFileSync(path.join(binDir, "codex.cmd"), cmdWrapper, { encoding: "utf8" });
  }
}

export function buildEnv(binDir, overrides = {}) {
  const sep = process.platform === "win32" ? ";" : ":";
  return {
    ...process.env,
    PATH: `${binDir}${sep}${process.env.PATH}`,
    // Keep test brokers short-lived so a run that leaves one behind (crash,
    // interrupted test, etc.) doesn't linger as an orphaned process for the
    // default 30-minute idle timeout. See PR #457.
    CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS: "5000",
    ...overrides
  };
}
