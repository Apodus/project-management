import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { simpleGit } from "simple-git";
import { createGitOps, createLineScanner, MACHINE_QUEUE_ADMITTED } from "../src/git-ops.js";

// game_one's machine queue (rynx/tools/machine_queue.ps1) may hold a verify for a
// slot before it starts; runVerify's timeout clock restarts at the admission line.

describe("machine-queue admission line", () => {
  it("matches the three admission forms and nothing else", () => {
    const yes = [
      "machine-queue: admitted build on slot 1/3 after 12.3s (26.0 GB available; reserved 8 GB, others 0 GB)",
      "machine-queue: admitted measure, alone on the machine, after 4.0s (exclusive for at most 30 min)",
      "machine-queue: build inside the build job of pid 123: running inline (no second admission)",
      "machine-queue: BYPASS: RYNX_MACHINE_QUEUE_BYPASS=1, running UN-QUEUED (no slot, no memory or GPU admission)",
    ];
    const no = [
      "machine-queue: waiting 3m (build) for one of 3 build slots; holders: (no advisory record)",
      "machine-queue: NOT RUN - not admitted after 5 min: one of 3 build slots",
      "build.bat: admitted on compile slot 1/3; wait 0.006s",
      "  machine-queue: admitted build (indented: not the wrapper's own line)",
    ];
    for (const l of yes) expect(MACHINE_QUEUE_ADMITTED.test(l), l).toBe(true);
    for (const l of no) expect(MACHINE_QUEUE_ADMITTED.test(l), l).toBe(false);
  });

  it("finds a line split across chunks, per stream, only once it is complete", () => {
    const s = createLineScanner(MACHINE_QUEUE_ADMITTED);
    expect(s.feed("err", "noise\nmachine-queue: admit")).toBe(false);
    expect(s.feed("out", "ted build on slot 1/3\n")).toBe(false); // another stream's tail: not a continuation
    expect(s.feed("err", "ted build on slot 2/3 after 1.0s")).toBe(false); // not complete yet
    expect(s.feed("err", "\r\nnext\n")).toBe(true);
  });
});

describe("runVerify timeout clock and the machine queue", () => {
  const node = JSON.stringify(process.execPath);
  // Sleeps `waitMs` (the queue wait), optionally prints the admission line on
  // stderr, sleeps `runMs` (the verify), exits 0.
  const script = (waitMs: number, admit: boolean, runMs: number): string => {
    const body =
      `setTimeout(()=>{${admit ? "process.stderr.write('machine-queue: admitted build on slot 1/3 after 1.2s\\n');" : ""}` +
      `setTimeout(()=>process.exit(0),${runMs})},${waitMs})`;
    return `${node} -e "${body}"`;
  };

  it("does not count the queue wait against the timeout, and reports it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pm-mq-clock-"));
    try {
      const ops = createGitOps(simpleGit(dir));
      const result = await ops.runVerify(script(1500, true, 1500), 2500, {
        cwd: dir,
        logPath: path.join(dir, "v.log"),
      });
      expect(result.timedOut).toBe(false); // 3.0 s in total > 2.5 s, but 1.5 s after admission
      expect(result.exitCode).toBe(0);
      expect(result.queueWaitMs).toBeGreaterThanOrEqual(1200);
      expect(result.queueWaitMs).toBeLessThan(result.durationMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the clock from spawn when no admission line appears", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pm-mq-clock-"));
    try {
      const ops = createGitOps(simpleGit(dir));
      const result = await ops.runVerify(script(1500, false, 1500), 2500, {
        cwd: dir,
        logPath: path.join(dir, "v.log"),
      });
      expect(result.timedOut).toBe(true);
      expect(result.queueWaitMs).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still times out a verify that runs too long AFTER admission", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pm-mq-clock-"));
    try {
      const ops = createGitOps(simpleGit(dir));
      const result = await ops.runVerify(script(200, true, 4000), 2000, {
        cwd: dir,
        logPath: path.join(dir, "v.log"),
      });
      expect(result.timedOut).toBe(true);
      expect(result.queueWaitMs).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
