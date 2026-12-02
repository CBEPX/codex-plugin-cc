# Changelog

## 1.5.3 — 2026-12-02

### Fixed

- `cancel` tracks direct app-server startup, including fallback from a busy broker. It reports `cancellationPending` when it cannot confirm shutdown (#20).

### Tests

- Verify same-thread resume after a terminal capacity error on direct transport.
- Wait for broker socket shutdown before the second shutdown trigger in the broker test.

### Known limitations

- The historical active-writer error after a capacity failure remains under investigation (#21).

## 1.5.2 — 2026-12-02

### Tests

- Process identity tests use fixture PIDs that cannot match the test runner's PID.
- The Sol cold-resume regression checks that the original thread and configured model also appear in the resumed turn.

## 1.5.1 — 2026-12-01

### Added

- The plugin archives persistent Codex threads it owns after the app-server confirms completion. `status <id>` reports the archive state, and `task --resume-last` restores the latest archived task thread.

### Fixed

- A model alias selects the matching configured model. Setup reports the effective provider and whether it lists the selected model (#14, #15).
- `task --await` reports the job failure and any captured output. `result --wait` keeps waiting until completion or its deadline. Use `--cwd` to retrieve a job from its original workspace (#15, #16).
- The broker releases thread subscriptions after the last client leaves. Turn deadlines include the start request.
- Transfer uses the matching native import result if the Claude transcript grows during import.
- Branch review pins the compared commits. Working-tree review preserves Git status columns and non-ASCII paths.

### Compatibility

- `result` exits 1 for failed or cancelled jobs. It exits 0 for completed jobs and 3 while a job is still active.

## 1.5.0 — 2026-12-01

### Added
- `status` and `result` take `--output <new-path>`: the complete JSON payload goes to a new file (an existing path, including a symlink, is refused; mode 0600 outside Windows) and stdout carries the receipt `{ outputFile, bytes, sha256 }`. The `status` list reports `totalJobs` and `omittedJobs`.
- `/codex:review --background` and `/codex:adversarial-review --background` detach inside the companion and return at once with the job id (`{ jobId, status: "queued", title, summary, logFile }` with `--json`); the review is a tracked job for `/codex:status`, `/codex:result` and `/codex:cancel` and outlives the session (upstream #615, partly: there is still no wall-clock limit per job).
- `/codex:review <focus text>` runs the adversarial reviewer and says so: `Focus text given: running the adversarial reviewer (the built-in reviewer accepts no instructions).` (upstream #522, parity only).
- Review records carry `focusText`; `/codex:status <id>` shows it as a `Focus:` line.
- Review threads are persisted and named `Codex Companion <Review|Adversarial Review>: <label>`, so `codex resume <session-id>` reopens them; `--resume-last` never picks one (upstream #529, PR #557).

### Changed
- **Compatibility:** `status` (list, `<id>`, `<id> --wait`) and a plain `result <id>` are bounded to 8192 bytes, as text and with `--json`. `status` is a summary without `request`, `result` and `rendered`; long strings and lists are shortened. A shortened view carries `truncated: true`, `omissions` and `nextStep` (`--json`) or ends with a `Truncated:` line and the next step (text). `result <id> --wait` and `task --await` print the full record as before. Callers that read large fields from `status --json` or `result --json` use `--output <new-path>`.
- `/codex:result` shows a truncated result as a preview with the `Full output:` line; the full text is `result <id> --wait`.
- `review --json` of the built-in reviewer gains `result: null`, `rawOutput` and `parseError`, and `result` for such a job prints the rendered review (heading, target, text) instead of the bare reviewer output (upstream #679).
- `--wait` together with `--background` on a review is an error (`Choose either --wait or --background.`); both were accepted silently.
- Codex availability is checked before a review job is recorded: a foreground review without `codex` no longer leaves a failed record.
- The `/codex:review` and `/codex:adversarial-review` command files no longer use Claude Code's background Bash.

### Fixed
- Review cancellation preserves a completed result and reports pending when the shared runtime has not confirmed that the turn ended. A direct review can be cancelled while the start request is pending.
- Focus text given to a review through `--args-stdin` reaches the prompt exactly as typed: apostrophes, quotes, backslashes and line breaks are no longer split or dropped (upstream #714).
- `--base <ref>` that does not resolve to a commit, or that starts with `-`, fails with `Base ref "<ref>" not found in this repository; …` before a job is recorded, instead of reviewing a wide or empty diff (upstream #653, PR #658).
- The adversarial review prompt is capped: untracked content past 262144 bytes is listed by name, and a prompt over 786432 characters is cut at a line boundary with a marker and the reviewer reads the target itself (upstream #405, PR #461).
- The adversarial review reads its structured result when Codex wraps the JSON in a code fence (with or without the `json` tag, LF or CRLF), puts prose before or after it, or embeds the object in prose: the parser accepts one valid verdict and rejects competing verdicts (upstream #583).
- **Security:** every command file passed the slash-command arguments through a heredoc with the fixed delimiter `CODEX_ARGS`; an argument line equal to it ended the heredoc and ran the following lines on the host shell. The delimiter is now `CODEX_ARGS_` + 8 random hex characters chosen so that no argument line equals it (the rule `/codex:rescue` already used). Present since `--args-stdin` was introduced.
- An untracked symlink is no longer read into the adversarial review context (a link to a file outside the repository put that file into the prompt); it is listed as `(skipped: symlink)`.
- The inline diff of an adversarial review is read within the inline limit; a diff that grew past it between measuring and reading falls back to self-collection instead of failing with `ENOBUFS`.
- A background worker that failed while starting lost its reason: its stdout and stderr now go to the job log, and an unreadable request file fails the job with `worker could not start: <reason>`.
- `--wait`/`--background` inside the focus text no longer select the run mode in the review command files.

### Internal
- `codex-companion.mjs` is split into `scripts/commands/*` and `scripts/lib/cli.mjs` with no runtime change; the entry path and the worker's command line are unchanged.
- `AGENTS.md`: for the maintainer the marketplace is a directory source, so `/codex:*` runs the main checkout.
- Tests: the `SessionEnd` table injects the liveness probe; the broker idle-timeout test uses a wider window and prints the broker log on failure.

### Known limitations
- `/codex:result` shows a preview when the result is over 8 KB; `status` never shows the prompt — read it with `result --json` or `--output` (spec §Limits)
- `task --await --json` and `result --wait --json` keep the 1.4.3 shape, without `truncated`/`omissions` (spec §Limits)
- Any text after `/codex:review` selects the adversarial reviewer, including model or effort words in another language; they become focus text (spec §Limits)
- Verbatim focus applies to review commands fed through `--args-stdin`; flags after the first focus word are focus text (spec §Limits)
- A brokered background review follows the 1.4.2 cancel rules: `/codex:cancel` may answer `turn-not-interrupted` and kills nothing; that a real app-server honours `turn/interrupt` on a review turn is assumed (spec §Limits)
- A background review keeps running after the session and keeps the session's broker alive while it runs (spec §Limits)
- A background review resolves its target when the worker starts: with automatic scope, a tree changed in between is reviewed as found (spec §Limits)
- Review context past the caps is only listed or cut; findings there depend on the model's own git reads; the built-in reviewer has no plugin-side cap (spec §Limits)
- No wall-clock limit per job; use `--turn-timeout-ms` (spec §Limits)
- The built-in reviewer never returns a schema-shaped `result` (spec §Limits)
- `--output` on Windows does not set mode 0600; a crash or a failed write leaves a partial file, named in the error, which the next export to that path refuses; the path must be free when the command starts (spec §Limits)
- A review reply that only quotes a JSON object is read as that object; if it has the review shape it is shown as the review — `--json` carries the raw reply in `rawOutput` (spec §Limits)

## 1.4.3 — 2026-09-30

### Internal
- No behaviour change. Duplicate helpers in `plugins/codex/scripts` consolidated (`nowIso`, `readStoredJob`, `readJsonOrNull`, `shorten`, `looksLikeVerificationCommand`, the pending-cancel text, the env-based session filter, `buildJsonRpcError`); the queued/running status comparisons go through `lib/job-status.mjs`; dead `fs.mjs` exports removed.
- Tests: shared harness helpers in `tests/helpers.mjs`; `tests/runtime.test.mjs` split by command family (`runtime-setup`, `-review`, `-task`, `-status`, `-cancel`, `-transfer`, `-hooks`), which roughly halves the local suite's wall time; new `module-boundaries` and `job-status` unit tests; eslint `no-unused-vars` enabled (unused imports and locals removed, no logic changes).

## 1.4.2 — 2026-09-30

### Fixed
- A brokered `/codex:cancel` (every platform) no longer reports `cancelled` while the shared runtime keeps running the turn: it sends `turn/interrupt`, waits up to 10 s for the worker's own final record, and only then records `cancelled`; if the turn does not end it answers `cancellationPending` with `reason: "turn-not-interrupted"` (exit 1), kills nothing and leaves the job `running` (killing the worker left the turn running in the broker). A direct job's cancel no longer sends `turn/interrupt` (a second client could not reach the worker's own app-server and could start a stray `codex app-server`) and kills the worker as before (`turnInterruptAttempted: false`). The direct path is taken only when the job file and the state index agree on `transport: direct`.
- Windows: a direct job whose worker vanished before the kill is cancelled only when its final record also says the app-server's exit was observed; a close that hit its 5 s deadline with the child alive leaves the cancel `cancellationPending` for the reaper.
- Windows `SessionEnd`: a job whose kill was refused (`identity-unavailable`) or threw (`kill-failed`) is kept even when its worker already exited, the rule the broker teardown uses; `identity-mismatch` and `process-missing` without survivors still drop it.
- A background worker's pid sidecar is written only while its job is queued or running, under the state lock: a cancel during the identity probe no longer gets the sidecar written back.

### Changed
- `status --json` / `result --json` job records carry `transport` (`broker`/`direct`, set when the turn starts) and, on the worker's own final record, `appServerExited`.
- A brokered `/codex:cancel` can take up to about 10 s longer than in 1.4.1 (it waits for the turn's own final record).

### Known limitations
- A brokered turn that never ends after `turn/interrupt` keeps the job `running`: `/codex:cancel` answers `turn-not-interrupted` until the turn ends on its own or the shared broker is shut down (`SessionEnd`); a turn that ends on its own during the 10 s wait is recorded `cancelled` (spec §Limits)
- Jobs started before 1.4.2 have no `transport` and are treated as brokered: a pre-1.4.2 direct job cannot be cancelled until its turn ends (spec §Limits)
- Windows: on the direct transport the observed app-server child is `cmd.exe` running the `codex.cmd` shim; its exit is evidence, not proof, that the shim's descendants exited (spec §Limits)
- A worker whose `--turn-timeout-ms` fired and whose interrupt the broker never acknowledged records `failed` (`workerClosed: true`); a cancel whose own acknowledged interrupt then finds that record records `cancelled` although the turn may still run in the broker (spec §Limits)
- The pending text says "The turn interrupt was sent;" also when no interrupt was attempted (a direct kill that failed; Codex unavailable on a brokered job); the JSON `reason` is exact (spec §Limits)

## 1.4.1 — 2026-09-29

### Fixed
- Windows: kills from stored process records (`/codex:cancel`, `SessionEnd` cleanup of a running job, stale-broker replacement, broker teardown) now verify the process by its start time and terminate the verified tree through one in-box PowerShell 5.1 run with pinned handles (no Store `pwsh` needed); a broker writes its record under the state lock before it spawns and a Windows cancel holds that lock through its kill, so the shared broker is only ever excluded by a verified identity (a record without one refuses the kill); a worker that vanished before the kill is cancelled only when it left no orphans and wrote its own final record (otherwise the cancel stays pending, orphans reported); a background worker's pid is recorded right after the spawn, before its identity probe, and a worker whose job was cancelled before it started exits without running it; cancel keeps a job record another process already finished unless its own interrupt or kill caused that finish, and always keeps a reaper-recorded failure; two racing broker starts no longer spawn two brokers (the claim is made inside the state lock); `SessionEnd` keeps a broker record that is still starting; a failed broker start is killed through the verified kill and its record and files kept (with identity) until the process has exited; closes the win32 half of #743 and #423/#577, #336, #416, #487, #718.
- The Codex app-server transport dropped the connection when a notification contained U+2028/U+2029 (`node:readline` split the JSON frame): any turn whose command or output carried a line or paragraph separator failed as "connection closed before the turn completed" (both transports).
- The posix `ps` command-line probe no longer spawns on a spent budget.

### Changed
- Windows: process identity is captured for workers and the broker at spawn; `status` and the reaper probe all live jobs in one PowerShell run; `cancel` reports `cancellationPending` with `survivors` (pid + identity) when part of the tree outlives the kill and never marks such a job cancelled; `SessionEnd` keeps records whose kill outcome is unknown (`kept=true` in the teardown decision line) so the next `SessionEnd` can retry; the shared broker is excluded from a worker's kill tree only by a verified identity (a broker record without identity refuses the kill).
- `teardownBrokerSession` result gains `kept: false` on posix (no behaviour change there).
- A stale broker whose kill cannot be verified keeps its record and the request falls back to the direct transport.
- The broker writes its own pid into its record once its endpoint is bound; a broker whose endpoint answers is never replaced on elapsed time alone; a failed broker start no longer kills a broker another request already adopted, and a stale replacement that was delayed past its grace period aborts instead of killing. Windows: a newly started broker whose identity cannot be read yet stays unused (direct transport) until its identity is recorded.
- Windows: `task --await` / `status --wait` loops remember the identity probe for 2 s inside the process, so polling costs at most one PowerShell run per 2 s; a `/codex:cancel` whose worker vanished before the kill is recorded cancelled only when no orphan evidence is found and the worker recorded a closed exit (its final record, marked after its app-server client closed) and the turn interrupt was acknowledged, and otherwise stays pending for the reaper (`process-missing`, with `survivors` when orphans are found); a failure the reaper already recorded is kept, while a worker's own final record written after the cancel's acknowledged interrupt or delivered kill becomes cancelled; a broker record that exists but cannot be read presumes a live broker and refuses the worker kill.

### Known limitations
- A brokered `/codex:cancel` (every platform) confirms the worker, not the turn: it can report `cancelled` while the app-server behind the shared broker keeps running the turn. `workerClosed` proves the app-server client closed, not that every descendant exited: on the direct transport a vanished-root job with no orphans found can be `cancelled` while a grandchild under a dead intermediate parent runs. Both are planned for v1.4.2.

### Internal
- CI: the "No leaked test processes" step is enforced on every OS through `scripts/check-leaks.mjs` (Windows enumerates via the plugin's own PowerShell launcher). PowerShell launches use a clean environment plus `LOCALAPPDATA`/`PSModuleAnalysisCachePath` pass-through; without them PowerShell 5.1 re-analysed modules on every launch (20-30 s cold starts on hosted runners).

## 1.4.0 — 2026-09-28

### Fixed
- Windows: commands are no longer spawned through `$SHELL` (usually Git Bash under Claude Code, which mangled `taskkill /PID /T /F` and other arguments); executables are resolved with `where.exe`, `.exe`/`.com` files run directly, and `.cmd`/`.bat` shims (including a global `npm install -g @openai/codex`) run through `cmd.exe` with every argument escaped for both `cmd /c` and the shim's own `%*` re-parse (`%VAR:a=b%` substitution is the one documented ceiling; an argument containing CR/LF is refused) (#525, #647, #656, #669, #708, #287, #409, #735).
- Windows: the broker and app-server child processes no longer flash a visible console window on spawn (`windowsHide: true`) (#440, #451).
- The `Stop`, `SessionStart` and `SessionEnd` hooks read stdin with a bounded deadline (2 s / 5 s / 1 s respectively) and a 1 MiB limit instead of a blocking `readFileSync(0)`; a disabled Stop review gate no longer hangs until the 900 s hook timeout when stdin never arrives, and the companion no longer crashes with `EAGAIN` reading a non-blocking stdin under concurrent sessions (#530, #544, #120, #247, #123, #150, #165).
- `--args-stdin` (and `$ARGUMENTS`) no longer eats a backslash that does not escape a quote, another backslash or whitespace, so Windows paths such as `C:\Users\me\project\file.mjs` survive; `\\server\share` is a documented limitation, and `--prompt-stdin` remains available for byte-exact text.
- A turn without subagents no longer has its completion inferred 250 ms after the final answer: on a slow host a delayed `turn/completed` with status `failed` was being recorded as `completed` (seen twice on hosted CI). Inference now applies only once a subagent thread has joined the turn, the case it was built for.
- A Codex app-server that exits after the final answer but before `turn/completed` now ends the turn as `failed` with the captured output (previously the completion never settled: a foreground run could exit silently and a background job stayed `running` until reaped). The shared broker shuts down when its app-server dies, so every connected client sees the same outcome instead of waiting on a runtime that no longer exists.
- Windows: `state.json` reads and writes and lock-ticket reads retry briefly (bounded, roughly 300 ms worst case) on `EPERM`/`EBUSY`/`EACCES` instead of failing outright when another process holds the file open.

### Added
- `SECURITY.md` (supported versions, GitHub Security Advisories reporting) (#326).
- Node 24 development tooling: ESLint, a `typecheck:tests` script over `tests/**` and `scripts/**` (`checkJs` is off for now — turning it on surfaced 54 pre-existing findings, deferred), `c8` coverage (`npm run test:coverage`, thresholds in `.c8rc.json`), Stryker mutation testing over the critical `args.mjs`/`model-catalog.mjs` pair (`npm run test:mutation:critical`), a `check:changelog` gate that keeps `CHANGELOG.md` and `plugins/codex/CHANGELOG.md` byte-identical, Dependabot, and `npm run setup:git-hooks` (pre-commit lint + typecheck).
- CI: one workflow run per SHA (push limited to `main`, release branches checked via manual `workflow_dispatch`, with a `concurrency` group cancelling superseded runs) and a new `quality` job on Node 24 alongside the existing OS × Node matrix.

### Changed
- The per-user fallback state root used when `CLAUDE_PLUGIN_DATA` is unset is now `%LOCALAPPDATA%\codex-companion` on Windows. A pre-1.4.0 root under `%TEMP%\codex-companion-user` keeps being used, with a one-line stderr notice, until it is removed by hand — nothing is migrated automatically. This transitional notice only applies to an unversioned/dev checkout: a marketplace install's state-root hash is derived from `CLAUDE_PLUGIN_ROOT`, which already includes the plugin version in the marketplace cache, so a normal upgrade never sees the legacy root.
- `BROKER_BUSY_RETRY_MS` widened from 1000 to 3000 ms; the "teardown only after the broker confirmed idle" invariant is unchanged.
- Deferred v1.3.0 review minors folded in: `CODEX_REVIEW_GATE_MAX_ROUNDS` rejects a non-integer, negative or otherwise malformed value (falls back to 3 with a warning) instead of misreading it; `setup --review-gate-model ""` / `--review-gate-effort ""` now fails with `--<flag> needs a value; use inherit to clear it.` instead of writing anything; a job id used to build the `workerCommandLine` match is now regex-escaped; the `kill-failed` broker-teardown reason is documented in the README's reason table. Also added (test coverage only, no behavior change): a catalogue-only model alias resolving correctly on a priority tie, and the fallback-root refusal covering a non-standard directory mode.

### Known limitations
- Kills issued from stored process records (`/codex:cancel`, `SessionEnd` cleanup, stale-broker replacement, broker teardown) are still refused on Windows (`identity-unavailable`); process identity verification is now targeted for v1.4.1, not v1.4.0 as previously stated. `/codex:cancel` still sends the turn interrupt on a best-effort basis; `SessionEnd` only refuses. A worker or broker left behind exits when its turn ends and, for the broker, once every client has disconnected and its idle timeout elapses — an unbounded turn is not reaped on Windows until v1.4.1.

Ported with reference to upstream PRs by mohammad-malik, mittalpk, stantheman0128, tmchow, D2758695161, ikbear, e345ee, tanakauo.

## 1.3.0 — 2026-09-27

### Fixed
- Terminal `error` notifications end the turn as failed instead of hanging (#698, PR #710); an error with `willRetry: true` keeps the turn running; a subagent's terminal error no longer fails the main turn; `errorMessage`/summary on a silently failed turn reflect the real failure instead of raw output (#757, PR #763); `fileChange` items without `changes` no longer crash progress (#775); a `turn/start` response without `turn.id` no longer strands buffered notifications (#781).
- A broker connect that never resolves is now bounded, and a broker request falls back to a direct app-server on `ETIMEDOUT` (#773); `status <id> --wait` exits 1 and prints a timeout line on expiry (#774), in `--json` mode too.
- A live but wedged broker is killed before it is replaced (#753, #762, #782), its readiness probe is retried for 2 s before that (#768), and a stale or dead pid recorded from an earlier session is never signalled (#749); a freshly spawned broker that never becomes ready is killed as well.
- `/codex:transfer` honours `CLAUDE_CONFIG_DIR` when resolving Claude session transcripts (#721).
- The fallback state root is private (0700), per-user and per-plugin, and a symlinked root is refused (#521, #609); `broker.json` is validated before use.
- Identity-checked kills and reaping on posix (#743): job records and the pid sidecar carry `pidIdentity` (a JSON `{pid, identity}` sidecar; the legacy bare integer is still read), and `broker.json` carries `pidIdentity` too; when `cancel` refuses to signal a still-live pid it cannot verify, it reports `cancellation not confirmed: worker pid N left running (<reason>)`, exits 1 and leaves the job `running` (turn interrupt still sent).
- `cancel` reports `cancelled` only when its signal reached the worker (a pid that leads no process group is signalled directly); an undelivered kill of a live worker is reported as pending (`not-delivered`), and a worker that finishes after an acknowledged cancel no longer overwrites the `cancelled` record.
- A `running` job recorded without an identity (v1.2.x) whose pid now runs an unrelated, non-companion process is reconciled as failed instead of staying `running` forever; nothing is signalled.
- `SessionEnd` keeps the record (and its files) of a foreground job whose worker it could not stop — a refused or undelivered kill, or a job its time budget never reached — and logs `[codex] SessionEnd left <id> running: <reason>`; only a stopped, provably gone or pid-less job's record is removed.
- Subagent labels no longer depend on notification timing: buffered `thread/started` notifications are applied on replay.

### Added
- `setup --review-gate-model <model|inherit> --review-gate-effort <effort|inherit>` pins the stop-time review gate's model/effort independently of your Codex config (#769).
- The stop gate's block reason names the signal that killed the review task and always ends with the `/codex:setup --disable-review-gate` escape hatch (#589, #483).
- Model aliases resolve against the local Codex catalogue (`$CODEX_HOME/models_cache.json`, then `codex debug models --bundled`, hardcoded fallback last); adds the `astra` alias; `--effort` is validated per resolved model (#468, #703, #485).
- `CODEX_COMPANION_MODEL_CATALOG` overrides the catalogue source for tests.

### Changed
- `CODEX_REVIEW_GATE_MAX_ROUNDS` now defaults to 3 (was unbounded); set it to `0` explicitly to keep the pre-1.3.0 unbounded behavior (#548).
- `hooks.json` no longer carries a top-level `description` key (#459).
- `runCommand` reports `status: null`, not `0`, for a subprocess that timed out.

### Known limitations
- On Windows, kills issued from stored process records (cancel worker, `SessionEnd` cleanup, stale-broker replacement, broker teardown) are refused until process identity lands in v1.4.0; a leaked broker exits on its idle timeout once every client has disconnected, and `cancel` still sends the turn interrupt on a best-effort basis (`SessionEnd` does not).
- Foreground job records written by v1.2.x (no `pidIdentity`) are not killed at `SessionEnd` after upgrading to v1.3.0 (one-off).
- When `CLAUDE_PLUGIN_DATA` is unset (inside Claude Code the SessionStart hook normally sets it), the fallback state root under `os.tmpdir()` hashes `CLAUDE_PLUGIN_ROOT`, whose path includes the plugin version: job and broker state is orphaned on every plugin update, not only when upgrading from v1.2.x.
- Darwin identity checks use `ps lstart`, which has 1 s resolution.

Ported with reference to upstream PRs by ALV0612, Soumya95, kevin9327, mzl9039, sylvesterkaczmarek, mittalpk, SomSamantray, weivwang.

## 1.2.1 — 2026-09-21

### Fork changes
- Align rescue guidance with the current Codex model family and generic `codex-prompting` skill name.
- Keep diagnosis and investigation read-only unless the user explicitly requested file changes.

## 1.2.0 — 2026-08-28

### Merged from upstream pull requests
- #355 `SessionEnd` now terminates only the ending session's own foreground jobs; a workspace with any active job keeps its shared broker alive across `SessionEnd` instead of tearing it down out from under the worker, and the hook only clears its own broker-session record when the endpoint still matches (a replacement broker's record survives).
- #425 a PID-liveness reaper marks a `queued`/`running` job `failed` ("worker exited before completing") once its worker process is confirmed dead (`kill(pid, 0)` reports `ESRCH`), deletes the job's private one-shot request payload, and clears `requestFile`; a `queued` job with no recorded PID yet gets a 30 s grace window before it is reaped, covering a worker that died between spawn and the PID being recorded.

### Fork changes
- `task --await [--await-timeout-ms <ms>]` launches the same tracked job record as `--background`, then waits for it: exit 0 when the job completed, 1 when it failed or was cancelled, 3 when the default 540000 ms wait elapses while the job is still queued or running (prints a `Re-run: node "<abs>" result <id> --wait --timeout-ms 540000` hint).
- `--prompt-stdin` takes the prompt as raw stdin, stripping exactly one trailing newline and nothing else; the mutual exclusion against `--args-stdin`, `--prompt-file`, and a positional prompt is checked on the raw argv before any stdin is read, so a bad combination fails fast instead of blocking on stdin.
- `result <id> [--wait [--timeout-ms <ms>]]` exits 0 for any terminal job record — completed, failed, or cancelled alike, since this is retrieval, not a pass/fail signal — and exits 3 with the same resumable hint when the job is still active and `--wait` was not given; `--json` returns `{ job, storedJob }`.
- Fixed upstream #498/#524: `result <id>` on a still-`queued`/`running` job used to throw "No job found for `<id>`"; it now reports the job's real status plus the `result … --wait` hint, exit 3.
- `--await-timeout-ms` and `result --timeout-ms` are validated as finite positive integers (rejects `0`, negatives, fractional, and non-numeric values).
- Worker-survival caveat: the detached worker outlives the companion only when the companion returns on its own via exit 3 — a host process-tree kill (e.g. Claude Code's Bash tool timeout) kills the worker too, so keep `--await-timeout-ms` below the host's own timeout.
- The worker's PID is now recorded right after spawn (`updateJobPid`), so a `cancel` issued while a job is still `queued` has a process to signal; `cancel` also releases the job's private one-shot request payload itself, since a cancelled job is terminal and the reaper never revisits it. The parent never rewrites the job JSON after the spawn — that read-modify-write could put a queued snapshot over a record the worker had already completed, losing its `result`, `threadId` and `turnId` while the state index already said terminal. The PID goes into an atomic `jobs/<id>.pid` sidecar (write + rename) plus the existing pid-only index patch; readers (`cancel`, the reaper, `SessionEnd` cleanup) take `job.pid ?? sidecar` and never read a sidecar for a terminal job, and the sidecar is deleted with the job's terminal write, reap, cancel or prune.
- `SessionEnd` now reaps dead background workers before deciding whether an active background job should keep the broker alive, so a hard-killed (e.g. OOM/`SIGKILL`) worker can no longer pin a broker and its job's private payload alive indefinitely.
- `/codex:rescue` and the `codex-rescue` agent are now a single `node … task --await --prompt-stdin <flags> <<'CODEX_PROMPT_<random>'` call each, replacing the old two-Bash-call `mktemp`/`trap`/`status --wait`-poll-loop dance; the per-call random delimiter suffix now only has one heredoc to protect (the request prose) since flags travel on the command line and there is no second `--args-stdin` heredoc anymore; on exit 3 the only allowed follow-up is re-running the printed `Re-run:` hint for that same job.
- The resume decision (`task-resume-candidate --json` + one `AskUserQuestion`) is now made once, before the synchronous/`--background` split, so both paths get the same explicit `--resume-last`/`--fresh` flag; a `--background` handoff never resumes silently — the agent runs fresh unless it is handed an explicit `--resume-last` from that shared decision.
- `rescue.md`'s `allowed-tools` is back to `Bash(node:*), AskUserQuestion, Agent` (widened to bare `Bash` in 1.1.0 only to support the removed two-Bash-call flow).
- `--turn-timeout-ms <ms>` (or `CODEX_TURN_TIMEOUT_MS`) on `task`, `review`, and `adversarial-review` bounds a single Codex turn: on expiry it sends `turn/interrupt` and returns a structured failed result ("turn timed out after `<ms>` ms") instead of hanging or throwing; default is `0` (unbounded, unchanged behavior); the budget is persisted into `--background`/`--await` job requests so detached workers run under the same limit; the timeout now waits up to 10 s for the turn's terminal notification after `turn/interrupt` instead of declaring the turn dead the moment the RPC answers, and an unacknowledged interrupt is reported as such ("interrupt not acknowledged — the turn may still be running in the shared runtime, check status or cancel") — on a non-broker transport the app-server it owns is closed so the runaway turn dies with the process.
- Documented: with `CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS=0`, a broker kept alive by an active background job across `SessionEnd` never exits on its own — the idle self-terminate safety net from #457 is disabled in that configuration.
- Known limitations: `kill(pid, 0)` reads a zombie process as alive and cannot detect PID reuse, so the reaper can occasionally misjudge a dead worker's liveness (documented in `lib/tracked-jobs.mjs`); a `turn/start` call that never answers is still unbounded — `--turn-timeout-ms` only covers the window after `turn/start` resolves.
- `task --await` jobs are recorded as background jobs (they survive SessionEnd and keep the broker while active, bounded by the reaper and the idle timeout).
- The legacy-request move is limited to `queued` records, and every terminal write releases the job's private payload. A worker consumes its request *before* `runTrackedJob` flips the record to `running`, so staging a payload for a running legacy job would have written plaintext `--config` values that nothing reads and nothing deletes; `runTrackedJob` now drops the payload file alongside the PID sidecar on both its terminal paths, so a payload the worker never consumed cannot outlive the job either.
- Migrating a 1.1.1 record moves its raw request into a fresh 0600 `jobs/<id>.request.json` before the record loses it, for jobs that are still `queued`. 1.1.1 wrote no private payload, so the record was the only copy — and it is exactly what a worker falls back to, which would have started Codex with `"[redacted]"` in place of real `--config` values (auth headers included). No record is left unredacted on disk any more.
- Records written by 1.1.1 are redacted too: `--config` values are stripped at the read boundary every `status`/`result` output crosses (`loadState` and the job-file reader), and the same read rewrites the index and the job file once so the values stop living in long-lived state. Redaction now has a single implementation, `redactConfigValues` in `lib/state.mjs`.
- A tracked job record never stores `--config` **values** any more: it keeps the keys and writes every value as `[redacted]`, because classifying secrets by key name (`/key|token|secret|auth|password/i`) missed real credentials such as a `http_headers.Cookie` override, which then reached `state.json`, the job file, `status --json` and `result --json`. The real values still reach Codex — they live only in the private 0600 `jobs/<id>.request.json` the worker consumes.
- `SessionEnd` no longer shuts the shared broker down while **any** job in the workspace is still `queued`/`running` — the check used to count only jobs flagged `background: true`, so another Claude session's foreground run (which survives this session's own-jobs-only cleanup) had its runtime pulled out from under it. The check runs on the state left behind by that cleanup and, as before, reaps dead workers first so a killed worker cannot pin the broker.
- `state.json`, job files and the private request payload are now written atomically (sibling temp file + `rename`). A reader that caught a plain `writeFileSync` mid-flight parsed a truncated — often zero-byte — file, and since `loadState` answers a parse failure with an empty job list, that read looked exactly like an idle workspace: a `SessionEnd` landing in that window could shut the shared broker down under a live job (and the reaper/`cancel` paths could miss active jobs the same way).
- The reaper now reconciles a terminal job file back into the state index instead of returning it to the current caller only: a worker that died between its terminal `writeJobFile` and its `upsertJob` left an active index entry that `assertThreadIsFree` (which now also reads the reaped list) saw as a phantom running job, blocking every later resume of that thread.
- `close()` on a direct app-server is idempotent as well as bounded: the deadline used to apply to the first call only, and every later call awaited process exit with no bound at all. The turn timeout closes twice by design (once to kill the runaway turn, once on the way out of the run), so the single case the deadline exists for was the one that still hung.
- A bounded turn now always ends in a terminal job record. The acknowledgement window after `turn/interrupt` is a referenced timer raced against the transport's own exit, so an app-server that answers the interrupt and dies can no longer let the companion exit with the job still `running` (and no longer costs the full 10 s wait), and closing a directly owned app-server escalates stdin EOF → `SIGTERM` → `SIGKILL` with a hard 5 s deadline instead of awaiting process exit forever.
- Documented: partial output on a timed-out turn is best-effort — only items Codex had already completed are kept, so a turn interrupted mid-message reports less text than Codex produced.
- The reaper reads the authoritative job file **before** it looks at PID liveness, for every active index entry: `kill(pid, 0)` reads a zombie as alive and cannot see a recycled PID, so a job whose file was already terminal could keep a phantom `running` index entry — blocking resume on its thread and keeping `SessionEnd` from ever releasing the broker — for as long as anything held that PID. Liveness is now only consulted for jobs whose own file still says they are active.
- `review`/`adversarial-review` now persist `--background` on the job record, so a review dispatched to outlive its session (`nohup … --background &`) keeps its record — and with it `/codex:status` and `/codex:result` — after that session ends.
- Shutdown-if-idle counts every connected client, not only those that have already sent a message: a client is a client from the moment it is accepted, and `CodexAppServerClient` connects before it writes `initialize`, so a shutdown landing in that gap killed the broker under it. The readiness probe now closes its connection fully before reporting the broker up (an open probe would otherwise read as a phantom client), and a client whose broker connection is dropped before `initialize` is answered falls back to its own app-server instead of failing the run.
- The `broker/shutdown` handshake is framed by newline and matched by request id, and it is bounded (5 s). A socket carries bytes, not messages, so a `{"busy":true}` reply split across two `data` events used to fail to parse and be read as "not busy" — tearing down a broker in the middle of another session's turn — while a peer that connected and stayed silent blocked `SessionEnd` forever. An unanswered or unparsable handshake is now reported as unknown, and `SessionEnd` treats anything but a confirmed "not busy" as a reason to leave the broker (and its record, pid file and endpoint) alone.
- The state-lock timeout carries a typed `code` (`CODEX_STATE_LOCK_TIMEOUT`), and `SessionEnd` absorbs only that. It used to recognise the timeout by matching "state lock" in the message, which would equally have swallowed the lock's own integrity error — or any filesystem error whose path happens to contain the phrase — reporting a real cleanup failure as a spent budget and exiting 0. Anything that is not the typed timeout now fails the hook as before.
- `CODEX_COMPANION_SESSION_END_BUDGET_MS` can only *shorten* the SessionEnd budget. The hook timeout in `hooks.json` is a fixed number that no environment variable can raise, so an override above the 12 s ceiling would have put the deadline past the point where Claude Code kills the hook — the exact failure the budget exists to prevent. A larger value is now refused with a note naming it and the ceiling.
- `SessionEnd` runs to one absolute budget (`SESSION_END_BUDGET_MS`, 12 s; `CODEX_COMPANION_SESSION_END_BUDGET_MS` can only shorten it): the workspace state lock, each broker handshake, the busy retries and the teardown probe are each clamped to what is left of it, and a spent budget is logged (`budgetExhausted=true`) and the broker left alone. Those bounds add up past any single one of them — the reaper alone takes the lock once per dead job — so a `busy` answer followed by a broker that stopped answering, or a couple of dead jobs behind a wedged lock holder, used to run past the hook timeout and be killed mid-decision. A lock the hook cannot take is now reported in that decision line rather than crashing the hook. `hooks/hooks.json` raises the `SessionEnd` timeout from 5 s to 15 s, above the worst case, and a test asserts it stays above the budget so the two numbers cannot drift.
- `SessionEnd` no longer takes a single `busy` answer as final. The broker counts every connected socket as a client, so a worker this hook has just reaped can still show up as one until its close event is processed; the handshake is now retried every 100 ms for up to 1 s before the broker is left alone. A broker that is genuinely serving another session stays busy for the whole window and keeps its record, endpoint and pid file, as before. Every SessionEnd decision — active jobs, busy, unconfirmed, teardown — is now written to stderr; the ones taken after the handshake carry the retry count.
- The broker has exactly one shutdown and one exit. Both signals, the `broker/shutdown` RPC and the idle timeout now join the same memoized teardown, and the process leaves only once it has finished: a second trigger used to get an immediate `return` and exit out from under the first — orphaning the app-server child mid-kill and leaving the endpoint socket, the pid file and the ownership record behind. That record is now cleared last, with the rest of the cleanup, instead of before the teardown starts.
- The broker can no longer be made to ignore `SIGTERM`. Its shutdown awaited `server.close()`, which fires only once every connection has closed, and `socket.end()` is a graceful half-close — so one client that never answered the FIN (a wedged peer, or one whose process was already gone but whose close had not been processed yet) left the shutdown hanging and the signal handler never reached `process.exit(0)`. A `SessionEnd` that signalled such a broker went on with its teardown while the process stayed alive. Connections now get a 1 s grace to close and are destroyed after it.
- Releases ship as GitHub Releases (title `codex-plugin-cc vX.Y.Z`) with the `npm pack` tarball and its SHA-256 attached; `release-verify.yml` re-runs the gate on the published tag; procedure in `docs/RELEASING.md`.
- The broker itself now refuses `broker/shutdown` while any other client is connected (replying `{ "busy": true }` and continuing to serve), and `SessionEnd` treats that refusal as "leave everything alone". The hook's active-job check is only a snapshot: another session could enqueue a job and connect in the gap before the shutdown RPC, and the broker used to shut down regardless, killing that turn. A broker kept alive this way is reaped by its own idle timeout — except with `CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS=0`, where a client that stays connected keeps the broker alive until the operator stops it.
- The ticket lock fails closed: a directory listing, a read or a `stat` that fails (permissions, I/O) aborts the acquisition instead of being read as an empty queue, an unowned entry or an infinitely old one — only `ENOENT` is an answer, meaning the entry left the queue. Junk entries (content that reads but does not parse; entries are published by rename, so a live holder's is never half-written) are still aged out after 2 s. Every blocker is judged before any is evicted, so a verdict that fails partway leaves the queue exactly as it found it: a failed acquisition removes nothing but its own entries and never runs the callback. The bounded wait is checked before every scan after the first, so a blocker that cannot be cleared ends in the timeout error rather than a hot loop, and the poll pause is skipped only after an eviction that actually happened — an abandoned entry this process may not remove no longer hammers the filesystem for the whole budget — while an uncontended lock is still taken whatever the budget was.
- The workspace state lock is a Lamport bakery on files (`state.lock.d/`): an acquirer creates `choosing.<token>`, takes a number one above the highest ticket on display, creates `<n>.<token>.ticket`, drops its `choosing` file, and holds the lock once no foreign `choosing` file remains and no ticket sorts before its own (by number, ties by token). Releasing is one `unlink` of its own ticket. Nothing shared is ever replaced or removed: every name is unique to one acquisition and every file's content is immutable, so a verdict about a file cannot go stale before it is acted on — which is what every previous design (mkdir + holder file, rename-aside takeover, tombstone fences) could not guarantee, since POSIX has no conditional replace. Only entries whose owner is provably gone are cleared, on the unchanged contract: dead PID → at once; unreadable entry → after 2 s; unusable PID → after 30 s; live PID → never, with the wait error naming that PID and its exact ticket file. A pre-1.2.0 `state.lock` directory is left untouched.
- Every read-modify-write of `state.json` now runs under a cross-process workspace lock (the ticket lock above; 25 ms polling and a 5 s bound). Atomic writes only stopped torn reads: two processes could still read the same file, and the one that wrote last would treat every job the other had added as deleted — pruning that job's file, private payload, PID sidecar and log. `updateState`, `upsertJob`, `updateJobPid`, `saveState` (whose prune is a diff of the snapshot it read), the reaper's reconciliation, `cancel` and the `SessionEnd` cleanup all re-read inside the lock; readers (`status`, `result`, `listJobs`) stay lock-free.

## 1.1.1 — 2026-08-28

- Broker idle self-terminate (upstream #457): the shared Codex runtime exits after 30 minutes without a connected client (`CODEX_COMPANION_BROKER_IDLE_TIMEOUT_MS` / `--idle-timeout`), so idle brokers and their app-server children no longer accumulate (#543).
- Broker lifecycle races found in #457: a broker that self-terminates on idle now drops its `broker.json` ownership record (a later `SessionEnd` could otherwise signal a recycled PID, and `status` could advertise a dead endpoint), teardown verifies the recorded PID really is this session's broker before signalling it, and the broker stops listening before it closes its app-server child so a client connecting mid-shutdown is refused instead of being served and then failing its first RPC.
- Test suite no longer leaks fake `codex app-server`/broker processes (5 s idle timeout in the test environment; CI fails if any `codex-plugin-test-*` process survives).
- Rescue shell blocks use `command rm -f --` in their cleanup trap (no noise from `rm` aliases such as `trash`).

## 1.1.0 — 2026-08-27

Fork of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 1.0.6 (`db52e28`). Marketplace `cbepx`, plugin name unchanged (`codex`).

### Merged from upstream pull requests
- #616 accept `max` and `ultra` reasoning efforts
- #688 resolve model aliases on `review` / `adversarial-review`
- #426 `on-request` approval policy for `--write` task runs
- #501 answer MCP elicitation requests instead of rejecting them
- #608 rescue agent awaits the delegated result instead of returning a placeholder
- #690 explicit Bash blocks in `status`/`result`/`cancel`/`transfer` commands (pass permission classifiers)
- #547 unknown flags are CLI errors, never part of the prompt; `--help` prints usage and exits 0
- #645 / #644 job records store resolved model/effort/sandbox; reasoning start is logged
- #672 SessionStart hook timeout raised; #668 idempotent `CLAUDE_ENV_FILE` exports; #682 stop gate fails closed on malformed input; #396 `CODEX_REVIEW_GATE_MAX_ROUNDS`

### Fork changes
- Slash-command arguments reach the companion through a quoted heredoc on stdin (`--args-stdin`) instead of a shell string: Claude Code substitutes `$ARGUMENTS` before bash runs, so `$(...)`/backticks in a prompt used to execute on the host shell, outside Codex's sandbox. Rescue job ids are validated before use. `/codex:rescue` keeps the two channels separate — the request prose goes to `--prompt-file` through its own quoted heredoc so quotes, backslashes and newlines survive byte-exact, while `--args-stdin` carries only runtime flags — and randomizes both heredoc delimiters per call; the other seven command bodies keep the fixed `CODEX_ARGS` delimiter because their payload is only flags and job ids.
- Approval requests (`execCommandApproval`, `applyPatchApproval`, `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`) are answered with each type's refusal variant instead of a `-32601` protocol error that made `--write` turns fail or hang.
- Background task records are written before the worker is spawned (a fast worker used to find no record and exit while the launch reported `queued`), and the worker reads the full request — including `--config` values — from a private one-shot `jobs/<id>.request.json` (mode 0600); the job record `status`/`result` echo keeps secret-looking config values redacted.
- Model and reasoning effort are sent per thread via `thread/start.config` (`model`, `review_model` for native review, `model_reasoning_effort`); generic `--config` pairs are applied first, dedicated flags override them; `--effort` now works on `review` and `adversarial-review`.
- Repeatable `--config key=value` on `task`, `review`, `adversarial-review` forwards any `config.toml` override to the thread (values are JSON-parsed; quote a literal string as `'"true"'`). Prompt-taking commands stop option parsing at the first positional, so prompt text like `ls -R` is never mis-parsed.
- `--resume-last` opens a fresh app-server session (cold resume) so `--config`, sandbox and approval policy take effect, and never sends `model` on `thread/resume` (it would drop the persisted model); the resumed turn's model/effort ride on `turn/start`.
- All MCP elicitations are declined (no operator is present); URL/form flows must be completed in an interactive Codex session.
- `/codex:rescue` is synchronous by default without the `Agent` tool: `task --background` → `status --wait` in ≤9-minute slices (job id carried literally between Bash calls) → `result`; launch failures stop immediately with visible stderr; `Agent` only for `--background`; `--write` is never added unless the user explicitly asked Codex to modify files.
- `/codex:rescue` asks before continuing an existing Codex thread (`Continue current Codex thread` / `Start a new Codex thread`) instead of resuming silently; its `allowed-tools` is now `Bash, AskUserQuestion, Agent` because the body is multi-command shell.
- A resume refuses to start a second turn on a thread that a queued or running job is still using, including a job from another Claude session.
- Model aliases: `sol`, `luna`, `terra`, `mini` (plus `spark`); rescue agent has no pinned `model:`; runtime skill mentions `$agent-compat:skill-router` for uncommon domains.
- Stop-gate script timeout (13 min) is below the hook timeout (15 min); `spawnSync` uses `SIGKILL` and a 16 MiB buffer.
- Hermetic test environment (`tests/test-env.mjs`); CI on push; `npm run build` type-checks the JSDoc.

## 1.0.6 and earlier
See upstream releases: https://github.com/openai/codex-plugin-cc/releases
