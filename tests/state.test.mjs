import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { deadPid, IS_WIN, makeTempDir, run } from "./helpers.mjs";
import { getProcessIdentity } from "../plugins/codex/scripts/lib/process.mjs";
import {
  consumeJobRequestFile,
  listJobs,
  readJobFile,
  resolveJobFile,
  resolveJobLogFile,
  resolveJobRequestFile,
  resolveFallbackStateRoot,
  resolveStateDir,
  resolveStateFile,
  retryOnWindows,
  saveState,
  setConfig,
  STATE_FILE_UNREADABLE_CODE,
  STATE_LOCK_TIMEOUT_CODE,
  updateJobPid,
  upsertJob,
  withStateLock,
  writeJobFile,
  writeJobRequestFile
} from "../plugins/codex/scripts/lib/state.mjs";
import { saveBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { appendLogLine, createJobLogFile } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

const STATE_MODULE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "plugins",
  "codex",
  "scripts",
  "lib",
  "state.mjs"
);

test("resolveStateDir uses a per-user fallback root per workspace", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  // Windows with %LOCALAPPDATA% set (CI runners have it) roots under it; everywhere else the temp dir.
  const expectedRoot = process.platform === "win32" && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "codex-companion") : os.tmpdir();

  assert.equal(stateDir.startsWith(expectedRoot), true, stateDir);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
});

