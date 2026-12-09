//! The messages between the native app and the core, from `protocol/src/index.ts`. Only the fields the
//! app uses are typed. `protocol/src/fixtures.ts` holds messages of each type, and the tests check
//! both directions against them.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;

fn deserialize_patch<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(de: D) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(de).map(Some)
}

/// The line the core prints on stdout once it listens. It has no `Debug`, so the token is never printed.
#[derive(Deserialize)]
pub struct CoreReady {
    pub port: u16,
    pub token: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TerminalInfo {
    pub id: String,
    pub title: String,
}

/// A file open in a tab's panel. `path` is absolute. `line`, when set, is the line to show.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct FileTabInfo {
    pub id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

/// A top tab. The core saves tabs as the app sends them, so a tab keeps every field it arrived with:
/// fields the app does not read yet travel in `rest` and go back unchanged.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabInfo {
    pub id: String,
    pub title: String,
    /// The project folder the tab works in.
    pub project: String,
    pub terminals: Vec<TerminalInfo>,
    /// The agent that runs the tab's thread, such as "claude" or "codex".
    pub agent: String,
    /// One of that agent's models, by its value.
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast: Option<bool>,
    pub permission_mode: String,
    /// Files open in the tab's panel, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<FileTabInfo>,
    /// The panel tab on show: a terminal's, a file's or a plugin panel's id. Absent means Review.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel_active: Option<String>,
    /// What Review compares with. Absent means the thread's changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_scope: Option<String>,
    /// Whether the view pane is open. Absent means the user has not opened or closed it yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel_open: Option<bool>,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

#[cfg(test)]
impl TabInfo {
    /// A tab of a test, on Claude Code in Auto, titled with its id.
    pub fn test(id: &str, project: &str) -> TabInfo {
        TabInfo { id: id.into(), title: id.into(), project: project.into(), terminals: vec![], agent: "claude".into(), model: "default".into(), effort: None, fast: None, permission_mode: "auto".into(), files: vec![], panel_active: None, review_scope: None, panel_open: None, rest: Map::new() }
    }
}

/// The widths the user dragged the window's panes to, in points. One set serves every tab. Absent means
/// the pane has not been dragged.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct PaneWidths {
    /// A plugin's sidebar.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar: Option<f32>,
    /// The session, while the view pane is open beside it.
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
    /// The choices, in the order Appearance and the palette list them.
    pub const ALL: [ThemeChoice; 3] = [ThemeChoice::Dark, ThemeChoice::Light, ThemeChoice::Auto];

    /// The choice as the settings file names it.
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

/// The colours Comet draws in, Comet's `ColorTheme`. Each has a light and a dark flavour.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ColorTheme {
    #[default]
    Comet,
    Verdigris,
    Dracula,
}

impl ColorTheme {
    /// The colour themes, in the order Appearance lists them.
    pub const ALL: [ColorTheme; 3] = [ColorTheme::Comet, ColorTheme::Verdigris, ColorTheme::Dracula];

    /// The colour theme as the settings file names it.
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
    /// The thread's text, in points.
    pub font_size: f32,
    /// The font for everything but code, and the font for code, by family name. Empty for macOS's own.
    #[serde(default)]
    pub ui_font: String,
    #[serde(default)]
    pub code_font: String,
}

/// What a new tab starts an agent with.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDefaults {
    pub model: String,
    pub effort: Option<String>,
    pub permission_mode: String,
}

/// How threads start and run, whichever agent runs them.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSettings {
    /// The agent a new tab starts with.
    pub agent: String,
    /// What Enter does while the agent works: "steer" or "queue".
    pub follow_up: String,
    /// Whether an agent that can compacts a large thread that sat idle before its next turn.
    #[serde(default)]
    pub compact_idle: bool,
}

/// How a project shows in tabs and menus.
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
    /// What a new tab starts each agent with, by agent.
    pub agents: std::collections::HashMap<String, AgentDefaults>,
    /// By project folder.
    #[serde(default)]
    pub projects: std::collections::HashMap<String, ProjectSettings>,
}

/// An agent's version on this Mac, and whether a newer one is out.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentVersion {
    pub installed: Option<String>,
    pub latest: Option<String>,
    pub update_available: bool,
    /// Whether Comet can update it.
    pub updatable: bool,
}

/// The account an agent is signed in with.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct AgentAccount {
    pub email: Option<String>,
    pub organization: Option<String>,
    /// Such as "max" or "plus". Absent with an API key.
    pub plan: Option<String>,
    /// How the agent signs in when not with a subscription, such as "an API key".
    pub method: Option<String>,
}

/// Where an agent stands on this Mac.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum AgentState {
    /// Comet is still reading it.
    #[default]
    Checking,
    Ready,
    Missing,
    SignedOut,
    Installing,
    SigningIn,
    Updating,
}

/// How a plugin got into `~/.comet/plugins`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PluginKind {
    /// Comet installed it from its source.
    Installed,
    /// It links to a folder elsewhere, such as one its author works in.
    Linked,
    /// A folder made by hand, which Comet never changes.
    Local,
}

/// A plugin in `~/.comet/plugins`, as Settings lists it.
#[derive(Clone, Debug, Deserialize)]
pub struct PluginListing {
    pub name: String,
    pub kind: PluginKind,
    pub source: Option<String>,
    pub title: Option<String>,
    pub version: Option<String>,
    pub description: Option<String>,
    /// Why it cannot run, such as an API this Comet lacks.
    pub error: Option<String>,
    /// What Update would take, when it is newer: a version, or a commit for a git source.
    pub update: Option<String>,
    pub everywhere: bool,
    /// The project folders it is on in.
    pub projects: Vec<String>,
    /// The settings its manifest lists, and their values: as the user set them, else their defaults.
    pub settings: Vec<PluginSetting>,
    pub values: serde_json::Map<String, Value>,
    /// The keys of required settings that have no value yet.
    pub missing: Vec<String>,
}

/// A setting a plugin's manifest asks for.
#[derive(Clone, Debug, Deserialize)]
pub struct PluginSetting {
    pub key: String,
    pub title: String,
    pub description: Option<String>,
    #[serde(default)]
    pub required: bool,
    /// `string`, `text`, `boolean` or `select`.
    #[serde(rename = "type")]
    pub kind: String,
    /// What a `select` offers.
    #[serde(default)]
    pub options: Vec<String>,
}

