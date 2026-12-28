use std::ffi::c_void;
use std::mem::zeroed;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_SERVICE_ALREADY_RUNNING, ERROR_SERVICE_MARKED_FOR_DELETE,
    HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW, SDDL_REVISION_1,
    SE_FILE_OBJECT,
};
use windows::Win32::Security::{
    AdjustTokenPrivileges, DuplicateTokenEx, GetSecurityDescriptorDacl,
    LookupPrivilegeValueW, SecurityImpersonation, TokenPrimary, ACL,
    LUID_AND_ATTRIBUTES, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, SE_PRIVILEGE_ENABLED,
    TOKEN_ADJUST_PRIVILEGES, TOKEN_ALL_ACCESS, TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows::Win32::System::RemoteDesktop::{
    WTSActive, WTSEnumerateSessionsW, WTSFreeMemory, WTSQueryUserToken, WTS_CURRENT_SERVER_HANDLE,
    WTS_SESSION_INFOW,
};
use windows::Win32::System::Services::*;
use windows::Win32::System::Shutdown::{
    InitiateSystemShutdownExW, SHTDN_REASON_MAJOR_APPLICATION, SHTDN_REASON_MINOR_OTHER,
};
use windows::Win32::System::Threading::{
    CreateEventW, CreateProcessAsUserW, GetCurrentProcess, OpenEventW, OpenProcessToken,
    ResetEvent, SetEvent, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW,
    EVENT_MODIFY_STATE, PROCESS_INFORMATION, STARTUPINFOW,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, MessageBoxW, PostMessageW, MB_ICONERROR, MB_ICONINFORMATION, MB_OK, SW_SHOWNORMAL,
    WM_CLOSE,
};

use crate::capture;
use crate::config::{self, AgentConfig};
use crate::constants::{
    CANCEL_EVENT_NAME, EXE_NAME, HEARTBEAT_INTERVAL_SECS, INSTALL_DIR_NAME, SERVICE_DESCRIPTION,
    SERVICE_DISPLAY_NAME, SERVICE_NAME, UI_MAIN_CLASS,
};
use crate::http;
use crate::protocol::{HeartbeatRequest, HeartbeatResponse};

static SVC_STATUS_HANDLE: OnceLock<isize> = OnceLock::new();
static SERVICE_STOPPING: AtomicBool = AtomicBool::new(false);

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn installed_exe_path() -> PathBuf {
    let base = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
    base.join(INSTALL_DIR_NAME).join(EXE_NAME)
}

pub fn is_service_installed() -> bool {
    unsafe {
        let Ok(scm) = OpenSCManagerW(None, None, SC_MANAGER_CONNECT) else {
            return false;
        };
        let name_w = to_wide(SERVICE_NAME);
        let svc = OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_QUERY_STATUS);
        let exists = svc.is_ok();
        if let Ok(h) = svc {
            let _ = CloseServiceHandle(h);
        }
        let _ = CloseServiceHandle(scm);
        exists
    }
}

pub fn is_service_running() -> bool {
    unsafe {
        let Ok(scm) = OpenSCManagerW(None, None, SC_MANAGER_CONNECT) else {
            return false;
        };
        let name_w = to_wide(SERVICE_NAME);
        let Ok(svc) = OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_QUERY_STATUS) else {
            let _ = CloseServiceHandle(scm);
            return false;
        };
        let mut status = SERVICE_STATUS::default();
        let ok =
            QueryServiceStatus(svc, &mut status).is_ok() && status.dwCurrentState == SERVICE_RUNNING;
        let _ = CloseServiceHandle(svc);
        let _ = CloseServiceHandle(scm);
        ok
    }
}

pub fn has_admin_access() -> bool {
    unsafe {
        if let Ok(scm) = OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS) {
            let _ = CloseServiceHandle(scm);
            return true;
        }
        false
    }
}

pub fn elevate_self(args: &str) -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let verb = to_wide("runas");
    let exe_w = to_wide(&exe.to_string_lossy());
    let args_w = to_wide(args);
    unsafe {
        let h = ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(exe_w.as_ptr()),
            PCWSTR(args_w.as_ptr()),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
        (h.0 as isize) > 32
    }
}

