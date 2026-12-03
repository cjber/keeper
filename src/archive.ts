import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { run } from "./system";

/**
 * What keeper saves of a worktree before deleting it, so a finished worktree with leftovers loses nothing:
 * `unpushed.bundle` holds the commits on no remote, `uncommitted.patch` the tracked changes, `untracked.tgz` the files
 * git does not track and does not ignore, and `branch` the branch name and the head commit. Ignored files such as build
 * output and `node_modules` are not saved, because they are regenerated. Each part that exists is verified before the
 * caller deletes anything.
 */
export const archiveParts = {
  bundle: "unpushed.bundle",
  patch: "uncommitted.patch",
  untracked: "untracked.tgz",
  branch: "branch",
} as const;

/** Untracked files past this size are not archived, so keeper never fills the disk it is clearing. */
export const archiveCapBytes = 1024 ** 3;

function untrackedBytes(root: string, list: string): number {
  let total = 0;
  for (const file of readFileSync(list, "latin1").split("\0").filter(Boolean)) {
    try {
      total += lstatSync(join(root, Buffer.from(file, "latin1").toString())).size;
    } catch {}
  }
  return total;
}

/** Where one worktree's archive goes: `<repo>_<worktree>`, with the time added when that name is taken. */
export function archiveDir(root: string, worktree: string, gitDir: string | undefined, now: number): string {
  // A checkout keeps its git dir as <repo>/.git, a bare repo as the repo itself.
  const repo = gitDir ? (basename(gitDir) === ".git" ? basename(dirname(gitDir)) : basename(gitDir)) : "repo";
  const base = join(root, `${repo}_${basename(worktree)}`);
  let dest = base;
  for (let n = 0; existsSync(dest); n++) dest = `${base}-${now}${n ? `-${n}` : ""}`;
  return dest;
}

async function must(argv: string[], cwd: string, what: string): Promise<string> {
  const result = await run(argv, cwd);
  if (result.code !== 0) throw new Error(`${what}: ${result.stderr.trim().split("\n")[0] || `exit ${result.code}`}`);
  return result.stdout;
}

/**
 * Writes the archive and verifies it. Anything that goes wrong removes the half-made archive and throws, so a
 * caller that sees no error holds a complete one. The worktree is only read.
 */
export async function archiveWorktree(path: string, dest: string, branch: string | undefined, head: string) {
  const git = (...args: string[]) => ["git", "--no-optional-locks", "-C", path, ...args];
  try {
    // Nested work lives in the submodule's own repository, which none of the parts below read.
    const gitlinks = await must(git("ls-files", "--stage", "-z"), path, "listing files");
    if (gitlinks.split("\0").some((entry) => entry.startsWith("160000 ")))
      throw new Error("submodules are not archived");
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    const parts: string[] = [];
    const ahead = Number(
      await must(git("rev-list", "--count", "HEAD", "--not", "--remotes"), path, "counting commits"),
    );
    if (ahead > 0) {
      const bundle = join(dest, archiveParts.bundle);
      await must(git("bundle", "create", bundle, "HEAD", "--not", "--remotes"), path, "bundling commits");
      await must(git("bundle", "verify", bundle), path, "verifying the bundle");
      parts.push(archiveParts.bundle);
    }
    // --output keeps the bytes exact, which a captured stdout would not for a file that is not UTF-8.
    const patch = join(dest, archiveParts.patch);
    await must(
      git("diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv", `--output=${patch}`),
      path,
      "diffing tracked changes",
    );
    if (statSync(patch).size > 0) {
      // The patch must undo cleanly from the tree it was taken from, which shows it describes exactly that tree.
      await must(git("apply", "--check", "--reverse", patch), path, "verifying the patch");
      parts.push(archiveParts.patch);
    } else rmSync(patch);
    const list = join(dest, "untracked.list");
    await must(
      ["sh", "-c", 'git --no-optional-locks ls-files -z --others --exclude-standard > "$1"', "sh", list],
      path,
      "listing untracked files",
    );
    if (statSync(list).size > 0) {
      const bytes = untrackedBytes(path, list);
      if (bytes > archiveCapBytes)
        throw new Error(
          `untracked files hold ${Math.round(bytes / 1024 ** 2)}M, too large to archive. Move or delete them`,
        );
      const tarball = join(dest, archiveParts.untracked);
      await must(["tar", "-czf", tarball, "-C", path, "--null", "-T", list], path, "packing untracked files");
      await must(["tar", "-tzf", tarball], path, "verifying untracked files");
      parts.push(archiveParts.untracked);
    }
    rmSync(list);
    // The caller archives because git reported work at risk, so an empty archive means that work was not captured.
    if (!parts.length) throw new Error("git reports uncommitted work that none of the archive parts could hold");
    writeFileSync(join(dest, archiveParts.branch), `${branch ?? "HEAD"}\n${head}\n`);
    return parts;
  } catch (error) {
    rmSync(dest, { recursive: true, force: true });
    throw error;
  }
}

/** Removes archives older than `days`, by the time each was written. Only directories directly under the root go. */
export function expireArchives(root: string, days: number, now: number): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const expired: string[] = [];
  for (const name of names) {
    const dir = join(root, name);
    const info = lstatSync(dir);
    if (!info.isDirectory() || now - info.mtimeMs < days * 86_400_000) continue;
    rmSync(dir, { recursive: true, force: true });
    expired.push(dir);
  }
  return expired;
}
