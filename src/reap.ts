import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { audit, type Hold, liveHolds } from "./ledger";
import { stop } from "./ops";
import type { Config } from "./scanners";
import { type Paths, run, scratchRoots } from "./system";
import { count } from "./types";

/** The unit a tmux server puts each pane's process tree in, and the only place `keeper reap` looks for process orphans. */
export const paneScope = /\/tmux-spawn-[^/]+\.scope$/;

/** How long `docker` gets to list, inspect or stop, so a wedged daemon cannot hold the timer. */
const dockerMs = 120_000;
const clockTicks = 100;
const killRounds = 3;

export interface Proc {
  pid: number;
  ppid: number;
  /** The kernel's name for it: "tmux: server" for a tmux server. */
  comm: string;
  /** Program name from argv[0], so a script run through an interpreter still reads as itself. */
  name: string;
  command: string;
  cgroup: string;
  /** Seconds since it started. */
  age: number;
  cwd?: string;
}

/** One thing reaped, or in a dry run, that would be. `proof` says why its owner is gone. */
export interface Reaped {
  kind: "scope" | "compose";
  target: string;
  title: string;
  proof: string;
  pids: number[];
  containers: string[];
  /** RAM and swap, in bytes, held by the processes. 0 for a compose stack. */
  memory: number;
  /** For a compose stack: the checkout whose use keeps it running. */
  tree?: string;
}

export interface Spared {
  kind: Reaped["kind"];
  target: string;
  reason: string;
}

export interface ReapReport {
  dryRun: boolean;
  reaped: Reaped[];
  spared: Spared[];
  warnings: string[];
  summary: string;
}

export interface ReapOptions {
  dryRun: boolean;
  /** Which cgroups count as pane scopes. Defaults to tmux's own naming. */
  scopes?: RegExp;
  /** Skip Docker entirely. */
  docker?: boolean;
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** Every process of this user, from `/proc` alone: no `ps`, no sampling sleep. */
export function readProcesses(): Proc[] {
  const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
  const me = process.getuid?.() ?? -1;
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      const pid = Number(name);
      try {
        if (lstatSync(`/proc/${pid}`).uid !== me) return [];
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const close = stat.lastIndexOf(")");
        const comm = stat.slice(stat.indexOf("(") + 1, close);
        const fields = stat.slice(close + 2).split(" ");
        if (fields[0] === "Z") return []; // exited, only waiting to be collected
        const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim() || `[${comm}]`;
        const cgroup = readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().split("\n").at(-1)?.split(":")[2] ?? "";
        return [
          {
            pid,
            ppid: Number(fields[1]),
            comm,
            name: basename(command.split(" ")[0] ?? comm),
            command,
            cgroup,
            age: uptime - Number(fields[19]) / clockTicks,
            cwd: attempt(() => readlinkSync(`/proc/${pid}/cwd`)),
          },
        ];
      } catch {
        return []; // it exited while being read
      }
    });
}

function within(path: string | undefined, root: string): boolean {
  return path !== undefined && (path === root || path.startsWith(`${root}/`));
}

function heldBy(holds: readonly Hold[], paths: readonly (string | undefined)[]): Hold | undefined {
  return holds.find((hold) => paths.some((path) => within(path, hold.path)));
}

function holdReason(hold: Hold): string {
  return `held by ${hold.actor} until ${hold.until}: ${hold.reason}`;
}

const hours = (seconds: number) => `${Math.max(1, Math.round(seconds / 3600))} h`;

/** The processes of the caller and everything above it: a reap run from inside a session never stops that session. */
function callerChain(byPid: ReadonlyMap<number, Proc>): Set<number> {
  const chain = new Set<number>([process.pid]);
  for (let at = byPid.get(process.ppid); at && !chain.has(at.pid); at = byPid.get(at.ppid)) chain.add(at.pid);
  return chain;
}

