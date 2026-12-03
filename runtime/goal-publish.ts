import type { AppState, Epic, WorkItem } from "../src/shared";
import { isActive } from "../src/domain";
import { isOnBranch } from "../src/goal-work";
import { primaryRemote } from "./branch-strategy";
import { childEnv } from "./commands";
import { exec, git, now } from "./local";
import { mergeOrUndo, type GoalUpdates, type ReadChanges } from "./goal-updates";

/**
 * Publishing a goal's work on a shared project (ADR-0002): each finished task's files in
 * a commit of their own, what teammates pushed meanwhile brought in, and the goal's one
 * branch pushed. Nothing is forced and nothing published is rewritten.
 */

/** A task whose worker finished, and the files it changed, by their path in the project. */
export interface FinishedTask {
  identifier: string;
  title: string;
  finishedAt: string;
  files: string[];
}

const literal = (path: string) => `:(literal)${path}`;
const insideProject = (path: string) =>
  !!path && !path.startsWith("/") && !/^[A-Za-z]:/.test(path) && !path.split(/[\\/]/).includes("..");

const lines = (output: string) => output.split("\n").filter(Boolean);

/** Which of these files differ from the last commit: changed, new or deleted. */
async function changedAmong(cwd: string, files: string[]): Promise<string[]> {
  const wanted = [...new Set(files.filter(insideProject))];
  if (!wanted.length) return [];
  const paths = wanted.map(literal);
  // Plain names, one a line; a path Git has to quote is left for the person.
  const [tracked, untracked] = await Promise.all([
    git(cwd, ["diff", "--name-only", "--no-renames", "HEAD", "--", ...paths]),
    git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ...paths]),
  ]);
  const changed = new Set([...lines(tracked), ...lines(untracked)]);
  return wanted.filter((file) => changed.has(file));
}

/**
 * Commits each finished task's files in a commit of its own, in the order the tasks
 * finished. A file two of them changed goes with the one that finished last. What no
 * finished task changed stays uncommitted. Answers how many commits it made.
 */
export async function commitTaskFiles(cwd: string, tasks: FinishedTask[]): Promise<number> {
  const ordered = [...tasks].sort((a, b) => a.finishedAt.localeCompare(b.finishedAt));
  let commits = 0;
  for (const [index, task] of ordered.entries()) {
    const later = new Set(ordered.slice(index + 1).flatMap((item) => item.files));
    const files = await changedAmong(
      cwd,
      task.files.filter((file) => !later.has(file)),
    );
    if (!files.length) continue;
    const paths = files.map(literal);
    await git(cwd, ["add", "-A", "--", ...paths]);
    await git(cwd, ["commit", "-q", "-m", `${task.identifier}: ${task.title}`, "--", ...paths]);
    commits++;
  }
  return commits;
}

export type ShareResult =
  /** The remote has this computer's commits now. */
  | { state: "published"; revision: string; broughtIn: boolean }
  /** There was nothing to push. */
  | { state: "current"; revision: string; broughtIn: boolean }
  /** Teammates changed the same lines: the merge is left in the folder for a worker. */
  | { state: "conflicts"; files: string[]; target: string }
  /** Not published this time; the reason is for the person. */
  | { state: "held"; reason: string };

const pushAttempts = 3;

/**
 * Brings in what teammates pushed to the goal's branch, then pushes it. A push that is
 * refused because the branch moved is followed by another fetch, a few times over.
 */
