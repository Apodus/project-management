import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { simpleGit } from "simple-git";
import { afterEach, describe, expect, it } from "vitest";
import { createGitOps } from "../src/git-ops.js";
import { createLogger } from "../src/logger.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
    },
  }).trim();
}

describe("alignSubmoduleCheckout (single-repo managed gitlink alignment)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("aligns a stale submodule checkout (fetching if needed) to HEAD's committed gitlink and preserves untracked build files", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pm-align-sub-"));
    dirs.push(root);

    // 1. Bare inner remote + working inner clone with two commits (v1 and v2).
    const innerBare = path.join(root, "inner.git");
    git(root, ["init", "--bare", "-b", "main", innerBare]);
    const innerWork = path.join(root, "inner-work");
    git(root, ["clone", innerBare, innerWork]);
    git(innerWork, ["checkout", "-b", "main"]);
    writeFileSync(path.join(innerWork, "ver.txt"), "v1\n");
    git(innerWork, ["add", "ver.txt"]);
    git(innerWork, ["commit", "-m", "inner v1"]);
    const shaV1 = git(innerWork, ["rev-parse", "HEAD"]);
    git(innerWork, ["push", "-u", "origin", "main"]);

    // 2. Outer repo containing `sub` submodule pinned at v1.
    const outer = path.join(root, "outer");
    git(root, ["init", "-b", "main", outer]);
    git(outer, ["-c", "protocol.file.allow=always", "submodule", "add", innerBare, "sub"]);
    git(outer, ["commit", "-m", "add sub at v1"]);
    // Drop an untracked build artifact inside the submodule — alignment must not wipe it.
    const buildArtifact = path.join(outer, "sub", "build_artifact.bin");
    writeFileSync(buildArtifact, "warm-cache");

    // 3. Advance inner remote to v2, and update outer's committed gitlink to v2 WITHOUT updating outer/sub on disk.
    writeFileSync(path.join(innerWork, "ver.txt"), "v2\n");
    git(innerWork, ["add", "ver.txt"]);
    git(innerWork, ["commit", "-m", "inner v2"]);
    const shaV2 = git(innerWork, ["rev-parse", "HEAD"]);
    git(innerWork, ["push", "origin", "main"]);

    git(outer, ["update-index", "--cacheinfo", `160000,${shaV2},sub`]);
    git(outer, ["commit", "-m", "bump sub gitlink to v2"]);

    // Negative control: before alignment, outer/sub is still stale at v1!
    expect(git(path.join(outer, "sub"), ["rev-parse", "HEAD"])).toBe(shaV1);
    expect(readFileSync(path.join(outer, "sub", "ver.txt"), "utf8").trim()).toBe("v1");

    // 4. Align via GitOps: fetches shaV2 into outer/sub, checks it out, keeps buildArtifact.
    const logger = createLogger("silent");
    const ops = createGitOps(simpleGit(outer), { gitRemote: "origin", logger });
    const res1 = await ops.alignSubmoduleCheckout!("sub");
    expect(res1).toEqual({ aligned: true, from: shaV1, to: shaV2 });
    expect(git(path.join(outer, "sub"), ["rev-parse", "HEAD"])).toBe(shaV2);
    expect(readFileSync(path.join(outer, "sub", "ver.txt"), "utf8").trim()).toBe("v2");
    expect(readFileSync(buildArtifact, "utf8")).toBe("warm-cache");

    // 5. Idempotent second call: already aligned -> no-op.
    const res2 = await ops.alignSubmoduleCheckout!("sub");
    expect(res2).toEqual({ aligned: false, from: shaV2, to: shaV2 });

    // 6. Unknown path: no gitlink -> safe no-op.
    const res3 = await ops.alignSubmoduleCheckout!("no-such-submodule");
    expect(res3).toEqual({ aligned: false, from: null, to: null });
  });
});
