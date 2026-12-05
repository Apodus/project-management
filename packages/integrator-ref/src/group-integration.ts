/**
 * Phase 7.3 Step 10 — group integration + assembled verify.
 *
 * Drives ONE forming cross-repo merge group through the atomic
 * bind → assemble → pickup → per-member attempt → CONCURRENT assembled verify
 * (the AND) sequence, stopping at the Step-10/11 seam:
 *   - all repos pass  → `ready_to_land` (worktrees held; Step 11 lands from them).
 *   - any repo fails  → reject the whole group (atomic, server-side), worktrees freed.
 *   - backpressure    → leave the group forming, nothing touched (retry next pass).
 *
 * Design references: §5.2 (assemble — done by Step 9's assembleGroup), §5.3
 * (per-repo verify against the assembled checkout, concurrent, AND-combined),
 * §6.6 (assembled-verify-fail → reject group, nothing landed), §3.3 (legal
 * transitions: forming→rejected for a PRE-pickup failure; integrating→rejected
 * for a POST-pickup verify failure).
 *
 * SYNTHETIC groups (cross-repo synthesize forms) flow through the SAME sequence
 * with one synthetic (PM-minted, ref-less) member, no forked code path:
 *   - SYNTHETIC-OUTER (inner-only, campaign 2026-06-10): binding maps the
 *     synthetic to the outer role with `outerRef: null`; the assembly skips the
 *     outer rebase (the outer candidate is synthesized as one gitlink-bump
 *     commit on live outer main).
 *   - SYNTHETIC-INNER (outer-only, campaign umbrella-widening P4, the mirror):
 *     binding maps the synthetic to the inner role with `innerRef: null`; the
 *     assembly skips the inner rebase (Ri = live inner main, the no-op inner)
 *     and the inner verify is short-circuited to a pass — the outer verify
 *     against Ri is the sole gate. The ancestry classifier gates the gitlink
 *     (ancestor→normalize+land; not-ancestor→gitlink_diverged; unreachable→
 *     gitlink_unreachable).
 * Verify / land / reject are identical, keyed by requestId.
 *
 * The lane-lock acquire/heartbeat/release lives in the scheduler wrapper
 * (batch.ts), exactly as runBatchOnce wraps its drain — this function assumes
 * the lock is already held and never touches it.
 */
import type { HostSlots } from "./host-slot.js";
import type { Logger } from "./logger.js";
import type { GitOps } from "./git-ops.js";
import type { Worktree } from "./worktree.js";
import {
  MERGE_INCIDENT_TYPE_BY_DIRECTION,
  type MergeIncidentView,
  type MergeRequestView,
} from "@pm/shared";
import type { PmClient, RejectCategory } from "./pm-client.js";
import {
  assembleGroup,
  type AssembledGroupErr,
  type AssembledGroupOk,
  type AssembleGroupDeps,
} from "./group-assembly.js";
import type { MainGitlinkVerdict } from "./git-ops.js";
import { categorize, declaredVerdict, failureExcerpt } from "./categorize.js";
import {
  NOT_ADMITTED_BACKOFF_MS,
  notAdmittedExit,
  notAdmittedRetryReason,
} from "./not-admitted.js";
import { postFlakeRetries } from "./flake-retries.js";
import {
  isRecordableRejection,
  tipKey,
  unchangedResubmissionReason,
  type RejectedTipLedger,
} from "./rejected-tips.js";
// Campaign 2026-08-15 §S1: the group lane is a second CALLER of the 2026-08-04
// kill seam's helpers, never a second copy of them.
import { isTerminalForUs, maybeOpenResolution, watcherTickMs, type BatchDeps } from "./batch.js";
import { errMessage } from "./loop.js";
import { assemblyResolutionEligibility } from "./resolution-eligibility.js";
import { chaosCrashPoint } from "./chaos.js";
import {
  runPipeline,
  toVerifyStepResults,
  type PipelineCacheCtx,
  type PipelineResult,
} from "./verify-pipeline.js";
import type { CacheMode, VerifyStep, VerifyStepResult } from "@pm/shared";
import { NOOP_PHASE_SPANS, type PhaseSpans } from "./phase-recorder.js";

// ─── Role-bound repo descriptor (config-declared role) ────────────────

/**
 * One linked repo, with its CONFIG-DECLARED role and a per-repo worktree pool
 * (the correlated pools assembleGroup leases from) + a clone for ref binding.
 * `resolveRefInClone` resolves a ref in this repo's clone (FIX 1 binding): it
 * returns the SHA if the ref exists in this repo, or null if it does not. The
 * scheduler builds this from each linkedRepo.
 */
export interface RepoLane {
  /** linkedRepos[].role — the AUTHORITATIVE role (NOT inferred). */
  role: "inner" | "outer";
  /** linkedRepos[].name (for logging). */
  name: string;
  /** Acquire one slot from THIS repo's pool (sync, null on exhaustion). */
  acquire(): Worktree | null;
  /** Release a slot back to THIS repo's pool. */
  release(wt: Worktree): void;
  /** Build a GitOps bound to a worktree path (the batch.ts factory). */
  gitOps(worktreePath: string): GitOps;
  /** Inner repo's gitlink path within the outer tree (POSIX). Only the
   *  role:"inner" lane carries a meaningful value; outer carries undefined. */
  gitlinkPath?: string;
  /**
   * Resolve `ref` in THIS repo's binding clone. Returns the SHA, or null when
   * the ref does not exist in this repo (FIX 1: commitSha is globally ~unique,
   * so it resolves in exactly one repo). MUST NOT throw on an absent ref.
   */
  resolveRefInClone(ref: string): Promise<string | null>;
}

// ─── Dependencies ─────────────────────────────────────────────────────

export interface GroupIntegrationDeps {
  pmClient: PmClient;
  logger: Logger;
  /** The two linked-repo lanes (exactly one inner + one outer). */
  innerLane: RepoLane;
  outerLane: RepoLane;
  /** The git remote name (e.g. "origin"), threaded to assembleGroup so the
   *  Direction-C detection can DWIM-resolve a bare outer branch ref. */
  gitRemote: string;
  /** Per-repo verify fallback when a member has no verifyCmd. */
  defaultVerifyCommand: string;
  verifyTimeoutSec: number;
  /**
   * A verify that ABORTS must not be graded as a pass: when non-empty, a step
   * passes only if it ALSO printed this string in the tail of its log. Empty
   * or absent leaves grading byte-identical to before.
   */
  verifySuccessSentinel?: string;
  /**
   * C4-P2: the host verify semaphore every verify of this lane runs under
   * (`UNBOUNDED_HOST_SLOTS` when lanes.json declares no `hostSlots`).
   */
  hostSlots: HostSlots;
  /** The not-admitted retry schedule (not-admitted.ts); default `NOT_ADMITTED_BACKOFF_MS`. */
  notAdmittedBackoffMs?: readonly number[];
  /**
   * Campaign 2026-08-15 §S1: the two kill-seam arms, in MILLISECONDS, same
   * units and same meaning as `BatchDeps`. `0`/absent disables that arm.
   * Until this campaign the cross-repo lane had NEITHER — it passed
   * `signal: undefined` to both pipelines — so a cancelled or hung grouped
   * verify burned to `verifyTimeoutSec` (9000s on game_one).
   */
  verifyCancelPollMs?: number;
  verifyStallMs?: number;
  /**
   * Campaign 2026-08-15 §R5: the Phase-7.6 resolver seam, threaded so a group
   * assembly conflict can reach it. Absent ⇒ group conflicts reject exactly as
   * before (which was the ONLY behaviour until this campaign — the group path
   * had no resolver call site at all).
   */
  resolver?: BatchDeps["resolver"];
  /** Integrator identity recorded on pickup (markGroupIntegrating). */
  integratorId?: string;
  /** Log directory for the per-attempt verify logs (per repo). */
  innerLogsDir?: string;
  outerLogsDir?: string;
  /**
   * PHASE 7.5 Step 6 (§6): the lane + cache config for the per-repo cache key.
   * The group keys each repo's pipeline on ITS OWN content-addressed TREE sha
   * (derived from Ri/Ro, which are COMMIT shas — CLARIFICATION A), distinct →
   * no cross-repo collision under one resource. Absent/false → cache off-path.
   */
  projectId?: string;
  resource?: string;
  cacheEnabled?: boolean;
  cacheMode?: CacheMode;
  /**
   * Campaign 2026-08-03 §P2: phase-timing spans, already scoped to this group's
   * id by the scheduler. OPTIONAL, and coalesced ONCE at function entry to a
   * non-nullable local — which is the whole point: `phases?.time(spec, fn)`
   * would short-circuit the entire call expression and SKIP `fn`, silently
   * deleting the operation it was meant to measure. With a non-nullable local
   * that bug is not expressible, and the ~26 test call sites that build these
   * deps as inline literals need no edit.
   */
  phases?: PhaseSpans;
  /**
   * Tips rejected on a defect (rejected-tips.ts): an unchanged resubmission is
   * refused with the previous reason before assembly. Absent → no refusal, no
   * record (byte-identical to before).
   */
  rejectedTips?: RejectedTipLedger;
}

// ─── Outcome union ────────────────────────────────────────────────────

export type GroupIntegrationOutcome =
  | {
      kind: "ready_to_land";
      assembled: AssembledGroupOk;
      innerMember: MergeRequestView;
      outerMember: MergeRequestView;
      innerAttemptId: string;
      outerAttemptId: string;
      Ri: string;
      Ro: string;
      // PHASE 7.5 FOLDED-FIX M1: the per-repo pipeline steps, threaded to the
      // passing-land completeAttempt in group-land.ts (pipeI/pipeO are out of
      // scope there — they only run here). Null if a repo produced no steps.
      innerSteps: VerifyStepResult[] | null;
      outerSteps: VerifyStepResult[] | null;
    }
  | { kind: "rejected"; reason: string }
  | { kind: "backpressure" };

