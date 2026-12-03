import test from "node:test";
import assert from "node:assert/strict";
import {
  FILE_IN_USE,
  NO_CHECKOUT,
  PROJECT_FOLDER,
  pendingCleanup,
} from "../src/shipped-goals";

test("a recorded cleanup shows its plain reason, with the raw error kept for Details", () => {
  const cleanup = pendingCleanup({
    checkoutKept: FILE_IN_USE,
    cleanupPending: {
      reason: FILE_IN_USE,
      detail: "EPERM: operation not permitted, rename 'a' -> 'b'",
      branch: "feat/handoff",
      mergedInto: "main",
      imported: true,
      attempts: 1,
      since: "2026-12-03T10:00:00Z",
    },
  });

  assert.deepEqual(cleanup, {
    reason: FILE_IN_USE,
    detail: "EPERM: operation not permitted, rename 'a' -> 'b'",
  });
});

test("a raw error an earlier MemCode kept is explained, and moved under Details", () => {
  const raw =
    "EPERM: operation not permitted, rename 'C:\\Users\\a\\epic-checkouts\\g\\.memcode\\workers\\t1' -> 'C:\\Users\\a\\goal-records\\t1'";

  assert.deepEqual(pendingCleanup({ checkoutKept: raw }), { reason: FILE_IN_USE, detail: raw });
});

test("a goal with no folder of its own, or that worked in the project folder, has nothing pending", () => {
  assert.equal(pendingCleanup({ checkoutKept: NO_CHECKOUT }), undefined);
  assert.equal(pendingCleanup({ checkoutKept: PROJECT_FOLDER }), undefined);
  assert.equal(pendingCleanup({}), undefined);
});

test("a plain reason an earlier MemCode kept is shown as it is", () => {
  assert.deepEqual(
    pendingCleanup({ checkoutKept: "A worker is still running in this goal's checkout." }),
    { reason: "A worker is still running in this goal's checkout." },
  );
});
