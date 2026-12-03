import { z } from "zod";
import type { AppState, Epic, Project } from "../src/shared";
import type { EpicPullRequest } from "../src/pull-request";
import {
  checkFor,
  mergeCommitUrl,
  type GoalLocalFacts,
  type PullRequestCheck,
} from "../src/goal-standing";
import { isOnBranch } from "../src/goal-work";
import { fetchBranch, primaryRemote, refExists } from "./branch-strategy";
import { childEnv, findCommand, type Command } from "./commands";
import { exec, git, now } from "./local";
import type { CheckoutOutcome } from "./shipped-goal";

/**
 * Where each goal's code is, for the Roadmap: Git on this computer, read when the
 * Roadmap asks (briefly cached), and GitHub through the person's own `gh`, asked only
 * for pull requests due a look and kept in the project's state. A merged pull request's
 * merge commit is asked once.
 */

type Register = (
  method: string,
  schema: z.ZodType,
  handler: (input: any) => unknown,
) => void;

/** `gh pr view --json number,url,state,mergeStateStatus,mergeCommit`. */
export interface RawPullRequestView {
  number: number;
  url: string;
  state: string;
  mergeStateStatus?: string;
  mergeCommit?: { oid?: string } | null;
}

export interface GoalStandingDependencies {
  state: () => AppState;
  changed: () => Promise<void>;
  findGitHubCli?: () => Promise<Command | null>;
  /** Asks GitHub about one pull request; tests answer for it. */
  viewPullRequest?: (
    cli: Command,
    cwd: string,
    ref: string,
  ) => Promise<RawPullRequestView | undefined>;
  /** Records merges GitHub has and MemCode doesn't yet (the pull request service's). */
  noticeMerges?: (projectId: string) => Promise<void>;
  /** Opens a github.com page in the person's browser. */
  openWebPage?: (url: string) => Promise<void>;
  /** Tidies up a shipped branch's folder again. */
  retryCleanup?: (epicId: string) => Promise<CheckoutOutcome>;
}

/** Git on this computer is read again after this long, or when asked. */
const LOCAL_FRESH_MS = 10_000;
/** An open pull request is asked about again after this long, or when asked. */
const GITHUB_FRESH_MS = 5 * 60_000;
const GITHUB_TIMEOUT_MS = 60_000;

export function registerGoalStandings(register: Register, service: GoalStandings) {
  const projectId = z.string().min(1).max(200);
  const epicId = z.string().min(1).max(200);
  register(
    "epic:standings",
    z.object({ projectId, refresh: z.boolean().optional() }).strict(),
    (input) => service.local(input.projectId, input.refresh),
  );
  register(
    "epic:check-pull-requests",
    z.object({ projectId, force: z.boolean().optional() }).strict(),
    (input) => service.checkGitHub(input.projectId, input.force),
  );
  register(
    "epic:open-merge-commit",
    z.object({ epicId, number: z.number().int().positive() }).strict(),
    (input) => service.openMergeCommit(input.epicId, input.number),
  );
  register("epic:retry-cleanup", z.object({ epicId }).strict(), (input) =>
    service.retryCleanup(input.epicId),
  );
}

export class GoalStandings {
  private localCache = new Map<string, { at: number; facts: GoalLocalFacts }>();
  private checking = new Map<string, Promise<{ checked: number; unavailable?: string }>>();
  private fetchedAt = new Map<string, number>();
  private retrying = new Set<string>();

  constructor(private deps: GoalStandingDependencies) {}

  /** What Git says about each open goal of the project that has worked here. */
  async local(projectId: string, refresh = false): Promise<GoalLocalFacts[]> {
    const state = this.deps.state();
    const project = localProject(state, projectId);
    if (!project) return [];
    const goals = state.epics.filter(
      (goal) => goal.projectId === projectId && !goal.closedAt && goal.branch,
    );
    const read = await Promise.all(
      goals.map(async (goal) => {
        const checkout = checkoutOf(state, goal);
        if (!checkout) return undefined;
        const cached = this.localCache.get(goal.id);
        if (
          !refresh &&
          cached &&
          cached.facts.branch === goal.branch &&
          Date.now() - cached.at < LOCAL_FRESH_MS
        )
          return cached.facts;
        const facts = await readLocalFacts(checkout, goal, targetOf(state, project, goal)).catch(
          () => undefined,
        );
        if (facts) this.localCache.set(goal.id, { at: Date.now(), facts });
        return facts;
      }),
    );
    const facts = read.filter((item): item is GoalLocalFacts => !!item);
    // Another goal's merge flagged it, and its branch has that code now: no update is due.
    let cleared = false;
    for (const item of facts) {
      const goal = goals.find((candidate) => candidate.id === item.epicId);
      if (goal?.updateNeeded && !goal.resolving && item.targetAhead === 0) {
        delete goal.updateNeeded;
        cleared = true;
      }
    }
    if (cleared) await this.deps.changed();
    return facts;
  }

