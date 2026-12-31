import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { CodexAppServerClient } from "./app-server.mjs";
import { loadBrokerSession, waitForBrokerEndpoint } from "./broker-lifecycle.mjs";
import { isActiveJobStatus } from "./job-status.mjs";
import { isPidAlive } from "./process.mjs";
import { listJobs, loadState, loadStateForUpdate, readStoredJob, updateState, upsertJob, withStateLock, writeJobFile } from "./state.mjs";

const ARCHIVE_TIMEOUT_MS = 3000;
const ARCHIVE_ATTEMPTS = 3;

function homeKey() {
  let home = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  try {
    home = fs.realpathSync.native(home);
  } catch {
    // The local Codex state can be initialized lazily.
  }
  return createHash("sha256").update(home).digest("hex");
}

export function lastArchivedTask(cwd, sessionId) {
  const key = homeKey();
  return loadState(cwd).archiveResume?.find((task) =>
    task.archiveHome === key && (!sessionId || task.sessionId === sessionId)
  ) ?? null;
}

export function rememberArchivableTask(cwd, job, archive, completedAt, status) {
  if (job.jobClass !== "task" || !archive.archiveThreadId) return;
  const pointer = {
    ...archive,
    id: job.id,
    threadId: archive.archiveThreadId,
    sessionId: job.sessionId ?? null,
    status,
    completedAt
  };
  updateState(cwd, (state) => {
    const otherSessions = (state.archiveResume ?? []).filter((task) =>
      task.archiveHome !== pointer.archiveHome || task.sessionId !== pointer.sessionId
    );
    state.archiveResume = [pointer, ...otherSessions].slice(0, 50);
  });
}

function updateArchivePointer(cwd, jobId, patch) {
  if (!loadState(cwd).archiveResume?.some((pointer) => pointer.id === jobId)) return;
  updateState(cwd, (state) => {
    state.archiveResume = (state.archiveResume ?? []).map((pointer) =>
      pointer.id === jobId ? { ...pointer, ...patch } : pointer
    );
  });
}

export function reserveResumedThread(cwd, threadId, jobId, checkAvailable) {
  return withStateLock(cwd, () => {
    checkAvailable();
    const key = homeKey();
    const state = loadStateForUpdate(cwd);
    const records = state.jobs.filter((job) => job.archiveThreadId === threadId && job.archiveHome === key);
    const owned = records[0] ?? state.archiveResume?.find((task) => task.archiveThreadId === threadId && task.archiveHome === key);
    if (records.some((job) => job.archivePid && isPidAlive(job.archivePid) !== false)) {
      throw new Error(`Thread ${threadId} is being archived. Retry resume when it finishes.`);
    }
    if (jobId) {
      const job = readStoredJob(cwd, jobId);
      if (!isActiveJobStatus(job?.status)) {
        throw new Error(`Job ${jobId} stopped before it could resume thread ${threadId}.`);
      }
      writeJobFile(cwd, jobId, { ...job, threadId });
      upsertJob(cwd, { id: jobId, threadId });
      for (const previous of records.filter((entry) => entry.archiveState === "pending")) {
        const stored = readStoredJob(cwd, previous.id);
        if (!stored) continue;
        const patch = { archiveState: "superseded", archivePid: null };
        writeJobFile(cwd, previous.id, { ...stored, ...patch });
        upsertJob(cwd, { id: previous.id, ...patch });
      }
    }
    return owned ?? null;
  });
}

export async function restoreOwnedThread(client, cwd, threadId, owned) {
  if (!owned || owned.archiveState === "unsupported") return;
  const options = { timeoutMs: ARCHIVE_TIMEOUT_MS };
  // The list can omit archived threads that are still addressable by ID.
  if (owned.archiveState === "archived") {
    try {
      await client.request("thread/unarchive", { threadId }, options);
    } catch (error) {
      // The user may already have restored the thread outside the plugin.
      if (error.rpcCode !== -32600 || error.message !== `no archived rollout found for thread id ${threadId}`) throw error;
    }
    return;
  }
  const response = await client.request("thread/list", {
    archived: true,
    includedThreadIds: [threadId],
    limit: 1
  }, options);
  if (response.data.some((thread) => thread.id === threadId)) {
    await client.request("thread/unarchive", { threadId }, options);
  } else if (owned.archiveState === "unknown" && owned.archiveEndpoint &&
      (loadBrokerSession(cwd)?.endpoint === owned.archiveEndpoint || await waitForBrokerEndpoint(owned.archiveEndpoint, ARCHIVE_TIMEOUT_MS))) {
    throw new Error(`The archive request for ${threadId} is still unresolved. Wait for the broker to exit or for the thread to appear in the Codex archive.`);
  }
}

