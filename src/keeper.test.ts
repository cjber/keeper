import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as archive from "./archive";
import { expireArchives } from "./archive";
import { cachedScan, categoriesOf, lastKnown } from "./cache";
import { claimRefusal, exit, failure, health, outcomeText, runCli, schema, takesReading } from "./cli";
import { freshen } from "./freshen";
import { readSamples } from "./history";
import {
  actor,
  BusyError,
  type Ledger,
  liveHolds,
  lockWaitMs,
  readAudit,
  readLedger,
  tryLock,
  updateLedger,
  withLock,
  writeLedger,
} from "./ledger";
import {
  ApplyBusyError,
  applyPlan,
  bulkPlan,
  context,
  createPlan,
  emptyOldTrash,
  loadConfig,
  type Outcome,
  pickById,
  readPlan,
} from "./ops";
import {
  type Context,
  defaultConfig,
  dockerFindings,
  findingId,
  headOwner,
  isCheckout,
  type ProcessInfo,
  type PullRequest,
  primaryCheckouts,
  pullRequestPage,
  sampleMs,
  scan,
  tmpPatterns,
  withHolds,
  worktreeDirs,
} from "./scanners";
import { defaultPaths, holders, liveFiles, niceness, run, scratchRoots, timedOut, waitFor } from "./system";
import { scheduleFromResults, units } from "./timer";
import { eligible, type Finding } from "./types";

let home: string;
let ctx: Context;
const old = new Date(Date.now() - 30 * 86_400_000);

async function git(cwd: string, ...args: string[]) {
  const result = await run(
    ["git", "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
    cwd,
  );
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout;
}

/** A pushed repo plus one worktree under ~/.worktrees, all aged past every staleness window. */
async function worktree(name: string): Promise<string> {
  const remote = join(home, `${name}.git`);
  const main = join(home, `${name}-main`);
  mkdirSync(remote);
  await git(remote, "init", "-q", "--bare", "-b", "main");
  await git(home, "clone", "-q", remote, main);
  writeFileSync(join(main, "file"), "x");
  writeFileSync(join(main, ".gitignore"), "target/\n");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "init");
  await git(main, "push", "-q", "origin", "HEAD:main");
  const path = join(home, ".worktrees", name);
  await git(main, "worktree", "add", "-q", "-b", `b-${name}`, path);
  return path;
}

function age(path: string) {
  utimesSync(path, old, old);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "keeper-"));
  mkdirSync(join(home, ".worktrees"));
  ctx = {
    paths: defaultPaths(home, {}),
    config: { ...defaultConfig, agentRoots: ["~/batch"], agentCachePatterns: ["^pr\\d+-venv$"] },
    live: [],
    now: Date.now(),
    staleDays: 7,
    docker: async () => undefined,
  };
  ctx.paths.state = join(home, "state");
  ctx.paths.tmp = join(home, "tmp");
  mkdirSync(ctx.paths.tmp);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("worktree discovery looks through repo parent folders", () => {
  for (const dir of [".worktrees/repo/one", ".worktrees/flat"]) {
    mkdirSync(join(home, dir, ".git/objects"), { recursive: true });
    writeFileSync(join(home, dir, ".git/HEAD"), "ref: refs/heads/main\n");
  }
  expect(worktreeDirs(join(home, ".worktrees")).sort()).toEqual([
    join(home, ".worktrees/flat"),
    join(home, ".worktrees/repo/one"),
  ]);
});

/** What the Claude Code sandbox leaves to guard git paths: no HEAD and no objects, so git calls it not a repository. */
function gitStub(dir: string) {
  mkdirSync(join(dir, ".git/info/.claude-sandbox-noreplace"), { recursive: true });
  mkdirSync(join(dir, ".git/worktrees"));
  writeFileSync(join(dir, ".git/config.worktree"), "");
}

test("a damaged or unreadable .git is still a checkout, so its work is not offered for deletion", () => {
  const headless = join(home, "headless");
  mkdirSync(join(headless, ".git/objects"), { recursive: true });
  const objectless = join(home, "objectless");
  mkdirSync(join(objectless, ".git"), { recursive: true });
  writeFileSync(join(objectless, ".git/HEAD"), "ref: refs/heads/main\n");
  expect([headless, objectless].filter(isCheckout)).toEqual([headless, objectless]);
  if (process.getuid?.() === 0) return;
  const locked = join(home, "locked");
  mkdirSync(join(locked, ".git"), { recursive: true });
  chmodSync(join(locked, ".git"), 0o000);
  try {
    expect(isCheckout(locked)).toBe(true);
  } finally {
    chmodSync(join(locked, ".git"), 0o755);
  }
});

test("an empty .git stub is not a checkout, a gitdir link and a real repository are", async () => {
  const stub = join(home, "stub");
  gitStub(stub);
  const linked = join(home, "linked");
  mkdirSync(linked);
  writeFileSync(join(linked, ".git"), "gitdir: /elsewhere\n");
  const real = join(home, "real");
  mkdirSync(real);
  await git(real, "init", "-q");
  expect([stub, linked, real].filter(isCheckout)).toEqual([linked, real]);
});

test("a folder of repositories with a .git stub is skipped, and its repositories are still found", async () => {
  const folder = join(home, "proj");
  gitStub(folder);
  const repo = join(folder, "repo");
  mkdirSync(repo);
  await git(repo, "init", "-q");
  const listing = { ...ctx, config: { ...ctx.config, repoRoots: [home] } };
  expect(primaryCheckouts(listing)).toEqual([repo]);
  const report = await scan(listing, ["worktree"]);
  expect(report.warnings).toEqual([]);
});

test("a temp dir holding a .git stub is still scanned, but one holding a repository is not", async () => {
  const tmp = ctx.paths.tmp;
  gitStub(tmp);
  const stale = join(tmp, "leak-St4le");
  writeFileSync(stale, "x");
  age(stale);
  const { findings, warnings } = await scan(ctx, ["tmp"]);
  expect(warnings).toEqual([]);
  expect(findings.filter(eligible).flatMap((finding) => finding.paths)).toEqual([stale]);
  rmSync(join(tmp, ".git"), { recursive: true });
  await git(tmp, "init", "-q");
  expect((await scan(ctx, ["tmp"])).warnings.join()).toContain("holds home or a repository");
});

test("a pushed, clean, idle worktree is the only eligible one", async () => {
  const clean = await worktree("clean");
  const dirty = await worktree("dirty");
  const live = await worktree("live");
  const recent = await worktree("recent");
  writeFileSync(join(dirty, "new"), "work");
  for (const path of [clean, dirty, live]) {
    age(path);
  }
  for (const admin of ["clean", "dirty", "live"]) {
    age(join(home, `${admin}-main/.git/worktrees/${admin}/logs/HEAD`));
  }
  const report = await scan({ ...ctx, live: [join(live, "src")] }, ["worktree"]);
  const by = (path: string) => report.findings.find((finding) => finding.paths[0] === path);
  expect(by(clean)?.blockers).toEqual([]);
  expect(by(dirty)?.blockers).toContain("1 uncommitted or untracked file, commit, stash or delete it");
  expect(by(live)?.blockers.join()).toContain("running process");
  expect(by(recent)?.blockers.join()).toContain("touched");
  expect(by(clean)?.bytes).toBeGreaterThan(0);
  expect(by(dirty)?.bytes).toBe(0);
});

test("a scan for a named worktree inspects only that checkout", async () => {
  const wanted = await worktree("wanted");
  const other = await worktree("other");
  age(wanted);
  age(other);
  const asked: string[] = [];
  const named = new Set([findingId("worktree", wanted, "").id]);
  const report = await scan(
    {
      ...ctx,
      named,
      pullRequests: async (path) => {
        asked.push(path);
        return [];
      },
    },
    ["worktree"],
  );
  expect(report.findings.map((finding) => finding.paths[0])).toEqual([wanted]);
  expect(asked).toEqual([wanted]);
});

test("a worktree inside a repo's own .claude/worktrees is judged like any other", async () => {
  const known = await worktree("known");
  const main = join(home, "known-main");
  const path = join(main, ".claude/worktrees/wf_1");
  await git(main, "worktree", "add", "-q", "-b", "worktree-wf_1", path);
  age(path);
  age(join(main, ".git/worktrees/wf_1/logs/HEAD"));
  const report = await scan(ctx, ["worktree"]);
  const by = (target: string) => report.findings.filter((finding) => finding.paths[0] === target);
  // The repo is known through the worktree under ~/.worktrees, and git names the one beside it.
  expect(by(known)).toHaveLength(1);
  expect(by(path)[0]?.blockers).toEqual([]);
  expect(by(path)[0]?.bytes).toBeGreaterThan(0);
  expect(by(path)[0]?.title).toBe("~/known-main/.claude/worktrees/wf_1 (worktree-wf_1)");
});

test("a commit only on this machine blocks the worktree", async () => {
  const path = await worktree("ahead");
  await git(path, "commit", "-qm", "local", "--allow-empty");
  age(path);
  const report = await scan(ctx, ["worktree"]);
  expect(report.findings[0]?.blockers).toContain("1 commit on no remote, push it to keep the work");
});

test("worktrees git records with relative paths are found and judged like any other", async () => {
  const known = await worktree("relative");
  const main = join(home, "relative-main");
  const path = join(main, ".claude/worktrees/wf_1");
  await git(main, "worktree", "add", "-q", "--relative-paths", "-b", "worktree-wf_1", path);
  await git(main, "worktree", "repair", "--relative-paths");
  expect(readFileSync(join(known, ".git"), "utf8")).toStartWith("gitdir: ../");
  expect(readFileSync(join(main, ".git/worktrees/wf_1/gitdir"), "utf8")).toStartWith("../");
  age(path);
  age(join(main, ".git/worktrees/wf_1/logs/HEAD"));
  const report = await scan(ctx, ["worktree"]);
  const by = (target: string) => report.findings.filter((finding) => finding.paths[0] === target);
  expect(by(known)).toHaveLength(1);
  expect(by(path)[0]?.blockers).toEqual([]);
});

test("build output is found in a dirty worktree only when ignored", async () => {
  const path = await worktree("build");
  writeFileSync(join(path, "wip"), "keep me");
  mkdirSync(join(path, "target"));
  writeFileSync(join(path, "target/out"), "bin");
  mkdirSync(join(path, "node_modules"));
  writeFileSync(join(path, "node_modules/x"), "not ignored in this repo");
  for (const file of ["target/out", "target", "node_modules/x", "node_modules"]) age(join(path, file));
  const report = await scan(ctx, ["build"]);
  expect(report.findings.map((finding) => finding.paths[0])).toEqual([join(path, "target")]);
});

test("build: applying only the second of two hardlinked build dirs is not stale, and frees only its own share", async () => {
  const first = await worktree("shared-a");
  const second = await worktree("shared-b");
  for (const path of [first, second]) mkdirSync(join(path, "target"), { recursive: true });
  writeFileSync(join(first, "target/blob"), Buffer.alloc(200_000, 1));
  linkSync(join(first, "target/blob"), join(second, "target/blob"));
  for (const path of [first, second]) {
    age(join(path, "target/blob"));
    age(join(path, "target"));
  }
  const { findings } = await scan(ctx, ["build"]);
  expect(findings).toHaveLength(2);
  // The batch charges the shared inode to the first dir it walks, so the second finding is the one it undercharges.
  const secondFinding = findings.find((finding) => finding.bytes < 200_000) as Finding;
  const kept = findings.find((finding) => finding !== secondFinding) as Finding;
  // The wizard plans a subset of a batch scan, so the plan holds only the second finding.
  const outcome = await applyPlan(await createPlan(ctx.paths, [secondFinding], 7), ctx);
  expect(outcome).toMatchObject({ applied: [secondFinding.id], stale: [] });
  expect(existsSync(secondFinding.paths[0] as string)).toBe(false);
  expect(existsSync(join(kept.paths[0] as string, "blob"))).toBe(true);
  // The shared inode still has a link in the first dir, so deleting the second freed only its own directory.
  expect(outcome.bytes).toBeLessThan(200_000);
  expect(outcome.deleted[0]?.bytes).toBe(outcome.bytes);
});

