use super::model::Side;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum CopySide {
    Idle(Side),
    Hovering { cells: Vec<(Side, String)>, side: Side },
}

impl Default for CopySide {
    fn default() -> Self { CopySide::Idle(Side::New) }
}

impl CopySide {
    pub(super) fn side(&self) -> Side {
        match self {
            CopySide::Idle(side) | CopySide::Hovering { side, .. } => *side,
        }
    }
    pub(super) fn step(&mut self, side: Side, cell: &str, inside: bool) -> bool {
        let was = self.side();
        let current = std::mem::replace(&mut *self, CopySide::Idle(side));
        *self = match (current, inside) {
            (CopySide::Idle(_), true) => CopySide::Hovering { cells: vec![(side, cell.to_owned())], side },
            (CopySide::Hovering { mut cells, side: copy }, true) => {
                if !cells.iter().any(|(_, c)| c == cell) {
                    cells.push((side, cell.to_owned()));
                }
                let copy = if cells.iter().all(|(s, _)| *s == side) { side } else { copy };
                CopySide::Hovering { cells, side: copy }
            }
            (CopySide::Hovering { mut cells, side: copy }, false) => {
                cells.retain(|(_, c)| c != cell);
                if cells.is_empty() { CopySide::Idle(copy) } else { CopySide::Hovering { cells, side: copy } }
            }
            (idle @ CopySide::Idle(_), false) => idle,
        };
        self.side() != was
    }
}
