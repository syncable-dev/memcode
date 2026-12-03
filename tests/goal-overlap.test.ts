import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../runtime/local.ts";
import {
  classifyOverlap,
  GoalOverlaps,
  mergeTrialOutcome,
  overlapFingerprint,
  parseMergeConflicts,
  parseUnmergedPaths,
  trialMerge,
  type MergeAttempt,
} from "../runtime/goal-overlap.ts";
import {
  isDismissed,
  mergeWait,
  overlapSummary,
  type GoalOverlapRecord,
} from "../src/goal-overlap.ts";
import type { AppState, Epic, WorkItem } from "../src/shared.ts";
import type { EpicPullRequest } from "../src/pull-request.ts";

test("shared files are identical, differ, or only about to change", () => {
  const files = classifyOverlap(
    {
      changed: new Map<string, string | null | undefined>([
        ["src/peer.rs", "blob-1"],
        ["src/gone.rs", null],
        ["Cargo.toml", "blob-a"],
        ["src/binary.bin", undefined],
        ["src/only-left.rs", "blob-x"],
        ["src/declared-right.rs", "blob-q"],
      ]),
      declared: new Set(["src/planned.rs"]),
    },
    {
      changed: new Map<string, string | null | undefined>([
        ["src/peer.rs", "blob-1"],
        ["src/gone.rs", null],
        ["Cargo.toml", "blob-b"],
        ["src/binary.bin", undefined],
        ["src/only-right.rs", "blob-y"],
      ]),
      declared: new Set(["src/planned.rs", "src/declared-right.rs"]),
    },
  );
  assert.deepEqual(files, [
    { path: "Cargo.toml", kind: "differ" },
    // Content that could not be read is never called identical.
    { path: "src/binary.bin", kind: "differ" },
    { path: "src/declared-right.rs", kind: "planned" },
    { path: "src/gone.rs", kind: "identical" },
    { path: "src/peer.rs", kind: "identical" },
    { path: "src/planned.rs", kind: "planned" },
  ]);
  assert.deepEqual(
    classifyOverlap(
      { changed: new Map([["a.ts", "1"]]), declared: new Set() },
      { changed: new Map([["b.ts", "1"]]), declared: new Set() },
    ),
    [],
  );
});

test("the notice counts what is identical and what differs", () => {
  const other = { title: "Bounded workers" };
  const sixteen = [
    ...Array.from({ length: 9 }, (_, i) => ({ path: `same-${i}`, kind: "identical" as const })),
    ...Array.from({ length: 7 }, (_, i) => ({ path: `diff-${i}`, kind: "differ" as const })),
  ];
  assert.equal(
    overlapSummary(sixteen, other),
    "Shares 16 files with “Bounded workers” · 9 identical, 7 differ",
  );
  assert.equal(
    overlapSummary(
      [
        { path: "a", kind: "identical" },
        { path: "b", kind: "differ" },
        { path: "c", kind: "planned" },
      ],
      other,
    ),
    "Shares 3 files with “Bounded workers” · 1 identical, 1 differs, 1 about to change",
  );
  assert.equal(
    overlapSummary([{ path: "c", kind: "planned" }], other),
    "Shares 1 file with “Bounded workers” · 1 about to change",
  );
});

test("files about to change do not count as a change to the overlap", () => {
  const changed = [{ path: "Cargo.toml", kind: "differ" as const }];
  assert.equal(
    overlapFingerprint([...changed, { path: "src/x.rs", kind: "planned" }]),
    overlapFingerprint(changed),
  );
  assert.notEqual(
    overlapFingerprint([{ path: "Cargo.toml", kind: "identical" }]),
    overlapFingerprint(changed),
  );
});

test("unmerged paths and CONFLICT lines are read from Git's output", () => {
  assert.deepEqual(parseUnmergedPaths("src/b.rs\0a file.ts\0src/b.rs\0"), [
    "a file.ts",
    "src/b.rs",
  ]);
  assert.deepEqual(parseUnmergedPaths("one.ts\ntwo.ts\n"), ["one.ts", "two.ts"]);
  assert.deepEqual(parseUnmergedPaths(""), []);
  const output = [
    "Auto-merging Cargo.toml",
    "CONFLICT (content): Merge conflict in Cargo.toml",
    "CONFLICT (add/add): Merge conflict in src/worker.rs",
    "CONFLICT (modify/delete): docs/old.md deleted in HEAD and modified in 1a2b3c4 (MemCode merge check).  Version 1a2b3c4 (MemCode merge check) of docs/old.md left in tree.",
    "CONFLICT (rename/delete): src/a.ts renamed to src/b.ts in HEAD, but deleted in 1a2b3c4.",
    "Automatic merge failed; fix conflicts and then commit the result.",
  ].join("\n");
  assert.deepEqual(parseMergeConflicts(output), [
    "Cargo.toml",
    "docs/old.md",
    "src/b.ts",
    "src/worker.rs",
  ]);
  assert.deepEqual(parseMergeConflicts("Already up to date."), []);
});

