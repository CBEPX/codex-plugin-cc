import process from "node:process";

import { maybePrintCommandHelp, outputCommandResult, parseCommandInput, resolveCommandCwd } from "../lib/cli.mjs";
import { interruptAppServerTurn, TURN_INTERRUPT_ACK_MS } from "../lib/codex.mjs";
import { isTerminalRecord } from "../lib/job-status.mjs";
import { isPidAlive, terminateOwnedPosixGroup, terminateRecordedProcess, workerCommandLine } from "../lib/process.mjs";
import { listJobs, nowIso, readStoredJob, resolveJobPid, upsertJob, withStateLock } from "../lib/state.mjs";
import {
  brokerExclusion,
  brokerPresence,
  cancelDecision,
  commitCancel,
  isWorkerProvedRecord,
  isWorkerTerminalRecord,
  resolveCancelableJob
} from "../lib/job-control.mjs";
import { appendLogLine } from "../lib/tracked-jobs.mjs";
import { emitCancelPending, renderCancelReport } from "../lib/render.mjs";

export async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });
  if (maybePrintCommandHelp(options)) {
    return;
  }

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  let threadId = existing.threadId ?? job.threadId ?? null;
  let turnId = existing.turnId ?? job.turnId ?? null;
  // A direct worker owns its app-server: a second client cannot reach it (it
  // would start a codex of its own), and the kill below takes it down.
  // Require agreement between the index and job file before trusting a direct
  // record. A torn or forged record takes the brokered path.
  const direct = existing.transport === "direct" && job.transport === "direct";

  if (!direct && !turnId && (!job.jobClass || job.jobClass === "review" || job.jobClass === "task")) {
    const refreshedTurn = withStateLock(workspaceRoot, () => {
      const current = readStoredJob(workspaceRoot, job.id);
      // The index can receive a progress patch before the per-job record does.
      const indexed = listJobs(workspaceRoot).find((entry) => entry.id === job.id);
      const { pid, identity } = resolveJobPid(workspaceRoot, indexed ?? job);
      if (current?.turnCompletionConfirmed !== false && isTerminalRecord(current)) {
        finishCancel({ workspaceRoot, job, existing, pid: null, identity: null, interrupt: { attempted: false, interrupted: false }, options });
        return null;
      }
      const currentDirect = current?.transport === "direct" && indexed?.transport === "direct";
      const latestTurnId = current?.turnId ?? indexed?.turnId;
      const latestThreadId = current?.threadId ?? indexed?.threadId;
      if (!currentDirect && latestTurnId && latestThreadId) {
        return { turnId: latestTurnId, threadId: latestThreadId };
      }
      // Older workers may dispatch before recording their transport.
      const startUnconfirmed = !currentDirect && [current, indexed].some((record) =>
        record?.status === "running" &&
        (job.jobClass === "review" || record.transport === "broker" || record.phase === "starting")
      );
      if (startUnconfirmed || current?.turnCompletionConfirmed === false) {
        emitCancelPending({ pending: true, reason: "turn-not-interrupted", interruptAttempted: false, status: current?.status ?? indexed?.status, survivors: [] }, pid, job.id, { json: options.json, appendLog: (line) => appendLogLine(job.logFile, line) });
        process.exitCode = 1;
        return null;
      }
      const currentJob = indexed ?? job;
      const ownedGroup = process.platform !== "win32" && currentDirect && currentJob.background === true;
      finishCancel({ workspaceRoot, job: currentJob, existing, pid, identity, interrupt: { attempted: false, interrupted: false }, ownedGroup, options });
      return null;
    });
    if (!refreshedTurn) return;
    ({ threadId, turnId } = refreshedTurn);
  }

  const interrupt = direct
    ? { attempted: false, interrupted: false, transport: "direct", detail: "direct transport: the kill stops the worker's own app-server" }
    : await interruptAppServerTurn(cwd, { threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  // Only a pid that is provably still this job's worker is signalled (#743).
  let { pid, identity } = resolveJobPid(workspaceRoot, job);
  // Brokered, or recorded before v1.4.2 (no `transport`): the turn runs in the
  // shared runtime, so a dead worker would not stop it. Only a terminal record
  // ends the wait; polled outside the state lock, which the worker's own
  // terminal write takes. A record that is already terminal ends it at once,
  // whether or not the interrupt was acknowledged (a zero window reads once).
  // Without a turn ID, check whether a worker can be starting a shared turn.
  let turnEnded = false;
  if (!direct && turnId) {
    const stored = await waitForTerminalRecord(workspaceRoot, job.id, interrupt.interrupted ? TURN_INTERRUPT_ACK_MS : 0);
    if (!stored || (job.jobClass === "review" && stored.turnCompletionConfirmed === false)) {
      emitCancelPending({ pending: true, reason: "turn-not-interrupted", interruptAttempted: interrupt.attempted, status: stored?.status, survivors: [] }, pid, job.id, { json: options.json, appendLog: (line) => appendLogLine(job.logFile, line) });
      process.exitCode = 1;
      return;
    }
    // Caused by this cancel only when our interrupt, acknowledged by the shared
    // broker (a stray direct app-server may acknowledge a turn it never ran),
    // met the worker's own record; a record found terminal without that, a
    // crash-guard or a reaper record is kept by commitCancel. Either way the
    // worker is done with the job: nothing is killed.
    turnEnded = interrupt.interrupted && interrupt.transport === "broker" && isWorkerTerminalRecord(stored);
    pid = null;
    identity = null;
  }
  // win32: the broker read, the kill and the record write share one state lock.
  // A broker saves its starting record under the same lock before it spawns, so
  // none can start between this read and the kill script's snapshot. The kill
  // is bounded like SessionEnd's win32 step, under the other takers' lock wait.
  const ownedGroup = process.platform !== "win32" && direct && job.background === true;
  if (process.platform === "win32" || ownedGroup) {
    withStateLock(workspaceRoot, () => finishCancel({ workspaceRoot, job, existing, interrupt, pid, identity, turnEnded, ownedGroup, options }));
  } else {
    finishCancel({ workspaceRoot, job, existing, interrupt, pid, identity, turnEnded, options });
  }
}

// Polls the job file until a terminal record appears, or `null` once the window closes.
async function waitForTerminalRecord(workspaceRoot, jobId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const stored = readStoredJob(workspaceRoot, jobId);
    if (isTerminalRecord(stored)) {
      return stored;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const WIN32_CANCEL_KILL_MS = 4000;

function stopDirectGroup(workspaceRoot, jobId, pid, identity) {
  const stored = readStoredJob(workspaceRoot, jobId);
  if (isTerminalRecord(stored)) {
    return { pending: false, causedByCancel: false };
  }
  const indexed = listJobs(workspaceRoot).find(({ id }) => id === jobId);
  if (stored?.transport !== "direct" || indexed?.transport !== "direct" || indexed.pid !== pid || indexed.pidIdentity !== identity) {
    return { pending: true, reason: "identity-unavailable", survivors: [] };
  }
  const previous = Array.isArray(indexed.directCancelMembers) ? indexed.directCancelMembers : null;
  const decision = terminateOwnedPosixGroup(pid, identity, previous, (members) => {
    upsertJob(workspaceRoot, { id: jobId, directCancelMembers: members });
  }, workerCommandLine(jobId));
  return { ...decision, causedByCancel: !decision.pending };
}

function stopWorker(workspaceRoot, jobId, pid, identity) {
  const win32 = process.platform === "win32";
  const broker = win32 ? brokerPresence(workspaceRoot) : null;
  const exclude = brokerExclusion(broker);
  // A broker record without a win32 identity (a starting one included) cannot be
  // excluded safely.
  const kill = broker && exclude === null
    ? { attempted: false, delivered: false, reason: "identity-unavailable" }
    : terminateRecordedProcess(pid, { identity, commandLineMatch: workerCommandLine(jobId), exclude: exclude ?? [], ...(win32 ? { timeoutMs: WIN32_CANCEL_KILL_MS } : {}) });
  const goneClean = win32 && kill.reason === "process-missing";
  const workerProved = goneClean && isWorkerProvedRecord(readStoredJob(workspaceRoot, jobId));
  return {
    ...cancelDecision({ pid, kill, alive: isPidAlive(pid), workerProved }),
    causedByCancel: kill.attempted === true && kill.delivered === true,
    leftRunning: pid && !kill.attempted && !goneClean ? `worker pid ${pid} left running: ${kill.reason}` : null
  };
}

function finishCancel({ workspaceRoot, job, existing, interrupt, pid, identity, turnEnded = false, ownedGroup = false, options }) {
  const decision = ownedGroup
    ? { ...stopDirectGroup(workspaceRoot, job.id, pid, identity), directGroup: true, interruptAttempted: false }
    : stopWorker(workspaceRoot, job.id, pid, identity);
  if (decision.pending) {
    emitCancelPending(decision, pid, job.id, { json: options.json, appendLog: (line) => appendLogLine(job.logFile, line) });
    process.exitCode = 1;
    return;
  }
  const leftRunning = decision.leftRunning ?? null;
  const completedAt = nowIso();
  const nextJob = {
    ...job,
    ...(ownedGroup ? { directCancelMembers: null } : {}),
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    pidIdentity: null,
    requestFile: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };
  // A brokered cancel caused the finish only when its acknowledged interrupt met
  // the worker's own record; neither alone proves it.
  const kept = commitCancel(workspaceRoot, job, nextJob, existing, { leftRunning, causedByCancel: turnEnded || decision.causedByCancel, log: (line) => appendLogLine(job.logFile, line) });
  const common = {
    jobId: job.id,
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };
  if (kept) {
    // Finished before this cancel could write: the stored outcome stands.
    const text = `Job ${job.id} already ${kept.status}; its record is kept.\n`;
    outputCommandResult({ ...common, status: kept.status, cancellationPending: false }, text, options.json);
    return;
  }

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted,
    workerLeftRunning: leftRunning
  };

  const rendered = renderCancelReport(nextJob);
  outputCommandResult(payload, leftRunning ? `${rendered}${leftRunning}\n` : rendered, options.json);
}
