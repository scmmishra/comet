//! Where a tab's thread came from and what came from it, after T3 Code: the thread it was forked from, its forks,
//! and the subagents it started. The core keeps the thread each fork was copied from, and sends it with the
//! thread and the thread list. Names come from the project's thread list, which the tab in front reads.

use crate::protocol::{ClientMessage, TabInfo, ThreadSummary};
use crate::shell::Comet;
use rune::{El, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, Link, LinkVariant, Menu, MenuEntry, MenuItem, Placement};
use rune_theme_opencode::icons as ic;

#[derive(Default)]
pub struct Lineage {
    /// Whether the active tab's lineage menu is open.
    open: bool,
    /// The running subagent whose row shows its Stop, by id.
    stopping: Option<String>,
}

impl Comet {
    /// The thread a tab's thread was forked from: its id, and its entry when the project's thread list holds it.
    pub fn fork_source(&self, tab: &TabInfo) -> Option<(&str, Option<&ThreadSummary>)> {
        let id = self.threads.get(&tab.id)?.forked_from.as_deref()?;
        Some((id, self.listed(tab).into_iter().find(|thread| thread.id == id)))
    }

    /// The listed forks of a tab's thread.
    fn forks_of(&self, tab: &TabInfo) -> Vec<&ThreadSummary> {
        let Some(id) = self.threads.get(&tab.id).and_then(|thread| thread.session_id.as_deref()) else { return Vec::new() };
        self.listed(tab).into_iter().filter(|thread| thread.forked_from.as_deref() == Some(id)).collect()
    }

    /// The project's listed threads on the tab's agent. A fork runs on the agent of the thread it came from.
    fn listed(&self, tab: &TabInfo) -> Vec<&ThreadSummary> {
        self.projects.get(&tab.project).and_then(|p| p.threads.as_deref()).unwrap_or_default().iter().filter(|thread| thread.agent == tab.agent).collect()
    }
}

/// A link that opens a listed thread, in its tab if one has it open.
fn open_link(thread: &ThreadSummary, key: &str, k: &Kit) -> El {
    let open = thread.clone();
    Link::new(thread.title.clone())
        .variant(LinkVariant::Muted)
        .font(crate::theme::text(13.0))
        .truncate()
        .on_press(move |s: &mut Comet| s.open_thread(&open))
        .build(k)
        .key(key)
}

/// The line at the top of a forked thread. A source the thread list does not hold is named only as another thread.
pub fn forked_line(s: &Comet, tab: &TabInfo, k: &Kit) -> Option<El> {
    let (_, listed) = s.fork_source(tab)?;
    let source = match listed {
        Some(thread) => open_link(thread, "forked-from-link", k),
        None => text("another thread").font(crate::theme::text(13.0)).color(k.c.text_muted),
    };
    Some(
        row()
            .key("forked-from")
            .w_full()
            .min_w(0.0)
            .gap(6.0)
            .items_center()
            .child(icon(&ic::FORK, crate::icons::SIZE).color(k.c.icon_muted))
            .child(text("Forked from").font(crate::theme::text(13.0)).color(k.c.text_faint))
            .child(source),
    )
}

/// The source's name in the header, before the thread's own, which opens it. None when the thread list does not hold it.
pub fn source_link(s: &Comet, tab: &TabInfo, k: &Kit) -> Option<El> {
    let (_, Some(thread)) = s.fork_source(tab)? else { return None };
    Some(row().key("fork-source").min_w(0.0).shrink().gap(7.0).items_center().child(open_link(thread, "fork-source-link", k)).child(text("/").font(crate::theme::text(13.0)).color(k.c.text_faint)))
}

/// A menu item that opens a listed thread.
fn open_item(thread: &ThreadSummary) -> MenuItem {
    let open = thread.clone();
    MenuItem::new(thread.title.clone()).on_select(move |s: &mut Comet| {
        s.lineage.open = false;
        s.open_thread(&open);
    })
}

