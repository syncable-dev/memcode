import { randomUUID } from "node:crypto";
import { access, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { AppState, Epic, WorkItem } from "../src/shared";
import type { WorkerChanges } from "../src/changes";
import { isActive, isQuickChanges } from "../src/domain";
import { isOnBranch } from "../src/goal-work";
import {
  detectBranchStrategy,
  integrationCommit,
  primaryRemote,
} from "./branch-strategy";
import { redoWaitingLine } from "../src/team-work";
import { childEnv, exec, git, now } from "./local";
import { keepSide, wholeFileConflicts } from "./team-conflicts";

export type ReadChanges = (task: WorkItem) => Promise<WorkerChanges>;

/** How teammates' work on a goal's own branch is named where a base's name would stand. */
export const teamBranch = "the team's branch";
type Register = (
  method: string,
  schema: z.ZodType,
  handler: (input: any) => unknown,
) => void;

export interface GoalUpdateDependencies {
  state: () => AppState;
  changed: () => Promise<void>;
  /** Re-verifies the goal's code graph after its branch moved (about a minute). */
  refreshGraph?: (epicId: string) => Promise<void>;
  /** Sends a task's worker this as its next instruction. */
  askWorker?: (task: WorkItem, text: string) => void;
  readChanges?: ReadChanges;
  /** Teammates' work is in, settled by the person alone: the goal can be published. */
  teamWorkIn?: (task: WorkItem) => Promise<void>;
}
export interface GoalUpdateResult {
  merged: boolean;
  savedWork: boolean;
  conflicts?: string[];
}

export function registerGoalUpdates(register: Register, updates: GoalUpdates) {
  register(
    "epic:update-from-base",
    z.object({ epicId: z.string().min(1).max(200) }).strict(),
    (input) => updates.updateFromBase(input.epicId),
  );
  register(
    "epic:resolve-update",
    z.object({ epicId: z.string().min(1).max(200) }).strict(),
    (input) => updates.resolveWithWorker(input.epicId),
  );
  register(
    "epic:undo-update",
    z.object({ epicId: z.string().min(1).max(200) }).strict(),
    (input) => updates.undo(input.epicId),
  );
  register(
    "epic:merge-without-redo",
    z.object({ epicId: z.string().min(1).max(200) }).strict(),
    (input) => updates.mergeWithoutRedo(input.epicId),
  );
  register(
    "epic:choose-team-file",
    z
      .object({
        epicId: z.string().min(1).max(200),
        file: z.string().min(1).max(4000),
        side: z.enum(["mine", "theirs"]),
        redo: z.boolean().optional(),
      })
      .strict(),
    (input) => updates.chooseTeamFile(input.epicId, input.file, input.side, input.redo),
  );
}

/** Brings a goal up to date with its integration branch, only when the person asks. */
export class GoalUpdates {
  constructor(private deps: GoalUpdateDependencies) {}

  async updateFromBase(epicId: string): Promise<GoalUpdateResult> {
    const { epic, worktree } = this.target(epicId);
    if (epic.resolving) throw new Error(stillResolving(epic.resolving));
    const base = epic.baseBranch ?? (await detectBranchStrategy(worktree)).base;
    const target = await integrationCommit(worktree, {
      base,
      remote: await primaryRemote(worktree),
    });
    if (await contains(worktree, target)) {
      delete epic.updateNeeded;
      await this.deps.changed();
      return { merged: false, savedWork: false };
    }
    const savedWork = await saveWork(worktree, base);
    const conflicts = await bringIn(worktree, epic, target, base);
    if (conflicts.length) {
      await this.deps.changed();
      return { merged: false, savedWork, conflicts };
    }
    await this.deps.changed();
    void this.deps.refreshGraph?.(epicId).catch(() => {});
    return { merged: true, savedWork };
  }

  /**
   * Brings the base in and leaves what conflicts in the goal's folder for one of its
   * workers to resolve. The merge is committed when that worker ends and no conflict is
   * left; until then it can be undone.
   */
  async resolveWithWorker(
    epicId: string,
  ): Promise<{ merged: boolean; savedWork: boolean; asked?: string }> {
    const { epic, worktree, tasks } = this.target(epicId);
    const ask = this.deps.askWorker;
    if (!ask) throw new Error("Workers are not available.");
    let savedWork = false;
    if (epic.resolving) {
      const { resolving } = epic;
      const left = await this.left(resolving, worktree);
      // Without a marker it is resolved only if the worker got to its end, and redid what it was to redo.
      const ended = tasks.some((task) => task.id === resolving.taskId && isDone(task));
      if (!left.length && ended && !(await notRedone(resolving, worktree))) {
        await this.commit(epic, worktree);
        return { merged: true, savedWork };
      }
      if (left.length) resolving.files = left;
    } else {
      const base = epic.baseBranch ?? (await detectBranchStrategy(worktree)).base;
      const target = await integrationCommit(worktree, {
        base,
        remote: await primaryRemote(worktree),
      });
      savedWork = await saveWork(worktree, base);
      const files = await bringIn(worktree, epic, target, base, true);
      if (!files.length) {
        await this.deps.changed();
        void this.deps.refreshGraph?.(epicId).catch(() => {});
        return { merged: true, savedWork };
      }
      epic.resolving = { base, target, files, since: now(), taskId: "", folder: worktree };
      await this.refuseWholeFiles(epic, worktree);
    }
    const resolving = epic.resolving!;
    const task = await this.askToFinish(
      epic,
      resolving.folder ?? worktree,
      await this.closestTo(tasks, resolving.files),
    );
    await this.deps.changed();
    return { merged: false, savedWork, asked: task.identifier };
  }

  /**
   * Teammates' work on the goal's own branch was merged in and conflicts; the merge is in
   * the folder. A file one side deleted or replaced whole waits for the person, who says
   * which version goes on. Lines both sides changed go to the worker that just finished:
   * it knows what its change was for. The merge is committed once nothing is left.
   * Answers how many files wait for the person; with none, the worker has it.
   */
  async resolveTeamWork(
    epic: Epic,
    task: WorkItem,
    merge: { target: string; files: string[]; folder: string },
  ): Promise<number> {
    const ask = this.deps.askWorker;
    if (!ask) throw new Error("Workers are not available.");
    epic.resolving = {
      base: teamBranch,
      target: merge.target,
      files: merge.files,
      since: now(),
      taskId: task.id,
      folder: merge.folder,
      shared: true,
    };
    const choices = await wholeFileConflicts(merge.folder, merge.files, hasConflict);
    if (choices.length) epic.resolving.choices = choices;
    else ask(task, conflictBrief(epic.resolving));
    await this.deps.changed();
    return choices.length;
  }

  /**
   * The person settles a file one side deleted or replaced whole. With `redo`, the other
   * side's change to it is still needed and is redone in the kept version. After the last
   * file, a worker gets what is left: lines both sides changed in other files, and the
   * changes to redo. With nothing left, the merge is committed and the goal's work goes
   * on to be published.
   */
  async chooseTeamFile(
    epicId: string,
    file: string,
    side: "mine" | "theirs",
    redo = false,
  ): Promise<{ left: number; asked?: string; merged?: boolean; redoing?: boolean }> {
    const epic = this.goal(epicId);
    const resolving = epic.resolving;
    const choice = resolving?.choices?.find((item) => item.file === file);
    if (!resolving || !choice) throw new Error(`${file} isn't waiting for a choice any more.`);
    const folder = resolving.folder ?? this.target(epicId).worktree;
    await keepSide(folder, choice, side);
    // A side that only deleted the file, or changed a picture, left nothing a worker could redo.
    if (redo && (await droppedChange(folder, { file, kept: side })))
      resolving.redo = [...(resolving.redo ?? []), { file, kept: side }];
    const left = resolving.choices!.filter((item) => item !== choice);
    resolving.files = resolving.files.filter((item) => item !== file);
    if (left.length) {
      resolving.choices = left;
      await this.deps.changed();
      return { left: left.length };
    }
    delete resolving.choices;
    const task = this.deps.state().tasks.find((item) => item.id === resolving.taskId);
    if (resolving.files.length || resolving.redo?.length) {
      const worker = await this.askToFinish(epic, folder, task);
      await this.deps.changed();
      return {
        left: 0,
        asked: worker.identifier,
        ...(resolving.redo?.length ? { redoing: true } : {}),
      };
    }
    await this.commit(epic, folder);
    if (task) await this.deps.teamWorkIn?.(task);
    return { left: 0, merged: true };
  }

  /** The task whose worker would redo a change to this file, by its identifier. */
  async redoWorker(epicId: string, file: string): Promise<string | undefined> {
    const epic = this.goal(epicId);
    const asked = this.deps.state().tasks.find((item) => item.id === epic.resolving?.taskId);
    return ((await this.whoChanged(epic, [file])) ?? asked)?.identifier;
  }

  /**
   * Hands a worker what is left of a merge. A change to redo goes to the task that made
   * it; without one, to `task`. The merge is committed when that worker ends.
   */
  private async askToFinish(
    epic: Epic,
    folder: string,
    task: WorkItem | undefined,
  ): Promise<WorkItem> {
    const resolving = epic.resolving!;
    const redone = (resolving.redo ?? []).map((item) => item.file);
    const worker = (await this.whoChanged(epic, redone)) ?? task;
    if (!worker || !this.deps.askWorker) throw new Error("Workers are not available.");
    resolving.taskId = worker.id;
    if (redone.length) resolving.redoFrom = await heldIn(folder);
    this.deps.askWorker(worker, await finishBrief(resolving, folder));
    // "Waiting for you to pick a version" is over; the goal's merge says what goes on now.
    if (resolving.shared && epic.publishing?.state === "held") delete epic.publishing.reason;
    return worker;
  }

  /** A file deleted on one side, or not text, shows nothing a worker could resolve: the merge is taken out. */
  private async refuseWholeFiles(epic: Epic, worktree: string): Promise<void> {
    const resolving = epic.resolving!;
    const marked = await this.left(resolving, worktree);
    const whole = resolving.files.filter((file) => !marked.includes(file));
    if (!whole.length) return;
    await git(worktree, ["merge", "--abort"]);
    delete epic.resolving;
    await this.deps.changed();
    throw new Error(
      `${whole.join(", ")}: one side deleted or replaced the whole file, so a worker cannot resolve it. Nothing was changed. Merge ${resolving.base} into ${epic.branch ?? "the goal's branch"} yourself, then go on here.`,
    );
  }
  /**
   * A worker's turn ended: what it was bringing in is committed once nothing conflicts.
   * A worker that was to redo a change and left the folder as it found it has not redone
   * it: the merge stays open, for the person to ask again, undo it or merge without it.
   */
  async workerEnded(task: WorkItem): Promise<void> {
    const epic = this.deps.state().epics.find((item) => item.id === task.epicId);
    if (!epic?.resolving || epic.resolving.taskId !== task.id || !task.run.workspace)
      return;
    const left = await this.left(epic.resolving, task.run.workspace);
    if (left.length) {
      epic.resolving.files = left;
      await this.deps.changed();
    } else if (isDone(task) && !(await notRedone(epic.resolving, task.run.workspace)))
      await this.commit(epic, task.run.workspace);
  }
  /** The person drops the change a worker was to redo: the merge is committed as picked. */
  async mergeWithoutRedo(epicId: string): Promise<void> {
    const epic = this.goal(epicId);
    const { resolving } = epic;
    if (!resolving?.redo?.length || resolving.choices?.length || resolving.files.length)
      throw new Error("This goal has nothing waiting to be redone.");
    this.assertIdle(epicId);
    const task = this.deps.state().tasks.find((item) => item.id === resolving.taskId);
    await this.commit(epic, resolving.folder ?? this.target(epicId).worktree);
    if (task) await this.deps.teamWorkIn?.(task);
  }
  async undo(epicId: string): Promise<void> {
    const epic = this.goal(epicId);
    const { resolving } = epic;
    if (!resolving) return;
    this.assertIdle(epicId);
    const folder = resolving.folder ?? this.target(epicId).worktree;
    // Ended in the folder already, or gone with it: there is nothing to take out.
    if (await isMerging(folder).catch(() => false))
      await git(folder, ["merge", "--abort"]).catch(async (error: Error) => {
        const changed = /Entry '([^']+)' not uptodate/.exec(error.message)?.[1];
        if (!changed) throw error;
        throw new Error(
          `${changed} was changed as well while the conflict was resolved, and taking the update out would lose that. Ask again to have it finished.`,
        );
      });
    delete epic.resolving;
    await this.deps.changed();
  }
  /** Which of the files still hold a conflict. */
  private async left(
    resolving: NonNullable<Epic["resolving"]>,
    worktree: string,
  ): Promise<string[]> {
    const checked = await Promise.all(
      resolving.files.map(async (file) =>
        (await hasConflict(join(worktree, file))) ? [file] : [],
      ),
    );
    return checked.flat();
  }
  private async commit(epic: Epic, worktree: string): Promise<void> {
    const { base, target } = epic.resolving!;
    const merging = await isMerging(worktree);
    if (!merging && !(await contains(worktree, target))) {
      delete epic.resolving;
      await this.deps.changed();
      throw new Error(
        `The merge of ${base} was ended in the goal's folder. Its files are as they were left there. Bring ${base} into this goal again.`,
      );
    }
    if (merging) {
      await git(worktree, ["add", "-A"]);
      await git(worktree, ["commit", "--no-edit", "-m", `Update from ${base}`]);
    }
    // Teammates' work on the goal's own branch says nothing about where its base is.
    if (!epic.resolving!.shared) {
      epic.baseRevision = target;
      delete epic.mergedRevision;
      delete epic.updateNeeded;
    }
    delete epic.resolving;
    await this.deps.changed();
    void this.deps.refreshGraph?.(epic.id).catch(() => {});
  }
  /** The task that changed most of these files knows best what they should do. */
  private async closestTo(tasks: WorkItem[], files: string[]): Promise<WorkItem> {
    return (await this.byFilesChanged(tasks, files))[0].task;
  }
  /** The task on this computer that changed these files, when one did. */
  private async whoChanged(epic: Epic, files: string[]): Promise<WorkItem | undefined> {
    if (!files.length) return undefined;
    const here = this.deps
      .state()
      .tasks.filter((task) => isOnBranch(task, epic) && task.run.workspace);
    const closest = (await this.byFilesChanged(here, files))[0];
    return closest?.count ? closest.task : undefined;
  }
  /** Tasks by how many of the files they changed, the latest to finish first among equals. */
  private async byFilesChanged(
    tasks: WorkItem[],
    files: string[],
  ): Promise<Array<{ task: WorkItem; count: number }>> {
    const counted = await Promise.all(
      tasks.map(async (task) => {
        const changes = await this.deps.readChanges?.(task).catch(() => undefined);
        const own = new Set(
          changes?.checkpoints.flatMap((item) => item.files.map((file) => file.path)),
        );
        return { task, count: files.filter((file) => own.has(file)).length };
      }),
    );
    return counted.sort(
      (a, b) =>
        b.count - a.count ||
        (b.task.run.finishedAt ?? "").localeCompare(a.task.run.finishedAt ?? ""),
    );
  }

  private goal(epicId: string): Epic {
    const epic = this.deps.state().epics.find((item) => item.id === epicId);
    if (!epic) throw new Error("Goal not found.");
    return epic;
  }
  private assertIdle(epicId: string): void {
    const running = this.deps
      .state()
      .tasks.filter((task) => task.epicId === epicId && isActive(task)).length;
    if (running)
      throw new Error(
        running === 1
          ? "Wait for 1 running task to finish, or stop it."
          : `Wait for ${running} running tasks to finish, or stop them.`,
      );
  }
  private target(epicId: string): {
    epic: Epic;
    worktree: string;
    tasks: WorkItem[];
  } {
    const epic = this.goal(epicId);
    if (epic.closedAt) throw new Error("This goal already shipped.");
    this.assertIdle(epicId);
    const tasks = this.deps.state().tasks.filter((task) => task.epicId === epicId);
    const worked = tasks.filter(
      (task) => isOnBranch(task, epic) && task.run.workspace,
    );
    const worktree = worked[0]?.run.workspace;
    if (!worktree)
      throw new Error(
        "No task in this goal has run yet, so there is nothing to update.",
      );
    return { epic, worktree, tasks: worked };
  }
}

