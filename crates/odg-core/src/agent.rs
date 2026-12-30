//! The agent loop for one session.
//!
//! A turn starts with a user message and runs steps until the model stops
//! calling tools. A step is one model request plus the tools it calls. Every
//! durable fact is appended to the session log before anything depends on it,
//! and each model request is derived from the log alone.

mod actions;
mod prompts;
mod team;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::events::{Attached, Decision, Envelope, Event, Image, Reply};
use crate::grants::GrantStore;
use crate::llm::{Llm, LlmError, LlmRequest, StreamDelta};
use crate::mcp::McpHub;
use crate::policy::{self, Mode, Verdict};
use crate::providers;
use crate::session::{
    SessionLog, SessionStore, SessionSummary, context_estimate, derive_messages, instructions, read_instructions,
    skills, summarize, unanswered_tool_uses,
};
use crate::sync_ext::MutexExt;
use crate::tools::{self, ToolContext, ToolOutput};
use crate::undo;

use prompts::same_folder;
#[cfg(test)]
use prompts::verdict;
pub use prompts::{GUARDIAN, Origin, SUMMARIZE, system_prompt};

/// A turn that needs more model requests than this is stopped: it is looping.
const MAX_STEPS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Idle,
    Running,
    WaitingApproval,
}

/// What a client observes. `Log` events are durable and arrive in log order;
/// `Stream` fragments are transient and belong to the message being generated.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
// Nearly every event sent is a log event, so a smaller enum with the envelope boxed would save nothing.
#[allow(clippy::large_enum_variant)]
pub enum UiEvent {
    Log { session_id: String, envelope: Envelope },
    Stream { session_id: String, delta: StreamDelta },
    Status { session_id: String, status: Status },
}

/// Settings read at the start of every model request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tuning {
    /// How hard the model works, unless the session was set to work otherwise.
    pub effort: String,
    /// The conversation is compacted once it holds about this many tokens.
    pub context_limit: u64,
    /// How many tokens the model's context window holds. A conversation
    /// close to it is summarized from a shortened transcript, since asking
    /// for the summary would not fit either.
    pub context_window: u64,
    /// In auto mode, the model that judges a command the rules cannot pass before the user is asked;
    /// `None` asks the user straight away.
    pub guardian: Option<String>,
    /// In auto mode, how long a request for approval waits for an answer; `None` waits for good.
    pub approval_wait: Option<std::time::Duration>,
}

/// Gives the settings for a request to the provider and model named: the window and limit depend on them.
pub type TuningSource = Arc<dyn Fn(&str, &str) -> Tuning + Send + Sync>;

/// What a session shares with every other session of the app.
#[derive(Clone)]
pub struct Services {
    /// Approvals given for good.
    pub grants: Arc<GrantStore>,
    /// The MCP servers whose tools join the built-in ones.
    pub mcp: Option<Arc<McpHub>>,
    /// The user's own skills directory; the workspace's `.odg/skills` is added to it.
    pub skills: Option<PathBuf>,
    /// Where a web search goes, asked at every request so that saving a key switches searching on.
    pub search: Option<crate::web::SearchSource>,
    /// Whether commands are confined, asked at every command; `None` means never. See [`crate::sandbox`].
    pub sandbox: Option<crate::sandbox::SandboxSource>,
    /// The folder kept for conversations (闲谈): a session there is told it is one, not work on a project.
    pub chat: Option<PathBuf>,
    /// Where the document runtime is kept; see [`crate::runtime`]. `None` means it is not offered.
    pub runtime: Option<PathBuf>,
    /// Where `generate_image` paints, asked at every request so that saving a key switches painting on.
    pub painter: Option<crate::imagegen::ImageSource>,
    /// The language servers `code_nav` asks, shared by every session. `None` means code is not navigated.
    pub lsp: Option<Arc<crate::lsp::LspHub>>,
    /// Per-model usage & cooldown store; `None` disables usage recording (e.g. in isolated tests).
    pub model_usage: Option<crate::model_usage::ModelUsageStore>,
}

struct State {
    status: Status,
    cancel: CancellationToken,
    /// True when the active turn was interrupted by `deliver_queued` (立即传音) rather than user stop (`cancel`).
    steered: bool,
    /// Messages sent while a turn runs, each with what was attached; they join the conversation at the next step.
    inbox: VecDeque<Said>,
    approvals: HashMap<String, oneshot::Sender<(Decision, Option<String>)>>,
    /// Questions `ask_user` waits on the user's answers to; `None` when the user would rather the agent decided.
    questions: HashMap<String, oneshot::Sender<Option<Vec<Reply>>>>,
    /// Grants the user allowed for the rest of this run of the app.
    grants: HashSet<String>,
    /// What runs without asking; read at every tool call, so a switch applies to the next one.
    mode: Mode,
}

/// A message as it is sent: its words, its pictures, its attached files.
type Said = (String, Vec<Image>, Vec<Attached>);

/// Gives a side conversation the briefing on the session it is beside, as that session stands now; `None` when
/// there is nothing to tell. See [`crate::aside`].
pub type BriefSource = Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// Fetches the human user's messages from the root session that spawned a subagent.
pub(super) type RootUserMessages = Arc<dyn Fn() -> Vec<String> + Send + Sync>;

/// A background subagent launched via `delegate(background: true)` awaiting explicit collection.
struct BgSubagent<L: Llm> {
    tool_use_id: String,
    name: String,
    agent: Option<String>,
    resumed: bool,
    started_at: std::time::Instant,
    child: Session<L>,
    team_hub: Option<Arc<team::TeamHub>>,
}

struct Inner<L: Llm> {
    id: String,
    /// The session whose agent set this one off as a subagent.
    parent: Option<String>,
    /// For a subagent: reads the root session's human `UserMessage` texts without holding this session's locks.
    root_user_messages: Option<RootUserMessages>,
    /// The session this one is a side conversation (旁聊) beside; such a session is read-only.
    aside: Option<String>,
    /// Where a side conversation's briefings come from, set by whoever opened it.
    brief: Mutex<Option<BriefSource>>,
    /// The subagents this session's agent has set off since the app started, by session id.
    children: Mutex<HashMap<String, Session<L>>>,
    /// Background subagents started via `delegate(background: true)` not yet collected by `await_subagents`.
    bg_subagents: Mutex<Vec<BgSubagent<L>>>,
    team: Mutex<Option<Arc<team::Member>>>,
    /// Where this session's log is kept, and its subagents' logs are created.
    store: SessionStore,
    /// What a subagent is given to share, as this session was.
    services: Services,
    /// The status as last told to the client, for whoever waits for the session to go idle.
    watch: tokio::sync::watch::Sender<Status>,
    workspace: PathBuf,
    /// The folder approvals given for good are kept under: the workspace, or for
    /// a session in a worktree the folder it stands for, so they hold there too.
    granted_in: PathBuf,
    /// The worktree the workspace is in, which a subagent works in too.
    worktree: Option<crate::events::Worktree>,
    /// Remote execution target recorded on this session's header, inherited by subagents.
    remote: Option<crate::remote::RemoteTarget>,
    /// Federated bridge back to the desktop host (`web_search`, `generate_image`, `memory`, Host MCP).
    host_bridge: Mutex<Option<Arc<dyn crate::remote::HostToolBridge>>>,
    /// Additional user skills directory synced from the desktop host (`~/.odg/host-sync/skills`).
    extra_user_skills: Mutex<Option<PathBuf>>,
    /// Where `edit_file` saves what files held, beside the log.
    snapshots: PathBuf,
    /// Commands left running in the background.
    jobs: Arc<crate::jobs::Jobs>,
    /// Approvals given for good, shared by every session.
    kept: Arc<GrantStore>,
    /// The MCP servers whose tools join the built-in ones; shared by every session.
    mcp: Option<Arc<McpHub>>,
    /// The user's global skills directory (`~/.odg/skills`). Workspace `.odg/skills` is appended only when trusted.
    user_skills: Option<PathBuf>,
    search: Option<crate::web::SearchSource>,
    sandbox: Option<crate::sandbox::SandboxSource>,
    /// Where the document runtime is kept; `None` means it is not offered.
    documents: Option<PathBuf>,
    /// Where a picture is painted, asked at every request so that saving a key switches painting on.
    painter: Option<crate::imagegen::ImageSource>,
    /// The language servers `code_nav` asks; shared by every session.
    lsp: Option<Arc<crate::lsp::LspHub>>,
    /// Source returning `~/.odg/memory` while cross-session memory is enabled.
    memory: Mutex<Option<crate::memory::MemorySource>>,
    /// Cached `<user-memory>` prompt text, refreshed on session setup and after `save_memory` / `delete_memory`
    /// so the system prompt prefix remains stable for prompt caching across turns.
    cached_memory_prompt: Mutex<Option<String>>,
    /// Source returning `$ODG_HOME` and user `Settings.plugins` overrides.
    plugins: Mutex<Option<crate::plugins::PluginSource>>,
    /// Callback persisting `enabled = Some(true)` when `install_plugin` installs a bundle with `disabled: true`.
    plugin_enabler: Mutex<Option<crate::plugins::PluginEnabler>>,
    /// Cached `<plugin-rules>` + `<subagents>` prompt text, refreshed at session setup, turn start, and `install_plugin`.
    cached_plugins_prompt: Mutex<Option<String>>,
    /// Specialized subagent persona loaded when spawned via `delegate` with `agent: "<name>"`.
    persona: Option<crate::plugins::SubagentPersona>,
    /// Minimal Git subdirectories (`worktrees/<name>`, `objects`, `refs`, `logs`) and common `.git`
    /// directory for this workspace, found when a command is first confined.
    git_sandbox_dirs: std::sync::OnceLock<(Vec<PathBuf>, Option<PathBuf>)>,
    /// The session works in the folder kept for conversations.
    chatting: bool,
    /// When true (set on `delegate` tasks with `read_only: true`), file edits, image generation,
    /// external MCP tool calls, and mutating commands are withheld and refused even in Bypass mode.
    read_only: bool,
    /// The provider and model requests go to; the user can move the session to another of either.
    provider: Mutex<String>,
    model: Mutex<String>,
    /// How hard the model works, when the user set it for this session; else the settings' default.
    effort: Mutex<Option<String>>,
    llm: Arc<L>,
    tuning: TuningSource,
    log: Mutex<SessionLog>,
    state: Mutex<State>,
    events: UnboundedSender<UiEvent>,
    runtime: tokio::runtime::Handle,
}

/// What restoring a deliverable version did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoredArtifact {
    /// Display path relative to the workspace.
    pub path: String,
    /// Absolute path restored in the workspace.
    pub file: String,
    /// 1-based version number restored to.
    pub version: u32,
    /// Size in bytes written back.
    pub bytes: u64,
    /// Whether the live file held unrecorded edits that were snapshotted before overwriting.
    pub backed_up: bool,
}

/// RAII guard that resets a session's state to [`Status::Idle`], clears pending user prompts, and
/// broadcasts `watch` + `UiEvent::Status` if an async turn or manual compaction unwinds from a panic
/// or is dropped before finishing cleanly.
struct TurnStatusGuard<'a, L: Llm> {
    inner: &'a Inner<L>,
    armed: bool,
}

impl<'a, L: Llm> TurnStatusGuard<'a, L> {
    fn new(inner: &'a Inner<L>) -> Self {
        Self { inner, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl<L: Llm> Drop for TurnStatusGuard<'_, L> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        // Repair any open turn and unanswered `tool_use` blocks left behind by a panic unwind
        // so the next in-process `send()` never submits a dangling `tool_use` to the provider.
        if let Ok(appended) = self.inner.log.lock_unpoisoned().repair_tail() {
            for envelope in appended {
                self.inner.emit(UiEvent::Log {
                    session_id: self.inner.id.clone(),
                    envelope,
                });
            }
        }
        {
            let mut state = self.inner.state.lock_unpoisoned();
            state.approvals.clear();
            state.questions.clear();
            state.status = Status::Idle;
        }
        if let Some(member) = self.inner.team.lock_unpoisoned().take() {
            member.depart();
        }
        self.inner.emit_status(Status::Idle);
    }
}

/// A live session: the log plus the agent that appends to it.
pub struct Session<L: Llm> {
    inner: Arc<Inner<L>>,
}

impl<L: Llm> Clone for Session<L> {
    fn clone(&self) -> Self {
        Self {
            inner: self.inner.clone(),
        }
    }
}

/// List project-local agent configuration, skill, prompt, MCP, and external CLI hook files
/// (`AGENTS.md`, `CLAUDE.md`, `.odg/skills/`, `.odg/prompts/`, `.claude`, `.mcp.json`, `.cursor`,
/// `.cursorrules`, `.codex`, `.gemini`, `.agent`, `.agents`, `.opencode`, `opencode.json`, `.grok`)
/// present inside `workspace`, so the UI or CLI can prompt the user before trusting a newly opened repository.
pub fn untrusted_project_resources(workspace: &std::path::Path) -> Vec<String> {
    let mut found = Vec::new();
    if let Some((name, _)) = read_instructions(workspace) {
        found.push(name);
    }
    let proj_skills = workspace.join(".odg").join("skills");
    let skill_count = crate::skills::discover(&[proj_skills]).len();
    if skill_count > 0 {
        found.push(format!(".odg/skills（{skill_count} 部秘籍）"));
    }
    let proj_prompts = workspace.join(".odg").join("prompts");
    if let Ok(entries) = std::fs::read_dir(&proj_prompts) {
        let count = entries
            .flatten()
            .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("md"))
            .count();
        if count > 0 {
            found.push(format!(".odg/prompts（{count} 个模板）"));
        }
    }
    for plugin_cfg in crate::plugins::detect_untrusted_workspace_plugins(workspace) {
        if !found.contains(&plugin_cfg) {
            found.push(plugin_cfg);
        }
    }
    for cli_cfg in crate::cli_agents::detect_untrusted_cli_configs(workspace) {
        if !found.contains(&cli_cfg) {
            found.push(cli_cfg);
        }
    }
    found
}

