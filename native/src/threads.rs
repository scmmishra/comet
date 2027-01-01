use crate::approvals::Approval;
use crate::images::Pictures;
use crate::motion::Moment;
use crate::protocol::{ContextReading, Question, QueuedMessage, Retry, Subagent, SubagentMeta, ThreadEvent, ThreadItem, ThreadRow};
use rune::Live;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq)]
pub struct Stopping {
    pub since: f64,
    pub unresponsive: bool,
    pub forcing: bool,
}

pub struct Place {
    pub view: Live<[f32; 4]>,
    rows: RefCell<HashMap<String, Live<[f32; 4]>>>,
    pub visible: Vec<String>,
}

impl Default for Place {
    fn default() -> Place {
        Place { view: Live::new([0.0; 4]), rows: RefCell::default(), visible: Vec::new() }
    }
}

impl Place {
    pub fn row(&self, id: &str) -> Live<[f32; 4]> {
        self.rows.borrow_mut().entry(id.to_owned()).or_insert_with(|| Live::new([0.0; 4])).clone()
    }

    fn keep(&mut self, rows: &[ThreadRow]) {
        let listed: HashSet<&str> = rows.iter().map(ThreadRow::key).chain(self.visible.iter().map(String::as_str)).collect();
        self.rows.get_mut().retain(|id, _| listed.contains(id.as_str()));
    }

