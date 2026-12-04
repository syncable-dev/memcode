import type { AppState, Epic, Project, WorkItem } from "../src/shared";
import type { WorkerChanges } from "../src/changes";
import {
  buildTimeoutMinutes,
  checksToStart,
  fixCandidate,
  plural,
  routeFinding,
  shortSha,
  type EpicPullRequest,
  type PrCheckKind,
  type PrChecksView,
  type PrFinding,
  type PrFix,
  type PrFixesResult,
  type PrReviewResult,
  type ProposedMergeResult,
  type PullRequestStatus,
  type TaskFiles,
} from "../src/pull-request";
import { currentPullRequest, isOnBranch } from "../src/goal-work";
import { git, now } from "./local";
import { runBuild } from "./goal-build";
import { fetchRevisions, tryMerge, withCheckout, type PrRevisions } from "./pr-git";
import { reviewPullRequest, type PrEngine } from "./pr-review";

export interface PrChecksDependencies {
  state: () => AppState;
  changed: () => Promise<void>;
  /** MemCode's data folder. The temporary checkouts go in it. */
  dataDir: string;
  engine?: PrEngine;
  readChanges: (task: WorkItem) => Promise<WorkerChanges>;
  /** Sends a follow-up to a task's worker, as Request fixes in task review does. */
  sendFollowup?: (taskId: string, text: string) => Promise<void>;
  /** Makes a task in the goal on this computer and starts its worker on the brief. */
  startFixTask?: (input: FixTask) => Promise<FixTaskMade>;
  buildTimeoutMs?: number;
}

/** A task that fixes review findings on the computer of the person who asked. */
export interface FixTask {
  projectId: string;
  epicId: string;
  title: string;
  /** What its worker is asked to do. */
  text: string;
}

/** The card that was made. It stays on the board when its worker couldn't start. */
export interface FixTaskMade extends Pick<WorkItem, "id" | "identifier"> {
  notStarted?: string;
}

const LONGEST_BRIEF = 20_000;

/** The pull request a refresh is for, as the pull request service found it. */
export interface PrTarget {
  epic: Epic;
  record: EpicPullRequest;
  project: Project;
  /** Where Git runs: the goal's checkout or the project folder. */
  path: string;
  remote?: string;
  status?: PullRequestStatus;
}

interface Job {
  headSha: string;
  controller: AbortController;
  done: Promise<void>;
}

/** The checks before Merge: Memtrace's whole-PR review and the proposed merge's build. */
export class PrChecks {
  private jobs = new Map<string, Job>();
  private closed = false;

  constructor(private deps: PrChecksDependencies) {}

  /**
   * Reads where the pull request and its base are now and starts what is due: both
   * checks for a head they haven't seen, or the one the person asked to run again.
   */
  async refresh(target: PrTarget, rerun?: PrCheckKind): Promise<PrChecksView> {
    const { epic, record } = target;
    if (!target.remote)
      return this.view(target, {
        error: "This project has no remote, so there's nothing on GitHub to check.",
      });
    let revisions: PrRevisions;
    try {
      revisions = await fetchRevisions(target.path, {
        remote: target.remote,
        base: record.base,
        branch: record.branch,
        headSha: target.status?.headSha,
        number: record.number ?? target.status?.number,
      });
    } catch (error) {
      return this.view(target, { error: (error as Error).message });
    }
    const due = checksToStart({
      headSha: revisions.headSha,
      review: record.review,
      proposedMerge: record.proposedMerge,
      running: {
        review: this.jobs.get(key(epic, "review"))?.headSha,
        merge: this.jobs.get(key(epic, "merge"))?.headSha,
      },
      rerun,
    });
    if (!this.closed) {
      if (due.review) this.start("review", target, revisions);
      if (due.merge) this.start("merge", target, revisions);
      if (due.review || due.merge) await this.deps.changed();
    }
    return this.view(target, revisions);
  }

