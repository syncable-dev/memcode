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
  mergeAbout,
  parseCommandLine,
  proposedMergeRow,
  reviewAbout,
  reviewRow,
  type FixCandidate,
  type PrCheckKind,
  type PrCheckRow,
  type PrChecksView,
  type PrFinding,
  type PrFixesResult,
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
    <p className="pr-notice pr-stale" title={problem}>
      Couldn't check for new commits. These are the last results.
      <button type="button" disabled={checks.loading} onClick={() => checks.run()}>
        Try again
      </button>
    </p>
  );
}

/** The Code review step: the review of the whole pull request, and its findings. */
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
  const review = checks.review;
  const fixes = useFixes(checks, epicId, notify);
  return (
    <section className="pr-checks" aria-label="Code review of the whole pull request">
      <StaleNotice checks={checks} />
      <CheckRow
        title="Whole pull request"
        row={reviewRow(review, problem)}
        busy={checks.loading}
        onRun={() => checks.run("review")}
        about={review && review.state !== "running" ? reviewAbout(review, base) : []}
        actions={
          fixes.fixable.length > 1 && (
            <button
              className="button secondary small"
              disabled={!!fixes.sending}
              onClick={() => void fixes.send(fixes.fixable, "all")}
            >
              {fixes.sending === "all" && <Spinner size={11} />}
              Fix all
            </button>
          )
        }
      >
        {review?.state === "found" && (
          <ul className="pr-findings">
            {review.findings.map((finding) => (
              <FindingItem
                key={finding.id}
                finding={finding}
                fix={review.fixes?.[finding.id]}
                fixes={fixes}
                tasks={checks.tasks}
                openTask={openTask}
              />
            ))}
          </ul>
        )}
      </CheckRow>
    </section>
  );
}

type Fixes = ReturnType<typeof useFixes>;

/**
 * Who fixes each finding, and sending them there. The task's own worker when it ran on
 * this computer; a new task here when the goal's code is pushed; else the teammate whose
 * worker has it is asked.
 */
function useFixes(checks: MergeChecks, epicId: string, notify: (message: string) => void) {
  const [sending, setSending] = useState<string>();
  const review = checks.review;
  const targetOf = (finding: PrFinding) => fixTarget(finding, checks.tasks);
  // Until the checks have been read once, whether a new task can fix it isn't known.
  const wayOf = (finding: PrFinding) =>
    checks.view ? fixWay(targetOf(finding), !!checks.view.canFixHere) : undefined;
  const open =
    review?.state === "found"
      ? review.findings.filter((finding) => !review.fixes?.[finding.id])
      : [];
  const fixable = open.filter((finding) => ["worker", "new-task"].includes(wayOf(finding) ?? ""));
  /** A finding with no task named goes to a new task on this computer. */
  const send = async (which: PrFinding[], key: string) => {
    setSending(key);
    try {
      const result = await window.memcode.requestPullRequestFixes(
        epicId,
        which.map((finding) => ({
          findingId: finding.id,
          ...(wayOf(finding) === "new-task" ? {} : { taskId: targetOf(finding)!.id }),
        })),
      );
      notify(sentMessage(result));
    } catch (failure) {
      notify((failure as Error).message);
    }
    setSending(undefined);
  };
  return { sending, targetOf, wayOf, fixable, send, settled: !!checks.view };
}

