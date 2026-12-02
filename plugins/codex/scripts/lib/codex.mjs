/**
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").ReviewTarget} ReviewTarget
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadResumeParams} ThreadResumeParams
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {NonNullable<ThreadStartParams["config"]>} ThreadConfig
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {((update: string | { message: string, phase: string | null, threadId?: string | null, turnId?: string | null, transport?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 * @typedef {{
 *   threadId: string,
 *   rootThreadId: string,
 *   threadIds: Set<string>,
 *   sawSubagents: boolean,
 *   timingOut: boolean,
 *   threadTurnIds: Map<string, string>,
 *   threadLabels: Map<string, string>,
 *   turnId: string | null,
 *   started: boolean,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   rejectCompletion: (error: unknown) => void,
 *   finalTurn: Turn | null,
 *   completed: boolean,
 *   finalAnswerSeen: boolean,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Set<string>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   lastAgentMessage: string,
 *   reviewText: string,
 *   reasoningSummary: string[],
 *   error: unknown,
 *   messages: Array<{ lifecycle: string, phase: string | null, text: string }>,
 *   fileChanges: ThreadItem[],
 *   commandExecutions: ThreadItem[],
 *   onProgress: ProgressReporter | null,
 *   turnCompletionConfirmed: boolean,
 *   transport: string | null
 * }} TurnCaptureState
 */
import { reserveResumedThread, restoreOwnedThread } from "./thread-archive.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, CodexAppServerClient } from "./app-server.mjs";
import { loadBrokerSession } from "./broker-lifecycle.mjs";
import { binaryAvailable } from "./process.mjs";
import { isActiveJobStatus } from "./job-status.mjs";
import { looksLikeVerificationCommand, shorten } from "./render.mjs";
import { listJobs, withStateLock } from "./state.mjs";
import { reapDeadJobs } from "./tracked-jobs.mjs";

const SERVICE_NAME = "claude_code_codex_plugin";
const TASK_THREAD_PREFIX = "Codex Companion Task";
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";
const EXTERNAL_AGENT_IMPORT_COMPLETED = "externalAgentConfig/import/completed";
const EXTERNAL_AGENT_IMPORT_TIMEOUT_MS = 2 * 60 * 1000;

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/**
 * @param {unknown} value
 * @returns {any}
 */
function parseConfigValue(value) {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * Codex honours per-thread `config.toml` overrides on `thread/start`/`thread/resume`,
 * which is the only reliable way to pin a model or reasoning effort for a review
 * (`ReviewStartParams` carries neither) — see upstream #476/#651/#408.
 * @param {{ model?: string | null, effort?: string | null, config?: Record<string, unknown> | null, reviewModel?: string | null }} [options]
 * @returns {ThreadConfig | null}
 */
export function buildThreadConfig(options = {}) {
  const { model, effort, config, reviewModel } = options;
  /** @type {ThreadConfig} */
  const merged = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    merged[key] = parseConfigValue(value);
  }
  if (model) {
    merged.model = model;
  }
  if (reviewModel) {
    merged.review_model = reviewModel;
  }
  if (effort) {
    merged.model_reasoning_effort = effort;
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

/** @returns {ThreadStartParams} */
function buildThreadParams(cwd, options = {}) {
  return {
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    config: buildThreadConfig(options),
    serviceName: SERVICE_NAME,
    ephemeral: options.ephemeral ?? true
  };
}

/**
 * Resume deliberately forwards only the explicit `--config` overrides: a
 * `config.model_reasoning_effort` — or a top-level `model` — on resume counts as
 * a model override in app-server (`has_model_resume_override`) and would cancel
 * the thread's persisted model/provider. Model and effort for the resumed turn
 * ride on `turn/start` instead.
 * @returns {ThreadResumeParams}
 */
function buildResumeParams(threadId, cwd, options = {}) {
  return {
    threadId,
    cwd,
    approvalPolicy: options.approvalPolicy ?? "never",
    sandbox: options.sandbox ?? "read-only",
    config: buildThreadConfig({ config: options.config })
  };
}

/** @returns {UserInput[]} */
function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

function buildTaskThreadName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

// Review threads persist like task threads (#529) but never carry the task
// prefix, so findLatestTaskThread and `--resume-last` cannot pick one.
export function buildReviewThreadName(reviewName, label) {
  return `Codex Companion ${reviewName}: ${shorten(label, 56)}`;
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  if (message?.params?.turn?.id) {
    return message.params.turn.id;
  }
  return null;
}

function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const fileChange of fileChanges) {
    if (fileChange.status !== "completed") continue;
    for (const change of fileChange.changes ?? []) {
      if (change.path) {
        paths.add(change.path);
      }
      if (change.kind?.type === "update" && change.kind.move_path) {
        paths.add(change.kind.move_path);
      }
    }
  }
  return [...paths];
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function mergeReasoningSections(existingSections, nextSections) {
  const merged = [];
  for (const section of [...existingSections, ...nextSections]) {
    const normalized = normalizeReasoningText(section);
    if (!normalized || merged.includes(normalized)) {
      continue;
    }
    merged.push(normalized);
  }
  return merged;
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null | undefined} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }

  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.rootThreadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