test("resolveStateDir uses CLAUDE_PLUGIN_DATA when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
    assert.match(
      stateDir,
      new RegExp(`^${path.join(pluginDataDir, "state").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    );
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  const workspace = makeTempDir();
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const jobs = Array.from({ length: 51 }, (_, index) => {
    const jobId = `job-${index}`;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    const logFile = resolveJobLogFile(workspace, jobId);
    const jobFile = resolveJobFile(workspace, jobId);
    fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
    fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }, null, 2), "utf8");
    return {
      id: jobId,
      status: "completed",
      logFile,
      updatedAt,
      createdAt: updatedAt
    };
  });

  fs.writeFileSync(
    stateFile,
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  saveState(workspace, {
    version: 1,
    config: { stopReviewGate: false },
    jobs
  });

  const prunedJobFile = resolveJobFile(workspace, "job-0");
  const retainedJobFile = resolveJobFile(workspace, "job-50");
  const retainedLogFile = resolveJobLogFile(workspace, "job-50");
  const jobsDir = path.dirname(prunedJobFile);

  assert.equal(fs.existsSync(retainedJobFile), true);
  assert.equal(fs.existsSync(retainedLogFile), true);

  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(savedState.jobs.length, 50);
  assert.deepEqual(
    savedState.jobs.map((job) => job.id),
    Array.from({ length: 50 }, (_, index) => `job-${50 - index}`)
  );
  assert.deepEqual(
    fs.readdirSync(jobsDir).sort(),
    Array.from({ length: 50 }, (_, index) => `job-${index + 1}`)
      .flatMap((jobId) => [`${jobId}.json`, `${jobId}.log`])
      .sort()
  );
});

test("the job cap drops finished jobs only: queued and running ones keep their record and files", () => {
  const workspace = makeTempDir();
  const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute, 0)).toISOString();
  // The active jobs are the oldest entries, and more than the cap by themselves.
  const active = Array.from({ length: 52 }, (_, index) => ({ id: `active-${index}`, status: index % 2 ? "queued" : "running", updatedAt: at(index) }));
  const finished = Array.from({ length: 51 }, (_, index) => ({ id: `done-${index}`, status: ["completed", "failed", "cancelled"][index % 3], updatedAt: at(100 + index) }));
  for (const job of [...active, ...finished]) writeJobRequestFile(workspace, job.id, { prompt: "go" });
  const archiveResume = [{ id: "done-0", threadId: "thr_0", archiveState: "archived" }];

  saveState(workspace, { jobs: [...active, ...finished], archiveResume });

  const saved = JSON.parse(fs.readFileSync(resolveStateFile(workspace), "utf8"));
  const ids = saved.jobs.map((job) => job.id);
  assert.deepEqual(ids.filter((id) => id.startsWith("active-")).length, 52);
  assert.deepEqual(ids.slice(0, 50), Array.from({ length: 50 }, (_, index) => `done-${50 - index}`));
  // A dropped task stays resumable: its archive pointer is kept apart from the jobs.
  assert.deepEqual(saved.archiveResume, archiveResume);

  saveState(workspace, saved);
  for (const job of active) assert.equal(fs.existsSync(resolveJobRequestFile(workspace, job.id)), true, job.id);
});

test("job request payloads are written owner-only and consumed exactly once", () => {
  const workspace = makeTempDir();
  const payload = { prompt: "go", config: { "http_headers.Authorization": "SECRET" } };

  const requestFile = writeJobRequestFile(workspace, "task-1", payload);
  assert.equal(requestFile, resolveJobRequestFile(workspace, "task-1"));
  // Windows has no POSIX mode bits; the owner-only invariant is not modelled there.
  if (!IS_WIN) assert.equal(fs.statSync(requestFile).mode & 0o777, 0o600);

  assert.deepEqual(consumeJobRequestFile(workspace, "task-1"), payload);
  assert.equal(fs.existsSync(requestFile), false);
  assert.equal(consumeJobRequestFile(workspace, "task-1"), null);
});

test("saveState drops the private request payload of pruned jobs", () => {
  const workspace = makeTempDir();
  const requestFile = writeJobRequestFile(workspace, "task-dropped", { prompt: "go" });

  saveState(workspace, { jobs: [{ id: "task-dropped", updatedAt: "2026-01-01T00:00:00.000Z" }] });
  assert.equal(fs.existsSync(requestFile), true);

  saveState(workspace, { jobs: [] });
  assert.equal(fs.existsSync(requestFile), false);
});

// A reader that catches `state.json` mid-write parses a truncated file, and
// `loadState` turns that into "no jobs" — which is how a SessionEnd with a live
// job decided the workspace was idle and shut the shared broker down. Writers
// must swap the file in atomically so a reader sees the old or the new one.
test("concurrent writers never leave a torn state.json for a reader", async () => {
  const workspace = makeTempDir();
  const jobs = Array.from({ length: 50 }, (_, index) => ({
    id: `job-${index}`,
    status: "running",
    updatedAt: `2026-03-18T15:${String(index % 60).padStart(2, "0")}:00.000Z`,
    summary: "x".repeat(2048)
  }));
  saveState(workspace, { jobs });
  const stateFile = resolveStateFile(workspace);

  // The writer source is >100 KiB, over the Windows command-line limit, so it
  // goes through a temp module instead of `-e`.
  const writerFile = path.join(makeTempDir(), "writer.mjs");
  fs.writeFileSync(
    writerFile,
    `import { saveState } from ${JSON.stringify(pathToFileURL(STATE_MODULE).href)};
     const jobs = ${JSON.stringify(jobs)};
     const deadline = Date.now() + 2000;
     while (Date.now() < deadline) {
       saveState(${JSON.stringify(workspace)}, { jobs });
     }`
  );
  const writer = spawn(process.execPath, [writerFile], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
  const writerExit = new Promise((resolve, reject) => {
    writer.on("error", reject);
    writer.on("exit", (code, signal) => resolve({ code, signal }));
  });
  let writerStderr = "";
  writer.stderr.on("data", (chunk) => {
    writerStderr += chunk;
  });

  let reads = 0;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    // Reads like `loadState`: on Windows a read racing the rename may see EPERM/EBUSY.
    const raw = retryOnWindows(() => fs.readFileSync(stateFile, "utf8"), ["EPERM", "EBUSY"]);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      assert.fail(`torn read after ${reads} reads (${raw.length} bytes): ${error.message}`);
    }
    assert.equal(parsed.jobs.length, 50, `torn read after ${reads} reads: lost jobs`);
    reads += 1;
  }

  assert.deepEqual(await writerExit, { code: 0, signal: null }, writerStderr);
  assert.equal(writerStderr, "");
  assert.ok(reads > 100, `expected the reader to race the writer, got ${reads} reads`);
});

function workspaceWithJob(jobId = "job-a") {
  const workspace = makeTempDir();
  const files = [resolveJobFile(workspace, jobId), resolveJobRequestFile(workspace, jobId), resolveJobLogFile(workspace, jobId)];
  for (const file of files) fs.writeFileSync(file, "{}", "utf8");
  saveState(workspace, { jobs: [{ id: jobId, status: "completed", logFile: files[2], updatedAt: "2026-03-18T15:00:00.000Z" }] });
  return { workspace, files, stateFile: resolveStateFile(workspace) };
}

// The save deletes the files of every job it does not carry over, so a read that
// failed must never pass for "there are no jobs".
test("a state read that fails once aborts the update and deletes nothing", (t) => {
  const { workspace, files, stateFile } = workspaceWithJob();
  const before = fs.readFileSync(stateFile, "utf8");
  const readFileSync = fs.readFileSync;
  let failures = 0;
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    if (file === stateFile && failures === 0) {
      failures += 1;
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    }
    return readFileSync(file, ...rest);
  });

  assert.throws(
    () => upsertJob(workspace, { id: "job-b", status: "queued" }),
    (error) => error.code === STATE_FILE_UNREADABLE_CODE && error.message.includes(stateFile) && error.message.includes("EIO")
  );
  t.mock.restoreAll();
  assert.equal(failures, 1);
  assert.equal(fs.readFileSync(stateFile, "utf8"), before);
  for (const file of files) assert.equal(fs.existsSync(file), true, file);
});

test("an invalid state.json is reported by name and never overwritten", () => {
  for (const contents of ['{"config":{"auth":"sk-secret"', "", "null", "[]", '{"jobs":{}}']) {
    const { workspace, files, stateFile } = workspaceWithJob();
    fs.writeFileSync(stateFile, contents, "utf8");
    for (const mutate of [
      () => upsertJob(workspace, { id: "job-b", status: "queued" }),
      () => setConfig(workspace, "stopReviewGate", true),
      () => saveState(workspace, { jobs: [] })
    ]) {
      assert.throws(
        mutate,
        (error) => error.code === STATE_FILE_UNREADABLE_CODE && error.message.includes(stateFile) && !error.message.includes("sk-secret"),
        contents
      );
    }
    assert.equal(fs.readFileSync(stateFile, "utf8"), contents);
    for (const file of files) assert.equal(fs.existsSync(file), true, file);

    // The way out the message gives: move the file away and start with no jobs.
    fs.renameSync(stateFile, `${stateFile}.bad`);
    upsertJob(workspace, { id: "job-b", status: "queued" });
    assert.deepEqual(listJobs(workspace).map((job) => job.id), ["job-b"]);
    for (const file of files) assert.equal(fs.existsSync(file), true, file);
  }
});

test("a reader of an invalid state.json sees no jobs and names the file once", (t) => {
  const { workspace, stateFile } = workspaceWithJob();
  fs.writeFileSync(stateFile, "{ not json", "utf8");
  const written = [];
  t.mock.method(process.stderr, "write", (chunk) => written.push(String(chunk)));
  assert.deepEqual(listJobs(workspace), []);
  assert.deepEqual(listJobs(workspace), []);
  t.mock.restoreAll();
  assert.equal(written.length, 1, written.join(""));
  assert.ok(written[0].includes(stateFile));
});

test("a state write that fails deletes no job files", (t) => {
  const { workspace, files, stateFile } = workspaceWithJob();
  const renameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === stateFile) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return renameSync(from, to);
  });
  assert.throws(() => saveState(workspace, { jobs: [] }), /ENOSPC/);
  t.mock.restoreAll();
  for (const file of files) assert.equal(fs.existsSync(file), true, file);
});

const STATE_MODULE_URL = JSON.stringify(pathToFileURL(STATE_MODULE).href);

function runModule(source) {
  return spawn(process.execPath, ["--input-type=module", "-e", source], {
    env: process.env,
    stdio: ["ignore", "ignore", "pipe"]
  });
}

function collectExit(child) {
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stderr })));
}

// `updateState` reads, mutates and writes without serialization, and `saveState`
// deletes the artifacts of every job that is in the file it read but not in the
// snapshot it is about to write. A second process that creates a job inside that
// window is therefore not just lost from the index: its job file, private request
// payload, PID sidecar and log are deleted under it.
test("a job created during another process's read-modify-write survives it", async () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [{ id: "job-a", status: "completed", updatedAt: "2026-03-18T15:00:00.000Z" }] });

  const holder = runModule(`
    import { updateState } from ${STATE_MODULE_URL};
    updateState(${JSON.stringify(workspace)}, () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    });
  `);
  const holderExit = collectExit(holder);

  // Let the holder get past its read and into the slow part of its mutation.
  await new Promise((resolve) => setTimeout(resolve, 400));

  const enqueue = run(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import { upsertJob, writeJobFile, writeJobRequestFile } from ${STATE_MODULE_URL};
    const workspace = ${JSON.stringify(workspace)};
    writeJobFile(workspace, "job-b", { id: "job-b", status: "queued" });
    writeJobRequestFile(workspace, "job-b", { prompt: "hello" });
    upsertJob(workspace, { id: "job-b", status: "queued" });
    `
  ], { env: process.env });
  assert.equal(enqueue.status, 0, enqueue.stderr);

  const finished = await holderExit;
  assert.equal(finished.code, 0, finished.stderr);

  const ids = listJobs(workspace).map((job) => job.id).sort();
  assert.deepEqual(ids, ["job-a", "job-b"], "neither writer may lose the other's job");
  assert.equal(fs.existsSync(resolveJobFile(workspace, "job-b")), true, "the new job's file must not be pruned");
  assert.equal(fs.existsSync(resolveJobRequestFile(workspace, "job-b")), true, "the new job's payload must not be pruned");
});

