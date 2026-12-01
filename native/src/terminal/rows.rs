//! A screen's rows as the view draws them, read from the terminal's grid.

use super::Size;
use super::colors::{Paint, paint};
use alacritty_terminal::Term;
use alacritty_terminal::event::EventListener;
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::color::Colors;
use alacritty_terminal::vte::ansi::{Color, NamedColor};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Underline {
    Single,
    Double,
    Curly,
    Dotted,
    Dashed,
}

/// How a cell looks, apart from its character.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Style {
    pub fg: Paint,
    /// None where the cell lets the terminal's ground show.
    pub bg: Option<Paint>,
    pub bold: bool,
    pub dim: bool,
    pub italic: bool,
    pub strike: bool,
    pub underline: Option<Underline>,
    /// The underline's colour, where it is not the text's.
    pub underline_color: Option<Paint>,
}

/// A run of cells with one style, by byte range of the row's text and by column.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub start: usize,
    pub end: usize,
    pub col: usize,
    pub cols: usize,
    pub style: Style,
}

/// A cell that draws on its own, by byte range of the row's text, with the columns it takes. A fallback font's
/// advance would move the columns after it.
#[derive(Clone, Debug, PartialEq)]
pub struct Pin {
    pub start: usize,
    pub end: usize,
    pub cols: usize,
}

/// One row as the view draws it: its text, the runs that style it, and the cells to pin to their columns.
/// Each cell that is not pinned is one character of the text.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Row {
    pub text: String,
    pub runs: Vec<Run>,
    pub pins: Vec<Pin>,
    /// The program's line runs on into the next row: the terminal wrapped it at the screen's edge.
    pub wraps: bool,
}

/// The rows the terminal shows.
pub fn read<T: EventListener>(term: &Term<T>, size: Size) -> Vec<Row> {
    let content = term.renderable_content();
    let offset = content.display_offset as i32;
    let mut rows = vec![Row::default(); size.rows];
    for cell in content.display_iter {
        let y = cell.point.line.0 + offset;
        if y < 0 || y as usize >= rows.len() || cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
            continue;
        }
        let row = &mut rows[y as usize];
        row.wraps |= cell.flags.contains(Flags::WRAPLINE);
        row.push(&cell, cell.point.column.0, style(&cell, content.colors));
    }
    rows
}

/// A cell of a row, as it draws.
pub struct RowCell<'a> {
    pub col: usize,
    pub cols: usize,
    pub glyph: &'a str,
    pub pinned: bool,
}

impl Row {
    /// The run that covers a column.
    pub fn run_at(&self, col: usize) -> Option<&Run> {
        self.runs.iter().find(|run| (run.col..run.col + run.cols).contains(&col))
    }

    /// The cells of one of the row's runs.
    pub fn cells(&self, run: &Run) -> impl Iterator<Item = RowCell<'_>> {
        let mut pins = self.pins[self.pins.partition_point(|pin| pin.start < run.start)..].iter().peekable();
        let (mut at, mut next, end) = (run.start, run.col, run.end);
        std::iter::from_fn(move || {
            let c = self.text[at..end].chars().next()?;
            let pin = pins.next_if(|pin| pin.start == at);
            let (to, cols) = pin.map_or((at + c.len_utf8(), 1), |pin| (pin.end, pin.cols));
            let cell = RowCell { col: next, cols, glyph: &self.text[at..to], pinned: pin.is_some() };
            (at, next) = (to, next + cols);
            Some(cell)
        })
    }

    fn push(&mut self, cell: &Cell, col: usize, style: Style) {
        let wide = cell.flags.contains(Flags::WIDE_CHAR);
        let cols = if wide { 2 } else { 1 };
        let start = self.text.len();
        let hidden = cell.flags.contains(Flags::HIDDEN);
        // A tab stays in the cell it was written to, for copying. It shows as an empty cell.
        let empty = hidden || cell.c.is_control();
        self.text.push(if empty { ' ' } else { cell.c });
        let marks = cell.zerowidth().filter(|_| !empty).unwrap_or_default();
        self.text.extend(marks);
        let end = self.text.len();
        if wide || !marks.is_empty() || !(empty || has_the_cell_s_advance(cell.c)) {
            self.pins.push(Pin { start, end, cols });
        }
        match self.runs.last_mut() {
            Some(run) if run.style == style => {
                run.end = end;
                run.cols += cols;
            }
            _ => self.runs.push(Run { start, end, col, cols, style }),
        }
    }
}

/// Whether a character's glyph is sure to be one cell wide: ASCII and Latin, which a code font draws itself. The
/// soft hyphen has no width of its own.
fn has_the_cell_s_advance(c: char) -> bool {
    matches!(c, ' '..='~' | '\u{a0}'..='\u{24f}') && c != '\u{ad}'
}

fn style(cell: &Cell, colors: &Colors) -> Style {
    let has = |flag| cell.flags.contains(flag);
    let (mut fg, mut bg) = (paint(colors, cell.fg), paint(colors, cell.bg));
    let ground = !has(Flags::INVERSE) && cell.bg == Color::Named(NamedColor::Background);
    if has(Flags::INVERSE) {
        std::mem::swap(&mut fg, &mut bg);
    }
    let underline = if has(Flags::DOUBLE_UNDERLINE) {
        Some(Underline::Double)
    } else if has(Flags::UNDERCURL) {
        Some(Underline::Curly)
    } else if has(Flags::DOTTED_UNDERLINE) {
        Some(Underline::Dotted)
    } else if has(Flags::DASHED_UNDERLINE) {
        Some(Underline::Dashed)
    } else {
        has(Flags::UNDERLINE).then_some(Underline::Single)
    };
    // A hidden cell shows its background alone.
    let shown = !has(Flags::HIDDEN);
    Style {
        fg,
        bg: (!ground).then_some(bg),
        bold: has(Flags::BOLD),
        dim: has(Flags::DIM),
        italic: has(Flags::ITALIC),
        strike: shown && has(Flags::STRIKEOUT),
        underline: underline.filter(|_| shown),
        underline_color: cell.underline_color().map(|color| paint(colors, color)),
    }
}
