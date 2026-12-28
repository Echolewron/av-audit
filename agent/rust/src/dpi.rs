use std::sync::atomic::{AtomicU32, Ordering};
use windows::Win32::UI::HiDpi::GetDpiForSystem;

static CACHED_DPI: AtomicU32 = AtomicU32::new(0);
const STANDARD_DPI: u32 = 96;

pub fn init_dpi() {
    let dpi = unsafe { GetDpiForSystem() };
    CACHED_DPI.store(if dpi == 0 { STANDARD_DPI } else { dpi }, Ordering::SeqCst);
}

pub fn get_dpi() -> u32 {
    let cached = CACHED_DPI.load(Ordering::SeqCst);
    if cached == 0 {
        let dpi = unsafe { GetDpiForSystem() };
        let val = if dpi == 0 { STANDARD_DPI } else { dpi };
        CACHED_DPI.store(val, Ordering::SeqCst);
        val
    } else {
        cached
    }
}

pub fn scale(value: i32) -> i32 {
    let dpi = get_dpi();
    ((value as i64 * dpi as i64 + STANDARD_DPI as i64 / 2) / STANDARD_DPI as i64) as i32
}
