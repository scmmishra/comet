
use super::{Asked, Cells, Screen, Size};
use alacritty_terminal::Term;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Boundary, Column, Direction, Line, Point, Side};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::search::{Match, RegexIter, RegexSearch};

const SLICE: i32 = 1000;
const AROUND: i32 = 3;

const PATTERN_MARKS: &str = "\\.+*?()|[]{}^$";

pub struct Find {
    regex: RegexSearch,
    matches: Vec<Match>,
    next: Option<Line>,
    total: Option<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Found {
    pub total: usize,
    pub current: Option<usize>,
}

impl Find {
    fn new(words: &str, top: Line) -> Option<Find> {
        let regex = RegexSearch::new(&escaped(words)).ok()?;
        Some(Find { regex, matches: Vec::new(), next: Some(top), total: None })
    }

    pub fn on_screen(&mut self, term: &Term<Asked>, size: Size) -> Vec<Cells> {
        let offset = term.grid().display_offset() as i32;
        let line = |line: i32| Line(line.clamp(term.topmost_line().0, term.bottommost_line().0));
        let start = Point::new(line(-offset - AROUND), Column(0));
        let end = Point::new(line(size.rows as i32 - 1 - offset + AROUND), term.last_column());
        let mut cells = Vec::new();
        for found in RegexIter::new(start, end, Direction::Right, term, &mut self.regex) {
            for line in found.start().line.0..=found.end().line.0 {
                let row = line + offset;
                if (0..size.rows as i32).contains(&row) {
                    let from = if line == found.start().line.0 { found.start().column.0 } else { 0 };
                    let to = if line == found.end().line.0 { found.end().column.0 } else { term.last_column().0 };
                    cells.push(Cells { row: row as usize, from, to });
                }
            }
        }
        cells
    }

    fn search_slice(&mut self, term: &Term<Asked>) -> bool {
        let Some(top) = self.next else { return false };
        let (last, longest) = (term.bottommost_line(), Line(top.0 + 2 * SLICE));
        let mut end = Line((top.0 + SLICE - 1).min(last.0));
        while end < last && end < longest && term.grid()[end][term.last_column()].flags.contains(Flags::WRAPLINE) {
            end.0 += 1;
        }
        let (from, to) = (Point::new(top, Column(0)), Point::new(end, term.last_column()));
        self.matches.extend(RegexIter::new(from, to, Direction::Right, term, &mut self.regex));
        self.next = (end < last).then(|| Line(end.0 + 1));
        if self.next.is_none() {
            self.total = Some(self.matches.len());
        }
        self.next.is_none()
    }

    fn done(&self) -> bool {
        self.next.is_none()
    }

    fn nearest(&self, from: Point, forward: bool, here: bool) -> Option<&Match> {
        if forward {
            let at = self.matches.partition_point(|m| *m.start() < from || (!here && *m.start() == from));
            self.matches.get(at).or(self.matches.first())
        } else {
            let at = self.matches.partition_point(|m| *m.start() < from || (here && *m.start() == from));
            at.checked_sub(1).and_then(|at| self.matches.get(at)).or(self.matches.last())
        }
    }
}

impl Screen {
    pub fn find(&mut self, words: &str) {
        let top = self.term.grid().topmost_line();
        *self.find.get_mut() = if words.is_empty() { None } else { Find::new(words, top) };
        self.stale.set(true);
    }

    pub fn find_again(&mut self) {
        let top = self.term.grid().topmost_line();
        if let Some(find) = self.find.get_mut() {
            find.matches.clear();
            find.next = Some(top);
        }
    }

    pub fn find_more(&mut self) -> bool {
        self.find.get_mut().as_mut().is_some_and(|find| find.search_slice(&self.term))
    }

    pub fn find_is_done(&self) -> bool {
        self.find.borrow().as_ref().is_none_or(Find::done)
    }

    pub fn found(&self) -> Option<Found> {
        let find = self.find.borrow();
        let find = find.as_ref()?;
        let selected = self.selected_range().filter(|_| find.done());
        let current = selected.and_then(|(start, end)| {
            let at = find.matches.binary_search_by(|m| m.start().cmp(&start)).ok()?;
            (*find.matches[at].end() == end).then_some(at + 1)
        });
        Some(Found { total: find.total?, current })
    }

    pub fn find_next(&mut self, forward: bool, here: bool) -> bool {
        let top = -(self.history().offset as i32);
        let edge = if forward { Point::new(Line(top), Column(0)) } else { Point::new(Line(top + self.size.rows as i32 - 1), self.term.last_column()) };
        let selected = self.selected_range().map(|(start, _)| start);
        let (from, here) = (selected.unwrap_or(edge), here || selected.is_none());
        let Some(find) = self.find.get_mut() else { return true };
        let found = if find.done() {
            find.nearest(from, forward, here).cloned()
        } else {
            let at = if here { from } else if forward { step(&self.term, from, 1) } else { step(&self.term, from, -1) };
            let direction = if forward { Direction::Right } else { Direction::Left };
            self.term.search_next(&mut find.regex, at, direction, Side::Left, Some(SLICE as usize))
        };
        let known = find.done() || found.is_some();
        if let Some(found) = found {
            self.select_between((*found.start(), Side::Left), (*found.end(), Side::Right));
            let before = self.history().offset;
            self.term.scroll_to_point(*found.start());
            if self.history().offset > before {
                self.scroll(self.size.rows as i32 / 2);
            }
        }
        known
    }
}

fn step(term: &Term<Asked>, from: Point, by: i32) -> Point {
    if by > 0 { from.add(term, Boundary::None, 1) } else { from.sub(term, Boundary::None, 1) }
}

fn escaped(words: &str) -> String {
    let mut pattern = String::new();
    for c in words.chars() {
        if PATTERN_MARKS.contains(c) {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern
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
        ] {
            assert_eq!(found(&searched(output, words)).0, total, "{words}");
        }
        assert_eq!(searched("x", "").found(), None);
    }

    #[test]
    fn a_long_history_is_searched_in_slices_and_near_matches_come_at_once() {
        let mut screen = Screen::new(Size { cols: 20, rows: 4 });
        screen.feed(("needle\r\n".to_owned() + &"line\r\n".repeat(2500) + "needle\r\n").as_bytes());
        screen.find("needle");
        assert!(screen.find_next(false, true), "one is near");
        assert!(!screen.find_more() && screen.found().is_none());
        assert!(!screen.find_more());
        assert!(screen.find_more());
        assert_eq!(found(&screen), (2, Some(2)));
        screen.find_again();
        assert_eq!(found(&screen), (2, None), "the count stays while it searches again");
    }
}
