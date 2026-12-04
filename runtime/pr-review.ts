import { createHash } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import type { Project } from "../src/shared";
import type { PrFinding } from "../src/pull-request";
import { git } from "./local";

/**
 * Memtrace's review of a whole pull request, on a clean checkout of its head.
 *
 * First choice: the engine's GitHub PR reviewer (`review_github_pr`). It reads the PR's
 * diff through the Memtrace GitHub App, so it fails where that app isn't installed.
 * Then MemCode's own review steps in: the deterministic review its task review runs
 * (`find_code_review_issues`, online mode), over the PR's diff from the merge base.
 * It never posts to GitHub.
 */

type Json = Record<string, any>;

export interface PrEngine {
  call(
    project: Project,
    name: string,
    args: Json,
    signal?: AbortSignal,
  ): Promise<any>;
}

export interface PrReviewOutcome {
  reviewer: "memtrace" | "local";
  findings: PrFinding[];
  fallbackReason?: string;
  notes: string[];
}

/** Below this, a finding isn't shown in the PR sheet. Both reviewers use it. */
export const minimumSeverity = "medium";
const severities = ["critical", "high", "medium", "low", "info"] as const;
const findingLimit = 100;
const baseFileLimit = 200;
const baseFileBytes = 256 * 1024;
const baseBytesTotal = 8 * 1024 * 1024;
const graphNote =
  "Checks across modules are off: the code graph follows the goal's working folder, not this exact commit.";

export async function reviewPullRequest(input: {
  engine: PrEngine;
  project: Project;
  checkout: string;
  prUrl?: string;
  headSha: string;
  targetSha: string;
  signal?: AbortSignal;
}): Promise<PrReviewOutcome> {
  let fallbackReason: string;
  if (!input.prUrl || !gitHubPullUrl.test(input.prUrl))
    fallbackReason = "This pull request has no GitHub address MemCode knows.";
  else
    try {
      const value = await input.engine.call(
        input.project,
        "review_github_pr",
        {
          prUrl: input.prUrl,
          repoRoot: input.checkout,
          dryRun: true,
          post: false,
          watch: false,
          graphMode: "off",
          reviewMode: "online",
          minSeverity: minimumSeverity,
          maxComments: 50,
        },
        input.signal,
      );
      return { reviewer: "memtrace", ...readGitHubReview(value, input.checkout) };
    } catch (error) {
      input.signal?.throwIfAborted();
      fallbackReason = plainEngineError(error);
    }
  try {
    const local = await localReview(input);
    return { reviewer: "local", fallbackReason, ...local };
  } catch (error) {
    input.signal?.throwIfAborted();
    throw new Error(
      `${fallbackReason} MemCode's own review couldn't run either: ${plain(error)}`,
    );
  }
}

const gitHubPullUrl = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/;

/** What `review_github_pr` returns in preview mode: `{ ok, comments: [...] }`. */
export function readGitHubReview(
  value: unknown,
  root: string,
): { findings: PrFinding[]; notes: string[] } {
  if (!record(value)) throw new Error("Memtrace's PR reviewer returned nothing.");
  if (value.ok !== true || value.error)
    throw new Error(
      text(value.error?.message ?? value.error ?? value.message) ||
        "Memtrace's PR reviewer didn't finish.",
    );
  if (!Array.isArray(value.comments))
    throw new Error("Memtrace's PR reviewer returned no list of findings.");
  const notes = [graphNote];
  if (value.posted === true)
    notes.push("The engine says it posted to GitHub, which MemCode didn't ask for.");
  const findings = value.comments
    .slice(0, findingLimit)
    .flatMap((comment: unknown) =>
      record(comment)
        ? finding(
            {
              path: comment.path,
              line: comment.line,
              severity: comment.severity,
              explanation: text(comment.message) || bodyText(comment.body),
              title: bodyTitle(comment.body),
              ruleId: comment.patternId ?? comment.pattern_id,
              source: comment.source,
              recommendation: comment.recommendation,
            },
            root,
          )
        : [],
    );
  if (typeof value.commentCount === "number" && value.commentCount > findings.length)
    notes.push(`Showing ${findings.length} of ${value.commentCount} findings.`);
  return { findings: unique(findings), notes };
}

/** What `find_code_review_issues` returns: `{ _workflow, issues: [...] }`. */
export function readLocalReview(
  value: unknown,
  root: string,
): { findings: PrFinding[]; notes: string[] } {
  if (!record(value) || value.error || value.error_code)
    throw new Error(
      (record(value) && text(value.message ?? value.error)) ||
        "The review returned nothing.",
    );
  if (value._workflow !== "deterministic_code_review" || !Array.isArray(value.issues))
    throw new Error("The engine didn't return a review result MemCode recognizes.");
  const notes = [graphNote];
  if (value.issues.length >= findingLimit)
    notes.push(`The review stopped at ${findingLimit} findings; there may be more.`);
  const findings = value.issues
    .slice(0, findingLimit)
    .flatMap((issue: unknown) =>
      record(issue)
        ? finding(
            {
              path: issue.path,
              line: issue.line,
              severity: issue.severity,
              explanation: text(issue.message),
              title: text(issue.title),
              ruleId: issue.pattern_id,
              source: issue._source,
              recommendation: issue.recommendation,
            },
            root,
          )
        : [],
    )
    .filter((item: PrFinding) => atLeast(item.severity, minimumSeverity));
  return { findings: unique(findings), notes };
}

