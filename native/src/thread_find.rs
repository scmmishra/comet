use crate::find::{FindKey, step};
use crate::protocol::{ThreadItem, ThreadRow};
use crate::shell::Comet;
use rune::{El, KeyEvent, TextEdit, Tx};
use rune_kit::Kit;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::ops::Range;

const FIELD: &str = "find-in-thread";
const BAR: &str = "thread-find-bar";
pub const CURRENT: &str = "find-current";
const INSET: f32 = 8.0;

type ItemMatchCache = HashMap<String, (u64, Vec<Vec<Range<usize>>>)>;

pub struct ThreadFind {
    tab: String,
    edit: TextEdit,
    matches: Vec<Found>,
    by_item: HashMap<String, Vec<usize>>,
    item_cache: ItemMatchCache,
    cached_query: String,
    current: Option<usize>,
    of: u64,
}

#[derive(Hash)]
struct Found {
    item: String,
    row: String,
    fold: Option<String>,
    ranges: Vec<Range<usize>>,
}

fn item_matches(item: &ThreadItem, query: &str) -> Vec<Vec<Range<usize>>> {
    match item {
        ThreadItem::User { text, .. } if item.is_message() => rune_kit::search::Fold::default().find(text, query).into_iter().map(|r| vec![r]).collect(),
        ThreadItem::Text { text, done, .. } => crate::reply::find(text, *done, query),
        _ => Vec::new(),
    }
}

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

    fn open_thread_find(&mut self, tx: &mut Tx) {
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

    fn thread_find_words(&mut self, tx: &mut Tx) {
        self.refind();
        let Some(find) = &mut self.threads.find else { return };
        find.current = find.matches.len().checked_sub(1);
        self.show_current(tx);
    }

    fn thread_find_step(&mut self, forward: bool, tx: &mut Tx) {
        let Some(find) = &mut self.threads.find else { return };
        find.current = step(find.current, find.matches.len(), forward);
        self.show_current(tx);
    }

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

    fn show_current(&mut self, tx: &mut Tx) {
        let Some(find) = &self.threads.find else { return };
        let Some(found) = find.current.and_then(|at| find.matches.get(at)) else { return };
        let (tab, row, fold) = (find.tab.clone(), found.row.clone(), found.fold.clone());
        if let Some(fold) = fold {
            self.threads.get_mut(&tab).open.insert(fold);
        }
        tx.scroll_center(format!("{}/{CURRENT}", crate::thread_view::row_key(&tab, &row)));
    }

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

    pub fn thread_find_key(&mut self, event: &KeyEvent, tx: &mut Tx) -> bool {
        match FindKey::of(event) {
            Some(FindKey::Open) => self.open_thread_find(tx),
            Some(FindKey::Step { forward }) if self.workspace.active.as_deref().is_some_and(|tab| self.thread_find(tab).is_some()) => self.thread_find_step(forward, tx),
            _ => return false,
        }
        true
    }
}

pub fn marks(s: &Comet, tab: &str, id: &str) -> Vec<(Vec<Range<usize>>, bool)> {
    let Some(find) = s.thread_find(tab) else { return Vec::new() };
    let Some(indices) = find.by_item.get(id) else { return Vec::new() };
    indices.iter().map(|&at| (find.matches[at].ranges.clone(), find.current == Some(at))).collect()
}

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

pub fn over_lane(bar: El, lane: Option<crate::cards::Lane>) -> El {
    crate::thread_view::in_lane(rune::row().w_full().justify_end().child(bar), lane).key("thread-find").pin(Some(0.0), Some(INSET), Some(0.0), None)
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{click, get, message, press, settle, type_words, window};
    use crate::shell::Comet;
    use rune::{Key, KeyEvent, Mods, Runtime};
    use serde_json::json;

    fn find(rt: &mut Runtime<Comet>) {
        rt.key(KeyEvent { key: Key::Command('f'), mods: Mods { cmd: true, ..Mods::default() } });
        settle(rt);
    }

    fn found(rt: &Runtime<Comet>) -> String {
        rt.elements().into_iter().find(|e| e.role == "status" && e.path.contains(super::BAR)).and_then(|e| e.label).unwrap_or_default()
    }

    fn in_view(rt: &Runtime<Comet>) -> bool {
        let Some((_, y)) = rt.find(super::CURRENT) else { return false };
        let ([_, top, _, height], _) = rt.presented("thread-t").expect("the thread shows");
        (top..top + height).contains(&y)
    }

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

    fn next(rt: &mut Runtime<Comet>, shift: bool) {
        rt.key(KeyEvent { key: Key::Command('g'), mods: Mods { cmd: true, shift, ..Mods::default() } });
        settle(rt);
    }

    #[test]
    fn command_g_steps_from_the_bar_the_thread_and_the_composer_while_the_bar_is_open() {
        let mut rt = window();
        long_thread(&mut rt);
        next(&mut rt, false);
        assert!(rt.find(super::BAR).is_none(), "with no search there is nothing to step through");
        find(&mut rt);
        type_words(&mut rt, "question");
        assert_eq!(found(&rt), "40 of 40");
        next(&mut rt, false);
        assert_eq!(found(&rt), "1 of 40", "around the end");
        next(&mut rt, true);
        assert_eq!(found(&rt), "40 of 40");
        for (from, wanted) in [("thread-t", "39 of 40"), (crate::keyboard::COMPOSER, "38 of 40")] {
            click(&mut rt, from);
            next(&mut rt, true);
            assert_eq!(found(&rt), wanted, "after a click in {from}");
            assert!(in_view(&rt));
        }
        rt.update(|s, _| s.edit(|w| w.active = Some("u".into())));
        next(&mut rt, true);
        rt.update(|s, _| s.edit(|w| w.active = Some("t".into())));
        settle(&mut rt);
        assert_eq!(found(&rt), "38 of 40", "another tab's thread is not the one it searches");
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
