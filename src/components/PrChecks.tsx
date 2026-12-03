import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowRight,
  CircleCheck,
  CircleDashed,
  CircleExclamationPoint,
  CircleX,
  RotateCw,
} from "lucide-react";
import { currentPullRequest } from "../goal-work";
import {
  buildTimeoutMinutes,
  formatCommand,
  gitHubRow,
  parseCommandLine,
  plural,
  proposedMergeRow,
  reviewRow,
  shortSha,
  type PrCheckKind,
  type PrCheckRow,
  type PrChecksView,
  type PrFinding,
  type PrReviewResult,
  type PrTaskOption,
  type ProposedMergeResult,
  type PullRequestStatus,
} from "../pull-request";
import { Spinner } from "./UI";
import "../styles-pr-checks.css";

export interface MergeChecks {
  view?: PrChecksView;
  /** Why the checks could not be asked for at all. */
  error?: string;
  review?: PrReviewResult;
  proposedMerge?: ProposedMergeResult;
  command?: string[];
  loading: boolean;
  run: (rerun?: PrCheckKind) => void;
}

/** Starts the checks when the sheet opens, then follows them as they finish. */
export function useMergeChecks(
  epicId: string,
  enabled: boolean,
): MergeChecks {
  const [view, setView] = useState<PrChecksView>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [live, setLive] =
    useState<Pick<MergeChecks, "review" | "proposedMerge" | "command">>();
  const latest = useRef(0);
  const run = useCallback(
    (rerun?: PrCheckKind) => {
      const ask = ++latest.current;
      setLoading(true);
      window.memcode.mergeChecks(epicId, rerun).then(
        (next) => {
          if (ask !== latest.current) return;
          setView(next);
          setError(undefined);
          setLoading(false);
        },
        (failure: Error) => {
          if (ask !== latest.current) return;
          setError(failure.message);
          setLoading(false);
        },
      );
    },
    [epicId],
  );
  useEffect(() => {
    if (enabled) run();
  }, [enabled, run]);
  useEffect(
    () =>
      window.memcode.onState((state) => {
        const epic = state.epics.find((item) => item.id === epicId);
        if (!epic) return;
        const record = currentPullRequest(state.pullRequests, epic);
        const project = state.projects.find((item) => item.id === epic.projectId);
        setLive({
          review: record?.review,
          proposedMerge: record?.proposedMerge,
          command: project?.buildAndTestCommand,
        });
      }),
    [epicId],
  );
  return {
    view,
    error,
    loading,
    run,
    review: live ? live.review : view?.review,
    proposedMerge: live ? live.proposedMerge : view?.proposedMerge,
    command: live ? live.command : view?.command,
  };
}

/** Memtrace's whole-PR review, the build of the proposed merge, and GitHub's status. */
export function PrChecksSection({
  checks,
  epicId,
  projectId,
  base,
  status,
  refresh,
  notify,
}: {
  checks: MergeChecks;
  epicId: string;
  projectId: string;
  base: string;
  status?: PullRequestStatus;
  refresh: () => void;
  notify: (message: string) => void;
}) {
  const { view, review, proposedMerge: built } = checks;
  const problem = checks.error ?? view?.error;
  const busy = checks.loading;
  return (
    <section className="pr-checks" aria-label="Checks before merge">
      <header>
        <strong>Before you merge</strong>
        {view?.headSha && view.targetSha && (
          <span>
            PR {shortSha(view.headSha)} · {base} {shortSha(view.targetSha)}
          </span>
        )}
      </header>
      {problem && (review || built) && (
        <p className="pr-notice">
          Couldn't read the pull request's latest commits: {problem} The results
          below may be older.
        </p>
      )}
      <CheckRow
        title="Memtrace PR review"
        row={reviewRow(review, problem)}
        busy={busy}
        onRun={() => checks.run("review")}
      >
        <ReviewDetails
          review={review}
          base={base}
          tasks={view?.tasks ?? []}
          epicId={epicId}
          notify={notify}
        />
      </CheckRow>
      <CheckRow
        title="Build and tests on the proposed merge"
        row={proposedMergeRow(built, base, problem)}
        busy={busy}
        onRun={() => checks.run("merge")}
      >
        <MergeDetails built={built} base={base} />
        <BuildCommand
          command={checks.command}
          projectId={projectId}
          running={built?.state === "running"}
          notify={notify}
          onSaved={() => checks.run("merge")}
        />
      </CheckRow>
      <CheckRow
        title="GitHub merge status"
        row={gitHubRow(status)}
        busy={busy}
        runLabel="Refresh"
        onRun={refresh}
      >
        {status && (
          <div className="pr-status">
            <span className={"pr-chip " + status.review}>{reviewLabels[status.review]}</span>
            <span className={"pr-chip " + status.checks}>{checkLabels[status.checks]}</span>
            {status.mergeMethod && (
              <span className="pr-chip">Merges with {status.mergeMethod}</span>
            )}
          </div>
        )}
      </CheckRow>
    </section>
  );
}

