import {
  plural,
  type PrReviewResult,
  type ProposedMergeResult,
  type PullRequestStatus,
} from "./pull-request";
import type { MergeOrderLine, Standing } from "./review-queue";
import type { Epic } from "./shared";

/**
 * Accepting a goal, as the steps a person goes through from left to right: what ships,
 * its code review, the checks, and the merge. Each step says in a few words how it
 * stands, so the one that needs someone is plain without opening the others.
 */

export type AcceptStepId = "ships" | "review" | "checks" | "merge";

export interface AcceptStep {
  id: AcceptStepId;
  label: string;
  standing: Standing;
  text: string;
}

export interface AcceptFacts {
  hasPullRequest: boolean;
  /** The tasks that ship in it. */
  tasks: number;
  /** Work on this computer the pull request doesn't have yet, such as "1 commit to push". */
  pending?: string;
  /** Why a pull request can't be opened yet. */
  blocker?: string;
  status?: PullRequestStatus;
  review?: PrReviewResult;
  proposedMerge?: ProposedMergeResult;
  mergeOrder?: MergeOrderLine;
  /** Merge is available now. */
  ready: boolean;
}

type Part = Pick<AcceptStep, "standing" | "text">;

export function acceptSteps(facts: AcceptFacts): AcceptStep[] {
  return [
    { id: "ships", label: "What ships", ...shipsPart(facts) },
    { id: "review", label: "Code review", ...reviewPart(facts) },
    { id: "checks", label: "Checks", ...checksWithOrder(facts) },
    {
      id: "merge",
      label: facts.hasPullRequest ? "Merge" : "Pull request",
      standing: facts.ready ? "ok" : "none",
      text: facts.ready ? "Ready" : facts.hasPullRequest ? "Not yet" : "Not opened yet",
    },
  ];
}

/** Why the goal waits, said where the files to choose between are listed right above. */
export const choiceReason = (files: number): string =>
  `Pick a version of ${files === 1 ? "the file" : `the ${files} files`} above first.`;

/**
 * Why the goal waits when the block right above the steps already says what is going on:
 * files to pick a version of, or a change being redone after the pick.
 */
export function waitsAbove(resolving: Epic["resolving"]): string | undefined {
  const choices = resolving?.choices?.length ?? 0;
  if (choices) return choiceReason(choices);
  if (resolving?.redo?.length && !resolving.files.length)
    return "Waiting for the change above to be redone.";
  return undefined;
}

const needsSomeone: readonly Standing[] = ["bad", "warn"];

/** The step the drawer opens on: the first that needs someone, else Merge when it is ready. */
export function stepToOpen(steps: readonly AcceptStep[]): AcceptStepId {
  const stuck = steps.find((step) => needsSomeone.includes(step.standing));
  if (stuck) return stuck.id;
  const merge = steps.find((step) => step.id === "merge");
  if (merge?.standing === "ok") return "merge";
  return steps.find((step) => step.standing === "running")?.id ?? "ships";
}

function shipsPart(facts: AcceptFacts): Part {
  if (!facts.hasPullRequest && facts.blocker) return { standing: "warn", text: "Not ready yet" };
  if (facts.pending) return { standing: "warn", text: facts.pending };
  return { standing: "ok", text: plural(facts.tasks, "task") };
}

const afterOpening: Part = { standing: "none", text: "After it opens" };

function reviewPart(facts: AcceptFacts): Part {
  if (!facts.hasPullRequest) return afterOpening;
  const { review, status } = facts;
  if (status?.review === "changes-requested")
    return { standing: "warn", text: "Changes requested on GitHub" };
  if (review?.state === "running") return { standing: "running", text: "Reviewing…" };
  if (review?.state === "found") {
    const open = review.findings.filter((finding) => !review.fixes?.[finding.id]).length;
    return open
      ? { standing: "warn", text: plural(open, "finding") }
      : { standing: "ok", text: "Being fixed" };
  }
  if (review?.state === "passed") return { standing: "ok", text: "No findings" };
  if (review?.state === "unavailable") return { standing: "none", text: "Couldn't run" };
  if (status?.review === "review-required")
    return { standing: "warn", text: "Needs approval on GitHub" };
  return { standing: "none", text: "Not run yet" };
}

function checksPart(facts: AcceptFacts): Part {
  if (!facts.hasPullRequest) return afterOpening;
  const built = facts.proposedMerge;
  const github = facts.status?.checks;
  if (built?.state === "failed")
    return {
      standing: "bad",
      text: built.conflicts?.length
        ? `Conflicts in ${plural(built.conflicts.length, "file")}`
        : "Build failed",
    };
  if (github === "failing") return { standing: "bad", text: "GitHub checks failing" };
  if (built?.state === "running") return { standing: "running", text: "Building…" };
  if (github === "pending") return { standing: "running", text: "GitHub checks running" };
  if (built?.state === "passed") return { standing: "ok", text: "Build passed" };
  if (built?.state === "unavailable")
    return {
      standing: "none",
      text: built.needsCommand ? "No build command" : "Build didn't run",
    };
  if (github === "passing") return { standing: "ok", text: "GitHub checks passing" };
  return { standing: "none", text: "Not run yet" };
}

/** The checks and the merge order share a step: whichever holds it up is what it says. */
function checksWithOrder(facts: AcceptFacts): Part {
  const checks = checksPart(facts);
  const order = facts.mergeOrder;
  if (!order || !facts.hasPullRequest) return checks;
  if (needsSomeone.includes(checks.standing)) return checks;
  if (needsSomeone.includes(order.standing)) return order;
  return checks.standing === "ok"
    ? { standing: "ok", text: `${checks.text} · ${order.text}` }
    : checks;
}