export async function shareBranch(
  cwd: string,
  target: { remote: string; branch: string },
): Promise<ShareResult> {
  const { remote, branch } = target;
  let broughtIn = false;
  for (let attempt = 0; attempt < pushAttempts; attempt++) {
    let theirs: string | undefined;
    try {
      theirs = await fetchBranch(cwd, remote, branch);
    } catch (error) {
      return { state: "held", reason: `Couldn't reach ${remote}: ${firstLine(error)}` };
    }
    if (theirs && !(await isAncestor(cwd, theirs, "HEAD"))) {
      let conflicts: string[];
      try {
        conflicts = await mergeOrUndo(cwd, theirs, `${remote}/${branch}`, undefined, true);
      } catch (error) {
        return {
          state: "held",
          reason: `Work here that isn't committed yet is in the way of your team's changes: ${firstLine(error)}`,
        };
      }
      if (conflicts.length) return { state: "conflicts", files: conflicts, target: theirs };
      broughtIn = true;
    }
    const revision = await git(cwd, ["rev-parse", "HEAD"]);
    if (revision === theirs) return { state: "current", revision, broughtIn };
    try {
      if (await push(cwd, remote, branch)) return { state: "published", revision, broughtIn };
    } catch (error) {
      return { state: "held", reason: `Couldn't push to ${remote}: ${firstLine(error)}` };
    }
  }
  return {
    state: "held",
    reason: "The branch kept moving while it was pushed. It is published when the next task finishes.",
  };
}

const networkTimeoutMs = 30_000;

/**
 * Git talking to the remote: stopped after half a minute and never left waiting for a
 * password, so a network that hangs can't hold up a worker or the folder's turn.
 */
async function remoteGit(cwd: string, args: string[]): Promise<void> {
  await exec("git", args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    timeout: networkTimeoutMs,
    env: { ...childEnv(), GIT_TERMINAL_PROMPT: "0" },
  });
}

const firstLine = (error: unknown) =>
  ((error as Error).message ?? String(error)).split("\n").find((line) => line.trim())?.trim() ?? "";

