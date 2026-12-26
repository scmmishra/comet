use crate::protocol::{ClientMessage, TabInfo, ThreadSummary};
use crate::shell::Comet;
use crate::subagents::{self, Node};
use rune::{El, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, Link, LinkVariant, Menu, MenuEntry, MenuItem, Placement};
use rune_theme_opencode::icons as ic;

const EARLIER_TREES: usize = 3;

#[derive(Default)]
pub struct Lineage {
    open: bool,
    stopping: Option<String>,
    all_earlier: bool,
}

impl Lineage {
    pub fn show(&mut self) {
        *self = Lineage { open: true, ..Lineage::default() };
    }
}

impl Comet {
    pub fn fork_source(&self, tab: &TabInfo) -> Option<(&str, Option<&ThreadSummary>)> {
        let id = self.threads.get(&tab.id)?.forked_from.as_deref()?;
        Some((id, self.listed(tab).into_iter().find(|thread| thread.id == id)))
    }

    fn forks_of(&self, tab: &TabInfo) -> Vec<&ThreadSummary> {
        let Some(id) = self.threads.get(&tab.id).and_then(|thread| thread.session_id.as_deref()) else { return Vec::new() };
        self.listed(tab).into_iter().filter(|thread| thread.forked_from.as_deref() == Some(id)).collect()
    }

    fn listed(&self, tab: &TabInfo) -> Vec<&ThreadSummary> {
        self.projects.get(&tab.project).and_then(|p| p.threads.as_deref()).unwrap_or_default().iter().filter(|thread| thread.agent == tab.agent).collect()
    }
}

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

pub fn source_link(s: &Comet, tab: &TabInfo, k: &Kit) -> Option<El> {
    let (_, Some(thread)) = s.fork_source(tab)? else { return None };
    Some(row().key("fork-source").min_w(0.0).shrink().gap(7.0).items_center().child(open_link(thread, "fork-source-link", k)).child(text("/").font(crate::theme::text(13.0)).color(k.c.text_faint)))
}

fn open_item(thread: &ThreadSummary) -> MenuItem {
    let open = thread.clone();
    MenuItem::new(thread.title.clone()).on_select(move |s: &mut Comet| {
        s.lineage.open = false;
        s.open_thread(&open);
    })
}

fn stoppable(item: MenuItem, tab: &str, id: &str, open: bool) -> MenuItem {
    let (tab, stop, shown) = (tab.to_owned(), id.to_owned(), id.to_owned());
    let stop = MenuItem::new("Stop").icon(&ic::STOP).key(format!("lineage-stop-{id}")).on_select(move |s: &mut Comet| {
        s.lineage.open = false;
        s.tell(ClientMessage::TasksStop { tab_id: tab.clone(), ids: vec![stop.clone()] });
    });
    item.submenu(vec![MenuEntry::item(stop)], open).submenu_min_width(0.0).on_submenu(move |s: &mut Comet, open| s.lineage.stopping = open.then(|| shown.clone()))
}

fn close(s: &mut Comet) {
    s.lineage.open = false;
}