    fn shown(&self) -> Vec<(&str, f32)> {
        let [_, top, ..] = self.view.get();
        let rows = self.rows.borrow();
        let rect = |id: &String| rows.get(id).map(Live::get).filter(|[_, y, _, height]| y + height > top);
        self.visible.iter().filter_map(|id| Some((id.as_str(), rect(id)?[1] - top))).collect()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ThreadState {
    Waiting,
    Working,
    Finished,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum TurnEnd {
    Completed,
    Failed,
    /// The user stopped it.
    Stopped,
}

fn fresh(moment: &Option<(String, Moment)>, id: &str) -> Option<Moment> {
    moment.as_ref().filter(|(of, at)| of == id && at.fresh()).map(|(_, at)| *at)
}

/// The queued message that just became a message of the thread, which gave it an id of its own.
#[derive(Debug)]
pub struct Landed {
    pub queued: String,
    pub item: String,
    pub at: Moment,
}

#[derive(Default)]
pub struct Thread {
    pub items: Vec<ThreadItem>,
    index: HashMap<String, usize>,
    messages: Vec<usize>,
    revisions: Vec<u64>,
    pub rows: Vec<ThreadRow>,
    pub rows_version: u64,
    version: u64,
    last_handoff: Option<usize>,
    latest_changes_idx: Option<usize>,
    has_working_row: bool,
    pub busy: bool,
    can_stop: Option<bool>,
    requests: HashSet<String>,
    /// How the last turn ended, until the user sees the thread.
    unseen: Option<TurnEnd>,
    pub model: Option<String>,
    pub context: Option<ContextReading>,
    pub queue: Vec<QueuedMessage>,
    pub queue_held: bool,
    pub subagents: Vec<Subagent>,
    pub earlier_subagents: Vec<SubagentMeta>,
    pub background: Vec<crate::protocol::BackgroundTask>,
    pub session_id: Option<String>,
    /// The thread this one is a fork of, and its agent. An older core leaves the agent out.
    pub forked_from: Option<(String, Option<String>)>,
    pub branch: Option<String>,
    pub stopping: Option<Stopping>,
    pub retry: Option<Retry>,
    pub place: Place,
    pub away_from_end: bool,
    pub composer_height: f32,
    pub open: HashSet<String>,
    pub pictures: Pictures,
    sent: u64,
    followed: u64,
    /// The queued messages that left and the messages that came since `Threads::land`, each by its id and its text.
    left_queue: Vec<(String, String)>,
    came: Vec<(String, String)>,
    pub landed: Option<Landed>,
    /// The handoff that came while the thread was open.
    handed_off: Option<(String, Moment)>,
    /// The row a jump went to.
    pub arrival: Option<(String, Moment)>,
}

impl Thread {
    pub fn before_handoff(&self, id: &str) -> bool {
        self.last_handoff.is_some_and(|at| self.index.get(id).is_some_and(|&i| i < at))
    }

    pub fn item(&self, id: &str) -> Option<&ThreadItem> {
        self.index.get(id).map(|&i| &self.items[i])
    }

    pub fn place_of(&self, id: &str) -> Option<usize> {
        self.index.get(id).copied()
    }

    pub fn messages(&self) -> &[usize] {
        &self.messages
    }

    pub fn pending_question(&self) -> Option<(&str, &[Question])> {
        if self.requests.is_empty() {
            return None;
        }
        self.items.iter().find_map(|item| match item {
            ThreadItem::Question { request_id, questions, answered: false, .. } => Some((request_id.as_str(), questions.as_slice())),
            _ => None,
        })
    }

    /// Whether an approval that still waits came before the question.
    pub fn question_came_second(&self) -> bool {
        let first = self.items.iter().find(|item| matches!(item, ThreadItem::Permission { answered: false, .. } | ThreadItem::Question { answered: false, .. }));
        matches!(first, Some(ThreadItem::Permission { .. })) && self.pending_question().is_some()
    }

    /// The delegated task that makes a request. None if the thread's own agent does.
    pub fn asker(&self, request: &str) -> Option<&SubagentMeta> {
        let id = self.items.iter().find_map(|item| match item {
            ThreadItem::Permission { request_id, subagent_id, .. } | ThreadItem::Question { request_id, subagent_id, .. } if request_id == request => subagent_id.as_deref(),
            _ => None,
        })?;
        self.subagents.iter().map(|subagent| &subagent.meta).find(|meta| meta.id == id)
    }

    /// The approvals that wait, the oldest first.
    pub fn approvals(&self) -> impl Iterator<Item = Approval> + '_ {
        self.items.iter().filter(|_| !self.requests.is_empty()).filter_map(Approval::waiting)
    }

    pub fn latest_changes(&self) -> Option<&str> {
        self.latest_changes_idx.and_then(|i| match self.items.get(i) {
            Some(ThreadItem::Changes { id, .. }) => Some(id.as_str()),
            _ => None,
        })
    }

    pub fn take_sent(&mut self) -> bool {
        let new = self.sent != self.followed;
        self.followed = self.sent;
        new
    }

    /// Pairs the message that left the queue with the one it became. The core sends the two together.
    fn land(&mut self) -> bool {
        let (left, came) = (std::mem::take(&mut self.left_queue), std::mem::take(&mut self.came));
        let landed = left.into_iter().find_map(|(queued, text)| {
            let (item, _) = came.iter().find(|(_, said)| *said == text)?;
            Some(Landed { queued, item: item.clone(), at: Moment::now() })
        });
        let any = landed.is_some();
        if any {
            self.landed = landed;
        }
        any
    }

    pub fn landed_as(&self, item: &str) -> Option<&Landed> {
        self.landed.as_ref().filter(|landed| landed.item == item && landed.at.fresh())
    }

    pub fn arrived_at(&self, row: &str) -> Option<Moment> {
        fresh(&self.arrival, row)
    }

    pub fn handed_off_at(&self, item: &str) -> Option<Moment> {
        fresh(&self.handed_off, item)
    }

    pub fn left_at(&self) -> Option<(&str, f32)> {
        if !self.away_from_end {
            return None;
        }
        self.place.shown().into_iter().find_map(|(id, at)| {
            self.rows.iter().find_map(|row| match row {
                _ if row.key() == id => Some((row.key(), at)),
                ThreadRow::Fold { rows, .. } if rows.iter().any(|inner| inner.key() == id) => Some((row.key(), 0.0)),
                _ => None,
            })
        })
    }

    pub fn revision(&self, id: &str) -> u64 {
        self.index.get(id).map_or(0, |&i| self.revisions[i])
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn has_working_row(&self) -> bool {
        self.has_working_row
    }

    pub fn state(&self) -> Option<ThreadState> {
        if !self.requests.is_empty() {
            return Some(ThreadState::Waiting);
        }
        if self.busy {
            return Some(ThreadState::Working);
        }
        match self.unseen? {
            TurnEnd::Completed => Some(ThreadState::Finished),
            TurnEnd::Failed => Some(ThreadState::Failed),
            TurnEnd::Stopped => None,
        }
    }

    pub fn turn_end(&self) -> TurnEnd {
        let mut end = TurnEnd::Completed;
        for item in self.items.iter().rev() {
            match item {
                ThreadItem::User { .. } => break,
                ThreadItem::Result { stopped: true, .. } => return TurnEnd::Stopped,
                ThreadItem::Result { is_error: true, .. } | ThreadItem::Error { .. } => end = TurnEnd::Failed,
                _ => {}
            }
        }
        end
    }

    // Stop ends the turn and the delegated tasks. An agent's own background subagent outlives a Stop between turns.
    // While there is something to stop, the core refuses to rewind the thread, hand it to another agent or switch its branch.
    // An older core does not say, so its thread goes by the turn and the delegated tasks.
    pub fn can_stop(&self) -> bool {
        self.can_stop.unwrap_or_else(|| self.busy || self.subagents.iter().any(|subagent| subagent.meta.agent.is_some() && subagent.meta.status == "running"))
    }

    fn subagent_mut(&mut self, id: &str) -> Option<&mut Subagent> {
        self.subagents.iter_mut().find(|x| x.meta.id == id)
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
                if item.is_message() {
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
        self.messages = self.items.iter().enumerate().filter(|(_, item)| item.is_message()).map(|(i, _)| i).collect();
        self.last_handoff = self.items.iter().rposition(|item| matches!(item, ThreadItem::Handoff { .. }));
        self.latest_changes_idx = self.items.iter().rposition(|item| matches!(item, ThreadItem::Changes { .. }));
    }

    fn replace_history(&mut self, items: Vec<ThreadItem>, context: Option<ContextReading>, revision: u64) {
        let handoff = |thread: &Thread| thread.last_handoff.map(|i| thread.items[i].id().to_owned());
        let (had_items, before) = (!self.items.is_empty(), handoff(self));
        self.items.clear();
        self.index.clear();
        self.messages.clear();
        self.revisions.clear();
        self.last_handoff = None;
        self.latest_changes_idx = None;
        self.version = revision;
        self.reset_live(Some(revision));
        for item in items {
            self.put(item, revision);
        }
        if let Some(id) = handoff(self).filter(|id| had_items && before.as_ref() != Some(id)) {
            self.handed_off = Some((id, Moment::now()));
        }
        let Thread { pictures, index, queue, .. } = self;
        pictures.keep(|id| index.contains_key(id) || queue.iter().any(|m| m.id == id));
        self.context = context;
    }

    // The core sends back what is still live, after it reconnects and after every history.
    fn reset_live(&mut self, revision: Option<u64>) {
        self.busy = false;
        self.can_stop = None;
        self.stopping = None;
        self.retry = None;
        self.background.clear();
        self.subagents.clear();
        self.earlier_subagents.clear();
        self.requests.clear();
        let before = self.rows.len();
        self.rows.retain(|r| !matches!(r, ThreadRow::Working { .. }));
        self.has_working_row = false;
        if self.rows.len() != before {
            self.place.keep(&self.rows);
            if let Some(revision) = revision {
                self.version = revision;
                self.rows_version = revision;
            }
        }
    }

    fn set_rows(&mut self, rows: Vec<ThreadRow>, revision: u64) {
        let keeps = keeps_keys(&self.rows, &rows);
        self.rows = rows;
        self.finish_rows_update(keeps, revision);
    }

    fn patch_rows(&mut self, from: usize, tail: Vec<ThreadRow>, revision: u64) {
        let old_len = self.rows.len();
        let keep = from.min(old_len);
        let keeps = !self.rows.is_empty()
            && keep + tail.len() >= old_len
            && self.rows[keep..].iter().zip(&tail).all(|(a, b)| a.key() == b.key());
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
        self.retry = None;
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

/// Whether `new` keeps every row of `old` by key, in place, and only adds rows after them. A row's
/// content may change. Rune's append-only list holds for these without reading every key again. An
/// empty `old` never keeps, so a thread made again for a tab starts its list afresh.
fn keeps_keys(old: &[ThreadRow], new: &[ThreadRow]) -> bool {
    !old.is_empty() && new.len() >= old.len() && old.iter().zip(new).all(|(a, b)| a.key() == b.key())
}

#[derive(Default)]
pub struct Threads {
    by_tab: HashMap<String, Thread>,
    revision: u64,
    pub find: Option<crate::thread_find::ThreadFind>,
}

impl Threads {
    pub fn get(&self, tab: &str) -> Option<&Thread> {
        self.by_tab.get(tab)
    }

    pub fn shown(&self, tab: &str) -> bool {
        self.started(tab) || self.get(tab).is_some_and(|t| !t.items.is_empty())
    }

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

    pub fn reset_live(&mut self) {
        let revision = self.next();
        self.by_tab.values_mut().for_each(|thread| thread.reset_live(Some(revision)));
    }

    pub fn session(&mut self, tab: &str, id: Option<String>) {
        self.get_mut(tab).session_id = id;
    }

    pub fn history(&mut self, tab: &str, items: Vec<ThreadItem>, context: Option<ContextReading>) {
        let revision = self.next();
        self.get_mut(tab).replace_history(items, context, revision);
    }

    pub fn rows(&mut self, tab: &str, rows: Vec<ThreadRow>) {
        let revision = self.next();
        self.get_mut(tab).set_rows(rows, revision);
    }

    pub fn patch_rows(&mut self, tab: &str, from: usize, tail: Vec<ThreadRow>) {
        let revision = self.next();
        self.get_mut(tab).patch_rows(from, tail, revision);
    }

    pub fn apply(&mut self, tab: &str, event: ThreadEvent) {
        let revision = self.next();
        let thread = self.get_mut(tab);
        match event {
            ThreadEvent::Item { item } => {
                if item.is_message() && thread.item(item.id()).is_none() {
                    thread.sent += 1;
                    if let ThreadItem::User { id, text, .. } = &item {
                        thread.came.push((id.clone(), text.clone()));
                    }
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
            ThreadEvent::Status { busy, can_stop } => {
                if thread.busy && !busy {
                    thread.unseen = Some(thread.turn_end());
                }
                thread.busy = busy;
                thread.can_stop = can_stop;
                thread.retry = None;
                if !busy {
                    thread.stopping = None;
                }
            }
            ThreadEvent::Context { reading } => thread.context = reading,
            ThreadEvent::Init { model } => thread.model = Some(model),
            ThreadEvent::Subagent { subagent } => match thread.subagent_mut(&subagent.meta.id) {
                Some(known) => *known = subagent,
                None => thread.subagents.push(subagent),
            },
            ThreadEvent::SubagentMeta { subagent: meta } => match thread.subagent_mut(&meta.id) {
                Some(known) => known.meta = meta,
                None => thread.subagents.push(Subagent { meta, items: Vec::new() }),
            },
            ThreadEvent::SubagentItems { id, items, tool_uses } => {
                if let Some(known) = thread.subagent_mut(&id) {
                    for item in items {
                        match known.items.iter().position(|existing| existing.id() == item.id()) {
                            Some(pos) => known.items[pos] = item,
                            None => known.items.push(item),
                        }
                    }
                    if let Some(uses) = tool_uses {
                        known.meta.tool_uses = uses;
                    }
                }
            }
            ThreadEvent::SubagentItemsRemove { id, ids } => {
                if let Some(known) = thread.subagent_mut(&id) {
                    known.items.retain(|item| !ids.iter().any(|x| x == item.id()));
                }
            }
            ThreadEvent::SubagentsDrop { ids } => thread.subagents.retain(|x| !ids.contains(&x.meta.id)),
            ThreadEvent::SubagentsEarlier { subagents } => thread.earlier_subagents = subagents,
            ThreadEvent::Background { tasks } => thread.background = tasks,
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
        let left = std::mem::replace(&mut thread.queue, messages);
        let gone = left.into_iter().filter(|m| !thread.queue.iter().any(|kept| kept.id == m.id));
        thread.left_queue.extend(gone.map(|m| (m.id, m.text)));
        thread.queue_held = held;
    }

    /// Whether a queued message of `shown` just became a message of its thread.
    pub fn land(&mut self, shown: Option<&str>) -> bool {
        self.by_tab.iter_mut().fold(false, |any, (tab, thread)| (thread.land() && Some(tab.as_str()) == shown) | any)
    }

    pub fn seen(&mut self, tab: &str) {
        if let Some(thread) = self.by_tab.get_mut(tab) {
            thread.unseen = None;
        }
    }

    pub fn force_stopping(&mut self, tab: &str) -> bool {
        match self.get_mut(tab).stopping.as_mut() {
            Some(stop) if stop.unresponsive && !stop.forcing => {
                stop.forcing = true;
                true
            }
            _ => false,
        }
    }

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

#[cfg(test)]
mod tests {
    use super::*;

    fn text(id: &str, body: &str, done: bool) -> ThreadItem {
        ThreadItem::Text { id: id.into(), text: body.into(), done, at: None, interrupted: false, interrupted_reason: None }
    }

    fn user(id: &str, self_started: bool) -> ThreadItem {
        ThreadItem::User { id: id.into(), text: "hi".into(), images: vec![], at: None, steered: false, waiting: false, self_started, task: false }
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
        threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
        threads.apply("t", ThreadEvent::Stopping { since: 5.0, unresponsive: false });
        assert!(!threads.force_stopping("t"), "Force stop waits for the agent to be unresponsive");
        threads.apply("t", ThreadEvent::Stopping { since: 5.0, unresponsive: true });
        assert!(threads.force_stopping("t"));
        assert!(!threads.force_stopping("t"), "a second press sends nothing more");
        threads.apply("t", ThreadEvent::Item { item: text("a", "x", true) });
        assert_eq!(threads.get("t").unwrap().stopping, Some(Stopping { since: 5.0, unresponsive: true, forcing: true }), "output does not end the stop");
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: None });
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
        threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
        assert!(threads.get("t").unwrap().retry.is_none(), "a status in the turn clears it");
        threads.apply("t", retry(5));
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: None });
        assert!(threads.get("t").unwrap().retry.is_none(), "the turn's end clears it");
    }

    fn item(id: &str) -> ThreadRow {
        ThreadRow::Item { id: id.into() }
    }

    fn group(id: &str, steps: &[&str], live: bool) -> ThreadRow {
        ThreadRow::Group { id: id.into(), steps: steps.iter().map(|&s| s.into()).collect(), live, summary: format!("{} steps", steps.len()), kind: None }
    }

    fn bumps(before: Vec<ThreadRow>, after: Vec<ThreadRow>) -> bool {
        let mut threads = Threads::default();
        threads.rows("t", before);
        let version = threads.get("t").unwrap().rows_version;
        threads.rows("t", after);
        threads.get("t").unwrap().rows_version != version
    }

    #[test]
    fn rows_that_keep_their_keys_keep_the_version() {
        let turn = || vec![item("u1"), item("working:u1"), group("group:t1", &["t1"], true)];
        assert!(!bumps(turn(), turn()), "the same rows");
        assert!(!bumps(turn(), vec![item("u1"), item("working:u1"), group("group:t1", &["t1", "t2"], true)]), "the last row grew");
        assert!(!bumps(turn(), [turn(), vec![item("x1")]].concat()), "a row added at the end");
        assert!(!bumps(turn(), vec![item("u1"), item("working:u1"), group("group:t1", &["t1"], false), item("x1"), group("group:t3", &["t3"], true)]), "rows added while an earlier row changed");
        assert!(!bumps(turn(), vec![item("u1"), item("working:u1"), item("t1"), item("x1")]), "a live group that closed as its one step");
    }

    #[test]
    fn rows_that_change_a_key_move_the_version() {
        let rows = || vec![item("u1"), item("working:u1"), group("group:t1", &["t1"], true), item("c1")];
        assert!(bumps(rows(), vec![item("u1"), item("working:u1")]), "rows taken off the end");
        assert!(bumps(rows(), vec![item("u1"), item("fold:u1"), group("group:t1", &["t1"], true), item("c1")]), "a middle row replaced");
        assert!(bumps(rows(), vec![item("u1"), item("working:u1"), group("group:t1", &["t1"], true), item("x1"), item("c1")]), "a row added before the last");
        assert!(bumps(vec![], rows()), "a thread's first rows");
    }

    #[test]
    fn a_turn_ends_unseen_only_if_the_agent_was_working() {
        let mut threads = Threads::default();
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: None });
        assert_eq!(threads.get("t").unwrap().state(), None, "an idle thread did not finish anything");
        threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: None });
        assert_eq!(threads.get("t").unwrap().state(), Some(ThreadState::Finished));
        threads.seen("t");
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: None });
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
    fn a_subagent_leaves_only_when_the_core_drops_it() {
        let mut threads = Threads::default();
        for (id, status) in [("a", "running"), ("b", "completed"), ("c", "completed")] {
            let subagent = serde_json::from_value(serde_json::json!({ "id": id, "description": id, "status": status, "startedAt": 1.0, "items": [] })).unwrap();
            threads.apply("t", ThreadEvent::Subagent { subagent });
        }
        threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
        threads.apply("t", ThreadEvent::SubagentsDrop { ids: vec!["b".into()] });
        assert_eq!(threads.get("t").unwrap().subagents.iter().map(|x| x.meta.id.as_str()).collect::<Vec<_>>(), ["a", "c"]);
    }

    #[test]
    fn the_record_of_earlier_turns_replaces_the_one_before_and_a_history_drops_it() {
        let mut threads = Threads::default();
        for ids in [vec!["a", "b"], vec!["c"]] {
            let record: Vec<_> = ids.iter().map(|id| serde_json::json!({ "id": id, "description": id, "agent": "codex", "status": "completed", "startedAt": 1.0 })).collect();
            threads.apply("t", ThreadEvent::SubagentsEarlier { subagents: serde_json::from_value(record.into()).unwrap() });
            assert_eq!(threads.get("t").unwrap().earlier_subagents.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), ids);
        }
        threads.history("t", vec![], None);
        assert!(threads.get("t").unwrap().earlier_subagents.is_empty());
    }

