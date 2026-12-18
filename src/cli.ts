import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import packageJson from "../package.json";
import { cachedScan, categoriesOf, forget, maxAge } from "./cache";
import { freshen } from "./freshen";
import { readEvents, readSamples, sample } from "./history";
import {
  actor,
  audit,
  BusyError,
  type Claim,
  type Hold,
  holdLimitMs,
  liveHolds,
  readAudit,
  updateLedger,
} from "./ledger";
import {
  ApplyBusyError,
  applyPlan,
  bulkPlan,
  context,
  createPlan,
  emptyOldTrash,
  expireArchives,
  freeBytes,
  loadConfig,
  type OldTrash,
  type Outcome,
  pickById,
  readPlan,
} from "./ops";
import { reap } from "./reap";
import { defaultAppStaleDays, defaultStaleDays, primaryCheckouts, targetIds } from "./scanners";
import { defaultPaths, limitChildren, run, scopedLocation, scratchRoots, waitFor } from "./system";
import {
  installCron,
  installSystemd,
  lastServiceResult,
  reapScheduleStatus,
  removeSchedule,
  scheduleStatus,
} from "./timer";
import {
  bulkEligible,
  type Category,
  categories,
  count,
  eligible,
  type Finding,
  momentCategories,
  type Risk,
  risks,
  schemaVersion,
  shellWord,
  unattendedCategories,
} from "./types";
import { recordUsage } from "./usage";

/** Each code past 2 tells the caller one thing to do next. */
export const exit = { ok: 0, error: 1, usage: 2, needsConfirmation: 3, stalePlan: 4, partial: 5, busy: 6 } as const;

/** Each adds evidence or an action, and keeper works without it. */
const optionalTools = ["gh", "paccache", "expac", "notify-send", "uv"];

const help = `keeper keeps an Arch machine clean. Output is JSON when stdout is not a terminal or with --json.

  keeper                         open the wizard (terminal only)
  keeper scan [--category C] [--stale-days N] [--app-stale-days N] [--cached]
                                 list findings; --cached reuses categories scanned recently, never load or memory
  keeper plan [ID|PATH...] [--category C] [--max-risk low|medium] [--stale-days N] [--app-stale-days N]
                                 save a plan of eligible findings; apps and personal files need their id or path
  keeper apply PLAN --yes        rescan, then apply what is unchanged; removals are deleted at once, for good
  keeper hold PATH --reason R [--days N | --keep-running]
                                 protect a path you will return to (1 day at most; --days N shortens it; --keep-running lasts until
                                 released and also keeps keeper reap from stopping a server running there)
  keeper claim PATH              declare your own scratch (may not exist yet) as disposable once stale
  keeper release PATH            drop your hold or claim on a path
  keeper status                  holds, schedule, last run and what needs attention
  keeper log                     recent mutations and who made them
  keeper history [--days N]      free space readings and the events that changed it (default 30 days)
  keeper sample                  record free space now, as the hourly timer does
  keeper schema                  machine-readable description of this CLI
  keeper auto                    apply low-risk findings, notify
  keeper reap [--dry-run]        stop what a dead pane or agent session left running, and compose stacks no process uses
  keeper --version               print the version
  keeper timer install [reap] [--cron]
                                 schedule keeper auto daily, keeper sample hourly and keeper reap every 10 minutes;
                                 with reap, only the reaper
  keeper timer remove            remove the schedule

Sizes are uncompressed, so btrfs with compression frees less than they show. On btrfs they count only extents no
other file shares. apply deletes for good, with nothing to restore, so the safety lives in what a plan may include: blockers, holds and proof.
Worktrees are low risk only with proof: a merged PR with the same commit or the same changed files, every commit on the default branch, or a clean tree with every commit on a remote after 1 idle day.
A worktree whose PR is over but which still holds uncommitted files or commits on no remote is archived to ~/.cache/keeper/archive (unpushed.bundle, uncommitted.patch, untracked.tgz, branch) and then deleted: low risk after 1 idle day when a merged PR holds its commits, medium after --stale-days when the PR was closed unmerged or merged without them. keeper auto deletes archives after archiveDays (30).
Exit codes: 0 ok, 1 error, 2 usage, 3 needs --yes, 4 plan is entirely stale, 5 partly done: some ids skipped or some items not applied, so scan again, 6 another run held the lock for five minutes, so retry; an apply stopped this way reports what it did before the stop.
Set KEEPER_ACTOR to name yourself in holds, claims and the log.
Agents: npx skills add cjber/keeper installs the keeper skill, which says when to hold, plan and apply.
A load finding appears only while the machine is oversubscribed, and renicing needs --max-risk medium.
Apps, large files, downloads, screenshots and duplicates are only planned by explicit id. A bare keeper plan never
takes them, even with --max-risk medium, because only you can say which app or personal file may go.
Categories: ${categories.join(", ")}.`;

