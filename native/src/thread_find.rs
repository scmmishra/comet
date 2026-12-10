//! Find in thread, ⌘F: rune-kit's `FindBar` over the thread, as the terminal has. It finds words in the user's
//! messages and the agent's replies, marks each match, and brings the current one into view, opening the
//! turn it is folded in.

use crate::protocol::{ThreadItem, ThreadRow};
use crate::shell::Comet;
use rune::{El, Key, KeyEvent, TextEdit, Tx};
use rune_kit::Kit;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::ops::Range;

/// The key of the bar's field.
const FIELD: &str = "find-in-thread";
const BAR: &str = "thread-find-bar";
/// The key of the current match's mark, which a step scrolls to.
pub const CURRENT: &str = "find-current";
/// How far the bar is from the thread's top.
const INSET: f32 = 8.0;

/// Cached search matches for one item id: `(item_revision, match_ranges)`.
type ItemMatchCache = HashMap<String, (u64, Vec<Vec<Range<usize>>>)>;

/// The bar, over the thread of `tab`.
pub struct ThreadFind {
    tab: String,
    edit: TextEdit,
    matches: Vec<Found>,
    /// Match indices in `matches` grouped by item id for O(1) mark lookup & hashing.
    by_item: HashMap<String, Vec<usize>>,
    /// Per-item cached search results keyed by item id -> (item_revision, matches) for `cached_query`.
    item_cache: ItemMatchCache,
    cached_query: String,
    current: Option<usize>,
    /// The target thread's revision the matches were found in.
    of: u64,
}

/// One match: the item it is in, the row that holds the item, the fold that holds it if any, and the
/// source ranges it covers.
#[derive(Hash)]
struct Found {
    item: String,
    row: String,
    fold: Option<String>,
    ranges: Vec<Range<usize>>,
}

/// The matches of `query` in an item, by source range, in the text the thread draws for it. Only the
/// user's messages and the agent's replies are searched.
fn item_matches(item: &ThreadItem, query: &str) -> Vec<Vec<Range<usize>>> {
    match item {
        ThreadItem::User { text, self_started: false, .. } => rune_kit::search::Fold::default().find(text, query).into_iter().map(|r| vec![r]).collect(),
        ThreadItem::Text { text, done, .. } => crate::reply::find(text, *done, query),
        _ => Vec::new(),
    }
}

/// Every match of `query` in the thread of `tab`, in thread order, reusing cached results for unchanged items.
fn search(
    s: &Comet,
    tab: &str,
    query: &str,
    cache: &mut ItemMatchCache,
) -> (Vec<Found>, HashMap<String, Vec<usize>>) {
    let Some(thread) = s.threads.get(tab).filter(|_| !query.is_empty()) else {
        cache.clear();
        return (Vec::new(), HashMap::new());
    };
    let mut found = Vec::new();
    let mut by_item: HashMap<String, Vec<usize>> = HashMap::new();
    let mut add = |id: &str, row: &str, fold: Option<&str>| {
        let Some(item) = thread.item(id) else { return };
        let rev = thread.revision(id);
        let ranges_list = match cache.get(id) {
            Some((cached_rev, cached)) if *cached_rev == rev => cached,
            _ => {
                let computed = item_matches(item, query);
                cache.insert(id.to_owned(), (rev, computed));
                &cache[id].1
            }
        };
        for ranges in ranges_list {
            let idx = found.len();
            by_item.entry(id.to_owned()).or_default().push(idx);
            found.push(Found { item: id.to_owned(), row: row.to_owned(), fold: fold.map(str::to_owned), ranges: ranges.clone() });
        }
    };
    for row in &thread.rows {
        match row {
            ThreadRow::Item { id } => add(id, id, None),
            ThreadRow::Fold { id: fold, rows, .. } => {
                for inner in rows {
                    if let ThreadRow::Item { id } = inner {
                        add(id, fold, Some(fold));
                    }
                }
            }
            ThreadRow::Group { .. } | ThreadRow::Working { .. } => {}
        }
    }
    (found, by_item)
}

impl Comet {
    fn thread_find(&self, tab: &str) -> Option<&ThreadFind> {
        self.threads.find.as_ref().filter(|find| find.tab == tab)
    }

    /// Opens the bar over the active thread, or gives it the keyboard with its words selected.
    pub fn open_thread_find(&mut self, tx: &mut Tx) {
        let Some(tab) = self.workspace.active.clone().filter(|tab| self.threads.shown(tab)) else { return };
        if self.thread_find(&tab).is_none() {
            self.threads.find = Some(ThreadFind {
                tab,
                edit: TextEdit::new(""),
                matches: Vec::new(),
                by_item: HashMap::new(),
                item_cache: HashMap::new(),
                cached_query: String::new(),
                current: None,
                of: 0,
            });
        }
        tx.focus(FIELD, false);
        tx.select_all_text(FIELD);
    }