pub fn show_msg(body: &str, title: &str, is_error: bool) {
    let b = to_wide(body);
    let t = to_wide(title);
    let flags = MB_OK | if is_error { MB_ICONERROR } else { MB_ICONINFORMATION };
    unsafe {
        let _ = MessageBoxW(None, PCWSTR(b.as_ptr()), PCWSTR(t.as_ptr()), flags);
    }
}

/// Signals the global cancel event so the Windows Service aborts any pending shutdown immediately.
pub fn signal_cancel_event() {
    unsafe {
        let name_w = to_wide(CANCEL_EVENT_NAME);
        if let Ok(ev) = OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(name_w.as_ptr())) {
            let _ = SetEvent(ev);
            let _ = CloseHandle(ev);
        }
    }
}

fn create_cancel_event() -> Option<HANDLE> {
    unsafe {
        let sddl = to_wide("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x00100002;;;AU)");
        let mut sd = PSECURITY_DESCRIPTOR::default();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .is_err()
        {
            return None;
        }
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: false.into(),
        };
        let name_w = to_wide(CANCEL_EVENT_NAME);
        let ev = CreateEventW(Some(&sa), true, false, PCWSTR(name_w.as_ptr())).ok();
        let _ = windows::Win32::Foundation::LocalFree(windows::Win32::Foundation::HLOCAL(sd.0));
        ev
    }
}

fn set_path_readable_by_users(path: &Path) {
    unsafe {
        // SYSTEM & Admins full control; Authenticated Users read-only
        let sddl = to_wide("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;AU)");
        let mut sd = PSECURITY_DESCRIPTOR::default();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .is_ok()
        {
            let mut present = false.into();
            let mut dacl: *mut ACL = std::ptr::null_mut();
            let mut defaulted = false.into();
            if GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted).is_ok() {
                let mut path_w = to_wide(&path.to_string_lossy());
                let _ = SetNamedSecurityInfoW(
                    PWSTR(path_w.as_mut_ptr()),
                    SE_FILE_OBJECT,
                    windows::Win32::Security::DACL_SECURITY_INFORMATION
                        | windows::Win32::Security::PROTECTED_DACL_SECURITY_INFORMATION,
                    None,
                    None,
                    Some(dacl),
                    None,
                );
            }
            let _ = windows::Win32::Foundation::LocalFree(windows::Win32::Foundation::HLOCAL(sd.0));
        }
    }
}

pub fn install_from_args(cfg: AgentConfig, silent: bool) {
    if !has_admin_access() {
        let arg_str = format!(
            "--install --server \"{}\" --id \"{}\" --token \"{}\" --name \"{}\"{}",
            cfg.server_url.replace('"', ""),
            cfg.computer_id.replace('"', ""),
            cfg.agent_token.replace('"', ""),
            cfg.name.replace('"', ""),
            if silent { " --silent" } else { "" }
        );
        if !elevate_self(&arg_str) && !silent {
            show_msg(
                "Administrator permission is required to install the AV Audit Agent service.",
                "AV Audit Agent",
                true,
            );
        }
        return;
    }

    match install_internal(&cfg) {
        Ok(()) => {
            config::log_line("install", "Service installed and started successfully");
            if !silent {
                let name = if cfg.name.is_empty() { "this PC" } else { &cfg.name };
                show_msg(
                    &format!(
                        "AV Audit Agent is installed and running!\n\nPaired as: {}\nServer: {}\n\nYou can close this window.",
                        name, cfg.server_url
                    ),
                    "AV Audit Agent Installed",
                    false,
                );
            }
        }
        Err(e) => {
            config::log_line("install", &format!("ERROR: {}", e));
            if !silent {
                show_msg(&format!("Installation failed:\n{}", e), "Install Error", true);
            }
        }
    }
}

