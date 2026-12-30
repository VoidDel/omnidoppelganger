// Shapes shared with the Rust side. Field names match the JSON the commands and events carry.

export type Decision = "allow_once" | "allow_session" | "allow_always" | "deny";
export type Status = "idle" | "running" | "waiting_approval";
/** What runs without asking: every edit asks, edits run, nothing is edited, or safe commands run too. */
export type Mode = "manual" | "edit" | "plan" | "auto" | "bypass";

/** A picture attached to a message: its format and its bytes in base64. */
export interface Image {
  media_type: string;
  data: string;
}

/** A steering message queued while the 分身 is busy, before it lands in the session log. */
export interface QueuedMessage {
  text: string;
  images: Image[];
  files: string[];
}

/** What one request cost. `input` is the whole prompt, the cached part included. */
export interface Tokens {
  input: number;
  cached: number;
  cache_write?: number;
  output: number;
}

/** One question the 分身 puts to 本尊 with `ask_user`: answered by one option, any of them, or in words. */
export interface Question {
  /** A few words naming it, on its tab. */
  header: string;
  question: string;
  kind: "single" | "multiple" | "text";
  options?: { label: string; description?: string }[];
}

/** 本尊's answer to one question: the labels chosen, and anything written. Both empty when left unanswered. */
export interface Reply {
  chosen?: string[];
  text?: string;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "fallback"; from: { model: string }; to: { model: string } };

export type ContainerRuntime = "docker" | "podman";

export type RemoteTarget =
  | { kind: "wsl"; distro: string; user?: string | null }
  | { kind: "ssh"; destination: string; port?: number | null }
  | {
      kind: "container";
      container: string;
      runtime?: ContainerRuntime;
      user?: string | null;
      image?: string | null;
      via_wsl?: string | null;
      via_ssh?: string | null;
    }
  | { kind: "loopback"; label: string; remote_home?: string | null };

export interface WslDistroInfo {
  name: string;
  state: string;
  version: number;
  is_default: boolean;
}

export interface SshHostEntry {
  alias: string;
  hostname?: string | null;
  user?: string | null;
  port?: number | null;
  proxy_jump?: string | null;
}

export interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  status: string;
  state: string;
  runtime: ContainerRuntime;
}

export interface SavedRemoteProfile {
  id: string;
  name: string;
  target: RemoteTarget;
  default_workspace?: string | null;
  inject_cli_keys?: boolean;
  direct_providers?: string[];
}

export interface RemoteDirEntry {
  name: string;
  path: string;
  is_dir: boolean;
}

export interface RemoteBrowseView {
  path: string;
  parent?: string | null;
  home: string;
  entries: RemoteDirEntry[];
  has_devcontainer: boolean;
}

export interface PortForwardInfo {
  id: string;
  connection_key: string;
  target_label: string;
  local_port: number;
  remote_host: string;
  remote_port: number;
}

export interface RemoteConnectionStatus {
  key: string;
  target: RemoteTarget;
  state: "connecting" | "connected" | "disconnected" | "error" | (string & {});
  remote_os?: string | null;
  remote_arch?: string | null;
  server_version?: string | null;
  sandbox_support?: { Ok?: string; Err?: string } | null;
  error?: string | null;
  active_sessions: number;
}

export interface SshAuthPrompt {
  id: string;
  destination: string;
  prompt: string;
  echo: boolean;
}

export interface SshAuthResponse {
  approved: boolean;
  value: string;
}