test("plan: overlapping roots do not count a hardlink with a link outside the plan", async () => {
  const parent = join(home, "x/parent");
  const child = join(parent, "child");
  const other = join(home, "x/other");
  mkdirSync(child, { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(child, "blob"), Buffer.alloc(200_000, 1));
  linkSync(join(child, "blob"), join(home, "outside"));
  const make = (id: string, paths: string[]): Finding => ({
    id,
    state: `state-${id}`,
    category: "build",
    risk: "low",
    action: "delete",
    title: id,
    paths,
    packages: [],
    bytes: 999_999,
    reason: "test",
    blockers: [],
  });
  const a = make("overlap-a", [parent]);
  const b = make("overlap-b", [child, other]);
  // Both survive outermost(): B has a path outside A, so the plan walks parent and child as separate roots.
  const plan = await createPlan(ctx.paths, [a, b], 7);
  expect(plan.bytes).toBeLessThan(200_000);
  expect(existsSync(join(child, "blob"))).toBe(true);
});

test("plan: a walk that cannot read part of a tree keeps the scanned size", async () => {
  const tree = join(home, "unreadable");
  const locked = join(tree, "locked");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, "blob"), Buffer.alloc(200_000, 1));
  chmodSync(locked, 0o000);
  try {
    const finding: Finding = {
      id: "unreadable",
      state: "state-unreadable",
      category: "build",
      risk: "low",
      action: "delete",
      title: "unreadable",
      paths: [tree],
      packages: [],
      bytes: 999_999,
      reason: "test",
      blockers: [],
    };
    // find reads the tree's own entries, reports the locked dir and exits 1: that share is no answer.
    expect((await createPlan(ctx.paths, [finding], 7)).bytes).toBe(999_999);
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("build: applying two hardlinked build dirs in reverse scan order counts the shared file for neither", async () => {
  const first = await worktree("rev-a");
  const second = await worktree("rev-b");
  for (const path of [first, second]) mkdirSync(join(path, "target"), { recursive: true });
  writeFileSync(join(first, "target/blob"), Buffer.alloc(200_000, 1));
  linkSync(join(first, "target/blob"), join(second, "target/blob"));
  for (const path of [first, second]) {
    age(join(path, "target/blob"));
    age(join(path, "target"));
  }
  const { findings } = await scan(ctx, ["build"]);
  expect(findings).toHaveLength(2);
  const reversed = [...findings].reverse();
  const outcome = await applyPlan(await createPlan(ctx.paths, reversed, 7), ctx);
  expect(outcome.applied).toEqual(reversed.map((finding) => finding.id));
  expect(outcome.stale).toEqual([]);
  expect(existsSync(first)).toBe(true);
  // Each deletion is measured on its own before the lock, when the other link still stands, so the shared
  // inode is counted by neither: a conservative undercount, never a claim on space another link kept.
  expect(outcome.bytes).toBeLessThan(200_000);
  expect(outcome.deleted.reduce((sum, entry) => sum + entry.bytes, 0)).toBe(outcome.bytes);
  expect(outcome.deleted.filter((entry) => entry.bytes >= 200_000)).toHaveLength(0);
});

test("apply: a path that disappears after the rescan is stale, not deleted", async () => {
  const first = await worktree("gone-first");
  const second = await worktree("gone-second");
  for (const [name, path] of [
    ["gone-first", first],
    ["gone-second", second],
  ] as const) {
    age(path);
    age(join(home, `${name}-main/.git/worktrees/${name}/logs/HEAD`));
  }
  // The first finding's delete hook removes the second path, after the rescan has judged both.
  const hook = join(home, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\nif [ "$1" = "${first}" ]; then rm -rf "${second}"; fi\n`);
  chmodSync(hook, 0o755);
  const hooked = { ...ctx, config: { ...ctx.config, deleteHook: hook } };
  const { findings } = await scan(hooked, ["worktree"]);
  const byPath = (path: string) => findings.find((finding) => finding.paths[0] === path) as Finding;
  const ordered = [byPath(first), byPath(second)];
  expect(ordered.map((finding) => finding.blockers)).toEqual([[], []]);
  const outcome = await applyPlan(await createPlan(ctx.paths, ordered, 7), hooked);
  expect(outcome.applied).toEqual([ordered[0]?.id as string]);
  expect(outcome.stale).toEqual([ordered[1]?.id as string]);
  expect(outcome.staleReasons[ordered[1]?.id as string]).toBe("gone since the plan");
  expect(outcome.deleted.map((entry) => entry.id)).toEqual([ordered[0]?.id as string]);
  expect(existsSync(first)).toBe(false);
});

test("apply: a path replaced by a dangling symlink after the rescan is not the one judged, so it stays", async () => {
  const first = await worktree("dangle-first");
  const second = await worktree("dangle-second");
  for (const [name, path] of [
    ["dangle-first", first],
    ["dangle-second", second],
  ] as const) {
    age(path);
    age(join(home, `${name}-main/.git/worktrees/${name}/logs/HEAD`));
  }
  // The link is on disk, so the finding is not gone, but it is not what the rescan judged.
  const hook = join(home, "hook.sh");
  writeFileSync(
    hook,
    `#!/bin/sh\nif [ "$1" = "${first}" ]; then rm -rf "${second}"; ln -s "${join(home, "nowhere")}" "${second}"; fi\n`,
  );
  chmodSync(hook, 0o755);
  const hooked = { ...ctx, config: { ...ctx.config, deleteHook: hook } };
  const { findings } = await scan(hooked, ["worktree"]);
  const byPath = (path: string) => findings.find((finding) => finding.paths[0] === path) as Finding;
  const ordered = [byPath(first), byPath(second)];
  const outcome = await applyPlan(await createPlan(ctx.paths, ordered, 7), hooked);
  expect(outcome.applied).toEqual([ordered[0]?.id as string]);
  expect(outcome.staleReasons[ordered[1]?.id as string]).toBe("replaced since the scan");
  expect(lstatSync(second).isSymbolicLink()).toBe(true);
});

test("apply: a hold taken after the plan blocks the deletion", async () => {
  const batch = join(home, "batch");
  mkdirSync(batch);
  writeFileSync(join(batch, "out"), "data");
  age(batch);
  const { findings } = await scan(ctx, ["agent"]);
  const plan = await createPlan(ctx.paths, findings, 7);
  const until = new Date(Date.now() + 86_400_000).toISOString();
  writeLedger(ctx.paths, { holds: [{ path: batch, until, reason: "resuming", actor: "a" }], claims: [] });
  const outcome = await applyPlan(plan, ctx);
  expect(outcome.applied).toEqual([]);
  expect(outcome.stale).toEqual([findings[0]?.id as string]);
  expect(outcome.staleReasons[findings[0]?.id as string]).toContain("held by a");
  expect(existsSync(join(batch, "out"))).toBe(true);
});

test("apply deletes at once, logs what it deleted, and a changed finding is refused as stale", async () => {
  const batch = join(home, "batch");
  mkdirSync(batch);
  writeFileSync(join(batch, "out"), "data");
  age(batch);
  const { findings } = await scan(ctx, ["agent"]);
  const plan = await createPlan(ctx.paths, findings, 7);
  const applied = await applyPlan(plan, ctx);
  expect(applied.applied).toHaveLength(1);
  expect(existsSync(batch)).toBe(false);
  expect(existsSync(ctx.paths.oldTrash)).toBe(false);
  const bytes = findings[0]?.bytes as number;
  expect(bytes).toBeGreaterThan(0);
  expect(applied.deleted).toEqual([{ id: findings[0]?.id as string, paths: [batch], bytes }]);
  const logged = readFileSync(join(ctx.paths.state, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(logged.at(-1)).toMatchObject({ event: "apply", deleted: [{ paths: [batch], bytes }] });

  mkdirSync(batch);
  writeFileSync(join(batch, "new"), "fresh");
  const stale = await applyPlan(plan, ctx);
  expect(stale.stale).toHaveLength(1);
  expect(existsSync(join(batch, "new"))).toBe(true);
});

test("apply refuses a path a process started working in after the scan", async () => {
  const batch = join(home, "batch");
  mkdirSync(batch);
  age(batch);
  const { findings } = await scan(ctx, ["agent"]);
  expect(findings.filter(eligible)).toHaveLength(1);
  const child = Bun.spawn(["sleep", "30"], { cwd: batch, stdout: "ignore", stderr: "ignore" });
  try {
    for (let i = 0; i < 40 && !holders(batch, liveFiles()); i++) await Bun.sleep(25);
    const applied = await applyPlan(await createPlan(ctx.paths, findings, 7), ctx);
    expect(applied.applied).toEqual([]);
    expect(applied.failed[0]?.error).toContain(`a running process works in or holds a file in ${batch}`);
    expect(applied.deleted).toEqual([]);
    expect(existsSync(batch)).toBe(true);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("apply still enforces the plan's window on findings it rescans", async () => {
  const batch = join(home, "batch");
  mkdirSync(batch);
  const { findings } = await scan({ ...ctx, staleDays: 0 }, ["agent"]);
  const plan = await createPlan(ctx.paths, findings, 7);
  expect((await applyPlan(plan, ctx)).stale).toHaveLength(1);
  expect(existsSync(batch)).toBe(true);
});

test("a hold blocks a finding that would otherwise be ready, until it expires", async () => {
  const batch = join(home, "batch");
  mkdirSync(batch);
  age(batch);
  const until = new Date(Date.now() + 86_400_000).toISOString();
  writeLedger(ctx.paths, { holds: [{ path: batch, until, reason: "resuming", actor: "a" }], claims: [] });
  expect((await scan(ctx, ["agent"])).findings[0]?.blockers.join()).toContain("held by a");
  const expired = new Date(Date.now() - 1000).toISOString();
  writeLedger(ctx.paths, { holds: [{ path: batch, until: expired, reason: "old", actor: "a" }], claims: [] });
  expect((await scan(ctx, ["agent"])).findings[0]?.blockers).toEqual([]);
  const made = new Date(Date.now() - 25 * 3_600_000).toISOString();
  writeLedger(ctx.paths, { holds: [{ path: batch, until, reason: "long", actor: "a", at: made }], claims: [] });
  expect((await scan(ctx, ["agent"])).findings[0]?.blockers).toEqual([]);
});

test("writing the ledger drops holds that have ended and keeps the live ones", async () => {
  const hour = 3_600_000;
  const iso = (offset: number) => new Date(Date.now() + offset).toISOString();
  const lapsed = { path: join(home, "a"), until: iso(5 * 86_400_000), reason: "r", actor: "a", at: iso(-25 * hour) };
  const expired = { path: join(home, "b"), until: iso(-hour), reason: "r", actor: "a" };
  const live = { path: join(home, "c"), until: iso(hour), reason: "r", actor: "a", at: iso(-hour) };
  writeLedger(ctx.paths, { holds: [lapsed, expired, live], claims: [] });
  await updateLedger(ctx.paths, (ledger) => ledger);
  expect(readLedger(ctx.paths).holds).toEqual([live]);
});

test("a hold with no record of when it was made lasts until its until, without reading the audit log", async () => {
  const batch = join(home, "batch");
  mkdirSync(batch);
  age(batch);
  const until = new Date(Date.now() + 5 * 86_400_000).toISOString();
  writeLedger(ctx.paths, { holds: [{ path: batch, until, reason: "legacy", actor: "a" }], claims: [] });
  mkdirSync(ctx.paths.state, { recursive: true });
  writeFileSync(join(ctx.paths.state, "audit.jsonl"), "not json\n");
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    expect(liveHolds(ctx.paths, Date.now() + 4 * 86_400_000).map((hold) => hold.until)).toEqual([until]);
    expect((await scan(ctx, ["agent"])).findings[0]?.blockers.join()).toContain("held by a");
  } finally {
    warn.mockRestore();
  }
});

test("a claimed path becomes a finding once stale", async () => {
  const scratch = join(home, "scratch");
  mkdirSync(scratch);
  age(scratch);
  writeLedger(ctx.paths, { holds: [], claims: [{ path: scratch, actor: "a", at: "now" }] });
  expect((await scan(ctx, ["agent"])).findings.map((finding) => finding.paths[0])).toContain(scratch);
});

test("claims identify a persistent agent session before falling back to the command parent", () => {
  const previous = {
    keeper: process.env.KEEPER_ACTOR,
    thread: process.env.CODEX_THREAD_ID,
    codex: process.env.CODEX_SESSION_ID,
  };
  try {
    delete process.env.KEEPER_ACTOR;
    process.env.CODEX_THREAD_ID = "codex-thread";
    process.env.CODEX_SESSION_ID = "codex-session";
    expect(actor()).toBe("codex:codex-thread");
    delete process.env.CODEX_THREAD_ID;
    expect(actor()).toBe("codex:codex-session");
    process.env.KEEPER_ACTOR = "explicit-agent";
    expect(actor()).toBe("explicit-agent");
    delete process.env.KEEPER_ACTOR;
    delete process.env.CODEX_SESSION_ID;
    expect(actor()).toMatch(/^pid:\d+$/);
  } finally {
    if (previous.keeper === undefined) delete process.env.KEEPER_ACTOR;
    else process.env.KEEPER_ACTOR = previous.keeper;
    if (previous.thread === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = previous.thread;
    if (previous.codex === undefined) delete process.env.CODEX_SESSION_ID;
    else process.env.CODEX_SESSION_ID = previous.codex;
  }
});

test("claimed output holding a directory keeper cannot write is blocked rather than offered and half moved", async () => {
  const scratch = join(home, ".cache", "agent-scratch", "faultprobe");
  const locked = join(scratch, "sub");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, "token"), "x");
  age(scratch);
  chmodSync(locked, 0o500);
  writeLedger(ctx.paths, { holds: [], claims: [{ path: scratch, actor: "a", at: "now" }] });
  const { findings } = await scan(ctx, ["agent"]);
  chmodSync(locked, 0o700);
  const finding = findings.find((item) => item.paths[0] === scratch);
  expect(finding?.blockers).toEqual([
    `holds 1 directory keeper cannot write, the first is ${locked}, so it cannot delete it whole`,
  ]);
  expect(finding?.unwritable).toEqual({ first: locked, count: 1 });
  expect(findings.filter(eligible)).toEqual([]);
  // The refusal names how to clear it: one directory by itself, several through the claimed path.
  expect(pickById(findings, [scratch]).skipped[0]?.next).toBe(`chmod u+w ${locked}`);
  expect(
    pickById([{ ...(finding as Finding), blockers: ["in use", "x"] }], [scratch]).skipped[0]?.next,
  ).toBeUndefined();
  expect(
    pickById([{ ...(finding as Finding), unwritable: { first: locked, count: 4 } }], [scratch]).skipped[0]?.next,
  ).toBe(`find ${scratch} -xdev -type d ! -writable -exec chmod u+w {} +`);
});

test("temp names group by the pattern their random part leaves", () => {
  const groups = tmpPatterns([
    "nebula-test-home-dyqgGU",
    "nebula-test-home-wege2i",
    "nebula-test-home-qwerty",
    "uv-0f3e9a2b44.lock",
    "uv-77137c8075.lock",
    "tmpk3j9xabq",
    "tmp_o_zfjwe",
    "com.google.Chrome.yeY6kp",
    "com.google.Chrome.sEpbEr",
    "opencode",
    "fastbrowse-641-evidence",
  ]);
  expect(Object.fromEntries([...groups].map(([pattern, names]) => [pattern, names.length]))).toEqual({
    "nebula-test-home-*": 3,
    "uv-*.lock": 2,
    "tmp*": 2,
    "com.google.Chrome.*": 2,
    "*": 2,
  });
});

test("stale temp entries are one row that apply deletes, leaving fresh, open and held ones", async () => {
  const tmp = ctx.paths.tmp;
  const leaked = ["leak-a1B2c3", "leak-Zz9yy8", "leak-qwerty"].map((name) => join(tmp, name)).sort();
  for (const dir of leaked) {
    mkdirSync(dir);
    writeFileSync(join(dir, "f"), "x");
    age(join(dir, "f"));
    age(dir);
  }
  const fresh = join(tmp, "leak-Fr3sh0");
  mkdirSync(fresh);
  const writing = join(tmp, "leak-Wr1te0");
  mkdirSync(writing);
  writeFileSync(join(writing, "now"), "x");
  age(writing);
  const open = join(tmp, "leak-0pen00");
  mkdirSync(open);
  age(open);
  const held = join(tmp, "leak-He1d00");
  mkdirSync(held);
  age(held);
  const locked = join(tmp, "leak-L0cked");
  mkdirSync(join(locked, "sub"), { recursive: true });
  age(join(locked, "sub"));
  age(locked);
  chmodSync(join(locked, "sub"), 0);
  writeLedger(ctx.paths, {
    holds: [{ path: held, until: "2099-01-01T00:00:00Z", reason: "r", actor: "a" }],
    claims: [],
  });
  const live = { ...ctx, live: [join(open, "socket")] };
  const { findings } = await scan(live, ["tmp"]);
  const ready = findings.filter(eligible);
  expect(ready.map((finding) => [finding.title, finding.paths, finding.inodes])).toEqual([
    [`${tmp}/leak-* (3 entries)`, leaked, 6],
  ]);
  expect(findings.find((finding) => !eligible(finding))?.paths).toEqual([open, fresh, locked, writing].sort());
  expect(findings.flatMap((finding) => finding.paths)).not.toContain(held);

  // Applied a minute later, as a person would, so the id must not depend on the clock.
  const applied = await applyPlan(await createPlan(ctx.paths, ready, 7), { ...live, now: live.now + 60_000 });
  chmodSync(join(locked, "sub"), 0o755);
  expect(applied.applied).toHaveLength(1);
  expect(leaked.filter((dir) => existsSync(dir))).toEqual([]);
  expect(applied.deleted.flatMap((entry) => entry.paths)).toEqual(leaked);
  expect([open, fresh, held, locked, writing].every((dir) => existsSync(dir))).toBe(true);
});

test("a stale temp tree holding a readable directory keeper cannot write is blocked, not offered", async () => {
  const tmp = ctx.paths.tmp;
  const readonly = join(tmp, "leak-Read0nly");
  const locked = join(readonly, "sub");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, "token"), "x");
  age(join(locked, "token"));
  age(locked);
  age(readonly);
  chmodSync(locked, 0o500);
  const { findings } = await scan(ctx, ["tmp"]);
  chmodSync(locked, 0o700);
  expect(findings.find((finding) => finding.paths.includes(readonly))?.blockers.join()).toContain("cannot write");
  expect(findings.filter(eligible).flatMap((finding) => finding.paths)).not.toContain(readonly);
});

test("display and session files are never offered, and a lock whose PID is alive is blocked", async () => {
  const tmp = ctx.paths.tmp;
  const display = [".X1-lock", ".X11-unix", ".ICE-unix", ".font-unix", ".XIM-unix", ".Test-unix"].map((name) =>
    join(tmp, name),
  );
  for (const path of display) {
    if (path.endsWith("-lock")) writeFileSync(path, `${String(process.pid).padStart(10)}\n`);
    else mkdirSync(path);
    age(path);
  }
  const live = join(tmp, "build.lock");
  writeFileSync(live, String(process.pid));
  age(live);
  const dead = join(tmp, "stale.lock");
  writeFileSync(dead, "999999999\n");
  age(dead);
  const { findings } = await scan(ctx, ["tmp"]);
  const paths = findings.flatMap((finding) => finding.paths);
  expect(display.filter((path) => paths.includes(path))).toEqual([]);
  expect(findings.find((finding) => finding.paths.includes(live))?.blockers.join()).toContain("alive");
  expect(findings.filter(eligible).flatMap((finding) => finding.paths)).toEqual([dead]);
});

/** Creates `path` as a directory holding one file, both aged past every window. */
function staleDir(path: string) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "f"), "x");
  age(join(path, "f"));
  age(path);
}

test("Claude Code's temp dir under CLAUDE_CODE_TMPDIR is scanned: loose entries whole, sessions one by one", async () => {
  const claude = join(home, "claude-tmp", `claude-${process.getuid?.() ?? -1}`);
  ctx.paths.claudeTmp = [join(home, "claude-tmp")];
  const magick = join(claude, "magick-AbC123xy");
  const loose = join(claude, "body.md");
  const ended = join(claude, "-home-me-repo", "0041fe6b-a6c5-41a7-93e6-192e1d4b5eae");
  const working = join(claude, "-home-me-repo", "036d2f07-3307-4ab9-9ed6-f424cfea2fce");
  for (const dir of [magick, ended, working]) staleDir(dir);
  writeFileSync(loose, "x");
  age(loose);
  age(join(claude, "-home-me-repo"));
  age(claude);
  const { findings } = await scan({ ...ctx, live: [join(working, "f")] }, ["tmp"]);
  expect(
    findings
      .filter(eligible)
      .flatMap((finding) => finding.paths)
      .sort(),
  ).toEqual([loose, magick, ended].sort());
  expect(findings.find((finding) => finding.paths.includes(working))?.blockers.join()).toContain("in use");
  // A single entry is named by its path, so a plan can take it by path.
  expect(pickById(findings, [ended]).chosen.flatMap((finding) => finding.paths)).toEqual([ended]);
});

test("CLAUDE_CODE_TMPDIR comes from the environment and from Claude Code's user settings", () => {
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ env: { CLAUDE_CODE_TMPDIR: "/srv/ctmp" } }));
  expect(defaultPaths(home, {}).claudeTmp).toEqual(["/srv/ctmp"]);
  expect(defaultPaths(home, { CLAUDE_CODE_TMPDIR: "/var/ctmp" }).claudeTmp).toEqual(["/var/ctmp", "/srv/ctmp"]);
  rmSync(join(home, ".claude/settings.json"));
  expect(defaultPaths(home, {}).claudeTmp).toEqual([]);
});

test("unclaimed agent scratch is offered at medium risk once idle for --stale-days, leaving claimed and fresh scratch", async () => {
  const scratch = join(home, ".cache/agent-scratch");
  const target = join(scratch, "build-target");
  const claimed = join(scratch, "claimed");
  const recent = join(scratch, "recent");
  for (const dir of [target, claimed, recent]) staleDir(dir);
  // Older than the one-day temp window, younger than the seven-day --stale-days one.
  const days3 = new Date(Date.now() - 3 * 86_400_000);
  utimesSync(join(recent, "f"), days3, days3);
  writeLedger(ctx.paths, { holds: [], claims: [{ path: claimed, actor: "a", at: "now" }] });
  const { findings } = await scan(ctx, ["tmp"]);
  const ready = findings.filter(eligible);
  expect(ready.map((finding) => [finding.paths, finding.risk])).toEqual([[[target], "medium"]]);
  expect(findings.flatMap((finding) => finding.paths)).not.toContain(claimed);
  expect(findings.find((finding) => finding.paths.includes(recent))?.blockers.join()).toContain("touched");
  expect(bulkPlan(findings, "low")).toEqual([]);
  expect(pickById(findings, [target]).chosen).toEqual(ready);
  // A claim on the whole scratch root makes its entries offered one by one, instead of one finding never idle, and
  // still never unattended.
  writeLedger(ctx.paths, { holds: [], claims: [{ path: scratch, actor: "a", at: "now" }] });
  const rooted = await scan(ctx, ["tmp", "agent"]);
  expect(rooted.findings.filter(eligible).map((finding) => [finding.category, finding.paths, finding.risk])).toEqual([
    ["tmp", [target, claimed], "medium"],
  ]);
  expect(bulkPlan(rooted.findings, "low")).toEqual([]);
});

test("a clone in agent scratch with work no remote holds is blocked", async () => {
  const scratch = join(home, ".cache/agent-scratch");
  const clone = join(scratch, "clone");
  const pushed = join(scratch, "job");
  mkdirSync(clone, { recursive: true });
  await git(clone, "init", "-q");
  writeFileSync(join(clone, "work"), "x");
  mkdirSync(join(pushed, "repo"), { recursive: true });
  await git(join(pushed, "repo"), "init", "-q");
  await git(
    join(pushed, "repo"),
    "-c",
    "user.email=a@b",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  );
  await git(join(pushed, "repo"), "update-ref", "refs/remotes/origin/main", "HEAD");
  const later = { ...ctx, now: Date.now() + 30 * 86_400_000 };
  const { findings } = await scan(later, ["tmp"]);
  expect(findings.find((finding) => finding.paths.includes(clone))?.blockers.join()).toContain("git checkout");
  expect(findings.filter(eligible).flatMap((finding) => finding.paths)).toEqual([pushed]);
});

test("nested, repeated, symlinked and unsafe temp roots are each judged once and never offered whole", async () => {
  const uid = process.getuid?.() ?? -1;
  const real = join(home, "real-ctmp");
  const link = join(home, "ctmp-link");
  const nested = join(ctx.paths.tmp, "ctmp");
  const scratch = join(home, ".cache/agent-scratch");
  for (const dir of [real, nested, scratch]) mkdirSync(dir, { recursive: true });
  symlinkSync(real, link);
  ctx.paths.claudeTmp = [link, nested, scratch, join(home, ".cache")];
  const working = join(real, `claude-${uid}`, "-home-me-repo", "036d2f07-3307-4ab9-9ed6-f424cfea2fce");
  const inner = join(nested, `claude-${uid}`, "-home-me-repo", "0041fe6b-a6c5-41a7-93e6-192e1d4b5eae");
  const big = join(scratch, "big");
  for (const dir of [working, inner, big]) staleDir(dir);
  writeFileSync(join(big, "blob"), Buffer.alloc(101 * 1024 ** 2));
  age(join(big, "blob"));
  const lock = join(real, ".X9-lock");
  writeFileSync(lock, "999999999\n");
  age(lock);
  const later = { ...ctx, now: Date.now() + 30 * 86_400_000, live: [join(working, "f"), join(inner, "f")] };
  const { findings, warnings } = await scan(later, ["tmp"]);
  expect(warnings.join()).toContain(`${join(home, ".cache")} holds home or a repository`);
  const paths = findings.flatMap((finding) => finding.paths);
  expect(paths.filter((path) => path === big)).toHaveLength(1);
  expect(paths).not.toContain(nested);
  expect(paths).not.toContain(lock);
  for (const dir of [working, inner])
    expect(findings.find((finding) => finding.paths.includes(dir))?.blockers.join()).toContain("in use");
});

test("claims refuse home, its parents and repositories outside a scratch root", async () => {
  const roots = scratchRoots(home, ["~/batch"]);
  const repo = join(home, "repo");
  await git(home, "init", "-q", repo);
  expect(claimRefusal(home, home, roots)?.message).toContain("too broad");
  expect(claimRefusal("/", home, roots)?.message).toContain("too broad");
  const refused = claimRefusal(repo, home, roots);
  expect(refused?.message).toContain("is a git repository outside a scratch root");
  expect(refused?.next).toContain("~/.cache/agent-scratch/NAME");
  mkdirSync(join(home, "scratch"));
  expect(claimRefusal(join(home, "scratch"), home, roots)).toBeUndefined();
  expect(claimRefusal(join(home, ".cache/agent-scratch"), home, roots)).toBeUndefined();
});