export function ownedArchiveFields(threadId) {
  return threadId ? { archiveThreadId: threadId, archiveHome: homeKey(), archiveState: "pending", archiveAttempts: 0 } : {};
}

export async function archiveFinishedJob(cwd, jobId) {
  const claimed = withStateLock(cwd, () => {
    const job = readStoredJob(cwd, jobId);
    if (!job || !["completed", "failed"].includes(job.status) || !job.archiveThreadId || job.archiveHome !== homeKey() ||
        job.archiveState !== "pending" || job.archiveAttempts >= ARCHIVE_ATTEMPTS ||
        (job.archivePid && isPidAlive(job.archivePid) !== false)) return null;
    const related = loadStateForUpdate(cwd).jobs.filter((entry) => entry.id !== jobId &&
      (entry.threadId === job.archiveThreadId || entry.archiveThreadId === job.archiveThreadId));
    if (related.some((entry) => isActiveJobStatus(entry.status) ||
        (entry.archivePid && isPidAlive(entry.archivePid) !== false))) return null;
    const patch = { archivePid: process.pid, archiveAttempts: (job.archiveAttempts ?? 0) + 1 };
    writeJobFile(cwd, jobId, { ...job, ...patch });
    upsertJob(cwd, { id: jobId, ...patch });
    return job;
  });
  if (!claimed) return false;

  let client;
  let archiveState = "pending";
  let archiveEndpoint = null;
  try {
    client = await CodexAppServerClient.connect(cwd, {
      reuseExistingBroker: true,
      disableBroker: claimed.transport === "direct",
      initializeTimeoutMs: ARCHIVE_TIMEOUT_MS
    });
    const options = { timeoutMs: ARCHIVE_TIMEOUT_MS };
    const threadId = claimed.archiveThreadId;
    if (claimed.archiveAttempts > 0) {
      const response = await client.request("thread/list", { archived: true, includedThreadIds: [threadId], limit: 1 }, options);
      if (response.data.some((thread) => thread.id === threadId)) archiveState = "archived";
    }
    if (archiveState !== "archived") {
      if ("endpoint" in client) {
        archiveEndpoint = client.endpoint;
        archiveState = "unknown";
        withStateLock(cwd, () => {
          const job = readStoredJob(cwd, jobId);
          if (job?.archivePid !== process.pid) throw new Error("Archive reservation was lost.");
          const patch = { archiveEndpoint, archiveState };
          writeJobFile(cwd, jobId, { ...job, ...patch });
          upsertJob(cwd, { id: jobId, ...patch });
          updateArchivePointer(cwd, jobId, patch);
        });
      }
      await client.request("thread/archive", { threadId }, options);
      archiveState = "archived";
      archiveEndpoint = null;
    }
  } catch (error) {
    if (error.rpcCode === -32601) archiveState = "unsupported";
    else if (typeof error.rpcCode === "number") {
      archiveState = "pending";
      archiveEndpoint = null;
    }
  } finally {
    await client?.close().catch(() => {});
    withStateLock(cwd, () => {
      const job = readStoredJob(cwd, jobId);
      if (job?.archivePid !== process.pid) return;
      const patch = {
        archivePid: null,
        archiveEndpoint,
        archiveState: archiveState === "pending" && job.archiveAttempts >= ARCHIVE_ATTEMPTS ? "failed" : archiveState
      };
      writeJobFile(cwd, jobId, { ...job, ...patch });
      upsertJob(cwd, { id: jobId, ...patch });
      updateArchivePointer(cwd, jobId, patch);
    });
  }
  return true;
}

export async function retryPendingArchive(cwd) {
  const key = homeKey();
  for (const job of listJobs(cwd)) {
    if (job.archiveState === "pending" && job.archiveHome === key && await archiveFinishedJob(cwd, job.id)) return;
  }
}