    fn close_thread_find(&mut self, tx: &mut Tx) {
        self.threads.find = None;
        tx.focus(crate::keyboard::COMPOSER, false);
    }

    /// The words changed. The newest match is current, since the end of the thread is where the user reads.
    fn thread_find_words(&mut self, tx: &mut Tx) {
        self.refind();
        let Some(find) = &mut self.threads.find else { return };
        find.current = find.matches.len().checked_sub(1);
        self.show_current(tx);
    }

    /// Goes to the next match, or to the one before, around the ends.
    fn thread_find_step(&mut self, forward: bool, tx: &mut Tx) {
        let Some(find) = &mut self.threads.find else { return };
        let count = find.matches.len();
        if count == 0 {
            return;
        }
        find.current = Some(match (find.current, forward) {
            (None, true) => 0,
            (None, false) => count - 1,
            (Some(at), true) => (at + 1) % count,
            (Some(at), false) => (at + count - 1) % count,
        });
        self.show_current(tx);
    }

    /// Finds the matches again in the thread as it is, and keeps the current one where it can.
    fn refind(&mut self) {
        let Some(find) = &mut self.threads.find else { return };
        let (tab, query) = (find.tab.clone(), find.edit.text.clone());
        let mut cache = if find.cached_query == query { std::mem::take(&mut find.item_cache) } else { HashMap::new() };
        let of = self.threads.get(&tab).map_or(0, |t| t.version());
        let (matches, by_item) = search(self, &tab, &query, &mut cache);
        let Some(find) = &mut self.threads.find else { return };
        let was = find.current.and_then(|at| find.matches.get(at)).map(|m| (m.item.clone(), m.ranges.clone()));
        find.current = match was {
            Some(was) => matches.iter().position(|m| (&m.item, &m.ranges) == (&was.0, &was.1)).or(find.current.filter(|&at| at < matches.len())),
            None => None,
        };
        find.matches = matches;
        find.by_item = by_item;
        find.item_cache = cache;
        find.cached_query = query;
        find.of = of;
    }

    /// Opens the turn that folds the current match, and scrolls the match to the middle of the thread.
    fn show_current(&mut self, tx: &mut Tx) {
        let Some(find) = &self.threads.find else { return };
        let Some(found) = find.current.and_then(|at| find.matches.get(at)) else { return };
        let (tab, row, fold) = (find.tab.clone(), found.row.clone(), found.fold.clone());
        if let Some(fold) = fold {
            self.threads.get_mut(&tab).open.insert(fold);
        }
        tx.scroll_center(format!("{}/{CURRENT}", crate::thread_view::row_key(&tab, &row)));
    }

    /// Finds the matches again once the target thread changed, such as while a reply streams. True when it did.
    pub fn thread_find_on(&mut self) -> bool {
        let moved = self.threads.find.as_ref().is_some_and(|find| {
            let rev = self.threads.get(&find.tab).map_or(0, |t| t.version());
            find.of != rev
        });
        if moved {
            self.refind();
        }
        moved
    }

    /// ⌘F in the bar selects its words again, so the next ones replace them.
    fn thread_find_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        let opens = event.key == Key::Command('f') && event.mods.cmd && !(event.mods.shift || event.mods.alt || event.mods.ctrl);
        if opens {
            self.open_thread_find(tx);
        }
        opens
    }
}

/// The marks of the matches in item `id` of `tab`'s thread, each with whether it is the current one.
pub fn marks(s: &Comet, tab: &str, id: &str) -> Vec<(Vec<Range<usize>>, bool)> {
    let Some(find) = s.thread_find(tab) else { return Vec::new() };
    let Some(indices) = find.by_item.get(id) else { return Vec::new() };
    indices.iter().map(|&at| (find.matches[at].ranges.clone(), find.current == Some(at))).collect()
}

/// Hashes what the marks of item `id` show, without allocating, so its row draws again only when they change.
pub fn hash_marks(s: &Comet, tab: &str, id: &str, h: &mut impl Hasher) {
    let Some(find) = s.thread_find(tab) else {
        0usize.hash(h);
        return;
    };
    let Some(indices) = find.by_item.get(id) else {
        0usize.hash(h);
        return;
    };
    indices.len().hash(h);
    for &at in indices {
        find.matches[at].ranges.hash(h);
        (find.current == Some(at)).hash(h);
    }
}

/// The bar, while it is open over the thread of `tab`.
pub fn bar(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let find = s.thread_find(tab)?;
    let total = find.matches.len();
    let bar = rune_kit::FindBar::new(&find.edit)
        .placeholder("Find")
        .label("Find in the thread")
        .input_key(FIELD)
        .autofocus()
        .matches(find.current, total)
        .on_edit(|s: &mut Comet| &mut s.threads.find.as_mut().expect("the bar is open").edit)
        .on_change(|s: &mut Comet, tx| s.thread_find_words(tx))
        .on_step(|s: &mut Comet, forward, tx| s.thread_find_step(forward, tx))
        .on_close(|s: &mut Comet, tx| s.close_thread_find(tx))
        .on_key(|s: &mut Comet, event: &KeyEvent, tx| s.thread_find_key(event, tx));
    Some(crate::keyboard::returning(bar.build(k)).key(BAR).hit())
}

