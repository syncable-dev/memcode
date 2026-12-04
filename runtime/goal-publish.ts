import type { AppState, Epic, Project, WorkItem } from "../src/shared";
import { isActive } from "../src/domain";
import { isOnBranch } from "../src/goal-work";
import { primaryRemote, refExists } from "./branch-strategy";
import { childEnv } from "./commands";
import { exec, git, now } from "./local";
import { mergeOrUndo, type GoalUpdates, type ReadChanges } from "./goal-updates";
import type { BuildVerdict } from "./goal-build";
import { refetchIfRaced } from "./remote-fetch";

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

/** A goal's branch with teammates' work in: a commit that can be built, then pushed. */
export type Prepared =
  | { state: "ready"; revision: string; broughtIn: boolean }
  | Exclude<ShareResult, { state: "published" }>;

/** Fetches the goal's branch and merges in what teammates pushed. Nothing is pushed. */
export async function bringInForPush(
  cwd: string,
  target: { remote: string; branch: string },
): Promise<Prepared> {
  const { remote, branch } = target;
  let theirs: string | undefined;
  try {
    theirs = await fetchBranch(cwd, remote, branch);
  } catch (error) {
    return { state: "held", reason: `Couldn't reach ${remote}: ${firstLine(error)}` };
  }
  let broughtIn = false;
  if (theirs && !(await isAncestor(cwd, theirs, "HEAD"))) {
    let conflicts: string[];
    try {
      conflicts = await mergeOrUndo(cwd, theirs, `${remote}/${branch}`, undefined, true);
    } catch (error) {
      return {
        state: "held",
        reason: `Uncommitted work here is in the way of your team's changes: ${firstLine(error)}`,
      };
    }
    if (conflicts.length) return { state: "conflicts", files: conflicts, target: theirs };
    broughtIn = true;
  }
  const revision = await git(cwd, ["rev-parse", "HEAD"]);
  return { state: revision === theirs ? "current" : "ready", revision, broughtIn };
}

/** Pushes one commit as the goal's branch. "moved": the remote refused because teammates pushed meanwhile. */
export async function pushRevision(
  cwd: string,
  target: { remote: string; branch: string },
  revision: string,
): Promise<"pushed" | "moved"> {
  try {
    await remoteGit(cwd, ["push", "-q", target.remote, `${revision}:refs/heads/${target.branch}`]);
    return "pushed";
  } catch (error) {
    if (/rejected|non-fast-forward|fetch first/i.test((error as Error).message)) return "moved";
    throw error;
  }
}

const pushAttempts = 3;
const keptMoving =
  "The branch kept moving while it was pushed. It is published when the next task finishes.";

/**
 * Brings in what teammates pushed to the goal's branch, then pushes it. A push that is
 * refused because the branch moved is followed by another fetch, a few times over.
 */
export async function shareBranch(
  cwd: string,
  target: { remote: string; branch: string },
): Promise<ShareResult> {
  let broughtIn = false;
  for (let attempt = 0; attempt < pushAttempts; attempt++) {
    const prepared = await bringInForPush(cwd, target);
    if (prepared.state === "conflicts" || prepared.state === "held") return prepared;
    broughtIn ||= prepared.broughtIn;
    if (prepared.state === "current") return { ...prepared, broughtIn };
    try {
      if ((await pushRevision(cwd, target, prepared.revision)) === "pushed")
        return { state: "published", revision: prepared.revision, broughtIn };
    } catch (error) {
      return { state: "held", reason: `Couldn't push to ${target.remote}: ${firstLine(error)}` };
    }
  }
  return { state: "held", reason: keptMoving };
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
    await refetchIfRaced(() =>
      remoteGit(cwd, ["fetch", "-q", remote, `+refs/heads/${branch}:${ref}`]),
    );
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
  // Opening the goal to review may have brought it here a moment ago, or be doing so right now.
  const isHere = () => refExists(cwd, `refs/heads/${branch}`);
  if (!(await isHere()))
    await git(cwd, ["branch", "--track", branch, `refs/remotes/${remote}/${branch}`]).catch(
      async (error: Error) => {
        if (!(await isHere())) throw error;
      },
    );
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
  /**
   * Builds and tests one commit of the goal on a clean copy. Nothing when the project
   * has no build and test command: its work is then shared unchecked.
   */
  build?: (input: { project: Project; folder: string; revision: string }) => Promise<BuildVerdict | undefined>;
  /** Sends a task's worker this as its next instruction. */
  askWorker?: (task: WorkItem, text: string) => void;
}

