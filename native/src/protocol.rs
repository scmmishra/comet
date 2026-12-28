
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};

pub const PROTOCOL_VERSION: u32 = 2;
// A core kept across an update may still speak version 1. It never says which subagents leave a thread's list, so the list only grows until that core is replaced.
pub const MIN_PROTOCOL_VERSION: u32 = 1;
pub const PROTOCOL_FEATURES: &[&str] = &["binary-pty", "remote-assets", "fs-browse", "remote-oauth", "core-control", TERMINAL_ANSWERS, "thread-load", "thread-pages", "send-client-id", REQUEST_DONE, PROJECT_MERGE, PROJECT_MODELS, FORK_SUBAGENT, PARTIAL_LAYOUTS, DELETE_RETITLES, "plan-mode", "terminal-read", "settings-replies"];
// The core answers a request with a `reqId` that has no reply of its own with `done`. An older core says nothing then.
pub const REQUEST_DONE: &str = "request-done";
// The core takes one field of a project's settings. An older core would clear the others.
pub const PROJECT_MERGE: &str = "project-merge";
// The core lists the models as a project's own config runs them. An older core answers that part with an error.
pub const PROJECT_MODELS: &str = "project-models";
// The core forks a delegated task. An older core would fork the tab's own thread.
pub const FORK_SUBAGENT: &str = "fork-subagent";
// The app takes a layout that names the panels still to come. The core sends any other client only whole layouts.
pub const PARTIAL_LAYOUTS: &str = "partial-layouts";
// The core names the tabs of a deleted thread anew. An older core leaves that to the app.
pub const DELETE_RETITLES: &str = "delete-retitles";
pub const TERMINAL_ANSWERS: &str = "terminal-answers";
pub const TERMINAL_SNAPSHOT: &str = "terminal-snapshot";

