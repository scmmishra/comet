use crate::protocol::{ClientMessage, TabInfo, ThreadItem};
use crate::shell::Comet;
use crate::theme;
use rune::{El, Key, KeyEvent, Mods, Spring, Tx, col, el, icon, memo, row, text};
use rune_kit::{ButtonVariant, IconButton, IconButtonVariant, Kit, Menu, MenuItem, Placement};
use rune_theme_opencode::icons as ic;

/// How long the tick or the struck command shows before the request leaves.
const SHOWN: f64 = 0.26;
/// How long a request that takes the place of another waits before its buttons work.
const SETTLES: f64 = 0.26;
/// How long an answer waits for the core to take it. After that the request asks again.
const TAKEN_WITHIN: f64 = 2.0;
pub const TRAVEL: Spring = rune::tok::motion::GLIDE;
const LEAVES: f64 = 0.4;
const CONFIRM: Spring = Spring::new(0.16, 0.0);
const STRIKE: Spring = Spring::new(0.2, 0.0);
const LINE: f32 = 20.0;
const DETAIL_FADE: f32 = 16.0;
const PAD: f32 = 16.0;
const BUTTON: f32 = 26.0;
const BUTTON_RADIUS: f32 = 6.0;
const FADED: f32 = 0.35;
const DOCK: &str = "approval-dock";
const MENU: &str = "approval-menu";
const APPROVE_KEYS: &str = "⌃⏎";
const DECLINE_KEYS: &str = "⌃⌫";
const KEYS_ALPHA: f32 = 0.6;

#[derive(Clone, Debug, PartialEq)]
pub struct Approval {
    pub request: String,
    pub tool: String,
    pub kind: String,
    pub detail: String,
    pub reason: Option<String>,
    pub allow_session: bool,
}

impl Approval {
    pub fn waiting(item: &ThreadItem) -> Option<Approval> {
        match item {
            ThreadItem::Permission { request_id, tool, kind, detail, reason, allow_session, answered: false, .. } => {
                Some(Approval { request: request_id.clone(), tool: tool.clone(), kind: kind.clone(), detail: detail.clone(), reason: reason.clone(), allow_session: *allow_session })
            }
            _ => None,
        }
    }

