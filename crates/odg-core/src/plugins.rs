//! Universal declarative plugin bundles (`灵宝` / `Plugins`), compatible with
//! Antigravity's plugin directory specification.
//!
//! A plugin is a directory containing `plugin.json` (or `.antigravity-plugin/plugin.json` /
//! `.gemini-plugin/plugin.json`) plus any combination of:
//! - `mcp_config.json`: MCP servers (`${PLUGIN_DIR}` and plugin-local script paths expanded)
//! - `skills/*/SKILL.md`: progressive-disclosure skills offered via `load_skill`
//! - `rules/*.md`: domain instructions (`rules/AGENTS.md`, etc.) merged into the system prompt
//! - `agents/*.md`: named subagent personas selectable in `delegate` (`agent: "<name>"`)
//! - `prompts/*.md`: parameterized slash-command templates
//!
//! User enable/disable state and environment variable overrides live in `~/.odg/settings.json`
//! (`plugins`), never mutating the plugin bundle on disk. Project-scoped plugins under
//! `<workspace>/.odg/plugins` and `<workspace>/.agents/plugins` are strictly gated on
//! workspace trust (`PROJECT_TRUST_GRANT`).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Deserializer, Serialize};
pub use tokio_util::sync::CancellationToken;

use crate::events::SkillInfo;
use crate::mcp::{PluginServerOrigin, ServerConfig, ServerStatus};

pub mod marketplace;
pub use marketplace::*;

/// Structured error codes prefixed on plugin management errors (`[<CODE>] <message>`).
pub const ERR_PLUGIN_EXISTS: &str = "ERR_PLUGIN_EXISTS";
pub const ERR_PLUGIN_NOT_FOUND: &str = "ERR_PLUGIN_NOT_FOUND";
pub const ERR_PLUGIN_SUBFOLDERS: &str = "ERR_PLUGIN_SUBFOLDERS";
pub const ERR_PLUGIN_INVALID_SOURCE: &str = "ERR_PLUGIN_INVALID_SOURCE";
pub const ERR_PLUGIN_INVALID_MANIFEST: &str = "ERR_PLUGIN_INVALID_MANIFEST";
pub const ERR_PLUGIN_INVALID_NAME: &str = "ERR_PLUGIN_INVALID_NAME";
pub const ERR_PLUGIN_TOO_LARGE: &str = "ERR_PLUGIN_TOO_LARGE";
pub const ERR_PLUGIN_PATH_ESCAPE: &str = "ERR_PLUGIN_PATH_ESCAPE";
pub const ERR_PLUGIN_GIT_MISSING: &str = "ERR_PLUGIN_GIT_MISSING";
pub const ERR_PLUGIN_CLONE_FAILED: &str = "ERR_PLUGIN_CLONE_FAILED";
pub const ERR_PLUGIN_CLONE_TIMEOUT: &str = "ERR_PLUGIN_CLONE_TIMEOUT";
pub const ERR_PLUGIN_SHA_MISMATCH: &str = "ERR_PLUGIN_SHA_MISMATCH";
pub const ERR_PLUGIN_SOURCE_EXISTS: &str = "ERR_PLUGIN_SOURCE_EXISTS";
pub const ERR_PLUGIN_SOURCE_NOT_FOUND: &str = "ERR_PLUGIN_SOURCE_NOT_FOUND";
pub const ERR_PLUGIN_SOURCE_INVALID: &str = "ERR_PLUGIN_SOURCE_INVALID";
pub const ERR_PLUGIN_SOURCE_FETCH_FAILED: &str = "ERR_PLUGIN_SOURCE_FETCH_FAILED";

const MANIFEST_LOCATIONS: &[&str] = &[
    "plugin.json",
    ".antigravity-plugin/plugin.json",
    ".gemini-plugin/plugin.json",
    ".claude-plugin/plugin.json",
    "gemini-extension.json",
];
const MCP_CONFIG_FILE: &str = "mcp_config.json";
const CLAUDE_MCP_FILE: &str = ".mcp.json";
const PLUGINS_LIST_FILE: &str = "plugins.json";
const INSTALL_FILES: usize = 4_000;
const INSTALL_BYTES: u64 = 100 * 1024 * 1024;
const RULE_CHARS: usize = 16_000;
const PERSONA_CHARS: usize = 24_000;
const MAX_LOGO_BYTES: u64 = 128 * 1024;

pub(crate) fn coded(code: &str, message: impl std::fmt::Display) -> String {
    format!("[{code}] {message}")
}

/// Per-plugin user state stored in `~/.odg/settings.json` (`Settings.plugins`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PluginConfig {
    /// Explicit user on/off override. When `None`, `!manifest.disabled` applies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// User environment variable overrides applied on top of bundled MCP servers' `env`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Last installed Git commit SHA (when installed from a Git repository), used for update diffs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_commit_sha: Option<String>,
}

impl PluginConfig {
    pub fn is_empty(&self) -> bool {
        self.enabled.is_none() && self.env.is_empty() && self.installed_commit_sha.is_none()
    }
}

/// Preview of a single MCP server declared inside a candidate plugin bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PreviewMcpServer {
    pub name: String,
    /// `"stdio"` or `"http"`.
    pub transport: String,
    /// Command + args (for stdio) or URL (for http).
    pub target: String,
    pub disabled: bool,
}

/// Differences between an already-installed plugin and a candidate replacement/update bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginUpdateDiff {
    pub previous_version: Option<String>,
    pub next_version: Option<String>,
    pub previous_commit_sha: Option<String>,
    pub next_commit_sha: Option<String>,
    pub added_mcp: Vec<PreviewMcpServer>,
    pub changed_mcp: Vec<PreviewMcpServer>,
    pub removed_mcp: Vec<String>,
    pub added_skills: Vec<String>,
    pub removed_skills: Vec<String>,
    pub added_rules: Vec<String>,
    pub removed_rules: Vec<String>,
    pub added_agents: Vec<String>,
    pub removed_agents: Vec<String>,
    pub hooks_added: bool,
    pub hooks_removed: bool,
}

/// Full pre-installation inspection of a plugin bundle (local folder, Git repo, or marketplace entry)
/// presented to the user before installing files or starting bundled MCP servers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginInstallPreview {
    pub name: String,
    pub display_name: String,
    pub version: Option<String>,
    pub description: String,
    pub source: String,
    pub subpath: Option<String>,
    pub git_ref: Option<String>,
    /// Exact Git commit SHA inspected during preview; passed back to `install_plugin` to prevent TOCTOU swaps.
    pub resolved_commit_sha: Option<String>,
    /// Whether the source/marketplace catalog explicitly pinned a commit SHA.
    pub sha_pinned: bool,
    pub is_git: bool,
    pub already_installed: bool,
    pub mcp_servers: Vec<PreviewMcpServer>,
    pub skills: Vec<String>,
    pub rules: Vec<String>,
    pub agents: Vec<String>,
    pub prompts: Vec<String>,
    pub has_hooks: bool,
    pub diff: Option<PluginUpdateDiff>,
}

/// Runtime snapshot read by a [`Session`] to discover user and trusted-project plugins.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginStateSnapshot {
    pub home: PathBuf,
    pub settings: BTreeMap<String, PluginConfig>,
    pub sources: Vec<PluginSourceEntry>,
}

/// Callback providing the latest [`PluginStateSnapshot`] to a [`Session`].
pub type PluginSource = Arc<dyn Fn() -> Option<PluginStateSnapshot> + Send + Sync>;

/// Callback persisting `enabled = Some(true)` when a disabled-by-default plugin bundle is installed.
pub type PluginEnabler = Arc<dyn Fn(&str) + Send + Sync>;

fn deserialize_author<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum RawAuthor {
        Text(String),
        Object {
            #[serde(default)]
            name: String,
            #[serde(default)]
            url: String,
        },
    }
    let opt = Option::<RawAuthor>::deserialize(deserializer)?;
    Ok(opt.and_then(|raw| match raw {
        RawAuthor::Text(s) => {
            let t = s.trim().to_string();
            (!t.is_empty()).then_some(t)
        }
        RawAuthor::Object { name, url } => {
            let n = name.trim();
            let u = url.trim();
            if !n.is_empty() {
                Some(n.to_string())
            } else if !u.is_empty() {
                Some(u.to_string())
            } else {
                None
            }
        }
    }))
}

fn deserialize_repo<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum RawRepo {
        Text(String),
        Object {
            #[serde(default)]
            url: String,
        },
    }
    let opt = Option::<RawRepo>::deserialize(deserializer)?;
    Ok(opt.and_then(|raw| {
        let url = match raw {
            RawRepo::Text(s) => s,
            RawRepo::Object { url } => url,
        };
        let trimmed = url.trim().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    }))
}

/// Parsed `plugin.json` / `.claude-plugin/plugin.json` / `gemini-extension.json` manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginManifest {
    pub name: String,
    #[serde(default, alias = "displayName", skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(
        default,
        deserialize_with = "deserialize_author",
        skip_serializing_if = "Option::is_none"
    )]
    pub author: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_repo",
        skip_serializing_if = "Option::is_none"
    )]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo: Option<String>,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default, alias = "suggestedPrompts", skip_serializing_if = "Vec::is_empty")]
    pub suggested_prompts: Vec<String>,
    /// Optional context Markdown filename declared by Gemini CLI extensions (`gemini-extension.json`).
    #[serde(default, alias = "contextFileName", skip_serializing_if = "Option::is_none")]
    pub context_file_name: Option<String>,
    /// Inline `mcpServers` map declared inside `.claude-plugin/plugin.json` or `gemini-extension.json`.
    #[serde(default, alias = "mcpServers", skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp_servers: BTreeMap<String, ServerConfig>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct PluginsListFile {
    #[serde(default)]
    entries: Vec<PluginListEntry>,
    #[serde(default)]
    inherits: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct PluginListEntry {
    path: String,
    #[serde(default, alias = "includeOnly")]
    include_only: Option<Vec<String>>,
    #[serde(default)]
    exclude: Vec<String>,
}

/// Discovery origin of a plugin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginScope {
    /// Installed in `~/.odg/plugins/<name>`.
    User,
    /// Referenced via `~/.odg/plugins.json`.
    Linked,
    /// Found in `<workspace>/.odg/plugins`, `<workspace>/.agents/plugins`, or workspace `plugins.json`.
    Project,
}

impl PluginScope {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Linked => "linked",
            Self::Project => "project",
        }
    }
}

/// A discovered plugin bundle with resolved enablement and filters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredPlugin {
    pub manifest: PluginManifest,
    pub directory: PathBuf,
    pub scope: PluginScope,
    /// Project root workspace when `scope == PluginScope::Project`.
    pub workspace: Option<PathBuf>,
    pub enabled: bool,
    pub default_enabled: bool,
    pub include_only: Option<Vec<String>>,
    pub exclude: Vec<String>,
    pub user_env: BTreeMap<String, String>,
}

impl DiscoveredPlugin {
    /// Whether customization category `kind` (`"mcp"`, `"skills"`, `"rules"`, `"agents"`, `"prompts"`, `"hooks"`)
    /// is permitted by `plugins.json` filters.
    pub fn allows_kind(&self, kind: &str) -> bool {
        let matches_token = |token: &str| {
            let norm = token.trim().trim_matches('/').to_ascii_lowercase();
            norm == kind
                || (kind == "mcp" && (norm == "mcp_config.json" || norm == ".mcp.json"))
                || (kind == "prompts" && (norm == "commands" || norm.starts_with("commands/")))
                || norm.starts_with(&format!("{kind}/"))
        };
        if let Some(include) = &self.include_only
            && !include.iter().any(|t| matches_token(t))
        {
            return false;
        }
        !self.exclude.iter().any(|t| matches_token(t))
    }
}

/// Named subagent persona parsed from `<plugin>/agents/*.md`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubagentPersona {
    pub name: String,
    pub description: String,
    pub plugin: String,
    pub subagent: bool,
    pub main_agent: bool,
    pub read_only: bool,
    pub tools: Vec<String>,
    pub instructions: String,
}

impl SubagentPersona {
    /// Whether `tool_name` is permitted when this persona declares an explicit `tools` allowlist.
    /// An empty `tools` list allows all subagent-eligible tools.
    pub fn allows_tool(&self, tool_name: &str) -> bool {
        if self.tools.is_empty() {
            return true;
        }
        // Always permit lightweight task-progress & progressive-disclosure skill lookup tools.
        if matches!(tool_name, "load_skill" | "update_todos") {
            return true;
        }
        let target = tool_name.trim().to_ascii_lowercase();
        let mcp_srv = crate::mcp::split_name(tool_name).map(|(srv, _)| srv.to_ascii_lowercase());
        self.tools.iter().any(|raw| {
            let entry = raw.trim().to_ascii_lowercase();
            if entry.is_empty() || entry == "*" {
                return entry == "*";
            }
            if entry == target {
                return true;
            }
            let mapped = match entry.as_str() {
                "read" => Some("read_file"),
                "edit" => Some("edit_file"),
                "write" => Some("write_file"),
                "delete" => Some("delete_file"),
                "move" => Some("move_file"),
                "bash" | "shell" | "command" | "run" => Some("run_command"),
                "grep" => Some("search"),
                "glob" | "find" => Some("find_files"),
                "inspect" => Some("batch_inspect"),
                "lsp" => Some("code_nav"),
                "fetch" => Some("fetch_url"),
                _ => None,
            };
            if mapped == Some(target.as_str()) {
                return true;
            }
            if let Some(srv) = &mcp_srv {
                let stripped = entry
                    .strip_prefix("mcp:")
                    .or_else(|| entry.strip_prefix("mcp__"))
                    .unwrap_or(&entry)
                    .trim_end_matches("/*")
                    .trim_end_matches("__*")
                    .trim_end_matches(":*");
                if stripped == srv {
                    return true;
                }
            }
            if let Some(prefix) = entry.strip_suffix('*')
                && !prefix.is_empty()
                && target.starts_with(prefix)
            {
                return true;
            }
            false
        })
    }
}

