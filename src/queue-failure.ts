/**
 * What a failed follow-up or queued step says about itself. The person has to
 * learn which task, which prerequisite, which operation and which path, and keep
 * the raw diagnostic one click away. Pure, so the runtime that records a failure
 * and the screen that shows it read the same words.
 */

/** Where in the hand-off to the worker the step failed. */
export type QueueStage = "start" | "prepare" | "run" | "collect";

export interface QueueFailure {
  taskId: string;
  taskTitle: string;
  /** The tasks this one waited for, when it had any. */
  prerequisites?: string[];
  /** What was being done, in plain words: "reading assets/app.js for the worker". */
  operation: string;
  /** The file or folder involved, relative to the checkout when that could be told. */
  path?: string;
  /** Error code as the provider or the system reported it, e.g. "-32603" or "EPERM". */
  code?: string;
  /** The raw diagnostic text, unedited apart from length. */
  detail: string;
  /** One sentence naming all of the above. */
  summary: string;
  at: string;
}

export interface QueueFailureInput {
  task: { id: string; title: string };
  prerequisites?: string[];
  error: unknown;
  stage?: QueueStage;
  /** The checkout the worker runs in, to show paths relative to it. */
  workspace?: string;
  at?: string;
}

const detailLimit = 4000;

/** The code a provider or the system attached to an error, as text. */
export function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return;
  const { rpcCode, code } = error as { rpcCode?: unknown; code?: unknown };
  for (const value of [rpcCode, code])
    if (typeof value === "number" || (typeof value === "string" && value))
      return String(value);
}

const textOf = (error: unknown) =>
  error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error
        ? String((error as { message: unknown }).message)
        : "";

/** The last path-like token in a message: a drive path, or something/with.ext. */
export function pathIn(text: string): string | undefined {
  const matches = [
    ...text.matchAll(
      /(?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?(?:[\w@.\-]+[\\/])+[\w@.\-]+\.\w{1,8}|[A-Za-z]:[\\/][^\s'"`,;)]+/g,
    ),
  ]
    .map((match) => match[0].replace(/[.:]+$/, ""))
    // A URL is not a file on disk.
    .filter((match) => !/^https?:/i.test(match) && !/\/\//.test(match));
  return matches.at(-1);
}

function relativeTo(path: string, workspace: string | undefined) {
  const clean = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const full = clean(path);
  if (!workspace) return full;
  const root = clean(workspace);
  const same = (a: string, b: string) =>
    /^[A-Za-z]:/.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b;
  return full.length > root.length &&
    same(full.slice(0, root.length), root) &&
    full[root.length] === "/"
    ? full.slice(root.length + 1)
    : full;
}

type FileVerb = "reading" | "writing" | "looking for";

function verbFor(text: string, code: string | undefined): FileVerb {
  if (code === "ENOENT" || /no such file|not found|does not exist/i.test(text))
    return "looking for";
  if (/rename|write|wrote|EPERM|EBUSY|locked|in use|denied|read-only/i.test(text) ||
    code === "EPERM" || code === "EBUSY" || code === "EACCES")
    return "writing";
  return "reading";
}

const stageOperation: Record<QueueStage, string> = {
  start: "starting the worker for this follow-up",
  prepare: "getting the checkout ready for the worker",
  run: "running the worker on this follow-up",
  collect: "collecting the worker’s result",
};

export function describeQueueFailure(input: QueueFailureInput): QueueFailure {
  const raw = textOf(input.error).trim();
  const code = errorCode(input.error) ??
    raw.match(/\b(?:MCP error|error code|code)\s*:?\s*(-?\d{4,6})\b/i)?.[1] ??
    raw.match(/\b(E[A-Z]{3,9})\b/)?.[1];
  const found = pathIn(raw);
  const path = found ? relativeTo(found, input.workspace) : undefined;
  const stage = input.stage ?? "start";
  const operation = path
    ? `${verbFor(raw, code)} ${path} for the worker`
    : stageOperation[stage];
  const prerequisites = input.prerequisites?.filter(Boolean);
  const after = prerequisites?.length
    ? ` after ${prerequisites.map((title) => `“${title}”`).join(" and ")}`
    : "";
  const detail = [
    code ? (/^-?\d+$/.test(code) ? `MCP error ${code}` : `Error ${code}`) : "",
    raw || "The worker reported no details.",
  ]
    .filter(Boolean)
    .join(": ")
    .slice(0, detailLimit);
  return {
    taskId: input.task.id,
    taskTitle: input.task.title,
    ...(prerequisites?.length ? { prerequisites } : {}),
    operation,
    ...(path ? { path } : {}),
    ...(code ? { code } : {}),
    detail,
    summary: `“${input.task.title}” could not continue${after}: ${operation} failed.`,
    at: input.at ?? new Date().toISOString(),
  };
}