test("a merge trial reports identical changes, a clean merge or conflicts", () => {
  const clean: MergeAttempt = { order: ["a", "b"], conflicts: [] };
  assert.deepEqual(mergeTrialOutcome([clean], ["x.ts", "y.ts"], new Set()), {
    outcome: "identical",
    files: ["x.ts", "y.ts"],
    order: ["a", "b"],
    bothOrders: false,
  });
  assert.equal(
    mergeTrialOutcome([clean], ["x.ts", "y.ts"], new Set(["y.ts"])).outcome,
    "clean",
  );
  // Nothing shared at all is a clean merge, not "identical".
  assert.equal(mergeTrialOutcome([clean], [], new Set()).outcome, "clean");
  assert.deepEqual(
    mergeTrialOutcome(
      [
        { order: ["a", "b"], conflicts: ["c.ts"] },
        { order: ["b", "a"], conflicts: [] },
      ],
      ["c.ts"],
      new Set(["c.ts"]),
    ),
    { outcome: "clean", files: ["c.ts"], order: ["b", "a"], bothOrders: true },
  );
  assert.deepEqual(
    mergeTrialOutcome(
      [
        { order: ["a", "b"], conflicts: ["c.ts"] },
        { order: ["b", "a"], conflicts: ["d.ts", "c.ts"] },
      ],
      ["c.ts", "d.ts"],
      new Set(["c.ts", "d.ts"]),
    ),
    { outcome: "conflicts", files: ["c.ts", "d.ts"], bothOrders: true },
  );
  assert.throws(
    () =>
      mergeTrialOutcome(
        [
          { order: ["a", "b"], conflicts: [], error: "refusing to merge unrelated histories" },
          { order: ["b", "a"], conflicts: [], error: "refusing to merge unrelated histories" },
        ],
        [],
        new Set(),
      ),
    /unrelated histories/,
  );
});

const goal = (id: string, title: string, branch: string, extra: Partial<Epic> = {}) =>
  ({
    id,
    projectId: "p1",
    identifier: id.toUpperCase(),
    title,
    description: "",
    phase: "now",
    color: "mint",
    order: 1,
    branch,
    baseBranch: "dev",
    ...extra,
  }) as Epic;

const record = (extra: Partial<GoalOverlapRecord> = {}): GoalOverlapRecord => ({
  id: "a@feat/handoff|b@feat/runtime",
  projectId: "p1",
  sides: [
    { epicId: "a", branch: "feat/handoff", baseRevision: "base-a" },
    { epicId: "b", branch: "feat/runtime", baseRevision: "base-b" },
  ],
  files: [
    { path: "Cargo.toml", kind: "differ" },
    { path: "src/peer.rs", kind: "identical" },
    { path: "src/next.rs", kind: "planned" },
  ],
  fingerprint: "f",
  seenAt: "2026-12-03T10:00:00.000Z",
  ...extra,
});

const merged = (epicId: string, branch: string): EpicPullRequest => ({
  epicId,
  branch,
  base: "dev",
  number: 2,
  state: "merged",
  mergedAt: "2026-12-03T11:00:00.000Z",
  createdAt: "2026-12-03T09:00:00.000Z",
  updatedAt: "2026-12-03T11:00:00.000Z",
});

