import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  AcpAgentCapabilities,
  AcpAgentConfig,
  AcpAgentStatus,
  AntigravityQuota,
  BatchLandResult,
  ContainerInfo,
  ContainerRuntime,
  DaemonStatus,
  Decision,
  DiffStage,
  FileView,
  FoundFile,
  GitBranch,
  GitCommitItem,
  GitCommitResult,
  GitDiffView,
  GitFile,
  GitPrDefaults,
  GitPrResult,
  GitStatus,
  HandoffOptions,
  HunkSelection,
  Image,
  InlineShellOutput,
  JobLogView,
  JobSnapshot,
  KimiOAuthPoll,
  KimiOAuthStart,
  KimiRegion,
  LanguageServerView,
  MarketplaceView,
  MemoryScope,
  MemorySnapshot,
  Mode,
  ModelUsageEntry,
  Picked,
  PluginInstallPreview,
  PluginsView,
  PortForwardInfo,
  PriceCatalogView,
  PriceRate,
  PreviewProxySession,
  PromptTemplateInfo,
  PtyExitPayload,
  PtyInfo,
  PtyOutputPayload,
  RawListedModel,
  RemoteBrowseView,
  RemoteConnectionStatus,
  RemoteTarget,
  SavedRemoteProfile,
  SshAuthPrompt,
  SshAuthResponse,
  SshHostEntry,
  UsageLedgerSummary,
  Reply,
  RestoredArtifact,
  RuntimeProgress,
  RuntimeView,
  Schedule,
  SessionBoardCard,
  SessionItem,
  SessionView,
  Settings,
  SettingsView,
  SkillsView,
  SubagentWorktreeStatus,
  TreeEntry,
  UiEvent,
  UpdateStatus,
  ChannelConfig,
  ChannelStatusView,
  WorkflowAdvanceResult,
  WorkflowDef,
  WorkflowState,
  WslDistroInfo,
} from "./types";

