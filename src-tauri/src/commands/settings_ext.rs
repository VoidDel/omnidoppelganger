//! Settings, provider & API key management, grant revocation, model usage & quotas,
//! MCP server config, skills (秘籍), schedules (功课), and prompt templates.

use std::path::{Path, PathBuf};

use odg_core::schedule::{self, Schedule};
use odg_core::settings::Settings;
use serde::Serialize;
use tauri::State;

use crate::state::{App, SettingsView, anthropic_base_url};

/// A provider put in the list, and the settings as they now are.
#[derive(Serialize)]
pub struct AddedProvider {
    pub id: String,
    pub view: SettingsView,
}

/// The 秘籍 page: the skills that come with the app, on or off, and the user's own, in the user's skills directory.
#[derive(Serialize)]
pub struct SkillsView {
    pub skills: Vec<odg_core::skills::Listed>,
    pub folder: String,
}

fn skills_view(folder: &Path) -> SkillsView {
    SkillsView {
        skills: odg_core::skills::catalog(folder),
        folder: folder.display().to_string(),
    }
}

#[tauri::command]
pub async fn get_settings(app: State<'_, App>) -> Result<SettingsView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || core.settings_view())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_settings(app: State<'_, App>, settings: Settings) -> Result<SettingsView, String> {
    let core = app.0.clone();
    let view = tokio::task::spawn_blocking(move || {
        let prev_plugins = core.settings.load().plugins;
        let saved = core.settings.save(settings).map_err(|error| error.to_string())?;
        if saved.plugins != prev_plugins {
            core.mcp.reload();
        }
        core.reconcile_live_models();
        Ok::<_, String>(core.settings_view())
    })
    .await
    .map_err(|e| e.to_string())??;
    app.remote.push_config_to_all(&app.0);
    Ok(view)
}

#[tauri::command]
pub async fn save_mcp_config(app: State<'_, App>, config: String) -> Result<SettingsView, String> {
    let core = app.0.clone();
    let view = tokio::task::spawn_blocking(move || {
        core.mcp.save_config(&config)?;
        Ok::<_, String>(core.settings_view())
    })
    .await
    .map_err(|e| e.to_string())??;
    app.remote.push_config_to_all(&app.0);
    Ok(view)
}

#[tauri::command]
pub async fn revoke_grant(app: State<'_, App>, workspace: String, grant: String) -> Result<SettingsView, String> {
    let core = app.0.clone();
    let view = tokio::task::spawn_blocking(move || {
        core.grants
            .remove(&workspace, &grant)
            .map_err(|error| error.to_string())?;
        if grant == odg_core::grants::PROJECT_TRUST_GRANT {
            core.mcp.reload();
        }
        Ok::<_, String>(core.settings_view())
    })
    .await
    .map_err(|e| e.to_string())??;
    app.remote.push_config_to_all(&app.0);
    Ok(view)
}

#[tauri::command]
pub async fn save_api_key(app: State<'_, App>, provider: String, key: String) -> Result<SettingsView, String> {
    let core = app.0.clone();
    let view = tokio::task::spawn_blocking(move || {
        core.settings
            .save_api_key(&provider, &key)
            .map_err(|error| error.to_string())?;
        Ok::<_, String>(core.settings_view())
    })
    .await
    .map_err(|e| e.to_string())??;
    app.remote.push_config_to_all(&app.0);
    Ok(view)
}

#[tauri::command]
pub async fn delete_api_key(app: State<'_, App>, provider: String) -> Result<SettingsView, String> {
    let core = app.0.clone();
    let view = tokio::task::spawn_blocking(move || {
        core.settings
            .delete_api_key(&provider)
            .map_err(|error| error.to_string())?;
        core.reconcile_live_models();
        Ok::<_, String>(core.settings_view())
    })
    .await
    .map_err(|e| e.to_string())??;
    app.remote.push_config_to_all(&app.0);
    Ok(view)
}