    #[test]
    fn a_thread_can_be_stopped_while_its_turn_or_a_delegated_task_runs() {
        for (busy, agent, status, stops) in [
            (false, Some("codex"), "running", true),
            (false, None, "running", false),
            (false, Some("codex"), "completed", false),
            (true, None, "completed", true),
        ] {
            let mut threads = Threads::default();
            threads.apply("t", ThreadEvent::Status { busy, can_stop: None });
            let subagent = serde_json::from_value(serde_json::json!({ "id": "a", "description": "a", "agent": agent, "status": status, "startedAt": 1.0, "items": [] })).unwrap();
            threads.apply("t", ThreadEvent::Subagent { subagent });
            let thread = threads.get("t").unwrap();
            assert_eq!(thread.can_stop(), stops, "busy: {busy}, agent: {agent:?}, {status}");
            assert_eq!(thread.state() == Some(ThreadState::Working), busy, "a task alone does not show the thread as working");
        }
    }

    #[test]
    fn history_frees_the_pictures_only_of_messages_gone_from_the_thread_and_the_queue() {
        let mut threads = Threads::default();
        threads.queue("t", vec![QueuedMessage { id: "q1".into(), text: "later".into(), images: vec![], task: false }], false);
        let pictures = &threads.get_mut("t").pictures;
        let held = ["u1", "q1", "gone"].map(|id| pictures.files(id));
        threads.history("t", vec![user("u1", false)], None);
        let pictures = &threads.get("t").unwrap().pictures;
        let kept: Vec<bool> = ["u1", "q1", "gone"].iter().zip(&held).map(|(id, before)| std::rc::Rc::ptr_eq(&pictures.files(id), before)).collect();
        assert_eq!(kept, [true, true, false]);
    }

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
        threads.apply("t", ThreadEvent::Status { busy: true, can_stop: None });
        threads.history("t", vec![text("a", "x", true)], None);
        let thread = threads.get("t").unwrap();
        assert_eq!(thread.rows.len(), 1);
        assert!(!thread.busy);
    }

    fn work(threads: &mut Threads) {
        let subagent = serde_json::from_value(serde_json::json!({ "id": "s", "description": "s", "agent": "codex", "status": "running", "startedAt": 1.0, "items": [] })).unwrap();
        threads.apply("t", ThreadEvent::Subagent { subagent });
        threads.apply("t", ThreadEvent::Background { tasks: vec![crate::protocol::BackgroundTask { id: "b".into(), label: "npm test".into(), started_at: 1.0, can_stop: None }] });
    }

    fn works(threads: &Threads) -> [bool; 3] {
        let thread = threads.get("t").unwrap();
        [!thread.subagents.is_empty(), !thread.background.is_empty(), thread.can_stop()]
    }

    #[test]
    fn a_history_drops_the_live_state_until_the_core_sends_it_again() {
        for (before, after) in [(None, None), (None, Some("b")), (Some("a"), Some("a")), (Some("a"), Some("b")), (Some("a"), None)] {
            let mut threads = Threads::default();
            threads.session("t", before.map(str::to_owned));
            let live = |threads: &mut Threads| {
                threads.apply("t", ThreadEvent::Status { busy: true, can_stop: Some(true) });
                work(threads);
                threads.apply("t", ThreadEvent::Stopping { since: 5.0, unresponsive: false });
                threads.apply("t", retry(1));
            };
            live(&mut threads);
            threads.session("t", after.map(str::to_owned));
            assert_eq!(works(&threads), [true; 3], "the session alone drops nothing");
            threads.history("t", vec![], None);
            let thread = threads.get("t").unwrap();
            assert_eq!(works(&threads), [false; 3], "{before:?} to {after:?}");
            assert!(!thread.busy && thread.stopping.is_none() && thread.retry.is_none() && thread.state().is_none(), "{before:?} to {after:?}");
            live(&mut threads);
            let thread = threads.get("t").unwrap();
            assert_eq!(works(&threads), [true; 3], "the core's catch-up brings it back");
            assert!(thread.busy && thread.stopping.is_some() && thread.retry.is_some());
        }
    }

    #[test]
    fn the_core_s_catch_up_after_a_history_brings_back_the_work_of_an_idle_thread() {
        let mut threads = Threads::default();
        threads.history("t", vec![text("a", "x", true)], None);
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: Some(true) });
        work(&mut threads);
        assert_eq!(works(&threads), [true; 3]);
        assert_eq!(threads.get("t").unwrap().state(), None);
    }

    #[test]
    fn what_the_core_says_can_be_stopped_outweighs_the_subagents() {
        let mut threads = Threads::default();
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: Some(true) });
        let thread = threads.get("t").unwrap();
        assert!(thread.can_stop() && !thread.busy, "with no subagent this app knows");
        assert_eq!(thread.state(), None, "neither working nor finished");
        work(&mut threads);
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: Some(false) });
        assert!(!threads.get("t").unwrap().can_stop());
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: None });
        assert!(threads.get("t").unwrap().can_stop(), "an older core leaves it to the subagents");
        threads.apply("t", ThreadEvent::Status { busy: false, can_stop: Some(false) });
        threads.history("t", vec![], None);
        work(&mut threads);
        assert!(threads.get("t").unwrap().can_stop(), "a history forgets what the core said before it");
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
                    parent_id: None,
                    description: "Explore".into(),
                    kind: None,
                    agent: None,
                    model: None,
                    status: "running".into(),
                    asks: None,
                    effort: None,
                    role: None,
                    dir: None,
                    branch: None,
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
        assert_eq!(sa.meta.tool_uses, 2);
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

    #[test]
    fn a_queued_message_is_paired_with_the_one_it_became_only_if_both_came_together() {
        let queued = |id: &str, text: &str| serde_json::from_value::<QueuedMessage>(serde_json::json!({ "id": id, "text": text })).unwrap();
        let mut threads = Threads::default();
        let landed = |threads: &Threads| threads.get("t").unwrap().landed_as("u1").map(|landed| landed.queued.clone());
        threads.queue("t", vec![queued("q1", "hi"), queued("q2", "later")], false);
        threads.queue("t", vec![queued("q2", "later")], false);
        threads.apply("t", ThreadEvent::Item { item: user("u1", false) });
        assert!(threads.land(Some("t")));
        assert_eq!(landed(&threads).as_deref(), Some("q1"));
        assert!(!threads.land(Some("t")), "once");
        threads.queue("t", Vec::new(), false);
        assert!(!threads.land(Some("t")), "the user removed it");
        threads.apply("t", ThreadEvent::Item { item: ThreadItem::User { id: "u2".into(), text: "later".into(), images: vec![], at: None, steered: false, waiting: false, self_started: false, task: false } });
        assert!(!threads.land(Some("t")), "so one sent after with the same words is not it");
    }

    #[test]
    fn a_thread_that_gets_a_handoff_while_it_shows_notes_when() {
        let handoff = |id: &str| serde_json::from_value::<ThreadItem>(serde_json::json!({ "type": "handoff", "id": id, "from": { "agent": "claude" }, "to": { "agent": "codex" } })).unwrap();
        let mut threads = Threads::default();
        threads.history("t", vec![user("u1", false), handoff("h")], None);
        assert!(threads.get("t").unwrap().handed_off_at("h").is_none(), "an old one, read back");
        threads.history("u", vec![user("u1", false)], None);
        threads.history("u", vec![user("u1", false), handoff("h")], None);
        assert!(threads.get("u").unwrap().handed_off_at("h").is_some());
        threads.history("u", vec![user("u1", false), handoff("h"), user("u2", false), handoff("i")], None);
        let thread = threads.get("u").unwrap();
        assert!(thread.handed_off_at("i").is_some() && thread.handed_off_at("h").is_none(), "only the new one");
    }
}
