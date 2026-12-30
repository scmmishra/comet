use crate::answers::Answers;
use crate::file_search::FileSearch;
use crate::images::Attached;
use crate::keyboard::COMPOSER;
use crate::motion;
use crate::protocol::{ClientMessage, ImageAttachment, Question, QueuedMessage, Skill};
use crate::questions::{self, Advance, QuestionDraft};
use crate::triggers::{self, Trigger, TriggerKind};
use crate::shell::{Comet, CoreState};
use crate::theme;
use crate::thread_view::COLUMN;
use rune::{El, Key, KeyEvent, TextEdit, auto_grow, col, el, icon, memo, row, text, text_input};
use rune_kit::{ButtonVariant, ControlSize, IconButton, IconButtonVariant, Keybind, Kit, Placement, popover};
use std::collections::HashSet;
use rune_theme_opencode::icons as ic;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::Instant;

const CARD_RADIUS: f32 = 12.0;
const STOP_AGAIN: std::time::Duration = std::time::Duration::from_millis(1500);
const STOP_AGAIN_WORDS: &str = "Esc again to stop";
const ESC_AGAIN: &str = "Esc again";
const ROUND: f32 = 32.0;
const ROUND_ICON: f32 = 16.0;
const DRAIN: f32 = 2.0;
const DRAIN_LENGTH: f32 = std::f32::consts::PI * (ROUND - DRAIN);
/// How long an answered question stays while its panel folds away.
const QUESTION_LEAVES: f64 = 0.4;
const QUESTION_SLIDE: f32 = 16.0;
pub const NOT_CONNECTED: &str = "Not connected to the core yet.";
const DRAFT_KEPT: &str = "Your draft is saved and will stay here until Comet reconnects.";
const STOP_AFTER_SEND: f64 = 0.4;
const PLACEHOLDER: &str = "Ask anything, @ to add files, / for commands";
const ANSWER_PLACEHOLDER: &str = "Type your own answer, or leave this blank to use the selected option";
const NUMBERED_OPTIONS: usize = 9;
const QUEUE_SHOWN: usize = 3;
const QUEUED_LINES: usize = 4;
const QUEUE_FADE: f32 = 16.0;
/// The key of what holds the draft, and the space above its first line.
pub const DRAFT: &str = "composer-draft";
pub const DRAFT_TOP: f32 = 14.0;
const OPTIONS_FADE: f32 = 16.0;
const THUMB: f32 = 56.0;
const REMOTE_DROP: &str = "Only images can be dropped when connected to a remote core.";
const LIST_MAX: f32 = 280.0;
const SAVE_DELAY: std::time::Duration = std::time::Duration::from_millis(400);
const DRAFTS_FILE: &str = "drafts.json";
const CLOSED_DRAFTS: usize = 10;

const COMET_COMMANDS: [(&str, &str); 2] = [("model", "Switch the model for this tab"), ("clear", "Start over with an empty thread")];

#[derive(Clone, Debug, PartialEq)]
enum Suggestion {
    File(String),
    Comet(&'static str, &'static str),
    Skill(Skill),
}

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

/// The first Esc of the two that stop the agent.
struct Armed {
    tab: String,
    at: Instant,
    drain: rune::Tween<f32>,
}

/// The question the panel shows, kept until the panel has folded away.
struct Asked {
    tab: String,
    request: String,
    questions: Vec<Question>,
    gone_at: Option<f64>,
}

#[derive(Default)]
pub struct Drafts {
    file: Option<std::path::PathBuf>,
    by_tab: HashMap<String, TextEdit>,
    kept: Vec<String>,
    armed: Option<Armed>,
    returned: Option<(String, motion::Moment)>,
    send_clicked_at: Option<f64>,
    questions: HashMap<String, QuestionDraft>,
    asked: Option<Asked>,
    pub answers: Answers,
    /// The questions the user folded or opened. The rest go by the room there is.
    folded: HashMap<String, bool>,
    all_queued: HashSet<String>,
    open_queued: Option<String>,
    edited_at: Option<Instant>,
    active: usize,
    listed: Option<(String, usize, String)>,
    dismissed: Option<(String, TriggerKind, usize)>,
    files: FileSearch,
    pick_waiting: Option<(String, usize, String)>,
    waited: bool,
    commands_of: Option<String>,
    images: HashMap<String, Vec<Attached>>,
    pub terminal_outputs: crate::context_chips::TerminalOutputs,
    pub recalled: Option<crate::prompt_history::Recalled>,
}

impl Drafts {
    pub fn load() -> Drafts {
        Drafts::load_from(crate::instance::home().join(DRAFTS_FILE))
    }

    fn load_from(file: std::path::PathBuf) -> Drafts {
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        let saved: Vec<(String, String)> =
            serde_json::from_str(&text).or_else(|_| serde_json::from_str::<HashMap<_, _>>(&text).map(Vec::from_iter)).unwrap_or_default();
        let kept = saved.iter().map(|(tab, _)| tab.clone()).collect();
        Drafts { by_tab: saved.into_iter().map(|(tab, text)| (tab, TextEdit::new(text))).collect(), kept, file: Some(file), ..Drafts::default() }
    }

    /// Lights the composer up, since a message came back to it.
    pub fn returns(&mut self, tab: &str) {
        self.returned = Some((tab.to_owned(), motion::Moment::now()));
    }

    fn armed_in(&self, tab: &str) -> Option<&Armed> {
        self.armed.as_ref().filter(|armed| armed.tab == tab && armed.at.elapsed() < STOP_AGAIN)
    }

    pub fn fail_file_search(&mut self, req_id: &str, reason: &str) -> bool {
        let failed = self.files.fail(req_id, reason);
        if failed {
            self.pick_waiting = None;
        }
        failed
    }

    pub fn forget_file_search(&mut self) {
        self.files.forget_unanswered();
        self.pick_waiting = None;
    }

    fn save(&self, open: &[String]) {
        let Some(path) = &self.file else { return };
        let written = |tab: &&String| !self.text(tab).is_empty();
        let closed: Vec<&String> = self.kept.iter().filter(|tab| !open.contains(tab)).filter(written).collect();
        let tabs = closed[closed.len().saturating_sub(CLOSED_DRAFTS)..].iter().copied().chain(open.iter().filter(written));
        let drafts: Vec<(&str, &str)> = tabs.map(|tab| (tab.as_str(), self.text(tab))).collect();
        crate::instance::write(path, &drafts);
    }

    pub fn tab_closed(&mut self, tab: &str) {
        self.kept.retain(|kept| kept != tab);
        self.kept.push(tab.to_owned());
        self.edited_at = Some(Instant::now());
    }

    pub fn edit(&mut self, tab: &str) -> &mut TextEdit {
        self.edited_at = Some(Instant::now());
        self.by_tab.entry(tab.to_owned()).or_insert_with(|| TextEdit::new(""))
    }

    pub fn message(&self, tab: &str) -> Option<&TextEdit> {
        self.by_tab.get(tab)
    }

    pub fn text(&self, tab: &str) -> &str {
        self.message(tab).map_or("", |e| e.text.as_str())
    }

    pub fn put_before(&mut self, tab: &str, words: &str, images: &[ImageAttachment]) {
        self.images.entry(tab.to_owned()).or_default().splice(0..0, images.iter().cloned().map(Attached::from));
        self.join(tab, words, |edit| {
            let (anchor, focus, typed) = (edit.anchor, edit.focus, edit.text.len());
            edit.set_caret(0);
            edit.insert(&format!("{words}\n\n"));
            let added = edit.text.len() - typed;
            edit.set_selection(anchor + added, focus + added);
        });
    }

    pub fn put_after(&mut self, tab: &str, words: &str, images: &[ImageAttachment]) {
        self.images.entry(tab.to_owned()).or_default().extend(images.iter().cloned().map(Attached::from));
        self.join(tab, words, |edit| {
            edit.set_caret(edit.text.len());
            edit.insert(&format!("\n\n{words}"));
        });
    }

