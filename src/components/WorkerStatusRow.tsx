import { useEffect, useState } from "react";
import { ArrowRight, FolderTree, Pencil, Play } from "lucide-react";
import type { WorkItem } from "../shared";
import {
  agoLabel,
  deriveWorkerStatus,
  type WorkerStatus,
} from "../worker-status";

/** A clock that ticks fast only while a countdown is on screen. */
function useNow(fast: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), fast ? 1000 : 15000);
    return () => clearInterval(timer);
  }, [fast]);
  return now;
}

/** Last event, how long ago, and what happens next, with a way straight to the result. */
export function WorkerStatusRow({
  task,
  waitingForInput,
  open,
}: {
  task: WorkItem;
  waitingForInput: boolean;
  open: (tab: NonNullable<WorkerStatus["open"]>["tab"]) => void;
}) {
  const now = useNow(!!task.run.reconnect?.nextAt);
  const status = deriveWorkerStatus(task, now, { waitingForInput });
  if (!status) return null;
  const ago = agoLabel(status.at, now);
  return (
    <div
      className={"worker-status-row tone-" + status.tone}
      role="status"
      aria-label="Worker status"
    >
      <div className="worker-status-line">
        <strong>{status.event}</strong>
        {ago && <span className="worker-status-ago">{ago}</span>}
      </div>
      <div className="worker-status-next">
        <span>{status.next}</span>
        {status.open && (
          <button
            type="button"
            className="text-button"
            onClick={() => open(status.open!.tab)}
          >
            {status.open.label}
            <ArrowRight size={12} />
          </button>
        )}
      </div>
    </div>
  );
}

const parsePaths = (text: string) =>
  text
    .split("\n")
    .map((path) => path.trim())
    .filter(Boolean);

/**
 * The paths this task may edit, next to the button that runs it. A stopped worker
 * can have them changed and carry on in one step: its edits stay, and the same
 * provider session continues where the provider allows it.
 */
export function TaskScope({
  task,
  active,
  canResume,
  save,
  resume,
}: {
  task: WorkItem;
  active: boolean;
  canResume: boolean;
  save: (paths: string[]) => Promise<void>;
  resume: () => Promise<void>;
}) {
  const paths = task.scope ?? [];
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(paths.join("\n"));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!editing) setText(paths.join("\n"));
  }, [task.id, paths.join("\n"), editing]);
  const resuming = !active && !!task.run.workspace;
  const commit = async (andResume: boolean) => {
    setBusy(true);
    try {
      const next = parsePaths(text);
      if (next.join("\n") !== paths.join("\n")) await save(next);
      setEditing(false);
      if (andResume) await resume();
    } catch {
      // The caller reports the failure; the edit stays open so nothing typed is lost.
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="task-scope" aria-label="Files this task may edit">
      <div className="task-scope-head">
        <FolderTree size={12} />
        <span>Editable paths</span>
        {!active && !editing && (
          <button
            type="button"
            className="text-button"
            onClick={() => setEditing(true)}
          >
            <Pencil size={11} />
            Edit scope
          </button>
        )}
      </div>
      {editing ? (
        <>
          <textarea
            aria-label="Editable paths, one per line"
            value={text}
            autoFocus
            placeholder={"README.md\nsrc/release/"}
            onChange={(event) => setText(event.target.value)}
          />
          <small>One file or folder per line.</small>
          <div className="task-scope-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => {
                setText(paths.join("\n"));
                setEditing(false);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void commit(false)}
            >
              Save scope
            </button>
            {resuming && (
              <button
                type="button"
                className="button"
                disabled={busy || !canResume}
                title="Keeps the worker’s edits and continues the same session where the provider allows it"
                onClick={() => void commit(true)}
              >
                <Play size={11} />
                Edit scope and resume
              </button>
            )}
          </div>
        </>
      ) : paths.length ? (
        <ul>
          {paths.map((path) => (
            <li key={path}>
              <code>{path}</code>
            </li>
          ))}
        </ul>
      ) : (
        <p>No paths set. Add the files this task is meant to change.</p>
      )}
      {active && <small>Stop the worker to change its scope.</small>}
    </div>
  );
}
