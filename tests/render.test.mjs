import test from "node:test";
import assert from "node:assert/strict";

import { looksLikeVerificationCommand, renderJobStatusReport, renderReviewResult, renderStoredJobResult, shorten } from "../plugins/codex/scripts/lib/render.mjs";

test("renderReviewResult degrades gracefully when JSON is missing required review fields", () => {
  const output = renderReviewResult(
    {
      parsed: {
        verdict: "approve",
        summary: "Looks fine."
      },
      rawOutput: JSON.stringify({
        verdict: "approve",
        summary: "Looks fine."
      }),
      parseError: null
    },
    {
      reviewLabel: "Adversarial Review",
      targetLabel: "working tree diff"
    }
  );

  assert.match(output, /Codex returned JSON with an unexpected review shape\./);
  assert.match(output, /Missing array `findings`\./);
  assert.match(output, /Raw final message:/);
});

test("renderStoredJobResult prefers rendered output for structured review jobs", () => {
  const output = renderStoredJobResult(
    {
      id: "review-123",
      status: "completed",
      title: "Codex Adversarial Review",
      jobClass: "review",
      threadId: "thr_123"
    },
    {
      threadId: "thr_123",
      rendered: "# Codex Adversarial Review\n\nTarget: working tree diff\nVerdict: needs-attention\n",
      result: {
        result: {
          verdict: "needs-attention",
          summary: "One issue.",
          findings: [],
          next_steps: []
        },
        rawOutput:
          '{"verdict":"needs-attention","summary":"One issue.","findings":[],"next_steps":[]}'
      }
    }
  );

  assert.match(output, /^# Codex Adversarial Review/);
  assert.doesNotMatch(output, /^\{/);
  assert.match(output, /Codex session ID: thr_123/);
  assert.match(output, /Resume in Codex: codex resume thr_123/);
});

test("renderJobStatusReport prints Error only for failed jobs whose error adds to the summary", () => {
  const base = { id: "task-1", status: "failed", kindLabel: "rescue", title: "Codex Task" };
  const duplicate = renderJobStatusReport({ ...base, summary: "Quota exhausted", errorMessage: " Quota exhausted\n" });
  assert.doesNotMatch(duplicate, /Error:/);
  const distinct = renderJobStatusReport({ ...base, summary: "Codex Task failed.", errorMessage: "Quota exhausted" });
  assert.match(distinct, /^ {2}Error: Quota exhausted$/m);
  const completed = renderJobStatusReport({ ...base, status: "completed", summary: "Done", errorMessage: "stale" });
  assert.doesNotMatch(completed, /Error:/);
});

test("shorten: collapses whitespace, truncates with an ellipsis, tolerates null", () => {
  const long = shorten("a".repeat(100), 96);
  assert.equal(long.length, 96);
  assert.ok(long.endsWith("..."));
  assert.equal(shorten(" a \n b ", 96), "a b");
  assert.equal(shorten(null, 96), "");
});

test("looksLikeVerificationCommand: test runners yes, plain shell no", () => {
  for (const command of ["npm test", "pytest -q", "tsc"]) assert.equal(looksLikeVerificationCommand(command), true, command);
  for (const command of ["git status", "ls -la"]) assert.equal(looksLikeVerificationCommand(command), false, command);
});

test("renderJobStatusReport shows a review's focus text on one shortened line after the summary", () => {
  const base = { id: "review-1", status: "completed", kindLabel: "adversarial-review", title: "Codex Adversarial Review", summary: "Adversarial Review working tree diff" };
  const focusText = `check the auth path\n${"x".repeat(200)}`;
  const lines = renderJobStatusReport({ ...base, focusText }).split("\n");
  const focusLine = `  Focus: ${shorten(focusText, 96)}`;
  assert.ok(lines.includes(focusLine), lines.join("\n"));
  assert.equal(lines.indexOf(focusLine), lines.indexOf(`  Summary: ${base.summary}`) + 1);
  assert.doesNotMatch(renderJobStatusReport({ ...base, focusText: null }), /Focus:/);
  assert.doesNotMatch(renderJobStatusReport(base), /Focus:/, "records from before 1.5.0 have no focusText");
});

test("renderStoredJobResult prints a 1.5.0 built-in review's rendered text and a pre-1.5.0 one's bare stdout", () => {
  const job = { id: "review-9", status: "completed", title: "Codex Review", jobClass: "review", threadId: null };
  const rendered = "# Codex Review\n\nTarget: working tree diff\n\nReviewed uncommitted changes.\n";
  const codex = { status: 0, stderr: "", stdout: "Reviewed uncommitted changes." };
  const current = { rendered, result: { review: "Review", codex, result: null, rawOutput: codex.stdout, parseError: "The built-in reviewer returns prose, not the review-output schema; use adversarial-review (or /codex:review with focus text) for structured findings." } };
  assert.equal(renderStoredJobResult(job, current), rendered);
  const legacy = { rendered, result: { review: "Review", codex } };
  assert.equal(renderStoredJobResult(job, legacy), "Reviewed uncommitted changes.\n");
});


test("shorten keeps UTF-16 surrogate pairs intact at the truncation boundary", () => {
  assert.equal(shorten("a\ud83d\ude00 followed by more text", 5), "a...");
});
