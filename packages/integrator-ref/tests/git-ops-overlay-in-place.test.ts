import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import { createGitOps, overlayCleanKeep } from "../src/git-ops.js";

/**
 * The gitlink overlay in the outer slot is moved IN PLACE (2026-12-05). The old
 * `rm -rf <gitlinkPath>` + `checkout-index -a -f` gave every inner file a new
 * mtime on every outer attempt, so FASTBuild saw every engine object dirty and
 * relinked every dependent library and exe even with its database kept.
 *
 * Properties: a file whose content did not change between two inner SHAs keeps
 * its (pinned, 2001) mtime; a deleted path is gone; untracked files go unless
 * clean_keep keeps them, as in the rest of the slot; the overlay's content is
 * the same as a from-scratch materialize; a pass cut short forces a full one.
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
const GL = "vendor/rynx";

async function configIdentity(g: SimpleGit): Promise<void> {
  await g.addConfig("user.email", "int@test.local");
  await g.addConfig("user.name", "Integrator Test");
  await g.addConfig("commit.gpgsign", "false");
}

function keptOld(file: string): boolean {
  return Math.abs(statSync(file).mtimeMs - OLD.getTime()) < 2000;
}

/** Pin a file's mtime and refresh the overlay index that tracks it (what a git write leaves). */
function pinOld(file: string, cwd: string, index: string, extra: string[] = []): void {
  utimesSync(file, OLD, OLD);
  spawnSync("git", [...extra, "update-index", "-q", "--refresh"], {
    cwd,
    env: { ...process.env, GIT_INDEX_FILE: index },
  });
}

/** path -> sha256 of every file under `dir` (the overlay's content identity). */
function contentHash(dir: string): string {
  const rows: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else
        rows.push(
          `${path.relative(dir, p).replace(/\\/g, "/")} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`,
        );
    }
  };
  walk(dir);
  return rows.sort().join("\n");
}

describe("overlayCleanKeep", () => {
  it("applies only patterns anchored inside the overlay, re-anchored; a kept parent keeps all", () => {
    expect(
      overlayCleanKeep(
        ["build/", "*.fdb", "vendor/rynx/ext/d/out/", "other/x"],
        "vendor/rynx/ext/d",
      ),
    ).toEqual(["/out/"]);
    expect(overlayCleanKeep(["/vendor/rynx/gen/build/", "build/"], "vendor/rynx")).toEqual([
      "/gen/build/",
    ]);
    expect(overlayCleanKeep(["vendor/rynx/"], "vendor/rynx/ext/d")).toBeNull();
    expect(overlayCleanKeep(["/vendor/rynx/ext/d"], "vendor/rynx/ext/d")).toBeNull();
  });
});