interface Flags {
  positional: string[];
  /** Every option given, so a command can refuse one it does not take rather than drop it. */
  given: string[];
  json: boolean;
  yes: boolean;
  cron: boolean;
  cached: boolean;
  dryRun: boolean;
  category?: Category[];
  maxRisk: Risk;
  staleDays: number;
  appStaleDays: number;
  days?: number;
  reason?: string;
  keepRunning: boolean;
}

/** A mistake in how keeper was called. `next` is the command that gets the caller unstuck. */
class UsageError extends Error {
  constructor(
    message: string,
    readonly next = "keeper --help",
  ) {
    super(message);
  }
}

function parse(args: readonly string[]): Flags {
  const flags: Flags = {
    positional: [],
    given: [],
    json: false,
    yes: false,
    cron: false,
    cached: false,
    dryRun: false,
    keepRunning: false,
    maxRisk: "low",
    staleDays: defaultStaleDays,
    appStaleDays: defaultAppStaleDays,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const value = () => {
      const next = args[++i];
      if (next === undefined) throw new UsageError(`${arg} needs a value`);
      return next;
    };
    if (arg.startsWith("-")) flags.given.push(arg);
    if (arg === "--json") flags.json = true;
    else if (arg === "--yes") flags.yes = true;
    else if (arg === "--cron") flags.cron = true;
    else if (arg === "--cached") flags.cached = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--category") {
      const category = value() as Category;
      if (!categories.includes(category)) throw new UsageError(`unknown category ${category}`);
      flags.category = [...(flags.category ?? []), category];
    } else if (arg === "--max-risk") {
      const risk = value() as Risk;
      if (!risks.includes(risk) || risk === "high") throw new UsageError("--max-risk must be low or medium");
      flags.maxRisk = risk;
    } else if (arg === "--stale-days") {
      flags.staleDays = Number(value());
      if (!Number.isFinite(flags.staleDays) || flags.staleDays < 0)
        throw new UsageError("--stale-days must be a number of days, 0 or more");
    } else if (arg === "--app-stale-days") {
      flags.appStaleDays = Number(value());
      if (!Number.isFinite(flags.appStaleDays) || flags.appStaleDays < 0)
        throw new UsageError("--app-stale-days must be a number of days, 0 or more");
    } else if (arg === "--keep-running") flags.keepRunning = true;
    else if (arg === "--days") {
      flags.days = Number(value());
      if (!Number.isFinite(flags.days) || flags.days <= 0) throw new UsageError("--days must be positive");
    } else if (arg === "--reason") flags.reason = value();
    else if (arg.startsWith("-")) throw new UsageError(`unknown option ${arg}`);
    else flags.positional.push(arg);
  }
  return flags;
}

/** The options each command reads. `--json` works everywhere. */
const options: Record<string, readonly string[]> = {
  scan: ["--category", "--stale-days", "--app-stale-days", "--cached"],
  plan: ["--category", "--max-risk", "--stale-days", "--app-stale-days"],
  apply: ["--yes"],
  reap: ["--dry-run"],
  hold: ["--reason", "--days", "--keep-running"],
  history: ["--days"],
  auto: [],
  timer: ["--cron"],
  claim: [],
  release: [],
  status: [],
  log: [],
  sample: [],
  schema: [],
};

