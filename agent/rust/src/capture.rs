use std::ffi::c_void;
use std::ptr;
use std::sync::Once;

use windows::core::GUID;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, ReleaseDC,
    SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt, HALFTONE, HBITMAP, HPALETTE,
    SRCCOPY,
};
use windows::Win32::System::Com::StructuredStorage::{CreateStreamOnHGlobal, GetHGlobalFromStream};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetSystemMetrics, GetWindowTextW, SM_CXSCREEN, SM_CYSCREEN,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
};

// GDI+ raw FFI (built into every Windows 11 system via gdiplus.dll)
#[repr(C)]
struct GdiplusStartupInput {
    gdiplus_version: u32,
    debug_event_callback: *const c_void,
    suppress_background_thread: i32,
    suppress_external_codecs: i32,
}

#[repr(C)]
struct EncoderParameter {
    guid: GUID,
    number_of_values: u32,
    value_type: u32, // 4 = EncoderParameterValueTypeLong
    value: *const c_void,
}

#[repr(C)]
struct EncoderParameters {
    count: u32,
    parameter: [EncoderParameter; 1],
}

#[link(name = "gdiplus")]
extern "system" {
    fn GdiplusStartup(
        token: *mut usize,
        input: *const GdiplusStartupInput,
        output: *mut c_void,
    ) -> i32;
    fn GdipCreateBitmapFromHBITMAP(
        hbm: *mut c_void,
        hpal: *mut c_void,
        bitmap: *mut *mut c_void,
    ) -> i32;
    fn GdipSaveImageToStream(
        image: *mut c_void,
        stream: *mut c_void,
        clsid_encoder: *const GUID,
        encoder_params: *const EncoderParameters,
    ) -> i32;
    fn GdipDisposeImage(image: *mut c_void) -> i32;
}

static GDIPLUS_INIT: Once = Once::new();
static mut GDIPLUS_OK: bool = false;

fn ensure_gdiplus() -> bool {
    unsafe {
        GDIPLUS_INIT.call_once(|| {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let input = GdiplusStartupInput {
                gdiplus_version: 1,
                debug_event_callback: ptr::null(),
                suppress_background_thread: 0,
                suppress_external_codecs: 0,
            };
            let mut token: usize = 0;
            GDIPLUS_OK = GdiplusStartup(&mut token, &input, ptr::null_mut()) == 0;
        });
        GDIPLUS_OK
    }
}

pub fn get_hostname() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows-PC".to_string())
}

pub fn get_current_username() -> String {
    std::env::var("USERNAME").unwrap_or_default()
}

pub fn get_idle_seconds() -> Option<i32> {
    unsafe {
        let mut lii = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut lii).as_bool() {
            let tick = GetTickCount();
            Some((tick.wrapping_sub(lii.dwTime) / 1000) as i32)
        } else {
            None
        }
    }
}

pub fn get_active_window_title() -> String {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, &mut buf);
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize]).trim().to_string()
    }
}

pub fn is_desktop_locked() -> bool {
    unsafe {
        let Ok(h_desk) = OpenInputDesktop(
            windows::Win32::System::StationsAndDesktops::DESKTOP_CONTROL_FLAGS(0),
            false,
            windows::Win32::System::StationsAndDesktops::DESKTOP_ACCESS_FLAGS(0x0001), // DESKTOP_READOBJECTS
        ) else {
            return true;
        };
        let mut buf = [0u8; 128];
        let mut needed: u32 = 0;
        let ok = GetUserObjectInformationW(
            windows::Win32::Foundation::HANDLE(h_desk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr() as *mut c_void),
            buf.len() as u32,
            Some(&mut needed),
        )
        .is_ok();
        let _ = CloseDesktop(h_desk);
        if !ok {
            return true;
        }
        let u16_len = (needed as usize / 2).min(buf.len() / 2);
        let u16_slice = std::slice::from_raw_parts(buf.as_ptr() as *const u16, u16_len);
        let end = u16_slice.iter().position(|&c| c == 0).unwrap_or(u16_slice.len());
        let name = String::from_utf16_lossy(&u16_slice[..end]);
        !name.eq_ignore_ascii_case("Default")
    }
}

