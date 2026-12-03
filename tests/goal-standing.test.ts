import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initialState } from "../src/seed";
import type { AppState, Epic, WorkItem } from "../src/shared";
import type { EpicPullRequest } from "../src/pull-request";
import {
  goalCounts,
  goalLocation,
  mergeCommitUrl,
  shippedPullRequest,
  type GoalLocalFacts,
  type GoalLocationInput,
  type PullRequestCheck,
} from "../src/goal-standing";
import { git } from "../runtime/local";
import {
  GoalStandings,
  dueForCheck,
  readCheck,
  readLocalFacts,
  type RawPullRequestView,
} from "../runtime/goal-standing";

const AT = "2026-12-03T10:00:00.000Z";
const MERGE = "4f0c3a1b2c3d4e5f60718293a4b5c6d7e8f90a1b";

const facts = (patch: Partial<GoalLocalFacts> = {}): GoalLocalFacts => ({
  epicId: "e2",
  branch: "feat/bounded-workers",
  target: "main",
  edits: 0,
  unpushed: 0,
  neverPushed: false,
  targetAhead: 0,
  checkedAt: AT,
  ...patch,
});
const pullRequest = (patch: Partial<EpicPullRequest> = {}): EpicPullRequest => ({
  epicId: "e2",
  branch: "feat/bounded-workers",
  base: "main",
  number: 3,
  url: "https://github.com/acme/murmur/pull/3",
  state: "open",
  createdAt: AT,
  updatedAt: AT,
  ...patch,
});
const check = (patch: Partial<PullRequestCheck> = {}): PullRequestCheck => ({
  epicId: "e2",
  branch: "feat/bounded-workers",
  number: 3,
  url: "https://github.com/acme/murmur/pull/3",
  state: "open",
  conflicts: false,
  checkedAt: AT,
  ...patch,
});
const card = (patch: Partial<GoalLocationInput> = {}) =>
  goalLocation({
    epic: {},
    target: "main",
    started: true,
    local: facts(),
    readiness: { ready: 2, active: 0, isReady: true },
    ...patch,
  });
const texts = (lines: { text: string }[]) => lines.map((line) => line.text);

test("the header counts open and shipped goals apart", () => {
  assert.deepEqual(goalCounts([{}, { closedAt: AT }, {}, { closedAt: AT }]), {
    open: 2,
    shipped: 2,
  });
});

test("a PR that conflicts on GitHub says so, and the next step brings the target in", () => {
  const location = card({
    local: facts({ targetAhead: 0 }),
    pullRequest: pullRequest(),
    check: check({ conflicts: true }),
  });

  assert.deepEqual(texts(location.computer), ["Everything is pushed", "Has the latest main"]);
  assert.equal(location.github.text, "PR #3 conflicts with main");
  assert.equal(location.github.url, "https://github.com/acme/murmur/pull/3");
  assert.deepEqual(location.next, { kind: "bring-in", label: "Bring main into this goal" });
  assert.equal(location.needsUpdate?.kind, "conflicts");
  assert.equal(location.needsUpdate?.label, "Needs update · conflicts on GitHub");
});

test("local commits on an open PR ask for the update to be pushed", () => {
  const location = card({
    local: facts({ edits: 2, unpushed: 1 }),
    pullRequest: pullRequest(),
    check: check(),
  });

  assert.deepEqual(texts(location.computer), [
    "2 local edits, not committed",
    "1 commit not pushed",
    "Has the latest main",
  ]);
  assert.equal(location.github.text, "PR #3 open");
  assert.deepEqual(location.next, { kind: "pull-request", label: "Push the update" });
  assert.equal(location.needsUpdate, undefined);
});

test("a pushed, mergeable PR's next step is the merge, named with its direction", () => {
  const location = card({ pullRequest: pullRequest(), check: check() });

  assert.deepEqual(location.next, { kind: "pull-request", label: "Merge PR into main" });
});

