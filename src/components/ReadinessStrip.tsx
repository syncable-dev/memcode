import type { ReactNode } from "react";
import {
  plural,
  type PrReviewResult,
  type ProposedMergeResult,
  type PullRequestPlan,
  type PullRequestStatus,
} from "../pull-request";
import type { MergeOrderLine, Standing } from "../review-queue";
import type { MergeChecks } from "./PrChecks";

export type { MergeOrderLine } from "../review-queue";

export interface ReadinessPart {
  label: string;
  standing: Standing;
  text: string;
}

/**
 * One summary above the pull request: a headline with the next action, and three parts
 * (checks, code review, merge order) that each say how they stand in a few words.
 */
export function ReadinessStrip({
  plan,
  checks,
  ready,
  reason,
  mergeOrder,
  actions,
}: {
  plan: PullRequestPlan;
  /** The checks before merge, once there is a pull request on GitHub to check. */
  checks?: MergeChecks;
  ready: boolean;
  /** Why Merge is unavailable, or what stops the pull request. */
  reason?: string;
  mergeOrder?: MergeOrderLine;
  actions: ReactNode;
}) {
  const parts = readinessParts({
    status: plan.status,
    review: checks?.review,
    proposedMerge: checks?.proposedMerge,
    hasPullRequest: !!checks,
    mergeOrder,
  });
  return (
    <section className="readiness" aria-label="Ready to merge?">
      <header>
        <div>
          <strong>{headline(plan, ready, reason)}</strong>
          {!ready && reason && <span>{reason}</span>}
        </div>
        {actions}
      </header>
      <div className="readiness-parts">
        {parts.map((part) => (
          <div key={part.label} className={"readiness-part " + part.standing}>
            <span>{part.label}</span>
            <i aria-hidden="true" />
            <small>{part.text}</small>
          </div>
        ))}
      </div>
    </section>
  );
}

function headline(plan: PullRequestPlan, ready: boolean, reason?: string): string {
  if (!plan.existing)
    return plan.blocker ? "Not ready for a pull request" : "Ready for a pull request";
  if (ready) return "Ready to merge";
  return reason ? "Not ready to merge yet" : "Checking the pull request";
}

/** The three parts of the strip, from what MemCode and GitHub said. */
export function readinessParts(input: {
  status?: PullRequestStatus;
  review?: PrReviewResult;
  proposedMerge?: ProposedMergeResult;
  hasPullRequest: boolean;
  mergeOrder?: MergeOrderLine;
}): ReadinessPart[] {
  return [
    { label: "Checks", ...checksPart(input) },
    { label: "Code review", ...reviewPart(input) },
    {
      label: "Merge order",
      ...(input.mergeOrder ?? { standing: "ok", text: "No other goal changes these files" }),
    },
  ];
}

type Part = Pick<ReadinessPart, "standing" | "text">;

function checksPart(input: {
  status?: PullRequestStatus;
  proposedMerge?: ProposedMergeResult;
  hasPullRequest: boolean;
}): Part {
  if (!input.hasPullRequest) return { standing: "none", text: "Run once the pull request is open" };
  const built = input.proposedMerge;
  const github = input.status?.checks;
  if (built?.state === "failed")
    return {
      standing: "bad",
      text: built.conflicts?.length
        ? `Conflicts in ${plural(built.conflicts.length, "file")}`
        : "Build of the merge failed",
    };
  if (github === "failing") return { standing: "bad", text: "GitHub checks failing" };
  if (built?.state === "running") return { standing: "running", text: "Building the merge" };
  if (github === "pending") return { standing: "running", text: "GitHub checks running" };
  if (built?.state === "passed") return { standing: "ok", text: "Build of the merge passed" };
  if (built?.state === "unavailable")
    return {
      standing: "none",
      text: built.needsCommand ? "No build command yet" : "Build of the merge didn't run",
    };
  if (github === "passing") return { standing: "ok", text: "GitHub checks passing" };
  return { standing: "none", text: "Not run yet" };
}

function reviewPart(input: {
  status?: PullRequestStatus;
  review?: PrReviewResult;
  hasPullRequest: boolean;
}): Part {
  if (!input.hasPullRequest) return { standing: "none", text: "Runs once the pull request is open" };
  const { review } = input;
  if (input.status?.review === "changes-requested")
    return { standing: "warn", text: "Changes requested on GitHub" };
  if (review?.state === "running") return { standing: "running", text: "Reviewing the whole PR" };
  if (review?.state === "found") {
    const open = review.findings.filter((finding) => !review.fixes?.[finding.id]).length;
    return open
      ? { standing: "warn", text: `${plural(open, "finding")} to decide` }
      : { standing: "ok", text: "Findings sent to workers" };
  }
  if (review?.state === "passed") return { standing: "ok", text: "No findings" };
  if (review?.state === "unavailable") return { standing: "none", text: "Couldn't run" };
  if (input.status?.review === "review-required")
    return { standing: "warn", text: "Approval required on GitHub" };
  return { standing: "none", text: "Not run yet" };
}