// ─── Group input ──────────────────────────────────────────────────────

export interface GroupToIntegrate {
  id: string;
  members: MergeRequestView[];
}

// ─── Member→repo binding (FIX 1) ──────────────────────────────────────

interface MemberBinding {
  innerMember: MergeRequestView;
  outerMember: MergeRequestView;
  /**
   * The resolved inner ref to rebase (commitSha ?? branch). NULL ⇔ the inner
   * member is SYNTHETIC (an outer-only group, campaign umbrella-widening P4):
   * it carries no branch/commitSha — the assembly skips the inner rebase and
   * lands the outer with Ri = live inner main (the no-op inner).
   */
  innerRef: string | null;
  /**
   * NULL ⇔ the outer member is SYNTHETIC (an inner-only group): it carries no
   * branch/commitSha — the assembly skips the outer rebase and synthesizes the
   * outer gitlink-bump candidate on top of live outer main.
   */
  outerRef: string | null;
  gitlinkPath: string;
  /** Each real member's ref RESOLVED in its binding clone (null for a synthetic member): the submission's identity. */
  innerTip: string | null;
  outerTip: string | null;
}

/**
 * The identity ref to bind/rebase a member by: prefer commitSha (globally
 * ~unique — exists in exactly one repo) over branch. Returns null if a member
 * carries neither (a degenerate request — fail-loud at the call site).
 */
function memberIdentityRef(m: MergeRequestView): string | null {
  return m.commitSha ?? m.branch ?? null;
}

/**
 * FIX 1 — deterministic, config-declared role binding (NO ref-existence guess).
 *
 * For each of the group's 2 members, resolve its identity ref (commitSha-first)
 * in BOTH per-repo clones. Bind member→repo by which clone resolves the ref,
 * then take ROLE FROM CONFIG (the lane's declared role). FAIL LOUD on ambiguity:
 * a member that resolves in BOTH repos, or NEITHER, is not unambiguously
 * bindable → return an error (the caller rejects the group from FORMING).
 *
 * SYNTHETIC arm (cross-repo synthesize forms): when exactly ONE member is
 * `synthetic === true` (strict — undefined takes the legacy arm byte-identically),
 * the synthetic member's role is derived from WHERE the REAL member's identity
 * ref resolves:
 *   - real → INNER repo ⇒ inner-only `synthesizeOuter` group (campaign
 *     2026-06-10): the synthetic IS the outer; `outerRef` null so the assembly
 *     skips the outer rebase and synthesizes the gitlink bump on live outer main.
 *   - real → OUTER repo ⇒ outer-only `synthesizeInner` group (campaign
 *     umbrella-widening P4, the mirror): the synthetic IS the inner; `innerRef`
 *     null so the assembly skips the inner rebase and lands the outer with
 *     Ri = live inner main (the ancestry classifier gates the gitlink).
 * Two synthetic members, or a synthetic member that unexpectedly carries a ref,
 * fail loud. All failures stay PRE-pickup (forming→rejected, the existing path).
 *
 * Returns the bound inner/outer members + their rebase refs + the inner
 * gitlink path, or `{ ok:false, reason }` when binding is ambiguous/unresolvable.
 */
export async function bindMembersToRoles(
  members: MergeRequestView[],
  innerLane: RepoLane,
  outerLane: RepoLane,
): Promise<{ ok: true; binding: MemberBinding } | { ok: false; reason: string }> {
  if (members.length !== 2) {
    return {
      ok: false,
      reason: `merge group must have exactly 2 members for cross-repo integration; got ${members.length}`,
    };
  }

  // ── Synthetic partition (STRICT === true: undefined/false → the legacy arm
  //    below, byte-identically). ──
  const synthetics = members.filter((m) => m.synthetic === true);

  if (synthetics.length >= 2) {
    return {
      ok: false,
      reason: `group has ${synthetics.length} synthetic members; expected at most one`,
    };
  }

  if (synthetics.length === 1) {
    // ── SYNTHETIC-OUTER arm: the synthetic member IS the outer by construction. ──
    const synthetic = synthetics[0];
    const real = members.find((m) => m.synthetic !== true) as MergeRequestView;

    // Defense-in-depth: PM mints synthetic members ref-less; a ref here means
    // something upstream is broken — never guess, refuse.
    if (memberIdentityRef(synthetic) !== null) {
      return {
        ok: false,
        reason: `synthetic member ${synthetic.id} unexpectedly carries a branch/commitSha; refusing to integrate`,
      };
    }

    const ref = memberIdentityRef(real);
    if (!ref) {
      return {
        ok: false,
        reason: `could not unambiguously bind member ${real.id} to inner/outer repo: member has neither commitSha nor branch`,
      };
    }
    // Resolve the REAL member's identity ref in BOTH binding clones
    // (commitSha-first, the existing helper) — same fail-loud matrix as the
    // legacy arm, plus the outer-only guidance case.
    const [inInner, inOuter] = await Promise.all([
      innerLane.resolveRefInClone(ref),
      outerLane.resolveRefInClone(ref),
    ]);
    const resolvesInner = inInner !== null;
    const resolvesOuter = inOuter !== null;

    if (resolvesInner && resolvesOuter) {
      return {
        ok: false,
        reason: `could not unambiguously bind member ${real.id} to inner/outer repo: ref "${ref}" resolves in BOTH repos`,
      };
    }
    if (!resolvesInner && !resolvesOuter) {
      return {
        ok: false,
        reason: `could not unambiguously bind member ${real.id} to inner/outer repo: ref "${ref}" resolves in NEITHER repo`,
      };
    }
    // The gitlink path is a property of the inner repo regardless of WHICH
    // member is inner (shared with the legacy arm, unchanged).
    const gitlinkPath = innerLane.gitlinkPath;
    if (!gitlinkPath) {
      return {
        ok: false,
        reason: `inner linked repo "${innerLane.name}" has no gitlinkPath configured; cannot assemble the group`,
      };
    }

    if (!resolvesInner) {
      // OUTER only (Tier-3, campaign umbrella-widening P4): the real member is
      // the OUTER; the synthetic is the INNER. innerRef null ⇒ the assembly
      // skips the inner rebase and lands the outer with Ri = live inner main
      // (the no-op inner). The ancestry classifier gates the gitlink at
      // assembly (ancestor→normalize+land; not-ancestor→gitlink_diverged;
      // unreachable→gitlink_unreachable) — this is the mirror of the inner-only
      // synthesize_outer bind.
      return {
        ok: true,
        binding: {
          innerMember: synthetic,
          outerMember: real,
          innerRef: null,
          outerRef: ref,
          gitlinkPath,
          innerTip: null,
          outerTip: inOuter,
        },
      };
    }

    // INNER only — bind: real member is the inner, synthetic is the outer,
    // outerRef null (the assembly skips the outer rebase).
    return {
      ok: true,
      binding: {
        innerMember: real,
        outerMember: synthetic,
        innerRef: ref,
        outerRef: null,
        gitlinkPath,
        innerTip: inInner,
        outerTip: null,
      },
    };
  }

  // ── LEGACY arm (0 synthetic members): two real members, both bound by ref
  //    resolution — UNCHANGED. ──
  let innerMember: MergeRequestView | undefined;
  let outerMember: MergeRequestView | undefined;
  let innerTip: string | null = null;
  let outerTip: string | null = null;

  for (const m of members) {
    const ref = memberIdentityRef(m);
    if (!ref) {
      return {
        ok: false,
        reason: `could not unambiguously bind member ${m.id} to inner/outer repo: member has neither commitSha nor branch`,
      };
    }
    // Resolve the SAME identity ref in BOTH clones. commitSha-first means a
    // SHA resolves in exactly one repo; a bare branch name could in theory
    // resolve in both — that is exactly the ambiguity we FAIL LOUD on.
    const [inInner, inOuter] = await Promise.all([
      innerLane.resolveRefInClone(ref),
      outerLane.resolveRefInClone(ref),
    ]);
    const resolvesInner = inInner !== null;
    const resolvesOuter = inOuter !== null;

    if (resolvesInner && resolvesOuter) {
      return {
        ok: false,
        reason: `could not unambiguously bind member ${m.id} to inner/outer repo: ref "${ref}" resolves in BOTH repos`,
      };
    }
    if (!resolvesInner && !resolvesOuter) {
      return {
        ok: false,
        reason: `could not unambiguously bind member ${m.id} to inner/outer repo: ref "${ref}" resolves in NEITHER repo`,
      };
    }
    // ROLE FROM CONFIG: bind to the lane (inner/outer) whose clone resolved it.
    if (resolvesInner) {
      if (innerMember) {
        return {
          ok: false,
          reason: `could not unambiguously bind members to inner/outer repo: two members both bound to the inner repo`,
        };
      }
      innerMember = m;
      innerTip = inInner;
    } else {
      if (outerMember) {
        return {
          ok: false,
          reason: `could not unambiguously bind members to inner/outer repo: two members both bound to the outer repo`,
        };
      }
      outerMember = m;
      outerTip = inOuter;
    }
  }

  if (!innerMember || !outerMember) {
    return {
      ok: false,
      reason: `could not unambiguously bind members to inner/outer repo: missing an inner or outer member after binding`,
    };
  }

  const gitlinkPath = innerLane.gitlinkPath;
  if (!gitlinkPath) {
    return {
      ok: false,
      reason: `inner linked repo "${innerLane.name}" has no gitlinkPath configured; cannot assemble the group`,
    };
  }

  return {
    ok: true,
    binding: {
      innerMember,
      outerMember,
      // innerRef/outerRef are the rebase refs assembleGroup uses
      // (commitSha ?? branch — already validated non-null above).
      innerRef: memberIdentityRef(innerMember) as string,
      outerRef: memberIdentityRef(outerMember) as string,
      gitlinkPath,
      innerTip,
      outerTip,
    },
  };
}

