import {
  appendFileSync,
  closeSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Paths, writeAtomically } from "./system";

/** What an agent declared itself, which outranks anything a scanner can infer. */
export interface Hold {
  path: string;
  until: string;
  reason: string;
  actor: string;
  /** When it was made. Holds written before this field existed find it in the audit log. */
  at?: string;
}

/** A hold protects a path for one day at most, so a hold left by a finished session lapses on its own. */
export const holdLimitMs = 86_400_000;

export interface Claim {
  path: string;
  actor: string;
  at: string;
}

export interface Ledger {
  holds: Hold[];
  claims: Claim[];
}

export class BusyError extends Error {}

export function actor(): string {
  if (process.env.KEEPER_ACTOR) return process.env.KEEPER_ACTOR;
  const session = process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID;
  if (session) return `codex:${session}`;
  return `pid:${process.ppid}`;
}

function ledgerPath(paths: Paths): string {
  return join(paths.state, "ledger.json");
}

export function readLedger(paths: Paths): Ledger {
  try {
    return JSON.parse(readFileSync(ledgerPath(paths), "utf8")) as Ledger;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { holds: [], claims: [] };
    throw error;
  }
}

export function writeLedger(paths: Paths, ledger: Ledger): void {
  writeAtomically(ledgerPath(paths), `${JSON.stringify(ledger, null, 2)}\n`);
}

export function audit(paths: Paths, event: string, detail: object): void {
  mkdirSync(paths.state, { recursive: true });
  const entry = { at: new Date().toISOString(), actor: actor(), event, ...detail };
  appendFileSync(join(paths.state, "audit.jsonl"), `${JSON.stringify(entry)}\n`);
}

/**
 * The holds still in force at `now`, each ending at its `until` or a day after it was made, whichever comes first.
 * A hold whose start cannot be found keeps its `until`, with a warning, rather than being dropped.
 */
export function liveHolds(paths: Paths, now: number): Hold[] {
  const holds = readLedger(paths).holds;
  const made = holds.some((hold) => !hold.at) ? holdEvents(paths) : new Map<string, string>();
  return holds.flatMap((hold) => {
    const at = hold.at ?? made.get(`${hold.path}\0${hold.until}`);
    const end = at ? Math.min(Date.parse(hold.until), Date.parse(at) + holdLimitMs) : Date.parse(hold.until);
    if (end <= now) return [];
    if (!at)
      console.warn(`keeper: no record of when the hold on ${hold.path} was made, so it lasts until ${hold.until}`);
    return [{ ...hold, until: new Date(end).toISOString() }];
  });
}

function holdEvents(paths: Paths): Map<string, string> {
  const events = readAudit(paths, Number.MAX_SAFE_INTEGER) as {
    event?: string;
    path?: string;
    until?: string;
    at?: string;
  }[];
  return new Map(
    events
      .filter((entry) => entry.event === "hold" && entry.at)
      .map((entry) => [`${entry.path}\0${entry.until}`, entry.at as string]),
  );
}

export function readAudit(paths: Paths, limit: number): unknown[] {
  try {
    const lines = readFileSync(join(paths.state, "audit.jsonl"), "utf8").trim().split("\n");
    return lines.slice(-limit).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** Whether a process exists. EPERM means it does but another user owns it, and 0 or less names a process group. */
export function alive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * How long a mutation waits for another run's. Each holder keeps the lock for one mutation, such as one finding's
 * deletion, never for a scan, so the wait is that long only behind a stuck run or an older keeper.
 */
export const lockWaitMs = 5 * 60_000;
const lockPollMs = 100;

/** The pid a lock file names and the inode it has, read through one descriptor, or undefined when it is gone. */
function readLock(file: string): { pid: number; ino: number } | undefined {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return { pid: Number(readFileSync(fd, "utf8")), ino: fstatSync(fd).ino };
  } finally {
    closeSync(fd);
  }
}

/** The pid in a lock file while that process lives, or undefined when the file is gone or its owner is dead. */
function holder(file: string): number | undefined {
  const found = readLock(file);
  return found && alive(found.pid) ? found.pid : undefined;
}

/**
 * Creates `file` holding this pid, or returns the live pid that holds it. The pid is written before the link, so a
 * reader never sees an empty file and takes it for a dead owner's. A file that vanishes between the failed link and
 * the read was released, so the link is tried again; only a file proven to be a dead process's is replaced.
 */
function take(file: string): number | undefined {
  const mine = `${file}.${process.pid}`;
  writeFileSync(mine, String(process.pid));
  try {
    for (;;) {
      try {
        linkSync(mine, file);
        return undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const found = readLock(file);
      if (!found) continue;
      if (alive(found.pid)) return found.pid;
      const replaced = replaceDead(file, found.ino, mine);
      if (replaced !== "again") return replaced;
    }
  } finally {
    rmSync(mine, { force: true });
  }
}

/**
 * Swaps `mine` in for `file` while `file` is still inode `ino` with a dead owner. Nothing else can change `file`
 * while it is that inode: its owner is dead, a plain link fails on it, and replacing it takes `file.replace-<ino>`,
 * which one process holds at a time. So the check under that token holds until the rename, which replaces `file` in
 * one step and never leaves a gap another run could link into. Removing the file instead would let two runs that saw
 * the same dead owner each delete the lock the other just took.
 *
 * Returns undefined once `mine` is in place, the pid of a live run replacing it instead, or "again" when `file` has
 * changed since it was read.
 */
function replaceDead(file: string, ino: number, mine: string): number | undefined | "again" {
  const token = `${file}.replace-${ino}`;
  const replacing = take(token);
  if (replacing !== undefined) return replacing;
  try {
    const found = readLock(file);
    if (found?.ino !== ino || alive(found.pid)) return "again";
    renameSync(mine, file);
    return undefined;
  } finally {
    rmSync(token, { force: true });
  }
}

/**
 * One mutation at a time across every agent. A caller that finds the lock held waits up to `waitMs` for it, and the
 * first waiter queues in `lock.next`, so a run that takes the lock again right after releasing it cannot starve it.
 */
export async function withLock<T>(paths: Paths, work: () => Promise<T>, waitMs = lockWaitMs): Promise<T> {
  mkdirSync(paths.state, { recursive: true });
  const lock = join(paths.state, "lock");
  const next = join(paths.state, "lock.next");
  const deadline = Date.now() + waitMs;
  let queued = false;
  try {
    for (;;) {
      const owner = (queued ? undefined : holder(next)) ?? take(lock);
      if (owner === undefined) break;
      if (!queued) queued = take(next) === undefined;
      if (Date.now() >= deadline) throw new BusyError(`another keeper run holds the lock (pid ${owner})`);
      await Bun.sleep(lockPollMs);
    }
  } finally {
    if (queued) rmSync(next, { force: true });
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Changes the ledger under the lock, so a hold cannot land between an apply's check and its move.
 * Returns the ledger as it was before the change.
 */
export function updateLedger(paths: Paths, change: (ledger: Ledger) => Ledger): Promise<Ledger> {
  return withLock(paths, async () => {
    const before = readLedger(paths);
    writeLedger(paths, change(before));
    return before;
  });
}
