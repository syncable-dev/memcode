import type { Harness, WorkItem } from "./shared";

/** A command a worker's own harness runs when a message starts with "/". */
export interface SlashCommand {
  name: string;
  description: string;
}
export interface SlashInvocation {
  name: string;
  args: string;
}

const INVOCATION = /^\/([A-Za-z][\w.:-]*)(?:\s+([\s\S]*))?$/;
const TYPING_NAME = /^\/([\w.:-]*)$/;

/** Codex runs these through its app-server, the same calls its own terminal makes. */
export const CODEX_SLASH_COMMANDS: SlashCommand[] = [
  {
    name: "goal",
    description: "Set the goal Codex keeps working toward on this thread",
  },
  {
    name: "review",
    description: "Review uncommitted changes, or what you describe",
  },
  { name: "compact", description: "Summarize the conversation to free context" },
];

/** Built into Claude Code. A worker's first turn reports the full list, custom commands included. */
export const CLAUDE_SLASH_COMMANDS: SlashCommand[] = [
  { name: "compact", description: "Summarize the conversation to free context" },
  { name: "context", description: "Show what fills the context window" },
  { name: "cost", description: "Show this session's token use" },
  { name: "init", description: "Write a CLAUDE.md for this project" },
  { name: "review", description: "Review a pull request" },
  { name: "security-review", description: "Review pending changes for security" },
  { name: "pr-comments", description: "Read a pull request's comments" },
];

/** The message's command, when the whole message is one. */
export function parseSlashCommand(text: string): SlashInvocation | undefined {
  const match = INVOCATION.exec(text.trim());
  return match ? { name: match[1], args: (match[2] ?? "").trim() } : undefined;
}

/** What a harness offers: its known commands plus any it reported itself. */
export function harnessSlashCommands(
  harness: Harness,
  reported: string[] = [],
): SlashCommand[] {
  if (harness === "codex") return CODEX_SLASH_COMMANDS;
  if (harness !== "claude") return [];
  const known = new Set(CLAUDE_SLASH_COMMANDS.map((command) => command.name));
  return [
    ...CLAUDE_SLASH_COMMANDS,
    ...reported
      .filter((name) => !known.has(name))
      .map((name) => ({ name, description: "Reported by Claude Code" })),
  ];
}

/** The commands to suggest while the draft is still the command's name. */
export function suggestedSlashCommands(
  draft: string,
  commands: SlashCommand[],
): SlashCommand[] {
  const typing = TYPING_NAME.exec(draft);
  if (!typing) return [];
  const prefix = typing[1].toLowerCase();
  return commands.filter((command) =>
    command.name.toLowerCase().startsWith(prefix),
  );
}

/** The command this harness runs natively for the message, if it offers it. */
export function harnessInvocation(
  harness: Harness,
  text: string,
  reported: string[] = [],
): SlashInvocation | undefined {
  const invocation = parseSlashCommand(text);
  if (!invocation) return undefined;
  if (harness === "claude") return invocation;
  return harnessSlashCommands(harness, reported).some(
    (command) => command.name === invocation.name,
  )
    ? invocation
    : undefined;
}

/** What this harness last reported, from this story or the latest other one. */
export function reportedSlashCommands(
  tasks: Pick<WorkItem, "harness" | "updatedAt" | "run">[],
  task: Pick<WorkItem, "run">,
  harness: Harness,
): string[] {
  if (task.run.slashCommands) return task.run.slashCommands;
  const latest = tasks
    .filter((other) => other.harness === harness && other.run.slashCommands)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return latest?.run.slashCommands ?? [];
}
