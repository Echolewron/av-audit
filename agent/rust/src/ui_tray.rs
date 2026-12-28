use std::ffi::c_void;
use std::mem::zeroed;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HWND, LPARAM, LRESULT, POINT, WPARAM,
};
use windows::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY,
    NOTIFYICONDATAW,
};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::capture;
use crate::config;
use crate::constants::{
    HEARTBEAT_INTERVAL_SECS, IDM_SETUP, IDM_STATUS, IDM_UNINSTALL, UI_MAIN_CLASS, UI_MUTEX_NAME,
    WM_APP_SHUTDOWN_STATE, WM_APP_TRAY_STATUS, WM_TRAYICON,
};
use crate::dpi;
use crate::http;
use crate::protocol::{HeartbeatRequest, HeartbeatResponse, PreviewRequest};
use crate::service;
use crate::ui_popup;

static UI_STOPPING: AtomicBool = AtomicBool::new(false);
static TASKBAR_CREATED_MSG: AtomicU32 = AtomicU32::new(0);
static SHUTDOWN_ACTIVE: AtomicBool = AtomicBool::new(false);
static SHUTDOWN_REMAINING: AtomicI32 = AtomicI32::new(0);
static SHUTDOWN_TOTAL: AtomicI32 = AtomicI32::new(60);
static SHUTDOWN_WHO: Mutex<String> = Mutex::new(String::new());
static TRAY_TEXT: Mutex<String> = Mutex::new(String::new());
static mut NOTIFY_ICON: Option<NOTIFYICONDATAW> = None;

const TIMER_UI_TICK: usize = 1;

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn run_ui_agent() {
    unsafe {
        let _ = windows::Win32::UI::HiDpi::SetProcessDpiAwareness(
            windows::Win32::UI::HiDpi::PROCESS_PER_MONITOR_DPI_AWARE,
        );
        dpi::init_dpi();

        let mutex_name = to_wide(UI_MUTEX_NAME);
        let h_mutex = CreateMutexW(None, true, PCWSTR(mutex_name.as_ptr())).ok();
        if GetLastError() == ERROR_ALREADY_EXISTS {
            if let Some(m) = h_mutex {
                let _ = CloseHandle(m);
            }
            return;
        }

        let hinstance = GetModuleHandleW(None).expect("module handle");
        let class_w = to_wide(UI_MAIN_CLASS);
        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(main_wnd_proc),
            hInstance: hinstance.into(),
            lpszClassName: PCWSTR(class_w.as_ptr()),
            ..zeroed()
        };
        let _ = RegisterClassW(&wc);

        ui_popup::register_class(hinstance);

        let hwnd = CreateWindowExW(
            Default::default(),
            PCWSTR(class_w.as_ptr()),
            w!("AV Audit Agent"),
            WS_POPUP,
            0, 0, 0, 0,
            None, None, hinstance, None,
        )
        .expect("create ui main window");

        ui_popup::create_window(hinstance);
        ui_popup::set_cancel_callback(|| {
            SHUTDOWN_ACTIVE.store(false, Ordering::SeqCst);
            service::signal_cancel_event();
            std::thread::spawn(|| {
                if let Some(cfg) = config::load_config() {
                    let headers = [
                        ("x-computer-id", cfg.computer_id.as_str()),
                        ("x-agent-token", cfg.agent_token.as_str()),
                    ];
                    let _ = http::post_json(
                        &cfg.server_url,
                        "/api/computers/agent/cancel-shutdown",
                        "{}",
                        &headers,
                        5000,
                    );
                }
            });
        });

        let tb_msg = RegisterWindowMessageW(w!("TaskbarCreated"));
        TASKBAR_CREATED_MSG.store(tb_msg, Ordering::SeqCst);
        if tb_msg != 0 {
            let _ = ChangeWindowMessageFilterEx(hwnd, tb_msg, MSGFLT_ALLOW, None);
        }

        *TRAY_TEXT.lock().unwrap() = "AV Audit Agent — Connecting...".to_string();
        add_tray_icon(hwnd);
        let _ = SetTimer(hwnd, TIMER_UI_TICK, 500, None);

        let hwnd_raw = hwnd.0 as isize;
        std::thread::spawn(move || {
            heartbeat_loop(hwnd_raw);
        });

        let mut msg: MSG = zeroed();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        UI_STOPPING.store(true, Ordering::SeqCst);
        remove_tray_icon();
        if let Some(m) = h_mutex {
            let _ = CloseHandle(m);
        }
    }
}

