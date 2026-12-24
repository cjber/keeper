import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, homedir, loadavg } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Spawning blocks the calling thread for about a millisecond per child, and a scan starts thousands.
 * Started all at once they freeze the wizard and flood a machine that is already loaded, so few run at a time.
 * Unset until the first child, which sizes it from the machine (`machineChildLimit`).
 */
let maxChildren: number | undefined;

/** Lowers how many children run at once, for a run nobody waits on, such as `keeper auto`. */
export function limitChildren(limit: number): void {
  maxChildren = limit;
}

/**
 * How many children a scan runs at once: at most 12, and never more than the machine has spare CPU or memory for.
 * Nice and idle IO class do not bound memory: a fixed dozen git processes on a repository with 412k loose objects
 * pushed a loaded WSL machine into swap and froze it. Logical CPUs minus the rounded-up 1-minute load average leaves
 * out cores already busy. One child per GiB of MemAvailable, because one git on a large repository can use hundreds of
 * MiB. Never below 1, so a scan still finishes.
 */
export function childLimit(cpus: number, load: number, memAvailableBytes: number): number {
  return Math.max(1, Math.min(12, cpus - Math.ceil(load), Math.floor(memAvailableBytes / 1024 ** 3)));
}

/** MemAvailable from `/proc/meminfo` in bytes; unreadable reads as none, so the limit falls to one child. */
function memAvailable(): number {
  try {
    const kib = Number(/^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1]);
    return Number.isFinite(kib) ? kib * 1024 : 0;
  } catch {
    return 0;
  }
}

export function machineChildLimit(): number {
  return childLimit(availableParallelism(), loadavg()[0] ?? 0, memAvailable());
}
let children = 0;
const waiting: (() => void)[] = [];

/** The exit code `timeout` uses, for a command `run` stopped because it outlived its wait. */
export const timedOut = 124;

/**
 * With `timeoutMs`, a command still running after that long is killed with its children and reported as `timedOut`, so a child that
 * never returns cannot hold its slot, and the scan behind it, forever.
 */
export async function run(argv: string[], cwd?: string, timeoutMs?: number): Promise<Result> {
  // A finishing child hands its slot straight to the next waiter, so the count never overshoots.
  maxChildren ??= machineChildLimit();
  if (children >= maxChildren) await new Promise<void>((resolve) => waiting.push(resolve));
  else children++;
  try {
    return await spawn(argv, cwd, timeoutMs);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else children--;
  }
}

/**
 * Waits up to `ms` for a command and reports whether it finished. Unlike `timeout`, which waits for a child that
 * ignores its signal, as a sync stuck on a busy disk does, this returns on time and leaves the command running.
 */
export async function waitFor(argv: string[], ms: number): Promise<boolean> {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  child.unref();
  return Promise.race([child.exited.then(() => true), Bun.sleep(ms).then(() => false)]);
}

async function spawn(argv: string[], cwd?: string, timeoutMs?: number): Promise<Result> {
  try {
    // A timed command leads its own process group, so the kill below also reaches whatever it started.
    const detached = timeoutMs !== undefined;
    const child = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached });
    const finished = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]).then(([stdout, stderr, code]) => ({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    if (timeoutMs === undefined) return await finished;
    let expire = () => {};
    const expired = new Promise<undefined>((resolve) => {
      expire = () => resolve(undefined);
    });
    const timer = setTimeout(() => expire(), timeoutMs);
    const result = await Promise.race([finished, expired]);
    clearTimeout(timer);
    if (result) return result;
    // The whole group, because a wrapper's own child would otherwise live on and keep the pipes open.
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    // Not awaited: a process that left the group can still hold a pipe, and a killed command's output is no answer.
    finished.catch(() => {});
    return { code: timedOut, stdout: "", stderr: `${argv[0]} did not finish within ${timeoutMs / 1000} s` };
  } catch (error) {
    return { code: 127, stdout: "", stderr: String(error) };
  }
}

export interface Paths {
  home: string;
  worktrees: string[];
  aurClones: string[];
  state: string;
  /** Where apply saves what a finished worktree still held before deleting it. */
  archive: string;
  /** Where an older keeper kept its trash, which apply now deletes. */
  oldTrash: string;
  /** The temp dir the `tmp` category scans: $TMPDIR, else /tmp. */
  tmp: string;
  /** Where Claude Code may keep its `claude-<uid>` temp dir, beyond `tmp`: see `claudeTmpDirs`. */
  claudeTmp: string[];
  config: string;
  units: string;
  /** The kernel's mount table, read before each deletion so it never deletes a filesystem mounted inside a path. */
  mountinfo: string;
}

export function defaultPaths(home = homedir(), env: Record<string, string | undefined> = process.env): Paths {
  return {
    home,
    worktrees: [join(home, ".worktrees")],
    aurClones: [join(home, ".cache/paru/clone"), join(home, ".cache/yay")],
    state: join(env.XDG_STATE_HOME ?? join(home, ".local/state"), "keeper"),
    archive: join(env.XDG_CACHE_HOME ?? join(home, ".cache"), "keeper/archive"),
    oldTrash: join(home, ".local/share/keeper/trash"),
    tmp: resolve(env.TMPDIR || "/tmp"),
    claudeTmp: claudeTmpDirs(home, env),
    config: join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "keeper/config.toml"),
    units: join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "systemd/user"),
    mountinfo: "/proc/self/mountinfo",
  };
}

