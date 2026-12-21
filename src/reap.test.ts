import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { holdEnd, liveHolds, readAudit, writeLedger } from "./ledger";
import { paneScope, type ReapReport, reap } from "./reap";
import { type Config, defaultConfig } from "./scanners";
import { defaultPaths, type Paths, run } from "./system";
import { units } from "./timer";

const config: Config = { ...defaultConfig, reapGraceMinutes: 0 };
const none = /^$/;
let home: string;
let paths: Paths;
let socket: string;
const cgroups: string[] = [];
const containers: string[] = [];

function attempt<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "keeper-reap-"));
  mkdirSync(join(home, ".worktrees"));
  paths = defaultPaths(home, {});
  paths.state = join(home, "state");
  socket = `keeper-reap-${process.pid}-${Date.now()}`;
});

afterEach(async () => {
  await run(["tmux", "-L", socket, "kill-server"]);
  // Whatever a test left running in the scopes tmux made for it.
  for (const cgroup of cgroups.splice(0))
    for (const pid of (attempt(() => readFileSync(`/sys/fs/cgroup${cgroup}/cgroup.procs`, "utf8")) ?? "")
      .split("\n")
      .filter(Boolean))
      attempt(() => process.kill(Number(pid), "SIGKILL"));
  for (const name of containers.splice(0)) await run(["docker", "rm", "-f", name]);
  rmSync(home, { recursive: true, force: true });
});

/** Whether tmux here puts panes in `tmux-spawn-*.scope` units, which is what the reaper looks at. */
async function paneScopes(): Promise<boolean> {
  // The scope must outlive its shell, as it does under a systemd user manager; a bare runner's does not.
  const made = await pane("setsid sleep 5 >/dev/null 2>&1 & sleep 1");
  await Bun.sleep(1500);
  const left = made ? (attempt(() => readFileSync(`/sys/fs/cgroup${cgroups.at(-1)}/cgroup.procs`, "utf8")) ?? "") : "";
  await run(["tmux", "-L", socket, "kill-server"]);
  return left.trim() !== "";
}

/** Starts a pane running `script` in a real tmux server and returns the pane scope's cgroup name. */
async function pane(script: string, cwd = home): Promise<string | undefined> {
  const started = await run([
    "tmux",
    "-L",
    socket,
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-c",
    cwd,
    "sh",
    "-c",
    script,
  ]);
  if (started.code !== 0) return undefined;
  await Bun.sleep(300);
  const pid = Number((await run(["tmux", "-L", socket, "display", "-p", "#{pane_pid}"])).stdout);
  const cgroup = pid ? (readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().split(":")[2] ?? "") : "";
  if (!/tmux-spawn-[^/]+\.scope$/.test(cgroup)) return undefined;
  cgroups.push(cgroup);
  return basename(cgroup);
}

const scopeOf = (name: string) => new RegExp(`${name.replace(/\./g, "\\.")}$`);
const reaped = (report: ReapReport) => report.reaped.map((item) => item.target);
const spared = (report: ReapReport) => report.spared.map((item) => item.target);
const available = await paneScopes();
const live = available ? test : test.skip;

/** A pane whose shell has exited, leaving a session-leader `sleep` that nothing owns. */
const abandoned = "setsid sleep 600 >/dev/null 2>&1 & sleep 1";

live("a scope whose pane is still open is never reaped", async () => {
  const scope = await pane("sleep 600");
  expect(scope).toBeDefined();
  const report = await reap(paths, config, { dryRun: true, scopes: scopeOf(scope as string), docker: false });
  expect(reaped(report)).toEqual([]);
  expect(spared(report)).toEqual([]);
});

live("a scope the pane left behind is reaped, and the proof is logged", async () => {
  const scope = await pane(abandoned);
  expect(scope).toBeDefined();
  await Bun.sleep(1500); // the pane's shell exits after a second, leaving the sleeper reparented
  const only = scopeOf(scope as string);
  const dry = await reap(paths, config, { dryRun: true, scopes: only, docker: false });
  expect(reaped(dry)).toEqual([scope as string]);
  const pid = dry.reaped[0]?.pids[0] as number;
  expect(() => process.kill(pid, 0)).not.toThrow(); // a dry run kills nothing
  const report = await reap(paths, config, { dryRun: false, scopes: only, docker: false });
  expect(reaped(report)).toEqual([scope as string]);
  expect(await Promise.race([Bun.sleep(3000).then(() => "alive"), waitGone(pid)])).toBe("gone");
  const entry = readAudit(paths, 5).at(-1) as { event: string; proof: string; target: string };
  expect(entry).toMatchObject({ event: "reap", target: scope });
  expect(entry.proof).toContain("reparented to init or the user manager");
});

