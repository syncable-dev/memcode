import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "../runtime/local.ts";
import { readPullRequestStatus } from "../runtime/github-cli.ts";
import { PrChecks, fixBrief } from "../runtime/pr-checks.ts";
import {
  plainEngineError,
  readGitHubReview,
  readLocalReview,
} from "../runtime/pr-review.ts";
import { createPullRequestService } from "../runtime/pull-request.ts";
import {
  checksToStart,
  formatCommand,
  gitHubRow,
  mergeGate,
  parseCommandLine,
  mergeAbout,
  proposedMergeRow,
  reviewAbout,
  reviewRow,
  routeFinding,
  type EpicPullRequest,
  type ProposedMergeResult,
  type PullRequestStatus,
} from "../src/pull-request.ts";
import type { AppState, Epic, Project, WorkItem } from "../src/shared.ts";

const head = "a".repeat(40);
const newer = "b".repeat(40);
const tip = "c".repeat(40);
const moved = "d".repeat(40);

const ready: PullRequestStatus = {
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  state: "open",
  draft: false,
  review: "approved",
  checks: "passing",
};
const built = (patch: Partial<ProposedMergeResult>): ProposedMergeResult => ({
  state: "passed",
  headSha: head,
  targetSha: tip,
  conflicts: [],
  command: ["npm", "test"],
  exitCode: 0,
  startedAt: "",
  ...patch,
});

test("Merge waits for GitHub's required checks and reviews first", () => {
  assert.deepEqual(mergeGate({ base: "main" }), {
    allowed: false,
    reason: "Install the GitHub CLI (gh) and sign in to merge from MemCode.",
  });
  for (const mergeBlocker of [
    "Checks are failing on GitHub.",
    "Checks are still running.",
    "Waiting for an approving review.",
  ])
    assert.deepEqual(
      mergeGate({ base: "main", status: { ...ready, mergeBlocker }, proposedMerge: built({}) }),
      { allowed: false, reason: mergeBlocker },
    );
});

test("Merge needs a proposed merge of today's head and base that built", () => {
  const gate = (proposedMerge?: ProposedMergeResult, targetSha = tip, headSha = head) =>
    mergeGate({ base: "main", status: ready, headSha, targetSha, proposedMerge });
  assert.deepEqual(gate(built({})), { allowed: true });
  assert.deepEqual(gate(built({}), moved), {
    allowed: false,
    reason: "main moved since the proposed merge was checked.",
    recheck: true,
  });
  assert.deepEqual(gate(built({}), tip, newer), {
    allowed: false,
    reason: "The pull request changed since its proposed merge was checked.",
    recheck: true,
  });
  assert.equal(
    gate(built({ state: "running" })).reason,
    "Wait for the proposed merge into main to finish.",
  );
  assert.equal(
    gate(built({ state: "failed", conflicts: ["a.ts", "b.ts"] })).reason,
    "It conflicts with main in 2 files.",
  );
  assert.equal(
    gate(built({ state: "failed", exitCode: 101 })).reason,
    "The build of the proposed merge failed.",
  );
  assert.match(
    gate(built({ state: "failed", exitCode: null, timedOut: true })).reason ?? "",
    /didn't finish in 20 minutes/,
  );
  // Nothing could be built: the row says why, and GitHub's rules still decide.
  assert.deepEqual(
    gate(built({ state: "unavailable", needsCommand: true, targetSha: tip }), moved),
    { allowed: true },
  );
  assert.deepEqual(gate(undefined), { allowed: true });
});

test("Merge waits for the running review, but findings don't block it", () => {
  const gate = (state: "running" | "found" | "passed") =>
    mergeGate({ base: "main", status: ready, review: { state } });
  assert.equal(gate("running").reason, "Wait for the Memtrace PR review to finish.");
  assert.deepEqual(gate("found"), { allowed: true });
  assert.deepEqual(gate("passed"), { allowed: true });
});