fn install_internal(cfg: &AgentConfig) -> Result<(), String> {
    // Remove legacy PowerShell scheduled tasks if present
    let _ = std::process::Command::new("schtasks")
        .args(["/Delete", "/TN", "AVAuditAgent-System", "/F"])
        .output();
    let _ = std::process::Command::new("schtasks")
        .args(["/Delete", "/TN", "AVAuditAgent-User", "/F"])
        .output();

    // Stop existing service if running
    stop_service_if_running();

    // Save config.json with secure ACLs (readable by Users so --ui can read it!)
    config::save_config(cfg)?;
    set_path_readable_by_users(&config::data_dir());

    // Copy executable to %ProgramFiles%\AVAuditAgent\AVAuditAgent.exe
    let dst_exe = installed_exe_path();
    let dst_dir = dst_exe.parent().ok_or("Invalid install dir")?;
    std::fs::create_dir_all(dst_dir)
        .map_err(|e| format!("Failed to create {}: {}", dst_dir.display(), e))?;

    let src_exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {}", e))?;
    if !src_exe
        .to_string_lossy()
        .eq_ignore_ascii_case(&dst_exe.to_string_lossy())
    {
        let mut last_err = None;
        for _ in 0..10 {
            match std::fs::copy(&src_exe, &dst_exe) {
                Ok(_) => {
                    last_err = None;
                    break;
                }
                Err(e) => {
                    last_err = Some(e);
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
        }
        if let Some(e) = last_err {
            return Err(format!("Failed to copy exe to {}: {}", dst_exe.display(), e));
        }
    }

    // Register / update Windows Service
    unsafe {
        let scm = OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS)
            .map_err(|e| format!("OpenSCManagerW failed: {}", e))?;
        let name_w = to_wide(SERVICE_NAME);
        let display_w = to_wide(SERVICE_DISPLAY_NAME);
        let cmd_w = to_wide(&format!("\"{}\" --service", dst_exe.display()));

        let svc = match OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_ALL_ACCESS) {
            Ok(existing) => {
                ChangeServiceConfigW(
                    existing,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_AUTO_START,
                    SERVICE_ERROR_NORMAL,
                    PCWSTR(cmd_w.as_ptr()),
                    PCWSTR::null(),
                    None,
                    PCWSTR::null(),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    PCWSTR(display_w.as_ptr()),
                )
                .map_err(|e| format!("ChangeServiceConfigW failed: {}", e))?;
                existing
            }
            Err(_) => CreateServiceW(
                scm,
                PCWSTR(name_w.as_ptr()),
                PCWSTR(display_w.as_ptr()),
                SERVICE_ALL_ACCESS,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_AUTO_START,
                SERVICE_ERROR_NORMAL,
                PCWSTR(cmd_w.as_ptr()),
                PCWSTR::null(),
                None,
                PCWSTR::null(),
                PCWSTR::null(),
                PCWSTR::null(),
            )
            .map_err(|e| format!("CreateServiceW failed: {}", e))?,
        };

        let mut desc_w = to_wide(SERVICE_DESCRIPTION);
        let desc = SERVICE_DESCRIPTIONW {
            lpDescription: PWSTR(desc_w.as_mut_ptr()),
        };
        let _ = ChangeServiceConfig2W(
            svc,
            SERVICE_CONFIG_DESCRIPTION,
            Some(&desc as *const _ as *const c_void),
        );

        // Start service immediately
        if let Err(e) = StartServiceW(svc, None) {
            if e.code() != ERROR_SERVICE_ALREADY_RUNNING.into() {
                let _ = CloseServiceHandle(svc);
                let _ = CloseServiceHandle(scm);
                return Err(format!("StartServiceW failed: {}", e));
            }
        }

        let _ = CloseServiceHandle(svc);
        let _ = CloseServiceHandle(scm);
    }

    Ok(())
}

fn notify_server_uninstall() {
    if let Some(cfg) = config::load_config() {
        let headers = [
            ("x-computer-id", cfg.computer_id.as_str()),
            ("x-agent-token", cfg.agent_token.as_str()),
        ];
        let _ = http::post_json(
            &cfg.server_url,
            "/api/computers/agent/uninstall",
            "{}",
            &headers,
            4000,
        );
    }
}