/** The remote branch's commit after a fetch, or nothing when the remote has no such branch. */
async function fetchBranch(cwd: string, remote: string, branch: string): Promise<string | undefined> {
  const ref = `refs/remotes/${remote}/${branch}`;
  try {
    await remoteGit(cwd, ["fetch", "-q", remote, `+refs/heads/${branch}:${ref}`]);
  } catch (error) {
    if (/couldn't find remote ref|could not find remote ref/i.test((error as Error).message))
      return undefined;
    throw error;
  }
  return git(cwd, ["rev-parse", ref]);
}

/**
 * Makes a goal's branch that another computer published this computer's too, so both
 * work on the one branch. False when the remote doesn't have it, or can't be reached:
 * the goal then gets a branch of its own here, as before.
 */
export async function joinPublishedBranch(cwd: string, branch: string): Promise<boolean> {
  const remote = await primaryRemote(cwd);
  if (!remote) return false;
  const theirs = await fetchBranch(cwd, remote, branch).catch(() => undefined);
  if (!theirs) return false;
  await git(cwd, ["branch", "--track", branch, `refs/remotes/${remote}/${branch}`]);
  return true;
}

/**
 * Before a worker starts in a goal's folder that nobody is editing: what teammates
 * published comes in. Work that would conflict, or that uncommitted edits are in the way
 * of, is left for when the task finishes, where its worker reconciles it.
 */
export async function bringInTeamWork(cwd: string, branch: string): Promise<boolean> {
  try {
    const remote = await primaryRemote(cwd);
    const theirs = remote ? await fetchBranch(cwd, remote, branch) : undefined;
    if (!theirs || (await isAncestor(cwd, theirs, "HEAD"))) return false;
    return (await mergeOrUndo(cwd, theirs, `${remote}/${branch}`)).length === 0;
  } catch {
    return false;
  }
}

const isAncestor = (cwd: string, commit: string, of: string) =>
  git(cwd, ["merge-base", "--is-ancestor", commit, of]).then(
    () => true,
    () => false,
  );

/** False when the remote refused because the branch moved; anything else is an error. */
async function push(cwd: string, remote: string, branch: string): Promise<boolean> {
  try {
    await remoteGit(cwd, ["push", "-q", "-u", remote, `HEAD:refs/heads/${branch}`]);
    return true;
  } catch (error) {
    if (/rejected|non-fast-forward|fetch first/i.test((error as Error).message)) return false;
    throw error;
  }
}

export interface GoalPublishDependencies {
  state: () => AppState;
  changed: () => Promise<void>;
  readChanges: ReadChanges;
  /** Hands teammates' conflicting work to the worker that just finished. */
  updates: Pick<GoalUpdates, "resolveTeamWork">;
  /** Opens the goal's draft pull request once its branch is on the remote, or notes the push on the one it has. */
  pullRequestFor?: (epicId: string) => Promise<void>;
  /** Runs work when nothing else is entering or changing the project's folders. */
  exclusive?: <T>(projectId: string, work: () => Promise<T>) => Promise<T>;
}

/**
 * On a project that publishes at finish, a worker's finished turn sends its goal's work
 * to the team: once no other worker is editing the goal here, each finished task is
 * committed, teammates' work is brought in and the branch is pushed. A running worker's
 * files never change under it.
 */
export class GoalPublisher {
  constructor(private deps: GoalPublishDependencies) {}

  async workerEnded(task: WorkItem): Promise<void> {
    const publish = () => this.publish(task);
    return this.deps.exclusive ? this.deps.exclusive(task.projectId, publish) : publish();
  }

  /** Whether anyone is editing is read here, with the folder's turn held: a worker let in before it keeps its files. */
  private async publish(task: WorkItem): Promise<void> {
    const state = this.deps.state();
    const epic = state.epics.find((item) => item.id === task.epicId);
    const project = state.projects.find((item) => item.id === task.projectId);
    const folder = task.run.workspace;
    if (!epic?.branch || !folder || !project?.publishAtFinish || project.example) return;
    // A worker that failed or was stopped holds its work; a merge being resolved ends first.
    if (task.run.state !== "finished" || epic.resolving) return;
    const onBranch = state.tasks.filter((item) => isOnBranch(item, epic));
    const running = onBranch.filter(isActive);
    if (running.length)
      return this.note(epic, {
        state: "held",
        reason: `Publishes when ${running.map((item) => item.identifier).join(" and ")} ${running.length === 1 ? "finishes" : "finish"}.`,
      });
    // No remote, or a folder that is gone since: there is nowhere to publish from or to.
    const remote = await primaryRemote(folder).catch(() => undefined);
    if (!remote) return;
    let revision: string;
    try {
      await commitTaskFiles(folder, await this.finished(onBranch));
      const shared = await shareBranch(folder, { remote, branch: epic.branch });
      if (shared.state === "conflicts") {
        await this.deps.updates.resolveTeamWork(epic, task, { ...shared, folder });
        return this.note(epic, {
          state: "held",
          reason: `${task.identifier} is bringing in your team's changes.`,
        });
      }
      if (shared.state === "held") return this.note(epic, shared);
      revision = shared.revision;
    } catch (error) {
      return this.note(epic, { state: "held", reason: firstLine(error) });
    }
    await this.note(epic, { state: "published", revision });
    // The work is on the remote either way: a pull request that can't be opened says so beside it.
    await this.deps.pullRequestFor?.(epic.id).catch((error) =>
      this.note(epic, {
        state: "published",
        revision,
        reason: `The pull request couldn't be opened: ${firstLine(error)}`,
      }),
    );
  }

  /** The finished tasks on the branch, each with the files its worker changed. */
  private finished(onBranch: WorkItem[]): Promise<FinishedTask[]> {
    return Promise.all(
      onBranch
        .filter((item) => item.run.state === "finished" && item.run.finishedAt)
        .map(async (item) => ({
          identifier: item.identifier,
          title: item.title,
          finishedAt: item.run.finishedAt!,
          files: (await this.deps.readChanges(item)).checkpoints.flatMap((checkpoint) =>
            checkpoint.files.map((file) => file.path),
          ),
        })),
    );
  }

  private async note(
    epic: Epic,
    standing: Omit<NonNullable<Epic["publishing"]>, "at">,
  ): Promise<void> {
    epic.publishing = { ...standing, at: now() };
    await this.deps.changed();
  }
}
