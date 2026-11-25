import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * The tips a verify REJECTED on a defect, so an unchanged resubmission is refused
 * with the previous reason instead of re-verified (game_one, 2026-11: three
 * same-defect resubmissions each burned a full group verify, ~1 h of lane).
 *
 * Keyed on the members' resolved tip SHAs (a fresh branch name on the same commit
 * is the same submission). Only DEFECT rejections are recorded: a timeout, a
 * stall, a cancellation, a conflict or an `kind=infra` verdict says nothing about
 * the code, so resubmitting it unchanged is legitimate. A new commit — an empty
 * one is enough, e.g. when main moved under a latent red — is a new key.
 *
 * One JSON file beside the lane's logs; read once, written atomically (tmp +
 * rename); bounded to the newest MAX_ENTRIES. An unreadable file starts empty
 * (fail OPEN: the cost is one redundant verify, never a refused good change).
 */
export interface RejectedTip {
  rejectedAt: string;
  /** The rejecting unit: a group id, or `request:<id>` for a single-repo (batch-lane) rejection. */
  groupId: string;
  category: string;
  reason: string;
}

export interface RejectedTipLedger {
  lookup(key: string): RejectedTip | undefined;
  record(key: string, entry: RejectedTip): Promise<void>;
}

const MAX_ENTRIES = 500;

export function tipKey(innerTip: string | null, outerTip: string | null): string | null {
  if (innerTip === null && outerTip === null) return null;
  return `${innerTip ?? "-"}:${outerTip ?? "-"}`;
}

/** Categories that are a verdict about the code under test. */
const DEFECT_CATEGORIES = new Set(["build_failed", "test_failed", "lint_failed", "other"]);

export function isRecordableRejection(category: string, infra: boolean): boolean {
  return !infra && DEFECT_CATEGORIES.has(category);
}

export function createFileRejectedTipLedger(file: string): RejectedTipLedger {
  let entries: Record<string, RejectedTip> = {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      schema?: number;
      tips?: Record<string, RejectedTip>;
    };
    if (parsed.schema === 1 && parsed.tips) entries = parsed.tips;
  } catch {
    entries = {};
  }
  return {
    lookup: (key) => entries[key],
    async record(key, entry) {
      entries[key] = entry;
      const keys = Object.keys(entries).sort((a, b) =>
        entries[a].rejectedAt < entries[b].rejectedAt ? -1 : 1,
      );
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete entries[k];
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ schema: 1, tips: entries }, null, 1));
      await rename(tmp, file);
    },
  };
}

export function unchangedResubmissionReason(key: string, prior: RejectedTip): string {
  return (
    `unchanged resubmission: tips ${key} were rejected at ${prior.rejectedAt} (by ${prior.groupId}) as: ` +
    `${prior.reason} — not re-verified. Push a new commit to resubmit (an empty commit is enough when main ` +
    `has changed under the failure).`
  );
}
