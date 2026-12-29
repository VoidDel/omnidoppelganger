//! Session lifecycle commands: listing, single-item lookup, creation, chat, fork,
//! markdown export, worktree landing, deletion, search, side conversations, and turns.

use std::path::PathBuf;
use std::sync::Arc;

use odg_core::agent::Status;
use odg_core::events::{Attached, Decision, FILES_PER_MESSAGE, Image, Reply, attach, check_images};
use odg_core::grants::PROJECT_TRUST_GRANT;
use odg_core::llm::Llm;
use odg_core::policy::Mode;
use odg_core::providers::vision;
use odg_core::remote::{RemoteSessionMeta, RemoteSessionSnapshot, RemoteTarget, encode_base64, parse_wsl_unc_path};
use odg_core::worktree::{self, Landed};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{Manager, State};

use crate::state::{App, AppCore, SessionItem, SessionView};

/// What an undo did, for the window to report.
#[derive(Serialize, Deserialize)]
pub struct Undone {
    pub restored: Vec<String>,
    pub skipped: Vec<String>,
}

pub fn sanitize_export_filename(title: &str) -> String {
    let trimmed = title.trim();
    let base = if trimmed.is_empty() { "session" } else { trimmed };
    let replaced: String = base
        .chars()
        .map(|c| {
            if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '-'
            } else {
                c
            }
        })
        .collect();
    let cleaned = replaced
        .trim_matches(|c: char| c.is_whitespace() || c == '.')
        .chars()
        .take(60)
        .collect::<String>();
    let stem = if cleaned.is_empty() {
        "session".to_string()
    } else {
        cleaned
    };
    format!("{stem}.md")
}

pub fn ensure_markdown_extension(path: PathBuf) -> PathBuf {
    let Some(parent) = path.parent() else {
        return PathBuf::from("session.md");
    };
    let raw_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let trimmed = raw_name.trim_end_matches(|c: char| c.is_whitespace() || c == '.');
    if trimmed.is_empty() {
        return parent.join("session.md");
    }
    let has_md_ext = std::path::Path::new(trimmed)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md"));
    if has_md_ext {
        parent.join(trimmed)
    } else {
        parent.join(format!("{trimmed}.md"))
    }
}

pub fn export_session_markdown_with_title<L: Llm + 'static>(
    core: &AppCore<L>,
    id: &str,
) -> Result<(String, String), String> {
    let (events, fallback_title) = match core.all_live().get(id) {
        Some(live) => (live.snapshot(), live.summary().title),
        None => {
            let evs = core.store.read(id).map_err(|e| e.to_string())?;
            let t = odg_core::session::summarize(&evs).title;
            (evs, t)
        }
    };
    Ok((odg_core::export::to_markdown(&events, None), fallback_title))
}

const MAX_STAGED_UPLOAD_BYTES: u64 = 32 * 1024 * 1024;

pub async fn send_message_core<L: Llm + 'static>(
    core: &Arc<AppCore<L>>,
    id: &str,
    text: String,
    images: Vec<Image>,
    files: Vec<String>,
) -> Result<bool, String> {
    let text = text.trim().to_string();
    if text.is_empty() && images.is_empty() && files.is_empty() {
        return Err("the message is empty".to_string());
    }
    check_images(&images)?;
    if files.len() > FILES_PER_MESSAGE {
        return Err(format!(
            "a message takes at most {FILES_PER_MESSAGE} files, not {}",
            files.len()
        ));
    }

    if let Some(target) = core.session_remote_target(id) {
        let conn = core.remote.ensure_connected(core, &target).await?;
        let meta = core.remote.ensure_session_hydrated(core, &conn, id).await?;
        if !images.is_empty() && vision(&meta.summary.provider, &meta.summary.model) == Some(false) {
            return Err(format!(
                "{} takes text only: remove the images, or start a session on a model that takes them",
                meta.summary.model
            ));
        }
        let mut staged: Vec<Attached> = Vec::with_capacity(files.len());
        for raw_path in files {
            let host_exists = std::path::Path::new(&raw_path).exists();
            if host_exists {
                let p_clone = raw_path.clone();
                let (att, upload) =
                    tokio::task::spawn_blocking(move || -> Result<(Attached, Option<(String, String)>), String> {
                        let p = std::path::Path::new(&p_clone);
                        let att = attach(p)
                            .map_err(|why| format!("{p_clone} cannot be attached: {}", why.replace('_', " ")))?;
                        if !att.is_dir && att.content.is_none() && att.bytes <= MAX_STAGED_UPLOAD_BYTES {
                            let bytes = std::fs::read(p).map_err(|e| format!("{p_clone} cannot be attached: {e}"))?;
                            let name = p
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned())
                                .unwrap_or_else(|| "attachment.bin".to_string());
                            return Ok((att, Some((name, encode_base64(&bytes)))));
                        }
                        Ok((att, None))
                    })
                    .await
                    .map_err(|e| e.to_string())??;

                if let Some((name, b64)) = upload {
                    let uploaded: Attached = conn
                        .peer
                        .call_typed(
                            "fs/stage_upload",
                            json!({
                                "session_id": id,
                                "name": name,
                                "data_base64": b64,
                            }),
                        )
                        .await?;
                    staged.push(uploaded);
                } else {
                    staged.push(att);
                }
            } else if raw_path.starts_with('/') {
                staged.push(Attached {
                    path: raw_path,
                    bytes: 0,
                    content: None,
                    document: None,
                    parts: None,
                    is_dir: false,
                });
            } else {
                return Err(format!("{raw_path} cannot be attached: missing"));
            }
        }
        let mem_prompt = core.remote.memory_prompt_for(core, &target, &meta.summary.workspace);
        let resp = conn
            .peer
            .call(
                "session/send",
                json!({
                    "id": id,
                    "text": text,
                    "images": images,
                    "files": staged,
                    "memory_prompt": mem_prompt,
                }),
            )
            .await?;
        return Ok(resp["started"].as_bool().unwrap_or(false));
    }

    let files = tokio::task::spawn_blocking(move || {
        files
            .iter()
            .map(|path| {
                attach(std::path::Path::new(path))
                    .map_err(|why| format!("{path} cannot be attached: {}", why.replace('_', " ")))
            })
            .collect::<Result<Vec<_>, _>>()
    })
    .await
    .map_err(|error| error.to_string())??;
    let session = core.live(id).await?;
    let summary = session.summary();
    if !images.is_empty() && vision(&summary.provider, &summary.model) == Some(false) {
        return Err(format!(
            "{} takes text only: remove the images, or start a session on a model that takes them",
            summary.model
        ));
    }
    Ok(session.send_with(text, images, files))
}