/// An agent as the core knows it now: whether it is installed and signed in, its models and its plan usage.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    /// The agent's name, such as "Claude Code".
    pub name: String,
    pub state: AgentState,
    /// What to do about a state that is not ready, in one line.
    pub problem: Option<String>,
    pub version: Option<AgentVersion>,
    pub account: Option<AgentAccount>,
    /// The agent's models, with its default first. Empty until read.
    pub models: Vec<ModelOption>,
    /// What the agent can do beyond a conversation, such as "steer" or "rewind".
    pub features: Vec<String>,
    /// Absent until read, and when the account has no plan limits.
    pub usage: Option<PlanUsage>,
    /// Why the agent could not read plan usage, in one line.
    pub usage_problem: Option<String>,
    /// The page a sign-in that runs waits on, so the user can open it again after closing it.
    pub sign_in_link: Option<String>,
}

/// Incremental update to one agent. `None` leaves the existing field alone; `Some(None)` clears it.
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

/// An MCP server an agent loads in a project.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub name: String,
    /// "connected", "failed", "needs-auth", "pending", "not-started" or "disabled".
    pub status: String,
    pub own_project: bool,
    pub target: Option<String>,
    #[serde(default)]
    pub tools: u32,
    pub error: Option<String>,
    /// Whether Comet can turn it on or off.
    pub toggleable: bool,
}

/// A model an agent offers the account.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    /// What a session is started with, such as "opus". "default" is the agent's own default.
    pub value: String,
    pub label: String,
    pub description: String,
    /// The model that runs, by name, when the label does not say: "Default" runs "Opus 5.5".
    pub runs: Option<String>,
    /// The effort levels the model takes, from least to most. Empty when it takes none.
    pub efforts: Vec<String>,
    /// The effort the agent uses when the tab sets none.
    pub default_effort: Option<String>,
    /// Whether the model has fast mode.
    pub fast: bool,
    /// The permission modes the model takes.
    pub permission_modes: Vec<String>,
    /// Whether the picker keeps the model behind "Show older models".
    #[serde(default)]
    pub older: bool,
}

/// How full a thread's context window is.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextReading {
    pub percent: f64,
    pub tokens: f64,
    pub max_tokens: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct TextEdit {
    pub before: String,
    pub after: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub output: String,
    pub is_error: bool,
    /// The user stopped the call while it ran, so it did not fail.
    #[serde(default)]
    pub stopped: bool,
}

/// A file a turn changed, without its diff.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ChangedFile {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

/// One question the agent asks, such as one of an AskUserQuestion call.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    /// The agent's own id for the question, when it gives one.
    #[serde(default)]
    pub id: Option<String>,
    pub header: String,
    pub question: String,
    pub options: Vec<QuestionOption>,
    pub multi_select: bool,
}

impl Question {
    /// What the answers name the question by: its id, else its words.
    pub fn key(&self) -> &str {
        self.id.as_deref().unwrap_or(&self.question)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct QuestionOption {
    pub label: String,
    pub description: Option<String>,
}

/// One plan usage window, such as the five-hour one.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub label: String,
    /// Percentage used, 0 to 100.
    pub percent: f64,
    pub resets_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct PlanUsage {
    pub windows: Vec<UsageWindow>,
}

/// One change to a plugin's UI tree. The plugin's code builds the tree in the core, and the app draws
/// each node with Comet's own component of that name.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum UiOp {
    Create { id: u64, #[serde(rename = "type")] kind: String },
    Text { id: u64, text: String },
    Set { id: u64, key: String, #[serde(default)] value: Value },
    Insert { parent: u64, id: u64, before: Option<u64> },
    Remove { parent: u64, id: u64 },
}

/// A view a plugin drew for a tab: a sidebar, a panel instance or a card, by its root node.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct DrawnView {
    pub id: String,
    pub title: String,
    pub plugin: String,
    pub root: u64,
}

/// What plugins show in a tab. The core keeps it and sends it whole on every change.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct TabLayout {
    pub sidebar: Option<DrawnView>,
    pub panels: Vec<DrawnView>,
    pub cards: Vec<DrawnView>,
}

/// One thing a plugin offers in the palette.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Contribution {
    pub id: String,
    pub title: String,
    /// For a command that runs on text, what to ask for.
    pub input: Option<String>,
}

/// What the plugins on in a project let the user start.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct PluginContributions {
    pub panels: Vec<Contribution>,
    pub commands: Vec<Contribution>,
}

/// A setup a plugin offers, and the project it opens in.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ProjectSetup {
    pub project: String,
    pub id: String,
    pub title: String,
}

/// A pull request a thread search can match.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ThreadPullRequest {
    pub number: u32,
    pub title: String,
    pub url: String,
}

/// A past thread of a project, which a tab can continue.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    /// The agent's session id, which resumes the thread.
    pub id: String,
    /// The agent the thread ran on, which a tab that resumes it runs.
    pub agent: String,
    pub title: String,
    pub branch: Option<String>,
    /// The pull request of the thread's branch, when `gh` finds one.
    pub pr: Option<ThreadPullRequest>,
    /// Milliseconds since the epoch.
    pub updated_at: f64,
    /// The folder the thread runs in: the project's own, or the matching one in another checkout of its repo.
    pub project: String,
    /// The id of the thread this one was forked from, on the same agent.
    pub forked_from: Option<String>,
}

/// A checkout of a project's repo. `path` is the folder in it that matches the project.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Worktree {
    pub path: String,
    /// The branch checked out. None on a detached HEAD.
    pub branch: Option<String>,
    /// Whether this is the repo's main checkout.
    pub main: bool,
}

/// Commits ahead of and behind the upstream branch.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Upstream {
    pub ahead: u32,
    pub behind: u32,
}

/// Uncommitted changes against HEAD, untracked files included.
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

/// The branch's pull request, when `gh` finds one.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct PullRequest {
    pub number: u32,
    pub title: String,
    pub url: String,
    /// "OPEN", "CLOSED" or "MERGED".
    pub state: String,
    pub draft: bool,
    pub checks: Checks,
}

