import { isActive } from "./domain";
import { isUnfinished, openTasks, shipsWith } from "./goal-work";
import type { HandoffAttribution } from "./handoff";
import type { Epic, WorkItem } from "./shared";

/** A goal's branch is one pull request, with every task that was worked on there. */
export interface EpicReadiness {
  /** The tasks on the branch. */
  total: number;
  ready: number;
  active: number;
  /** The goal's other tasks that are still to do. They hold nothing up. */
  waiting: number;
  /** Tasks on the branch whose worker stopped before it was done. */
  unfinished: number;
  isReady: boolean;
}

export interface EpicPullRequest {
  epicId: string;
  branch: string;
  base: string;
  /** The PR itself, or GitHub's prefilled compare page when no CLI created it. */
  url?: string;
  number?: number;
  state?: "open" | "merged" | "closed";
  mergedAt?: string;
  /** When MemCode last pushed the branch for it. Work finished later is not in it. */
  pushedAt?: string;
  /** The commit it pushed. */
  revision?: string;
  /** How many tasks it finished when it merged. */
  tasks?: number;
  /** The commit GitHub made on the base when it merged. */
  mergeCommit?: string;
  /** Memtrace's review of the whole pull request, at its latest head MemCode saw. */
  review?: PrReviewResult;
  /** The pull request merged into the base's tip on this computer, then built. */
  proposedMerge?: ProposedMergeResult;
  createdAt: string;
  updatedAt: string;
}

export type MergeMethod = "merge" | "squash" | "rebase";

/** GitHub's current view of the pull request, read through the person's `gh`. */
export interface PullRequestStatus {
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  review: "approved" | "changes-requested" | "review-required" | "not-required";
  checks: "passing" | "failing" | "pending" | "none";
  mergeMethod?: MergeMethod;
  /** Why Merge is unavailable; absent when GitHub would merge it now. */
  mergeBlocker?: string;
  /** The base moved: bringing it in is what makes it mergeable. */
  needsBase?: boolean;
  /** The commit the pull request's branch is at on GitHub. */
  headSha?: string;
  /** Once merged: the commit GitHub made on the base. */
  mergeCommit?: string;
}

export interface MergeResult {
  pullRequest: EpicPullRequest;
  completedStories: number;
}

export interface GitHubRepository {
  owner: string;
  repo: string;
}

export interface UnfinishedTask {
  identifier: string;
  title: string;
  state: "failed" | "stopped" | "waiting";
}

export interface PullRequestPlan {
  epicId: string;
  branch: string;
  base: string;
  current: boolean;
  uncommitted: string[];
  /** Commits the remote doesn't have yet. */
  ahead: number;
  /**
   * Nothing of the goal was worked on here: teammates opened its pull request, and its
   * title and description are theirs to write.
   */
  writtenElsewhere?: boolean;
  remote?: string;
  github?: GitHubRepository;
  readiness: EpicReadiness;
  /** Tasks whose worker stopped before it was done. Shipping them takes a yes. */
  unfinished: UnfinishedTask[];
  openConflicts: number;
  existing?: EpicPullRequest;
  status?: PullRequestStatus;
  blocker?: string;
  notice?: string;
  steps: string[];
  title: string;
  description: string;
  commitMessage: string;
  attribution: HandoffAttribution;
}

export interface CreatePullRequest {
  epicId: string;
  title: string;
  description: string;
  commitMessage: string;
  /** The person said yes to shipping what unfinished tasks left behind. */
  shipUnfinished?: boolean;
}

export interface PullRequestResult {
  pullRequest: EpicPullRequest;
  committed: boolean;
  pushed: boolean;
  opened: "created" | "existing" | "browser" | "none";
  descriptionOmitted?: boolean;
}

export function epicReadiness(
  tasks: WorkItem[],
  goal: Pick<Epic, "id" | "branch">,
  /** The project pushes each goal's work when a task finishes, so teammates' is on the branch. */
  publishes = false,
): EpicReadiness {
  const stories = tasks.filter((task) => shipsWith(task, goal, publishes));
  const ready = stories.filter(
    (task) =>
      (task.stage === "review" || task.stage === "done") && !isUnfinished(task),
  ).length;
  const active = stories.filter(isActive).length;
  return {
    total: stories.length,
    ready,
    active,
    waiting: openTasks(tasks, goal).filter((task) => !shipsWith(task, goal, publishes))
      .length,
    unfinished: stories.filter(isUnfinished).length,
    isReady: stories.length > 0 && ready === stories.length && active === 0,
  };
}

