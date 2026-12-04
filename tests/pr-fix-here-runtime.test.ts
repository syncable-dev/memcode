import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "../runtime/app.ts";
import type { EpicPullRequest, PrFixesResult } from "../src/pull-request.ts";
import type { Epic } from "../src/shared.ts";

test("Fix here makes a card in the goal that reads like the finding, and says when its worker couldn't start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memcode-fix-here-"));
  const runtime = await createRuntime(
    dir,
    dir,
    { call: async () => { throw Error("Unexpected native call"); } },
    () => {},
  );
  try {
    const state = runtime.store.state;
    const project = state.projects[0];
    // No worker starts in a test: the start is refused before anything launches.
    Object.assign(project, { path: dir, publishAtFinish: true });
    const goal = {
      id: "goal",
      projectId: project.id,
      identifier: "EP-90",
      title: "Checkout",
      description: "",
      phase: "now",
      color: "mint",
      order: 0,
      branch: "feat/checkout",
    } as Epic;
    state.epics.push(goal);
    const record: EpicPullRequest = {
      epicId: goal.id,
      branch: "feat/checkout",
      base: "main",
      url: "https://github.com/acme/app/pull/7",
      number: 7,
      state: "open",
      createdAt: "",
      updatedAt: "",
      review: {
        state: "found",
        reviewer: "local",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        findings: [
          { id: "one", title: "Total ignores the discount", explanation: "The discount is never applied.", severity: "high", path: "total.ts", line: 4 },
        ],
        startedAt: "",
        finishedAt: "",
      },
    };
    state.pullRequests = [record];

    const result = (await runtime.request("epic:pull-request-fixes", {
      epicId: goal.id,
      fixes: [{ findingId: "one" }],
    })) as PrFixesResult;

    const card = state.tasks.find((task) => task.id === result.sent[0].taskId)!;
    assert.equal(card.title, "Fix: Total ignores the discount");
    assert.equal(card.epicId, goal.id);
    assert.equal(card.kind, "fix");
    assert.match(card.description, /- \[high\] total\.ts:4: The discount is never applied\./);
    assert.equal(record.review?.fixes?.one.taskId, card.id, "the finding points at its card");
    assert.ok(result.sent[0].notStarted, "the person is told its worker didn't start");
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});