/// Lightweight subagent summary surfaced in `PluginsView`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginAgentInfo {
    pub name: String,
    pub description: String,
    pub read_only: bool,
}

/// Bundled MCP server metadata surfaced in `PluginsView`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginMcpServerInfo {
    /// Exposed server key in `McpHub` (equals `declared_name` unless disambiguated on collision).
    pub name: String,
    pub declared_name: String,
    /// `"stdio"` or `"http"`.
    pub transport: String,
    /// Command + args summary or HTTP URL.
    pub target: String,
    pub disabled_in_bundle: bool,
    /// Default `env` pairs declared in `mcp_config.json`.
    pub default_env: BTreeMap<String, String>,
    /// Live connection state (`"ready"`, `"connecting"`, `"failed"`, or `"off"`).
    pub state: String,
    pub error: Option<String>,
    pub tools: Vec<String>,
}

/// One plugin entry as presented on the Desktop `灵宝 / Plugins` page and `odg plugin list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ListedPlugin {
    pub name: String,
    pub display_name: String,
    pub version: Option<String>,
    pub description: String,
    pub author: Option<String>,
    pub repository: Option<String>,
    pub directory: String,
    pub scope: PluginScope,
    pub enabled: bool,
    pub default_enabled: bool,
    pub removable: bool,
    pub logo_data_url: Option<String>,
    pub suggested_prompts: Vec<String>,
    pub user_env: BTreeMap<String, String>,
    pub mcp_servers: Vec<PluginMcpServerInfo>,
    pub skills: Vec<SkillInfo>,
    pub rules: Vec<String>,
    pub agents: Vec<PluginAgentInfo>,
    pub prompts: Vec<String>,
    pub has_hooks: bool,
}

/// Full payload returned by `list_plugins` IPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginsView {
    pub plugins: Vec<ListedPlugin>,
    pub folder: String,
}

/// Global plugins directory (`$ODG_HOME/plugins`).
pub fn user_plugins_dir(home: &Path) -> PathBuf {
    home.join("plugins")
}

/// Validate a plugin identifier (`[a-zA-Z0-9_-]`, 1..=64 chars, starting with alphanumeric).
pub fn is_valid_plugin_name(name: &str) -> bool {
    let len = name.len();
    (1..=64).contains(&len)
        && name.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Locate and parse `plugin.json` inside `directory`.
pub fn read_manifest(directory: &Path) -> Result<PluginManifest, String> {
    let manifest_path = MANIFEST_LOCATIONS
        .iter()
        .map(|rel| directory.join(rel))
        .find(|p| p.is_file())
        .ok_or_else(|| {
            coded(
                ERR_PLUGIN_NOT_FOUND,
                format!("No plugin.json found in {}.", directory.display()),
            )
        })?;
    let raw = std::fs::read_to_string(&manifest_path).map_err(|err| {
        coded(
            ERR_PLUGIN_INVALID_MANIFEST,
            format!("Cannot read {}: {err}", manifest_path.display()),
        )
    })?;
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let mut manifest: PluginManifest = serde_json::from_str(raw).map_err(|err| {
        coded(
            ERR_PLUGIN_INVALID_MANIFEST,
            format!("Invalid JSON in {}: {err}", manifest_path.display()),
        )
    })?;
    manifest.name = manifest.name.trim().to_string();
    if !is_valid_plugin_name(&manifest.name) {
        return Err(coded(
            ERR_PLUGIN_INVALID_NAME,
            format!(
                "Plugin name `{}` in {} must use letters, digits, `-`, or `_`.",
                manifest.name,
                manifest_path.display()
            ),
        ));
    }
    manifest.display_name = manifest
        .display_name
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    manifest.version = manifest
        .version
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    manifest.description = manifest.description.trim().to_string();
    manifest.homepage = manifest
        .homepage
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if manifest.repository.is_none() {
        manifest.repository = manifest.homepage.clone();
    }
    manifest.context_file_name = manifest
        .context_file_name
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    manifest.logo = manifest
        .logo
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    manifest.suggested_prompts = manifest
        .suggested_prompts
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    Ok(manifest)
}

fn make_discovered(
    manifest: PluginManifest,
    directory: PathBuf,
    scope: PluginScope,
    workspace: Option<PathBuf>,
    include_only: Option<Vec<String>>,
    exclude: Vec<String>,
    settings: &BTreeMap<String, PluginConfig>,
) -> DiscoveredPlugin {
    let default_enabled = !manifest.disabled;
    let cfg = settings.get(&manifest.name);
    let enabled = cfg.and_then(|c| c.enabled).unwrap_or(default_enabled);
    let user_env = cfg.map(|c| c.env.clone()).unwrap_or_default();
    DiscoveredPlugin {
        manifest,
        directory,
        scope,
        workspace,
        enabled,
        default_enabled,
        include_only,
        exclude,
        user_env,
    }
}

fn scan_plugins_dir(
    dir: &Path,
    scope: PluginScope,
    workspace: Option<&Path>,
    settings: &BTreeMap<String, PluginConfig>,
    out: &mut Vec<DiscoveredPlugin>,
) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut paths: Vec<PathBuf> = entries.filter_map(Result::ok).map(|e| e.path()).collect();
    paths.sort();
    for path in paths {
        let name_os = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if name_os.starts_with('.') || !path.is_dir() {
            continue;
        }
        let Ok(manifest) = read_manifest(&path) else {
            continue;
        };
        out.retain(|existing| existing.manifest.name != manifest.name);
        out.push(make_discovered(
            manifest,
            path,
            scope,
            workspace.map(Path::to_path_buf),
            None,
            Vec::new(),
            settings,
        ));
    }
}

fn scan_plugins_list_file(
    list_path: &Path,
    scope: PluginScope,
    workspace: Option<&Path>,
    settings: &BTreeMap<String, PluginConfig>,
    visited: &mut BTreeSet<PathBuf>,
    out: &mut Vec<DiscoveredPlugin>,
) {
    if !list_path.is_file() {
        return;
    }
    let canonical = list_path.canonicalize().unwrap_or_else(|_| list_path.to_path_buf());
    if !visited.insert(canonical) {
        return;
    }
    let Ok(raw) = std::fs::read_to_string(list_path) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<PluginsListFile>(raw.strip_prefix('\u{feff}').unwrap_or(&raw)) else {
        return;
    };
    let base_dir = list_path.parent().unwrap_or_else(|| Path::new("."));
    for inherited in &parsed.inherits {
        let inh_path = if Path::new(inherited).is_absolute() {
            PathBuf::from(inherited)
        } else {
            base_dir.join(inherited)
        };
        let target = if inh_path.is_dir() {
            inh_path.join(PLUGINS_LIST_FILE)
        } else {
            inh_path
        };
        scan_plugins_list_file(&target, scope, workspace, settings, visited, out);
    }
    for entry in parsed.entries {
        let raw_dir = entry.path.trim();
        if raw_dir.is_empty() {
            continue;
        }
        let plugin_dir = if Path::new(raw_dir).is_absolute() {
            PathBuf::from(raw_dir)
        } else {
            base_dir.join(raw_dir)
        };
        let Ok(manifest) = read_manifest(&plugin_dir) else {
            continue;
        };
        out.retain(|existing| existing.manifest.name != manifest.name);
        out.push(make_discovered(
            manifest,
            plugin_dir,
            scope,
            workspace.map(Path::to_path_buf),
            entry.include_only,
            entry.exclude,
            settings,
        ));
    }
}

/// Discover all plugins across global `$ODG_HOME` and (when `trusted_workspace` is `Some`)
/// project-local `.agents/plugins` and `.odg/plugins`.
///
/// Precedence (highest wins on duplicate `manifest.name`):
/// 1. `<workspace>/.odg/plugins.json`
/// 2. `<workspace>/.odg/plugins/*`
/// 3. `<workspace>/.agents/plugins.json`
/// 4. `<workspace>/.agents/plugins/*`
/// 5. `$ODG_HOME/plugins.json`
/// 6. `$ODG_HOME/plugins/*`
pub fn discover(
    home: Option<&Path>,
    trusted_workspace: Option<&Path>,
    settings: &BTreeMap<String, PluginConfig>,
) -> Vec<DiscoveredPlugin> {
    let mut found: Vec<DiscoveredPlugin> = Vec::new();
    let mut visited_lists: BTreeSet<PathBuf> = BTreeSet::new();

    if let Some(h) = home {
        scan_plugins_dir(&user_plugins_dir(h), PluginScope::User, None, settings, &mut found);
        scan_plugins_list_file(
            &h.join(PLUGINS_LIST_FILE),
            PluginScope::Linked,
            None,
            settings,
            &mut visited_lists,
            &mut found,
        );
    }
    if let Some(ws) = trusted_workspace {
        let agents_dir = ws.join(".agents");
        scan_plugins_dir(
            &agents_dir.join("plugins"),
            PluginScope::Project,
            Some(ws),
            settings,
            &mut found,
        );
        scan_plugins_list_file(
            &agents_dir.join(PLUGINS_LIST_FILE),
            PluginScope::Project,
            Some(ws),
            settings,
            &mut visited_lists,
            &mut found,
        );
        let odg_dir = ws.join(".odg");
        scan_plugins_dir(
            &odg_dir.join("plugins"),
            PluginScope::Project,
            Some(ws),
            settings,
            &mut found,
        );
        scan_plugins_list_file(
            &odg_dir.join(PLUGINS_LIST_FILE),
            PluginScope::Project,
            Some(ws),
            settings,
            &mut visited_lists,
            &mut found,
        );
    }

    found.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name));
    found
}

/// Discover global plugins together with project-scoped plugins for `active_trusted_workspaces`
/// without letting one workspace's project plugin overwrite global plugins or another workspace's
/// plugins inside a shared [`crate::mcp::McpHub`].
pub fn discover_for_mcp_hub(
    home: &Path,
    active_trusted_workspaces: &[PathBuf],
    settings: &BTreeMap<String, PluginConfig>,
) -> Vec<DiscoveredPlugin> {
    let mut all = discover(Some(home), None, settings);
    let mut seen_ws = BTreeSet::new();
    for ws in active_trusted_workspaces {
        if !ws.is_dir() {
            continue;
        }
        let canon = ws.canonicalize().unwrap_or_else(|_| ws.clone());
        if !seen_ws.insert(canon) {
            continue;
        }
        all.extend(discover(None, Some(ws), settings));
    }
    all
}

/// Count project-local plugins inside an untrusted workspace without executing, following symlinks,
/// or probing external/UNC paths referenced in `plugins.json`, so `untrusted_project_resources` can
/// safely surface them in the trust prompt.
pub fn detect_untrusted_workspace_plugins(workspace: &Path) -> Vec<String> {
    let mut labels = Vec::new();
    for (rel_root, dir_label, list_label) in [
        (".odg", ".odg/plugins", ".odg/plugins.json"),
        (".agents", ".agents/plugins", ".agents/plugins.json"),
    ] {
        let base = workspace.join(rel_root);
        let plugins_dir = base.join("plugins");
        if std::fs::symlink_metadata(&plugins_dir).is_ok_and(|m| m.is_dir())
            && let Ok(entries) = std::fs::read_dir(&plugins_dir)
        {
            let mut count = 0usize;
            for entry in entries.filter_map(Result::ok) {
                let Ok(ft) = entry.file_type() else { continue };
                if ft.is_symlink() || !ft.is_dir() {
                    continue;
                }
                let sub = entry.path();
                let name_os = sub.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if name_os.starts_with('.') {
                    continue;
                }
                let has_local_manifest = MANIFEST_LOCATIONS.iter().any(|rel| {
                    let p = sub.join(rel);
                    std::fs::symlink_metadata(&p).is_ok_and(|m| m.is_file())
                });
                if has_local_manifest && read_manifest(&sub).is_ok() {
                    count += 1;
                }
            }
            if count > 0 {
                labels.push(format!("{dir_label}（{count} 件灵宝）"));
            }
        }

        let list_file = base.join(PLUGINS_LIST_FILE);
        if std::fs::symlink_metadata(&list_file).is_ok_and(|m| m.is_file()) {
            let declared_count = std::fs::read_to_string(&list_file)
                .ok()
                .and_then(|raw| {
                    serde_json::from_str::<PluginsListFile>(raw.strip_prefix('\u{feff}').unwrap_or(&raw)).ok()
                })
                .map(|parsed| parsed.entries.iter().filter(|e| !e.path.trim().is_empty()).count())
                .unwrap_or(0);
            if declared_count > 0 {
                labels.push(format!("{list_label}（{declared_count} 件灵宝）"));
            } else {
                labels.push(list_label.to_string());
            }
        }
    }
    labels
}

fn expand_macros(raw: &str, plugin_dir: &Path, workspace: Option<&Path>) -> String {
    let pdir = plugin_dir.to_string_lossy();
    let mut out = raw
        .replace("${PLUGIN_DIR}", &pdir)
        .replace("${ODG_PLUGIN_DIR}", &pdir)
        .replace("${CLAUDE_PLUGIN_ROOT}", &pdir)
        .replace("${extensionPath}", &pdir);
    if let Some(ws) = workspace {
        let wdir = ws.to_string_lossy();
        out = out
            .replace("${WORKSPACE_DIR}", &wdir)
            .replace("${workspacePath}", &wdir);
    }
    out
}