  /**
   * Sends the chosen findings to the workers the person picked, one follow-up per task.
   * Findings picked for no task are fixed here: one new task on this computer takes them.
   */
  async requestFixes(epic: Epic, fixes: PrFix[]): Promise<PrFixesResult> {
    const record = this.record(epic);
    const review = record?.review;
    if (!record || !review || review.state !== "found")
      throw new Error("Wait for the Memtrace PR review to find something to fix.");
    const { byTask, here } = this.route(epic, review, fixes);
    const briefs = [...byTask].map(([task, findings]) => {
      const text = fixBrief(task, record, review, findings);
      if (text.length > LONGEST_BRIEF)
        throw new Error(
          `Choose fewer findings for ${task.identifier}, so the follow-up stays within 20,000 characters.`,
        );
      return { task, findings, text };
    });
    if (briefs.length && !this.deps.sendFollowup)
      throw new Error("Request fixes isn't available here.");
    const sent: PrFixesResult["sent"] = [];
    const noteSent = (task: FixTaskMade, findings: PrFinding[]) => {
      const at = now();
      review.fixes = {
        ...review.fixes,
        ...Object.fromEntries(findings.map((item) => [item.id, { taskId: task.id, at }])),
      };
      sent.push({
        taskId: task.id,
        identifier: task.identifier,
        findings: findings.length,
        ...(task.notStarted ? { notStarted: task.notStarted } : {}),
      });
    };
    try {
      for (const { task, findings, text } of briefs) {
        await this.deps.sendFollowup!(task.id, text);
        noteSent(task, findings);
      }
      if (here.length) noteSent(await this.fixHere(epic, record, review, here), here);
    } finally {
      // Follow-ups already sent stay marked, even when a later one fails.
      if (sent.length) await this.deps.changed();
    }
    return { sent };
  }

  /** Which of the review's findings go to which task's worker, and which are fixed here. */
  private route(epic: Epic, review: PrReviewResult, fixes: PrFix[]) {
    const tasks = this.deps.state().tasks;
    const byTask = new Map<WorkItem, PrFinding[]>();
    const here: PrFinding[] = [];
    for (const fix of fixes) {
      const finding = review.findings.find((item) => item.id === fix.findingId);
      if (!finding)
        throw new Error(
          "A selected finding isn't in the latest review any more. Choose again.",
        );
      const task = tasks.find((item) => item.id === fix.taskId && item.epicId === epic.id);
      if (task) byTask.set(task, [...(byTask.get(task) ?? []), finding]);
      else if (!fix.taskId && this.canFixHere(epic)) here.push(finding);
      else throw new Error("Choose one of this goal's tasks for each finding.");
    }
    return { byTask, here };
  }

  /**
   * A new task in the goal, on this computer, fixes what nobody's worker here can. Only
   * where goals publish their work: the code to fix is on this computer then, and the
   * fix reaches the pull request when the task finishes.
   */
  private canFixHere(epic: Epic): boolean {
    const project = this.deps.state().projects.find((item) => item.id === epic.projectId);
    return !!this.deps.startFixTask && !!project?.publishAtFinish;
  }

