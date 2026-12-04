# ADR-0002: One branch and one pull request per goal, published at every hand-off

- Status: Accepted (Alex, 2026-12-03). Built in steps; "Built so far" below says which.
- Date: 2026-12-03

## Context

### What a person expects

A goal is one piece of work, whoever does its tasks and on whichever computer. When a
card reaches a review lane, anyone on the project can read its code, review it, get a
finding fixed and accept it, without the author's computer being on. Two people on one
goal don't end up with two pull requests, and nobody finds out at merge time that they
changed the same code.

### What happens today

- The board is shared live through MemSync (`runtime/sharing/board`). Code is not: it
  leaves a computer only when someone ships (`PullRequestService.create`), which commits
  the whole goal checkout at once (`git add -A`) and pushes.
- Each computer gets its own branch of a goal, named after the task that begins it, and
  opens its own pull request (`runtime/goal-branch.ts`, `worksHere`). Pull request
  records live in each computer's own state.
- Teammates see a card's summary, its code review and a copy of its diff, sent through
  MemSync (`runtime/sharing/cards`). They cannot run a review or a fix on it.
- Workers on one computer coordinate live through Memtrace Fleet (declare, edit,
  record). Nothing of that crosses computers.
- A finding on someone else's task can only be sent to their worker, which waits for
  them to allow it.

### What others do

Cloud agents (Copilot, Codex, Cursor, Devin, Claude Code) treat the pull request's
branch on the remote as the truth: anyone, or any agent, pushes a fix to it. Entire
groups every person's branch under one "Trail" on a shared forge. Zed Delta syncs
working copies live through a service that holds the code. The local agent boards
(Conductor, Cline Kanban) have no team story beyond GitHub.

## Decision

On a shared project, a goal has **one branch on the team's own remote** and **one pull
request**. Every computer keeps its own working copy of that branch. Code travels only
between a computer and that remote; MemSync carries names and states, never code.

1. **One branch.** The goal's branch name is decided once and carried on the shared
   board. A second computer adopts it and fetches it; it does not make a branch of its
   own.
2. **Publish at hand-off.** When a task's worker finishes, MemCode commits that task's
   files, brings in what teammates pushed meanwhile, and pushes. A card in a review lane
   therefore always has its code on the remote.
3. **A running worker's files never change under it.** Other people's code comes into a
   working copy at two moments only: before a worker starts, and when a task finishes.
   A conflict can therefore appear only at task finish, and it belongs to the task that
   finishes second: its worker reconciles before the task counts as finished. Two
   changes that cannot both stand go to Decisions, as on one computer.
4. **One pull request.** It opens as a draft at the first publish and belongs to the
   goal. Its number, address and state go on the shared board; a second computer adopts
   it. Accepting the goal marks it ready and merges it.
5. **Fix from anywhere.** A finding is fixed by a worker on the computer of the person
   who asks, on the goal's branch, pushed to the same pull request. Nobody runs another
   person's worker. A person's own task, on either of their computers, continues its
   own worker.
6. **Consent once.** Publishing automatically is asked once, when a project is shared
   (or first used with this version). Personal projects keep today's rule: nothing is
   pushed without a click that lists the steps.
7. **No force-push, no rewriting what is published.** A push that is refused is
   followed by a fetch, bringing the new work in, and another push.
8. **Only work that builds is shared** (added 2026-12-04). Before the push, the project's
   build and test command runs on the combined result. A failing build is not pushed:
   the worker that just finished fixes it, so whoever lands second makes the combination
   work, and teammates never receive a commit that doesn't build. Finished tasks of an
   unfinished goal are shared; unfinished tasks never are. Without a command the work is
   shared unchecked, and says so.

Not chosen:

- **A branch per person under the goal** (today's shape, and Entire's): simple, but
  conflicts inside a goal surface only at merge, and a goal has several pull requests.
- **Live-synced working copies** (Zed Delta, Sturdy): needs a service holding the code,
  and merges text, not meaning.
- **A pull request per task stacked on a goal branch**: more ceremony than a goal needs;
  stacks are chains and a goal's tasks are a fan.

## Where two people on one goal can collide