// A `running` legacy job has already consumed its request: the worker reads the
// payload (or the record) BEFORE `runTrackedJob` flips the record to `running`.
// Staging a payload for it would write plaintext `--config` values that nothing
// ever reads and nothing ever deletes — only a `queued` record still has a worker
// coming for them.
test("migrating a running legacy record does not stage a payload nobody consumes", () => {
  const workspace = makeTempDir();
  const legacy = {
    id: "job-running-legacy",
    status: "running",
    request: { prompt: "old", config: { "model_providers.x.http_headers.Cookie": "SESSION_SECRET" } }
  };
  const jobFile = resolveJobFile(workspace, legacy.id);
  fs.writeFileSync(jobFile, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");

  const view = readJobFile(jobFile);

  assert.equal(view.request.config["model_providers.x.http_headers.Cookie"], "[redacted]");
  assert.equal(fs.readFileSync(jobFile, "utf8").includes("SESSION_SECRET"), false, "the record must be redacted on disk");
  assert.equal(
    fs.existsSync(resolveJobRequestFile(workspace, legacy.id)),
    false,
    "a running job's request has already been consumed; staging it again only leaks it"
  );
});

const LOCK_DIR = "state.lock.d";

function lockDirFor(workspace) {
  const lockDir = path.join(resolveStateDir(workspace), LOCK_DIR);
  fs.mkdirSync(lockDir, { recursive: true });
  return lockDir;
}

function seedLockEntry(lockDir, name, pid, startedAt = new Date().toISOString(), identity = undefined) {
  const entry = path.join(lockDir, name);
  fs.writeFileSync(entry, `${JSON.stringify({ pid, startedAt, identity })}\n`, "utf8");
  return entry;
}

// The property the whole lock exists for, checked the only way that means
// anything: a counter that is read, incremented and written back — non-atomic by
// construction, so any overlap loses increments.
test("two processes acquiring concurrently never overlap", async () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const counter = path.join(workspace, "counter.json");
  fs.writeFileSync(counter, "0", "utf8");

  const rounds = 100;
  const worker = `
    import fs from "node:fs";
    import { withStateLock } from ${STATE_MODULE_URL};
    const workspace = ${JSON.stringify(workspace)};
    const counter = ${JSON.stringify(counter)};
    for (let round = 0; round < ${rounds}; round += 1) {
      withStateLock(workspace, () => {
        const value = Number.parseInt(fs.readFileSync(counter, "utf8"), 10);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        fs.writeFileSync(counter, String(value + 1), "utf8");
      });
    }
  `;

  const [first, second] = await Promise.all([collectExit(runModule(worker)), collectExit(runModule(worker))]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(Number.parseInt(fs.readFileSync(counter, "utf8"), 10), rounds * 2, "an overlap lost increments");
});

// A live pid whose start identity no longer matches the one the holder recorded
// is not the holder: the OS gave the number to someone else (#743).
test("a ticket whose pid was recycled by another process is evicted at once", { skip: process.platform === "win32" }, () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const ticket = seedLockEntry(lockDir, `1.${process.pid}-recycled.ticket`, process.pid, undefined, "darwin:not-this-process|nope");

  const started = Date.now();
  assert.equal(withStateLock(workspace, () => "ok", { waitMs: 2000 }), "ok");
  assert.ok(Date.now() - started < 1500, `a recycled pid must not cost a grace period, took ${Date.now() - started} ms`);
  assert.equal(fs.existsSync(ticket), false, "the recycled holder's ticket must be cleared");
});

test("a ticket whose recorded identity still matches its live holder is kept", { skip: process.platform === "win32" }, () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const ticket = seedLockEntry(lockDir, `1.${process.pid}-same.ticket`, process.pid, undefined, getProcessIdentity(process.pid));

  assert.throws(() => withStateLock(workspace, () => "stolen", { waitMs: 200 }), /state lock/i);
  assert.equal(fs.existsSync(ticket), true, "a live holder's ticket must survive");
});

