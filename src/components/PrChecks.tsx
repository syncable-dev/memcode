import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  CircleCheck,
  CircleDashed,
  CircleExclamationPoint,
  CircleX,
  RotateCw,
} from "lucide-react";
import { currentPullRequest } from "../goal-work";
import {
  buildTimeoutMinutes,
  fixCandidate,
  fixStanding,
  fixTarget,
  fixWay,
  formatCommand,
  gitHubRow,
  parseCommandLine,
  plural,
  proposedMergeRow,
  reviewRow,
  shortSha,
  type FixCandidate,
  type PrCheckKind,
  type PrCheckRow,
  type PrChecksView,
  type PrFinding,
  type PrReviewResult,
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
  /** The goal's tasks, as a finding can be sent to them. */
  tasks: FixCandidate[];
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
    useState<Pick<MergeChecks, "review" | "proposedMerge" | "command" | "tasks">>();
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
          tasks: state.tasks
            .filter((task) => task.epicId === epicId && !task.example)
            .map(fixCandidate),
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
    tasks: live?.tasks ?? view?.tasks ?? [],
  };
}

function StaleNotice({ checks }: { checks: MergeChecks }) {
  const problem = checks.error ?? checks.view?.error;
  if (!problem || !(checks.review || checks.proposedMerge)) return null;
  return (
    <p className="pr-notice">
      Couldn't read the pull request's latest commits: {problem} The results below may
      be older.
    </p>
  );
}

/** The Code review step: Memtrace's review of the whole pull request, and its findings. */
export function ReviewStep({
  checks,
  epicId,
  base,
  notify,
  openTask,
}: {
  checks: MergeChecks;
  epicId: string;
  base: string;
  notify: (message: string) => void;
  openTask?: (taskId: string) => void;
}) {
  const problem = checks.error ?? checks.view?.error;
  return (
    <section className="pr-checks" aria-label="Code review of the whole pull request">
      <StaleNotice checks={checks} />
      <CheckRow
        title="Memtrace PR review"
        row={reviewRow(checks.review, problem)}
        busy={checks.loading}
        onRun={() => checks.run("review")}
      >
        <ReviewDetails
          review={checks.review}
          base={base}
          tasks={checks.tasks}
          canFixHere={!!checks.view?.canFixHere}
          settled={!!checks.view}
          epicId={epicId}
          notify={notify}
          openTask={openTask}
        />
      </CheckRow>
    </section>
  );
}

