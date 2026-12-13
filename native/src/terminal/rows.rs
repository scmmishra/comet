use crate::theme::TerminalColors;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Rgb {
    pub(super) fn decode(raw: u32) -> Option<Rgb> {
        (raw & 0x0100_0000 != 0).then_some(Rgb { r: (raw >> 16) as u8, g: (raw >> 8) as u8, b: raw as u8 })
    }
}

// The theme's colours stay named, so the view draws them in the theme it has, until the program sets its own.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Paint {
    Foreground,
    Background,
    Named(u8),
    Rgb(Rgb),
}

impl Paint {
    pub(super) fn decode(raw: u32) -> Option<Paint> {
        match raw {
            0 => None,
            1 => Some(Paint::Foreground),
            2 => Some(Paint::Background),
            0x100..=0x10f => Some(Paint::Named((raw & 0xf) as u8)),
            _ => Rgb::decode(raw).map(Paint::Rgb),
        }
    }
}

pub(super) fn host_rgb(theme: &TerminalColors) -> [u8; 54] {
    let part = |v: f32| (rune::color::srgb_encode(v) * 255.0).round() as u8;
    let mut rgb = [0u8; 54];
    for (i, color) in [theme.fg, theme.bg].iter().chain(&theme.named).enumerate() {
        rgb[3 * i..3 * i + 3].copy_from_slice(&[part(color.r), part(color.g), part(color.b)]);
    }
    rgb
}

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

    pub(super) fn push(&mut self, glyph: &str, col: usize, wide: bool, style: Style) {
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
