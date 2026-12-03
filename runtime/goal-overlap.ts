import { createHash } from "node:crypto";
import { lstat, mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AppState, Epic, Project, WorkItem } from "../src/shared";
import type { WorkerChanges } from "../src/changes";
import {
  mergeWait,
  otherSide,
  overlapId,
  type GoalOverlapRecord,
  type GoalOverlapReport,
  type MergeTrial,
  type OverlapChoice,
  type OverlapChoiceKind,
  type OverlapSide,
  type SharedFile,
} from "../src/goal-overlap";
import { isActive, validateDependencies } from "../src/domain";
import { currentPullRequest, isOnBranch } from "../src/goal-work";
import {
  fetchBranch,
  integrationCommit,
  primaryRemote,
  refExists,
} from "./branch-strategy";
import { fileOf } from "./fleet-symbols";
import { git, now } from "./local";

/**
 * Open goals that change the same files, found while their work is under way. Every goal
 * works on its own branch in its own checkout, so two of them can build the same thing
 * without either knowing until they meet at merge. This compares what each goal's branch
 * and checkout changed against where it meets its base, and what its workers declared they
 * are about to change, on request: when the roadmap opens, after a worker's run, or when
 * the person asks. Nothing here edits a goal's files.
 */

/**
 * A goal's changes against where its branch meets its base: each path's content (null when
 * deleted, undefined when it could not be read), and the files its workers declared they
 * are changing and have not recorded yet.
 */
export interface GoalChanges {
  changed: ReadonlyMap<string, string | null | undefined>;
  declared: ReadonlySet<string>;
}

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The files both goals change or are about to, and how each compares between them. */
export function classifyOverlap(
  left: GoalChanges,
  right: GoalChanges,
): SharedFile[] {
  const touched = (side: GoalChanges) =>
    new Set([...side.changed.keys(), ...side.declared]);
  const theirs = touched(right);
  return [...touched(left)]
    .filter((path) => theirs.has(path))
    .sort(byPath)
    .map((path): SharedFile => {
      if (!left.changed.has(path) || !right.changed.has(path))
        return { path, kind: "planned" };
      const mine = left.changed.get(path);
      return {
        path,
        kind:
          mine !== undefined && mine === right.changed.get(path)
            ? "identical"
            : "differ",
      };
    });
}

/** Changes when a file joins or leaves the overlap or compares differently. */
export function overlapFingerprint(files: readonly SharedFile[]): string {
  return createHash("sha256")
    .update(
      files
        .filter((file) => file.kind !== "planned")
        .map((file) => `${file.path}\0${file.kind}`)
        .join("\n"),
    )
    .digest("hex")
    .slice(0, 16);
}

/** The paths `git diff --name-only -z --diff-filter=U` says Git left unmerged. */
export function parseUnmergedPaths(output: string): string[] {
  const entries = output.includes("\0")
    ? output.split("\0")
    : output.split(/\r?\n/);
  return [...new Set(entries.filter((entry) => entry.length > 0))].sort(byPath);
}

const conflictPatterns: Array<[RegExp, number]> = [
  [/^CONFLICT \([^)]*\): Merge conflict in (.+)$/, 1],
  [/^CONFLICT \([^)]*\): (.+?) deleted in .+ and modified in .+$/, 1],
  [/^CONFLICT \(rename\/delete\): .+? renamed to (.+?) in .+, but deleted in .+$/, 1],
  [/^CONFLICT \(distinct types\): (.+?) had different types/, 1],
  [/^CONFLICT \(file\/directory\): directory in the way of (.+?) from .+$/, 1],
];

/** The files Git names in the CONFLICT lines of a merge's output. */
export function parseMergeConflicts(output: string): string[] {
  const files = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const text = line.trim();
    for (const [pattern, group] of conflictPatterns) {
      const match = pattern.exec(text);
      if (match) {
        files.add(match[group]);
        break;
      }
    }
  }
  return [...files].sort(byPath);
}

/** One order of merging both pull requests: what conflicted, or why Git stopped. */
export interface MergeAttempt {
  order: [string, string];
  conflicts: string[];
  /** Why Git stopped when no file conflicted, such as unrelated histories. */
  error?: string;
}

