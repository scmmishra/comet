//! What the core says about Comet's settings and the agents it runs.

use crate::appearance::LastAppearance;
use crate::protocol::{AppearanceSettings, AgentDefaults, AgentInfo, AgentPatch, ColorTheme, CometSettings, ModelOption, PlanUsage, ProjectSettings, ThemeChoice};

/// The thread's text size when none is known, as `DEFAULT_SETTINGS` has it.
const DEFAULT_TEXT_SIZE: f32 = 14.0;
/// The agent a tab runs before the settings arrive, the protocol's `DEFAULT_AGENT`.
pub const DEFAULT_AGENT: &str = "claude";
/// An agent's own default model, the protocol's `DEFAULT_MODEL`. Every agent lists it first.
pub const DEFAULT_MODEL: &str = "default";

#[derive(Default)]
pub struct Account {
    /// None until the core sends them, which it does first on connect.
    pub settings: Option<CometSettings>,
    pub last_appearance: LastAppearance,
    /// The agents Comet runs, in Comet's order. Empty until the core sends them.
    pub agents: Vec<AgentInfo>,
}

impl Account {
    pub fn take_settings(&mut self, settings: CometSettings) {
        self.last_appearance.heard(&settings.appearance);
        self.settings = Some(settings);
    }

    /// Applies an incremental update to one agent in `agents`.
    pub fn patch_agent(&mut self, patch: AgentPatch) {
        let Some(agent) = self.agents.iter_mut().find(|a| a.id == patch.id) else { return };
        if let Some(name) = patch.name {
            agent.name = name;
        }
        if let Some(state) = patch.state {
            agent.state = state;
        }
        if let Some(problem) = patch.problem {
            agent.problem = problem;
        }
        if let Some(version) = patch.version {
            agent.version = version;
        }
        if let Some(account) = patch.account {
            agent.account = account;
        }
        if let Some(models) = patch.models {
            agent.models = models;
        }
        if let Some(features) = patch.features {
            agent.features = features;
        }
        if let Some(usage) = patch.usage {
            agent.usage = usage;
        }
        if let Some(usage_problem) = patch.usage_problem {
            agent.usage_problem = usage_problem;
        }
        if let Some(sign_in_link) = patch.sign_in_link {
            agent.sign_in_link = sign_in_link;
        }
    }

    /// How Comet looks: as the settings say, or as they last said until the core sends them.
    fn appearance(&self) -> Option<&AppearanceSettings> {
        self.settings.as_ref().map(|s| &s.appearance).or(self.last_appearance.get())
    }

    /// The families for Rune's sans and mono slots: the fonts Settings named, falling back to macOS's own.
    pub fn font_families(&self) -> (String, String) {
        let (sans, mono) = crate::theme::FAMILIES;
        let pick = |named: Option<&str>, system: &str| match named.map(str::trim).filter(|n| !n.is_empty()) {
            Some(named) => format!("{named}, {system}"),
            None => system.to_owned(),
        };
        let appearance = self.appearance();
        (pick(appearance.map(|a| a.ui_font.as_str()), sans), pick(appearance.map(|a| a.code_font.as_str()), mono))
    }

    /// A project's name as Settings set it, else its folder's name.
    pub fn project_label(&self, dir: &str) -> String {
        self.project(dir).and_then(|p| p.name.clone()).unwrap_or_else(|| crate::format::project_name(dir).to_owned())
    }

    /// The colour Settings gave a project's mark, if any.
    pub fn project_color(&self, dir: &str) -> Option<&str> {
        self.project(dir).and_then(|p| p.color.as_deref())
    }

    /// The image Settings gave as a project's icon, as a path inside it, if any.
    pub fn project_icon(&self, dir: &str) -> Option<&str> {
        self.project(dir).and_then(|p| p.icon.as_deref())
    }

    fn project(&self, dir: &str) -> Option<&ProjectSettings> {
        self.settings.as_ref()?.projects.get(dir)
    }

    /// The chosen theme. A Comet that knows of none follows macOS, so a light Mac does not open dark.
    pub fn theme(&self) -> ThemeChoice {
        self.appearance().map_or(ThemeChoice::Auto, |a| a.theme)
    }

    /// The appearance macOS draws the window's own parts in, such as its buttons, menus and open panel. Auto leaves
    /// it to macOS, which `Cx::system_dark` then follows.
    pub fn color_scheme(&self) -> rune::ColorScheme {
        match self.theme() {
            ThemeChoice::Auto => rune::ColorScheme::System,
            ThemeChoice::Light => rune::ColorScheme::Light,
            ThemeChoice::Dark => rune::ColorScheme::Dark,
        }
    }

    /// The chosen colour theme, Comet's own when none is known.
    pub fn color_theme(&self) -> ColorTheme {
        self.appearance().map_or(ColorTheme::Comet, |a| a.color_theme)
    }

    /// The thread's text size, Comet's `--comet-text-size`.
    pub fn text_size(&self) -> f32 {
        self.appearance().map_or(DEFAULT_TEXT_SIZE, |a| a.font_size)
    }

    pub fn agent(&self, id: &str) -> Option<&AgentInfo> {
        self.agents.iter().find(|a| a.id == id)
    }

    /// One of an agent's models, by its value.
    pub fn model(&self, agent: &str, value: &str) -> Option<&ModelOption> {
        self.agent(agent)?.models.iter().find(|m| m.value == value)
    }

    /// Whether an agent can do something beyond a conversation, such as "rewind". An agent not read yet can do nothing.
    pub fn can(&self, agent: &str, feature: &str) -> bool {
        self.agent(agent).is_some_and(|a| a.features.iter().any(|f| f == feature))
    }

    /// The agent a new tab starts with.
    pub fn default_agent(&self) -> &str {
        self.settings.as_ref().map_or(DEFAULT_AGENT, |s| s.threads.agent.as_str())
    }

    /// What a new tab starts an agent with, once the settings have arrived.
    pub fn defaults(&self, agent: &str) -> Option<&AgentDefaults> {
        self.settings.as_ref()?.agents.get(agent)
    }

    /// An agent's plan usage, when it has plan limits and they have been read.
    pub fn usage(&self, agent: &str) -> Option<&PlanUsage> {
        self.agent(agent)?.usage.as_ref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{AgentState, CoreMessage};

    #[test]
    fn patch_agent_updates_and_clears_individual_fields() {
        let agents_msg: CoreMessage = serde_json::from_value(serde_json::json!({
            "type": "agents",
            "agents": [{
                "id": "claude",
                "name": "Claude Code",
                "state": "signed-out",
                "problem": "Sign in",
                "models": [],
                "features": [],
                "signInLink": "https://auth.example.com"
            }]
        }))
        .unwrap();
        let CoreMessage::Agents { agents } = agents_msg else { unreachable!() };
        let mut account = Account { agents, ..Default::default() };

        let patch_msg: CoreMessage = serde_json::from_value(serde_json::json!({
            "type": "agent.patch",
            "id": "claude",
            "state": "ready",
            "problem": null,
            "signInLink": null
        }))
        .unwrap();
        let CoreMessage::AgentPatch { patch } = patch_msg else { unreachable!() };
        account.patch_agent(patch);

        let claude = account.agent("claude").unwrap();
        assert_eq!(claude.state, AgentState::Ready);
        assert!(claude.problem.is_none());
        assert!(claude.sign_in_link.is_none());
        assert_eq!(claude.name, "Claude Code");
    }
}