/** Its worker got to the end of what it was asked. */
const isDone = (task: WorkItem) => task.run.state === "finished";

type Resolving = NonNullable<Epic["resolving"]>;
type Redo = NonNullable<Resolving["redo"]>[number];

const howToEnd =
  "Then run the project's tests and fix what the merge broke. Do not run git merge, commit, reset or checkout: MemCode commits the merge when you end.";

/** What the worker that resolves a merge is told. */
const conflictBrief = (resolving: Resolving) =>
  `${atStart(resolving)} was merged into this goal's branch, and it conflicts in ${resolving.files.join(", ")}. Each of those files holds both sides between conflict markers. Edit them so that what this goal does and what ${resolving.base} does both work, and leave no marker behind. ${howToEnd}`;

/** What the worker that finishes a merge is told: lines to reconcile, and changes to redo. */
async function finishBrief(resolving: Resolving, folder: string): Promise<string> {
  const redo = resolving.redo ?? [];
  if (!redo.length) return conflictBrief(resolving);
  const toRedo = await Promise.all(redo.map((item) => redoBrief(folder, item)));
  const opening = resolving.files.length
    ? conflictBrief(resolving).replace(` ${howToEnd}`, "")
    : `${atStart(resolving)} was merged into this goal's branch.`;
  return [opening, ...toRedo, howToEnd].join("\n\n");
}

