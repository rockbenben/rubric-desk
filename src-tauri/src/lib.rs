#[cfg(any(not(debug_assertions), test))]
use std::io::{Read, Write};
#[cfg(any(not(debug_assertions), test))]
use std::net::TcpStream;
#[cfg(not(debug_assertions))]
use std::net::TcpListener;
#[cfg(all(not(debug_assertions), target_os = "windows"))]
use std::os::windows::io::AsRawHandle;
#[cfg(all(not(debug_assertions), target_os = "windows"))]
use std::os::windows::process::CommandExt;
#[cfg(any(not(debug_assertions), test))]
use std::path::Path;
#[cfg(not(debug_assertions))]
use std::path::PathBuf;
use std::process::Child;
#[cfg(not(debug_assertions))]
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
fn probe_decision_desk(port: u16) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 512];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let text = String::from_utf8_lossy(&buf[..n]);
            text.contains("200 OK") && text.contains("decision-desk")
        }
        _ => false,
    }
}

#[cfg(any(not(debug_assertions), test))]
fn find_existing_backend_port(port_file: &Path) -> Option<u16> {
    if let Ok(raw) = std::fs::read_to_string(port_file) {
        if let Ok(port) = raw.trim().parse::<u16>() {
            if port > 0 && probe_decision_desk(port) {
                return Some(port);
            }
        }
    }
    if probe_decision_desk(3052) {
        return Some(3052);
    }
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
        if probe_decision_desk(port) {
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
    // Closing stdin signals Node (DECISION_DESK_PARENT_STDIN=1) to flush SQLite and exit cleanly.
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

                let data_dir = app
                    .path()
                    .app_data_dir()
                    .unwrap_or_else(|_| runtime_dir.join("data"));
                let _ = std::fs::create_dir_all(&data_dir);
                let db_path = data_dir.join("materialdesk.sqlite");
                let port_file = data_dir.join("backend-port.txt");
                let lock_file = data_dir.join("backend.lock");

                let _spawn_guard = acquire_spawn_lock(&lock_file);
                let target_port = if let Some(existing_port) = find_existing_backend_port(&port_file)
                {
                    Some(existing_port)
                } else {
                    let port = pick_free_port();
                    let mut cmd = Command::new(&node_bin);
                    cmd.arg(runtime_dir.join("dist-server").join("server").join("index.js"))
                        .current_dir(&runtime_dir)
                        .stdin(Stdio::piped())
                        .env("PORT", port.to_string())
                        .env("DECISION_DESK_DB_PATH", &db_path)
                        .env("DECISION_DESK_DIST_DIR", runtime_dir.join("dist"))
                        .env("DECISION_DESK_PARENT_STDIN", "1");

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
                            let _ = window.navigate(url);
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

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_job_object_layout_and_creation_succeeds() {
        #[cfg(target_arch = "x86_64")]
        assert_eq!(
            std::mem::size_of::<win_job::JobObjectExtendedLimitInformation>(),
            144
        );
        let job = win_job::KillOnCloseJob::create();
        assert!(job.is_some(), "CreateJobObjectW + SetInformationJobObject failed");
    }

    #[test]
    fn probe_decision_desk_detects_matching_health_endpoint() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 256];
                let _ = stream.read(&mut req);
                let body = r#"{"ok":true,"engine":"decision-desk"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        assert!(probe_decision_desk(port));
        let _ = handle.join();
    }

    #[test]
    fn find_existing_backend_port_reads_live_port_file() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let port_file = std::env::temp_dir().join(format!("dd-port-test-{port}.txt"));
        std::fs::write(&port_file, port.to_string()).unwrap();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 256];
                let _ = stream.read(&mut req);
                let body = r#"{"ok":true,"engine":"decision-desk"}"#;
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