    fn asks(&self) -> String {
        match self.kind.as_str() {
            "command" => "wants to run a command".to_owned(),
            "file-change" => "wants to change a file".to_owned(),
            "file-read" => "wants to read a file".to_owned(),
            _ => format!("wants to use {}", self.tool),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Answer {
    Allow,
    AllowSession,
    Decline,
    Cancel,
}

impl Answer {
    fn wire(self) -> &'static str {
        match self {
            Answer::Allow => "allow",
            Answer::AllowSession => "allow-session",
            Answer::Decline => "decline",
            Answer::Cancel => "cancel",
        }
    }

    fn allows(self) -> bool {
        matches!(self, Answer::Allow | Answer::AllowSession)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Stage {
    Shown,
    Leaving,
}

/// A request the user just answered. It stays on screen to show the answer, and its buttons do nothing, so a second
/// click cannot answer the request after it.
struct Answered {
    tab: String,
    approval: Approval,
    waiting: usize,
    answer: Answer,
    stage: Stage,
    until: f64,
}

/// The request on screen. One that takes the place of another has no live buttons for a moment, whoever answered the
/// other, so a click meant for that one cannot answer this one.
struct Front {
    tab: String,
    request: String,
    live_at: f64,
    live: bool,
}

#[derive(Default)]
pub struct Approvals {
    menu: Option<String>,
    answered: Option<Answered>,
    front: Option<Front>,
}

impl Approvals {
    pub fn forget(&mut self) {
        *self = Approvals::default();
    }
}

impl Comet {
    fn answer_approval(&mut self, tab: &str, request: &str, answer: Answer, by_key: bool, tx: &mut Tx) {
        self.approvals.menu = None;
        if self.approvals.answered.as_ref().is_some_and(|a| a.tab == tab && a.stage == Stage::Shown) {
            return;
        }
        if !self.core_reachable() {
            return self.toasts.show(crate::composer::NOT_CONNECTED, true);
        }
        let waiting = self.threads.get(tab).map_or_else(Vec::new, |t| t.approvals().collect());
        let Some(approval) = waiting.iter().find(|a| a.request == request).cloned() else { return };
        self.tell(ClientMessage::PermissionAnswer { tab_id: tab.to_owned(), request_id: approval.request.clone(), answer: answer.wire().to_owned() });
        // From the keyboard the request goes as soon as the core has the answer.
        let until = tx.clock() + if by_key { 0.0 } else { SHOWN };
        self.approvals.answered = Some(Answered { tab: tab.to_owned(), approval, waiting: waiting.len(), answer, stage: Stage::Shown, until });
        tx.wake_at(until);
    }

    /// Control with Return approves the request in front, and with Delete declines it.
    pub fn approval_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        let answer = match event.key {
            Key::Enter => Answer::Allow,
            Key::Backspace => Answer::Decline,
            _ => return false,
        };
        if event.mods != (Mods { ctrl: true, ..Mods::default() }) || !self.hears_approval(tx) {
            return false;
        }
        let Some((tab, request)) = self.approvals.front.as_ref().map(|f| (f.tab.clone(), f.live.then(|| f.request.clone()))) else { return false };
        if let Some(request) = request.filter(|_| !tx.key_repeat()) {
            self.answer_approval(&tab, &request, answer, true, tx);
        }
        true
    }
}

pub fn poll(s: &mut Comet, clock: f64, tx: &mut Tx) -> bool {
    answered_poll(s, clock, tx) | front_poll(s, clock, tx)
}

fn front_poll(s: &mut Comet, clock: f64, tx: &mut Tx) -> bool {
    let shown = s.workspace.active.clone().and_then(|tab| shown(s, &tab).map(|(approval, ..)| (tab, approval.request)));
    let Some((tab, request)) = shown else { return s.approvals.front.take().is_some() };
    let same = |f: &Front| f.tab == tab && f.request == request;
    if !s.approvals.front.as_ref().is_some_and(same) {
        let replaces = s.approvals.front.as_ref().is_some_and(|f| f.tab == tab);
        let live_at = if replaces { clock + SETTLES } else { clock };
        s.approvals.front = Some(Front { tab, request, live_at, live: false });
    }
    let Some(front) = s.approvals.front.as_mut().filter(|f| !f.live) else { return false };
    front.live = clock >= front.live_at;
    if !front.live {
        tx.wake_at(front.live_at);
    }
    front.live
}

fn answered_poll(s: &mut Comet, clock: f64, tx: &mut Tx) -> bool {
    let Some(answered) = &mut s.approvals.answered else { return false };
    if clock < answered.until {
        tx.wake_at(answered.until);
        return false;
    }
    let mut left = s.threads.get(&answered.tab).into_iter().flat_map(|t| t.approvals()).map(|a| a.request);
    if answered.stage == Stage::Shown {
        let first = left.next();
        let taken = left.chain(first.clone()).all(|request| request != answered.approval.request);
        if !taken && clock < answered.until + TAKEN_WITHIN {
            tx.wake_at(answered.until + TAKEN_WITHIN);
            return false;
        }
        tx.animated();
        tx.motion(TRAVEL);
        tx.follow_edge();
        if first.is_none() {
            answered.stage = Stage::Leaving;
            answered.until = clock + LEAVES;
            tx.wake_at(answered.until);
            return true;
        }
    }
    s.approvals.answered = None;
    true
}

/// The request the dock shows, how many wait with it, and the answer it was given.
fn shown(s: &Comet, tab: &str) -> Option<(Approval, usize, Option<Answer>)> {
    let mut waiting = s.threads.get(tab).into_iter().flat_map(|t| t.approvals());
    match s.approvals.answered.as_ref().filter(|a| a.tab == tab) {
        // A new request takes the place of one that is on its way out.
        Some(a) if a.stage == Stage::Shown => Some((a.approval.clone(), a.waiting, Some(a.answer))),
        _ => waiting.next().map(|first| (first, 1 + waiting.count(), None)),
    }
}

pub fn key(request: &str) -> String {
    format!("approval-{request}")
}

pub fn dock(s: &Comet, info: &TabInfo, k: &Kit, layer: &mut Vec<El>) -> El {
    let shown = shown(s, &info.id);
    let open = shown.is_some();
    let content = shown.or_else(|| s.approvals.answered.as_ref().filter(|a| a.tab == info.id).map(|a| (a.approval.clone(), a.waiting, Some(a.answer))));
    col()
        .key(DOCK)
        .w_full()
        .animated_height_auto(open, TRAVEL)
        .children(content.map(|(approval, waiting, answer)| request(s, info, &approval, waiting, answer, k, layer)))
}

fn request(s: &Comet, info: &TabInfo, approval: &Approval, waiting: usize, answer: Option<Answer>, k: &Kit, layer: &mut Vec<El>) -> El {
    let asker = s.threads.get(&info.id).and_then(|t| t.asker(&approval.request));
    let agent = asker.and_then(|task| task.agent.as_deref()).unwrap_or(&info.agent);
    let title = format!("{} {}", s.agent_name(agent), approval.asks());
    let task = asker.map(crate::subagents::place);
    let label = task.as_ref().map_or_else(|| title.clone(), |task| format!("{title}, {task}"));
    let head = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .child(crate::agents::mark(agent, crate::icons::SIZE, k))
        .child(text(title).font(theme::medium(13.0)).color(k.c.text_base).truncate().min_w(0.0))
        .children(task.map(|task| text(task.clone()).key("approval-task").font(theme::text(12.0)).color(k.c.text_muted).truncate().min_w(0.0).shrink().help_when_truncated(task)))
        .child(row().grow(1.0))
        .children((waiting > 1).then(|| text(format!("1 of {waiting}")).font(theme::text(12.0)).color(k.c.text_muted)));
    let foot = row()
        .w_full()
        .gap(16.0)
        .items_start()
        .child(col().grow(1.0).min_w(0.0).children(approval.reason.clone().map(|reason| text(reason).font(theme::text(12.0)).color(k.c.text_muted).wrap_anywhere().selectable(true).py(4.0))))
        .child(answers(s, &info.id, approval, answer, k, layer));
    let content = crate::keyboard::returning(col())
        .key(key(&approval.request))
        .w_full()
        .px(PAD)
        .pt(12.0)
        .pb(12.0)
        .gap(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .role("group")
        .label(label)
        .child(head)
        .child(detail(approval, answer, s.detail_room(&info.id), k))
        .child(foot);
    let live = s.approvals.front.as_ref().is_some_and(|f| f.live && f.tab == info.id && f.request == approval.request);
    if answer.is_some() || !live { content.inert() } else { content }
}

fn detail(approval: &Approval, answer: Option<Answer>, room: f32, k: &Kit) -> El {
    let key = format!("approval-detail-{}", approval.request);
    let declined = answer.is_some_and(|a| !a.allows());
    // One line is struck through. More lines only dim, since a line through each would hide them.
    let one_line = memo::layout_size(&key).filter(|[_, height]| *height < 1.5 * LINE);
    let strike = one_line.map(|[width, _]| el().key("strike").pin(Some(0.0), Some(LINE / 2.0), None, None).h(1.0).fill(k.c.text_muted).animated_width(if declined { width } else { 0.0 }, STRIKE));
    let words = text(approval.detail.clone()).key(key).font(theme::mono(12.0).lh(LINE)).color(if declined { k.c.text_muted } else { k.c.text_base }).wrap_anywhere().selectable(true);
    el().w_full().radius(8.0).fill(theme::well(k.dark)).px(12.0).py(8.0).child(
        col()
            .key("approval-scroll")
            .w_full()
            .max_h(room)
            .scroll(rune::ScrollSpec { stick_bottom: false })
            .scroll_edge_fade(DETAIL_FADE)
            .child(row().w_full().child(row().shrink().min_w(0.0).child(words.shrink().min_w(0.0)).children(strike))),
    )
}

fn answers(s: &Comet, tab: &str, approval: &Approval, answer: Option<Answer>, k: &Kit, layer: &mut Vec<El>) -> El {
    let press = |answer: Answer| {
        let (tab, request) = (tab.to_owned(), approval.request.clone());
        move |s: &mut Comet, tx: &mut Tx| {
            let by_key = tx.focus_visible() && tx.focus_within(DOCK);
            s.answer_approval(&tab, &request, answer, by_key, tx);
        }
    };
    let allowed = answer.is_some_and(Answer::allows);
    let shown = |on: bool| if on { 1.0 } else { 0.0 };
    let button = |label: &str, keys: &str| {
        let (button, keys) = (theme::small_button(label), keys.to_owned());
        if s.approves_by_key() { button.trailing_with(move |ink| text(keys.clone()).font(theme::text(12.0)).color(ink.alpha(KEYS_ALPHA))) } else { button }
    };
    let decline = button("Decline", DECLINE_KEYS).variant(ButtonVariant::GhostMuted).on_press(press(Answer::Decline)).build(k).key("decline").h(BUTTON).opacity(shown(!allowed)).opacity_motion(CONFIRM);
    let allow = button("Approve", APPROVE_KEYS).variant(ButtonVariant::Submit).on_press(press(Answer::Allow)).build(k).key("allow").h(BUTTON).corners([BUTTON_RADIUS, 0.0, 0.0, BUTTON_RADIUS]);
    let open = s.approvals.menu.as_ref() == Some(&approval.request) && answer.is_none();
    let request = approval.request.clone();
    let more = IconButton::new(&ic::CHEVRON_DOWN)
        .variant(IconButtonVariant::Submit)
        .size_px(24.0, BUTTON)
        .label("More approval options")
        .on_press(move |s: &mut Comet| s.approvals.menu = if open { None } else { Some(request.clone()) })
        .build(k)
        .key("approval-more")
        .expanded(open)
        .corners([0.0, BUTTON_RADIUS, BUTTON_RADIUS, 0.0]);
    let mut menu = Menu::new(MENU).trigger(more).open(open).placement(Placement::TopEnd).min_width(200.0).on_close(|s: &mut Comet| s.approvals.menu = None);
    if approval.allow_session {
        menu = menu.item(MenuItem::new("Always allow this session").on_select_tx(press(Answer::AllowSession)));
    }
    let menu = menu.item(MenuItem::new("Cancel and stop the turn").on_select_tx(press(Answer::Cancel))).build(k, layer);
    let divider = el().w(1.0).h(BUTTON - 12.0).fill(k.c.submit_icon.alpha(0.22));
    let buttons = row().items_center().child(allow).child(divider).child(menu).opacity(shown(!allowed)).opacity_motion(CONFIRM);
    let tick = row().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).center().inert().opacity(shown(allowed)).opacity_motion(CONFIRM).scale(if allowed { 1.0 } else { 0.9 }).scale_motion(CONFIRM).child(icon(&ic::CHECK, 16.0).color(k.c.submit_icon));
    let faded = answer.is_some() && !allowed;
    let approve = el().radius(BUTTON_RADIUS).fill(k.c.bg_icon_button_contrast).opacity(if faded { FADED } else { 1.0 }).opacity_motion(CONFIRM).child(buttons).child(tick);
    row().gap(4.0).items_center().child(decline).child(approve)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::{CoreMessage, TabInfo};
    use rune::{Env, Runtime};
    use serde_json::{Value, json};

    const FRAME: f64 = 1.0 / 60.0;
    const COMMAND: &str = "rm -rf dist";
    const LAST: &str = "The last line of the thread.";

    fn send(rt: &mut Runtime<Comet>, message: Value) {
        let message = serde_json::from_value::<CoreMessage>(message).unwrap();
        rt.update(move |s, tx| s.receive_in(Event::Message(message), tx));
    }

    fn item(id: &str, detail: &str, answered: bool) -> Value {
        json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "permission", "id": id, "requestId": id, "tool": "Bash", "kind": "command", "detail": detail, "reason": "It deletes the build folder", "allowSession": true, "answered": answered } } })
    }

    fn frames(rt: &mut Runtime<Comet>, count: usize) {
        for _ in 0..count {
            rt.frame(FRAME);
        }
    }

    fn window(requests: &[&str]) -> Runtime<Comet> {
        let mut s = Comet::default();
        s.receive(Event::Ready(crate::shell::local_core())).unwrap();
        s.receive(Event::Message(CoreMessage::Tabs { tabs: vec![TabInfo::test("t", "/code/x")], active: Some("t".into()) })).unwrap();
        let mut rt = Runtime::new(s, crate::shell::view, (1280.0, 820.0), Env { system_dark: true, scale: 2.0 });
        rt.poll = Some(crate::shell::poll);
        rt.on_key = Some(crate::keyboard::on_key);
        let words = |i: usize| format!("Reply {i}, one of the many that fill the thread past the window's height.");
        let mut items: Vec<Value> = (0..40).map(|i| json!({ "type": "text", "id": format!("x{i}"), "text": words(i), "done": true })).collect();
        items.push(json!({ "type": "text", "id": "last", "text": LAST, "done": true }));
        let rows: Vec<Value> = items.iter().map(|i| json!({ "type": "item", "id": i["id"] })).collect();
        send(&mut rt, json!({ "type": "session.history", "tabId": "t", "items": items, "rows": rows }));
        send(&mut rt, json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } }));
        frames(&mut rt, 60);
        for id in requests {
            send(&mut rt, item(id, COMMAND, false));
        }
        frames(&mut rt, 60);
        let _ = rt.state.sent();
        rt
    }

    fn click(rt: &mut Runtime<Comet>, key: &str) {
        let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} shows"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(FRAME);
    }

    /// The answers sent since the last look.
    fn answers(rt: &Runtime<Comet>) -> Vec<(String, String)> {
        let sent = rt.state.sent().into_iter().filter(|m| m["type"] == "permission.answer");
        sent.map(|m| (m["requestId"].as_str().unwrap().to_owned(), m["answer"].as_str().unwrap().to_owned())).collect()
    }

    /// Where the composer starts and the thread ends.
    fn edges(rt: &Runtime<Comet>) -> (f32, f32) {
        let elements = rt.elements();
        let composer = elements.iter().find(|e| e.key.as_deref() == Some("composer")).expect("the composer shows").rect;
        let last = elements.iter().find(|e| e.text.as_deref() == Some(LAST)).expect("the last line shows").rect;
        (composer[1], last[1] + last[3])
    }

    fn waits(rt: &Runtime<Comet>) -> bool {
        rt.find("allow").is_some()
    }

    #[test]
    fn the_thread_stays_on_the_composer_as_a_request_comes_and_goes() {
        let mut rt = window(&[]);
        let (rest, last) = edges(&rt);
        let gap = rest - last;
        let follow = |rt: &mut Runtime<Comet>, up: bool| {
            let mut at = edges(rt).0;
            let mut steps = 0;
            for _ in 0..60 {
                rt.frame(FRAME);
                let (composer, last) = edges(rt);
                assert!((composer - last - gap).abs() < 0.6, "the thread keeps its place on the composer: {}", composer - last);
                assert!(if up { composer <= at } else { composer >= at }, "one way only: {at} to {composer}");
                steps += usize::from((composer - at).abs() > 0.5);
                at = composer;
            }
            assert!(steps > 5, "it moves over several frames, not {steps}");
            at
        };
        send(&mut rt, item("a", COMMAND, false));
        assert!(follow(&mut rt, true) < rest - 60.0);
        click(&mut rt, "allow");
        send(&mut rt, item("a", COMMAND, true));
        assert_eq!(follow(&mut rt, false), rest);
        assert!(!waits(&rt) && rt.state.approvals.answered.is_none());
    }

    #[test]
    fn an_answer_shows_before_the_request_leaves() {
        let mut rt = window(&["a"]);
        let at = edges(&rt).0;
        click(&mut rt, "allow");
        send(&mut rt, item("a", COMMAND, true));
        frames(&mut rt, 12);
        assert_eq!(edges(&rt).0, at, "the tick shows first");
        frames(&mut rt, 60);
        assert!(edges(&rt).0 > at);
    }

    #[test]
    fn the_keyboard_waits_for_no_animation() {
        let mut rt = window(&["a"]);
        while rt.presented_focus_key() != Some("allow") {
            rt.key(KeyEvent { key: Key::Tab, mods: Mods::default() });
            rt.frame(FRAME);
        }
        let at = edges(&rt).0;
        rt.key(KeyEvent { key: Key::Text(" ".into()), mods: Mods::default() });
        rt.frame(FRAME);
        assert_eq!(answers(&rt), [("a".to_owned(), "allow".to_owned())]);
        send(&mut rt, item("a", COMMAND, true));
        frames(&mut rt, 3);
        assert!(edges(&rt).0 > at, "the request is on its way out");
    }

    #[test]
    fn a_declined_command_is_struck_through_from_its_start() {
        let mut rt = window(&["a"]);
        let rect = |rt: &Runtime<Comet>, key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("{key} shows")).rect;
        let words = rect(&rt, "approval-detail-a");
        click(&mut rt, "decline");
        frames(&mut rt, 3);
        let drawing = rect(&rt, "strike");
        assert!(drawing[0] == words[0] && drawing[2] > 0.0 && drawing[2] < words[2], "{drawing:?} over {words:?}");
        frames(&mut rt, 15);
        assert!((rect(&rt, "strike")[2] - words[2]).abs() < 1.0);
    }

    #[test]
    fn a_long_command_wraps_and_shows_whole() {
        let mut rt = window(&[]);
        send(&mut rt, item("a", &"docker run --rm ghcr.io/northwind/builder ".repeat(8), false));
        frames(&mut rt, 60);
        let elements = rt.elements();
        let rect = |key: &str| elements.iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("{key} shows")).rect;
        let (words, well) = (rect("approval-detail-a"), rect("approval-scroll"));
        assert!(words[3] > LINE && words[0] + words[2] <= well[0] + well[2] + 0.5, "{words:?} in {well:?}");
    }

    #[test]
    fn a_second_click_answers_no_other_request() {
        let mut rt = window(&["a", "b"]);
        assert!(rt.elements().iter().any(|e| e.text.as_deref() == Some("1 of 2")));
        let (x, y) = rt.find("allow").unwrap();
        for _ in 0..3 {
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            rt.frame(FRAME);
        }
        assert_eq!(answers(&rt), [("a".to_owned(), "allow".to_owned())]);
        send(&mut rt, item("a", COMMAND, true));
        frames(&mut rt, 60);
        assert!(rt.find("approval-b").is_some() && rt.find("approval-a").is_none(), "then the next one asks");
        click(&mut rt, "decline");
        assert_eq!(answers(&rt), [("b".to_owned(), "decline".to_owned())]);
    }

    #[test]
    fn a_click_meant_for_a_request_answered_elsewhere_answers_no_other() {
        let mut rt = window(&["a", "b"]);
        let (x, y) = rt.find("allow").unwrap();
        send(&mut rt, item("a", COMMAND, true));
        for _ in 0..12 {
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            rt.frame(FRAME);
        }
        assert!(answers(&rt).is_empty(), "the next request came under the pointer");
        frames(&mut rt, 30);
        click(&mut rt, "allow");
        assert_eq!(answers(&rt), [("b".to_owned(), "allow".to_owned())]);
    }

    #[test]
    fn the_menu_holds_the_rarer_answers() {
        for (words, answer) in [("Always allow this session", "allow-session"), ("Cancel and stop the turn", "cancel")] {
            let mut rt = window(&["a"]);
            click(&mut rt, "approval-more");
            frames(&mut rt, 30);
            let [x, y, w, h] = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(words)).unwrap_or_else(|| panic!("{words} shows")).rect;
            rt.pointer_down(x + w / 2.0, y + h / 2.0);
            rt.pointer_up(x + w / 2.0, y + h / 2.0);
            rt.frame(FRAME);
            assert_eq!(answers(&rt), [("a".to_owned(), answer.to_owned())]);
        }
    }

    fn chord(rt: &mut Runtime<Comet>, key: Key) {
        rt.key(KeyEvent { key, mods: Mods { ctrl: true, ..Mods::default() } });
        rt.frame(FRAME);
    }

    #[test]
    fn control_with_return_or_delete_answers_from_the_composer_and_leaves_the_draft() {
        for (key, answer) in [(Key::Enter, "allow"), (Key::Backspace, "decline")] {
            for focused in [true, false] {
                let mut rt = window(&["a", "b"]);
                rt.update(move |s, tx| {
                    s.drafts.edit("t").insert("Then ship");
                    if focused { tx.focus(crate::keyboard::COMPOSER, false) } else { tx.blur() }
                });
                frames(&mut rt, 2);
                chord(&mut rt, key.clone());
                chord(&mut rt, key.clone());
                assert_eq!(answers(&rt), [("a".to_owned(), answer.to_owned())], "focused: {focused}");
                assert_eq!(rt.state.drafts.text("t"), "Then ship");
                send(&mut rt, item("a", COMMAND, true));
                rt.frame(FRAME);
                chord(&mut rt, key.clone());
                assert!(answers(&rt).is_empty(), "the next request settles first");
                frames(&mut rt, 30);
                chord(&mut rt, key.clone());
                assert_eq!(answers(&rt), [("b".to_owned(), answer.to_owned())]);
            }
        }
    }

    #[test]
    fn a_plain_return_approves_nothing_and_with_no_request_the_chord_does_nothing() {
        let mut rt = window(&["a"]);
        rt.update(|_, tx| tx.focus(crate::keyboard::COMPOSER, false));
        rt.key(KeyEvent { key: Key::Enter, mods: Mods::default() });
        frames(&mut rt, 2);
        assert!(answers(&rt).is_empty());
        let mut rt = window(&[]);
        rt.update(|s, tx| {
            s.drafts.edit("t").insert("Then ship");
            tx.focus(crate::keyboard::COMPOSER, false);
        });
        frames(&mut rt, 2);
        chord(&mut rt, Key::Enter);
        assert!(rt.state.sent().iter().all(|m| m["type"] != "permission.answer"));
    }

    #[test]
    fn a_request_the_core_did_not_take_asks_again() {
        let mut rt = window(&["a"]);
        click(&mut rt, "allow");
        frames(&mut rt, 60);
        assert_eq!(answers(&rt).len(), 1);
        click(&mut rt, "allow");
        assert!(answers(&rt).is_empty(), "it still waits for the core");
        frames(&mut rt, 120);
        click(&mut rt, "allow");
        assert_eq!(answers(&rt).len(), 1);
    }

    #[test]
    fn with_no_core_the_request_stays_and_says_so() {
        let mut rt = window(&["a"]);
        rt.update(|s, tx| s.receive_in(Event::Reconnecting { reason: "The core stopped.".into(), attempt: 1 }, tx));
        frames(&mut rt, 30);
        click(&mut rt, "allow");
        frames(&mut rt, 60);
        assert!(answers(&rt).is_empty() && waits(&rt));
        assert_eq!(rt.state.toasts.messages(), [crate::composer::NOT_CONNECTED]);
    }

    #[test]
    fn a_request_names_the_agent_that_asks_and_its_task() {
        let task = json!({ "id": "s", "description": "Test the retry fix", "agent": "codex", "branch": "comet/retry", "status": "running", "startedAt": 0.0, "items": [] });
        for (subagent, agent, place) in [(None, "Claude Code", None), (Some("s"), "Codex", Some("Test the retry fix · comet/retry")), (Some("gone"), "Claude Code", None)] {
            let mut rt = window(&[]);
            send(&mut rt, json!({ "type": "session.event", "tabId": "t", "event": { "kind": "subagent", "subagent": task } }));
            let mut request = item("r", COMMAND, false);
            request["event"]["item"]["subagentId"] = json!(subagent);
            send(&mut rt, request);
            send(&mut rt, json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "question", "id": "q", "requestId": "q", "questions": [{ "header": "File", "question": "Which file?", "options": [], "multiSelect": false }], "subagentId": subagent } } }));
            frames(&mut rt, 60);
            let shows = |words: &str| rt.elements().iter().any(|e| e.text.as_deref() == Some(words));
            assert!(shows(&format!("{agent} wants to run a command")), "{subagent:?}");
            assert_eq!(rt.find("approval-task").is_some(), place.is_some(), "{subagent:?}");
            assert_eq!(rt.find("question-task").is_some(), place.is_some(), "{subagent:?}");
            if let Some(place) = place {
                assert!(shows(place) && shows(&format!("{agent} · {place}")));
            }
        }
    }
}
