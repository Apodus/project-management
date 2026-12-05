# Integrator deployment guide

**Audience**: operators deploying and running the reference integrator (`@urtela/pm-integrator`) for a PM project.
**Scope**: the merge train — one integrator process per `(project, resource)` lane. Phase 7.1 (serial, `parallelism: 1`) is the baseline; **Phase 7.2 adds speculative batching** (`parallelism: N`, §13); **Phase 7.3 adds cross-repo atomicity** (linked inner/outer repos landing as a unit, §14); **Phase 7.4 adds observability + break-glass** (§15); **Phase 7.5 adds smart verification** (§16); **Phase 7.6 adds intelligent conflict resolution** (an opt-in headless resolver, §18).
**Companion specs**: `docs/design/phase-7.1-design.md` (serial baseline), `docs/design/phase-7.2-design.md` (speculative batching — data model, lock protocol, observability, failure catalog), `docs/design/phase-7.3-design.md` (cross-repo atomicity — linked-repo model, group + incident tables, assembled verify, atomic-land protocol, orphaned-inner recovery), `docs/design/phase-7.4-design.md` (observability + break-glass), `docs/design/phase-7.5-design.md` (smart verification — verify DAG + verify-result cache), and `docs/design/phase-7.6-design.md` (intelligent conflict resolution — resolver config, resolution state machine, escalation ladder). When this guide and a design doc disagree on a contract detail, the design doc wins.

This guide is written so a fresh operator can take a project from "integrator disabled" to "a test merge request landed" in about 30 minutes. The fast path is the checklist in §12; everything before it is reference.

---

## 1. Overview

The integrator is a **separate, long-lived process**. PM itself never spawns build commands — the server only records coordination state (`queued` / `integrating` / `landed` / `rejected` facts). The integrator's job is to make those facts true. This split is the load-bearing architectural commitment of Phase 7: workers call `pm_request_merge` and walk away; no worker is parked on a lock while a verify build runs.

You run **one integrator process per `(project, resource)` lane**. For `game_one` in Month 1 that is exactly one process: `(game_one, main)`.

Each process loops. At `parallelism: 1` (the default, Phase 7.1 behavior) it processes one request at a time, serially:

1. Watch the PM project for the next `queued` merge request in its lane (oldest first).
2. Pick it up (`queued → integrating`), acquire the Stage 1 lock as a defense-in-depth gate, and start an attempt.
3. Reset an isolated git worktree to live `main`, then rebase the request's branch/commit onto it.
4. Run the project's configured verify command against the rebased tree.
5. Either **land** it — fast-forward `main` to the verified tree, attach a `landed_sha` git_ref to the linked task — or **reject** it — record a structured payload (category, failed files, log pointer) and auto-post a comment of type `merge_rejection` on the linked task.

**Main is never broken**: verify runs against a tree SHA _before_ `main` fast-forwards. A verify failure terminates as `rejected`; it can never land.

At `parallelism: N > 1` (**Phase 7.2 speculative batching**, §13) the same process runs **N integrations in flight at once** in a pool of N isolated worktree clones — members rebase speculatively on `main + predecessors`, verify concurrently, and land serialized in batch order. The lane lock is then acquired **once per batch** (lane ownership), not once per request. `parallelism: 1` is exactly the serial loop above (a degenerate batch of one). Read §13 before enabling N > 1.

Cross-reference: design doc §14 (7.1 reference integrator architecture) and 7.2 design §3–§9/§13–§15 are the authoritative descriptions of the loop this process implements.

---

## 2. Prerequisites

Before deploying an integrator for a project, confirm all of the following:

- **Project has the integrator enabled.** `projects.settings.integrator.enabled = true`, with the required fields set: `verify_command` and `worktree_root` (both must be non-empty when enabled). See §4 for the full field list and a sample `PATCH` body.
- **Project has `gitRepoUrl` set.** This is a **top-level project field** (not under `settings`). The integrator clones this URL on first use. Without it the integrator refuses to start.
- **A PM `ai_agent` user with an API token.** The integrator authenticates as this user. In Month 1, _any_ `ai_agent` token works — `requireIntegrator` only checks `user.type === "ai_agent"`; there is no special integrator role yet (that ships in Phase 7.6). Do not use a human user's token.
- **`git` on PATH** on the integrator host (the integrator shells out to git via `simple-git`).
- **Node.js >= 22** on the integrator host.
- **Network reachability** from the integrator host to the PM API URL (`--pm-url`), over HTTP. The integrator polls and opens an SSE stream against this URL.

---

## 3. Install and build

From the monorepo root:

```bash
pnpm install
pnpm --filter @urtela/pm-integrator build
```

The build runs `tsc --build` and then adds an executable shebang to the entry file. It produces:

```
packages/integrator-ref/dist/index.js
```

The package declares a `pm-integrator` bin, but for deployment you typically invoke the built file directly:

```bash
node packages/integrator-ref/dist/index.js …
```

> **Pre-bundled artifact (no monorepo checkout).** If you received a single-file
> `pm-integrator.mjs` instead of the full repo (e.g. it was distributed into your
> client repo under `tools/pm-integrator/`), you do **not** need to install or
> build anything — skip this section. Run that file directly in place of the
> `dist/index.js` path; every CLI flag and environment variable below is
> identical:
>
> ```bash
> node tools/pm-integrator/pm-integrator.mjs --project <id> --resource main --pm-url http://localhost:3000
> ```

