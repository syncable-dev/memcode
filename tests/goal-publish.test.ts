import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { git } from "../runtime/local";
import { commitTaskFiles, shareBranch } from "../runtime/goal-publish";

const BRANCH = "feat/tray-widget";

/** Two computers with their own copy of one goal branch, and the remote they share. */
async function twoComputers(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "memcode-goal-publish-"));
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
  const mac = await clone("mac");
  await git(mac, ["checkout", "-q", "-b", "main"]).catch(() => undefined);
  await writeFile(join(mac, "poll.rs"), "fn poll() {}\n");
  await writeFile(join(mac, "tray.rs"), "fn tray() {}\n");
  await git(mac, ["add", "-A"]);
  await git(mac, ["commit", "-q", "-m", "start"]);
  await git(mac, ["push", "-q", "origin", "main"]);
  const pc = await clone("pc");
  for (const folder of [mac, pc]) await git(folder, ["checkout", "-q", "-b", BRANCH, "main"]);
  return { mac, pc, origin };
}

const subjects = async (cwd: string, range = "main..HEAD") =>
  (await git(cwd, ["log", "--format=%s", "--reverse", range])).split("\n").filter(Boolean);
const filesOf = async (cwd: string, commit: string) =>
  (await git(cwd, ["show", "--format=", "--name-only", commit])).split("\n").filter(Boolean).sort();

test("each finished task's files are committed on their own; a file two tasks changed goes with the later one", async (t) => {
  const { mac } = await twoComputers(t);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await writeFile(join(mac, "tray.rs"), "fn tray() { slots(); }\n");
  await writeFile(join(mac, "slots.rs"), "fn slots() {}\n");
  await writeFile(join(mac, "notes.txt"), "someone's scratch file\n");

  const commits = await commitTaskFiles(mac, [
    { identifier: "FX-62", title: "Show slots", finishedAt: "2026-12-03T11:00:00Z", files: ["tray.rs", "slots.rs"] },
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs", "tray.rs"] },
  ]);

  assert.equal(commits, 2);
  assert.deepEqual(await subjects(mac), ["FX-61: Poll peers", "FX-62: Show slots"]);
  assert.deepEqual(await filesOf(mac, "HEAD~1"), ["poll.rs"]);
  assert.deepEqual(await filesOf(mac, "HEAD"), ["slots.rs", "tray.rs"]);
  // What no finished task changed stays as it was: uncommitted.
  assert.match(await git(mac, ["status", "--porcelain"]), /notes\.txt/);
});

test("a task that changed nothing, or whose files are gone, makes no commit", async (t) => {
  const { mac } = await twoComputers(t);
  const commits = await commitTaskFiles(mac, [
    { identifier: "FX-70", title: "Nothing", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs", "never-existed.rs"] },
  ]);
  assert.equal(commits, 0);
  assert.deepEqual(await subjects(mac), []);
});

test("a deleted file is committed as deleted", async (t) => {
  const { mac } = await twoComputers(t);
  await rm(join(mac, "tray.rs"));
  await commitTaskFiles(mac, [
    { identifier: "FX-63", title: "Drop the tray", finishedAt: "2026-12-03T10:00:00Z", files: ["tray.rs"] },
  ]);
  assert.deepEqual(await subjects(mac), ["FX-63: Drop the tray"]);
  assert.equal(await git(mac, ["status", "--porcelain"]), "");
});

test("the first computer to finish publishes the branch", async (t) => {
  const { mac, origin } = await twoComputers(t);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
  ]);

  const result = await shareBranch(mac, { remote: "origin", branch: BRANCH });

  assert.equal(result.state, "published");
  assert.equal(
    await git(origin, ["rev-parse", `refs/heads/${BRANCH}`]),
    await git(mac, ["rev-parse", "HEAD"]),
  );
});

test("the second computer brings the first one's work in, then publishes both", async (t) => {
  const { mac, pc, origin } = await twoComputers(t);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
  ]);
  await shareBranch(mac, { remote: "origin", branch: BRANCH });

  await writeFile(join(pc, "tray.rs"), "fn tray() { slots(); }\n");
  await commitTaskFiles(pc, [
    { identifier: "FX-62", title: "Show slots", finishedAt: "2026-12-03T11:00:00Z", files: ["tray.rs"] },
  ]);
  const result = await shareBranch(pc, { remote: "origin", branch: BRANCH });

  assert.deepEqual({ state: result.state, broughtIn: result.state === "published" && result.broughtIn }, {
    state: "published",
    broughtIn: true,
  });
  assert.equal(await readFile(join(pc, "poll.rs"), "utf8"), "fn poll() { timeout(); }\n");
  const published = await subjects(origin, `main..refs/heads/${BRANCH}`);
  assert.ok(published.includes("FX-61: Poll peers") && published.includes("FX-62: Show slots"));
  // Nothing was rewritten: the first computer's commit is still in the branch.
  await git(origin, ["merge-base", "--is-ancestor", await git(mac, ["rev-parse", "HEAD"]), `refs/heads/${BRANCH}`]);
});