describe.skipIf(!GIT_AVAILABLE)("materializeSubmoduleWorktree in place (real git)", () => {
  let tmpRoot: string;
  let innerPool: string;
  let c1: string;
  let c2: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    tmpRoot = mkdtempSync(path.join(tmpdir(), "pm-int-overlay-"));
    // file-protocol submodule clones (CVE-2022-39253): allowed for this suite only.
    for (const [k, v] of Object.entries({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "protocol.file.allow",
      GIT_CONFIG_VALUE_0: "always",
    })) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    // nested dep: d1 then d2 (dep.txt unchanged, dep2.txt changes)
    const nestedBare = path.join(tmpRoot, "nested.git");
    const nestedSeed = path.join(tmpRoot, "nested-seed");
    await simpleGit().init(["--bare", "--initial-branch=main", nestedBare]);
    await simpleGit().clone(nestedBare, nestedSeed);
    const ng = simpleGit(nestedSeed);
    await configIdentity(ng);
    writeFileSync(path.join(nestedSeed, "dep.txt"), "dep same\n");
    writeFileSync(path.join(nestedSeed, "dep2.txt"), "dep v1\n");
    await ng.add(["dep.txt", "dep2.txt"]);
    await ng.commit("d1");
    await ng.branch(["-M", "main"]);
    await ng.push(["-u", "origin", "main"]);

    const innerBare = path.join(tmpRoot, "inner.git");
    const innerSeed = path.join(tmpRoot, "inner-seed");
    await simpleGit().init(["--bare", "--initial-branch=main", innerBare]);
    await simpleGit().clone(innerBare, innerSeed);
    const ig = simpleGit(innerSeed);
    await configIdentity(ig);
    mkdirSync(path.join(innerSeed, "dir"));
    writeFileSync(path.join(innerSeed, "a.txt"), "a v1\n");
    writeFileSync(path.join(innerSeed, "b.txt"), "b same\n");
    writeFileSync(path.join(innerSeed, "gone.txt"), "deleted in c2\n");
    writeFileSync(path.join(innerSeed, "dir", "c.txt"), "c same\n");
    await ig.add(["a.txt", "b.txt", "gone.txt", "dir/c.txt"]);
    await ig.raw(["submodule", "add", nestedBare.replace(/\\/g, "/"), "ext/dep"]);
    await ig.commit("c1");
    await ig.branch(["-M", "main"]);
    await ig.push(["-u", "origin", "main"]);
    c1 = (await ig.revparse(["HEAD"])).trim();
    // d2 + c2
    writeFileSync(path.join(nestedSeed, "dep2.txt"), "dep v2\n");
    await ng.add(["dep2.txt"]);
    await ng.commit("d2");
    await ng.push(["origin", "main"]);
    await simpleGit(path.join(innerSeed, "ext", "dep")).raw(["pull", "-q", "origin", "main"]);
    writeFileSync(path.join(innerSeed, "a.txt"), "a v2\n");
    writeFileSync(path.join(innerSeed, "new.txt"), "added in c2\n");
    await ig.raw(["rm", "-q", "gone.txt"]);
    await ig.add(["a.txt", "new.txt", "ext/dep"]);
    await ig.commit("c2");
    await ig.push(["origin", "main"]);
    c2 = (await ig.revparse(["HEAD"])).trim();

    innerPool = path.join(tmpRoot, "inner-pool");
    await simpleGit().clone(innerBare, innerPool);
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  async function outerSlot(name: string, cleanKeep: string[]) {
    const wt = path.join(tmpRoot, name);
    await simpleGit().init(["--initial-branch=main", wt]);
    const g = simpleGit(wt);
    await configIdentity(g);
    writeFileSync(path.join(wt, "top.txt"), "top\n");
    await g.add(["top.txt"]);
    await g.commit("outer");
    return { wt, ops: createGitOps(g, { cleanKeep }) };
  }

  async function innerAt(sha: string): Promise<void> {
    const g = simpleGit(innerPool);
    await g.raw(["checkout", "-q", "--detach", sha]);
  }

  async function materialize(o: { wt: string; ops: ReturnType<typeof createGitOps> }, sha: string) {
    await innerAt(sha);
    await o.ops.fetchFromPath(innerPool, sha);
    await o.ops.materializeSubmoduleWorktree(GL, sha, innerPool);
  }

  const overlay = (wt: string, ...p: string[]): string => path.join(wt, "vendor", "rynx", ...p);
  const topIndex = (wt: string): string =>
    path.join(wt, ".git", "pm-overlay", "vendor_rynx", "top.index");

  it("moves c1 -> c2 in place: unchanged files keep their mtime, deletions go, untracked obeys clean_keep, content == from scratch", async () => {
    const o = await outerSlot("outer-inplace", [
      "vendor/rynx/keep/",
      "vendor/rynx/ext/dep/out/",
      "*.fdb",
      "build/",
    ]);
    await materialize(o, c1);
    pinOld(overlay(o.wt, "b.txt"), o.wt, topIndex(o.wt));
    pinOld(overlay(o.wt, "dir", "c.txt"), o.wt, topIndex(o.wt));
    const nestedGitDir = spawnSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: path.join(innerPool, "ext", "dep"),
      encoding: "utf8",
    }).stdout.trim();
    pinOld(
      overlay(o.wt, "ext", "dep", "dep.txt"),
      overlay(o.wt, "ext", "dep"),
      path.join(o.wt, ".git", "pm-overlay", "vendor_rynx", "nested", "ext_dep.index"),
      ["--git-dir", nestedGitDir, "--work-tree", overlay(o.wt, "ext", "dep")],
    );
    // a verify's leftovers: junk, kept build dirs (top + nested), and outputs
    // matched only by the slot's unanchored patterns (not kept inside the overlay)
    writeFileSync(overlay(o.wt, "junk.obj"), "x");
    mkdirSync(overlay(o.wt, "ext", "dep", "out"));
    writeFileSync(overlay(o.wt, "ext", "dep", "out", "d.obj"), "kept");
    mkdirSync(overlay(o.wt, "build"));
    writeFileSync(overlay(o.wt, "build", "t.exe"), "x");
    mkdirSync(overlay(o.wt, "keep"));
    writeFileSync(overlay(o.wt, "keep", "lib.obj"), "kept");
    writeFileSync(overlay(o.wt, "engine.fdb"), "db");
    writeFileSync(overlay(o.wt, "ext", "dep", "junk.o"), "x");

    await materialize(o, c2);

    expect(keptOld(overlay(o.wt, "b.txt"))).toBe(true);
    expect(keptOld(overlay(o.wt, "dir", "c.txt"))).toBe(true);
    expect(keptOld(overlay(o.wt, "ext", "dep", "dep.txt"))).toBe(true);
    expect(readFileSync(overlay(o.wt, "a.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("a v2\n");
    expect(
      readFileSync(overlay(o.wt, "ext", "dep", "dep2.txt"), "utf8").replace(/\r\n/g, "\n"),
    ).toBe("dep v2\n");
    expect(existsSync(overlay(o.wt, "new.txt"))).toBe(true);
    expect(existsSync(overlay(o.wt, "gone.txt"))).toBe(false);
    expect(existsSync(overlay(o.wt, "junk.obj"))).toBe(false);
    expect(existsSync(overlay(o.wt, "ext", "dep", "junk.o"))).toBe(false);
    expect(readFileSync(overlay(o.wt, "keep", "lib.obj"), "utf8")).toBe("kept");
    expect(readFileSync(overlay(o.wt, "ext", "dep", "out", "d.obj"), "utf8")).toBe("kept");
    expect(existsSync(overlay(o.wt, "engine.fdb"))).toBe(false);
    expect(existsSync(overlay(o.wt, "build"))).toBe(false);
    expect(existsSync(overlay(o.wt, "ext", "dep", ".git"))).toBe(false);

    // content identity: the kept files aside, the same bytes as a fresh materialize of c2
    rmSync(overlay(o.wt, "keep"), { recursive: true, force: true });
    rmSync(overlay(o.wt, "ext", "dep", "out"), { recursive: true, force: true });
    const fresh = await outerSlot("outer-fresh", []);
    await materialize(fresh, c2);
    expect(contentHash(overlay(o.wt))).toBe(contentHash(overlay(fresh.wt)));
    // and the slot's committed tree is untouched
    expect(
      spawnSync("git", ["status", "--porcelain"], { cwd: o.wt, encoding: "utf8" }).stdout,
    ).toMatch(/^(\?\? vendor\/\n?)?$/);
  });

  it("a pass cut short (no manifest) makes the next one rebuild from scratch", async () => {
    const o = await outerSlot("outer-cut", ["vendor/rynx/keep/"]);
    await materialize(o, c1);
    mkdirSync(overlay(o.wt, "keep"));
    writeFileSync(overlay(o.wt, "keep", "lib.obj"), "kept");
    pinOld(overlay(o.wt, "b.txt"), o.wt, topIndex(o.wt));
    rmSync(path.join(o.wt, ".git", "pm-overlay", "vendor_rynx", "manifest.json"));
    await materialize(o, c2);
    expect(keptOld(overlay(o.wt, "b.txt"))).toBe(false);
    expect(existsSync(overlay(o.wt, "keep"))).toBe(false);
    expect(existsSync(overlay(o.wt, "gone.txt"))).toBe(false);
    expect(existsSync(overlay(o.wt, "new.txt"))).toBe(true);
  });

  it("a pass of the other caller shape (no inner worktree) is followed by a full rebuild", async () => {
    const o = await outerSlot("outer-shape", []);
    await materialize(o, c1);
    pinOld(overlay(o.wt, "b.txt"), o.wt, topIndex(o.wt));
    // without the inner worktree: no nested overlay, so nested dirs are not left stale
    await o.ops.fetchFromPath(innerPool, c2);
    await o.ops.materializeSubmoduleWorktree(GL, c2, undefined);
    expect(existsSync(overlay(o.wt, "ext", "dep", "dep.txt"))).toBe(false);
    expect(keptOld(overlay(o.wt, "b.txt"))).toBe(false);
    // and back: correct content, nested included
    await materialize(o, c2);
    const fresh = await outerSlot("outer-shape-fresh", []);
    await materialize(fresh, c2);
    expect(contentHash(overlay(o.wt))).toBe(contentHash(overlay(fresh.wt)));
  });
});
