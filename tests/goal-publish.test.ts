import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  });
  const publisher = new GoalPublisher({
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