  private async fixHere(
    epic: Epic,
    record: EpicPullRequest,
    review: PrReviewResult,
    findings: PrFinding[],
  ): Promise<FixTaskMade> {
    const text = fixTaskBrief(epic, record, review, findings);
    if (text.length > LONGEST_BRIEF)
      throw new Error(
        "Choose fewer findings to fix here, so the task's brief stays within 20,000 characters.",
      );
    return this.deps.startFixTask!({
      projectId: epic.projectId,
      epicId: epic.id,
      title: fixTaskTitle(record, findings),
      text,
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const running = [...this.jobs.values()];
    for (const job of running) job.controller.abort();
    await Promise.race([
      Promise.allSettled(running.map((job) => job.done)),
      new Promise((resolve) => setTimeout(resolve, 10_000).unref()),
    ]);
  }

  private view(target: PrTarget, extra: Partial<PrChecksView>): PrChecksView {
    const record = this.record(target.epic) ?? target.record;
    const project =
      this.deps.state().projects.find((item) => item.id === target.project.id) ??
      target.project;
    return {
      ...extra,
      ...(record.review ? { review: record.review } : {}),
      ...(record.proposedMerge ? { proposedMerge: record.proposedMerge } : {}),
      ...(project.buildAndTestCommand?.length
        ? { command: project.buildAndTestCommand }
        : {}),
      tasks: this.deps
        .state()
        .tasks.filter((task) => task.epicId === target.epic.id && !task.example)
        .map(fixCandidate),
      ...(this.canFixHere(target.epic) ? { canFixHere: true } : {}),
    };
  }

  private start(kind: PrCheckKind, target: PrTarget, revisions: PrRevisions) {
    const id = key(target.epic, kind);
    this.jobs.get(id)?.controller.abort();
    const controller = new AbortController();
    const startedAt = now();
    const { headSha, targetSha } = revisions;
    const command = this.command(target);
    if (kind === "review")
      this.store(target, "review", {
        state: "running",
        headSha,
        baseSha: targetSha,
        findings: [],
        startedAt,
      });
    else
      this.store(target, "merge", {
        state: "running",
        headSha,
        targetSha,
        ...(command ? { command } : {}),
        startedAt,
      });
    const job: Job = { headSha, controller, done: Promise.resolve() };
    const failed = (error: Error): PrReviewResult | ProposedMergeResult | undefined => {
      if (controller.signal.aborted) return undefined;
      const common = {
        state: "unavailable" as const,
        reason: error.message,
        headSha,
        startedAt,
        finishedAt: now(),
      };
      return kind === "review"
        ? { ...common, baseSha: targetSha, findings: [] }
        : { ...common, targetSha, ...(command ? { command } : {}) };
    };
    job.done = (async () => {
      const work: Promise<PrReviewResult | ProposedMergeResult> =
        kind === "review"
          ? this.review(target, revisions, startedAt, controller.signal)
          : this.proposedMerge(target, revisions, startedAt, command, controller.signal);
      const result = await work.catch(failed);
      if (controller.signal.aborted || this.jobs.get(id) !== job) return;
      this.jobs.delete(id);
      if (!result) return;
      this.store(target, kind, result);
      await this.deps.changed();
    })();
    this.jobs.set(id, job);
  }

  private async review(
    target: PrTarget,
    { headSha, targetSha }: PrRevisions,
    startedAt: string,
    signal: AbortSignal,
  ): Promise<PrReviewResult> {
    const engine = this.deps.engine;
    if (!engine)
      throw new Error("The Memtrace engine isn't running, so no review could run.");
    const { value: outcome, cleanup } = await withCheckout(
      target.path,
      this.deps.dataDir,
      headSha,
      (checkout) =>
        reviewPullRequest({
          engine,
          project: target.project,
          checkout,
          prUrl: target.record.url,
          headSha,
          targetSha,
          signal,
        }),
    );
    const findings = await this.withOwners(target.epic, target.record, outcome.findings);
    return {
      state: findings.length ? "found" : "passed",
      reviewer: outcome.reviewer,
      ...(outcome.fallbackReason ? { fallbackReason: outcome.fallbackReason } : {}),
      headSha,
      baseSha: targetSha,
      findings,
      notes: [...outcome.notes, ...(cleanup ? [cleanup] : [])],
      startedAt,
      finishedAt: now(),
    };
  }

  private async proposedMerge(
    target: PrTarget,
    { headSha, targetSha }: PrRevisions,
    startedAt: string,
    command: string[] | undefined,
    signal: AbortSignal,
  ): Promise<ProposedMergeResult> {
    const shared = await builtBeforeSharing(target, headSha, targetSha);
    if (shared)
      return {
        state: "passed",
        conflicts: [],
        exitCode: 0,
        ...(shared.durationMs ? { durationMs: shared.durationMs } : {}),
        headSha,
        targetSha,
        command: shared.command,
        notes: [
          `Built and tested before it was shared. ${target.record.base} has nothing newer, so the merge is the same code.`,
        ],
        startedAt,
        finishedAt: now(),
      };
    const timeoutMs = this.deps.buildTimeoutMs ?? buildTimeoutMinutes * 60_000;
    const { value, cleanup } = await withCheckout(
      target.path,
      this.deps.dataDir,
      targetSha,
      async (checkout, hooks): Promise<Partial<ProposedMergeResult>> => {
        const merged = await tryMerge(checkout, headSha, hooks);
        if (merged.kind === "conflicts")
          return { state: "failed", conflicts: merged.files };
        if (!command)
          return {
            state: "unavailable",
            conflicts: [],
            needsCommand: true,
            reason: "No build and test command is set for this project, so nothing was built.",
          };
        signal.throwIfAborted();
        return { conflicts: [], ...(await runBuild(command, checkout, timeoutMs, signal)) };
      },
    );
    return {
      state: "unavailable",
      ...value,
      headSha,
      targetSha,
      ...(command ? { command } : {}),
      ...(cleanup ? { notes: [cleanup] } : {}),
      startedAt,
      finishedAt: now(),
    };
  }

  /** Each finding learns which of the goal's tasks own its file. */
  private async withOwners(
    epic: Epic,
    record: EpicPullRequest,
    findings: PrFinding[],
  ): Promise<PrFinding[]> {
    const shipped = { ...epic, branch: record.branch };
    const tasks = this.deps
      .state()
      .tasks.filter((task) => task.epicId === epic.id && isOnBranch(task, shipped));
    const files: TaskFiles[] = await Promise.all(
      tasks.map(async (task) => ({
        taskId: task.id,
        scope: task.scope ?? [],
        edited: await this.deps
          .readChanges(task)
          .then((changes) =>
            changes.checkpoints.flatMap((checkpoint) =>
              checkpoint.files.map((file) => file.path),
            ),
          )
          .catch(() => []),
      })),
    );
    return findings.map((finding) => {
      const route = routeFinding(finding.path, files);
      return { ...finding, owners: "taskId" in route ? [route.taskId] : route.candidates };
    });
  }

  private command(target: PrTarget): string[] | undefined {
    const project = this.deps
      .state()
      .projects.find((item) => item.id === target.project.id);
    const command = project?.buildAndTestCommand;
    return command?.length ? [...command] : undefined;
  }

  /** On the goal's current record of this pull request; a push may have replaced it. */
  private store(
    target: PrTarget,
    kind: PrCheckKind,
    result: PrReviewResult | ProposedMergeResult,
  ) {
    const record = this.record(target.epic);
    if (
      !record ||
      record.branch !== target.record.branch ||
      (record.number ?? 0) !== (target.record.number ?? 0)
    )
      return;
    if (kind === "merge") {
      record.proposedMerge = result as ProposedMergeResult;
      return;
    }
    const review = result as PrReviewResult;
    // A finding that is still there keeps the task it was sent to.
    const sent = record.review?.fixes ?? {};
    const kept = Object.fromEntries(
      Object.entries(sent).filter(([id]) => review.findings.some((item) => item.id === id)),
    );
    record.review = Object.keys(kept).length ? { ...review, fixes: kept } : review;
  }

  private record(epic: Epic): EpicPullRequest | undefined {
    return currentPullRequest(this.deps.state().pullRequests, epic);
  }
}

function key(epic: Epic, kind: PrCheckKind) {
  return `${epic.id}:${kind}`;
}

type ReviewRead = Pick<PrReviewResult, "headSha" | "baseSha" | "reviewer">;
type PullRead = Pick<EpicPullRequest, "number" | "base">;

const reviewOf = (record: PullRead, review: ReviewRead) =>
  `${review.reviewer === "local" ? "MemCode's review of" : "the Memtrace PR review of"} ${
    record.number ? `pull request #${record.number}` : "the goal's pull request"
  }`;

const whatWasRead = (record: PullRead, review: ReviewRead) =>
  `The review read commit ${shortSha(review.headSha)}, compared with ${record.base} at ${shortSha(review.baseSha)}.`;

const findingLines = (findings: PrFinding[]) =>
  findings
    .map(
      (finding) =>
        `- [${finding.severity}] ${finding.path ?? "Pull request"}${finding.line ? `:${finding.line}` : ""}: ${finding.explanation}${finding.recommendation ? `\n  ${finding.recommendation}` : ""}`,
    )
    .join("\n");

/** The follow-up a task's worker gets: which review, which commit, and each finding. */
export function fixBrief(
  task: Pick<WorkItem, "identifier">,
  record: PullRead,
  review: ReviewRead,
  findings: PrFinding[],
): string {
  return (
    `Address ${plural(findings.length, "finding")} from ${reviewOf(record, review)} for ${task.identifier}. ` +
    `${whatWasRead(record, review)} ` +
    "Preserve other Fleet contributions and coordinate before editing. Push the fix to the pull request when it's done.\n\n" +
    findingLines(findings)
  );
}

/** What a new task's worker is asked when it fixes findings in code its teammates wrote. */
export function fixTaskBrief(
  epic: Pick<Epic, "title">,
  record: PullRead,
  review: ReviewRead,
  findings: PrFinding[],
): string {
  return (
    `Fix ${plural(findings.length, "finding")} from ${reviewOf(record, review)} in the goal "${epic.title}". ` +
    `${whatWasRead(record, review)} ` +
    "Teammates wrote this code: change only what the findings need, preserve other Fleet contributions and coordinate before editing. " +
    "MemCode commits your fix and pushes it to the pull request when you end, so don't commit or push yourself.\n\n" +
    findingLines(findings)
  );
}

/** The card's title: the one finding it fixes, or how many. */
export function fixTaskTitle(
  record: Pick<EpicPullRequest, "number">,
  findings: PrFinding[],
): string {
  if (findings.length === 1) return `Fix: ${findings[0].title}`.slice(0, 255);
  const pull = record.number ? ` in PR #${record.number}` : "";
  return `Fix ${findings.length} review findings${pull}`;
}

/**
 * The build that ran before a goal's work was shared (ADR-0002) stands for its proposed
 * merge when the base has nothing the goal's branch lacks: merging changes no file then.
 */
async function builtBeforeSharing(
  target: PrTarget,
  headSha: string,
  targetSha: string,
): Promise<{ command: string[]; durationMs?: number } | undefined> {
  const publishing = target.epic.publishing;
  if (publishing?.state !== "published" || publishing.revision !== headSha || !publishing.built)
    return undefined;
  const baseIsIn = await git(target.path, ["merge-base", "--is-ancestor", targetSha, headSha]).then(
    () => true,
    () => false,
  );
  return baseIsIn ? publishing.built : undefined;
}
