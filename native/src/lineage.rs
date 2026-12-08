//! Where a tab's thread came from, after T3 Code. The core keeps the thread each fork was copied from, and
//! sends it with the thread. Its name comes from the project's thread list, which the tab in front reads.

use crate::protocol::{TabInfo, ThreadSummary};
use crate::shell::Comet;
use rune::{El, icon, row, text};
use rune_kit::{Kit, Link, LinkVariant};
use rune_theme_opencode::icons as ic;

impl Comet {
    /// The thread a tab's thread was forked from: its id, and its entry when the project's thread list holds it.
    pub fn fork_source(&self, tab: &TabInfo) -> Option<(&str, Option<&ThreadSummary>)> {
        let id = self.threads.get(&tab.id)?.forked_from.as_deref()?;
        Some((id, self.listed(tab).into_iter().find(|thread| thread.id == id)))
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
}