test("the same lines changed on both computers: the conflict stays in the folder and nothing is pushed", async (t) => {
  const { mac, pc, origin } = await twoComputers(t);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
  ]);
  await shareBranch(mac, { remote: "origin", branch: BRANCH });
  const first = await git(origin, ["rev-parse", `refs/heads/${BRANCH}`]);

  await writeFile(join(pc, "poll.rs"), "fn poll() { retry(); }\n");
  await commitTaskFiles(pc, [
    { identifier: "FX-62", title: "Retry polls", finishedAt: "2026-12-03T11:00:00Z", files: ["poll.rs"] },
  ]);
  const result = await shareBranch(pc, { remote: "origin", branch: BRANCH });

  assert.equal(result.state, "conflicts");
  assert.deepEqual(result.state === "conflicts" && result.files, ["poll.rs"]);
  assert.match(await readFile(join(pc, "poll.rs"), "utf8"), /<<<<<<<[\s\S]*timeout[\s\S]*>>>>>>>/);
  assert.equal(await git(origin, ["rev-parse", `refs/heads/${BRANCH}`]), first);
});

test("a branch that is already published and has nothing new says so", async (t) => {
  const { mac } = await twoComputers(t);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
  ]);
  await shareBranch(mac, { remote: "origin", branch: BRANCH });
  assert.equal((await shareBranch(mac, { remote: "origin", branch: BRANCH })).state, "current");
});

test("edits nobody committed that the incoming work would overwrite hold the bring-in", async (t) => {
  const { mac, pc } = await twoComputers(t);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
  ]);
  await shareBranch(mac, { remote: "origin", branch: BRANCH });

  await writeFile(join(pc, "tray.rs"), "fn tray() { slots(); }\n");
  await commitTaskFiles(pc, [
    { identifier: "FX-62", title: "Show slots", finishedAt: "2026-12-03T11:00:00Z", files: ["tray.rs"] },
  ]);
  await writeFile(join(pc, "poll.rs"), "fn poll() { half_done(); }\n");
  const result = await shareBranch(pc, { remote: "origin", branch: BRANCH });

  assert.equal(result.state, "held");
  assert.equal(await readFile(join(pc, "poll.rs"), "utf8"), "fn poll() { half_done(); }\n");
});

/* The publisher: what happens when a worker's turn ends on a project that publishes. */

import { GoalPublisher } from "../runtime/goal-publish";
import { GoalUpdates } from "../runtime/goal-updates";
import type { AppState, Epic, WorkItem } from "../src/shared";

function publishing(folder: string, extra: { publish?: boolean } = {}) {
  const epic = {
    id: "e6",
    projectId: "p1",
    identifier: "EP-06",
    title: "Tray widget",
    branch: BRANCH,
    baseBranch: "main",
  } as Epic;
  const task = (id: string, files: string[], patch: Partial<WorkItem["run"]> = {}) =>
    ({
      id,
      identifier: id.toUpperCase(),
      projectId: "p1",
      epicId: "e6",
      title: `Task ${id}`,
      stage: "review",
      files,
      run: {
        state: "finished",
        workspace: folder,
        branch: BRANCH,
        changeRunId: `run-${id}`,
        finishedAt: "2026-12-03T10:00:00Z",
        ...patch,
      },
    }) as unknown as WorkItem & { files: string[] };
  const state = {
    projects: [{ id: "p1", path: folder, ...(extra.publish === false ? {} : { publishAtFinish: true }) }],
    epics: [epic],
    tasks: [] as WorkItem[],
  } as unknown as AppState;
  const asked: [string, string][] = [];
  const opened: string[] = [];
  const readChanges = async (item: WorkItem) =>
    ({
      checkpoints: [{ files: (item as WorkItem & { files: string[] }).files.map((path) => ({ path })) }],
    }) as never;
  const updates = new GoalUpdates({
    state: () => state,
    changed: async () => {},
    askWorker: (item, text) => void asked.push([item.identifier, text]),
    readChanges,
    // Once the person settled what a worker can't, publishing carries on.
    teamWorkIn: (item) => publisher.workerEnded(item),
  });
  const publisher: GoalPublisher = new GoalPublisher({
    state: () => state,
    changed: async () => {},
    readChanges,
    updates,
    pullRequestFor: async (epicId) => void opened.push(epicId),
  });
  return { state, epic, task, publisher, updates, asked, opened };
}

