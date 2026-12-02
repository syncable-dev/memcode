import { useState, type KeyboardEvent } from "react";
import {
  suggestedSlashCommands,
  type SlashCommand,
} from "../slash-commands";

/**
 * Suggests the worker harness's slash commands while the draft is a command
 * name. Arrow keys move, Tab or Enter picks, Escape closes.
 */
export function useSlashCommandMenu(
  draft: string,
  setDraft: (value: string) => void,
  commands: SlashCommand[],
) {
  const [highlighted, setHighlighted] = useState(0);
  const [dismissedDraft, setDismissedDraft] = useState<string>();
  const suggestions =
    dismissedDraft === draft ? [] : suggestedSlashCommands(draft, commands);
  const selected = Math.min(highlighted, Math.max(0, suggestions.length - 1));
  const choose = (command: SlashCommand) => {
    setDraft(`/${command.name} `);
    setHighlighted(0);
  };
  /** True when the key belonged to the menu. */
  const handleKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!suggestions.length) return false;
    const move = (step: number) =>
      setHighlighted(
        (selected + step + suggestions.length) % suggestions.length,
      );
    const picks =
      event.key === "Tab" ||
      (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey);
    if (event.key === "ArrowDown") move(1);
    else if (event.key === "ArrowUp") move(-1);
    else if (picks) choose(suggestions[selected]);
    else if (event.key === "Escape") setDismissedDraft(draft);
    else return false;
    event.preventDefault();
    return true;
  };
  const menu = suggestions.length ? (
    <div className="slash-menu" role="listbox" aria-label="Harness commands">
      {suggestions.map((command, index) => (
        <button
          key={command.name}
          type="button"
          role="option"
          aria-selected={index === selected}
          className={index === selected ? "selected" : undefined}
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => setHighlighted(index)}
          onClick={() => choose(command)}
        >
          <code>/{command.name}</code>
          <span>{command.description}</span>
        </button>
      ))}
    </div>
  ) : null;
  return { menu, handleKey };
}