/** A goal's branch, ready on this computer to be built and pushed. */
interface Candidate {
  epic: Epic;
  project: Project;
  folder: string;
  target: { remote: string; branch: string };
  revision: string;
  broughtIn: boolean;
  /** The remote has it already: there is nothing to build or push. */
  current: boolean;
}

/** How often in a row a task's worker is asked to fix a build before it waits for a person. */
const fixAsks = 2;

/**
 * On a project that publishes at finish, a worker's finished turn sends its goal's work
 * to the team: once no other worker is editing the goal here, each finished task is
 * committed, teammates' work is brought in and the branch is pushed. A running worker's
 * files never change under it.
 */
export class GoalPublisher {
  constructor(private deps: GoalPublishDependencies) {}

  async workerEnded(task: WorkItem): Promise<void> {
    for (let round = 0; round < pushAttempts; round++) {
      const candidate = await this.inTurn(task, () => this.prepare(task));
      if (!candidate) return;
      // Built with nobody kept out of the project's folders: workers go on meanwhile.
      const verdict = candidate.current ? undefined : await this.build(candidate);
      if (verdict?.state === "failed") return this.broken(candidate, task, verdict);
      const pushed = await this.inTurn(task, () => this.push(candidate, verdict));
      if (pushed === "moved") continue;
      // The work is on the remote either way: a pull request that can't be opened says so beside it.
      if (pushed === "pushed")
        await this.deps.pullRequestFor?.(candidate.epic.id).catch((error) =>
          this.note(candidate.epic, {
            ...candidate.epic.publishing!,
            reason: `The pull request didn't open: ${firstLine(error)}`,
          }),
        );
      return;
    }
  }

  private inTurn<T>(task: WorkItem, work: () => Promise<T>): Promise<T> {
    return this.deps.exclusive ? this.deps.exclusive(task.projectId, work) : work();
  }

  /**
   * Commits the finished tasks and brings teammates' work in. Whether anyone is editing
   * is read here, with the folder's turn held: a worker let in before it keeps its files.
   * Answers nothing when there is nothing to push now, and notes why.
   */
  private async prepare(task: WorkItem): Promise<Candidate | undefined> {
    const state = this.deps.state();
    const epic = state.epics.find((item) => item.id === task.epicId);
    const project = state.projects.find((item) => item.id === task.projectId);
    const folder = task.run.workspace;
    if (!epic?.branch || !folder || !project?.publishAtFinish || project.example) return;
    // A worker that failed or was stopped holds its work; a merge being resolved ends first.
    if (task.run.state !== "finished" || epic.resolving) return;
    const onBranch = state.tasks.filter((item) => isOnBranch(item, epic));
    const running = onBranch.filter(isActive);
    if (running.length) {
      await this.note(epic, {
        state: "held",
        reason: `Pushes when ${running.map((item) => item.identifier).join(" and ")} ${running.length === 1 ? "finishes" : "finish"}.`,
      });
      return;
    }
    // No remote, or a folder that is gone since: there is nowhere to publish from or to.
    const remote = await primaryRemote(folder).catch(() => undefined);
    if (!remote) return;
    const target = { remote, branch: epic.branch };
    try {
      await commitTaskFiles(folder, await this.finished(onBranch));
      const prepared = await bringInForPush(folder, target);
      if (prepared.state === "conflicts") {
        const forPerson = await this.deps.updates.resolveTeamWork(epic, task, { ...prepared, folder });
        await this.note(epic, {
          state: "held",
          reason: forPerson
            ? `Waiting for you to pick a version of ${forPerson} ${forPerson === 1 ? "file" : "files"}.`
            : `${task.identifier} is bringing in your team's changes.`,
        });
        return;
      }
      if (prepared.state === "held") {
        await this.note(epic, prepared);
        return;
      }
      return { epic, project, folder, target, ...prepared, current: prepared.state === "current" };
    } catch (error) {
      await this.note(epic, { state: "held", reason: firstLine(error) });
    }
  }

