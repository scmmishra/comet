//! Each tab's thread as the core sends it.

use crate::images::Pictures;
use crate::protocol::{ContextReading, Question, QueuedMessage, Retry, Subagent, SubagentMeta, ThreadEvent, ThreadItem, ThreadRow};
use rune::Live;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

/// A stop that waits for its turn to end.
#[derive(Clone, Debug, PartialEq)]
pub struct Stopping {
    /// When the user asked, in milliseconds since the epoch.
    pub since: f64,
    /// Whether the agent has not stopped in time, so Force stop can end it.
    pub unresponsive: bool,
    /// Whether the user pressed Force stop.
    pub forcing: bool,
}

/// Where a thread was last drawn, which its view writes as it scrolls. It stays while another tab shows, so the
/// thread comes back where the user left it. After opencode-rune's `recall.rs`, it names a row and not a distance
/// from the thread's top, since the rows above are only estimated once the thread shows again.
pub struct Place {
    /// The thread's box, which its rows scroll in.
    pub view: Live<[f32; 4]>,
    /// Each row drawn so far, by id.
    rows: RefCell<HashMap<String, Live<[f32; 4]>>>,
    /// The rows on screen, from the top.
    pub visible: Vec<String>,
}

impl Default for Place {
    fn default() -> Place {
        Place { view: Live::new([0.0; 4]), rows: RefCell::default(), visible: Vec::new() }
    }
}

impl Place {
    /// Where the view draws a row.
    pub fn row(&self, id: &str) -> Live<[f32; 4]> {
        self.rows.borrow_mut().entry(id.to_owned()).or_insert_with(|| Live::new([0.0; 4])).clone()
    }

    /// Lets go of the rows that left the thread. Those last on screen stay, since a finished turn may have folded
    /// them away and the thread comes back to their fold.
    fn keep(&mut self, rows: &[ThreadRow]) {
        let listed: HashSet<&str> = rows.iter().map(ThreadRow::id).chain(self.visible.iter().map(String::as_str)).collect();
        self.rows.get_mut().retain(|id, _| listed.contains(id.as_str()));
    }

    /// The rows that were on screen, each with how far its top was below the thread's top.
    fn shown(&self) -> Vec<(&str, f32)> {
        let [_, top, ..] = self.view.get();
        let rows = self.rows.borrow();
        let rect = |id: &String| rows.get(id).map(Live::get).filter(|[_, y, _, height]| y + height > top);
        self.visible.iter().filter_map(|id| Some((id.as_str(), rect(id)?[1] - top))).collect()
    }
}

/// What a thread's tab says of it while another shows.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ThreadState {
    /// A permission request or a question waits for the user.
    Waiting,
    Working,
    /// A turn ended since the tab last showed.
    Finished,
}

#[derive(Default)]
pub struct Thread {
    pub items: Vec<ThreadItem>,
    /// Each item's place in `items`, by id.
    index: HashMap<String, usize>,
    /// The places in `items` of the messages the user sent, not those the agent started itself.
    messages: Vec<usize>,
    /// Each item's revision, in `items` order. A row redraws only when a revision it shows moves.
    revisions: Vec<u64>,
    /// The items laid out as rows, as the core sends them.
    pub rows: Vec<ThreadRow>,
    /// Moves when a row's id changes, so the list reads every row's key again. It stays when rows only
    /// add to the end, so the list reads only the new keys.
    pub rows_version: u64,
    /// Per-thread revision counter, moved only when this thread's own items or rows change.
    version: u64,
    /// Cached index of the last `ThreadItem::Handoff` in `items` for O(1) `before_handoff`.
    last_handoff: Option<usize>,
    /// Cached index of the last `ThreadItem::Changes` in `items` for O(1) `latest_changes`.
    latest_changes_idx: Option<usize>,
    /// Cached flag for whether `rows` currently holds any `ThreadRow::Working` row (O(1) `ticking`).
    has_working_row: bool,
    pub busy: bool,
    /// The permission requests and questions that wait for the user, by item id, a delegated task's too.
    requests: HashSet<String>,
    /// Whether a turn ended since the tab last showed.
    unseen: bool,
    /// The model that ran, as the session reported it.
    pub model: Option<String>,
    pub context: Option<ContextReading>,
    /// Messages waiting for their turn, as the core keeps them.
    pub queue: Vec<QueuedMessage>,
    /// Whether the queue is paused until the user resumes it.
    pub queue_held: bool,
    /// The subagents of the latest turn, and any still running from an earlier one, by id.
    pub subagents: Vec<Subagent>,
    /// The commands the agent left running in the background.
    pub background: Vec<crate::protocol::BackgroundTask>,
    /// The agent's session the thread runs in, once its first message started one.
    pub session_id: Option<String>,
    /// The thread it was forked from, on the same agent, as its history last said.
    pub forked_from: Option<String>,
    /// The branch the thread last ran on, as the core recorded it.
    pub branch: Option<String>,
    /// A stop the user asked of the running turn, until the turn ends.
    pub stopping: Option<Stopping>,
    /// The agent's latest retry of a failed request, until the turn's next output or its end.
    pub retry: Option<Retry>,
    pub place: Place,
    /// Whether the end of the thread is out of view, which shows the Scroll to end pill.
    pub away_from_end: bool,
    /// How tall the composer under the thread was last laid out, with what stands above it.
    pub composer_height: f32,
    /// The folds, groups and steps the user opened, by row or item id.
    pub open: HashSet<String>,
    /// The pictures of the thread's messages and of its queue.
    pub pictures: Pictures,
    /// Counts the messages the user sent as they arrive, not those the agent started itself.
    sent: u64,
    /// `sent` as the view last followed it to the end.
    followed: u64,
}

