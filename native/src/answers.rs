//! The answer the user types to an agent's question. It is a text of its own, beside the tab's message, and
//! the composer's field edits one of the two. A question takes the field as it arrives only when the field is
//! empty. Else the field stays with what it holds until the user asks to type an answer, so words of a message
//! never go out as one.

use crate::shell::Comet;
use rune::TextEdit;
use std::collections::HashMap;

/// What a toast says as an answer moves into the message.
const MOVED: &str = "The question is over. What you typed is in your message.";

struct Answer {
    /// What is typed for the question that shows. What is typed for the set's others is in its `QuestionDraft`.
    text: TextEdit,
    /// Whether the field edits it, not the message.
    in_field: bool,
    /// Whether the set's answers went to the agent, which settles it.
    sent: bool,
}

/// The answers to the questions that arrived, by request id. They last while the app runs, and are never saved.
#[derive(Default)]
pub struct Answers(HashMap<String, Answer>);

impl Answers {
    /// What the user typed in the field as the answer, less the space around it.
    pub fn typed(&self, request: &str) -> &str {
        self.0.get(request).filter(|a| a.in_field).map_or("", |a| a.text.text.trim())
    }

    pub fn in_field(&self, request: &str) -> bool {
        self.0.get(request).is_some_and(|a| a.in_field)
    }

    pub fn sent(&self, request: &str) -> bool {
        self.0.get(request).is_some_and(|a| a.sent)
    }

    /// Puts in the answer what was typed before for the question that shows now, with no undo history, and keeps its focus.
    pub fn show(&mut self, request: &str, words: &str) {
        if let Some(answer) = self.0.get_mut(request) {
            answer.text.replace_text(words);
        }
    }

    /// Empties the answer, with its undo history, and keeps its focus.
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

    /// The request of the open question whose answer `tab`'s field edits. None when it edits the message.
    pub fn answering(&self, tab: &str) -> Option<&str> {
        self.open_request(tab).filter(|request| self.drafts.answers.in_field(request))
    }

    /// The text `tab`'s field edits, if it has one yet.
    pub fn field(&self, tab: &str) -> Option<&TextEdit> {
        self.text_of(tab, self.answering(tab))
    }

    /// The text `tab`'s field edits, to change it.
    pub fn field_mut(&mut self, tab: &str) -> &mut TextEdit {
        let request = self.answering(tab).map(str::to_owned);
        self.text_of_mut(tab, request.as_deref())
    }

    /// The answer to `request`, or the tab's message when it names none.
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

    /// Makes a change that may open or settle a question in `tab`, or give the field to another text. The text
    /// that takes the field takes its focus, so the keyboard stays there.
    pub fn changing_field<T>(&mut self, tab: &str, change: impl FnOnce(&mut Comet) -> T) -> T {
        let before = self.answering(tab).map(str::to_owned);
        let changed = change(self);
        // An answer that moved is part of the message now, so the next question meets that.
        let moved = self.move_answer(tab, before.as_deref());
        self.meet_question(tab, before.as_deref().filter(|_| !moved));
        let after = self.answering(tab).map(str::to_owned);
        if before != after && self.workspace.active.as_deref() == Some(tab) {
            self.drafts.forget_list();
        }
        if before != after && self.text_of(tab, before.as_deref()).is_some_and(|text| text.focused) {
            let left = self.text_of_mut(tab, before.as_deref());
            // What an input method was composing stays with the text it was for.
            left.finish_composition();
            left.focused = false;
            self.text_of_mut(tab, after.as_deref()).focused = true;
        }
        changed
    }

    /// Moves what was typed as an answer into the message, when its question is over without it, such as when the
    /// turn ended. The field loses the keyboard, so what the user types on does not go out as a message. Says
    /// whether it moved one.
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

    /// Decides, once, whether a question that just arrived takes the field, which edited `before`.
    fn meet_question(&mut self, tab: &str, before: Option<&str>) {
        let Some(request) = self.open_request(tab).filter(|request| !self.drafts.answers.0.contains_key(*request)).map(str::to_owned) else { return };
        let typing = self.text_of(tab, before).is_some_and(|text| !text.text.is_empty() || text.is_composing());
        let in_field = !typing && (before.is_some() || !self.drafts.has_content(tab));
        self.drafts.answers.0.insert(request, Answer { text: TextEdit::new(""), in_field, sent: false });
    }

    /// Gives the field to the open question's answer.
    pub fn type_answer(&mut self, tab: &str, request: &str) {
        self.changing_field(tab, |s| {
            if let Some(answer) = s.drafts.answers.0.get_mut(request) {
                answer.in_field = true;
            }
        });
    }

    /// Gives the field back to the message. What is typed as an answer stays for when the user types on.
    pub fn type_message(&mut self, tab: &str) {
        self.changing_field(tab, |s| {
            if let Some(request) = s.answering(tab).map(str::to_owned)
                && let Some(answer) = s.drafts.answers.0.get_mut(&request)
            {
                answer.in_field = false;
            }
        });
    }

    /// Notes that the set's answers went to the agent. The field is the message's again.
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

    /// A window with one tab whose agent works, drawn, with the composer focused.
    fn window() -> Runtime<Comet> {
        let mut s = Comet::default();
        s.receive(Event::Ready).unwrap();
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

    /// Runs frames until what moves has come to rest.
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
        click(&mut rt, "question-fold");
        assert!(rt.find("own-answer").is_none());
        click(&mut rt, "composer-input");
        for _ in 0..4 {
            if rt.find("own-answer").is_none() {
                rt.key(KeyEvent { key: Key::Tab, mods: rune::Mods { shift: true, ..Default::default() } });
                settle(&mut rt);
                if rt.presented_focus_key() == Some("question-fold") {
                    key(&mut rt, Key::Text(" ".into()));
                }
            }
        }
        assert!(rt.find("own-answer").is_some(), "the fold is a Tab stop");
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
        // The row comes before the field, after the options.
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
    fn editing_a_queued_message_shows_it_and_keeps_the_answer() {
        let mut rt = window();
        let queued = QueuedMessage { id: "m".into(), text: "Then this".into(), images: Vec::new() };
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