/// Copies the running exe to %TEMP% and launches silent self-uninstall (used when server removes the PC).
pub fn trigger_self_uninstall() {
    let Ok(src) = std::env::current_exe() else {
        return;
    };
    let tmp = std::env::temp_dir().join(format!("AVAuditAgent_uninst_{}.exe", std::process::id()));
    if std::fs::copy(&src, &tmp).is_err() {
        return;
    }
    let _ = std::process::Command::new(&tmp)
        .args(["--uninstall", "--silent", "--skip-server-notify", "--self-delete"])
        .spawn();
}

pub fn run_uninstall(silent: bool, skip_server_notify: bool, self_delete: bool) {
    if !has_admin_access() {
        let mut args = String::from("--uninstall");
        if silent { args.push_str(" --silent"); }
        if skip_server_notify { args.push_str(" --skip-server-notify"); }
        if self_delete { args.push_str(" --self-delete"); }
        if !elevate_self(&args) && !silent {
            show_msg("Administrator permission is required to uninstall.", "AV Audit Agent", true);
        }
        return;
    }

    match uninstall_internal(skip_server_notify) {
        Ok(()) => {
            if self_delete {
                if let Ok(exe) = std::env::current_exe() {
                    let mut p = to_wide(&exe.to_string_lossy());
                    unsafe {
                        let _ = windows::Win32::Storage::FileSystem::MoveFileExW(
                            PCWSTR(p.as_mut_ptr()),
                            PCWSTR::null(),
                            windows::Win32::Storage::FileSystem::MOVEFILE_DELAY_UNTIL_REBOOT,
                        );
                    }
                }
            }
            if !silent {
                show_msg("AV Audit Agent has been stopped and removed.", "Uninstalled", false);
            }
        }
        Err(e) => {
            if !silent {
                show_msg(&format!("Uninstall failed:\n{}", e), "Uninstall Error", true);
            }
        }
    }
}

pub fn uninstall_internal(skip_server_notify: bool) -> Result<(), String> {
    if !skip_server_notify {
        notify_server_uninstall();
    }
    stop_service_if_running();
    unsafe {
        let scm = OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS)
            .map_err(|e| format!("OpenSCManagerW failed: {}", e))?;
        let name_w = to_wide(SERVICE_NAME);
        if let Ok(svc) = OpenServiceW(scm, PCWSTR(name_w.as_ptr()), SERVICE_ALL_ACCESS) {
            let res = DeleteService(svc);
            let _ = CloseServiceHandle(svc);
            if let Err(e) = res {
                if e.code() != ERROR_SERVICE_MARKED_FOR_DELETE.into() {
                    let _ = CloseServiceHandle(scm);
                    return Err(format!("DeleteService failed: {}", e));
                }
            }
        }
        let _ = CloseServiceHandle(scm);
    }

    close_ui_window();
    let exe = installed_exe_path();
    for _ in 0..10 {
        if !exe.exists() {
            break;
        }
        if std::fs::remove_file(&exe).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    if let Some(dir) = exe.parent() {
        let _ = std::fs::remove_dir(dir);
    }
    let _ = std::fs::remove_dir_all(config::data_dir());
    Ok(())
}

fn close_ui_window() {
    unsafe {
        let cls = to_wide(UI_MAIN_CLASS);
        if let Ok(hwnd) = FindWindowW(PCWSTR(cls.as_ptr()), None) {
            if !hwnd.0.is_null() {
                let _ = PostMessageW(
                    hwnd,
                    WM_CLOSE,
                    windows::Win32::Foundation::WPARAM(0),
                    windows::Win32::Foundation::LPARAM(0),
                );
            }
        }
    }
}