/** Short size: 512K, 340M, 2.3G. */
export function size(bytes: number): string {
  const units = ["B", "K", "M", "G", "T"];
  const power = Math.min(Math.max(Math.floor(Math.log(bytes) / Math.log(1024)), 0), units.length - 1);
  const value = bytes / 1024 ** power;
  return `${power >= 3 ? value.toFixed(1) : Math.round(value)}${units[power]}`;
}

/** A `load` finding frees no space, so it shows the CPU it gives back. A prune frees an amount unknown until it runs. */
export function measure(finding: Finding): string {
  if (finding.bytes > 0) return size(finding.bytes);
  if (finding.memory !== undefined) return `${size(finding.memory)} ram`;
  if (finding.cpu !== undefined) return `${Math.round(finding.cpu)}% cpu`;
  return "?";
}

/**
 * Why a path cannot be claimed, or undefined when it can. Claims become deletable, so a slip here must not be able to
 * take a home directory or a project with it. A repository is claimable only inside a scratch root, where agents are
 * told to put their clones. A path that does not exist yet is recorded as is, so an agent can claim scratch and then clone
 * into it; that is accepted only inside a scratch root, because nothing can show yet that it is not a project.
 */
export function claimRefusal(
  path: string,
  home: string,
  roots: readonly string[],
): { message: string; next: string } | undefined {
  if (path === "/" || home === path || home.startsWith(`${path}/`))
    return { message: `${path} is too broad to claim`, next: "keeper claim PATH with a single scratch directory" };
  const inScratch = roots.some((root) => path === root || path.startsWith(`${root}/`));
  if (inScratch && !scopedLocation(path, roots))
    return {
      message: `${path} resolves outside its scratch root (${roots.join(", ")}) through a symlink`,
      next: "claim the real path under ~/.cache/agent-scratch/NAME instead",
    };
  if (!existsSync(path) && !inScratch)
    return {
      message: `${path} does not exist and is outside a scratch root (${roots.join(", ")})`,
      next: "create it first, or claim a path under ~/.cache/agent-scratch/NAME",
    };
  if (existsSync(join(path, ".git/HEAD")) && !inScratch)
    return {
      message: `${path} is a git repository outside a scratch root (${roots.join(", ")}); claim refuses repositories`,
      next: "clone scratch into ~/.cache/agent-scratch/NAME and claim that, or keeper hold PATH --reason R to keep it",
    };
  return undefined;
}

export function schema() {
  return {
    schemaVersion,
    exitCodes: exit,
    categories,
    risks,
    version: packageJson.version,
    finding:
      "id, category, risk, action, title, paths, packages, bytes, reason, blockers, explicit, idle (the blocker --stale-days lifts); worktrees add gitDir, branch, head and archive (true when apply saves its uncommitted work first); load findings add cpu and pids; memory stop findings add memory (RAM plus swap bytes), cpu and pids; tmp findings add inodes",
    explicit:
      "true means a person has to name the finding's id in `keeper plan`. A plan with no ids never takes it, whatever --max-risk says",
    bytes: "uncompressed size, on btrfs only the extents no other file shares, so a compressing filesystem frees less",
    apply:
      "deletes for good, with no trash or undo. deleted lists each finding's removed paths and bytes, plus the archive directory of a worktree that held uncommitted files or unpushed commits (unpushed.bundle, uncommitted.patch, untracked.tgz, branch), and the log keeps it. staleReasons says why each stale id was left",
    eligible: "blockers is empty and action is not report",
    scan: "schemaVersion, scannedAt, categoryScannedAt (when each category was scanned), cached (categories reused), live (categories --cached could not reuse, because they describe this moment), findings, warnings",
    environment: { KEEPER_ACTOR: "name recorded in holds, claims and the log" },
    cacheMinutes: maxAge,
    history:
      "samples are {at, free, size} in bytes, at most one per 10 minutes, kept 90 days; events are apply and auto from the log, plus purge and undo from older versions",
    help,
  };
}

function line(finding: Finding): string {
  const state =
    finding.action === "report" ? "report" : finding.blockers.length ? "blocked" : finding.explicit ? "by id" : "ready";
  const why = finding.blockers.length ? finding.blockers.join("; ") : finding.reason;
  return `${finding.id}  ${measure(finding).padStart(7)}  ${finding.risk.padEnd(6)} ${state.padEnd(7)} ${finding.title}\n    ${why}`;
}

