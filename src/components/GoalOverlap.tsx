import { useEffect, useReducer, useState } from "react";
import { ChevronDown, GitCompareArrows } from "lucide-react";
import type { Epic, WorkItem } from "../shared";
import type { EpicPullRequest } from "../pull-request";
import { currentPullRequest } from "../goal-work";
import {
  isDismissed,
  mergeWait,
  otherSide,
  overlapSummary,
  overlapsOf,
  type GoalOverlapRecord,
  type GoalOverlapReport,
  type OverlapChoiceKind,
  type SharedFileKind,
} from "../goal-overlap";
import { Spinner } from "./UI";
import "../styles-goal-overlap.css";

interface Props {
  epic: Epic;
  /** The project's goals, shipped ones too. */
  epics: Epic[];
  tasks: WorkItem[];
  pullRequests?: EpicPullRequest[];
  notify: (message: string) => void;
}

/**
 * Every goal card shows the same report, so the cards share one: it is compared again when
 * a worker's run ends, a pull request changes, the roadmap opens after a while, or the
 * person asks. Never on a timer.
 */
interface Entry {
  report?: GoalOverlapReport;
  /** What the report was compared for, and when. */
  key?: string;
  at: number;
  loading: boolean;
  again?: string;
  listeners: Set<() => void>;
}
const entries = new Map<string, Entry>();
const staleMs = 20_000;

function entryFor(projectId: string): Entry {
  let entry = entries.get(projectId);
  if (!entry) {
    entry = { at: 0, loading: false, listeners: new Set() };
    entries.set(projectId, entry);
  }
  return entry;
}
const publish = (entry: Entry) => entry.listeners.forEach((listener) => listener());

function settle(projectId: string, report: GoalOverlapReport) {
  const entry = entryFor(projectId);
  entry.report = report;
  publish(entry);
}

function load(projectId: string, key: string, force = false) {
  const entry = entryFor(projectId);
  if (entry.loading) {
    if (force || key !== entry.key) entry.again = key;
    return;
  }
  if (!force && entry.key === key && Date.now() - entry.at < staleMs) return;
  entry.key = key;
  entry.loading = true;
  entry.again = undefined;
  publish(entry);
  void window.memcode
    .goalOverlaps(projectId, true)
    .then((report) => {
      entry.report = report;
      entry.at = Date.now();
    })
    // A comparison that failed leaves what was known; the next trigger tries again.
    .catch(() => undefined)
    .finally(() => {
      entry.loading = false;
      publish(entry);
      if (entry.again !== undefined) load(projectId, entry.again, true);
    });
}

/** Compares the goals again now, whatever changed. */
const refresh = (projectId: string) => load(projectId, entryFor(projectId).key ?? "", true);

function useOverlaps(projectId: string, key: string): Entry {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const entry = entryFor(projectId);
    entry.listeners.add(rerender);
    return () => void entry.listeners.delete(rerender);
  }, [projectId]);
  useEffect(() => load(projectId, key), [projectId, key]);
  return entryFor(projectId);
}

/** Changes when a worker's run ends, a goal moves branch or ships, or a pull request changes. */
function triggerKey(
  epics: Epic[],
  tasks: WorkItem[],
  pullRequests: EpicPullRequest[] | undefined,
): string {
  const goals = new Set(epics.map((goal) => goal.id));
  return [
    ...epics.map((goal) => `${goal.id}:${goal.branch ?? ""}:${goal.closedAt ? "shipped" : ""}`),
    ...tasks.flatMap((task) => (task.run.finishedAt ? [`${task.id}@${task.run.finishedAt}`] : [])),
    ...(pullRequests ?? [])
      .filter((item) => goals.has(item.epicId))
      .map((item) => `${item.epicId}:${item.branch}:${item.state ?? ""}`),
  ].join("|");
}

const kindLabel: Record<SharedFileKind, string> = {
  identical: "identical",
  differ: "differs",
  planned: "about to change",
};
const shownFiles = 12;
const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
const named = (files: string[]) =>
  files.length > 3 ? counted(files.length, "file") : files.join(", ");