const longestDiffTold = 12_000;

/**
 * The change the side that was not kept had made to a file, as a diff. Nothing when the
 * file isn't text, that side only deleted it, or the merge is no longer in the folder.
 */
async function droppedChange(folder: string, redo: Redo): Promise<string | undefined> {
  const dropped = redo.kept === "theirs" ? "HEAD" : "MERGE_HEAD";
  const diff = await git(folder, ["merge-base", "HEAD", "MERGE_HEAD"])
    .then((base) =>
      git(folder, ["diff", "--no-color", "--no-ext-diff", base, dropped, "--", `:(literal)${redo.file}`]),
    )
    .catch(() => "");
  if (!diff || /^Binary files .* differ$/m.test(diff) || /^deleted file mode /m.test(diff))
    return undefined;
  return diff.length > longestDiffTold ? `${diff.slice(0, longestDiffTold)}\n[cut]` : diff;
}

async function redoBrief(folder: string, redo: Redo): Promise<string> {
  const [kept, dropped] =
    redo.kept === "theirs" ? ["your team's", "this goal's"] : ["this goal's", "your team's"];
  const change = await droppedChange(folder, redo);
  return [
    `The person kept ${kept} version of ${redo.file}, so ${dropped} change to that file is no longer in the code.${change ? " It was:" : ""}`,
    ...(change ? [change] : []),
    "Redo that change in the code as it is now. What the file did may have moved to another place. Leave it out only where the code already does it.",
  ].join("\n\n");
}

