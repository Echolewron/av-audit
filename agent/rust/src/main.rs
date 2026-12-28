#![windows_subsystem = "windows"]

mod capture;
mod config;
mod constants;
mod dpi;
mod http;
mod protocol;
mod service;
mod ui_popup;
mod ui_setup;
mod ui_tray;

use config::AgentConfig;

fn parse_arg(args: &[String], flag: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].clone())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.iter().any(|a| a == "--service") {
        service::run_windows_service();
        return;
    }

    if args.iter().any(|a| a == "--ui") {
        ui_tray::run_ui_agent();
        return;
    }

    if args.iter().any(|a| a == "--install") {
        let silent = args.iter().any(|a| a == "--silent");
        if let (Some(server_url), Some(computer_id), Some(agent_token)) = (
            parse_arg(&args, "--server"),
            parse_arg(&args, "--id"),
            parse_arg(&args, "--token"),
        ) {
            let name = parse_arg(&args, "--name").unwrap_or_default();
            service::install_from_args(
                AgentConfig {
                    server_url,
                    computer_id,
                    agent_token,
                    name,
                },
                silent,
            );
            return;
        }
        service::show_msg("Missing --server, --id, or --token arguments.", "Install Error", true);
        return;
    }

    if args.iter().any(|a| a == "--uninstall") {
        let silent = args.iter().any(|a| a == "--silent");
        let skip_notify = args.iter().any(|a| a == "--skip-server-notify");
        let self_delete = args.iter().any(|a| a == "--self-delete");
        service::run_uninstall(silent, skip_notify, self_delete);
        return;
    }

    // Headless diagnostic check (writes JSON report to file path passed after --self-test)
    if let Some(out_path) = parse_arg(&args, "--self-test") {
        let locked = capture::is_desktop_locked();
        let idle = capture::get_idle_seconds();
        let win = capture::get_active_window_title();
        let thumb = if locked { None } else { capture::capture_thumbnail_data_url() };
        let report = serde_json::json!({
            "locked": locked,
            "idleSeconds": idle,
            "activeWindow": win,
            "username": capture::get_current_username(),
            "hostname": capture::get_hostname(),
            "thumbnailCaptured": thumb.is_some(),
            "thumbnailBytes": thumb.as_ref().map(|s| s.len()).unwrap_or(0),
            "thumbnailPrefix": thumb.as_ref().map(|s| &s[..s.len().min(32)]).unwrap_or("")
        });
        let _ = std::fs::write(out_path, serde_json::to_string_pretty(&report).unwrap_or_default());
        return;
    }

    // Double-click with no args -> clean native Setup / Pairing dialog
    ui_setup::run_setup_dialog();
}
