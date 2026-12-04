import { useEffect, useState } from "react";
import { Sparkles, Wrench } from "lucide-react";
import type { Epic } from "../shared";
import { plural } from "../pull-request";
import {
  fileChoice,
  sideButton,
  suggestionOf,
  type FileAdvice,
  type TeamFileAdvice,
} from "../team-work";
import { Spinner } from "./UI";
import { useBusy } from "./useBusy";

type Side = "mine" | "theirs";
type TeamFileChoice = NonNullable<NonNullable<Epic["resolving"]>["choices"]>[number];

/**
 * What each side did with the waiting files: what Git's history says at once, then a
 * model's reading of both versions. `since` is when the merge they wait in came in.
 */
function useFileAdvice(goalId: string, since: string | undefined) {
  const merge = since && `${goalId} ${since}`;
  const [history, setHistory] = useState<{ merge: string; advice: TeamFileAdvice }>();
  const [told, setTold] = useState<{ merge: string; advice?: TeamFileAdvice }>();
  useEffect(() => {
    if (!merge) return;
    let current = true;
    void window.memcode.teamFileAdvice(goalId, "history").then(
      (advice) => current && setHistory({ merge, advice }),
      () => undefined,
    );
    void window.memcode.teamFileAdvice(goalId, "model").then(
      (advice) => current && setTold({ merge, advice }),
      () => current && setTold({ merge }),
    );
    return () => {
      current = false;
    };
  }, [goalId, merge]);
  const ofThisMerge = <T extends { merge: string }>(known: T | undefined) =>
    known?.merge === merge ? known : undefined;
  const answered = ofThisMerge(told);
  return {
    advice: answered?.advice ?? ofThisMerge(history)?.advice,
    comparing: !!merge && !answered,
  };
}

/**
 * Files you and your team disagree about as a whole: one of you deleted or replaced it,
 * so there is nothing inside for a worker to combine. You say which version goes on,
 * with what each side did and, where a model could tell, the version to keep.
 */
export function TeamFileChoices({ goal, notify }: { goal: Epic; notify: (message: string) => void }) {
  const [busy, act] = useBusy(notify);
  const choices = goal.resolving?.choices ?? [];
  const { advice, comparing } = useFileAdvice(
    goal.id,
    choices.length ? goal.resolving?.since : undefined,
  );
  if (!choices.length) return null;
  const pick = async (file: string, side: Side, redo: boolean) => {
    const result = await window.memcode.chooseTeamFile(goal.id, file, side, redo);
    if (result.merged) notify("Merged. Pushing it to your team.");
    else if (result.redoing) notify(`${result.asked} is redoing the change.`);
    else if (result.asked) notify(`${result.asked} is merging the rest.`);
  };
  const toldAbout = (file: string) => advice?.files.find((item) => item.file === file);
  const suggested = choices.flatMap((choice) => {
    const suggestion = suggestionOf(toldAbout(choice.file));
    return suggestion
      ? [{ file: choice.file, side: suggestion.side, redo: !!suggestion.redo }]
      : [];
  });
  const takeSuggestions = () =>
    act(async () => {
      for (const { file, side, redo } of suggested) await pick(file, side, redo);
    });
  return (
    <section className="acceptance-choices" aria-label="Files to choose a version of">
      <header>
        <p>
          <strong>{plural(choices.length, "file")} changed on both sides.</strong>{" "}
          {choices.length === 1 ? "Pick a version." : "Pick a version of each."}
        </p>
        {comparing ? (
          <span className="choices-comparing">
            <Spinner size={12} /> Comparing both versions…
          </span>
        ) : (
          suggested.length > 1 && (
            <button className="button primary" disabled={busy} onClick={() => void takeSuggestions()}>
              Use suggestions
            </button>
          )
        )}
      </header>
      <ul>
        {choices.map((choice) => (
          <FileChoiceRow
            key={choice.file}
            choice={choice}
            told={toldAbout(choice.file)}
            model={advice?.model}
            alone={suggested.length === 1}
            busy={busy}
            choose={(side, redo) => void act(() => pick(choice.file, side, redo))}
          />
        ))}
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

function FileChoiceRow({
  choice,
  told,
  model,
  alone,
  busy,
  choose,
}: {
  choice: TeamFileChoice;
  told?: FileAdvice;
  model?: string;
  /** The only suggestion on the page: its button is the one to press. */
  alone: boolean;
  busy: boolean;
  /** `redo`: the other side's change is still needed and a worker redoes it. */
  choose: (side: Side, redo: boolean) => void;
}) {
  const about = fileChoice(choice);
  const suggestion = suggestionOf(told);
  const look = (side: Side) =>
    suggestion?.side !== side ? "secondary" : alone ? "primary" : "secondary suggested";
  return (
    <li>
      <div className="choice-head">
        <code>{choice.file}</code>
        <div>
          {(["mine", "theirs"] as const).map((side) => (
            <button
              key={side}
              className={`button ${look(side)}`}
              disabled={busy}
              title={about[side]}
              onClick={() => choose(side, suggestion?.side === side && !!suggestion.redo)}
            >
              {sideButton[side]}
            </button>
          ))}
        </div>
      </div>
      {told ? (
        <dl className="choice-sides">
          <dt>Yours</dt>
          <dd>
            {told.pictures?.mine && <img src={told.pictures.mine} alt="Your version" />}
            {told.mine}
          </dd>
          <dt>Theirs</dt>
          <dd>
            {told.pictures?.theirs && <img src={told.pictures.theirs} alt="Their version" />}
            {told.theirs}
          </dd>
        </dl>
      ) : (
        <small>{about.line}</small>
      )}
      {suggestion && (
        <div
          className="choice-suggestion"
          title={model ? `Suggested by ${model}, which read both versions.` : undefined}
        >
          <p>
            <Sparkles size={12} aria-hidden />
            <span>
              <span className="sr-only">Suggestion: </span>
              <strong>{suggestion.button}.</strong> {suggestion.why}
            </span>
          </p>
          {suggestion.redo && (
            <p>
              <Wrench size={12} aria-hidden />
              <span>{suggestion.redo}</span>
            </p>
          )}
        </div>
      )}
    </li>
  );
}
