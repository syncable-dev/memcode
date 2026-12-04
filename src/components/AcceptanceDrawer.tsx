import { useEffect, useState } from "react";
import { ArrowUpRight, CircleCheck, GitMerge, GitPullRequest, RefreshCw, Undo2 } from "lucide-react";
import type { AppState, Epic, Project, WorkItem } from "../shared";
import type { WorkerChanges } from "../changes";
import { isActive } from "../domain";
import { currentPullRequest, shipsWith } from "../goal-work";
import { shippedPullRequest } from "../goal-standing";
import { plural } from "../pull-request";
import { mergeOrderOf, type ReviewFacts } from "../review-queue";
import { Modal } from "./Dialogs";
import { GoalOverlap } from "./GoalOverlap";
import { PullRequestPanel } from "./PullRequest";
import { Spinner, StageIcon } from "./UI";
import { useGoalFacts } from "./useGoalFacts";
import "../styles-acceptance.css";

/** The project's goals as the acceptance lane and the Roadmap read them. */
export function reviewFacts(state: AppState, projectId: string): ReviewFacts {
  return {
    epics: state.epics.filter((epic) => epic.projectId === projectId),
    tasks: state.tasks.filter((task) => task.projectId === projectId),
    pullRequests: state.pullRequests,
    pullRequestChecks: state.pullRequestChecks,
    goalOverlaps: state.goalOverlaps,
    publishes: !!state.projects.find((project) => project.id === projectId)?.publishAtFinish,
    now: new Date().toISOString(),
  };
}

interface Props {
  goal: Epic;
  project: Project;
  state: AppState;
  openTask: (task: WorkItem) => void;
  notify: (message: string) => void;
  close: () => void;
}

/**
 * Accepting a goal: its pull request with the whole-PR code review, the tasks it ships
 * and where it goes in the merge order. Accepting merges it, and its cards move to Done.
 * A task that needs more work goes back to In progress with a note.
 */
