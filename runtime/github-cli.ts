import type {
  MergeMethod,
  PullRequestStatus,
} from "../src/pull-request";
import { childEnv, type Command } from "./commands";
import { exec } from "./local";
import { withTemporaryFile } from "./temporary-file";

const networkTimeoutMs = 120_000;
const statusFields =
  "number,url,state,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup,headRefOid,mergeCommit";
const commitSha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const failedConclusions = [
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
];
const failedStates = ["FAILURE", "ERROR"];
const pendingStates = ["PENDING", "EXPECTED"];

export interface NewPullRequest {
  base: string;
  head: string;
  title: string;
  body: string;
  /** Opened before the goal is accepted: marked ready when it is. */
  draft?: boolean;
}

interface CheckRollupItem {
  status?: string;
  conclusion?: string | null;
  state?: string;
}
interface RawPullRequest {
  number: number;
  url: string;
  state: string;
  isDraft?: boolean;
  reviewDecision?: string;
  mergeStateStatus?: string;
  statusCheckRollup?: CheckRollupItem[];
  headRefOid?: string;
  mergeCommit?: { oid?: string } | null;
}

/** The pull-request operations MemCode performs through the person's own `gh`. */
export class GitHubCli {
  constructor(private cli: Command) {}

  /** The branch's open pull request. One that merged or was closed is not reused. */
  async existingUrl(cwd: string, branch: string): Promise<string | undefined> {
    const view = await this.run(cwd, [
      "pr",
      "view",
      branch,
      "--json",
      "url,state",
    ]).catch(() => "");
    if (!view) return undefined;
    const found = JSON.parse(view) as Pick<RawPullRequest, "url" | "state">;
    return found.state === "OPEN" ? found.url : undefined;
  }

  async create(cwd: string, pull: NewPullRequest): Promise<string | undefined> {
    const output = await withTemporaryFile(pull.body, (file) =>
      this.run(cwd, [
        "pr",
        "create",
        "--base",
        pull.base,
        "--head",
        pull.head,
        "--title",
        pull.title,
        "--body-file",
        file,
        ...(pull.draft ? ["--draft"] : []),
      ]),
    );
    const url = output.split("\n").pop();
    return url?.startsWith("https://") ? url : undefined;
  }

  /** Takes a draft out of draft, so it can merge. */
  async ready(cwd: string, number: number) {
    await this.run(cwd, ["pr", "ready", String(number)]);
  }

  /**
   * By its number when known: a branch can have had several pull requests. With
   * `acceptsDraft`, being a draft is not a reason it can't merge: it is the goal's own
   * draft, marked ready when the goal is accepted.
   */
  async status(
    cwd: string,
    pull: { branch: string; number?: number },
    base: string,
    acceptsDraft = false,
  ): Promise<PullRequestStatus | undefined> {
    const view = await this.run(cwd, [
      "pr",
      "view",
      pull.number ? String(pull.number) : pull.branch,
      "--json",
      statusFields,
    ]).catch(() => "");
    if (!view) return undefined;
    return readPullRequestStatus(
      JSON.parse(view) as RawPullRequest,
      await this.defaultMergeMethod(cwd),
      base,
      acceptsDraft,
    );
  }

  async merge(cwd: string, number: number, method: MergeMethod) {
    await this.run(cwd, ["pr", "merge", String(number), `--${method}`]);
  }

  private async defaultMergeMethod(
    cwd: string,
  ): Promise<MergeMethod | undefined> {
    const repository = await this.run(cwd, [
      "repo",
      "view",
      "--json",
      "viewerDefaultMergeMethod",
    ]).catch(() => "");
    const method = repository
      ? (JSON.parse(repository).viewerDefaultMergeMethod as string | undefined)
      : undefined;
    return method ? (method.toLowerCase() as MergeMethod) : undefined;
  }

  private async run(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await exec(this.cli.command, [...this.cli.prefix, ...args], {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: networkTimeoutMs,
      env: { ...childEnv(), ...this.cli.env, GH_PROMPT_DISABLED: "1" },
    });
    return stdout.trim();
  }
}

export function pullRequestNumber(url: string): number | undefined {
  const match = /\/pull\/(\d+)/.exec(url);
  return match ? Number(match[1]) : undefined;
}

export function readPullRequestStatus(
  raw: RawPullRequest,
  mergeMethod: MergeMethod | undefined,
  base: string,
  acceptsDraft = false,
): PullRequestStatus {
  const status: PullRequestStatus = {
    number: raw.number,
    url: raw.url,
    state:
      raw.state === "MERGED"
        ? "merged"
        : raw.state === "CLOSED"
          ? "closed"
          : "open",
    draft: !!raw.isDraft,
    review: reviewOf(raw.reviewDecision),
    checks: checksOf(raw.statusCheckRollup ?? []),
    ...(mergeMethod ? { mergeMethod } : {}),
    ...(commitSha.test(raw.headRefOid ?? "") ? { headSha: raw.headRefOid } : {}),
    ...(commitSha.test(raw.mergeCommit?.oid ?? "")
      ? { mergeCommit: raw.mergeCommit!.oid }
      : {}),
  };
  const blocker = mergeBlocker(status, raw.mergeStateStatus, base, acceptsDraft);
  return {
    ...status,
    ...(blocker ? { mergeBlocker: blocker } : {}),
    ...(status.state === "open" &&
    ["DIRTY", "BEHIND"].includes(raw.mergeStateStatus ?? "")
      ? { needsBase: true }
      : {}),
  };
}

function reviewOf(decision?: string): PullRequestStatus["review"] {
  if (decision === "APPROVED") return "approved";
  if (decision === "CHANGES_REQUESTED") return "changes-requested";
  if (decision === "REVIEW_REQUIRED") return "review-required";
  return "not-required";
}

function checksOf(rollup: CheckRollupItem[]): PullRequestStatus["checks"] {
  if (!rollup.length) return "none";
  const failed = rollup.some(
    (item) =>
      failedConclusions.includes(item.conclusion ?? "") ||
      failedStates.includes(item.state ?? ""),
  );
  if (failed) return "failing";
  const pending = rollup.some(
    (item) =>
      (item.status !== undefined && item.status !== "COMPLETED") ||
      pendingStates.includes(item.state ?? ""),
  );
  return pending ? "pending" : "passing";
}

/**
 * GitHub's own view of mergeability, phrased as the next thing to do. UNSTABLE is
 * GitHub saying the checks that fail or still run are not required, so they don't block.
 */
function mergeBlocker(
  status: PullRequestStatus,
  mergeState: string | undefined,
  base: string,
  acceptsDraft: boolean,
): string | undefined {
  if (status.state === "merged") return "Already merged.";
  if (status.state === "closed") return "The pull request is closed.";
  if (status.draft && !acceptsDraft) return "The pull request is still a draft.";
  if (status.review === "changes-requested")
    return "A reviewer requested changes.";
  if (status.review === "review-required")
    return "Waiting for an approving review.";
  const required = mergeState !== "UNSTABLE";
  if (required && status.checks === "failing")
    return "Checks are failing on GitHub.";
  if (required && status.checks === "pending")
    return "Checks are still running.";
  if (mergeState === "DIRTY")
    return `The branch has merge conflicts with ${base}.`;
  if (mergeState === "BEHIND")
    return `The branch is behind ${base}.`;
  if (mergeState === "BLOCKED")
    return "GitHub's branch rules are blocking the merge.";
  if (mergeState === "UNKNOWN")
    return "GitHub is still checking whether it can merge.";
  return undefined;
}