export const api = {
  listSessions: () => invoke<SessionItem[]>("list_sessions"),
  listSessionBoard: () => invoke<SessionBoardCard[]>("list_session_board"),
  getSessionItem: (id: string): Promise<SessionItem> => invoke<SessionItem>("get_session_item", { id }),
  /** The side conversation (旁聊) beside a session, if it has one. */
  asideSession: (id: string) => invoke<SessionView | null>("aside_session", { id }),
  /** The side conversation beside a session, made now when it has none: read-only, briefed on the session before each message. */
  startAside: (id: string) => invoke<SessionView>("start_aside", { id }),
  /** Take away a session's side conversation, to start it over. Rejects while it is answering. */
  resetAside: (id: string) => invoke<void>("reset_aside", { id }),
  /** Start a session in a folder; with `isolated`, in a Git worktree made for it; with `remote`, inside WSL / SSH / Container. */
  createSession: (workspace: string, isolated = false, remote?: RemoteTarget | null) =>
    invoke<SessionView>("create_session", remote ? { workspace, isolated, remote } : { workspace, isolated }),
  /** Commit what a worktree session's checkout holds and merge it into the folder's branch. Rejects on a conflict, changing nothing. */
  landSession: (id: string) => invoke<{ commits: number; into: string }>("land_session", { id }),
  /** Inspect independent Git worktrees owned by descendant subagents of `parentId`. */
  listSubagentWorktrees: (parentId: string) =>
    invoke<SubagentWorktreeStatus[]>("list_subagent_worktrees", { parentId }),
  /** Sequentially land multiple subagent worktrees into the origin repository, stopping on the first conflict. */
  landSubagentWorktrees: (sessionIds: string[], archiveAfter = false) =>
    invoke<BatchLandResult>("land_subagent_worktrees", { sessionIds, archiveAfter }),
  /**
   * Start a session that goes on from a point in another's conversation: its log begins as a copy of that one's up to
   * where turn `before` starts, or of all of it without `before`. The files are not copied: it works on the same ones.
   */
  forkSession: (id: string, before?: number) => invoke<SessionView>("fork_session", { id, before: before ?? null }),
  handoffSession: (id: string, options: HandoffOptions) => invoke<SessionView>("handoff_session", { id, options }),
  exportSessionMarkdown: async (id: string, title: string): Promise<string | null> => {
    const saved = await invoke<string | null>("export_session_markdown", { id, title, save: true });
    return saved || null;
  },
  /** The 功课: tasks set to start by themselves. Each change resolves with the list after it. */
  listSchedules: () => invoke<Schedule[]>("list_schedules"),
  /** Add a schedule, or change the one with its id. Rejects when it could never run. */
  saveSchedule: (schedule: Schedule) => invoke<Schedule[]>("save_schedule", { schedule }),
  deleteSchedule: (id: string) => invoke<Schedule[]>("delete_schedule", { id }),
  /** Start a schedule's task now. How the start went is in the list: the schedule's `last`. */
  runSchedule: (id: string) => invoke<Schedule[]>("run_schedule", { id }),
  /** Called when a schedule came due and the list changed by itself. */
  onSchedulesChanged: (handler: () => void) => listen("schedules-changed", handler),
  onOpenSchedules: (handler: () => void) => listen("open-schedules", handler),
  peekSession: (id: string) => invoke<SessionView>("peek_session", { id }),
  openSession: (id: string) => invoke<SessionView>("open_session", { id }),
  renameSession: (id: string, title: string) => invoke<SessionItem>("rename_session", { id, title }),
  /** Remove the session and its file snapshots for good. Rejects while its agent is working. */
  deleteSession: (id: string) => invoke<void>("delete_session", { id }),
  archiveSubagents: (parentId: string, archived: boolean) =>
    invoke<string[]>("archive_subagents", { parentId, archived }),
  cleanSubagents: (parentId: string) => invoke<string[]>("clean_subagents", { parentId }),
  /** Ids of the sessions whose title, folder, or conversation holds the text. */
  searchSessions: (query: string) => invoke<string[]>("search_sessions", { query }),
  /** Resolves true when the message was queued behind a running turn. */
  /** `files` are paths of files to attach: each is read as it is now, and goes with the message. */
  sendMessage: (id: string, text: string, images: Image[] = [], files: string[] = []) => invoke<boolean>("send_message", { id, text, images, files }),
  /** What each of these paths is, to attach: a file, a picture, or neither and why. Nothing is sent. */
  attachFiles: (paths: string[]) => invoke<Picked[]>("attach_files", { paths }),
  /** Save a long pasted text snippet as a typed UTF-8 attachment file (e.g. `.svg`, `.html`, `.txt`). */
  savePastedFile: (name: string, content: string) => invoke<Picked>("save_pasted_file", { name, content }),
  /** Save pasted binary bytes (e.g. animated GIF or image degraded to file link) as an attachment file. */
  savePastedBytes: (name: string, dataBase64: string) => invoke<Picked>("save_pasted_bytes", { name, dataBase64 }),
  /** Remove an unsent pasted attachment file from disk, ignoring cleanup errors. */
  removePastedFile: (path: string): Promise<void> =>
    invoke<void>("remove_pasted_file", { path }).then(
      () => undefined,
      () => undefined,
    ),
  /** Ask for files with the system dialog. Resolves with none when the user closes it. */
  pickFiles: async (): Promise<string[]> => {
    const picked = await open({ multiple: true, title: "选要附给分身的文件" });
    return Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
  },
  /** Told as files are dragged over the window (`over` true), leave it, or are dropped on it (with their paths). */
  onFilesDragged: (handler: (drag: { over: boolean; dropped: string[] }) => void) =>
    getCurrentWebview().onDragDropEvent((event) => {
      const { payload } = event;
      handler({ over: payload.type === "enter" || payload.type === "over", dropped: payload.type === "drop" ? payload.paths : [] });
    }),
  resolveApproval: (id: string, toolUseId: string, decision: Decision) =>
    invoke<boolean>("resolve_approval", { id, toolUseId, decision }),
  /** Answer the questions an `ask_user` call waits on, one reply each in their order; `null` leaves it to the 分身. */
  answerQuestions: (id: string, toolUseId: string, answers: Reply[] | null) => invoke<boolean>("answer_questions", { id, toolUseId, answers }),
  setMode: (id: string, mode: Mode) => invoke<SessionItem>("set_mode", { id, mode }),
  /** Move the session to another model of its provider. Rejects while its agent is working. */
  setModel: (id: string, provider: string, model: string) => invoke<SessionItem>("set_model", { id, provider, model }),
  setEffort: (id: string, effort: string) => invoke<SessionItem>("set_effort", { id, effort }),
  startChat: () => invoke<SessionView>("start_chat"),
  listSkills: () => invoke<SkillsView>("list_skills"),
  switchSkill: (name: string, on: boolean, force = false) => invoke<SkillsView>("switch_skill", { name, on, force }),
  removeSkill: (name: string) => invoke<SkillsView>("remove_skill", { name }),
  /** Put a skill in from a folder on this computer or a Git address; `path` is the folder in it that holds the skill. */
  installSkill: (source: string, path: string | null, replace = false) => invoke<SkillsView>("install_skill", { source, path, replace }),
  writeSkill: (name: string, description: string, body: string, replace = false) => invoke<SkillsView>("write_skill", { name, description, body, replace }),
  /** Universal plugin bundles (`灵宝` / `Plugins`). */
  listPlugins: (sessionId?: string | null, reconnect = false) =>
    invoke<PluginsView>("list_plugins", reconnect ? { sessionId: sessionId ?? null, reconnect: true } : { sessionId: sessionId ?? null }),
  switchPlugin: (name: string, enabled: boolean, sessionId?: string | null) =>
    invoke<PluginsView>("switch_plugin", { name, enabled, sessionId: sessionId ?? null }),
  savePluginEnv: (name: string, env: Record<string, string>, sessionId?: string | null) =>
    invoke<PluginsView>("save_plugin_env", { name, env, sessionId: sessionId ?? null }),
  previewPluginInstall: (
    source: string,
    path: string | null,
    scope: "user" | "project" = "user",
    sessionId?: string | null,
  ) => invoke<PluginInstallPreview>("preview_plugin_install", { source, path, scope, sessionId: sessionId ?? null }),
  installPlugin: (
    source: string,
    path: string | null,
    scope: "user" | "project" = "user",
    sessionId?: string | null,
    replace = false,
    expectedSha?: string | null,
  ) =>
    invoke<PluginsView>("install_plugin", {
      source,
      path,
      scope,
      sessionId: sessionId ?? null,
      replace,
      expectedSha: expectedSha ?? null,
    }),
  removePlugin: (name: string, scope: "user" | "project" = "user", sessionId?: string | null) =>
    invoke<PluginsView>("remove_plugin", { name, scope, sessionId: sessionId ?? null }),
  /** Third-party plugin marketplaces (`灵宝坊` / `Plugin Marketplaces`). */
  listPluginMarketplace: (sessionId?: string | null) =>
    invoke<MarketplaceView>("list_plugin_marketplace", { sessionId: sessionId ?? null }),
  addPluginSource: (url: string, name?: string | null, branch?: string | null, sessionId?: string | null) =>
    invoke<MarketplaceView>("add_plugin_source", {
      url,
      name: name ?? null,
      branch: branch ?? null,
      sessionId: sessionId ?? null,
    }),
  removePluginSource: (id: string, sessionId?: string | null) =>
    invoke<MarketplaceView>("remove_plugin_source", { id, sessionId: sessionId ?? null }),
  refreshPluginSources: (id?: string | null, sessionId?: string | null) =>
    invoke<MarketplaceView>("refresh_plugin_sources", { id: id ?? null, sessionId: sessionId ?? null }),
  /** The models a provider serves with the saved key, asked from the provider itself. */
  listModels: (provider: string) => invoke<RawListedModel[]>("list_models", { provider }),
  /** Undo the agent's file edits from `turn` on. Rejects while a turn is running. */
  undoTurn: (id: string, turn: number) => invoke<{ restored: string[]; skipped: string[] }>("undo_turn", { id, turn }),
  cancelTurn: (id: string) => invoke<void>("cancel_turn", { id }),
  /** Interrupt the current step so queued steering messages are heard immediately; resolves false if already picked up. */
  deliverQueued: (id: string) => invoke<boolean>("deliver_queued", { id }),
  /** Remove one queued steering message by 0-based index; resolves false if already picked up. */
  removeQueued: (id: string, index: number) => invoke<boolean>("remove_queued", { id, index }),
  /** Have the model summarize the conversation now, between turns. Resolves with how many tokens it held before. */
  compactSession: (id: string, focus?: string) => invoke<number>("compact_session", { id, focus: focus?.trim() || null }),
  setWorkspaceTrust: (id: string, trusted: boolean) => invoke<SessionItem>("set_workspace_trust", { id, trusted }),
  getSettings: () => invoke<SettingsView>("get_settings"),
  saveSettings: (settings: Settings) => invoke<SettingsView>("save_settings", { settings }),
  /** Check and save the MCP server list, then connect to what it names. Rejects when the text is not a valid list. */
  saveMcpConfig: (config: string) => invoke<SettingsView>("save_mcp_config", { config }),
  /** Take back a command approval that was given for good. */
  revokeGrant: (workspace: string, grant: string) => invoke<SettingsView>("revoke_grant", { workspace, grant }),
  saveApiKey: (provider: string, key: string) => invoke<SettingsView>("save_api_key", { provider, key }),
  deleteApiKey: (provider: string) => invoke<SettingsView>("delete_api_key", { provider }),
  /** Put a provider of `kind` in the list under `name`; resolves with its id, which is new when the first of the kind is already set up. */
  addProvider: (kind: string, name: string) => invoke<{ id: string; view: SettingsView }>("add_provider", { kind, name }),
  /** Take a provider out of the list, with its key, address and name. */
  removeProvider: (id: string) => invoke<SettingsView>("remove_provider", { id }),
  /** Ask for a folder with the system dialog. Resolves null when the user closes it. */
  pickWorkspace: async (): Promise<string | null> => {
    // The end-to-end test names the folder up front: it cannot drive the system dialog.
    const preset = await invoke<string | null>("preset_workspace");
    if (preset) return preset;
    const picked = await open({ directory: true, multiple: false, title: "选一个文件夹作洞府" });
    return typeof picked === "string" ? picked : null;
  },
  /** Open a file attached to a message in the session with the system's program for it, or with `reveal` show it in its folder; with `snapshot`, opens that exact historical version. */
  openAttachment: (id: string, path: string, reveal: boolean, snapshot?: string, version?: number) =>
    invoke<string>("open_attachment", { id, path, reveal, snapshot: snapshot ?? null, version: version ?? null }),
  /** Restore a deliverable in the workspace back to a snapshotted version (backing up unrecorded live edits first). */
  restoreArtifact: (id: string, path: string, snapshot: string, version: number) => invoke<RestoredArtifact>("restore_artifact", { id, path, snapshot, version }),
  /** Save a historical deliverable version as a sibling copy in the workspace (e.g. `report.v1.docx`). */
  saveArtifactCopy: (id: string, path: string, snapshot: string, version: number) => invoke<string>("save_artifact_copy", { id, path, snapshot, version }),
  /** Workspace file explorer and read-only viewer commands, strictly confined to the session's workspace. */
  listWorkspaceDir: (id: string, path = "", showHidden = true, showIgnored = true) =>
    invoke<TreeEntry[]>("list_workspace_dir", { id, path, showHidden, showIgnored }),
  searchWorkspaceFiles: (id: string, query: string, limit = 100) =>
    invoke<FoundFile[]>("search_workspace_files", { id, query, limit }),
  readWorkspaceFile: (id: string, path: string) => invoke<FileView>("read_workspace_file", { id, path }),
  createWorkspaceEntry: (id: string, path: string, isDir: boolean) =>
    invoke<string>("create_workspace_entry", { id, path, isDir }),
  renameWorkspaceEntry: (id: string, from: string, to: string) =>
    invoke<string>("rename_workspace_entry", { id, from, to }),
  deleteWorkspaceEntry: (id: string, path: string) => invoke<void>("delete_workspace_entry", { id, path }),
  openWorkspaceEntry: (id: string, path: string, reveal: boolean) =>
    invoke<string>("open_workspace_entry", { id, path, reveal }),
  /** Git management commands for the session's workspace repository (or a sub-repository in a multi-repo folder). */
  gitStatus: (id: string, repo?: string) => invoke<GitStatus>("git_status", { id, repo: repo ?? null }),
  gitDiff: (id: string, path: string, stage: DiffStage, commit?: string, repo?: string) =>
    invoke<GitDiffView>("git_diff", { id, path, stage, commit: commit ?? null, repo: repo ?? null }),
  gitStage: (id: string, paths: string[] = [], repo?: string) => invoke<GitStatus>("git_stage", { id, paths, repo: repo ?? null }),
  gitUnstage: (id: string, paths: string[] = [], repo?: string) => invoke<GitStatus>("git_unstage", { id, paths, repo: repo ?? null }),
  gitDiscard: (id: string, paths: string[], repo?: string) => invoke<GitStatus>("git_discard", { id, paths, repo: repo ?? null }),
  gitStageHunk: (id: string, selection: HunkSelection, repo?: string) =>
    invoke<GitStatus>("git_stage_hunk", { id, selection, repo: repo ?? null }),
  gitUnstageHunk: (id: string, selection: HunkSelection, repo?: string) =>
    invoke<GitStatus>("git_unstage_hunk", { id, selection, repo: repo ?? null }),
  gitDiscardHunk: (id: string, selection: HunkSelection, repo?: string) =>
    invoke<GitStatus>("git_discard_hunk", { id, selection, repo: repo ?? null }),
  gitDiscardAll: (id: string, repo?: string) => invoke<GitStatus>("git_discard_all", { id, repo: repo ?? null }),
  gitCommit: (id: string, message: string, stageAll = false, repo?: string) =>
    invoke<GitCommitResult>("git_commit", { id, message, stageAll, repo: repo ?? null }),
  gitBranches: (id: string, repo?: string) => invoke<GitBranch[]>("git_branches", { id, repo: repo ?? null }),
  gitCheckout: (id: string, branch: string, create = false, repo?: string) =>
    invoke<SessionItem>("git_checkout", { id, branch, create, repo: repo ?? null }),
  gitLog: (id: string, limit = 30, repo?: string, all = false) => invoke<GitCommitItem[]>("git_log", { id, limit, repo: repo ?? null, all }),
  gitCommitFiles: (id: string, commit: string, repo?: string) => invoke<GitFile[]>("git_commit_files", { id, commit, repo: repo ?? null }),
  gitSync: (id: string, action: "fetch" | "pull" | "push", repo?: string) => invoke<string>("git_sync", { id, action, repo: repo ?? null }),
  gitPrDiff: (id: string, number: number, repo?: string) => invoke<string>("git_pr_diff", { id, number, repo: repo ?? null }),
  gitPrDefaults: (id: string, repo?: string) => invoke<GitPrDefaults>("git_pr_defaults", { id, repo: repo ?? null }),
  gitCreatePr: (id: string, title: string, body: string, base: string | null, draft: boolean, repo?: string) =>
    invoke<GitPrResult>("git_create_pr", { id, title, body, base, draft, repo: repo ?? null }),
  /** Background commands started by the session's agent (`run_command(background: true)`). */
  listJobs: (id: string) => invoke<JobSnapshot[]>("list_jobs", { id }),
  readJobOutput: (id: string, jobId: string, tailBytes = 64_000) =>
    invoke<JobLogView>("read_job_output", { id, jobId, tailBytes }),
  stopJob: (id: string, jobId: string) => invoke<JobSnapshot>("stop_job", { id, jobId }),
  writeJobInput: (id: string, jobId: string, text: string) => invoke<void>("write_job_input", { id, jobId, text }),
  dismissJob: (id: string, jobId: string) => invoke<boolean>("dismiss_job", { id, jobId }),
  /** Interactive side-panel PTY shell commands and event listeners. */
  ptySpawn: (id: string, cols = 80, rows = 24) => invoke<PtyInfo>("pty_spawn", { id, cols, rows }),
  ptyList: (id: string) => invoke<PtyInfo[]>("pty_list", { id }),
  ptyWrite: (ptyId: string, data: string) => invoke<void>("pty_write", { ptyId, data }),
  ptyResize: (ptyId: string, cols: number, rows: number) => invoke<void>("pty_resize", { ptyId, cols, rows }),
  ptyClear: (ptyId: string) => invoke<void>("pty_clear", { ptyId }),
  ptyClose: (ptyId: string) => invoke<void>("pty_close", { ptyId }),
  onPtyOutput: (handler: (payload: PtyOutputPayload) => void) =>
    listen<PtyOutputPayload>("pty-output", (event) => handler(event.payload)),
  onPtyExit: (handler: (payload: PtyExitPayload) => void) =>
    listen<PtyExitPayload>("pty-exit", (event) => handler(event.payload)),
  watchWorkspace: (id: string | null) => invoke<void>("watch_workspace", { id }),
  startPreviewProxy: (targetUrl: string) => invoke<PreviewProxySession>("start_preview_proxy", { targetUrl }),
  stopPreviewProxy: (id: string) => invoke<boolean>("stop_preview_proxy", { id }),
  listWorkflows: (sessionId?: string | null) => invoke<WorkflowDef[]>("list_workflows", { sessionId: sessionId ?? null }),
  startWorkflow: (sessionId: string, workflowId: string, inputs: Record<string, string>) =>
    invoke<WorkflowState>("start_workflow", { sessionId, workflowId, inputs }),
  advanceWorkflowGate: (sessionId: string, action: "approve" | "retry" | "skip" | "abort", feedback?: string | null) =>
    invoke<WorkflowAdvanceResult>("advance_workflow_gate", { sessionId, action, feedback: feedback ?? null }),
  onWorkspaceChanged: (handler: (payload: { workspace: string; git: boolean }) => void) =>
    listen<{ workspace: string; git: boolean } | string>("workspace-changed", (event) => {
      const p = event.payload;
      handler(typeof p === "string" ? { workspace: p, git: true } : p);
    }),
  /** A picture the session's 分身 wrote, either from a recorded `snapshot` or as it is now on disk. */
  picture: (id: string, path: string, snapshot?: string) => invoke<Image>("picture", { id, path, snapshot: snapshot ?? null }),
  /** Ask for a folder with the system dialog, titled `title`. Resolves null when the user closes it. */
  pickFolder: async (title: string): Promise<string | null> => {
    const picked = await open({ directory: true, multiple: false, title });
    return typeof picked === "string" ? picked : null;
  },
  /** Open an http(s) or mailto link in the system's default app, never in the app window. */
  openExternal: (url: string) => openUrl(url),
  /** Best-effort native OS desktop notification when the app is in the background. */
  notifyDesktop: (title: string, body: string, sessionId?: string | null, page?: string | null) =>
    invoke<void>("notify_desktop", {
      title,
      body,
      sessionId: sessionId ?? null,
      page: page ?? null,
    }),
  onNotificationActivated: (handler: (payload: { session_id?: string | null; page?: string | null }) => void) =>
    listen<{ session_id?: string | null; page?: string | null }>("notification-activated", (event) =>
      handler(event.payload),
    ),
  checkAppUpdate: () => invoke<UpdateStatus>("check_app_update"),
  installAppUpdate: () => invoke<boolean>("install_app_update"),
  installCliLink: () => invoke<string>("install_cli_link"),
  backgroundJobs: () => invoke<[boolean, BackgroundJob[]]>("background_jobs"),
  submitBackground: (workspace: string, task: string, worktree: boolean) =>
    invoke<string>("submit_background", { workspace, task, worktree }),
  daemonStatus: () => invoke<DaemonStatus>("daemon_status"),
  installDaemon: () => invoke<DaemonStatus>("install_daemon"),
  uninstallDaemon: () => invoke<DaemonStatus>("uninstall_daemon"),
  getMemory: (workspace?: string | null) => invoke<MemorySnapshot>("get_memory", { workspace: workspace ?? null }),
  saveMemoryFile: (scope: MemoryScope, workspace: string | null, content: string) =>
    invoke<MemorySnapshot>("save_memory_file", { scope, workspace, content }),
  appendMemoryEntry: (scope: MemoryScope, workspace: string | null, entry: string) =>
    invoke<MemorySnapshot>("append_memory_entry", { scope, workspace, entry }),
  deleteProjectMemory: (hash: string, workspace?: string | null) =>
    invoke<MemorySnapshot>("delete_project_memory", { hash, workspace: workspace ?? null }),
  openMemoryFile: (scope: MemoryScope, workspace?: string | null, hash?: string | null) =>
    invoke<void>("open_memory_file", { scope, workspace: workspace ?? null, hash: hash ?? null }),
  listAcpAgents: () => invoke<AcpAgentStatus[]>("list_acp_agents"),
  saveAcpAgent: (agent: AcpAgentConfig) => invoke<AcpAgentStatus[]>("save_acp_agent", { agent }),
  removeAcpAgent: (id: string) => invoke<AcpAgentStatus[]>("remove_acp_agent", { id }),
  testAcpAgent: (agent: AcpAgentConfig) => invoke<AcpAgentCapabilities>("test_acp_agent", { agent }),
  listChannels: () => invoke<ChannelStatusView[]>("list_channels"),
  saveChannel: (channel: ChannelConfig) => invoke<ChannelStatusView[]>("save_channel", { channel }),
  removeChannel: (id: string) => invoke<ChannelStatusView[]>("remove_channel", { id }),
  saveChannelSecret: (id: string, secret: string) => invoke<ChannelStatusView[]>("save_channel_secret", { id, secret }),
  deleteChannelSecret: (id: string) => invoke<ChannelStatusView[]>("delete_channel_secret", { id }),
  testChannel: (id: string) => invoke<string>("test_channel", { id }),
  /** Per-model token usage statistics and active cooldown timers. */
  getModelUsage: () => invoke<ModelUsageEntry[]>("get_model_usage"),
  listPromptTemplates: (id?: string | null) => invoke<PromptTemplateInfo[]>("list_prompt_templates", { id: id ?? null }),
  expandPromptTemplate: (id: string | null, name: string, args: string) =>
    invoke<string>("expand_prompt_template", { id, name, args }),
  runInlineCommand: (id: string, command: string) => invoke<InlineShellOutput>("run_inline_command", { id, command }),
  clearModelCooldown: (provider: string, model: string) => invoke<ModelUsageEntry[]>("clear_model_cooldown", { provider, model }),
  resetModelUsage: () => invoke<ModelUsageEntry[]>("reset_model_usage"),
  getUsageLedgerSummary: (days?: number | null) => invoke<UsageLedgerSummary>("get_usage_ledger_summary", { days: days ?? null }),
  getPriceCatalog: () => invoke<PriceCatalogView>("get_price_catalog"),
  syncPriceCatalog: () => invoke<PriceCatalogView>("sync_price_catalog"),
  setCustomPrice: (key: string, rate: PriceRate) => invoke<PriceCatalogView>("set_custom_price", { key, rate }),
  deleteCustomPrice: (key: string) => invoke<PriceCatalogView>("delete_custom_price", { key }),
  resetPriceOverrides: () => invoke<PriceCatalogView>("reset_price_overrides"),
  getAntigravityQuota: (force = false) => invoke<AntigravityQuota>("get_antigravity_quota", { force }),
  getMagpieQuota: (provider: string, force = false) => invoke<AntigravityQuota>("get_magpie_quota", { provider, force }),
  getKimiQuota: (provider: string, force = false) => invoke<AntigravityQuota>("get_kimi_quota", { provider, force }),
  kimiOAuthStart: (region: KimiRegion, provider?: string | null, name?: string | null) =>
    invoke<KimiOAuthStart>("kimi_oauth_start", { region, provider: provider ?? null, name: name ?? null }),
  kimiOAuthPoll: (flowId: string) => invoke<KimiOAuthPoll>("kimi_oauth_poll", { flowId }),
  kimiOAuthCancel: (flowId?: string | null) => invoke<void>("kimi_oauth_cancel", { flowId: flowId ?? null }),
  kimiOAuthLogout: (provider: string) => invoke<SettingsView>("kimi_oauth_logout", { provider }),
  onSessionEvent: (handler: (event: UiEvent) => void) => listen<UiEvent>("session-event", (event) => handler(event.payload)),
  /** The document runtime: how it stands, setting it up (how far it has got comes as events), and taking it away. */
  /** The language servers `code_nav` uses: where each is, downloading one the app can, and taking a download away. */
  languageServers: () => invoke<LanguageServerView[]>("language_servers"),
  installLanguageServer: (key: string) => invoke<LanguageServerView[]>("install_language_server", { key }),
  removeLanguageServer: (key: string) => invoke<LanguageServerView[]>("remove_language_server", { key }),
  runtimeStatus: () => invoke<RuntimeView>("runtime_status"),
  installRuntime: () => invoke<RuntimeView>("install_runtime"),
  removeRuntime: () => invoke<RuntimeView>("remove_runtime"),
  onRuntimeProgress: (handler: (step: RuntimeProgress) => void) => listen<RuntimeProgress>("runtime-progress", (event) => handler(event.payload)),
  /** Remote execution (WSL, SSH-Remote, Docker/Podman containers, and TCP port forwarding). */
  listWslDistros: () => invoke<WslDistroInfo[]>("list_wsl_distros"),
  listSshHosts: () => invoke<SshHostEntry[]>("list_ssh_hosts"),
  listContainers: (runtime?: ContainerRuntime | null, viaWsl?: string | null, viaSsh?: string | null) =>
    invoke<ContainerInfo[]>("list_containers", {
      runtime: runtime ?? null,
      viaWsl: viaWsl ?? null,
      viaSsh: viaSsh ?? null,
    }),
  listRemoteProfiles: () => invoke<SavedRemoteProfile[]>("list_remote_profiles"),
  saveRemoteProfile: (profile: SavedRemoteProfile) => invoke<SavedRemoteProfile[]>("save_remote_profile", { profile }),
  removeRemoteProfile: (id: string) => invoke<SavedRemoteProfile[]>("remove_remote_profile", { id }),
  listRemoteConnections: () => invoke<RemoteConnectionStatus[]>("list_remote_connections"),
  connectRemote: (target: RemoteTarget) => invoke<RemoteConnectionStatus>("connect_remote", { target }),
  disconnectRemote: (key: string) => invoke<void>("disconnect_remote", { key }),
  browseRemoteDir: (target: RemoteTarget, path?: string | null, showHidden = false) =>
    invoke<RemoteBrowseView>("browse_remote_dir", { target, path: path ?? null, showHidden }),
  resolveSshAuth: (promptId: string, response: SshAuthResponse) =>
    invoke<boolean>("resolve_ssh_auth", { promptId, response }),
  startPortForward: (target: RemoteTarget, localPort: number, remotePort: number, remoteHost?: string | null) =>
    invoke<PortForwardInfo>("start_port_forward", {
      target,
      localPort,
      remotePort,
      remoteHost: remoteHost ?? null,
    }),
  stopPortForward: (forwardId: string) => invoke<boolean>("stop_port_forward", { forwardId }),
  listPortForwards: () => invoke<PortForwardInfo[]>("list_port_forwards"),
  launchDevcontainer: (localWorkspace: string, runtime?: ContainerRuntime | null) =>
    invoke<SessionView>("launch_devcontainer", { localWorkspace, runtime: runtime ?? null }),
  onSshAuthPrompt: (handler: (prompt: SshAuthPrompt) => void) =>
    listen<SshAuthPrompt>("ssh-auth-prompt", (event) => handler(event.payload)),
  onRemoteStatusChanged: (handler: () => void) => listen("remote-status-changed", () => handler()),
};

export interface BackgroundJob {
  id: string;
  task: string;
  workspace: string;
  state: "queued" | "running" | "completed" | "failed" | "interrupted";
  session: string | null;
  error: string | null;
}
