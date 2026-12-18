export const schemaVersion = 8;

export const categories = [
  "worktree",
  "aur",
  "pacman-cache",
  "orphans",
  "agent",
  "build",
  "transcripts",
  "tmp",
  "package-cache",
  "docker",
  "snapshots",
  "logs",
  "apps",
  "large",
  "downloads",
  "screenshots",
  "duplicates",
  "load",
  "memory",
] as const;
export type Category = (typeof categories)[number];

/** Load and memory describe the running machine, not the disk, and their findings are never applied unattended. */
export const momentCategories: readonly Category[] = ["load", "memory"];

/** Apps and personal files: every finding they produce carries `explicit`, so only an explicit id selects it. */
export const personalCategories: readonly Category[] = ["apps", "large", "downloads", "screenshots", "duplicates"];

/** What `keeper auto` scans: only the categories whose findings a plan with no ids could take. */
export const unattendedCategories: readonly Category[] = categories.filter(
  (category) => !momentCategories.includes(category) && !personalCategories.includes(category),
);

export const risks = ["low", "medium", "high"] as const;
export type Risk = (typeof risks)[number];

/**
 * `report` findings carry evidence for a person and can never be planned.
 * `renice` is the only action that changes no data, which is why it is medium risk rather than low: `auto` runs it never.
 * `stop` ends a process nobody can reach: a busy orphan whose terminal is gone, or an idle one holding memory. It loses whatever the process was doing, so it is medium risk and planned only by its id.
 */
export type Action =
  | "delete"
  | "paccache"
  | "remove-packages"
  | "uv-prune"
  | "pnpm-prune"
  | "npm-clean"
  | "bun-clean"
  | "docker-image-prune"
  | "docker-builder-prune"
  | "renice"
  | "stop"
  | "truncate"
  | "report";

export interface Finding {
  /** Hash of category and target alone, so the same thing keeps its id from one scan to the next. */
  id: string;
  /** Hash of what the finding judged. Apply refuses a finding whose state moved since it was planned. */
  state: string;
  category: Category;
  risk: Risk;
  action: Action;
  title: string;
  paths: string[];
  packages: string[];
  /** Uncompressed size; on btrfs only the bytes no other file shares. Removing it can free less on a compressing filesystem. */
  bytes: number;
  reason: string;
  /** Any entry here makes the finding ineligible for a plan. */
  blockers: string[];
  /** The blocker the `--stale-days` window added, if any, so a refusal can name the flag that lifts it. */
  idle?: string;
  /**
   * Personal files and apps are only planned by explicit id. A bulk `keeper plan` with a risk ceiling never takes
   * them, because a person deciding "medium risk is fine" has not seen which game data or app it would remove.
   */
  explicit?: true;
  /**
   * A worktree whose pull request is over but which still holds uncommitted files or commits on no remote. Apply saves
   * them to an archive before deleting it, so nothing is lost.
   */
  archive?: true;
  /** The directories keeper cannot write inside the paths, which stop a removal partway: how many, and the first. */
  unwritable?: { first: string; count: number };
  /** Git common dir, so deleting the worktree also prunes its metadata. */
  gitDir?: string;
  /** Branch and commit of a worktree, so deleting it also deletes the local branch, only if it has not moved. */
  branch?: string;
  head?: string;
  /** Files and directories the paths hold. On a tmpfs with a quota this, not bytes, is often what runs out. */
  inodes?: number;
  /** Percent of one core the finding's processes used during the sample. Absent for everything that is not `load`. */
  cpu?: number;
  /** RAM plus swap, in bytes, that an abandoned process holds. Set only on `memory` stop findings. */
  memory?: number;
  /** Pids the finding judged, so `renice` and `stop` can target the command without a second scan. */
  pids?: number[];
  /** One pid per session autogroup that `renice` also lowers, set only while the kernel's autogroup is on. */
  autogroups?: number[];
  /**
   * The session process the group hangs from, such as an agent or a pane's shell, which `renice` also lowers while
   * autogroup is off so the children it starts next inherit the low priority.
   */
  parent?: number;
}

export interface Scan {
  schemaVersion: number;
  scannedAt: string;
  /** When each category's findings were scanned. A cached category is older than scannedAt. */
  categoryScannedAt: Partial<Record<Category, string>>;
  findings: Finding[];
  warnings: string[];
}

export interface Plan {
  schemaVersion: number;
  id: string;
  createdAt: string;
  findingIds: string[];
  /** Each finding's state when planned, by id. A plan without it is from an older keeper and applies nothing. */
  states?: Record<string, string>;
  /** The categories its findings came from, so apply rescans only those. Older plans lack it and rescan all. */
  categories?: Category[];
  bytes: number;
  /** The window the plan was approved under, so apply judges findings the same way. */
  staleDays: number;
  /** The app window this plan was approved under. Older plans lack it and fall back to the current default. */
  appStaleDays?: number;
}

export function eligible(finding: Finding): boolean {
  return finding.action !== "report" && finding.blockers.length === 0;
}

/** Eligible for a plan with no ids. Personal files and apps are deliberately left out of that sweep. */
export function bulkEligible(finding: Finding): boolean {
  return eligible(finding) && finding.explicit !== true;
}

/** A word a POSIX shell reads back unchanged: as it is when it holds no special character, single-quoted otherwise. */
export function shellWord(word: string): string {
  return /^[\w./~:@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/** "1 file", "2 files": a count with its noun in the right number. */
export function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : plural}`;
}

/**
 * Drops findings whose every path sits inside another deleted finding, such as a worktree's own build output when
 * the worktree is chosen too. Deleting the parent takes them, so counting both would report the space twice.
 */
export function outermost(findings: readonly Finding[]): Finding[] {
  const roots = findings
    .filter((f) => f.action === "delete")
    .flatMap((f) => f.paths.map((path) => ({ path, id: f.id })));
  const inside = (f: Finding) =>
    f.action === "delete" &&
    f.paths.every((path) => roots.some((root) => root.id !== f.id && path.startsWith(`${root.path}/`)));
  return findings.filter((f) => !inside(f));
}
