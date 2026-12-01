import {
  maybePrintCommandHelp,
  normalizeReasoningEffort,
  normalizeRequestedModel,
  outputCommandResult,
  parseCommandInput,
  parseConfigOverrides,
  parseTimeoutOption,
  resolveCommandCwd,
  resolveCommandWorkspace,
  REVIEW_SCHEMA,
  ROOT_DIR
} from "../lib/cli.mjs";
import { buildReviewThreadName, parseStructuredOutput, readOutputSchema, runAppServerReview, runAppServerTurn } from "../lib/codex.mjs";
import { buildAdversarialCollectionGuidance, collectReviewContext, ensureGitRepository, resolveReviewTarget } from "../lib/git.mjs";
import { loadPromptTemplate, interpolateTemplate } from "../lib/prompts.mjs";
import { renderIncompleteResult, renderNativeReviewResult, renderReviewResult, validateReviewResultShape } from "../lib/render.mjs";
import { createCompanionJob, enqueueBackgroundJob, ensureCodexAvailable, firstMeaningfulLine, renderQueuedLaunch, runForegroundCommand } from "./shared.mjs";

// 75 % of Codex's 1,048,576-character input limit; the rest covers the template
// and the output schema (#405). `length` counts UTF-16 units, never fewer than
// code points, so the check errs on the safe side.
export const MAX_REVIEW_PROMPT_CHARS = 786432;

function truncationMarker(characters) {
  return `[Repository context truncated at ${characters} characters: inspect the target yourself with read-only git commands before finalizing findings.]`;
}

export function buildAdversarialReviewPrompt(context, focusText, onLog = null) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  const variables = {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  };
  const prompt = interpolateTemplate(template, variables);
  if (prompt.length <= MAX_REVIEW_PROMPT_CHARS) {
    return prompt;
  }

  // Over the ceiling: keep whole lines of the context, say where it stops, and
  // have Codex collect the rest itself.
  const content = context.content;
  const selfCollect = { ...variables, REVIEW_COLLECTION_GUIDANCE: buildAdversarialCollectionGuidance({ includeDiff: false, comparison: context.comparison }) };
  const frame = interpolateTemplate(template, { ...selfCollect, REVIEW_INPUT: "" }).length;
  const budget = MAX_REVIEW_PROMPT_CHARS - frame - truncationMarker(content.length).length;
  const cutAt = budget > 0 ? content.lastIndexOf("\n", budget - 1) : -1;
  const kept = content.slice(0, cutAt + 1);
  onLog?.(`Review context truncated to fit the prompt ceiling (${kept.length} of ${content.length} characters).`);
  return interpolateTemplate(template, { ...selfCollect, REVIEW_INPUT: `${kept}${truncationMarker(kept.length)}` });
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

// Rows 3-4 of spec §3.3: focus text on `/codex:review` selects the adversarial
// reviewer, because the built-in reviewer takes a diff target and no instructions.
export const REVIEW_FOCUS_NOTICE = "Focus text given: running the adversarial reviewer (the built-in reviewer accepts no instructions).";

// #679: `exitedReviewMode` carries only a string (lib/codex.mjs `recordItem`), so
// a schema-shaped result would be a guess. The payload says so in the same keys
// the adversarial reviewer fills.
export const BUILTIN_REVIEW_PARSE_ERROR =
  "The built-in reviewer returns prose, not the review-output schema; use adversarial-review (or /codex:review with focus text) for structured findings.";