/// The project's Git checkout.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Space {
    pub root: String,
    pub branch: String,
    /// Set when the project is in a worktree.
    pub worktree: Option<SpaceWorktree>,
    pub upstream: Option<Upstream>,
    /// None when Git could not say.
    pub changes: Option<Changes>,
    pub pr: Option<PullRequest>,
}

/// What removing a worktree would lose.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct WorktreeLosses {
    /// How many files in all of the worktree have uncommitted work. None when Git could not say.
    pub uncommitted: Option<usize>,
    /// Whether files that Git ignores go too.
    pub ignored: bool,
    /// The branch checked out, which stays with its commits. None on a detached HEAD or a branch with no commit.
    pub branch: Option<String>,
    /// Without a branch, how many commits no branch, tag or remote branch has. None when Git could not say.
    pub commits: Option<usize>,
    /// The repos inside the worktree, which go with their commits, by path.
    #[serde(default)]
    pub repos: Vec<String>,
}

/// Where a worktree's repo keeps its main checkout.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct SpaceWorktree {
    /// The folder in the main checkout that matches the project.
    pub main: String,
}

/// A subagent the agent started in a turn, sent whole each time it changes. It runs beside the thread.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Subagent {
    pub id: String,
    pub description: String,
    /// The kind of agent, such as "Explore".
    #[serde(rename = "type")]
    pub kind: Option<String>,
    /// The agent that runs it, when the thread's agent handed it work. Absent for the agent's own subagent.
    pub agent: Option<String>,
    /// The model it runs on, by name, when it is not the thread's.
    pub model: Option<String>,
    /// "running", "completed", "failed" or "stopped".
    pub status: String,
    pub started_at: f64,
    pub ended_at: Option<f64>,
    pub summary: Option<String>,
    #[serde(default)]
    pub tool_uses: u32,
    pub prompt: Option<String>,
    pub items: Vec<ThreadItem>,
}

/// A subagent's metadata without repeating its item list.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentMeta {
    pub id: String,
    pub description: String,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub status: String,
    pub started_at: f64,
    pub ended_at: Option<f64>,
    pub summary: Option<String>,
    #[serde(default)]
    pub tool_uses: u32,
    pub prompt: Option<String>,
}

/// Where a command's last run stands: "idle", "running", "exited" or "failed", which has its exit code.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CommandRun {
    pub state: String,
    pub code: Option<i32>,
}

/// A project's command, run in the background in its folder. Commands that share a group run together.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CommandInfo {
    pub id: String,
    pub name: String,
    pub command: String,
    pub group: Option<String>,
    pub run: CommandRun,
}

/// A file in a project that defines commands, such as a Procfile, and the commands found in it.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CommandSource {
    /// What the import menu calls it, such as "Procfile.dev" or "package.json".
    pub name: String,
    pub commands: Vec<FoundCommand>,
}

/// A command a project's file defines, for the command editor's import menu.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct FoundCommand {
    pub name: String,
    pub command: String,
}

/// A process in the command editor. `id` is the saved command it replaces, when it replaces one.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CommandProcess {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub command: String,
}

/// A skill or command an agent offers, or one of its own such as /compact.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    /// Its name, such as "pdf".
    pub name: String,
    pub description: String,
    /// What the command takes after its name, such as "<file>".
    pub argument_hint: Option<String>,
    /// Whether it is the agent's own command, rather than a skill.
    #[serde(default)]
    pub builtin: bool,
    /// Whether it lives in this project, rather than being available to every project.
    pub own_project: bool,
    /// The file that defines it, such as its SKILL.md, when known.
    pub path: Option<String>,
}

/// A file a thread or the checkout changed, with its unified diff. Empty for binary files.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct FileChange {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
    pub patch: String,
}

/// A file as the panel shows it. A binary file has no text, and a large one shows only its start. An
/// image has no text either: the app draws it from its path.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct FileView {
    pub path: String,
    pub text: Option<String>,
    #[serde(default)]
    pub binary: bool,
    /// An image the app can draw.
    #[serde(default)]
    pub image: bool,
    #[serde(default)]
    pub truncated: bool,
    /// No file is at the path.
    #[serde(default)]
    pub missing: bool,
}

/// An image sent with a message, as base64.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachment {
    pub media_type: String,
    pub data: String,
}

/// A message waiting for its turn: for the running one to end, or for what goes out before it.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct QueuedMessage {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub images: Vec<ImageAttachment>,
}

/// What a step did, which picks its icon. The core names it.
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

/// One item of a thread, shaped for drawing by the core. Items are told apart by id within their thread.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ThreadItem {
    /// A message that starts a turn. `at` is when it was sent, in milliseconds since the epoch.
    User {
        id: String,
        text: String,
        #[serde(default)]
        images: Vec<ImageAttachment>,
        at: Option<f64>,
        /// Sent into a turn that was still running.
        #[serde(default)]
        steered: bool,
        /// A steered message the agent has not taken in yet.
        #[serde(default)]
        waiting: bool,
        /// A turn the agent started itself. Its text says why.
        #[serde(default)]
        self_started: bool,
    },
    /// Assistant text. Text still streaming is not done. An interrupted reply was cut short by a steered message.
    Text {
        id: String,
        text: String,
        done: bool,
        at: Option<f64>,
        #[serde(default)]
        interrupted: bool,
    },
    Thinking { id: String, text: Option<String>, kind: StepKind, label: String },
    Tool {
        id: String,
        name: String,
        /// What the call was given, in short.
        summary: String,
        file: Option<String>,
        edits: Option<Vec<TextEdit>>,
        result: Option<ToolResult>,
        kind: StepKind,
        label: String,
    },
    /// A tool call waiting for the user's approval. It leaves the thread once answered.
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
    /// Questions Claude asks. They show in the composer, never in the thread.
    Question {
        id: String,
        request_id: String,
        questions: Vec<Question>,
        #[serde(default)]
        answered: bool,
    },
    Compaction { id: String, status: String, pre_tokens: Option<f64>, post_tokens: Option<f64>, error: Option<String> },
    /// The end of a turn.
    Result {
        id: String,
        duration_ms: f64,
        is_error: bool,
        #[serde(default)]
        stopped: bool,
    },
    Error { id: String, message: String },
    /// Something the agent says about the turn that is not its reply, such as a hook's note.
    Notice { id: String, text: String, warning: bool },
    /// The files a turn changed, added once the turn ends.
    Changes { id: String, files: Vec<ChangedFile> },
    /// What the agent showed with Comet's `show` tool, in place of the tool call.
    Visual { id: String, title: Option<String>, parts: Vec<VisualPart> },
    /// Where the thread was handed to another agent. The turns before it ran on `from`, and the turns after it run on `to`.
    Handoff { id: String, from: HandoffEnd, to: HandoffEnd },
}

