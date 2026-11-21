import { readFile } from "node:fs/promises";
import { flakeRetryRecords } from "./categorize.js";
import type { Logger } from "./logger.js";
import type { PmClient } from "./pm-client.js";

/**
 * A pass that needed a verifier's ledgered flake retry is a pass, never a silent
 * one (owner ruling 2026-11-21: two "flakes" a retry would have hidden were real
 * races). Every `verify-flake-retry:` line in the verify logs is posted on the
 * tasks. Read from the log FILES: the rows print mid-log, where the bounded
 * capture elides. Best-effort: a failed read or post never blocks a land.
 * Returns the records found.
 */
export async function postFlakeRetries(
  pmClient: Pick<PmClient, "postTaskComment">,
  logger: Logger,
  taskIds: string[],
  logPaths: string[],
  metadata: Record<string, unknown>,
): Promise<string[]> {
  const retries: string[] = [];
  for (const logPath of logPaths) {
    try {
      retries.push(...flakeRetryRecords(await readFile(logPath, "utf8")));
    } catch (err) {
      logger.warn(
        { logPath, err: err instanceof Error ? err.message : String(err) },
        "reading a verify log for flake retries failed (non-fatal)",
      );
    }
  }
  if (retries.length === 0) return retries;
  const body =
    `Merge verify passed after ${retries.length} recorded flake retr${retries.length === 1 ? "y" : "ies"}:\n` +
    retries.join("\n");
  for (const taskId of taskIds) {
    try {
      await pmClient.postTaskComment(taskId, {
        body,
        metadata: { ...metadata, flakeRetries: retries },
      });
    } catch (err) {
      logger.warn(
        { taskId, err: err instanceof Error ? err.message : String(err) },
        "flake-retry comment post failed (non-fatal)",
      );
    }
  }
  logger.info({ ...metadata, retries }, "verify passed with recorded flake retries");
  return retries;
}
