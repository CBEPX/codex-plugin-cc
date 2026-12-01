import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { collectReviewContext, detectDefaultBranch, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.claude\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext skips broken untracked symlinks instead of crashing", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link/);
  assert.match(context.content, /skipped: broken symlink or unreadable file/i);
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 128 });

  assert.equal(context.fileCount, 1);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(context.diffBytes > 128);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

function baseRefRepo() {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["tag", "v1"], { cwd });
  run("git", ["tag", "-a", "-m", "a", "va"], { cwd });
  run("git", ["update-ref", "refs/remotes/origin/main", "main"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  return cwd;
}

const baseNotFound = (ref) =>
  `Base ref "${ref}" not found in this repository; pass a branch, tag or commit that resolves locally (git fetch it first for a remote ref).`;

test("resolveReviewTarget refuses an explicit base that is not a local commit (#653)", () => {
  const cwd = baseRefRepo();
  const tree = run("git", ["rev-parse", "HEAD^{tree}"], { cwd }).stdout.trim();
  for (const ref of ["nope", tree, "-x", "--output=/tmp/owned", "^main", ""]) {
    assert.throws(() => resolveReviewTarget(cwd, { base: ref }), { message: baseNotFound(ref) }, ref);
  }
});

test("resolveReviewTarget accepts a branch, tag, sha and remote-tracking base", () => {
  const cwd = baseRefRepo();
  const sha = run("git", ["rev-parse", "main"], { cwd }).stdout.trim();
  for (const ref of ["main", "v1", "va", sha, "origin/main"]) {
    assert.deepEqual(resolveReviewTarget(cwd, { base: ref }), { mode: "branch", label: `branch diff against ${ref}`, baseRef: ref, explicit: true }, ref);
  }
});

// origin/HEAD points at `head`; `main` is committed, mirrored as origin/main, optionally deleted
// locally, and the checkout sits on a feature branch one commit ahead.
function originHeadRepo({ head = "main", keepLocalMain = true } = {}) {
  const cwd = baseRefRepo();
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${head}`], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["commit", "-am", "feature"], { cwd });
  if (!keepLocalMain) {
    run("git", ["branch", "-D", "main"], { cwd });
  }
  return cwd;
}

test("detectDefaultBranch returns the origin/HEAD branch when it exists locally (#653)", () => {
  assert.equal(detectDefaultBranch(originHeadRepo()), "main");
});

test("detectDefaultBranch returns origin/<name> when the origin/HEAD branch exists only as a remote-tracking ref (#653)", () => {
  assert.equal(detectDefaultBranch(originHeadRepo({ keepLocalMain: false })), "origin/main");
});

test("detectDefaultBranch falls through to the candidates when the origin/HEAD branch resolves nowhere (#653)", () => {
  const cwd = originHeadRepo({ head: "gone" });
  run("git", ["branch", "master", "main"], { cwd });
  run("git", ["branch", "-D", "main"], { cwd });
  run("git", ["update-ref", "-d", "refs/remotes/origin/main"], { cwd });
  assert.equal(detectDefaultBranch(cwd), "master");
});

test("resolveReviewTarget uses a base that resolves locally when origin/HEAD names a remote-only branch (#653)", () => {
  const cwd = originHeadRepo({ keepLocalMain: false });
  const target = resolveReviewTarget(cwd, {});
  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "origin/main");
  assert.equal(run("git", ["merge-base", "HEAD", target.baseRef], { cwd }).status, 0);
});

test("collectReviewContext caps aggregate untracked content in both modes and counts what it left out (#405)", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const body = `${"x".repeat(99)}\n`.repeat(200); // 20,000 bytes of text, under the 24 KiB per-file limit
  for (let index = 0; index < 300; index += 1) {
    fs.writeFileSync(path.join(cwd, `untracked-${String(index).padStart(3, "0")}.txt`), body);
  }
  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const header = "## Untracked Files\n\n";
  const notice = /\n\((\d+) untracked file\(s\) omitted: aggregate untracked content exceeds the 262144 byte limit; see Git Status for the full list and inspect them directly\.\)\n/;

  for (const includeDiff of [false, true]) {
    const context = collectReviewContext(cwd, target, { includeDiff });
    const mode = context.inputMode;
    const section = context.content.slice(context.content.indexOf(header));
    const match = notice.exec(section);
    assert.ok(match, `${mode}: omission notice missing`);
    const inlined = section.slice(header.length, match.index - 1);
    assert.ok(Buffer.byteLength(inlined, "utf8") <= 262144, `${mode}: ${Buffer.byteLength(inlined, "utf8")} bytes inlined`);
    const kept = (inlined.match(/^### /gm) ?? []).length;
    assert.ok(kept > 0, `${mode}: some files still inlined`);
    assert.equal(kept + Number(match[1]), 300, `${mode}: every file is inlined or counted`);
    assert.match(context.content, /untracked-299\.txt/, `${mode}: Git Status still lists every file`);
  }
});

// Ported from cc-plugin-codex tests/git.test.mjs:85, with the target outside the repository.
// No win32 skip: the broken-symlink test above already creates symlinks on windows-latest.
test("collectReviewContext never inlines an untracked symlink's target, even outside the repository", () => {
  const outside = makeTempDir();
  fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE_SECRET_MARKER\n");
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(cwd, "outside-link"));

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  for (const includeDiff of [false, true]) {
    const context = collectReviewContext(cwd, target, { includeDiff });
    assert.doesNotMatch(context.content, /OUTSIDE_SECRET_MARKER/, `${context.inputMode}: the link target leaked into the prompt`);
    assert.match(context.content, /### outside-link\n\(skipped: symlink\)/, context.inputMode);
  }
});

// `includeDiff: true` overrides the probe's decision: it stands in for a diff
// that measured small and grew before collection. The collection read itself
// must stay within the cap and fall back to self-collect, never throw ENOBUFS.
test("collectReviewContext falls back to self-collect when the inline diff read outgrows the cap", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);
  const working = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), { includeDiff: true, maxInlineDiffBytes: 128 });
  run("git", ["checkout", "-b", "feature/grow"], { cwd });
  run("git", ["commit", "-am", "grow"], { cwd });
  const branch = collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "main" }), { includeDiff: true, maxInlineDiffBytes: 128 });
  for (const context of [working, branch]) {
    const mode = context.target.mode;
    assert.equal(context.inputMode, "self-collect", mode);
    assert.match(context.collectionGuidance, /lightweight summary/i, mode);
    assert.doesNotMatch(context.content, /xxx/, mode);
    assert.match(context.content, /## Changed Files/, mode);
  }
});


test("working-tree context preserves unicode file names and the empty index column", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "old");
  assert.equal(run("git", ["add", "app.js"], { cwd }).status, 0);
  assert.equal(run("git", ["commit", "-m", "init"], { cwd }).status, 0);
  fs.writeFileSync(path.join(cwd, "app.js"), "new");
  fs.writeFileSync(path.join(cwd, "caf\u00e9.js"), "export const cafe = 1;");
  const context = collectReviewContext(cwd, { mode: "working-tree" }, { includeDiff: true });
  assert.match(context.content, /^ M app\.js$/m);
  assert.ok(context.changedFiles.includes("caf\u00e9.js"));
  assert.match(context.content, /export const cafe = 1;/);
});

test("branch context pins revisions and tells the reviewer how to read the pinned files", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "old");
  assert.equal(run("git", ["add", "app.js"], { cwd }).status, 0);
  assert.equal(run("git", ["commit", "-m", "init"], { cwd }).status, 0);
  const base = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  assert.equal(run("git", ["checkout", "-b", "feature/test"], { cwd }).status, 0);
  fs.writeFileSync(path.join(cwd, "app.js"), "new");
  assert.equal(run("git", ["commit", "-am", "change"], { cwd }).status, 0);
  const head = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { base }), { includeDiff: false });
  assert.equal(context.comparison.commitRange, `${base}..${head}`);
  assert.equal(context.comparison.reviewRange, `${base}...${head}`);
  assert.ok(context.collectionGuidance.includes(`git show ${head}:<path>`));
});
