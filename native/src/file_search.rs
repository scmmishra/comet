//! A search for a project's files as the user types, for the composer's `@` list and the palette's files. The
//! core answers each query a moment later. Until then the last answer is what there is to show.

use crate::protocol::ClientMessage;
use std::time::{Duration, Instant};

/// The core answers with an error when the project's folder is gone, which names no search. A search with no
/// answer after this long has none.
const ANSWERS_IN: Duration = Duration::from_secs(2);

#[derive(Default)]
pub struct FileSearch {
    /// The search last sent, by project and query, and when.
    asked: Option<(String, String, Instant)>,
    /// What the core found last, by project and query.
    found: Option<(String, String, Vec<String>)>,
}

impl FileSearch {
    /// The message that asks the core for `query`, unless it was the last one asked.
    pub fn ask(&mut self, project: &str, query: &str) -> Option<ClientMessage> {
        if self.asked_at(project, query).is_some() {
            return None;
        }
        self.asked = Some((project.to_owned(), query.to_owned(), Instant::now()));
        Some(ClientMessage::FilesSearch { project: project.to_owned(), query: query.to_owned() })
    }

    fn asked_at(&self, project: &str, query: &str) -> Option<Instant> {
        self.asked.as_ref().filter(|(p, q, _)| p == project && q == query).map(|(_, _, at)| *at)
    }

    /// Takes the paths the core found, when they answer the query asked last.
    pub fn take(&mut self, project: &str, query: &str, paths: &[String]) {
        if self.asked_at(project, query).is_some() {
            self.found = Some((project.to_owned(), query.to_owned(), paths.to_vec()));
        }
    }

    /// Whether the core has answered `query`.
    pub fn answered(&self, project: &str, query: &str) -> bool {
        self.found.as_ref().is_some_and(|(p, q, _)| p == project && q == query)
    }

    /// How much longer an answer to `query` may come, or None when it came or did not come in time. A query not
    /// asked yet has all its time left.
    pub fn answers_in(&self, project: &str, query: &str) -> Option<Duration> {
        if self.answered(project, query) {
            return None;
        }
        let waited = self.asked_at(project, query).map_or(Duration::ZERO, |at| at.elapsed());
        ANSWERS_IN.checked_sub(waited).filter(|left| !left.is_zero())
    }

    /// The paths found last in `project`, maybe for another query.
    pub fn last(&self, project: &str) -> &[String] {
        self.found.as_ref().filter(|(p, ..)| p == project).map_or(&[], |(_, _, paths)| paths)
    }

    #[cfg(test)]
    pub fn run_out(&mut self) {
        if let Some((_, _, at)) = &mut self.asked {
            *at -= ANSWERS_IN;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn another_query_or_project_is_asked_and_the_same_one_once() {
        let mut search = FileSearch::default();
        assert!(search.ask("/code/x", "lo").is_some());
        assert!(search.ask("/code/x", "lo").is_none(), "the core answers it already");
        assert!(search.ask("/code/x", "log").is_some(), "the next letter is a new query");
        assert!(search.ask("/code/y", "log").is_some(), "another project has its own files");
    }
}
