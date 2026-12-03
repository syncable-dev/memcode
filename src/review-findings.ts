import { harnessNames } from "./shared";
import type {
  CodeReviewFinding,
  CodeReviewFixRequest,
  StoryReviewRun,
} from "./code-review";

const count = (value: number, one: string, many = one + "s") =>
  `${value} ${value === 1 ? one : many}`;

/** The send button names what it sends. */
export function sendFindingsLabel(selected: number): string {
  return selected
    ? `Send ${count(selected, "finding")} to worker`
    : "Send to worker";
}

/** "Sent 2 findings to the MC-012 worker (Codex)." */
export function fixRequestSummary(
  request: Pick<CodeReviewFixRequest, "findings" | "withInstruction" | "worker">,
): string {
  const what = request.findings.length
    ? count(request.findings.length, "finding") +
      (request.withInstruction ? " and your instructions" : "")
    : "your instructions";
  return `Sent ${what} to the ${request.worker.identifier} worker (${harnessNames[request.worker.harness] ?? request.worker.harness}).`;
}

const oneLine = (value: string, limit: number) => {
  const line = value.trim().split(/\r?\n/)[0].trim();
  return line.length > limit ? line.slice(0, limit - 1).trimEnd() + "…" : line;
};
/** The first sentence. A capital must follow, so `println! debug` stays whole. */
const firstSentence = (value: string) =>
  value.split(/(?<=[.!?])\s+(?=[A-Z`"'(])/)[0] ?? value;

/** The code a detector matched, exactly as the engine reported it. */
export function findingExpression(
  finding: Pick<CodeReviewFinding, "evidenceData">,
): string | undefined {
  const data = finding.evidenceData;
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  for (const key of ["match", "expression", "snippet", "call"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return oneLine(value, 160);
  }
}

/**
 * One line on why a rule applies, only from what the engine reported: an
 * explicit reason in the evidence, or the rule message every finding in the
 * group shares. Per-site messages that differ give no group reason.
 */
export function ruleReason(findings: CodeReviewFinding[]): string | undefined {
  for (const finding of findings) {
    const data = finding.evidenceData;
    if (data && typeof data === "object" && !Array.isArray(data))
      for (const key of ["why", "reason", "rationale"]) {
        const value = data[key];
        if (typeof value === "string" && value.trim())
          return oneLine(value, 200);
      }
  }
  const messages = new Set(findings.map((finding) => finding.explanation.trim()));
  if (findings.length < 2 || messages.size !== 1) return;
  const [message] = messages;
  return oneLine(firstSentence(message), 200);
}

export interface FindingGroup {
  key: string;
  title: string;
  ruleId?: string;
  severity: CodeReviewFinding["severity"];
  findings: CodeReviewFinding[];
  reason?: string;
}
const severityRank = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
const ruleKey = (finding: CodeReviewFinding) =>
  finding.provenance === "observation"
    ? "observation:" + finding.id
    : finding.ruleId
      ? "rule:" + finding.ruleId
      : "title:" + finding.title;

/** Findings of the same rule together, in the engine's order, with a count. */
export function groupFindings(findings: CodeReviewFinding[]): FindingGroup[] {
  const groups = new Map<string, FindingGroup>();
  for (const finding of findings) {
    const key = ruleKey(finding);
    const group = groups.get(key);
    if (!group)
      groups.set(key, {
        key,
        title: finding.title,
        ...(finding.ruleId ? { ruleId: finding.ruleId } : {}),
        severity: finding.severity,
        findings: [finding],
      });
    else {
      group.findings.push(finding);
      if (severityRank[finding.severity] > severityRank[group.severity])
        group.severity = finding.severity;
    }
  }
  return [...groups.values()].map((group) => {
    const reason = ruleReason(group.findings);
    return reason ? { ...group, reason } : group;
  });
}

export interface SelectionRefresh {
  /** Selected before and still found: same rule, same place or same expression. */
  kept: Array<{
    before: CodeReviewFinding;
    after: CodeReviewFinding;
    moved: boolean;
  }>;
  /** Selected before and not in the new review. */
  gone: CodeReviewFinding[];
  /** The new selection: only the findings that still match. */
  selected: string[];
}
const sameText = (first?: string, second?: string) =>
  !!first && !!second && first.replace(/\s+/g, " ") === second.replace(/\s+/g, " ");

/** Carries a selection over to a refreshed review without guessing. */
export function refreshSelection(
  previous: CodeReviewFinding[],
  selectedIds: string[],
  next: CodeReviewFinding[],
): SelectionRefresh {
  const result: SelectionRefresh = { kept: [], gone: [], selected: [] };
  const used = new Set<string>();
  for (const id of selectedIds) {
    const before = previous.find((finding) => finding.id === id);
    if (!before) continue;
    const candidates = next.filter(
      (finding) =>
        !used.has(finding.id) &&
        finding.provenance === before.provenance &&
        ruleKey(finding) === ruleKey(before) &&
        finding.path === before.path,
    );
    const expression = findingExpression(before);
    const distance = (finding: CodeReviewFinding) =>
      Math.abs((finding.line ?? 0) - (before.line ?? 0));
    const after =
      candidates.find((finding) => finding.id === before.id) ??
      candidates.find((finding) => finding.line === before.line) ??
      candidates
        .filter((finding) => sameText(findingExpression(finding), expression))
        .sort((a, b) => distance(a) - distance(b))[0];
    if (!after) {
      result.gone.push(before);
      continue;
    }
    used.add(after.id);
    result.kept.push({ before, after, moved: after.line !== before.line });
    result.selected.push(after.id);
  }
  return result;
}

/** One line on what a refresh did to the selection. */
export function refreshSummary(
  refresh: Pick<SelectionRefresh, "kept" | "gone">,
): string {
  const kept = refresh.kept.length,
    total = kept + refresh.gone.length;
  const what = !kept
    ? total === 1
      ? "Your selected finding no longer appears."
      : `None of your ${total} selected findings still appear.`
    : kept === total
      ? total === 1
        ? "Your selected finding still matches and stays selected."
        : `All ${total} selected findings still match and stay selected.`
      : `${kept} of ${total} selected findings still ${kept === 1 ? "matches and stays" : "match and stay"} selected.`;
  return "The review refreshed. " + what;
}

/** Shows `code` spans from an engine message as code; the rest stays plain text. */
export function codeSpans(text: string): Array<{ code: boolean; text: string }> {
  return text
    .split(/`([^`\n]+)`/)
    .map((part, index) => ({ code: index % 2 === 1, text: part }))
    .filter((part) => part.text);
}

/** A first draft of a finding from a written observation; the person edits it. */
export function observationDraft(
  text: string,
  capturedPaths: string[],
): { title: string; text: string; path?: string; line?: number } {
  const body = text.trim().slice(0, 8000);
  const plain = body
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>]/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const title = oneLine(firstSentence(plain), 120);
  let fallback: { path: string; line: number } | undefined;
  for (const match of body.matchAll(/([\w@.\-/\\]+\.[A-Za-z0-9]+)(?::(\d+))?/g)) {
    const path = match[1].replaceAll("\\", "/").replace(/^\.\//, "");
    const line = match[2] ? Number(match[2]) : undefined;
    if (capturedPaths.includes(path))
      return { title, text: body, path, ...(line ? { line } : {}) };
    if (!fallback && line && path.includes("/")) fallback = { path, line };
  }
  return { title, text: body, ...(fallback ?? {}) };
}

/** Whether a review got far enough to say which findings it has. */
export function reviewHasFindings(
  run: Pick<StoryReviewRun, "state" | "phases" | "completedAt">,
): boolean | undefined {
  if (run.state === "queued" || run.state === "running") return undefined;
  if (run.state === "completed") return true;
  return (
    run.state === "stale" &&
    !!run.completedAt &&
    run.phases.find((phase) => phase.id === "review")?.state === "complete"
  );
}