// Identity probes spend the acquisition budget, they do not extend it: with
// several live blockers whose identity is slow to read, the wait still ends near
// its deadline instead of after one probe timeout per blocker.
test("slow identity probes stay inside the lock wait budget", { skip: process.platform === "win32" }, () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  for (let index = 1; index <= 4; index += 1) {
    seedLockEntry(lockDir, `${index}.${process.pid}-slow${index}.ticket`, process.pid, undefined, `darwin:blocker-${index}|x`);
  }
  let probes = 0;
  const slowIdentity = (_pid, { timeoutMs } = {}) => {
    probes += 1;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(300, timeoutMs ?? 300));
    return null; // cannot tell: the blockers stay held
  };
  const started = Date.now();
  assert.throws(
    () => withStateLock(workspace, () => "stolen", { waitMs: 400, getProcessIdentityImpl: slowIdentity }),
    (error) => error.code === STATE_LOCK_TIMEOUT_CODE
  );
  const elapsed = Date.now() - started;
  assert.ok(probes >= 1, "the injected probe must be used");
  assert.ok(elapsed < 900, `the wait must end near its 400 ms budget, took ${elapsed} ms`);
});

test("the lock owner record carries this process's identity", { skip: process.platform === "win32" }, () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const owners = withStateLock(workspace, () =>
    fs.readdirSync(lockDir).map((name) => JSON.parse(fs.readFileSync(path.join(lockDir, name), "utf8")))
  );
  assert.ok(owners.length > 0);
  assert.ok(owners.every((owner) => owner.pid === process.pid && owner.identity === getProcessIdentity(process.pid)));
});

// A holder that died with its ticket in the directory releases it to the next
// acquirer immediately — its PID proves it is gone.
test("a ticket whose holder is gone is removed and the waiter acquires at once", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const gone = deadPid();
  const ticket = seedLockEntry(lockDir, `1.${gone}-gone.ticket`, gone);

  const started = Date.now();
  assert.equal(withStateLock(workspace, () => "ok"), "ok");

  assert.ok(Date.now() - started < 1000, `a dead holder must not cost a grace period, took ${Date.now() - started} ms`);
  assert.equal(fs.existsSync(ticket), false, "the dead holder's ticket must be cleared");
});

// The opposite rule, and the one that keeps two writers apart: a holder that is
// still running keeps its ticket however long it has been working — a slow holder
// and a stuck one are indistinguishable from out here. The waiter gives up and
// says exactly which process to look at.
test("a ticket held by a live process is never removed and the waiter times out naming it", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const ticket = seedLockEntry(lockDir, `1.${process.pid}-live.ticket`, process.pid, new Date(Date.now() - 600000).toISOString());

  assert.throws(
    () => withStateLock(workspace, () => "stolen", { waitMs: 200 }),
    (error) =>
      /state lock/i.test(error.message) &&
      error.message.includes(`pid ${process.pid}`) &&
      error.message.includes(ticket) &&
      /pid reuse/.test(error.message)
  );
  assert.equal(fs.existsSync(ticket), true, "a live holder's ticket must survive");
});

// A process killed between announcing its choice and taking a number leaves a
// `choosing` file behind. Every acquirer waits for those, so one that nobody will
// ever come back for would wedge the workspace.
test("a choosing file left by a dead process does not block the next acquirer", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const gone = deadPid();
  const chooser = seedLockEntry(lockDir, `choosing.${gone}-crashed`, gone);

  const started = Date.now();
  assert.equal(withStateLock(workspace, () => "ok"), "ok");

  assert.ok(Date.now() - started < 1000, `a dead chooser must not cost a grace period, took ${Date.now() - started} ms`);
  assert.equal(fs.existsSync(chooser), false, "the crashed chooser's file must be cleared");
});

// Bakery order: a waiter that arrived while the lock was held is served before one
// that arrives later, and a latecomer can never take a lower number than a waiter
// already in line.
test("a latecomer queues behind the waiter that was already in line", async () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const trace = path.join(workspace, "trace.log");

  const participant = (name, holdMs) => `
    import fs from "node:fs";
    import { withStateLock } from ${STATE_MODULE_URL};
    withStateLock(${JSON.stringify(workspace)}, () => {
      fs.appendFileSync(${JSON.stringify(trace)}, "enter ${name}" + "\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
      fs.appendFileSync(${JSON.stringify(trace)}, "leave ${name}" + "\\n");
    });
  `;

  const holder = collectExit(runModule(participant("holder", 900)));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const early = collectExit(runModule(participant("early", 50)));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const late = collectExit(runModule(participant("late", 50)));

  for (const finished of await Promise.all([holder, early, late])) {
    assert.equal(finished.code, 0, finished.stderr);
  }

  const steps = fs.readFileSync(trace, "utf8").trim().split("\n");
  assert.deepEqual(
    steps,
    ["enter holder", "leave holder", "enter early", "leave early", "enter late", "leave late"],
    `the queue was not served in order: ${steps.join(" | ")}`
  );
});

// Two acquirers can take the same number — they read the tickets at the same
// moment — so the number alone cannot decide. The token breaks the tie, and both
// tickets are judged the same way: the dead one goes, the live one holds the line.
test("tickets that tie on a number are ordered and judged individually", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const gone = deadPid();
  const abandoned = seedLockEntry(lockDir, `3.${gone}-aaa.ticket`, gone);
  const live = seedLockEntry(lockDir, `3.${process.pid}-zzz.ticket`, process.pid);

  assert.throws(
    () => withStateLock(workspace, () => "stolen", { waitMs: 300 }),
    (error) => error.message.includes(`pid ${process.pid}`) && error.message.includes(live)
  );
  assert.equal(fs.existsSync(abandoned), false, "the dead ticket in the tie must be cleared");
  assert.equal(fs.existsSync(live), true, "the live ticket in the tie must survive");
});

