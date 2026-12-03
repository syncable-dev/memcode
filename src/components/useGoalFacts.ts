import { useEffect } from "react";
import type { Epic, Project } from "../shared";

/**
 * Keeps what a goal's status says true. When a goal is marked to bring its base in, Git
 * is read again: a goal that has the base already loses the mark. With `askGitHub`, GitHub
 * is asked about the pull requests due a look too (one merged or conflicting there since,
 * a merge commit not known yet). Once when the view opens, and when the marks change.
 */
export function useGoalFacts(
  project: Pick<Project, "id" | "path" | "example">,
  goals: readonly Pick<Epic, "id" | "updateNeeded" | "closedAt">[],
  askGitHub = false,
) {
  const local = !!project.path && !project.example;
  const marked = goals
    .filter((goal) => goal.updateNeeded && !goal.closedAt)
    .map((goal) => goal.id)
    .join(",");
  useEffect(() => {
    if (local && marked) void window.memcode.goalStandings(project.id, true).catch(() => undefined);
  }, [project.id, local, marked]);
  useEffect(() => {
    if (local && askGitHub)
      void window.memcode.checkGoalPullRequests(project.id, false).catch(() => undefined);
  }, [project.id, local, askGitHub]);
}