impl<L: Llm> Session<L> {
    /// Wrap a stored log. A turn that a crash left open is closed first. The
    /// session resumes the mode of its last message.
    pub fn new(
        log: SessionLog,
        llm: Arc<L>,
        tuning: TuningSource,
        services: Services,
        events: UnboundedSender<UiEvent>,
        runtime: tokio::runtime::Handle,
    ) -> std::io::Result<Self> {
        Self::new_with_read_only(log, llm, tuning, services, events, runtime, false, None, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn new_with_read_only(
        mut log: SessionLog,
        llm: Arc<L>,
        tuning: TuningSource,
        services: Services,
        events: UnboundedSender<UiEvent>,
        runtime: tokio::runtime::Handle,
        read_only: bool,
        root_user_messages: Option<RootUserMessages>,
        persona: Option<crate::plugins::SubagentPersona>,
    ) -> std::io::Result<Self> {
        log.repair_tail()?;
        let (workspace, provider, model) = log.header();
        let worktree = crate::session::worktree(log.events()).cloned();
        let mode = match summarize(log.events()).mode {
            Mode::Bypass if worktree.is_none() => Mode::Auto,
            other => other,
        };
        let snapshots = log.path().with_file_name("snapshots");
        let parent = crate::session::parent(log.events()).map(str::to_string);
        let aside = crate::session::aside(log.events()).map(str::to_string);
        // A side conversation only looks: the main agent is at work on the same files.
        let read_only = read_only || aside.is_some();
        let remote = crate::session::remote(log.events()).cloned();
        let granted_in = worktree
            .as_ref()
            .map_or_else(|| workspace.clone(), |worktree| PathBuf::from(&worktree.origin));
        let store = SessionStore::of(&log);
        let Services {
            grants: kept,
            mcp,
            skills: user_skills,
            search,
            sandbox,
            chat,
            runtime: documents,
            painter,
            lsp,
            model_usage: _,
        } = services.clone();
        let chatting = chat.is_some_and(|folder| same_folder(&folder, &workspace));
        Ok(Self {
            inner: Arc::new(Inner {
                id: log.id().to_string(),
                parent,
                root_user_messages,
                aside,
                brief: Mutex::new(None),
                children: Mutex::default(),
                bg_subagents: Mutex::default(),
                team: Mutex::default(),
                store,
                services,
                watch: tokio::sync::watch::Sender::new(Status::Idle),
                workspace,
                granted_in,
                worktree,
                remote,
                host_bridge: Mutex::new(None),
                extra_user_skills: Mutex::new(None),
                snapshots,
                jobs: Arc::default(),
                kept,
                mcp,
                user_skills,
                search,
                sandbox,
                documents,
                painter,
                lsp,
                memory: Mutex::new(None),
                cached_memory_prompt: Mutex::new(None),
                plugins: Mutex::new(None),
                plugin_enabler: Mutex::new(None),
                cached_plugins_prompt: Mutex::new(None),
                persona,
                git_sandbox_dirs: std::sync::OnceLock::new(),
                chatting,
                read_only,
                provider: Mutex::new(provider),
                model: Mutex::new(model),
                effort: Mutex::new(crate::session::effort(log.events())),
                llm,
                tuning,
                log: Mutex::new(log),
                state: Mutex::new(State {
                    status: Status::Idle,
                    cancel: CancellationToken::new(),
                    steered: false,
                    inbox: VecDeque::new(),
                    approvals: HashMap::new(),
                    questions: HashMap::new(),
                    grants: HashSet::new(),
                    mode,
                }),
                events,
                runtime,
            }),
        })
    }

    pub fn id(&self) -> &str {
        &self.inner.id
    }

    pub fn status(&self) -> Status {
        self.inner.state.lock_unpoisoned().status
    }

    /// Id of the session whose agent set this one off as a subagent.
    pub fn parent(&self) -> Option<&str> {
        self.inner.parent.as_deref()
    }

    /// Id of the session this one is a side conversation beside, when it is one.
    pub fn aside(&self) -> Option<&str> {
        self.inner.aside.as_deref()
    }

    /// Attach a cross-session memory source (`~/.odg/memory` when enabled) and load the initial prompt snapshot.
    pub fn set_memory_source(&self, source: crate::memory::MemorySource) {
        *self.inner.memory.lock_unpoisoned() = Some(source);
        self.inner.refresh_memory_prompt();
    }

    /// Attach a plugin state source (`$ODG_HOME` + `Settings.plugins`) and load the initial plugin rules/subagents snapshot.
    pub fn set_plugin_source(&self, source: crate::plugins::PluginSource) {
        *self.inner.plugins.lock_unpoisoned() = Some(source);
        self.inner.refresh_plugins_prompt();
    }

    /// Attach a callback persisting `enabled = Some(true)` when `install_plugin` installs a bundle whose manifest sets `disabled: true`.
    pub fn set_plugin_enabler(&self, enabler: crate::plugins::PluginEnabler) {
        *self.inner.plugin_enabler.lock_unpoisoned() = Some(enabler);
    }

    /// Attach a federated host tool bridge (`web_search`, `generate_image`, `memory`, Host MCP) for `odg serve`.
    pub fn set_host_bridge(&self, bridge: Arc<dyn crate::remote::HostToolBridge>) {
        *self.inner.host_bridge.lock_unpoisoned() = Some(bridge);
    }

    /// Directly set the `<user-memory>` prompt snippet pushed from the desktop host.
    pub fn set_memory_prompt_override(&self, prompt: Option<String>) {
        *self.inner.cached_memory_prompt.lock_unpoisoned() = prompt;
    }

    /// Attach an extra user skills directory synced from the desktop host.
    pub fn set_extra_user_skills(&self, dir: Option<PathBuf>) {
        *self.inner.extra_user_skills.lock_unpoisoned() = dir;
    }

    /// Remote execution target recorded on this session's header, if any.
    pub fn remote(&self) -> Option<&crate::remote::RemoteTarget> {
        self.inner.remote.as_ref()
    }

    /// Whether this session's workspace is trusted to load project-local instructions (`AGENTS.md` / `CLAUDE.md`)
    /// and `.odg/skills/`. The dedicated chat folder is always trusted.
    pub fn is_project_trusted(&self) -> bool {
        self.inner.is_project_trusted()
    }

    /// Project-local configuration files present in this workspace when it is NOT yet trusted.
    pub fn untrusted_project_resources(&self) -> Vec<String> {
        if self.inner.is_project_trusted() {
            Vec::new()
        } else {
            untrusted_project_resources(&self.inner.workspace)
        }
    }

    /// Grant or revoke project trust for this workspace in `~/.odg/grants.json`.
    pub fn set_project_trust(&self, trusted: bool) -> Result<(), String> {
        self.inner
            .kept
            .set_trusted_workspace(&self.inner.granted_in, trusted)
            .map_err(|e| e.to_string())
    }

    /// Where this side conversation's briefings on the session it is beside come from. Each message the user
    /// sends is preceded in the log by the briefing then, unless it is the same as the one logged last.
    pub fn set_brief_source(&self, source: BriefSource) {
        *self.inner.brief.lock_unpoisoned() = Some(source);
    }

    /// The subagents this session's agent has set off since the app started.
    /// Each is a session of its own, to be shown, messaged, and stopped like any other.
    pub fn children(&self) -> Vec<Session<L>> {
        self.inner.children.lock_unpoisoned().values().cloned().collect()
    }

    /// The isolated Git worktree this session works in, if any, without locking or folding the log.
    pub fn worktree(&self) -> Option<&crate::events::Worktree> {
        self.inner.worktree.as_ref()
    }

    /// Whether both this session and all of its spawned subagents are currently [`Status::Idle`].
    pub fn is_idle_tree(&self) -> bool {
        self.status() == Status::Idle && self.children().iter().all(Session::is_idle_tree)
    }

    /// The subagent with this session id, if this session's agent set it off.
    pub fn child(&self, id: &str) -> Option<Session<L>> {
        self.children()
            .into_iter()
            .find_map(|child| if child.id() == id { Some(child) } else { child.child(id) })
    }

    /// Detach a deleted child so future lookups cannot reopen its stale log.
    pub fn forget_child(&self, id: &str) {
        self.inner.children.lock_unpoisoned().remove(id);
    }

    /// Returns once no turn is running: at once when none is.
    pub async fn wait_idle(&self) {
        // The sender lives as long as the session, so this cannot fail.
        let _ = self
            .inner
            .watch
            .subscribe()
            .wait_for(|status| *status == Status::Idle)
            .await;
    }

    /// Every event logged so far.
    pub fn snapshot(&self) -> Vec<Envelope> {
        self.inner.log.lock_unpoisoned().events().to_vec()
    }

    /// The log's summary, with the mode as it is now rather than as the last message recorded it.
    pub fn summary(&self) -> SessionSummary {
        let summary = summarize(self.inner.log.lock_unpoisoned().events());
        SessionSummary {
            mode: self.mode(),
            ..summary
        }
    }

    pub fn mode(&self) -> Mode {
        self.inner.mode()
    }

    /// Move the session to another model, of its provider or of another.
    /// Only between turns: a turn runs on the model it started with. Within
    /// a provider the conversation carries over as it is; to another, what
    /// earlier providers answered goes in a form it takes (see [`crate::session::derive_messages`]).
    pub fn set_model(&self, provider: &str, model: &str) -> Result<(), String> {
        let (provider, model) = (provider.trim(), model.trim());
        if model.is_empty() {
            return Err("name a model".to_string());
        }
        if providers::provider(provider).is_none() && !crate::acp::is_acp_provider(provider) {
            return Err(format!("there is no provider `{provider}`"));
        }
        // Held to the end: a turn cannot start between the check and the change.
        let state = self.inner.state.lock_unpoisoned();
        if state.status != Status::Idle {
            return Err("the agent is working; stop it or wait before changing the model".to_string());
        }
        let moved = *self.inner.provider.lock_unpoisoned() != provider;
        if moved || *self.inner.model.lock_unpoisoned() != model {
            self.inner.append(Event::ModelChanged {
                model: model.to_string(),
                provider: moved.then(|| provider.to_string()),
            })?;
            *self.inner.provider.lock_unpoisoned() = provider.to_string();
            *self.inner.model.lock_unpoisoned() = model.to_string();
        }
        drop(state);
        Ok(())
    }

    /// Set how hard the model works on this session's requests, from the next one on, in place of the settings' default.
    pub fn set_effort(&self, effort: &str) -> Result<(), String> {
        if !crate::settings::EFFORTS.contains(&effort) {
            return Err(format!(
                "`{effort}` is not one of {}",
                crate::settings::EFFORTS.join(", ")
            ));
        }
        if self.inner.effort.lock_unpoisoned().as_deref() != Some(effort) {
            self.inner.append(Event::EffortChanged {
                effort: effort.to_string(),
            })?;
            *self.inner.effort.lock_unpoisoned() = Some(effort.to_string());
        }
        Ok(())
    }

    /// Name the session. An empty name gives it its first message back as title.
    pub fn rename(&self, title: &str) -> Result<(), String> {
        let title: String = title
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(80)
            .collect();
        self.inner.append(Event::SessionRenamed { title })
    }

    /// Soft-archive or restore this session without deleting its event log.
    pub fn set_archived(&self, archived: bool) -> Result<(), String> {
        let already = crate::session::is_archived(self.inner.log.lock_unpoisoned().events());
        if already != archived {
            self.inner.append(Event::SessionArchived { archived })?;
        }
        Ok(())
    }

    /// Generate and persist a short AI title after the first turn if the session is still unnamed.
    pub async fn auto_title(&self) -> Result<Option<String>, String> {
        self.inner.auto_title().await
    }

    /// Switch modes. The next tool call is decided by the new mode, and the
    /// next message records it, which is when the model learns of plan mode.
    ///
    /// [`Mode::Bypass`] is strictly bound to isolated Git worktree sessions and
    /// rejected on plain workspace or side-conversation sessions.
    pub fn set_mode(&self, mode: Mode) -> Result<(), String> {
        if mode == Mode::Bypass && (self.inner.worktree.is_none() || self.inner.aside.is_some()) {
            return Err("Bypass mode requires an isolated Git worktree session.".to_string());
        }
        self.inner.state.lock_unpoisoned().mode = mode;
        Ok(())
    }

    /// Give the agent a message. When idle it starts a turn; during a turn the
    /// message is queued and joins at the next step without interrupting the
    /// current one. Returns true when it was queued.
    pub fn send(&self, text: String) -> bool {
        self.send_with(text, Vec::new(), Vec::new())
    }

    /// [`Session::send`] with pictures and files attached to the message. The
    /// caller has checked the pictures with [`crate::events::check_images`],
    /// and read each file with [`crate::events::attach`].
    pub fn send_with(&self, text: String, images: Vec<Image>, files: Vec<Attached>) -> bool {
        let mut state = self.inner.state.lock_unpoisoned();
        if state.status != Status::Idle {
            state.inbox.push_back((text, images, files));
            return true;
        }
        state.status = Status::Running;
        state.cancel = CancellationToken::new();
        let cancel = state.cancel.clone();
        drop(state);
        self.inner.emit_status(Status::Running);
        let inner = self.inner.clone();
        self.inner
            .runtime
            .spawn(async move { inner.run_turns((text, images, files), cancel).await });
        false
    }

    /// Answer a pending approval from the desktop UI. Returns false when nothing was waiting for it.
    pub fn resolve_approval(&self, tool_use_id: &str, decision: Decision) -> bool {
        self.resolve_approval_from(tool_use_id, decision, "desktop")
    }

    /// Answer a pending approval with an explicit audit source (`"desktop"`, `"channel:<id>"`, etc.).
    /// Returns false when already resolved or expired.
    pub fn resolve_approval_from(&self, tool_use_id: &str, decision: Decision, source: impl Into<String>) -> bool {
        let sender = self.inner.state.lock_unpoisoned().approvals.remove(tool_use_id);
        sender.is_some_and(|sender| sender.send((decision, Some(source.into()))).is_ok())
    }

    /// Return the currently pending approval tool_use_ids (used by external channels & session board).
    pub fn pending_approval_ids(&self) -> Vec<String> {
        self.inner.state.lock_unpoisoned().approvals.keys().cloned().collect()
    }

    /// Append a workflow lifecycle event directly to this session's durable log and UI stream.
    pub fn record_event(&self, event: Event) -> Result<(), String> {
        self.inner.append(event)
    }

    /// Answer the questions an `ask_user` call is waiting on: a reply to each, in their order, or `None` to
    /// leave it to the agent. Returns false when nothing was waiting for it.
    pub fn answer_questions(&self, tool_use_id: &str, answers: Option<Vec<Reply>>) -> bool {
        let sender = self.inner.state.lock_unpoisoned().questions.remove(tool_use_id);
        sender.is_some_and(|sender| sender.send(answers).is_ok())
    }

    /// Undo the agent's edits made in `turn` and every later one: each file
    /// goes back to what it held before the first of them. Only between
    /// turns, so no edit is in flight. See [`crate::undo`].
    pub fn undo(&self, turn: u64) -> Result<undo::Outcome, String> {
        // Held to the end: a turn cannot start while files are being restored.
        let state = self.inner.state.lock_unpoisoned();
        if state.status != Status::Idle {
            return Err("the agent is working; stop it or wait before undoing".to_string());
        }
        let plan = undo::plan(self.inner.log.lock_unpoisoned().events(), turn);
        if plan.is_empty() {
            return Err(format!("turn {turn} and those after it have no edits to undo"));
        }
        let outcome = undo::apply(&plan, &self.inner.snapshots, &self.inner.workspace);
        self.inner.append(Event::FilesRestored {
            turn,
            restored: outcome.restored.clone(),
            skipped: outcome.skipped.clone(),
        })?;
        drop(state);
        Ok(outcome)
    }

    /// Whether `path` belongs to this session without cloning its event log: attached to a user
    /// message, written/painted/moved/delivered by a successful tool call, read as a picture,
    /// discovered at turn end (`FilesMade`), or restored (`ArtifactRestored`).
    pub fn has_session_file(&self, path: &str) -> bool {
        self.inner
            .log
            .lock_unpoisoned()
            .events()
            .iter()
            .any(|envelope| match &envelope.event {
                Event::UserMessage { files, .. } => files.iter().any(|file| file.path == path),
                Event::ToolResult {
                    tool,
                    is_error: false,
                    meta,
                    ..
                } => match tool.as_str() {
                    "edit_file" | "write_file" | "generate_image" | "move_file" => meta["file"].as_str() == Some(path),
                    "read_file" => meta["picture"].is_string() && meta["file"].as_str() == Some(path),
                    "deliver_files" => meta["files"]
                        .as_array()
                        .is_some_and(|files| files.iter().any(|file| file.as_str() == Some(path))),
                    _ => false,
                },
                Event::FilesMade { files, .. } => files.iter().any(|file| file == path),
                Event::ArtifactRestored { file, .. } => file == path,
                _ => false,
            })
    }

    /// Whether `(path, snapshot)` is a recorded deliverable snapshot of this session.
    pub fn has_artifact_snapshot(&self, path: &str, snapshot: &str) -> bool {
        if !undo::valid_snapshot_name(snapshot) {
            return false;
        }
        self.inner
            .log
            .lock_unpoisoned()
            .events()
            .iter()
            .any(|envelope| match &envelope.event {
                Event::ToolResult {
                    tool,
                    is_error: false,
                    meta,
                    ..
                } => match tool.as_str() {
                    "deliver_files" => {
                        meta["snapshots"]
                            .as_object()
                            .and_then(|map| map.get(path))
                            .and_then(Value::as_str)
                            == Some(snapshot)
                    }
                    "generate_image" | "write_file" | "edit_file" => {
                        meta["file"].as_str() == Some(path) && meta["snapshot"].as_str() == Some(snapshot)
                    }
                    _ => false,
                },
                Event::FilesMade { snapshots, .. } => snapshots.get(path).map(String::as_str) == Some(snapshot),
                Event::ArtifactRestored {
                    file,
                    snapshot: restored,
                    previous,
                    ..
                } => file == path && (restored == snapshot || previous.as_deref() == Some(snapshot)),
                _ => false,
            })
    }

    /// Read the raw bytes of a snapshot belonging to this session (or to an ancestor session when forked).
    pub fn snapshot_bytes(&self, snapshot: &str) -> Result<Vec<u8>, String> {
        if !undo::valid_snapshot_name(snapshot) {
            return Err("invalid snapshot name".to_string());
        }
        match undo::read_snapshot(&self.inner.snapshots, snapshot) {
            Ok(bytes) => return Ok(bytes),
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(format!("cannot read snapshot: {error}"));
            }
            Err(_) => {}
        }
        // Forked sessions reference snapshots kept by the session they were forked from.
        let mut source = {
            let log = self.inner.log.lock_unpoisoned();
            crate::session::forked_from(log.events()).map(|fork| fork.session.clone())
        };
        for _ in 0..16 {
            let Some(id) = source else { break };
            if let Some(dir) = self.inner.store.snapshots_dir(&id) {
                match undo::read_snapshot(&dir, snapshot) {
                    Ok(bytes) => return Ok(bytes),
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                        return Err(format!("cannot read snapshot: {error}"));
                    }
                    Err(_) => {}
                }
            }
            source = self.inner.store.fork_source(&id);
        }
        Err("这个版本的快照文件已经找不到了。".to_string())
    }

