import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import { createGitOps } from "../src/git-ops.js";
import { assembleGroup } from "../src/group-assembly.js";
import { createWorktree, type Worktree } from "../src/worktree.js";
import { createWorktreePool } from "../src/worktree-pool.js";

/**
 * The rebase never materializes the candidate's UNREBASED tip in the slot
 * (2026-12-05: per attempt the slot went main -> tip (older base) -> rebased,
 * rewriting every file the old base differs in twice; same bytes, new mtimes,
 * ~660 TUs + 18 PCHs recompiled by MSBuild per inner attempt).
 *
 * The property: a file whose content is the same in the slot's current tree and
 * in the rebased result keeps its mtime, although the candidate's base differs in
 * it. mtimes are pinned to 2001 first, so NTFS granularity cannot flake it.
 *
 * NOT covered (named residual): resetForAttempt still moves the slot to main
 * first, so a re-run of the SAME candidate rewrites the candidate's own files
 * (prev result -> main -> result).
 */

function hasGit(): boolean {
  try {
    return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}
const GIT_AVAILABLE = hasGit();

const OLD = new Date("2001-01-01T00:00:00Z");

/** Pin a tracked file's mtime and refresh the index, as a git write leaves it (index stat = file stat). */
function pinOld(file: string): void {
  utimesSync(file, OLD, OLD);
  spawnSync("git", ["update-index", "-q", "--refresh"], { cwd: path.dirname(file) });
}
function keptOld(file: string): boolean {
  return Math.abs(statSync(file).mtimeMs - OLD.getTime()) < 2000;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

async function configIdentity(g: SimpleGit): Promise<void> {
  await g.addConfig("user.email", "int@test.local");
  await g.addConfig("user.name", "Integrator Test");
  await g.addConfig("commit.gpgsign", "false");
}

async function commitFile(g: SimpleGit, dir: string, file: string, body: string, msg: string) {
  writeFileSync(path.join(dir, file), body);
  await g.add([file]);
  await g.commit(msg);
  return (await g.revparse(["HEAD"])).trim();
}

describe.skipIf(!GIT_AVAILABLE)("rebaseOnto replays off the slot (real git)", () => {
  let tmpRoot: string;
  let bare: string;
  let author: string;
  let ag: SimpleGit;
  let featSha: string;
  let conflictSha: string;
  let onTipSha: string;
  let mainSha: string;

  beforeAll(async () => {
    tmpRoot = mkdtempSync(path.join(tmpdir(), "pm-int-scratch-"));
    bare = path.join(tmpRoot, "bare.git");
    author = path.join(tmpRoot, "author");
    await simpleGit().init(["--bare", "--initial-branch=main", bare]);
    await simpleGit().clone(bare, author);
    ag = simpleGit(author);
    await configIdentity(ag);
    // old base: stale.txt v1
    await commitFile(ag, author, "stale.txt", "v1\n", "base");
    await ag.branch(["-M", "main"]);
    await ag.push(["-u", "origin", "main"]);
    // candidates cut from the OLD base
    await ag.checkoutLocalBranch("feat");
    featSha = await commitFile(ag, author, "feat.txt", "feat\n", "feat");
    await ag.push(["-u", "origin", "feat"]);
    await ag.checkout(["-b", "conflict", "main"]);
    conflictSha = await commitFile(ag, author, "stale.txt", "feature side\n", "conflict");
    await ag.push(["-u", "origin", "conflict"]);
    // main moves on: the candidates' base now differs from main in stale.txt
    await ag.checkout("main");
    mainSha = await commitFile(ag, author, "stale.txt", "v2\n", "main moves");
    await ag.push(["origin", "main"]);
    // a candidate already on main's tip
    await ag.checkout(["-b", "ontip", "main"]);
    onTipSha = await commitFile(ag, author, "ontip.txt", "on tip\n", "on tip");
    await ag.push(["-u", "origin", "ontip"]);
    await ag.checkout("main");
  });

  afterAll(() => {
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  async function freshSlot(name: string): Promise<Worktree> {
    const wt = createWorktree({
      worktreeRoot: path.join(tmpRoot, "slots"),
      worktreeName: name,
      gitRemote: "origin",
      gitMainBranch: "main",
      gitRepoUrl: bare,
      cleanKeep: [],
    });
    await wt.ensureExists();
    await wt.resetForAttempt();
    pinOld(path.join(wt.path, "stale.txt"));
    return wt;
  }

  it("a branch candidate on an older base: stale.txt keeps its mtime; HEAD = result on the local branch", async () => {
    const wt = await freshSlot("s-branch");
    const r = await createGitOps(wt.git, { gitRemote: "origin" }).rebaseOnto(mainSha, "feat");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.checkedOutSha).toBe(featSha);
    expect(keptOld(path.join(wt.path, "stale.txt"))).toBe(true);
    expect(git(wt.path, "rev-parse", "HEAD")).toBe(r.treeSha);
    expect(git(wt.path, "rev-parse", "HEAD~1")).toBe(mainSha);
    expect(git(wt.path, "symbolic-ref", "--short", "HEAD")).toBe("feat");
    expect(git(wt.path, "status", "--porcelain")).toBe("");
    expect(existsSync(path.join(wt.path, "feat.txt"))).toBe(true);
    // local main did not move with the reset
    expect(git(wt.path, "rev-parse", "main")).toBe(mainSha);
  });

  it("a pinned commit: same property, detached, and the slot's simple-git checkout is never called", async () => {
    const wt = await freshSlot("s-pinned");
    // The 'undefined' repository regression: checkout DWIM on a 40-hex must not run.
    const guarded = new Proxy(wt.git, {
      get(target, prop, receiver) {
        if (prop === "checkout") {
          return () => {
            throw new Error("fatal: 'undefined' does not appear to be a git repository");
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as SimpleGit;
    const r = await createGitOps(guarded, { gitRemote: "origin" }).rebaseOnto(mainSha, featSha);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.checkedOutSha).toBe(featSha);
    expect(keptOld(path.join(wt.path, "stale.txt"))).toBe(true);
    expect(git(wt.path, "rev-parse", "HEAD")).toBe(r.treeSha);
    expect(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: wt.path }).status).not.toBe(0);
    expect(git(wt.path, "status", "--porcelain")).toBe("");
  });

  it("a conflict: same files and category input as before; the slot is untouched", async () => {
    const wt = await freshSlot("s-conflict");
    const r = await createGitOps(wt.git, { gitRemote: "origin" }).rebaseOnto(mainSha, "conflict");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.conflictingFiles).toEqual(["stale.txt"]);
    expect(r.checkedOutSha).toBe(conflictSha);
    expect(r.stderr).toMatch(/conflict/i);
    expect(git(wt.path, "rev-parse", "HEAD")).toBe(mainSha);
    expect(git(wt.path, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(keptOld(path.join(wt.path, "stale.txt"))).toBe(true);
    expect(git(wt.path, "status", "--porcelain")).toBe("");
    // nothing left in progress in the scratch either: the next attempt succeeds
    const again = await createGitOps(wt.git, { gitRemote: "origin" }).rebaseOnto(mainSha, "feat");
    expect(again.ok).toBe(true);
  });

  it("a candidate already on main's tip: the result is the tip itself", async () => {
    const wt = await freshSlot("s-ontip");
    const r = await createGitOps(wt.git, { gitRemote: "origin" }).rebaseOnto(mainSha, "ontip");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.treeSha).toBe(onTipSha);
    expect(keptOld(path.join(wt.path, "stale.txt"))).toBe(true);
    expect(git(wt.path, "status", "--porcelain")).toBe("");
  });

  it("self-heals: a rebase a kill left in the scratch, and a repaired slot", async () => {
    const wt = await freshSlot("s-heal");
    const ops = createGitOps(wt.git, { gitRemote: "origin" });
    expect((await ops.rebaseOnto(mainSha, "feat")).ok).toBe(true);
    // leave a conflicted rebase in progress in the scratch (a kill mid-rebase)
    const scratch = `${wt.path}.rebase-scratch`;
    git(scratch, "checkout", "--detach", "--force", conflictSha);
    const halted = spawnSync(
      "git",
      ["-c", "user.email=a@b", "-c", "user.name=n", "rebase", mainSha],
      { cwd: scratch, encoding: "utf8" },
    );
    expect(halted.status).not.toBe(0);
    expect(
      existsSync(path.join(git(scratch, "rev-parse", "--absolute-git-dir"), "rebase-merge")),
    ).toBe(true);
    await wt.resetForAttempt();
    const r1 = await ops.rebaseOnto(mainSha, "feat");
    expect(r1.ok).toBe(true);
    // the slot is repaired (rm -rf + re-clone): the old scratch points at a gone repository
    await wt.repair();
    await wt.resetForAttempt();
    const r2 = await createGitOps(wt.git, { gitRemote: "origin" }).rebaseOnto(mainSha, "feat");
    expect(r2.ok).toBe(true);
    expect(git(wt.path, "status", "--porcelain")).toBe("");
  });
});

describe.skipIf(!GIT_AVAILABLE)(
  "assembleGroup members keep untouched files (real two-repo)",
  () => {
    let tmpRoot: string;

    afterAll(() => {
      try {
        rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });

    it("inner and outer slots: a file main changed since the members' base keeps its mtime", async () => {
      tmpRoot = mkdtempSync(path.join(tmpdir(), "pm-int-scratch-grp-"));
      const innerBare = path.join(tmpRoot, "inner.git");
      const outerBare = path.join(tmpRoot, "outer.git");
      await simpleGit().init(["--bare", "--initial-branch=main", innerBare]);
      await simpleGit().init(["--bare", "--initial-branch=main", outerBare]);

      const innerSeed = path.join(tmpRoot, "inner-seed");
      await simpleGit().clone(innerBare, innerSeed);
      const ig = simpleGit(innerSeed);
      await configIdentity(ig);
      const innerBase = await commitFile(ig, innerSeed, "lib.txt", "v1\n", "inner base");
      await ig.branch(["-M", "main"]);
      await ig.push(["-u", "origin", "main"]);
      await ig.checkoutLocalBranch("feature/inner");
      const innerFeat = await commitFile(
        ig,
        innerSeed,
        "feature.txt",
        "inner feature\n",
        "inner feat",
      );
      await ig.push(["-u", "origin", "feature/inner"]);
      await ig.checkout("main");
      const innerMain = await commitFile(ig, innerSeed, "lib.txt", "v2\n", "inner main moves");
      await ig.push(["origin", "main"]);

      const outerSeed = path.join(tmpRoot, "outer-seed");
      await simpleGit().clone(outerBare, outerSeed);
      const og = simpleGit(outerSeed);
      await configIdentity(og);
      writeFileSync(path.join(outerSeed, "top.txt"), "top v1\n");
      writeFileSync(
        path.join(outerSeed, ".gitmodules"),
        `[submodule "rynx"]\n\tpath = vendor/rynx\n\turl = ${innerBare.replace(/\\/g, "/")}\n`,
      );
      await og.add(["top.txt", ".gitmodules"]);
      await og.raw(["update-index", "--add", "--cacheinfo", `160000,${innerBase},vendor/rynx`]);
      await og.commit("outer base");
      await og.branch(["-M", "main"]);
      await og.push(["-u", "origin", "main"]);
      await og.checkoutLocalBranch("feature/outer");
      const outerFeat = await commitFile(og, outerSeed, "app.txt", "outer feature\n", "outer feat");
      await og.push(["-u", "origin", "feature/outer"]);
      await og.checkout("main");
      await commitFile(og, outerSeed, "top.txt", "top v2\n", "outer main moves");
      await og.push(["origin", "main"]);

      const worktreeRoot = path.join(tmpRoot, "wtroot");
      const pool = (name: string, url: string) =>
        createWorktreePool({
          worktreeRoot,
          worktreeName: name,
          gitRepoUrl: url,
          gitRemote: "origin",
          gitMainBranch: "main",
          parallelism: 1,
          cleanKeep: [],
        });
      const innerPool = pool("inner", innerBare);
      const outerPool = pool("outer", outerBare);
      await innerPool.ensureAll();
      await outerPool.ensureAll();
      // Slots at main with the to-be-kept files pinned old (as a previous attempt leaves them).
      const iw = innerPool.acquire()!;
      await iw.resetForAttempt();
      pinOld(path.join(iw.path, "lib.txt"));
      innerPool.release(iw);
      const ow = outerPool.acquire()!;
      await ow.resetForAttempt();
      pinOld(path.join(ow.path, "top.txt"));
      outerPool.release(ow);

      const result = await assembleGroup({
        acquireInner: () => innerPool.acquire(),
        releaseInner: (wt) => innerPool.release(wt),
        acquireOuter: () => outerPool.acquire(),
        releaseOuter: (wt) => outerPool.release(wt),
        gitOps: (p) => createGitOps(simpleGit(p)),
        innerRef: innerFeat,
        outerRef: outerFeat,
        gitlinkPath: "vendor/rynx",
        gitRemote: "origin",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(`assembly failed: ${result.reason} ${result.detail ?? ""}`);
      expect(git(result.innerWt.path, "rev-parse", "HEAD~1")).toBe(innerMain);
      expect(keptOld(path.join(result.innerWt.path, "lib.txt"))).toBe(true);
      expect(keptOld(path.join(result.outerWt.path, "top.txt"))).toBe(true);
      expect(existsSync(path.join(result.outerWt.path, "app.txt"))).toBe(true);
      result.release();
    });
  },
);