/**
 * CLAUDE_CODE_TMPDIR from the environment and from Claude Code's user settings, which set it for every session while the
 * keeper timer runs without it. Unset, Claude Code uses the temp dir, which `tmp` covers already.
 */
function claudeTmpDirs(home: string, env: Record<string, string | undefined>): string[] {
  let configured: unknown;
  try {
    const settings = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
    configured = JSON.parse(readFileSync(settings, "utf8"))?.env?.CLAUDE_CODE_TMPDIR;
  } catch {}
  const dirs = [env.CLAUDE_CODE_TMPDIR, configured].filter(
    (dir): dir is string => typeof dir === "string" && dir !== "",
  );
  return [...new Set(dirs.map((dir) => resolve(dir)))];
}

export function expandHome(home: string): (path: string) => string {
  return (path) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);
}

/** Where agents keep clones and other scratch: always ~/.cache/agent-scratch, plus the configured agent roots. */
export function scratchRoots(home: string, agentRoots: readonly string[]): string[] {
  return [join(home, ".cache/agent-scratch"), ...agentRoots.map(expandHome(home))];
}

/**
 * A path with every symlink followed, whether or not it exists yet: the real path of its deepest existing ancestor
 * plus the missing remainder. A dangling symlink on the way is followed to where it points, so a directory created
 * there later is still resolved. Throws on a loop.
 */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  const parent = dirname(path);
  try {
    if (lstatSync(path).isSymbolicLink()) return realPath(resolve(parent, readlinkSync(path)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return parent === path ? path : join(realPath(parent), basename(path));
}

/**
 * Where deleting `path` really lands, or undefined when that is outside the scratch roots it sits in. Only a path
 * lexically inside a root is judged; any other path is returned as it is. It is deleted as itself, never through a
 * final symlink, so a symlink there is safe and only its ancestors are resolved. A symlinked ancestor can point
 * anywhere, and a path that cannot be resolved counts as outside. Roots are the configured boundary, so a root that is
 * itself a symlink is followed. Deleting the returned location rather than `path` leaves a symlink swapped in after the
 * check no ancestor to follow.
 */
export function scopedLocation(path: string, roots: readonly string[]): string | undefined {
  if (!roots.some((root) => path === root || path.startsWith(`${root}/`))) return path;
  try {
    const location = join(realPath(dirname(path)), basename(path));
    const inside = roots.some((root) => {
      const real = realPath(root);
      return location === real || location.startsWith(`${real}/`);
    });
    return inside ? location : undefined;
  } catch {
    return undefined;
  }
}

/** Every path a running process holds as its cwd or an open file. Unreadable processes belong to other users. */
export function liveFiles(): string[] {
  const live = new Set<string>();
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      live.add(readlinkSync(`/proc/${pid}/cwd`));
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (target.startsWith("/")) live.add(target);
      }
    } catch {}
  }
  return [...live];
}

export function holders(path: string, live: readonly string[]): boolean {
  const prefix = `${path}/`;
  return live.some((file) => file === path || file.startsWith(prefix));
}

/** `/proc/<pid>/stat` wraps its command in parentheses, so field 19 (nice) is counted from after the last one. */
export function niceness(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[16]);
  } catch {
    return undefined;
  }
}

