import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { git } from "../runtime/local";
import { wholeFileConflicts } from "../runtime/team-conflicts";
import { readAdvice, TeamFileAdviser } from "../runtime/team-file-advice";
import type { askInCapsule } from "../runtime/review-agent";
import { initialState } from "../src/seed";
import type { AppState, Epic } from "../src/shared";

const BRANCH = "feat/tray-widget";
const png = (pixel: number) =>
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, pixel, 0, 0xff, 0]);

/**
 * Maria moved the tray into widget/ and drew a new icon. On this computer a task added
 * a reconnect to the old tray file and drew its own icon. Her work is merged in here and
 * stopped at the two files.
 */
async function halfMerged(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "memcode-file-advice-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  await git(root, ["init", "--bare", "--initial-branch=main", origin]);
  const clone = async (name: string) => {
    const folder = join(root, name);
    await git(root, ["clone", "-q", origin, folder]).catch(() => undefined);
    await git(folder, ["config", "user.email", `${name}@example.invalid`]);
    await git(folder, ["config", "user.name", name]);
    return folder;
  };
  const maria = await clone("Maria");
  await git(maria, ["checkout", "-q", "-b", "main"]).catch(() => undefined);
  await writeFile(join(maria, "tray.rs"), "fn tray() {\n    show();\n}\n");
  await writeFile(join(maria, "icon.png"), png(1));
  await git(maria, ["add", "-A"]);
  await git(maria, ["commit", "-q", "-m", "start"]);
  await git(maria, ["push", "-q", "origin", "main"]);
  const here = await clone("me");

  await git(maria, ["checkout", "-q", "-b", BRANCH]);
  await rm(join(maria, "tray.rs"));
  await mkdir(join(maria, "widget"));
  await writeFile(join(maria, "widget", "tray.rs"), "pub struct Tray;\nimpl Tray {\n    pub fn open() {}\n}\n");
  await writeFile(join(maria, "icon.png"), png(2));
  await git(maria, ["add", "-A"]);
  await git(maria, ["commit", "-q", "-m", "Move the tray into widget/"]);
  await git(maria, ["push", "-q", "origin", BRANCH]);

  await git(here, ["checkout", "-q", "-b", BRANCH, "main"]);
  await writeFile(join(here, "tray.rs"), "fn tray() {\n    show();\n    reconnect_after_sleep();\n}\n");
  await writeFile(join(here, "icon.png"), png(3));
  await git(here, ["commit", "-q", "-a", "-m", "FX-63: Reconnect after sleep"]);
  await git(here, ["fetch", "-q", "origin", BRANCH]);
  await git(here, ["merge", "--no-commit", "--no-ff", `origin/${BRANCH}`]).catch(() => undefined);
  const conflicting = (await git(here, ["diff", "--name-only", "--diff-filter=U"])).split("\n");
  const choices = await wholeFileConflicts(here, conflicting, async () => false);

  const state: AppState = initialState();
  state.settings.defaultHarness = "claude";
  state.epics.push({
    id: "e6",
    title: "Check office compute from a tray widget",
    resolving: { base: "team", target: "", files: conflicting, since: "", taskId: "", folder: here, shared: true, choices },
  } as unknown as Epic);
  return { here, state, data: join(root, "data") };
}

type Ask = typeof askInCapsule;
const command = { command: "claude", args: [] } as never;

/** A model that answers `text`, and remembers what it was shown. */
function model(text: string) {
  const shown: string[] = [];
  const ask: Ask = async (_dataDir, _state, question) => {
    shown.push(question.context);
    return { harness: "claude", model: "claude-sonnet-5-5", text };
  };
  return { ask, shown };
}

/** No worker runtime is connected on this computer. */
const unconnected = (state: AppState, data: string) =>
  new TeamFileAdviser({
    dataDir: data,
    state: () => state,
    resolveCommand: async () => {
      throw new Error("Connect claude in Workers.");
    },
  });

test("with no worker runtime connected, each side's change is told from Git's history", async (t) => {
  const { state, data } = await halfMerged(t);
  const adviser = unconnected(state, data);

  const advice = await adviser.advise("e6");

  assert.equal(advice.model, undefined);
  assert.deepEqual(
    advice.files.map(({ file, mine, theirs, suggest }) => ({ file, mine, theirs, suggest })),
    [
      {
        file: "icon.png",
        mine: "Changed in “FX-63: Reconnect after sleep”",
        theirs: "Changed by Maria in “Move the tray into widget/”",
        suggest: undefined,
      },
      {
        file: "tray.rs",
        mine: "Changed in “FX-63: Reconnect after sleep”",
        theirs: "Deleted by Maria in “Move the tray into widget/”",
        suggest: undefined,
      },
    ],
  );
});