fn heartbeat_loop(hwnd_raw: isize) {
    let mut last_preview = Instant::now() - Duration::from_secs(60);
    let mut local_deadline: Option<Instant> = None;

    while !UI_STOPPING.load(Ordering::SeqCst) {
        if let Some(cfg) = config::load_config() {
            let locked = capture::is_desktop_locked();
            let idle = capture::get_idle_seconds();
            let active_win = if locked {
                String::new()
            } else {
                capture::get_active_window_title()
            };
            let state = if locked {
                "locked"
            } else if idle.map(|s| s >= 300).unwrap_or(false) {
                "idle"
            } else {
                "active"
            };

            let req = HeartbeatRequest {
                session_role: "user".to_string(),
                desktop_state: state.to_string(),
                idle_seconds: idle,
                active_window: active_win,
                username: capture::get_current_username(),
                hostname: capture::get_hostname(),
                agent_version: "1.1.0".to_string(),
                shutdown_ack_id: None,
            };

            if let Ok(json) = serde_json::to_string(&req) {
                let headers = [
                    ("x-computer-id", cfg.computer_id.as_str()),
                    ("x-agent-token", cfg.agent_token.as_str()),
                ];
                match http::post_json(&cfg.server_url, "/api/computers/agent/heartbeat", &json, &headers, 5000) {
                    Ok(res) if res.status == 410 => {
                        UI_STOPPING.store(true, Ordering::SeqCst);
                        post_msg(hwnd_raw, WM_CLOSE);
                        return;
                    }
                    Ok(res) if res.status == 200 => {
                        set_tray_status(hwnd_raw, "AV Audit Agent — Online");
                        if let Ok(hb) = serde_json::from_str::<HeartbeatResponse>(&res.body) {
                            for cmd in hb.commands {
                                if cmd.kind == "shutdown" {
                                    let secs = cmd.countdown_seconds.unwrap_or(60).max(5);
                                    let who = cmd.requested_by.unwrap_or_else(|| "an operator".to_string());
                                    SHUTDOWN_TOTAL.store(secs, Ordering::SeqCst);
                                    SHUTDOWN_REMAINING.store(secs, Ordering::SeqCst);
                                    *SHUTDOWN_WHO.lock().unwrap() = who;
                                    SHUTDOWN_ACTIVE.store(true, Ordering::SeqCst);
                                    local_deadline = Some(Instant::now() + Duration::from_secs(secs as u64));
                                    post_msg(hwnd_raw, WM_APP_SHUTDOWN_STATE);
                                } else if cmd.kind == "cancel_shutdown" {
                                    SHUTDOWN_ACTIVE.store(false, Ordering::SeqCst);
                                    local_deadline = None;
                                    post_msg(hwnd_raw, WM_APP_SHUTDOWN_STATE);
                                }
                            }

                            // Keep synced even if --ui launched mid-countdown
                            if hb.shutdown_active && local_deadline.is_none() {
                                let rem = hb.shutdown_remaining_seconds.max(1);
                                SHUTDOWN_TOTAL.store(60.max(rem), Ordering::SeqCst);
                                SHUTDOWN_REMAINING.store(rem, Ordering::SeqCst);
                                *SHUTDOWN_WHO.lock().unwrap() = hb.shutdown_requested_by;
                                SHUTDOWN_ACTIVE.store(true, Ordering::SeqCst);
                                local_deadline = Some(Instant::now() + Duration::from_secs(rem as u64));
                                post_msg(hwnd_raw, WM_APP_SHUTDOWN_STATE);
                            } else if !hb.shutdown_active && local_deadline.is_some() {
                                SHUTDOWN_ACTIVE.store(false, Ordering::SeqCst);
                                local_deadline = None;
                                post_msg(hwnd_raw, WM_APP_SHUTDOWN_STATE);
                            }

                            // On-demand 5s preview upload (never when locked!)
                            let interval = hb.preview_interval_seconds.max(3);
                            if hb.want_preview && !locked && last_preview.elapsed() >= Duration::from_secs(interval) {
                                last_preview = Instant::now();
                                if let Some(data_url) = capture::capture_thumbnail_data_url() {
                                    if let Ok(pjson) = serde_json::to_string(&PreviewRequest { data_url }) {
                                        let _ = http::post_json(
                                            &cfg.server_url,
                                            "/api/computers/agent/preview",
                                            &pjson,
                                            &headers,
                                            6000,
                                        );
                                    }
                                }
                            }
                        }
                    }
                    _ => {
                        set_tray_status(hwnd_raw, "AV Audit Agent — Reconnecting...");
                    }
                }
            }
        } else {
            set_tray_status(hwnd_raw, "AV Audit Agent — Not paired");
        }

        // Smooth 0.5s local countdown tick between heartbeats
        let wait_end = Instant::now() + Duration::from_secs(HEARTBEAT_INTERVAL_SECS);
        while Instant::now() < wait_end && !UI_STOPPING.load(Ordering::SeqCst) {
            if let Some(deadline) = local_deadline {
                if !SHUTDOWN_ACTIVE.load(Ordering::SeqCst) {
                    local_deadline = None;
                } else {
                    let rem = deadline.saturating_duration_since(Instant::now()).as_secs() as i32;
                    let prev = SHUTDOWN_REMAINING.swap(rem, Ordering::SeqCst);
                    if prev != rem {
                        post_msg(hwnd_raw, WM_APP_SHUTDOWN_STATE);
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    }
}

fn post_msg(hwnd_raw: isize, msg: u32) {
    unsafe {
        let _ = PostMessageW(HWND(hwnd_raw as *mut c_void), msg, WPARAM(0), LPARAM(0));
    }
}

fn set_tray_status(hwnd_raw: isize, text: &str) {
    let mut g = TRAY_TEXT.lock().unwrap();
    if *g != text {
        *g = text.to_string();
        drop(g);
        post_msg(hwnd_raw, WM_APP_TRAY_STATUS);
    }
}

unsafe fn create_mint_tray_icon() -> HICON {
    // 16x16 flat rounded dark icon with AV Audit mint square core
    let mut pixels = [0u32; 16 * 16];
    for y in 0..16 {
        for x in 0..16 {
            let border = x == 0 || x == 15 || y == 0 || y == 15;
            let corner = (x < 2 || x > 13) && (y < 2 || y > 13);
            if corner {
                pixels[y * 16 + x] = 0x00000000;
            } else if border {
                pixels[y * 16 + x] = 0xFF30363D;
            } else if x >= 4 && x <= 11 && y >= 4 && y <= 11 {
                pixels[y * 16 + x] = 0xFF18EDB3;
            } else {
                pixels[y * 16 + x] = 0xFF0D1117;
            }
        }
    }
    let color_bm = CreateBitmap(16, 16, 1, 32, Some(pixels.as_ptr() as *const c_void));
    let mask_bytes = [0u8; 16 * 2];
    let mask_bm = CreateBitmap(16, 16, 1, 1, Some(mask_bytes.as_ptr() as *const c_void));
    let ii = ICONINFO {
        fIcon: true.into(),
        xHotspot: 0,
        yHotspot: 0,
        hbmMask: mask_bm,
        hbmColor: color_bm,
    };
    let icon = CreateIconIndirect(&ii).unwrap_or_default();
    let _ = DeleteObject(color_bm);
    let _ = DeleteObject(mask_bm);
    icon
}

unsafe fn add_tray_icon(hwnd: HWND) {
    let mut nid: NOTIFYICONDATAW = zeroed();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    nid.uCallbackMessage = WM_TRAYICON;
    nid.hIcon = create_mint_tray_icon();
    write_tip(&mut nid, &TRAY_TEXT.lock().unwrap());
    let _ = Shell_NotifyIconW(NIM_ADD, &nid);
    NOTIFY_ICON = Some(nid);
}

unsafe fn update_tray_tip() {
    if let Some(ref mut nid) = NOTIFY_ICON {
        write_tip(nid, &TRAY_TEXT.lock().unwrap());
        let _ = Shell_NotifyIconW(NIM_MODIFY, nid);
    }
}

unsafe fn remove_tray_icon() {
    if let Some(ref nid) = NOTIFY_ICON {
        let _ = Shell_NotifyIconW(NIM_DELETE, nid);
    }
    NOTIFY_ICON = None;
}

fn write_tip(nid: &mut NOTIFYICONDATAW, text: &str) {
    let utf16: Vec<u16> = text.encode_utf16().take(127).collect();
    nid.szTip.fill(0);
    for (i, c) in utf16.iter().enumerate() {
        nid.szTip[i] = *c;
    }
}

unsafe extern "system" fn main_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let tb = TASKBAR_CREATED_MSG.load(Ordering::SeqCst);
    if tb != 0 && msg == tb {
        add_tray_icon(hwnd);
        return LRESULT(0);
    }

    match msg {
        WM_APP_SHUTDOWN_STATE => {
            if SHUTDOWN_ACTIVE.load(Ordering::SeqCst) {
                let who = SHUTDOWN_WHO.lock().unwrap().clone();
                ui_popup::show_or_update(
                    &who,
                    SHUTDOWN_REMAINING.load(Ordering::SeqCst),
                    SHUTDOWN_TOTAL.load(Ordering::SeqCst),
                );
            } else {
                ui_popup::hide();
            }
            LRESULT(0)
        }
        WM_APP_TRAY_STATUS => {
            update_tray_tip();
            LRESULT(0)
        }
        WM_TIMER if wparam.0 == TIMER_UI_TICK => {
            // Only keep popup synced via WM_APP_SHUTDOWN_STATE; skip redundant timer repaints
            if !SHUTDOWN_ACTIVE.load(Ordering::SeqCst) {
                ui_popup::hide();
            }
            LRESULT(0)
        }
        WM_TRAYICON => {
            if lparam.0 as u32 == WM_RBUTTONUP || lparam.0 as u32 == WM_CONTEXTMENU {
                let menu = CreatePopupMenu().unwrap();
                let status_text = to_wide(&TRAY_TEXT.lock().unwrap());
                let _ = AppendMenuW(menu, MF_STRING | MF_GRAYED, IDM_STATUS, PCWSTR(status_text.as_ptr()));
                let _ = AppendMenuW(menu, MF_SEPARATOR, 0, None);
                let _ = AppendMenuW(menu, MF_STRING, IDM_SETUP, w!("Setup / Re-pair..."));
                let _ = AppendMenuW(menu, MF_STRING, IDM_UNINSTALL, w!("Uninstall Agent"));

                let mut pt: POINT = zeroed();
                let _ = GetCursorPos(&mut pt);
                let _ = SetForegroundWindow(hwnd);
                let _ = TrackPopupMenu(menu, TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, None);
                let _ = DestroyMenu(menu);
            }
            LRESULT(0)
        }
        WM_COMMAND => {
            let id = wparam.0 & 0xffff;
            if id == IDM_SETUP {
                if let Ok(exe) = std::env::current_exe() {
                    let _ = std::process::Command::new(exe).spawn();
                }
            } else if id == IDM_UNINSTALL {
                if let Ok(exe) = std::env::current_exe() {
                    let _ = std::process::Command::new(exe).arg("--uninstall").spawn();
                }
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}
