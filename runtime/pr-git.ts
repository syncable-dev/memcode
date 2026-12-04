import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { childEnv, exec, git } from "./local";
import { refetchIfRaced } from "./remote-fetch";

/**
 * The Git side of the checks before Merge. Each check works in a temporary checkout
 * under MemCode's data folder, so edits workers make meanwhile can't leak into it, and
 * the checkout is removed afterwards. Nothing here commits, pushes or moves a branch.
 */

const networkTimeoutMs = 120_000;

export interface PrRevisions {
  /** The pull request's head. */
  headSha: string;
  /** The base's tip on the remote. */
  targetSha: string;
}

/** Fetches the base and the pull request's head, and says which commits they are. */
export async function fetchRevisions(
  cwd: string,
  input: {
    remote: string;
    base: string;
    branch: string;
    /** The head GitHub reports, when the GitHub CLI is there. */
    headSha?: string;
    number?: number;
  },
): Promise<PrRevisions> {
  const { remote, base, branch } = input;
  await network(cwd, [
    "fetch",
    "--quiet",
    "--no-tags",
    remote,
    `+refs/heads/${base}:refs/remotes/${remote}/${base}`,
  ]).catch((error: Error) => {
    throw new Error(`Couldn't fetch ${base} from ${remote}: ${error.message}`);
  });
  const targetSha = await git(cwd, [
    "rev-parse",
    "--verify",
    `refs/remotes/${remote}/${base}^{commit}`,
  ]);
  const branchRef = `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`;
  if (!input.headSha) {
    await network(cwd, ["fetch", "--quiet", "--no-tags", remote, branchRef]).catch(
      (error: Error) => {
        throw new Error(`Couldn't fetch ${branch} from ${remote}: ${error.message}`);
      },
    );
    const headSha = await git(cwd, [
      "rev-parse",
      "--verify",
      `refs/remotes/${remote}/${branch}^{commit}`,
    ]);
    return { headSha, targetSha };
  }
  const headSha = input.headSha;
  if (!(await hasCommit(cwd, headSha)))
    await network(cwd, ["fetch", "--quiet", "--no-tags", remote, branchRef]).catch(
      () => undefined,
    );
  // Someone else's push to the pull request can be on GitHub only.
  if (!(await hasCommit(cwd, headSha)) && input.number)
    await network(cwd, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      remote,
      `refs/pull/${input.number}/head`,
    ]).catch(() => undefined);
  if (!(await hasCommit(cwd, headSha)))
    throw new Error(
      `The pull request's head on GitHub (${headSha.slice(0, 7)}) isn't on this computer, and fetching it from ${remote} failed.`,
    );
  return { headSha, targetSha };
}

/** The base's tip on the remote right now, without fetching it. */
export async function remoteTip(
  cwd: string,
  remote: string,
  base: string,
): Promise<string | undefined> {
  const listed = await network(cwd, [
    "ls-remote",
    "--heads",
    remote,
    `refs/heads/${base}`,
  ]).catch(() => "");
  const sha = listed.split(/\s/)[0];
  return /^[0-9a-f]{40,64}$/i.test(sha ?? "") ? sha : undefined;
}

/** Runs `use` in a temporary checkout of `sha`, then removes the checkout. */
export async function withCheckout<T>(
  repository: string,
  dataDir: string,
  sha: string,
  use: (checkout: string, hooks: string) => Promise<T>,
): Promise<{ value: T; cleanup?: string }> {
  const root = join(dataDir, "pr-checks");
  // An empty hooks folder: a check never runs the repository's Git hooks.
  const hooks = join(root, "no-hooks");
  await mkdir(hooks, { recursive: true });
  const checkout = join(root, randomUUID().slice(0, 12));
  await git(repository, [
    "-c",
    "core.longpaths=true",
    "-c",
    `core.hooksPath=${hooks}`,
    "worktree",
    "add",
    "--detach",
    "--quiet",
    checkout,
    sha,
  ]).catch((error: Error) => {
    throw new Error(`Couldn't make a temporary checkout: ${lastLine(error)}`);
  });
  let value: T;
  try {
    value = await use(checkout, hooks);
  } catch (error) {
    await removeCheckout(repository, checkout);
    throw error;
  }
  const cleanup = await removeCheckout(repository, checkout);
  return { value, ...(cleanup ? { cleanup } : {}) };
}

/** Never throws: a checkout that stays behind is said, not fatal. */
async function removeCheckout(
  repository: string,
  checkout: string,
): Promise<string | undefined> {
  const removed = await git(repository, [
    "-c",
    "core.longpaths=true",
    "worktree",
    "remove",
    "--force",
    checkout,
  ]).then(
    () => true,
    () => false,
  );
  if (removed) return undefined;
  await rm(checkout, { recursive: true, force: true }).catch(() => undefined);
  await git(repository, ["worktree", "prune"]).catch(() => undefined);
  return `The temporary checkout at ${checkout} couldn't be removed completely.`;
}

export type MergeOutcome =
  | { kind: "clean"; upToDate: boolean }
  | { kind: "conflicts"; files: string[] };

/** `git merge --no-commit --no-ff` of the head into the checked-out base. */
export async function tryMerge(
  checkout: string,
  headSha: string,
  hooks: string,
): Promise<MergeOutcome> {
  try {
    const output = await git(checkout, [
      "-c",
      "user.name=MemCode",
      "-c",
      "user.email=memcode@localhost",
      "-c",
      `core.hooksPath=${hooks}`,
      "merge",
      "--no-commit",
      "--no-ff",
      "--no-edit",
      headSha,
    ]);
    return { kind: "clean", upToDate: /already up to date/i.test(output) };
  } catch (error) {
    const files = (
      await git(checkout, ["diff", "--name-only", "--diff-filter=U"]).catch(
        () => "",
      )
    )
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (files.length) return { kind: "conflicts", files };
    throw new Error(`Git couldn't try the merge: ${lastLine(error)}`);
  }
}

async function hasCommit(cwd: string, sha: string): Promise<boolean> {
  return git(cwd, ["cat-file", "-e", `${sha}^{commit}`]).then(
    () => true,
    () => false,
  );
}

async function network(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await refetchIfRaced(() =>
      exec("git", args, {
        cwd,
        windowsHide: true,
        encoding: "utf8",
        timeout: networkTimeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...childEnv(), GIT_TERMINAL_PROMPT: "0" },
      }),
    );
    return stdout.trim();
  } catch (error) {
    throw new Error(lastLine(error));
  }
}

export function lastLine(error: unknown): string {
  const output = error as { stderr?: unknown; stdout?: unknown; message?: string };
  const text = [output.stderr, output.stdout]
    .map((value) => (typeof value === "string" ? value : ""))
    .join("\n")
    .trim();
  const line = (text || output.message || "")
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .pop();
  return (line ?? "unknown error").slice(0, 300);
}
