import type { Epic, Project } from "./shared";

/**
 * What a person reads about a goal's work reaching the team: whether it is pushed when
 * tasks finish, how the last push stands, and the files both sides changed as a whole.
 */

/** How the goal's branch stands for the team, as a status. */
export function publishingLine(
  project: Pick<Project, "publishAtFinish">,
  publishing: Epic["publishing"],
): string {
  if (!project.publishAtFinish) return "Pushes only when you click";
  const waiting = "Pushes when a task finishes";
  if (!publishing) return waiting;
  if (publishing.state !== "published") return publishing.reason ?? waiting;
  const pushed = publishing.built ? "Pushed · built and tested" : "Pushed · not built first";
  return publishing.reason ? `${pushed}. ${publishing.reason}` : pushed;
}

type TeamFileChoice = NonNullable<NonNullable<Epic["resolving"]>["choices"]>[number];

/** What each side did with a file, and what keeping either side does: the buttons' tooltips. */
export function fileChoice(choice: TeamFileChoice): { line: string; mine: string; theirs: string } {
  if (choice.mine === "changed" && choice.theirs === "deleted")
    return {
      line: "You edited it, your team deleted it",
      mine: "Keeps the file",
      theirs: "Deletes the file",
    };
  if (choice.mine === "deleted" && choice.theirs === "changed")
    return {
      line: "You deleted it, your team edited it",
      mine: "Keeps it deleted",
      theirs: "Brings their version back",
    };
  return {
    line: "You and your team both replaced it",
    mine: "Keeps your version",
    theirs: "Keeps their version",
  };
}

/** What one side did with a file both sides changed, as Git's history tells it. */
export interface FileSideFacts {
  did: "changed" | "deleted";
  /** The last commit on that side that touched the file. */
  subject?: string;
  author?: string;
}

/** A side's change in a line, when no model has described it. */
export function sideLine(side: FileSideFacts, whose: "mine" | "theirs"): string {
  const did = side.did === "deleted" ? "Deleted" : "Changed";
  const who = whose === "theirs" && side.author ? ` by ${side.author}` : "";
  const where = side.subject ? ` in “${side.subject}”` : "";
  return `${did}${who}${where}`;
}

/** Help with picking a version of one file. */
export interface FileAdvice {
  file: string;
  /** What this computer's side did with it. */
  mine: string;
  /** What the team's side did with it. */
  theirs: string;
  /** The version that loses less work, when a model could tell. */
  suggest?: "mine" | "theirs";
  /** What picking it means. */
  why?: string;
  /** Both versions of an image, as addresses a page can show. */
  pictures?: { mine?: string; theirs?: string };
  /**
   * Work the suggested pick drops that is still needed: what a worker then does about it,
   * as the end of "A worker then …", and the task whose worker it is.
   */
  redo?: { what: string; by?: string };
}

export interface TeamFileAdvice {
  files: FileAdvice[];
  /** The model that read both sides, when one did. */
  model?: string;
}

export const sideButton = { mine: "Keep mine", theirs: "Take theirs" } as const;

/**
 * The suggestion for a file, as its row shows it: the button to press, what pressing it
 * means and, when it drops work that is still needed, who redoes that.
 */
export function suggestionOf(
  told: FileAdvice | undefined,
): { side: "mine" | "theirs"; button: string; why: string; redo?: string } | undefined {
  if (!told?.suggest) return undefined;
  return {
    side: told.suggest,
    button: sideButton[told.suggest],
    why: told.why ?? "",
    ...(told.redo ? { redo: `${told.redo.by ?? "A worker"} then ${told.redo.what}.` } : {}),
  };
}

type Redo = NonNullable<NonNullable<Epic["resolving"]>["redo"]>[number];

/** The change being redone: the one made by the side whose version was not kept. */
function redone(redo: readonly Redo[]): string {
  const whose = redo.every((item) => item.kept === "theirs")
    ? "your "
    : redo.every((item) => item.kept === "mine")
      ? "your team's "
      : "";
  const files = redo.map((item) => item.file).join(", ");
  return `${whose}${redo.length > 1 ? "changes" : "change"} to ${files}`;
}

/** The same as a lane status. */
export function redoStatus(redo: readonly Redo[]): string {
  if (redo.every((item) => item.kept === "theirs")) return "Redoing your change";
  if (redo.every((item) => item.kept === "mine")) return "Redoing your team's change";
  return "Redoing changes";
}

/** A worker is redoing, in the version that was kept, what the other side had changed. */
export const redoingLine = (worker: string, redo: readonly Redo[]) =>
  `${worker} is redoing ${redone(redo)}.`;

/** The same, while no worker is on it. */
export function redoWaitingLine(redo: readonly Redo[]): string {
  const what = redone(redo);
  return `${what[0].toUpperCase()}${what.slice(1)} still ${redo.length > 1 ? "need" : "needs"} redoing.`;
}
