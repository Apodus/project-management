import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SimpleGit } from "simple-git";
import { createHeadTailCapture } from "./capture.js";
import { killTree } from "./kill-tree.js";
import type { Logger } from "./logger.js";
import { sweepUndeclaredNestedRepos } from "./nested-repo-sweep.js";
import { buildCleanArgs } from "./worktree.js";

async function pathExistsLocal(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// ─── Result types ─────────────────────────────────────────────────

export interface AlignSubmoduleResult {
  aligned: boolean;
  from: string | null;
  to: string | null;
}

export interface RebaseSuccess {
  ok: true;
  treeSha: string;
  /** See RebaseConflict.checkedOutSha. */
  checkedOutSha?: string;
}

export interface RebaseConflict {
  ok: false;
  conflictingFiles: string[];
  stderr: string;
  /**
   * The commit the submitted ref actually resolved to BEFORE the rebase — i.e.
   * the sha this attempt judged. OPTIONAL because a pinned-sha member's value is
   * simply the ref, and because no control flow may depend on it: this exists so
   * a reject NAMES the sha it read. The stale-local-branch defect (2026-08-22)
   * survived three client reports precisely because a rejection's only
   * observable was a diff-derived error message with no commit attached.
   */
  checkedOutSha?: string;
  /**
   * C4-P3c. Non-empty ONLY when `rebaseOnto` was called with
   * `rejectMergeCommits` and refused the range BEFORE rebasing because
   * `base..candidate` holds merge commits (full shas). `conflictingFiles` is
   * empty then and the worktree is untouched beyond the candidate checkout.
   * Callers that never pass the option never see it.
   */
  mergeCommits?: string[];
}

export type RebaseResult = RebaseSuccess | RebaseConflict;

export interface RebaseOptions {
  /** Refuse (do not rebase) a range containing merge commits. Default false. */
  rejectMergeCommits?: boolean;
}

/** How many shas a merge-commit rejection names before summarising the rest. */
const MERGE_COMMIT_REASON_SHAS = 5;

/**
 * The single wording of a merge-commit rejection (C4-P3c), shared by every
 * caller that turns `RebaseConflict.mergeCommits` into a request rejection.
 */
export function mergeCommitRejectionReason(mergeCommits: readonly string[]): string {
  const named = mergeCommits.slice(0, MERGE_COMMIT_REASON_SHAS).map((s) => s.slice(0, 12));
  const more = mergeCommits.length - named.length;
  return (
    `merge-commit-in-range: ${named.join(", ")}${more > 0 ? ` (+${more} more)` : ""}. ` +
    "The train's rebase flattens merges and drops their messages (trailers on a merge commit never reach main): rebase your branch."
  );
}

/**
 * campaign xrepo-gitlink-umbrella-widening (P2). The result of applying an outer
 * member's SOURCE-only net patch (the managed gitlink hunk EXCLUDED) onto the
 * live outer main worktree via `GitOps.applyExcludingGitlink`. On success the
 * worktree HEAD is a single squash commit carrying the source patch (or, when
 * the source is empty after excluding the gitlink, the unchanged HEAD — no empty
 * commit); on a source conflict the worktree is `reset --hard` back to clean and
 * `conflictingFiles` is the `--diff-filter=U` set. The gitlink hunk is NEVER in
 * this patch — step 8 authors it to Ri.
 */
export interface ApplyExcludingGitlinkSuccess {
  ok: true;
  committedSha: string;
}
export interface ApplyExcludingGitlinkConflict {
  ok: false;
  conflictingFiles: string[];
  stderr: string;
}
export type ApplyExcludingGitlinkResult =
  | ApplyExcludingGitlinkSuccess
  | ApplyExcludingGitlinkConflict;

/**
 * Where a normalized outer member came from — threaded into the squash commit's
 * message so the landing on main keeps its story. Both fields optional: a
 * missing one simply omits its trailer.
 */
export interface NormalizeProvenance {
  sourceBranch?: string | null;
  mergeRequestId?: string | null;
}

/** One pre-land commit of the member, as read from `git log`. */
export interface NormalizedSourceCommit {
  sha: string;
  author: string;
  /** Full raw message (subject + body). */
  message: string;
}

/** The subject the squash commit carried before provenance was kept. */
export const NORMALIZE_ASSEMBLE_LINE =
  "assemble: normalize outer source (managed gitlink stripped)";

/**
 * Build the message for `applyExcludingGitlink`'s squash commit.
 *
 * "The merge train may rewrite commits; it may not erase history." The squash
 * used to carry only NORMALIZE_ASSEMBLE_LINE, so every source-carrying
 * cross-repo landing read as housekeeping on main (43 of 43 by 2026-08-04, some
 * shipping 6k-line features) and every `// see <sha>` citing a pre-land commit
 * dangled forever. Now:
 *   - the SUBJECT is the author's (the latest commit that touched source), so
 *     `git log` says what the change was for;
 *   - the BODY is the author's message (one commit) or each commit's message
 *     oldest-first (several) — a squash-merge's usual shape;
 *   - the ASSEMBLE line is kept in the body, so the rewrite still announces itself;
 *   - TRAILERS: Original-Author (each distinct author), Source-Branch,
 *     Merge-Request, and one `Normalizes: <sha>` per pre-land commit — so
 *     `git log --grep=<cited sha>` finds the landing.
 *
 * `sourceCommits` = commits that touched non-gitlink paths (drive subject/body);
 * `allCommits` = every commit in the range (drive Normalizes/Original-Author, so
 * a cited bump-only sha is findable too). With no source commits (a defensive
 * case — assembly only reaches the squash when source changed) the assemble
 * line is the subject, as before, plus whatever trailers are known.
 */
export function buildNormalizeCommitMessage(
  sourceCommits: readonly NormalizedSourceCommit[],
  allCommits: readonly NormalizedSourceCommit[],
  provenance: NormalizeProvenance = {},
): string {
  const split = (m: string) => {
    const t = m.replace(/\r\n/g, "\n").trim();
    const nl = t.indexOf("\n");
    return nl === -1
      ? { subject: t, body: "" }
      : { subject: t.slice(0, nl).trim(), body: t.slice(nl + 1).trim() };
  };

  const paragraphs: string[] = [];
  if (sourceCommits.length === 0) {
    paragraphs.push(NORMALIZE_ASSEMBLE_LINE);
  } else {
    const tip = split(sourceCommits[sourceCommits.length - 1].message);
    paragraphs.push(tip.subject || NORMALIZE_ASSEMBLE_LINE);
    if (sourceCommits.length === 1) {
      if (tip.body) paragraphs.push(tip.body);
    } else {
      const where = provenance.sourceBranch ? ` on ${provenance.sourceBranch}` : "";
      paragraphs.push(`Squashed from ${sourceCommits.length} commits${where}:`);
      for (const c of sourceCommits) {
        const { subject, body } = split(c.message);
        const head = `${c.sha.slice(0, 12)} ${subject}`;
        paragraphs.push(body ? `${head}\n\n${body}` : head);
      }
    }
    paragraphs.push(NORMALIZE_ASSEMBLE_LINE);
  }

  // Trailer block: one paragraph, no blank lines (git interpret-trailers shape).
  const trailers: string[] = [];
  const commits = allCommits.length > 0 ? allCommits : sourceCommits;
  for (const a of [...new Set(commits.map((c) => c.author))]) {
    trailers.push(`Original-Author: ${a}`);
  }
  if (provenance.sourceBranch) trailers.push(`Source-Branch: ${provenance.sourceBranch}`);
  if (provenance.mergeRequestId) trailers.push(`Merge-Request: ${provenance.mergeRequestId}`);
  for (const c of commits) trailers.push(`Normalizes: ${c.sha}`);
  if (trailers.length > 0) paragraphs.push(trailers.join("\n"));

  return paragraphs.join("\n\n") + "\n";
}

/**
 * Campaign A4 P2. The result of `git revert <sha>` on the current worktree. On
 * success the worktree HEAD is the revert commit (one new commit undoing `sha`);
 * on a textual conflict the revert is `--abort`ed (no partial state) and
 * `conflict: true`; any other git failure is `{ ok: false, conflict: false }`
 * (fail-safe — never a partial state).
 */
export type RevertResult = { ok: true } | { ok: false; conflict: boolean; stderr: string };

/**
 * Phase 7.6 §5.2 step 1. The result of materializing a textual rebase conflict
 * IN PLACE — the worktree is left mid-rebase with conflict markers + `UU` index
 * entries (the resolver agent's working material), unlike `rebaseOnto` which
 * `--abort`s. `conflictingFiles` is the `--diff-filter=U` set git reported.
 */
export interface MaterializeConflictResult {
  conflictingFiles: string[];
}

export interface PushSuccess {
  ok: true;
  pushedSha: string;
}

export interface PushFailure {
  ok: false;
  reason: "non_fast_forward" | "auth" | "network" | "other";
  stderr: string;
}

export type PushResult = PushSuccess | PushFailure;

/**
 * The line game_one's machine queue (rynx/tools/machine_queue.ps1) prints once a
 * verify command may start: admitted on a slot, inline inside an already-queued
 * job, or bypassed by the owner. runVerify's timeout clock restarts at the first one.
 */
export const MACHINE_QUEUE_ADMITTED =
  /^machine-queue: (?:admitted (?:build|measure)\b|.* running inline\b|BYPASS:)/;

/**
 * Complete-line matcher over chunked stream output (a line may span chunks; each
 * stream keeps its own partial line). `feed` is true when a completed line matches.
 */
export function createLineScanner(pattern: RegExp): {
  feed(stream: string, chunk: string): boolean;
} {
  const partial = new Map<string, string>();
  return {
    feed(stream: string, chunk: string): boolean {
      const text = (partial.get(stream) ?? "") + chunk;
      const lines = text.split(/\r?\n/);
      const rest = lines.pop() ?? "";
      partial.set(stream, rest.length > 4096 ? rest.slice(-4096) : rest);
      return lines.some((l) => pattern.test(l));
    },
  };
}

export interface VerifyResult {
  exitCode: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  logPath: string;
  /**
   * Milliseconds the verify waited in the host's machine queue before it was
   * admitted: the first line matching MACHINE_QUEUE_ADMITTED. Undefined when the
   * command printed none (an unqueued verify command).
   */
  queueWaitMs?: number;
  /**
   * Set ONLY when the child failed to spawn (e.g. ENOENT/EACCES) — the
   * `child.on("error")` handler captures the error message here BEFORE resolving.
   * Undefined on every normal exit (including a normal non-zero exit), so the
   * retry classifier never mistakes a real verify failure for a transient spawn
   * failure. Threaded as a closure var into the resolved result, mirroring how
   * `timedOut` is reported.
   */
  spawnError?: string;
  /**
   * Set ONLY by the verify-pipeline's success-sentinel check: the process exited
   * 0, but its log never printed the string the lane configured as "this run
   * reached its own end". The exit code above is left exactly as observed --
   * this flag, not a fabricated non-zero, is what makes the step a failure, so
   * the reported reason stays truthful about what the process actually returned.
   */
  sentinelMissing?: boolean;
}

export interface RunVerifyOptions {
  cwd: string;
  logPath: string;
  killGracePeriodMs?: number;
  /**
   * External-cancel seam (phase 7.2 Step 6). When aborted, the verify child's
   * whole process tree is killed via the SAME `killTree` the internal timeout
   * uses (no second kill path). An aborted verify RESOLVES cleanly via the
   * `child.on("exit") → finish()` path (finish only resolves, never rejects),
   * so the killed task settles like any other. Backward compatible: callers
   * that omit `signal` (e.g. loop.ts) are unaffected.
   */
  signal?: AbortSignal;
  /**
   * Campaign 2026-08-04 §P2: the output-liveness box. When supplied, `runVerify`
   * stamps `lastOutputAt = Date.now()` on every stdout/stderr chunk (and once at
   * spawn), so a watcher outside this call can ask "has this build produced
   * anything lately?" — the only progress signal a verify emits for free.
   *
   * A caller-owned MUTABLE BOX rather than a callback: no closure-lifetime
   * questions, readable from a timer without awaiting anything, and absent ⇒
   * byte-identical to the pre-P2 spawn. One box is shared by every step of a
   * member's pipeline, which is exactly the semantics wanted — a member is alive
   * if ANY of its concurrent steps is still talking.
   */
  liveness?: { lastOutputAt: number };
  /**
   * C4-P2: told the verify shell's pid the moment it exists, so the host verify
   * slot can record it in its ticket. If this daemon dies mid-verify, the next
   * contender reclaims the dead ticket and kills that tree (identity-checked)
   * before the slot is reused, so two verifies never run on one slot.
   */
  onSpawn?: (pid: number) => void;
}

export interface GitOps {
  fetch(remote: string): Promise<void>;
  /**
   * §4.3 cross-worktree materialization. Fetch a single not-yet-pushed COMMIT
   * `sha` from another clone's worktree path (used as a one-off local remote)
   * into THIS clone's object store, so a subsequent `rebaseOnto(sha, ref)` can
   * resolve it. `git fetch <local-path> <commit-sha>` over the local transport
   * copies the object reliably with no refspec — the SHA lands as a loose
   * object / `FETCH_HEAD`. This is how chain member K materializes member K-1's
   * rebased tree (which lives only in K-1's clone, never on the remote).
   */
  fetchFromPath(fromPath: string, sha: string): Promise<void>;
  checkout(ref: string): Promise<void>;
  rebaseOnto(base: string, branch: string, opts?: RebaseOptions): Promise<RebaseResult>;
  /**
   * Campaign A4 P2 (fast revert). Run `git revert --no-edit <sha>` on the
   * CURRENT (reset-to-main) worktree, creating one commit that undoes `sha`.
   * Uses the same EXPLICIT commit identity as rebaseOnto (pool clones have no
   * configured user). On a textual conflict, `git revert --abort` to leave NO
   * partial state and return `{ ok: false, conflict: true }`; any other failure
   * returns `{ ok: false, conflict: false }` (fail-safe). DETERMINISTIC — no LLM
   * is ever invoked, so a revert carries no injection surface.
   */
  revert(sha: string): Promise<RevertResult>;
  /**
   * Campaign A4 P2. Point a LOCAL branch `name` at the current HEAD (force).
   * After `revert` produces the commit in the worktree, the integrator creates
   * the local branch so the downstream `rebaseOnto(baseSha, name)` — which
   * `git checkout <name>`s — resolves it (a remote-only ref, the bare push
   * target, is not checkout-able by short name).
   */
  createBranch(name: string): Promise<void>;
  /**
   * Phase 7.6 §5.2 step 1. REPRODUCE the conflict the train's rebase hit, but
   * leave the markers in the working tree (the resolver agent reconciles them)
   * instead of `--abort`ing. Mechanism: `git checkout <ref>` then plain
   * `git rebase <baseSha>`. A PLAIN rebase (unlike `rebaseOnto`'s flow, and
   * unlike a rebase that auto-aborts on tooling error) halts WITH the conflict
   * markers written + the index in `UU` state when it hits a textual conflict —
   * so we SWALLOW the conflict throw and return the conflicting files, leaving
   * the worktree mid-rebase for the agent. If the replay does NOT conflict
   * (rare — main moved such that the conflict is gone), `conflictingFiles` is
   * empty and the rebase already completed cleanly; the caller treats an empty
   * set + clean tree as "nothing to resolve" downstream.
   */
  materializeConflict(baseSha: string, ref: string): Promise<MaterializeConflictResult>;
  /**
   * Phase 7.6 §5.2. After the resolver agent has edited the conflicted files,
   * COMMIT the resolution and complete the in-progress rebase. Stages everything
   * (`git add -A`) then runs `git rebase --continue` NON-INTERACTIVELY (a
   * `core.editor=true` / `GIT_EDITOR=true` no-op editor so `--continue` does not
   * block on the commit-message prompt) and with an EXPLICIT identity (the exact
   * pool-cloned-worktree pattern from `updateSubmoduleGitlink`, since these
   * clones have no configured user). If the agent ALREADY committed the
   * resolution (a clean tree with no rebase in progress), this resolves to the
   * current HEAD. Returns the resolved commit SHA (the tree Step 7 pushes).
   */
  commitResolution(): Promise<string>;
  push(remote: string, branch: string): Promise<PushResult>;
  resolveRef(ref: string): Promise<string>;
  /**
   * §5.4 / §5.2 step 8. In the CURRENT worktree, stage the 160000 gitlink at
   * `gitlinkPath` to point at inner commit `sha`, then COMMIT the outer tree.
   * Returns the new outer HEAD SHA (the assembled `Ro`).
   *
   * IDEMPOTENT — when the gitlink already references `sha`, returns the current
   * HEAD without creating a commit (never an empty bump commit; the up-to-date
   * FF push then makes the land a clean no-op). Explicit by construction:
   * previously this held only incidentally via simple-git's empty-stderr
   * heuristic on git's "nothing to commit" exit-1 (a simple-git bump or git
   * routing that message to stderr would have silently turned no-ops into
   * rejections); the staged-index-vs-HEAD check is now a direct numeric-exit
   * spawn (the runIsAncestor/runTreesIdentical precedent), never text parsing.
   *
   * Notes (per §5.4, confirmed on win32):
   *  - `--add` is REQUIRED to stage a gitlink path not already present in the
   *    index (harmless when it already exists — it updates in place).
   *  - `gitlinkPath` MUST use forward slashes (git index convention, even on
   *    Windows); callers pass the config `gitlinkPath` which is already POSIX.
   *  - The commit runs with an EXPLICIT committer identity because this is the
   *    integrator's FIRST authored commit and pool-cloned worktrees have no
   *    configured identity (otherwise the commit fails "Author identity
   *    unknown"). `commit.gpgsign=false` mirrors the test fixture identity.
   *  - `update-index --cacheinfo` does NOT require `sha`'s object to be present
   *    in this store to stage/commit the gitlink (git permits a gitlink to an
   *    absent object). The §5.2 step-7 `fetchFromPath` is for step 9's checkout,
   *    not for this op.
   */
  updateSubmoduleGitlink(gitlinkPath: string, sha: string): Promise<string>;
  /**
   * §5.4 / §7.4. Read the inner SHA the current outer tree's gitlink references
   * at `gitlinkPath` (used by the §11 post-assembly assertion and recovery's
   * reconciliation check). Parses `git ls-tree HEAD <gitlinkPath>` for the
   * `160000 commit <sha>\t<path>` line and returns the SHA (3rd whitespace
   * token). THROWS if no 160000 entry exists at `gitlinkPath` (a missing /
   * non-gitlink path is a real error, §11).
   */
  readSubmoduleGitlink(gitlinkPath: string): Promise<string>;
  /**
   * Single-repo lane (verify-throughput Phase 2 §6): align an existing `.git`
   * submodule checkout at `gitlinkPath` to the 160000 gitlink SHA committed in
   * `HEAD`. No-op if `HEAD` has no gitlink there, if the directory is not a
   * `.git` checkout, or if its HEAD already matches. Leaves untracked build
   * outputs intact.
   */
  alignSubmoduleCheckout?(gitlinkPath: string): Promise<AlignSubmoduleResult>;
  /**
   * §5.4 / §5.2 step 9. Expand the inner tree `sha` into the outer WORKING TREE
   * at `gitlinkPath` on disk, so the outer verify sees the new inner SOURCES
   * (not merely the committed gitlink SHA). Requires `sha`'s objects present in
   * THIS store (the §5.2 step-7 `fetchFromPath`).
   *
   * Mechanism: `git read-tree --prefix=<gitlinkPath>/ <sha>` into a temp index
   * gives the target tree; the overlay's own PERSISTENT index (never the real
   * one, which holds the 160000 gitlink) then moves to it with
   * `read-tree --reset -u`, IN PLACE: only changed paths are written, removed
   * ones deleted, and untracked files obey clean_keep (see the implementation
   * for what the old rm -rf purge protected and how that still holds).
   *
   * LFS OVERLAY (`innerWorktreePath` opt-in). When the inner repo tracks files
   * via git-lfs, a bare checkout-index would run the LFS smudge filter against
   * the OUTER repo's LFS endpoint — but the inner's LFS objects are NOT there,
   * so the smudge 404s and checkout-index throws ("smudge filter lfs failed",
   * exit 128). To avoid this, when `innerWorktreePath` is supplied (the inner
   * pool worktree, already rebased to `sha` and holding the correctly-smudged
   * real binaries), checkout-index runs with GIT_LFS_SKIP_SMUDGE=1 so it writes
   * LFS POINTERS (no outer-LFS lookup, no 404); the real binaries are then
   * OVERLAID by copying each `git lfs ls-files` entry from the inner worktree
   * over its pointer in the outer working tree. When `innerWorktreePath` is
   * omitted (recovery caller), the env is unchanged → byte-identical to before.
   */
  materializeSubmoduleWorktree(
    gitlinkPath: string,
    sha: string,
    innerWorktreePath?: string,
  ): Promise<void>;
  runVerify(command: string, timeoutMs: number, opts: RunVerifyOptions): Promise<VerifyResult>;
  /**
   * Read the LAST `maxBytes` of a verify log. `runVerify` keeps a bounded head +
   * tail of EACH stream in memory (capture.ts, middle elided), which is not the
   * interleaved log, so it cannot prove "this run reached its own end". The log
   * file is the only complete record. Missing/unreadable file resolves to "" (never throws): a
   * sentinel that cannot be found is a FAIL, decided by the caller, not an
   * exception thrown from inside the grader.
   */
  readLogTail(logPath: string, maxBytes: number): Promise<string>;
  /**
   * §7.4 RECONCILABLE ancestry check. Returns true iff `ancestor` is an ancestor
   * of `descendant` in THIS repo's history (i.e. `git merge-base --is-ancestor
   * ancestor descendant` exits 0). Returns false on exit 1 (NOT an ancestor).
   *
   * MANDATORY FIX (R1-critical): this is a DIRECT git spawn reading the numeric
   * process exit code, NOT `git.raw` + a text/regex inspection. simple-git's
   * `git.raw` RESOLVES (does not throw) on `--is-ancestor`'s exit-1-with-empty-
   * stderr, and `GitError` carries no numeric exitCode on this version, so a
   * raw-based implementation would misclassify a NOT-ancestor (regressing)
   * gitlink as reconcilable and auto-push it — an R1 BREAK. The direct spawn
   * reads exit 0 → true, exit 1 → false, anything else (128 / bad object /
   * corrupt repo) → REJECT, so recovery ESCALATES rather than silently treating
   * an error as "not ancestor".
   */
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
  /**
   * No-op / already-landed detector. Returns true iff `a` and `b` resolve to
   * byte-identical trees — i.e. there is NO net diff between the two commits.
   * Used by the land path to recognize a request whose content is already on
   * the target branch (landed out-of-band under a different SHA, or a duplicate
   * of a predecessor) so it records a no-op land instead of pushing an empty
   * advance to `main`.
   *
   * Same direct-spawn rigor as `isAncestor`: `git diff --quiet <a> <b>` reads
   * the NUMERIC exit code (0 → identical/true, 1 → differ/false, anything else
   * → REJECT) rather than trusting `git.raw` text, so a bad object / corrupt
   * repo escalates instead of being silently read as "differ" (which would let
   * a no-op push through).
   */
  treesIdentical(a: string, b: string): Promise<boolean>;
  /**
   * Direction-C detection for campaign xrepo-gitlink-bump-autoconvert. Returns
   * true iff the NET change of `outerRef` over its MERGE-BASE with the current
   * worktree HEAD (= live outer main) is EXACTLY the single `gitlinkPath` — i.e.
   * `outerRef` is a "pure gitlink bump" that only advances the recorded inner
   * submodule pointer and touches nothing else.
   *
   * (a) The diff base is the MERGE-BASE of HEAD and `outerRef`, NOT HEAD itself.
   *     This is load-bearing for the bump-to-already-landed case: when main has
   *     ALREADY advanced to the same inner gitlink value, `diff HEAD..outerRef`
   *     is empty (a naive HEAD-based check would wrongly return false), but the
   *     net change introduced BY the bump commit — measured from where it forked
   *     — is still exactly the one gitlink path. Measuring from the merge-base
   *     captures the bump's own contribution regardless of main's drift.
   *
   * (b) FAIL-OPEN contract: ANY error, ambiguity, or empty diff returns `false`
   *     so the caller keeps the legacy rebase path. A missing/unresolvable ref,
   *     unrelated histories (no merge-base), a bad object, a spawn failure, or a
   *     zero-path diff are all a safe "not a pure bump" — never a throw. This
   *     DELIBERATELY DIVERGES from isAncestor/treesIdentical (which REJECT on an
   *     unexpected exit): here the primitive only ever gates an OPTIMIZATION, so
   *     an error must degrade to the proven legacy path, not escalate.
   *
   * (c) Consumed by assembleGroup in a later phase of this campaign to auto-
   *     convert a pure inner-gitlink bump into the skip-rebase assembly form.
   */
  isPureGitlinkBump(outerRef: string, gitlinkPath: string): Promise<boolean>;
  /**
   * campaign xrepo-gitlink-umbrella-widening (P1). Split `outerRef`'s NET diff
   * over `merge-base(baseSha, outerRef)` into the MANAGED-gitlink hunks vs
   * everything else (source). `managedPaths` is the configured gitlink-path set
   * (normalized to POSIX slashes internally). For each CHANGED managed gitlink
   * the recorded 160000 target G (in `outerRef`'s tree) is resolved into
   * `gitlinkTargets`; every other changed path (incl. `.gitmodules`, real
   * source, or an UNMANAGED 160000) lands in `sourcePaths`.
   *
   * FAIL-OPEN: returns `null` (⇒ caller keeps the legacy rebase) on any
   * unresolvable ref / unrelated history (no merge-base), diff/spawn error, a
   * DELETED managed gitlink (an intentional submodule removal we must not
   * re-author), or a managed path whose entry is not a well-formed 160000
   * gitlink. `--no-renames` guarantees single-path name-status records, so the
   * NUL stream is strictly alternating (status, path).
   */
  splitGitlinkDiff(
    outerRef: string,
    baseSha: string,
    managedPaths: ReadonlySet<string>,
  ): Promise<GitlinkDiffSplit | null>;
  /**
   * campaign xrepo-gitlink-umbrella-widening (P2). Synthesize `outerRef`'s
   * SOURCE-only net contribution onto the CURRENT worktree (which the caller has
   * reset to live outer main), EXCLUDING every path in `excludePaths` (the
   * managed gitlink). Mechanism: `git diff --binary <merge-base(baseSha,outerRef)>
   * <outerRef> -- . :(exclude)<path>…` piped into `git apply --3way --index`. The
   * excluded managed gitlink hunk is dropped from the patch, so assembly step 8
   * remains the SOLE author of the landed gitlink (→ Ri) — the stale outer
   * gitlink can never conflict. On a SOURCE conflict the worktree is
   * `reset --hard` (no partial state) and `{ok:false, conflictingFiles}` returns
   * (→ assembleGroup mints `outer_conflict`). A clean apply that stages nothing
   * (the source net is empty — a pure bump reaching this path) returns HEAD
   * without an empty commit. A merge-base/diff INFRA failure THROWS (→
   * `assembleGroup`'s catch → `assembly_error`, the unclassified catch-all),
   * never a false conflict. The squash commit carries the member's own
   * subject/body plus provenance trailers (see `buildNormalizeCommitMessage`).
   */
  applyExcludingGitlink(
    baseSha: string,
    outerRef: string,
    excludePaths: ReadonlySet<string>,
    provenance?: NormalizeProvenance,
  ): Promise<ApplyExcludingGitlinkResult>;
  /**
   * campaign xrepo-gitlink-umbrella-widening (P1). Numeric-exit presence probe:
   * `git cat-file -e <ref>` in THIS gitOps's worktree store. Resolves `true`
   * when the object is present (exit 0), `false` when absent (exit 1), and
   * THROWS on any other exit / spawn error (the runIsAncestor precedent) so the
   * classifier fails open rather than misreading a corrupt-repo error as
   * "absent". Callers pass a validated 40-hex gitlink target (a commit id) BARE
   * — see runObjectExists for why the `^{commit}` peel is deliberately omitted.
   */
  objectPresent(ref: string): Promise<boolean>;
}

/**
 * campaign xrepo-gitlink-umbrella-widening (P1). The split of an outer member's
 * NET diff (over its merge-base with live outer main) into MANAGED-gitlink
 * hunks vs everything else. Produced by `GitOps.splitGitlinkDiff`, consumed by
 * `classifyOuterGitlinkDiff`.
 */
export interface GitlinkDiffSplit {
  /** Non-managed-gitlink changed paths: `.gitmodules`, an UNMANAGED 160000, real source. */
  sourcePaths: string[];
  /** managedPath → G (the 160000 target in `outerRef`'s tree), only for CHANGED managed gitlinks. */
  gitlinkTargets: Map<string, string>;
}

/**
 * The five-way classification of an outer member's gitlink diff against the
 * landing inner `Ri`:
 *  - `pure_bump` — a managed gitlink moves, no source; every target is
 *    ancestor-of-`Ri`. (The existing skip-rebase synthesize arm.)
 *  - `normalize` — managed gitlink(s) move alongside real source; every target
 *    is ancestor-of-`Ri`. Strip the gitlink hunk, rebase `sourcePaths`, step 8
 *    authors `Ri`.
 *  - `diverged` — a managed target G is present but NOT an ancestor of `Ri`
 *    (Tier-2 legible reject).
 *  - `unreachable` — a managed target G is absent even after an all-refs fetch
 *    (Tier-2 legible reject).
 *  - `legacy` — no managed gitlink hunk, or any fail-open error path; routes to
 *    the unchanged rebase. NEVER causes a land.
 */
export type OuterGitlinkClassification =
  | { kind: "pure_bump" }
  | { kind: "normalize"; sourcePaths: string[] }
  | { kind: "diverged"; path: string; target: string }
  | { kind: "unreachable"; path: string; target: string }
  | { kind: "legacy"; reason: string };

/**
 * Inputs to `classifyOuterGitlinkDiff`. `managedGitlinkPaths` is sourced from
 * the single configured `gitlinkPath` (a one-element set today; the SET shape
 * is future-proofing — see roadmap §D). `innerGitOps` MUST be bound to the
 * inner clone (it holds `Ri` and, after the all-refs fetch, the reachable
 * gitlink targets); the ancestry + presence probes are INNER-repo relations.
 */
export interface ClassifyOuterGitlinkArgs {
  outerGitOps: GitOps;
  innerGitOps: GitOps;
  outerRef: string;
  baseOuterSha: string;
  innerLandingSha: string;
  managedGitlinkPaths: ReadonlySet<string>;
  gitRemote: string;
}

export interface GitOpsOptions {
  /** Max chars kept per in-memory stdout/stderr capture: half head, half tail (capture.ts). */
  maxBufferBytes?: number;
  /**
   * The git remote name (e.g. "origin") a BARE branch ref is resolved against
   * in `rebaseOnto`. See the stale-local-branch note there for why resolving a
   * bare name is not safe in a long-lived pool clone. Defaults to "origin".
   */
  gitRemote?: string;
  /**
   * C4-P3. After every operation that moves the slot's HEAD to a candidate
   * (checkout, the rebase that produces the tree to verify, a committed
   * resolution) the slot is swept of nested repositories HEAD does not declare
   * (nested-repo-sweep.ts). `cleanKeep` only feeds the "clean_keep entry dropped"
   * log line; `logger` receives `nested_repo_removed`. Both optional: absent, the
   * sweep still runs and removes, it just says nothing.
   */
  logger?: Logger;
  cleanKeep?: readonly string[];
}

const DEFAULT_MAX_BUFFER = 1024 * 1024; // 1 MiB
const DEFAULT_GIT_REMOTE = "origin";
const DEFAULT_KILL_GRACE_MS = 5000;

// ─── Push failure classification ──────────────────────────────────

function classifyPushFailure(stderr: string): PushFailure["reason"] {
  if (/non-fast-forward|fetch first|stale info/i.test(stderr)) {
    return "non_fast_forward";
  }
  if (/permission denied|publickey|authentication failed|403/i.test(stderr)) {
    return "auth";
  }
  if (/could not resolve|connection refused|network|timed out|getaddrinfo/i.test(stderr)) {
    return "network";
  }
  return "other";
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

// ─── Direct git spawn (env-isolated) ──────────────────────────────

/**
 * Run a git subcommand with a SPECIFIC environment, isolated from the shared
 * simple-git instance. Used by materializeSubmoduleWorktree, which needs a
 * one-shot GIT_INDEX_FILE that must NOT leak onto the long-lived worktree git
 * instance (simple-git `.env()` is stateful and persists). Rejects on non-zero
 * exit with the captured stderr.
 */
function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git ${args.join(" ")} exited ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * Run a git subcommand with a SPECIFIC environment and CAPTURE stdout/stderr,
 * RESOLVING with the numeric exit code (does NOT reject on non-zero) — mirroring
 * the direct-spawn precedent (runIsAncestor). Used by materializeSubmoduleWorktree's
 * LFS overlay to enumerate inner LFS files via `git lfs ls-files`: git-lfs being
 * absent (or any other failure) surfaces as a non-zero `code` the caller treats
 * as an EMPTY list (overlay no-op) rather than a throw.
 */
function runGitCapture(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({ stdout, code: code ?? -1, stderr });
    });
  });
}