test("a project that doesn't publish at finish is left alone", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac, { publish: false });
  const done = f.task("fx-61", ["poll.rs"]);
  f.state.tasks.push(done);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");

  await f.publisher.workerEnded(done);

  assert.deepEqual(await subjects(mac), []);
  await assert.rejects(git(origin, ["rev-parse", `refs/heads/${BRANCH}`]));
  assert.deepEqual(f.opened, []);
});

test("a finished task's work is committed, pushed, and the goal's pull request is asked for", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac);
  const done = f.task("fx-61", ["poll.rs"]);
  f.state.tasks.push(done);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");

  await f.publisher.workerEnded(done);

  assert.deepEqual(await subjects(origin, `main..refs/heads/${BRANCH}`), ["FX-61: Task fx-61"]);
  assert.deepEqual(f.opened, ["e6"]);
  assert.equal(f.epic.publishing?.state, "published");
  assert.equal(f.epic.publishing?.revision, await git(mac, ["rev-parse", "HEAD"]));
});

test("while another worker edits the goal here, nothing is committed or pushed yet", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac);
  const done = f.task("fx-61", ["poll.rs"]);
  const running = f.task("fx-62", ["tray.rs"], { state: "running", finishedAt: undefined });
  (running as WorkItem).stage = "working";
  f.state.tasks.push(done, running);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");

  await f.publisher.workerEnded(done);

  assert.deepEqual(await subjects(mac), []);
  await assert.rejects(git(origin, ["rev-parse", `refs/heads/${BRANCH}`]));
  assert.equal(f.epic.publishing?.state, "held");
  assert.match(f.epic.publishing?.reason ?? "", /FX-62/);
});

test("a worker that failed or was stopped publishes nothing", async (t) => {
  const { mac } = await twoComputers(t);
  const f = publishing(mac);
  const failed = f.task("fx-61", ["poll.rs"], { state: "failed" });
  f.state.tasks.push(failed);
  await writeFile(join(mac, "poll.rs"), "fn poll() { broken\n");

  await f.publisher.workerEnded(failed);

  assert.deepEqual(await subjects(mac), []);
  assert.equal(f.epic.publishing, undefined);
});

test("the same lines changed on another computer: the worker that just finished reconciles, then it is published", async (t) => {
  const { mac, pc, origin } = await twoComputers(t);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
  ]);
  await shareBranch(mac, { remote: "origin", branch: BRANCH });

  const f = publishing(pc);
  const done = f.task("fx-62", ["poll.rs"], { finishedAt: "2026-12-03T11:00:00Z" });
  f.state.tasks.push(done);
  await writeFile(join(pc, "poll.rs"), "fn poll() { retry(); }\n");
  await f.publisher.workerEnded(done);

  assert.equal(f.asked.length, 1);
  assert.equal(f.asked[0][0], "FX-62");
  assert.match(f.asked[0][1], /poll\.rs/);
  assert.equal(f.epic.resolving?.shared, true);
  assert.equal(f.epic.resolving?.taskId, "fx-62");
  assert.deepEqual(f.opened, []);

  // The worker edits the file so both changes stand, and its turn ends.
  await writeFile(join(pc, "poll.rs"), "fn poll() { timeout(); retry(); }\n");
  await f.updates.workerEnded(done);
  await f.publisher.workerEnded(done);

  assert.equal(f.epic.resolving, undefined);
  assert.equal(f.epic.baseRevision, undefined, "the goal's base is not its own remote branch");
  assert.equal(
    await git(origin, ["show", `refs/heads/${BRANCH}:poll.rs`]),
    "fn poll() { timeout(); retry(); }",
  );
  assert.deepEqual(f.opened, ["e6"]);
});

/* Where publishing could stall or mislead: a remote that can't be reached, a pull request that can't be opened, a worker that starts meanwhile. */

import { bringInTeamWork, joinPublishedBranch } from "../runtime/goal-publish";
import { EpicWorkspace } from "../runtime/epic-workspace";

test("a remote that can't be reached holds the publish and never stops a worker from starting", async (t) => {
  const { mac } = await twoComputers(t);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
  ]);
  await git(mac, ["remote", "set-url", "origin", join(mac, "..", "gone.git")]);

  const shared = await shareBranch(mac, { remote: "origin", branch: BRANCH });
  assert.equal(shared.state, "held");
  assert.match(shared.state === "held" ? shared.reason : "", /^Couldn't reach origin/);
  assert.equal(await bringInTeamWork(mac, BRANCH), false);
  assert.equal(await joinPublishedBranch(mac, "feat/someone-elses"), false);
});