export function AcceptanceDrawer({ goal, project, state, openTask, notify, close }: Props) {
  const facts = reviewFacts(state, project.id);
  useGoalFacts(project, facts.epics, true);
  const shipped = !!goal.closedAt;
  const pullRequest = shipped ? undefined : currentPullRequest(state.pullRequests, goal);
  const shipsWith = (
    <ShipsWith
      tasks={tasksOf(facts, goal, shipped)}
      shipped={shipped}
      openTask={(task) => {
        close();
        openTask(task);
      }}
      notify={notify}
    />
  );
  const kicker = [
    goal.identifier,
    pullRequest?.number ? `PR #${pullRequest.number}` : undefined,
    pullRequest ? `into ${pullRequest.base}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Modal
      side
      kicker={kicker}
      title={shipped ? `Shipped “${goal.title}”` : `Accept “${goal.title}”`}
      close={close}
    >
      <div className="acceptance">
        {shipped ? (
          <ShippedOverview goal={goal} state={state} notify={notify} />
        ) : (
          <>
            <PublishAtFinish project={project} goal={goal} state={state} notify={notify} />
            <TeamFileChoices goal={goal} notify={notify} />
            <BringBaseIn goal={goal} tasks={facts.tasks} notify={notify} />
            <PullRequestPanel
              epic={goal}
              notify={notify}
              mergeOrder={mergeOrderOf(facts, goal.id)}
              ships={shipsWith}
              order={
                <GoalOverlap
                  epic={goal}
                  epics={facts.epics as Epic[]}
                  tasks={facts.tasks as WorkItem[]}
                  pullRequests={state.pullRequests}
                  notify={notify}
                />
              }
              openTask={(taskId) => {
                const task = facts.tasks.find((item) => item.id === taskId);
                if (!task) return;
                close();
                openTask(task as WorkItem);
              }}
            />
          </>
        )}
        {shipped && <div className="acceptance-section">{shipsWith}</div>}
      </div>
    </Modal>
  );
}

/** The tasks that ship in this pull request, in the order they were planned. */
function tasksOf(facts: ReviewFacts, goal: Epic, shipped: boolean): WorkItem[] {
  const merged = (facts.pullRequests ?? [])
    .filter((item) => item.epicId === goal.id && item.state === "merged")
    .at(-1);
  return facts.tasks.filter((task) =>
    shipped
      ? task.epicId === goal.id && (!merged || task.run.branch === merged.branch)
      : shipsWith(task, goal, facts.publishes),
  ) as WorkItem[];
}

/**
 * The pull request read task by task: each task with its own code review and its
 * changes. The whole-PR review above covers what no single task sees.
 */
function ShipsWith({
  tasks,
  shipped,
  openTask,
  notify,
}: {
  tasks: WorkItem[];
  shipped: boolean;
  openTask: (task: WorkItem) => void;
  notify: (message: string) => void;
}) {
  if (!tasks.length) return null;
  return (
    <section className="acceptance-ships" aria-label="Tasks in this pull request">
      <h3>
        {shipped ? "Shipped with it" : "Ships with it"}
        <span>{plural(tasks.length, "task")}</span>
      </h3>
      <ol className="acceptance-tasks">
        {tasks.map((task, index) => (
          <TaskLine
            key={task.id}
            task={task}
            number={index + 1}
            canSendBack={!shipped}
            openTask={openTask}
            notify={notify}
          />
        ))}
      </ol>
    </section>
  );
}

function TaskLine({
  task,
  number,
  canSendBack,
  openTask,
  notify,
}: {
  task: WorkItem;
  number: number;
  canSendBack: boolean;
  openTask: (task: WorkItem) => void;
  notify: (message: string) => void;
}) {
  const changes = useTaskChanges(task);
  const [note, setNote] = useState<string>();
  const [sending, setSending] = useState(false);
  const running = isActive(task);
  const sendBack = async () => {
    if (!note?.trim()) return;
    setSending(true);
    try {
      await window.memcode.sendFollowup(task.id, note.trim());
      notify(`${task.identifier} is back in progress with your note.`);
      setNote(undefined);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setSending(false);
    }
  };
  return (
    <li className="acceptance-task">
      <span className="acceptance-task-number">{String(number).padStart(2, "0")}</span>
      <div>
        <div className="acceptance-task-line">
          <button className="acceptance-task-title" onClick={() => openTask(task)}>
            <StageIcon stage={task.stage} />
            <small>{task.identifier}</small>
            <strong>{task.title}</strong>
            <ArrowUpRight size={11} aria-hidden="true" />
          </button>
          {canSendBack && !running && note === undefined && (
            <button className="text-button" onClick={() => setNote("")}>
              <Undo2 size={12} aria-hidden="true" />
              Send back
            </button>
          )}
        </div>
        <p>
          <span className={"acceptance-status " + taskReviewTone(task)}>{taskReviewText(task)}</span>
          {!!changes?.files && (
            <span className="acceptance-changes">
              {plural(changes.files, "file")}
              <em className="added">+{changes.additions}</em>
              <em className="removed">−{changes.deletions}</em>
            </span>
          )}
        </p>
        {note !== undefined && (
          <div className="acceptance-send-back">
            <textarea
              aria-label={`What should change in ${task.identifier}`}
              placeholder="What should change before you accept it"
              rows={3}
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
            <div>
              <button className="button secondary" disabled={sending} onClick={() => setNote(undefined)}>
                Cancel
              </button>
              <button
                className="button primary"
                disabled={sending || !note.trim()}
                onClick={() => void sendBack()}
              >
                {sending && <Spinner size={11} />}
                Send back to In progress
              </button>
            </div>
          </div>
        )}
      </div>
    </li>
  );
}

function taskReviewText(task: WorkItem): string {
  const review = task.codeReview;
  if (isActive(task)) return "Worker running";
  if (!review) return task.stage === "done" ? "Done without a code review" : "No code review yet";
  if (review.state === "running" || review.state === "queued") return "Code review running";
  if (review.state === "stale") return "Code review is out of date";
  if (review.state !== "completed") return "Code review didn't finish";
  if (review.outcome === "changes-requested")
    return `Changes requested · ${plural(review.findingCount, "finding")}`;
  if (review.outcome === "incomplete") return "Code review incomplete";
  return review.findingCount
    ? `Reviewed · ${plural(review.findingCount, "finding")}`
    : "Reviewed · no findings";
}

function taskReviewTone(task: WorkItem): string {
  const review = task.codeReview;
  if (!review || review.state !== "completed") return "muted";
  if (review.outcome === "changes-requested" || review.outcome === "incomplete") return "warn";
  return "ok";
}

function useTaskChanges(task: WorkItem): WorkerChanges | undefined {
  const [changes, setChanges] = useState<WorkerChanges>();
  const finishedAt = task.run.finishedAt;
  useEffect(() => {
    let current = true;
    window.memcode
      .workerChanges(task.id)
      .then((next) => current && setChanges(next))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [task.id, finishedAt]);
  return changes;
}

/**
 * On a shared project: whether each goal's work is committed and pushed when a task
 * finishes, so teammates can review and fix it from their own computers. Asked once;
 * after that it says how the goal's branch stands.
 */
function PublishAtFinish({
  project,
  goal,
  state,
  notify,
}: {
  project: Project;
  goal: Epic;
  state: AppState;
  notify: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const shared = state.sharedProjectLinks?.some((link) => link.projectId === project.id);
  if (!shared || project.example) return null;
  const choose = async (on: boolean) => {
    setBusy(true);
    try {
      await window.memcode.setPublishAtFinish(project.id, on);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (project.publishAtFinish === undefined)
    return (
      <div className="acceptance-publish ask">
        <p>
          <strong>Publish this project's work for your team?</strong> When a task finishes,
          MemCode commits its files and pushes the goal's branch to your remote. Teammates
          can then review and fix it from their own computers, and each goal has one pull
          request.
        </p>
        <div>
          <button className="button secondary" disabled={busy} onClick={() => void choose(false)}>
            Not now
          </button>
          <button className="button primary" disabled={busy} onClick={() => void choose(true)}>
            {busy && <Spinner size={11} />}
            Turn on
          </button>
        </div>
      </div>
    );
  return (
    <div className={"acceptance-publish" + (goal.publishing?.state === "broken" ? " broken" : "")}>
      <p>{publishingLine(project, goal.publishing)}</p>
      <button className="text-button" disabled={busy} onClick={() => void choose(!project.publishAtFinish)}>
        {project.publishAtFinish ? "Turn off" : "Publish when tasks finish"}
      </button>
      {goal.publishing?.state === "broken" && goal.publishing.output && (
        <details>
          <summary>What the build said</summary>
          <pre>{goal.publishing.output}</pre>
        </details>
      )}
    </div>
  );
}

/** How the goal's branch stands for the team, in one line. */
function publishingLine(project: Project, publishing: Epic["publishing"]): string {
  if (!project.publishAtFinish) return "This project's work is pushed only when you click.";
  if (!publishing) return "Published for your team when a task finishes.";
  if (publishing.state !== "published")
    return publishing.reason ?? "Published for your team when a task finishes.";
  const at = publishing.revision?.slice(0, 7) ?? "its latest commit";
  const checked = publishing.built
    ? "Built and tested first."
    : "Not built first: set a build and test command under Checks.";
  return [`Published for your team at ${at}.`, checked, publishing.reason].filter(Boolean).join(" ");
}

type TeamFileChoice = NonNullable<NonNullable<Epic["resolving"]>["choices"]>[number];

/** What each side did with the file, and what each button would do about it. */
function whatEachDid(choice: TeamFileChoice): string {
  if (choice.mine === "changed" && choice.theirs === "deleted")
    return "You changed it and your team deleted it. Keep mine keeps the file. Take theirs deletes it.";
  if (choice.mine === "deleted" && choice.theirs === "changed")
    return "You deleted it and your team changed it. Keep mine keeps it deleted. Take theirs brings their version back.";
  return "You and your team both replaced it. Each button keeps that side's version.";
}

/**
 * Files you and your team disagree about as a whole: one of you deleted or replaced it,
 * so there is nothing inside for a worker to combine. You say which version goes on.
 */
function TeamFileChoices({ goal, notify }: { goal: Epic; notify: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const choices = goal.resolving?.choices ?? [];
  if (!choices.length) return null;
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const choose = (file: string, side: "mine" | "theirs") =>
    act(async () => {
      const result = await window.memcode.chooseTeamFile(goal.id, file, side);
      if (result.merged) notify("Your team's changes are in. This goal's work is on its way to them.");
      else if (result.asked) notify(`${result.asked}'s worker is combining the rest.`);
    });
  return (
    <section className="acceptance-choices" aria-label="Files to choose a version of">
      <p>
        <strong>
          {choices.length === 1
            ? "You and your team disagree about one file."
            : `You and your team disagree about ${choices.length} files.`}
        </strong>{" "}
        Choose which version goes on. Your team's other changes are already in.
      </p>
      <ul>
        {choices.map((choice) => (
          <li key={choice.file}>
            <div>
              <code>{choice.file}</code>
              <small>{whatEachDid(choice)}</small>
            </div>
            <div>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void choose(choice.file, "mine")}
              >
                Keep mine
              </button>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void choose(choice.file, "theirs")}
              >
                Take theirs
              </button>
            </div>
          </li>
        ))}
      </ul>
      <button
        className="text-button"
        disabled={busy}
        onClick={() => void act(() => window.memcode.undoGoalUpdate(goal.id))}
      >
        Not now: take my team's changes out again
      </button>
    </section>
  );
}