    pub fn forget_list(&mut self) {
        self.listed = None;
        self.dismissed = None;
        self.pick_waiting = None;
    }

    /// The answers so far, with the one in the text box.
    fn question(&self, request: &str, questions: &[Question]) -> QuestionDraft {
        let mut draft = self.questions.get(request).cloned().unwrap_or_default();
        if let Some(q) = questions.get(draft.index).filter(|_| self.answers.in_field(request)) {
            draft.custom.insert(q.key().to_owned(), self.answers.typed(request).to_owned());
        }
        draft
    }

    fn keep_typed(&mut self, request: &str, questions: &[Question]) {
        let draft = self.question(request, questions);
        self.questions.insert(request.to_owned(), draft);
    }

    fn show_typed(&mut self, request: &str, questions: &[Question]) {
        let draft = self.questions.entry(request.to_owned()).or_default();
        let Some(q) = questions.get(draft.index) else { return };
        self.answers.show(request, draft.custom.get(q.key()).map_or("", String::as_str));
        if self.answers.in_field(request) {
            draft.custom.remove(q.key());
        }
        self.forget_list();
    }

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

    pub fn has_content(&self, tab: &str) -> bool {
        !self.text(tab).trim().is_empty() || !self.attached(tab).is_empty() || !self.terminal_outputs.of(tab).is_empty()
    }
}

impl Comet {
    /// Whether the tab holds something the next message takes: words, images, terminal output or comments.
    pub fn has_draft(&self, tab: &str) -> bool {
        self.drafts.has_content(tab) || self.comment_count(tab) > 0
    }

    fn follow_up(&self, alternate: bool) -> FollowUp {
        let chosen = FollowUp::from_setting(self.account.settings.as_ref().map_or("steer", |s| s.threads.follow_up.as_str()));
        if alternate { chosen.other() } else { chosen }
    }

    pub fn busy(&self, tab: &str) -> bool {
        self.threads.get(tab).is_some_and(|t| t.busy)
    }

    pub fn can_stop(&self, tab: &str) -> bool {
        self.threads.get(tab).is_some_and(|t| t.can_stop())
    }

    pub fn what_stops(&self, tab: &str) -> &str {
        if self.busy(tab) { self.agent_name(self.tab_agent(tab)) } else { "the subagents" }
    }

    fn question(&self, tab: &str) -> Option<(String, Vec<Question>)> {
        self.threads.get(tab)?.pending_question().map(|(id, qs)| (id.to_owned(), qs.to_vec()))
    }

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

    fn back_question(&mut self, request: &str, questions: &[Question]) {
        self.drafts.keep_typed(request, questions);
        questions::back(self.drafts.questions.entry(request.to_owned()).or_default());
        self.drafts.show_typed(request, questions);
    }

    fn pick(&mut self, tab: &str, request: &str, label: &str) {
        let Some((_, questions)) = self.question(tab) else { return };
        self.drafts.keep_typed(request, &questions);
        let draft = self.drafts.questions.entry(request.to_owned()).or_default();
        let Some(q) = questions.get(draft.index) else { return };
        questions::pick(q, draft, label);
        self.drafts.answers.clear(request);
        if !q.multi_select {
            self.advance_question(tab, request, &questions);
        }
    }

    pub fn is_folded(&self, tab: &str, request: &str) -> bool {
        self.drafts.folded.get(request).copied().unwrap_or_else(|| self.is_crowded(tab))
    }

    /// The key of the options in view. Each question of a request has its own, so one can slide in as the last leaves.
    pub fn options_key(&self, request: &str) -> String {
        format!("question-body-{}", self.drafts.questions.get(request).map_or(0, |draft| draft.index))
    }

    /// The number that picks the option at `index`. The panel shows it, and the keyboard asks for it.
    fn option_number(&self, tab: &str, request: &str, index: usize) -> Option<String> {
        let open = !self.is_folded(tab, request) && !self.drafts.answers.sent(request);
        (open && index < NUMBERED_OPTIONS).then(|| (index + 1).to_string())
    }

    pub fn pick_number(&mut self, number: &str, tx: &mut rune::Tx) -> bool {
        let Some(tab) = self.workspace.active.clone() else { return false };
        let Some((request, questions)) = self.question(&tab) else { return false };
        let Some(current) = questions.get(self.drafts.questions.get(&request).map_or(0, |draft| draft.index)) else { return false };
        let Some(at) = (0..current.options.len()).find(|&i| self.option_number(&tab, &request, i).as_deref() == Some(number)) else { return false };
        if current.multi_select {
            tx.scroll_into_view_in(self.options_key(&request), format!("option-{at}"));
        }
        self.pick(&tab, &request, &current.options[at].label);
        true
    }

