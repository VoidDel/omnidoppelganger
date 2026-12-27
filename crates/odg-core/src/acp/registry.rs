//! Persistent registry and auto-detection for ACP-compatible coding agents (`~/.odg/acp.json`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::fsutil::{ensure_private_dir, write_private_atomically};

pub const ACP_PROVIDER_PREFIX: &str = "acp:";
const REGISTRY_FILE: &str = "acp.json";

/// Check whether a provider ID refers to an ACP agent (`acp:<agent_id>`).
pub fn is_acp_provider(provider_id: &str) -> bool {
    acp_agent_id(provider_id).is_some()
}

/// Extract `<agent_id>` from `acp:<agent_id>`.
pub fn acp_agent_id(provider_id: &str) -> Option<&str> {
    let rest = provider_id.strip_prefix(ACP_PROVIDER_PREFIX)?;
    let trimmed = rest.trim();
    if trimmed.is_empty() { None } else { Some(trimmed) }
}

/// Format a provider ID for an ACP agent.
pub fn acp_provider_id(agent_id: &str) -> String {
    format!("{ACP_PROVIDER_PREFIX}{agent_id}")
}

/// Configured ACP agent entry stored in `~/.odg/acp.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpAgentConfig {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub description: String,
}

fn default_true() -> bool {
    true
}

/// Status row returned to the UI when listing/detecting ACP agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpAgentStatus {
    #[serde(flatten)]
    pub config: AcpAgentConfig,
    pub installed: bool,
    pub resolved_path: Option<String>,
    pub builtin: bool,
}

struct BuiltinPreset {
    id: &'static str,
    name: &'static str,
    command: &'static str,
    args: &'static [&'static str],
    description: &'static str,
}

const BUILTIN_PRESETS: &[BuiltinPreset] = &[
    BuiltinPreset {
        id: "claude-code-acp",
        name: "Claude Code (ACP)",
        command: "claude-code-acp",
        args: &[],
        description: "Anthropic Claude Code via Agent Client Protocol",
    },
    BuiltinPreset {
        id: "codex-acp",
        name: "Codex (ACP)",
        command: "codex-acp",
        args: &[],
        description: "OpenAI Codex via Agent Client Protocol",
    },
    BuiltinPreset {
        id: "opencode-acp",
        name: "OpenCode (ACP)",
        command: "opencode",
        args: &["acp"],
        description: "OpenCode coding agent in ACP stdio mode",
    },
    BuiltinPreset {
        id: "gemini-acp",
        name: "Gemini CLI (ACP)",
        command: "gemini",
        args: &["--experimental-acp"],
        description: "Google Gemini CLI in ACP stdio mode",
    },
    BuiltinPreset {
        id: "pi-acp",
        name: "Pi (ACP)",
        command: "pi",
        args: &["--acp"],
        description: "Pi coding agent via ACP",
    },
    BuiltinPreset {
        id: "cline-acp",
        name: "Cline (ACP)",
        command: "cline",
        args: &["--acp"],
        description: "Cline CLI agent via ACP",
    },
];

#[derive(Debug, Default, Serialize, Deserialize)]
struct RegistryFile {
    #[serde(default)]
    agents: Vec<AcpAgentConfig>,
}

fn registry_path(home: &Path) -> PathBuf {
    home.join(REGISTRY_FILE)
}

/// Validate an ACP agent identifier (URL/file-safe slug).
pub fn validate_agent_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("[ERR_ACP_INVALID_ID] ACP agent id must be 1..64 characters".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        || trimmed.starts_with('.')
    {
        return Err("[ERR_ACP_INVALID_ID] ACP agent id may only contain letters, digits, '-', '_', '.'".to_string());
    }
    Ok(trimmed.to_string())
}

/// Load user-saved ACP agent configurations from `<home>/acp.json`.
pub fn load_custom_agents(home: &Path) -> Vec<AcpAgentConfig> {
    let path = registry_path(home);
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<RegistryFile>(&raw)
        .map(|f| f.agents)
        .unwrap_or_default()
}

fn save_custom_agents(home: &Path, agents: &[AcpAgentConfig]) -> Result<(), String> {
    ensure_private_dir(home).map_err(|e| format!("failed to prepare ODG home: {e}"))?;
    let body = serde_json::to_string_pretty(&RegistryFile {
        agents: agents.to_vec(),
    })
    .map_err(|e| format!("failed to serialize acp.json: {e}"))?;
    write_private_atomically(&registry_path(home), body.as_bytes())
        .map_err(|e| format!("failed to write acp.json: {e}"))
}

