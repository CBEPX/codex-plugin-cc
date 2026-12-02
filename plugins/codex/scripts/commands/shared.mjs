import fs from "node:fs";
import { spawn } from "node:child_process";
import process from "node:process";

import {
  COMPANION_SCRIPT,
  outputCommandResult,
  outputReadView,
  outputResult,
  parseCommandInput,
  resolveCommandWorkspace
} from "../lib/cli.mjs";
import { getCodexAvailability } from "../lib/codex.mjs";
import { isActiveJobStatus } from "../lib/job-status.mjs";
import {
  consumeJobRequestFile,
  generateJobId,
  readStoredJob,
  recordWorkerPid,
  redactConfigValues,
  removeJobRequestFile,
  upsertJob,
  writeJobFile,
  writeJobRequestFile
} from "../lib/state.mjs";
import { buildSingleJobSnapshot, resolveResultJob } from "../lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  markJobDead,
  registerWorkerCrashGuard,
  runTrackedJob,
  watchDirectWorkerCancel
} from "../lib/tracked-jobs.mjs";
import { resultNextStep } from "../lib/read-views.mjs";
import { renderStoredJobResult } from "../lib/render.mjs";

const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
// Claude Code kills a Bash tool call at 600000ms, so an awaited task has to
// hand control back before that with a resumable hint.
const DEFAULT_AWAIT_TIMEOUT_MS = 540000;
const DEFAULT_AWAIT_POLL_INTERVAL_MS = 1000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

export function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
}