interface AutoRun {
  at: string;
  summary: string;
  incomplete?: boolean;
  warnings?: string[];
}

/** A nightly run is due once a day, so a gap past this means the schedule stopped or the run crashed before logging. */
const overdueHours = 36;

/** What stops the nightly runs from being trusted. Empty means every check passed. */
export function health(schedule: string, last: AutoRun | undefined, result: string | undefined, now: number): string[] {
  if (schedule.startsWith("unavailable: ")) return [schedule];
  if (schedule === "none") return ["no schedule, so nothing runs nightly"];
  const problems: string[] = [];
  if (result && result !== "success") problems.push(`the last nightly run ended in ${result}`);
  if (!last) return [...problems, "no nightly run recorded yet"];
  const hours = (now - Date.parse(last.at)) / 3_600_000;
  if (hours > overdueHours) problems.push(`the last nightly run was ${Math.floor(hours)} hours ago`);
  if (last.incomplete) problems.push("the last nightly run could not apply everything");
  if (last.warnings?.length) problems.push(`the last nightly scan warned: ${last.warnings.join("; ")}`);
  return problems;
}

export function outcomeText(outcome: Outcome): string {
  const removed = outcome.bytes > 0 ? `, ${size(outcome.bytes)} removed` : "";
  const lowered = outcome.reniced > 0 ? `, ${count(outcome.reniced, "process", "processes")} deprioritised` : "";
  const ended = outcome.stopped > 0 ? `, ${count(outcome.stopped, "process", "processes")} stopped` : "";
  return `applied ${outcome.applied.length}, stale ${outcome.stale.length}, failed ${outcome.failed.length}${removed}${lowered}${ended}${outcome.stale.map((id) => `\nstale ${id}: ${outcome.staleReasons[id]}`).join("")}${outcome.failed.map(({ id, error }) => `\nfailed ${id}: ${error}`).join("")}${oldTrashText(outcome.oldTrash)}${outcome.oldTrashLeft ? `\nold trash left for the next run, ${outcome.oldTrashLeft}` : ""}`;
}

/** The one-time report on the trash an older keeper left, which apply deletes. */
function oldTrashText(oldTrash: OldTrash | undefined): string {
  if (!oldTrash) return "";
  const kept = Object.entries(oldTrash.errors).map(([id, error]) => `\nkept old trash ${id}: ${error}`);
  return `\ndeleted the trash an older keeper left: ${size(oldTrash.bytes)} in ${count(oldTrash.transactions, "transaction")}${kept.join("")}`;
}

/**
 * The timer runs auto in the background while the machine may be busy, and nobody waits on it, so it starts git and du
 * children two at a time rather than the dozen an interactive scan uses.
 */
const autoChildren = 2;
const planProgressMs = 2000;

