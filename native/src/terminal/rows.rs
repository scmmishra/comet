use super::Size;
use super::colors::{Paint, background, foreground, paint};
use super::ghostty::*;
use super::vt::{Colors, RawCell, Reader, Vt};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Underline {
    Single,
    Double,
    Curly,
    Dotted,
    Dashed,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Style {
    pub fg: Paint,
    pub bg: Option<Paint>,
    pub bold: bool,
    pub dim: bool,
    pub italic: bool,
    pub strike: bool,
    pub underline: Option<Underline>,
    pub underline_color: Option<Paint>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub start: usize,
    pub end: usize,
    pub col: usize,
    pub cols: usize,
    pub style: Style,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Pin {
    pub start: usize,
    pub end: usize,
    pub cols: usize,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Row {
    pub text: String,
    pub runs: Vec<Run>,
    pub pins: Vec<Pin>,
    pub wraps: bool,
}

struct Rows<'a> {
    colors: &'a Colors,
    plain: Style,
    rows: Vec<Row>,
    col: usize,
}

impl Reader for Rows<'_> {
    fn row(&mut self, wraps: bool) {
        self.rows.push(Row { wraps, ..Row::default() });
        self.col = 0;
    }

    fn cell(&mut self, cell: RawCell<'_>) {
        let col = self.col;
        self.col += 1;
        // The second half of a wide character, and the cell a wide character left blank at the end of a row as it
        // wrapped, are none of the text.
        if cell.wide == GHOSTTY_CELL_WIDE_SPACER_TAIL || cell.wide == GHOSTTY_CELL_WIDE_SPACER_HEAD {
            return;
        }
        let style = cell.style.map_or(self.plain, |style| self.style(&style));
        let Some(row) = self.rows.last_mut() else { return };
        let hidden = cell.style.is_some_and(|style| style.invisible);
        row.push(if hidden { "" } else { cell.text }, col, cell.wide == GHOSTTY_CELL_WIDE_WIDE, style);
    }
}

impl Rows<'_> {
    fn style(&self, style: &GhosttyStyle) -> Style {
        let (mut fg, mut bg) = (paint(self.colors, style.fg_color).unwrap_or(self.plain.fg), paint(self.colors, style.bg_color));
        if style.inverse {
            let ground = bg.unwrap_or_else(|| background(self.colors));
            bg = Some(fg);
            fg = ground;
        }
        let underline = match style.underline {
            GHOSTTY_SGR_UNDERLINE_SINGLE => Some(Underline::Single),
            GHOSTTY_SGR_UNDERLINE_DOUBLE => Some(Underline::Double),
            GHOSTTY_SGR_UNDERLINE_CURLY => Some(Underline::Curly),
            GHOSTTY_SGR_UNDERLINE_DOTTED => Some(Underline::Dotted),
            GHOSTTY_SGR_UNDERLINE_DASHED => Some(Underline::Dashed),
            _ => None,
        };
        let shown = !style.invisible;
        Style {
            fg,
            bg,
            bold: style.bold,
            dim: style.faint,
            italic: style.italic,
            strike: shown && style.strikethrough,
            underline: underline.filter(|_| shown),
            underline_color: paint(self.colors, style.underline_color),
        }
    }
}

pub fn read(vt: &Vt, colors: &Colors, size: Size) -> Vec<Row> {
    let plain = Style { fg: foreground(colors), bg: None, bold: false, dim: false, italic: false, strike: false, underline: None, underline_color: None };
    let mut rows = Rows { colors, plain, rows: Vec::with_capacity(size.rows), col: 0 };
    vt.read(&mut rows);
    rows.rows.resize(size.rows, Row::default());
    rows.rows
}

pub struct RowCell<'a> {
    pub col: usize,
    pub cols: usize,
    pub glyph: &'a str,
    pub pinned: bool,
}

impl Row {
    pub fn run_at(&self, col: usize) -> Option<&Run> {
        self.runs.iter().find(|run| (run.col..run.col + run.cols).contains(&col))
    }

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

    fn push(&mut self, glyph: &str, col: usize, wide: bool, style: Style) {
        let cols = if wide { 2 } else { 1 };
        let start = self.text.len();
        let mut chars = glyph.chars();
        let first = chars.next().filter(|c| !c.is_control());
        self.text.push(first.unwrap_or(' '));
        if first.is_some() {
            self.text.extend(chars);
        }
        let end = self.text.len();
        if wide || end - start > first.map_or(1, char::len_utf8) || !first.is_none_or(has_the_cell_s_advance) {
            self.pins.push(Pin { start, end, cols });
        }
        match self.runs.last_mut() {
            Some(run) if run.style == style && run.col + run.cols == col => {
                run.end = end;
                run.cols += cols;
            }
            _ => self.runs.push(Run { start, end, col, cols, style }),
        }
    }
}

fn has_the_cell_s_advance(c: char) -> bool {
    matches!(c, ' '..='~' | '\u{a0}'..='\u{24f}') && c != '\u{ad}'
}