// Any thread announced on this connection is taken as part of this turn's tree
// (`thread/started` is applied unconditionally). That holds because the broker is
// single-tenant: it serves one client's turn at a time and answers others `busy`.
function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  if (threadId !== state.threadId) {
    state.sawSubagents = true;
  }
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeStartedItem(state, item) {
  switch (item.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${item.review}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange": {
      const count = Array.isArray(item.changes) ? item.changes.length : 0;
      return { message: `Applying ${count} file change(s).`, phase: "editing" };
    }
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "webSearch":
      return { message: `Searching: ${shorten(item.query, 96)}`, phase: "investigating" };
    case "reasoning":
      return { message: "Thinking.", phase: null };
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      const statusLabel = item.status === "completed" ? "completed" : item.status;
      return {
        message: `Command ${statusLabel}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status}.`, phase: "editing" };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status}.`
          : `Collaboration tool ${item.tool} ${item.status}.`;
      return { message: summary, phase: "investigating" };
    }
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    threadId,
    rootThreadId: threadId,
    threadIds: new Set([threadId]),
    // Set once any non-main thread joins the turn: only then may completion be
    // inferred instead of waited for.
    sawSubagents: false,
    // The turn-timeout path owns the outcome once it starts (it may close the
    // transport itself), so the transport-exit finalizer stands down.
    timingOut: false,
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    started: false,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    turnCompletionConfirmed: false,
    completed: false,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    lastAgentMessage: "",
    reviewText: "",
    reasoningSummary: [],
    error: null,
    messages: [],
    fileChanges: [],
    commandExecutions: [],
    onProgress: options.onProgress ?? null,
    // "broker" | "direct": recorded with the turn so cancel knows who owns the runtime.
    transport: options.transport ?? null
  };
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

function completeTurn(state, turn = null, options = {}) {
  if (state.completed) {
    return;
  }

  clearCompletionTimer(state);
  state.completed = true;

  if (turn) {
    state.finalTurn = turn;
    state.error ??= turn.error ?? null;
    if (!state.turnId) {
      state.turnId = turn.id;
    }
  } else if (!state.finalTurn) {
    state.finalTurn = {
      id: state.turnId ?? "inferred-turn",
      status: "completed"
    };
  }

  if (options.inferred) {
    emitProgress(state.onProgress, "Turn completion inferred after the main thread finished and subagent work drained.", "finalizing");
  }

  state.resolveCompletion(state);
}

function scheduleInferredCompletion(state) {
  if (state.completed || state.timingOut || state.finalTurn || !state.finalAnswerSeen) {
    return;
  }
  // Inference exists for subagent flows whose main turn/completed never comes.
  // A plain turn always gets one; guessing 250 ms after the final answer would
  // turn a merely delayed `turn/completed` with status "failed" into "completed".
  if (!state.sawSubagents) {
    return;
  }

  if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
    return;
  }

  clearCompletionTimer(state);
  state.completionTimer = setTimeout(() => {
    state.completionTimer = null;
    if (state.completed || state.timingOut || state.finalTurn || !state.finalAnswerSeen) {
      return;
    }
    if (state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0) {
      return;
    }
    completeTurn(state, null, { inferred: true });
  }, 250);
  state.completionTimer.unref?.();
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  const messageTurnId = extractTurnId(message);
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

function recordItem(state, item, lifecycle, threadId = null) {
  if (item.type === "collabAgentToolCall") {
    if (!threadId || threadId === state.threadId) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (item.type === "agentMessage") {
    state.messages.push({
      lifecycle,
      phase: item.phase ?? null,
      text: item.text ?? ""
    });
    if (item.text) {
      const asynchronous = item.delivery === "async";
      if (!asynchronous && (!threadId || threadId === state.threadId)) {
        state.lastAgentMessage = item.text;
        if (lifecycle === "completed" && item.phase === "final_answer") {
          state.finalAnswerSeen = true;
          scheduleInferredCompletion(state);
        }
      }
      if (lifecycle === "completed") {
        const sourceLabel = labelForThread(state, threadId);
        emitLogEvent(state.onProgress, {
          message: sourceLabel ? `Subagent ${sourceLabel}: ${shorten(item.text, 96)}` : `Assistant message captured: ${shorten(item.text, 96)}`,
          stderrMessage: null,
          phase: !asynchronous && item.phase === "final_answer" ? "finalizing" : null,
          logTitle: sourceLabel ? `Subagent ${sourceLabel} message` : "Assistant message",
          logBody: item.text
        });
      }
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    if (lifecycle === "completed" && item.review) {
      emitLogEvent(state.onProgress, {
        message: "Review output captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Review output",
        logBody: item.review
      });
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const nextSections = extractReasoningSections(item.summary);
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, nextSections);
    if (nextSections.length > 0) {
      const sourceLabel = labelForThread(state, threadId);
      emitLogEvent(state.onProgress, {
        message: sourceLabel
          ? `Subagent ${sourceLabel} reasoning: ${shorten(nextSections[0], 96)}`
          : `Reasoning summary captured: ${shorten(nextSections[0], 96)}`,
        stderrMessage: null,
        logTitle: sourceLabel ? `Subagent ${sourceLabel} reasoning summary` : "Reasoning summary",
        logBody: nextSections.map((section) => `- ${section}`).join("\n")
      });
    }
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
    return;
  }

  if (item.type === "commandExecution" && lifecycle === "completed") {
    state.commandExecutions.push(item);
  }
}

function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, {
        threadName: message.params.threadName ?? null
      });
      break;
    case "turn/started":
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      // A turn/start response without an id (#781) leaves this the only place
      // the main turn is named; the timeout path needs it to interrupt.
      if ((message.params.threadId ?? null) === state.threadId && !state.turnId) {
        state.turnId = message.params.turn.id ?? null;
      }
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.add(message.params.threadId);
      }
      emitProgress(
        state.onProgress,
        `Turn started (${message.params.turn.id}).`,
        "starting",
        (message.params.threadId ?? null) === state.threadId
          ? {
              threadId: message.params.threadId ?? null,
              turnId: message.params.turn.id ?? null,
              transport: state.transport
            }
          : {}
      );
      break;
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId ?? null);
      {
        const update = describeStartedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null);
      {
        const update = describeCompletedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null);
      }
      break;
    case "error": {
      const error = message.params.error ?? { message: "Codex reported an error." };
      if (message.params.willRetry === true) {
        emitProgress(state.onProgress, `Codex error (retrying): ${error.message}`, null);
        break;
      }
      const errorThreadId = message.params.threadId ?? null;
      if (errorThreadId && errorThreadId !== state.threadId) {
        // A subagent's terminal error ends only that subagent's turn, like its turn/completed.
        // The protocol requires a threadId on `error`, and one without it never
        // passes `belongsToTurn`, so it does not reach this switch at all.
        const label = labelForThread(state, errorThreadId) ?? errorThreadId;
        emitProgress(state.onProgress, `Subagent ${label} error: ${error.message}`, null);
        state.activeSubagentTurns.delete(errorThreadId);
        scheduleInferredCompletion(state);
        break;
      }
      state.error ??= error;
      emitProgress(state.onProgress, `Codex error: ${error.message}`, "failed");
      // Terminal: no turn/completed follows a non-retried error (#698). completeTurn
      // is idempotent, so a late turn/completed is harmless.
      completeTurn(state, { id: state.turnId ?? "errored-turn", status: "failed", error });
      break;
    }
    case "turn/completed":
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.delete(message.params.threadId);
        scheduleInferredCompletion(state);
        break;
      }
      emitProgress(
        state.onProgress,
        `Turn ${message.params.turn.status === "completed" ? "completed" : message.params.turn.status}.`,
        "finalizing"
      );
      state.turnCompletionConfirmed = true;
      completeTurn(state, message.params.turn);
      break;
    default:
      break;
  }
}

export const TURN_TIMEOUT_ENV = "CODEX_TURN_TIMEOUT_MS";

// Client-side per-turn budget: `--turn-timeout-ms` > `CODEX_TURN_TIMEOUT_MS` >
// unbounded. `TurnStartParams` has no timeout field, so this never rides on the
// app-server RPC. Read at call time, not import time, so a value the companion
// sets after this module was loaded still takes effect.
export function resolveTurnTimeoutMs(value = null) {
  const fromOption = Number(value);
  if (Number.isFinite(fromOption) && fromOption > 0) {
    return fromOption;
  }
  const fromEnv = Number(process.env[TURN_TIMEOUT_ENV]);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 0;
}

// How long the interrupt may take before the turn is failed anyway: the app
// server is already misbehaving, so this must never become a second hang.
const TURN_INTERRUPT_GRACE_MS = 2000;

// How long the turn's own terminal notification (`turn/completed`, whatever
// status it carries) may take after the interrupt. Answering `turn/interrupt`
// proves nothing: only that notification proves the runtime stopped the turn.
export const TURN_INTERRUPT_ACK_MS = 10000;

// Resolves true once the turn reached a terminal notification (which is what
// runs `completeTurn`), false if the runtime stayed silent for the whole window
// or died without sending one.
function waitForTurnAcknowledgement(client, state, timeoutMs) {
  if (state.completed) {
    return Promise.resolve(true);
  }
  let timer = null;
  return Promise.race([
    state.completion.then(() => true),
    // A transport that is gone is an answer too: no notification can follow it,
    // so waiting out the rest of the window would only delay the terminal record.
    client.exitPromise.then(() => state.completed),
    new Promise((resolve) => {
      // Deliberately referenced: this timer is the only thing keeping the process
      // alive once a dead transport has released its handles, and the job still
      // has to be written terminal before we exit.
      timer = setTimeout(() => resolve(false), timeoutMs);
    })
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

// A timed-out turn is resolved as a normal failed turn — never thrown — so the
// caller still gets its partial output, the job record still gets a result, and
// the message reaches stdout instead of only stderr.
async function failTurnOnTimeout(client, state, timeoutMs, { startUnanswered = false } = {}) {
  if (state.completed) {
    return;
  }
  state.timingOut = true;
  clearCompletionTimer(state);
  const timeoutMessage = `turn timed out after ${timeoutMs} ms`;
  state.error = { message: timeoutMessage };
  emitProgress(state.onProgress, `Turn timed out after ${timeoutMs} ms; interrupting.`, "failed");

  if (state.turnId) {
    let graceTimer = null;
    try {
      await Promise.race([
        client.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId }),
        new Promise((resolve) => {
          graceTimer = setTimeout(resolve, TURN_INTERRUPT_GRACE_MS);
          graceTimer.unref?.();
        })
      ]);
    } catch {
      // The turn is being abandoned either way.
    } finally {
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
    }
  }

  // Wait for the turn to actually end. With no turnId — neither the turn/start
  // response nor a turn/started notification named the turn — there was nothing
  // to interrupt, so this window usually expires and the report says the turn
  // may still be running, which is the truth. `completeTurn` already ran if the notification arrived.
  if ((!startUnanswered || state.turnId) && await waitForTurnAcknowledgement(client, state, TURN_INTERRUPT_ACK_MS)) {
    return;
  }

  state.error = {
    message: `${timeoutMessage}; interrupt not acknowledged — the turn may still be running in the shared runtime, check status or cancel`
  };
  // A client that owns its app-server can still stop the turn: killing the
  // process takes the turn with it. A broker's app-server is shared, so closing
  // this connection would only hide a turn that keeps writing.
  if (client.transport !== "broker") {
    await client.close().catch(() => {});
  }

  completeTurn(state, { id: state.turnId ?? "timed-out-turn", status: "failed" });
}

async function captureTurn(client, threadId, startRequest, options = {}) {
  const state = createTurnCaptureState(threadId, { ...options, transport: client.transport });
  const previousHandler = client.notificationHandler;
  const timeoutMs = resolveTurnTimeoutMs(options.turnTimeoutMs);
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  let timeoutTimer = null;

  // Shared by the live handler and the buffered replay so they cannot drift:
  // thread metadata (a subagent's thread/started) must apply before its thread
  // id is known to belong to this turn.
  const routeNotification = (message) => {
    if (message.method === "thread/started" || message.method === "thread/name/updated") {
      applyTurnNotification(state, message);
    } else if (belongsToTurn(state, message)) {
      applyTurnNotification(state, message);
    } else {
      previousHandler?.(message);
    }
  };

  client.setNotificationHandler((message) => {
    if (!state.started) {
      state.bufferedNotifications.push(message);
      return;
    }
    routeNotification(message);
  });

  try {
    let response;
    try {
      response = await startRequest(timeoutMs);
    } catch (error) {
      if (!error.rpcTimedOut) throw error;
      state.started = true;
      state.timingOut = true;
      state.error = { message: `turn timed out after ${timeoutMs} ms` };
      for (const message of state.bufferedNotifications) routeNotification(message);
      state.bufferedNotifications.length = 0;
      if (!state.completed) await failTurnOnTimeout(client, state, timeoutMs, { startUnanswered: true });
      return await state.completion;
    }
    options.onResponse?.(response, state);
    state.turnId = response.turn?.id ?? null;
    if (state.turnId) {
      state.threadTurnIds.set(state.threadId, state.turnId);
    }
    state.started = true;
    for (const message of state.bufferedNotifications) {
      routeNotification(message);
    }
    state.bufferedNotifications.length = 0;

    // A transport that dies before the terminal notification ends the turn as
    // failed with whatever was captured; otherwise the completion never settles
    // (a foreground run would exit silently, a background job stay "running").
    void client.exitPromise.then(() => {
      if (state.completed || state.timingOut) {
        return;
      }
      const error = client.exitError ?? new Error("codex app-server connection closed before the turn completed.");
      state.error = error;
      emitProgress(state.onProgress, `Codex transport closed: ${error.message}`, "failed");
      completeTurn(state, { id: state.turnId ?? "transport-closed-turn", status: "failed", error });
    });

    if (response.turn?.status && response.turn.status !== "inProgress") {
      state.turnCompletionConfirmed = true;
      completeTurn(state, response.turn);
    } else if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        void failTurnOnTimeout(client, state, timeoutMs);
      }, Math.max(0, deadline - Date.now()));
      timeoutTimer.unref?.();
    }

    return await state.completion;
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    clearCompletionTimer(state);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

// The result carries what the client's close() observed (direct: the child's
// exit; broker: the socket released). Non-object results pass through.
function withCloseOutcome(result, closed) {
  return result && typeof result === "object" ? { ...result, appServerExited: closed?.exited === true } : result;
}

async function withAppServer(cwd, fn, clientOptions = {}, onProgress = undefined) {
  const connectionOptions = {
    ...clientOptions,
    startDirect: onProgress && ((initialize) => withStateLock(cwd, () => {
      // Serialize ownership publication and spawn with cancellation. The lock
      // ends while initialize is awaiting its response.
      emitProgress(onProgress, "Starting direct Codex app-server.", "starting", { transport: "direct" });
      return initialize();
    }))
  };
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, connectionOptions);
    const result = await fn(client);
    return withCloseOutcome(result, await client.close());
  } catch (error) {
    const brokerRequested = client?.transport === "broker" || Boolean(process.env[BROKER_ENDPOINT_ENV]);
    const shouldRetryDirect =
      (client?.transport === "broker" && !client.acceptedRequest && error?.rpcCode === BROKER_BUSY_RPC_CODE) ||
      (!client && brokerRequested && ["ENOENT", "ECONNREFUSED", "ETIMEDOUT"].includes(error?.code));

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) {
      throw error;
    }

    const directClient = await CodexAppServerClient.connect(cwd, { ...connectionOptions, disableBroker: true });
    let result;
    try {
      result = await fn(directClient);
    } catch (retryError) {
      await directClient.close();
      throw retryError;
    }
    return withCloseOutcome(result, await directClient.close());
  }
}

async function withDirectAppServer(cwd, fn) {
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function resolveCodexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

function sourceContentSha256(sourcePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
}

function matchesImportSource(candidate, sourcePath) {
  if (candidate === sourcePath) return true;
  if (typeof candidate !== "string") return false;
  try {
    return fs.realpathSync.native(candidate) === sourcePath;
  } catch {
    return false;
  }
}

function importRecordsForSource(sourcePath) {
  const ledgerPath = path.join(resolveCodexHome(), "external_agent_session_imports.json");
  if (!fs.existsSync(ledgerPath)) return [];
  const ledger = readJsonFile(ledgerPath);
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  return records.filter((record) =>
    matchesImportSource(record?.source_path, sourcePath) &&
    typeof record?.content_sha256 === "string" &&
    typeof record?.imported_thread_id === "string" && record.imported_thread_id
  );
}

function uniqueImportedThreadId(records) {
  const ids = new Set(records.map((record) => record.imported_thread_id));
  return ids.size === 1 ? [...ids][0] : null;
}

function resolveImportedThread(completed, sourcePath, sourceHash, previousRecords) {
  if (!Array.isArray(completed?.itemTypeResults)) {
    const records = importRecordsForSource(sourcePath);
    return {
      threadId: uniqueImportedThreadId(records.filter((record) => record.content_sha256 === sourceHash)),
      alreadyImported: false
    };
  }
  const sessionResult = completed.itemTypeResults.find((result) => result.itemType === "SESSIONS");
  const failures = sessionResult?.failures ?? [];
  const failure = failures.find((record) => record.source == null || matchesImportSource(record.source, sourcePath));
  if (failure) {
    throw new Error(`Codex failed to import the Claude session: ${failure.message}`);
  }
  const successes = sessionResult?.successes ?? [];
  const targets = new Set(successes.filter((record) => matchesImportSource(record.source, sourcePath))
    .map((record) => record.target).filter((target) => typeof target === "string" && target.trim()));
  if (targets.size === 1) return { threadId: [...targets][0], alreadyImported: false };
  if (sessionResult && successes.length === 0 && failures.length === 0) {
    const threadId = uniqueImportedThreadId(previousRecords);
    return { threadId, alreadyImported: Boolean(threadId) };
  }
  return { threadId: null, alreadyImported: false };
}

function externalAgentSessionMigration(sourcePath, cwd) {
  return {
    migrationItems: [
      {
        itemType: "SESSIONS",
        description: `Transfer Claude session ${path.basename(sourcePath)}`,
        cwd: null,
        details: {
          plugins: [],
          sessions: [{ path: sourcePath, cwd, title: null }],
          mcpServers: [],
          hooks: [],
          subagents: [],
          commands: []
        }
      }
    ]
  };
}

async function requestExternalAgentSessionImport(client, params) {
  const previousHandler = client.notificationHandler;
  const buffered = new Map();
  let resolveCompleted;
  let importId;
  let timeout;
  const completed = new Promise((resolve) => {
    resolveCompleted = resolve;
  });
  const ended = client.exitPromise.then(() => {
    throw client.exitError ?? new Error("Codex app-server closed before the Claude import completed.");
  });
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error("Timed out waiting for Codex to finish importing the Claude session."));
    }, EXTERNAL_AGENT_IMPORT_TIMEOUT_MS);
  });

  client.setNotificationHandler((message) => {
    if (message.method !== EXTERNAL_AGENT_IMPORT_COMPLETED) {
      previousHandler?.(message);
      return;
    }
    const key = message.params?.importId ?? null;
    if (key === importId) resolveCompleted(message.params);
    else if (importId === undefined) buffered.set(key, message.params);
  });

  try {
    const response = await Promise.race([
      client.request("externalAgentConfig/import", params), ended, deadline
    ]);
    importId = response?.importId ?? null;
    if (buffered.has(importId)) return buffered.get(importId);
    return await Promise.race([completed, ended, deadline]);
  } finally {
    clearTimeout(timeout);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function startThread(client, cwd, options = {}) {
  const response = await client.request("thread/start", buildThreadParams(cwd, options));
  const threadId = response.thread.id;
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId, name: options.threadName });
    } catch (err) {
      // Only suppress "unknown variant/method" errors from older CLI versions
      // that don't support thread/name/set. Rethrow auth, network, or server errors.
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

async function resumeThread(client, threadId, cwd, options = {}) {
  return client.request("thread/resume", buildResumeParams(threadId, cwd, options));
}

function buildResultStatus(turnState) {
  return !turnState.timingOut && turnState.finalTurn?.status === "completed" ? 0 : 1;
}

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function normalizeProviderId(value) {
  const providerId = typeof value === "string" ? value.trim() : "";
  return providerId || null;
}

function formatProviderLabel(providerId, providerConfig = null) {
  const configuredName = typeof providerConfig?.name === "string" ? providerConfig.name.trim() : "";
  if (configuredName) {
    return configuredName;
  }
  if (!providerId) {
    return "The active provider";
  }
  return BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId;
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    requiresOpenaiAuth: null,
    provider: null,
    ...fields
  };
}

function resolveProviderConfig(configResponse) {
  const config = configResponse?.config;
  if (!config || typeof config !== "object") {
    return {
      providerId: null,
      providerConfig: null
    };
  }

  const providerId = normalizeProviderId(config.model_provider);
  const providers =
    config.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers)
      ? config.model_providers
      : null;
  const providerConfig =
    providerId && providers?.[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : null;

  return {
    providerId,
    providerConfig
  };
}

function buildAppServerAuthStatus(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth =
    typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const { providerId, providerConfig } = resolveProviderConfig(configResponse);
  const providerLabel = formatProviderLabel(providerId, providerConfig);

  if (account?.type === "chatgpt") {
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    return buildAuthStatus({
      loggedIn: true,
      detail: email ? `ChatGPT login active for ${email}` : "ChatGPT login active",
      source: "app-server",
      authMethod: "chatgpt",
      verified: true,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (account?.type === "apiKey") {
    return buildAuthStatus({
      loggedIn: true,
      detail: "API key configured (unverified)",
      source: "app-server",
      authMethod: "apiKey",
      verified: false,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (requiresOpenaiAuth === false) {
    return buildAuthStatus({
      loggedIn: true,
      detail: `${providerLabel} is configured and does not require OpenAI authentication`,
      source: "app-server",
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  return buildAuthStatus({
    loggedIn: false,
    detail: `${providerLabel} requires OpenAI authentication`,
    source: "app-server",
    requiresOpenaiAuth,
    provider: providerId
  });
}

function withProbeDeadline(probe) {
  let timer;
  return Promise.race([
    probe(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Codex configuration probe timed out.")), 5000);
    })
  ]).finally(() => clearTimeout(timer));
}

async function withConfigClient(cwd, probe, { reuseBroker = false } = {}) {
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: !reuseBroker, reuseExistingBroker: reuseBroker, initializeTimeoutMs: 5000 });
  try {
    return await probe(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function readEffectiveCodexConfig(client, cwd) {
  return client.request("config/read", { includeLayers: false, cwd });
}

export async function getPreferredCodexModel(cwd, config) {
  const overrides = buildThreadConfig({ config });
  if (typeof overrides?.model === "string") return overrides.model;
  if (!cwd) return null;
  try {
    const response = await withConfigClient(cwd, (client) => withProbeDeadline(() => readEffectiveCodexConfig(client, cwd)));
    const configured = response.config;
    const provider = configured?.model_provider ?? "openai";
    if (overrides?.model_provider != null && overrides.model_provider !== provider) return null;
    return configured?.model ?? null;
  } catch {
    return null;
  }
}

async function listSetupModels(client) {
  const models = [];
  const cursors = new Set();
  let cursor = null;
  do {
    const page = await client.request("model/list", { cursor, limit: 100 });
    models.push(...page.data);
    cursor = page.nextCursor;
    if (cursors.has(cursor)) throw new Error("Repeated Codex model catalog cursor.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return models;
}

export function getCodexAvailability(cwd) {
  const versionStatus = binaryAvailable("codex", ["--version"], { cwd });
  if (!versionStatus.available) {
    return versionStatus;
  }

  const appServerStatus = binaryAvailable("codex", ["app-server", "--help"], { cwd });
  if (!appServerStatus.available) {
    return {
      available: false,
      detail: `${versionStatus.detail}; advanced runtime unavailable: ${appServerStatus.detail}`
    };
  }

  return {
    available: true,
    detail: `${versionStatus.detail}; advanced runtime available`
  };
}

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const endpoint = env?.[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null;
  if (endpoint) {
    return {
      mode: "shared",
      label: "shared session",
      detail: "This Claude session is configured to reuse one shared Codex runtime.",
      endpoint
    };
  }

  return {
    mode: "direct",
    label: "direct startup",
    detail: "No shared Codex runtime is active yet. The first review or task command will start one on demand.",
    endpoint: null
  };
}

export async function getCodexSetupInfo(cwd, availability) {
  const unknown = { provider: null, model: null, models: null };
  if (!availability.available) {
    return {
      ...unknown,
      auth: buildAuthStatus({ available: false, detail: availability.detail, source: "availability" })
    };
  }
  try {
    return await withConfigClient(cwd, async (client) => {
      const response = await withProbeDeadline(() => readEffectiveCodexConfig(client, cwd));
      const [account] = await Promise.allSettled([
        withProbeDeadline(() => client.request("account/read", { refreshToken: false }))
      ]);
      const provider = normalizeProviderId(response.config?.model_provider) ?? "openai";
      const model = response.config?.model ?? null;
      const auth = account.status === "fulfilled"
        ? buildAppServerAuthStatus(account.value, response)
        : buildAuthStatus({ detail: String(account.reason?.message ?? account.reason), source: "app-server" });
      // A custom provider may get Codex's bundled catalog. Its provenance is not in the RPC response.
      const models = provider === "openai" && auth.loggedIn
        ? await withProbeDeadline(() => listSetupModels(client)).catch(() => null)
        : null;
      return { provider, model, models, auth };
    }, { reuseBroker: true });
  } catch (error) {
    return {
      ...unknown,
      auth: buildAuthStatus({ detail: error instanceof Error ? error.message : String(error), source: "app-server" })
    };
  }
}

export async function interruptAppServerTurn(cwd, { threadId, turnId }) {
  if (!threadId || !turnId) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: "missing threadId or turnId"
    };
  }

  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: availability.detail
    };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { reuseExistingBroker: true });
    await client.request("turn/interrupt", { threadId, turnId });
    return {
      attempted: true,
      interrupted: true,
      transport: client.transport,
      detail: `Interrupted ${turnId} on ${threadId}.`
    };
  } catch (error) {
    return {
      attempted: true,
      interrupted: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function runAppServerReview(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Starting Codex review thread.", "starting", { transport: client.transport });
    const response = await startThread(client, cwd, {
      model: options.model,
      effort: options.effort,
      config: options.config,
      reviewModel: options.model,
      sandbox: "read-only",
      ephemeral: false,
      threadName: options.threadName
    });
    const sourceThreadId = response.thread.id;
    const resolved = {
      model: response.model,
      modelProvider: response.modelProvider,
      reasoningEffort: response.reasoningEffort,
      sandbox: response.sandbox
    };
    emitProgress(options.onProgress, `Thread ready (${sourceThreadId}).`, "starting", {
      threadId: sourceThreadId,
      resolved
    });
    const delivery = options.delivery ?? "inline";

    const turnState = await captureTurn(
      client,
      sourceThreadId,
      (timeoutMs) =>
        client.request("review/start", {
          threadId: sourceThreadId,
          delivery,
          target: options.target
        }, { timeoutMs }),
      {
        onProgress: options.onProgress,
        turnTimeoutMs: options.turnTimeoutMs,
        onResponse(response, state) {
          if (response.reviewThreadId) {
            state.threadIds.add(response.reviewThreadId);
            if (delivery === "detached") {
              state.threadId = response.reviewThreadId;
            }
          }
        }
      }
    );

    return {
      status: buildResultStatus(turnState),
      threadId: turnState.threadId,
      sourceThreadId,
      archiveThreadId: turnState.turnCompletionConfirmed ? sourceThreadId : null,
      turnId: turnState.turnId,
      turnCompletionConfirmed: turnState.turnCompletionConfirmed === true,
      resolved,
      reviewText: turnState.reviewText,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr)
    };
  }, {}, options.onProgress);
}

export async function importExternalAgentSession(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
  if (!options.sourcePath) {
    throw new Error("A Claude session source path is required.");
  }

  return withDirectAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Importing Claude session into Codex.", "transferring");
    const sourcePath = fs.realpathSync.native(options.sourcePath);
    const sourceHash = sourceContentSha256(sourcePath);
    const previousRecords = importRecordsForSource(sourcePath);
    let completed;
    try {
      completed = await requestExternalAgentSessionImport(client, externalAgentSessionMigration(sourcePath, cwd));
    } catch (error) {
      if (error?.rpcCode === -32601) {
        throw new Error(
          "This Codex version does not support Claude session transfer. Update Codex with `npm install -g @openai/codex@latest`, then retry.",
          { cause: error }
        );
      }
      throw error;
    }
    const { threadId, alreadyImported } = resolveImportedThread(completed, sourcePath, sourceHash, previousRecords);
    if (!threadId) {
      const stderr = cleanCodexStderr(client.stderr);
      throw new Error(
        `Codex reported that the Claude import completed, but did not record an imported thread.${stderr ? `\n${stderr}` : " Check the Codex app-server logs for the underlying import error."}`
      );
    }
    emitProgress(options.onProgress, `Claude session ${alreadyImported ? "already imported" : "imported"} (${threadId}).`, "completed", { threadId });
    return {
      threadId,
      alreadyImported,
      stderr: cleanCodexStderr(client.stderr)
    };
  });
}

// Two concurrent turns on one thread interleave their history. The
// session-scoped resume-candidate lookup cannot see jobs from other Claude
// sessions, so the thread itself is checked here, where every resume passes.
// Reaped, not raw: a job whose worker is gone — or whose terminal record only
// reached its job file — is not holding the thread, and its stale index entry
// would block the resume forever.
function assertThreadIsFree(cwd, threadId, excludeJobId = null) {
  const busy = reapDeadJobs(cwd, listJobs(cwd)).find(
    (job) =>
      job.id !== excludeJobId &&
      job.threadId === threadId &&
      isActiveJobStatus(job.status)
  );
  if (busy) {
    throw new Error(`Thread ${threadId} is busy in job ${busy.id}; wait for it or run cancel ${busy.id} first.`);
  }
}

export async function runAppServerTurn(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  // A resume must run on its own app-server: a broker-backed server keeps the
  // thread loaded, so `thread/resume` becomes a hot rejoin and its config,
  // approvalPolicy and sandbox overrides are ignored.
  const disableBroker = Boolean(options.resumeThreadId) ||
    (options.sandbox === "workspace-write" && resolveTurnTimeoutMs(options.turnTimeoutMs) > 0);
  return withAppServer(cwd, async (client) => {
    let response;
    let ownedThread = Boolean(options.persistThread);

    if (options.resumeThreadId) {
      const owned = reserveResumedThread(cwd, options.resumeThreadId, options.excludeJobId, () =>
        assertThreadIsFree(cwd, options.resumeThreadId, options.excludeJobId)
      );
      ownedThread = Boolean(owned);
      await restoreOwnedThread(client, cwd, options.resumeThreadId, owned);
      emitProgress(options.onProgress, `Resuming thread ${options.resumeThreadId}.`, "starting", { transport: client.transport });
      response = await resumeThread(client, options.resumeThreadId, cwd, {
        config: options.config,
        approvalPolicy: options.approvalPolicy,
        sandbox: options.sandbox,
        ephemeral: false
      });
    } else {
      emitProgress(options.onProgress, "Starting Codex task thread.", "starting", options.persistThread ? { transport: client.transport } : {});
      response = await startThread(client, cwd, {
        model: options.model,
        effort: options.effort,
        config: options.config,
        approvalPolicy: options.approvalPolicy,
        sandbox: options.sandbox,
        ephemeral: options.persistThread ? false : true,
        threadName: options.persistThread ? options.threadName : options.threadName ?? null
      });
    }

    const threadId = response.thread.id;
    let resolved = {
      model: response.model,
      modelProvider: response.modelProvider,
      reasoningEffort: response.reasoningEffort,
      sandbox: response.sandbox
    };
    emitProgress(options.onProgress, `Thread ready (${threadId}).`, "starting", {
      threadId,
      resolved
    });

    // `promptRaw` marks a prompt the caller already normalised byte for byte
    // (`task --prompt-stdin`): trimming it here would eat indentation the user
    // typed on purpose.
    const prompt = (options.promptRaw ? options.prompt : options.prompt?.trim()) || options.defaultPrompt || "";
    if (!prompt) {
      throw new Error("A prompt is required for this Codex run.");
    }

    const turnState = await captureTurn(
      client,
      threadId,
      (timeoutMs) =>
        client.request("turn/start", {
          threadId,
          input: buildTurnInput(prompt),
          model: options.model ?? null,
          effort: options.effort ?? null,
          outputSchema: options.outputSchema ?? null
        }, { timeoutMs }),
      {
        onProgress: options.onProgress,
        turnTimeoutMs: options.turnTimeoutMs,
        onResponse() {
          if (!options.effort) {
            return;
          }
          resolved = { ...resolved, reasoningEffort: options.effort };
          options.onProgress?.({ message: "", resolved });
        }
      }
    );

    return {
      status: buildResultStatus(turnState),
      turnStatus: turnState.finalTurn?.status ?? null,
      threadId,
      archiveThreadId: ownedThread && turnState.turnCompletionConfirmed ? threadId : null,
      turnId: turnState.turnId,
      turnCompletionConfirmed: turnState.turnCompletionConfirmed === true,
      resolved,
      finalMessage: turnState.lastAgentMessage,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr),
      fileChanges: turnState.fileChanges,
      touchedFiles: collectTouchedFiles(turnState.fileChanges),
      commandExecutions: turnState.commandExecutions
    };
  }, { disableBroker }, options.onProgress);
}

export async function findLatestTaskThread(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    const response = await client.request("thread/list", {
      cwd,
      limit: 20,
      sortKey: "updated_at",
      sourceKinds: ["appServer"],
      searchTerm: TASK_THREAD_PREFIX
    });

    return (
      response.data.find((thread) => typeof thread.name === "string" && thread.name.startsWith(TASK_THREAD_PREFIX)) ??
      null
    );
  });
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt);
}

// Codex sometimes wraps its schema answer in a markdown fence or in prose (#583).
// Recovery, ported from cc-plugin-codex: the whole message, else the first
// fenced block when it holds an object or array, else the first depth-zero
// `{…}` that parses. A reply that only quotes an object is therefore read as
// that object (spec §Limits). The caller checks the review shape.

// Match only the opening line; find the closing marker without backtracking.
const FENCE_OPEN_PATTERN = /```(?:json)?[^\S\r\n]*\r?\n/;

