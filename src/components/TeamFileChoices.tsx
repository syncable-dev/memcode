import type { Epic } from "../shared";
import { plural } from "../pull-request";
import { fileChoice } from "../team-work";
import { useBusy } from "./useBusy";

/**
 * Files you and your team disagree about as a whole: one of you deleted or replaced it,
 * so there is nothing inside for a worker to combine. You say which version goes on.
 */
export function TeamFileChoices({ goal, notify }: { goal: Epic; notify: (message: string) => void }) {
  const [busy, act] = useBusy(notify);
  const choices = goal.resolving?.choices ?? [];
  if (!choices.length) return null;
  const choose = (file: string, side: "mine" | "theirs") =>
    act(async () => {
      const result = await window.memcode.chooseTeamFile(goal.id, file, side);
      if (result.merged) notify("Merged. Pushing it to your team.");
      else if (result.asked) notify(`${result.asked} is merging the rest.`);
    });
  return (
    <section className="acceptance-choices" aria-label="Files to choose a version of">
      <p>
        <strong>{plural(choices.length, "file")} changed on both sides.</strong>{" "}
        {choices.length === 1 ? "Pick a version." : "Pick a version of each."}
      </p>
      <ul>
        {choices.map((choice) => {
          const about = fileChoice(choice);
          return (
            <li key={choice.file}>
              <div>
                <code>{choice.file}</code>
                <small>{about.line}</small>
              </div>
              <div>
                <button
                  className="button secondary"
                  disabled={busy}
                  title={about.mine}
                  onClick={() => void choose(choice.file, "mine")}
                >
                  Keep mine
                </button>
                <button
                  className="button secondary"
                  disabled={busy}
                  title={about.theirs}
                  onClick={() => void choose(choice.file, "theirs")}
                >
                  Take theirs
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      <button
        className="text-button"
        disabled={busy}
        title="Takes your team's changes out again. They come back when the next task finishes."
        onClick={() => void act(() => window.memcode.undoGoalUpdate(goal.id))}
      >
        Decide later
      </button>
    </section>
  );
}
