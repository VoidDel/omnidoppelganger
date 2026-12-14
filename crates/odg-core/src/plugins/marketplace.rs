//! Third-party plugin marketplaces / registries (`灵宝坊`), compatible with
//! Claude Code `.claude-plugin/marketplace.json`, Antigravity `marketplace.json`,
//! standalone HTTPS JSON catalogs, and plain multi-plugin Git repositories.
//!
//! Design invariants:
//! - **Zero unprompted background traffic**: reading the marketplace view only reads
//!   cached catalog snapshots under `$ODG_HOME/cache/marketplaces/<id>.json`. Network
//!   or Git fetches happen strictly when the user adds or refreshes a source.
//! - **Zero code execution during catalog sync**: syncing a source only parses JSON
//!   manifests and static directory metadata; plugin installation still flows through
//!   [`super::fetch_pinned`] (with commit SHA verification when pinned) and user approval.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::{
    ERR_PLUGIN_NOT_FOUND, ERR_PLUGIN_PATH_ESCAPE, ERR_PLUGIN_SOURCE_EXISTS, ERR_PLUGIN_SOURCE_FETCH_FAILED,
    ERR_PLUGIN_SOURCE_INVALID, ERR_PLUGIN_SOURCE_NOT_FOUND, PluginConfig, clone_repo_pinned, coded, discover,
    is_valid_plugin_name, list_plugin_agents, list_prompt_names, list_rule_files, plugins_within, read_manifest,
    read_plugin_mcp_raw, remove_tree, validate_relative_subpath,
};
use crate::fsutil::{ensure_private_dir, write_private_atomically};

const MARKETPLACE_MANIFEST_PATHS: &[&str] = &[
    ".claude-plugin/marketplace.json",
    "marketplace.json",
    ".antigravity-plugin/marketplace.json",
    ".gemini-plugin/marketplace.json",
];
const MAX_INDEX_BYTES: usize = 2 * 1024 * 1024;
const MAX_REDIRECTS: usize = 3;
const HTTP_FETCH_TIMEOUT: Duration = Duration::from_secs(15);

fn default_true() -> bool {
    true
}

/// Configured third-party plugin marketplace / source stored in `Settings.plugin_sources`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginSourceEntry {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// Cached catalog item persisted under `$ODG_HOME/cache/marketplaces/<id>.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedMarketplaceItem {
    pub name: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub install_source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subpath: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    #[serde(default)]
    pub mcp_count: usize,
    #[serde(default)]
    pub skill_count: usize,
    #[serde(default)]
    pub agent_count: usize,
    #[serde(default)]
    pub rule_count: usize,
    #[serde(default)]
    pub prompt_count: usize,
}

/// Cached marketplace snapshot on disk.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CachedMarketplaceCatalog {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub items: Vec<CachedMarketplaceItem>,
}

/// Source status row surfaced in `MarketplaceView`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MarketplaceSourceStatus {
    pub id: String,
    pub name: String,
    pub url: String,
    pub branch: Option<String>,
    pub enabled: bool,
    pub description: Option<String>,
    pub plugin_count: usize,
    pub updated_at: Option<String>,
    pub last_error: Option<String>,
}

/// Enriched marketplace item with live local installation comparison.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MarketplacePluginView {
    pub source_id: String,
    pub source_name: String,
    /// Shorthand install specifier (`<name>@<source_id>`).
    pub spec: String,
    pub name: String,
    pub display_name: String,
    pub version: Option<String>,
    pub description: String,
    pub author: Option<String>,
    pub category: Option<String>,
    pub homepage: Option<String>,
    pub install_source: String,
    pub subpath: Option<String>,
    pub git_ref: Option<String>,
    pub commit_sha: Option<String>,
    pub mcp_count: usize,
    pub skill_count: usize,
    pub agent_count: usize,
    pub rule_count: usize,
    pub prompt_count: usize,
    pub installed: bool,
    pub installed_version: Option<String>,
    pub has_update: bool,
}

/// Payload returned by `list_plugin_marketplace`, `add_plugin_source`, `remove_plugin_source`, and `refresh_plugin_sources`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MarketplaceView {
    pub sources: Vec<MarketplaceSourceStatus>,
    pub items: Vec<MarketplacePluginView>,
}

/// Concrete installation target resolved from `<plugin>@<source_id>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedMarketplaceTarget {
    pub plugin_name: String,
    pub source_id: String,
    pub source_name: String,
    pub install_source: String,
    pub subpath: Option<String>,
    pub git_ref: Option<String>,
    pub commit_sha: Option<String>,
    pub version: Option<String>,
    pub description: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawOwner {
    Text(String),
    Object {
        #[serde(default)]
        name: String,
    },
}

