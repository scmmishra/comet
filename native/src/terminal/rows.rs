//! A screen's rows as the view draws them, read from the terminal's grid.

use super::Size;
use super::colors::{FOREGROUND, resolve};
use alacritty_terminal::Term;
use alacritty_terminal::event::EventListener;
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::vte::ansi::Rgb;

/// A run of cells with one look, by byte range of the row's text and by column.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub start: usize,
    pub end: usize,
    pub col: usize,
    pub cols: usize,
    pub fg: Rgb,
    pub bg: Option<Rgb>,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
}

/// One row as the view draws it: its text, and the runs that colour it. Wide characters draw on their
/// own, in their cells, so a fallback font's widths cannot push the row off the grid.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Row {
    pub text: String,
    pub runs: Vec<Run>,
    pub wide: Vec<(usize, String, Rgb)>,
    /// The program's line runs on into the next row: the terminal wrapped it at the screen's edge.
    pub wraps: bool,
}

/// The rows the terminal shows.
pub fn read<T: EventListener>(term: &Term<T>, size: Size) -> Vec<Row> {
    let content = term.renderable_content();
    let offset = content.display_offset as i32;
    let colors = content.colors;
    let mut rows = vec![Row::default(); size.rows];
    let mut last: Vec<Option<(Rgb, Option<Rgb>, Flags)>> = vec![None; size.rows];
    for cell in content.display_iter {
        let y = cell.point.line.0 + offset;
        if y < 0 || y as usize >= rows.len() || cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
            continue;
        }
        let (row, last) = (&mut rows[y as usize], &mut last[y as usize]);
        row.wraps |= cell.flags.contains(Flags::WRAPLINE);
        let inverse = cell.flags.contains(Flags::INVERSE);
        let (mut fg, mut bg) = (resolve(colors, cell.fg, true), resolve(colors, cell.bg, false));
        if inverse {
            std::mem::swap(&mut fg, &mut bg);
        }
        let fg = fg.unwrap_or(FOREGROUND);
        let col = cell.point.column.0;
        if cell.flags.contains(Flags::WIDE_CHAR) {
            row.wide.push((col, cell.c.to_string(), fg));
            row.text.push_str("  ");
        } else {
            row.text.push(if cell.c == '\0' { ' ' } else { cell.c });
        }
        let end = row.text.len();
        let look = (fg, bg, cell.flags & (Flags::BOLD | Flags::ITALIC | Flags::UNDERLINE));
        let width = if cell.flags.contains(Flags::WIDE_CHAR) { 2 } else { 1 };
        match row.runs.last_mut() {
            Some(run) if *last == Some(look) => {
                run.end = end;
                run.cols += width;
            }
            _ => row.runs.push(Run {
                start: end - if width == 2 { 2 } else { cell.c.len_utf8().max(1) },
                end,
                col,
                cols: width,
                fg,
                bg,
                bold: look.2.contains(Flags::BOLD),
                italic: look.2.contains(Flags::ITALIC),
                underline: look.2.contains(Flags::UNDERLINE),
            }),
        }
        *last = Some(look);
    }
    rows
}