// A queue that cannot be read is not an empty queue. Answering a listing failure
// with "nobody is ahead of me" is fail-open: a directory that allows creating
// files but not listing them (or a transient I/O error) would put two processes in
// the critical section at once.
test(
  "a lock directory that cannot be listed fails the acquisition, not the queue",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () => {
    const workspace = makeTempDir();
    saveState(workspace, { jobs: [] });
    const lockDir = lockDirFor(workspace);
    const foreign = seedLockEntry(lockDir, `1.${process.pid}-live.ticket`, process.pid);

    let ran = false;
    // Write and search allowed, read denied: files can still be created and
    // unlinked, but the directory cannot be listed.
    fs.chmodSync(lockDir, 0o300);
    try {
      assert.throws(() => withStateLock(workspace, () => {
        ran = true;
      }, { waitMs: 200 }), /EACCES/);
    } finally {
      fs.chmodSync(lockDir, 0o700);
    }

    assert.equal(ran, false, "the callback must not run when the queue cannot be read");
    assert.equal(fs.existsSync(foreign), true, "a foreign ticket must not be touched");
    assert.deepEqual(
      fs.readdirSync(lockDir),
      [path.basename(foreign)],
      "a failed acquisition must take its own entries back out of the queue"
    );
  }
);


// `statSync` failing is not "the entry is infinitely old". When the entry's own
// content cannot be read either, a swallowed stat error left the age comparison
// with NaN, which read as "abandoned" — so the waiter unlinked a live holder's
// ticket and walked into the critical section behind it.
function withStatFailure(targetPath, error, run) {
  const real = fs.statSync;
  fs.statSync = (candidate, ...rest) => {
    if (String(candidate) === targetPath) {
      throw Object.assign(new Error(`${error}: injected, stat '${candidate}'`), { code: error });
    }
    return real.call(fs, candidate, ...rest);
  };
  try {
    return run();
  } finally {
    fs.statSync = real;
  }
}

test("a stat failure on a foreign entry fails the acquisition instead of evicting it", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  // Present but unreadable, so the decision falls to the entry's age.
  const foreign = path.join(lockDir, `1.${process.pid}-live.ticket`);
  fs.writeFileSync(foreign, "{ not json", "utf8");

  let ran = false;
  assert.throws(
    () =>
      withStatFailure(foreign, "EIO", () =>
        withStateLock(workspace, () => {
          ran = true;
        }, { waitMs: 200 })
      ),
    /EIO/
  );

  assert.equal(ran, false, "the callback must not run when an entry cannot be judged");
  assert.equal(fs.existsSync(foreign), true, "a foreign entry must not be evicted on a stat failure");
  assert.deepEqual(fs.readdirSync(lockDir), [path.basename(foreign)], "the waiter must take its own entries back out");
});

// The one stat error that is an answer: the entry was released between the listing
// and the look, so it is simply not in the queue any more. Modelled truthfully —
// the file really is removed as the waiter reaches for it.
test("an entry that vanishes between listing and stat is not a blocker", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const foreign = path.join(lockDir, `1.${process.pid}-live.ticket`);
  fs.writeFileSync(foreign, "{ not json", "utf8");

  const realStat = fs.statSync;
  fs.statSync = (candidate, ...rest) => {
    if (String(candidate) === foreign) {
      fs.rmSync(foreign, { force: true });
    }
    return realStat.call(fs, candidate, ...rest);
  };

  let ran = false;
  try {
    withStateLock(workspace, () => {
      ran = true;
    }, { waitMs: 1000 });
  } finally {
    fs.statSync = realStat;
  }

  assert.equal(ran, true, "a vanished entry must not hold up the queue");
  assert.deepEqual(fs.readdirSync(lockDir), [], "the lock must be released and nothing left behind");
});

// A budget of zero is not a reason to fail an acquisition nobody is contending:
// the wait is a bound on queueing, not on trying. It still must not queue.
test("a zero budget takes a free lock but does not queue", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });

  assert.equal(withStateLock(workspace, () => "ok", { waitMs: 0 }), "ok");

  const lockDir = lockDirFor(workspace);
  const held = seedLockEntry(lockDir, `1.${process.pid}-live.ticket`, process.pid);
  assert.throws(() => withStateLock(workspace, () => "queued", { waitMs: 0 }), /state lock/i);
  assert.equal(fs.existsSync(held), true, "the live holder keeps its ticket");
});

// Judging and evicting have to be separate passes. Done in one, a verdict that
// throws halfway through leaves the entries it already evicted gone — breaking the
// only promise a failed acquisition makes: it touches nothing but its own files.
test("a blocker that cannot be judged leaves every foreign entry in place", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const abandoned = seedLockEntry(lockDir, `1.${deadPid()}-gone.ticket`, deadPid());
  // Unreadable content, so its age decides — and its age cannot be read.
  const unjudgeable = path.join(lockDir, `2.${process.pid}-live.ticket`);
  fs.writeFileSync(unjudgeable, "{ not json", "utf8");

  let ran = false;
  assert.throws(
    () =>
      withStatFailure(unjudgeable, "EIO", () =>
        withStateLock(workspace, () => {
          ran = true;
        }, { waitMs: 200 })
      ),
    /EIO/
  );

  assert.equal(ran, false, "the callback must not run");
  assert.equal(fs.existsSync(abandoned), true, "an entry judged before the failure must not have been evicted");
  assert.equal(fs.existsSync(unjudgeable), true, "the unjudgeable entry must be left alone");
  assert.deepEqual(
    fs.readdirSync(lockDir).sort(),
    [path.basename(abandoned), path.basename(unjudgeable)].sort(),
    "only our own entries may be removed on a failed acquisition"
  );
});

// An entry this process may not read says nothing about its owner, so it cannot be
// aged out either — that is the same fail-closed rule as a stat failure.
test(
  "an unreadable foreign entry fails the acquisition instead of being aged out",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  () => {
    const workspace = makeTempDir();
    saveState(workspace, { jobs: [] });
    const lockDir = lockDirFor(workspace);
    const foreign = seedLockEntry(lockDir, `1.${process.pid}-live.ticket`, process.pid);
    // Old enough that the rule this replaces would have aged it out, so the test
    // fails against an implementation that keeps guessing rather than failing.
    const longAgo = new Date(Date.now() - 600000);
    fs.utimesSync(foreign, longAgo, longAgo);
    fs.chmodSync(foreign, 0o000);

    let ran = false;
    try {
      assert.throws(() => withStateLock(workspace, () => {
        ran = true;
      }, { waitMs: 200 }), /EACCES/);
    } finally {
      fs.chmodSync(foreign, 0o600);
    }

    assert.equal(ran, false, "the callback must not run when an entry cannot be read");
    assert.deepEqual(fs.readdirSync(lockDir), [path.basename(foreign)], "the entry must be intact and ours removed");
  }
);