impl Thread {
    /// Whether an item came before the thread's last handoff, so it belongs to a session on another agent.
    pub fn before_handoff(&self, id: &str) -> bool {
        self.last_handoff.is_some_and(|at| self.index.get(id).is_some_and(|&i| i < at))
    }

    pub fn item(&self, id: &str) -> Option<&ThreadItem> {
        self.index.get(id).map(|&i| &self.items[i])
    }

    /// The place in `items` of the item with this id.
    pub fn place_of(&self, id: &str) -> Option<usize> {
        self.index.get(id).copied()
    }

    /// The places in `items` of the messages the user sent, in order.
    pub fn messages(&self) -> &[usize] {
        &self.messages
    }

    /// The questions the agent has waited on longest, if any: their request id and the questions. Later ones
    /// wait, so none shows over the one the user is answering.
    pub fn pending_question(&self) -> Option<(&str, &[Question])> {
        if self.requests.is_empty() {
            return None;
        }
        self.items.iter().find_map(|item| match item {
            ThreadItem::Question { request_id, questions, answered: false, .. } => Some((request_id.as_str(), questions.as_slice())),
            _ => None,
        })
    }

    /// The latest turn's changed files, whose box opens Review on the turn.
    pub fn latest_changes(&self) -> Option<&str> {
        self.latest_changes_idx.and_then(|i| match self.items.get(i) {
            Some(ThreadItem::Changes { id, .. }) => Some(id.as_str()),
            _ => None,
        })
    }

    /// Whether the user sent a message since the last call. The view then goes to the end.
    pub fn take_sent(&mut self) -> bool {
        let new = self.sent != self.followed;
        self.followed = self.sent;
        new
    }

    /// The row to show again and how far below the thread's top, for a thread the user left away from its end.
    /// That is the first row that was on screen and is still there. A row a finished turn folded away is in its
    /// fold. With none left, such as after a rewind, the thread shows its end.
    pub fn left_at(&self) -> Option<(&str, f32)> {
        if !self.away_from_end {
            return None;
        }
        self.place.shown().into_iter().find_map(|(id, at)| {
            self.rows.iter().find_map(|row| match row {
                _ if row.id() == id => Some((row.id(), at)),
                ThreadRow::Fold { rows, .. } if rows.iter().any(|inner| inner.id() == id) => Some((row.id(), 0.0)),
                _ => None,
            })
        })
    }

    /// The revision of the item with this id, or 0 before it arrives.
    pub fn revision(&self, id: &str) -> u64 {
        self.index.get(id).map_or(0, |&i| self.revisions[i])
    }

    /// Per-thread revision stamped whenever this thread's own items or rows change.
    pub fn version(&self) -> u64 {
        self.version
    }

    /// Whether `rows` currently contains a `ThreadRow::Working` row.
    pub fn has_working_row(&self) -> bool {
        self.has_working_row
    }

    /// What the tab bar says of the thread. A request comes first, since nothing goes on until it is answered.
    pub fn state(&self) -> Option<ThreadState> {
        if !self.requests.is_empty() {
            return Some(ThreadState::Waiting);
        }
        if self.busy {
            return Some(ThreadState::Working);
        }
        self.unseen.then_some(ThreadState::Finished)
    }

