pub const SERVICE_NAME: &str = "AVAuditAgent";
pub const SERVICE_DISPLAY_NAME: &str = "AV Audit Agent";
pub const SERVICE_DESCRIPTION: &str = "Provides graceful remote shutdown, status reporting, and on-demand screen previews for AV Audit.";
pub const INSTALL_DIR_NAME: &str = "AVAuditAgent";
pub const DATA_DIR_NAME: &str = "AVAuditAgent";
pub const EXE_NAME: &str = "AVAuditAgent.exe";

pub const UI_MUTEX_NAME: &str = "Global\\AVAuditAgentUiMutex_v1";
pub const CANCEL_EVENT_NAME: &str = "Global\\AVAuditAgentCancelShutdown_v1";
pub const UI_MAIN_CLASS: &str = "AVAuditAgentUIMainClass";

pub const HEARTBEAT_INTERVAL_SECS: u64 = 3;

// Window messages
pub const WM_TRAYICON: u32 = 0x8000 + 101;
pub const WM_APP_SHUTDOWN_STATE: u32 = 0x8000 + 102;
pub const WM_APP_TRAY_STATUS: u32 = 0x8000 + 103;

// Tray menu IDs
pub const IDM_STATUS: usize = 2001;
pub const IDM_SETUP: usize = 2002;
pub const IDM_UNINSTALL: usize = 2003;

// Colors (0x00BBGGRR for Win32 COLORREF)
pub const fn rgb(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

pub const COLOR_BG: u32 = rgb(31, 32, 36);
pub const COLOR_SURFACE: u32 = rgb(20, 21, 24);
pub const COLOR_BORDER: u32 = rgb(60, 63, 70);
pub const COLOR_ACCENT: u32 = rgb(24, 237, 179);      // AV Audit mint #18edb3
pub const COLOR_ACCENT_TEXT: u32 = rgb(5, 20, 16);    // #051410
pub const COLOR_WARNING: u32 = rgb(245, 185, 66);     // #f5b942
pub const COLOR_TEXT_WHITE: u32 = rgb(243, 244, 246);
pub const COLOR_TEXT_MUTED: u32 = rgb(161, 161, 170);
pub const COLOR_TEXT_BODY: u32 = rgb(196, 199, 206);
pub const COLOR_TRACK: u32 = rgb(48, 50, 58);