/** Why work on the branch waits while the base is being brought in. */
export const stillResolving = (resolving: NonNullable<Epic["resolving"]>) => {
  const choices = resolving.choices ?? [];
  if (choices.length)
    return `${choices.map((choice) => choice.file).join(", ")} ${choices.length === 1 ? "waits" : "wait"} for you to pick a version, where you accept the goal.`;
  if (!resolving.files.length && resolving.redo?.length)
    return `${redoWaitingLine(resolving.redo)} Wait for its worker, or undo it where you accept the goal.`;
  return resolving.files.length
    ? `${atStart(resolving)} is being merged in and conflicts in ${resolving.files.join(", ")}. Wait for its worker, or undo it where you accept the goal.`
    : `${atStart(resolving)} is being merged in. Try again in a moment.`;
};

/** What is brought in, where it begins a sentence: a branch keeps its own spelling. */
const atStart = (resolving: NonNullable<Epic["resolving"]>) =>
  resolving.shared ? "Your team's branch" : resolving.base;

/** Whether a file still holds what Git leaves for a person to resolve. */
async function hasConflict(path: string): Promise<boolean> {
  const text = await readFile(path, "utf8").catch(() => "");
  return /^<{7}(?: |\r?$)/m.test(text) && /^>{7}(?: |\r?$)/m.test(text);
}

