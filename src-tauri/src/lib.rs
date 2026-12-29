#[cfg(any(not(debug_assertions), test))]
use std::io::{Read, Write};
#[cfg(not(debug_assertions))]
use std::net::TcpListener;
#[cfg(any(not(debug_assertions), test))]
use std::net::TcpStream;
#[cfg(all(not(debug_assertions), target_os = "windows"))]
use std::os::windows::io::AsRawHandle;
#[cfg(all(not(debug_assertions), target_os = "windows"))]
use std::os::windows::process::CommandExt;
#[cfg(any(not(debug_assertions), test))]
use std::path::Path;
#[cfg(any(not(debug_assertions), test))]
use std::path::PathBuf;
use std::process::Child;
#[cfg(any(not(debug_assertions), test))]
use std::process::{Command, Stdio};
use std::sync::Mutex;
#[cfg(any(not(debug_assertions), test))]
use std::time::Duration;
#[cfg(not(debug_assertions))]
use std::time::Instant;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

#[cfg(all(any(not(debug_assertions), test), target_os = "windows"))]
mod win_job {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::ptr::null_mut;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    pub(crate) struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    extern "system" {
        fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            info_class: u32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        #[cfg(not(debug_assertions))]
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    pub struct KillOnCloseJob(*mut c_void);

    // SAFETY: Win32 HANDLEs can be sent across threads and closed from any thread.
    unsafe impl Send for KillOnCloseJob {}

    impl KillOnCloseJob {
        pub fn create() -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(null_mut(), null_mut());
                if job.is_null() {
                    return None;
                }
                let mut info: JobObjectExtendedLimitInformation = zeroed();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const c_void,
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }

        #[cfg(not(debug_assertions))]
        pub fn assign(&self, process_handle: *mut c_void) -> bool {
            unsafe { AssignProcessToJobObject(self.0, process_handle) != 0 }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = null_mut();
            }
        }
    }
}

struct ManagedBackend {
    child: Child,
    port_file: Option<std::path::PathBuf>,
    #[cfg(all(not(debug_assertions), target_os = "windows"))]
    _job: Option<win_job::KillOnCloseJob>,
}

struct BackendProcess(Mutex<Option<ManagedBackend>>);

#[cfg(any(not(debug_assertions), test))]
fn probe_rubric_desk(port: u16) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
    let req = format!(
        "GET /api/desktop/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut response = Vec::new();
    if stream.take(4096).read_to_end(&mut response).is_err() {
        return false;
    }
    let text = String::from_utf8_lossy(&response);
    let Some((headers, body)) = text.split_once("\r\n\r\n") else {
        return false;
    };
    headers
        .lines()
        .next()
        .is_some_and(|line| line.starts_with("HTTP/1.1 200 "))
        && serde_json::from_str::<serde_json::Value>(body)
            .is_ok_and(|value| value["engine"] == "rubric-desk" && value["desktopManaged"] == true)
}

#[cfg(any(not(debug_assertions), test))]
fn find_existing_backend_port(port_file: &Path) -> Option<u16> {
    if let Ok(raw) = std::fs::read_to_string(port_file) {
        if let Ok(port) = raw.trim().parse::<u16>() {
            if port > 0 && probe_rubric_desk(port) {
                return Some(port);
            }
        }
    }
    // A development server on the default port belongs to a different database.
    // Reuse only a recorded, explicitly desktop-managed backend.
    None
}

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
        if probe_rubric_desk(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    false
}

#[cfg(not(debug_assertions))]
struct SpawnLockGuard(PathBuf);

