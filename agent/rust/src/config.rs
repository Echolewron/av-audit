use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::constants::DATA_DIR_NAME;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfig {
    pub server_url: String,
    pub computer_id: String,
    pub agent_token: String,
    #[serde(default)]
    pub name: String,
}

pub fn data_dir() -> PathBuf {
    let base = std::env::var_os("ProgramData")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    base.join(DATA_DIR_NAME)
}

pub fn config_path() -> PathBuf {
    data_dir().join("config.json")
}

pub fn log_path() -> PathBuf {
    data_dir().join("agent.log")
}

pub fn load_config() -> Option<AgentConfig> {
    let path = config_path();
    let raw = fs::read_to_string(path).ok()?;
    // Strip UTF-8 BOM if present
    let clean = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let mut cfg: AgentConfig = serde_json::from_str(clean).ok()?;
    cfg.server_url = cfg.server_url.trim().trim_end_matches('/').to_string();
    if cfg.server_url.is_empty() || cfg.computer_id.is_empty() || cfg.agent_token.is_empty() {
        return None;
    }
    Some(cfg)
}

pub fn save_config(cfg: &AgentConfig) -> Result<(), String> {
    let dir = data_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create config dir: {}", e))?;
    let mut normalized = cfg.clone();
    normalized.server_url = normalized.server_url.trim().trim_end_matches('/').to_string();
    let json = serde_json::to_string_pretty(&normalized)
        .map_err(|e| format!("Failed to serialize config: {}", e))?;
    fs::write(config_path(), json).map_err(|e| format!("Failed to write config.json: {}", e))
}

pub fn read_adjacent_server_txt() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let txt = dir.join("server.txt");
    let raw = fs::read_to_string(txt).ok()?;
    let clean = raw.strip_prefix('\u{feff}').unwrap_or(&raw).trim().trim_end_matches('/');
    if clean.starts_with("http://") || clean.starts_with("https://") {
        Some(clean.to_string())
    } else {
        None
    }
}

pub fn log_line(tag: &str, msg: &str) {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let path = log_path();

    // Rotate if over 512 KB
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > 512 * 1024 {
            let _ = fs::remove_file(&path);
        }
    }

    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] [{}] {}", secs, tag, msg);
    }
}