export type SessionEvent =
  | {
      type: "session/created";
      data: {
        id: string;
        workspace: string;
        provider?: string;
        model: string;
        format: number;
        parent?: string;
        schedule?: string;
        fork?: { session: string; turn: number };
        worktree?: Worktree;
        aside?: string;
        remote?: RemoteTarget | null;
        subagent_persona?: string;
        read_only?: boolean;
      };
    }
  | { type: "subagent/started"; data: { tool_use_id: string; session: string; name: string; agent?: string } }
  | {
      type: "subagent/finished";
      data: {
        tool_use_id: string;
        session: string;
        name: string;
        reason: string;
        summary?: string;
        changed_files?: number;
        branch?: string;
        elapsed_ms?: number;
      };
    }
  | { type: "session/renamed"; data: { title: string } }
  | { type: "session/archived"; data: { archived: boolean } }
  | { type: "model/changed"; data: { model: string; provider?: string } }
  | { type: "effort/changed"; data: { effort: string } }
  | { type: "instructions/loaded"; data: { path: string; content: string } }
  | { type: "skills/listed"; data: { skills: Skill[] } }
  | { type: "turn/start"; data: { turn: number } }
  | { type: "aside/briefed"; data: { brief: string } }
  | { type: "external/session"; data: { backend: string; session_id: string } }
  | { type: "user/message"; data: { text: string; steering: boolean; mode?: Mode; images?: Image[]; files?: Attached[] } }
  | { type: "assistant/message"; data: { content: ContentBlock[]; stop_reason: string | null; model: string; tokens?: Tokens } }
  | { type: "context/compacted"; data: { summary: string; tokens_before: number; focus?: string; kept_from_turn?: number; tokens?: Tokens } }
  | { type: "approval/requested"; data: { tool_use_id: string; tool: string; reason: string; detail: string; grant?: string; expires_at?: string } }
  | { type: "approval/resolved"; data: { tool_use_id: string; decision: Decision; timed_out?: boolean } }
  | { type: "question/asked"; data: { tool_use_id: string; questions: Question[]; expires_at?: string } }
  | { type: "question/answered"; data: { tool_use_id: string; answers?: Reply[]; declined?: boolean; timed_out?: boolean } }
  | { type: "guardian/reviewed"; data: { tool_use_id: string; model: string; allowed: boolean; reason: string; verdict?: string; failed?: boolean; tokens?: Tokens } }
  | { type: "tool/result"; data: { tool_use_id: string; tool: string; content: string; is_error: boolean; meta: ToolMeta | null; images?: Image[] } }
  | { type: "files/restored"; data: { turn: number; restored: string[]; skipped: string[] } }
  | { type: "files/made"; data: { turn: number; files: string[]; snapshots?: Record<string, string>; sizes?: Record<string, number> } }
  | {
      type: "artifact/restored";
      data: { file: string; path: string; version: number; snapshot: string; bytes: number; previous?: string; previous_bytes?: number };
    }
  | { type: "session/handoff"; data: { from_session_id: string; from_title: string; target_role?: string; summary: string; included_files?: string[]; diff_stat?: string } }
  | { type: "workflow/started"; data: { workflow_id: string; name: string; inputs?: Record<string, string>; stages: { id: string; title: string }[] } }
  | { type: "workflow/stage_updated"; data: { stage_id: string; status: WorkflowStageStatus; session_id?: string | null; summary?: string | null; error?: string | null } }
  | { type: "workflow/finished"; data: { outcome: WorkflowOutcome } }
  | { type: "turn/end"; data: { turn: number; reason: string; error: string | null } };

export type Envelope = { seq: number; ts: string } & SessionEvent;

/** A file the user attached to a message, by where it is on disk, with its text when that went with the message. */
export interface Attached {
  path: string;
  bytes: number;
  content?: string;
  /** For a document, what kind it is; its `content` is then the text taken out of it. */
  document?: DocumentKind;
  /** For a document, how many pages, sheets, or slides it has; none for Word. */
  parts?: number;
  /** True when the attached path is a folder rather than a regular file. */
  is_dir?: boolean;
}

/** The kinds of document whose text is taken out to be read: see `crates/odg-core/src/documents.rs`. */
export type DocumentKind = "pdf" | "word" | "excel" | "powerpoint";

/**
 * What a path the user picked to attach turned out to be: a file (`inline` when its text will go with the
 * message; otherwise the 分身 reads it in parts; `document` and `parts` for a document), a picture to send as
 * one, or neither, with why.
 */
export type Picked =
  | { kind: "file"; path: string; name: string; bytes: number; inline: boolean; document?: DocumentKind; parts?: number; is_dir?: boolean }
  | { kind: "image"; name: string; path?: string; animated?: boolean; image: Image }
  | {
      kind: "refused";
      name: string;
      why: "missing" | "directory" | "binary" | "too_large" | "image_too_large" | "doc_unreadable" | "doc_locked" | "doc_no_text" | "doc_old_format";
    };

export interface DiffHunk {
  old_start: number;
  new_start: number;
  lines: { kind: " " | "-" | "+"; text: string }[];
}

/** Presentation data a tool attaches to its result. Each tool fills its own fields. */
/** How the document runtime stands, as the settings show it. */
export interface RuntimeView {
  /** `stale`: its Python is there and some libraries are not, which are installed by themselves. */
  status: { state: "ready"; python: string; version: string } | { state: "stale"; python: string; version: string } | { state: "missing"; outdated: boolean };
  python_version: string;
  download_mb: number;
  libreoffice: string | null;
  supported: boolean;
}

/** A step of setting up the document runtime. */
export type RuntimeProgress =
  | { step: "downloading"; done: number; total: number | null }
  | { step: "unpacking" }
  | { step: "installing" }
  | { step: "checking" }
  | { step: "done" };