async function waitGone(pid: number): Promise<string> {
  for (;;) {
    try {
      const state = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (state[state.lastIndexOf(")") + 2] === "Z") return "gone";
    } catch {
      return "gone";
    }
    await Bun.sleep(100);
  }
}

live("a scope a live session still works beside is spared even though its shell is gone", async () => {
  const tree = join(home, ".worktrees", "repo", "feature");
  const cwd = join(tree, "tools", "e2e");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(tree, ".git"), "gitdir: /elsewhere\n");
  const scope = await pane(abandoned, cwd);
  expect(scope).toBeDefined();
  const worker = Bun.spawn(["sleep", "600"], { cwd: tree, stdout: "ignore", stderr: "ignore" });
  try {
    await Bun.sleep(1500);
    const report = await reap(paths, config, { dryRun: true, scopes: scopeOf(scope as string), docker: false });
    expect(reaped(report)).toEqual([]);
    expect(spared(report)).toEqual([scope as string]);
    expect(report.spared[0]?.reason).toContain("is working in");
    expect(report.spared[0]?.reason).toContain("sleep");
  } finally {
    worker.kill();
    await worker.exited;
  }
});

live("a worktree scope no live process works in is still reaped", async () => {
  const tree = join(home, ".worktrees", "repo", "idle");
  const cwd = join(tree, "tools", "e2e");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(tree, ".git"), "gitdir: /elsewhere\n");
  const scope = await pane(abandoned, cwd);
  expect(scope).toBeDefined();
  await Bun.sleep(1500);
  const report = await reap(paths, config, { dryRun: true, scopes: scopeOf(scope as string), docker: false });
  expect(reaped(report)).toEqual([scope as string]);
});

live("the grace period spares a scope that was only just left", async () => {
  const scope = await pane(abandoned);
  await Bun.sleep(1500);
  const report = await reap(
    paths,
    { ...config, reapGraceMinutes: 10 },
    { dryRun: true, scopes: scopeOf(scope as string), docker: false },
  );
  expect(reaped(report)).toEqual([]);
  expect(report.spared[0]?.reason).toContain("grace");
});

live("a hold on the directory a scope runs in exempts it", async () => {
  const project = join(home, "project");
  mkdirSync(project);
  const scope = await pane(abandoned, project);
  await Bun.sleep(1500);
  writeLedger(paths, {
    holds: [
      {
        path: project,
        until: "2099-01-01T00:00:00Z",
        reason: "keep the server",
        actor: "a",
        at: new Date().toISOString(),
      },
    ],
    claims: [],
  });
  const report = await reap(paths, config, { dryRun: true, scopes: scopeOf(scope as string), docker: false });
  expect(reaped(report)).toEqual([]);
  expect(report.spared[0]?.reason).toContain("keep the server");
});

live("a scope holding an agent session is live even though it was reparented", async () => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  copyFileSync("/usr/bin/sleep", join(bin, "claude"));
  const scope = await pane(`setsid ${bin}/claude 600 >/dev/null 2>&1 & sleep 1`);
  expect(scope).toBeDefined();
  await Bun.sleep(1500);
  const report = await reap(paths, config, { dryRun: true, scopes: scopeOf(scope as string), docker: false });
  expect(reaped(report)).toEqual([]);
  expect(spared(report)).toEqual([]);
});

const image = (await run(["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"])).stdout
  .split("\n")
  .find((name) => name.startsWith("redis:"));
const compose = image ? test : test.skip;

async function stack(name: string, workingDir: string): Promise<string> {
  const started = await run([
    "docker",
    "run",
    "-d",
    "--name",
    name,
    "--label",
    `com.docker.compose.project=${name}`,
    "--label",
    `com.docker.compose.project.working_dir=${workingDir}`,
    image as string,
  ]);
  expect(started.code).toBe(0);
  containers.push(name);
  return name;
}

const running = async (name: string) =>
  (await run(["docker", "inspect", "-f", "{{.State.Running}}", name])).stdout === "true";

compose("a compose stack in a worktree nothing works in is stopped, not removed", async () => {
  const dir = join(home, ".worktrees", "repo", "feature");
  mkdirSync(dir, { recursive: true });
  const name = await stack(`keeper-reap-${process.pid}-a`, dir);
  const dry = await reap(paths, config, { dryRun: true, scopes: none });
  expect(reaped(dry)).toEqual([`compose ${name}`]);
  expect(await running(name)).toBe(true);
  const report = await reap(paths, config, { dryRun: false, scopes: none });
  expect(reaped(report)).toEqual([`compose ${name}`]);
  expect(await running(name)).toBe(false);
  expect((await run(["docker", "inspect", "-f", "{{.Name}}", name])).code).toBe(0);
  expect(readAudit(paths, 5).at(-1)).toMatchObject({ event: "reap", kind: "compose", target: `compose ${name}` });
});