test("a goal with no PR yet says so and offers to open one when its tasks are ready", () => {
  const location = card({ local: facts({ neverPushed: true, unpushed: 4 }) });

  assert.deepEqual(texts(location.computer), ["4 commits, not pushed yet", "Has the latest main"]);
  assert.equal(location.github.text, "No PR yet");
  assert.deepEqual(location.next, { kind: "pull-request", label: "Create pull request" });
});

test("nothing is guessed before Git and GitHub were asked", () => {
  const location = card({ local: undefined, pullRequest: pullRequest(), check: undefined });

  assert.deepEqual(location.computer, [{ text: "Not checked yet", tone: "muted", unknown: true }]);
  assert.equal(location.github.text, "PR #3 open · not checked yet");
  assert.equal(location.github.unknown, true);
});

test("Needs update shows only while it is true, and says the target moved ahead", () => {
  const flagged = { updateNeeded: { reason: "“Peer pairing” merged and changed 2 files this goal uses.", files: [], since: AT } };

  const behind = card({ epic: flagged, local: facts({ targetAhead: 5 }) });
  assert.equal(behind.needsUpdate?.kind, "target-ahead");
  assert.equal(behind.needsUpdate?.label, "Needs update · main moved ahead");
  assert.match(behind.needsUpdate?.detail ?? "", /Peer pairing/);
  assert.deepEqual(behind.next, { kind: "bring-in", label: "Bring main into this goal" });
  assert.deepEqual(texts(behind.computer).at(-1), "main has 5 newer commits");

  const broughtIn = card({ epic: flagged, local: facts({ targetAhead: 0 }) });
  assert.equal(broughtIn.needsUpdate, undefined, "main is in the branch already");
  assert.deepEqual(broughtIn.next, { kind: "pull-request", label: "Create pull request" });
});

test("running tasks are waited for before anything else", () => {
  const location = card({
    readiness: { ready: 0, active: 2, isReady: false },
    pullRequest: pullRequest(),
    check: check({ conflicts: true }),
  });

  assert.deepEqual(location.next, { kind: "wait", label: "Wait for 2 running tasks" });
});

test("a goal no worker has started has no local work to show", () => {
  const location = card({ started: false, local: undefined, readiness: { ready: 0, active: 0, isReady: false } });

  assert.deepEqual(texts(location.computer), ["No work here yet"]);
  assert.deepEqual(location.next, { kind: "none" });
});

test("a shipped goal links its pull request and the merge commit GitHub reported", () => {
  const merged = pullRequest({ epicId: "e1", branch: "feat/pairing", number: 2, url: "https://github.com/acme/murmur/pull/2", state: "merged" });
  const shipped = shippedPullRequest(
    [pullRequest({ epicId: "e1", branch: "feat/old", number: 1, state: "merged" }), merged],
    [check({ epicId: "e1", branch: "feat/pairing", number: 2, state: "merged", mergeCommit: MERGE })],
    { id: "e1" },
  );

  assert.equal(shipped.pullRequest, merged);
  assert.equal(shipped.mergeCommit, MERGE);
  assert.equal(
    mergeCommitUrl(merged.url, shipped.mergeCommit),
    `https://github.com/acme/murmur/commit/${MERGE}`,
  );
  assert.equal(mergeCommitUrl(merged.url, "not-a-sha"), undefined);
  assert.equal(mergeCommitUrl("https://evil.test/acme/murmur/pull/2", MERGE), undefined);
});

test("a goal merged from the PR sheet shows its merge commit before GitHub is asked", () => {
  const merged = pullRequest({
    epicId: "e1",
    branch: "feat/pairing",
    number: 2,
    url: "https://github.com/acme/murmur/pull/2",
    state: "merged",
    mergeCommit: MERGE,
  });

  assert.equal(shippedPullRequest([merged], [], { id: "e1" }).mergeCommit, MERGE);
  assert.deepEqual(dueForCheck([merged], [], Date.parse(AT)), [], "a known merge commit needs no look");
});