/**
 * What trying both merge orders found. The first order that merged decides: the shared
 * files are all identical, or Git merged changes that differ. A build of the merged code
 * is not part of this; a clean merge can still fail to build.
 */
export function mergeTrialOutcome(
  attempts: readonly MergeAttempt[],
  shared: readonly string[],
  differing: ReadonlySet<string>,
): Pick<MergeTrial, "outcome" | "files" | "order" | "bothOrders"> {
  const bothOrders = attempts.length > 1;
  const merged = attempts.find(
    (attempt) => !attempt.conflicts.length && !attempt.error,
  );
  if (merged) {
    const files = [...shared].sort(byPath);
    return {
      outcome:
        files.length && !files.some((file) => differing.has(file))
          ? "identical"
          : "clean",
      files,
      order: merged.order,
      bothOrders,
    };
  }
  const conflicts = [
    ...new Set(attempts.flatMap((attempt) => attempt.conflicts)),
  ].sort(byPath);
  if (conflicts.length)
    return { outcome: "conflicts", files: conflicts, bothOrders };
  throw new Error(
    attempts.find((attempt) => attempt.error)?.error ??
      "Git could not try the merge.",
  );
}

const splitNul = (output: string) => output.split("\0").filter(Boolean);
function* chunks<T>(items: readonly T[], size: number) {
  for (let at = 0; at < items.length; at += size) yield items.slice(at, at + size);
}
const messageOf = (error: unknown) => {
  const failed = error as { stdout?: string; stderr?: string; message?: string };
  return [failed.stdout, failed.stderr, failed.message].filter(Boolean).join("\n");
};
const counted = (count: number, what: string) =>
  `${count} ${what}${count === 1 ? "" : "s"}`;

/** Paths per git call, to stay well inside the command-line limit. */
const pathBatch = 40;
/** Files kept per overlap; the counts beyond it are not lost, the list is shortened. */
const keptFiles = 400;

/** Merges in the temporary checkout never run hooks, ask for an identity or fetch large files. */
function quietSettings(parent: string): string[] {
  return [
    "-c", `core.hooksPath=${join(parent, "no-hooks").replaceAll("\\", "/")}`,
    "-c", "core.longpaths=true",
    "-c", "user.name=MemCode merge check",
    "-c", "user.email=merge-check@memcode.invalid",
    "-c", "commit.gpgsign=false",
    "-c", "rerere.enabled=false",
    "-c", "gc.auto=0",
    "-c", "filter.lfs.smudge=git-lfs smudge --skip -- %f",
    "-c", "filter.lfs.process=git-lfs filter-process --skip",
  ];
}

async function mergeInOrder(
  folder: string,
  settings: string[],
  order: [{ epicId: string; commit: string }, { epicId: string; commit: string }],
): Promise<MergeAttempt> {
  const ids: [string, string] = [order[0].epicId, order[1].epicId];
  for (const head of order) {
    try {
      await git(folder, [
        ...settings,
        "merge",
        "--no-ff",
        "--no-edit",
        "-m",
        "MemCode merge check",
        head.commit,
      ]);
    } catch (error) {
      const unmerged = parseUnmergedPaths(
        await git(folder, ["diff", "--name-only", "-z", "--diff-filter=U"]).catch(
          () => "",
        ),
      );
      const conflicts = unmerged.length
        ? unmerged
        : parseMergeConflicts(messageOf(error));
      await git(folder, ["merge", "--abort"]).catch(() => undefined);
      return conflicts.length
        ? { order: ids, conflicts }
        : { order: ids, conflicts, error: messageOf(error) };
    }
  }
  return { order: ids, conflicts: [] };
}

/**
 * Merges both heads onto `target` in a temporary checkout, one order and then, if that
 * fails, the other. The checkout is removed afterwards; nothing else in the repository
 * changes but the objects Git keeps until its next cleanup.
 */
