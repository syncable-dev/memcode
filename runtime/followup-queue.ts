import type { Message, WorkItem } from "../src/shared";
import type { QueueFailure } from "../src/queue-failure";

/** Only explicit Send creates automatic continuation authority. */
export function enqueueFollowup(
  task: WorkItem,
  messageId: string,
  order: number,
) {
  const message = task.messages.find((message) => message.id === messageId);
  if (!message || message.role !== "user")
    throw Error("Only a user follow-up in this card can be queued.");
  if (message.promptedAt)
    throw Error("This follow-up was already included in a worker brief.");
  message.followupState = "queued";
  message.queuedAt ??= new Date().toISOString();
  message.queueOrder ??= order;
}

export function queuedFollowups(task: WorkItem): Message[] {
  return task.messages.filter(
    (message) =>
      message.role === "user" &&
      message.followupState === "queued" &&
      !message.promptedAt,
  );
}

/** The edit/cancel window closes atomically when a brief snapshot is claimed. */
export function editableFollowup(task: WorkItem, messageId: string) {
  const message = task.messages.find(
    (message) => message.id === messageId && message.role === "user",
  );
  if (!message || !["queued", "paused"].includes(message.followupState ?? ""))
    throw Error("This follow-up is no longer waiting in the queue.");
  if (message.promptedAt || message.pickedUpAt)
    throw Error(
      "The worker already picked up this follow-up. Send a new follow-up instead.",
    );
  return message;
}

export function settleFollowupQueue(
  task: WorkItem,
  state: "paused" | "cancelled",
  /** Why the queue stopped, kept on each paused follow-up for the person to read. */
  failure?: QueueFailure,
): boolean {
  const pending = queuedFollowups(task);
  for (const message of pending) {
    message.followupState = state;
    if (state === "paused" && failure) message.queueFailure = failure;
  }
  return pending.length > 0;
}

/** "Retry this step": a paused follow-up goes back in the queue with its text and edits intact. */
export function retryPausedFollowup(task: WorkItem, messageId: string) {
  const message = task.messages.find(
    (message) => message.id === messageId && message.role === "user",
  );
  if (!message || message.followupState !== "paused")
    throw Error("This follow-up is not paused.");
  if (message.promptedAt)
    throw Error("This follow-up was already included in a worker brief.");
  message.followupState = "queued";
  message.queuedAt = new Date().toISOString();
  delete message.queueFailure;
  delete message.deliveryError;
}