/**
 * campaign xrepo-gitlink-umbrella-widening (P2). Like `runGitCapture` but
 * BINARY-SAFE: accumulates raw Buffer chunks and returns `stdout` as a Buffer
 * (never a lossy `.toString()`). Required for `git diff --binary`, whose output
 * carries base85-encoded binary hunks that MUST survive byte-for-byte to feed
 * `git apply`. Resolves with the numeric exit code (does NOT reject on non-zero).
 */
function runGitCaptureBuffer(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: Buffer; code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      chunks.push(d);
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({ stdout: Buffer.concat(chunks), code: code ?? -1, stderr });
    });
  });
}

/**
 * campaign xrepo-gitlink-umbrella-widening (P2). Run a git subcommand feeding
 * `input` on STDIN, resolving the NUMERIC exit code (does NOT reject on non-zero
 * — the caller inspects `code`, e.g. `git apply` exit 1 = a patch conflict, not
 * an infra error). `stdio: ["pipe","ignore","pipe"]` (stdout discarded). A stdin
 * EPIPE (git closing its input early on a parse error) is swallowed so it never
 * crashes the process. Used by `applyExcludingGitlink` to pipe a `git diff
 * --binary` blob into `git apply --3way`.
 */
function runGitStdin(
  args: string[],
  cwd: string,
  input: Buffer,
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: env ?? process.env,
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    // Swallow EPIPE: git may close stdin early (e.g. on a malformed patch header)
    // before we finish writing, which would otherwise throw on the socket.
    child.stdin?.on("error", () => {});
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({ code: code ?? -1, stderr });
    });
    child.stdin?.end(input);
  });
}