test("an image both sides replaced comes with both pictures to look at", async (t) => {
  const { state, data } = await halfMerged(t);
  const [icon, tray] = (await unconnected(state, data).advise("e6")).files;

  assert.equal(icon.pictures?.mine, `data:image/png;base64,${png(3).toString("base64")}`);
  assert.equal(icon.pictures?.theirs, `data:image/png;base64,${png(2).toString("base64")}`);
  assert.equal(tray.pictures, undefined);
});

test("the model reads what both sides did and its answer is what the person gets", async (t) => {
  const { state, data } = await halfMerged(t);
  const answer = model(
    JSON.stringify({
      files: [
        {
          file: "tray.rs",
          mine: "Added a reconnect after sleep.",
          theirs: "Moved the tray to widget/tray.rs.",
          suggest: "theirs",
          why: "Your team's tray is the one the widget uses. Your reconnect then needs redoing in widget/tray.rs.",
        },
        { file: "icon.png", mine: "Drew a new icon", theirs: "Drew a new icon", suggest: null, why: "" },
      ],
    }),
  );
  const adviser = new TeamFileAdviser({
    dataDir: data,
    state: () => state,
    resolveCommand: async () => command,
    ask: answer.ask,
  });

  const advice = await adviser.advise("e6");

  assert.equal(advice.model, "claude-sonnet-5-5");
  const tray = advice.files.find((item) => item.file === "tray.rs");
  assert.deepEqual(
    { mine: tray?.mine, theirs: tray?.theirs, suggest: tray?.suggest, why: tray?.why },
    {
      mine: "Added a reconnect after sleep",
      theirs: "Moved the tray to widget/tray.rs",
      suggest: "theirs",
      why: "Your team's tray is the one the widget uses. Your reconnect then needs redoing in widget/tray.rs.",
    },
  );
  const icon = advice.files.find((item) => item.file === "icon.png");
  assert.equal(icon?.suggest, undefined, "two pictures nothing tells apart get no suggestion");

  const shown = JSON.parse(answer.shown[0]);
  assert.equal(shown.goal, "Check office compute from a tray widget");
  const shownTray = shown.files.find((item: { file: string }) => item.file === "tray.rs");
  assert.match(shownTray.mine.diff, /\+\s+reconnect_after_sleep\(\);/);
  assert.equal(shownTray.theirs.did, "deleted");
  assert.deepEqual(shownTray.theirs.commits, [{ subject: "Move the tray into widget/", author: "Maria" }]);
  assert.deepEqual(shownTray.theirs.addedInTheSameCommit, ["widget/tray.rs"]);
  const shownIcon = shown.files.find((item: { file: string }) => item.file === "icon.png");
  assert.equal(shownIcon.binary, true);
  assert.equal(shownIcon.mine.diff, undefined);
});

test("work the suggestion would drop comes with who redoes it, where there is a change to redo", async (t) => {
  const { state, data } = await halfMerged(t);
  const redo = "adds your reconnect after sleep to widget/tray.rs.";
  const answer = model(
    JSON.stringify({
      files: [
        { file: "tray.rs", mine: "a", theirs: "b", suggest: "theirs", why: "c", redo },
        // A picture has no change a worker could redo.
        { file: "icon.png", mine: "d", theirs: "e", suggest: "theirs", why: "f", redo: "redraws your dot" },
      ],
    }),
  );
  const asked: string[] = [];
  const adviser = new TeamFileAdviser({
    dataDir: data,
    state: () => state,
    resolveCommand: async () => command,
    ask: answer.ask,
    redoBy: async (epicId, file) => (asked.push(`${epicId} ${file}`), "FX-63"),
  });

  const advice = await adviser.advise("e6");

  const byFile = Object.fromEntries(advice.files.map((item) => [item.file, item.redo]));
  assert.deepEqual(byFile["tray.rs"], {
    what: "adds your reconnect after sleep to widget/tray.rs",
    by: "FX-63",
  });
  assert.equal(byFile["icon.png"], undefined);
  assert.deepEqual(asked, ["e6 tray.rs"]);
});

test("keeping your file when your team only deleted theirs leaves nothing to redo", async (t) => {
  const { state, data } = await halfMerged(t);
  const answer = model(
    JSON.stringify({
      files: [{ file: "tray.rs", mine: "a", theirs: "b", suggest: "mine", why: "c", redo: "deletes it again" }],
    }),
  );
  const adviser = new TeamFileAdviser({
    dataDir: data,
    state: () => state,
    resolveCommand: async () => command,
    ask: answer.ask,
  });

  const tray = (await adviser.advise("e6")).files.find((item) => item.file === "tray.rs");

  assert.equal(tray?.suggest, "mine");
  assert.equal(tray?.redo, undefined);
});