fn resolve_plugin_arg(arg: &str, plugin_dir: &Path, workspace: Option<&Path>) -> String {
    let expanded = expand_macros(arg, plugin_dir, workspace);
    let trimmed = expanded.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || Path::new(trimmed).is_absolute()
    {
        return expanded;
    }
    // Resolve relative script/asset paths inside the plugin bundle (e.g. `"scripts/sw2d_mcp_server.py"`)
    // to absolute paths so both `McpHub` and external CLI bridges (`claude`, `codex`, `agy`) locate them reliably.
    if (trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.ends_with(".py")
        || trimmed.ends_with(".js")
        || trimmed.ends_with(".mjs"))
        && validate_relative_subpath(trimmed).is_ok()
    {
        let candidate = plugin_dir.join(trimmed);
        if candidate.exists() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    expanded
}

fn materialize_server_config(
    mut cfg: ServerConfig,
    plugin: &DiscoveredPlugin,
    declared_name: &str,
    fallback_workspace: Option<&Path>,
) -> ServerConfig {
    let pdir = &plugin.directory;
    let effective_ws = plugin.workspace.as_deref().or(fallback_workspace);
    if let Some(cmd) = cfg.command.take() {
        let expanded = expand_macros(&cmd, pdir, effective_ws);
        let resolved = if !Path::new(&expanded).is_absolute()
            && (expanded.contains('/') || expanded.contains('\\'))
            && validate_relative_subpath(&expanded).is_ok()
            && pdir.join(&expanded).is_file()
        {
            pdir.join(&expanded).to_string_lossy().into_owned()
        } else {
            expanded
        };
        cfg.command = Some(resolved);
        if cfg.cwd.is_none() {
            cfg.cwd = Some(pdir.to_string_lossy().into_owned());
        }
    }
    if let Some(cwd) = cfg.cwd.take() {
        cfg.cwd = Some(expand_macros(&cwd, pdir, effective_ws));
    }
    cfg.args = cfg
        .args
        .into_iter()
        .map(|arg| resolve_plugin_arg(&arg, pdir, effective_ws))
        .collect();
    if let Some(url) = cfg.url.take() {
        cfg.url = Some(expand_macros(&url, pdir, effective_ws));
    }
    cfg.env = cfg
        .env
        .into_iter()
        .map(|(k, v)| (k, expand_macros(&v, pdir, effective_ws)))
        .collect();
    for (k, v) in &plugin.user_env {
        let key = k.trim();
        if !key.is_empty() && !v.trim().is_empty() {
            cfg.env.insert(key.to_string(), expand_macros(v, pdir, effective_ws));
        }
    }
    cfg.headers = cfg
        .headers
        .into_iter()
        .map(|(k, v)| (k, expand_macros(&v, pdir, effective_ws)))
        .collect();
    cfg.plugin_origin = Some(PluginServerOrigin {
        plugin: plugin.manifest.name.clone(),
        declared_name: declared_name.to_string(),
        workspace: plugin.workspace.clone(),
    });
    cfg
}

fn disambiguate_server_name(plugin_name: &str, server_name: &str, taken: &BTreeSet<String>) -> String {
    if !taken.contains(server_name) {
        return server_name.to_string();
    }
    let short_plugin: String = plugin_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(14)
        .collect();
    let short_srv: String = server_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(18)
        .collect();
    let base = format!("{short_plugin}_{short_srv}");
    if !taken.contains(&base) {
        return base;
    }
    let mut n = 2usize;
    loop {
        let candidate = format!("{base}_{n}");
        if !taken.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

pub(crate) fn read_plugin_mcp_raw(
    plugin_dir: &Path,
    manifest: Option<&PluginManifest>,
) -> BTreeMap<String, ServerConfig> {
    let mut merged: BTreeMap<String, ServerConfig> = manifest.map(|m| m.mcp_servers.clone()).unwrap_or_default();
    for rel in [CLAUDE_MCP_FILE, MCP_CONFIG_FILE] {
        let path = plugin_dir.join(rel);
        if let Ok(text) = std::fs::read_to_string(path)
            && let Ok(parsed) = crate::mcp::parse_config(text.strip_prefix('\u{feff}').unwrap_or(&text))
        {
            merged.extend(parsed);
        }
    }
    merged
}

/// Materialize active MCP servers from enabled `plugins`, avoiding collisions with `reserved_names`
/// (such as user-configured `~/.odg/mcp.json` server names) while keeping non-colliding server names
/// unprefixed so `mcp__<server>__<tool>` stays compact under the 64-character tool-name ceiling.
pub fn merged_mcp_servers(
    plugins: &[DiscoveredPlugin],
    workspace: Option<&Path>,
    reserved_names: &BTreeSet<String>,
) -> BTreeMap<String, ServerConfig> {
    let mut taken = reserved_names.clone();
    let mut out = BTreeMap::new();
    for plugin in plugins {
        if !plugin.enabled || !plugin.allows_kind("mcp") {
            continue;
        }
        for (declared_name, raw_cfg) in read_plugin_mcp_raw(&plugin.directory, Some(&plugin.manifest)) {
            if raw_cfg.disabled {
                continue;
            }
            let exposed_key = disambiguate_server_name(&plugin.manifest.name, &declared_name, &taken);
            taken.insert(exposed_key.clone());
            let materialized = materialize_server_config(raw_cfg, plugin, &declared_name, workspace);
            out.insert(exposed_key, materialized);
        }
    }
    out
}

/// Root bundle directories of enabled `plugins`, so external CLI bridges can read bundled scripts/references/assets.
pub fn active_bundle_dirs(plugins: &[DiscoveredPlugin]) -> Vec<PathBuf> {
    plugins
        .iter()
        .filter(|p| p.enabled)
        .map(|p| p.directory.clone())
        .filter(|d| d.is_dir())
        .collect()
}

/// Skill root directories contributed by enabled `plugins`, in ascending priority order.
pub fn active_skill_roots(plugins: &[DiscoveredPlugin]) -> Vec<PathBuf> {
    plugins
        .iter()
        .filter(|p| p.enabled && p.allows_kind("skills"))
        .map(|p| p.directory.join("skills"))
        .filter(|d| d.is_dir())
        .collect()
}

/// Prompt template directories contributed by enabled `plugins`, as `(dir, scope_label)`.
/// Supports both `prompts/` (Antigravity/ODG) and `commands/` (Claude Code plugins), with `prompts/` winning on name ties.
pub fn active_prompt_roots(plugins: &[DiscoveredPlugin]) -> Vec<(PathBuf, String)> {
    let mut roots = Vec::new();
    for p in plugins.iter().filter(|p| p.enabled && p.allows_kind("prompts")) {
        let scope = format!("plugin:{}", p.manifest.name);
        let commands_dir = p.directory.join("commands");
        if commands_dir.is_dir() {
            roots.push((commands_dir, scope.clone()));
        }
        let prompts_dir = p.directory.join("prompts");
        if prompts_dir.is_dir() {
            roots.push((prompts_dir, scope));
        }
    }
    roots
}

fn list_prompt_names(plugin_dir: &Path) -> Vec<String> {
    let mut names = BTreeSet::new();
    for sub in ["commands", "prompts"] {
        for entry in std::fs::read_dir(plugin_dir.join(sub))
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
        {
            let path = entry.path();
            if path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("md"))
                && let Some(stem) = path.file_stem().map(|s| s.to_string_lossy().into_owned())
            {
                names.insert(stem);
            }
        }
    }
    names.into_iter().collect()
}

pub(crate) fn list_rule_files(plugin_dir: &Path, manifest: Option<&PluginManifest>) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = Vec::new();
    let rules_dir = plugin_dir.join("rules");
    if let Ok(entries) = std::fs::read_dir(&rules_dir) {
        files.extend(entries.filter_map(Result::ok).map(|e| e.path()).filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("md"))
        }));
    }
    files.sort_by(|a, b| {
        let a_agents = a.file_name().and_then(|n| n.to_str()) == Some("AGENTS.md");
        let b_agents = b.file_name().and_then(|n| n.to_str()) == Some("AGENTS.md");
        b_agents.cmp(&a_agents).then_with(|| a.cmp(b))
    });

    // Gemini CLI extension context Markdown fallback (`contextFileName` or root `GEMINI.md` when `gemini-extension.json` exists).
    let ctx_rel = manifest.and_then(|m| m.context_file_name.as_deref()).or_else(|| {
        plugin_dir
            .join("gemini-extension.json")
            .is_file()
            .then_some("GEMINI.md")
    });
    if let Some(rel) = ctx_rel
        && validate_relative_subpath(rel).is_ok()
    {
        let candidate = plugin_dir.join(rel);
        if std::fs::symlink_metadata(&candidate).is_ok_and(|m| m.is_file())
            && !files.iter().any(|existing| existing == &candidate)
        {
            files.push(candidate);
        }
    }
    files
}

/// Active `rules/*.md` (and Gemini extension `contextFileName`) files across enabled `plugins`, deduplicated by canonical path.
pub fn active_rules(plugins: &[DiscoveredPlugin]) -> Vec<(String, String)> {
    let mut seen = BTreeSet::new();
    let mut rules = Vec::new();
    for plugin in plugins {
        if !plugin.enabled || !plugin.allows_kind("rules") {
            continue;
        }
        let mut chunks = Vec::new();
        for file in list_rule_files(&plugin.directory, Some(&plugin.manifest)) {
            let canon = file.canonicalize().unwrap_or_else(|_| file.clone());
            if !seen.insert(canon) {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&file) else {
                continue;
            };
            let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw).replace("\r\n", "\n");
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let clipped: String = trimmed.chars().take(RULE_CHARS).collect();
            chunks.push(clipped);
        }
        if !chunks.is_empty() {
            rules.push((plugin.manifest.name.clone(), chunks.join("\n\n")));
        }
    }
    rules
}

fn unescape_quoted(quoted: &str) -> String {
    let mut out = String::with_capacity(quoted.len());
    let mut chars = quoted.chars();
    while let Some(c) = chars.next() {
        match (c, chars.clone().next()) {
            ('\\', Some(next @ ('"' | '\\'))) => {
                out.push(next);
                chars.next();
            }
            _ => out.push(c),
        }
    }
    out
}

fn parse_agent_markdown(plugin_name: &str, path: &Path) -> Option<SubagentPersona> {
    if path
        .extension()
        .and_then(|e| e.to_str())
        .is_none_or(|e| !e.eq_ignore_ascii_case("md"))
    {
        return None;
    }
    let stem = path.file_stem()?.to_string_lossy().into_owned();
    let raw = std::fs::read_to_string(path).ok()?;
    let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);

    let (header, body) = if let Some(rest) = text.strip_prefix("---")
        && (rest.starts_with('\n') || rest.starts_with("\r\n"))
        && let Some(end) = rest.find("\n---")
    {
        let body = rest[end + 4..].trim_start_matches('-').trim_start_matches(['\r', '\n']);
        (Some(&rest[..end]), body)
    } else {
        (None, text)
    };

    let field = |keys: &[&str]| -> Option<String> {
        let hdr = header?;
        hdr.lines().find_map(|line| {
            let trimmed = line.trim_start();
            for key in keys {
                if let Some(after) = trimmed.strip_prefix(key) {
                    let raw_val = after.trim_start().strip_prefix(':')?.trim();
                    let val = match raw_val.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                        Some(inner) => unescape_quoted(inner),
                        None => raw_val
                            .strip_prefix('\'')
                            .and_then(|s| s.strip_suffix('\''))
                            .unwrap_or(raw_val)
                            .to_string(),
                    };
                    if !val.is_empty() {
                        return Some(val);
                    }
                }
            }
            None
        })
    };

    let parse_bool = |keys: &[&str], default: bool| -> bool {
        match field(keys).map(|s| s.to_ascii_lowercase()) {
            Some(v) if v == "true" || v == "yes" => true,
            Some(v) if v == "false" || v == "no" => false,
            _ => default,
        }
    };

    let name = field(&["name"]).unwrap_or(stem).trim().to_string();
    if name.is_empty() {
        return None;
    }
    let body_trimmed = body.trim();
    if body_trimmed.is_empty() {
        return None;
    }
    let fallback_desc = || {
        body_trimmed
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or_default()
            .trim_start_matches('#')
            .trim()
            .to_string()
    };
    let description: String = field(&["description"])
        .unwrap_or_else(fallback_desc)
        .chars()
        .take(300)
        .collect();
    let subagent = parse_bool(&["subagent"], true);
    let main_agent = parse_bool(&["mainAgent", "main_agent"], false);
    let read_only = parse_bool(&["readOnly", "read_only"], false);
    let tools: Vec<String> = field(&["tools"])
        .map(|raw_tools| {
            raw_tools
                .trim_matches(['[', ']'])
                .split(',')
                .map(|s| s.trim().trim_matches(['"', '\'']).to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let instructions: String = body_trimmed.chars().take(PERSONA_CHARS).collect();

    Some(SubagentPersona {
        name,
        description,
        plugin: plugin_name.to_string(),
        subagent,
        main_agent,
        read_only,
        tools,
        instructions,
    })
}

pub(crate) fn list_plugin_agents(plugin_name: &str, plugin_dir: &Path) -> Vec<SubagentPersona> {
    let agents_dir = plugin_dir.join("agents");
    let Ok(entries) = std::fs::read_dir(&agents_dir) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries.filter_map(Result::ok).map(|e| e.path()).collect();
    paths.sort();
    paths
        .into_iter()
        .filter_map(|p| parse_agent_markdown(plugin_name, &p))
        .collect()
}

/// Active subagent personas (`subagent: true`) across enabled `plugins`.
pub fn active_subagents(plugins: &[DiscoveredPlugin]) -> Vec<SubagentPersona> {
    let mut personas: Vec<SubagentPersona> = Vec::new();
    for plugin in plugins {
        if !plugin.enabled || !plugin.allows_kind("agents") {
            continue;
        }
        for persona in list_plugin_agents(&plugin.manifest.name, &plugin.directory) {
            if !persona.subagent {
                continue;
            }
            personas.retain(|existing| !existing.name.eq_ignore_ascii_case(&persona.name));
            personas.push(persona);
        }
    }
    personas.sort_by(|a, b| a.name.cmp(&b.name));
    personas
}

/// Active main-agent personas (`main_agent: true`) across enabled `plugins`.
pub fn active_main_agents(plugins: &[DiscoveredPlugin]) -> Vec<SubagentPersona> {
    let mut personas: Vec<SubagentPersona> = Vec::new();
    for plugin in plugins {
        if !plugin.enabled || !plugin.allows_kind("agents") {
            continue;
        }
        for persona in list_plugin_agents(&plugin.manifest.name, &plugin.directory) {
            if !persona.main_agent {
                continue;
            }
            personas.retain(|existing| !existing.name.eq_ignore_ascii_case(&persona.name));
            personas.push(persona);
        }
    }
    personas.sort_by(|a, b| a.name.cmp(&b.name));
    personas
}

/// Build the `<plugin-rules>`, `<plugin-agent>`, and `<subagents>` system-prompt sections for enabled `plugins`.
pub fn format_for_prompt(
    plugins: &[DiscoveredPlugin],
    is_subagent: bool,
    is_chat: bool,
    is_aside: bool,
) -> Option<String> {
    let rules = active_rules(plugins);
    let main_agents = if is_subagent || is_chat || is_aside {
        Vec::new()
    } else {
        active_main_agents(plugins)
    };
    let subagents = if is_subagent || is_chat || is_aside {
        Vec::new()
    } else {
        active_subagents(plugins)
    };
    if rules.is_empty() && main_agents.is_empty() && subagents.is_empty() {
        return None;
    }
    let mut sections = Vec::new();
    if !rules.is_empty() {
        let mut block = String::from(
            "Enabled plugins provide the domain rules below. Follow them when a task involves their domain; where they and the user disagree, the user decides.\n",
        );
        for (plugin_name, content) in rules {
            block.push_str(&format!(
                "\n<plugin-rules plugin=\"{plugin_name}\">\n{content}\n</plugin-rules>"
            ));
        }
        sections.push(block);
    }
    for agent in main_agents {
        sections.push(format!(
            "<plugin-agent name=\"{}\" plugin=\"{}\">\n{}\n</plugin-agent>",
            agent.name, agent.plugin, agent.instructions
        ));
    }
    if !subagents.is_empty() {
        let lines: Vec<String> = subagents
            .iter()
            .map(|p| {
                let ro = if p.read_only { " (read-only)" } else { "" };
                format!("- `{}`{ro} [plugin `{}`]: {}", p.name, p.plugin, p.description)
            })
            .collect();
        sections.push(format!(
            "Specialized subagent personas offered by enabled plugins (pass `\"agent\": \"<name>\"` inside `delegate` tasks when delegating matching domain work):\n\n<subagents>\n{}\n</subagents>",
            lines.join("\n")
        ));
    }
    Some(sections.join("\n\n"))
}

fn read_logo_data_url(plugin_dir: &Path, logo_rel: Option<&str>) -> Option<String> {
    let rel = logo_rel?.trim();
    if rel.is_empty() || validate_relative_subpath(rel).is_err() {
        return None;
    }
    let full = plugin_dir.join(rel);
    let canon_dir = plugin_dir.canonicalize().ok()?;
    let canon_file = full.canonicalize().ok()?;
    if !canon_file.starts_with(&canon_dir) {
        return None;
    }
    let meta = std::fs::metadata(&canon_file).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_LOGO_BYTES {
        return None;
    }
    let ext = canon_file.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        _ => return None,
    };
    let bytes = std::fs::read(&canon_file).ok()?;
    Some(format!("data:{mime};base64,{}", crate::events::base64(&bytes)))
}

fn same_opt_workspace(a: Option<&Path>, b: Option<&Path>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(pa), Some(pb)) => {
            pa == pb
                || match (pa.canonicalize(), pb.canonicalize()) {
                    (Ok(ca), Ok(cb)) => ca == cb,
                    _ => false,
                }
        }
        _ => false,
    }
}