async function auto(): Promise<{ value: { summary: string } & Record<string, unknown>; code: number }> {
  limitChildren(autoChildren);
  const ctx = context();
  // Freshen first, so the scan judges worktrees against the default branch as it is now.
  const repos = ctx.config.freshen ? primaryCheckouts(ctx) : [];
  const freshened = await Promise.all(repos.map(freshen));
  // Personal files, apps, load and memory never run unattended, so walking home or sampling processes for them is waste.
  const report = await cachedScan(ctx, { reuse: false, only: unattendedCategories });
  const ready = report.findings.filter((finding) => bulkEligible(finding) && finding.risk === "low");
  const paths = ctx.paths;
  const outcome = ready.length
    ? await applyPlan(await createPlan(paths, ready, ctx.staleDays, ctx.appStaleDays), ctx)
    : undefined;
  // applyPlan deletes the trash an older keeper left, so with nothing to apply auto does it here.
  const { oldTrash, oldTrashLeft } = outcome ?? (await emptyOldTrash(paths));
  const expired = await expireArchives(ctx);
  const waiting = report.findings.filter((finding) => eligible(finding) && finding.risk !== "low");
  // Copy-on-write filesystems release space when the transaction commits, so a reading after a deletion needs a sync.
  // A busy disk can take far longer to flush, so past two seconds the reading may still miss some of it.
  if (outcome?.deleted.length || oldTrash) await waitFor(["sync", "--file-system", paths.home], 2000);
  const free = await freeBytes(paths.home);
  const waitingBytes = waiting.reduce((sum, finding) => sum + finding.bytes, 0);
  const gone = expired.length ? ` Deleted ${count(expired.length, "expired archive")}.` : "";
  const old = oldTrash
    ? ` Deleted the old trash, ${size(oldTrash.bytes)}.`
    : oldTrashLeft
      ? ` Old trash left for the next run, ${oldTrashLeft}.`
      : "";
  const summary = `Removed ${size(outcome?.bytes ?? 0)}, ${size(free)} free. ${size(waitingBytes)} waits for approval. Sizes are uncompressed.${old}${gone}`;
  const low = free < ctx.config.warnFreeGb * 1024 ** 3;
  const warnings = report.warnings;
  if (waitingBytes > 10 * 1024 ** 3 || low || warnings.length) {
    const said = warnings.length ? `${summary} Scan warnings: ${warnings.join("; ")}` : summary;
    await run(["notify-send", ...(low || warnings.length ? ["-u", "critical"] : []), "keeper", said]);
  }
  const incomplete = (outcome?.failed.length ?? 0) > 0 || Object.keys(oldTrash?.errors ?? {}).length > 0;
  audit(paths, "auto", { summary, incomplete, warnings });
  return {
    value: {
      at: new Date().toISOString(),
      summary,
      free,
      outcome,
      oldTrash,
      expiredArchives: expired,
      waiting: waiting.length,
      freshened: freshened.filter((note) => note !== undefined),
      warnings,
    },
    code: incomplete ? exit.partial : exit.ok,
  };
}