test("a path that does not exist yet is claimable under a scratch root only, and is reaped once it appears", async () => {
  const roots = scratchRoots(home, []);
  const later = join(home, ".cache/agent-scratch/later");
  expect(claimRefusal(later, home, roots)).toBeUndefined();
  expect(claimRefusal(join(home, "nowhere"), home, roots)?.message).toContain("does not exist and is outside");
  writeLedger(ctx.paths, { holds: [], claims: [{ path: later, actor: "a", at: "now" }] });
  expect((await scan(ctx, ["agent"])).findings).toEqual([]);
  mkdirSync(later, { recursive: true });
  writeFileSync(join(later, "file"), "work");
  age(later);
  const { findings } = await scan(ctx, ["agent"]);
  expect(findings.find((finding) => finding.paths.includes(later))).toMatchObject({
    category: "agent",
    action: "delete",
  });
});

test("a symlinked ancestor that leaves the scratch root is refused at claim, blocked at scan and skipped at delete", async () => {
  const roots = scratchRoots(home, []);
  const scratch = join(home, ".cache/agent-scratch");
  const outside = join(home, "precious");
  mkdirSync(join(outside, "sub"), { recursive: true });
  writeFileSync(join(outside, "sub/keep"), "mine");
  mkdirSync(scratch, { recursive: true });
  symlinkSync(outside, join(scratch, "link"));
  const through = join(scratch, "link/sub");
  expect(claimRefusal(through, home, roots)?.message).toContain("resolves outside");
  expect(claimRefusal(join(scratch, "link/not-yet"), home, roots)?.message).toContain("resolves outside");
  // The link itself is scratch that resolves nowhere else, so it stays claimable.
  expect(claimRefusal(join(scratch, "link"), home, roots)).toBeUndefined();
  // A ledger written before this check, or a link planted after the claim, still cannot reach the target.
  age(outside);
  age(join(outside, "sub"));
  writeLedger(ctx.paths, { holds: [], claims: [{ path: through, actor: "a", at: "now" }] });
  const { findings } = await scan(ctx, ["agent"]);
  const found = findings.find((finding) => finding.paths.includes(through));
  expect(found?.blockers.join()).toContain("resolves outside");
  const plan = await createPlan(ctx.paths, [{ ...(found as Finding), blockers: [] }], 7);
  const applied = await applyPlan(plan, ctx);
  expect(applied.applied).toHaveLength(0);
  expect(existsSync(join(outside, "sub/keep"))).toBe(true);
});

test("a dangling symlink under scratch is reaped as the link, never its target", async () => {
  const scratch = join(home, ".cache/agent-scratch");
  mkdirSync(scratch, { recursive: true });
  const target = join(home, "missing-target");
  const dangling = join(scratch, "dangling");
  symlinkSync(target, dangling);
  lutimesSync(dangling, old, old);
  expect(claimRefusal(dangling, home, scratchRoots(home, []))).toBeUndefined();
  writeLedger(ctx.paths, { holds: [], claims: [{ path: dangling, actor: "a", at: "now" }] });
  const { findings } = await scan(ctx, ["agent"]);
  const found = findings.find((finding) => finding.paths.includes(dangling));
  expect(found).toMatchObject({ category: "agent", action: "delete", blockers: [] });
  // A live symlink to a directory is reaped as itself too, leaving what it pointed at.
  const kept = join(home, "kept");
  mkdirSync(kept);
  writeFileSync(join(kept, "file"), "mine");
  const live = join(scratch, "live");
  symlinkSync(kept, live);
  lutimesSync(live, old, old);
  writeLedger(ctx.paths, {
    holds: [],
    claims: [dangling, live].map((path) => ({ path, actor: "a", at: "now" })),
  });
  const both = (await scan(ctx, ["agent"])).findings.filter((finding) =>
    [dangling, live].includes(finding.paths[0] as string),
  );
  expect(both).toHaveLength(2);
  const applied = await applyPlan(await createPlan(ctx.paths, both, 7), ctx);
  expect(applied.applied).toHaveLength(2);
  expect(() => lstatSync(dangling)).toThrow();
  expect(() => lstatSync(live)).toThrow();
  expect(readFileSync(join(kept, "file"), "utf8")).toBe("mine");
});

test("a git clone under a scratch root is claimable, and deleted as claimed scratch", async () => {
  const roots = scratchRoots(home, ["~/batch"]);
  expect(roots).toEqual([join(home, ".cache/agent-scratch"), join(home, "batch")]);
  const clone = join(home, ".cache/agent-scratch/clone");
  const batchClone = join(home, "batch/clone");
  for (const path of [clone, batchClone]) {
    await git(home, "init", "-q", path);
    expect(claimRefusal(path, home, roots)).toBeUndefined();
  }
  writeFileSync(join(clone, "file"), "work");
  age(clone);
  const claimed = { ...ctx, config: { ...ctx.config, agentRoots: [] } };
  writeLedger(ctx.paths, { holds: [], claims: [{ path: clone, actor: "a", at: "now" }] });
  const { findings } = await scan(claimed, ["agent"]);
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({ category: "agent", risk: "low", action: "delete", paths: [clone] });
  const applied = await applyPlan(await createPlan(ctx.paths, findings, 7), claimed);
  expect(applied.applied).toHaveLength(1);
  expect(existsSync(clone)).toBe(false);
  expect(existsSync(batchClone)).toBe(true);
});

test("an unwritable state directory reports the permission error, not a missing lock", async () => {
  if (process.getuid?.() === 0) return;
  mkdirSync(ctx.paths.state, { recursive: true });
  chmodSync(ctx.paths.state, 0o500);
  try {
    await expect(withLock(ctx.paths, async () => 1)).rejects.toMatchObject({ code: "EACCES" });
  } finally {
    chmodSync(ctx.paths.state, 0o755);
  }
});

/** Takes the lock file `name` as another keeper run would, through its own open file, until the release is called. */
function holdLock(name = "lock"): () => void {
  mkdirSync(ctx.paths.state, { recursive: true });
  const fd = openSync(join(ctx.paths.state, name), "a+");
  expect(tryLock(fd)).toBe(true);
  return () => closeSync(fd);
}

/** Whether a run waits in line for the lock, which it does holding `lock.next`. */
function queued(): boolean {
  const fd = openSync(join(ctx.paths.state, "lock.next"), "a+");
  try {
    return !tryLock(fd);
  } finally {
    closeSync(fd);
  }
}

/** Holds the lock as another run, starts `work`, and returns once it waits in line for the lock. */
async function waitingOnLock<T>(work: () => Promise<T>): Promise<{ done: Promise<T>; release: () => void }> {
  const release = holdLock();
  const done = work();
  done.catch(() => undefined);
  for (let i = 0; i < 200 && !queued(); i++) await Bun.sleep(25);
  return { done, release };
}

test("a held lock makes a second mutation fail as busy, and its holder's exit frees it", async () => {
  const release = holdLock();
  await expect(withLock(ctx.paths, async () => 1, 0)).rejects.toBeInstanceOf(BusyError);
  expect(queued()).toBe(false);
  release();
  expect(await withLock(ctx.paths, async () => 1, 0)).toBe(1);
  // A holder killed outright leaves its lock to the kernel to drop.
  // The shell takes the lock on an inherited descriptor and becomes `sleep`, so one process holds it.
  const killed = Bun.spawn(["sh", "-c", 'exec 9>>"$0" && flock 9 && exec sleep 60', join(ctx.paths.state, "lock")]);
  try {
    for (let i = 0; i < 200 && !(await withLock(ctx.paths, async () => false, 0).catch(() => true)); i++)
      await Bun.sleep(25);
  } finally {
    killed.kill("SIGKILL");
    await killed.exited;
  }
  expect(await withLock(ctx.paths, async () => 1, 0)).toBe(1);
});

test("lock files naming a live process that holds no lock block nothing, so a reused pid cannot wedge every run", async () => {
  mkdirSync(ctx.paths.state, { recursive: true });
  // The parent is a live process that is not a keeper run, as a dead waiter's pid reused by another program would be.
  writeFileSync(join(ctx.paths.state, "lock"), String(process.ppid));
  writeFileSync(join(ctx.paths.state, "lock.next"), String(process.ppid));
  expect(await withLock(ctx.paths, async () => 1, 0)).toBe(1);
});

test("a hold waits for the lock, so it cannot land in the middle of an apply", async () => {
  const release = holdLock();
  const hold = { path: home, until: "2099-01-01T00:00:00Z", reason: "r", actor: "a" };
  const add = (ledger: Ledger) => ({ ...ledger, holds: [hold] });
  const waiting = updateLedger(ctx.paths, add);
  expect(readLedger(ctx.paths).holds).toEqual([]);
  release();
  await waiting;
  expect(readLedger(ctx.paths).holds).toEqual([hold]);
});

test("keeper hold on a path an apply deleted while the hold waited for the lock fails and holds nothing", async () => {
  const target = join(home, "work");
  mkdirSync(target);
  // The CLI reads its state directory from the environment.
  ctx.paths.state = join(home, "keeper");
  const before = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = home;
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { done, release } = await waitingOnLock(() => runCli(["hold", target, "--reason", "r", "--json"]));
    rmSync(target, { recursive: true });
    release();
    expect(await done).toBe(exit.usage);
    expect(String(errors.mock.calls[0]?.[0])).toContain("does not exist");
  } finally {
    errors.mockRestore();
    if (before === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = before;
  }
  expect(readLedger(ctx.paths).holds).toEqual([]);
});

test("a queued waiter goes before a run that finds the lock free", async () => {
  const release = holdLock("lock.next");
  await expect(withLock(ctx.paths, async () => 1, 0)).rejects.toBeInstanceOf(BusyError);
  release();
  expect(await withLock(ctx.paths, async () => 1, 0)).toBe(1);
});

test("apply scans without the lock, so another apply runs during its scan, and mutates only under the lock", async () => {
  const path = await worktree("sweep");
  age(path);
  age(join(home, "sweep-main/.git/worktrees/sweep/logs/HEAD"));
  const batch = join(home, "batch");
  mkdirSync(batch);
  writeFileSync(join(batch, "out"), "data");
  age(batch);
  // The delete hook runs inside the mutation, and records who holds the lock then.
  const lockSeen = join(home, "lock-seen");
  const hook = join(home, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\ncat "${join(ctx.paths.state, "lock")}" > "${lockSeen}"\n`);
  chmodSync(hook, 0o755);
  const hooked = { ...ctx, config: { ...ctx.config, deleteHook: hook }, pullRequests: async () => [] };
  const [sweep] = (await scan(hooked, ["worktree"])).findings;
  const [agent] = (await scan(ctx, ["agent"])).findings;
  expect(sweep?.blockers).toEqual([]);
  const targeted = await createPlan(ctx.paths, [agent as Finding], 7);
  // Every pull request lookup happens during the sweep's rescan: the lock must be free, and a targeted apply succeeds.
  let during: Awaited<ReturnType<typeof applyPlan>> | undefined;
  const probing = {
    ...hooked,
    pullRequests: async () => {
      await withLock(ctx.paths, async () => undefined, 0);
      during ??= await applyPlan(targeted, ctx);
      return [];
    },
  };
  const outcome = await applyPlan(await createPlan(ctx.paths, [sweep as Finding], 7), probing);
  expect(during?.applied).toEqual([agent?.id as string]);
  expect(existsSync(batch)).toBe(false);
  expect(outcome.applied).toEqual([sweep?.id as string]);
  expect(existsSync(path)).toBe(false);
  expect(readFileSync(lockSeen, "utf8")).toBe(String(process.pid));
  expect(await withLock(ctx.paths, async () => 1, 0)).toBe(1);
});

test("apply waits for a mutation another run holds the lock for, then skips what that run deleted", async () => {
  const batch = join(home, "batch");
  staleDir(batch);
  const { findings } = await scan(ctx, ["agent"]);
  const plan = await createPlan(ctx.paths, findings, 7);
  const { done, release } = await waitingOnLock(() => applyPlan(plan, ctx));
  // The other run deletes the same path while apply waits on its lock, then releases it.
  expect(existsSync(batch)).toBe(true);
  rmSync(batch, { recursive: true });
  release();
  const outcome = await done;
  expect(outcome.applied).toEqual([]);
  expect(outcome.staleReasons[findings[0]?.id as string]).toBe("gone since the plan");
});

test("a path deleted and made again while apply waited for the lock is not the one judged, so it stays", async () => {
  const batch = join(home, "batch");
  staleDir(batch);
  const { findings } = await scan(ctx, ["agent"]);
  const plan = await createPlan(ctx.paths, findings, 7);
  const { done, release } = await waitingOnLock(() => applyPlan(plan, ctx));
  rmSync(batch, { recursive: true });
  staleDir(batch);
  release();
  const outcome = await done;
  expect(outcome.applied).toEqual([]);
  expect(outcome.staleReasons[findings[0]?.id as string]).toBe("replaced since the scan");
  expect(existsSync(batch)).toBe(true);
});

test("a hold made through a symlinked TMPDIR after apply's rescan stops the tmp deletion under the lock", async () => {
  const real = join(home, "real-tmp");
  mkdirSync(real);
  rmSync(ctx.paths.tmp, { recursive: true, force: true });
  symlinkSync(real, ctx.paths.tmp);
  const entry = join(real, "build-q8Zr2k");
  staleDir(entry);
  const finding = (await scan(ctx, ["tmp"])).findings.find((f) => f.paths.includes(entry));
  expect(finding && eligible(finding)).toBe(true);
  const plan = await createPlan(ctx.paths, [finding as Finding], 7);
  const { done, release } = await waitingOnLock(() => applyPlan(plan, ctx));
  const hold = { path: join(ctx.paths.tmp, "build-q8Zr2k"), until: "2099-01-01T00:00:00Z", reason: "r", actor: "a" };
  writeLedger(ctx.paths, { holds: [{ ...hold, at: new Date().toISOString() }], claims: [] });
  release();
  const outcome = await done;
  expect(outcome.applied).toEqual([]);
  expect(outcome.staleReasons[finding?.id as string]).toContain("held by a");
  expect(existsSync(entry)).toBe(true);
});

test("a ~/.cache agent entry another run deleted while apply waited is gone, not a released claim", async () => {
  const venv = join(home, ".cache/pr1-venv");
  staleDir(venv);
  const { findings } = await scan(ctx, ["agent"]);
  const finding = findings.find((f) => f.paths.includes(venv));
  expect(finding && eligible(finding)).toBe(true);
  const plan = await createPlan(ctx.paths, [finding as Finding], 7);
  const { done, release } = await waitingOnLock(() => applyPlan(plan, ctx));
  rmSync(venv, { recursive: true });
  release();
  const outcome = await done;
  expect(outcome.applied).toEqual([]);
  expect(outcome.staleReasons[finding?.id as string]).toBe("gone since the plan");
});

test("a claim made or released after apply's rescan is seen under the lock before the deletion", async () => {
  const temp = join(ctx.paths.tmp, "build-q8Zr2k");
  staleDir(temp);
  const scratch = join(home, ".cache/agent-scratch/job");
  staleDir(scratch);
  const claim = (path: string) => ({ path, actor: "a", at: new Date().toISOString() });
  writeLedger(ctx.paths, { holds: [], claims: [claim(scratch)] });
  const findings = (await scan(ctx, ["tmp", "agent"])).findings.filter(
    (finding) => finding.paths.includes(temp) || finding.paths.includes(scratch),
  );
  expect(findings.filter(eligible).length).toBe(2);
  const plan = await createPlan(ctx.paths, findings, 7);
  const { done, release } = await waitingOnLock(() => applyPlan(plan, ctx));
  writeLedger(ctx.paths, { holds: [], claims: [claim(temp)] });
  release();
  const outcome = await done;
  expect(outcome.applied).toEqual([]);
  expect(Object.values(outcome.staleReasons).sort()).toEqual([
    expect.stringContaining("claimed since the scan"),
    expect.stringContaining("its claim was released"),
  ]);
  expect(existsSync(temp) && existsSync(scratch)).toBe(true);
});

test("apply stops at the first lock wait that runs out, logs it and fails busy", async () => {
  const batch = join(home, "batch");
  staleDir(batch);
  const venv = join(home, ".cache/pr1-venv");
  staleDir(venv);
  const { findings } = await scan(ctx, ["agent"]);
  expect(findings.filter(eligible).length).toBe(2);
  const plan = await createPlan(ctx.paths, findings, 7);
  const { done } = await waitingOnLock(() => applyPlan(plan, ctx));
  setSystemTime(new Date(Date.now() + lockWaitMs));
  let stopped: unknown;
  try {
    stopped = await done.catch((error) => error);
  } finally {
    setSystemTime();
  }
  expect(stopped).toBeInstanceOf(ApplyBusyError);
  expect((stopped as ApplyBusyError).outcome).toMatchObject({ applied: [], deleted: [] });
  expect(existsSync(batch) && existsSync(venv)).toBe(true);
  expect(readAudit(ctx.paths, 1)).toEqual([
    expect.objectContaining({ event: "apply", applied: [], busy: expect.any(String) }),
  ]);
});

/** A plan for one agent output directory that is gone by the time it applies, so apply takes no lock for it. */
async function stalePlan() {
  const batch = join(home, "batch");
  staleDir(batch);
  const { findings } = await scan(ctx, ["agent"]);
  const plan = await createPlan(ctx.paths, findings, 7);
  rmSync(batch, { recursive: true });
  return plan;
}

test("apply on a machine with no old trash never waits for the lock for it", async () => {
  const plan = await stalePlan();
  const release = holdLock();
  try {
    expect((await applyPlan(plan, ctx)).stale).toEqual(plan.findingIds);
  } finally {
    release();
  }
});

test("apply that waits out the lock only to empty the old trash finishes, leaving the trash and saying so", async () => {
  const plan = await stalePlan();
  oldTransaction("t1");
  const { done, release } = await waitingOnLock(() => applyPlan(plan, ctx));
  setSystemTime(new Date(Date.now() + lockWaitMs));
  let finished: Outcome;
  try {
    finished = await done;
  } finally {
    setSystemTime();
    release();
  }
  expect(finished.stale).toEqual(plan.findingIds);
  expect(finished.oldTrash).toBeUndefined();
  expect(finished.oldTrashLeft).toStartWith("lock busy: another keeper run holds the lock");
  expect(outcomeText(finished)).toContain("\nold trash left for the next run, lock busy");
  expect(existsSync(ctx.paths.oldTrash)).toBe(true);
  expect(readAudit(ctx.paths, 1)).toEqual([
    expect.objectContaining({ event: "apply", oldTrashLeft: expect.any(String) }),
  ]);
  expect(readAudit(ctx.paths, 1)[0]).not.toHaveProperty("busy");
});

test("auto with nothing to apply leaves the old trash on a busy lock instead of failing", async () => {
  oldTransaction("t1");
  const { done, release } = await waitingOnLock(() => emptyOldTrash(ctx.paths));
  setSystemTime(new Date(Date.now() + lockWaitMs));
  let left: Awaited<ReturnType<typeof emptyOldTrash>>;
  try {
    left = await done;
  } finally {
    setSystemTime();
    release();
  }
  expect(left.oldTrash).toBeUndefined();
  expect(left.oldTrashLeft).toStartWith("lock busy: another keeper run holds the lock");
  expect(existsSync(ctx.paths.oldTrash)).toBe(true);
});

test("an apply stopped busy reports what it deleted before the stop, in text and JSON", () => {
  const outcome = {
    applied: ["agent:/h/a"],
    stale: [],
    staleReasons: {},
    failed: [],
    bytes: 2048,
    deleted: [{ id: "agent:/h/a", paths: ["/h/a"], bytes: 2048 }],
    reniced: 0,
    stopped: 0,
  };
  const error = new ApplyBusyError(
    "another keeper run holds the lock (pid 1), so apply stopped after 1 of 2 items",
    outcome,
  );
  const json = failure(error, true);
  expect(json.code).toBe(exit.busy);
  expect(JSON.parse(json.report).error).toMatchObject({ code: "busy", outcome });
  const text = failure(error, false);
  expect(text.report).toContain("applied 1, stale 0, failed 0, 2K removed");
  expect(text.report).toContain("\napplied agent:/h/a\ndeleted /h/a\n");
  expect(failure(new BusyError("held"), true).report).not.toContain("outcome");
});

/** A trash directory as an older keeper left it: one directory per transaction, each holding its manifest. */
function oldTransaction(id: string, entries: object[] = []): string {
  const dir = join(ctx.paths.oldTrash, id);
  mkdirSync(join(dir, "0"), { recursive: true });
  writeFileSync(join(dir, "transaction.json"), JSON.stringify({ id, entries }));
  return dir;
}

test("the next apply deletes an older keeper's trash, after measuring it, read-only directories and all", async () => {
  const locked = oldTransaction("1a2b3c4d");
  mkdirSync(join(locked, "0/tree/sealed"), { recursive: true });
  writeFileSync(join(locked, "0/tree/sealed/file"), "x".repeat(10_000));
  chmodSync(join(locked, "0/tree/sealed"), 0o500);
  // A directory whose manifest went missing is still trash.
  mkdirSync(join(ctx.paths.oldTrash, "9f8e7d6c/0/tree"), { recursive: true });
  const applied = await applyPlan(await createPlan(ctx.paths, [], 7), ctx);
  expect(applied.oldTrash).toMatchObject({ transactions: 2, errors: {} });
  expect(applied.oldTrash?.bytes).toBeGreaterThanOrEqual(10_000);
  expect(existsSync(ctx.paths.oldTrash)).toBe(false);
  // Once it is gone there is nothing left to report.
  expect((await applyPlan(await createPlan(ctx.paths, [], 7), ctx)).oldTrash).toBeUndefined();
});

test("old trash with a filesystem mounted inside it is kept, and the rest is deleted", async () => {
  const mounted = oldTransaction("1a2b3c4d");
  mkdirSync(join(mounted, "0/data dir"), { recursive: true });
  writeFileSync(join(mounted, "0/data dir/file"), "data");
  const other = oldTransaction("9f8e7d6c");
  ctx.paths.mountinfo = join(home, "mountinfo");
  const escaped = realpathSync(join(mounted, "0/data dir")).replaceAll(" ", "\\040");
  writeFileSync(
    ctx.paths.mountinfo,
    `22 1 0:21 / / rw - btrfs /dev/root rw\n90 22 0:50 / ${escaped} rw - ext4 /dev/sdb1 rw\n`,
  );
  const { oldTrash } = await emptyOldTrash(ctx.paths);
  expect(Object.keys(oldTrash?.errors ?? {})).toEqual(["1a2b3c4d"]);
  expect(existsSync(join(mounted, "0/data dir/file"))).toBe(true);
  expect(existsSync(other)).toBe(false);
  writeFileSync(ctx.paths.mountinfo, "22 1 0:21 / / rw - btrfs /dev/root rw\n");
  expect((await emptyOldTrash(ctx.paths)).oldTrash).toMatchObject({ transactions: 1, errors: {} });
  expect(existsSync(ctx.paths.oldTrash)).toBe(false);
});

test("deleting an old trashed worktree drops its branch only if it has not moved", async () => {
  const gone = await worktree("gone");
  const moved = await worktree("moved");
  const entry = async (path: string, name: string) => ({
    original: path,
    trashed: join(ctx.paths.oldTrash, name, "0", name),
    bytes: 1,
    gitDir: join(home, `${name}-main/.git`),
    branch: `b-${name}`,
    head: await git(path, "rev-parse", "HEAD"),
  });
  const entries = [await entry(gone, "gone"), await entry(moved, "moved")];
  for (const [index, item] of entries.entries()) {
    oldTransaction(["gone", "moved"][index] as string, [item]);
    renameSync(item.original, item.trashed);
  }
  const movedMain = join(home, "moved-main");
  await git(movedMain, "commit", "-qm", "later", "--allow-empty");
  await git(movedMain, "update-ref", "refs/heads/b-moved", "HEAD");
  expect((await emptyOldTrash(ctx.paths)).oldTrash).toMatchObject({ transactions: 2, errors: {} });
  expect(await git(join(home, "gone-main"), "branch", "--list", "b-gone")).toBe("");
  expect(await git(movedMain, "branch", "--list", "b-moved")).toContain("b-moved");
  expect(existsSync(join(home, "gone-main/.git/worktrees/gone"))).toBe(false);
});

test("deleting a clone that sits under a worktree root leaves nothing to prune", async () => {
  await worktree("origin");
  const clone = join(home, ".worktrees", "clone");
  await git(home, "clone", "-q", join(home, "origin.git"), clone);
  age(clone);
  age(join(clone, ".git/logs/HEAD"));
  const { findings } = await scan(ctx, ["worktree"]);
  const found = findings.filter((finding) => finding.paths[0] === clone);
  expect(found).toMatchObject([{ blockers: [], gitDir: join(clone, ".git") }]);
  expect(await applyPlan(await createPlan(ctx.paths, found, 7), ctx)).toMatchObject({
    applied: [found[0]?.id],
    failed: [],
  });
  expect(existsSync(clone)).toBe(false);
});

test("run stops a command that outlives its wait and reports it as timed out", async () => {
  const started = Date.now();
  // The shell stands for a wrapper that waits on its own child, which must not outlive the kill.
  const marker = join(home, "still-running");
  const result = await run(["sh", "-c", `(sleep 1; touch ${marker}) & wait`], undefined, 100);
  expect(result.code).toBe(timedOut);
  expect(result.stderr).toContain("did not finish");
  expect(Date.now() - started).toBeLessThan(1000);
  await Bun.sleep(1200);
  expect(existsSync(marker)).toBe(false);
});

test("a gh that never returns is asked once, then leaves its repo's worktrees blocked with a warning", async () => {
  const path = await worktree("hung");
  age(path);
  age(join(home, "hung-main/.git/worktrees/hung/logs/HEAD"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho call >> ${home}/gh-calls\nexec sleep 30\n`);
  chmodSync(join(bin, "gh"), 0o755);
  // Bun resolves a command against the PATH it started with, so the scan runs in a process started with the fake first.
  const script = `import { scan } from ${JSON.stringify(join(import.meta.dir, "scanners.ts"))};
    const report = await scan(JSON.parse(process.env.KEEPER_TEST_CONTEXT), ["worktree"]);
    console.log(JSON.stringify(report));`;
  const started = Date.now();
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      KEEPER_TEST_CONTEXT: JSON.stringify({ ...ctx, pullRequestTimeout: 200, retryPause: 1 }),
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const report = JSON.parse(await new Response(child.stdout).text()) as Awaited<ReturnType<typeof scan>>;
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(readFileSync(join(home, "gh-calls"), "utf8").trim().split("\n")).toHaveLength(1);
  expect(report.warnings).toHaveLength(1);
  expect(report.warnings[0]).toContain("did not finish");
  expect(report.findings[0]?.blockers.join()).toContain("could not be listed");
});