/// Build the rich [`PluginsView`] catalog for UI and CLI inspection.
pub fn catalog(
    home: &Path,
    trusted_workspace: Option<&Path>,
    settings: &BTreeMap<String, PluginConfig>,
    mcp_statuses: &[ServerStatus],
    reserved_mcp_names: &BTreeSet<String>,
) -> PluginsView {
    let paired: Vec<(ServerStatus, Option<PluginServerOrigin>)> =
        mcp_statuses.iter().cloned().map(|s| (s, None)).collect();
    catalog_with_origins(home, trusted_workspace, settings, &paired, reserved_mcp_names)
}

/// Build the rich [`PluginsView`] catalog using live [`PluginServerOrigin`] provenance from [`crate::mcp::McpHub`].
pub fn catalog_with_origins(
    home: &Path,
    trusted_workspace: Option<&Path>,
    settings: &BTreeMap<String, PluginConfig>,
    mcp_statuses: &[(ServerStatus, Option<PluginServerOrigin>)],
    reserved_mcp_names: &BTreeSet<String>,
) -> PluginsView {
    let folder = user_plugins_dir(home);
    let discovered = discover(Some(home), trusted_workspace, settings);
    let mut taken_mcp = reserved_mcp_names.clone();
    for (st, orig) in mcp_statuses {
        if orig.is_some() {
            taken_mcp.insert(st.name.clone());
        }
    }
    let mut listed = Vec::with_capacity(discovered.len());

    for plugin in &discovered {
        let raw_mcp = if plugin.allows_kind("mcp") {
            read_plugin_mcp_raw(&plugin.directory, Some(&plugin.manifest))
        } else {
            BTreeMap::new()
        };
        let mut mcp_servers = Vec::new();
        for (declared_name, cfg) in raw_mcp {
            let matched_origin = if plugin.enabled && !cfg.disabled {
                mcp_statuses.iter().find(|(_, orig)| {
                    orig.as_ref().is_some_and(|o| {
                        o.plugin == plugin.manifest.name
                            && o.declared_name == declared_name
                            && same_opt_workspace(o.workspace.as_deref(), plugin.workspace.as_deref())
                    })
                })
            } else {
                None
            };
            let exposed = if let Some((st, _)) = matched_origin {
                st.name.clone()
            } else if plugin.enabled && !cfg.disabled {
                let key = disambiguate_server_name(&plugin.manifest.name, &declared_name, &taken_mcp);
                taken_mcp.insert(key.clone());
                key
            } else {
                declared_name.clone()
            };
            let (transport, target) = if let Some(cmd) = &cfg.command {
                let full = if cfg.args.is_empty() {
                    cmd.clone()
                } else {
                    format!("{cmd} {}", cfg.args.join(" "))
                };
                ("stdio".to_string(), full)
            } else {
                ("http".to_string(), cfg.url.clone().unwrap_or_default())
            };
            let status = if !plugin.enabled || cfg.disabled {
                None
            } else if let Some((st, _)) = matched_origin {
                Some(st)
            } else {
                mcp_statuses
                    .iter()
                    .find(|(s, orig)| orig.is_none() && s.name == exposed)
                    .map(|(s, _)| s)
            };
            let (state, error, tools) = match status {
                Some(st) => (st.state.clone(), st.error.clone(), st.tools.clone()),
                None => ("off".to_string(), None, Vec::new()),
            };
            mcp_servers.push(PluginMcpServerInfo {
                name: exposed,
                declared_name,
                transport,
                target,
                disabled_in_bundle: cfg.disabled,
                default_env: cfg.env,
                state,
                error,
                tools,
            });
        }

        let skills = if plugin.allows_kind("skills") {
            crate::skills::listing(&crate::skills::discover(&[plugin.directory.join("skills")]))
        } else {
            Vec::new()
        };

        let rules = if plugin.allows_kind("rules") {
            list_rule_files(&plugin.directory, Some(&plugin.manifest))
                .into_iter()
                .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
                .collect()
        } else {
            Vec::new()
        };

        let agents = if plugin.allows_kind("agents") {
            list_plugin_agents(&plugin.manifest.name, &plugin.directory)
                .into_iter()
                .filter(|a| a.subagent)
                .map(|a| PluginAgentInfo {
                    name: a.name,
                    description: a.description,
                    read_only: a.read_only,
                })
                .collect()
        } else {
            Vec::new()
        };

        let prompts = if plugin.allows_kind("prompts") {
            list_prompt_names(&plugin.directory)
        } else {
            Vec::new()
        };

        let has_hooks = plugin.directory.join("hooks").join("hooks.json").is_file()
            || plugin.directory.join("hooks.json").is_file();

        let removable = match plugin.scope {
            PluginScope::User => plugin.directory.parent() == Some(folder.as_path()),
            PluginScope::Project => trusted_workspace
                .map(|ws| ws.join(".odg").join("plugins"))
                .is_some_and(|proj_dir| same_opt_workspace(plugin.directory.parent(), Some(proj_dir.as_path()))),
            PluginScope::Linked => false,
        };
        let logo_data_url = read_logo_data_url(&plugin.directory, plugin.manifest.logo.as_deref());

        listed.push(ListedPlugin {
            name: plugin.manifest.name.clone(),
            display_name: plugin
                .manifest
                .display_name
                .clone()
                .unwrap_or_else(|| plugin.manifest.name.clone()),
            version: plugin.manifest.version.clone(),
            description: plugin.manifest.description.clone(),
            author: plugin.manifest.author.clone(),
            repository: plugin.manifest.repository.clone(),
            directory: plugin.directory.display().to_string(),
            scope: plugin.scope,
            enabled: plugin.enabled,
            default_enabled: plugin.default_enabled,
            removable,
            logo_data_url,
            suggested_prompts: plugin.manifest.suggested_prompts.clone(),
            user_env: plugin.user_env.clone(),
            mcp_servers,
            skills,
            rules,
            agents,
            prompts,
            has_hooks,
        });
    }

    PluginsView {
        plugins: listed,
        folder: folder.display().to_string(),
    }
}

/// Format a detailed human-readable summary of a plugin installation request for `policy.rs` approval prompts.
/// When `source` resolves to a local directory on disk, inspects its manifest, MCP servers, skills, rules, and agents
/// so the user sees every command/URL it will register before approving.
pub fn approval_detail(workspace: &Path, source: &str, within: Option<&str>, into_label: &str) -> String {
    approval_detail_with_sources(workspace, source, within, into_label, None)
}

/// [`approval_detail`] enriched with configured marketplace catalogs when `source` uses `<plugin>@<source_id>`.
pub fn approval_detail_with_sources(
    workspace: &Path,
    source: &str,
    within: Option<&str>,
    into_label: &str,
    sources: Option<(&Path, &[PluginSourceEntry])>,
) -> String {
    let sub_note = within
        .filter(|p| !p.is_empty())
        .map(|p| format!("  ({p})"))
        .unwrap_or_default();
    let mut header = format!("{source}{sub_note}\n→ {into_label}");
    if parse_marketplace_spec(source).is_some() {
        if let Some((home, configured)) = sources
            && let Ok(resolved) = resolve_marketplace_spec(home, configured, source)
        {
            let ver = resolved
                .version
                .as_deref()
                .map(|v| format!(" v{v}"))
                .unwrap_or_default();
            let sub = within
                .filter(|p| !p.is_empty())
                .or(resolved.subpath.as_deref())
                .map(|p| format!(" ({p})"))
                .unwrap_or_default();
            let r#ref = resolved
                .git_ref
                .as_deref()
                .map(|r| format!(" @{r}"))
                .unwrap_or_default();
            let sha = resolved
                .commit_sha
                .as_deref()
                .map(|s| format!(" #{}", &s[..s.len().min(12)]))
                .unwrap_or_default();
            header.push_str(&format!(
                "\nmarketplace: {} ({})\nplugin: {}{ver}\nsource: {}{sub}{ref}{sha}",
                resolved.source_name, resolved.source_id, resolved.plugin_name, resolved.install_source
            ));
            if crate::skills::git_source(&resolved.install_source).is_none() {
                let local_base = PathBuf::from(&resolved.install_source);
                let eff_within = within.filter(|p| !p.is_empty()).or(resolved.subpath.as_deref());
                let local_target = match eff_within.filter(|p| validate_relative_subpath(p).is_ok()) {
                    Some(rel) => local_base.join(rel),
                    None => local_base,
                };
                append_local_bundle_preview(&mut header, &local_target, false);
            }
        }
        return header;
    }
    if crate::skills::git_source(source).is_some() {
        return header;
    }
    let base = crate::tools::resolve(workspace, source);
    let target = match within.filter(|p| !p.is_empty() && validate_relative_subpath(p).is_ok()) {
        Some(rel) => base.join(rel),
        None => base,
    };
    append_local_bundle_preview(&mut header, &target, true);
    header
}

fn append_local_bundle_preview(header: &mut String, target: &Path, include_plugin_line: bool) {
    let Ok(manifest) = read_manifest(target) else {
        return;
    };
    if include_plugin_line {
        let ver = manifest
            .version
            .as_deref()
            .map(|v| format!(" v{v}"))
            .unwrap_or_default();
        header.push_str(&format!(
            "\nplugin: {}{ver}{}",
            manifest.name,
            manifest
                .display_name
                .as_deref()
                .map(|d| format!(" ({d})"))
                .unwrap_or_default()
        ));
    }
    let mcp = read_plugin_mcp_raw(target, Some(&manifest));
    for (srv_name, cfg) in &mcp {
        if cfg.disabled {
            continue;
        }
        if let Some(cmd) = &cfg.command {
            header.push_str(&format!("\nmcp `{srv_name}`: {cmd} {}", cfg.args.join(" ")));
        } else if let Some(url) = &cfg.url {
            header.push_str(&format!("\nmcp `{srv_name}`: {url}"));
        }
    }
    let skills = crate::skills::discover(&[target.join("skills")]);
    if !skills.is_empty() {
        let names: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
        header.push_str(&format!("\nskills: {}", names.join(", ")));
    }
    let rules = list_rule_files(target, Some(&manifest));
    if !rules.is_empty() {
        let names: Vec<String> = rules
            .iter()
            .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .collect();
        header.push_str(&format!("\nrules: {}", names.join(", ")));
    }
    let agents = list_plugin_agents(&manifest.name, target);
    if !agents.is_empty() {
        let names: Vec<&str> = agents.iter().map(|a| a.name.as_str()).collect();
        header.push_str(&format!("\nsubagents: {}", names.join(", ")));
    }
}

