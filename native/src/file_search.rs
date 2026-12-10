
use crate::protocol::ClientMessage;
use std::time::{Duration, Instant};

const ANSWERS_IN: Duration = Duration::from_secs(2);

#[derive(Default)]
pub struct FileSearch {
    asked: Option<(String, String, Instant, String)>,
    found: Option<(String, String, Vec<String>)>,
    failed: Option<String>,
    seq: u64,
}

impl FileSearch {
    pub fn ask(&mut self, project: &str, query: &str) -> Option<ClientMessage> {
        if self.asked_at(project, query).is_some() {
            return None;
        }
        self.seq += 1;
        let req_id = format!("fs-{}", self.seq);
        self.failed = None;
        self.asked = Some((project.to_owned(), query.to_owned(), Instant::now(), req_id.clone()));
        Some(ClientMessage::FilesSearch { project: project.to_owned(), query: query.to_owned(), req_id: Some(req_id) })
    }

    fn asked_at(&self, project: &str, query: &str) -> Option<Instant> {
        self.asked.as_ref().filter(|(p, q, ..)| p == project && q == query).map(|(_, _, at, _)| *at)
    }

    pub fn take_req(&mut self, project: &str, query: &str, paths: &[String], req_id: Option<&str>) {
        let matches = self.asked.as_ref().is_some_and(|(p, q, _, asked_id)| match req_id {
            Some(id) => id == asked_id,
            None => p == project && q == query,
        });
        if matches {
            self.failed = None;
            self.found = Some((project.to_owned(), query.to_owned(), paths.to_vec()));
        }
    }

    pub fn fail(&mut self, req_id: &str) -> bool {
        if self.asked.as_ref().is_some_and(|(.., id)| id == req_id) {
            self.failed = Some(req_id.to_owned());
            true
        } else {
            false
        }
    }

    pub fn answered(&self, project: &str, query: &str) -> bool {
        self.found.as_ref().is_some_and(|(p, q, _)| p == project && q == query)
    }

    pub fn answers_in(&self, project: &str, query: &str) -> Option<Duration> {
        if self.answered(project, query) {
            return None;
        }
        if self.asked.as_ref().is_some_and(|(p, q, _, id)| p == project && q == query && self.failed.as_deref() == Some(id.as_str())) {
            return None;
        }
        let waited = self.asked_at(project, query).map_or(Duration::ZERO, |at| at.elapsed());
        ANSWERS_IN.checked_sub(waited).filter(|left| !left.is_zero())
    }

    pub fn last(&self, project: &str) -> &[String] {
        self.found.as_ref().filter(|(p, ..)| p == project).map_or(&[], |(_, _, paths)| paths)
    }

    #[cfg(test)]
    pub fn run_out(&mut self) {
        if let Some((_, _, at, _)) = &mut self.asked {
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

    #[test]
    fn correlated_error_ends_search_wait_at_once() {
        let mut search = FileSearch::default();
        let Some(ClientMessage::FilesSearch { req_id: Some(req_id), .. }) = search.ask("/missing", "a") else {
            panic!("expected files.search with reqId");
        };
        assert!(search.answers_in("/missing", "a").is_some());
        assert!(search.fail(&req_id));
        assert!(search.answers_in("/missing", "a").is_none());
    }
}