// A verdict that keeps saying "it left the queue" while the listing keeps showing
// it must still end: clearing something may skip the poll interval, never the
// deadline.
test("a blocker that never settles still ends at the deadline", { timeout: 10000 }, () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const foreign = seedLockEntry(lockDir, `1.${process.pid}-live.ticket`, process.pid);

  const realRead = fs.readFileSync;
  fs.readFileSync = (candidate, ...rest) => {
    if (String(candidate) === foreign) {
      throw Object.assign(new Error(`ENOENT: injected, open '${candidate}'`), { code: "ENOENT" });
    }
    return realRead.call(fs, candidate, ...rest);
  };

  const started = Date.now();
  try {
    assert.throws(() => withStateLock(workspace, () => "never", { waitMs: 300 }), /state lock/i);
  } finally {
    fs.readFileSync = realRead;
  }

  assert.ok(Date.now() - started < 5000, `the wait must end at its own deadline, took ${Date.now() - started} ms`);
  assert.deepEqual(fs.readdirSync(lockDir), [path.basename(foreign)], "the waiter must take its own entries back out");
});

// The blocker the last scan saw may be gone by the time the error is built — not
// least because this waiter cleared it. Naming a file that no longer exists helps
// nobody, so the message says plainly that there is nothing left to point at.
test("the timeout says so when no blocker is left to name", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const foreign = path.join(lockDir, `1.${process.pid}-live.ticket`);
  const owner = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  fs.writeFileSync(foreign, owner, "utf8");

  // Held at the moment it is judged, gone by the time the message is built.
  const realRead = fs.readFileSync;
  fs.readFileSync = (candidate, ...rest) => {
    if (String(candidate) === foreign) {
      fs.rmSync(foreign, { force: true });
      return owner;
    }
    return realRead.call(fs, candidate, ...rest);
  };

  try {
    assert.throws(
      () => withStateLock(workspace, () => "never", { waitMs: 0 }),
      /waiting for the Codex state lock .*; no blocker visible now\./
    );
  } finally {
    fs.readFileSync = realRead;
  }
});

// An eviction that did not actually happen is not progress. Treating a failed
// unlink as one skipped the poll pause on every pass, so an abandoned entry this
// process may not remove turned the bounded wait into a busy loop hammering the
// filesystem.
test("an eviction that fails keeps the poll pause", () => {
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [] });
  const lockDir = lockDirFor(workspace);
  const gone = deadPid();
  const stuck = seedLockEntry(lockDir, `1.${gone}-gone.ticket`, gone);

  let attempts = 0;
  let listings = 0;
  const realUnlink = fs.unlinkSync;
  const realReaddir = fs.readdirSync;
  fs.unlinkSync = (candidate, ...rest) => {
    if (String(candidate) === stuck) {
      attempts += 1;
      throw Object.assign(new Error(`EPERM: injected, unlink '${candidate}'`), { code: "EPERM" });
    }
    return realUnlink.call(fs, candidate, ...rest);
  };
  fs.readdirSync = (candidate, ...rest) => {
    if (String(candidate) === lockDir) {
      listings += 1;
    }
    return realReaddir.call(fs, candidate, ...rest);
  };

  let ran = false;
  const started = Date.now();
  try {
    assert.throws(() => withStateLock(workspace, () => {
      ran = true;
    }, { waitMs: 300 }), /state lock/i);
  } finally {
    fs.unlinkSync = realUnlink;
    fs.readdirSync = realReaddir;
  }
  const elapsed = Date.now() - started;

  assert.equal(ran, false, "the callback must not run while a blocker is still there");
  assert.ok(elapsed >= 250, `the wait must use its whole budget, took ${elapsed} ms`);
  assert.ok(elapsed < 3000, `the wait must end at its own deadline, took ${elapsed} ms`);
  assert.ok(attempts <= 300 / 25 + 5, `the waiter span instead of polling: ${attempts} unlink attempts`);
  assert.ok(listings <= 300 / 25 + 5, `the waiter span instead of polling: ${listings} listings`);
  assert.equal(fs.existsSync(stuck), true, "the entry that could not be removed must still be there");
  assert.deepEqual(fs.readdirSync(lockDir), [path.basename(stuck)], "our own entries must be cleaned up");
});

// The two grace periods, stated directly: an entry whose content says nothing
// about an owner is debris after 2 s, and one that names a PID nothing can check
// gets 30 s. Both are judged against the entry's own mtime.
test("a junk entry holds its place for the orphan grace and no longer", () => {
  const fresh = makeTempDir();
  saveState(fresh, { jobs: [] });
  const freshEntry = path.join(lockDirFor(fresh), `1.${process.pid}-junk.ticket`);
  fs.writeFileSync(freshEntry, "{ not json", "utf8");
  assert.throws(() => withStateLock(fresh, () => "too soon", { waitMs: 150 }), /state lock/i);
  assert.equal(fs.existsSync(freshEntry), true, "junk younger than the grace keeps its place");

  const aged = makeTempDir();
  saveState(aged, { jobs: [] });
  const agedEntry = path.join(lockDirFor(aged), `1.${process.pid}-junk.ticket`);
  fs.writeFileSync(agedEntry, "{ not json", "utf8");
  const pastGrace = new Date(Date.now() - 5000);
  fs.utimesSync(agedEntry, pastGrace, pastGrace);

  assert.equal(withStateLock(aged, () => "ok", { waitMs: 500 }), "ok");
  assert.equal(fs.existsSync(agedEntry), false, "junk past the grace is debris");
});

