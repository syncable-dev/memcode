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
