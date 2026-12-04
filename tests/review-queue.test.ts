import test from "node:test";
import assert from "node:assert/strict";
import type { Epic, WorkItem } from "../src/shared";
import type {
  EpicPullRequest,
  PrFinding,
  PrReviewResult,
  ProposedMergeResult,
} from "../src/pull-request";
import type { GoalOverlapRecord } from "../src/goal-overlap";
import { quickChangesSource } from "../src/domain";
import {
  acceptanceGroups,
  goalPill,
  mergeOrderOf,
  reviewQueue,
  type ReviewFacts,
} from "../src/review-queue";

const NOW = "2026-12-03T12:00:00.000Z";
const HEAD = "a".repeat(40);
const TARGET = "b".repeat(40);

const goal = (id: string, extra: Partial<Epic> = {}) =>
  ({
    id,
    projectId: "p1",
    identifier: id.toUpperCase(),
    title: `Goal ${id}`,
    description: "",
    phase: "now",
    color: "mint",
    order: 1,
    branch: `feat/${id}`,
    baseBranch: "main",
    ...extra,
  }) as Epic;

const task = (id: string, epicId: string, extra: Partial<WorkItem> = {}) =>
  ({
    id,
    identifier: id.toUpperCase(),
    projectId: "p1",
    epicId,
    title: id,
    stage: "review",
    messages: [],
    checklist: [],
    run: { state: "finished", branch: `feat/${epicId}`, changeRunId: `run-${id}` },
    ...extra,
  }) as unknown as WorkItem;

const finding = (id: string): PrFinding => ({
  id,
  title: `Finding ${id}`,
  explanation: "",
  severity: "high",
});

const review = (extra: Partial<PrReviewResult> = {}): PrReviewResult => ({
  state: "passed",
  headSha: HEAD,
  findings: [],
  startedAt: NOW,
  finishedAt: NOW,
  ...extra,
});

const built = (extra: Partial<ProposedMergeResult> = {}): ProposedMergeResult => ({
  state: "passed",
  headSha: HEAD,
  targetSha: TARGET,
  startedAt: NOW,
  finishedAt: NOW,
  ...extra,
});