test("a goal that shares code with one that merged brings its base in before merging", () => {
  const state = {
    projects: [{ id: "p1", path: null }],
    epics: [
      goal("a", "Peer handoff", "feat/handoff", { closedAt: "2026-12-03T11:00:00.000Z" }),
      goal("b", "Bounded workers", "feat/runtime", { baseRevision: "base-b" }),
    ],
    tasks: [],
    pullRequests: [merged("a", "feat/handoff")],
    goalOverlaps: [record()],
  } as unknown as AppState;
  let saved = 0;
  const overlaps = new GoalOverlaps({ state: () => state, changed: async () => void saved++ });
  assert.throws(
    () => overlaps.assertMergeable("b"),
    /Bring dev into “Bounded workers” before merging\. “Peer handoff” merged and changed 2 files this goal also changes\./,
  );
  const second = state.epics[1];
  // Files only about to change are not code that merged.
  assert.deepEqual(second.updateNeeded?.files, ["Cargo.toml", "src/peer.rs"]);
  assert.equal(state.goalOverlaps![0].merged?.epicId, "a");
  // Bringing the base in clears it, as Update from dev does; the same merge is not acted on again.
  delete second.updateNeeded;
  second.baseRevision = "with-handoff";
  assert.doesNotThrow(() => overlaps.assertMergeable("b"));
  assert.equal(second.updateNeeded, undefined);
  assert.ok(saved >= 1);
});

test("a goal that already brought a newer base in is not marked again", () => {
  const state = {
    projects: [{ id: "p1", path: null }],
    epics: [
      goal("a", "Peer handoff", "feat/handoff", { closedAt: "2026-12-03T11:00:00.000Z" }),
      goal("b", "Bounded workers", "feat/runtime", { baseRevision: "updated-since" }),
    ],
    tasks: [],
    pullRequests: [merged("a", "feat/handoff")],
    goalOverlaps: [record()],
  } as unknown as AppState;
  const overlaps = new GoalOverlaps({ state: () => state, changed: async () => {} });
  assert.doesNotThrow(() => overlaps.assertMergeable("b"));
  assert.equal(state.epics[1].updateNeeded, undefined);
});

test("a goal made to wait merges after the goal it waits for", () => {
  const epics = [
    goal("a", "Peer handoff", "feat/handoff"),
    goal("b", "Bounded workers", "feat/runtime"),
  ];
  const waiting = record({ choice: { kind: "depend", dependent: "b", at: "t", added: [] } });
  assert.equal(
    mergeWait({ epics, pullRequests: [], goalOverlaps: [waiting] }, "b"),
    "“Bounded workers” waits for “Peer handoff”. Merge “Peer handoff” first, then bring dev into this goal.",
  );
  assert.equal(mergeWait({ epics, pullRequests: [], goalOverlaps: [waiting] }, "a"), undefined);
  assert.equal(
    mergeWait(
      { epics, pullRequests: [merged("a", "feat/handoff")], goalOverlaps: [waiting] },
      "b",
    ),
    undefined,
  );
  // A Quick changes batch is marked with no files when anything merges; that alone does not hold it.
  const batch = goal("q", "Quick changes", "chore/quick", {
    updateNeeded: { reason: "dev changed.", files: [], since: "t" },
  });
  assert.equal(mergeWait({ epics: [batch] }, "q"), undefined);
});

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "memcode-goal-overlap-"));
  const repo = join(root, "repo");
  await git(root, ["init", "--initial-branch=dev", repo]);
  for (const [key, value] of [
    ["user.name", "Fixture"],
    ["user.email", "fixture@example.invalid"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
  ])
    await git(repo, ["config", key, value]);
  return { root, repo };
}

async function write(folder: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(folder, path, ".."), { recursive: true });
    await writeFile(join(folder, path), text);
  }
}

async function commit(folder: string, files: Record<string, string>, message: string) {
  await write(folder, files);
  await git(folder, ["add", "-A"]);
  await git(folder, ["commit", "-m", message]);
}