    fn put(&mut self, item: ThreadItem, revision: u64) {
        self.version = revision;
        if matches!(item, ThreadItem::Permission { answered: false, .. } | ThreadItem::Question { answered: false, .. }) {
            self.requests.insert(item.id().to_owned());
        } else {
            self.requests.remove(item.id());
        }
        let is_handoff = matches!(item, ThreadItem::Handoff { .. });
        let is_changes = matches!(item, ThreadItem::Changes { .. });
        match self.index.get(item.id()) {
            Some(&i) => {
                let was_handoff = matches!(self.items[i], ThreadItem::Handoff { .. });
                let was_changes = matches!(self.items[i], ThreadItem::Changes { .. });
                self.items[i] = item;
                self.revisions[i] = revision;
                if is_handoff {
                    self.last_handoff = Some(self.last_handoff.map_or(i, |prev| prev.max(i)));
                } else if was_handoff && self.last_handoff == Some(i) {
                    self.last_handoff = self.items.iter().rposition(|x| matches!(x, ThreadItem::Handoff { .. }));
                }
                if is_changes {
                    self.latest_changes_idx = Some(self.latest_changes_idx.map_or(i, |prev| prev.max(i)));
                } else if was_changes && self.latest_changes_idx == Some(i) {
                    self.latest_changes_idx = self.items.iter().rposition(|x| matches!(x, ThreadItem::Changes { .. }));
                }
            }
            None => {
                let i = self.items.len();
                self.index.insert(item.id().to_owned(), i);
                if is_message(&item) {
                    self.messages.push(i);
                }
                if is_handoff {
                    self.last_handoff = Some(i);
                }
                if is_changes {
                    self.latest_changes_idx = Some(i);
                }
                self.items.push(item);
                self.revisions.push(revision);
            }
        }
    }

    /// Takes out the items with these ids, keeping the others in order. An id it does not hold is skipped.
    fn remove(&mut self, ids: &[String], revision: u64) {
        if !ids.iter().any(|id| self.index.contains_key(id)) {
            return;
        }
        self.version = revision;
        self.requests.retain(|id| !ids.contains(id));
        let mut kept = 0;
        for i in 0..self.items.len() {
            if ids.iter().any(|id| id == self.items[i].id()) {
                continue;
            }
            self.items.swap(kept, i);
            self.revisions.swap(kept, i);
            kept += 1;
        }
        self.items.truncate(kept);
        self.revisions.truncate(kept);
        self.index = self.items.iter().enumerate().map(|(i, item)| (item.id().to_owned(), i)).collect();
        self.messages = self.items.iter().enumerate().filter(|(_, item)| is_message(item)).map(|(i, _)| i).collect();
        self.last_handoff = self.items.iter().rposition(|item| matches!(item, ThreadItem::Handoff { .. }));
        self.latest_changes_idx = self.items.iter().rposition(|item| matches!(item, ThreadItem::Changes { .. }));
    }

    fn replace_history(&mut self, items: Vec<ThreadItem>, context: Option<ContextReading>, revision: u64) {
        self.items.clear();
        self.index.clear();
        self.messages.clear();
        self.revisions.clear();
        self.requests.clear();
        self.last_handoff = None;
        self.latest_changes_idx = None;
        self.version = revision;
        for item in items {
            self.put(item, revision);
        }
        let Thread { pictures, index, queue, .. } = self;
        pictures.keep(|id| index.contains_key(id) || queue.iter().any(|m| m.id == id));
        self.busy = false;
        self.stopping = None;
        self.retry = None;
        self.context = context;
    }

    fn set_rows(&mut self, rows: Vec<ThreadRow>, revision: u64) {
        let keeps = keeps_ids(&self.rows, &rows);
        self.rows = rows;
        self.finish_rows_update(keeps, revision);
    }

    fn patch_rows(&mut self, from: usize, tail: Vec<ThreadRow>, revision: u64) {
        let old_len = self.rows.len();
        let keep = from.min(old_len);
        let keeps = !self.rows.is_empty()
            && keep + tail.len() >= old_len
            && self.rows[keep..].iter().zip(&tail).all(|(a, b)| a.id() == b.id());
        self.rows.truncate(keep);
        self.rows.extend(tail);
        self.finish_rows_update(keeps, revision);
    }

    fn finish_rows_update(&mut self, keeps: bool, revision: u64) {
        self.has_working_row = self.rows.iter().any(|r| matches!(r, ThreadRow::Working { .. }));
        self.version = revision;
        if !keeps {
            self.rows_version = revision;
            self.place.keep(&self.rows);
        }
    }

    fn append_text(&mut self, id: &str, delta: &str, revision: u64) {
        self.retry = None;
        if let Some(&i) = self.index.get(id)
            && let ThreadItem::Text { text, .. } = &mut self.items[i]
        {
            text.push_str(delta);
            self.revisions[i] = revision;
            self.version = revision;
        }
    }

    fn append_thought(&mut self, id: &str, delta: &str, label: Option<String>, revision: u64) {
        if let Some(&i) = self.index.get(id)
            && let ThreadItem::Thinking { text, label: current_label, .. } = &mut self.items[i]
        {
            text.get_or_insert_with(String::new).push_str(delta);
            if let Some(next_label) = label {
                *current_label = next_label;
            }
            self.revisions[i] = revision;
            self.version = revision;
        }
    }
}

/// Whether the user sent it, not the agent itself.
fn is_message(item: &ThreadItem) -> bool {
    matches!(item, ThreadItem::User { self_started: false, .. })
}