    /// Restore a deliverable in the workspace back to one of its snapshotted versions.
    /// If the live file holds unrecorded edits, those edits are snapshotted first so nothing is lost.
    pub fn restore_artifact(&self, path: &str, snapshot: &str, version: u32) -> Result<RestoredArtifact, String> {
        let state = self.inner.state.lock_unpoisoned();
        if state.status != Status::Idle {
            return Err("分身正在运功，先等它停下来再恢复历史版本。".to_string());
        }
        if !self.has_artifact_snapshot(path, snapshot) {
            return Err("这个历史版本不属于当前会话，不能恢复。".to_string());
        }
        let target = PathBuf::from(path);
        if !tools::inside_workspace(&self.inner.workspace, &target)
            || tools::in_git_directory(&self.inner.workspace, &target)
        {
            return Err("只能恢复当前洞府内的交付物（且不能写入 .git 目录）。".to_string());
        }
        let bytes = self.snapshot_bytes(snapshot)?;
        // Snapshot the current live file when it differs from the target and is not already in history.
        let (previous, previous_bytes) =
            match undo::save_file(&self.inner.snapshots, &target, undo::ARTIFACT_SNAPSHOT_BYTES) {
                Ok(Some((live_snap, live_len)))
                    if live_snap != snapshot && !self.has_artifact_snapshot(path, &live_snap) =>
                {
                    (Some(live_snap), Some(live_len))
                }
                _ => (None, None),
            };
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|error| format!("无法创建目录： {error}"))?;
        }
        crate::fsutil::write_atomically(&target, &bytes).map_err(|error| format!("无法恢复文件：{error}"))?;
        let shown = tools::display(&self.inner.workspace, &target);
        let backed_up = previous.is_some();
        self.inner.append(Event::ArtifactRestored {
            file: path.to_string(),
            path: shown.clone(),
            version,
            snapshot: snapshot.to_string(),
            bytes: bytes.len() as u64,
            previous,
            previous_bytes,
        })?;
        drop(state);
        Ok(RestoredArtifact {
            path: shown,
            file: path.to_string(),
            version,
            bytes: bytes.len() as u64,
            backed_up,
        })
    }

    /// Save a historical deliverable version as a sibling copy in the workspace (e.g. `report.v1.docx`),
    /// never overwriting an existing file. Returns the workspace-relative display path of the created copy.
    pub fn save_artifact_copy(&self, path: &str, snapshot: &str, version: u32) -> Result<String, String> {
        if !self.has_artifact_snapshot(path, snapshot) {
            return Err("这个历史版本不属于当前会话，不能另存。".to_string());
        }
        let target = PathBuf::from(path);
        if !tools::inside_workspace(&self.inner.workspace, &target)
            || tools::in_git_directory(&self.inner.workspace, &target)
        {
            return Err("只能将当前洞府内的交付物另存为副本。".to_string());
        }
        let bytes = self.snapshot_bytes(snapshot)?;
        let parent = target.parent().unwrap_or(&self.inner.workspace);
        let stem = target
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "file".to_string());
        let ext = target
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .unwrap_or_default();
        let mut copy = parent.join(format!("{stem}.v{version}{ext}"));
        let mut attempt = 2u32;
        while copy.exists() {
            copy = parent.join(format!("{stem}.v{version}-{attempt}{ext}"));
            attempt += 1;
        }
        if !tools::inside_workspace(&self.inner.workspace, &copy)
            || tools::in_git_directory(&self.inner.workspace, &copy)
        {
            return Err("副本路径超出了当前洞府范围。".to_string());
        }
        std::fs::create_dir_all(parent).map_err(|error| format!("无法创建目录：{error}"))?;
        crate::fsutil::write_atomically(&copy, &bytes).map_err(|error| format!("无法保存副本：{error}"))?;
        Ok(tools::display(&self.inner.workspace, &copy))
    }

    /// The ids and command lines of the background commands still running.
    pub fn running_jobs(&self) -> Vec<(String, String)> {
        self.inner.jobs.running()
    }

    /// Access this session's background command manager.
    pub fn jobs(&self) -> Arc<crate::jobs::Jobs> {
        self.inner.jobs.clone()
    }

    /// End every background command and any running turn now, this session's
    /// and its subagents'. For when the app exits or the session is deleted.
    pub fn kill_jobs(&self) {
        self.cancel();
        self.inner.jobs.kill_all();
        for child in self.children() {
            child.kill_jobs();
        }
    }

    /// Have the model summarize the conversation now, between turns, as it
    /// does by itself once the conversation passes the limit: the next
    /// request starts from the summary. The session counts as working while
    /// it does, so it can be stopped, and a message sent meanwhile opens a
    /// turn once it is done. Returns how many tokens the conversation held.
    pub async fn compact_now(&self) -> Result<u64, String> {
        self.compact_now_with(None).await
    }

    /// Like [`Session::compact_now`], with an optional `focus` instruction telling the model what
    /// details must be preserved in the summary.
    pub async fn compact_now_with(&self, focus: Option<String>) -> Result<u64, String> {
        if crate::acp::is_acp_provider(&self.inner.provider()) {
            return Err("ACP 外部代理自行管理会话上下文，无需手动凝练。".to_string());
        }
        if let Some(providers::Protocol::Cli(kind)) =
            providers::provider(&self.inner.provider()).map(|known| known.protocol)
        {
            return Err(format!(
                "{} 由本机 CLI 自行管理会话上下文，无需手动凝练。",
                kind.display_name()
            ));
        }
        let cancel = {
            let mut state = self.inner.state.lock_unpoisoned();
            if state.status != Status::Idle {
                return Err("the agent is working; stop it or wait before compacting".to_string());
            }
            if !self.inner.compactable() {
                return Err("there is nothing to summarize: the agent has said nothing since the conversation began or was last summarized".to_string());
            }
            state.status = Status::Running;
            state.cancel = CancellationToken::new();
            state.cancel.clone()
        };
        self.inner.emit_status(Status::Running);
        let mut turn_guard = TurnStatusGuard::new(&self.inner);
        let tuning = self.inner.tuning();
        let estimate = context_estimate(self.inner.log.lock_unpoisoned().events());
        // Near the window, the conversation itself would not fit beside the question: summarize a transcript of it.
        let near_window = estimate >= tuning.context_window / 10 * 9;
        let outcome = self
            .inner
            .compact(&tuning, estimate, near_window, focus.as_deref(), &cancel)
            .await;
        // What was sent meanwhile is answered now; otherwise the session is idle again.
        let next = {
            let mut state = self.inner.state.lock_unpoisoned();
            let next = state.inbox.pop_front();
            if next.is_none() {
                state.status = Status::Idle;
            } else {
                state.cancel = CancellationToken::new();
            }
            next.map(|message| (message, state.cancel.clone()))
        };
        turn_guard.disarm();
        match next {
            Some((message, cancel)) => {
                let inner = self.inner.clone();
                self.inner
                    .runtime
                    .spawn(async move { inner.run_turns(message, cancel).await });
            }
            None => self.inner.emit_status(Status::Idle),
        }
        match outcome {
            Ok(()) => Ok(estimate),
            Err(LlmError::Cancelled) => {
                Err("stopped before the summary was written; the conversation is as it was".to_string())
            }
            Err(error) => Err(format!(
                "the conversation could not be summarized, and is as it was: {error}"
            )),
        }
    }

    /// Stop the running turn. The turn ends as `cancelled` once the current operation returns.
    pub fn cancel(&self) {
        let mut state = self.inner.state.lock_unpoisoned();
        state.steered = false;
        state.cancel.cancel();
    }

    /// Interrupt the step in flight so messages waiting in the inbox are heard at once.
    /// Returns false when nothing was waiting (already picked up), so a late click never cancels the work it meant to trigger.
    pub fn deliver_queued(&self) -> bool {
        let mut state = self.inner.state.lock_unpoisoned();
        if state.status == Status::Idle || state.inbox.is_empty() {
            return false;
        }
        state.steered = true;
        state.cancel.cancel();
        true
    }

    /// Remove one waiting steering message from the inbox by its 0-based queue index.
    /// Returns false when the index is out of range (e.g. already picked up by the agent).
    pub fn remove_queued(&self, index: usize) -> bool {
        let mut state = self.inner.state.lock_unpoisoned();
        state.inbox.remove(index).is_some()
    }
}

