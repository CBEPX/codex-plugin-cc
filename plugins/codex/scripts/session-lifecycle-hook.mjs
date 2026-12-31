#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { isPidAlive, terminateProcessTree, terminateRecordedProcess, workerCommandLine } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  clearBrokerSessionIfEndpoint,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import { loadStateForUpdate, resolveJobPid, resolveStateFile, saveState, STATE_LOCK_TIMEOUT_CODE, withStateLock } from "./lib/state.mjs";
import { brokerExclusion, brokerPresence } from "./lib/job-control.mjs";
import { reapDeadJobs, SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import { readHookInput } from "./lib/hook-input.mjs";
import { isActiveJobStatus } from "./lib/job-status.mjs";

// How long a `busy` broker is given to shed a client this hook has just reaped,
// and how often to ask. Bounded: a broker that is really in use stays busy for the
// whole window and keeps everything it owns.
const BROKER_BUSY_RETRY_MS = 3000;
const BROKER_BUSY_POLL_MS = 100;

// One absolute budget for the whole SessionEnd hook. Claude Code kills the hook at
// the timeout in hooks.json, and the steps below have bounds of their own (state
// lock 5 s, each broker handshake 5 s, the busy retries 3 s, the teardown probe
// ≤2 s): added up they can exceed any single bound, so each step is clamped to what
// is left of this budget and the hook reports what it decided instead of being
// killed mid-decision. KEEP hooks.json's SessionEnd timeout ABOVE this — the pair is
// asserted by `tests/commands.test.mjs` and documented in the README. The env
// override can only shorten this ceiling, never raise it, so the pair holds
// whatever the environment says.
const SESSION_END_BUDGET_MS = 12000;
const SESSION_END_BUDGET_ENV = "CODEX_COMPANION_SESSION_END_BUDGET_MS";
const STATE_LOCK_STEP_MS = 5000;
const BROKER_HANDSHAKE_STEP_MS = 5000;
// Below this there is no point starting another bounded step.
const MIN_STEP_MS = 100;
// Upper bound on one process-identity probe (`ps` on darwin).
const IDENTITY_PROBE_MS = 2000;

// Kill budget per job: a Windows kill is one PowerShell run (pin, verify, kill
// the tree, wait) and needs more than a posix signal plus probe.
export function killStepMs(platform = process.platform) {
  return platform === "win32" ? 4000 : IDENTITY_PROBE_MS;
}

// The override may only ever SHORTEN the budget. `hooks.json`'s timeout is a fixed
// number that cannot be raised from the environment, so an override above the
// ceiling would put the deadline past the point where Claude Code kills the hook —
// the very failure the budget exists to prevent.
function resolveSessionEndBudgetMs(env = process.env) {
  const configured = Number(env[SESSION_END_BUDGET_ENV]);
  if (!Number.isFinite(configured) || configured <= 0) {
    return SESSION_END_BUDGET_MS;
  }
  if (configured > SESSION_END_BUDGET_MS) {
    process.stderr.write(
      `[codex] SessionEnd budget override ${configured} ignored: above the ${SESSION_END_BUDGET_MS} ms ceiling.\n`
    );
    return SESSION_END_BUDGET_MS;
  }
  return configured;
}
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || value == null || value === "") {
    return;
  }

  const line = `export ${name}=${shellEscape(value)}`;

  let lines = [];

  try {
    lines = fs
      .readFileSync(process.env.CLAUDE_ENV_FILE, "utf8")
      .split("\n")
      .filter(Boolean)
      .filter((l) => !l.startsWith(`export ${name}=`));
  } catch {
    // File doesn't exist yet.
  }

  lines.push(line);

  fs.writeFileSync(
    process.env.CLAUDE_ENV_FILE,
    lines.join("\n") + "\n",
    "utf8"
  );
}