function extractFirstFencedBlock(text) {
  const opening = FENCE_OPEN_PATTERN.exec(text);
  if (!opening) return null;
  const start = opening.index + opening[0].length;
  const end = text.indexOf("\n```", start);
  return end === -1 ? null : text.slice(start, end);
}

// Try complete depth-zero objects; do not recover inside broken containers.
// The scan knows JSON strings and `\` escapes, so braces inside strings do not count.
// ponytail: candidates nested inside a broken outer `{` (one that never closes or
// does not parse) are not recovered, a deviation from cc-plugin-codex that keeps
// the scan linear; add a bounded rescan if real replies need that recovery.
const INCOMPLETE_REVIEW = Symbol("incomplete review");

function* extractJsonObjects(text, reportIncomplete = false) {
  let start = -1;
  const arrayOpening = /\s*(?:[{"\[\]0-9-]|true\b|false\b|null\b)/y;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (depth === 0) {
      if (char === "[") {
        arrayOpening.lastIndex = index + 1;
        if (!arrayOpening.test(text)) continue;
      } else if (char !== "{") {
        continue;
      }
      start = index;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0 && (text[start] === "{" || reportIncomplete)) {
        const source = text.slice(start, index + 1);
        try {
          const value = JSON.parse(source);
          if (Array.isArray(value)) {
            if (value.some((item) => item && typeof item === "object")) yield INCOMPLETE_REVIEW;
          } else {
            yield value;
          }
        } catch {
          const looksStructured = /^\{\s*"/.test(source) || (source[0] === "[" && source.includes("{"));
          if (reportIncomplete && looksStructured) yield INCOMPLETE_REVIEW;
        }
      }
    }
  }
  if (reportIncomplete && depth > 0) yield INCOMPLETE_REVIEW;
}

// Parse Markdown blocks independently so unmatched braces in surrounding prose
// cannot hide a fenced verdict. Each block is visited once.
function* extractReviewCandidates(text) {
  const openingPattern = /^ {0,3}(`{3,})([^`\r\n]*)\r?$/gm;
  let offset = 0;
  let opening;
  while ((opening = openingPattern.exec(text)) !== null) {
    const fence = opening[1];
    const closingPattern = new RegExp(`^ {0,3}${fence}` + "`*[ \t]*\r?$", "gm");
    const start = openingPattern.lastIndex;
    closingPattern.lastIndex = start;
    const closing = closingPattern.exec(text);
    const language = opening[2].trim();
    const jsonFence = /^json(?:[c5])?(?:\s|$)/i.test(language);
    yield* extractJsonObjects(text.slice(offset, opening.index), true);
    if (!closing) {
      yield INCOMPLETE_REVIEW;
      return;
    }
    const body = text.slice(start, closing.index);
    const fenced = tryParseJson(body);
    if (fenced.ok) {
      yield fenced.value;
      if (Array.isArray(fenced.value) && fenced.value.some((item) => item && typeof item === "object")) {
        yield INCOMPLETE_REVIEW;
      }
    }
    else if (!fenced.ok && jsonFence) yield INCOMPLETE_REVIEW;
    else yield* extractJsonObjects(body, true);
    offset = closingPattern.lastIndex;
    openingPattern.lastIndex = offset;
  }
  yield* extractJsonObjects(text.slice(offset), true);
}

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error };
  }
}