export async function tryMergeOrders(
  repo: string,
  target: string,
  heads: [{ epicId: string; commit: string }, { epicId: string; commit: string }],
): Promise<MergeAttempt[]> {
  const parent = await mkdtemp(join(tmpdir(), "memcode-merge-check-"));
  const folder = join(parent, "checkout");
  const settings = quietSettings(parent);
  try {
    await git(repo, [...settings, "worktree", "add", "--detach", folder, target]);
    const attempts: MergeAttempt[] = [];
    for (const order of [
      [heads[0], heads[1]],
      [heads[1], heads[0]],
    ] as const) {
      if (attempts.length)
        await git(folder, [...settings, "reset", "--hard", "--quiet", target]);
      const attempt = await mergeInOrder(folder, settings, [order[0], order[1]]);
      attempts.push(attempt);
      if (!attempt.conflicts.length && !attempt.error) break;
    }
    return attempts;
  } finally {
    await git(repo, ["-c", "core.longpaths=true", "worktree", "remove", "--force", folder]).catch(
      () => undefined,
    );
    await rm(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
      () => undefined,
    );
  }
}

/** What both heads change since they left `target`, which of those differ, and how merging goes. */
export async function trialMerge(
  repo: string,
  target: string,
  heads: [{ epicId: string; commit: string }, { epicId: string; commit: string }],
) {
  const changed = await Promise.all(
    heads.map(async (head) => {
      const since = await git(repo, ["merge-base", target, head.commit]);
      return new Set(
        splitNul(
          await git(repo, ["diff", "--name-only", "-z", "--no-renames", since, head.commit]),
        ),
      );
    }),
  );
  const shared = [...changed[0]].filter((path) => changed[1].has(path)).sort(byPath);
  const differing = new Set<string>();
  for (const batch of chunks(shared, pathBatch))
    for (const path of splitNul(
      await git(repo, [
        "--literal-pathspecs",
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        heads[0].commit,
        heads[1].commit,
        "--",
        ...batch,
      ]),
    ))
      differing.add(path);
  const attempts = await tryMergeOrders(repo, target, heads);
  return { attempts, shared, differing };
}

/** One goal's files as read this time. */
interface GoalRead {
  side: OverlapSide;
  folder: string;
  /** HEAD in its checkout, or its branch when another branch is checked out there. */
  ref: string;
  checkedOut: boolean;
  paths: Set<string>;
  declared: Set<string>;
}

type ReadChanges = (task: WorkItem) => Promise<WorkerChanges>;
type Register = (
  method: string,
  schema: z.ZodType,
  handler: (input: any) => unknown,
) => void;
type Handlers = Map<string, { schema: z.ZodType; handle: (input: any) => unknown }>;

export interface GoalOverlapDependencies {
  state: () => AppState;
  changed: () => Promise<void>;
  /** Which tasks touched the shared files, to pick what a waiting goal waits for. */
  readChanges?: ReadChanges;
}

export function registerGoalOverlaps(
  register: Register,
  overlaps: GoalOverlaps,
  /** With the app's handlers, merging a pull request waits for what `mergeWait` names. */
  handlers?: Handlers,
) {
  const projectId = z.string().min(1).max(200);
  const id = z.string().min(1).max(2000);
  register(
    "epic:overlaps",
    z.object({ projectId, refresh: z.boolean().optional() }).strict(),
    (input) => overlaps.report(input.projectId, input.refresh),
  );
  register(
    "epic:choose-overlap",
    z
      .object({
        projectId,
        id,
        choice: z.enum(["depend", "owner", "independent", "clear"]),
        epicId: z.string().min(1).max(200).optional(),
      })
      .strict(),
    (input) => overlaps.choose(input),
  );
  register(
    "epic:check-merge-order",
    z.object({ projectId, id }).strict(),
    (input) => overlaps.checkMergeOrder(input),
  );
  const merge = handlers?.get("epic:merge-pull-request");
  if (merge)
    handlers!.set("epic:merge-pull-request", {
      ...merge,
      handle: async (input: { epicId?: string }) => {
        overlaps.assertMergeable(String(input?.epicId ?? ""));
        return merge.handle(input);
      },
    });
}

export class GoalOverlaps {
  private checks = new Map<
    string,
    { at?: string; running?: Promise<void>; unread: GoalOverlapReport["unread"] }
  >();
  private trials = new Set<string>();
  constructor(private deps: GoalOverlapDependencies) {}

