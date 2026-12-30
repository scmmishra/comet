//! Shares out the height of a session. A request, a question and the queue all sit above the message box, and
//! together they could push the thread and the box's own buttons out of a short window.

use crate::shell::Comet;
use rune::memo;

/// What stays of the thread, so the user can read what a request is about.
const THREAD: f32 = 120.0;
/// The message box with two lines in it, and the space around it.
const BOX: f32 = 124.0;
/// A request without the well its command is in, and the least of that well.
const APPROVAL: f32 = 102.0;
const DETAIL: (f32, f32) = (40.0, 160.0);
/// A question without its options, and the least of those.
const QUESTION: f32 = 39.0;
const OPTIONS: (f32, f32) = (110.0, 320.0);
/// One queued message with its buttons. With less room, a line says how many wait.
const QUEUED: f32 = 88.0;
const QUEUE_SHARE: f32 = 0.45;
const DRAFT_SHARE: f32 = 0.4;
const DRAFT_LINES: (usize, usize) = (2, 12);

/// The height of the session under its header, until it is first laid out.
pub const SESSION_HEIGHT: f32 = 720.0;

impl Comet {
    fn has_requests(&self, tab: &str) -> (bool, bool) {
        self.threads.get(tab).map_or((false, false), |t| (t.approvals().next().is_some(), t.pending_question().is_some()))
    }

    fn above_box(&self) -> f32 {
        self.session_height - THREAD - BOX
    }

    /// Whether a request leaves no room for the options of a question, which then starts folded.
    pub fn is_crowded(&self, tab: &str) -> bool {
        self.has_requests(tab) == (true, true) && self.above_box() < APPROVAL + DETAIL.0 + QUESTION + OPTIONS.0
    }

    /// The most of a request's command that shows before it scrolls.
    pub fn detail_room(&self, tab: &str) -> f32 {
        let question = match self.threads.get(tab).and_then(|t| t.pending_question()) {
            Some((request, _)) if self.is_folded(tab, request) => QUESTION,
            Some(_) => QUESTION + OPTIONS.0,
            None => 0.0,
        };
        (self.above_box() - APPROVAL - question).clamp(DETAIL.0, DETAIL.1)
    }

    /// The most of a question's options that shows before they scroll.
    pub fn options_room(&self, tab: &str) -> f32 {
        (self.above_box() - approval_height(self, tab) - QUESTION).clamp(OPTIONS.0, OPTIONS.1)
    }

    /// The most the queue takes before it scrolls. None if a request or a question leaves too little for one message.
    pub fn queue_room(&self, tab: &str) -> Option<f32> {
        let most = QUEUE_SHARE * self.session_height;
        if self.has_requests(tab) == (false, false) {
            return Some(self.above_box().clamp(QUEUED, most.max(QUEUED)));
        }
        let left = self.above_box() - approval_height(self, tab) - question_height(self, tab);
        (left >= QUEUED).then_some(left.min(most))
    }

    /// How many lines a draft takes before it scrolls.
    pub fn draft_lines(&self, line: f32) -> usize {
        ((DRAFT_SHARE * self.session_height / line) as usize).clamp(DRAFT_LINES.0, DRAFT_LINES.1)
    }
}

fn approval_height(s: &Comet, tab: &str) -> f32 {
    let Some(approval) = s.threads.get(tab).and_then(|t| t.approvals().next()) else { return 0.0 };
    memo::layout_size(&crate::approvals::key(&approval.request)).map_or(APPROVAL + DETAIL.0, |[_, height]| height)
}

fn question_height(s: &Comet, tab: &str) -> f32 {
    let Some((request, _)) = s.threads.get(tab).and_then(|t| t.pending_question()) else { return 0.0 };
    if s.is_folded(tab, request) {
        return QUESTION;
    }
    QUESTION + memo::layout_size(&s.options_key(request)).map_or(OPTIONS.0, |[_, height]| height)
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{get, message, settle, type_words, window};
    use crate::shell::Comet;
    use rune::Runtime;
    use serde_json::json;

    const SMALLEST: (f32, f32) = (720.0, 480.0);

    fn item(rt: &mut Runtime<Comet>, item: serde_json::Value) {
        get(rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": item } })));
    }

    fn asks(size: (f32, f32)) -> Runtime<Comet> {
        let mut rt = window();
        rt.set_viewport(size, 2.0);
        settle(&mut rt);
        let options: Vec<_> = (1..=8).map(|n| json!({ "label": format!("Answer {n}"), "description": "" })).collect();
        item(&mut rt, json!({ "type": "question", "id": "q", "requestId": "q", "questions": [{ "header": "Tests", "question": "Which tests?", "options": options, "multiSelect": true }], "answered": false }));
        let detail = ["pnpm test"; 30].join("\n");
        item(&mut rt, json!({ "type": "permission", "id": "a", "requestId": "a", "tool": "Bash", "kind": "command", "detail": detail, "allowSession": true, "answered": false }));
        settle(&mut rt);
        rt
    }

    fn bottom(rt: &Runtime<Comet>, key: &str) -> f32 {
        let [_, y, _, height] = rt.presented(key).unwrap_or_else(|| panic!("{key} shows")).0;
        y + height
    }

    #[test]
    fn a_question_starts_folded_only_beside_a_request_in_a_short_window() {
        for (size, folded) in [(SMALLEST, true), ((1280.0, 820.0), false)] {
            let rt = asks(size);
            assert_eq!(rt.state.is_folded("t", "q"), folded, "{size:?}");
            assert!(bottom(&rt, "composer") <= size.1, "{size:?}: the message box stays in the window");
        }
    }

    #[test]
    fn a_question_the_user_opened_stays_open_in_a_short_window() {
        let mut rt = asks(SMALLEST);
        crate::keyboard::tests::click(&mut rt, "question-fold");
        assert!(!rt.state.is_folded("t", "q"));
        rt.set_viewport((1280.0, 820.0), 2.0);
        settle(&mut rt);
        assert!(!rt.state.is_folded("t", "q"));
    }

    #[test]
    fn a_long_draft_leaves_its_buttons_in_the_smallest_window() {
        let mut rt = window();
        rt.set_viewport(SMALLEST, 2.0);
        settle(&mut rt);
        type_words(&mut rt, &["a line of a draft"; 20].join("\n"));
        assert!(bottom(&rt, "composer") <= SMALLEST.1);
    }
}