  /** A build that can't run is not a reason to keep finished work from the team. */
  private build(candidate: Candidate): Promise<BuildVerdict | undefined> {
    const { project, folder, revision } = candidate;
    return (
      this.deps.build?.({ project, folder, revision }).catch(() => undefined) ??
      Promise.resolve(undefined)
    );
  }

  /** Pushes what was built. "moved": teammates pushed meanwhile, so it is brought in and built again. */
  private async push(
    candidate: Candidate,
    verdict?: BuildVerdict,
  ): Promise<"pushed" | "moved" | "held"> {
    const { epic, folder, target, revision } = candidate;
    try {
      if (!candidate.current && (await pushRevision(folder, target, revision)) === "moved")
        return "moved";
    } catch (error) {
      await this.note(epic, {
        state: "held",
        reason: `Couldn't push to ${target.remote}: ${firstLine(error)}`,
      });
      return "held";
    }
    const built =
      verdict?.state === "passed"
        ? { command: verdict.command, ...(verdict.durationMs ? { durationMs: verdict.durationMs } : {}) }
        : // Nothing new was pushed: what was built before still stands.
          candidate.current && epic.publishing?.revision === revision
          ? epic.publishing.built
          : undefined;
    await this.note(epic, { state: "published", revision, ...(built ? { built } : {}) });
    return "pushed";
  }

  /**
   * The goal's work doesn't build, so it stays on this computer. The worker that just
   * finished is asked to fix it, a couple of times; after that it waits for a person.
   */
  private async broken(candidate: Candidate, task: WorkItem, verdict: BuildVerdict): Promise<void> {
    const { epic } = candidate;
    const before = epic.publishing;
    const asked = before?.state === "broken" && before.taskId === task.id ? (before.asked ?? 0) : 0;
    const ask = asked < fixAsks ? this.deps.askWorker : undefined;
    await this.note(epic, {
      state: "broken",
      revision: candidate.revision,
      reason: ask
        ? `Not shared yet: the build fails. ${task.identifier}'s worker is fixing it.`
        : `Not shared yet: the build still fails. Open ${task.identifier} to fix it.`,
      ...(verdict.output ? { output: verdict.output } : {}),
      taskId: task.id,
      asked: asked + (ask ? 1 : 0),
    });
    ask?.(task, buildBrief(verdict, candidate.broughtIn));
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

const outputForWorker = 4000;

/** What the worker that fixes a failing build is told. */
function buildBrief(verdict: BuildVerdict, broughtIn: boolean): string {
  const command = verdict.command.join(" ");
  const how = verdict.timedOut
    ? "did not finish in time"
    : `ended with exit code ${verdict.exitCode ?? "unknown"}`;
  return [
    `This goal's finished work has not been shared with your team yet, because the project's build and test command (${command}) ${how}.`,
    broughtIn
      ? "Your team's latest changes were brought into this folder first, so the failure may come from how their changes and yours fit together."
      : "",
    "Fix it so that the command passes. Do not undo what teammates changed unless that is the fix.",
    verdict.output ? `The end of its output:\n\n${verdict.output.slice(-outputForWorker)}` : "",
    "Do not run git commit, merge or push: MemCode commits and shares the work when you end.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