export function ageDays(path: string, now = Date.now()): number {
  return (now - statSync(path).mtimeMs) / 86_400_000;
}

/**
 * Writes a file through a temp file and a rename, so a reader never sees half of it. The temp name carries random
 * bytes as well as the pid: two PID namespaces can hold the same pid over one shared state directory, and a name
 * built from the pid alone lets one writer rename the other's temp file away.
 */
export function writeAtomically(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Bytes deleting each path can free, for a batch of paths. On btrfs a reflinked file shares extents with its
 * copies, so `btrfs filesystem du` reports the bytes no other file references (its Exclusive column, from the
 * FIEMAP shared flag), and a worktree whose dependencies were reflinked is sized by what it alone holds. Extents
 * two deleted paths share are not counted for either, so a batch never claims more than deleting it frees.
 *
 * Elsewhere, and for a path btrfs cannot measure, one `du` walk over the batch reports allocated blocks. `du`
 * charges a hardlinked inode once per invocation, to the first path that holds it, so sizing each path on its own
 * would count a file linked into many worktrees once per worktree. `-B1` without `--apparent-size` reports
 * allocated blocks, so a sparse file counts for almost nothing. The batch charge is an attribution, not what
 * deleting one path alone frees: a shared inode stays on disk while another link to it does.
 *
 * `du` prints no line for an argument an earlier argument already covers, so only the outermost paths go to the
 * batch walk. A nested path is then sized on a walk of its own, so its size is its standalone size (which counts
 * inodes it shares with its parent again), never a silent 0.
 */
export async function sizes(paths: readonly string[]): Promise<Map<string, number>> {
  const result = new Map(paths.map((path) => [path, 0]));
  if (!paths.length) return result;
  const nested = (path: string, index: number) =>
    paths.some(
      (other, otherIndex) => (otherIndex < index && other === path) || (other !== path && path.startsWith(`${other}/`)),
    );
  // Size walks are the expensive part of every scan. Keep them in the idle CPU and IO classes so a diagnostic
  // run does not compete with the desktop when the machine is already overloaded.
  const idle = ["nice", "-n", "19", "ionice", "-c", "3"];
  const walk = async (batch: readonly string[]) => {
    const du = await run([...idle, "du", "-0", "-s", "-x", "-B1", "--", ...batch]);
    for (const line of du.stdout.split("\0")) {
      const tab = line.indexOf("\t");
      if (tab < 0) continue;
      const path = line.slice(tab + 1);
      if (result.has(path)) result.set(path, Number.parseInt(line.slice(0, tab), 10) || 0);
    }
  };
  const exclusive = await exclusiveSizes([...result.keys()]);
  for (const [path, bytes] of exclusive) result.set(path, bytes);
  const left = [...paths.entries()].filter(([, path]) => !exclusive.has(path));
  await walk(left.filter(([index, path]) => !nested(path, index)).map(([, path]) => path));
  for (const [index, path] of left) if (nested(path, index)) await walk([path]);
  return result;
}

/** The Exclusive bytes of each path on btrfs, from one `btrfs filesystem du` call. A path elsewhere is absent. */
async function exclusiveSizes(paths: readonly string[]): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  const types = await run(["stat", "-f", "-c", "%T\t%n", "--", ...paths]);
  const onBtrfs = types.stdout
    .split("\n")
    .filter((line) => line.startsWith("btrfs\t"))
    .map((line) => line.slice("btrfs\t".length));
  const candidates = paths.filter((path) => onBtrfs.includes(path));
  if (!candidates.length) return found;
  const du = await run([
    "nice",
    "-n",
    "19",
    "ionice",
    "-c",
    "3",
    "btrfs",
    "filesystem",
    "du",
    "-s",
    "--raw",
    "--",
    ...candidates,
  ]);
  return parseExclusive(du.stdout, candidates);
}

/** The Exclusive column (Total, Exclusive, Set shared, Path) of `btrfs filesystem du --raw`, for the paths asked about. */
export function parseExclusive(output: string, candidates: readonly string[]): Map<string, number> {
  const found = new Map<string, number>();
  for (const line of output.split("\n")) {
    const match = /^\s*\d+\s+(\d+)\s+\d+\s+(.+)$/.exec(line);
    if (match && candidates.includes(match[2] as string)) found.set(match[2] as string, Number(match[1]));
  }
  return found;
}
