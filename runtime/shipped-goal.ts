import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AppState, Epic, WorkItem } from "../src/shared";
import type { CleanupPending } from "../src/goal-standing";
import { isActive } from "../src/domain";
import { FILE_IN_USE, NO_CHECKOUT, PROJECT_FOLDER } from "../src/shipped-goals";
import { git, now } from "./local";
import { keepWorkerRecords, type MoveOptions } from "./worker-records";

/**
 * After a goal's pull request merges: bring the goal's history into the
 * project's index, keep its task records, then remove its checkout
 * (ADR-0001). Anything that could lose work keeps the checkout and says why.
 * What is left is recorded on the goal (`cleanupPending`) and can be tried again;
 * the merge itself stands either way.
 */

/** What MemCode asks the project's engine for (`import_goal_history`). */
export interface GoalHistoryRequest {
  goal_store: string;
  goal_checkout: string;
  repo_id: string;
  project_path: string;
  branch: string;
  merged_into: string;
  dry_run: boolean;
}

/** How much history moved, as the engine counts it. */
export interface HistoryCounts {
  episodes: number;
  fleet_records: number;
  nodes: number;
  edges: number;
}

export type CheckoutOutcome =
  | { kind: "removed"; imported: HistoryCounts }
  | { kind: "kept"; reason: string; detail?: string };

export interface ShippedGoalDeps {
  dataDir: string;
  /** Stop the goal's own engine so its store is free to read. */
  releaseGoalEngine: (goal: Epic, task: WorkItem) => Promise<void>;
  /** Run `import_goal_history` on the project's engine. */
  importHistory: (request: GoalHistoryRequest) => Promise<HistoryCounts>;
  /** How task records are moved; tests stand in for a folder Windows holds on to. */
  moveRecords?: MoveOptions;
}

const kept = (reason: string, detail?: string): CheckoutOutcome => ({
  kind: "kept",
  reason,
  ...(detail ? { detail } : {}),
});
const NOTHING_IMPORTED: HistoryCounts = { episodes: 0, fleet_records: 0, nodes: 0, edges: 0 };
const IN_USE = new Set(["EPERM", "EBUSY", "EACCES"]);

export async function retireShippedGoal(
  state: AppState,
  goal: Epic,
  mergedInto: string,
  deps: ShippedGoalDeps,
): Promise<CheckoutOutcome> {
  // `goal` can be a copy naming the branch that shipped; the record is the goal itself.
  const record = state.epics.find((item) => item.id === goal.id);
  const earlier =
    record?.cleanupPending?.branch === goal.branch ? record?.cleanupPending : undefined;
  const progress = { imported: !!earlier?.imported };
  const outcome = await tidy(state, goal, mergedInto, deps, progress).catch(
    (error: Error): CheckoutOutcome =>
      kept("MemCode couldn't tidy up this goal's checkout yet.", error.message),
  );
  if (record && goal.branch)
    notePending(record, { branch: goal.branch, mergedInto }, outcome, progress, earlier);
  return outcome;
}

/**
 * Runs a shipped branch's tidy-up again: the step that stopped it, and what came after.
 * Its merged pull request, its task records and its documents stay as they are.
 */
export async function retryShippedGoalCleanup(
  state: AppState,
  epicId: string,
  deps: ShippedGoalDeps,
): Promise<CheckoutOutcome> {
  const goal = state.epics.find((item) => item.id === epicId);
  if (!goal) throw Error("Goal not found.");
  goal.cleanupPending ??= keptBefore(state, goal);
  const pending = goal.cleanupPending;
  if (!pending) throw Error("This goal has nothing left to tidy up.");
  const outcome = await retireShippedGoal(
    state,
    { ...goal, branch: pending.branch },
    pending.mergedInto,
    deps,
  );
  if (outcome.kind === "kept") goal.checkoutKept = outcome.reason;
  else delete goal.checkoutKept;
  return outcome;
}

/**
 * A checkout an earlier MemCode kept, with only its reason: the goal's last merged pull
 * request says which branch shipped. Moving the task records and removing the checkout
 * come after the history import, so a reason from either means the import is done.
 */
function keptBefore(state: AppState, goal: Epic): CleanupPending | undefined {
  const reason = goal.checkoutKept;
  if (!reason || reason === NO_CHECKOUT || reason === PROJECT_FOLDER) return undefined;
  const merged = (state.pullRequests ?? [])
    .filter((item) => item.epicId === goal.id && item.state === "merged")
    .at(-1);
  if (!merged) return undefined;
  const imported =
    /\b(?:EPERM|EBUSY|EACCES)\b[^\n]*\brename\b/.test(reason) ||
    reason.startsWith("The goal's history and task records are kept");
  return {
    reason,
    branch: merged.branch,
    mergedInto: merged.base,
    ...(imported ? { imported: true } : {}),
    attempts: 0,
    since: now(),
  };
}

