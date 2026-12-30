use crate::shell::Comet;
use rune::TextEdit;
use std::collections::HashMap;

const MOVED: &str = "The question is over. What you typed is in your message.";

struct Answer {
    text: TextEdit,
    in_field: bool,
    sent: bool,
}

#[derive(Default)]
pub struct Answers(HashMap<String, Answer>);

impl Answers {
    pub fn typed(&self, request: &str) -> &str {
        self.0.get(request).filter(|a| a.in_field).map_or("", |a| a.text.text.trim())
    }

    pub fn in_field(&self, request: &str) -> bool {
        self.0.get(request).is_some_and(|a| a.in_field)
    }

    pub fn sent(&self, request: &str) -> bool {
        self.0.get(request).is_some_and(|a| a.sent)
    }

    pub fn show(&mut self, request: &str, words: &str) {
        if let Some(answer) = self.0.get_mut(request) {
            answer.text.replace_text(words);
        }
    }

    pub fn clear(&mut self, request: &str) {
        if let Some(answer) = self.0.get_mut(request) {
            answer.text.clear();
        }
    }
}

impl Comet {
    fn open_request(&self, tab: &str) -> Option<&str> {
        self.threads.get(tab)?.pending_question().map(|(request, _)| request)
    }

    pub fn answering(&self, tab: &str) -> Option<&str> {
        self.open_request(tab).filter(|request| self.drafts.answers.in_field(request))
    }

    pub fn field(&self, tab: &str) -> Option<&TextEdit> {
        self.text_of(tab, self.answering(tab))
    }

    pub fn field_mut(&mut self, tab: &str) -> &mut TextEdit {
        let request = self.answering(tab).map(str::to_owned);
        self.text_of_mut(tab, request.as_deref())
    }

    fn text_of(&self, tab: &str, request: Option<&str>) -> Option<&TextEdit> {
        match request {
            Some(request) => self.drafts.answers.0.get(request).map(|a| &a.text),
            None => self.drafts.message(tab),
        }
    }

    fn text_of_mut(&mut self, tab: &str, request: Option<&str>) -> &mut TextEdit {
        match request {
            Some(request) => &mut self.drafts.answers.0.get_mut(request).expect("a question that took the field has an answer").text,
            None => self.drafts.edit(tab),
        }
    }

    pub fn changing_field<T>(&mut self, tab: &str, change: impl FnOnce(&mut Comet) -> T) -> T {
        let before = self.answering(tab).map(str::to_owned);
        let changed = change(self);
        let moved = self.move_answer(tab, before.as_deref());
        self.meet_question(tab, before.as_deref().filter(|_| !moved));
        let after = self.answering(tab).map(str::to_owned);
        if before != after && self.workspace.active.as_deref() == Some(tab) {
            self.drafts.forget_list();
        }
        if before != after && self.text_of(tab, before.as_deref()).is_some_and(|text| text.focused) {
            let left = self.text_of_mut(tab, before.as_deref());
            left.finish_composition();
            left.focused = false;
            self.text_of_mut(tab, after.as_deref()).focused = true;
        }
        changed
    }

    fn move_answer(&mut self, tab: &str, request: Option<&str>) -> bool {
        let Some(request) = request.filter(|request| self.open_request(tab) != Some(request)) else { return false };
        let Some(answer) = self.drafts.answers.0.get_mut(request).filter(|a| a.in_field && !a.sent) else { return false };
        answer.in_field = false;
        answer.text.finish_composition();
        let words = answer.text.text.trim().to_owned();
        if words.is_empty() {
            return false;
        }
        answer.text.clear();
        let typing = std::mem::take(&mut answer.text.focused);
        self.drafts.put_after(tab, &words, &[]);
        if typing {
            self.let_go_of_field(tab);
        }
        self.toasts.show(MOVED, false);
        true
    }

    fn meet_question(&mut self, tab: &str, before: Option<&str>) {
        let Some(request) = self.open_request(tab).filter(|request| !self.drafts.answers.0.contains_key(*request)).map(str::to_owned) else { return };
        let typing = self.text_of(tab, before).is_some_and(|text| !text.text.is_empty() || text.is_composing());
        let in_field = !typing && (before.is_some() || !self.drafts.has_content(tab));
        self.drafts.answers.0.insert(request, Answer { text: TextEdit::new(""), in_field, sent: false });
    }

    pub fn type_answer(&mut self, tab: &str, request: &str) {
        self.changing_field(tab, |s| {
            if let Some(answer) = s.drafts.answers.0.get_mut(request) {
                answer.in_field = true;
            }
        });
    }