test("a pull request that can't be opened doesn't take back that the work is published", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac);
  const done = f.task("fx-61", ["poll.rs"]);
  f.state.tasks.push(done);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  const publisher = new GoalPublisher({
    state: () => f.state,
    changed: async () => {},
    readChanges: async () => ({ checkpoints: [{ files: [{ path: "poll.rs" }] }] }) as never,
    updates: f.updates,
    pullRequestFor: async () => {
      throw new Error("gh: not logged in\nrun gh auth login");
    },
  });

  await publisher.workerEnded(done);

  assert.equal(await git(origin, ["rev-parse", `refs/heads/${BRANCH}`]), await git(mac, ["rev-parse", "HEAD"]));
  assert.equal(f.epic.publishing?.state, "published");
  assert.match(f.epic.publishing?.reason ?? "", /pull request.*gh: not logged in/);
});

test("a worker that starts while the publish waits its turn keeps its files: the publish holds", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac);
  const done = f.task("fx-61", ["poll.rs"]);
  const next = f.task("fx-62", ["tray.rs"], { state: "idle", finishedAt: undefined });
  (next as WorkItem).stage = "planned";
  f.state.tasks.push(done, next);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  const publisher = new GoalPublisher({
    state: () => f.state,
    changed: async () => {},
    readChanges: async () => ({ checkpoints: [{ files: [{ path: "poll.rs" }] }] }) as never,
    updates: f.updates,
    // The folder's turn comes after a worker was let in.
    exclusive: async (_projectId, work) => {
      next.run = { ...next.run, state: "preparing" };
      (next as WorkItem).stage = "working";
      return work();
    },
  });

  await publisher.workerEnded(done);

  assert.equal(f.epic.publishing?.state, "held");
  assert.deepEqual(await subjects(mac), []);
  await assert.rejects(git(origin, ["rev-parse", `refs/heads/${BRANCH}`]));
});

test("work in a project's folders takes turns", async () => {
  const workspaces = new EpicWorkspace(() => ({}) as AppState);
  const order: string[] = [];
  const slow = workspaces.exclusive("p1", async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    order.push("first");
  });
  const fast = workspaces.exclusive("p1", async () => void order.push("second"));
  const other = workspaces.exclusive("p2", async () => void order.push("other project"));
  await Promise.all([slow, fast, other]);
  assert.deepEqual(order, ["other project", "first", "second"]);
  // One that fails doesn't hold up the next.
  await assert.rejects(workspaces.exclusive("p1", async () => Promise.reject(new Error("no"))));
  await workspaces.exclusive("p1", async () => void order.push("after a failure"));
  assert.equal(order.at(-1), "after a failure");
});

/* Only work that builds is shared (ADR-0002, decision 8). */

import { mkdtemp as makeTemp } from "node:fs/promises";
import { buildRevision } from "../runtime/goal-build";
import type { BuildVerdict } from "../runtime/goal-build";

/** A publisher whose build answers as the test says, and that records what it was asked. */
function gated(
  f: ReturnType<typeof publishing>,
  build: (revision: string) => Promise<BuildVerdict | undefined>,
  extra: { exclusive?: boolean } = {},
) {
  const events: string[] = [];
  const asked: [string, string][] = [];
  const publisher = new GoalPublisher({
    state: () => f.state,
    changed: async () => {},
    readChanges: async (item) =>
      ({
        checkpoints: [{ files: (item as WorkItem & { files: string[] }).files.map((path) => ({ path })) }],
      }) as never,
    updates: f.updates,
    pullRequestFor: async (epicId) => void f.opened.push(epicId),
    askWorker: (item, text) => void asked.push([item.identifier, text]),
    build: async ({ revision }) => {
      events.push("build");
      return build(revision);
    },
    ...(extra.exclusive
      ? {
          exclusive: async <T,>(_projectId: string, work: () => Promise<T>) => {
            events.push("turn in");
            try {
              return await work();
            } finally {
              events.push("turn out");
            }
          },
        }
      : {}),
  });
  return { publisher, events, asked };
}

const green = (revision: string): BuildVerdict => ({
  state: "passed",
  revision,
  command: ["npm", "test"],
  exitCode: 0,
  durationMs: 1200,
});
const red = (revision: string): BuildVerdict => ({
  state: "failed",
  revision,
  command: ["npm", "test"],
  exitCode: 1,
  output: "error[E0425]: cannot find function `poll_peers` in this scope",
  durationMs: 900,
});

