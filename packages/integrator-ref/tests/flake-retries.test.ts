import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { postFlakeRetries } from "../src/flake-retries.js";
import { createLogger } from "../src/logger.js";

const dir = mkdtempSync(path.join(tmpdir(), "flake-retries-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const logger = createLogger("silent");

function fakePm() {
  const posts: { taskId: string; body: string }[] = [];
  return {
    posts,
    async postTaskComment(taskId: string, body: { body: string }) {
      posts.push({ taskId, body: body.body });
    },
  };
}

describe("postFlakeRetries", () => {
  it("posts every recorded retry, from the mid-log rows, on every task", async () => {
    const log = path.join(dir, "a.log");
    writeFileSync(
      log,
      'head\nverify-flake-retry: row=TestRender ledger=render-look retry=passed first-run-cases="c"\nmore\r\n',
    );
    const pm = fakePm();
    const r = await postFlakeRetries(pm, logger, ["t1", "t2"], [log], { requestId: "r" });
    expect(r).toEqual([
      'verify-flake-retry: row=TestRender ledger=render-look retry=passed first-run-cases="c"',
    ]);
    expect(pm.posts.map((p) => p.taskId)).toEqual(["t1", "t2"]);
    expect(pm.posts[0].body).toMatch(
      /^Merge verify passed after 1 recorded flake retry:\nverify-flake-retry: row=TestRender/,
    );
  });

  it("a log without retries posts nothing; an unreadable log never throws", async () => {
    const log = path.join(dir, "b.log");
    writeFileSync(log, "pm-verify: PASS\n");
    const pm = fakePm();
    expect(
      await postFlakeRetries(pm, logger, ["t1"], [log, path.join(dir, "missing.log")], {}),
    ).toEqual([]);
    expect(pm.posts).toEqual([]);
  });
});