/** A worker was to redo a change and the folder is exactly as it was when it was asked. */
async function notRedone(resolving: Resolving, folder: string): Promise<boolean> {
  if (!resolving.redo?.length || !resolving.redoFrom) return false;
  return (await heldIn(folder)) === resolving.redoFrom;
}

/**
 * Everything the folder holds, tracked or new, as one hash. It is taken through a copy
 * of Git's index, so the merge's own index is left as it is. Nothing when Git can't say.
 */
async function heldIn(folder: string): Promise<string | undefined> {
  const index = await gitPath(folder, "index");
  const copy = `${index}.memcode-${randomUUID()}`;
  const withCopy = { cwd: folder, windowsHide: true, env: { ...childEnv(), GIT_INDEX_FILE: copy } };
  try {
    await copyFile(index, copy);
    await exec("git", ["add", "-A"], withCopy);
    return (await exec("git", ["write-tree"], { ...withCopy, encoding: "utf8" })).stdout.trim();
  } catch {
    return undefined;
  } finally {
    await rm(copy, { force: true }).catch(() => undefined);
  }
}

async function gitPath(cwd: string, name: string): Promise<string> {
  const path = await git(cwd, ["rev-parse", "--git-path", name]);
  return isAbsolute(path) ? path : join(cwd, path);
}