  /** The project's overlaps; compared again first when asked to or never compared yet. */
  async report(projectId: string, refresh = false): Promise<GoalOverlapReport> {
    const known = this.checks.get(projectId);
    // A comparison under way answers everyone who asks meanwhile.
    if (known?.running) await known.running;
    else if (!known || refresh) await this.check(projectId);
    return this.view(projectId);
  }

  /** Merging waits when `mergeWait` says so; a merge noticed since is taken into account first. */
  assertMergeable(epicId: string): void {
    const state = this.deps.state();
    const goal = state.epics.find((item) => item.id === epicId);
    if (!goal) return;
    if (this.noticeMerged(goal.projectId, now()))
      void this.deps.changed().catch(() => undefined);
    const reason = mergeWait(state, epicId);
    if (reason) throw new Error(reason);
  }

  async choose(input: {
    projectId: string;
    id: string;
    choice: OverlapChoiceKind | "clear";
    epicId?: string;
  }): Promise<GoalOverlapReport> {
    const state = this.deps.state();
    const record = this.record(input.projectId, input.id);
    const goalId = input.epicId ?? "";
    if (
      (input.choice === "depend" || input.choice === "owner") &&
      !record.sides.some((side) => side.epicId === goalId)
    )
      throw new Error("Choose one of the two goals.");
    const at = now();
    const before = new Map(
      state.tasks.map((task) => [task.id, task.dependsOn && [...task.dependsOn]]),
    );
    try {
      if (record.choice?.kind === "depend") takeBack(state, record.choice);
      let choice: OverlapChoice | undefined;
      if (input.choice === "independent")
        choice = { kind: "independent", at, fingerprint: record.fingerprint };
      else if (input.choice === "owner") choice = { kind: "owner", owner: goalId, at };
      else if (input.choice === "depend")
        choice = {
          kind: "depend",
          dependent: goalId,
          at,
          added: await this.wait(record, goalId),
        };
      if (choice) record.choice = choice;
      else delete record.choice;
    } catch (error) {
      for (const task of state.tasks)
        if (before.has(task.id)) {
          const dependsOn = before.get(task.id);
          if (dependsOn) task.dependsOn = dependsOn;
          else delete task.dependsOn;
        }
      throw error;
    }
    await this.deps.changed();
    return this.view(input.projectId);
  }

  /** Merges both goals' pull requests onto their base in a temporary checkout, in both orders if needed. */
  async checkMergeOrder(input: {
    projectId: string;
    id: string;
  }): Promise<GoalOverlapReport> {
    const state = this.deps.state();
    const record = this.record(input.projectId, input.id);
    const project = state.projects.find((item) => item.id === input.projectId);
    if (!project?.path) throw new Error("Choose a local project folder first.");
    const pulls = record.sides.map((side) => {
      const goal = state.epics.find((item) => item.id === side.epicId);
      const pull = goal && currentPullRequest(state.pullRequests, goal);
      if (!goal || !pull || pull.state === "merged" || pull.state === "closed")
        throw new Error(
          `“${goal?.title ?? "A goal"}” has no open pull request. Check the merge order when both have one.`,
        );
      return { side, goal, pull };
    });
    if (pulls[0].pull.base !== pulls[1].pull.base)
      throw new Error(
        `These pull requests go into different branches, ${pulls[0].pull.base} and ${pulls[1].pull.base}.`,
      );
    if (this.trials.has(record.id))
      throw new Error("The merge order is already being checked.");
    this.trials.add(record.id);
    try {
      const repo = project.path;
      const base = pulls[0].pull.base;
      const remote = await primaryRemote(repo);
      const target = await integrationCommit(repo, { base, remote });
      const heads: MergeTrial["heads"] = [];
      for (const { side, pull } of pulls)
        heads.push({
          epicId: side.epicId,
          commit: await pullRequestHead(repo, remote, pull),
          ...(pull.number ? { number: pull.number } : {}),
        });
      const pair: Parameters<typeof trialMerge>[2] = [heads[0], heads[1]];
      const found = await trialMerge(repo, target, pair);
      const current = this.record(input.projectId, input.id);
      current.trial = {
        at: now(),
        base,
        target,
        heads,
        ...mergeTrialOutcome(found.attempts, found.shared, found.differing),
      };
      await this.deps.changed();
      return this.view(input.projectId);
    } finally {
      this.trials.delete(record.id);
    }
  }

