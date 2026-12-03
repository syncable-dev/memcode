import assert from "node:assert/strict";
import test from "node:test";
import { describeQueueFailure, pathIn } from "../src/queue-failure";
import {
  enqueueFollowup,
  retryPausedFollowup,
  settleFollowupQueue,
} from "../runtime/followup-queue";
import type { WorkItem } from "../src/shared";

const task = { id: "t1", title: "Ship the release" };

test("an MCP -32603 on a bundle path names the task, step, path and code", () => {
  const error = Object.assign(
    new Error("failed to read C:\\work\\murmur\\assets\\app.js"),
    { rpcCode: -32603 },
  );
  const failure = describeQueueFailure({
    task,
    prerequisites: ["Build the bundle"],
    error,
    workspace: "C:\\work\\murmur",
  });
  assert.equal(failure.path, "assets/app.js");
  assert.equal(failure.code, "-32603");
  assert.equal(failure.operation, "reading assets/app.js for the worker");
  assert.equal(
    failure.summary,
    "“Ship the release” could not continue after “Build the bundle”: reading assets/app.js for the worker failed.",
  );
  assert.match(failure.detail, /^MCP error -32603: failed to read/);
});

test("a missing file is looked for, a locked one is written", () => {
  assert.match(
    describeQueueFailure({ task, error: "ENOENT: no such file or directory, open 'docs/a.md'" })
      .operation,
    /^looking for docs\/a\.md/,
  );
  assert.match(
    describeQueueFailure({
      task,
      error: Object.assign(new Error("EPERM: rename 'src/a.ts'"), { code: "EPERM" }),
    }).operation,
    /^writing src\/a\.ts/,
  );
});

test("without a path the stage names the operation, and no prerequisite is invented", () => {
  const failure = describeQueueFailure({ task, error: new Error("boom"), stage: "prepare" });
  assert.equal(failure.operation, "getting the checkout ready for the worker");
  assert.equal(failure.prerequisites, undefined);
  assert.equal(failure.path, undefined);
  assert.equal(failure.detail, "boom");
  assert.doesNotMatch(failure.summary, /after/);
});

test("urls are not paths and the last path wins", () => {
  assert.equal(pathIn("GET https://example.com/a/b.js failed"), undefined);
  assert.equal(pathIn("copy src/a.ts to out/b.ts"), "out/b.ts");
});

const work = (): WorkItem =>
  ({
    id: "t1",
    messages: [{ id: "m1", role: "user", text: "do it", at: "2026-01-01T00:00:00Z" }],
  }) as unknown as WorkItem;

test("pausing keeps the failure and the text; retry re-queues and clears it", () => {
  const item = work();
  enqueueFollowup(item, "m1", 1);
  const failure = describeQueueFailure({ task, error: "x" });
  assert.ok(settleFollowupQueue(item, "paused", failure));
  assert.equal(item.messages[0].followupState, "paused");
  assert.equal(item.messages[0].queueFailure, failure);
  assert.equal(item.messages[0].text, "do it");
  retryPausedFollowup(item, "m1");
  assert.equal(item.messages[0].followupState, "queued");
  assert.equal(item.messages[0].queueFailure, undefined);
  assert.throws(() => retryPausedFollowup(item, "m1"), /not paused/);
});
