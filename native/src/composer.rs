//! The message box under the thread, after T3 Code: a tall
//! text area in a card, then a row with the send button. While the agent works, the button stops the turn,
//! or sends a follow-up once there is one to send.

use crate::answers::Answers;
use crate::file_search::FileSearch;
use crate::images::Attached;
use crate::keyboard::COMPOSER;
use crate::protocol::{ClientMessage, ImageAttachment, Question, QueuedMessage, Skill};
use crate::questions::{self, Advance, QuestionDraft};
use crate::triggers::{self, Trigger, TriggerKind};
use crate::shell::Comet;
use crate::theme;
use crate::thread_view::COLUMN;
use rune::{El, Key, KeyEvent, TextEdit, auto_grow, col, el, icon, memo, row, text, text_input};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Keybind, Kit, Placement, popover};
use std::collections::HashSet;
use rune_theme_opencode::icons as ic;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::Instant;

/// The card's corners, `rounded-3xl`.
const CARD_RADIUS: f32 = 12.0;
/// The text area grows from two lines to this many, then scrolls.
const MAX_LINES: usize = 12;
/// A second Escape within this long stops the agent.
const STOP_AGAIN: std::time::Duration = std::time::Duration::from_millis(1500);
/// A click on Stop within this many seconds of a click on Send is ignored. Stop takes Send's place once a send
/// leaves the field empty, so the second click of a double click would stop the turn it sent.
const STOP_AFTER_SEND: f64 = 0.4;
const PLACEHOLDER: &str = "Ask anything, @ to add files, / for commands";
const ANSWER_PLACEHOLDER: &str = "Type your own answer, or leave this blank to use the selected option";
/// Options past this many get no number.
const NUMBERED_OPTIONS: usize = 9;
/// The queue shows this many messages until the user asks for all of them.
const QUEUE_SHOWN: usize = 3;
/// A question scrolls past this height, Comet's `max-h-[40vh]` on a typical window.
const QUESTION_MAX: f32 = 320.0;
/// An attached image's thumbnail, `size-14`.
const THUMB: f32 = 56.0;
/// The file and command list scrolls past this height, `max-h-[280px]`.
const LIST_MAX: f32 = 280.0;
/// Typing writes the drafts to disk after this pause, not on every key.
const SAVE_DELAY: std::time::Duration = std::time::Duration::from_millis(400);
const DRAFTS_FILE: &str = "drafts.json";
/// How many closed tabs keep their draft across a restart, as many as ⌘⇧T can bring back (`CLOSED_TABS` in the core).
const CLOSED_DRAFTS: usize = 10;

/// Comet's own commands, after T3 Code's. They act at once, rather than going to the agent.
const COMET_COMMANDS: [(&str, &str); 2] = [("model", "Switch the model for this tab"), ("clear", "Start a fresh session; the thread starts empty")];

/// One row of the file and command list.
#[derive(Clone, Debug, PartialEq)]
enum Suggestion {
    File(String),
    Comet(&'static str, &'static str),
    Skill(Skill),
}

/// What a message sent while the agent works does, and the other choice, which ⌘ picks.
#[derive(Clone, Copy, Debug, PartialEq)]
enum FollowUp {
    Steer,
    Queue,
}

impl FollowUp {
    fn from_setting(value: &str) -> FollowUp {
        if value == "queue" { FollowUp::Queue } else { FollowUp::Steer }
    }

    fn other(self) -> FollowUp {
        match self {
            FollowUp::Steer => FollowUp::Queue,
            FollowUp::Queue => FollowUp::Steer,
        }
    }

    fn name(self) -> &'static str {
        match self {
            FollowUp::Steer => "steer",
            FollowUp::Queue => "queue",
        }
    }

    fn label(self) -> &'static str {
        match self {
            FollowUp::Steer => "Steer message",
            FollowUp::Queue => "Queue message",
        }
    }

    fn icon(self) -> &'static rune::Icon {
        match self {
            FollowUp::Steer => &ic::ARROW_UP_RIGHT,
            FollowUp::Queue => &ic::OUTLINE_LIST_CHANGELOG,
        }
    }
}

/// Each tab's unsent message, what the user gave the agent's open questions, and when Escape was last pressed and
/// Send last clicked.
#[derive(Default)]
pub struct Drafts {
    file: Option<std::path::PathBuf>,
    by_tab: HashMap<String, TextEdit>,
    /// Tabs whose draft was saved or that closed, the one that closed last at the end.
    kept: Vec<String>,
    escaped_at: Option<Instant>,
    /// On the window's clock, which a headless run steps.
    send_clicked_at: Option<f64>,
    /// By request id. They last while the app runs.
    questions: HashMap<String, QuestionDraft>,
    pub answers: Answers,
    /// Question sets the user folded away, by request id.
    folded: HashSet<String>,
    /// Tabs whose queue shows every message.
    all_queued: HashSet<String>,
    /// When a draft last changed, until it is saved.
    edited_at: Option<Instant>,
    /// The highlighted row of the file and command list, and the trigger it was chosen in, by tab, start
    /// and query. Under another trigger the top row is highlighted, so typing more starts from the top.
    active: usize,
    listed: Option<(String, usize, String)>,
    /// The trigger the user closed with Escape, by tab, kind and where it starts. The list stays shut until the caret leaves it.
    dismissed: Option<(String, TriggerKind, usize)>,
    files: FileSearch,
    /// The trigger Enter or Tab was pressed in before the core answered it, as `listed` records one. The pick waits for the answer.
    pick_waiting: Option<(String, usize, String)>,
    /// Whether the list waited for an answer when it was last drawn.
    waited: bool,
    /// The project whose commands the list shows now. They were asked for as it opened.
    commands_of: Option<String>,
    /// Each tab's attached images. They stay in memory only, since one can run to megabytes.
    images: HashMap<String, Vec<Attached>>,
    /// Each tab's terminal output that goes before its next message.
    pub terminal_outputs: crate::context_chips::TerminalOutputs,
    /// The prompt ↑ or ↓ last put in a composer from its tab's history.
    pub recalled: Option<crate::prompt_history::Recalled>,
}

impl Drafts {
    /// The drafts saved by an earlier run, and their file, which the drafts are saved to from here on. Drafts made
    /// otherwise, as in a headless run or a test, are never saved.
    pub fn load() -> Drafts {
        Drafts::load_from(crate::instance::home().join(DRAFTS_FILE))
    }

    /// A missing or broken file gives no drafts. Comet 0.3 and earlier wrote an object, with no order.
    fn load_from(file: std::path::PathBuf) -> Drafts {
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        let saved: Vec<(String, String)> =
            serde_json::from_str(&text).or_else(|_| serde_json::from_str::<HashMap<_, _>>(&text).map(Vec::from_iter)).unwrap_or_default();
        let kept = saved.iter().map(|(tab, _)| tab.clone()).collect();
        Drafts { by_tab: saved.into_iter().map(|(tab, text)| (tab, TextEdit::new(text))).collect(), kept, file: Some(file), ..Drafts::default() }
    }

    /// Marks the active composer file search failed when `req_id` matches.
    pub fn fail_file_search(&mut self, req_id: &str) -> bool {
        self.files.fail(req_id)
    }

    /// Writes the drafts of open tabs and of those that closed last. Drafts are a convenience: if the disk refuses them, they last until the app quits.
    fn save(&self, open: &[String]) {
        let Some(path) = &self.file else { return };
        let written = |tab: &&String| !self.text(tab).is_empty();
        let closed: Vec<&String> = self.kept.iter().filter(|tab| !open.contains(tab)).filter(written).collect();
        let tabs = closed[closed.len().saturating_sub(CLOSED_DRAFTS)..].iter().copied().chain(open.iter().filter(written));
        let drafts: Vec<(&str, &str)> = tabs.map(|tab| (tab.as_str(), self.text(tab))).collect();
        crate::instance::write(path, &drafts);
    }

    /// A tab closed. Its draft stays, for when the tab reopens.
    pub fn tab_closed(&mut self, tab: &str) {
        self.kept.retain(|kept| kept != tab);
        self.kept.push(tab.to_owned());
        self.edited_at = Some(Instant::now());
    }

    /// The tab's message, to change it. Its change is saved after a pause.
    pub fn edit(&mut self, tab: &str) -> &mut TextEdit {
        self.edited_at = Some(Instant::now());
        self.by_tab.entry(tab.to_owned()).or_insert_with(|| TextEdit::new(""))
    }

    /// The tab's message, once it has one.
    pub fn message(&self, tab: &str) -> Option<&TextEdit> {
        self.by_tab.get(tab)
    }

    pub fn text(&self, tab: &str) -> &str {
        self.message(tab).map_or("", |e| e.text.as_str())
    }

    /// Puts a message in a tab's composer, before what the user typed there, such as one that could not go out.
    pub fn put_before(&mut self, tab: &str, words: &str, images: &[ImageAttachment]) {
        self.images.entry(tab.to_owned()).or_default().splice(0..0, images.iter().cloned().map(Attached::from));
        self.join(tab, words, |edit| {
            let (anchor, focus, typed) = (edit.anchor, edit.focus, edit.text.len());
            edit.set_caret(0);
            edit.insert(&format!("{words}\n\n"));
            // The caret stays where the user types.
            let added = edit.text.len() - typed;
            edit.set_selection(anchor + added, focus + added);
        });
    }

    /// Puts a message in a tab's composer to change and send again, after what the user typed there.
    pub fn put_after(&mut self, tab: &str, words: &str, images: &[ImageAttachment]) {
        self.images.entry(tab.to_owned()).or_default().extend(images.iter().cloned().map(Attached::from));
        self.join(tab, words, |edit| {
            edit.set_caret(edit.text.len());
            edit.insert(&format!("\n\n{words}"));
        });
    }

    /// Forgets what the user did in the file and command list, as the field shows another text.
    pub fn forget_list(&mut self) {
        self.listed = None;
        self.dismissed = None;
        self.pick_waiting = None;
    }

    /// Keeps what is typed for the question that shows, as another comes.
    fn keep_typed(&mut self, request: &str, questions: &[Question]) {
        let draft = self.questions.entry(request.to_owned()).or_default();
        if let Some(q) = questions.get(draft.index).filter(|_| self.answers.in_field(request)) {
            draft.custom.insert(q.key().to_owned(), self.answers.typed(request).to_owned());
        }
    }

    /// Shows what was typed before for the question that came. While the field holds it, the field alone says what
    /// is typed for it.
    fn show_typed(&mut self, request: &str, questions: &[Question]) {
        let draft = self.questions.entry(request.to_owned()).or_default();
        let Some(q) = questions.get(draft.index) else { return };
        self.answers.show(request, draft.custom.get(q.key()).map_or("", String::as_str));
        if self.answers.in_field(request) {
            draft.custom.remove(q.key());
        }
        self.forget_list();
    }

    /// Adds words to a tab's message, in a step the user can undo: as `beside` adds them to what is typed there, or
    /// alone when nothing is.
    fn join(&mut self, tab: &str, words: &str, beside: impl FnOnce(&mut TextEdit)) {
        if words.trim().is_empty() {
            return;
        }
        let edit = self.edit(tab);
        if !edit.text.trim().is_empty() {
            return beside(edit);
        }
        edit.set_selection(0, edit.text.len());
        edit.insert(words);
    }

    pub fn attached(&self, tab: &str) -> &[Attached] {
        self.images.get(tab).map_or(&[], Vec::as_slice)
    }

