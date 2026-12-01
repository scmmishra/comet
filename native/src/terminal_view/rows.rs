//! A screen's rows on Rune's grid.

use super::Terminals;
use super::cell::Cell;
use super::lines::Cells;
use super::cell_art;
use crate::terminal::{Cursor, Paint, Pin, Row, RowCell, Run, Shown, Style};
use crate::theme::TerminalColors;
use alacritty_terminal::vte::ansi::Rgb;
use rune::{Color, GridRow, Shape, Span, TextStyle};
use std::rc::Rc;

const BOLD: f32 = 700.0;
/// How much of its colour a match keeps, and the match that is selected.
const FOUND: f32 = 0.25;
const FOUND_HERE: f32 = 0.6;
/// How much of its colour dim text keeps.
const DIM: f32 = 0.55;

pub fn rgb(c: Rgb) -> Color {
    let part = |v: u8| rune::color::srgb_decode(v as f32 / 255.0);
    Color { r: part(c.r), g: part(c.g), b: part(c.b), a: 1.0 }
}

/// What a row draws in, beside its own text and styles.
#[derive(Clone, Copy, PartialEq)]
pub struct Look {
    pub colors: TerminalColors,
    /// The selection, over the cells' own backgrounds, faint enough to read the text through.
    pub tint: Color,
    /// The matches of a search, before `FOUND`.
    pub found: Color,
    pub cell: Cell,
}

impl Look {
    pub fn color(&self, paint: Paint) -> Color {
        match paint {
            Paint::Foreground => self.colors.fg,
            Paint::Background => self.colors.bg,
            Paint::Named(i) => self.colors.named[i as usize],
            Paint::Rgb(c) => rgb(c),
        }
    }

    fn ground(&self, style: &Style) -> Color {
        style.bg.map_or(self.colors.bg, |bg| self.color(bg))
    }

    fn text(&self, style: &Style) -> Color {
        let (color, ground) = (self.color(style.fg), self.ground(style));
        // A colour of the program's own stays as it is, and so does text in its ground's colour, which hides it.
        let color = if matches!(style.fg, Paint::Rgb(_)) || color == ground { color } else { self.colors.readable(color, ground) };
        self.dimmed(color, style)
    }

    /// What a drawn character takes: the colour itself. It is no text to read, and a bar in two colours must keep
    /// them apart.
    fn art(&self, style: &Style) -> Color {
        self.dimmed(self.color(style.fg), style)
    }

    /// Dim is a mix with the ground, not a transparent colour, which would show where two strokes cross. The mix is
    /// as the eye sees it, so dim text is as faint in light as in dark.
    fn dimmed(&self, color: Color, style: &Style) -> Color {
        if !style.dim {
            return color;
        }
        let (text, ground) = (color.to_oklab(), self.ground(style).to_oklab());
        Color::from_oklab(std::array::from_fn(|i| ground[i] + (text[i] - ground[i]) * DIM))
    }
}

/// What is marked in a row, by first and last column: the selection, and the matches of a search.
#[derive(Clone, Debug, Default, PartialEq)]
struct Marks {
    selected: Option<(usize, usize)>,
    found: Vec<(usize, usize)>,
}

/// A row as last given to the grid, with what it was built from. The grid shapes a row again only when
/// it gets a new `GridRow`, so an unchanged row hands back the same one.
pub struct BuiltRow {
    version: u64,
    marks: Marks,
    look: Look,
    row: Rc<GridRow>,
}

#[cfg(test)]
impl BuiltRow {
    pub fn row(&self) -> Rc<GridRow> {
        self.row.clone()
    }
}

