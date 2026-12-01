import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import {
  FAKE_RESOLVED_SETTINGS,
  initGitRepo,
  IS_WIN,
  jobDiagnostics,
  killJobWorkerAfter,
  makeTempDir,
  readJobRecord,
  readStateIndex,
  run,
  SCRIPT,
  seededRepo,
  SESSION_HOOK
} from "./helpers.mjs";
import { resolveJobRequestFile, resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";

const REVIEW_FOCUS_NOTICE = "Focus text given: running the adversarial reviewer (the built-in reviewer accepts no instructions).";

// The job index as the companion left it, or [] when no command wrote one.
function reviewJobsInIndex(repo) {
  const stateFile = path.join(resolveStateDir(repo), "state.json");
  return fs.existsSync(stateFile) ? readStateIndex(repo).jobs : [];
}

// A codex on PATH whose `--version` fails, so getCodexAvailability reports it
// unavailable. The .cmd shim of the fake stays, so this works on Windows too.
function installBrokenCodex(binDir) {
  installFakeCodex(binDir);
  fs.writeFileSync(path.join(binDir, IS_WIN ? "codex.cjs" : "codex"), "#!/usr/bin/env node\nprocess.exit(1);\n");
}


function sessionEnd(repo, env) {
  return run(process.execPath, [SESSION_HOOK, "SessionEnd"], { cwd: repo, env, input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo }) });
}

// Waits for a detached review to finish; a failure prints the record and the log tail.
function waitCompleted(repo, jobId, env) {
  const waited = run(process.execPath, [SCRIPT, "status", jobId, "--wait", "--timeout-ms", "30000", "--json"], { cwd: repo, env });
  assert.equal(waited.status, 0, `${waited.stderr}\n${jobDiagnostics(repo, jobId)}`);
  assert.equal(JSON.parse(waited.stdout).job.status, "completed", jobDiagnostics(repo, jobId));
  return readJobRecord(repo, jobId);
}

test("review renders a no-findings result from app-server review/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run(process.execPath, [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Reviewed uncommitted changes/);
  assert.match(result.stdout, /No material issues found/);
  assert.deepEqual(readJobRecord(repo).resolved, FAKE_RESOLVED_SETTINGS);
  const record = readJobRecord(repo);
  assert.deepEqual([record.kind, record.title, record.focusText], ["review", "Codex Review", null], "every review record carries focusText");
});

test("review accepts the quoted raw argument style for built-in base-branch review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run(process.execPath, [SCRIPT, "review", "--base main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Reviewed changes against main/);
  assert.match(result.stdout, /No material issues found/);
});

test("adversarial review renders structured findings over app-server turn/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run(process.execPath, [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Missing empty-state guard/);
  assert.deepEqual(readJobRecord(repo).resolved, FAKE_RESOLVED_SETTINGS);
});

test("adversarial review accepts the same base-branch targeting as review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run(process.execPath, [SCRIPT, "adversarial-review", "--base", "main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Branch review against main|against main/i);
  assert.match(result.stdout, /Missing empty-state guard/);
});

