# Codex plugin for Claude Code

> **CBEPX fork.** Install with `claude plugin marketplace add CBEPX/codex-plugin-cc` then `claude plugin install codex@cbepx`. Differences from upstream are listed in [CHANGELOG.md](CHANGELOG.md). Upstream: openai/codex-plugin-cc.

Use Codex from inside Claude Code for code reviews or to delegate tasks to Codex.

This plugin is for Claude Code users who want an easy way to start using Codex from the workflow
they already have.

## What You Get

- `/codex:review` for a normal read-only Codex review
- `/codex:adversarial-review` for a steerable challenge review
- `/codex:rescue`, `/codex:transfer`, `/codex:status`, `/codex:result`, and `/codex:cancel` to delegate work, hand off sessions, and manage background jobs

## Requirements

- **ChatGPT subscription (incl. Free) or OpenAI API key.**
  - Usage will contribute to your Codex usage limits. [Learn more](https://developers.openai.com/codex/pricing).
- **Node.js 18.18 or later**

## Install

Add the marketplace in Claude Code:

```bash
/plugin marketplace add CBEPX/codex-plugin-cc
```

Install the plugin:

```bash
/plugin install codex@cbepx
```

Reload plugins:

```bash
/reload-plugins
```

Then run:

```bash
/codex:setup
```

`/codex:setup` will tell you whether Codex is ready. If Codex is missing and npm is available, it can offer to install Codex for you.

If you prefer to install Codex yourself, use:

```bash
npm install -g @openai/codex
```

If Codex is installed but not logged in yet, run:

```bash
!codex login
```

After install, you should see:

- the slash commands listed below
- the `codex:codex-rescue` subagent in `/agents`

One simple first run is:

```bash
/codex:review --background
/codex:status
/codex:result
```

## Usage

### `/codex:review`

Runs a normal Codex review on your current work. It gives you the same quality of code review as running `/review` inside Codex directly.

> [!NOTE]
> Code review especially for multi-file changes might take a while. It's generally recommended to run it in the background.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`

Use `--base <ref>` for branch review. Choose either `--wait` or `--background`.
Without focus text, the command uses the built-in reviewer. Text after the flags selects the adversarial reviewer.
A base ref that does not resolve to a local commit fails with exit 1 before the plugin records a job.

Examples:

```bash
/codex:review
/codex:review --base main
/codex:review --background
/codex:review look at the retry path in the uploader
```

This command is read-only. With `--background`, it returns a queued job ID and the worker continues after the Claude session ends.
Use [`/codex:status`](#codexstatus), [`/codex:result`](#codexresult), or [`/codex:cancel`](#codexcancel) with that ID.
With `--json`, the launch includes `jobId`, `status`, `title`, `summary` and `logFile`. It also includes `notice` when focus text selects the adversarial reviewer.

The built-in review's `--json` result includes `result: null`, the prose in `rawOutput`, and an explanation in `parseError`.
Review jobs record `focusText` and persist a named thread. Open it with `codex resume <session-id>`. The rescue command selects task threads.

### `/codex:adversarial-review`

Runs a **steerable** review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/codex:review`, including `--base <ref>` for branch review.
Choose either `--wait` or `--background` among the leading flags. The command passes focus text verbatim. Use `--` before focus text that starts with a dash.

Use it when you want:

- a review before shipping that challenges the direction, not just the code details
- review focused on design choices, tradeoffs, hidden assumptions, and alternative approaches
- pressure-testing around specific risk areas like auth, data loss, rollback, race conditions, or reliability

Examples:

```bash
/codex:adversarial-review
/codex:adversarial-review --base main challenge whether this was the right caching and retry design
/codex:adversarial-review --background look for race conditions and question the chosen approach
```

This command is read-only.

The command includes up to 262144 bytes of untracked content and lists omitted paths. It skips untracked symlinks.
If the prompt exceeds 786432 characters, the command trims the context at a line boundary. The reviewer can inspect the rest with read-only Git commands.
The command can recover review JSON from a fenced block or surrounding prose. When parsing fails, the output includes the raw reply and parse error.

### `/codex:rescue`

Hands a task to Codex through the `codex:codex-rescue` subagent.

Use it when you want Codex to:

- investigate a bug
- try a fix
- continue a previous Codex task
- take a faster or cheaper pass with a smaller model

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, and `--fresh`. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest rescue thread for this repo.

Examples:

```bash
/codex:rescue investigate why the tests started failing
/codex:rescue fix the failing test with the smallest safe patch
/codex:rescue --resume apply the top fix from the last run
/codex:rescue --model gpt-6-astra --effort medium investigate the flaky integration test
/codex:rescue --model spark fix the issue quickly
/codex:rescue --background investigate the regression
```

You can also just ask for a task to be delegated to Codex:

```text
Ask Codex to redesign the database connection to be more resilient.
```

**Notes:**

- if you do not pass `--model` or `--effort`, Codex chooses its own defaults.
- `--effort` accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`. Which of those a given model supports comes from the local Codex model catalogue: when `--model` names a catalogued model, the plugin rejects an effort that model does not list, and otherwise leaves the check to Codex — run `codex debug models` to see the reasoning levels each model advertises.
- model aliases resolve against the local Codex model catalogue (`$CODEX_HOME/models_cache.json`, else `codex debug models --bundled`): an alias picks the listed model whose slug ends in `-<alias>`, lowest priority number first, newest family on ties; today `sol` -> `gpt-6-sol`, `astra` -> `gpt-6-astra`, `luna` -> `gpt-6-luna`, `terra` -> `gpt-5.6-terra`, `spark` -> `gpt-5.3-codex-spark`, `mini` -> `gpt-5.4-mini`; run `codex debug models` to see yours. An exact model slug passes through unchanged, and when the model is in the catalogue `--effort` is checked against the reasoning levels it lists
- `--config key=value` (repeatable, also on `/codex:review` and `/codex:adversarial-review`) forwards a `config.toml` override to the Codex thread, e.g. `--config model_provider=ollama`. On `--resume-last` the plugin opens a fresh app-server session (cold resume) so `--config` overrides, sandbox and approval policy take effect; model and effort for the resumed turn are sent on the turn, never on the resume request. In a `--background`/`--await` job record the config **keys** are recorded and the **values** are never stored (they read back as `[redacted]` in `status`/`result`): the real values live only in the job's private 0600 `jobs/<id>.request.json`, which the worker consumes and deletes.
- follow-up rescue requests can continue the latest Codex task in the repo
- under the hood, `/codex:rescue` and the `codex-rescue` agent are each a single `scripts/codex-companion.mjs task --await --prompt-stdin <flags>` call: `--await [--await-timeout-ms <ms>]` launches the same tracked background job as `--background`, then waits for it (default 540000 ms), and `--prompt-stdin` reads the prompt as stdin verbatim (so it cannot be combined with `--args-stdin`, `--prompt-file`, or prompt text on the command line). Exit code is 0 when the job completed, 1 when it failed or was cancelled, and 3 when the wait times out while the job is still queued or running — exit 3 prints a `Re-run: node "<abs>" result <id> --wait --timeout-ms 540000` hint, which is the only follow-up call the rescue flow makes. With `--args-stdin` (and a single-string `$ARGUMENTS`), a backslash escapes only a following quote, backslash or whitespace and stays literal before anything else, so `C:\Users\me` survives but `\\server\share` becomes `\server\share`; use `--prompt-stdin` for byte-exact text.
- `result <id> [--wait [--timeout-ms <ms>]]` answers a different question, so it has its own contract: `result` exits 0 for any terminal record (completed, failed or cancelled) and 3 while the job is still active. Its exit code means "a result was retrieved", not "the job succeeded" — unlike `task --await` it never returns 1 for a failed job, so read the rendered record for the outcome. A plain `result <id>` on a still-running job prints the same `--wait` hint and exits 3 instead of failing (fixes upstream #498/#524, which reported "No job found" for a running job). `--json` on either returns `{ job, storedJob }` (or, on a timeout, the `status --json` snapshot plus a `resumeCommand` field).
- The detached worker outlives the companion only when the companion returns on its own (exit 3); a host process-tree kill — e.g. Claude Code's Bash timeout — also kills the worker, so keep `--await-timeout-ms` below the host limit (default 540000 < 600000).
- A background worker appends stdout and stderr to the job log. If it cannot read the request, the job ends as `failed` with `worker could not start: <reason>`.
- `--turn-timeout-ms <ms>` (or `CODEX_TURN_TIMEOUT_MS`, also on `/codex:review` and `/codex:adversarial-review`) bounds a single Codex turn: on expiry it interrupts the turn and returns a structured failed result ("turn timed out after `<ms>` ms") instead of hanging. Default is `0` (unbounded). The budget travels with a `--background`/`--await` job, so a detached worker enforces it too. The interrupt is not trusted on its own: the run waits up to 10 s for the turn's terminal notification, and if none arrives the failure says so ("interrupt not acknowledged — the turn may still be running in the shared runtime, check status or cancel"), because a shared broker runtime can keep executing a turn nobody is listening to any more. A run that owns its own app-server (a cold `--resume-last`) closes it in that case, which does stop the turn (stdin EOF, then `SIGTERM`, then `SIGKILL`, so the close is bounded too). Partial output on a timed-out turn is best-effort: only whole items Codex had already completed are kept, so a turn interrupted mid-message reports less text than Codex had produced.
- the `SessionEnd` hook works to one absolute budget (`SESSION_END_BUDGET_MS`, 12 s; `CODEX_COMPANION_SESSION_END_BUDGET_MS` can only *shorten* it — a larger value is ignored with a note, since the hook timeout is fixed), and every bounded step inside it — the workspace state lock, each broker handshake, the busy retries, the teardown probe — is clamped to what is left of that budget. `hooks/hooks.json` gives `SessionEnd` a 15 s timeout, which must stay **above** the budget: below it Claude Code would kill the hook mid-decision instead of letting it report one. A test asserts the pair, so the two numbers cannot drift apart.
- if a background job's session ends while `CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS=0`, the shared broker that keeps running for that job never self-terminates on its own — its normal idle exit is disabled in that configuration, so the broker only goes away once the job finishes (or is reaped as dead) and a later `SessionEnd` runs.
- the `SessionEnd` broker teardown line (`[codex] Broker teardown: ... reason=<reason>`) names one of:

  | reason | meaning |
  | --- | --- |
  | `no-pid` | no broker pid was recorded; nothing to signal |
  | `identity-match` | the pid was proven to be this broker by its recorded identity, so the signal was attempted (`signalled` says whether it landed) |
  | `command-line-match` | a record without an identity was proven by its command line, so the signal was attempted |
  | `identity-mismatch` | the pid is no longer provably ours (another process, or a command line that did not match or could not be read); left alone |
  | `identity-unavailable` | the identity could not be read (e.g. on Windows under Constrained Language Mode/AppLocker); left alone |
  | `process-missing` | Windows: the pid was provably gone before anything was signalled; `/codex:cancel` leaves the job to the reaper (unless the worker already wrote its final record), other kills clean the record up |
  | `kill-failed` | the ownership probe or the kill threw, or (Windows, method `handle`) the kill left survivors or its outcome could not be verified; the broker may still be running |

### `/codex:transfer`

Creates a persistent Codex thread from the current Claude Code session and prints a `codex resume <session-id>` command.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that same context directly in Codex.

Examples:

```bash
/codex:transfer
/codex:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
```

The plugin's existing `SessionStart` hook supplies the current transcript path automatically; `--source` is available as a manual override. The transfer uses Codex's external-agent session importer, so it follows the same conversion rules as importing Claude history in the Codex App and creates visible turns that can be continued in the App or TUI. The source must be under `~/.claude/projects` (`$CLAUDE_CONFIG_DIR/projects` when `CLAUDE_CONFIG_DIR` is set), and older Codex versions that do not expose session import must be upgraded before using this command.

### `/codex:status`

Shows running and recent Codex jobs for the current repository.

Examples:

```bash
/codex:status
/codex:status task-abc123
/codex:status task-abc123 --output ./status-task-abc123.json
```

Use it to:

- check progress on background work
- see the latest completed job
- confirm whether a task is still running

`status <id> --wait [--timeout-ms <ms>]` blocks until the job reaches a terminal status; it exits 1 when the wait times out while the job is still running (with `--json` too, whose snapshot carries `waitTimedOut: true`), and the text output ends with `Timed out after <N>s while the job was still running.`

`status` caps text and JSON output at 8192 bytes and omits the prompt and result bodies. Use `--all` to include older records.
The JSON view reports `totalJobs` and `omittedJobs`. When truncated, it also reports `truncated`, `omissions` and `nextStep`.
Use `--output <new-path>` to export the complete status payload. The command refuses existing paths and prints `{ outputFile, bytes, sha256 }` on success.

### `/codex:result`

Shows the final stored Codex output for a finished job.
When available, it also includes the Codex session ID so you can reopen that run directly in Codex with `codex resume <session-id>`.

Examples:

```bash
/codex:result
/codex:result task-abc123
/codex:result task-abc123 --wait
/codex:result task-abc123 --wait --timeout-ms 60000
/codex:result task-abc123 --output ./result-task-abc123.json
```

On a job that already has a terminal record (completed, failed, or cancelled), `/codex:result` exits 0 and shows it — the exit code reports that a result was retrieved, not whether the job succeeded. On a job that is still queued or running, a plain `/codex:result <id>` prints a `Re-run: … result <id> --wait` hint and exits 3 instead of failing; add `--wait [--timeout-ms <ms>]` (default 540000 ms) to block until the job reaches a terminal status instead of returning immediately. `--json` returns `{ job, storedJob }` (or, on a `--wait` timeout, the `status --json` snapshot plus a `resumeCommand` field).

A plain `result <id>` caps text and JSON output at 8192 bytes. If shortened, it shows a preview and a path to the full output.
Use `result <id> --wait` for the full text or `--output <new-path>` to export the full JSON. Choose one option.

### `/codex:cancel`

Cancels an active background Codex job.

A job whose turn runs through the shared broker is cancelled by interrupting the turn: `/codex:cancel` waits up to 10 s for the job's own final record and then answers `cancelled`. If the turn does not end (the runtime ignored or refused the interrupt), it answers `cancellationPending` with `reason: turn-not-interrupted` and exit 1, stops nothing, and the job stays `running`; re-run the cancel or wait for the turn. A job that owns its app-server (a cold `--resume-last`, `transport: direct` in `status --json`) is stopped by stopping its worker, without a turn interrupt (`turnInterruptAttempted: false`).

Examples:

```bash
/codex:cancel
/codex:cancel task-abc123
```

### `/codex:setup`

Checks whether Codex is installed and authenticated.
If Codex is missing and npm is available, it can offer to install Codex for you.

You can also use `/codex:setup` to manage the optional review gate.

#### Enabling review gate

```bash
/codex:setup --enable-review-gate
/codex:setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Codex review based on Claude's response. If that review finds issues, the stop is blocked so Claude can address them first. When the review itself fails (timeout, killed by a signal, invalid output), the block reason says why and ends with `Disable with /codex:setup --disable-review-gate.` The hooks read their input from stdin against a deadline (1 s for `SessionEnd`, before its budget starts; 5 s for `SessionStart`; 2 s for `Stop`), so a disabled gate never waits on a stdin Claude Code leaves open, while an enabled gate blocks when the input never arrives. With the gate on and a host that never closes stdin or never sends the input, every stop is blocked; run `/codex:setup --disable-review-gate` to get out.

To pin the model and reasoning effort the gate's review uses, independently of your Codex config:

```bash
/codex:setup --review-gate-model spark --review-gate-effort low
/codex:setup --review-gate-model inherit --review-gate-effort inherit
```

Model aliases (`spark`, `astra`, `sol`, `luna`, `terra`, `mini`) resolve the same way as for `/codex:rescue`; `inherit` clears the pin so the review uses your Codex config again.

> [!WARNING]
> The review gate can create a long-running Claude/Codex loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

#### Bounding the review gate

By default the gate blocks at most 3 consecutive rounds in a single session, then lets the stop through. Set `CODEX_REVIEW_GATE_MAX_ROUNDS` to change that cap:

```bash
# allow at most 5 stop-gate review rounds per session, then let the stop proceed
export CODEX_REVIEW_GATE_MAX_ROUNDS=5
```

When unset, the cap is 3. Set it to `0` explicitly to keep the gate unbounded (the pre-1.3.0 behavior). The count is per session, increments on each blocked round (tracked via `stop_hook_active`), and resets once a stop is allowed or a fresh user turn begins.

## Typical Flows

### Review Before Shipping

```bash
/codex:review
```

### Hand A Problem To Codex

```bash
/codex:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

```bash
/codex:review --background
/codex:adversarial-review --background
/codex:rescue --background investigate the flaky test
```

Then check in with:

```bash
/codex:status
/codex:result
```

## Codex Integration

The Codex plugin wraps the [Codex app server](https://developers.openai.com/codex/app-server). It uses the global `codex` binary installed in your environment and [applies the same configuration](https://developers.openai.com/codex/config-basic).

### Common Configurations

If you want to change the default reasoning effort or the default model that gets used by the plugin, you can define that inside your user-level or project-level `config.toml`. For example to always use `gpt-6-astra` on `high` for a specific project you can add the following to a `.codex/config.toml` file at the root of the directory you started Claude in:

```toml
model = "gpt-6-astra"
model_reasoning_effort = "high"
```

Your configuration will be picked up based on:

- user-level config in `~/.codex/config.toml`
- project-level overrides in `.codex/config.toml`
- project-level overrides only load when the [project is trusted](https://developers.openai.com/codex/config-advanced#project-config-files-codexconfigtoml)

Check out the Codex docs for more [configuration options](https://developers.openai.com/codex/config-reference).

### Moving The Work Over To Codex

Delegated tasks and any [stop gate](#enabling-review-gate) run can also be directly resumed inside Codex by running `codex resume` either with the specific session ID you received from running `/codex:result` or `/codex:status` or by selecting it from the list.

This way you can review the Codex work or continue the work there.

## FAQ

### Do I need a separate Codex account for this plugin?

If you are already signed into Codex on this machine, that account should work immediately here too. This plugin uses your local Codex CLI authentication.

If you only use Claude Code today and have not used Codex yet, you will also need to sign in to Codex with either a ChatGPT account or an API key. [Codex is available with your ChatGPT subscription](https://developers.openai.com/codex/pricing/), and [`codex login`](https://developers.openai.com/codex/cli/reference/#codex-login) supports both ChatGPT and API key sign-in. Run `/codex:setup` to check whether Codex is ready, and use `!codex login` if it is not.

### Does the plugin use a separate Codex runtime?

No. This plugin delegates through your local [Codex CLI](https://developers.openai.com/codex/cli/) and [Codex app server](https://developers.openai.com/codex/app-server/) on the same machine.

That means:

- it uses the same Codex install you would use directly
- it uses the same local authentication state
- it uses the same repository checkout and machine-local environment

### Will it use the same Codex config I already have?

Yes. If you already use Codex, the plugin picks up the same [configuration](#common-configurations).

### A command failed with "Timed out … waiting for the Codex state lock"

Every write to this workspace's job state is serialized by a ticket lock: each command takes a numbered ticket in `state.lock.d/` and waits for the tickets ahead of it. See [docs/state-and-lifecycle.md](docs/state-and-lifecycle.md).

### A command failed with a raw `EACCES` or `EIO` from the state directory

The same lock refuses to guess. See [docs/state-and-lifecycle.md](docs/state-and-lifecycle.md).

### Can I keep using my current API key or base URL setup?

Yes. Because the plugin uses your local Codex CLI, your existing sign-in method and config still apply.

If you need to point the built-in OpenAI provider at a different endpoint, set `openai_base_url` in your [Codex config](https://developers.openai.com/codex/config-advanced/#config-and-state-locations).

### Windows

Requirements: `cmd.exe` and Windows PowerShell 5.1 (both ship with Windows; no Store `pwsh` needed); `codex` and `npm` on the Windows `PATH` as `.cmd`/`.exe`. Kills from stored records (`/codex:cancel`, `SessionEnd` cleanup, broker teardown) verify the process before killing it. `/codex:cancel` answers `cancelled`, or `cancellationPending` (the job stays running) with `survivors` (pid and identity) when part of the tree outlived the kill, or with `reason: identity-unavailable` when the process could not be verified (for example while the shared broker is still starting, or under PowerShell Constrained Language Mode), or with `reason: turn-not-interrupted` while a brokered job's turn is still running (see `/codex:cancel` above); `SessionEnd` keeps a record whose kill outcome is unknown (`kept=true`), including a refused or failed kill whose worker has already exited, and re-judges it next time. Details, limits and the state-directory fallback: [docs/windows.md](docs/windows.md).

## Development

The plugin runtime supports Node.js 18.18 or later; the development tooling below
(eslint, c8, Stryker) needs Node.js 24. `npm run build` also needs the `codex` CLI
on `PATH`, because it generates the app-server protocol types first.

- `npm run check` — the full local gate: version metadata, changelog, lint,
  typecheck (`npm run build`), typecheck of tests and scripts, and the test suite.
- `npm run setup:git-hooks` — points git at `.githooks/` (pre-commit runs lint and
  typecheck). The setting lives in the shared `.git/config`, so it applies to the
  main checkout and every worktree and replaces any `.git/hooks/*`; typecheck runs
  `prebuild`, so committing needs the `codex` CLI on `PATH`.
- `npm run test:coverage` — runs the suite under c8 and writes
  `reports/coverage/`; thresholds live in `.c8rc.json` (88% lines and
  statements, 78% branches, 95% functions).
- `npm run test:mutation:critical` — Stryker over `args.mjs` and
  `model-catalog.mjs`, reports in `reports/mutation/` (also runs weekly in CI).
- Working rules for agents and maintainers: `AGENTS.md` and `docs/agent/`.

Coverage includes the companion, broker and hook subprocesses that tests spawn,
because c8 passes `NODE_V8_COVERAGE` to child processes. It has limits: a child
killed with SIGKILL or `taskkill /F` leaves no coverage dump, a detached broker or
worker may exit after the report is written, and Windows-only branches are not
measured on the ubuntu CI job.