/// One side of a handoff: the agent, and its model when the core knows it.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct HandoffEnd {
    pub agent: String,
    pub model: Option<String>,
}

/// One part of a visual. The core turns a table, a chart or a diagram into Markdown. A press of an
/// action sends its option as the user's next message.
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
}

/// A row of the thread as the core lays it out. Rows hold item ids.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ThreadRow {
    Item { id: String },
    /// Steps in a row. The last group of a running turn is live: it shows its latest step.
    Group { id: String, steps: Vec<String>, live: bool, summary: String },
    /// A finished turn's work, folded into one row. Its rows are items and groups.
    Fold { id: String, rows: Vec<ThreadRow>, duration_ms: Option<f64>, stopped: bool },
    /// The head of a running turn. `since` is when its message was sent.
    Working { id: String, since: Option<f64> },
}

impl ThreadRow {
    pub fn id(&self) -> &str {
        match self {
            ThreadRow::Item { id } | ThreadRow::Group { id, .. } | ThreadRow::Fold { id, .. } | ThreadRow::Working { id, .. } => id,
        }
    }
}

/// A change to a thread. An item replaces the item with the same id, or joins after the others.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind")]
pub enum ThreadEvent {
    #[serde(rename = "item")]
    Item { item: ThreadItem },
    /// More text for a text item still streaming.
    #[serde(rename = "text.delta")]
    TextDelta { id: String, delta: String },
    /// More text for a thinking item still streaming, optionally updating its heading label.
    #[serde(rename = "thought.delta")]
    ThoughtDelta {
        id: String,
        delta: String,
        #[serde(default)]
        label: Option<String>,
    },
    /// Items the agent took back, such as a reply it replaced with another.
    #[serde(rename = "items.remove")]
    ItemsRemove { ids: Vec<String> },
    #[serde(rename = "status")]
    Status { busy: bool },
    #[serde(rename = "context")]
    Context { reading: ContextReading },
    /// The model that runs, as the session reports it.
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
    /// The commands running in the background now, sent whole each time the set changes.
    #[serde(rename = "background")]
    Background { tasks: Vec<BackgroundTask> },
    /// The user asked the turn to stop, at `since`. `unresponsive` once the agent has not stopped in time. The turn's end clears it.
    #[serde(rename = "stopping")]
    Stopping { since: f64, unresponsive: bool },
    /// A request to the API failed and the agent tries again. More output or a status clears it.
    #[serde(rename = "retry")]
    Retry(Retry),
    /// An event the app does not read yet.
    #[serde(other)]
    Other,
}

/// A failed request to the API that the agent tries again, as attempt `attempt` of `max_retries`, after `delay_ms`.
/// A retry without `max_retries` has no limit.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Retry {
    pub attempt: u32,
    pub max_retries: Option<u32>,
    pub delay_ms: f64,
    /// Why the request failed.
    pub error: String,
}

/// A command the agent left running in the background, such as a long review or a dev server.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTask {
    pub id: String,
    /// What it runs, as Claude Code describes it.
    pub label: String,
    /// When Comet first saw it, in milliseconds since the epoch.
    pub started_at: f64,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