/// A running subagent's row, with a submenu that stops it. The core stops a delegated task, and the agent's
/// session its own subagents.
fn stoppable(item: MenuItem, tab: &str, id: &str, open: bool) -> MenuItem {
    let (tab, stop, shown) = (tab.to_owned(), id.to_owned(), id.to_owned());
    let stop = MenuItem::new("Stop").icon(&ic::STOP).key(format!("lineage-stop-{id}")).on_select(move |s: &mut Comet| {
        s.lineage.open = false;
        s.tell(ClientMessage::TasksStop { tab_id: tab.clone(), ids: vec![stop.clone()] });
    });
    item.badge("Running").submenu(vec![MenuEntry::item(stop)], open).submenu_min_width(0.0).on_submenu(move |s: &mut Comet, open| s.lineage.stopping = open.then(|| shown.clone()))
}

/// The header's lineage menu: the thread's source, its forks, and its subagents, with how many run. None for a
/// thread with none of them. A subagent opens nowhere, since the Subagents card shows what it did. A running one stops from its submenu.
pub fn menu(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let thread = s.threads.get(&tab.id)?;
    let source = s.fork_source(tab);
    let forks = s.forks_of(tab);
    if source.is_none() && forks.is_empty() && thread.subagents.is_empty() {
        return None;
    }
    let running = thread.subagents.iter().filter(|subagent| subagent.status == "running").count();
    let heading = if running > 0 { format!("Lineage · {running} running") } else { "Lineage".into() };
    let trigger = IconButton::new(&ic::FORK)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .label("Lineage")
        .help(heading.clone())
        .on_press(|s: &mut Comet| s.lineage.open = !s.lineage.open)
        .build(k)
        .key("lineage");
    let mut menu = Menu::new("lineage-menu").trigger(trigger).open(s.lineage.open).placement(Placement::BottomEnd).min_width(240.0).max_width(360.0).on_close(|s: &mut Comet| s.lineage.open = false).group_label(heading);
    if let Some((_, source)) = source {
        menu = menu.group_label("Forked from");
        menu = match source {
            Some(thread) => menu.item(open_item(thread).icon(&ic::FORK)),
            None => menu.item(MenuItem::new("Another thread").icon(&ic::FORK).on_select(|s: &mut Comet| s.lineage.open = false)),
        };
    }
    if !forks.is_empty() {
        menu = menu.group_label("Forks");
        for fork in forks {
            menu = menu.item(open_item(fork));
        }
    }
    if !thread.subagents.is_empty() {
        menu = menu.group_label("Subagents");
        for subagent in &thread.subagents {
            let item = MenuItem::new(crate::format::one_line(&subagent.description))
                .key(format!("lineage-subagent-{}", subagent.id))
                .lead(crate::agents::mark(subagent.agent.as_deref().unwrap_or(&tab.agent), 14.0, k));
            let stoppable_subagent = subagent.agent.is_some() || s.tab_can(&tab.id, "stop-subagents");
            menu = menu.item(if subagent.status == "running" {
                if stoppable_subagent {
                    stoppable(item, &tab.id, &subagent.id, s.lineage.stopping.as_deref() == Some(subagent.id.as_str()))
                } else {
                    item.badge("Running").on_select(|s: &mut Comet| s.lineage.open = false)
                }
            } else {
                item.on_select(|s: &mut Comet| s.lineage.open = false)
            });
        }
    }
    Some(menu.build(k, layer))
}

#[cfg(test)]
mod tests {
    use crate::core::Event;
    use crate::protocol::{CoreMessage, TabInfo};
    use crate::shell::{Comet, CoreState, view};
    use rune::{Env, Runtime};

    fn hear(rt: &mut Runtime<Comet>, message: serde_json::Value) {
        let message: CoreMessage = serde_json::from_value(message).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
    }

