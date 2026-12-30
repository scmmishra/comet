use crate::appearance::LastAppearance;
use crate::protocol::{AppearanceSettings, AgentDefaults, AgentInfo, AgentPatch, ColorTheme, CometSettings, ModelOption, PlanUsage, ProjectSettings, ThemeChoice};

const DEFAULT_TEXT_SIZE: f32 = 14.0;
pub const DEFAULT_AGENT: &str = "claude";
pub const DEFAULT_MODEL: &str = "default";

#[derive(Default)]
pub struct Account {
    pub settings: Option<CometSettings>,
    pub last_appearance: LastAppearance,
    pub agents: Vec<AgentInfo>,
    /// The look the palette tries out, in place of the saved one.
    pub preview: Option<(ColorTheme, ThemeChoice)>,
}

impl Account {
    pub fn take_settings(&mut self, settings: CometSettings) {
        self.last_appearance.heard(&settings.appearance);
        self.settings = Some(settings);
    }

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

    fn appearance(&self) -> Option<&AppearanceSettings> {
        self.settings.as_ref().map(|s| &s.appearance).or(self.last_appearance.get())
    }

    pub fn font_families(&self) -> (String, String) {
        let (sans, mono) = crate::theme::FAMILIES;
        let pick = |named: Option<&str>, system: &str| match named.map(str::trim).filter(|n| !n.is_empty()) {
            Some(named) => format!("{named}, {system}"),
            None => system.to_owned(),
        };
        let appearance = self.appearance();
        (pick(appearance.map(|a| a.ui_font.as_str()), sans), pick(appearance.map(|a| a.code_font.as_str()), mono))
    }

    pub fn project_label(&self, dir: &str) -> String {
        self.project(dir).and_then(|p| p.name.clone()).unwrap_or_else(|| crate::format::project_name(dir).to_owned())
    }

    pub fn project_color(&self, dir: &str) -> Option<&str> {
        self.project(dir).and_then(|p| p.color.as_deref())
    }

    pub fn project_icon(&self, dir: &str) -> Option<&str> {
        self.project(dir).and_then(|p| p.icon.as_deref())
    }

    fn project(&self, dir: &str) -> Option<&ProjectSettings> {
        self.settings.as_ref()?.projects.get(dir)
    }

    pub fn theme(&self) -> ThemeChoice {
        self.preview.map_or_else(|| self.saved_look().1, |(_, mode)| mode)
    }

    pub fn color_scheme(&self) -> rune::ColorScheme {
        match self.theme() {
            ThemeChoice::Auto => rune::ColorScheme::System,
            ThemeChoice::Light => rune::ColorScheme::Light,
            ThemeChoice::Dark => rune::ColorScheme::Dark,
        }
    }

    pub fn color_theme(&self) -> ColorTheme {
        self.preview.map_or_else(|| self.saved_look().0, |(theme, _)| theme)
    }

    pub fn saved_look(&self) -> (ColorTheme, ThemeChoice) {
        self.appearance().map_or((ColorTheme::Comet, ThemeChoice::Auto), |a| (a.color_theme, a.theme))
    }

    /// Takes a look before the core has saved it, so it shows with no wait for the answer.
    pub fn choose_look(&mut self, theme: ColorTheme, mode: ThemeChoice) {
        if let Some(settings) = &mut self.settings {
            (settings.appearance.color_theme, settings.appearance.theme) = (theme, mode);
        }
    }

    pub fn text_size(&self) -> f32 {
        self.appearance().map_or(DEFAULT_TEXT_SIZE, |a| a.font_size)
    }

    pub fn agent(&self, id: &str) -> Option<&AgentInfo> {
        self.agents.iter().find(|a| a.id == id)
    }

    pub fn model(&self, agent: &str, value: &str) -> Option<&ModelOption> {
        self.agent(agent)?.models.iter().find(|m| m.value == value)
    }

    pub fn can(&self, agent: &str, feature: &str) -> bool {
        self.agent(agent).is_some_and(|a| a.features.iter().any(|f| f == feature))
    }

    pub fn default_agent(&self) -> &str {
        self.settings.as_ref().map_or(DEFAULT_AGENT, |s| s.threads.agent.as_str())
    }

    pub fn defaults(&self, agent: &str) -> Option<&AgentDefaults> {
        self.settings.as_ref()?.agents.get(agent)
    }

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