pub(crate) fn plugins_within(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut walk = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = walk.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.filter_map(Result::ok).filter(|e| {
            let name = e.file_name();
            e.path().is_dir()
                && name != ".git"
                && name != ".claude-plugin"
                && name != ".antigravity-plugin"
                && name != ".gemini-plugin"
                && name != "node_modules"
        }) {
            let path = entry.path();
            if read_manifest(&path).is_ok() {
                found.push(
                    path.strip_prefix(root)
                        .unwrap_or(&path)
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
            } else if depth < 2 {
                walk.push((path, depth + 1));
            }
        }
    }
    found.sort();
    found
}

pub(crate) fn validate_relative_subpath(subpath: &str) -> Result<(), String> {
    if subpath.contains('\0') {
        return Err(coded(
            ERR_PLUGIN_PATH_ESCAPE,
            "Plugin subpath contains invalid null byte.",
        ));
    }
    if subpath.starts_with(['/', '\\']) || subpath.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(coded(
            ERR_PLUGIN_PATH_ESCAPE,
            format!("Plugin path `{subpath}` must stay inside the source repository without `..`."),
        ));
    }
    for component in Path::new(subpath).components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(coded(
                    ERR_PLUGIN_PATH_ESCAPE,
                    format!("Plugin path `{subpath}` must stay inside the source repository without `..`."),
                ));
            }
        }
    }
    Ok(())
}

/// Copy the plugin bundle in `source` into `into/<manifest.name>` atomically via a staging folder.
pub fn install(source: &Path, into: &Path, replace: bool) -> Result<(PluginManifest, PathBuf), String> {
    if !source.exists() {
        return Err(coded(
            ERR_PLUGIN_NOT_FOUND,
            format!("{} does not exist.", source.display()),
        ));
    }
    let manifest = match read_manifest(source) {
        Ok(m) => m,
        Err(err) => {
            let within = plugins_within(source);
            if !within.is_empty() {
                return Err(coded(
                    ERR_PLUGIN_SUBFOLDERS,
                    format!(
                        "choices={} | No plugin.json at the top of {}. Plugins in subfolders: {}. Pass one as `path`.",
                        within.join(","),
                        source.display(),
                        within.join(", ")
                    ),
                ));
            }
            return Err(err);
        }
    };

    let folder = &manifest.name;
    let destination = into.join(folder);
    if destination.exists() && !replace {
        return Err(coded(
            ERR_PLUGIN_EXISTS,
            format!(
                "A plugin `{folder}` is already installed at {}. Pass `replace` to overwrite it.",
                destination.display()
            ),
        ));
    }

    let mut files: Vec<PathBuf> = Vec::new();
    let mut bytes = 0u64;
    let mut walk = vec![source.to_path_buf()];
    while let Some(dir) = walk.pop() {
        for entry in std::fs::read_dir(&dir)
            .map_err(|err| format!("Cannot read {}: {err}", dir.display()))?
            .filter_map(Result::ok)
        {
            let (path, kind) = (entry.path(), entry.file_type().map_err(|err| err.to_string())?);
            let fname = entry.file_name();
            if fname == ".git" || fname == "__pycache__" || fname == "node_modules" || kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                walk.push(path);
            } else {
                bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
                files.push(path);
            }
            if files.len() > INSTALL_FILES || bytes > INSTALL_BYTES {
                return Err(coded(
                    ERR_PLUGIN_TOO_LARGE,
                    format!(
                        "{} exceeds the plugin size limit ({INSTALL_FILES} files or {} MB).",
                        source.display(),
                        INSTALL_BYTES / 1024 / 1024
                    ),
                ));
            }
        }
    }

    std::fs::create_dir_all(into).map_err(|err| format!("Cannot create {}: {err}", into.display()))?;
    let staging = into.join(format!(".installing-{folder}"));
    remove_tree(&staging);

    let copied = files.iter().try_for_each(|file| {
        let target = staging.join(file.strip_prefix(source).map_err(|err| err.to_string())?);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
        }
        std::fs::copy(file, &target)
            .map(|_| ())
            .map_err(|err| format!("Cannot copy {}: {err}", file.display()))
    });

    let placed = copied.and_then(|()| {
        if destination.exists() {
            remove_tree(&destination);
            if destination.exists() {
                return Err(format!("Cannot replace existing plugin at {}", destination.display()));
            }
        }
        std::fs::rename(&staging, &destination)
            .map_err(|err| format!("Cannot place plugin into {}: {err}", destination.display()))
    });

    if let Err(err) = placed {
        remove_tree(&staging);
        return Err(err);
    }
    Ok((manifest, destination))
}

pub(crate) fn remove_tree(root: &Path) {
    if !root.exists() {
        return;
    }
    let mut walk = vec![root.to_path_buf()];
    while let Some(dir) = walk.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().filter_map(Result::ok) {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                walk.push(entry.path());
            } else if let Ok(meta) = std::fs::symlink_metadata(entry.path()) {
                let mut perms = meta.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                let _ = std::fs::set_permissions(entry.path(), perms);
            }
        }
    }
    let _ = std::fs::remove_dir_all(root);
}