    pub fn type_message(&mut self, tab: &str) {
        self.changing_field(tab, |s| {
            if let Some(request) = s.answering(tab).map(str::to_owned)
                && let Some(answer) = s.drafts.answers.0.get_mut(&request)
            {
                answer.in_field = false;
            }
        });
    }

    pub fn answers_sent(&mut self, tab: &str, request: &str) {
        self.changing_field(tab, |s| {
            if let Some(answer) = s.drafts.answers.0.get_mut(request) {
                answer.text.clear();
                answer.in_field = false;
                answer.sent = true;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::{CoreMessage, QueuedMessage, TabInfo};
    use rune::{Key, KeyEvent, Runtime};
    use serde_json::json;

    fn message(value: serde_json::Value) -> Event {
        Event::Message(serde_json::from_value::<CoreMessage>(value).unwrap())
    }

    fn asked(request: &str, answered: bool) -> Event {
        let options = json!([{ "label": "Unit" }, { "label": "Browser" }]);
        message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "question", "id": format!("item-{request}"), "requestId": request, "answered": answered, "questions": [
            { "header": "Tests", "question": "Which tests?", "options": options, "multiSelect": false },
            { "header": "Where", "question": "Where?", "options": options, "multiSelect": true }
        ] } } }))
    }

    fn window() -> Runtime<Comet> {
        let mut s = Comet::default();
        s.receive(Event::Ready(crate::shell::local_core())).unwrap();
        s.receive(Event::Message(CoreMessage::Tabs { tabs: vec![TabInfo::test("t", "/code/x")], active: Some("t".into()) })).unwrap();
        s.receive(message(json!({ "type": "session.history", "tabId": "t", "items": [{ "type": "user", "id": "u", "text": "Fix it" }] }))).unwrap();
        s.receive(message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } }))).unwrap();
        let mut rt = Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.poll = Some(crate::shell::poll);
        rt.on_key = Some(crate::keyboard::on_key);
        settle(&mut rt);
        let _ = rt.state.sent();
        rt
    }

    fn settle(rt: &mut Runtime<Comet>) {
        for _ in 0..30 {
            rt.frame(1.0 / 60.0);
        }
    }

    fn get(rt: &mut Runtime<Comet>, event: Event) {
        rt.update(|s, tx| s.receive_in(event, tx));
        settle(rt);
    }

    fn key(rt: &mut Runtime<Comet>, key: Key) {
        rt.key(KeyEvent { key, mods: Default::default() });
        settle(rt);
    }

    fn type_words(rt: &mut Runtime<Comet>, words: &str) {
        for letter in words.chars() {
            key(rt, Key::Text(letter.to_string()));
        }
    }

    fn click(rt: &mut Runtime<Comet>, at: &str) {
        let (x, y) = rt.find(at).unwrap_or_else(|| panic!("{at} shows"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(rt);
    }

    fn shown(rt: &Runtime<Comet>) -> String {
        rt.state.field("t").map_or(String::new(), |field| field.text.clone())
    }

    fn sent(rt: &Runtime<Comet>, kind: &str) -> Vec<serde_json::Value> {
        rt.state.sent().into_iter().filter(|m| m["type"] == kind).collect()
    }

    fn asked_of(options: serde_json::Value, multi_select: bool) -> Event {
        message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "question", "id": "item-r", "requestId": "r", "answered": false, "questions": [
            { "header": "Tests", "question": "Which tests?", "options": options, "multiSelect": multi_select }
        ] } } }))
    }

    #[test]
    fn a_question_takes_an_empty_field_and_gives_it_back() {
        for end in [asked("r", true), message(json!({ "type": "session.history", "tabId": "t", "items": [] }))] {
            let mut rt = window();
            get(&mut rt, asked("r", false));
            rt.state.drafts.put_before("t", "came back", &[]);
            type_words(&mut rt, "an answer");
            assert_eq!(shown(&rt), "an answer");
            assert_eq!(rt.state.drafts.text("t"), "came back", "what the core returns goes to the message");
            rt.state.field_mut("t").replace_text("");
            get(&mut rt, end);
            assert_eq!(shown(&rt), "came back");
            type_words(&mut rt, "!");
            assert_eq!(rt.state.drafts.text("t"), "came back!", "the keyboard stays in the field");
        }
    }

    #[test]
    fn an_answer_whose_question_is_over_moves_to_the_message_and_nothing_typed_after_it_goes_out() {
        for end in [asked("r", true), message(json!({ "type": "session.history", "tabId": "t", "items": [{ "type": "user", "id": "u", "text": "Fix it" }] }))] {
            let mut rt = window();
            get(&mut rt, asked("r", false));
            rt.state.drafts.put_before("t", "a long draft", &[]);
            type_words(&mut rt, "half an ans");
            get(&mut rt, end);
            type_words(&mut rt, "wer");
            key(&mut rt, Key::Enter);
            assert_eq!(shown(&rt), "a long draft\n\nhalf an ans");
            assert!(sent(&rt, "session.send").is_empty() && sent(&rt, "question.answer").is_empty());
            assert_eq!(rt.state.toasts.messages(), [MOVED]);
            click(&mut rt, "composer-input");
            type_words(&mut rt, "!");
            assert!(shown(&rt).contains('!'), "a click takes the field up again");
        }
    }

    #[test]
    fn an_answer_moves_before_the_next_question_shows() {
        let mut rt = window();
        get(&mut rt, asked("r", false));
        get(&mut rt, asked("later", false));
        type_words(&mut rt, "half");
        get(&mut rt, asked("r", true));
        type_words(&mut rt, "x");
        key(&mut rt, Key::Enter);
        assert_eq!(shown(&rt), "half", "the next question leaves the field to the message");
        assert!(sent(&rt, "question.answer").is_empty());
    }

    #[test]
    fn the_keyboard_unfolds_a_question() {
        let mut rt = window();
        type_words(&mut rt, "a long draft");
        get(&mut rt, asked("r", false));
        let folded = |rt: &Runtime<Comet>| rt.elements().iter().any(|e| e.key.as_deref() == Some("question-fold-body") && e.inert && e.rect[3] < 1.0);
        click(&mut rt, "question-fold");
        assert!(folded(&rt));
        click(&mut rt, "composer-input");
        for _ in 0..4 {
            if folded(&rt) {
                rt.key(KeyEvent { key: Key::Tab, mods: rune::Mods { shift: true, ..Default::default() } });
                settle(&mut rt);
                if rt.presented_focus_key() == Some("question-fold") {
                    key(&mut rt, Key::Text(" ".into()));
                }
            }
        }
        assert!(!folded(&rt), "the fold is a Tab stop");
        assert_eq!(rt.state.drafts.text("t"), "a long draft");
    }

    #[test]
    fn words_of_a_message_never_go_out_as_an_answer() {
        let mut rt = window();
        type_words(&mut rt, "half a sen");
        get(&mut rt, asked("r", false));
        type_words(&mut rt, "tence");
        assert_eq!(rt.state.drafts.text("t"), "half a sentence");
        key(&mut rt, Key::Enter);
        assert!(sent(&rt, "question.answer").is_empty());
        type_words(&mut rt, "more");
        assert_eq!(rt.state.drafts.text("t"), "more", "an empty field after a send is still the message's");
        key(&mut rt, Key::Enter);
        assert!(sent(&rt, "question.answer").is_empty());
    }

    #[test]
    fn a_question_leaves_the_field_to_a_word_being_composed_and_to_a_message_of_images() {
        for draft in ["composed", "image"] {
            let mut rt = window();
            match draft {
                "composed" => rt.ime(rune::Ime::Preedit("に".into(), None, Vec::new())),
                _ => rt.state.drafts.put_after("t", "", &[crate::protocol::ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() }]),
            }
            settle(&mut rt);
            get(&mut rt, asked("r", false));
            assert_eq!(rt.state.answering("t"), None, "{draft}");
        }
    }

    #[test]
    fn the_file_the_arrows_chose_stays_chosen_while_the_agent_works() {
        let mut rt = window();
        type_words(&mut rt, "@lo");
        rt.update(|s, _| s.found_files("/code/x".into(), "lo".into(), vec!["src/login.ts".into(), "src/logout.ts".into()]));
        settle(&mut rt);
        key(&mut rt, Key::Down);
        get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } })));
        key(&mut rt, Key::Enter);
        assert_eq!(rt.state.drafts.text("t"), "@src/logout.ts ");
    }

    #[test]
    fn a_held_enter_that_answers_does_not_send_the_message_that_comes_back() {
        for cmd in [false, true] {
            let mut rt = window();
            get(&mut rt, asked("r", false));
            rt.state.drafts.put_before("t", "a long draft", &[]);
            let enter = || KeyEvent { key: Key::Enter, mods: rune::Mods { cmd, ..Default::default() } };
            for answer in ["Unit", "here"] {
                type_words(&mut rt, answer);
                rt.key(enter());
                settle(&mut rt);
            }
            assert_eq!(sent(&rt, "question.answer").len(), 1);
            rt.repeat_key(enter());
            settle(&mut rt);
            assert!(sent(&rt, "session.send").is_empty());
            assert_eq!(shown(&rt), "a long draft");
        }
    }

    #[test]
    fn enter_on_a_message_sends_it_while_a_question_waits() {
        let mut rt = window();
        type_words(&mut rt, "and the docs");
        get(&mut rt, asked("r", false));
        key(&mut rt, Key::Enter);
        assert_eq!(sent(&rt, "session.send").iter().map(|m| m["text"].clone()).collect::<Vec<_>>(), ["and the docs"]);
    }

    #[test]
    fn picking_an_option_leaves_the_message_and_its_images() {
        let mut rt = window();
        let image = crate::protocol::ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        rt.state.drafts.put_after("t", "a long draft", &[image]);
        get(&mut rt, asked("r", false));
        click(&mut rt, "option-0");
        assert_eq!(rt.state.drafts.text("t"), "a long draft");
        click(&mut rt, "option-1");
        click(&mut rt, "answer");
        assert_eq!(sent(&rt, "question.answer")[0]["answers"], json!({ "Which tests?": "Unit", "Where?": "Browser" }));
        assert_eq!(rt.state.drafts.text("t"), "a long draft");
        click(&mut rt, "composer-input");
        key(&mut rt, Key::Enter);
        let message = sent(&rt, "session.send");
        assert_eq!((message[0]["text"].as_str(), message[0]["images"].as_array().map(Vec::len)), (Some("a long draft"), Some(1)));
    }

    #[test]
    fn the_keyboard_alone_answers_over_a_message() {
        let mut rt = window();
        type_words(&mut rt, "a long draft");
        get(&mut rt, asked("r", false));
        rt.key(KeyEvent { key: Key::Tab, mods: rune::Mods { shift: true, ..Default::default() } });
        settle(&mut rt);
        // Rune presses a button with Space, as macOS does.
        key(&mut rt, Key::Text(" ".into()));
        type_words(&mut rt, "Unit, please");
        key(&mut rt, Key::Enter);
        assert_eq!(shown(&rt), "", "the next question starts with an empty answer");
        rt.key(KeyEvent { key: Key::Text("z".into()), mods: rune::Mods { cmd: true, ..Default::default() } });
        settle(&mut rt);
        assert_eq!(shown(&rt), "", "and undo does not bring back the last one's");
        type_words(&mut rt, "here");
        key(&mut rt, Key::Enter);
        assert_eq!(sent(&rt, "question.answer")[0]["answers"], json!({ "Which tests?": "Unit, please", "Where?": "here" }));
        type_words(&mut rt, " goes on");
        assert_eq!(rt.state.drafts.text("t"), "a long draft goes on");
    }

    #[test]
    fn a_queued_task_answer_offers_no_edit() {
        for task in [false, true] {
            let mut rt = window();
            let queued = QueuedMessage { id: "m".into(), text: "Comet: The Codex subagent “Fix it” finished.".into(), images: Vec::new(), task };
            get(&mut rt, Event::Message(CoreMessage::Queue { tab_id: "t".into(), messages: vec![queued], held: false }));
            assert_eq!(rt.find("edit-queued").is_some(), !task, "task: {task}");
        }
    }

    fn queue(rt: &mut Runtime<Comet>, messages: Vec<QueuedMessage>) {
        get(rt, Event::Message(CoreMessage::Queue { tab_id: "t".into(), messages, held: false }));
    }

    fn waiting(id: usize, text: &str) -> QueuedMessage {
        QueuedMessage { id: format!("m{id}"), text: text.into(), images: Vec::new(), task: false }
    }

    fn rect(rt: &Runtime<Comet>, key: &str) -> [f32; 4] {
        rt.presented(key).unwrap_or_else(|| panic!("{key} shows")).0
    }

    #[test]
    fn a_long_queued_message_takes_no_more_room_than_a_few_lines() {
        let heights = [5, 200].map(|lines| {
            let mut rt = window();
            queue(&mut rt, vec![waiting(0, &vec!["a line of a log"; lines].join("\n"))]);
            rect(&rt, "queue")[3]
        });
        assert_eq!(heights[0], heights[1]);
    }

    #[test]
    fn a_long_queue_leaves_the_composer_and_a_question_in_the_smallest_window() {
        let mut rt = window();
        rt.set_viewport((720.0, 480.0), 2.0);
        let log = ["a line of a log"; 20].join("\n");
        queue(&mut rt, (0..20).map(|id| waiting(id, &log)).collect());
        click(&mut rt, "queue-more");
        let bottom = |rt: &Runtime<Comet>, key: &str| rect(rt, key)[1] + rect(rt, key)[3];
        assert!(bottom(&rt, "composer") <= 480.0);
        get(&mut rt, asked("r", false));
        assert!(bottom(&rt, "composer") <= 480.0 && bottom(&rt, "answer") <= 480.0);
        assert!(rt.find("queue-list").is_none() && rt.find("queue-count").is_some(), "a line says how many wait");
    }

    #[test]
    fn a_long_option_wraps_beside_its_number_at_every_width() {
        let long = ["Keep the old endpoint and add a new one beside it"; 5].join(", ");
        for (width, label) in [(1280.0, long.clone()), (720.0, long), (720.0, "x".repeat(400))] {
            let mut rt = window();
            rt.set_viewport((width, 820.0), 2.0);
            get(&mut rt, asked_of(json!([{ "label": label }, { "label": "Browser" }]), false));
            let [long, short] = ["option-0", "option-1"].map(|key| rect(&rt, key));
            assert!(long[3] > short[3], "{width}: it takes more lines");
            let elements: Vec<_> = rt.elements().into_iter().filter(|e| e.path.contains("/option-0/")).collect();
            let [words, number] = [&label, "1"].map(|text| elements.iter().find(|e| e.text.as_deref() == Some(text)).expect("it shows").rect);
            assert!(words[0] + words[2] <= number[0], "{width}: the words end before the number");
            assert!(words[1] + words[3] <= long[1] + long[3] && number[0] + number[2] <= long[0] + long[2], "{width}: both stay in the row");
            assert!(number[1] + number[3] <= long[1] + short[3], "{width}: the number stays beside the first line");
        }
    }

    fn labels(count: usize) -> serde_json::Value {
        (1..=count).map(|n| json!({ "label": format!("Answer {n}") })).collect()
    }

    fn with_control(rt: &mut Runtime<Comet>, words: &str) {
        rt.key(KeyEvent { key: Key::Text(words.into()), mods: rune::Mods { ctrl: true, ..Default::default() } });
        settle(rt);
    }

    fn badges(rt: &Runtime<Comet>) -> Vec<String> {
        rt.elements().into_iter().filter(|e| e.role == "group" && e.path.contains("/option-")).filter_map(|e| e.label).collect()
    }

    fn answered(rt: &Runtime<Comet>) -> Vec<serde_json::Value> {
        sent(rt, "question.answer").into_iter().map(|m| m["answers"]["Which tests?"].clone()).collect()
    }

    #[test]
    fn in_the_text_box_control_and_a_number_answers_and_a_plain_number_types() {
        let mut rt = window();
        get(&mut rt, asked_of(labels(3), false));
        assert_eq!(badges(&rt), ["⌃ 1", "⌃ 2", "⌃ 3"]);
        type_words(&mut rt, "3 retries");
        assert_eq!(shown(&rt), "3 retries");
        with_control(&mut rt, "7");
        assert_eq!((shown(&rt).as_str(), answered(&rt).len()), ("3 retries", 0), "no answer shows that number");
        with_control(&mut rt, "2");
        assert_eq!(answered(&rt), ["Answer 2"]);
    }

    #[test]
    fn outside_a_text_field_a_plain_number_answers_and_one_no_answer_shows_types() {
        for focus in [None, Some("question-fold")] {
            let mut rt = window();
            get(&mut rt, asked_of(labels(3), false));
            rt.update(move |_, tx| match focus {
                Some(key) => tx.focus(key, false),
                None => tx.blur(),
            });
            settle(&mut rt);
            assert_eq!(rt.presented_focus_key(), focus);
            assert_eq!(badges(&rt), ["1", "2", "3"], "{focus:?}");
            with_control(&mut rt, "2");
            assert!(answered(&rt).is_empty(), "{focus:?}");
            key(&mut rt, Key::Text("2".into()));
            assert_eq!(answered(&rt), ["Answer 2"], "{focus:?}");
        }
        let mut rt = window();
        get(&mut rt, asked_of(labels(3), false));
        rt.update(|_, tx| tx.blur());
        settle(&mut rt);
        type_words(&mut rt, "72");
        assert_eq!((shown(&rt).as_str(), answered(&rt).len()), ("72", 0));
    }

    #[test]
    fn control_and_a_number_answers_from_a_find_bar_too() {
        for terminal in [false, true] {
            let mut rt = window();
            get(&mut rt, asked_of(labels(3), false));
            if terminal {
                rt.update(crate::shell::commands::new_terminal);
                settle(&mut rt);
            }
            rt.key(KeyEvent { key: Key::Command('f'), mods: rune::Mods { cmd: true, logo: true, ..Default::default() } });
            settle(&mut rt);
            assert_ne!(rt.presented_focus_key(), Some("composer-input"));
            assert_eq!(badges(&rt), ["⌃ 1", "⌃ 2", "⌃ 3"], "terminal: {terminal}");
            key(&mut rt, Key::Text("1".into()));
            assert!(answered(&rt).is_empty(), "terminal: {terminal}");
            with_control(&mut rt, "2");
            assert_eq!(answered(&rt), ["Answer 2"], "terminal: {terminal}");
        }
    }

    #[test]
    fn a_number_goes_through_every_question_as_a_click_does() {
        let mut rt = window();
        get(&mut rt, asked("r", false));
        type_words(&mut rt, "typed");
        with_control(&mut rt, "1");
        assert_eq!(shown(&rt), "", "a pick takes the place of what was typed");
        with_control(&mut rt, "1");
        with_control(&mut rt, "2");
        with_control(&mut rt, "1");
        assert!(sent(&rt, "question.answer").is_empty(), "several answers wait for the button");
        click(&mut rt, "answer");
        assert_eq!(sent(&rt, "question.answer")[0]["answers"], json!({ "Which tests?": "Unit", "Where?": "Browser" }));
    }

    #[test]
    fn a_pick_after_a_typed_answer_adds_to_no_pick_the_answer_hid() {
        let mut rt = window();
        get(&mut rt, asked_of(labels(3), true));
        click(&mut rt, "option-0");
        let picked = |rt: &Runtime<Comet>| {
            let ink = |label: &str| rt.elements().into_iter().find(|e| e.text.as_deref() == Some(label)).expect("the option").text_color;
            ink("Answer 1") != ink("Answer 2")
        };
        assert!(picked(&rt));
        type_words(&mut rt, "my own");
        assert!(!picked(&rt), "what was typed is the answer");
        click(&mut rt, "option-0");
        assert!(picked(&rt) && shown(&rt).is_empty());
        click(&mut rt, "answer");
        assert_eq!(answered(&rt), ["Answer 1"]);
    }

    #[test]
    fn a_held_number_answers_nothing_and_types_nothing() {
        let mut rt = window();
        get(&mut rt, asked("r", false));
        rt.update(|_, tx| tx.blur());
        settle(&mut rt);
        key(&mut rt, Key::Text("2".into()));
        rt.repeat_key(KeyEvent { key: Key::Text("2".into()), mods: Default::default() });
        settle(&mut rt);
        assert_eq!((badges(&rt).len(), shown(&rt).as_str()), (2, ""));
        assert!(rt.elements().iter().any(|e| e.key.as_deref() == Some("answer") && e.disabled), "nothing is picked in the next question");
        key(&mut rt, Key::Text("2".into()));
        click(&mut rt, "answer");
        rt.update(|_, tx| tx.blur());
        settle(&mut rt);
        rt.repeat_key(KeyEvent { key: Key::Text("2".into()), mods: Default::default() });
        settle(&mut rt);
        assert_eq!((sent(&rt, "question.answer").len(), shown(&rt).as_str()), (1, ""), "nor in the message once the answers went out");
    }

    #[test]
    fn only_the_first_nine_answers_have_a_number() {
        let mut rt = window();
        get(&mut rt, asked_of(labels(11), false));
        assert_eq!(badges(&rt).len(), 9);
        for none in ["0", "10", "11"] {
            with_control(&mut rt, none);
        }
        assert!(answered(&rt).is_empty());
        with_control(&mut rt, "9");
        assert_eq!(answered(&rt), ["Answer 9"]);
    }

    #[test]
    fn numbers_type_while_the_question_is_folded_and_after_its_answer_went_out() {
        for folded in [true, false] {
            let mut rt = window();
            get(&mut rt, asked_of(labels(3), false));
            if folded {
                click(&mut rt, "question-fold");
            } else {
                with_control(&mut rt, "1");
            }
            assert!(badges(&rt).is_empty());
            let _ = rt.state.sent();
            with_control(&mut rt, "2");
            rt.update(|_, tx| tx.blur());
            settle(&mut rt);
            key(&mut rt, Key::Text("2".into()));
            assert_eq!((shown(&rt).as_str(), answered(&rt).len()), ("2", 0), "folded: {folded}");
        }
    }

    #[test]
    fn another_modifier_with_a_number_answers_nothing() {
        let mut rt = window();
        get(&mut rt, asked_of(labels(3), false));
        for focused in [true, false] {
            if !focused {
                rt.update(|_, tx| tx.blur());
                settle(&mut rt);
            }
            for mods in [rune::Mods { cmd: true, logo: true, ..Default::default() }, rune::Mods { ctrl: true, alt: true, ..Default::default() }, rune::Mods { ctrl: true, cmd: true, logo: true, ..Default::default() }] {
                rt.key(KeyEvent { key: Key::Text("1".into()), mods });
                settle(&mut rt);
            }
        }
        assert!(answered(&rt).is_empty());
    }

    #[test]
    fn a_number_typed_with_shift_answers_as_on_a_french_keyboard() {
        let mut rt = window();
        get(&mut rt, asked_of(labels(3), false));
        rt.key(KeyEvent { key: Key::Text("2".into()), mods: rune::Mods { ctrl: true, shift: true, ..Default::default() } });
        settle(&mut rt);
        assert_eq!(answered(&rt), ["Answer 2"]);
    }

    #[test]
    fn a_number_from_an_input_method_answers_nothing() {
        for focused in [true, false] {
            let mut rt = window();
            get(&mut rt, asked_of(labels(3), false));
            if !focused {
                rt.update(|_, tx| tx.blur());
                settle(&mut rt);
            }
            rt.ime(rune::Ime::Preedit("2".into(), None, Vec::new()));
            settle(&mut rt);
            rt.ime(rune::Ime::Commit("2".into()));
            settle(&mut rt);
            assert_eq!((shown(&rt).as_str(), answered(&rt).len()), (if focused { "2" } else { "" }, 0), "focused: {focused}");
        }
    }

    #[test]
    fn a_question_leaves_the_numbers_to_whatever_else_has_the_keyboard() {
        type Act = (&'static str, fn(&mut Runtime<Comet>));
        let places: [Act; 5] = [
            ("the palette", |rt| rt.update(crate::shell::commands::palette)),
            ("Settings", |rt| rt.update(crate::shell::commands::settings)),
            ("Settings, nothing focused", |rt| {
                rt.update(crate::shell::commands::settings);
                settle(rt);
                rt.update(|_, tx| tx.blur());
            }),
            ("a terminal", |rt| rt.update(crate::shell::commands::new_terminal)),
            ("the model picker", |rt| rt.update(|s, _| s.toggle_picker())),
        ];
        for (place, open) in places {
            let mut rt = window();
            get(&mut rt, asked_of(labels(3), false));
            open(&mut rt);
            settle(&mut rt);
            assert!(badges(&rt).is_empty(), "{place}: {:?} {:?}", badges(&rt), rt.presented_focus_key());
            key(&mut rt, Key::Text("1".into()));
            with_control(&mut rt, "1");
            assert!(answered(&rt).is_empty(), "{place}");
        }
    }

    #[test]
    fn the_file_list_keeps_the_numbers_typed_into_it() {
        let mut rt = window();
        get(&mut rt, asked_of(labels(3), false));
        type_words(&mut rt, "@v2");
        rt.update(|s, _| s.found_files("/code/x".into(), "v2".into(), vec!["src/v2.ts".into()]));
        settle(&mut rt);
        assert!(answered(&rt).is_empty() && rt.find("suggestions").is_some());
        key(&mut rt, Key::Enter);
        assert_eq!(shown(&rt), "@src/v2.ts ");
    }

    #[test]
    fn a_number_after_an_answer_whose_question_is_over_does_not_answer_the_next_one() {
        let mut rt = window();
        get(&mut rt, asked("first", false));
        get(&mut rt, asked_of(labels(3), false));
        type_words(&mut rt, "wait ");
        get(&mut rt, asked("first", true));
        type_words(&mut rt, "2");
        assert!(answered(&rt).is_empty() && badges(&rt).is_empty());
    }

    #[test]
    fn a_cut_queued_message_has_a_button_that_shows_all_of_it_and_one_that_cuts_it_again() {
        let mut rt = window();
        queue(&mut rt, vec![waiting(0, &["a line of a log"; 8].join("\n"))]);
        let cut = rect(&rt, "queued-text-m0")[3];
        click(&mut rt, "queued-more-m0");
        assert!(rect(&rt, "queued-text-m0")[3] > cut * 2.0, "all eight lines and the button");
        click(&mut rt, "queued-more-m0");
        assert_eq!(rect(&rt, "queued-text-m0")[3], cut);
    }

    #[test]
    fn a_short_queued_message_has_no_button() {
        let mut rt = window();
        queue(&mut rt, vec![waiting(0, "Then this")]);
        assert_eq!(rect(&rt, "queued-more-m0")[2], 0.0);
    }

    #[test]
    fn many_images_on_a_queued_message_take_more_rows() {
        let image = crate::protocol::ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        let [few, many] = [2, 24].map(|count| {
            let mut rt = window();
            queue(&mut rt, vec![QueuedMessage { images: vec![image.clone(); count], ..waiting(0, "") }]);
            rect(&rt, "queue")[3]
        });
        assert!(many > few);
    }

    #[test]
    fn editing_a_queued_message_shows_it_and_keeps_the_answer() {
        let mut rt = window();
        let queued = QueuedMessage { id: "m".into(), text: "Then this".into(), images: Vec::new(), task: false };
        get(&mut rt, Event::Message(CoreMessage::Queue { tab_id: "t".into(), messages: vec![queued], held: false }));
        get(&mut rt, asked("r", false));
        type_words(&mut rt, "an answer");
        click(&mut rt, "edit-queued");
        assert_eq!(shown(&rt), "Then this");
        click(&mut rt, "option-0");
        assert_eq!(rt.state.drafts.text("t"), "Then this", "a pick leaves it");
        click(&mut rt, "own-answer");
        type_words(&mut rt, "here");
        assert_eq!(shown(&rt), "here");
        assert!(sent(&rt, "queue.remove").len() == 1);
    }

    #[test]
    fn a_second_question_waits_for_the_answer_being_typed() {
        let mut rt = window();
        get(&mut rt, asked("r", false));
        type_words(&mut rt, "half an ans");
        get(&mut rt, asked("later", false));
        type_words(&mut rt, "wer");
        assert_eq!(shown(&rt), "half an answer");
        key(&mut rt, Key::Enter);
        type_words(&mut rt, "here");
        key(&mut rt, Key::Enter);
        let answers = sent(&rt, "question.answer");
        assert_eq!((answers.len(), &answers[0]["requestId"]), (1, &json!("r")));
        get(&mut rt, asked("r", true));
        assert_eq!(rt.state.answering("t"), Some("later"));
        assert_eq!(shown(&rt), "");
    }

    #[test]
    fn back_shows_the_answers_already_given_and_keeps_them() {
        let mut rt = window();
        get(&mut rt, asked("r", false));
        assert!(rt.find("question-back").is_none(), "the first question has none before it");
        type_words(&mut rt, "my own");
        key(&mut rt, Key::Enter);
        click(&mut rt, "option-1");
        type_words(&mut rt, "and more");
        rt.set_tab_visits_controls(true);
        for _ in 0..20 {
            if rt.presented_focus_key() == Some("question-back") {
                break;
            }
            key(&mut rt, Key::Tab);
        }
        key(&mut rt, Key::Text(" ".into()));
        assert_eq!(shown(&rt), "my own", "what was typed shows again");
        assert!(rt.find("question-back").is_none());
        type_words(&mut rt, "!");
        assert_eq!(shown(&rt), "my own!", "the keyboard is in the field");
        key(&mut rt, Key::Enter);
        assert_eq!(shown(&rt), "and more", "what was given for the next one stays too");
        key(&mut rt, Key::Enter);
        assert_eq!(sent(&rt, "question.answer")[0]["answers"], json!({ "Which tests?": "my own!", "Where?": "and more" }));
        assert!(rt.find("question-back").is_none(), "the answers went out");
    }

    #[test]
    fn back_to_a_typed_answer_lets_the_user_take_it_out_or_pick_instead() {
        for (then, answer) in [("blank", None), ("pick", Some("Unit"))] {
            let mut rt = window();
            get(&mut rt, asked("r", false));
            type_words(&mut rt, "my own");
            key(&mut rt, Key::Enter);
            click(&mut rt, "question-back");
            if then == "blank" {
                rt.state.field_mut("t").replace_text("");
                key(&mut rt, Key::Enter);
                assert!(rt.find("question-back").is_none(), "no answer is left to go on with");
                continue;
            }
            click(&mut rt, "option-0");
            click(&mut rt, "option-1");
            click(&mut rt, "answer");
            assert_eq!(sent(&rt, "question.answer")[0]["answers"]["Which tests?"], json!(answer));
        }
    }

    #[test]
    fn an_answer_takes_no_images_and_no_commands() {
        let mut rt = window();
        get(&mut rt, asked("r", false));
        rt.update(|s, _| s.add_files(&["/tmp/shot.png".into()]));
        assert!(!rt.state.drafts.has_content("t"));
        assert_eq!(rt.state.toasts.messages(), ["An answer takes text only. Add images to a message."]);
        type_words(&mut rt, "/cl");
        assert!(rt.find("suggestions").is_none(), "a command would act on the thread");
        type_words(&mut rt, " @lo");
        rt.update(|s, _| s.found_files("/code/x".into(), "lo".into(), vec!["src/login.ts".into()]));
        settle(&mut rt);
        key(&mut rt, Key::Enter);
        assert_eq!(shown(&rt), "/cl @src/login.ts ", "a file completes in it");
        rt.update(|s, _| s.add_files(&["/tmp/shot.png".into(), "/code/x/notes.txt".into()]));
        settle(&mut rt);
        assert_eq!(shown(&rt), "/cl @src/login.ts @notes.txt ", "a path is text");
        assert_eq!(rt.state.drafts.text("t"), "");
    }

    #[test]
    fn an_answer_is_not_saved_and_the_message_is_what_the_branch_notice_reads() {
        let mut rt = window();
        get(&mut rt, asked("r", false));
        type_words(&mut rt, "an answer");
        assert_eq!(shown(&rt), "an answer");
        assert!(!rt.state.drafts.has_content("t"));
        assert!(rt.state.drafts.message("t").is_none_or(|message| message.text.is_empty()));
    }
}
