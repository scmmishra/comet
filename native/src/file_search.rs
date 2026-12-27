use crate::protocol::ClientMessage;
use std::time::{Duration, Instant};

const ANSWERS_IN: Duration = Duration::from_secs(2);

enum State {
    Searching(Instant),
    Done,
    Failed(String),
}

struct Asked {
    project: String,
    query: String,
    req_id: String,
    state: State,
}

#[derive(Default)]
pub struct FileSearch {
    asked: Option<Asked>,
    found: Option<(String, Vec<String>)>,
}

impl FileSearch {
    fn state(&self, project: &str, query: &str) -> Option<&State> {
        self.asked.as_ref().filter(|asked| asked.project == project && asked.query == query).map(|asked| &asked.state)
    }

    pub fn unasked(&self, project: &str, query: &str) -> bool {
        self.state(project, query).is_none()
    }

    pub fn ask(&mut self, project: &str, query: &str, req_id: String) -> ClientMessage {
        self.asked = Some(Asked { project: project.to_owned(), query: query.to_owned(), req_id: req_id.clone(), state: State::Searching(Instant::now()) });
        ClientMessage::FilesSearch { project: project.to_owned(), query: query.to_owned(), req_id: Some(req_id) }
    }

    pub fn take_req(&mut self, project: &str, query: &str, paths: &[String], req_id: Option<&str>) {
        let Some(asked) = &mut self.asked else { return };
        let answers = match req_id {
            Some(id) => id == asked.req_id,
            None => asked.project == project && asked.query == query,
        };
        if answers {
            asked.state = State::Done;
            self.found = Some((project.to_owned(), paths.to_vec()));
        }
    }

    pub fn fail(&mut self, req_id: &str, reason: &str) -> bool {
        let Some(asked) = self.asked.as_mut().filter(|asked| asked.req_id == req_id) else { return false };
        asked.state = State::Failed(reason.to_owned());
        true
    }

    pub fn forget_unanswered(&mut self) {
        self.asked.take_if(|asked| !matches!(asked.state, State::Done));
    }

    pub fn answered(&self, project: &str, query: &str) -> bool {
        matches!(self.state(project, query), Some(State::Done))
    }

    pub fn failed(&self, project: &str, query: &str) -> Option<&str> {
        match self.state(project, query) {
            Some(State::Failed(reason)) => Some(reason),
            _ => None,
        }
    }

    pub fn answers_in(&self, project: &str, query: &str) -> Option<Duration> {
        let waited = match self.state(project, query) {
            None => Duration::ZERO,
            Some(State::Searching(at)) => at.elapsed(),
            Some(State::Done | State::Failed(_)) => return None,
        };
        ANSWERS_IN.checked_sub(waited).filter(|left| !left.is_zero())
    }

    pub fn last(&self, project: &str) -> &[String] {
        self.found.as_ref().filter(|(p, _)| p == project).map_or(&[], |(_, paths)| paths)
    }

    #[cfg(test)]
    pub fn run_out(&mut self) {
        if let Some(Asked { state: State::Searching(at), .. }) = &mut self.asked {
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
        assert!(search.unasked("/code/x", "lo"));
        search.ask("/code/x", "lo", "1".into());
        assert!(!search.unasked("/code/x", "lo"), "the core answers it already");
        assert!(search.unasked("/code/x", "log"), "the next letter is a new query");
        assert!(search.unasked("/code/y", "lo"), "another project has its own files");
    }

    #[test]
    fn a_failed_search_waits_no_longer_and_is_asked_again_only_once_forgotten() {
        let mut search = FileSearch::default();
        search.ask("/missing", "a", "1".into());
        assert!(search.answers_in("/missing", "a").is_some());
        assert!(!search.fail("another", "No folder."));
        assert!(search.fail("1", "No folder."));
        assert_eq!(search.failed("/missing", "a"), Some("No folder."));
        assert!(search.answers_in("/missing", "a").is_none() && !search.unasked("/missing", "a"));
        search.forget_unanswered();
        assert!(search.unasked("/missing", "a"));
    }

    #[test]
    fn the_last_files_stay_through_a_lost_connection() {
        let mut search = FileSearch::default();
        search.ask("/code/x", "lo", "1".into());
        search.take_req("/code/x", "lo", &["lo.rs".into()], Some("1"));
        search.forget_unanswered();
        assert!(search.answered("/code/x", "lo"));
        search.ask("/code/x", "log", "2".into());
        search.forget_unanswered();
        assert!(search.unasked("/code/x", "log"));
        assert_eq!(search.last("/code/x"), ["lo.rs"]);
    }
}