/** The Checks step: the build of the proposed merge, and what GitHub still needs. */
export function ChecksStep({
  checks,
  projectId,
  base,
  status,
  refresh,
  notify,
}: {
  checks: MergeChecks;
  projectId: string;
  base: string;
  status?: PullRequestStatus;
  refresh: () => void;
  notify: (message: string) => void;
}) {
  const built = checks.proposedMerge;
  const problem = checks.error ?? checks.view?.error;
  return (
    <section className="pr-checks" aria-label="Checks before merge">
      <StaleNotice checks={checks} />
      <CheckRow
        title="Build and tests on the proposed merge"
        row={proposedMergeRow(built, base, problem)}
        busy={checks.loading}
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
        busy={checks.loading}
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
  canFixHere,
  settled,
  epicId,
  notify,
  openTask,
}: {
  review?: PrReviewResult;
  base: string;
  tasks: FixCandidate[];
  /** A new task on this computer can fix a teammate's code: the goal's work is published. */
  canFixHere: boolean;
  /** The checks have been read once, so who can fix a finding is known. */
  settled: boolean;
  epicId: string;
  notify: (message: string) => void;
  openTask?: (taskId: string) => void;
}) {
  /** The task a finding goes to when the person picked another than the suggested one. */
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [sending, setSending] = useState<string>();
  if (!review || review.state === "running" || review.state === "unavailable")
    return null;
  const findings = review.state === "found" ? review.findings : [];
  const targetOf = (finding: PrFinding) =>
    tasks.find((task) => task.id === picked[finding.id]) ?? fixTarget(finding, tasks);
  const open = findings.filter((finding) => !review.fixes?.[finding.id]);
  const wayOf = (finding: PrFinding) => fixWay(targetOf(finding), canFixHere);
  const fixableHere = open.filter((finding) =>
    ["worker", "new-task"].includes(wayOf(finding) ?? ""),
  );
  const newTasks = fixableHere.some((finding) => wayOf(finding) === "new-task");
  /** A finding with no task named is fixed by a new task on this computer. */
  const send = async (which: PrFinding[], key: string, askOwner = false) => {
    setSending(key);
    try {
      const result = await window.memcode.requestPullRequestFixes(
        epicId,
        which.map((finding) => ({
          findingId: finding.id,
          ...(askOwner || wayOf(finding) !== "new-task"
            ? { taskId: targetOf(finding)!.id }
            : {}),
        })),
      );
      const held = result.sent.find((item) => item.notStarted);
      notify(
        held
          ? `${held.identifier} is on the board, but its worker didn't start: ${held.notStarted}`
          : `${result.sent.map((item) => item.identifier).join(" and ")} ${result.sent.length === 1 ? "is" : "are"} on it. The fix is reviewed again once it is pushed.`,
      );
    } catch (failure) {
      notify((failure as Error).message);
    }
    setSending(undefined);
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
          <div className="pr-findings-actions">
            <span>
              {!open.length
                ? "Every finding is with a worker."
                : newTasks
                  ? `${plural(open.length, "finding")} to decide. A teammate's code is fixed by a new task on this computer.`
                  : `${plural(open.length, "finding")} to decide. A fix runs in the task's own worker.`}
            </span>
            {fixableHere.length > 1 && (
              <button
                className="button secondary small"
                disabled={!!sending}
                onClick={() => void send(fixableHere, "all")}
              >
                {sending === "all" && <Spinner size={11} />}
                Fix all {fixableHere.length} here
              </button>
            )}
          </div>
          <ul className="pr-findings">
            {findings.map((finding) => (
              <FindingItem
                key={finding.id}
                finding={finding}
                tasks={tasks}
                target={targetOf(finding)}
                way={wayOf(finding)}
                shared={canFixHere}
                settled={settled}
                fix={review.fixes?.[finding.id]}
                busy={sending === finding.id}
                disabled={!!sending}
                onFix={() => void send([finding], finding.id)}
                onAsk={() => void send([finding], finding.id, true)}
                onPick={(taskId) =>
                  setPicked((current) => ({ ...current, [finding.id]: taskId }))
                }
                openTask={openTask}
              />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

const fixWords = {
  fixing: (name: string) => `${name}'s worker is fixing it`,
  fixed: (name: string, shared: boolean) =>
    shared
      ? `Fixed by ${name}. Checked again once it is shared`
      : `Fixed by ${name}. Push the update to check it`,
  sent: (name: string) => `Sent to ${name}. Waiting for its worker`,
};

const fixButton = { worker: "Fix now", "new-task": "Fix here" };

/** What a click on the finding's button does, for its tooltip. */
function fixHint(way: NonNullable<ReturnType<typeof fixWay>>, target?: FixCandidate): string {
  if (way === "new-task")
    return "Starts a worker on this computer, as a new task in this goal. Its fix goes to the same pull request.";
  if (way === "ask")
    return `Its code is on ${target?.elsewhere}'s computer. The request waits for them to allow it.`;
  return `Sends it to ${target?.identifier}'s worker, which starts on it now.`;
}

function FindingItem({
  finding,
  tasks,
  target,
  way,
  shared,
  settled,
  fix,
  busy,
  disabled,
  onFix,
  onAsk,
  onPick,
  openTask,
}: {
  finding: PrFinding;
  tasks: FixCandidate[];
  /** The task whose worker would fix it. */
  target?: FixCandidate;
  /** How the button fixes it; nothing when nobody here can. */
  way?: ReturnType<typeof fixWay>;
  /** The goal's work is pushed when a task finishes. */
  shared: boolean;
  /** Who can fix it is known: until then nothing is said about it. */
  settled: boolean;
  /** Set once it was sent to a worker. */
  fix?: { taskId: string; at: string };
  busy: boolean;
  disabled: boolean;
  onFix: () => void;
  /** Sends it to the teammate's own worker instead, which waits for them to allow it. */
  onAsk: () => void;
  onPick: (taskId: string) => void;
  openTask?: (taskId: string) => void;
}) {
  const where = finding.path
    ? `${finding.path}${finding.line ? `:${finding.line}` : ""}`
    : "The whole pull request";
  const fixer = fix && tasks.find((task) => task.id === fix.taskId);
  const standing = fix && fixStanding(fix, fixer);
  return (
    <li className={"pr-finding" + (fix ? " sent" : "")}>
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
      </div>
      <div className="pr-finding-fix">
        {fix && standing ? (
          <button
            className={"pr-fix-standing " + standing}
            disabled={!openTask}
            title="Open the task"
            onClick={() => openTask?.(fix.taskId)}
          >
            {standing === "fixing" && <Spinner size={11} />}
            {fixWords[standing](fixer?.identifier ?? "a task", shared)}
          </button>
        ) : way ? (
          <>
            <button
              className="button secondary small"
              disabled={disabled}
              title={fixHint(way, target)}
              onClick={onFix}
            >
              {busy && <Spinner size={11} />}
              {way === "ask" ? `Ask ${target!.elsewhere}` : fixButton[way]}
            </button>
            {way === "new-task" && target?.elsewhere && (
              <button
                className="pr-finding-ask"
                disabled={disabled}
                title={fixHint("ask", target)}
                onClick={onAsk}
              >
                or ask {target.elsewhere}
              </button>
            )}
            {target && (
              <label className="pr-finding-route">
                <select
                  aria-label={`Worker that fixes ${finding.title}`}
                  value={target.id}
                  onChange={(event) => onPick(event.target.value)}
                >
                  {tasks.map((task) => (
                    <option key={task.id} value={task.id}>
                      {task.identifier} · {task.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        ) : (
          settled && <small>No worker has worked on this goal here yet.</small>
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