export type DescriptionPart =
  | { kind: "markdown"; text: string }
  | { kind: "details"; summary: string; text: string };

const foldedSection =
  /<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g;

/** Splits out GitHub's collapsible sections so the preview can fold them too. */
export function descriptionParts(text: string): DescriptionPart[] {
  const parts: DescriptionPart[] = [];
  let consumed = 0;
  for (const match of text.matchAll(foldedSection)) {
    if (match.index > consumed)
      parts.push({ kind: "markdown", text: text.slice(consumed, match.index) });
    parts.push({
      kind: "details",
      summary: match[1].trim(),
      text: match[2].trim(),
    });
    consumed = match.index + match[0].length;
  }
  if (consumed < text.length)
    parts.push({ kind: "markdown", text: text.slice(consumed) });
  return parts.filter((part) => part.kind === "details" || part.text.trim());
}

/*
 * Before Merge, the sheet runs three checks of its own: Memtrace's review of the whole
 * pull request, a build of the proposed merge, and GitHub's merge status.
 */

/** How one check stands. "unavailable" means it could not run, and says why. */
export type PrCheckState =
  | "running"
  | "passed"
  | "found"
  | "failed"
  | "unavailable";

/** The checks a person can run again from the sheet. */
export type PrCheckKind = "review" | "merge";

export interface PrFinding {
  id: string;
  title: string;
  explanation: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  path?: string;
  line?: number;
  ruleId?: string;
  /** The detector family that found it, as the engine reports it. */
  source?: string;
  recommendation?: string;
  /**
   * The goal's tasks that own its file. One: the finding goes to it. None or
   * several: the person picks.
   */
  owners?: string[];
}

export interface PrReviewResult {
  state: Exclude<PrCheckState, "failed">;
  /** Memtrace's PR reviewer, or MemCode's own review of the PR diff standing in for it. */
  reviewer?: "memtrace" | "local";
  /** Why Memtrace's PR reviewer did not run, when MemCode's own review stood in. */
  fallbackReason?: string;
  /** Why no review could run. */
  reason?: string;
  /** The commit reviewed: a clean checkout of the pull request's head. */
  headSha?: string;
  /** The base's commit it was compared with. */
  baseSha?: string;
  findings: PrFinding[];
  notes?: string[];
  /** Findings sent to a task's worker, by finding. */
  fixes?: Record<string, { taskId: string; at: string }>;
  startedAt: string;
  finishedAt?: string;
}

export interface ProposedMergeResult {
  state: Exclude<PrCheckState, "found">;
  /** The pull request's head that was merged. */
  headSha?: string;
  /** The base's tip it was merged into. */
  targetSha?: string;
  /** Files Git could not merge. Empty once it merged cleanly. */
  conflicts?: string[];
  /** The build and test command, as its program and arguments. */
  command?: string[];
  exitCode?: number | null;
  timedOut?: boolean;
  /** The last part of the command's output. */
  output?: string;
  durationMs?: number;
  /** Why the build did not run, or the check could not. */
  reason?: string;
  /** The project has no build and test command yet. */
  needsCommand?: boolean;
  notes?: string[];
  startedAt: string;
  finishedAt?: string;
}

export interface PrTaskOption {
  id: string;
  identifier: string;
  title: string;
}

/** What the sheet shows of the checks, read when it opens and after each push. */
export interface PrChecksView {
  /** The pull request's head and the base's tip, as just read. */
  headSha?: string;
  targetSha?: string;
  /** Why they could not be read, so nothing new could run. */
  error?: string;
  review?: PrReviewResult;
  proposedMerge?: ProposedMergeResult;
  /** The project's build and test command. */
  command?: string[];
  /** The goal's tasks a finding can be sent to. */
  tasks: FixCandidate[];
  /** A new task on this computer can fix a finding: the goal's code is published. */
  canFixHere?: boolean;
}

/** What the Code review step knows of a goal's task when a finding is to be fixed. */
export interface FixCandidate extends PrTaskOption {
  /** When its worker last finished. */
  finishedAt?: string;
  /** Its worker is running now. */
  active?: boolean;
  /** A worker on this computer worked on it: there is one here to send a finding to. */
  ranHere?: boolean;
  /** Its worker is someone else's: who to ask. */
  elsewhere?: string;
}

/** A goal's task, as a finding can be sent to it. */
export function fixCandidate(task: WorkItem): FixCandidate {
  return {
    id: task.id,
    identifier: task.identifier,
    title: task.title,
    ...(task.run.finishedAt ? { finishedAt: task.run.finishedAt } : {}),
    ...(isActive(task) ? { active: true } : {}),
    ...(task.run.state !== "idle" ? { ranHere: true } : {}),
    ...(task.sharedSession && !task.sharedRunIsYours
      ? { elsewhere: task.sharedSession.owner.name || "a teammate" }
      : {}),
  };
}