/** On a goal card: the open goals it shares files with, and what to do about it. */
export function GoalOverlap({ epic, epics, tasks, pullRequests, notify }: Props) {
  const entry = useOverlaps(epic.projectId, triggerKey(epics, tasks, pullRequests));
  if (epic.closedAt || !epic.branch) return null;
  const records = overlapsOf(entry.report?.overlaps, epic);
  const facts = { epics, pullRequests, goalOverlaps: entry.report?.overlaps };
  const notices = records.flatMap((record) => {
    const side = otherSide(record, epic.id);
    const other = epics.find((goal) => goal.id === side.epicId);
    if (!other) return [];
    if (record.merged) {
      // The other goal merged: this one brings its base in first, then the notice goes.
      if (record.merged.epicId !== side.epicId || !epic.updateNeeded) return [];
      return [
        <MergedNotice key={record.id} record={record} epic={epic} other={other} notify={notify} />,
      ];
    }
    if (isDismissed(record)) return [];
    return [
      <OverlapNotice
        key={record.id}
        record={record}
        epic={epic}
        other={other}
        bothOpen={[epic, other].every((goal) => {
          const pull = currentPullRequest(pullRequests, goal);
          return !!pull && pull.state !== "merged" && pull.state !== "closed";
        })}
        refreshing={entry.loading}
        notify={notify}
      />,
    ];
  });
  // Merging waits for a reason no notice here shows: say so where the pull request is.
  const wait = mergeWait(facts, epic.id);
  const pull = currentPullRequest(pullRequests, epic);
  const showWait =
    !!wait &&
    !!pull &&
    pull.state !== "merged" &&
    !records.some((record) => record.merged && epic.updateNeeded);
  if (!notices.length && !showWait) return null;
  return (
    <div className="goal-overlaps">
      {notices}
      {showWait && <p className="goal-overlap-wait">{wait}</p>}
    </div>
  );
}

