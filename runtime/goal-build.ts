import { buildTimeoutMinutes } from "../src/pull-request";
import { runCommand } from "./pr-command";
import { withCheckout } from "./pr-git";

/** How a run of the project's build and test command ended. */
export interface BuildRun {
  /** "unavailable": the command could not start, and `reason` says why. */
  state: "passed" | "failed" | "unavailable";
  exitCode?: number | null;
  timedOut?: boolean;
  /** The last part of the command's output. */
  output?: string;
  durationMs?: number;
  reason?: string;
}

/** A build of one commit. */
export interface BuildVerdict extends BuildRun {
  revision: string;
  command: string[];
}

/** Runs the project's build and test command in a folder, without a shell. */
export async function runBuild(
  command: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BuildRun> {
  try {
    const run = await runCommand(command, cwd, timeoutMs, signal);
    return {
      state: run.exitCode === 0 && !run.timedOut ? "passed" : "failed",
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      output: run.output,
      durationMs: run.durationMs,
    };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      state: "unavailable",
      reason: `The build and test command couldn't start: ${(error as Error).message}`,
    };
  }
}

/**
 * Builds one commit of a goal on a clean temporary copy, which is removed afterwards.
 * Work in the goal's own folder is neither read nor touched, so workers go on meanwhile.
 * Answers nothing when the project has no build and test command.
 */
export async function buildRevision(input: {
  /** A folder of the repository that has the commit. */
  path: string;
  /** MemCode's data folder, where the temporary copy goes. */
  dataDir: string;
  revision: string;
  command?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<BuildVerdict | undefined> {
  const { command, revision } = input;
  if (!command?.length) return undefined;
  const timeoutMs = input.timeoutMs ?? buildTimeoutMinutes * 60_000;
  const { value } = await withCheckout(input.path, input.dataDir, revision, (checkout) =>
    runBuild(command, checkout, timeoutMs, input.signal),
  );
  return { ...value, revision, command };
}
