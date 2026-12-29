use super::{DiffMode, DiffState, FileDiff};
use rune::Tx;

/// A diff and where its view is scrolled to, which outlives a read and a tab switch.
pub struct PlacedDiff {
    pub state: DiffState,
}

impl PlacedDiff {
    pub fn new(files: Vec<FileDiff>, mode: DiffMode, folded: bool) -> PlacedDiff {
        PlacedDiff { state: DiffState::with_options(files, mode, folded) }
    }

    /// Takes a later read of the files. Each stays folded or open, and one that is new is `folded`.
    pub fn read(&mut self, files: Vec<FileDiff>, folded: bool) {
        self.state.update_files(files, folded);
    }

    /// Scrolls the view keyed `view` back to its place.
    pub fn go_back(&self, view: &str, tx: &mut Tx) {
        self.state.return_to_place(view, tx);
    }
}
