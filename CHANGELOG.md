# Changelog

What changed in each release, in the terms someone using keeper would notice. Dates are UTC.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Each version's entry is also its GitHub release notes.

## [Unreleased]

## [0.12.2] - 2026-12-25

- **A scan sizes how many children it runs to the machine, so it no longer freezes a loaded one.** It runs at most 12
  git and du children at once, fewer when CPUs are busy (logical CPUs minus the rounded-up load average) or memory is
  short (one per GiB of `MemAvailable`), and never fewer than 1. `keeper auto` stays at 2.
- **A worktree scan no longer stalls on a repository with many merged pull requests.** It asks git about all of them at
  once instead of starting a process for each, so a scan that took half a minute takes well under a second. A git call
  that runs for more than 2 minutes is stopped and leaves its worktree blocked as unproven, and the plan still returns.

## [0.12.1] - 2026-12-23

- **`keeper reap` leaves a live session's display and apps running.** What a Claude session started is
  spared for as long as that session runs, even after the pane it was started in has closed.
- **Dependencies updated** to their latest compatible versions.

## [0.12.0] - 2026-12-18

- **Worktree sizes on btrfs no longer count reflinked data in full.** A size is the bytes no other file shares (the
  Exclusive column of `btrfs filesystem du`), so scans and plans stop overstating what deleting reclaims. Other
  filesystems keep the `du` size.
- **`keeper reap` stops what dead agent sessions leave running.** It stops tmux pane scopes whose pane and agent are
  gone and compose stacks in worktrees that no process uses, without removing any container. It reads only `/proc`
  and Docker, logs each stop with its proof and notifies. `--dry-run` lists what it would do, and a `keeper hold`
  exempts a server you keep: `keeper hold PATH --reason R --keep-running` lasts until released and shows in
  `keeper status`. A process that ignores SIGTERM is killed after 5 s, and the log says which signal ended it. `keeper timer install reap` schedules it every 10 minutes without the nightly run.
- **`keeper scan --category load` and `--category memory` answer quickly on a struggling machine.** They no longer
  read the audit log, look up holds or take a free space reading.
- **The ledger drops expired holds whenever it is written**, so it stays as small as the holds in force.
- **`keeper auto` no longer walks home for personal files and apps it can never remove**, so "waits for approval"
  counts only what a plan with no ids could take.
- **The nightly and hourly systemd units run at idle disk priority from the start**, covering every thread and
  machines without `ionice`. Run `keeper timer install` again to update installed units.
- **A hold recorded before holds stored when they were made now lasts until its expiry**, instead of a day after the
  audit log shows it was made.

## [0.11.2] - 2026-12-09

- **Nightly cleanup under systemd is limited to two CPUs in total**, including its child processes. Run
  `keeper timer install` again after upgrading to refresh an existing systemd schedule.
- **Slow worktree plans report progress.** While Keeper checks worktree histories and sizes files, it reports progress
  on stderr. The plan result stays on stdout, including when using `--json`.
- **Dependencies updated** to their latest compatible versions.

## [0.11.1] - 2026-12-06

- **`apply` no longer fails busy while `keeper auto` runs.** Apply and auto scan and measure without the lock and take
  it for one finding's mutation at a time, rechecking holds, claims and each path's identity under it, so a finding a
  concurrent apply already deleted is skipped as gone, a path deleted and made again since the scan is kept as
  replaced, and a path held or claimed since the scan, through a symlinked spelling too, is kept. A run that
  finds the lock held waits up to five minutes in turn instead of failing at once; apply stops at the first wait that
  runs out and exits 6, with what it applied and deleted before the stop in its error (`error.outcome` with
  `--json`). A wait that runs out only for the trash an older keeper left, after every item is processed, does not
  stop the apply: the trash is left for the next run and `oldTrashLeft` says why.
- **The lock is the kernel's `flock`.** Two runs can no longer hold it at once, a run that dies releases it however it
  dies, and a lock file naming a pid another program now has blocks nothing.
- **`keeper hold` refuses a path an apply deleted while the hold waited for the lock**, rather than holding nothing.

## [0.11.0] - 2026-12-04