fn stop_service_if_running() {
    unsafe {
        if let Ok(scm) = OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS) {
            let name_w = to_wide(SERVICE_NAME);
            if let Ok(svc) = OpenServiceW(
                scm,
                PCWSTR(name_w.as_ptr()),
                SERVICE_STOP | SERVICE_QUERY_STATUS,
            ) {
                let mut status = SERVICE_STATUS::default();
                let _ = ControlService(svc, SERVICE_CONTROL_STOP, &mut status);
                for _ in 0..30 {
                    if QueryServiceStatus(svc, &mut status).is_err()
                        || status.dwCurrentState == SERVICE_STOPPED
                    {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                let _ = CloseServiceHandle(svc);
            }
            let _ = CloseServiceHandle(scm);
        }
    }
    close_ui_window();
}

// =========================================================================
// WINDOWS SERVICE ENTRYPOINT (--service)
// =========================================================================
pub fn run_windows_service() {
    let mut name_w = to_wide(SERVICE_NAME);
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name_w.as_mut_ptr()),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR::null(),
            lpServiceProc: None,
        },
    ];
    unsafe {
        let _ = StartServiceCtrlDispatcherW(table.as_ptr());
    }
}

fn report_status(state: SERVICE_STATUS_CURRENT_STATE, controls: u32, wait_hint: u32) {
    if let Some(&raw) = SVC_STATUS_HANDLE.get() {
        let status = SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: controls,
            dwWin32ExitCode: 0,
            dwServiceSpecificExitCode: 0,
            dwCheckPoint: 0,
            dwWaitHint: wait_hint,
        };
        unsafe {
            let _ = SetServiceStatus(SERVICE_STATUS_HANDLE(raw as *mut c_void), &status);
        }
    }
}

fn notify_server_shutdown_error(msg: &str) {
    if let Some(cfg) = config::load_config() {
        let headers = [
            ("x-computer-id", cfg.computer_id.as_str()),
            ("x-agent-token", cfg.agent_token.as_str()),
        ];
        let body = serde_json::json!({ "error": msg }).to_string();
        let _ = http::post_json(
            &cfg.server_url,
            "/api/computers/agent/shutdown-error",
            &body,
            &headers,
            3000,
        );
    }
}

fn notify_server_shutting_down() {
    if let Some(cfg) = config::load_config() {
        let headers = [
            ("x-computer-id", cfg.computer_id.as_str()),
            ("x-agent-token", cfg.agent_token.as_str()),
        ];
        let _ = http::post_json(
            &cfg.server_url,
            "/api/computers/agent/shutting-down",
            "{}",
            &headers,
            1500,
        );
    }
}

unsafe extern "system" fn service_ctrl_handler(control: u32) {
    match control {
        SERVICE_CONTROL_SHUTDOWN => {
            SERVICE_STOPPING.store(true, Ordering::SeqCst);
            report_status(SERVICE_STOP_PENDING, 0, 5000);
            std::thread::spawn(notify_server_shutting_down);
        }
        SERVICE_CONTROL_STOP => {
            SERVICE_STOPPING.store(true, Ordering::SeqCst);
            report_status(SERVICE_STOP_PENDING, 0, 5000);
        }
        SERVICE_CONTROL_INTERROGATE => {}
        _ => {}
    }
}