pub enum CoreMessage {
    #[serde(rename = "settings")]
    Settings { settings: CometSettings },
    /// The window's saved tabs, sent on connect, and after a save that listed a tab the core could not take.
    #[serde(rename = "tabs")]
    Tabs { tabs: Vec<TabInfo>, active: Option<String> },
    /// Folders tabs have opened, most recent first.
    #[serde(rename = "recent")]
    Recent { projects: Vec<String> },
    /// The saved pane widths, sent once on connect, before the tabs.
    #[serde(rename = "widths")]
    Widths { widths: PaneWidths },
    /// Every agent as the core knows it now, sent whole each time one changes.
    #[serde(rename = "agents")]
    Agents { agents: Vec<AgentInfo> },
    /// Incremental update to one agent's state, account, models, or plan usage.
    #[serde(rename = "agent.patch")]
    AgentPatch {
        #[serde(flatten)]
        patch: AgentPatch,
    },
    /// A closed tab to add back at `index`.
    #[serde(rename = "tab.reopened")]
    TabReopened { tab: TabInfo, index: usize },
    /// A tab's new name, from a plugin's thread or a rename.
    #[serde(rename = "tab.title")]
    TabTitle {
        #[serde(rename = "tabId")]
        tab_id: String,
        title: String,
    },
    /// A tab's new permission mode, which its agent switched to by itself.
    #[serde(rename = "tab.mode", rename_all = "camelCase")]
    TabMode { tab_id: String, permission_mode: String },
    /// The session a tab's thread runs in, and the agent it runs on. Both are absent until the thread's first message starts one.
    #[serde(rename = "thread.session", rename_all = "camelCase")]
    ThreadSession {
        tab_id: String,
        #[serde(default)]
        session_id: Option<String>,
        #[serde(default)]
        agent: Option<String>,
    },
    /// A copy of a tab's session, on the same agent, which the app opens in a new tab beside it.
    #[serde(rename = "thread.forked", rename_all = "camelCase")]
    ThreadForked { tab_id: String, agent: String, thread_id: String, title: String },
    /// A tab's thread went back to before one of the user's messages, which goes back in the composer.
    #[serde(rename = "thread.rewound", rename_all = "camelCase")]
    ThreadRewound { tab_id: String, message_id: String },
    /// The branch a tab's thread last ran on. Absent when it has not run on one.
    #[serde(rename = "thread.branch", rename_all = "camelCase")]
    ThreadBranch {
        tab_id: String,
        #[serde(default)]
        branch: Option<String>,
    },
    /// A message that did not go out. With `new_worktree`, sending it again asks for a worktree again.
    #[serde(rename = "session.unsent", rename_all = "camelCase")]
    SessionUnsent { tab_id: String, text: String, images: Vec<ImageAttachment>, new_worktree: bool },
    /// A tab's first message does not go out in a new worktree, as it was sent to. With `again`, the next one asks for one.
    #[serde(rename = "worktree.waitEnded", rename_all = "camelCase")]
    WorktreeWaitEnded { tab_id: String, again: bool },
    /// What removing the worktree a tab works in would lose.
    #[serde(rename = "worktree.losses", rename_all = "camelCase")]
    WorktreeLosses {
        tab_id: String,
        #[serde(flatten)]
        losses: WorktreeLosses,
        #[serde(default)]
        req_id: Option<String>,
    },
    /// The worktree a tab worked in is gone, so the tab closes.
    #[serde(rename = "worktree.removed", rename_all = "camelCase")]
    WorktreeRemoved { tab_id: String },
    /// A tab moved to the folder `project`: as `tab.move` asked, into its new worktree, or with its thread.
    #[serde(rename = "tab.moved", rename_all = "camelCase")]
    TabMoved { tab_id: String, project: String },
    #[serde(rename = "session.event")]
    SessionEvent {
        #[serde(rename = "tabId")]
        tab_id: String,
        event: ThreadEvent,
    },
    /// A thread read back from its agent's transcript, in one message.
    #[serde(rename = "session.history")]
    SessionHistory {
        #[serde(rename = "tabId")]
        tab_id: String,
        items: Vec<ThreadItem>,
        context: Option<ContextReading>,
        /// The id of the thread it was forked from, on the same agent.
        #[serde(rename = "forkedFrom")]
        forked_from: Option<String>,
        #[serde(default)]
        rows: Option<Vec<ThreadRow>>,
    },
    /// A tab's thread as rows, sent after its history and whenever an event changes them.
    #[serde(rename = "session.rows")]
    SessionRows {
        #[serde(rename = "tabId")]
        tab_id: String,
        rows: Vec<ThreadRow>,
    },
    /// Tail suffix patch for a tab's thread rows from index `from` onward.
    #[serde(rename = "session.rows.patch")]
    SessionRowsPatch {
        #[serde(rename = "tabId")]
        tab_id: String,
        from: usize,
        rows: Vec<ThreadRow>,
    },
    /// Something read about a project, decoded directly into its part variant.
    #[serde(rename = "project")]
    Project {
        project: String,
        #[serde(flatten)]
        data: ProjectData,
    },
    /// An agent's MCP servers in a project. None when the agent could not be asked.
    #[serde(rename = "mcp")]
    Mcp { project: String, agent: String, servers: Option<Vec<McpServer>> },
    #[serde(rename = "terminal.output")]
    TerminalOutput { id: String, data: String },
    /// Binary PTY output decoded from a WebSocket binary frame (`[1][id_len][id][bytes]`).
    #[serde(skip)]
    TerminalBytes { id: String, data: Vec<u8> },
    /// The shell ended, by itself or killed by a signal.
    #[serde(rename = "terminal.exit")]
    TerminalExit { id: String, code: i32, killed: bool },
    /// The files a tab's thread changed, in a Review scope.
    #[serde(rename = "review")]
    Review {
        #[serde(rename = "tabId")]
        tab_id: String,
        scope: String,
        #[serde(default)]
        rev: Option<String>,
        #[serde(default)]
        unchanged: bool,
        files: Vec<FileChange>,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    /// A file read for the panel, for the `path` that was asked for.
    #[serde(rename = "file")]
    File {
        project: String,
        path: String,
        file: FileView,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    /// The absolute path of the file a reply named, for the `path` that `file.find` asked for.
    #[serde(rename = "file.found")]
    FileFound {
        project: String,
        path: String,
        file: String,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    /// The answer to `files.search`, with the query it answers: paths relative to the project, best match first.
    #[serde(rename = "files.found")]
    FilesFound {
        project: String,
        query: String,
        paths: Vec<String>,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    /// Changes to a plugin's UI. With `reset`, they replace every node the app holds for the plugin.
    #[serde(rename = "plugin.ops")]
    PluginOps {
        plugin: String,
        ops: Vec<UiOp>,
        #[serde(default)]
        reset: bool,
    },
    /// What plugins show in a tab, sent whole on every change.
    #[serde(rename = "layout")]
    Layout {
        #[serde(rename = "tabId")]
        tab_id: String,
        layout: TabLayout,
    },
    /// A panel instance opened, so the app brings it to the front and opens the view pane.
    #[serde(rename = "panel.show")]
    PanelShow {
        #[serde(rename = "tabId")]
        tab_id: String,
        id: String,
    },
    /// A tab's agent opened a file, so it shows in the tab's view pane, at `line`. `path` is absolute.
    #[serde(rename = "file.show", rename_all = "camelCase")]
    FileShow { tab_id: String, path: String, line: Option<u32> },
    /// A tab's agent opened a diff, so Review shows in the tab's view pane, over `scope`, and reads its
    /// changes again. `path`, as Review lists it, is the file to scroll to.
    #[serde(rename = "review.show", rename_all = "camelCase")]
    ReviewShow { tab_id: String, scope: String, path: Option<String> },
    /// Setups across projects, each with the project it opens in.
    #[serde(rename = "setups")]
    Setups {
        setups: Vec<ProjectSetup>,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    /// A tab's queued messages, sent whole on each change. `held` means they wait until the user resumes them.
    #[serde(rename = "queue")]
    Queue {
        #[serde(rename = "tabId")]
        tab_id: String,
        messages: Vec<QueuedMessage>,
        held: bool,
    },
    /// Something failed. `message` says what in one line, and `detail`, when given, holds the cause.
    #[serde(rename = "error")]
    Error {
        message: String,
        #[serde(default)]
        detail: Option<String>,
        #[serde(default, rename = "reqId")]
        req_id: Option<String>,
    },
    /// A short message for the user, such as a plugin's toast.
    #[serde(rename = "notice")]
    Notice { message: String },
    /// The plugins in `~/.comet/plugins`, sent whole after each change to them.
    #[serde(rename = "plugins")]
    Plugins { plugins: Vec<PluginListing> },
    /// A message the app does not read yet. The core sends several on connect.
    #[serde(other)]
    Other,
}

/// Typed project payload flattened into `CoreMessage::Project`.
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
            _ => Ok(ProjectData::Other),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "type")]
pub enum ClientMessage {
    /// Reads the agents. The core answers with `agents`, again as it learns more.
    #[serde(rename = "agents.get")]
    AgentsGet,
    /// Reads every agent's plan usage again. The core answers with `agents`.
    #[serde(rename = "usage.get")]
    UsageGet,
    /// Changes the named settings. The core saves them and sends them back.
    #[serde(rename = "settings.update")]
    SettingsUpdate { change: Value },
    /// Updates an agent to its newest version. The core answers with `agents` once done.
    #[serde(rename = "agent.update")]
    AgentUpdate { agent: String },
    /// Installs an agent on this Mac. The core answers with `agents` as it goes.
    #[serde(rename = "agent.install")]
    AgentInstall { agent: String },
    /// Starts an agent's sign-in, which opens in the browser. The core answers with `agents` once it ends.
    #[serde(rename = "agent.signIn")]
    AgentSignIn { agent: String },
    /// Stops an agent's install or sign-in. The core answers with `agents`, as the agent was before.
    #[serde(rename = "agent.cancel")]
    AgentCancel { agent: String },
    /// Reads an agent's MCP servers in the project. The core answers with `mcp`, again as they connect.
    #[serde(rename = "mcp.get")]
    McpGet { project: String, agent: String },
    /// Turns one of an agent's MCP servers on or off. The agent keeps the choice.
    #[serde(rename = "mcp.toggle")]
    McpToggle { project: String, agent: String, name: String, enabled: bool },
    /// Reopens the tab closed last. The core answers with `tab.reopened`.
    #[serde(rename = "tab.reopen")]
    TabReopen,
    /// Sends a message. While the agent works, `followUp` says whether it steers the turn or waits in the queue.
    /// With `newWorktree`, the tab first moves into a worktree made for its thread.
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
    },
    /// Asks for one part of what the core reads about a project. The core answers with `project`.
    #[serde(rename = "project.get")]
    ProjectGet { project: String, part: String },
    /// Moves a tab whose thread has not started into another folder. The core answers with `tab.moved`.
    #[serde(rename = "tab.move", rename_all = "camelCase")]
    TabMove { tab_id: String, project: String },
    /// Asks what removing the worktree a tab works in would lose. The core answers with `worktree.losses`.
    #[serde(rename = "worktree.check", rename_all = "camelCase")]
    WorktreeCheck {
        tab_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    /// Removes the worktree a tab works in, with what is uncommitted in it. The core answers with `worktree.removed`.
    #[serde(rename = "worktree.remove", rename_all = "camelCase")]
    WorktreeRemove { tab_id: String },
    /// Replaces the commands in `replacing` with `processes`. One process saves as a plain command called
    /// `name`, several as a group called `name`.
    #[serde(rename = "commands.save")]
    CommandsSave { project: String, name: String, processes: Vec<CommandProcess>, replacing: Vec<String> },
    #[serde(rename = "commands.remove")]
    CommandsRemove { project: String, ids: Vec<String> },
    #[serde(rename = "commands.run")]
    CommandsRun { project: String, ids: Vec<String> },
    #[serde(rename = "commands.stop")]
    CommandsStop { project: String, ids: Vec<String> },
    /// Finds files in the project whose path matches `query`, for an @ mention. The core answers with `files.found`.
    #[serde(rename = "files.search")]
    FilesSearch {
        project: String,
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    /// Asks for what plugins show in a saved tab. The core answers with `layout`.
    #[serde(rename = "layout.get", rename_all = "camelCase")]
    LayoutGet { tab_id: String },
    /// Opens a panel instance in a saved tab, or brings the open one to the front.
    #[serde(rename = "panel.open", rename_all = "camelCase")]
    PanelOpen { tab_id: String, panel: String },
    #[serde(rename = "panel.close", rename_all = "camelCase")]
    PanelClose { tab_id: String, id: String },
    /// Lays a saved tab out as a setup says: its sidebar and panels.
    #[serde(rename = "setup.open", rename_all = "camelCase")]
    SetupOpen { tab_id: String, setup: String },
    /// Lists the setups of every project with plugins on, `project`'s first. The core answers with `setups`.
    #[serde(rename = "setups.get")]
    SetupsGet {
        project: String,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    /// Cancels an in-flight correlated request identified by `reqId`.
    #[serde(rename = "cancel")]
    Cancel {
        #[serde(rename = "reqId")]
        req_id: String,
    },
    /// Runs a plugin command for a saved tab.
    #[serde(rename = "plugin.command", rename_all = "camelCase")]
    PluginCommand {
        tab_id: String,
        command: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<String>,
    },
    /// Runs a handler a plugin's node holds, such as a button's onClick.
    #[serde(rename = "plugin.event")]
    PluginEvent { plugin: String, handler: u64, args: Vec<Value> },
    /// Starts every plugin again from its files, such as after an edit, and lays out every tab again.
    #[serde(rename = "plugins.reload")]
    PluginsReload,
    /// Reads the plugins. The core answers with `plugins`.
    #[serde(rename = "plugins.get")]
    PluginsGet,
    /// Installs a plugin from an npm name, a git URL, a tarball or a folder.
    #[serde(rename = "plugin.add")]
    PluginAdd { source: String },
    /// Removes a plugin Comet installed or linked.
    #[serde(rename = "plugin.remove")]
    PluginRemove { name: String },
    /// Updates installed plugins, those named or else all.
    #[serde(rename = "plugins.update")]
    PluginsUpdate {
        #[serde(skip_serializing_if = "Option::is_none")]
        names: Option<Vec<String>>,
    },
    /// Saves one of a plugin's settings. An empty value clears it.
    #[serde(rename = "plugin.setting")]
    PluginSetting { name: String, key: String, value: Value },
    /// Turns a plugin on or off in a project, or everywhere without one.
    #[serde(rename = "plugin.toggle")]
    PluginToggle {
        name: String,
        on: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        project: Option<String>,
    },
    /// Starts a terminal's shell, unless one runs under this id.
    #[serde(rename = "terminal.open")]
    TerminalOpen { id: String, cols: usize, rows: usize },
    #[cfg_attr(not(test), allow(dead_code))]
    #[serde(rename = "terminal.input")]
    TerminalInput { id: String, data: String },
    /// The app took in this many more bytes of a terminal's output.
    #[cfg_attr(not(test), allow(dead_code))]
    #[serde(rename = "terminal.taken")]
    TerminalTaken { id: String, bytes: usize },
    #[serde(rename = "terminal.resize")]
    TerminalResize { id: String, cols: usize, rows: usize },
    /// The files a tab's thread changed, in a Review scope. The core answers with `review`.
    #[serde(rename = "review.get", rename_all = "camelCase")]
    ReviewGet {
        tab_id: String,
        scope: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rev: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    /// Finds the file a reply names, as the reply wrote it. The core answers with `file.found`.
    #[serde(rename = "file.find")]
    FileFind {
        project: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    /// Reads a file to show in the panel. The core answers with `file`.
    #[serde(rename = "file.read")]
    FileRead {
        project: String,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "reqId")]
        req_id: Option<String>,
    },
    /// Opens a file in the editor. A relative path is in the project.
    #[serde(rename = "file.open")]
    FileOpen {
        project: String,
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        line: Option<u32>,
    },
    /// Starts a fresh session in a tab, as /clear asks.
    #[serde(rename = "thread.clear", rename_all = "camelCase")]
    ThreadClear { tab_id: String },
    /// Names a tab and its session. It runs no turn, so a running one goes on.
    #[serde(rename = "thread.rename", rename_all = "camelCase")]
    ThreadRename { tab_id: String, title: String },
    /// Copies a tab's session into a new one, ending with the turn of `message_id` when given. The core answers with `thread.forked`.
    #[serde(rename = "thread.fork", rename_all = "camelCase")]
    ThreadFork {
        tab_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
    },
    /// Takes a tab's thread back to before one of the user's messages. With `restore_files`, the files Claude's tools changed since go back too.
    #[serde(rename = "thread.rewind", rename_all = "camelCase")]
    ThreadRewind { tab_id: String, message_id: String, restore_files: bool },
    /// Deletes a tab's session from this Mac, after stopping a running turn. The tab starts afresh.
    #[serde(rename = "thread.delete", rename_all = "camelCase")]
    ThreadDelete { tab_id: String },
    /// Continues a past thread in a tab that has not started one, on the agent it ran on.
    #[serde(rename = "thread.resume", rename_all = "camelCase")]
    ThreadResume { tab_id: String, agent: String, thread_id: String },
    #[serde(rename = "session.interrupt", rename_all = "camelCase")]
    SessionInterrupt { tab_id: String },
    /// Ends a turn that did not stop when asked. Its session closes, and the next message starts a new one on the thread.
    #[serde(rename = "session.forceStop", rename_all = "camelCase")]
    SessionForceStop { tab_id: String },
    /// Switches the tab's project back to the branch its thread last ran on. The core then sends the project's Space to every client.
    #[serde(rename = "branch.restore", rename_all = "camelCase")]
    BranchRestore { tab_id: String },
    #[serde(rename = "permission.answer", rename_all = "camelCase")]
    PermissionAnswer { tab_id: String, request_id: String, answer: String },
    /// Answers Claude's questions, by question text. Without `answers`, the user dismissed them.
    #[serde(rename = "question.answer", rename_all = "camelCase")]
    QuestionAnswer {
        tab_id: String,
        request_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        answers: Option<std::collections::BTreeMap<String, String>>,
    },
    /// Sends a queued message now.
    #[serde(rename = "queue.send", rename_all = "camelCase")]
    QueueSend { tab_id: String, id: String },
    #[serde(rename = "queue.remove", rename_all = "camelCase")]
    QueueRemove { tab_id: String, id: String },
    /// Sends a paused queue again.
    #[serde(rename = "queue.resume", rename_all = "camelCase")]
    QueueResume { tab_id: String },
    /// Stops commands Claude left running in the background in a tab.
    #[serde(rename = "tasks.stop", rename_all = "camelCase")]
    TasksStop { tab_id: String, ids: Vec<String> },
    /// Comet's window gained or lost focus. Plugins hear which of their views are on screen.
    #[serde(rename = "window.focus")]
    WindowFocus { focused: bool },
    /// The window's tabs, in order, sent whenever they change.
    #[serde(rename = "tabs.save")]
    TabsSave {
        tabs: Vec<TabInfo>,
        #[serde(skip_serializing_if = "Option::is_none")]
        active: Option<String>,
    },
    /// The pane widths, sent when a drag on a pane's edge ends.
    #[serde(rename = "widths.save")]
    WidthsSave { widths: PaneWidths },
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    /// One fixture list as JSON, printed by Bun from the TypeScript that the typecheck holds to the protocol.
    fn fixtures(name: &str) -> Vec<Value> {
        printed("fixtures", name)
    }

    /// A list `protocol/src/<module>.ts` exports, as JSON, printed by Bun.
    fn printed(module: &str, name: &str) -> Vec<Value> {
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
    fn decodes_every_core_fixture() {
        for (value, message) in fixtures("CORE_MESSAGES").iter().zip(core_messages()) {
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
        let history = messages.iter().find_map(|m| if let CoreMessage::SessionHistory { forked_from, .. } = m { Some(forked_from) } else { None }).expect("a history fixture");
        assert_eq!(history.as_deref(), Some("s0"));
        let threads = messages
            .iter()
            .find_map(|m| match m {
                CoreMessage::Project { data: ProjectData::Threads(threads), .. } => Some(threads),
                _ => None,
            })
            .expect("a threads fixture");
        assert_eq!(threads.iter().map(|t| t.forked_from.as_deref()).collect::<Vec<_>>(), [None, Some("s0")]);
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
            ClientMessage::SettingsUpdate { change: serde_json::json!({ "appearance": { "theme": "auto" }, "threads": { "agent": "codex" }, "agent": { "id": "claude", "defaults": { "effort": null } } }) },
            ClientMessage::AgentUpdate { agent: "claude".into() },
            ClientMessage::AgentInstall { agent: "antigravity".into() },
            ClientMessage::AgentSignIn { agent: "antigravity".into() },
            ClientMessage::AgentCancel { agent: "antigravity".into() },
            ClientMessage::McpGet { project: "/Users/me/code/web".into(), agent: "codex".into() },
            ClientMessage::McpToggle { project: "/Users/me/code/web".into(), agent: "codex".into(), name: "github".into(), enabled: false },
            ClientMessage::TabReopen,
            ClientMessage::TabsSave { tabs, active },
            ClientMessage::WidthsSave { widths: PaneWidths { sidebar: Some(280.5), session: Some(640.5) } },
            ClientMessage::SessionSend { tab_id: "tab-1".into(), text: "Add a test".into(), images: vec![], follow_up: Some("queue".into()), new_worktree: false },
            ClientMessage::SessionSend { tab_id: "tab-1".into(), text: "Hi".into(), images: vec![ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() }], follow_up: None, new_worktree: false },
            ClientMessage::SessionSend { tab_id: "tab-2".into(), text: "Add tests for the login form".into(), images: vec![], follow_up: None, new_worktree: true },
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
            ClientMessage::ThreadFork { tab_id: "tab-1".into(), message_id: None },
            ClientMessage::ThreadFork { tab_id: "tab-1".into(), message_id: Some("u1".into()) },
            ClientMessage::ThreadRewind { tab_id: "tab-1".into(), message_id: "u2".into(), restore_files: true },
            ClientMessage::ThreadDelete { tab_id: "tab-1".into() },
            ClientMessage::LayoutGet { tab_id: "tab-1".into() },
            ClientMessage::PanelOpen { tab_id: "tab-1".into(), panel: "support.inbox".into() },
            ClientMessage::PanelClose { tab_id: "tab-1".into(), id: "support.conversation?id=1001".into() },
            ClientMessage::SetupOpen { tab_id: "tab-1".into(), setup: "support.triage".into() },
            ClientMessage::SetupsGet { project: "/Users/me/code/web".into(), req_id: None },
            ClientMessage::PluginCommand { tab_id: "tab-1".into(), command: "support.search".into(), input: Some("refund".into()) },
            ClientMessage::PluginEvent { plugin: "support".into(), handler: 3, args: vec![serde_json::json!("hi")] },
            ClientMessage::PluginsReload,
            ClientMessage::TerminalOpen { id: "term-1".into(), cols: 80, rows: 24 },
            ClientMessage::TerminalInput { id: "term-1".into(), data: "ls\r".into() },
            ClientMessage::TerminalTaken { id: "term-1".into(), bytes: 32768 },
            ClientMessage::TerminalResize { id: "term-1".into(), cols: 100, rows: 30 },
            ClientMessage::ReviewGet { tab_id: "tab-1".into(), scope: "git".into(), rev: None, req_id: None },
            ClientMessage::FileFind { project: "/Users/me/code/web".into(), path: "login.ts".into(), req_id: None },
            ClientMessage::FileRead { project: "/Users/me/code/web".into(), path: "src/login.ts".into(), req_id: None },
            ClientMessage::FileOpen { project: "/Users/me/code/web".into(), path: "src/login.ts".into(), line: Some(12) },
            ClientMessage::WindowFocus { focused: false },
            ClientMessage::PluginsGet,
            ClientMessage::PluginAdd { source: "github:someone/comet-plugin-reviews".into() },
            ClientMessage::PluginRemove { name: "reviews".into() },
            ClientMessage::PluginsUpdate { names: Some(vec!["reviews".into()]) },
            ClientMessage::PluginToggle { name: "reviews".into(), on: true, project: Some("/Users/me/code/web".into()) },
            ClientMessage::PluginSetting { name: "reviews".into(), key: "repo".into(), value: "chatwoot/chatwoot".into() },
            ClientMessage::FilesSearch { project: "/Users/me/code/web".into(), query: "login".into(), req_id: Some("req-1".into()) },
            ClientMessage::FileFind { project: "/Users/me/code/web".into(), path: "login.ts".into(), req_id: Some("req-2".into()) },
            ClientMessage::FileRead { project: "/Users/me/code/web".into(), path: "src/login.ts".into(), req_id: Some("req-3".into()) },
            ClientMessage::ReviewGet { tab_id: "tab-1".into(), scope: "git".into(), rev: None, req_id: Some("req-4".into()) },
            ClientMessage::WorktreeCheck { tab_id: "tab-2".into(), req_id: Some("req-5".into()) },
            ClientMessage::SetupsGet { project: "/Users/me/code/web".into(), req_id: Some("req-6".into()) },
            ClientMessage::Cancel { req_id: "req-1".into() },
            ClientMessage::ReviewGet { tab_id: "tab-1".into(), scope: "git".into(), rev: Some("a:b".into()), req_id: Some("req-4".into()) },
        ];
        let encoded: Vec<Value> = ours.iter().map(|m| serde_json::to_value(m).unwrap()).collect();
        assert_eq!(encoded, fixtures("CLIENT_MESSAGES"));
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
    fn reads_a_thread_and_its_rows() {
        let messages = core_messages();
        let history = messages.iter().find_map(|m| match m {
            CoreMessage::SessionHistory { items, .. } => Some(items),
            _ => None,
        });
        let items = history.expect("a history fixture");
        assert!(matches!(&items[0], ThreadItem::User { steered: true, waiting: false, .. }));
        assert!(items.iter().any(|i| matches!(i, ThreadItem::User { steered: true, waiting: true, .. })));
        assert!(items.iter().any(|i| matches!(i, ThreadItem::Tool { kind: StepKind::Command, result: Some(_), .. })));
        assert!(items.iter().any(|i| matches!(i, ThreadItem::Tool { result: Some(r), .. } if r.is_error && r.stopped)));
        let rows = messages.iter().find_map(|m| match m {
            CoreMessage::SessionRows { rows, .. } => Some(rows),
            _ => None,
        });
        assert!(matches!(&rows.expect("a rows fixture")[1], ThreadRow::Fold { rows, duration_ms: Some(_), .. } if matches!(&rows[0], ThreadRow::Group { .. })));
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
