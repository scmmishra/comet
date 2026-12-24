
use crate::protocol::{ClientMessage, TabInfo};
use crate::shell::Comet;
use rune::{El, row};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement};
use rune_theme_opencode::icons as ic;

#[derive(Default)]
pub struct NewMenu {
    open: bool,
}

impl Comet {
    fn toggle_new_menu(&mut self) {
        self.new_menu.open = !self.new_menu.open;
        if let Some(project) = self.new_menu.open.then(|| self.workspace.active_tab().map(|t| t.project.clone())).flatten() {
            self.tell(ClientMessage::ProjectGet { project, part: "plugins".into() });
        }
    }
}

pub fn button(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let new_terminal = IconButton::new(&ic::PLUS).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Large).label("New terminal").help("New terminal").on_press(|s: &mut Comet, tx: &mut rune::Tx| s.new_terminal(tx)).build(k).preserve_focus_on_press(true).key("new-terminal");
    let arrow = IconButton::new(&ic::CHEVRON_DOWN).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Small).label("Open in the pane").help("Open in the pane").on_press(|s: &mut Comet| s.toggle_new_menu()).build(k);
    let mut menu = Menu::new("new-menu").trigger(arrow).open(s.new_menu.open).placement(Placement::BottomEnd).min_width(200.0).on_close(|s: &mut Comet| s.new_menu.open = false);
    menu = menu.item(MenuItem::new("New terminal").icon(&ic::TERMINAL).on_select_tx(|s: &mut Comet, tx| {
        s.new_menu.open = false;
        s.new_terminal(tx);
    }));
    let panels = s.projects.get(&tab.project).and_then(|p| p.plugins.as_ref()).map_or(&[][..], |o| o.panels.as_slice());
    if !panels.is_empty() {
        menu = menu.separator();
    }
    for panel in panels {
        let (tab_id, id) = (tab.id.clone(), panel.id.clone());
        menu = menu.item(MenuItem::new(panel.title.clone()).icon(&crate::icons::PANEL).on_select(move |s: &mut Comet| {
            s.new_menu.open = false;
            s.ask_plugin(ClientMessage::PanelOpen { tab_id: tab_id.clone(), panel: id.clone() });
        }));
    }
    row().key("new-button").items_center().child(new_terminal).child(menu.build(k, layer))
}

#[cfg(test)]
mod tests {
    use crate::core::Event;
    use crate::protocol::CoreMessage;
    use crate::shell::Comet;

    fn comet() -> Comet {
        let mut s = Comet::default();
        let messages = serde_json::json!([
            { "type": "tabs", "active": "t", "tabs": [{ "id": "t", "title": "Guide", "project": "/code/web", "terminals": [], "agent": "claude", "model": "default", "permissionMode": "auto" }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        let _ = s.sent();
        s
    }

    #[test]
    fn opening_the_menu_reads_what_the_projects_plugins_offer_and_closing_it_reads_nothing() {
        let mut s = comet();
        s.toggle_new_menu();
        assert!(s.new_menu.open);
        let sent = s.sent();
        assert!(sent.iter().any(|m| m["type"] == "project.get" && m["project"] == "/code/web" && m["part"] == "plugins"), "{sent:?}");
        s.toggle_new_menu();
        assert!(!s.new_menu.open);
        assert!(s.sent().is_empty());
    }

    #[test]
    fn the_button_draws_with_and_without_panels_on_offer() {
        let mut s = comet();
        let tab = s.workspace.tabs[0].clone();
        let k = crate::theme::kit(true);
        let _ = super::button(&s, &tab, k, &mut Vec::new());
        let offers = serde_json::json!({ "type": "project", "project": "/code/web", "part": "plugins", "value": { "panels": [{ "id": "reviews.branch", "title": "Branch guide" }], "setups": [], "commands": [] } });
        s.receive(Event::Message(serde_json::from_value(offers).unwrap())).unwrap();
        assert_eq!(s.projects.get("/code/web").and_then(|p| p.plugins.as_ref()).map(|o| o.panels.len()), Some(1));
        s.toggle_new_menu();
        let mut layer = Vec::new();
        let _ = super::button(&s, &tab, k, &mut layer);
        assert!(!layer.is_empty(), "the open menu draws in the layer");
    }
}