unsafe extern "system" fn service_main(_argc: u32, _argv: *mut PWSTR) {
    let name_w = to_wide(SERVICE_NAME);
    let Ok(handle) = RegisterServiceCtrlHandlerW(PCWSTR(name_w.as_ptr()), Some(service_ctrl_handler))
    else {
        return;
    };
    let _ = SVC_STATUS_HANDLE.set(handle.0 as isize);
    SERVICE_STOPPING.store(false, Ordering::SeqCst);

    report_status(SERVICE_START_PENDING, 0, 3000);
    report_status(
        SERVICE_RUNNING,
        SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN,
        0,
    );

    config::log_line("service", "AV Audit Agent service started");
    let cancel_ev = create_cancel_event();
    let mut ui_proc: Option<(u32, isize)> = None;
    let mut shutdown_deadline: Option<Instant> = None;
    let mut shutdown_fired = false;
    let mut shutdown_fired_at: Option<Instant> = None;
    let mut shutdown_fallback_used = false;
    let mut current_shutdown_id: Option<String> = None;
    let mut last_hb = Instant::now() - Duration::from_secs(10);

    while !SERVICE_STOPPING.load(Ordering::SeqCst) {
        // 1. Keep --ui running in the active logged-in desktop session
        ensure_ui_in_active_session(&mut ui_proc);

        // 2. Check instant local cancel event (from --ui Cancel Shutdown button)
        if let Some(ev) = cancel_ev {
            if WaitForSingleObject(ev, 0) == WAIT_OBJECT_0 {
                if shutdown_deadline.is_some() || shutdown_fired {
                    config::log_line("service", "Shutdown canceled via local popup event");
                    shutdown_deadline = None;
                    shutdown_fired = false;
                    shutdown_fired_at = None;
                    shutdown_fallback_used = false;
                    current_shutdown_id = None;
                }
                let _ = ResetEvent(ev);
            }
        }

        // 3. Fire graceful OS shutdown when countdown hits zero
        if let Some(deadline) = shutdown_deadline {
            if Instant::now() >= deadline {
                config::log_line("service", "Countdown expired — executing graceful OS shutdown");
                shutdown_deadline = None;
                shutdown_fired = true;
                shutdown_fired_at = Some(Instant::now());
                shutdown_fallback_used = false;
                notify_server_shutting_down();
                if let Err(err) = execute_graceful_shutdown() {
                    config::log_line("service", &format!("Primary shutdown failed: {} — running shutdown.exe fallback", err));
                    shutdown_fallback_used = true;
                    if let Err(ferr) = execute_fallback_shutdown() {
                        let combined = format!("{} | fallback: {}", err, ferr);
                        config::log_line("service", &format!("Fallback shutdown failed: {}", combined));
                        notify_server_shutdown_error(&combined);
                    }
                }
            }
        }

        // 3b. If Windows is STILL running 12s after InitiateSystemShutdownExW, force via shutdown.exe
        if shutdown_fired && !shutdown_fallback_used {
            if let Some(t) = shutdown_fired_at {
                if t.elapsed() >= Duration::from_secs(12) {
                    shutdown_fallback_used = true;
                    config::log_line("service", "Still alive 12s after InitiateSystemShutdownExW — running shutdown.exe /s /f /t 0");
                    if let Err(ferr) = execute_fallback_shutdown() {
                        config::log_line("service", &format!("Fallback shutdown failed: {}", ferr));
                        notify_server_shutdown_error(&format!("Fallback failed: {}", ferr));
                    }
                }
            }
        }

        // 4. Send SYSTEM heartbeat every 3s (reports Not Logged In when no user session exists)
        if last_hb.elapsed() >= Duration::from_secs(HEARTBEAT_INTERVAL_SECS) {
            last_hb = Instant::now();
            if let Some(cfg) = config::load_config() {
                let req = HeartbeatRequest {
                    session_role: "system".to_string(),
                    desktop_state: "login".to_string(),
                    idle_seconds: None,
                    active_window: String::new(),
                    username: String::new(),
                    hostname: capture::get_hostname(),
                    agent_version: "1.1.0".to_string(),
                    shutdown_ack_id: current_shutdown_id.clone(),
                };
                if let Ok(json) = serde_json::to_string(&req) {
                    let headers = [
                        ("x-computer-id", cfg.computer_id.as_str()),
                        ("x-agent-token", cfg.agent_token.as_str()),
                    ];
                    if let Ok(res) =
                        http::post_json(&cfg.server_url, "/api/computers/agent/heartbeat", &json, &headers, 5000)
                    {
                        if res.status == 410 {
                            config::log_line("service", "Server removed this computer — triggering self-uninstall");
                            trigger_self_uninstall();
                            SERVICE_STOPPING.store(true, Ordering::SeqCst);
                            break;
                        }
                        if res.status == 200 {
                            if let Ok(hb) = serde_json::from_str::<HeartbeatResponse>(&res.body) {
                                if hb.uninstall {
                                    config::log_line("service", "Server requested uninstall — triggering self-uninstall");
                                    trigger_self_uninstall();
                                    SERVICE_STOPPING.store(true, Ordering::SeqCst);
                                    break;
                                }
                                for cmd in hb.commands {
                                    if cmd.kind == "shutdown" {
                                        let incoming_id = cmd.id.clone().or_else(|| {
                                            if hb.shutdown_id.is_empty() { None } else { Some(hb.shutdown_id.clone()) }
                                        });
                                        // Ignore redelivery if we already armed/fired this exact shutdownId
                                        if incoming_id.is_some() && incoming_id == current_shutdown_id {
                                            continue;
                                        }
                                        let secs = cmd.countdown_seconds.unwrap_or(60).max(5) as u64;
                                        current_shutdown_id = incoming_id;
                                        shutdown_deadline = Some(Instant::now() + Duration::from_secs(secs));
                                        shutdown_fired = false;
                                        shutdown_fired_at = None;
                                        shutdown_fallback_used = false;
                                        if let Some(ev) = cancel_ev {
                                            let _ = ResetEvent(ev);
                                        }
                                        config::log_line("service", &format!("Shutdown scheduled in {}s (id={:?})", secs, current_shutdown_id));
                                    } else if cmd.kind == "cancel_shutdown" {
                                        shutdown_deadline = None;
                                        shutdown_fired = false;
                                        shutdown_fired_at = None;
                                        shutdown_fallback_used = false;
                                        current_shutdown_id = None;
                                        config::log_line("service", "Shutdown canceled by server");
                                    }
                                }
                                // Level-triggered fallback: even if a command heartbeat was missed,
                                // sync the shutdown deadline directly from shutdown_active.
                                if hb.shutdown_active && shutdown_deadline.is_none() && !shutdown_fired && hb.shutdown_remaining_seconds > 0 {
                                    let secs = hb.shutdown_remaining_seconds.max(1) as u64;
                                    if !hb.shutdown_id.is_empty() {
                                        current_shutdown_id = Some(hb.shutdown_id.clone());
                                    }
                                    shutdown_deadline = Some(Instant::now() + Duration::from_secs(secs));
                                    if let Some(ev) = cancel_ev {
                                        let _ = ResetEvent(ev);
                                    }
                                    config::log_line("service", &format!("Synced active shutdown from heartbeat ({}s left)", secs));
                                }
                                if !hb.shutdown_active {
                                    if shutdown_deadline.is_some() {
                                        shutdown_deadline = None;
                                        config::log_line("service", "Server reported no active shutdown; aborting");
                                    }
                                    shutdown_fired = false;
                                    shutdown_fired_at = None;
                                    shutdown_fallback_used = false;
                                    current_shutdown_id = None;
                                }
                            }
                        }
                    }
                }
            }
        }

        std::thread::sleep(Duration::from_millis(250));
    }

    if let Some((_, raw_h)) = ui_proc.take() {
        let h = HANDLE(raw_h as *mut c_void);
        let _ = TerminateProcess(h, 0);
        let _ = CloseHandle(h);
    }
    if let Some(ev) = cancel_ev {
        let _ = CloseHandle(ev);
    }

    config::log_line("service", "AV Audit Agent service stopped");
    report_status(SERVICE_STOPPED, 0, 0);
}