/**
 * Enumerate every INITIALIZED submodule (all nesting levels) of `repoPath`,
 * as display paths relative to `repoPath` (POSIX slashes — git's own output).
 * Uses `submodule foreach`, which visits initialized submodules only and
 * exits 0 with empty output on a repo with none. A non-zero exit after a
 * successful `submodule update --init` is abnormal → throw (fail-loud; the
 * assembly catch rejects the pass), never a silent empty list that would
 * materialize an incomplete tree.
 */
async function listInitializedSubmodules(repoPath: string): Promise<string[]> {
  const out = await runGitCapture(
    ["submodule", "foreach", "--quiet", "--recursive", "echo $displaypath"],
    repoPath,
  );
  if (out.code !== 0) {
    throw new Error(`git submodule foreach (enumerate) exited ${out.code}: ${out.stderr.trim()}`);
  }
  return out.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// ─── Overlay helpers (materializeSubmoduleWorktree) ───────────────

/** The slot's per-attempt clean arguments (worktree.ts), for a direct spawn. */
export function buildOverlayCleanArgs(cleanKeep: readonly string[]): string[] {
  return ["-f", ...buildCleanArgs(cleanKeep)];
}

/**
 * The `clean_keep` patterns (slot-root relative) that apply inside the overlay
 * directory `prefix` (slot-relative, forward slashes), re-anchored to it. Only
 * a pattern ANCHORED under `prefix` applies: an unanchored one (`build/`,
 * `*.fdb`) was written for the slot's own tree, and letting it match inside the
 * overlay would keep engine outputs nobody asked to keep (the overlay was
 * purged every attempt before 2026-12-05; no list entry changes meaning by
 * the in-place move). A pattern that keeps `prefix` itself or a parent keeps
 * the whole directory (null: no clean there).
 */
export function overlayCleanKeep(cleanKeep: readonly string[], prefix: string): string[] | null {
  const out: string[] = [];
  for (const raw of cleanKeep) {
    const p = raw.replace(/\\/g, "/");
    const dirOnly = p.endsWith("/");
    const body = p.replace(/^\//, "").replace(/\/+$/, "");
    if (body.length === 0) continue;
    const anchored = p.startsWith("/") || body.includes("/");
    if (!anchored) {
      continue;
    } else if (prefix === body || prefix.startsWith(`${body}/`)) {
      return null;
    } else if (body.startsWith(`${prefix}/`)) {
      out.push(`/${body.slice(prefix.length + 1)}${dirOnly ? "/" : ""}`);
    }
  }
  return out;
}

interface OverlayManifest {
  gitlinkPath: string;
  sha: string;
  /** Whether the pass ran with the inner worktree (nested + LFS overlay). */
  withInner: boolean;
  nested: string[];
}

/** The manifest a COMPLETE materialize of `gitlinkPath` wrote last; null otherwise. */
async function readOverlayManifest(
  manifestPath: string,
  gitlinkPath: string,
): Promise<OverlayManifest | null> {
  try {
    const m = JSON.parse(await readFile(manifestPath, "utf8")) as Partial<OverlayManifest>;
    if (
      m.gitlinkPath !== gitlinkPath ||
      !Array.isArray(m.nested) ||
      typeof m.sha !== "string" ||
      typeof m.withInner !== "boolean"
    ) {
      return null;
    }
    return {
      gitlinkPath: m.gitlinkPath,
      sha: m.sha,
      withInner: m.withInner,
      nested: m.nested.map(String),
    };
  } catch {
    return null;
  }
}

/** True when `a` and `b` hold the same bytes (size first; a missing file is "different"). */
async function sameBytes(a: string, b: string): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([stat(a), stat(b)]);
    if (sa.size !== sb.size) return false;
    const [ba, bb] = await Promise.all([readFile(a), readFile(b)]);
    return ba.equals(bb);
  } catch {
    return false;
  }
}

/**
 * Overlay the REAL Git LFS binaries from `srcRepoPath`'s working tree (which
 * holds correctly-smudged content) over the POINTERS `checkout-index` wrote
 * under `dstRoot` (smudge was skipped — see materializeSubmoduleWorktree).
 * Enumerates via `git lfs ls-files`; git-lfs absent (or any failure) → treat
 * as EMPTY (overlay no-op), so a non-LFS repo on a host without git-lfs is
 * byte-identical. Do NOT throw on a non-zero ls-files exit.
 */
