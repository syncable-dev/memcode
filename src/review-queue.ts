import { isActive, isQuickChanges } from "./domain";
import { checkFor, type PullRequestCheck } from "./goal-standing";
import {
  isDismissed,
  mergeWait,
  otherSide,
  overlapCounts,
  overlapsOf,
  type GoalOverlapRecord,
} from "./goal-overlap";
import { currentPullRequest, isOnBranch } from "./goal-work";
import { epicReadiness, plural, type EpicPullRequest, type PrReviewResult } from "./pull-request";
import type { Epic, WorkItem } from "./shared";
import { redoStatus, redoWaitingLine } from "./team-work";

/**
 * What the Review page lists: every goal whose work is heading into its base, grouped by
 * who acts next. The Roadmap shows only the one-word pill from the same reading.
 * Built from what MemCode already keeps; nothing here asks Git or GitHub.
 */

export type ReviewGroup = "needs-you" | "in-progress" | "waiting" | "shipped";
export type ReviewTone = "ok" | "warn" | "danger" | "muted";

export interface ReviewItem {
  epicId: string;
  group: ReviewGroup;
  /** One line: what stands now. */
  status: string;
  tone: ReviewTone;
  /** The longer reason, for a tooltip or the detail pane. */
  detail?: string;
  pullRequest?: EpicPullRequest;
  /** Review findings nobody has sent to a worker yet. */
  findings?: number;
  /** The goal whose pull request merges first, when this one waits for it. */
  after?: string;
}

export interface ReviewFacts {
  epics: readonly Epic[];
  tasks: readonly WorkItem[];
  pullRequests?: readonly EpicPullRequest[];
  pullRequestChecks?: readonly PullRequestCheck[];
  goalOverlaps?: readonly GoalOverlapRecord[];
  /** The project pushes each goal's work when a task finishes: teammates' is on the branch. */
  publishes?: boolean;
  now: string;
}

export const groupOrder: readonly ReviewGroup[] = [
  "needs-you",
  "in-progress",
  "waiting",
  "shipped",
];

export const groupLabel: Record<ReviewGroup, string> = {
  "needs-you": "Needs you",
  "in-progress": "In progress",
  waiting: "Waiting on another pull request",
  shipped: "Shipped this week",
};

const shippedWindowMs = 7 * 24 * 60 * 60 * 1000;

export function reviewQueue(facts: ReviewFacts): ReviewItem[] {
  const items = facts.epics.flatMap((goal) => {
    const item = goal.closedAt ? shippedItem(facts, goal) : openItem(facts, goal);
    return item ? [item] : [];
  });
  return items.sort(
    (a, b) => groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group),
  );
}

export interface GoalPill {
  label: string;
  tone: ReviewTone;
  detail?: string;
  /** The goal is on the Review page, so the pill opens it there. */
  inReview: boolean;
}

/** The one status a Roadmap card shows. */
export function goalPill(facts: ReviewFacts, epicId: string): GoalPill {
  const goal = facts.epics.find((item) => item.id === epicId);
  if (!goal) return { label: "Planned", tone: "muted", inReview: false };
  const item = goal.closedAt ? undefined : openItem(facts, goal);
  if (item) return { ...pillFor(item), detail: item.detail, inReview: true };
  const stories = facts.tasks.filter((task) => task.epicId === goal.id);
  const started = stories.some((task) => task.stage !== "planned" || isActive(task));
  return started
    ? { label: "In progress", tone: "muted", inReview: false }
    : { label: "Planned", tone: "muted", inReview: false };
}

function pillFor(item: ReviewItem): Pick<GoalPill, "label" | "tone"> {
  if (item.findings) return { label: `In review · ${plural(item.findings, "finding")}`, tone: "warn" };
  if (item.group === "in-progress") return { label: "In review", tone: "muted" };
  return { label: item.status, tone: item.tone };
}

/** Shipped in the last week, so the Review page still lists it. */
export function isRecentlyShipped(goal: Pick<Epic, "closedAt">, now: string): boolean {
  return Date.parse(now) - Date.parse(goal.closedAt ?? "") < shippedWindowMs;
}