unsafe fn find_active_session_id() -> Option<u32> {
    let mut p_info: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
    let mut count: u32 = 0;
    if WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut p_info, &mut count).is_err()
        || p_info.is_null()
    {
        return None;
    }

    let sessions = std::slice::from_raw_parts(p_info, count as usize);
    let active = sessions
        .iter()
        .find(|s| s.SessionId > 0 && s.State == WTSActive)
        .map(|s| s.SessionId);
    WTSFreeMemory(p_info as *mut c_void);
    active
}

unsafe fn ensure_ui_in_active_session(ui_proc: &mut Option<(u32, isize)>) {
    let Some(active_sid) = find_active_session_id() else {
        if let Some((_, raw_h)) = ui_proc.take() {
            let h = HANDLE(raw_h as *mut c_void);
            let _ = CloseHandle(h);
        }
        return;
    };

    if let Some((sid, raw_h)) = *ui_proc {
        let h = HANDLE(raw_h as *mut c_void);
        let alive = WaitForSingleObject(h, 0) == WAIT_TIMEOUT;
        if sid == active_sid && alive {
            return;
        }
        if !alive || sid != active_sid {
            let _ = CloseHandle(h);
            *ui_proc = None;
        }
    }

    // Spawn --ui inside the active user's desktop session
    let mut user_token = HANDLE::default();
    if WTSQueryUserToken(active_sid, &mut user_token).is_err() {
        return;
    }

    let mut dup_token = HANDLE::default();
    let dup_ok = DuplicateTokenEx(
        user_token,
        TOKEN_ALL_ACCESS,
        None,
        SecurityImpersonation,
        TokenPrimary,
        &mut dup_token,
    )
    .is_ok();
    let _ = CloseHandle(user_token);
    if !dup_ok {
        return;
    }

    let exe = installed_exe_path();
    let mut cmd_w = to_wide(&format!("\"{}\" --ui", exe.display()));
    let mut desktop_w = to_wide("winsta0\\default");

    let mut si: STARTUPINFOW = zeroed();
    si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    si.lpDesktop = PWSTR(desktop_w.as_mut_ptr());
    let mut pi: PROCESS_INFORMATION = zeroed();

    let created = CreateProcessAsUserW(
        dup_token,
        PCWSTR::null(),
        PWSTR(cmd_w.as_mut_ptr()),
        None,
        None,
        false,
        CREATE_NO_WINDOW,
        None,
        PCWSTR::null(),
        &si,
        &mut pi,
    );
    let _ = CloseHandle(dup_token);

    if created.is_ok() {
        let _ = CloseHandle(pi.hThread);
        *ui_proc = Some((active_sid, pi.hProcess.0 as isize));
        config::log_line("service", &format!("Launched --ui helper in session {}", active_sid));
    } else {
        config::log_line(
            "service",
            &format!("CreateProcessAsUserW failed err={:?}", GetLastError()),
        );
    }
}