| Where | What MemCode does | Who waits |
| --- | --- | --- |
| The same task started on two computers | The card says where it runs; it cannot start twice | Nobody |
| Different files | Nothing | Nobody |
| The same file, different lines | Git combines them at finish; the goal's build and tests run on the result | Nobody, unless it breaks |
| The same lines | The later task's worker reconciles before the task finishes | That card |
| Two changes that cannot both stand | Decisions, with what each worker wants, for both people | Those two tasks |
| The integration branch moved | One person brings it in and publishes; the rest fetch | Nobody |
| Two goals with the same files | Merge order in the acceptance lane | The goal that goes second |
| Two people act on one pull request | A finding says who is fixing it; a second merge finds it merged | Nobody |
| Someone is offline or has not published | The card says the code is still on their computer | That card's review |

## Consequences

- Review, fix and accept work from any computer on the project.
- A goal's work is committed per task, not in one lump. A file two tasks on one computer
  both edited is committed with the task that finishes last.
- The copy of each diff that goes through MemSync is no longer needed once teammates
  read changes from the fetched branch.
- A draft pull request exists from the first finished task. Repositories that run CI
  on every push to a pull request will run it more often.
- Fleet's "who is changing what" has to cross computers as text for conflicts to be
  caught before task finish. Until then they are caught at task finish.

## Built so far

- 2026-12-03: the accept flow in four steps (What ships, Code review, Checks, Merge) and
  **Fix now** on a finding, for tasks whose worker is on this computer.
- 2026-12-03: publishing at task finish on a project that turned it on (decisions 2, 3,
  6 and 7), in `runtime/goal-publish.ts`: per-task commits at a quiet moment, teammates'
  work merged in, the push, and conflicts handed to the worker that just finished.
  Decision 4: a draft pull request at the first publish, adoption of the one a branch
  already has, and ready-on-accept. Verified against two clones of one remote in tests,
  not yet on two real computers.

- 2026-12-03: decision 1. A computer that starts a task on a goal whose branch is on the
  shared board joins that branch from the remote (`joinPublishedBranch`, called from
  `EpicWorkspace.prepareBranch`), and a worker that starts in a quiet goal folder gets
  teammates' published work first (`bringInTeamWork`). A two-computer test publishes
  from one, joins and publishes from the other, and starts the next worker on the first
  (`tests/goal-ships-often.test.ts`).

- 2026-12-03: three ways publishing could stall or mislead, closed. Git's calls to the
  remote stop after 30 seconds and never wait for a password (`remoteGit`), so a network
  that hangs cannot hold a worker's start. Publishing and letting a worker into a
  project's folders take turns (`EpicWorkspace.exclusive`), and whether anyone is editing
  is read with that turn held. A pull request that cannot be opened no longer takes back
  that the work is published, and a repository without draft pull requests gets an
  ordinary one.

- 2026-12-04: decision 8, in `runtime/goal-build.ts` and `GoalPublisher`. The build
  runs outside the folder's turn; a red build goes to the worker that just finished, at
  most twice in a row; the pull request's proposed-merge check reuses the result while
  the base has nothing newer (`builtBeforeSharing` in `runtime/pr-checks.ts`).

- 2026-12-04: a file one side deleted or replaced whole, when teammates' work is brought
  in, is the person's choice (**Keep mine** or **Take theirs**) in the accept drawer,
  where it used to end in "merge it yourself" (`runtime/team-conflicts.ts`,
  `GoalUpdates.chooseTeamFile`). After the last choice the worker gets what is left, or
  the merge is committed and the goal goes on to be built and published.

- 2026-12-04: decision 5 for a teammate's code, and reviewing a goal that was never run
  here. A card in review that no worker ran here counts as shipping with the goal's
  branch (`shipsWith`), so the goal reads **Ready to review**. Opening it fetches the
  branch (`getPublishedBranch`) and adopts the pull request. **Fix** on a finding
  starts a new task in the goal on the reviewer's computer (`PrChecks.fixHere`); nobody
  else's worker is run. Accepting there finishes teammates' cards in review too. Seen in
  the desktop app on test data with a stand-in for GitHub; the new task's worker was not
  run there.

- 2026-12-04: a file waiting for **Keep mine** or **Take theirs** says what each side
  did with it, shows both pictures of an image, and carries a suggestion with what
  picking it means (`runtime/team-file-advice.ts`). The lines come from Git's history at
  once; the suggestion from the default worker runtime's model, asked read-only once
  per merge when the goal is opened. Seen in the desktop app on a real half-finished
  merge, with Codex answering.

