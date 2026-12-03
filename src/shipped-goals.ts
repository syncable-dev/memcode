import type { Epic } from "./shared";

/** Kept for a reason that leaves nothing to tidy up: the goal had no folder of its own. */
export const NO_CHECKOUT = "This goal has no checkout of its own.";
/** Kept because the goal worked in the project folder itself, which stays. */
export const PROJECT_FOLDER =
  "This goal worked in your project folder, which MemCode never removes.";
/** A file in the goal's folder was open somewhere (Windows refuses to move it then). */
export const FILE_IN_USE =
  "A file in this goal's checkout was in use, so MemCode couldn't move its task records yet.";

const NOTHING_TO_TIDY = [NO_CHECKOUT, PROJECT_FOLDER];
/** How an earlier MemCode recorded a refused move: the system's own error. */
const SYSTEM_ERROR = /\b(?:EPERM|EBUSY|EACCES|ENOTEMPTY|EEXIST)\b|operation not permitted/i;

export interface PendingCleanup {
  /** One plain sentence. */
  reason: string;
  /** The raw error, shown only under Details. */
  detail?: string;
}

/**
 * A shipped branch whose folder MemCode still has to tidy up, said plainly: it belongs on
 * that goal's card, beside its merged pull request. Its merge stands either way.
 */
export function pendingCleanup(
  goal: Pick<Epic, "checkoutKept" | "cleanupPending">,
): PendingCleanup | undefined {
  if (goal.cleanupPending)
    return {
      reason: goal.cleanupPending.reason,
      ...(goal.cleanupPending.detail ? { detail: goal.cleanupPending.detail } : {}),
    };
  const kept = goal.checkoutKept;
  if (!kept || NOTHING_TO_TIDY.includes(kept)) return undefined;
  // Written before cleanups could be retried: the reason may be the error itself.
  return SYSTEM_ERROR.test(kept) ? { reason: FILE_IN_USE, detail: kept } : { reason: kept };
}
