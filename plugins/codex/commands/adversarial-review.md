---
description: Run a Codex review that challenges the implementation approach and design choices
argument-hint: '[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <model|spark|astra|sol|luna|terra|mini>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [--turn-timeout-ms <ms>] [--config key=value] [focus ...]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" adversarial-review *), Bash(git status --short --untracked-files=all), Bash(git diff --shortstat --cached), Bash(git diff --shortstat), AskUserQuestion
---

Run an adversarial Codex review through the shared plugin runtime.
Position it as a challenge review that questions the chosen implementation, design choices, tradeoffs, and assumptions.
It is not just a stricter pass over implementation defects.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Codex's output verbatim to the user.
- Keep the framing focused on whether the current approach is the right one, what assumptions it depends on, and where the design could fail under real-world conditions.

Execution mode rules:
- A mode flag is a `--wait` or `--background` among the leading flags: before the first word that is neither a flag nor a flag's value (`--base`, `--scope`, `--model`/`-m`, `--effort`, `--turn-timeout-ms` and `--config` each take one value), and before `--`. From that word on everything is focus text, so the same words inside the focus text are not mode flags (`investigate --background handling` has none).
- With a `--wait` mode flag, do not ask. Run the foreground flow.
- With a `--background` mode flag, do not ask. Run the background flow.
- Otherwise, estimate the review size before asking:
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review, use `git diff --shortstat <base>...HEAD`.
  - Treat untracked files or directories as reviewable work for auto or working-tree review even when `git diff --shortstat` is empty.
  - Only conclude there is nothing to review when the relevant scope is actually empty.
  - Recommend waiting only when the scoped review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Do not weaken the adversarial framing or rewrite the user's focus text.
- The companion script parses `--wait` and `--background`; the companion detaches a `--background` review itself and returns at once.
- `/codex:adversarial-review` uses the same review target selection as `/codex:review`.
- It supports working-tree review, branch review, and `--base <ref>`.
- It does not support `--scope staged` or `--scope unstaged`.
- It takes extra focus text after the flags (`/codex:review` with focus text runs this same reviewer).
- Pass the raw arguments in a quoted heredoc whose delimiter is `CODEX_ARGS_` + 8 fresh random hex characters that do not appear as an exact line in the arguments. Never reuse a delimiter suffix that appears as an exact line in the arguments: an argument line equal to it would end the heredoc early and run the rest on the host shell.

Foreground flow:
- Run:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" adversarial-review --args-stdin <<'CODEX_ARGS_<random>'
$ARGUMENTS
CODEX_ARGS_<random>
```
- Return the command stdout verbatim, exactly as-is.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.

Background flow:
- Run:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" adversarial-review --background --args-stdin <<'CODEX_ARGS_<random>'
$ARGUMENTS
CODEX_ARGS_<random>
```
- The command returns at once with the job id; the review runs in a detached worker.
- Return the command stdout verbatim, exactly as-is.
- Do not wait for the review or poll `/codex:status` in this turn.