export function cleanupSessionJobs(cwd, sessionId, lockWaitMs, remainingMs, deps = {}) {
  const { platform = process.platform, terminateRecordedProcessImpl = terminateRecordedProcess, isPidAliveImpl = isPidAlive } = deps;
  // Read under the lock below: a broker cannot start between this read and the kills.
  const loadBroker = deps.loadBroker ?? (() => deps.broker ?? null);
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  // One locked read-modify-write: the jobs this decides to stop and the list it
  // writes back have to come from the same snapshot, or another session's job —
  // created between the read and the write — is dropped from the index and its
  // files are pruned with it.
  withStateLock(workspaceRoot, () => {
    const state = loadStateForUpdate(workspaceRoot);
    const sessionJobs = state.jobs.filter((job) => job.sessionId === sessionId);
    if (sessionJobs.length === 0) {
      return;
    }
    const broker = loadBroker();
    const exclude = brokerExclusion(broker);

    // A record is only dropped once its worker is stopped or provably gone; one
    // this hook refused to signal, failed to signal or never reached stays, so
    // the worker is not orphaned and `activeWorkspaceJobs` still sees it.
    const kept = new Set();
    for (const job of sessionJobs) {
      // Background jobs are explicitly dispatched to outlive the session that
      // started them. Leave them running and leave their state entry intact so
      // any session in the workspace can still poll for status/results.
      if (job.background) {
        continue;
      }
      const stillRunning = isActiveJobStatus(job.status);
      if (!stillRunning) {
        continue;
      }
      // Only a pid still provably this job's process is signalled (#743). posix
      // proves it with up to two probes; win32 pins, verifies and kills the tree
      // in one PowerShell run, so its step is longer (killStepMs).
      const probeMs = Math.floor(Math.min(killStepMs(platform), remainingMs() / 2));
      let reason = "budget-exhausted";
      let outcome = null;
      if (probeMs >= MIN_STEP_MS) {
        let pid;
        // Presumed refused until a pid proves there is nothing to kill.
        let refused = platform === "win32" && Boolean(broker) && exclude === null;
        try {
          const recorded = resolveJobPid(workspaceRoot, job);
          pid = recorded.pid;
          // The shared broker can be this worker's child on Windows: never in its
          // tree — and only a broker with a verified identity can be excluded.
          // Only a pid there is to kill can be refused; a pid-less job is `no-pid` as ever.
          refused = refused && Boolean(pid);
          outcome = refused
            ? { attempted: false, delivered: false, reason: "identity-unavailable" }
            : terminateRecordedProcessImpl(pid, {
                identity: recorded.identity,
                commandLineMatch: workerCommandLine(job.id),
                timeoutMs: probeMs,
                exclude: exclude ?? []
              });
          reason =
            outcome.reason === "no-pid" || (outcome.attempted && outcome.delivered)
              ? null
              : outcome.attempted
                ? platform === "win32"
                  ? outcome.reason
                  : "not-delivered"
                : outcome.reason;
        } catch {
          reason = "kill-failed";
        }
        // A dead root settles it on posix. On win32 an outcome that says nothing
        // about the tree keeps the record whatever the root did — a refusal
        // (broker not excludable, identity-unavailable), a kill that threw
        // (kill-failed), survivors, an unverified kill — the broker teardown's
        // rule; the next SessionEnd judges it again (no survivor records — spec
        // §1). identity-mismatch and process-missing without survivors are
        // settled once the root is dead.
        const unresolved = platform === "win32" && (refused || ["identity-unavailable", "kill-failed"].includes(reason) || (outcome?.survivors?.length ?? 0) > 0 || outcome?.unverified === true);
        if (reason && isPidAliveImpl(pid) === false && !unresolved) {
          reason = null;
        }
        if (unresolved) {
          reason = reason ?? "kill-failed";
          process.stderr.write(
            refused
              ? `[codex] SessionEnd left ${job.id} tree: refused (broker record unreadable or without identity)\n`
              : `[codex] SessionEnd left ${job.id} tree survivors: ${(outcome?.survivors ?? []).map((s) => `${s.pid}:${s.identity ?? "unknown"}`).join(" ") || (outcome?.attempted ? "unverified" : "unknown")}\n`
          );
        }
      }
      if (reason) {
        kept.add(job.id);
        process.stderr.write(`[codex] SessionEnd left ${job.id} running: ${reason}\n`);
      }
    }

    saveState(workspaceRoot, {
      ...state,
      jobs: state.jobs.filter((job) => job.sessionId !== sessionId || job.background || job.archiveThreadId || kept.has(job.id))
    }, state.jobs);
  }, { waitMs: lockWaitMs });
}

// Read AFTER cleanupSessionJobs: the state it saved is the one that decides.
// Every kind of job counts, from every session — a foreground job of another
// Claude session survives this session's cleanup and is talking to the same
// shared broker, so tearing the broker down here would break its live turn.
function activeWorkspaceJobs(cwd, lockWaitMs, remainingMs) {
  if (!cwd) {
    return [];
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  // An unreadable index is not an idle workspace: the error keeps the broker running.
  const state = loadStateForUpdate(workspaceRoot);
  // Reap first: a worker killed outright (SIGKILL, OOM) leaves `running` behind,
  // and trusting that record would keep this broker — and every later session's —
  // alive forever, with the dead job's private payload still on disk.
  return reapDeadJobs(workspaceRoot, state.jobs, { lockWaitMs, remainingMs })
    .filter((job) => isActiveJobStatus(job.status))
    .map((job) => `${job.id}:${job.status}`);
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
  appendEnvVar(PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]);
}