/// Whether `new` keeps every row of `old` by id, in place, and only adds rows after them. A row's
/// content may change. Rune's append-only list holds for these without reading every key again. An
/// empty `old` never keeps, so a thread made again for a tab starts its list afresh.
fn keeps_ids(old: &[ThreadRow], new: &[ThreadRow]) -> bool {
    !old.is_empty() && new.len() >= old.len() && old.iter().zip(new).all(|(a, b)| a.id() == b.id())
}

/// Every tab's thread. A shared monotonic counter stamps per-item and per-thread revisions on change.
#[derive(Default)]
pub struct Threads {
    by_tab: HashMap<String, Thread>,
    revision: u64,
    /// The approval request whose More menu is open, by tab and request id.
    pub approval_menu: Option<(String, String)>,
    /// The find bar, while it is open over a thread.
    pub find: Option<crate::thread_find::ThreadFind>,
}

impl Threads {
    pub fn get(&self, tab: &str) -> Option<&Thread> {
        self.by_tab.get(tab)
    }

    /// Whether a tab shows its thread, not the start screen. A started thread shows even with nothing in it, and
    /// a first message shows before its session has an id.
    pub fn shown(&self, tab: &str) -> bool {
        self.started(tab) || self.get(tab).is_some_and(|t| !t.items.is_empty())
    }

    /// Whether a tab's thread has a session, which fixes its agent and its folder.
    pub fn started(&self, tab: &str) -> bool {
        self.get(tab).is_some_and(|t| t.session_id.is_some())
    }

    pub fn get_mut(&mut self, tab: &str) -> &mut Thread {
        self.by_tab.entry(tab.to_owned()).or_default()
    }

    fn next(&mut self) -> u64 {
        self.revision += 1;
        self.revision
    }

    /// A thread read back from the transcript replaces what the tab showed. Its rows follow, so the
    /// old rows stay until they arrive.
    pub fn history(&mut self, tab: &str, items: Vec<ThreadItem>, context: Option<ContextReading>) {
        let revision = self.next();
        self.get_mut(tab).replace_history(items, context, revision);
    }

    pub fn rows(&mut self, tab: &str, rows: Vec<ThreadRow>) {
        let revision = self.next();
        self.get_mut(tab).set_rows(rows, revision);
    }

    /// Replaces the tail suffix of `tab`'s rows starting at `from` in place without cloning the prefix.
    pub fn patch_rows(&mut self, tab: &str, from: usize, tail: Vec<ThreadRow>) {
        let revision = self.next();
        self.get_mut(tab).patch_rows(from, tail, revision);
    }

    pub fn apply(&mut self, tab: &str, event: ThreadEvent) {
        let revision = self.next();
        let thread = self.get_mut(tab);
        match event {
            ThreadEvent::Item { item } => {
                if is_message(&item) && thread.item(item.id()).is_none() {
                    thread.sent += 1;
                    // The thread goes to its end, also when the message went while another tab showed.
                    thread.place.visible.clear();
                }
                if matches!(item, ThreadItem::Result { .. }) {
                    thread.stopping = None;
                }
                thread.retry = None;
                thread.put(item, revision);
            }
            ThreadEvent::TextDelta { id, delta } => thread.append_text(&id, &delta, revision),
            ThreadEvent::ThoughtDelta { id, delta, label } => thread.append_thought(&id, &delta, label, revision),
            // A status also says the agent got past a retry, such as when its next response starts.
            ThreadEvent::Status { busy } => {
                thread.unseen |= thread.busy && !busy;
                thread.busy = busy;
                thread.retry = None;
                if !busy {
                    thread.stopping = None;
                }
            }
            ThreadEvent::Context { reading } => thread.context = Some(reading),
            ThreadEvent::Init { model } => thread.model = Some(model),
            ThreadEvent::Subagent { subagent } => match thread.subagents.iter_mut().find(|x| x.id == subagent.id) {
                Some(known) => *known = subagent,
                None => thread.subagents.push(subagent),
            },
            ThreadEvent::SubagentMeta { subagent } => apply_subagent_meta(&mut thread.subagents, subagent),
            ThreadEvent::SubagentItems { id, items, tool_uses } => {
                if let Some(known) = thread.subagents.iter_mut().find(|x| x.id == id) {
                    for item in items {
                        match known.items.iter().position(|existing| existing.id() == item.id()) {
                            Some(pos) => known.items[pos] = item,
                            None => known.items.push(item),
                        }
                    }
                    if let Some(uses) = tool_uses {
                        known.tool_uses = uses;
                    }
                }
            }
            ThreadEvent::SubagentItemsRemove { id, ids } => {
                if let Some(known) = thread.subagents.iter_mut().find(|x| x.id == id) {
                    known.items.retain(|item| !ids.iter().any(|x| x == item.id()));
                }
            }
            ThreadEvent::Background { tasks } => thread.background = tasks,
            // Force stop, once pressed, stays pressed while the same stop waits.
            ThreadEvent::Stopping { since, unresponsive } => {
                let forcing = thread.stopping.as_ref().is_some_and(|stop| stop.forcing);
                thread.stopping = Some(Stopping { since, unresponsive, forcing });
            }
            ThreadEvent::Retry(retry) => thread.retry = Some(retry),
            ThreadEvent::ItemsRemove { ids } => thread.remove(&ids, revision),
            ThreadEvent::Other => {}
        }
    }