const reviewLabels: Record<PullRequestStatus["review"], string> = {
  approved: "Approved",
  "changes-requested": "Changes requested",
  "review-required": "Review required",
  "not-required": "No review required",
};
const checkLabels: Record<PullRequestStatus["checks"], string> = {
  passing: "Checks passing",
  failing: "Checks failing",
  pending: "Checks running",
  none: "No checks",
};

function CheckRow({
  title,
  row,
  busy,
  onRun,
  runLabel,
  children,
}: {
  title: string;
  row: PrCheckRow;
  busy: boolean;
  onRun: () => void;
  runLabel?: string;
  children?: ReactNode;
}) {
  const running = row.state === "running";
  return (
    <div className={"pr-check " + row.state}>
      <div className="pr-check-head">
        {running ? <Spinner size={13} /> : <StateIcon state={row.state} />}
        <strong>{title}</strong>
        <span className={"pr-chip " + chipTone[row.state]}>{row.label}</span>
        {!running && (
          <button disabled={busy} onClick={onRun}>
            <RotateCw size={11} />
            {runLabel ?? (row.state === "unavailable" ? "Retry" : "Run again")}
          </button>
        )}
      </div>
      {row.detail && <p className="pr-check-detail">{row.detail}</p>}
      {children}
    </div>
  );
}

const chipTone: Record<PrCheckRow["state"], string> = {
  running: "pending",
  passed: "passing",
  found: "found",
  failed: "failing",
  unavailable: "",
};

function StateIcon({ state }: { state: PrCheckRow["state"] }) {
  if (state === "passed") return <CircleCheck size={14} />;
  if (state === "found") return <CircleExclamationPoint size={14} />;
  if (state === "failed") return <CircleX size={14} />;
  return <CircleDashed size={14} />;
}

