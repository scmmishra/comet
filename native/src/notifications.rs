
use crate::protocol::{TabInfo, ThreadEvent, ThreadItem};
use crate::shell::Comet;
use crate::threads::Thread;

const TAB: &str = "tab";
const FROM_AGENT: &str = "From your agent";

#[derive(Default)]
pub struct Notifier {
    /// Whether the window has focus. Rune tells only the root, which passes it on.
    pub focused: bool,
    live: bool,
    #[cfg(test)]
    posted: Vec<(String, &'static str, String)>,
}

impl Notifier {
    pub fn new(live: bool) -> Notifier {
        Notifier { live, ..Notifier::default() }
    }

    pub fn event(&mut self, tab: &TabInfo, thread: Option<&Thread>, event: &ThreadEvent) {
        if self.focused {
            return;
        }
        let Some(kind) = kind(thread, event) else { return };
        self.post(tab, kind.title(), &tab.title);
    }

    fn post(&mut self, tab: &TabInfo, title: &'static str, body: &str) {
        #[cfg(test)]
        self.posted.push((tab.id.clone(), title, body.to_owned()));
        if self.live {
            rune_notify::post(&rune_notify::Notification::new(&tab.id, title).body(body).info(TAB, &tab.id));
        }
    }

    #[cfg(test)]
    pub fn take_posted(&mut self) -> Vec<(String, &'static str, String)> {
        std::mem::take(&mut self.posted)
    }
}

pub fn on_click(handle: rune::AppHandle<Comet>) {
    rune_notify::on_click(move |click| {
        let Some(tab) = click.get(TAB).map(str::to_owned) else { return };
        handle.open();
        handle.update(move |s, _| s.notification_clicked(&tab));
    });
}

impl Comet {
    /// The core sends a thread's events to every tab that shows it. The active tab notifies of them if it is one, else the first.
    pub fn notifies_for(&self, tab: &str) -> bool {
        let session = |id: &str| self.threads.get(id).and_then(|thread| thread.session_id.as_deref());
        let Some(shared) = session(tab) else { return true };
        let shows = |id: &&str| session(id) == Some(shared);
        let first = || self.workspace.tabs.iter().map(|t| t.id.as_str()).find(shows);
        self.workspace.active.as_deref().filter(shows).or_else(first) == Some(tab)
    }

    /// The agent of the tab's thread tells the user something.
    pub fn take_notice(&mut self, tab_id: &str, message: String) {
        if self.notifier.focused || !self.notifies_for(tab_id) {
            return;
        }
        let Some(tab) = self.workspace.tab(tab_id) else { return };
        self.notifier.post(tab, FROM_AGENT, &message);
        self.threads.get_mut(tab_id).notified = true;
    }