/// Account model token spend and rate-limit cooldown state for one durable session `event`.
pub fn record_event_model_usage(
    store: &crate::model_usage::ModelUsageStore,
    configured_provider: &str,
    configured_model: &str,
    event: &Event,
) {
    record_session_event_model_usage(store, None, configured_provider, configured_model, event);
}

/// Account model token spend (including ledger attribution with `session_id` and requested vs served model)
/// and rate-limit cooldown state for one durable session `event`.
pub fn record_session_event_model_usage(
    store: &crate::model_usage::ModelUsageStore,
    session_id: Option<&str>,
    configured_provider: &str,
    configured_model: &str,
    event: &Event,
) {
    match event {
        Event::AssistantMessage {
            model,
            tokens: Some(tokens),
            ..
        } => {
            let effective_model = if model.trim().is_empty() {
                configured_model.to_string()
            } else {
                model.clone()
            };
            store.record_turn_usage(
                session_id,
                configured_provider,
                configured_model,
                &effective_model,
                tokens,
            );
            if configured_model == providers::AUTO_MODEL && effective_model != providers::AUTO_MODEL {
                store.clear_cooldown(configured_provider, providers::AUTO_MODEL);
            }
        }
        Event::ContextCompacted {
            tokens: Some(tokens), ..
        } => {
            store.record_turn_usage(
                session_id,
                configured_provider,
                configured_model,
                configured_model,
                tokens,
            );
        }
        Event::GuardianReviewed {
            model,
            tokens: Some(tokens),
            ..
        } => {
            let effective_model = if model.trim().is_empty() {
                configured_model
            } else {
                model.as_str()
            };
            store.record_turn_usage(
                session_id,
                configured_provider,
                configured_model,
                effective_model,
                tokens,
            );
        }
        Event::ToolResult { meta, .. } => {
            if let Some(raw) = meta.get("tokens")
                && let Ok(tokens) = serde_json::from_value::<crate::llm::Tokens>(raw.clone())
            {
                store.record_turn_usage(
                    session_id,
                    configured_provider,
                    configured_model,
                    configured_model,
                    &tokens,
                );
            }
        }
        Event::TurnEnd { error: Some(err), .. } => {
            store.record_error_if_rate_limited(configured_provider, configured_model, err);
        }
        _ => {}
    }
}

impl<L: Llm> Inner<L> {
    fn emit(&self, event: UiEvent) {
        // No receiver means no client is attached; the log is still the record.
        let _ = self.events.send(event);
    }

    fn emit_status(&self, status: Status) {
        self.watch.send_replace(status);
        self.emit(UiEvent::Status {
            session_id: self.id.clone(),
            status,
        });
    }

    fn set_status(&self, status: Status) {
        self.state.lock_unpoisoned().status = status;
        self.emit_status(status);
    }

    /// Append to the log and tell the client. A log that cannot be written ends the turn.
    fn append(&self, event: Event) -> Result<(), String> {
        if let Some(usage_store) = self.services.model_usage.as_ref() {
            record_session_event_model_usage(usage_store, Some(&self.id), &self.provider(), &self.model(), &event);
        }
        let envelope = self
            .log
            .lock_unpoisoned()
            .append(event)
            .map_err(|error| format!("cannot write the session log: {error}"))?;
        self.emit(UiEvent::Log {
            session_id: self.id.clone(),
            envelope,
        });
        Ok(())
    }

    /// The mode the next tool call is decided by.
    fn mode(&self) -> Mode {
        self.state.lock_unpoisoned().mode
    }

    fn model(&self) -> String {
        self.model.lock_unpoisoned().clone()
    }

    fn provider(&self) -> String {
        self.provider.lock_unpoisoned().clone()
    }

    /// The settings for a request now: for the provider and model the session is on, at the effort it was set to, if it was.
    fn tuning(&self) -> Tuning {
        let mut tuning = (self.tuning)(&self.provider(), &self.model());
        if let Some(effort) = self.effort.lock_unpoisoned().clone() {
            tuning.effort = effort;
        }
        tuning
    }

    /// The system prompt of the next request: the general part and the instructions the log holds.
    fn system(&self) -> String {
        let log = self.log.lock_unpoisoned();
        // A fork of a session a schedule started is the user's: they are there, having just made it.
        let scheduled =
            crate::session::schedule(log.events()).is_some() && crate::session::forked_from(log.events()).is_none();
        let origin = match (&self.parent, scheduled) {
            _ if self.aside.is_some() => Origin::Aside,
            (Some(_), _) => Origin::Agent,
            (None, true) => Origin::Schedule,
            (None, false) => Origin::User,
        };
        let memory_prompt = self.cached_memory_prompt.lock_unpoisoned().clone();
        let plugins_prompt = self.cached_plugins_prompt.lock_unpoisoned().clone();
        let self_managing = self
            .team
            .lock_unpoisoned()
            .as_ref()
            .is_some_and(|member| member.is_self_managing());
        prompts::build_system_prompt(
            &self.workspace,
            instructions(log.events()),
            skills(log.events()),
            origin,
            self.chatting,
            self.read_only,
            self_managing,
            memory_prompt.as_deref(),
            plugins_prompt.as_deref(),
            self.persona.as_ref(),
        )
    }

    /// In a side conversation, log how the session it is beside stands, ahead of the user's message about to be
    /// logged: unless nothing changed since the briefing logged last, or there is no one to ask.
    fn brief_before_message(&self) -> Result<(), String> {
        if self.aside.is_none() {
            return Ok(());
        }
        let source = self.brief.lock_unpoisoned().clone();
        let Some(brief) = source.and_then(|source| source()) else {
            return Ok(());
        };
        let same = crate::session::last_brief(self.log.lock_unpoisoned().events()) == Some(brief.as_str());
        if same {
            Ok(())
        } else {
            self.append(Event::AsideBriefed { brief })
        }
    }

    fn is_project_trusted(&self) -> bool {
        self.chatting || self.kept.is_trusted_workspace(&self.granted_in)
    }

    fn trusted_grant_root(&self) -> Option<PathBuf> {
        (!self.chatting && self.is_project_trusted()).then(|| self.workspace.clone())
    }

    pub(super) fn discovered_plugins(&self) -> Vec<crate::plugins::DiscoveredPlugin> {
        let snap = self.plugins.lock_unpoisoned().clone().and_then(|src| src());
        let trusted_ws = (!self.chatting && self.is_project_trusted()).then_some(self.workspace.as_path());
        match snap {
            Some(snap) => crate::plugins::discover(Some(&snap.home), trusted_ws, &snap.settings),
            None if trusted_ws.is_some() => crate::plugins::discover(None, trusted_ws, &Default::default()),
            None => Vec::new(),
        }
    }

    fn user_plugins_dir(&self) -> Option<PathBuf> {
        if let Some(snap) = self.plugins.lock_unpoisoned().clone().and_then(|src| src()) {
            return Some(crate::plugins::user_plugins_dir(&snap.home));
        }
        self.user_skills
            .as_ref()
            .and_then(|skills_dir| skills_dir.parent().map(crate::plugins::user_plugins_dir))
    }

    fn active_skill_roots(&self) -> Vec<PathBuf> {
        let mut roots = crate::plugins::active_skill_roots(&self.discovered_plugins());
        roots.extend(self.extra_user_skills.lock_unpoisoned().iter().cloned());
        roots.extend(self.user_skills.iter().cloned());
        if self.is_project_trusted() {
            let agents_skills = self.workspace.join(".agents").join("skills");
            if agents_skills.is_dir() {
                roots.push(agents_skills);
            }
            roots.push(self.workspace.join(".odg").join("skills"));
        }
        roots
    }

    /// Reload cached `<plugin-rules>` and `<subagents>` prompt sections from active plugins.
    fn refresh_plugins_prompt(&self) {
        let discovered = self.discovered_plugins();
        let next =
            crate::plugins::format_for_prompt(&discovered, self.parent.is_some(), self.chatting, self.aside.is_some());
        *self.cached_plugins_prompt.lock_unpoisoned() = next;
    }

    /// Log the project's instructions when they are new, changed, or gone
    /// since they were last logged. Done as a turn starts: an edit to the
    /// file takes effect at the next turn, not in the middle of one.
    /// Untrusted workspaces do not load project instructions until trusted.
    fn refresh_instructions(&self) -> Result<(), String> {
        let found = if self.is_project_trusted() {
            read_instructions(&self.workspace)
        } else {
            None
        };
        let event = {
            let log = self.log.lock_unpoisoned();
            let logged = instructions(log.events());
            match (&found, logged) {
                (Some((path, content)), logged) if logged != Some((path.as_str(), content.as_str())) => {
                    Some(Event::InstructionsLoaded {
                        path: path.clone(),
                        content: content.clone(),
                    })
                }
                (None, Some((path, _))) => Some(Event::InstructionsLoaded {
                    path: path.to_string(),
                    content: String::new(),
                }),
                _ => None,
            }
        };
        event.map_or(Ok(()), |event| self.append(event))
    }

    /// Log the skills on offer when they differ from the list last logged, as a turn starts.
    fn refresh_skills(&self) -> Result<(), String> {
        let roots = self.active_skill_roots();
        let found = crate::skills::listing(&crate::skills::discover(&roots));
        let changed = skills(self.log.lock_unpoisoned().events()) != found.as_slice();
        if changed {
            self.append(Event::SkillsListed { skills: found })
        } else {
            Ok(())
        }
    }

    fn tool_context(&self, cancel: &CancellationToken) -> ToolContext {
        let plugin_sources = self
            .plugins
            .lock_unpoisoned()
            .clone()
            .and_then(|src| src())
            .map(|snap| snap.sources)
            .unwrap_or_default();
        ToolContext {
            workspace: self.workspace.clone(),
            cancel: cancel.clone(),
            snapshots: Some(self.snapshots.clone()),
            jobs: Some(self.jobs.clone()),
            mcp: self.mcp.clone(),
            skills: self.active_skill_roots(),
            search: self.search_config(),
            sandbox: self.sandbox_now(),
            runtime: self.documents.clone(),
            painter: self.painter_config(),
            vision: providers::vision(&self.provider(), &self.model()),
            lsp: self.lsp.clone(),
            can_install_lsp: self.parent.is_none() && self.aside.is_none() && !self.read_only && !self.chatting,
            memory_root: (!self.read_only && self.parent.is_none() && self.aside.is_none())
                .then(|| self.memory_root())
                .flatten(),
            user_plugins: self.user_plugins_dir(),
            plugin_sources,
            enable_plugin: self.plugin_enabler.lock_unpoisoned().clone(),
            trusted_workspace: self.trusted_grant_root(),
        }
    }