async function dispatch(
  flags: Flags,
  command: string | undefined,
  rest: string[],
): Promise<{ value: unknown; text?: string; code?: number }> {
  const paths = defaultPaths();
  switch (command) {
    case "scan": {
      const report = await cachedScan(context(flags.staleDays, flags.appStaleDays), {
        reuse: flags.cached,
        only: flags.category,
      });
      const total = report.findings.filter(eligible).reduce((sum, finding) => sum + finding.bytes, 0);
      return {
        value: { ...report, next: "keeper plan [ID...] [--max-risk medium]" },
        text: `${report.findings.map(line).join("\n")}\n\n${size(total)} eligible, uncompressed${report.cached.length ? `. Reused from the cache: ${report.cached.join(", ")}` : ""}${report.live.length ? `. Never cached, so scanned now: ${report.live.join(", ")}` : ""}\nApps and personal files show by id and are only planned when you name them.`,
      };
    }
    case "plan": {
      let progress: string | undefined;
      const ctx = {
        ...context(flags.staleDays, flags.appStaleDays),
        worktreeProgress: (message: string) => {
          progress = message;
        },
      };
      // Targets found in the last scan rescan only their own categories, rather than every category on the machine.
      const only = flags.category ?? (rest.length ? categoriesOf(ctx, rest) : undefined);
      // Named targets are the only findings a plan can take, so they are the only ones worth inspecting.
      const named = { ...ctx, named: new Set(rest.flatMap(targetIds)) };
      const timer = setInterval(() => {
        if (progress) console.error(`keeper: ${progress}`);
      }, planProgressMs);
      const report = await cachedScan(rest.length ? named : ctx, {
        reuse: false,
        only,
        done: (category) => {
          if (category === "worktree") progress = undefined;
        },
      }).finally(() => clearInterval(timer));
      const { chosen, skipped } = rest.length
        ? pickById(report.findings, rest)
        : { chosen: bulkPlan(report.findings, flags.maxRisk), skipped: [] };
      // When only the idle window holds every target back, the way on is the flag that sets it, not another scan.
      if (rest.length && !chosen.length)
        throw new UsageError(
          skipped.map(({ id, reason }) => `${id}: ${reason}`).join("; "),
          skipped.every((entry) => entry.idle)
            ? `keeper plan ${rest.map(shellWord).join(" ")} --stale-days 0`
            : (skipped.length === 1 && skipped[0]?.next) || "keeper scan",
        );
      const plan = await createPlan(paths, chosen, flags.staleDays, flags.appStaleDays);
      const skippedText = skipped.map(({ id, reason }) => `\nskipped ${id}: ${reason}`).join("");
      return {
        value: { ...plan, skipped, next: `keeper apply ${plan.id} --yes` },
        text: `plan ${plan.id}: ${count(chosen.length, "item")}, ${size(plan.bytes)}${skippedText}`,
        code: skipped.length ? exit.partial : undefined,
      };
    }
    case "apply": {
      const [id] = rest;
      if (!id) throw new UsageError("usage: keeper apply PLAN --yes");
      if (!existsSync(join(paths.state, "plans", `${id}.json`))) throw new UsageError(`no plan ${id}`, "keeper plan");
      const plan = readPlan(paths, id);
      if (!flags.yes) {
        return {
          value: {
            status: "needs_confirmation",
            message: `plan ${id} changes the machine, so it runs only with --yes`,
            plan,
            next: `keeper apply ${id} --yes`,
          },
          text: `plan ${id} would process ${count(plan.findingIds.length, "item")}, ${size(plan.bytes)}. Re-run with --yes.`,
          code: exit.needsConfirmation,
        };
      }
      const outcome = await applyPlan(plan, context(plan.staleDays, plan.appStaleDays));
      const partial =
        outcome.failed.length > 0 ||
        Object.keys(outcome.oldTrash?.errors ?? {}).length > 0 ||
        (outcome.stale.length > 0 && outcome.applied.length > 0);
      return {
        value: { ...outcome, next: partial || outcome.applied.length === 0 ? "keeper scan" : "done" },
        text: outcomeText(outcome),
        code: partial
          ? exit.partial
          : outcome.applied.length === 0 && outcome.stale.length > 0
            ? exit.stalePlan
            : exit.ok,
      };
    }
    case "hold": {
      const [target] = rest;
      if (!target || !flags.reason)
        throw new UsageError("usage: keeper hold PATH --reason R [--days N | --keep-running]");
      const path = resolve(target);
      if (flags.keepRunning && flags.days !== undefined)
        throw new UsageError("--keep-running lasts until released, so it takes no --days");
      const length = (flags.days ?? 1) * 86_400_000;
      if (!flags.keepRunning && length > holdLimitMs)
        throw new UsageError("a hold lasts 1 day at most; hold again tomorrow if the work continues");
      const now = Date.now();
      const hold: Hold = {
        path,
        until: flags.keepRunning ? "9999-12-31T00:00:00.000Z" : new Date(now + length).toISOString(),
        reason: flags.reason,
        actor: actor(),
        at: new Date(now).toISOString(),
        ...(flags.keepRunning ? { keepRunning: true } : {}),
      };
      // Checked under the lock, because an apply that held it while this waited may have deleted the path.
      await updateLedger(paths, (ledger) => {
        if (!existsSync(path)) throw new UsageError(`${path} does not exist`);
        return { ...ledger, holds: [...ledger.holds.filter((item) => item.path !== path), hold] };
      });
      audit(paths, "hold", hold);
      return {
        value: hold,
        text: flags.keepRunning ? `${path} is held until released` : `held ${path} until ${hold.until}`,
      };
    }
    case "claim": {
      const [target] = rest;
      if (!target) throw new UsageError("usage: keeper claim PATH");
      const path = resolve(target);
      const refusal = claimRefusal(path, paths.home, scratchRoots(paths.home, loadConfig(paths).agentRoots));
      if (refusal) throw new UsageError(refusal.message, refusal.next);
      const claim: Claim = { path, actor: actor(), at: new Date().toISOString() };
      await updateLedger(paths, (ledger) => ({
        ...ledger,
        claims: [...ledger.claims.filter((item) => item.path !== path), claim],
      }));
      // Claimed paths are scanned as agent output, and a claim keeps a temp entry out of `tmp`.
      forget(paths, ["agent", "tmp"]);
      audit(paths, "claim", claim);
      return { value: claim, text: `claimed ${path}` };
    }
    case "release": {
      const [target] = rest;
      if (!target) throw new UsageError("usage: keeper release PATH");
      const path = resolve(target);
      // Idempotent, so an agent can retry it; `released` says whether there was anything to drop.
      const before = await updateLedger(paths, (ledger) => ({
        holds: ledger.holds.filter((item) => item.path !== path),
        claims: ledger.claims.filter((item) => item.path !== path),
      }));
      const released = [...before.holds, ...before.claims].some((item) => item.path === path);
      forget(paths, ["agent", "tmp"]);
      audit(paths, "release", { path });
      return {
        value: { path, released },
        text: released ? `released ${path}` : `${path} had no hold or claim, so nothing changed`,
      };
    }
    case "log": {
      const entries = readAudit(paths, 50);
      return { value: entries, text: entries.map((entry) => JSON.stringify(entry)).join("\n") };
    }
    case "history": {
      const days = flags.days ?? 30;
      const samples = readSamples(paths, days);
      const events = readEvents(paths, days);
      const first = samples[0];
      const last = samples.at(-1);
      const change =
        first && last
          ? `, ${last.free >= first.free ? "up" : "down"} ${size(Math.abs(last.free - first.free))} since ${first.at}`
          : "";
      return {
        value: { days, samples, events, next: samples.length ? "keeper scan" : "keeper sample" },
        text: last
          ? `${count(samples.length, "reading")} over ${count(days, "day")}: ${size(last.free)} free now${change}\n${events.map((event) => `${event.at} ${event.event}${event.bytes ? ` ${size(event.bytes)}` : ""}`).join("\n")}`
          : "no readings yet. keeper sample records one, and the hourly timer keeps recording",
      };
    }
    case "sample": {
      // The hourly timer runs this, so it also keeps the last-seen ledger the `apps` category judges from.
      await recordUsage(paths).catch(() => undefined);
      const reading = await sample(paths, Date.now(), true);
      return {
        value: reading ?? null,
        text: reading ? `${size(reading.free)} free of ${size(reading.size)}` : "df gave no reading",
      };
    }
    case "schema":
      return { value: schema(), text: JSON.stringify(schema(), null, 2) };
    case "status": {
      const lastRun = readAudit(paths, 500)
        .filter((entry): entry is AutoRun => (entry as { event?: string }).event === "auto")
        .at(-1);
      const holds = liveHolds(paths, Date.now());
      const schedule = await scheduleStatus();
      const reaper = await reapScheduleStatus();
      const result = schedule === "systemd" ? await lastServiceResult() : undefined;
      const problems = health(schedule, lastRun, result, Date.now());
      const value = {
        version: packageJson.version,
        free: await freeBytes(paths.home),
        schedule,
        reaper,
        healthy: problems.length === 0,
        problems,
        lastRun,
        holds,
        lastSample: readSamples(paths, 1).at(-1)?.at,
        missingTools: optionalTools.filter((tool) => !Bun.which(tool)),
        next: schedule === "none" ? "keeper timer install" : problems.length ? "keeper log" : "keeper scan",
      };
      const kept = holds.filter((hold) => hold.keepRunning).map((hold) => hold.path);
      const last = lastRun ? `\nlast run ${lastRun.at}: ${lastRun.summary}` : "";
      const verdict = problems.length ? `\nunhealthy: ${problems.join("; ")}` : "\nhealthy";
      const missing = value.missingTools.length ? `\nmissing: ${value.missingTools.join(", ")}` : "";
      return {
        value,
        text: `${size(value.free)} free, schedule ${schedule}, reaper ${reaper}, ${count(holds.length, "hold")}${kept.length ? ` (keep-running: ${kept.join(", ")})` : ""}${last}${verdict}${missing}\nnext: ${value.next}`,
      };
    }
    case "auto": {
      const result = await auto();
      return { value: result.value, text: result.value.summary, code: result.code };
    }
    case "reap": {
      const ctx = context();
      const report = await reap(ctx.paths, ctx.config, { dryRun: flags.dryRun });
      const lines = [
        ...report.reaped.map((item) => `${item.title}\n  ${item.proof}`),
        ...report.spared.map((item) => `spared ${item.target}: ${item.reason}`),
        ...report.warnings.map((warning) => `warning: ${warning}`),
      ];
      return {
        value: report,
        text: [report.summary, ...lines].join("\n"),
        code: report.warnings.length ? exit.partial : exit.ok,
      };
    }
    case "timer": {
      const [verb, only] = rest;
      if (verb === "install") {
        if (only !== undefined && only !== "reap") throw new UsageError("usage: keeper timer install [reap] [--cron]");
        await (flags.cron ? installCron(only === "reap") : installSystemd(paths, only === "reap"));
        return { value: { schedule: flags.cron ? "cron" : "systemd" }, text: "schedule installed" };
      }
      if (verb === "remove") {
        await removeSchedule(paths);
        return { value: { schedule: "none" }, text: "schedule removed" };
      }
      throw new UsageError("usage: keeper timer install [--cron] | keeper timer remove");
    }
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}

const sampled = new Set(["scan", "plan", "apply", "status", "auto"]);

/**
 * Commands that see or change free space leave a reading, so the history fills in without the timer. A scan of load or
 * memory alone is asked on a struggling machine and says nothing about disk, so it takes none.
 */
export function takesReading(command: string, only: readonly Category[] | undefined): boolean {
  if (!sampled.has(command)) return false;
  return !(command === "scan" && only?.every((category) => momentCategories.includes(category)));
}

/** Returns undefined only when the wizard should open, which callers must never reach without a terminal. */
export async function runCli(args: readonly string[]): Promise<number | undefined> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(help);
    return exit.ok;
  }
  let json = !process.stdout.isTTY || args.includes("--json");
  if (args.includes("--version")) {
    console.log(json ? JSON.stringify({ version: packageJson.version }) : `keeper ${packageJson.version}`);
    return exit.ok;
  }
  try {
    const flags = parse(args);
    json ||= flags.json;
    const [command, ...rest] = flags.positional;
    if (!command) {
      if (process.stdin.isTTY && process.stdout.isTTY) return undefined;
      throw new UsageError("the wizard needs a terminal. Run keeper --help");
    }
    const allowed = options[command];
    const extra = flags.given.find((flag) => flag !== "--json" && !allowed?.includes(flag));
    if (allowed && extra) throw new UsageError(`${command} does not take ${extra}`);
    const result = await dispatch(flags, command, rest);
    if (takesReading(command, flags.category)) await sample(defaultPaths()).catch(() => undefined);
    console.log(json ? JSON.stringify(result.value) : (result.text ?? JSON.stringify(result.value)));
    return result.code ?? exit.ok;
  } catch (error) {
    const { report, code } = failure(error, json);
    console.error(report);
    return code;
  }
}

/** What an apply stopped busy did, which a retry no longer reports: each applied id and each path it deleted. */
function stoppedText(outcome: Outcome): string {
  return [
    ...outcome.applied.map((id) => `\napplied ${id}`),
    ...outcome.deleted.flatMap(({ paths }) => paths.map((path) => `\ndeleted ${path}`)),
  ].join("");
}

/**
 * The error report and exit code for a failed command. An apply stopped busy may already have deleted items, so its
 * report carries the outcome: retrying the same plan skips what is gone as stale.
 */
export function failure(error: unknown, json: boolean): { report: string; code: number } {
  const usage = error instanceof UsageError;
  const busy = error instanceof BusyError;
  const outcome = error instanceof ApplyBusyError ? error.outcome : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const next = usage ? error.next : busy ? "retry once the other keeper run finishes" : "keeper status";
  const report = json
    ? JSON.stringify({
        error: { code: usage ? "usage" : busy ? "busy" : "error", message, next, ...(outcome && { outcome }) },
      })
    : `keeper: ${message}${outcome ? `\n${outcomeText(outcome)}${stoppedText(outcome)}` : ""}\nnext: ${next}`;
  return { report, code: usage ? exit.usage : busy ? exit.busy : exit.error };
}