export interface ToolMeta {
  path?: string;
  /** The absolute path of the file an edit wrote. */
  file?: string;
  lines?: number;
  shown?: number;
  pattern?: string;
  glob?: string;
  /** How many files or directory entries `find_files` returned. */
  entries?: number;
  /** How many queries `batch_inspect` executed. */
  queries?: number;
  matches?: number;
  /** How many files `search` found in; or, for `deliver_files`, the absolute paths of the files handed over. */
  files?: number | string[];
  /** `search` returned matching file paths instead of matching lines. */
  files_only?: boolean;
  truncated?: boolean;
  /** For `document_runtime`: its interpreter, and LibreOffice's command if there is one; `state` says whether it is set up. */
  python?: string;
  libreoffice?: string | null;
  /** For `generate_image`: who painted it, in what size, from what prompt. */
  painter?: string;
  size?: string;
  prompt?: string;
  created?: boolean;
  added?: number;
  removed?: number;
  hunk?: DiffHunk | null;
  /** All hunks when a single edit touches multiple separated regions. */
  hunks?: DiffHunk[];
  command?: string;
  /** Working directory for `run_command` when it differs from the workspace. */
  cwd?: string;
  exit_code?: number | null;
  /** Whether the command ran in the sandbox: able to write only under the workspace and the temporary directories. */
  sandboxed?: boolean;
  stopped?: string | boolean | null;
  timed_out?: boolean;
  session?: string;
  duration_ms?: number;
  output?: string;
  /** What `web_search` looked for, and how many results came back; with no GLM key, the provider that searched
   *  (`engine`), its model, and what the search's own request cost. */
  query?: string;
  results?: number;
  engine?: string;
  model?: string;
  tokens?: Tokens;
  /** For `code_nav`: what was asked, and of a file's diagnostics how many are errors; `server` is the language server that answered. */
  operation?: string;
  errors?: number;
  /** The address `fetch_url` ended at, its title, and how many characters of text it holds. */
  url?: string;
  title?: string | null;
  characters?: number;
  /** The skill `load_skill` read, or `install_skill` installed: where to, and for whom. */
  skill?: string;
  /** The plugin `install_plugin` installed: its identifier, display name, and version. */
  plugin?: string;
  display_name?: string;
  version?: string | null;
  directory?: string;
  scope?: "project" | "user";
  /** The MCP server `add_mcp_server` added, how it stands, and the tools it offers; for `document_runtime`, whether it is set up. */
  server?: string;
  /** …; for `language_server`, whether the server is on the machine (`system`), downloaded for the app, or `missing`. */
  state?: "ready" | "failed" | "connecting" | "missing" | "system" | "downloaded";
  tools?: string[];
  /** The call went to a tool of an MCP server. */
  mcp?: boolean;
  /** The to-do list `update_todos` recorded. */
  todos?: Todo[];
  /** The id of a background command, like `b1`. */
  job?: string;
  /** `run_command` left the command running and returned. */
  background?: boolean;
  /** A background command is still running. */
  running?: boolean;
  /** The mode or subagent restriction refused the call without asking. */
  refused?: boolean;
  /** Why a refused call was withheld (`read_only`, `subagent`), if not plan mode. */
  refusal?: string;
  /** Set on an edit that can be undone: the fingerprint of what it wrote. */
  after?: string;
  /** Content-addressed snapshot name of the written/painted file in the session's `snapshots/` folder. */
  snapshot?: string;
  /** For `deliver_files`: snapshot names and byte sizes keyed by absolute file path. */
  snapshots?: Record<string, string>;
  sizes?: Record<string, number>;
  /** For `delete_file` and `move_file`, when they can be undone: each file they changed, as undoing needs it. */
  changes?: { file: string; path: string; before: string | null; after: string | null }[];
  /** `delete_file` took the file away; `move_file` moved it, to `to`. */
  deleted?: boolean;
  moved?: boolean;
  to?: string;
  /** For a picture `read_file` showed the model: its type, its size in bytes, and its width and height when known. */
  picture?: string;
  bytes?: number;
  width?: number | null;
  height?: number | null;
  /** For `delegate`: whether SMAT self-managing team mode was enabled. */
  self_managing?: boolean;
  /** For `team_board` / `team_manage`: action metadata. */
  action?: string;
  name?: string;
  branch?: string;
  id?: number;
  count?: number;
  remaining?: number;
  woke_by?: string;
  target?: string;
  released_claims?: number;
  /** The subagents a `delegate` call set off, and why each one's turn ended; `session` is null for one that could not start. */
  agents?: {
    session: string | null;
    name: string;
    reason: string;
    agent?: string;
    provider?: string;
    model?: string;
    branch?: string;
    summary?: string;
    changed_files?: number;
    elapsed_ms?: number;
    resumed?: boolean;
    recruited_by?: string;
    error?: string;
  }[];
}

/** Result of restoring a deliverable to one of its snapshotted versions. */
export interface RestoredArtifact {
  path: string;
  file: string;
  version: number;
  bytes: number;
  backed_up: boolean;
}

/** A language's server for `code_nav`, as the settings page lists it. */
export interface LanguageServerView {
  key: string;
  name: string;
  program: string;
  /** On the `PATH`, downloaded for the app, or nowhere. */
  state: "system" | "downloaded" | "missing";
  location: string | null;
  /** What the app downloads (which may serve in place of `program`), its version and about how many megabytes; null where it cannot download it. */
  download: string | null;
  version: string | null;
  download_mb: number | null;
  /** How the user installs it themselves. */
  install: string;
}

/** A skill as the 分身 is told of it: instructions it can load when a task calls for them. */
export interface Skill {
  name: string;
  description: string;
}

/** A parameterized prompt template from `~/.odg/prompts/*.md`, `<workspace>/.odg/prompts/*.md`, or a plugin's `prompts/*.md`. */
export interface PromptTemplateInfo {
  name: string;
  description: string;
  argument_hint: string | null;
  scope: "user" | "project" | (string & {});
}