    /// The memory root directory while memory is enabled, or `None` when disabled.
    fn memory_root(&self) -> Option<PathBuf> {
        let source = self.memory.lock_unpoisoned().clone()?;
        source()
    }

    /// Reload the cached `<user-memory>` prompt snippet from disk.
    fn refresh_memory_prompt(&self) {
        let next = self
            .memory_root()
            .and_then(|root| crate::memory::format_for_prompt(&root, &self.workspace));
        *self.cached_memory_prompt.lock_unpoisoned() = next;
    }

    /// Where a picture would be painted right now; `None` when painting is not set up.
    fn painter_config(&self) -> Option<crate::imagegen::ImageConfig> {
        self.painter.as_ref().and_then(|source| source())
    }

    /// Whether this session's commands are confined right now: the user has switched that on, and the system can.
    fn sandboxed(&self) -> bool {
        self.sandbox.as_ref().is_some_and(|source| source().is_some()) && crate::sandbox::support().is_ok()
    }

    /// What confines this session's commands right now, if anything does.
    fn sandbox_now(&self) -> Option<crate::sandbox::Sandbox> {
        let mut extra = self.sandbox.as_ref().and_then(|source| source())?;
        crate::sandbox::support().ok()?;
        // Git writes to the repository's own directory, which a worktree's checkout, or a workspace below the top, does not hold.
        // Expose only the minimal required Git subdirectories (never the whole `--git-common-dir` root of a linked worktree)
        // so `<common_git_dir>/{hooks,config,info}` stay read-only under both Linux Landlock and macOS Seatbelt.
        let (git_dirs, common_git) = self
            .git_sandbox_dirs
            .get_or_init(|| crate::worktree::sandbox_writable_git_dirs(&self.workspace));
        extra.extend(git_dirs.iter().cloned());
        if let Some(common) = common_git {
            let packed = common.join("packed-refs");
            if packed.exists() {
                extra.push(packed);
            }
        }
        Some(crate::sandbox::Sandbox {
            writable: crate::sandbox::roots(&self.workspace, &extra),
        })
    }

    /// The effective search mode right now.
    fn search_mode(&self) -> crate::web::SearchMode {
        self.search
            .as_ref()
            .map_or(crate::web::SearchMode::ProviderFallback, |source| source())
    }

    /// Where a web search would go right now; `None` when Zhipu search is not active.
    fn search_config(&self) -> Option<crate::web::SearchConfig> {
        match self.search_mode() {
            crate::web::SearchMode::Zhipu(config) => Some(config),
            crate::web::SearchMode::ProviderFallback | crate::web::SearchMode::Disabled => None,
        }
    }

    /// Built-in tools withheld from a subagent: setup/configuration, user-facing delivery,
    /// and delegation/user-interaction tools belong to the main session.
    fn withheld_from_subagent(name: &str) -> bool {
        matches!(
            name,
            "delegate"
                | "await_subagents"
                | "stop_subagent"
                | tools::ASK_USER
                | tools::PRESENT_PLAN
                | "install_skill"
                | "install_plugin"
                | "add_mcp_server"
                | "language_server"
                | "document_runtime"
                | "deliver_files"
                | "save_memory"
                | "delete_memory"
        )
    }

    /// Built-in tools withheld from a conversation session (闲谈): project-engineering tools
    /// have no repository to work on there.
    fn withheld_from_chat(name: &str) -> bool {
        matches!(
            name,
            "code_nav" | "language_server" | tools::PRESENT_PLAN | "delegate" | "await_subagents" | "stop_subagent"
        )
    }

    /// Built-in tools withheld from a side conversation: it neither hands work out nor sets anything up, and has
    /// no plan to present or files to deliver. It may still ask the user, who is there talking to it.
    fn withheld_from_aside(name: &str) -> bool {
        name != tools::ASK_USER && Self::withheld_from_subagent(name)
    }

    /// Built-in tools withheld from a `read_only` subagent: anything that writes files,
    /// paints pictures, or manages interactive background processes.
    fn withheld_from_read_only(name: &str) -> bool {
        tools::edits_files(name)
            || matches!(
                name,
                "generate_image"
                    | "install_plugin"
                    | "install_skill"
                    | "add_mcp_server"
                    | "command_input"
                    | "command_output"
                    | "stop_command"
                    | "save_memory"
                    | "delete_memory"
            )
    }

    /// Why a `read_only` subagent is refused a tool call, if it is. Runs before `policy::check_in`
    /// so even `Mode::Bypass` cannot override `read_only: true`.
    fn read_only_refusal(&self, name: &str, input: &Value) -> Option<String> {
        if !self.read_only {
            return None;
        }
        if Self::withheld_from_read_only(name) {
            return Some(format!(
                "This session is read-only and cannot use `{name}`. Inspect files and say what you find instead."
            ));
        }
        if crate::mcp::split_name(name).is_some() {
            return Some(format!(
                "This session is read-only and cannot call external MCP tool `{name}`."
            ));
        }
        if name == "run_command" {
            if input["background"] == true {
                return Some("This session is read-only and cannot start background commands.".to_string());
            }
            if input["unsandboxed"] == true {
                return Some("This session is read-only and cannot run commands outside the sandbox.".to_string());
            }
            if let Some(dir) = tools::command_cwd(input, &self.workspace)
                && (!tools::inside_workspace(&self.workspace, &dir) || tools::in_git_directory(&self.workspace, &dir))
            {
                return Some(
                    "This session is read-only and cannot run commands outside the workspace or inside .git."
                        .to_string(),
                );
            }
            let command = input["command"].as_str().unwrap_or_default();
            if let Err(why) =
                crate::safety::check_read_only(command, crate::safety::Dialect::of_this_machine(), &self.workspace)
            {
                return Some(format!(
                    "This session is read-only and cannot run this command ({why}). Use read_file, search, find_files, code_nav, or read-only inspection commands."
                ));
            }
        }
        None
    }

    fn persona_tool_refusal(&self, name: &str) -> Option<String> {
        let persona = self.persona.as_ref()?;
        if matches!(name, "team_message" | "team_board" | "team_manage") && self.team.lock_unpoisoned().is_some() {
            return None;
        }
        if persona.allows_tool(name) {
            None
        } else {
            Some(format!(
                "Subagent persona `{}` restricts available tools to [{}] and cannot use `{name}`.",
                persona.name,
                persona.tools.join(", ")
            ))
        }
    }

    fn can_delegate(&self) -> bool {
        !self.read_only
            && !self.chatting
            && self.aside.is_none()
            && (self.parent.is_none()
                || self
                    .team
                    .lock_unpoisoned()
                    .as_ref()
                    .is_some_and(|member| member.budget.is_some()))
    }

    /// The tools of the next request: the built-in ones, then those of the MCP servers connected right now.
    fn tool_specs(&self) -> Vec<Value> {
        let mut specs = tools::specs();
        if self.can_delegate() {
            specs.push(tools::delegate_spec());
            specs.push(tools::await_subagents_spec());
            specs.push(tools::stop_subagent_spec());
        }
        if let Some(member) = self.team.lock_unpoisoned().as_ref().filter(|m| m.has_peers()) {
            specs.push(member.spec());
            if member.has_board() {
                specs.push(member.board_spec());
            }
            if member.is_self_managing() {
                specs.push(member.manage_spec());
            }
        }
        // Only the root can interact with the user.
        if self.parent.is_none() {
            specs.push(tools::ask_user_spec());
            specs.push(tools::present_plan_spec());
        }
        let bridge = self.host_bridge.lock_unpoisoned().clone();
        // Through Zhipu with a GLM key, or else through the session's own provider where it can search —
        // unless the user explicitly switched 天机阁 off.
        if bridge.as_ref().is_some_and(|hb| hb.search_available()) {
            specs.push(tools::search_spec());
        } else {
            match self.search_mode() {
                crate::web::SearchMode::Zhipu(_) => specs.push(tools::search_spec()),
                crate::web::SearchMode::ProviderFallback if crate::provider_search::can_search(&self.provider()) => {
                    specs.push(tools::search_spec());
                }
                crate::web::SearchMode::ProviderFallback | crate::web::SearchMode::Disabled => {}
            }
        }
        if !self.read_only {
            if let Some(config) = self.painter_config() {
                specs.push(tools::image_spec(config.painter));
            } else if let Some(pid) = bridge.as_ref().and_then(|hb| hb.painter_id())
                && let Some(painter) = crate::imagegen::painter(&pid)
            {
                specs.push(tools::image_spec(painter));
            }
        }
        let has_memory = self.memory_root().is_some() || bridge.as_ref().is_some_and(|hb| hb.memory_enabled());
        if !self.read_only && self.parent.is_none() && self.aside.is_none() && has_memory {
            specs.extend(tools::memory_specs());
        }
        if let Some(hub) = &self.mcp {
            let trusted_root = self.trusted_grant_root();
            if !self.read_only {
                specs.extend(hub.specs_for(trusted_root.as_deref()));
            }
            // What servers offer to be read, while one does.
            let servers: Vec<String> = hub
                .resource_servers_for(trusted_root.as_deref())
                .into_iter()
                .map(|(name, _)| name)
                .collect();
            if !servers.is_empty() {
                specs.extend(tools::mcp_resource_specs(&servers));
            }
        }
        if !self.read_only
            && let Some(hb) = &bridge
        {
            for host_spec in hb.host_mcp_specs() {
                let Some(tool_name) = host_spec["name"].as_str() else {
                    continue;
                };
                if !specs
                    .iter()
                    .any(|existing| existing["name"].as_str() == Some(tool_name))
                {
                    specs.push(host_spec);
                }
            }
        }
        if self.parent.is_some() {
            let authorized = self.can_delegate();
            specs.retain(|spec| {
                (authorized
                    && matches!(
                        spec["name"].as_str(),
                        Some("delegate" | "await_subagents" | "stop_subagent")
                    ))
                    || !spec["name"].as_str().is_some_and(Self::withheld_from_subagent)
            });
        }
        if let Some(persona) = &self.persona
            && !persona.tools.is_empty()
        {
            specs.retain(|spec| spec["name"].as_str().is_some_and(|n| persona.allows_tool(n)));
        }
        if self.read_only {
            specs.retain(|spec| !spec["name"].as_str().is_some_and(Self::withheld_from_read_only));
        }
        if self.aside.is_some() {
            specs.retain(|spec| !spec["name"].as_str().is_some_and(Self::withheld_from_aside));
        }
        if self.chatting {
            specs.retain(|spec| !spec["name"].as_str().is_some_and(Self::withheld_from_chat));
        }
        specs
    }

    /// Log what a tool returned, pictures included.
    fn tool_output(&self, tool_use_id: &str, tool: &str, output: ToolOutput) -> Result<(), String> {
        let ToolOutput {
            content,
            is_error,
            meta,
            images,
        } = output;
        self.append(Event::ToolResult {
            tool_use_id: tool_use_id.to_string(),
            tool: tool.to_string(),
            content,
            is_error,
            meta,
            images,
        })
    }

    fn tool_result(
        &self,
        tool_use_id: &str,
        tool: &str,
        content: String,
        is_error: bool,
        meta: Value,
    ) -> Result<(), String> {
        self.append(Event::ToolResult {
            tool_use_id: tool_use_id.to_string(),
            tool: tool.to_string(),
            content,
            is_error,
            meta,
            images: Vec::new(),
        })
    }

    /// Whether the user attached the file at `path` to a message of this conversation.
    fn attached(&self, path: &str) -> bool {
        // As the system names each, so that two spellings of one path are one file.
        let real = |path: &str| {
            std::path::Path::new(path)
                .canonicalize()
                .unwrap_or_else(|_| PathBuf::from(path))
        };
        let wanted = real(path);
        self.log
            .lock_unpoisoned()
            .events()
            .iter()
            .any(|envelope| match &envelope.event {
                Event::UserMessage { files, .. } => files.iter().any(|file| real(&file.path) == wanted),
                _ => false,
            })
    }

    /// Run turns until no message is waiting. A message that arrives after the
    /// last step of a turn, or while a turn is being stopped, opens the next
    /// turn instead of being dropped. The inbox is checked and the status set
    /// under the same lock `send` takes, so no message falls between the two.
    async fn run_turns(self: Arc<Self>, mut message: Said, mut cancel: CancellationToken) {
        let mut turn_guard = TurnStatusGuard::new(&self);
        loop {
            self.run_turn(message, &cancel).await;
            self.drain_bg_subagents(cancel.is_cancelled()).await;
            let mut state = self.state.lock_unpoisoned();
            state.approvals.clear();
            state.questions.clear();
            let Some(next) = state.inbox.pop_front() else {
                state.status = Status::Idle;
                drop(state);
                if let Some(member) = self.team.lock_unpoisoned().take() {
                    member.depart();
                }
                turn_guard.disarm();
                self.emit_status(Status::Idle);
                return;
            };
            message = next;
            state.cancel = CancellationToken::new();
            cancel = state.cancel.clone();
            let resumed = state.status != Status::Running;
            state.status = Status::Running;
            drop(state);
            if resumed {
                self.emit_status(Status::Running);
            }
        }
    }