    pub fn queue(&mut self, tab: &str, messages: Vec<QueuedMessage>, held: bool) {
        let thread = self.get_mut(tab);
        thread.queue = messages;
        thread.queue_held = held;
    }

    /// Notes that the tab shows, so the user has seen that its turn ended.
    pub fn seen(&mut self, tab: &str) {
        if let Some(thread) = self.by_tab.get_mut(tab) {
            thread.unseen = false;
        }
    }

    /// Notes that the user pressed Force stop. True when a stop waits for it.
    pub fn force_stopping(&mut self, tab: &str) -> bool {
        match self.get_mut(tab).stopping.as_mut() {
            Some(stop) if stop.unresponsive && !stop.forcing => {
                stop.forcing = true;
                true
            }
            _ => false,
        }
    }

    /// A new turn starts a new set of subagents, and those still running stay.
    pub fn new_turn(&mut self, tab: &str) {
        self.get_mut(tab).subagents.retain(|x| x.status == "running");
    }

    /// Opens a fold, group or step that is closed, and closes one that is open.
    pub fn toggle(&mut self, tab: &str, id: &str) {
        let open = &mut self.get_mut(tab).open;
        if !open.remove(id) {
            open.insert(id.to_owned());
        }
    }

    pub fn keep(&mut self, open: impl Fn(&str) -> bool) {
        self.by_tab.retain(|id, _| open(id));
    }
}

