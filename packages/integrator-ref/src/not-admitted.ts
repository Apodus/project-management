/**
 * A verify the host's machine queue never ADMITTED (2026-12-05, note
 * 01M91QWVQV2QQAK13CV8E6PWH3): nothing of the change ran, so the failure is the
 * host's, transient, and never a verdict on the tips.
 *
 * Recognised ONLY by the line both game_one verifiers print when their queue
 * call ended without starting the verify (pm-verify.bat, region machine-queue):
 *   `verify-verdict: FAIL kind=infra phase machine-queue: not admitted, exit <N>`
 * and only for the queue's own "nothing ran" codes: 75 (not admitted within its
 * wait, or never admissible) and 76 (the queue failed: a stall, an internal
 * error). Any other code (2 = a usage error) is a real failure.
 *
 * Policy: the verify is re-run IN PLACE (same base, same worktree; a group
 * re-runs both repos) after each entry of the schedule, so its length is the
 * retry count. While it waits, the request stays `integrating` and each
 * not-admitted pass is a `failed` attempt whose reason names the retry and the
 * wait. Past the schedule it is rejected as infra (never recorded as a rejected
 * tip, so an unchanged resubmission is accepted). It does not consume the
 * transient-retry budget (`maxVerifyRetries`).
 */
export { notAdmittedExit } from "./categorize.js";

/** 1 min, 3 min, 10 min: 3 retries, ~14 min of waiting before the infra reject. */
export const NOT_ADMITTED_BACKOFF_MS: readonly number[] = [60_000, 180_000, 600_000];

/** The failed attempt's reason for a not-admitted pass that will be retried. */
export function notAdmittedRetryReason(
  exit: number,
  retry: number,
  retries: number,
  backoffMs: number,
): string {
  return `machine queue did not admit the verify (exit ${exit}); nothing ran; retry ${retry}/${retries} in ${Math.round(backoffMs / 1000)} s`;
}