    async fn ask_external_approval(
        self: &Arc<Self>,
        tool_use_id: String,
        tool: String,
        reason: String,
        detail: String,
        cancel: &CancellationToken,
    ) -> Option<(Decision, bool)> {
        let tuning = self.tuning();
        let auto = self.mode() == Mode::Auto;
        let wait = tuning.approval_wait.filter(|_| auto);
        let expires_at = wait.map(|w| (chrono::Utc::now() + w).to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let (sender, receiver) = oneshot::channel();
        self.state
            .lock_unpoisoned()
            .approvals
            .insert(tool_use_id.clone(), sender);
        let _ = self.append(Event::ApprovalRequested {
            tool_use_id: tool_use_id.clone(),
            tool,
            reason,
            detail,
            grant: None,
            expires_at,
        });
        self.set_status(Status::WaitingApproval);
        let outcome = tokio::select! {
            res = receiver => Some(match res {
                Ok((d, src)) => (d, false, src),
                Err(_) => (Decision::Deny, false, None),
            }),
            () = cancel.cancelled() => {
                self.state.lock_unpoisoned().approvals.remove(&tool_use_id);
                None
            }
            () = async {
                match wait {
                    Some(w) => tokio::time::sleep(w).await,
                    None => std::future::pending().await,
                }
            } => {
                self.state.lock_unpoisoned().approvals.remove(&tool_use_id);
                Some((Decision::Deny, true, Some("timeout".to_string())))
            }
        };
        self.set_status(Status::Running);
        if let Some((decision, timed_out, source)) = outcome {
            let _ = self.append(Event::ApprovalResolved {
                tool_use_id,
                decision,
                timed_out,
                source: Some(source.unwrap_or_else(|| if timed_out { "timeout" } else { "acp" }.to_string())),
            });
            Some((decision, timed_out))
        } else {
            None
        }
    }

    async fn run_turn(self: &Arc<Self>, (text, images, files): Said, cancel: &CancellationToken) {
        let turn = 1 + self
            .log
            .lock_unpoisoned()
            .events()
            .iter()
            .filter(|envelope| matches!(envelope.event, Event::TurnStart { .. }))
            .count() as u64;
        let started = std::time::SystemTime::now();
        let provider_id = self.provider();
        let acp_agent =
            crate::acp::acp_agent_id(&provider_id).and_then(|id| crate::acp::find_agent(&crate::settings::home(), id));
        let cli_kind = if acp_agent.is_some() {
            None
        } else {
            match providers::provider(&provider_id).map(|known| known.protocol) {
                Some(providers::Protocol::Cli(kind)) => Some(kind),
                _ => None,
            }
        };
        let is_external = acp_agent.is_some() || cli_kind.is_some();
        let cli_text = is_external.then(|| text.clone());
        let cli_images = if is_external { images.clone() } else { Vec::new() };
        let cli_files = if is_external { files.clone() } else { Vec::new() };
        self.refresh_plugins_prompt();
        let opened = self
            .append(Event::TurnStart { turn })
            .and_then(|()| self.brief_before_message())
            .and_then(|()| {
                self.append(Event::UserMessage {
                    text,
                    steering: false,
                    mode: self.mode(),
                    images,
                    files,
                })
            })
            .and_then(|()| self.refresh_instructions())
            .and_then(|()| self.refresh_skills());
        let mut extra_artifacts: Vec<PathBuf> = Vec::new();
        let (reason, error) = match (opened, acp_agent, cli_kind) {
            (Ok(()), Some(agent), _) => {
                let current_mode = self.mode();
                let backend_key = format!("acp:{}", agent.id);
                let (ext_id, briefing) = {
                    let log = self.log.lock_unpoisoned();
                    let conv = crate::session::external_session(log.events(), &backend_key).map(str::to_string);
                    let handoff = if conv.is_none() {
                        crate::cli_agents::build_handoff_brief(log.events(), turn)
                    } else {
                        None
                    };
                    (conv, handoff)
                };
                let prompt = crate::cli_agents::build_prompt(
                    cli_text.as_deref().unwrap_or(""),
                    &cli_files,
                    &[],
                    Some(&self.workspace),
                    briefing.as_deref(),
                );
                struct LiveAcpSink<'a, L: Llm>(&'a Arc<Inner<L>>);
                impl<L: Llm> crate::acp::AcpSink for LiveAcpSink<'_, L> {
                    fn log(&self, event: Event) -> Result<(), String> {
                        self.0.append(event)
                    }
                    fn stream(&self, delta: StreamDelta) {
                        self.0.emit(UiEvent::Stream {
                            session_id: self.0.id.clone(),
                            delta,
                        });
                    }
                    fn request_permission<'a>(
                        &'a self,
                        tool_use_id: String,
                        tool: String,
                        reason: String,
                        detail: String,
                        cancel: &'a CancellationToken,
                    ) -> crate::acp::client::PermissionFuture<'a> {
                        Box::pin(async move {
                            self.0
                                .ask_external_approval(tool_use_id, tool, reason, detail, cancel)
                                .await
                        })
                    }
                }
                let sink = LiveAcpSink(self);
                let params = crate::acp::AcpTurnParams {
                    agent: &agent,
                    workspace: &self.workspace,
                    snapshots: Some(&self.snapshots),
                    turn,
                    prompt,
                    external_session_id: ext_id,
                    model: self.model(),
                    mode: current_mode,
                    read_only: self.read_only,
                };
                match crate::acp::run_turn(params, &sink, cancel).await {
                    Ok(done_reason) => (done_reason, None),
                    Err(err) => ("error", Some(err)),
                }
            }
            (Ok(()), None, Some(kind)) => {
                let current_mode = self.mode();
                let (conversation_id, prior_session_tokens, briefing) = {
                    let log = self.log.lock_unpoisoned();
                    let conv = crate::session::external_session(log.events(), kind.backend_key()).map(str::to_string);
                    let prior_tokens = conv
                        .as_deref()
                        .map(|cid| crate::session::external_session_tokens(log.events(), kind.backend_key(), cid))
                        .unwrap_or_default();
                    let aside_brief = self
                        .aside
                        .is_some()
                        .then(|| crate::session::last_brief(log.events()).map(str::to_string))
                        .flatten();
                    let handoff_brief = if conv.is_none() {
                        crate::cli_agents::build_handoff_brief(log.events(), turn)
                    } else {
                        None
                    };
                    let active_roots = self.active_skill_roots();
                    let can_read_external =
                        crate::cli_agents::can_read_external_skill_dirs(kind, current_mode, self.read_only);
                    let skills_brief = crate::cli_agents::build_skills_brief_for_workspace(
                        &active_roots,
                        cli_text.as_deref().unwrap_or(""),
                        conv.is_none(),
                        Some(&self.workspace),
                        can_read_external,
                    );
                    let plugins_brief = if conv.is_none() {
                        self.cached_plugins_prompt.lock_unpoisoned().clone()
                    } else {
                        None
                    };
                    let parts: Vec<String> = [aside_brief, handoff_brief, plugins_brief, skills_brief]
                        .into_iter()
                        .flatten()
                        .collect();
                    let combined = (!parts.is_empty()).then(|| parts.join("\n\n"));
                    (conv, prior_tokens, combined)
                };
                match crate::cli_agents::materialize_cli_images(&cli_images, turn) {
                    Err(error) => ("error", Some(error)),
                    Ok((image_paths, _image_guard)) => {
                        let prompt = crate::cli_agents::build_prompt(
                            cli_text.as_deref().unwrap_or(""),
                            &cli_files,
                            &image_paths,
                            Some(&self.workspace),
                            briefing.as_deref(),
                        );
                        let tuning = self.tuning();
                        let mut extra_dirs: Vec<PathBuf> =
                            self.active_skill_roots().into_iter().filter(|d| d.is_dir()).collect();
                        for bundle_dir in crate::plugins::active_bundle_dirs(&self.discovered_plugins()) {
                            if !extra_dirs.iter().any(|existing| existing == &bundle_dir) {
                                extra_dirs.push(bundle_dir);
                            }
                        }
                        for file in &cli_files {
                            let p = std::path::Path::new(&file.path);
                            if !p.starts_with(&self.workspace)
                                && let Some(dir) = if file.is_dir { Some(p) } else { p.parent() }
                                && dir.is_dir()
                                && !extra_dirs.iter().any(|existing| existing == dir)
                            {
                                extra_dirs.push(dir.to_path_buf());
                            }
                        }
                        let trusted_root = self.trusted_grant_root();
                        let mcp_servers = self
                            .mcp
                            .as_ref()
                            .map(|hub| hub.active_configs_for(trusted_root.as_deref()))
                            .unwrap_or_default();
                        let workspace_trusted = self.is_project_trusted();
                        let params = crate::cli_agents::TurnParams {
                            kind,
                            workspace: &self.workspace,
                            snapshots: Some(&self.snapshots),
                            turn,
                            prompt,
                            conversation_id,
                            model: self.model(),
                            effort: tuning.effort,
                            mode: current_mode,
                            sandboxed: self.sandboxed(),
                            read_only: self.read_only,
                            workspace_trusted,
                            extra_dirs,
                            image_paths,
                            mcp_servers,
                            prior_session_tokens,
                        };
                        struct CliSink<'a, L: Llm>(&'a Inner<L>);
                        impl<L: Llm> crate::cli_agents::Sink for CliSink<'_, L> {
                            fn log(&self, event: Event) -> Result<(), String> {
                                self.0.append(event)
                            }
                            fn stream(&self, delta: StreamDelta) {
                                self.0.emit(UiEvent::Stream {
                                    session_id: self.0.id.clone(),
                                    delta,
                                });
                            }
                        }
                        match crate::cli_agents::run_turn(params, &CliSink(self), cancel).await {
                            Ok(outcome) => {
                                extra_artifacts = outcome.extra_artifacts;
                                (outcome.reason, None)
                            }
                            Err(error) => ("error", Some(error)),
                        }
                    }
                }
            }
            (Ok(()), None, None) => match self.run_steps(cancel).await {
                Ok(reason) => (reason, None),
                Err(error) => ("error", Some(error)),
            },
            (Err(error), _, _) => ("error", Some(error)),
        };
        // The API rejects a conversation in which a tool call has no result, whatever stopped the turn.
        let unanswered = unanswered_tool_uses(self.log.lock_unpoisoned().events());
        for (tool_use_id, tool) in unanswered {
            let _ = self.tool_result(
                &tool_use_id,
                &tool,
                "The turn stopped before this tool ran.".to_string(),
                true,
                Value::Null,
            );
        }
        // What the turn left for the user that no tool told of, such as a document a script wrote: looked for once,
        // off the async threads, since a workspace can be large. Snapshot each found file for deliverable history.
        // Not by a read-only session, which writes nothing: what it would find is another agent's work.
        let root = self.workspace.clone();
        let snapshot_dir = self.snapshots.clone();
        let read_only = self.read_only;
        let (files, snapshots, sizes) = tokio::task::spawn_blocking(move || {
            let mut made = if read_only {
                Vec::new()
            } else {
                crate::made::since(&root, started)
            };
            for extra in extra_artifacts {
                if extra.is_file() && !made.contains(&extra) {
                    made.push(extra);
                }
            }
            let mut files = Vec::with_capacity(made.len());
            let mut snapshots = std::collections::BTreeMap::new();
            let mut sizes = std::collections::BTreeMap::new();
            for path in made {
                let key = path.display().to_string();
                if let Ok(Some((snap, len))) = undo::save_file(&snapshot_dir, &path, undo::ARTIFACT_SNAPSHOT_BYTES) {
                    snapshots.insert(key.clone(), snap);
                    sizes.insert(key.clone(), len);
                }
                files.push(key);
            }
            (files, snapshots, sizes)
        })
        .await
        .unwrap_or_default();
        if !files.is_empty() {
            let _ = self.append(Event::FilesMade {
                turn,
                files,
                snapshots,
                sizes,
            });
        }
        let steered = std::mem::take(&mut self.state.lock_unpoisoned().steered);
        let final_reason = if reason == "cancelled" && steered {
            "steered"
        } else {
            reason
        };
        let _ = self.append(Event::TurnEnd {
            turn,
            reason: final_reason.to_string(),
            error,
        });
    }

    /// Run steps until the turn is over. Returns the reason it ended, or what went wrong.
    async fn run_steps(self: &Arc<Self>, cancel: &CancellationToken) -> Result<&'static str, String> {
        // The provider refused the last request as too long, and the conversation was compacted for it.
        let mut overflowed = false;
        let mut pinned_auto_model: Option<String> = None;
        for _ in 0..MAX_STEPS {
            if cancel.is_cancelled() {
                return Ok("cancelled");
            }
            let queued: Vec<Said> = self.state.lock_unpoisoned().inbox.drain(..).collect();
            for (text, images, files) in queued {
                self.brief_before_message()?;
                self.append(Event::UserMessage {
                    text,
                    steering: true,
                    mode: self.mode(),
                    images,
                    files,
                })?;
            }

            let tuning = self.tuning();
            let estimate = context_estimate(self.log.lock_unpoisoned().events());
            if estimate >= tuning.context_limit && self.compactable() {
                let near_window = estimate >= tuning.context_window / 10 * 9;
                // Any other failure is let pass: past the limit is not yet past the window, so
                // the request below may still fit, and the next step tries to compact again.
                if let Err(LlmError::Cancelled) = self.compact(&tuning, estimate, near_window, None, cancel).await {
                    return Ok("cancelled");
                }
            }

            let configured_model = self.model();
            let effective_model = if configured_model == providers::AUTO_MODEL {
                if let Some(pinned) = &pinned_auto_model {
                    pinned.clone()
                } else {
                    let resolved =
                        providers::resolve_auto_model(&self.provider(), &tuning.effort).unwrap_or(configured_model);
                    pinned_auto_model = Some(resolved.clone());
                    resolved
                }
            } else {
                configured_model
            };

            let request = LlmRequest {
                provider: self.provider(),
                session: self.id.clone(),
                model: effective_model,
                system: self.system(),
                messages: derive_messages(self.log.lock_unpoisoned().events()),
                tools: self.tool_specs(),
                effort: tuning.effort.clone(),
            };
            let (sender, mut receiver) = unbounded_channel::<StreamDelta>();
            let forward = async {
                while let Some(delta) = receiver.recv().await {
                    self.emit(UiEvent::Stream {
                        session_id: self.id.clone(),
                        delta,
                    });
                }
            };
            // `stream` owns the sender, so `forward` ends once the request is over and every fragment is out.
            let (result, ()) = tokio::join!(self.llm.stream(request, sender, cancel.clone()), forward);
            let message = match result {
                Ok(message) => message,
                Err(LlmError::Cancelled) => return Ok("cancelled"),
                // The window is smaller than the limit assumed: compact, and send the step again, once.
                Err(error) if error.context_overflow() && !overflowed && self.compactable() => {
                    overflowed = true;
                    match self.compact(&tuning, estimate, true, None, cancel).await {
                        Ok(()) => continue,
                        Err(LlmError::Cancelled) => return Ok("cancelled"),
                        Err(failure) => {
                            return Err(format!(
                                "{error}; and the conversation could not be summarized to fit: {failure}"
                            ));
                        }
                    }
                }
                Err(error) => return Err(error.to_string()),
            };
            overflowed = false;

            let calls: Vec<(String, String, Value)> = message
                .content
                .iter()
                .filter(|block| block["type"] == "tool_use")
                .map(|block| {
                    (
                        block["id"].as_str().unwrap_or_default().to_string(),
                        block["name"].as_str().unwrap_or_default().to_string(),
                        block["input"].clone(),
                    )
                })
                .collect();
            self.append(Event::AssistantMessage {
                content: message.content.clone(),
                stop_reason: message.stop_reason.clone(),
                model: message.model.clone(),
                usage: message.usage.clone(),
                tokens: providers::tokens(&self.provider(), &message.usage),
            })?;

            match message.stop_reason.as_deref() {
                // A refusal or a cut-off message can end in the middle of a tool call, so its tools never run.
                Some("refusal") => return Ok("refusal"),
                Some("max_tokens") => return Ok("max_tokens"),
                _ => {}
            }
            if calls.is_empty() {
                if self.state.lock_unpoisoned().inbox.is_empty() {
                    return Ok("completed");
                }
                continue;
            }

            // Reads that ran while an earlier call of this message waited for approval.
            let mut ran_early: HashSet<String> = HashSet::new();
            // Once an auto-mode approval times out in this batch, nobody is at the keyboard:
            // immediately decline remaining approval-requiring calls in this same step instead
            // of stalling N × approval_timeout seconds sequentially.
            let mut step_approval_timed_out: Option<u64> = None;
            // A plan presented in plan mode or a SMAT peer retiring ends the turn once this message's calls are done.
            let mut presented = false;
            let mut retired = false;
            for (index, (id, name, input)) in calls.iter().enumerate() {
                let (id, name, mut input) = (id.clone(), name.clone(), input.clone());
                if ran_early.contains(&id) {
                    continue;
                }
                if cancel.is_cancelled() {
                    return Ok("cancelled");
                }
                if let Some(raw) = message.invalid_tool_inputs.get(&id) {
                    self.tool_result(
                        &id,
                        &name,
                        json!({ "INVALID_JSON": raw }).to_string(),
                        true,
                        Value::Null,
                    )?;
                    continue;
                }
                if self.parent.is_some()
                    && Self::withheld_from_subagent(&name)
                    && !(matches!(name.as_str(), "delegate" | "await_subagents" | "stop_subagent")
                        && self.can_delegate())
                {
                    let message = match name.as_str() {
                        "delegate" | "await_subagents" | "stop_subagent" => {
                            "A subagent cannot delegate. Do the task yourself.".to_string()
                        }
                        tools::ASK_USER => "A subagent cannot ask the user. Decide yourself, and say in your report what you decided and why.".to_string(),
                        _ => format!("A subagent cannot use `{name}`. Report back to the main agent if it is needed."),
                    };
                    self.tool_result(
                        &id,
                        &name,
                        message,
                        true,
                        json!({ "refused": true, "refusal": "subagent" }),
                    )?;
                    continue;
                }
                if let Some(message) = self.read_only_refusal(&name, &input) {
                    self.tool_result(
                        &id,
                        &name,
                        message,
                        true,
                        json!({ "refused": true, "refusal": "read_only" }),
                    )?;
                    continue;
                }
                if let Some(message) = self.persona_tool_refusal(&name) {
                    self.tool_result(
                        &id,
                        &name,
                        message,
                        true,
                        json!({ "refused": true, "refusal": "persona_tools" }),
                    )?;
                    continue;
                }
                let mode = self.mode();
                let mut verdict = policy::check_in(mode, &name, &input, &self.workspace, self.sandboxed());
                // Input to a job is shown with the command it goes to, which only the session's jobs know.
                if let Verdict::Ask {
                    reason: "input",
                    detail,
                    ..
                } = &mut verdict
                    && let Some(command) = self.jobs.command(input["job"].as_str().unwrap_or_default())
                {
                    *detail = format!("{command}\n{detail}");
                }
                if let Verdict::Ask {
                    reason: "install_plugin",
                    detail,
                    ..
                } = &mut verdict
                {
                    if let Some(obj) = input.as_object_mut() {
                        obj.remove("_approved_commit_sha");
                    }
                    let source = input["source"].as_str().unwrap_or_default().to_string();
                    let within = input["path"]
                        .as_str()
                        .map(str::trim)
                        .filter(|p| !p.is_empty())
                        .map(str::to_string);
                    let project_scope = input["scope"] == "project";
                    let into_label = if project_scope {
                        ".odg/plugins"
                    } else {
                        "~/.odg/plugins"
                    };
                    let snap = self.plugins.lock_unpoisoned().clone().and_then(|src| src());
                    let into_dir = if project_scope {
                        self.workspace.join(".odg").join("plugins")
                    } else {
                        snap.as_ref()
                            .map(|s| crate::plugins::user_plugins_dir(&s.home))
                            .unwrap_or_else(|| self.workspace.join(".odg").join("plugins"))
                    };
                    let local_base = crate::tools::resolve(&self.workspace, &source);
                    let empty_settings = std::collections::BTreeMap::new();
                    let settings_ref = snap.as_ref().map_or(&empty_settings, |s| &s.settings);
                    let market_ref = snap.as_ref().map(|s| (s.home.as_path(), s.sources.as_slice()));
                    match crate::plugins::preview_install(
                        &source,
                        local_base,
                        within.as_deref(),
                        &into_dir,
                        market_ref,
                        settings_ref,
                        cancel,
                    )
                    .await
                    {
                        Ok(preview) => {
                            *detail = crate::plugins::format_preview_for_approval(&preview, into_label);
                            if let Some(sha) = preview.resolved_commit_sha
                                && let Some(obj) = input.as_object_mut()
                            {
                                obj.insert("_approved_commit_sha".to_string(), Value::String(sha));
                            }
                        }
                        Err(err) => {
                            self.tool_result(&id, &name, err, true, Value::Null)?;
                            continue;
                        }
                    }
                }
                if let Verdict::Invalid(message) = verdict {
                    self.tool_result(&id, &name, message.to_string(), true, Value::Null)?;
                    continue;
                }
                if let Verdict::Refuse(message) = verdict {
                    self.tool_result(&id, &name, message.to_string(), true, json!({ "refused": true }))?;
                    continue;
                }
                // A grant of several commands, one per line, holds when each of them is granted.
                let granted = |grant: &String| {
                    grant.lines().all(|part| {
                        self.state.lock_unpoisoned().grants.contains(part) || self.kept.allows(&self.granted_in, part)
                    })
                };
                // In plan mode, standing or session grants may never auto-allow non-read-only commands.
                let can_use_grant = mode != Mode::Plan
                    || name != "run_command"
                    || (input["unsandboxed"] != true
                        && crate::safety::check_read_only(
                            input["command"].as_str().unwrap_or_default(),
                            crate::safety::Dialect::of_this_machine(),
                            &self.workspace,
                        )
                        .is_ok());
                // In auto mode a command the rules cannot pass goes to the guardian first, when there is one.
                let auto = mode == Mode::Auto;
                let verdict = match verdict {
                    Verdict::Ask { grant, .. } if can_use_grant && grant.as_ref().is_some_and(granted) => {
                        Verdict::Allow
                    }
                    // A file the user attached is read without asking, wherever it is: attaching it said so.
                    Verdict::Ask {
                        reason: "outside_read",
                        ref detail,
                        ..
                    } if name == "read_file" && self.attached(detail) => Verdict::Allow,
                    Verdict::Ask {
                        reason: "command",
                        detail,
                        grant,
                    } if auto && tuning.guardian.is_some() => {
                        let guardian = tuning.guardian.clone().unwrap_or_default();
                        match self.review(&id, &detail, &message.content, &guardian, cancel).await {
                            Ok(true) => Verdict::Allow,
                            Ok(false) => Verdict::Ask {
                                reason: "command",
                                detail,
                                grant,
                            },
                            Err(()) => return Ok("cancelled"),
                        }
                    }
                    other => other,
                };
                if let Verdict::Ask { reason, detail, grant } = verdict {
                    if auto && let Some(seconds) = step_approval_timed_out {
                        self.append(Event::ApprovalRequested {
                            tool_use_id: id.clone(),
                            tool: name.clone(),
                            reason: reason.to_string(),
                            detail,
                            grant,
                            expires_at: None,
                        })?;
                        self.append(Event::ApprovalResolved {
                            tool_use_id: id.clone(),
                            decision: Decision::Deny,
                            timed_out: true,
                            source: Some("timeout".to_string()),
                        })?;
                        let content = format!(
                            "An earlier approval in this step already timed out after {seconds} seconds, so this was declined immediately. Do not try to get around it: carry on without it, and say in your reply what you need the user to approve."
                        );
                        self.tool_result(&id, &name, content, true, Value::Null)?;
                        continue;
                    }
                    let (sender, receiver) = oneshot::channel();
                    self.state.lock_unpoisoned().approvals.insert(id.clone(), sender);
                    // In auto mode nobody may be there to answer: the request is declined by itself in time.
                    let wait = tuning.approval_wait.filter(|_| auto);
                    let expires_at = wait
                        .map(|wait| (chrono::Utc::now() + wait).to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
                    self.append(Event::ApprovalRequested {
                        tool_use_id: id.clone(),
                        tool: name.clone(),
                        reason: reason.to_string(),
                        detail,
                        grant: grant.clone(),
                        expires_at,
                    })?;
                    self.set_status(Status::WaitingApproval);
                    // The reads behind this call need no answer from the user, so they run
                    // while the user decides. They stop at an edit: a read after one may
                    // be there to read what the edit wrote.
                    for (later_id, later_name, later_input) in &calls[index + 1..] {
                        if cancel.is_cancelled() || tools::edits_files(later_name) {
                            break;
                        }
                        if ran_early.contains(later_id) {
                            continue;
                        }
                        let reads = matches!(
                            later_name.as_str(),
                            "read_file" | "search" | "find_files" | "batch_inspect"
                        ) && !message.invalid_tool_inputs.contains_key(later_id);
                        if !reads
                            || policy::check(self.mode(), later_name, later_input, &self.workspace) != Verdict::Allow
                        {
                            continue;
                        }
                        let output = tools::execute(later_name, later_input, &self.tool_context(cancel)).await;
                        self.tool_output(later_id, later_name, output)?;
                        ran_early.insert(later_id.clone());
                    }
                    let (decision, timed_out, resolved_source) = tokio::select! {
                        decision = receiver => match decision {
                            Ok((d, src)) => (d, false, src),
                            Err(_) => (Decision::Deny, false, None),
                        },
                        () = cancel.cancelled() => {
                            self.state.lock_unpoisoned().approvals.remove(&id);
                            self.set_status(Status::Running);
                            return Ok("cancelled");
                        }
                        () = async { match wait { Some(wait) => tokio::time::sleep(wait).await, None => std::future::pending().await } } => (Decision::Deny, true, Some("timeout".to_string())),
                    };
                    if timed_out {
                        // An answer arriving now finds nothing waiting for it.
                        self.state.lock_unpoisoned().approvals.remove(&id);
                    }
                    self.set_status(Status::Running);
                    self.append(Event::ApprovalResolved {
                        tool_use_id: id.clone(),
                        decision,
                        timed_out,
                        source: Some(
                            resolved_source
                                .unwrap_or_else(|| if timed_out { "timeout" } else { "desktop" }.to_string()),
                        ),
                    })?;
                    match decision {
                        Decision::Deny if timed_out => {
                            let seconds = wait.map_or(0, |wait| wait.as_secs());
                            step_approval_timed_out = Some(seconds);
                            let content = format!(
                                "Nobody answered within {seconds} seconds, so this was declined. Do not try to get around it: carry on without it, and say in your reply what you need the user to approve."
                            );
                            self.tool_result(&id, &name, content, true, Value::Null)?;
                            continue;
                        }
                        Decision::Deny => {
                            self.tool_result(
                                &id,
                                &name,
                                "The user declined this action.".to_string(),
                                true,
                                Value::Null,
                            )?;
                            continue;
                        }
                        Decision::AllowSession | Decision::AllowAlways => {
                            // Kept for good when asked and possible; for this run of the app either way,
                            // so a grant that could not be written still holds until restart.
                            for part in grant.iter().flat_map(|grant| grant.lines()) {
                                if decision == Decision::AllowAlways && GrantStore::keeps(part) {
                                    let _ = self.kept.add(&self.granted_in, part);
                                }
                                self.state.lock_unpoisoned().grants.insert(part.to_string());
                            }
                        }
                        Decision::AllowOnce => {}
                    }
                }
                // `delegate` starts sessions and `ask_user` waits on the user, which only the loop can; every other tool is the executor's.
                let output = match name.as_str() {
                    "team_message" => {
                        let member = self.team.lock_unpoisoned().clone();
                        match member {
                            Some(member) if member.has_peers() => member.exchange(&input, cancel).await,
                            _ => ToolOutput::error("No active teammates in this batch."),
                        }
                    }
                    "team_board" => {
                        let member = self.team.lock_unpoisoned().clone();
                        match member {
                            Some(member) if member.has_board() => member.board(&input),
                            _ => ToolOutput::error("No shared team board is active for this session."),
                        }
                    }
                    "team_manage" => {
                        let member = self.team.lock_unpoisoned().clone();
                        match member {
                            Some(member) if member.is_self_managing() => {
                                let can_recruit =
                                    !self.read_only && self.persona.as_ref().is_none_or(|p| p.tools.is_empty());
                                let inherited = if input["action"].as_str() == Some("recruit")
                                    && input["inherit_context"] == true
                                {
                                    Some(self.build_inherited_context(member.name()))
                                } else {
                                    None
                                };
                                let (out, did_retire) = member.manage(&input, can_recruit, inherited, cancel).await;
                                if did_retire {
                                    retired = true;
                                }
                                out
                            }
                            _ => ToolOutput::error(
                                "`team_manage` is only available inside a self-managing team (`delegate(self_managing: true)`).",
                            ),
                        }
                    }
                    "delegate" => self.delegate(&id, &input, cancel).await?,
                    "await_subagents" => self.await_subagents(&input, cancel).await?,
                    "stop_subagent" => self.stop_subagent(&input).await,
                    tools::ASK_USER => match self.ask_user(&id, &input, &tuning, cancel).await? {
                        Some(output) => output,
                        None => return Ok("cancelled"),
                    },
                    tools::PRESENT_PLAN => {
                        let plan = input["plan"].as_str().map(str::trim).unwrap_or_default();
                        if self.mode() != Mode::Plan {
                            ToolOutput::error(
                                "Plan mode is off, so there is no plan to present: carry out the work, or say what you propose in your reply.",
                            )
                        } else if plan.is_empty() {
                            ToolOutput::error("`plan` is empty: give the whole plan.")
                        } else {
                            presented = true;
                            ToolOutput::ok(
                                "The plan is shown to the user, who decides whether to have it carried out.",
                                json!({ "presented": true }),
                            )
                        }
                    }
                    // Without Zhipu's search, the session's own provider searches, unless web search is disabled.
                    "web_search" => {
                        let bridged = self
                            .host_bridge
                            .lock_unpoisoned()
                            .clone()
                            .filter(|hb| hb.search_available());
                        if let Some(hb) = bridged {
                            match input["query"].as_str().map(str::trim).filter(|q| !q.is_empty()) {
                                Some(query) => hb.web_search(query, &input, cancel).await,
                                None => ToolOutput::error("`query` is empty: give search terms."),
                            }
                        } else {
                            match self.search_mode() {
                                crate::web::SearchMode::Disabled => {
                                    ToolOutput::error("Web search (天机阁) is disabled in settings.")
                                }
                                crate::web::SearchMode::ProviderFallback => {
                                    match self.search_with_provider(&input, cancel).await {
                                        Some(output) => output,
                                        None => return Ok("cancelled"),
                                    }
                                }
                                crate::web::SearchMode::Zhipu(_) => {
                                    let zhipu_out = tools::execute(&name, &input, &self.tool_context(cancel)).await;
                                    if crate::web::should_fallback_to_provider(&zhipu_out)
                                        && crate::provider_search::can_search(&self.provider())
                                    {
                                        match self.search_with_provider(&input, cancel).await {
                                            Some(mut fallback) if !fallback.is_error => {
                                                fallback.meta["fallback_from"] = json!("zhipu");
                                                fallback
                                            }
                                            Some(_) => zhipu_out,
                                            None => return Ok("cancelled"),
                                        }
                                    } else {
                                        zhipu_out
                                    }
                                }
                            }
                        }
                    }
                    "generate_image"
                        if self.painter_config().is_none()
                            && self
                                .host_bridge
                                .lock_unpoisoned()
                                .as_ref()
                                .and_then(|hb| hb.painter_id())
                                .is_some() =>
                    {
                        let hb = self.host_bridge.lock_unpoisoned().clone().unwrap();
                        let ctx = self.tool_context(cancel);
                        match tools::generate_image_via_bridge(&input, &ctx, hb.as_ref()).await {
                            Ok(out) | Err(out) => out,
                        }
                    }
                    "save_memory"
                        if self.memory_root().is_none()
                            && self
                                .host_bridge
                                .lock_unpoisoned()
                                .as_ref()
                                .is_some_and(|hb| hb.memory_enabled()) =>
                    {
                        let hb = self.host_bridge.lock_unpoisoned().clone().unwrap();
                        let scope = input["scope"].as_str().unwrap_or_default();
                        let content = input["content"].as_str().unwrap_or_default();
                        let ws = self.granted_in.to_string_lossy().into_owned();
                        match hb.save_memory(scope, &ws, content).await {
                            Ok((out, prompt)) => {
                                *self.cached_memory_prompt.lock_unpoisoned() = prompt;
                                out
                            }
                            Err(err) => err,
                        }
                    }
                    "delete_memory"
                        if self.memory_root().is_none()
                            && self
                                .host_bridge
                                .lock_unpoisoned()
                                .as_ref()
                                .is_some_and(|hb| hb.memory_enabled()) =>
                    {
                        let hb = self.host_bridge.lock_unpoisoned().clone().unwrap();
                        let scope = input["scope"].as_str().unwrap_or_default();
                        let query = input["query"].as_str().unwrap_or_default();
                        let ws = self.granted_in.to_string_lossy().into_owned();
                        match hb.delete_memory(scope, &ws, query).await {
                            Ok((out, prompt)) => {
                                *self.cached_memory_prompt.lock_unpoisoned() = prompt;
                                out
                            }
                            Err(err) => err,
                        }
                    }
                    other if crate::mcp::split_name(other).is_some() => {
                        let hb_opt = self.host_bridge.lock_unpoisoned().clone();
                        let maybe_host_out = if let Some(hb) = hb_opt {
                            hb.call_host_mcp(other, &input, cancel).await
                        } else {
                            None
                        };
                        match maybe_host_out {
                            Some(out) => out,
                            None => tools::execute(&name, &input, &self.tool_context(cancel)).await,
                        }
                    }
                    _ => {
                        let out = tools::execute(&name, &input, &self.tool_context(cancel)).await;
                        if matches!(name.as_str(), "save_memory" | "delete_memory") && !out.is_error {
                            self.refresh_memory_prompt();
                        }
                        if name == "install_plugin" && !out.is_error {
                            self.refresh_plugins_prompt();
                            let _ = self.refresh_skills();
                        }
                        out
                    }
                };
                self.tool_output(&id, &name, output)?;
            }
            // The plan or retirement summary is the turn's answer: nothing more is asked of the model, unless the user said something meanwhile.
            if (presented || retired) && self.state.lock_unpoisoned().inbox.is_empty() {
                return Ok("completed");
            }
        }
        Ok("step_limit")
    }
}