/** Result of running an inline `!command` from the composer in the session workspace. */
export interface InlineShellOutput {
  command: string;
  output: string;
  exit_code: number | null;
  timed_out: boolean;
  truncated: boolean;
}

/** GitHub Release update check result for the desktop app. */
export interface UpdateStatus {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  html_url: string;
  notes: string;
  published_at: string | null;
}

/** One item of the 分身's to-do list. */
export interface Todo {
  text: string;
  status: "pending" | "in_progress" | "done";
}

export type Currency = "USD" | "CNY";
export type PriceSource = "custom" | "models_dev" | "builtin";
export type BillingMode = "api" | "subscription" | "local";

/** Per-1M-token rate card resolved by Rust `odg_core::pricing`. */
export interface PriceRate {
  currency: Currency;
  input_per_m: number;
  cached_per_m: number;
  cache_write_per_m: number;
  output_per_m: number;
  source: PriceSource;
}

export interface PriceCatalogEntry {
  key: string;
  provider?: string | null;
  model: string;
  name?: string | null;
  rate: PriceRate;
  overrides?: PriceSource | null;
  context_window?: number | null;
}

export interface PriceCatalogView {
  synced_at?: string | null;
  models_dev_count: number;
  custom_count: number;
  usd_to_cny: number;
  custom: PriceCatalogEntry[];
  effective: PriceCatalogEntry[];
}

/** Per-model accumulated token usage and active rate-limit / quota cooldown. */
export interface ModelUsageEntry {
  provider: string;
  model: string;
  requests: number;
  input_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  output_tokens: number;
  total_cost_usd?: number;
  today_key: string;
  today_requests: number;
  today_input_tokens: number;
  today_cached_tokens: number;
  today_cache_write_tokens?: number;
  today_output_tokens: number;
  today_cost_usd?: number;
  last_used_at?: string | null;
  cooldown_until?: string | null;
  cooldown_reason?: string | null;
}

export interface UsageLedgerEntry {
  ts: string;
  session_id?: string | null;
  provider: string;
  requested_model: string;
  served_model: string;
  billing_mode: BillingMode;
  tokens: Tokens;
  cost?: number | null;
  currency?: Currency | null;
  cost_usd?: number | null;
  price_source?: PriceSource | null;
}

export interface UsageGroupSummary {
  provider: string;
  billing_mode: BillingMode;
  requests: number;
  input_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  api_cost_usd: number;
  api_cost_cny: number;
  api_total_usd_equiv: number;
  subscription_equiv_usd: number;
}

export interface UsageModelSummary {
  provider: string;
  model: string;
  billing_mode: BillingMode;
  requests: number;
  input_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  native_cost: number;
  native_currency?: Currency | null;
  cost_usd_equiv: number;
  last_used_at?: string | null;
}

export interface UsageSessionSummary {
  session_id: string;
  requests: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  api_cost_usd: number;
  subscription_equiv_usd: number;
  last_ts: string;
}

export interface UsageDaySummary {
  day: string;
  requests: number;
  total_tokens: number;
  api_cost_usd: number;
  subscription_equiv_usd: number;
}

export interface UsageLedgerSummary {
  window_days?: number | null;
  total_requests: number;
  total_input_tokens: number;
  total_cached_tokens: number;
  total_cache_write_tokens: number;
  total_output_tokens: number;
  api_cost_usd: number;
  api_cost_cny: number;
  api_total_usd_equiv: number;
  subscription_equiv_usd: number;
  subscription_equiv_cny: number;
  subscription_total_usd_equiv: number;
  by_provider: UsageGroupSummary[];
  by_model: UsageModelSummary[];
  by_session: UsageSessionSummary[];
  by_day: UsageDaySummary[];
  recent: UsageLedgerEntry[];
}

/** One rolling quota window returned by `agy -p /usage --output-format json`. */
export interface QuotaBucket {
  id: string;
  name: string;
  window: string;
  remaining_percent: number;
  reset_time?: string | null;
  description?: string | null;
}

export interface QuotaGroup {
  name: string;
  description?: string | null;
  buckets: QuotaBucket[];
}

export interface AntigravityQuota {
  fetched_at: string;
  groups: QuotaGroup[];
}

/** The Git worktree made for a session that works apart from the folder's own files. */
export interface Worktree {
  /** The folder the user chose; the session is listed under it. */
  origin: string;
  branch: string;
  checkout: string;
}

