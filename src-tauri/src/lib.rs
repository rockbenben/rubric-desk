#[cfg(not(debug_assertions))]
use std::net::{TcpListener, TcpStream};
#[cfg(all(not(debug_assertions), target_os = "windows"))]
use std::os::windows::process::CommandExt;
#[cfg(not(debug_assertions))]
use std::path::PathBuf;
#[cfg(not(debug_assertions))]
use std::process::Command;
use std::process::Child;
use std::sync::Mutex;
#[cfg(not(debug_assertions))]
use std::time::{Duration, Instant};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

struct BackendProcess(Mutex<Option<Child>>);

#[cfg(not(debug_assertions))]
fn pick_free_port() -> u16 {
    if let Ok(listener) = TcpListener::bind("127.0.0.1:3052") {
        return listener.local_addr().map(|a| a.port()).unwrap_or(3052);
    }
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(3052)
}

#[cfg(not(debug_assertions))]
fn wait_for_server(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[tauri::command]
fn pick_local_folder(app: tauri::AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(BackendProcess(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![pick_local_folder])
        .setup(|app| {
            #[cfg(not(debug_assertions))]
            {
                let runtime_dir = app
                    .path()
                    .resource_dir()
                    .ok()
                    .map(|p| p.join("runtime"))
                    .filter(|p| p.join("dist-server").join("server").join("index.js").exists())
                    .or_else(|| std::env::current_dir().ok())
                    .unwrap_or_else(|| PathBuf::from("."));

                let node_name = if cfg!(target_os = "windows") {
                    "node.exe"
                } else {
                    "node"
                };
                let bundled_node = runtime_dir.join(node_name);
                let node_bin: PathBuf = if bundled_node.exists() {
                    bundled_node
                } else {
                    PathBuf::from("node")
                };

                let db_path = app
                    .path()
                    .app_data_dir()
                    .map(|d| d.join("materialdesk.sqlite"))
                    .unwrap_or_else(|_| runtime_dir.join("data").join("materialdesk.sqlite"));

                let port = pick_free_port();
                let mut cmd = Command::new(&node_bin);
                cmd.arg(runtime_dir.join("dist-server").join("server").join("index.js"))
                    .current_dir(&runtime_dir)
                    .env("PORT", port.to_string())
                    .env("DECISION_DESK_DB_PATH", &db_path)
                    .env("DECISION_DESK_DIST_DIR", runtime_dir.join("dist"));

                #[cfg(target_os = "windows")]
                cmd.creation_flags(0x08000000);

                if let Ok(child) = cmd.spawn() {
                    let state = app.state::<BackendProcess>();
                    if let Ok(mut guard) = state.0.lock() {
                        *guard = Some(child);
                    }
                    if wait_for_server(port, Duration::from_secs(15)) {
                        if let Some(window) = app.get_webview_window("main") {
                            if let Ok(url) =
                                format!("http://127.0.0.1:{port}").parse::<tauri::Url>()
                            {
                                let _ = window.navigate(url);
                            }
                        }
                    }
                }
            }
            let _ = app;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building DecisionDesk desktop app")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<BackendProcess>();
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                };
            }
        });
}
