import assert from "node:assert/strict";
import test from "node:test";
import { agoLabel, deriveWorkerStatus, nextRetryLabel } from "../src/worker-status";
import type { WorkItem } from "../src/shared";

const now = Date.parse("2026-01-01T00:10:00Z");
const task = (run: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ stage: "working", run, ...extra }) as unknown as WorkItem;

test("a reconnecting worker shows its attempt and the next retry", () => {
  const status = deriveWorkerStatus(
    task({
      state: "running",
      reconnect: { attempt: 2, max: 5, at: "2026-01-01T00:09:40Z", nextAt: "2026-01-01T00:10:20Z" },
    }),
    now,
  )!;
  assert.equal(status.event, "Reconnecting · attempt 2 of 5");
  assert.equal(status.next, "Next retry in 20 s");
  assert.equal(agoLabel(status.at, now), "20 s ago");
});

test("a finished worker with evidence links to its result", () => {
  const status = deriveWorkerStatus(
    task(
      { state: "finished", finishedAt: "2026-01-01T00:05:00Z" },
      { stage: "review", evidence: { state: "measured" } },
    ),
    now,
  )!;
  assert.equal(status.event, "Finished · evidence ready");
  assert.equal(status.next, "Waiting for review");
  assert.deepEqual(status.open, { tab: "changes", label: "Open result" });
  assert.equal(agoLabel(status.at, now), "5 min ago");
});

test("a finished worker with a review opens the review", () => {
  const status = deriveWorkerStatus(
    task(
      { state: "finished", finishedAt: "2026-01-01T00:05:00Z" },
      { codeReview: { state: "completed", outcome: "changes-requested", findingCount: 2 } },
    ),
    now,
  )!;
  assert.equal(status.event, "Finished");
  assert.equal(status.next, "Review found 2 to fix");
  assert.equal(status.open?.tab, "review");
});

test("input, failure, stop and idle", () => {
  assert.equal(
    deriveWorkerStatus(task({ state: "running" }), now, { waitingForInput: true })!.event,
    "Waiting for your answer",
  );
  assert.equal(deriveWorkerStatus(task({ state: "failed" }), now)!.tone, "problem");
  assert.match(deriveWorkerStatus(task({ state: "stopped" }), now)!.next, /keeps its edits/);
  assert.equal(deriveWorkerStatus(task({ state: "idle" }), now), undefined);
});

test("retry wording without a delay does not invent a countdown", () => {
  assert.equal(nextRetryLabel(undefined, now), "Trying again automatically");
  assert.equal(nextRetryLabel("2026-01-01T00:09:00Z", now), "Trying again now");
  assert.equal(nextRetryLabel("2026-01-01T00:12:00Z", now), "Next retry in 2 min");
});
