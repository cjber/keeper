import { dlopen, FFIType, type Pointer, read } from "bun:ffi";
import { appendFileSync, closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { type Paths, writeAtomically } from "./system";

/** What an agent declared itself, which outranks anything a scanner can infer. */
export interface Hold {
  path: string;
  until: string;
  reason: string;
  actor: string;
  /** When it was made. A hold written before this field existed lasts until its `until`. */
  at?: string;
  /** A server the user asked to keep running: unlike any other hold it lasts until released, not one day. */
  keepRunning?: boolean;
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

/** When a hold ends: its `until`, or a day after it was made, whichever comes first. */
export function holdEnd(hold: Hold): number {
  if (hold.keepRunning) return Number.POSITIVE_INFINITY;
  const until = Date.parse(hold.until);
  return hold.at ? Math.min(until, Date.parse(hold.at) + holdLimitMs) : until;
}

/** The holds still in force at `now`. A hold with no record of when it was made keeps its `until`, with a warning. */
export function liveHolds(paths: Paths, now: number): Hold[] {
  return readLedger(paths).holds.flatMap((hold) => {
    const end = holdEnd(hold);
    if (end <= now) return [];
    if (!hold.at)
      console.warn(`keeper: no record of when the hold on ${hold.path} was made, so it lasts until ${hold.until}`);
    return [hold.keepRunning ? hold : { ...hold, until: new Date(end).toISOString() }];
  });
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
 * deletion, never for a scan, so the wait is that long only behind a stuck run.
 */
export const lockWaitMs = 5 * 60_000;
const lockPollMs = 100;

const LOCK_EX = 2;
const LOCK_NB = 4;
const EWOULDBLOCK = 11;
let libc: ReturnType<typeof openLibc> | undefined;

function openLibc() {
  return dlopen("libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  }).symbols;
}

/**
 * Takes the kernel's exclusive `flock` on an open file without waiting, or returns false while another open file holds
 * it. The kernel drops the lock when its holder exits, however it exits, so a dead run never needs clearing away.
 */
export function tryLock(fd: number): boolean {
  libc ??= openLibc();
  if (libc.flock(fd, LOCK_EX | LOCK_NB) === 0) return true;
  const errno = read.i32(libc.__errno_location() as Pointer, 0);
  if (errno === EWOULDBLOCK) return false;
  throw new Error(`flock failed with errno ${errno}`);
}

/**
 * One mutation at a time across every agent, under the kernel's lock on `lock`. A caller that finds it held waits up
 * to `waitMs`. Every caller first takes `lock.next` and keeps it until it has the lock, so a run that takes the lock
 * again right after releasing it queues behind a run already waiting and cannot starve it. The holder writes its pid
 * into `lock`, for the busy message and for a delete hook to see.
 */
export async function withLock<T>(paths: Paths, work: () => Promise<T>, waitMs = lockWaitMs): Promise<T> {
  mkdirSync(paths.state, { recursive: true });
  const lockPath = join(paths.state, "lock");
  const lock = openSync(lockPath, "a+");
  try {
    const next = openSync(join(paths.state, "lock.next"), "a+");
    try {
      const deadline = Date.now() + waitMs;
      let queued = false;
      for (;;) {
        queued ||= tryLock(next);
        if (queued && tryLock(lock)) break;
        if (Date.now() >= deadline)
          throw new BusyError(`another keeper run holds the lock (pid ${readFileSync(lockPath, "utf8") || "unknown"})`);
        await Bun.sleep(lockPollMs);
      }
    } finally {
      closeSync(next);
    }
    ftruncateSync(lock);
    writeSync(lock, String(process.pid));
    return await work();
  } finally {
    closeSync(lock);
  }
}

/**
 * Changes the ledger under the lock, so a hold cannot land between an apply's check and its move. Holds that have
 * ended are dropped on every write, so the ledger stays as small as the holds in force.
 * Returns the ledger as it was before the change.
 */
export function updateLedger(paths: Paths, change: (ledger: Ledger) => Ledger): Promise<Ledger> {
  return withLock(paths, async () => {
    const before = readLedger(paths);
    const after = change(before);
    const now = Date.now();
    writeLedger(paths, { ...after, holds: after.holds.filter((hold) => holdEnd(hold) > now) });
    return before;
  });
}