const lastToFinish = (tasks: FixCandidate[]): FixCandidate | undefined =>
  tasks
    .filter((task) => task.finishedAt)
    .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""))[0];

/**
 * The task whose worker fixes a finding. The one that changed its file; with several, the
 * one that finished last; with none, the task that worked last on this computer. A worker
 * here is preferred to someone else's, which can only be asked.
 */
export function fixTarget(
  finding: Pick<PrFinding, "owners">,
  tasks: FixCandidate[],
): FixCandidate | undefined {
  const owners = tasks.filter((task) => finding.owners?.includes(task.id));
  if (owners.length === 1) return owners[0];
  const pool = owners.length ? owners : tasks;
  const here = pool.filter((task) => !task.elsewhere);
  return lastToFinish(here) ?? (owners.length ? lastToFinish(pool) ?? owners[0] : undefined);
}

/**
 * How a finding gets fixed when the person says so: by its task's worker on this
 * computer, by a new task here when the code is a teammate's and is published, or by
 * asking the teammate's worker when the code isn't here. Nothing when nobody can.
 */
export function fixWay(
  target: FixCandidate | undefined,
  canFixHere: boolean,
): "worker" | "new-task" | "ask" | undefined {
  if (target?.ranHere && !target.elsewhere) return "worker";
  if (canFixHere) return "new-task";
  return target?.elsewhere ? "ask" : undefined;
}

/** How a finding sent to a worker stands: its worker is on it, has finished since, or hasn't started. */
export function fixStanding(
  fix: { taskId: string; at: string },
  task: FixCandidate | undefined,
): "fixing" | "fixed" | "sent" {
  if (task?.active) return "fixing";
  return task?.finishedAt && task.finishedAt > fix.at ? "fixed" : "sent";
}

export interface PrFix {
  findingId: string;
  /** The task whose worker fixes it. Without one, a new task on this computer does. */
  taskId?: string;
}

export interface PrFixesResult {
  sent: {
    taskId: string;
    identifier: string;
    findings: number;
    /** A new task was made for them, and why its worker didn't start. */
    notStarted?: string;
  }[];
}

/** How long the build and test command may run on the proposed merge. */
export const buildTimeoutMinutes = 20;

export function shortSha(sha?: string): string {
  return sha ? sha.slice(0, 7) : "";
}

/**
 * Which checks start now. A new head starts both; a base that moved only offers a
 * new proposed merge (the sheet asks first). One that MemCode closed on starts again.
 */
export function checksToStart(input: {
  headSha?: string;
  review?: Pick<PrReviewResult, "state" | "headSha">;
  proposedMerge?: Pick<ProposedMergeResult, "state" | "headSha">;
  /** The head each running check is working on. */
  running: Partial<Record<PrCheckKind, string>>;
  rerun?: PrCheckKind;
}): Record<PrCheckKind, boolean> {
  const due = (
    kind: PrCheckKind,
    result?: { state: PrCheckState; headSha?: string },
  ) => {
    if (!input.headSha) return false;
    if (input.rerun === kind) return true;
    const running = input.running[kind];
    if (running !== undefined) return running !== input.headSha;
    if (!result || result.headSha !== input.headSha) return true;
    return result.state === "running";
  };
  return {
    review: due("review", input.review),
    merge: due("merge", input.proposedMerge),
  };
}

export interface MergeGate {
  allowed: boolean;
  reason?: string;
  /** The proposed merge is out of date: checking it again is the way on. */
  recheck?: boolean;
}

/**
 * Whether "Merge PR into <base>" is available. GitHub's rules come first (required
 * checks, reviews, conflicts), then the proposed merge MemCode built, which must be
 * of today's head and base. Review findings inform; they don't block.
 */