// ─── Verify categorization → reject category ──────────────────────────

interface VerifyOutcome {
  exitCode: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  logPath: string;
  durationMs: number;
}

const LOG_EXCERPT_CAP = 4096;

function summaryLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim().length > 0);
  return (line ?? "").trim().slice(0, 500);
}

/**
 * The synthetic PASS PipelineResult for a NO-OP inner (a lone-outer group,
 * campaign umbrella-widening P4). innerRef === null ⇒ Ri === live inner main,
 * an already-landed-and-verified tree, so the inner verify is short-circuited
 * (see the verify site). Shaped so the downstream consumers behave exactly like
 * a real single-step pass: `outcome === "pass"`, no `failingStep`, one passing
 * step whose empty `logPath`/`treeSha`/`stepConfigSha` map through
 * `toVerifyStepResults` to a `logUrl: undefined` / empty-string wire shape (the
 * schema allows empty strings there). No verify actually ran.
 */
function syntheticInnerPass(): PipelineResult {
  return {
    outcome: "pass",
    failingStep: null,
    steps: [
      {
        stepId: "verify",
        outcome: "pass",
        durationMs: 0,
        // Campaign 2026-08-03 §P2: zeros because NOTHING RAN. The verify-span
        // emitter skips this pass entirely rather than recording a 0 ms sample —
        // a fabricated sample would drag the verify phase's p50 toward zero on
        // every lone-outer group.
        startedAtMs: Date.now(),
        wallMs: 0,
        waveIndex: 0,
        cached: false,
        treeSha: "",
        stepConfigSha: "",
        verify: {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          durationMs: 0,
          timedOut: false,
          logPath: "",
        },
      },
    ],
  };
}

/**
 * Campaign 2026-08-03 §P2: record one `verify` span per pipeline step for ONE
 * repo of an assembled group. The role rides BOTH the label (so P3 can split
 * inner from outer) and `detail` (so a consumer that groups by step id alone
 * can still tell them apart).
 *
 * `wallMs`, never `durationMs`: on a cache HIT the latter is the ORIGINAL run's
 * duration, which would report a 26-minute verify for a pass that spent
 * milliseconds on a lookup.
 */
/**
 * The machine queue's exit when every repo that failed ON ITS OWN was never
 * admitted (a sibling stopped by the infra cut has no verdict of its own); null
 * for a pass, a killed pass, or any repo that failed after it ran.
 */
function groupNotAdmitted(v: {
  pipeI: PipelineResult;
  pipeO: PipelineResult;
  abortState: GroupAbortState;
  cut: { by: "inner" | "outer" | null };
}): { exit: number; inner: boolean; outer: boolean } | null {
  if (v.abortState.reason !== null) return null;
  const inner = v.pipeI.outcome === "fail" && v.cut.by !== "outer";
  const outer = v.pipeO.outcome === "fail" && v.cut.by !== "inner";
  let exit: number | null = null;
  for (const r of [inner ? v.pipeI : null, outer ? v.pipeO : null]) {
    if (r === null) continue;
    const e = notAdmittedExit((r.failingStep ?? r.steps[0]).verify);
    if (e === null) return null;
    exit ??= e;
  }
  return exit === null ? null : { exit, inner, outer };
}

function recordRepoVerify(
  phases: PhaseSpans,
  pipeline: PipelineResult,
  role: "inner" | "outer",
  requestId: string,
  attemptId: string,
): void {
  for (const step of pipeline.steps) {
    phases.record({
      phase: "verify",
      label: `${role}:${step.stepId}`,
      requestId,
      attemptId,
      startedAtMs: step.startedAtMs,
      durationMs: step.wallMs,
      detail: {
        role,
        cached: step.cached,
        outcome: step.outcome,
        // The two repos verify CONCURRENTLY (the Promise.all below), and within
        // a repo a wave does too — so these durations OVERLAP and must never be
        // summed into an elapsed time.
        concurrent: true,
        waveIndex: step.waveIndex,
        ...(step.cached ? { cachedDurationMs: step.durationMs } : {}),
      },
    });
  }
}

// ─── The group verify kill seam (campaign 2026-08-15 §S1) ────────────

/** Why a group verify was killed from outside. */
type GroupAbortReason = "request_cancelled" | "output_stall";

interface GroupAbortState {
  reason: GroupAbortReason | null;
  detail: string;
}

/**
 * Watch ONE group's in-flight verify and abort BOTH repos when it can no
 * longer produce a useful result (campaign 2026-08-15 §S1 — the cross-repo half
 * of the 2026-08-04 campaign).
 *
 * Simpler than the batch watcher it mirrors: a group lane processes one group
 * per call with no admit/drain loop and no speculative suffix, so there is one
 * controller, one liveness box and one decision — kill the whole group or
 * nothing. **A group is an atom:** a half-verified group is meaningless, so a
 * kill always takes both repos. (That is NOT in tension with the "do NOT abort
 * the sibling on first-fail" rule at the verify site: that rule is about a repo
 * FAILING on its own merits, where each attempt is owed a truthful outcome.
 * An external cancel or a stall dooms the whole group either way.)
 *
 * **The placement is load-bearing.** This must only run once the group is
 * `integrating` and its members have been picked up — which is why it is
 * started immediately around the verify await, after `markGroupIntegrating` and
 * `startAttempt`. `isTerminalForUs` treats `queued` as terminal, which is
 * correct after pickup and catastrophically wrong before it: run this during
 * assembly, when members are still `queued`, and it would kill every group.
 *
 * Synthetic members are skipped — a PM-minted ref-less member has no request of
 * its own to be cancelled.
 *
 * Fails OPEN exactly like the batch arm: only a positive, successful read of a
 * terminal status may kill; every read failure leaves the verify running.
 */
function startGroupVerifyWatcher(opts: {
  members: { id: string; synthetic?: boolean }[];
  groupId: string;
  controller: AbortController;
  liveness: { lastOutputAt: number };
  state: GroupAbortState;
  pmClient: PmClient;
  logger: Logger;
  pollMs: number;
  stallMs: number;
}): { stop: () => void } {
  const { pollMs, stallMs } = opts;
  const tickMs = watcherTickMs(pollMs, stallMs);
  if (tickMs === 0) return { stop: (): void => {} };

  const realMembers = opts.members.filter((m) => m.synthetic !== true);
  let inTick = false;
  let lastCancelPollAt = 0;

  const fire = (reason: GroupAbortReason, detail: string): void => {
    if (opts.state.reason !== null) return; // already firing; do not re-decide
    opts.state.reason = reason;
    opts.state.detail = detail;
    opts.logger.warn({ groupId: opts.groupId, reason, detail }, "killing in-flight group verify");
    opts.controller.abort();
  };

  const timer = setInterval(() => {
    if (inTick) return;
    inTick = true;
    void (async () => {
      try {
        if (opts.state.reason !== null) return;

        // ── STALL ARM: local arithmetic first, so a PM outage can never delay
        //    or prevent it. One box for both repos, so "either repo is still
        //    talking" counts as alive — which is the honest reading of a
        //    concurrent two-repo verify.
        if (stallMs > 0) {
          const silentMs = Date.now() - opts.liveness.lastOutputAt;
          if (silentMs > stallMs) {
            fire(
              "output_stall",
              `group verify produced no output for ${Math.round(silentMs / 1000)}s ` +
                `(threshold verify_stall_sec=${Math.round(stallMs / 1000)}s); killed. ` +
                `If this build legitimately goes quiet for that long, raise verify_stall_sec.`,
            );
            return;
          }
        }

        // ── CANCELLATION ARM, rate-limited to its own cadence. ──
        if (pollMs <= 0) return;
        if (Date.now() - lastCancelPollAt < pollMs) return;
        lastCancelPollAt = Date.now();

        for (const member of realMembers) {
          let status: string;
          try {
            const view = await opts.pmClient.getMergeRequest(member.id);
            status = view.status;
          } catch (err) {
            // FAIL OPEN: any read failure leaves the verify running.
            opts.logger.debug?.(
              { groupId: opts.groupId, requestId: member.id, err: errMessage(err) },
              "group cancellation poll failed; leaving verify running",
            );
            continue;
          }
          if (isTerminalForUs(status)) {
            fire(
              "request_cancelled",
              `member ${member.id} is no longer integrating (${status}); the group cannot land`,
            );
            return;
          }
        }
      } catch (err) {
        opts.logger.debug?.(
          { groupId: opts.groupId, err: errMessage(err) },
          "group verify watcher tick threw; ignored",
        );
      } finally {
        inTick = false;
      }
    })();
  }, tickMs);
  timer.unref?.();

  return { stop: (): void => clearInterval(timer) };
}

// ─── assembly reason → wire reject category ───────────────────────────