function sentMessage({ sent }: PrFixesResult): string {
  const held = sent.find((item) => item.notStarted);
  if (held) return `${held.identifier} didn't start: ${held.notStarted}`;
  const names = sent.map((item) => item.identifier).join(" and ");
  return `${names} ${sent.length === 1 ? "is" : "are"} fixing it.`;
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

/** One check: what it is, how it stands, its action, and how it was run for whoever asks. */
function CheckRow({
  title,
  row,
  busy,
  onRun,
  runLabel,
  actions,
  about = [],
  children,
}: {
  title: string;
  row: PrCheckRow;
  busy: boolean;
  onRun: () => void;
  runLabel?: string;
  actions?: ReactNode;
  about?: string[];
  children?: ReactNode;
}) {
  const running = row.state === "running";
  return (
    <div className={"pr-check " + row.state}>
      <div className="pr-check-head">
        {running ? <Spinner size={13} /> : <StateIcon state={row.state} />}
        <strong>{title}</strong>
        <span className={"pr-chip " + chipTone[row.state]}>{row.label}</span>
        {actions}
        {!running && (
          <button className="pr-check-run" disabled={busy} onClick={onRun}>
            <RotateCw size={11} />
            {runLabel ?? (row.state === "unavailable" ? "Retry" : "Run again")}
          </button>
        )}
      </div>
      {row.detail && <p className="pr-check-detail">{row.detail}</p>}
      {children}
      {about.length > 0 && (
        <details className="pr-check-about">
          <summary>Details</summary>
          {about.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </details>
      )}
    </div>
  );
}

const fixWords = {
  fixing: (name: string) => `${name} is fixing it`,
  fixed: (name: string) => `Fixed in ${name}`,
  sent: (name: string) => `Waiting for ${name}`,
};

/** What a click on the finding's button does, for its tooltip. */
function fixHint(way: NonNullable<ReturnType<typeof fixWay>>, target?: FixCandidate): string {
  if (way === "new-task") return "A new task on this computer fixes it, in the same pull request.";
  if (way === "ask") return `${target?.elsewhere}'s worker fixes it, once they allow it.`;
  return `${target?.identifier}'s worker fixes it.`;
}

function FindingItem({
  finding,
  fix,
  fixes,
  tasks,
  openTask,
}: {
  finding: PrFinding;
  /** Set once it was sent to a worker. */
  fix?: { taskId: string; at: string };
  fixes: Fixes;
  tasks: FixCandidate[];
  openTask?: (taskId: string) => void;
}) {
  const where = finding.path
    ? `${finding.path}${finding.line ? `:${finding.line}` : ""}`
    : "Whole pull request";
  const target = fixes.targetOf(finding);
  const way = fixes.wayOf(finding);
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
            {fixWords[standing](fixer?.identifier ?? "a task")}
          </button>
        ) : way ? (
          <button
            className="button secondary small"
            disabled={!!fixes.sending}
            title={fixHint(way, target)}
            onClick={() => void fixes.send([finding], finding.id)}
          >
            {fixes.sending === finding.id && <Spinner size={11} />}
            {way === "ask" ? `Ask ${target!.elsewhere}` : "Fix"}
          </button>
        ) : (
          fixes.settled && <small>Its worker is on another computer</small>
        )}
      </div>
    </li>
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
        title="Build and tests"
        row={proposedMergeRow(built, base, problem)}
        busy={checks.loading}
        onRun={() => checks.run("merge")}
        about={built && built.state !== "running" ? mergeAbout(built, base) : []}
      >
        <MergeResult built={built} base={base} />
        <BuildCommand
          command={checks.command}
          projectId={projectId}
          running={built?.state === "running"}
          notify={notify}
          onSaved={() => checks.run("merge")}
        />
      </CheckRow>
      <CheckRow
        title="GitHub"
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

/** What the person acts on: the files that conflict, and what a failed build printed. */
function MergeResult({ built, base }: { built?: ProposedMergeResult; base: string }) {
  if (!built || built.state === "running") return null;
  const conflicts = built.conflicts ?? [];
  return (
    <>
      {conflicts.length > 0 && (
        <p className="pr-check-detail">
          Conflicts with {base} in{" "}
          {conflicts.slice(0, 10).map((file, index) => (
            <span key={file}>
              {index ? ", " : ""}
              <code>{file}</code>
            </span>
          ))}
          {conflicts.length > 10 ? ` and ${conflicts.length - 10} more` : ""}.
        </p>
      )}
      {built.output && (
        <details>
          <summary>Output</summary>
          <pre className="pr-check-output">{built.output}</pre>
        </details>
      )}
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
          Command: <code>{saved}</code>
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
      <span>Build and test command. Runs on the merged code, up to {buildTimeoutMinutes} minutes.</span>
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
