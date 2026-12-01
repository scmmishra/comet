//! A screen's rows on Rune's grid.

use super::{Terminals, font};
use crate::terminal::{FOREGROUND, Row, Screen};
use alacritty_terminal::vte::ansi::Rgb;
use rune::{Color, GridRow, Span, TextStyle};
use std::rc::Rc;

fn rgb(c: Rgb) -> Color {
    rune::color::hex(&format!("#{:02x}{:02x}{:02x}", c.r, c.g, c.b)).unwrap_or(Color::WHITE)
}

/// A cell's text colour: the theme's foreground draws in Comet's own ink.
fn fg_color(fg: Rgb, ink: Color) -> Color {
    if fg == FOREGROUND { ink } else { rgb(fg) }
}

/// The theme colours a row draws in.
#[derive(Clone, Copy, PartialEq)]
pub struct Look {
    pub ink: Color,
    /// The selection, over the cells' own backgrounds, faint enough to read the text through.
    pub tint: Color,
}

/// A row as last given to the grid, with what it was built from. The grid shapes a row again only when
/// it gets a new `GridRow`, so an unchanged row hands back the same one.
pub struct BuiltRow {
    version: u64,
    selected: Option<(usize, usize)>,
    look: Look,
    row: Rc<GridRow>,
}

impl Terminals {
    /// Terminal `id`'s rows for the grid, built again only where a row, its selection or the theme changed.
    pub(super) fn grid_rows(&self, id: &str, screen: &Screen, look: Look) -> Vec<Rc<GridRow>> {
        let mut built = self.built.borrow_mut();
        let built = built.entry(id.to_owned()).or_default();
        built.truncate(screen.rows.len());
        let f = font();
        screen
            .rows
            .iter()
            .enumerate()
            .map(|(y, row)| {
                let (version, selected) = (screen.versions[y], screen.selection.iter().find(|s| s.0 == y).map(|&(_, from, to)| (from, to)));
                match built.get(y) {
                    Some(b) if (b.version, b.selected, b.look) == (version, selected, look) => b.row.clone(),
                    _ => {
                        let fresh = BuiltRow { version, selected, look, row: Rc::new(grid_row(row, selected, f, look)) };
                        let out = fresh.row.clone();
                        if y < built.len() { built[y] = fresh } else { built.push(fresh) }
                        out
                    }
                }
            })
            .collect()
    }
}

/// One row for the grid: its text coloured by its runs, wide characters in their cells, and its
/// background runs with the selection over them.
fn grid_row(row: &Row, selected: Option<(usize, usize)>, font: TextStyle, look: Look) -> GridRow {
    let mut g = GridRow::new(row.text.clone(), spans(row, look.ink), font).wraps(row.wraps);
    for (start, end, color) in fills(row, selected, look.tint) {
        g = g.fill(start, end, color);
    }
    for (col, glyph, fg) in &row.wide {
        g = g.cell(*col as u16, 2, glyph.clone(), font, fg_color(*fg, look.ink));
    }
    g
}

/// A span per run, so every cell takes its run's colour, weight, slant and underline.
fn spans(row: &Row, ink: Color) -> Vec<Span> {
    row.runs
        .iter()
        .map(|r| {
            let c = fg_color(r.fg, ink);
            let mut span = Span::new(r.start, r.end).color(c);
            if r.bold {
                span = span.weight(700.0);
            }
            if r.italic {
                span = span.italic();
            }
            if r.underline {
                span = span.underline(c);
            }
            span
        })
        .collect()
}

/// The columns to fill under the text: each run's background, then the selection over them.
fn fills(row: &Row, selected: Option<(usize, usize)>, tint: Color) -> Vec<(u16, u16, Color)> {
    let backgrounds = row.runs.iter().filter_map(|r| r.bg.map(|bg| (r.col as u16, (r.col + r.cols) as u16, rgb(bg))));
    backgrounds.chain(selected.map(|(from, to)| (from as u16, to as u16 + 1, tint))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    use super::super::tests::comet;
    use crate::shell::Comet;
    use crate::terminal::{Spot, palette};

    const LOOK: Look = Look { ink: Color::WHITE, tint: Color { r: 0.0, g: 0.0, b: 1.0, a: 0.1 } };

    #[test]
    fn each_run_colours_its_cells_and_the_foreground_draws_in_ink() {
        let s = comet(b"hi \x1b[1;4;31mred\x1b[0m \x1b[42m ok \x1b[0m");
        let row = &s.terminals.screens["t"].rows[0];
        let spans = spans(row, LOOK.ink);
        assert_eq!(spans.first().and_then(|sp| sp.color), Some(LOOK.ink), "plain text draws in Comet's ink");
        let red = spans.iter().find(|sp| &row.text[sp.start as usize..sp.end as usize] == "red").expect("a span for the red word");
        assert_eq!((red.color, red.weight, red.underline), (Some(rgb(palette(1))), Some(700.0), Some(rgb(palette(1)))));
        assert_eq!(spans.last().map(|sp| sp.end as usize), Some(row.text.len()), "the spans cover the whole row");
        assert_eq!(fills(row, Some((0, 1)), LOOK.tint), [(7, 11, rgb(palette(2))), (0, 2, LOOK.tint)], "backgrounds first, the selection over them");
    }

    #[test]
    fn a_row_is_built_again_only_when_it_its_selection_or_the_theme_changes() {
        let mut s = comet(b"one\r\ntwo");
        let rows = |s: &Comet, look| s.terminals.grid_rows("t", &s.terminals.screens["t"], look);
        let first = rows(&s, LOOK);
        assert!(first.iter().zip(rows(&s, LOOK)).all(|(a, b)| Rc::ptr_eq(a, &b)), "an unchanged screen hands back the same rows");
        s.terminals.screens.get_mut("t").unwrap().feed(b"!");
        let typed = rows(&s, LOOK);
        assert!(Rc::ptr_eq(&first[0], &typed[0]) && !Rc::ptr_eq(&first[1], &typed[1]), "only the row typed into is new");
        s.terminals.screens.get_mut("t").unwrap().select_from(Spot { col: 0, row: 0, right: false }, 2);
        let selected = rows(&s, LOOK);
        assert!(!Rc::ptr_eq(&typed[0], &selected[0]) && Rc::ptr_eq(&typed[1], &selected[1]), "only the selected row is new");
        let light = rows(&s, Look { ink: Color::BLACK, ..LOOK });
        assert!(!Rc::ptr_eq(&selected[1], &light[1]), "a theme change builds every row again");
    }
}