    /// Whether the tab's message has text, images or terminal output to send.
    pub fn has_content(&self, tab: &str) -> bool {
        !self.text(tab).trim().is_empty() || !self.attached(tab).is_empty() || !self.terminal_outputs.of(tab).is_empty()
    }
}

impl Comet {
    fn follow_up(&self, alternate: bool) -> FollowUp {
        let chosen = FollowUp::from_setting(self.account.settings.as_ref().map_or("steer", |s| s.threads.follow_up.as_str()));
        if alternate { chosen.other() } else { chosen }
    }

    fn busy(&self, tab: &str) -> bool {
        self.threads.get(tab).is_some_and(|t| t.busy)
    }

    /// The open questions of `tab`, with their request id, owned so the caller may change the window.
    fn question(&self, tab: &str) -> Option<(String, Vec<Question>)> {
        self.threads.get(tab)?.pending_question().map(|(id, qs)| (id.to_owned(), qs.to_vec()))
    }

    /// Moves past the current question, with the answer typed in the field when there is any. After the
    /// last question, the answers go to the agent.
    fn advance_question(&mut self, tab: &str, request: &str, questions: &[Question]) {
        self.drafts.keep_typed(request, questions);
        match questions::advance(questions, self.drafts.questions.entry(request.to_owned()).or_default()) {
            Some(Advance::Next) => self.drafts.show_typed(request, questions),
            Some(Advance::Answers(answers)) => {
                self.answers_sent(tab, request);
                self.tell(ClientMessage::QuestionAnswer { tab_id: tab.to_owned(), request_id: request.to_owned(), answers: Some(answers) });
            }
            None => {}
        }
    }

    /// Goes back to the question before, as it was left.
    fn back_question(&mut self, request: &str, questions: &[Question]) {
        self.drafts.keep_typed(request, questions);
        questions::back(self.drafts.questions.entry(request.to_owned()).or_default());
        self.drafts.show_typed(request, questions);
    }

    /// Picks an option, in place of what is typed as the answer. A single-choice question moves on at once.
    fn pick(&mut self, tab: &str, request: &str, label: &str) {
        let Some((_, questions)) = self.question(tab) else { return };
        let draft = self.drafts.questions.entry(request.to_owned()).or_default();
        let Some(q) = questions.get(draft.index) else { return };
        questions::pick(q, draft, label);
        self.drafts.answers.clear(request);
        if !q.multi_select {
            self.advance_question(tab, request, &questions);
        }
    }

    /// Sends the active tab's message. While the agent works, it steers or queues, and ⌘ picks the other.
    /// A tab with no name takes it from the message. While the field holds an answer, it answers the question.
    fn submit(&mut self, alternate: bool) {
        let Some(tab) = self.workspace.active.clone() else { return };
        if let Some((request, questions)) = self.question(&tab).filter(|(request, _)| self.drafts.answers.in_field(request)) {
            return self.advance_question(&tab, &request, &questions);
        }
        // A message sent now would start the thread in the folder the tab is about to leave. It stays in the composer.
        if self.worktrees.making(&tab) {
            return;
        }
        let text = self.drafts.text(&tab).trim().to_owned();
        // A draft can grow past the limit without an image added to it, as when a queued message joins it. It stays
        // until the user takes an image off.
        if let Err(reason) = crate::attachments::check_total(self.drafts.attached(&tab).iter().map(|a| &a.image)) {
            return self.toasts.show(reason, true);
        }
        let text = match self.take_context(&tab) {
            Some(context) if text.is_empty() => context,
            Some(context) => format!("{context}\n\n{text}"),
            None => text,
        };
        let attached = self.drafts.images.remove(&tab).unwrap_or_default();
        if text.is_empty() && attached.is_empty() {
            return;
        }
        self.threads.get_mut(&tab).pictures.sent(&attached);
        self.send_typed(&tab, text, attached.into_iter().map(|a| a.image).collect(), alternate);
        self.drafts.edit(&tab).clear();
    }

    /// Sends what was typed for a tab, as Enter does. A tab with no name takes it from the message.
    pub fn send_typed(&mut self, tab: &str, text: String, images: Vec<ImageAttachment>, alternate: bool) {
        if !text.is_empty() && self.workspace.tab(tab).is_some_and(crate::workspace::is_untitled) {
            self.edit(|w| w.name_tab(tab, &text));
        }
        self.send_message(tab, text, images, alternate);
    }

    /// Sends a message in a tab's thread, as the composer does and as a press of a visual's action does.
    /// While the agent works, it steers or queues, and `alternate` picks the other.
    pub fn send_message(&mut self, tab: &str, text: String, images: Vec<ImageAttachment>, alternate: bool) {
        let follow_up = self.busy(tab).then(|| self.follow_up(alternate).name().to_owned());
        // A message sent while the agent works joins its turn or waits, so its subagents stay.
        if follow_up.is_none() {
            self.threads.new_turn(tab);
        }
        let new_worktree = self.worktrees.take_new(tab);
        self.tell(ClientMessage::SessionSend { tab_id: tab.to_owned(), text, images, follow_up, new_worktree });
    }

    /// Adds files to what the active tab's field holds, as a drop or a paste gives them. An image goes with the
    /// message, and one that cannot says why. Any other file or folder goes in by its path.
    pub fn add_files(&mut self, paths: &[std::path::PathBuf]) {
        let (mut images, mut others) = (Vec::new(), Vec::new());
        for path in paths {
            if crate::attachments::is_image(path) { images.push(path) } else { others.push(path) }
        }
        if !images.is_empty() && !self.refuses_images() {
            for path in images {
                self.attach_image(crate::attachments::read(path));
            }
        }
        if !others.is_empty() {
            self.insert_paths(&others);
        }
    }

    /// Puts paths at the caret, as a pick from the `@` list would. One outside the project goes in whole.
    fn insert_paths(&mut self, paths: &[&std::path::PathBuf]) {
        let Some((tab, project)) = self.workspace.active_tab().map(|t| (t.id.clone(), t.project.clone())) else { return };
        let written = paths.iter().map(|path| match path.strip_prefix(&project) {
            Ok(inside) if !inside.as_os_str().is_empty() => triggers::mention(&inside.to_string_lossy()),
            _ => triggers::quoted(&path.to_string_lossy()),
        });
        let words = written.collect::<Vec<_>>().join(" ");
        let edit = self.field_mut(&tab);
        // What is selected in a field without the keyboard is out of sight, so it stays.
        if !edit.focused {
            edit.set_caret(edit.range().1);
        }
        let start = edit.range().0;
        // An `@` inside a word is not a mention.
        let space = if edit.text[..start].ends_with(|c: char| !c.is_whitespace()) { " " } else { "" };
        triggers::complete(edit, start, &format!("{space}{words}"));
    }

    fn attach_image(&mut self, image: Result<ImageAttachment, String>) {
        let Some(tab) = self.workspace.active.clone() else { return };
        let fits = image.and_then(|image| crate::attachments::check_total(self.drafts.attached(&tab).iter().map(|a| &a.image).chain([&image])).map(|()| image));
        match fits {
            Ok(image) => {
                self.drafts.images.entry(tab).or_default().push(image.into());
            }
            Err(reason) => self.toasts.show(reason, true),
        }
    }

    /// Whether the field holds an answer, which takes no images. A toast says so.
    fn refuses_images(&mut self) -> bool {
        let refuses = self.workspace.active.as_deref().is_some_and(|tab| self.answering(tab).is_some());
        if refuses {
            self.toasts.show("An answer takes text only. Add images to a message.", true);
        }
        refuses
    }

    /// A paste with files, or an image such as a screenshot, adds them. Text pastes as text. True when the paste
    /// held something to add.
    pub fn paste(&mut self, content: &rune::ClipboardContent) -> bool {
        if !content.files().is_empty() {
            self.add_files(content.files());
            return true;
        }
        match content.image() {
            Some(_) if self.refuses_images() => true,
            Some(image) => {
                self.attach_image(crate::attachments::from_png(image.png()));
                true
            }
            None => false,
        }
    }

    /// The trigger the active tab's caret is in, unless the user closed its list. An answer has no commands, which
    /// act on the thread or start a message.
    fn trigger(&self, tab: &str) -> Option<Trigger> {
        let found = self.trigger_at_caret(tab).filter(|_| self.field(tab).is_some_and(|e| e.focused))?;
        (self.drafts.dismissed.as_ref() != Some(&(tab.to_owned(), found.kind, found.start))).then_some(found)
    }

    fn trigger_at_caret(&self, tab: &str) -> Option<Trigger> {
        let edit = self.field(tab)?;
        triggers::trigger_at(&edit.text, edit.range().1).filter(|t| t.kind == TriggerKind::File || self.answering(tab).is_none())
    }

    /// Escape keeps the list shut for the trigger the caret is in.
    fn dismiss_list(&mut self, tab: &str) {
        self.drafts.dismissed = self.trigger(tab).map(|t| (tab.to_owned(), t.kind, t.start));
    }

    fn suggestions(&self, tab: &str) -> Vec<Suggestion> {
        let Some(trigger) = self.trigger(tab) else { return Vec::new() };
        let Some(info) = self.workspace.tab(tab) else { return Vec::new() };
        match trigger.kind {
            TriggerKind::File => {
                // The last answer's files show until the next one arrives, so the list does not empty between keys.
                let waiting = self.drafts.files.answers_in(&info.project, &trigger.query).is_some();
                if !waiting && !self.drafts.files.answered(&info.project, &trigger.query) {
                    return Vec::new();
                }
                let last = self.drafts.files.last(&info.project).iter();
                last.filter(|path| !waiting || triggers::matches_path(path, &trigger.query)).cloned().map(Suggestion::File).collect()
            }
            TriggerKind::Command => {
                // An agent that does not run skills from a `/` offers none here, such as Codex, which takes `$` and a skill input.
                let slash = self.account.can(&info.agent, "slash-commands");
                let skills = self.projects.get(&info.project).and_then(|p| p.skills_of(&info.agent)).filter(|_| slash).unwrap_or(&[]);
                // A `/` later in the message offers only the agent's, so Enter there never runs a command in place of sending.
                let comet = COMET_COMMANDS.iter().filter(|_| trigger.starts_message()).map(|(n, d)| Suggestion::Comet(n, d));
                let all: Vec<Suggestion> = comet.chain(skills.iter().cloned().map(Suggestion::Skill)).collect();
                triggers::match_commands(&all, &trigger.query, suggestion_name, suggestion_description).into_iter().cloned().collect()
            }
        }
    }

    /// Puts the picked row in place of the trigger, or runs one of Comet's own commands.
    fn pick_suggestion(&mut self, tab: &str, index: usize) {
        let (Some(trigger), Some(picked)) = (self.trigger(tab), self.suggestions(tab).into_iter().nth(index)) else { return };
        let inserted = match picked {
            Suggestion::File(path) => triggers::mention(&path),
            Suggestion::Skill(skill) => format!("/{}", skill.name),
            Suggestion::Comet(name, _) => {
                let edit = self.drafts.edit(tab);
                // Only what calls the command goes. The message around it stays.
                edit.set_selection(trigger.start, edit.range().1);
                edit.insert("");
                if name == "model" {
                    self.toggle_picker();
                } else {
                    self.tell(ClientMessage::ThreadClear { tab_id: tab.to_owned() });
                }
                return;
            }
        };
        triggers::complete(self.field_mut(tab), trigger.start, &inserted);
    }

