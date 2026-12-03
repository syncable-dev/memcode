import test from "node:test";
import assert from "node:assert/strict";
import { fixStanding, fixTarget, type FixCandidate } from "../src/pull-request";

const task = (id: string, extra: Partial<FixCandidate> = {}): FixCandidate => ({
  id,
  identifier: id.toUpperCase(),
  title: id,
  finishedAt: "2026-12-03T10:00:00.000Z",
  ...extra,
});

test("a finding goes to the one task that changed its file", () => {
  const tasks = [task("t1"), task("t2", { finishedAt: "2026-12-03T11:00:00.000Z" })];
  assert.equal(fixTarget({ owners: ["t1"] }, tasks)?.id, "t1");
});

test("with several owners, the one whose worker finished last gets it", () => {
  const tasks = [
    task("t1", { finishedAt: "2026-12-03T09:00:00.000Z" }),
    task("t2", { finishedAt: "2026-12-03T11:00:00.000Z" }),
    task("t3", { finishedAt: "2026-12-03T12:00:00.000Z" }),
  ];
  assert.equal(fixTarget({ owners: ["t1", "t2"] }, tasks)?.id, "t2");
});

test("a finding no task owns goes to the task that worked last on this computer", () => {
  const tasks = [
    task("t1", { finishedAt: "2026-12-03T09:00:00.000Z" }),
    task("t2", { finishedAt: "2026-12-03T11:00:00.000Z" }),
    task("t3", { finishedAt: "2026-12-03T12:00:00.000Z", elsewhere: "Dana Ek" }),
    task("t4", { finishedAt: undefined }),
  ];
  assert.equal(fixTarget({ owners: [] }, tasks)?.id, "t2");
  assert.equal(fixTarget({}, tasks)?.id, "t2");
});

test("a task whose worker is someone else's is still the target, to ask them", () => {
  const tasks = [task("t1"), task("t2", { elsewhere: "Dana Ek" })];
  const target = fixTarget({ owners: ["t2"] }, tasks);
  assert.equal(target?.id, "t2");
  assert.equal(target?.elsewhere, "Dana Ek");
});

test("an owner here is preferred to an owner on someone else's computer", () => {
  const tasks = [
    task("t1", { finishedAt: "2026-12-03T09:00:00.000Z" }),
    task("t2", { finishedAt: "2026-12-03T12:00:00.000Z", elsewhere: "Dana Ek" }),
  ];
  assert.equal(fixTarget({ owners: ["t1", "t2"] }, tasks)?.id, "t1");
});

test("no worker has worked on the goal: nothing to send it to", () => {
  assert.equal(fixTarget({ owners: [] }, [task("t1", { finishedAt: undefined })]), undefined);
  assert.equal(fixTarget({ owners: ["gone"] }, []), undefined);
});

test("a sent finding is being fixed, fixed, or still waiting for its worker", () => {
  const sent = { taskId: "t1", at: "2026-12-03T10:30:00.000Z" };
  assert.equal(fixStanding(sent, task("t1", { active: true })), "fixing");
  assert.equal(fixStanding(sent, task("t1", { finishedAt: "2026-12-03T10:45:00.000Z" })), "fixed");
  assert.equal(fixStanding(sent, task("t1", { finishedAt: "2026-12-03T10:00:00.000Z" })), "sent");
  assert.equal(fixStanding(sent, undefined), "sent");
});