    /// A window with a tab on the fork `s1` of `s0`, and the project's threads as listed.
    fn forked(listed: serde_json::Value) -> Runtime<Comet> {
        let mut s = Comet::default();
        s.status = CoreState::Ready;
        let mut rt = Runtime::new(s, view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        let tab = TabInfo { title: "Fix the login form (fork)".into(), ..TabInfo::test("a", "/code/web") };
        rt.update(move |s, tx| s.receive_in(Event::Message(CoreMessage::Tabs { tabs: vec![tab], active: Some("a".into()) }), tx));
        hear(&mut rt, serde_json::json!({ "type": "thread.session", "tabId": "a", "sessionId": "s1", "agent": "claude" }));
        hear(&mut rt, serde_json::json!({ "type": "session.history", "tabId": "a", "items": [{ "type": "user", "id": "u1", "text": "Fix it" }], "forkedFrom": "s0" }));
        hear(&mut rt, serde_json::json!({ "type": "project", "project": "/code/web", "part": "threads", "value": listed }));
        rt.frame(1.0);
        let _ = rt.state.sent();
        rt
    }

    fn texts(rt: &Runtime<Comet>) -> Vec<String> {
        rt.elements().into_iter().filter_map(|e| e.text).collect()
    }

    fn press(rt: &mut Runtime<Comet>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} shows"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
    }