- 2026-12-04: two fetches of one branch at the same moment no longer fail. Opening a
  goal fetched its branch from the pull request plan and from the checks at once; after
  a teammate's push Git refused one of them, the drawer showed Git's error over the
  review, and a second computer could miss the published branch. A fetch that loses
  that race is asked again (`runtime/remote-fetch.ts`).

- 2026-12-04: work a pick would drop is redone in the same merge. The suggestion says
  what a worker then does; pressing the suggested button settles the file, keeps the
  merge open and sends the dropped change, as a diff, to the worker of the task that
  made it (`GoalUpdates.chooseTeamFile` with `redo`, `resolving.redo`). The merge is
  committed when that worker ends. No task is made for it. A worker that ends with the
  folder exactly as it found it has not redone the change: the merge stays open, with
  **Ask again**, **Merge without it** and **Undo** (`resolving.redoFrom`, a hash of the
  folder taken when the worker was asked). Run once for real through the runtime's own
  merge code with Codex as the worker: it put the change into the moved file and
  restored its call, and the merge was committed and pushed. Not run through the app's
  worker screen: on a scratch project the Memtrace engine never verified the branch, so
  the worker did not start there.

## Where it can still stall or mislead

- **A teammate's pull request is known here only once its goal was opened.** Until
  then the lane reads **Ready to review** without its number or its checks.
- **The pull request's description lists only the tasks of the computer that opened
  it.** Tasks other computers finish later, a reviewer's fix task among them, are not
  added to it.
- **A card moved to a review lane by hand** on a project that publishes counts as
  shipping with the goal, though nothing of it is on the branch.
- **Work that builds but is wrong.** Decision 8 catches what the build and test command
  catches. A project without one, or with thin tests, still shares work that breaks a
  teammate's. Two designs that cannot both stand still need people, and Decisions are
  not shared between computers.
- **A cold build per publish.** The clean copy has no build cache, so each finished
  task costs a full build (minutes for a large Rust or TypeScript project) before
  teammates see it.
- **Bringing the integration branch in** still refuses a file one side deleted or
  replaced whole ("merge it yourself"). Teammates' work on the goal's own branch asks
  the person instead; the same choice has not been given to **Bring main into this goal**.
- **A renamed file** arrives as a delete and an add. The person is asked about the
  deleted path. A model's line says where it went, when the commit that deleted it
  added the new file; with no worker runtime connected nothing does.
- **A redo is only offered with a suggestion.** With no worker runtime connected, or
  when the person picks the other button, the dropped change is not redone and nothing
  says so afterwards.
- **A worker that redoes a change is only checked for having changed something**, and
  by the build. Whether the change landed in the right place is for the code review of
  the pull request.
- **A suggestion is a model's reading** of each side's change to that one file, cut at
  12,000 characters a side, and of the commits that made it. It has not seen the rest
  of the code, and nobody checks it.
- **A long-running worker holds the goal's other finished tasks** on that computer:
  they are published only when the folder is quiet.
- **Work that isn't committed and overlaps incoming changes** (a failed or stopped
  task's edits) holds the publish until someone finishes or discards that task.
- **No push rights** (a guest on the board without write access to the repository):
  every publish is held with Git's own message.
- **A pull request accepted while a teammate's worker is still running** on the goal:
  their later work ships in the goal's next pull request, which has not been tried
  across two computers.
- **Each publish starts the whole-PR review and a build of the proposed merge** on the
  computer that pushed. With many small tasks that is a lot of building.
- Commit hooks, a missing Git identity and signed-commit rules fail the per-task commit;
  the publish is held with the first line of Git's message.

## Still to build

- Two computers that both start a goal before either has published still get a branch
  each: the first to publish wins the name, and the other's work has to be brought over.
- Showing a teammate's task's changes from the fetched branch instead of the copy sent
  through MemSync.
- Publishing while a follow-up is queued for the same task: the turn's end publishes
  before the queue is dispatched, which has not been checked under load.
- Fleet's declarations crossing computers, and Decisions shared between people.
- Clean task reviews advancing to Ready for acceptance by themselves, and a project
  setting for who must accept.