    /// How much longer the files for what is typed may come. None when the caret is in no file mention, or their time is over.
    fn files_in(&self, tab: &str) -> Option<std::time::Duration> {
        let trigger = self.trigger(tab).filter(|t| t.kind == TriggerKind::File)?;
        self.drafts.files.answers_in(&self.workspace.tab(tab)?.project, &trigger.query)
    }

    /// The trigger the caret is in now, as `listed` records it.
    fn listing(&self, tab: &str) -> Option<(String, usize, String)> {
        self.trigger(tab).map(|t| (tab.to_owned(), t.start, t.query))
    }

    /// The row the arrows chose under this trigger.
    fn chosen_row(&self, tab: &str) -> Option<usize> {
        (self.drafts.listed.is_some() && self.drafts.listed == self.listing(tab)).then_some(self.drafts.active)
    }

    /// The highlighted row: the one chosen under this trigger, else the top.
    fn active_row(&self, tab: &str) -> usize {
        self.chosen_row(tab).unwrap_or(0)
    }

    /// Arrow keys move through the list, Enter and Tab pick, and Escape closes it. Other keys edit.
    fn list_key(&mut self, tab: &str, key: &Key) -> bool {
        let count = self.suggestions(tab).len();
        let chosen = self.chosen_row(tab).is_some() && count > 0;
        match key {
            // The files listed may be the last query's, so the pick waits for this one's. It must not send what is typed.
            Key::Enter | Key::Tab if !chosen && self.files_in(tab).is_some() => self.drafts.pick_waiting = self.listing(tab),
            Key::Escape if self.drafts.pick_waiting.take().is_some() => self.dismiss_list(tab),
            _ if count == 0 => return false,
            Key::Down | Key::Up => {
                let active = self.active_row(tab);
                self.drafts.active = if *key == Key::Down { (active + 1) % count } else { (active + count - 1) % count };
                self.drafts.listed = self.listing(tab);
            }
            Key::Enter | Key::Tab => self.pick_suggestion(tab, self.active_row(tab).min(count - 1)),
            Key::Escape => self.dismiss_list(tab),
            _ => return false,
        }
        true
    }

    pub fn interrupt(&mut self, tab: &str) {
        if self.busy(tab) {
            self.tell(ClientMessage::SessionInterrupt { tab_id: tab.to_owned() });
        }
    }

    /// Escape stops the agent only when pressed twice, so a reflexive Escape does not cut a turn short. `held` is
    /// a repeat of a key held down, which is no press of its own.
    /// Says whether the agent works, which the key acts on.
    pub fn escape(&mut self, tab: &str, held: bool) -> bool {
        if !self.busy(tab) {
            return false;
        }
        if held {
            return true;
        }
        match self.drafts.escaped_at.take() {
            Some(at) if at.elapsed() < STOP_AGAIN => self.interrupt(tab),
            _ => {
                self.drafts.escaped_at = Some(Instant::now());
                self.toasts.show(format!("Press Esc again to stop {}.", self.agent_name(self.tab_agent(tab))), false);
            }
        }
        true
    }
}

/// Where the file and command list opens: above the box, or below it on the start screen, where a list
/// above would be cut off.
#[derive(Clone, Copy, PartialEq)]
pub enum ListAt {
    Above,
    Below,
}

/// The composer of `tab`, with the queue above it. The caller places it in the thread's lane.
pub fn composer(s: &Comet, info: &crate::protocol::TabInfo, list_at: ListAt, k: &Kit, layer: &mut Vec<El>) -> El {
    let tab = info.id.as_str();
    if let Some(list) = suggestion_list(s, tab, k) {
        let placement = if list_at == ListAt::Above { Placement::TopStart } else { Placement::BottomStart };
        layer.push(popover::anchored(k, list, "composer", placement, 8.0));
    }
    let edit = s.field(tab).cloned().unwrap_or_else(|| TextEdit::new(""));
    let question = s.question(tab);
    let answering = s.answering(tab).is_some();
    // The images and the chips go with the message, so they show with it.
    let attached = if answering { &[] } else { s.drafts.attached(tab) };
    let chips = if answering { None } else { crate::context_chips::chips(s, tab, k) };
    let empty = edit.text.trim().is_empty() && attached.is_empty() && chips.is_none();
    let field = text_input(&edit, theme::composer_text(k, s.account.text_size()))
        .key(COMPOSER)
        .w_full()
        .color(k.c.text_base)
        .placeholder(if answering { ANSWER_PLACEHOLDER } else { PLACEHOLDER }, k.c.text_faint)
        .caret(k.c.text_base, k.selection())
        .on_edit(|s: &mut Comet| {
            let tab = s.workspace.active.clone().unwrap_or_default();
            s.field_mut(&tab)
        })
        .on_submit(|s: &mut Comet, _| {
            let alternate = s.cmd_held();
            s.submit(alternate);
        })
        .on_input_paste(|s: &mut Comet, content, _| s.paste(content))
        .on_input_key(|s: &mut Comet, key: &KeyEvent, tx| {
            let Some(tab) = s.workspace.active.clone() else { return false };
            // ⌘Enter sends with the other follow-up: it queues while Enter steers.
            // Rune's field submits on Enter alone.
            if key.key == Key::Enter && key.mods.cmd && !key.mods.shift && !key.mods.alt {
                // One press sends once, as Rune's own Enter does. The answer it sent may have given the field
                // back to a message, which a held key must not send.
                if !tx.key_repeat() {
                    s.submit(true);
                }
                return true;
            }
            if key.mods.shift || key.mods.cmd || key.mods.alt {
                return false;
            }
            if s.list_key(&tab, &key.key) {
                // The list scrolls to keep the highlighted row in sight.
                if matches!(key.key, Key::Up | Key::Down) {
                    tx.scroll_into_view_in("suggestions", format!("suggestion-{}", s.active_row(&tab)));
                }
                return true;
            }
            if matches!(key.key, Key::Up | Key::Down) {
                return s.recall_prompt(&tab, key.key == Key::Up);
            }
            if key.key != Key::Escape {
                return false;
            }
            s.escape(&tab, tx.key_repeat());
            true
        });
    let input = col().w_full().px(16.0).pt(14.0).child(auto_grow(field, 2, MAX_LINES));
    // While the field holds the message, options picked in the question answer it beside the send button.
    let answer = question.as_ref().filter(|(request, questions)| answering || s.answers_picked(request, questions)).map(|(request, questions)| answer_button(s, tab, request, questions, k));
    let send = (!answering).then(|| send_button(s, tab, empty, k));
    let attach = IconButton::new(&ic::PLUS)
        .variant(IconButtonVariant::Ghost)
        .control_size(ControlSize::Large)
        .label("Add images")
        .on_press_tx(|s: &mut Comet, tx| {
            if s.refuses_images() {
                return;
            }
            let options = rune::FileDialogOptions { title: "Add images".into(), ..Default::default() }.filter("Images", &crate::attachments::EXTENSIONS);
            tx.open_file(options, |s: &mut Comet, result, _| match result {
                Ok(Some(path)) => s.add_files(&[path]),
                Ok(None) => {}
                Err(e) => s.toasts.show(e.to_string(), true),
            });
        })
        .build(k)
        .size(32.0, 32.0).radius(16.0);
    let actions = row().w_full().items_center().gap(4.0).px(10.0).pb(10.0).pt(4.0).child(attach).child(row().grow(1.0)).child(crate::model_picker::model_picker(s, info, k, layer)).children(answer).children(send);
    let thumbs = (!attached.is_empty()).then(|| row().w_full().gap(8.0).wrap().px(14.0).pt(12.0).children(attached.iter().enumerate().map(|(i, image)| thumbnail(s, tab, i, image, k))));
    let border = if edit.focused { k.c.layer_03 } else { k.c.border_base };
    let card = col()
        .key("composer")
        .w_full()
        .radius(CARD_RADIUS)
        .clip_rounded(CARD_RADIUS)
        .fill(k.c.layer_01)
        // An outline that takes no room, as a border in Rune does.
        .border(1.0, border)
        .children(question.as_ref().map(|(request, questions)| question_panel(s, tab, request, questions, k)))
        .children(thumbs)
        .children(chips)
        .child(input)
        .child(actions)
        .on_drop_files(|s: &mut Comet, paths: &[std::path::PathBuf], _| s.add_files(paths));
    col().w_full().children(queue_view(s, tab, k)).children(crate::branch_notice::notice(s, info, k)).child(card)
}

fn suggestion_name(s: &Suggestion) -> &str {
    match s {
        Suggestion::File(path) => path,
        Suggestion::Comet(name, _) => name,
        Suggestion::Skill(skill) => &skill.name,
    }
}

fn suggestion_description(s: &Suggestion) -> &str {
    match s {
        Suggestion::File(_) => "",
        Suggestion::Comet(_, description) => description,
        Suggestion::Skill(skill) => &skill.description,
    }
}

/// The files or commands that complete what was typed, one row each.
/// A suggestion's mark, label and detail, as its row shows them.
fn suggestion_row(row: &Suggestion) -> (&'static rune::Icon, String, String) {
    match row {
        Suggestion::File(path) => {
            let (dir, name) = path.rsplit_once('/').map_or(("", path.as_str()), |(d, n)| (d, n));
            (crate::icons::file_icon(path), name.to_owned(), if dir.is_empty() { String::new() } else { format!("{dir}/") })
        }
        Suggestion::Comet(name, description) => (&ic::SETTINGS_GEAR, format!("/{name}"), (*description).to_owned()),
        Suggestion::Skill(skill) => (
            if skill.builtin { &ic::OUTLINE_CONSOLE } else { &ic::POST_SKILL },
            format!("/{}{}", skill.name, skill.argument_hint.as_ref().map_or(String::new(), |h| format!(" {h}"))),
            // A description may span lines, as a YAML block does. The row holds one.
            crate::format::one_line(&skill.description),
        ),
    }
}

fn suggestion_list(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let rows = s.suggestions(tab);
    if rows.is_empty() {
        return None;
    }
    let active = s.active_row(tab).min(rows.len() - 1);
    let items = rows.iter().enumerate().map(|(i, row_data)| {
        let (mark, label, detail) = suggestion_row(row_data);
        let tab = tab.to_owned();
        row()
            .key(format!("suggestion-{i}"))
            .h(32.0)
            .w_full()
            .gap(8.0)
            .items_center()
            .px(10.0)
            .radius(8.0)
            .fill(if i == active { k.c.hover } else { rune::Color::TRANSPARENT })
            .role("option")
            .position_in_set(i + 1, rows.len())
            .on_press(move |s: &mut Comet| s.pick_suggestion(&tab, i))
            .child(icon(mark, crate::icons::SIZE).color(k.c.text_faint))
            .child(text(label).font(crate::theme::text(13.0)).color(k.c.text_base))
            .child(text(detail).font(crate::theme::text(13.0)).color(k.c.text_faint).truncate().grow(1.0))
    });
    let list = col().w_full().padding(6.0).children(items);
    Some(
        col()
            .key("suggestions")
            .w(COLUMN)
            .max_h(LIST_MAX)
            .radius(10.0)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_base)
            .padding(1.0)
            .role("listbox")
            .active_descendant(format!("suggestion-{active}"))
            .scroll(rune::ScrollSpec { stick_bottom: false })
            .child(list),
    )
}

/// Asks the core for what the list needs as the user types, and saves the drafts after a pause.
pub fn poll(s: &mut Comet, tx: &mut rune::Tx) -> bool {
    if let Some(wait) = sync(s) {
        tx.wake_after(wait);
    }
    // The last answer's files leave the list once the next one did not come in time.
    let waits = s.workspace.active.clone().is_some_and(|tab| s.files_in(&tab).is_some());
    std::mem::replace(&mut s.drafts.waited, waits) && !waits
}

