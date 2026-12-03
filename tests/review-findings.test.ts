import test from "node:test";
import assert from "node:assert/strict";
import type { CodeReviewFinding } from "../src/code-review";
import {
  codeSpans,
  findingExpression,
  fixRequestSummary,
  groupFindings,
  observationDraft,
  refreshSelection,
  refreshSummary,
  reviewHasFindings,
  ruleReason,
  sendFindingsLabel,
} from "../src/review-findings";

const finding = (
  id: string,
  line: number,
  match: string,
  overrides: Partial<CodeReviewFinding> = {},
): CodeReviewFinding => ({
  id,
  title: "js or default loses zero",
  explanation:
    "`a || default` triggers the fallback for 0, '', false, NaN. If you only want to fall back on null/undefined, use `a ?? default`.",
  severity: "high",
  category: "correctness",
  provenance: "yaml",
  ruleId: "js-or-default-loses-zero",
  path: "assets/app.js",
  line,
  evidenceData: { language: "javascript", match, rule_source: "yaml" },
  ...overrides,
});

test("the send button counts what it sends", () => {
  assert.equal(sendFindingsLabel(1), "Send 1 finding to worker");
  assert.equal(sendFindingsLabel(2), "Send 2 findings to worker");
  assert.equal(sendFindingsLabel(0), "Send to worker");
});

test("a fix request names the worker that received it", () => {
  const worker = { taskId: "t", identifier: "MC-012", harness: "codex" as const };
  assert.equal(
    fixRequestSummary({ worker, withInstruction: false, findings: [{ id: "a", title: "A" }, { id: "b", title: "B" }] }),
    "Sent 2 findings to the MC-012 worker (Codex).",
  );
  assert.equal(
    fixRequestSummary({ worker, withInstruction: true, findings: [{ id: "a", title: "A" }] }),
    "Sent 1 finding and your instructions to the MC-012 worker (Codex).",
  );
  assert.equal(
    fixRequestSummary({ worker, withInstruction: true, findings: [] }),
    "Sent your instructions to the MC-012 worker (Codex).",
  );
});

test("a refreshed review keeps a selection that still matches by rule and place", () => {
  const before = [
    finding("a", 42, "j.worker_kind || 'unavailable'"),
    finding("b", 50, "j.cores || 0"),
  ];
  const after = [
    finding("a2", 42, "j.worker_kind || 'none'"),
    finding("b2", 51, "j.cores || 1"),
  ];
  const result = refreshSelection(before, ["a", "b"], after);
  assert.deepEqual(result.selected, ["a2"]);
  assert.equal(result.kept[0].moved, false);
  assert.deepEqual(result.gone.map((item) => item.id), ["b"]);
});

test("moved code keeps its selection when the same expression is found", () => {
  const before = [finding("a", 42, "j.worker_kind || 'unavailable'")];
  const after = [
    finding("x", 10, "j.other || 'x'"),
    finding("a-moved", 58, "j.worker_kind  ||  'unavailable'"),
    finding("a-far", 300, "j.worker_kind || 'unavailable'"),
  ];
  const result = refreshSelection(before, ["a"], after);
  assert.deepEqual(result.selected, ["a-moved"]);
  assert.equal(result.kept[0].moved, true);
  assert.equal(result.kept[0].after.line, 58);
  assert.deepEqual(result.gone, []);
});

test("an unchanged finding keeps its own identity first", () => {
  const same = finding("a", 42, "x || 1");
  const result = refreshSelection([same], ["a"], [finding("other", 42, "x || 1"), same]);
  assert.deepEqual(result.selected, ["a"]);
});

test("a different rule, file or detector at the same place is not a match", () => {
  const before = [finding("a", 42, "x || 1")];
  for (const changed of [
    { ruleId: "py-print-debug", title: "py print debug" },
    { path: "assets/other.js" },
    { provenance: "ast" as const },
  ]) {
    const result = refreshSelection(before, ["a"], [finding("b", 42, "x || 1", changed)]);
    assert.deepEqual(result.selected, []);
    assert.deepEqual(result.gone.map((item) => item.id), ["a"]);
  }
});

test("two selected findings never claim the same refreshed finding", () => {
  const before = [finding("a", 10, "x || 1"), finding("b", 20, "x || 1")];
  const after = [finding("c", 15, "x || 1")];
  const result = refreshSelection(before, ["a", "b"], after);
  assert.deepEqual(result.selected, ["c"]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.gone.length, 1);
});

test("the refresh note says what happened to the selection in plain words", () => {
  const item = finding("a", 1, "x");
  const kept = { before: item, after: item, moved: false };
  assert.equal(
    refreshSummary({ kept: [kept], gone: [item, item] }),
    "The review refreshed. 1 of 3 selected findings still matches and stays selected.",
  );
  assert.equal(
    refreshSummary({ kept: [kept, kept], gone: [item] }),
    "The review refreshed. 2 of 3 selected findings still match and stay selected.",
  );
  assert.equal(
    refreshSummary({ kept: [kept, kept], gone: [] }),
    "The review refreshed. All 2 selected findings still match and stay selected.",
  );
  assert.equal(
    refreshSummary({ kept: [kept], gone: [] }),
    "The review refreshed. Your selected finding still matches and stays selected.",
  );
  assert.equal(
    refreshSummary({ kept: [], gone: [item] }),
    "The review refreshed. Your selected finding no longer appears.",
  );
  assert.equal(
    refreshSummary({ kept: [], gone: [item, item] }),
    "The review refreshed. None of your 2 selected findings still appear.",
  );
});