pub async fn create_session_core<L: Llm + 'static>(
    core: &Arc<AppCore<L>>,
    workspace: String,
    isolated: bool,
    remote: Option<RemoteTarget>,
) -> Result<SessionView, String> {
    let (effective_remote, effective_ws) = match remote {
        Some(target) => (Some(target), workspace),
        None => {
            if cfg!(windows)
                && let Some((wsl_target, posix_path)) = parse_wsl_unc_path(&workspace)
            {
                (Some(wsl_target), posix_path)
            } else {
                (None, workspace)
            }
        }
    };

    if let Some(target) = effective_remote {
        return core.start_remote(target, effective_ws, isolated, None).await;
    }

    let core_local = core.clone();
    tokio::task::spawn_blocking(move || {
        let session = core_local.start(PathBuf::from(effective_ws), isolated, None)?;
        core_local.set_active_session(Some(session.id()));
        Ok(core_local.view(&session))
    })
    .await
    .map_err(|error| error.to_string())?
}

async fn open_session_view_core<L: Llm + 'static>(
    core: &Arc<AppCore<L>>,
    id: &str,
    activate: bool,
) -> Result<SessionView, String> {
    if activate {
        core.set_active_session(Some(id));
    }
    if let Some(target) = core.session_remote_target(id) {
        let online = async {
            let conn = core.remote.ensure_connected(core, &target).await?;
            core.remote.ensure_session_hydrated(core, &conn, id).await
        }
        .await;
        match online {
            Ok(meta) => {
                let id_owned = id.to_string();
                let core_read = core.clone();
                let events = tokio::task::spawn_blocking(move || core_read.store.read(&id_owned).unwrap_or_default())
                    .await
                    .map_err(|e| e.to_string())?;
                return Ok(SessionView {
                    item: core.remote_item(meta),
                    events,
                    abandoned_brief: None,
                });
            }
            Err(conn_err) => {
                let id_owned = id.to_string();
                let core_off = core.clone();
                let offline = tokio::task::spawn_blocking(move || {
                    let events = core_off.store.read(&id_owned).ok()?;
                    if events.is_empty() {
                        return None;
                    }
                    let summary = odg_core::session::summarize(&events);
                    Some(SessionView {
                        item: core_off.item(summary, Status::Idle),
                        events,
                        abandoned_brief: None,
                    })
                })
                .await
                .map_err(|e| e.to_string())?;
                return offline.ok_or(conn_err);
            }
        }
    }

    let session = core.live(id).await?;
    let core_view = core.clone();
    tokio::task::spawn_blocking(move || {
        core_view.ensure_valid_model(&session);
        core_view.evict_idle_lru();
        core_view.view(&session)
    })
    .await
    .map_err(|error| error.to_string())
}

pub async fn open_session_core<L: Llm + 'static>(core: &Arc<AppCore<L>>, id: &str) -> Result<SessionView, String> {
    open_session_view_core(core, id, true).await
}

pub async fn delete_session_core<L: Llm + 'static>(core: &Arc<AppCore<L>>, id: &str) -> Result<(), String> {
    if let Some(target) = core.session_remote_target(id)
        && let Some(conn) = core.remote.connected_peer(&target)
    {
        let _ = conn.peer.call("session/delete", json!({ "id": id })).await;
    }
    let core_del = core.clone();
    let id_owned = id.to_string();
    tokio::task::spawn_blocking(move || core_del.delete_session_blocking(&id_owned))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn list_sessions(app: State<'_, App>) -> Result<Vec<SessionItem>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || core.list_sessions_blocking())
        .await
        .map_err(|error| error.to_string())
}