async function overlayLfsReals(srcRepoPath: string, dstRoot: string): Promise<void> {
  const ls = await runGitCapture(["lfs", "ls-files", "--name-only"], srcRepoPath);
  const relpaths =
    ls.code === 0
      ? ls.stdout
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : [];
  for (const relpath of relpaths) {
    const src = path.join(srcRepoPath, relpath);
    const dst = path.join(dstRoot, relpath);
    // FAIL-LOUD guard (P4): if `src` in the source worktree is itself an
    // UNSMUDGED LFS POINTER (the clone's smudge filter never ran — e.g. it was
    // cloned with GIT_LFS_SKIP_SMUDGE=1 or git-lfs is not configured there),
    // copying it would silently overlay a POINTER over the pointer
    // checkout-index already wrote — the outer verify would then build against
    // a text pointer, not the real binary (a false-green: the build "succeeds"
    // on garbage). An LFS pointer file is small and starts with the ASCII spec
    // line `version https://git-lfs.github.com/spec/v1`. Read the head of
    // `src` and refuse to overlay a pointer. (A correctly smudged worktree —
    // the normal case — has the real binary here, so this guard is inert.)
    const head = await readFile(src);
    if (
      head.subarray(0, 64).toString("utf8").startsWith("version https://git-lfs.github.com/spec/v1")
    ) {
      throw new Error(
        `materialize: LFS file '${relpath}' in the source worktree '${srcRepoPath}' is an unsmudged pointer — cannot overlay the real binary (is git-lfs configured to smudge in that clone?).`,
      );
    }
    // Already the real bytes (the in-place overlay kept it): leave its mtime.
    if (await sameBytes(src, dst)) continue;
    await mkdir(path.dirname(dst), { recursive: true });
    // copyFile overwrites the pointer with the real binary; overwriting an
    // existing file's content preserves its mode. A genuinely missing src
    // (a real defect) rejects — a missing binary must fail loud.
    await copyFile(src, dst);
  }
}

/**
 * Run `git merge-base --is-ancestor` as a DIRECT spawn, reading the NUMERIC
 * process exit code (the R1-critical precedent — see GitOps.isAncestor). Resolves
 * `true` on exit 0, `false` on exit 1, and REJECTS on any other exit code (e.g.
 * 128 — a bad/nonexistent object or a not-a-repo error) so the caller can
 * escalate rather than silently treat an error as "not ancestor".
 */
function runIsAncestor(ancestor: string, descendant: string, cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd,
      env: process.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) resolve(true);
      else if (code === 1) resolve(false);
      else
        reject(
          new Error(
            `git merge-base --is-ancestor ${ancestor} ${descendant} exited ${code}: ${stderr.trim()}`,
          ),
        );
    });
  });
}

/**
 * Run `git diff --quiet <a> <b>` as a DIRECT spawn, reading the NUMERIC exit
 * code (same precedent as runIsAncestor). `--quiet` implies `--exit-code`:
 * exit 0 = no diff (identical trees) → `true`; exit 1 = a diff exists →
 * `false`; any other code (128 — bad object / not-a-repo) REJECTS so the caller
 * escalates rather than silently treating an error as "differ".
 */
