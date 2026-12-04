import test from "node:test";
import assert from "node:assert/strict";
import {
  fileChoice,
  publishingLine,
  redoingLine,
  redoStatus,
  redoWaitingLine,
  sideLine,
  suggestionOf,
} from "../src/team-work";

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

test("what a side did with a file reads as one line from its last commit", () => {
  const commit = { subject: "Move the tray into widget/", author: "Maria" };
  assert.equal(sideLine({ did: "deleted", ...commit }, "theirs"), "Deleted by Maria in “Move the tray into widget/”");
  assert.equal(sideLine({ did: "changed", ...commit }, "mine"), "Changed in “Move the tray into widget/”");
  assert.equal(sideLine({ did: "deleted" }, "theirs"), "Deleted");
  assert.equal(sideLine({ did: "changed", author: "Maria" }, "theirs"), "Changed by Maria");
});

test("a suggestion names the button to press, and a file without one is left to the person", () => {
  const tray = { file: "tray.rs", mine: "m", theirs: "t", suggest: "theirs" as const, why: "Their tray is the one in use." };
  assert.deepEqual(suggestionOf(tray), {
    side: "theirs",
    button: "Take theirs",
    why: "Their tray is the one in use.",
  });
  assert.equal(suggestionOf({ file: "icon.png", mine: "m", theirs: "t" }), undefined);
  // Taking one version can drop work that is still needed: the row says who redoes it.
  const redo = { what: "adds your reconnect after sleep to widget/tray.rs" };
  assert.equal(
    suggestionOf({ ...tray, redo: { ...redo, by: "FX-63" } })?.redo,
    "FX-63 then adds your reconnect after sleep to widget/tray.rs.",
  );
  assert.equal(
    suggestionOf({ ...tray, redo })?.redo,
    "A worker then adds your reconnect after sleep to widget/tray.rs.",
  );
  assert.equal(suggestionOf(undefined), undefined);
});

test("a change being redone says whose it is and in which file", () => {
  const mine = [{ file: "tray.rs", kept: "theirs" as const }];
  assert.equal(redoingLine("FX-62", mine), "FX-62 is redoing your change to tray.rs.");
  assert.equal(redoWaitingLine(mine), "Your change to tray.rs still needs redoing.");
  const theirs = [{ file: "poll.rs", kept: "mine" as const }];
  assert.equal(redoingLine("FX-62", theirs), "FX-62 is redoing your team's change to poll.rs.");
  assert.equal(
    redoWaitingLine([...mine, ...theirs]),
    "Changes to tray.rs, poll.rs still need redoing.",
  );
  assert.deepEqual(
    [redoStatus(mine), redoStatus(theirs), redoStatus([...mine, ...theirs])],
    ["Redoing your change", "Redoing your team's change", "Redoing changes"],
  );
});