/// Captures the primary screen, scales cleanly to 640px wide, encodes as JPEG (q=45), and returns a data URL.
pub fn capture_thumbnail_data_url() -> Option<String> {
    if !ensure_gdiplus() {
        return None;
    }

    unsafe {
        let src_w = GetSystemMetrics(SM_CXSCREEN);
        let src_h = GetSystemMetrics(SM_CYSCREEN);
        if src_w <= 0 || src_h <= 0 {
            return None;
        }

        let dst_w: i32 = 640;
        let dst_h: i32 = ((src_h as f64 * dst_w as f64) / src_w as f64).round().max(180.0) as i32;

        let hdc_screen = windows::Win32::Graphics::Gdi::GetDC(None);
        if hdc_screen.0.is_null() {
            return None;
        }
        let hdc_src = CreateCompatibleDC(hdc_screen);
        let hdc_dst = CreateCompatibleDC(hdc_screen);
        let hbm_src = CreateCompatibleBitmap(hdc_screen, src_w, src_h);
        let hbm_dst = CreateCompatibleBitmap(hdc_screen, dst_w, dst_h);

        let old_src = SelectObject(hdc_src, hbm_src);
        let old_dst = SelectObject(hdc_dst, hbm_dst);

        let _ = BitBlt(hdc_src, 0, 0, src_w, src_h, hdc_screen, 0, 0, SRCCOPY);
        SetStretchBltMode(hdc_dst, HALFTONE);
        let _ = SetBrushOrgEx(hdc_dst, 0, 0, None);
        let _ = StretchBlt(
            hdc_dst, 0, 0, dst_w, dst_h, hdc_src, 0, 0, src_w, src_h, SRCCOPY,
        );

        SelectObject(hdc_src, old_src);
        SelectObject(hdc_dst, old_dst);
        let _ = DeleteObject(hbm_src);
        let _ = DeleteDC(hdc_src);
        let _ = DeleteDC(hdc_dst);
        let _ = ReleaseDC(None, hdc_screen);

        let jpeg_bytes = encode_hbitmap_to_jpeg(hbm_dst, 45);
        let _ = DeleteObject(hbm_dst);

        let bytes = jpeg_bytes?;
        if bytes.is_empty() {
            return None;
        }
        Some(format!("data:image/jpeg;base64,{}", base64_encode(&bytes)))
    }
}

unsafe fn encode_hbitmap_to_jpeg(hbm: HBITMAP, quality: u32) -> Option<Vec<u8>> {
    let mut gp_bitmap: *mut c_void = ptr::null_mut();
    let hpal = HPALETTE::default();
    if GdipCreateBitmapFromHBITMAP(hbm.0, hpal.0, &mut gp_bitmap) != 0 || gp_bitmap.is_null() {
        return None;
    }

    let Ok(stream) = CreateStreamOnHGlobal(windows::Win32::Foundation::HGLOBAL::default(), true) else {
        GdipDisposeImage(gp_bitmap);
        return None;
    };

    // Standard GDI+ JPEG Encoder CLSID
    let clsid_jpeg = GUID::from_u128(0x557cf401_1a04_11d3_9a73_0000f81ef32e);
    // Standard GDI+ EncoderQuality GUID
    let guid_quality = GUID::from_u128(0x1d5be4b5_fa4a_452d_9cdd_5db35105e7eb);

    let q_val: u32 = quality;
    let params = EncoderParameters {
        count: 1,
        parameter: [EncoderParameter {
            guid: guid_quality,
            number_of_values: 1,
            value_type: 4, // Long
            value: &q_val as *const u32 as *const c_void,
        }],
    };

    let raw_stream = windows::core::Interface::as_raw(&stream) as *mut c_void;
    let save_status = GdipSaveImageToStream(gp_bitmap, raw_stream, &clsid_jpeg, &params);
    GdipDisposeImage(gp_bitmap);

    if save_status != 0 {
        return None;
    }

    let Ok(hglobal) = GetHGlobalFromStream(&stream) else {
        return None;
    };
    let size = GlobalSize(hglobal);
    if size == 0 {
        return None;
    }
    let ptr = GlobalLock(hglobal);
    if ptr.is_null() {
        return None;
    }
    let slice = std::slice::from_raw_parts(ptr as *const u8, size);
    let out = slice.to_vec();
    let _ = GlobalUnlock(hglobal);
    Some(out)
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}
