//! The lines under and through a terminal's text, as vectors on whole device pixels.

use crate::terminal::Underline;
use rune::{Color, LineCap, Shape};

/// The cells a line runs along: where they start, how many they are, and a cell's size in points at `scale`
/// device pixels a point.
#[derive(Clone, Copy)]
pub struct Cells {
    pub col: usize,
    pub cols: usize,
    pub cell: (f32, f32),
    pub scale: f32,
}

impl Cells {
    fn snap(&self, points: f32) -> f32 {
        (points * self.scale).round() / self.scale
    }

    /// Where they start and end.
    fn ends(&self) -> (f32, f32) {
        (self.col as f32 * self.cell.0, (self.col + self.cols) as f32 * self.cell.0)
    }

    /// A line's thickness: a point on a cell of Comet's size, and at least one device pixel.
    fn thickness(&self) -> f32 {
        self.snap(self.cell.1 / 16.0).max(1.0 / self.scale)
    }

    pub fn strike(&self, shape: Shape, color: Color) -> Shape {
        let (from, to) = self.ends();
        shape.rect([from, self.snap(self.cell.1 * 0.52), to - from, self.thickness()], color)
    }

    pub fn underline(&self, mut shape: Shape, kind: Underline, color: Color) -> Shape {
        let ((from, to), thick) = (self.ends(), self.thickness());
        let y = self.snap(self.cell.1 - 2.0 * thick);
        match kind {
            Underline::Single => shape.rect([from, y, to - from, thick], color),
            Underline::Double => shape.rect([from, y - thick, to - from, thick], color).rect([from, y + thick, to - from, thick], color),
            Underline::Curly => {
                // One wave a cell, so the curl runs on from one run of cells to the next.
                const STEPS: usize = 8;
                let points: Vec<[f32; 2]> = (0..=self.cols * STEPS)
                    .map(|i| {
                        let cells = i as f32 / STEPS as f32;
                        [from + cells * self.cell.0, y + thick / 2.0 - (cells * std::f32::consts::TAU).sin() * thick]
                    })
                    .collect();
                shape.stroke_with(points, false, thick, LineCap::Butt, color)
            }
            Underline::Dotted => {
                let mut x = from;
                while x + thick <= to {
                    shape = shape.rect([x, y, thick, thick], color);
                    x += 2.0 * thick;
                }
                shape
            }
            Underline::Dashed => {
                for i in 0..self.cols {
                    let x = from + i as f32 * self.cell.0;
                    let (a, b) = (self.snap(x + self.cell.0 * 0.15), self.snap(x + self.cell.0 * 0.85));
                    shape = shape.rect([a, y, b - a, thick], color);
                }
                shape
            }
        }
    }
}