/// Resolve an executable on `PATH` (augmented with standard Homebrew/Cargo/NVM paths).
pub fn resolve_command_on_path(command: &str) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.is_absolute() || trimmed.contains(['/', '\\']) {
        return direct.is_file().then(|| direct.to_path_buf());
    }
    let search_path = std::env::var_os("PATH")?;
    #[cfg(windows)]
    let exts: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
        .split(';')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();

    for dir in std::env::split_paths(&search_path) {
        let candidate = dir.join(trimmed);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            for ext in &exts {
                let with_ext = dir.join(format!("{trimmed}{ext}"));
                if with_ext.is_file() {
                    return Some(with_ext);
                }
            }
        }
    }
    None
}

/// List all built-in ACP presets merged with user customizations and live installation status.
pub fn list_agents_status(home: &Path) -> Vec<AcpAgentStatus> {
    let custom = load_custom_agents(home);
    let mut by_id: BTreeMap<String, (AcpAgentConfig, bool)> = BTreeMap::new();

    for preset in BUILTIN_PRESETS {
        by_id.insert(
            preset.id.to_string(),
            (
                AcpAgentConfig {
                    id: preset.id.to_string(),
                    name: preset.name.to_string(),
                    command: preset.command.to_string(),
                    args: preset.args.iter().map(|s| (*s).to_string()).collect(),
                    env: BTreeMap::new(),
                    enabled: false,
                    description: preset.description.to_string(),
                },
                true,
            ),
        );
    }

    for agent in custom {
        let builtin = by_id.get(&agent.id).is_some_and(|(_, b)| *b);
        by_id.insert(agent.id.clone(), (agent, builtin));
    }

    by_id
        .into_values()
        .map(|(config, builtin)| {
            let resolved = resolve_command_on_path(&config.command);
            AcpAgentStatus {
                installed: resolved.is_some(),
                resolved_path: resolved.map(|p| p.display().to_string()),
                config,
                builtin,
            }
        })
        .collect()
}

/// Find a configured ACP agent by its bare id (or `acp:<id>`).
pub fn find_agent(home: &Path, id_or_provider: &str) -> Option<AcpAgentConfig> {
    let id = acp_agent_id(id_or_provider).unwrap_or(id_or_provider);
    if let Some(found) = load_custom_agents(home).into_iter().find(|a| a.id == id) {
        return Some(found);
    }
    BUILTIN_PRESETS.iter().find(|p| p.id == id).map(|p| AcpAgentConfig {
        id: p.id.to_string(),
        name: p.name.to_string(),
        command: p.command.to_string(),
        args: p.args.iter().map(|s| (*s).to_string()).collect(),
        env: BTreeMap::new(),
        enabled: false,
        description: p.description.to_string(),
    })
}

/// Save or update an ACP agent configuration in `<home>/acp.json`.
pub fn save_agent(home: &Path, mut agent: AcpAgentConfig) -> Result<AcpAgentConfig, String> {
    agent.id = validate_agent_id(&agent.id)?;
    agent.name = agent.name.trim().to_string();
    if agent.name.is_empty() {
        agent.name = agent.id.clone();
    }
    agent.command = agent.command.trim().to_string();
    if agent.command.is_empty() {
        return Err("[ERR_ACP_INVALID_COMMAND] ACP agent command must not be empty".to_string());
    }

    let mut list = load_custom_agents(home);
    if let Some(existing) = list.iter_mut().find(|a| a.id == agent.id) {
        *existing = agent.clone();
    } else {
        list.push(agent.clone());
    }
    save_custom_agents(home, &list)?;
    Ok(agent)
}

/// Remove a custom ACP agent configuration (built-in presets revert to default disabled state).
pub fn remove_agent(home: &Path, id: &str) -> Result<bool, String> {
    let id = acp_agent_id(id).unwrap_or(id);
    let mut list = load_custom_agents(home);
    let before = list.len();
    list.retain(|a| a.id != id);
    if list.len() != before {
        save_custom_agents(home, &list)?;
        return Ok(true);
    }
    Ok(false)
}
