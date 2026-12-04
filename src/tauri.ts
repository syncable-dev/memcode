import { Channel, invoke as nativeInvoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { AppState, MemCodeAPI } from "./shared";
import { errorMessage } from "./errors";
import { runtimeHealth } from "./runtime-health";
import { applyStatePatch, type StatePatch } from "./state-patch";
import { markAnalysisFailure } from "./analysis-progress";

const traceWorkspace = (stage: number, sequence: number, value = 0) => {
  if (import.meta.env.VITE_MEMCODE_TRACE_TRANSPORT === "1")
    console.warn("[memcode-transport-js]", stage, Date.now(), sequence, value);
};

let invokeSequence = 0;
function commandCode(command: string) {
  return command === "rpc"
    ? 1
    : command.includes("__TAURI_CHANNEL__")
      ? 2
      : command === "workspace_ack"
        ? 3
        : command === "workspace_connect"
          ? 4
          : 0;
}
function invoke<T>(...args: Parameters<typeof nativeInvoke>): Promise<T> {
  if (import.meta.env.VITE_MEMCODE_TRACE_TRANSPORT !== "1")
    return nativeInvoke<T>(...args);
  const id = ++invokeSequence;
  const code = commandCode(args[0]);
  console.warn("[memcode-invoke]", 0, Date.now(), id, code);
  return nativeInvoke<T>(...args).finally(() =>
    console.warn("[memcode-invoke]", 1, Date.now(), id, code),
  );
}

function traceNativeFetch() {
  if (import.meta.env.VITE_MEMCODE_TRACE_TRANSPORT !== "1") return;
  const globals = window as Window & { __memcodeFetchTraced?: boolean };
  if (globals.__memcodeFetchTraced) return;
  globals.__memcodeFetchTraced = true;
  const originalFetch = window.fetch;
  window.fetch = (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!url.includes("ipc.localhost") && !url.startsWith("ipc:"))
      return originalFetch.call(window, input, init);
    const command = decodeURIComponent(url.split("/").at(-1) ?? "");
    const code = commandCode(command);
    const id = ++invokeSequence;
    console.warn("[memcode-fetch]", 0, Date.now(), id, code);
    return originalFetch
      .call(window, input, init)
      .finally(() => console.warn("[memcode-fetch]", 1, Date.now(), id, code));
  };
}