impl RawOwner {
    fn into_name(self) -> Option<String> {
        let s = match self {
            Self::Text(t) => t,
            Self::Object { name } => name,
        };
        let trimmed = s.trim().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawItemSource {
    Text(String),
    Object {
        #[serde(default, alias = "type")]
        source: String,
        #[serde(default, alias = "repo", alias = "repository")]
        url: String,
        #[serde(default, alias = "subpath")]
        path: Option<String>,
        #[serde(default, alias = "branch", alias = "tag")]
        r#ref: Option<String>,
        #[serde(default, alias = "commit")]
        sha: Option<String>,
    },
}

#[derive(Deserialize)]
struct RawMarketplaceEntry {
    name: String,
    #[serde(default, alias = "displayName")]
    display_name: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    description: String,
    #[serde(default)]
    author: Option<RawOwner>,
    #[serde(default)]
    category: Option<String>,
    #[serde(default, alias = "repository")]
    homepage: Option<String>,
    source: RawItemSource,
}

#[derive(Deserialize)]
struct RawMarketplaceFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    owner: Option<RawOwner>,
    #[serde(default, alias = "entries", alias = "items")]
    plugins: Vec<RawMarketplaceEntry>,
}

pub fn marketplace_cache_dir(home: &Path) -> PathBuf {
    home.join("cache").join("marketplaces")
}

fn cache_file_path(home: &Path, id: &str) -> PathBuf {
    marketplace_cache_dir(home).join(format!("{id}.json"))
}

pub fn read_cached_catalog(home: &Path, id: &str) -> Option<CachedMarketplaceCatalog> {
    if !is_valid_plugin_name(id) {
        return None;
    }
    let raw = std::fs::read_to_string(cache_file_path(home, id)).ok()?;
    serde_json::from_str(raw.strip_prefix('\u{feff}').unwrap_or(&raw)).ok()
}

pub fn remove_cached_catalog(home: &Path, id: &str) {
    if is_valid_plugin_name(id) {
        let _ = std::fs::remove_file(cache_file_path(home, id));
    }
}

fn write_cached_catalog(home: &Path, catalog: &CachedMarketplaceCatalog) -> Result<(), String> {
    let dir = marketplace_cache_dir(home);
    ensure_private_dir(&dir).map_err(|e| format!("Cannot create marketplace cache directory: {e}"))?;
    let json = serde_json::to_string_pretty(catalog).map_err(|e| e.to_string())?;
    write_private_atomically(&cache_file_path(home, &catalog.id), json.as_bytes()).map_err(|e| e.to_string())
}

fn slugify_id(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if (ch == '.' || ch == ' ' || ch == '/') && !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 56 {
            break;
        }
    }
    let trimmed = out.trim_matches(['-', '_']).to_string();
    if trimmed.is_empty() || !trimmed.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()) {
        format!("source-{}", trimmed.trim_start_matches(['-', '_']))
            .trim_end_matches('-')
            .to_string()
    } else {
        trimmed
    }
}