impl Terminals {
    /// Terminal `id`'s rows for the grid, built again only where a row, its selection or the theme changed.
    pub(super) fn grid_rows(&self, id: &str, shown: &Shown, look: Look) -> Vec<Rc<GridRow>> {
        let mut built = self.built.borrow_mut();
        let built = built.entry(id.to_owned()).or_default();
        built.truncate(shown.rows.len());
        shown
            .rows
            .iter()
            .enumerate()
            .map(|(y, row)| {
                let version = shown.versions[y];
                let selected = shown.selection.iter().find(|s| s.0 == y).map(|&(_, from, to)| (from, to));
                let marks = Marks { selected, found: shown.matches.iter().filter(|m| m.row == y).map(|m| (m.from, m.to)).collect() };
                match built.get(y) {
                    Some(b) if (b.version, &b.marks, b.look) == (version, &marks, look) => b.row.clone(),
                    _ => {
                        let fresh = BuiltRow { version, look, row: Rc::new(grid_row(row, &marks, look)), marks };
                        let out = fresh.row.clone();
                        if y < built.len() { built[y] = fresh } else { built.push(fresh) }
                        out
                    }
                }
            })
            .collect()
    }
}

/// One row for the grid: its text, the cells and the vectors over it, and its background runs with the selection
/// over them.
fn grid_row(row: &Row, marks: &Marks, look: Look) -> GridRow {
    let drawn = Drawn::of(row, look);
    let mut g = GridRow::new(drawn.text, drawn.spans, look.cell.font).wraps(row.wraps).shape(drawn.shape);
    for (start, end, color) in fills(row, marks, look) {
        g = g.fill(start, end, color);
    }
    for (col, cols, glyph, font, color) in drawn.cells {
        g = g.cell(col as u16, cols as u16, glyph, font, color);
    }
    g
}

/// What the cursor draws in: its own colour, unless that does not show on the cell it is in, as on reverse video.
pub fn cursor_paint(row: &Row, at: Cursor, look: Look) -> Paint {
    let paint = at.color.map_or(Paint::Foreground, Paint::Rgb);
    let on = row.run_at(at.col).map_or(look.colors.bg, |run| look.ground(&run.style));
    let shows = look.colors.readable(look.color(paint), on);
    if shows == look.color(paint) {
        paint
    } else if shows == look.colors.bg {
        Paint::Background
    } else {
        Paint::Foreground
    }
}

/// The block cursor's cell as a row of its own: the cursor's colour, and the character under it over that.
pub fn cursor_row(row: &Row, at: Cursor, look: Look) -> GridRow {
    grid_row(&under_cursor(row, at, look), &Marks::default(), look)
}

fn under_cursor(row: &Row, at: Cursor, look: Look) -> Row {
    let Some(run) = row.run_at(at.col) else { return Row::default() };
    let text = row.cells(run).find(|cell| cell.col + cell.cols > at.col).map_or("", |cell| cell.glyph).to_owned();
    let bg = cursor_paint(row, at, look);
    let fg = if bg == Paint::Background { Paint::Foreground } else { Paint::Background };
    let (cols, end) = (at.cols, text.len());
    Row { text, runs: vec![Run { start: 0, end, col: 0, cols, style: Style { fg, bg: Some(bg), dim: false, underline_color: None, ..run.style } }], pins: vec![Pin { start: 0, end, cols }], wraps: false }
}

/// What a row draws: the text of the cells that are sure to fit, the cells pinned to their columns, and the lines
/// under and through both.
#[derive(Default)]
struct Drawn<'a> {
    text: String,
    spans: Vec<Span>,
    shape: Shape,
    cells: Vec<(usize, usize, &'a str, TextStyle, Color)>,
}

