use std::ffi::c_void;
use std::mem::zeroed;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicPtr, Ordering};
use std::sync::Mutex;

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HMODULE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateFontW, CreatePen,
    CreateSolidBrush, DeleteDC, DeleteObject, DrawTextW, EndPaint, FillRect, InvalidateRect,
    RoundRect, SelectObject, SetBkMode, SetTextColor, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE,
    DT_WORDBREAK, FW_BOLD, FW_NORMAL, FW_SEMIBOLD, HDC, PAINTSTRUCT, PS_SOLID, SRCCOPY,
    TRANSPARENT,
};
use windows::Win32::UI::WindowsAndMessaging::*;

use crate::constants::{
    COLOR_ACCENT, COLOR_ACCENT_TEXT, COLOR_BG, COLOR_BORDER, COLOR_SURFACE, COLOR_TEXT_BODY,
    COLOR_TEXT_MUTED, COLOR_TEXT_WHITE, COLOR_TRACK, COLOR_WARNING,
};
use crate::dpi::scale;

static POPUP_HWND: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static REMAINING_SECS: AtomicI32 = AtomicI32::new(60);
static TOTAL_SECS: AtomicI32 = AtomicI32::new(60);
static VISIBLE: AtomicBool = AtomicBool::new(false);
static REQUESTED_BY: Mutex<String> = Mutex::new(String::new());
static CANCEL_CALLBACK: Mutex<Option<Box<dyn Fn() + Send + 'static>>> = Mutex::new(None);

const ID_BTN_CANCEL: usize = 3001;
const WIDTH_BASE: i32 = 420;
const HEIGHT_BASE: i32 = 224;
const MARGIN_BASE: i32 = 24;

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn set_cancel_callback<F: Fn() + Send + 'static>(cb: F) {
    *CANCEL_CALLBACK.lock().unwrap() = Some(Box::new(cb));
}

pub unsafe fn register_class(hinstance: HMODULE) {
    let wc = WNDCLASSW {
        style: CS_HREDRAW | CS_VREDRAW,
        lpfnWndProc: Some(popup_proc),
        hInstance: hinstance.into(),
        lpszClassName: w!("AVAuditShutdownPopupClass"),
        hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
        ..zeroed()
    };
    let _ = RegisterClassW(&wc);
}

pub unsafe fn create_window(hinstance: HMODULE) {
    let (x, y, w, h) = compute_rect();
    let hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        w!("AVAuditShutdownPopupClass"),
        w!("AV Audit — Shutdown Warning"),
        WS_POPUP | WS_CLIPCHILDREN,
        x,
        y,
        w,
        h,
        None,
        None,
        hinstance,
        None,
    )
    .expect("create shutdown popup");

    // Mint owner-drawn flat Cancel Shutdown button
    let btn = CreateWindowExW(
        Default::default(),
        w!("BUTTON"),
        w!("Cancel Shutdown"),
        WS_CHILD | WS_VISIBLE | WINDOW_STYLE(BS_OWNERDRAW as u32),
        scale(18),
        scale(164),
        scale(WIDTH_BASE - 36),
        scale(42),
        hwnd,
        HMENU(ID_BTN_CANCEL as *mut c_void),
        hinstance,
        None,
    );
    let _ = btn;

    POPUP_HWND.store(hwnd.0, Ordering::SeqCst);
}

unsafe fn compute_rect() -> (i32, i32, i32, i32) {
    let mut work: RECT = zeroed();
    if SystemParametersInfoW(
        SPI_GETWORKAREA,
        0,
        Some(&mut work as *mut RECT as *mut c_void),
        SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
    )
    .is_err()
    {
        work.right = GetSystemMetrics(SM_CXSCREEN);
        work.bottom = GetSystemMetrics(SM_CYSCREEN);
    }
    let w = scale(WIDTH_BASE);
    let h = scale(HEIGHT_BASE);
    let m = scale(MARGIN_BASE);
    (work.right - w - m, work.bottom - h - m, w, h)
}

pub unsafe fn show_or_update(requested_by: &str, remaining: i32, total: i32) {
    let hwnd = HWND(POPUP_HWND.load(Ordering::SeqCst));
    if hwnd.0.is_null() {
        return;
    }

    let clamped_rem = remaining.max(0);
    let clamped_total = total.max(1);

    let mut who_guard = REQUESTED_BY.lock().unwrap();
    let who_changed = *who_guard != requested_by;
    if who_changed {
        *who_guard = requested_by.to_string();
    }
    drop(who_guard);

    let prev_rem = REMAINING_SECS.swap(clamped_rem, Ordering::SeqCst);
    let prev_total = TOTAL_SECS.swap(clamped_total, Ordering::SeqCst);
    let was_visible = VISIBLE.swap(true, Ordering::SeqCst);

    if !was_visible {
        let (x, y, w, h) = compute_rect();
        let _ = SetWindowPos(hwnd, HWND_TOPMOST, x, y, w, h, SWP_SHOWWINDOW | SWP_NOACTIVATE);
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = InvalidateRect(hwnd, None, false);
    } else if who_changed || prev_rem != clamped_rem || prev_total != clamped_total {
        // Only repaint once per real state/second change — no redundant redraws or SetWindowPos churn
        let _ = InvalidateRect(hwnd, None, false);
    }
}