test("a slow worktree plan reports progress on stderr and keeps its JSON result on stdout", async () => {
  await worktree("slow-plan");
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nsleep 3\nprintf 'HTTP/2.0 200 OK\\r\\n\\r\\n[]'\n", { mode: 0o755 });
  const script = `import { runCli } from ${JSON.stringify(join(import.meta.dir, "cli.ts"))};
    process.exit(await runCli(["plan", "--category", "worktree", "--json"]));`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: ctx.paths.state,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code).toBe(exit.ok);
  expect(JSON.parse(stdout)).toMatchObject({ id: expect.any(String) });
  expect(stderr).toContain("keeper: checked 0/1 worktree checkouts");
}, 10_000);

test("a scan for named ids reports only them, and is never reused as a complete scan", async () => {
  const config = { ...ctx.config, agentRoots: ["~/batch", "~/other"] };
  for (const name of ["batch", "other"]) {
    mkdirSync(join(home, name));
    writeFileSync(join(home, name, "file"), "x".repeat(4096));
    age(join(home, name));
  }
  const all = await scan({ ...ctx, config }, ["agent"]);
  const wanted = all.findings.find((finding) => finding.paths[0] === join(home, "batch")) as Finding;
  expect(all.findings.every((finding) => finding.bytes > 0)).toBe(true);
  const named = { ...ctx, config, named: new Set([wanted.id]) };
  const report = await cachedScan(named, { reuse: false, only: ["agent"] });
  const bytes = Object.fromEntries(report.findings.map((finding) => [finding.title, finding.bytes]));
  expect(bytes).toEqual({ "~/batch": wanted.bytes });
  // The unmeasured row must not be served later as if the whole category had been sized.
  expect((await cachedScan({ ...ctx, config }, { only: ["agent"] })).cached).toEqual([]);
  // The plan's state still matches, so applying it takes the named finding.
  const outcome = await applyPlan(await createPlan(ctx.paths, [wanted], 7), { ...ctx, config });
  expect(outcome).toMatchObject({ applied: [wanted.id], stale: [], bytes: wanted.bytes });
});

test("waitFor returns on time from a command that ignores SIGTERM, as a stuck sync does", async () => {
  const started = Date.now();
  expect(await waitFor(["sh", "-c", "trap '' TERM; sleep 3"], 200)).toBe(false);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(await waitFor(["true"], 1000)).toBe(true);
});

test("holders matches the path and children but not a sibling prefix", () => {
  expect(holders("/a/b", ["/a/b/c"])).toBe(true);
  expect(holders("/a/b", ["/a/b"])).toBe(true);
  expect(holders("/a/b", ["/a/bc"])).toBe(false);
});

test("the unit quotes systemd specials and logs to a file", () => {
  const unit = units(["/bin/keeper"], ctx.paths, "/a%b")["keeper.service"] as string;
  expect(unit).toContain('"PATH=/a%%b"');
  expect(unit).toContain(`append:${ctx.paths.state}/keeper.log`);
  expect(unit).toContain('"/bin/keeper" "auto"');
});

test("free space readings get their own hourly unit, apart from the nightly run", () => {
  const all = units(["/bin/keeper"], ctx.paths, "/usr/bin");
  expect(all["keeper-sample.timer"]).toContain("OnCalendar=hourly");
  expect(all["keeper-sample.service"]).toContain('"/bin/keeper" "sample"');
});

test("both scheduled units run at idle disk priority from the moment they start", () => {
  const all = units(["/bin/keeper"], ctx.paths, "/usr/bin");
  expect(all["keeper.service"]).toContain("\nIOSchedulingClass=idle\n");
  expect(all["keeper-sample.service"]).toContain("\nIOSchedulingClass=idle\n");
});

test("a scan of load or memory alone takes no free space reading, and any disk category or other command does", async () => {
  expect(takesReading("scan", ["memory"])).toBe(false);
  expect(takesReading("scan", ["load", "memory"])).toBe(false);
  expect(takesReading("scan", ["load", "agent"])).toBe(true);
  expect(takesReading("scan", undefined)).toBe(true);
  expect(takesReading("status", undefined)).toBe(true);
  expect(takesReading("hold", undefined)).toBe(false);
  // The CLI reads its state directory from the environment.
  const before = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = home;
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await runCli(["scan", "--category", "memory", "--json"])).toBe(exit.ok);
    expect(readSamples({ ...ctx.paths, state: join(home, "keeper") })).toEqual([]);
  } finally {
    log.mockRestore();
    if (before === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = before;
  }
});

test("nightly systemd cleanup has a two-CPU quota", () => {
  const all = units(["/bin/keeper"], ctx.paths, "/usr/bin");
  expect(all["keeper.service"]).toContain("\nCPUQuota=200%\n");
  expect(all["keeper-sample.service"]).not.toContain("CPUQuota=");
});

test("the wizard refuses to open without a terminal", async () => {
  const child = Bun.spawn(["bun", join(import.meta.dir, "index.tsx")], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(2);
  expect(JSON.parse(await new Response(child.stderr).text()).error.code).toBe("usage");
});

test("runCli rejects unknown options", async () => {
  expect(await runCli(["scan", "--nope"])).toBe(2);
});

const uid = process.getuid?.() ?? 0;

function proc(overrides: Partial<ProcessInfo> = {}): ProcessInfo {
  return {
    pid: 10,
    ppid: 1,
    uid,
    nice: 0,
    cpu: 120,
    age: 600,
    command: "cargo build --release",
    ...overrides,
    cpuSeconds: overrides.cpuSeconds ?? ((overrides.cpu ?? 120) / 100) * (overrides.age ?? 600),
  };
}

test("load groups split by process tree, so one project's bun is never reniced with another's", async () => {
  const tmux = proc({ pid: 100, cpu: 0, command: "tmux new -s work" });
  const paneA = proc({ pid: 101, ppid: 100, cpu: 0, command: "zsh" });
  const paneB = proc({ pid: 102, ppid: 100, cpu: 0, command: "zsh" });
  const tests = proc({ pid: 110, ppid: 101, cpu: 90, command: "bun test HomeConversation.test.tsx" });
  const worker = proc({ pid: 111, ppid: 110, cpu: 60, command: "bun test --worker" });
  const server = proc({ pid: 120, ppid: 102, cpu: 80, command: "bun /other/src/index.tsx" });
  const { findings } = await scan(
    { ...ctx, processes: [tmux, paneA, paneB, tests, worker, server], cores: 2, loadAverage: 9 },
    ["load"],
  );
  expect(findings.map((finding) => finding.pids).sort()).toEqual([[110, 111], [120]]);
  expect(new Set(findings.map((finding) => finding.id)).size).toBe(2);
});

test("a build whose workers are all young is still named once they have used real CPU", async () => {
  const daemons = [115, 80, 70].map((cpu, i) =>
    proc({ pid: 200 + i, ppid: 1, cpu, age: 229, command: `/usr/lib/jvm/bin/java -cp worker${i}.jar` }),
  );
  const { findings } = await scan({ ...ctx, processes: daemons, cores: 2, loadAverage: 9 }, ["load"]);
  expect(findings.map((finding) => finding.cpu).sort()).toEqual([115, 70, 80]);
});

test("kernel threads are never load findings, and the session that ran keeper is never reniced", async () => {
  const kernel = [
    proc({ pid: 2, ppid: 0, uid: 0, command: "[kthreadd]" }),
    proc({ pid: 300, ppid: 2, uid: 0, command: "[kswapd0]" }),
    proc({ pid: 301, ppid: 2, uid: 0, command: "[kworker/8:2-events]" }),
  ];
  const caller = proc({ pid: process.ppid, ppid: 1, command: "claude --remote-control" });
  const { findings } = await scan({ ...ctx, processes: [...kernel, caller], cores: 2, loadAverage: 9 }, ["load"]);
  expect(findings.map((finding) => finding.pids)).toEqual([[process.ppid]]);
  expect(findings[0]?.blockers.join()).toContain("the session that started it");
});

test("load is sampled for a full second, and --cached says load is always scanned now", async () => {
  expect(sampleMs).toBeGreaterThanOrEqual(1000);
  const hot = { ...ctx, processes: [proc()], cores: 2, loadAverage: 9 };
  const report = await cachedScan(hot, { reuse: true, only: ["load", "tmp"] });
  expect(report.live).toEqual(["load"]);
  expect((await cachedScan(hot, { reuse: false, only: ["load"] })).live).toEqual([]);
  // A slow scan is stamped when it finished, after the next run's clock, which must not make a load reading reusable.
  expect((await cachedScan({ ...hot, now: hot.now - 1 }, { only: ["load"] })).cached).toEqual([]);
});

test("a flag the command does not take is refused rather than dropped", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await runCli(["claim", "/", "--reason", "dogfood"])).toBe(2);
    expect(String(errors.mock.calls[0]?.[0])).toContain("claim does not take --reason");
    expect(await runCli(["scan", "--days", "3"])).toBe(2);
  } finally {
    errors.mockRestore();
  }
});

test("load findings appear only on an oversubscribed machine, grouped by command", async () => {
  const group = [proc(), proc({ pid: 11, ppid: 10, cpu: 30 })];
  const busy = await scan({ ...ctx, processes: group, cores: 4, loadAverage: 12 }, ["load"]);
  expect(busy.findings).toHaveLength(1);
  expect(busy.findings[0]).toMatchObject({ category: "load", action: "renice", risk: "medium", cpu: 150 });
  expect(busy.findings[0]?.pids).toEqual([10, 11]);
  expect(busy.findings[0]?.blockers).toEqual([]);

  // Load 2 on 4 cores is a machine doing its job, so there is nothing to report.
  const idle = await scan({ ...ctx, processes: group, cores: 4, loadAverage: 2 }, ["load"]);
  expect(idle.findings).toEqual([]);
});

test("load reports unaccounted IO wait instead of suggesting a random renice", async () => {
  const { findings } = await scan({ ...ctx, processes: [proc({ cpu: 0, state: "D" })], cores: 4, loadAverage: 12 }, [
    "load",
  ]);
  expect(findings[0]).toMatchObject({ action: "report", title: "load not explained by CPU work" });
  expect(findings[0]?.reason).toContain("uninterruptible IO sleep");
});

test("a burst too short to matter and a command already at the bottom are not eligible", async () => {
  const young = await scan({ ...ctx, processes: [proc({ age: 60 })], cores: 2, loadAverage: 9 }, ["load"]);
  expect(young.findings).toEqual([]);

  const lowered = await scan({ ...ctx, processes: [proc({ nice: 19 })], cores: 2, loadAverage: 9 }, ["load"]);
  expect(lowered.findings[0]?.blockers.join()).toContain("already at the bottom priority");
});

test("the desktop session is never reniced, because it is what has to stay responsive", async () => {
  const session = await scan(
    { ...ctx, processes: [proc({ command: "/usr/bin/kitty --single-instance", cpu: 90 })], cores: 2, loadAverage: 9 },
    ["load"],
  );
  expect(session.findings[0]?.blockers.join()).toContain("desktop session");
});

test("memory findings name the cgroup pinned at its cap, and can never be planned", async () => {
  const pinned = {
    path: "/sys/fs/cgroup/user.slice/agent-session-1.scope",
    current: 3.2 * 1024 ** 3,
    high: 3 * 1024 ** 3,
    commands: ["cargo build --release"],
  };
  const { findings } = await scan({ ...ctx, processes: [], pressure: { some: 80, full: 60 }, cgroups: [pinned] }, [
    "memory",
  ]);
  expect(findings).toHaveLength(1);
  const [finding] = findings;
  expect(finding).toMatchObject({ category: "memory", action: "report" });
  expect(finding?.title).toContain("agent-session-1");
  expect(finding && eligible(finding)).toBe(false);
});

test("memory pressure with no pinned cgroup is still reported, and a healthy machine stays silent", async () => {
  const stalled = await scan({ ...ctx, processes: [], pressure: { some: 50, full: 20 }, cgroups: [] }, ["memory"]);
  expect(stalled.findings).toHaveLength(1);
  expect(stalled.findings[0]?.title).toContain("memory pressure");

  const healthy = await scan({ ...ctx, processes: [], pressure: { some: 2, full: 0 }, cgroups: [] }, ["memory"]);
  expect(healthy.findings).toEqual([]);
});