/// What `poll` does, without the event loop. Returns how long until it has something to do: the drafts are due to
/// be saved, or the list gives up on the core's answer.
fn sync(s: &mut Comet) -> Option<std::time::Duration> {
    let (tab_id, tab_project) = {
        let tab = s.workspace.active_tab()?;
        (tab.id.clone(), tab.project.clone())
    };
    if let Some((_, kind, start)) = s.drafts.dismissed.clone().filter(|(of, ..)| *of == tab_id)
        && s.trigger_at_caret(&tab_id).is_none_or(|t| (t.kind, t.start) != (kind, start))
    {
        s.drafts.dismissed = None;
    }
    let trigger = s.trigger(&tab_id);
    if let Some(trigger) = trigger.as_ref().filter(|t| t.kind == TriggerKind::File)
        && let Some(search) = s.drafts.files.ask(&tab_project, &trigger.query)
    {
        s.tell(search);
    }
    // The agents' commands are read each time the list opens on them, since a skill may be new. The last ones show meanwhile.
    let commands_of = trigger.filter(|t| t.kind == TriggerKind::Command).map(|_| tab_project);
    if s.drafts.commands_of != commands_of {
        s.drafts.commands_of = commands_of;
        if let Some(project) = s.drafts.commands_of.clone() {
            s.tell(ClientMessage::ProjectGet { project, part: "skills".into() });
        }
    }
    // A pick does not wait on for a trigger the caret has left.
    if s.drafts.pick_waiting.is_some() && s.drafts.pick_waiting != s.listing(&tab_id) {
        s.drafts.pick_waiting = None;
    }
    let files = s.files_in(&tab_id);
    files.into_iter().chain(save_due(s)).min()
}

/// Saves the drafts once typing paused. Returns how long until then.
fn save_due(s: &mut Comet) -> Option<std::time::Duration> {
    let at = s.drafts.edited_at?;
    if at.elapsed() < SAVE_DELAY {
        return Some(SAVE_DELAY - at.elapsed());
    }
    s.save_drafts();
    None
}

/// Saves what the pause in typing has not saved yet, as Comet quits.
pub fn quitting(s: &mut Comet) {
    if s.drafts.edited_at.is_some() {
        s.save_drafts();
    }
}

impl Comet {
    fn save_drafts(&mut self) {
        // Until the saved tabs are back no tab is open, and each draft would count as a closed tab's.
        if !self.workspace.restored() {
            return;
        }
        let open: Vec<String> = self.workspace.tabs.iter().map(|t| t.id.clone()).collect();
        self.drafts.save(&open);
        self.drafts.edited_at = None;
    }

    /// Takes an answer that changes the file and command list. A row the arrows chose stays highlighted where the
    /// answer puts it.
    pub fn keeping_row(&mut self, change: impl FnOnce(&mut Comet)) {
        let tab = self.workspace.active.clone().unwrap_or_default();
        let chosen = self.chosen_row(&tab).and_then(|row| self.suggestions(&tab).into_iter().nth(row));
        change(self);
        if let Some(chosen) = chosen {
            match self.suggestions(&tab).iter().position(|row| *row == chosen) {
                Some(row) => self.drafts.active = row,
                None => self.drafts.listed = None,
            }
        }
    }

    /// Takes the paths the core found, for the query the list asked about, and picks the top one if Enter waited for them.
    #[cfg(test)]
    pub fn found_files(&mut self, project: String, query: String, paths: Vec<String>) {
        self.found_files_req(project, query, paths, None);
    }

    /// Takes `files.found` with optional `req_id` correlation.
    pub fn found_files_req(&mut self, project: String, query: String, paths: Vec<String>, req_id: Option<String>) {
        self.palette_files_req(&project, &query, &paths, req_id.as_deref());
        let tab = self.workspace.active.clone().unwrap_or_default();
        self.keeping_row(|s| s.drafts.files.take_req(&project, &query, &paths, req_id.as_deref()));
        let listing = self.listing(&tab);
        if listing.is_some() && self.drafts.pick_waiting == listing && self.files_in(&tab).is_none() {
            self.drafts.pick_waiting = None;
            self.pick_suggestion(&tab, 0);
        }
    }
}

/// An attached image, with a button to take it off the message.
fn thumbnail(s: &Comet, tab: &str, index: usize, image: &Attached, k: &Kit) -> El {
    let picture = match image.picture(&s.images) {
        Some(decoded) => el().size(THUMB, THUMB).radius(10.0).clip_rounded(10.0).border(1.0, k.c.border_base).pixels_fit(decoded.pixels(), rune::SurfaceFit::Fill),
        None => el().size(THUMB, THUMB).radius(10.0).fill(k.c.layer_02),
    };
    let tab = tab.to_owned();
    let remove = IconButton::new(&ic::XMARK_SMALL)
        .variant(IconButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .label("Remove image")
        .on_press(move |s: &mut Comet| {
            if let Some(images) = s.drafts.images.get_mut(&tab)
                && index < images.len()
            {
                images.remove(index);
            }
        })
        .build(k)
        .radius(10.0)
        .absolute(THUMB - 14.0, -6.0)
        .group_opacity(0.0, 1.0);
    crate::keyboard::returning(el()).key(format!("image-{index}")).size(THUMB, THUMB).hover_group().child(picture).child(remove)
}

/// "Next question", or "Submit answer(s)" on the last one. It waits for the question to have an answer.
fn answer_button(s: &Comet, tab: &str, request: &str, questions: &[Question], k: &Kit) -> El {
    let draft = s.drafts.questions.get(request).cloned().unwrap_or_default();
    let answered = !s.drafts.answers.typed(request).is_empty() || questions.get(draft.index).is_some_and(|q| questions::answer_of(q, &draft).is_some());
    let label = if draft.index + 1 < questions.len() {
        "Next question"
    } else if questions.len() > 1 {
        "Submit answers"
    } else {
        "Submit answer"
    };
    let (tab, request, questions) = (tab.to_owned(), request.to_owned(), questions.to_vec());
    crate::theme::button(label)
        .variant(ButtonVariant::Contrast)
        .disabled(!answered)
        .on_press(move |s: &mut Comet| s.advance_question(&tab, &request, &questions))
        .build(k)
        .radius(16.0)
        .key("answer")
}

/// The agent's questions, at the top of the composer, after T3 Code. One question shows at a time with its
/// options. The header folds the question away, and the cross dismisses it.
fn question_panel(s: &Comet, tab: &str, request: &str, questions: &[Question], k: &Kit) -> El {
    let draft = s.drafts.questions.get(request).cloned().unwrap_or_default();
    let Some(current) = questions.get(draft.index) else { return el() };
    let folded = s.drafts.folded.contains(request);
    let fold = {
        let request = request.to_owned();
        move |s: &mut Comet, _: &mut rune::Tx| {
            if !s.drafts.folded.remove(&request) {
                s.drafts.folded.insert(request.clone());
            }
        }
    };
    let dismiss = {
        let (tab, request) = (tab.to_owned(), request.to_owned());
        move |s: &mut Comet| s.tell(ClientMessage::QuestionAnswer { tab_id: tab.clone(), request_id: request.clone(), answers: None })
    };
    let small = |words: String, color| text(words).font(crate::theme::text(12.0)).color(color);
    let back = (draft.index > 0 && !s.drafts.answers.sent(request)).then(|| {
        let (request, questions) = (request.to_owned(), questions.to_vec());
        let button = IconButton::new(&ic::CHEVRON_LEFT)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("Previous question")
            .on_press(move |s: &mut Comet| s.back_question(&request, &questions))
            .build(k)
            .key("question-back");
        // It leaves as the first question shows.
        crate::keyboard::returning(button)
    });
    let head = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .child(
            row()
                .key("question-fold")
                .grow(1.0)
                .min_w(0.0)
                .gap(8.0)
                .items_center()
                .role("button")
                // Tab reaches it, since a fold hides the rest of the question.
                .focusable(true)
                .expanded(!folded)
                .on_press_tx(fold)
                .child(small(current.header.clone(), k.c.text_faint))
                .children(folded.then(|| small(crate::format::one_line(&current.question), k.c.text_muted).truncate())),
        )
        .children(back)
        .children((questions.len() > 1).then(|| small(format!("{}/{}", draft.index + 1, questions.len()), k.c.text_faint)))
        .child(crate::icons::chevron(k, !folded))
        .child(IconButton::new(&ic::XMARK_SMALL).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Small).label("Dismiss question without answering").on_press(dismiss).build(k));
    let body = (!folded).then(|| {
        let options = current.options.iter().enumerate().map(|(i, option)| {
            let picked = questions::is_picked(current, &draft, &option.label);
            let (tab, request, label) = (tab.to_owned(), request.to_owned(), option.label.clone());
            row()
                .key(format!("option-{i}"))
                .w_full()
                .gap(10.0)
                .px(6.0)
                .py(6.0)
                .radius(7.0)
                .hover(if picked { rune::Color::TRANSPARENT } else { k.c.hover })
                .role("button")
                .on_press(move |s: &mut Comet| s.pick(&tab, &request, &label))
                .child(option_mark(picked, current.multi_select, k).mt(2.0))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(option.label.clone()).font(crate::theme::medium(13.0)).color(if picked { k.c.text_base } else { k.c.text_muted }))
                        .children(option.description.clone().map(|d| small(d, k.c.text_faint).wrap())),
                )
                .children((i < NUMBERED_OPTIONS).then(|| Keybind::new(&[(i + 1).to_string()]).build(k)))
        });
        // While the field holds the message, a row gives it to the answer.
        let own = (!s.drafts.answers.in_field(request) && !s.drafts.answers.sent(request)).then(|| {
            let (tab, request) = (tab.to_owned(), request.to_owned());
            row()
                .key("own-answer")
                .w_full()
                .gap(10.0)
                .px(6.0)
                .py(6.0)
                .radius(7.0)
                .items_center()
                .hover(k.c.hover)
                .role("button")
                // Tab reaches it, so the keyboard alone can answer.
                .focusable(true)
                .focus_fill(k.c.hover)
                .on_press_tx(move |s: &mut Comet, tx: &mut rune::Tx| {
                    s.type_answer(&tab, &request);
                    tx.focus(COMPOSER, false);
                })
                .child(icon(&ic::EDIT, crate::icons::SIZE).color(k.c.text_faint))
                .child(text("Type your own answer").font(crate::theme::medium(13.0)).color(k.c.text_muted))
        });
        let text_size = s.account.text_size();
        let mut h = DefaultHasher::new();
        (current.question.as_str(), theme::look_key(k, s.account.color_theme(), text_size)).hash(&mut h);
        let question_md = memo(format!("question-md-{request}"), h.finish(), || {
            crate::reply::document(&current.question).style(theme::markdown(k, text_size)).build(k)
        });
        // The options' hover fill reaches 6 points past the header's edge, so the scroll area widens by as much
        // and the question takes it back as padding.
        col()
            .w_full()
            .mx(-6.0)
            .max_h(QUESTION_MAX)
            .scroll(rune::ScrollSpec { stick_bottom: false })
            .child(col().w_full().px(6.0).pt(6.0).child(question_md))
            .child(col().w_full().mt(6.0).children(options).children(own))
    });
    // The bottom border takes a point of room in CSS, which Rune's does not.
    crate::keyboard::returning(col()).key("question").w_full().px(16.0).pt(10.0).pb(9.0).border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base).child(head).children(body)
}