fn is_github_shorthand(s: &str) -> bool {
    if s.contains("://") || s.contains('\\') || s.starts_with('.') || s.starts_with('/') || s.starts_with('~') {
        return false;
    }
    let parts: Vec<&str> = s.split('/').collect();
    parts.len() == 2
        && parts.iter().all(|&seg| {
            !seg.is_empty()
                && seg != "."
                && seg != ".."
                && seg
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
}

fn is_direct_json_url(url: &str) -> bool {
    let Ok(parsed) = crate::web::parse_http_url(url) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    parsed.path().to_ascii_lowercase().ends_with(".json")
}

fn is_plaintext_http_url(url: &str) -> bool {
    url.trim().to_ascii_lowercase().starts_with("http://")
}

fn is_valid_commit_sha(sha: &str) -> bool {
    (7..=64).contains(&sha.len()) && sha.chars().all(|c| c.is_ascii_hexdigit())
}

fn is_safe_git_ref(r: &str) -> bool {
    !r.is_empty() && !r.starts_with('-') && !r.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Normalize user input (`owner/repo`, Git URL, HTTPS `.json` catalog URL, or local directory)
/// into a validated [`PluginSourceEntry`], checking against `existing` for duplicates.
pub fn prepare_source_entry(
    raw_locator: &str,
    custom_name: Option<&str>,
    custom_branch: Option<&str>,
    existing: &[PluginSourceEntry],
) -> Result<PluginSourceEntry, String> {
    let trimmed = raw_locator.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.chars().any(char::is_control) {
        return Err(coded(
            ERR_PLUGIN_SOURCE_INVALID,
            "Plugin source URL or repository cannot be empty.",
        ));
    }

    if is_plaintext_http_url(trimmed) {
        return Err(coded(
            ERR_PLUGIN_SOURCE_INVALID,
            "Plaintext `http://` plugin marketplace URLs are not allowed; use `https://` or SSH instead.",
        ));
    }

    let mut branch = custom_branch
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(str::to_string);
    if let Some(ref b) = branch
        && !is_safe_git_ref(b)
    {
        return Err(coded(
            ERR_PLUGIN_SOURCE_INVALID,
            format!("Refusing unsafe Git branch `{b}`."),
        ));
    }

    let (normalized_url, inferred_name) = if is_direct_json_url(trimmed) {
        let no_q = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
        let segs: Vec<&str> = no_q.trim_end_matches('/').split('/').collect();
        let guess = segs
            .iter()
            .rev()
            .skip(1)
            .find(|s| !s.is_empty() && **s != ".claude-plugin" && !s.contains('.'))
            .copied()
            .unwrap_or("marketplace");
        (trimmed.to_string(), guess.to_string())
    } else if !Path::new(trimmed).exists() && is_github_shorthand(trimmed) {
        let repo_name = trimmed
            .split('/')
            .nth(1)
            .unwrap_or("marketplace")
            .trim_end_matches(".git");
        (format!("https://github.com/{trimmed}.git"), repo_name.to_string())
    } else if let Some((git_url, parsed_branch, _)) = crate::skills::git_source(trimmed) {
        if branch.is_none() {
            branch = parsed_branch;
        }
        let repo_name = git_url
            .trim_end_matches('/')
            .rsplit(['/', ':'])
            .next()
            .unwrap_or("marketplace")
            .trim_end_matches(".git")
            .to_string();
        (git_url, repo_name)
    } else {
        let local = Path::new(trimmed);
        if !local.is_dir() {
            return Err(coded(
                ERR_PLUGIN_SOURCE_INVALID,
                format!(
                    "`{trimmed}` is neither a reachable local directory, a `owner/repo` GitHub shorthand, a Git URL, nor an HTTPS `.json` catalog URL."
                ),
            ));
        }
        let dir_name = local
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("local-marketplace")
            .to_string();
        (trimmed.to_string(), dir_name)
    };

    if existing
        .iter()
        .any(|e| e.url.eq_ignore_ascii_case(&normalized_url) && e.branch == branch)
    {
        return Err(coded(
            ERR_PLUGIN_SOURCE_EXISTS,
            format!("Plugin source `{normalized_url}` is already added."),
        ));
    }

    let display_name = custom_name
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| inferred_name.clone());

    let base_id = slugify_id(custom_name.filter(|s| !s.trim().is_empty()).unwrap_or(&inferred_name));
    let mut id = if is_valid_plugin_name(&base_id) {
        base_id.clone()
    } else {
        "marketplace".to_string()
    };
    let mut suffix = 2usize;
    while existing.iter().any(|e| e.id.eq_ignore_ascii_case(&id)) {
        id = format!("{base_id}-{suffix}");
        suffix += 1;
    }

    Ok(PluginSourceEntry {
        id,
        name: display_name,
        url: normalized_url,
        branch,
        enabled: true,
    })
}

/// Parse `<plugin>@<source_id>` shorthand while ignoring SSH/HTTP URLs (`git@github.com:...`, `https://user@host/...`).
pub fn parse_marketplace_spec(raw: &str) -> Option<(&str, &str)> {
    let trimmed = raw.trim();
    if trimmed.contains("://") || trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains(':') {
        return None;
    }
    let (plugin, source) = trimmed.split_once('@')?;
    if is_valid_plugin_name(plugin) && is_valid_plugin_name(source) {
        Some((plugin, source))
    } else {
        None
    }
}

/// Resolve `<plugin>@<source_id>` against configured `sources` and cached catalogs on disk.
pub fn resolve_marketplace_spec(
    home: &Path,
    sources: &[PluginSourceEntry],
    spec: &str,
) -> Result<ResolvedMarketplaceTarget, String> {
    let Some((plugin_name, source_id)) = parse_marketplace_spec(spec) else {
        return Err(coded(
            ERR_PLUGIN_SOURCE_INVALID,
            format!("`{spec}` is not a valid `<plugin>@<source>` specifier."),
        ));
    };
    let source = sources
        .iter()
        .find(|s| s.id.eq_ignore_ascii_case(source_id))
        .ok_or_else(|| {
            coded(
                ERR_PLUGIN_SOURCE_NOT_FOUND,
                format!("Plugin source `{source_id}` is not configured."),
            )
        })?;
    let cached = read_cached_catalog(home, &source.id).ok_or_else(|| {
        coded(
            ERR_PLUGIN_SOURCE_NOT_FOUND,
            format!(
                "Catalog for `{}` has not been synced yet; refresh plugin sources first.",
                source.id
            ),
        )
    })?;
    let item = cached
        .items
        .into_iter()
        .find(|it| it.name.eq_ignore_ascii_case(plugin_name))
        .ok_or_else(|| {
            coded(
                ERR_PLUGIN_NOT_FOUND,
                format!("Plugin `{plugin_name}` was not found in source `{}`.", source.name),
            )
        })?;
    Ok(ResolvedMarketplaceTarget {
        plugin_name: item.name,
        source_id: source.id.clone(),
        source_name: source.name.clone(),
        install_source: item.install_source,
        subpath: item.subpath,
        git_ref: item.git_ref,
        commit_sha: item.commit_sha,
        version: item.version,
        description: item.description,
    })
}

fn enrich_from_local_bundle(bundle_dir: &Path, item: &mut CachedMarketplaceItem) {
    if !bundle_dir.is_dir() {
        return;
    }
    if let Ok(manifest) = read_manifest(bundle_dir) {
        if let Some(dn) = &manifest.display_name
            && item.display_name == item.name
        {
            item.display_name = dn.clone();
        }
        if item.version.is_none() {
            item.version = manifest.version.clone();
        }
        if item.description.is_empty() && !manifest.description.is_empty() {
            item.description = manifest.description.clone();
        }
        if item.author.is_none() {
            item.author = manifest.author.clone();
        }
        if item.homepage.is_none() {
            item.homepage = manifest.repository.clone();
        }
        item.mcp_count = read_plugin_mcp_raw(bundle_dir, Some(&manifest))
            .values()
            .filter(|c| !c.disabled)
            .count();
        item.rule_count = list_rule_files(bundle_dir, Some(&manifest)).len();
    } else {
        item.mcp_count = read_plugin_mcp_raw(bundle_dir, None)
            .values()
            .filter(|c| !c.disabled)
            .count();
        item.rule_count = list_rule_files(bundle_dir, None).len();
    }
    item.skill_count = crate::skills::discover(&[bundle_dir.join("skills")]).len();
    item.agent_count = list_plugin_agents(&item.name, bundle_dir)
        .into_iter()
        .filter(|a| a.subagent)
        .count();
    item.prompt_count = list_prompt_names(bundle_dir).len();
}

fn clean_rel_subpath(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim().trim_start_matches("./").trim_matches('/');
    if trimmed.is_empty() || trimmed == "." {
        return Ok(None);
    }
    validate_relative_subpath(trimmed)?;
    Ok(Some(trimmed.replace('\\', "/")))
}

fn infer_repo_from_raw_json_url(json_url: &str) -> Option<(String, Option<String>)> {
    // Support `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/...`
    let rest = json_url.strip_prefix("https://raw.githubusercontent.com/")?;
    let segs: Vec<&str> = rest.split('/').collect();
    if segs.len() >= 4 {
        let owner = segs[0];
        let repo = segs[1];
        let git_ref = segs[2];
        return Some((
            format!("https://github.com/{owner}/{repo}.git"),
            Some(git_ref.to_string()),
        ));
    }
    None
}

type ParsedCatalog = (Option<String>, Option<String>, Vec<CachedMarketplaceItem>);

fn parse_marketplace_json(
    raw_text: &str,
    default_install_source: Option<&str>,
    default_git_ref: Option<&str>,
    local_repo_root: Option<&Path>,
) -> Result<ParsedCatalog, String> {
    let parsed: RawMarketplaceFile = serde_json::from_str(raw_text.strip_prefix('\u{feff}').unwrap_or(raw_text))
        .map_err(|e| coded(ERR_PLUGIN_SOURCE_INVALID, format!("Invalid marketplace JSON: {e}")))?;

    let catalog_name = parsed.name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let catalog_desc = parsed
        .description
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let fallback_owner = parsed.owner.and_then(RawOwner::into_name);

    let mut items = Vec::new();
    for entry in parsed.plugins {
        let name = entry.name.trim().to_string();
        if !is_valid_plugin_name(&name) {
            continue;
        }
        let resolved_source = match entry.source {
            RawItemSource::Text(s) => {
                let st = s.trim();
                if is_plaintext_http_url(st) || st.starts_with('-') || st.chars().any(char::is_control) {
                    Err(coded(
                        ERR_PLUGIN_SOURCE_INVALID,
                        format!("Refusing unsafe or plaintext source `{st}` in marketplace entry `{name}`."),
                    ))
                } else if st.starts_with("https://") || st.starts_with("git@") || st.starts_with("ssh://") {
                    if let Some((git_url, b, sub)) = crate::skills::git_source(st) {
                        if b.as_deref().is_some_and(|r| !is_safe_git_ref(r)) {
                            Err(coded(
                                ERR_PLUGIN_SOURCE_INVALID,
                                format!("Refusing unsafe Git ref in marketplace entry `{name}`."),
                            ))
                        } else {
                            Ok((git_url, sub, b, None))
                        }
                    } else {
                        Ok((st.to_string(), None, None, None))
                    }
                } else if !Path::new(st).exists() && is_github_shorthand(st) {
                    Ok((format!("https://github.com/{st}.git"), None, None, None))
                } else {
                    let Some(base_src) = default_install_source else {
                        continue;
                    };
                    match clean_rel_subpath(st) {
                        Ok(sub) => Ok((base_src.to_string(), sub, default_git_ref.map(str::to_string), None)),
                        Err(err) => Err(err),
                    }
                }
            }
            RawItemSource::Object {
                source: kind,
                url,
                path,
                r#ref,
                sha,
            } => {
                let sub = match path {
                    Some(p) => match clean_rel_subpath(&p) {
                        Ok(s) => s,
                        Err(_) => continue,
                    },
                    None => None,
                };
                let url_trim = url.trim();
                let clean_ref = r#ref.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
                let clean_sha = sha.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
                if clean_ref.as_deref().is_some_and(|r| !is_safe_git_ref(r))
                    || clean_sha.as_deref().is_some_and(|s| !is_valid_commit_sha(s))
                {
                    continue;
                }
                if url_trim.is_empty() || kind == "local" {
                    let Some(base_src) = default_install_source else {
                        continue;
                    };
                    Ok((
                        base_src.to_string(),
                        sub,
                        clean_ref.or_else(|| default_git_ref.map(str::to_string)),
                        clean_sha,
                    ))
                } else if is_plaintext_http_url(url_trim)
                    || url_trim.starts_with('-')
                    || url_trim.chars().any(char::is_control)
                {
                    Err(coded(
                        ERR_PLUGIN_SOURCE_INVALID,
                        format!("Refusing unsafe or plaintext source URL `{url_trim}` in marketplace entry `{name}`."),
                    ))
                } else if is_github_shorthand(url_trim) {
                    Ok((format!("https://github.com/{url_trim}.git"), sub, clean_ref, clean_sha))
                } else if let Some((git_url, parsed_b, parsed_sub)) = crate::skills::git_source(url_trim) {
                    if parsed_b.as_deref().is_some_and(|r| !is_safe_git_ref(r)) {
                        Err(coded(
                            ERR_PLUGIN_SOURCE_INVALID,
                            format!("Refusing unsafe Git ref in marketplace entry `{name}`."),
                        ))
                    } else {
                        let merged_sub = match (parsed_sub, sub) {
                            (Some(a), Some(b)) => match clean_rel_subpath(&format!("{a}/{b}")) {
                                Ok(s) => s,
                                Err(_) => continue,
                            },
                            (Some(a), None) => Some(a),
                            (None, b) => b,
                        };
                        Ok((git_url, merged_sub, clean_ref.or(parsed_b), clean_sha))
                    }
                } else {
                    Err(coded(
                        ERR_PLUGIN_PATH_ESCAPE,
                        format!("Unsupported plugin source URL `{url_trim}` in marketplace entry `{name}`."),
                    ))
                }
            }
        };

        let Ok((install_source, subpath, git_ref, commit_sha)) = resolved_source else {
            continue;
        };

        let mut item = CachedMarketplaceItem {
            display_name: entry
                .display_name
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| name.clone()),
            name: name.clone(),
            version: entry.version.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            description: entry.description.trim().to_string(),
            author: entry
                .author
                .and_then(RawOwner::into_name)
                .or_else(|| fallback_owner.clone()),
            category: entry.category.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            homepage: entry.homepage.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            install_source: install_source.clone(),
            subpath: subpath.clone(),
            git_ref,
            commit_sha,
            mcp_count: 0,
            skill_count: 0,
            agent_count: 0,
            rule_count: 0,
            prompt_count: 0,
        };

        if let Some(root) = local_repo_root
            && default_install_source.is_some_and(|ds| ds == install_source)
        {
            let bundle_dir = match &subpath {
                Some(rel) => root.join(rel),
                None => root.to_path_buf(),
            };
            enrich_from_local_bundle(&bundle_dir, &mut item);
        }

        items.retain(|existing: &CachedMarketplaceItem| !existing.name.eq_ignore_ascii_case(&item.name));
        items.push(item);
    }

    items.sort_by(|a, b| a.name.cmp(&b.name));
    Ok((catalog_name, catalog_desc, items))
}

fn scan_directory_as_marketplace(
    root: &Path,
    install_source: &str,
    git_ref: Option<&str>,
) -> Result<ParsedCatalog, String> {
    for rel in MARKETPLACE_MANIFEST_PATHS {
        let candidate = root.join(rel);
        if candidate.is_file() {
            let raw = std::fs::read_to_string(&candidate).map_err(|e| {
                coded(
                    ERR_PLUGIN_SOURCE_INVALID,
                    format!("Cannot read {}: {e}", candidate.display()),
                )
            })?;
            return parse_marketplace_json(&raw, Some(install_source), git_ref, Some(root));
        }
    }

    // Fallback: single-plugin root or multi-plugin monorepo directory scan.
    let mut items = Vec::new();
    if let Ok(manifest) = read_manifest(root) {
        let mut item = CachedMarketplaceItem {
            name: manifest.name.clone(),
            display_name: manifest.display_name.clone().unwrap_or_else(|| manifest.name.clone()),
            version: manifest.version.clone(),
            description: manifest.description.clone(),
            author: manifest.author.clone(),
            category: None,
            homepage: manifest.repository.clone(),
            install_source: install_source.to_string(),
            subpath: None,
            git_ref: git_ref.map(str::to_string),
            commit_sha: None,
            mcp_count: 0,
            skill_count: 0,
            agent_count: 0,
            rule_count: 0,
            prompt_count: 0,
        };
        enrich_from_local_bundle(root, &mut item);
        items.push(item);
        return Ok((None, None, items));
    }

    for sub in plugins_within(root) {
        let bundle_dir = root.join(&sub);
        let Ok(manifest) = read_manifest(&bundle_dir) else {
            continue;
        };
        let mut item = CachedMarketplaceItem {
            name: manifest.name.clone(),
            display_name: manifest.display_name.clone().unwrap_or_else(|| manifest.name.clone()),
            version: manifest.version.clone(),
            description: manifest.description.clone(),
            author: manifest.author.clone(),
            category: None,
            homepage: manifest.repository.clone(),
            install_source: install_source.to_string(),
            subpath: Some(sub),
            git_ref: git_ref.map(str::to_string),
            commit_sha: None,
            mcp_count: 0,
            skill_count: 0,
            agent_count: 0,
            rule_count: 0,
            prompt_count: 0,
        };
        enrich_from_local_bundle(&bundle_dir, &mut item);
        items.retain(|existing: &CachedMarketplaceItem| !existing.name.eq_ignore_ascii_case(&item.name));
        items.push(item);
    }

    items.sort_by(|a, b| a.name.cmp(&b.name));
    Ok((None, None, items))
}

fn marketplace_redirect_allowed(origin: &reqwest::Url, target: &reqwest::Url) -> bool {
    target.scheme() == "https" && crate::web::same_origin_host(origin, target)
}

async fn fetch_http_json(url: &str, cancel: &CancellationToken) -> Result<String, String> {
    let origin = crate::web::parse_http_url(url).map_err(|e| {
        coded(
            ERR_PLUGIN_SOURCE_INVALID,
            format!("Invalid marketplace URL `{url}`: {e}"),
        )
    })?;
    if origin.scheme() != "https" {
        return Err(coded(
            ERR_PLUGIN_SOURCE_INVALID,
            format!("Refusing non-HTTPS marketplace catalog URL `{url}`."),
        ));
    }
    let redirect_origin = origin.clone();
    let redirects = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            attempt.error("too many redirects while fetching marketplace catalog")
        } else if marketplace_redirect_allowed(&redirect_origin, attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("refusing cross-origin or non-HTTPS redirect for marketplace catalog")
        }
    });
    let client = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(HTTP_FETCH_TIMEOUT)
        .timeout(HTTP_FETCH_TIMEOUT)
        .redirect(redirects)
        .dns_resolver(crate::web::SafeDnsResolver::new(false))
        .build()
        .map_err(|e| coded(ERR_PLUGIN_SOURCE_FETCH_FAILED, e.to_string()))?;
    let fut = async {
        let mut resp = client
            .get(origin)
            .send()
            .await
            .map_err(|e| coded(ERR_PLUGIN_SOURCE_FETCH_FAILED, format!("Failed to fetch `{url}`: {e}")))?;
        if !resp.status().is_success() {
            return Err(coded(
                ERR_PLUGIN_SOURCE_FETCH_FAILED,
                format!("HTTP {} from `{url}`.", resp.status()),
            ));
        }
        if resp.content_length().is_some_and(|len| len as usize > MAX_INDEX_BYTES) {
            return Err(coded(
                ERR_PLUGIN_SOURCE_INVALID,
                format!("Marketplace JSON at `{url}` exceeds 2 MB limit."),
            ));
        }
        let mut buf = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| coded(ERR_PLUGIN_SOURCE_FETCH_FAILED, format!("Failed reading `{url}`: {e}")))?
        {
            if buf.len().saturating_add(chunk.len()) > MAX_INDEX_BYTES {
                return Err(coded(
                    ERR_PLUGIN_SOURCE_INVALID,
                    format!("Marketplace JSON at `{url}` exceeds 2 MB limit."),
                ));
            }
            buf.extend_from_slice(&chunk);
        }
        String::from_utf8(buf)
            .map_err(|e| coded(ERR_PLUGIN_SOURCE_INVALID, format!("Marketplace JSON is not UTF-8: {e}")))
    };
    tokio::select! {
        res = fut => res,
        () = cancel.cancelled() => Err("Cancelled.".to_string()),
    }
}