function ReviewDetails({
  review,
  base,
  tasks,
  epicId,
  notify,
}: {
  review?: PrReviewResult;
  base: string;
  tasks: PrTaskOption[];
  epicId: string;
  notify: (message: string) => void;
}) {
  /** Selected findings, each with the task it goes to ("" until one is picked). */
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const findings = review?.state === "found" ? review.findings : [];
  useEffect(() => {
    // A new review has new findings; a selection only stands for the ones still there.
    setChosen((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) => findings.some((item) => item.id === id)),
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review?.finishedAt]);
  if (!review || review.state === "running" || review.state === "unavailable")
    return null;
  const name = (taskId: string) =>
    tasks.find((task) => task.id === taskId)?.identifier ?? "a task";
  const selected = Object.entries(chosen);
  const ready = selected.length > 0 && selected.every(([, taskId]) => !!taskId);
  const send = async () => {
    setSending(true);
    try {
      const result = await window.memcode.requestPullRequestFixes(
        epicId,
        selected.map(([findingId, taskId]) => ({ findingId, taskId })),
      );
      setChosen({});
      notify(
        `Sent to ${result.sent.map((item) => item.identifier).join(" and ")}. The next push to the pull request is reviewed again.`,
      );
    } catch (failure) {
      notify((failure as Error).message);
    }
    setSending(false);
  };
  return (
    <>
      <p className="pr-check-detail">
        Reviewed {shortSha(review.headSha)} against {base} at{" "}
        {shortSha(review.baseSha)}. Medium severity and above.
      </p>
      {review.notes?.map((note) => (
        <p key={note} className="pr-check-detail">
          {note}
        </p>
      ))}
      {findings.length > 0 && (
        <>
          <ul className="pr-findings">
            {findings.map((finding) => (
              <FindingItem
                key={finding.id}
                finding={finding}
                tasks={tasks}
                selected={finding.id in chosen}
                taskId={chosen[finding.id] ?? ""}
                sentTo={review.fixes?.[finding.id] && name(review.fixes[finding.id].taskId)}
                onSelect={(on) =>
                  setChosen((current) => {
                    const next = { ...current };
                    if (on)
                      next[finding.id] =
                        finding.owners?.length === 1 ? finding.owners[0] : "";
                    else delete next[finding.id];
                    return next;
                  })
                }
                onTask={(taskId) =>
                  setChosen((current) => ({ ...current, [finding.id]: taskId }))
                }
              />
            ))}
          </ul>
          <div className="pr-findings-actions">
            <span>
              {selected.length
                ? ready
                  ? "Each goes to its task's worker as a follow-up."
                  : "Choose a task for each selected finding."
                : "Select findings to send them back to the task that owns the code."}
            </span>
            <button
              className="button secondary small"
              disabled={!ready || sending}
              onClick={() => void send()}
            >
              {sending && <Spinner size={11} />}
              Request fixes
              {selected.length ? ` · ${plural(selected.length, "finding")}` : ""}
              <ArrowRight size={12} />
            </button>
          </div>
        </>
      )}
    </>
  );
}