test("work that builds is pushed, and says it was built first", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac);
  const done = f.task("fx-61", ["poll.rs"]);
  f.state.tasks.push(done);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  const g = gated(f, async (revision) => green(revision), { exclusive: true });

  await g.publisher.workerEnded(done);

  const head = await git(mac, ["rev-parse", "HEAD"]);
  assert.equal(await git(origin, ["rev-parse", `refs/heads/${BRANCH}`]), head);
  assert.deepEqual(
    { state: f.epic.publishing?.state, revision: f.epic.publishing?.revision, built: f.epic.publishing?.built },
    { state: "published", revision: head, built: { command: ["npm", "test"], durationMs: 1200 } },
  );
  // The build runs with nobody kept out of the project's folders.
  assert.deepEqual(g.events, ["turn in", "turn out", "build", "turn in", "turn out"]);
  assert.deepEqual(f.opened, ["e6"]);
});

test("work that doesn't build is not pushed: the worker that just finished gets the output", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac);
  const done = f.task("fx-61", ["poll.rs"]);
  f.state.tasks.push(done);
  await writeFile(join(mac, "poll.rs"), "fn poll() { poll_peers(); }\n");
  const g = gated(f, async (revision) => red(revision));

  await g.publisher.workerEnded(done);

  await assert.rejects(git(origin, ["rev-parse", `refs/heads/${BRANCH}`]));
  assert.equal(f.epic.publishing?.state, "broken");
  assert.equal(f.epic.publishing?.taskId, "fx-61");
  assert.match(f.epic.publishing?.output ?? "", /poll_peers/);
  assert.equal(g.asked.length, 1);
  assert.equal(g.asked[0][0], "FX-61");
  assert.match(g.asked[0][1], /npm test[\s\S]*poll_peers/);
  assert.deepEqual(f.opened, []);
  // The task's own commit stays on this computer for its worker to go on from.
  assert.deepEqual(await subjects(mac), ["FX-61: Task fx-61"]);
});

test("a worker that fixes the build gets the work shared; one that can't after two tries leaves it to the person", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac);
  const done = f.task("fx-61", ["poll.rs"]);
  f.state.tasks.push(done);
  await writeFile(join(mac, "poll.rs"), "fn poll() { poll_peers(); }\n");
  let fixed = false;
  const g = gated(f, async (revision) => (fixed ? green(revision) : red(revision)));

  await g.publisher.workerEnded(done);
  await g.publisher.workerEnded(done);
  await g.publisher.workerEnded(done);
  assert.equal(g.asked.length, 2, "asked twice, then it waits for a person");
  assert.equal(f.epic.publishing?.state, "broken");
  assert.match(f.epic.publishing?.reason ?? "", /FX-61/);

  fixed = true;
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await g.publisher.workerEnded(done);
  assert.equal(f.epic.publishing?.state, "published");
  assert.equal(await git(origin, ["rev-parse", `refs/heads/${BRANCH}`]), await git(mac, ["rev-parse", "HEAD"]));
});

test("a project with no build and test command is shared unchecked, and says so", async (t) => {
  const { mac, origin } = await twoComputers(t);
  const f = publishing(mac);
  const done = f.task("fx-61", ["poll.rs"]);
  f.state.tasks.push(done);
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  const g = gated(f, async () => undefined);

  await g.publisher.workerEnded(done);

  assert.equal(await git(origin, ["rev-parse", `refs/heads/${BRANCH}`]), await git(mac, ["rev-parse", "HEAD"]));
  assert.equal(f.epic.publishing?.state, "published");
  assert.equal(f.epic.publishing?.built, undefined);
});

test("teammates' work that arrives during the build is brought in and built again before the push", async (t) => {
  const { mac, pc, origin } = await twoComputers(t);
  const f = publishing(pc);
  const done = f.task("fx-62", ["tray.rs"], { finishedAt: "2026-12-03T11:00:00Z" });
  f.state.tasks.push(done);
  await writeFile(join(pc, "tray.rs"), "fn tray() { slots(); }\n");
  const built: string[] = [];
  const g = gated(f, async (revision) => {
    built.push(revision);
    if (built.length === 1) {
      // While the first build runs, the other computer publishes.
      await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
      await commitTaskFiles(mac, [
        { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
      ]);
      await shareBranch(mac, { remote: "origin", branch: BRANCH });
    }
    return green(revision);
  });

  await g.publisher.workerEnded(done);

  assert.equal(built.length, 2);
  const head = await git(pc, ["rev-parse", "HEAD"]);
  assert.equal(built[1], head, "what is pushed is what was built");
  assert.equal(await git(origin, ["rev-parse", `refs/heads/${BRANCH}`]), head);
  assert.equal(f.epic.publishing?.state, "published");
});

test("a revision is built on a clean copy, and a failing command comes back with its output", async (t) => {
  const { mac } = await twoComputers(t);
  const data = await makeTemp(join(tmpdir(), "memcode-goal-build-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Poll peers", finishedAt: "2026-12-03T10:00:00Z", files: ["poll.rs"] },
  ]);
  const revision = await git(mac, ["rev-parse", "HEAD"]);
  // Not in the commit: a clean copy doesn't have it.
  await writeFile(join(mac, "local-only.txt"), "scratch\n");
  const check = (script: string) =>
    buildRevision({ path: mac, dataDir: data, revision, command: [process.execPath, "-e", script] });

  const passed = await check(
    "const fs=require('fs');process.exit(fs.readFileSync('poll.rs','utf8').includes('timeout')&&!fs.existsSync('local-only.txt')?0:1)",
  );
  assert.equal(passed?.state, "passed");
  assert.equal(passed?.revision, revision);

  const failed = await check("console.error('2 tests failed');process.exit(3)");
  assert.deepEqual([failed?.state, failed?.exitCode], ["failed", 3]);
  assert.match(failed?.output ?? "", /2 tests failed/);

  assert.equal(await buildRevision({ path: mac, dataDir: data, revision }), undefined);
  assert.equal((await git(mac, ["worktree", "list"])).split("\n").length, 1, "the clean copy is removed");
});