const pr = (epicId: string, extra: Partial<EpicPullRequest> = {}): EpicPullRequest => ({
  epicId,
  branch: `feat/${epicId}`,
  base: "main",
  number: 6,
  url: "https://github.com/acme/flok/pull/6",
  state: "open",
  review: review(),
  proposedMerge: built(),
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

const facts = (extra: Partial<ReviewFacts> = {}): ReviewFacts => ({
  epics: [goal("e6")],
  tasks: [task("t1", "e6")],
  pullRequests: [pr("e6")],
  now: NOW,
  ...extra,
});

const only = (input: ReviewFacts) => {
  const items = reviewQueue(input);
  assert.equal(items.length, 1, JSON.stringify(items));
  return items[0];
};

test("a pull request whose checks passed is ready to merge and needs the person", () => {
  const item = only(facts());
  assert.equal(item.group, "needs-you");
  assert.equal(item.status, "Ready to merge");
  assert.equal(item.tone, "ok");
  assert.equal(item.pullRequest?.number, 6);
});

test("review findings nobody has sent to a worker are the person's to decide", () => {
  const item = only(
    facts({
      pullRequests: [
        pr("e6", {
          review: review({
            state: "found",
            findings: [finding("f1"), finding("f2"), finding("f3")],
            fixes: { f1: { taskId: "t1", at: NOW } },
          }),
        }),
      ],
    }),
  );
  assert.equal(item.group, "needs-you");
  assert.equal(item.status, "2 findings");
  assert.equal(item.tone, "warn");
  assert.equal(item.findings, 2);
});

test("findings that were all sent no longer wait on the person", () => {
  const item = only(
    facts({
      pullRequests: [
        pr("e6", {
          review: review({
            state: "found",
            findings: [finding("f1")],
            fixes: { f1: { taskId: "t1", at: NOW } },
          }),
        }),
      ],
    }),
  );
  assert.equal(item.status, "Ready to merge");
});

test("checks that are running, or never ran, put the pull request in progress", () => {
  assert.deepEqual(
    pick(only(facts({ pullRequests: [pr("e6", { review: review({ state: "running" }) })] }))),
    { group: "in-progress", status: "Checks running" },
  );
  assert.deepEqual(
    pick(only(facts({ pullRequests: [pr("e6", { proposedMerge: built({ state: "running" }) })] }))),
    { group: "in-progress", status: "Checks running" },
  );
  assert.deepEqual(
    pick(only(facts({ pullRequests: [pr("e6", { review: undefined, proposedMerge: undefined })] }))),
    { group: "in-progress", status: "Not checked yet" },
  );
});

test("a worker on the goal's branch puts it in progress, whatever the checks said", () => {
  const item = only(
    facts({
      tasks: [task("t1", "e6", { stage: "working", run: { state: "running", branch: "feat/e6" } } as Partial<WorkItem>)],
    }),
  );
  assert.deepEqual(pick(item), { group: "in-progress", status: "1 task running" });
});

test("a change being redone is in progress while its worker runs, and yours to settle once it stopped", () => {
  const redoing = goal("e6", {
    resolving: {
      taskId: "t1",
      base: "the team's branch",
      target: TARGET,
      files: [],
      since: NOW,
      shared: true,
      redo: [{ file: "tray.rs", kept: "theirs" }],
    },
  } as Partial<Epic>);
  const running = task("t1", "e6", { run: { state: "running", branch: "feat/e6" } } as Partial<WorkItem>);

  const working = only(facts({ epics: [redoing], tasks: [running], pullRequests: [] }));
  assert.deepEqual(pick(working), { group: "in-progress", status: "Redoing your change" });

  // The worker ended without redoing it, or never started: someone has to decide.
  const stopped = only(facts({ epics: [redoing], pullRequests: [] }));
  assert.deepEqual(pick(stopped), { group: "needs-you", status: "Not redone yet" });
  assert.equal(stopped.detail, "Your change to tray.rs still needs redoing.");
});

test("a worker resolving conflicts with the base is in progress", () => {
  const item = only(
    facts({
      epics: [
        goal("e6", {
          resolving: { taskId: "t1", base: "main", target: TARGET, files: ["a.rs"], since: NOW },
        } as Partial<Epic>),
      ],
    }),
  );
  assert.deepEqual(pick(item), {
    group: "in-progress",
    status: "Worker resolving conflicts with main",
  });
});

test("conflicts and a failed build of the merge need the person", () => {
  assert.deepEqual(
    pick(only(facts({ pullRequests: [pr("e6", { proposedMerge: built({ state: "failed", conflicts: ["a.rs"] }) })] }))),
    { group: "needs-you", status: "Conflicts with main" },
  );
  assert.deepEqual(
    pick(only(facts({ pullRequests: [pr("e6", { proposedMerge: built({ state: "failed", exitCode: 1 }) })] }))),
    { group: "needs-you", status: "Build failed" },
  );
  assert.deepEqual(
    pick(
      only(
        facts({
          pullRequestChecks: [
            {
              epicId: "e6",
              branch: "feat/e6",
              number: 6,
              url: "https://github.com/acme/flok/pull/6",
              state: "open",
              conflicts: true,
              checkedAt: NOW,
            },
          ],
        }),
      ),
    ),
    { group: "needs-you", status: "Conflicts with main" },
  );
});

test("a goal whose base moved under it needs the base brought in first", () => {
  const item = only(
    facts({
      epics: [
        goal("e6", {
          updateNeeded: { reason: "EP-02 merged files this goal uses.", files: ["a.rs"], since: NOW },
        } as Partial<Epic>),
      ],
    }),
  );
  assert.deepEqual(pick(item), { group: "needs-you", status: "Bring main in first" });
  assert.match(item.detail ?? "", /EP-02 merged/);
});

test("a goal set to wait for another goal waits on that pull request", () => {
  const overlap: GoalOverlapRecord = {
    id: "e2@feat/e2|e6@feat/e6",
    projectId: "p1",
    sides: [
      { epicId: "e2", branch: "feat/e2" },
      { epicId: "e6", branch: "feat/e6" },
    ],
    files: [{ path: "a.rs", kind: "differ" }],
    fingerprint: "x",
    seenAt: NOW,
    choice: { kind: "depend", dependent: "e2", at: NOW, added: [] },
  };
  const items = reviewQueue(
    facts({
      epics: [goal("e2"), goal("e6")],
      tasks: [task("t1", "e6"), task("t2", "e2")],
      pullRequests: [pr("e6"), pr("e2", { number: 3 })],
      goalOverlaps: [overlap],
    }),
  );
  const waiting = items.find((item) => item.epicId === "e2")!;
  assert.deepEqual(pick(waiting), { group: "waiting", status: "Merges after E6" });
  assert.equal(waiting.after, "e6");
  // Needs-you comes before waiting.
  assert.deepEqual(
    items.map((item) => item.epicId),
    ["e6", "e2"],
  );
});

test("a branch whose tasks are all done is ready for a pull request", () => {
  const item = only(facts({ pullRequests: [] }));
  assert.deepEqual(pick(item), { group: "needs-you", status: "Ready for a pull request" });
  assert.equal(item.pullRequest, undefined);
  const quick = only(
    facts({
      epics: [goal("e6", { sourceKey: quickChangesSource })],
      tasks: [task("t1", "e6"), task("t2", "e6")],
      pullRequests: [],
    }),
  );
  assert.equal(quick.status, "Ready to ship 2 quick changes");
});

test("planned and still-working goals without a pull request stay off the list", () => {
  assert.deepEqual(
    reviewQueue(facts({ tasks: [task("t1", "e6", { stage: "planned", run: { state: "idle" } } as Partial<WorkItem>)], pullRequests: [] })),
    [],
  );
  assert.deepEqual(
    reviewQueue(
      facts({
        tasks: [task("t1", "e6", { stage: "working", run: { state: "running", branch: "feat/e6" } } as Partial<WorkItem>)],
        pullRequests: [],
      }),
    ),
    [],
  );
});

test("goals shipped in the last week are listed as shipped; older ones are not", () => {
  const items = reviewQueue(
    facts({
      epics: [
        goal("e1", { closedAt: "2026-12-01T09:00:00.000Z" }),
        goal("e0", { closedAt: "2026-11-01T09:00:00.000Z" }),
      ],
      tasks: [],
      pullRequests: [
        pr("e1", { number: 4, state: "merged", mergedAt: "2026-12-01T09:00:00.000Z" }),
        pr("e0", { number: 1, state: "merged" }),
      ],
    }),
  );
  assert.deepEqual(items.map(pick), [{ group: "shipped", status: "Merged in PR #4" }]);
});

test("the Roadmap card's pill says one thing", () => {
  const pill = (input: ReviewFacts, id = "e6") => {
    const { label, tone, inReview } = goalPill(input, id);
    return { label, tone, inReview };
  };
  assert.deepEqual(pill(facts()), { label: "Ready to merge", tone: "ok", inReview: true });
  assert.deepEqual(
    pill(
      facts({
        pullRequests: [
          pr("e6", { review: review({ state: "found", findings: [finding("f1"), finding("f2")] }) }),
        ],
      }),
    ),
    { label: "In review · 2 findings", tone: "warn", inReview: true },
  );
  assert.deepEqual(
    pill(facts({ pullRequests: [pr("e6", { review: review({ state: "running" }) })] })),
    { label: "In review", tone: "muted", inReview: true },
  );
  assert.deepEqual(
    pill(facts({ tasks: [task("t1", "e6", { stage: "planned", run: { state: "idle" } } as Partial<WorkItem>)], pullRequests: [] })),
    { label: "Planned", tone: "muted", inReview: false },
  );
  assert.deepEqual(
    pill(
      facts({
        tasks: [task("t1", "e6", { stage: "working", run: { state: "running", branch: "feat/e6" } } as Partial<WorkItem>)],
        pullRequests: [],
      }),
    ),
    { label: "In progress", tone: "muted", inReview: false },
  );
  assert.deepEqual(pill(facts({ pullRequests: [] })), {
    label: "Ready for a pull request",
    tone: "ok",
    inReview: true,
  });
});

function pick(item: { group: string; status: string }) {
  return { group: item.group, status: item.status };
}

const overlap = (extra: Partial<GoalOverlapRecord> = {}): GoalOverlapRecord => ({
  id: "e2@feat/e2|e6@feat/e6",
  projectId: "p1",
  sides: [
    { epicId: "e2", branch: "feat/e2" },
    { epicId: "e6", branch: "feat/e6" },
  ],
  files: [
    ...Array.from({ length: 15 }, (_, i) => ({ path: `same-${i}`, kind: "identical" as const })),
    { path: "differs.rs", kind: "differ" as const },
  ],
  fingerprint: "x",
  seenAt: NOW,
  ...extra,
});

const ordered = (extra: Partial<ReviewFacts> = {}) =>
  facts({
    epics: [goal("e2"), goal("e6")],
    tasks: [task("t1", "e6"), task("t2", "e2")],
    pullRequests: [pr("e6"), pr("e2", { number: 3 })],
    ...extra,
  });

test("merge order: nothing to say when no other open goal changes the same files", () => {
  assert.equal(mergeOrderOf(facts(), "e6"), undefined);
});

test("merge order: a goal that waits goes after; the one it waits for goes first", () => {
  const input = ordered({
    goalOverlaps: [overlap({ choice: { kind: "depend", dependent: "e2", at: NOW, added: [] } })],
  });
  assert.deepEqual(mergeOrderOf(input, "e2"), { standing: "warn", text: "After E6" });
  assert.deepEqual(mergeOrderOf(input, "e6"), { standing: "ok", text: "First · 1 goal follows" });
});

test("merge order: an undecided overlap says how many files and how many differ", () => {
  assert.deepEqual(mergeOrderOf(ordered({ goalOverlaps: [overlap()] }), "e6"), {
    standing: "warn",
    text: "Shares 16 files with E2 · 1 differs",
  });
  const same = overlap({ files: [{ path: "a.rs", kind: "identical" }] });
  assert.deepEqual(mergeOrderOf(ordered({ goalOverlaps: [same] }), "e6"), {
    standing: "ok",
    text: "Shares 1 file with E2 · identical",
  });
});

test("merge order: an overlap set aside, or with a shipped goal, says nothing", () => {
  const aside = overlap({ choice: { kind: "independent", at: NOW, fingerprint: "x" } });
  assert.equal(mergeOrderOf(ordered({ goalOverlaps: [aside] }), "e6"), undefined);
  const shipped = ordered({
    epics: [goal("e2", { closedAt: NOW }), goal("e6")],
    goalOverlaps: [overlap()],
  });
  assert.equal(mergeOrderOf(shipped, "e6"), undefined);
});

test("merge order: the goal named owner of the shared code says so, and the other defers", () => {
  const input = ordered({
    goalOverlaps: [overlap({ choice: { kind: "owner", owner: "e6", at: NOW } })],
  });
  assert.deepEqual(mergeOrderOf(input, "e6"), { standing: "ok", text: "Owns the code shared with E2" });
  assert.deepEqual(mergeOrderOf(input, "e2"), { standing: "warn", text: "E6 owns the shared code" });
});

test("the acceptance lane stacks a goal's cards under its pull request", () => {
  const input = facts({
    epics: [goal("e6"), goal("e2")],
    tasks: [task("t61", "e6"), task("t62", "e6"), task("t21", "e2"), task("t9", "e2", { stage: "working", run: { state: "running", branch: "feat/e2" } } as Partial<WorkItem>)],
    pullRequests: [pr("e6")],
  });
  const lane = input.tasks.filter((item) => item.stage === "review") as WorkItem[];
  const groups = acceptanceGroups(input, lane);
  assert.deepEqual(
    groups.map((group) => ({
      epicId: group.epicId,
      status: group.status,
      tasks: group.tasks.map((item) => item.id),
    })),
    [
      { epicId: "e6", status: "PR #6 · Ready to merge", tasks: ["t61", "t62"] },
      // Its other task is still running, so there is nothing to merge yet.
      { epicId: "e2", status: "1 task still running", tasks: ["t21"] },
    ],
  );
  assert.equal(groups[0].tone, "ok");
  assert.equal(groups[0].canOpen, true);
  assert.equal(groups[1].canOpen, false);
});

test("the acceptance lane is the merge queue: a goal that waits goes under the one it waits for", () => {
  const overlapRecord = overlap({
    choice: { kind: "depend", dependent: "e6", at: NOW, added: [] },
  });
  const input = facts({
    epics: [goal("e6", { order: 1 }), goal("e2", { order: 2 })],
    tasks: [task("t61", "e6"), task("t21", "e2")],
    pullRequests: [pr("e6"), pr("e2", { number: 3 })],
    goalOverlaps: [overlapRecord],
  });
  const groups = acceptanceGroups(input, input.tasks as WorkItem[]);
  assert.deepEqual(
    groups.map((group) => [group.epicId, group.status]),
    [
      ["e2", "PR #3 · Ready to merge"],
      ["e6", "PR #6 · Merges after E2"],
    ],
  );
});

test("the acceptance lane offers a pull request once every task on the branch is ready", () => {
  const input = facts({ pullRequests: [] });
  const [group] = acceptanceGroups(input, input.tasks as WorkItem[]);
  assert.equal(group.status, "Ready for a pull request");
  assert.equal(group.canOpen, true);
});

test("cards without a goal stay in the lane without a header", () => {
  const loose = task("t0", "", { epicId: null } as Partial<WorkItem>);
  const input = facts({ tasks: [task("t61", "e6"), loose] });
  const groups = acceptanceGroups(input, input.tasks as WorkItem[]);
  assert.deepEqual(
    groups.map((group) => [group.epicId ?? null, group.tasks.map((item) => item.id)]),
    [
      ["e6", ["t61"]],
      [null, ["t0"]],
    ],
  );
});

test("a goal whose finished work doesn't build needs the person, in the lane and on the Roadmap", () => {
  const broken = goal("e6", {
    publishing: {
      state: "broken",
      reason: "Not shared yet: the build still fails. Open T1 to fix it.",
      taskId: "t1",
      asked: 2,
      at: NOW,
    },
  });
  const withoutPr = facts({ epics: [broken], pullRequests: [] });
  assert.deepEqual(pick(only(withoutPr)), { group: "needs-you", status: "Build fails, not pushed" });
  assert.equal(only(withoutPr).tone, "danger");
  assert.match(only(withoutPr).detail ?? "", /Open T1/);
  assert.equal(goalPill(withoutPr, "e6").label, "Build fails, not pushed");
  // The pull request shows older work: what is new and broken is what needs someone.
  assert.equal(only(facts({ epics: [broken] })).status, "Build fails, not pushed");
  const [group] = acceptanceGroups(withoutPr, withoutPr.tasks as WorkItem[]);
  assert.equal(group.status, "Build fails, not pushed");

  // While its worker is fixing it, it is in progress like any running task.
  const fixing = facts({
    epics: [broken],
    tasks: [task("t1", "e6", { stage: "working", run: { state: "running", branch: "feat/e6" } } as Partial<WorkItem>)],
    pullRequests: [pr("e6")],
  });
  assert.deepEqual(pick(only(fixing)), { group: "in-progress", status: "1 task running" });
});

test("files waiting for a choice of version need the person, not a worker", () => {
  const waiting = goal("e6", {
    resolving: {
      base: "the team's branch",
      target: TARGET,
      files: ["tray.rs", "poll.rs"],
      since: NOW,
      taskId: "t1",
      shared: true,
      choices: [{ file: "tray.rs", mine: "changed", theirs: "deleted" }],
    },
  });
  const item = only(facts({ epics: [waiting] }));
  assert.deepEqual(pick(item), { group: "needs-you", status: "Pick a version" });
  assert.equal(item.tone, "warn");
  assert.match(item.detail ?? "", /tray\.rs/);
  assert.equal(goalPill(facts({ epics: [waiting] }), "e6").label, "Pick a version");
});

test("a teammate's goal with cards in review can be opened to review, where goals publish", () => {
  const theirs = { run: { state: "idle" } } as Partial<WorkItem>;
  const facts: ReviewFacts = {
    epics: [goal("e1")],
    tasks: [task("t1", "e1", theirs), task("t2", "e1", theirs)],
    now: NOW,
  };
  assert.equal(acceptanceGroups(facts, facts.tasks)[0].canOpen, false);
  assert.equal(acceptanceGroups(facts, facts.tasks)[0].status, "Nothing to merge yet");

  const publishing = { ...facts, publishes: true };
  const [group] = acceptanceGroups(publishing, facts.tasks);
  assert.equal(group.canOpen, true);
  assert.equal(group.status, "Ready to review");
  assert.equal(goalPill(publishing, "e1").label, "Ready to review");

  const withMine = { ...publishing, tasks: [...facts.tasks, task("t3", "e1")] };
  assert.equal(
    acceptanceGroups(withMine, withMine.tasks)[0].status,
    "Ready for a pull request",
    "with work of your own in it, it reads as your goals do",
  );
});