/// Sync a single [`PluginSourceEntry`], updating its `$ODG_HOME/cache/marketplaces/<id>.json` snapshot.
pub async fn sync_plugin_source(
    home: &Path,
    entry: &PluginSourceEntry,
    cancel: &CancellationToken,
) -> Result<CachedMarketplaceCatalog, String> {
    let stamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let fetched = if is_plaintext_http_url(&entry.url) {
        Err(coded(
            ERR_PLUGIN_SOURCE_INVALID,
            format!("Refusing plaintext `http://` marketplace URL `{}`.", entry.url),
        ))
    } else if is_direct_json_url(&entry.url) {
        let inferred = infer_repo_from_raw_json_url(&entry.url);
        let default_src = inferred.as_ref().map(|(u, _)| u.as_str());
        let default_ref = entry
            .branch
            .as_deref()
            .or_else(|| inferred.as_ref().and_then(|(_, r)| r.as_deref()));
        fetch_http_json(&entry.url, cancel)
            .await
            .and_then(|raw| parse_marketplace_json(&raw, default_src, default_ref, None))
    } else if let Some((git_url, parsed_branch, sub)) = crate::skills::git_source(&entry.url) {
        let effective_branch = entry.branch.as_deref().or(parsed_branch.as_deref());
        let temp_holder = crate::fsutil::create_private_subdir("marketplaces")
            .map_err(|e| format!("Cannot create temporary marketplace directory: {e}"))?;
        let repo_dir = temp_holder.join("repo");
        let res = match clone_repo_pinned(&git_url, effective_branch, None, &repo_dir, cancel).await {
            Ok(_head_sha) => {
                let scan_root = match sub.as_deref().filter(|s| !s.is_empty()) {
                    Some(rel) if validate_relative_subpath(rel).is_ok() => repo_dir.join(rel),
                    _ => repo_dir.clone(),
                };
                scan_directory_as_marketplace(&scan_root, &git_url, effective_branch)
            }
            Err(err) => Err(err),
        };
        remove_tree(&temp_holder);
        res
    } else {
        let local = Path::new(&entry.url);
        if !local.is_dir() {
            Err(coded(
                ERR_PLUGIN_SOURCE_FETCH_FAILED,
                format!("Local plugin source directory `{}` does not exist.", entry.url),
            ))
        } else {
            scan_directory_as_marketplace(local, &entry.url, None)
        }
    };

    match fetched {
        Ok((catalog_name, description, items)) => {
            let catalog = CachedMarketplaceCatalog {
                id: entry.id.clone(),
                catalog_name,
                description,
                updated_at: stamp,
                last_error: None,
                items,
            };
            write_cached_catalog(home, &catalog)?;
            Ok(catalog)
        }
        Err(err) => {
            let mut prev = read_cached_catalog(home, &entry.id).unwrap_or_else(|| CachedMarketplaceCatalog {
                id: entry.id.clone(),
                ..Default::default()
            });
            prev.last_error = Some(err.clone());
            let _ = write_cached_catalog(home, &prev);
            Err(err)
        }
    }
}

