import type { EpicPullRequest } from "./pull-request";
import type { Epic } from "./shared";

/**
 * What Git and GitHub said about a goal's branch and pull requests. Only what they said:
 * nothing here is filled in by guessing.
 */

/** What Git on this computer says about an open goal's branch, read when the Roadmap asks. */
export interface GoalLocalFacts {
  epicId: string;
  branch: string;
  /** The integration branch the goal merges into. */
  target: string;
  /** Changed files in the goal's folder that aren't committed. */
  edits: number;
  /** Commits on the goal's branch that its copy on the remote doesn't have. */
  unpushed: number;
  /** The branch has no copy on the remote yet, so none of its commits are pushed. */
  neverPushed: boolean;
  /** The project has no remote to push to. */
  noRemote?: boolean;
  /**
   * Commits on the target, as this computer last fetched it, that the goal's branch
   * doesn't have. Absent when the target isn't on this computer.
   */
  targetAhead?: number;
  checkedAt: string;
}

/** What GitHub said about one of a goal's pull requests when MemCode last asked. */
export interface PullRequestCheck {
  epicId: string;
  branch: string;
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  /** GitHub reports that it conflicts with the branch it merges into. */
  conflicts: boolean;
  /** The commit GitHub made when it merged. */
  mergeCommit?: string;
  checkedAt: string;
}

/** A shipped branch's local tidy-up that hasn't finished. The merge stands either way. */
export interface CleanupPending {
  /** What is left, in one plain sentence. */
  reason: string;
  /** The error as the system gave it, for Details. */
  detail?: string;
  /** The branch that shipped: its folder is what is left. */
  branch: string;
  /** Where it merged. */
  mergedInto: string;
  /** Its history is in the project's index already, so a retry doesn't add it again. */
  imported?: boolean;
  attempts: number;
  since: string;
}

/** The check that belongs to this pull request: the same number, or the branch's when it has none yet. */
export function checkFor(
  checks: readonly PullRequestCheck[] | undefined,
  pullRequest: Pick<EpicPullRequest, "epicId" | "branch" | "number"> | undefined,
): PullRequestCheck | undefined {
  if (!pullRequest) return undefined;
  const own = (checks ?? []).filter(
    (check) =>
      check.epicId === pullRequest.epicId && check.branch === pullRequest.branch,
  );
  return pullRequest.number
    ? own.find((check) => check.number === pullRequest.number)
    : own.at(-1);
}

/** The pull request a shipped goal merged with, and what GitHub said about it. */
export interface ShippedPullRequest {
  pullRequest?: EpicPullRequest;
  /** The full merge commit, once GitHub was asked. */
  mergeCommit?: string;
}

export function shippedPullRequest(
  pullRequests: readonly EpicPullRequest[] | undefined,
  checks: readonly PullRequestCheck[] | undefined,
  goal: Pick<Epic, "id">,
): ShippedPullRequest {
  const pullRequest = (pullRequests ?? [])
    .filter((item) => item.epicId === goal.id && item.state === "merged")
    .at(-1);
  // A merge from the PR sheet records its commit at once; GitHub's answer can come later.
  const mergeCommit =
    checkFor(checks, pullRequest)?.mergeCommit ?? pullRequest?.mergeCommit;
  return { pullRequest, ...(mergeCommit ? { mergeCommit } : {}) };
}

/** The merge commit's page on GitHub, from the pull request's own address. */
export function mergeCommitUrl(
  pullRequestUrl: string | undefined,
  commit: string | undefined,
): string | undefined {
  if (!pullRequestUrl || !commit || !/^[0-9a-f]{40}$/.test(commit)) return undefined;
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/\d+$/.exec(
    pullRequestUrl,
  );
  return match ? `https://github.com/${match[1]}/${match[2]}/commit/${commit}` : undefined;
}

/** "N open goals · M shipped": a shipped goal is one whose last pull request merged. */
export function goalCounts(goals: readonly Pick<Epic, "closedAt">[]): {
  open: number;
  shipped: number;
} {
  const shipped = goals.filter((goal) => goal.closedAt).length;
  return { open: goals.length - shipped, shipped };
}