/** An idle process, a day old, holding 400M, as the memory scan would read it from /proc. */
function idle(overrides: Partial<ProcessInfo> = {}): ProcessInfo {
  return proc({
    pid: 700,
    cpu: 0,
    age: 30 * 3600,
    session: 650,
    command: "bun scripts/tui-fixture.tsx",
    stdin: "/dev/null",
    memory: 400 * 1024 ** 2,
    cwd: home,
    cgroup: "/user.slice/user-1000.slice/session-2.scope",
    written: 0,
    ...overrides,
  });
}

const quiet = { pressure: { some: 0, full: 0 }, cgroups: [] };
const stops = async (processes: ProcessInfo[]) =>
  (await scan({ ...ctx, ...quiet, processes }, ["memory"])).findings.filter((finding) => finding.action === "stop");

test("an idle orphan holding memory whose script is gone is offered for stopping", async () => {
  const { findings } = await scan({ ...ctx, ...quiet, processes: [idle()] }, ["memory"]);
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({
    category: "memory",
    action: "stop",
    risk: "medium",
    explicit: true,
    pids: [700],
    bytes: 0,
    memory: 400 * 1024 ** 2,
    blockers: [],
  });
  expect(findings[0]?.reason).toContain("no longer exists");
});

test("a fixture reparented to a tmux server after its pane closed is abandoned", async () => {
  const tmux = proc({ pid: 300, cpu: 0, age: 40 * 3600, command: "tmux new-session -d", stdin: "/dev/null" });
  const orphan = idle({ ppid: 300, session: 640, stdin: "/dev/pts/9 (deleted)" });
  expect((await stops([tmux, orphan])).map((finding) => finding.pids)).toEqual([[700]]);
});

test("a live idle process in a pane with an attached tmux client is never offered", async () => {
  const tmux = proc({ pid: 300, cpu: 0, age: 40 * 3600, command: "tmux new-session -d", stdin: "/dev/null" });
  const client = proc({ pid: 310, ppid: 200, cpu: 0, age: 40 * 3600, command: "tmux attach", stdin: "/dev/pts/3" });
  const pane = proc({
    pid: 320,
    ppid: 300,
    session: 320,
    cpu: 0,
    age: 40 * 3600,
    command: "-zsh",
    stdin: "/dev/pts/5",
  });
  // Its script was deleted and it wrote nothing for hours, but its terminal is live, so a person can still use it.
  const work = idle({ ppid: 320, session: 320, stdin: "/dev/pts/5" });
  // A child the pane's shell started, reparented to the server, keeps the live pane terminal too.
  const background = idle({ pid: 701, ppid: 300, session: 320, stdin: "/dev/pts/5" });
  expect(await stops([tmux, client, pane, work, background])).toEqual([]);
});

test("live work, daemons, services, shells, editors and young or busy processes are not abandoned", async () => {
  const script = join(home, "server.ts");
  writeFileSync(script, "");
  const recent = Date.now() - 60_000;
  const cases = [
    idle({ age: 2 * 3600 }), // too young
    idle({ cpu: 5 }), // busy during the sample
    idle({ memory: 1024 ** 2 }), // holds too little to matter
    idle({ cgroup: "/user.slice/user-1000.slice/user@1000.service/app.slice/syncthing.service" }),
    idle({ command: "zsh", stdin: "/dev/pts/4 (deleted)" }),
    idle({ command: "nvim notes.md" }),
    idle({ command: "tmux -L kiln new-session -d" }),
    idle({ ppid: 400 }), // its parent is alive and not init
    idle({ command: "/usr/bin/python /usr/bin/udiskie", session: 1608 }), // autostarted by the desktop
    idle({ command: `bun ${script}`, written: recent }), // script exists and it writes
    idle({ command: "/usr/bin/opencode serve", session: 700 }), // daemonised on purpose, nothing missing
  ];
  const desktop = proc({ pid: 1608, cpu: 0, command: "/usr/bin/start-hyprland" });
  expect(await stops([desktop, proc({ pid: 400, cpu: 0, command: "bun test" }), ...cases])).toEqual([]);
  // A process with its script in place that has written nothing for hours, and that did not daemonise itself, is.
  expect(await stops([idle({ command: `bun ${script}` })])).toHaveLength(1);
});

test("a hold on the directory an abandoned process runs in blocks stopping it", async () => {
  const project = join(home, "project");
  mkdirSync(project);
  writeLedger(ctx.paths, {
    holds: [{ path: project, until: "2099-01-01T00:00:00Z", reason: "coming back", actor: "a" }],
    claims: [],
  });
  const [finding] = await stops([idle({ cwd: project })]);
  expect(finding?.blockers.join()).toContain("coming back");
  expect(finding && eligible(finding)).toBe(false);
});

test("applying an abandoned-memory stop ends the process", async () => {
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  const idleCtx: Context = {
    ...ctx,
    ...quiet,
    processes: [idle({ pid: child.pid, command: "bun /gone/fixture.tsx" })],
  };
  const { findings } = await scan(idleCtx, ["memory"]);
  const applied = await applyPlan(await createPlan(ctx.paths, findings, 7), idleCtx);
  expect(applied.stopped).toBe(1);
  expect(await Promise.race([child.exited.then(() => "exited"), Bun.sleep(2000).then(() => "running")])).toBe("exited");
});

test("applying a load plan lowers the priority", async () => {
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    const hot: Context = {
      ...ctx,
      processes: [proc({ pid: child.pid, cpu: 300, command: "sleep 30" })],
      cores: 2,
      loadAverage: 8,
    };
    const { findings } = await scan(hot, ["load"]);
    // The child inherits the test's own nice, which a reniced shell has already raised.
    const start = niceness(child.pid);
    expect(start).toBeLessThan(19);

    const applied = await applyPlan(await createPlan(ctx.paths, findings, 7), hot);
    expect(applied.reniced).toBe(1);
    expect(niceness(child.pid)).toBe(19);
  } finally {
    child.kill();
  }
});

test("an orphan whose terminal is gone is stopped, not reniced, even on a quiet machine", async () => {
  const hours = 4 * 3600;
  const tui = proc({ pid: 500, cpu: 88, age: hours, command: "bun /src/index.tsx", stdin: "/dev/pts/7 (deleted)" });
  const daemon = proc({ pid: 501, cpu: 88, age: hours, command: "/usr/bin/syncthing", stdin: "/dev/null" });
  const live = proc({ pid: 502, ppid: 400, cpu: 88, age: hours, command: "htop", stdin: "/dev/pts/8" });
  for (const loadAverage of [9, 0.5]) {
    const { findings } = await scan({ ...ctx, processes: [tui, daemon, live], cores: 2, loadAverage }, ["load"]);
    const stop = findings.filter((finding) => finding.action === "stop");
    expect(stop).toHaveLength(1);
    expect(stop[0]).toMatchObject({ category: "load", risk: "medium", explicit: true, pids: [500], blockers: [] });
    expect(findings.some((finding) => finding.action === "renice" && finding.pids?.includes(500))).toBe(false);
  }
  // A dead terminal alone is not enough: a short burst is left to finish.
  const young = await scan({ ...ctx, processes: [{ ...tui, age: 120 }], cores: 2, loadAverage: 0.5 }, ["load"]);
  expect(young.findings).toEqual([]);
});

test("applying a stop finding ends the process", async () => {
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  const hot: Context = {
    ...ctx,
    processes: [proc({ pid: child.pid, cpu: 90, age: 7200, command: "sleep 30", stdin: "/dev/pts/9 (deleted)" })],
    cores: 2,
    loadAverage: 0.5,
  };
  const { findings } = await scan(hot, ["load"]);
  const stop = findings.filter((finding) => finding.action === "stop");
  const applied = await applyPlan(await createPlan(ctx.paths, stop, 7), hot);
  expect(applied.stopped).toBe(1);
  expect(await Promise.race([child.exited.then(() => "exited"), Bun.sleep(2000).then(() => "running")])).toBe("exited");
});

test("with autogroup on, renice lowers each session's autogroup but never the desktop's", async () => {
  const desktop = proc({ pid: 50, cpu: 5, command: "Hyprland", autogroup: "/autogroup-78" });
  const sharing = proc({ pid: 60, cpu: 120, command: "cargo build", autogroup: "/autogroup-78" });
  const own = proc({ pid: 70, cpu: 120, command: "bun test", autogroup: "/autogroup-90" });
  const own2 = proc({ pid: 71, ppid: 70, cpu: 60, command: "bun test --worker", autogroup: "/autogroup-90" });
  const processes = [desktop, sharing, own, own2];
  const on = await scan({ ...ctx, processes, cores: 2, loadAverage: 9, autogroup: true }, ["load"]);
  const byPid = (pid: number) => on.findings.find((finding) => finding.pids?.includes(pid));
  expect(byPid(70)?.autogroups).toEqual([70]);
  expect(byPid(60)?.autogroups).toBeUndefined();
  const off = await scan({ ...ctx, processes, cores: 2, loadAverage: 9, autogroup: false }, ["load"]);
  expect(off.findings.every((finding) => finding.autogroups === undefined)).toBe(true);
});

const autogroupOf = (pid: number) => {
  try {
    const [name, , nice] = readFileSync(`/proc/${pid}/autogroup`, "utf8").trim().split(" ");
    return { name: name as string, nice: Number(nice) };
  } catch {
    return undefined;
  }
};

test.skipIf(!autogroupOf(process.pid))("applying a load plan lowers the autogroup", async () => {
  // setsid gives the child a session, and so an autogroup, of its own.
  const child = Bun.spawn(["setsid", "sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    for (let i = 0; i < 40 && autogroupOf(child.pid)?.name === autogroupOf(process.pid)?.name; i++) await Bun.sleep(50);
    const hot: Context = {
      ...ctx,
      processes: [proc({ pid: child.pid, cpu: 300, command: "sleep 30", autogroup: autogroupOf(child.pid)?.name })],
      cores: 2,
      loadAverage: 8,
      autogroup: true,
    };
    const { findings } = await scan(hot, ["load"]);
    const applied = await applyPlan(await createPlan(ctx.paths, findings, 7), hot);
    expect(applied.reniced).toBeGreaterThan(0);
    expect(autogroupOf(child.pid)?.nice).toBe(19);
  } finally {
    child.kill();
  }
});

test("planning load ids rescans only load, and the wizard never shows an old load reading", async () => {
  const hot = { ...ctx, processes: [proc()], cores: 2, loadAverage: 9 };
  const { findings } = await cachedScan(hot, { reuse: false, only: ["load", "tmp"] });
  const load = findings.find((finding) => finding.category === "load");
  expect(load).toBeDefined();
  expect(categoriesOf(hot, [load?.id as string])).toEqual(["load"]);
  expect(lastKnown(hot)?.findings.some((finding) => finding.category === "load") ?? false).toBe(false);
});

test("with autogroup off, renice also lowers the session parent so new children inherit it", async () => {
  const tmux = proc({ pid: 100, cpu: 0, command: "tmux new -s work" });
  const agent = proc({ pid: 101, ppid: 100, cpu: 0, command: "claude" });
  const tests = proc({ pid: 110, ppid: 101, cpu: 90, command: "bun test" });
  const worker = proc({ pid: 111, ppid: 110, cpu: 60, command: "bun test --worker" });
  const processes = [tmux, agent, tests, worker];
  const off = await scan({ ...ctx, processes, cores: 2, loadAverage: 9, autogroup: false }, ["load"]);
  expect(off.findings.find((finding) => finding.pids?.includes(110))?.parent).toBe(101);
  const on = await scan({ ...ctx, processes, cores: 2, loadAverage: 9, autogroup: true }, ["load"]);
  expect(on.findings.find((finding) => finding.pids?.includes(110))?.parent).toBeUndefined();
  // The session that ran keeper is never lowered, as its parent or otherwise.
  const own = [proc({ pid: process.ppid, ppid: 100, cpu: 0, command: "claude" }), { ...tests, ppid: process.ppid }];
  const asked = await scan({ ...ctx, processes: [tmux, ...own], cores: 2, loadAverage: 9, autogroup: false }, ["load"]);
  expect(asked.findings.find((finding) => finding.pids?.includes(110))?.parent).toBeUndefined();
});

test("applying a load plan lowers the session parent", async () => {
  const parent = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    const hot: Context = {
      ...ctx,
      processes: [
        proc({ pid: 100, cpu: 0, command: "tmux" }),
        proc({ pid: parent.pid, ppid: 100, cpu: 0, command: "zsh" }),
        proc({ pid: child.pid, ppid: parent.pid, cpu: 300, command: "sleep 30" }),
      ],
      cores: 2,
      loadAverage: 8,
      autogroup: false,
    };
    const { findings } = await scan(hot, ["load"]);
    const applied = await applyPlan(await createPlan(ctx.paths, findings, 7), hot);
    expect(niceness(parent.pid)).toBe(19);
    expect(applied.reniced).toBe(2);
  } finally {
    parent.kill();
    child.kill();
  }
});

function pull(state: PullRequest["state"], head: string, name: string): () => Promise<PullRequest[]> {
  return async () => [{ number: 7, state, headRefName: name, headRefOid: head }];
}

test("a merged PR for this exact commit proves a recent worktree done", async () => {
  const path = await worktree("merged");
  const head = await git(path, "rev-parse", "HEAD");
  const report = await scan({ ...ctx, pullRequests: pull("MERGED", head, "b-merged") }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
  expect(report.findings[0]?.reason).toContain("PR #7");
});

test("a worktree removed mid-scan drops out without hiding the others", async () => {
  const kept = await worktree("kept");
  const gone = await worktree("gone");
  const report = await scan(
    {
      ...ctx,
      pullRequests: async (path) => {
        if (path === gone) rmSync(gone, { recursive: true, force: true });
        return [];
      },
    },
    ["worktree"],
  );
  expect(report.warnings).toEqual([]);
  expect(report.findings.map((finding) => finding.paths[0])).toEqual([kept]);
});

test("a squash-merged branch deleted from the remote is still proven by its PR", async () => {
  const path = await worktree("squashed");
  await git(path, "commit", "-qm", "work", "--allow-empty");
  const head = await git(path, "rev-parse", "HEAD");
  const unproven = await scan(ctx, ["worktree"]);
  expect(unproven.findings[0]?.blockers.join()).toContain("on no remote");
  const report = await scan({ ...ctx, pullRequests: pull("MERGED", head, "b-squashed") }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
});

test("a branch behind its merged PR's head is proven, but one just cut from main is not", async () => {
  const path = await worktree("behind");
  await git(path, "commit", "-qm", "first", "--allow-empty");
  const local = await git(path, "rev-parse", "HEAD");
  // The PR gained a commit pushed from elsewhere, which this checkout fetched but never moved to.
  await git(path, "commit", "-qm", "second", "--allow-empty");
  const prHead = await git(path, "rev-parse", "HEAD");
  await git(path, "reset", "-q", "--hard", local);
  const report = await scan({ ...ctx, pullRequests: pull("MERGED", prHead, "b-behind") }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
  const fresh = await worktree("fresh");
  const main = await git(fresh, "rev-parse", "HEAD");
  await git(fresh, "commit", "-qm", "old work", "--allow-empty");
  const oldHead = await git(fresh, "rev-parse", "HEAD");
  await git(fresh, "reset", "-q", "--hard", main);
  const reused = await scan({ ...ctx, pullRequests: pull("MERGED", oldHead, "b-fresh") }, ["worktree"]);
  expect(reused.findings.find((finding) => finding.paths[0] === fresh)?.blockers.join()).toContain("touched");
});

test("a squash-merged PR that a bot rebased is proven by content, and extra local work is not", async () => {
  const path = await worktree("rebased");
  const main = join(home, "rebased-main");
  writeFileSync(join(path, "file"), "work");
  writeFileSync(join(path, "added"), "new");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "work");
  // Main moved on, the bot rebased the branch onto it, and the squash merge landed the branch's files.
  writeFileSync(join(main, "unrelated"), "main moved");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "main moved");
  writeFileSync(join(main, "file"), "work");
  writeFileSync(join(main, "added"), "new");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "squash");
  const squash = await git(main, "rev-parse", "HEAD");
  // A later change on main to a file the branch touched does not undo the proof.
  writeFileSync(join(main, "added"), "edited later");
  await git(main, "commit", "-qam", "later");
  await git(main, "push", "-q", "origin", "HEAD:main");
  const merged = async (): Promise<PullRequest[]> => [
    { number: 7, state: "MERGED", headRefName: "b-rebased", headRefOid: "1".repeat(40), mergeCommit: { oid: squash } },
  ];
  const report = await scan({ ...ctx, pullRequests: merged }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
  expect(report.findings[0]?.reason).toContain("PR #7");

  writeFileSync(join(path, "extra"), "unmerged");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "more");
  const extra = await scan({ ...ctx, pullRequests: merged }, ["worktree"]);
  expect(extra.findings[0]?.risk).toBe("medium");
  expect(extra.findings[0]?.blockers.join()).toContain("on no remote");
});

test("a branch folded into another PR's squash is proven by that PR's head, and only once it landed", async () => {
  const path = await worktree("folded");
  const main = join(home, "folded-main");
  writeFileSync(join(path, "file"), "work");
  await git(path, "commit", "-qam", "work");
  const head = await git(path, "rev-parse", "HEAD");
  // An integration branch merges this one with other work, its PR is squash-merged, and both branches are deleted.
  await git(main, "checkout", "-qb", "b-integration");
  writeFileSync(join(main, "other"), "other work");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "other");
  await git(main, "merge", "-q", "--no-ff", "-m", "fold", "b-folded");
  const integration = await git(main, "rev-parse", "HEAD");
  await git(main, "checkout", "-q", "main");
  await git(main, "merge", "-q", "--squash", "b-integration");
  await git(main, "commit", "-qm", "squash");
  const squash = await git(main, "rev-parse", "HEAD");
  await git(main, "push", "-q", "origin", "HEAD:main", `${integration}:refs/pull/8/head`);
  await git(main, "branch", "-qD", "b-integration");
  await git(main, "remote", "set-head", "origin", "main");
  // GitHub keeps refs/pull/8/head after the branch is deleted, so the remote still holds the folded commit.
  await git(join(home, "folded.git"), "merge-base", "--is-ancestor", head, "refs/pull/8/head");
  const listed = (mergeCommit: string) => async (): Promise<PullRequest[]> => [
    { number: 7, state: "CLOSED", headRefName: "b-folded", headRefOid: head },
    {
      number: 8,
      state: "MERGED",
      headRefName: "b-integration",
      headRefOid: integration,
      mergeCommit: { oid: mergeCommit },
    },
  ];
  const report = await scan({ ...ctx, pullRequests: listed(squash) }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
  expect(report.findings[0]?.reason).toContain("PR #8");
  // A PR head this clone never fetched proves nothing.
  const unfetched = async (): Promise<PullRequest[]> => [
    { number: 9, state: "MERGED", headRefName: "b-x", headRefOid: "1".repeat(40), mergeCommit: { oid: squash } },
  ];
  const missing = await scan({ ...ctx, pullRequests: unfetched }, ["worktree"]);
  expect(missing.findings[0]?.blockers.join()).toContain("on no remote");
  // A full page of PRs that lacks this branch still keeps the integration PR beside the branch's own lookup.
  const page = async (_repo: string, branch?: string): Promise<PullRequest[]> =>
    branch
      ? []
      : [
          ...(await listed(squash)()).slice(1),
          ...Array.from({ length: 999 }, (_, i) => ({
            number: i + 2000,
            state: "OPEN" as const,
            headRefName: `other-${i}`,
            headRefOid: "x",
          })),
        ];
  const paged = await scan({ ...ctx, pullRequests: page }, ["worktree"]);
  expect(paged.findings[0]?.reason).toContain("PR #8");
  // Without a known default branch nothing shows the PR landed.
  await git(main, "remote", "set-head", "origin", "-d");
  const headless = await scan({ ...ctx, pullRequests: listed(squash) }, ["worktree"]);
  // The PR holds the commits but nothing shows it landed, so the work is archived rather than called proven.
  expect(headless.findings[0]).toMatchObject({ archive: true, risk: "medium" });
  await git(main, "remote", "set-head", "origin", "main");
  // A detached pre-squash head of the integration branch is held by the same PR.
  await git(path, "checkout", "-q", "--detach", integration);
  const detached = await scan({ ...ctx, pullRequests: listed(squash) }, ["worktree"]);
  expect(detached.findings[0]).toMatchObject({ risk: "low", blockers: [] });
  // A PR merged into a base that never reached the default branch landed nothing there.
  const stacked = await scan({ ...ctx, pullRequests: listed(integration) }, ["worktree"]);
  expect(stacked.findings[0]?.blockers.join()).toContain("on no remote");
  // Work committed after the fold is in no PR.
  await git(path, "checkout", "-q", "b-folded");
  writeFileSync(join(path, "extra"), "unmerged");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "more");
  const extra = await scan({ ...ctx, pullRequests: listed(squash) }, ["worktree"]);
  // The PR holds the earlier commits, so the extra work is archived once idle instead of blocked.
  expect(extra.findings[0]).toMatchObject({ archive: true, risk: "medium" });
});