export function mergeGate(input: {
  base: string;
  status?: PullRequestStatus;
  headSha?: string;
  targetSha?: string;
  review?: Pick<PrReviewResult, "state">;
  proposedMerge?: ProposedMergeResult;
}): MergeGate {
  const { base, status, proposedMerge: built } = input;
  if (!status)
    return blocked(
      "Install the GitHub CLI (gh) and sign in to merge from MemCode.",
    );
  if (status.mergeBlocker) return blocked(status.mergeBlocker);
  if (built?.state === "running")
    return blocked(`Wait for the proposed merge into ${base} to finish.`);
  if (built && built.state !== "unavailable") {
    if (input.headSha && built.headSha && built.headSha !== input.headSha)
      return {
        allowed: false,
        reason: "The pull request changed since its proposed merge was checked.",
        recheck: true,
      };
    if (input.targetSha && built.targetSha && built.targetSha !== input.targetSha)
      return {
        allowed: false,
        reason: `${base} moved since the proposed merge was checked.`,
        recheck: true,
      };
    if (built.state === "failed")
      return blocked(
        built.conflicts?.length
          ? `It conflicts with ${base} in ${plural(built.conflicts.length, "file")}.`
          : built.timedOut
            ? `The build of the proposed merge didn't finish in ${buildTimeoutMinutes} minutes.`
            : "The build of the proposed merge failed.",
      );
  }
  if (input.review?.state === "running")
    return blocked("Wait for the Memtrace PR review to finish.");
  return { allowed: true };
}