/* A file one side deleted or replaced whole: the person chooses, nothing is taken out. */

/** The Mac publishes `theirs`; the PC then finishes a task that did `mine`. */
async function disagreement(
  t: test.TestContext,
  theirs: (mac: string) => Promise<string[]>,
  mine: (pc: string) => Promise<string[]>,
) {
  const computers = await twoComputers(t);
  const { mac, pc } = computers;
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Theirs", finishedAt: "2026-12-03T10:00:00Z", files: await theirs(mac) },
  ]);
  await shareBranch(mac, { remote: "origin", branch: BRANCH });
  const f = publishing(pc);
  const done = f.task("fx-62", await mine(pc), { finishedAt: "2026-12-03T11:00:00Z" });
  f.state.tasks.push(done);
  await f.publisher.workerEnded(done);
  return { ...computers, f, done };
}
const deleteTray = async (folder: string) => (await rm(join(folder, "tray.rs")), ["tray.rs"]);
const changeTray = async (folder: string) => (
  await writeFile(join(folder, "tray.rs"), "fn tray() { slots(); }\n"), ["tray.rs"]
);
const onRemote = (origin: string, file: string) => git(origin, ["show", `refs/heads/${BRANCH}:${file}`]);

test("a file your team deleted and you changed waits for you, with their work still brought in", async (t) => {
  const { pc, f } = await disagreement(t, deleteTray, changeTray);

  assert.deepEqual(f.epic.resolving?.choices, [{ file: "tray.rs", mine: "changed", theirs: "deleted" }]);
  assert.deepEqual(f.asked, [], "no worker is asked: there is nothing in the file to reconcile");
  assert.equal(f.epic.publishing?.state, "held");
  assert.match(f.epic.publishing?.reason ?? "", /pick a version of 1 file/i);
  await git(pc, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
});

test("Keep mine keeps the changed file, and the goal is published", async (t) => {
  const { pc, origin, f } = await disagreement(t, deleteTray, changeTray);

  const result = await f.updates.chooseTeamFile("e6", "tray.rs", "mine");

  assert.deepEqual(result, { left: 0, merged: true });
  assert.equal(f.epic.resolving, undefined);
  assert.equal(await readFile(join(pc, "tray.rs"), "utf8"), "fn tray() { slots(); }\n");
  assert.equal(await onRemote(origin, "tray.rs"), "fn tray() { slots(); }");
  assert.equal(f.epic.publishing?.state, "published");
  assert.deepEqual(f.opened, ["e6"]);
});

test("Take theirs deletes the file as your team did, and the goal is published", async (t) => {
  const { pc, origin, f } = await disagreement(t, deleteTray, changeTray);

  await f.updates.chooseTeamFile("e6", "tray.rs", "theirs");

  await assert.rejects(readFile(join(pc, "tray.rs"), "utf8"));
  await assert.rejects(onRemote(origin, "tray.rs"));
  assert.equal(f.epic.publishing?.state, "published");
});

test("a file you deleted and your team changed: mine keeps it deleted, theirs brings their version", async (t) => {
  const kept = await disagreement(t, changeTray, deleteTray);
  assert.deepEqual(kept.f.epic.resolving?.choices, [{ file: "tray.rs", mine: "deleted", theirs: "changed" }]);
  await kept.f.updates.chooseTeamFile("e6", "tray.rs", "mine");
  await assert.rejects(onRemote(kept.origin, "tray.rs"));

  const taken = await disagreement(t, changeTray, deleteTray);
  await taken.f.updates.chooseTeamFile("e6", "tray.rs", "theirs");
  assert.equal(await readFile(join(taken.pc, "tray.rs"), "utf8"), "fn tray() { slots(); }\n");
  assert.equal(await onRemote(taken.origin, "tray.rs"), "fn tray() { slots(); }");
});

test("a file that isn't text and that both replaced is a choice too", async (t) => {
  const icon = (bytes: number[]) => async (folder: string) => (
    await writeFile(join(folder, "tray.rs"), Buffer.from([0, ...bytes])), ["tray.rs"]
  );
  const { pc, f } = await disagreement(t, icon([1, 2, 3]), icon([7, 8, 9]));
  assert.deepEqual(f.epic.resolving?.choices, [{ file: "tray.rs", mine: "changed", theirs: "changed" }]);
  await f.updates.chooseTeamFile("e6", "tray.rs", "theirs");
  assert.deepEqual([...(await readFile(join(pc, "tray.rs")))], [0, 1, 2, 3]);
});

test("after the choice, lines both sides changed in another file go to the worker", async (t) => {
  const { pc, origin, f, done } = await disagreement(
    t,
    async (mac) => {
      await rm(join(mac, "tray.rs"));
      await writeFile(join(mac, "poll.rs"), "fn poll() { timeout(); }\n");
      return ["tray.rs", "poll.rs"];
    },
    async (folder) => {
      await writeFile(join(folder, "tray.rs"), "fn tray() { slots(); }\n");
      await writeFile(join(folder, "poll.rs"), "fn poll() { retry(); }\n");
      return ["tray.rs", "poll.rs"];
    },
  );
  assert.deepEqual(f.epic.resolving?.choices?.map((choice) => choice.file), ["tray.rs"]);
  assert.deepEqual(f.asked, []);

  const result = await f.updates.chooseTeamFile("e6", "tray.rs", "mine");

  assert.deepEqual(result, { left: 0, asked: "FX-62" });
  assert.equal(f.asked.length, 1);
  assert.match(f.asked[0][1], /poll\.rs/);
  assert.doesNotMatch(f.asked[0][1], /tray\.rs/);
  assert.deepEqual(f.epic.resolving?.files, ["poll.rs"]);
  assert.equal(f.epic.resolving?.choices, undefined);

  // The worker reconciles the lines and ends; the merge is committed and published.
  await writeFile(join(pc, "poll.rs"), "fn poll() { timeout(); retry(); }\n");
  await f.updates.workerEnded(done);
  await f.publisher.workerEnded(done);
  assert.equal(await onRemote(origin, "poll.rs"), "fn poll() { timeout(); retry(); }");
  assert.equal(await onRemote(origin, "tray.rs"), "fn tray() { slots(); }");
});

/* Taking one version can drop work the other side still needs: its task's worker redoes it in the same merge. */

/** Maria moved the tray into widget.rs; here a task changed the old tray file. */
const moveTray = async (folder: string) => {
  await rm(join(folder, "tray.rs"));
  await writeFile(join(folder, "widget.rs"), "fn widget() { rows(); }\n");
  return ["tray.rs", "widget.rs"];
};

test("Take theirs with a redo: the task's worker gets the dropped change, and the merge waits for it", async (t) => {
  const { pc, origin, f, done } = await disagreement(t, moveTray, changeTray);

  const result = await f.updates.chooseTeamFile("e6", "tray.rs", "theirs", true);

  assert.deepEqual(result, { left: 0, asked: "FX-62", redoing: true });
  assert.equal(f.asked.length, 1);
  const [worker, brief] = f.asked[0];
  assert.equal(worker, "FX-62");
  assert.match(brief, /kept your team's version of tray\.rs/);
  assert.match(brief, /^\+fn tray\(\) \{ slots\(\); \}$/m, "the change that was dropped, as it was made");
  assert.match(brief, /Do not run git merge, commit/);
  assert.deepEqual(f.epic.resolving?.redo, [{ file: "tray.rs", kept: "theirs" }]);
  await git(pc, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
  assert.equal(f.epic.publishing?.state, "held");
  assert.equal(f.epic.publishing?.reason, undefined, "no longer waiting for a version to be picked");
  assert.equal(await onRemote(origin, "widget.rs"), "fn widget() { rows(); }", "nothing is pushed while it is redone");

  // The worker redoes it where the tray went and ends: one merge commit carries both.
  await writeFile(join(pc, "widget.rs"), "fn widget() { rows(); slots(); }\n");
  await f.updates.workerEnded(done);
  await f.publisher.workerEnded(done);
  assert.equal(f.epic.resolving, undefined);
  await assert.rejects(onRemote(origin, "tray.rs"));
  assert.equal(await onRemote(origin, "widget.rs"), "fn widget() { rows(); slots(); }");
  assert.equal(f.epic.publishing?.state, "published");
});

test("a redo goes to the task that made the change, not the one that happened to finish last", async (t) => {
  const { mac, pc } = await twoComputers(t);
  await commitTaskFiles(mac, [
    { identifier: "FX-61", title: "Theirs", finishedAt: "2026-12-03T10:00:00Z", files: await moveTray(mac) },
  ]);
  await shareBranch(mac, { remote: "origin", branch: BRANCH });
  const f = publishing(pc);
  const tray = f.task("fx-62", await changeTray(pc), { finishedAt: "2026-12-03T11:00:00Z" });
  await writeFile(join(pc, "poll.rs"), "fn poll() { retry(); }\n");
  const poll = f.task("fx-63", ["poll.rs"], { finishedAt: "2026-12-03T12:00:00Z" });
  f.state.tasks.push(tray, poll);
  await f.publisher.workerEnded(poll);
  assert.equal(f.epic.resolving?.taskId, "fx-63");

  const result = await f.updates.chooseTeamFile("e6", "tray.rs", "theirs", true);

  assert.equal(result.asked, "FX-62");
  assert.equal(f.epic.resolving?.taskId, "fx-62", "its end is what commits the merge");
});

test("a redo is left out when the dropped side has no change to carry over", async (t) => {
  const { origin, f } = await disagreement(t, deleteTray, changeTray);

  // Your team only deleted the file: keeping yours drops nothing of theirs that could be redone.
  const result = await f.updates.chooseTeamFile("e6", "tray.rs", "mine", true);

  assert.deepEqual(result, { left: 0, merged: true });
  assert.deepEqual(f.asked, []);
  assert.equal(await onRemote(origin, "tray.rs"), "fn tray() { slots(); }");
});

test("a redo whose worker stopped can be asked for again, or undone with the rest of the merge", async (t) => {
  const { pc, f, done } = await disagreement(t, moveTray, changeTray);
  await f.updates.chooseTeamFile("e6", "tray.rs", "theirs", true);
  done.run.state = "failed";
  await f.updates.workerEnded(done);
  await git(pc, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]);

  const again = await f.updates.resolveWithWorker("e6");

  assert.equal(again.asked, "FX-62");
  assert.equal(f.asked.length, 2);
  assert.match(f.asked[1][1], /^\+fn tray\(\) \{ slots\(\); \}$/m);

  await f.updates.undo("e6");
  assert.equal(f.epic.resolving, undefined);
  assert.equal(await readFile(join(pc, "tray.rs"), "utf8"), "fn tray() { slots(); }\n");
});

test("a worker that ends without changing anything has not redone it: nothing is merged or pushed", async (t) => {
  const { pc, origin, f, done } = await disagreement(t, moveTray, changeTray);
  await f.updates.chooseTeamFile("e6", "tray.rs", "theirs", true);

  // The worker ends its turn, and the folder is as it was when it was asked.
  await f.updates.workerEnded(done);
  await f.publisher.workerEnded(done);

  assert.deepEqual(f.epic.resolving?.redo, [{ file: "tray.rs", kept: "theirs" }]);
  await git(pc, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
  assert.equal(await onRemote(origin, "widget.rs"), "fn widget() { rows(); }", "your change is not dropped behind your back");

  // Asking again sends the change once more instead of calling the merge done.
  const again = await f.updates.resolveWithWorker("e6");
  assert.deepEqual([again.merged, again.asked], [false, "FX-62"]);
  assert.equal(f.asked.length, 2);
});

test("Merge without it is the person's way to drop the change after all", async (t) => {
  const { pc, origin, f, done } = await disagreement(t, moveTray, changeTray);
  await f.updates.chooseTeamFile("e6", "tray.rs", "theirs", true);
  await f.updates.workerEnded(done);

  await f.updates.mergeWithoutRedo("e6");

  assert.equal(f.epic.resolving, undefined);
  await assert.rejects(git(pc, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]));
  await assert.rejects(onRemote(origin, "tray.rs"));
  assert.equal(await onRemote(origin, "widget.rs"), "fn widget() { rows(); }");
  assert.equal(f.epic.publishing?.state, "published");

  await assert.rejects(f.updates.mergeWithoutRedo("e6"), /nothing waiting to be redone/i);
});

test("a file that isn't waiting for a choice can't be chosen, and Undo takes the team's work out again", async (t) => {
  const { pc, f } = await disagreement(t, deleteTray, changeTray);
  await assert.rejects(f.updates.chooseTeamFile("e6", "poll.rs", "mine"), /isn't waiting for a choice/);

  await f.updates.undo("e6");
  assert.equal(f.epic.resolving, undefined);
  await assert.rejects(git(pc, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]));
  assert.equal(await readFile(join(pc, "tray.rs"), "utf8"), "fn tray() { slots(); }\n");
});