function FindingItem({
  finding,
  tasks,
  selected,
  taskId,
  sentTo,
  onSelect,
  onTask,
}: {
  finding: PrFinding;
  tasks: PrTaskOption[];
  selected: boolean;
  taskId: string;
  sentTo?: string;
  onSelect: (selected: boolean) => void;
  onTask: (taskId: string) => void;
}) {
  const owners = finding.owners ?? [];
  const options = [
    ...tasks.filter((task) => owners.includes(task.id)),
    ...tasks.filter((task) => !owners.includes(task.id)),
  ];
  const where = finding.path
    ? `${finding.path}${finding.line ? `:${finding.line}` : ""}`
    : "The whole pull request";
  return (
    <li className="pr-finding">
      <input
        type="checkbox"
        aria-label={`Select ${finding.title}`}
        checked={selected}
        onChange={(event) => onSelect(event.target.checked)}
      />
      <div>
        <strong>
          <span className={"pr-severity " + finding.severity}>{finding.severity}</span>
          {finding.title}
        </strong>
        <small>
          <code>{where}</code>
        </small>
        <small>{finding.explanation}</small>
        {finding.recommendation && <small>{finding.recommendation}</small>}
        {sentTo && <small>Sent to {sentTo}.</small>}
        {selected && (
          <label className="pr-finding-route">
            {owners.length === 1
              ? "Goes to"
              : owners.length > 1
                ? `${plural(owners.length, "task")} changed this file. Send it to`
                : "No task of this goal changed this file. Send it to"}
            <select
              value={taskId}
              onChange={(event) => onTask(event.target.value)}
            >
              {!taskId && <option value="">Choose a task</option>}
              {options.map((task) => (
                <option key={task.id} value={task.id}>
                  {task.identifier} · {task.title}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    </li>
  );
}

function MergeDetails({
  built,
  base,
}: {
  built?: ProposedMergeResult;
  base: string;
}) {
  if (!built || built.state === "running") {
    if (built?.command)
      return (
        <p className="pr-check-detail">
          Running <code>{formatCommand(built.command)}</code> on {base}{" "}
          {shortSha(built.targetSha)} with the pull request {shortSha(built.headSha)}{" "}
          merged in. It stops after {buildTimeoutMinutes} minutes.
        </p>
      );
    return null;
  }
  const tested =
    built.headSha && built.targetSha
      ? `${base} ${shortSha(built.targetSha)} with the pull request ${shortSha(built.headSha)} merged in`
      : undefined;
  return (
    <>
      {built.conflicts && built.conflicts.length > 0 && (
        <p className="pr-check-detail">
          Conflicting files: {built.conflicts.slice(0, 10).map((file, index) => (
            <span key={file}>
              {index ? ", " : ""}
              <code>{file}</code>
            </span>
          ))}
          {built.conflicts.length > 10 ? ` and ${built.conflicts.length - 10} more` : ""}.
          Bring {base} into this goal to resolve them.
        </p>
      )}
      {built.command && built.exitCode !== undefined && (
        <p className="pr-check-detail">
          Ran <code>{formatCommand(built.command)}</code> on {tested ?? "the proposed merge"}.
          {" "}
          {built.timedOut
            ? "It was stopped at the time limit."
            : `Exit code ${built.exitCode ?? "unknown"}.`}
          {built.durationMs !== undefined ? ` Took ${duration(built.durationMs)}.` : ""}
        </p>
      )}
      {!built.command && built.needsCommand && tested && (
        <p className="pr-check-detail">Git merged {tested} without conflicts.</p>
      )}
      {built.output && (
        <details>
          <summary>Output</summary>
          <pre className="pr-check-output">{built.output}</pre>
        </details>
      )}
      {built.notes?.map((note) => (
        <p key={note} className="pr-check-detail">
          {note}
        </p>
      ))}
    </>
  );
}

/** The project's build and test command, set here, empty by default. */
function BuildCommand({
  command,
  projectId,
  running,
  notify,
  onSaved,
}: {
  command?: string[];
  projectId: string;
  running: boolean;
  notify: (message: string) => void;
  onSaved: () => void;
}) {
  const saved = command?.length ? formatCommand(command) : "";
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(saved);
  const [saving, setSaving] = useState(false);
  useEffect(() => setText(saved), [saved]);
  const parsed = parseCommandLine(text);
  if (saved && !editing)
    return (
      <div className="pr-command">
        <div>
          Build and test command: <code>{saved}</code>
          <button className="pr-link" disabled={running} onClick={() => setEditing(true)}>
            Change
          </button>
        </div>
      </div>
    );
  const save = async () => {
    setSaving(true);
    try {
      const argv = await window.memcode.setBuildCommand(projectId, text);
      setEditing(false);
      if (argv.length) onSaved();
      else notify("The build and test command is cleared.");
    } catch (failure) {
      notify((failure as Error).message);
    }
    setSaving(false);
  };
  return (
    <label className="pr-command">
      <span>
        Build and test command for this project. It runs on the proposed merge,
        without a shell, for up to {buildTimeoutMinutes} minutes.
      </span>
      <div>
        <input
          value={text}
          placeholder="npm test"
          spellCheck={false}
          aria-label="Build and test command"
          onChange={(event) => setText(event.target.value)}
        />
        <button
          className="button secondary small"
          disabled={saving || running || parsed.error !== undefined || text.trim() === saved}
          onClick={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {!text.trim() && saved ? "Clear" : "Save and run"}
        </button>
        {saved && (
          <button
            className="button secondary small"
            onClick={(event) => {
              event.preventDefault();
              setText(saved);
              setEditing(false);
            }}
          >
            Cancel
          </button>
        )}
      </div>
      {parsed.error && <span className="pr-command-error">{parsed.error}</span>}
    </label>
  );
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}
