import assert from "node:assert/strict";
import test from "node:test";
import {
  harnessInvocation,
  harnessSlashCommands,
  parseSlashCommand,
  reportedSlashCommands,
  suggestedSlashCommands,
} from "../src/slash-commands";

test("a message that starts with a command name is that command", () => {
  assert.deepEqual(parseSlashCommand("/goal ship the board"), {
    name: "goal",
    args: "ship the board",
  });
  assert.deepEqual(parseSlashCommand("  /compact  "), {
    name: "compact",
    args: "",
  });
  assert.equal(parseSlashCommand("fix /goal handling"), undefined);
  assert.equal(parseSlashCommand("/ nothing"), undefined);
  assert.equal(parseSlashCommand("/usr/bin is missing"), undefined);
});

test("each harness offers its own commands", () => {
  assert.deepEqual(
    harnessSlashCommands("codex").map((command) => command.name),
    ["goal", "review", "compact"],
  );
  const claude = harnessSlashCommands("claude", ["compact", "deploy"]);
  assert.ok(claude.some((command) => command.name === "init"));
  assert.equal(claude.filter((command) => command.name === "compact").length, 1);
  assert.ok(claude.some((command) => command.name === "deploy"));
  assert.deepEqual(harnessSlashCommands("cursor"), []);
});

test("suggestions follow the command name being typed and stop at its arguments", () => {
  const codex = harnessSlashCommands("codex");
  assert.deepEqual(
    suggestedSlashCommands("/", codex).map((command) => command.name),
    ["goal", "review", "compact"],
  );
  assert.deepEqual(
    suggestedSlashCommands("/RE", codex).map((command) => command.name),
    ["review"],
  );
  assert.deepEqual(suggestedSlashCommands("/goal ", codex), []);
  assert.deepEqual(suggestedSlashCommands("goal", codex), []);
});

test("only a command the harness offers runs natively", () => {
  assert.deepEqual(harnessInvocation("codex", "/goal finish the route fix"), {
    name: "goal",
    args: "finish the route fix",
  });
  assert.equal(harnessInvocation("codex", "/deploy now"), undefined);
  // Claude Code resolves its own and custom commands, so every one goes through.
  assert.deepEqual(harnessInvocation("claude", "/deploy now"), {
    name: "deploy",
    args: "now",
  });
  assert.equal(harnessInvocation("cursor", "/goal x"), undefined);
});

test("a story without its own list uses what the same harness reported most recently", () => {
  const run = (slashCommands?: string[]) =>
    ({ state: "idle", ...(slashCommands ? { slashCommands } : {}) }) as const;
  const tasks = [
    { harness: "claude" as const, updatedAt: "2026-12-01", run: run(["old"]) },
    { harness: "claude" as const, updatedAt: "2026-12-02", run: run(["deploy"]) },
    { harness: "codex" as const, updatedAt: "2026-12-03", run: run(["other"]) },
  ];
  assert.deepEqual(reportedSlashCommands(tasks, { run: run() }, "claude"), [
    "deploy",
  ]);
  assert.deepEqual(
    reportedSlashCommands(tasks, { run: run(["mine"]) }, "claude"),
    ["mine"],
  );
  assert.deepEqual(reportedSlashCommands(tasks, { run: run() }, "cursor"), []);
});