const call = async <T = void>(
  method: string,
  input: unknown = null,
): Promise<T> => {
  try {
    return await invoke<T>("rpc", { method, input });
  } catch (error) {
    // Native Tauri rejects with strings; renderer actions expect Error.message.
    const message = errorMessage(error);
    runtimeHealth.observeError(message);
    throw new Error(message, { cause: error });
  }
};
function wavBase64(wav: ArrayBuffer): string {
  const bytes = new Uint8Array(wav);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 16384)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return btoa(binary);
}
export async function installNativeBridge(): Promise<void> {
  if (!isTauri())
    throw new Error("Open MemCode through its Tauri desktop app.");
  traceNativeFetch();
  const states = new Set<(state: AppState) => void>();
  const betaListeners = new Set<
    (status: import("./beta").MemCodeBetaStatus) => void
  >();
  await listen<import("./beta").MemCodeBetaStatus>("beta:status", (event) =>
    betaListeners.forEach((listener) => listener(event.payload)),
  );
  const previews = new Set<Parameters<MemCodeAPI["onPreview"]>[0]>();
  const terminals = new Set<Parameters<MemCodeAPI["onTerminal"]>[0]>();
  const reviews = new Set<Parameters<MemCodeAPI["onReview"]>[0]>();
  await listen<{ message: string }>("runtime:stopped", (event) =>
    runtimeHealth.stopped(event.payload.message),
  );
  await listen<{ state: "error" | "saved"; message?: string }>(
    "workspace:save-status",
    (event) => runtimeHealth.saveStatus(event.payload),
  );
  await listen<import("./review").ReviewEvent>("review:event", (event) =>
    reviews.forEach((listener) => listener(event.payload)),
  );
  await listen<import("./terminal").TerminalOutput>(
    "terminal:output",
    (event) => terminals.forEach((listener) => listener(event.payload)),
  );
  let workspaceToken = "";
  const connectWorkspace = async () => {
    const token = crypto.randomUUID();
    workspaceToken = token;
    let currentState: AppState | undefined;
    let currentSequence = 0;
    const channel = new Channel<
      { sequence: number; token: string } & (
        { base: number | null; change: StatePatch } | { state: AppState }
      )
    >();
    channel.onmessage = (message) => {
      if (message.token !== workspaceToken) return;
      if (
        "change" in message &&
        message.base !== null &&
        message.base !== currentSequence
      ) {
        void connectWorkspace().catch((error) =>
          runtimeHealth.observeError(errorMessage(error)),
        );
        return;
      }
      traceWorkspace(1, message.sequence);
      try {
        // Keep a hot-reloading renderer compatible until the native restart.
        currentState =
          "change" in message
            ? applyStatePatch(currentState, message.change)
            : message.state;
        currentSequence = message.sequence;
      } catch (error) {
        runtimeHealth.observeError(errorMessage(error));
        void connectWorkspace().catch((failure) =>
          runtimeHealth.observeError(errorMessage(failure)),
        );
        return;
      }
      for (const listener of states) {
        try {
          listener(currentState);
        } catch (error) {
          console.error("Workspace listener failed:", error);
        }
      }
      // A native UI callback alone does not mean JS consumed a large state.
      // Wait for a renderer turn before releasing the next latest snapshot.
      requestAnimationFrame(() => {
        if (workspaceToken !== token) return;
        traceWorkspace(2, message.sequence);
        void invoke<boolean>("workspace_ack", {
          sequence: message.sequence,
          token,
        })
          .then((accepted) => {
            traceWorkspace(3, message.sequence, Number(accepted));
            if (!accepted && workspaceToken === token)
              return connectWorkspace();
          })
          .catch((error) => {
            runtimeHealth.observeError(errorMessage(error));
            if (workspaceToken === token)
              void connectWorkspace().catch((failure) =>
                runtimeHealth.observeError(errorMessage(failure)),
              );
          });
      });
    };
    await invoke("workspace_connect", { channel, token });
    traceWorkspace(0, 0);
  };
  await connectWorkspace();
  await listen<Parameters<Parameters<MemCodeAPI["onPreview"]>[0]>[0]>(
    "preview:event",
    (event) => previews.forEach((listener) => listener(event.payload)),
  );
  const api: MemCodeAPI = {
    telemetryStatus: () => call("telemetry:status"),
    setTelemetryEnabled: (enabled) => call("telemetry:set", { enabled }),
    flushTelemetry: () => call("telemetry:flush"),
    openTelemetryPrivacy: () => call("telemetry:privacy"),
    betaStatus: () => call("beta:status"),
    connectBeta: () => call("beta:connect"),
    cancelBeta: () => call("beta:cancel"),
    signOutBeta: () => call("beta:sign-out"),
    refreshBeta: () => call("beta:refresh"),
    resumeBeta: () => call("beta:resume"),
    useExistingMemtraceCLI: () => call("beta:use-cli", { confirmed: true }),
    onBetaStatus: (listener) => {
      betaListeners.add(listener);
      return () => {
        betaListeners.delete(listener);
      };
    },
    localAnalysisDiagnostics: (projectId) =>
      call("project:local-diagnostics", { projectId }),
    sharingOverview: () => call("sharing:overview"),
    acceptSharedInvitation: (input) => call("sharing:accept-invitation", input),
    connectSharedProject: (input) => call("sharing:connect", input),
    disconnectSharedProject: (projectId) =>
      call("sharing:disconnect", { projectId }),
    followSharedCard: (taskId) => call("sharing:follow-card", { taskId }),
    unfollowSharedCard: (taskId) => call("sharing:unfollow-card", { taskId }),
    shareCardFile: (input) => call("sharing:share-result", input),
    openSharedCardFile: (input) => call("sharing:open-result", input),
    shareProject: (projectId) => call("sharing:share", { projectId }),
    decideSharedMessage: (input) => call("sharing:decide-message", input),
    inviteToProject: (input) => call("sharing:invite", input),
    cancelProjectInvitation: (input) =>
      call("sharing:cancel-invitation", input),
    removeFromProject: (input) => call("sharing:remove-person", input),
    leaveProject: (projectId) => call("sharing:leave", { projectId }),
    openSharedProject: (sharedProjectId) =>
      call("sharing:open", { sharedProjectId }),
    joinSharedProject: (input) => call("sharing:join", input),
    projectInbox: (projectId) => call("sharing:inbox", { projectId }),
    connectTracker: (projectId, key) =>
      call("tracker:connect", { projectId, ...(key ? { key } : {}) }),
    cancelTrackerConnecting: () => call("tracker:cancel"),
    disconnectTracker: (id) => call("tracker:disconnect", { id }),
    pauseTracker: (id, paused) => call("tracker:pause", { id, paused }),
    takeOverTracker: (id) => call("tracker:take-over", { id }),
    trackerTeams: (id) => call("tracker:teams", { id }),
    trackerPreview: (id, teamId) => call("tracker:preview", { id, teamId }),
    importFromTracker: (id, choices) => call("tracker:import", { id, choices }),
    undoTrackerImport: (id) => call("tracker:undo-import", { id }),
    previewUndoTrackerImport: (id) => call("tracker:undo-preview", { id }),
    syncTracker: (id) => call("tracker:sync", { id }),
    restoreTracked: (taskId, field) => call("tracker:restore", { taskId, field }),
    retryTracked: (taskId) => call("tracker:retry", { taskId }),
    unlinkTracked: (taskId) => call("tracker:unlink", { taskId }),
    keepTaskHere: (taskId, keep) => call("tracker:keep-here", { taskId, keep }),
    openTracked: (id) => call("tracker:open", { taskId: id }),
    addToSlack: (projectId) => call("sharing:add-to-slack", { projectId }),
    disconnectSlack: (input) => call("sharing:disconnect-slack", input),
    linkSlackChannel: (input) => call("sharing:link-slack", input),
    unlinkSlackChannel: (input) => call("sharing:unlink-slack", input),
    decideInboxItem: (input) => call("sharing:decide-inbox-item", input),
    inboxFile: (input) => call("sharing:inbox-file", input),
    inboxThumbnail: (input) => call("inbox:thumbnail", input),
    showInboxFile: (input) => call("inbox:show-file", input),
    openInboxFile: (input) => call("sharing:open-inbox-file", input),
    openInboxLink: (input) => call("sharing:open-inbox-link", input),
    teamsList: () => call("team:list"),
    createTeamWorkspace: (input) => call("team:create-workspace", input),
    shareTeamProject: (input) => call("team:share-project", input),
    openTeamProject: (input) => call("team:open-project", input),
    inviteTeamMember: (input) => call("team:invite-member", input),
    previewTeamInvitation: (input) => call("team:preview-invite", input),
    acceptTeamInvitation: (input) => call("team:accept-invite", input),
    revokeTeamMember: (input) => call("team:revoke-member", input),
    revokeTeamInvitation: (input) => call("team:revoke-invite", input),
    reauthenticateTeam: (input) => call("team:reconnect", input),
    cancelTeamSignIn: () => call("team:cancel-sign-in"),
    inspectProjectRepository: (projectId) =>
      call("repository:inspect", { projectId }),
    findProjectCheckouts: (repository) =>
      call("repository:find-checkouts", { repository }),
    repositoryAccess: (repository) => call("repository:access", { repository }),
    cloneProjectRepository: (input) => call("repository:clone", input),
    cancelRepositorySetup: (projectId) =>
      call("repository:cancel", { projectId }),
    repositorySetupStatus: (projectId) =>
      call("repository:status", { projectId }),
    githubRepositorySignIn: (action) =>
      call("repository:github-sign-in", { action }),
    teamStatus: (projectId) => call("team:status", { projectId }),
    importTeamHistory: (projectId) =>
      call("team:import-history", { projectId }),
    teamCreate: (input) => call("team:create", input),
    teamJoin: (input) => call("team:join", input),
    bindProjectFolder: (projectId, path) =>
      call("project:bind-folder", { projectId, path }),
    teamInvite: (projectId) => call("team:invite", { projectId }),
    teamLeave: (projectId) => call("team:leave", { projectId }),
    teamRelease: (projectId, taskId) =>
      call("team:release", { projectId, taskId }),
    teamRead: (projectId) => call("team:read", { projectId }),
    teamPublish: (input) => call("team:publish", input),
    teamDownloadResult: (projectId, resultId) =>
      call("team:download", { projectId, resultId }),
    deleteStory: (id, cascade) => call("story:delete", { id, cascade }),
    deleteEpic: (id) => call("epic:delete", { id }),
    deleteCycle: (id) => call("cycle:delete", { id }),
    deleteProject: (id) => call("project:delete", { id }),
    repositoryStatus: (projectId) => call("project:repository", { projectId }),
    setBaseBranch: (projectId, branch) =>
      call("project:base-branch", { projectId, branch }),
    startGoalFresh: (id, baseBranch) =>
      call("goal:start-fresh", { id, baseBranch: baseBranch ?? null }),
    respondToWorker: (taskId, requestId, response) =>
      call("worker:respond", { taskId, requestId, response }),
    updateOnboarding: (patch) => call("onboarding:update", patch),
    updateQueuedFollowup: (taskId, messageId, text, commentEdits) =>
      call("review:queue-update", { taskId, messageId, text, commentEdits }),
    cancelQueuedFollowup: (taskId, messageId) =>
      call("review:queue-cancel", { taskId, messageId }),
    retryQueuedFollowup: (taskId, messageId) =>
      call("review:queue-retry", { taskId, messageId }),
    storyCommentIdentity: () => call("story-comment:identity"),
    addStoryComment: (taskId, text, parentId) =>
      call("story-comment:add", { taskId, text, parentId }),
    editStoryComment: (taskId, id, text) =>
      call("story-comment:edit", { taskId, id, text }),
    deleteStoryComment: (taskId, id) =>
      call("story-comment:delete", { taskId, id }),
    refreshWorkerCatalog: () => call("connection:refresh-catalog"),
    dshSetupStatus: () => call("dsh:setup-status"),
    installDshCli: () => call("dsh:install-cli"),
    createDshProfile: (name) => call("dsh:create-profile", { name }),
    selectDshProfile: (name) => call("dsh:select-profile", { name }),
    dshDesktopDiff: (targetProfile) =>
      call("dsh:desktop-diff", { targetProfile }),
    dryRunDshMigration: (input) => call("dsh:dry-run-migrate", input),
    applyDshMigration: (input) => call("dsh:apply-migrate", input),
    installationStatus: () => call("installation:status"),
    showInstallationSource: () => call("installation:show-source"),
    showApplications: () => call("installation:show-applications"),
    openWorkerSetup: (harness) => call("connection:guide", { harness }),
    openWorkerTerminal: () => call("connection:terminal"),
    workerConnectionStatus: () => call("connection:status"),
    connectWorker: (harness, approved) =>
      call("connection:approve", { harness, approved }),
    disconnectWorker: (harness) => call("connection:disconnect", { harness }),
    accountStatus: () => call("account:status"),
    signInMemtrace: () => call("account:sign-in"),
    signOutMemtrace: () => call("account:sign-out"),
    switchMemtraceAccount: () => call("account:switch"),
    cancelMemtraceSignIn: () => call("account:cancel-sign-in"),
    speechStatus: () => call("speech:status"),
    prepareSpeech: () => call("speech:prepare"),
    installSpeech: () => call("speech:install"),
    stopSpeech: () => call("speech:stop"),
    retrievalStatus: () => call("retrieval:status"),
    installRetrieval: () => call("retrieval:setup"),
    configureRetrieval: (settings) => call("retrieval:configure", settings),
    sendFollowup: (taskId, text, ids, attachments) =>
      call("review:send", { taskId, text, ids, attachments }),
    addAttachment: (input) => call("attachment:add", input),
    attachmentBytes: (file) => call("attachment:read", file),
    attachmentThumbnail: (file) => call("attachment:thumbnail", file),
    showAttachment: (input) => call("attachment:show", input),
    openAttachment: (file) => call("attachment:open", file),
    saveReviewComment: (input) => call("review:save", input),
    deleteReviewComment: (taskId, id) => call("review:delete", { taskId, id }),
    shareReviewComments: (taskId, ids, text, attachments) =>
      call("review:share", { taskId, ids, text, attachments }),
    resolveFile: (taskId, href, basePath) =>
      call("file:resolve", { taskId, href, basePath }),
    onReview: (listener) => {
      reviews.add(listener);
      return () => {
        reviews.delete(listener);
      };
    },
    workerChanges: (taskId) => call("worker:changes", taskId),
    terminal: (taskId, request) =>
      call("terminal:request", { taskId, request }),
    onTerminal: (listener) => {
      terminals.add(listener);
      return () => {
        terminals.delete(listener);
      };
    },
    load: () => call("workspace:load"),
    onState: (listener) => {
      states.add(listener);
      return () => {
        states.delete(listener);
      };
    },
    onPreview: (listener) => {
      previews.add(listener);
      return () => {
        previews.delete(listener);
      };
    },
    selectFolder: () => call("project:select-folder"),
    createProject: (input) => call("project:create", input),
    selectProject: (id) => call("project:select", id),
    analyzeProject: (id) =>
      call<void>("project:analyze", id).catch((error) => {
        throw markAnalysisFailure(error);
      }),
    createTask: (input) => call("task:create", input),
    updateTask: (id, patch) => call("task:update", { id, patch }),
    bulkUpdateTasks: (ids, patch) => call("task:bulk-update", { ids, patch }),
    refreshIntelligence: (projectId, refreshIndex) =>
      call("intelligence:refresh", { projectId, refreshIndex }),
    queryIntelligence: (projectId, section, input) =>
      call("intelligence:query", { projectId, section, input }),
    addMessage: (id, text, references, attachments) =>
      call("task:message", { id, text, references, attachments }),
    qualifyTask: (id) => call("task:qualify", id),
    startWorker: (id) => call("worker:start", id),
    getCodeReview: (taskId) => call("code-review:get", { taskId }),
    startCodeReview: (taskId) => call("code-review:start", { taskId }),
    cancelCodeReview: (taskId, runId) =>
      call("code-review:cancel", { taskId, runId }),
    dismissCodeReviewFinding: (taskId, runId, findingId, reason, explanation) =>
      call("code-review:dismiss-finding", {
        taskId,
        runId,
        findingId,
        reason,
        explanation,
      }),
    reopenCodeReviewFinding: (taskId, runId, findingId) =>
      call("code-review:reopen-finding", { taskId, runId, findingId }),
    sendCodeReviewMessage: (taskId, runId, text) =>
      call("code-review:discuss", { taskId, runId, text }),
    requestCodeReviewFixes: (taskId, runId, findingIds, text) =>
      call("code-review:request-fixes", { taskId, runId, findingIds, text }),
    acceptCodeReview: (taskId, runId, reason) =>
      call("code-review:accept", { taskId, runId, reason }),
    addCodeReviewFinding: (taskId, runId, input) =>
      call("code-review:add-finding", { taskId, runId, ...input }),
    attachCodeReviewTestEvidence: (taskId, runId, input) =>
      call("code-review:attach-evidence", { taskId, runId, ...input }),
    stopWorker: (id) => call("worker:stop", id),
    createEpic: (input) => call("epic:create", input),
    updateEpic: (id, patch) => call("epic:update", { id, patch }),
    refreshFleet: (id) => call("fleet:refresh", id),
    resolveFleetConflict: (id, resolution, winnerTaskId) =>
      call("fleet:resolve", { id, resolution, winnerTaskId }),
    createCycle: (input) => call("cycle:create", input),
    updateCycle: (id, patch) => call("cycle:update", { id, patch }),
    startCycle: (id) => call("cycle:start", id),
    completeCycle: (id, targetCycleId) =>
      call("cycle:complete", { id, targetCycleId }),
    saveView: (input) => call("view:save", input),
    deleteView: (id) => call("view:delete", id),
    saveWorkflow: (projectId, states) =>
      call("workflow:save", { projectId, states }),
    saveCustomFields: (projectId, fields) =>
      call("fields:save", { projectId, fields }),
    saveSettings: (settings) => call("settings:save", settings),
    pullRequestPlan: (epicId) => call("epic:pull-request-plan", { epicId }),
    createPullRequest: (input) => call("epic:create-pull-request", input),
    openPullRequest: (epicId, url) =>
      call("epic:open-pull-request", { epicId, ...(url ? { url } : {}) }),
    noticeMerges: (projectId) => call("epic:notice-merges", { projectId }),
    mergePullRequest: (epicId) => call("epic:merge-pull-request", { epicId }),
    mergeChecks: (epicId, rerun) =>
      call("epic:merge-checks", { epicId, ...(rerun ? { rerun } : {}) }),
    requestPullRequestFixes: (epicId, fixes) =>
      call("epic:pull-request-fixes", { epicId, fixes }),
    setBuildCommand: (projectId, command) =>
      call("project:set-build-command", { projectId, command }),
    setPublishAtFinish: (projectId, on) =>
      call("project:set-publish-at-finish", { projectId, on }),
    updateGoalFromBase: (epicId) => call("epic:update-from-base", { epicId }),
    chooseTeamFile: (epicId, file, side, redo) =>
      call("epic:choose-team-file", { epicId, file, side, ...(redo ? { redo } : {}) }),
    mergeWithoutRedo: (epicId) => call("epic:merge-without-redo", { epicId }),
    teamFileAdvice: (epicId, from) => call("epic:team-file-advice", { epicId, from }),
    resolveGoalUpdate: (epicId) => call("epic:resolve-update", { epicId }),
    undoGoalUpdate: (epicId) => call("epic:undo-update", { epicId }),
    goalStandings: (projectId, refresh) =>
      call("epic:standings", { projectId, ...(refresh ? { refresh } : {}) }),
    checkGoalPullRequests: (projectId, force) =>
      call("epic:check-pull-requests", { projectId, ...(force ? { force } : {}) }),
    openMergeCommit: (epicId, number) =>
      call("epic:open-merge-commit", { epicId, number }),
    retryGoalCleanup: (epicId) => call("epic:retry-cleanup", { epicId }),
    goalOverlaps: (projectId, refresh) =>
      call("epic:overlaps", { projectId, ...(refresh ? { refresh } : {}) }),
    chooseGoalOverlap: (input) => call("epic:choose-overlap", input),
    checkMergeOrder: (input) => call("epic:check-merge-order", input),
    placeWork: (projectId, request) =>
      call("goal:place", { projectId, request }),
    planGoal: (input) => call("goal:plan", input),
    setHandoffAttribution: (attribution) =>
      call("settings:handoff-attribution", { attribution }),
    setWorkerPermissionDefault: (harness, mode) =>
      call("worker:permission-default", { harness, mode }),
    showPreview: (input) => call("preview:show", input),
    browser: (taskId, request) => call("browser:request", { taskId, request }),
    hidePreview: () => call("preview:hide"),
    previewAction: (action) => call("preview:action", action),
    readArtifact: (id) => call("artifact:read", id),
    readArtifactThumbnail: (id) => call("artifact:thumbnail", id),
    openWorkerWorkspace: (id) => call("worker:open-folder", id),
    transcribe: (wav) => call("speech:transcribe", wavBase64(wav)),
    windowAction: (action) => call("window:action", action),
  };
  window.memcode = api;
  document.addEventListener("mousedown", (event) => {
    if (
      event.button !== 0 ||
      !(event.target instanceof Element) ||
      !event.target.closest(".desktop-titlebar") ||
      event.target.closest("button,input,textarea,a")
    )
      return;
    void getCurrentWindow().startDragging();
  });
}
