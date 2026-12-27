//! The desktop shell: Tauri Builder wiring, plugin initialization, 12ms coalesced
//! global session event forwarding, schedule ticker, and deterministic exit hooks.

mod commands;
pub mod error;
mod notify;
mod pty;
pub mod remote_hub;
mod state;
mod tray;
mod watcher;
mod window_state;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use odg_core::agent::UiEvent;
use odg_core::anthropic::AnthropicClient;
use odg_core::grants::GrantStore;
use odg_core::mcp::McpHub;
use odg_core::providers::Router;
use odg_core::schedule::{self, ScheduleStore};
use odg_core::settings::{self, SettingsStore};
pub(crate) use state::forward_session_events;
use state::{App, AppCore, anthropic_base_url};
use tauri::{Emitter, Manager};

const SESSION_EVENT: &str = "session-event";
const SCHEDULES_EVENT: &str = "schedules-changed";
const SCHEDULE_TICK: Duration = Duration::from_secs(5);
const STALE_PASTE_MAX_AGE: Duration = Duration::from_secs(7 * 86_400);

pub(crate) fn should_auto_update_runtime(
    settings: &odg_core::settings::Settings,
    status: &odg_core::runtime::Status,
) -> bool {
    settings.auto_update_runtime && matches!(status, odg_core::runtime::Status::Stale { .. })
}