/** Each running Claude Code session's id and pid, from the record it keeps in `~/.claude/sessions/<pid>.json`. */
function claudeSessions(home: string, procs: readonly Proc[], agents: ReadonlySet<string>): Map<string, number> {
  const sessions = new Map<string, number>();
  for (const { pid, name, comm } of procs) {
    // A record outlives a killed session, and its pid can be reused by another program.
    if (!agents.has(name) && !agents.has(comm)) continue;
    const record = attempt(() => JSON.parse(readFileSync(join(home, ".claude", "sessions", `${pid}.json`), "utf8")));
    if (typeof record?.sessionId === "string") sessions.set(record.sessionId, pid);
  }
  return sessions;
}

/** The Claude Code session that started a process: every child inherits its id. */
function sessionOf(pid: number): string | undefined {
  const environ = attempt(() => readFileSync(`/proc/${pid}/environ`, "utf8")) ?? "";
  return /(?:^|\0)CLAUDE_CODE_SESSION_ID=([^\0]+)/.exec(environ)?.[1];
}

interface Verdict {
  reaped: Reaped[];
  spared: Spared[];
}

/**
 * A pane scope is an orphan when the session that spawned it is provably gone: no member hangs from a tmux server (a
 * live pane), no member is an agent harness, and every member's parent is init, the user manager or another member,
 * which is what a process is left with once its pane or agent has died. A display or app can also outlive its pane while
 * the Claude session that started it runs on in another one, so a member that inherited a live session's id spares the
 * scope. Age is only the grace for a scope whose every process is new; a loop that keeps respawning a child is judged by its oldest process.
 */
function orphanScopes(
  procs: readonly Proc[],
  config: Config,
  holds: readonly Hold[],
  scopes: RegExp,
  home: string,
  memory: (pid: number) => number,
): Verdict {
  const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
  const caller = callerChain(byPid);
  const agents = new Set(config.reapAgents);
  const sessions = claudeSessions(home, procs, agents);
  const groups = new Map<string, Proc[]>();
  for (const proc of procs)
    if (scopes.test(proc.cgroup)) groups.set(proc.cgroup, [...(groups.get(proc.cgroup) ?? []), proc]);
  const verdict: Verdict = { reaped: [], spared: [] };
  for (const [cgroup, members] of groups) {
    const pids = new Set(members.map((member) => member.pid));
    const scope = basename(cgroup);
    const live = members.some(
      (member) =>
        caller.has(member.pid) ||
        agents.has(member.name) ||
        agents.has(member.comm) ||
        byPid.get(member.ppid)?.comm.startsWith("tmux") ||
        !(member.ppid === 1 || pids.has(member.ppid) || byPid.get(member.ppid)?.comm === "systemd"),
    );
    if (live) continue;
    const owner = members.map((member) => sessions.get(sessionOf(member.pid) ?? "")).find((pid) => pid !== undefined);
    if (owner !== undefined) {
      verdict.spared.push({
        kind: "scope",
        target: scope,
        reason: `its Claude session (pid ${owner}) is still running`,
      });
      continue;
    }
    const oldest = Math.max(...members.map((member) => member.age));
    const hold = heldBy(
      holds,
      members.map((member) => member.cwd),
    );
    if (hold) verdict.spared.push({ kind: "scope", target: scope, reason: holdReason(hold) });
    else if (oldest < config.reapGraceMinutes * 60)
      verdict.spared.push({
        kind: "scope",
        target: scope,
        reason: `its oldest process is ${Math.round(oldest / 60)} min old, inside the ${config.reapGraceMinutes} min grace`,
      });
    else {
      const cwd = members.find((member) => member.cwd)?.cwd;
      const names = [...new Set(members.map((member) => member.name))].slice(0, 4).join(", ");
      verdict.reaped.push({
        kind: "scope",
        target: scope,
        title: `${members.length === 1 ? "1 process" : `${members.length} processes`} (${names})`,
        proof: `no tmux pane or agent session is left in ${scope}: every one of its ${members.length} processes was reparented to init or the user manager, the oldest ${hours(oldest)} ago${cwd ? `, last in ${cwd}` : ""}`,
        pids: members.map((member) => member.pid),
        containers: [],
        memory: members.reduce((sum, member) => sum + memory(member.pid), 0),
      });
    }
  }
  return verdict;
}