  /**
   * Asks GitHub about the project's pull requests that are due a look: open ones not
   * checked lately, merged ones whose merge commit isn't known. `force` asks about all.
   */
  checkGitHub(
    projectId: string,
    force = false,
  ): Promise<{ checked: number; unavailable?: string }> {
    const running = this.checking.get(projectId);
    if (running) return running;
    const check = this.lookOnGitHub(projectId, force).finally(() =>
      this.checking.delete(projectId),
    );
    this.checking.set(projectId, check);
    return check;
  }

  private async lookOnGitHub(
    projectId: string,
    force: boolean,
  ): Promise<{ checked: number; unavailable?: string }> {
    const state = this.deps.state();
    const project = localProject(state, projectId);
    if (!project?.path) return { checked: 0 };
    await this.fetchTargets(state, project, force);
    const goals = new Set(
      state.epics.filter((goal) => goal.projectId === projectId).map((goal) => goal.id),
    );
    const due = dueForCheck(
      (state.pullRequests ?? []).filter((record) => goals.has(record.epicId)),
      state.pullRequestChecks,
      Date.now(),
      force,
    );
    if (!due.length) return { checked: 0 };
    const cli = await (this.deps.findGitHubCli ?? (() => findCommand("gh")))().catch(() => null);
    if (!cli)
      return {
        checked: 0,
        unavailable: "Install the GitHub CLI (gh) and sign in to check pull requests from here.",
      };
    const view = this.deps.viewPullRequest ?? viewPullRequest;
    let checked = 0;
    let mergedOnGitHub = false;
    for (const record of due) {
      const raw = await view(cli, project.path, String(record.number ?? record.branch)).catch(
        () => undefined,
      );
      if (!raw) continue;
      const fresh = readCheck(raw, record, now());
      // A branch can have had several pull requests: one by its branch must be this one.
      if (record.number && fresh.number !== record.number) continue;
      state.pullRequestChecks = [
        ...(state.pullRequestChecks ?? []).filter(
          (item) =>
            // A deleted goal's checks go with it.
            state.epics.some((goal) => goal.id === item.epicId) &&
            !(
              item.epicId === fresh.epicId &&
              item.branch === fresh.branch &&
              item.number === fresh.number
            ),
        ),
        fresh,
      ];
      if (fresh.state === "merged" && record.state !== "merged") mergedOnGitHub = true;
      checked++;
    }
    if (checked) await this.deps.changed();
    if (mergedOnGitHub) await this.deps.noticeMerges?.(projectId).catch(() => undefined);
    return { checked };
  }

  /** Brings each open goal's target up to date from the remote, at most every few minutes. */
  private async fetchTargets(state: AppState, project: Project, force: boolean) {
    const last = this.fetchedAt.get(project.id) ?? 0;
    if (!force && Date.now() - last < GITHUB_FRESH_MS) return;
    this.fetchedAt.set(project.id, Date.now());
    const remote = await primaryRemote(project.path!).catch(() => undefined);
    if (!remote) return;
    const targets = new Set(
      state.epics
        .filter((goal) => goal.projectId === project.id && !goal.closedAt && goal.branch)
        .map((goal) => targetOf(state, project, goal))
        .filter((target): target is string => !!target),
    );
    for (const target of targets) await fetchBranch(project.path!, remote, target);
    for (const goal of state.epics) this.localCache.delete(goal.id);
  }

  async openMergeCommit(epicId: string, number: number): Promise<void> {
    const state = this.deps.state();
    const record = (state.pullRequests ?? []).find(
      (item) => item.epicId === epicId && item.number === number,
    );
    const url = mergeCommitUrl(
      record?.url,
      checkFor(state.pullRequestChecks, record)?.mergeCommit ?? record?.mergeCommit,
    );
    if (!url || !this.deps.openWebPage)
      throw Error("MemCode hasn't checked this pull request's merge commit yet. Refresh, then try again.");
    await this.deps.openWebPage(url);
  }

  async retryCleanup(epicId: string): Promise<{ done: boolean; reason?: string }> {
    const retry = this.deps.retryCleanup;
    if (!retry) throw Error("Tidying up isn't available here.");
    if (this.retrying.has(epicId)) return { done: false, reason: "Already tidying up." };
    this.retrying.add(epicId);
    try {
      const outcome = await retry(epicId);
      await this.deps.changed();
      return outcome.kind === "removed" ? { done: true } : { done: false, reason: outcome.reason };
    } finally {
      this.retrying.delete(epicId);
    }
  }
}