// Focus text never reaches the built-in reviewer: the handler routes it to the
// adversarial one. What is left to check is that the target maps.
function validateNativeReviewRequest(target) {
  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/codex:review` target is not supported by the built-in reviewer. Retry with `/codex:adversarial-review` for custom targeting.");
  }
  return nativeTarget;
}

export async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  const notice = request.notice ?? null;
  // Goes to the job log (the foreground reporter also echoes it on stderr as
  // `[codex] …`; stdout gets it as the first line of `rendered` below).
  if (notice) {
    request.onProgress?.(notice);
  }
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      effort: request.effort,
      config: request.config,
      turnTimeoutMs: request.turnTimeoutMs,
      threadName: buildReviewThreadName(reviewName, target.label),
      onProgress: request.onProgress
    });
    const failure = result.status === 0 ? null : result.error?.message || result.stderr || "Codex review failed.";
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        errorMessage: failure,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      },
      result: null,
      rawOutput: result.reviewText,
      parseError: BUILTIN_REVIEW_PARSE_ERROR
    };
    const rendered = failure ? renderIncompleteResult("failed", failure, result.reviewText) : renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      resolved: result.resolved,
      appServerExited: result.appServerExited,
      turnCompletionConfirmed: result.turnCompletionConfirmed,
      archiveThreadId: result.archiveThreadId,
      payload,
      rendered,
      errorMessage: failure,
      summary: failure ?? firstMeaningfulLine(result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText, request.onProgress);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    effort: request.effort,
    config: request.config,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    turnTimeoutMs: request.turnTimeoutMs,
    persistThread: true,
    threadName: buildReviewThreadName(reviewName, focusText || context.target.label),
    onProgress: request.onProgress
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.error?.message ?? result.stderr
  }, validateReviewResultShape);
  if (parsed.parseError === null) {
    const validationError = validateReviewResultShape(parsed.parsed);
    if (validationError) {
      parsed.parsed = null;
      parsed.parseError = `Invalid review shape: ${validationError}`;
    }
  }
  const runtimeFailure = result.status === 0 ? null : result.error?.message || result.stderr || "Codex review failed.";
  const failure = runtimeFailure ?? parsed.parseError;
  const payload = {
    review: reviewName,
    ...(notice ? { notice } : {}),
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      errorMessage: failure,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: runtimeFailure ? null : parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: failure ? 1 : 0,
    threadId: result.threadId,
    turnId: result.turnId,
    resolved: result.resolved,
    appServerExited: result.appServerExited,
    turnCompletionConfirmed: result.turnCompletionConfirmed,
    archiveThreadId: result.archiveThreadId,
    payload,
    rendered: prependNotice(
      runtimeFailure ? renderIncompleteResult("failed", runtimeFailure, parsed.rawOutput) : renderReviewResult(parsed, {
        reviewLabel: reviewName,
        targetLabel: context.target.label,
        reasoningSummary: result.reasoningSummary
      }),
      notice
    ),
    errorMessage: failure,
    summary: failure ?? parsed.parsed?.summary ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}

function prependNotice(rendered, notice) {
  return notice ? `${notice}\n\n${rendered}` : rendered;
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

// One option table for `review` and `adversarial-review`. main hands it to
// applyArgsStdin so `--args-stdin` knows which flags take a value before the
// verbatim focus (#714). Text after the first positional is focus even when
// it looks like a flag (#547).
export const REVIEW_ARG_SPEC = {
  valueOptions: ["base", "scope", "model", "effort", "cwd", "turn-timeout-ms"],
  booleanOptions: ["json", "background", "wait"],
  repeatableOptions: ["config"],
  stopAtFirstPositional: true,
  aliasMap: { m: "model" }
};

export async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, REVIEW_ARG_SPEC);
  if (maybePrintCommandHelp(options)) {
    return;
  }

  // Spec §3.3 Dispatch: everything is validated before any job record, request
  // file or codex start, in this order.
  // 1. flag conflict
  if (options.wait && options.background) {
    throw new Error("Choose either --wait or --background.");
  }
  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  // Validate flags and target before resolving aliases through Codex.
  const configOverrides = parseConfigOverrides(options.config);
  const turnTimeoutMs = parseTimeoutOption(options["turn-timeout-ms"], "--turn-timeout-ms");
  const target = resolveReviewTarget(cwd, { base: options.base, scope: options.scope });
  const focusText = positionals.join(" ").trim();
  const reviewName = config.reviewName === "Review" && focusText ? "Adversarial Review" : config.reviewName;
  const notice = reviewName === config.reviewName ? null : REVIEW_FOCUS_NOTICE;
  if (reviewName === "Review") {
    validateNativeReviewRequest(target);
  }

  ensureCodexAvailable(cwd);
  const model = await normalizeRequestedModel(options.model, reviewName === "Review" ? cwd : workspaceRoot, configOverrides);
  const effort = normalizeReasoningEffort(options.effort, model);
  const metadata = buildReviewJobMetadata(reviewName, target);
  const job = {
    ...createCompanionJob({
      prefix: "review",
      kind: metadata.kind,
      title: metadata.title,
      workspaceRoot,
      jobClass: "review",
      summary: metadata.summary
    }),
    // Top level so `status` shows it: the status summary drops `request`.
    focusText: focusText || null
  };
  // Also the request file of a background run (0600, the only place the
  // unredacted --config values live); the worker re-resolves base and scope.
  const request = {
    cwd,
    base: options.base ?? null,
    scope: options.scope ?? null,
    model,
    effort,
    config: configOverrides,
    focusText,
    reviewName,
    notice,
    turnTimeoutMs,
    jobId: job.id
  };

  if (options.background) {
    // The task path unchanged: queued record (background: true, redacted
    // request), request file, detached `task-worker`, recordWorkerPid.
    const { payload: queued } = enqueueBackgroundJob(cwd, job, request);
    const payload = notice ? { ...queued, notice } : queued;
    outputCommandResult(payload, `${notice ? `${notice}\n` : ""}${renderQueuedLaunch(payload)}`, options.json);
    return;
  }

  await runForegroundCommand(job, (progress) => executeReviewRun({ ...request, onProgress: progress }), { json: options.json });
}

export async function handleReview(argv) {
  return handleReviewCommand(argv, { reviewName: "Review" });
}
