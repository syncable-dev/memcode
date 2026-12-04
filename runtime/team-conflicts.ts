import { join } from "node:path";
import { git } from "./local";

/**
 * Conflicts a worker can't reconcile: a file one side deleted and the other changed, or
 * a file that isn't text and that both replaced. There is nothing inside the file to
 * edit, so a person says which version goes on.
 */

/** What a side did with the file. */
export type FileSide = "changed" | "deleted";

export interface WholeFileChoice {
  /** By its path in the project. */
  file: string;
  /** This computer's side of the merge. */
  mine: FileSide;
  /** The team's side. */
  theirs: FileSide;
}

const literal = (path: string) => `:(literal)${path}`;
const ours = "2";
const theirs = "3";

/** Which sides of the merge still have each unmerged file, from Git's index. */
async function sidesInIndex(cwd: string, files: string[]): Promise<Map<string, Set<string>>> {
  const listed = await git(cwd, ["ls-files", "-u", "-z", "--", ...files.map(literal)]);
  const sides = new Map<string, Set<string>>();
  for (const entry of listed.split("\0").filter(Boolean)) {
    const [meta, path] = entry.split("\t");
    const stage = meta.split(" ")[2];
    sides.set(path, (sides.get(path) ?? new Set()).add(stage));
  }
  return sides;
}

/**
 * Of a merge's conflicting files, the ones that need a person. `hasMarkers` says whether
 * a file holds both sides between conflict markers, which a worker can edit.
 */
export async function wholeFileConflicts(
  cwd: string,
  files: string[],
  hasMarkers: (path: string) => Promise<boolean>,
): Promise<WholeFileChoice[]> {
  if (!files.length) return [];
  const sides = await sidesInIndex(cwd, files);
  const choices: WholeFileChoice[] = [];
  for (const file of files) {
    const present = sides.get(file) ?? new Set<string>();
    const choice: WholeFileChoice = {
      file,
      mine: present.has(ours) ? "changed" : "deleted",
      theirs: present.has(theirs) ? "changed" : "deleted",
    };
    const bothHaveIt = choice.mine === "changed" && choice.theirs === "changed";
    if (!bothHaveIt || !(await hasMarkers(join(cwd, file)))) choices.push(choice);
  }
  return choices;
}

/** Settles one such file in the merge: this computer's version, or the team's. */
export async function keepSide(
  cwd: string,
  choice: WholeFileChoice,
  side: "mine" | "theirs",
): Promise<void> {
  const path = literal(choice.file);
  if (choice[side] === "deleted") {
    await git(cwd, ["rm", "-q", "-f", "--ignore-unmatch", "--", path]);
    return;
  }
  await git(cwd, ["checkout", side === "mine" ? "--ours" : "--theirs", "--", path]);
  await git(cwd, ["add", "--", path]);
}
