use std::ffi::c_void;
use std::mem::zeroed;
use std::sync::atomic::{AtomicPtr, Ordering};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HMODULE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{CreateFontW, CreateSolidBrush, SetBkColor, SetTextColor, FW_BOLD, FW_NORMAL, HDC, HFONT};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Controls::EM_LIMITTEXT;
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::capture;
use crate::config::{self, AgentConfig};
use crate::constants::{COLOR_BG, COLOR_SURFACE, COLOR_TEXT_WHITE};
use crate::dpi::{self, scale};
use crate::http;
use crate::protocol::{ErrorBody, PairRequest, PairResponse};
use crate::service;

const ID_URL_EDIT: usize = 4001;
const ID_CODE_EDIT: usize = 4002;
const ID_BTN_INSTALL: usize = 4003;
const ID_BTN_UNINSTALL: usize = 4004;

static URL_HWND: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static CODE_HWND: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static BG_BRUSH: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static EDIT_BRUSH: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn get_window_text(hwnd: HWND) -> String {
    let mut buf = [0u16; 512];
    let len = GetWindowTextW(hwnd, &mut buf);
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize]).trim().to_string()
}

pub fn run_setup_dialog() {
    unsafe {
        let _ = windows::Win32::UI::HiDpi::SetProcessDpiAwareness(
            windows::Win32::UI::HiDpi::PROCESS_PER_MONITOR_DPI_AWARE,
        );
        dpi::init_dpi();

        let hinstance: HMODULE = GetModuleHandleW(None).expect("module handle");
        let bg = CreateSolidBrush(COLORREF(COLOR_BG));
        let eb = CreateSolidBrush(COLORREF(COLOR_SURFACE));
        BG_BRUSH.store(bg.0, Ordering::SeqCst);
        EDIT_BRUSH.store(eb.0, Ordering::SeqCst);

        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(setup_proc),
            hInstance: hinstance.into(),
            hbrBackground: bg,
            lpszClassName: w!("AVAuditSetupDialogClass"),
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            ..zeroed()
        };
        let _ = RegisterClassW(&wc);

        let installed = service::is_service_installed();
        let w = scale(460);
        let h = scale(if installed { 340 } else { 295 });
        let sx = GetSystemMetrics(SM_CXSCREEN);
        let sy = GetSystemMetrics(SM_CYSCREEN);

        let hwnd = CreateWindowExW(
            Default::default(),
            w!("AVAuditSetupDialogClass"),
            w!("AV Audit Agent Setup"),
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_VISIBLE,
            (sx - w) / 2,
            (sy - h) / 2,
            w,
            h,
            None,
            None,
            hinstance,
            None,
        )
        .expect("create setup dialog");

        let font_title = CreateFontW(
            -scale(19), 0, 0, 0, FW_BOLD.0 as i32, 0, 0, 0, 0, 0, 0, 0, 0, w!("Segoe UI"),
        );
        let font_ui = CreateFontW(
            -scale(14), 0, 0, 0, FW_NORMAL.0 as i32, 0, 0, 0, 0, 0, 0, 0, 0, w!("Segoe UI"),
        );
        let font_mono = CreateFontW(
            -scale(16), 0, 0, 0, FW_BOLD.0 as i32, 0, 0, 0, 0, 0, 0, 0, 0, w!("Consolas"),
        );

        let add_label = |text: &str, x: i32, y: i32, lw: i32, lh: i32, font: HFONT| {
            let tw = to_wide(text);
            let lbl = CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                PCWSTR(tw.as_ptr()),
                WS_CHILD | WS_VISIBLE,
                scale(x),
                scale(y),
                scale(lw),
                scale(lh),
                hwnd,
                None,
                hinstance,
                None,
            )
            .unwrap();
            let _ = SendMessageW(lbl, WM_SETFONT, WPARAM(font.0 as usize), LPARAM(1));
        };

        add_label("AV Audit Windows Agent", 24, 20, 400, 28, font_title);

        let existing_cfg = config::load_config();
        let default_url = config::read_adjacent_server_txt()
            .or_else(|| existing_cfg.as_ref().map(|c| c.server_url.clone()))
            .unwrap_or_default();

        let status_line = if installed {
            if service::is_service_running() {
                "Status: Running — enter a new code to re-pair"
            } else {
                "Status: Installed (stopped)"
            }
        } else {
            "Enter your AV Audit server URL and 4-digit pairing code."
        };
        add_label(status_line, 24, 52, 400, 22, font_ui);

        add_label("Server URL", 24, 86, 200, 20, font_ui);
        let url_w = to_wide(&default_url);
        let edit_url = CreateWindowExW(
            WINDOW_EX_STYLE(WS_EX_CLIENTEDGE.0),
            w!("EDIT"),
            PCWSTR(url_w.as_ptr()),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL as u32),
            scale(24),
            scale(108),
            scale(396),
            scale(32),
            hwnd,
            HMENU(ID_URL_EDIT as *mut c_void),
            hinstance,
            None,
        )
        .unwrap();
        let _ = SendMessageW(edit_url, WM_SETFONT, WPARAM(font_ui.0 as usize), LPARAM(1));
        URL_HWND.store(edit_url.0, Ordering::SeqCst);

        add_label("4-Digit Pairing Code", 24, 150, 220, 20, font_ui);
        let edit_code = CreateWindowExW(
            WINDOW_EX_STYLE(WS_EX_CLIENTEDGE.0),
            w!("EDIT"),
            w!(""),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(ES_NUMBER as u32 | ES_CENTER as u32),
            scale(24),
            scale(172),
            scale(150),
            scale(34),
            hwnd,
            HMENU(ID_CODE_EDIT as *mut c_void),
            hinstance,
            None,
        )
        .unwrap();
        let _ = SendMessageW(edit_code, WM_SETFONT, WPARAM(font_mono.0 as usize), LPARAM(1));
        let _ = SendMessageW(edit_code, EM_LIMITTEXT, WPARAM(4), LPARAM(0));
        CODE_HWND.store(edit_code.0, Ordering::SeqCst);

        let btn_install = CreateWindowExW(
            Default::default(),
            w!("BUTTON"),
            w!("Pair & Install"),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(BS_DEFPUSHBUTTON as u32),
            scale(190),
            scale(172),
            scale(230),
            scale(34),
            hwnd,
            HMENU(ID_BTN_INSTALL as *mut c_void),
            hinstance,
            None,
        )
        .unwrap();
        let _ = SendMessageW(btn_install, WM_SETFONT, WPARAM(font_ui.0 as usize), LPARAM(1));

        if installed {
            let btn_un = CreateWindowExW(
                Default::default(),
                w!("BUTTON"),
                w!("Uninstall Agent"),
                WS_CHILD | WS_VISIBLE | WS_TABSTOP,
                scale(24),
                scale(232),
                scale(150),
                scale(32),
                hwnd,
                HMENU(ID_BTN_UNINSTALL as *mut c_void),
                hinstance,
                None,
            )
            .unwrap();
            let _ = SendMessageW(btn_un, WM_SETFONT, WPARAM(font_ui.0 as usize), LPARAM(1));
        }

        let _ = SetFocus(if default_url.is_empty() { edit_url } else { edit_code });

        let mut msg: MSG = zeroed();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            if !IsDialogMessageW(hwnd, &msg).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }
}