test("checks that aren't required don't block the merge (GitHub's UNSTABLE)", () => {
  const raw = {
    number: 7,
    url: ready.url,
    state: "OPEN",
    reviewDecision: "APPROVED",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
    headRefOid: head,
  };
  const optional = readPullRequestStatus({ ...raw, mergeStateStatus: "UNSTABLE" }, "merge", "main");
  assert.equal(optional.mergeBlocker, undefined);
  assert.equal(optional.checks, "failing");
  assert.equal(optional.headSha, head);
  assert.match(gitHubRow(optional).detail ?? "", /aren't required failed/);
  const required = readPullRequestStatus({ ...raw, mergeStateStatus: "BLOCKED" }, "merge", "main");
  assert.equal(required.mergeBlocker, "Checks are failing on GitHub.");
  assert.equal(gitHubRow(required).state, "failed");
  const merged = readPullRequestStatus(
    { ...raw, state: "MERGED", mergeCommit: { oid: newer } },
    "merge",
    "main",
  );
  assert.equal(merged.mergeCommit, newer);
  assert.equal(
    readPullRequestStatus({ ...raw, headRefOid: "not-a-sha" }, undefined, "main").headSha,
    undefined,
  );
});

test("a finding goes to the one task that edited its file, else the person picks", () => {
  const tasks = [
    { taskId: "t1", scope: ["src/api"], edited: ["src/api/user.ts"] },
    { taskId: "t2", scope: ["src/api/user.ts", "docs/"], edited: ["src/ui/view.tsx"] },
    { taskId: "t3", scope: [], edited: ["src/ui/view.tsx"] },
  ];
  assert.deepEqual(routeFinding("src/api/user.ts", tasks), { taskId: "t1" });
  assert.deepEqual(routeFinding("src\\api\\user.ts", tasks), { taskId: "t1" });
  assert.deepEqual(routeFinding("docs/guide.md", tasks), { taskId: "t2" });
  assert.deepEqual(routeFinding("src/api/other.ts", tasks), { taskId: "t1" });
  assert.deepEqual(routeFinding("src/ui/view.tsx", tasks), {
    choose: "several",
    candidates: ["t2", "t3"],
  });
  assert.deepEqual(routeFinding("README.md", tasks), { choose: "none", candidates: [] });
  assert.deepEqual(routeFinding(undefined, tasks), { choose: "none", candidates: [] });
  assert.deepEqual(
    routeFinding("src/api/user.ts", [
      { taskId: "t1", scope: ["src/api/user.ts"], edited: [] },
      { taskId: "t2", scope: ["src/api"], edited: [] },
    ]),
    { choose: "several", candidates: ["t1", "t2"] },
  );
});

test("the build and test command is split like a shell would, but never run by one", () => {
  assert.deepEqual(parseCommandLine("npm test"), { argv: ["npm", "test"] });
  assert.deepEqual(parseCommandLine('  cargo test -- --test-threads=1 '), {
    argv: ["cargo", "test", "--", "--test-threads=1"],
  });
  assert.deepEqual(parseCommandLine('npm run "build all" \'a b\''), {
    argv: ["npm", "run", "build all", "a b"],
  });
  assert.deepEqual(parseCommandLine('"C:\\Program Files\\nodejs\\node.exe" scripts\\check.js'), {
    argv: ["C:\\Program Files\\nodejs\\node.exe", "scripts\\check.js"],
  });
  assert.deepEqual(parseCommandLine("echo '&&'"), { argv: ["echo", "&&"] });
  assert.deepEqual(parseCommandLine(""), { argv: [] });
  assert.match(parseCommandLine("npm ci && npm test").error ?? "", /without a shell, so && doesn't work/);
  assert.match(parseCommandLine("npm test | tee out").error ?? "", /\|/);
  assert.equal(parseCommandLine('npm "test').error, "A quote isn't closed.");
  for (const argv of [
    ["npm", "test"],
    ["C:\\Program Files\\x.exe", "a b", 'say "hi"', "trail\\", ""],
    ["node", "-e", "process.exit(0)"],
  ])
    assert.deepEqual(parseCommandLine(formatCommand(argv)), { argv });
});

test("a check starts for a head it hasn't seen, and not just because the base moved", () => {
  const start = (input: Partial<Parameters<typeof checksToStart>[0]>) =>
    checksToStart({ headSha: head, running: {}, ...input });
  assert.deepEqual(start({}), { review: true, merge: true });
  assert.deepEqual(
    start({
      review: { state: "found", headSha: head },
      proposedMerge: { state: "passed", headSha: head },
    }),
    { review: false, merge: false },
  );
  assert.deepEqual(
    start({
      review: { state: "found", headSha: head },
      proposedMerge: { state: "passed", headSha: head },
      headSha: newer,
    }),
    { review: true, merge: true },
    "a new push",
  );
  assert.deepEqual(
    start({
      review: { state: "running", headSha: head },
      proposedMerge: { state: "unavailable", headSha: head },
    }),
    { review: true, merge: false },
    "a review MemCode closed on starts again; a check that could not run waits for Retry",
  );
  assert.deepEqual(
    start({
      review: { state: "running", headSha: head },
      running: { review: head, merge: "e".repeat(40) },
    }),
    { review: false, merge: true },
    "a running check of an older head gives way",
  );
  assert.deepEqual(
    start({
      review: { state: "found", headSha: head },
      proposedMerge: { state: "passed", headSha: head },
      rerun: "merge",
    }),
    { review: false, merge: true },
  );
  assert.deepEqual(start({ headSha: undefined }), { review: false, merge: false });
});

test("each check says how it stands in a word or two", () => {
  assert.deepEqual(reviewRow(undefined, "offline"), {
    state: "unavailable",
    label: "Couldn't run",
    detail: "offline",
  });
  const found = { state: "found" as const, reviewer: "local" as const, fallbackReason: "No app.", findings: [{} as never, {} as never], startedAt: "" };
  assert.deepEqual(reviewRow(found), { state: "found", label: "2 findings" });
  assert.deepEqual(reviewRow({ ...found, state: "passed", findings: [] }), {
    state: "passed",
    label: "No findings",
  });
  assert.deepEqual(reviewRow({ ...found, state: "running", findings: [] }), {
    state: "running",
    label: "Reviewing…",
  });
  assert.deepEqual(
    proposedMergeRow(built({ state: "unavailable", needsCommand: true, command: undefined, reason: "No build and test command is set for this project, so nothing was built." }), "main"),
    { state: "unavailable", label: "Not built" },
  );
  assert.deepEqual(proposedMergeRow(built({ state: "failed", conflicts: ["a.ts"] }), "main"), {
    state: "failed",
    label: "Conflicts in 1 file",
  });
  assert.deepEqual(proposedMergeRow(built({ state: "failed", exitCode: 2 }), "main"), {
    state: "failed",
    label: "Failed",
    detail: "npm test exited 2.",
  });
  assert.equal(
    proposedMergeRow(built({ state: "failed", exitCode: null, timedOut: true }), "main").detail,
    "npm test was stopped after 20 minutes.",
  );
  assert.deepEqual(proposedMergeRow(built({}), "main"), { state: "passed", label: "Passed" });
  assert.deepEqual(gitHubRow(undefined), {
    state: "unavailable",
    label: "Not connected",
    detail: "Install the GitHub CLI (gh) and sign in.",
  });
  assert.deepEqual(gitHubRow({ ...ready, checks: "pending", mergeBlocker: "Checks are still running." }), {
    state: "running",
    label: "Checks running",
  });
  assert.deepEqual(gitHubRow(ready), { state: "passed", label: "Ready" });
});

test("how a check was run is kept for whoever asks", () => {
  const reviewed = {
    state: "found" as const,
    findings: [],
    headSha: head,
    baseSha: tip,
    notes: ["Checks across modules are off."],
    startedAt: "",
  };
  assert.deepEqual(
    reviewAbout({ ...reviewed, reviewer: "local", fallbackReason: "The Memtrace GitHub App isn't installed on this repository." }, "main"),
    [
      "Reviewed by MemCode on this computer. The Memtrace GitHub App isn't installed on this repository.",
      "Commit aaaaaaa against main at ccccccc. Medium severity and up.",
      "Checks across modules are off.",
    ],
  );
  assert.equal(
    reviewAbout({ ...reviewed, reviewer: "memtrace" }, "main")[0],
    "Reviewed by Memtrace on a clean copy of the pushed commit.",
  );
  assert.equal(
    reviewAbout(
      { ...reviewed, reviewer: "local", fallbackReason: 'Memtrace couldn\'t get access: GitHub API 404: {"message":"Not Found","status":"404"}' },
      "main",
    )[0],
    "Reviewed by MemCode on this computer. Memtrace couldn't get access: GitHub API 404.",
    "a reason an earlier version stored with a server's raw answer in it",
  );
  assert.deepEqual(
    mergeAbout(built({ headSha: head, targetSha: tip, exitCode: 0, durationMs: 12_000 }), "main"),
    ["Ran npm test on main ccccccc with the pull request aaaaaaa merged in. Took 12 s."],
  );
  assert.deepEqual(
    mergeAbout(built({ state: "unavailable", needsCommand: true, command: undefined, headSha: head, targetSha: tip }), "main"),
    ["main ccccccc and the pull request aaaaaaa merge without conflicts."],
  );
});

test("Memtrace's PR reviewer and MemCode's own review read into the same findings", () => {
  const root = join(tmpdir(), "checkout");
  const github = readGitHubReview(
    {
      ok: true,
      posted: false,
      dryRun: true,
      commentCount: 2,
      comments: [
        {
          body: "**High: Ts-dynamic-import-without-error-boundary**\n\nThis dynamic import has no error boundary.\n\n<!-- memtrace-code-review:v1 -->",
          line: 44,
          message: "This dynamic import has no error boundary.",
          path: "runtime/agents/types.ts",
          patternId: "ts-dynamic-import-without-error-boundary",
          severity: "High",
          source: "ast",
        },
        { path: "../outside.ts", line: 1, message: "Outside", severity: "low" },
      ],
    },
    root,
  );
  assert.equal(github.findings.length, 2);
  assert.deepEqual(
    { ...github.findings[0], id: undefined },
    {
      id: undefined,
      title: "Ts dynamic import without error boundary",
      explanation: "This dynamic import has no error boundary.",
      severity: "high",
      path: "runtime/agents/types.ts",
      line: 44,
      ruleId: "ts-dynamic-import-without-error-boundary",
      source: "ast",
    },
  );
  assert.equal(github.findings[1].path, undefined, "a path outside the repository is dropped");
  assert.throws(() => readGitHubReview({ ok: false, error: "GitHub App is not installed" }, root), /not installed/);
  const local = readLocalReview(
    {
      _workflow: "deterministic_code_review",
      issues: [
        { path: join(root, "src", "a.ts"), line: 3, severity: "critical", message: "Unchecked", pattern_id: "unchecked", _source: "yaml" },
        { path: "src/b.ts", line: 1, severity: "low", message: "Style" },
      ],
    },
    root,
  );
  assert.deepEqual(local.findings.map((item) => [item.path, item.severity]), [["src/a.ts", "critical"]]);
  assert.throws(() => readLocalReview({ issues: [] }, root), /recognizes/);
  assert.equal(
    plainEngineError(new Error("MCP error -32603: Memtrace GitHub App is not installed for acme/app")),
    "The Memtrace GitHub App isn't installed on this repository.",
  );
  assert.equal(
    plainEngineError(new Error("Unknown tool: review_github_pr")),
    "This Memtrace engine doesn't have the PR reviewer.",
  );
  assert.equal(
    plainEngineError(
      new Error('could not get GitHub App installation token: GitHub API 404: {"message":"Not Found","documentation_url":"https://docs.github.com/rest/apps","status":"404"}'),
    ),
    "The Memtrace GitHub App isn't installed on this repository.",
  );
  assert.equal(
    plainEngineError(new Error('review failed: upstream said {"message":"Server Error","status":"500"}')),
    "Memtrace's PR reviewer failed: review failed: upstream said",
    "what a server sent back is never shown raw",
  );
});

test("the follow-up names the review, the commits and each finding", () => {
  const text = fixBrief(
    { identifier: "MC-41" },
    { number: 7, base: "main" },
    { headSha: head, baseSha: tip, reviewer: "memtrace" },
    [
      {
        id: "f1",
        title: "Unchecked",
        explanation: "The result is unchecked.",
        severity: "high",
        path: "src/a.ts",
        line: 3,
        recommendation: "Return the error.",
      },
    ],
  );
  assert.match(text, /^Address 1 finding from the Memtrace PR review of pull request #7 for MC-41\. The review read commit aaaaaaa, compared with main at ccccccc\./);
  assert.match(text, /- \[high\] src\/a\.ts:3: The result is unchecked\.\n  Return the error\.$/);
});

interface Repo {
  root: string;
  repo: string;
  remote: string;
  dataDir: string;
  state: AppState;
  epic: Epic;
  project: Project;
  record: EpicPullRequest;
}

async function repository(): Promise<Repo> {
  const root = await mkdtemp(join(tmpdir(), "memcode-pr-checks-"));
  const remote = join(root, "remote.git"),
    repo = join(root, "repo"),
    dataDir = join(root, "data");
  await git(root, ["init", "--bare", "--initial-branch=main", remote]);
  await git(root, ["init", "--initial-branch=main", repo]);
  for (const [key, value] of [
    ["user.name", "Fixture"],
    ["user.email", "fixture@example.test"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
  ])
    await git(repo, ["config", key, value]);
  await git(repo, ["remote", "add", "origin", remote]);
  await writeFile(join(repo, "app.ts"), "export const version = 1;\n");
  await writeFile(join(repo, "worker.ts"), "export function run() {}\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-m", "Initial"]);
  await git(repo, ["push", "-u", "origin", "main"]);
  await git(repo, ["switch", "-c", "feat/mc-12"]);
  await writeFile(join(repo, "app.ts"), "export const version = 2;\n");
  await git(repo, ["commit", "-am", "Version 2"]);
  await git(repo, ["push", "-u", "origin", "feat/mc-12"]);
  const project = { id: "p1", name: "App", path: repo, branch: "feat/mc-12" } as Project;
  const epic = { id: "e1", projectId: "p1", identifier: "MC-12", title: "Tokens", branch: "feat/mc-12" } as Epic;
  const task = (id: string, scope: string[]) =>
    ({
      id,
      identifier: id.toUpperCase(),
      projectId: "p1",
      epicId: "e1",
      title: `Task ${id}`,
      stage: "review",
      scope,
      run: { state: "finished", branch: "feat/mc-12" },
    }) as unknown as WorkItem;
  const record: EpicPullRequest = {
    epicId: "e1",
    branch: "feat/mc-12",
    base: "main",
    url: "https://github.com/acme/app/pull/7",
    number: 7,
    state: "open",
    createdAt: "",
    updatedAt: "",
  };
  const state = {
    projects: [project],
    epics: [epic],
    tasks: [task("mc-41", ["app.ts"]), task("mc-42", ["worker.ts"])],
    pullRequests: [record],
    settings: {},
  } as unknown as AppState;
  return { root, repo, remote, dataDir, state, epic, project, record };
}

async function settled(record: () => EpicPullRequest | undefined) {
  for (let wait = 0; wait < 300; wait++) {
    const current = record();
    if (
      current?.review?.state !== "running" &&
      current?.proposedMerge?.state !== "running"
    )
      return current!;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The checks did not finish.");
}

test("the PR is reviewed on a clean checkout of its head, by the fallback when the GitHub App is missing", async () => {
  const f = await repository();
  try {
    // A later, uncommitted worker edit in the goal's folder must not reach the review.
    await writeFile(join(f.repo, "app.ts"), "export const version = 99;\n");
    const calls: { name: string; args: Record<string, any> }[] = [];
    const followups: [string, string][] = [];
    const checks = new PrChecks({
      state: () => f.state,
      changed: async () => {},
      dataDir: f.dataDir,
      readChanges: async (task) => ({
        taskId: task.id,
        checkpoints: task.id === "mc-41" ? ([{ files: [{ path: "app.ts" }] }] as any) : [],
        files: 1,
        additions: 1,
        deletions: 1,
      }),
      sendFollowup: async (taskId, text) => {
        followups.push([taskId, text]);
      },
      engine: {
        call: async (_project, name, args) => {
          calls.push({ name, args });
          if (name === "review_github_pr")
            throw new Error("MCP error -32603: The Memtrace GitHub App is not installed on acme/app.");
          const { readFile } = await import("node:fs/promises");
          assert.equal(
            await readFile(join(args.repo_root, "app.ts"), "utf8"),
            "export const version = 2;\n",
            "the clean checkout is at the pushed head",
          );
          return {
            _workflow: "deterministic_code_review",
            issues: [{ path: join(args.repo_root, "app.ts"), line: 1, severity: "high", message: "Version is hard-coded.", pattern_id: "hard-coded" }],
          };
        },
      },
    });
    const view = await checks.refresh({
      epic: f.epic,
      record: f.record,
      project: f.project,
      path: f.repo,
      remote: "origin",
    });
    const headSha = await git(f.repo, ["rev-parse", "HEAD"]);
    const targetSha = await git(f.repo, ["rev-parse", "main"]);
    assert.equal(view.headSha, headSha);
    assert.equal(view.targetSha, targetSha);
    assert.deepEqual(view.tasks.map((task) => task.identifier), ["MC-41", "MC-42"]);
    const done = await settled(() => f.state.pullRequests?.[0]);
    assert.deepEqual(calls.map((call) => call.name), ["review_github_pr", "find_code_review_issues"]);
    assert.equal(calls[0].args.post, false);
    assert.equal(calls[0].args.dryRun, true);
    assert.equal(calls[0].args.prUrl, "https://github.com/acme/app/pull/7");
    assert.ok(calls[0].args.repoRoot.startsWith(join(f.dataDir, "pr-checks")));
    assert.match(calls[1].args.diff, /^\+export const version = 2;$/m);
    assert.equal(calls[1].args.base_sha_files["app.ts"], "export const version = 1;\n");
    const review = done.review!;
    assert.equal(review.state, "found", review.reason ?? "no reason given");
    assert.equal(review.reviewer, "local");
    assert.equal(review.fallbackReason, "The Memtrace GitHub App isn't installed on this repository.");
    assert.equal(review.headSha, headSha);
    assert.equal(review.baseSha, targetSha);
    assert.deepEqual(review.findings.map((item) => [item.path, item.owners]), [["app.ts", ["mc-41"]]]);
    // No command is set: the merge is tried, and the sheet says nothing was built.
    const merge = done.proposedMerge!;
    assert.equal(merge.state, "unavailable");
    assert.equal(merge.needsCommand, true);
    assert.deepEqual(merge.conflicts, []);
    assert.equal(merge.headSha, headSha);
    assert.equal(merge.targetSha, targetSha);
    // The temporary checkouts are gone, and so is Git's record of them.
    assert.deepEqual(
      (await readdir(join(f.dataDir, "pr-checks"))).filter((name) => name !== "no-hooks"),
      [],
    );
    assert.deepEqual(
      (await git(f.repo, ["worktree", "list", "--porcelain"]))
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length,
      1,
    );
    // Nothing new to look at: nothing runs again.
    await checks.refresh({ epic: f.epic, record: f.record, project: f.project, path: f.repo, remote: "origin" });
    assert.equal(calls.length, 2);

    const sent = await checks.requestFixes(f.epic, [
      { findingId: review.findings[0].id, taskId: "mc-41" },
    ]);
    assert.deepEqual(sent, { sent: [{ taskId: "mc-41", identifier: "MC-41", findings: 1 }] });
    assert.equal(followups.length, 1);
    assert.match(followups[0][1], /^Address 1 finding from MemCode's review of pull request #7 for MC-41\./);
    assert.match(followups[0][1], /- \[high\] app\.ts:1: Version is hard-coded\./);
    assert.equal(f.state.pullRequests?.[0].review?.fixes?.[review.findings[0].id]?.taskId, "mc-41");
    await assert.rejects(
      checks.requestFixes(f.epic, [{ findingId: "gone", taskId: "mc-41" }]),
      /isn't in the latest review/,
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("findings fixed here go to one new task on this computer, and nobody's worker is asked", async () => {
  const f = await repository();
  try {
    // A teammate's goal: neither card has a worker on this computer.
    for (const card of f.state.tasks) card.run = { state: "idle" };
    f.project.publishAtFinish = true;
    const finding = (id: string, title: string, line: number) => ({
      id,
      title,
      explanation: `${title}.`,
      severity: "high" as const,
      path: "app.ts",
      line,
    });
    f.record.review = {
      state: "found",
      reviewer: "local",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      findings: [finding("one", "Version is hard-coded", 1), finding("two", "No fallback", 4)],
      startedAt: "",
      finishedAt: "",
    };
    const started: { epicId: string; title: string; text: string }[] = [];
    const checks = new PrChecks({
      state: () => f.state,
      changed: async () => {},
      dataDir: f.dataDir,
      readChanges: async (task) => ({ taskId: task.id, checkpoints: [], files: 0, additions: 0, deletions: 0 }),
      sendFollowup: async () => {
        throw new Error("Nobody's worker is asked.");
      },
      startFixTask: async (input) => {
        started.push(input);
        const task = { id: "fix-1", identifier: "MC-90", epicId: input.epicId } as WorkItem;
        f.state.tasks.push(task);
        return task;
      },
    });
    assert.equal(
      (await checks.refresh({ epic: f.epic, record: f.record, project: f.project, path: f.repo })).canFixHere,
      true,
    );

    const sent = await checks.requestFixes(f.epic, [{ findingId: "one" }, { findingId: "two" }]);

    assert.deepEqual(sent, { sent: [{ taskId: "fix-1", identifier: "MC-90", findings: 2 }] });
    assert.equal(started.length, 1, "what is fixed here together is one task");
    assert.equal(started[0].epicId, "e1");
    assert.equal(started[0].title, "Fix 2 review findings in PR #7");
    assert.match(started[0].text, /^Fix 2 findings from MemCode's review of pull request #7 in the goal "Tokens"\./);
    assert.match(started[0].text, /- \[high\] app\.ts:4: No fallback\./);
    assert.deepEqual(
      Object.values(f.record.review.fixes ?? {}).map((fix) => fix.taskId),
      ["fix-1", "fix-1"],
    );

    f.record.review.fixes = {};
    await checks.requestFixes(f.epic, [{ findingId: "one" }]);
    assert.equal(started[1].title, "Fix: Version is hard-coded");

    f.project.publishAtFinish = false;
    await assert.rejects(
      checks.requestFixes(f.epic, [{ findingId: "two" }]),
      /Choose one of this goal's tasks/,
      "where goals aren't published, the code isn't on this computer to fix",
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("the proposed merge is built with the project's command, and conflicts are named", async () => {
  const f = await repository();
  try {
    const checks = new PrChecks({
      state: () => f.state,
      changed: async () => {},
      dataDir: f.dataDir,
      readChanges: async (task) => ({ taskId: task.id, checkpoints: [], files: 0, additions: 0, deletions: 0 }),
    });
    const target = () => ({ epic: f.epic, record: f.record, project: f.project, path: f.repo, remote: "origin" });
    f.project.buildAndTestCommand = [process.execPath, "-e", "console.log('built'); process.exit(3)"];
    await checks.refresh(target());
    let done = await settled(() => f.state.pullRequests?.[0]);
    assert.equal(done.review?.state, "unavailable", "no engine: the review says why");
    assert.match(done.review?.reason ?? "", /engine isn't running/);
    assert.equal(done.proposedMerge?.state, "failed");
    assert.equal(done.proposedMerge?.exitCode, 3);
    assert.match(done.proposedMerge?.output ?? "", /built/);
    assert.deepEqual(done.proposedMerge?.command, f.project.buildAndTestCommand);

    f.project.buildAndTestCommand = [process.execPath, "-e", "process.exit(0)"];
    await checks.refresh(target(), "merge");
    done = await settled(() => f.state.pullRequests?.[0]);
    assert.equal(done.proposedMerge?.state, "passed");
    assert.equal(done.proposedMerge?.exitCode, 0);

    // Someone else lands a change to the same line on main.
    await git(f.repo, ["switch", "main"]);
    await writeFile(join(f.repo, "app.ts"), "export const version = 3;\n");
    await git(f.repo, ["commit", "-am", "Version 3"]);
    await git(f.repo, ["push", "origin", "main"]);
    await git(f.repo, ["switch", "feat/mc-12"]);
    const view = await checks.refresh(target());
    assert.equal(
      f.state.pullRequests?.[0].proposedMerge?.state,
      "passed",
      "a base that moved is offered again, not run again by itself",
    );
    assert.equal(
      mergeGate({ base: "main", status: ready, headSha: view.headSha, targetSha: view.targetSha, proposedMerge: f.state.pullRequests?.[0].proposedMerge }).recheck,
      true,
    );
    await checks.refresh(target(), "merge");
    done = await settled(() => f.state.pullRequests?.[0]);
    assert.equal(done.proposedMerge?.state, "failed");
    assert.deepEqual(done.proposedMerge?.conflicts, ["app.ts"]);
    assert.equal(done.proposedMerge?.exitCode, undefined, "nothing was built");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("the build that ran before the work was shared stands for the proposed merge, while the base has nothing newer", async () => {
  const f = await repository();
  try {
    const checks = new PrChecks({
      state: () => f.state,
      changed: async () => {},
      dataDir: f.dataDir,
      readChanges: async (task) => ({ taskId: task.id, checkpoints: [], files: 0, additions: 0, deletions: 0 }),
    });
    const target = () => ({ epic: f.epic, record: f.record, project: f.project, path: f.repo, remote: "origin" });
    // A command that would fail if it ran: it must not run.
    f.project.buildAndTestCommand = [process.execPath, "-e", "process.exit(9)"];
    const head = await git(f.repo, ["rev-parse", "refs/heads/feat/mc-12"]);
    f.epic.publishing = {
      state: "published",
      revision: head,
      built: { command: ["npm", "test"], durationMs: 4200 },
      at: "2026-12-03T10:00:00.000Z",
    };
    await checks.refresh(target());
    let done = await settled(() => f.state.pullRequests?.[0]);
    assert.equal(done.proposedMerge?.state, "passed");
    assert.deepEqual(done.proposedMerge?.command, ["npm", "test"]);
    assert.equal(done.proposedMerge?.durationMs, 4200);
    assert.match(done.proposedMerge?.notes?.join(" ") ?? "", /before it was shared/);

    // main moves: the merge is a different tree now, so it is built for real.
    await git(f.repo, ["switch", "main"]);
    await writeFile(join(f.repo, "other.ts"), "export const other = 1;\n");
    await git(f.repo, ["add", "-A"]);
    await git(f.repo, ["commit", "-m", "Other"]);
    await git(f.repo, ["push", "origin", "main"]);
    await git(f.repo, ["switch", "feat/mc-12"]);
    await checks.refresh(target(), "merge");
    done = await settled(() => f.state.pullRequests?.[0]);
    assert.equal(done.proposedMerge?.state, "failed");
    assert.equal(done.proposedMerge?.exitCode, 9);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

const fakeGitHubCli = fileURLToPath(new URL("./fixtures/fake-gh.mjs", import.meta.url));

test("Merge refuses a proposed merge of an older base, and records the merge commit", async () => {
  const f = await repository();
  try {
    const ghState = join(f.root, "gh-state.json");
    const pr = {
      number: 7,
      url: f.record.url,
      state: "OPEN",
      isDraft: false,
      reviewDecision: "APPROVED",
      mergeStateStatus: "CLEAN",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
      mergeCommit: { oid: newer },
    };
    await writeFile(ghState, JSON.stringify({ calls: [], pr, mergeMethod: "MERGE" }));
    const service = createPullRequestService({
      state: () => f.state,
      changed: async () => {},
      openUrl: async () => {},
      findGitHubCli: async () => ({
        command: process.execPath,
        prefix: [fakeGitHubCli],
        env: { FAKE_GH_STATE: ghState },
      }),
      readChanges: async (task) => ({ taskId: task.id, checkpoints: [], files: 0, additions: 0, deletions: 0 }),
      retireShippedGoal: async () => ({ kind: "kept", reason: "kept" }),
    });
    const oldTip = await git(f.repo, ["rev-parse", "main"]);
    f.record.proposedMerge = built({ headSha: await git(f.repo, ["rev-parse", "HEAD"]), targetSha: oldTip });
    await git(f.repo, ["switch", "main"]);
    await writeFile(join(f.repo, "other.ts"), "export {};\n");
    await git(f.repo, ["add", "-A"]);
    await git(f.repo, ["commit", "-m", "Another PR landed"]);
    await git(f.repo, ["push", "origin", "main"]);
    await git(f.repo, ["switch", "feat/mc-12"]);
    await assert.rejects(service.merge("e1"), /main moved since the proposed merge was checked/);
    const { readFile } = await import("node:fs/promises");
    const calls = () => readFile(ghState, "utf8").then((text) => JSON.parse(text).calls as string[][]);
    assert.ok(!(await calls()).some((call) => call[1] === "merge"), "nothing was merged");

    f.record.proposedMerge = built({
      headSha: await git(f.repo, ["rev-parse", "HEAD"]),
      targetSha: await git(f.repo, ["rev-parse", "main"]),
    });
    const merged = await service.merge("e1");
    assert.ok((await calls()).some((call) => call[1] === "merge"));
    assert.equal(merged.pullRequest.number, 7);
    assert.equal(merged.pullRequest.mergeCommit, newer);
    assert.equal(f.state.pullRequests?.[0].mergeCommit, newer);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