/** A merge is under way in the folder. */
const isMerging = async (cwd: string): Promise<boolean> =>
  access(await gitPath(cwd, "MERGE_HEAD")).then(
    () => true,
    () => false,
  );

async function contains(cwd: string, commit: string): Promise<boolean> {
  return git(cwd, ["merge-base", "--is-ancestor", commit, "HEAD"]).then(
    () => true,
    () => false,
  );
}

/** Agents leave work uncommitted; it is saved on the goal's own branch first. */
async function saveWork(cwd: string, base: string): Promise<boolean> {
  if (!(await git(cwd, ["status", "--porcelain"]))) return false;
  await git(cwd, ["add", "-A"]);
  await git(cwd, ["commit", "-m", `Save goal work before updating from ${base}`]);
  return true;
}

/** Merges the newer base into a goal's branch, or answers the files that conflict. */
export async function bringIn(
  worktree: string,
  epic: Epic,
  target: string,
  base: string,
  /** Leaves what conflicts in the folder instead of taking it out again. */
  keepConflicts = false,
): Promise<string[]> {
  const conflicts = await mergeOrUndo(
    worktree,
    target,
    base,
    epic.mergedRevision,
    keepConflicts,
  );
  if (!conflicts.length) {
    epic.baseRevision = target;
    delete epic.mergedRevision;
    delete epic.updateNeeded;
  }
  return conflicts;
}

