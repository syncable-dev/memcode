import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { git } from "../runtime/local";
import { joinPublishedBranch } from "../runtime/goal-publish";
import { fetchRevisions } from "../runtime/pr-git";
import { refetchIfRaced } from "../runtime/remote-fetch";

const BRANCH = "feat/tray-widget";

/** A teammate's computer that pushes, and the reviewer's that fetches. */
async function teammateAndReviewer(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "memcode-remote-fetch-"));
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
  const teammate = await clone("teammate");
  await git(teammate, ["checkout", "-q", "-b", "main"]).catch(() => undefined);
  await writeFile(join(teammate, "tray.rs"), "fn tray() {}\n");
  await git(teammate, ["add", "-A"]);
  await git(teammate, ["commit", "-q", "-m", "start"]);
  await git(teammate, ["push", "-q", "origin", "main"]);
  await git(teammate, ["checkout", "-q", "-b", BRANCH]);
  const push = async (line: string) => {
    await writeFile(join(teammate, "tray.rs"), `fn tray() { ${line} }\n`);
    await git(teammate, ["commit", "-q", "-a", "-m", line]);
    await git(teammate, ["push", "-q", "origin", BRANCH]);
    return git(teammate, ["rev-parse", "HEAD"]);
  };
  await push("slots();");
  const reviewer = await clone("reviewer");
  await git(reviewer, ["fetch", "-q", "origin"]);
  return { reviewer, push };
}

test("two parts of the app reading a branch a teammate just pushed to both get the new commits", async (t) => {
  const { reviewer, push } = await teammateAndReviewer(t);
  for (const line of ["poll();", "retry();", "sleep();"]) {
    const pushed = await push(line);

    const both = await Promise.all([
      fetchRevisions(reviewer, { remote: "origin", base: "main", branch: BRANCH }),
      fetchRevisions(reviewer, { remote: "origin", base: "main", branch: BRANCH }),
    ]);

    assert.deepEqual(both.map((revisions) => revisions.headSha), [pushed, pushed]);
  }
});

test("joining a teammate's branch from two places at once joins it both times", async (t) => {
  const { reviewer, push } = await teammateAndReviewer(t);
  // The first time, both find no branch of that name here and both make it.
  assert.deepEqual(
    await Promise.all([joinPublishedBranch(reviewer, BRANCH), joinPublishedBranch(reviewer, BRANCH)]),
    [true, true],
  );
  for (const line of ["poll();", "retry();", "sleep();"]) {
    await push(line);

    const joined = await Promise.all([
      joinPublishedBranch(reviewer, BRANCH),
      joinPublishedBranch(reviewer, BRANCH),
    ]);

    assert.deepEqual(joined, [true, true]);
  }
});

test("a fetch that lost the race for a branch is asked again, and other failures are not", async () => {
  const raced = new Error(
    "error: cannot lock ref 'refs/remotes/origin/feat/e6': is at db8a44e but expected c9f3431",
  );
  let asked = 0;
  const value = await refetchIfRaced(async () => {
    if (++asked === 1) throw raced;
    return "fetched";
  });
  assert.equal(value, "fetched");
  assert.equal(asked, 2);

  let offline = 0;
  await assert.rejects(
    refetchIfRaced(async () => {
      offline += 1;
      throw new Error("fatal: unable to access 'https://github.com/': Could not resolve host");
    }),
    /Could not resolve host/,
  );
  assert.equal(offline, 1);
});

test("a branch that keeps moving under a fetch gives up after a few tries", async () => {
  let asked = 0;
  await assert.rejects(
    refetchIfRaced(async () => {
      asked += 1;
      throw new Error("error: cannot lock ref 'refs/remotes/origin/main': is at a but expected b");
    }),
    /cannot lock ref/,
  );
  assert.equal(asked, 3);
});
