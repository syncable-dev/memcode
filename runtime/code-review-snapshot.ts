import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createTwoFilesPatch } from "diff";
import type { WorkItem } from "../src/shared";
import type {
  CodeReviewPatchGap,
  ReviewFileAttribution,
  StoryReviewRun,
} from "../src/code-review";
import { decodeSource, readWorkerChanges } from "./changes";
import { checkSourceBinding } from "./verification";
import { git, within } from "./local";
import {
  projectStoryContribution,
  projectStorySegments,
} from "./code-review-projection";

const digest = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const hash = /^[a-f0-9]{64}$/;
async function boundedContent(path: string): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > 2_000_000)
      throw Error("A review file exceeds the bounded snapshot size.");
    const data = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < data.length) {
      const result = await file.read(data, size, data.length - size, null);
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    const after = await file.stat();
    if (
      size !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw Error("A review file changed while its content was captured.");
    return data.subarray(0, size);
  } finally {
    await file.close();
  }
}
const safePath = (value: string) =>
  value.length > 0 &&
  value.length < 2000 &&
  !/[\x00-\x1f\\]/.test(value) &&
  !value.startsWith("/") &&
  !/^[A-Za-z]:/.test(value) &&
  !value
    .split("/")
    .some(
      (part) =>
        part === ".." ||
        part === ".git" ||
        part === ".memcode" ||
        part === "node_modules",
    );

export interface StoryReviewCapture {
  snapshot: StoryReviewRun["snapshot"];
  patch: string;
  baseFiles: Record<string, string>;
  implementationRunIds: string[];
  limitations: string[];
  /** Changed files whose patch is not in `patch`, each with the reason. */
  patchGaps?: CodeReviewPatchGap[];
  sourceBinding: string | null;
}

export function attributedReviewPaths(capture: StoryReviewCapture): string[] {
  return capture.snapshot.files
    .filter((file) => Object.hasOwn(capture.baseFiles, file.path) && !file.projection &&
      ["reservation", "native-edit", "verified-edits"].includes(file.attribution))
    .map((file) => file.path);
}

type ContinuousAttribution = Exclude<ReviewFileAttribution, "discontinuous">;
function combineAttribution(
  previous: ContinuousAttribution | undefined,
  basis: "native-edit" | "reservation" | "legacy",
): ContinuousAttribution {
  if (basis === "legacy" || previous === "legacy") return "legacy";
  return !previous || previous === basis ? basis : "verified-edits";
}