/** Two goals branched from the same dev, as in Murmur: both add some of the same paths. */
async function twoGoals() {
  const { root, repo } = await repository();
  await commit(
    repo,
    {
      "Cargo.toml": '[workspace]\nmembers = ["core"]\n',
      "README.md": "# Murmur\n",
      "core/lib.rs": "pub fn core() {}\n",
    },
    "Starter",
  );
  const start = await git(repo, ["rev-parse", "HEAD"]);
  const handoff = join(root, "handoff");
  const runtime = join(root, "runtime");
  await git(repo, ["worktree", "add", "-b", "feat/handoff", handoff, "dev"]);
  await git(repo, ["worktree", "add", "-b", "feat/runtime", runtime, "dev"]);
  await commit(
    handoff,
    {
      "Cargo.toml": '[workspace]\nmembers = ["core", "peer"]\n',
      "README.md": "# Murmur\n\nPeers hand work off.\n",
      "src/peer.rs": "pub fn peer() {}\n",
      "src/worker.rs": "pub fn work() {}\n",
      "src/next.rs": "pub fn next() {}\n",
      "src/handoff-only.rs": "pub fn only() {}\n",
    },
    "Handoff",
  );
  await commit(
    runtime,
    {
      "Cargo.toml": '[workspace]\nmembers = ["core", "worker"]\n',
      "src/worker.rs": "pub fn work(limit: u32) {}\n",
    },
    "Runtime",
  );
  // Not committed yet, and one file Git does not know about: both still count.
  await write(runtime, {
    "README.md": "# Murmur\n\nPeers hand work off.\n",
    "src/peer.rs": "pub fn peer() {}\n",
  });
  const epics = [
    goal("a", "Peer handoff", "feat/handoff", { baseRevision: start }),
    goal("b", "Bounded workers", "feat/runtime", { baseRevision: start }),
  ];
  const task = (id: string, epicId: string, extra: Partial<WorkItem>) =>
    ({
      id,
      identifier: id.toUpperCase(),
      projectId: "p1",
      epicId,
      title: id,
      stage: "review",
      messages: [],
      checklist: [],
      ...extra,
    }) as unknown as WorkItem;
  const state = {
    projects: [{ id: "p1", path: repo }],
    epics,
    tasks: [
      task("mc-1", "a", {
        run: { state: "finished", workspace: handoff, branch: "feat/handoff" },
      }),
      task("mc-2", "b", {
        stage: "working",
        run: { state: "running", workspace: runtime, branch: "feat/runtime" },
      }),
      task("mc-3", "b", { stage: "planned", run: { state: "idle" } }),
    ],
    fleetDeclarations: [
      {
        id: "d1",
        taskId: "mc-2",
        projectId: "p1",
        branch: "feat/runtime",
        symbols: ["src/next.rs::next"],
        kind: "change",
        plan: "Use the handoff's next step.",
        declaredAt: "2026-12-03T10:00:00.000Z",
        opened: 1,
      },
    ],
    pullRequests: [],
  } as unknown as AppState;
  return { root, repo, handoff, runtime, state };
}