test("an entry with no checkable PID holds its place for the long grace", () => {
  const fresh = makeTempDir();
  saveState(fresh, { jobs: [] });
  const freshEntry = path.join(lockDirFor(fresh), `1.${process.pid}-nopid.ticket`);
  fs.writeFileSync(freshEntry, JSON.stringify({ pid: null }), "utf8");
  const withinGrace = new Date(Date.now() - 10000);
  fs.utimesSync(freshEntry, withinGrace, withinGrace);
  assert.throws(() => withStateLock(fresh, () => "too soon", { waitMs: 150 }), /state lock/i);
  assert.equal(fs.existsSync(freshEntry), true, "an unusable PID is given the long grace, not the short one");

  const aged = makeTempDir();
  saveState(aged, { jobs: [] });
  const agedEntry = path.join(lockDirFor(aged), `1.${process.pid}-nopid.ticket`);
  fs.writeFileSync(agedEntry, JSON.stringify({ pid: null }), "utf8");
  const pastGrace = new Date(Date.now() - 60000);
  fs.utimesSync(agedEntry, pastGrace, pastGrace);

  assert.equal(withStateLock(aged, () => "ok", { waitMs: 500 }), "ok");
  assert.equal(fs.existsSync(agedEntry), false, "past the long grace it is debris");
});

test("fallback state root is private to the user and namespaced per plugin root (#521/#609)", { skip: process.platform === "win32" }, () => {
  const tmp = makeTempDir();
  const pluginA = makeTempDir();
  const pluginB = makeTempDir();
  const a = resolveFallbackStateRoot({ env: {}, tmpdir: tmp, pluginRoot: pluginA });
  const b = resolveFallbackStateRoot({ env: {}, tmpdir: tmp, pluginRoot: pluginB });
  assert.notEqual(a, b);
  assert.ok(a.startsWith(path.join(tmp, `codex-companion-${process.getuid()}`)));
  assert.equal(fs.statSync(path.dirname(a)).mode & 0o077, 0);
});

const modeOf = (file) => fs.lstatSync(file).mode & 0o777;

// Every file and directory under `dir`, itself included; symlinks are not followed.
function treeOf(dir) {
  return [dir, ...fs.readdirSync(dir, { recursive: true }).map((name) => path.join(dir, name))];
}

function withPluginData(t) {
  const pluginData = makeTempDir();
  const umask = process.umask(0o022);
  process.env.CLAUDE_PLUGIN_DATA = pluginData;
  t.after(() => {
    process.umask(umask);
    delete process.env.CLAUDE_PLUGIN_DATA;
  });
  return pluginData;
}

test("state, job, request, log, pid, lock and broker files are created owner-only", { skip: IS_WIN }, (t) => {
  const pluginData = withPluginData(t);
  const workspace = makeTempDir();
  const job = { id: "job-1", status: "queued" };
  const logFile = createJobLogFile(workspace, job.id, "a job");
  writeJobFile(workspace, job.id, job);
  writeJobRequestFile(workspace, job.id, { prompt: "go" });
  upsertJob(workspace, job);
  updateJobPid(workspace, job.id, process.pid);
  saveBrokerSession(workspace, { endpoint: "unix:/tmp/x.sock", pid: null, pidFile: null, logFile: null, sessionDir: null });
  const appended = path.join(path.dirname(logFile), "appended.log");
  appendLogLine(appended, "line");
  let lockEntries;
  withStateLock(workspace, () => {
    lockEntries = treeOf(resolveStateDir(workspace)).map((file) => [file, modeOf(file)]);
  });

  const files = [...treeOf(path.join(pluginData, "state")).map((file) => [file, modeOf(file)]), ...lockEntries];
  for (const name of ["state.json", "broker.json", "job-1.json", "job-1.request.json", "job-1.pid", "job-1.log", ".ticket"]) {
    assert.ok(files.some(([file]) => file.endsWith(name)), `${name} was created`);
  }
  for (const [file, mode] of files) {
    assert.equal(mode & 0o077, 0, `${file} is ${mode.toString(8)}`);
  }
});

test("files an earlier version left readable are tightened on the next use, symlinks and other directories are not", { skip: IS_WIN }, (t) => {
  const pluginData = withPluginData(t);
  const workspace = makeTempDir();
  saveState(workspace, { jobs: [{ id: "job-1", status: "completed" }] });
  writeJobFile(workspace, "job-1", { id: "job-1", status: "completed" });
  const stateRoot = path.join(pluginData, "state");
  const jobsDir = path.dirname(resolveJobFile(workspace, "job-1"));
  fs.writeFileSync(path.join(jobsDir, "job-1.log"), "log");
  const outside = path.join(makeTempDir(), "outside.txt");
  fs.writeFileSync(outside, "not ours");
  fs.symlinkSync(outside, path.join(jobsDir, "link.log"));
  const hardLinked = path.join(makeTempDir(), "hard.txt");
  fs.writeFileSync(hardLinked, "not ours");
  fs.linkSync(hardLinked, path.join(jobsDir, "hard.log"));
  const loosen = (entries) => {
    for (const file of entries) if (!fs.lstatSync(file).isSymbolicLink()) fs.chmodSync(file, fs.statSync(file).isDirectory() ? 0o755 : 0o644);
  };
  loosen([pluginData, outside, hardLinked, ...treeOf(stateRoot)]);

  // A new process, as a command after an upgrade is; it only reads.
  const listed = run(process.execPath, ["--input-type=module", "-e", `import { listJobs } from ${STATE_MODULE_URL}; console.log(listJobs(${JSON.stringify(workspace)}).length)`], { env: process.env });
  assert.equal(listed.stdout.trim(), "1", listed.stderr);

  for (const file of treeOf(stateRoot)) {
    if (file.endsWith("link.log") || file.endsWith("hard.log")) continue;
    assert.equal(modeOf(file), fs.statSync(file).isDirectory() ? 0o700 : 0o600, file);
  }
  assert.equal(modeOf(outside), 0o644, "a symlink target is not touched");
  assert.equal(modeOf(hardLinked), 0o644, "a hard-linked file is not touched");
  assert.equal(modeOf(pluginData), 0o755, "the directory Claude Code owns is not touched");

  // A state root that is itself a symlink leads outside: nothing behind it is changed.
  const moved = path.join(makeTempDir(), "moved");
  fs.renameSync(stateRoot, moved);
  fs.symlinkSync(moved, stateRoot);
  loosen(treeOf(moved));
  const again = run(process.execPath, ["--input-type=module", "-e", `import { listJobs } from ${STATE_MODULE_URL}; console.log(listJobs(${JSON.stringify(workspace)}).length)`], { env: process.env });
  assert.equal(again.stdout.trim(), "1", again.stderr);
  assert.equal(modeOf(moved), 0o755);
  assert.equal(modeOf(path.join(moved, path.relative(stateRoot, jobsDir), "job-1.json")), 0o644);
});