function OverlapNotice({
  record,
  epic,
  other,
  bothOpen,
  refreshing,
  notify,
}: {
  record: GoalOverlapRecord;
  epic: Epic;
  other: Epic;
  bothOpen: boolean;
  refreshing: boolean;
  notify: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string>();
  const run = async (what: string, action: () => Promise<GoalOverlapReport>, done?: string) => {
    setBusy(what);
    try {
      settle(epic.projectId, await action());
      if (done) notify(done);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(undefined);
    }
  };
  const choose = (choice: OverlapChoiceKind | "clear", epicId?: string, done?: string) =>
    run(
      choice,
      () =>
        window.memcode.chooseGoalOverlap({
          projectId: epic.projectId,
          id: record.id,
          choice,
          ...(epicId ? { epicId } : {}),
        }),
      done,
    );
  const choice = record.choice?.kind === "independent" ? undefined : record.choice;
  const hidden = record.files.length - shownFiles;
  return (
    <div className="goal-overlap">
      <button
        className="goal-overlap-summary"
        aria-expanded={open}
        title={`${other.identifier} · ${other.title}`}
        onClick={() => setOpen(!open)}
      >
        <GitCompareArrows size={12} aria-hidden="true" />
        <span>{overlapSummary(record.files, other)}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {choice && (
        <p className="goal-overlap-choice">
          {choiceText(choice, epic, other)}{" "}
          <button disabled={!!busy} onClick={() => void choose("clear")}>
            Change
          </button>
        </p>
      )}
      {record.trial && <TrialResult record={record} epic={epic} other={other} />}
      {open && (
        <div className="goal-overlap-detail">
          <ul className="goal-overlap-files">
            {record.files.slice(0, shownFiles).map((file) => (
              <li key={file.path}>
                <code title={file.path}>{file.path}</code>
                <span className={file.kind}>{kindLabel[file.kind]}</span>
              </li>
            ))}
            {hidden > 0 && <li className="more">and {counted(hidden, "more file")}</li>}
          </ul>
          {!choice && (
            <div className="goal-overlap-actions">
              <button
                disabled={!!busy}
                onClick={() =>
                  void choose("depend", epic.id, `“${epic.title}” now waits for “${other.title}”.`)
                }
              >
                {busy === "depend" && <Spinner size={11} />}
                Make “{epic.title}” depend on “{other.title}”
              </button>
              <button
                disabled={!!busy}
                onClick={() =>
                  void choose("owner", other.id, `“${other.title}” owns the shared code.`)
                }
              >
                {busy === "owner" && <Spinner size={11} />}“{other.title}” owns the shared code
              </button>
              <button
                disabled={!!busy}
                onClick={() =>
                  void choose("independent", undefined, "Hidden until the shared files change.")
                }
              >
                Keep going independently
              </button>
            </div>
          )}
          <div className="goal-overlap-actions quiet">
            {bothOpen && (
              <button
                disabled={!!busy}
                title="Merges both pull requests onto their base in a temporary checkout, in both orders if needed."
                onClick={() =>
                  void run("order", () =>
                    window.memcode.checkMergeOrder({ projectId: epic.projectId, id: record.id }),
                  )
                }
              >
                {busy === "order" && <Spinner size={11} />}
                {busy === "order" ? "Checking merge order…" : "Check merge order"}
              </button>
            )}
            <button
              disabled={!!busy || refreshing}
              onClick={() => refresh(epic.projectId)}
            >
              {refreshing && <Spinner size={11} />}
              Check again
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function choiceText(
  choice: NonNullable<GoalOverlapRecord["choice"]>,
  epic: Epic,
  other: Epic,
): string {
  if (choice.kind === "owner")
    return choice.owner === epic.id
      ? `This goal owns the shared code; “${other.title}” builds on it.`
      : `“${other.title}” owns the shared code. Build on its version.`;
  if (choice.kind === "depend") {
    if (choice.dependent !== epic.id) return `“${other.title}” waits for this goal and merges after it.`;
    const waiting = choice.added.length;
    return `Waits for “${other.title}” and merges after it.${
      waiting ? ` ${counted(waiting, "task")} not started yet ${waiting === 1 ? "waits" : "wait"} for its work.` : ""
    }`;
  }
  return "";
}

function TrialResult({
  record,
  epic,
  other,
}: {
  record: GoalOverlapRecord;
  epic: Epic;
  other: Epic;
}) {
  const trial = record.trial!;
  const title = (id: string) => (id === epic.id ? epic.title : other.title);
  const checked = `Checked ${new Date(trial.at).toLocaleString()} on ${trial.base} at ${trial.target.slice(0, 8)}.`;
  const text =
    trial.outcome === "conflicts"
      ? `Merge check: Git conflicts in ${named(trial.files)}${trial.bothOrders ? " in either order" : ""}.`
      : trial.outcome === "identical"
        ? `Merge check: both change ${counted(trial.files.length, "file")} the same way, and Git merges them cleanly.`
        : `Merge check: Git merges both cleanly${trial.order ? `, “${title(trial.order[0])}” first` : ""}.`;
  return (
    <p className={"goal-overlap-trial " + trial.outcome} title={`${checked} ${trial.files.join(", ")}`}>
      {text}
      {trial.outcome !== "conflicts" && (
        <span> Build and tests on the merge aren’t checked here; the pull request sheet does that.</span>
      )}
    </p>
  );
}

/** The other goal merged code this one also changes: bring the base in before merging. */
function MergedNotice({
  record,
  epic,
  other,
  notify,
}: {
  record: GoalOverlapRecord;
  epic: Epic;
  other: Epic;
  notify: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const base = epic.baseBranch ?? "dev";
  const changed = record.files.filter((file) => file.kind !== "planned").length;
  const conflicts = record.trial?.outcome === "conflicts" ? record.trial.files : [];
  const resolve = async () => {
    setBusy(true);
    try {
      const result = await window.memcode.resolveGoalUpdate(epic.id);
      if (!result.asked) notify(`“${epic.title}” has the latest ${base}.`);
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="goal-overlap merged">
      <p>
        “{other.title}” merged and changed {counted(changed, "file")} this goal also changes. Bring{" "}
        {base} into this goal before merging it.
      </p>
      {conflicts.length > 0 ? (
        <div className="goal-overlap-actions">
          <span>The last merge check found Git conflicts in {named(conflicts)}.</span>
          {!epic.resolving && (
            <button disabled={busy} onClick={() => void resolve()}>
              {busy && <Spinner size={11} />}
              Have a worker resolve it
            </button>
          )}
        </div>
      ) : (
        <p className="goal-overlap-hint">
          Work goes on meanwhile. If the update conflicts, choose Have a worker resolve it.
        </p>
      )}
    </div>
  );
}
