import test from "node:test";
import assert from "node:assert/strict";
import { fileChoice, publishingLine } from "../src/team-work";

test("how a goal's work reaches the team reads as a status, not a sentence about the feature", () => {
  assert.equal(publishingLine({}, undefined), "Pushes only when you click");
  const on = { publishAtFinish: true };
  assert.equal(publishingLine(on, undefined), "Pushes when a task finishes");
  assert.equal(
    publishingLine(on, { state: "held", reason: "Pushes when FX-63 finishes.", at: "" }),
    "Pushes when FX-63 finishes.",
  );
  const pushed = { state: "published" as const, revision: "a".repeat(40), at: "" };
  assert.equal(publishingLine(on, pushed), "Pushed · not built first");
  assert.equal(
    publishingLine(on, { ...pushed, built: { command: ["npm", "test"] } }),
    "Pushed · built and tested",
  );
  assert.equal(
    publishingLine(on, { ...pushed, reason: "The pull request didn't open: no gh." }),
    "Pushed · not built first. The pull request didn't open: no gh.",
  );
});

test("a file both sides changed says what each did, and each button what it does", () => {
  assert.deepEqual(fileChoice({ file: "a.rs", mine: "changed", theirs: "deleted" }), {
    line: "You edited it, your team deleted it",
    mine: "Keeps the file",
    theirs: "Deletes the file",
  });
  assert.deepEqual(fileChoice({ file: "a.rs", mine: "deleted", theirs: "changed" }), {
    line: "You deleted it, your team edited it",
    mine: "Keeps it deleted",
    theirs: "Brings their version back",
  });
  assert.deepEqual(fileChoice({ file: "a.png", mine: "changed", theirs: "changed" }), {
    line: "You and your team both replaced it",
    mine: "Keeps your version",
    theirs: "Keeps their version",
  });
});