function shippedItem(facts: ReviewFacts, goal: Epic): ReviewItem | undefined {
  if (!isRecentlyShipped(goal, facts.now)) return undefined;
  const pullRequest = (facts.pullRequests ?? [])
    .filter((item) => item.epicId === goal.id && item.state === "merged")
    .at(-1);
  return {
    epicId: goal.id,
    group: "shipped",
    status: pullRequest?.number ? `Merged in PR #${pullRequest.number}` : "Shipped",
    tone: "ok",
    pullRequest,
  };
}

function openItem(facts: ReviewFacts, goal: Epic): ReviewItem | undefined {
  const stories = facts.tasks as WorkItem[];
  const readiness = epicReadiness(stories, goal, facts.publishes);
  const pullRequest = currentPullRequest(facts.pullRequests, goal);
  const open = pullRequest && pullRequest.state !== "merged" && pullRequest.state !== "closed";
  const base = pullRequest?.base || goal.baseBranch || "the base branch";
  const item = (fields: Omit<ReviewItem, "epicId" | "pullRequest">): ReviewItem => ({
    epicId: goal.id,
    ...(open ? { pullRequest } : {}),
    ...fields,
  });
  // A file one side deleted or replaced whole: only a person can say which version goes on.
  const choices = goal.resolving?.choices ?? [];
  if (choices.length)
    return item({
      group: "needs-you",
      status: "Pick a version",
      tone: "warn",
      detail: `You and your team both changed ${choices.map((choice) => choice.file).join(", ")}.`,
    });
  // The version is picked; what it dropped is being redone before the merge is committed.
  const redo = goal.resolving?.redo ?? [];
  if (redo.length && !goal.resolving?.files.length) {
    const worker = stories.find((story) => story.id === goal.resolving?.taskId);
    return worker && isActive(worker)
      ? item({ group: "in-progress", status: redoStatus(redo), tone: "muted" })
      : item({
          group: "needs-you",
          status: "Not redone yet",
          tone: "warn",
          detail: redoWaitingLine(redo),
        });
  }
  // Finished work that doesn't build stays on this computer until someone fixes it.
  if (goal.publishing?.state === "broken" && !goal.resolving && !readiness.active)
    return item({
      group: "needs-you",
      status: "Build fails, not pushed",
      tone: "danger",
      ...(goal.publishing.reason ? { detail: goal.publishing.reason } : {}),
    });
  if (!open) {
    if (!readiness.isReady) return undefined;
    return item(readyToOpen(goal, stories, readiness.ready));
  }
  if (goal.resolving)
    return item({
      group: "in-progress",
      status: `Worker resolving conflicts with ${goal.resolving.base}`,
      tone: "muted",
    });
  if (readiness.active)
    return item({
      group: "in-progress",
      status: `${plural(readiness.active, "task")} running`,
      tone: "muted",
    });
  const blocker = blockerOf(facts, goal, pullRequest, base);
  if (blocker) return item(blocker);
  const { review, proposedMerge } = pullRequest;
  if (review?.state === "running" || proposedMerge?.state === "running")
    return item({ group: "in-progress", status: "Checks running", tone: "muted" });
  if (!review && !proposedMerge)
    return item({ group: "in-progress", status: "Not checked yet", tone: "muted" });
  const findings = undecided(review);
  if (findings)
    return item({
      group: "needs-you",
      status: plural(findings, "finding"),
      tone: "warn",
      findings,
    });
  return item({
    group: "needs-you",
    status: "Ready to merge",
    tone: "ok",
    ...(review?.state === "unavailable" && review.reason
      ? { detail: `The code review couldn't run: ${review.reason}` }
      : {}),
  });
}

/** Finished work with no pull request known here yet: one to open, or a teammate's to look at. */
function readyToOpen(
  goal: Epic,
  tasks: readonly WorkItem[],
  ready: number,
): Omit<ReviewItem, "epicId" | "pullRequest"> {
  if (isQuickChanges(goal))
    return {
      group: "needs-you",
      status: `Ready to ship ${plural(ready, "quick change")}`,
      tone: "ok",
    };
  if (tasks.some((task) => isOnBranch(task, goal)))
    return { group: "needs-you", status: "Ready for a pull request", tone: "ok" };
  return {
    group: "needs-you",
    status: "Ready to review",
    tone: "ok",
    detail: "Your team's work.",
  };
}