/// The bar at the top right of the thread's lane, clear of the cards beside it. The key keeps the bar, and the
/// keyboard in it, as the Scroll to end pill comes and goes beside it.
pub fn over_lane(bar: El, lane: Option<crate::cards::Lane>) -> El {
    crate::thread_view::in_lane(rune::row().w_full().justify_end().child(bar), lane).key("thread-find").pin(Some(0.0), Some(INSET), Some(0.0), None)
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{get, message, press, settle, type_words, window};
    use crate::shell::Comet;
    use rune::{Key, KeyEvent, Mods, Runtime};
    use serde_json::json;

    fn find(rt: &mut Runtime<Comet>) {
        rt.key(KeyEvent { key: Key::Command('f'), mods: Mods { cmd: true, ..Mods::default() } });
        settle(rt);
    }

    /// What the bar says of the matches.
    fn found(rt: &Runtime<Comet>) -> String {
        rt.elements().into_iter().find(|e| e.role == "status" && e.path.contains(super::BAR)).and_then(|e| e.label).unwrap_or_default()
    }

    /// Whether the current match shows inside the thread's viewport.
    fn in_view(rt: &Runtime<Comet>) -> bool {
        let Some((_, y)) = rt.find(super::CURRENT) else { return false };
        let ([_, top, _, height], _) = rt.presented("thread-t").expect("the thread shows");
        (top..top + height).contains(&y)
    }

    /// A thread of 40 turns, each a message and a reply. The first turn's reply is folded away with its work.
    fn long_thread(rt: &mut Runtime<Comet>) {
        let mut items = Vec::new();
        let mut rows = Vec::new();
        for turn in 0..40 {
            items.push(json!({ "type": "user", "id": format!("u{turn}"), "text": format!("Question {turn}") }));
            let words = if turn == 0 { "The **needle** is in the first turn.".to_owned() } else { format!("Answer {turn}, with no match.") };
            items.push(json!({ "type": "text", "id": format!("a{turn}"), "text": words, "done": true }));
            rows.push(json!({ "type": "item", "id": format!("u{turn}") }));
            if turn == 0 {
                items.push(json!({ "type": "text", "id": "end0", "text": "Done.", "done": true }));
                rows.push(json!({ "type": "fold", "id": "fold:u0", "rows": [{ "type": "item", "id": "a0" }], "durationMs": 1000.0, "stopped": false }));
                rows.push(json!({ "type": "item", "id": "end0" }));
            } else {
                rows.push(json!({ "type": "item", "id": format!("a{turn}") }));
            }
        }
        items.push(json!({ "type": "user", "id": "last", "text": "Where is the needle?" }));
        rows.push(json!({ "type": "item", "id": "last" }));
        get(rt, message(json!({ "type": "session.history", "tabId": "t", "items": items })));
        get(rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": rows })));
    }

    #[test]
    fn the_bar_finds_steps_through_folds_and_gives_the_keyboard_back() {
        let mut rt = window();
        long_thread(&mut rt);
        find(&mut rt);
        assert!(rt.state.threads.find.as_ref().unwrap().edit.focused);
        type_words(&mut rt, "NEEDLE");
        assert_eq!(found(&rt), "2 of 2", "the newest match first, in any case");
        assert!(in_view(&rt), "the current match is marked and in view");
        press(&mut rt, Key::Enter);
        assert_eq!(found(&rt), "1 of 2", "around the end");
        assert!(rt.state.threads.get("t").unwrap().open.contains("fold:u0"), "the turn that folds it opens");
        assert!(in_view(&rt), "the match in the first turn scrolled into view");
        rt.key(KeyEvent { key: Key::Enter, mods: Mods { shift: true, ..Mods::default() } });
        settle(&mut rt);
        assert_eq!(found(&rt), "2 of 2");
        press(&mut rt, Key::Escape);
        assert!(rt.find(super::BAR).is_none());
        assert!(rt.find(super::CURRENT).is_none(), "the marks go with the bar");
        assert_eq!(rt.presented_focus_key(), Some(crate::keyboard::COMPOSER));
    }

    #[test]
    fn a_reply_that_arrives_counts_at_once() {
        let mut rt = window();
        find(&mut rt);
        type_words(&mut rt, "reply");
        assert_eq!(found(&rt), "1 of 1");
        get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "item", "item": { "type": "text", "id": "b", "text": "Another reply.", "done": true } } })));
        get(&mut rt, message(json!({ "type": "session.rows", "tabId": "t", "rows": [{ "type": "item", "id": "u" }, { "type": "item", "id": "a" }, { "type": "item", "id": "b" }] })));
        assert_eq!(found(&rt), "1 of 2");
    }
}
