import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { childEnv } from "./commands";
import { stopReviewProcess } from "./review-agent";

/**
 * Runs the project's build and test command on the proposed merge: the program with
 * its arguments, never through a shell, stopped (with its children) at the time limit.
 */

const outputTail = 6000;

export interface Program {
  command: string;
  prefix: string[];
  env?: Record<string, string>;
}

/**
 * On Windows these launchers are batch files, which can't run without a shell. Their
 * JavaScript entry runs with Node instead, the way the batch file would run it.
 */
const nodeLaunchers: Record<string, string> = {
  npm: "node_modules/npm/bin/npm-cli.js",
  npx: "node_modules/npm/bin/npx-cli.js",
  pnpm: "node_modules/pnpm/bin/pnpm.cjs",
  yarn: "node_modules/yarn/bin/yarn.js",
};

export async function resolveProgram(
  name: string,
  cwd: string,
  options: { platform?: NodeJS.Platform; path?: string } = {},
): Promise<Program> {
  const windows = (options.platform ?? process.platform) === "win32";
  if (/[\\/]/.test(name)) {
    const path = isAbsolute(name) ? name : resolve(cwd, name);
    if (!(await isFile(path)))
      throw new Error(`${name} isn't a file in the checkout.`);
    return fileProgram(path, windows);
  }
  const dirs = [
    ...new Set(
      (options.path ?? pathOf(childEnv()))
        .split(delimiter)
        .map((dir) => dir.replace(/^"|"$/g, "").trim())
        .filter((dir) => dir && isAbsolute(dir)),
    ),
  ];
  let batch: string | undefined;
  for (const dir of dirs) {
    if (!windows) {
      const path = join(dir, name);
      if ((await isFile(path)) && (await executable(path)))
        return { command: path, prefix: [] };
      continue;
    }
    for (const extension of /\.(exe|com)$/i.test(name) ? [""] : [".exe", ".com"]) {
      const path = join(dir, name + extension);
      if (await isFile(path)) return { command: path, prefix: [] };
    }
    const shim = join(dir, `${name}.cmd`);
    if (/\.\w+$/.test(name) || !(await isFile(shim))) continue;
    const entry = nodeLaunchers[name.toLowerCase()];
    if (entry && (await isFile(join(dir, entry))))
      return { command: await nodeBeside(dir, dirs), prefix: [join(dir, entry)] };
    batch ??= shim;
  }
  if (batch)
    throw new Error(
      `${name} is a batch file (${batch}), and MemCode runs the command without a shell. Use the program it starts instead.`,
    );
  throw new Error(`MemCode couldn't find ${name} on this computer.`);
}

async function fileProgram(path: string, windows: boolean): Promise<Program> {
  if (/\.(?:c|m)?js$/i.test(path))
    return {
      command: process.execPath,
      prefix: [path],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
  if (windows && /\.(?:cmd|bat|ps1)$/i.test(path))
    throw new Error(
      `${path} is a script that needs a shell, and MemCode runs the command without one. Use the program it starts instead.`,
    );
  return { command: path, prefix: [] };
}

/** The Node that came with the launcher, else one on PATH, else MemCode's own. */
async function nodeBeside(dir: string, dirs: string[]): Promise<string> {
  for (const candidate of [dir, ...dirs]) {
    const path = join(candidate, "node.exe");
    if (await isFile(path)) return path;
  }
  return process.execPath;
}

export interface CommandRun {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  durationMs: number;
}

export async function runCommand(
  argv: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CommandRun> {
  if (!argv.length) throw new Error("No command was given.");
  const program = await resolveProgram(argv[0], cwd);
  signal?.throwIfAborted();
  const started = Date.now();
  const child = spawn(program.command, [...program.prefix, ...argv.slice(1)], {
    cwd,
    env: { ...childEnv(), ...program.env },
    windowsHide: true,
    shell: false,
    // Its own process group, so stopping it stops what it started.
    detached: process.platform !== "win32",
  });
  child.stdin.end();
  let tail = "";
  const collect = (chunk: Buffer) => {
    tail = (tail + chunk.toString("utf8")).slice(-outputTail * 4);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  let timedOut = false;
  const stop = () => void stopReviewProcess(child).catch(() => undefined);
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const exitCode = await new Promise<number | null>((done, fail) => {
      child.once("error", fail);
      child.once("close", (code) => done(code));
    });
    return {
      exitCode: timedOut ? null : exitCode,
      timedOut,
      output: stripVTControlCharacters(tail).replace(/\r\n?/g, "\n").slice(-outputTail).trimEnd(),
      durationMs: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

function pathOf(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((name) => name.toLowerCase() === "path");
  return (key && env[key]) || "";
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isFile(),
    () => false,
  );
}

async function executable(path: string): Promise<boolean> {
  return access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
}