fn version_newer(installed: Option<&str>, candidate: Option<&str>) -> bool {
    let (Some(inst), Some(cand)) = (installed.map(str::trim), candidate.map(str::trim)) else {
        return false;
    };
    if inst.is_empty() || cand.is_empty() || inst == cand {
        return false;
    }
    let parse_nums = |v: &str| -> Option<Vec<u64>> {
        let core = v.trim_start_matches(['v', 'V']).split(['-', '+']).next()?;
        core.split('.').map(|p| p.parse::<u64>().ok()).collect()
    };
    match (parse_nums(inst), parse_nums(cand)) {
        (Some(a), Some(b)) => b > a,
        _ => cand != inst,
    }
}

/// Build [`MarketplaceView`] purely from cached source snapshots and currently discovered local plugins.
pub fn marketplace_view(
    home: &Path,
    trusted_workspace: Option<&Path>,
    plugin_settings: &BTreeMap<String, PluginConfig>,
    sources: &[PluginSourceEntry],
) -> MarketplaceView {
    let installed_map: BTreeMap<String, Option<String>> = discover(Some(home), trusted_workspace, plugin_settings)
        .into_iter()
        .map(|p| (p.manifest.name.to_ascii_lowercase(), p.manifest.version))
        .collect();

    let mut source_statuses = Vec::with_capacity(sources.len());
    let mut all_items = Vec::new();

    for src in sources {
        let cached = read_cached_catalog(home, &src.id);
        let plugin_count = cached.as_ref().map_or(0, |c| c.items.len());
        let updated_at = cached
            .as_ref()
            .and_then(|c| (!c.updated_at.is_empty()).then(|| c.updated_at.clone()));
        let description = cached.as_ref().and_then(|c| c.description.clone());
        let last_error = cached.as_ref().and_then(|c| c.last_error.clone());
        let effective_name = cached
            .as_ref()
            .and_then(|c| c.catalog_name.as_deref())
            .filter(|_| src.name == src.id)
            .map(str::to_string)
            .unwrap_or_else(|| src.name.clone());

        source_statuses.push(MarketplaceSourceStatus {
            id: src.id.clone(),
            name: effective_name.clone(),
            url: src.url.clone(),
            branch: src.branch.clone(),
            enabled: src.enabled,
            description,
            plugin_count,
            updated_at,
            last_error,
        });

        if !src.enabled {
            continue;
        }
        if let Some(cat) = cached {
            for item in cat.items {
                let installed_entry = installed_map.get(&item.name.to_ascii_lowercase());
                let installed = installed_entry.is_some();
                let installed_version = installed_entry.and_then(Clone::clone);
                let has_update = installed && version_newer(installed_version.as_deref(), item.version.as_deref());
                let spec = format!("{}@{}", item.name, src.id);
                all_items.push(MarketplacePluginView {
                    source_id: src.id.clone(),
                    source_name: effective_name.clone(),
                    spec,
                    name: item.name,
                    display_name: item.display_name,
                    version: item.version,
                    description: item.description,
                    author: item.author,
                    category: item.category,
                    homepage: item.homepage,
                    install_source: item.install_source,
                    subpath: item.subpath,
                    git_ref: item.git_ref,
                    commit_sha: item.commit_sha,
                    mcp_count: item.mcp_count,
                    skill_count: item.skill_count,
                    agent_count: item.agent_count,
                    rule_count: item.rule_count,
                    prompt_count: item.prompt_count,
                    installed,
                    installed_version,
                    has_update,
                });
            }
        }
    }

    MarketplaceView {
        sources: source_statuses,
        items: all_items,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepare_source_entry_rejects_plaintext_http_and_unsafe_inputs() {
        for bad in [
            "",
            "   ",
            "-flag",
            "--upload-pack=evil",
            "http://example.com/marketplace.json",
            "HTTP://example.com/marketplace.json",
            "http://github.com/org/repo.git",
            "https://example.com/bad\n.json",
            "ftp://example.com/marketplace.json",
        ] {
            let err = prepare_source_entry(bad, None, None, &[]).unwrap_err();
            assert!(
                err.contains(ERR_PLUGIN_SOURCE_INVALID),
                "expected ERR_PLUGIN_SOURCE_INVALID for {bad:?}, got: {err}"
            );
        }

        // Unsafe branch names must be rejected.
        let err = prepare_source_entry("org/repo", None, Some("--evil-branch"), &[]).unwrap_err();
        assert!(err.contains(ERR_PLUGIN_SOURCE_INVALID), "{err}");

        // Valid HTTPS JSON, GitHub shorthand, and SSH Git sources succeed.
        let json_src =
            prepare_source_entry("https://plugins.example.com/catalog/marketplace.json", None, None, &[]).unwrap();
        assert_eq!(json_src.url, "https://plugins.example.com/catalog/marketplace.json");

        let gh_src = prepare_source_entry("anthropics/claude-plugins-official", None, Some("main"), &[]).unwrap();
        assert_eq!(gh_src.url, "https://github.com/anthropics/claude-plugins-official.git");
        assert_eq!(gh_src.branch.as_deref(), Some("main"));

        // Duplicate source is rejected.
        let dup_err =
            prepare_source_entry("anthropics/claude-plugins-official", None, Some("main"), &[gh_src]).unwrap_err();
        assert!(dup_err.contains(ERR_PLUGIN_SOURCE_EXISTS), "{dup_err}");
    }

    #[test]
    fn parse_marketplace_json_drops_malicious_entries_and_keeps_valid_ones() {
        let raw = r#"{
            "name": "Mixed Catalog",
            "plugins": [
                { "name": "../evil-name", "source": "./ok" },
                { "name": "http-text", "source": "http://evil.example/repo.git" },
                { "name": "dash-url", "source": "--upload-pack=pwn" },
                { "name": "traversal-text", "source": "../../etc/passwd" },
                { "name": "http-obj", "source": { "url": "http://evil.example/repo.git" } },
                { "name": "bad-sha", "source": { "url": "https://github.com/org/repo.git", "sha": "not-hex-!!!" } },
                { "name": "short-sha", "source": { "url": "https://github.com/org/repo.git", "sha": "abc12" } },
                { "name": "bad-ref", "source": { "url": "https://github.com/org/repo.git", "ref": "--option" } },
                { "name": "traversal-obj", "source": { "url": "https://github.com/org/repo.git", "path": "../escape" } },
                {
                    "name": "good-pinned",
                    "version": "1.2.3",
                    "description": "Safe pinned plugin",
                    "source": {
                        "source": "git-subdir",
                        "url": "https://github.com/org/plugins.git",
                        "path": "packages/good",
                        "ref": "main",
                        "sha": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
                    }
                }
            ]
        }"#;

        let (name, _, items) =
            parse_marketplace_json(raw, Some("https://github.com/org/base.git"), Some("main"), None).unwrap();
        assert_eq!(name.as_deref(), Some("Mixed Catalog"));
        assert_eq!(items.len(), 1, "only the single valid entry should survive: {items:?}");
        assert_eq!(items[0].name, "good-pinned");
        assert_eq!(
            items[0].commit_sha.as_deref(),
            Some("a1b2c3d4e5f60718293a4b5c6d7e8f9012345678")
        );
        assert_eq!(items[0].subpath.as_deref(), Some("packages/good"));
    }

    #[test]
    fn marketplace_redirect_policy_blocks_downgrades_and_cross_host_jumps() {
        let origin = reqwest::Url::parse("https://plugins.example.com/v1/marketplace.json").unwrap();
        let same_host = reqwest::Url::parse("https://plugins.example.com/v2/marketplace.json").unwrap();
        let downgrade = reqwest::Url::parse("http://plugins.example.com/v2/marketplace.json").unwrap();
        let other_host = reqwest::Url::parse("https://evil.example.net/marketplace.json").unwrap();
        let other_port = reqwest::Url::parse("https://plugins.example.com:8443/marketplace.json").unwrap();
        let with_creds = reqwest::Url::parse("https://user:pass@plugins.example.com/v2/marketplace.json").unwrap();

        assert!(marketplace_redirect_allowed(&origin, &same_host));
        assert!(!marketplace_redirect_allowed(&origin, &downgrade));
        assert!(!marketplace_redirect_allowed(&origin, &other_host));
        assert!(!marketplace_redirect_allowed(&origin, &other_port));
        assert!(!marketplace_redirect_allowed(&origin, &with_creds));
    }

    #[tokio::test]
    async fn fetch_http_json_and_sync_refuse_plaintext_http_urls() {
        let cancel = CancellationToken::new();
        let err = fetch_http_json("http://example.com/marketplace.json", &cancel)
            .await
            .unwrap_err();
        assert!(err.contains(ERR_PLUGIN_SOURCE_INVALID), "{err}");

        let tmp = tempfile::tempdir().unwrap();
        let tampered = PluginSourceEntry {
            id: "tampered".into(),
            name: "Tampered".into(),
            url: "http://evil.example/marketplace.json".into(),
            branch: None,
            enabled: true,
        };
        let sync_err = sync_plugin_source(tmp.path(), &tampered, &cancel).await.unwrap_err();
        assert!(sync_err.contains(ERR_PLUGIN_SOURCE_INVALID), "{sync_err}");
    }

    #[test]
    fn parse_marketplace_spec_validates_identifiers() {
        assert_eq!(
            parse_marketplace_spec("lint-pro@community"),
            Some(("lint-pro", "community"))
        );
        assert_eq!(parse_marketplace_spec("git@github.com:org/repo.git"), None);
        assert_eq!(parse_marketplace_spec("https://user@host/repo.git"), None);
        assert_eq!(parse_marketplace_spec("../evil@community"), None);
        assert_eq!(parse_marketplace_spec("lint@../evil"), None);
    }
}