export interface SessionItem {
  id: string;
  title: string;
  /** Set when the session works in a worktree of its own; its `workspace` is then inside that. */
  worktree: Worktree | null;
  /** Id of the session whose 分身 set this one off as a 子分身; null for one the user started. */
  parent: string | null;
  /** Name of the 功课 (schedule) that started the session and gave it its first message; null otherwise. */
  schedule: string | null;
  /** Set for a fork: the session its conversation was copied from, and the last turn that was copied (0 for none). */
  fork: { session: string; turn: number } | null;
  /** Set for a side conversation (旁聊): the session it is beside. Such a session is not in the list. */
  aside: string | null;
  /** Remote execution target (WSL, SSH-Remote, Docker/Podman container) when the session runs off-host. */
  remote?: RemoteTarget | null;
  /** Source session id when created via explicit cross-session handoff (`WS-3b`). */
  handoff_from?: string | null;
  handoff_from_title?: string | null;
  /** True when soft-archived (hidden from default lists while keeping its event log). */
  archived?: boolean;
  /** Specialized subagent persona name recorded at creation. */
  subagent_persona?: string | null;
  /** True when permanently restricted to read-only inspection. */
  read_only?: boolean;
  /** Compact one-line summary of the latest assistant reply. */
  last_summary?: string | null;
  workspace: string;
  /** Id of the model provider the session runs on now, and the model. */
  provider: string;
  model: string;
  /** How hard the model works for this session, when set for it; null while it follows the settings' default. */
  effort: string | null;
  mode: Mode;
  /** The number of tokens at which the conversation is compacted into a summary. */
  context_limit: number;
  /** The most that limit can be for this session's model. */
  context_ceiling: number;
  /** The Git branch checked out in the workspace; null when it is not a repository. */
  branch: string | null;
  /** Whether the model takes pictures; null when its provider's documentation does not say. */
  vision: boolean | null;
  /** Whether this workspace is trusted to load project-local `AGENTS.md` / `.odg/skills/`. */
  project_trusted?: boolean;
  /** Project-local configuration files withheld until `project_trusted` is granted. */
  untrusted_resources?: string[];
  created_at: string;
  updated_at: string;
  turn_open: boolean;
  awaiting_approval: boolean;
  status: Status;
}

export type SessionView = SessionItem & { events: Envelope[]; abandoned_brief?: string };

/** Enriched summary card for the global Session Board (`WS-3a`). */
export type SessionBoardCard = SessionItem & {
  last_step?: string | null;
  pending_approval?: string | null;
  worktree_dirty?: number | null;
};

/** Snapshot of one descendant subagent's independent Git worktree. */
export interface SubagentWorktreeStatus {
  session_id: string;
  name: string;
  branch: string;
  status: Status;
  ahead_commits: number;
  dirty_files: number;
  changed_files: string[];
  archived: boolean;
}

export interface LandedSubagentEntry {
  session_id: string;
  name: string;
  branch: string;
  commits: number;
  into: string;
}

export interface BatchLandFailure {
  session_id: string;
  name: string;
  branch: string;
  error: string;
}

export interface BatchLandResult {
  landed: LandedSubagentEntry[];
  failed?: BatchLandFailure | null;
}

export type StreamDelta =
  | { type: "text_delta"; index: number; text: string }
  | { type: "thinking_delta"; index: number; text: string }
  | { type: "tool_use_start"; index: number; id: string; name: string }
  | { type: "tool_input_delta"; index: number; partial: string }
  | { type: "block_stop"; index: number }
  | { type: "reset" };

/** When a 功课 is due. Days of the week run from 1, Monday, to 7, Sunday; none means every day. */
export type When = { kind: "once"; at: string } | { kind: "daily"; time: string; days: number[] } | { kind: "every"; minutes: number };

/** A 功课: a task that starts by itself, in a session made for it each time. */
export interface Schedule {
  /** Empty in one that is new; the backend gives it. */
  id: string;
  name: string;
  workspace: string;
  prompt: string;
  when: When;
  mode: Mode;
  /** Whether each session gets a Git worktree of its own. */
  isolated: boolean;
  enabled: boolean;
  /** RFC 3339 time it is next due; absent when it is off or has no time left. */
  next?: string;
  /** How its last start went: the session it started, or why it started none. */
  last?: { at: string; session?: string; error?: string };
}

export type UiEvent =
  | { kind: "log"; session_id: string; envelope: Envelope }
  | { kind: "stream"; session_id: string; delta: StreamDelta }
  | { kind: "status"; session_id: string; status: Status };

