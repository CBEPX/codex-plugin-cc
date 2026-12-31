---
description: Cancel an active background Codex job in this repository
argument-hint: '[job-id]'
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" cancel *)
---

Cancel the requested background Codex job by running the Bash command below.

Pass the raw arguments in a quoted heredoc whose delimiter is `CODEX_ARGS_` + 8 fresh random hex characters that do not appear as an exact line in the arguments. Never reuse a delimiter suffix that appears as an exact line in the arguments: an argument line equal to it would end the heredoc early and run the rest on the host shell.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" cancel --args-stdin <<'CODEX_ARGS_<random>'
$ARGUMENTS
CODEX_ARGS_<random>
```