- **`scan` finds Claude Code temp dirs and unclaimed agent scratch.** The `tmp` category now covers `CLAUDE_CODE_TMPDIR`
  (from the environment or Claude Code's user settings), judges every entry inside `claude-<uid>` rather than only
  session dirs, and lists `~/.cache/agent-scratch` entries one by one at medium risk, so the unattended timer never takes
  scratch. A checkout holding uncommitted files or commits on no remote is blocked.
- **`scan --cached` reuses finished scans, and `plan PATH` no longer hangs.** Categories are stamped when they finish,
  so a long worktree scan is no longer stale on arrival. A path inside a worktree root maps to the worktree category
  without a full scan, and worktree discovery reads git's layout instead of spawning git per checkout.
- **`keeper auto` is lighter.** It runs two children at a time and checks PR ancestry before running `git cherry`,
  only on PRs that landed.

- **`tmp` finds Claude Code's temp dir and agent scratch.** It now also scans `CLAUDE_CODE_TMPDIR`, read from the
  environment or Claude Code's user settings so the timer sees it too, and its `claude-<uid>` directory: session
  directories one by one as before, and the other entries a session's tools leave there, such as ImageMagick temp. Each
  entry of `~/.cache/agent-scratch` is offered once idle for `--stale-days`, always at medium risk, and never while it is
  or holds a git checkout with uncommitted files or commits on no remote. A claim on one of these directories as a whole
  now covers its entries one by one rather than making one finding that is never idle, and `keeper plan PATH` takes a
  single temp entry by its path. A `CLAUDE_CODE_TMPDIR` that holds home or is home's `.cache`, `.config` or `.local`
  is skipped with a warning.
- **`--cached` reuses a scan that just finished, however long it took.** Each category is now stamped when it
  finishes rather than when the scan started, so a worktree scan that outlasts its 15 minute cache age on a loaded
  machine is no longer stale the moment it is stored.
- **Planning a worktree by path no longer scans the machine.** A checkout or leftover directly in a worktree root plans
  through the worktree category even when the cache does not know it, and worktrees are found by reading git's own
  worktree records instead of starting git once per checkout.
- **`keeper auto` stays a light background job.** It runs two git and du children at a time instead of twelve, and the
  check for commits cherry-picked into another PR runs `git cherry` only for PRs whose head this clone holds and whose
  merge reached the default branch, comparing only the local commits. A fetch that hangs on a dead connection is
  stopped after ten minutes instead of holding one of those two slots.
- **Commits cherry-picked into a PR are recognised in more histories.** A PR that holds some local commits as they are
  and the rest as cherry-picks now proves the worktree, and so does a branch whose history starts on this machine.
- **`--cached` never reuses a load or memory reading.** A slow scan finishing after the next run started could make one
  look fresh.

## [0.10.0] - 2026-12-03

- **Finished worktrees are reclaimed even with leftovers.** A worktree whose PR merged or closed used to wait forever
  on uncommitted files or on commits whose branch a squash merge deleted. Apply now saves them to
  `~/.cache/keeper/archive/<repo>_<worktree>/` (`unpushed.bundle`, `uncommitted.patch`, `untracked.tgz`, `branch`),
  verifies the parts, then deletes the worktree. A merged PR that holds the commits is low risk after 1 idle day; a closed
  PR, or a merged one that lacks some commits, is medium after `--stale-days`. The archive path is in `deleted` and the
  log, and `keeper auto` removes archives after `archiveDays` (default 30).

## [0.9.8] - 2026-12-03

- **Claimed scratch can no longer delete through a symlink.** A claim whose path passes through a symlink that leaves
  `~/.cache/agent-scratch` or an agent root is refused, and one already recorded is blocked at scan and skipped at
  delete, judged on the real path each time. A dangling symlink under scratch is now reaped as the link itself, never
  its target.

## [0.9.7] - 2026-12-03

- **The `transcripts` cleanup no longer deletes Claude Code memory.** It matched every file over 14 days old under
  `~/.claude/projects`, including each project's `memory/` folder, so the hourly run removed saved memories once they
  went 14 days without an edit while `MEMORY.md` still listed them. Memory folders are now skipped; transcripts are
  still removed.

## [0.9.6] - 2026-12-03

- **`keeper claim` accepts a scratch path that does not exist yet.** Under `~/.cache/agent-scratch` or an agent root you
  can claim first and clone into it after; the claim is recorded and the path is reaped once it exists and is stale.
  Elsewhere a missing path is still refused.

## [0.9.5] - 2026-12-03

- **The terminal interface runs on OpenTUI 0.9.12.** keeper picks up the upstream fixes in its rendering library; no
  command or flag changes.

## [0.9.4] - 2026-11-29

- **A worktree whose commits were cherry-picked into a merged PR is no longer blocked as "commits on no remote".** A
  merged PR whose head holds every local commit by patch id, even after later commits there edited the same lines,
  proves the checkout, once its merge commit is on the default branch.

## [0.9.3] - 2026-11-28

- **Planning a named worktree or build directory inspects only that path.** A scan made for `plan` or `apply` ids
  skips the git status, pull request lookups and ignore checks of every other checkout, so naming one path costs about
  inspecting it. Findings it did not name are no longer listed in that scan.
- **A plan refused for an unwritable directory names it.** The refusal gives the first blocking directory and how many
  there are, and `next` is the `chmod u+w` (or `find ... -exec chmod u+w`) that clears them.

## [0.9.2] - 2026-11-27

- **`plan` on a named path no longer scans the whole machine.** The category that owns a path is found from the last
  scan whatever its `--stale-days` window, and a claimed path is an agent finding by definition, so planning a claimed
  scratch directory scans only that category instead of every one (minutes on a loaded machine).
- **An unwritable state directory reports the permission error.** `keeper hold` in a read-only sandbox said the lock
  file was missing; the lock is now read only when it exists, so the `EACCES` or `EROFS` is what surfaces.

- **An empty `.git` stub no longer counts as a repository.** A directory is a checkout only when its `.git` is a gitdir
  link or holds a HEAD or an object store, so a damaged or unreadable `.git` still counts and keeps its work blocked. The stub a sandbox leaves in `/tmp` no longer
  stops the temp dir scan, and one left in a folder of repositories no longer makes that folder fail the worktrees
  category with "not a git repository", so the nightly scan stays healthy.

## [0.9.1] - 2026-11-24

- **Sizes now count allocated blocks, and apply records what a deletion actually freed.** A batch of paths is
  measured in one walk, so a file hardlinked into many worktrees (as bun links `node_modules` from its shared
  cache) is charged once, to the first path that holds it, instead of once per worktree. That charge is only an
  attribution: deleting one path frees a shared file only when its last link goes, and apply now records what
  deleting each finding on its own would free rather than the batch charge, so a file shared between two
  findings in one apply is counted by neither, while the plan's total counts it once, since the plan deletes both. A walk that cannot read the whole tree keeps the scanned size instead of the share it read, and a path that is now a dangling symlink is still deleted rather than reported gone. Sizes are allocated blocks rather than file lengths, so sparse
  files no longer promise space they do not hold. A path nested inside another path in the same batch is sized
  on its own walk, so it reports its own size instead of 0.
- **Parallel runs no longer fail each other's state writes.** State files are written through temp names that are
  unique per write, not just per pid, so two sandboxes that share a pid cannot rename each other's temp file away,
  and a lost scan cache write no longer fails the command behind it.

## [0.9.0] - 2026-11-22

- **Pull requests are listed through GitHub's REST API.** `gh pr list` spent the GraphQL limit that every agent and tool
  on a machine shares, so worktrees often stayed unproven while REST had plenty left. When a lookup still fails, the
  worktree's blocker says why, and a spent rate limit names itself and the time it resets. A branch pushed to a fork
  is looked up under the fork's owner.
- **`keeper plan` takes a path, relative or absolute, as well as an id**, so a worktree or claimed scratch you just finished with can be
  planned without looking up its id first.
- **A refusal held back only by the idle window names `--stale-days 0`**, both in its reason and as the `next` command,
  instead of pointing at another scan that cannot change the outcome. `--stale-days 0` now waits for nothing, even for
  a path written a moment before the scan read the clock.
- **`keeper apply` says why each stale item was left**: gone, blocked and by what, or changed since the plan. A
  blocker found during apply's rescan, such as a failed pull request lookup, no longer reads as a plain "stale".

## [0.8.2] - 2026-11-20

- **Deleting a clone under a worktree root no longer reports a failure.** A full clone kept beside the worktrees holds
  its own git metadata, so after deleting it apply had nothing left to prune, yet it reported the finding as failed and
  the run exited as partial, which raised the failure notification. Apply now skips the prune when the deletion took the
  git directory with it.

## [0.8.1] - 2026-11-20

- **A worktree folded into another pull request is proven by it.** A branch merged into an integration branch whose PR
  was squash-merged, or a detached checkout of that branch, is no longer blocked as commits on no remote once its own
  PR closes unmerged. Any merged PR whose head holds every local commit proves it, as long as that PR's merge commit is
  on the default branch. Commits made after the fold and uncommitted files still block.
- **A worktree whose `git status` fails is blocked.** A corrupt index used to read as no uncommitted files, so a
  merged checkout with unsaved edits could be planned for deletion.

## [0.8.0] - 2026-11-19

- **A worktree still on a default-branch commit is offered after 1 idle day instead of 7.** A clean checkout whose
  commits are all on the default branch holds nothing it lacks, so branches agents cut and never used no longer pile
  up for a week. A lower `--stale-days` still wins, and a hold or a running process still blocks.
- **A clean worktree with every commit on a remote is low risk.** An open pull request no longer blocks it, since the
  branch and PR stay on the remote and `git worktree add` recreates the worktree. A detached HEAD on a remote commit
  counts too. It is offered after 1 idle day instead of 7. Commits on no remote or uncommitted files still block.

## [0.7.0] - 2026-11-19

- **`keeper apply` deletes at once.** Removals no longer go to a trash that frees nothing until a purge, so the space a
  cleanup reports is free when apply returns. `keeper undo`, `keeper purge` and `--older-days` are gone. Right before
  each deletion apply checks again that no running process works in or holds a file in the path and that no filesystem
  is mounted inside it, and refuses the finding if either is true. Every apply logs each deleted path and its bytes in
  `deleted`. A deleted worktree's git metadata and local branch go with it, the branch only if it has not moved.
- **The trash an older keeper kept is deleted on the first apply or nightly run.** Its measured size is reported first,
  in `oldTrash` and the log. A transaction with a filesystem mounted inside it is kept and named in `oldTrash.errors`.
- **`purgeHook` is now `deleteHook`,** run with the worktree's path right before keeper deletes it. A failing hook keeps
  the worktree and fails that finding.
- **The `trash` action is now `delete`,** and the scan schema version is 8.

## [0.6.0] - 2026-11-16

- **`keeper purge TX...` deletes only the named trash transactions.** It validates the full selection before deleting anything, keeps the existing purge hooks and mount checks, and leaves other recent trash recoverable.
- **`purge` never deletes a filesystem mounted inside the trash.** A directory holding a mount point can be moved into
  the trash, and a recursive delete does not stop at the mount, so purging it would have deleted what that filesystem
  holds. `purge` now reads the kernel's mount table first and keeps any transaction with a mount below it, listing it in
  `failed` with the mount points in `errors`. An unreadable mount table keeps every transaction.
- **Worktrees inside a repository, such as `<repo>/.claude/worktrees`, are scanned.** The worktree scan used to list
  only the directories under the worktree roots, so a worktree an agent created beside its own repository was never
  offered. Each known repository's `git worktree list` is now read too, and those checkouts are judged like any other.
- **`keeper status` reports a schedule it cannot read.** When the systemd user bus is unavailable and no cron entry is
  installed, status names the systemd error instead of saying nothing is scheduled. A keeper cron entry is still found
  when systemd cannot answer.
- **A failed purge hook says why.** The transaction's `errors` entry now names the hook, its exit code and the start
  of what it wrote to stderr, instead of only saying that the hook failed.
- **Claims made from a Codex session record that session.** The audit log names `codex:<session>` rather than the
  short-lived parent process. `KEEPER_ACTOR` still takes precedence, and other shells still record the parent PID.

## [0.5.0] - 2026-11-13

- **`purge` removes trash that holds a read-only directory.** A trashed tree keeps its permissions, and nothing can be
  deleted from a directory without write permission, so one such directory failed the whole purge and left every later
  transaction in the trash. `purge` now gives the directories you own their permissions back and removes them. A
  transaction that still cannot be removed is listed in `failed` with its reason in `errors`, the rest are purged, and
  the command exits 5.
- **A `gh` that never answers no longer hangs the worktree scan.** Each pull request lookup gets one minute. After
  that the scan finishes with a warning naming the repository, and its worktrees stay behind the age window, as with
  any other failed lookup.
- **`keeper plan ID...` and `keeper apply` measure only the findings the plan names.** Planning or applying a few
  agent, build or worktree findings used to walk every other eligible tree in the same category first, which could
  take minutes on a machine with a lot of claimed scratch.

## [0.4.4] - 2026-11-12

- **A stale tree keeper cannot fully remove is blocked instead of half moved.** A move to the trash that has to cross a
  filesystem copies the tree before deleting the source, and a directory without write permission stops that deletion
  partway. The agent and temp scans now report such a tree as blocked, so one fault-injection leftover cannot keep every
  nightly run partial.
- **Trash whose transaction manifest went missing is purged.** An interrupted purge can remove `transaction.json` and
  leave the entries behind, and `transactions` then never finds the directory again, so its space stayed used forever.
  `purge` now deletes any trash directory past the window, with or without a manifest.

## [0.4.3] - 2026-11-09

- **`keeper scan`, `plan` and `apply` are much faster.** The agent and build scans no longer measure output that is
  inside its idle window or held, which was most of a scan's time: on a machine with about 300G of recent agent
  scratch and build output, those two categories went from over a minute to under a second. A blocked agent or build
  row now shows its size as `?`, as a blocked worktree already did. The wizard still measures everything, so its
  space bars keep showing what is waiting.

## [0.4.2] - 2026-11-09

- **An abandoned process that keeps logging is offered for stopping.** The memory scan used to count writes to a
  process's own stdout and stderr as work, so a detached child that retries forever, such as a tunnel whose app quit,
  looked busy as long as it kept appending to the log its supervisor opened. Only writes to other files now keep a
  process from being offered.

## [0.4.1] - 2026-11-08

- **A worktree scan no longer measures every worktree.** Only worktrees that could be planned are sized, and at most
  two `du` walks run at once. Sizing all of several hundred worktrees, eight at a time, kept the machine at a load of
  45 even at idle priority, because the walking happens in the kernel. A blocked worktree now shows its size as `?`.
## [0.4.0] - 2026-11-08

- **A hold lasts one day.** `keeper hold` protects a path for 1 day, and `--days` can only shorten that. Holds made
  by older versions lapse a day after the audit log says they were made, so the week-long holds left by finished agent
  sessions no longer keep most worktrees from ever being offered. An older hold missing from the audit log keeps its
  end date, and the scan warns about it.

## [0.3.2] - 2026-11-08

- **keeper no longer slows down the apps you are using.** Every command now runs at the lowest CPU priority and idle
  disk priority, and the du and git calls a scan starts inherit both. Several agents scanning at once on a busy
  machine used to push the load past 60 on 16 cores; now keeper only uses time the rest of the machine leaves free.

## [0.3.1] - 2026-11-05

- **Finding ids stay the same between scans.** An id now names the thing, such as a worktree's path, rather than its
  state, so ids collected from one scan still work in `keeper plan` minutes later. Each finding also carries a `state`,
  and `apply` still refuses anything whose state moved since it was planned. Plans saved by older versions apply
  nothing, so plan again after upgrading.
- **One bad id no longer aborts a plan.** `keeper plan ID...` skips an id that is gone or blocked, lists each one under
  `skipped` with its reason, plans the rest and exits 5. It fails only when no id could be planned.
- **A failed pull request lookup is reported, not read as "no pull requests".** On a busy machine one failed
  `gh pr list` used to drop the merged proof of every worktree in that repo without a word. The lookup is now retried
  twice, then the scan warns once naming the repo, its worktrees get a blocker saying their pull requests could not be
  listed, and that incomplete result is never reused from the cache. A repo gh cannot serve at all (gh missing, not
  logged in, no GitHub remote) still has no proof and no warning.

## [0.3.0] - 2026-11-04

- **Abandoned processes holding memory are offered for stopping.** The memory scan now names long-lived idle processes
  nobody can reach, such as a test fixture whose runner was killed before its cleanup ran, with the RAM and swap each
  holds. Every signal is required: detached (reparented to init, or to a multiplexer server after its pane closed),
  no CPU over the sample, over 6 hours old, and its script deleted or no file written for 6 hours. Each is a `stop`
  finding (SIGTERM, then SIGKILL), medium risk and planned only by its id. Shells, editors, multiplexer servers,
  systemd services, desktop autostarts and held paths are never offered.
- **Scratch clones can be claimed.** `keeper claim` accepts a git clone under `~/.cache/agent-scratch` or a configured
  agent root, and it is cleaned like any claimed scratch: trashed once stale, restorable with `keeper undo`. A
  repository anywhere else is still refused, now with a message that says it is a repository rather than "too broad".
- **Planning load findings by id is fast.** Load and memory findings are now remembered, though never reused, so
  `keeper plan LOAD-ID...` rescans only the load category instead of every category on the machine. Apply still rescans
  every id it runs.
- **New children stay deprioritised with autogroup off.** A load finding also lowers the session process its work
  hangs from, such as an agent or a pane's shell, so the test runners and linters it starts next inherit the low
  priority. The desktop session and the session that ran keeper are never lowered.
- **Orphans whose terminal closed are offered for stopping.** A process reparented to init, whose stdin is a terminal
  that no longer exists, and that has kept a quarter of a core busy for 30 minutes is a `stop` finding (SIGTERM, then
  SIGKILL), on a quiet machine too. It is medium risk and planned only by its id, and it no longer hides in a renice row.
- **Renice works under autogroup.** With `/proc/sys/kernel/sched_autogroup_enabled` on, the scheduler shares CPU
  between sessions first, so a process's own nice barely moved CPU. A load finding now also lowers its session's
  autogroup, never the desktop's or the caller's, and undo puts the autogroup back.
- **The temp scan leaves a running display alone.** X and session files such as `/tmp/.X1-lock` and `/tmp/.X11-unix`
  are never offered, and any lock file whose PID is still alive is blocked until that process exits.
- **Load findings name the right work.** A group is one command within one process tree, so a dev server in one pane
  and a test run in another, or two agent sessions, are separate rows that renice separately. The session that ran
  keeper is blocked, as keeper itself already was.
- **Busy builds are named even when every worker is young.** A group also counts once its members have used two
  core-minutes, so a build that keeps starting fresh workers is no longer missed.
- **No kernel threads in load findings.** `[kswapd0]` and `[kworker/...]` are left out instead of showing as blocked.
- **Steadier CPU readings.** Load is sampled over a second rather than 200 ms, and `keeper scan --cached` says when
  load or memory were scanned now because they are never cached.
- **Commands refuse options they do not take.** `keeper claim PATH --reason R` used to succeed and drop the reason; it
  now exits with a usage error, as does any option a command does not read.

## [0.2.2] - 2026-11-04

- **A worktree whose PR a bot rebased before merging is proven.** When the merged PR's head is not the local commit,
  keeper compares content: if every file the local commits changed is identical in the PR's merge commit, the
  worktree is finished, so it no longer stays blocked as commits on no remote.
- **Planning by id rescans only what it needs.** `keeper plan ID` rescans just the categories that held those ids in
  the last scan, so a single finding plans in the time its own category takes, without `--category`.
- **Finds what tests and agents leave in the temp dir.** The new `tmp` category offers your entries in `$TMPDIR` or
  `/tmp` once nothing in them has changed for a day and no process has a file, working directory or listening socket
  there. Claude Code's temp dir is judged per session, and a session that is still running is left alone. Each finding
  reports `inodes` as well as bytes, because a tmpfs quota often runs out of inodes first, and thousands of leaked
  `mkdtemp` directories are one finding per name pattern. `keeper auto` applies it, since it is low risk.
- **Large plans move faster.** Apply and undo move paths in batches, so a finding with thousands of paths takes seconds
  rather than minutes.
- **`keeper --help` points agents to the skill.** It names `npx skills add cjber/keeper`, and keeper.cjber.dev serves
  an `llms.txt` for agents.

## [0.2.1] - 2026-11-02

- **AUR publishes before npm.** The release workflow renders and pushes the AUR packages before it publishes to npm, so
  a npm trusted-publisher problem can no longer skip them.
- **On npm.** `npx @cillianb/keeper` and `npm i -g @cillianb/keeper` install this release, with the same
  features as 0.2.0.

## [0.2.0] - 2026-11-02

- **The wizard groups long scans.** Findings are listed under their category with a count and size, a category with
  many rows starts folded, `h`/`l` folds or expands it, `pgup`/`pgdn` pages through the list, and the header shows the
  position. `space` on a category header selects the whole section.

## [0.1.0] - 2026-11-02

First release.

- **Finds what agents leave behind.** Stale worktrees, AUR clones, the pacman cache, orphaned packages, agent output,
  git-ignored build output, old transcripts, package manager caches, Docker leftovers, Timeshift snapshots and
  oversized logs, plus CPU load and memory pressure.
- **Google Files style cleanup, kept off the bulk sweep.** Unused apps, large stale files, old downloads and installer
  leftovers, screenshots and duplicate files are each their own scan category. Apps are only packages with a
  `.desktop` launcher, judged from a last-seen ledger that `keeper sample` records hourly from running processes,
  never from atime. The ledger keeps each hour it sampled, so a timer that stopped or a machine that was off leaves a
  gap and extends the window rather than counting as watched. Until the window is covered the first run shows only the
  largest unseen apps as candidates, quiet and still removable by id, so a big app can go before 90 days. Large files
  and duplicates skip application trees such as Wine prefixes, game libraries, flatpak data and VM stores, and
  duplicates are offered only across different personal document folders. All five categories need an explicit id, so
  `keeper plan --max-risk medium` never takes them in bulk.
- **Proves a worktree finished before it counts as low risk.** A merged pull request that holds every local commit, or
  every commit on the default branch. Repositories with more than 1000 pull requests are covered too. Uncommitted files, unpushed commits, an open pull request, a running process or an
  unfinished rebase, merge, bisect or cherry-pick blocks it.
- **Undoable by default.** Paths move to a trash, `keeper undo` restores them, and `keeper purge` deletes them for good
  and reports the space it measured as freed. Purge deletes a worktree's local branch only if it has not moved, and
  runs an optional `purgeHook`.
- **Leaves data it cannot recreate to a person.** Unused Docker volumes are reported with their Compose projects, never
  removed.
- **Agent first.** JSON output when piped, one error shape, exit codes that name the next step, `keeper hold` and
  `keeper claim` for declaring intent, and `keeper schema` for the whole interface.
- **A terminal wizard** that lists what you can act on first, colours risk and category with your terminal theme's
  palette, and opens in about a second by rescanning only the categories that are due. `g` switches to the disk each
  category holds, with why the rest waits, and to a line of free space over time marked with each apply, purge and
  undo. `r` rescans all.
- **Says how to unblock.** Every blocker names its next step: push the commits, merge or close the PR, wait out the
  age window, or `keeper release` the hold.
- **Free space history.** keeper records free space whenever it runs and hourly with the timer, and
  `keeper history` returns the readings and events as JSON.
- **Light on a busy machine.** Scans run a few processes at a time and walk large directories outside the process, so
  the wizard stays responsive under heavy load. Each category is kept for as long as it stays useful, from never for
  load to six hours for package caches, and `keeper scan --cached` reuses them. Applying rescans only its plan's
  categories.
- **Runs nightly** with `keeper timer install`, applying only low-risk findings. A failed run raises a desktop
  notification, and `keeper status` says whether the nightly runs are healthy and, if not, why.
- **Install from the AUR, npm or as an agent skill**: `paru -S keeper-bin`, `npm i -g @cillianb/keeper`, or
  `npx skills add cjber/keeper`.
