import type { EpicPullRequest, EpicReadiness } from "./pull-request";
import type { Epic } from "./shared";

/**
 * Where a goal's code is, for its Roadmap card: on this computer, on GitHub, and the one
 * thing to do next. Built only from what Git and GitHub said; a fact nobody has read yet
 * is "Not checked yet", never a guess.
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

export type Tone = "ok" | "warn" | "muted";

export interface LocationLine {
  text: string;
  tone?: Tone;
  /** Nobody has read this yet: the card offers a refresh. */
  unknown?: boolean;
}

export type NextStep =
  /** Merge the target into the goal's branch (the card's update action). */
  | { kind: "bring-in"; label: string }
  /** The pull request sheet: create the PR, push the update, or merge. */
  | { kind: "pull-request"; label: string }
  /** Nothing to click yet. */
  | { kind: "wait"; label: string }
  | { kind: "none" };

export interface NeedsUpdate {
  kind: "target-ahead" | "conflicts";
  label: string;
  detail: string;
}

export interface GoalLocation {
  computer: LocationLine[];
  github: LocationLine & { number?: number; url?: string };
  next: NextStep;
  needsUpdate?: NeedsUpdate;
}

export interface GoalLocationInput {
  epic: Pick<Epic, "updateNeeded" | "resolving" | "closedAt">;
  /** The branch the goal merges into. */
  target: string;
  /** A worker has worked on the goal's current branch here. */
  started: boolean;
  /** What Git said, once the Roadmap asked. */
  local?: GoalLocalFacts;
  /** The pull request of the goal's current branch. */
  pullRequest?: EpicPullRequest;
  /** What GitHub last said about that pull request. */
  check?: PullRequestCheck;
  readiness: Pick<EpicReadiness, "ready" | "active" | "isReady">;
  quickChanges?: boolean;
}

const counted = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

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

/** Shown on the card only while it is true, and says which of the two it is. */
export function needsUpdate(
  input: Pick<GoalLocationInput, "epic" | "target" | "local" | "pullRequest" | "check">,
): NeedsUpdate | undefined {
  const { epic, target, local, pullRequest, check } = input;
  if (epic.closedAt || epic.resolving) return undefined;
  if (pullRequest?.state !== "merged" && check?.state === "open" && check.conflicts)
    return {
      kind: "conflicts",
      label: "Needs update · conflicts on GitHub",
      detail: `PR #${check.number} conflicts with ${target} on GitHub. Bring ${target} into this goal, then push the update.`,
    };
  // Flagged when another goal merged files this one uses. Already brought in: not true any more.
  if (!epic.updateNeeded || local?.targetAhead === 0) return undefined;
  return {
    kind: "target-ahead",
    label: `Needs update · ${target} moved ahead`,
    detail: epic.updateNeeded.reason,
  };
}

function computerLines(input: GoalLocationInput): LocationLine[] {
  const { local, started, target } = input;
  if (!started) return [{ text: "No work here yet", tone: "muted" }];
  if (!local) return [{ text: "Not checked yet", tone: "muted", unknown: true }];
  const lines: LocationLine[] = [];
  if (local.edits) lines.push({ text: `${counted(local.edits, "local edit")}, not committed` });
  if (local.noRemote) lines.push({ text: "No remote to push to", tone: "muted" });
  else if (local.neverPushed)
    lines.push(
      local.unpushed
        ? { text: `${counted(local.unpushed, "commit")}, not pushed yet` }
        : { text: "Not pushed yet", tone: "muted" },
    );
  else if (local.unpushed) lines.push({ text: `${counted(local.unpushed, "commit")} not pushed` });
  else if (!local.edits) lines.push({ text: "Everything is pushed", tone: "ok" });
  if (local.targetAhead === undefined)
    lines.push({ text: `${target}: not checked yet`, tone: "muted", unknown: true });
  else if (local.targetAhead === 0)
    lines.push({ text: `Has the latest ${target}`, tone: "ok" });
  else
    lines.push({
      text: `${target} has ${counted(local.targetAhead, "newer commit")}`,
      tone: "warn",
    });
  return lines;
}

function githubLine(input: GoalLocationInput): GoalLocation["github"] {
  const { pullRequest, check, target } = input;
  if (!pullRequest) return { text: "No PR yet", tone: "muted" };
  const number = pullRequest.number ?? check?.number;
  const url = number ? (pullRequest.number ? pullRequest.url : check?.url) : undefined;
  const base = pullRequest.base || target;
  if (pullRequest.state === "merged")
    return {
      text: number ? `Merged into ${base} in PR #${number}` : `Merged into ${base}`,
      tone: "ok",
      number,
      url,
    };
  if (!number)
    // Opened in the browser: GitHub hasn't told MemCode its number yet.
    return { text: "PR not checked yet", tone: "muted", unknown: true };
  if (pullRequest.state === "closed" || check?.state === "closed")
    return { text: `PR #${number} was closed`, tone: "muted", number, url };
  if (check?.state === "merged")
    return { text: `PR #${number} merged on GitHub`, tone: "ok", number, url };
  if (check?.conflicts)
    return { text: `PR #${number} conflicts with ${base}`, tone: "warn", number, url };
  if (!check)
    return { text: `PR #${number} open · not checked yet`, unknown: true, number, url };
  return { text: `PR #${number} open`, tone: "ok", number, url };
}

function nextStep(input: GoalLocationInput, update: NeedsUpdate | undefined): NextStep {
  const { epic, readiness, pullRequest, local, target, quickChanges } = input;
  if (epic.resolving) return { kind: "none" };
  if (readiness.active)
    return { kind: "wait", label: `Wait for ${counted(readiness.active, "running task")}` };
  const bringIn = { kind: "bring-in" as const, label: `Bring ${target} into this goal` };
  if (update) return bringIn;
  if (pullRequest && pullRequest.state !== "merged" && pullRequest.state !== "closed") {
    // Opened in the browser: the sheet shows it, and GitHub tells its number.
    if (!pullRequest.number) return { kind: "pull-request", label: "View pull request" };
    if (local && (local.edits || local.unpushed))
      return { kind: "pull-request", label: "Push the update" };
    return { kind: "pull-request", label: `Merge PR into ${pullRequest.base || target}` };
  }
  if (readiness.ready)
    return {
      kind: "pull-request",
      label: quickChanges
        ? `Ship ${counted(readiness.ready, "quick change")}`
        : "Create pull request",
    };
  return { kind: "none" };
}

export function goalLocation(input: GoalLocationInput): GoalLocation {
  const update = needsUpdate(input);
  return {
    computer: computerLines(input),
    github: githubLine(input),
    next: nextStep(input, update),
    ...(update ? { needsUpdate: update } : {}),
  };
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