export function parseStructuredOutput(rawOutput, fallback = {}, validate = null) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage ?? "Codex did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  const text = rawOutput.trim();
  const whole = tryParseJson(text);
  if (whole.ok) {
    return { parsed: whole.value, parseError: null, rawOutput, ...fallback };
  }
  if (validate) {
    let candidate = null;
    let shapeError = null;
    let incomplete = false;
    for (const value of extractReviewCandidates(text)) {
      if (value === INCOMPLETE_REVIEW) {
        incomplete = true;
        continue;
      }
      const error = validate(value);
      if (error) {
        shapeError ??= error;
        continue;
      }
      if (candidate !== null) {
        return { parsed: null, parseError: "Multiple valid review objects in the response.", rawOutput, ...fallback };
      }
      candidate = value;
    }
    if (candidate !== null && incomplete) {
      return { parsed: null, parseError: "Incomplete structured output alongside a valid review.", rawOutput, ...fallback };
    }
    return {
      parsed: candidate,
      parseError: candidate !== null ? null : shapeError ? `Invalid review shape: ${shapeError}` : whole.error.message,
      rawOutput,
      ...fallback
    };
  }
  const fenced = extractFirstFencedBlock(text);
  const fromFence = fenced === null ? null : tryParseJson(fenced);
  if (fromFence?.ok && fromFence.value !== null && typeof fromFence.value === "object") {
    return { parsed: fromFence.value, parseError: null, rawOutput, ...fallback };
  }
  const embedded = extractJsonObjects(text).next().value ?? null;
  if (embedded !== null) {
    return { parsed: embedded, parseError: null, rawOutput, ...fallback };
  }
  return { parsed: null, parseError: whole.error.message, rawOutput, ...fallback };
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, TASK_THREAD_PREFIX };
