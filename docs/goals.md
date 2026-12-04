# How goals work

A **goal** is an outcome you want, like “Customers can export reports”. A **task**
is one piece of work a worker does. **Quick changes** are small tasks that ship
together. You never need this page to use MemCode; it explains what happens
underneath when you plan, run and ship goals.

## From a request to a plan

Choose **New work** (or press **C**) and say what you want. Your connected worker
reads the code and plans it. Nothing changes yet.

- One small task becomes a quick change.
- Bigger work becomes a goal with as many tasks as it has parts, up to 20. A task can
  wait for earlier ones; the rest start at once.
- When tasks that start at once share an interface, each brief ends with a short
  note: what calls it, its names and shape, and one check that the two fit. A worker
  whose code says otherwise is told to say so before building a second version.
- Separate outcomes become separate goals. One outcome is one goal, however large.
- If an open goal is already changing the same code, the new work joins it.
  MemCode compares the files the plan touches with each open goal's files and
  names the shared file when it suggests joining.

Without a connected worker, the request becomes one task you can edit. The review
screen shows the plan and where each part goes. Change either, then add it, or add
it and start.

## A goal ships as many pull requests as it needs

The tasks started together on a computer share a branch and ship in one pull request
(`src/goal-work.ts`, `runtime/goal-branch.ts`).

- A task nobody has started holds nothing up. When every task on the branch is
  finished, **Create pull request** appears.
- A merge finishes the tasks that were in the pull request. MemCode notices one made on
  GitHub when you come back to its window and before a worker starts in the goal.
- Work that is newer than the pull request, such as a task started while it waited for
  review, stays on the branch and ships in the next one.
- The goal stays open while tasks are left, and the next task that starts gets a new
  branch from the newest integration branch, named after that task. The goal closes when
  nothing is left.
- Someone else's branch of the goal is on their computer. A task started here gets a
  branch of its own, so both can be pushed. Bring their branch here with Git and your
  tasks join it instead.
- Work on a task that already shipped opens its goal again, on a new branch.
- A worker that failed, was stopped or waits for a decision holds its branch. Finish
  the task, or tick the box in its acceptance drawer that ships what it left.

A goal's card is for planning: its title, what it is for, its progress and its tasks.
It shows one status (`goalPill` in `src/review-queue.ts`): **Planned**, **In progress**,
**Ready for a pull request**, **In review**, **In review · 2 findings**, **Ready to
merge**, **Merges after EP-06**, **Conflicts with main**, **Bring main in first** or
**Build of the merge failed**. When the goal has a pull request to review, its status
opens it. **View tasks** also lists the goal's merged pull requests and its branch line.
Two open branches that change the same file meet when one merges: the other has to bring
the base in first. Fleet coordinates workers on one branch.

The Roadmap's header counts **N open goals · M shipped**, and the sidebar shows the
open count.

### Accepting a goal

A task moves through the Workspace lanes: **Planned**, **In progress**, **Code review**,
**Ready for acceptance**, **Done**. Code review is per task. A goal's tasks share a branch,
so they are accepted together, in one pull request, and accepting it is the merge.

Grouped by status, the **Ready for acceptance** lane is the merge queue
(`acceptanceGroups` in `src/review-queue.ts`, `src/components/Board.tsx`):

- A goal's cards stack under one header that says how its pull request stands, for
  example **PR #6 · Ready to merge**, **PR #6 · 2 findings**, **Ready for a pull
  request** or **1 task still running**.
- Goals that need you come first. A goal set to merge after another sits right under it
  and reads **Merges after EP-06**.
- **Review and accept** on the header opens the goal's pull request in a drawer
  (`src/components/AcceptanceDrawer.tsx`). The same drawer opens from the goal's status on
  the Roadmap and from the pull request banner on a task.

The drawer has a headline with the next action (**Create pull request**, **Push
updates** or **Accept and merge into main**) and four steps, left to right like the
lanes (`src/accept-steps.ts`, `src/components/AcceptSteps.tsx`). Each step says in a few
words how it stands, and the drawer opens on the first one that needs someone:

1. **What ships**: every task in the pull request with its own code review result and
   changes. **Send back** on a task sends your note to its worker and moves the card
   back to **In progress**.