  private record(projectId: string, id: string): GoalOverlapRecord {
    const record = this.deps
      .state()
      .goalOverlaps?.find((item) => item.projectId === projectId && item.id === id);
    if (!record)
      throw new Error("These goals no longer share files. Check again.");
    return record;
  }

  private view(projectId: string): GoalOverlapReport {
    const state = this.deps.state();
    const known = this.checks.get(projectId);
    return {
      projectId,
      ...(known?.at ? { checkedAt: known.at } : {}),
      overlaps: (state.goalOverlaps ?? []).filter(
        (record) =>
          record.projectId === projectId &&
          record.sides.every((side) =>
            state.epics.some((goal) => goal.id === side.epicId),
          ),
      ),
      unread: known?.unread ?? [],
    };
  }

  private check(projectId: string): Promise<void> {
    const entry = this.checks.get(projectId) ?? { unread: [] };
    this.checks.set(projectId, entry);
    const running = this.compare(projectId)
      .then(async ({ unread, changed }) => {
        entry.unread = unread;
        entry.at = now();
        if (changed) await this.deps.changed();
      })
      .finally(() => {
        entry.running = undefined;
      });
    entry.running = running;
    return running;
  }

  /** Reads every open goal's changes, compares each pair and keeps what it found. */
  private async compare(
    projectId: string,
  ): Promise<{ unread: GoalOverlapReport["unread"]; changed: boolean }> {
    const state = this.deps.state();
    const project = state.projects.find((item) => item.id === projectId);
    if (!project?.path) return { unread: [], changed: false };
    const unread: GoalOverlapReport["unread"] = [];
    const reads: GoalRead[] = [];
    for (const { epic, folder } of openGoals(state, projectId)) {
      if (epic.resolving) {
        unread.push({ epicId: epic.id, reason: "Its base is being brought in." });
        continue;
      }
      try {
        reads.push(await readGoal(project, epic, folder, declaredFiles(state, epic)));
      } catch (error) {
        unread.push({ epicId: epic.id, reason: (error as Error).message });
      }
    }
    const touched = (read: GoalRead) => new Set([...read.paths, ...read.declared]);
    const pairs: Array<{ left: GoalRead; right: GoalRead; shared: string[] }> = [];
    const wanted = new Map<GoalRead, Set<string>>();
    for (let i = 0; i < reads.length; i++)
      for (let j = i + 1; j < reads.length; j++) {
        const theirs = touched(reads[j]);
        const shared = [...touched(reads[i])].filter((path) => theirs.has(path));
        if (!shared.length) continue;
        pairs.push({ left: reads[i], right: reads[j], shared });
        for (const read of [reads[i], reads[j]]) {
          const set = wanted.get(read) ?? new Set<string>();
          for (const path of shared) if (read.paths.has(path)) set.add(path);
          wanted.set(read, set);
        }
      }
    const contents = new Map<GoalRead, Map<string, string | null | undefined>>();
    for (const [read, paths] of wanted)
      contents.set(read, await contentOf(read, [...paths].sort(byPath)));
    const observed = pairs.map(({ left, right, shared }) => {
      const changes = (read: GoalRead): GoalChanges => {
        const content = contents.get(read)!;
        return {
          changed: new Map(
            shared.filter((path) => read.paths.has(path)).map((path) => [path, content.get(path)]),
          ),
          declared: read.declared,
        };
      };
      return {
        sides: [left.side, right.side] as [OverlapSide, OverlapSide],
        files: classifyOverlap(changes(left), changes(right)),
      };
    });
    const before = JSON.stringify(state.goalOverlaps ?? []);
    const epicsBefore = JSON.stringify(state.epics.map((goal) => goal.updateNeeded));
    const at = now();
    this.noticeMerged(projectId, at);
    this.keep(
      projectId,
      observed,
      new Set(reads.map((read) => read.side.epicId)),
      at,
    );
    return {
      unread,
      changed:
        before !== JSON.stringify(state.goalOverlaps ?? []) ||
        epicsBefore !== JSON.stringify(state.epics.map((goal) => goal.updateNeeded)),
    };
  }