/** RSS and swap in bytes, read only for processes about to be reported. */
function heldMemory(pid: number): number {
  const status = attempt(() => readFileSync(`/proc/${pid}/status`, "utf8")) ?? "";
  const kib = (field: string) => Number(new RegExp(`^${field}:\\s+(\\d+) kB`, "m").exec(status)?.[1] ?? 0) * 1024;
  return kib("VmRSS") + kib("VmSwap");
}

interface Container {
  id: string;
  project: string;
  workingDir: string;
  startedAt: number;
}

/** Running compose containers with a working directory, from one `docker ps` and one `docker inspect`. */
async function composeContainers(warnings: string[]): Promise<Container[]> {
  if (!Bun.which("docker")) return [];
  const listed = await run(["docker", "ps", "-q"], undefined, dockerMs);
  if (listed.code !== 0) {
    warnings.push(`docker ps failed, so no compose stack was judged: ${listed.stderr}`);
    return [];
  }
  const ids = listed.stdout.split("\n").filter(Boolean);
  if (!ids.length) return [];
  const format = [
    "{{.Id}}",
    "{{.State.StartedAt}}",
    '{{index .Config.Labels "com.docker.compose.project"}}',
    '{{index .Config.Labels "com.docker.compose.project.working_dir"}}',
  ].join('{{"\\t"}}');
  const inspected = await run(["docker", "inspect", "--format", format, ...ids], undefined, dockerMs);
  if (inspected.code !== 0) {
    warnings.push(`docker inspect failed, so no compose stack was judged: ${inspected.stderr}`);
    return [];
  }
  return inspected.stdout.split("\n").flatMap((line) => {
    const [id = "", startedAt = "", project = "", workingDir = ""] = line.split("\t");
    return project && workingDir ? [{ id, project, workingDir, startedAt: Date.parse(startedAt) }] : [];
  });
}

/**
 * A compose stack whose working directory is a worktree or scratch checkout, and that no process of this user has its
 * working directory in: nothing is using that tree any more, so nothing wants its containers. They are stopped, never
 * removed, so `docker start` brings them back with their volumes.
 */
/** The checkout or scratch directory a compose file lives in: the nearest ancestor inside `root` holding a `.git`. */
function treeRoot(workingDir: string, root: string): string {
  for (let dir = workingDir; within(dir, root) && dir !== root; dir = dirname(dir))
    if (existsSync(join(dir, ".git"))) return dir;
  return workingDir;
}

function orphanStacks(
  containers: readonly Container[],
  roots: readonly string[],
  busy: readonly Proc[],
  holds: readonly Hold[],
  graceMinutes: number,
  now: number,
): Verdict {
  const stacks = new Map<string, Container[]>();
  for (const container of containers)
    if (roots.some((root) => within(container.workingDir, root)))
      stacks.set(`${container.project}\0${container.workingDir}`, [
        ...(stacks.get(`${container.project}\0${container.workingDir}`) ?? []),
        container,
      ]);
  const verdict: Verdict = { reaped: [], spared: [] };
  for (const [key, members] of stacks) {
    const [project = "", workingDir = ""] = key.split("\0");
    const target = `compose ${project}`;
    const tree = treeRoot(workingDir, roots.find((root) => within(workingDir, root)) ?? workingDir);
    const user = busy.find((proc) => within(proc.cwd, tree));
    const hold = holds.find((item) => within(tree, item.path) || within(item.path, tree));
    const startedMinutes = (now - Math.max(...members.map((member) => member.startedAt))) / 60_000;
    if (user)
      verdict.spared.push({
        kind: "compose",
        target,
        reason: `${user.name} (pid ${user.pid}) is working in ${tree}`,
      });
    else if (hold) verdict.spared.push({ kind: "compose", target, reason: holdReason(hold) });
    else if (startedMinutes < graceMinutes)
      verdict.spared.push({
        kind: "compose",
        target,
        reason: `started ${Math.round(startedMinutes)} min ago, inside the ${graceMinutes} min grace`,
      });
    else
      verdict.reaped.push({
        kind: "compose",
        target,
        title: `${count(members.length, "container")} of compose project ${project}`,
        proof: `compose project ${project} runs from ${workingDir}, a worktree or scratch path, and no process has its working directory in ${tree}`,
        pids: [],
        containers: members.map((member) => member.id),
        memory: 0,
        tree,
      });
  }
  return verdict;
}

