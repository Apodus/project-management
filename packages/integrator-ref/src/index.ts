import { Command } from "commander";
import path from "node:path";
import { simpleGit } from "simple-git";
import { createBindingResolver } from "./binding-clone.js";
import { ConfigError, loadConfig, type CliArgs } from "./config.js";
import { PmClient } from "./pm-client.js";
import { createLogger, resolveDaemonLogFile } from "./logger.js";
import { createGitOps } from "./git-ops.js";
import { createWorktreePool } from "./worktree-pool.js";
import { createResolverPool } from "./resolver-pool.js";
import { createClaudeResolverRunner } from "./resolver-runner.js";
import { makeOnOutcome } from "./resolution-outcome.js";
import { createSseSubscriber } from "./sse-subscriber.js";
import { reclaimStrandedGroups, reclaimStrandedRequests } from "./recovery.js";
import { runBatchLoop, type GroupLaneDeps } from "./batch.js";
import type { RepoLane } from "./group-integration.js";
import { chaosFailOuterPushOnce } from "./chaos.js";
import type { GitOps, PushResult } from "./git-ops.js";
import { buildHeartbeat } from "./heartbeat.js";
import { VERSION } from "./version.js";
import { describeRunningBundle, versionWithBundle } from "./bundle-identity.js";
import { watchStopFile } from "./stop-file.js";
import { createFileRejectedTipLedger } from "./rejected-tips.js";
import {
  commandIdentityProbe,
  createHostSlots,
  describeQueue,
  assertQueueWritable,
  readHostSlotsFile,
  UNBOUNDED_HOST_SLOTS,
  type HostSlots,
} from "./host-slot.js";