pub fn menu(s: &Comet, tab: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let thread = s.threads.get(&tab.id)?;
    let source = s.fork_source(tab);
    let forks = s.forks_of(tab);
    let now = subagents::this_turn(thread);
    let earlier = subagents::tree(&thread.earlier_subagents);
    if source.is_none() && forks.is_empty() && now.is_empty() && earlier.is_empty() {
        return None;
    }
    let heading = subagents::heading("Lineage", &now);
    let trigger = IconButton::new(&crate::icons::LINEAGE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .label("Lineage")
        .help(heading.clone())
        .on_press(|s: &mut Comet| if s.lineage.open { close(s) } else { s.lineage.show() })
        .build(k)
        .key("lineage");
    let mut menu = Menu::new("lineage-menu").trigger(trigger).open(s.lineage.open).placement(Placement::BottomEnd).min_width(240.0).max_width(360.0).on_close(close).group_label(heading);
    if let Some((_, source)) = source {
        menu = menu.group_label("Forked from");
        menu = match source {
            Some(thread) => menu.item(open_item(thread).icon(&ic::FORK)),
            None => menu.item(MenuItem::new("Another thread").icon(&ic::FORK).on_select(close)),
        };
    }
    if !forks.is_empty() {
        menu = menu.group_label("Forks");
        for fork in forks {
            menu = menu.item(open_item(fork));
        }
    }
    let item = |node: &Node| subagents::menu_item(node, &tab.agent, s.now_ms, k).key(format!("lineage-subagent-{}", node.subagent.id));
    if !now.is_empty() {
        menu = menu.group_label("Subagents");
        for node in &now {
            let subagent = node.subagent;
            let can_stop = subagent.status == "running" && (subagent.agent.is_some() || s.tab_can(&tab.id, "stop-subagents"));
            menu = menu.item(if can_stop { stoppable(item(node), &tab.id, &subagent.id, s.lineage.stopping.as_ref() == Some(&subagent.id)) } else { item(node).on_select(close) });
        }
    }
    if !earlier.is_empty() {
        let cut = earlier.iter().enumerate().filter(|(_, node)| node.level == 0 && !s.lineage.all_earlier).nth(EARLIER_TREES).map(|(i, _)| i);
        menu = menu.group_label("Earlier turns");
        for node in &earlier[..cut.unwrap_or(earlier.len())] {
            menu = menu.item(item(node).on_select(close));
        }
        if cut.is_some() {
            let all = format!("Show all {}", crate::format::grouped(earlier.len() as f64));
            menu = menu.item(MenuItem::new(all).key("lineage-earlier").on_select(|s: &mut Comet| s.lineage.all_earlier = true));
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
    fn earlier_turns_show_three_trees_until_the_user_asks_for_all() {
        let mut rt = forked(serde_json::json!([]));
        let task = |id: &str, parent: Option<&str>| serde_json::json!({ "id": id, "parentId": parent, "description": format!("Task {id}"), "agent": "codex", "status": "completed", "startedAt": 0.0, "endedAt": 9000.0, "toolUses": 0 });
        let earlier = [task("a", None), task("b", None), task("a1", Some("a")), task("c", None), task("d", None)];
        hear(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagents.earlier", "subagents": earlier } }));
        rt.frame(1.0);
        let tasks = |rt: &Runtime<Comet>| texts(rt).into_iter().filter(|t| t.starts_with("Task ")).collect::<Vec<_>>();
        press(&mut rt, "lineage");
        assert!(texts(&rt).iter().any(|t| t == "Earlier turns") && texts(&rt).iter().any(|t| t == "9 s"));
        assert!(!texts(&rt).iter().any(|t| t == "Subagents"), "none is of this turn");
        assert_eq!(tasks(&rt), ["Task a", "Task a1", "Task b", "Task c"]);
        assert!(texts(&rt).iter().any(|t| t == "Show all 5"));
        let left = |words: &str| rt.elements().into_iter().find(|e| e.text.as_deref() == Some(words)).unwrap().rect[0];
        assert_eq!(left("Task a1") - left("Task a"), 16.0);
        press(&mut rt, "lineage-earlier");
        assert_eq!(tasks(&rt), ["Task a", "Task a1", "Task b", "Task c", "Task d"]);
        assert!(rt.find("lineage-earlier").is_none());
        press(&mut rt, "lineage-subagent-d");
        assert!(!rt.state.lineage.open, "the menu closes");
        rt.frame(1.0);
        press(&mut rt, "lineage");
        assert_eq!(tasks(&rt).len(), 4, "it opens short again");
    }

    #[test]
    fn an_earlier_task_whose_end_is_not_known_shows_no_time() {
        let mut rt = forked(serde_json::json!([]));
        let task = |id: &str, ended: Option<f64>| serde_json::json!({ "id": id, "description": format!("Task {id}"), "agent": "codex", "status": "stopped", "startedAt": 0.0, "endedAt": ended });
        hear(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagents.earlier", "subagents": [task("a", None), task("b", Some(9000.0))] } }));
        rt.update(|s, _| s.now_ms = 60_000.0);
        rt.frame(1.0);
        press(&mut rt, "lineage");
        let shown = texts(&rt);
        let from = shown.iter().position(|t| t == "Task a").unwrap();
        assert_eq!(shown[from..], ["Task a", "Task b", "9 s"]);
    }

    #[test]
    fn a_subagent_that_asks_needs_the_user_and_can_still_be_stopped() {
        let mut rt = forked(serde_json::json!([]));
        hear(&mut rt, serde_json::json!({ "type": "session.event", "tabId": "a", "event": { "kind": "subagent", "subagent": { "id": "d", "description": "Check the docs", "agent": "codex", "status": "running", "asks": "Which one?", "startedAt": 1.0, "toolUses": 0, "items": [] } } }));
        rt.frame(1.0);
        press(&mut rt, "lineage");
        assert!(texts(&rt).iter().any(|t| t == "Lineage · 1 needs you") && texts(&rt).iter().any(|t| t == "Needs you"));
        assert!(rt.find("lineage-stop-d").is_none(), "Stop waits for the pointer");
        hover(&mut rt, "lineage-subagent-d");
        assert!(rt.find("lineage-stop-d").is_some());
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
