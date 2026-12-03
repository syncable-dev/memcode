import type { EpicPullRequest } from "./pull-request";
import type { Epic } from "./shared";

/**
 * Two open goals that change the same files, found while their work is under way
 * (runtime/goal-overlap.ts). Each goal works on its own branch in its own checkout, so
 * nothing else shows that they are building the same thing until they meet at merge.
 *
 * How a shared file compares between the two goals:
 * - `identical`: both have the same content in it, or both deleted it;
 * - `differ`: their contents are not the same, or one of them could not be read;
 * - `planned`: a worker of one goal declared it is about to change it.
 */
export type SharedFileKind = "identical" | "differ" | "planned";

export interface SharedFile {
  path: string;
  kind: SharedFileKind;
}

/** One goal of an overlap, as it was when they were last compared. */
export interface OverlapSide {
  epicId: string;
  branch: string;
  /** Its base revision then. A newer one means it has brought its base in since. */
  baseRevision?: string;
}

export type OverlapChoiceKind = "depend" | "owner" | "independent";

export type OverlapChoice =
  | {
      kind: "depend";
      /** The goal that waits for the other. */
      dependent: string;
      at: string;
      /** The prerequisites this added to the waiting goal's tasks, so they can be taken back. */
      added: Array<{ taskId: string; prerequisites: string[] }>;
    }
  | { kind: "owner"; owner: string; at: string }
  /** Hidden until the overlap changes. */
  | { kind: "independent"; at: string; fingerprint: string };

export type MergeTrialOutcome = "identical" | "conflicts" | "clean";

/** Both pull requests merged onto the tip of their base in a temporary checkout. */
export interface MergeTrial {
  at: string;
  base: string;
  /** The tip of the base it merged onto. */
  target: string;
  /** The head of each pull request that was merged. */
  heads: Array<{ epicId: string; commit: string; number?: number }>;
  outcome: MergeTrialOutcome;
  /** With conflicts, the files Git could not merge; otherwise the files both change. */
  files: string[];
  /** The order that merged, first goal first. */
  order?: [string, string];
  /** The reverse order was tried as well. */
  bothOrders?: boolean;
}

/** What MemCode keeps about two goals that change the same files. */
export interface GoalOverlapRecord {
  /** The two goals and their branches, in a stable order. */
  id: string;
  projectId: string;
  sides: [OverlapSide, OverlapSide];
  files: SharedFile[];
  /** Changes when a file joins or leaves the overlap or compares differently. Files about to change do not count. */
  fingerprint: string;
  seenAt: string;
  choice?: OverlapChoice;
  trial?: MergeTrial;
  /** One of the two merged while they shared files. The other brings its base in before it merges. */
  merged?: {
    epicId: string;
    at: string;
    /** The pull request that merged, acted on once. */
    pullRequest: string;
  };
}

export interface GoalOverlapReport {
  projectId: string;
  checkedAt?: string;
  overlaps: GoalOverlapRecord[];
  /** Goals whose files could not be compared this time, and why. */
  unread: Array<{ epicId: string; reason: string }>;
}

export const overlapId = (sides: readonly OverlapSide[]) =>
  sides
    .map((side) => `${side.epicId}@${side.branch}`)
    .sort()
    .join("|");

export function overlapCounts(files: readonly SharedFile[]) {
  return {
    identical: files.filter((file) => file.kind === "identical").length,
    differ: files.filter((file) => file.kind === "differ").length,
    planned: files.filter((file) => file.kind === "planned").length,
  };
}

/** “Shares 16 files with “Runtime” · 9 identical, 7 differ” */
export function overlapSummary(
  files: readonly SharedFile[],
  other: Pick<Epic, "title">,
): string {
  const { identical, differ, planned } = overlapCounts(files);
  const parts: string[] = [];
  if (identical || differ)
    parts.push(`${identical} identical`, `${differ} ${differ === 1 ? "differs" : "differ"}`);
  if (planned) parts.push(`${planned} about to change`);
  const count = `${files.length} ${files.length === 1 ? "file" : "files"}`;
  return `Shares ${count} with “${other.title}” · ${parts.join(", ")}`;
}

/** The overlap is set aside until it changes. */
export const isDismissed = (record: GoalOverlapRecord) =>
  record.choice?.kind === "independent" &&
  record.choice.fingerprint === record.fingerprint &&
  !record.merged;

/** The overlaps a goal is in on the branch it is on now. */
export function overlapsOf(
  records: readonly GoalOverlapRecord[] | undefined,
  goal: Pick<Epic, "id" | "branch">,
): GoalOverlapRecord[] {
  return (records ?? []).filter((record) =>
    record.sides.some(
      (side) => side.epicId === goal.id && side.branch === goal.branch,
    ),
  );
}

export const otherSide = (record: GoalOverlapRecord, epicId: string) =>
  record.sides.find((side) => side.epicId !== epicId) ?? record.sides[1];

/** Its pull request for that branch merged. */
export const mergedOn = (
  pullRequests: readonly EpicPullRequest[] | undefined,
  side: OverlapSide,
) =>
  !!pullRequests?.some(
    (item) =>
      item.epicId === side.epicId &&
      item.branch === side.branch &&
      item.state === "merged",
  );

/**
 * Why a goal's pull request should not merge yet, if it should not: another goal merged
 * code it also changes and its base has not been brought in since, or the person made it
 * wait for a goal that has not merged. Work on the goal goes on either way.
 */
export function mergeWait(
  facts: {
    epics: readonly Epic[];
    pullRequests?: readonly EpicPullRequest[];
    goalOverlaps?: readonly GoalOverlapRecord[];
  },
  epicId: string,
): string | undefined {
  const goal = facts.epics.find((item) => item.id === epicId);
  if (!goal || goal.closedAt) return undefined;
  const base = goal.baseBranch ?? "the base branch";
  if (goal.updateNeeded?.files.length)
    return `Bring ${base} into “${goal.title}” before merging. ${goal.updateNeeded.reason}`;
  for (const record of overlapsOf(facts.goalOverlaps, goal)) {
    if (record.choice?.kind !== "depend" || record.choice.dependent !== goal.id)
      continue;
    const side = otherSide(record, goal.id);
    const other = facts.epics.find((item) => item.id === side.epicId);
    if (!other || other.closedAt || other.branch !== side.branch) continue;
    if (mergedOn(facts.pullRequests, side)) continue;
    return `“${goal.title}” waits for “${other.title}”. Merge “${other.title}” first, then bring ${base} into this goal.`;
  }
  return undefined;
}