// The features in PROTOCOL_FEATURES, and the snapshots this app's terminal library reads.
pub fn hello_features() -> Vec<String> {
    let snapshots = format!("{TERMINAL_SNAPSHOT}:{}", crate::terminal::snapshot_format());
    PROTOCOL_FEATURES.iter().map(|&f| f.to_owned()).chain([snapshots]).collect()
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub git: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct CoreInfo {
    pub protocol: u32,
    pub min_protocol: u32,
    pub max_protocol: u32,
    pub core_version: String,
    pub features: Vec<String>,
    pub home: String,
    pub hostname: String,
    pub uid: Option<u32>,
    pub instance: String,
}

fn deserialize_patch<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(de: D) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(de).map(Some)
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CoreStatus {
    pub pid: u32,
    pub version: String,
    pub started_at: f64,
    pub active_turns: u32,
    pub clients: u32,
    pub draining: bool,
    #[serde(default)]
    pub update: Option<CoreUpdate>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct CoreUpdate {
    pub version: String,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TerminalInfo {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub command: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct FileTabInfo {
    pub id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct PageTabInfo {
    pub id: String,
    pub url: String,
}

pub fn review_open() -> Vec<String> {
    vec![crate::pane_tabs::REVIEW.to_owned()]
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabInfo {
    pub id: String,
    pub title: String,
    pub project: String,
    pub terminals: Vec<TerminalInfo>,
    pub agent: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast: Option<bool>,
    pub permission_mode: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<FileTabInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pages: Vec<PageTabInfo>,
    #[serde(default = "review_open")]
    pub panel_tabs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel_active: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel_open: Option<bool>,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

impl TabInfo {
    /// Puts a tab of the pane in front. One that is not open yet goes last.
    pub fn front_pane_tab(&mut self, id: &str) {
        if id != crate::pane_tabs::START && !self.panel_tabs.iter().any(|open| open == id) {
            self.panel_tabs.push(id.to_owned());
        }
        self.panel_active = Some(id.to_owned());
    }
}

#[cfg(test)]
impl TabInfo {
    pub fn test(id: &str, project: &str) -> TabInfo {
        TabInfo { id: id.into(), title: id.into(), project: project.into(), terminals: vec![], agent: "claude".into(), model: "default".into(), effort: None, fast: None, permission_mode: "auto".into(), files: vec![], pages: vec![], panel_tabs: review_open(), panel_active: None, review_scope: None, panel_open: None, rest: Map::new() }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct PaneWidths {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<f32>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeChoice {
    #[default]
    Dark,
    Light,
    Auto,
}

impl ThemeChoice {
    pub const ALL: [ThemeChoice; 3] = [ThemeChoice::Dark, ThemeChoice::Light, ThemeChoice::Auto];

    pub fn id(self) -> &'static str {
        match self {
            ThemeChoice::Dark => "dark",
            ThemeChoice::Light => "light",
            ThemeChoice::Auto => "auto",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            ThemeChoice::Dark => "Dark",
            ThemeChoice::Light => "Light",
            ThemeChoice::Auto => "System",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ColorTheme {
    #[default]
    Comet,
    Verdigris,
    Dracula,
}

impl ColorTheme {
    pub const ALL: [ColorTheme; 3] = [ColorTheme::Comet, ColorTheme::Verdigris, ColorTheme::Dracula];

    pub fn id(self) -> &'static str {
        match self {
            ColorTheme::Comet => "comet",
            ColorTheme::Verdigris => "verdigris",
            ColorTheme::Dracula => "dracula",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            ColorTheme::Comet => "Comet",
            ColorTheme::Verdigris => "Verdigris",
            ColorTheme::Dracula => "Dracula",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppearanceSettings {
    pub theme: ThemeChoice,
    #[serde(default)]
    pub color_theme: ColorTheme,
    pub font_size: f32,
    #[serde(default)]
    pub ui_font: String,
    #[serde(default)]
    pub code_font: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDefaults {
    pub model: String,
    pub effort: Option<String>,
    pub permission_mode: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSettings {
    pub agent: String,
    pub follow_up: String,
    #[serde(default)]
    pub compact_idle: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct ProjectSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CometSettings {
    pub appearance: AppearanceSettings,
    pub threads: ThreadSettings,
    pub agents: std::collections::HashMap<String, AgentDefaults>,
    #[serde(default)]
    pub projects: std::collections::HashMap<String, ProjectSettings>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentVersion {
    pub installed: Option<String>,
    pub latest: Option<String>,
    pub update_available: bool,
    pub updatable: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct AgentAccount {
    pub email: Option<String>,
    pub organization: Option<String>,
    pub plan: Option<String>,
    pub method: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum AgentState {
    #[default]
    Checking,
    Ready,
    Missing,
    SignedOut,
    Installing,
    SigningIn,
    Updating,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PluginKind {
    Installed,
    Linked,
    Local,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PluginListing {
    pub name: String,
    pub kind: PluginKind,
    pub source: Option<String>,
    pub title: Option<String>,
    pub version: Option<String>,
    pub description: Option<String>,
    pub error: Option<String>,
    pub update: Option<String>,
    pub everywhere: bool,
    pub projects: Vec<String>,
    pub settings: Vec<PluginSetting>,
    pub values: serde_json::Map<String, Value>,
    pub missing: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SkillListing {
    pub name: String,
    pub description: String,
    pub source: Option<String>,
    pub path: String,
    pub agents: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum McpServerForm {
    Command { command: String, env: String },
    Url { url: String, headers: String },
}

#[derive(Clone, Debug, Deserialize)]
pub struct McpToolSummary {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerListing {
    pub name: String,
    pub form: McpServerForm,
    pub target: String,
    pub enabled: bool,
    pub status: String,
    #[serde(default)]
    pub tools: Vec<McpToolSummary>,
    pub error: Option<String>,
    pub signed_in: bool,
    pub signing_in: bool,
    pub sign_in_link: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PluginSetting {
    pub key: String,
    pub title: String,
    pub description: Option<String>,
    #[serde(default)]
    pub required: bool,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub options: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub name: String,
    pub state: AgentState,
    pub problem: Option<String>,
    pub version: Option<AgentVersion>,
    pub account: Option<AgentAccount>,
    pub models: Vec<ModelOption>,
    pub features: Vec<String>,
    pub usage: Option<PlanUsage>,
    pub usage_problem: Option<String>,
    pub sign_in_link: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPatch {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub state: Option<AgentState>,
    #[serde(default, deserialize_with = "deserialize_patch")]
    pub problem: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_patch")]
    pub version: Option<Option<AgentVersion>>,
    #[serde(default, deserialize_with = "deserialize_patch")]
    pub account: Option<Option<AgentAccount>>,
    #[serde(default)]
    pub models: Option<Vec<ModelOption>>,
    #[serde(default)]
    pub features: Option<Vec<String>>,
    #[serde(default, deserialize_with = "deserialize_patch")]
    pub usage: Option<Option<PlanUsage>>,
    #[serde(default, deserialize_with = "deserialize_patch")]
    pub usage_problem: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_patch")]
    pub sign_in_link: Option<Option<String>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum McpServerApproval {
    Command {
        fingerprint: String,
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    },
    Url {
        fingerprint: String,
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

impl McpServerApproval {
    pub fn fingerprint(&self) -> &str {
        match self {
            Self::Command { fingerprint, .. } | Self::Url { fingerprint, .. } => fingerprint,
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub name: String,
    pub status: String,
    pub own_project: bool,
    pub target: Option<String>,
    #[serde(default)]
    pub tools: u32,
    pub error: Option<String>,
    pub toggleable: bool,
    #[serde(default)]
    pub approval: Option<McpServerApproval>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub value: String,
    pub label: String,
    pub description: String,
    pub runs: Option<String>,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
    pub fast: bool,
    #[serde(default)]
    pub default_fast: bool,
    pub permission_modes: Vec<String>,
    #[serde(default)]
    pub older: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextCategory {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub tokens: f64,
    pub kind: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextTokenBreakdown {
    pub input_tokens: f64,
    #[serde(default)]
    pub cached_input_tokens: Option<f64>,
    #[serde(default)]
    pub cache_write_tokens: Option<f64>,
    pub output_tokens: f64,
    #[serde(default)]
    pub reasoning_tokens: Option<f64>,
    #[serde(default)]
    pub cost_usd: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextReading {
    pub percent: f64,
    pub tokens: f64,
    pub max_tokens: f64,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub categories: Vec<ContextCategory>,
    #[serde(default)]
    pub auto_compact_threshold: Option<f64>,
    #[serde(default)]
    pub auto_compact_enabled: Option<bool>,
    #[serde(default)]
    pub last: Option<ContextTokenBreakdown>,
    #[serde(default)]
    pub total: Option<ContextTokenBreakdown>,
}

#[derive(Clone, Debug, Deserialize, Hash, PartialEq)]
pub struct TextEdit {
    pub before: String,
    pub after: String,
}

#[derive(Clone, Debug, Deserialize, Hash, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub output: String,
    pub is_error: bool,
    #[serde(default)]
    pub stopped: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ChangedFile {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    #[serde(default)]
    pub id: Option<String>,
    pub header: String,
    pub question: String,
    pub options: Vec<QuestionOption>,
    pub multi_select: bool,
}

impl Question {
    pub fn key(&self) -> &str {
        self.id.as_deref().unwrap_or(&self.question)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct QuestionOption {
    pub label: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub label: String,
    pub percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct PlanUsage {
    pub windows: Vec<UsageWindow>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum UiOp {
    Create { id: u64, #[serde(rename = "type")] kind: String },
    Text { id: u64, text: String },
    Set { id: u64, key: String, #[serde(default)] value: Value },
    Insert { parent: u64, id: u64, before: Option<u64> },
    Remove { parent: u64, id: u64 },
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct DrawnView {
    pub id: String,
    pub title: String,
    pub plugin: String,
    pub root: u64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct TabLayout {
    pub sidebar: Option<DrawnView>,
    pub panels: Vec<DrawnView>,
    pub cards: Vec<DrawnView>,
    #[serde(default, rename = "latePanels")]
    pub late_panels: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Contribution {
    pub id: String,
    pub title: String,
    pub input: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct PluginContributions {
    pub panels: Vec<Contribution>,
    pub commands: Vec<Contribution>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ProjectSetup {
    pub project: String,
    pub id: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ThreadPullRequest {
    pub number: u32,
    pub title: String,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub id: String,
    pub agent: String,
    pub title: String,
    pub branch: Option<String>,
    pub pr: Option<ThreadPullRequest>,
    pub updated_at: f64,
    pub project: String,
    pub forked_from: Option<String>,
    pub forked_from_agent: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Worktree {
    pub path: String,
    pub branch: Option<String>,
    pub main: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Upstream {
    pub ahead: u32,
    pub behind: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Changes {
    #[serde(default)]
    pub files: u32,
    #[serde(default)]
    pub additions: u32,
    #[serde(default)]
    pub deletions: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Checks {
    pub passed: u32,
    pub failed: u32,
    pub pending: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct PullRequest {
    pub number: u32,
    pub title: String,
    pub url: String,
    pub state: String,
    pub draft: bool,
    pub checks: Checks,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Space {
    pub root: String,
    pub branch: String,
    pub worktree: Option<SpaceWorktree>,
    pub upstream: Option<Upstream>,
    pub changes: Option<Changes>,
    pub pr: Option<PullRequest>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct WorktreeLosses {
    pub uncommitted: Option<usize>,
    pub ignored: bool,
    pub branch: Option<String>,
    pub commits: Option<usize>,
    #[serde(default)]
    pub repos: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SpaceWorktree {
    pub main: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Subagent {
    #[serde(flatten)]
    pub meta: SubagentMeta,
    pub items: Vec<ThreadItem>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentMeta {
    pub id: String,
    pub parent_id: Option<String>,
    pub description: String,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub status: String,
    pub asks: Option<String>,
    pub effort: Option<String>,
    pub role: Option<String>,
    pub dir: Option<String>,
    pub branch: Option<String>,
    pub started_at: f64,
    pub ended_at: Option<f64>,
    pub summary: Option<String>,
    #[serde(default)]
    pub tool_uses: u32,
    pub prompt: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CommandRun {
    pub state: String,
    pub code: Option<i32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CommandInfo {
    pub id: String,
    pub name: String,
    pub command: String,
    pub group: Option<String>,
    pub run: CommandRun,
    pub terminal: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CommandSource {
    pub name: String,
    pub commands: Vec<FoundCommand>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct FoundCommand {
    pub name: String,
    pub command: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CommandProcess {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub command: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub name: String,
    pub description: String,
    pub argument_hint: Option<String>,
    #[serde(default)]
    pub builtin: bool,
    pub own_project: bool,
    pub path: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct FileChange {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
    pub patch: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    pub path: String,
    pub text: Option<String>,
    #[serde(default)]
    pub binary: bool,
    #[serde(default)]
    pub image: bool,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub missing: bool,
    #[serde(default)]
    pub media_type: Option<String>,
    #[serde(default)]
    pub data: Option<String>,
    #[serde(default)]
    pub stamp: Option<String>,
    #[serde(default)]
    pub unchanged: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachment {
    pub media_type: String,
    pub data: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct QueuedMessage {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub images: Vec<ImageAttachment>,
    #[serde(default)]
    pub task: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Hash, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StepKind {
    Thought,
    Command,
    Edit,
    Read,
    Search,
    Web,
    Other,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ThreadItem {
    User {
        id: String,
        text: String,
        #[serde(default)]
        images: Vec<ImageAttachment>,
        at: Option<f64>,
        #[serde(default)]
        steered: bool,
        #[serde(default)]
        waiting: bool,
        #[serde(default)]
        self_started: bool,
        #[serde(default)]
        task: bool,
    },
    Text {
        id: String,
        text: String,
        done: bool,
        at: Option<f64>,
        #[serde(default)]
        interrupted: bool,
        /// None if the core cannot say, as on a reply an older core saved.
        interrupted_reason: Option<String>,
    },
    Thinking { id: String, text: Option<String>, kind: StepKind, label: String },
    Tool {
        id: String,
        name: String,
        summary: String,
        file: Option<String>,
        edits: Option<Vec<TextEdit>>,
        result: Option<ToolResult>,
        kind: StepKind,
        label: String,
    },
    Permission {
        id: String,
        request_id: String,
        tool: String,
        kind: String,
        detail: String,
        reason: Option<String>,
        allow_session: bool,
        #[serde(default)]
        answered: bool,
    },
    Question {
        id: String,
        request_id: String,
        questions: Vec<Question>,
        #[serde(default)]
        answered: bool,
    },
    Compaction { id: String, status: String, pre_tokens: Option<f64>, post_tokens: Option<f64>, error: Option<String> },
    Result {
        id: String,
        duration_ms: f64,
        is_error: bool,
        #[serde(default)]
        stopped: bool,
    },
    Error { id: String, message: String },
    Notice { id: String, text: String, warning: bool },
    Changes { id: String, files: Vec<ChangedFile> },
    Visual { id: String, title: Option<String>, parts: Vec<VisualPart> },
    Handoff { id: String, from: HandoffEnd, to: HandoffEnd },
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct HandoffEnd {
    pub agent: String,
    pub model: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum VisualPart {
    Markdown { text: String },
    Actions { options: Vec<String> },
}

impl ThreadItem {
    pub fn id(&self) -> &str {
        match self {
            ThreadItem::User { id, .. }
            | ThreadItem::Text { id, .. }
            | ThreadItem::Thinking { id, .. }
            | ThreadItem::Tool { id, .. }
            | ThreadItem::Permission { id, .. }
            | ThreadItem::Question { id, .. }
            | ThreadItem::Compaction { id, .. }
            | ThreadItem::Result { id, .. }
            | ThreadItem::Error { id, .. }
            | ThreadItem::Notice { id, .. }
            | ThreadItem::Changes { id, .. }
            | ThreadItem::Visual { id, .. }
            | ThreadItem::Handoff { id, .. } => id,
        }
    }

    // A turn the agent started and a task's report come as user items too, but the user wrote neither.
    pub fn is_message(&self) -> bool {
        matches!(self, ThreadItem::User { self_started: false, task: false, .. })
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ThreadRow {
    Item { id: String },
    Group {
        id: String,
        steps: Vec<String>,
        live: bool,
        summary: String,
        /// None from an older core.
        kind: Option<StepKind>,
    },
    Fold { id: String, rows: Vec<ThreadRow>, duration_ms: Option<f64>, stopped: bool },
    Working { id: String, since: Option<f64> },
}

impl ThreadRow {
    /// What the thread's list knows a row by. A group goes by its first step, not its id, so a live group that closes
    /// as its one step stays the same row. A new key would fade the old row out and slide the new one in under it.
    pub fn key(&self) -> &str {
        match self {
            ThreadRow::Group { id, steps, .. } => steps.first().unwrap_or(id),
            ThreadRow::Item { id } | ThreadRow::Fold { id, .. } | ThreadRow::Working { id, .. } => id,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind")]
pub enum ThreadEvent {
    #[serde(rename = "item")]
    Item { item: ThreadItem },
    #[serde(rename = "text.delta")]
    TextDelta { id: String, delta: String },
    #[serde(rename = "thought.delta")]
    ThoughtDelta {
        id: String,
        delta: String,
        #[serde(default)]
        label: Option<String>,
    },
    #[serde(rename = "items.remove")]
    ItemsRemove { ids: Vec<String> },
    #[serde(rename = "status")]
    Status {
        busy: bool,
        /// None from an older core.
        #[serde(rename = "canStop", default)]
        can_stop: Option<bool>,
    },
    #[serde(rename = "context")]
    Context { reading: Option<ContextReading> },
    #[serde(rename = "init")]
    Init { model: String },
    #[serde(rename = "subagent")]
    Subagent { subagent: Subagent },
    #[serde(rename = "subagent.meta")]
    SubagentMeta { subagent: SubagentMeta },
    #[serde(rename = "subagent.items")]
    SubagentItems {
        id: String,
        items: Vec<ThreadItem>,
        #[serde(default, rename = "toolUses")]
        tool_uses: Option<u32>,
    },
    #[serde(rename = "subagent.items.remove")]
    SubagentItemsRemove { id: String, ids: Vec<String> },
    #[serde(rename = "subagents.drop")]
    SubagentsDrop { ids: Vec<String> },
    #[serde(rename = "subagents.earlier")]
    SubagentsEarlier { subagents: Vec<SubagentMeta> },
    #[serde(rename = "background")]
    Background { tasks: Vec<BackgroundTask> },
    #[serde(rename = "stopping")]
    Stopping { since: f64, unresponsive: bool },
    #[serde(rename = "retry")]
    Retry(Retry),
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Retry {
    pub attempt: u32,
    pub max_retries: Option<u32>,
    pub delay_ms: f64,
    pub error: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTask {
    pub id: String,
    pub label: String,
    pub started_at: f64,
    #[serde(default)]
    pub can_stop: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QrMatrix {
    pub size: usize,
    pub modules: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedDevice {
    pub id: String,
    pub name: String,
    pub tailscale_node: Option<String>,
    pub tailscale_user: Option<String>,
    pub added_at: f64,
    pub last_seen_at: Option<f64>,
    pub connected: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingPairRequest {
    pub id: String,
    pub name: String,
    pub confirm_code: String,
    pub tailscale_node: Option<String>,
    pub tailscale_user: Option<String>,
    pub remote_address: String,
    pub expires_at: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairingWindow {
    pub code: String,
    pub uri: String,
    pub qr: QrMatrix,
    pub expires_at: f64,
    pub pending: Option<PendingPairRequest>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    pub available: bool,
    pub dns_name: Option<String>,
    #[serde(default)]
    pub ips: Vec<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DevicesState {
    pub enabled: bool,
    pub stay_awake_plugged_in: bool,
    pub listening: bool,
    pub port: u16,
    #[serde(default)]
    pub addresses: Vec<String>,
    pub tailscale: TailscaleStatus,
    #[serde(default)]
    pub devices: Vec<ApprovedDevice>,
    pub pairing: Option<PairingWindow>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
pub enum CoreMessage {
    #[serde(rename = "welcome", rename_all = "camelCase")]
    Welcome {
        ok: bool,
        protocol: u32,
        min_protocol: u32,
        max_protocol: u32,
        core_version: String,
        #[serde(default)]
        features: Vec<String>,
        #[serde(default)]
        home: String,
        #[serde(default)]
        hostname: String,
        #[serde(default)]
        uid: Option<u32>,
        #[serde(default)]
        instance: String,
        #[serde(default)]
        reason: Option<String>,
    },
    #[serde(rename = "core.status")]
    CoreStatus(CoreStatus),
    #[serde(rename = "settings")]
    Settings { settings: CometSettings },
    #[serde(rename = "tabs")]
    Tabs { tabs: Vec<TabInfo>, active: Option<String> },
    #[serde(rename = "recent")]
    Recent { projects: Vec<String> },
    // Pane widths live on the device in `panes.json`. The core's copy only seeds a device that has none yet.
    #[serde(rename = "widths")]
    Widths { widths: PaneWidths },
    #[serde(rename = "agents")]
    Agents { agents: Vec<AgentInfo> },
    #[serde(rename = "agent.patch")]
    AgentPatch {
        #[serde(flatten)]
        patch: AgentPatch,
    },
    #[serde(rename = "tab.reopened")]
    TabReopened { tab: TabInfo, index: usize },
    #[serde(rename = "tab.title")]
    TabTitle {
        #[serde(rename = "tabId")]
        tab_id: String,
        title: String,
    },
    #[serde(rename = "tab.mode", rename_all = "camelCase")]
    TabMode { tab_id: String, permission_mode: String },
    #[serde(rename = "thread.session", rename_all = "camelCase")]
    ThreadSession {
        tab_id: String,
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        agent: Option<String>,
    },
    #[serde(rename = "thread.forked", rename_all = "camelCase")]
    ThreadForked {
        tab_id: String,
        agent: String,
        thread_id: String,
        title: String,
        #[serde(default)]
        project: Option<String>,
    },
    #[serde(rename = "thread.rewound", rename_all = "camelCase")]
    ThreadRewound { tab_id: String, message_id: String },
    #[serde(rename = "thread.branch", rename_all = "camelCase")]
    ThreadBranch {
        tab_id: String,
        #[serde(default)]
        branch: Option<String>,
    },
    #[serde(rename = "session.unsent", rename_all = "camelCase")]
    SessionUnsent { tab_id: String, text: String, images: Vec<ImageAttachment>, new_worktree: bool },
    #[serde(rename = "worktree.waitEnded", rename_all = "camelCase")]
    WorktreeWaitEnded { tab_id: String, again: bool },
    #[serde(rename = "worktree.losses", rename_all = "camelCase")]
    WorktreeLosses {
        tab_id: String,
        #[serde(flatten)]
        losses: WorktreeLosses,
        #[serde(default)]
        req_id: Option<String>,
    },
    #[serde(rename = "worktree.removed", rename_all = "camelCase")]
    WorktreeRemoved { tab_id: String },
    #[serde(rename = "tab.moved", rename_all = "camelCase")]
    TabMoved { tab_id: String, project: String },
    #[serde(rename = "tab.moving", rename_all = "camelCase")]
    TabMoving {
        tab_id: String,
        #[serde(default)]
        project: Option<String>,
    },
    #[serde(rename = "session.event")]
    SessionEvent {
        #[serde(rename = "tabId")]
        tab_id: String,
        event: ThreadEvent,
    },
    #[serde(rename = "session.history")]
    SessionHistory {
        #[serde(rename = "tabId")]
        tab_id: String,
        items: Vec<ThreadItem>,
        context: Option<ContextReading>,
        #[serde(rename = "forkedFrom")]
        forked_from: Option<String>,
        #[serde(rename = "forkedFromAgent")]
        forked_from_agent: Option<String>,
        #[serde(default)]
        rows: Option<Vec<ThreadRow>>,
    },
    // Only a client that asks for a thread in pages gets it. The Mac app never asks.
    #[allow(dead_code)]
    #[serde(rename = "session.older")]
    SessionOlder {
        #[serde(rename = "tabId")]
        tab_id: String,
        items: Vec<ThreadItem>,
    },
    #[serde(rename = "session.rows")]
    SessionRows {
        #[serde(rename = "tabId")]
        tab_id: String,
        rows: Vec<ThreadRow>,
    },
    #[serde(rename = "session.rows.patch")]
    SessionRowsPatch {
        #[serde(rename = "tabId")]
        tab_id: String,
        from: usize,
        rows: Vec<ThreadRow>,
    },
    #[serde(rename = "project")]
    Project {
        project: String,
        #[serde(flatten)]
        data: ProjectData,
    },
    #[serde(rename = "mcp")]
    Mcp { project: String, agent: String, servers: Option<Vec<McpServer>> },
    #[serde(skip)]
    TerminalBytes { id: String, data: Vec<u8>, replay: bool },
    #[serde(rename = "terminal.exit")]
    TerminalExit {
        id: String,
        code: i32,
        killed: bool,
        #[serde(default)]
        stopped: bool,
    },
    #[serde(rename = "review")]
    Review {
        #[serde(rename = "tabId")]
        tab_id: String,
        scope: String,
        // A core from before the app's last update names none.
        #[serde(default)]
        dir: Option<String>,
        #[serde(default)]
        rev: Option<String>,
        #[serde(default)]
        unchanged: bool,
        files: Vec<FileChange>,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "file")]
    File {
        project: String,
        path: String,
        file: FileView,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "asset", rename_all = "camelCase")]
    Asset {
        key: String,
        #[serde(default)]
        data: Option<String>,
        #[serde(default)]
        missing: bool,
    },
    #[serde(rename = "fs.entries", rename_all = "camelCase")]
    FsEntries {
        path: String,
        #[serde(default)]
        parent: Option<String>,
        home: String,
        entries: Vec<FsEntry>,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        req_id: Option<String>,
    },
    #[serde(rename = "file.checked", rename_all = "camelCase")]
    FileChecked {
        #[serde(default)]
        project: Option<String>,
        path: String,
        exists: bool,
    },
    #[serde(rename = "launch.consumed", rename_all = "camelCase")]
    LaunchConsumed {
        dir: String,
        #[serde(default)]
        prompt: Option<String>,
        #[serde(default)]
        error: Option<String>,
    },
    #[serde(rename = "file.found")]
    FileFound {
        project: String,
        path: String,
        file: String,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "files.listed")]
    FilesListed {
        project: String,
        paths: Vec<String>,
        stamp: String,
        #[serde(default)]
        unchanged: bool,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "files.found")]
    FilesFound {
        project: String,
        query: String,
        paths: Vec<String>,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "subagent.loaded")]
    SubagentLoaded {
        subagent: Subagent,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "plugin.ops")]
    PluginOps {
        plugin: String,
        ops: Vec<UiOp>,
        #[serde(default)]
        reset: bool,
    },
    #[serde(rename = "layout")]
    Layout {
        #[serde(rename = "tabId")]
        tab_id: String,
        layout: TabLayout,
    },
    #[serde(rename = "panel.show")]
    PanelShow {
        #[serde(rename = "tabId")]
        tab_id: String,
        id: String,
    },
    #[serde(rename = "file.show", rename_all = "camelCase")]
    FileShow { tab_id: String, path: String, line: Option<u32> },
    #[serde(rename = "review.show", rename_all = "camelCase")]
    ReviewShow { tab_id: String, scope: String, path: Option<String> },
    #[serde(rename = "setups")]
    Setups {
        setups: Vec<ProjectSetup>,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "queue")]
    Queue {
        #[serde(rename = "tabId")]
        tab_id: String,
        messages: Vec<QueuedMessage>,
        held: bool,
    },
    #[serde(rename = "error")]
    Error {
        message: String,
        #[serde(default)]
        detail: Option<String>,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "done", rename_all = "camelCase")]
    Done { req_id: String },
    #[serde(rename = "notice")]
    Notice { message: String },
    #[serde(rename = "plugins")]
    Plugins { plugins: Vec<PluginListing>, problem: Option<String> },
    #[serde(rename = "skills")]
    Skills { skills: Vec<SkillListing>, problem: Option<String> },
    #[serde(rename = "mcp.servers")]
    McpServers { servers: Vec<McpServerListing>, problem: Option<String> },
    #[serde(rename = "mcp.server.saved")]
    McpServerSaved { error: Option<String> },
    #[serde(rename = "devices.state")]
    DevicesState { state: DevicesState },
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ProjectData {
    Space(Option<Space>),
    Commands(Vec<CommandInfo>),
    CommandSources(Vec<CommandSource>),
    Threads(Vec<ThreadSummary>),
    Worktrees(Vec<Worktree>),
    Icons(Vec<String>),
    Skills(HashMap<String, Option<Vec<Skill>>>),
    Plugins(PluginContributions),
    Models(HashMap<String, Option<Vec<ModelOption>>>),
    Other,
}

impl<'de> Deserialize<'de> for ProjectData {
    fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Raw {
            part: String,
            #[serde(default)]
            value: Value,
        }
        let Raw { part, value } = Raw::deserialize(de)?;
        match part.as_str() {
            "space" => serde_json::from_value(value).map(ProjectData::Space).map_err(serde::de::Error::custom),
            "commands" => serde_json::from_value(value).map(ProjectData::Commands).map_err(serde::de::Error::custom),
            "commandSources" => serde_json::from_value(value).map(ProjectData::CommandSources).map_err(serde::de::Error::custom),
            "threads" => serde_json::from_value(value).map(ProjectData::Threads).map_err(serde::de::Error::custom),
            "worktrees" => serde_json::from_value(value).map(ProjectData::Worktrees).map_err(serde::de::Error::custom),
            "icons" => serde_json::from_value(value).map(ProjectData::Icons).map_err(serde::de::Error::custom),
            "skills" => serde_json::from_value(value).map(ProjectData::Skills).map_err(serde::de::Error::custom),
            "plugins" => serde_json::from_value(value).map(ProjectData::Plugins).map_err(serde::de::Error::custom),
            "models" => serde_json::from_value(value).map(ProjectData::Models).map_err(serde::de::Error::custom),
            _ => Ok(ProjectData::Other),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TerminalHostColors {
    pub foreground: String,
    pub background: String,
    pub palette: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct CellPixels {
    pub width: u16,
    pub height: u16,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type")]
pub enum ClientMessage {
    #[serde(rename = "hello", rename_all = "camelCase")]
    Hello {
        protocol: u32,
        min_protocol: u32,
        app_version: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        features: Vec<String>,
    },
    #[serde(rename = "agents.get")]
    AgentsGet,
    #[allow(dead_code)]
    #[serde(rename = "core.status")]
    CoreStatus,
    #[serde(rename = "core.stop", rename_all = "camelCase")]
    CoreStop {
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        when_idle: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        restart: bool,
    },
    #[serde(rename = "usage.get")]
    UsageGet,
    #[serde(rename = "settings.update", rename_all = "camelCase")]
    SettingsUpdate {
        change: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "agent.update")]
    AgentUpdate { agent: String },
    #[serde(rename = "agent.install")]
    AgentInstall { agent: String },
    #[serde(rename = "agent.signIn")]
    AgentSignIn { agent: String },
    #[serde(rename = "agent.cancel")]
    AgentCancel { agent: String },
    #[serde(rename = "mcp.get")]
    McpGet { project: String, agent: String },
    #[serde(rename = "mcp.toggle")]
    McpToggle {
        project: String,
        agent: String,
        name: String,
        enabled: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
    },
    #[serde(rename = "tab.reopen")]
    TabReopen,
    #[serde(rename = "session.send", rename_all = "camelCase")]
    SessionSend {
        tab_id: String,
        text: String,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        images: Vec<ImageAttachment>,
        #[serde(skip_serializing_if = "Option::is_none")]
        follow_up: Option<String>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        new_worktree: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_id: Option<String>,
    },
    #[serde(rename = "project.get")]
    ProjectGet { project: String, part: String },
    #[serde(rename = "tab.move", rename_all = "camelCase")]
    TabMove { tab_id: String, project: String },
    #[serde(rename = "worktree.check", rename_all = "camelCase")]
    WorktreeCheck {
        tab_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "worktree.remove", rename_all = "camelCase")]
    WorktreeRemove { tab_id: String },
    #[serde(rename = "commands.save")]
    CommandsSave { project: String, name: String, processes: Vec<CommandProcess>, replacing: Vec<String> },
    #[serde(rename = "commands.remove")]
    CommandsRemove { project: String, ids: Vec<String> },
    #[serde(rename = "commands.run")]
    CommandsRun { project: String, ids: Vec<String> },
    #[serde(rename = "commands.stop")]
    CommandsStop { project: String, ids: Vec<String> },
    #[serde(rename = "files.list")]
    FilesList {
        project: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stamp: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "files.search")]
    FilesSearch {
        project: String,
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "layout.get", rename_all = "camelCase")]
    LayoutGet { tab_id: String },
    #[serde(rename = "panel.open", rename_all = "camelCase")]
    PanelOpen { tab_id: String, panel: String },
    #[serde(rename = "panel.close", rename_all = "camelCase")]
    PanelClose { tab_id: String, id: String },
    #[serde(rename = "setup.open", rename_all = "camelCase")]
    SetupOpen { tab_id: String, setup: String },
    #[serde(rename = "setups.get")]
    SetupsGet {
        project: String,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "cancel")]
    Cancel {
        #[serde(rename = "reqId")]
        req_id: String,
    },
    #[serde(rename = "plugin.command", rename_all = "camelCase")]
    PluginCommand {
        tab_id: String,
        command: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<String>,
    },
    #[serde(rename = "plugin.event")]
    PluginEvent { plugin: String, handler: u64, args: Vec<Value> },
    #[serde(rename = "plugins.reload")]
    PluginsReload,
    #[serde(rename = "plugins.get")]
    PluginsGet,
    #[serde(rename = "plugin.add", rename_all = "camelCase")]
    PluginAdd {
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "plugin.remove", rename_all = "camelCase")]
    PluginRemove {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "plugins.update", rename_all = "camelCase")]
    PluginsUpdate {
        #[serde(skip_serializing_if = "Option::is_none")]
        names: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "plugin.setting", rename_all = "camelCase")]
    PluginSetting {
        name: String,
        key: String,
        value: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "plugin.toggle", rename_all = "camelCase")]
    PluginToggle {
        name: String,
        on: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "skills.get")]
    SkillsGet,
    #[serde(rename = "skill.add")]
    SkillAdd { source: String },
    #[serde(rename = "skill.link")]
    SkillLink { name: String, source: String, agent: String },
    #[serde(rename = "skill.remove")]
    SkillRemove { names: Vec<String> },
    #[serde(rename = "skills.update")]
    SkillsUpdate {
        #[serde(skip_serializing_if = "Option::is_none")]
        source: Option<String>,
    },
    #[serde(rename = "mcp.servers.get")]
    McpServersGet,
    #[serde(rename = "mcp.server.save")]
    McpServerSave {
        #[serde(skip_serializing_if = "Option::is_none")]
        previous: Option<String>,
        name: String,
        form: McpServerForm,
    },
    #[serde(rename = "mcp.server.remove")]
    McpServerRemove { name: String },
    #[serde(rename = "mcp.server.enable")]
    McpServerEnable { name: String, enabled: bool },
    #[serde(rename = "mcp.server.signIn", rename_all = "camelCase")]
    McpServerSignIn {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        redirect_uri: Option<String>,
    },
    #[serde(rename = "mcp.server.signInComplete", rename_all = "camelCase")]
    McpServerSignInComplete {
        name: String,
        state: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    #[serde(rename = "mcp.server.signOut")]
    McpServerSignOut { name: String },
    #[serde(rename = "mcp.server.cancel")]
    McpServerCancel { name: String },
    #[serde(rename = "mcp.server.start")]
    McpServerStart { name: String },
    #[serde(rename = "terminal.open")]
    TerminalOpen { id: String, cols: usize, rows: usize },
    #[serde(rename = "terminal.resize")]
    TerminalResize { id: String, cols: usize, rows: usize },
    #[serde(rename = "terminal.host")]
    TerminalHost { colors: TerminalHostColors, cell: CellPixels, dark: bool },
    #[serde(rename = "terminal.clear")]
    TerminalClear { id: String },
    #[serde(rename = "review.get", rename_all = "camelCase")]
    ReviewGet {
        tab_id: String,
        scope: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rev: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "file.find")]
    FileFind {
        project: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "file.read")]
    FileRead {
        project: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stamp: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    #[serde(rename = "asset.get", rename_all = "camelCase")]
    AssetGet {
        key: String,
        kind: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "fs.list", rename_all = "camelCase")]
    FsList {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        include_hidden: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "file.check", rename_all = "camelCase")]
    FileCheck {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "launch.consume", rename_all = "camelCase")]
    LaunchConsume {
        id: String,
        dir: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "file.open")]
    FileOpen {
        project: String,
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        line: Option<u32>,
    },
    #[serde(rename = "thread.clear", rename_all = "camelCase")]
    ThreadClear { tab_id: String },
    #[serde(rename = "thread.rename", rename_all = "camelCase")]
    ThreadRename { tab_id: String, title: String },
    #[serde(rename = "thread.fork", rename_all = "camelCase")]
    ThreadFork {
        tab_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        subagent_id: Option<String>,
    },
    #[serde(rename = "thread.rewind", rename_all = "camelCase")]
    ThreadRewind { tab_id: String, message_id: String, restore_files: bool },
    #[serde(rename = "thread.delete", rename_all = "camelCase")]
    ThreadDelete { tab_id: String, session_id: String },
    #[serde(rename = "thread.resume", rename_all = "camelCase")]
    ThreadResume { tab_id: String, agent: String, thread_id: String },
    #[serde(rename = "session.interrupt", rename_all = "camelCase")]
    SessionInterrupt { tab_id: String },
    #[serde(rename = "session.forceStop", rename_all = "camelCase")]
    SessionForceStop { tab_id: String },
    #[serde(rename = "branch.restore", rename_all = "camelCase")]
    BranchRestore { tab_id: String },
    #[serde(rename = "permission.answer", rename_all = "camelCase")]
    PermissionAnswer { tab_id: String, request_id: String, answer: String },
    #[serde(rename = "question.answer", rename_all = "camelCase")]
    QuestionAnswer {
        tab_id: String,
        request_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        answers: Option<std::collections::BTreeMap<String, String>>,
    },
    #[serde(rename = "queue.send", rename_all = "camelCase")]
    QueueSend { tab_id: String, id: String },
    #[serde(rename = "queue.remove", rename_all = "camelCase")]
    QueueRemove { tab_id: String, id: String },
    #[serde(rename = "queue.resume", rename_all = "camelCase")]
    QueueResume { tab_id: String },
    #[serde(rename = "tasks.stop", rename_all = "camelCase")]
    TasksStop { tab_id: String, ids: Vec<String> },
    #[serde(rename = "subagent.load", rename_all = "camelCase")]
    SubagentLoad {
        tab_id: String,
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    #[serde(rename = "window.focus")]
    WindowFocus { focused: bool },
    #[serde(rename = "tabs.save")]
    TabsSave {
        tabs: Vec<TabInfo>,
        #[serde(skip_serializing_if = "Option::is_none")]
        active: Option<String>,
    },
    // Only the iOS app sends it. The Mac app loads a thread by bringing its tab to the front.
    #[allow(dead_code)]
    #[serde(rename = "thread.load", rename_all = "camelCase")]
    ThreadLoad {
        tab_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turns: Option<u32>,
    },
    // Only the iOS app sends it, after a `thread.load` with `turns`.
    #[allow(dead_code)]
    #[serde(rename = "thread.older", rename_all = "camelCase")]
    ThreadOlder {
        tab_id: String,
        before: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    // Kept for protocol v1 wire compatibility; pane widths now live locally on each device.
    #[allow(dead_code)]
    #[serde(rename = "widths.save")]
    WidthsSave { widths: PaneWidths },
    #[serde(rename = "devices.get")]
    DevicesGet,
    #[serde(rename = "devices.toggle")]
    DevicesToggle { enabled: bool },
    #[serde(rename = "devices.awake", rename_all = "camelCase")]
    DevicesAwake { stay_awake_plugged_in: bool },
    #[serde(rename = "devices.pair.start")]
    DevicesPairStart,
    #[serde(rename = "devices.pair.cancel")]
    DevicesPairCancel,
    #[serde(rename = "devices.pair.approve")]
    DevicesPairApprove {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    #[serde(rename = "devices.pair.decline")]
    DevicesPairDecline { id: String },
    #[serde(rename = "devices.rename")]
    DevicesRename { id: String, name: String },
    #[serde(rename = "devices.remove")]
    DevicesRemove { id: String },
}

/// Accepts a `welcome` only if the core agreed and picked a protocol inside `client_min..=client_max`.
pub fn check_welcome(welcome: CoreMessage, client_min: u32, client_max: u32) -> Result<CoreInfo, String> {
    let CoreMessage::Welcome { ok, protocol, min_protocol, max_protocol, core_version, features, home, hostname, uid, instance, reason } = welcome else {
        return Err("Expected welcome from core.".into());
    };
    if !ok {
        return Err(reason.unwrap_or_else(|| format!("Incompatible protocol version (core supports v{min_protocol}..=v{max_protocol}).")));
    }
    if !(client_min..=client_max).contains(&protocol) {
        return Err(format!("Core negotiated protocol v{protocol}, which this app does not support (supports v{client_min}..=v{client_max})."));
    }
    Ok(CoreInfo { protocol, min_protocol, max_protocol, core_version, features, home, hostname, uid, instance })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    fn fixtures(name: &str) -> Vec<Value> {
        printed("fixtures", name)
    }

    fn printed(module: &str, name: &str) -> Vec<Value> {
        serde_json::from_value(printed_value(module, name)).expect("the fixtures print as a JSON array")
    }

    fn printed_value(module: &str, name: &str) -> Value {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let script = format!("import {{ {name} }} from './protocol/src/{module}.ts'; console.log(JSON.stringify({name}))");
        let out = Command::new(std::env::var("COMET_BUN").unwrap_or_else(|_| "bun".into()))
            .args(["-e", &script])
            .current_dir(repo)
            .output()
            .expect("Bun runs the fixture script");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_slice(&out.stdout).expect("the fixtures print as JSON")
    }

    fn core_messages() -> Vec<CoreMessage> {
        fixtures("CORE_MESSAGES").into_iter().map(|v| serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{e}: {v}"))).collect()
    }

    #[test]
    fn the_permission_modes_have_the_names_the_core_uses() {
        let named: std::collections::BTreeMap<String, String> = crate::models::PERMISSION.iter().map(|(mode, name, ..)| ((*mode).to_owned(), (*name).to_owned())).collect();
        assert_eq!(serde_json::to_value(named).unwrap(), printed_value("index", "PERMISSION_NAMES"));
    }

    #[test]
    fn decodes_every_core_fixture() {
        // Only the iOS app reads a terminal without opening it.
        for (value, message) in fixtures("CORE_MESSAGES").iter().zip(core_messages()).filter(|(value, _)| value["type"] != "terminal.screen") {
            assert!(!matches!(message, CoreMessage::Other), "a fixture decodes as a message the app reads: {value}");
        }
    }

    #[test]
    fn reads_tabs_and_settings() {
        let messages = core_messages();
        let CoreMessage::Settings { settings } = &messages[0] else { panic!("settings first") };
        assert_eq!(settings.appearance.theme, ThemeChoice::Light);
        assert_eq!(settings.appearance.color_theme, ColorTheme::Verdigris);
        assert_eq!(settings.threads.agent, "claude");
        assert_eq!(settings.agents["claude"].permission_mode, "auto");
        let CoreMessage::Tabs { tabs, active } = &messages[1] else { panic!("tabs second") };
        assert_eq!(tabs.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(), ["Fix the login form", "New session"]);
        assert_eq!(tabs[0].project, "/Users/me/code/web");
        assert_eq!(active.as_deref(), Some("tab-2"));
    }

    #[test]
    fn reads_the_thread_a_fork_came_from() {
        let messages = core_messages();
        let history = messages.iter().find_map(|m| if let CoreMessage::SessionHistory { forked_from, forked_from_agent, .. } = m { Some((forked_from.as_deref(), forked_from_agent.as_deref())) } else { None });
        assert_eq!(history, Some((Some("s0"), Some("codex"))));
        let threads = messages
            .iter()
            .find_map(|m| match m {
                CoreMessage::Project { data: ProjectData::Threads(threads), .. } => Some(threads),
                _ => None,
            })
            .expect("a threads fixture");
        assert_eq!(threads.iter().map(|t| (t.forked_from.as_deref(), t.forked_from_agent.as_deref())).collect::<Vec<_>>(), [(None, None), (Some("s0"), Some("claude"))]);
    }

    #[test]
    fn reads_why_an_agent_has_no_plan_usage() {
        let agents = core_messages().into_iter().find_map(|m| if let CoreMessage::Agents { agents } = m { Some(agents) } else { None }).expect("an agents fixture");
        let antigravity = agents.iter().find(|a| a.id == "antigravity").unwrap();
        assert_eq!(antigravity.usage_problem.as_deref(), Some("Sign in to Antigravity to see your plan usage."));
        assert!(agents.iter().find(|a| a.id == "claude").unwrap().usage_problem.is_none());
    }

    #[test]
    fn a_tab_goes_back_with_every_field_it_came_with() {
        for value in fixtures("CORE_MESSAGES").into_iter().filter(|v| v["type"] == "tabs") {
            for tab in value["tabs"].as_array().unwrap() {
                let decoded: TabInfo = serde_json::from_value(tab.clone()).unwrap();
                assert_eq!(&serde_json::to_value(&decoded).unwrap(), tab);
            }
        }
    }

    #[test]
    fn the_catalog_holds_every_icon_a_plugin_may_name() {
        let missing: Vec<String> = printed("icon-names", "ICON_NAMES")
            .into_iter()
            .filter_map(|name| name.as_str().map(str::to_owned))
            .filter(|name| !rune_theme_opencode::icons::ALL.iter().any(|icon| icon.name == name))
            .collect();
        assert!(missing.is_empty(), "the catalog lacks {missing:?}");
    }

    #[test]
    fn the_app_draws_every_colour_theme_the_core_allows() {
        let ids: Vec<String> = printed("index", "COLOR_THEMES").into_iter().filter_map(|id| id.as_str().map(str::to_owned)).collect();
        assert_eq!(ids, ColorTheme::ALL.map(|t| t.id().to_owned()));
    }

    #[test]
    fn client_messages_encode_as_the_fixtures() {
        let CoreMessage::Tabs { tabs, active } = core_messages().remove(1) else { panic!("tabs second") };
        let ours = [
            ClientMessage::AgentsGet,
            ClientMessage::UsageGet,
            ClientMessage::SettingsUpdate { change: serde_json::json!({ "appearance": { "theme": "auto" }, "threads": { "agent": "codex" }, "agent": { "id": "claude", "defaults": { "effort": null } } }), req_id: None },
            ClientMessage::AgentUpdate { agent: "claude".into() },
            ClientMessage::AgentInstall { agent: "antigravity".into() },
            ClientMessage::AgentSignIn { agent: "antigravity".into() },
            ClientMessage::AgentCancel { agent: "antigravity".into() },
            ClientMessage::McpGet { project: "/Users/me/code/web".into(), agent: "codex".into() },
            ClientMessage::McpToggle { project: "/Users/me/code/web".into(), agent: "codex".into(), name: "github".into(), enabled: false, fingerprint: None },
            ClientMessage::McpToggle { project: "/Users/me/code/web".into(), agent: "codex".into(), name: "repoTool".into(), enabled: true, fingerprint: Some("abc123".into()) },
            ClientMessage::TabReopen,
            ClientMessage::TabsSave { tabs, active },
            ClientMessage::ThreadLoad { tab_id: "tab-2".into(), turns: None },
            ClientMessage::ThreadLoad { tab_id: "tab-2".into(), turns: Some(10) },
            ClientMessage::ThreadOlder { tab_id: "tab-2".into(), before: "u9".into(), req_id: Some("req-9".into()) },
            ClientMessage::WidthsSave { widths: PaneWidths { sidebar: Some(280.5), session: Some(640.5) } },
            ClientMessage::SessionSend { tab_id: "tab-1".into(), text: "Add a test".into(), images: vec![], follow_up: Some("queue".into()), new_worktree: false, client_id: None },
            ClientMessage::SessionSend { tab_id: "tab-1".into(), text: "Hi".into(), images: vec![ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() }], follow_up: None, new_worktree: false, client_id: None },
            ClientMessage::SessionSend { tab_id: "tab-2".into(), text: "Add tests for the login form".into(), images: vec![], follow_up: None, new_worktree: true, client_id: None },
            ClientMessage::SessionSend { tab_id: "tab-1".into(), text: "Tracked".into(), images: vec![], follow_up: None, new_worktree: false, client_id: Some("client-1".into()) },
            ClientMessage::SessionInterrupt { tab_id: "tab-1".into() },
            ClientMessage::SessionForceStop { tab_id: "tab-1".into() },
            ClientMessage::BranchRestore { tab_id: "tab-1".into() },
            ClientMessage::TabMove { tab_id: "tab-2".into(), project: "/Users/me/code/api".into() },
            ClientMessage::WorktreeCheck { tab_id: "tab-2".into(), req_id: None },
            ClientMessage::WorktreeRemove { tab_id: "tab-2".into() },
            ClientMessage::PermissionAnswer { tab_id: "tab-1".into(), request_id: "r1".into(), answer: "allow-session".into() },
            ClientMessage::QuestionAnswer { tab_id: "tab-1".into(), request_id: "r2".into(), answers: Some([("Which form?".to_owned(), "Login".to_owned())].into()) },
            ClientMessage::QuestionAnswer { tab_id: "tab-1".into(), request_id: "r2".into(), answers: None },
            ClientMessage::QueueSend { tab_id: "tab-1".into(), id: "m1".into() },
            ClientMessage::QueueRemove { tab_id: "tab-1".into(), id: "m1".into() },
            ClientMessage::QueueResume { tab_id: "tab-1".into() },
            ClientMessage::TasksStop { tab_id: "tab-1".into(), ids: vec!["b1".into()] },
            ClientMessage::SubagentLoad { tab_id: "tab-1".into(), id: "thr_0".into(), req_id: Some("req-15".into()) },
            ClientMessage::ProjectGet { project: "/Users/me/code/web".into(), part: "threads".into() },
            ClientMessage::ThreadResume { tab_id: "tab-2".into(), agent: "claude".into(), thread_id: "s1".into() },
            ClientMessage::CommandsSave {
                project: "/Users/me/code/web".into(),
                name: "Dev".into(),
                processes: vec![CommandProcess { id: Some("c1".into()), name: "web".into(), command: "bun run dev".into() }, CommandProcess { id: None, name: "worker".into(), command: "bun run worker".into() }],
                replacing: vec!["c1".into()],
            },
            ClientMessage::CommandsRemove { project: "/Users/me/code/web".into(), ids: vec!["c1".into()] },
            ClientMessage::CommandsRun { project: "/Users/me/code/web".into(), ids: vec!["c1".into()] },
            ClientMessage::CommandsStop { project: "/Users/me/code/web".into(), ids: vec!["c1".into()] },
            ClientMessage::FilesSearch { project: "/Users/me/code/web".into(), query: "login".into(), req_id: None },
            ClientMessage::ThreadClear { tab_id: "tab-1".into() },
            ClientMessage::ThreadRename { tab_id: "tab-1".into(), title: "Login fix".into() },
            ClientMessage::ThreadFork { tab_id: "tab-1".into(), message_id: None, subagent_id: None },
            ClientMessage::ThreadFork { tab_id: "tab-1".into(), message_id: Some("u1".into()), subagent_id: None },
            ClientMessage::ThreadFork { tab_id: "tab-1".into(), message_id: None, subagent_id: Some("thr_1".into()) },
            ClientMessage::ThreadRewind { tab_id: "tab-1".into(), message_id: "u2".into(), restore_files: true },
            ClientMessage::ThreadDelete { tab_id: "tab-1".into(), session_id: "s1".into() },
            ClientMessage::LayoutGet { tab_id: "tab-1".into() },
            ClientMessage::PanelOpen { tab_id: "tab-1".into(), panel: "support.inbox".into() },
            ClientMessage::PanelClose { tab_id: "tab-1".into(), id: "support.conversation?id=1001".into() },
            ClientMessage::SetupOpen { tab_id: "tab-1".into(), setup: "support.triage".into() },
            ClientMessage::SetupsGet { project: "/Users/me/code/web".into(), req_id: None },
            ClientMessage::PluginCommand { tab_id: "tab-1".into(), command: "support.search".into(), input: Some("refund".into()) },
            ClientMessage::PluginEvent { plugin: "support".into(), handler: 3, args: vec![serde_json::json!("hi")] },
            ClientMessage::PluginsReload,
            ClientMessage::TerminalOpen { id: "term-1".into(), cols: 80, rows: 24 },
            ClientMessage::TerminalResize { id: "term-1".into(), cols: 100, rows: 30 },
            ClientMessage::TerminalHost {
                colors: TerminalHostColors {
                    foreground: "#1c1d20".into(),
                    background: "#ffffff".into(),
                    palette: ["#000000", "#cd3131", "#00bc00", "#949800", "#0451a5", "#bc05bc", "#0598bc", "#555555", "#666666", "#cd3131", "#14ce14", "#b5ba00", "#0451a5", "#bc05bc", "#0598bc", "#a5a5a5"].map(String::from).to_vec(),
                },
                cell: CellPixels { width: 14, height: 30 },
                dark: false,
            },
            ClientMessage::TerminalClear { id: "term-1".into() },
            ClientMessage::ReviewGet { tab_id: "tab-1".into(), scope: "git".into(), rev: None, req_id: None },
            ClientMessage::FileFind { project: "/Users/me/code/web".into(), path: "login.ts".into(), req_id: None },
            ClientMessage::FileRead { project: "/Users/me/code/web".into(), path: "src/login.ts".into(), stamp: None, req_id: None },
            ClientMessage::FileOpen { project: "/Users/me/code/web".into(), path: "src/login.ts".into(), line: Some(12) },
            ClientMessage::WindowFocus { focused: false },
            ClientMessage::PluginsGet,
            ClientMessage::PluginAdd { source: "github:someone/comet-plugin-reviews".into(), req_id: None },
            ClientMessage::PluginRemove { name: "reviews".into(), req_id: None },
            ClientMessage::PluginsUpdate { names: Some(vec!["reviews".into()]), req_id: None },
            ClientMessage::PluginToggle { name: "reviews".into(), on: true, project: Some("/Users/me/code/web".into()), req_id: None },
            ClientMessage::PluginSetting { name: "reviews".into(), key: "repo".into(), value: "chatwoot/chatwoot".into(), req_id: None },
            ClientMessage::SkillsGet,
            ClientMessage::SkillAdd { source: "emilkowalski/skills@animate".into() },
            ClientMessage::SkillLink { name: "animate".into(), source: "emilkowalski/skills".into(), agent: "antigravity".into() },
            ClientMessage::SkillRemove { names: vec!["animate".into()] },
            ClientMessage::SkillsUpdate { source: Some("emilkowalski/skills".into()) },
            ClientMessage::SkillsUpdate { source: None },
            ClientMessage::McpServersGet,
            ClientMessage::McpServerSave { previous: None, name: "linear".into(), form: McpServerForm::Url { url: "https://mcp.linear.app/mcp".into(), headers: String::new() } },
            ClientMessage::McpServerSave {
                previous: Some("gh".into()),
                name: "github".into(),
                form: McpServerForm::Command { command: "npx -y @modelcontextprotocol/server-github".into(), env: "GITHUB_TOKEN=ghp_example".into() },
            },
            ClientMessage::McpServerRemove { name: "github".into() },
            ClientMessage::McpServerEnable { name: "github".into(), enabled: false },
            ClientMessage::McpServerSignIn { name: "linear".into(), redirect_uri: None },
            ClientMessage::McpServerSignIn { name: "linear".into(), redirect_uri: Some("comet://oauth/callback".into()) },
            ClientMessage::McpServerSignInComplete { name: "linear".into(), state: "c3RhdGU".into(), code: Some("auth-code".into()), error: None },
            ClientMessage::McpServerSignInComplete { name: "linear".into(), state: "c3RhdGU".into(), code: None, error: Some("access_denied".into()) },
            ClientMessage::McpServerSignOut { name: "linear".into() },
            ClientMessage::McpServerCancel { name: "linear".into() },
            ClientMessage::McpServerStart { name: "github".into() },
            ClientMessage::FilesSearch { project: "/Users/me/code/web".into(), query: "login".into(), req_id: Some("req-1".into()) },
            ClientMessage::FilesList { project: "/Users/me/code/web".into(), stamp: None, req_id: Some("req-13".into()) },
            ClientMessage::FilesList { project: "/Users/me/code/web".into(), stamp: Some("1f3a".into()), req_id: Some("req-14".into()) },
            ClientMessage::FileFind { project: "/Users/me/code/web".into(), path: "login.ts".into(), req_id: Some("req-2".into()) },
            ClientMessage::FileRead { project: "/Users/me/code/web".into(), path: "src/login.ts".into(), stamp: None, req_id: Some("req-3".into()) },
            ClientMessage::FileRead { project: "/Users/me/code/web".into(), path: "shot.png".into(), stamp: Some("1234:1700000000000:8".into()), req_id: Some("req-9".into()) },
            ClientMessage::AssetGet { key: "icon:/Users/me/code/web:logo.png".into(), kind: "project-icon".into(), project: Some("/Users/me/code/web".into()), path: "logo.png".into(), req_id: Some("req-7".into()) },
            ClientMessage::AssetGet { key: "image:/Users/me/gone.png".into(), kind: "image".into(), project: None, path: "/Users/me/gone.png".into(), req_id: Some("req-8".into()) },
            ClientMessage::FsList { path: None, include_hidden: false, req_id: Some("req-10".into()) },
            ClientMessage::FsList { path: Some("~/code".into()), include_hidden: true, req_id: Some("req-11".into()) },
            ClientMessage::FileCheck { project: Some("/Users/me/code/web".into()), path: "src/login.ts".into(), req_id: Some("req-12".into()) },
            ClientMessage::FileCheck { project: None, path: "/Users/me/gone.txt".into(), req_id: Some("req-13".into()) },
            ClientMessage::CoreStatus,
            ClientMessage::CoreStop { when_idle: false, restart: false },
            ClientMessage::CoreStop { when_idle: true, restart: false },
            ClientMessage::CoreStop { when_idle: true, restart: true },
            ClientMessage::SettingsUpdate { change: serde_json::json!({ "appearance": { "uiFont": "Avenir" } }), req_id: Some("req-16".into()) },
            ClientMessage::SettingsUpdate { change: serde_json::json!({ "project": { "dir": "/Users/me/code/web", "settings": { "name": "Web", "color": "blue" } } }), req_id: None },
            ClientMessage::SettingsUpdate { change: serde_json::json!({ "project": { "dir": "/Users/me/code/web", "merge": { "name": null } } }), req_id: Some("req-22".into()) },
            ClientMessage::PluginSetting { name: "reviews".into(), key: "repo".into(), value: "chatwoot/chatwoot".into(), req_id: Some("req-17".into()) },
            ClientMessage::PluginAdd { source: "github:someone/comet-plugin-reviews".into(), req_id: Some("req-18".into()) },
            ClientMessage::PluginRemove { name: "reviews".into(), req_id: Some("req-19".into()) },
            ClientMessage::PluginsUpdate { names: Some(vec!["reviews".into()]), req_id: Some("req-20".into()) },
            ClientMessage::PluginToggle { name: "reviews".into(), on: true, project: Some("/Users/me/code/web".into()), req_id: Some("req-21".into()) },
            ClientMessage::LaunchConsume { id: "0b5c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d".into(), dir: "/Users/me/code/web".into(), req_id: Some("req-14".into()) },
            ClientMessage::ReviewGet { tab_id: "tab-1".into(), scope: "git".into(), rev: None, req_id: Some("req-4".into()) },
            ClientMessage::WorktreeCheck { tab_id: "tab-2".into(), req_id: Some("req-5".into()) },
            ClientMessage::SetupsGet { project: "/Users/me/code/web".into(), req_id: Some("req-6".into()) },
            ClientMessage::Cancel { req_id: "req-1".into() },
            ClientMessage::ReviewGet { tab_id: "tab-1".into(), scope: "git".into(), rev: Some("a:b".into()), req_id: Some("req-4".into()) },
            ClientMessage::Hello { protocol: 1, min_protocol: 1, app_version: "0.7.1".into(), features: vec!["binary-pty".into()] },
            ClientMessage::DevicesGet,
            ClientMessage::DevicesToggle { enabled: true },
            ClientMessage::DevicesAwake { stay_awake_plugged_in: true },
            ClientMessage::DevicesPairStart,
            ClientMessage::DevicesPairCancel,
            ClientMessage::DevicesPairApprove { id: "pair-1".into(), name: Some("iPad".into()) },
            ClientMessage::DevicesPairDecline { id: "pair-1".into() },
            ClientMessage::DevicesRename { id: "dev-1".into(), name: "Work iPhone".into() },
            ClientMessage::DevicesRemove { id: "dev-1".into() },
        ];
        let encoded: Vec<Value> = ours.iter().map(|m| serde_json::to_value(m).unwrap()).collect();
        // Only the iOS app tells the core which plugin views it shows, and reads a terminal without opening it.
        let sent: Vec<Value> = fixtures("CLIENT_MESSAGES").into_iter().filter(|m| m["type"] != "layout.visible" && m["type"] != "terminal.read").collect();
        assert_eq!(encoded, sent);
    }

    #[test]
    fn mirrors_the_core_protocol_constants() {
        assert_eq!(printed_value("index", "PROTOCOL_VERSION"), Value::from(PROTOCOL_VERSION));
        assert_eq!(printed_value("index", "MIN_PROTOCOL_VERSION"), Value::from(MIN_PROTOCOL_VERSION));
        assert_eq!(printed("index", "PROTOCOL_FEATURES"), PROTOCOL_FEATURES.iter().map(|&f| Value::from(f)).collect::<Vec<_>>());
        assert_eq!(printed_value("index", "TERMINAL_SNAPSHOT"), Value::from(TERMINAL_SNAPSHOT));
        let pin = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../vt/ghostty.env")).unwrap();
        let commit = pin.lines().find_map(|line| line.strip_prefix("GHOSTTY_COMMIT=")).unwrap();
        assert_eq!(hello_features().last().unwrap(), &format!("terminal-snapshot:{}", &commit[..12]), "snapshots are named by the Ghostty commit");
    }

    #[test]
    fn checks_welcome_fixtures() {
        let welcomes: Vec<CoreMessage> = core_messages().into_iter().filter(|m| matches!(m, CoreMessage::Welcome { .. })).collect();
        assert_eq!(welcomes.len(), 3);
        let mut it = welcomes.into_iter();
        let info = check_welcome(it.next().unwrap(), 1, 1).expect("first welcome accepted");
        assert_eq!(
            info,
            CoreInfo {
                protocol: 1,
                min_protocol: 1,
                max_protocol: 2,
                core_version: "0.0.1".into(),
                features: vec!["binary-pty".into()],
                home: "/Users/me".into(),
                hostname: "studio.local".into(),
                uid: Some(501),
                instance: "main".into(),
            }
        );
        let info = check_welcome(it.next().unwrap(), 1, 1).expect("second welcome accepted");
        assert_eq!((info.uid, info.home.as_str(), info.hostname.as_str(), info.instance.as_str()), (None, "/home/me", "box", "native"));
        let refused = check_welcome(it.next().unwrap(), 1, 1).unwrap_err();
        assert!(refused.starts_with("Comet app (requires protocol v2+)"), "{refused}");
    }

    #[test]
    fn refuses_a_welcome_outside_the_app_range() {
        let welcome = |ok: bool, protocol: u32, reason: Option<&str>| CoreMessage::Welcome {
            ok,
            protocol,
            min_protocol: 1,
            max_protocol: 3,
            core_version: "1.0.0".into(),
            features: vec![],
            home: String::new(),
            hostname: String::new(),
            uid: None,
            instance: String::new(),
            reason: reason.map(str::to_owned),
        };
        assert_eq!(check_welcome(welcome(true, 2, None), 2, 2).map(|i| i.protocol), Ok(2));
        assert_eq!(check_welcome(welcome(true, 1, None), 2, 3), Err("Core negotiated protocol v1, which this app does not support (supports v2..=v3).".into()));
        assert_eq!(check_welcome(welcome(true, 4, None), 2, 3), Err("Core negotiated protocol v4, which this app does not support (supports v2..=v3).".into()));
        assert_eq!(check_welcome(welcome(false, 1, None), 1, 1), Err("Incompatible protocol version (core supports v1..=v3).".into()));
        assert_eq!(check_welcome(welcome(false, 1, Some("Too old.")), 1, 1), Err("Too old.".into()));
        assert!(check_welcome(CoreMessage::Other, 1, 1).is_err());
    }

    #[test]
    fn agent_patch_distinguishes_absent_null_and_set_fields() {
        let CoreMessage::AgentPatch { patch } = serde_json::from_str::<CoreMessage>(r#"{"type":"agent.patch","id":"claude","usageProblem":null,"signInLink":"https://x"}"#).unwrap() else {
            panic!("expected agent.patch");
        };
        assert_eq!(patch.id, "claude");
        assert_eq!(patch.problem, None, "absent stays None");
        assert_eq!(patch.usage_problem, Some(None), "null decodes as Some(None)");
        assert_eq!(patch.sign_in_link, Some(Some("https://x".into())), "value decodes as Some(Some)");
    }

    #[test]
    fn decodes_project_data_variants_and_unknown_part_as_other() {
        let CoreMessage::Project { project, data } = serde_json::from_str::<CoreMessage>(r#"{"type":"project","project":"/p","part":"futurePart","value":123}"#).unwrap() else {
            panic!("expected project");
        };
        assert_eq!(project, "/p");
        assert_eq!(data, ProjectData::Other);
    }

    #[test]
    fn a_task_s_report_is_not_the_user_s_message() {
        let item = |fields: serde_json::Value| {
            let mut item = serde_json::json!({ "type": "user", "id": "u", "text": "Comet: The Codex subagent “Fix it” finished." });
            item.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            serde_json::from_value::<ThreadItem>(item).unwrap()
        };
        let report = item(serde_json::json!({ "task": true }));
        assert!(matches!(report, ThreadItem::User { task: true, .. }) && !report.is_message());
        let message = item(serde_json::json!({}));
        assert!(matches!(message, ThreadItem::User { task: false, .. }) && message.is_message());
        assert!(!item(serde_json::json!({ "selfStarted": true })).is_message());
    }

    #[test]
    fn reads_a_thread_and_its_rows() {
        let messages = core_messages();
        let history = messages.iter().find_map(|m| match m {
            CoreMessage::SessionHistory { items, .. } => Some(items),
            _ => None,
        });
        let items = history.expect("a history fixture");
        assert!(matches!(&items[0], ThreadItem::User { steered: true, waiting: false, .. }));
        assert!(items.iter().any(|i| matches!(i, ThreadItem::User { steered: true, waiting: true, .. })));
        assert!(items.iter().any(|i| matches!(i, ThreadItem::Text { interrupted: true, interrupted_reason: Some(why), .. } if why == "steered")));
        assert!(items.iter().any(|i| matches!(i, ThreadItem::Tool { kind: StepKind::Command, result: Some(_), .. })));
        assert!(items.iter().any(|i| matches!(i, ThreadItem::Tool { result: Some(r), .. } if r.is_error && r.stopped)));
        let rows = messages.iter().find_map(|m| match m {
            CoreMessage::SessionRows { rows, .. } => Some(rows),
            _ => None,
        });
        assert!(matches!(&rows.expect("a rows fixture")[1], ThreadRow::Fold { rows, duration_ms: Some(_), .. } if matches!(&rows[0], ThreadRow::Group { kind: Some(StepKind::Other), .. })));
        for m in &messages {
            if let CoreMessage::SessionEvent { event, .. } = m {
                assert!(!matches!(event, ThreadEvent::Other), "an event the app reads: {event:?}");
            }
        }
        let limits: Vec<_> = messages
            .iter()
            .filter_map(|m| match m {
                CoreMessage::SessionEvent { event: ThreadEvent::Retry(retry), .. } => Some(retry.max_retries),
                _ => None,
            })
            .collect();
        assert_eq!(limits, [Some(10), None], "a retry may come without a limit");
    }

    #[test]
    fn skips_messages_it_does_not_read() {
        let message: CoreMessage = serde_json::from_str(r#"{"type":"some.future.message","value":{}}"#).unwrap();
        assert!(matches!(message, CoreMessage::Other));
    }
}
