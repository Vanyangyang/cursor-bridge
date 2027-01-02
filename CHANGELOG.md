# Changelog

All notable changes to Cursor Bridge are documented here.

The project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Optional SDK source:** `CURSOR_BRIDGE_DO_SOURCE=sdk` runs `cursor_do` and `cursor_context_engine` through the official `@cursor/sdk`, for Cursor desktop builds that refuse the debugging port. Off by default; see [docs/sdk-source.md](./docs/sdk-source.md).

## [7.0.0] - 2026-11-15

**Primary route shift:** **CCE CLI (`cli`)** is now the primary maintenance route and the default CCE source on fresh installations (existing saved `cce-source.json` preferences are preserved intact). **Grok Build Supervisor** enters maintenance-only status (kept in the repository and packaged intact, deprioritized from Cursor Bridge's main headline and Quick Start).

### Breaking / Default Change

- **Default CCE Source Promoted to `cli`:** `readCcePreferences` now defaults to `source: 'cli'` when no `cce-source.json` file exists. Existing `cce-source.json` configurations are never overwritten on upgrade; switch back any time with `/cce ide` or `cursor_cce(action="set", source="ide")`.
- **Migration & Required Setup (6.x → 7.0.0):** Upgrades that have not previously persisted `%APPDATA%\cursor-bridge\cce-source.json` default to `cli` after updating. To use `cli`, install the official Cursor CLI (`irm 'https://cursor.com/install?win32=true' | iex` on Windows PowerShell or `curl https://cursor.com/install -fsS | bash` on macOS/Linux), sign in with `cursor-agent login`, configure an explicit named model and effort (`cursor_model(action="set", target="cce", ...)`—`Auto` and `default` are rejected), run `/cce doctor`, and initialize the project with `cursor_init`; to remain on desktop IDE instead, run `/cce ide` once to persist `ide`.

### Added

- **CCE CLI MCP Isolation:** Run official CCE CLI child processes with a private `CURSOR_DATA_DIR` and write `projects/<slug>/mcp-disabled.json` from enumerated user, project, and plugin MCP server IDs so CCE turns do not wait on external/remote MCP servers or recursively re-spawn the bridge. Fail open on enumeration or filesystem errors and support opt-out via `CURSOR_BRIDGE_CCE_CLI_MCP=native`.
- **Official CLI Preflight Cache:** Cache official `inspectCursorCli` results by CLI identity key with `CURSOR_BRIDGE_CLI_INSPECT_TTL_MS` (default `300000` ms, `0` disables caching), deduplicate concurrent inspections with per-caller abort isolation, force refresh on `cursor_init`, and invalidate automatically on identity/source/model changes or CLI failures. Own-key `cli_provider` continues to bypass this cache.
- **Warm Account CLI ACP Pool:** Add a persistent single-root account CLI `acp` process manager (`cursor-cli-acp.mjs`, pool size 1) with parameterized model picker (`_meta.parameterizedModelPicker: true`), strict two-step `model` / thinking / `fast` / `mode="ask"` configuration read-back verification (`String()` normalized), read-only permission denial (`session/request_permission`), explicit `-32601` rejection for `fs`/`terminal`/host RPCs, pre-dispatch-only fallback to one-shot `--print` on cold start or pre-prompt incompatibility, and process-tree shutdown cleanup on host close/signals. Configurable via `CURSOR_BRIDGE_CCE_CLI_ACP`, `CURSOR_BRIDGE_CCE_CLI_ACP_IDLE_MS`, `CURSOR_BRIDGE_CCE_CLI_ACP_MAX_AGE_MS`, and `CURSOR_BRIDGE_CCE_CLI_ACP_FAIL_TTL_MS`.
- **Independent CLI CCE Concurrency Channel:** Decouple `cli` CCE queries from the IDE FIFO lock via `activeCli` and `CURSOR_BRIDGE_CCE_CLI_CONCURRENCY` (default `3`, range `1..8`) while preserving global orphan blocking on uncertain termination, `cursor_init` workspace mutation guards, and `shutdownCli()` cancellation of active and queued CLI jobs.
- **Reliable CLI Diagnostics & Recoverable Init:** Broaden env-scoped CLI launcher discovery (`cursor-agent.ps1`/`.cmd`/`.exe`, `.local/bin`, `.cursor/bin`) and tolerate non-date `versions/` folders cleanly; attach structured `diagnosticCategory` (`network`, `auth`, `trust`, `rate_limit`, `model`, `timeout`, `unknown`) without exposing raw stderr; add `verifyCursorCliModelSelection` and preload file preflight (`CURSOR_CLI_PROVIDER_PRELOAD_MISSING`); add non-mutating `cursor_cce(action="doctor")` diagnostics; and return structured recoverable `{ ready: false, bindingPersisted: true, status, errorCode, availableModelsSample, nextStep }` from `cursor_init` when CLI setup/login/model selection is incomplete (excluding explicit cancellations).
- **Verification & Install Robustness (`7.0.0`):** Add isolated end-to-end CLI/ACP stdio MCP smoke check (`npm run smoke:cli` / `test/smoke-cli-mcp.mjs`) and full bundle/manifest/staging verification (`npm run verify:install` / `scripts/verify-install.mjs`); stop `findCursorExeDetails` from ignoring an explicit missing `CURSOR_EXE` override so offline tests cannot spawn real `Cursor.exe`; add `createIsolatedTestEnv` in `scripts/test.mjs`; and strengthen CI checks (including committed bundle freshness check on Windows and expanded macOS CLI/ACP test coverage). `pi-cursor-bridge` **0.5.0** and `vanyangyang-cursor-bridge` **0.4.0** embed Cursor Bridge **7.0.0**; Grok Build Supervisor remains **0.4.3**.

## [6.2.0] - 2026-11-01

**CLI status: experimental, not stable.** Both the account CLI source and own-key `agent-local` route are experimental opt-ins. IDE/Agents remains the default and is recommended for regular use.

### Added

- Configure an explicit own-key CLI provider through `cursor_cce.cli_provider`. The official `agent-local` Node build retains Cursor's Agent loop and local tools; a separate preload adapts only the OpenAI-compatible Responses wire.
- Verify provider model availability before dispatch, enforce the frozen model and effort on every request, and require matching server responses before accepting the complete CCE result. Provider failures never fall back to account billing, IDE, Auto or another model.
- Keep credentials in a referenced local file, outside argv, inherited environment, prompts, provider errors and result diagnostics. Native settings and permissions remain isolated per invocation. CLI/IDE source switches and server restarts preserve provider settings.
- Ship the provider preload in native plugin, Pi and generic MCP distributions. Pi wrapper 0.4.0 and generic MCP wrapper 0.3.0 embed Cursor Bridge 6.2.0; Supervisor remains 0.4.3.

### Validation

- Real MCP CCE retrieval completed through the official Windows local CLI with an own-key Responses provider while IDE CDP was unavailable. Server model/effort receipts, verified source anchors, source round trips, restart persistence, disabled delegation and unchanged native settings are covered in [6.2.0 verification](./docs/cce-local-provider-6.2.0-verification.md).

## [6.1.0] - 2026-10-31

### Added

- Persist CCE source selection through `cursor_cce` and the packaged `/cce cli`, `/cce ide`, and `/cce` skill/command. The user-config preference survives restarts and plugin replacement; each queued query keeps its admitted source and model snapshot.
- Run the same CCE prompt, workspace/provenance admission, FIFO queue and result contract through a fresh local Cursor Agent CLI Ask process. CLI initialization and retrieval do not require the IDE. Directory and complete multi-root JSONC `.code-workspace` targets are supported.
- Verify Cursor CLI branding, advertised model/effort, initialization workspace and session, and a complete successful terminal result followed by process exit. Prompts use stdin with no shell interpolation. CLI cancellation and host disconnect stop the owned execution; uncertain termination retains a reservation and never falls back to IDE or another model.
- Isolate native CLI preference writeback in a private per-invocation configuration, preserving the original settings and permissions. Add private recursion guards for Bridge tools, and keep native authentication, project rules and other MCP configuration in their native locations.

### Validation and distribution

- Focused acceptance and its limits are recorded in [6.1.0 verification](./docs/cce-cli-6.1.0-verification.md).
- Repository regression passed 548/548, the unchanged Supervisor passed 147/147, and rebuilt MCP CLI retrieval completed with Grok 4.7/high while IDE CDP was unavailable. Both source selections persisted across server restarts; native CLI settings and permissions remained unchanged in the private-profile acceptance.
- `pi-cursor-bridge` 0.3.0 and `vanyangyang-cursor-bridge` 0.2.0 embed Cursor Bridge 6.1.0 and its source-switch skill/prompt. Grok Build Supervisor remains 0.4.3.

## [6.0.11] - 2026-10-29

### Fixed

- Read a strict committed model configuration from the exact writable composer's model trigger in normal and minimal modes. Already-matching model/effort selections no longer require opening or cleaning up the model menu.
- Prove the current React branch, single non-Auto selection, unique parameters, and Agent ownership before accepting configuration evidence. Unproved Agent caches, multiple models, and conflicting effort fields cannot authorize the shortcut.
- Freeze the verified Agent/composer identity and recheck the actual configuration before FIFO, parallel, continued-session, and fallback sends. Configuration changes stop submission; rechecks after Enter preserve possible-send uncertainty.
- Wait for ownership links when a picker is already expanded instead of clicking its trigger and closing it.
- Keep the task's renderer active through a scoped CDP override so hidden Cursor pages finish closing project popups and release their blocking backdrops. Restore the override in `finally` and close the session without moving the native window.
- Recognize the current Auto toggle and disable it once before locating a named model. Require the same composer, menu identity, and explicit off state; ambiguous or unavailable controls cannot authorize submission.

### Validation and distribution

- Three fresh live Agents passed configuration verification and pre-send checks while every model-menu operation was forced to fail; no prompt was submitted by that check. Automated and rebuilt-bundle evidence is recorded in the [verification scope](./docs/cursor-6.0.11-verification.md).
- Final repository regression passed 509/509 and the unchanged Supervisor passed 147/147. Rebuilt MCP CCE and read-only FIFO completed with Grok 4.7/high even when all model-menu operations were deliberately unavailable.
- `pi-cursor-bridge` 0.2.11 and `vanyangyang-cursor-bridge` 0.1.9 embed Cursor Bridge 6.0.11. Grok Build Supervisor remains 0.4.3.

## [6.0.10] - 2026-10-28

### Fixed

- Recognize Cursor's searchable project dialog and listbox, resolve basename-only rows through their committed local file-URI metadata, and retain the registered workspace ID when selecting among same-path Worktree entries.
- Search the complete path when Recents omits the requested project, wait within a bounded budget, and close a remaining project dialog only through its matching expanded trigger before model selection.
- Use each model row's parameter Edit button, including controls revealed on hover, with fresh coordinates and selected-state checks. Move the pointer away from model previews before dismissing menu layers.

### Validation and distribution

- Added project-picker and parameter-control regressions while retaining the existing React-current-tree, composer ownership, cancellation, and pre-submission checks. Focused Cursor 3.27.22 Agents Window evidence is recorded in the [verification scope](./docs/cursor-6.0.10-verification.md).
- Repository regression passed 479/479, the unchanged Supervisor passed 147/147, and rebuilt stdio checks passed. Focused Grok 4.7/high CCE and read-only FIFO requests completed with explicit result collection.
- `pi-cursor-bridge` 0.2.10 and `vanyangyang-cursor-bridge` 0.1.8 embed Cursor Bridge 6.0.10. Grok Build Supervisor remains 0.4.3.

## [6.0.9] - 2026-10-09

### Fixed

- Recover a model trigger covered by a transient Cursor menu with at most three Escape attempts. Re-read the menu, owner, and hit-tested coordinates before clicking; dialogs, changed owners, cancellation, and already-open model menus remain protected.
- Search the complete local workspace path when the project picker's Recents list omits it. Re-read the filtered rows and retain the committed React identity checks; an already-expanded project menu is no longer toggled closed.
- Honor Cursor's explicit Agent Window startup preference before older last-closed IDE records. Read only the two native preference keys through optional built-in SQLite support; unsupported runtimes or unreadable databases retain the existing last-window behavior.

### Validation and distribution

- Repository regression: 457 tests passed. Cursor 3.23.23 reproduced the covered trigger and verified recovery, exact workspace selection, and a complete Grok 4.7/high CCE result.
- Cursor 3.24.9 was detected and its native startup preference was read successfully. Cold launch, CCE, FIFO, parallel execution, and hidden-mode acceptance on 3.24.9 remain pending because the existing Cursor process has no CDP connection. This release does not claim full 3.24.9 compatibility; see the [verification scope](./docs/cursor-6.0.9-verification.md).
- `pi-cursor-bridge` 0.2.9 and `vanyangyang-cursor-bridge` 0.1.7 embed Cursor Bridge 6.0.9. Grok Build Supervisor remains 0.4.3.

## [6.0.8] - 2026-10-03

### Fixed

- Replace the model picker's single 450ms wait with bounded polling. If the same enabled, hit-tested trigger explicitly remains closed, allow one guarded activation through its normal click handler; never toggle a menu already reported open.
- Resolve the trigger from the unique writable composer, follow exact root/submenu accessibility links, and wait for an enabled, stable, hit-tested point instead of choosing global coordinates.
- Preserve cancellation, model/effort confirmation, and transport errors; include the last trigger, menu, and attempts in pre-send failure diagnostics. Exhausting the polling budget no longer creates a 1ms read that hides those observations.

### Validation

- The released 6.0.7 bundle fails a controlled 600ms render delay at 450ms; patched 6.0.8 opens it with one click. The original screenshot's transient scene is not assumed to be reconstructed.
- A real Cursor fault-injection check swallowed exactly the first native trigger click: released 6.0.7 failed at 470ms; patched 6.0.8 opened at 950ms with zero submitted tasks.
- Added 44 meaningful picker regressions and retained persistent Grok 4.7/high preferences. Full regression and live scope are recorded in the [patch verification](./docs/cursor-6.0.8-model-picker-verification.md).
- `pi-cursor-bridge` 0.2.8 and `vanyangyang-cursor-bridge` 0.1.6 embed Cursor Bridge 6.0.8; Grok Build Supervisor remains 0.4.3.

## [6.0.7] - 2026-10-02

### Fixed

- Preserve lifecycle recovery actions, retry steps, retryability, and the detected Cursor executable across the Supervisor IPC client, so an already-running Cursor without Bridge access returns the specific normal-exit recovery instruction through `cursor_init`.
- Match Cursor 3.23 project rows by exact local file-URI metadata and prove their current React tree before selection; basename-only rows, stale alternates, remote identities, and ambiguous matches cannot redirect a request.
- Collect Agents History from collapsed section headers as well as expanded lists, restoring draft-to-durable identity promotion and parallel execution without expanding the sidebar.
- Cancel only the exact running Agent in Cursor 3.23's conversation shell, with unique scoped Stop controls and the existing expected-Agent checks; retain the legacy IDE path.
- Verify the IDE's hidden model and reasoning effort through its exact composer's committed React model-trigger props, without opening a popup or invoking selection callbacks. Auto, stale branches, and ambiguous configuration fail before submission.
- Make the opt-in cancellation harnesses follow durable task identity and request full IDE diagnostics before exercising cancellation.

### Validation

- Full repository regression passed 381/381; the unchanged Supervisor passed 147/147 plus MCP smoke. All four runtime bundles rebuilt and root/Pi/generic Cursor Bridge stdio smokes passed with version 6.0.7.
- Cursor 3.23.12 live acceptance passed Grok 4.7/high CCE, FIFO, exact cancellation, and hidden CCE followed by normal restoration in both UI types; Agents Window parallel execution, persistent-session restart/unread recovery, and new-workspace admission also passed. Both close orders restored exactly one last-closed window type.
- The real unconnected initialization returned the concrete normal-exit recovery instruction with unchanged preferences and zero submissions. Attached fallback used an injected IPC policy denial against real CDP; it is not a real OS policy test.
- Hidden model verification rejects Auto or model/effort mismatches; use normal mode to change the selection first. Release-label loading and remaining platform limits are recorded in the [verification scope](./docs/cursor-3.23.12-verification.md).
- `pi-cursor-bridge` 0.2.7 and `vanyangyang-cursor-bridge` 0.1.5 embed Cursor Bridge 6.0.7; Grok Build Supervisor remains 0.4.3.

## [6.0.6] - 2026-09-22

### Fixed

- Require explicit workspace confirmation when the adapter has no host workspace identity; a saved default path no longer authorizes a new request.
- Check the optional `workspace_path` on CCE and `cursor_do` before submission, rejecting mismatches with structured `workspaceRecovery` guidance and `submissionStarted=false`.
- Recover initialization for a known target only when idle, then verify its exact registered file-URI identity before retrying the unsent request.

### Validation

- Full repository tests passed 316/316; the unchanged Supervisor passed 147/147 plus its MCP smoke test. All four runtime bundles rebuilt, and Codex/Claude plugin validation passed.
- A fresh native Codex task verified the confirmation gate, exact existing-workspace reuse, and both CCE and read-only `cursor_do` mismatch rejection without creating tasks.
- One correctly bound read-only CCE returned `CCE_SEARCH_RESULT`; source anchors were checked locally, final status was idle without queued or blocking work, and Grok 4.7/high preferences were preserved.
- Native acceptance used the fixed 6.0.5 cache before this version-only release bump. New-workspace registration, cross-restart stability, and exact 6.0.6 host pickup were not revalidated in that run.
- `pi-cursor-bridge` 0.2.6 and `vanyangyang-cursor-bridge` 0.1.4 embed Cursor Bridge 6.0.6.

## [6.0.5] - 2026-09-22

### Changed

- Published the dedicated `vanyangyang-cursor-bridge` wrapper through its own `publish-cursor-mcp.yml` npm Trusted Publishing workflow and package-specific release tags. Its `cursor-bridge-mcp` command points directly at the executable bundle so the bundle's main-entry guard starts the MCP server.

### Fixed

- Match model names symmetrically when older preferences include the `Cursor` provider prefix but Cursor 3.21 picker rows omit it, so stored names such as `Cursor Grok 4.6` and canonical names such as `grok-4.7` select the current model rows.
- Verify Cursor 3.21's current `reasoning_effort` field while retaining the legacy `effort` fallback, preventing a correct Grok 4.7/high selection from failing before prompt submission.

### Validation

- Full repository tests passed 304/304 and the production bundle rebuilt successfully.
- CDP verification selected `Grok 4.7 High` with internal model name `grok-4.7` and `reasoning_effort=high` before prompt submission.
- A native read-only FIFO `cursor_do` task completed after cache refresh with requested `grok-4.7`/`high`, applied `Grok 4.7 High`, and made no file changes.
- `pi-cursor-bridge` 0.2.5 and `vanyangyang-cursor-bridge` 0.1.3 embed Cursor Bridge 6.0.5.

## [6.0.4] - 2026-09-21

### Added

- Added an AI-read install playbook so a generic MCP host can copy one sentence to its current client, let that client install the committed MCP bundle and skills, and report against a fixed completion standard.
- Added dedicated generic npm wrappers `vanyangyang-cursor-bridge` and `vanyangyang-grok-build-supervisor` so other MCP hosts do not borrow the Pi packages. The playbook prefers those wrappers, falls back to a durable git checkout on registry `E404`, and forbids the unrelated taken name `cursor-bridge-mcp`.

### Fixed

- Apply Cursor 3.21's separate root Model and Effort controls in the correct order, then verify `Cursor Grok 4.6` and `high` before prompt submission.
- Select the exact registered local path from Cursor 3.21's project picker when one repository section groups multiple worktrees, and verify the created Agent's workspace ID before filling a prompt.
- Exclude Cursor 3.21 preview-card popups from blocking-dialog detection while preserving fail-closed handling for real dialogs.
- In minimal mode, verify the hidden selected Agent's exact `modelConfig` instead of requiring a model popup that Cursor 3.21 no longer renders while hidden.
- Recognize standard macOS `Cursor.app/Contents/Resources/app/` CDP target URLs so `cursor_init` / `cursor_do` are not misreported as `port-not-cursor` when Cursor owns the port. Existing Windows/Linux path matching and the Windsurf exclusion are unchanged. This is an identity-rule trial only; it does not add macOS end-to-end support.
- Ignore empty PowerShell native-command error records when a successful npm registry lookup returns valid JSON, while retaining fail-closed handling for nonzero and ambiguous publication preflights.

### Validation

- Cursor 3.21.16 source and built-bundle acceptance passed exact workspace binding, CCE and read-only FIFO with Cursor Grok 4.6/high in both IDE and Agents Window. Agents Window also passed two simultaneous independent Agents, three-turn persistent-session recovery, unread-result collection after adapter restart, and hidden CCE followed by normal restoration.
- Both supervised close orders restored exactly one page of the last closed window type. Native 6.0.4 host pickup remains pending; see `docs/cursor-3.21.16-verification.md`.
- Pi package `pi-cursor-bridge` 0.2.4 embeds Cursor Bridge 6.0.4.

## [6.0.3] - 2026-09-16

### Fixed

- Select one Cursor window type on cold launch from the last saved window state: Agents Window uses `--glass`; IDE uses `--classic` and opens the requested workspace in the same process launch. Existing windows are reused without applying this startup choice.
- Observe the last closed window in the persistent supervisor and keep a Bridge-owned fallback when Cursor 3.20.21 fails to save its own state. A changed native last-window record takes precedence. Cursor settings and storage are never rewritten by Bridge.
- Recognize the IDE's icon-based Send control as well as the Agents Window button, with matching readiness and exact-composer submission checks.
- Keep Chromium background rendering enabled for normal launches too, so a later switch to minimal mode does not stall model-menu cleanup.

### Validation

- Cursor 3.20.21 acceptance passed both real closing orders followed by supervised default cold launches, plus workspace binding, CCE, FIFO, independent Agent execution, and minimal/normal switching for both window types. Installed-host pickup remains pending; see `docs/cursor-3.20.21-verification.md`.
- Pi package `pi-cursor-bridge` 0.2.3 embeds Cursor Bridge 6.0.3.

## [6.0.2] - 2026-09-13

### Fixed

- Recognize Cursor 3.20.17's `selected-auto-menu` so a composer currently using Auto can open its Model control, switch to the configured model/effort, verify selection, and close the picker before submitting. Persistent model preferences are unchanged.

### Compatibility

- The maintained baseline is Cursor **3.20.17**. The built 6.0.2 standalone MCP passed exact workspace binding, CCE, read-only FIFO execution, Fable 5.1/high verification, compact unread status and repeatable explicit result collection. Native 6.0.1 init→CCE→do also passed; native 6.0.2 pickup remains pending. See `docs/cursor-3.20.17-verification.md` for the evidence boundary and unresolved startup observation.
- Pi package `pi-cursor-bridge` **0.2.2** embeds Cursor Bridge **6.0.2**.
- Rechecked Cursor Bridge 6.0.1 on installed Cursor **3.19.19** (ProductVersion and FileVersion). No adapter source change was required. A standalone MCP bound this repository, completed CCE with verified `path:line` evidence, completed a read-only FIFO `cursor_do` with Claude Fable 5.1/high applied, and collected the result body. Closed-picker and already-open model-submenu effort selection still worked without sending. Native 6.0.1 status connection was observed; native complete init→CCE→do acceptance remains pending. The historical `ETIMEDOUT` root cause remains `UNKNOWN`.

## [6.0.1] - 2026-09-09

### Fixed

- Modern effort selection exits the open model child submenu before using fresh root Effort coordinates. It waits for an interactive root control instead of clicking a pointer-disabled sibling; modern-control failures no longer fall back to reopening the covering model row submenu.
- CDP clients enforce a connection deadline, reject pending calls on close/error, cap per-call deadlines, and retain transport stage/cause without reconnecting or resending commands automatically.
- Picker reads preserve CDP, page-execution and parsing failures instead of misreporting an empty effort menu. Selection errors retain stage, elapsed time, task/target identity and cleanup diagnostics, including synchronous MCP failures.
- Automatic normal-mode display recovery targets only one exact `Cursor Agents` window in the confirmed Cursor process. It leaves ordinary IDE windows and the process-wide minimal guard unchanged, and does nothing when the Agents match is missing or ambiguous.

### Added

- `cursor_status(task_id, detail="result")` returns the raw complete terminal reply without a JSON wrapper and records receipt. It requires a task ID; callers must check `isError` before treating content as a reply, and missing or not-ready tasks return MCP `isError` without recording receipt. `detail="full"` remains the diagnostic task-detail and reply view.

### Validation

- 274 full automated tests passed. A real fresh task passed after the fixes with an `actualEffort` hit. The historical `ETIMEDOUT` root cause remains `UNKNOWN`; this does not establish a cure. Native 6.0.1 pickup remains pending.

## [6.0.0] - 2026-09-09

### Breaking changes

- `cursor_status` now returns compact task views by default. Compact status never returns a result body or records result receipt; retrieve a retained terminal result and record receipt explicitly with `cursor_status(task_id, detail="full")`.
- `cursor_do(background=true)` now returns only a compact submission receipt. `cursor_do(background=false)` continues to return the full synchronous result, and `cursor_session_control(action=collect_result)` continues to return the full session reply.
- `cursor_task_control` now returns an action and compact task-state summary without a result body. Follow a terminal recovery action with explicit full task status when the result is needed.

### Validation

- 253 automated checks passed. A locally built MCP completed a real Cursor compact-status and explicit full-result read; fresh-host native 6.0.0 pickup remains pending.

## [5.10.1] - 2026-09-09

### Fixed

- Explicit `cursor_init` registers a missing local workspace through Cursor's workspace service, verifies the exact identity, and serializes registration against existing lifecycle recovery. Read-only status does not register projects.
- Recover bound FIFO tasks through explicit `reap`, including monitor reattachment, terminal result collection, and idempotent repeated recovery. Unknown or uncollected states retain their reservation.
- Probe terminal state once at timeout without extending the automatic monitoring budget. Expose requested/effective budgets and bounded wait observations.
- Recheck submission after a temporarily missing Send control. Once Enter was dispatched, an unconfirmed submission retains uncertainty instead of falsely reporting that no work was sent.
- Install the Codex marketplace root as a local plugin source so updates include the selected checkout.

### Validation

- Native Codex MCP validation on the preceding development build completed send, 30-second timeout, explicit reap, final reply collection, reservation release, and an unchanged repeated reap. The NO_SEND race branches have regression coverage; they were not forced in the final native run.
- Pi package `pi-cursor-bridge` 0.1.17 embeds Cursor Bridge 5.10.1. Grok Build Supervisor is unchanged.

## [5.10.0] - 2026-09-08

### Added

- Optional `request_context` on CCE and `cursor_do` declares the immediate sender (`user`, `model`, or `unknown`) separately from instruction source (`user`, `model`, `mixed`, or `unknown`). Bridge includes those labels in the transmitted prompt and task status; omitted values remain unknown and do not inherit from previous turns.
- Mixed requests distinguish user-confirmed requirements from model additions. Provenance is caller-declared, not authentication, extra authority, or a model-routing policy.

### Fixed

- Bind Agents Window workspaces by the exact registered local file URI instead of directory basenames or repository group titles. Historical groups and ambiguous identities no longer stand in for a creation target.
- Identify empty Agent drafts through their actual writable input before transcript DOM exists; verify identity after creation and before filling/sending, with actionable failure diagnostics.
- Apply workspace verification to supervised Agents Window reuse as well as attached lifecycles.

### Validation

- The workspace fix passed a native Codex MCP read-only FIFO task on Cursor 3.19.13: exact local workspace, four identity checks, Claude Fable 5.1/high applied, real send, and attributable completed result. This evidence used the 5.9.1 local patch subsequently committed as `894c64c`; it is not a fresh-host 5.10.0 pickup claim.
- Provenance serialization and backward compatibility are checked independently in regression and MCP protocol tests. Other persistent-session/runtime evidence remains scoped to earlier documented runs.
- Pi package `pi-cursor-bridge` 0.1.16 embeds Cursor Bridge 5.10.0. The Grok Build Supervisor release is unchanged.

## [5.9.1] - 2026-09-05

### Fixed

- Keep `Auto` and `Add Models` in Cursor's model-list submenu out of effort options. They no longer cause a valid pinned `High` selection to fail as unsupported while the effort submenu is opening.
- Classify a stable menu as unsupported only when it contains actual effort options. Missing or ambiguous requested efforts still fail before prompt submission, without changing pinned model preferences.

### Validation

- Live Cursor 3.19.7 DOM matched the original failure payload. The candidate bundle verified Claude Fable 5.1/high from both a closed picker and an already-open model submenu, closed the picker, and kept `sendState=not_sent`.
- This is a standalone adapter picker check. New-host native CCE pickup remains pending; persistent-session and broader runtime evidence is inherited from 5.9.0 and 5.8.2 below.
- Pi package `pi-cursor-bridge` 0.1.14 embeds Cursor Bridge 5.9.1. Grok Build Supervisor remains 0.4.0.

## [5.9.0] - 2026-09-05

### Added

- Recover an unread completed persistent-session reply with `cursor_session_control(action=collect_result)` after reconciling the original Agent. Numeric reply baselines and read receipts survive adapter restarts without storing response text.
- Protect unread task replies from the 50-record retention limit, expose `unreadResultTaskIds`, and require explicit project initialization when a shared default binding has no host identity.

### Fixed

- Preserve `terminal_result_uncollected` recovery guidance; ordinary status snapshots no longer include reply bodies.
- Share one submission deadline between FIFO and automatic recovery, and restore the previous Agent selection even when collection fails.

### Validation

- On Windows 11 / Cursor 3.19.7, a candidate-bundle live test completed three read-only turns with Claude Fable 5.1/high on one exact Agent, reconnected adapters, recovered an unread third reply after restart, and verified idempotent collection and unchanged workspace state.
- Other normal/minimal FIFO and CCE evidence is inherited from 5.8.2 below. Fresh-host pickup of the newly installed plugin remains a separate verification boundary.
- Pi package `pi-cursor-bridge` 0.1.13 embeds Cursor Bridge 5.9.0.

## [5.8.2] - 2026-09-04

### Fixed

- Model-effort selection now waits for delayed Cursor menus, requires one exact effort row, performs at most one bounded picker reopen, closes the picker on every outcome, and reports structured retryability instead of misclassifying a temporarily hidden `High` row as unsupported.
- Prompt submission now uses trusted CDP `Input.insertText`, waits for the active composer to become send-ready, and recognizes Cursor 3.19.7's `.ui-prompt-input` root and `Send message` control in both normal and `minimal` runtime modes.

### Compatibility

- Windows 11 + Cursor **3.19.7** passed a fresh-host `status → init` gate, source-anchored CCE in `minimal`, and isolated FIFO `cursor_do` in both normal and `minimal` with verified Claude Fable 5.1/high selection. Bridge then restored and persisted `normal`; parallel and persistent-session paths retain regression coverage but were not live-rechecked in this acceptance. The complete repository suite passed 203/203.

### Safety

- Selection and submission remain fail-closed before prompt delivery: no model or effort fallback, no duplicate effort click, no automatic window flash, and no orphan Agent when send readiness cannot be confirmed.

## [5.8.1] - 2026-09-03

### Changed

- The primary development and default branch is now `main`. The existing `master` branch remains available for historical release references, while current installation, compatibility, publishing, and generated-documentation links target `main`.
- The repository root is renamed to the private `cursor-bridge-workspace` tooling package so the retired `cursor-mcp-bridge` distribution cannot be published again. Local Codex marketplace metadata and the independent `agy-supervisor` workspace remain excluded from package previews, while the active Pi package README uses a conventional linked GitHub Star call to action.

### Fixed

- Missing Cursor Agent/Chat input now returns a structured `CURSOR_CHAT_PANEL_UNAVAILABLE` diagnostic through MCP results, task status, and persistent-session status, distinguishing sign-in, Settings/Customize, modal, unavailable-window, changed-input, unopened-panel, and missing-composer states.
- An `Authenticate` control inside Cursor Settings/Customize remains visible in evidence but no longer misclassifies that configuration surface as a signed-out Cursor session.

### Safety

- Chat-panel diagnosis is observation-only: it does not reload pages, click or close UI, navigate Cursor, or send recovery shortcuts. The user receives one actionable retry step instead.

## [5.8.0] - 2026-09-01

### Added

- `cursor_do` can explicitly create and continue one update-safe persistent Cursor Delivery Session. Each turn retains its own `task_id`; callers continue through a stable `session_id` while Bridge keeps the exact Cursor `agentId` internal, fences stale adapters with a session epoch, and rejects duplicate latest `request_id` submissions.
- `cursor_status(session_id)` reports the durable association, and `cursor_session_control` closes or explicitly forgets an inactive mapping without stopping or deleting the Cursor Agent.

### Fixed

- Continued turns await Cursor's exact Agent-selection promise, preserve the Agents sidebar action while reopening registered-only rows, verify the global `selectedAgentId`, and retry that same exact ID at most once while a newly completed Agent becomes reactivatable. Persistent sessions keep their bound Agent selected between turns instead of racing the isolated-task origin restore.
- Reply baselines now wait for the previous completed answer to hydrate and stabilize before sending. Result collection accepts a new stable reply by visible message-count advance or reply-signature change, covering Cursor 3.18 virtualized lists without returning the prior turn.
- Cursor 3.18.25 model triggers may expose only effort text such as `High Fast`; model selection remains verified from the selected menu row, and `effectiveModel` now reports that complete verified row instead of the incomplete trigger text.

### Compatibility

- Windows 11 acceptance adds Cursor **3.18.25** to the 5.8.0 release candidate. From no running Cursor and a refused CDP port, Bridge cold-launched the verified user install into one undegraded persistent `supervised` lifecycle, one Agents window, and one page target. Grok 4.6/high passed source-anchored CCE, two-adapter persistent `cursor_do` turns on one stable session/Agent, and `minimal` / restored `normal`; the model test left the user's persistent CCE default reset to Auto.

### Safety

- Persistent sessions require `parallel_agent`, never downgrade to FIFO, allow only one active turn, freeze workspace/model/scope boundaries, and require every continued turn to repeat `read_only=true` or an `allowed_paths` subset.
- Session state is atomically stored under the user configuration directory rather than any versioned plugin cache. It stores no prompt, reply, credential, plugin path, bundled script path, or CDP target ID, and rejects unknown future schemas without overwriting them.

## [5.7.1] - 2026-09-01

### Fixed

- Packaged Codex AppContainer hosts now detect when `%LOCALAPPDATA%` runtime materialization is redirected into `Packages\\...\\LocalCache\\Local` and therefore invisible to the WMI-launched Supervisor. Bridge selects the verified plugin-cache lifecycle root before spawning; if a shared Supervisor process exits before opening IPC, exactly one plugin-cache fallback is allowed. The recovery does not change ACLs, elevate, kill Cursor, or retry recursively.

### Compatibility

- Full Windows 11 reboot acceptance updates the maintained pairing to Cursor **3.18.9** with Cursor Bridge **5.7.1**. Before initialization, `cursor_status` confirmed no Supervisor, no Cursor PID, and refused CDP `127.0.0.1:9223`; Bridge then selected `plugin-cache-fallback`, started one persistent `supervised` Supervisor and one Cursor Agents window, and remained undegraded with one CDP page target. The complete repository suite passed 183/183. The existing 5.7.0 CCE, FIFO, independent `parallel_agent`, stable Agent-ID, and `minimal` / restored `normal` evidence remains applicable; those model-backed paths and model/effort selection were not live-rerun for this lifecycle-only patch.

## [5.7.0] - 2026-08-30

### Changed

- Pi package releases now support token-free npm Trusted Publishing from the GitHub-hosted `publish-pi.yml` workflow. Each component tag selects only its matching Pi package, registry state is fully preflighted before any publish, and a guarded manual dispatch can republish an exact existing component tag; local publishing remains an interactive WebAuthn/2FA fallback.
- `cursor_status` now reports the selected lifecycle storage mode and Supervisor spawn working directory, making the primary user-runtime path and the verified plugin-cache fallback distinguishable without inspecting private files.

### Fixed

- Fresh GitHub marketplace installs no longer degrade to `attached` / `wmi-unknown-8` when a sandbox-authored `%LOCALAPPDATA%` lifecycle directory cannot be opened by `Win32_Process.Create`. Bridge probes candidate runtime roots, chooses the first Supervisor-readable location, and launches from a stable working directory without changing ACLs, elevating, killing Cursor, or leaving an orphan process.
- Parallel Agents v2 submissions keep a provisional composer identity reserved until one durable History identity is evidenced, then migrate the task exactly once. Concurrent submissions can no longer replace each other's `agentId` while the selected composer and History row converge.
- Cold startup, workspace initialization, and Agent creation now reuse one stabilized Cursor Agents target. Bridge does not pass the project path on the initial CDP launch, does not select a transient `fresh[0]` target, and does not open a second top-level Cursor window merely to bind the repository.

### Compatibility

- Live-tested Cursor **3.17.21** on Windows 11 through the same fresh GitHub Codex marketplace install path used by external users. With Cursor fully closed, Bridge auto-launched one supervised, persistent Cursor process, selected the plugin-cache lifecycle fallback where required, bound the repository, completed CCE and FIFO/parallel Agent paths with stable identities, and kept exactly one CDP page target and one top-level Cursor window through the recorded cold-start acceptance. The complete repository suite passed with 180 tests.

## [5.6.2] - 2026-08-29

### Fixed

- Kept the 5.6.1 attached fallback when an existing Cursor CDP endpoint is available, while offline failures now retain the original Supervisor error, stderr, `degradedReason`, `spawnErrorCode`, `supervisorErrorKind`, and bounded attempt count instead of exposing only the generic lifecycle-policy message.
- WMI `Win32_Process.Create` return code `8` and its `HRESULT 0x80004005` / `E_FAIL` form receive exactly one bounded retry. Every other WMI, configuration, filesystem, or process-policy failure remains single-attempt and fail-closed.
- The MCP server version now uses the single `PLUGIN_VERSION` constant instead of duplicating the release number at construction.

### Compatibility

- Verified twice through fresh `codex exec -s read-only --ephemeral` MCP hosts on Windows 11: each run created a persistent Supervisor through `wmi-win32-process-create` with no degradation, while an explicitly wrapped `codex sandbox --permission-profile :read-only` lifecycle probe returned `fs-policy-blocked` / `EPERM`. This confirms that Full Access is not a general prerequisite for Cursor Bridge on the tested Codex host and keeps strict command-sandbox behavior distinct from MCP hosting. Cursor PID remained unchanged. No bootstrap service, scheduled task, login item, or new public lifecycle status was added.

## [5.6.1] - 2026-08-29

### Fixed

- Codex workspace-sandbox hosts no longer need permanent Full Access merely to reuse an already-running Cursor. When PowerShell or WMI blocks creation of the persistent lifecycle Supervisor, Cursor Bridge classifies the original error, verifies the configured Cursor CDP endpoint, and safely continues in an explicit `attached` mode with `persistent: false` instead of hiding the lifecycle boundary.
- Existing lifecycle Supervisors are now contacted before runtime files are materialized, fingerprint upgrades are deferred instead of killing a healthy Supervisor before a replacement is known to be launchable, and unresponsive pipes degrade without spawning a competing singleton.
- Cursor and workspace child-process failures are observed as structured results instead of uncaught `ChildProcess` errors, while concurrent Supervisor ensures are deduplicated only for the same runtime mode and project rather than sharing one project's result with another host.
- Bumped the `pi-grok-build-supervisor` wrapper to 0.1.4 so npm can publish the adapter `packageVersion` synchronization fix without attempting to overwrite the immutable 0.1.3 tarball.

### Compatibility

- Revalidated Cursor **3.17.21** on Windows 11 after a Codex App restart. The installed-cache Supervisor path passed, and an isolated `codex.exe sandbox --permission-profile :workspace` probe reproduced `spawnSync powershell.exe EPERM` before returning `ok: true`, `lifecycleMode: "attached"`, `persistent: false`, and the verified Agents repository. The complete repository suite passed after the remote Star History update was normally merged.

## [5.6.0] - 2026-08-27

### Added

- Added `cursor_model` so CCE and `cursor_do` can keep independent model and reasoning-effort defaults across host tasks and restarts until the user explicitly changes or resets them. Every new Cursor Agent applies and verifies its configured selection before sending; unavailable or ambiguous selections fail closed instead of silently falling back to Auto.

### Fixed

- Cursor 3.17.21 model and effort menus are supported through the current `vscode-model-picker` structure while retaining the earlier picker contract.
- Cursor 3.17.21 Agents registered in the top-level repository map remain addressable before their per-section History headers appear, so independent parallel work can bind, monitor, and collect exact Agent IDs.
- Cursor 3.17.21 FIFO work now safely promotes a vanished pre-send composer identity to the selected durable Agent identity, preserving long-running task monitoring, targeted cancellation, and result collection.
- Pi extension adapter versions now stay synchronized with their package manifests, and staging tests enforce the contract for both Pi packages.

### Compatibility

- Live-tested Cursor **3.17.21** user setup on Windows 11 by reusing its Agents Window process already carrying CDP port 9223. Workspace binding, CCE source evidence, FIFO and independent parallel execution, exact Agent IDs, separate persistent model/effort application, and minimal/normal presentation all passed. The run did not expose a legacy IDE/workbench target, so that surface is not claimed for this pairing.

## [5.5.0] - 2026-08-25

### Added

- `pi-cursor-bridge` and `pi-grok-build-supervisor` are now available as independent npm packages for Pi. Each package embeds only its own product, tools, and Skills.
- Cursor Bridge now defines one language contract across CCE, `cursor_do`, recovery, and host Skills: narrative output follows the current task language while machine fields and exact options remain stable.

### Changed

- CCE and `cursor_do` use canonical English internal scaffolds, preserve the original multilingual query or task, and explicitly request a matching-language result unless the user asks otherwise.
- Recovery, validation, task-control, and direct adapter diagnostics now use canonical English so every host can localize them consistently instead of inheriting Chinese-only messages.
- `cursor_do` is presented as a first-class bounded execution path while CCE remains the default project-understanding route and the supervising host retains final verification.

### Fixed

- The Cursor Bridge Pi package now isolates its host and workspace identity from inherited Codex or Claude Code environment variables, so launching Pi from another Agent still binds Cursor to Pi's actual working directory.
- Pi MCP calls now have a bounded 15-minute client timeout instead of the SDK's 60-second default, allowing cold Cursor CCE searches and other legitimately long plugin operations to finish without an adapter-side timeout.
- The Pi publisher no longer skips an existing version by number alone; it compares the local dry-run tarball shasum with npm and fails when immutable contents differ.
- A custom `completion_contract` no longer drops the `cursor_do` response-language contract; task language and immutable machine tokens remain explicit on every delegated path.
- CCE result normalization restores a missing evidence bullet when Cursor returns a valid `path:line | ...` row without `-`, keeping the machine envelope stable without changing evidence content.
- Cursor Agents v2 distinguishes a selected-composer provisional ID from a durable History row. An uncertain submitted Agent now keeps its exact provisional identity under a global reservation, preventing another parallel submission from replacing it before it can be safely monitored or recovered.
- The opt-in legacy Workbench cancellation smoke test now checks that Cursor actually exposes a legacy CDP target before submitting. Agents-Window-only launches report a clean skip instead of sending a Workbench test into Agents v2.

### Compatibility

- Live-tested Cursor **3.17.19** on Windows 11 through a fresh Bridge/CDP launch for workspace binding, CCE with source-anchored evidence, read-only FIFO, independent `parallel_agent` execution, exact Agent IDs, matching-language results, and CCE across normal/minimal presentation changes.
- The fresh 3.17.19 launch exposed only the Agents Window as a CDP page target. Legacy IDE/workbench behavior is therefore not claimed for this pairing; the dedicated Workbench smoke now skips before submission when that surface is absent.

## [5.4.2] - 2026-08-22

### Fixed

- Cursor 3.17.8 Agents v2 now works when `section.headers` exposes selection through `rowHandlers.onSelect` instead of colocating `onSelectAgent` on the same React props object. The earlier Cursor shape remains supported.
- A newly created Cursor 3.17.8 Agent can exist first only as the current `selectedAgentId` and visible composer before History inserts its header. Cursor Bridge now exposes that draft identity with its live composer status, so `parallel_agent` can bind, monitor, collect, and cancel the exact Agent without falling back to FIFO.

### Compatibility

- Live-tested Cursor **3.17.8** on Windows 11 IDE/workbench and Agents Window for fresh Bridge/CDP launch, workspace binding, CCE, FIFO, independent parallel Agent execution, asynchronous status, exact cancellation, and CCE across normal/minimal presentation changes.

## [5.4.1] - 2026-08-20

### Fixed

- Cursor 3.16.29 provider-error trays no longer depend solely on the removed `.ui-tray-header__title` class. Cursor Bridge now falls back to the visible tray title text while preserving the earlier selector path, and still never clicks `Try again` or dismisses the tray.

### Compatibility

- Live-tested Cursor **3.16.29** on Windows 11 through the IDE/workbench for CCE, FIFO, parallel Agent execution, task status/control terminal guards, and normal/minimal presentation. Agents Window selector contracts were checked against the installed 3.16.29 bundle, but Agents Window has not yet completed live acceptance on this patch.

## [5.4.0] - 2026-08-20

### Fixed

- Windows normal runtime now applies a throttled, non-activating compositor refresh when it reuses Cursor Agents. This covers the white Electron surface case where CDP, the workbench DOM, and the prompt input are all healthy, so a DOM reload would not trigger.
- Cursor Bridge now runs its persistent lifecycle supervisor from a content-addressed user runtime and moves the MCP adapter out of the versioned plugin cache after startup. After the one-time migration from 5.3.6 or earlier, a running supervisor no longer blocks normal plugin cache replacement on Windows.
- Grok Build Supervisor 0.2.0 applies the same cache-independent lifecycle to its daemon while preserving its already persistent TUI runtime. Idle daemons roll forward by version and runtime fingerprint; active Grok work is left alone until it is safe to switch.
- Grok Build Supervisor now ships bundled MCP and daemon entrypoints, so a marketplace install does not depend on `node_modules` being present inside the plugin cache.

### Upgrade note

- The first upgrade from Cursor Bridge 5.3.6 or earlier, or Grok Build Supervisor 0.1.0 or earlier, can still require fully closing plugin hosts and stopping the old cache-resident supervisors once. Future updates use the normal marketplace commands; open tasks still need a reload or a new task before they consume newly installed MCP and Skill code.

## [5.3.6] - 2026-08-15

### Fixed

- Workbench FIFO can publish an Agent ID and use targeted cancel when that identity is available. If it is not, cancel stays on the previous unbound FIFO path and does not guess-click Stop.

## [5.3.5] - 2026-08-15

### Fixed

- Running FIFO tasks can publish an Agent ID. `cursor_task_control` cancel then uses that exact ID to Stop. FIFO tasks that never publish an ID still do not guess-click Stop.

### Compatibility

- Live-tested Cursor versions remain **3.16.17** and **3.7.42** (workbench and Agents Window). Other versions have not been tested.

## [5.3.4] - 2026-08-14

### Changed

- Bump the published plugin version to **5.3.4** so Grok / marketplace registry records a version change after the 5.3.3 live pass and GitHub release notes. Runtime behavior is unchanged from 5.3.3.

## [5.3.3] - 2026-08-14

### Fixed

- Cursor is never launched with a privileged CDP port. `CURSOR_BRIDGE_CDP_PORT=1` (used by tests as a sinkhole) can no longer steal the real Cursor instance onto `127.0.0.1:1`. Launch args fall back to `9223`.

## [5.3.2] - 2026-08-14

### Fixed

- `cursor_status` now has an 8-second hard timeout at the MCP boundary and always reports `pluginVersion`. A wedged CDP page can no longer keep the tool running until the host's one-hour client timeout.

## [5.3.1] - 2026-08-14

### Fixed

- When Agents Window is already open, CCE ensure reuses the `Cursor Agents` page instead of spawning `Cursor.exe --new-window`. That extra workbench ignored Cursor's Window Restoration setting, often restored an unrelated last folder, and could blank Agents Window.
- `cursor_status` now reads `/json/list` only. It no longer runs `Runtime.evaluate` on every page, so a white Agents Window cannot stall the tool for minutes.
- CCE page selection times out probes in 5 seconds and reloads a blank Agents Window once before failing over.

## [5.3.0] - 2026-08-14

### Added

- Official Grok Build plugin support: install from this repository, `--trust` plus `enable`, and `/plugins` reload. Grok loads the same `cce-routing` and `cursor-delegate` skills after the plugin is enabled.

### Fixed

- Cursor 3.16.17 Agents Window can use the current project again. If Agents Window is unavailable, CCE uses the workbench.

### Compatibility

- Live-tested Cursor versions: **3.16.17** and **3.7.42** (workbench and Agents Window). Other versions have not been tested.

## [5.2.1] - 2026-08-10

### Fixed

- Switching from `minimal` to `normal` now wakes stale Windows Electron composition surfaces with a non-activating, one-pixel size pulse for ordinary windows, then restores the exact original geometry. It does not call foreground APIs or use activating `SW_RESTORE`.
- Long-lived Codex and Claude Code adapters now re-read the persisted runtime mode before status and Cursor lifecycle operations, preventing an adapter that cached `minimal` from hiding Cursor again after another adapter switched to `normal`.

## [5.2.0] - 2026-08-10

### Added

- Added a narrow Claude Code routing hook that recognizes high-confidence project-semantic questions and asks Claude to try `cursor_context_engine` before generic context collection.
- Added a bounded, session-scoped guard for competing context-mode calls: at most two are redirected, a CCE attempt clears the guard immediately, and every lock or state failure falls open.

### Changed

- CCE routing now treats known symbols as valid starting points for callers, data-flow, registration, and cross-module tracing while leaving direct known-file and known-symbol reads on native tools.
- Explicit Cursor/CCE opt-outs, external-document lookups, tests, logs, builds, Git inspection, and direct deterministic work are never intercepted.

## [5.1.0] - 2026-08-10

### Added

- Added one shared `cce-routing` Skill for Codex and Claude Code. It routes unknown implementation locations, behavior tracing, ownership, registrations, interfaces, data flow, and cross-module project understanding to `cursor_context_engine`, while keeping exact known-file work and non-project lookups on cheaper native paths.

### Changed

- The public CCE tool description now exposes explicit use and skip conditions before invocation, while continuing to let Cursor choose the internal investigation depth.
- Codex `defaultPrompt` entries are now three short user-facing starters; automatic routing guidance lives in the versioned Skill instead of being presented as UI starter text.

## [5.0.1] - 2026-08-10

### Fixed

- Windows lifecycle startup now fails closed when the hidden WMI launch is unavailable. The former opt-in `cmd.exe start` trampoline was removed so Bridge-owned recovery cannot flash a Node console or leave an unreliable orphan.
- Windows Cursor discovery and running-process probes now call `reg.exe` and `tasklist.exe` directly with hidden stdio instead of passing command strings through `cmd.exe`.
- Showing Cursor or returning to normal runtime now uses a non-activating window restore and no longer calls `SetForegroundWindow`, so Bridge does not deliberately take keyboard focus from Codex, Claude Code, or a terminal.

## [5.0.0] - 2026-08-10

### Removed

- Removed public `cursor_launch`; initialization and every CCE/execution request already ensure Cursor automatically. The unlisted compatibility handler remains for clients that cached the old tool.
- Reduced public `cursor_runtime` to one persistent `mode` parameter (`normal` or `minimal`). Temporary `show` / `hide` actions and session scope remain internal implementation details.
- Removed public `new_chat` from `cursor_do`; FIFO now consistently presents itself as a first-in, first-out serial queue that starts bounded work in a clean chat.

### Changed

- `cursor_init` now represents complete CCE initialization rather than a raw binding step: it validates and persists the workspace, discovers Cursor, ensures the lifecycle connection, and verifies the correct project target.
- An already-running Cursor without CCE access now returns a structured, child-friendly recovery result. The binding stays saved, Cursor is never force-closed, and the only required action is to save, exit Cursor once, and repeat the same initialization sentence.
- Cursor executable overrides accept quoted Windows paths, Windows installation directories, macOS `.app` bundles, or direct executable paths. Standard Windows registry/install locations and standard macOS application locations remain automatic.
- `cursor_init` now accepts only an absolute project directory or `.code-workspace` file, while still normalizing Windows extended paths, quoted paths, and macOS home-relative paths.

### Fixed

- Corrected README and tool wording for workspace/environment precedence, FIFO clean-chat behavior, minimal-mode recovery, and Cursor-owned project indexing.

## [4.0.0] - 2026-08-10

### Removed

- Removed `cursor_policy`, its four participation levels, persistent policy storage, environment overrides, and policy skill. `cursor_do` now has one fixed bounded-execution contract, while the administrator-only `CURSOR_BRIDGE_DELEGATION=off` kill switch remains.
- Removed the plugin init slash wrapper. Codex and Claude Code now use the same natural-language instruction, `Initialize CCE workspace to ...`, mapped to `cursor_init({path})`.

### Changed

- Fresh installations now default to visible `normal` runtime. `minimal` is an explicit, persistent opt-in whose warning explains that the single-instance window remains hidden until CCE shows it or switches back to normal.

## [3.2.0] - 2026-08-10

### Added

- Added one-parameter `cursor_init({path})` workspace initialization. Bindings are isolated per Codex task or Claude Code project, persist outside plugin caches, and can be replaced by re-running init.

### Fixed

- New Agents Window requests are now created from the initialized repository section instead of the global `Home` context; missing or ambiguous repositories fail closed.
- Cached Editor target IDs are revalidated against the requested project before reuse, preventing a surviving `cursor-bridge` window from being selected for another workspace.

### Changed

- Cursor UI preference remains user-owned. Bridge prefers Agents v2 only when it is already available and otherwise adapts to the legacy workbench.

## [3.1.0] - 2026-08-10

### Fixed

- Minimal mode now prewarms the hidden CDP runtime before ordinary **Open in Cursor** actions can claim Cursor's default single-instance slot without port 9223.
- Adapter project paths are forwarded explicitly through the persistent lifecycle supervisor instead of depending on the supervisor's working directory.
- When a shared CDP Cursor is already serving another project, Bridge now opens the requesting adapter's project in a new Cursor window, waits for its CDP target, and selects that target. It fails closed as `workspace-not-ready` instead of searching the wrong index.
- Installed Codex adapters now resolve the real task workspace through `CODEX_THREAD_ID` and read-only local thread metadata before falling back to process cwd, preventing plugin-cache cwd from silently selecting the wrong Cursor window.
- The Windows window guard follows the actual CDP listener PID, remains owned by the supervisor for that Cursor lifetime, and still supports reversible `show` / `hide` overrides.
- Showing a minimal-runtime Cursor now forces native restore/redraw on existing Electron windows, fixing populated Agents targets that reopened as a white compositor surface.
- FIFO and parallel submissions now require positive UI acknowledgement. A prompt that remains in Cursor's input editor gets one exact Send-button fallback and then fails quickly as `submit_not_accepted` without being treated as a sent orphan.

### Changed

- Fresh installations now default to the silent `minimal` runtime; `normal` remains available explicitly through `cursor_runtime` or `CURSOR_BRIDGE_RUNTIME_MODE`.
- Replaced the advertised `cursor_search` / `cursor_search_deep` split with one adaptive `cursor_context_engine`. Its public schema now exposes only `query`; Cursor chooses its own investigation depth and available harness capabilities.

## [3.0.0] - 2026-08-10

### Added

- Added `cursor_search_deep` for read-only, minimum-sufficient investigation of call chains, data flows, registrations, interfaces, and cross-module relationships.
- Added persistent `normal` / `minimal` runtime control. On Windows, minimal mode keeps the real Cursor process, project index, Agent DOM, and task queue available while suppressing top-level Cursor windows.
- Added evidence-oriented CCE output with workspace-relative ranges, anchors, verified relevance, evidence types, explicit gaps, and confidence.
- Added Cursor Agents v2 adapters and provider-error terminal evidence.

### Changed

- Refined `cursor_search` into a balanced, lower-cost locator with an explicit escalation boundary for deep investigation.
- Reworked the English and Chinese documentation around search routing, architecture, trust boundaries, recovery semantics, and professional project onboarding.
- Increased the default search completion timeout to five minutes for cold or large indexed workspaces.

### Fixed

- A partial Markdown response is no longer accepted at the timeout boundary while Cursor is still generating or the final Stop state cannot be confirmed.
- Uncertain post-send failures retain their FIFO/Agent reservation instead of silently releasing or resubmitting work.
- Cursor Agents v2 provider errors are retained as terminal evidence with Request IDs when available.

### Compatibility

- No existing MCP tool was removed.
- `cursor_search` keeps its `query`, `scope`, and `max_results` schema.
- `cursor_search_deep` uses the same schema and lifecycle path.

[Unreleased]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.8.0...HEAD
[5.8.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.7.1...cursor-bridge--v5.8.0
[5.7.1]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.7.0...cursor-bridge--v5.7.1
[5.7.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.6.2...cursor-bridge--v5.7.0
[5.6.2]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.6.1...cursor-bridge--v5.6.2
[5.6.1]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.6.0...cursor-bridge--v5.6.1
[5.6.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.5.0...cursor-bridge--v5.6.0
[5.5.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.4.2...cursor-bridge--v5.5.0
[5.4.2]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.4.1...cursor-bridge--v5.4.2
[5.4.1]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.4.0...cursor-bridge--v5.4.1
[5.4.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.3.6...cursor-bridge--v5.4.0
[5.3.6]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.3.5...cursor-bridge--v5.3.6
[5.3.5]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.3.4...cursor-bridge--v5.3.5
[5.3.4]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.3.3...cursor-bridge--v5.3.4
[5.3.3]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.3.2...cursor-bridge--v5.3.3
[5.3.2]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.3.1...cursor-bridge--v5.3.2
[5.3.1]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.3.0...cursor-bridge--v5.3.1
[5.3.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.2.1...cursor-bridge--v5.3.0
[5.2.1]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.2.0...cursor-bridge--v5.2.1
[5.2.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.1.0...cursor-bridge--v5.2.0
[5.1.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.0.1...cursor-bridge--v5.1.0
[5.0.1]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v5.0.0...cursor-bridge--v5.0.1
[5.0.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v4.0.0...cursor-bridge--v5.0.0
[4.0.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v3.2.0...cursor-bridge--v4.0.0
[3.2.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v3.1.0...cursor-bridge--v3.2.0
[3.1.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v3.0.0...cursor-bridge--v3.1.0
[3.0.0]: https://github.com/Vanyangyang/cursor-bridge/compare/cursor-bridge--v2.2.3...cursor-bridge--v3.0.0
