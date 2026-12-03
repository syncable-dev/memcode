import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { initialState } from "../src/seed";
import { WorkerChangeJournal, readWorkerChanges } from "../runtime/changes";
import { captureStoryReview } from "../runtime/code-review-snapshot";
import { git } from "../runtime/local";
import type { ChangeCheckpoint } from "../src/changes";

const rustPath = "crates/murmur-capacity/src/lib.rs";

/** Rust source shaped like Murmur's capacity crate: several KB, non-ASCII comments. */
function rustSource(version: number, functions = 60) {
  const body = [
    "//! Capacity sampling — CPU and memory feed the pressure policy.",
    "use std::time::Duration;",
    "",
    "/// Sustained pressure window · the policy waits this long.",
    "pub const WINDOW: Duration = Duration::from_secs(30);",
    "",
    "pub fn validate_demo(seconds: u64) -> Result<(), String> {",
    "    if !(1..=30).contains(&seconds) {",
    '        return Err("demo load must last 1–30 seconds".into());',
    "    }",
    "    Ok(())",
    "}",
  ];
  for (let index = 0; index < functions; index++)
    body.push(
      "",
      `/// Weighted sample ${index} — peers keep their share…`,
      `pub fn weight_${index}(samples: &[u64]) -> u64 {`,
      `    samples.iter().map(|sample| sample * ${index + version}).sum()`,
      "}",
    );
  return body.join("\n") + "\n";
}

/** How a Windows ANSI writer (for example PowerShell 5.1 Set-Content) saves that text. */
function windowsAnsi(text: string) {
  const codes: Record<string, number> = { "—": 0x97, "–": 0x96, "…": 0x85, "·": 0xb7 };
  return Buffer.from(
    [...text.replaceAll("\n", "\r\n")].map((char) => {
      if (char in codes) return codes[char];
      const code = char.charCodeAt(0);
      assert.ok(code < 0x80, `unexpected character ${char}`);
      return code;
    }),
  );
}

async function fixture(
  t: { after(fn: () => Promise<void>): void },
  initial: Record<string, string> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "memcode-source-capture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init", "--initial-branch=epic/capacity"]);
  await writeFile(join(root, ".gitignore"), ".memcode/\n");
  for (const [path, content] of Object.entries(initial)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await git(root, ["add", "--all"]);
  await git(root, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "initial",
  ]);
  const state = initialState();
  const project = { ...state.projects[0], path: root, example: false };
  const task = {
    ...state.tasks[0],
    id: "capacity",
    example: false,
    scope: [rustPath, "assets/logo.bin"],
    run: {
      state: "running" as const,
      branch: "epic/capacity",
      workspace: root,
    },
  };
  const journal = new WorkerChangeJournal();
  const save = async (path: string, content: string | Buffer) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
    await journal.checkpoint(project, task);
  };
  await journal.begin(project, task);
  return { root, project, task, journal, save };
}

test("a Rust file first saved in a Windows code page keeps its patch once it is UTF-8", async (t) => {
  const f = await fixture(t);
  // Murmur MC-005: the first save was CRLF Windows-1252 text, the next ones UTF-8.
  await f.save(rustPath, windowsAnsi(rustSource(0)));
  await f.save(rustPath, rustSource(1));
  const final = rustSource(1).replace(
    "pub const WINDOW",
    "/// Pressure → handoff — only after the window.\npub const WINDOW",
  );
  await f.save(rustPath, final);
  await f.journal.release(f.project, f.task);

  const changes = await readWorkerChanges(f.task);
  for (const file of changes.checkpoints.flatMap((entry) => entry.files))
    assert.equal(file.binary, false, "Text in a Windows code page is not binary");

  const review = await captureStoryReview(f.task);
  assert.doesNotMatch(review.limitations.join("\n"), /binary/);
  assert.deepEqual(review.patchGaps, []);
  assert.match(review.patch, /^\+\+\+ b\/crates\/murmur-capacity\/src\/lib\.rs$/m);
  assert.match(review.patch, /^\+\/\/\/ Pressure → handoff — only after the window\.$/m);
  assert.match(review.patch, /^\+    samples\.iter\(\)\.map\(\|sample\| sample \* 60\)\.sum\(\)$/m);
  assert.equal(review.baseFiles[rustPath], "");
});