function notePending(
  goal: Epic,
  shipped: Pick<CleanupPending, "branch" | "mergedInto">,
  outcome: CheckoutOutcome,
  progress: { imported: boolean },
  earlier: CleanupPending | undefined,
): void {
  if (
    outcome.kind === "removed" ||
    outcome.reason === NO_CHECKOUT ||
    outcome.reason === PROJECT_FOLDER
  ) {
    if (!goal.cleanupPending || goal.cleanupPending.branch === shipped.branch)
      delete goal.cleanupPending;
    return;
  }
  goal.cleanupPending = {
    reason: outcome.reason,
    ...(outcome.detail ? { detail: outcome.detail } : {}),
    ...shipped,
    ...(progress.imported ? { imported: true } : {}),
    attempts: (earlier?.attempts ?? 0) + 1,
    since: earlier?.since ?? now(),
  };
}

async function tidy(
  state: AppState,
  goal: Epic,
  mergedInto: string,
  deps: ShippedGoalDeps,
  progress: { imported: boolean },
): Promise<CheckoutOutcome> {
  // The goal may be on a new branch already, with workers of its own.
  const tasks = state.tasks.filter(
    (task) =>
      task.epicId === goal.id &&
      (!task.run.branch || task.run.branch === goal.branch),
  );
  const project = state.projects.find((item) => item.id === goal.projectId);
  const checkout = tasks.find((task) => task.run.workspace)?.run.workspace;
  if (!project?.path || !checkout || !goal.branch) return kept(NO_CHECKOUT);
  if (!(await exists(checkout))) {
    // Removed already, by an earlier try or by hand: Git only has to forget it.
    await git(project.path, ["worktree", "prune"]).catch(() => undefined);
    return { kind: "removed", imported: NOTHING_IMPORTED };
  }
  if ((await realpath(checkout).catch(() => checkout)) === (await realpath(project.path)))
    return kept(PROJECT_FOLDER);
  if (tasks.some(isActive)) return kept("A worker is still running in this goal's checkout.");
  if (await hasUncommittedWork(checkout))
    return kept("This goal's checkout has changes that are not committed.");
  if (!progress.imported && !project.repoId)
    return kept("The project's code index isn't ready, so the goal's history can't be added to it yet.");
  await deps.releaseGoalEngine(goal, tasks.find((task) => task.run.analysisProjectId) ?? tasks[0]);
  let imported = NOTHING_IMPORTED;
  if (!progress.imported) {
    const request: GoalHistoryRequest = {
      goal_store: join(checkout, ".memcode", "memtrace", ".memdb"),
      goal_checkout: checkout,
      repo_id: project.repoId!,
      project_path: project.path,
      branch: goal.branch,
      merged_into: mergedInto,
      dry_run: true,
    };
    const result = await importChecked(request, deps);
    if (result.kind === "kept") return result;
    imported = result.imported;
    progress.imported = true;
  }
  try {
    await keepWorkerRecords(deps.dataDir, state, tasks, deps.moveRecords);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    return kept(
      IN_USE.has(code) ? FILE_IN_USE : "MemCode couldn't move this goal's task records yet.",
      (error as Error).message,
    );
  }
  // The goal's engine cache inside the checkout passes Windows' 260-character
  // limit; Git for Windows deletes such paths only with core.longpaths (a no-op
  // elsewhere).
  const removal = await git(project.path, ["-c", "core.longpaths=true", "worktree", "remove", checkout]).then(
    () => undefined,
    (error: Error) => error.message,
  );
  if (removal)
    return kept(
      "The goal's history and task records are kept, but Git couldn't remove its checkout yet.",
      removal,
    );
  return { kind: "removed", imported };
}

/** Count first, then import, and accept only an import that moved what the count said. */
async function importChecked(
  request: GoalHistoryRequest,
  deps: ShippedGoalDeps,
): Promise<CheckoutOutcome> {
  try {
    const expected = await deps.importHistory(request);
    const imported = await deps.importHistory({ ...request, dry_run: false });
    if (!sameCounts(expected, imported))
      return kept("The goal's history import didn't match its dry run, so its checkout stays.");
    return { kind: "removed", imported };
  } catch (error) {
    const message = (error as Error).message;
    if (/unknown tool|tool not found|not found: import_goal_history|method not found/i.test(message))
      return kept("This Memtrace engine can't import goal history yet, so the goal's checkout stays.");
    return kept("The goal's history couldn't be added to the project's index yet.", message);
  }
}

function sameCounts(a: HistoryCounts, b: HistoryCounts): boolean {
  return (
    a.episodes === b.episodes &&
    a.fleet_records === b.fleet_records &&
    a.nodes === b.nodes &&
    a.edges === b.edges
  );
}

async function hasUncommittedWork(checkout: string): Promise<boolean> {
  const status = await git(checkout, ["status", "--porcelain", "--untracked-files=all"]);
  return status.trim().length > 0;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
