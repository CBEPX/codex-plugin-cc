---
description: Check whether the local Codex CLI is ready and optionally toggle the stop-time review gate
argument-hint: '[--model <id-or-alias>] [--enable-review-gate|--disable-review-gate] [--review-gate-model <model|inherit>] [--review-gate-effort <effort|inherit>]'
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup *), AskUserQuestion
---

Run:

Pass the raw arguments in a quoted heredoc whose delimiter is `CODEX_ARGS_` + 8 fresh random hex characters that do not appear as an exact line in the arguments. Never reuse a delimiter suffix that appears as an exact line in the arguments: an argument line equal to it would end the heredoc early and run the rest on the host shell.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json --args-stdin <<'CODEX_ARGS_<random>'
$ARGUMENTS
CODEX_ARGS_<random>
```

If the result says Codex is unavailable and npm is available:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Codex now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Codex (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @openai/codex
```

- Then rerun:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json --args-stdin <<'CODEX_ARGS_<random>'
$ARGUMENTS
CODEX_ARGS_<random>
```

If Codex is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user. Include the provider and model status.
- Report `unknown` when the catalog cannot confirm the selected model.
- If installation was skipped, present the original setup output.
- If Codex is installed but not authenticated, preserve the guidance to run `!codex login`.