/**
 * A Record, NOT a ternary chain with a trailing `: "other"`. That fallback was
 * the same design lock 4 violation the assembly catch-all was, one level up: a
 * reason added later silently inherited "other", which is exactly how the
 * gitlink categories became invisible before their own campaign. Omission here
 * is now a compile error.
 *
 * Keyed on `AssembledGroupErr["reason"]` (the PRODUCER) rather than the
 * `resolution-eligibility.ts` mirror, so this map cannot drift from what
 * assembly can actually return.
 *
 * Deliberately NOT folded into `resolution-eligibility.ts`: that module's value
 * is being a standalone statement of RESOLVER policy, and `RejectCategory` is a
 * wire type — folding it in would make the policy file depend on transport.
 */
export const ASSEMBLY_REJECT_CATEGORY: Record<AssembledGroupErr["reason"], RejectCategory> = {
  // Unreachable: backpressure returns above, before this map is read. Listed
  // because the Record demands every key — an honest dead entry beats a cast.
  backpressure: "other",
  inner_conflict: "conflict",
  outer_conflict: "conflict",
  gitlink_diverged: "gitlink_diverged",
  gitlink_unreachable: "gitlink_unreachable",
  // The §11 assertion. No dedicated wire value; unchanged from the ternary.
  gitlink_mismatch: "other",
  main_gitlink_dangling: "main_gitlink_dangling",
  assembly_error: "assembly_error",
};

// ─── §S2 main-gitlink observation + cure text (campaign 2026-08-30) ───

/** What `observeMainGitlink` needs. A subset of GroupIntegrationDeps, so the
 *  helper can be reasoned about (and, in the tests, driven) on its own. */
interface MainGitlinkObserverCtx {
  pmClient: PmClient;
  logger: Logger;
  /** Absent ⇒ an unconfigured caller: observe nothing, open nothing, close nothing. */
  projectId?: string;
  innerLane: RepoLane;
  outerLane: RepoLane;
}

/**
 * Close every OPEN `dangling_gitlink` incident belonging to THIS lane, recording
 * that the invariant was OBSERVED to hold — never that the train applied a cure
 * (design lock 2: for this direction a human picks the cure, the train only
 * looks). Returns how many rows actually closed.
 *
 * Two call sites observe that same fact from opposite sides, which is why this
 * is one function and not two loops:
 *   - `observeMainGitlink`'s `holds` branch — a later assembly MEASURED the lane
 *     and found it sane;
 *   - the cross-repo land in `batch.ts` — the group that just landed CARRIED the
 *     cure, so the row is stale the instant both pushes return.
 *
 * The TYPE filter is load-bearing in one direction (an `orphaned_inner` is a
 * DIFFERENT broken invariant neither caller has measured, and it is the input to
 * the §7.2 rollforward sweep), and the REPO filter in the other
 * (`listMergeIncidents` has no repo filter, and a project with two cross-repo
 * lanes must not close the other lane's incident).
 *
 * NEVER THROWS, and that is a contract this body has to keep structurally rather
 * than by luck: the land call site sits inside `runGroupLaneOnce`'s try, so an
 * escaping error would downgrade a `landed` return to `{ kind: "error" }` —
 * reporting a successful atomic land as a failure. Every PM call is wrapped; a
 * failure is `debug` + "retry next pass" (the `recoverOrphanedInner` precedent)
 * and the row simply stays open for the next observation.
 */
export async function resolveDanglingGitlinkIncidents(
  ctx: { pmClient: PmClient; logger: Logger; projectId: string },
  lane: { innerRepo: string; outerRepo: string },
  resolution: {
    groupId: string;
    /** The note stored on the row. A function of the incident so it can name
     *  WHICH dangling target closed — §14.21's lesson is that a message naming
     *  no commit survives three investigations. */
    note: (incident: MergeIncidentView) => string;
    /** Each caller observed the cure a different way and must say which. */
    logMsg: string;
    /** Extra structured fields for that log (the observation's own evidence). */
    logFields?: Record<string, unknown>;
  },
): Promise<number> {
  const { pmClient, logger, projectId } = ctx;
  const { groupId } = resolution;
  let open: MergeIncidentView[];
  try {
    open = await pmClient.listMergeIncidents(projectId, {
      state: "open",
      type: MERGE_INCIDENT_TYPE_BY_DIRECTION.outer_ahead_of_inner,
    });
  } catch (err) {
    // Nothing observed, nothing changed; the next pass retries. Debug, per
    // recoverOrphanedInner's "retry next pass" precedent.
    logger.debug(
      { groupId, err: errMessage(err) },
      "listMergeIncidents failed while observing the main-gitlink invariant (retry next pass)",
    );
    return 0;
  }
  let resolved = 0;
  for (const incident of open) {
    if (incident.innerRepo !== lane.innerRepo || incident.outerRepo !== lane.outerRepo) continue;
    try {
      await pmClient.resolveIncident(incident.id, {
        // NOT auto_rollforward: that mode asserts the train PUSHED a recovery,
        // and on neither of these paths did it. The train observed a cure.
        mode: "auto_observed",
        resolvedByGroupId: groupId,
        note: resolution.note(incident),
      });
      resolved += 1;
      // INFO, not debug: an incident whose type declares `curedBy: "human"`
      // just closed, and its open logged warn + escalation. Closing it silently
      // would leave no operator-visible trace — the observability gap this
      // campaign is against.
      logger.info(
        {
          groupId,
          incidentId: incident.id,
          incidentTarget: incident.orphanedSha,
          ...resolution.logFields,
        },
        resolution.logMsg,
      );
    } catch (err) {
      // The row stays open; the next pass tries again. One failure must not
      // abort the loop over the others.
      logger.debug(
        { groupId, incidentId: incident.id, err: errMessage(err) },
        "resolveIncident failed while observing the main-gitlink invariant (retry next pass)",
      );
    }
  }
  return resolved;
}

/**
 * Record what the §S2 gate measured about the LANE, in both directions.
 *
 * Driven by the HEALTH half of the verdict, never by the reject path, and
 * called ABOVE the `asm.ok` branch on purpose: a `heals` group is a SUCCESSFUL
 * assembly of a BROKEN lane, and hanging the open off the reject path would
 * lose exactly the case the train repairs — `pm_list_merge_incidents` would
 * again say "No merge incidents" about a lane that had one.
 *
 * Non-fatal by construction (the `noteOuterConverted` precedent): every PM call
 * is wrapped, and nothing here can change an outcome. Returns the incident id
 * the reject text names, or null when nothing was opened.
 *
 * Idempotence is ENTIRELY the server's: PM dedups OPEN incidents on
 * (project, type, innerRepo, outerRepo, orphanedSha, groupId), all stable
 * across passes here, so a blocked lane calling this every pass opens one row
 * and a restarted daemon cannot duplicate. This helper keeps no state.
 */
async function observeMainGitlink(
  ctx: MainGitlinkObserverCtx,
  groupId: string,
  verdict: MainGitlinkVerdict | undefined,
): Promise<{ incidentId: string | null }> {
  const { pmClient, logger, projectId, innerLane, outerLane } = ctx;

  if (verdict?.kind === "undecided") {
    // WARN, not debug: a persistently undecided probe means the gate is
    // protecting nothing, and an operator needs to know. Design lock 5 — it
    // opens no incident and closes none either.
    logger.warn(
      { groupId, ...verdict },
      "main-gitlink invariant check could not decide; proceeding with the pre-gate behaviour (fail-open)",
    );
  }
  if (!projectId || verdict === undefined || verdict.kind === "undecided") {
    return { incidentId: null };
  }

  if (verdict.kind === "holds") {
    // The lane is sane again — close whatever this direction left open. The
    // list/filter/resolve half lives in `resolveDanglingGitlinkIncidents` below,
    // because the group LAND observes the very same fact from the other side.
    await resolveDanglingGitlinkIncidents(
      { pmClient, logger, projectId },
      { innerRepo: innerLane.name, outerRepo: outerLane.name },
      {
        groupId,
        note: () =>
          `Observed cured during group ${groupId}: outer main ${verdict.outerMainSha} commits ` +
          `gitlink ${verdict.gitlinkPath} -> ${verdict.target}, which is reachable from inner ` +
          `main ${verdict.innerMainSha}. The train observed this; it did not apply a cure.`,
        logMsg:
          "main-gitlink invariant holds again; dangling_gitlink incident resolved (observed, not applied)",
        logFields: {
          target: verdict.target,
          outerMainSha: verdict.outerMainSha,
          innerMainSha: verdict.innerMainSha,
        },
      },
    );
    return { incidentId: null };
  }

  // `dangling` or `heals` — main is broken RIGHT NOW either way.
  try {
    const { incident, created } = await pmClient.openIncident({
      projectId,
      // Design lock 6 at the call site: declare the DIRECTION measured and let
      // the row type follow. Resolves to "dangling_gitlink".
      type: MERGE_INCIDENT_TYPE_BY_DIRECTION.outer_ahead_of_inner,
      innerRepo: innerLane.name,
      outerRepo: outerLane.name,
      // orphaned_sha carries the DANGLING GITLINK TARGET for this type. The
      // column name predates the second direction; @pm/shared's
      // MERGE_INCIDENT_TYPE_INFO.dangling_gitlink.shaMeaning is the documented
      // reuse, in the one place every renderer reads.
      orphanedSha: verdict.target,
      // LANE-SCOPED: no group produced this state and no request is responsible
      // for it. A group link would tie a standing property of main to whichever
      // request happened to be queued first, and would defeat the server's
      // open-incident dedup (groupId participates in the key) — one incident
      // per pass on a blocked lane.
      groupId: null,
      innerRequestId: null,
      // No task comment: on the reject path the author already receives a
      // merge_rejection naming this incident, and on the `heals` path no task
      // is involved at all.
      taskId: null,
    });
    if (!created) {
      logger.debug(
        { groupId, incidentId: incident.id, verdict: verdict.kind },
        "dangling_gitlink incident already open; nothing new to announce",
      );
    } else if (verdict.kind === "heals") {
      // INFO and NO escalation: no human action is required, and the alert
      // channel must not page for something this very land fixes.
      logger.info(
        {
          groupId,
          incidentId: incident.id,
          target: verdict.target,
          outerMainSha: verdict.outerMainSha,
          innerMainSha: verdict.innerMainSha,
          landingInnerSha: verdict.landingInnerSha,
        },
        "outer main's gitlink is not on inner main; this group's landing inner contains it, so the land repairs the lane",
      );
    } else {
      logger.warn(
        {
          groupId,
          incidentId: incident.id,
          escalation: true,
          target: verdict.target,
          presence: verdict.presence,
          outerMainSha: verdict.outerMainSha,
          innerMainSha: verdict.innerMainSha,
          landingInnerSha: verdict.landingInnerSha,
        },
        "outer main's gitlink is not reachable from inner main; the lane is blocked until it is cured",
      );
    }
    return { incidentId: incident.id };
  } catch (err) {
    logger.warn(
      { groupId, err: errMessage(err) },
      "openIncident(dangling_gitlink) failed (non-fatal); continuing",
    );
    return { incidentId: null };
  }
}