impl<'a> Drawn<'a> {
    fn of(row: &'a Row, look: Look) -> Drawn<'a> {
        let mut drawn = Drawn { text: String::with_capacity(row.text.len()), ..Drawn::default() };
        let cols = row.runs.last().map_or(0, |run| run.col + run.cols);
        for run in &row.runs {
            drawn.run(row, run, cols, look);
        }
        drawn
    }

    fn run(&mut self, row: &'a Row, run: &Run, row_cols: usize, look: Look) {
        let (color, art, style) = (look.text(&run.style), look.art(&run.style), &run.style);
        let from = self.text.len();
        for RowCell { col, cols, glyph, pinned } in row.cells(run) {
            // Rune clips a row's text to the row, and gives that clip the pane's round corners. They would cut the
            // first and the last column of every row. A pinned cell has no clip of its own.
            let at_the_edge = col == 0 || col + cols == row_cols;
            if pinned || (at_the_edge && glyph != " ") {
                self.text.extend(std::iter::repeat_n(' ', cols));
                let mut chars = glyph.chars();
                let alone = chars.next().filter(|_| chars.next().is_none());
                if !alone.is_some_and(|c| cell_art::draw(&mut self.shape, c, col, look.cell, art)) {
                    self.cells.push((col, cols, glyph, cell_font(style, look.cell.font), color));
                }
            } else {
                self.text.push_str(glyph);
            }
        }
        self.spans.push(Span { weight: style.bold.then_some(BOLD), italic: style.italic, ..Span::new(from, self.text.len()).color(color) });
        let place = Cells { col: run.col, cols: run.cols, cell: look.cell };
        if let Some(kind) = style.underline {
            self.shape = place.underline(std::mem::take(&mut self.shape), kind, style.underline_color.map_or(color, |c| look.color(c)));
        }
        if style.strike {
            self.shape = place.strike(std::mem::take(&mut self.shape), color);
        }
    }
}

/// A pinned cell's font.
fn cell_font(style: &Style, font: TextStyle) -> TextStyle {
    TextStyle { weight: if style.bold { BOLD } else { font.weight }, italic: style.italic, ..font }
}

/// The columns to fill under the text: each run's background, then the matches and the selection over them.
fn fills(row: &Row, marks: &Marks, look: Look) -> Vec<(u16, u16, Color)> {
    let columns = |(from, to): (usize, usize), color| (from as u16, to as u16 + 1, color);
    let backgrounds = row.runs.iter().filter_map(|r| r.style.bg.map(|bg| (r.col as u16, (r.col + r.cols) as u16, look.color(bg))));
    let found = marks.found.iter().map(|&at| columns(at, look.found.alpha(if marks.selected == Some(at) { FOUND_HERE } else { FOUND })));
    backgrounds.chain(found).chain(marks.selected.map(|at| columns(at, look.tint))).collect()
}

#[cfg(test)]
mod tests {
    use super::super::tests::comet;
    use super::*;
    use crate::shell::Comet;
    use crate::terminal::{Spot, Underline};

    fn look(dark: bool) -> Look {
        Look { colors: crate::theme::terminal_colors(dark), tint: Color { r: 0.0, g: 0.0, b: 1.0, a: 0.1 }, found: rune::Color::BLACK, cell: Cell { width: 10.0, height: 20.0, scale: 2.0, ..Cell::default() } }
    }

    fn row(output: &str) -> Row {
        comet(output.as_bytes()).terminals.screens["t"].shown().rows[0].clone()
    }

    fn style_of(output: &str) -> Style {
        row(output).runs[0].style
    }

    #[test]
    fn reverse_video_swaps_the_cell_s_colours() {
        let plain = row("\x1b[7mmenu\x1b[0m x");
        assert_eq!((plain.runs[0].style.fg, plain.runs[0].style.bg), (Paint::Background, Some(Paint::Foreground)));
        assert_eq!(fills(&plain, &Marks::default(), look(true))[0], (0, 4, look(true).colors.fg), "the theme's text colour fills behind the text");
        let on_blue = style_of("\x1b[44;7mx");
        assert_eq!((on_blue.fg, on_blue.bg), (Paint::Named(4), Some(Paint::Foreground)));
        let of_red = style_of("\x1b[31;7mx");
        assert_eq!((of_red.fg, of_red.bg), (Paint::Background, Some(Paint::Named(1))));
    }

    #[test]
    fn every_style_a_program_sets_reaches_the_row() {
        assert!(style_of("\x1b[2mx").dim && style_of("\x1b[9mx").strike);
        for (code, kind) in [("4", Underline::Single), ("4:2", Underline::Double), ("4:3", Underline::Curly), ("4:4", Underline::Dotted), ("4:5", Underline::Dashed)] {
            assert_eq!(style_of(&format!("\x1b[{code}mx")).underline, Some(kind), "{code}");
        }
        assert_eq!(style_of("\x1b[4;58;2;255;0;0mx").underline_color, Some(Paint::Rgb(Rgb { r: 255, g: 0, b: 0 })));
        let hidden = row("\x1b[8;4;9;41msecret");
        assert!(!hidden.text.contains("secret"), "hidden text does not draw");
        assert_eq!((hidden.runs[0].style.underline, hidden.runs[0].style.strike, hidden.runs[0].style.bg), (None, false, Some(Paint::Named(1))));
        let dim = Style { dim: true, ..style_of("x") };
        assert!(look(true).text(&dim).luminance() < look(true).colors.fg.luminance());
    }