async function main(): Promise<void> {
  const program = new Command()
    .name("pm-integrator")
    .description("Reference integrator process for the PM merge train")
    .version(VERSION)
    .option("--project <id>", "Project ULID")
    .option("--resource <name>", "Train lane resource name", "main")
    .option("--pm-url <url>", "PM API base URL")
    .option("--token <envVar>", "Env var containing PM API token", "PM_API_TOKEN")
    .option("--log-level <level>", "pino log level (trace|debug|info|warn|error|fatal)")
    .option("--poll-interval-sec <sec>", "Polling interval in seconds", "30")
    .option(
      "--stop-file <path>",
      "Stop gracefully (as on SIGTERM) once this file exists; the file is left for the supervisor",
    )
    .option("--lane <name>", "This lane's name on the host (labels its host-slot tickets)")
    .option(
      "--host-slots-file <path>",
      "lanes.json whose `hostSlots` bounds concurrent verifies on this host (absent block = unbounded)",
    )
    .option(
      "--host-slots-probe",
      "Print the host-slot queue as this implementation reads it (liveness included) and exit",
    )
    .parse(process.argv);

  const args = program.opts() as CliArgs & {
    pollIntervalSec?: string;
    stopFile?: string;
    lane?: string;
    hostSlotsFile?: string;
    hostSlotsProbe?: boolean;
  };

  // Read-only queue dump (game_one's cross-implementation identity test drives
  // this): no token, no PM, no side effects.
  if (args.hostSlotsProbe) {
    try {
      if (!args.hostSlotsFile) throw new Error("--host-slots-probe needs --host-slots-file");
      const hsc = readHostSlotsFile(args.hostSlotsFile);
      if (!hsc) throw new Error(`${args.hostSlotsFile} declares no hostSlots`);
      for (const line of await describeQueue(hsc, commandIdentityProbe(hsc.identityCommand))) {
        process.stdout.write(`${line}\n`);
      }
      process.exit(0);
    } catch (err) {
      process.stderr.write(
        `host-slots-probe: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(2);
    }
    return;
  }
  // Phase 7.4 §3.2: the integrator's package version, reported on every
  // heartbeat. Sourced from the generated version.ts (single source of truth =
  // package.json), which is also what we pass to commander's .version() above.
  // Phase 7.4 reported the bare package version here. It was `0.1.0` on the
  // bundle that graded five aborted verifies as passes and it is `0.1.0` now,
  // so it could not answer the one question an operator asks after a restart:
  // is this the code we just landed? The running bundle's identity is appended
  // so the existing field carries the answer.
  const bundle = describeRunningBundle(process.argv[1] ?? "");
  const version = versionWithBundle(VERSION, bundle);
  // The file sink is wired HERE (the daemon entry), not inside createLogger, so
  // a library/test caller never drops a daemon.log next to its own entry point.
  // Without it the daemon's own account of what it was doing lives only in the
  // launching console's scrollback — which is why the §14.15 wedge had to be
  // reconstructed from PM's activity_log after the fact.
  const logger = createLogger(
    args.logLevel ?? process.env.PM_LOG_LEVEL ?? "info",
    resolveDaemonLogFile(),
  );

  // ── Last-resort observability net (no auto-restart). ──────────────────────
  // The hot loop + SSE subscriber already contain every API/connection error
  // (retry + backoff), so a PM restart should NOT kill a healthy integrator.
  // But an error that escapes those guards — a throw in a timer/callback, an
  // unawaited rejection — otherwise hits Node's DEFAULT handler, which prints a
  // bare message to STDERR and exits. pino logs to STDOUT, so when a launcher
  // only surfaces stdout that death looks silent ("it just died, nothing in the
  // console"). These handlers route the cause through pino (FATAL, with stack)
  // BEFORE exiting, so the death is visible on the stream operators tail. We
  // deliberately exit(1) and do NOT self-restart: a crash stays a crash (no loop
  // to mask a systemic fault), just a diagnosable one.
  const describeErr = (e: unknown) =>
    e instanceof Error ? { message: e.message, stack: e.stack } : { message: String(e) };
  process.on("unhandledRejection", (reason) => {
    logger.fatal({ err: describeErr(reason) }, "unhandledRejection — exiting");
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    logger.fatal({ err: describeErr(err) }, "uncaughtException — exiting");
    process.exit(1);
  });

  const tokenEnvVar = args.token ?? "PM_API_TOKEN";
  const token = process.env[tokenEnvVar];
  if (!token) {
    logger.fatal({ tokenEnvVar }, `Token env var ${tokenEnvVar} is empty`);
    process.exit(1);
  }
  const pmUrl = (args.pmUrl ?? process.env.PM_API_URL ?? "http://localhost:3000").replace(
    /\/+$/,
    "",
  );
  const pmClient = new PmClient({ baseUrl: pmUrl, token });

  let cfg;
  try {
    cfg = await loadConfig(args, process.env as Record<string, string | undefined>, pmClient);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.fatal({ err: err.message }, "Configuration invalid");
    } else {
      logger.fatal(
        { err: err instanceof Error ? err.message : String(err) },
        "Failed to load config",
      );
    }
    // Code 2 = config/validation failure (systemd: don't restart). Code 1
    // is reserved for unexpected runtime errors.
    process.exit(2);
    return;
  }

  logger.info(
    {
      projectId: cfg.projectId,
      resource: cfg.resource,
      verifyCommand: cfg.verifyCommand,
      worktreeRoot: cfg.worktreeRoot,
      parallelism: cfg.parallelism,
      // What this process is actually running. The hash says WHICH code; the
      // mtime says whether the file has been replaced since it was loaded, so a
      // daemon due for a restart says so itself instead of waiting to be checked.
      bundlePath: bundle.path,
      bundleSha256: bundle.sha256,
      bundleMtime: bundle.mtime,
    },
    "Integrator ready",
  );

  process.stdout.write(
    `Integrator ready for project ${cfg.projectId} resource ${cfg.resource} ` +
      `(bundle ${bundle.shortSha ?? "unknown"}, mtime ${bundle.mtime ?? "unknown"})\n`,
  );

  // ── Crash recovery: reclaim any stranded `integrating` requests. ──
  // N-tolerant: loops over EVERY `integrating` request in the lane and resets
  // each to `queued`. Takes no worktree/gitOps — purely a PM-side sweep — so it
  // is unchanged from the 7.1 wiring.
  const reclaim = await reclaimStrandedRequests(pmClient, cfg.projectId, cfg.resource, logger);
  if (reclaim.scanned > 0) {
    logger.info(reclaim, "Crash-recovery sweep complete");
  }

  // ── C4-P2: the host verify semaphore. ──
  // Bounded only when the supervisor's lanes.json declares `hostSlots`. The
  // identity probe is checked on THIS process first: a probe that cannot read a
  // start time would make every holder "unreadable = live", and the first dead
  // holder would then wedge every verify on the host, silently. Fail at boot.
  let hostSlots: HostSlots = UNBOUNDED_HOST_SLOTS;
  if (args.hostSlotsFile) {
    try {
      const hsc = readHostSlotsFile(args.hostSlotsFile);
      if (hsc) {
        const probe = commandIdentityProbe(hsc.identityCommand);
        const selfId = (await probe([process.pid])).get(process.pid);
        if (!selfId || !selfId.alive || selfId.ticks === null) {
          throw new Error(
            `hostSlots.identityCommand (${hsc.identityCommand.join(" ")}) cannot read this process's start time ` +
              `(got ${JSON.stringify(selfId ?? null)}); without it a dead holder could never be told from a live one`,
          );
        }
        assertQueueWritable(hsc.dir);
        hostSlots = createHostSlots({
          config: hsc,
          lane: args.lane ?? cfg.resource,
          logger,
          probe,
          self: { pid: process.pid, startTicks: selfId.ticks },
        });
        logger.info(
          { dir: hsc.dir, count: hsc.count, lane: args.lane ?? cfg.resource },
          "host verify slots bound",
        );
      } else {
        logger.info(
          { file: args.hostSlotsFile },
          "host verify slots: unbounded (no hostSlots declared)",
        );
      }
    } catch (err) {
      logger.fatal(
        { err: err instanceof Error ? err.message : String(err) },
        "Host slot configuration invalid",
      );
      process.exit(2);
      return;
    }
  }

  // ── Worktree pool + git-ops factory (phase 7.2). ──
  // The serial 7.1 path used a single worktree + a single gitOps bound to it.
  // The batch path leases worktrees from a size-`parallelism` pool and builds a
  // GitOps per-worktree via the factory (each member runs in its own slot).
  // At parallelism:1 the pool is a size-1 pool, so the observable behavior is a
  // batch-of-one that is byte-identical to the 7.1 serial loop.
  //
  // gitlinkPurgePaths: every declared inner gitlink_path is purged of stale
  // materialized overlays on each resetForAttempt — git itself is blind to
  // plain files at a committed gitlink path, so a leftover group-assembly
  // overlay would otherwise poison every later verify in the slot. Applied to
  // Default, resolver, and inner linked pools; the purge is self-guarding
  // (only a populated, .git-less dir at an actual 160000 gitlink is removed),
  // so it is a no-op for repos where the path is not a gitlink. The deployed
  // linked-lane policy leaves the outer worktree to group assembly's gitlink
  // normalization. Empty linked_repos ⇒ [] ⇒ byte-identical to before.
  const gitlinkPurgePaths = cfg.linkedRepos.flatMap((r) => (r.gitlinkPath ? [r.gitlinkPath] : []));
  const pool = createWorktreePool({
    parallelism: cfg.parallelism,
    worktreeRoot: cfg.worktreeRoot,
    worktreeName: cfg.worktreeName,
    gitRepoUrl: cfg.gitRepoUrl,
    gitRemote: cfg.gitRemote,
    gitMainBranch: cfg.gitMainBranch,
    cleanKeep: cfg.cleanKeep,
    gitlinkPurgePaths,
    logger,
  });
  const makeGitOps = (p: string) =>
    createGitOps(simpleGit(p), { gitRemote: cfg.gitRemote, logger, cleanKeep: cfg.cleanKeep });

  // ── Phase 7.4 §3.2 (Step 12): the shared in-flight counters + heartbeat. ──
  // A single mutable object threaded into the batch + group lane deps; the
  // single-threaded loop mutates it synchronously. The heartbeat reads it to
  // derive `status` and the `in_flight` payload. Created here so the boot beat
  // (below, after ensureAll) reports the true idle state.
  const inFlight = { requests: 0, batches: 0, groups: 0 };

  // ── C2 (failure legibility): shared lane-health state. ──
  // The lock releaser (batch + group lanes) records a FAILED lane-lock release
  // here (and clears it on a later success); every heartbeat carries it to PM
  // (integrator_health.last_release_failure) so "why is the lane idling while
  // work queues" is answerable from the dashboard. Same mutable-object idiom
  // as `inFlight`.
  const laneHealth = { lastReleaseFailure: null as { at: string; message: string } | null };

  try {
    // gc() removes stale slot clones from a previous run with a larger pool;
    // ensureAll() clones any missing slot. On-disk clones are reused across
    // runs (no destructive teardown), matching the 7.1 single-worktree reuse.
    await pool.gc();
    await pool.ensureAll();
  } catch (err) {
    logger.fatal(
      { err: err instanceof Error ? err.message : String(err) },
      "Failed to initialize worktree pool",
    );
    process.exit(1);
    return;
  }

  // ── Phase 7.6 §3/§5.1: resolver pool — constructed ONLY when enabled. ──
  // With resolver.enabled = false (default) this stays undefined, the conflict
  // seam is inert, and the train is byte-identical to 7.5. When enabled we build
  // a SEPARATE pool (size = resolver.maxConcurrent) whose worktrees carry a
  // distinct `-resolver-<i>` name so they never collide with verify-pool slots.
  let resolverPool: ReturnType<typeof createResolverPool> | undefined;
  /** §R4: cloned from the INNER linked repo, for group-member conflicts. */
  let innerResolverPool: ReturnType<typeof createResolverPool> | undefined;
  if (cfg.resolver.enabled) {
    resolverPool = createResolverPool({
      worktreeRoot: cfg.worktreeRoot,
      worktreeName: cfg.worktreeName,
      gitRepoUrl: cfg.gitRepoUrl,
      gitRemote: cfg.gitRemote,
      gitMainBranch: cfg.gitMainBranch,
      cleanKeep: cfg.cleanKeep,
      gitlinkPurgePaths,
      maxConcurrent: cfg.resolver.maxConcurrent,
      // ── Phase 7.6 Step 6 worker deps. ──
      pmClient,
      logger,
      gitOps: makeGitOps,
      verifySteps: cfg.verifySteps,
      defaultVerifyCommand: cfg.verifyCommand,
      runner: createClaudeResolverRunner(cfg),
      timeBudgetSec: cfg.resolver.timeBudgetSec,
      tokenBudget: cfg.resolver.tokenBudget,
      prompt: cfg.resolver.prompt,
      // ──────────────────────────────────────────────────────────────────
      // STEP-7 SEAM (design §5.3/§5.4): the onOutcome handler. On `resolved` it
      // PUSHES the resolved commit from `outcome.worktreePath` (reachable ONLY
      // in the resolver clone until pushed), then RESUBMITS it as a new merge
      // request carrying `resolvedFrom = origin.id` (+ origin.verifyCmd) and
      // records `resolvedRequestId` (→ resolved). On `escalate` it transitions
      // the resolution (escalated/failed) and posts a `merge_rejection` comment
      // on the origin task. Step 6 keeps the worktree LEASED until this resolves.
      // ──────────────────────────────────────────────────────────────────
      onOutcome: makeOnOutcome({
        pmClient,
        makeGitOps,
        logger,
        cfg: { projectId: cfg.projectId, gitRemote: cfg.gitRemote },
      }),
    });
    try {
      await resolverPool.gc();
      await resolverPool.ensureAll();
    } catch (err) {
      logger.fatal(
        { err: err instanceof Error ? err.message : String(err) },
        "Failed to initialize resolver worktree pool",
      );
      process.exit(1);
      return;
    }
    logger.info(
      { size: resolverPool.size, maxConcurrent: cfg.resolver.maxConcurrent },
      "Resolver pool ready (Phase 7.6)",
    );

    // ── Campaign 2026-08-15 §R4: a SECOND resolver pool, cloned from the INNER
    //    linked repo. Until now the resolver had one pool built from
    //    `cfg.gitRepoUrl`, so a cross-repo lane could not resolve anything: an
    //    inner conflict lives in the inner repo's history, and materializing it
    //    in a clone of the outer repo resolves nothing.
    //
    //    A separate pool rather than a repo-aware one, because that is already
    //    how the verify lane handles two repos (per-repo pools), and because the
    //    slots must not be shared with the verify lane — a resolver session can
    //    run for an hour and would otherwise hold a slot the lane needs to land.
    //    The `-inner` name keeps its worktrees distinct from every other pool. ──
    const innerRepo = cfg.linkedRepos.find((r) => r.role === "inner");
    if (innerRepo) {
      innerResolverPool = createResolverPool({
        worktreeRoot: cfg.worktreeRoot,
        worktreeName: `${cfg.worktreeName}-inner`,
        gitRepoUrl: innerRepo.path,
        gitRemote: cfg.gitRemote,
        gitMainBranch: cfg.gitMainBranch,
        cleanKeep: cfg.cleanKeep,
        // The inner repo owns no managed gitlink of its own.
        gitlinkPurgePaths: [],
        maxConcurrent: cfg.resolver.maxConcurrent,
        pmClient,
        logger,
        gitOps: makeGitOps,
        verifySteps: cfg.verifySteps,
        defaultVerifyCommand: cfg.verifyCommand,
        runner: createClaudeResolverRunner(cfg),
        timeBudgetSec: cfg.resolver.timeBudgetSec,
        tokenBudget: cfg.resolver.tokenBudget,
        prompt: cfg.resolver.prompt,
        onOutcome: makeOnOutcome({
          pmClient,
          makeGitOps,
          logger,
          cfg: { projectId: cfg.projectId, gitRemote: cfg.gitRemote },
        }),
      });
      try {
        await innerResolverPool.gc();
        await innerResolverPool.ensureAll();
        logger.info(
          { size: innerResolverPool.size, repo: innerRepo.name },
          "Inner-repo resolver pool ready (campaign 2026-08-15 §R4)",
        );
      } catch (err) {
        // NOT fatal, unlike the main pool: a cross-repo lane that cannot build
        // inner resolver worktrees should still integrate and land. The seam
        // simply stays inert and group conflicts keep rejecting as before.
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          "could not initialize the inner-repo resolver pool; group conflicts will reject rather than resolve",
        );
        innerResolverPool = undefined;
      }
    }
  }

  // ── Phase 7.3 group lane (Step 10) — only when linkedRepos are declared. ──
  // Build a per-repo pool + binding clone for each linked repo, role from
  // config. Absent linkedRepos → groupLane stays undefined → exact 7.2 path.
  let groupLane: GroupLaneDeps | undefined;
  if (cfg.linkedRepos.length > 0) {
    const inner = cfg.linkedRepos.find((r) => r.role === "inner");
    const outer = cfg.linkedRepos.find((r) => r.role === "outer");
    if (!inner || !outer) {
      logger.fatal(
        { linkedRepos: cfg.linkedRepos.map((r) => r.role) },
        "Group integration requires exactly one inner and one outer linked repo",
      );
      process.exit(2);
      return;
    }
    const makeLane = (
      repo: (typeof cfg.linkedRepos)[number],
    ): { lane: RepoLane; pool: ReturnType<typeof createWorktreePool> } => {
      const lanePool = createWorktreePool({
        parallelism: cfg.parallelism,
        worktreeRoot: cfg.worktreeRoot,
        worktreeName: `${cfg.worktreeName}-${repo.role}`,
        gitRepoUrl: repo.path,
        gitRemote: cfg.gitRemote,
        gitMainBranch: cfg.gitMainBranch,
        cleanKeep: cfg.cleanKeep,
        // Preserve the deployed linked-lane policy: only the inner pool may
        // purge managed gitlink overlays. The outer worktree owns the gitlink
        // entry and is normalized by group assembly itself.
        gitlinkPurgePaths: repo.role === "outer" ? [] : gitlinkPurgePaths,
        logger,
      });
      // Binding clone: a LOCAL `--mirror` clone of the linked repo, used ONLY to
      // resolve a member's ref (commitSha/branch). `repo.path` may be a remote
      // URL (the documented "clone URL" form) — and simple-git refuses to bind
      // to anything that isn't an existing local directory — so we cannot
      // `simpleGit(repo.path)` it directly. Instead we maintain a local mirror
      // under worktreeRoot (refs + objects only; no working tree, no LFS smudge
      // — all that ref resolution needs) and FETCH it before each resolution to
      // pick up the worker's just-pushed branch/commit. resolveRefInClone returns
      // null (not throw) for an absent ref — `--verify <ref>^{commit}` FAILS when
      // the object/ref is not present in THIS clone (unlike a bare rev-parse of a
      // full sha, which echoes any 40-hex string back), so the commitSha-first
      // binding resolves in exactly one repo. Extracted + unit-tested in
      // ./binding-clone.ts (the file:// URL case guards the remote-URL regression).
      const bindDir = path.join(cfg.worktreeRoot, `bind-${repo.name}.git`);
      const binding = createBindingResolver(repo.path, bindDir, logger);
      const lane: RepoLane = {
        role: repo.role,
        name: repo.name,
        acquire: () => lanePool.acquire(),
        release: (wt) => lanePool.release(wt),
        gitOps: (p) =>
          createGitOps(simpleGit(p), {
            gitRemote: cfg.gitRemote,
            logger,
            cleanKeep: cfg.cleanKeep,
          }),
        gitlinkPath: repo.gitlinkPath,
        resolveRefInClone: (ref) => binding.resolveRefInClone(ref),
      };
      return { lane, pool: lanePool };
    };
    const innerBuilt = makeLane(inner);
    const outerBuilt = makeLane(outer);

    // ── CHAOS (test-only): PM_CHAOS_FAIL_OUTER_PUSH=once makes the OUTER push in
    //    the §6 atomic land return a PushFailure exactly ONCE (the deterministic
    //    orphan trigger for E2E flow c/d). The first outer push (after inner
    //    landed) fails → orphan + incident; every subsequent push (incl. the §7
    //    recovery roll-forward, which uses the OUTER lane's gitOps) delegates to
    //    the real gitOps. Gated; no-op in production.
    //
    //    NOTE: group assembly builds BOTH the inner and outer GitOps from the
    //    INNER lane's `gitOps` factory (group-integration wires
    //    `gitOps: innerLane.gitOps` for assembleGroup). So to induce the LAND's
    //    outer push to fail we wrap the INNER lane factory and discriminate by
    //    the outer worktree's path suffix ("-outer"); the OUTER lane's factory is
    //    left real so the recovery push succeeds. (Mirrors the
    //    group-land.test.ts failingPushGitOps technique.) ──
    if (chaosFailOuterPushOnce()) {
      const realInnerGitOps = innerBuilt.lane.gitOps;
      let outerPushFailed = false;
      const outerMarker = `${cfg.worktreeName}-${outer.role}`;
      innerBuilt.lane.gitOps = (p: string): GitOps => {
        const g = realInnerGitOps(p);
        if (!p.includes(outerMarker)) return g;
        return {
          ...g,
          async push(remote: string, branch: string): Promise<PushResult> {
            if (!outerPushFailed) {
              outerPushFailed = true;
              logger.warn({ worktree: p }, "CHAOS: failing outer push once (orphan trigger)");
              return { ok: false, reason: "network", stderr: "induced chaos outer push failure" };
            }
            return g.push(remote, branch);
          },
        };
      };
    }
    try {
      await innerBuilt.pool.gc();
      await innerBuilt.pool.ensureAll();
      await outerBuilt.pool.gc();
      await outerBuilt.pool.ensureAll();
    } catch (err) {
      logger.fatal(
        { err: err instanceof Error ? err.message : String(err) },
        "Failed to initialize linked-repo worktree pools",
      );
      process.exit(1);
      return;
    }
    groupLane = {
      innerLane: innerBuilt.lane,
      outerLane: outerBuilt.lane,
      integratorId: undefined,
      innerLogsDir: undefined,
      outerLogsDir: undefined,
      // §14.15 slot-leak seal for the cross-repo lane: at the end of a group
      // pass nothing legitimately holds a per-repo slot (the land releases in
      // its own finally), so anything still leased is stranded and would wedge
      // the lane until restart.
      reclaimLanes: () => innerBuilt.pool.reclaimAll() + outerBuilt.pool.reclaimAll(),
    };

    // ── Crash recovery: reclaim stranded GROUPS (design §9 finding 2 / §6.4). ──
    // Only when a group lane exists (linkedRepos declared). A group left
    // `integrating` by a crash with NO open incident is the §6.4
    // crash-between-PUSH-1-and-incident-write window — reset the whole group
    // (atomic group+members) so it re-integrates as a clean atom. A group WITH
    // an open incident is a real orphan, left for the §7 rollforward sweep.
    const reclaimGroups = await reclaimStrandedGroups(
      pmClient,
      cfg.projectId,
      cfg.resource,
      logger,
    );
    if (reclaimGroups.scanned > 0) {
      logger.info(reclaimGroups, "Stranded-group recovery sweep complete");
    }
  }

  // ── Phase 7.4 §3.5/§3.6 (Step 12): the health heartbeat. ──
  // The integrator POSTs a heartbeat on a fixed interval REGARDLESS of whether
  // it holds a lock or is idle (the dedicated-channel design, §3.1) — PM tracks
  // last-seen per (project, resource) and raises integrator_unhealthy on a stale
  // beat. This is INDEPENDENT of the lock heartbeat (which only runs during a
  // batch). One boot beat fires immediately so "last heard" is fresh the moment
  // the integrator comes up; the timer then re-beats every heartbeatIntervalSec.
  // Fire-and-forget: a failed heartbeat POST must NEVER break / reject into the
  // loop. We swallow the promise with .catch and never await it.
  const emitHeartbeat = (): void => {
    pmClient
      .postHeartbeat(
        cfg.projectId,
        buildHeartbeat({
          resource: cfg.resource,
          pool,
          inFlight,
          version,
          laneHealth,
          ...(hostSlots.bounded ? { hostSlots: hostSlots.snapshot() } : {}),
        }),
      )
      .catch((e) => logger.warn(`heartbeat post failed: ${String(e)}`));
  };
  emitHeartbeat(); // boot beat
  const heartbeatTimer = setInterval(emitHeartbeat, cfg.heartbeatIntervalSec * 1000);
  heartbeatTimer.unref?.();

  // ── SSE subscriber (latency hint; poll is the correctness floor). ──
  const sub = createSseSubscriber({
    baseUrl: pmUrl,
    token,
    projectId: cfg.projectId,
    logger,
  });
  sub.start();

  // ── Shutdown handling. ──
  let stopRequested = false;
  const requestStop = (signal: NodeJS.Signals | "stop-file"): void => {
    logger.info({ signal, stopFile: args.stopFile }, "Integrator shutting down");
    stopRequested = true;
    // Wake the loop if it's parked waiting for work.
    sub.wakeup.resolve();
  };
  process.on("SIGTERM", () => requestStop("SIGTERM"));
  process.on("SIGINT", () => requestStop("SIGINT"));
  // The supervisor's per-lane stop.flag: the only graceful stop a Windows lane has.
  const disposeStopWatch = args.stopFile
    ? watchStopFile(args.stopFile, () => requestStop("stop-file"))
    : null;

  const pollIntervalMs = Math.max(1, Number(args.pollIntervalSec ?? "30") || 30) * 1000;

  await runBatchLoop(
    {
      pmClient,
      // ONE ledger for both lanes, beside the lane's worktrees and logs; survives daemon restarts.
      rejectedTips: createFileRejectedTipLedger(path.join(cfg.worktreeRoot, "rejected-tips.json")),
      pool,
      gitOps: makeGitOps,
      logger,
      projectId: cfg.projectId,
      resource: cfg.resource,
      defaultVerifyCommand: cfg.verifyCommand,
      verifyTimeoutSec: cfg.verifyTimeoutSec,
      rejectMergeCommits: cfg.rejectMergeCommits,
      verifySuccessSentinel: cfg.verifySuccessSentinel,
      hostSlots,
      // Campaign 2026-08-04 §P1: seconds → milliseconds, converted exactly once
      // here. `0` disables the cancellation watcher entirely.
      verifyCancelPollMs: cfg.verifyCancelPollSec * 1000,
      // Campaign 2026-08-04 §P2: same seconds → milliseconds boundary. `0`
      // disables the stall watchdog INDEPENDENTLY of the cancellation poll.
      verifyStallMs: cfg.verifyStallSec * 1000,
      // Phase 7.5 Step 5: the verify_steps DAG (empty → synthetic single step).
      verifySteps: cfg.verifySteps,
      // Phase 7.5 Step 6: the verify-cache kill-switch + mode (default off → the
      // byte-identical no-cache path). Threaded into the single-repo runVerifyTask
      // cache ctx AND the group lane's per-repo ctx (via RunBatchLoopDeps).
      cacheEnabled: cfg.cacheEnabled,
      cacheMode: cfg.cacheMode,
      gitRemote: cfg.gitRemote,
      gitMainBranch: cfg.gitMainBranch,
      managedGitlinkPaths: gitlinkPurgePaths,
      groupLane,
      // Phase 7.6.1: gate + budget for the reclaim sweep that recovers
      // `resolving` resolutions stranded by a dead/timed-out resolver session.
      // Off ⇒ no sweep (byte-identical to pre-7.6.1).
      resolverEnabled: cfg.resolver.enabled,
      resolverTimeBudgetSec: cfg.resolver.timeBudgetSec,
      // Phase 7.4 §3.2: the shared in-flight counters the batch + group lane
      // mutate; the heartbeat reads them to mint the in_flight payload + status.
      inFlight,
      // C2: the lane-health state the lock releaser writes + the heartbeat reads.
      laneHealth,
      // Telemetry sink: post each batch marker to the PM relay endpoint. This is
      // a SYNCHRONOUS void handler that swallows its promise — a failed telemetry
      // POST must NEVER reject into / crash the drain loop, so we `.catch` it and
      // never return/await the promise (BatchDeps onBatchEvent is `(e) => void`).
      onBatchEvent: (evt) => {
        pmClient
          .postBatchEvent(cfg.projectId, evt)
          .catch((e) => logger.warn(`batch event post failed: ${String(e)}`));
      },
      // Phase 7.6 §5.1: the conflict-resolution seam. Present ONLY when the
      // resolver is enabled (resolverPool constructed above). The open+enqueue
      // handle opens a PM resolution row then enqueues a job onto the resolver
      // pool; `maybeOpenResolution` wraps the call non-fatally. Absent ⇒ the
      // conflict path is byte-identical to 7.5.
      resolver: resolverPool
        ? ((rp, innerRp) => ({
            enabled: true as const,
            openAndEnqueue: async (args: {
              originRequestId: string;
              conflictingFiles: string[];
              baseSha: string;
              ref: string;
              // Campaign 2026-08-15 §R4: set when the origin was a member of a
              // cross-repo group. The job then runs in THAT repo's resolver
              // worktrees and comes back as a group.
              repoRole?: "inner" | "outer";
              groupId?: string;
              taskId?: string | null;
            }) => {
              // A group job needs a clone of the repo the conflict is in. Only
              // the inner pool exists (see `innerResolverPool`), so refuse
              // rather than run an inner conflict against the wrong repo — a
              // resolver pointed at the wrong tree would "resolve" nothing and
              // burn its budget proving it.
              const pool = args.repoRole === "inner" ? innerRp : args.repoRole ? undefined : rp;
              if (!pool) {
                logger.info(
                  { originRequestId: args.originRequestId, repoRole: args.repoRole },
                  "no resolver pool for this repo role; skipping resolution (the reject stands)",
                );
                return null;
              }
              const resolution = await pmClient.openResolution(
                cfg.projectId,
                cfg.resource,
                args.originRequestId,
                args.conflictingFiles,
              );
              pool.enqueue({
                resolutionId: resolution.id,
                originRequestId: args.originRequestId,
                conflictingFiles: args.conflictingFiles,
                baseSha: args.baseSha,
                ref: args.ref,
                resource: cfg.resource,
                ...(args.repoRole ? { repoRole: args.repoRole } : {}),
                ...(args.groupId ? { groupId: args.groupId } : {}),
                ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
              });
              return resolution.id;
            },
          }))(resolverPool, innerResolverPool)
        : undefined,
      shouldContinue: () => !stopRequested,
      waitForWork: async (pollMs: number) => {
        const wake = sub.wakeup.wait();
        const timer = new Promise<void>((resolve) => {
          const t = setTimeout(resolve, pollMs);
          t.unref?.();
        });
        await Promise.race([wake, timer]);
        // Reset the wakeup so the next wait gets a fresh promise.
        sub.wakeup.resolve();
      },
    },
    { pollIntervalMs },
  );

  sub.stop();
  disposeStopWatch?.();
  clearInterval(heartbeatTimer); // Phase 7.4 §3.6: no leaked heartbeat timer.
  logger.info("Integrator stopped cleanly");
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(
    `integrator-ref fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
