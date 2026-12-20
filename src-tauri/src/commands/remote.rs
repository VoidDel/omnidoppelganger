//! Tauri IPC commands for discovering, connecting, browsing, profiling, DevContainer launching,
//! `SSH_ASKPASS` resolving, and TCP port forwarding across WSL, SSH-Remote, and Containers.

use std::path::PathBuf;

use odg_core::remote::{
    ContainerInfo, ContainerRuntime, PortForwardInfo, RemoteBrowseView, RemoteConnectionStatus, RemoteTarget,
    SshAuthResponse, SshHostEntry, WslDistroInfo,
};
use serde_json::json;
use tauri::State;

use crate::remote_hub::{
    SavedRemoteProfile, discover_containers, discover_ssh_hosts, discover_wsl_distros, start_devcontainer,
};
use crate::state::{App, SessionView};

#[tauri::command]
pub async fn list_wsl_distros() -> Result<Vec<WslDistroInfo>, String> {
    discover_wsl_distros().await
}

#[tauri::command]
pub fn list_ssh_hosts(app: State<'_, App>) -> Vec<SshHostEntry> {
    let profiles = app.remote.list_profiles();
    discover_ssh_hosts(&profiles)
}

#[tauri::command]
pub async fn list_containers(
    runtime: Option<ContainerRuntime>,
    via_wsl: Option<String>,
    via_ssh: Option<String>,
) -> Result<Vec<ContainerInfo>, String> {
    discover_containers(runtime, via_wsl, via_ssh).await
}

#[tauri::command]
pub fn list_remote_profiles(app: State<'_, App>) -> Vec<SavedRemoteProfile> {
    app.remote.list_profiles()
}

#[tauri::command]
pub fn save_remote_profile(
    app: State<'_, App>,
    profile: SavedRemoteProfile,
) -> Result<Vec<SavedRemoteProfile>, String> {
    let list = app.remote.save_profile(profile)?;
    app.remote.push_config_to_all(&app.0);
    Ok(list)
}

#[tauri::command]
pub fn remove_remote_profile(app: State<'_, App>, id: String) -> Result<Vec<SavedRemoteProfile>, String> {
    app.remote.remove_profile(&id)
}

#[tauri::command]
pub fn list_remote_connections(app: State<'_, App>) -> Vec<RemoteConnectionStatus> {
    app.remote.statuses(&app.0)
}

#[tauri::command]
pub async fn connect_remote(app: State<'_, App>, target: RemoteTarget) -> Result<RemoteConnectionStatus, String> {
    let conn = app.remote.ensure_connected(&app.0, &target).await?;
    let active_sessions = app
        .store
        .ids()
        .into_iter()
        .filter(|id| {
            app.store
                .peek_idle(id)
                .ok()
                .and_then(|s| s.remote)
                .is_some_and(|t| t.connection_key() == conn.key)
        })
        .count();
    Ok(RemoteConnectionStatus {
        key: conn.key.clone(),
        target: conn.target.clone(),
        state: "connected".to_string(),
        remote_os: Some(conn.banner.os.clone()),
        remote_arch: Some(conn.banner.arch.clone()),
        server_version: Some(conn.banner.version.clone()),
        sandbox_support: Some(conn.banner.sandbox_support.clone()),
        error: None,
        active_sessions,
    })
}

#[tauri::command]
pub fn disconnect_remote(app: State<'_, App>, key: String) {
    app.remote.disconnect(&key);
}

#[tauri::command]
pub async fn browse_remote_dir(
    app: State<'_, App>,
    target: RemoteTarget,
    path: Option<String>,
    show_hidden: Option<bool>,
) -> Result<RemoteBrowseView, String> {
    let conn = app.remote.ensure_connected(&app.0, &target).await?;
    conn.peer
        .call_typed(
            "fs/browse",
            json!({
                "path": path,
                "show_hidden": show_hidden.unwrap_or(false),
            }),
        )
        .await
}

#[tauri::command]
pub fn resolve_ssh_auth(app: State<'_, App>, prompt_id: String, response: SshAuthResponse) -> bool {
    app.remote.resolve_ssh_auth(&prompt_id, response)
}

#[tauri::command]
pub async fn start_port_forward(
    app: State<'_, App>,
    target: RemoteTarget,
    local_port: u16,
    remote_host: Option<String>,
    remote_port: u16,
) -> Result<PortForwardInfo, String> {
    let conn = app.remote.ensure_connected(&app.0, &target).await?;
    let r_host = remote_host
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    app.remote
        .tunnels
        .start_forward(
            conn.peer.clone(),
            conn.key.clone(),
            conn.target.badge_label(),
            local_port,
            r_host,
            remote_port,
        )
        .await
}

#[tauri::command]
pub fn stop_port_forward(app: State<'_, App>, forward_id: String) -> bool {
    app.remote.tunnels.stop_forward(&forward_id)
}

#[tauri::command]
pub fn list_port_forwards(app: State<'_, App>) -> Vec<PortForwardInfo> {
    app.remote.tunnels.list()
}

#[tauri::command]
pub async fn launch_devcontainer(
    app: State<'_, App>,
    local_workspace: String,
    runtime: Option<ContainerRuntime>,
) -> Result<SessionView, String> {
    let ws = PathBuf::from(local_workspace.trim());
    if !ws.is_dir() {
        return Err(format!("本地工作区目录不存在：{}", ws.display()));
    }
    let (target, remote_ws) = start_devcontainer(&ws, runtime.unwrap_or_default()).await?;
    let view = app.0.start_remote(target, remote_ws, false, None).await?;
    app.0.set_active_session(Some(&view.item.summary.id));
    Ok(view)
}