fn background_launch(args: impl IntoIterator<Item = String>) -> bool {
    args.into_iter().any(|arg| arg == "--background")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Some(code) = odg_core::remote::maybe_run_askpass_helper() {
        std::process::exit(code);
    }
    odg_core::env::adopt_shell_path();
    // A Start menu launch can arrive while a login launch is still building the window.
    let foreground_requested = Arc::new(AtomicBool::new(!background_launch(std::env::args())));
    let activate = foreground_requested.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(move |app, args, _cwd| {
            if !background_launch(args) {
                activate.store(true, Ordering::Release);
                tray::show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            let home = settings::home();
            let settings = Arc::new(SettingsStore::at_home());
            let initial_theme = match settings.load().theme.as_str() {
                "light" => Some(tauri::Theme::Light),
                "dark" => Some(tauri::Theme::Dark),
                _ => None,
            };

            for window_config in &app.config().app.windows {
                #[allow(unused_mut)]
                let mut builder =
                    tauri::WebviewWindowBuilder::from_config(app.handle(), window_config)?.theme(initial_theme);
                // Windows: borderless, keeping the native shadow, rounded corners, snap and resize edges; the
                // caption buttons are drawn by the frontend (`WindowControls`).
                #[cfg(windows)]
                {
                    builder = builder.decorations(false);
                }
                // WebView2 150+ ignores `WEBVIEW2_*` environment variables when the host process runs elevated
                // (such as `runneradmin` on GitHub Actions `windows-latest`), only honoring options passed
                // directly through `CoreWebView2EnvironmentOptions` / `CreateCoreWebView2EnvironmentWithOptions`.
                #[cfg(all(debug_assertions, windows))]
                {
                    if let Ok(folder) = std::env::var("WEBVIEW2_USER_DATA_FOLDER")
                        && !folder.trim().is_empty()
                    {
                        builder = builder.data_directory(std::path::PathBuf::from(folder));
                    }
                    if let Ok(args) = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
                        && !args.trim().is_empty()
                    {
                        let combined = format!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection {args}");
                        builder = builder.additional_browser_args(&combined);
                    }
                }
                builder.build()?;
            }

            let win_state = Arc::new(window_state::WindowStateManager::new(&home));
            app.manage(win_state.clone());

            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                {
                    let _ = window.set_title_bar_style(tauri::TitleBarStyle::Overlay);
                    let _ = window.set_title("");
                }
                win_state.restore(&window);
                // The window is created hidden in tauri.conf.json.
                if foreground_requested.load(Ordering::Acquire) {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }

            odg_core::daemon::write_desktop_pid(&home);
            notify::init(app.handle());
            if let Err(err) = tray::setup_tray(app.handle()) {
                eprintln!("system tray unavailable: {err}");
            }
            let pastes_for_prune = home.join("pastes");
            std::thread::spawn(move || {
                odg_core::fsutil::prune_stale_temp_files(Duration::from_secs(86_400));
                commands::workbench::prune_stale_pastes_in(&pastes_for_prune, STALE_PASTE_MAX_AGE);
            });

            let key_source = settings.clone();
            let anthropic =
                AnthropicClient::new(anthropic_base_url(), Arc::new(move || key_source.api_key("anthropic")))?;
            let endpoint_source = settings.clone();
            let llm = Arc::new(Router::new(
                anthropic,
                Arc::new(move |p: &str| endpoint_source.endpoint(p)),
            )?);

            let (events, receiver) = tokio::sync::mpsc::unbounded_channel::<UiEvent>();
            let emit_handle = app.handle().clone();
            tauri::async_runtime::spawn(forward_session_events(receiver, move |event| {
                if let UiEvent::Log { session_id, envelope } = &event {
                    if let odg_core::events::Event::TurnEnd { turn: 1, reason, .. } = &envelope.event
                        && reason == "completed"
                    {
                        let sid = session_id.clone();
                        let handle = emit_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let Some(app_state) = handle.try_state::<App>() else {
                                return;
                            };
                            if let Some(session) = app_state.0.loaded_session(&sid) {
                                let _ = session.auto_title().await;
                            } else if let Some(target) = app_state.0.session_remote_target(&sid)
                                && let Ok(conn) = app_state.0.remote.ensure_connected(&app_state.0, &target).await
                            {
                                let _ = conn
                                    .peer
                                    .call("session/auto_title", serde_json::json!({ "id": sid }))
                                    .await;
                            }
                        });
                    }
                    if matches!(
                        &envelope.event,
                        odg_core::events::Event::ApprovalRequested { .. }
                            | odg_core::events::Event::TurnEnd { .. }
                            | odg_core::events::Event::WorkflowStageUpdated {
                                status: odg_core::events::WorkflowStageStatus::WaitingGate,
                                ..
                            }
                    ) {
                        let sid = session_id.clone();
                        let ev = envelope.event.clone();
                        let handle = emit_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let Some(app_state) = handle.try_state::<App>() else {
                                return;
                            };
                            commands::channels::dispatch_channel_event_notices(&app_state.0, &sid, &ev).await;
                        });
                    }
                }
                let _ = emit_handle.emit(SESSION_EVENT, event);
            }));

            let runtime_handle = tauri::async_runtime::handle().inner().clone();
            let grants = Arc::new(GrantStore::new(home.join("grants.json")));
            let mcp = Arc::new(McpHub::new(home.join("mcp.json"), runtime_handle.clone()));
            mcp.reload();
            let schedules = ScheduleStore::new(home.join("schedules.json"));

            let runtime_root = home.join("runtime");
            if should_auto_update_runtime(&settings.load(), &odg_core::runtime::status(&runtime_root)) {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let watch = move |step: odg_core::runtime::Progress| {
                        let _ = handle.emit(commands::runtime_lsp::RUNTIME_EVENT, step);
                    };
                    let _ =
                        odg_core::runtime::install(&runtime_root, &watch, &tokio_util::sync::CancellationToken::new())
                            .await;
                });
            }

            let lsp = Arc::new(odg_core::lsp::LspHub::new(home.join("lsp")));
            let pty = Arc::new(pty::PtyHub::new());
            let watcher = Arc::new(watcher::WorkspaceWatcher::new());
            let core = Arc::new(AppCore::new(
                home,
                settings,
                grants,
                schedules,
                mcp,
                lsp,
                pty,
                watcher,
                llm,
                events,
                runtime_handle,
            ));
            core.bind_mcp_plugin_source();
            core.mcp.reload();
            {
                let h1 = app.handle().clone();
                let h2 = app.handle().clone();
                let h3 = app.handle().clone();
                let h4 = app.handle().clone();
                let h5 = app.handle().clone();
                let h6 = app.handle().clone();
                core.remote.set_callbacks(remote_hub::RemoteUiCallbacks {
                    on_pty_output: Arc::new(move |payload| {
                        let _ = h1.emit(pty::PTY_OUTPUT_EVENT, payload);
                    }),
                    on_pty_exit: Arc::new(move |payload| {
                        let _ = h2.emit(pty::PTY_EXIT_EVENT, payload);
                    }),
                    on_workspace_changed: Arc::new(move |changed| {
                        let _ = h3.emit(watcher::WORKSPACE_CHANGED_EVENT, changed);
                    }),
                    on_runtime_progress: Arc::new(move |step| {
                        let _ = h4.emit(commands::runtime_lsp::RUNTIME_EVENT, step);
                    }),
                    on_ssh_prompt: Arc::new(move |prompt| {
                        let _ = h5.emit(remote_hub::SSH_AUTH_PROMPT_EVENT, prompt);
                    }),
                    on_status_changed: Arc::new(move || {
                        let _ = h6.emit(remote_hub::REMOTE_STATUS_EVENT, ());
                    }),
                });
            }
            app.manage(App(core));

            let tick_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut tick = tokio::time::interval(SCHEDULE_TICK);
                loop {
                    tick.tick().await;
                    let core = tick_handle.state::<App>().0.clone();
                    let fired = tokio::task::spawn_blocking(move || {
                        let due = core.schedules.take_due(&schedule::now()).unwrap_or_default();
                        let mut out = Vec::with_capacity(due.len());
                        for item in &due {
                            let run = core.fire(item);
                            let spawned_session = if run.error.is_none() { run.session.clone() } else { None };
                            let _ = core.schedules.record(&item.id, run);
                            out.push((item.name.clone(), spawned_session));
                        }
                        out
                    })
                    .await
                    .unwrap_or_default();
                    if !fired.is_empty() {
                        let _ = tick_handle.emit(SCHEDULES_EVENT, ());
                        let hidden = tick_handle
                            .get_webview_window("main")
                            .and_then(|w| w.is_visible().ok())
                            .map(|visible| !visible)
                            .unwrap_or(true);
                        if hidden {
                            let single_session = if fired.len() == 1 { fired[0].1.clone() } else { None };
                            let summary = fired
                                .iter()
                                .map(|(name, _)| name.as_str())
                                .collect::<Vec<_>>()
                                .join("、");
                            let _ = notify::dispatch_notification(
                                "功课已唤醒".to_string(),
                                format!("分身正在后台执行：{summary}"),
                                single_session,
                                Some("schedules".to_string()),
                            )
                            .await;
                        }
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let handle = window.app_handle();
            match event {
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                    if let Some(web_win) = handle.get_webview_window("main")
                        && let Some(ws) = handle.try_state::<Arc<window_state::WindowStateManager>>()
                    {
                        ws.capture(&web_win, false);
                    }
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if let Some(web_win) = handle.get_webview_window("main")
                        && let Some(ws) = handle.try_state::<Arc<window_state::WindowStateManager>>()
                    {
                        ws.capture(&web_win, true);
                    }
                    if tray::should_hide_on_close(
                        handle.state::<App>().0.settings.load().close_to_tray,
                        tray::is_tray_available(),
                        tray::is_quitting(),
                    ) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    if let Some(ws) = handle.try_state::<Arc<window_state::WindowStateManager>>() {
                        ws.flush();
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(commands::invoke_handler())
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|handle, event| match event {
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                let has_main_window = handle.get_webview_window("main").is_some();
                if tray::should_prevent_exit(
                    handle.state::<App>().0.settings.load().close_to_tray,
                    tray::is_tray_available(),
                    tray::is_quitting(),
                    has_main_window,
                    code,
                ) {
                    api.prevent_exit();
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows, ..
            } => {
                if !has_visible_windows {
                    tray::show_main_window(handle);
                }
            }
            tauri::RunEvent::Exit => {
                if let Some(ws) = handle.try_state::<Arc<window_state::WindowStateManager>>() {
                    if let Some(web_win) = handle.get_webview_window("main") {
                        ws.capture(&web_win, true);
                    } else {
                        ws.flush();
                    }
                }
                let app = handle.state::<App>();
                odg_core::daemon::clear_desktop_pid(&app.home);
                app.kill_all_jobs();
                app.remote.shutdown_all();
                app.preview_proxy.shutdown_all();
                app.model_usage.flush_sync();
                app.mcp.shutdown();
                app.lsp.shutdown();
                app.pty.shutdown();
                app.watcher.stop();
            }
            _ => {}
        });
}