#[cfg(not(debug_assertions))]
impl Drop for SpawnLockGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(not(debug_assertions))]
fn acquire_spawn_lock(lock_path: &Path) -> Option<SpawnLockGuard> {
    if let Some(parent) = lock_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(lock_path)
            .is_ok()
        {
            return Some(SpawnLockGuard(lock_path.to_path_buf()));
        }
        if let Ok(meta) = std::fs::metadata(lock_path) {
            if let Ok(modified) = meta.modified() {
                if modified.elapsed().unwrap_or_default() > Duration::from_secs(20) {
                    let _ = std::fs::remove_file(lock_path);
                    continue;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    None
}

fn shutdown_backend(mut backend: ManagedBackend) {
    // Closing stdin signals Node (RUBRIC_DESK_PARENT_STDIN=1) to flush SQLite and exit cleanly.
    drop(backend.child.stdin.take());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut exited = false;
    while std::time::Instant::now() < deadline {
        if let Ok(Some(_)) = backend.child.try_wait() {
            exited = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
    if !exited {
        let _ = backend.child.kill();
        let _ = backend.child.wait();
    }
    if let Some(port_file) = backend.port_file {
        let _ = std::fs::remove_file(port_file);
    }
}

// Remote content needs an explicit application-command ACL. Grant only the
// specific commands to this window's configured dev origin or the verified managed
// backend's actual loopback port; a different localhost site gets no permission.
fn trusted_desktop_capability(url: &tauri::Url, local: bool) -> String {
    serde_json::json!({
        "identifier": "trusted-workbench",
        "description": "Select a folder or open the project repository in the trusted RubricDesk window",
        "local": local,
        "remote": { "urls": [format!("{}/*", url.origin().ascii_serialization())] },
        "windows": ["main"],
        "permissions": ["allow-pick-local-folder", "allow-open-repository"]
    })
    .to_string()
}

#[tauri::command]
async fn pick_local_folder(app: tauri::AppHandle) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .blocking_pick_folder()
            .and_then(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
    })
    .await
    .ok()
    .flatten()
}

// Fixed destination only: do not expose the plugin's arbitrary URL/path opener to
// the renderer. The native command is scoped to the trusted workbench origin.
const REPOSITORY_URL: &str = "https://github.com/rockbenben/rubric-desk";

#[tauri::command]
fn open_repository() -> Result<(), String> {
    tauri_plugin_opener::open_url(REPOSITORY_URL, None::<&str>).map_err(|error| error.to_string())
}

// A release is self-contained. Never use an unrelated working directory or a
// developer's globally installed Node if installation resources are absent.
#[cfg(any(not(debug_assertions), test))]
fn bundled_runtime(resource_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    if !resource_dir.is_absolute() {
        return None;
    }
    let runtime = resource_dir.join("runtime");
    let node = runtime.join(if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    });
    if !node.is_file()
        || !runtime.join("dist-server/server/index.js").is_file()
        || !runtime.join("dist/index.html").is_file()
        || !runtime.join("package.json").is_file()
    {
        return None;
    }
    Some((runtime, node))
}

#[cfg(any(not(debug_assertions), test))]
fn backend_command(runtime: &Path, node: &Path, db_path: &Path, port: u16) -> Command {
    let mut cmd = Command::new(node);
    cmd.arg(runtime.join("dist-server/server/index.js"))
        .current_dir(runtime)
        .stdin(Stdio::piped())
        // The bundled Node must not preload a user's unrelated developer modules.
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env("PORT", port.to_string())
        .env("RUBRIC_DESK_DB_PATH", db_path)
        .env("RUBRIC_DESK_DIST_DIR", runtime.join("dist"))
        .env("RUBRIC_DESK_PARENT_STDIN", "1");
    cmd
}

#[cfg(not(debug_assertions))]
fn startup_error(app: &tauri::App, explanation: &str) {
    let handle = app.handle().clone();
    // Startup happens on the main thread. Use the asynchronous native dialog,
    // not a blocking dialog or a panic that leaves users without an explanation.
    app.dialog()
        .message(explanation)
        .title("RubricDesk")
        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
        .show(move |_| handle.exit(1));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(BackendProcess(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![pick_local_folder, open_repository])
        .setup(|app| {
            #[cfg(debug_assertions)]
            if let Some(url) = app.config().build.dev_url.as_ref() {
                app.add_capability(trusted_desktop_capability(url, true))?;
            }
            #[cfg(not(debug_assertions))]
            {
                let Some((runtime_dir, node_bin)) = app
                    .path()
                    .resource_dir()
                    .ok()
                    .and_then(|p| bundled_runtime(&p))
                else {
                    startup_error(app, "Application runtime is missing or incomplete. Reinstall RubricDesk from its installer. Your saved data is not removed.");
                    return Ok(());
                };

                // Do not fall back into a shared installation/resource folder
                // when the per-user data directory is unavailable.
                let Ok(data_dir) = app.path().app_data_dir() else {
                    startup_error(app, "Cannot find the RubricDesk user data folder. Check your Windows profile and try again.");
                    return Ok(());
                };
                if std::fs::create_dir_all(&data_dir).is_err() {
                    startup_error(app, "Cannot open the RubricDesk user data folder. Check folder permissions and try again.");
                    return Ok(());
                }
                let db_path = data_dir.join("materialdesk.sqlite");
                let port_file = data_dir.join("backend-port.txt");
                let lock_file = data_dir.join("backend.lock");

                let _spawn_guard = acquire_spawn_lock(&lock_file);
                let target_port = if let Some(existing_port) = find_existing_backend_port(&port_file)
                {
                    Some(existing_port)
                } else {
                    let port = pick_free_port();
                    let mut cmd = backend_command(&runtime_dir, &node_bin, &db_path, port);

                    #[cfg(target_os = "windows")]
                    cmd.creation_flags(0x08000000);

                    if let Ok(child) = cmd.spawn() {
                        #[cfg(target_os = "windows")]
                        let job = {
                            let j = win_job::KillOnCloseJob::create();
                            if let Some(ref handle) = j {
                                let _ = handle.assign(child.as_raw_handle());
                            }
                            j
                        };

                        let ready = wait_for_server(port, Duration::from_secs(15));
                        if ready {
                            let _ = std::fs::write(&port_file, port.to_string());
                        }
                        let state = app.state::<BackendProcess>();
                        if let Ok(mut guard) = state.0.lock() {
                            *guard = Some(ManagedBackend {
                                child,
                                port_file: Some(port_file.clone()),
                                #[cfg(target_os = "windows")]
                                _job: job,
                            });
                        }
                        if ready {
                            Some(port)
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                };

                if let Some(port) = target_port {
                    if let Some(window) = app.get_webview_window("main") {
                        if let Ok(url) =
                            format!("http://127.0.0.1:{port}").parse::<tauri::Url>()
                        {
                            app.add_capability(trusted_desktop_capability(&url, false))?;
                            let _ = window.navigate(url);
                        }
                    }
                } else {
                    startup_error(app, "The bundled local service could not start. Close other RubricDesk windows, then try opening the app again.");
                }
            }
            let _ = app;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building RubricDesk desktop app")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let backend = {
                    let state = app_handle.state::<BackendProcess>();
                    state.0.lock().ok().and_then(|mut guard| guard.take())
                };
                if let Some(backend) = backend {
                    shutdown_backend(backend);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn release_runtime_uses_only_packaged_paths_and_clean_node_environment() {
        let root = std::env::temp_dir().join(format!(
            "rd-runtime-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let runtime = root.join("runtime");
        let node = runtime.join(if cfg!(target_os = "windows") {
            "node.exe"
        } else {
            "node"
        });
        let entry = runtime.join("dist-server/server/index.js");
        let index = runtime.join("dist/index.html");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::create_dir_all(index.parent().unwrap()).unwrap();
        std::fs::write(&entry, "").unwrap();
        std::fs::write(&index, "").unwrap();
        std::fs::write(runtime.join("package.json"), "{}").unwrap();

        assert!(
            bundled_runtime(Path::new(".")).is_none(),
            "relative resource paths must not be accepted"
        );
        assert!(
            bundled_runtime(&root).is_none(),
            "a missing Node binary cannot fall back to PATH"
        );
        std::fs::write(&node, "").unwrap();
        let (resolved_runtime, resolved_node) = bundled_runtime(&root).expect("complete bundle");
        assert_eq!(resolved_runtime, runtime);
        assert_eq!(resolved_node, node);
        let db = root.join("isolated data/fixture.sqlite");
        let cmd = backend_command(&resolved_runtime, &resolved_node, &db, 49152);
        assert_eq!(cmd.get_program(), node.as_os_str());
        assert_eq!(cmd.get_current_dir(), Some(runtime.as_path()));
        assert_eq!(cmd.get_args().collect::<Vec<_>>(), vec![entry.as_os_str()]);
        let envs: std::collections::HashMap<_, _> = cmd.get_envs().collect();
        for name in ["NODE_OPTIONS", "NODE_PATH"] {
            assert_eq!(envs.get(std::ffi::OsStr::new(name)), Some(&None));
        }
        assert_eq!(
            envs.get(std::ffi::OsStr::new("RUBRIC_DESK_DB_PATH")),
            Some(&Some(db.as_os_str()))
        );
        std::fs::remove_file(&entry).unwrap();
        assert!(
            bundled_runtime(&root).is_none(),
            "a missing server entry cannot fall back to CWD"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn workbench_commands_are_explicit_and_limited_to_trusted_origin() {
        let manifest: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("OUT_DIR"),
            "/acl-manifests.json"
        )))
        .unwrap();
        let permission = &manifest["__app-acl__"]["permissions"]["allow-pick-local-folder"];
        assert_eq!(
            permission["commands"]["allow"],
            serde_json::json!(["pick_local_folder"])
        );
        let repository_permission =
            &manifest["__app-acl__"]["permissions"]["allow-open-repository"];
        assert_eq!(
            repository_permission["commands"]["allow"],
            serde_json::json!(["open_repository"])
        );
        assert_eq!(REPOSITORY_URL, "https://github.com/rockbenben/rubric-desk");

        let defaults: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert!(defaults.get("remote").is_none());
        assert_eq!(defaults["permissions"], serde_json::json!(["core:default"]));

        let url = tauri::Url::parse("http://127.0.0.1:49152/workspace").unwrap();
        let cap: serde_json::Value =
            serde_json::from_str(&trusted_desktop_capability(&url, false)).unwrap();
        assert_eq!(
            cap["remote"]["urls"],
            serde_json::json!(["http://127.0.0.1:49152/*"])
        );
        assert_eq!(cap["local"], false);
        assert_eq!(cap["windows"], serde_json::json!(["main"]));
        assert_eq!(
            cap["permissions"],
            serde_json::json!(["allow-pick-local-folder", "allow-open-repository"])
        );

        let dev_url = tauri::Url::parse("http://localhost:5173/").unwrap();
        let dev: serde_json::Value =
            serde_json::from_str(&trusted_desktop_capability(&dev_url, true)).unwrap();
        assert_eq!(
            dev["remote"]["urls"],
            serde_json::json!(["http://localhost:5173/*"])
        );
        assert_eq!(dev["local"], true);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_job_object_layout_and_creation_succeeds() {
        #[cfg(target_arch = "x86_64")]
        assert_eq!(
            std::mem::size_of::<win_job::JobObjectExtendedLimitInformation>(),
            144
        );
        let job = win_job::KillOnCloseJob::create();
        assert!(
            job.is_some(),
            "CreateJobObjectW + SetInformationJobObject failed"
        );
    }

    #[test]
    fn probe_rubric_desk_detects_matching_health_endpoint() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 256];
                let _ = stream.read(&mut req);
                let body = r#"{"ok":true,"engine":"rubric-desk","desktopManaged":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                // HTTP headers and body may arrive in separate TCP reads.
                let boundary = resp.find("\r\n\r\n").unwrap() + 4;
                stream.write_all(&resp.as_bytes()[..boundary]).unwrap();
                std::thread::sleep(Duration::from_millis(30));
                stream.write_all(&resp.as_bytes()[boundary..]).unwrap();
            }
        });
        assert!(probe_rubric_desk(port));
        let _ = handle.join();
    }

    #[test]
    fn probe_rejects_a_development_server_even_with_matching_engine() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req = [0u8; 256];
            let n = stream.read(&mut req).unwrap();
            assert!(String::from_utf8_lossy(&req[..n]).contains("/api/desktop/health"));
            let body = r#"{"ok":true,"engine":"rubric-desk"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });
        assert!(!probe_rubric_desk(port));
        let _ = handle.join();
    }

    #[test]
    fn find_existing_backend_port_reads_live_port_file() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let port_file = std::env::temp_dir().join(format!("rd-port-test-{port}.txt"));
        std::fs::write(&port_file, port.to_string()).unwrap();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 256];
                let _ = stream.read(&mut req);
                let body = r#"{"ok":true,"engine":"rubric-desk","desktopManaged":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        assert_eq!(find_existing_backend_port(&port_file), Some(port));
        let _ = std::fs::remove_file(&port_file);
        let _ = handle.join();
    }
}