/**
 * SIGTERM every member, then SIGKILL what ignores it, re-reading the scope's own cgroup so a respawning loop cannot
 * outlive it. Returns the signal that ended each pid.
 */
async function stopScope(item: Reaped, cgroup: string): Promise<Record<number, string>> {
  const signals: Record<number, string> = {};
  const end = async (pid: number) => {
    const signal = await stop(pid);
    if (signal && signals[pid] !== "SIGKILL") signals[pid] = signal;
  };
  await Promise.all(item.pids.map(end));
  const procsFile = `/sys/fs/cgroup${cgroup}/cgroup.procs`;
  for (let round = 0; round < killRounds; round++) {
    const left = (attempt(() => readFileSync(procsFile, "utf8")) ?? "").split("\n").filter(Boolean).map(Number);
    if (!left.length) break;
    await Promise.all(left.map(end));
  }
  return signals;
}

/**
 * Stops what a dead agent session or pane left behind and what no live work uses. It reads `/proc` and asks Docker
 * about containers, and it runs no git, network or disk walk, so it is cheap enough for a ten minute timer.
 */
export async function reap(paths: Paths, config: Config, options: ReapOptions): Promise<ReapReport> {
  const now = Date.now();
  const warnings: string[] = [];
  const scopes = options.scopes ?? paneScope;
  const procs = readProcesses();
  const holds = liveHolds(paths, now);
  const found = orphanScopes(procs, config, holds, scopes, paths.home, heldMemory);
  const dead = new Set(found.reaped.flatMap((item) => item.pids));
  const cgroupOf = new Map(procs.map((proc) => [proc.pid, proc.cgroup]));
  const busy = procs.filter((proc) => !dead.has(proc.pid));
  const stacks: Verdict =
    options.docker === false
      ? { reaped: [], spared: [] }
      : orphanStacks(
          await composeContainers(warnings),
          [...paths.worktrees, ...scratchRoots(paths.home, config.agentRoots)],
          busy,
          holds,
          config.reapGraceMinutes,
          now,
        );
  const spared = [...found.spared, ...stacks.spared];
  let reaped = [...found.reaped, ...stacks.reaped];
  if (!options.dryRun) {
    // Judged again right before stopping, so a pane that came back or a pid that was reused meanwhile is left alone.
    const fresh = readProcesses();
    const still = new Set(
      orphanScopes(fresh, config, holds, scopes, paths.home, () => 0).reaped.map((item) => item.target),
    );
    const cgroupNow = new Map(fresh.map((proc) => [proc.pid, proc.cgroup]));
    const done: Reaped[] = [];
    for (const item of reaped) {
      let signals: Record<number, string> = {};
      if (item.kind === "scope") {
        const cgroup = cgroupOf.get(item.pids[0] ?? 0);
        if (!still.has(item.target) || !cgroup) continue;
        // A pid that left the scope and was reused elsewhere meanwhile is not the scope's to stop.
        signals = await stopScope({ ...item, pids: item.pids.filter((pid) => cgroupNow.get(pid) === cgroup) }, cgroup);
      } else {
        const user = fresh.find((proc) => item.tree && within(proc.cwd, item.tree));
        if (user) continue;
        const stopped = await run(["docker", "stop", ...item.containers], undefined, dockerMs);
        if (stopped.code !== 0) {
          warnings.push(`docker stop failed for ${item.target}: ${stopped.stderr}`);
          continue;
        }
      }
      audit(paths, "reap", {
        kind: item.kind,
        target: item.target,
        pids: item.pids,
        containers: item.containers,
        memory: item.memory,
        proof: item.proof,
        signals,
      });
      done.push(item);
    }
    reaped = done;
  }
  const verb = options.dryRun ? "Would reap" : "Reaped";
  const summary = reaped.length
    ? `${verb} ${reaped.map((item) => item.title).join("; ")}.`
    : `Nothing to reap${spared.length ? `, ${count(spared.length, "orphan")} spared` : ""}.`;
  if (!options.dryRun && reaped.length) await run(["notify-send", "keeper", summary]);
  return { dryRun: options.dryRun, reaped, spared, warnings, summary };
}