export async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_STATUS_WAIT_TIMEOUT_MS;
  const pollIntervalMs = Math.max(100, options.pollIntervalMs ?? DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = performance.now() + timeoutMs;
  const remainingMs = () => Math.max(0, Math.floor(deadline - performance.now()));
  let snapshot = buildSingleJobSnapshot(cwd, reference, { remainingMs });
  const jobId = snapshot.job.id;

  while (isActiveJobStatus(snapshot.job.status) && remainingMs() > 0) {
    await sleep(Math.min(pollIntervalMs, remainingMs(), 2_147_483_647));
    snapshot = buildSingleJobSnapshot(cwd, jobId, { remainingMs });
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

function quoteBash(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function buildResumeWaitCommand({ job, workspaceRoot }) {
  const id = /^[a-z0-9-]+$/i.test(job.id) ? job.id : quoteBash(job.id);
  return `node ${quoteBash(COMPANION_SCRIPT)} result --cwd ${quoteBash(workspaceRoot)} --wait --timeout-ms ${DEFAULT_AWAIT_TIMEOUT_MS} -- ${id}`;
}

// Every "the job outlived this command" exit looks the same: the lead-in, the
// exact command that resumes the wait, and exit code 3. `readView`
// (`{ outputPath, cwd }`) is passed only by `result` without `--wait` (row 4):
// a bounded summary, or the full payload exported. Without it (`result --wait`,
// `task --await`) the hint prints in full, as in 1.4.3.
function outputActiveJobHint(snapshot, leadIn, asJson, readView = null) {
  const resumeCommand = buildResumeWaitCommand(snapshot);
  const payload = { ...snapshot, resumeCommand };
  if (readView) {
    // Rendered from the projection, never the captured strings, so a long
    // companion path shrinks with the view. A very long id does not: the next
    // step repeats it unprojected, so that case ends in the measured bottom-out.
    // Only `result` without --wait passes a read view, and its lead-in is
    // exactly this line.
    outputReadView(
      payload,
      (view) => `Job ${view.job.id} is still ${view.job.status}. Re-run: ${view.resumeCommand}\n`,
      { ...readView, asJson, summary: true, nextStep: resultNextStep(snapshot.job.id) }
    );
  } else {
    const progress = snapshot.job.progressPreview?.at(-1);
    const detail = progress ? `\nLast progress: ${progress}` : "";
    outputCommandResult(payload, `${leadIn}${detail}\nRe-run: ${resumeCommand}\n`, asJson);
  }
  process.exitCode = 3;
}

// A terminal snapshot also carries the workspace and id resolved by the wait.
export async function waitForTerminalJobOrHint(cwd, reference, options = {}) {
  const snapshot = await waitForSingleJobSnapshot(cwd, reference, {
    timeoutMs: options.timeoutMs ?? DEFAULT_AWAIT_TIMEOUT_MS,
    pollIntervalMs: DEFAULT_AWAIT_POLL_INTERVAL_MS
  });
  if (!snapshot.waitTimedOut) return snapshot;

  outputActiveJobHint(snapshot, `Still running: job ${snapshot.job.id}.`, options.json);
  return null;
}

export function outputJobResult(cwd, reference, asJson, readView = null) {
  let snapshot = typeof reference === "string" ? resolveResultJob(cwd, reference) : reference;
  if (isActiveJobStatus(snapshot.job.status)) {
    snapshot = buildSingleJobSnapshot(cwd, snapshot.job.id);
    if (isActiveJobStatus(snapshot.job.status)) {
      outputActiveJobHint(snapshot, `Job ${snapshot.job.id} is still ${snapshot.job.status}.`, asJson, readView);
      return;
    }
  }

  const { workspaceRoot, job } = snapshot;
  const storedJob = readStoredJob(workspaceRoot, job.id);
  if (job.status !== "completed") process.exitCode = 1;
  if (readView) {
    outputReadView(
      { job, storedJob },
      (view) => renderStoredJobResult(view.job, view.storedJob),
      { ...readView, asJson, summary: false, nextStep: resultNextStep(job.id) }
    );
  } else {
    outputCommandResult({ job, storedJob }, renderStoredJobResult(job, storedJob), asJson);
  }
}

export function renderQueuedLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /codex:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

export function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, background = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write,
    // Marks a job SessionEnd must leave alone — and whose record it must keep,
    // so `result` still works after the dispatching session is gone.
    ...(background ? { background: true } : {})
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

export async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

// The worker's stdout and stderr are appended to its job log, so what it prints
// before it can write the log itself (an import error, main's catch) stays next
// to its record. The same pattern as the broker's own log (`spawnBrokerProcess`,
// lib/broker-lifecycle.mjs:129-141). The child gets a duplicate of the
// descriptor; the parent's copy is closed at once.
function spawnDetachedTaskWorker(cwd, jobId, logFile) {
  const logFd = fs.openSync(logFile, "a");
  let child;
  try {
    child = spawn(process.execPath, [COMPANION_SCRIPT, "task-worker", "--cwd", cwd, "--job-id", jobId], {
      cwd,
      env: process.env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true
    });
  } finally {
    fs.closeSync(logFd);
  }
  // An asynchronous spawn failure (ENOENT, EACCES) arrives as 'error'; unhandled,
  // it would crash the parent. enqueueBackgroundJob already turns the missing pid
  // into a failed record; this keeps the reason in the log.
  child.on("error", (error) => {
    const message = `Could not spawn the background Codex worker: ${error.message}`;
    try {
      appendLogLine(logFile, message);
    } catch {
      process.stderr.write(`${message}\n`);
    }
  });
  child.unref();
  return child;
}

export function enqueueBackgroundJob(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  // Persist before spawning: a worker that starts instantly must find its
  // record, otherwise it exits while the parent reports `queued`.
  const requestFile = writeJobRequestFile(job.workspaceRoot, job.id, request);
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    // Marks the job as one SessionEnd must leave running (#355). The pid is null
    // here because this record is written BEFORE the spawn; `recordWorkerPid`
    // patches the real one in as soon as the worker exists.
    background: true,
    pid: null,
    pidIdentity: null,
    logFile,
    requestFile,
    request: { ...request, config: redactConfigValues(request.config) }
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  let child;
  try {
    child = spawnDetachedTaskWorker(cwd, job.id, logFile);
    if (child.pid === undefined) {
      throw new Error("Could not spawn the background Codex worker.");
    }
  } catch (error) {
    // No worker will ever read the payload, so do not leave it (0600, possibly
    // holding `--config` secrets) on disk until the job is pruned.
    removeJobRequestFile(job.workspaceRoot, job.id);
    const errorMessage = error instanceof Error ? error.message : String(error);
    const failedRecord = { ...queuedRecord, status: "failed", phase: "failed", errorMessage, requestFile: null };
    writeJobFile(job.workspaceRoot, job.id, failedRecord);
    upsertJob(job.workspaceRoot, failedRecord);
    throw error;
  }

  // The record was written before the spawn, so this is the first moment the
  // worker's pid exists. `recordWorkerPid` never touches the job file — the
  // worker owns it — it writes an atomic `jobs/<id>.pid` sidecar plus a pid-only
  // index patch, the pid first and the identity once probed. Without it a
  // `cancel` inside the queued window signals nothing and the reaper cannot tell
  // a dead queued worker from a live one.
  recordWorkerPid(job.workspaceRoot, job.id, child.pid);

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

// The detached worker of every background job. The subcommand stays `task-worker`
// with the same argv, so `workerCommandLine` and the reaper's companion-path
// match are unchanged. A review record runs the review runner; anything else — a
// task, or a job queued before 1.5.0 without `jobClass` — runs the task runner.
export async function handleTaskWorker(argv, runners) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });
  const jobId = options["job-id"];
  if (!jobId) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, jobId);
  if (!storedJob) {
    throw new Error(`No stored job found for ${jobId}.`);
  }

  if (!isActiveJobStatus(storedJob.status)) return;

  // From here every failure ends the job with its own reason: the crash guard
  // for an async crash, the catch below for an unreadable request.
  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  registerWorkerCrashGuard(workspaceRoot, jobId, logFile);

  let request;
  try {
    // The private payload carries the unredacted request; fall back to the
    // record for jobs queued before that file existed.
    request = consumeJobRequestFile(workspaceRoot, jobId);
    if (request === null && !storedJob.requestFile) request = storedJob.request;
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      throw new Error(`Stored job ${jobId} is missing its task request payload.`);
    }
  } catch (error) {
    // A JSON error quotes the start of the file, which may hold a --config
    // value: neither the record nor the log (this worker's stderr) gets it.
    let reason = error instanceof Error ? error.message : String(error);
    if (error instanceof SyntaxError) reason = "its request file is not valid JSON";
    const message = `worker could not start: ${reason}`;
    // Also removes the payload and the pid sidecar; keeps a terminal record.
    markJobDead(workspaceRoot, { ...storedJob, logFile }, message);
    throw new Error(message);
  }
  const runner = storedJob.jobClass === "review" ? runners.review : runners.task;

  const directCancelWatcher = watchDirectWorkerCancel(workspaceRoot, jobId);
  try {
    await runTrackedJob(
      {
        ...storedJob,
        workspaceRoot,
        logFile
      },
      () =>
        runner({
          ...request,
          onProgress: progress
        }),
      { logFile, directCancelCapable: true }
    );
  } finally {
    clearInterval(directCancelWatcher);
  }
}