function blocked(reason: string): MergeGate {
  return { allowed: false, reason };
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The files a task owns: the ones it declared in its scope and the ones it edited. */
export interface TaskFiles {
  taskId: string;
  scope: string[];
  edited: string[];
}

/**
 * The task a finding on this file goes to. The one task that edited it wins; otherwise
 * a single task that declared it. None, or several, and the person picks.
 */
export function routeFinding(
  path: string | undefined,
  tasks: TaskFiles[],
): { taskId: string } | { choose: "none" | "several"; candidates: string[] } {
  const file = path ? normalizedPath(path) : "";
  if (!file) return { choose: "none", candidates: [] };
  const editors = tasks.filter((task) =>
    task.edited.some((edited) => normalizedPath(edited) === file),
  );
  if (editors.length === 1) return { taskId: editors[0].taskId };
  const declared = tasks.filter((task) =>
    task.scope.some((entry) => scopeCovers(entry, file)),
  );
  const candidates = [
    ...new Set([...editors, ...declared].map((task) => task.taskId)),
  ];
  if (candidates.length === 1) return { taskId: candidates[0] };
  return { choose: candidates.length ? "several" : "none", candidates };
}

function normalizedPath(path: string): string {
  return path.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** A scope entry is a file, or a folder that holds it. */
function scopeCovers(entry: string, file: string): boolean {
  const scope = normalizedPath(entry);
  return !!scope && (scope === file || file.startsWith(scope + "/"));
}

const shellOperators = new Set(["&&", "||", "|", ";", "&", ">", ">>", "<", "2>", "2>&1"]);

/**
 * Splits a typed command into its program and arguments, with quotes the way a shell
 * reads them. MemCode runs it without a shell, so `&&` and pipes are refused.
 */
export function parseCommandLine(
  text: string,
): { argv: string[]; error?: undefined } | { argv?: undefined; error: string } {
  const argv: string[] = [];
  let current = "",
    quote: '"' | "'" | undefined,
    started = false,
    quoted = false;
  const finish = () => {
    if (!started) return;
    if (!quoted && shellOperators.has(current)) throw current;
    argv.push(current);
    current = "";
    started = quoted = false;
  };
  try {
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (quote) {
        if (char === quote) quote = undefined;
        else if (
          quote === '"' &&
          char === "\\" &&
          (text[index + 1] === '"' || text[index + 1] === "\\")
        )
          current += text[++index];
        else current += char;
      } else if (char === '"' || char === "'") {
        quote = char;
        started = quoted = true;
      } else if (/\s/.test(char)) finish();
      else {
        current += char;
        started = true;
      }
    }
    if (quote) return { error: "A quote isn't closed." };
    finish();
  } catch (operator) {
    return {
      error: `MemCode runs one command without a shell, so ${operator} doesn't work. Put the steps in a script, such as npm run verify.`,
    };
  }
  if (argv.length > 64 || argv.some((part) => part.length > 2000))
    return { error: "That command is too long." };
  return { argv };
}

/** The command as a person would type it again. */
export function formatCommand(argv: readonly string[]): string {
  return argv
    .map((part) => {
      if (part && !/[\s"']/.test(part)) return part;
      let quoted = "";
      for (let index = 0; index < part.length; index++) {
        const char = part[index];
        const next = part[index + 1];
        quoted +=
          char === '"'
            ? '\\"'
            : char === "\\" && (next === undefined || next === '"' || next === "\\")
              ? "\\\\"
              : char;
      }
      return `"${quoted}"`;
    })
    .join(" ");
}

/** One line per check: its state, a short label and what is worth knowing. */
export interface PrCheckRow {
  state: PrCheckState;
  label: string;
  detail?: string;
}

export function reviewRow(
  review: PrReviewResult | undefined,
  error?: string,
): PrCheckRow {
  if (!review)
    return error
      ? { state: "unavailable", label: "Couldn't run", detail: error }
      : { state: "running", label: "Starting…" };
  if (review.state === "running") return { state: "running", label: "Reviewing…" };
  if (review.state === "unavailable")
    return { state: "unavailable", label: "Couldn't run", detail: review.reason };
  if (review.state === "passed") return { state: "passed", label: "No findings" };
  return { state: "found", label: plural(review.findings.length, "finding") };
}

/** Who reviewed, which commits, and what the reviewer noted: for whoever asks how it was run. */
export function reviewAbout(
  review: Pick<PrReviewResult, "reviewer" | "fallbackReason" | "headSha" | "baseSha" | "notes">,
  base: string,
): string[] {
  const reviewer =
    review.reviewer === "local"
      ? ["Reviewed by MemCode on this computer.", withoutRawAnswer(review.fallbackReason)]
          .filter(Boolean)
          .join(" ")
      : review.reviewer === "memtrace"
        ? "Reviewed by Memtrace on a clean copy of the pushed commit."
        : undefined;
  const commits = review.headSha
    ? `Commit ${shortSha(review.headSha)} against ${base} at ${shortSha(review.baseSha)}. Medium severity and up.`
    : undefined;
  return [reviewer, commits, ...(review.notes ?? [])].filter((line): line is string => !!line);
}

export function proposedMergeRow(
  built: ProposedMergeResult | undefined,
  base: string,
  error?: string,
): PrCheckRow {
  if (!built)
    return error
      ? { state: "unavailable", label: "Couldn't run", detail: error }
      : { state: "running", label: "Starting…" };
  if (built.state === "running")
    return { state: "running", label: built.command ? "Building…" : "Merging…" };
  if (built.conflicts?.length)
    return { state: "failed", label: `Conflicts in ${plural(built.conflicts.length, "file")}` };
  if (built.state === "unavailable")
    return built.needsCommand
      ? { state: "unavailable", label: "Not built" }
      : { state: "unavailable", label: "Couldn't run", detail: built.reason };
  if (built.state === "passed") return { state: "passed", label: "Passed" };
  const ran = built.command ? formatCommand(built.command) : "The command";
  return {
    state: "failed",
    label: built.timedOut ? "Timed out" : "Failed",
    detail: built.timedOut
      ? `${ran} was stopped after ${buildTimeoutMinutes} minutes.`
      : `${ran} exited ${built.exitCode ?? "without a code"}.`,
  };
}

/** A reason without the JSON a server answered with, which earlier versions stored in it. */
function withoutRawAnswer(reason?: string): string | undefined {
  const cut = reason?.replace(/[\s:]*\{.*$/s, "");
  return cut && cut !== reason ? `${cut}.` : reason;
}

/** What was built or merged, on which commits, and what was noted: for whoever asks. */
export function mergeAbout(built: ProposedMergeResult, base: string): string[] {
  const merged =
    built.headSha && built.targetSha
      ? `${base} ${shortSha(built.targetSha)} with the pull request ${shortSha(built.headSha)} merged in`
      : "the proposed merge";
  const took = built.durationMs === undefined ? "" : ` Took ${duration(built.durationMs)}.`;
  const ran =
    built.command && built.exitCode !== undefined
      ? `Ran ${formatCommand(built.command)} on ${merged}.${took}`
      : undefined;
  const clean =
    !built.command && built.needsCommand && built.headSha && built.targetSha
      ? `${base} ${shortSha(built.targetSha)} and the pull request ${shortSha(built.headSha)} merge without conflicts.`
      : undefined;
  return [ran, clean, ...(built.notes ?? [])].filter((line): line is string => !!line);
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export function gitHubRow(status: PullRequestStatus | undefined): PrCheckRow {
  if (!status)
    return {
      state: "unavailable",
      label: "Not connected",
      detail: "Install the GitHub CLI (gh) and sign in.",
    };
  if (status.mergeBlocker)
    return status.checks === "pending" && status.mergeBlocker === "Checks are still running."
      ? { state: "running", label: "Checks running" }
      : { state: "failed", label: "Blocked", detail: status.mergeBlocker };
  const optional = {
    failing: "Checks that aren't required failed.",
    pending: "Checks that aren't required are still running.",
  }[status.checks as string];
  return { state: "passed", label: "Ready", ...(optional ? { detail: optional } : {}) };
}