test("adversarial review asks Codex to inspect larger diffs itself", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(repo, "src", name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "src/a.js", "src/b.js", "src/c.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "a.js"), 'export const value = "PROMPT_SELF_COLLECT_A";\n');
  fs.writeFileSync(path.join(repo, "src", "b.js"), 'export const value = "PROMPT_SELF_COLLECT_B";\n');
  fs.writeFileSync(path.join(repo, "src", "c.js"), 'export const value = "PROMPT_SELF_COLLECT_C";\n');

  const result = run(process.execPath, [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.match(state.lastTurnStart.prompt, /lightweight summary/i);
  assert.match(state.lastTurnStart.prompt, /read-only git commands/i);
  assert.doesNotMatch(state.lastTurnStart.prompt, /PROMPT_SELF_COLLECT_[ABC]/);
});

test("review includes reasoning output when the app server returns it", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run(process.execPath, [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reasoning:/);
  assert.match(result.stdout, /Reviewed the changed files and checked the likely regression paths first|Reviewed the changed files and checked the likely regression paths/i);
});

test("review logs reasoning summaries and review output to the job log", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run(process.execPath, [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const state = readStateIndex(repo);
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Reasoning summary/);
  assert.match(log, /Reviewed the changed files and checked the likely regression paths/);
  assert.match(log, /Review output/);
  assert.match(log, /Reviewed uncommitted changes\./);
});

test("review resolves model aliases the same way task does", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run(process.execPath, [SCRIPT, "review", "--model", "spark"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastThreadStart.model, "gpt-5.3-codex-spark");
});

test("adversarial review resolves model aliases the same way task does", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run(process.execPath, [SCRIPT, "adversarial-review", "--model", "spark"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastThreadStart.model, "gpt-5.3-codex-spark");
});

test("review with focus text runs the adversarial reviewer and says so first", () => {
  const repo = seededRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);

  const result = run(process.execPath, [SCRIPT, "review", "--scope working-tree focus on auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[0], REVIEW_FOCUS_NOTICE);
  assert.match(result.stdout, /# Codex Adversarial Review/);
  assert.match(result.stdout, /Missing empty-state guard/);
  const prompt = JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart.prompt;
  assert.match(prompt, /adversarial software review/);
  assert.match(prompt, /focus on auth/);
  const record = readJobRecord(repo);
  assert.deepEqual(
    [record.kind, record.title, record.jobClass, record.focusText],
    ["adversarial-review", "Codex Adversarial Review", "review", "focus on auth"]
  );
  assert.ok(record.rendered.startsWith(`${REVIEW_FOCUS_NOTICE}\n\n# Codex Adversarial Review`), record.rendered);
  assert.equal(record.result.notice, REVIEW_FOCUS_NOTICE);
  assert.ok(fs.readFileSync(record.logFile, "utf8").includes(REVIEW_FOCUS_NOTICE), "the notice is in the job log");

  const json = run(process.execPath, [SCRIPT, "review", "--json", "tighten", "the", "auth", "checks"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(json.status, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.review, "Adversarial Review");
  assert.equal(payload.notice, REVIEW_FOCUS_NOTICE);
  assert.equal(readJobRecord(repo).focusText, "tighten the auth checks");
});

test("review rejects staged-only scope because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run(process.execPath, [SCRIPT, "review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("adversarial review rejects staged-only scope to match review target selection", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run(process.execPath, [SCRIPT, "adversarial-review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("review --background returns the queued job at once and a detached worker finishes it", { timeout: 90_000 }, (t) => {
  const repo = seededRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  const env = buildEnv(binDir);
  t.after(() => sessionEnd(repo, env));

  const launched = run(process.execPath, [SCRIPT, "review", "--background", "--json", "--config", "model_provider=ollama"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const queued = JSON.parse(launched.stdout);
  killJobWorkerAfter(t, repo, queued.jobId);
  assert.deepEqual(Object.keys(queued).sort(), ["jobId", "logFile", "status", "summary", "title"]);
  assert.deepEqual([queued.status, queued.title], ["queued", "Codex Review"]);
  assert.match(queued.jobId, /^review-/);

  const stored = waitCompleted(repo, queued.jobId, env);
  assert.deepEqual([stored.background, stored.jobClass, stored.kind, stored.focusText], [true, "review", "review", null]);
  assert.deepEqual(stored.request.config, { model_provider: "[redacted]" });
  assert.deepEqual([stored.request.reviewName, stored.request.notice], ["Review", null]);
  assert.equal(fs.existsSync(resolveJobRequestFile(repo, queued.jobId)), false, "the worker consumed its request file");
  assert.equal(stored.result.result, null, "the built-in #679 shape");
  assert.equal(typeof stored.result.parseError, "string");
  assert.match(stored.rendered, /Reviewed uncommitted changes/);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).lastThreadStart.config.model_provider, "ollama", "the worker got the unredacted --config value");

  const text = run(process.execPath, [SCRIPT, "adversarial-review", "--background"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  const line = /^Codex Adversarial Review started in the background as (review-\S+)\. Check \/codex:status \1 for progress\.\n$/.exec(text.stdout);
  assert.ok(line, text.stdout);
  killJobWorkerAfter(t, repo, line[1]);
  assert.equal(waitCompleted(repo, line[1], env).kind, "adversarial-review");
});

test("review forwards model, review_model, effort and config overrides into thread/start config", () => {
  const repo = seededRepo();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  fs.writeFileSync(path.join(repo, "README.md"), "hello world\n");

  const result = run(
    process.execPath,
    [SCRIPT, "review", "--wait", "--model", "sol", "--effort", "max", "--config", "model_provider=ollama", "--config", "foo.bar=3"],
    { cwd: repo, env: buildEnv(binDir) }
  );

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.deepEqual(fakeState.lastThreadStart.config, {
    model_provider: "ollama",
    "foo.bar": 3,
    model: "gpt-6-sol",
    review_model: "gpt-6-sol",
    model_reasoning_effort: "max"
  });
});

test("review accepts slash-command style single-string arguments", () => {
  const repo = seededRepo();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  fs.writeFileSync(path.join(repo, "README.md"), "hello world\n");

  const result = run(process.execPath, [SCRIPT, "review", "--wait --effort xhigh --config model_provider=ollama"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.deepEqual(fakeState.lastThreadStart.config, { model_provider: "ollama", model_reasoning_effort: "xhigh" });
});

// A repo on `feature` one commit ahead of `main`, clean, for `--base main`.
function featureBranchRepo() {
  const repo = seededRepo();
  run("git", ["checkout", "-b", "feature"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello feature\n");
  run("git", ["commit", "-am", "feature"], { cwd: repo });
  return repo;
}

function focusLine(prompt) {
  return prompt.slice(prompt.indexOf("User focus:"), prompt.indexOf("</task>"));
}

test("adversarial-review --args-stdin passes the focus text verbatim (#714)", () => {
  const repo = featureBranchRepo();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);

  const result = run(process.execPath, [SCRIPT, "adversarial-review", "--args-stdin"], {
    cwd: repo,
    env: buildEnv(binDir),
    input: "--base main don't mangle \"this\"\nline 2\n"
  });

  assert.equal(result.status, 0, result.stderr);
  const prompt = JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart.prompt;
  assert.ok(prompt.includes("Target: branch diff against main\n"), "the flags before the focus still apply");
  assert.ok(prompt.includes("User focus: don't mangle \"this\"\nline 2\n</task>"), focusLine(prompt));
});

test("adversarial-review --args-stdin keeps a focus-only heredoc in one piece and takes -- as the end of flags", () => {
  const repo = featureBranchRepo();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);

  // One token after splitting: normalizeArgv must not re-split it.
  const only = run(process.execPath, [SCRIPT, "adversarial-review", "--args-stdin"], { cwd: repo, env: buildEnv(binDir), input: "don't stop\n" });
  assert.equal(only.status, 0, only.stderr);
  let turn = JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart;
  assert.ok(turn.prompt.includes("User focus: don't stop\n</task>"), focusLine(turn.prompt));

  const dashed = run(process.execPath, [SCRIPT, "adversarial-review", "--args-stdin"], { cwd: repo, env: buildEnv(binDir), input: "-- --model is wrong\n" });
  assert.equal(dashed.status, 0, dashed.stderr);
  turn = JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart;
  assert.ok(turn.prompt.includes("User focus: --model is wrong\n</task>"), focusLine(turn.prompt));
  assert.equal(turn.model, null, "--model after -- is focus text, not a flag");
});

test("adversarial-review --args-stdin accepts a bullet-led focus", () => {
  const repo = featureBranchRepo();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);

  const result = run(process.execPath, [SCRIPT, "adversarial-review", "--args-stdin"], {
    cwd: repo,
    env: buildEnv(binDir),
    input: "- check auth\n- check races\n"
  });

  assert.equal(result.status, 0, result.stderr);
  const prompt = JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart.prompt;
  assert.ok(prompt.includes("User focus: - check auth\n- check races\n</task>"), focusLine(prompt));
});

test("review --args-stdin with flags only still runs the built-in reviewer", () => {
  const repo = featureBranchRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run(process.execPath, [SCRIPT, "review", "--args-stdin"], { cwd: repo, env: buildEnv(binDir), input: "--base main\n" });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reviewed changes against main/);
});

test("review and adversarial-review refuse an unresolvable --base before any job or Codex start (#653)", () => {
  for (const command of ["review", "adversarial-review"]) {
    for (const ref of ["nope", "-x", "^main"]) {
      const repo = seededRepo();
      const binDir = makeTempDir();
      installFakeCodex(binDir);
      fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
      const label = `${command} --base ${ref}`;

      const result = run(process.execPath, [SCRIPT, command, "--base", ref], { cwd: repo, env: buildEnv(binDir) });

      assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
      assert.ok(
        result.stderr.includes(`Base ref "${ref}" not found in this repository; pass a branch, tag or commit that resolves locally (git fetch it first for a remote ref).`),
        `${label}: ${result.stderr}`
      );
      // Failing before the job means no state was written at all.
      const indexPath = path.join(resolveStateDir(repo), "state.json");
      assert.deepEqual(fs.existsSync(indexPath) ? readStateIndex(repo).jobs : [], [], `${label}: no job record`);
      // The fake bumps appServerStarts on every `codex app-server` launch (fake-codex-fixture.mjs:288).
      const fakeStatePath = path.join(binDir, "fake-codex-state.json");
      const starts = fs.existsSync(fakeStatePath) ? JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).appServerStarts : 0;
      assert.equal(starts, 0, `${label}: no app-server start`);
    }
  }
});

// A reply that parses but is not a review object is a parse failure at the
// caller (#583): --json gives result null and the shape error, and the text
// output shows the raw message. The review exits 1.
test("adversarial-review reports a parsed non-review reply as an invalid review shape (#583)", () => {
  const rows = [
    ["bare {}", "{}", "Invalid review shape: Missing string `verdict`."],
    ["fenced []", "```json\n[]\n```", "Invalid review shape: Expected a top-level JSON object."]
  ];
  for (const [label, answer, parseError] of rows) {
    const repo = seededRepo();
    const binDir = makeTempDir();
    installFakeCodex(binDir);
    fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
    const env = buildEnv(binDir, { FAKE_CODEX_REVIEW_ANSWER_TEXT: answer });

    const json = run(process.execPath, [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
    assert.equal(json.status, 1, `${label}: ${json.stderr}`);
    const payload = JSON.parse(json.stdout);
    assert.ok(payload.threadId);
    assert.equal(payload.result, null, label);
    assert.equal(payload.parseError, parseError, label);
    assert.equal(payload.rawOutput, answer, label);

    const text = run(process.execPath, [SCRIPT, "adversarial-review"], { cwd: repo, env });
    assert.equal(text.status, 1, `${label}: ${text.stderr}`);
    assert.ok(text.stdout.includes("Codex did not return valid structured JSON."), `${label}: ${text.stdout}`);
    assert.ok(text.stdout.includes(`- Parse error: ${parseError}`), `${label}: ${text.stdout}`);
    assert.ok(text.stdout.includes("Raw final message:\n\n```text\n" + answer + "\n```"), `${label}: ${text.stdout}`);
  }
});

test("review and adversarial-review persist named threads that --resume-last never picks (#529)", () => {
  const repo = seededRepo();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const env = buildEnv(binDir);
  const lastThread = () => {
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return { start: state.lastThreadStart, thread: state.threads.find((entry) => entry.id === state.lastThreadStart.threadId) };
  };

  const review = run(process.execPath, [SCRIPT, "review"], { cwd: repo, env });
  assert.equal(review.status, 0, review.stderr);
  let { start, thread } = lastThread();
  assert.equal(start.ephemeral, false, "built-in review thread persists");
  assert.equal(thread.name, "Codex Companion Review: working tree diff");

  const adversarial = run(process.execPath, [SCRIPT, "adversarial-review", "check auth"], { cwd: repo, env });
  assert.equal(adversarial.status, 0, adversarial.stderr);
  ({ start, thread } = lastThread());
  assert.equal(start.ephemeral, false, "adversarial review thread persists");
  assert.equal(thread.name, "Codex Companion Adversarial Review: check auth");

  // No session id in tests (test-env.mjs), so --resume-last falls through to findLatestTaskThread.
  const resume = run(process.execPath, [SCRIPT, "task", "--resume-last", "follow up"], { cwd: repo, env });
  assert.notEqual(resume.status, 0, resume.stdout);
  assert.match(resume.stderr, /No previous Codex task thread was found for this repository\./);
});

test("review and adversarial-review refuse --wait with --background before anything else", () => {
  const repo = seededRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  for (const command of ["review", "adversarial-review"]) {
    // --effort bogus would fail step 2: the flag conflict is step 1.
    const result = run(process.execPath, [SCRIPT, command, "--wait", "--background", "--effort", "bogus"], {
      cwd: repo,
      env: buildEnv(binDir)
    });
    assert.equal(result.status, 1, `${command}: ${result.stdout}`);
    assert.match(result.stderr, /Choose either --wait or --background\./, command);
  }
  assert.deepEqual(reviewJobsInIndex(repo), []);
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")), false, "no app-server was started");
});

test("review checks the target, then Codex, before it records a job", () => {
  const repo = seededRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const binDir = makeTempDir();
  installBrokenCodex(binDir);
  for (const command of ["review", "adversarial-review"]) {
    const scope = run(process.execPath, [SCRIPT, command, "--scope", "staged"], { cwd: repo, env: buildEnv(binDir) });
    assert.equal(scope.status, 1, command);
    assert.match(scope.stderr, /Unsupported review scope "staged"/, `${command}: the target is checked before Codex`);
    const missing = run(process.execPath, [SCRIPT, command], { cwd: repo, env: buildEnv(binDir) });
    assert.equal(missing.status, 1, command);
    assert.match(missing.stderr, /Codex CLI is not installed or is missing required runtime support/, command);
  }
  assert.deepEqual(reviewJobsInIndex(repo), [], "no failed record is left behind");
});

test("review --json marks the built-in reviewer's prose as unstructured, and result prints the rendered review", () => {
  const repo = seededRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const reviewed = run(process.execPath, [SCRIPT, "review", "--json"], { cwd: repo, env: buildEnv(binDir) });

  assert.equal(reviewed.status, 0, reviewed.stderr);
  const payload = JSON.parse(reviewed.stdout);
  assert.equal(payload.result, null);
  assert.match(payload.rawOutput, /Reviewed uncommitted changes\.\nNo material issues found\./);
  assert.equal(
    payload.parseError,
    "The built-in reviewer returns prose, not the review-output schema; use adversarial-review (or /codex:review with focus text) for structured findings."
  );
  const { id } = readJobRecord(repo);
  const shown = run(process.execPath, [SCRIPT, "result", id], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.startsWith("# Codex Review\n\nTarget: working tree diff\n\nReviewed uncommitted changes."), shown.stdout);
});

test("adversarial-review reports a bare null reply as an invalid review shape (#583)", () => {
  const repo = seededRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const env = buildEnv(binDir, { FAKE_CODEX_REVIEW_ANSWER_TEXT: "null" });

  const json = run(process.execPath, [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

  assert.equal(json.status, 1, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.result, null);
  assert.equal(payload.parseError, "Invalid review shape: Expected a top-level JSON object.");
  assert.equal(payload.rawOutput, "null");
});

test("review --background with focus text queues the adversarial reviewer behind the notice", { timeout: 90_000 }, (t) => {
  const repo = seededRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  const env = buildEnv(binDir);
  t.after(() => sessionEnd(repo, env));

  const launched = run(process.execPath, [SCRIPT, "review", "--background", "--json", "check", "the", "retry", "path"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const queued = JSON.parse(launched.stdout);
  killJobWorkerAfter(t, repo, queued.jobId);
  assert.deepEqual(Object.keys(queued).sort(), ["jobId", "logFile", "notice", "status", "summary", "title"]);
  assert.deepEqual([queued.notice, queued.title], [REVIEW_FOCUS_NOTICE, "Codex Adversarial Review"]);
  const stored = waitCompleted(repo, queued.jobId, env);
  assert.deepEqual(
    [stored.kind, stored.focusText, stored.request.focusText, stored.request.notice, stored.request.reviewName],
    ["adversarial-review", "check the retry path", "check the retry path", REVIEW_FOCUS_NOTICE, "Adversarial Review"]
  );
  assert.ok(stored.rendered.startsWith(`${REVIEW_FOCUS_NOTICE}\n\n# Codex Adversarial Review`), stored.rendered);
  assert.ok(fs.readFileSync(stored.logFile, "utf8").includes(REVIEW_FOCUS_NOTICE), "the worker logged the notice");
  assert.match(JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart.prompt, /check the retry path/);

  const text = run(process.execPath, [SCRIPT, "review", "--background", "second", "pass"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  const [first, second, rest] = text.stdout.split("\n");
  assert.equal(first, REVIEW_FOCUS_NOTICE);
  const line = /^Codex Adversarial Review started in the background as (review-\S+)\. Check \/codex:status \1 for progress\.$/.exec(second);
  assert.ok(line && rest === "", text.stdout);
  killJobWorkerAfter(t, repo, line[1]);
  waitCompleted(repo, line[1], env);
});

// findLatestResumableTaskJob keeps jobClass "task" only, and a review thread's
// name never starts with "Codex Companion Task": neither a tracked review job nor
// its persisted thread may be what `task --resume-last` continues.
test("a background review is never a resume candidate for task --resume-last", { timeout: 90_000 }, (t) => {
  const repo = seededRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-review" };
  t.after(() => sessionEnd(repo, env));

  const launched = run(process.execPath, [SCRIPT, "review", "--background", "--json"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  killJobWorkerAfter(t, repo, jobId);
  assert.ok(waitCompleted(repo, jobId, env).threadId, "the review recorded its thread");

  const candidate = run(process.execPath, [SCRIPT, "task-resume-candidate", "--json"], { cwd: repo, env });
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout).available, false);
  // With a session: the tracked-job list. Without one: the thread-name lookup.
  for (const resumeEnv of [env, buildEnv(binDir)]) {
    const resume = run(process.execPath, [SCRIPT, "task", "--resume-last", "follow up"], { cwd: repo, env: resumeEnv });
    assert.equal(resume.status, 1, resume.stdout);
    assert.match(resume.stderr, /No previous Codex task thread was found for this repository\./);
  }
});

test("usage shows focus text on review", () => {
  const help = run(process.execPath, [SCRIPT, "help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /codex-companion\.mjs review \[--wait\|--background\] .*\[--config key=value\]\.\.\. \[focus text\]\n/);
});

// The companion side of the command files' mode rule: a mode word after the first
// focus word is focus (#547, verbatim tail #714), so nothing detaches.
test("--background inside the focus text is focus, not a mode flag", () => {
  const repo = seededRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);

  const result = run(process.execPath, [SCRIPT, "adversarial-review", "--args-stdin"], { cwd: repo, env: buildEnv(binDir), input: "investigate --background handling\n" });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Missing empty-state guard/, "the review ran in the foreground");
  const record = readJobRecord(repo);
  assert.deepEqual([record.status, record.background, record.focusText], ["completed", undefined, "investigate --background handling"]);
  assert.match(JSON.parse(fs.readFileSync(statePath, "utf8")).lastTurnStart.prompt, /investigate --background handling/);
});