test("the model is asked once for a merge, however often the goal is opened", async (t) => {
  const { state, data } = await halfMerged(t);
  const answer = model(
    JSON.stringify({ files: [{ file: "tray.rs", mine: "a", theirs: "b", suggest: "mine", why: "c" }] }),
  );
  const adviser = new TeamFileAdviser({
    dataDir: data,
    state: () => state,
    resolveCommand: async () => command,
    ask: answer.ask,
  });

  const [first, again] = await Promise.all([adviser.advise("e6"), adviser.advise("e6")]);
  await adviser.advise("e6");

  assert.equal(answer.shown.length, 1);
  assert.deepEqual(first, again);
});

test("what the history says comes at once, without asking the model", async (t) => {
  const { state, data } = await halfMerged(t);
  const answer = model("{}");
  const adviser = new TeamFileAdviser({
    dataDir: data,
    state: () => state,
    resolveCommand: async () => command,
    ask: answer.ask,
  });

  const advice = await adviser.advise("e6", "history");

  assert.equal(answer.shown.length, 0);
  assert.deepEqual(advice.files.map((item) => item.theirs), [
    "Changed by Maria in “Move the tray into widget/”",
    "Deleted by Maria in “Move the tray into widget/”",
  ]);
  assert.ok(advice.files[0].pictures?.mine);
});

test("once a file is picked, the advice for the rest is the one already given", async (t) => {
  const { state, data } = await halfMerged(t);
  const answer = model(
    JSON.stringify({
      files: [
        { file: "tray.rs", mine: "a", theirs: "b", suggest: "mine", why: "c" },
        { file: "icon.png", mine: "d", theirs: "e", suggest: "theirs", why: "f" },
      ],
    }),
  );
  const adviser = new TeamFileAdviser({
    dataDir: data,
    state: () => state,
    resolveCommand: async () => command,
    ask: answer.ask,
  });
  await adviser.advise("e6");

  const resolving = state.epics[state.epics.length - 1].resolving!;
  resolving.choices = resolving.choices!.filter((choice) => choice.file === "icon.png");
  const rest = await adviser.advise("e6");

  assert.equal(answer.shown.length, 1);
  assert.deepEqual(rest.files.map(({ file, suggest }) => ({ file, suggest })), [
    { file: "icon.png", suggest: "theirs" },
  ]);
});

test("an answer MemCode can't read, or a model that fails, leaves the history's lines and is asked again next time", async (t) => {
  const { state, data } = await halfMerged(t);
  const chatty = model("I would keep yours, probably.");
  const adviser = new TeamFileAdviser({
    dataDir: data,
    state: () => state,
    resolveCommand: async () => command,
    ask: chatty.ask,
  });

  const advice = await adviser.advise("e6");
  await adviser.advise("e6");

  assert.equal(advice.model, undefined);
  assert.equal(advice.files[1].theirs, "Deleted by Maria in “Move the tray into widget/”");
  assert.equal(chatty.shown.length, 2);
});

test("a goal with no file waiting has no advice, and asks nobody", async (t) => {
  const { state, data } = await halfMerged(t);
  delete state.epics[state.epics.length - 1].resolving!.choices;
  const answer = model("{}");
  const adviser = new TeamFileAdviser({ dataDir: data, state: () => state, ask: answer.ask });

  assert.deepEqual(await adviser.advise("e6"), { files: [] });
  assert.equal(answer.shown.length, 0);
});

test("only what the model says about the waiting files is taken, cut to a line", () => {
  const history = [{ file: "tray.rs", mine: "Changed", theirs: "Deleted" }];
  const told = readAdvice(
    'Here you go:\n{"files":[' +
      '{"file":"tray.rs","mine":"Added a\\n reconnect   after sleep","theirs":"' +
      "x".repeat(400) +
      '","suggest":"both","why":"**Keep** it."},' +
      '{"file":"../secrets","mine":"m","theirs":"t","suggest":"mine","why":"w"}]}',
    history,
  );

  assert.equal(told?.length, 1);
  assert.equal(told?.[0].mine, "Added a reconnect after sleep");
  assert.equal(told?.[0].theirs.length, 140);
  assert.equal(told?.[0].suggest, undefined, "a suggestion that is neither side is none");
  assert.equal(told?.[0].why, undefined, "without a suggestion there is nothing to give a reason for");

  assert.equal(readAdvice("no json here", history), undefined);
  assert.equal(readAdvice('{"files":[{"file":"other.rs","mine":"m","theirs":"t"}]}', history), undefined);
});