  /**
   * One of two overlapping goals merged: the other is marked to bring its base in before it
   * merges, unless it has brought a newer base in since they were last compared. Each merged
   * pull request is acted on once. Answers whether anything changed.
   */
  private noticeMerged(projectId: string, at: string): boolean {
    const state = this.deps.state();
    let changed = false;
    for (const record of state.goalOverlaps ?? []) {
      if (record.projectId !== projectId) continue;
      for (const side of record.sides) {
        const pull = (state.pullRequests ?? []).find(
          (item) =>
            item.epicId === side.epicId &&
            item.branch === side.branch &&
            item.state === "merged",
        );
        if (!pull) continue;
        const key = `${side.epicId}@${side.branch}#${pull.number ?? pull.mergedAt ?? "merged"}`;
        if (record.merged?.pullRequest === key) continue;
        record.merged = { epicId: side.epicId, at, pullRequest: key };
        changed = true;
        const other = otherSide(record, side.epicId);
        const goal = state.epics.find((item) => item.id === other.epicId);
        const files = record.files
          .filter((file) => file.kind !== "planned")
          .map((file) => file.path);
        if (
          !goal ||
          goal.closedAt ||
          goal.branch !== other.branch ||
          (goal.baseRevision ?? "") !== (other.baseRevision ?? "") ||
          !files.length
        )
          continue;
        const merged = state.epics.find((item) => item.id === side.epicId);
        if (goal.updateNeeded)
          goal.updateNeeded.files = [
            ...new Set([...goal.updateNeeded.files, ...files]),
          ].sort(byPath);
        else
          goal.updateNeeded = {
            reason: `“${merged?.title ?? "Another goal"}” merged and changed ${counted(files.length, "file")} this goal also changes.`,
            files,
            since: at,
          };
      }
    }
    return changed;
  }

  /** Keeps what was found; drops overlaps that ended, and merged ones once the other goal is up to date. */
  private keep(
    projectId: string,
    observed: Array<{ sides: [OverlapSide, OverlapSide]; files: SharedFile[] }>,
    read: Set<string>,
    at: string,
  ): void {
    const state = this.deps.state();
    const all = state.goalOverlaps ?? [];
    const mine = all.filter((record) => record.projectId === projectId);
    const next: GoalOverlapRecord[] = [];
    const seen = new Set<string>();
    for (const item of observed) {
      const sides = [...item.sides].sort((a, b) =>
        byPath(a.epicId, b.epicId),
      ) as [OverlapSide, OverlapSide];
      const id = overlapId(sides);
      seen.add(id);
      const known = mine.find((record) => record.id === id);
      next.push({
        ...known,
        id,
        projectId,
        sides,
        files: item.files.slice(0, keptFiles),
        fingerprint: overlapFingerprint(item.files),
        seenAt: at,
      });
    }
    const current = (side: OverlapSide) => {
      const goal = state.epics.find((item) => item.id === side.epicId);
      return !!goal && !goal.closedAt && goal.branch === side.branch;
    };
    for (const record of mine) {
      if (seen.has(record.id)) continue;
      if (record.merged) {
        const other = otherSide(record, record.merged.epicId);
        const goal = state.epics.find((item) => item.id === other.epicId);
        // Kept while the other goal still has to bring its base in.
        if (current(other) && goal?.updateNeeded) next.push(record);
        continue;
      }
      // A goal that could not be read this time keeps what was known about it.
      if (record.sides.every(current) && !record.sides.every((side) => read.has(side.epicId)))
        next.push(record);
    }
    state.goalOverlaps = [
      ...all.filter((record) => record.projectId !== projectId),
      ...next,
    ];
  }