pub unsafe fn hide() {
    let hwnd = HWND(POPUP_HWND.load(Ordering::SeqCst));
    if hwnd.0.is_null() {
        return;
    }
    if VISIBLE.swap(false, Ordering::SeqCst) {
        let _ = ShowWindow(hwnd, SW_HIDE);
    }
}

unsafe extern "system" fn popup_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_COMMAND => {
            if (wparam.0 & 0xffff) == ID_BTN_CANCEL {
                hide();
                if let Some(cb) = CANCEL_CALLBACK.lock().unwrap().as_ref() {
                    cb();
                }
                return LRESULT(0);
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        WM_DRAWITEM => {
            let dis = &*(lparam.0 as *const windows::Win32::UI::Controls::DRAWITEMSTRUCT);
            if dis.CtlID == ID_BTN_CANCEL as u32 {
                let hdc = dis.hDC;
                let rc = dis.rcItem;
                let bg = CreateSolidBrush(windows::Win32::Foundation::COLORREF(COLOR_ACCENT));
                let pen = CreatePen(PS_SOLID, 1, windows::Win32::Foundation::COLORREF(COLOR_ACCENT));
                let old_b = SelectObject(hdc, bg);
                let old_p = SelectObject(hdc, pen);
                let _ = RoundRect(hdc, rc.left, rc.top, rc.right, rc.bottom, scale(10), scale(10));
                SelectObject(hdc, old_b);
                SelectObject(hdc, old_p);
                let _ = DeleteObject(bg);
                let _ = DeleteObject(pen);

                SetBkMode(hdc, TRANSPARENT);
                SetTextColor(hdc, windows::Win32::Foundation::COLORREF(COLOR_ACCENT_TEXT));
                let font = CreateFontW(
                    -scale(15), 0, 0, 0, FW_BOLD.0 as i32, 0, 0, 0, 0, 0, 0, 0, 0, w!("Segoe UI"),
                );
                let old_f = SelectObject(hdc, font);
                let mut text = to_wide("Cancel Shutdown");
                let tlen = text.len() - 1;
                let mut tr = rc;
                DrawTextW(
                    hdc,
                    &mut text[..tlen],
                    &mut tr,
                    DT_SINGLELINE | DT_NOPREFIX | windows::Win32::Graphics::Gdi::DT_CENTER | windows::Win32::Graphics::Gdi::DT_VCENTER,
                );
                SelectObject(hdc, old_f);
                let _ = DeleteObject(font);
                return LRESULT(1);
            }
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        WM_ERASEBKGND => LRESULT(1),
        WM_PAINT => {
            let mut ps: PAINTSTRUCT = zeroed();
            let hdc = BeginPaint(hwnd, &mut ps);
            let mut rc: RECT = zeroed();
            let _ = GetClientRect(hwnd, &mut rc);
            let w = rc.right - rc.left;
            let h = rc.bottom - rc.top;
            if w > 0 && h > 0 {
                // Double-buffer into an offscreen bitmap and blit atomically to eliminate flicker
                let mem_dc = CreateCompatibleDC(hdc);
                let mem_bm = CreateCompatibleBitmap(hdc, w, h);
                let old_bm = SelectObject(mem_dc, mem_bm);
                paint_popup(hwnd, mem_dc);
                let _ = BitBlt(hdc, 0, 0, w, h, mem_dc, 0, 0, SRCCOPY);
                SelectObject(mem_dc, old_bm);
                let _ = DeleteObject(mem_bm);
                let _ = DeleteDC(mem_dc);
            }
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

unsafe fn paint_popup(hwnd: HWND, hdc: HDC) {
    let mut rc: RECT = zeroed();
    let _ = GetClientRect(hwnd, &mut rc);

    // Flat dark background + crisp 1px border
    let bg = CreateSolidBrush(windows::Win32::Foundation::COLORREF(COLOR_BG));
    let border_pen = CreatePen(PS_SOLID, 1, windows::Win32::Foundation::COLORREF(COLOR_BORDER));
    FillRect(hdc, &rc, bg);
    let old_b = SelectObject(hdc, bg);
    let old_p = SelectObject(hdc, border_pen);
    let _ = RoundRect(hdc, 0, 0, rc.right, rc.bottom, scale(12), scale(12));
    SelectObject(hdc, old_b);
    SelectObject(hdc, old_p);
    let _ = DeleteObject(border_pen);
    let _ = DeleteObject(bg);

    SetBkMode(hdc, TRANSPARENT);

    // App label
    draw_text(
        hdc,
        "AV Audit Agent",
        scale(18),
        scale(14),
        scale(WIDTH_BASE - 36),
        scale(20),
        12,
        FW_SEMIBOLD.0 as i32,
        COLOR_TEXT_MUTED,
        "Segoe UI",
        DT_SINGLELINE,
    );

    // Title
    draw_text(
        hdc,
        "Computer Shutting Down",
        scale(18),
        scale(36),
        scale(WIDTH_BASE - 36),
        scale(28),
        18,
        FW_BOLD.0 as i32,
        COLOR_TEXT_WHITE,
        "Segoe UI",
        DT_SINGLELINE,
    );

    // Description
    let who = REQUESTED_BY.lock().unwrap().clone();
    let who_label = if who.is_empty() { "an operator" } else { &who };
    let desc = format!(
        "Requested by {}. Click Cancel if you are still using this computer.",
        who_label
    );
    draw_text(
        hdc,
        &desc,
        scale(18),
        scale(66),
        scale(WIDTH_BASE - 36),
        scale(38),
        13,
        FW_NORMAL.0 as i32,
        COLOR_TEXT_BODY,
        "Segoe UI",
        DT_WORDBREAK,
    );

    // Clock box
    let box_rc = RECT {
        left: scale(18),
        top: scale(104),
        right: scale(WIDTH_BASE - 18),
        bottom: scale(140),
    };
    let box_bg = CreateSolidBrush(windows::Win32::Foundation::COLORREF(COLOR_SURFACE));
    let box_pen = CreatePen(PS_SOLID, 1, windows::Win32::Foundation::COLORREF(COLOR_BORDER));
    let ob = SelectObject(hdc, box_bg);
    let op = SelectObject(hdc, box_pen);
    let _ = RoundRect(hdc, box_rc.left, box_rc.top, box_rc.right, box_rc.bottom, scale(8), scale(8));
    SelectObject(hdc, ob);
    SelectObject(hdc, op);
    let _ = DeleteObject(box_bg);
    let _ = DeleteObject(box_pen);

    draw_text(
        hdc,
        "Shutting down in",
        scale(30),
        scale(112),
        scale(200),
        scale(22),
        13,
        FW_NORMAL.0 as i32,
        COLOR_TEXT_MUTED,
        "Segoe UI",
        DT_SINGLELINE,
    );

    let rem = REMAINING_SECS.load(Ordering::SeqCst).max(0);
    let total = TOTAL_SECS.load(Ordering::SeqCst).max(1);
    let clock = format!("{}:{:02}", rem / 60, rem % 60);
    draw_text(
        hdc,
        &clock,
        scale(WIDTH_BASE - 110),
        scale(108),
        scale(82),
        scale(28),
        20,
        FW_BOLD.0 as i32,
        COLOR_WARNING,
        "Consolas",
        DT_SINGLELINE | windows::Win32::Graphics::Gdi::DT_RIGHT,
    );

    // Progress bar
    let track_rc = RECT {
        left: scale(18),
        top: scale(148),
        right: scale(WIDTH_BASE - 18),
        bottom: scale(155),
    };
    let track_br = CreateSolidBrush(windows::Win32::Foundation::COLORREF(COLOR_TRACK));
    FillRect(hdc, &track_rc, track_br);
    let _ = DeleteObject(track_br);

    let frac = (rem as f64 / total as f64).clamp(0.0, 1.0);
    let fill_w = ((track_rc.right - track_rc.left) as f64 * frac).round() as i32;
    if fill_w > 0 {
        let fill_rc = RECT {
            left: track_rc.left,
            top: track_rc.top,
            right: track_rc.left + fill_w,
            bottom: track_rc.bottom,
        };
        let fill_br = CreateSolidBrush(windows::Win32::Foundation::COLORREF(COLOR_WARNING));
        FillRect(hdc, &fill_rc, fill_br);
        let _ = DeleteObject(fill_br);
    }
}

#[allow(clippy::too_many_arguments)]
unsafe fn draw_text(
    hdc: HDC,
    text: &str,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    px: i32,
    weight: i32,
    color: u32,
    face: &str,
    flags: windows::Win32::Graphics::Gdi::DRAW_TEXT_FORMAT,
) {
    let face_w = to_wide(face);
    let font = CreateFontW(
        -scale(px),
        0,
        0,
        0,
        weight,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        PCWSTR(face_w.as_ptr()),
    );
    let old_f = SelectObject(hdc, font);
    SetTextColor(hdc, windows::Win32::Foundation::COLORREF(color));
    let mut rc = RECT {
        left: x,
        top: y,
        right: x + w,
        bottom: y + h,
    };
    let mut tw = to_wide(text);
    let tlen = tw.len() - 1;
    DrawTextW(hdc, &mut tw[..tlen], &mut rc, flags | DT_NOPREFIX);
    SelectObject(hdc, old_f);
    let _ = DeleteObject(font);
    let _ = DT_LEFT;
}