export interface Settings {
  /** Provider and model of sessions created from now on. */
  provider: string;
  model: string;
  effort: string;
  /** The mode new sessions start in. */
  mode: Mode;
  /** Conversations are compacted once they hold about this many tokens. */
  context_limit: number;
  /** Which search engine `web_search` asks. */
  search_engine: string;
  /** The image model `generate_image` asks; empty for the first whose provider has a key. */
  painter: string;
  theme: "system" | "light" | "dark";
  ui_style?: "modern" | "talisman";
  light_theme?: "aurora" | "paper" | "pure-white" | "light";
  dark_theme?: "midnight" | "graphite" | "one-dark-pro" | "dark";
  /** Addresses that replace a provider's default, by provider id. */
  base_urls: Record<string, string>;
  /** The names the user gave providers, by provider id; every provider added beside the first of its kind is here. */
  provider_names: Record<string, string>;
  /** Providers switched off in 宗门: kept in the settings list with their keys/CLI, hidden from 心法 menus. */
  disabled_providers: string[];
  /** Whether the commands a 分身 runs are confined to writing under its workspace, where the system can do that. */
  sandbox: boolean;
  /** Directories confined commands may also write under. */
  sandbox_paths: string[];
  /** Context windows the user set by hand, in tokens, by `<provider>/<model>`. */
  context_windows: Record<string, number>;
  /** Compact at four fifths of each model's own context window, whatever `context_limit` says. */
  context_auto: boolean;
  /** In 放手施为, have the 护法, a model, judge the commands the rules cannot pass before 本尊 is asked. */
  guardian: boolean;
  /** The model the 护法 is, by provider id; a provider not listed uses the session's own model. */
  guardian_models: Record<string, string>;
  /** In 放手施为, the seconds a request waits before it is declined by itself; 0 waits for good. */
  approval_timeout: number;
  /** UI & built-in prompt locale: `"zh-CN"` (classic ink), `"zh-plain"` (modern Chinese), or `"en"` (English). */
  locale?: string;
  /** Whether to automatically update/install missing Python document runtime libraries on startup. */
  auto_update_runtime?: boolean;
  /** Hide the main window to the system tray instead of quitting when closed. */
  close_to_tray?: boolean;
  /** Enable cross-session layered Markdown memory (`识海`). */
  memory_enabled?: boolean;
  /** Per-plugin enable/disable state and environment variable overrides. */
  plugins?: Record<string, PluginConfig>;
  /** Configured third-party plugin marketplaces (`灵宝坊`). */
  plugin_sources?: PluginSourceEntry[];
}

export type MemoryScope = "global" | "project";

export interface MemoryProjectSummary {
  hash: string;
  workspace: string;
  chars: number;
  lines: number;
}

export interface MemorySnapshot {
  enabled: boolean;
  global: string;
  project: string;
  project_workspace: string | null;
  projects: MemoryProjectSummary[];
  memory_dir: string;
}

export interface DaemonStatus {
  installed: boolean;
  running: boolean;
  platform: string;
  service_path: string;
  executable: string;
}

export interface ListedModel {
  id: string;
  name: string;
  free?: boolean;
  context_window?: number | null;
}

export type RawListedModel = [string, string, boolean?] | ListedModel;

export interface KeyStatus {
  source: "saved" | "env" | "cli" | "oauth" | "none";
  preview: string | null;
  /** The saved key is in a plain-text file, not in the system's credential manager. */
  plaintext: boolean;
}

export type KimiRegion = "mainland-cn" | "global";

export interface KimiOAuthStart {
  flow_id: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface KimiOAuthPoll {
  authenticated: boolean;
  interval: number;
  ended: string | null;
  provider_id: string | null;
  nickname: string | null;
  plan_name: string | null;
}

export type CliBackend = "antigravity" | "codex" | "claude_code" | "cursor" | "grok" | "opencode";

/** A model provider as the core describes it. Pairs are `[id, display name]` and `[address, what it is]`. */
/** A kind of provider, which providers are added as. */
export interface ProviderKind {
  id: string;
  name: string;
  protocol: "anthropic" | "gemini" | "responses" | "acp" | { chat: string } | { cli: CliBackend };
  base_url: string;
  other_urls: [string, string][];
  key_env: string | null;
  models: [string, string][];
}

/** A provider to choose from: the first of a kind (its id the kind's), or another the user added (`<kind>-<n>`). */
export interface Provider {
  id: string;
  /** The id of its kind. */
  kind: string;
  /** The name the user gave it, or its kind's. */
  name: string;
  protocol: "anthropic" | "gemini" | "responses" | "acp" | { chat: string } | { cli: CliBackend };
  base_url: string;
  other_urls: [string, string][];
  key_env: string | null;
  models: [string, string][];
}

export interface AcpAgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  description: string;
}

export interface AcpAgentStatus extends AcpAgentConfig {
  installed: boolean;
  resolved_path?: string | null;
  builtin: boolean;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  agentInfo?: { name: string; version?: string | null } | null;
  protocolVersion?: unknown;
}

export interface HandoffOptions {
  target_provider?: string | null;
  target_model?: string | null;
  target_mode?: Mode | null;
  target_role?: string | null;
  read_only?: boolean;
  new_worktree?: boolean;
  include_git_diff?: boolean;
  note?: string | null;
  title?: string | null;
}

export interface PreviewProxySession {
  id: string;
  proxy_url: string;
  target_url: string;
  nonce: string;
}

export type WorkflowStageStatus = "pending" | "running" | "waiting_gate" | "passed" | "failed" | "skipped";
export type WorkflowOutcome = "completed" | "aborted";

export interface WorkflowInput {
  key: string;
  label: string;
  required: boolean;
  default?: string | null;
}

export interface WorkflowStage {
  id: string;
  title: string;
  mode: Mode;
  read_only: boolean;
  fresh_session: boolean;
  role?: string | null;
  provider?: string | null;
  model?: string | null;
  prompt: string;
  gate: "auto" | "human_approval";
}

export interface WorkflowDef {
  schema_version: number;
  id: string;
  name: string;
  description: string;
  inputs: WorkflowInput[];
  use_worktree: boolean;
  stages: WorkflowStage[];
  source?: "builtin" | "global" | "project" | { plugin: string } | null;
}

