import { cp, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { AppState, WorkItem } from "../src/shared";
import { within } from "./local";

type TaskRecords = Pick<WorkItem, "id" | "run">;

/**
 * Where a task's worker records live: its change journal, the documents its
 * worker made, and its Fleet activity. They sit in the task's goal checkout
 * until the goal ships, then in MemCode's data folder (`run.records`).
 */
export function workerRecordsFolder(task: TaskRecords): string | undefined {
  if (task.run.records) return task.run.records;
  return task.run.workspace
    ? join(task.run.workspace, ".memcode", "workers", task.id)
    : undefined;
}

/** The folder a task's records must resolve inside. */
export function workerRecordsBoundary(task: TaskRecords): string | undefined {
  return task.run.records ?? task.run.workspace;
}

const SAFE_TASK_ID = /^[a-zA-Z0-9_.-]+$/;

/**
 * Move a shipped goal's task records out of its checkout into MemCode's data
 * folder, so its Changes, review and documents outlive the checkout. Points
 * each task and its documents at the new place. Returns how many tasks moved.
 */
export async function keepWorkerRecords(
  dataDir: string,
  state: Pick<AppState, "artifacts">,
  tasks: WorkItem[],
  options: MoveOptions = {},
): Promise<number> {
  let kept = 0;
  for (const task of tasks) {
    if (task.run.records || !task.run.workspace) continue;
    if (!SAFE_TASK_ID.test(task.id) || task.id === "." || task.id === "..")
      throw Error(`The task id ${task.id} cannot name a records folder.`);
    const from = workerRecordsFolder(task)!;
    const to = join(dataDir, "goal-records", task.id);
    await moveFolder(from, to, options);
    task.run.records = to;
    pointDocumentsAt(state, task.id, from, to);
    kept++;
  }
  return kept;
}

/**
 * Windows refuses to rename a folder while something holds a file in it open: a
 * virus scanner, the search indexer, a process that is just exiting. It usually
 * lets go within a second, so a refused rename is tried again a few times.
 */
const RENAME_RETRY_DELAYS_MS = [100, 300, 900];
const IN_USE = new Set(["EPERM", "EBUSY", "EACCES"]);

export interface MoveOptions {
  /** Waits between rename attempts; tests shorten them. */
  retryDelaysMs?: readonly number[];
  /** Tests stand in for a folder Windows won't let go of. */
  rename?: (from: string, to: string) => Promise<void>;
  /** Tests stand in for a folder that can't be read either. */
  copy?: (from: string, to: string) => Promise<void>;
}

export type FolderMove = "renamed" | "copied" | "created";

/**
 * Renames `from` to `to`; when that keeps being refused, copies it and then removes the
 * original. Nothing is removed before its copy is whole, so a move that fails part way
 * leaves the records where they were. Answers how the records got there.
 */
export async function moveFolder(
  from: string,
  to: string,
  options: MoveOptions = {},
): Promise<FolderMove> {
  await mkdir(dirname(to), { recursive: true });
  if (!(await exists(from))) {
    await mkdir(to, { recursive: true });
    return "created";
  }
  // An earlier try copied part of it: add to that copy rather than rename over it.
  if (!(await exists(to)) && (await renameRetrying(from, to, options))) return "renamed";
  // The copy only adds and overwrites files; whatever is at `to` already stays. If it
  // fails, the original is untouched and the task keeps pointing at it.
  await (options.copy ?? copyInto)(from, to);
  // The records are whole at `to`. A file still held open only delays removing the
  // original, which goes with the goal's checkout later.
  await rm(from, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 }).catch(
    () => undefined,
  );
  return "copied";
}

/** True once renamed; false when the folder stayed in use or is on another drive. */
async function renameRetrying(
  from: string,
  to: string,
  options: MoveOptions,
): Promise<boolean> {
  const renameFolder = options.rename ?? rename;
  const delays = options.retryDelaysMs ?? RENAME_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFolder(from, to);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "EXDEV") return false;
      if (!IN_USE.has(code)) throw error;
      if (attempt >= delays.length) return false;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

const copyInto = (from: string, to: string) =>
  cp(from, to, { recursive: true, force: true, errorOnExist: false });

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

function pointDocumentsAt(
  state: Pick<AppState, "artifacts">,
  taskId: string,
  from: string,
  to: string,
): void {
  for (const artifact of state.artifacts)
    if (artifact.taskId === taskId && within(from, artifact.path))
      artifact.path = join(to, relative(from, artifact.path));
}
