use super::vt::{At, Range, Vt};
use super::{Cells, Screen, Size};

pub struct Find {
    words: String,
    // Ghostty matches ASCII letters in any case. Words with a capital match only as written, so Comet checks each.
    exact: bool,
    done: bool,
    // Every match, oldest first, as the last whole search found them.
    found: Option<Vec<Range>>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Found {
    pub total: usize,
    pub current: Option<usize>,
}

impl Find {
    fn keeps(&self, vt: &Vt, range: &Range) -> bool {
        !self.exact || vt.text(*range, false).as_deref() == Some(self.words.as_str())
    }

    fn matches(&self, vt: &Vt, near: bool) -> Vec<Range> {
        vt.matches(near).into_iter().filter(|range| self.keeps(vt, range)).collect()
    }

    pub fn on_screen(&self, vt: &Vt, size: Size) -> Vec<Cells> {
        let top = vt.scrollbar().offset as usize;
        let mut cells = Vec::new();
        for found in self.matches(vt, true) {
            for row in found.start.row..=found.end.row {
                let Some(shown) = row.checked_sub(top).filter(|&row| row < size.rows) else { continue };
                let from = if row == found.start.row { found.start.col } else { 0 };
                let to = if row == found.end.row { found.end.col } else { size.cols - 1 };
                cells.push(Cells { row: shown, from, to });
            }
        }
        cells
    }
}

impl Screen {
    // The first slice runs at once, so the matches near the end of the output are there to step to.
    pub fn find(&mut self, words: &str) {
        self.vt.search(words);
        let exact = words.chars().any(|c| c.is_ascii_uppercase());
        self.find = (!words.is_empty()).then(|| Find { words: words.to_owned(), exact, done: false, found: None });
        self.find_more();
        self.stale.set(true);
    }

    // Output came, so the search goes on over it. The count stays until it is done.
    pub fn find_again(&mut self) {
        if let Some(find) = &mut self.find {
            find.done = false;
        }
    }

    pub fn find_more(&mut self) -> bool {
        if self.find.is_none() || !self.vt.search_more() {
            return false;
        }
        let found = self.find.as_ref().map(|find| find.matches(&self.vt, false));
        if let Some(find) = &mut self.find {
            (find.done, find.found) = (true, found);
        }
        self.stale.set(true);
        true
    }

    // A search runs over one terminal, so a screen that takes another starts it again.
    pub(super) fn find_anew(&mut self) {
        if let Some(words) = self.find.take().map(|find| find.words) {
            self.find(&words);
        }
    }

    pub fn find_is_done(&self) -> bool {
        self.find.as_ref().is_none_or(|find| find.done)
    }

    pub fn found(&self) -> Option<Found> {
        let find = self.find.as_ref()?;
        let found = find.found.as_ref()?;
        let selected = self.selected_range().filter(|_| find.done);
        let current = selected.and_then(|selected| found.binary_search_by_key(&selected.start, |m| m.start).ok().filter(|&at| found[at] == selected)).map(|at| at + 1);
        Some(Found { total: found.len(), current })
    }

    // Selects the match after the selection, or after the edge of the view without one, and shows it. Says whether
    // it knows the answer, which it may not until the search is done.
    pub fn find_next(&mut self, forward: bool, here: bool) -> bool {
        let Some(find) = &self.find else { return true };
        let top = self.vt.scrollbar().offset as usize;
        let edge = if forward { At { row: top, col: 0 } } else { At { row: top + self.size.rows - 1, col: self.size.cols - 1 } };
        let selected = self.selected_range().map(|range| range.start);
        let (from, here) = (selected.unwrap_or(edge), here || selected.is_none());
        let matches = match &find.found {
            Some(found) if find.done => found.clone(),
            _ => find.matches(&self.vt, false),
        };
        let found = if forward {
            let at = matches.partition_point(|m| m.start < from || (!here && m.start == from));
            matches.get(at).or(matches.first().filter(|_| find.done))
        } else {
            let at = matches.partition_point(|m| m.start < from || (here && m.start == from));
            at.checked_sub(1).and_then(|at| matches.get(at)).or(matches.last().filter(|_| find.done))
        };
        let known = find.done || found.is_some();
        if let Some(&found) = found {
            self.selecting = None;
            self.vt.select(Some(found));
            if self.shown_row(found.start.row).is_none() {
                self.vt.scroll_to(found.start.row.saturating_sub(self.size.rows / 2));
            }
            self.stale.set(true);
        }
        known
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn searched(output: &str, words: &str) -> Screen {
        let mut screen = Screen::new(Size { cols: 20, rows: 4 });
        screen.feed(output.as_bytes());
        screen.find(words);
        while !screen.find_is_done() {
            screen.find_more();
        }
        screen
    }

    fn found(screen: &Screen) -> (usize, Option<usize>) {
        screen.found().map(|f| (f.total, f.current)).expect("a whole search")
    }

    #[test]
    fn it_goes_from_match_to_match_and_around() {
        let mut screen = searched("one\r\ntwo one\r\nthree\r\nfour\r\nfive\r\none\r\n", "one");
        assert_eq!(found(&screen), (3, None));
        for (forward, current) in [(false, 3), (false, 2), (false, 1), (false, 3), (true, 1), (true, 2)] {
            assert!(screen.find_next(forward, false));
            assert_eq!(found(&screen), (3, Some(current)));
        }
        assert_eq!(screen.selected_text().as_deref(), Some("one"));
        assert!(screen.shown().matches.contains(&Cells { row: screen.shown().selection[0].0, from: 4, to: 6 }), "it shows");
    }

    #[test]
    fn words_match_as_written_over_wraps_and_in_any_case_until_a_capital() {
        for (output, words, total) in [
            ("a.b axb", "a.b", 1),
            ("(x) [y]-{z}", "(x) [y]-{z}", 1),
            ("Error error ERROR", "error", 3),
            ("Error error ERROR", "Error", 1),
            ("123456789012345678needle", "needle", 1),
            ("caf\u{e9} \u{65e5}\u{672c}", "\u{e9} \u{65e5}\u{672c}", 1),
            ("none", "zzz", 0),
            ("a <b>", "<b>", 1),
            ("Error code", "Error ", 1),
        ] {
            assert_eq!(found(&searched(output, words)).0, total, "{words}");
        }
        assert_eq!(searched("x", "").found(), None);
    }

    #[test]
    fn a_long_history_is_searched_in_slices_and_near_matches_come_at_once() {
        let mut screen = Screen::new(Size { cols: 120, rows: 4 });
        screen.feed(("needle\r\n".to_owned() + &"line\r\n".repeat(3000) + "needle\r\n").as_bytes());
        screen.find("needle");
        assert!(screen.find_next(false, true), "one is near");
        assert!(screen.found().is_none());
        let slices = std::iter::repeat_with(|| screen.find_more()).take_while(|done| !done).count();
        assert!(slices > 0);
        assert_eq!(found(&screen), (2, Some(2)));
        screen.find_again();
        assert_eq!(found(&screen), (2, None), "the count stays while it searches again");
    }
}