#[cfg(test)]
mod session_file_ownership_tests {
    use super::*;
    use crate::llm::AssistantTurn;

    #[tokio::test]
    async fn has_session_file_borrows_log_without_cloning_and_matches_all_event_sources() {
        struct NoopLlm;
        impl Llm for NoopLlm {
            async fn stream(
                &self,
                _request: LlmRequest,
                _deltas: UnboundedSender<StreamDelta>,
                _cancel: CancellationToken,
            ) -> Result<AssistantTurn, LlmError> {
                Err(LlmError::Cancelled)
            }
        }

        let home = tempfile::tempdir().unwrap();
        let ws = tempfile::tempdir().unwrap();
        let store = SessionStore::new(home.path());
        let mut log = store.create(ws.path(), "anthropic", "claude-sonnet-5-5").unwrap();
        log.append(Event::UserMessage {
            text: "attached".into(),
            steering: false,
            mode: Mode::Edit,
            images: vec![],
            files: vec![Attached {
                path: "/ws/attached.pdf".into(),
                bytes: 100,
                content: None,
                document: None,
                parts: None,
                is_dir: false,
            }],
        })
        .unwrap();
        for (id, tool, meta, is_error) in [
            ("t1", "edit_file", json!({ "file": "/ws/edited.rs" }), false),
            ("t2", "write_file", json!({ "file": "/ws/written.rs" }), false),
            ("t3", "generate_image", json!({ "file": "/ws/painted.png" }), false),
            ("t4", "move_file", json!({ "file": "/ws/moved.txt" }), false),
            (
                "t5",
                "read_file",
                json!({ "file": "/ws/viewed.png", "picture": "image/png" }),
                false,
            ),
            ("t6", "read_file", json!({ "file": "/ws/plain_read.txt" }), false),
            ("t7", "write_file", json!({ "file": "/ws/errored.rs" }), true),
            (
                "t8",
                "deliver_files",
                json!({ "files": ["/ws/delivered_a.docx", "/ws/delivered_b.xlsx"] }),
                false,
            ),
        ] {
            log.append(Event::ToolResult {
                tool_use_id: id.into(),
                tool: tool.into(),
                content: "ok".into(),
                is_error,
                meta,
                images: vec![],
            })
            .unwrap();
        }
        log.append(Event::FilesMade {
            turn: 1,
            files: vec!["/ws/made_by_script.png".into()],
            snapshots: Default::default(),
            sizes: Default::default(),
        })
        .unwrap();
        log.append(Event::ArtifactRestored {
            file: "/ws/restored.pdf".into(),
            path: "restored.pdf".into(),
            version: 1,
            snapshot: "1-0123456789abcdef".into(),
            bytes: 42,
            previous: None,
            previous_bytes: None,
        })
        .unwrap();

        let (tx, _rx) = unbounded_channel();
        let tuning = Arc::new(|_: &str, _: &str| Tuning {
            effort: "high".into(),
            context_limit: u64::MAX,
            context_window: u64::MAX,
            guardian: None,
            approval_wait: None,
        });
        let services = Services {
            grants: Arc::new(GrantStore::new(home.path().join("grants.json"))),
            mcp: None,
            skills: None,
            search: None,
            sandbox: None,
            chat: None,
            runtime: None,
            painter: None,
            lsp: None,
            model_usage: None,
        };
        let session = Session::new(
            log,
            Arc::new(NoopLlm),
            tuning,
            services,
            tx,
            tokio::runtime::Handle::current(),
        )
        .unwrap();

        for expected in [
            "/ws/attached.pdf",
            "/ws/edited.rs",
            "/ws/written.rs",
            "/ws/painted.png",
            "/ws/moved.txt",
            "/ws/viewed.png",
            "/ws/delivered_a.docx",
            "/ws/delivered_b.xlsx",
            "/ws/made_by_script.png",
            "/ws/restored.pdf",
        ] {
            assert!(
                session.has_session_file(expected),
                "expected {expected} to belong to session"
            );
        }
        for rejected in ["/ws/plain_read.txt", "/ws/errored.rs", "/etc/passwd", ""] {
            assert!(
                !session.has_session_file(rejected),
                "{rejected} must not belong to session"
            );
        }
    }
}