export interface WorkflowStageState {
  id: string;
  title: string;
  status: WorkflowStageStatus;
  session_id?: string | null;
  summary?: string | null;
  error?: string | null;
}

export interface WorkflowState {
  workflow_id: string;
  name: string;
  inputs: Record<string, string>;
  stages: WorkflowStageState[];
  current_stage_index: number;
  outcome?: WorkflowOutcome | null;
}

export interface WorkflowAdvanceResult {
  state: WorkflowState;
  spawned_session_id?: string | null;
}

export type ChannelKind = "telegram" | "feishu" | "webhook";

export interface ChannelConfig {
  id: string;
  name: string;
  kind: ChannelKind;
  enabled: boolean;
  interactive_approval: boolean;
  allowed_senders: string[];
  chat_id?: string | null;
  endpoint_url?: string | null;
}

export interface ChannelStatusView extends ChannelConfig {
  has_secret: boolean;
}

export interface SettingsView {
  settings: Settings;
  keys: Record<string, KeyStatus>;
  providers: Provider[];
  kinds: ProviderKind[];
  efforts: string[];
  home: string;
  /** Command approvals given for good, by workspace path. */
  grants: Record<string, string[]>;
  /** The engines a web search can ask, `[id, what it is]`, and whether a GLM key is saved for searching to work. */
  search_engines: [string, string][];
  search_ready: boolean;
  /** The image models there are, `[id, name, provider]`, and the one in force; null while no provider for one has a key. */
  painters: [string, string, string][];
  painter_ready: string | null;
  /**
   * The context window of the model new 分身 use, and how it is known: the provider said so when asked for its
   * models, its documentation said so when this build was made, or nobody did and a size small enough to be safe is assumed.
   */
  context_window: { tokens: number; source: "set" | "provider" | "documented" | "unknown" };
  /** What confines commands on this system (`Ok`), or why nothing can (`Err`). */
  sandbox_support: { Ok?: string; Err?: string };
  /** The user's own skills, and the directory they are kept in. */
  skills: Skill[];
  skills_directory: string;
  /** The text of the MCP server list, and how each server it names stands. */
  /** The folder kept for conversations (闲谈): a session there is a chat, not work on a project. */
  chat_folder: string;
  mcp_config: string;
  mcp_servers: McpServer[];
  version?: string;
}

/** A skill (秘籍) as the 秘籍 page lists it: one that comes with the app, on or off, or one of the user's own. */
export interface ListedSkill {
  name: string;
  description: string;
  /** Where it is, or would be once switched on. */
  directory: string;
  builtin: boolean;
  /** In the user's skills directory, and so offered to every session. */
  installed: boolean;
  /** One of the app's the user has changed: switching it off would lose that. */
  edited: boolean;
}

export interface SkillsView {
  skills: ListedSkill[];
  /** The user's skills directory. */
  folder: string;
}

export interface PluginConfig {
  enabled?: boolean;
  env?: Record<string, string>;
}

export type PluginScope = "user" | "linked" | "project";

export interface PluginAgentInfo {
  name: string;
  description: string;
  read_only: boolean;
}

export interface PluginMcpServerInfo {
  name: string;
  declared_name: string;
  transport: string;
  target: string;
  disabled_in_bundle: boolean;
  default_env: Record<string, string>;
  state: string;
  error: string | null;
  tools: string[];
}

export interface ListedPlugin {
  name: string;
  display_name: string;
  version: string | null;
  description: string;
  author: string | null;
  repository: string | null;
  directory: string;
  scope: PluginScope;
  enabled: boolean;
  default_enabled: boolean;
  removable: boolean;
  logo_data_url: string | null;
  suggested_prompts: string[];
  user_env: Record<string, string>;
  mcp_servers: PluginMcpServerInfo[];
  skills: Skill[];
  rules: string[];
  agents: PluginAgentInfo[];
  prompts: string[];
  has_hooks: boolean;
}

export interface PreviewMcpServer {
  name: string;
  transport: "stdio" | "http" | string;
  target: string;
  disabled: boolean;
}

export interface PluginUpdateDiff {
  previous_version: string | null;
  next_version: string | null;
  previous_commit_sha: string | null;
  next_commit_sha: string | null;
  added_mcp: PreviewMcpServer[];
  changed_mcp: PreviewMcpServer[];
  removed_mcp: string[];
  added_skills: string[];
  removed_skills: string[];
  added_rules: string[];
  removed_rules: string[];
  added_agents: string[];
  removed_agents: string[];
  hooks_added: boolean;
  hooks_removed: boolean;
}

export interface PluginInstallPreview {
  name: string;
  display_name: string;
  version: string | null;
  description: string;
  source: string;
  subpath: string | null;
  git_ref: string | null;
  resolved_commit_sha: string | null;
  sha_pinned: boolean;
  is_git: boolean;
  already_installed: boolean;
  mcp_servers: PreviewMcpServer[];
  skills: string[];
  rules: string[];
  agents: string[];
  prompts: string[];
  has_hooks: boolean;
  diff: PluginUpdateDiff | null;
}

export interface PluginsView {
  plugins: ListedPlugin[];
  folder: string;
}

