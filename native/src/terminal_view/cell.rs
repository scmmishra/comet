
use rune::TextStyle;

const FONT_SIZE: f32 = 12.0;
const MEASURED: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cell {
    pub width: f32,
    pub height: f32,
    pub scale: f32,
    pub font: TextStyle,
    pub fonts: u64,
}

impl Default for Cell {
    fn default() -> Cell {
        Cell { width: 7.0, height: 15.0, scale: 1.0, font: font(), fonts: 0 }
    }
}

impl Cell {
    pub fn measure(scale: f32) -> Cell {
        let font = font();
        let whole = |points: f32| (points * scale).round().max(1.0) / scale;
        let advance = rune::text::advance(&"M".repeat(MEASURED), font) / MEASURED as f32;
        let width = whole(advance);
        Cell { width, height: whole(font.line_height), scale, font: TextStyle { tracking: width - advance, ..font }, fonts: rune::text::font_epoch() }
    }

    pub fn pixels(&self) -> (u16, u16) {
        ((self.width * self.scale).round() as u16, (self.height * self.scale).round() as u16)
    }
}

fn font() -> TextStyle {
    TextStyle { size: FONT_SIZE, line_height: (FONT_SIZE * 1.25).ceil(), ..crate::theme::mono(FONT_SIZE) }.features("'calt' 0, 'liga' 0")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cell_is_whole_device_pixels_and_its_font_fills_it() {
        for scale in [1.0, 1.5, 2.0] {
            let cell = Cell::measure(scale);
            for side in [cell.width, cell.height] {
                assert!((side * scale - (side * scale).round()).abs() < 0.001, "{side} at {scale}");
            }
            let row = rune::text::advance(&"M".repeat(80), cell.font);
            assert!((row - 80.0 * cell.width).abs() < 0.1, "80 letters fill 80 cells: {row} of {}", 80.0 * cell.width);
        }
    }
}