compose(
  "a compose stack is left alone while a process works in its tree, while held, or outside worktrees",
  async () => {
    const busy = join(home, ".worktrees", "repo", "busy");
    const held = join(home, ".worktrees", "repo", "held");
    mkdirSync(busy, { recursive: true });
    mkdirSync(held, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "keeper-reap-outside-"));
    const names = [
      await stack(`keeper-reap-${process.pid}-busy`, busy),
      await stack(`keeper-reap-${process.pid}-held`, held),
      await stack(`keeper-reap-${process.pid}-out`, outside),
    ];
    const worker = Bun.spawn(["sleep", "600"], { cwd: join(busy), stdout: "ignore", stderr: "ignore" });
    writeLedger(paths, {
      holds: [{ path: held, until: "2099-01-01T00:00:00Z", reason: "mine", actor: "a", at: new Date().toISOString() }],
      claims: [],
    });
    try {
      const report = await reap(paths, config, { dryRun: true, scopes: none });
      expect(reaped(report)).toEqual([]);
      expect(spared(report).sort()).toEqual([`compose ${names[0]}`, `compose ${names[1]}`].sort());
    } finally {
      worker.kill();
      rmSync(outside, { recursive: true, force: true });
    }
  },
);

test("a machine with nothing to reap says so", async () => {
  writeFileSync(join(home, "x"), "");
  const report = await reap(paths, config, { dryRun: true, scopes: none, docker: false });
  expect(report.summary).toBe("Nothing to reap.");
});

test("the reaper has its own ten minute timer and a service capped to half a CPU", () => {
  const all = units(["/bin/keeper"], paths, "/usr/bin");
  expect(all["keeper-reap.timer"]).toContain("OnUnitActiveSec=10min");
  expect(all["keeper-reap.service"]).toContain('"/bin/keeper" "reap"');
  expect(all["keeper-reap.service"]).toContain("\nCPUQuota=50%\n");
});

live(
  "a process that ignores SIGTERM is killed after the grace, and the log names the signal",
  async () => {
    const scope = await pane(`setsid sh -c 'trap "" TERM; while :; do sleep 1; done' >/dev/null 2>&1 & sleep 1`);
    expect(scope).toBeDefined();
    await Bun.sleep(1500);
    const report = await reap(paths, config, { dryRun: false, scopes: scopeOf(scope as string), docker: false });
    expect(reaped(report)).toEqual([scope as string]);
    const entry = readAudit(paths, 5).at(-1) as { signals: Record<string, string> };
    expect(Object.values(entry.signals)).toContain("SIGKILL");
    const pid = report.reaped[0]?.pids[0] as number;
    expect(await waitGone(pid)).toBe("gone");
  },
  20_000,
);

test("a keep-running hold outlives the one day limit and exempts a scope", () => {
  const at = new Date(Date.now() - 30 * 86_400_000).toISOString();
  writeLedger(paths, {
    holds: [
      { path: home, until: "9999-12-31T00:00:00.000Z", reason: "demo server", actor: "a", at, keepRunning: true },
      { path: join(home, "x"), until: "9999-12-31T00:00:00.000Z", reason: "plain", actor: "a", at },
    ],
    claims: [],
  });
  expect(liveHolds(paths, Date.now()).map((hold) => hold.reason)).toEqual(["demo server"]);
  expect(holdEnd({ path: home, until: "", reason: "", actor: "", keepRunning: true })).toBe(Number.POSITIVE_INFINITY);
});

test("the session bus is a user-manager service, so it can never be a pane scope", async () => {
  expect(paneScope.test("/user.slice/user-1000.slice/user@1000.service/session.slice/dbus-broker.service")).toBe(false);
  // The real bus on this machine, when there is one, is read from /proc rather than assumed.
  const broker = (await run(["pgrep", "-u", String(process.getuid?.()), "-x", "dbus-broker"])).stdout.split("\n")[0];
  if (broker) {
    const cgroup = readFileSync(`/proc/${broker}/cgroup`, "utf8").trim().split(":")[2] ?? "";
    expect(paneScope.test(cgroup)).toBe(false);
  }
  // And a real run on the default scopes only ever names pane scopes.
  const report = await reap(paths, config, { dryRun: true, docker: false });
  for (const item of report.reaped) expect(item.target).toMatch(/^tmux-spawn-.*\.scope$/);
});