unsafe fn execute_graceful_shutdown() -> Result<(), String> {
    let mut token = HANDLE::default();
    if OpenProcessToken(
        GetCurrentProcess(),
        TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
        &mut token,
    )
    .is_ok()
    {
        let mut luid = windows::Win32::Foundation::LUID::default();
        if LookupPrivilegeValueW(None, w!("SeShutdownPrivilege"), &mut luid).is_ok() {
            let tp = TOKEN_PRIVILEGES {
                PrivilegeCount: 1,
                Privileges: [LUID_AND_ATTRIBUTES {
                    Luid: luid,
                    Attributes: SE_PRIVILEGE_ENABLED,
                }],
            };
            let _ = AdjustTokenPrivileges(token, false, Some(&tp), 0, None, None);
            let adj_err = GetLastError();
            if adj_err.0 != 0 {
                config::log_line("service", &format!("AdjustTokenPrivileges warning err={:?}", adj_err));
            }
        }
        let _ = CloseHandle(token);
    }

    let mut msg_w = to_wide("Remote shutdown initiated by AV Audit.");
    InitiateSystemShutdownExW(
        None,
        PWSTR(msg_w.as_mut_ptr()),
        0,
        true,  // close unresponsive apps cleanly after countdown already gave 1 full minute
        false, // shutdown, do not reboot
        SHTDN_REASON_MAJOR_APPLICATION | SHTDN_REASON_MINOR_OTHER,
    )
    .map_err(|e| format!("InitiateSystemShutdownExW failed: {}", e))?;
    config::log_line("service", "InitiateSystemShutdownExW returned OK");
    Ok(())
}

fn execute_fallback_shutdown() -> Result<(), String> {
    let out = std::process::Command::new("shutdown.exe")
        .args(["/s", "/f", "/t", "0"])
        .output()
        .map_err(|e| format!("spawn shutdown.exe failed: {}", e))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("shutdown.exe exited {:?}: {}", out.status.code(), stderr));
    }
    config::log_line("service", "shutdown.exe /s /f /t 0 returned OK");
    Ok(())
}