unsafe extern "system" fn setup_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_CTLCOLORSTATIC => {
            let hdc = HDC(wparam.0 as *mut c_void);
            SetBkColor(hdc, COLORREF(COLOR_BG));
            SetTextColor(hdc, COLORREF(COLOR_TEXT_WHITE));
            LRESULT(BG_BRUSH.load(Ordering::SeqCst) as isize)
        }
        WM_CTLCOLOREDIT => {
            let hdc = HDC(wparam.0 as *mut c_void);
            SetBkColor(hdc, COLORREF(COLOR_SURFACE));
            SetTextColor(hdc, COLORREF(COLOR_TEXT_WHITE));
            LRESULT(EDIT_BRUSH.load(Ordering::SeqCst) as isize)
        }
        WM_COMMAND => {
            let id = wparam.0 & 0xffff;
            if id == ID_BTN_INSTALL {
                let url = get_window_text(HWND(URL_HWND.load(Ordering::SeqCst)))
                    .trim_end_matches('/')
                    .to_string();
                let code = get_window_text(HWND(CODE_HWND.load(Ordering::SeqCst)));

                if url.is_empty() || (!url.starts_with("http://") && !url.starts_with("https://")) {
                    service::show_msg(
                        "Please enter a valid AV Audit URL starting with http:// or https://",
                        "Invalid URL",
                        true,
                    );
                    return LRESULT(0);
                }
                if code.len() != 4 || !code.chars().all(|c| c.is_ascii_digit()) {
                    service::show_msg(
                        "Please enter the 4-digit pairing code shown in AV Audit.",
                        "Invalid Code",
                        true,
                    );
                    return LRESULT(0);
                }

                let req = PairRequest {
                    code,
                    hostname: capture::get_hostname(),
                };
                let body = serde_json::to_string(&req).unwrap_or_default();
                match http::post_json(&url, "/api/computers/agent/pair", &body, &[], 10000) {
                    Ok(res) if res.status == 200 => match serde_json::from_str::<PairResponse>(&res.body) {
                        Ok(pair) => {
                            let cfg = AgentConfig {
                                server_url: url,
                                computer_id: pair.computer_id,
                                agent_token: pair.agent_token,
                                name: pair.name,
                            };
                            service::install_from_args(cfg, false);
                            PostQuitMessage(0);
                        }
                        Err(_) => {
                            service::show_msg("Unexpected response from server.", "Pair Error", true);
                        }
                    },
                    Ok(res) => {
                        let msg = serde_json::from_str::<ErrorBody>(&res.body)
                            .ok()
                            .map(|b| b.message)
                            .filter(|m| !m.is_empty())
                            .unwrap_or_else(|| format!("Server returned HTTP {}", res.status));
                        service::show_msg(&msg, "Pairing Failed", true);
                    }
                    Err(e) => {
                        service::show_msg(&format!("Could not reach AV Audit:\n{}", e), "Connection Error", true);
                    }
                }
                return LRESULT(0);
            } else if id == ID_BTN_UNINSTALL {
                service::run_uninstall(false, false, false);
                PostQuitMessage(0);
                return LRESULT(0);
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}