test("GitHub is asked only about pull requests due a look", () => {
  const now = Date.parse(AT);
  const open = pullRequest();
  const merged = pullRequest({ epicId: "e1", branch: "feat/pairing", number: 2, state: "merged" });
  const mergedKnown = pullRequest({ epicId: "e3", branch: "feat/handoff", number: 1, state: "merged" });
  const records = [open, merged, mergedKnown, pullRequest({ epicId: "e4", number: undefined, url: undefined, state: undefined })];
  const fresh = [
    check({ checkedAt: new Date(now - 60_000).toISOString() }),
    check({ epicId: "e3", branch: "feat/handoff", number: 1, state: "merged", mergeCommit: MERGE }),
  ];

  assert.deepEqual(dueForCheck(records, fresh, now), [merged], "only the merge commit nobody asked for");
  assert.deepEqual(
    dueForCheck(records, [check({ checkedAt: new Date(now - 10 * 60_000).toISOString() })], now).map((item) => item.number),
    [3, 2, 1],
    "a stale check is due again",
  );
  assert.deepEqual(dueForCheck(records, fresh, now, true), [open, merged], "Refresh asks again, but a known merge commit stays");
});

test("GitHub's answer is read without inventing a merge commit", () => {
  const raw: RawPullRequestView = { number: 3, url: "https://github.com/acme/murmur/pull/3", state: "OPEN", mergeStateStatus: "DIRTY", mergeCommit: null };
  assert.deepEqual(readCheck(raw, pullRequest(), AT), check({ conflicts: true }));
  const merged = readCheck({ ...raw, state: "MERGED", mergeStateStatus: "UNKNOWN", mergeCommit: { oid: MERGE } }, pullRequest(), AT);
  assert.equal(merged.state, "merged");
  assert.equal(merged.conflicts, false);
  assert.equal(merged.mergeCommit, MERGE);
  assert.equal(readCheck({ ...raw, state: "MERGED", mergeCommit: { oid: "zz" } }, pullRequest(), AT).mergeCommit, undefined);
});

async function repository(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "memcode-goal-standing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const project = join(root, "project");
  const commit = (cwd: string, message: string) =>
    git(cwd, ["-c", "user.email=a@b.c", "-c", "user.name=A", "commit", "--allow-empty", "-m", message]);
  await git(root, ["init", "--bare", "--initial-branch=main", origin]);
  await mkdir(project);
  await git(project, ["init", "--initial-branch=main"]);
  await commit(project, "start");
  await git(project, ["remote", "add", "origin", origin]);
  await git(project, ["push", "-q", "origin", "main"]);
  await git(project, ["checkout", "-q", "-b", "feat/bounded-workers"]);
  return { root, project, origin, commit };
}

test("Git on this computer: edits, commits not pushed, and whether the target is in", async (t) => {
  const repo = await repository(t);
  const goal = { id: "e2", branch: "feat/bounded-workers" };
  await repo.commit(repo.project, "one");
  await repo.commit(repo.project, "two");
  await writeFile(join(repo.project, "draft.rs"), "fn main() {}\n");

  const never = await readLocalFacts(repo.project, goal, "main");
  assert.equal(never?.neverPushed, true);
  assert.equal(never?.unpushed, 2);
  assert.equal(never?.edits, 1);
  assert.equal(never?.targetAhead, 0);

  await git(repo.project, ["push", "-q", "origin", "feat/bounded-workers"]);
  await repo.commit(repo.project, "three");
  // main moves on: another goal merged.
  await git(repo.project, ["checkout", "-q", "main"]);
  await repo.commit(repo.project, "elsewhere");
  await git(repo.project, ["push", "-q", "origin", "main"]);
  await git(repo.project, ["checkout", "-q", "feat/bounded-workers"]);

  const pushed = await readLocalFacts(repo.project, goal, "main");
  assert.equal(pushed?.neverPushed, false);
  assert.equal(pushed?.unpushed, 1);
  assert.equal(pushed?.targetAhead, 1);
  assert.equal(await readLocalFacts(repo.project, { id: "x", branch: "feat/missing" }, "main"), undefined);
});