    fn submit(&mut self, alternate: bool) {
        let Some(tab) = self.workspace.active.clone() else { return };
        if let Some((request, questions)) = self.question(&tab).filter(|(request, _)| self.drafts.answers.in_field(request)) {
            return self.advance_question(&tab, &request, &questions);
        }
        if self.worktrees.making(&tab) {
            return;
        }
        let text = self.drafts.text(&tab).trim().to_owned();
        if let Err(reason) = crate::attachments::check_total(self.drafts.attached(&tab).iter().map(|a| &a.image)) {
            return self.toasts.show(reason, true);
        }
        // Starting still sends: the message waits in the queue for the first connection.
        if matches!(self.status, CoreState::Reconnecting { .. } | CoreState::Incompatible(_) | CoreState::Failed(_) | CoreState::Stopped) {
            if !text.is_empty() || !self.drafts.attached(&tab).is_empty() {
                self.toasts.error(NOT_CONNECTED.into(), Some(DRAFT_KEPT.into()));
            }
            return;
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

    pub fn send_typed(&mut self, tab: &str, text: String, images: Vec<ImageAttachment>, alternate: bool) {
        if !text.is_empty() && self.workspace.tab(tab).is_some_and(crate::workspace::is_untitled) {
            self.edit(|w| w.name_tab(tab, &text));
        }
        self.send_message(tab, text, images, alternate);
    }

    pub fn send_message(&mut self, tab: &str, text: String, images: Vec<ImageAttachment>, alternate: bool) {
        let follow_up = self.busy(tab).then(|| self.follow_up(alternate).name().to_owned());
        let new_worktree = self.worktrees.take_new(tab);
        self.tell(ClientMessage::SessionSend { tab_id: tab.to_owned(), text, images, follow_up, new_worktree, client_id: None });
    }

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
        if others.is_empty() {
            return;
        }
        if self.is_same_user_local() {
            self.insert_paths(&others);
        } else {
            self.toasts.show(REMOTE_DROP, false);
        }
    }

    fn insert_paths(&mut self, paths: &[&std::path::PathBuf]) {
        let Some((tab, project)) = self.workspace.active_tab().map(|t| (t.id.clone(), t.project.clone())) else { return };
        let written = paths.iter().map(|path| match path.strip_prefix(&project) {
            Ok(inside) if !inside.as_os_str().is_empty() => triggers::mention(&inside.to_string_lossy()),
            _ => triggers::quoted(&path.to_string_lossy()),
        });
        let words = written.collect::<Vec<_>>().join(" ");
        let edit = self.field_mut(&tab);
        if !edit.focused {
            edit.set_caret(edit.range().1);
        }
        let start = edit.range().0;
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

    fn refuses_images(&mut self) -> bool {
        let refuses = self.workspace.active.as_deref().is_some_and(|tab| self.answering(tab).is_some());
        if refuses {
            self.toasts.show("An answer takes text only. Add images to a message.", true);
        }
        refuses
    }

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

    fn trigger(&self, tab: &str) -> Option<Trigger> {
        let found = self.trigger_at_caret(tab).filter(|_| self.field(tab).is_some_and(|e| e.focused))?;
        (self.drafts.dismissed.as_ref() != Some(&(tab.to_owned(), found.kind, found.start))).then_some(found)
    }

    fn trigger_at_caret(&self, tab: &str) -> Option<Trigger> {
        let edit = self.field(tab)?;
        triggers::trigger_at(&edit.text, edit.range().1).filter(|t| t.kind == TriggerKind::File || self.answering(tab).is_none())
    }

    fn dismiss_list(&mut self, tab: &str) {
        self.drafts.dismissed = self.trigger(tab).map(|t| (tab.to_owned(), t.kind, t.start));
    }

    fn suggestions(&self, tab: &str) -> Vec<Suggestion> {
        let Some(trigger) = self.trigger(tab) else { return Vec::new() };
        let Some(info) = self.workspace.tab(tab) else { return Vec::new() };
        match trigger.kind {
            TriggerKind::File => {
                let waiting = self.drafts.files.answers_in(&info.project, &trigger.query).is_some();
                if !waiting && !self.drafts.files.answered(&info.project, &trigger.query) {
                    return Vec::new();
                }
                let last = self.drafts.files.last(&info.project).iter();
                last.filter(|path| !waiting || triggers::matches_path(path, &trigger.query)).cloned().map(Suggestion::File).collect()
            }
            TriggerKind::Command => {
                let slash = self.account.can(&info.agent, "slash-commands");
                let skills = self.projects.get(&info.project).and_then(|p| p.skills_of(&info.agent)).filter(|_| slash).unwrap_or(&[]);
                let comet = COMET_COMMANDS.iter().filter(|_| trigger.starts_message()).map(|(n, d)| Suggestion::Comet(n, d));
                let all: Vec<Suggestion> = comet.chain(skills.iter().cloned().map(Suggestion::Skill)).collect();
                triggers::match_commands(&all, &trigger.query, suggestion_name, suggestion_description).into_iter().cloned().collect()
            }
        }
    }

    fn pick_suggestion(&mut self, tab: &str, index: usize) {
        let (Some(trigger), Some(picked)) = (self.trigger(tab), self.suggestions(tab).into_iter().nth(index)) else { return };
        let inserted = match picked {
            Suggestion::File(path) => triggers::mention(&path),
            Suggestion::Skill(skill) => format!("/{}", skill.name),
            Suggestion::Comet(name, _) => {
                let edit = self.drafts.edit(tab);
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

    fn files_in(&self, tab: &str) -> Option<std::time::Duration> {
        let trigger = self.trigger(tab).filter(|t| t.kind == TriggerKind::File && self.status == CoreState::Ready)?;
        self.drafts.files.answers_in(&self.workspace.tab(tab)?.project, &trigger.query)
    }

    fn file_search_failed(&self, tab: &str) -> Option<&str> {
        let trigger = self.trigger(tab).filter(|t| t.kind == TriggerKind::File)?;
        self.drafts.files.failed(&self.workspace.tab(tab)?.project, &trigger.query)
    }

    fn listing(&self, tab: &str) -> Option<(String, usize, String)> {
        self.trigger(tab).map(|t| (tab.to_owned(), t.start, t.query))
    }

    fn chosen_row(&self, tab: &str) -> Option<usize> {
        (self.drafts.listed.is_some() && self.drafts.listed == self.listing(tab)).then_some(self.drafts.active)
    }

    fn active_row(&self, tab: &str) -> usize {
        self.chosen_row(tab).unwrap_or(0)
    }

    fn list_key(&mut self, tab: &str, key: &Key) -> bool {
        let count = self.suggestions(tab).len();
        let chosen = self.chosen_row(tab).is_some() && count > 0;
        match key {
            Key::Enter | Key::Tab if !chosen && self.files_in(tab).is_some() => self.drafts.pick_waiting = self.listing(tab),
            Key::Escape if self.drafts.pick_waiting.take().is_some() || self.file_search_failed(tab).is_some() => self.dismiss_list(tab),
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
        if self.can_stop(tab) {
            self.tell(ClientMessage::SessionInterrupt { tab_id: tab.to_owned() });
        }
    }

    pub fn escape(&mut self, tab: &str, held: bool) -> bool {
        if !self.can_stop(tab) {
            return false;
        }
        if held {
            return true;
        }
        if self.drafts.armed_in(tab).is_some() {
            self.drafts.armed = None;
            self.interrupt(tab);
        } else {
            let drain = rune::Tween::linear(0.0, DRAIN_LENGTH, STOP_AGAIN);
            self.drafts.armed = Some(Armed { tab: tab.to_owned(), at: Instant::now(), drain });
        }
        true
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum ListAt {
    Above,
    Below,
}

pub fn composer(s: &Comet, info: &crate::protocol::TabInfo, list_at: ListAt, k: &Kit, layer: &mut Vec<El>) -> El {
    let tab = info.id.as_str();
    if let Some(list) = suggestion_list(s, tab, k) {
        let placement = if list_at == ListAt::Above { Placement::TopStart } else { Placement::BottomStart };
        layer.push(popover::anchored(k, list, "composer", placement, 8.0));
    }
    let edit = s.field(tab).cloned().unwrap_or_else(|| TextEdit::new(""));
    let question = s.question(tab);
    let answering = s.answering(tab).is_some();
    let attached = if answering { &[] } else { s.drafts.attached(tab) };
    let chips = if answering { None } else { crate::context_chips::chips(s, tab, k) };
    let empty = edit.text.trim().is_empty() && attached.is_empty() && chips.is_none();
    let field = text_input(&edit, theme::composer_text(k, s.account.text_size()))
        .key(COMPOSER)
        .label(if answering { "Your answer" } else { "Message" })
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
            // The field would take these before the window hears them.
            if s.approval_key(key, tx) {
                return true;
            }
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
            if !s.cancel_rewind(tx) {
                s.escape(&tab, tx.key_repeat());
            }
            true
        });
    let input = col().key(DRAFT).w_full().px(16.0).pt(DRAFT_TOP).child(auto_grow(field, 2, s.draft_lines(tab)));
    let answer = question.as_ref().filter(|(request, questions)| answering || s.answers_picked(request, questions)).map(|(request, questions)| answer_button(s, tab, request, questions, k));
    let send = (!answering).then(|| send_button(s, tab, empty, k));
    let attach = IconButton::new(&ic::PLUS)
        .variant(IconButtonVariant::Ghost)
        .control_size(ControlSize::Large)
        .label("Add images")
        .help("Add images")
        .on_press(|s: &mut Comet, tx: &mut rune::Tx| {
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
    let actions = row().w_full().items_center().gap(4.0).px(10.0).pb(10.0).pt(4.0).child(attach).child(row().grow(1.0)).children(send_hint(s, tab, empty, answering, k)).child(crate::model_picker::model_picker(s, info, k, layer)).children(answer).children(send);
    let thumbs = (!attached.is_empty()).then(|| row().w_full().gap(8.0).flex_wrap().px(14.0).pt(12.0).children(attached.iter().enumerate().map(|(i, image)| thumbnail(s, tab, i, image, k))));
    let border = if edit.focused { k.c.layer_03 } else { k.c.border_base };
    let returned = s.drafts.returned.as_ref().filter(|(to, at)| to == tab && at.fresh()).map(|(_, at)| {
        motion::glow(el().key(format!("returned-{}", at.id())).pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).radius(CARD_RADIUS).border(2.0, k.c.text_accent).inert())
    });
    let card = col()
        .key("composer")
        .w_full()
        .radius(CARD_RADIUS)
        .clip_rounded(CARD_RADIUS)
        .fill(k.c.layer_01)
        // An outline that takes no room, as a border in Rune does.
        .border(1.0, border)
        .child(crate::approvals::dock(s, info, k, layer))
        .child(crate::rewind::dock(s, tab, k))
        .child(question_dock(s, tab, k))
        .children(thumbs)
        .children(chips)
        .child(input)
        .child(actions)
        .children(returned)
        .on_drop_files(|s: &mut Comet, paths: &[std::path::PathBuf], _| s.add_files(paths));
    col().w_full().shrink().min_h(0.0).children(queue_view(s, tab, k)).children(crate::branch_notice::notice(s, info, k)).child(card)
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
            crate::format::one_line(&skill.description),
        ),
    }
}

fn suggestion_list(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let list = |key: &str| col().key(key.to_owned()).w(COLUMN).radius(10.0).fill(k.c.layer_01).border(1.0, k.c.border_base).padding(1.0);
    if let Some(reason) = s.file_search_failed(tab) {
        let words = text(reason.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_faint).wrap_anywhere().grow(1.0).shrink().min_w(0.0);
        return Some(list("suggestions-failed").role("status").child(row().w_full().items_center().px(16.0).py(13.0).child(words)));
    }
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
    Some(
        list("suggestions")
            .max_h(LIST_MAX)
            .role("listbox")
            .active_descendant(format!("suggestion-{active}"))
            .scroll(rune::ScrollSpec { stick_bottom: false })
            .child(col().w_full().padding(6.0).children(items)),
    )
}

pub fn poll(s: &mut Comet, tx: &mut rune::Tx) -> bool {
    if let Some(wait) = sync(s) {
        tx.wake_after(wait);
    }
    let waits = s.workspace.active.clone().is_some_and(|tab| s.files_in(&tab).is_some());
    let files_came = std::mem::replace(&mut s.drafts.waited, waits) && !waits;
    files_came | armed_poll(s, tx) | asked_poll(s, tx)
}

fn armed_poll(s: &mut Comet, tx: &mut rune::Tx) -> bool {
    let Some(armed) = &s.drafts.armed else { return false };
    let left = STOP_AGAIN.saturating_sub(armed.at.elapsed());
    if !left.is_zero() && s.can_stop(&armed.tab) {
        tx.wake_after(left);
        return false;
    }
    s.drafts.armed = None;
    tx.animated();
    true
}

fn asked_poll(s: &mut Comet, tx: &mut rune::Tx) -> bool {
    let Some(tab) = s.workspace.active.clone() else { return s.drafts.asked.take().is_some() };
    if let Some((request, questions)) = s.threads.get(&tab).and_then(|t| t.pending_question()) {
        if !s.drafts.asked.as_ref().is_some_and(|a| a.tab == tab && a.request == request) {
            s.drafts.asked = Some(Asked { tab, request: request.to_owned(), questions: questions.to_vec(), gone_at: None });
        }
        return false;
    }
    let Some(asked) = s.drafts.asked.as_mut().filter(|a| a.tab == tab) else {
        s.drafts.asked = None;
        return false;
    };
    let gone_at = *asked.gone_at.get_or_insert(tx.clock() + QUESTION_LEAVES);
    if tx.clock() < gone_at {
        tx.follow_edge();
        tx.wake_at(gone_at);
        return false;
    }
    s.drafts.asked = None;
    true
}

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
        && s.status == CoreState::Ready
        && s.drafts.files.unasked(&tab_project, &trigger.query)
    {
        let req_id = s.next_req_id();
        let search = s.drafts.files.ask(&tab_project, &trigger.query, req_id);
        s.tell(search);
    }
    let commands_of = trigger.filter(|t| t.kind == TriggerKind::Command).map(|_| tab_project);
    if s.drafts.commands_of != commands_of {
        s.drafts.commands_of = commands_of;
        if let Some(project) = s.drafts.commands_of.clone() {
            s.tell(ClientMessage::ProjectGet { project, part: "skills".into() });
        }
    }
    if s.drafts.pick_waiting.is_some() && s.drafts.pick_waiting != s.listing(&tab_id) {
        s.drafts.pick_waiting = None;
    }
    let files = s.files_in(&tab_id);
    files.into_iter().chain(save_due(s)).min()
}

fn save_due(s: &mut Comet) -> Option<std::time::Duration> {
    let at = s.drafts.edited_at?;
    if at.elapsed() < SAVE_DELAY {
        return Some(SAVE_DELAY - at.elapsed());
    }
    s.save_drafts();
    None
}

pub fn quitting(s: &mut Comet) {
    if s.drafts.edited_at.is_some() {
        s.save_drafts();
    }
}

impl Comet {
    fn save_drafts(&mut self) {
        if !self.workspace.restored() {
            return;
        }
        let open: Vec<String> = self.workspace.tabs.iter().map(|t| t.id.clone()).collect();
        self.drafts.save(&open);
        self.drafts.edited_at = None;
    }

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

    #[cfg(test)]
    pub fn found_files(&mut self, project: String, query: String, paths: Vec<String>) {
        self.found_files_req(project, query, paths, None);
    }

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

fn answer_button(s: &Comet, tab: &str, request: &str, questions: &[Question], k: &Kit) -> El {
    let draft = s.drafts.question(request, questions);
    let answered = questions.get(draft.index).is_some_and(|q| questions::answer_of(q, &draft).is_some());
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

fn question_dock(s: &Comet, tab: &str, k: &Kit) -> El {
    let waits = s.threads.get(tab).and_then(|t| t.pending_question());
    let leaving = s.drafts.asked.as_ref().filter(|a| a.tab == tab).map(|a| (a.request.as_str(), a.questions.as_slice()));
    let panel = waits.or(leaving).map(|(request, questions)| {
        let panel = question_panel(s, tab, request, questions, k);
        if waits.is_some() { panel } else { panel.inert() }
    });
    col().key("question-dock").w_full().animated_height_auto(waits.is_some(), crate::approvals::TRAVEL).children(panel)
}

fn question_panel(s: &Comet, tab: &str, request: &str, questions: &[Question], k: &Kit) -> El {
    let draft = s.drafts.question(request, questions);
    let Some(current) = questions.get(draft.index) else { return el() };
    let folded = s.is_folded(tab, request);
    let fold = {
        let request = request.to_owned();
        move |s: &mut Comet, tx: &mut rune::Tx| {
            tx.motion(crate::approvals::TRAVEL);
            tx.follow_edge();
            s.drafts.folded.insert(request.clone(), !folded);
        }
    };
    let dismiss = {
        let (tab, request) = (tab.to_owned(), request.to_owned());
        move |s: &mut Comet| s.tell(ClientMessage::QuestionAnswer { tab_id: tab.clone(), request_id: request.clone(), answers: None })
    };
    let small = |words: String, color| text(words).font(crate::theme::text(12.0)).color(color);
    let asker = s.threads.get(tab).and_then(|t| t.asker(request)).and_then(|task| Some((task.agent.as_deref()?, crate::subagents::place(task))));
    let back = (draft.index > 0 && !s.drafts.answers.sent(request)).then(|| {
        let (request, questions) = (request.to_owned(), questions.to_vec());
        let button = IconButton::new(&ic::CHEVRON_LEFT)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("Previous question")
            .on_press(move |s: &mut Comet| s.back_question(&request, &questions))
            .build(k)
            .key("question-back");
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
                .focusable(true)
                .expanded(!folded)
                .on_press(fold.clone())
                .children(asker.as_ref().map(|(agent, _)| crate::agents::mark(agent, crate::icons::SIZE, k).label(s.agent_name(agent).to_owned())))
                .child(small(current.header.clone(), k.c.text_faint))
                .children(folded.then(|| small(crate::format::one_line(&current.question), k.c.text_muted).truncate())),
        )
        .children(back)
        .children((questions.len() > 1).then(|| small(format!("{}/{}", draft.index + 1, questions.len()), k.c.text_faint)))
        // The row beside it is what the keyboard and a screen reader get.
        .child(el().key("question-chevron").on_press(fold).focusable(false).a11y_hidden().child(crate::icons::chevron(k, !folded)))
        .child(IconButton::new(&ic::XMARK_SMALL).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Small).label("Dismiss question without answering").on_press(dismiss).build(k));
    let body = {
        let options = current.options.iter().enumerate().map(|(i, option)| {
            let picked = questions::is_picked(current, &draft, &option.label);
            let keys = s.option_number(tab, request, i).and_then(|number| s.answer_keys(number));
            let (tab, request, label) = (tab.to_owned(), request.to_owned(), option.label.clone());
            row()
                .key(format!("option-{i}"))
                .w_full()
                .items_start()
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
                        .child(text(option.label.clone()).font(crate::theme::medium(13.0)).color(if picked { k.c.text_base } else { k.c.text_muted }).wrap_anywhere())
                        .children(option.description.clone().map(|d| small(d, k.c.text_faint).wrap_anywhere())),
                )
                .children(keys.map(|keys| Keybind::new(&keys).build(k).mt(3.0)))
        });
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
                .focusable(true)
                .focus_fill(k.c.hover)
                .on_press(move |s: &mut Comet, tx: &mut rune::Tx| {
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
        let from = if draft.turned_back { -QUESTION_SLIDE } else { QUESTION_SLIDE };
        let slides = rune::Transition::offset(from, 0.0).combined(rune::Transition::opacity());
        let body = col()
            .key(s.options_key(request))
            .transition(rune::Transition::asymmetric(slides, rune::Transition::none()))
            .w_full()
            .mx(-6.0)
            .max_h(s.options_room(tab))
            .scroll(rune::ScrollSpec { stick_bottom: false })
            .scroll_edge_fade(OPTIONS_FADE)
            .children(asker.map(|(agent, task)| small(format!("{} · {task}", s.agent_name(agent)), k.c.text_muted).key("question-task").truncate().px(6.0).pt(4.0)))
            .child(col().w_full().px(6.0).pt(6.0).child(question_md))
            .child(col().w_full().mt(6.0).children(options).children(own));
        let fold = col().key("question-fold-body").w_full().animated_height_auto(!folded, crate::approvals::TRAVEL).child(body);
        if folded { fold.inert() } else { fold }
    };
    // The bottom border takes a point of room in CSS, which Rune's does not.
    crate::keyboard::returning(col()).key("question").w_full().px(16.0).pt(10.0).pb(9.0).border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base).child(head).child(body)
}

fn option_mark(checked: bool, multiple: bool, k: &Kit) -> El {
    let shape = || el().size(16.0, 16.0).radius(if multiple { 4.0 } else { 8.0 });
    let inside = || if multiple { icon(&ic::CHECK, crate::icons::SIZE).color(k.c.layer_01) } else { el().size(6.0, 6.0).radius(3.0).fill(k.c.layer_01) };
    let picked = checked.then(|| motion::appear(shape().key("picked").absolute(0.0, 0.0).center().fill(k.c.text_base).child(inside())));
    shape().border(1.0, k.c.text_faint).children(picked)
}

fn queue_view(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let thread = s.threads.get(tab)?;
    if thread.queue.is_empty() {
        return None;
    }
    let all = s.drafts.all_queued.contains(tab);
    let shown = if all { thread.queue.len() } else { QUEUE_SHOWN.min(thread.queue.len()) };
    let small = |words: &str| text(words.to_owned()).font(crate::theme::text(12.0)).color(k.c.text_faint);
    let Some(room) = s.queue_room(tab) else {
        return Some(small(&format!("{} queued", thread.queue.len())).key("queue-count").mb(8.0));
    };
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
        text(words).font(crate::theme::text(12.0)).color(k.c.text_faint).key("queue-more").role("button").on_press(move |s: &mut Comet| {
            if !s.drafts.all_queued.remove(&tab) {
                s.drafts.all_queued.insert(tab.clone());
            }
        })
    });
    let list = col()
        .key("queue-list")
        .w_full()
        .shrink()
        .min_h(0.0)
        .max_h(room)
        .scroll(rune::ScrollSpec { stick_bottom: false })
        .scroll_edge_fade(QUEUE_FADE)
        .child(col().w_full().items_end().gap(6.0).children(messages));
    Some(col().key("queue").w_full().shrink().min_h(0.0).items_end().gap(6.0).mb(8.0).children(held).child(list).children(more))
}

/// A queued message's text with each run of blank lines cut to one, so its few lines show words.
fn preview(text: &str) -> String {
    let mut lines: Vec<&str> = Vec::new();
    for line in text.lines() {
        if !line.trim().is_empty() || lines.last().is_some_and(|last| !last.trim().is_empty()) {
            lines.push(line);
        }
    }
    lines.join("\n")
}

fn queued_text(s: &Comet, message: &QueuedMessage, k: &Kit) -> El {
    let open = s.drafts.open_queued.as_ref() == Some(&message.id);
    let words = text(if open { message.text.clone() } else { preview(&message.text) }).wrap_anywhere().font(theme::composer_text(k, s.account.text_size())).color(k.c.text_muted);
    let id = message.id.clone();
    let toggle = move |s: &mut Comet| s.drafts.open_queued = (!open).then(|| id.clone());
    crate::ui::folded(words, QUEUED_LINES, open, &format!("queued-more-{}", message.id), toggle, k).key(format!("queued-text-{}", message.id)).shrink()
}

/// Names the flight of a queued message to its place in the thread.
pub fn queued_flight(id: &str) -> String {
    format!("queued-{id}")
}

fn queued(s: &Comet, tab: &str, message: &QueuedMessage, k: &Kit) -> El {
    let ids = || (tab.to_owned(), message.id.clone());
    let bubble = el()
        .max_w(COLUMN * 0.8)
        .min_w(0.0)
        .radius(10.0)
        .border(1.0, k.c.text_faint.alpha(0.4))
        .border_dash(4.0, 3.0)
        .matched(queued_flight(&message.id))
        // 12 by 8 inside the border, which takes room in CSS and none in Rune.
        .px(13.0)
        .py(9.0)
        .child(
            col()
                .shrink()
                .min_w(0.0)
                .gap(6.5)
                .children((!message.images.is_empty()).then(|| row().gap(3.25).flex_wrap().children(message.images.iter().enumerate().map(|(index, image)| queued_image(s, tab, &message.id, index, image, k)))))
                .children((!message.text.is_empty()).then(|| queued_text(s, message, k))),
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
        // A task's answer shows only its short line, so editing it would drop the report.
        .children((!message.task).then(|| {
            IconButton::new(&ic::EDIT)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label("Edit queued message")
                .help("Edit in the composer")
                .on_press(move |s: &mut Comet| s.edit_queued(&edit_tab, &edit_id, &message_for_edit))
                .build(k)
                .key("edit-queued")
        }))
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
    fn edit_queued(&mut self, tab: &str, id: &str, message: &QueuedMessage) {
        self.tell(ClientMessage::QueueRemove { tab_id: tab.to_owned(), id: id.to_owned() });
        self.drafts.put_after(tab, &message.text, &message.images);
        self.type_message(tab);
    }

    fn answers_picked(&self, request: &str, questions: &[Question]) -> bool {
        let Some(draft) = self.drafts.questions.get(request).filter(|_| !self.drafts.answers.sent(request)) else { return false };
        questions.get(draft.index).is_some_and(|q| questions::answer_of(q, draft).is_some())
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Round {
    Stop,
    Send,
    FollowUp(FollowUp),
}

impl Round {
    const ALL: [Round; 4] = [Round::Stop, Round::Send, Round::FollowUp(FollowUp::Steer), Round::FollowUp(FollowUp::Queue)];

    fn icon(self) -> &'static rune::Icon {
        match self {
            Round::Stop => &ic::STOP,
            Round::Send => &ic::ARROW_UP,
            Round::FollowUp(follow) => follow.icon(),
        }
    }
}

/// ⌘ held for a moment shows what a press with it does.
fn alternate_shown(s: &Comet) -> bool {
    s.tab_numbers.shown()
}

fn send_button(s: &Comet, tab: &str, empty: bool, k: &Kit) -> El {
    let send = |s: &mut Comet, tx: &mut rune::Tx| {
        s.drafts.send_clicked_at = Some(tx.clock());
        let alternate = s.cmd_held();
        s.submit(alternate);
        tx.focus(COMPOSER, false);
    };
    let round = if empty && s.can_stop(tab) {
        Round::Stop
    } else if s.busy(tab) {
        Round::FollowUp(s.follow_up(alternate_shown(s)))
    } else {
        Round::Send
    };
    let button = IconButton::from_el_with(move |ink| {
        let faces = Round::ALL.map(|of| motion::face(icon(of.icon(), ROUND_ICON).color(ink).absolute(0.0, 0.0), of == round));
        el().size(ROUND_ICON, ROUND_ICON).children(faces)
    });
    let button = match round {
        Round::Stop => stops(button, tab),
        Round::Send => button.variant(IconButtonVariant::Submit).label("Send").help("Send ↵").disabled(empty).on_press(send),
        Round::FollowUp(follow) => {
            let usual = s.follow_up(false);
            button.variant(IconButtonVariant::Submit).label(follow.label()).help(format!("Click to {}, ⌘-click or ⌘Enter to {}", usual.name(), usual.other().name())).on_press(send)
        }
    };
    let button = round_button(button, k).key("send");
    if round == Round::Stop { drained(s, tab, button, k) } else { button }
}

fn round_button(button: IconButton, k: &Kit) -> El {
    button.control_size(ControlSize::Large).build(k).size(ROUND, ROUND).radius(ROUND / 2.0).preserve_focus_on_press(true)
}

fn stops(button: IconButton, tab: &str) -> IconButton {
    let tab = tab.to_owned();
    button.variant(IconButtonVariant::Contrast).label("Stop").help("Stop. Pressing Esc twice does it too.").on_press(move |s: &mut Comet, tx: &mut rune::Tx| {
        if !s.drafts.send_clicked_at.is_some_and(|at| tx.clock() - at < STOP_AFTER_SEND) {
            s.interrupt(&tab);
        }
        tx.focus(COMPOSER, false);
    })
}

/// A Stop button, in a ring that shows how long a second Esc stops the agent.
fn drained(s: &Comet, tab: &str, stop: El, k: &Kit) -> El {
    let drain = s.drafts.armed_in(tab).map(|armed| {
        el().key("stop-drain").absolute(0.0, 0.0).size(ROUND, ROUND).radius(ROUND / 2.0).inert().border(DRAIN, k.c.warning.fg).border_dash(DRAIN_LENGTH, DRAIN_LENGTH).live_dash_phase(&armed.drain)
    });
    el().size(ROUND, ROUND).child(stop).children(drain)
}

/// What the next key or press does, beside the model.
fn send_hint(s: &Comet, tab: &str, empty: bool, answering: bool, k: &Kit) -> Option<El> {
    let words = |key: &str, words: &str, color| text(words.to_owned()).key(key.to_owned()).font(theme::text(12.0)).color(color).truncate().shrink().min_w(0.0).mr(6.0);
    if s.drafts.armed_in(tab).is_some() {
        // The round button is Stop only while there is nothing to send, so the ring brings its own.
        let stop = (answering || !empty).then(|| drained(s, tab, round_button(stops(IconButton::new(&ic::STOP), tab), k).key("stop"), k));
        // Beside its own Stop button, the short words say it all, and they fit in a narrow pane.
        let shown = if stop.is_some() { ESC_AGAIN } else { STOP_AGAIN_WORDS };
        let words = words("stop-again", shown, k.c.warning.fg).label(STOP_AGAIN_WORDS).live_region(rune::LiveRegion::Polite);
        return Some(row().shrink().min_w(0.0).items_center().child(words).children(stop));
    }
    (alternate_shown(s) && s.busy(tab) && !empty && !answering).then(|| {
        let follow = s.follow_up(true);
        words("alternate", if follow == FollowUp::Steer { "Steer" } else { "Queue" }, k.c.text_muted)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::Event;
    use crate::protocol::{CoreMessage, TabInfo, ThreadEvent};

    fn comet() -> Comet {
        let mut s = Comet::default();
        s.status = CoreState::Ready;
        let tab = TabInfo { title: crate::workspace::NEW_TAB_TITLE.into(), ..TabInfo::test("t", "/code/x") };
        s.receive(Event::Message(CoreMessage::Tabs { tabs: vec![tab], active: Some("t".into()) })).unwrap();
        let _ = s.sent();
        s
    }

    fn type_text(s: &mut Comet, words: &str) {
        s.drafts.edit("t").text = words.into();
    }

    fn ask(s: &mut Comet) {
        let item: crate::protocol::ThreadItem = serde_json::from_value(serde_json::json!({
            "type": "question", "id": "q", "requestId": "r",
            "questions": [{ "header": "Tests", "question": "Which tests?", "options": [{ "label": "Unit" }, { "label": "Browser" }], "multiSelect": true }]
        })).unwrap();
        s.receive(Event::Message(CoreMessage::SessionEvent { tab_id: "t".into(), event: ThreadEvent::Item { item } })).unwrap();
    }

    fn screenshot() -> rune::ClipboardContent {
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
        let mut s = relaunched(&file, &[first, last, "open"]);
        s.close_tab(last).unwrap();
        s.close_tab(first).unwrap();
        quit(s);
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
    fn a_preview_keeps_one_of_the_blank_lines_in_a_row() {
        assert_eq!(preview("Found:\n\n \n\nThe retry.\n\n  Then this."), "Found:\n\nThe retry.\n\n  Then this.");
        assert_eq!(preview("\n\nOne line"), "One line");
    }

    #[test]
    fn editing_a_queued_message_takes_back_its_text_and_images() {
        let mut s = comet();
        let image = ImageAttachment { media_type: "image/png".into(), data: "iVBORw==".into() };
        let message = QueuedMessage { id: "m1".into(), text: "Then this".into(), images: vec![image.clone()], task: false };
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
    fn a_new_tab_saved_by_an_older_comet_still_takes_its_name_from_the_first_message() {
        let mut s = comet();
        s.edit(|w| w.change_tab("t", |t| t.title = "New session".into()));
        type_text(&mut s, "Fix the login form");
        s.submit(false);
        assert_eq!(s.workspace.tabs[0].title, "Fix the login form");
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
        s.threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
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
        s.threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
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
        s.receive(Event::Ready(crate::shell::local_core())).unwrap();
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

    fn find(s: &mut Comet, query: &str, paths: &[&str]) {
        s.found_files("/code/x".into(), query.into(), paths.iter().map(|p| p.to_string()).collect());
    }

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

    use crate::keyboard::tests::{get, press, reconnect, type_words, window};

    fn searches(rt: &rune::Runtime<Comet>) -> Vec<(String, String)> {
        let word = |m: &serde_json::Value, key: &str| m[key].as_str().unwrap().to_owned();
        crate::keyboard::tests::sent(rt, "files.search").iter().map(|m| (word(m, "query"), word(m, "reqId"))).collect()
    }

    const NO_FOLDER: &str = "Comet cannot open /Users/me/.comet/worktrees/web/add-a-server-side-check-to-the-login-form: it is not a folder.";

    fn fails(rt: &mut rune::Runtime<Comet>, req_id: &str) {
        get(rt, crate::keyboard::tests::message(serde_json::json!({ "type": "error", "message": NO_FOLDER, "reqId": req_id })));
    }

    fn says_failed(rt: &rune::Runtime<Comet>) -> bool {
        rt.elements().iter().any(|e| !e.exiting && e.text.as_deref() == Some(NO_FOLDER))
    }

    #[test]
    fn a_file_search_typed_while_the_core_is_away_is_asked_once_when_it_is_back() {
        let mut rt = window();
        get(&mut rt, Event::Reconnecting { reason: "The core stopped.".into(), attempt: 1 });
        type_words(&mut rt, "@log");
        press(&mut rt, Key::Enter);
        assert_eq!(rt.state.toasts.messages(), [NOT_CONNECTED], "Enter waits for no answer");
        assert_eq!(rt.state.drafts.text("t"), "@log");
        get(&mut rt, Event::Ready(crate::shell::local_core()));
        assert_eq!(searches(&rt).iter().map(|(query, _)| query.as_str()).collect::<Vec<_>>(), ["log"]);
    }

    #[test]
    fn a_file_search_the_lost_connection_took_is_asked_again_after_it() {
        let mut rt = window();
        type_words(&mut rt, "@log");
        assert_eq!(searches(&rt).last().unwrap().0, "log");
        reconnect(&mut rt);
        let again = searches(&rt);
        assert_eq!(again.iter().map(|(query, _)| query.as_str()).collect::<Vec<_>>(), ["log"]);
        get(&mut rt, crate::keyboard::tests::message(serde_json::json!({ "type": "files.found", "project": "/code/x", "query": "log", "paths": ["src/login.ts"], "reqId": again[0].1 })));
        reconnect(&mut rt);
        assert!(searches(&rt).is_empty(), "an answered search is not asked again");
        press(&mut rt, Key::Enter);
        assert_eq!(rt.state.drafts.text("t"), "@src/login.ts ");
    }

    #[test]
    fn a_failed_file_search_says_so_in_the_list_and_typing_asks_again() {
        let mut rt = window();
        type_words(&mut rt, "@log");
        press(&mut rt, Key::Tab);
        let asked = searches(&rt);
        fails(&mut rt, &asked.last().unwrap().1);
        assert!(says_failed(&rt));
        let [_, top, _, height] = rt.elements().into_iter().find(|e| e.text.as_deref() == Some(NO_FOLDER)).unwrap().rect;
        let ([_, list_top, _, list_height], _) = rt.presented("suggestions-failed").unwrap();
        assert!(height > 20.0 && top >= list_top && top + height <= list_top + list_height, "a long reason wraps inside the list");
        assert!(rt.state.toasts.messages().is_empty(), "the list says it, so no toast does");
        assert!(searches(&rt).is_empty(), "a failed search is not sent on every frame");
        type_words(&mut rt, "i");
        assert!(!says_failed(&rt));
        assert_eq!(searches(&rt).iter().map(|(query, _)| query.as_str()).collect::<Vec<_>>(), ["logi"]);
        press(&mut rt, Key::Backspace);
        let asked = searches(&rt);
        fails(&mut rt, &asked[0].1);
        reconnect(&mut rt);
        assert_eq!(searches(&rt).iter().map(|(query, _)| query.as_str()).collect::<Vec<_>>(), ["log"], "a new connection tries once more");
    }

    #[test]
    fn a_failed_file_search_leaves_every_key_but_escape_to_the_message() {
        let mut rt = window();
        rt.update(|s, _| s.threads.get_mut("t").busy = true);
        type_words(&mut rt, "@log");
        let asked = searches(&rt);
        fails(&mut rt, &asked.last().unwrap().1);
        for key in [Key::Up, Key::Down] {
            press(&mut rt, key);
            assert_eq!(rt.state.drafts.text("t"), "@log");
        }
        assert!(says_failed(&rt));
        press(&mut rt, Key::Escape);
        assert!(!says_failed(&rt));
        assert!(rt.state.drafts.armed.is_none(), "the Escape that closes the list is not the first of two that stop the agent");
        press(&mut rt, Key::Escape);
        assert!(rt.find("stop-again").is_some());

        for (key, sent) in [(Key::Tab, 0), (Key::Enter, 1)] {
            let mut rt = window();
            type_words(&mut rt, "@log");
            let asked = searches(&rt);
            fails(&mut rt, &asked.last().unwrap().1);
            press(&mut rt, key);
            assert_eq!(crate::keyboard::tests::sent(&rt, "session.send").len(), sent);
        }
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
        s.threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
        s.escape("t", false);
        assert!(s.sent().is_empty());
        s.escape("t", false);
        assert_eq!(s.sent()[0]["type"], "session.interrupt");
    }

    #[test]
    fn an_escape_long_after_the_first_asks_again() {
        let mut s = comet();
        s.threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
        s.escape("t", false);
        s.drafts.armed.as_mut().unwrap().at -= STOP_AGAIN;
        s.escape("t", false);
        assert!(s.sent().is_empty(), "the first press no longer counts");
        s.escape("t", false);
        assert_eq!(s.sent()[0]["type"], "session.interrupt");
    }

    mod stop_tasks {
        use crate::keyboard::tests::{click_round, get, message, press, round, sent, type_words, window};
        use crate::shell::Comet;
        use rune::{Key, Runtime};
        use serde_json::json;

        fn idle_with(agent: Option<&str>, status: &str) -> Runtime<Comet> {
            let mut rt = window();
            get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "subagent", "subagent": { "id": "s", "description": "Write tests", "agent": agent, "status": status, "startedAt": 0.0, "items": [] } } })));
            rt
        }

        #[test]
        fn an_idle_thread_with_a_running_task_offers_stop_until_the_user_types() {
            let mut rt = idle_with(Some("codex"), "running");
            click_round(&mut rt, "Stop");
            assert_eq!(sent(&rt, "session.interrupt").len(), 1);
            type_words(&mut rt, "hi");
            click_round(&mut rt, "Send");
            assert!(sent(&rt, "session.send")[0].get("followUp").is_none(), "an idle thread starts a turn");
        }

        #[test]
        fn the_core_s_word_offers_stop_in_an_idle_thread_with_no_subagent_and_takes_it_away() {
            let mut rt = window();
            for (can_stop, does) in [(true, "Stop"), (false, "Send")] {
                get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": false, "canStop": can_stop } })));
                assert_eq!(round(&rt), does, "canStop: {can_stop}");
            }
        }

        #[test]
        fn another_thread_in_the_tab_offers_send_until_the_first_comes_back() {
            let mut rt = idle_with(Some("codex"), "running");
            let subagent = json!({ "id": "s", "description": "Write tests", "agent": "codex", "status": "running", "startedAt": 0.0, "items": [] });
            let show = |rt: &mut Runtime<Comet>, session: &str| {
                get(rt, message(json!({ "type": "thread.session", "tabId": "t", "sessionId": session, "agent": "claude" })));
                get(rt, message(json!({ "type": "session.history", "tabId": "t", "items": [], "rows": [] })));
            };
            show(&mut rt, "other");
            assert_eq!(round(&rt), "Send");
            assert!(rt.find("subagents-card").is_none());
            show(&mut rt, "s");
            get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "subagent", "subagent": subagent } })));
            assert_eq!(round(&rt), "Stop");
            assert!(rt.find("subagents-card").is_some());
        }

        #[test]
        fn escape_twice_stops_the_tasks_of_an_idle_thread() {
            let mut rt = idle_with(Some("codex"), "running");
            press(&mut rt, Key::Escape);
            assert!(sent(&rt, "session.interrupt").is_empty());
            assert!(rt.find("stop-again").is_some() && rt.find("stop-drain").is_some());
            press(&mut rt, Key::Escape);
            assert_eq!(sent(&rt, "session.interrupt").len(), 1);
        }

        #[test]
        fn an_idle_thread_with_no_running_task_offers_no_stop() {
            for (agent, status) in [(None, "running"), (Some("codex"), "completed")] {
                let mut rt = idle_with(agent, status);
                assert_eq!(round(&rt), "Send", "{agent:?} {status}");
                press(&mut rt, Key::Escape);
                press(&mut rt, Key::Escape);
                assert!(sent(&rt, "session.interrupt").is_empty(), "{agent:?} {status}");
            }
        }
    }

    mod stop_after_send {
        use super::super::STOP_AFTER_SEND;
        use crate::keyboard::tests::{message, round, sent, type_words, window};
        use rune::{Key, KeyEvent, Mods, Runtime};
        use serde_json::json;
        use crate::shell::Comet;

        const FRAME: f64 = 1.0 / 60.0;

        fn quick_click(rt: &mut Runtime<Comet>, does: &str) {
            assert_eq!(round(rt), does);
            let (x, y) = rt.find("send").unwrap();
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            rt.frame(FRAME);
        }

        fn busy(rt: &mut Runtime<Comet>) {
            rt.update(|s, tx| s.receive_in(message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } })), tx));
            rt.frame(FRAME);
        }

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
            quick_click(&mut rt, "Steer message");
            quick_click(&mut rt, "Stop");
            assert!(sent(&rt, "session.interrupt").is_empty(), "the second click of a double click lands on Stop");
            wait_out(&mut rt);
            quick_click(&mut rt, "Stop");
            assert_eq!(sent(&rt, "session.interrupt").len(), 1, "a click on Stop after the window stops");
        }

        #[test]
        fn a_double_click_on_send_does_not_stop_the_turn_it_starts() {
            let mut rt = window();
            type_words(&mut rt, "Fix it");
            quick_click(&mut rt, "Send");
            busy(&mut rt);
            quick_click(&mut rt, "Stop");
            assert!(sent(&rt, "session.interrupt").is_empty());
            wait_out(&mut rt);
            quick_click(&mut rt, "Stop");
            assert_eq!(sent(&rt, "session.interrupt").len(), 1);
        }

        #[test]
        fn escape_twice_stops_the_agent_right_after_a_send_click() {
            let mut rt = window();
            busy(&mut rt);
            type_words(&mut rt, "and the tests");
            quick_click(&mut rt, "Steer message");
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

    #[test]
    fn add_images_send_and_stop_have_tooltips() {
        use crate::keyboard::tests::{get, message, settle, window};
        let mut rt = window();
        let help = |rt: &rune::Runtime<Comet>, label: &str| rt.elements().into_iter().find(|e| e.role == "button" && e.label.as_deref() == Some(label)).unwrap_or_else(|| panic!("{label} shows")).help;
        assert_eq!(help(&rt, "Add images").as_deref(), Some("Add images"));
        assert_eq!(help(&rt, "Send").as_deref(), Some("Send ↵"));
        get(&mut rt, message(serde_json::json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true } })));
        settle(&mut rt);
        assert_eq!(help(&rt, "Stop").as_deref(), Some("Stop. Pressing Esc twice does it too."));
    }

    mod round_button {
        use super::super::{Drafts, QUESTION_LEAVES};
        use crate::keyboard::tests::{get, message, press, round, run, type_words, window};
        use rune::Key;
        use serde_json::json;

        fn status(busy: bool) -> crate::core::Event {
            message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": busy } }))
        }

        #[test]
        fn cmd_held_shows_the_other_follow_up() {
            let mut rt = window();
            get(&mut rt, status(true));
            type_words(&mut rt, "and the tests");
            assert_eq!(round(&rt), "Steer message");
            assert!(rt.find("alternate").is_none());
            run(&mut rt, |s, _| s.tab_numbers = crate::tab_numbers::TabNumbers::Shown);
            assert_eq!(round(&rt), "Queue message");
            assert!(rt.find("alternate").is_some());
        }

        #[test]
        fn the_words_and_the_ring_of_the_first_escape_go_when_the_turn_ends() {
            let mut rt = window();
            get(&mut rt, status(true));
            press(&mut rt, Key::Escape);
            assert!(rt.find("stop-again").is_some() && rt.find("stop-drain").is_some());
            get(&mut rt, status(false));
            assert!(rt.state.drafts.armed.is_none());
            assert_eq!(round(&rt), "Send");
        }

        #[test]
        fn the_first_escape_brings_a_stop_button_when_the_round_one_does_something_else() {
            let question = json!({ "type": "question", "id": "r", "requestId": "r", "answered": false, "questions": [{ "question": "Which test?", "header": "Tests", "options": [{ "label": "Unit", "description": "" }], "multiSelect": false }] });
            for answering in [true, false] {
                let mut rt = window();
                get(&mut rt, status(true));
                if answering {
                    get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": question } })));
                    assert!(rt.find("send").is_none(), "the answer has the button's place");
                } else {
                    type_words(&mut rt, "Then ship");
                    assert_eq!(round(&rt), "Steer message");
                }
                assert!(rt.find("stop").is_none());
                press(&mut rt, Key::Escape);
                let at = |key: &str| rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key)).unwrap_or_else(|| panic!("{key} shows")).rect;
                assert!(rt.find("stop-again").is_some());
                assert_eq!(at("stop-drain"), at("stop"), "the ring is on Stop, not on what sends");
                crate::keyboard::tests::click(&mut rt, "stop");
                assert_eq!(crate::keyboard::tests::sent(&rt, "session.interrupt").len(), 1, "answering: {answering}");
            }
        }

        #[test]
        fn an_answered_question_stays_until_its_panel_has_folded_away() {
            let mut rt = window();
            let question = |answered: bool| message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "question", "id": "r", "requestId": "r", "answered": answered, "questions": [{ "question": "Which test?", "header": "Tests", "options": [{ "label": "Unit", "description": "" }], "multiSelect": false }] } } }));
            let asked = |drafts: &Drafts| drafts.asked.as_ref().map(|asked| asked.gone_at.is_some());
            get(&mut rt, question(false));
            assert_eq!(asked(&rt.state.drafts), Some(false));
            rt.update(|s, tx| s.receive_in(question(true), tx));
            rt.frame(1.0 / 60.0);
            assert_eq!(asked(&rt.state.drafts), Some(true));
            assert!(rt.elements().iter().any(|e| e.key.as_deref() == Some("question") && e.inert), "it takes no input as it leaves");
            for _ in 0..(QUESTION_LEAVES * 60.0) as usize + 30 {
                rt.frame(1.0 / 60.0);
            }
            assert!(asked(&rt.state.drafts).is_none() && rt.find("question").is_none());
        }
    }

    #[test]
    fn a_queued_message_that_is_sent_flies_from_the_queue_to_its_place_in_the_thread() {
        use crate::keyboard::tests::{get, message, window};
        use serde_json::json;
        let mut rt = window();
        let queue = |ids: &[&str]| json!({ "type": "queue", "tabId": "t", "held": false, "messages": ids.iter().map(|id| json!({ "id": id, "text": format!("Do {id}") })).collect::<Vec<_>>() });
        get(&mut rt, message(queue(&["q1", "q2"])));
        let place = |rt: &rune::Runtime<Comet>| rt.elements().into_iter().find(|e| e.text.as_deref() == Some("Do q1")).map(|e| (e.path.contains("/rows/u9/"), e.rect[1])).expect("the message shows");
        let (_, queued) = place(&rt);
        let batch = [
            queue(&["q2"]),
            json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "user", "id": "u9", "text": "Do q1" } } }),
            json!({ "type": "session.rows", "tabId": "t", "rows": [{ "type": "item", "id": "u" }, { "type": "item", "id": "a" }, { "type": "item", "id": "u9" }] }),
        ];
        let batch = batch.map(|value| serde_json::from_value(value).unwrap()).into();
        rt.update(|s, tx| s.receive_in(crate::core::Event::Batch(batch), tx));
        let mut flight = Vec::new();
        for _ in 0..40 {
            rt.frame(1.0 / 60.0);
            let (in_thread, y) = place(&rt);
            assert!(in_thread);
            flight.push(y);
        }
        assert!(queued - flight[0] < 40.0, "it starts where it waited, at {queued}: {flight:?}");
        assert!(flight.is_sorted_by(|a, b| a >= b) && flight[0] - flight[39] > 200.0, "{flight:?}");
    }
}