  /**
   * Makes the goal's tasks that have not started wait for the other goal's tasks on its
   * branch, the ones that changed the shared files when that is known. Answers what was added.
   */
  private async wait(
    record: GoalOverlapRecord,
    dependentId: string,
  ): Promise<Array<{ taskId: string; prerequisites: string[] }>> {
    const state = this.deps.state();
    const side = otherSide(record, dependentId);
    const shared = new Set(record.files.map((file) => file.path));
    const onBranch = state.tasks.filter(
      (task) =>
        task.projectId === record.projectId &&
        task.kind !== "research" &&
        isOnBranch(task, { id: side.epicId, branch: side.branch }),
    );
    let prerequisites = onBranch;
    if (this.deps.readChanges) {
      const touching: WorkItem[] = [];
      for (const task of onBranch) {
        const changes = await this.deps.readChanges(task).catch(() => undefined);
        if (
          changes?.checkpoints.some((checkpoint) =>
            checkpoint.files.some((file) => shared.has(file.path)),
          )
        )
          touching.push(task);
      }
      if (touching.length) prerequisites = touching;
    }
    const waiting = state.tasks.filter(
      (task) =>
        task.projectId === record.projectId &&
        task.epicId === dependentId &&
        task.stage === "planned" &&
        !task.run.startedAt &&
        !isActive(task) &&
        !task.archivedAt,
    );
    const added: Array<{ taskId: string; prerequisites: string[] }> = [];
    for (const task of waiting) {
      const extra = prerequisites
        .map((item) => item.id)
        .filter((id) => !task.dependsOn?.includes(id));
      if (!extra.length) continue;
      const dependsOn = [...(task.dependsOn ?? []), ...extra];
      validateDependencies(state.tasks, task, dependsOn);
      task.dependsOn = dependsOn;
      task.updatedAt = now();
      added.push({ taskId: task.id, prerequisites: extra });
    }
    return added;
  }
}

/** Takes back the prerequisites a choice to wait added, where they are still there. */
function takeBack(
  state: AppState,
  choice: Extract<OverlapChoice, { kind: "depend" }>,
): void {
  for (const { taskId, prerequisites } of choice.added) {
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task?.dependsOn) continue;
    task.dependsOn = task.dependsOn.filter((id) => !prerequisites.includes(id));
    task.updatedAt = now();
  }
}

/** Open goals with work on their branch here, and the checkout it is in. */
function openGoals(
  state: AppState,
  projectId: string,
): Array<{ epic: Epic; folder: string }> {
  return state.epics.flatMap((epic) => {
    if (epic.projectId !== projectId || epic.closedAt || !epic.branch) return [];
    const folder = state.tasks.find(
      (task) => isOnBranch(task, epic) && task.run.workspace,
    )?.run.workspace;
    return folder ? [{ epic, folder }] : [];
  });
}

/** Files the goal's running workers declared they are changing and have not recorded yet. */
function declaredFiles(state: AppState, epic: Epic): Set<string> {
  const running = new Set(
    state.tasks.filter((task) => task.epicId === epic.id && isActive(task)).map((task) => task.id),
  );
  return new Set(
    (state.fleetDeclarations ?? [])
      .filter(
        (declaration) =>
          declaration.projectId === epic.projectId &&
          declaration.branch === epic.branch &&
          !declaration.recordedAt &&
          running.has(declaration.taskId),
      )
      .flatMap((declaration) => declaration.symbols.map(fileOf))
      .filter((path) => !!path && !path.startsWith("../")),
  );
}

/** The paths a goal changed against where its branch meets its base, committed or not. */
async function readGoal(
  project: Project,
  epic: Epic,
  folder: string,
  declared: Set<string>,
): Promise<GoalRead> {
  const branch = epic.branch!;
  const head = await git(folder, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => {
    throw new Error("Its checkout could not be read.");
  });
  const checkedOut = head === branch;
  const ref = checkedOut ? "HEAD" : `refs/heads/${branch}`;
  if (!checkedOut && !(await refExists(folder, ref)))
    throw new Error(`Its branch ${branch} is not on this computer.`);
  const since = await meetingPoint(folder, project, epic, ref);
  const paths = checkedOut
    ? [
        ...splitNul(await git(folder, ["diff", "--name-only", "-z", "--no-renames", since])),
        ...splitNul(await git(folder, ["ls-files", "--others", "--exclude-standard", "-z"])),
      ]
    : splitNul(await git(folder, ["diff", "--name-only", "-z", "--no-renames", since, ref]));
  return {
    side: {
      epicId: epic.id,
      branch,
      ...(epic.baseRevision ? { baseRevision: epic.baseRevision } : {}),
    },
    folder,
    ref,
    checkedOut,
    paths: new Set(paths),
    declared,
  };
}