    #[test]
    fn a_glyph_that_may_not_fit_its_cell_is_pinned_to_its_column() {
        let pins = |output: &str| row(output).pins.iter().map(|pin| row(output).text[pin.start..pin.end].to_owned()).collect::<Vec<_>>();
        assert_eq!(pins("a \u{23bf} \u{28f7} b"), ["\u{23bf}", "\u{28f7}"]);
        assert!(pins("plain caf\u{e9} -> \u{fc}").is_empty(), "ASCII and Latin fit");
        assert_eq!(pins("cafe\u{301}"), ["e\u{301}"], "a mark stays on its letter");
        assert_eq!(row("a\tb").text.trim_end(), "a       b", "a tab takes no room of its own");
    }

    #[test]
    fn the_first_and_last_columns_are_pinned_out_of_the_row_s_clip() {
        let shown = |output: &str| {
            let row = row(output);
            let drawn = Drawn::of(&row, look(true));
            (drawn.text, drawn.cells.iter().map(|c| (c.0, c.2.to_owned())).collect::<Vec<_>>())
        };
        assert_eq!(shown("abcdefghijklmnopqrst"), (" bcdefghijklmnopqrs ".to_owned(), vec![(0, "a".to_owned()), (19, "t".to_owned())]));
        assert!(shown(" b").1.is_empty(), "an empty cell has nothing to cut");
    }

    #[test]
    fn the_block_cursor_draws_the_character_under_it_in_the_ground_s_colour() {
        let mut s = comet("a\u{65e5}b\x1b[2 q\x1b[3D".as_bytes());
        let screen = s.terminals.screens.get_mut("t").unwrap();
        let under = {
            let shown = screen.shown();
            under_cursor(&shown.rows[0], shown.cursor.unwrap(), look(true))
        };
        assert_eq!((under.text.as_str(), under.runs[0].cols), ("\u{65e5}", 2));
        assert_eq!((under.runs[0].style.fg, under.runs[0].style.bg), (Paint::Background, Some(Paint::Foreground)));
        screen.feed(b"\r\x1b[7mx\x1b[0m\r");
        let shown = screen.shown();
        assert_eq!(cursor_paint(&shown.rows[0], shown.cursor.unwrap(), look(true)), Paint::Background, "it shows on reverse video");
    }

    #[test]
    fn a_wide_character_keeps_its_weight_and_slant() {
        let wide = row("\x1b[1;3m\u{65e5}x");
        assert_eq!(wide.pins.len(), 1);
        let font = cell_font(&wide.runs[0].style, look(true).cell.font);
        assert!(font.weight == BOLD && font.italic);
    }

    #[test]
    fn a_row_is_built_again_only_when_it_its_selection_or_the_theme_changes() {
        let mut s = comet(b"one\r\ntwo");
        let rows = |s: &Comet, look: Look| s.terminals.grid_rows("t", &s.terminals.screens["t"].shown(), look);
        let first = rows(&s, look(true));
        assert!(first.iter().zip(rows(&s, look(true))).all(|(a, b)| Rc::ptr_eq(a, &b)), "an unchanged screen hands back the same rows");
        s.terminals.screens.get_mut("t").unwrap().feed(b"!");
        let typed = rows(&s, look(true));
        assert!(Rc::ptr_eq(&first[0], &typed[0]) && !Rc::ptr_eq(&first[1], &typed[1]), "only the row typed into is new");
        s.terminals.screens.get_mut("t").unwrap().select_from(Spot { col: 0, row: 0, right: false }, 2);
        let selected = rows(&s, look(true));
        assert!(!Rc::ptr_eq(&typed[0], &selected[0]) && Rc::ptr_eq(&typed[1], &selected[1]), "only the selected row is new");
        let light = rows(&s, look(false));
        assert!(!Rc::ptr_eq(&selected[1], &light[1]), "a theme change builds every row again");
    }
}