/** Open pull requests not checked lately, and merged ones whose merge commit isn't known. */
export function dueForCheck(
  records: readonly EpicPullRequest[],
  checks: readonly PullRequestCheck[] | undefined,
  at: number,
  force = false,
): EpicPullRequest[] {
  return records.filter((record) => {
    if (record.state === "closed") return false;
    // Never pushed anywhere GitHub knows. One opened in the browser is found by its branch.
    if (!record.number && !record.url) return false;
    const check = checkFor(checks, record);
    if (record.state === "merged")
      return !(check?.mergeCommit ?? record.mergeCommit) && (force || !check);
    return force || !check || at - Date.parse(check.checkedAt) >= GITHUB_FRESH_MS;
  });
}

export function readCheck(
  raw: RawPullRequestView,
  record: Pick<EpicPullRequest, "epicId" | "branch">,
  at: string,
): PullRequestCheck {
  const state =
    raw.state === "MERGED" ? "merged" : raw.state === "CLOSED" ? "closed" : "open";
  const commit = raw.mergeCommit?.oid;
  return {
    epicId: record.epicId,
    branch: record.branch,
    number: raw.number,
    url: raw.url,
    state,
    conflicts: state === "open" && raw.mergeStateStatus === "DIRTY",
    ...(state === "merged" && commit && /^[0-9a-f]{40}$/.test(commit)
      ? { mergeCommit: commit }
      : {}),
    checkedAt: at,
  };
}

/** What Git says about a goal's branch here. Reads only; fetching is the caller's. */
export async function readLocalFacts(
  checkout: string,
  goal: Pick<Epic, "id" | "branch">,
  target: string | undefined,
): Promise<GoalLocalFacts | undefined> {
  const branch = goal.branch;
  if (!branch || !(await refExists(checkout, `refs/heads/${branch}`))) return undefined;
  const head = `refs/heads/${branch}`;
  const current = (await git(checkout, ["branch", "--show-current"])) === branch;
  const edits = current
    ? (await git(checkout, ["status", "--porcelain=v1", "--untracked-files=all"]))
        .split("\n")
        .filter((line) => line.trim()).length
    : 0;
  const remote = await primaryRemote(checkout);
  const pushed =
    remote && (await refExists(checkout, `refs/remotes/${remote}/${branch}`))
      ? `refs/remotes/${remote}/${branch}`
      : undefined;
  const targetRef = target ? await firstRef(checkout, remote, target) : undefined;
  const ahead = (from: string, to: string) =>
    git(checkout, ["rev-list", "--count", `${from}..${to}`]).then((count) => Number(count) || 0);
  return {
    epicId: goal.id,
    branch,
    target: target ?? "",
    edits,
    unpushed: pushed ? await ahead(pushed, head) : targetRef ? await ahead(targetRef, head) : 0,
    neverPushed: !pushed,
    ...(remote ? {} : { noRemote: true }),
    ...(targetRef ? { targetAhead: await ahead(head, targetRef) } : {}),
    checkedAt: now(),
  };
}

/** The target as last fetched from the remote, else the local branch of that name. */
async function firstRef(
  cwd: string,
  remote: string | undefined,
  target: string,
): Promise<string | undefined> {
  for (const ref of [...(remote ? [`refs/remotes/${remote}/${target}`] : []), `refs/heads/${target}`])
    if (await refExists(cwd, ref)) return ref;
  return undefined;
}

async function viewPullRequest(
  cli: Command,
  cwd: string,
  ref: string,
): Promise<RawPullRequestView | undefined> {
  const { stdout } = await exec(
    cli.command,
    [...cli.prefix, "pr", "view", ref, "--json", "number,url,state,mergeStateStatus,mergeCommit"],
    {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: GITHUB_TIMEOUT_MS,
      env: { ...childEnv(), ...cli.env, GH_PROMPT_DISABLED: "1" },
    },
  );
  const view = JSON.parse(stdout) as RawPullRequestView;
  return typeof view?.number === "number" && typeof view.url === "string" ? view : undefined;
}

function localProject(state: AppState, projectId: string): Project | undefined {
  const project = state.projects.find((item) => item.id === projectId);
  return project?.path && !project.example ? project : undefined;
}

/** Where the goal's workers edit its branch. */
function checkoutOf(state: AppState, goal: Epic): string | undefined {
  return state.tasks.find((task) => isOnBranch(task, goal) && task.run.workspace)?.run
    .workspace;
}

function targetOf(state: AppState, project: Project, goal: Epic): string | undefined {
  const pullRequest = (state.pullRequests ?? [])
    .filter((item) => item.epicId === goal.id && item.branch === goal.branch)
    .at(-1);
  return goal.baseBranch ?? pullRequest?.base ?? project.baseBranch;
}