async fn git_head_sha(repo_dir: &Path) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("-C")
        .arg(repo_dir)
        .args(["rev-parse", "HEAD"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let out = cmd
        .output()
        .await
        .map_err(|e| coded(ERR_PLUGIN_GIT_MISSING, format!("Cannot run git rev-parse: {e}")))?;
    if !out.status.success() {
        return Err(coded(
            ERR_PLUGIN_CLONE_FAILED,
            format!(
                "git rev-parse HEAD failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_ascii_lowercase())
}

pub(crate) async fn clone_repo_pinned(
    url: &str,
    branch: Option<&str>,
    commit_sha: Option<&str>,
    into: &Path,
    cancel: &CancellationToken,
) -> Result<String, String> {
    if url.is_empty()
        || url.starts_with('-')
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
        || url.to_ascii_lowercase().starts_with("http://")
    {
        return Err(coded(
            ERR_PLUGIN_INVALID_SOURCE,
            format!("Refusing unsafe or plaintext Git repository URL `{url}`."),
        ));
    }
    if let Some(branch) = branch
        && (branch.is_empty() || branch.starts_with('-') || branch.chars().any(|c| c.is_whitespace() || c.is_control()))
    {
        return Err(coded(
            ERR_PLUGIN_INVALID_SOURCE,
            format!("Refusing unsafe Git branch `{branch}`."),
        ));
    }
    let expected_sha = if let Some(raw_sha) = commit_sha.map(str::trim).filter(|s| !s.is_empty()) {
        if !(7..=64).contains(&raw_sha.len()) || !raw_sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(coded(
                ERR_PLUGIN_INVALID_SOURCE,
                format!("Invalid Git commit SHA `{raw_sha}`."),
            ));
        }
        Some(raw_sha.to_ascii_lowercase())
    } else {
        None
    };

    let mut command = tokio::process::Command::new("git");
    command.args([
        "-c",
        "core.symlinks=false",
        "-c",
        "protocol.file.allow=never",
        "-c",
        "core.fsmonitor=false",
        "clone",
        "--depth",
        "1",
        "--quiet",
    ]);
    if let Some(branch) = branch {
        command.args(["--branch", branch]);
    }
    command
        .arg("--")
        .arg(url)
        .arg(into)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let output = tokio::select! {
        output = tokio::time::timeout(Duration::from_secs(180), command.output()) => output,
        () = cancel.cancelled() => return Err("The download was cancelled.".to_string()),
    };
    match output {
        Ok(Ok(out)) if out.status.success() => {}
        Ok(Ok(out)) => {
            return Err(coded(
                ERR_PLUGIN_CLONE_FAILED,
                format!(
                    "`git clone {url}` failed: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
            ));
        }
        Ok(Err(err)) => {
            return Err(coded(
                ERR_PLUGIN_GIT_MISSING,
                format!("Cannot run git ({err}): git is required to install a plugin from a repository."),
            ));
        }
        Err(_) => {
            return Err(coded(
                ERR_PLUGIN_CLONE_TIMEOUT,
                format!("`git clone {url}` timed out after 3 minutes."),
            ));
        }
    }

    let mut head = git_head_sha(into).await?;
    if let Some(expected) = &expected_sha {
        if !head.starts_with(expected) {
            let mut fetch_cmd = tokio::process::Command::new("git");
            fetch_cmd
                .arg("-C")
                .arg(into)
                .args([
                    "-c",
                    "core.symlinks=false",
                    "-c",
                    "protocol.file.allow=never",
                    "-c",
                    "core.fsmonitor=false",
                    "fetch",
                    "--depth",
                    "1",
                    "--quiet",
                    "origin",
                    expected,
                ])
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            #[cfg(windows)]
            fetch_cmd.creation_flags(0x0800_0000);
            let fetched = tokio::select! {
                res = tokio::time::timeout(Duration::from_secs(120), fetch_cmd.output()) => res,
                () = cancel.cancelled() => return Err("The download was cancelled.".to_string()),
            };
            if let Ok(Ok(out)) = fetched
                && out.status.success()
            {
                let mut co_cmd = tokio::process::Command::new("git");
                co_cmd
                    .arg("-C")
                    .arg(into)
                    .args([
                        "-c",
                        "core.symlinks=false",
                        "checkout",
                        "--detach",
                        "--quiet",
                        "FETCH_HEAD",
                    ])
                    .env("GIT_TERMINAL_PROMPT", "0")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped());
                #[cfg(windows)]
                co_cmd.creation_flags(0x0800_0000);
                let _ = co_cmd.output().await;
                head = git_head_sha(into).await?;
            }
        }
        if !head.starts_with(expected) {
            return Err(coded(
                ERR_PLUGIN_SHA_MISMATCH,
                format!("Repository `{url}` resolved to commit `{head}`, expected pinned SHA `{expected}`."),
            ));
        }
    }
    Ok(head)
}

fn bundle_has_hooks(dir: &Path) -> bool {
    dir.join("hooks").join("hooks.json").is_file() || dir.join("hooks.json").is_file()
}

fn inspect_bundle_mcp(dir: &Path, manifest: &PluginManifest) -> Vec<PreviewMcpServer> {
    read_plugin_mcp_raw(dir, Some(manifest))
        .into_iter()
        .map(|(name, cfg)| {
            let (transport, target) = if let Some(cmd) = &cfg.command {
                let target = if cfg.args.is_empty() {
                    cmd.clone()
                } else {
                    format!("{cmd} {}", cfg.args.join(" "))
                };
                ("stdio".to_string(), target)
            } else {
                ("http".to_string(), cfg.url.clone().unwrap_or_default())
            };
            PreviewMcpServer {
                name,
                transport,
                target,
                disabled: cfg.disabled,
            }
        })
        .collect()
}

fn inspect_bundle_lists(
    dir: &Path,
    manifest: &PluginManifest,
) -> (Vec<String>, Vec<String>, Vec<String>, Vec<String>, bool) {
    let skills: Vec<String> = crate::skills::discover(&[dir.join("skills")])
        .into_iter()
        .map(|s| s.name)
        .collect();
    let rules: Vec<String> = list_rule_files(dir, Some(manifest))
        .into_iter()
        .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        .collect();
    let agents: Vec<String> = list_plugin_agents(&manifest.name, dir)
        .into_iter()
        .map(|a| a.name)
        .collect();
    let prompts = list_prompt_names(dir);
    let has_hooks = bundle_has_hooks(dir);
    (skills, rules, agents, prompts, has_hooks)
}

#[allow(clippy::too_many_arguments)]
fn compute_update_diff(
    existing_dir: &Path,
    previous_commit_sha: Option<String>,
    candidate_manifest: &PluginManifest,
    candidate_mcp: &[PreviewMcpServer],
    candidate_skills: &[String],
    candidate_rules: &[String],
    candidate_agents: &[String],
    candidate_hooks: bool,
    next_commit_sha: Option<String>,
) -> Option<PluginUpdateDiff> {
    let prev_manifest = read_manifest(existing_dir).ok()?;
    let prev_mcp = inspect_bundle_mcp(existing_dir, &prev_manifest);
    let (prev_skills, prev_rules, prev_agents, _, prev_hooks) = inspect_bundle_lists(existing_dir, &prev_manifest);

    let prev_mcp_map: BTreeMap<&str, &PreviewMcpServer> = prev_mcp.iter().map(|s| (s.name.as_str(), s)).collect();
    let next_mcp_map: BTreeMap<&str, &PreviewMcpServer> = candidate_mcp.iter().map(|s| (s.name.as_str(), s)).collect();

    let mut added_mcp = Vec::new();
    let mut changed_mcp = Vec::new();
    for srv in candidate_mcp {
        match prev_mcp_map.get(srv.name.as_str()) {
            None => added_mcp.push(srv.clone()),
            Some(old) if *old != srv => changed_mcp.push(srv.clone()),
            _ => {}
        }
    }
    let removed_mcp: Vec<String> = prev_mcp
        .iter()
        .filter(|s| !next_mcp_map.contains_key(s.name.as_str()))
        .map(|s| s.name.clone())
        .collect();

    let diff_lists = |prev: &[String], next: &[String]| -> (Vec<String>, Vec<String>) {
        let prev_set: BTreeSet<&str> = prev.iter().map(String::as_str).collect();
        let next_set: BTreeSet<&str> = next.iter().map(String::as_str).collect();
        let added = next
            .iter()
            .filter(|x| !prev_set.contains(x.as_str()))
            .cloned()
            .collect();
        let removed = prev
            .iter()
            .filter(|x| !next_set.contains(x.as_str()))
            .cloned()
            .collect();
        (added, removed)
    };

    let (added_skills, removed_skills) = diff_lists(&prev_skills, candidate_skills);
    let (added_rules, removed_rules) = diff_lists(&prev_rules, candidate_rules);
    let (added_agents, removed_agents) = diff_lists(&prev_agents, candidate_agents);

    Some(PluginUpdateDiff {
        previous_version: prev_manifest.version,
        next_version: candidate_manifest.version.clone(),
        previous_commit_sha,
        next_commit_sha,
        added_mcp,
        changed_mcp,
        removed_mcp,
        added_skills,
        removed_skills,
        added_rules,
        removed_rules,
        added_agents,
        removed_agents,
        hooks_added: !prev_hooks && candidate_hooks,
        hooks_removed: prev_hooks && !candidate_hooks,
    })
}

fn ensure_within_base(base: &Path, target: &Path) -> Result<(), String> {
    let Ok(canon_base) = base.canonicalize() else {
        return Ok(());
    };
    let Ok(canon_target) = target.canonicalize() else {
        return Ok(());
    };
    if !canon_target.starts_with(&canon_base) {
        return Err(coded(
            ERR_PLUGIN_PATH_ESCAPE,
            format!("Plugin subpath `{}` escapes source root.", target.display()),
        ));
    }
    Ok(())
}

/// Stage and inspect a candidate plugin bundle (local folder, Git repository, or `<plugin>@<source>`
/// marketplace entry) WITHOUT installing files or starting MCP servers.
///
/// For Git sources, returns the exact `resolved_commit_sha` inspected so the caller can pass it
/// back to [`fetch_pinned_with_sha`] and prevent TOCTOU branch swaps between review and install.
#[allow(clippy::too_many_arguments)]
pub async fn preview_install(
    source: &str,
    local_base: PathBuf,
    within: Option<&str>,
    into: &Path,
    marketplace: Option<(&Path, &[PluginSourceEntry])>,
    installed_settings: &BTreeMap<String, PluginConfig>,
    cancel: &CancellationToken,
) -> Result<PluginInstallPreview, String> {
    let source_trimmed = source.trim();
    if let Some(w) = within.filter(|p| !p.is_empty()) {
        validate_relative_subpath(w)?;
    }

    let (effective_source, effective_local, effective_within, git_ref, pinned_sha) =
        if parse_marketplace_spec(source_trimmed).is_some() {
            let (home, configured) = marketplace.ok_or_else(|| {
                coded(
                    ERR_PLUGIN_SOURCE_NOT_FOUND,
                    "Plugin marketplace cache is unavailable in this environment.",
                )
            })?;
            let target = resolve_marketplace_spec(home, configured, source_trimmed)?;
            let eff_within = within.filter(|p| !p.is_empty()).map(str::to_string).or(target.subpath);
            let local = PathBuf::from(&target.install_source);
            (
                target.install_source,
                local,
                eff_within,
                target.git_ref,
                target.commit_sha,
            )
        } else {
            (
                source_trimmed.to_string(),
                local_base,
                within.filter(|p| !p.is_empty()).map(str::to_string),
                None,
                None,
            )
        };

    if let Some(ref w) = effective_within {
        validate_relative_subpath(w)?;
    }

    let sha_pinned = pinned_sha.as_deref().is_some_and(|s| !s.trim().is_empty());
    let fetched = match crate::skills::git_source(&effective_source) {
        Some((url, parsed_branch, folder)) => {
            if let Some(folder) = &folder {
                validate_relative_subpath(folder)?;
            }
            let effective_branch = git_ref
                .as_deref()
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .or(parsed_branch.as_deref());
            let temp_holder = crate::fsutil::create_private_subdir("plugins-preview")
                .map_err(|err| format!("Cannot create temporary directory for plugin preview: {err}"))?;
            let repo_dir = temp_holder.join("repo");
            let head_sha =
                match clone_repo_pinned(&url, effective_branch, pinned_sha.as_deref(), &repo_dir, cancel).await {
                    Ok(sha) => sha,
                    Err(err) => {
                        remove_tree(&temp_holder);
                        return Err(err);
                    }
                };
            Some((
                temp_holder,
                repo_dir,
                folder,
                effective_branch.map(str::to_string),
                head_sha,
            ))
        }
        None => None,
    };

    let (is_git, effective_git_ref, resolved_commit_sha, root_guard, from) = match &fetched {
        Some((_, repo_dir, Some(folder), branch, sha)) => {
            let base = repo_dir.join(folder);
            let target = match &effective_within {
                Some(sub) => base.join(sub),
                None => base,
            };
            (true, branch.clone(), Some(sha.clone()), repo_dir.clone(), target)
        }
        Some((_, repo_dir, None, branch, sha)) => {
            let target = match &effective_within {
                Some(sub) => repo_dir.join(sub),
                None => repo_dir.clone(),
            };
            (true, branch.clone(), Some(sha.clone()), repo_dir.clone(), target)
        }
        None => {
            let target = match &effective_within {
                Some(sub) => effective_local.join(sub),
                None => effective_local.clone(),
            };
            (false, git_ref, None, effective_local, target)
        }
    };

    let outcome = (|| -> Result<PluginInstallPreview, String> {
        ensure_within_base(&root_guard, &from)?;
        if !from.exists() {
            return Err(coded(
                ERR_PLUGIN_NOT_FOUND,
                format!("{} does not exist.", from.display()),
            ));
        }
        let manifest = match read_manifest(&from) {
            Ok(m) => m,
            Err(err) => {
                let within_list = plugins_within(&from);
                if !within_list.is_empty() {
                    return Err(coded(
                        ERR_PLUGIN_SUBFOLDERS,
                        format!(
                            "choices={} | No plugin.json at the top of {}. Plugins in subfolders: {}. Pass one as `path`.",
                            within_list.join(","),
                            from.display(),
                            within_list.join(", ")
                        ),
                    ));
                }
                return Err(err);
            }
        };
        let mcp_servers = inspect_bundle_mcp(&from, &manifest);
        let (skills, rules, agents, prompts, has_hooks) = inspect_bundle_lists(&from, &manifest);
        let existing_dir = into.join(&manifest.name);
        let already_installed = existing_dir.exists();
        let previous_sha = installed_settings
            .get(&manifest.name)
            .and_then(|c| c.installed_commit_sha.clone());
        let diff = if already_installed {
            compute_update_diff(
                &existing_dir,
                previous_sha,
                &manifest,
                &mcp_servers,
                &skills,
                &rules,
                &agents,
                has_hooks,
                resolved_commit_sha.clone(),
            )
        } else {
            None
        };
        Ok(PluginInstallPreview {
            display_name: manifest.display_name.clone().unwrap_or_else(|| manifest.name.clone()),
            name: manifest.name,
            version: manifest.version,
            description: manifest.description,
            source: effective_source,
            subpath: effective_within,
            git_ref: effective_git_ref,
            resolved_commit_sha,
            sha_pinned,
            is_git,
            already_installed,
            mcp_servers,
            skills,
            rules,
            agents,
            prompts,
            has_hooks,
            diff,
        })
    })();

    if let Some((temp_holder, _, _, _, _)) = fetched {
        remove_tree(&temp_holder);
    }
    outcome
}

/// Format a [`PluginInstallPreview`] into the multi-line approval card detail shown to the user.
pub fn format_preview_for_approval(preview: &PluginInstallPreview, into_label: &str) -> String {
    let sub_note = preview
        .subpath
        .as_deref()
        .filter(|p| !p.is_empty())
        .map(|p| format!("  ({p})"))
        .unwrap_or_default();
    let mut out = format!("{}{sub_note}\n→ {into_label}", preview.source);
    let ver = preview.version.as_deref().map(|v| format!(" v{v}")).unwrap_or_default();
    let display = if preview.display_name != preview.name {
        format!(" ({})", preview.display_name)
    } else {
        String::new()
    };
    out.push_str(&format!("\nplugin: {}{ver}{display}", preview.name));
    if preview.is_git {
        let r#ref = preview.git_ref.as_deref().map(|r| format!(" @{r}")).unwrap_or_default();
        let sha = preview
            .resolved_commit_sha
            .as_deref()
            .map(|s| format!(" #{}", &s[..s.len().min(12)]))
            .unwrap_or_default();
        let pin_note = if preview.sha_pinned { "" } else { " [unpinned]" };
        out.push_str(&format!("\ngit:{ref}{sha}{pin_note}"));
    }
    for srv in &preview.mcp_servers {
        let disabled = if srv.disabled { " (disabled)" } else { "" };
        out.push_str(&format!(
            "\nmcp `{}` [{}]: {}{disabled}",
            srv.name, srv.transport, srv.target
        ));
    }
    if !preview.skills.is_empty() {
        out.push_str(&format!("\nskills: {}", preview.skills.join(", ")));
    }
    if !preview.rules.is_empty() {
        out.push_str(&format!("\nrules: {}", preview.rules.join(", ")));
    }
    if !preview.agents.is_empty() {
        out.push_str(&format!("\nsubagents: {}", preview.agents.join(", ")));
    }
    if !preview.prompts.is_empty() {
        out.push_str(&format!("\nprompts: {}", preview.prompts.join(", ")));
    }
    if preview.has_hooks {
        out.push_str("\nhooks: hooks.json present");
    }
    if let Some(diff) = &preview.diff {
        let v_from = diff.previous_version.as_deref().unwrap_or("?");
        let v_to = diff.next_version.as_deref().unwrap_or("?");
        out.push_str(&format!("\nupdate diff: {v_from} → {v_to}"));
        if let (Some(old_sha), Some(new_sha)) = (&diff.previous_commit_sha, &diff.next_commit_sha)
            && old_sha != new_sha
        {
            out.push_str(&format!(
                " (#{} → #{})",
                &old_sha[..old_sha.len().min(10)],
                &new_sha[..new_sha.len().min(10)]
            ));
        }
        for srv in &diff.added_mcp {
            out.push_str(&format!("\n  +mcp `{}`: {}", srv.name, srv.target));
        }
        for srv in &diff.changed_mcp {
            out.push_str(&format!("\n  ~mcp `{}`: {}", srv.name, srv.target));
        }
        for name in &diff.removed_mcp {
            out.push_str(&format!("\n  -mcp `{name}`"));
        }
        if !diff.added_skills.is_empty() {
            out.push_str(&format!("\n  +skills: {}", diff.added_skills.join(", ")));
        }
        if !diff.added_rules.is_empty() {
            out.push_str(&format!("\n  +rules: {}", diff.added_rules.join(", ")));
        }
        if !diff.added_agents.is_empty() {
            out.push_str(&format!("\n  +subagents: {}", diff.added_agents.join(", ")));
        }
        if diff.hooks_added {
            out.push_str("\n  +hooks.json added");
        }
    }
    out
}

/// Install a plugin into `into` from a local folder or Git repository URL.
pub async fn fetch(
    source: &str,
    local: PathBuf,
    within: Option<&str>,
    into: &Path,
    replace: bool,
    cancel: &CancellationToken,
) -> Result<(PluginManifest, PathBuf), String> {
    fetch_pinned(source, local, within, None, None, into, replace, cancel).await
}

/// Install a plugin into `into` with optional Git ref (`git_ref`) and commit hash verification (`commit_sha`).
#[allow(clippy::too_many_arguments)]
pub async fn fetch_pinned(
    source: &str,
    local: PathBuf,
    within: Option<&str>,
    git_ref: Option<&str>,
    commit_sha: Option<&str>,
    into: &Path,
    replace: bool,
    cancel: &CancellationToken,
) -> Result<(PluginManifest, PathBuf), String> {
    let (manifest, path, _) =
        fetch_pinned_with_sha(source, local, within, git_ref, commit_sha, into, replace, cancel).await?;
    Ok((manifest, path))
}

/// Like [`fetch_pinned`], also returning the resolved Git commit SHA when installed from Git.
#[allow(clippy::too_many_arguments)]
pub async fn fetch_pinned_with_sha(
    source: &str,
    local: PathBuf,
    within: Option<&str>,
    git_ref: Option<&str>,
    commit_sha: Option<&str>,
    into: &Path,
    replace: bool,
    cancel: &CancellationToken,
) -> Result<(PluginManifest, PathBuf, Option<String>), String> {
    if let Some(within) = within {
        validate_relative_subpath(within)?;
    }
    let fetched = match crate::skills::git_source(source) {
        Some((url, parsed_branch, folder)) => {
            if let Some(folder) = &folder {
                validate_relative_subpath(folder)?;
            }
            let effective_branch = git_ref
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .or(parsed_branch.as_deref());
            let temp_holder = crate::fsutil::create_private_subdir("plugins")
                .map_err(|err| format!("Cannot create temporary directory for plugin download: {err}"))?;
            let repo_dir = temp_holder.join("repo");
            let head_sha = match clone_repo_pinned(&url, effective_branch, commit_sha, &repo_dir, cancel).await {
                Ok(sha) => sha,
                Err(err) => {
                    remove_tree(&temp_holder);
                    return Err(err);
                }
            };
            Some((temp_holder, repo_dir, folder, head_sha))
        }
        None => None,
    };

    let (root_guard, base, resolved_sha) = match &fetched {
        Some((_, repo_dir, Some(folder), sha)) => (repo_dir.clone(), repo_dir.join(folder), Some(sha.clone())),
        Some((_, repo_dir, None, sha)) => (repo_dir.clone(), repo_dir.clone(), Some(sha.clone())),
        None => (local.clone(), local, None),
    };
    let from = match within.filter(|w| !w.is_empty()) {
        Some(sub) => base.join(sub),
        None => base,
    };

    let outcome = if let Err(err) = ensure_within_base(&root_guard, &from) {
        Err(err)
    } else if !from.exists() {
        Err(coded(
            ERR_PLUGIN_NOT_FOUND,
            format!("{} does not exist.", from.display()),
        ))
    } else {
        let canon_into = into.canonicalize().ok();
        let canon_from = from.canonicalize().ok();
        if let (Some(ci), Some(cf)) = (&canon_into, &canon_from)
            && cf.parent() == Some(ci.as_path())
        {
            // Installing from the exact destination directory is a safe no-op read when `replace` is true.
            read_manifest(&from).map(|m| (m, from.clone(), resolved_sha))
        } else {
            install(&from, into, replace).map(|(m, p)| (m, p, resolved_sha))
        }
    };

    if let Some((temp_holder, _, _, _)) = fetched {
        remove_tree(&temp_holder);
    }
    outcome
}

/// Remove an installed user plugin from `root` (`~/.odg/plugins`) by plugin `name`.
pub fn remove(root: &Path, name: &str) -> Result<(), String> {
    if !is_valid_plugin_name(name) {
        return Err(coded(ERR_PLUGIN_INVALID_NAME, format!("Invalid plugin name `{name}`.")));
    }
    let target = root.join(name);
    if !target.exists() {
        // Also check if another folder directly inside `root` declares `manifest.name == name`.
        let found = std::fs::read_dir(root)
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .map(|e| e.path())
            .find(|p| p.is_dir() && read_manifest(p).is_ok_and(|m| m.name == name));
        let Some(dir) = found else {
            return Err(coded(
                ERR_PLUGIN_NOT_FOUND,
                format!("Plugin `{name}` is not installed in {}.", root.display()),
            ));
        };
        if dir.parent() != Some(root) {
            return Err(coded(
                ERR_PLUGIN_PATH_ESCAPE,
                "Refusing to remove outside plugins directory.",
            ));
        }
        remove_tree(&dir);
        return if dir.exists() {
            Err(format!("Failed to remove {}", dir.display()))
        } else {
            Ok(())
        };
    }
    if target.parent() != Some(root) {
        return Err(coded(
            ERR_PLUGIN_PATH_ESCAPE,
            "Refusing to remove outside plugins directory.",
        ));
    }
    remove_tree(&target);
    if target.exists() {
        Err(format!("Failed to remove {}", target.display()))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_sample_plugin(dir: &Path, name: &str, disabled: bool) {
        std::fs::create_dir_all(dir.join("skills/cad-skill")).unwrap();
        std::fs::create_dir_all(dir.join("rules")).unwrap();
        std::fs::create_dir_all(dir.join("agents")).unwrap();
        std::fs::create_dir_all(dir.join("prompts")).unwrap();
        std::fs::create_dir_all(dir.join("scripts")).unwrap();
        std::fs::create_dir_all(dir.join("assets")).unwrap();

        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&json!({
                "name": name,
                "displayName": format!("Display {name}"),
                "version": "1.2.0",
                "description": "Sample CAD suite plugin",
                "author": { "name": "xiafeng" },
                "repository": { "type": "git", "url": "https://example.com/plugin.git" },
                "logo": "assets/logo.svg",
                "disabled": disabled,
                "suggestedPrompts": ["Build 3D assembly", "Convert 3D to 2D"]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(dir.join("assets/logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();
        std::fs::write(dir.join("scripts/server.py"), "print('ok')\n").unwrap();
        std::fs::write(
            dir.join("mcp_config.json"),
            serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "cad-mcp": {
                        "command": "python",
                        "args": ["scripts/server.py", "--root=${PLUGIN_DIR}"],
                        "env": { "CAD_URL": "http://127.0.0.1:5080" },
                        "timeoutSecs": 1800
                    },
                    "cad-disabled": {
                        "url": "http://127.0.0.1:5080/mcp",
                        "disabled": true
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            dir.join("skills/cad-skill/SKILL.md"),
            "---\nname: cad-skill\ndescription: Parametric 3D modeling\n---\nFollow these CAD steps.",
        )
        .unwrap();
        std::fs::write(
            dir.join("rules/AGENTS.md"),
            "# CAD Rule\nAlways run physics validation.",
        )
        .unwrap();
        std::fs::write(
            dir.join("agents/cad-engineer.md"),
            "---\nname: cad-engineer\ndescription: Dedicated SolidWorks CAD subagent\nsubagent: true\n---\nYou are cad-engineer.",
        )
        .unwrap();
        std::fs::write(
            dir.join("prompts/audit-3d.md"),
            "---\ndescription: Run 3D B-Rep physics audit\n---\nAudit $1",
        )
        .unwrap();
    }

    #[test]
    fn discovers_bundle_expands_macros_merges_env_and_gates_untrusted_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&ws).unwrap();

        // Install user plugin (disabled by default in manifest, then enabled with env override in settings).
        let src = tmp.path().join("src-suite");
        write_sample_plugin(&src, "solidworks-cad-suite", true);
        let (manifest, installed_dir) = install(&src, &user_plugins_dir(&home), false).unwrap();
        assert_eq!(manifest.name, "solidworks-cad-suite");
        assert!(installed_dir.join("plugin.json").is_file());

        // Also place a workspace plugin in `.agents/plugins/proj-plugin`.
        write_sample_plugin(&ws.join(".agents/plugins/proj-plugin"), "proj-plugin", false);
        let untrusted_labels = detect_untrusted_workspace_plugins(&ws);
        assert_eq!(untrusted_labels, vec![".agents/plugins（1 件灵宝）"]);

        // Without settings override, `disabled: true` keeps `solidworks-cad-suite` off,
        // and `trusted_workspace: None` withholds `proj-plugin`.
        let initial = discover(Some(&home), None, &BTreeMap::new());
        assert_eq!(initial.len(), 1);
        assert!(!initial[0].enabled);

        // Enable via settings + override `CAD_URL`, and trust workspace.
        let mut settings = BTreeMap::new();
        settings.insert(
            "solidworks-cad-suite".to_string(),
            PluginConfig {
                enabled: Some(true),
                env: BTreeMap::from([("CAD_URL".to_string(), "http://192.168.104.17:5080".to_string())]),
                installed_commit_sha: None,
            },
        );
        let trusted = discover(Some(&home), Some(&ws), &settings);
        assert_eq!(trusted.len(), 2);

        // Check MCP server materialization: first `cad-mcp` stays unprefixed; second collides and is disambiguated.
        let mcp = merged_mcp_servers(&trusted, Some(&ws), &BTreeSet::new());
        assert_eq!(mcp.len(), 2);
        assert!(mcp.contains_key("cad-mcp"));
        let sw_srv = mcp
            .values()
            .find(|c| c.env.get("CAD_URL").map(String::as_str) == Some("http://192.168.104.17:5080"))
            .unwrap();
        assert_eq!(sw_srv.timeout_secs, Some(1800));
        assert!(
            Path::new(&sw_srv.args[0]).is_absolute(),
            "relative script arg resolved: {:?}",
            sw_srv.args
        );
        assert!(sw_srv.args[1].contains(&installed_dir.to_string_lossy().to_string()));

        // Check skills, rules, subagents, prompt formatting, and catalog view.
        assert_eq!(active_skill_roots(&trusted).len(), 2);
        assert_eq!(active_rules(&trusted).len(), 2);
        let subs = active_subagents(&trusted);
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].name, "cad-engineer");
        let prompt = format_for_prompt(&trusted, false, false, false).unwrap();
        assert!(prompt.contains("<plugin-rules plugin=\"solidworks-cad-suite\">"));
        assert!(prompt.contains("Always run physics validation."));
        assert!(prompt.contains("<subagents>"));
        assert!(prompt.contains("`cad-engineer`"));

        let view = catalog(&home, Some(&ws), &settings, &[], &BTreeSet::new());
        assert_eq!(view.plugins.len(), 2);
        let sw_view = view.plugins.iter().find(|p| p.name == "solidworks-cad-suite").unwrap();
        assert!(
            sw_view
                .logo_data_url
                .as_deref()
                .is_some_and(|u| u.starts_with("data:image/svg+xml;base64,"))
        );
        assert_eq!(sw_view.skills.len(), 1);
        assert_eq!(sw_view.agents.len(), 1);
        assert_eq!(sw_view.prompts, vec!["audit-3d"]);

        remove(&user_plugins_dir(&home), "solidworks-cad-suite").unwrap();
        assert!(!installed_dir.exists());
    }

    #[test]
    fn subfolder_discovery_and_plugins_json_filtering_work() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("multi-repo");
        write_sample_plugin(&repo.join("plugins/alpha"), "alpha", false);
        write_sample_plugin(&repo.join("plugins/beta"), "beta", false);

        let dest = tmp.path().join("dest");
        let err = install(&repo, &dest, false).unwrap_err();
        assert!(
            err.starts_with("[ERR_PLUGIN_SUBFOLDERS] choices=plugins/alpha,plugins/beta |"),
            "{err}"
        );

        // Link via `plugins.json` with `exclude: ["mcp", "agents"]`.
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("plugins.json"),
            serde_json::to_string_pretty(&json!({
                "entries": [{
                    "path": repo.join("plugins/alpha").to_string_lossy(),
                    "exclude": ["mcp", "agents"]
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let discovered = discover(Some(&home), None, &BTreeMap::new());
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].scope, PluginScope::Linked);
        assert!(merged_mcp_servers(&discovered, None, &BTreeSet::new()).is_empty());
        assert!(active_subagents(&discovered).is_empty());
        assert_eq!(active_rules(&discovered).len(), 1);
    }

    #[test]
    fn project_plugin_removability_persona_tool_allowlist_and_untrusted_list_confinement() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&ws).unwrap();

        write_sample_plugin(&ws.join(".odg/plugins/odg-proj"), "odg-proj", false);
        write_sample_plugin(&ws.join(".agents/plugins/agents-proj"), "agents-proj", false);

        // `.odg/plugins.json` referencing an unreachable external path must NOT be probed before workspace trust.
        std::fs::write(
            ws.join(".odg/plugins.json"),
            r#"{"inherits":["/nonexistent/outside"],"entries":[{"path":"/nonexistent/plugin-a"},{"path":"/nonexistent/plugin-b"}]}"#,
        )
        .unwrap();
        let untrusted = detect_untrusted_workspace_plugins(&ws);
        assert_eq!(
            untrusted,
            vec![
                ".odg/plugins（1 件灵宝）",
                ".odg/plugins.json（2 件灵宝）",
                ".agents/plugins（1 件灵宝）"
            ]
        );

        let view = catalog(&home, Some(&ws), &BTreeMap::new(), &[], &BTreeSet::new());
        let odg_item = view.plugins.iter().find(|p| p.name == "odg-proj").unwrap();
        let agents_item = view.plugins.iter().find(|p| p.name == "agents-proj").unwrap();
        assert!(odg_item.removable, "plugins in <ws>/.odg/plugins must be removable");
        assert!(
            !agents_item.removable,
            "plugins in <ws>/.agents/plugins stay non-removable"
        );

        // Persona tool allowlist + main_agent prompt formatting.
        let persona = SubagentPersona {
            name: "auditor".into(),
            description: "Security reviewer".into(),
            plugin: "sec".into(),
            subagent: true,
            main_agent: true,
            read_only: false,
            tools: vec!["Read".into(), "Grep".into(), "mcp:cad-mcp".into()],
            instructions: "Inspect carefully.".into(),
        };
        assert!(persona.allows_tool("read_file"));
        assert!(persona.allows_tool("search"));
        assert!(persona.allows_tool("load_skill"));
        assert!(persona.allows_tool("mcp__cad-mcp__sw_health_check"));
        assert!(!persona.allows_tool("write_file"));
        assert!(!persona.allows_tool("run_command"));
        assert!(!persona.allows_tool("mcp__other__boom"));
    }

    #[test]
    fn supports_claude_code_and_gemini_cli_extension_compatibility_shims() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        // 1. Claude Code plugin bundle (`.claude-plugin/plugin.json`, `.mcp.json`, `commands/*.md`, `${CLAUDE_PLUGIN_ROOT}`).
        let claude_src = tmp.path().join("claude-bundle");
        std::fs::create_dir_all(claude_src.join(".claude-plugin")).unwrap();
        std::fs::create_dir_all(claude_src.join("commands")).unwrap();
        std::fs::create_dir_all(claude_src.join("scripts")).unwrap();
        std::fs::write(claude_src.join("scripts/claude_srv.js"), "console.error('ok');\n").unwrap();
        std::fs::write(
            claude_src.join(".claude-plugin/plugin.json"),
            r#"{"name":"claude-pr-kit","version":"0.4.0","description":"Claude Code PR helper","mcpServers":{"inline-srv":{"command":"node","args":["${CLAUDE_PLUGIN_ROOT}/scripts/claude_srv.js"]}}}"#,
        )
        .unwrap();
        std::fs::write(
            claude_src.join(".mcp.json"),
            r#"{"mcpServers":{"dot-mcp":{"command":"npx","args":["-y","@example/mcp"],"env":{"ROOT":"${CLAUDE_PLUGIN_ROOT}"}}}}"#,
        )
        .unwrap();
        std::fs::write(
            claude_src.join("commands/review-pr.md"),
            "---\ndescription: Review a pull request\n---\nInspect PR $ARGUMENTS",
        )
        .unwrap();
        let (_, claude_dest) = install(&claude_src, &user_plugins_dir(&home), false).unwrap();

        // 2. Gemini CLI extension (`gemini-extension.json`, `httpUrl`, `GEMINI.md`, `${extensionPath}`, `${workspacePath}`).
        let gemini_src = tmp.path().join("gemini-ext");
        std::fs::create_dir_all(&gemini_src).unwrap();
        std::fs::write(
            gemini_src.join("gemini-extension.json"),
            r#"{"name":"gemini-cloud-ext","version":"1.1.0","description":"Gemini extension","contextFileName":"GEMINI.md","mcpServers":{"gem-http":{"httpUrl":"https://mcp.example.com/sse","headers":{"X-Ext":"${extensionPath}","X-Ws":"${workspacePath}"}}}}"#,
        )
        .unwrap();
        std::fs::write(
            gemini_src.join("GEMINI.md"),
            "Always follow Gemini Cloud deployment safety checks.",
        )
        .unwrap();
        let (_, gemini_dest) = install(&gemini_src, &user_plugins_dir(&home), false).unwrap();

        let discovered = discover(Some(&home), Some(&ws), &BTreeMap::new());
        assert_eq!(discovered.len(), 2);

        let merged = merged_mcp_servers(&discovered, Some(&ws), &BTreeSet::new());
        assert!(merged.contains_key("inline-srv"));
        assert!(merged.contains_key("dot-mcp"));
        assert!(merged.contains_key("gem-http"));
        assert_eq!(
            merged["dot-mcp"].env.get("ROOT").map(String::as_str),
            Some(claude_dest.to_string_lossy().as_ref())
        );
        assert_eq!(merged["gem-http"].url.as_deref(), Some("https://mcp.example.com/sse"));
        assert_eq!(
            merged["gem-http"].headers.get("X-Ext").map(String::as_str),
            Some(gemini_dest.to_string_lossy().as_ref())
        );
        assert_eq!(
            merged["gem-http"].headers.get("X-Ws").map(String::as_str),
            Some(ws.to_string_lossy().as_ref())
        );

        let rules = active_rules(&discovered);
        assert!(
            rules
                .iter()
                .any(|(p, r)| p == "gemini-cloud-ext" && r.contains("Gemini Cloud deployment")),
            "{rules:?}"
        );

        let view = catalog(&home, Some(&ws), &BTreeMap::new(), &[], &BTreeSet::new());
        let claude_view = view.plugins.iter().find(|p| p.name == "claude-pr-kit").unwrap();
        assert_eq!(claude_view.prompts, vec!["review-pr".to_string()]);
        assert_eq!(active_prompt_roots(&discovered).len(), 1);
    }

    #[tokio::test]
    async fn syncs_third_party_marketplace_resolves_spec_and_detects_version_updates() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&ws).unwrap();

        let market_dir = tmp.path().join("community-market");
        std::fs::create_dir_all(market_dir.join(".claude-plugin")).unwrap();
        write_sample_plugin(&market_dir.join("plugins/lint-pro"), "lint-pro", false);
        std::fs::write(
            market_dir.join("plugins/lint-pro/plugin.json"),
            r#"{"name":"lint-pro","displayName":"Lint Pro","version":"1.0.0","description":"Static lint suite"}"#,
        )
        .unwrap();
        std::fs::write(
            market_dir.join(".claude-plugin/marketplace.json"),
            r#"{
                "name": "Community Plugins",
                "description": "Curated community plugins",
                "owner": { "name": "Community" },
                "plugins": [
                    {
                        "name": "lint-pro",
                        "displayName": "Lint Pro",
                        "version": "1.0.0",
                        "description": "Static lint suite",
                        "category": "quality",
                        "source": "./plugins/lint-pro"
                    }
                ]
            }"#,
        )
        .unwrap();

        let entry = prepare_source_entry(&market_dir.to_string_lossy(), None, None, &[]).unwrap();
        let cancel = CancellationToken::new();
        let synced = sync_plugin_source(&home, &entry, &cancel).await.unwrap();
        assert_eq!(synced.catalog_name.as_deref(), Some("Community Plugins"));
        assert_eq!(synced.items.len(), 1);
        assert_eq!(synced.items[0].skill_count, 1);
        assert_eq!(synced.items[0].mcp_count, 1);

        let sources = vec![entry.clone()];
        let detail = approval_detail_with_sources(
            &ws,
            &format!("lint-pro@{}", entry.id),
            None,
            "~/.odg/plugins",
            Some((&home, &sources)),
        );
        assert!(
            detail.contains("marketplace:") && detail.contains("cad-skill") && detail.contains("cad-mcp"),
            "{detail}"
        );

        let resolved = resolve_marketplace_spec(&home, &sources, &format!("lint-pro@{}", entry.id)).unwrap();
        fetch_pinned(
            &resolved.install_source,
            PathBuf::from(&resolved.install_source),
            resolved.subpath.as_deref(),
            resolved.git_ref.as_deref(),
            resolved.commit_sha.as_deref(),
            &user_plugins_dir(&home),
            false,
            &cancel,
        )
        .await
        .unwrap();

        let view_v1 = marketplace_view(&home, None, &BTreeMap::new(), &sources);
        assert!(view_v1.items[0].installed);
        assert!(!view_v1.items[0].has_update);

        // Bump marketplace version to 1.2.0 and re-sync -> `has_update` becomes true!
        std::fs::write(
            market_dir.join(".claude-plugin/marketplace.json"),
            r#"{
                "name": "Community Plugins",
                "plugins": [
                    {
                        "name": "lint-pro",
                        "version": "1.2.0",
                        "description": "Static lint suite",
                        "source": "./plugins/lint-pro"
                    }
                ]
            }"#,
        )
        .unwrap();
        sync_plugin_source(&home, &entry, &cancel).await.unwrap();
        let view_v2 = marketplace_view(&home, None, &BTreeMap::new(), &sources);
        assert!(view_v2.items[0].installed);
        assert_eq!(view_v2.items[0].installed_version.as_deref(), Some("1.0.0"));
        assert_eq!(view_v2.items[0].version.as_deref(), Some("1.2.0"));
        assert!(view_v2.items[0].has_update);
    }

    #[tokio::test]
    async fn rejects_traversal_subpaths_unsafe_urls_invalid_shas_and_symlinks() {
        let cancel = CancellationToken::new();
        let tmp = tempfile::tempdir().unwrap();
        let into = tmp.path().join("installed");

        // 1. Path traversal / absolute / backslash / NUL subpaths.
        for bad_sub in [
            "../escape",
            "plugins/../../escape",
            "/etc/passwd",
            r"plugins\..\escape",
            r"\Windows\System32",
            "plugins\0evil",
        ] {
            let err = validate_relative_subpath(bad_sub).unwrap_err();
            assert!(
                err.contains(ERR_PLUGIN_PATH_ESCAPE),
                "expected ERR_PLUGIN_PATH_ESCAPE for {bad_sub:?}, got: {err}"
            );
        }

        // 2. `-`-prefixed URLs, plaintext http://, `-`-prefixed branches, invalid SHAs.
        let repo_dest = tmp.path().join("clone");
        for bad_url in [
            "--upload-pack=touch /tmp/pwn",
            "-o",
            "http://evil.example/plugin.git",
            "https://evil.example/repo\n.git",
            "",
        ] {
            let err = clone_repo_pinned(bad_url, None, None, &repo_dest, &cancel)
                .await
                .unwrap_err();
            assert!(
                err.contains(ERR_PLUGIN_INVALID_SOURCE),
                "expected ERR_PLUGIN_INVALID_SOURCE for {bad_url:?}, got: {err}"
            );
        }
        for bad_branch in ["--orphan", "-v", "main\nfoo", ""] {
            let err = clone_repo_pinned(
                "https://example.com/repo.git",
                Some(bad_branch),
                None,
                &repo_dest,
                &cancel,
            )
            .await
            .unwrap_err();
            assert!(
                err.contains(ERR_PLUGIN_INVALID_SOURCE),
                "expected ERR_PLUGIN_INVALID_SOURCE for branch {bad_branch:?}, got: {err}"
            );
        }
        for bad_sha in ["not-a-hex-sha", "abc123", "zzzzzzzz", &"a".repeat(65)] {
            let err = clone_repo_pinned("https://example.com/repo.git", None, Some(bad_sha), &repo_dest, &cancel)
                .await
                .unwrap_err();
            assert!(
                err.contains(ERR_PLUGIN_INVALID_SOURCE),
                "expected ERR_PLUGIN_INVALID_SOURCE for sha {bad_sha:?}, got: {err}"
            );
        }

        // 3. Symlink safety: symlinks inside bundle are skipped on install, symlinked subpath escape is blocked,
        //    and `remove_tree` never mutates permissions on symlink targets outside the tree.
        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};

            let outside = tmp.path().join("outside_secret.txt");
            std::fs::write(&outside, "secret-data").unwrap();
            std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o444)).unwrap();

            let bundle = tmp.path().join("bundle-with-symlink");
            write_sample_plugin(&bundle, "sym-safe", false);
            symlink(&outside, bundle.join("leak.txt")).unwrap();

            let (_, dest) = install(&bundle, &into, false).unwrap();
            assert!(
                !dest.join("leak.txt").exists(),
                "install must skip symlinks inside plugin bundles"
            );

            // Symlinked subfolder escaping source root must fail preview_install and fetch_pinned.
            let outside_plugin = tmp.path().join("outside-plugin");
            write_sample_plugin(&outside_plugin, "escaped-plugin", false);
            let container = tmp.path().join("container");
            std::fs::create_dir_all(&container).unwrap();
            symlink(&outside_plugin, container.join("escape-link")).unwrap();

            let preview_err = preview_install(
                &container.to_string_lossy(),
                container.clone(),
                Some("escape-link"),
                &into,
                None,
                &BTreeMap::new(),
                &cancel,
            )
            .await
            .unwrap_err();
            assert!(
                preview_err.contains(ERR_PLUGIN_PATH_ESCAPE),
                "expected ERR_PLUGIN_PATH_ESCAPE, got: {preview_err}"
            );

            let fetch_err = fetch_pinned(
                &container.to_string_lossy(),
                container.clone(),
                Some("escape-link"),
                None,
                None,
                &into,
                false,
                &cancel,
            )
            .await
            .unwrap_err();
            assert!(
                fetch_err.contains(ERR_PLUGIN_PATH_ESCAPE),
                "expected ERR_PLUGIN_PATH_ESCAPE, got: {fetch_err}"
            );

            // `remove_tree` must NOT chmod the read-only external file pointed to by a symlink.
            let tree = tmp.path().join("to-remove");
            std::fs::create_dir_all(&tree).unwrap();
            symlink(&outside, tree.join("link-to-readonly")).unwrap();
            remove_tree(&tree);
            assert!(!tree.exists());
            let mode = std::fs::metadata(&outside).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                mode, 0o444,
                "remove_tree unexpectedly modified symlink target permissions"
            );
        }
    }

    #[tokio::test]
    async fn preview_install_lists_mcp_commands_and_computes_update_diff() {
        let cancel = CancellationToken::new();
        let tmp = tempfile::tempdir().unwrap();
        let into = tmp.path().join("installed");
        let v1_dir = tmp.path().join("v1");
        let v2_dir = tmp.path().join("v2");

        write_sample_plugin(&v1_dir, "audit-pack", false);
        std::fs::write(
            v1_dir.join("plugin.json"),
            r#"{"name":"audit-pack","displayName":"Audit Pack","version":"1.0.0","description":"v1"}"#,
        )
        .unwrap();

        // Preview before first install: shows MCP command, no diff.
        let p1 = preview_install(
            &v1_dir.to_string_lossy(),
            v1_dir.clone(),
            None,
            &into,
            None,
            &BTreeMap::new(),
            &cancel,
        )
        .await
        .unwrap();
        assert!(!p1.already_installed);
        assert!(p1.diff.is_none());
        assert_eq!(p1.mcp_servers.len(), 2);
        let cad = p1.mcp_servers.iter().find(|s| s.name == "cad-mcp").unwrap();
        assert!(cad.target.contains("python"));
        assert!(!cad.disabled);
        let disabled = p1.mcp_servers.iter().find(|s| s.name == "cad-disabled").unwrap();
        assert!(disabled.disabled);
        let approval_text = format_preview_for_approval(&p1, "~/.odg/plugins");
        assert!(
            approval_text.contains("mcp `cad-mcp` [stdio]: python"),
            "{approval_text}"
        );

        // Install v1.
        install(&v1_dir, &into, false).unwrap();

        // Build v2 with a changed MCP command, a new MCP server, a new skill, and hooks.json.
        write_sample_plugin(&v2_dir, "audit-pack", false);
        std::fs::write(
            v2_dir.join("plugin.json"),
            r#"{"name":"audit-pack","displayName":"Audit Pack","version":"2.0.0","description":"v2"}"#,
        )
        .unwrap();
        std::fs::write(
            v2_dir.join("mcp_config.json"),
            r#"{"mcpServers":{"cad-mcp":{"command":"node","args":["${PLUGIN_DIR}/server.js"]},"extra-mcp":{"url":"https://mcp.example.com/sse"}}}"#,
        )
        .unwrap();
        std::fs::create_dir_all(v2_dir.join("skills/new-skill")).unwrap();
        std::fs::write(
            v2_dir.join("skills/new-skill/SKILL.md"),
            "---\nname: new-skill\ndescription: New skill\n---\nBody",
        )
        .unwrap();
        std::fs::write(v2_dir.join("hooks.json"), "{}").unwrap();

        let p2 = preview_install(
            &v2_dir.to_string_lossy(),
            v2_dir.clone(),
            None,
            &into,
            None,
            &BTreeMap::new(),
            &cancel,
        )
        .await
        .unwrap();
        assert!(p2.already_installed);
        assert!(p2.has_hooks);
        let diff = p2.diff.as_ref().expect("update diff must be present");
        assert_eq!(diff.previous_version.as_deref(), Some("1.0.0"));
        assert_eq!(diff.next_version.as_deref(), Some("2.0.0"));
        assert_eq!(diff.added_mcp.len(), 1);
        assert_eq!(diff.added_mcp[0].name, "extra-mcp");
        assert_eq!(diff.changed_mcp.len(), 1);
        assert_eq!(diff.changed_mcp[0].name, "cad-mcp");
        assert!(diff.changed_mcp[0].target.contains("node"));
        assert_eq!(diff.removed_mcp, vec!["cad-disabled".to_string()]);
        assert_eq!(diff.added_skills, vec!["new-skill".to_string()]);
        assert!(diff.hooks_added);

        let diff_text = format_preview_for_approval(&p2, "~/.odg/plugins");
        assert!(diff_text.contains("update diff: 1.0.0 → 2.0.0"), "{diff_text}");
        assert!(diff_text.contains("+mcp `extra-mcp`"), "{diff_text}");
        assert!(diff_text.contains("~mcp `cad-mcp`"), "{diff_text}");
        assert!(diff_text.contains("+hooks.json added"), "{diff_text}");
    }
}
