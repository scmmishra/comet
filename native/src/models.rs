
use crate::icons;
use crate::protocol::ModelOption;
use rune::Icon;
use rune_theme_opencode::icons as ic;

pub fn effort_label(effort: &str) -> String {
    let known = match effort {
        "low" => "Low",
        "medium" => "Medium",
        "high" => "High",
        "xhigh" => "Extra high",
        "max" => "Max",
        "ultra" => "Ultra",
        "minimal" => "Minimal",
        "none" => "None",
        other => {
            let mut letters = other.chars();
            return letters.next().map_or_else(String::new, |first| first.to_uppercase().chain(letters).collect());
        }
    };
    known.to_owned()
}

pub const PERMISSION: [(&str, &str, &str, &Icon); 5] = [
    ("plan", "Plan", "Plans first, and asks before it runs commands or changes files.", &ic::CHECKLIST),
    ("default", "Supervised", "Asks before commands and file changes.", &ic::LOCK),
    ("acceptEdits", "Auto-accept edits", "Makes edits, and asks before anything else.", &ic::EDIT),
    ("auto", "Auto", "Approves routine actions, asks about the rest.", &icons::SPARKLE),
    ("bypassPermissions", "Full access", "Edits and runs commands without asking.", &icons::SHIELD_OFF),
];

pub fn permission(mode: &str) -> (&'static str, &'static str, &'static Icon) {
    let named = |mode: &str| PERMISSION.iter().find(|p| p.0 == mode);
    let (_, label, description, icon) = named(mode).or_else(|| named("default")).expect("Supervised is in the list");
    (label, description, icon)
}

pub fn effort_for(option: &ModelOption, effort: Option<&str>) -> Option<String> {
    effort.filter(|e| option.efforts.iter().any(|x| x == e)).map(str::to_owned)
}

pub fn runs_fast(option: Option<&ModelOption>, picked: Option<bool>) -> bool {
    option.map_or(picked == Some(true), |o| o.fast && picked.unwrap_or(o.default_fast))
}

pub fn permission_modes(option: Option<&ModelOption>) -> impl Iterator<Item = &'static str> + '_ {
    PERMISSION.iter().map(|p| p.0).filter(move |mode| option.map_or(!matches!(*mode, "plan" | "auto"), |o| o.permission_modes.iter().any(|m| m == mode)))
}

pub fn permission_for(option: Option<&ModelOption>, mode: &str) -> String {
    if permission_modes(option).any(|m| m == mode) { mode } else { "default" }.to_owned()
}

pub fn option_label(option: &ModelOption) -> &str {
    option.runs.as_deref().unwrap_or(&option.label)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(value: &str, modes: &[&str]) -> ModelOption {
        ModelOption { value: value.into(), label: value.into(), description: String::new(), runs: None, efforts: vec!["low".into(), "high".into()], default_effort: None, fast: false, default_fast: false, permission_modes: modes.iter().map(|m| (*m).to_owned()).collect(), older: false }
    }

    #[test]
    fn a_mode_needs_a_model_that_takes_it() {
        let every = model("m", &["default", "acceptEdits", "auto", "bypassPermissions"]);
        let some = model("m", &["default", "acceptEdits", "bypassPermissions"]);
        assert_eq!(permission_for(Some(&every), "auto"), "auto");
        assert_eq!(permission_for(Some(&some), "auto"), "default");
        assert_eq!(permission_for(None, "auto"), "default");
        assert_eq!(permission_for(None, "acceptEdits"), "acceptEdits");
        assert_eq!(permission_modes(Some(&some)).collect::<Vec<_>>(), ["default", "acceptEdits", "bypassPermissions"]);
    }

    #[test]
    fn plan_mode_shows_where_a_model_takes_it_and_an_unknown_mode_reads_as_supervised() {
        let claude = model("m", &["plan", "default", "someday"]);
        assert_eq!(permission_modes(Some(&claude)).collect::<Vec<_>>(), ["plan", "default"]);
        assert_eq!(permission_for(Some(&claude), "plan"), "plan");
        assert_eq!(permission_for(Some(&model("m", &["default"])), "plan"), "default");
        assert_eq!(permission_for(None, "plan"), "default", "only a model that lists it");
        assert_eq!((permission("plan").0, permission("someday").0), ("Plan", "Supervised"));
    }

    #[test]
    fn names_the_model_that_runs_and_keeps_only_efforts_a_model_takes() {
        let mut default = model("default", &[]);
        assert_eq!(option_label(&default), "default");
        default.runs = Some("Opus 5.5".into());
        assert_eq!(option_label(&default), "Opus 5.5");
        assert_eq!(effort_for(&default, Some("high")).as_deref(), Some("high"));
        assert_eq!(effort_for(&default, Some("max")), None);
        assert_eq!(effort_label("ultra"), "Ultra");
        assert_eq!(effort_label("persistent-deliberation"), "Persistent-deliberation");
    }
}