> **Capture BOTH stdout and stderr.** The integrator logs (pino) on **stdout**,
> but a last-resort fatal (`unhandledRejection` / `uncaughtException`, or a
> pre-startup throw) can land on **stderr**. A launcher that only surfaces stdout
> — most importantly a `… | npx pino-pretty` pipe, which carries stdout ONLY —
> makes such a death look silent ("the daemon just vanished, nothing in the
> console"). Always redirect both streams to a durable file so the cause survives
> the console scrollback/closing:
>
> ```bash
> # bash / sh
> node packages/integrator-ref/dist/index.js --project <id> --resource main --pm-url http://localhost:3000 >> logs/integrator.log 2>&1
> ```
>
> ```bat
> REM Windows .bat — 2>&1 MUST come after the > redirect
> node packages\integrator-ref\dist\index.js --project <id> --resource main --pm-url http://localhost:3000 >> logs\integrator.log 2>&1
> ```
>
> If you pretty-print live, merge stderr in first so it flows through too:
> `node … 2>&1 | npx pino-pretty`. (As of the observability net added 2026-06-17,
> uncaught errors are also re-logged through pino to stdout before exit, so they
> appear in the pretty stream — but the file capture is the durable record.)

---

## 4. Configuration

The integrator is configured from three places: CLI args (per process), environment variables (mostly for secrets), and the per-project `settings.integrator` block (shared, stored in PM).

### 4.1 CLI arguments

| Flag                        | Default                                     | Meaning                                                                                                                                                                        |
| --------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--project <id>`            | (none — else `PM_PROJECT_ID`)               | **Required.** The project ULID. If omitted, falls back to `PM_PROJECT_ID`; if neither is set, the process exits with a config error.                                           |
| `--resource <name>`         | `main`                                      | The lane within the project.                                                                                                                                                   |
| `--pm-url <url>`            | `http://localhost:3000` (else `PM_API_URL`) | PM API base URL. Trailing slashes are stripped.                                                                                                                                |
| `--token <envVar>`          | `PM_API_TOKEN`                              | **Names the environment variable** that holds the API token. The token is never passed on the command line (it would leak to `ps`). The process reads `process.env[<envVar>]`. |
| `--log-level <level>`       | `info` (else `PM_LOG_LEVEL`)                | pino level: `trace` / `debug` / `info` / `warn` / `error` / `fatal`.                                                                                                           |
| `--poll-interval-sec <sec>` | `30`                                        | Polling interval. This is the **correctness floor** — the integrator always finds work by polling DB truth. SSE is only a latency hint that lets it poll sooner.               |
| `--stop-file <path>`        | (none)                                      | Stop gracefully — exactly as on `SIGTERM` (finish the current loop iteration, exit 0) — once this file exists. The daemon never deletes it: the supervisor's post-exit check does, and that is how it tells a stop from a crash. The generated supervisor passes `lanes/<lane>/stop.flag` (§11.1). |

A CLI flag always wins over the corresponding environment variable.

### 4.2 Environment variables

| Variable                 | Used for                                                                     |
| ------------------------ | ---------------------------------------------------------------------------- |
| `PM_PROJECT_ID`          | Fallback for `--project`.                                                    |
| `PM_API_URL`             | Fallback for `--pm-url`.                                                     |
| `PM_API_TOKEN`           | The default token env var (overridable by `--token <envVar>`).               |
| (var named by `--token`) | If you pass `--token MY_TOKEN`, the integrator reads `process.env.MY_TOKEN`. |
| `PM_LOG_LEVEL`           | Fallback for `--log-level`.                                                  |
| `PM_INTEGRATOR_LOG_FILE` | Path for the daemon's own log file (default `daemon.log` beside the bundle; empty string = stdout only). See §14.15. The generated supervisor sets it to `lanes/<lane>/daemon.log`, so lanes sharing one bundle never share a log. |

### 4.3 Per-project `settings.integrator` fields

Stored in PM under `projects.settings.integrator`. The `settings` column is already JSON TEXT — no migration is required. Keys are **snake_case** (matching the sibling `ai_autonomy` / `workflow` / `git` blocks).

| Field                | Type        | Default                      | Required when `enabled` | Notes                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | ----------- | ---------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`            | boolean     | `false`                      | always                  | Master switch. If not `true`, the integrator logs a fatal error and exits cleanly.                                                                                                                                                                                                                                                                                                                                           |
| `verify_command`     | string      | (none)                       | yes                     | Shell command line. Run as `spawn(verify_command, { shell: true, cwd: worktreePath })`. A per-request override is the request's `verifyCmd`.                                                                                                                                                                                                                                                                                 |
| `verify_timeout_sec` | number      | `600`                        | no                      | Kill the verify process after this many seconds (SIGTERM then SIGKILL); the failure is categorized as `verify_timeout`.                                                                                                                                                                                                                                                                                                      |
| `worktree_root`      | string      | (none)                       | yes                     | Absolute path to the directory that owns this integrator's isolated worktree (and its logs). See §5.                                                                                                                                                                                                                                                                                                                         |
| `git_remote`         | string      | `origin`                     | no                      | Remote to fetch from and push to.                                                                                                                                                                                                                                                                                                                                                                                            |
| `git_main_branch`    | string      | `main`                       | no                      | The branch on the remote that the lane maps to.                                                                                                                                                                                                                                                                                                                                                                              |
| `worktree_name`      | string      | `${project.slug}-integrator` | no                      | Base subdirectory name under `worktree_root`. The pool appends `-0`, `-1`, … per slot (§5). Useful when one host runs multiple integrators.                                                                                                                                                                                                                                                                                  |
| `parallelism`        | integer ≥ 1 | `1`                          | no                      | **Phase 7.2.** Number of integrations in flight at once = number of worktree slots in the pool (§5, §13). `1` = exact 7.1 serial behavior. There is **no env var** for this — it lives only here, on the project.                                                                                                                                                                                                            |
| `linked_repos`       | array       | `[]`                         | no                      | **Phase 7.3.** Declares the inner/outer linked repos for cross-repo atomic landing (§14). Empty/absent = single-repo (byte-identical to 7.2). Each entry: `{ name, path, role: "inner"\|"outer", gitlink_parent?, gitlink_path? }`. The integrator requires **exactly one `inner` and one `outer`** entry when this is non-empty; the inner entry carries `gitlink_path` (and `gitlink_parent`).                             |
| `verify_steps`       | array       | `[]`                         | no                      | **Phase 7.5.** The multi-step verify DAG (cheap-first, fail-fast, independent steps parallel). Each entry: `{ id, command, depends_on?, cache_key_inputs?, timeout_sec? }`. Empty/absent → a single synthetic `verify` step running `verify_command` (byte-identical 7.2/7.3/7.4). A non-empty array makes `verify_command` optional. Validated (unique ids / no dangling `depends_on` / no cycles → 400). Deep dive: §16.1. |
| `cache_enabled`      | boolean     | `false`                      | no                      | **Phase 7.5.** Master kill-switch for the verify-result cache. `false` (default) = no lookup, no record (byte-identical to no cache table). Flip `false` for an instant revert. Deep dive: §16.2.                                                                                                                                                                                                                            |
| `cache_mode`         | string      | `"off"`                      | no                      | **Phase 7.5.** `"off" \| "on" \| "shadow"`. `off` = inert; `on` = HIT skips the step / MISS runs + records; `shadow` = always runs + compares + emits `verify.cache_mismatch` + uses the real verdict. Adopt via shadow → on (§16.2). Only consulted when `cache_enabled` is `true`.                                                                                                                                         |
| `reject_merge_commits` | boolean | `false` | no | **C4-P3c.** `true` = a request whose `<main tip>..<submitted commit>` range contains a merge commit is rejected (category `other`, reason `merge-commit-in-range: <shas>. ...`) BEFORE the rebase, with no verify and no resolution. The rebase flattens merges and drops their messages, so a trailer on a merge commit never reaches main, and after the rebase no merge is left to detect; this check is the only place the range can be judged. Judged on the commit actually checked out (a branch name and a pinned sha alike); merging main into the branch counts. Single-repo requests only; merge-group members are not checked. `false`/absent = no check (byte-identical). REST-only, like `slo`. |

> **`gitRepoUrl` is a top-level project field, NOT under `settings`.** It is required — the integrator clones it. Do not put it inside `settings.integrator`.

> **`parallelism` has no environment-variable or CLI override.** Operators looking for a `PM_PARALLELISM` env var or a `--parallelism` flag will not find one — it is configured **per project** in `settings.integrator.parallelism` and read at integrator startup. To change it, `PATCH` the project and restart the integrator process.

> **Editing this config: the admin Integrator settings page (recommended).** Most of these fields are editable in the web UI at **`/projects/{projectId}/settings/integrator`** (sidebar → _Integrator_; admin-gated). The page edits `enabled`, `verify_command`, `verify_timeout_sec`, `worktree_root`, `git_remote`, `git_main_branch`, `parallelism`, `linked_repos`, and `clean_keep` (§4.4), plus the top-level `gitRepoUrl`. Saving preserves every field it does not edit.
>
> **REST-only (not in the UI).** The deferred/advanced fields — `verify_steps` (the verify DAG), `cache_enabled` / `cache_mode`, `slo`, `resolver` (§18), `reject_merge_commits`, and `worktree_name` — are **not** editable in the UI and must be set via `PATCH /api/v1/projects/{id}` (below). The settings page round-trips them untouched, so a UI save never drops them.

**Sample `PATCH` body to enable the integrator** (`PATCH /api/v1/projects/{id}`):

```json
{
  "gitRepoUrl": "git@github.com:acme/game_one.git",
  "settings": {
    "integrator": {
      "enabled": true,
      "verify_command": "cargo build --workspace && cargo test --workspace",
      "verify_timeout_sec": 900,
      "worktree_root": "/srv/game_one/integrators/main",
      "git_remote": "origin",
      "git_main_branch": "main",
      "worktree_name": "game_one-integrator",
      "parallelism": 3
    }
  }
}
```

(Omit `parallelism` — or set it to `1` — to keep the serial 7.1 behavior. `game_one` runs `parallelism: 3`.)

The `PATCH /projects/{id}` route validates this with the Zod schema; an invalid config returns 400 with field-level errors. The integrator also re-validates on startup and exits with code 2 if the config is wrong (see §7).

### 4.4 Preserving artifacts across the per-attempt clean (`clean_keep`)

Between every attempt the integrator wipes the worktree to a pristine state, including `git clean -fdx`, which deletes **all untracked files** — build caches and any artifact you dropped into the tree. `settings.integrator.clean_keep` is a list of path patterns to **exclude from that clean** so they survive between attempts.

- Each pattern is appended to the clean as `-e <pattern>`, so `git clean -fdx` becomes `git clean -fdx -e <p1> -e <p2> …`. Empty/absent (`[]`, the default) ⇒ a plain `git clean -fdx`, byte-identical to before.
- Patterns are git pathspec/exclude patterns relative to the worktree root (e.g. `target/`, `.cache/`, `vendor/libclang.dll`).
- Editable in the UI (§4.3) or via PATCH.
- **One list per project**, read at daemon start and given to every pool (single, resolver, inner, outer); patterns that match nothing in a slot are harmless there.
- **It also governs the gitlink overlay** in an outer slot (the materialized inner tree, plus its nested submodules). The overlay is moved in place each attempt (only changed files written, removed ones deleted) and then cleaned the same way, so build outputs inside it survive only if a pattern ANCHORED inside it keeps them, written relative to the outer root (e.g. `rynx/generate/build/`). Unanchored patterns (`build/`, `*.fdb`) are the slot's own and do not reach into the overlay, so no existing entry changes meaning: with no `rynx/...` entry the overlay's untracked files go every attempt, as when it was deleted and rewritten (before 2026-12-05).

**Host-side alternative (often better).** For a fixed input the verify build needs but that is not part of the repo — e.g. a `libclang.dll` a Rust build links against — the cleaner option is to place that artifact **outside every worktree** and reference it by absolute path or via `PATH`. Because it never lives inside a worktree, `git clean -fdx` can never touch it and you don't need a `clean_keep` entry at all. Use `clean_keep` when the artifact _must_ sit inside the tree; use the host-side/PATH approach when it can live anywhere.

### 4.5 Nested repositories the commit does not declare (the sweep)

A pooled slot outlives the commits it verifies. When a candidate retires a submodule (the engine-independence cutover deletes the `rynx` and `tools/rynx-treegen` gitlinks in the candidate itself), the slot still holds that submodule's checkout and its `.git/modules/<name>` gitdir: `reset --hard` and `clean -fdx` leave a nested repository alone, and a `clean_keep` entry under it (`rynx/build`) keeps the directory alive. Verify would then build against a tree the commit no longer contains.

The integrator therefore sweeps the **state**, not a transition: after every reset (`resetForAttempt`), after every checkout of a candidate, after the rebase that produces the tree to verify, and after a committed conflict resolution, every nested repository on disk that `HEAD` does not declare (no `160000` entry, and no `.gitmodules` name mapping to one) is removed. A verify is never swept: what it creates for itself stays.

- A **declared** submodule is never touched. A found repository over **tracked** files loses only its `.git`.
- There is no exemption list: a repository under `engines/` or any other name is removed like the rest.
- The walk reads directory entries only and does not enter `build`, `build_temp`, `prof`, `logs`, `external`, `node_modules` or `generate/build`; a repository inside one of those is not found (documented limit).
- Each removal logs `nested_repo_removed` (`path`, `kind`, `reason`, `headSha`); a `clean_keep` entry that went with a removed parent logs `clean_keep entry '<p>' dropped: parent nested repo '<parent>' undeclared at HEAD`. A sweep over 5 s logs `nested_repo_sweep_slow`.
- Uncertainty removes nothing (not a git repository, unborn `HEAD`); a failed removal throws so the attempt does not verify a retired tree.

---

## 5. Worktree setup (the pool)

The integrator keeps a **pool of `parallelism` isolated git worktrees** per process — one slot per concurrent member. Each slot is a **separate clone** of `gitRepoUrl` (never a shared `.git`), so members never clobber each other. The slots are numbered `0..parallelism-1` under `worktree_root`:

```
${worktree_root}/
  ${worktree_name}-0/   ← pool slot 0 (a clone of gitRepoUrl)
  ${worktree_name}-1/   ← pool slot 1
  ${worktree_name}-2/   ← pool slot 2     (… up to ${worktree_name}-{parallelism-1})
  logs/                 ← per-attempt verify logs (shared across slots)
```

- **Slot path** = `${worktree_root}/${worktree_name}-{i}` for `i` in `0..parallelism-1`.
- At `parallelism: 1` there is exactly **one** slot, `${worktree_name}-0`. (Note: this is the `-0` suffixed dir, not a bare `${worktree_name}/` — the pool always suffixes the slot index, even for N=1.)
- **Logs directory** = `${worktree_root}/logs/` — a sibling of the slots, shared. Logs are NOT placed inside a worktree (which gets wiped between attempts).

**Clone-on-startup (`ensureAll`).** On startup the pool clones any missing slot from `gitRepoUrl` and aligns the configured remote. On-disk clones are **reused** across runs (no destructive teardown), matching the 7.1 single-worktree reuse.

**Startup garbage-collection (`gc`).** Before cloning, the pool prunes **stale numbered slots** left over from a previous run with a _larger_ `parallelism`. It scans `worktree_root` for directories matching `${worktree_name}-<digits>` that are not in the current `0..parallelism-1` set and removes them. (Only numeric-suffixed slot dirs are touched; unrelated directories are left alone.) So shrinking `parallelism` from 5 to 3 cleans up `-3` and `-4` on the next start.

**Lease model (backpressure).** Slots are leased one per admitted member and released on terminal/invalidated. When all slots are leased, new queued requests are **not** picked up (backpressure, §13) — they stay `queued`, never dropped.

**Between attempts.** Before each request the integrator restores a clean state in the worktree:

```
git reset --hard
git clean -fdx
git fetch <git_remote>
git checkout <git_main_branch>
git reset --hard <git_remote>/<git_main_branch>
```

(The `-fdx` clean honors `settings.integrator.clean_keep` — see §4.4 — which excludes listed paths so they survive between attempts.)

This guarantees a clean tree no matter how the previous attempt left things (rebase aborted, verify killed mid-build, etc.).

**Corruption detection and per-slot recovery.** If a slot's `.git` directory is missing or `git status` fails, that slot is considered corrupt: the integrator deletes **just that slot's** directory and re-clones it from `gitRepoUrl` (`pool.repair(slot)`). Because slots are separate clones, the other slots are untouched and the batch continues; the member that was in the corrupt slot is re-admitted (§13).

**Crash recovery on startup.** Before entering its loop, the integrator scans for requests stranded in `integrating` (from a prior crash) and resets each back to `queued`, cancelling any open attempts. This is idempotent — a request an admin already abandoned returns 409 and is skipped.

> **Each integrator process MUST own its `worktree_root`.** Never share a `worktree_root` between two integrator processes. See §10 for the single-machine multi-agent layout.

---

## 6. Verify command conventions

The verify command is the project's gate for "is this tree green?". It is run as:

```
spawn(verify_command, { shell: true, cwd: worktreePath })
```

- **Exit 0 = pass.** The integrator proceeds to push (land).
- **Any non-zero exit = fail.** The integrator rejects the request.
- A per-request override is available via the request's `verifyCmd` field; when set it replaces the project's `verify_command` for that request only.

**Timeout.** If the command runs longer than `verify_timeout_sec` (default `600`), the integrator sends SIGTERM to the process group, then SIGKILL after a short grace period. The failure is categorized as `verify_timeout`.

**Categorization heuristic.** The category is a _hint_, not a contract — the load-bearing artifact is the `logUrl`, which surfaces the raw verify output to the worker. The integrator maps signals to categories as follows:

| Signal                                                                                | Category         |
| ------------------------------------------------------------------------------------- | ---------------- |
| timeout / exit code 124 / killed by SIGTERM / SIGKILL                                 | `verify_timeout` |
| `error[E…]`, or `error:` together with `could not compile`                            | `build_failed`   |
| pytest `FAILED (failures=…` / `= FAILURES =` / `test result: FAILED` / a `FAIL ` line | `test_failed`    |
| `warning:` / eslint / Prettier / clippy markers (with a non-zero exit)                | `lint_failed`    |
| anything else with a non-zero exit                                                    | `other`          |

(Rebase conflicts and push races are detected separately, before/after verify, and map to `conflict` / re-queue respectively — see the design doc §14.6.)

**Cross-repo (`linked_repos`) projects:** the OUTER repo's verify command must NOT
`git submodule update --init` the inner's `gitlink_path` — in the assembled group state the
train materializes those sources itself (they are unfetchable pre-land), and submodule update
hard-fails on the populated path. See **§14.8** for the contract and the drop-in detection idiom.

---

## 7. Logging

- The integrator emits **pino JSON to stdout** with ISO 8601 timestamps. For human-readable output, pipe through `pino-pretty` (not bundled — install it ad hoc):

  ```bash
  node packages/integrator-ref/dist/index.js … | npx pino-pretty
  ```

- **Per-attempt verify logs** are written to `${worktree_root}/logs/${attemptId}.log` and surfaced to workers as the request's `logUrl` (a `file://` URI). Log retention/rotation is the **operator's responsibility** (e.g. a logrotate rule or a cron sweep).

- **Exit codes for supervisors:**

  | Code | Meaning                                                                      | Supervisor action                               |
  | ---- | ---------------------------------------------------------------------------- | ----------------------------------------------- |
  | `0`  | Clean shutdown (received SIGTERM/SIGINT, finished current iteration).        | No restart needed.                              |
  | `1`  | Runtime error (e.g. worktree init failed, missing token).                    | Safe to auto-restart.                           |
  | `2`  | Config error (integrator not enabled, missing required field, bad settings). | **Do NOT auto-restart** — fix the config first. |

---

## 8. Monitoring

Subscribe to the PM event stream, scoped to the project:

```
GET /api/v1/events?project_id=<projectId>
```

Relevant events:

- `merge.request.queued` / `.integrating` / `.landed` / `.rejected` / `.abandoned`
- `merge.request.requeued` — the integrator put an `integrating` request **back** to `queued` (post-verify land-time main drift, a push race, a speculative-suffix invalidation, or crash recovery). **Distinct from `.queued`** (the worker's initial enqueue) so a re-queue is legible instead of looking like a fresh submit or a silent "never picked up". The reason rides the frame; the same reason is also recorded durably as a `requeue` audit row (visible in the per-request timeline and the admin audit log). A re-queue is **not** a rejection — no `merge_rejection` comment, no incident — it simply re-competes on the next pass.
- `merge.attempt.started` / `.completed`
- **Batch markers (Phase 7.2):** `merge.batch.started` / `.member_landed` / `.member_invalidated` / `.completed` (see §13).
- **Group + incident events (Phase 7.3):** `merge.group.started` / `.member_landed` / `.landed` / `.rejected` and `merge.incident.opened` / `.auto_resolved` / `.human_resolved` (see §14). Unlike the relayed batch markers, these are **PM-emitted** (the group/incident services write the row, then emit). Group/incident frames additionally carry `group_id` / `incident_id` / `orphaned_sha` when present.

**SSE frames are flattened.** Each frame carries `entity_type`, `entity_id`, `action`, `actor` (`{ id, name, type }`), and `timestamp` (plus `changes?` / `entity_title?` when present). It does **not** carry the full row. To get full detail, fetch `GET /api/v1/merge-requests/{id}`. Cross-reference: design doc §9.2.

**Phase 7.2 batch tags.** When `parallelism > 1`, the `merge.request.integrating` and `merge.attempt.started` frames additionally carry `batch_id` and `speculative_position` (the member's 0-based admission index within its batch) when the integrator supplied them. These are absent on 7.1-style frames. See §13 for the batch-observability contract.

**Healthy steady state:**

- A `queued` request moves to `integrating` within roughly one poll interval.
- Every request ends in exactly one of `landed` or `rejected` (or `abandoned` if cancelled).
- No request lingers in `integrating` without an eventual `merge.attempt.completed`.

**Startup confirmation.** On a healthy start the integrator prints, to stdout:

```
Integrator ready for project <X> resource <Y>
```

(and logs an `Integrator ready` JSON line with the project, resource, verify command, and worktree root).

---

## 9. Failure modes

Every realistic Month 1 failure, its symptom, and the recovery path. "Operator action" is called out where a human must intervene; everything else is automatic. Pulled from the design doc §15 catalog.

| Failure                                 | Symptom                                                                                                                                                                  | Recovery                                                                                                                                                                                                                                                                                                                                                                         | Operator action                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Integrator crash mid-attempt            | Request stuck `integrating`; no `merge.attempt.completed`; Stage 1 lock TTL expires within ≤5 min                                                                        | On restart the integrator scans stranded `integrating` requests and resets them to `queued` (open attempts → `cancelled`); the lock self-heals via TTL expiry                                                                                                                                                                                                                    | Restart the process (a supervisor does this on exit code 1). |
| Verify timeout                          | `merge.attempt.completed` with `failureCategory=verify_timeout`; `merge.request.rejected` with `category=verify_timeout`                                                 | Automatic: categorize → reject                                                                                                                                                                                                                                                                                                                                                   | None.                                                        |
| Rebase conflict                         | `merge.request.rejected` with `category=conflict`; `failedFiles` captured from the conflicting paths                                                                     | Automatic: categorize → reject (or, with the resolver enabled, an opt-in headless auto-resolution attempt — see §18)                                                                                                                                                                                                                                                             | Worker resolves locally and resubmits.                       |
| Push race                               | `git push` is non-fast-forward after verify passed (main moved); verified tree is stale                                                                                  | Automatic: cancel the attempt, reset request to `queued`, release the lock; the next iteration rebases onto the new main and retries                                                                                                                                                                                                                                             | None.                                                        |
| Already-landed / no-op request          | The request's content is already on `main` (landed out-of-band under a different SHA, or a duplicate submission); after rebase the tree is byte-identical to live `main` | Automatic **no-op land**: under the lane lock, the land path detects `HEAD`'s tree == live `main`'s tree (`git diff --quiet`) and records the request `landed` at the **current** `main` SHA **without pushing** — never advancing `main` by an empty commit, never re-applying. A passing attempt is recorded; the linked task's `landed_sha` git_ref points at current `main`. | None (the queue self-clears; nothing to re-apply).           |
| Disk full                               | Verify / log write / worktree op fails with `ENOSPC`; rejected as `other` with the system error in `failureReason`                                                       | Automatic reject; integrator cannot make progress until space is freed                                                                                                                                                                                                                                                                                                           | **Free disk space** on the integrator host.                  |
| Network drop / PM unreachable           | HTTP calls fail; SSE drops                                                                                                                                               | Retry with exponential backoff; reconcile from DB state on reconnect (poll for in-flight `integrating` request)                                                                                                                                                                                                                                                                  | None (unless the outage is on the operator's side).          |
| PM crash                                | Every call returns `ECONNREFUSED`                                                                                                                                        | Pause loop, backoff, resume from DB state on reconnect                                                                                                                                                                                                                                                                                                                           | Bring PM back up.                                            |
| Task deleted in-flight                  | Request still resolves (`landed`/`rejected`); auto side-effects (git_ref / comment) are silently skipped; structured payload still on the SSE event and the request row  | Automatic (`ON DELETE SET NULL` on `taskId`; service checks `taskId !== null`)                                                                                                                                                                                                                                                                                                   | None.                                                        |
| Verify command missing / non-executable | `spawn` fails with `ENOENT` / `EACCES`; rejected as `other` with the system error in `failureReason`                                                                     | Automatic reject                                                                                                                                                                                                                                                                                                                                                                 | **Fix `verify_command`** in project settings.                |
| Admin force-cancel mid-verify           | Admin POSTs `/force-cancel`; request → `abandoned` while the integrator is mid-verify                                                                                    | The integrator's next service call returns 409; it bails, kills any running verify, and releases the lock                                                                                                                                                                                                                                                                        | None.                                                        |

### 9.1 Phase 7.2 batch failure modes (`parallelism > 1`)

Additional modes when speculative batching is enabled. Pulled from 7.2 design §15.

| Failure                    | Symptom                                                                                                               | Recovery                                                                                                                                                                                                                                         | Operator action                                                                             |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Worktree pool exhaustion   | All `parallelism` slots leased; queue depth grows; new requests stay `queued` (not picked up)                         | **Backpressure** — requests are neither dropped nor picked up; slots free as members terminate and the next FIFO request is admitted. No data loss.                                                                                              | None (raise `parallelism` if throughput is the bottleneck and the host has capacity).       |
| One slot corrupt mid-batch | A member's git op fails on a corrupt `.git` in its slot                                                               | `pool.repair` rebuilds **that slot only** (delete + re-clone); the member is `resetToQueued` and re-admitted. Other slots/members continue.                                                                                                      | None.                                                                                       |
| Integrator crash mid-batch | In-memory batch lost; lane lock held by the dead process; N requests stuck `integrating`                              | The lane lock TTL-frees in ≤5 min; the next integrator's `acquire` reclaims it. On restart the crash-recovery sweep resets **ALL** `integrating` in the lane → `queued`. **No orphan `main` advance** — a push only happens under the live lock. | Restart the process (supervisor on exit code 1).                                            |
| Per-member verify hang     | One member's verify exceeds `verify_timeout_sec`                                                                      | The **per-member** `runVerify` timeout fires and kills **just that** worktree's verify subtree; `timedOut → category verify_timeout` (real, not retried) → reject + invalidate that member's dependent suffix. Siblings untouched.               | None.                                                                                       |
| Predecessor stale at land  | At land time, live `main` ≠ the expected predecessor SHA, or `push` is `non_fast_forward`                             | **Fast-forward-or-reverify guard**: cancel the attempt, `resetToQueued`, re-admit with the corrected base, re-verify. (Should not occur while holding the lane lock; guarded regardless.)                                                        | None.                                                                                       |
| Transient verify failure   | Verify child never ran (`ENOENT`/`EACCES`) or was killed by a signal the integrator did NOT fire (OOM, operator kill) | **Retry** the same member against the same speculative base, after backoff (**1s / 5s / 15s**, cap 3 retries). Each retry is a fresh attempt row. After the cap, treat as real → reject + suffix invalidation.                                   | None (investigate if it recurs — e.g. a flaky verify command or an under-provisioned host). |

---

## 10. Single-machine, multi-agent guidance

**The rule: `worktree_root` is per-integrator-process, never shared.** Two integrator processes must never point at the same `worktree_root` — they would clobber each other's worktrees and logs. Give each lane its own root.

Recommended `game_one` layout. game_one runs **cross-repo** (Phase 7.3): `rynx` (inner) embedded in
the `game` repo (outer) as a `160000` gitlink at `gitlink_path`. With `linked_repos` declared the
integrator builds **a separate worktree pool per linked repo** (in addition to the base
single-repo pool), each pool sized `parallelism`. The per-repo pool base name is
`${worktree_name}-${role}` (so `…-inner` / `…-outer`), then `-{0..N-1}` per slot. Layout for one
lane, `main`, `parallelism: 3`:

```
/srv/game_one/
  integrators/
    main/                              ← worktree_root for (game_one, main)
      game_one-integrator-0/           ← base (single-repo) pool slot 0 (clone of gitRepoUrl)
      game_one-integrator-1/           ← base pool slot 1
      game_one-integrator-2/           ← base pool slot 2
      game_one-integrator-inner-0/     ← INNER (rynx) pool slot 0 (clone of linked_repos[inner].path)
      game_one-integrator-inner-1/     ← inner pool slot 1
      game_one-integrator-inner-2/     ← inner pool slot 2
      game_one-integrator-outer-0/     ← OUTER (game, holds the gitlink) pool slot 0 (clone of linked_repos[outer].path)
      game_one-integrator-outer-1/     ← outer pool slot 1
      game_one-integrator-outer-2/     ← outer pool slot 2
      logs/                            ← per-attempt logs (shared)
```

At `parallelism: 1` each pool collapses to a single `-0` slot. Raising `parallelism` to N adds
slots `…-{0..N-1}` to every pool; lowering it prunes the now-extra numbered slots on the next
startup (`gc`, §5). **Single-repo (no `linked_repos`)** collapses to just the base pool
(`game_one-integrator-{0..N-1}/`) — exactly the 7.2 layout. The base pool is still cloned and
crash-swept even when `linked_repos` is set; group integration uses the inner/outer pools, the base
pool serves any single-repo (`group_id` null) requests on the same lane (§14, §13.1).

Adding a second lane later means a second root (e.g. `/srv/game_one/integrators/<resource>/`), a second process, and its own pool of slots — never a shared directory. On a host that runs the vendored bundle, every lane is one entry in the distribute config's top-level `lanes` and is started by the ONE generated supervisor (§11.1); each lane's token, `stop.flag` and logs live in `lanes/<lane>/`, never beside the bundle.

**The lane-ownership lock (Phase 7.2).** Within a lane, the integrator acquires the `(project, resource)` merge lock **once per batch** (not once per request), heartbeats while the batch is in flight, and releases it when the lane drains. The lock means "exactly one integrator owns this lane." If you accidentally start a **second** integrator for the same `(project, resource)`, it requests the lock, gets a `queued` (not-granted) result, and **idles** — it never reaches the land path, so there is no double-push to `main`. This is the structural guard against two integrators racing `main`. (Still: run exactly one process per lane; a second one is wasted, not dangerous.)

**Workers are entirely separate.** A worker's own checkout has nothing to do with the integrator's worktree. The `worktreePath` field on a merge request is **informational only** (it records the worker's host path for observability); the integrator always uses its own configured `worktree_root` / `worktree_name`.

---

## 11. Deployment

### Manual run

```bash
PM_API_TOKEN=<token> \
  node packages/integrator-ref/dist/index.js \
    --project 01HXYZ... \
    --resource main \
    --pm-url http://localhost:3000 \
    --log-level info \
    --poll-interval-sec 30
```

### systemd

```ini
[Unit]
Description=PM integrator (game_one / main)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/project-management
EnvironmentFile=/etc/pm/integrator-game_one.env   # holds PM_API_TOKEN=...
ExecStart=/usr/bin/node packages/integrator-ref/dist/index.js \
  --project 01HXYZ... --resource main --pm-url http://localhost:3000
Restart=on-failure
RestartPreventExitStatus=2   # exit code 2 = config error: do NOT restart, fix config
KillSignal=SIGTERM           # triggers graceful shutdown

[Install]
WantedBy=multi-user.target
```

`RestartPreventExitStatus=2` honors the integrator's config-error exit code so a broken config fails loudly instead of crash-looping.

### docker

Mount the `worktree_root` as a volume (so worktree + logs survive restarts) and pass configuration via environment:

```bash
docker run -d \
  --name pm-integrator-game_one-main \
  -v /srv/game_one/integrators/main:/srv/game_one/integrators/main \
  -e PM_API_TOKEN=<token> \
  -e PM_PROJECT_ID=01HXYZ... \
  -e PM_API_URL=http://pm-host:3000 \
  <image> \
  node packages/integrator-ref/dist/index.js --resource main
```

### 11.1 Several lanes on one host: the generated supervisor

`scripts/distribute.mjs` generates the supervisor for a vendored bundle. Lanes are a **host property**, declared once at the top level of the (gitignored) `distribute.config.json`; every target that receives the integrator bundle gets the same `lanes.json` and ONE supervisor next to it:

```jsonc
{
  "lanes": [
    { "name": "game_one", "projectId": "01KSMSZVN87QWZZBY7AR7QV149", "env": { "GAMEONE_ENGINE_PRUNE_FORCE": "1" } },
    { "name": "rynx_engine", "projectId": "01...", "resource": "main" }
  ],
  "targets": [
    { "name": "game_one", "mcpDest": "...", "integratorDest": "D:/code/game_one/tools/pm-integrator/pm-integrator.mjs", "docsDest": "...", "workerDocDest": "..." },
    { "name": "integrator-deploy", "integratorDest": "D:/pm-integrator-deploy/pm-integrator.mjs" }
  ]
}
```

- **Lane** = one `(project, resource)` train. `name` matches `^[a-z][a-z0-9_-]{0,31}$` and is unique; `(projectId, resource)` is unique (the supervisor's mutex is keyed by it); `resource` defaults to `main`, `pmUrl` to `http://localhost:3000`. `env` is extra environment for that lane's daemon — and so for its verify children: names `^[A-Z][A-Z0-9_]*$`, string values; `PM_API_TOKEN` and `PM_INTEGRATOR_LOG_FILE` are refused because the supervisor owns them. `lanes.json` holds no secret and may be committed.
- **Targets** take any subset of `mcpDest`, `integratorDest`, `docsDest`, `workerDocDest`; unknown keys are refused (a typo must not silently drop an artifact). A deploy directory outside every repo — so the daemon does not run from a checkout that moves under it — needs only `integratorDest`. Two targets may not share a destination or a launcher directory.
- **Legacy:** a target `projectId` (+ `resource`/`pmUrl`) is one lane named `default` for that target. It cannot be combined with top-level `lanes`, and its token now lives in `lanes/default/pm_token.txt`.
- **Generated, receipt-guarded** like the bundles: `lanes.json`, `run_daemon.bat`, `run_daemon_supervised.ps1`, `run_daemon.sh`, `pm_token.txt.template`. No launcher contains a project id.

Run a lane: `run_daemon.bat <lane>` (or `run_daemon_supervised.ps1 -Lane <lane>`, `./run_daemon.sh <lane>`). With exactly one lane the name may be omitted; with more there is no default (exit 2, the valid lanes listed). Everything that belongs to a lane is in `lanes/<lane>/`:

| File | Purpose |
| --- | --- |
| `pm_token.txt` | The lane's PM API token. You create it; the supervisor never prints it and never writes it. Missing → exit 2. |
| `stop.flag` | `New-Item -ItemType File lanes\<lane>\stop.flag` stops **that lane only**: the daemon sees it via `--stop-file`, finishes its current loop iteration and exits 0; the supervisor deletes the flag and exits 0. |
| `supervisor.log` | The supervisor's own log (restarts, backoff, the lane's env KEYS — never values or the token). |
| `daemon.log` | The daemon's JSONL log (`PM_INTEGRATOR_LOG_FILE`). |

The lane directory is also the daemon's working directory. `lanes.json` is re-read before every daemon start, so an `env` change reaches the next start; a change of the lane's `projectId`/`resource` under a running supervisor is refused (exit 2) instead of adopted. Exit codes: 0 clean stop, 1 unexpected or a duplicate supervisor for the same train, 2 configuration (lane, `lanes.json`, token).

**The supervisor and the bundle are deployed together.** `--stop-file`, `--lane` and `--host-slots-file` are new: an older bundle rejects them and the supervisor would crash-loop. A daemon started by an OLDER supervisor (one `stop.flag` beside the bundle, read only between daemon runs) cannot be stopped by that flag while it runs — stop it with Ctrl+C in its console, or end its process by PID while the lane is idle.

### 11.2 The host verify semaphore (`hostSlots`)

Two lanes on one machine are two concurrent verifies unless something bounds the HOST. Declare it once, at the top level of the distribute config beside `lanes` (a lane cannot carry its own — two lanes could then disagree and hold two semaphores):

```jsonc
"hostSlots": {
  "dir": "D:\\pm-host-slots",          // ABSOLUTE; every lane (and the engine canary) on the host uses this one
  "count": 1,                           // concurrent verifies the host allows
  "identityCommand": ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "<checkout>\\tools\\host\\process_identity.ps1"]
}
```

It is emitted into `lanes.json`; the supervisor passes `--lane <name> --host-slots-file <lanes.json>`, and a `lanes.json` with no `hostSlots` means unbounded (today's behaviour). Every verify pipeline — single-repo, cross-repo group (one ticket for both repos), orphan recovery — acquires a slot before its first step and releases it in a `finally`; waiting never counts against `verify_timeout_sec` (a step's clock starts at spawn), stamps the stall watchdog's liveness box, and honours cancellation. With `count: 1` a lane with `parallelism > 1` verifies its speculative batch one member at a time.

- **Queue:** `<dir>/queue/<seq:12>.ticket`, one JSON file per verify `{lane, pid, startTicks, requestId, state, children[]}`. A ticket holds a slot iff it is `active` and among the first `count` LIVE active tickets in seq order (never mtime). Allocation is lock-free: `max(seq)+1`, published by an exclusive link, so a seq is never issued twice and a newcomer never sorts ahead of an existing ticket. Release/reclaim rewrite the state in place; the pruner removes ended tickets only far below the high-water mark and older than a day.
- **Identity** is pid + process start time, obtained ONLY from `identityCommand` (`-Pid <a,b,...>` appended; one line `pid=<n> alive=<0|1> ticks=<n|unreadable>` per pid). The daemon probes ITSELF at startup and exits 2 if the command cannot read a start time — otherwise every holder would read "unreadable = live" and the first dead one would wedge the host. A recycled pid (alive, different ticks) is dead; an unreadable identity is live.
- **Reclaim:** any contender reclaims a dead holder's ticket. The verify shells the holder recorded are killed (`taskkill /T /F`) only if each one's identity, re-read immediately before the kill, still matches the recorded one.
- **Heartbeat:** `host_slots: [{request_id, state: waiting|held, seq, position, holder_lane, holder_pid, waited_ms}]`; `waited_ms` stays on the held entry so the server's stall check can subtract the wait.
- **Inspect:** `node pm-integrator.mjs --host-slots-probe --host-slots-file <lanes.json>` prints every ticket and its liveness as the daemon reads it, then exits.

Not covered: the Phase 7.6 resolver agent runs builds of its own inside its session (resolver is off by default), and the legacy `runOnce` loop (`loop.ts`) is not reachable from the daemon entry.

### Graceful shutdown

On `SIGTERM` / `SIGINT` the integrator finishes its current loop iteration (it does not abort an in-flight land/reject), stops the SSE subscriber, and exits with code 0.

---

## 12. 30-minute deploy checklist

1. **Enable the integrator on the project.** `PATCH /api/v1/projects/{id}` with `settings.integrator.enabled = true` plus `verify_command` and `worktree_root` (see §4.3 for the sample body).
2. **Set `gitRepoUrl`** on the project (top-level field) to a clonable repo URL.
3. **Create an `ai_agent` user and API token** in PM; export it (e.g. `export PM_API_TOKEN=…`).
4. **Build:** `pnpm install && pnpm --filter @urtela/pm-integrator build`.
5. **Run:**
   ```bash
   node packages/integrator-ref/dist/index.js --project <id> --resource main --pm-url <url>
   ```
   Confirm the `Integrator ready for project <id> resource main` line.
6. **Submit a test merge request** with a trivially-passing verify override:
   - via MCP: `pm_request_merge` with `verify_cmd: "exit 0"` (and a `branch` or `commit_sha` to integrate).
7. **Watch it land.** Subscribe to `GET /api/v1/events?project_id=<id>` and confirm the sequence `merge.request.queued → .integrating → merge.attempt.started → .completed → merge.request.landed`. Confirm a `landed_sha` git_ref appears on the linked task.

If step 7 lands, the lane is operational.

---

## 13. Speculative batching (Phase 7.2)

Setting `parallelism: N > 1` turns the serial loop into a **speculative batch scheduler**: N integrations run in flight at once, throughput scaling toward the verify-runtime ceiling instead of being capped by serial integration. This section is the operator-facing summary; the authoritative spec is `docs/design/phase-7.2-design.md`.

### 13.1 How a batch runs

1. **One acquire per batch.** When queued work exists and the lane is unowned, the integrator acquires the `(project, resource)` lock **once** (lane ownership), heartbeats every 60s for the whole batch, and releases it when the lane drains. A second integrator on the same lane gets a not-granted result and idles (§10).
2. **Speculative rebase.** Members admit FIFO. Member 0 (the prefix anchor) rebases on live `main`. Member K rebases on its surviving predecessor's already-rebased tree (i.e. `main + 0 + … + K-1`) — it assumes the predecessors land first. (The rebases serialize; the verifies overlap — that overlap is the throughput win.)
3. **Concurrent verify.** Each member runs its verify command in its own pool slot; up to N verifies run at once.
4. **Serialized lands.** Lands happen in batch order: a member lands only after every predecessor has landed, fast-forwarding `main` to its verified tree — **no re-verify** (it already verified against exactly that base).
5. **Suffix invalidation on failure.** When a member fails (verify non-zero / rebase conflict / push error — not a benign main-drift), exactly its **dependent suffix** (every member that speculated on it) is invalidated and re-admitted against the corrected base; **predecessors that already passed still land**. "A single failure invalidates exactly the dependent suffix — never more, never less."
6. **Transient retry.** A verify that _never ran_ (spawn failure) or was killed by a signal the integrator did not fire (OOM / operator kill) is retried on the same base with **1s / 5s / 15s** backoff (cap 3). A verify that hits its own `verify_timeout_sec` is a **real** failure (not retried).

`parallelism: 1` is exactly the 7.1 serial loop (a batch of one): one slot, base = live `main`, immediate land — PM-observably identical to before.

### 13.2 Observability

There is **no PM batch table** — the integrator owns batch state in memory and relays observability over SSE. Two mechanisms:

**Tagged existing events.** `merge.request.integrating` and `merge.attempt.started` frames carry `batch_id` and `speculative_position` (the member's 0-based admission index) when batching is active. Absent on 7.1-style frames.

**Four batch-marker events.** The integrator POSTs each marker to a thin relay endpoint and PM re-emits it on the SSE stream (persisting nothing):

- **Endpoint:** `POST /api/v1/projects/{projectId}/merge-batches/events` — **integrator (`ai_agent`) only** (403 for any other caller). The reference integrator wires this automatically (`onBatchEvent` → `postBatchEvent`); a failed POST is logged and never crashes the loop.
- **Markers** (all carry `batchId`):

  | Event                            | Payload                                                                           |
  | -------------------------------- | --------------------------------------------------------------------------------- |
  | `merge.batch.started`            | `{ batchId, resource, memberCount, memberRequestIds[] }`                          |
  | `merge.batch.member_landed`      | `{ batchId, requestId, speculativePosition, landedSha }`                          |
  | `merge.batch.member_invalidated` | `{ batchId, requestId, speculativePosition, reason, failedPredecessorRequestId }` |
  | `merge.batch.completed`          | `{ batchId, landed, rejected, invalidated }` (counts)                             |

The `batchId` is a ULID **minted by the integrator**; PM never generates or persists it. These events are the entire batch-observability contract (the Phase 7.4 dashboard consumes them — there is no batch query API).

### 13.3 Sizing `parallelism`

`parallelism` is bounded by the host's capacity to run N concurrent verify builds (CPU/RAM/disk) and N worktree clones on disk. `game_one` runs `parallelism: 3`. Start small, watch the per-attempt verify logs and host load, and raise it only if the queue is verify-bound. Remember: each slot is a full clone of the repo under `worktree_root` (§5), so disk grows ~linearly with N. With `linked_repos` declared, disk grows ~linearly with `N × (1 + number_of_linked_repos)` — the base pool plus the inner and outer pools each get N slots (§14).

---

## 14. Cross-repo atomicity (Phase 7.3)

A **merge group** binds one merge request per linked repo so they land **as a unit or not at all** — game_one's `rynx` inner Rust workspace and the outer `game` repo that embeds it as a `160000` gitlink. No half-landed gitlink state ever reaches outer `main`. This section is the operator-facing summary; the authoritative spec is `docs/design/phase-7.3-design.md`.

The state is **PM-owned and durable** (unlike the in-memory batch state of §13): two tables, `merge_request_groups` and `merge_incidents`, plus a nullable `merge_requests.group_id`. That is what makes the dangerous middle case — inner landed, outer push failed — _detectable from PM alone, no SSH into the integrator host_.

### 14.1 Declaring linked repos

Set `settings.integrator.linked_repos` on the project (snake_case, sibling of `parallelism`). The integrator requires **exactly one `inner` and one `outer`** entry, or it exits with config code 2. Empty/absent = single-repo (byte-identical to 7.2).

```json
{
  "settings": {
    "integrator": {
      "enabled": true,
      "verify_command": "cargo build --workspace && cargo test --workspace",
      "worktree_root": "/srv/game_one/integrators/main",
      "parallelism": 3,
      "linked_repos": [
        {
          "name": "rynx",
          "path": "/srv/git/rynx.git",
          "role": "inner",
          "gitlink_parent": "game",
          "gitlink_path": "vendor/rynx"
        },
        {
          "name": "game",
          "path": "/srv/git/game.git",
          "role": "outer"
        }
      ]
    }
  }
}
```

- `name` — logical repo name (matches the group member's target repo).
- `path` — the repo's remote: a bare-repo path, a local path, **or** a remote/`file://`/SSH/HTTPS URL. For a URL `path`, the integrator maintains a local **`--mirror` bind clone** under `worktree_root` (`bind-<name>.git`, refs + objects only), fetched before each ref resolution — this is what makes URL `path` entries work end-to-end (simple-git cannot resolve a ref against a URL directly, so the bind clone gives it a local repo to query).
- `role` — `"inner"` or `"outer"`. The role is **config-declared and authoritative** (never inferred from git).
- `gitlink_parent` (inner only) — the `name` of the outer repo that embeds this inner.
- `gitlink_path` (inner only) — the path inside the outer working tree where the gitlink/submodule lives (e.g. `vendor/rynx`). The integrator only ever mutates the gitlink **SHA** at this path; it never touches `.gitmodules` (the operator seeds that once).

> `gitRepoUrl` (the top-level project field) still names the **base** single-repo pool's clone source. The linked repos' clone sources are their own `path` entries. All three are cloned under `worktree_root` (§10).

### 14.2 The inner/outer worktree pools

When `linked_repos` is non-empty the integrator builds **one worktree pool per linked repo**, each sized `parallelism`, with base name `${worktree_name}-${role}` (so `…-inner` / `…-outer`) and slots `-{0..N-1}` (the §10 layout). A group integration leases **one correlated pair** — one inner slot + one outer slot — for the whole assemble → verify → land cycle, and releases both exactly once when it resolves. If either pool is exhausted, the group stays `forming` (backpressure) and retries next pass; nothing is half-acquired.

### 14.3 The atomic-land protocol (inner-then-outer, under the lane lock)

A group is picked up and integrated **under the same `(project, resource)` lane lock** the integrator already uses — there is no second lock. The cycle:

1. **Bind members → roles.** Each member's identity ref (commitSha-preferred, else branch) is resolved in each linked repo's clone; the member binds to the repo whose clone resolves it, and its role comes from config. An ambiguous binding (resolves in both repos, or neither) rejects the group cleanly from `forming`.
2. **Assemble** (no push, no PM mutation yet): rebase the inner member onto live inner `main` → `Ri`; rebase the outer member onto live outer `main`; commit the outer gitlink at `gitlink_path` to `Ri` → `Ro`; **materialize** the inner@`Ri` sources into the outer working tree at `gitlink_path` so the outer verify actually sees them. **Git LFS:** when the inner repo tracks files via git-lfs, materialize is **LFS-aware** — it writes the inner tree with `GIT_LFS_SKIP_SMUDGE=1` (so checkout-index never queries the OUTER LFS endpoint, which lacks the inner's objects → no 404), then **overlay-copies the real binaries** from the smudged inner pool worktree over the written pointers. The outer **working tree** thus holds the inner's real LFS binaries for verify, while the **committed** outer tree carries only the `160000` gitlink. Materialize also **purges any stale overlay first** and **exports the inner repo's nested submodules recursively** into the overlay — see §14.8 for the full overlay guarantees and the verify-command contract at the gitlink path. (This applies to **both** the LAND assemble path and the recovery roll-forward — see §14.5.)
3. **Pick up** (`forming → integrating`, flips members) and start a per-member attempt.
4. **Verify the assembled state**: run the inner and outer verify commands **concurrently**, both against the assembled checkout, and AND the results. Any repo failing → reject the **whole** group (nothing pushed, no incident).
5. **Land**, under the lock, with a single pre-push drift re-check on both live mains:
   - **PUSH 1 (inner):** fast-forward inner `main` → `Ri`.
   - **PUSH 2 (outer):** fast-forward outer `main` → `Ro` (gitlink → `Ri`).

Both pushes are verify-gated fast-forwards; a non-fast-forward push is _rejected_ by git, never forced. The lane lock spans both pushes; there is deliberately no second outer-drift recheck between them (the FF push itself gates outer drift).

### 14.4 The three failure points

- **(a) Inner push fails** → reject the whole group cleanly. The outer is **never touched**, nothing landed.
- **(b) Outer push fails _after_ the inner landed → THE ORPHAN.** Outer `main` is unchanged (the push rejected → no half-landed gitlink). The integrator marks the inner member `orphaned`, opens a durable `merge_incident` (`orphaned_inner`, recording the orphaned inner SHA), rejects the outer member, and marks the group `partially_landed`. This is the only case that leaves a repo advanced relative to the other — and it is fully recorded in PM.
- **(c) Assembled verify fails** → reject the whole group. Nothing pushed, no incident.

### 14.5 Orphaned-inner incident model + recovery

An open `orphaned_inner` incident means: inner `main` is at the orphaned SHA `O`, and the outer gitlink references some earlier inner SHA. It is the **sole durable record** of a real orphan — recovery is **PM-keyed** (it queries open incidents), never reconstructed from git SHA comparison.

Recovery runs opportunistically on a later integration pass, under the lane lock:

- **Auto-rollforward** (the common path): the incident is **reconcilable** when the current outer gitlink is an _ancestor_ of `O` (checked in the inner repo). The integrator assembles the roll-forward outer tree (gitlink → `O`, inner sources materialized), **verifies it** (the safety gate), then does a verify-gated fast-forward push of outer `main`, and resolves the incident `auto_resolved`. Outer `main` advances **only** by a verified, fast-forward push.

  > **Git LFS (closed):** the roll-forward assemble is now **LFS-aware**, exactly as the LAND assemble. Recovery **checks `O` out in the inner worktree** (so the inner clone's LFS filter smudges `O`'s correct binaries) and then materializes the inner sources **with** the LFS overlay — the real inner LFS binaries are copied into the outer working tree before verify. A **fail-loud guard** refuses to overlay an **unsmudged pointer** (it throws rather than silently rolling a pointer forward), and the whole assemble window is wrapped so **any** materialize failure (smudge 404, the fail-loud guard, a bad object) **escalates cleanly** — the incident stays `open`, nothing is pushed, and a human completes the roll-forward. An orphan whose inner sources **can** be materialized as real binaries auto-rolls-forward with those binaries; one that cannot escalates (a pointer is never rolled forward).

- **Human escalation**: if the current gitlink is **not** an ancestor of `O` (divergent intervening outer history), or the ancestry check errors, or the assembled roll-forward tree fails verify — the integrator **escalates**: it logs an escalation warning and **leaves the incident `open`** (it never auto-mutates). A human lands a reconciling change and closes it `human_resolved` (admin-only resolve). Transient conditions (pool exhaustion, outer drift, a push race) are _deferred_ instead of escalated — the incident stays open and the next pass retries.

Operators detect incidents from PM alone:

```
GET /api/v1/projects/{projectId}/merge-incidents?state=open
GET /api/v1/merge-incidents/{id}
```

(or the worker MCP tools `pm_list_merge_incidents` / `pm_get_merge_incident`). An open incident is also surfaced as a `merge_incident` comment on the linked task and a `merge.incident.opened` SSE event.

### 14.6 Cross-repo failure modes

Additional modes when `linked_repos` is declared. Pulled from 7.3 design §11.

| Failure                                                            | Symptom                                                                                                                      | Recovery                                                                                                                                                                                                                                                                                     | Operator action                                                                                                |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Inner push race                                                    | `non_fast_forward` on PUSH 1 (another lander advanced inner main)                                                            | The **whole group** rejects cleanly; outer never touched; it re-integrates as a unit later. `merge.group.rejected`.                                                                                                                                                                          | None.                                                                                                          |
| Outer push race / network drop after inner landed (**the orphan**) | PUSH 2 fails after the inner landed; group → `partially_landed`; a `merge.incident.opened` event; member → `orphaned`        | Auto-rollforward on a later pass when the gitlink is an ancestor of the orphan (verify-gated outer FF push) → incident `auto_resolved`.                                                                                                                                                      | None (watch for incidents that stay `open` — those need a human).                                              |
| Un-reconcilable orphan                                             | Recovery finds the gitlink is **not** an ancestor of `O` (divergent outer history), or the roll-forward tree fails verify    | **Escalate**: incident stays `open`, comment posted, outer untouched.                                                                                                                                                                                                                        | **Human lands a reconciling change**, then the incident is resolved `human_resolved` (admin-only).             |
| Assembled verify fails                                             | A repo's verify exits non-zero on the assembled tree                                                                         | The whole group rejects (`merge.group.rejected`); nothing pushed, no incident.                                                                                                                                                                                                               | Worker fixes the failing repo and resubmits the group.                                                         |
| Ambiguous member→role binding                                      | A group member's ref resolves in both linked repos or neither                                                                | The group rejects from `forming` with the binding reason (no worktrees leased).                                                                                                                                                                                                              | Worker resubmits with members whose `commit_sha` (preferred) or `branch` resolves unambiguously per repo.      |
| Inner-only group: real member binds OUTER                          | A `synthesize_outer` group rejects from `forming` with "outer-only changes don't need a group; submit a plain merge request" | Clean reject, nothing leased or pushed.                                                                                                                                                                                                                                                      | Worker submits the outer change as a plain `pm_request_merge` (or fixes the ref to point at the inner change). |
| Stranded group (crash between PUSH 1 and the incident write)       | A group left `integrating` by a crash with **no** open incident — the §6.4 window                                            | On startup the integrator's **stranded-group sweep** resets the whole group (+ members) to `forming` to re-integrate; the inner re-push is a fast-forward no-op and the outer push completes the atom. A stranded group **with** an open incident is left for orphan recovery (never reset). | Restart the process (supervisor on exit code 1).                                                               |
| Inner/outer pool exhaustion                                        | A correlated slot is unavailable                                                                                             | **Backpressure** — the group stays `forming` and retries when a slot frees.                                                                                                                                                                                                                  | None (raise `parallelism` if groups are throughput-bound).                                                     |

Every row preserves the prime invariant: **outer `main` is never advanced to a gitlink whose assembled tree has not passed verify** — not in land, not in recovery.

### 14.7 Worker flow (MCP)

`pm_request_merge_group` accepts **exactly one of two top-level forms** (the server enforces the exclusivity), and the `members` form has inner-only and outer-only variants. Four shapes:

- **INNER-ONLY: exactly ONE member spec + `synthesize_outer: true` — RECOMMENDED for any change that lives entirely in the inner repo.** PM submits the real inner member and records a **synthetic** outer member in the same transaction; at integration the integrator synthesizes the outer candidate against **live outer `main`** (gitlink commit → the rebased inner SHA) and fills the synthetic member's `landedSha` at land. There is no worker-minted bump branch to go stale, so the stale-bump `outer_conflict` rejection class is **structurally impossible** for this form — see §14.9. The flag is strict: it must be exactly `true` (a 1-member array without it stays a 400), the topology must declare exactly one inner + one outer in `linked_repos` (else 400), and it cannot combine with `member_request_ids`.
- **OUTER-ONLY: exactly ONE member spec + `synthesize_inner: true` — for an outer change that just needs current inner (the common "my outer needs current rynx" case).** The mirror of `synthesize_outer` (mutually exclusive with it): PM submits the real outer member and records a **synthetic** inner member; at integration the integrator lands the outer with inner as a **no-op** (`Ri` = live inner `main`; inner main never advances). You do **not** have to mint a matching inner member. It is ancestry-gated — the outer's gitlink must be an ancestor of live inner `main` (i.e. the inner state you pin is already landed); a diverged/unreachable gitlink rejects legibly (see §14.11). Same strictness as `synthesize_outer` (exactly `true`, one inner + one outer in `linked_repos`, no `member_request_ids`).
- **MULTI-MEMBER `members` (≥2 specs) — the atomic form for REAL outer content changes.** Pass ≥2 member specs (each `{ branch and/or commit_sha, verify_cmd?, task_id? }`); PM **submits and groups them in a single transaction**, so every member is **born group-bound**. This closes the submit→group window entirely: a freshly-submitted member can never be grabbed by a single-repo pickup mid-grouping. Use it when the outer member carries real outer-repo content. **You no longer need to hand-fix a stale gitlink on the outer branch:** a mixed feature branch (real source + a gitlink pinned to an inner commit that is already landed / an ancestor of the landing inner) now **lands automatically** — the train strips the stale gitlink hunk and authors the gitlink to the landing inner (§14.11). A pure gitlink-bump outer member is likewise auto-converted (§14.10). Inner-only is still preferred when the change is inner-only.
- **`member_request_ids` — the legacy two-step form.** Submit each repo's change as a normal merge request first (`pm_request_merge`, giving each member a `branch`/`commit_sha` and `verify_cmd`), then bind ≥2 already-queued, ungrouped request ids into the group. Cannot combine with `synthesize_outer` / `synthesize_inner`.

**When a gitlink IS rejected, the reason is now on your task.** An unpushed or diverged inner gitlink no longer stalls silently — you get a structured `merge_rejection` comment on the linked task with a clear category: `gitlink_unreachable` (the pinned inner commit was never pushed to the inner origin → push inner first, or submit the inner change as a group member) or `gitlink_diverged` (the pinned inner state is not contained in the landing inner → submit the matching inner change, or ensure the gitlink is an ancestor of inner `main`). See §14.11.

Either way, a **grouped member is structurally guarded from single-repo pickup**: when a member's `group_id` is set, `transitionToIntegrating` returns **`409 GROUPED_MEMBER`** — independent of the client's list query and of serial vs. parallel mode (the query filter is a fast-path optimization, the 409 is the hard guard; honest dual-mechanism). The group lands or fails atomically; the worker subscribes to `merge.group.landed` / `merge.group.rejected` with the returned group id. `pm_get_merge_group` reports the group + member statuses.

### 14.8 The materialized gitlink overlay + the verify-command contract

During a **group** verify, the outer working tree at `gitlink_path` is populated **by the train**
(step 9 "materialize"), as plain files with **no `.git`** — and that is structurally unavoidable:
the inner candidate `Ri` exists **only in the integrator's local clones** at that point (it has not
been pushed to the inner remote — that's the whole point of pre-land verify), so a
`git submodule update --init` at that path could **never** fetch it even from an empty directory.
The materialized overlay IS the delivery mechanism for the inner sources. Three consequences:

**What the train guarantees in the assembled outer working tree:**

- the inner repo's **full tree at `Ri`** (tree-exact, via `read-tree`/`checkout-index` — never a
  working-tree copy, so no build junk leaks in);
- every **nested submodule of the inner repo, recursively** (jolt/zstd/… in the game_one shape):
  the train runs `git submodule update --init --recursive` in the **inner pool worktree** (a real
  clone, where it works; the clones persist across attempts) and exports each nested HEAD tree
  into the overlay. The first init needs network to the nested URLs; failure rejects the group
  for that pass (nothing pushed);
- the inner repo's **real Git LFS binaries** (the §14.3 LFS overlay), plus a best-effort
  `git lfs pull` inside nested submodules before their export.

**The verify-command contract (the operator's side):** the outer verify command **MUST NOT run
`git submodule update --init` against `gitlink_path`** in the assembled state — the path is
populated but unregistered, so git hard-fails with
`fatal: destination path '…' already exists and is not an empty directory` (observed live on
game_one, 2026-06-10). Other outer-level submodules still need initializing, so exclude exactly
the gitlink path. The detection idiom — "populated but not a repo ⇒ assembled mode":

```bat
REM cmd / pm-verify.bat — rynx = the gitlink_path. (Env-var pattern, NOT an
REM if/else: cmd binds `else` to the inner `if`, so a fresh clone — where
REM rynx\.gitmodules does not exist yet — would silently skip the init.)
set "PM_SUBMODULE_ARGS="
if exist "rynx\.gitmodules" if not exist "rynx\.git" set "PM_SUBMODULE_ARGS=-c submodule.rynx.update=none"
git %PM_SUBMODULE_ARGS% submodule update --init --recursive || exit /b 1
```

```sh
# sh equivalent
if [ -e rynx/.gitmodules ] && [ ! -e rynx/.git ]; then
  git -c submodule.rynx.update=none submodule update --init --recursive || exit 1
else
  git submodule update --init --recursive || exit 1
fi
```

(`submodule.<name>.update=none` makes `submodule update --init` skip that one path. The same
script keeps working for **single-repo** requests, where the slot is a plain clone and rynx is a
real registered submodule. `git submodule foreach` skips the materialized path automatically —
it only visits initialized submodules — so nested `git lfs pull` loops need no change.)

**The other half of the contract: a verify command MUST EXIT.** The train's only
signal that a verify is over is the process tree ending. A command that finishes
its work and then lingers is indistinguishable from one still working, and holds
the lane until `verify_timeout_sec` — on the game_one lane, 2.5 hours (§14.17 is
the incident).

The known offender is **MSBuild node reuse**. MSBuild defaults to
`nodeReuse:true`, which leaves worker nodes parked after the build so the next
build can reuse them; on 2026-08-04 a build that had written its exe, its 999 MB
pdb and its final linker tlogs sat with 12 threads parked at 0 CPU and never
exited. Node reuse also has near-zero upside here — the train verifies in a
**fresh isolated worktree every time**, so there are no warm nodes worth keeping
— while parked nodes can hold file handles in a worktree the next attempt wants
to reset.

Two ways to turn it off, both owned by the verify command's repo:

```bat
REM in the build invocation
msbuild /nodeReuse:false ...
```

```sh
# or, without touching the script at all: set it on the DAEMON's environment
# and every msbuild under verify inherits it (the integrator spawns verify with
# its own env). An explicit /nodeReuse:true on the command line still wins.
MSBUILDDISABLENODEREUSE=1
```

Generally: if your verify spawns background workers, daemons, or file watchers,
it must reap them before exiting. `verify_stall_sec` (§14.17) is a backstop for
the cases you miss — not a substitute for a command that ends.

**Overlay hygiene (automatic):** the overlay is **invisible to git** — content at a committed
`160000` gitlink path is skipped by `git status`, `git clean -fdx`, and `git reset --hard` — so
the integrator removes it explicitly rather than relying on the per-attempt clean: materialize
**purges the gitlink path before writing** (no stale files from a previous inner SHA can
survive), and every `resetForAttempt` purges a leftover overlay at each declared `gitlink_path`
(in **all** pools — default, lane, and resolver). The purge is triple-guarded: it only removes a
**populated, `.git`-less** directory at a path that really is a `160000` gitlink in HEAD — a
real initialized submodule checkout or a tracked directory is never touched. Hand-cleaning a
pool slot is therefore never needed (and never was effective — the next assembly re-materializes
by design).

**The train's own half of the contract: automatic submodule recursion is DISABLED
(2026-08-30).** The integrator writes two keys into the repo-local config of every
clone it owns — pool slots (default, lane, and resolver) and the per-repo binding
mirrors:

```
fetch.recurseSubmodules = no
submodule.recurse       = false
```

**Why.** The integrator manages the cross-repo gitlink by hand: assembly authors
the `160000` entry, materialize populates the path, and the operator contract
above already forbids the verify command from touching it. Git chasing that
pointer on its own initiative is pure liability, and it was actively killing
lanes. Measured against real repositories (git 2.53): `git fetch` exits 1 with
`Could not access submodule '<path>'` whenever **both** (a) the fetch advances
`main` across a commit that _changes_ the managed gitlink, and (b) the gitlink
path in the slot is **populated but is not an openable git repo**.

Condition (b) is exactly what the materialized overlay leaves behind in the
**outer** slot, permanently and by design — the outer pool declares no purge
paths, and `reset --hard` / `clean -fdx` are blind to content at a committed
gitlink path (see "Overlay hygiene" above). So an outer slot was poisoned from its
**first cross-repo assembly onward**, and any later gitlink bump on outer main
killed the next fetch in that slot — **including a bump the train itself had just
landed**. A lane that lands cross-repo groups was poisoning its own next fetch,
per slot, which at `parallelism > 1` reads as intermittent. The failure lands
inside assembly's `try` **before any classification runs**, so it surfaced as the
unclassified catch-all rather than as anything an operator could act on.

Note what is **not** in that list: whether the gitlink target is reachable. The
fetch fails byte-identically either way. "The fetch succeeded" is therefore **not**
evidence that the gitlink is sane — that question is §14.23's, and it is asked
separately.

`submodule.recurse=false` is the inner lane's half, on evidence rather than
symmetry: the inner slot's nested submodules _are_ real openable checkouts, so
on-demand recursion does not error there — but with a global
`submodule.recurse=true` in the operator's `~/.gitconfig` and a nested gitlink
advanced past what the clone holds, the per-attempt `reset --hard` fails exit 128
one step _past_ the fetch. Writing the policy **repo-locally** is what defeats a
machine-wide global in both directions.

**What it does not change.** Materialize's **explicit**
`git submodule update --init --recursive` in the inner worktree is unaffected —
`git submodule update` takes no `--recurse-submodules` option, so
`submodule.recurse` does not apply to it — and nested submodules are still
initialized and exported exactly as described above. **Existing slots need no
wipe:** the keys are written on the clone lifecycle's _reuse_ path, so a deployed
slot picks them up on the first pass after a daemon restart. A failure to write
them is warned, never thrown — a slot with an unwritable config is left working
rather than taking the daemon down at boot.

> **One thing for operators to check.** These keys are repo-local **in the slot**,
> and the verify command runs with its working directory set to that slot — so
> they apply to any git command your verify runs there too. Git's default is
> `fetch.recurseSubmodules=on-demand`; it is now `no`. **A verify that relied on
> automatic recursion — a bare `git fetch` that pulled nested submodules along —
> must now recurse explicitly** (`git fetch --recurse-submodules`, or an explicit
> `git submodule update --init --recursive`). A verify that already runs
> `git submodule update --init --recursive`, as the contract above prescribes, is
> unaffected. To check: grep your verify script for `git fetch` / `git pull` and
> confirm nothing downstream depends on nested submodule content that no explicit
> command populates.

### 14.9 Inner-only groups: the synthetic outer member (operator view)

An inner-only group's outer member is **synthetic**: a real `merge_requests` row whose
`branch`/`commit_sha`/`task_id`/`verify_cmd` are all null, flagged `synthetic: true`. The flag is
additive on every view — real members carry `synthetic: false` — so existing tooling is unchanged.

- **Dashboard / timeline.** The synthetic member renders a "synthetic gitlink bump" badge in place
  of a branch/SHA; `pm_get_merge_group` renders it as "(synthetic gitlink bump — outer candidate
  synthesized at integration)". At land the integrator fills its `landedSha` with the synthesized
  outer commit `Ro` — auditable like any member.
- **Assembly.** The synthetic member is the outer **by construction** — PM mints it ref-less and it
  is never ref-resolved; the real member's ref must resolve in the inner repo (lane roles are
  config-declared via `linked_repos`). The outer rebase is **skipped** — the outer candidate is
  live outer `main` + a gitlink commit → `Ri`. Everything from the gitlink commit on (materialize,
  the §14.8 overlay, verify, inner-first land, orphan recovery) is the unchanged §14.3 path.
  Consequence: **`outer_conflict` cannot occur for an inner-only group** — there is nothing to
  rebase.
- **No-op behavior.** When the inner change is already on main and the gitlink already points at
  `Ri`, the gitlink commit is **skipped at assembly** (the gitlink-update step's no-change
  idempotence is explicit and contractual — the train never mints an empty bump commit) and the
  land's fast-forward push is a natural up-to-date no-op. There is no separate short-circuit code
  path.
- **Verify.** The synthetic member has no `verify_cmd`, so it runs the project default
  `verify_command` in the **outer** worktree against the assembled state — identical to what a real
  bump member got. The §14.8 verify-command contract applies unchanged.
- **Topology prerequisite.** `synthesize_outer` is a 400 unless `linked_repos` declares exactly one
  inner + one outer. Only the DECLARED gitlink is synthesized — game_one's second gitlink
  `tools/rynx-treegen` still needs a real outer member via the multi-member form.
- **Forming-reject reasons an operator may see.** All reject the group from `forming` (no worktrees
  leased); the worker fixes and resubmits the one member: the real member binds OUTER (reason ends
  "outer-only changes don't need a group; submit a plain merge request" — a worker error with
  corrective guidance baked in); the ref resolves in both repos or neither (the §14.6 ambiguity
  row); a synthetic member that "unexpectedly carries a branch/commitSha; refusing to integrate" —
  that one indicates an upstream PM bug and is worth a report.

### 14.10 Legacy two-member gitlink-bump auto-convert (operator view)

A legacy two-member group (a **real** outer member minted as a gitlink-bump branch, §14.7
`members`/`member_request_ids`) no longer ping-pongs `outer_conflict` when outer main's gitlink
moved first (the grass-stability ×7 loop). At assembly, **before** the outer rebase, the
integrator inspects the real outer member: if its **net diff over `merge-base(outerRef, live
outer main)` is EXACTLY the one declared gitlink path**, that member is content-free ceremony —
step 8 overwrites the gitlink to `Ri` regardless of what the branch said — so the integrator
**skips the outer rebase** and synthesizes the outer candidate on live outer `main` (the
identical §14.9 synthetic arm: gitlink commit → `Ri` on top of `baseOuterSha`). ⇒ `outer_conflict`
is **structurally unreachable** for that member even when outer main's gitlink advanced under it.

- **Legibility.** The conversion is never silent: an unconditional log line
  `outer member superseded: pure gitlink bump — outer candidate synthesized against live main`
  plus a **best-effort** `outer_converted` audit row on the outer member's timeline (the audit
  call swallows errors — a surfacing failure never breaks the land). It is **not** a lifecycle
  change and does **not** flip the DB `synthetic` flag — the real member's row stays an honest
  record; the conversion is an integration-time interpretation, not a row mutation. `landedSha`
  fills with the synthesized outer commit `Ro` exactly as the legacy path would.
- **Scope limits (state plainly).** It fires **only** when the member's net diff is EXACTLY the
  one declared gitlink path. A **mixed** outer member (gitlink + real source, or + `.gitmodules`)
  is NOT converted and still legitimately produces `outer_conflict` when its real content
  genuinely conflicts — that is signal, not noise. Only the SINGLE gitlink at the declared
  `linked_repos` path is converted — a second gitlink (e.g. `tools/rynx-treegen`) is not. Verify
  failures and every other reject category are untouched. It is **always-on / fail-open**: there
  is no setting or flag, it is unconditional once the daemon bundle is deployed, and any detection
  error keeps the legacy `rebaseOnto` — today's behavior, never worse.
- **Relationship to §14.9.** Inner-only `synthesize_outer` remains **RECOMMENDED** — it never
  mints a bump branch in the first place. Auto-convert is a **safety net** that makes the legacy
  bump-branch pattern non-fatal on drift, not a replacement for the inner-only form.

### 14.11 Cross-repo gitlink normalization umbrella (operator view)

§14.10 auto-converts an outer member whose net diff is **exactly** the one declared gitlink path.
This section generalizes that special case to any outer member whose gitlink merely
fast-forwards-or-behind the inner that is landing, and makes every residual gitlink failure
**legible**. The root license is unchanged from §14.10: step 8 (`updateSubmoduleGitlink`)
authors the committed gitlink to the landing inner SHA `Ri` in **every** arm, so the outer
branch's own gitlink value is dead ceremony by construction — the umbrella just strips it in
more shapes and refuses to guess when it can't.

**The ancestry gate (the sole gate).** Let **G** = the inner commit an outer gitlink hunk
targets and **Ri** = the inner SHA that will land. At assembly, **before** the outer rebase, the
integrator classifies the outer member's net diff (over `merge-base(outerRef, live outer main)`)
into the managed **gitlink hunk** vs **source hunks**, and resolves G against the inner clone:

- **G is an ancestor of `Ri` (or `G === Ri`) → NORMALIZE.** The gitlink is stale-but-reachable
  and step 8 will overwrite it to `Ri` regardless — so the integrator strips the gitlink hunk,
  and never moves the submodule pointer backward, sideways, or to an unlanded commit.
- **G resolves but is NOT an ancestor of `Ri` → `gitlink_diverged` reject.** The outer pins inner
  state not contained in the landing inner (this is a deliberate autonomy trade-off — more
  conservative than a raw rebase, and always safe).
- **G is absent after an all-refs `git fetch origin` → `gitlink_unreachable` reject.** The commit
  was never pushed to the inner remote (the live `bb057666` case). The fetch is an ordinary
  all-refs fetch, **not** `git fetch origin <sha>` — servers commonly reject arbitrary-SHA wants,
  which would false-flag the happy path.

**The three behaviors:**

1. **Mixed two-member normalize.** A **real** outer member carrying source **alongside** a
   stale-but-reachable gitlink (the live `g1-p6-placement-v3` shape: outer source + a `rynx`
   gitlink whose target is an ancestor of the landing rynx) is no longer rejected. The managed
   gitlink hunk is **stripped** (purely from the diff split — no ancestry gate is needed for the
   strip decision itself: the inner member defines `Ri` and step 8 authors it), the **source-only**
   net patch is synthesized onto live outer `main` via `applyExcludingGitlink`, and step 8 authors
   the gitlink → `Ri`. `outer_conflict` on the gitlink entry is unreachable; a **source** conflict
   still rejects `outer_conflict` normally (this case is NOT byte-identical to the legacy per-commit
   rebase — a squashed `apply --3way` can differ in conflicting-file incidence — but it still
   rejects). The §14.10 pure-bump arm is unchanged.
2. **Lone-outer autonomy (`synthesizeInner: true`).** An outer feature branch with **no** real
   inner member lands with **inner treated as a no-op**: `Ri` = live inner `main`, inner main never
   advances, the inner verify is short-circuited, and the inner push is an up-to-date no-op. This is
   the mirror of §14.9's `synthesize_outer`: PM records the real outer member plus a **synthetic
   inner** member (mutually exclusive with `synthesize_outer`; role-agnostic mint). It is
   **ancestry-gated** exactly as above — an ancestor gitlink normalizes and lands; a not-ancestor
   or unreachable gitlink rejects legibly; Tier-3 never invents inner state.
3. **Legible gitlink rejects.** A single `rejectGroupLegibly` choke-point posts a structured
   `merge_rejection` task comment (with the matching `category`) on **every** group reject — this
   kills the silent 0-attempt drain that previously afflicted binding failures ("ref resolves in
   neither repo") and lone-outer/unreachable cases (the P6-v1 silent-stall failure mode). The new
   categories are `gitlink_unreachable` and `gitlink_diverged`; existing categories
   (`outer_conflict`, `inner_conflict`, …) are unchanged and additive on the wire.

**Always-on / fail-open.** Like §14.10 there is no setting or flag. Detection is **stateless** —
re-derived every attempt, so a drift-requeue re-classifies correctly with zero persisted state.
Any spawn/parse/merge-base/`isAncestor` error routes to the **legacy rebase** (today's behavior);
no detection error can *cause* a land, and a transient fetch/transport error never mints a terminal
reject. The DB `synthetic` flag is **never** flipped — normalization is an integration-time
interpretation surfaced via a **best-effort** `outer_gitlink_normalized` audit row on the outer
member's timeline (mirrors §14.10's `outer_converted`).

**The squash keeps its provenance (2026-09-26).** A normalized outer member lands as ONE squash
commit, which used to say only `assemble: normalize outer source (managed gitlink stripped)` — so
every source-carrying cross-repo landing read as housekeeping on main, and every code comment
citing a pre-land sha dangled (client proposal `01KZ5Y5M`). The squash commit now carries the
author's subject (the latest source-touching commit), the author's body (or each commit's message
oldest-first, when several commits are squashed), the `assemble:` line kept in the body, and trailers:
`Original-Author:` (each distinct author), `Source-Branch:`, `Merge-Request:`, and one
`Normalizes: <sha>` per pre-land commit. That means `git log --grep=<cited sha>` finds the landing.
A single-author member keeps that author as the git author, with the integrator as committer.
Reading provenance is fail-open: an unreadable log falls back to the old terse message and never
fails a landing. Commits landed earlier are not rewritten. This is integrator-only (no migration,
no PM-server change) and reaches a lane on a bundle redistribute + daemon restart.

**Verify contract (unchanged).** The outer verify command **MUST NOT**
`git submodule update --init` the gitlink path — see **§14.8**. Normalization is verify-equivalent
to the shipped legacy path (the outer verify builds outer-source-against-`Ri` in every arm today),
and the tree-keyed verify cache cannot manufacture a false pass.

**Scope limits.** Exactly ONE managed gitlink lane exists today (`linked_repos.gitlink_path`, a
single path); an **unmanaged** `160000` change rides in the source patch and lands/conflicts exactly
as a legacy rebase would (game_one's second gitlink `tools/rynx-treegen` is not managed). A true
two-managed-gitlink topology is out of scope.

**Deployment note.** There is **NO DB migration** (the new reject categories are plain text
columns). A **PM-server redeploy IS required** — the new `gitlink_unreachable` / `gitlink_diverged`
categories, the `outer_gitlink_normalized` audit action/route, and the `synthesizeInner` submission
schema all live in the server; without the redeploy the legibility comment POSTs 404 and
`synthesizeInner` groups 400.

---

### 14.12 Integrator liveness on the agent-facing views

When a worker submits a merge request and the queue does not move, the first
question is **why**. This section surfaces the answer directly on the reads an
agent already hits — the merge-lock view and the merge-request list/detail — so a
stalled train is self-diagnosing without opening the §15 dashboard.

**The `integrator` block.** The merge-lock read (`GET …/merge-locks/{resource}`,
`data.integrator`) and the merge-request list/detail reads (`GET …/merge-requests`
and `GET /merge-requests/{id}`, where `integrator` is an **envelope sibling** —
carried alongside `data`, never on an individual row) now carry a small liveness
block derived from the same `integrator_health` heartbeat the §15 dashboard reads:

- `status` — `alive` (a heartbeat landed within the staleness cutoff), `stale`
  (a heartbeat exists but is older than the cutoff), or `down` (never seen).
- `last_heartbeat_age_sec` — seconds since the last beat (`null` when never seen).
- `lane_status` — the integrator's self-reported lane state at the last beat
  (`idle` / `integrating` / …; `null` when never seen).
- `version` — the integrator version at the last beat.
- `stall` — non-null **only** when the lane looks genuinely stuck, in one of two
  shapes. Both require at least one `queued` request with **zero attempts of any
  status** on the lane; otherwise `null`. The predicate is deliberately
  conservative — a fresh heartbeat, an empty queue, or a request that already has
  an attempt row (e.g. a re-queued one) all read `stall: null`, so a slow verify
  never produces a false alarm.
  - `"integrator_down"` — the integrator is not `alive`. The daemon is gone.
  - `"pool_stranded"` — the integrator **is** alive and beating, the lane reads
    `idle` with **nothing in flight**, yet **every verify worktree is leased**.
    That combination is impossible on a working daemon: it means a slot leaked
    and the lane can admit no work at all. See §14.15.

**Staleness cutoff: 90s.** A heartbeat older than 90s reads `stale`; the daemon
beats well inside that window, so `stale`/`down` on a live-looking queue is a real
signal, not clock jitter.

**Reading it to triage a stalled train.** When you see a `queued` request that
isn't moving, the block distinguishes the three causes an agent otherwise can't
tell apart:

- **`stall: "integrator_down"`** (status `stale`/`down`) → the daemon is not
  running (or crashed / lost its host). **Tell the operator to restart the
  integrator daemon** — the queue will drain once it beats again. Nothing is lost;
  the request stays `queued`.
- **`stall: "pool_stranded"`** (status `alive`) → the daemon is running and
  healthy by every other measure, but it holds every verify worktree with nothing
  in flight and can admit nothing. **Restart the daemon** (§14.15). This is the
  one stall a heartbeat alone cannot tell you about — which is why it has its own
  name.
- **`status: "alive"`, `lane_status: "integrating"`, `stall: null`** → the daemon
  is up and actively verifying. This is a **slow verify** (a long `cargo test`,
  a big cross-repo materialize). **Wait** — do not re-submit.
- **A gitlink / cross-repo `outer_conflict`-shaped stall** is a different failure
  class entirely (a rejected member, not a dead daemon); it is handled by the
  normalization umbrella — **fix the branch** per **§14.11**, not restart.

**`pm_get_integrator_health`.** The MCP server exposes the full health view as a
dedicated tool (`pm_get_integrator_health`, project + optional `resource`), and
renders the same stall hint inline in `pm_get_merge_lock`,
`pm_list_merge_requests`, and `pm_get_merge_request`. An agent (or the responder)
can call it directly to decide restart-vs-wait without scraping a read envelope.

**Enriched abandon reason.** When a batch member is abandoned because a peer in
its speculative batch failed, the recorded `abandon_reason` now names the peer and
cause (rather than a bare "batch failed"), so the timeline reads why a request that
never itself failed was returned to the queue.

### 14.13 Verify-failure legibility (why a reject is not an integrator fault)

A rejected merge request must say **why** in terms an agent can act on. The
failure mode this closes: a verify that runs a bespoke or unrecognized toolchain
step (a codegen pass, a project `verify` script) fails, and the reject surfaces
only `verify failed with exit code 1`. Because the same step passes on the
worker's own machine (stale cached artifacts mask a from-scratch break), the
worker reads the generic "exit 1" as the **integrator** malfunctioning and
re-submits the same content — repeatedly. It is not a train bug; the tree really
does fail a clean verify. (The live bite: a cross-shader UBO layout drift aborted
`rynx-codegen` only on the daemon's from-scratch regen; three cross-repo groups
were rejected before the real cause was found.)

Two changes make the real error travel with the reject:

- **Reason carries the error line.** When a verify failure matches no known
  toolchain signature (the `other` category), the categorizer now scans the FULL
  verify output from the tail for the last error/abort/failure line and appends
  it: `verify failed with exit code 1: rynx-codegen: layout drift on
  'DynamicVegetationShadowFrame' … aborting`. This flows unchanged into the
  request `rejectReason`, the failing attempt's `failureReason`, and the
  `merge_rejection` task comment — everywhere the reason already appears.
- **The stored `logExcerpt` is a TAIL slice.** A verify's diagnostic prints at
  the END of a multi-minute build; the excerpt was a head slice that truncated it
  away. It now keeps the last ~4 KB (flagging the elided head), so the excerpt
  contains the actual failure.

`pm_get_merge_request` renders both: the rejection envelope shows the log-excerpt
tail, and each failing attempt shows its own `log (tail):` — which for a
**cross-repo group reject is the only carrier**, since the group-level reject sets
no request-level excerpt or `logUrl`. Net: an agent sees the real reason on the
read it already makes, instead of guessing at "exit 1".

#### 14.13.1 Chatter must never outrank the diagnostic

The tail scan above closed the "bare exit 1" case but opened a sharper one: it
answers with **whatever the log wrote last**, which is not the same thing as what
went wrong. The live bite ran for weeks — every game_one reject read
`verify failed with exit code 1: failed to close audio stream: Invalid stream
pointer`, and was consistently misdiagnosed as integrator flakiness or a crash
during shutdown. The verify was in fact failing on real Catch2 test failures. The
audio line came from a headless PortAudio teardown that printed once per test
case: **752 identical lines, ~34 KB, on stderr, on green runs too.**

Four properties now hold, all toolchain-independent — the point is to close the
class (any chatty runtime warning, on either stream), not this one instance:

- **Catch2 is a recognized signature.** It is the runner every rynx/game_one test
  binary uses, and it matched none of the existing arms. Detection keys on the
  **summary line** (`test cases: 378 | 375 passed | 3 failed`), never on a
  `FAILED:` assertion block: a `[!shouldfail]` case prints an identical block on a
  fully green run — game_one's verify carries three — and Catch2 scores those as
  passes and says so (`3 failed as expected`). Keying on the block would report a
  green suite as red. Extraction is scoped to the last binary in the log that
  actually failed, so an earlier green suite's shouldfail blocks are never named
  as the cause.
- **Repeated lines are skipped by the tail scan.** A line the log repeats
  verbatim ≥3× is boilerplate: it is printed on green runs by construction, so it
  cannot distinguish this failure from a success. It is used only as a last
  resort, when the log holds nothing else err-ish.
- **The excerpt is budgeted across streams, not taken from their concatenation.**
  Tailing `stdout + stderr` puts one whole stream past the cap whenever the other
  is large — 34 KB of stderr left **zero** stdout in a 4 KB tail, so the stored
  excerpt could not show which tests failed. `failureExcerpt(stdout, stderr, cap)`
  gives each stream a share (stdout the larger, since diagnostics land there far
  more often). Note the asymmetry this fixes: a chatty stream is usually stderr,
  while the diagnostic is usually on stdout.
- **Every excerpt call site now uses it.** `verify-pipeline.ts` had
  `(stderr || stdout)`, which discards stdout *outright* whenever stderr has any
  content at all; `loop.ts` still took a HEAD slice — the very bug §14.13 was
  written to fix, which had only been converted in `batch.ts` and
  `group-integration.ts`. A fix applied at some call sites is a fix that has not
  been applied.

The general rule, worth stating because it generalizes past logs: **an instrument
that answers "what went wrong" must not be satisfiable by output that is present
when nothing went wrong.**

### 14.14 Clock legibility (why elapsed time is never derived by hand)

Every timestamp PM stores and returns is **UTC** (`…Z`). Agents repeatedly turned
that into a phantom stall by measuring one against their shell's **local** clock.
The live bite: on a UTC+3 host an agent read `08:26` off `date`, measured it
against a `05:00:19Z` landing, and concluded the train had been wedged for three
hours. The group was **~26 minutes** into a normal two-repo verify. The agent then
read `Pool: 0/1 leased` as corroboration and recommended rejecting and
resubmitting a perfectly healthy in-flight group. The three hours were the
timezone offset.

Nothing about the train was wrong, so the fix is entirely in how the reads
present time. The merge-train MCP reads (`pm_get_merge_request`,
`pm_list_merge_requests`, `pm_get_merge_group`, `pm_get_merge_lock`,
`pm_get_integrator_health`, the merge-incident reads) now:

- **Carry a clock anchor line** — `⏱ now: 2026-08-01T05:26:41Z · local
  2026-08-01 08:26:41 (UTC+03:00)`. UTC-now and the reader's own local-now are
  stated side by side, so the offset is named up front instead of being
  discovered as a delay. On a non-UTC host a second line spells out the trap
  ("do NOT subtract a Z timestamp from local `date` output"); on a UTC host,
  where the trap does not exist, it is omitted.
- **Render every instant with a pre-computed age** — `2026-08-01T05:00:19.000Z
  (26m ago)`. The UTC instant is never dropped; the age rides alongside it, so
  the useful number is already on the page.
- **State the in-flight / waiting duration outright** — `In flight: 26m (since
  pickup) — verify is running` on a request, `In flight: 26m (since first member
  pickup) — verify runs across ALL members before any lands` on a group (a group
  has no pickup time of its own; the earliest member pickup is when its clock
  started), `Waiting: 12m in the queue` on a queued request, and `running for
  26m` on an attempt that has no `verifyDurationMs` yet.

Ages are computed from instants, so they are **offset-proof by construction** — a
`Z` timestamp parses to an absolute epoch whatever the host's zone. They are
computed MCP-side (on the agent's own machine), which is why this is a
**bundle-only change**: no PM-server redeploy, no migration, no daemon restart.

**`Pool: N/M leased` was the second half of the misread**, so it is now labelled
`Verify worktree pool: N/M leased (single-repo lane only)`. That counter is minted
from the **single-repo batch `WorktreePool`** (`integrator-ref/heartbeat.ts`); a
cross-repo group leases from the separate **per-repo** pools, which it does not
track. `0 leased` while a group verifies is therefore **expected**, not evidence
of an idle integrator — and `pm_get_integrator_health` now says so inline whenever
`in_flight_groups > 0` and `pool_leased == 0`.

**The rule for agents: elapsed wall-clock time is not evidence of a stall.** A
cross-repo group verifying two repos routinely runs for tens of minutes. The
evidence is **heartbeat freshness** (§14.12) — so `pm_get_integrator_health` now
states the positive verdict too, not just the DOWN hint: on ALIVE + `integrating`
it renders `✓ Heartbeat is live and the lane is INTEGRATING — verify is running.
Wait; do not cancel or resubmit on elapsed time alone.` Reach for
`pm_cancel_merge_request` on the basis of a **dead heartbeat** or a **structured
reject**, never a big number.

### 14.15 The stranded verify slot (an ALIVE daemon that admits nothing)

On 2026-08-02 the rynx lane stopped consuming its queue for **nine and a half
hours** while every signal read healthy: heartbeat 4s old, lane `idle`, train
`running`, zero in flight. Twelve requests sat `queued` with **zero attempts**.
The daemon was not hung — it was starting and completing an **empty batch every
~15 seconds**, taking and releasing the lane lock each time.

**What happened.** A worker called `pm_cancel_merge_request` on a request the
train had already picked up, 44 seconds into a 39-minute verify. The verify
passed; `landMergeRequest` then 409'd on the now-`abandoned` request; the throw
unwound out of the drain loop **past the worktree release**. A pool slot is freed
only by an explicit release and nothing reclaims it, so with `parallelism: 1` the
lane had no slot left — forever. Cross-repo groups kept working throughout (they
lease from the separate per-repo pools), which is why the train looked half-alive.

**The tell, on any health read:** `pool_leased == pool_size` **while** every
in-flight counter is `0`. That combination cannot occur on a working daemon — a
batch that holds slots reports in-flight work. `pm_get_integrator_health` now
calls it out inline, and the agent-facing liveness block reports
`stall: "pool_stranded"` (§14.12).

**Recovery: restart the daemon.** The leak is in-memory; the queue drains on the
next poll. Nothing is lost — the queued requests were never touched.

**Prevented since**, in `integrator-ref`:

- The batch **releases every member's slot in its `finally`**, then calls
  `pool.reclaimAll()` as a backstop for a slot no member owns yet, logging loudly
  if it actually reclaims one. Any future leak is contained to one batch.
- The admit loop's `acquire()` is wrapped in a `try/finally` that owns the slot
  until `admitAndRebase` takes it — the window where the FIFO re-list can throw.
- Terminal PM writes (`completeAttempt` / `reject` / `land` / `resetToQueued`)
  **tolerate a 409**: it means the row went terminal underneath the train, which
  is an outcome, not an error. A cancel mid-verify now drains cleanly. When the
  land is refused **after** a successful push, the daemon logs that main
  advanced anyway — main is authoritative, PM keeps the cancellation.
- A batch **declines to start** when no slot is free, so a leak can never
  reproduce the 4-cycles-per-minute lock churn.

**Operator note:** cancelling a request that is already `integrating` is
legitimate break-glass and now safe, but it still wastes the running verify.
Prefer cancelling while `queued`.

**The daemon now keeps its own log.** Diagnosing this took DB forensics for one
reason: the daemon logged to stdout, the supervisor inherited that into the
console that launched it, and the console's scrollback was all there was. The
daemon therefore writes `daemon.log` (JSONL) **beside the bundle** as well as to
stdout — so the evidence survives however it was launched, and a wedge is now a
`tail` away instead of a query against `activity_log`.

| Variable                 | Default                        | Meaning                                                                          |
| ------------------------ | ------------------------------ | -------------------------------------------------------------------------------- |
| `PM_INTEGRATOR_LOG_FILE` | `daemon.log` beside the bundle | Absolute path for the daemon log. Set to the empty string to disable the file sink (stdout only). |

Rotation is one generation at 20 MB (`daemon.log` → `daemon.log.1`). An
unwritable path is not fatal — the daemon falls back to stdout and runs.

### 14.16 Phase timing — where the merge's wall clock went

§14.14 taught agents to stop inventing stalls out of a big number. It did not make
the number **explicable**. A request would enter the train and nobody — operator or
agent — learned anything until a result popped out 39 minutes later, and a
39-minute verify was indistinguishable from a wedge because the only two facts on
the page were "picked up at T" and "landed at T+39m". Every diagnosis in §14.12,
§14.14 and §14.15 was made by reasoning around that gap. This section is the gap
closed: the train now records **where the minutes went**, as they go.

The record is one append-only table, `merge_phase_timings` (migration **0038**),
one row per **completed** phase.

#### The taxonomy — observed vs derived, and why that split is a type

The seven phases are **partitioned into two disjoint halves**, and the partition
is the anti-double-count invariant:

| Phase          | Kind         | What it covers                                                                            |
| -------------- | ------------ | ----------------------------------------------------------------------------------------- |
| `forming`      | **derived**  | Group created → the train picked up its first member. A group has no pickup of its own.   |
| `queue_wait`   | **derived**  | Submitted (or re-queued) → picked up by the integrator.                                    |
| `assemble`     | **observed** | Preparing the candidate: worktree reset, repo binding, speculative base, outer patch.      |
| `materialize`  | **observed** | Making the candidate real on disk: LFS objects and submodule/gitlink checkout (§14.8).     |
| `rebase`       | **observed** | Replaying the request's commits onto live main.                                            |
| `verify`       | **observed** | Running the project's verify command against the candidate tree.                           |
| `land`         | **observed** | Fetching main and fast-forwarding it — **twice** for a cross-repo group.                   |

**Derived** phases are computed by PM on read, from timestamps it already owns
(`merge_requests.enqueued_at` / `picked_up_at`, `merge_request_groups.created_at`).
They are never stored and never ingested. **Observed** phases can only be seen
from inside the worktree, so the daemon is their only possible source.

That split is enforced as a **type**, not as a convention someone has to
remember. The ingest body's phase enum is `MERGE_PHASES_OBSERVED`, so an
over-eager daemon that also emits `queue_wait` gets a **400** at the wire instead
of silently double-charging the wait to the lane; and the emitter's own span type
is `MergeObservedPhase`, so writing that daemon is a compile error in the first
place. The two halves are disjoint by construction, which is why the aggregation
can simply **concatenate** its two sample sources without a reconciliation pass.

`MERGE_PHASES` is the two halves in **pipeline order** — forming → queue_wait →
assemble → materialize → rebase → verify → land. That order is the render
contract shared by the share bar, the value table, the trace and the Discord
line. It is never sorted alphabetically.

#### Completed phases only — and what that costs

A row carries `started_at` + `duration_ms` (NOT NULL). There is **no `ended_at`
and no open-row state**: a phase becomes a row at the instant it ends, or never.
That is deliberate, and it is the direct lesson of §14.15 — a daemon that dies
mid-verify strands nothing to reconcile, because it never wrote a half-open row
for a sweep to guess about. There is no "reset stuck phase" break-glass for the
same reason there is no stuck phase.

**The cost, stated plainly: the phase a member is running RIGHT NOW has no name.**
The In Flight table's *Phase progress* column shows the phases that have
completed as chips, and then a dashed `+ 4m unrecorded` chip for the time since
the last recorded boundary. It does **not** say "currently verifying", and the
shortcut that looks obvious — inferring `verify` from `attempt.status ===
"running"` — is wrong: an attempt is equally "running" through assemble,
materialize, rebase and land, so that inference would mislabel most of the very
wall clock it claims to explain. `+ 4m unrecorded` is the honest form of the same
sentence.

#### Telemetry is never load-bearing

No phase write may fail, delay or abort a merge. This is structural, not
disciplinary:

- The daemon's instrumentation handle (`PhaseSpans`, handed to the batch, group
  assembly and land paths) **has no flush** — an instrumented module physically
  cannot ship a POST. Only the pass owner flushes.
- `flush()` returns `void`, so **`await recorder.flush()` does not type-check**.
  The lane lock cannot wait on PM.
- Timing a call adds **no suspension point between a pool acquire and its
  release, or inside a lock hold** — the two places the 2026-08-02 wedge lived.
  A source seal test pins that.
- The buffer batches at **100** rows per POST and **drops** rows past **4**
  outstanding POSTs. A PM that stops answering — exactly when an operator most
  wants a running lane — costs bounded memory, bounded sockets, and some
  telemetry. Never a merge.
- The ingest is **strict about identity, lenient about values**: a wrong phase
  name is a 400 (it would corrupt the aggregate), but a fat label, a skewed
  duration or a dangling id is **normalized** — clamped, truncated to 120 chars,
  detail dropped above 4 KB, cross-project or dangling ids probed and nulled.
  The only throw on the write path is an unknown project.
- **No merge-path service imports the phase store.** A test seals that edge; the
  one importer outside `src/services` is the Discord line formatter, which is
  read-only and fully guarded.

`POST /api/v1/projects/{projectId}/merge-phases` answers **202** with
`{ recorded, adjusted }`. **`adjusted` is the emitter's self-check: a healthy
integrator reports `adjusted: 0` forever.** A non-zero value does not mean PM is
unhappy — it means *the daemon sent something it should not have*, and the
telemetry it sent has already been silently corrected. Treat a persistent
non-zero `adjusted` as an integrator bug report.

#### How it degrades on game_one's single `pm-verify.bat`

game_one runs **one opaque verify step** (`pm-verify.bat`, ~12 minutes). PM
cannot see inside one shell command, and no amount of code here can change that.
So on that lane:

- there is **exactly one `verify` bar**, with real p50/p95/max — the phase-level
  numbers are fully honest;
- there is **no breakdown inside it**. The row has no expander (an empty
  disclosure would promise a split that does not exist) and the panel states the
  reason outright: *"Verify ran as one unlabelled step in this window, so there is
  no breakdown inside it."*
- the Discord stopwatch line prints `verify 12m` with no parenthetical.

**The unlock is config, not code, and it lives in the game_one repo**: splitting
`pm-verify.bat` into `generate` / `build` / `test` entries in
`settings.integrator.verify_steps` (§16.1). The moment those steps exist the
daemon labels each verify row with its step id and the breakdown appears
everywhere — panel drill-down, trace rows, and `verify 26m (build 18m / test 7m)`
on Discord — with no PM change at all. Until then the single bar is the correct
answer, not a degraded one.

Label grammar, for anyone reading rows directly: a **single-repo** verify row's
label is the bare step id (`build`); a **cross-repo** one is role-prefixed
(`inner:build` / `outer:build`). A phase whose label is `null` means the phase
*is* the unit of measurement.

**A phase that ran no operation emits no row.** The pure-gitlink-bump
auto-convert arm (§14.10) skips the outer rebase, so there is no `rebase/outer`
row; a lone-outer group's synthetic inner verify (§14.11) never runs, so it emits
no `verify/inner` row (a 0 ms sample is not a cheap verify — it is a fabricated
one that would drag the phase's p50 toward zero on every lone-outer group); and
the worktree pool's `acquire()` is a synchronous non-blocking call, so
"correlated lease" would be a 0 ms row in every trace. Absence here means
*nothing happened*, which is the truth. A pass that returns `backpressure`
without leasing therefore emits **nothing at all** — a known, accepted gap; the
pool's own exhaustion signal (§14.15) is where that shows up.

#### Reading "Where the time goes" (train dashboard)

The panel carries two share bars as small multiples — **last 24 h** and **last 20
trips** (`phase_timing.recent_limit`) — over one value table with p50 / p95 / max
on a **shared** axis, so
verify's p50 visibly dwarfs land's instead of every phase self-normalizing to
full width. A cross-repo group counts as **one trip**, not two.

Two rules govern how to read it, and both are printed on the card:

1. **Absent ≠ zero, and that is a type property.** A phase with no samples is
   **omitted** — it is not a zero row and not a zero-width segment. The phases
   that were not observed are then listed by name underneath ("Not observed in
   the last 24 h: Materialize, Land — left out rather than shown as zero"). The
   aggregate's numerics are non-nullable precisely so "never measured" and "took
   0 ms" cannot be the same value. **A lane showing only Forming and Queue wait
   is telling you the daemon is not emitting yet** (see the deploy checklist
   below), not that the train did nothing.
2. **The denominator is SUMMED MEASURED PHASE TIME, not elapsed wall clock.**
   The column is labelled *"Share of measured phase time"* and never "% of
   elapsed". Shares can exceed a trip's own elapsed time, for **two** reasons:
   - **structural, always** — a group's `forming` covers the same minutes as each
     member's `queue_wait`;
   - **real concurrency** — a cross-repo inner and outer verify genuinely run at
     the same time, as do members at `parallelism > 1`.

   *"What fraction of a trip is explained by these phases"* is a **different
   number, and nobody has computed it.** Do not read the share column as if it
   were that number.

#### The lane event trace ("Recent events")

`GET /api/v1/projects/{projectId}/train/trace` — any authenticated user — is the
"what happened lately and what took how long" feed under the In Flight table.
It is **operational, not forensic**, and must never be confused with the
admin-only audit page (§15.3): the audit log is complete, filterable and
paginated; this is one lane, 24 h, live, and deliberately lossy. *A surface that
drops rows on purpose cannot be the surface of record.*

Two arms feed it — the phase rows and the audit log — plus direct entity-table
reads for pickups, group starts, group outcomes and incidents. **`activity_log`
is deliberately not a source**: a partially-landed group's discriminator rides on
an event payload that never reaches an activity row, so that arm would report the
orphaned-inner case (§14.5) — the one an operator most needs this feed for — as a
plain "group rejected". The entity tables carry the full retroactive history
instead, so the feed is populated on day one rather than from the deploy forward.

Operational properties worth knowing before you rely on it:

- A phase entry is placed by its **END** (`started_at + duration_ms`) but belongs
  to the window by its **START** — matching the aggregation's rule. A phase that
  started just before the window can therefore be missing even though it ended
  inside it.
- Every duration is rendered through a **closed union** of bases — `phase`,
  `queue_wait`, `forming`, `since_pickup`, `none` — so a renderer can never print
  "took" over a since-pickup number, and `none` prints **nothing** rather than
  "0s".
- `picked_up` is **current-pickup-only**: a re-queue NULLs `picked_up_at`, so a
  re-picked-up request has overwritten its own predecessor. Prior pickups are not
  recoverable here.
- A grouped member's pickup is announced **once, by its group**.
- Each arm is capped at **500** rows; `truncated` is true when either the cap or
  the caller's `limit` bit.
- **A broken feed and a quiet lane never look alike.** A load failure renders red
  with an explicit *"this feed is unavailable — it is NOT a report that the lane
  is quiet"*; a genuinely quiet lane renders the muted empty state. And a lane
  with lifecycle events but no phase rows — the state every deployment is in
  until the bundle ships — renders normally with a footer explaining the missing
  durations.

#### The Discord stopwatch line

Land and reject narrations (§15.4a) gain a **second line on the same message**
(one POST, one `\n` — never a second POST, which would interleave with another
lane's narration and double the webhook rate budget):

```
✅ **Group landed** on `main` — "Fix grass placement drift" · inner `abc1234d` + outer `def5678a` · 26m since pickup
   ⏱ forming 4m · assemble 3m · verify 26m (build 20m + test 8m, concurrent) · land 8s
```

Three rules make that line trustworthy:

- **A phase figure is the UNION of its intervals**, not the sum and not the max.
  Summing prints `verify 52m` directly underneath a header that just said `26m
  since pickup` — the exact incoherence this campaign exists to remove. Max
  under-reports staggered overlap (0→20m plus 15→30m is 30 minutes of wall clock;
  max says 20). The union degrades to exactly the sum when the work was
  sequential, so nothing is lost on a single-repo lane, and it is the only figure
  that composes with the "since pickup" header.
- **The separator encodes the timeline.** `a + b, concurrent` means the parts
  overlapped and do **not** add up to the phase figure; `a / b` means they ran
  back-to-back and **do** partition it. If the labelled parts do not cover the
  phase, the breakdown is dropped entirely rather than rendered with a silent
  residual.
- **The line is scoped to the CURRENT trip.** Rows from an attempt before a
  re-queue are dropped, so `queue 12m (48m since submit)` states the total
  honestly in the parenthetical while charging this trip only 12 minutes.

Two silences are intentional: a **grouped member gets no stopwatch line of its
own** (the group's line covers the same minutes), and a trip with **only derived
phases** — a lane whose daemon does not emit yet — gets no line at all rather than
one that says merely "it queued". The line respects the existing
`settings.webhooks.train_events_enabled` gate, and its formatter is total: a
failure inside it costs the stopwatch line, never the land narration.

#### REST surface

| Route                                                | Auth                | Notes                                                          |
| ---------------------------------------------------- | ------------------- | -------------------------------------------------------------- |
| `POST /api/v1/projects/{id}/merge-phases`            | **ai_agent only**   | ≤100 completed phases; **202** `{recorded, adjusted}`          |
| `GET  /api/v1/projects/{id}/merge-phases`            | any authenticated   | Raw lane rows, filterable + paginated                          |
| `GET  /api/v1/merge-requests/{id}/phases`            | any authenticated   | Derived `queue_wait` head, then stored rows, oldest-first      |
| `GET  /api/v1/merge-groups/{id}/phases`              | any authenticated   | Derived `forming` head, then stored rows                       |
| `GET  /api/v1/projects/{id}/train/trace`             | any authenticated   | The lane feed; `?resource=&since=&limit=` (limit 50, clamped to 200, never 400'd) |
| `GET  /api/v1/projects/{id}/train/metrics`           | any authenticated   | Gains the `phase_timing` sub-block (`window` + `recent`)       |

`recordedBy` is taken from the session and is not expressible on the wire, so the
recorder identity cannot be spoofed. No new environment variables and no new
settings keys were added by this work — the whole feature is always-on and inert
until rows exist.

#### Deploy checklist (order matters)

1. **Redeploy the PM server.** Migration 0038 creates `merge_phase_timings`; it
   runs on boot. Until this happens the ingest route does not exist and the
   daemon logs a warning per failed POST — and keeps merging, because the POST is
   fire-and-forget.
2. **Redistribute the integrator bundle and restart the daemon.** *Nothing in
   this section has observed data until this step.* Until then the panel shows
   only `Queue wait` (and `Forming` on a cross-repo lane), the other five phases
   listed as not observed, and the trace shows lifecycle rows under the "durations
   appear once the integrator reports phase boundaries" footer. That state is
   correct and expected — it is not a bug report.
3. **Confirm on the dashboard** after one merge: `Where the time goes` shows an
   `assemble` / `rebase` / `verify` / `land` breakdown, and In Flight shows phase
   chips.
4. **Watch `adjusted`** on the daemon's ingest responses for the first day. It
   must be `0`.
5. **Optional, game_one-owned:** split `pm-verify.bat` into `verify_steps`
   (§16.1) to unlock the intra-verify breakdown. Nothing on the PM side needs to
   change.

### 14.17 Ending a verify that can no longer produce a useful result

Until 2026-08-04 exactly three things ended a verify: it passed, it failed, or it
hit `verify_timeout_sec`. On the game_one lane that ceiling is **9000s (2.5
hours)**, and with `parallelism: 1` that is 2.5 hours of a dead lane.

**The incident.** Two independent faults, either of which alone would have cost
an hour:

| local | what |
| --- | --- |
| 11:29:17 | daemon picks up `fix/dark-instruments-checkification`; verify starts at 11:29:26 |
| **11:30:08** | the worker **cancels** the request — 7 minutes before the build even finishes |
| 11:31:43 | msbuild starts |
| **11:37:33** | **the build SUCCEEDS** — exe, a 999 MB pdb, map, final linker tlogs all written |
| 11:37:33 → 12:30+ | MSBuild **never exits**. 12 threads parked, **0 CPU, 0 IO, no children**, nothing written anywhere |

Nobody wanted the result after 11:30:08, and nothing would have ended the parked
process before 12:00 the next morning but the ceiling.

Note what was NOT wrong: the kill machinery. `killTree` (Windows `taskkill /T
/F`, POSIX negative-pid group kill) has always reaped the whole process tree,
and now proves it by test — `git-ops.test.ts` spawns a shell → node → node and
asserts the **grandchild** is gone after both the abort and the timeout path.
MSBuild survived because **no kill ever fired**, not because a kill failed.

**Two triggers into that existing seam:**

#### `verify_cancel_poll_sec` (default `30`, `0` disables) — on by default

Each in-flight member re-reads its **own** merge-request status on this cadence.
Anything other than `integrating` — `abandoned`, `rejected`, `landed`, or back to
`queued` after a re-queue — ends the verify within about one interval.

It **fails open**, and that is the design's spine: a network error, a 5xx, a 401,
a 404, or a malformed body all leave the verify **running**. Only a successful
read reporting a terminal status may kill. A PM blip must never kill a healthy
build, so absence of evidence is never evidence.

A cancel is **not** a rejection. The daemon closes its open attempt, invalidates
the dependent suffix and frees the worktree slot, but it does **not** write a
`merge_rejection` (that would blame the code for a human's decision) and does
**not** reset the request to `queued` (that would resurrect work somebody
deliberately cancelled). In the Discord feed and the request timeline it reads as
a cancellation, not a failure.

SSE is deliberately **not** used for this. The subscriber parses only event
names, never the `data:` payload, so per-member abort would mean teaching it to
parse and route request ids — a new failure surface whose entire benefit is
shaving <1 poll interval off a ~52-minute saving. **Poll is the correctness
floor** (§14.12's contract), and here it does all the work.

#### `verify_stall_sec` (default `0` = **OFF**) — opt in per lane

Kills a verify that has produced **no output at all** for this long, well below
the timeout ceiling. `runVerify` stamps a liveness mark at spawn and on every
stdout/stderr chunk; one mark is shared by all steps of a member's pipeline, so a
member counts as alive while **any** of its concurrent steps is talking.

**It ships OFF, and you should think before turning it on.** Output silence is
*weak* evidence — linking a 999 MB pdb writes nothing for minutes — and killing
healthy builds would be worse than the disease. The roadmap proposed a 1200s
default; that number was calibrated against game_one's 9000s timeout, but the
schema default `verify_timeout_sec` is 600, which would make a 1200s floor both
unreachable and invalid. So it is per-lane and explicit:

- **Set it to a small fraction of your ceiling**, generous against your quietest
  legitimate phase. For a lane whose verify runs 6–15 minutes with a 9000s
  ceiling, ~1200s (20 min) is the intended shape.
- **`verify_stall_sec` must be less than `verify_timeout_sec`** — the API 400s
  otherwise, because a floor above the ceiling can never fire. `0` disables.
- A stall reject carries its own category, **`verify_stall`** (never
  `verify_timeout` — they are different failures with different responses), and a
  reason naming how long it was silent, the threshold it crossed, and that the
  fix may simply be to raise the threshold.
- A stalled verify is **not retried**. A killed child looks transient to the
  retry classifier, so without this a single 20-minute stall would have become
  four.

Both knobs are REST-only (`PATCH /api/v1/projects/{id}` → `settings.integrator`),
like `verify_steps` / `cache_*` / `resolver`. The admin Integrator page preserves
them opaquely on save, so editing settings in the UI will not clobber them.

**Neither knob needs a migration.** A PM-server redeploy picks up the schema; the
daemon needs a rebundle + restart before either trigger exists.

**Both arms cover cross-repo groups as of 2026-08-15.** They did not at first:
`group-integration.ts` passed `signal: undefined` to both repos' pipelines, so a
cancelled or hung *grouped* verify still burned to the ceiling — and on a
cross-repo lane that is most of the traffic. The group lane now runs the same
watcher with one difference in policy: **a group is an atom**, so one controller
covers both repos and a kill always takes both. One setting drives both lanes;
you do not configure this per merge shape.

Two consequences worth knowing:

- A **cancelled group** is rejected as `other` with a reason that says
  cancelled. The group has to leave `integrating` or the lane wedges, and the
  sibling member is owed the news that the group it belonged to can no longer
  land — but it is not a verdict on anyone's code.
- The watcher runs only **during verify**, never during assembly. Members are
  still `queued` while a group assembles, and a `queued` member counts as
  terminal *after* pickup — so a watcher started any earlier would kill every
  group. If you ever move it, the test named "never kills during assembly" is
  the one that will tell you.

### 14.18 Which failures a resolver is allowed to see

The Phase 7.6 resolver has always had exactly one trigger: a textual rebase
conflict in the **single-repo** path. `group-integration.ts` never called it at
all — so on a cross-repo lane the auto-resolve workflow could not fire no matter
how mechanical the failure. That is the usual explanation for "the resolver
never seems to do anything"; the other is that
`settings.integrator.resolver.enabled` **defaults to false**, so check that
first.

`resolution-eligibility.ts` now holds the decision for every group-assembly
outcome, as policy separate from plumbing. Eligibility is a decision, never a
default — a new assembly reason is a compile error until someone decides:

| reason | resolver? | why |
| --- | --- | --- |
| `inner_conflict` | **yes** | a textual conflict in the inner repo — the resolver's home ground |
| `outer_conflict` | **yes** | same, in the outer repo. Only reachable when the outer member carries REAL content: a synthetic outer has no ref to rebase, and a pure gitlink bump is auto-converted (§14.10) |
| `gitlink_diverged` | **yes** | a stale bump branch; an agent with both repos can rebase it onto the landing inner |
| `gitlink_unreachable` | **no** | the inner commit was never pushed. Its objects are in no clone the daemon can reach, so no agent can materialize them — **push the inner branch and resubmit** |
| `gitlink_mismatch` | **no** | the post-assembly assertion failed: the committed gitlink did not equal the landing inner, or the gitlink path was left unpopulated. A resolver would rewrite that tree and destroy the record |
| `main_gitlink_dangling` | **no** | outer main's committed gitlink is not reachable from inner main — the lane's shared state, not this change. Every cure moves one of the two mains, so a human chooses (§14.23) |
| `assembly_error` | **no** | nothing was classified. Read the raw git error first; a resolver has nothing to replay |
| `backpressure` | **no** | not a failure; the group retries next pass |

Those sentences are not just documentation — they are the same strings the
reject now carries, so an author is told what to do rather than only what broke.

**The executor (2026-08-15).** `inner_conflict` is now actually resolved. Three
things had to exist, and each is worth knowing about when it misbehaves:

- **A second resolver pool, cloned from the INNER repo.** The resolver had one
  pool built from `gitRepoUrl`, so materializing an inner conflict happened in a
  clone of the wrong repo. Its worktrees are named `<worktree_name>-inner-resolver-<i>`
  and are deliberately NOT shared with the verify lane — a resolver session can
  run for an hour and would otherwise hold a slot the lane needs to land. If the
  pool cannot be built the daemon logs and carries on: group conflicts simply
  reject as they did before.
- **Replay inputs on the failure.** `materializeConflict(base, ref)` needs a base
  and a ref, and a failed assembly releases its worktrees at once — so the
  assembly error now carries them.
- **A group resubmit.** The resolved inner change comes back as an *inner-only
  group* (`synthesizeOuter`), never as a lone request: a lone inner would land
  without the outer gitlink bump that makes it reachable. Because the bump is
  synthesized against live outer main, the resolution cannot re-create the
  stale-bump `outer_conflict` class it was spun up to escape.

**Only `inner_conflict` is executed**, and the reason is worth stating: the table
above is a judgement about what *deserves* an agent, which is not the same as
what one can *finish*. `gitlink_diverged` is rated worth resolving, but a bump
rebase is not a marker reconciliation, and the session's completion criterion
(`hasRemainingMarkers`) would declare it done while nothing was fixed. It stays
eligible-but-unexecuted until it has a criterion of its own.

**Still worth checking before you expect much from this**: which reasons actually
fire on your lane. If most are `outer_conflict` from hand-minted gitlink-bump
branches, the fix is free and already available — submit inner-only groups with
`synthesize_outer: true` (§14.10), which makes that class structurally
impossible.

### 14.19 A merge that fails for no fault of the author

Three outcomes used to end a cross-repo group that had nothing wrong with it.
All three now behave the way the single-repo lane always has.

**Main moved (drift before land).** The pre-land drift guard used to reject the
group — while writing the reason *"live main drifted before land; re-verify next
pass"*. The intent was always a retry. It now **re-queues**: the group returns to
`forming` and re-integrates against the new main, and nobody is told anything,
because there is nothing for an author to do. The single-repo lane has always
done exactly this (`resetToQueued`).

**A lost push race.** An inner push returning `non_fast_forward` is the
definition of losing a race, and gets the same treatment. Its attempt is
recorded **cancelled**, not failed — logging a `conflict` failure would put a
defect on the author's history for a race they did not run. Every other push
reason (`auth`, `network`, `other`) still rejects: retrying those spins a lane
against a wall.

**The bound.** A re-queue that can never succeed would cycle forever and tell
nobody — strictly worse than the bounce it replaced. After **4 integration
attempts** (derived from the member's attempt rows, so there is no counter to
keep in sync and no migration) the group is rejected with a reason naming the
LANE: *"the lane is landing changes faster than this group can assemble and
verify."* That is a true finding about contention, and the author must not be
sent hunting for a bug in their code. If the count cannot be read, the group
re-queues anyway — a transient PM blip must not reintroduce the bounce.

If you see that bound firing regularly, the answer is not to raise it: it means
the lane is saturated, and the fix is smaller changes, fewer concurrent
submissions, or a faster verify.

### 14.20 Telling the author, in their session

`settings.integrator.notify_author_on_reject` (**default `false`**). When on, a
REJECTED merge request raises an escalation addressed to the submitting worker,
so the **existing wake daemon** (§19) delivers the outcome into that agent's
session instead of a human relaying it from Discord.

- **Rejections only.** A re-queue (§14.19) is not the author's business, and a
  land needs no action.
- **The worker needs a keyed claim.** Delivery is by `PM_WORKER_KEY`; a
  submitter without a keyed binding is skipped rather than given an escalation
  nobody receives.
- **It ships off on purpose.** It widens what the escalation channel carries, and
  on a project running the **auto-responder** these escalations become responder
  input. That may be exactly what you want — it is the auto-implement path — but
  it should be a decision, not a surprise.
- Every failure arm is a silent skip: a notification must never fail a reject.

> **Implementation note worth keeping.** The escalation belongs to the WORKER and
> the notice is authored by the train. That is not cosmetic: the daemon delivers
> "messages not authored by the origin author", so authoring the escalation as
> the integrator would make its own notice self-authored, match nothing, and wake
> nobody — silently. A test pins it.

### 14.21 Resubmitting on the same branch (fixed 2026-08-22)

**If you are on a bundle older than 2026-08-22, this is the defect behind
"the integrator rejected my correct fix", and the workaround is a fresh branch
name per submission.** Fixed bundles need no workaround: resubmit on whatever
branch you like.

**What went wrong.** A worker submits `fix/x`, the train rejects it, the worker
fixes the problem and pushes to **the same branch** — and the train replays the
OLD tip, rejecting the new commit with the very error that commit removes.

The cause was `git checkout <branch>` in a pool slot. That bare form only DWIMs
to `<remote>/<branch>` while no local branch of that name exists. Attempt 1
created one, and `git rebase` then **moved it** onto that attempt's commits — so
the slot kept a local `fix/x` pinned to the rejected content. Pool clones are
created once and outlive daemon restarts, and nothing prunes local branches, so
the poisoned ref was permanent. `resetForAttempt`'s fetch advanced
`origin/fix/x` correctly every time; the checkout simply never consulted it.

Two things made this hard to see, and both are worth remembering:

- **It looked intermittent.** The stale ref is per *slot*. At `parallelism > 1` a
  resubmission that landed on a different slot behaved correctly, so the failure
  did not reproduce on demand.
- **A false reject reads as a code problem.** The rejection named files and an
  error, with no commit attached, so every report was investigated as a conflict
  in the author's change. Three notes were filed before the pattern surfaced.

**The fix.** Branch refs now resolve **remote-first** and force-repoint the local
branch (`git checkout -B <branch> <remote>/<branch>`), so an already-poisoned
slot self-heals the first time it is used — there is no pool to wipe. Resolution
falls back to the bare name when no remote-tracking ref exists, which keeps
local-only branches working (the A4 revert path's `pm/revert-<sha>`). The
resolver's conflict-replay path shared the same defect and the same fix; the
cross-repo gitlink-bump detection was deliberately mirroring the old DWIM order
and was flipped to match.

**And a conflict rejection now names the sha it judged** — `rebase conflict on
src/foo.rs (at a1b2c3d4e5f6)`. If a rejection ever again disagrees with what you
pushed, compare that sha to your branch tip; a mismatch is a train bug, not
yours. Nothing branches on the value — it is there to be read.

**It also produced a false GREEN.** If the reused branch had already LANDED, the
stale local ref rebases to a no-op, `tree == base`, and the no-op land guard
(§9) correctly reports LANDED — for a request that changed nothing. That is the
same defect wearing the opposite face, and it is the more dangerous one: an agent
that submits and walks away believes its work is on main. Both directions are
closed by the same fix.

### 14.22 A pinned `commit_sha` is now honored (fixed 2026-08-22)

`pm_request_merge` documents the pin as *"pin to a SHA when you may keep
committing on the branch while queued"* — the mechanism that lets an agent land a
verified subset while work continues on the branch. The integrator read
`branch ?? commit_sha`, so a request carrying **both** integrated the branch
**TIP**: the pin was silently ignored and everything else on the branch shipped
with it, unverified. Reported after a pinned suppression commit landed together
with an unverified follow-up.

It now reads `commit_sha ?? branch` — an explicit pin **outranks** the branch,
which is what the documentation always promised. This matches the cross-repo
lane, which has always bound commit-sha-first (`memberIdentityRef`).

One consequence worth knowing: a pin that **cannot be resolved** (a sha that was
never pushed) is now a legible reject rather than a silent fall-back to the
branch tip. That is deliberate — falling back is how the original defect shipped
unverified work. Push the commit, or submit the branch alone.

**Rollout (both §14.21 and §14.22).** Integrator-side only: no migration, no
PM-server change. They reach a lane on a **bundle redistribute + daemon
restart**.

### 14.23 A gitlink on outer main that inner main does not have (fixed 2026-08-30)

**The invariant.** On a cross-repo lane, the commit that outer `main` records at
`gitlink_path` must be reachable from inner `main`. Written the way the client
who reported it wrote it: **`outer main gitlink ∈ inner main`**.

The train maintains that invariant by construction on every land it performs —
assembly step 8 authors the committed gitlink to the landing inner commit `Ri`
in _every_ arm, and §14.3 pushes inner before outer — so a train land either
yields gitlink→landed-inner or fails before the outer push. Failing _between_
the two pushes is the orphaned-inner row below: the same invariant broken the
other way, and the one direction the train cures itself. The invariant can
otherwise only be broken by a push that **bypassed the train**, and it can break
in two directions:

| direction            | incident type      | what it means                                                         | who cures it                                    |
| -------------------- | ------------------ | --------------------------------------------------------------------- | ----------------------------------------------- |
| inner ahead of outer | `orphaned_inner`   | inner `main` landed `O`; the outer gitlink never followed             | **the train** — the §14.5 verified roll-forward |
| outer ahead of inner | `dangling_gitlink` | outer `main`'s gitlink names a commit that is **not** on inner `main` | **a human** — the two cures below               |

Until 2026-08-30 only the first direction had a detector. On 2026-08-29/30 a lane
broke in the second direction — a hand-pushed outer commit moved the gitlink to a
commit that lived only on a feature branch — and every cross-repo group failed at
assembly for days while `pm_list_merge_incidents` reported **"No merge
incidents"**, because there was no code path anywhere that evaluated this
direction. The reject those authors received named a train defect and ruled their
own change out before anyone had looked. Both halves are now closed.

**Where the check runs.** In `assembleGroup`, immediately after live outer `main`
is resolved and **before** the outer classify/rebase and before step 8 can author
anything. Both worktrees are already leased and already reset, so on a healthy
lane the gate costs **three git queries** — `ls-tree`, `cat-file -e`,
`merge-base --is-ancestor` — which is **five processes**, because each of the last
two is prefixed by a `rev-parse --show-toplevel`. No new plumbing. Detection
only: it reads git state and never mutates a worktree, a ref, or the database.
One thing is new on the healthy path besides git: a `holds` verdict issues one
`listMergeIncidents` read per cross-repo assembly, to close any row this
direction left open.

**Where it does not run.** There is **no timer and no background probe.** The
invariant is evaluated when a cross-repo group is assembled, and at no other
time. On a lane with no cross-repo traffic, a broken `main` is found at the next
submission — not before. See "Stated limitations" below.

**The four verdicts.** The gate asks two different questions about one gitlink,
in one pass, because collapsing them into a single ancestry test would reject the
only cure the train can take:

- **HEALTH** — is the recorded target on inner `main` _right now_? A property of
  the **lane**, true or false independent of any group. It drives the incident.
- **LANDING** — is the target contained in `Ri`, the inner commit this group
  would land? Step 8 authors the gitlink to `Ri`, so this is exactly "would
  landing move the pointer off the commit outer main names?" It drives the gate.

| verdict     | meaning                                                                                                                                                                                       | gate                                               | incident                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------- |
| `holds`     | HEALTH true (⟹ LANDING true). Main is sane                                                                                                                                                    | proceed; the assembly path is byte-identical to pre-2026-08-30 | closes any open `dangling_gitlink` for this lane          |
| `heals`     | HEALTH false, LANDING true. Main is broken **now**, and this group's inner already contains the target, so its land repairs the lane                                                           | proceed                                            | opens (or reuses) one — main _is_ broken at this instant  |
| `dangling`  | both false. Landing would move the gitlink off the commit outer main names. `present` = in the inner store but on neither inner main nor `Ri`; `absent` = still missing after an all-refs fetch | **reject**                                         | opens (or reuses) one                                     |
| `undecided` | no probe answered — a spawn error, an unreadable ancestry, a `gitlink_path` outer main does not carry                                                                                          | **proceed** — today's behaviour, unchanged         | opens nothing, closes nothing; logged at WARN             |

`HEALTH ⟹ LANDING` is a theorem, not a coincidence — `Ri` is the inner ref
rebased onto live inner main, so live inner main is always an ancestor of `Ri` —
which is why a `holds` answer skips the second probe, and why the fourth
combination (healthy main, unsafe landing) is not representable.

**Fail open on an undecided check, hard-gate on a decided one.** A probe that
cannot answer must leave today's behaviour intact — a broken probe must never
wedge a healthy lane. A _successful_ not-an-ancestor answer is a hard stop. If
you see the WARN line `main-gitlink invariant check could not decide` repeatedly,
the gate is protecting nothing and wants investigating; it is not itself blocking
anything.

**Why a dangling verdict rejects instead of re-queuing.** §14.19 ("a race is not
a verdict") sends drift and lost pushes back to `forming`, because the next pass
self-heals them. This is not that. A broken `main` does not repair itself between
passes; re-queuing would spin to the bounded four integration attempts and end in
a worse-worded reject, with the queue blocked in the meantime. The lane is
blocked until someone changes one of the two mains, and the reject says so.

**The two cures, and why the train picks neither.**

1. **Land the inner commit** — push the dangling target onto inner `main`, so the
   gitlink resolves. This keeps outer `main` compiling exactly as it does today,
   because outer main already references that commit; everyone building main is
   already building it. It is reachable _through the train_: submit a merge group
   (`pm_request_merge_group` with `synthesize_outer: true`) whose single inner
   member is a branch ending at the target, or at a linear descendant of it.
2. **Revert the gitlink on outer `main`** — point it at a commit that is already
   on inner main. An ordinary outer-repo change, landed however that project
   lands outer-repo changes.

They are not interchangeable, and the difference is not one the train can
measure: cure 2 **changes what consumers of outer main compile**. In the 2026-08
incident two landed outer commits depended on the inner code the gitlink named,
so reverting the pointer would have traded an assembly failure for a compile
failure for everyone on main. Only someone who knows whether that inner work is
ready can choose. **The train detects and refuses; it never picks, and it never
auto-heals this direction.** (Contrast §14.5, where the train _does_ apply the
roll-forward cure — because there the outer pointer only ever moves forward onto
a commit that already landed.)

Cure 1 carries one constraint the reject spells out, because getting it wrong
looks like the train rejecting a correct fix: the submitted branch must
**fast-forward** inner main — inner main an ancestor of it **and** no merge commit
in the range — because the assembly rebase preserves the checked-out commits only
when the range is linear, and only then does the target survive into what lands.
A cure branch built the obvious way (`checkout -b cure <main>; merge <target>`)
satisfies an ancestor-only check and is then flattened, rewriting the target. The
reject prints one command that tests all three conditions at once.

**What the reject says.** A `main_gitlink_dangling` reject carries, in the
author's `merge_rejection` task comment: the four commits the gate judged (outer
main, the gitlink target, inner main, and this group's landing inner); that the
lane's shared state is broken and this group does not repair it; both cures, with
the constraint above and the command that tests it; a warning that anything else
is rejected here again (step 8 authors the gitlink identically for every group,
so the gate cannot tell a deliberate revert from an accidental regression); and
the incident id that tracks the lane. A reject that could not open an incident is
**degraded, not wrong** — it says the train re-checks on every cross-repo group
instead of naming a row.

**How an incident closes.** Three ways, and only three:

1. **A later assembly observes the invariant hold.** The gate returns `holds`,
   and every open `dangling_gitlink` for that `(innerRepo, outerRepo)` pair is
   resolved `auto_observed`, with a note naming what was observed.
2. **The group that lands the cure closes it.** A `heals` group opens a row and
   then lands the repair; on a lane with no further cross-repo traffic nothing
   else would ever close it, and a stale-open row whose type says
   `curedBy: "human"` tells every reader that a healthy lane needs a human. So a
   successful cross-repo **land** resolves it too, `auto_observed`. This is
   _entailed_, not re-probed: assembly's §11 post-assembly assertion refuses to
   land at all unless outer's committed gitlink equals the inner commit being
   landed, and both pushes are non-forced fast-forwards — so `landed` means outer
   main commits the gitlink to inner main's new tip. **Cite that assertion, not
   step 8:** a future change to how step 8 authors the pointer does _not_
   invalidate the entailment, because the assertion still refuses to land
   anything that disagrees. An `orphaned` land closes nothing: the outer push
   failed there, so outer main's gitlink never moved.
3. **An admin resolves it by hand** —
   `POST /api/v1/merge-incidents/{id}/resolve` with `mode: "human"` (admin-only;
   the two auto modes are `ai_agent`-only, and a cross-terminal resolve 409s).

`auto_observed` is a distinct resolution mode from §14.5's `auto_rollforward`
precisely so the record never claims a push the train did not make. Dedup is
**open-only** — a recurrence after a cure opens a fresh incident rather than
re-using the closed one.

**What an operator sees, including one wrinkle worth expecting.** An incident
open reaches Discord as
`:rotating_light: Merge incident opened — dangling_gitlink · … · the train will NOT auto-heal this — a human must decide`,
and a resolve now reaches it too
(`:white_check_mark: Merge incident resolved — … the train OBSERVED it cured — it applied no cure itself`)
— both rows are in the §15.4a feed inventory. On a **`heals`** group you will see
both, minutes apart: the lane really was broken when the group assembled, and
that group's own land fixed it. That pair is expected and needs no action. Before
2026-08-30 the resolve half was silent, which sent operators to investigate lanes
that were already clean.

**A catch-all is never a diagnosis.** Two reject reasons changed shape:

- `assembly_error` (**new**) — the reason for any throw mid-assembly that no
  check classified. It names **where**, never why. Its reject hands the reader
  the raw git error first (the only evidence that exists) and then names the
  checks to run; no resolver is opened, because an unclassified throw leaves
  nothing to replay.
- `gitlink_mismatch` — now **only** the §11 post-assembly assertion, which is
  what its own definition always claimed it was. Previously it was also the
  dumping ground for every unclassified throw, and it was hard-wired to a verdict
  that ruled out the author's change. That sentence is gone from every
  author-facing string, and a source-text guard fails the build if it returns — a
  guard that caught two drift attempts during this campaign, one of them from the
  plan of the step that wrote the guard.

A reject may name a probable cause. It may not pre-emptively rule one out. The
only class licensed to say where the fault is **not** is `lane_blocked`, and only
because it measured it.

**Automatic submodule recursion is off (see §14.8).** The integrator now writes
`fetch.recurseSubmodules=no` and `submodule.recurse=false` into the repo-local
config of every clone it owns. That fix is what lets a broken gitlink _reach_ this
gate at all — before it, the fetch died first and the failure surfaced as an
unclassifiable throw — and it independently closes a self-inflicted lane-killer
described in §14.8. **The two must ship together:** with the fetch fixed and the
gate absent, assembly proceeds and step 8 rewrites outer main's gitlink to live
inner main, moving the submodule pointer **backward** — converting a loud
unclassifiable stall into a silent submodule regression that breaks the outer
build for everyone on main. Both are on one branch and one bundle; never
cherry-pick one. §14.8 also names the one consequence an **operator** must check:
those keys are repo-local in the verify slot, so a verify command that relied on
git's default on-demand recursion must now recurse explicitly.

**Stated limitations.** Three, deliberately:

1. **No periodic probe.** The invariant is asserted at cross-repo group assembly
   and nowhere else, so detection latency on an _idle_ lane is unbounded. This
   was a considered decision, not an omission: a probe's only gain over the gate
   is latency on a lane with no submitter waiting, where its sole reach is a
   Discord page — and a false `dangling` verdict there pages someone to go fix a
   healthy lane, with the type's `curedBy: "human"` telling them to believe it.
   It would also put one invariant on a second git substrate (a `--mirror` clone
   vs the gate's freshly-reset worktree) that can disagree with the first. Revisit
   triggers are recorded in
   `roadmaps/roadmap-20260830-dangling-gitlink-and-honest-rejects.md` §S5. If it
   is ever built, build the **mirror** form — HEALTH is fully computable from the
   two binding mirrors, lock-free and lease-free — reuse
   `checkMainGitlinkInvariant` and the existing resolve helper rather than writing
   a second detector, and note that a `--mirror` clone carries **no**
   `refs/remotes/*`: it must read `refs/heads/<git_main_branch>`. A probe that
   reads a different commit than the gate reads is its own bug class (§14.21 is
   the precedent).
2. **The reject names both cures without running the check that distinguishes
   them.** It prints the command; it does not execute it. So an author is told
   "cure 1 is available whenever a branch can satisfy this check" rather than
   "cure 1 is available". Telling them which one their history admits is a
   readability gain, and buildable independently.
3. **`merge_incidents` carries no `resource` column.** Incidents are keyed by
   project plus the repo pair. Two lanes in the same project that share the same
   inner/outer **repo pair** therefore share a dedup key and a lane filter: one
   lane's `dangling_gitlink` row will be observed-closed by the other lane's
   healthy assembly. Lanes on distinct repo pairs are unaffected. No deployment
   today has that shape; it is recorded so nobody discovers it the hard way.

**Deployment note.** There is **NO DB migration** — `merge_incidents.type` is a
bare `text NOT NULL` column with no CHECK, and the new reject categories are plain
text. But a **PM-server redeploy AND a bundle redistribute + daemon restart are
both required, and they are COUPLED — ship them together, in this order:**

1. **stop the integrator daemon(s)** for the affected lanes;
2. **redeploy the PM server** (new incident type, new `auto_observed` resolution
   mode, the composite `{ incident, created }` open response, the
   `main_gitlink_dangling` / `assembly_error` reject categories, the incident
   `type` filter, the resolve-event Discord narration);
3. **redistribute the bundle and restart the daemon(s)** (the integrator-side
   halves: the git policy, the gate, and the reason split).

Neither half tolerates the other being old. A **new daemon against an old server**
gets a 400 on `type: "dangling_gitlink"`, a 400 on the two new reject categories
— so the reject itself fails — and a bare view where it expects
`{ incident, created }`. An **old daemon against a new server** reads `.id` off
that composite envelope and gets `undefined`, breaking the §14.5 orphaned-inner
open path. Existing pool slots need no wipe: the git policy is written on the
**reuse** path of the slot lifecycle, so a deployed slot self-heals on the first
`ensureExists()` after restart.

---

## 15. Observability + Break-glass (Phase 7.4)

Phase 7.4 makes the train **legible** (a dashboard that answers "what's wrong" in 60 seconds), **recoverable** by a human via the UI (five break-glass overrides — no DB surgery, no SSH), **accountable** (a dedicated audit log), and **self-alerting** (three `train.*` alerts delivered both in-app and out-of-band to Discord). This section is the operator-facing summary; the authoritative spec is `docs/design/phase-7.4-design.md` (incl. §14 implementation deviations). Three new PM-owned tables back it: `audit_log`, `integrator_health`, and `train_state` (all one-row-per-`(project, resource)`-lane except `audit_log`, which is append-only rows).

### 15.1 The dashboard

A human-facing web dashboard, reachable in the SPA at:

- **`/projects/{projectId}/train`** — the train dashboard: queue depth, in-flight batches/groups with per-member state, integrator heartbeat freshness ("last heard 47s ago"), recent lands/rejects, last-24h time-to-land p50/p95/p99, verify success rate, abandon rate, worktree-pool utilization, and SLO compliance per lane.
- **`/projects/{projectId}/train/audit`** — the audit-log view + the break-glass controls (admin-gated UI; the pause/resume/force-\* buttons render only for admins).
- The **per-request timeline** (queued → integrating → every verify attempt with its log link → landed/rejected/orphaned/overridden) is a component reachable from the dashboard's in-flight/recent rows, backed by `GET /api/v1/merge-requests/{id}/timeline`.

All dashboard reads are **read-only observability** (`requireAuth` — any authenticated user can view), EXCEPT the audit log (`requireAdmin`). Only the overrides are gated to admins. The dashboard data APIs:

| Method | Path                                                                                                                              | Authz                         |
| ------ | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| GET    | `/api/v1/projects/{projectId}/train/metrics?resource=`                                                                            | `requireAuth`                 |
| GET    | `/api/v1/projects/{projectId}/train/in-flight?resource=`                                                                          | `requireAuth`                 |
| GET    | `/api/v1/projects/{projectId}/integrator/health?resource=`                                                                        | `requireAuth`                 |
| GET    | `/api/v1/projects/{projectId}/train/state?resource=`                                                                              | `requireAuth`                 |
| GET    | `/api/v1/merge-requests/{id}/timeline`                                                                                            | `requireAuth`                 |
| GET    | `/api/v1/projects/{projectId}/audit-log` (filters: `userId`, `action`, `targetType`, `targetId`, `from`, `to`, `page`, `perPage`) | `requireAuth && requireAdmin` |

Metrics are computed **on-read** (no rollup table, no background job) — always fresh. The 24h window is a JS-computed ISO cutoff. Reading the metrics or health GET also drives the on-read alert evaluation (§15.4) as a side effect.

> The dashboard also carries the **"Where the time goes"** phase-breakdown panel, a **Phase progress** column on In Flight, and the **"Recent events"** lane trace (`GET /api/v1/projects/{projectId}/train/trace`, `requireAuth`) — all added by the phase-timing work. **Read §14.16 before interpreting any of them**: the share denominator is measured phase time, not elapsed wall clock, and an unobserved phase is absent rather than zero.

### 15.2 Integrator heartbeat + health channel

The integrator POSTs a **liveness heartbeat** on a fixed interval **regardless of whether it holds a lane lock or is idle** — this is the dedicated health channel that works exactly when lock-derived freshness is blind (an idle integrator holds no lock). PM upserts one `integrator_health` row per lane and tracks `last_seen_at`.

- **Endpoint:** `POST /api/v1/projects/{projectId}/integrator/heartbeat` — **integrator (`ai_agent`) only** (403 for any other caller). Body (snake_case): `{ resource?, status: "idle"|"integrating", pool_utilization: { size, leased }, in_flight?: { requests, batches, groups }, version }`. The reference integrator wires this automatically: one beat fires immediately on boot (so "last heard" is fresh the moment it comes up), then every `heartbeat_interval_sec` on a timer. Fire-and-forget — a failed heartbeat POST never breaks the integrator loop.
- **Config:** `settings.integrator.heartbeat_interval_sec` (default `30`, min `5`). This sets the integrator's emit cadence.
- **Staleness:** PM's freshness threshold is a fixed **`HEALTH_STALE_MS = 90s`** (the default 30s interval × 3 tolerance = two missed beats of slack). A lane whose `now - last_seen_at > 90s` is reported `healthy: false`; a lane that has never heartbeated reports `status: "never_seen"`, `last_seen_at: null` (distinguishing "never started" from "died"). Staleness is computed **on-read** in `GET integrator/health` and in the metrics GET (which embeds the health view) — there is no background sweep. (Note: `heartbeat_interval_sec` is consumed by the integrator's emit cadence; PM's 90s staleness threshold is currently fixed and does not yet read the per-project override.)

The dashboard renders "last heard Ns ago" from the derived `staleness_ms`, greying the pool-utilization numbers when the heartbeat is stale (they are only as fresh as the last beat).

### 15.3 The five break-glass overrides

All six are **admin-only HUMAN operator actions** (gated on the existing `admin` role via `requireAdmin` — NOT the `ai_agent` integrator gate; there is no `operator` role yet — that is Phase 7.6). **Every override writes exactly one `audit_log` row in the same database transaction as its state change** — the audit row is the accountability record and is the one thing that is never skipped.

| Override               | Endpoint                                                                 | Body                     | Reason                      | What it does                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------ | ------------------------ | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pause**              | `POST /api/v1/projects/{projectId}/train/pause`                          | `{ resource?, reason? }` | optional                    | Sets the lane `paused`. The integrator stops admitting NEW work; in-flight members finish cleanly (§15.5). Idempotent no-op (no duplicate audit) when already paused.                                                                                                                                                                                                       |
| **Resume**             | `POST /api/v1/projects/{projectId}/train/resume`                         | `{ resource?, reason? }` | optional                    | Sets the lane `running`. Idempotent no-op (no audit) when already running.                                                                                                                                                                                                                                                                                                  |
| **Force-release lock** | `POST /api/v1/projects/{projectId}/merge-locks/{resource}/force-release` | `{ reason? }`            | optional                    | HARD-clears a stuck lane lock (for a dead integrator, without waiting out the 5-min lease TTL). Does NOT promote the queue head and does NOT touch in-flight merge_requests. Emits the existing `merge.lock.released` (with `forced: true`).                                                                                                                                |
| **Force-land**         | `POST /api/v1/merge-requests/{id}/force-land`                            | `{ landedSha, reason }`  | **REQUIRED** (400 if empty) | **THE R1 override** — see §15.3.1. Group-state-aware: a `rejected` member of a **terminal** group (`rejected`/`partially_landed`) is also force-landable (§15.3.2); a member of a live or landed group → 409.                                                                                                                                                                |
| **Force-reject**       | `POST /api/v1/merge-requests/{id}/force-reject`                          | `{ reason }`             | **REQUIRED** (400 if empty) | Rejects a stuck `integrating` request on policy grounds (e.g. an integrator died mid-verify and you want the lane to clear rather than wait for crash-recovery to re-queue it). Completes/synthesizes the attempt as `failed`/`policy`, posts the `merge_rejection` comment, writes one `force_reject` audit row.                                                           |
| **Force-cancel**       | `POST /api/v1/merge-requests/{id}/force-cancel`                          | `{ reason? }`            | optional (UI requires it)   | Abandons a stuck request — valid from **`queued` OR `integrating`** → `abandoned`. This is the queued-state escape hatch that force-reject/force-land (both `integrating`-only) cannot reach — use it to clear a stale queued request whose content was hand-landed out-of-band. Writes one `force_cancel` audit row; idempotent no-op (no audit) when already `abandoned`. |

The audit actions recorded for the train are: `pause`, `resume`, `force_release_lock`, `force_land`, `force_reject`, `force_cancel` (the six overrides) plus `land` and `reject` (the integrator's natural verified outcomes — so the audit log is a complete record, not just overrides). Every audit row carries: `actor`, `action`, `target_type` (`merge_request`/`merge_lock`/`train`/`merge_group`), `target_id`, `reason`, `metadata_before`/`metadata_after`, and a timestamp. The audit log is **append-only** (no update, no delete; the table has no `updatedAt`) and queryable by user / action / target / time-window. Each override also emits `audit.recorded` on the SSE stream so the dashboard's audit view updates live.

#### 15.3.1 Force-land — the R1 verify-gate override (the single most dangerous control)

Force-land is the ONE place the "verify before fast-forward" invariant is **deliberately overridden by a named human**. It lands an `integrating` request **WITHOUT running verify**.

- **Admin-only + reason-required** (both 400 if absent/empty). The reason is the load-bearing accountability datum — _why_ a human bypassed verify.
- **Precondition (legality matrix, group-state-aware):**
  - **Non-grouped:** the request must be `integrating` (force-landing `landed` is an idempotent 200 no-op; `queued`/`rejected`/`abandoned` → 409). Unchanged from 7.4.
  - **Grouped, member already `landed`:** idempotent 200 no-op, no audit (evaluated before any group check).
  - **Grouped, group `forming`/`integrating`/`landed`:** → **409 GROUPED_MEMBER** (a live group's member can only land via the group's atomic land; a landed group has nothing to fix).
  - **Grouped, group terminal (`rejected`/`partially_landed`):** the member is force-landable **only from `rejected`** (the stuck-member shape). An `orphaned`-marked inner member, or a `queued`/`abandoned` member → 409 — `orphaned` means inner main already holds the SHA; recovery (rollforward) owns it, not force-land.
  - Force-landing the **last** stuck member of a `partially_landed` group auto-resolves the group's open incidents as `human_resolved` in the same transaction (see §15.3.2).
- **What it does:** completes (or synthesizes, if none is open) the request's attempt as `passed` with an `overridden` marker, sets the request `landed` with the operator-supplied `landedSha`, attaches the `landed_sha` git_ref to the linked task — **identical durable side-effects to a normal land**, the ONLY difference being that no verify gated it — and writes the mandatory `force_land` audit row (the sole record that R1 was bypassed, by whom, and why). Emits `merge.request.landed` with `overridden: true` so the dashboard badges it as a force-land.
- **CRITICAL operator contract — PM records landed; the operator advances git separately.** Force-land does **NOT push to git**. Like the normal land, PM only records the PM-side `landedSha` it was given; **PM never runs git** (only the integrator does). The `landedSha` in the body is the operator's **assertion** of the SHA `main` is (or will be) at. Therefore PM-state and the git remote can diverge: PM says `landed` regardless of whether remote `main` actually points at that SHA. **A force-land is only correct after (or paired with) the operator manually fast-forwarding the remote `main` to the asserted `landedSha`.** PM cannot and does not verify the remote advanced. In practice, pair force-land with **force-release-lock** or **pause** to stop a live integrator racing your manual push.

#### 15.3.2 Recovering a partially-landed group

A `partially_landed` group is the cross-repo failure shape from §9: the inner repo's commit landed (and may be marked `orphaned`) but the outer repo's land failed, leaving one or more members `rejected` and an open `orphaned_inner` incident. Auto-rollforward (§9) is the preferred recovery — it is verify-gated and needs no human. Use this runbook only when rollforward cannot reconcile (the incident escalated, or you must move NOW).

1. **Stop the integrator racing you:** `pause` the lane (and/or `force-release-lock` if a dead integrator still holds it). PM never runs git — every git step below is yours.
2. **Reconcile git manually:** on the outer repo, advance the gitlink to the orphaned inner SHA (or otherwise reconcile both repos), run your verify out-of-band if you want any safety net, and fast-forward the outer remote `main` to the resulting SHA. This is exactly the manual half of the force-land contract (§15.3.1): PM will only *record* what you assert.
3. **Force-land the stuck member(s):** `POST /api/v1/merge-requests/{id}/force-land` with `landedSha` = the outer SHA you just pushed and a reason. Each stuck member must be `rejected` and its group terminal (`rejected`/`partially_landed`) — anything else 409s (see the matrix above).
4. **Incident auto-resolves:** when the member you force-land is the **last** `rejected` member of a `partially_landed` group, PM resolves every open incident bound to that group as `human_resolved` in the **same transaction** (resolution note records the force-land id + reason; `outerLandedSha` = your asserted SHA), posts the follow-up `merge_incident` comment on the linked task, and emits `merge.incident.human_resolved`. No separate incident-resolve call is needed.
5. **Verify on the dashboard:** the train dashboard should show the member `landed` (badged as overridden), the incident `human_resolved`, and one `force_land` audit row whose `after` payload carries `groupId`/`groupState`/`resolvedIncidentIds`. Then `resume` the lane.

If other `rejected` members of the same group remain, the incident **stays open** — repeat step 3 per member; the resolve fires only with the last one.

### 15.4 Alerts — dual delivery (in-app SSE/banner + outbound Discord)

Three `train.*` alert events fire **edge-triggered** (once per breach episode; re-arm when the condition clears). Evaluation happens on two paths: whenever a dashboard metrics/health read runs (and the integrator's heartbeat POST re-arms its own lane's health latch), **and** on a periodic server-side sweep.

**The sweep (`PM_ALERT_SWEEP_SEC`, default `300`; `0` disables).** Phase 7.4 shipped on-read evaluation only, and named the tradeoff: "a dead integrator with nobody watching the dashboard delays the alert until the next read." On 2026-08-02 that came due — a wedged lane (§14.15) held `train.stuck` TRUE for nine and a half hours and never alerted, because nobody opened the dashboard overnight; the operator heard about it from agents. The sweep runs the **same `computeMetrics`** the dashboard runs, for every lane that has an integrator heartbeat row or non-terminal merge requests. It introduces no new alert, threshold, or event — the existing latches still guarantee one alert per episode, so a 5-minute sweep cannot spam Discord. It only removes the requirement that a human be looking. It starts with the server process (not with `createApp`, so tests spawn no timers).

| Event                        | Trigger                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `train.integrator_unhealthy` | The lane's heartbeat is stale: `now - last_seen_at > 90s` (`HEALTH_STALE_MS`).                                                                   |
| `train.stuck`                | Oldest `queued` request's age `> 600s` (10 min) **AND** in-flight `== 0` **AND** the lane is **not paused** (a paused train is held, not stuck). |
| `train.abandon_rate_high`    | 24h abandon ratio `> 0.3` **AND** resolved-request sample `>= 5` (don't alert on 1-of-1).                                                        |

Each alert is delivered **two ways**, both firing once per episode in lockstep:

- **(a) In-app:** the `train.*` event rides the existing `/api/v1/events` SSE stream; the dashboard raises a banner (`train.integrator_unhealthy` flashes the health panel red; `train.stuck`/`train.abandon_rate_high` raise a warning).
- **(b) Out-of-band Discord:** a minimal outbound webhook listener POSTs a Discord-shaped `{ content }` message to the project's configured webhook URL. Fire-and-forget — a failed Discord POST never affects the read that emitted the alert.

**Config** (`settings.webhooks`, sibling of `settings.integrator`):

```json
{
  "settings": {
    "webhooks": {
      "discord_url": "https://discord.com/api/webhooks/.../...",
      "alerts_enabled": true,
      "train_events_enabled": true
    }
  }
}
```

`discord_url` is the Discord webhook URL the three alerts POST to (a non-Discord endpoint that accepts the same `{ content }` shape works too, but Discord is the documented default). `alerts_enabled` defaults to on — set it `false` to silence the outbound POST without removing the URL. With no `discord_url` configured, only the in-app (SSE/banner) half fires. `train_events_enabled` (also default on) gates the **event feed** of §15.4a; `alerts_enabled: false` is the master mute for both channels. Both are editable in the admin **Notifications** settings page (`/projects/{id}/settings/notifications`).

### 15.4a Event feed — the train narrated to Discord

The alerts above only fire when something is **wrong**. The event feed is the second channel on the **same** webhook: the train's ordinary lifecycle, so an operator watching one Discord channel sees the stream itself rather than inferring it from silence. Per-event (no latch, no on-read evaluation) — each event POSTs exactly one line as its emitting transaction commits.

| Event                                                | Line                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `merge.request.integrating`                          | `▶️ **Integrating** on \`main\` — "<task title>" (\`branch\`) · waited 12m in queue · queue depth now 2 · id \`…\`` |
| `merge.group.started`                                | `▶️ **Integrating group** on \`main\` — "<task title>" (\`branch\`) · 2 members (cross-repo) · queue depth now 1 · group \`…\`` |
| `merge.request.landed`                               | `✅ **Landed** … · sha \`abc1234d\` · 26m since pickup`                                       |
| `merge.group.landed`                                 | `✅ **Group landed** … · inner \`abc1234d\` + outer \`def5678a\` · 26m since pickup`          |
| `merge.request.rejected`                             | `❌ **Rejected** … · [verify_failed] <the real reason> · 5m since pickup · id \`…\``           |
| `merge.group.rejected`                               | `❌ **Group rejected** … · <reason> · 14m since pickup · group \`…\`` + the `⏱` stopwatch line — or `🚨 **Group PARTIALLY landed**` on the `partially_landed` outcome (inner landed, outer did not). `since pickup` is omitted for a group rejected straight from `forming` (nothing was ever picked up). **Delivered ~5s after the event** (`GROUP_REJECT_SETTLE_MS`) — see the note below |
| `merge.group.requeued`                               | `🔄 **Group re-queued** … · <reason> · not a rejection — it will be integrated again automatically · group \`…\`` — **added 2026-10-31**. Explains the second `Integrating group` line for the same group id: live main drifted before land, the inner push lost a race (both bounded at 4 integration attempts, §14.19), or the integrator restarted and reclaimed a stranded group. A resolver run is NOT this — it mints a NEW group id and posts a `merge_resolution` comment |
| `merge.request.requeued` / `merge.request.abandoned` | `🔄 **Re-queued**` / `🚫 **Abandoned**`, each with its reason                                 |
| `merge.incident.opened`                              | `🚨 **Merge incident opened** — <type> · <the type's own direction sentence> · the train will NOT auto-heal this — a human must decide · incident \`…\`` — the direction sentence and the auto-heal warning are both **type-driven**: `orphaned_inner` names the inner sha whose gitlink did not follow; `dangling_gitlink` names the outer gitlink inner main does not have (§14.23). The warning line appears only for a type a human must cure |
| `merge.incident.auto_resolved` / `.human_resolved`   | `✅ **Merge incident resolved** — <type> · <label> on \`outer\`/\`inner\` @ \`sha\` · <what the train actually did> · open for 12m · by group \`…\` · incident \`…\`` — the middle clause is per resolution mode and never overstates it: `auto_rollforward` = "the train APPLIED the cure (roll-forward)", `auto_observed` = "the train OBSERVED it cured — it applied no cure itself", `human` = "closed by a human". **Added 2026-08-30** — a resolve used to be silent, so a `heals` group (§14.23) paged an operator and was then cured minutes later with nothing said |
| `train.paused` / `train.resumed`                     | `⏸️ **Train paused**` / `▶️ **Train resumed**`, with reason + operator name                   |

Deliberately **not** narrated (noise without decision value): `merge.request.queued` (a worker submitting), per-attempt start/complete, the Phase-7.2 speculative batch markers, and per-member group landings — the single `merge.group.landed` line already names every member.

Naming: a merge request has no name of its own, so it is named by its **linked task's title**, falling back to the branch, then the id; a group is named by its real (non-synthetic) members. Elapsed times are **pre-computed** (`26m since pickup`) — never two timestamps for the reader to subtract (§14.14).

> **Land and reject lines carry a second `⏱` stopwatch line** breaking that headline duration into phases (`forming 4m · assemble 3m · verify 26m · land 8s`). Same message, same gate. A phase figure is the **UNION** of its intervals, not the sum — see §14.16 for why, and for the two silences (a grouped member gets no line of its own; a lane whose daemon does not emit phases gets none at all).

> **Why a group reject is delayed ~5s.** The daemon sends a verify/assembly group reject to PM from _inside_ the group integration, and flushes its buffered phase rows only afterwards (`flush()` is un-awaitable by design, so it cannot be made to go first). PM therefore used to format the reject before a single phase row existed, and every group reject read with no stopwatch line while every group land (whose rows had been flushed before the land) had one. The feed now waits `GROUP_REJECT_SETTLE_MS` (5s, `train-feed-listener.ts`) and formats at delivery time. If a group reject still shows no stopwatch, the daemon's phase POST was slower than that window or dropped (`phase-timing rows dropped` in the daemon log) — the full trace is on the train page. Server-side only: needs a PM redeploy, no daemon change. By the same ordering (read from `batch.ts`, not observed live), a group **land** line likely lacks its own `land` segment, since those rows flush after the land event; not changed here.

Resilience mirrors the alert path exactly: the enrichment reads (task title, group members, queue depth) and the formatting are fully guarded, and the POST is un-awaited — a Discord outage, a deleted task, or a misshapen settings row can never fail a pickup, a land, or a reject.

> **Escalation `needs_human` (Campaign C2).** The escalation channel's `escalation.needs_human` event rides this same outbound Discord path as the **one out-of-band escalation notification**. Unlike the masked aggregate alerts above, it is **per-event** (NOT latched / no on-read evaluation — it fires once when an escalation is escalated to a human) and **intentionally specific** — it carries the escalation id, title, kind, and origin (`repo/worker_key`) so a human can re-enter the exact thread for approval or awareness. The human re-enters for the **decision**, never as message transport (transport is the wake daemon / piggyback / drain — see §19).

### 15.5 Pause semantics

> **Pause means: the integrator stops picking up NEW work, but finishes the in-flight batch/group cleanly. It is NOT a kill.**

The integrator reads the lane's `train_state` (`GET train/state`) **before admitting any new request** — once per drain pass, not per member. While `paused`:

- It admits NOTHING new — no new batch starts, no new lock is acquired, the lane drains to idle and stays parked.
- Members already admitted to the in-flight batch/group **continue to completion** (verify → land/reject), and the lane lock releases on drain exactly as if the queue were empty (the no-abort invariant).
- **Recovery still runs while paused:** an open orphaned-inner incident is in-flight cross-repo work, so its rollforward sweep keeps running — only NEW forming-group admission is suppressed.

The read is **fail-open**: if the integrator can't reach `GET train/state` (transient error), it treats the lane as running. A paused train it can't read is far less dangerous than a wedged train that can't progress because a transient GET error read as "paused". The integrator polls train-state at its poll cadence and additionally consumes `train.paused`/`train.resumed` SSE events as a latency hint (poll remains the correctness floor).

### 15.6 SLO config (recorded, not enforced)

Per-project SLO targets are recorded under `settings.integrator.slo` and surfaced as compliance verdicts on the dashboard. Nothing acts on a breach (enforcement is a later phase). All three targets are individually optional:

```json
{
  "settings": {
    "integrator": {
      "slo": {
        "target_p95_time_to_land_sec": 600,
        "target_verify_success_rate": 0.9,
        "target_abandon_rate": 0.1
      }
    }
  }
}
```

Compliance is computed on-read as part of the metrics bundle: measured p95 ≤ target (seconds), measured verify-success ≥ target, measured abandon ≤ target. A dimension with no configured target (or no measured data) is omitted; `overall_compliant` is the AND of the configured dimensions, or null when none are set. SLO targets are written via the existing `PATCH /api/v1/projects/{id}` (no new endpoint) — nest them in `settings.integrator.slo`.

---

## 16. Smart verification (Phase 7.5)

Phase 7.5 makes verify stop being a fixed cost. It buys you two levers, both configured per project in `settings.integrator` and both **opt-in** (an unconfigured deployment is byte-identical to 7.2/7.3/7.4):

1. **A multi-step verify DAG** (`verify_steps`) — cheap stages first (format → lint → typecheck), expensive last (unit → integration), with **fail-fast** (the first failing step short-circuits the rest) and **independent steps running in parallel**. A change that breaks `lint` fails in seconds instead of after the full suite.
2. **A PM-owned verify-result cache** (`verify_cache`) — an identical re-verify (same tree, same step config) SKIPS the run and reuses the cached verdict. This collapses the cost of re-verifying a tree a sibling/predecessor already verified, and of a re-submitted unchanged tree.

The pipeline runs **inside** the existing per-member verify seam (`runVerifyTask`) — the scheduler (admit / rebase / land / suffix-invalidate / retry / kill) is unchanged. The cross-repo assembled verify (§14) runs the pipeline per repo, AND-combined; group orphan-recovery runs cache-OFF.

The authoritative spec is `docs/design/phase-7.5-design.md` (including §13, the post-ship deviations — read it before relying on the wire formats below). Two new PM tables back this: `verify_cache` (migration `0015`) and a nullable JSON `merge_attempts.steps` column (migration `0016`).

### 16.1 Configuring the verify DAG

`settings.integrator.verify_steps` is an array of step objects:

| Field              | Type        | Default                              | Notes                                                                                                                                                                        |
| ------------------ | ----------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | string      | (required)                           | Unique step id within the array. Cited by `depends_on` and by the cache key / timeline.                                                                                      |
| `command`          | string      | (required)                           | Shell command line, run as `spawn(command, { shell: true, cwd: worktreePath })`. Exit 0 = pass.                                                                              |
| `depends_on`       | string[]    | `[]`                                 | Predecessor step ids. This step only starts once every predecessor has **passed**. Roots (empty `depends_on`) form the first wave.                                           |
| `cache_key_inputs` | string[]    | `[]`                                 | Operator-declared out-of-tree inputs whose change should invalidate this step's cached verdict (toolchain version, lockfile hash, env marker). See §16.2 — **load-bearing.** |
| `timeout_sec`      | integer ≥ 1 | (falls back to `verify_timeout_sec`) | Per-step timeout. The step's process is killed (SIGTERM then SIGKILL) past this bound and the timeout is a real `fail` verdict.                                              |

**Validation (config-time → 400).** The `PATCH /projects/{id}` route validates `verify_steps` and rejects with `400 VALIDATION_ERROR` on:

- **Duplicate ids** — every `id` must be distinct.
- **Dangling `depends_on`** — every `depends_on` entry must resolve to a real `id` in the same array.
- **Cycles** — the `depends_on` graph must be acyclic (checked via Kahn's topological sort, which also catches a self-loop).

An **empty/absent** array is valid — it falls back to a single synthetic `verify` step running `verify_command` (the exact 7.2/7.3/7.4 behavior). A **non-empty** `verify_steps` makes `verify_command` optional (a steps-only project with `worktree_root` is valid without `verify_command`); the integrator re-validates the DAG on startup and exits with code 2 on a bad config.

**Sample multi-step PATCH body** (a cheap-first `format → {lint, typecheck} → unit` DAG; `lint` and `typecheck` run in parallel after `format`, `unit` only after both pass):

```json
{
  "settings": {
    "integrator": {
      "enabled": true,
      "worktree_root": "/srv/game_one/integrators/main",
      "verify_steps": [
        { "id": "format", "command": "cargo fmt --check", "cache_key_inputs": ["rustc-1.81.0"] },
        {
          "id": "lint",
          "command": "cargo clippy --workspace -- -D warnings",
          "depends_on": ["format"],
          "cache_key_inputs": ["rustc-1.81.0"]
        },
        {
          "id": "typecheck",
          "command": "cargo check --workspace",
          "depends_on": ["format"],
          "cache_key_inputs": ["rustc-1.81.0"]
        },
        {
          "id": "unit",
          "command": "cargo test --workspace",
          "depends_on": ["lint", "typecheck"],
          "cache_key_inputs": ["rustc-1.81.0", "pnpm-lock:sha256:abcd"],
          "timeout_sec": 900
        }
      ]
    }
  }
}
```

(With `verify_steps` set, `verify_command` is optional. To keep the legacy single-command behavior, omit `verify_steps` and keep `verify_command` — see §4.3.)

### 16.2 Enabling and adopting the cache — the shadow → on discipline

**The cache key.** A cache row is valid for a step **iff** the strict 5-tuple `(project_id, resource, tree_sha, step_id, step_config_sha)` matches exactly — **no fuzzy match, no nearest-neighbor.**

- `tree_sha` is **content-addressed** — the git _tree_ SHA of the rebased member (`resolveRef("<commit>^{tree}")`, NOT the commit SHA, which carries a committer timestamp and would dead-cache). Any one-byte source change → a different tree → a MISS. This is git's own invariant, not ours.
- `step_config_sha = sha256(JSON.stringify({ command, cache_key_inputs: sorted }))` — the fingerprint of everything else that affects the verdict. Change the command or a declared input → a MISS. (`depends_on`, `timeout_sec`, and `id` are deliberately **not** in this hash.)
- There is **no TTL** — a content-addressed row is correct forever for its exact key, so nothing goes stale (see §16.4 for the manual cleanup escape hatch).

**The kill-switch + the three modes.** `cache_enabled` (default `false`) is the master switch. When `cache_enabled: true`, `cache_mode` governs how the cache is used:

| `cache_mode` | Lookup?            | On HIT                                                                                                                                                      | On MISS                       | Latency win?                                  |
| ------------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | --------------------------------------------- |
| `off`        | no                 | — (never looks up)                                                                                                                                          | run the step, no record       | none (inert — same as `cache_enabled: false`) |
| `on`         | yes                | **skip the run**, reuse the cached verdict                                                                                                                  | run the step, then **record** | yes (a hit skips the run)                     |
| `shadow`     | yes (compare only) | **run the step anyway**, compare the real verdict to the cached one, emit `verify.cache_mismatch` on a discrepancy, **always use the REAL verdict**, record | run the step, then **record** | none (shadow always runs — that is the point) |

**The adoption procedure (load-bearing — follow it in order):**

1. **Declare `cache_key_inputs` honestly, per step.** List every out-of-tree input whose change should invalidate that step's verdict: the toolchain version (`"rustc-1.81.0"`), the relevant lockfile hash (`"pnpm-lock:sha256:…"`), any environment marker (`"ci-image:2026-05"`). The `tree_sha` already captures every _in-tree_ dependency for free; `cache_key_inputs` is how you capture the _out-of-tree_ ones. **This is the irreducible operator responsibility — the system cannot know about an input you do not declare.**
2. **Set `cache_enabled: true` and `cache_mode: "shadow"`** (via `PATCH /projects/{id}`). Shadow runs every step for real — zero latency win — but compares each verdict against any cached row.
3. **Run shadow over a representative window** (a span that exercises your real change mix). Watch for `verify.cache_mismatch` — the **SSE event / dashboard banner**, NOT the metric (see §16.3 — the `cache_mismatches` metric is hardcoded 0).
4. **Zero mismatches over the window → flip `cache_mode: "on"`.** Now hits skip the run and you cash in the latency. A clean shadow window is your evidence that the declared key is correct.
5. **Keep `cache_enabled` as the kill-switch.** If a correctness concern ever surfaces in production, set `cache_enabled: false` for an instant, zero-risk revert (the integrator re-reads settings on its next pass and the cache goes inert).

> **The honest limitation — read this before trusting `on`.** In `cache_mode: on`, the cache is _exactly as correct as the operator's declared `cache_key_inputs`._ The `tree_sha` captures every in-tree dependency, and `step_config_sha` captures every input you **declared** — but a step whose verdict depends on an **undeclared** out-of-tree input (a global env var, an installed binary, an ambient service version you did not list) **can false-pass on a stale cache.** There is no way for the system to know about an undeclared dependency — that knowledge lives only in your head. The system does **not** claim to be structurally safe under arbitrary undeclared inputs. Its answer is the shadow mode: **run in shadow first, and any undeclared-input gap manifests as a `verify.cache_mismatch` before you flip to `on`.** Declare your inputs, prove it with shadow, then trust. Honest declaration is the part the system cannot do for you.

> **game_one: an input `tree_sha` cannot capture — commit HISTORY.** The evidence-size gate (`tools/check_blob_budget.py`, both `pm-verify.bat` files, A3 AM6) grades every commit in `merge-base(base, HEAD)..HEAD`, so its verdict depends on the commit range and on the live base ref, not on the tree: a candidate that adds a 70 KB blob and deletes it again has the same tree as one that never added it. No `cache_key_inputs` value can declare that. State as of 2026-10-03: `cache_enabled: false`, `cache_mode: "off"`, `verify_steps: []` (single `verify_command`), so nothing is cached and the gate always runs. `verify_steps` has no per-step cache opt-out; before enabling the cache, split the gate into its own step and keep that step out of `on` (shadow cannot reveal this gap — the same tree yields the same verdict until a range differs).

### 16.3 Reading the new observability

The train dashboard gains a **verify / cache block** (cache-hit-rate, time-saved, per-step pass rates) and the **per-request timeline** (`GET /api/v1/merge-requests/{id}/timeline`) gains per-step rows. A debug **`GET /api/v1/projects/{projectId}/verify-cache`** lists cache rows for inspection — filterable by `?resource=&step_id=&result=&page=&perPage=`, readable by **any authenticated user** (the same auth level as the metrics GET; not admin-only, not integrator-only).

**Pin the wire-format reality — the casing differs by surface, deliberately:**

- **`metrics.verify` is SNAKE_CASE.** The on-read metrics bundle (`GET .../train/metrics`) ships the `verify` sub-block as:

  ```json
  {
    "verify": {
      "cache_enabled": true,
      "cache_mode": "on",
      "cache_hit_rate": { "ratio": 0.62, "hits": 124, "lookups": 200 },
      "time_saved_ms": 845000,
      "per_step": [
        {
          "step_id": "lint",
          "runs": 40,
          "cached": 60,
          "pass_rate": 0.95,
          "avg_duration_ms": 4200,
          "fail_count": 2
        }
      ],
      "cache_mismatches": 0
    }
  }
  ```

- **`timeline.steps[]` is CAMELCASE.** The per-request timeline ships each step record (round-tripped from `merge_attempts.steps`) as:

  ```json
  {
    "steps": [
      {
        "stepId": "lint",
        "outcome": "pass",
        "cached": true,
        "durationMs": 0,
        "treeSha": "a1b2c3…",
        "stepConfigSha": "ff00…",
        "logUrl": "file:///…/attempt.log"
      }
    ]
  }
  ```

Do not conflate the two: `metrics.verify.per_step[].step_id` (snake) vs `timeline.steps[].stepId` (camel) is the same field name in two intentionally different casings.

> **`cache_mismatches` in the metrics bundle is HARDCODED 0.** The shadow mismatch is a non-persisted SSE relay (`verify.cache_mismatch`), so the on-read metric — which derives every other field from durable rows — has nothing to count and always reports `0`. **The live shadow-mismatch signal is ONLY the `verify.cache_mismatch` SSE event (the dashboard banner).** When you validate a shadow window (§16.2 step 3), you watch the SSE event / dashboard banner, **not** the `cache_mismatches` metric.

### 16.4 Failure and operational notes

- **Cache I/O is best-effort and never fatal.** A cache lookup that throws is treated as a **MISS** (the step just runs); a record/emit that throws logs a warning and continues. Cache I/O **never fails a member and never blocks a land** — the worst case is a missed cache hit, i.e. a re-run.
- **The kill-switch is the instant revert.** `cache_enabled: false` makes the cache inert on the integrator's next settings read — no restart needed, zero risk.
- **Per-step fail-fast.** A cheap-step failure short-circuits the pipeline: later steps never start and are **absent from the timeline** (the timeline shows only the steps that actually ran up to and including the failing one). The member rejects citing the specific step that failed.
- **A hung step is bounded by `timeout_sec`** (falling back to `verify_timeout_sec`). A timed-out step is a real `fail` verdict and **is** cacheable — a tree+step that deterministically times out should not be re-run on every encounter.
- **A DAG cycle is rejected at config-time** (`400`) — you cannot save a cyclic `verify_steps`; the integrator also re-checks defensively and fails the pipeline if a cycle somehow reaches it.
- **Orphan-recovery runs cache-OFF.** The R1 roll-forward verify (§14.5) runs the pipeline with no cache context — zero false-pass risk on the recovery gate.
- **No TTL / manual cleanup.** Content-addressed rows never go stale, so there is no automatic eviction. If the `verify_cache` table ever grows large, the operator's escape hatch is a manual age-based delete:

  ```sql
  DELETE FROM verify_cache WHERE created_at < '2026-01-01T00:00:00.000Z';
  ```

  (The debug GET in §16.3 shows the current rows for sizing.)

---

## 17. Runbooks (agent quick-reference)

Terse, copy-paste procedures. `{id}` = a merge_request ULID; `{pid}` = project ULID. Auth: a logged-in admin can run the `fetch` snippets from the dashboard tab's devtools console (rides the session cookie); otherwise send `Authorization: Bearer <admin-token>`.

### 17.1 Clear a stale / hand-landed queued request

Symptom: a `queued` (or `integrating`) request whose content is already on `main` (landed out-of-band), or that must not be picked up. The integrator's `ai_agent` identity **cannot** kill it (`cancel` is submitter-or-admin → 403). Two paths:

- **Submitter agent** (session under the request's `submittedBy`): `pm_cancel_merge_request({ id })`.
- **Admin** (no submitter session): force-cancel — works on `queued` AND `integrating`.
  - Dashboard: `/projects/{pid}/train/audit` → **Force-cancel…** → paste id + reason.
  - Or console:
    ```js
    for (const id of ["{id1}", "{id2}"]) {
      const r = await fetch(`/api/v1/merge-requests/${id}/force-cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          reason: "content hand-landed out-of-band; clearing stale queued entry",
        }),
      });
      console.log(id, r.status, await r.text());
    }
    ```
  - Result: `status: "abandoned"`, one `force_cancel` audit row. Do NOT use force-reject/force-land here — both are `integrating`-only (→ 409 on a queued request).

Note: the daemon will not re-apply an already-landed request — at land it detects the rebased tree == live `main` and records a no-op land (§9). Abandoning is still preferred so the queue reflects reality.

### 17.2 First daemon bring-up

The "submit and walk away" contract requires a running integrator — PM never spawns builds. One process per `(project, resource)` lane.

1. Project config (admin, once): `PATCH /api/v1/projects/{pid}` with `gitRepoUrl` (top-level) + `settings.integrator` = `{ enabled: true, verify_command, worktree_root }` (see §4).
2. Need a PM `ai_agent` token (NOT a human token) for the integrator.
3. Build + run on the integrator host:
   ```bash
   pnpm install && pnpm --filter @urtela/pm-integrator build
   PM_API_TOKEN=<ai_agent token> \
   node packages/integrator-ref/dist/index.js --project {pid} --resource main --pm-url http://<pm-host>:3000
   ```
4. Verify: submit a test merge request, watch `GET /api/v1/events?project_id={pid}` for `merge.request.queued → .integrating → merge.attempt.* → merge.request.landed`, and confirm a `landed_sha` git_ref on the linked task.

### 17.3 Cross-repo changes MUST be grouped

A change spanning linked inner+outer repos must be submitted as ONE group, never two bare `pm_request_merge` calls. Ungrouped pairs defeat atomicity and can land a regressing outer gitlink. Worker: submit each repo's request, then bind with `pm_request_merge_group`; watch with `pm_get_merge_group`. The integrator lands the group inner-first-then-outer under one lane lock (§14).

---

## 18. Intelligent conflict resolution (Phase 7.6)

Phase 7.6 lets the train **attempt to resolve a textual rebase conflict for you** before kicking the change back to a human. When the integrator rebases a request onto live `main` and hits a textual conflict, instead of rejecting straight back to the worker it may — behind an opt-in flag — spawn a **bounded headless resolver** (a `claude -p` session in an isolated worktree) to reconcile the two intents, run the **real verify gate** on the result, and resubmit it as a **linked new merge request** (tagged `resolved_from = <originalId>`). If the resolver can't produce a clean, verify-passing tree within its budget, the conflict is handed back along an **escalation ladder** (origin author → human). No proven work is ever discarded — the original commit stays intact — and `main` is only ever advanced by the normal verify-gated land path.

This is **opt-in**. With `settings.integrator.resolver.enabled = false` (the default) the train is **byte-identical to 7.5**: a conflict rejects exactly as before, zero resolution rows are written, zero resolution events fire. This section is the operator-facing summary; the authoritative spec is `docs/design/phase-7.6-design.md`, and the **in-session resolver loop** follow-up (Phase 7.6.1 — the agent owns verification, a status sentinel, and a periodic reclaim sweep; see §18.7) is specified in `docs/design/phase-7.6.1-resolver-in-session-loop.md`.

Backing PM state (migration `0017`): a new `merge_resolutions` table (one row per resolution attempt — `state` transitions through `pending → resolving → resolved | escalated | failed`) and a nullable `merge_requests.resolved_from` lineage column. Like the 7.2 batch state, the integrator owns in-flight resolution scheduling in memory; `merge_resolutions` is the durable record, not the scheduler.

### 18.1 Configuring the resolver

Stored under `projects.settings.integrator.resolver` (snake_case, a sibling of `verify_steps` / `slo`). Canonical Zod-3 in `@pm/shared`; route-local Zod-4 mirror (the established split).

| Field             | Type        | Default | Notes                                                                                                                                                                                                                                          |
| ----------------- | ----------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`         | boolean     | `false` | Master kill-switch. `false` ⇒ inert; a conflict rejects exactly as in 7.5. See §18.2.                                                                                                                                                          |
| `max_concurrent`  | integer ≥ 1 | `1`     | Size of the resolver pool — number of resolutions running at once. Separate from the verify worktree pool. See §18.3.                                                                                                                          |
| `time_budget_sec` | number > 0  | `3600`  | Wall-clock cap on the **whole resolution session** (SIGTERM then SIGKILL). In 7.6.1 the agent runs the full verify loop in-session, so this bounds resolve→verify→fix end-to-end, not a single agent turn. Exceeding ⇒ escalate. See §18.3.    |
| `token_budget`    | number > 0  | (none)  | Optional model-token cap passed to the headless session. Exceeding ⇒ escalate. **Absent ⇒ unlimited** (no token cap).                                                                                                                          |
| `command`         | string      | (none)  | Optional override for how the headless agent is invoked. Default is `claude -p` against the resolver worktree. Lets operators swap the resolver binary.                                                                                        |
| `prompt`          | string      | (none)  | Optional override for the reconcile instruction the headless resolver receives. **Absent ⇒ the built-in default.** The `{files}` and `{verify_command}` placeholders are substituted at run time (a custom prompt may use them, or omit them). |

These are the resolver fields. An **absent/empty** `resolver` block is treated as `{ enabled: false, max_concurrent: 1, time_budget_sec: 3600 }` (the inner defaults fire). Configure it in one of two ways:

- **The web UI (recommended).** An admin-gated **enable toggle** sits on the train dashboard's Conflict Resolution section, and a full **settings page** lives at **`/projects/{id}/settings/conflict-resolution`** (sidebar → _Conflict Resolution_). The page exposes `enabled`, `max_concurrent`, `time_budget_sec`, `token_budget` (with an **"Unlimited"** checkbox = no cap), and the **editable prompt** (the built-in default is shown as the placeholder; the `{files}`/`{verify_command}` placeholders are documented inline). A **"Revert to defaults"** button resets the tuning knobs + prompt to the built-in defaults **without** changing `enabled`. The built-in defaults (including the default prompt) are served by `GET /api/v1/resolver/defaults` (any authenticated user).
- **`PATCH /api/v1/projects/{id}`** directly, under `settings.integrator.resolver` — there is **no env var or CLI flag** (config lives on the project, exactly like the 7.5 cache):

```json
{
  "settings": {
    "integrator": {
      "enabled": true,
      "verify_command": "cargo build --workspace && cargo test --workspace",
      "worktree_root": "/srv/game_one/integrators/main",
      "resolver": {
        "enabled": true,
        "max_concurrent": 1,
        "time_budget_sec": 3600
      }
    }
  }
}
```

The `PATCH /projects/{id}` route validates this with the Zod schema (`max_concurrent ≥ 1`, `time_budget_sec > 0`); an invalid config returns 400.

### 18.2 The kill-switch (default-off = inert)

`resolver.enabled` is the master switch, and its default is **`false`**. With it off, a `RebaseConflict` categorizes and rejects **exactly as in 7.5** — every 7.6 code path is skipped: **zero `merge_resolutions` rows are written, zero `merge.resolution.*` events fire**. This is the prime backward-compatibility guarantee, and it is what lets the engine ship dark.

- **Enable** by flipping the **dashboard toggle** (or the settings page, §18.1), or by `PATCH`ing `settings.integrator.resolver.enabled = true`. The integrator re-reads settings on its next pass.
- **Instant revert:** flip `enabled` back to `false` (toggle or `PATCH`). The next conflict rejects the plain 7.5 way again. No restart, no risk.

### 18.3 Budget + cost controls

A resolution is a single **in-session loop** (Phase 7.6.1): the agent resolves, runs the full verify itself, and iterates fix→verify to a green suite **within one session**, bounded by the whole-session budget — there is **no daemon-side retry loop**. Three controls bound its cost:

- **`time_budget_sec`** (default `3600`) — the wall-clock cap on the **whole resolution session** (the in-session resolve→verify→fix loop, not a single agent turn). When it's exceeded the session is killed (SIGTERM, then SIGKILL after a grace period) and the resolution **escalates** to the author. A resolution is never allowed to run unbounded. **Size it generously** — at least a few times your verify duration, since the agent runs the full verify in-session (possibly more than once).
- **`token_budget`** (optional) — a model-token cap passed to the headless session. Exceeding it likewise escalates.
- **`max_concurrent`** (default `1`) — the size of the **resolver pool**: how many resolutions run at once. Each slot is **an isolated worktree _plus_ a spawned headless Claude session**, so size it against **CPU/RAM _and_ API cost**, not just disk — every concurrent slot is another live model session.

> **The honest cost reality.** Each resolution spawns a **real headless Claude session** that consumes wall-clock and tokens **whether it succeeds or not** — a failed resolution still cost you a full agent run before it escalated. This is a genuine, metered cost, not free retry. **Start at `max_concurrent: 1`** and raise it only once you've watched the resolution metrics (§18.5) and decided the auto-resolve success rate justifies the spend.

### 18.4 The escalation ladder

A conflict travels down this ladder, stopping at the first rung that lands it:

1. **Auto-resolve.** The resolver reconciles the conflict in an isolated worktree and — in the 7.6.1 in-session loop — **the agent runs the full verify itself**, iterating fix→verify until the suite is green, then declares completion via the status sentinel. The daemon no longer runs its own verify gate; it commits the agent's declared-green tree and resubmits it as a **new** merge request (`resolved_from = origin.id`, `task_id` copied from the origin). That resolved request **rides the train and passes the REAL verify gate again** before it can land — the **train re-verify is the SOLE landing gate** (the agent's in-session verify is the agent's own loop discipline, not the authority). On a clean pass it lands; `merge_resolutions.state = resolved`.
2. **Author handback.** If the resolver can't produce a clean, verify-passing tree — the agent reports it's still conflicted, verify fails, or the time/token budget is exceeded — the conflict is handed **back to the origin author**. A `merge_rejection` comment is posted on the origin task carrying the **conflicting files**, the **verify verdict or budget reason**, and an explicit note that **auto-resolution was attempted and the original commit is intact — fix forward, don't redo**. The state is `escalated` (or `failed` for an infra error), `escalation_target = author`.
3. **Human.** If the author can't resolve it either, normal human escalation applies — no new machinery, just an unresolved task with a clear trail.

At no rung is work discarded: the origin request still holds the author's commit, and "redo the task from scratch" is never a path.

### 18.5 What operators see

- **Per-request timeline (lineage chain).** The timeline (`GET /api/v1/merge-requests/{id}/timeline`) renders the lineage `origin (rejected conflict) → resolution attempt (state) → resolved request (its own land timeline)`; the resolved request back-links to its origin via `resolved_from`. A resolution in `resolving` shows up as **in-flight composition** on the train dashboard, so a long-running resolver is visible rather than mysterious latency.
- **Dashboard metrics sub-block.** The on-read metrics bundle (`GET .../train/metrics`) gains a `resolution` sub-block (snake_case, inert — `attempts: 0`, ratios `null` — when the resolver is off):

  ```json
  {
    "resolution": {
      "attempts": 12,
      "auto_resolve_success_rate": { "ratio": 0.58, "resolved_and_landed": 7, "attempts": 12 },
      "escalation_rate": { "ratio": 0.42, "escalated": 5, "attempts": 12 },
      "mean_wall_clock_ms": 184000,
      "mean_session_sec": 184,
      "reclaimed_count": 1,
      "budget_utilization": { "ratio": 0.05, "mean_consumed_sec": 184, "budget_sec": 3600 }
    }
  }
  ```

- **Five SSE events** (relayed like the existing `merge.*` frames): `merge.resolution.pending`, `merge.resolution.started`, `merge.resolution.succeeded`, `merge.resolution.escalated`, `merge.resolution.failed`. Each is tagged with `origin_request_id` and `resolution_id` (and, on success, `resolved_request_id`).
- **Inspection APIs** (any authenticated user — debug + dashboard): `GET /api/v1/projects/{projectId}/merge-resolutions` (list) and `GET /api/v1/merge-resolutions/{id}` (single detail). The integrator-driven writes (`POST .../merge-resolutions`, `.../{id}/start`, `.../{id}/resolved`, `.../{id}/escalate`) are `ai_agent`-only and HTTP-only — there are **no new worker MCP tools** (the resolver is integrator machinery, like the 7.4/7.5 channels).

### 18.6 Failure + operational notes

- **Off = inert.** `resolver.enabled = false` ⇒ a conflict rejects the plain 7.5 way; no rows, no events (§18.2).
- **Infra failures escalate, tagged `failed`.** A resolver worktree build failure, a headless-agent spawn failure, or a missing `command` resolves the attempt as **`failed`** and escalates to the author. The origin was already rejected, so there is no `main` impact.
- **"Too hard" escalates, tagged `escalated`.** The agent runs but its output is still conflicted, the verify fails, or the time/token budget is exceeded → **`escalated` → author** (an honest "too hard"). Work intact.
- **No recursion.** If a **resolved** request conflicts or fails verify **again** on the train, it takes the **normal** reject path — the resolver does **not** re-engage (one-attempt rule, enforced by `resolved_from != null`). It goes to the author like any other rejection.
- **The lane is never held across a resolution.** The lane lock is released at the conflict seam **before** any resolution begins (it maps to the existing `releaseLock` call), so a multi-minute resolver session never stalls the train. A PM I/O throw mid-resolution is best-effort: log + escalate; it **never blocks the lane**. Two integrators on the same lane don't double-run a resolution — it's keyed by the `merge_resolutions` row.
- **Stranded `resolving` rows are reclaimed (7.6.1).** If the integrator **crashes mid-resolution**, the `merge_resolutions` row is stranded in `resolving`. **No work is lost** (the origin commit is intact and `main` is untouched), and the periodic **reclaim sweep** (§18.7) now recovers it: past the deadline (`attempt_started_at + time_budget_sec + grace`) it reconciles-or-escalates the row, closing the v1 dangling-`resolving` gap. An operator can still spot live `resolving` rows via `GET .../merge-resolutions`.
- **The honest limitation.** Verify is the **only** arbiter — the resolver's self-asserted confidence never gates a land (the train re-verify is the sole landing gate). In 7.6.1 the agent **iterates resolve→verify→fix in-session** (no longer strictly one-shot), still bounded by the whole-session budget and still a single resubmission; resolution remains **conflict-only** (semantic verify failures and cross-repo group conflicts are out of scope; group conflicts stay on the 7.3 reject/incident path). The prime invariant holds: **`main` is only ever advanced by the normal verify-gated land path** — the resolver only ever _submits a request_, never pushes `main` itself.

### 18.7 In-session resolver loop (Phase 7.6.1)

7.6.1 moves verification **into the resolver session** and adds a recovery sweep, without changing the train's land gate. Spec: `docs/design/phase-7.6.1-resolver-in-session-loop.md`.

- **The agent owns verification.** Within its single bounded session the headless agent reconciles the conflict, **runs the full verify itself**, and iterates `resolve → verify → fix` until the **whole suite is green**, then declares completion. The daemon **dropped its own verify gate** — it no longer runs a pre-filter verify on the resolved tree; it commits the agent's declared-green tree and resubmits.
- **Status sentinel.** The agent signals its terminal state by writing a JSON file at `PM_RESOLUTION_STATUS_PATH` (injected into the agent env; the path lives **outside** the git worktree so it never registers as a tree change): `{"status":"complete"}` ⇒ the agent verified green in-session; `{"status":"give_up","reason":...}` ⇒ it needs an author decision. An **absent / unparseable / residual-marker** sentinel ⇒ the daemon treats it as `incomplete` and **escalates** (`complete` is never inferred from a clean tree).
- **The train re-verify is the SOLE landing gate.** The resubmitted resolution request re-enters the train and **passes the real verify gate against live `main`** before it can land. The agent's in-session verify is its own loop discipline, never the land authority — so an agent that wrongly declares `complete` simply fails the train re-verify and rejects/escalates; `main` is never at risk.
- **Budget sizing.** Because the agent runs the full verify in-session (possibly more than once), `time_budget_sec` now bounds the **whole session** and its default was raised **600 → 3600**. Size it **at least a few times your verify duration** — a budget shorter than one verify run guarantees a timeout-escalate.
- **The reclaim sweep.** A periodic sweep (`reclaim-resolutions.ts`, wired into `runBatchLoop`, gated on `resolver.enabled`) recovers rows stranded in `resolving` (session died/timed out after `pending → resolving` but before a terminal outcome). A row is eligible only **past its deadline** — `attempt_started_at + time_budget_sec + grace`, where `grace = max(120s, 0.25 × budget)` — so a still-live session is never reclaimed out from under itself. Past the deadline it **reconciles-or-escalates**: if a resubmission with `resolved_from = origin` exists, the session DID produce landable work (only the `resolved` write failed) ⇒ mark the row **resolved** (never escalate — that would lie to the author); otherwise the session died with nothing produced ⇒ **escalate `failed` → author** with reason `session_died_or_timeout` + a best-effort `merge_rejection` comment. The sweep is non-fatal (a `409` from a raced terminal write counts as handled; list failures return zeroes; it never throws).
- **New metrics keys** (in the `resolution` sub-block, §18.5): **`mean_session_sec`** — the seconds view of `mean_wall_clock_ms` (the whole `attempt_started_at → attempt_ended_at` resolving-session span, **not** the agent's runtime); **`reclaimed_count`** — the count of rows the reclaim sweep **escalated** (`session_died_or_timeout`). Sweep-**reconciled** rows write no marker (they land work and are counted in `auto_resolve_success_rate`), so they are intentionally **not** counted in `reclaimed_count` — an honest under-count of "sweep activity," documented rather than over-claimed.

---

## 19. Wake daemon deployment (Campaign C2)

The **wake daemon** (`@urtela/pm-wake-daemon`, bin `pm-wake-daemon`) closes the last gap in the escalation channel's reply-delivery story. When a human (or another worker) replies to an escalation a worker raised, that reply has to reach the worker. Three surfacing paths cover the cases:

- **Piggyback envelope** — an active in-session worker has a `:mailbox_with_mail:` unread-replies envelope appended to any `pm_*` MCP tool response (opportunistic, best-effort).
- **`pm_check_messages`** — an explicit drain: the worker pulls undelivered replies and marks them delivered.
- **The wake daemon** — the **structural guarantee** for the case the other two cannot reach: a **dormant or ended worker** (a walk-away session that already exited). The daemon polls undelivered replies on the worker's behalf and **spawns a fresh client worker turn** (default `claude -p`) seeded with the reply so the worker reads the thread and acts, then advances the delivery cursor.

### 19.1 What it is

One process per **machine**, watching the local worker key(s). It is NOT a merge-train component — it is the escalation channel's delivery agent. Each poll tick, per watched `(workerKey[, projectId])`:

1. `GET /api/v1/escalations/undelivered?worker_key=K[&project_id=P]` → `{ escalation, unreadMessages, unreadCount }[]`.
2. Process oldest-unread-first, subject to guards (in-flight, already-woke-for-this-maxSeq, min-wake cooldown, a concurrency semaphore, a per-escalation give-up park).
3. Spawn a worker turn with the reply on stdin, bounded by `timeBudgetSec` (SIGTERM→SIGKILL).
4. On a clean bounded exit (exit 0): `POST /api/v1/escalations/{id}/mark-delivered { workerKey, uptoSeq }`.
5. On timeout / spawn error / non-zero exit: do NOT mark-delivered (it re-wakes after the cooldown) and increment the give-up counter; a parked escalation un-parks when a new reply advances its unread maxSeq.

### 19.2 Install and run

A single worker is zero-config — its worker key plus a PM API token:

```bash
PM_WORKER_KEY=worker-1 PM_API_TOKEN=<ai_agent token> pm-wake-daemon
```

A multi-worker host watches keys explicitly (repeatable `--watch <key>[:<projectId>]`) or via a JSON config:

```bash
pm-wake-daemon --watch worker-1 --watch worker-2:01PROJECT…
# or
pm-wake-daemon --config wake.json   # { "watch": [ { "workerKey": "w1" }, { "workerKey": "w2", "projectId": "…" } ] }
```

Key knobs (`PM_API_URL`/`--pm-url`, `--poll-interval-sec`, `PM_WAKE_WORKER_COMMAND`, `PM_WAKE_PROMPT`, `PM_LOG_LEVEL`); fixed P2 defaults are `timeBudgetSec` 900, serial wakes, a 60s min-wake cooldown, give-up after 5 consecutive failures. Exit code 2 = config error (no token / no watch entry — do NOT restart); exit 1 = unexpected runtime error. **The package README is authoritative** for the full flag/env matrix and the give-up-park rationale.

### 19.3 systemd

Mirror the integrator's `EnvironmentFile` idiom (§11) — the env file holds `PM_API_TOKEN` and `PM_WORKER_KEY`:

```ini
[Unit]
Description=PM wake daemon (game_one host)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/project-management
EnvironmentFile=/etc/pm/wake-daemon.env   # holds PM_API_TOKEN=... and PM_WORKER_KEY=... (or use --watch)
ExecStart=/usr/bin/pm-wake-daemon --pm-url http://localhost:3000
Restart=on-failure
RestartPreventExitStatus=2   # exit code 2 = config error: do NOT restart, fix config

[Install]
WantedBy=multi-user.target
```

`RestartPreventExitStatus=2` honors the daemon's config-error exit code, exactly as for the integrator.

### 19.4 Bundle

The game_one distribute bundle ships `pm-wake-daemon` as a bundled artifact (a separate repo — **not edited from here**), alongside the per-worker `PM_POOL_*` / `PM_WORKER_KEY` it already emits. Deploy one daemon per machine watching that machine's local worker key(s).

## 20. Responder daemon deployment (Campaign C3)

The **responder daemon** (`@urtela/pm-responder`, bin `pm-responder`) is the **autonomous answerer** — the PM-side mirror of the C2 wake daemon. Where the wake daemon delivers a reply *to* a dormant client worker, the responder *generates* the reply: it claims open escalations on the watched platform project and **answers/diagnoses** them with a bounded headless `claude` session. It is **answer/diagnose-ONLY** (a **read-only PM-repo diagnosis** — no code mutation; a code-fixing responder is parked). This **closes the C1→C3→C2 chain**: a client raises (C1) → the responder acknowledges + answers (C3) → the diagnosis surfaces as an undelivered directed reply the origin auto-notices and drains (C2).

### 20.1 What it is

One process per **watched platform project** (NOT a merge-train component). Each poll tick, per watched project:

1. `GET /api/v1/projects/{id}/escalations?status=open` → the open threads.
2. Seed the no-recursion candidate set: `holderId == null`, `status === "open"`, `authorId !== selfId`, `originRepo` NOT in `PM_RESPONDER_EXCLUDE_ORIGIN_REPOS`. Oldest-first.
3. Under a `maxConcurrent` semaphore + a sliding-window spawn-rate budget, **acknowledge** (claim) each — the **C1 one-active-responder gate** (a 403 = another responder beat it; skipped silently).
4. Spawn a bounded `claude` session in the PM repo (`timeBudgetSec`, SIGTERM→SIGKILL) that writes a **4-state status sentinel** (`PM_RESPONDER_STATUS_PATH`, outside any git tree): `answered{answer}` / `needs_human` / `give_up` / `error`.
5. Route the outcome by `mode`: an `answered` outcome at `on` (non-high) POSTs `/answer` (the diagnosis is the directed reply the origin auto-notices via C2); `needs_human`/`give_up`/`error` POST `/escalate-to-human` (→ the C2 P5 Discord needs-human bridge) so **no proven work is discarded**.
6. A **reclaim sweep** recovers escalations stranded `acknowledged` under a dead session (stale past `updatedAt + timeBudgetSec + reclaimGraceSec`, poison-capped at `maxReclaimAttempts`).

**No-recursion is structural** — the responder mints no escalation (its only writes are `answer`→answered and `escalate-to-human`→needs_human, neither creating a thread), so a responder answer can never spawn a thread it would re-pick. `excludeOriginRepos` is the belt-and-suspenders for a co-located self-hosted PM repo.

### 20.2 Install and run

A single watched project needs a PM **ai_agent** token + the project id. **It ships OFF** (`enabled` default `false`) — you must flip it on explicitly:

```bash
PM_API_TOKEN=<ai_agent token> PM_PROJECT_ID=01PROJECT… PM_RESPONDER_ENABLED=true pm-responder
# or pass the project explicitly (repeatable):
pm-responder --project 01PROJECT…
```

Env / flags:

| Var | Default | Meaning |
| --- | --- | --- |
| `PM_API_URL` / `--pm-url` | `http://localhost:3000` | PM API base URL |
| `PM_API_TOKEN` | (required) | An **ai_agent** token (resolves `selfId` once at startup) |
| `PM_PROJECT_ID` / `--project` | (required) | Watched project (repeatable `--project`; **watch-all is rejected** — the responder claims work) |
| `PM_RESPONDER_ENABLED` | `false` | Kill-switch (`1/true/yes/on`). **Ships OFF.** |
| `PM_RESPONDER_MODE` | `shadow` | `off` (silent) / `shadow` (draft → human approval) / `on` (auto-send routine; high-severity still → approval) |
| `PM_RESPONDER_COMMAND` | `claude -p` | Headless answering command |
| `PM_RESPONDER_REPO_CWD` | `process.cwd()` | The PM-repo checkout the session runs in |
| `PM_RESPONDER_LOGS_DIR` | `<tmp>/pm-responder-logs` | Status sentinels + logs — **MUST live OUTSIDE any git tree** |
| `PM_RESPONDER_EXCLUDE_ORIGIN_REPOS` | (none) | Comma-separated origin repos to NEVER seed/reclaim (self-host belt-and-suspenders) |
| `PM_RESPONDER_RECLAIM_GRACE_SEC` | (default) | Reclaim staleness grace beyond `timeBudgetSec` |
| `PM_RESPONDER_MAX_RECLAIM_ATTEMPTS` | (default) | Per-process reclaim re-spawn cap before handing to a human |
| `PM_LOG_LEVEL` | `info` | Logging verbosity |

Exit code **2** = config error (missing token / no project — do NOT restart, fix config); exit **1** = unexpected runtime error. **The package README is authoritative** for the full flag/env matrix.

### 20.3 systemd

Mirror the integrator / wake-daemon `EnvironmentFile` idiom (§11, §19.3):

```ini
[Unit]
Description=PM responder daemon (platform project)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/project-management
EnvironmentFile=/etc/pm/responder.env   # PM_API_TOKEN=..., PM_PROJECT_ID=..., PM_RESPONDER_ENABLED=true, PM_RESPONDER_MODE=shadow
ExecStart=/usr/bin/pm-responder --pm-url http://localhost:3000
Restart=on-failure
RestartPreventExitStatus=2   # exit code 2 = config error: do NOT restart, fix config

[Install]
WantedBy=multi-user.target
```

`RestartPreventExitStatus=2` honors the config-error exit code, exactly as for the integrator and wake daemon.

### 20.4 The shadow → on discipline

The responder **ships OFF**. To bring it up: set `PM_RESPONDER_ENABLED=true` while leaving `PM_RESPONDER_MODE=shadow` — every drafted answer is routed to a human for approval (via the needs-human bridge) before it could reach a client. Observe the drafts; once they are trustworthy, graduate to `PM_RESPONDER_MODE=on` for auto-send. **A high-severity escalation ALWAYS routes to human approval even at `on`** — that boundary is permanent.

### 20.5 Bundle

The game_one distribute bundle ships `pm-responder` as a bundled artifact (a separate repo — **not edited from here**). Deploy one responder process per watched platform project.

### 20.6 Auto-implement land path (Campaign A1+A2)

Beyond answer/diagnose, the responder can **autonomously land a code fix** for a **bounded** escalation — gated by the responder config `auto_implement.enabled` (**default FALSE**; ships OFF, like the responder itself). When enabled, a clean **injection sniff-test** gates admission (suspicious/un-runnable → escalate-to-human, never spawn — fail-safe); a session that declares `implement{bounded}` runs in an **isolated worktree clone** (never `main`), and on a commit-cross-checked `branch_ready` the loop applies a **coarse path-prefix allowlist** (empty = whole PM repo), pushes `pm/escalation-<id>`, and **submits a task-less, `escalationId`-linked merge request over HTTP**. The **merge train lands it verify-gated** — a wrong diff is caught by verify and never lands (`main` structurally safe). On **land** the responder (as the escalation holder) posts the `landed_sha` summary back and resolves the escalation (the origin auto-notices via C2); on **reject** the escalation goes to `needs_human` with the reject reason and the branch is preserved. When the 7.6 conflict resolver reconciles a responder MR it propagates `escalationId` (alongside `resolvedFrom`) so the post-back still fires on the resolution's land. **Discipline:** bring up `auto_implement` only after the responder itself is trusted at `on`; it ships OFF and is additive (with it off, the responder is byte-identical to C3). Full description in `CLAUDE.md` (canonical).