#[tauri::command]
pub async fn add_provider(app: State<'_, App>, kind: String, name: String) -> Result<AddedProvider, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let id = core
            .settings
            .add_provider(&kind, &name)
            .map_err(|error| error.to_string())?;
        Ok(AddedProvider {
            id,
            view: core.settings_view(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remove_provider(app: State<'_, App>, id: String) -> Result<SettingsView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        core.settings.remove_provider(&id).map_err(|error| error.to_string())?;
        core.reconcile_live_models();
        Ok(core.settings_view())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_models(app: State<'_, App>, provider: String) -> Result<Vec<odg_core::providers::Listed>, String> {
    if odg_core::providers::kind_id(&provider) == "moonshot" {
        let _ = odg_core::kimi::ensure_fresh_access_token(&app.home, &provider).await;
    }
    let endpoint = app.settings.endpoint(&provider);
    let base_url = if provider == "anthropic" {
        anthropic_base_url()
    } else {
        endpoint.base_url
    };
    let models = odg_core::providers::list_models(&provider, &base_url, endpoint.key.as_deref()).await?;
    let store = app.settings.clone();
    let prov = provider.clone();
    let listed = models.clone();
    let _ = tokio::task::spawn_blocking(move || store.record_models(&prov, &listed)).await;
    Ok(models)
}

#[tauri::command]
pub async fn check_app_update() -> Result<odg_core::update::UpdateStatus, String> {
    odg_core::update::check_latest(env!("CARGO_PKG_VERSION")).await
}

fn map_updater_error(err: tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error;
    match &err {
        Error::ReleaseNotFound | Error::TargetsNotFound(_) => crate::error::coded(
            crate::error::ERR_UPDATE_NO_MANIFEST,
            "当前版本未找到在线自动更新清单，请点击右侧按钮前往 GitHub 下载安装包。",
        ),
        Error::UnsupportedOs | Error::UnsupportedArch => crate::error::coded(
            crate::error::ERR_UPDATE_UNSUPPORTED,
            "当前安装形态暂不支持应用内一键覆盖安装，请前往 GitHub 或系统包管理器更新。",
        ),
        Error::Minisign(_) | Error::Base64(_) | Error::SignatureUtf8(_) | Error::InsecureTransportProtocol => {
            crate::error::coded(
                crate::error::ERR_UPDATE_SIGNATURE,
                "安装包签名校验未通过（可能跨越了签名密钥升级），请手动下载安装包覆盖安装一次。",
            )
        }
        _ => crate::error::coded_with_params(
            crate::error::ERR_UPDATE_FAILED,
            [("detail", err.to_string().as_str())],
            format!("自动更新失败：{err}"),
        ),
    }
}

#[tauri::command]
pub async fn install_app_update(handle: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = handle.updater().map_err(map_updater_error)?;
    let Some(update) = updater.check().await.map_err(map_updater_error)? else {
        return Ok(false);
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(map_updater_error)?;
    handle.restart()
}

#[cfg(unix)]
pub(crate) fn link_cli_binary_into(
    source_cli: &std::path::Path,
    target_bin_dir: &std::path::Path,
) -> Result<PathBuf, String> {
    if !source_cli.is_file() {
        return Err(format!("`odg` binary not found at {}", source_cli.display()));
    }
    std::fs::create_dir_all(target_bin_dir).map_err(|e| format!("cannot create {}: {e}", target_bin_dir.display()))?;
    let link_path = target_bin_dir.join("odg");
    if let Ok(meta) = std::fs::symlink_metadata(&link_path) {
        if meta.file_type().is_symlink() {
            std::fs::remove_file(&link_path)
                .map_err(|e| format!("cannot replace symlink {}: {e}", link_path.display()))?;
        } else if link_path != source_cli {
            return Err(format!(
                "{} already exists as a regular file; remove or rename it first",
                link_path.display()
            ));
        } else {
            return Ok(link_path);
        }
    }
    std::os::unix::fs::symlink(source_cli, &link_path).map_err(|e| {
        format!(
            "cannot symlink {} -> {}: {e}",
            link_path.display(),
            source_cli.display()
        )
    })?;
    Ok(link_path)
}

#[tauri::command]
pub fn install_cli_link() -> Result<String, String> {
    #[cfg(unix)]
    {
        let current = std::env::current_exe().map_err(|e| e.to_string())?;
        let candidates: Vec<PathBuf> = [
            current.parent().map(|dir| dir.join("odg")),
            Some(PathBuf::from("/usr/bin/odg")),
            Some(PathBuf::from("/usr/local/bin/odg")),
        ]
        .into_iter()
        .flatten()
        .collect();
        let Some(src) = candidates.into_iter().find(|p| p.is_file()) else {
            return Err(
                "bundled `odg` binary not found beside the desktop app; download `odg-cli` from GitHub Releases"
                    .to_string(),
            );
        };
        let home = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .ok_or("cannot determine HOME directory")?;
        let link = link_cli_binary_into(&src, &home.join(".local/bin"))?;
        Ok(link.display().to_string())
    }
    #[cfg(not(unix))]
    {
        Err("on Windows, download the standalone `odg-cli` zip from GitHub Releases and add it to PATH".to_string())
    }
}

#[tauri::command]
pub fn get_model_usage(app: State<'_, App>) -> Vec<odg_core::model_usage::ModelUsageEntry> {
    app.model_usage.list()
}

#[tauri::command]
pub fn clear_model_cooldown(
    app: State<'_, App>,
    provider: String,
    model: String,
) -> Vec<odg_core::model_usage::ModelUsageEntry> {
    app.model_usage.clear_cooldown(&provider, &model);
    app.model_usage.list()
}

#[tauri::command]
pub fn reset_model_usage(app: State<'_, App>) -> Vec<odg_core::model_usage::ModelUsageEntry> {
    app.model_usage.reset_all();
    app.model_usage.list()
}

#[tauri::command]
pub fn get_usage_ledger_summary(app: State<'_, App>, days: Option<u32>) -> odg_core::model_usage::UsageLedgerSummary {
    app.model_usage.summarize_ledger(days)
}

#[tauri::command]
pub fn get_price_catalog() -> odg_core::pricing::PriceCatalogView {
    odg_core::pricing::PriceCatalogStore::global().view()
}

#[tauri::command]
pub async fn sync_price_catalog() -> Result<odg_core::pricing::PriceCatalogView, String> {
    odg_core::pricing::PriceCatalogStore::global().sync_models_dev().await
}

#[tauri::command]
pub fn set_custom_price(
    key: String,
    rate: odg_core::pricing::ModelRate,
) -> Result<odg_core::pricing::PriceCatalogView, String> {
    odg_core::pricing::PriceCatalogStore::global().set_custom(&key, rate)
}

#[tauri::command]
pub fn delete_custom_price(key: String) -> Result<odg_core::pricing::PriceCatalogView, String> {
    odg_core::pricing::PriceCatalogStore::global().delete_custom(&key)
}

#[tauri::command]
pub fn reset_price_overrides() -> Result<odg_core::pricing::PriceCatalogView, String> {
    odg_core::pricing::PriceCatalogStore::global().reset_overrides()
}

#[tauri::command]
pub async fn get_antigravity_quota(force: Option<bool>) -> Result<odg_core::antigravity::AntigravityQuota, String> {
    odg_core::antigravity::fetch_quota(force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn get_magpie_quota(
    app: State<'_, App>,
    provider: String,
    force: Option<bool>,
) -> Result<odg_core::antigravity::AntigravityQuota, String> {
    let endpoint = app.settings.endpoint(&provider);
    odg_core::magpie::fetch_quota(&endpoint.base_url, endpoint.key.as_deref(), force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn get_kimi_quota(
    app: State<'_, App>,
    provider: String,
    force: Option<bool>,
) -> Result<odg_core::antigravity::AntigravityQuota, String> {
    let endpoint = app.settings.endpoint(&provider);
    odg_core::kimi::fetch_quota_for_provider(
        &app.home,
        &provider,
        &endpoint.base_url,
        endpoint.key.as_deref(),
        force.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn kimi_oauth_start(
    app: State<'_, App>,
    region: String,
    provider: Option<String>,
    name: Option<String>,
) -> Result<odg_core::kimi::KimiOAuthStart, String> {
    let region = odg_core::kimi::KimiRegion::from_str_lossy(&region);
    odg_core::kimi::start_oauth_login(&app.home, region, provider, name).await
}

#[tauri::command]
pub async fn kimi_oauth_poll(app: State<'_, App>, flow_id: String) -> Result<odg_core::kimi::KimiOAuthPoll, String> {
    let res = odg_core::kimi::poll_oauth_login(&app.home, &flow_id, &app.settings).await?;
    if res.authenticated {
        app.reconcile_live_models();
    }
    Ok(res)
}

#[tauri::command]
pub async fn kimi_oauth_cancel(flow_id: Option<String>) {
    odg_core::kimi::cancel_oauth_login(flow_id.as_deref()).await;
}

#[tauri::command]
pub async fn kimi_oauth_logout(app: State<'_, App>, provider: String) -> Result<SettingsView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        odg_core::kimi::logout_oauth(&core.home, &provider)?;
        core.reconcile_live_models();
        Ok(core.settings_view())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_skills(app: State<'_, App>) -> Result<SkillsView, String> {
    let folder = app.skills_dir();
    tokio::task::spawn_blocking(move || skills_view(&folder))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn switch_skill(
    app: State<'_, App>,
    name: String,
    on: bool,
    force: Option<bool>,
) -> Result<SkillsView, String> {
    let folder = app.skills_dir();
    tokio::task::spawn_blocking(move || {
        odg_core::skills::switch(&folder, &name, on, force == Some(true))?;
        Ok(skills_view(&folder))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn install_skill(
    app: State<'_, App>,
    source: String,
    path: Option<String>,
    replace: Option<bool>,
) -> Result<SkillsView, String> {
    let folder = app.skills_dir();
    let source = source.trim().to_string();
    let within = path
        .map(|p| p.trim().trim_matches('/').to_string())
        .filter(|p| !p.is_empty());
    let local = PathBuf::from(&source);
    let cancel = tokio_util::sync::CancellationToken::new();
    odg_core::skills::fetch(
        &source,
        local,
        within.as_deref(),
        &folder,
        replace == Some(true),
        &cancel,
    )
    .await?;
    tokio::task::spawn_blocking(move || skills_view(&folder))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn write_skill(
    app: State<'_, App>,
    name: String,
    description: String,
    body: String,
    replace: Option<bool>,
) -> Result<SkillsView, String> {
    let folder = app.skills_dir();
    tokio::task::spawn_blocking(move || {
        odg_core::skills::write(&folder, name.trim(), &description, &body, replace == Some(true))?;
        Ok(skills_view(&folder))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remove_skill(app: State<'_, App>, name: String) -> Result<SkillsView, String> {
    let folder = app.skills_dir();
    tokio::task::spawn_blocking(move || {
        odg_core::skills::remove(&folder, &name)?;
        Ok(skills_view(&folder))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_plugins(
    app: State<'_, App>,
    session_id: Option<String>,
    reconnect: Option<bool>,
) -> Result<odg_core::plugins::PluginsView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        if reconnect == Some(true) {
            core.mcp.reload_retrying_failed();
        }
        core.plugins_view(session_id.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn switch_plugin(
    app: State<'_, App>,
    name: String,
    enabled: bool,
    session_id: Option<String>,
) -> Result<odg_core::plugins::PluginsView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let name = name.trim().to_string();
        if !odg_core::plugins::is_valid_plugin_name(&name) {
            return Err(format!(
                "[{}] Invalid plugin name `{name}`.",
                odg_core::plugins::ERR_PLUGIN_INVALID_NAME
            ));
        }
        let mut cur = core.settings.load();
        cur.plugins.entry(name).or_default().enabled = Some(enabled);
        core.settings.save(cur).map_err(|e| e.to_string())?;
        core.mcp.reload();
        Ok(core.plugins_view(session_id.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_plugin_env(
    app: State<'_, App>,
    name: String,
    env: std::collections::BTreeMap<String, String>,
    session_id: Option<String>,
) -> Result<odg_core::plugins::PluginsView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let name = name.trim().to_string();
        if !odg_core::plugins::is_valid_plugin_name(&name) {
            return Err(format!(
                "[{}] Invalid plugin name `{name}`.",
                odg_core::plugins::ERR_PLUGIN_INVALID_NAME
            ));
        }
        let mut cur = core.settings.load();
        cur.plugins.entry(name).or_default().env = env;
        core.settings.save(cur).map_err(|e| e.to_string())?;
        core.mcp.reload();
        Ok(core.plugins_view(session_id.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    if raw == "~" || raw.starts_with("~/") || raw.starts_with(r"~\") {
        let user_home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from);
        if let Some(home) = user_home {
            let rest = raw.strip_prefix("~/").or_else(|| raw.strip_prefix(r"~\")).unwrap_or("");
            return if rest.is_empty() { home } else { home.join(rest) };
        }
    }
    PathBuf::from(raw)
}

#[tauri::command]
pub async fn preview_plugin_install(
    app: State<'_, App>,
    source: String,
    path: Option<String>,
    scope: Option<String>,
    session_id: Option<String>,
) -> Result<odg_core::plugins::PluginInstallPreview, String> {
    let core = app.0.clone();
    let source = source.trim().to_string();
    let within = path
        .map(|p| p.trim().trim_matches('/').to_string())
        .filter(|p| !p.is_empty());
    let project_scope = scope.as_deref() == Some("project");
    let into = if project_scope {
        let ws = core
            .trusted_workspace_for_session(session_id.as_deref())
            .ok_or("Trust the current workspace first before installing a project-scoped plugin.")?;
        ws.join(".odg").join("plugins")
    } else {
        core.plugins_dir()
    };
    let loaded = core.settings.load();
    let local = expand_tilde_path(&source);
    let cancel = tokio_util::sync::CancellationToken::new();
    odg_core::plugins::preview_install(
        &source,
        local,
        within.as_deref(),
        &into,
        Some((&core.home, &loaded.plugin_sources)),
        &loaded.plugins,
        &cancel,
    )
    .await
}

#[tauri::command]
pub async fn install_plugin(
    app: State<'_, App>,
    source: String,
    path: Option<String>,
    scope: Option<String>,
    session_id: Option<String>,
    replace: Option<bool>,
    expected_sha: Option<String>,
) -> Result<odg_core::plugins::PluginsView, String> {
    let core = app.0.clone();
    let source = source.trim().to_string();
    let within = path
        .map(|p| p.trim().trim_matches('/').to_string())
        .filter(|p| !p.is_empty());
    let expected_sha = expected_sha
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let project_scope = scope.as_deref() == Some("project");
    let into = if project_scope {
        let ws = core
            .trusted_workspace_for_session(session_id.as_deref())
            .ok_or("Trust the current workspace first before installing a project-scoped plugin.")?;
        ws.join(".odg").join("plugins")
    } else {
        core.plugins_dir()
    };
    let cancel = tokio_util::sync::CancellationToken::new();
    let (manifest, _, resolved_sha) = if odg_core::plugins::parse_marketplace_spec(&source).is_some() {
        let sources = core.settings.load().plugin_sources;
        let target = odg_core::plugins::resolve_marketplace_spec(&core.home, &sources, &source)?;
        let effective_within = within.as_deref().or(target.subpath.as_deref());
        let local = expand_tilde_path(&target.install_source);
        let effective_sha = match (target.commit_sha.as_deref(), expected_sha.as_deref()) {
            (Some(pinned), Some(expected)) if !expected.starts_with(pinned) && !pinned.starts_with(expected) => {
                return Err(format!(
                    "[{}] Previewed commit `{expected}` does not match marketplace pinned SHA `{pinned}`.",
                    odg_core::plugins::ERR_PLUGIN_SHA_MISMATCH
                ));
            }
            (_, Some(expected)) => Some(expected),
            (Some(pinned), None) => Some(pinned),
            (None, None) => None,
        };
        odg_core::plugins::fetch_pinned_with_sha(
            &target.install_source,
            local,
            effective_within,
            target.git_ref.as_deref(),
            effective_sha,
            &into,
            replace == Some(true),
            &cancel,
        )
        .await?
    } else {
        let local = expand_tilde_path(&source);
        odg_core::plugins::fetch_pinned_with_sha(
            &source,
            local,
            within.as_deref(),
            None,
            expected_sha.as_deref(),
            &into,
            replace == Some(true),
            &cancel,
        )
        .await?
    };
    tokio::task::spawn_blocking(move || {
        if manifest.disabled || resolved_sha.is_some() {
            let mut cur = core.settings.load();
            let entry = cur.plugins.entry(manifest.name).or_default();
            if manifest.disabled {
                entry.enabled = Some(true);
            }
            if let Some(sha) = resolved_sha {
                entry.installed_commit_sha = Some(sha);
            }
            let _ = core.settings.save(cur);
        }
        core.mcp.reload();
        Ok(core.plugins_view(session_id.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_plugin_marketplace(
    app: State<'_, App>,
    session_id: Option<String>,
) -> Result<odg_core::plugins::MarketplaceView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || core.marketplace_view(session_id.as_deref()))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn add_plugin_source(
    app: State<'_, App>,
    url: String,
    name: Option<String>,
    branch: Option<String>,
    session_id: Option<String>,
) -> Result<odg_core::plugins::MarketplaceView, String> {
    let core = app.0.clone();
    let expanded_url = {
        let trimmed = url.trim();
        let expanded = expand_tilde_path(trimmed);
        if expanded.as_path() != std::path::Path::new(trimmed) {
            expanded.to_string_lossy().into_owned()
        } else {
            trimmed.to_string()
        }
    };
    let custom_name = name.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let mut entry = {
        let cur = core.settings.load();
        odg_core::plugins::prepare_source_entry(&expanded_url, custom_name, branch.as_deref(), &cur.plugin_sources)?
    };
    let cancel = tokio_util::sync::CancellationToken::new();
    let synced = match odg_core::plugins::sync_plugin_source(&core.home, &entry, &cancel).await {
        Ok(cat) => cat,
        Err(err) => {
            odg_core::plugins::remove_cached_catalog(&core.home, &entry.id);
            return Err(err);
        }
    };
    if custom_name.is_none()
        && let Some(cat_title) = synced.catalog_name.filter(|t| !t.trim().is_empty())
    {
        entry.name = cat_title;
    }
    tokio::task::spawn_blocking(move || {
        let mut cur = core.settings.load();
        if !cur.plugin_sources.iter().any(|e| e.id.eq_ignore_ascii_case(&entry.id)) {
            cur.plugin_sources.push(entry);
            core.settings.save(cur).map_err(|e| e.to_string())?;
        }
        Ok(core.marketplace_view(session_id.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remove_plugin_source(
    app: State<'_, App>,
    id: String,
    session_id: Option<String>,
) -> Result<odg_core::plugins::MarketplaceView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let target = id.trim();
        let mut cur = core.settings.load();
        let before = cur.plugin_sources.len();
        cur.plugin_sources.retain(|e| !e.id.eq_ignore_ascii_case(target));
        if cur.plugin_sources.len() == before {
            return Err(format!(
                "[{}] Plugin source `{target}` is not configured.",
                odg_core::plugins::ERR_PLUGIN_SOURCE_NOT_FOUND
            ));
        }
        core.settings.save(cur).map_err(|e| e.to_string())?;
        odg_core::plugins::remove_cached_catalog(&core.home, target);
        Ok(core.marketplace_view(session_id.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn refresh_plugin_sources(
    app: State<'_, App>,
    id: Option<String>,
    session_id: Option<String>,
) -> Result<odg_core::plugins::MarketplaceView, String> {
    let core = app.0.clone();
    let wanted = id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let sources: Vec<odg_core::plugins::PluginSourceEntry> = {
        let cur = core.settings.load();
        if let Some(target_id) = wanted {
            let found = cur
                .plugin_sources
                .into_iter()
                .find(|s| s.id.eq_ignore_ascii_case(target_id))
                .ok_or_else(|| {
                    format!(
                        "[{}] Plugin source `{target_id}` is not configured.",
                        odg_core::plugins::ERR_PLUGIN_SOURCE_NOT_FOUND
                    )
                })?;
            vec![found]
        } else {
            cur.plugin_sources.into_iter().filter(|s| s.enabled).collect()
        }
    };
    let cancel = tokio_util::sync::CancellationToken::new();
    let single = wanted.is_some();
    for src in &sources {
        if let Err(err) = odg_core::plugins::sync_plugin_source(&core.home, src, &cancel).await
            && single
        {
            return Err(err);
        }
    }
    tokio::task::spawn_blocking(move || core.marketplace_view(session_id.as_deref()))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remove_plugin(
    app: State<'_, App>,
    name: String,
    scope: Option<String>,
    session_id: Option<String>,
) -> Result<odg_core::plugins::PluginsView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let root = if scope.as_deref() == Some("project") {
            let ws = core
                .trusted_workspace_for_session(session_id.as_deref())
                .ok_or("Workspace is not trusted or no project session is active.")?;
            ws.join(".odg").join("plugins")
        } else {
            core.plugins_dir()
        };
        odg_core::plugins::remove(&root, name.trim())?;
        let mut cur = core.settings.load();
        if cur.plugins.remove(name.trim()).is_some() {
            let _ = core.settings.save(cur);
        }
        core.mcp.reload();
        Ok(core.plugins_view(session_id.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_schedules(app: State<'_, App>) -> Result<Vec<Schedule>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || core.schedules.all())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_schedule(app: State<'_, App>, schedule: Schedule) -> Result<Vec<Schedule>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        core.schedules.save(schedule, &schedule::now())?;
        Ok(core.schedules.all())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_schedule(app: State<'_, App>, id: String) -> Result<Vec<Schedule>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        core.schedules.remove(&id)?;
        Ok(core.schedules.all())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn run_schedule(app: State<'_, App>, id: String) -> Result<Vec<Schedule>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let schedule = core
            .schedules
            .all()
            .into_iter()
            .find(|kept| kept.id == id)
            .ok_or("this schedule is no longer there")?;
        core.schedules.record(&id, core.fire(&schedule))?;
        Ok(core.schedules.all())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_prompt_templates(
    app: State<'_, App>,
    id: Option<String>,
) -> Result<Vec<odg_core::templates::PromptTemplateInfo>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let (user_dir, proj_dir, extra) = core.prompt_roots_for_session(id.as_deref());
        odg_core::templates::listing_with_extra(&user_dir, proj_dir.as_deref(), &extra)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn expand_prompt_template(
    app: State<'_, App>,
    id: Option<String>,
    name: String,
    args: String,
) -> Result<String, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let (user_dir, proj_dir, extra) = core.prompt_roots_for_session(id.as_deref());
        odg_core::templates::expand_named_with_extra(&user_dir, proj_dir.as_deref(), &extra, &name, &args)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn daemon_status() -> Result<odg_core::daemon::DaemonStatus, String> {
    tokio::task::spawn_blocking(|| {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        Ok(odg_core::daemon::status(&exe))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn install_daemon(app: State<'_, App>) -> Result<odg_core::daemon::DaemonStatus, String> {
    let home = app.0.home.clone();
    tokio::task::spawn_blocking(move || {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        odg_core::daemon::install(&exe, &["--background"], &home)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn uninstall_daemon() -> Result<odg_core::daemon::DaemonStatus, String> {
    tokio::task::spawn_blocking(|| {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        odg_core::daemon::uninstall(&exe)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_memory(
    app: State<'_, App>,
    workspace: Option<String>,
) -> Result<odg_core::memory::MemorySnapshot, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let enabled = core.settings.load().memory_enabled;
        let ws = workspace.as_deref().map(std::path::Path::new);
        Ok(odg_core::memory::snapshot(&core.home, enabled, ws))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_memory_file(
    app: State<'_, App>,
    scope: odg_core::memory::MemoryScope,
    workspace: Option<String>,
    content: String,
) -> Result<odg_core::memory::MemorySnapshot, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let root = odg_core::memory::memory_dir(&core.home);
        let ws = workspace.as_deref().map(std::path::Path::new);
        odg_core::memory::write_scope(&root, scope, ws, &content)?;
        let enabled = core.settings.load().memory_enabled;
        Ok(odg_core::memory::snapshot(&core.home, enabled, ws))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn append_memory_entry(
    app: State<'_, App>,
    scope: odg_core::memory::MemoryScope,
    workspace: Option<String>,
    entry: String,
) -> Result<odg_core::memory::MemorySnapshot, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let root = odg_core::memory::memory_dir(&core.home);
        let ws = workspace.as_deref().map(std::path::Path::new);
        odg_core::memory::append_entry(&root, scope, ws, &entry)?;
        let enabled = core.settings.load().memory_enabled;
        Ok(odg_core::memory::snapshot(&core.home, enabled, ws))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_project_memory(
    app: State<'_, App>,
    hash: String,
    workspace: Option<String>,
) -> Result<odg_core::memory::MemorySnapshot, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let root = odg_core::memory::memory_dir(&core.home);
        odg_core::memory::delete_project(&root, &hash)?;
        let enabled = core.settings.load().memory_enabled;
        let ws = workspace.as_deref().map(std::path::Path::new);
        Ok(odg_core::memory::snapshot(&core.home, enabled, ws))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_memory_file(
    app: State<'_, App>,
    scope: odg_core::memory::MemoryScope,
    workspace: Option<String>,
    hash: Option<String>,
) -> Result<(), String> {
    let home = app.0.home.clone();
    tokio::task::spawn_blocking(move || {
        let root = odg_core::memory::memory_dir(&home);
        let ws = workspace.as_deref().map(std::path::Path::new);
        let path = odg_core::memory::ensure_file(&root, scope, ws, hash.as_deref())?;
        tauri_plugin_opener::open_path(path.to_string_lossy().as_ref(), None::<&str>)
            .map_err(|e| format!("没能用默认编辑器打开：{e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn background_jobs(app: State<'_, App>) -> Result<(bool, Vec<odg_core::background::Job>), String> {
    let home = app.home.clone();
    tokio::task::spawn_blocking(move || -> std::io::Result<_> {
        let queue = odg_core::background::Queue::open(&home)?;
        Ok((queue.online()?, queue.list()?))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn submit_background(
    app: State<'_, App>,
    workspace: String,
    task: String,
    worktree: bool,
) -> Result<String, String> {
    let home = app.home.clone();
    tokio::task::spawn_blocking(move || {
        odg_core::background::Queue::open(&home)
            .and_then(|queue| queue.submit(Path::new(&workspace), &task, worktree))
            .map(|job| job.id.to_string())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- ACP (Agent Client Protocol) Universal Agent Registry (WS-1) ----------

#[tauri::command]
pub async fn list_acp_agents(app: State<'_, App>) -> Result<Vec<odg_core::acp::AcpAgentStatus>, String> {
    let home = app.0.home.clone();
    tokio::task::spawn_blocking(move || odg_core::acp::list_agents_status(&home))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_acp_agent(
    app: State<'_, App>,
    agent: odg_core::acp::AcpAgentConfig,
) -> Result<Vec<odg_core::acp::AcpAgentStatus>, String> {
    let home = app.0.home.clone();
    tokio::task::spawn_blocking(move || {
        odg_core::acp::save_agent(&home, agent)?;
        Ok(odg_core::acp::list_agents_status(&home))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remove_acp_agent(app: State<'_, App>, id: String) -> Result<Vec<odg_core::acp::AcpAgentStatus>, String> {
    let home = app.0.home.clone();
    tokio::task::spawn_blocking(move || {
        odg_core::acp::remove_agent(&home, &id)?;
        Ok(odg_core::acp::list_agents_status(&home))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn test_acp_agent(
    app: State<'_, App>,
    agent: odg_core::acp::AcpAgentConfig,
) -> Result<odg_core::acp::AgentCapabilities, String> {
    let ws = app.0.chat_folder();
    let _ = std::fs::create_dir_all(&ws);
    odg_core::acp::test_agent_connection(&agent, &ws).await
}