export interface PluginSourceEntry {
  id: string;
  name: string;
  url: string;
  branch?: string | null;
  enabled: boolean;
}

export interface MarketplaceSourceStatus {
  id: string;
  name: string;
  url: string;
  branch: string | null;
  enabled: boolean;
  description: string | null;
  plugin_count: number;
  updated_at: string | null;
  last_error: string | null;
}

export interface MarketplacePluginView {
  source_id: string;
  source_name: string;
  spec: string;
  name: string;
  display_name: string;
  version: string | null;
  description: string;
  author: string | null;
  category: string | null;
  homepage: string | null;
  install_source: string;
  subpath: string | null;
  git_ref: string | null;
  commit_sha: string | null;
  mcp_count: number;
  skill_count: number;
  agent_count: number;
  rule_count: number;
  prompt_count: number;
  installed: boolean;
  installed_version: string | null;
  has_update: boolean;
}

export interface MarketplaceView {
  sources: MarketplaceSourceStatus[];
  items: MarketplacePluginView[];
}

/** An MCP server from the user's list and whether it is connected. */
export interface McpServer {
  name: string;
  state: "connecting" | "ready" | "failed";
  error: string | null;
  /** The names of the tools it offers. */
  tools: string[];
}

/** One entry in a workspace directory listing (`crates/odg-core/src/explorer.rs`). */
export interface TreeEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink";
  expandable: boolean;
  size: number | null;
  modified_ms: number | null;
  ignored: boolean;
}

/** One matching file returned by fuzzy workspace file search. */
export interface FoundFile {
  name: string;
  path: string;
  dir: string;
}

/** Read-only view of a workspace file for the center workbench viewer. */
export type FileView =
  | {
      kind: "text";
      path: string;
      name: string;
      language: string | null;
      content: string;
      lines: number;
      size: number;
      modified_ms: number | null;
      eol: "LF" | "CRLF";
      svg_data: string | null;
    }
  | {
      kind: "image";
      path: string;
      name: string;
      media_type: string;
      data: string;
      size: number;
      modified_ms: number | null;
    }
  | {
      kind: "document";
      path: string;
      name: string;
      doc_kind: DocumentKind;
      parts: number | null;
      content: string;
      size: number;
      modified_ms: number | null;
    }
  | {
      kind: "binary";
      path: string;
      name: string;
      size: number;
      modified_ms: number | null;
      reason: "binary" | "too_large";
    };

export type DiffStage = "unstaged" | "staged" | "commit";

export interface GitFile {
  path: string;
  orig_path: string | null;
  status: string;
  unrepresentable_path?: boolean;
}

export interface GitRepoInfo {
  path: string;
  name: string;
  branch: string | null;
  dirty: number;
}

export interface GitStatus {
  is_repo: boolean;
  active_repo: string | null;
  repos: GitRepoInfo[];
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  merge_head?: boolean;
  rebase_head?: boolean;
  conflicts: GitFile[];
  staged: GitFile[];
  unstaged: GitFile[];
  untracked: GitFile[];
  untracked_truncated?: boolean;
}

export interface RichDiffLine {
  kind: "+" | "-" | " ";
  old_line: number | null;
  new_line: number | null;
  text: string;
}

export interface RichDiffHunk {
  header: string;
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
  lines: RichDiffLine[];
}

export interface GitDiffView {
  path: string;
  name: string;
  language: string | null;
  stage: DiffStage;
  commit: string | null;
  binary: boolean;
  added: number;
  removed: number;
  hunks: RichDiffHunk[];
}

export interface HunkSelection {
  path: string;
  hunk_index: number;
  line_indices?: number[] | null;
  expected_header?: string | null;
}

export interface GitBranch {
  name: string;
  current: boolean;
  remote: boolean;
  upstream: string | null;
  locked_elsewhere: boolean;
}

export interface GitCommitItem {
  hash: string;
  short_hash: string;
  parents?: string[];
  author: string;
  timestamp: number;
  refs: string;
  subject: string;
}

export interface GitCommitResult {
  hash: string;
  branch: string | null;
}

export interface GitPrDefaults {
  branch: string;
  base: string;
  title: string;
  body: string;
  has_gh: boolean;
}

export interface GitPrResult {
  url: string;
  branch: string;
}

export interface PtyInfo {
  id: string;
  session_id: string;
  title: string;
  shell: string;
  cwd: string;
  exited: number | null;
  backlog: string;
  backlog_end_offset?: number;
}

export interface PtyOutputPayload {
  id: string;
  session_id: string;
  data: string;
  start_offset?: number;
  end_offset?: number;
}

export interface PtyExitPayload {
  id: string;
  session_id: string;
  exit_code: number | null;
}

export interface WorkspaceChangedPayload {
  workspace: string;
  git: boolean;
}

export interface JobSnapshot {
  id: string;
  command: string;
  pid: number | null;
  started_at: number;
  running: boolean;
  stopped: boolean;
  exit_code: number | null;
  output_bytes: number;
}

export interface JobLogView {
  job: JobSnapshot;
  output: string;
}