/**
 * The one thing S2 APPENDS to a group reject: the cure, how to submit it, and
 * the incident that tracks the lane. Empty for every other reason.
 *
 * Ownership across three authors, so nothing is said twice: S4 owns the
 * incident's own `summary()`, S3 owns the `why` (the finding and the verdict),
 * and this owns the detail's cure half. It repeats none of the `why`'s clauses
 * — a test pins each at exactly one occurrence in the composed paragraph.
 *
 * BEGINS with ". " on purpose: `verdict.why` is a clause and the composition
 * leaves it unterminated, so appending a sentence without supplying the
 * terminator would produce a run-on.
 *
 * The prescribed submission is CONSTRUCTIBLE, which took two corrections to get
 * right. `synthesize_outer: true` is required for a single-member group
 * (mcp-server merge-groups.ts) — without it the submission 400s. And the
 * condition is FAST-FORWARD, not merely "inner main is an ancestor": `git
 * rebase <base>` preserves the checked-out commits only when the range is ALSO
 * linear, so a branch built the obvious way on a diverged main
 * (`checkout -b cure <main>; merge <target>`) has main as an ancestor, contains
 * the target, passes an ancestor-only check — and is then flattened, rewriting
 * the target, rejecting the author for following our own instructions.
 * Reachability is therefore stated as contingent on THE CHECK rather than on
 * descent: a `<target>` that is itself a merge commit descends from inner main
 * and still admits no satisfying branch.
 */
function mainGitlinkCureText(asm: AssembledGroupErr, incidentId: string | null): string {
  if (asm.reason !== "main_gitlink_dangling") return "";
  const v = asm.evidence;
  const check =
    `git merge-base --is-ancestor ${v.target} <branch>` +
    ` && git merge-base --is-ancestor ${v.innerMainSha} <branch>` +
    ` && test "$(git rev-list --count --merges ${v.innerMainSha}..<branch>)" = 0`;
  // What the branch must satisfy, and why — identical in both variants, since
  // the mechanism does not depend on whether the objects are reachable today.
  const mechanism =
    `The branch must FAST-FORWARD inner main ${v.innerMainSha}: inner main an ancestor of it AND ` +
    `no merge commit in the range, because the rebase preserves commits only when the range is ` +
    `linear, and only then does ${v.target} survive into what lands. One check, all three ` +
    `conditions: ${check}.`;
  const refused =
    `Anything else is rejected here again, including a group that only reverts the gitlink: step ` +
    `8 authors the gitlink identically for every group, so the gate cannot tell a deliberate ` +
    `revert from an accidental regression.`;
  const outerCure =
    `point outer main's gitlink at a commit already on inner main, an ordinary outer-repo change ` +
    `landed however this project lands outer-repo changes.`;
  // A reject that names no incident is DEGRADED, not wrong.
  const tail =
    incidentId === null
      ? ` The train re-checks the invariant on every cross-repo group and stops rejecting once it holds.`
      : ` Incident ${incidentId} tracks this and closes on its own once the invariant holds again.`;

  if (v.presence === "absent") {
    return (
      `. ${v.target} is in no clone the daemon can reach, so landing it needs someone who still ` +
      `has that commit: push it to the inner repo, then — if a branch can satisfy the check ` +
      `below — submit a merge group (pm_request_merge_group with synthesize_outer: true) whose ` +
      `single inner member is a branch ending at ${v.target}, or at a linear descendant of it. ` +
      `No outer member is needed, the train synthesizes one. ${mechanism} ${refused} If that ` +
      `commit is gone for good, or no branch can satisfy the check — ${v.target} and inner main ` +
      `have diverged, or the range from inner main to ${v.target} contains a merge commit — the ` +
      `only cure is to ${outerCure}${tail}`
    );
  }
  return (
    `. The cure that keeps outer main compiling as it does today is to land ${v.target} on inner ` +
    `main, and it is reachable through the train whenever a branch can satisfy the check below: ` +
    `submit a merge group (pm_request_merge_group with synthesize_outer: true) whose single ` +
    `inner member is a branch ending at ${v.target}, or at a linear descendant of it — no outer ` +
    `member is needed, the train synthesizes one. ${mechanism} If no branch can satisfy it, this ` +
    `cure is out of the train's reach: that is the case when ${v.target} and inner main have ` +
    `diverged, and also when the range from inner main to ${v.target} contains a merge commit, ` +
    `because either way the rebase rewrites ${v.target} and the gitlink still dangles. ` +
    `${refused} The other cure — the only one when the inner work is being abandoned or is out ` +
    `of the train's reach — is to ${outerCure}${tail}`
  );
}

// ─── rejectGroupLegibly (the single group-reject choke-point) ─────────

/**
 * Reject a whole group AND surface it legibly. The `rejectGroup` call is
 * BYTE-IDENTICAL to the bare call it replaces (same reason + category) — the
 * ONLY addition is a best-effort structured `merge_rejection` task comment per
 * real member, so an author sees the failure where they work instead of a
 * silent drain (the live P6-v1 binding-failure mode: the group-reject path
 * posts NO per-member comment by design). The comment posts are wrapped
 * individually and NEVER throw out of the reject path — a comment failure must
 * not turn a clean reject into an unhandled error.
 */
async function rejectGroupLegibly(
  pmClient: PmClient,
  logger: Logger,
  group: GroupToIntegrate,
  opts: { reason: string; category: RejectCategory; taskIds: string[] },
): Promise<void> {
  await pmClient.rejectGroup(group.id, { reason: opts.reason, category: opts.category });
  for (const taskId of opts.taskIds) {
    try {
      await pmClient.postTaskComment(taskId, {
        body: `Merge group rejected: ${opts.reason}`,
        commentType: "merge_rejection",
        metadata: { groupId: group.id, category: opts.category, reason: opts.reason },
      });
    } catch (e) {
      logger.warn(
        { err: e instanceof Error ? e.message : String(e), taskId },
        "merge_rejection comment post failed (non-fatal)",
      );
    }
  }
}

// ─── runGroupIntegration ──────────────────────────────────────────────

/**
 * Integrate one forming group up to the Step-10/11 seam. The lane lock is held
 * by the scheduler. See the module header for the full sequence.
 */