2. **Code review**: the review of the whole pull request. Each finding has one button,
   **Fix**, and **Fix all** takes every finding that can be fixed from this computer.
   MemCode picks who fixes it; the finding then says which task is on it, and when it
   is fixed. Where only a teammate's worker has the code, the button reads
   **Ask _name_** and the request waits for them to allow it. How the review was run
   (who reviewed, which commits) is under **Details**.
3. **Checks**: the build of the proposed merge, GitHub's checks and approvals, and the
   goals that change the same files, with the choices for them.
4. **Merge**: the pull request's title and description, and the steps the button takes.

Accepting merges the pull request, and its cards move to **Done** together.

Solo, you accept your own work once the whole-PR review has run. In a team, GitHub's
required approvals still apply: Merge waits for them, and the summary says **Approval
required on GitHub**.

The whole-PR review and the build of the merge start when the pull request opens and
after each push (`runtime/pull-request.ts`). When the drawer opens it asks GitHub,
through your own `gh`, about the pull requests due a look (an open one not checked for
five minutes, a merged one whose merge commit isn't known). The answers are kept in the
project's state (`pullRequestChecks`). MemCode never fills in a pull request number,
commit or state it wasn't told.

Shipped goals are listed apart on the Roadmap under **Shipped**, with a **Shipped · PR
#2** badge. For a week it opens the drawer, with the merge commit GitHub reported and
**View merged changes**; after that it opens the pull request.

On a shared project every branch is named after the task that begins it, so two computers
that start the same goal before their boards have met can both push. Starting the same
*task* on both is the case that is refused: the second push fails.

## Publishing a goal's work on a shared project

On a shared project MemCode asks once, in the accept drawer, whether to **publish this
project's work for your team** (`publishAtFinish` on the project; ADR-0002). Turned on,
this happens when a task's worker finishes (`runtime/goal-publish.ts`):

1. Once no other worker is editing the goal on this computer, each finished task's files
   are committed in a commit of their own, named after the task, in the order the tasks
   finished. A file two tasks changed goes with the one that finished last. What no
   finished task changed stays uncommitted. A worker that failed or was stopped
   publishes nothing.
2. What teammates pushed to the goal's branch meanwhile is fetched and merged in. A
   running worker's files never change under it, which is why this waits for a quiet
   moment: the drawer then reads "Pushes when FX-63 finishes."
3. **Only work that builds is shared.** The project's build and test command runs on
   the result, on a clean temporary copy of that exact commit (`runtime/goal-build.ts`),
   so workers go on in the goal's folder meanwhile. With no command set, the work is
   shared unchecked and the drawer says "Pushed · not built first".
4. The commit that was built is pushed. A push the remote refuses because teammates
   pushed meanwhile is followed by bringing their work in and building again, up to
   three times. Nothing is forced and nothing published is rewritten.
5. The goal's pull request is opened as a **draft**, or the one another computer opened
   for the branch is adopted. Each push to it is reviewed. Its proposed merge is not
   built a second time while the integration branch has nothing newer: the build from
   step 3 stands. **Accept and merge** marks the draft ready, then merges it.

**When the build fails**, nothing is pushed. The worker that just finished gets the
command, how it ended and the end of its output, and is told whether teammates' changes
were brought in first. Its card goes back to **In progress**; when it finishes, the
work is built again. After two tries in a row for the same task the goal reads **Build
fails, not shared yet** in the acceptance lane and on the Roadmap, and waits for a
person. The drawer shows what the build said. Teammates never receive the broken
commit: they keep working on the last one that built.

When teammates changed the same lines, the merge stays in the goal's folder and the
worker that just finished reconciles it, as **Have a worker resolve it** does for the
integration branch. The goal is published when that worker ends with no conflict left.

**A file one side deleted or replaced whole** has nothing inside for a worker to
combine: you changed a file your team deleted, your team changed one you deleted, or
both replaced a file that isn't text (`runtime/team-conflicts.ts`). The merge stays in
the goal's folder, with the rest of your team's changes in, and the goal reads **Pick a
version** in the acceptance lane and on the Roadmap. The accept drawer lists each such
file with **Keep mine** and **Take theirs**, and under it what you did with the file and
what your team did, from each side's last commit that touched it. An image comes with
both pictures.

Where a worker runtime is connected, its model then reads both sides' changes and says
which version loses less work and what you keep by picking it: "Take theirs. You keep
the tray where your team moved it." It is asked once per
merge, when you open the goal, read-only, through your default worker's runtime
(`runtime/team-file-advice.ts`). The suggested button is marked, and **Use suggestions**
takes them all.

Taking one version can drop work that is still needed: your team moved the file and you
had changed the old one. The suggestion then names who puts it right ("FX-63 then adds
your reconnect to src/widget/tray.rs"), and pressing the suggested button does both. The
file is settled as picked, the merge stays open, and the worker of the task that made
the dropped change gets that change as a diff with the instruction to redo it in the
code as it is now (`GoalUpdates.chooseTeamFile` with `redo`). No new task is made. The
merge is committed when that worker ends, then built and published like any other; the
goal reads **Redoing your change** until then. Pressing the other button, or picking
with no suggestion, redoes nothing.

A worker that stops, never starts, or ends with the folder exactly as it found it has
not redone the change. The merge then stays open and nothing is pushed. The goal reads
**Not redone yet** in the lane, and the drawer offers **Ask again**, **Merge without
it** (your decision to drop the change after all) and **Undo**. With no runtime connected, or when the model can't tell (two pictures
with nothing in the history between them), there is no suggestion and the choice is
yours as before. After the last choice, lines both sides
changed in other files go to the worker; with none of those, the merge is committed and
the goal's work is built and published. **Decide later** takes your team's changes out
again. No worker is asked and no worker of another task starts in the goal while a file
waits.

### Review a teammate's goal on your own computer

A goal you never ran a task of still reaches your acceptance lane when its cards are in
review: where goals publish, a card in review that no worker ran here is a teammate's,
and its work is on the goal's branch (`shipsWith` in `src/goal-work.ts`). The goal reads
**Ready to review**. Opening it fetches the goal's branch from the remote into the
project's repository (`getPublishedBranch` in `runtime/pull-request.ts`); no folder
changes branch. MemCode then finds the pull request your teammate's computer opened,
lists the cards that ship with it, and runs the code review and the proposed merge on
this computer. You can accept and merge it, which moves your teammates' cards in review
to **Done** too, or fix a finding with **Fix**.

The **Merge** step shows no title or description for such a goal: your team wrote them,
and they are read and changed on GitHub. A goal whose branch isn't on the remote yet
says that its code is still on a teammate's computer.

Work that isn't committed and that the incoming changes would overwrite holds the
publish, with the reason in the drawer. Turned off, or on a personal project, nothing
is pushed without a click that lists the steps.

**A second computer joins the goal's branch.** The shared board says which branch a
goal is on. When a task of that goal starts on a computer that doesn't have the branch,
MemCode fetches it from the remote and works on it (`joinPublishedBranch`), so both
computers publish to the one branch and its one pull request. A branch that isn't on
the remote yet can't be joined: the goal then gets a branch of its own there, as on a
project that doesn't publish.

**Before a worker starts**, in a goal folder nobody is editing, what teammates published
is fetched and merged in (`bringInTeamWork`). Work that would conflict is left for when
the task finishes, where its worker reconciles it.

Not built yet: a goal's branch is fetched when work starts there, not when a teammate
only opens it to review; a finding on someone else's task is sent to their worker, not
fixed here; and workers on different computers don't hear what the others are changing
until a task finishes.

## Each goal works in its own space

Every goal gets its own branch and an isolated workspace: a Git worktree that
MemCode keeps under its local profile. Your own checkout and its uncommitted
changes stay where they are. Worktrees share Git's object storage, so MemCode does
not clone the repository for each goal or create a checkout for each worker.
Reopening a goal reuses its branch and keeps its unfinished changes. A foreign
branch, checkout identity or filesystem link is an error to inspect, never
permission to reset files.

A new goal starts from your team's **integration branch**. MemCode reads it from
where merged pull requests actually went (or from merge commits when the GitHub
CLI isn't available) and picks the most common target, such as `dev`, `staging`
or `main`. With no history yet, it uses `develop`, `development` or `dev` when one
exists, and otherwise the repository's default branch. Branch names follow the
team's prefix (for example `feat/`); a taken name gets a numeric suffix, so new
work never picks up an old branch.

You can see and change where goals start (`runtime/branches.ts`,
`src/components/BaseBranchPicker.tsx`, `src/components/Roadmap.tsx`):

- **Merge target · dev**, beside the project's name in the top bar, on every view,
  shows the base: where goals branch from and where their pull requests merge. Opening
  it says which rule chose it, for example "34 of your last 40 merged pull requests went
  to dev". Pick a branch to always use it (saved as the project's `baseBranch`), or go
  back to letting MemCode work it out.
- Under **View tasks**, each goal card has a branch line. Before a goal's work starts it reads "New
  branch from dev when work starts", and you can pick another branch for that goal
  alone (its own `baseBranch`, which wins over the project's). Once a worker has
  run, it shows the goal's branch. A goal that names a branch no worker here has
  used, such as one copied from another project, offers **Start fresh from dev**:
  its next work gets a new branch from the base. A goal whose work has started
  keeps its branch; use **Bring dev into this goal** instead.

The project switcher shows the GitHub repository (owner/name) under the project's
name, or the folder's name when it has no GitHub remote. Nothing here deletes or
switches a branch.

### When a branch ships

After a goal's pull request merges, MemCode tidies up that branch's checkout
(`runtime/shipped-goal.ts`, ADR-0001):

1. It keeps the checkout as it is if a worker is still running there or the checkout
   has changes that aren't committed.
2. It stops the goal's own code index and asks the project's engine to count the
   goal's history (`import_goal_history` with `dry_run`), then to add it to the
   project's index: the goal's saves, the code versions they made and its Fleet
   records, under the goal's branch, marked as merged into the pull request's base.
   Searches on that base then include the goal's steps.
3. It moves the tasks' records (the change journal behind Changes and code review,
   and the documents workers made) into MemCode's data folder, so they still open.
4. Only if the import moved what the count said does it remove the checkout with
   `git worktree remove`. The branch stays.

Windows refuses to rename a folder while something holds a file in it open, such as a
virus scanner or a process that is exiting. MemCode tries the move again a few times
over about a second, then copies the records and removes the original only once the
copy is whole (`runtime/worker-records.ts`). A copy that fails leaves the records
where they were.

If anything stops it, nothing is removed and the merge stands. The shipped goal's card
says **Local cleanup pending** with the reason, **Retry** and **Details** (the raw
error), for example when the bundled engine can't import goal history yet
(`cleanupPending` on the goal). A retry runs the step that stopped and those after it:
it doesn't import the history again once it is in, and keeps the task records and the
merged status.

## Tasks in a goal share it

Tasks in one goal run side by side on the goal's branch and workspace, and their
workers edit at the same time. Nothing is locked and nobody takes turns.

Before each group of edits a worker **declares** what it is about to change: the
symbols (as `file::symbol`), the kind of change, and why. MemCode passes that to
Memtrace Fleet and answers with who is editing those symbols right now and what
changed there lately. The worker edits straight away. Right after the edit it
**records** it and gets a class:

- **A.** Nobody else was on those symbols. Carry on.
- **B.** Another worker changed the same symbol at the same time, compatibly. Both
  edits are in the files; the worker re-reads the symbol and builds on it.
- **C.** A change that breaks callers (a signature change, a move or a removal) met
  another worker's edit. The workers involved read each other's reasons and judge:
  the two fit together, one should stand, or it is a question for a person.

Workers hear about each other's changes as they land. A worker cannot be
interrupted mid-thought, so the update arrives with its next call to MemCode: who
changed what, what kind of change, and why. It then carries on, re-aligns its own
work, or objects when asked to judge.

**When a person is asked.** Fleet's referee settles a class C without you when the
order is safe (a signature change over an ordinary edit) or when the workers
involved agree. It comes to **Decisions** when they disagree, when one of them
asks, or when code is being moved or removed under someone's edit. The decision
shows what each worker is changing, why, and its verdict. Only the contested
symbols are held meanwhile. The workers carry on with the rest and hear your
decision at once.

**Workers wait for you.** A worker never edits contested code while a decision is
open. When it has nothing else left to do, it stops and its task shows **Paused
until you decide**; it is not handed to review half done. When you decide, MemCode
brings that worker back with your decision as its next instruction: go ahead, or
rebuild on the change that stands. Take as long as you need. A worker that was
already writing its last message when you decided is brought back too, and so is one
that only had to hold off until somebody else's change was recorded.

**Two tasks, two shapes.** When one task has changed a symbol's signature, moved
it or removed it, and a second task in the goal wants to reshape the same symbol
differently, the second worker is stopped before it edits. Otherwise whichever
went in last would quietly replace the other. You choose which shape stands, and
the decision shows what each task wants. This holds until the first task's work
has been accepted; after that its shape is simply the code to build on.

**The one short hold.** While a worker is changing a symbol's signature, moving it
or removing it, another worker that wants the same symbol holds off until that
change is recorded, then builds on the new version. It keeps working on its other
symbols meanwhile.

**Whose change is whose.** Every file being edited has one moving baseline per
goal: whoever records next is credited with what changed since. Each change is
recorded exactly once. When two workers had unrecorded edits in the same file, the
record says so, and code review still shows each task its own lines.

Limits worth knowing. Fleet does not merge text: both edits land because each
worker's edit tool patches the file as it is at that moment. A worker that edits
without declaring is still recorded for its planned files when its turn ends, but
its peers hear about it late. Fleet coordination is cooperative; it is not an
operating-system fence against arbitrary file writes.

Parallel goals require the engine's explicit `owned-worktree-v1` capability. Each
goal has one private source graph and certificate, shared by its task workers. An
older engine keeps running goals one at a time; passing an unsupported worktree
argument cannot make canonical measurements private.

The owner manifest lives inside the goal's checkout and names exactly that root.
Its graph store is confined to the manifest's `.memdb` directory. The native engine
binds that store to the checkout's Git identity across restarts and refuses to
index another path. Quality, impact, source retrieval and live updates use this
owned graph.

Fleet operations use the original project broker, the goal's actual branch and
stable `file::symbol` identities. Workers in one goal see each other's
declarations and changes. Workers in different goals are never peers. Accepted
repository decisions stay shared through the canonical decision-memory broker;
current source facts always come from the selected goal.

## Quick changes

Small tasks without a goal share one **Quick changes** batch per project: one
worktree, one short-lived branch, one pull request. The batch closes when its pull
request merges. A batch whose base moved takes no new tasks, so the next small task
starts a fresh one.

## Shipping a goal

A goal's branch is one pull request, so the tasks worked on there ship together. When
all of them are in review, the goal reads **Ready for a pull request** (or **Ready to ship
quick changes** for the Quick changes batch) in the acceptance lane. **Create pull
request** in its drawer lists each step before it runs:
commit the goal's files, push its branch, open the pull request. The GitHub CLI
creates it when installed; otherwise GitHub opens in the browser with the title and
description filled in.

The description is written for reviewers: a summary, each task's change in the
worker's own report with local paths made repo-relative, decisions a person made,
and a test plan. **Add a MemCode line** adds one line to it and an
`Orchestrated-by:` trailer to the commit.

With the GitHub CLI, the drawer also shows the pull request's reviews and checks, and
**Accept and merge into dev** (named after the target) merges it with the repository's merge
method. Merging moves the branch's reviewed tasks to Done, closes the goal when nothing
of it is left, and records the pull request's number and merge commit on it.

### Checks before merge

Once the pull request is open, the drawer shows three results in its **Code review** and
**Checks** steps
(`runtime/pr-checks.ts`, `src/components/PrChecks.tsx`). Each has its own state:
running, passed, N findings, failed, or **Couldn't run** with the reason and **Retry**.
What a person acts on is in the row; the commits, the command and the reviewer's notes
are under **Details**.
The review and the proposed merge run when the pull request opens, after a push from
the drawer, and when the drawer opens on a head commit they haven't seen. Each records
the head and base commits it read.

- **Whole pull request** reviews the whole pull request, every commit since it left the
  target, on a clean temporary checkout of the pushed head under MemCode's data folder,
  removed afterwards. Uncommitted edits in the goal's folder never reach it. MemCode
  asks the engine's GitHub reviewer (`review_github_pr`) with posting off, so nothing is
  written to GitHub. When that can't run, for example because the Memtrace GitHub App
  isn't installed on the repository, MemCode's own review of the diff from where the
  branch left the target (`merge-base...head`) stands in, and **Details** says which ran
  and why (`runtime/pr-review.ts`). Both report findings of medium severity and up.
  Checks across modules are off in both, because the code graph follows the goal's
  working folder rather than that exact commit.
- **Build and tests** checks out the target's tip in another
  temporary checkout and runs `git merge --no-commit --no-ff` with the pull request's
  head, with Git hooks off. Conflicts are named by file. A clean merge is built with the
  project's **Build and test command**, run without a shell and stopped after 20
  minutes. A failed build shows the command, how it ended and the end of its output;
  the two commits it tested and how long it took are under **Details**
  (`runtime/pr-git.ts`, `runtime/pr-command.ts`). With no command set, the row reads
  **Not built** and offers the setting.
- **GitHub** is GitHub's answer: drafts, required reviews, required
  checks, conflicts and branch rules. Checks GitHub doesn't require are shown but don't
  block.

The build and test command is a program and its arguments, such as `npm test` or
`cargo test --workspace`, saved with the project on this computer
(`buildAndTestCommand`). Shell operators such as `&&` and `|` are refused: put the
steps in a script, such as `npm run verify`. On Windows, `npm`, `npx`, `pnpm` and
`yarn` run through Node, as their batch files would.

**Accept and merge into dev** stays off, with the reason beside it, while GitHub's required
reviews or checks are missing, pending or failing, while either check is running, when
the proposed merge conflicts or its build failed or timed out, and when the pull
request's head or the target moved since the proposed merge was checked (**Check the
merge again** runs it again). Findings don't block the merge, and neither does a check
that couldn't run; its row says why. A merge refused for another reason, such as a goal
it waits for, says so in the same place.

### Fix a finding from the PR review

The button on a finding is **Fix**, and MemCode decides who does it (`fixWay` in
`src/pull-request.ts`), in this order:

1. **The task's own worker**, when it ran on this computer (`fixTarget`): the one task
   that edited the file, by its recorded edits or its scope. When several qualify, the
   one whose worker finished last; when none does, the task that worked last here.
2. **A new task on this computer**, when the code is a teammate's and the project
   publishes each goal's work. It is made in the goal, of kind Fix, with the findings
   as its brief, and its worker starts at once (`PrChecks.fixHere` in
   `runtime/pr-checks.ts`). It works in the goal's folder here, which joins the goal's
   published branch, and its fix is built and pushed to the same pull request like any
   other task's. Nobody else's worker is asked or run. If its worker can't start, the
   card stays on the board and the message says why.
3. **The teammate's worker**, when neither applies: the button reads **Ask _name_** and
   the request waits for them to allow it.

**Fix all** sends every finding that the first two can take. Those for a new task go to
one task together.

Each task gets one follow-up through the same queue as **Request fixes** in task
review, naming the review, the commits it read and each finding, and asking for the fix
to be pushed to the pull request. A finding that was sent says how it stands: whose
worker is fixing it, that it is fixed and waits for the push, or that it waits for its
worker. The next push is reviewed again. Findings aren't yet matched against the ones a
task's own review showed.

## Keeping goals current

When a goal merges, MemCode compares the files it changed with each open goal's
files. Only goals that share files are marked to bring the base in (**Bring main in
first**); the open Quick
changes batch always is, because its base moved. **Bring dev into this goal** (named
after the goal's integration branch) saves the goal's work as a commit, merges the newer
integration branch and refreshes that goal's code graph, which takes about a minute
on a mid-size repository. Goals nobody has started are never marked: their branch
starts from what was merged. Stop affected workers before updating, then run the
relevant checks.

A conflicting update is aborted in full and names the files. **Have a worker resolve
it** starts the update again, keeps the conflict and gives it to the worker of a task
in the goal. The pull request waits until no conflict is left. **Undo** puts the branch
back to what it was before.

## Nothing happens without a click

Commit, push, pull-request creation, merge and Bring dev into this goal happen only
from an explicit action that lists each step first. **Accept and merge into dev** is in
the goal's acceptance drawer, beside the steps and the checks. MemCode never deploys.

## Goals that change the same files

Each goal works on its own branch, so two goals can build the same thing without either
knowing until they meet at merge. MemCode compares open goals while their work is under
way (`runtime/goal-overlap.ts`, `src/components/GoalOverlap.tsx`).

- For each pair of open goals it reads the files each goal's branch changed since it met
  its integration branch, the uncommitted and new files in the goal's own checkout, and
  the files its running workers declared to Fleet and haven't recorded yet.
- A file both goals changed is **identical** when both have the same content (or both
  deleted it), and **differs** otherwise. A file that is only declared so far is **about
  to change**.
- It compares when a goal's acceptance drawer opens, when a worker's run ends, when a pull request
  changes and when you choose **Check again**, never on a timer. Git runs a few times per
  goal, and only the shared files are hashed.

An affected goal's acceptance drawer says, for example, "Shares 16 files with “Runtime” · 9
identical, 7 differ", and lists the files. Its merge order reads "Shares 16 files with
EP-02 · 7 differ" until someone decides. There are three choices:

- **Make this goal depend on the other** adds the other goal's tasks on its branch (the
  ones that changed the shared files, when that is known) as prerequisites of this goal's
  tasks that haven't started, checked as described under
  [prerequisites across goals](#prerequisites-across-goals). This goal's pull request
  merges after the other's. Running work is not stopped.
- **The other goal owns the shared code** records that on both goals.
- **Keep going independently** hides the notice until the shared files, or how they
  compare, change.

**Change** takes a choice back, including the prerequisites it added.

### Checking the merge order

When both goals have an open pull request, **Check merge order** fetches the base and
both pull requests' branches, adds a temporary checkout of the base's tip outside the
project and merges one pull request, then the other. If that conflicts, it tries the
other order. It reports one of three results: the shared files are identical, Git
conflicts (naming the files), or a clean Git merge. Hooks don't run, workers keep
running, and the temporary checkout is removed afterwards. Building and testing the
merged code is not part of this check; the checks before merge do that.

### When one of them merges

When one of two overlapping goals merges, the other is marked to bring the base in, with
the shared files, unless it has brought a newer base in since they were last compared.
Its status reads **Bring dev in first**, and **Accept and merge into dev** waits until it has. **Bring dev into this goal** clears the mark; for real conflicts, **Have a worker resolve it**
does. Only the merge waits, never the work. The same wait applies to any goal marked
to bring the base in with files, and to a goal made to depend on one that hasn't merged yet. A
merge made on GitHub itself is not held.

## Prerequisites across goals

A prerequisite in another goal being marked Done is not enough. Before starting the
dependent worker, MemCode checks that the prerequisite's checkpointed file content
is present in the target checkout. A missing or different contribution blocks the
start and names the prerequisite and file. This is intentionally conservative:
matching file bytes prove a concrete handoff, not semantic compatibility or passing
tests.

## Teams

Each team member runs workers and analysis on their own local checkout. The shared
board and comments do not sync uncommitted source or create cross-machine Fleet
authority. Use Git to receive another developer's changes.

## Keeping resource use bounded

Worker preparation is serialized, while running workers and code reviews share the
configured worker limit. Reviews in one goal wait for editing to settle and run one
at a time; a waiting goal does not block another eligible goal. An active goal has
one graph owner, however many workers it has. Goal owners use structural and
lexical retrieval without loading another embedding model. The project can keep its
normal semantic setup separately.

An idle goal's MemCode-owned graph process is retired after its workers and reviews
finish. Its checkout, reports and graph cache stay on disk for reuse. MemCode never
stops a graph process borrowed from an external Memtrace session. Several active
goals still use more memory and disk space; shared Git storage does not make those
costs disappear.

The [task review guide](story-code-review.md) explains the review lane, coverage,
findings, the reviewer conversation and sending fixes back to a worker.