/// Compact summary card for the global Session Board (`WS-3a`).
#[derive(Debug, Clone, Serialize)]
pub struct SessionBoardCard {
    #[serde(flatten)]
    pub item: SessionItem,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_step: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_approval: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_dirty: Option<usize>,
}

fn truncate_preview(raw: &str, max_chars: usize) -> String {
    let single: String = raw
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = single.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn extract_board_hints(events: &[odg_core::events::Envelope]) -> (Option<String>, Option<String>) {
    use odg_core::events::Event;
    use std::collections::HashSet;

    let mut resolved_approvals = HashSet::new();
    let mut answered_questions = HashSet::new();
    let mut pending_approval: Option<String> = None;
    let mut last_step: Option<String> = None;

    for env in events.iter().rev() {
        match &env.event {
            Event::ApprovalResolved { tool_use_id, .. } => {
                resolved_approvals.insert(tool_use_id.as_str());
            }
            Event::QuestionAnswered { tool_use_id, .. } => {
                answered_questions.insert(tool_use_id.as_str());
            }
            Event::ApprovalRequested {
                tool_use_id,
                tool,
                detail,
                ..
            } => {
                if pending_approval.is_none() && !resolved_approvals.contains(tool_use_id.as_str()) {
                    pending_approval = Some(truncate_preview(&format!("{tool}: {detail}"), 120));
                }
                if last_step.is_none() {
                    last_step = Some(truncate_preview(&format!("{tool}: {detail}"), 100));
                }
            }
            Event::QuestionAsked {
                tool_use_id, questions, ..
            } => {
                if pending_approval.is_none()
                    && !answered_questions.contains(tool_use_id.as_str())
                    && let Some(first) = questions.first()
                {
                    pending_approval = Some(truncate_preview(&first.question, 120));
                }
            }
            Event::AssistantMessage { content, .. } if last_step.is_none() => {
                for block in content.iter().rev() {
                    if block.get("type").and_then(|v| v.as_str()) == Some("text")
                        && let Some(text) = block.get("text").and_then(|v| v.as_str())
                        && !text.trim().is_empty()
                    {
                        last_step = Some(truncate_preview(text, 100));
                        break;
                    }
                    if block.get("type").and_then(|v| v.as_str()) == Some("tool_use")
                        && let Some(name) = block.get("name").and_then(|v| v.as_str())
                    {
                        last_step = Some(format!("tool: {name}"));
                        break;
                    }
                }
            }
            Event::UserMessage { text, .. } if last_step.is_none() && !text.trim().is_empty() => {
                last_step = Some(truncate_preview(text, 100));
            }
            _ => {}
        }
        if pending_approval.is_some() && last_step.is_some() {
            break;
        }
    }

    (last_step, pending_approval)
}

pub fn list_session_board_blocking<L: Llm + 'static>(core: &AppCore<L>) -> Vec<SessionBoardCard> {
    let items = core.list_sessions_blocking();
    let live = core.all_live();
    let mut dirty_checks = 0usize;
    items
        .into_iter()
        .filter(|item| item.summary.aside.is_none())
        .map(|item| {
            let (last_step, pending_approval) = if let Some(session) = live.get(&item.summary.id) {
                extract_board_hints(&session.snapshot())
            } else {
                (None, None)
            };
            let worktree_dirty =
                if item.summary.worktree.is_some() && item.summary.remote.is_none() && dirty_checks < 16 {
                    dirty_checks += 1;
                    let ws = PathBuf::from(&item.summary.workspace);
                    odg_core::git::status_for_with_trust(&ws, None, item.project_trusted)
                        .ok()
                        .filter(|st| st.is_repo)
                        .map(|st| st.conflicts.len() + st.staged.len() + st.unstaged.len() + st.untracked.len())
                } else {
                    None
                };
            SessionBoardCard {
                item,
                last_step,
                pending_approval,
                worktree_dirty,
            }
        })
        .collect()
}

#[tauri::command]
pub async fn list_session_board(app: State<'_, App>) -> Result<Vec<SessionBoardCard>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || list_session_board_blocking(&core))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn get_session_item(app: State<'_, App>, id: String) -> Result<SessionItem, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || core.get_session_item_blocking(&id))
        .await
        .map_err(|error| error.to_string())?
}

/// The side conversation (旁聊) beside session `id`, if it has one.
#[tauri::command]
pub async fn aside_session(app: State<'_, App>, id: String) -> Result<Option<SessionView>, String> {
    let core = app.0.clone();
    let id_lookup = id.clone();
    let core_lookup = core.clone();
    let found = tokio::task::spawn_blocking(move || core_lookup.find_aside(&id_lookup))
        .await
        .map_err(|error| error.to_string())?;
    match found {
        Some(aside) => Ok(Some(open_session_view_core(&core, &aside, false).await?)),
        None => Ok(None),
    }
}