export async function runGroupIntegration(
  group: GroupToIntegrate,
  deps: GroupIntegrationDeps,
): Promise<GroupIntegrationOutcome> {
  const { pmClient, logger, innerLane, outerLane } = deps;
  const phases = deps.phases ?? NOOP_PHASE_SPANS;

  // ── 1. Bind members → roles (FIX 1) BEFORE pickup. ──
  // An ambiguous/unresolvable binding is a PRE-PICKUP failure → reject from
  // FORMING (FIX 2: forming→rejected, a legal §3.3 edge; no 409). No worktrees
  // are leased yet, so there is nothing to release.
  // Binding resolves each member's identity ref in BOTH per-repo clones — two
  // git reads per member against clones that may be cold. It is `assemble` work
  // that happens before any worktree is leased, so nothing else can report it.
  const bound = await phases.time(
    { phase: "assemble", label: "bind", detail: (b) => ({ ok: b?.ok ?? false }) },
    () => bindMembersToRoles(group.members, innerLane, outerLane),
  );
  if (!bound.ok) {
    logger.warn(
      { groupId: group.id, reason: bound.reason },
      "group member→role binding failed; rejecting from forming",
    );
    // The rejectGroup `reason` rides the MERGE_GROUP_REJECTED event + the
    // group's resolutionReason; rejectGroupLegibly ADDITIVELY posts a structured
    // merge_rejection comment on every real member (the group-reject path posts
    // none by design — this binding-failure site is exactly the P6-v1 silent
    // drain). No bound innerMember here, so target every member carrying a
    // taskId (a synthetic outer has taskId == null and is skipped).
    await rejectGroupLegibly(pmClient, logger, group, {
      reason: bound.reason,
      category: "other",
      taskIds: group.members.map((m) => m.taskId).filter((t): t is string => t != null),
    });
    return { kind: "rejected", reason: bound.reason };
  }
  const { innerMember, outerMember, innerRef, outerRef, gitlinkPath } = bound.binding;

  // ── 1b. An unchanged resubmission of tips already rejected on a defect is
  //        refused with the previous reason, from FORMING like a binding
  //        failure: nothing is assembled, verified or picked up. ──
  const submissionKey = tipKey(bound.binding.innerTip, bound.binding.outerTip);
  const prior = submissionKey !== null ? deps.rejectedTips?.lookup(submissionKey) : undefined;
  if (submissionKey !== null && prior) {
    const reason = unchangedResubmissionReason(submissionKey, prior);
    logger.info({ groupId: group.id, priorGroupId: prior.groupId, key: submissionKey }, reason);
    await rejectGroupLegibly(pmClient, logger, group, {
      reason,
      category: "policy",
      taskIds: group.members.map((m) => m.taskId).filter((t): t is string => t != null),
    });
    return { kind: "rejected", reason };
  }

  // ── 2. assembleGroup (leases BOTH correlated worktrees, rebases, assembles)
  //       BEFORE any PM state change. ──
  const asmDeps: AssembleGroupDeps = {
    acquireInner: () => innerLane.acquire(),
    releaseInner: (wt) => innerLane.release(wt),
    acquireOuter: () => outerLane.acquire(),
    releaseOuter: (wt) => outerLane.release(wt),
    gitOps: (p) => innerLane.gitOps(p),
    innerRef,
    outerRef,
    gitlinkPath,
    gitRemote: deps.gitRemote,
    phases,
    // So a per-role assembly row names WHICH member's work it measured.
    innerRequestId: innerMember.id,
    outerRequestId: outerMember.id,
    outerBranch: outerMember.branch ?? null,
  };
  const asm = await assembleGroup(asmDeps);

  // ── §S2 observation site (campaign 2026-08-30). ONE site, both directions,
  //    ABOVE the asm.ok branch on purpose: `heals` is a SUCCESSFUL assembly of
  //    a BROKEN lane, and hanging the open off the reject path would lose
  //    exactly the case the train repairs. Non-fatal by construction; returns
  //    the incident id the reject text needs (null when nothing was opened). ──
  const { incidentId: mainGitlinkIncidentId } = await observeMainGitlink(
    {
      pmClient,
      logger,
      projectId: deps.projectId,
      innerLane,
      outerLane,
    },
    group.id,
    asm.mainGitlink,
  );

  if (!asm.ok) {
    if (asm.reason === "backpressure") {
      // Pool exhaustion — nothing acquired-and-held, PM untouched. The group
      // stays FORMING; retry next pass.
      logger.info(
        { groupId: group.id },
        "group assembly backpressure; leaving group forming for retry",
      );
      return { kind: "backpressure" };
    }
    // inner_conflict / outer_conflict / gitlink_diverged / gitlink_unreachable /
    // gitlink_mismatch / main_gitlink_dangling / assembly_error: a PRE-PICKUP
    // assembly failure → reject straight from FORMING (FIX 2; do NOT
    // markGroupIntegrating — forming→rejected is a legal §3.3 edge, no 409). Map
    // each assembly reason to its OWN reject category so the Tier-2 gitlink
    // rejects surface with the right category (not collapsed to "other"); the
    // conflicts stay "conflict", the §11 mismatch stays "other".
    const category: RejectCategory = ASSEMBLY_REJECT_CATEGORY[asm.reason];
    // Campaign 2026-08-15 §S4: the assembly reason alone tells an author what
    // BROKE but never what to DO, and "group assembly failed
    // (gitlink_unreachable)" is the worst of them — it reads as a train fault
    // when the actual fix is one push. The eligibility taxonomy already holds
    // that sentence for every reason, written for the person reading it, so it
    // is the same source of truth that decides whether a resolver is worth
    // spinning and what to tell the author when one is not.
    const verdict = assemblyResolutionEligibility(asm.reason);
    const reason =
      `group assembly failed (${asm.reason})${asm.detail ? `: ${asm.detail}` : ""}` +
      ` — ${verdict.why}` +
      // §S2: "" for every reason but main_gitlink_dangling. The `why` above is
      // consumed VERBATIM and never restated here.
      mainGitlinkCureText(asm, mainGitlinkIncidentId);
    logger.warn(
      { groupId: group.id, reason },
      "group assembly failed pre-pickup; rejecting from forming",
    );
    // Target ALL real members' tasks (same pattern as the binding-failure
    // choke-point): a lone-outer group's inner member is SYNTHETIC (null
    // taskId), so `[innerMember.taskId]` alone would silently drain the outer
    // author's comment. (Two-member groups additively get the outer task a
    // comment too — intended.)
    await rejectGroupLegibly(pmClient, logger, group, {
      reason,
      category,
      taskIds: group.members.map((m) => m.taskId).filter((t): t is string => t != null),
    });
    // FIX 4 surfacing path also: release the (held) worktrees the failed
    // assembly leased.
    asm.release();

    // ── Campaign 2026-08-15 §R5: hand the failure to a resolver, if this is a
    //    failure a resolver should AND can take.
    //
    //    Two gates, deliberately separate. `verdict.eligible` is the JUDGEMENT
    //    (is this worth an agent's time — `gitlink_unreachable` never is, since
    //    nobody can materialize an unpushed commit). `asm.conflict` is the
    //    CAPABILITY: the resolver reproduces a conflict by replaying a ref onto
    //    a base, so an arm that cannot supply those cannot be executed no
    //    matter how eligible it is. `gitlink_diverged` is exactly that case —
    //    rated worth resolving, but a bump rebase is not a marker
    //    reconciliation and the session's completion criterion
    //    (`hasRemainingMarkers`) would pass it while nothing was fixed.
    //
    //    Non-fatal by construction (maybeOpenResolution swallows everything):
    //    the group is ALREADY cleanly rejected above, and a resolver that fails
    //    to open must not change that outcome. ──
    if (verdict.eligible && asm.conflict && verdict.repo === "inner") {
      await maybeOpenResolution(
        { resolver: deps.resolver, logger, pmClient },
        {
          projectId: deps.projectId ?? "",
          resource: deps.resource ?? "main",
          originRequestId: innerMember.id,
          conflictingFiles: asm.conflict.conflictingFiles,
          baseSha: asm.conflict.baseSha,
          ref: asm.conflict.ref,
          // The no-recursion guard moves UPSTREAM here: the group resubmit path
          // takes member specs and has no `resolvedFrom` field to carry, so a
          // resolved group member cannot mark itself. Checking the ORIGIN keeps
          // a chronically-conflicting change from looping the resolver forever.
          originResolvedFrom: innerMember.resolvedFrom ?? null,
          repoRole: "inner",
          groupId: group.id,
          taskId: innerMember.taskId,
        },
      );
    }

    return { kind: "rejected", reason };
  }

  // ── CHAOS (test-only): crash AFTER assembleGroup ok, BEFORE
  //    markGroupIntegrating. Group still forming, nothing pushed — the
  //    mid-assembly window. Recovery: the still-forming group is simply
  //    re-integrated from scratch on the next pass (zero side effects). ──
  chaosCrashPoint("mid_assembly");

  // ── 3. markGroupIntegrating (forming → integrating; flips members). ──
  // Any failure AFTER this point is a POST-PICKUP failure → reject from
  // INTEGRATING (FIX 2).
  try {
    await pmClient.markGroupIntegrating(group.id, {
      integratorId: deps.integratorId,
    });
  } catch (err) {
    // Could not pick up (e.g. someone else took it / cancelled). Release the
    // assembled worktrees and surface backpressure-like (PM owns the group).
    asm.release();
    logger.warn(
      {
        groupId: group.id,
        err: err instanceof Error ? err.message : String(err),
      },
      "markGroupIntegrating failed; releasing worktrees",
    );
    return { kind: "backpressure" };
  }

  // ── 3b. Direction-C conversion surfacing (campaign xrepo-gitlink-bump-
  //        autoconvert). A REAL outer member recognized as a pure gitlink bump
  //        had its rebase SKIPPED (the outer candidate was synthesized on live
  //        main). Emit an UNCONDITIONAL log line + a best-effort PM audit row so
  //        the conversion is legible in the timeline/audit — never a silent
  //        magic. The audit call swallows errors: a surfacing failure must NEVER
  //        break the land (the DB `synthetic` flag stays untouched — this is an
  //        integration-time interpretation, not a row mutation). ──
  if (asm.outerConverted) {
    logger.info(
      {
        groupId: group.id,
        outerMemberId: outerMember.id,
        gitlinkPath,
        baseOuterSha: asm.baseOuterSha,
      },
      "outer member superseded: pure gitlink bump — outer candidate synthesized against live main",
    );
    try {
      await pmClient.noteOuterConverted(
        outerMember.id,
        "outer member superseded: pure gitlink bump — outer candidate synthesized against live main",
      );
    } catch (err) {
      logger.warn(
        { groupId: group.id, err: err instanceof Error ? err.message : String(err) },
        "noteOuterConverted surfacing failed (non-fatal)",
      );
    }
  }

  // ── 3c. Gitlink-normalization surfacing (campaign xrepo-gitlink-umbrella-
  //        widening P2). A REAL outer member carrying source ALONGSIDE the
  //        managed gitlink had the gitlink hunk STRIPPED — its source-only net
  //        patch was synthesized onto live outer main and step 8 authored the
  //        gitlink to the landing inner Ri. Emit an unconditional legible log
  //        line so the normalization is visible in the daemon trail; the DB
  //        `synthetic` flag stays untouched (an integration-time interpretation,
  //        like a conversion — never a row mutation). A best-effort durable
  //        `outer_gitlink_normalized` audit row makes it legible in the
  //        timeline/audit; the audit call swallows errors so a surfacing failure
  //        can never break the land.
  if (asm.outerGitlinkNormalized) {
    logger.info(
      {
        groupId: group.id,
        outerMemberId: outerMember.id,
        gitlinkPath,
        baseOuterSha: asm.baseOuterSha,
      },
      "outer member gitlink normalized: stale-but-reachable gitlink stripped — outer source applied onto live main, gitlink authored to landing inner",
    );
    try {
      await pmClient.noteOuterGitlinkNormalized(
        outerMember.id,
        "outer member gitlink normalized: stale-but-reachable gitlink stripped — outer source applied onto live main, gitlink authored to landing inner",
      );
    } catch (err) {
      logger.warn(
        { groupId: group.id, err: err instanceof Error ? err.message : String(err) },
        "noteOuterGitlinkNormalized surfacing failed (non-fatal)",
      );
    }
  }

  // A pass the host's machine queue never admitted is re-run (both repos, fresh
  // attempts) on the not-admitted schedule (not-admitted.ts); every other
  // outcome leaves this loop after its first pass, exactly as before.
  const notAdmittedSchedule = deps.notAdmittedBackoffMs ?? NOT_ADMITTED_BACKOFF_MS;
  const verifyPass = async () => {
    // ── 4. startAttempt per member (§5.3) — base = the SHA the per-repo rebase
    //       anchored to (Mi / Mo). No batch tags (a group is not a batch). ──
    const innerAttempt = await pmClient.startAttempt(innerMember.id, asm.baseInnerSha, {});
    const outerAttempt = await pmClient.startAttempt(outerMember.id, asm.baseOuterSha, {});

    // ── 5. CONCURRENT assembled verify + AND (§5.3). BOTH must settle (do NOT
    //       abort the sibling on first-fail) so each attempt gets a truthful
    //       outcome. ──
    const innerVerifyCmd = innerMember.verifyCmd ?? deps.defaultVerifyCommand;
    const outerVerifyCmd = outerMember.verifyCmd ?? deps.defaultVerifyCommand;

    // PHASE 7.5 Step 5: route each per-repo verify through runPipeline. linked_repos
    // carries NO per-repo verify_steps yet, so each repo uses the synthetic single
    // step over its existing verify command — byte-identical to today's single
    // runVerify (the synthetic-step bare logPath == the old logPathFor output).
    // Groups have no member-level kill → pass `signal: undefined` EXPLICITLY so each
    // runPipeline mints its own child from an absent parent (no cross-repo abort).
    const innerSteps: VerifyStep[] = [
      { id: "verify", command: innerVerifyCmd, depends_on: [], cache_key_inputs: [] },
    ];
    const outerSteps: VerifyStep[] = [
      { id: "verify", command: outerVerifyCmd, depends_on: [], cache_key_inputs: [] },
    ];
    const innerLogsDir = deps.innerLogsDir ?? asm.innerWt.logsDir;
    const outerLogsDir = deps.outerLogsDir ?? asm.outerWt.logsDir;

    // PHASE 7.5 Step 6 (§6): per-repo cache ctx. CLARIFICATION A — asm.Ri/asm.Ro are
    // COMMIT shas (rebaseOnto / updateSubmoduleGitlink return `git rev-parse HEAD`,
    // which carries a committer timestamp → NOT a stable cache key). Key each repo
    // on its REAL content-addressed TREE sha (`<commit>^{tree}`): inner on Ri's
    // tree, outer on the assembled-outer Ro's tree (the tree with the gitlink→Ri
    // committed). Both tree shas are distinct → no cross-repo collision under one
    // resource, AND the cache actually FUNCTIONS (a re-assembly of an identical tree
    // HITS). `signal: undefined` is explicit (groups have no member-level kill).
    const groupCacheOn =
      (deps.cacheEnabled ?? false) &&
      (deps.cacheMode ?? "off") !== "off" &&
      deps.projectId !== undefined &&
      deps.resource !== undefined;
    let innerCache: PipelineCacheCtx | undefined;
    let outerCache: PipelineCacheCtx | undefined;
    if (groupCacheOn) {
      const [innerTreeSha, outerTreeSha] = await Promise.all([
        asm.innerGitOps.resolveRef(`${asm.Ri}^{tree}`),
        asm.outerGitOps.resolveRef(`${asm.Ro}^{tree}`),
      ]);
      const mode = deps.cacheMode as CacheMode;
      innerCache = {
        enabled: true,
        mode,
        pmClient: deps.pmClient,
        projectId: deps.projectId as string,
        resource: deps.resource as string,
        treeSha: innerTreeSha,
        requestId: innerMember.id,
      };
      outerCache = {
        enabled: true,
        mode,
        pmClient: deps.pmClient,
        projectId: deps.projectId as string,
        resource: deps.resource as string,
        treeSha: outerTreeSha,
        requestId: outerMember.id,
      };
    }

    // Inner-verify short-circuit (campaign umbrella-widening P4): a lone-outer
    // group's inner is a NO-OP — innerRef === null ⇒ Ri === live inner main, an
    // already-landed-and-verified tree. Running defaultVerifyCommand against it is
    // redundant AND re-exposes the land to inner-verify flakiness (a transient
    // inner failure would wrongly reject a change that only touches the outer).
    // Synthesize a PASS instead of running the pipeline (the outer verify against
    // Ri remains the sole real gate).
    // ── Campaign 2026-08-15 §S1: the group kill seam. ONE controller and ONE
    //    liveness box for the whole pass — a group is an atom, so a kill takes
    //    both repos, and either repo still producing output means the group is
    //    still alive. Started only HERE, after markGroupIntegrating + startAttempt:
    //    see `startGroupVerifyWatcher` for why running it any earlier would kill
    //    every group during assembly. ──
    const verifyAbort = new AbortController();
    const groupLiveness = { lastOutputAt: Date.now() };
    // ONE host slot for the atom: both pipelines share the group's ticket.
    const groupSlot = deps.hostSlots.lease(group.id);
    const abortState: GroupAbortState = { reason: null, detail: "" };

    const runInnerPipeline = (): Promise<PipelineResult> => {
      if (innerRef === null) {
        return Promise.resolve(syntheticInnerPass());
      }
      return runPipeline(innerSteps, {
        gitOps: asm.innerGitOps,
        cwd: asm.innerWt.path,
        verifyTimeoutSec: deps.verifyTimeoutSec,
        successSentinel: deps.verifySuccessSentinel,
        signal: verifyAbort.signal,
        liveness: groupLiveness,
        hostSlot: groupSlot,
        logsDir: innerLogsDir,
        attemptId: innerAttempt.id,
        cache: innerCache,
        logger: deps.logger,
      });
    };

    const groupWatcher = startGroupVerifyWatcher({
      members: [innerMember, outerMember],
      groupId: group.id,
      controller: verifyAbort,
      liveness: groupLiveness,
      state: abortState,
      pmClient,
      logger,
      pollMs: deps.verifyCancelPollMs ?? 0,
      stallMs: deps.verifyStallMs ?? 0,
    });

    // An INFRA failure (the verifier's `verify-verdict: FAIL kind=infra ...`) dooms
    // the group whatever the sibling finds, and the sibling's verify is often the
    // long one (2026-11-08: an outer NETSDK1018 died in 5 min and the group was
    // rejected 2 h later, on its inner verify's schedule), so it stops the
    // sibling. A DEFECT does not: each attempt is still owed its own truthful
    // outcome (the both-settle rule above), and the stopped sibling is completed
    // `cancelled`, never `failed`.
    const cut = { by: null as "inner" | "outer" | null };
    const cutSiblingOnInfra =
      (label: "inner" | "outer") =>
      (r: PipelineResult): PipelineResult => {
        if (r.outcome !== "fail" || cut.by !== null || abortState.reason !== null) return r;
        const v = (r.failingStep ?? r.steps[0])?.verify;
        const verdict = v ? declaredVerdict(`${v.stdout}\n${v.stderr}`) : null;
        if (verdict?.kind === "infra") {
          cut.by = label;
          logger.warn(
            { groupId: group.id, repo: label, reason: verdict.reason },
            "infra failure: stopping the sibling repo's verify",
          );
          verifyAbort.abort();
        }
        return r;
      };

    let pipeI: PipelineResult;
    let pipeO: PipelineResult;
    try {
      [pipeI, pipeO] = await Promise.all([
        runInnerPipeline().then(cutSiblingOnInfra("inner")),
        runPipeline(outerSteps, {
          gitOps: asm.outerGitOps,
          cwd: asm.outerWt.path,
          verifyTimeoutSec: deps.verifyTimeoutSec,
          successSentinel: deps.verifySuccessSentinel,
          signal: verifyAbort.signal,
          liveness: groupLiveness,
          hostSlot: groupSlot,
          logsDir: outerLogsDir,
          attemptId: outerAttempt.id,
          cache: outerCache,
          logger: deps.logger,
        }).then(cutSiblingOnInfra("outer")),
      ]);
    } finally {
      // A bare clearInterval that cannot throw; nothing downstream may skip it.
      groupWatcher.stop();
    }
    return { innerAttempt, outerAttempt, pipeI, pipeO, abortState, cut };
  };
  let verified = await verifyPass();
  for (let retry = 1; ; retry++) {
    const na = groupNotAdmitted(verified);
    if (na === null || retry > notAdmittedSchedule.length) break;
    const backoffMs = notAdmittedSchedule[retry - 1];
    const reason = notAdmittedRetryReason(na.exit, retry, notAdmittedSchedule.length, backoffMs);
    if (innerRef !== null) {
      recordRepoVerify(phases, verified.pipeI, "inner", innerMember.id, verified.innerAttempt.id);
    }
    recordRepoVerify(phases, verified.pipeO, "outer", outerMember.id, verified.outerAttempt.id);
    // The repo the queue did not admit is `failed` with the reason; its sibling
    // (passed, stopped by the infra cut, or the synthetic inner) is `cancelled`,
    // the same truthful split as the reject path below.
    for (const [attemptId, notAdmitted] of [
      [verified.innerAttempt.id, na.inner],
      [verified.outerAttempt.id, na.outer],
    ] as const) {
      await pmClient.completeAttempt(
        attemptId,
        notAdmitted
          ? { status: "failed", failureCategory: "other", failureReason: reason }
          : { status: "cancelled" },
      );
    }
    logger.warn(
      { groupId: group.id, retry, backoffMs },
      `group verify not admitted by the machine queue: ${reason}`,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
    verified = await verifyPass();
  }
  const { innerAttempt, outerAttempt, pipeI, pipeO, abortState, cut } = verified;

  // Campaign 2026-08-03 §P2: the assembled verify's spans. The SYNTHETIC inner
  // pass emits NOTHING — `innerRef === null` means no verify ran at all, and a
  // 0 ms sample is not a cheap verify, it is a fabricated one that would drag
  // the phase's p50 toward zero on every lone-outer group (design lock 3).
  if (innerRef !== null) {
    recordRepoVerify(phases, pipeI, "inner", innerMember.id, innerAttempt.id);
  }
  recordRepoVerify(phases, pipeO, "outer", outerMember.id, outerAttempt.id);

  // ── Campaign 2026-08-15 §S1: an EXTERNALLY killed verify. Handled BEFORE the
  //    ordinary pass/fail branch below, because the killed pipelines resolve as
  //    `exitCode:null + signal` and would otherwise be categorized as
  //    `verify_timeout` and blamed on the code. Placed AFTER the phase rows on
  //    purpose: the minutes were really spent, and what they cost is exactly
  //    the question those rows answer. ──
  if (abortState.reason !== null) {
    const cancelled = abortState.reason === "request_cancelled";
    // Both attempts end as `cancelled`: neither produced a verdict, because we
    // took the verdict away from them. Individually guarded — a member whose
    // request already went terminal can 409 here, and that must not turn a
    // clean kill into an unhandled error.
    for (const [label, attemptId] of [
      ["inner", innerAttempt.id],
      ["outer", outerAttempt.id],
    ] as const) {
      try {
        await pmClient.completeAttempt(attemptId, { status: "cancelled" });
      } catch (err) {
        logger.warn(
          { groupId: group.id, repo: label, err: errMessage(err) },
          "completing the aborted group attempt failed (tolerated)",
        );
      }
    }

    // The group must leave `integrating` either way, or the lane is wedged.
    // A cancellation is NOT the code's fault, so it is reported as such — but
    // the group still has to be rejected: its sibling member is owed the news
    // that the group it was part of can no longer land.
    const reason = cancelled
      ? `group verify cancelled: ${abortState.detail}`
      : `group verify killed: ${abortState.detail}`;
    try {
      await rejectGroupLegibly(pmClient, logger, group, {
        reason,
        // A stall is a verdict about the build; a cancellation is not a verdict
        // at all, and there is no category that says so — `other` plus an
        // unmistakable reason is the honest encoding until one exists.
        category: cancelled ? "other" : "verify_stall",
        taskIds: group.members.map((m) => m.taskId).filter((t): t is string => t != null),
      });
    } catch (err) {
      logger.error(
        { groupId: group.id, err: errMessage(err), reason },
        "rejecting the aborted group failed — the group may be stuck integrating and need a break-glass force-reject",
      );
    }
    asm.release();
    logger.info({ groupId: group.id, reason }, "group verify aborted; worktrees released");
    return { kind: "rejected", reason };
  }

  // Extract the per-repo VerifyResult (the failing-step trigger on fail, else the
  // single synthetic step's result) — the SAME shape the VerifyOutcome consumer
  // (completeFailing / categorize) branched on.
  const resI = (pipeI.failingStep ?? pipeI.steps[0]).verify;
  const resO = (pipeO.failingStep ?? pipeO.steps[0]).verify;

  // PHASE 7.5 FOLDED-FIX M1: map each repo's pipeline RESULTS to the wire shape;
  // threaded to group-land's passing completeAttempt + attached to the failing
  // completeAttempt below (both repos run here, but the passing land is in
  // group-land.ts where pipeI/pipeO are out of scope). (Named *StepResults to
  // avoid colliding with the innerSteps/outerSteps VerifyStep[] config above.)
  const innerStepResults = toVerifyStepResults(pipeI.steps);
  const outerStepResults = toVerifyStepResults(pipeO.steps);

  const innerPass = pipeI.outcome === "pass";
  const outerPass = pipeO.outcome === "pass";
  const pass = innerPass && outerPass;

  // ── 6. Any-fail (POST-PICKUP, §6.6) → reject from INTEGRATING. ──
  if (!pass) {
    // Complete each member's attempt with a TRUTHFUL per-repo outcome: a
    // failing repo → failed (categorized); a passing sibling → cancelled
    // (it passed but the group did not land, so its attempt is not "passed").
    let rejectCategory: RejectCategory = "other";
    let failingRepo = "";
    let failReason = "";

    const completeFailing = async (
      label: string,
      attemptId: string,
      res: VerifyOutcome,
      steps: VerifyStepResult[] | null,
    ): Promise<void> => {
      const cat = categorize({
        exitCode: res.exitCode,
        signal: res.signal,
        stdout: res.stdout,
        stderr: res.stderr,
        timedOut: res.timedOut,
      });
      const reason = cat.reason || summaryLine(res.stderr || res.stdout) || "verify failed";
      const excerpt = failureExcerpt(res.stdout, res.stderr, LOG_EXCERPT_CAP);
      await pmClient.completeAttempt(attemptId, {
        status: "failed",
        failureCategory: cat.category,
        failureReason: reason,
        failedFiles: cat.failedFiles,
        logExcerpt: excerpt,
        logUrl: undefined,
        // PHASE 7.5 FOLDED-FIX M1: this repo's pipeline steps on the fail attempt.
        steps: steps ?? undefined,
      });
      // Record the FIRST failing repo's category/reason for the group reason.
      if (!failingRepo) {
        rejectCategory = cat.category;
        failingRepo = label;
        failReason = reason;
      }
    };

    // A sibling stopped by an infra cut produced no verdict of its own.
    if (!innerPass && cut.by !== "outer") {
      await completeFailing("inner", innerAttempt.id, resI, innerStepResults);
    } else {
      await pmClient.completeAttempt(innerAttempt.id, { status: "cancelled" });
    }
    if (!outerPass && cut.by !== "inner") {
      await completeFailing("outer", outerAttempt.id, resO, outerStepResults);
    } else {
      await pmClient.completeAttempt(outerAttempt.id, { status: "cancelled" });
    }

    const reason = `assembled verify failed: ${failingRepo} ${failReason}`;
    // rejectGroup rejects ALL members atomically (do NOT also per-member
    // rejectMergeRequest — that would double-reject). rejectGroupLegibly ADDS a
    // best-effort merge_rejection comment on every real member's task (the
    // group-reject path posts none) — no double-post: this site posts no member
    // comment today. Target ALL real members' tasks (a lone-outer group's inner
    // member is synthetic with a null taskId, so `[innerMember.taskId]` alone
    // would silently drain the outer author's comment).
    await rejectGroupLegibly(pmClient, logger, group, {
      reason,
      category: rejectCategory,
      taskIds: group.members.map((m) => m.taskId).filter((t): t is string => t != null),
    });
    asm.release();
    logger.info(
      { groupId: group.id, reason },
      "assembled verify failed; group rejected, worktrees released",
    );
    // A defect verdict on these exact tips: their unchanged resubmission is refused (1b).
    const failingRes = failingRepo === "inner" ? resI : resO;
    const infra = declaredVerdict(`${failingRes.stdout}\n${failingRes.stderr}`)?.kind === "infra";
    if (
      deps.rejectedTips &&
      submissionKey !== null &&
      isRecordableRejection(rejectCategory, infra)
    ) {
      try {
        await deps.rejectedTips.record(submissionKey, {
          rejectedAt: new Date().toISOString(),
          groupId: group.id,
          category: rejectCategory,
          reason,
        });
      } catch (err) {
        logger.warn(
          { groupId: group.id, err: errMessage(err) },
          "recording the rejected tips failed (non-fatal)",
        );
      }
    }
    return { kind: "rejected", reason };
  }

  // ── 7. All-pass → ready_to_land (Step-10/11 seam). ──
  // Do NOT release worktrees (Step 11 lands from them). Do NOT complete the
  // attempts as passed (Step 11 completes with the treeSha on land).
  //
  // A pass that needed a ledgered flake retry says so on the members' tasks.
  await postFlakeRetries(
    pmClient,
    logger,
    group.members.map((m) => m.taskId).filter((t): t is string => t != null),
    [resI.logPath, resO.logPath].filter((p): p is string => Boolean(p)),
    { groupId: group.id },
  );
  logger.info(
    { groupId: group.id, Ri: asm.Ri, Ro: asm.Ro },
    "group assembled verify passed; ready to land",
  );
  return {
    kind: "ready_to_land",
    assembled: asm,
    innerMember,
    outerMember,
    innerAttemptId: innerAttempt.id,
    outerAttemptId: outerAttempt.id,
    Ri: asm.Ri,
    Ro: asm.Ro,
    innerSteps: innerStepResults,
    outerSteps: outerStepResults,
  };
}
