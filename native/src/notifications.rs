//! System notifications, for a user away from the window: a turn ended or failed, or a request waits.

use crate::protocol::{TabInfo, ThreadEvent, ThreadItem};
use crate::shell::Comet;
use crate::threads::Thread;

/// The key of a notification's user info that names its tab, for a click.
const TAB: &str = "tab";

/// Posts a tab's notifications while the window is not in front.
#[derive(Default)]
pub struct Notifier {
    /// Whether the window has focus. Rune tells only the root, which passes it on.
    pub focused: bool,
    /// Whether notifications reach macOS. Headless runs and the tests leave it off.
    live: bool,
    #[cfg(test)]
    posted: Vec<(String, &'static str, String)>,
}

impl Notifier {
    pub fn new(live: bool) -> Notifier {
        Notifier { live, ..Notifier::default() }
    }

    /// Notifies of an event in a tab's thread, read before the thread takes it. Nothing posts while the window
    /// has focus: the tab bar shows each tab's state then.
    pub fn event(&mut self, tab: &TabInfo, thread: Option<&Thread>, event: &ThreadEvent) {
        if self.focused {
            return;
        }
        let Some(kind) = kind(thread, event) else { return };
        #[cfg(test)]
        self.posted.push((tab.id.clone(), kind.title(), tab.title.clone()));
        // The tab's id names the notification, so a newer one replaces the tab's last.
        if self.live {
            rune_notify::post(&rune_notify::Notification::new(&tab.id, kind.title()).body(&tab.title).info(TAB, &tab.id));
        }
    }

    /// What it posted, oldest first, as the tab, the title and the body.
    #[cfg(test)]
    pub fn take_posted(&mut self) -> Vec<(String, &'static str, String)> {
        std::mem::take(&mut self.posted)
    }
}

/// Brings the window forward on a notification's tab when the user clicks it.
pub fn on_click(handle: rune::AppHandle<Comet>) {
    rune_notify::on_click(move |click| {
        let Some(tab) = click.get(TAB).map(str::to_owned) else { return };
        handle.open();
        handle.update(move |s, _| s.notification_clicked(&tab));
    });
}

impl Comet {
    /// Shows the tab a clicked notification is about, if it is still open.
    fn notification_clicked(&mut self, tab: &str) {
        if self.workspace.tab(tab).is_some() {
            self.edit(|w| w.show_tab(tab));
        }
    }
}

/// What happened in a thread, as its notification says. The titles follow T3 Code's.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Completed,
    Failed,
    /// A tool call waits for the user's approval.
    Approval,
    /// The agent asks the user questions.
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

/// The notification an event brings, read before the thread takes it. A request notifies once, when it
/// first waits. A turn notifies when the agent stops working, unless the user stopped it.
fn kind(thread: Option<&Thread>, event: &ThreadEvent) -> Option<Kind> {
    match event {
        ThreadEvent::Status { busy: false } => thread.filter(|t| t.busy).and_then(turn_end),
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

/// How the latest turn ended, read from its items. The core sends a turn's result and errors before it
/// says the agent stopped working.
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
    Some(if failed { Kind::Failed } else { Kind::Completed })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::threads::Threads;

    fn user(id: &str) -> ThreadItem {
        ThreadItem::User { id: id.into(), text: "hi".into(), images: vec![], at: None, steered: false, waiting: false, self_started: false }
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

    /// A thread that ran a turn with these items and is still busy.
    fn running(items: Vec<ThreadItem>) -> Threads {
        let mut threads = Threads::default();
        threads.apply("t", ThreadEvent::Status { busy: true });
        for item in items {
            threads.apply("t", ThreadEvent::Item { item });
        }
        threads
    }

    fn idle() -> ThreadEvent {
        ThreadEvent::Status { busy: false }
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
        assert_eq!(kind(running(vec![]).get("t"), &ThreadEvent::Status { busy: true }), None);
    }

    #[test]
    fn a_new_request_needs_approval_or_input_once() {
        let threads = running(vec![user("u1")]);
        let thread = threads.get("t");
        assert_eq!(kind(thread, &item(permission("p", false))), Some(Kind::Approval));
        assert_eq!(kind(None, &item(permission("p", false))), Some(Kind::Approval), "a tab's first event may be a request");
        assert_eq!(kind(thread, &item(question("q", false))), Some(Kind::Input));
        // The same request sent again, or answered, brings none.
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

    /// Rune tells the root of a change of focus on the next frame.
    fn focus(rt: &mut rune::Runtime<Comet>, focused: bool) {
        rt.window_focus(focused);
        rt.frame(1.0);
    }

    fn send(rt: &mut rune::Runtime<Comet>, tab: &str, event: ThreadEvent) {
        let message = crate::protocol::CoreMessage::SessionEvent { tab_id: tab.into(), event };
        rt.update(move |s, tx| s.receive_in(crate::core::Event::Message(message), tx));
    }

    /// Runs a turn in tab `a`, which shows, and has tab `b` ask for approval.
    fn run_turns(rt: &mut rune::Runtime<Comet>) {
        send(rt, "a", ThreadEvent::Status { busy: true });
        send(rt, "a", item(user("u1")));
        send(rt, "a", item(result("r1", false, false)));
        send(rt, "a", idle());
        send(rt, "b", ThreadEvent::Status { busy: true });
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
    fn a_window_in_front_notifies_of_nothing() {
        let mut rt = window();
        focus(&mut rt, true);
        run_turns(&mut rt);
        assert_eq!(rt.state.notifier.take_posted(), []);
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