async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  const budgetEndsAt = Date.now() + resolveSessionEndBudgetMs();
  const remainingMs = () => budgetEndsAt - Date.now();
  const stepBudget = (bound) => Math.min(bound, Math.max(0, remainingMs()));
  // Only a loaded record can be excluded from a worker kill; the env fallback
  // below is a placeholder without a pid.
  const recordedBroker = loadBrokerSession(cwd);
  const brokerSession =
    recordedBroker ??
    (process.env[BROKER_ENDPOINT_ENV]
      ? {
          endpoint: process.env[BROKER_ENDPOINT_ENV],
          pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null
        }
      : null);
  const brokerEndpoint = brokerSession?.endpoint ?? null;
  const pidFile = brokerSession?.pidFile ?? null;
  const logFile = brokerSession?.logFile ?? null;
  const sessionDir = brokerSession?.sessionDir ?? null;

  let activeJobs;
  try {
    cleanupSessionJobs(cwd, input.session_id || process.env[SESSION_ID_ENV], stepBudget(STATE_LOCK_STEP_MS), remainingMs, {
      loadBroker: () => (process.platform === "win32" ? brokerPresence(cwd, process.env) : null)
    });
    activeJobs = activeWorkspaceJobs(cwd, stepBudget(STATE_LOCK_STEP_MS), remainingMs);
  } catch (error) {
    // A lock this hook could not take says nothing about the broker, and a
    // SessionEnd that dies here would take its decision with it: report and leave
    // everything alone. Only that one typed failure — matching the message would
    // also swallow an integrity error naming the same lock, or a filesystem error
    // whose path contains the phrase. Anything else is a real fault and still fails
    // the hook.
    if (error?.code !== STATE_LOCK_TIMEOUT_CODE) {
      throw error;
    }
    process.stderr.write(
      `[codex] SessionEnd could not take the state lock (budgetExhausted=true lock=${String(error?.message ?? error)}); leaving the broker running.\n`
    );
    return;
  }

  // Every job in this workspace — background worker or another session's
  // foreground run — reaches Codex through the same broker. If any of them is
  // still active, leave the broker running; a later SessionEnd (or the broker
  // itself) tears it down once nothing depends on it anymore.
  //
  // What keeps this bounded is the broker's own idle self-terminate (#457):
  // once the last client disconnects it exits and clears its own record. With
  // `CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS=0` that safety net is off, and a
  // broker kept alive here for an active job never exits on its own.
  if (activeJobs.length > 0) {
    process.stderr.write(
      `[codex] Workspace jobs still active (${activeJobs.join(", ")} budgetExhausted=${remainingMs() < MIN_STEP_MS}); leaving the broker running.\n`
    );
    return;
  }

  // The check above is a snapshot; the broker itself has the live answer. If a
  // job started in that gap the broker refuses, and refusing means every teardown
  // step below would be wrong: the endpoint, pid file and record all still belong
  // to a broker somebody is talking to. Leave it to the next SessionEnd or to its
  // own idle timeout.
  // Only a broker that answered "not busy" (or is provably gone) may be torn
  // down. An unanswered or unreadable handshake is not evidence of an idle
  // broker, and every step below assumes there is nothing left to talk to.
  let busyRetries = 0;
  if (brokerEndpoint) {
    if (remainingMs() < MIN_STEP_MS) {
      process.stderr.write(`[codex] SessionEnd budget spent before the broker handshake (budgetExhausted=true); leaving the broker running.\n`);
      return;
    }
    let shutdown = await sendBrokerShutdown(brokerEndpoint, { timeoutMs: stepBudget(BROKER_HANDSHAKE_STEP_MS) });
    // A `busy` answer straight after this hook reaped the workspace's jobs is
    // usually a phantom: the broker counts every connected socket, and a worker
    // that was just killed still has one until its close event is processed. That
    // clears in milliseconds, so ask again for a moment before believing it. A
    // broker that is genuinely serving someone stays busy for the whole window and
    // is left alone, exactly as before.
    const retriesEndAt = Date.now() + BROKER_BUSY_RETRY_MS;
    while (shutdown.busy === true && Date.now() < retriesEndAt && remainingMs() >= MIN_STEP_MS) {
      await new Promise((resolve) => setTimeout(resolve, stepBudget(BROKER_BUSY_POLL_MS)));
      shutdown = await sendBrokerShutdown(brokerEndpoint, { timeoutMs: stepBudget(BROKER_HANDSHAKE_STEP_MS) });
      busyRetries += 1;
    }
    if (shutdown.busy !== false) {
      process.stderr.write(
        shutdown.busy === true
          ? `[codex] Shared broker is still serving another session (busyRetries=${busyRetries} budgetExhausted=${remainingMs() < MIN_STEP_MS}); leaving it running.\n`
          : `[codex] Shared broker did not confirm it is idle (busyRetries=${busyRetries} budgetExhausted=${remainingMs() < MIN_STEP_MS}); leaving it running.\n`
      );
      return;
    }
  }

  // Nothing below is worth starting on a spent budget: a teardown interrupted by
  // the host mid-way is worse than one that has not begun.
  if (remainingMs() < MIN_STEP_MS) {
    process.stderr.write(
      `[codex] SessionEnd budget spent before teardown (busyRetries=${busyRetries} budgetExhausted=true); leaving the broker running.\n`
    );
    return;
  }

  // Re-read now, not the snapshot from the top: a starting record may have gained
  // its pid and identity meanwhile. Only a record for the endpoint that answered
  // the handshake counts (another endpoint is a replacement broker); a record the
  // broker already cleared falls back to the snapshot (the kill is verified). A
  // record in the starting state is a start in progress and is kept.
  const current = recordedBroker ? loadBrokerSession(cwd) : null;
  const record = current?.endpoint === brokerEndpoint ? current : recordedBroker;
  const pid = record?.pid ?? null;
  const pidIdentity = record?.pidIdentity ?? null;
  const teardown = teardownBrokerSession({
    endpoint: brokerEndpoint,
    pidFile,
    logFile,
    sessionDir,
    pid,
    pidIdentity,
    state: record?.state,
    killProcess: terminateProcessTree,
    // posix halved: a broker gone from its group is re-proved with a second
    // probe. win32: one PowerShell run does verify and kill, hence the kill step.
    timeoutMs: process.platform === "win32" ? stepBudget(killStepMs()) : Math.floor(stepBudget(IDENTITY_PROBE_MS) / 2),
    // An unknown outcome keeps the broker's records for the next SessionEnd.
    keepOnUnknown: true
  });
  // Every branch of this hook says what it decided: when a broker outlives a
  // SessionEnd the only question worth asking is which of these four paths ran.
  process.stderr.write(
    `[codex] Broker teardown: endpoint=${brokerEndpoint ?? "none"} pid=${pid ?? "none"} signalled=${teardown.signalled} reason=${teardown.reason} kept=${teardown.kept} busyRetries=${busyRetries} budgetExhausted=false\n`
  );

  // A replacement broker can have started — and recorded itself — while this one
  // was shutting down. Clearing unconditionally would delete the live broker's
  // ownership record, which is exactly what the broker's own endpoint-guarded
  // `clearOwnSessionRecord` avoids on its side. A kept record is kept here too.
  // An unreadable record (recordedBroker null) is left for whoever can read it.
  if (recordedBroker && !teardown.kept) {
    try {
      clearBrokerSessionIfEndpoint(cwd, brokerEndpoint, { waitMs: stepBudget(STATE_LOCK_STEP_MS) });
    } catch (error) {
      if (error?.code !== STATE_LOCK_TIMEOUT_CODE) {
        throw error;
      }
      process.stderr.write(`[codex] Broker record not cleared: ${error.message}\n`);
    }
  }
}

async function main() {
  // SessionEnd 1 s: SESSION_END_BUDGET_MS starts after this read, and hooks.json's
  // 15 s SessionEnd timeout has to cover both (asserted in tests/commands.test.mjs).
  // SessionStart has a 60 s host timeout and nothing after the read, so 5 s.
  const { input, error } = await readHookInput({ timeoutMs: process.argv[2] === "SessionEnd" ? 1000 : 5000 });
  if (error) {
    // No payload means no session id to clean up for; guessing one could stop
    // another session's jobs.
    process.stderr.write(`[codex] ${process.argv[2] ?? "session"} hook skipped: ${error.code}: ${error.message}\n`);
    return;
  }
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

// Node resolves import.meta.url through symlinks but argv[1] is as invoked, so
// compare real paths or a symlinked plugin directory would run no hook at all.
function isDirectRun() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