/**
 * Another goal merged files this one also changes. Its base comes in before it merges;
 * when the two changed the same lines, a worker of this goal resolves them.
 */
function BringBaseIn({
  goal,
  tasks,
  notify,
}: {
  goal: Epic;
  tasks: readonly WorkItem[];
  notify: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const base = goal.resolving?.base ?? goal.baseBranch ?? "dev";
  const mine = tasks.filter((task) => task.epicId === goal.id);
  const running = mine.some(isActive);
  const files = goal.resolving?.files ?? conflicts;
  // Files that wait for the person's choice come first: no worker is asked before that.
  if (goal.resolving?.choices?.length) return null;
  if (!goal.updateNeeded && !files.length) return null;
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const bringIn = () =>
    act(async () => {
      const result = await window.memcode.updateGoalFromBase(goal.id);
      setConflicts(result.conflicts ?? []);
      if (!result.conflicts?.length)
        notify(
          result.merged
            ? `Brought ${base} into “${goal.title}”. Push the update to the pull request.`
            : `“${goal.title}” already has the latest ${base}.`,
        );
    });
  const resolve = () =>
    act(async () => {
      const result = await window.memcode.resolveGoalUpdate(goal.id);
      setConflicts([]);
      if (!result.asked) notify(`“${goal.title}” has the latest ${base}.`);
    });
  const worker = mine.find((task) => task.id === goal.resolving?.taskId);
  const named = files.length > 3 ? plural(files.length, "file") : files.join(", ");
  return (
    <div className="acceptance-base">
      <p>
        {worker && isActive(worker)
          ? `${worker.identifier} is resolving ${named} with ${base}.`
          : files.length
            ? `${base} conflicts in ${named}. The goal's work is safe.`
            : (goal.updateNeeded?.reason ?? `${base} moved ahead of this goal.`)}
      </p>
      {!(worker && isActive(worker)) && (
        <div>
          {files.length ? (
            <>
              <button className="button secondary" disabled={busy || running} onClick={() => void resolve()}>
                {busy && <Spinner size={11} />}
                {goal.resolving ? "Ask again" : "Have a worker resolve it"}
              </button>
              {goal.resolving && (
                <button
                  className="button secondary"
                  disabled={busy || running}
                  onClick={() => void act(() => window.memcode.undoGoalUpdate(goal.id))}
                >
                  Undo
                </button>
              )}
            </>
          ) : (
            <button
              className="button secondary"
              disabled={busy || running}
              title={running ? "Wait for running tasks to finish first." : undefined}
              onClick={() => void bringIn()}
            >
              {busy ? <Spinner size={11} /> : <RefreshCw size={12} />}
              Bring {base} into this goal
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** What a goal shipped with: its pull request and the merge commit. */
function ShippedOverview({
  goal,
  state,
  notify,
}: {
  goal: Epic;
  state: AppState;
  notify: (message: string) => void;
}) {
  const { pullRequest, mergeCommit } = shippedPullRequest(
    state.pullRequests,
    state.pullRequestChecks,
    goal,
  );
  const number = pullRequest?.number;
  return (
    <div className="acceptance-shipped">
      <p>
        <CircleCheck size={14} aria-hidden="true" />
        {pullRequest
          ? `Merged into ${pullRequest.base}${number ? ` in PR #${number}` : ""}`
          : "Shipped"}
        {mergeCommit && (
          <>
            {" as "}
            <code>{mergeCommit.slice(0, 7)}</code>
          </>
        )}
      </p>
      {number && pullRequest?.url && (
        <div className="acceptance-shipped-actions">
          <button
            className="button secondary"
            onClick={() =>
              void window.memcode
                .openPullRequest(goal.id, pullRequest.url)
                .catch((error: Error) => notify(error.message))
            }
          >
            <GitPullRequest size={12} />
            View merged changes
          </button>
          {mergeCommit && (
            <button
              className="button secondary"
              onClick={() =>
                void window.memcode
                  .openMergeCommit(goal.id, number)
                  .catch((error: Error) => notify(error.message))
              }
            >
              <GitMerge size={12} />
              Open merge commit
            </button>
          )}
        </div>
      )}
    </div>
  );
}