test("code spans in an engine message are marked, the rest stays text", () => {
  assert.deepEqual(codeSpans("`a || b` falls back for 0, use `a ?? b`."), [
    { code: true, text: "a || b" },
    { code: false, text: " falls back for 0, use " },
    { code: true, text: "a ?? b" },
    { code: false, text: "." },
  ]);
  assert.deepEqual(codeSpans("No code here."), [
    { code: false, text: "No code here." },
  ]);
});

test("only a finished review can settle a held selection", () => {
  const phases = [{ id: "review" as const, state: "complete" as const }];
  assert.equal(reviewHasFindings({ state: "running", phases }), undefined);
  assert.equal(reviewHasFindings({ state: "queued", phases }), undefined);
  assert.equal(reviewHasFindings({ state: "completed", phases }), true);
  assert.equal(reviewHasFindings({ state: "failed", phases }), false);
  assert.equal(reviewHasFindings({ state: "cancelled", phases }), false);
  assert.equal(reviewHasFindings({ state: "stale", phases, completedAt: "now" }), true);
  assert.equal(
    reviewHasFindings({ state: "stale", phases: [{ id: "review", state: "failed" }], completedAt: "now" }),
    false,
  );
});

test("rule findings are grouped with a count, the matched code and the engine's own reason", () => {
  const debug = (id: string, line: number) =>
    finding(id, line, `println!("step ${line}")`, {
      title: "rust debug println",
      ruleId: "rust-debug-println",
      severity: "low",
      path: "src/lib.rs",
      explanation:
        "println!/eprintln! debug statement — prefer `tracing::debug!` or `log::debug!` so production logs have a level.",
    });
  const ast = (id: string, key: string): CodeReviewFinding => ({
    id,
    title: "map key unchecked",
    explanation: `\`addresses[${key}]\` reads \`${key}\` without verifying it's a key.`,
    severity: "medium",
    category: "correctness",
    provenance: "ast",
    ruleId: "map_key_unchecked",
    path: "verify.py",
    line: 3,
    evidenceData: { key, mapping: "addresses" },
  });
  const groups = groupFindings([
    finding("z1", 42, "j.worker_kind || 'unavailable'"),
    debug("d1", 12),
    finding("z2", 43, "j.version || 'unknown'", { severity: "critical" }),
    debug("d2", 13),
    ast("m1", "name"),
    ast("m2", "port"),
  ]);
  assert.deepEqual(
    groups.map((group) => [group.ruleId, group.findings.length, group.severity]),
    [
      ["js-or-default-loses-zero", 2, "critical"],
      ["rust-debug-println", 2, "low"],
      ["map_key_unchecked", 2, "medium"],
    ],
  );
  assert.equal(
    groups[0].reason,
    "`a || default` triggers the fallback for 0, '', false, NaN.",
  );
  assert.equal(groups[1].reason?.startsWith("println!/eprintln! debug statement"), true);
  assert.equal(groups[2].reason, undefined, "Per-site messages give no invented group reason");
  assert.equal(findingExpression(groups[0].findings[0]), "j.worker_kind || 'unavailable'");
  assert.equal(findingExpression(groups[2].findings[0]), undefined);
  assert.equal(ruleReason([finding("one", 1, "x")]), undefined);
  assert.equal(
    ruleReason([finding("w", 1, "x", { evidenceData: { match: "x", why: "Fields here are numbers." } })]),
    "Fields here are numbers.",
  );
});

test("an added observation is never folded into a rule group", () => {
  const note = (id: string): CodeReviewFinding => ({
    id,
    title: "Peer loses capacity",
    explanation: "The peer never returns its reserved cores.",
    severity: "info",
    category: "correctness",
    provenance: "observation",
  });
  assert.equal(groupFindings([note("a"), note("b")]).length, 2);
});

test("an observation draft takes its title and the first captured location from the text", () => {
  const draft = observationDraft(
    "**The peer loses capacity.** When a handoff fails, [line 147](crates/murmur-capacity/src/lib.rs:147) never returns the reserved cores. See also src/other.rs:9.",
    ["crates/murmur-capacity/src/lib.rs"],
  );
  assert.equal(draft.title, "The peer loses capacity.");
  assert.equal(draft.path, "crates/murmur-capacity/src/lib.rs");
  assert.equal(draft.line, 147);
  const unknown = observationDraft("Consider src/other.rs:9 too.", []);
  assert.equal(unknown.path, "src/other.rs");
  assert.equal(unknown.line, 9);
  assert.deepEqual(
    { path: observationDraft("No location here.", []).path },
    { path: undefined },
  );
});