function runTreesIdentical(a: string, b: string, cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn("git", ["diff", "--quiet", a, b], {
      cwd,
      env: process.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) resolve(true);
      else if (code === 1) resolve(false);
      else reject(new Error(`git diff --quiet ${a} ${b} exited ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * campaign xrepo-gitlink-umbrella-widening (P1). Presence probe: `git cat-file
 * -e <ref>` as a DIRECT spawn reading the NUMERIC exit code (the runIsAncestor
 * precedent). Resolves `true` on exit 0 (object present in this store), `false`
 * on exit 1 (absent), and REJECTS on any other exit / spawn error so the caller
 * fails open rather than misreading a corrupt-repo error as "absent".
 *
 * BARE ref by design — NO `^{commit}` peel. Empirically `cat-file -e
 * <full-40-hex>` is exactly {present → 0, absent → 1}; adding the `^{commit}`
 * peel turns an ABSENT object into a fatal exit-128 ("Not a valid object
 * name"), which would make every genuinely-unpushed gitlink target read as a
 * probe ERROR (→ fail-open legacy) instead of cleanly `unreachable`. The peel's
 * only benefit — rejecting a present-but-non-commit oid — cannot apply here:
 * the caller passes a validated 40-hex gitlink TARGET (a commit id), and a hash
 * collision with a present tree/blob of the same oid is impossible.
 */
function runObjectExists(ref: string, cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn("git", ["cat-file", "-e", ref], {
      cwd,
      env: process.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) resolve(true);
      else if (code === 1) resolve(false);
      else reject(new Error(`git cat-file -e ${ref} exited ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * campaign xrepo-gitlink-umbrella-widening (P1). Read the 160000 gitlink target
 * sha recorded at `gitlinkPath` in `ref`'s tree (`git ls-tree <ref> -- <path>`)
 * via runGitCapture. Returns the 40-hex sha, or `null` when ls-tree fails, the
 * path is absent, or the entry is not a well-formed 160000 gitlink (a safe null
 * → splitGitlinkDiff fails open). Mirrors the readSubmoduleGitlink parse idiom
 * (mode / type / sha / path columns, split on whitespace incl. the tab).
 */
async function lsTreeGitlinkTarget(
  ref: string,
  gitlinkPath: string,
  cwd: string,
): Promise<string | null> {
  const out = await runGitCapture(["ls-tree", ref, "--", gitlinkPath], cwd);
  if (out.code !== 0) return null;
  for (const line of out.stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split(/\s+/);
    if (parts[0] === "160000" && parts[2] && /^[0-9a-f]{40}$/.test(parts[2])) {
      return parts[2];
    }
  }
  return null;
}

/**
 * Run `git diff --cached --quiet` as a DIRECT spawn, reading the NUMERIC exit
 * code (same precedent as runIsAncestor / runTreesIdentical): exit 0 = the
 * staged index matches HEAD (a commit would be empty) → `true`; exit 1 = staged
 * changes exist → `false`; any other code (128 — corrupt repo / unborn HEAD)
 * REJECTS so the caller escalates rather than silently misreading an error.
 * Used by updateSubmoduleGitlink to make its no-change idempotence EXPLICIT
 * (never text-parsing git's "nothing to commit" message).
 */
function runIndexMatchesHead(cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn("git", ["diff", "--cached", "--quiet"], {
      cwd,
      env: process.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) resolve(true);
      else if (code === 1) resolve(false);
      else reject(new Error(`git diff --cached --quiet exited ${code}: ${stderr.trim()}`));
    });
  });
}

// ─── Factory ──────────────────────────────────────────────────────

// Explicit commit identity for pool-cloned worktrees. Pool clones have NO
// configured user, and on a host without a global git identity (a CI runner,
// a fresh server) every commit-creating git op fails "Committer identity
// unknown" — which a replaying rebase reports as a generic non-zero exit that
// rebaseOnto would misclassify as a CONFLICT (observed on the first hosted-CI
// run: every chained-member rebase "conflicted" → rejected, while dev
// machines with a global identity passed). commitResolution and
// updateSubmoduleGitlink already pass these flags; every rebase that can
// REPLAY commits (create new ones) must too.
const COMMIT_IDENTITY_ARGS = [
  "-c",
  "user.email=integrator@pm.local",
  "-c",
  "user.name=PM Integrator",
  "-c",
  "commit.gpgsign=false",
];

export function createGitOps(git: SimpleGit, opts: GitOpsOptions = {}): GitOps {
  const maxBuffer = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER;
  const gitRemote = opts.gitRemote ?? DEFAULT_GIT_REMOTE;

  async function fetch(remote: string): Promise<void> {
    await git.fetch(remote);
  }

  async function fetchFromPath(fromPath: string, sha: string): Promise<void> {
    // Local-transport fetch of a single commit object by SHA. No refspec — git
    // copies the named object (and its history) into this clone's store.
    await git.raw(["fetch", fromPath, sha]);
  }

  /**
   * C4-P3. Remove every nested repository the slot holds that its HEAD does not
   * declare. Called AFTER each operation that settles HEAD on a tree a verify may
   * follow, never inside a verify: a verify may legitimately create what it needs.
   */
  async function sweepNestedRepos(): Promise<void> {
    await sweepUndeclaredNestedRepos({ git, cleanKeep: opts.cleanKeep, logger: opts.logger });
  }

  async function checkout(ref: string): Promise<void> {
    await git.checkout(ref);
    await sweepNestedRepos();
  }

  /**
   * Check out a worker-supplied ref so it can be replayed onto a base.
   *
   * STALE-LOCAL-BRANCH REGRESSION (2026-08-22). A bare `git checkout <branch>`
   * only DWIMs to `<remote>/<branch>` when no local branch of that name exists
   * yet. Attempt 1 creates one (checkout DWIM) and then `git rebase` MOVES it
   * onto the rebased commits, so the slot keeps a local `<branch>` pinned to
   * that attempt's content — forever (pool clones are created once and outlive
   * daemon restarts; nothing prunes local branches).
   *
   * A worker who fixes the rejection and re-pushes THE SAME BRANCH then gets
   * attempt 1 replayed: `resetForAttempt`'s fetch advances the remote-tracking
   * ref correctly, but the bare checkout resolves the stale LOCAL branch and
   * never consults it. The reject cites the very error the new commit removes,
   * which is why the workaround folklore was "fresh branch per landing".
   * Reported by the client team with three prior notes; the false-reject is
   * slot-local, so at parallelism > 1 it reads as intermittent.
   *
   * Resolve against the remote and force-repoint the local branch (`-B`), so an
   * already-poisoned slot self-heals on first use — no pool wipe needed.
   * FAIL-OPEN to the bare name when the remote-tracking ref does not resolve: a
   * local-only branch is legitimate (`createBranch` + the A4 revert path, whose
   * push does update `<remote>/<branch>` but need not be relied on), and there
   * is nothing better to check out.
   *
   * Returns the resolved commit so the caller can LOG which sha it judged — the
   * missing fact that made this defect survive three reports.
   */
  async function checkoutForReplay(branch: string): Promise<string> {
    const remoteRef = `${gitRemote}/${branch}`;
    let fromRemote = false;
    try {
      await git.revparse(["--verify", `${remoteRef}^{commit}`]);
      fromRemote = true;
    } catch {
      /* no remote-tracking ref — fall back to the bare name */
    }
    if (fromRemote) {
      await git.checkout(["-B", branch, remoteRef]);
    } else {
      await git.checkout(branch);
    }
    return (await git.revparse(["HEAD"])).trim();
  }

  /**
   * Resolve a worker-supplied branch to the commit `checkoutForReplay` would
   * check out (remote-first, fail-open to the bare name; see the stale-local-
   * branch note there), WITHOUT checking anything out.
   */
  async function resolveForReplay(branch: string): Promise<string> {
    const remoteRef = `${gitRemote}/${branch}`;
    let ref = branch;
    try {
      await git.revparse(["--verify", `${remoteRef}^{commit}`]);
      ref = remoteRef;
    } catch {
      /* no remote-tracking ref — fall back to the bare name */
    }
    let sha = "";
    try {
      sha = (await git.revparse(["--verify", `${ref}^{commit}`])).trim();
    } catch (err) {
      // The request fault the in-slot `git checkout` used to raise (pathspec
      // did not match): name the ref, so the reject says what was missing.
      throw new Error(
        `rebaseOnto: ref '${branch}' did not match any commit (no ${remoteRef}, no local branch): ${errText(err)}`,
      );
    }
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new Error(`rebaseOnto: ref '${branch}' did not resolve to a commit`);
    }
    return sha;
  }

  /**
   * The slot's REBASE SCRATCH: a sparse worktree of the slot's own repository
   * (shared objects and refs) where the candidate is replayed, so the slot's
   * working tree never holds the candidate's unrebased tip.
   *
   * Why (2026-12-05, attempts 01M93C15/01M93GCE/01M93KVT/01M93P9G): checking
   * the tip out in the slot rewrote every file that differs between the
   * candidate's (older) base and main back to old content, and the rebase
   * rewrote them forward. Same bytes as before, new mtimes: MSBuild recompiled
   * ~660 TUs and 18 PCHs per inner attempt (737-788 s against 74.5 s).
   *
   * Sparse to `.gitattributes` only: a clean rebase writes nothing else; a
   * conflicting one materializes only the conflicted paths. Always DETACHED (a
   * branch checked out here would make `checkout -B <branch>` in the slot fail).
   * A sibling of the slot, never inside it: the nested-repo sweep would delete
   * it, and worktree-pool's gc only removes `<name>-<digits>`. Self-heals: a
   * missing/foreign scratch (slot repaired = new repository) is recreated, and
   * a rebase a kill left in progress is aborted.
   */
  const REBASE_SCRATCH_SUFFIX = ".rebase-scratch";
  // LFS: the scratch never smudges (nothing it writes is read; the slot's own
  // reset smudges as before).
  const scratchEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_LFS_SKIP_SMUDGE: "1" });

  function samePath(a: string, b: string): boolean {
    const norm = (p: string): string => path.resolve(p).replace(/\\/g, "/").toLowerCase();
    return norm(a) === norm(b);
  }

  async function ensureRebaseScratch(): Promise<string> {
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();
    const dir = `${topLevel}${REBASE_SCRATCH_SUFFIX}`;
    const env = scratchEnv();
    const common = (
      await git.raw(["rev-parse", "--path-format=absolute", "--git-common-dir"])
    ).trim();
    if (await pathExistsLocal(path.join(dir, ".git"))) {
      const c = await runGitCapture(
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        dir,
        env,
      );
      if (c.code === 0 && samePath(c.stdout.trim(), common)) {
        const gd = await runGitCapture(
          ["rev-parse", "--path-format=absolute", "--git-dir"],
          dir,
          env,
        );
        const gitDir = gd.stdout.trim();
        if (
          (await pathExistsLocal(path.join(gitDir, "rebase-merge"))) ||
          (await pathExistsLocal(path.join(gitDir, "rebase-apply")))
        ) {
          // A kill mid-rebase. `--quit` if `--abort` cannot restore (both only
          // touch the scratch; the next checkout --force resets its tree).
          const ab = await runGitCapture(["rebase", "--abort"], dir, env);
          if (ab.code !== 0) await runGitCapture(["rebase", "--quit"], dir, env);
        }
        return dir;
      }
    }
    await rm(dir, { recursive: true, force: true });
    await runGit(["worktree", "prune"], topLevel, env);
    await runGit(["worktree", "add", "--detach", "--no-checkout", dir, "HEAD"], topLevel, env);
    await runGit(["sparse-checkout", "set", "--no-cone", ".gitattributes"], dir, env);
    await runGit(["read-tree", "HEAD"], dir, env);
    await runGit(["reset", "--hard", "-q", "HEAD"], dir, env);
    return dir;
  }

  async function rebaseOnto(
    base: string,
    branch: string,
    rebaseOpts: RebaseOptions = {},
  ): Promise<RebaseResult> {
    // A merge-group member carrying commitSha is already an immutable checkout
    // subject. Do not send that 40-hex through `git checkout <arg>`'s DWIM path:
    // on the long-lived Windows daemon that path can consult an inherited/
    // missing repository hint and fail as `fatal: 'undefined' does not appear
    // to be a git repository`, even though the object is present and a direct
    // reset to it succeeds. The exact object is used, no remote/ref inference.
    //
    // Branch-only requests resolve remote-first (stale-local-branch note on
    // checkoutForReplay) and end with the local branch at the result, as before.
    let checkedOut: string;
    let attachBranch: string | null = null;
    if (/^[0-9a-f]{40}$/i.test(branch)) {
      const pinned = (await git.revparse(["--verify", `${branch}^{commit}`])).trim();
      if (!/^[0-9a-f]{40}$/.test(pinned)) {
        throw new Error(`rebaseOnto: pinned ref ${branch} did not resolve to a commit`);
      }
      checkedOut = pinned;
    } else {
      checkedOut = await resolveForReplay(branch);
      attachBranch = branch;
    }
    if (rebaseOpts.rejectMergeCommits) {
      // The rebase below flattens merges, so after it no merge commit is left to
      // find: this is the only point the range can be judged. Judge the commit
      // actually checked out (the sha this attempt reads), not the ref name.
      const merges = (await git.raw(["rev-list", "--merges", `${base}..${checkedOut}`]))
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (merges.length > 0) {
        return {
          ok: false,
          conflictingFiles: [],
          stderr: mergeCommitRejectionReason(merges),
          checkedOutSha: checkedOut,
          mergeCommits: merges,
        };
      }
    }
    // Replay in the scratch; the slot is not touched until the result is known.
    const scratch = await ensureRebaseScratch();
    const env = scratchEnv();
    const co = await runGitCapture(["checkout", "--detach", "--force", checkedOut], scratch, env);
    if (co.code !== 0) {
      throw new Error(`rebaseOnto: checkout of ${checkedOut} failed: ${co.stderr.trim()}`);
    }
    const rb = await runGitCapture([...COMMIT_IDENTITY_ARGS, "rebase", base], scratch, env);
    if (rb.code !== 0) {
      const uu = await runGitCapture(["diff", "--name-only", "--diff-filter=U"], scratch, env);
      const conflictingFiles = uu.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      await runGitCapture(["rebase", "--abort"], scratch, env);
      // Drop the conflicted paths the merge materialized outside the sparse set.
      await runGitCapture(["sparse-checkout", "reapply"], scratch, env);
      return {
        ok: false,
        conflictingFiles,
        stderr: [rb.stderr.trim(), rb.stdout.trim()].filter((s) => s.length > 0).join("\n"),
        checkedOutSha: checkedOut,
      };
    }
    const result = (await runGitCapture(["rev-parse", "HEAD"], scratch, env)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(result)) {
      throw new Error(`rebaseOnto: scratch HEAD after rebase is not a commit: ${result}`);
    }
    // ONE tree move in the slot: from wherever it is to the result, writing only
    // paths whose content differs. Detach first (writes nothing) so the reset
    // does not drag local main along; a branch request then attaches its local
    // branch at the result, the end state the in-slot rebase used to leave.
    await git.raw(["checkout", "--detach"]);
    await git.reset(["--hard", result]);
    if (attachBranch !== null) await git.raw(["checkout", "-B", attachBranch]);
    // The tree a verify will follow: the retired submodule may only now stop being declared.
    await sweepNestedRepos();
    return { ok: true, treeSha: result, checkedOutSha: checkedOut };
  }

  async function revert(sha: string): Promise<RevertResult> {
    // Revert `sha` on the CURRENT worktree (the caller has reset it to a clean
    // main). `--no-edit` skips the commit-message editor; the EXPLICIT identity
    // mirrors rebaseOnto (pool clones have no configured user, else the revert
    // commit fails "Committer identity unknown"). On conflict `git revert`
    // exits non-zero leaving conflict markers + a CHERRY_PICK/REVERT_HEAD — we
    // `--abort` to restore a clean tree (no partial state) and report
    // `conflict: true`. Any other failure also leaves NO partial state (best-
    // effort abort) and reports `conflict: false` (fail-safe).
    try {
      await git.raw([...COMMIT_IDENTITY_ARGS, "revert", "--no-edit", sha]);
      return { ok: true };
    } catch (err) {
      const stderr = errText(err);
      // A textual conflict leaves the worktree mid-revert with `UU` entries.
      const conflict = (await conflictingFilesNow()).length > 0;
      try {
        await git.raw(["revert", "--abort"]);
      } catch {
        /* ignore — abort may itself fail if no revert is in progress */
      }
      return { ok: false, conflict, stderr };
    }
  }

  async function createBranch(name: string): Promise<void> {
    // Force-point a local branch at the current HEAD (the revert commit), so a
    // later `git checkout <name>` (in rebaseOnto) resolves it.
    await git.raw(["branch", "-f", name, "HEAD"]);
  }

  async function conflictingFilesNow(): Promise<string[]> {
    try {
      const diff = await git.raw(["diff", "--name-only", "--diff-filter=U"]);
      return diff
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    } catch {
      return [];
    }
  }

  async function materializeConflict(
    baseSha: string,
    ref: string,
  ): Promise<MaterializeConflictResult> {
    // Replay `ref` onto `baseSha`, leaving the markers in place (do NOT abort).
    // Same remote-first resolution as rebaseOnto: the resolver pool is just as
    // long-lived, so a stale local branch here would hand the agent a conflict
    // that no longer exists on the submitted tip.
    if (/^[0-9a-f]{40}$/i.test(ref)) {
      await git.raw(["checkout", "--detach", "HEAD"]);
      await git.reset(["--hard", ref]);
    } else {
      await checkoutForReplay(ref);
    }
    try {
      await git.raw([...COMMIT_IDENTITY_ARGS, "rebase", baseSha]);
      // No conflict on replay (main moved so the collision is gone). The rebase
      // already completed; report an empty conflict set.
      await sweepNestedRepos();
      return { conflictingFiles: [] };
    } catch {
      // Expected path: the rebase halted on a textual conflict. The markers +
      // `UU` index entries are now in the working tree — exactly what the
      // resolver agent reconciles. SWALLOW the throw (it is the conflict, not a
      // failure) and report the conflicting files.
      return { conflictingFiles: await conflictingFilesNow() };
    }
  }

  async function commitResolution(): Promise<string> {
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();
    // Detect whether a rebase is still in progress. If the agent already
    // committed the resolution and completed the rebase, there is nothing to
    // continue — just resolve HEAD.
    const rebaseInProgress =
      (await pathExistsLocal(path.join(topLevel, ".git", "rebase-merge"))) ||
      (await pathExistsLocal(path.join(topLevel, ".git", "rebase-apply")));

    if (rebaseInProgress) {
      // Stage the agent's resolution, then complete the rebase NON-INTERACTIVELY
      // with an EXPLICIT identity (pool clones have no configured user) and a
      // no-op editor so `--continue` does not block on the message prompt.
      await git.add(["-A"]);
      await runGit(
        [
          "-c",
          "user.email=integrator@pm.local",
          "-c",
          "user.name=PM Integrator",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.editor=true",
          "rebase",
          "--continue",
        ],
        topLevel,
        { ...process.env, GIT_EDITOR: "true" },
      );
    }
    // The resolved tree is what a verify follows next.
    await sweepNestedRepos();
    return (await git.revparse(["HEAD"])).trim();
  }

  async function push(remote: string, branch: string): Promise<PushResult> {
    try {
      // Push the rebased tree (current HEAD) to the target branch. After
      // rebaseOnto(), HEAD is the rebased feature commit but the local
      // `branch` ref still points at the old base — so a plain
      // `git push origin <branch>` would be a no-op that never advances the
      // remote. The explicit HEAD:<branch> refspec fast-forwards the remote
      // branch to the verified tree. (Discovered by the full-stack E2E:
      // land previously reported success without moving remote main.)
      await git.push(remote, `HEAD:${branch}`);
      const pushedSha = (await git.revparse(["HEAD"])).trim();
      return { ok: true, pushedSha };
    } catch (err) {
      const stderr = errText(err);
      return { ok: false, reason: classifyPushFailure(stderr), stderr };
    }
  }

  async function resolveRef(ref: string): Promise<string> {
    return (await git.revparse([ref])).trim();
  }

  async function updateSubmoduleGitlink(gitlinkPath: string, sha: string): Promise<string> {
    // Stage the 160000 gitlink at `gitlinkPath` -> `sha`. `--add` is required to
    // introduce the cacheinfo entry; forward slashes are the git index
    // convention. `cacheinfo` does NOT need `sha` present locally.
    await git.raw(["update-index", "--add", "--cacheinfo", `160000,${sha},${gitlinkPath}`]);
    // EXPLICIT no-change idempotence: if the staged index already matches HEAD
    // (the gitlink already referenced `sha`), return the current HEAD WITHOUT
    // committing — never an empty bump commit (the up-to-date FF push then makes
    // the land a clean no-op). This was previously only INCIDENTAL behavior —
    // git's no-change `commit` exits 1 with "nothing to commit" on STDOUT
    // (stderr empty) and simple-git's error detection only throws on
    // nonzero-exit-WITH-stderr — i.e. it hung on a heuristic a simple-git bump
    // or git message-routing change could silently break. The check is a direct
    // numeric-exit spawn (the treesIdentical precedent), never text parsing.
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();
    if (await runIndexMatchesHead(topLevel)) {
      return (await git.revparse(["HEAD"])).trim();
    }
    // Commit with an EXPLICIT identity — pool-cloned worktrees have no
    // configured user, so without this the commit fails "Author identity
    // unknown" (this is the integrator's first authored commit).
    await git.raw([
      "-c",
      "user.email=integrator@pm.local",
      "-c",
      "user.name=PM Integrator",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      `assemble: gitlink ${gitlinkPath} -> ${sha}`,
      "--no-verify",
    ]);
    return (await git.revparse(["HEAD"])).trim();
  }

  async function readSubmoduleGitlink(gitlinkPath: string): Promise<string> {
    const out = await git.raw(["ls-tree", "HEAD", gitlinkPath]);
    // Each line: `<mode> <type> <sha>\t<path>`. Find the 160000 gitlink entry.
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      // Split on whitespace: [mode, type, sha, ...path]
      const parts = trimmed.split(/\s+/);
      if (parts[0] === "160000" && parts[2]) {
        return parts[2];
      }
    }
    throw new Error(
      `readSubmoduleGitlink: no 160000 gitlink entry found at "${gitlinkPath}" in HEAD`,
    );
  }

  async function alignSubmoduleCheckout(gitlinkPath: string): Promise<AlignSubmoduleResult> {
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();
    const target = await lsTreeGitlinkTarget("HEAD", gitlinkPath, topLevel);
    if (!target) {
      return { aligned: false, from: null, to: null };
    }
    const subDir = path.join(topLevel, ...gitlinkPath.split("/"));
    if (!(await pathExistsLocal(path.join(subDir, ".git")))) {
      return { aligned: false, from: null, to: target };
    }
    const headRes = await runGitCapture(["rev-parse", "HEAD"], subDir);
    const currentHead = headRes.code === 0 ? headRes.stdout.trim() : null;
    if (currentHead === target) {
      return { aligned: false, from: currentHead, to: target };
    }
    const hasCommit = await runGitCapture(["cat-file", "-e", `${target}^{commit}`], subDir);
    if (hasCommit.code !== 0) {
      const fetchSha = await runGitCapture(["fetch", "--quiet", gitRemote, target], subDir);
      if (fetchSha.code !== 0) {
        const fetchAll = await runGitCapture(["fetch", "--quiet", gitRemote], subDir);
        if (fetchAll.code !== 0) {
          throw new Error(
            `alignSubmoduleCheckout(${gitlinkPath}): failed to fetch ${target} from ${gitRemote}: ${fetchAll.stderr.trim() || fetchSha.stderr.trim()}`,
          );
        }
      }
    }
    const co = await runGitCapture(["checkout", "--detach", "--force", target], subDir);
    if (co.code !== 0) {
      throw new Error(
        `alignSubmoduleCheckout(${gitlinkPath}): checkout ${target} failed: ${co.stderr.trim()}`,
      );
    }
    const verifyHead = await runGitCapture(["rev-parse", "HEAD"], subDir);
    const landedHead = verifyHead.code === 0 ? verifyHead.stdout.trim() : null;
    if (landedHead !== target) {
      throw new Error(
        `alignSubmoduleCheckout(${gitlinkPath}): HEAD after checkout is ${landedHead ?? "unknown"}, expected ${target}`,
      );
    }
    return { aligned: true, from: currentHead, to: target };
  }

  async function materializeSubmoduleWorktree(
    gitlinkPath: string,
    sha: string,
    innerWorktreePath?: string,
  ): Promise<void> {
    // Expand `sha`'s tree into the working tree at `gitlinkPath`, IN PLACE.
    //
    // The overlay is invisible to the slot's own index (the path is a committed
    // 160000 gitlink), so the slot's `reset --hard` + `clean -fdx` never touch
    // it. It therefore keeps its OWN persistent index per component (the inner
    // tree, and each nested submodule), under `.git/pm-overlay/<path>/`, and
    // moves with `read-tree --reset -u`: only paths whose content differs from
    // what that index recorded are written, paths no longer in the tree are
    // deleted, nothing else is touched. Then the same clean the slot gets runs
    // under the overlay: untracked files go unless `clean_keep` keeps them.
    //
    // This replaces `rm -rf <gitlinkPath>` + `checkout-index -a -f`, which gave
    // every inner file a new mtime on every outer attempt (FASTBuild: every
    // engine object dirty, every dependent library and exe relinked; 2026-12-05).
    // What the purge protected, and how it still holds:
    //  (a) files deleted between two inner SHAs must not survive: the one-way
    //      `read-tree --reset -u` deletes them; a nested submodule that is no
    //      longer declared is no longer a gitlink, so the clean removes it;
    //  (b) a stale overlay must not poison later verifies: the clean removes
    //      everything untracked unless a clean_keep pattern ANCHORED inside the
    //      overlay keeps it (`rynx/generate/build/`); unanchored patterns are
    //      the slot's own and do not reach in, so with none the overlay's
    //      untracked files go every attempt, as they did;
    //  (c) a pass cut short (kill, throw) must not leave a half-moved overlay
    //      that the next pass trusts: the manifest is deleted first and written
    //      last; without it the next pass purges and rebuilds from scratch.
    // The target is still built by `read-tree --prefix` in the slot's repo (the
    // outer root's attribute context, as before), into a temp index.
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();
    const gitDir = (await git.revparse(["--absolute-git-dir"])).trim();
    const overlayRoot = path.join(topLevel, ...gitlinkPath.split("/"));
    const stateDir = path.join(gitDir, "pm-overlay", gitlinkPath.replace(/[\\/:]/g, "_"));
    const manifestPath = path.join(stateDir, "manifest.json");
    const topIndex = path.join(stateDir, "top.index");
    const nestedIndex = (nested: string): string =>
      path.join(stateDir, "nested", `${nested.replace(/[\\/:]/g, "_")}.index`);

    const previous = await readOverlayManifest(manifestPath, gitlinkPath);
    await rm(manifestPath, { force: true });
    // A pass with the other caller shape (nested + LFS overlay or not) left
    // directories this pass does not own: start over.
    if (
      previous === null ||
      previous.withInner !== (innerWorktreePath !== undefined) ||
      !(await pathExistsLocal(overlayRoot))
    ) {
      await rm(overlayRoot, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
    await mkdir(path.join(stateDir, "nested"), { recursive: true });

    // ── Nested-submodule prep in the INNER worktree (assembly opt-in) ──
    // `sha`'s tree records the inner repo's own submodules as 160000 gitlink
    // entries, which the overlay index holds as gitlinks (an empty directory) —
    // so without this step the materialized tree would lack every nested
    // vendored submodule, and the outer verify could not fetch them itself (the
    // gitlink path is not a git repo in the outer worktree, and the verify
    // contract forbids `submodule update` there — see
    // docs/integrator-deployment.md §14.8). Initialize them in the inner pool
    // worktree instead — a REAL clone where `submodule update` works, checked
    // out at `sha` by the assembly, and persistent across attempts (the
    // per-attempt `git clean` skips dirs carrying a .git). A failure here
    // throws → the assembly rejects this pass as `assembly_error`, with the
    // raw error as detail; nothing pushed.
    let nestedPaths: string[] = [];
    if (innerWorktreePath) {
      await runGit(
        ["submodule", "update", "--init", "--recursive"],
        innerWorktreePath,
        process.env,
      );
      // Best-effort: pull LFS reals inside the nested submodules so the
      // working trees we export below hold real binaries. A non-zero exit
      // (git-lfs absent / no LFS use) is tolerated — the pointer fail-loud
      // guard in overlayLfsReals still catches a needed-but-missing binary.
      await runGitCapture(
        ["submodule", "foreach", "--recursive", "git", "lfs", "pull"],
        innerWorktreePath,
      );
      nestedPaths = await listInitializedSubmodules(innerWorktreePath);
    }

    // When the inner pool worktree is supplied (assembly opt-in), the overlay is
    // written with GIT_LFS_SKIP_SMUDGE=1, so LFS paths get POINTERS rather than
    // a smudge against the OUTER LFS endpoint (which lacks the inner's LFS
    // objects → 404 / "smudge filter lfs failed", exit 128). The real binaries
    // are overlaid below from the inner worktree. When omitted (recovery
    // caller), the env is unchanged.
    const smudgeEnv = innerWorktreePath ? { GIT_LFS_SKIP_SMUDGE: "1" } : {};

    // Target tree: `sha` under the prefix, built in a throwaway index. Direct
    // spawns, never the shared simple-git instance: simple-git's `.env()` is
    // STATEFUL and would leak GIT_INDEX_FILE onto every later op.
    const tmpIndex = path.join(
      gitDir,
      `pm-materialize-index-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    let target: string;
    try {
      const tmpEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
      // Forward slash + trailing slash on the prefix (git convention).
      await runGit(["read-tree", `--prefix=${gitlinkPath}/`, sha], topLevel, tmpEnv);
      target = (await runGitCapture(["write-tree"], topLevel, tmpEnv)).stdout.trim();
    } finally {
      await rm(tmpIndex, { force: true }).catch(() => {
        /* best-effort */
      });
    }
    if (!/^[0-9a-f]{40}$/.test(target)) {
      throw new Error(`materialize: write-tree for ${gitlinkPath} @ ${sha} gave no tree`);
    }

    // A nested submodule no longer materialized: its index goes; its files are
    // untracked to the top-level index now and go with the clean below.
    // (`read-tree --reset -u` overwrites untracked files in its way, so a
    // missing or stale index never blocks a move: git 2.53, checked.)
    for (const gone of previous?.nested ?? []) {
      if (!nestedPaths.includes(gone)) await rm(nestedIndex(gone), { force: true });
    }

    const topEnv = { ...process.env, GIT_INDEX_FILE: topIndex, ...smudgeEnv };
    await runGit(["read-tree", "--reset", "-u", target], topLevel, topEnv);
    // The slot's per-attempt clean, under the overlay (nested submodule
    // directories are gitlinks in this index: the clean leaves them to their own
    // pass below). Only clean_keep patterns anchored inside the overlay apply.
    const topKeep = overlayCleanKeep(opts.cleanKeep ?? [], gitlinkPath);
    if (topKeep !== null) {
      await runGit(
        [
          "clean",
          ...buildOverlayCleanArgs(topKeep.map((k) => `/${gitlinkPath}${k}`)),
          "--",
          `${gitlinkPath}/`,
        ],
        topLevel,
        topEnv,
      );
    }

    if (innerWorktreePath) {
      // ── LFS overlay (opt-in) ── real binaries over the pointers; a file that
      // already holds the real bytes is left alone.
      await overlayLfsReals(innerWorktreePath, overlayRoot);
      // Record the real binaries' stat in the overlay index (git-lfs's clean
      // filter maps them back to the committed pointer), so the next pass does
      // not rewrite them. Efficiency only: without git-lfs they stay stat-dirty
      // and are rewritten, as before.
      await runGitCapture(["update-index", "-q", "--refresh"], topLevel, topEnv);

      // ── Nested-submodule overlay ── each initialized nested submodule's HEAD
      // tree (== the gitlink recorded in `sha`, per `submodule update --init`)
      // from its OWN git dir, with its own persistent index and the overlay
      // directory as its work tree (its own attribute context, as before).
      // Deeper nesting is covered by its own --recursive enumeration entry.
      for (const nested of nestedPaths) {
        const srcRepo = path.join(innerWorktreePath, ...nested.split("/"));
        const dstDir = path.join(overlayRoot, ...nested.split("/"));
        await mkdir(dstDir, { recursive: true });
        const nestedGitDir = (
          await runGitCapture(["rev-parse", "--absolute-git-dir"], srcRepo)
        ).stdout.trim();
        const env = {
          ...process.env,
          GIT_INDEX_FILE: nestedIndex(nested),
          GIT_LFS_SKIP_SMUDGE: "1",
        };
        const wt = ["--git-dir", nestedGitDir, "--work-tree", dstDir];
        await runGit([...wt, "read-tree", "--reset", "-u", "HEAD"], dstDir, env);
        const keep = overlayCleanKeep(opts.cleanKeep ?? [], `${gitlinkPath}/${nested}`);
        if (keep !== null) {
          await runGit([...wt, "clean", ...buildOverlayCleanArgs(keep)], dstDir, env);
        }
        await overlayLfsReals(srcRepo, dstDir);
        await runGitCapture([...wt, "update-index", "-q", "--refresh"], dstDir, env);
      }
    }
    await writeFile(
      manifestPath,
      JSON.stringify(
        { gitlinkPath, sha, withInner: innerWorktreePath !== undefined, nested: nestedPaths },
        null,
        2,
      ),
      "utf8",
    );
  }

  /**
   * Last `maxBytes` of a file as UTF-8, or "" when it cannot be read. Opens and
   * seeks rather than reading the whole file: verify logs run to megabytes and
   * only the end is ever asked about.
   */
  async function readLogTail(logPath: string, maxBytes: number): Promise<string> {
    if (!logPath) return "";
    let handle;
    try {
      handle = await open(logPath, "r");
      const { size } = await handle.stat();
      const length = Math.min(size, Math.max(0, maxBytes));
      if (length === 0) return "";
      const buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, size - length);
      return buf.toString("utf8");
    } catch {
      return "";
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  function runVerify(
    command: string,
    timeoutMs: number,
    runOpts: RunVerifyOptions,
  ): Promise<VerifyResult> {
    const killGrace = runOpts.killGracePeriodMs ?? DEFAULT_KILL_GRACE_MS;
    const start = Date.now();

    return new Promise<VerifyResult>((resolve) => {
      const logStream = createWriteStream(runOpts.logPath, { flags: "a" });

      const child = spawn(command, {
        shell: true,
        cwd: runOpts.cwd,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      });
      if (child.pid !== undefined) runOpts.onSpawn?.(child.pid);

      const stdoutBuf = createHeadTailCapture(maxBuffer);
      const stderrBuf = createHeadTailCapture(maxBuffer);
      let timedOut = false;
      let spawnError: string | undefined;
      let settled = false;
      let sigkillTimer: NodeJS.Timeout | undefined;

      // External-cancel seam: kill the child's process tree on abort, reusing
      // the SAME killTree the timeout path uses. The kill makes the child exit,
      // which resolves the promise via finish() (never rejects).
      const onAbort = (): void => {
        if (child.pid !== undefined) killTree(child.pid, "SIGTERM");
      };
      const signal = runOpts.signal;
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      // Campaign 2026-08-04 §P2. Stamped at spawn so a build that never prints
      // ANYTHING is measured from when it started, not from epoch 0 (which
      // would read as "silent since 1970" and kill it on the first tick).
      const liveness = runOpts.liveness;
      if (liveness) liveness.lastOutputAt = Date.now();
      const markAlive = (): void => {
        if (liveness) liveness.lastOutputAt = Date.now();
      };

      // The verify's clock starts when the host ADMITS it: a verify command run
      // through the machine queue (game_one rynx/tools/machine_queue.ps1) may wait
      // for a slot, and that wait is the host's, not the verify's. The first
      // admission line restarts the timeout once; a command that prints none keeps
      // the clock from spawn (unchanged behaviour).
      let queueWaitMs: number | undefined;
      const admission = createLineScanner(MACHINE_QUEUE_ADMITTED);
      const armTimeout = (): NodeJS.Timeout => {
        const t = setTimeout(() => {
          timedOut = true;
          if (child.pid !== undefined) {
            killTree(child.pid, "SIGTERM");
            sigkillTimer = setTimeout(() => {
              if (child.pid !== undefined) killTree(child.pid, "SIGKILL");
            }, killGrace);
            // Don't keep the event loop alive solely for the grace timer.
            sigkillTimer.unref?.();
          }
        }, timeoutMs);
        t.unref?.();
        return t;
      };
      const noteAdmission = (s: string, stream: "out" | "err"): void => {
        if (queueWaitMs !== undefined || settled || timedOut || !admission.feed(stream, s)) return;
        queueWaitMs = Date.now() - start;
        clearTimeout(timeout);
        timeout = armTimeout();
      };

      child.stdout?.on("data", (d: Buffer) => {
        const s = d.toString();
        markAlive();
        logStream.write(s);
        stdoutBuf.append(s);
        noteAdmission(s, "out");
      });
      child.stderr?.on("data", (d: Buffer) => {
        const s = d.toString();
        markAlive();
        logStream.write(s);
        stderrBuf.append(s);
        noteAdmission(s, "err");
      });

      let timeout = armTimeout();

      const finish = (exitCode: number, exitSignal: NodeJS.Signals | null): void => {
        // Settled/finished guard: a spawn `error` can arrive after a partial
        // `exit` (or vice-versa); resolve exactly once so we never double-resolve.
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (sigkillTimer) clearTimeout(sigkillTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        logStream.end(() => {
          resolve({
            exitCode,
            signal: exitSignal,
            stdout: stdoutBuf.text(),
            stderr: stderrBuf.text(),
            durationMs: Date.now() - start,
            timedOut,
            spawnError,
            logPath: runOpts.logPath,
            ...(queueWaitMs === undefined ? {} : { queueWaitMs }),
          });
        });
      };

      child.on("error", (err) => {
        // spawn-level failure (e.g. ENOENT). Surface as a non-zero exit with
        // the error text in the captured stderr so categorize() can read it.
        // Record `spawnError` (the retry classifier reads it to mark this
        // TRANSIENT) BEFORE calling finish — set it only on the first settle so
        // an `error` arriving after a partial `exit` does not overwrite/double.
        const s = errText(err);
        logStream.write(s);
        stderrBuf.append(s);
        if (!settled) spawnError = s;
        finish(127, null);
      });

      child.on("exit", (code, signal) => {
        finish(code ?? (signal ? 1 : 0), signal);
      });
    });
  }

  async function isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    // The cwd is the worktree this gitOps is bound to. `--show-toplevel`
    // resolves it from the underlying simple-git instance (same precedent as
    // materializeSubmoduleWorktree). The direct spawn then reads the numeric
    // exit code (0 → true, 1 → false, else → reject).
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();
    return runIsAncestor(ancestor, descendant, topLevel);
  }

  async function treesIdentical(a: string, b: string): Promise<boolean> {
    // Same cwd resolution as isAncestor — the worktree this gitOps is bound to.
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();
    return runTreesIdentical(a, b, topLevel);
  }

  async function isPureGitlinkBump(outerRef: string, gitlinkPath: string): Promise<boolean> {
    try {
      const topLevel = (await git.revparse(["--show-toplevel"])).trim();
      const wantPath = gitlinkPath.replace(/\\/g, "/"); // git index convention: POSIX slashes
      // (1) merge-base HEAD <outerRef>: exit 0 → base; exit 1 (unrelated) or 128
      //     (bad ref) → fail-open false.
      const mb = await runGitCapture(["merge-base", "HEAD", outerRef], topLevel);
      if (mb.code !== 0) return false;
      const base = mb.stdout.trim();
      if (!/^[0-9a-f]{40}$/.test(base)) return false;
      // (2) diff --name-only <base> <outerRef>: exits 0 whether or not a diff
      //     exists; any non-zero → fail-open false.
      const diff = await runGitCapture(["diff", "--name-only", base, outerRef], topLevel);
      if (diff.code !== 0) return false;
      const paths = diff.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return paths.length === 1 && paths[0] === wantPath; // empty diff ⇒ length 0 ⇒ false
    } catch {
      return false; // revparse/spawn failure ⇒ fail-open to legacy
    }
  }

  async function splitGitlinkDiff(
    outerRef: string,
    baseSha: string,
    managedPaths: ReadonlySet<string>,
  ): Promise<GitlinkDiffSplit | null> {
    try {
      const topLevel = (await git.revparse(["--show-toplevel"])).trim();
      const managed = new Set<string>();
      for (const p of managedPaths) managed.add(p.replace(/\\/g, "/")); // POSIX index convention

      // (1) merge-base(baseSha, outerRef): unresolvable ref (128) or unrelated
      //     history (1) → null (fail-open to legacy). Guard the 40-hex shape.
      const mb = await runGitCapture(["merge-base", baseSha, outerRef], topLevel);
      if (mb.code !== 0) return null;
      const mergeBase = mb.stdout.trim();
      if (!/^[0-9a-f]{40}$/.test(mergeBase)) return null;

      // (2) name-status over the NET diff, NUL-delimited. `--no-renames`
      //     guarantees single-path records (no R/C 3-field records), so the
      //     stream is strictly alternating (status, path).
      const ns = await runGitCapture(
        ["diff", "--name-status", "--no-renames", "-z", mergeBase, outerRef],
        topLevel,
      );
      if (ns.code !== 0) return null;

      const tokens = ns.stdout.split("\0");
      // Drop the trailing empty token after the final NUL.
      if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();

      const sourcePaths: string[] = [];
      const gitlinkTargets = new Map<string, string>();
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        const status = tokens[i];
        const changedPath = tokens[i + 1];
        if (managed.has(changedPath)) {
          // A DELETED managed gitlink is an intentional submodule removal — do
          // NOT re-author it; fail-open to the legacy rebase.
          if (status.startsWith("D")) return null;
          const target = await lsTreeGitlinkTarget(outerRef, changedPath, topLevel);
          if (target === null) return null;
          gitlinkTargets.set(changedPath, target);
        } else {
          // Everything else (`.gitmodules`, real source, an UNMANAGED 160000)
          // rides the source bucket → legacy/normalize rebase, exactly as today.
          sourcePaths.push(changedPath);
        }
      }
      return { sourcePaths, gitlinkTargets };
    } catch {
      return null; // revparse / spawn failure ⇒ fail-open to legacy
    }
  }

  async function objectPresent(ref: string): Promise<boolean> {
    // Same cwd resolution as isAncestor — the worktree this gitOps is bound to.
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();
    return runObjectExists(ref, topLevel);
  }

  async function applyExcludingGitlink(
    baseSha: string,
    outerRef: string,
    excludePaths: ReadonlySet<string>,
    provenance: NormalizeProvenance = {},
  ): Promise<ApplyExcludingGitlinkResult> {
    const topLevel = (await git.revparse(["--show-toplevel"])).trim();

    // (1) merge-base(baseSha, outerRef). A non-zero exit / malformed sha is a
    //     genuine INFRA error (unresolvable ref / unrelated history) — THROW so
    //     `assembleGroup`'s catch surfaces `assembly_error`, never a false
    //     conflict. (Assembly only calls this AFTER splitGitlinkDiff already
    //     resolved the same merge-base, so this is defense-in-depth.)
    const mb = await runGitCapture(["merge-base", baseSha, outerRef], topLevel);
    if (mb.code !== 0 || !/^[0-9a-f]{40}$/.test(mb.stdout.trim())) {
      throw new Error(
        `applyExcludingGitlink: merge-base ${baseSha} ${outerRef} failed (exit ${mb.code}): ${mb.stderr.trim()}`,
      );
    }
    const mergeBase = mb.stdout.trim();

    // (2) SOURCE-only net patch = the diff mergeBase..outerRef, EXCLUDING every
    //     managed gitlink path. The leading `.` positive pathspec is REQUIRED —
    //     a lone `:(exclude)` pathspec matches nothing (git needs at least one
    //     positive magic to subtract from). `--binary` keeps binary hunks
    //     apply-able; POSIX-slash the exclude paths (git pathspec convention).
    const excludeArgs = [...excludePaths].map((p) => `:(exclude)${p.replace(/\\/g, "/")}`);
    const diff = await runGitCaptureBuffer(
      ["diff", "--binary", mergeBase, outerRef, "--", ".", ...excludeArgs],
      topLevel,
    );
    if (diff.code !== 0) {
      throw new Error(
        `applyExcludingGitlink: diff ${mergeBase}..${outerRef} failed (exit ${diff.code}): ${diff.stderr.trim()}`,
      );
    }

    // EMPTY net source (everything the member changed WAS the excluded managed
    // gitlink — a pure bump reaching this path, or a defensive guard): there is
    // nothing to apply. `git apply` REJECTS empty stdin ("No valid patches in
    // input", exit 128), so short-circuit to the clean no-commit return (the
    // plan's "empty patch, no commit" arm) rather than mis-reading that 128 as a
    // source conflict. Step 8 still authors the gitlink to Ri.
    if (diff.stdout.length === 0) {
      return { ok: true, committedSha: (await git.revparse(["HEAD"])).trim() };
    }

    // (2b) Empty source net (e.g. a pure gitlink bump reaching this defensive
    //      path — assembly routes pure bumps to the skip-rebase arm, never here).
    //      `git apply` exits non-zero on an EMPTY patch, so short-circuit: no
    //      source to apply, no commit; step 8 still authors the gitlink → Ri.
    if (diff.stdout.length === 0) {
      return { ok: true, committedSha: (await git.revparse(["HEAD"])).trim() };
    }

    // (3) Apply the source patch onto the worktree + index. `--3way` falls back
    //     to a 3-way merge (using the blobs the patch names, all present in this
    //     clone) when a context hunk doesn't apply cleanly — the same conflict
    //     semantics a rebase would surface. Non-zero exit ⇒ a SOURCE conflict:
    //     capture the UU set, hard-reset to restore the clean live-main tree, and
    //     return {ok:false}.
    const applied = await runGitStdin(
      ["apply", "--3way", "--index", "--whitespace=nowarn"],
      topLevel,
      diff.stdout,
    );
    if (applied.code !== 0) {
      const uu = await runGitCapture(["diff", "--name-only", "--diff-filter=U"], topLevel);
      const conflictingFiles = uu.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      await runGit(["reset", "--hard"], topLevel, process.env).catch(() => {
        /* best-effort: restore clean tree; a failed reset can't leave a land */
      });
      return { ok: false, conflictingFiles, stderr: applied.stderr };
    }

    // (4) Clean apply. If nothing was staged (empty source net), do NOT create an
    //     empty commit — return the unchanged HEAD (a pure bump reaching this
    //     path; step 8 still authors the gitlink). Else commit the squashed
    //     source with the pool-clone EXPLICIT identity (no configured user).
    if (await runIndexMatchesHead(topLevel)) {
      return { ok: true, committedSha: (await git.revparse(["HEAD"])).trim() };
    }
    // Provenance is never load-bearing: an unreadable log degrades to the old
    // terse message, it never fails an otherwise-clean landing.
    let sourceCommits: NormalizedSourceCommit[] = [];
    let allCommits: NormalizedSourceCommit[] = [];
    try {
      allCommits = await readCommits(topLevel, mergeBase, outerRef, []);
      sourceCommits = await readCommits(topLevel, mergeBase, outerRef, [".", ...excludeArgs]);
    } catch {
      sourceCommits = [];
      allCommits = [];
    }
    const message = buildNormalizeCommitMessage(sourceCommits, allCommits, provenance);
    // One distinct author => they stay the git author (blame names them, not the
    // integrator); several => the integrator authors and each is a trailer.
    const authors = [...new Set(allCommits.map((c) => c.author))];
    const authorArgs = authors.length === 1 ? [`--author=${authors[0]}`] : [];
    // `-F -` (stdin), not `-m`: a many-commit body can pass the Windows 32 KiB
    // command-line limit. `--cleanup=whitespace` keeps `#` lines (markdown
    // headings in authors' bodies), which the default `strip` would eat.
    const committed = await runGitStdin(
      [
        ...COMMIT_IDENTITY_ARGS,
        "commit",
        "-F",
        "-",
        "--cleanup=whitespace",
        "--no-verify",
        ...authorArgs,
      ],
      topLevel,
      Buffer.from(message, "utf8"),
    );
    if (committed.code !== 0) {
      throw new Error(
        `applyExcludingGitlink: commit failed (exit ${committed.code}): ${committed.stderr.trim()}`,
      );
    }
    return { ok: true, committedSha: (await git.revparse(["HEAD"])).trim() };
  }

  /** Non-merge commits in `from..to` (oldest first), optionally path-limited. */
  async function readCommits(
    cwd: string,
    from: string,
    to: string,
    pathspec: string[],
  ): Promise<NormalizedSourceCommit[]> {
    const out = await runGitCaptureBuffer(
      [
        "log",
        "--reverse",
        "--no-merges",
        "--format=%H%x1f%an <%ae>%x1f%B%x1e",
        `${from}..${to}`,
        ...(pathspec.length > 0 ? ["--", ...pathspec] : []),
      ],
      cwd,
    );
    if (out.code !== 0) {
      throw new Error(`log ${from}..${to} failed (exit ${out.code}): ${out.stderr.trim()}`);
    }
    return out.stdout
      .toString("utf8")
      .split("\x1e")
      .map((r) => r.replace(/^\s+/, ""))
      .filter((r) => r.length > 0)
      .map((r) => {
        const [sha, author, ...rest] = r.split("\x1f");
        return { sha: sha.trim(), author: (author ?? "").trim(), message: rest.join("\x1f") };
      })
      .filter((c) => /^[0-9a-f]{40}$/.test(c.sha));
  }

  return {
    fetch,
    fetchFromPath,
    checkout,
    rebaseOnto,
    revert,
    createBranch,
    materializeConflict,
    commitResolution,
    push,
    resolveRef,
    updateSubmoduleGitlink,
    readSubmoduleGitlink,
    alignSubmoduleCheckout,
    materializeSubmoduleWorktree,
    runVerify,
    readLogTail,
    isAncestor,
    treesIdentical,
    isPureGitlinkBump,
    splitGitlinkDiff,
    objectPresent,
    applyExcludingGitlink,
  };
}

/**
 * campaign xrepo-gitlink-umbrella-widening (P1). Classify an outer member's
 * gitlink diff into the five-way {pure_bump, normalize, diverged, unreachable,
 * legacy} verdict that drives assembly (P2 wiring). DETECTION ONLY — this
 * function reads git state and never mutates a worktree, DB, or ref.
 *
 * The whole body is wrapped so ANY escape (a thrown probe, an isAncestor throw
 * on a bad object, an unexpected error) routes to `legacy` — fail-open is TOTAL,
 * so no detection error can bubble into `assembleGroup`'s catch (which would
 * surface as `assembly_error` — legible, but a lost classification) or, worse,
 * cause a land.
 *
 * Gate (safety invariant 1): each CHANGED managed gitlink target G must be
 * present in the inner store AND `isAncestor(G, Ri)`. A present-but-not-ancestor
 * G is `diverged`; a G still absent after an all-refs `fetch origin` (NEVER
 * fetch-by-sha — see roadmap §E) is `unreachable`. Both are DELIBERATE
 * conservative rejects (Tier-2), never a land.
 */
export async function classifyOuterGitlinkDiff(
  args: ClassifyOuterGitlinkArgs,
): Promise<OuterGitlinkClassification> {
  const {
    outerGitOps,
    innerGitOps,
    outerRef,
    baseOuterSha,
    innerLandingSha,
    managedGitlinkPaths,
    gitRemote,
  } = args;
  try {
    const split = await outerGitOps.splitGitlinkDiff(outerRef, baseOuterSha, managedGitlinkPaths);
    if (split === null) return { kind: "legacy", reason: "outer split failed" };
    // A member that doesn't touch a MANAGED gitlink keeps the untouched legacy
    // rebase (byte-identical) — covers `.gitmodules`-only, pure-source, and the
    // empty branch.
    if (split.gitlinkTargets.size === 0) {
      return { kind: "legacy", reason: "no managed gitlink hunk" };
    }

    for (const [gitlinkPath, target] of split.gitlinkTargets) {
      // ── presence probe (INNER store), before the fetch ──
      let present: boolean;
      try {
        present = await innerGitOps.objectPresent(target);
      } catch {
        return { kind: "legacy", reason: "present-probe error" };
      }
      if (!present) {
        // Absent locally: an ALL-REFS fetch (never fetch-by-sha), then re-probe.
        // A fetch transport/auth error is transient → fail-open (never a
        // terminal reject).
        try {
          await innerGitOps.fetch(gitRemote);
        } catch {
          return { kind: "legacy", reason: "inner fetch transport error" };
        }
        try {
          present = await innerGitOps.objectPresent(target);
        } catch {
          return { kind: "legacy", reason: "present-probe error" };
        }
        if (!present) return { kind: "unreachable", path: gitlinkPath, target };
      }
      // ── ancestor gate (INNER-repo relation) ──
      let ancestor: boolean;
      try {
        ancestor = await innerGitOps.isAncestor(target, innerLandingSha);
      } catch {
        // isAncestor THROWS on exit ≠ 0/1 (bad object → 128). Catch it here so
        // it never bubbles into `assembleGroup`'s catch as an unclassified
        // `assembly_error`.
        return { kind: "legacy", reason: "isAncestor threw" };
      }
      if (!ancestor) return { kind: "diverged", path: gitlinkPath, target };
    }

    // Every managed target is present + ancestor-of-Ri: strip the gitlink
    // hunk(s). Empty source ⇒ pure bump; else normalize the source patch.
    return split.sourcePaths.length === 0
      ? { kind: "pure_bump" }
      : { kind: "normalize", sourcePaths: split.sourcePaths };
  } catch (err) {
    return { kind: "legacy", reason: errText(err) };
  }
}

// ─── The main-gitlink invariant gate (campaign 2026-08-30 §S2) ────────

/** The five facts every DECIDED verdict carries. */
export interface MainGitlinkFacts {
  gitlinkPath: string;
  /** The 160000 target committed on outer main. */
  target: string;
  /** Live outer main — the commit whose gitlink was read (a LABEL, no git call). */
  outerMainSha: string;
  /** Live inner main (`baseInnerSha`) — the HEALTH comparand. */
  innerMainSha: string;
  /** `Ri`, the inner commit this group would land — the LANDING comparand. */
  landingInnerSha: string;
}

export type MainGitlinkVerdict =
  /** HEALTH holds (⟹ landing holds). Main is sane; nothing to record. */
  | ({ kind: "holds" } & MainGitlinkFacts)
  /**
   * HEALTH fails, LANDING holds. Main is dangling RIGHT NOW — something pushed
   * a gitlink past the train — but `Ri` contains the target, so this group's
   * land moves the pointer forward and repairs the lane. The incident opens;
   * assembly proceeds. `presence` is always "present": an absent object cannot
   * be an ancestor of anything.
   */
  | ({ kind: "heals"; presence: "present" } & MainGitlinkFacts)
  /**
   * Both fail. Landing would move the gitlink off the commit outer main names.
   * The incident opens; the group is rejected.
   *  `present`: in the inner store, but on neither inner main nor `Ri`.
   *  `absent`:  still missing after an all-refs fetch — never pushed, or gone.
   */
  | ({ kind: "dangling"; presence: "present" | "absent" } & MainGitlinkFacts)
  /** No probe decided. Fail open: no gate, no incident, no resolve. */
  | {
      kind: "undecided";
      gitlinkPath: string;
      outerMainSha: string;
      innerMainSha: string;
      landingInnerSha: string;
      detail: string;
    };

export interface MainGitlinkGateArgs {
  /** Bound to the outer worktree, which MUST be sitting at live outer main. */
  outerGitOps: GitOps;
  /** Bound to the inner worktree; its object store holds inner main and `Ri`. */
  innerGitOps: GitOps;
  gitlinkPath: string;
  /** Live outer main — a LABEL only (no git call); names the commit judged. */
  outerMainSha: string;
  /** Live inner main — `baseInnerSha`. The HEALTH comparand. */
  innerMainSha: string;
  /** `Ri`. The LANDING comparand. Equals `innerMainSha` on the synthetic-inner arm. */
  landingInnerSha: string;
  gitRemote: string;
}

/**
 * Campaign 2026-08-30 §S2. TWO questions about one gitlink, answered in one
 * pass:
 *
 *   HEALTH  — is outer main's committed gitlink target on inner main RIGHT NOW?
 *             A property of the LANE, true or false independent of any group.
 *             Drives the durable incident.
 *   LANDING — is that target contained in `Ri`, the inner commit this group
 *             would land? Step 8 authors the committed gitlink to `Ri`, so this
 *             is exactly "would landing move the pointer off the commit main
 *             names?" Drives the gate.
 *
 * They are not the same question and must not share a predicate: a group whose
 * inner already CONTAINS the target heals a dangling main, and gating on health
 * would reject the only cure the train can take.
 *
 * HEALTH ⟹ LANDING is a theorem, not a coincidence: `Ri` is `innerRef` rebased
 * onto `baseInnerSha`, so `baseInnerSha` is always an ancestor of `Ri` (and
 * equals it on the synthetic-inner arm). The impossible fourth combination —
 * healthy main, unsafe landing — is therefore not representable in the verdict
 * above, and the probe order exploits it: a true HEALTH answer skips the
 * LANDING probe. `group-main-gitlink-gate.test.ts` pins that premise on all
 * three assembly arms, because the short-circuit is a CORRECTNESS dependency:
 * an `Ri` that stopped descending from `baseInnerSha` would make this report a
 * safe landing it never measured.
 *
 * The MIRROR of what group-recovery.ts asks. Recovery asks whether outer's
 * gitlink can roll FORWARD onto a landed inner (inner ahead of outer). This
 * asks whether outer main's committed gitlink is reachable from the inner side
 * at all (outer ahead of inner). Design lock 6: this check watches
 * `outer_ahead_of_inner`; the other direction is covered by `orphaned_inner`.
 *
 * DETECTION ONLY — reads git state, never mutates a worktree, ref, or DB. The
 * whole body is wrapped so no probe error can escape into `assembleGroup`'s
 * catch-all: an escaped throw would surface as `assembly_error`, which reports
 * "nothing was decided" about a check that ran. Design lock 5: fail OPEN on an
 * undecided check, hard-gate on a decided one.
 *
 * Cost on a healthy lane: 3 git QUERIES (`ls-tree`, `cat-file -e`, `merge-base
 * --is-ancestor`) — 5 processes, because `objectPresent` and `isAncestor` each
 * prefix theirs with a `rev-parse --show-toplevel`. A 4th `is-ancestor` and, on
 * the absent branch, an all-refs fetch happen only once main is already broken.
 */
export async function checkMainGitlinkInvariant(
  args: MainGitlinkGateArgs,
): Promise<MainGitlinkVerdict> {
  const {
    outerGitOps,
    innerGitOps,
    gitlinkPath,
    outerMainSha,
    innerMainSha,
    landingInnerSha,
    gitRemote,
  } = args;
  const site = { gitlinkPath, outerMainSha, innerMainSha, landingInnerSha };
  const undecided = (detail: string): MainGitlinkVerdict => ({
    kind: "undecided",
    ...site,
    detail,
  });

  try {
    // ── 1. what outer main COMMITS at the managed path (HEAD-bound by
    //       contract; the caller guarantees HEAD == outerMainSha) ──
    let target: string;
    try {
      target = await outerGitOps.readSubmoduleGitlink(gitlinkPath);
    } catch (err) {
      // This also swallows the legitimate "no 160000 entry here" case — a lane
      // configured with a gitlinkPath outer main does not carry. A
      // misconfiguration and a git failure are equally UNDECIDED, and neither
      // may reject a group.
      return undecided(`could not read outer main's gitlink at ${gitlinkPath}: ${errText(err)}`);
    }
    const facts: MainGitlinkFacts = { ...site, target };

    // ── 2-3. presence in the INNER store, then ONE all-refs fetch (never
    //         fetch-by-sha) and a re-probe ──
    let present: boolean;
    try {
      present = await innerGitOps.objectPresent(target);
    } catch (err) {
      return undecided(`present-probe error: ${errText(err)}`);
    }
    if (!present) {
      try {
        await innerGitOps.fetch(gitRemote);
      } catch (err) {
        // Transport/auth is transient — never a terminal reject.
        return undecided(`inner fetch transport error: ${errText(err)}`);
      }
      try {
        present = await innerGitOps.objectPresent(target);
      } catch (err) {
        return undecided(`present-probe error: ${errText(err)}`);
      }
      // No landing probe: an object the store does not hold is in no commit's
      // history, so both questions are already answered.
      if (!present) return { kind: "dangling", presence: "absent", ...facts };
    }

    // ── 4. HEALTH. isAncestor THROWS on exit ∉ {0,1}; catching it here is the
    //       single most important catch in this function. An unreadable
    //       ancestry is what group-recovery.ts ESCALATES on; inverted into a
    //       gate it must not reject, and must not open or close an incident. ──
    let healthy: boolean;
    try {
      healthy = await innerGitOps.isAncestor(target, innerMainSha);
    } catch (err) {
      return undecided(`health isAncestor threw: ${errText(err)}`);
    }
    // The happy path stops here — 3 spawns, and HEALTH ⟹ LANDING is what makes
    // the second probe redundant rather than skipped.
    if (healthy) return { kind: "holds", ...facts };

    // ── 5. LANDING. On the synthetic-inner arm (and after a no-op rebase)
    //       landingInnerSha IS innerMainSha, so the health answer already
    //       decided it; a second identical spawn would be pure waste. ──
    let willHold: boolean;
    if (landingInnerSha === innerMainSha) {
      willHold = healthy;
    } else {
      try {
        willHold = await innerGitOps.isAncestor(target, landingInnerSha);
      } catch (err) {
        return undecided(`landing isAncestor threw: ${errText(err)}`);
      }
    }

    return willHold
      ? { kind: "heals", presence: "present", ...facts }
      : { kind: "dangling", presence: "present", ...facts };
  } catch (err) {
    // Totality is the contract.
    return undecided(errText(err));
  }
}

/**
 * The `asm.detail` half of a `main_gitlink_dangling` reject: what was measured,
 * naming ALL FOUR commits the gate judged (outer main, the gitlink target,
 * inner main, and this group's landing inner `Ri`). The 2026-08-22 lesson
 * (§14.21/§14.22) is that "the rejection named no commit" is why three client
 * notes across seven weeks were each investigated as a conflict in the author's
 * change; this verdict depends on `Ri`, so omitting `Ri` would repeat it.
 *
 * Ends WITHOUT terminal punctuation: the reject composition appends
 * ` — <why>` next.
 */
export function describeDanglingMainGitlink(
  v: Extract<MainGitlinkVerdict, { kind: "dangling" }>,
): string {
  const head = `outer main ${v.outerMainSha} commits gitlink ${v.gitlinkPath} -> ${v.target}`;
  return v.presence === "present"
    ? `${head}; that commit is present in the inner repo but is on neither inner main ${v.innerMainSha} nor this group's landing inner ${v.landingInnerSha}, so landing would move the gitlink off it`
    : `${head}; that commit is absent from the inner repo even after an all-refs fetch, so it is on neither inner main ${v.innerMainSha} nor this group's landing inner ${v.landingInnerSha}`;
}
