use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    pub code: String,
    pub hostname: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairResponse {
    pub computer_id: String,
    pub agent_token: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatRequest {
    pub session_role: String,
    pub desktop_state: String,
    pub idle_seconds: Option<i32>,
    pub active_window: String,
    pub username: String,
    pub hostname: String,
    #[serde(default)]
    pub agent_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shutdown_ack_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommand {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub countdown_seconds: Option<i32>,
    #[serde(default)]
    pub requested_by: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatResponse {
    #[serde(default)]
    pub want_preview: bool,
    #[serde(default = "default_preview_interval")]
    pub preview_interval_seconds: u64,
    #[serde(default)]
    pub commands: Vec<AgentCommand>,
    #[serde(default)]
    pub shutdown_active: bool,
    #[serde(default)]
    pub shutdown_id: String,
    #[serde(default)]
    pub shutdown_remaining_seconds: i32,
    #[serde(default)]
    pub shutdown_requested_by: String,
    #[serde(default)]
    pub uninstall: bool,
}

fn default_preview_interval() -> u64 {
    5
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRequest {
    pub data_url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ErrorBody {
    #[serde(default)]
    pub message: String,
}
