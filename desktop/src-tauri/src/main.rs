#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Mutex;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

struct SidecarState(Mutex<Option<CommandChild>>);

#[derive(serde::Deserialize)]
struct Handshake {
    ready: bool,
    port: u16,
    token: String,
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(SidecarState(Mutex::new(None)))
        .setup(|app| {
            let mut sidecar_cmd = app
                .shell()
                .sidecar("subforge-cli")?
                .args(["sidecar", "--port", "0"])
                .env("SUBFORGE_DESKTOP_MODE", "1");

            if let Ok(res_dir) = app.path().resource_dir() {
                sidecar_cmd = sidecar_cmd.env("SUBFORGE_RESOURCE_DIR", res_dir.to_string_lossy().to_string());
            }

            let (mut rx, child) = sidecar_cmd.spawn()?;
            if let Ok(mut guard) = app.state::<SidecarState>().0.lock() {
                *guard = Some(child);
            }

            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut stderr_log = String::new();
                while let Some(event) = rx.recv().await {
                    match event {
                        CommandEvent::Stdout(line_bytes) => {
                            let line = String::from_utf8_lossy(&line_bytes);
                            if let Ok(hs) = serde_json::from_str::<Handshake>(line.trim()) {
                                if hs.ready {
                                    let api_base = format!("http://127.0.0.1:{}", hs.port);
                                    let init_js = format!(
                                        "window.__SUBFORGE_API_BASE__ = {}; window.__SUBFORGE_TOKEN__ = {};",
                                        serde_json::to_string(&api_base).unwrap_or_default(),
                                        serde_json::to_string(&hs.token).unwrap_or_default(),
                                    );
                                    let _ = WebviewWindowBuilder::new(
                                        &app_handle,
                                        "main",
                                        WebviewUrl::App("index.html".into()),
                                    )
                                    .title("SubForge Studio v0.0.1")
                                    .inner_size(1200.0, 820.0)
                                    .min_inner_size(900.0, 620.0)
                                    .initialization_script(&init_js)
                                    .build();
                                    break;
                                }
                            }
                        }
                        CommandEvent::Stderr(err_bytes) => {
                            stderr_log.push_str(&String::from_utf8_lossy(&err_bytes));
                        }
                        CommandEvent::Terminated(payload) => {
                            let err_msg = format!(
                                "SubForge backend exited before startup (code={:?}).\n{}",
                                payload.code, stderr_log
                            );
                            let init_js = format!(
                                "window.addEventListener('DOMContentLoaded', () => {{ document.body.innerHTML = '<pre style=\"padding:24px;color:#ef4444;white-space:pre-wrap;font-family:monospace;\">' + {} + '</pre>'; }});",
                                serde_json::to_string(&err_msg).unwrap_or_default()
                            );
                            let _ = WebviewWindowBuilder::new(
                                &app_handle,
                                "main",
                                WebviewUrl::App("index.html".into()),
                            )
                            .title("SubForge Studio — Startup Error")
                            .inner_size(860.0, 520.0)
                            .initialization_script(&init_js)
                            .build();
                            break;
                        }
                        _ => {}
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building SubForge desktop application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Ok(mut guard) = app_handle.state::<SidecarState>().0.lock() {
                if let Some(child) = guard.take() {
                    let _ = child.kill();
                }
            }
        }
    });
}