function standingsState(project: string): AppState {
  const seed = initialState();
  const goal: Epic = {
    ...seed.epics[0],
    id: "e2",
    projectId: "p1",
    branch: "feat/bounded-workers",
    baseBranch: "main",
    updateNeeded: { reason: "“Peer pairing” merged.", files: ["src/worker.rs"], since: AT },
  };
  delete goal.closedAt;
  const task: WorkItem = {
    ...seed.tasks[0],
    id: "t1",
    epicId: "e2",
    projectId: "p1",
    stage: "review",
    run: { ...seed.tasks[0].run, state: "finished", workspace: project, branch: goal.branch, sessionId: "s" },
  };
  return {
    ...seed,
    projects: [{ ...seed.projects[0], id: "p1", path: project, example: false }],
    epics: [goal],
    tasks: [task],
    pullRequests: [pullRequest()],
  } as AppState;
}

test("a goal that has the target already loses a stale Needs update", async (t) => {
  const repo = await repository(t);
  const state = standingsState(repo.project);
  let saved = 0;
  const standings = new GoalStandings({ state: () => state, changed: async () => void saved++ });

  const facts = await standings.local("p1");

  assert.equal(facts.length, 1);
  assert.equal(facts[0].targetAhead, 0);
  assert.equal(state.epics[0].updateNeeded, undefined);
  assert.equal(saved, 1);
});

test("GitHub is asked once, kept in the project's state, and asked again on Refresh", async (t) => {
  const repo = await repository(t);
  const state = standingsState(repo.project);
  const asked: string[] = [];
  const standings = new GoalStandings({
    state: () => state,
    changed: async () => {},
    findGitHubCli: async () => ({ command: "gh", prefix: [] }),
    viewPullRequest: async (_cli, _cwd, ref) => {
      asked.push(ref);
      return { number: 3, url: "https://github.com/acme/murmur/pull/3", state: "OPEN", mergeStateStatus: "DIRTY" };
    },
  });

  assert.deepEqual(await standings.checkGitHub("p1"), { checked: 1 });
  assert.deepEqual(await standings.checkGitHub("p1"), { checked: 0 }, "fresh enough");
  assert.deepEqual(await standings.checkGitHub("p1", true), { checked: 1 });

  assert.deepEqual(asked, ["3", "3"]);
  assert.equal(state.pullRequestChecks?.length, 1);
  assert.equal(state.pullRequestChecks?.[0].conflicts, true);
});

test("without the GitHub CLI nothing is recorded and the card can say why", async (t) => {
  const repo = await repository(t);
  const state = standingsState(repo.project);
  const standings = new GoalStandings({
    state: () => state,
    changed: async () => {},
    findGitHubCli: async () => null,
  });

  const result = await standings.checkGitHub("p1");

  assert.equal(result.checked, 0);
  assert.match(result.unavailable ?? "", /GitHub CLI/);
  assert.equal(state.pullRequestChecks, undefined);
});

test("a merge GitHub has and MemCode doesn't yet is handed to the merge bookkeeping", async (t) => {
  const repo = await repository(t);
  const state = standingsState(repo.project);
  const noticed: string[] = [];
  const standings = new GoalStandings({
    state: () => state,
    changed: async () => {},
    findGitHubCli: async () => ({ command: "gh", prefix: [] }),
    viewPullRequest: async () => ({ number: 3, url: "https://github.com/acme/murmur/pull/3", state: "MERGED", mergeCommit: { oid: MERGE } }),
    noticeMerges: async (projectId) => void noticed.push(projectId),
  });

  await standings.checkGitHub("p1");

  assert.deepEqual(noticed, ["p1"]);
  assert.equal(state.pullRequestChecks?.[0].mergeCommit, MERGE);
});