async function localReview(input: {
  engine: PrEngine;
  project: Project;
  checkout: string;
  headSha: string;
  targetSha: string;
  signal?: AbortSignal;
}): Promise<{ findings: PrFinding[]; notes: string[] }> {
  const { checkout, headSha } = input;
  const mergeBase = await git(checkout, ["merge-base", input.targetSha, headSha]);
  const diff = await git(checkout, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--find-renames",
    mergeBase,
    headSha,
  ]).catch((error: Error) => {
    throw new Error(
      /maxBuffer/i.test(error.message)
        ? "The pull request's diff is larger than 4 MB."
        : `Git couldn't read the pull request's diff: ${error.message.split("\n")[0]}`,
    );
  });
  if (!diff.trim())
    return { findings: [], notes: ["The pull request changes nothing against its base."] };
  const changed = (
    await git(checkout, ["diff", "--name-only", "--diff-filter=MD", mergeBase, headSha])
  )
    .split("\n")
    .filter(Boolean);
  const baseFiles: Record<string, string> = {};
  let bytes = 0;
  for (const path of changed.slice(0, baseFileLimit)) {
    const content = await git(checkout, ["show", `${mergeBase}:${path}`]).catch(
      () => undefined,
    );
    if (content === undefined || content.length > baseFileBytes) continue;
    if ((bytes += content.length) > baseBytesTotal) break;
    baseFiles[path] = content + "\n";
  }
  input.signal?.throwIfAborted();
  const value = await input.engine.call(
    input.project,
    "find_code_review_issues",
    {
      diff: diff + "\n",
      repo_root: checkout,
      review_mode: "online",
      graph_mode: "off",
      max_candidates: findingLimit,
      base_sha_files: baseFiles,
    },
    input.signal,
  );
  return readLocalReview(value, checkout);
}

/** The engine's error, said plainly, with the cause people can act on first. */
export function plainEngineError(error: unknown): string {
  const message = plain(error);
  if (
    /not installed|no installation|installation (?:not|missing)|install the memtrace/i.test(message) ||
    (/installation token/i.test(message) && /\b404\b|not found/i.test(message))
  )
    return "The Memtrace GitHub App isn't installed on this repository.";
  if (/unknown tool|tool not found|no such tool|method not found/i.test(message))
    return "This Memtrace engine doesn't have the PR reviewer.";
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|sign in|not signed|token/i.test(message))
    return `Memtrace couldn't get access to this repository on GitHub: ${message}`;
  return `Memtrace's PR reviewer failed: ${message}`;
}

function plain(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    message
      .replace(/^MCP error -?\d+:\s*/i, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
      // What a server sent back as JSON is for a log, not for a person.
      ?.replace(/[\s:]*\{.*$/, "")
      .slice(0, 300) || "unknown error"
  );
}

function finding(
  raw: {
    path: unknown;
    line: unknown;
    severity: unknown;
    explanation: string;
    title: string;
    ruleId: unknown;
    source: unknown;
    recommendation: unknown;
  },
  root: string,
): PrFinding[] {
  const explanation = raw.explanation.slice(0, 8000);
  if (!explanation) return [];
  const path = repoPath(raw.path, root);
  const line =
    typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line > 0
      ? raw.line
      : undefined;
  const ruleId = text(raw.ruleId).slice(0, 160);
  const severity = text(raw.severity).toLowerCase();
  return [
    {
      id: createHash("sha256")
        .update(JSON.stringify([ruleId, path, line, explanation]))
        .digest("hex"),
      title:
        raw.title.slice(0, 240) ||
        ruleId.replaceAll("_", " ").replaceAll("-", " ") ||
        "Review finding",
      explanation,
      severity: (severities as readonly string[]).includes(severity)
        ? (severity as PrFinding["severity"])
        : "info",
      ...(path ? { path } : {}),
      ...(line ? { line } : {}),
      ...(ruleId ? { ruleId } : {}),
      ...(text(raw.source) ? { source: text(raw.source).slice(0, 40) } : {}),
      ...(text(raw.recommendation)
        ? { recommendation: text(raw.recommendation).slice(0, 4000) }
        : {}),
    },
  ];
}

/** A path inside the repository, never one that leaves it or reaches into .git. */
function repoPath(value: unknown, root: string): string | undefined {
  if (typeof value !== "string" || !value || value.length > 2000 || /[\x00-\x1f]/.test(value))
    return undefined;
  const path = (isAbsolute(value) ? relative(root, value) : value)
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
  return !path ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path) ||
    path.split("/").some((part) => part === ".." || part === ".git")
    ? undefined
    : path;
}

/** "**High: Some-rule**" on the comment's first line. */
function bodyTitle(body: unknown): string {
  const first = text(body).split("\n")[0] ?? "";
  const match = /^\*\*(?:[A-Za-z]+:\s*)?(.+?)\*\*$/.exec(first.trim());
  return match ? match[1].replaceAll("-", " ") : "";
}

function bodyText(body: unknown): string {
  return text(body)
    .split("\n")
    .slice(1)
    .filter((line) => !line.startsWith("<!--"))
    .join("\n")
    .trim();
}

function atLeast(severity: PrFinding["severity"], minimum: string): boolean {
  return severities.indexOf(severity) <= severities.indexOf(minimum as PrFinding["severity"]);
}

function unique(findings: PrFinding[]): PrFinding[] {
  return [...new Map(findings.map((item) => [item.id, item])).values()];
}

function record(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