test("a journal from an older build that flagged an earlier save as binary still yields the patch", async (t) => {
  // The Murmur store: saves 1 and 2 were recorded with binary: true, save 3 as text.
  const f = await fixture(t);
  const directory = join(f.root, ".memcode", "workers", f.task.id, "changes");
  await mkdir(join(directory, "blobs"), { recursive: true });
  const hash = (data: string | Buffer) =>
    createHash("sha256").update(data).digest("hex");
  const versions = [
    windowsAnsi(rustSource(0)),
    windowsAnsi(rustSource(1)),
    Buffer.from(rustSource(2)),
  ];
  const checkpoints: ChangeCheckpoint[] = versions.map((content, index) => ({
    id: "save-" + index,
    runId: "run",
    taskId: f.task.id,
    agentId: "memcode:" + f.task.id,
    harness: "claude",
    branch: "epic/capacity",
    startedAt: new Date().toISOString(),
    at: new Date().toISOString(),
    basis: "fleet-reservation",
    files: [
      {
        path: rustPath,
        status: index ? "modified" : "added",
        additions: 0,
        deletions: 0,
        binary: index < 2,
        hunks: [],
        ...(index ? { beforeHash: hash(versions[index - 1]) } : {}),
        afterHash: hash(content),
      },
    ],
  }));
  for (const content of versions)
    await writeFile(join(directory, "blobs", hash(content)), content);
  await writeFile(
    join(directory, "checkpoints.jsonl"),
    checkpoints.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
  await mkdir(dirname(join(f.root, rustPath)), { recursive: true });
  await writeFile(join(f.root, rustPath), versions[2]);

  const review = await captureStoryReview(f.task);
  assert.doesNotMatch(review.limitations.join("\n"), /binary|Windows-1252/);
  assert.deepEqual(review.patchGaps, []);
  assert.match(review.patch, /^\+    samples\.iter\(\)\.map\(\|sample\| sample \* 61\)\.sum\(\)$/m);
  assert.equal(review.snapshot.files[0].path, rustPath);
});

test("a CRLF Rust file with non-ASCII UTF-8 comments is reviewed as text", async (t) => {
  const before = rustSource(0).replaceAll("\n", "\r\n");
  const f = await fixture(t, { [rustPath]: before });
  const after = before.replace(
    "pub const WINDOW",
    "/// Pressure → handoff — only after the window.\r\npub const WINDOW",
  );
  assert.ok(Buffer.byteLength(after) > 8_000);
  await f.save(rustPath, after);
  await f.journal.release(f.project, f.task);

  const [file] = (await readWorkerChanges(f.task)).checkpoints.flatMap(
    (entry) => entry.files,
  );
  assert.equal(file.binary, false);
  assert.equal(file.additions, 1);

  const review = await captureStoryReview(f.task);
  assert.deepEqual(review.patchGaps, []);
  assert.match(review.patch, /^\+\/\/\/ Pressure → handoff — only after the window\.\r$/m);
  assert.equal(review.snapshot.additions, 1);
  assert.equal(review.snapshot.deletions, 0);
});

test("text that is still in a Windows code page is reviewed with a note", async (t) => {
  const f = await fixture(t);
  await f.save(rustPath, windowsAnsi(rustSource(0)));
  await f.journal.release(f.project, f.task);

  const [file] = (await readWorkerChanges(f.task)).checkpoints.flatMap(
    (entry) => entry.files,
  );
  assert.equal(file.binary, false);
  assert.ok(file.additions > 100, "The Changes tab shows its lines");

  const review = await captureStoryReview(f.task);
  assert.deepEqual(review.patchGaps, []);
  assert.match(review.patch, /^\+        return Err\("demo load must last 1–30 seconds"\.into\(\)\);\r$/m);
  assert.match(review.limitations.join("\n"), /not UTF-8.*Windows-1252/);
});

test("a binary file is reported as a patch gap instead of disappearing", async (t) => {
  const f = await fixture(t);
  await f.save(rustPath, rustSource(0));
  await f.save("assets/logo.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  await f.journal.release(f.project, f.task);

  const review = await captureStoryReview(f.task);
  assert.deepEqual(review.patchGaps, [
    { path: "assets/logo.bin", reason: "it is a binary file" },
  ]);
  assert.match(review.patch, /^\+\+\+ b\/crates\/murmur-capacity\/src\/lib\.rs$/m);
  assert.doesNotMatch(review.patch, /logo\.bin/);
  assert.ok(review.snapshot.files.some((file) => file.path === "assets/logo.bin"));
});

test("a file that changed after its last checkpoint is a named patch gap", async (t) => {
  const f = await fixture(t);
  await f.save(rustPath, rustSource(0));
  await f.journal.release(f.project, f.task);
  await writeFile(join(f.root, rustPath), "// replaced by someone else\n");

  const review = await captureStoryReview(f.task);
  assert.equal(review.patch, "");
  const [gap, ...others] = review.patchGaps ?? [];
  assert.deepEqual(others, []);
  assert.equal(gap.path, rustPath);
  assert.match(gap.reason, /changed after/);
});
