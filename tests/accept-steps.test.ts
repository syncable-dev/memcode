import test from "node:test";
import assert from "node:assert/strict";
import { acceptSteps, choiceReason, stepToOpen, type AcceptFacts } from "../src/accept-steps";
import type { PrReviewResult, ProposedMergeResult } from "../src/pull-request";

const AT = "2026-12-03T10:00:00.000Z";
const review = (extra: Partial<PrReviewResult> = {}): PrReviewResult => ({
  state: "passed",
  findings: [],
  startedAt: AT,
  ...extra,
});
const built = (extra: Partial<ProposedMergeResult> = {}): ProposedMergeResult => ({
  state: "passed",
  startedAt: AT,
  ...extra,
});
const facts = (extra: Partial<AcceptFacts> = {}): AcceptFacts => ({
  hasPullRequest: true,
  tasks: 3,
  review: review(),
  proposedMerge: built(),
  ready: true,
  ...extra,
});
const brief = (input: AcceptFacts) =>
  acceptSteps(input).map((step) => `${step.label}: ${step.standing} · ${step.text}`);

test("a pull request with nothing left reads ready in every step and opens on Merge", () => {
  assert.deepEqual(brief(facts()), [
    "What ships: ok · 3 tasks",
    "Code review: ok · No findings",
    "Checks: ok · Build of the merge passed",
    "Merge: ok · Ready",
  ]);
  assert.equal(stepToOpen(acceptSteps(facts())), "merge");
});

test("findings nobody sent to a worker hold the Code review step, and the drawer opens there", () => {
  const input = facts({
    ready: false,
    review: review({
      state: "found",
      findings: [
        { id: "f1", title: "a", explanation: "", severity: "high" },
        { id: "f2", title: "b", explanation: "", severity: "medium" },
      ],
      fixes: { f1: { taskId: "t1", at: AT } },
    }),
  });
  const steps = acceptSteps(input);
  assert.deepEqual(
    [steps[1].standing, steps[1].text],
    ["warn", "1 finding to decide"],
  );
  assert.equal(stepToOpen(steps), "review");
});

test("work that isn't pushed yet holds the first step", () => {
  const steps = acceptSteps(facts({ ready: false, pending: "1 commit to push" }));
  assert.deepEqual([steps[0].standing, steps[0].text], ["warn", "1 commit to push"]);
  assert.equal(stepToOpen(steps), "ships");
});

test("a failed build or a goal to wait for holds the Checks step", () => {
  const failed = acceptSteps(facts({ ready: false, proposedMerge: built({ state: "failed" }) }));
  assert.deepEqual([failed[2].standing, failed[2].text], ["bad", "Build of the merge failed"]);
  assert.equal(stepToOpen(failed), "checks");
  const waits = acceptSteps(
    facts({ ready: false, mergeOrder: { standing: "warn", text: "After EP-06" } }),
  );
  assert.deepEqual([waits[2].standing, waits[2].text], ["warn", "After EP-06"]);
  const first = acceptSteps(facts({ mergeOrder: { standing: "ok", text: "First · 1 goal follows" } }));
  assert.equal(first[2].text, "Build of the merge passed · First · 1 goal follows");
});

test("before the pull request exists, the last step is the pull request itself", () => {
  const steps = acceptSteps(
    facts({ hasPullRequest: false, review: undefined, proposedMerge: undefined, ready: false }),
  );
  assert.deepEqual(
    steps.map((step) => `${step.label}: ${step.standing} · ${step.text}`),
    [
      "What ships: ok · 3 tasks",
      "Code review: none · After the pull request opens",
      "Checks: none · After the pull request opens",
      "Pull request: none · Not opened yet",
    ],
  );
  assert.equal(stepToOpen(steps), "ships");
  const blocked = acceptSteps(
    facts({ hasPullRequest: false, review: undefined, proposedMerge: undefined, ready: false, blocker: "FX-63 is still running." }),
  );
  assert.deepEqual([blocked[0].standing, blocked[0].text], ["warn", "Not ready yet"]);
});

test("checks that are still running don't pull the drawer away from Merge's neighbours", () => {
  const steps = acceptSteps(facts({ ready: false, review: review({ state: "running" }) }));
  assert.deepEqual([steps[1].standing, steps[1].text], ["running", "Reviewing the whole PR"]);
  assert.equal(stepToOpen(steps), "review");
});

test("files waiting for a choice are pointed at, not listed again", () => {
  assert.equal(choiceReason(1), "First choose which version of the file above to keep.");
  assert.equal(choiceReason(2), "First choose which version of the 2 files above to keep.");
});