/**
 * A conflicting merge is aborted in full; the caller gets the conflicting files.
 *
 * After `merged` went into the base, squashed or not, Git has no way to know that the
 * base holds this branch's work up to there, and would set that work against itself.
 * The base is then merged as a commit that follows `merged`, so that only what both
 * sides did since is compared.
 */
export async function mergeOrUndo(
  cwd: string,
  target: string,
  base: string,
  merged?: string,
  keepConflicts = false,
): Promise<string[]> {
  const message = `Update from ${base}`;
  const branch = await git(cwd, ["rev-parse", "HEAD"]);
  const source = merged
    ? await git(cwd, ["commit-tree", `${target}^{tree}`, "-p", merged, "-m", message])
    : target;
  try {
    await git(cwd, [
      "merge",
      ...(merged ? ["--no-ff"] : []),
      "--no-edit",
      "-m",
      message,
      source,
    ]);
    if (merged) {
      // The same files, with the base itself as what was merged.
      const commit = await git(cwd, [
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        branch,
        "-p",
        target,
        "-m",
        message,
      ]);
      await git(cwd, ["reset", "--soft", commit]);
    }
    return [];
  } catch (error) {
    const conflicts = (
      await git(cwd, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "")
    )
      .split("\n")
      .filter(Boolean);
    if (keepConflicts && conflicts.length) {
      // The commit that ends it has the base itself as what was merged.
      if (merged)
        await writeFile(await gitPath(cwd, "MERGE_HEAD"), target + "\n");
      return conflicts;
    }
    await git(cwd, ["merge", "--abort"]).catch(() => undefined);
    if (!conflicts.length) throw error;
    return conflicts;
  }
}

/** The files a goal's tasks changed or declared, from checkpoints and scope. */
export async function goalFiles(
  state: Pick<AppState, "tasks">,
  epicId: string,
  readChanges: ReadChanges,
  goal?: Pick<Epic, "branch">,
): Promise<Set<string>> {
  // Work on an earlier branch is in the base already.
  const tasks = state.tasks.filter(
    (task) =>
      task.epicId === epicId &&
      (!goal?.branch || !task.run.branch || task.run.branch === goal.branch),
  );
  const changed = await Promise.all(tasks.map((task) => readChanges(task)));
  return new Set([
    ...changed.flatMap((item) =>
      item.checkpoints.flatMap((checkpoint) =>
        checkpoint.files.map((file) => file.path),
      ),
    ),
    ...tasks.flatMap((task) => task.scope ?? []),
  ]);
}

/**
 * After a goal merges, only goals that use the same files need an update.
 * An open Quick changes batch always does: its base moved under it.
 */
export async function flagGoalsAfterMerge(
  state: Pick<AppState, "tasks" | "epics">,
  merged: Epic,
  base: string,
  readChanges: ReadChanges,
): Promise<void> {
  const mergedFiles = await goalFiles(state, merged.id, readChanges, merged);
  const since = now();
  for (const goal of state.epics) {
    if (
      goal.id === merged.id ||
      goal.projectId !== merged.projectId ||
      goal.closedAt ||
      // With no work of its own yet, its branch starts from what was just merged.
      (!goal.branch &&
        !state.tasks.some((task) => isOnBranch(task, goal)))
    )
      continue;
    if (isQuickChanges(goal)) {
      goal.updateNeeded ??= {
        reason: `${base} changed: “${merged.title}” merged.`,
        files: [],
        since,
      };
      continue;
    }
    const shared = [...(await goalFiles(state, goal.id, readChanges, goal))]
      .filter((file) => mergedFiles.has(file))
      .sort();
    if (shared.length)
      goal.updateNeeded = {
        reason: `“${merged.title}” merged and changed ${shared.length === 1 ? "1 file" : `${shared.length} files`} this goal uses.`,
        files: shared,
        since,
      };
  }
}