fn apply_subagent_meta(list: &mut Vec<Subagent>, meta: SubagentMeta) {
    match list.iter_mut().find(|x| x.id == meta.id) {
        Some(known) => {
            known.description = meta.description;
            known.kind = meta.kind;
            known.agent = meta.agent;
            known.model = meta.model;
            known.status = meta.status;
            known.started_at = meta.started_at;
            known.ended_at = meta.ended_at;
            known.summary = meta.summary;
            known.tool_uses = meta.tool_uses;
            known.prompt = meta.prompt;
        }
        None => list.push(Subagent {
            id: meta.id,
            description: meta.description,
            kind: meta.kind,
            agent: meta.agent,
            model: meta.model,
            status: meta.status,
            started_at: meta.started_at,
            ended_at: meta.ended_at,
            summary: meta.summary,
            tool_uses: meta.tool_uses,
            prompt: meta.prompt,
            items: Vec::new(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(id: &str, body: &str, done: bool) -> ThreadItem {
        ThreadItem::Text { id: id.into(), text: body.into(), done, at: None, interrupted: false }
    }

    fn user(id: &str, self_started: bool) -> ThreadItem {
        ThreadItem::User { id: id.into(), text: "hi".into(), images: vec![], at: None, steered: false, waiting: false, self_started }
    }

    #[test]
    fn a_message_the_user_sends_is_noted_once() {
        let mut threads = Threads::default();
        threads.history("t", vec![user("old", false)], None);
        assert!(!threads.get_mut("t").take_sent(), "a thread read back is not a send");
        threads.apply("t", ThreadEvent::Item { item: user("u1", false) });
        threads.apply("t", ThreadEvent::Item { item: user("u1", false) });
        assert!(threads.get_mut("t").take_sent());
        assert!(!threads.get_mut("t").take_sent(), "an update to the same message is not a new one");
        threads.apply("t", ThreadEvent::Item { item: user("task", true) });
        assert!(!threads.get_mut("t").take_sent(), "a turn the agent started is not the user's");
    }

    #[test]
    fn deltas_grow_a_text_and_move_only_its_revision() {
        let mut threads = Threads::default();
        threads.history("t", vec![text("a", "first", true), text("b", "", false)], None);
        let (a, b) = (threads.get("t").unwrap().revision("a"), threads.get("t").unwrap().revision("b"));
        threads.apply("t", ThreadEvent::TextDelta { id: "b".into(), delta: "Hel".into() });
        threads.apply("t", ThreadEvent::TextDelta { id: "b".into(), delta: "lo".into() });
        let thread = threads.get("t").unwrap();
        assert_eq!(thread.item("b"), Some(&text("b", "Hello", false)));
        assert_eq!(thread.revision("a"), a);
        assert!(thread.revision("b") > b);
    }

    #[test]
    fn a_row_that_left_the_thread_is_let_go_unless_it_was_on_screen() {
        let mut threads = Threads::default();
        let row = |id: &str| ThreadRow::Item { id: id.into() };
        threads.rows("t", ["a", "b", "c"].map(row).into());
        let place = &mut threads.get_mut("t").place;
        ["a", "b", "c"].iter().for_each(|id| drop(place.row(id)));
        place.visible = vec!["b".into()];
        threads.rows("t", vec![row("c"), row("d")]);
        let mut held: Vec<String> = threads.get("t").unwrap().place.rows.borrow().keys().cloned().collect();
        held.sort();
        assert_eq!(held, ["b", "c"]);
    }

    #[test]
    fn removing_items_keeps_the_rest_in_order_and_findable() {
        let mut threads = Threads::default();
        for id in ["a", "b", "c", "d"] {
            threads.apply("t", ThreadEvent::Item { item: text(id, id, true) });
        }
        let d = threads.get("t").unwrap().revision("d");
        threads.apply("t", ThreadEvent::ItemsRemove { ids: vec!["b".into(), "c".into(), "unknown".into()] });
        let thread = threads.get("t").unwrap();
        let ids: Vec<&str> = thread.items.iter().map(|i| i.id()).collect();
        assert_eq!(ids, ["a", "d"]);
        assert_eq!(thread.item("d"), Some(&text("d", "d", true)));
        assert_eq!(thread.revision("d"), d);
        assert!(thread.item("b").is_none());
        threads.apply("t", ThreadEvent::Item { item: text("e", "e", true) });
        assert_eq!(threads.get("t").unwrap().item("e"), Some(&text("e", "e", true)));
    }

    #[test]
    fn an_item_with_a_known_id_replaces_it_in_place() {
        let mut threads = Threads::default();
        threads.apply("t", ThreadEvent::Item { item: text("a", "", false) });
        threads.apply("t", ThreadEvent::Item { item: text("b", "x", true) });
        threads.apply("t", ThreadEvent::Item { item: text("a", "done", true) });
        let ids: Vec<&str> = threads.get("t").unwrap().items.iter().map(|i| i.id()).collect();
        assert_eq!(ids, ["a", "b"]);
        assert_eq!(threads.get("t").unwrap().item("a"), Some(&text("a", "done", true)));
    }

    fn retry(attempt: u32) -> ThreadEvent {
        ThreadEvent::Retry(Retry { attempt, max_retries: Some(10), delay_ms: 1500.0, error: "Overloaded".into() })
    }

    #[test]
    fn a_stop_lasts_until_the_turn_ends() {
        let mut threads = Threads::default();
        threads.apply("t", ThreadEvent::Status { busy: true });
        threads.apply("t", ThreadEvent::Stopping { since: 5.0, unresponsive: false });
        assert!(!threads.force_stopping("t"), "Force stop waits for the agent to be unresponsive");
        threads.apply("t", ThreadEvent::Stopping { since: 5.0, unresponsive: true });
        assert!(threads.force_stopping("t"));
        assert!(!threads.force_stopping("t"), "a second press sends nothing more");
        threads.apply("t", ThreadEvent::Item { item: text("a", "x", true) });
        assert_eq!(threads.get("t").unwrap().stopping, Some(Stopping { since: 5.0, unresponsive: true, forcing: true }), "output does not end the stop");
        threads.apply("t", ThreadEvent::Status { busy: false });
        assert!(threads.get("t").unwrap().stopping.is_none());
        threads.apply("t", ThreadEvent::Stopping { since: 9.0, unresponsive: false });
        threads.apply("t", ThreadEvent::Item { item: ThreadItem::Result { id: "r".into(), duration_ms: 1.0, is_error: false, stopped: true } });
        assert!(threads.get("t").unwrap().stopping.is_none(), "the turn's result ends it too");
    }

    #[test]
    fn a_retry_gives_way_to_the_next_retry_and_to_output() {
        let mut threads = Threads::default();
        threads.apply("t", ThreadEvent::Item { item: text("a", "", false) });
        threads.apply("t", retry(1));
        threads.apply("t", retry(2));
        assert_eq!(threads.get("t").unwrap().retry.as_ref().map(|r| r.attempt), Some(2));
        threads.apply("t", ThreadEvent::TextDelta { id: "a".into(), delta: "Hi".into() });
        assert!(threads.get("t").unwrap().retry.is_none());
        threads.apply("t", retry(3));
        threads.apply("t", ThreadEvent::Item { item: text("b", "x", true) });
        assert!(threads.get("t").unwrap().retry.is_none());
        threads.apply("t", retry(4));
        threads.apply("t", ThreadEvent::Status { busy: true });
        assert!(threads.get("t").unwrap().retry.is_none(), "a status in the turn clears it");
        threads.apply("t", retry(5));
        threads.apply("t", ThreadEvent::Status { busy: false });
        assert!(threads.get("t").unwrap().retry.is_none(), "the turn's end clears it");
    }

    fn item(id: &str) -> ThreadRow {
        ThreadRow::Item { id: id.into() }
    }

    fn group(id: &str, steps: &[&str], live: bool) -> ThreadRow {
        ThreadRow::Group { id: id.into(), steps: steps.iter().map(|&s| s.into()).collect(), live, summary: format!("{} steps", steps.len()) }
    }

    /// Sends `before`, then `after`, and says whether the rows' version moved.
    fn bumps(before: Vec<ThreadRow>, after: Vec<ThreadRow>) -> bool {
        let mut threads = Threads::default();
        threads.rows("t", before);
        let version = threads.get("t").unwrap().rows_version;
        threads.rows("t", after);
        threads.get("t").unwrap().rows_version != version
    }

    #[test]
    fn rows_that_keep_their_ids_keep_the_version() {
        let turn = || vec![item("u1"), item("working:u1"), group("group:t1", &["t1"], true)];
        assert!(!bumps(turn(), turn()), "the same rows");
        assert!(!bumps(turn(), vec![item("u1"), item("working:u1"), group("group:t1", &["t1", "t2"], true)]), "the last row grew");
        assert!(!bumps(turn(), [turn(), vec![item("x1")]].concat()), "a row added at the end");
        assert!(!bumps(turn(), vec![item("u1"), item("working:u1"), group("group:t1", &["t1"], false), item("x1"), group("group:t3", &["t3"], true)]), "rows added while an earlier row changed");
    }

    #[test]
    fn rows_that_change_an_id_move_the_version() {
        let rows = || vec![item("u1"), item("working:u1"), group("group:t1", &["t1"], true), item("c1")];
        assert!(bumps(rows(), vec![item("u1"), item("working:u1")]), "rows taken off the end");
        assert!(bumps(rows(), vec![item("u1"), item("fold:u1"), group("group:t1", &["t1"], true), item("c1")]), "a middle row replaced");
        assert!(bumps(rows(), vec![item("u1"), item("working:u1"), group("group:t1", &["t1"], true), item("x1"), item("c1")]), "a row added before the last");
        assert!(bumps(vec![], rows()), "a thread's first rows");
    }

    #[test]
    fn a_turn_ends_unseen_only_if_the_agent_was_working() {
        let mut threads = Threads::default();
        threads.apply("t", ThreadEvent::Status { busy: false });
        assert_eq!(threads.get("t").unwrap().state(), None, "an idle thread did not finish anything");
        threads.apply("t", ThreadEvent::Status { busy: true });
        threads.apply("t", ThreadEvent::Status { busy: false });
        assert_eq!(threads.get("t").unwrap().state(), Some(ThreadState::Finished));
        threads.seen("t");
        threads.apply("t", ThreadEvent::Status { busy: false });
        assert_eq!(threads.get("t").unwrap().state(), None, "a second idle status after the user saw it");
    }

    #[test]
    fn the_latest_changes_are_the_last_turn_s() {
        let mut threads = Threads::default();
        let changes = |id: &str| ThreadItem::Changes { id: id.into(), files: vec![] };
        threads.history("t", vec![text("a", "x", true)], None);
        assert_eq!(threads.get("t").unwrap().latest_changes(), None);
        threads.history("t", vec![changes("c1"), text("a", "x", true), changes("c2"), text("b", "y", true)], None);
        assert_eq!(threads.get("t").unwrap().latest_changes(), Some("c2"));
    }

    #[test]
    fn a_new_turn_keeps_only_the_subagents_still_running() {
        let mut threads = Threads::default();
        for (id, status) in [("a", "running"), ("b", "completed")] {
            let subagent = serde_json::from_value(serde_json::json!({ "id": id, "description": id, "status": status, "startedAt": 1.0, "items": [] })).unwrap();
            threads.apply("t", ThreadEvent::Subagent { subagent });
        }
        threads.new_turn("t");
        assert_eq!(threads.get("t").unwrap().subagents.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), ["a"]);
    }

    #[test]
    fn history_frees_the_pictures_only_of_messages_gone_from_the_thread_and_the_queue() {
        let mut threads = Threads::default();
        threads.queue("t", vec![QueuedMessage { id: "q1".into(), text: "later".into(), images: vec![] }], false);
        let pictures = &threads.get_mut("t").pictures;
        let held = ["u1", "q1", "gone"].map(|id| pictures.files(id));
        threads.history("t", vec![user("u1", false)], None);
        let pictures = &threads.get("t").unwrap().pictures;
        let kept: Vec<bool> = ["u1", "q1", "gone"].iter().zip(&held).map(|(id, before)| std::rc::Rc::ptr_eq(&pictures.files(id), before)).collect();
        assert_eq!(kept, [true, true, false]);
    }

    /// A thread the user left away from its end, with `rows` and these rows on screen, each `[top, height]` in a
    /// view whose top is at 100.
    fn left(rows: Vec<ThreadRow>, shown: &[(&str, [f32; 2])]) -> Threads {
        let mut threads = Threads::default();
        threads.rows("t", rows);
        let thread = threads.get_mut("t");
        thread.away_from_end = true;
        thread.place.view.set([0.0, 100.0, 800.0, 600.0]);
        for (id, [top, height]) in shown {
            thread.place.row(id).set([0.0, *top, 800.0, *height]);
        }
        thread.place.visible = shown.iter().map(|(id, _)| id.to_string()).collect();
        threads
    }

    #[test]
    fn a_thread_comes_back_to_the_first_row_still_on_screen() {
        let threads = left(vec![item("a"), item("b")], &[("a", [0.0, 100.0]), ("b", [100.0, 50.0])]);
        assert_eq!(threads.get("t").unwrap().left_at(), Some(("b", 0.0)), "a row that ends at the view's top is off screen");
    }

    #[test]
    fn a_thread_comes_back_to_the_fold_that_holds_the_row_on_screen() {
        let fold = |id: &str, rows: &[&str]| ThreadRow::Fold { id: id.into(), rows: rows.iter().map(|r| item(r)).collect(), duration_ms: None, stopped: false };
        let threads = left(vec![fold("fold:1", &["x"]), fold("fold:2", &["b", "c"])], &[("c", [120.0, 50.0])]);
        assert_eq!(threads.get("t").unwrap().left_at(), Some(("fold:2", 0.0)));
    }

    #[test]
    fn history_keeps_the_rows_until_new_ones_arrive() {
        let mut threads = Threads::default();
        threads.rows("t", vec![ThreadRow::Item { id: "a".into() }]);
        threads.apply("t", ThreadEvent::Status { busy: true });
        threads.history("t", vec![text("a", "x", true)], None);
        let thread = threads.get("t").unwrap();
        assert_eq!(thread.rows.len(), 1);
        assert!(!thread.busy);
    }

    #[test]
    fn thought_deltas_incremental_subagents_and_row_patches_apply_cleanly() {
        use crate::protocol::{StepKind, SubagentMeta};

        let mut threads = Threads::default();
        threads.apply(
            "t",
            ThreadEvent::Item { item: ThreadItem::Thinking { id: "th1".into(), text: Some("Read".into()), kind: StepKind::Thought, label: "Read".into() } },
        );
        let before = threads.get("t").unwrap().revision("th1");
        threads.apply("t", ThreadEvent::ThoughtDelta { id: "th1".into(), delta: " file.".into(), label: Some("Read file.".into()) });
        assert_eq!(
            threads.get("t").unwrap().item("th1"),
            Some(&ThreadItem::Thinking { id: "th1".into(), text: Some("Read file.".into()), kind: StepKind::Thought, label: "Read file.".into() })
        );
        assert!(threads.get("t").unwrap().revision("th1") > before);

        threads.apply(
            "t",
            ThreadEvent::SubagentMeta {
                subagent: SubagentMeta {
                    id: "sa1".into(),
                    description: "Explore".into(),
                    kind: None,
                    agent: None,
                    model: None,
                    status: "running".into(),
                    started_at: 1.0,
                    ended_at: None,
                    summary: None,
                    tool_uses: 0,
                    prompt: None,
                },
            },
        );
        threads.apply("t", ThreadEvent::SubagentItems { id: "sa1".into(), items: vec![text("s1", "hi", false)], tool_uses: Some(1) });
        threads.apply("t", ThreadEvent::SubagentItems { id: "sa1".into(), items: vec![text("s1", "hi!", true), text("s2", "drop", true)], tool_uses: Some(2) });
        threads.apply("t", ThreadEvent::SubagentItemsRemove { id: "sa1".into(), ids: vec!["s2".into()] });
        let sa = &threads.get("t").unwrap().subagents[0];
        assert_eq!(sa.tool_uses, 2);
        assert_eq!(sa.items, vec![text("s1", "hi!", true)]);

        threads.rows("t", vec![item("a"), item("b")]);
        let v_before = threads.get("t").unwrap().rows_version;
        threads.patch_rows("t", 1, vec![item("b"), item("c")]);
        assert_eq!(threads.get("t").unwrap().rows, vec![item("a"), item("b"), item("c")]);
        assert_eq!(threads.get("t").unwrap().rows_version, v_before, "tail-only patch preserves rows_version");
        threads.patch_rows("t", 0, vec![item("z")]);
        assert_eq!(threads.get("t").unwrap().rows, vec![item("z")]);
        assert!(threads.get("t").unwrap().rows_version > v_before);
    }
}
