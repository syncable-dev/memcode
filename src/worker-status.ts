import type { WorkItem } from "./shared";

/**
 * One worker row, in three parts the person can act on: the last meaningful event,
 * how long ago it was, and what happens next. Everything comes from state the
 * runtime already records; nothing here guesses at progress.
 */
export interface WorkerStatus {
  /** The last meaningful event: "Reconnecting · attempt 2". */
  event: string;
  /** When it happened. */
  at?: string;
  /** What happens next: "Next retry in 20 s". */
  next: string;
  tone: "live" | "wait" | "done" | "problem" | "quiet";
  /** A direct way to the result or the place that needs attention. */
  open?: { tab: "changes" | "review" | "conversation"; label: string };
}

export interface WorkerStatusContext {
  /** The worker is waiting for an answer from the person. */
  waitingForInput?: boolean;
}

/** "just now", "42 s ago", "3 min ago", "2 h ago". */
export function agoLabel(at: string | undefined, nowMs: number): string | undefined {
  const then = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(then)) return;
  const seconds = Math.max(0, Math.floor((nowMs - then) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

/** "Next retry in 20 s", or a plain promise when the provider gave no delay. */
export function nextRetryLabel(nextAt: string | undefined, nowMs: number): string {
  const due = nextAt ? Date.parse(nextAt) : NaN;
  if (!Number.isFinite(due)) return "Trying again automatically";
  const seconds = Math.ceil((due - nowMs) / 1000);
  if (seconds <= 0) return "Trying again now";
  if (seconds < 60) return `Next retry in ${seconds} s`;
  return `Next retry in ${Math.ceil(seconds / 60)} min`;
}

export function deriveWorkerStatus(
  task: WorkItem,
  nowMs: number,
  context: WorkerStatusContext = {},
): WorkerStatus | undefined {
  const { run } = task;
  const ended = run.finishedAt;
  switch (run.state) {
    case "preparing":
      return {
        event: run.activity?.label || "Getting the checkout ready",
        at: run.activity?.at ?? run.startedAt,
        next: "The worker starts when this is ready",
        tone: "live",
      };
    case "stopping":
      return {
        event: "Stopping",
        at: run.activity?.at,
        next: "Its edits stay in the checkout",
        tone: "wait",
      };
    case "running": {
      if (run.reconnect) {
        const { attempt, max, at, nextAt } = run.reconnect;
        return {
          event: `Reconnecting · attempt ${attempt}${max ? ` of ${max}` : ""}`,
          at,
          next: nextRetryLabel(nextAt, nowMs),
          tone: "wait",
        };
      }
      if (context.waitingForInput)
        return {
          event: "Waiting for your answer",
          at: run.activity?.at,
          next: "It carries on once you reply",
          tone: "wait",
          open: { tab: "conversation", label: "Answer now" },
        };
      const phase = run.activity?.phase;
      if (phase === "waiting_for_worker")
        return {
          event: run.activity?.label || "Waiting for another worker",
          at: run.activity?.at,
          next: "It carries on when the other worker hands the code over",
          tone: "wait",
        };
      if (phase === "finishing")
        return {
          event: "Finishing the turn",
          at: run.activity?.at,
          next: "Its changes appear for review",
          tone: "live",
        };
      return {
        event: run.activity?.label || "Working",
        at: run.activity?.at ?? run.startedAt,
        next: "Working. It reports back when it finishes",
        tone: "live",
      };
    }
    case "blocked":
      return {
        event: run.waitingOnDecision
          ? "Paused for a decision"
          : run.waitingOnCode?.length
            ? "Waiting for another worker"
            : "Needs attention",
        at: ended ?? run.activity?.at,
        next:
          run.waitingOnDecision || run.waitingOnCode?.length
            ? "It carries on by itself once that is settled"
            : "Open the conversation to see what it needs",
        tone: "wait",
        open: { tab: "conversation", label: "See what it needs" },
      };
    case "failed":
      return {
        event: "Stopped with an error",
        at: ended,
        next: "Read why, then resume or send a follow-up",
        tone: "problem",
        open: { tab: "conversation", label: "See why" },
      };
    case "stopped":
      return {
        event: "Stopped",
        at: ended,
        next: "Resume keeps its edits and continues",
        tone: "quiet",
        ...(run.workspace
          ? { open: { tab: "changes" as const, label: "Open its edits" } }
          : {}),
      };
    case "finished": {
      const evidence =
        task.evidence && task.evidence.state !== "unavailable"
          ? " · evidence ready"
          : "";
      const review = task.codeReview;
      const open = {
        tab: review ? ("review" as const) : ("changes" as const),
        label: "Open result",
      };
      if (review?.state === "running" || review?.state === "queued")
        return {
          event: `Finished${evidence}`,
          at: ended,
          next: "Review is running",
          tone: "wait",
          open,
        };
      if (review?.state === "completed")
        return {
          event: `Finished${evidence}`,
          at: ended,
          next:
            review.outcome === "changes-requested"
              ? `Review found ${review.findingCount} to fix`
              : "Reviewed",
          tone: "done",
          open,
        };
      return {
        event: `Finished${evidence}`,
        at: ended,
        next: task.stage === "review" ? "Waiting for review" : "Ready to review",
        tone: "done",
        open,
      };
    }
    default:
      return undefined;
  }
}