/// A radio or checkbox mark, drawn as Comet draws it.
fn option_mark(checked: bool, multiple: bool, k: &Kit) -> El {
    let mark = el().size(16.0, 16.0).radius(if multiple { 4.0 } else { 8.0 }).center().border(1.0, if checked { k.c.text_base } else { k.c.text_faint });
    if !checked {
        return mark;
    }
    let inside = if multiple { icon(&ic::CHECK, crate::icons::SIZE).color(k.c.layer_01) } else { el().size(6.0, 6.0).radius(3.0).fill(k.c.layer_01) };
    mark.fill(k.c.text_base).child(inside)
}

/// A tab's queued messages, above the composer, after T3 Code: dashed bubbles waiting for their turn.
/// Each can be sent now, edited in the composer, or removed. A paused queue waits for Resume.
fn queue_view(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let thread = s.threads.get(tab)?;
    if thread.queue.is_empty() {
        return None;
    }
    let all = s.drafts.all_queued.contains(tab);
    let shown = if all { thread.queue.len() } else { QUEUE_SHOWN.min(thread.queue.len()) };
    let small = |words: &str| text(words.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint);
    let held = thread.queue_held.then(|| {
        let tab = tab.to_owned();
        crate::keyboard::returning(row())
            .gap(8.0)
            .items_center()
            .child(small("The queue is paused."))
            .child(crate::theme::small_button("Resume").on_press(move |s: &mut Comet| s.tell(ClientMessage::QueueResume { tab_id: tab.clone() })).build(k))
    });
    let messages = thread.queue[..shown].iter().map(|message| queued(s, tab, message, k));
    let more = (thread.queue.len() > QUEUE_SHOWN).then(|| {
        let tab = tab.to_owned();
        let words = if all { "Show fewer".to_owned() } else { format!("Show all {} queued", thread.queue.len()) };
        text(words).font(crate::theme::text(12.0)).color(k.c.text_faint).role("button").on_press(move |s: &mut Comet| {
            if !s.drafts.all_queued.remove(&tab) {
                s.drafts.all_queued.insert(tab.clone());
            }
        })
    });
    Some(col().key("queue").w_full().items_end().gap(6.0).mb(8.0).children(held).children(messages).children(more))
}

fn queued(s: &Comet, tab: &str, message: &QueuedMessage, k: &Kit) -> El {
    let ids = || (tab.to_owned(), message.id.clone());
    let bubble = el()
        .max_w(COLUMN * 0.8)
        .min_w(0.0)
        .radius(10.0)
        .border(1.0, k.c.text_faint.alpha(0.4))
        .border_dash(4.0, 3.0)
        // 12 by 8 inside the border, which takes room in CSS and none in Rune.
        .px(13.0)
        .py(9.0)
        .child(
            // The column shrinks to the bubble's cap too, else it keeps the text's unwrapped width and the text runs past the border.
            col()
                .shrink()
                .min_w(0.0)
                .gap(6.5)
                // `size-8 rounded-md`: the message's images as small tiles above its text.
                .children((!message.images.is_empty()).then(|| row().gap(3.25).wrap().children(message.images.iter().enumerate().map(|(index, image)| queued_image(s, tab, &message.id, index, image, k)))))
                // The text shrinks and wraps inside the bubble's cap, as `max-w-[80%]` lays it out.
                .children((!message.text.is_empty()).then(|| text(message.text.clone()).wrap_anywhere().shrink().min_w(0.0).font(theme::composer_text(k, s.account.text_size())).color(k.c.text_muted))),
        );
    let (send_tab, send_id) = ids();
    let (edit_tab, edit_id) = ids();
    let (remove_tab, remove_id) = ids();
    let message_for_edit = message.clone();
    let actions = row()
        .gap(2.0)
        .items_center()
        .pr(4.0)
        .child(
            crate::theme::small_button("Send now")
                .variant(ButtonVariant::GhostMuted)
                .icon(&ic::ARROW_UP)
                .on_press(move |s: &mut Comet| s.tell(ClientMessage::QueueSend { tab_id: send_tab.clone(), id: send_id.clone() }))
                .build(k),
        )
        .child(
            IconButton::new(&ic::EDIT)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Edit queued message")
                .help("Edit in the composer")
                .on_press(move |s: &mut Comet| s.edit_queued(&edit_tab, &edit_id, &message_for_edit))
                .build(k)
                .key("edit-queued"),
        )
        .child(
            IconButton::new(&ic::XMARK_SMALL)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Remove queued message")
                .help("Remove from queue")
                .on_press(move |s: &mut Comet| s.tell(ClientMessage::QueueRemove { tab_id: remove_tab.clone(), id: remove_id.clone() }))
                .build(k),
        );
    crate::keyboard::returning(col()).key(message.id.clone()).w_full().items_end().gap(4.0).child(bubble).child(actions)
}

/// A queued message's image, a 26 point tile. It shows grey until it is decoded.
fn queued_image(s: &Comet, tab: &str, message: &str, index: usize, image: &ImageAttachment, k: &Kit) -> El {
    const SIZE: f32 = 26.0;
    const RADIUS: f32 = 4.875;
    let tile = el().size(SIZE, SIZE).radius(RADIUS).clip_rounded(RADIUS).border(1.0, k.c.border_base);
    match s.threads.get(tab).and_then(|t| t.pictures.load(&s.images, message, index, image)) {
        Some(decoded) => tile.pixels_fit(decoded.pixels(), rune::SurfaceFit::Fill),
        None => tile.fill(k.c.layer_02),
    }
}

impl Comet {
    /// Takes a queued message back into the composer to edit, after anything already typed, with its images. The
    /// field shows it, in place of an answer being typed.
    fn edit_queued(&mut self, tab: &str, id: &str, message: &QueuedMessage) {
        self.tell(ClientMessage::QueueRemove { tab_id: tab.to_owned(), id: id.to_owned() });
        self.drafts.put_after(tab, &message.text, &message.images);
        self.type_message(tab);
    }

    /// Whether the question that shows has options picked, and its answers have not gone out.
    fn answers_picked(&self, request: &str, questions: &[Question]) -> bool {
        let Some(draft) = self.drafts.questions.get(request).filter(|_| !self.drafts.answers.sent(request)) else { return false };
        questions.get(draft.index).is_some_and(|q| questions::answer_of(q, draft).is_some())
    }
}