test("commits cherry-picked into a merged PR are proven by their patch ids, not their SHAs", async () => {
  const path = await worktree("picked");
  const main = join(home, "picked-main");
  writeFileSync(join(path, "file"), "work");
  await git(path, "commit", "-qam", "work");
  const picked = await git(path, "rev-parse", "HEAD");
  // The commit is cherry-picked onto another branch, which edits the same lines again before its PR is squash-merged.
  await git(main, "checkout", "-qb", "b-other");
  writeFileSync(join(main, "base"), "moved");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "base moved");
  await git(main, "cherry-pick", picked);
  writeFileSync(join(main, "file"), "work, edited");
  await git(main, "commit", "-qam", "edit");
  const other = await git(main, "rev-parse", "HEAD");
  await git(main, "checkout", "-q", "main");
  await git(main, "merge", "-q", "--squash", "b-other");
  await git(main, "commit", "-qm", "squash");
  const squash = await git(main, "rev-parse", "HEAD");
  await git(main, "push", "-q", "origin", "HEAD:main", `${other}:refs/pull/8/head`);
  await git(main, "remote", "set-head", "origin", "main");
  const listed = (mergeCommit: string) => async (): Promise<PullRequest[]> => [
    { number: 8, state: "MERGED", headRefName: "b-other", headRefOid: other, mergeCommit: { oid: mergeCommit } },
  ];
  const report = await scan({ ...ctx, pullRequests: listed(squash) }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
  expect(report.findings[0]?.reason).toContain("PR #8");
  // A PR merged into a base that never reached the default branch landed nothing there.
  const stacked = await scan({ ...ctx, pullRequests: listed(other) }, ["worktree"]);
  expect(stacked.findings[0]?.blockers.join()).toContain("on no remote");
  // Work committed after the cherry-pick is in no PR.
  writeFileSync(join(path, "extra"), "unmerged");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "more");
  const extra = await scan({ ...ctx, pullRequests: listed(squash) }, ["worktree"]);
  expect(extra.findings[0]?.risk).toBe("medium");
  expect(extra.findings[0]?.blockers.join()).toContain("on no remote");
  // A merge commit has no patch id, so its own resolution stays unproven.
  await git(path, "reset", "-q", "--hard", picked);
  await git(path, "checkout", "-qb", "side", "HEAD~1");
  writeFileSync(join(path, "sidefile"), "side");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "side");
  await git(path, "checkout", "-q", "b-picked");
  await git(path, "merge", "-q", "--no-ff", "-m", "merge", "side");
  const sidePick = await git(path, "rev-parse", "side");
  await git(main, "fetch", "-q", path, "side");
  await git(main, "checkout", "-q", "b-other");
  await git(main, "cherry-pick", sidePick);
  const withSide = await git(main, "rev-parse", "HEAD");
  const both = async (): Promise<PullRequest[]> => [
    { number: 9, state: "MERGED", headRefName: "b-other", headRefOid: withSide, mergeCommit: { oid: squash } },
  ];
  const merge = await scan({ ...ctx, pullRequests: both }, ["worktree"]);
  expect(merge.findings[0]?.blockers.join()).toContain("on no remote");
  // Without the merge commit the same PR holds every local commit.
  await git(path, "reset", "-q", "--hard", "side");
  const side = await scan({ ...ctx, pullRequests: both }, ["worktree"]);
  expect(side.findings[0]).toMatchObject({ risk: "low", blockers: [] });
});

test("a PR holding some local commits as they are and the rest by patch id proves the checkout", async () => {
  const path = await worktree("mixed");
  const main = join(home, "mixed-main");
  writeFileSync(join(path, "file"), "first");
  await git(path, "commit", "-qam", "first");
  const first = await git(path, "rev-parse", "HEAD");
  writeFileSync(join(path, "second"), "second");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "second");
  const second = await git(path, "rev-parse", "HEAD");
  // The PR branch starts from the first local commit itself and cherry-picks the second onto other work.
  await git(main, "checkout", "-qb", "b-other", first);
  writeFileSync(join(main, "base"), "moved");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "base moved");
  await git(main, "cherry-pick", second);
  const other = await git(main, "rev-parse", "HEAD");
  await git(main, "checkout", "-q", "main");
  await git(main, "merge", "-q", "--squash", "b-other");
  await git(main, "commit", "-qm", "squash");
  const squash = await git(main, "rev-parse", "HEAD");
  await git(main, "push", "-q", "origin", "HEAD:main", `${other}:refs/pull/10/head`);
  await git(main, "remote", "set-head", "origin", "main");
  const pullRequests = async (): Promise<PullRequest[]> => [
    { number: 10, state: "MERGED", headRefName: "b-other", headRefOid: other, mergeCommit: { oid: squash } },
  ];
  const report = await scan({ ...ctx, pullRequests }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
  expect(report.findings[0]?.reason).toContain("PR #10");
});

test("local history that starts at a root commit is still proven by patch id", async () => {
  const path = await worktree("lone");
  const main = join(home, "lone-main");
  await git(path, "checkout", "-q", "--orphan", "b-solo");
  await git(path, "rm", "-rqf", ".");
  writeFileSync(join(path, "lone"), "lone");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "lone");
  const lone = await git(path, "rev-parse", "HEAD");
  await git(main, "checkout", "-qb", "b-other");
  await git(main, "cherry-pick", lone);
  const other = await git(main, "rev-parse", "HEAD");
  await git(main, "checkout", "-q", "main");
  await git(main, "merge", "-q", "--squash", "b-other");
  await git(main, "commit", "-qm", "squash");
  const squash = await git(main, "rev-parse", "HEAD");
  await git(main, "push", "-q", "origin", "HEAD:main", `${other}:refs/pull/11/head`);
  await git(main, "remote", "set-head", "origin", "main");
  const pullRequests = async (): Promise<PullRequest[]> => [
    { number: 11, state: "MERGED", headRefName: "b-other", headRefOid: other, mergeCommit: { oid: squash } },
  ];
  const report = await scan({ ...ctx, pullRequests }, ["worktree"]);
  expect(report.findings[0]?.reason).toContain("PR #11");
  expect(report.findings[0]?.blockers).toEqual([]);
});

/** Scans worktrees in a child process whose `git` runs `before`, a line of shell, ahead of the real one. */
async function scanWithGit(before: string, pullRequests: readonly PullRequest[], overrides: Partial<Context> = {}) {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${before}\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
  const script = `import { scan } from ${JSON.stringify(join(import.meta.dir, "scanners.ts"))};
    const { pullRequests, ...context } = JSON.parse(process.env.KEEPER_TEST_CONTEXT);
    console.log(JSON.stringify(await scan({ ...context, pullRequests: async () => pullRequests }, ["worktree"])));`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      KEEPER_TEST_CONTEXT: JSON.stringify({ ...ctx, ...overrides, pullRequests }),
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  return JSON.parse(await new Response(child.stdout).text()) as Awaited<ReturnType<typeof scan>>;
}

test("a scan spawns the same number of git processes for 3 and for 60 merged pull requests", async () => {
  const path = await worktree("counted");
  const main = join(home, "counted-main");
  writeFileSync(join(path, "work"), "work");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "work");
  const local = await git(path, "rev-parse", "HEAD");
  // A PR branch based on a moved main cherry-picks the local commit, and its squash merge lands on the default branch.
  await git(main, "checkout", "-qb", "b-other");
  writeFileSync(join(main, "base"), "moved");
  await git(main, "add", ".");
  await git(main, "commit", "-qm", "base moved");
  await git(main, "cherry-pick", local);
  const head = await git(main, "rev-parse", "HEAD");
  await git(main, "checkout", "-q", "main");
  await git(main, "merge", "-q", "--squash", "b-other");
  await git(main, "commit", "-qm", "squash");
  const merge = await git(main, "rev-parse", "HEAD");
  await git(main, "push", "-q", "origin", "HEAD:main");
  await git(main, "remote", "set-head", "origin", "main");
  const others = await Promise.all(
    Array.from({ length: 60 }, (_, i) => git(main, "commit-tree", "-p", "HEAD", "-m", `other ${i}`, "HEAD^{tree}")),
  );
  const listed = (count: number): PullRequest[] =>
    [...others.slice(0, count - 1), head].map((oid, i) => ({
      number: i + 1,
      state: "MERGED",
      headRefName: `b-other-${i}`,
      headRefOid: oid,
      mergeCommit: { oid: merge },
    }));
  const calls = async (count: number) => {
    const log = join(home, `git-calls-${count}`);
    const report = await scanWithGit(`echo "$*" >> ${log}`, listed(count));
    expect(report.findings[0]?.reason).toContain(`PR #${count}`);
    return readFileSync(log, "utf8").match(/^--no-optional-locks/gm)?.length;
  };
  expect(await calls(60)).toBe(await calls(3));
}, 10_000);

test("merged PRs holding one local commit each do not prove it, but one holding both by patch id does", async () => {
  const path = await worktree("parts");
  const main = join(home, "parts-main");
  writeFileSync(join(path, "a"), "A");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "A");
  const a = await git(path, "rev-parse", "HEAD");
  writeFileSync(join(path, "b"), "B");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "B");
  const b = await git(path, "rev-parse", "HEAD");
  const branch = async (name: string, mark: string, picks: string[]) => {
    await git(main, "checkout", "-q", "main");
    await git(main, "checkout", "-qb", name);
    writeFileSync(join(main, mark), mark);
    await git(main, "add", ".");
    await git(main, "commit", "-qm", mark);
    for (const pick of picks) await git(main, "cherry-pick", pick);
    return git(main, "rev-parse", "HEAD");
  };
  const one = await branch("b-one", "one", [a]);
  const two = await branch("b-two", "two", [b]);
  const both = await branch("b-both", "both", [a, b]);
  await git(main, "checkout", "-q", "main");
  await git(main, "commit", "--allow-empty", "-qm", "squash");
  await git(main, "push", "-q", "origin", "HEAD:main");
  await git(main, "remote", "set-head", "origin", "main");
  const merge = await git(main, "rev-parse", "HEAD");
  const listed = (...heads: string[]) => ({
    ...ctx,
    pullRequests: async (): Promise<PullRequest[]> =>
      heads.map((oid, i) => ({
        number: i + 7,
        state: "MERGED",
        headRefName: `b-pr-${i}`,
        headRefOid: oid,
        mergeCommit: { oid: merge },
      })),
  });
  const blocked = await scan(listed(one, two), ["worktree"]);
  expect(blocked.findings[0]?.blockers.join()).toContain("2 commits on no remote");
  const proven = await scan(listed(one, two, both), ["worktree"]);
  expect(proven.findings[0]).toMatchObject({ risk: "low", blockers: [] });
  expect(proven.findings[0]?.reason).toContain("PR #9");
  // Another PR reaching the first commit itself does not hide that this one picked it.
  const shared = await scan(listed(a, both), ["worktree"]);
  expect(shared.findings[0]?.reason).toContain("PR #8");
});

test("a git that hangs leaves its own worktree unproven and the rest of the scan still returns", async () => {
  const hung = await worktree("hung-git");
  const base = await git(hung, "rev-parse", "HEAD");
  await git(hung, "commit", "-qm", "work", "--allow-empty");
  const quick = await worktree("quick-git");
  await git(quick, "commit", "-qm", "work", "--allow-empty");
  const merged = (number: number, name: string, oid: string): PullRequest => ({
    number,
    state: "MERGED",
    headRefName: name,
    headRefOid: oid,
  });
  const report = await scanWithGit(
    `case "$PWD $*" in "${hung} "*--ancestry-path*) exec sleep 30 ;; esac`,
    [merged(7, "b-hung-git", base), merged(8, "b-quick-git", await git(quick, "rev-parse", "HEAD"))],
    { gitTimeout: 1000 },
  );
  const finding = (path: string) => report.findings.find((candidate) => candidate.paths[0] === path);
  expect(finding(hung)?.blockers.join()).toContain("git did not finish within 1 s");
  expect(finding(hung)?.blockers.join()).toContain("1 commit on no remote");
  expect(finding(quick)).toMatchObject({ risk: "low", blockers: [] });
}, 10_000);

test("a checkout whose status cannot be read is blocked even when merged", async () => {
  const path = await worktree("unreadable");
  const head = await git(path, "rev-parse", "HEAD");
  writeFileSync(join(path, "draft"), "uncommitted");
  writeFileSync(await git(path, "rev-parse", "--path-format=absolute", "--git-path", "index"), "corrupt");
  const report = await scan({ ...ctx, pullRequests: pull("MERGED", head, "b-unreadable") }, ["worktree"]);
  expect(report.findings[0]?.blockers.join()).toContain("could not be checked");
});

test("a branch older than the newest page of PRs is looked up by name", async () => {
  const path = await worktree("old");
  const head = await git(path, "rev-parse", "HEAD");
  const page = Array.from({ length: 1000 }, (_, i) => ({
    number: i + 2000,
    state: "OPEN" as const,
    headRefName: `other-${i}`,
    headRefOid: "x",
  }));
  const asked: (string | undefined)[] = [];
  const report = await scan(
    {
      ...ctx,
      pullRequests: async (_repo, branch) => {
        asked.push(branch);
        return branch ? [{ number: 7, state: "MERGED", headRefName: branch, headRefOid: head }] : page;
      },
    },
    ["worktree"],
  );
  expect(asked).toEqual([undefined, "b-old"]);
  expect(report.findings[0]?.reason).toContain("PR #7");
});