/** What stops the merge and needs a person: conflicts, a failed build, a base to bring in, or a goal to wait for. */
function blockerOf(
  facts: ReviewFacts,
  goal: Epic,
  pullRequest: EpicPullRequest,
  base: string,
): Omit<ReviewItem, "epicId" | "pullRequest"> | undefined {
  const built = pullRequest.proposedMerge;
  const github = checkFor(facts.pullRequestChecks, pullRequest);
  if (built?.state === "failed" && built.conflicts?.length)
    return {
      group: "needs-you",
      status: `Conflicts with ${base}`,
      tone: "warn",
      detail: `It conflicts with ${base} in ${plural(built.conflicts.length, "file")}.`,
    };
  if (github?.state === "open" && github.conflicts)
    return {
      group: "needs-you",
      status: `Conflicts with ${base}`,
      tone: "warn",
      detail: `GitHub reports that PR #${github.number} conflicts with ${base}.`,
    };
  if (built?.state === "failed")
    return { group: "needs-you", status: "Build failed", tone: "danger" };
  if (goal.updateNeeded?.files.length)
    return {
      group: "needs-you",
      status: `Bring ${base} in first`,
      tone: "warn",
      detail: goal.updateNeeded.reason,
    };
  const wait = mergeWait(
    { epics: facts.epics, pullRequests: facts.pullRequests, goalOverlaps: facts.goalOverlaps },
    goal.id,
  );
  if (!wait) return undefined;
  const first = waitsFor(facts, goal);
  return {
    group: "waiting",
    status: first ? `Merges after ${first.identifier}` : "Waits for another goal",
    tone: "warn",
    detail: wait,
    ...(first ? { after: first.id } : {}),
  };
}

/** The goal this one was set to wait for. */
function waitsFor(facts: ReviewFacts, goal: Epic): Epic | undefined {
  for (const record of overlapsOf(facts.goalOverlaps, goal)) {
    if (record.choice?.kind !== "depend" || record.choice.dependent !== goal.id) continue;
    const side = otherSide(record, goal.id);
    const other = facts.epics.find((item) => item.id === side.epicId);
    if (other && !other.closedAt) return other;
  }
  return undefined;
}

function undecided(review: PrReviewResult | undefined): number {
  if (review?.state !== "found") return 0;
  return review.findings.filter((finding) => !review.fixes?.[finding.id]).length;
}

/** How a part of a pull request's readiness stands. "running" fills its bar part way. */
export type Standing = "ok" | "warn" | "bad" | "running" | "none";

/** Where a pull request stands among open ones that change the same files. */
export interface MergeOrderLine {
  standing: Standing;
  text: string;
}

/**
 * The merge order of an open goal, from the overlaps MemCode found: which goal goes
 * first, or that it shares files with another and nobody has decided yet. Nothing when
 * no other open goal changes its files, or the person set the overlap aside.
 */
export function mergeOrderOf(facts: ReviewFacts, epicId: string): MergeOrderLine | undefined {
  const goal = facts.epics.find((item) => item.id === epicId);
  if (!goal || goal.closedAt) return undefined;
  const live = overlapsOf(facts.goalOverlaps, goal).flatMap((record) => {
    const other = facts.epics.find((item) => item.id === otherSide(record, goal.id).epicId);
    return other && !other.closedAt && !isDismissed(record) ? [{ record, other }] : [];
  });
  const first = live.find(
    ({ record }) => record.choice?.kind === "depend" && record.choice.dependent === goal.id,
  );
  if (first) return { standing: "warn", text: `After ${first.other.identifier}` };
  const followers = live.filter(
    ({ record }) => record.choice?.kind === "depend" && record.choice.dependent !== goal.id,
  ).length;
  if (followers)
    return {
      standing: "ok",
      text: `First · ${followers} ${followers === 1 ? "goal follows" : "goals follow"}`,
    };
  const owned = live.find(({ record }) => record.choice?.kind === "owner");
  if (owned && owned.record.choice?.kind === "owner")
    return owned.record.choice.owner === goal.id
      ? { standing: "ok", text: `Owns the code shared with ${owned.other.identifier}` }
      : { standing: "warn", text: `${owned.other.identifier} owns the shared code` };
  const open = live[0];
  if (!open) return undefined;
  const { differ } = overlapCounts(open.record.files);
  const count = plural(open.record.files.length, "file");
  return differ
    ? {
        standing: "warn",
        text: `Shares ${count} with ${open.other.identifier} · ${differ} ${differ === 1 ? "differs" : "differ"}`,
      }
    : { standing: "ok", text: `Shares ${count} with ${open.other.identifier} · identical` };
}