/// The side conversation beside session `id`, made now when it has none.
#[tauri::command]
pub async fn start_aside(app: State<'_, App>, id: String) -> Result<SessionView, String> {
    let core = app.0.clone();
    let id_lookup = id.clone();
    let core_lookup = core.clone();
    if let Some(aside) = tokio::task::spawn_blocking(move || core_lookup.find_aside(&id_lookup))
        .await
        .map_err(|error| error.to_string())?
    {
        return open_session_view_core(&core, &aside, false).await;
    }

    if let Some(target) = core.session_remote_target(&id) {
        let (conn, snap): (_, RemoteSessionSnapshot) = core
            .remote
            .call_session(&core, &target, &id, "session/aside_start", json!({ "id": id }))
            .await?;
        let aside_id = snap.meta.summary.id.clone();
        let _ = core.store.sync_envelopes(&aside_id, &snap.events);
        conn.mark_session_hydrated(&aside_id);
        core.remote.cache_session_meta(snap.meta.clone());
        return Ok(core.remote_view(snap));
    }

    let main = core.live(&id).await?;
    let core_make = core.clone();
    tokio::task::spawn_blocking(move || {
        let session = core_make.start_aside_for(&main)?;
        Ok(core_make.view(&session))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Take away the side conversation beside session `id`, to start it over. Fails while it is answering.
#[tauri::command]
pub async fn reset_aside(app: State<'_, App>, id: String) -> Result<(), String> {
    let core = app.0.clone();
    let id_lookup = id.clone();
    let core_lookup = core.clone();
    if let Some(aside) = tokio::task::spawn_blocking(move || core_lookup.find_aside(&id_lookup))
        .await
        .map_err(|e| e.to_string())?
        && let Some(target) = core.session_remote_target(&aside)
    {
        if let Some(conn) = core.remote.connected_peer(&target) {
            let _ = conn.peer.call("session/delete", json!({ "id": aside })).await;
        }
        core.remote.remove_cached_session(&aside);
    }

    tokio::task::spawn_blocking(move || core.reset_aside_blocking(&id))
        .await
        .map_err(|error| error.to_string())?
}

/// Start a session in `workspace`. With `isolated`, in a Git worktree made for it.
#[tauri::command]
pub async fn create_session(
    app: State<'_, App>,
    workspace: String,
    isolated: Option<bool>,
    remote: Option<RemoteTarget>,
) -> Result<SessionView, String> {
    create_session_core(&app.0, workspace, isolated == Some(true), remote).await
}

/// Start a conversation (闲谈): a session in the folder kept for them, made the first time it is wanted.
#[tauri::command]
pub async fn start_chat(app: State<'_, App>) -> Result<SessionView, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || {
        let folder = core.chat_folder();
        std::fs::create_dir_all(&folder).map_err(|error| format!("Cannot make {}: {error}", folder.display()))?;
        let session = core.start(folder, false, None)?;
        core.set_active_session(Some(session.id()));
        Ok(core.view(&session))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Options for explicitly handing off a session's progress to a fresh session (`WS-3b`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HandoffOptions {
    #[serde(default)]
    pub target_provider: Option<String>,
    #[serde(default)]
    pub target_model: Option<String>,
    #[serde(default)]
    pub target_mode: Option<Mode>,
    #[serde(default)]
    pub target_role: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub new_worktree: bool,
    #[serde(default)]
    pub include_git_diff: bool,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

pub async fn handoff_session_core<L: Llm + 'static>(
    core: &Arc<AppCore<L>>,
    source_id: &str,
    options: HandoffOptions,
) -> Result<SessionView, String> {
    let core_owned = core.clone();
    let src_id = source_id.to_string();
    tokio::task::spawn_blocking(move || {
        let (source_summary, source_events) = match core_owned.all_live().get(&src_id) {
            Some(live) => (live.summary(), live.snapshot()),
            None => {
                let events = core_owned.store.read(&src_id).map_err(|e| e.to_string())?;
                (odg_core::session::summarize(&events), events)
            }
        };
        if source_summary.aside.is_some() {
            return Err("side conversations cannot be handed off directly".to_string());
        }
        if source_summary.remote.is_some() {
            return Err("remote sessions do not yet support cross-session handoff".to_string());
        }

        let (summary, included_files) =
            odg_core::session::build_handoff_summary(&source_events, options.note.as_deref());
        let src_ws = PathBuf::from(&source_summary.workspace);
        let diff_stat = if options.include_git_diff && src_ws.is_dir() {
            odg_core::git::status_for_with_trust(&src_ws, None, false)
                .ok()
                .filter(|st| st.is_repo)
                .map(|st| {
                    let mut lines = Vec::new();
                    for f in st.staged.iter().take(20) {
                        lines.push(format!("staged   [{}] {}", f.status, f.path));
                    }
                    for f in st.unstaged.iter().take(20) {
                        lines.push(format!("unstaged [{}] {}", f.status, f.path));
                    }
                    for f in st.untracked.iter().take(10) {
                        lines.push(format!("new      [?] {}", f.path));
                    }
                    lines.join("\n")
                })
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        let settings = core_owned.settings.load();
        let provider = options
            .target_provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(source_summary.provider.as_str())
            .to_string();
        let model = options
            .target_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(source_summary.model.as_str())
            .to_string();

        let (target_ws, made_wt) = if options.new_worktree {
            let origin = source_summary
                .worktree
                .as_ref()
                .map_or(src_ws.clone(), |wt| PathBuf::from(&wt.origin));
            let (checkout, wt) = worktree::create(&origin, &core_owned.home.join("worktrees"))?;
            (checkout, Some(wt))
        } else {
            (src_ws, source_summary.worktree.clone())
        };

        let new = odg_core::session::NewSession {
            workspace: &target_ws,
            provider: &provider,
            model: &model,
            parent: None,
            worktree: made_wt.clone(),
            schedule: None,
            aside: None,
        };
        let mut log = core_owned.store.create_with(new).map_err(|err| {
            if options.new_worktree
                && let Some(wt) = &made_wt
            {
                let _ = worktree::remove(wt);
            }
            err.to_string()
        })?;
        let from_title = if source_summary.title.trim().is_empty() {
            source_summary.model.clone()
        } else {
            source_summary.title.clone()
        };
        log.append(odg_core::events::Event::SessionHandoff {
            from_session_id: source_summary.id.clone(),
            from_title: from_title.clone(),
            target_role: options
                .target_role
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            summary,
            included_files,
            diff_stat,
        })
        .map_err(|e| e.to_string())?;

        let session = core_owned.wrap(log)?;
        let desired_mode = if options.read_only {
            Mode::Plan
        } else {
            options.target_mode.unwrap_or(settings.mode)
        };
        let _ = session.set_mode(desired_mode);
        let default_title = if let Some(role) = options.target_role.as_deref().filter(|r| !r.trim().is_empty()) {
            format!("[{role}] {from_title}")
        } else {
            format!("[Handoff] {from_title}")
        };
        let final_title = options
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_title);
        let _ = session.rename(final_title);

        core_owned.insert_loaded(session.clone());
        core_owned.set_active_session(Some(session.id()));
        Ok(core_owned.view(&session))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Explicitly hand off a session's progress and diff summary to a fresh session (`WS-3b`).
#[tauri::command]
pub async fn handoff_session(app: State<'_, App>, id: String, options: HandoffOptions) -> Result<SessionView, String> {
    handoff_session_core(&app.0, &id, options).await
}

/// Start a session that goes on from a point in another's conversation.
#[tauri::command]
pub async fn fork_session(app: State<'_, App>, id: String, before: Option<u64>) -> Result<SessionView, String> {
    let core = app.0.clone();
    if let Some(target) = core.session_remote_target(&id) {
        let (conn, snap): (_, RemoteSessionSnapshot) = core
            .remote
            .call_session(
                &core,
                &target,
                &id,
                "session/fork",
                json!({ "id": id, "before_turn": before }),
            )
            .await?;
        let forked_id = snap.meta.summary.id.clone();
        let _ = core.store.sync_envelopes(&forked_id, &snap.events);
        conn.mark_session_hydrated(&forked_id);
        core.remote.cache_session_meta(snap.meta.clone());
        core.set_active_session(Some(&forked_id));
        return Ok(core.remote_view(snap));
    }

    let source = core.live(&id).await?;
    tokio::task::spawn_blocking(move || core.fork_from(&source, before))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn export_session_markdown(
    handle: tauri::AppHandle,
    app: State<'_, App>,
    id: String,
    title: Option<String>,
    save: Option<bool>,
) -> Result<Option<String>, String> {
    let core = app.0.clone();
    let (markdown, fallback_title) =
        tokio::task::spawn_blocking(move || export_session_markdown_with_title(&core, &id))
            .await
            .map_err(|e| e.to_string())??;
    if save != Some(true) {
        return Ok(Some(markdown));
    }

    use tauri_plugin_dialog::DialogExt;
    let raw_title = title.filter(|t| !t.trim().is_empty()).unwrap_or(fallback_title);
    let default_name = sanitize_export_filename(&raw_title);
    let mut dialog = handle
        .dialog()
        .file()
        .set_title("导出会话为 Markdown")
        .set_file_name(default_name)
        .add_filter("Markdown", &["md"]);
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Some(window) = handle.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.save_file(move |picked| {
        let _ = tx.send(picked);
    });
    let Some(picked) = rx.await.map_err(|_| "保存对话框已关闭".to_string())? else {
        return Ok(None);
    };
    let raw_path = picked.into_path().map_err(|e| format!("无效的导出路径：{e}"))?;
    let dest = ensure_markdown_extension(raw_path);
    tokio::task::spawn_blocking(move || {
        odg_core::fsutil::write_atomically(&dest, markdown.as_bytes()).map_err(|e| format!("写入导出文件失败：{e}"))?;
        Ok(Some(dest.display().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The folder a new session opens in without asking, when `ODG_E2E_WORKSPACE` names one.
#[tauri::command]
pub fn preset_workspace() -> Option<String> {
    std::env::var("ODG_E2E_WORKSPACE")
        .ok()
        .filter(|path| !path.trim().is_empty())
}

#[tauri::command]
pub async fn open_session(app: State<'_, App>, id: String) -> Result<SessionView, String> {
    open_session_core(&app.0, &id).await
}

#[tauri::command]
pub async fn send_message(
    app: State<'_, App>,
    id: String,
    text: String,
    images: Vec<Image>,
    files: Vec<String>,
) -> Result<bool, String> {
    send_message_core(&app.0, &id, text, images, files).await
}

#[tauri::command]
pub async fn resolve_approval(
    app: State<'_, App>,
    id: String,
    tool_use_id: String,
    decision: Decision,
) -> Result<bool, String> {
    if let Some(target) = app.0.session_remote_target(&id) {
        let (_, resp): (_, serde_json::Value) = app
            .remote
            .call_session(
                &app.0,
                &target,
                &id,
                "session/resolve_approval",
                json!({ "id": id, "tool_use_id": tool_use_id, "decision": decision }),
            )
            .await?;
        return Ok(resp["ok"].as_bool().unwrap_or(false));
    }
    Ok(app.0.live(&id).await?.resolve_approval(&tool_use_id, decision))
}

#[tauri::command]
pub async fn answer_questions(
    app: State<'_, App>,
    id: String,
    tool_use_id: String,
    answers: Option<Vec<Reply>>,
) -> Result<bool, String> {
    if let Some(target) = app.0.session_remote_target(&id) {
        let (_, resp): (_, serde_json::Value) = app
            .remote
            .call_session(
                &app.0,
                &target,
                &id,
                "session/answer_questions",
                json!({ "id": id, "tool_use_id": tool_use_id, "answers": answers }),
            )
            .await?;
        return Ok(resp["ok"].as_bool().unwrap_or(false));
    }
    Ok(app.0.live(&id).await?.answer_questions(&tool_use_id, answers))
}

#[tauri::command]
pub async fn rename_session(app: State<'_, App>, id: String, title: String) -> Result<SessionItem, String> {
    let core = app.0.clone();
    if let Some(target) = core.session_remote_target(&id) {
        let (_, meta): (_, RemoteSessionMeta) = core
            .remote
            .call_session(
                &core,
                &target,
                &id,
                "session/rename",
                json!({ "id": id, "title": title }),
            )
            .await?;
        core.remote.cache_session_meta(meta.clone());
        return Ok(core.remote_item(meta));
    }
    let session = core.live(&id).await?;
    tokio::task::spawn_blocking(move || {
        session.rename(&title)?;
        Ok(core.item(session.summary(), session.status()))
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn land_session_core<L: Llm + 'static>(core: &Arc<AppCore<L>>, id: &str) -> Result<Landed, String> {
    if let Some(target) = core.session_remote_target(id) {
        let (_, landed): (_, Landed) = core
            .remote
            .call_session(core, &target, id, "session/land", json!({ "id": id }))
            .await?;
        return Ok(landed);
    }

    let session = core.live(id).await?;
    let made = session
        .worktree()
        .cloned()
        .ok_or("this session works in the folder itself, so there is nothing to bring back")?;
    if !session.is_idle_tree() {
        return Err(crate::error::coded(
            crate::error::ERR_WORKTREE_BUSY,
            "the agent is working; stop it or wait before bringing its work back",
        ));
    }
    // Clone loaded session handles in a short critical section and immediately release the table lock
    // before inspecting sibling sessions sharing the same worktree checkout.
    let loaded = core.loaded_sessions();
    if loaded.iter().any(|other| {
        other.id() != session.id()
            && other.worktree().is_some_and(|wt| wt.checkout == made.checkout)
            && !other.is_idle_tree()
    }) {
        return Err(crate::error::coded(
            crate::error::ERR_WORKTREE_BUSY,
            "another session sharing this worktree is still working; stop it or wait before bringing its work back",
        ));
    }
    let summary = session.summary();
    let message = format!(
        "odg: {}",
        if summary.title.is_empty() {
            "work of a session"
        } else {
            summary.title.as_str()
        }
    );
    tokio::task::spawn_blocking(move || worktree::land(&made, &message))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn land_session(app: State<'_, App>, id: String) -> Result<Landed, String> {
    land_session_core(&app.0, &id).await
}

/// Summary of one descendant subagent's independent Git worktree.
#[derive(Debug, Clone, Serialize)]
pub struct SubagentWorktreeStatus {
    pub session_id: String,
    pub name: String,
    pub branch: String,
    pub status: Status,
    pub ahead_commits: usize,
    pub dirty_files: usize,
    pub changed_files: Vec<String>,
    pub archived: bool,
}

/// One subagent worktree that was merged cleanly during a batch land.
#[derive(Debug, Clone, Serialize)]
pub struct LandedSubagentEntry {
    pub session_id: String,
    pub name: String,
    pub branch: String,
    pub commits: usize,
    pub into: String,
}

/// First failure/conflict encountered during a batch land (landing stops here).
#[derive(Debug, Clone, Serialize)]
pub struct BatchLandFailure {
    pub session_id: String,
    pub name: String,
    pub branch: String,
    pub error: String,
}

/// Outcome of sequentially landing multiple subagent worktrees into the origin repository.
#[derive(Debug, Clone, Serialize)]
pub struct BatchLandResult {
    pub landed: Vec<LandedSubagentEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed: Option<BatchLandFailure>,
}

pub fn list_subagent_worktrees_blocking<L: Llm + 'static>(
    core: &AppCore<L>,
    parent_id: &str,
) -> Result<Vec<SubagentWorktreeStatus>, String> {
    let live = core.all_live();
    let parent_wt_checkout = match live.get(parent_id) {
        Some(session) => session.worktree().map(|wt| wt.checkout.clone()),
        None => core
            .store
            .peek_idle(parent_id)
            .ok()
            .and_then(|s| s.worktree.map(|wt| wt.checkout)),
    };
    let descendants = core.descendant_subagents_blocking(parent_id);
    let mut out = Vec::new();
    for sid in descendants {
        let (summary, status) = match live.get(&sid) {
            Some(session) => (session.summary(), session.status()),
            None => match core.store.peek_idle(&sid) {
                Ok(summary) => (summary, Status::Idle),
                Err(_) => continue,
            },
        };
        if summary.remote.is_some() {
            continue;
        }
        let Some(wt) = summary.worktree else {
            continue;
        };
        if parent_wt_checkout.as_deref() == Some(wt.checkout.as_str()) {
            continue;
        }
        let inspected = worktree::inspect(&wt).unwrap_or_default();
        out.push(SubagentWorktreeStatus {
            session_id: sid,
            name: summary.title,
            branch: wt.branch,
            status,
            ahead_commits: inspected.ahead_commits,
            dirty_files: inspected.dirty_files,
            changed_files: inspected.changed_files,
            archived: summary.archived,
        });
    }
    Ok(out)
}

pub async fn land_subagent_worktrees_core<L: Llm + 'static>(
    core: &Arc<AppCore<L>>,
    session_ids: Vec<String>,
    archive_after: bool,
) -> Result<BatchLandResult, String> {
    let mut landed = Vec::new();
    let mut failed = None;
    for sid in session_ids {
        let (name, branch) = {
            let live = core.all_live();
            match live.get(&sid) {
                Some(s) => {
                    let sum = s.summary();
                    (sum.title, sum.worktree.map(|w| w.branch).unwrap_or_default())
                }
                None => match core.store.peek_idle(&sid) {
                    Ok(sum) => (sum.title, sum.worktree.map(|w| w.branch).unwrap_or_default()),
                    Err(_) => (String::new(), String::new()),
                },
            }
        };
        match land_session_core(core, &sid).await {
            Ok(done) => {
                if archive_after {
                    let core_arc = core.clone();
                    let sid_arc = sid.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        if let Some(session) = core_arc.all_live().get(&sid_arc) {
                            let _ = session.set_archived(true);
                        } else {
                            let _ = core_arc.store.set_archived(&sid_arc, true);
                        }
                    })
                    .await;
                }
                landed.push(LandedSubagentEntry {
                    session_id: sid,
                    name,
                    branch,
                    commits: done.commits,
                    into: done.into,
                });
            }
            Err(error) => {
                failed = Some(BatchLandFailure {
                    session_id: sid,
                    name,
                    branch,
                    error,
                });
                break;
            }
        }
    }
    Ok(BatchLandResult { landed, failed })
}

#[tauri::command]
pub async fn list_subagent_worktrees(
    app: State<'_, App>,
    parent_id: String,
) -> Result<Vec<SubagentWorktreeStatus>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || list_subagent_worktrees_blocking(&core, &parent_id))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn land_subagent_worktrees(
    app: State<'_, App>,
    session_ids: Vec<String>,
    archive_after: bool,
) -> Result<BatchLandResult, String> {
    land_subagent_worktrees_core(&app.0, session_ids, archive_after).await
}

#[tauri::command]
pub async fn delete_session(app: State<'_, App>, id: String) -> Result<(), String> {
    delete_session_core(&app.0, &id).await
}

#[tauri::command]
pub async fn archive_subagents(app: State<'_, App>, parent_id: String, archived: bool) -> Result<Vec<String>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || core.archive_subagents_blocking(&parent_id, archived))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn clean_subagents(app: State<'_, App>, parent_id: String) -> Result<Vec<String>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || core.clean_subagents_blocking(&parent_id))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn search_sessions(app: State<'_, App>, query: String) -> Result<Vec<String>, String> {
    let core = app.0.clone();
    tokio::task::spawn_blocking(move || core.search_sessions_blocking(&query))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn set_model(
    app: State<'_, App>,
    id: String,
    provider: String,
    model: String,
) -> Result<SessionItem, String> {
    let core = app.0.clone();
    if let Some(target) = core.session_remote_target(&id) {
        let (_, meta): (_, RemoteSessionMeta) = core
            .remote
            .call_session(
                &core,
                &target,
                &id,
                "session/set_model",
                json!({ "id": id, "provider": provider, "model": model }),
            )
            .await?;
        core.remote.cache_session_meta(meta.clone());
        return Ok(core.remote_item(meta));
    }
    let session = core.live(&id).await?;
    tokio::task::spawn_blocking(move || {
        session.set_model(&provider, &model)?;
        Ok(core.item(session.summary(), session.status()))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn set_effort(app: State<'_, App>, id: String, effort: String) -> Result<SessionItem, String> {
    let core = app.0.clone();
    if let Some(target) = core.session_remote_target(&id) {
        let (_, meta): (_, RemoteSessionMeta) = core
            .remote
            .call_session(
                &core,
                &target,
                &id,
                "session/set_effort",
                json!({ "id": id, "effort": effort }),
            )
            .await?;
        core.remote.cache_session_meta(meta.clone());
        return Ok(core.remote_item(meta));
    }
    let session = core.live(&id).await?;
    tokio::task::spawn_blocking(move || {
        session.set_effort(&effort)?;
        Ok(core.item(session.summary(), session.status()))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn set_mode(app: State<'_, App>, id: String, mode: Mode) -> Result<SessionItem, String> {
    let core = app.0.clone();
    if let Some(target) = core.session_remote_target(&id) {
        let (_, meta): (_, RemoteSessionMeta) = core
            .remote
            .call_session(
                &core,
                &target,
                &id,
                "session/set_mode",
                json!({ "id": id, "mode": mode }),
            )
            .await?;
        core.remote.cache_session_meta(meta.clone());
        return Ok(core.remote_item(meta));
    }
    let session = core.live(&id).await?;
    session.set_mode(mode)?;
    tokio::task::spawn_blocking(move || core.item(session.summary(), session.status()))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn undo_turn(app: State<'_, App>, id: String, turn: u64) -> Result<Undone, String> {
    if let Some(target) = app.0.session_remote_target(&id) {
        let (_, undone): (_, Undone) = app
            .remote
            .call_session(&app.0, &target, &id, "session/undo", json!({ "id": id, "turn": turn }))
            .await?;
        return Ok(undone);
    }
    let session = app.0.live(&id).await?;
    tokio::task::spawn_blocking(move || {
        let outcome = session.undo(turn)?;
        Ok(Undone {
            restored: outcome.restored,
            skipped: outcome.skipped,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn set_workspace_trust(app: State<'_, App>, id: String, trusted: bool) -> Result<SessionItem, String> {
    let core = app.0.clone();
    if let Some(target) = core.session_remote_target(&id) {
        let (_, meta): (_, RemoteSessionMeta) = core
            .remote
            .call_session(
                &core,
                &target,
                &id,
                "session/set_trust",
                json!({ "id": id, "trusted": trusted }),
            )
            .await?;
        let grant_ws = meta
            .summary
            .worktree
            .as_ref()
            .map_or(meta.summary.workspace.as_str(), |wt| wt.origin.as_str());
        let ns_key = target.grant_key(grant_ws);
        if trusted {
            let _ = core.grants.add_key(&ns_key, PROJECT_TRUST_GRANT);
        } else {
            let _ = core.grants.remove(&ns_key, PROJECT_TRUST_GRANT);
        }
        core.remote.cache_session_meta(meta.clone());
        return Ok(core.remote_item(meta));
    }

    let session = core.live(&id).await?;
    tokio::task::spawn_blocking(move || {
        session.set_project_trust(trusted)?;
        core.mcp.reload();
        Ok(core.item(session.summary(), session.status()))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn compact_session(app: State<'_, App>, id: String, focus: Option<String>) -> Result<u64, String> {
    if let Some(target) = app.0.session_remote_target(&id) {
        let (_, resp): (_, serde_json::Value) = app
            .remote
            .call_session(
                &app.0,
                &target,
                &id,
                "session/compact",
                json!({ "id": id, "focus": focus }),
            )
            .await?;
        return Ok(resp["tokens_before"].as_u64().unwrap_or(0));
    }
    let session = app.0.live(&id).await?;
    session.compact_now_with(focus).await
}

#[tauri::command]
pub async fn cancel_turn(app: State<'_, App>, id: String) -> Result<(), String> {
    if let Some(target) = app.0.session_remote_target(&id) {
        if let Ok(conn) = app.remote.ensure_connected(&app.0, &target).await {
            let _ = conn.peer.call("session/cancel", json!({ "id": id })).await;
        }
        return Ok(());
    }
    app.0.live(&id).await?.cancel();
    Ok(())
}

#[tauri::command]
pub async fn deliver_queued(app: State<'_, App>, id: String) -> Result<bool, String> {
    if let Some(target) = app.0.session_remote_target(&id) {
        let (_, resp): (_, serde_json::Value) = app
            .remote
            .call_session(&app.0, &target, &id, "session/deliver_queued", json!({ "id": id }))
            .await?;
        return Ok(resp["ok"].as_bool().unwrap_or(false));
    }
    Ok(app.0.live(&id).await?.deliver_queued())
}

#[tauri::command]
pub async fn remove_queued(app: State<'_, App>, id: String, index: usize) -> Result<bool, String> {
    if let Some(target) = app.0.session_remote_target(&id) {
        let (_, resp): (_, serde_json::Value) = app
            .remote
            .call_session(
                &app.0,
                &target,
                &id,
                "session/remove_queued",
                json!({ "id": id, "index": index }),
            )
            .await?;
        return Ok(resp["ok"].as_bool().unwrap_or(false));
    }
    Ok(app.0.live(&id).await?.remove_queued(index))
}

/// Snapshot a split pane without changing the foreground session or its model.
#[tauri::command]
pub async fn peek_session(app: State<'_, App>, id: String) -> Result<SessionView, String> {
    if app.0.session_remote_target(&id).is_some() {
        return open_session_view_core(&app.0, &id, false).await;
    }
    let core = app.0.clone();
    let session = core.live(&id).await?;
    tokio::task::spawn_blocking(move || core.view(&session))
        .await
        .map_err(|e| e.to_string())
}