/** Compose only the edits attributed to this story. */
export async function captureStoryReview(
  task: WorkItem,
  runId?: string,
): Promise<StoryReviewCapture> {
  if (!task.run.workspace)
    throw Error("This task has no execution workspace to review.");
  const root = await realpath(task.run.workspace);
  const branch = await git(root, ["branch", "--show-current"]);
  if (!branch || (task.run.branch && branch !== task.run.branch))
    throw Error(
      "The task workspace changed branch. Restore its goal branch before reviewing.",
    );
  const sourceBinding = await checkSourceBinding(root);
  const changes = await readWorkerChanges(task);
  const checkpoints = runId
    ? changes.checkpoints.filter((checkpoint) => checkpoint.runId === runId)
    : changes.checkpoints;
  const blobs = resolve(
    root,
    ".memcode",
    "workers",
    task.id,
    "changes",
    "blobs",
  );
  if (!within(root, blobs))
    throw Error("The change journal resolves outside this project.");
  const files = new Map<
    string,
    {
      beforeHash?: string;
      afterHash?: string;
      basis: ContinuousAttribution;
      discontinuous: boolean;
      segments: Array<{ beforeHash?: string; afterHash?: string }>;
    }
  >();
  const limitations = new Set<string>();
  const patchGaps: CodeReviewPatchGap[] = [];
  /** A changed file left out of the patch is named, never silently dropped. */
  const gap = (path: string, reason: string, limitation: string) => {
    patchGaps.push({ path, reason });
    limitations.add(limitation);
  };
  if (changes.unverifiedEdits)
    limitations.add(
      `${changes.unverifiedEdits} worker edit${changes.unverifiedEdits === 1 ? "" : "s"} could not be bound to exact before-and-after file contents. The Changes tab shows the recorded diff. Review coverage excludes those edits.`,
    );
  if (!sourceBinding)
    limitations.add(
      "The full source snapshot could not be verified within the capture limits.",
    );
  for (const checkpoint of checkpoints) {
    if (checkpoint.taskId !== task.id || checkpoint.branch !== branch) {
      limitations.add(
        "Some earlier checkpoints belong to another execution branch and were excluded.",
      );
      continue;
    }
    if (checkpoint.basis === "native-receipt") {
      limitations.add(
        "A worker edit has no verified file snapshot and was excluded.",
      );
      continue;
    }
    for (const file of checkpoint.files) {
      if (
        !safePath(file.path) ||
        (file.beforeHash && !hash.test(file.beforeHash)) ||
        (file.afterHash && !hash.test(file.afterHash))
      )
        throw Error(
          "The task change journal contains an invalid file binding.",
        );
      const previous = files.get(file.path);
      const continuous = !previous || previous.afterHash === file.beforeHash;
      // The journal's per-save binary flag is not carried forward: older builds
      // flagged Windows code-page text as binary, and one such save hid every
      // later patch of the file. Binary is decided from the compared contents.
      files.set(file.path, {
        beforeHash: previous ? previous.beforeHash : file.beforeHash,
        afterHash: file.afterHash,
        basis: combineAttribution(
          previous?.basis,
          checkpoint.basis === "native-edit"
            ? "native-edit"
            : checkpoint.basis === "fleet-reservation"
              ? "reservation"
              : "legacy",
        ),
        discontinuous: !continuous || previous?.discontinuous === true,
        // Retain one overflow sentinel without quadratic/unbounded journal copies.
        segments:
          (previous?.segments.length ?? 0) >= 17
            ? previous!.segments
            : [
                ...(previous?.segments ?? []),
                { beforeHash: file.beforeHash, afterHash: file.afterHash },
              ],
      });
    }
  }
  if (files.size > 200)
    throw Error(
      "Narrow this task to at most 200 changed files before reviewing.",
    );
  let bytes = 0;
  const readBlobs = new Map<string, Buffer>();
  const blob = async (value: string | undefined): Promise<Buffer> => {
    if (!value) return Buffer.alloc(0);
    const cached = readBlobs.get(value);
    if (cached) return cached;
    const path = await realpath(join(blobs, value));
    if (!within(blobs, path))
      throw Error("A saved change blob resolves outside its journal.");
    const data = await boundedContent(path);
    // Binary content only decides a patch gap; it is neither kept nor counted.
    if (data.includes(0)) return data;
    bytes += data.length;
    if (data.length > 2_000_000 || bytes > 32_000_000)
      throw Error("The task exceeds the bounded review snapshot size.");
    if (digest(data) !== value)
      throw Error("A saved change blob failed its content check.");
    readBlobs.set(value, data);
    return data;
  };
  let patch = "",
    additions = 0,
    deletions = 0;
  const baseFiles: Record<string, string> = {};
  const captured: StoryReviewRun["snapshot"]["files"] = [];
  for (const [path, file] of files) {
    // Equal whole-file endpoints prove a net no-op only for a continuous own
    // chain. With peers between reservations, an own fix may undo their edit.
    if (file.beforeHash === file.afterHash && !file.discontinuous) continue;
    const entry: StoryReviewRun["snapshot"]["files"][number] = {
      path,
      beforeHash: file.beforeHash,
      afterHash: file.afterHash,
      attribution: file.discontinuous ? "discontinuous" : file.basis,
    };
    captured.push(entry);
    const segmentProjection = file.discontinuous;
    if (
      segmentProjection &&
      (file.basis === "legacy" ||
        file.segments.length > 16 ||
        file.segments.some(
          (segment) => !segment.beforeHash || !segment.afterHash,
        ))
    ) {
      gap(
        path,
        file.segments.length > 16
          ? "it was edited too many times alongside other workers to separate this task's part"
          : file.basis === "legacy"
            ? "an older change record can't separate this task's edits from other workers' edits"
            : "it was added or deleted while other workers edited it",
        `Changes to ${path} include an intervening edit. ${file.segments.length > 16 ? "The journal exceeds the bounded 16-segment projection." : file.basis === "legacy" ? "An older scoped baseline cannot establish ownership of every edit." : "Added/deleted-file transitions cannot be projected across peer edits."} They were not attributed to this task as one patch.`,
      );
      continue;
    }
    if (file.basis === "legacy")
      limitations.add(
        `Attribution for ${path} uses an older scoped baseline rather than a Fleet reservation.`,
      );
    const candidate = resolve(root, path);
    if (!within(root, candidate))
      throw Error("A changed file resolves outside this project.");
    let currentHash: string | undefined, current: Buffer | undefined;
    try {
      const actual = await realpath(candidate);
      if (!within(root, actual))
        throw Error("A changed file resolves outside this project.");
      current = await boundedContent(actual);
      currentHash = digest(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const needsProjection = segmentProjection || currentHash !== file.afterHash;
    if (
      needsProjection &&
      (!file.beforeHash ||
        !file.afterHash ||
        !current ||
        file.basis === "legacy")
    ) {
      gap(
        path,
        "it changed after this task's last recorded edit",
        `${path} changed after the task's last checkpoint. Capture its current contribution before reviewing.`,
      );
      continue;
    }
    const before = await blob(file.beforeHash),
      after = await blob(file.afterHash);
    const segmentBlobs: Array<{ before: Buffer; after: Buffer }> = [];
    if (segmentProjection)
      for (const segment of file.segments)
        segmentBlobs.push({
          before: await blob(segment.beforeHash),
          after: await blob(segment.afterHash),
        });
    const compared = [
      before,
      after,
      ...segmentBlobs.flatMap((segment) => [segment.before, segment.after]),
      ...(needsProjection ? [current!] : []),
    ];
    if (compared.some((data) => data.includes(0))) {
      gap(
        path,
        "it is a binary file",
        `${path} is binary and needs a separate content review.`,
      );
      continue;
    }
    let windowsCodePage = false;
    const decode = (data: Buffer) => {
      const source = decodeSource(data);
      if (!source) throw Error("Binary content cannot be read as source.");
      if (source.encoding !== "utf-8") windowsCodePage = true;
      return source.text;
    };
    let oldText: string, newText: string;
    try {
      oldText = decode(before);
      newText = decode(after);
      if (needsProjection) {
        const currentText = decode(current!);
        const projection = segmentProjection
          ? projectStorySegments(
              segmentBlobs.map((segment) => ({
                before: decode(segment.before),
                after: decode(segment.after),
              })),
              currentText,
            )
          : projectStoryContribution(oldText, newText, currentText);
        if (!projection.ok) {
          gap(
            path,
            segmentProjection
              ? "another worker edited it in between, and this task's part couldn't be separated"
              : "it changed after this task's last recorded edit, and this task's part couldn't be separated",
            `${path} ${segmentProjection ? "includes an intervening edit" : "changed after the task's last checkpoint"}. ${projection.reason}`,
          );
          continue;
        }
        if (projection.baseline === currentText) {
          limitations.add(
            `${path} has no net own source change after the journal segments and peer edits are separated.`,
          );
          continue;
        }
        oldText = projection.baseline;
        newText = currentText;
        entry.attribution = file.basis;
        entry.projection = {
          method: "unique-exact-context",
          baselineHash: digest(oldText),
          currentHash: currentHash!,
          hunks: projection.hunks,
          ...(segmentProjection
            ? { journalSegments: file.segments.length }
            : {}),
        };
      }
    } catch {
      gap(
        path,
        "its text could not be read",
        `${path} cannot be decoded as source text.`,
      );
      continue;
    }
    if (windowsCodePage)
      limitations.add(
        `${path} is not UTF-8 text. Its patch was read as Windows-1252; save it as UTF-8 for an exact review.`,
      );
    baseFiles[path] = oldText;
    const unified = createTwoFilesPatch(
      file.beforeHash ? `a/${path}` : "/dev/null",
      file.afterHash ? `b/${path}` : "/dev/null",
      oldText,
      newText,
      "",
      "",
      { context: 3 },
    );
    patch += `diff --git a/${path} b/${path}\n`;
    if (!file.beforeHash) patch += "new file mode 100644\n";
    if (!file.afterHash) patch += "deleted file mode 100644\n";
    patch += unified.replace(/^=+\n/, "");
    let inHunk = false;
    for (const line of unified.split("\n")) {
      if (line.startsWith("@@")) inHunk = true;
      if (inHunk && line.startsWith("+")) additions++;
      if (inHunk && line.startsWith("-")) deletions++;
    }
  }
  const finalSource = await checkSourceBinding(root);
  if (sourceBinding && finalSource && sourceBinding !== finalSource)
    limitations.add(
      "Source changed during capture; this snapshot cannot certify the current code.",
    );
  else if (sourceBinding && !finalSource)
    limitations.add("The final source fingerprint is unavailable; this snapshot cannot certify the current code.");
  const commit = await git(root, ["rev-parse", "HEAD"]);
  const journalRevision = digest(
    JSON.stringify(
      changes.unverifiedEdits
        ? [checkpoints, changes.unverifiedRevision]
        : checkpoints,
    ),
  );
  const patchHash = digest(patch);
  return {
    snapshot: {
      id: digest(
        JSON.stringify([
          task.id,
          branch,
          commit,
          finalSource,
          journalRevision,
          patchHash,
        ]),
      ),
      branch,
      commit,
      patchHash,
      journalRevision,
      sourceRevision: null,
      graphRevision: null,
      files: captured,
      additions,
      deletions,
    },
    patch,
    baseFiles,
    sourceBinding: finalSource,
    implementationRunIds: [
      ...new Set(checkpoints.map((checkpoint) => checkpoint.runId)),
    ],
    limitations: [...limitations],
    patchGaps,
  };
}