test("open goals' branches and checkouts are compared, committed or not", async () => {
  const fixture = await twoGoals();
  try {
    let saved = 0;
    const overlaps = new GoalOverlaps({
      state: () => fixture.state,
      changed: async () => void saved++,
    });
    const report = await overlaps.report("p1", true);
    assert.deepEqual(report.unread, []);
    assert.equal(report.overlaps.length, 1);
    const [found] = report.overlaps;
    assert.deepEqual(
      found.sides.map((side) => side.epicId),
      ["a", "b"],
    );
    assert.deepEqual(found.files, [
      { path: "Cargo.toml", kind: "differ" },
      { path: "README.md", kind: "identical" },
      { path: "src/next.rs", kind: "planned" },
      { path: "src/peer.rs", kind: "identical" },
      { path: "src/worker.rs", kind: "differ" },
    ]);
    assert.ok(saved >= 1, "what was found is kept");

    // Keep going independently: hidden until the overlap changes.
    await overlaps.choose({ projectId: "p1", id: found.id, choice: "independent" });
    assert.ok(isDismissed(fixture.state.goalOverlaps![0]));
    await write(fixture.runtime, { "src/next.rs": "pub fn next(limit: u32) {}\n" });
    const changed = await overlaps.report("p1", true);
    assert.equal(
      changed.overlaps[0].files.find((file) => file.path === "src/next.rs")?.kind,
      "differ",
    );
    assert.ok(!isDismissed(changed.overlaps[0]), "a changed overlap shows again");

    // Make the runtime goal wait: its task that has not started waits for the handoff's.
    await overlaps.choose({ projectId: "p1", id: found.id, choice: "depend", epicId: "b" });
    const waiting = fixture.state.tasks.find((task) => task.id === "mc-3")!;
    assert.deepEqual(waiting.dependsOn, ["mc-1"]);
    assert.match(mergeWait(fixture.state, "b") ?? "", /waits for “Peer handoff”/);
    // The other one owns the shared code instead: the prerequisites go again.
    await overlaps.choose({ projectId: "p1", id: found.id, choice: "owner", epicId: "a" });
    assert.deepEqual(waiting.dependsOn, []);
    assert.deepEqual(fixture.state.goalOverlaps![0].choice, {
      kind: "owner",
      owner: "a",
      at: fixture.state.goalOverlaps![0].choice!.at,
    });
    await assert.rejects(
      overlaps.choose({ projectId: "p1", id: found.id, choice: "owner", epicId: "zzz" }),
      /one of the two goals/,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("the merge order is tried in a temporary checkout that is removed afterwards", async () => {
  const fixture = await twoGoals();
  try {
    const overlaps = new GoalOverlaps({ state: () => fixture.state, changed: async () => {} });
    const [found] = (await overlaps.report("p1", true)).overlaps;
    await assert.rejects(
      overlaps.checkMergeOrder({ projectId: "p1", id: found.id }),
      /has no open pull request/,
    );
    const open = (epicId: string, branch: string): EpicPullRequest => ({
      epicId,
      branch,
      base: "dev",
      number: epicId === "a" ? 1 : 3,
      state: "open",
      createdAt: "2026-12-03T09:00:00.000Z",
      updatedAt: "2026-12-03T09:00:00.000Z",
    });
    fixture.state.pullRequests = [open("a", "feat/handoff"), open("b", "feat/runtime")];
    const before = await git(fixture.repo, ["worktree", "list", "--porcelain"]);
    const checkouts = async () =>
      Promise.all(
        [fixture.repo, fixture.handoff, fixture.runtime].map(async (folder) => [
          await git(folder, ["rev-parse", "HEAD"]),
          await git(folder, ["status", "--porcelain"]),
        ]),
      );
    const untouched = await checkouts();
    const report = await overlaps.checkMergeOrder({ projectId: "p1", id: found.id });
    const trial = report.overlaps[0].trial!;
    assert.equal(trial.outcome, "conflicts");
    assert.deepEqual(trial.files, ["Cargo.toml", "src/worker.rs"]);
    assert.equal(trial.bothOrders, true);
    assert.equal(trial.base, "dev");
    assert.equal(trial.target, await git(fixture.repo, ["rev-parse", "dev"]));
    assert.deepEqual(
      trial.heads.map((head) => [head.epicId, head.number]),
      [
        ["a", 1],
        ["b", 3],
      ],
    );
    assert.equal(await git(fixture.repo, ["worktree", "list", "--porcelain"]), before);
    // Nothing in the project's or either goal's checkout moved.
    assert.deepEqual(await checkouts(), untouched);
  } finally {
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("identical additions merge as identical; separate hunks merge cleanly", async () => {
  const { root, repo } = await repository();
  try {
    await commit(
      repo,
      { "app.ts": ["export const a = 1;", "", "", "", "", "", "export const z = 1;", ""].join("\n") },
      "Start",
    );
    const target = await git(repo, ["rev-parse", "HEAD"]);
    const branch = async (name: string, files: Record<string, string>) => {
      await git(repo, ["switch", "-c", name, target]);
      await commit(repo, files, name);
      const head = await git(repo, ["rev-parse", "HEAD"]);
      await git(repo, ["switch", "dev"]);
      return head;
    };
    const same = "pub struct Worker;\n";
    const one = await branch("one", { "worker.rs": same, "one.ts": "1\n" });
    const two = await branch("two", { "worker.rs": same, "two.ts": "2\n" });
    const identical = await trialMerge(repo, target, [
      { epicId: "one", commit: one },
      { epicId: "two", commit: two },
    ]);
    assert.deepEqual(mergeTrialOutcome(identical.attempts, identical.shared, identical.differing), {
      outcome: "identical",
      files: ["worker.rs"],
      order: ["one", "two"],
      bothOrders: false,
    });
    const top = await branch("top", {
      "app.ts": ["export const a = 2;", "", "", "", "", "", "export const z = 1;", ""].join("\n"),
    });
    const bottom = await branch("bottom", {
      "app.ts": ["export const a = 1;", "", "", "", "", "", "export const z = 2;", ""].join("\n"),
    });
    const clean = await trialMerge(repo, target, [
      { epicId: "top", commit: top },
      { epicId: "bottom", commit: bottom },
    ]);
    const outcome = mergeTrialOutcome(clean.attempts, clean.shared, clean.differing);
    assert.equal(outcome.outcome, "clean");
    assert.deepEqual(outcome.files, ["app.ts"]);
    assert.equal(await git(repo, ["branch", "--show-current"]), "dev");
    assert.equal(await git(repo, ["status", "--porcelain"]), "");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