/** Where the goal's branch meets its base: the base as last fetched, or where the goal began. */
async function meetingPoint(
  folder: string,
  project: Project,
  epic: Epic,
  ref: string,
): Promise<string> {
  const base = epic.baseBranch ?? project.baseBranch;
  if (base) {
    const remote = await primaryRemote(folder).catch(() => undefined);
    const wanted = [remote && `refs/remotes/${remote}/${base}`, `refs/heads/${base}`].filter(
      (name): name is string => !!name,
    );
    const present = (
      await git(folder, ["for-each-ref", "--format=%(refname)", ...wanted])
    ).split(/\r?\n/);
    const target = wanted.find((name) => present.includes(name));
    if (target) return git(folder, ["merge-base", target, ref]);
  }
  if (epic.baseRevision) return git(folder, ["merge-base", epic.baseRevision, ref]);
  throw new Error("Its base branch is not known on this computer.");
}

/**
 * Each path's content as Git would store it: hashed from the checkout with the repository's
 * filters, or read from the branch. Null when deleted; undefined when it could not be read.
 */
async function contentOf(
  read: GoalRead,
  paths: string[],
): Promise<Map<string, string | null | undefined>> {
  const content = new Map<string, string | null | undefined>();
  if (!read.checkedOut) {
    for (const batch of chunks(paths, pathBatch)) {
      const listed = await git(read.folder, [
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        "--full-tree",
        read.ref,
        "--",
        ...batch,
      ]).catch(() => undefined);
      const found = new Map(
        splitNul(listed ?? "").map((entry) => {
          const tab = entry.indexOf("\t");
          return [entry.slice(tab + 1), entry.slice(0, tab).split(" ")[2]] as const;
        }),
      );
      for (const path of batch)
        content.set(path, listed === undefined ? undefined : (found.get(path) ?? null));
    }
    return content;
  }
  const files: string[] = [];
  for (const path of paths) {
    const full = join(read.folder, path);
    const entry = await lstat(full).catch((error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" || error.code === "ENOTDIR" ? null : undefined,
    );
    if (entry === null) content.set(path, null);
    else if (entry?.isFile()) files.push(path);
    else if (entry?.isSymbolicLink())
      content.set(path, await readlink(full).then((to) => `link:${to}`, () => undefined));
    else content.set(path, undefined);
  }
  const hash = async (batch: string[]) => {
    const hashes = (await git(read.folder, ["hash-object", "--", ...batch])).split(/\r?\n/);
    batch.forEach((path, index) => content.set(path, hashes[index] || undefined));
  };
  for (const batch of chunks(files, pathBatch))
    await hash(batch).catch(async () => {
      // One file Git cannot hash, such as a large file without its filter, spoils only itself.
      for (const path of batch) await hash([path]).catch(() => content.set(path, undefined));
    });
  return content;
}

/** The commit a pull request merges: its branch as the remote has it, or what MemCode pushed. */
async function pullRequestHead(
  repo: string,
  remote: string | undefined,
  pull: { branch: string; revision?: string },
): Promise<string> {
  if (remote) {
    await fetchBranch(repo, remote, pull.branch);
    const tracking = `refs/remotes/${remote}/${pull.branch}`;
    if (await refExists(repo, tracking))
      return git(repo, ["rev-parse", "--verify", `${tracking}^{commit}`]);
  }
  for (const candidate of [pull.revision, `refs/heads/${pull.branch}`]) {
    if (!candidate) continue;
    const commit = await git(repo, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]).catch(
      () => "",
    );
    if (commit) return commit;
  }
  throw new Error(`The head of the pull request from ${pull.branch} is not on this computer.`);
}