test("a pull request lookup that fails once is retried, and the proof it finds stands", async () => {
  const path = await worktree("flaky");
  const head = await git(path, "rev-parse", "HEAD");
  let calls = 0;
  const flaky = async () => {
    if (++calls === 1) throw new Error("timeout");
    return pull("MERGED", head, "b-flaky")();
  };
  const report = await scan({ ...ctx, pullRequests: flaky, retryPause: 1 }, ["worktree"]);
  expect(calls).toBe(2);
  expect(report.warnings).toEqual([]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
});

test("a pull request lookup that keeps failing warns once for the repo and blocks its worktrees", async () => {
  const first = await worktree("down");
  const second = join(home, ".worktrees/down-two");
  await git(join(home, "down-main"), "worktree", "add", "-q", "-b", "b-down-two", second);
  for (const path of [first, second]) age(path);
  for (const name of ["down", "down-two"]) age(join(home, `down-main/.git/worktrees/${name}/logs/HEAD`));
  let calls = 0;
  const down = async (): Promise<PullRequest[]> => {
    calls++;
    throw new Error("HTTP 502");
  };
  const failing = { ...ctx, pullRequests: down, retryPause: 1 };
  const report = await cachedScan(failing, { only: ["worktree"] });
  expect(calls).toBe(3);
  expect(report.warnings).toHaveLength(1);
  expect(report.warnings[0]).toContain(join(home, "down-main"));
  expect(report.warnings[0]).toContain("HTTP 502");
  for (const finding of report.findings) {
    expect(finding.blockers.join()).toContain("could not be listed (HTTP 502)");
    expect(eligible(finding)).toBe(false);
  }
  // An incomplete scan is never reused, so the next one asks GitHub again.
  const head = await git(first, "rev-parse", "HEAD");
  const again = await cachedScan({ ...ctx, pullRequests: pull("MERGED", head, "b-down") }, { only: ["worktree"] });
  expect(again.cached).toEqual([]);
  expect(again.findings.find((finding) => finding.paths[0] === first)?.reason).toContain("PR #7");
});

test("a finding keeps its id when its state moves, and apply refuses the moved state", async () => {
  const path = await worktree("moving");
  const admin = join(home, "moving-main/.git/worktrees/moving/logs/HEAD");
  age(path);
  age(admin);
  const before = (await scan(ctx, ["worktree"])).findings[0] as Finding;
  expect(eligible(before)).toBe(true);
  const plan = await createPlan(ctx.paths, [before], 7);
  await git(path, "commit", "-qm", "more", "--allow-empty");
  await git(path, "push", "-q", "origin", "HEAD:b-moving");
  age(path);
  age(admin);
  const after = (await scan(ctx, ["worktree"])).findings[0] as Finding;
  expect(after.id).toBe(before.id);
  expect(after.state).not.toBe(before.state);
  expect(eligible(after)).toBe(true);
  const outcome = await applyPlan(plan, ctx);
  expect(outcome.stale).toEqual([before.id]);
  expect(outcome.staleReasons).toEqual({ [before.id]: "changed since the plan" });
  expect(existsSync(path)).toBe(true);
});

test("planning by id skips an unknown or blocked id and keeps the rest", () => {
  const finding = (id: string, blockers: string[]): Finding => ({
    id,
    state: id,
    category: "agent",
    title: id,
    paths: [`/${id}`],
    packages: [],
    bytes: 1,
    risk: "low",
    action: "delete",
    reason: "",
    blockers,
  });
  const { chosen, skipped } = pickById([finding("ready", []), finding("busy", ["in use"])], ["gone", "busy", "ready"]);
  expect(chosen.map((found) => found.id)).toEqual(["ready"]);
  expect(skipped).toEqual([
    { id: "gone", reason: "no finding with this id or path now" },
    { id: "busy", reason: "not eligible: in use" },
  ]);
});

test("a target only the idle window holds back says --stale-days lifts it, and a path names its finding", async () => {
  const scratch = join(home, "scratch");
  mkdirSync(scratch);
  writeLedger(ctx.paths, { holds: [], claims: [{ path: scratch, actor: "a", at: "now" }] });
  const fresh = (await scan(ctx, ["agent"])).findings;
  const { chosen, skipped } = pickById(fresh, [`${scratch}/`]);
  expect(chosen).toEqual([]);
  expect(skipped).toEqual([
    {
      id: `${scratch}/`,
      reason:
        "not eligible: touched today, offered after 7 idle days. If it is yours and finished, --stale-days 0 plans it now",
      idle: true,
    },
  ]);
  const now = (await scan({ ...ctx, staleDays: 0 }, ["agent"])).findings;
  expect(pickById(now, [scratch]).chosen.map((finding) => finding.paths[0])).toEqual([scratch]);
  expect(pickById(now, [join(home, "elsewhere")]).skipped[0]?.reason).toBe("no finding with this id or path now");
  // A relative path names its finding too, a bare name with no slash included.
  const cwd = process.cwd();
  process.chdir(home);
  try {
    expect(pickById(now, ["scratch"]).chosen.map((finding) => finding.paths[0])).toEqual([scratch]);
  } finally {
    process.chdir(cwd);
  }
});

test("a branch's pull request head is owned by the GitHub remote it pushes to, a fork included", async () => {
  const repo = join(home, "owned");
  mkdirSync(repo);
  await git(repo, "init", "-q");
  expect(await headOwner(repo, "b")).toBe("{owner}");
  await git(repo, "remote", "add", "fork", "git@github.com:someone/keeper.git");
  await git(repo, "config", "branch.b.remote", "fork");
  expect(await headOwner(repo, "b")).toBe("someone");
  await git(repo, "remote", "add", "mine", "https://github.com/other/keeper");
  await git(repo, "config", "branch.b.pushRemote", "mine");
  expect(await headOwner(repo, "b")).toBe("other");
});

test("a fresh worktree on the default branch is planned by its path once --stale-days 0 lifts the wait", async () => {
  const path = await worktree("shot");
  await git(path, "checkout", "-q", "--detach", "origin/main");
  const waiting = (await scan({ ...ctx, pullRequests: async () => [] }, ["worktree"])).findings;
  expect(pickById(waiting, [path]).skipped[0]).toMatchObject({ idle: true });
  const lifted = (await scan({ ...ctx, staleDays: 0, pullRequests: async () => [] }, ["worktree"])).findings;
  expect(pickById(lifted, [path]).skipped).toEqual([]);
  expect(pickById(lifted, [path]).chosen.map((finding) => finding.paths[0])).toEqual([path]);
});

test("an idle window beside another blocker is not offered as liftable", () => {
  const blocked: Finding = {
    id: "both",
    state: "both",
    category: "agent",
    title: "both",
    paths: ["/both"],
    packages: [],
    bytes: 1,
    risk: "low",
    action: "delete",
    reason: "",
    blockers: ["in use", "touched today, offered after 7 idle days"],
    idle: "touched today, offered after 7 idle days",
  };
  expect(pickById([blocked], ["both"]).skipped).toEqual([
    { id: "both", reason: "not eligible: in use; touched today, offered after 7 idle days" },
  ]);
});

test("a REST page of pull requests reads merges, and a spent rate limit names itself and its reset", () => {
  const headers = (status: string, extra: string[] = []) =>
    [`HTTP/2.0 ${status}`, "Content-Type: application/json", ...extra].join("\r\n");
  const body = JSON.stringify([
    {
      number: 3,
      state: "closed",
      merged_at: "2026-11-20T00:00:00Z",
      merge_commit_sha: "m3",
      head: { ref: "a", sha: "h3" },
    },
    { number: 2, state: "closed", merged_at: null, merge_commit_sha: "m2", head: { ref: "b", sha: "h2" } },
    { number: 1, state: "open", merged_at: null, merge_commit_sha: "m1", head: { ref: "c", sha: "h1" } },
  ]);
  expect(pullRequestPage({ code: 0, stdout: `${headers("200 OK")}\r\n\r\n${body}`, stderr: "" }, 0)).toEqual([
    { number: 3, state: "MERGED", headRefName: "a", headRefOid: "h3", mergeCommit: { oid: "m3" } },
    { number: 2, state: "CLOSED", headRefName: "b", headRefOid: "h2", mergeCommit: null },
    { number: 1, state: "OPEN", headRefName: "c", headRefOid: "h1", mergeCommit: null },
  ]);
  const reset = Date.UTC(2026, 10, 22, 10, 35) / 1000;
  const spent = headers("403 Forbidden", [
    "X-Ratelimit-Remaining: 0",
    `X-Ratelimit-Reset: ${reset}`,
    "X-Ratelimit-Resource: core",
  ]);
  expect(() =>
    pullRequestPage({ code: 1, stdout: `${spent}\r\n\r\n{}`, stderr: "gh: API rate limit exceeded (HTTP 403)" }, 0),
  ).toThrow("GitHub's core rate limit is spent until 10:35 UTC");
  const secondary = headers("429 Too Many Requests", ["X-Ratelimit-Remaining: 12", "Retry-After: 60"]);
  expect(() =>
    pullRequestPage(
      { code: 1, stdout: `${secondary}\r\n\r\n{}`, stderr: "gh: (HTTP 429)" },
      Date.UTC(2026, 0, 1, 9, 0),
    ),
  ).toThrow("GitHub's secondary rate limit is spent until 09:01 UTC");
  const missing = headers("404 Not Found", ["X-Ratelimit-Remaining: 4000"]);
  expect(() =>
    pullRequestPage({ code: 1, stdout: `${missing}\r\n\r\n{}`, stderr: "gh: Not Found (HTTP 404)" }, 0),
  ).toThrow("gh: Not Found (HTTP 404)");
});

test("a rate-limited pull request lookup is not retried, and the blocker names the limit", async () => {
  await worktree("limited");
  let calls = 0;
  const limited = async (): Promise<PullRequest[]> => {
    calls++;
    return pullRequestPage(
      {
        code: 1,
        stdout:
          "HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 1795343700\r\nX-Ratelimit-Resource: core\r\n\r\n{}",
        stderr: "",
      },
      0,
    );
  };
  const report = await scan({ ...ctx, pullRequests: limited, retryPause: 1 }, ["worktree"]);
  expect(calls).toBe(1);
  expect(report.findings[0]?.blockers.join()).toContain(
    "could not be listed (GitHub's core rate limit is spent until 10:35 UTC)",
  );
});

test("a reused branch name is not proof, because the commit differs", async () => {
  const path = await worktree("reused");
  await commitLocally(path);
  const report = await scan({ ...ctx, pullRequests: pull("MERGED", "0".repeat(40), "b-reused") }, ["worktree"]);
  expect(report.findings[0]?.risk).toBe("medium");
  expect(report.findings[0]?.blockers.join()).toContain("touched");
});

async function commitLocally(path: string) {
  writeFileSync(join(path, "local"), "y");
  await git(path, "add", "local");
  await git(path, "commit", "-qm", "local");
}

function ageHead(name: string) {
  age(join(home, name, ".git/worktrees", name.replace(/-main$/, ""), "logs/HEAD"));
}

test("an open PR blocks a worktree with a commit on no remote", async () => {
  const path = await worktree("open");
  await commitLocally(path);
  age(path);
  ageHead("open-main");
  const report = await scan({ ...ctx, pullRequests: pull("OPEN", "x", "b-open") }, ["worktree"]);
  expect(report.findings[0]?.blockers).toContain("PR #7 is open, merge or close it");
  expect(report.findings[0]?.risk).toBe("medium");
});

test("an open PR does not block a clean worktree whose commits are all on a remote", async () => {
  const path = await worktree("pushed");
  age(path);
  ageHead("pushed-main");
  const report = await scan({ ...ctx, pullRequests: pull("OPEN", "x", "b-pushed") }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", reason: "Every commit is on a remote", blockers: [] });
});

test("a pushed, clean worktree touched an hour ago waits for the short idle window", async () => {
  await worktree("recent");
  const report = await scan({ ...ctx, pullRequests: pull("OPEN", "x", "b-recent") }, ["worktree"]);
  expect(report.findings[0]?.blockers).toEqual(["touched today, offered after 1 idle day"]);
});

test("a pushed worktree idle for more than a day needs no week", async () => {
  const path = await worktree("daily");
  const twoDays = new Date(Date.now() - 2 * 86_400_000);
  utimesSync(path, twoDays, twoDays);
  utimesSync(join(home, "daily-main/.git/worktrees/daily/logs/HEAD"), twoDays, twoDays);
  const report = await scan({ ...ctx, pullRequests: pull("OPEN", "x", "b-daily") }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
});

test("uncommitted files block a pushed worktree with an open PR", async () => {
  const path = await worktree("dirty-pushed");
  writeFileSync(join(path, "scratch"), "z");
  age(path);
  ageHead("dirty-pushed-main");
  const report = await scan({ ...ctx, pullRequests: pull("OPEN", "x", "b-dirty-pushed") }, ["worktree"]);
  expect(report.findings[0]?.risk).toBe("medium");
  expect(report.findings[0]?.blockers.join()).toContain("uncommitted");
  expect(report.findings[0]?.blockers.join()).toContain("PR #7 is open");
});

test("a detached HEAD on a remote commit counts as pushed", async () => {
  const path = await worktree("detached");
  await git(path, "checkout", "-q", "--detach");
  age(path);
  ageHead("detached-main");
  const report = await scan({ ...ctx, pullRequests: async () => [] }, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", blockers: [] });
});

test("a new branch cut from main keeps the age window, and only an idle one is low risk", async () => {
  const path = await worktree("fresh");
  await git(join(home, "fresh-main"), "remote", "set-head", "origin", "main");
  const fresh = (await scan(ctx, ["worktree"])).findings[0];
  expect(fresh?.blockers.join()).toContain("touched");
  age(path);
  age(join(home, "fresh-main/.git/worktrees/fresh/logs/HEAD"));
  const idle = (await scan(ctx, ["worktree"])).findings[0];
  expect(idle).toMatchObject({ risk: "low", blockers: [] });
});

test("a branch still on main is offered after one idle day, not the full window", async () => {
  const path = await worktree("unused");
  await git(join(home, "unused-main"), "remote", "set-head", "origin", "main");
  const today = (await scan(ctx, ["worktree"])).findings[0];
  expect(today?.blockers).toEqual(["touched today, offered after 1 idle day"]);
  const twoDaysAgo = (ctx.now - 2 * 86_400_000) / 1000;
  utimesSync(path, twoDaysAgo, twoDaysAgo);
  utimesSync(join(home, "unused-main/.git/worktrees/unused/logs/HEAD"), twoDaysAgo, twoDaysAgo);
  const idle = (await scan(ctx, ["worktree"])).findings[0];
  expect(idle).toMatchObject({ risk: "low", blockers: [] });
});

test("a rebase in progress blocks a clean, pushed worktree", async () => {
  const path = await worktree("rebasing");
  mkdirSync(join(home, "rebasing-main/.git/worktrees/rebasing/rebase-merge"));
  age(path);
  age(join(home, "rebasing-main/.git/worktrees/rebasing/logs/HEAD"));
  const report = await scan(ctx, ["worktree"]);
  expect(report.findings[0]?.blockers).toEqual(["rebase-merge is in progress, finish or abort it"]);
});

test("a stray directory is a finding, unless a checkout sits inside it", async () => {
  mkdirSync(join(home, ".worktrees/repo/stray"), { recursive: true });
  mkdirSync(join(home, ".worktrees/repo/cb/feature/.git"), { recursive: true });
  const stray = join(home, ".worktrees/repo/stray");
  age(stray);
  age(join(home, ".worktrees/repo/cb"));
  age(join(home, ".worktrees/repo/cb/feature"));
  const { findings } = await scan(ctx, ["worktree"]);
  const by = (name: string) => findings.find((finding) => finding.paths[0]?.endsWith(name));
  expect(by("stray")).toMatchObject({ risk: "medium", blockers: [] });
  expect(by("repo/cb")?.blockers).toContain("contains a checkout");
});

test("a .git stub in a worktree root or its repo folder is not a stray directory", async () => {
  for (const dir of [".worktrees", ".worktrees/repo"]) {
    gitStub(join(home, dir));
    age(join(home, dir));
  }
  const { findings, warnings } = await scan(ctx, ["worktree"]);
  expect(warnings).toEqual([]);
  expect(findings).toEqual([]);
});

test("applying a worktree deletes it with its git metadata and branch", async () => {
  const path = await worktree("gone");
  const prs = async (repo: string) => pull("MERGED", await git(repo, "rev-parse", "HEAD"), "b-gone")();
  const live = { ...ctx, pullRequests: prs };
  const { findings } = await scan(live, ["worktree"]);
  const applied = await applyPlan(await createPlan(ctx.paths, findings, 7), live);
  expect(applied.deleted.map((entry) => entry.paths)).toEqual([[path]]);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(home, "gone-main/.git/worktrees/gone"))).toBe(false);
  expect(await git(join(home, "gone-main"), "branch", "--list", "b-gone")).toBe("");
});

test("a failing delete hook keeps the worktree, and a passing one sees it before it goes", async () => {
  const path = await worktree("hooked");
  const hook = join(home, "hook.sh");
  const seen = join(home, "seen");
  writeFileSync(
    hook,
    `#!/bin/sh\ntest -f "$1/file" && echo "$1" >> ${seen}\necho "hook failed: $1" >&2\nexit "$(cat ${home}/code)"\n`,
  );
  chmodSync(hook, 0o755);
  writeFileSync(join(home, "code"), "1");
  mkdirSync(join(home, ".config/keeper"), { recursive: true });
  writeFileSync(ctx.paths.config, `deleteHook = "${hook}"\n`);
  const hooked = { ...ctx, config: loadConfig(ctx.paths) };
  age(path);
  age(join(home, "hooked-main/.git/worktrees/hooked/logs/HEAD"));
  const { findings } = await scan(hooked, ["worktree"]);
  const failed = await applyPlan(await createPlan(ctx.paths, findings, 7), hooked);
  expect(failed.applied).toEqual([]);
  expect(failed.failed[0]?.error).toContain(`delete hook ${hook} exited 1: hook failed:`);
  expect(existsSync(join(path, "file"))).toBe(true);
  writeFileSync(join(home, "code"), "0");
  expect((await applyPlan(await createPlan(ctx.paths, findings, 7), hooked)).applied).toHaveLength(1);
  expect(existsSync(path)).toBe(false);
  expect(readFileSync(seen, "utf8").trim().split("\n")).toEqual([path, path]);
});

test("apply keeps a path with a filesystem mounted inside it", async () => {
  const batch = join(home, "batch");
  mkdirSync(join(batch, "data dir"), { recursive: true });
  writeFileSync(join(batch, "data dir/file"), "data");
  age(batch);
  const { findings } = await scan(ctx, ["agent"]);
  const mountinfo = join(home, "mountinfo");
  ctx.paths.mountinfo = mountinfo;
  const escaped = realpathSync(join(batch, "data dir")).replaceAll(" ", "\\040");
  writeFileSync(mountinfo, `22 1 0:21 / / rw - btrfs /dev/root rw\n90 22 0:50 / ${escaped} rw - ext4 /dev/sdb1 rw\n`);
  const kept = await applyPlan(await createPlan(ctx.paths, findings, 7), ctx);
  expect(kept.applied).toEqual([]);
  expect(kept.failed[0]?.error).toContain(realpathSync(join(batch, "data dir")));
  expect(existsSync(join(batch, "data dir/file"))).toBe(true);
  writeFileSync(mountinfo, "22 1 0:21 / / rw - btrfs /dev/root rw\n");
  expect((await applyPlan(await createPlan(ctx.paths, findings, 7), ctx)).applied).toHaveLength(1);
  expect(existsSync(batch)).toBe(false);
});

test("apply keeps a path that is itself a mount point", async () => {
  const batch = join(home, "batch");
  mkdirSync(batch);
  writeFileSync(join(batch, "out"), "data");
  age(batch);
  const { findings } = await scan(ctx, ["agent"]);
  ctx.paths.mountinfo = join(home, "mountinfo");
  writeFileSync(ctx.paths.mountinfo, `90 22 0:50 / ${realpathSync(batch)} rw - ext4 /dev/sdb1 rw\n`);
  expect((await applyPlan(await createPlan(ctx.paths, findings, 7), ctx)).failed).toHaveLength(1);
  expect(existsSync(join(batch, "out"))).toBe(true);
});

test("apply checks mount changes made by its awaited delete hook", async () => {
  const path = await worktree("mount-hooked");
  age(path);
  age(join(home, "mount-hooked-main/.git/worktrees/mount-hooked/logs/HEAD"));
  ctx.paths.mountinfo = join(home, "mountinfo");
  writeFileSync(ctx.paths.mountinfo, "22 1 0:21 / / rw - btrfs /dev/root rw\n");
  const hook = join(home, "mount-hook.sh");
  writeFileSync(
    hook,
    `#!/bin/sh\nprintf '%s\\n' '90 22 0:50 / ${realpathSync(path)} rw - ext4 /dev/sdb1 rw' > '${ctx.paths.mountinfo}'\n`,
  );
  chmodSync(hook, 0o755);
  const hooked = { ...ctx, config: { ...ctx.config, deleteHook: hook } };
  const { findings } = await scan(hooked, ["worktree"]);
  expect((await applyPlan(await createPlan(ctx.paths, findings, 7), hooked)).failed).toHaveLength(1);
  expect(existsSync(join(path, "file"))).toBe(true);
});

test("an unreadable mount table keeps every directory", async () => {
  const batch = join(home, "batch");
  mkdirSync(batch);
  writeFileSync(join(batch, "out"), "data");
  age(batch);
  const { findings } = await scan(ctx, ["agent"]);
  ctx.paths.mountinfo = join(home, "missing-mountinfo");
  expect((await applyPlan(await createPlan(ctx.paths, findings, 7), ctx)).failed).toHaveLength(1);
  expect(existsSync(join(batch, "out"))).toBe(true);
});

test("a recent file deep in build output blocks it, though everything near the top is old", async () => {
  const path = await worktree("deep");
  mkdirSync(join(path, "target/debug/deps"), { recursive: true });
  writeFileSync(join(path, "target/debug/deps/lib"), "new");
  for (const dir of ["target/debug/deps", "target/debug", "target"]) age(join(path, dir));
  const recent = (await scan(ctx, ["build"])).findings;
  expect(recent.map((finding) => finding.blockers)).toEqual([["built in the last 3 days, offered after 3 idle days"]]);
  age(join(path, "target/debug/deps/lib"));
  expect((await scan(ctx, ["build"])).findings.map((finding) => finding.blockers)).toEqual([[]]);
});

test("an oversized log keeps its tail and its inode", async () => {
  const log = join(home, "app.log");
  writeFileSync(log, Buffer.alloc(51 * 1024 ** 2, 97));
  const inode = statSync(log).ino;
  const live = { ...ctx, config: { ...ctx.config, logs: ["~/app.log", "~/absent.log"] } };
  const { findings } = await scan(live, ["logs"]);
  expect(findings).toHaveLength(1);
  await applyPlan(await createPlan(ctx.paths, findings, 7), live);
  expect(statSync(log).size).toBe(5 * 1024 ** 2);
  expect(statSync(log).ino).toBe(inode);
});

test("a theme sets only the colours it names, and a misspelt one is an error", () => {
  mkdirSync(join(home, ".config/keeper"), { recursive: true });
  writeFileSync(ctx.paths.config, '[theme]\ncursor = "#333333"\n');
  expect(loadConfig(ctx.paths).theme).toMatchObject({ cursor: "#333333", accent: "cyan", blocked: "" });
  writeFileSync(ctx.paths.config, '[theme]\ncursour = "#333333"\n');
  expect(() => loadConfig(ctx.paths)).toThrow("theme.cursour");
});

test("an older config's purgeHook still names the delete hook, and a plan from another version is refused", () => {
  mkdirSync(join(home, ".config/keeper"), { recursive: true });
  writeFileSync(ctx.paths.config, 'purgeHook = "/bin/true"\n');
  expect(loadConfig(ctx.paths).deleteHook).toBe("/bin/true");
  mkdirSync(join(ctx.paths.state, "plans"), { recursive: true });
  writeFileSync(join(ctx.paths.state, "plans", "old.json"), JSON.stringify({ id: "old", schemaVersion: 7 }));
  expect(() => readPlan(ctx.paths, "old")).toThrow("another keeper version");
});

test("a misspelt config key is an error, and configured roots replace the defaults", () => {
  mkdirSync(join(home, ".config/keeper"), { recursive: true });
  writeFileSync(ctx.paths.config, 'worktreeRoot = ["~/w"]\n');
  expect(() => loadConfig(ctx.paths)).toThrow("unknown keys");
  writeFileSync(ctx.paths.config, 'worktreeRoots = ["~/w"]\naurClones = ["/opt/aur"]\n');
  const { paths } = context(7, 90, ctx.paths);
  expect(paths.worktrees).toEqual([join(home, "w")]);
  expect(paths.aurClones).toEqual(["/opt/aur"]);
});

test("emptied transcript folders go too, and everything else stays", async () => {
  const session = join(home, ".claude/projects/p/s");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(home, ".claude/projects/keep"), "x");
  writeFileSync(join(session, "t.jsonl"), "x");
  writeFileSync(join(home, ".claude/projects/keep2"), "x");
  age(join(session, "t.jsonl"));
  const { findings } = await scan(ctx, ["transcripts"]);
  await applyPlan(await createPlan(ctx.paths, findings, 7), ctx);
  expect(existsSync(join(home, ".claude/projects/p"))).toBe(false);
  expect(existsSync(join(home, ".claude/projects/keep"))).toBe(true);
});

test("old Claude Code auto memory is never a transcript", async () => {
  const memory = join(home, ".claude/projects/q/memory");
  mkdirSync(memory, { recursive: true });
  for (const name of ["MEMORY.md", "rule.md"]) {
    writeFileSync(join(memory, name), "x");
    age(join(memory, name));
  }
  // Only a project's own memory folder is kept: a deeper folder of that name, or a file, is still a transcript.
  mkdirSync(join(home, ".claude/projects/q/s/memory"), { recursive: true });
  const transcripts = [
    ".claude/projects/q/s.jsonl",
    ".claude/projects/q/s/memory/t.jsonl",
    ".claude/projects/r/memory",
  ].map((path) => join(home, path));
  mkdirSync(join(home, ".claude/projects/r"), { recursive: true });
  for (const path of transcripts) {
    writeFileSync(path, "x");
    age(path);
  }
  const { findings } = await scan(ctx, ["transcripts"]);
  expect(findings.flatMap((finding) => finding.paths).sort()).toEqual(transcripts.sort());
  await applyPlan(await createPlan(ctx.paths, findings, 7), ctx);
  expect(existsSync(join(memory, "rule.md"))).toBe(true);
  expect(existsSync(join(memory, "MEMORY.md"))).toBe(true);
});

async function behindCheckout(name: string): Promise<{ main: string; other: string }> {
  await worktree(name);
  const main = join(home, `${name}-main`);
  await git(main, "remote", "set-head", "origin", "main");
  const other = join(home, `${name}-other`);
  await git(home, "clone", "-q", join(home, `${name}.git`), other);
  await git(other, "commit", "-qm", "upstream", "--allow-empty");
  await git(other, "push", "-q", "origin", "HEAD:main");
  return { main, other };
}

test("freshen fast-forwards a clean checkout and returns it from a pushed branch", async () => {
  const { main } = await behindCheckout("ff");
  await git(main, "checkout", "-q", "-b", "side");
  await git(main, "push", "-q", "-u", "origin", "side");
  expect(await freshen(main)).toContain("fast-forwarded 1");
  expect(await git(main, "branch", "--show-current")).toBe("main");
  expect(await git(main, "rev-parse", "HEAD")).toBe(await git(main, "rev-parse", "origin/main"));
});

test("freshen leaves modified files and unpushed commits alone", async () => {
  const { main } = await behindCheckout("guarded");
  writeFileSync(join(main, "file"), "changed");
  await freshen(main);
  expect(await git(main, "rev-parse", "HEAD")).not.toBe(await git(main, "rev-parse", "origin/main"));
  await git(main, "checkout", "--", "file");
  await git(main, "checkout", "-q", "-b", "local");
  await git(main, "commit", "-qm", "only here", "--allow-empty");
  await freshen(main);
  expect(await git(main, "branch", "--show-current")).toBe("local");
});

test("every keeper command the docs name exists in the CLI", async () => {
  const help = schema().help;
  for (const file of ["README.md", "skills/keeper/SKILL.md"]) {
    const text = readFileSync(join(import.meta.dir, "..", file), "utf8");
    for (const [, command] of text.matchAll(/`keeper ([a-z]+)/g)) expect(help).toContain(`keeper ${command}`);
  }
});

test("package caches: prunable ones always offered, cleared-whole ones not while small", async () => {
  mkdirSync(join(home, ".npm/_cacache"), { recursive: true });
  writeFileSync(join(home, ".npm/_cacache/blob"), "x");
  mkdirSync(join(home, ".bun/install/cache"), { recursive: true });
  writeFileSync(join(home, ".bun/install/cache/small"), "x");
  mkdirSync(join(home, ".local/share/pnpm/store"), { recursive: true });
  const { findings } = await scan(ctx, ["package-cache"]);
  const byTitle = Object.fromEntries(findings.map((finding) => [finding.title, finding]));
  expect(byTitle["npm cache"]).toBeUndefined();
  expect(byTitle["pnpm cache"]).toMatchObject({ action: "pnpm-prune", bytes: 0 });
  expect(byTitle["bun cache"]).toBeUndefined();
});

test("docker: dangling images and build cache are prunable, unused volumes are only reported", () => {
  const volume = (name: string, links: string, project?: string) => ({
    Name: name,
    Links: links,
    Size: "1.5GB",
    Labels: project ? `com.docker.compose.project=${project},com.docker.compose.volume=db` : "",
  });
  const findings = dockerFindings(
    {
      Images: [
        { Repository: "<none>", Containers: "0", Size: "200MB" },
        { Repository: "postgres", Containers: "1", Size: "400MB" },
      ],
      Volumes: [volume("a_db", "0", "app-wt1"), volume("b_db", "0", "app-wt2"), volume("live", "1", "app")],
    },
    2e9,
  );
  expect(findings.map((finding) => [finding.action, finding.risk])).toEqual([
    ["docker-image-prune", "low"],
    ["docker-builder-prune", "low"],
    ["report", "high"],
  ]);
  expect(findings[0]?.bytes).toBe(200e6);
  expect(findings[2]).toMatchObject({ title: "2 unused docker volumes", bytes: 3e9 });
  expect(findings[2]?.reason).toContain("app-wt1, app-wt2");
  expect(dockerFindings({ Images: null, Volumes: null }, 0)).toEqual([]);
});

test("health names each reason the nightly runs cannot be trusted, and nothing when they can", () => {
  const now = Date.parse("2026-11-10T12:00:00Z");
  const run = { at: "2026-11-10T00:30:00Z", summary: "ok" };
  expect(health("systemd", run, "success", now)).toEqual([]);
  expect(health("unavailable: Failed to connect to bus", run, undefined, now)).toEqual([
    "unavailable: Failed to connect to bus",
  ]);
  expect(health("none", run, undefined, now)).toEqual(["no schedule, so nothing runs nightly"]);
  expect(health("systemd", undefined, undefined, now)).toEqual(["no nightly run recorded yet"]);
  expect(health("systemd", { ...run, at: "2026-11-08T00:30:00Z" }, "success", now)).toEqual([
    "the last nightly run was 59 hours ago",
  ]);
  expect(health("systemd", { ...run, incomplete: true, warnings: ["docker: down"] }, "exit-code", now)).toEqual([
    "the last nightly run ended in exit-code",
    "the last nightly run could not apply everything",
    "the last nightly scan warned: docker: down",
  ]);
});

test("schedule status preserves cron fallback when systemd is unavailable", () => {
  const systemd = { code: 1, stdout: "", stderr: "Failed to connect to bus" };
  expect(scheduleFromResults(systemd, { stdout: "17 3 * * * keeper auto # keeper" })).toBe("cron");
  expect(scheduleFromResults(systemd, { stdout: "" })).toBe("unavailable: Failed to connect to bus");
});

test("a plan counts a worktree's own build output once, inside the worktree", async () => {
  const finding = (id: string, path: string, bytes: number): Finding => ({
    id,
    state: id,
    category: id === "tree" ? "worktree" : "build",
    title: id,
    paths: [path],
    packages: [],
    bytes,
    risk: "low",
    action: "delete",
    reason: "",
    blockers: [],
  });
  const tree = finding("tree", "/w/feature", 4);
  const output = finding("output", "/w/feature/node_modules", 3);
  const sibling = finding("sibling", "/w/feature-two", 1);
  const plan = await createPlan(ctx.paths, [output, tree, sibling], 7);
  expect(plan.findingIds).toEqual(["tree", "sibling"]);
  expect(plan.bytes).toBe(5);
});

test("a bulk plan never takes apps or personal files, whatever the risk ceiling", () => {
  const finding = (id: string, category: Finding["category"], risk: Finding["risk"]): Finding => ({
    id,
    state: id,
    category,
    title: id,
    paths: [`/${id}`],
    packages: [],
    bytes: 1,
    risk,
    action: category === "apps" ? "remove-packages" : "delete",
    reason: "",
    blockers: [],
    ...(category === "apps" || category === "large" || category === "duplicates" ? { explicit: true as const } : {}),
  });
  const chosen = bulkPlan(
    [
      finding("orphan", "orphans", "medium"),
      finding("app", "apps", "medium"),
      finding("large", "large", "low"),
      finding("duplicate", "duplicates", "medium"),
      finding("low", "agent", "low"),
    ],
    "medium",
  );
  expect(chosen.map((item) => item.id)).toEqual(["orphan", "low"]);
  expect(schema().explicit).toContain("keeper plan");
});

/** A worktree left behind by a finished PR: a local commit, a tracked edit, a staged file and an untracked one. */
async function leftovers(name: string): Promise<{ path: string; head: string }> {
  const path = await worktree(name);
  writeFileSync(join(path, "work"), "committed");
  await git(path, "add", ".");
  await git(path, "commit", "-qm", "work");
  const head = await git(path, "rev-parse", "HEAD");
  writeFileSync(join(path, "file"), "edited after merge");
  writeFileSync(join(path, "staged"), "staged\0binary");
  await git(path, "add", "staged");
  writeFileSync(join(path, "stray"), "untracked");
  mkdirSync(join(path, "target"));
  writeFileSync(join(path, "target/out"), "ignored build output");
  for (const file of ["file", "staged", "stray"]) age(join(path, file));
  age(path);
  ageHead(`${name}-main`);
  return { path, head };
}

test("a merged worktree with leftovers is archived, then removed, and the archive restores it", async () => {
  const { path, head } = await leftovers("merged-dirty");
  const merged = { ...ctx, pullRequests: pull("MERGED", head, "b-merged-dirty") };
  const report = await scan(merged, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "low", archive: true, blockers: [] });
  const outcome = await applyPlan(await createPlan(ctx.paths, report.findings, 7), merged);
  expect(outcome.failed).toEqual([]);
  expect(existsSync(path)).toBe(false);
  const archive = outcome.deleted[0]?.archive as string;
  expect(archive).toBe(join(ctx.paths.archive, "merged-dirty-main_merged-dirty"));
  expect(readFileSync(join(archive, "branch"), "utf8")).toBe(`b-merged-dirty\n${head}\n`);
  expect(readFileSync(join(ctx.paths.state, "audit.jsonl"), "utf8")).toContain(archive);

  // Restore into a fresh clone of the remote: the commit, the tracked edit and the staged and untracked files.
  const restored = join(home, "restored");
  await git(home, "clone", "-q", join(home, "merged-dirty.git"), restored);
  await git(restored, "bundle", "verify", join(archive, "unpushed.bundle"));
  await git(restored, "fetch", "-q", join(archive, "unpushed.bundle"), "HEAD");
  await git(restored, "checkout", "-q", "FETCH_HEAD");
  expect(await git(restored, "rev-parse", "HEAD")).toBe(head);
  await git(restored, "apply", join(archive, "uncommitted.patch"));
  await run(["tar", "-xzf", join(archive, "untracked.tgz"), "-C", restored]);
  expect(readFileSync(join(restored, "file"), "utf8")).toBe("edited after merge");
  expect(readFileSync(join(restored, "staged"), "utf8")).toBe("staged\0binary");
  expect(readFileSync(join(restored, "stray"), "utf8")).toBe("untracked");
  expect(existsSync(join(restored, "target"))).toBe(false);
});

test("a merged worktree with leftovers waits out the idle window", async () => {
  const { path, head } = await leftovers("merged-fresh");
  const merged = { ...ctx, pullRequests: pull("MERGED", head, "b-merged-fresh") };
  utimesSync(path, new Date(), new Date());
  expect((await scan(merged, ["worktree"])).findings[0]?.blockers.join()).toContain("touched");
  // An edit to an existing file moves no directory time, so the files themselves are what show the checkout is in use.
  age(path);
  writeFileSync(join(path, "file"), "edited just now");
  expect((await scan(merged, ["worktree"])).findings[0]?.blockers.join()).toContain("touched");
});

test("a worktree whose PR closed with unpushed commits is archived at medium risk", async () => {
  const path = await worktree("closed");
  await commitLocally(path);
  const head = await git(path, "rev-parse", "HEAD");
  age(path);
  ageHead("closed-main");
  const closed = { ...ctx, pullRequests: pull("CLOSED", head, "b-closed") };
  const report = await scan(closed, ["worktree"]);
  expect(report.findings[0]).toMatchObject({ risk: "medium", archive: true, blockers: [] });
  expect(bulkPlan(report.findings, "low")).toEqual([]);
  const outcome = await applyPlan(await createPlan(ctx.paths, report.findings, 7), closed);
  const archive = outcome.deleted[0]?.archive as string;
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(archive, "uncommitted.patch"))).toBe(false);
  await git(home, "clone", "-q", join(home, "closed.git"), join(home, "restored"));
  await git(join(home, "restored"), "bundle", "verify", join(archive, "unpushed.bundle"));
  expect(await git(home, "bundle", "list-heads", join(archive, "unpushed.bundle"))).toContain(head);
});

test("a new branch under a closed PR's reused name is blocked, not archived", async () => {
  const path = await worktree("reused");
  await commitLocally(path);
  age(path);
  ageHead("reused-main");
  const report = await scan({ ...ctx, pullRequests: pull("CLOSED", "0".repeat(40), "b-reused") }, ["worktree"]);
  expect(report.findings[0]?.archive).toBeUndefined();
  expect(report.findings[0]?.blockers.join()).toContain("on no remote");
});

test("untracked files past the archive cap stop the removal and leave the worktree", async () => {
  const { path, head } = await leftovers("huge");
  writeFileSync(join(path, "big"), "");
  truncateSync(join(path, "big"), archive.archiveCapBytes + 1);
  age(join(path, "big"));
  age(path);
  const small = { ...ctx, pullRequests: pull("MERGED", head, "b-huge") };
  const report = await scan(small, ["worktree"]);
  const finding = { ...(report.findings[0] as Finding) };
  expect(finding.archive).toBe(true);
  const outcome = await applyPlan(await createPlan(ctx.paths, [finding], 7), small);
  expect(outcome.failed[0]?.error).toContain("too large to archive");
  expect(existsSync(path)).toBe(true);
  expect(existsSync(ctx.paths.archive) ? readdirSync(ctx.paths.archive) : []).toEqual([]);
});

test("archives of same-named worktrees never share a folder", () => {
  const root = join(home, "archives");
  const taken: string[] = [];
  for (let i = 0; i < 3; i++) {
    const dest = archive.archiveDir(root, "/w/same", "/r/repo/.git", 5);
    mkdirSync(dest, { recursive: true });
    taken.push(dest);
  }
  expect(new Set(taken).size).toBe(3);
});

test("a worktree holding a submodule is not archived", async () => {
  const { path, head } = await leftovers("sub");
  const sub = await worktree("sub-lib");
  await git(path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "lib");
  await git(path, "commit", "-qm", "add lib");
  const dest = join(home, "sub-archive");
  await expect(archive.archiveWorktree(path, dest, "b-sub", head)).rejects.toThrow("submodules");
  expect(existsSync(dest)).toBe(false);
});

test("a held worktree is never archived or removed", async () => {
  const { path, head } = await leftovers("held");
  const held = { ...ctx, pullRequests: pull("MERGED", head, "b-held") };
  writeLedger(ctx.paths, {
    holds: [{ path, until: "2099-01-01T00:00:00Z", reason: "mine", actor: "me", at: new Date().toISOString() }],
    claims: [],
  });
  const finding = withHolds(held, (await scan(held, ["worktree"])).findings)[0] as Finding;
  expect(finding.blockers.join()).toContain("held by me");
  const outcome = await applyPlan(await createPlan(ctx.paths, [finding], 7), held);
  expect(outcome.applied).toEqual([]);
  expect(existsSync(path)).toBe(true);
  expect(existsSync(ctx.paths.archive)).toBe(false);
});

test("a worktree a process works in is neither archived nor removed", async () => {
  const { path, head } = await leftovers("busy");
  const busy = { ...ctx, pullRequests: pull("MERGED", head, "b-busy") };
  const report = await scan(busy, ["worktree"]);
  expect(report.findings[0]?.blockers).toEqual([]);
  const child = Bun.spawn(["sleep", "30"], { cwd: path, stdout: "ignore", stderr: "ignore" });
  try {
    for (let i = 0; i < 40 && !holders(path, liveFiles()); i++) await Bun.sleep(25);
    const outcome = await applyPlan(await createPlan(ctx.paths, report.findings, 7), busy);
    expect(outcome.applied).toEqual([]);
    expect(outcome.failed[0]?.error).toContain("a running process works in");
    expect(existsSync(join(path, "stray"))).toBe(true);
    expect(existsSync(ctx.paths.archive)).toBe(false);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("a failing delete hook leaves the worktree and no archive behind", async () => {
  const { path, head } = await leftovers("hooked");
  const hook = join(home, "hook");
  writeFileSync(hook, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const hooked = {
    ...ctx,
    config: { ...ctx.config, deleteHook: hook },
    pullRequests: pull("MERGED", head, "b-hooked"),
  };
  const report = await scan(hooked, ["worktree"]);
  const outcome = await applyPlan(await createPlan(ctx.paths, report.findings, 7), hooked);
  expect(outcome.failed[0]?.error).toContain("delete hook");
  expect(existsSync(path)).toBe(true);
  expect(readdirSync(ctx.paths.archive)).toEqual([]);
});

test("archives are deleted once they are older than archiveDays, and nothing else is", () => {
  const stale = join(ctx.paths.archive, "repo_old");
  const fresh = join(ctx.paths.archive, "repo_new");
  for (const dir of [stale, fresh]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(ctx.paths.archive, "stray-file"), "x");
  age(stale);
  expect(expireArchives(ctx.paths.archive, 7, Date.now())).toEqual([stale]);
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(join(ctx.paths.archive, "stray-file"))).toBe(true);
  expect(expireArchives(join(home, "no-such-dir"), 7, Date.now())).toEqual([]);
});