fn send_button(s: &Comet, tab: &str, empty: bool, k: &Kit) -> El {
    // `size="large" class="size-8 rounded-full"`: a large button, grown to 32 points and round.
    // A press sends or stops, and the keyboard stays in the field or goes back there. The button it leaves turns
    // into another, or into none.
    let round = |b: IconButton| b.control_size(ControlSize::Large).build(k).size(32.0, 32.0).radius(16.0).preserve_focus_on_press(true);
    let send = |s: &mut Comet, tx: &mut rune::Tx| {
        s.drafts.send_clicked_at = Some(tx.clock());
        let alternate = s.cmd_held();
        s.submit(alternate);
        tx.focus(COMPOSER, false);
    };
    if !s.busy(tab) {
        return round(IconButton::new(&ic::ARROW_UP).variant(IconButtonVariant::Submit).label("Send").disabled(empty).on_press_tx(send)).key("send");
    }
    if empty {
        let tab = tab.to_owned();
        return round(IconButton::new(&ic::STOP).variant(IconButtonVariant::Contrast).label("Stop").on_press_tx(move |s: &mut Comet, tx| {
            if !s.drafts.send_clicked_at.is_some_and(|at| tx.clock() - at < STOP_AFTER_SEND) {
                s.interrupt(&tab);
            }
            tx.focus(COMPOSER, false);
        })).key("stop");
    }
    let follow = s.follow_up(false);
    round(
        IconButton::new(follow.icon())
            .variant(IconButtonVariant::Submit)
            .label(follow.label())
            .help(format!("Click to {}, ⌘-click or ⌘Enter to {}", follow.name(), follow.other().name()))
            .on_press_tx(send),
    )
    .key("follow-up")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::{CoreMessage, TabInfo, ThreadEvent};

    /// A window with one untitled tab, as restored from the core.
    fn comet() -> Comet {
        let mut s = Comet::default();
        let tab = TabInfo { title: crate::workspace::NEW_TAB_TITLE.into(), ..TabInfo::test("t", "/code/x") };
        s.receive(Event::Message(CoreMessage::Tabs { tabs: vec![tab], active: Some("t".into()) })).unwrap();
        let _ = s.sent();
        s
    }

    fn type_text(s: &mut Comet, words: &str) {
        s.drafts.edit("t").text = words.into();
    }

    /// Asks the tab one question, whose options the user may pick several of.
    fn ask(s: &mut Comet) {
        let item: crate::protocol::ThreadItem = serde_json::from_value(serde_json::json!({
            "type": "question", "id": "q", "requestId": "r",
            "questions": [{ "header": "Tests", "question": "Which tests?", "options": [{ "label": "Unit" }, { "label": "Browser" }], "multiSelect": true }]
        })).unwrap();
        s.receive(Event::Message(CoreMessage::SessionEvent { tab_id: "t".into(), event: ThreadEvent::Item { item } })).unwrap();
    }

    /// A screenshot on the clipboard.
    fn screenshot() -> rune::ClipboardContent {
        // A 1×1 PNG's signature and header, which is all the clipboard checks.
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        png.extend([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
        rune::ClipboardContent::new("").with_image(rune::ClipboardImage::from_png(png).expect("a PNG"))
    }

    #[test]
    fn a_message_put_back_comes_before_what_the_user_typed_since_and_one_to_edit_after_it() {
        let image = |data: &str| ImageAttachment { media_type: "image/png".into(), data: data.into() };
        let mut s = comet();
        type_text(&mut s, "typed");
        s.drafts.images.insert("t".into(), vec![image("typed").into()]);
        s.drafts.put_before("t", "back", &[image("back")]);
        s.drafts.put_after("t", "edit", &[image("edit")]);
        assert_eq!(s.drafts.text("t"), "back\n\ntyped\n\nedit");
        assert_eq!(s.drafts.images["t"].iter().map(|a| a.image.data.as_str()).collect::<Vec<_>>(), ["back", "typed", "edit"]);
    }

    #[test]
    fn words_that_join_a_message_are_one_step_to_undo_and_leave_the_caret_in_what_was_typed() {
        for (before, joined, caret) in [(true, "words\n\ntyped", 9), (false, "typed\n\nwords", 12)] {
            let mut s = comet();
            for letter in ["t", "y", "ped"] {
                s.drafts.edit("t").insert(letter);
            }
            s.drafts.edit("t").set_caret(2);
            if before { s.drafts.put_before("t", "words", &[]) } else { s.drafts.put_after("t", "words", &[]) }
            let edit = s.drafts.edit("t");
            assert_eq!((edit.text.as_str(), edit.range()), (joined, (caret, caret)));
            undo(&mut s);
            assert_eq!(s.drafts.text("t"), "typed");
            undo(&mut s);
            assert_eq!(s.drafts.text("t"), "ty", "what came before can be undone too");
        }
    }

    #[test]
    fn a_join_is_a_step_of_its_own_between_keys() {
        let mut rt = crate::keyboard::tests::window();
        crate::keyboard::tests::type_words(&mut rt, "ab");
        rt.state.drafts.put_after("t", "edit", &[]);
        crate::keyboard::tests::type_words(&mut rt, "cd");
        for text in ["ab\n\neditcd", "ab\n\nedit", "ab", ""] {
            assert_eq!(rt.state.drafts.text("t"), text);
            undo(&mut rt.state);
        }
    }

    #[test]
    fn a_join_of_nothing_changes_nothing() {
        let mut s = comet();
        s.drafts.put_before("t", "", &[]);
        assert!(s.drafts.message("t").is_none());
        s.drafts.edit("t").insert("typed ");
        s.drafts.edit("t").set_caret(2);
        s.drafts.edited_at = None;
        s.drafts.put_before("t", "", &[]);
        s.drafts.put_after("t", " ", &[]);
        assert!(s.drafts.edited_at.is_none());
        let edit = s.drafts.edit("t");
        assert_eq!((edit.text.as_str(), edit.range()), ("typed ", (2, 2)));
        undo(&mut s);
        assert_eq!(s.drafts.text("t"), "");
    }

    #[test]
    fn undo_after_a_send_does_not_bring_the_message_back() {
        let mut s = comet();
        s.drafts.put_after("t", "Then this", &[]);
        s.submit(false);
        undo(&mut s);
        assert_eq!(s.drafts.text("t"), "");
        s.drafts.put_before("t", "Then this", &[]);
        undo(&mut s);
        assert_eq!(s.drafts.text("t"), "", "nor once it came back");
    }

    #[test]
    fn a_pick_is_one_step_to_undo() {
        let mut s = comet();
        type_focused(&mut s, "");
        s.drafts.edit("t").insert("see ");
        s.drafts.edit("t").insert("@m");
        sync(&mut s);
        s.found_files("/code/x".into(), "m".into(), vec!["main.rs".into()]);
        s.pick_suggestion("t", 0);
        for text in ["see @main.rs ", "see @m", "see "] {
            assert_eq!(s.drafts.text("t"), text);
            undo(&mut s);
        }
    }

    /// A window with these tabs, whose drafts are in `file`.
    fn relaunched(file: &std::path::Path, tabs: &[&str]) -> Comet {
        let mut s = Comet::new(crate::core::Core::default(), Drafts::load_from(file.to_owned()));
        let tabs = tabs.iter().map(|id| crate::protocol::TabInfo::test(id, "/code/x")).collect();
        s.receive(crate::core::Event::Message(crate::protocol::CoreMessage::Tabs { tabs, active: None })).unwrap();
        s
    }

    fn quit(s: Comet) {
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        rt.update(|s, _| quitting(s));
    }

    #[test]
    fn a_quit_saves_the_last_words_and_that_a_message_went_out() {
        let dir = std::env::temp_dir().join(format!("comet-drafts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("drafts.json");
        std::fs::write(&file, r#"{ "t": "an earlier Comet's" }"#).unwrap();
        let mut early = Comet::new(crate::core::Core::default(), Drafts::load_from(file.clone()));
        early.drafts.edit("t").insert("not shown yet");
        quit(early);
        let mut s = relaunched(&file, &["t"]);
        assert_eq!(s.drafts.text("t"), "an earlier Comet's", "a quit before the tabs are back saves nothing");
        s.drafts.edit("t").insert(", typed on");
        quit(s);
        let mut s = relaunched(&file, &["t"]);
        assert_eq!(s.drafts.text("t"), "an earlier Comet's, typed on");
        s.edit(|w| w.show_tab_at(0));
        s.submit(false);
        quit(s);
        assert!(!relaunched(&file, &["t"]).drafts.has_content("t"), "what went out is no draft");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_drafts_of_the_tabs_that_closed_last_outlive_restarts() {
        let dir = std::env::temp_dir().join(format!("comet-closed-drafts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("drafts.json");
        let ids: Vec<String> = (0..=CLOSED_DRAFTS).rev().map(|i| format!("tab-{i}")).collect();
        let mut all: Vec<&str> = ids.iter().map(String::as_str).collect();
        all.push("open");
        let mut s = relaunched(&file, &all);
        for tab in &all {
            s.drafts.edit(tab).insert("a draft");
        }
        let (first, rest) = ids.split_first().unwrap();
        for tab in rest.iter().take(CLOSED_DRAFTS - 1) {
            s.close_tab(tab).unwrap();
        }
        quit(s);
        let last = rest.last().unwrap();
        // Closed later, so the one closed first gives way.
        let mut s = relaunched(&file, &[first, last, "open"]);
        s.close_tab(last).unwrap();
        s.close_tab(first).unwrap();
        quit(s);
        // A run that changes another draft keeps them.
        let mut s = relaunched(&file, &["open"]);
        s.drafts.edit("open").insert("!");
        quit(s);
        let s = relaunched(&file, &["open"]);
        assert_eq!(s.drafts.text("open"), "a draft!");
        assert!(!s.drafts.has_content(&rest[0]), "the first to close is past what can reopen");
        for tab in rest[1..].iter().chain([first]) {
            assert_eq!(s.drafts.text(tab), "a draft", "{tab}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_draft_is_saved_once_typing_has_paused() {
        let dir = std::env::temp_dir().join(format!("comet-paused-drafts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("drafts.json");
        let mut s = relaunched(&file, &["t"]);
        s.edit(|w| w.show_tab_at(0));
        s.drafts.edit("t").insert("half a thought");
        let wait = sync(&mut s).expect("the app wakes when the pause is long enough");
        assert!(!wait.is_zero() && wait <= SAVE_DELAY, "{wait:?}");
        assert!(!file.exists(), "not while the user types");
        s.drafts.edited_at = Some(Instant::now() - SAVE_DELAY);
        assert!(sync(&mut s).is_none(), "nothing is left to save");
        assert_eq!(relaunched(&file, &["t"]).drafts.text("t"), "half a thought");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_message_sent_while_the_tab_s_worktree_is_made_stays_in_the_composer() {
        let mut s = comet();
        s.pick_checkout("t", None);
        type_text(&mut s, "Add tests");
        s.submit(false);
        let _ = s.sent();
        type_text(&mut s, "And docs");
        s.submit(false);
        assert!(s.sent().is_empty(), "it would start the thread in the folder the tab is leaving");
        assert_eq!(s.drafts.text("t"), "And docs");
    }

    #[test]
    fn a_tab_that_starts_in_a_new_worktree_asks_for_it_with_its_message() {
        let mut s = comet();
        s.pick_checkout("t", None);
        type_text(&mut s, "Add tests");
        s.submit(false);
        let sent: Vec<_> = s.sent().into_iter().filter(|m| m["type"] != "tabs.save").collect();
        assert_eq!(sent, [serde_json::json!({ "type": "session.send", "tabId": "t", "text": "Add tests", "newWorktree": true })]);
        assert!(!s.drafts.has_content("t"));
    }

    #[test]
    fn a_paste_adds_a_screenshot_or_files_and_leaves_text_alone() {
        let mut s = comet();
        assert!(s.paste(&screenshot()));
        assert_eq!(s.drafts.images["t"].iter().map(|a| a.image.media_type.as_str()).collect::<Vec<_>>(), ["image/png"]);
        assert!(s.paste(&rune::ClipboardContent::new("").with_files(["/code/x/notes.txt".into()])), "any other file pastes as its path");
        assert_eq!(s.drafts.text("t"), "@notes.txt ");
        assert!(!s.paste(&rune::ClipboardContent::new("hello")), "text goes into the message");
    }

    #[test]
    fn an_answer_refuses_a_pasted_screenshot_and_says_why() {
        let mut s = comet();
        ask(&mut s);
        assert!(s.paste(&screenshot()), "the paste is taken, so nothing of it goes in as text");
        assert!(s.drafts.attached("t").is_empty());
        assert_eq!(s.toasts.messages(), ["An answer takes text only. Add images to a message."]);
    }

    #[test]
    fn a_file_that_is_no_image_goes_in_by_its_path_at_the_caret_in_one_step_to_undo() {
        let mut s = comet();
        s.drafts.edit("t").insert("read please");
        s.drafts.edit("t").set_selection(0, 4);
        let before = s.drafts.text("t").to_owned();
        let files = ["/code/x/src/main.rs", "/code/x/a folder", "/code/x", "/code/xy/b.rs", "/tmp/my notes.txt"];
        s.add_files(&files.map(Into::into));
        let words = r#"@src/main.rs @"a folder" /code/x /code/xy/b.rs "/tmp/my notes.txt""#;
        assert_eq!(s.drafts.text("t"), format!("read {words} please"), "what is selected out of sight stays");
        undo(&mut s);
        assert_eq!(s.drafts.text("t"), before);
        type_focused(&mut s, "read this");
        s.drafts.edit("t").set_selection(5, 9);
        s.add_files(&["/code/x/a.rs".into()]);
        assert_eq!(s.drafts.text("t"), "read @a.rs ", "a focused selection gives way, as to a paste");
        assert!(s.drafts.attached("t").is_empty() && s.toasts.messages().is_empty());
    }

    #[test]
    fn editing_a_queued_message_takes_back_its_text_and_images() {
        let mut s = comet();
        let image = ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        let message = QueuedMessage { id: "m1".into(), text: "Then this".into(), images: vec![image.clone()] };
        type_text(&mut s, "First");
        s.edit_queued("t", "m1", &message);
        assert_eq!(s.drafts.text("t"), "First\n\nThen this");
        assert_eq!(s.drafts.images["t"].iter().map(|a| &a.image).collect::<Vec<_>>(), [&image]);
        assert!(s.sent().iter().any(|m| m["type"] == "queue.remove"));
    }

    #[test]
    fn a_message_put_back_in_the_composer_goes_under_the_draft() {
        let mut s = comet();
        type_text(&mut s, "A draft");
        let image = ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        s.drafts.put_after("t", "Now add a test", std::slice::from_ref(&image));
        assert_eq!(s.drafts.text("t"), "A draft\n\nNow add a test");
        assert_eq!(s.drafts.images["t"].iter().map(|a| &a.image).collect::<Vec<_>>(), [&image]);
    }

    #[test]
    fn sending_names_an_untitled_tab_and_clears_the_draft() {
        let mut s = comet();
        type_text(&mut s, "  Fix the login form  ");
        s.submit(false);
        let sent = s.sent();
        let send = sent.iter().find(|m| m["type"] == "session.send").expect("a send");
        assert_eq!(send["text"], "Fix the login form");
        assert!(send.get("followUp").is_none(), "an idle tab starts a turn");
        assert_eq!(s.workspace.tabs[0].title, "Fix the login form");
        assert_eq!(s.drafts.text("t"), "");
    }

    #[test]
    fn a_tab_keeps_the_name_its_first_message_gave_it() {
        let mut s = comet();
        for words in ["Fix the login form", "Now the signup form"] {
            type_text(&mut s, words);
            s.submit(false);
        }
        assert_eq!(s.workspace.tabs[0].title, "Fix the login form");
    }

    #[test]
    fn while_claude_works_a_message_steers_and_cmd_queues() {
        let mut s = comet();
        s.threads.apply("t", ThreadEvent::Status { busy: true });
        type_text(&mut s, "go on");
        s.submit(false);
        type_text(&mut s, "and then this");
        s.submit(true);
        let follow: Vec<_> = s.sent().into_iter().filter(|m| m["type"] == "session.send").map(|m| m["followUp"].clone()).collect();
        assert_eq!(follow, ["steer", "queue"]);
    }

    #[test]
    fn a_visuals_action_sends_its_option_and_leaves_the_draft() {
        let mut s = comet();
        type_text(&mut s, "half a thought");
        s.send_message("t", "Show last week".into(), Vec::new(), false);
        s.threads.apply("t", ThreadEvent::Status { busy: true });
        s.send_message("t", "Export as CSV".into(), Vec::new(), false);
        let sent: Vec<_> = s.sent().into_iter().filter(|m| m["type"] == "session.send").map(|m| (m["text"].clone(), m["followUp"].clone())).collect();
        assert_eq!(sent, [("Show last week".into(), serde_json::Value::Null), ("Export as CSV".into(), "steer".into())]);
        assert_eq!(s.drafts.text("t"), "half a thought");
    }

    #[test]
    fn a_pick_answers_a_single_question_and_typed_text_answers_in_its_place() {
        let mut s = comet();
        let item: crate::protocol::ThreadItem = serde_json::from_value(serde_json::json!({
            "type": "question", "id": "q", "requestId": "r",
            "questions": [
                { "header": "Scope", "question": "Which form?", "options": [{ "label": "Login" }, { "label": "Signup" }], "multiSelect": false },
                { "header": "Tests", "question": "Add tests?", "options": [{ "label": "Yes" }], "multiSelect": false }
            ]
        })).unwrap();
        s.receive(Event::Message(CoreMessage::SessionEvent { tab_id: "t".into(), event: ThreadEvent::Item { item } })).unwrap();
        s.pick("t", "r", "Signup");
        s.field_mut("t").insert("Only unit tests");
        s.submit(false);
        let sent = s.sent();
        let answer = sent.iter().find(|m| m["type"] == "question.answer").expect("the answers go out");
        assert_eq!(answer["answers"], serde_json::json!({ "Which form?": "Signup", "Add tests?": "Only unit tests" }));
        assert!(sent.iter().all(|m| m["type"] != "session.send"), "an answer is not a message");
    }

    #[test]
    fn options_picked_while_the_field_holds_a_message_are_answered_beside_send() {
        let mut s = comet();
        s.receive(Event::Ready).unwrap();
        type_text(&mut s, "half a thought");
        ask(&mut s);
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        let answers = |rt: &mut rune::Runtime<Comet>| {
            rt.frame(1.0 / 60.0);
            rt.elements().iter().any(|e| e.label.as_deref() == Some("Submit answer"))
        };
        assert!(!answers(&mut rt), "nothing is picked yet");
        rt.update(|s, _| s.pick("t", "r", "Unit"));
        assert!(answers(&mut rt));
    }

    fn undo(s: &mut Comet) {
        s.drafts.edit("t").undo();
    }

    /// Types `words` with the caret at their end, in a focused composer.
    fn type_focused(s: &mut Comet, words: &str) {
        let edit = s.drafts.edit("t");
        edit.replace_text(words);
        edit.set_caret(words.len());
        edit.focused = true;
    }

    #[test]
    fn a_file_mention_asks_the_core_and_picks_a_path() {
        let mut s = comet();
        type_focused(&mut s, "look at @log");
        sync(&mut s);
        let sent = s.sent();
        assert!(sent.iter().any(|m| m["type"] == "files.search" && m["query"] == "log" && m["project"] == "/code/x"));
        s.found_files("/code/x".into(), "log".into(), vec!["src/login.ts".into(), "src/logout.ts".into()]);
        assert!(s.list_key("t", &Key::Down));
        assert!(s.list_key("t", &Key::Enter));
        assert_eq!(s.drafts.text("t"), "look at @src/logout.ts ");
    }

    /// A project's files for `query`, as the core answers.
    fn find(s: &mut Comet, query: &str, paths: &[&str]) {
        s.found_files("/code/x".into(), query.into(), paths.iter().map(|p| p.to_string()).collect());
    }

    /// Presses Enter as the field does: the list takes it, or it sends.
    fn press_enter(s: &mut Comet) {
        if !s.list_key("t", &Key::Enter) {
            s.submit(false);
        }
    }

    fn messages(s: &Comet) -> Vec<String> {
        s.sent().iter().filter(|m| m["type"] == "session.send").map(|m| m["text"].as_str().unwrap().to_owned()).collect()
    }

    #[test]
    fn enter_before_the_files_arrive_picks_the_top_one_when_they_do() {
        let mut s = comet();
        type_focused(&mut s, "see @lo");
        sync(&mut s);
        find(&mut s, "lo", &["src/login.ts", "src/lost.ts"]);
        // Enter lands in the frame of the last key, before the search for it goes out.
        type_focused(&mut s, "see @log");
        press_enter(&mut s);
        sync(&mut s);
        assert!(messages(&s).is_empty(), "it never sends in the gap");
        assert_eq!(s.drafts.text("t"), "see @log");
        find(&mut s, "log", &["log.ts", "src/login.ts"]);
        assert_eq!(s.drafts.text("t"), "see @log.ts ");
    }

    #[test]
    fn enter_before_the_first_files_arrive_waits_and_does_nothing_when_there_are_none() {
        let mut s = comet();
        for key in [Key::Enter, Key::Tab] {
            type_focused(&mut s, "ask @par");
            sync(&mut s);
            assert!(s.list_key("t", &key), "no file shows yet, and the key waits all the same");
            type_focused(&mut s, "ask @parx");
            sync(&mut s);
            find(&mut s, "parx", &["parx.ts"]);
            assert_eq!(s.drafts.text("t"), "ask @parx", "a key typed after it drops the pick");
        }
        type_focused(&mut s, "ask @par");
        sync(&mut s);
        press_enter(&mut s);
        find(&mut s, "par", &[]);
        assert!(messages(&s).is_empty());
        assert_eq!(s.drafts.text("t"), "ask @par");
        press_enter(&mut s);
        assert_eq!(messages(&s), ["ask @par"], "a query with no files sends");
    }

    #[test]
    fn until_the_next_answer_the_list_keeps_the_files_that_still_match() {
        let mut s = comet();
        type_focused(&mut s, "@lo");
        sync(&mut s);
        find(&mut s, "lo", &["src/login.ts", "src/lost.ts", "docs/Logs.md"]);
        type_focused(&mut s, "@log");
        sync(&mut s);
        let names = |s: &Comet| s.suggestions("t").iter().map(|x| suggestion_name(x).to_owned()).collect::<Vec<_>>();
        assert_eq!(names(&s), ["src/login.ts", "docs/Logs.md"]);
        assert!(s.list_key("t", &Key::Down));
        find(&mut s, "log", &["docs/Logs.md", "src/login.ts"]);
        assert_eq!(s.active_row("t"), 0, "the answer keeps the file the arrows chose highlighted");
        type_focused(&mut s, "@logsm");
        sync(&mut s);
        assert!(s.list_key("t", &Key::Down));
        press_enter(&mut s);
        assert_eq!(s.drafts.text("t"), "@docs/Logs.md ", "a file the arrows chose is picked at once");
    }

    #[test]
    fn a_waiting_pick_is_for_its_tab_and_escape_drops_it() {
        let mut s = comet();
        type_focused(&mut s, "@log");
        sync(&mut s);
        press_enter(&mut s);
        assert!(s.list_key("t", &Key::Escape));
        find(&mut s, "log", &["src/login.ts"]);
        assert_eq!(s.drafts.text("t"), "@log");
        let mut s = comet();
        type_focused(&mut s, "@log");
        sync(&mut s);
        press_enter(&mut s);
        s.edit(|w| w.active = None);
        find(&mut s, "log", &["src/login.ts"]);
        assert_eq!(s.drafts.text("t"), "@log", "another tab is in front");
    }

    #[test]
    fn a_core_that_does_not_answer_holds_enter_only_so_long() {
        let mut s = comet();
        type_focused(&mut s, "@lo");
        sync(&mut s);
        find(&mut s, "lo", &["src/login.ts"]);
        type_focused(&mut s, "@log");
        assert!(sync(&mut s).is_some(), "the app wakes when the time is up");
        press_enter(&mut s);
        assert!(messages(&s).is_empty());
        s.drafts.files.run_out();
        assert!(s.suggestions("t").is_empty(), "the last answer's files leave with it");
        press_enter(&mut s);
        assert_eq!(messages(&s), ["@log"]);
    }

    #[test]
    fn the_window_draws_again_once_the_files_awaited_did_not_come() {
        let mut s = comet();
        type_focused(&mut s, "@lo");
        sync(&mut s);
        find(&mut s, "lo", &["src/login.ts"]);
        type_focused(&mut s, "@log");
        let mut rt = rune::Runtime::new(s, crate::shell::view, (1280.0, 820.0), rune::Env { system_dark: true, scale: 2.0 });
        let polled = |rt: &mut rune::Runtime<Comet>| {
            let mut draws = false;
            rt.update(|s, tx| draws = poll(s, tx));
            draws
        };
        assert!(!polled(&mut rt), "the list waits for the core's answer");
        rt.update(|s, _| s.drafts.files.run_out());
        assert!(polled(&mut rt), "the last answer's files leave the list");
        assert!(!polled(&mut rt), "and it is drawn once");
    }

    #[test]
    fn typing_more_highlights_the_top_suggestion_again() {
        let mut s = comet();
        type_focused(&mut s, "@log");
        sync(&mut s);
        s.found_files("/code/x".into(), "log".into(), vec!["src/login.ts".into(), "src/logout.ts".into()]);
        assert!(s.list_key("t", &Key::Down));
        assert_eq!(s.active_row("t"), 1);
        type_focused(&mut s, "@logo");
        assert_eq!(s.active_row("t"), 0);
    }

    #[test]
    fn the_arrows_move_one_row_and_go_round_at_either_end() {
        let mut s = comet();
        type_focused(&mut s, "@lo");
        sync(&mut s);
        find(&mut s, "lo", &["a/lo.rs", "b/lo.rs", "c/lo.rs"]);
        for (key, row) in [(Key::Up, 2), (Key::Up, 1), (Key::Down, 2), (Key::Down, 0)] {
            assert!(s.list_key("t", &key));
            assert_eq!(s.active_row("t"), row, "after {key:?}");
        }
    }

    #[test]
    fn the_list_in_an_answer_starts_at_the_top_whatever_the_arrows_chose_in_the_message() {
        let mut s = comet();
        type_focused(&mut s, "@lo");
        sync(&mut s);
        find(&mut s, "lo", &["a/lo.rs", "b/lo.rs"]);
        assert!(s.list_key("t", &Key::Down));
        ask(&mut s);
        s.type_answer("t", "r");
        let answer = s.field_mut("t");
        answer.replace_text("@lo");
        answer.set_caret(3);
        assert_eq!(s.suggestions("t").len(), 2, "the answer lists the same files");
        assert_eq!(s.active_row("t"), 0);
    }

    #[test]
    fn commands_list_comet_s_own_first_and_clear_runs_at_once() {
        let mut s = comet();
        type_focused(&mut s, "/cl");
        let names: Vec<String> = s.suggestions("t").iter().map(|x| suggestion_name(x).to_owned()).collect();
        assert_eq!(names, ["clear"]);
        assert!(s.list_key("t", &Key::Enter));
        assert_eq!(s.drafts.text("t"), "");
        assert_eq!(s.sent().last().unwrap()["type"], "thread.clear");
    }

    #[test]
    fn a_command_of_comet_s_own_takes_only_its_own_text_out_of_the_message_and_undo_puts_it_back() {
        for (typed, sends) in [("/mod", false), ("/cle", true)] {
            let mut s = comet();
            type_focused(&mut s, "fix the login");
            s.drafts.edit("t").set_caret(0);
            s.drafts.edit("t").insert(typed);
            s.pick_suggestion("t", 0);
            assert_eq!(s.drafts.text("t"), "fix the login", "{typed}");
            assert_eq!(s.sent().iter().any(|m| m["type"] == "thread.clear"), sends);
            undo(&mut s);
            assert_eq!(s.drafts.text("t"), format!("{typed}fix the login"));
        }
    }

    #[test]
    fn skills_list_only_for_an_agent_that_runs_them_from_a_slash() {
        let mut s = comet();
        let messages = serde_json::json!([
            { "type": "project", "project": "/code/x", "part": "skills", "value": { "claude": [{ "name": "pdf", "description": "Reads PDFs", "ownProject": false, "group": "User" }] } },
            { "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": [], "models": [] }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        type_focused(&mut s, "/pd");
        assert!(s.suggestions("t").is_empty(), "without slash-commands, a skill is not offered");
        let agents = serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["slash-commands"], "models": [] }] });
        s.receive(Event::Message(serde_json::from_value(agents).unwrap())).unwrap();
        let names: Vec<String> = s.suggestions("t").iter().map(|x| suggestion_name(x).to_owned()).collect();
        assert_eq!(names, ["pdf"]);
    }

    #[test]
    fn a_skill_description_on_several_lines_shows_on_one() {
        let mut s = comet();
        let messages = serde_json::json!([
            { "type": "project", "project": "/code/x", "part": "skills", "value": { "claude": [{ "name": "humanizer", "description": "Rewrite AI-sounding text.\n  Use when editing prose.\n", "ownProject": false, "group": "User" }] } },
            { "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["slash-commands"], "models": [] }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        type_focused(&mut s, "/hum");
        let (_, _, detail) = suggestion_row(&s.suggestions("t")[0]);
        assert_eq!(detail, "Rewrite AI-sounding text. Use when editing prose.");
    }

    #[test]
    fn a_slash_later_in_the_message_offers_skills_and_inserts_one_in_place() {
        let mut s = comet();
        let messages = serde_json::json!([
            { "type": "project", "project": "/code/x", "part": "skills", "value": { "claude": [{ "name": "review", "description": "Reviews a diff", "ownProject": false, "group": "User" }] } },
            { "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["slash-commands"], "models": [] }] }
        ]);
        for m in serde_json::from_value::<Vec<CoreMessage>>(messages).unwrap() {
            s.receive(Event::Message(m)).unwrap();
        }
        type_focused(&mut s, "check this with /");
        let names: Vec<String> = s.suggestions("t").iter().map(|x| suggestion_name(x).to_owned()).collect();
        assert_eq!(names, ["review"], "only the agent's commands, since Enter here is for sending");
        s.pick_suggestion("t", 0);
        assert_eq!(s.drafts.text("t"), "check this with /review ");
    }

    #[test]
    fn commands_are_read_each_time_the_list_opens_and_the_last_ones_show_meanwhile() {
        let mut s = comet();
        let agents = serde_json::json!({ "type": "agents", "agents": [{ "id": "claude", "name": "Claude Code", "state": "ready", "features": ["slash-commands"], "models": [] }] });
        s.receive(crate::core::Event::Message(serde_json::from_value(agents).unwrap())).unwrap();
        let skills = |s: &mut Comet, names: &[&str]| {
            let skills: Vec<_> = names.iter().map(|name| serde_json::json!({ "name": name, "description": "", "ownProject": false, "group": "User" })).collect();
            let message = serde_json::json!({ "type": "project", "project": "/code/x", "part": "skills", "value": { "claude": skills } });
            s.receive(crate::core::Event::Message(serde_json::from_value(message).unwrap())).unwrap();
        };
        let names = |s: &Comet| s.suggestions("t").iter().map(|x| suggestion_name(x).to_owned()).collect::<Vec<_>>();
        let asks = |s: &mut Comet| {
            sync(s);
            s.sent().iter().filter(|m| m["part"] == "skills").count()
        };
        type_focused(&mut s, "/");
        assert_eq!(asks(&mut s), 1);
        skills(&mut s, &["pdf"]);
        type_focused(&mut s, "/p");
        assert_eq!(asks(&mut s), 0, "once while it is open");
        type_focused(&mut s, "");
        asks(&mut s);
        type_focused(&mut s, "/p");
        assert_eq!(asks(&mut s), 1, "a skill may be new");
        assert_eq!(names(&s)[0], "pdf");
        type_focused(&mut s, "/pd");
        s.drafts.active = 0;
        s.drafts.listed = s.listing("t");
        skills(&mut s, &["pd-new", "pdf"]);
        assert_eq!(names(&s), ["pd-new", "pdf"]);
        assert_eq!(s.active_row("t"), 1, "the row the arrows chose stays chosen");
    }

    #[test]
    fn escape_closes_the_list_for_that_trigger() {
        let mut s = comet();
        type_focused(&mut s, "/");
        assert!(!s.suggestions("t").is_empty());
        assert!(s.list_key("t", &Key::Escape));
        assert!(s.suggestions("t").is_empty());
    }

    #[test]
    fn a_list_closed_with_escape_opens_again_once_the_caret_has_left_its_trigger() {
        let mut s = comet();
        type_focused(&mut s, "/cl");
        assert!(s.list_key("t", &Key::Escape));
        sync(&mut s);
        s.drafts.edit("t").focused = false;
        sync(&mut s);
        s.drafts.edit("t").focused = true;
        assert!(s.suggestions("t").is_empty(), "it stays shut while the keyboard is elsewhere");
        type_focused(&mut s, "@main");
        sync(&mut s);
        find(&mut s, "main", &["main.rs"]);
        assert!(!s.suggestions("t").is_empty(), "another list is not shut");
        for gone in ["", "/clear now"] {
            type_focused(&mut s, "/cl");
            sync(&mut s);
            assert!(s.list_key("t", &Key::Escape));
            type_focused(&mut s, gone);
            sync(&mut s);
            type_focused(&mut s, "/");
            assert!(!s.suggestions("t").is_empty(), "after {gone:?}");
        }
    }

    #[test]
    fn images_past_a_message_s_limit_are_refused_and_never_cost_the_draft() {
        let mut s = comet();
        let image = |data: String| ImageAttachment { media_type: "image/png".into(), data };
        let large = image("A".repeat(6 << 20));
        for _ in 0..3 {
            s.attach_image(Ok(large.clone()));
        }
        assert_eq!(s.drafts.attached("t").len(), 2);
        assert_eq!(s.toasts.messages(), ["The message's images are larger than 12 MB together."]);

        // A queued message taken back adds its images to the draft's.
        type_text(&mut s, "look");
        s.drafts.put_after("t", "and this", std::slice::from_ref(&large));
        let _ = s.sent();
        s.submit(false);
        assert!(s.sent().iter().all(|m| m["type"] != "session.send"));
        assert_eq!((s.drafts.text("t"), s.drafts.attached("t").len()), ("look\n\nand this", 3));

        s.drafts.images.get_mut("t").unwrap().pop();
        s.submit(false);
        assert!(s.sent().iter().any(|m| m["type"] == "session.send"));
    }

    #[test]
    fn images_go_with_the_message_and_alone_are_enough_to_send() {
        let mut s = comet();
        let dir = std::env::temp_dir().join(format!("comet-composer-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("a.png");
        std::fs::write(&png, [137, 80, 78, 71, 13, 10, 26, 10]).unwrap();
        s.add_files(&[png]);
        s.submit(false);
        let sent = s.sent();
        let send = sent.iter().find(|m| m["type"] == "session.send").expect("an image alone sends");
        assert_eq!(send["images"], serde_json::json!([{ "mediaType": "image/png", "data": "iVBORw0KGgo=" }]));
        assert!(s.drafts.images.get("t").is_none_or(Vec::is_empty));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn escape_stops_claude_only_when_pressed_twice() {
        let mut s = comet();
        s.threads.apply("t", ThreadEvent::Status { busy: true });
        s.escape("t", false);
        assert!(s.sent().is_empty());
        s.escape("t", false);
        assert_eq!(s.sent()[0]["type"], "session.interrupt");
    }

    #[test]
    fn an_escape_long_after_the_first_asks_again() {
        let mut s = comet();
        s.threads.apply("t", ThreadEvent::Status { busy: true });
        s.escape("t", false);
        s.drafts.escaped_at = Some(Instant::now() - STOP_AGAIN);
        s.escape("t", false);
        assert!(s.sent().is_empty(), "the first press no longer counts");
        s.escape("t", false);
        assert_eq!(s.sent()[0]["type"], "session.interrupt");
    }

    mod stop_after_send {
        use super::super::STOP_AFTER_SEND;
        use crate::keyboard::tests::{message, sent, type_words, window};
        use rune::{Key, KeyEvent, Mods, Runtime};
        use serde_json::json;
        use crate::shell::Comet;

        const FRAME: f64 = 1.0 / 60.0;

        /// A click, and one frame to draw what it changed. `settle` would run past the window.
        fn quick_click(rt: &mut Runtime<Comet>, at: &str) {
            let (x, y) = rt.find(at).unwrap_or_else(|| panic!("{at} shows"));
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            rt.frame(FRAME);
        }

        fn busy(rt: &mut Runtime<Comet>) {
            rt.update(|s, tx| s.receive_in(message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } })), tx));
            rt.frame(FRAME);
        }

        /// Runs frames until the window after a Send click has passed.
        fn wait_out(rt: &mut Runtime<Comet>) {
            for _ in 0..=(STOP_AFTER_SEND / FRAME).ceil() as usize {
                rt.frame(FRAME);
            }
        }

        #[test]
        fn a_double_click_on_the_follow_up_button_does_not_stop_the_agent() {
            let mut rt = window();
            busy(&mut rt);
            type_words(&mut rt, "and the tests");
            quick_click(&mut rt, "follow-up");
            quick_click(&mut rt, "stop");
            assert!(sent(&rt, "session.interrupt").is_empty(), "the second click of a double click lands on Stop");
            wait_out(&mut rt);
            quick_click(&mut rt, "stop");
            assert_eq!(sent(&rt, "session.interrupt").len(), 1, "a click on Stop after the window stops");
        }

        #[test]
        fn a_double_click_on_send_does_not_stop_the_turn_it_starts() {
            let mut rt = window();
            type_words(&mut rt, "Fix it");
            quick_click(&mut rt, "send");
            // The core says the agent works as soon as it takes the message.
            busy(&mut rt);
            quick_click(&mut rt, "stop");
            assert!(sent(&rt, "session.interrupt").is_empty());
            wait_out(&mut rt);
            quick_click(&mut rt, "stop");
            assert_eq!(sent(&rt, "session.interrupt").len(), 1);
        }

        #[test]
        fn escape_twice_stops_the_agent_right_after_a_send_click() {
            let mut rt = window();
            busy(&mut rt);
            type_words(&mut rt, "and the tests");
            quick_click(&mut rt, "follow-up");
            for _ in 0..2 {
                rt.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
                rt.frame(FRAME);
            }
            assert_eq!(sent(&rt, "session.interrupt").len(), 1);
        }
    }

    #[test]
    fn a_click_on_send_sends_the_word_being_composed() {
        use crate::keyboard::tests::{click, sent, settle, type_words, window};
        let mut rt = window();
        type_words(&mut rt, "hello ");
        rt.ime(rune::Ime::Preedit("にほん".into(), None, Vec::new()));
        settle(&mut rt);
        click(&mut rt, "send");
        let sends = sent(&rt, "session.send");
        assert_eq!(sends.len(), 1);
        assert_eq!(sends[0]["text"], "hello にほん");
    }
}