/** A goal's cards in the "Ready for acceptance" lane, under the pull request they ship in. */
export interface AcceptanceGroup {
  /** Absent for the lane's cards that belong to no goal. */
  epicId?: string;
  identifier?: string;
  title?: string;
  /** "PR #6 · Ready to merge", "Ready for a pull request", "1 task still running" */
  status?: string;
  tone?: ReviewTone;
  detail?: string;
  /** The goal this one merges after, when it waits for it. */
  after?: string;
  /** There is something to review and accept: a pull request, or one ready to open. */
  canOpen: boolean;
  tasks: WorkItem[];
}

const groupRank = (group: AcceptanceGroup, items: Map<string, ReviewItem>) => {
  const item = group.epicId ? items.get(group.epicId) : undefined;
  return item ? groupOrder.indexOf(item.group) : groupOrder.length;
};

/**
 * The acceptance lane as the merge queue: each goal's cards under its pull request, the
 * goals that need the person first, and a goal that waits right under the one it waits for.
 */
export function acceptanceGroups(
  facts: ReviewFacts,
  laneTasks: readonly WorkItem[],
): AcceptanceGroup[] {
  const byGoal = new Map<string, WorkItem[]>();
  const loose: WorkItem[] = [];
  for (const task of laneTasks) {
    const goal = task.epicId ? facts.epics.find((item) => item.id === task.epicId) : undefined;
    if (goal) byGoal.set(goal.id, [...(byGoal.get(goal.id) ?? []), task]);
    else loose.push(task);
  }
  const items = new Map<string, ReviewItem>();
  const groups = [...byGoal].map(([epicId, tasks]) => {
    const goal = facts.epics.find((item) => item.id === epicId)!;
    const item = goal.closedAt ? undefined : openItem(facts, goal);
    if (item) items.set(epicId, item);
    return groupOf(facts, goal, tasks, item);
  });
  const base = groups
    .map((group, index) => ({ group, index }))
    .sort(
      (a, b) =>
        groupRank(a.group, items) - groupRank(b.group, items) ||
        orderOf(facts, a.group) - orderOf(facts, b.group) ||
        a.index - b.index,
    )
    .map(({ group }) => group);
  const queued = mergeQueue(base);
  return loose.length ? [...queued, { canOpen: false, tasks: loose }] : queued;
}

function groupOf(
  facts: ReviewFacts,
  goal: Epic,
  tasks: WorkItem[],
  item: ReviewItem | undefined,
): AcceptanceGroup {
  const named = { epicId: goal.id, identifier: goal.identifier, title: goal.title, tasks };
  if (item) {
    const number = item.pullRequest?.number;
    return {
      ...named,
      status: number ? `PR #${number} · ${item.status}` : item.status,
      tone: item.tone,
      canOpen: true,
      ...(item.detail ? { detail: item.detail } : {}),
      ...(item.after ? { after: item.after } : {}),
    };
  }
  const readiness = epicReadiness(facts.tasks as WorkItem[], goal, facts.publishes);
  const notReady = readiness.total - readiness.ready;
  return {
    ...named,
    status: readiness.active
      ? `${plural(readiness.active, "task")} still running`
      : notReady > 0
        ? `${plural(notReady, "task")} not ready yet`
        : "Nothing to merge yet",
    tone: "muted",
    canOpen: false,
  };
}

const orderOf = (facts: ReviewFacts, group: AcceptanceGroup) =>
  facts.epics.find((item) => item.id === group.epicId)?.order ?? Number.MAX_SAFE_INTEGER;

/** Places each goal that waits right after the goal it waits for. */
function mergeQueue(base: AcceptanceGroup[]): AcceptanceGroup[] {
  const placed = new Set<AcceptanceGroup>();
  const out: AcceptanceGroup[] = [];
  const place = (group: AcceptanceGroup) => {
    if (placed.has(group)) return;
    placed.add(group);
    out.push(group);
    for (const follower of base.filter((item) => item.after === group.epicId)) place(follower);
  };
  for (const group of base)
    if (!group.after || !base.some((item) => item.epicId === group.after)) place(group);
  base.forEach(place);
  return out;
}