test("fallback state root refuses a pre-existing world-accessible directory", { skip: process.platform === "win32" }, () => {
  const tmp = makeTempDir();
  const shared = path.join(tmp, `codex-companion-${process.getuid()}`);
  fs.mkdirSync(shared, { mode: 0o755 });
  fs.chmodSync(shared, 0o755); // mkdir's mode is masked by the umask
  assert.throws(() => resolveFallbackStateRoot({ env: {}, tmpdir: tmp, pluginRoot: makeTempDir() }), /Refusing to use shared state directory/);
});

test("fallback state root refuses a user directory owned by another uid", { skip: process.platform === "win32" }, () => {
  const tmp = makeTempDir();
  assert.throws(
    () => resolveFallbackStateRoot({ env: {}, tmpdir: tmp, uid: process.getuid() + 1, pluginRoot: makeTempDir() }),
    /Refusing to use shared state directory/
  );
});

test("fallback state root refuses a symlinked user directory", { skip: process.platform === "win32" }, () => {
  const tmp = makeTempDir();
  const target = makeTempDir();
  fs.chmodSync(target, 0o700);
  fs.symlinkSync(target, path.join(tmp, `codex-companion-${process.getuid()}`));
  assert.throws(() => resolveFallbackStateRoot({ env: {}, tmpdir: tmp, pluginRoot: makeTempDir() }), /Refusing to use shared state directory/);
});

function failingOp(times, code) {
  const errors = [];
  const op = () => {
    if (errors.length < times) {
      const error = Object.assign(new Error(`${code} #${errors.length + 1}`), { code });
      errors.push(error);
      throw error;
    }
    return "ok";
  };
  return { op, errors };
}

test("retryOnWindows rides out transient EPERM on win32 and rethrows the last error after 20 attempts", () => {
  const recovers = failingOp(19, "EPERM");
  assert.equal(retryOnWindows(recovers.op, ["EPERM", "EBUSY"], { platform: "win32" }), "ok");
  assert.equal(recovers.errors.length, 19);

  const exhausted = failingOp(Infinity, "EPERM");
  assert.throws(
    () => retryOnWindows(exhausted.op, ["EPERM"], { platform: "win32" }),
    (error) => error === exhausted.errors[19]
  );
  assert.equal(exhausted.errors.length, 20);
});

test("retryOnWindows never retries on posix or for codes it was not given", () => {
  const posix = failingOp(1, "EPERM");
  assert.throws(() => retryOnWindows(posix.op, ["EPERM"], { platform: "linux" }), (error) => error === posix.errors[0]);
  assert.equal(posix.errors.length, 1);

  const gone = failingOp(1, "ENOENT");
  assert.throws(() => retryOnWindows(gone.op, ["EPERM", "EBUSY"], { platform: "win32" }), (error) => error === gone.errors[0]);
  assert.equal(gone.errors.length, 1);
});

test("fallback state root on Windows lives under %LOCALAPPDATA%, else under tmpdir", () => {
  const tmp = makeTempDir();
  const local = makeTempDir();
  const pluginRoot = makeTempDir();
  const root = resolveFallbackStateRoot({ env: { LOCALAPPDATA: local }, platform: "win32", tmpdir: tmp, uid: null, pluginRoot });
  assert.ok(root.startsWith(path.join(local, "codex-companion") + path.sep), root);

  const noLocal = resolveFallbackStateRoot({ env: {}, platform: "win32", tmpdir: tmp, uid: null, pluginRoot });
  assert.ok(noLocal.startsWith(path.join(tmp, "codex-companion-user") + path.sep), noLocal);
});

function captureStderr(fn) {
  const lines = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    return { value: fn(), lines };
  } finally {
    process.stderr.write = original;
  }
}

test("fallback state root on Windows keeps an existing tmpdir root until the new one exists, with one notice", () => {
  const tmp = makeTempDir();
  const local = makeTempDir();
  const pluginRoot = makeTempDir();
  const options = { env: { LOCALAPPDATA: local }, platform: "win32", tmpdir: tmp, uid: null, pluginRoot };
  const legacy = resolveFallbackStateRoot({ ...options, env: {} });
  fs.mkdirSync(legacy, { recursive: true });

  const first = captureStderr(() => resolveFallbackStateRoot(options));
  assert.equal(first.value, legacy);
  assert.equal(first.lines.length, 1);
  assert.ok(first.lines[0].includes(legacy), first.lines[0]);
  assert.equal(fs.existsSync(path.join(local, "codex-companion")), false, "nothing is migrated or created");

  const again = captureStderr(() => resolveFallbackStateRoot(options));
  assert.equal(again.value, legacy);
  assert.deepEqual(again.lines, [], "the notice is printed once per process");

  const newRoot = path.join(local, "codex-companion", path.basename(legacy));
  fs.mkdirSync(newRoot, { recursive: true });
  const moved = captureStderr(() => resolveFallbackStateRoot(options));
  assert.equal(moved.value, newRoot, "once the new root exists it wins");
  assert.deepEqual(moved.lines, []);
});