    fn notification_clicked(&mut self, tab: &str) {
        if self.workspace.tab(tab).is_some() {
            self.edit(|w| w.show_tab(tab));
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Completed,
    Failed,
    Approval,
    Input,
}

impl Kind {
    fn title(self) -> &'static str {
        match self {
            Kind::Completed => "Thread completed",
            Kind::Failed => "Thread failed",
            Kind::Approval => "Approval needed",
            Kind::Input => "Input needed",
        }
    }
}

fn kind(thread: Option<&Thread>, event: &ThreadEvent) -> Option<Kind> {
    match event {
        ThreadEvent::Status { busy: false, .. } => thread.filter(|t| t.busy).and_then(turn_end),
        ThreadEvent::Item { item: item @ (ThreadItem::Permission { answered: false, .. } | ThreadItem::Question { answered: false, .. }) } => {
            let waiting = matches!(thread.and_then(|t| t.item(item.id())), Some(ThreadItem::Permission { answered: false, .. } | ThreadItem::Question { answered: false, .. }));
            match item {
                _ if waiting => None,
                ThreadItem::Permission { .. } => Some(Kind::Approval),
                _ => Some(Kind::Input),
            }
        }
        _ => None,
    }
}

fn turn_end(thread: &Thread) -> Option<Kind> {
    let mut failed = false;
    for item in thread.items.iter().rev() {
        match item {
            ThreadItem::User { .. } => break,
            ThreadItem::Result { stopped: true, .. } => return None,
            ThreadItem::Result { is_error: true, .. } | ThreadItem::Error { .. } => failed = true,
            _ => {}
        }
    }
    match failed {
        true => Some(Kind::Failed),
        false => (!thread.notified).then_some(Kind::Completed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::threads::Threads;

    fn user(id: &str) -> ThreadItem {
        ThreadItem::User { id: id.into(), text: "hi".into(), images: vec![], at: None, steered: false, waiting: false, self_started: false, task: false }
    }

    fn result(id: &str, is_error: bool, stopped: bool) -> ThreadItem {
        ThreadItem::Result { id: id.into(), duration_ms: 1.0, is_error, stopped }
    }

    fn permission(id: &str, answered: bool) -> ThreadItem {
        ThreadItem::Permission { id: id.into(), request_id: id.into(), tool: "Bash".into(), kind: "exec".into(), detail: "ls".into(), reason: None, allow_session: false, answered }
    }

    fn question(id: &str, answered: bool) -> ThreadItem {
        ThreadItem::Question { id: id.into(), request_id: id.into(), questions: vec![], answered }
    }

    fn running(items: Vec<ThreadItem>) -> Threads {
        let mut threads = Threads::default();
        threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
        for item in items {
            threads.apply("t", ThreadEvent::Item { item });
        }
        threads
    }

    fn idle() -> ThreadEvent {
        ThreadEvent::Status { busy: false, can_stop: None }
    }

    fn item(item: ThreadItem) -> ThreadEvent {
        ThreadEvent::Item { item }
    }

    #[test]
    fn a_turn_that_ends_completes_or_fails_by_its_result() {
        let done = running(vec![user("u1"), result("r1", false, false)]);
        assert_eq!(kind(done.get("t"), &idle()), Some(Kind::Completed));
        let failed = running(vec![user("u1"), result("r1", true, false)]);
        assert_eq!(kind(failed.get("t"), &idle()), Some(Kind::Failed));
        let errored = running(vec![user("u1"), ThreadItem::Error { id: "e".into(), message: "boom".into() }]);
        assert_eq!(kind(errored.get("t"), &idle()), Some(Kind::Failed));
    }

    #[test]
    fn an_earlier_turn_s_failure_does_not_fail_the_next() {
        let threads = running(vec![user("u1"), result("r1", true, false), user("u2"), result("r2", false, false)]);
        assert_eq!(kind(threads.get("t"), &idle()), Some(Kind::Completed));
    }

    #[test]
    fn a_stopped_turn_or_an_idle_thread_brings_none() {
        let stopped = running(vec![user("u1"), result("r1", false, true)]);
        assert_eq!(kind(stopped.get("t"), &idle()), None);
        let mut threads = Threads::default();
        threads.apply("t", idle());
        assert_eq!(kind(threads.get("t"), &idle()), None);
        assert_eq!(kind(running(vec![]).get("t"), &ThreadEvent::Status { busy: true, can_stop: None }), None);
    }

    #[test]
    fn a_new_request_needs_approval_or_input_once() {
        let threads = running(vec![user("u1")]);
        let thread = threads.get("t");
        assert_eq!(kind(thread, &item(permission("p", false))), Some(Kind::Approval));
        assert_eq!(kind(None, &item(permission("p", false))), Some(Kind::Approval), "a tab's first event may be a request");
        assert_eq!(kind(thread, &item(question("q", false))), Some(Kind::Input));
        let threads = running(vec![user("u1"), permission("p", false), question("q", false)]);
        let thread = threads.get("t");
        assert_eq!(kind(thread, &item(permission("p", false))), None);
        assert_eq!(kind(thread, &item(question("q", false))), None);
        assert_eq!(kind(thread, &item(permission("p", true))), None);
        assert_eq!(kind(thread, &item(user("u2"))), None);
    }

    fn window() -> rune::Runtime<Comet> {
        let mut s = Comet::default();
        s.status = crate::shell::CoreState::Ready;
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        let tabs = vec![TabInfo { title: "Fix the build".into(), ..TabInfo::test("a", "/code/a") }, TabInfo { title: "Add a test".into(), ..TabInfo::test("b", "/code/b") }];
        rt.update(move |s, _| s.take_tabs(tabs, Some("a".into())));
        rt.frame(0.0);
        rt
    }

    fn focus(rt: &mut rune::Runtime<Comet>, focused: bool) {
        rt.window_focus(focused);
        rt.frame(1.0);
    }

    fn send(rt: &mut rune::Runtime<Comet>, tab: &str, event: ThreadEvent) {
        let message = crate::protocol::CoreMessage::SessionEvent { tab_id: tab.into(), event };
        rt.update(move |s, tx| s.receive_in(crate::core::Event::Message(message), tx));
    }

    fn run_turns(rt: &mut rune::Runtime<Comet>) {
        send(rt, "a", ThreadEvent::Status { busy: true, can_stop: None });
        send(rt, "a", item(user("u1")));
        send(rt, "a", item(result("r1", false, false)));
        send(rt, "a", idle());
        send(rt, "b", ThreadEvent::Status { busy: true, can_stop: None });
        send(rt, "b", item(permission("p", false)));
    }

    #[test]
    fn a_window_in_the_background_notifies_of_every_tab() {
        let mut rt = window();
        focus(&mut rt, true);
        focus(&mut rt, false);
        run_turns(&mut rt);
        let posted = rt.state.notifier.take_posted();
        assert_eq!(posted, [("a".to_owned(), "Thread completed", "Fix the build".to_owned()), ("b".to_owned(), "Approval needed", "Add a test".to_owned())]);
    }

    #[test]
    fn a_thread_two_tabs_show_notifies_once_for_the_active_tab_or_else_the_first() {
        for (active, expected) in [("a", "a"), ("b", "b"), ("c", "a")] {
            let mut rt = window();
            let tabs = ["a", "b", "c"].map(|id| TabInfo::test(id, "/code/a")).to_vec();
            rt.update(move |s, _| s.take_tabs(tabs, Some(active.into())));
            for (tab, session) in [("a", "s1"), ("b", "s1"), ("c", "s2")] {
                let message = crate::protocol::CoreMessage::ThreadSession { tab_id: tab.into(), session_id: Some(session.into()), agent: None };
                rt.update(move |s, tx| s.receive_in(crate::core::Event::Message(message), tx));
            }
            let events = [|| ThreadEvent::Status { busy: true, can_stop: None }, || item(permission("p", false)), || item(result("r1", false, false)), idle];
            for event in events {
                for tab in ["a", "b"] {
                    send(&mut rt, tab, event());
                }
            }
            for tab in ["a", "b"] {
                notice(&mut rt, tab);
            }
            let posted: Vec<_> = rt.state.notifier.take_posted().into_iter().map(|(tab, title, _)| (tab, title)).collect();
            assert_eq!(posted, [(expected.to_owned(), "Approval needed"), (expected.to_owned(), "Thread completed"), (expected.to_owned(), "From your agent")], "with {active} active");
        }
    }

    #[test]
    fn a_window_in_front_notifies_of_nothing() {
        let mut rt = window();
        focus(&mut rt, true);
        run_turns(&mut rt);
        assert_eq!(rt.state.notifier.take_posted(), []);
    }

    fn notice(rt: &mut rune::Runtime<Comet>, tab: &str) {
        let message = crate::protocol::CoreMessage::ThreadNotice { tab_id: tab.into(), message: "The tests pass.".into() };
        rt.update(move |s, tx| s.receive_in(crate::core::Event::Message(message), tx));
    }

    #[test]
    fn an_agent_s_message_stands_for_the_end_of_its_turn_but_not_for_a_failure() {
        let mut rt = window();
        focus(&mut rt, true);
        focus(&mut rt, false);
        let message = ("a".to_owned(), "From your agent", "The tests pass.".to_owned());
        for (is_error, after) in [(false, None), (true, Some("Thread failed"))] {
            send(&mut rt, "a", ThreadEvent::Status { busy: true, can_stop: None });
            send(&mut rt, "a", item(user("u1")));
            notice(&mut rt, "a");
            send(&mut rt, "a", item(result("r1", is_error, false)));
            send(&mut rt, "a", idle());
            let expected: Vec<_> = [message.clone()].into_iter().chain(after.map(|title| ("a".to_owned(), title, "Fix the build".to_owned()))).collect();
            assert_eq!(rt.state.notifier.take_posted(), expected);
        }
        run_turns(&mut rt);
        assert_eq!(rt.state.notifier.take_posted()[0].1, "Thread completed", "the next turn tells of its end again");
    }

    #[test]
    fn an_agent_s_message_shows_only_while_comet_is_not_in_front() {
        let mut rt = window();
        focus(&mut rt, true);
        send(&mut rt, "a", ThreadEvent::Status { busy: true, can_stop: None });
        notice(&mut rt, "a");
        assert_eq!(rt.state.notifier.take_posted(), []);
        focus(&mut rt, false);
        send(&mut rt, "a", idle());
        assert_eq!(rt.state.notifier.take_posted(), [("a".to_owned(), "Thread completed", "Fix the build".to_owned())], "the user has not seen the message");
    }

    #[test]
    fn a_click_shows_its_tab_while_it_is_open() {
        let mut rt = window();
        rt.update(|s, _| s.notification_clicked("b"));
        assert_eq!(rt.state.workspace.active.as_deref(), Some("b"));
        rt.update(|s, _| s.notification_clicked("gone"));
        assert_eq!(rt.state.workspace.active.as_deref(), Some("b"));
    }

    #[test]
    fn each_kind_has_t3_s_title() {
        let titles: Vec<_> = [Kind::Completed, Kind::Failed, Kind::Approval, Kind::Input].map(Kind::title).into();
        assert_eq!(titles, ["Thread completed", "Thread failed", "Approval needed", "Input needed"]);
    }
}