    /// Rests the pointer on a row, which opens its submenu after a short delay.
    fn hover(rt: &mut Runtime<Comet>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} shows"));
        rt.pointer_move(x, y);
        rt.frame(1.0);
        rt.frame(1.0);
    }

    #[test]
    fn a_fork_names_its_source_at_its_top_and_in_the_header_and_each_opens_it() {
        let listed = serde_json::json!([
            { "id": "s1", "agent": "claude", "title": "Fix the login form (fork)", "updatedAt": 2.0, "project": "/code/web", "forkedFrom": "s0" },
            { "id": "s0", "agent": "claude", "title": "Fix the login form", "updatedAt": 1.0, "project": "/code/web" },
        ]);
        let mut rt = forked(listed);
        assert!(texts(&rt).iter().any(|t| t == "Forked from"));
        press(&mut rt, "fork-source-link");
        assert!(rt.state.sent().iter().any(|m| m["type"] == "thread.resume" && m["threadId"] == "s0" && m["agent"] == "claude"), "the source opens in a new tab");
        let source = rt.state.workspace.tabs[1].id.clone();
        hear(&mut rt, serde_json::json!({ "type": "thread.session", "tabId": source, "sessionId": "s0", "agent": "claude" }));
        rt.update(|s, _| s.edit(|w| w.show_tab("a")));
        rt.frame(1.0);
        // Once a tab has the source open, the line at the fork's top brings that tab to the front.
        press(&mut rt, "forked-from-link");
        assert_eq!(rt.state.workspace.active.as_deref(), Some(source.as_str()));
        assert_eq!(rt.state.workspace.tabs.len(), 2);
    }

    #[test]
    fn a_source_the_list_does_not_hold_is_another_thread_and_a_history_with_none_drops_it() {
        let mut rt = forked(serde_json::json!([]));
        assert!(texts(&rt).iter().any(|t| t == "another thread"));
        assert!(rt.find("fork-source").is_none(), "the header names only a source it can open");
        hear(&mut rt, serde_json::json!({ "type": "session.history", "tabId": "a", "items": [] }));
        rt.frame(1.0);
        assert!(rt.find("forked-from").is_none(), "a thread that started over has no source");
    }

    #[test]
    fn the_lineage_menu_lists_the_source_the_forks_and_the_subagents_and_opens_a_fork() {
        let listed = serde_json::json!([
            { "id": "s2", "agent": "claude", "title": "Try a server-side check", "updatedAt": 3.0, "project": "/code/web", "forkedFrom": "s1" },
            { "id": "s1", "agent": "claude", "title": "Fix the login form (fork)", "updatedAt": 2.0, "project": "/code/web", "forkedFrom": "s0" },
            { "id": "s0", "agent": "claude", "title": "Fix the login form", "updatedAt": 1.0, "project": "/code/web" },
        ]);
        let mut rt = forked(listed);
        for subagent in [("a1", "Find every form", "running"), ("a2", "Read the docs", "completed")] {
            hear(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagent", "subagent": { "id": subagent.0, "description": subagent.1, "status": subagent.2, "startedAt": 1.0, "toolUses": 0, "items": [] } } }));
        }
        rt.frame(1.0);
        press(&mut rt, "lineage");
        let shown = texts(&rt);
        for words in ["Lineage · 1 running", "Forked from", "Forks", "Try a server-side check", "Subagents", "Find every form", "Read the docs", "Running"] {
            assert!(shown.iter().any(|t| t == words), "{words:?} shows in {shown:?}");
        }
        let fork = rt.elements().into_iter().rfind(|e| e.text.as_deref() == Some("Try a server-side check")).unwrap().rect;
        rt.pointer_down(fork[0] + 4.0, fork[1] + fork[3] / 2.0);
        rt.pointer_up(fork[0] + 4.0, fork[1] + fork[3] / 2.0);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.sent().iter().any(|m| m["type"] == "thread.resume" && m["threadId"] == "s2"), "the fork opens");
    }

    #[test]
    fn a_running_subagent_stops_from_its_row_and_a_finished_one_has_no_stop() {
        let mut rt = forked(serde_json::json!([]));
        hear(&mut rt, serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["stop-subagents"], "models": [] }] }));
        for subagent in [("delegated:1", "Write tests", "running"), ("a2", "Read the docs", "completed")] {
            hear(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagent", "subagent": { "id": subagent.0, "description": subagent.1, "status": subagent.2, "startedAt": 1.0, "toolUses": 0, "items": [] } } }));
        }
        rt.frame(1.0);
        press(&mut rt, "lineage");
        hover(&mut rt, "lineage-subagent-delegated:1");
        press(&mut rt, "lineage-stop-delegated:1");
        assert!(rt.state.sent().iter().any(|m| m["type"] == "tasks.stop" && m["tabId"] == "a" && m["ids"] == serde_json::json!(["delegated:1"])));
        assert!(!rt.state.lineage.open, "the menu closes");
        press(&mut rt, "lineage");
        hover(&mut rt, "lineage-subagent-a2");
        assert!(rt.find("lineage-subagent-a2").is_some());
        assert!(rt.find("lineage-stop-a2").is_none());
    }

    #[test]
    fn native_running_subagent_offers_stop_only_with_stop_subagents_feature_while_delegated_always_offers_stop() {
        let mut rt = forked(serde_json::json!([]));
        hear(&mut rt, serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Antigravity", "state": "ready", "features": [], "models": [] }] }));
        hear(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagent", "subagent": { "id": "native-1", "description": "Native child", "status": "running", "startedAt": 1.0, "toolUses": 0, "items": [] } } }));
        hear(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagent", "subagent": { "id": "del-1", "description": "Delegated child", "agent": "codex", "status": "running", "startedAt": 1.0, "toolUses": 0, "items": [] } } }));
        rt.frame(1.0);
        press(&mut rt, "lineage");
        hover(&mut rt, "lineage-subagent-native-1");
        assert!(rt.find("lineage-stop-native-1").is_none(), "native subagent without stop-subagents must not expose a dead Stop button");
        hover(&mut rt, "lineage-subagent-del-1");
        assert!(rt.find("lineage-stop-del-1").is_some(), "delegated subagent remains stoppable even when parent lacks stop-subagents");
    }

    #[test]
    fn a_thread_with_no_lineage_has_no_menu() {
        let mut rt = forked(serde_json::json!([]));
        assert!(rt.find("lineage").is_some(), "a fork has a source");
        hear(&mut rt, serde_json::json!({ "type": "session.history", "tabId": "a", "items": [] }));
        rt.frame(1.0);
        assert!(rt.find("lineage").is_none());
    }
}
