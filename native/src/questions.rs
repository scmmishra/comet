
use crate::protocol::Question;
use std::collections::{BTreeMap, HashMap};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct QuestionDraft {
    pub index: usize,
    pub selected: HashMap<String, Vec<String>>,
    pub custom: HashMap<String, String>,
    /// Whether the last turn to another question went back.
    pub turned_back: bool,
}

pub fn answer_of(question: &Question, draft: &QuestionDraft) -> Option<String> {
    let custom = draft.custom.get(question.key()).map(|t| t.trim()).unwrap_or("");
    if !custom.is_empty() {
        return Some(custom.to_owned());
    }
    let selected = draft.selected.get(question.key()).filter(|s| !s.is_empty())?;
    Some(selected.join(", "))
}

fn has_typed(question: &Question, draft: &QuestionDraft) -> bool {
    draft.custom.get(question.key()).is_some_and(|t| !t.trim().is_empty())
}

pub fn pick(question: &Question, draft: &mut QuestionDraft, label: &str) {
    let typed = has_typed(question, draft);
    let current = draft.selected.entry(question.key().to_owned()).or_default();
    if typed {
        current.clear();
    }
    if !question.multi_select {
        *current = vec![label.to_owned()];
    } else if let Some(at) = current.iter().position(|l| l == label) {
        current.remove(at);
    } else {
        current.push(label.to_owned());
    }
    draft.custom.insert(question.key().to_owned(), String::new());
}

pub fn is_picked(question: &Question, draft: &QuestionDraft, label: &str) -> bool {
    !has_typed(question, draft) && draft.selected.get(question.key()).is_some_and(|s| s.iter().any(|l| l == label))
}

pub enum Advance {
    Next,
    Answers(BTreeMap<String, String>),
}

pub fn advance(questions: &[Question], draft: &mut QuestionDraft) -> Option<Advance> {
    let question = questions.get(draft.index)?;
    answer_of(question, draft)?;
    if draft.index + 1 < questions.len() {
        draft.index += 1;
        draft.turned_back = false;
        return Some(Advance::Next);
    }
    questions.iter().map(|q| answer_of(q, draft).map(|a| (q.key().to_owned(), a))).collect::<Option<_>>().map(Advance::Answers)
}

pub fn back(draft: &mut QuestionDraft) {
    draft.index = draft.index.saturating_sub(1);
    draft.turned_back = true;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::QuestionOption;

    fn question(text: &str, multi_select: bool) -> Question {
        let option = |label: &str| QuestionOption { label: label.into(), description: None };
        Question { id: None, header: "H".into(), question: text.into(), options: vec![option("A"), option("B")], multi_select }
    }

    #[test]
    fn typed_text_answers_in_place_of_picks_and_a_pick_clears_it() {
        let q = question("Which?", false);
        let mut draft = QuestionDraft::default();
        pick(&q, &mut draft, "A");
        assert_eq!(answer_of(&q, &draft).as_deref(), Some("A"));
        assert!(is_picked(&q, &draft, "A") && !is_picked(&q, &draft, "B"), "only the pick shows picked");
        draft.custom.insert("Which?".into(), "  my own  ".into());
        assert_eq!(answer_of(&q, &draft).as_deref(), Some("my own"));
        assert!(!is_picked(&q, &draft, "A"));
        pick(&q, &mut draft, "B");
        assert_eq!(answer_of(&q, &draft).as_deref(), Some("B"));
        assert!(is_picked(&q, &draft, "B"));
    }

    #[test]
    fn multiple_choice_toggles_and_joins() {
        let q = question("Which?", true);
        let mut draft = QuestionDraft::default();
        pick(&q, &mut draft, "A");
        pick(&q, &mut draft, "B");
        pick(&q, &mut draft, "A");
        pick(&q, &mut draft, "A");
        assert_eq!(answer_of(&q, &draft).as_deref(), Some("B, A"));
    }

    #[test]
    fn a_pick_after_a_typed_answer_starts_from_nothing_picked() {
        let q = question("Which?", true);
        for (typed, answer) in [("my own", Some("A")), ("  ", None)] {
            let mut draft = QuestionDraft::default();
            pick(&q, &mut draft, "A");
            draft.custom.insert("Which?".into(), typed.into());
            pick(&q, &mut draft, "A");
            assert_eq!(answer_of(&q, &draft).as_deref(), answer, "after {typed:?}");
        }
    }

    #[test]
    fn advances_one_question_at_a_time_then_gives_every_answer() {
        let questions = [question("One?", false), question("Two?", false)];
        let mut draft = QuestionDraft::default();
        assert!(advance(&questions, &mut draft).is_none(), "an unanswered question holds");
        pick(&questions[0], &mut draft, "A");
        assert!(matches!(advance(&questions, &mut draft), Some(Advance::Next)));
        pick(&questions[1], &mut draft, "B");
        let Some(Advance::Answers(answers)) = advance(&questions, &mut draft) else { panic!("answers") };
        assert_eq!(answers, [("One?".to_owned(), "A".to_owned()), ("Two?".to_owned(), "B".to_owned())].into());
    }

    #[test]
    fn answers_name_a_question_by_its_id_when_it_has_one() {
        let questions = [Question { id: Some("source".into()), ..question("One?", false) }, question("Two?", false)];
        let mut draft = QuestionDraft::default();
        pick(&questions[0], &mut draft, "A");
        advance(&questions, &mut draft);
        pick(&questions[1], &mut draft, "B");
        let Some(Advance::Answers(answers)) = advance(&questions, &mut draft) else { panic!("answers") };
        assert_eq!(answers, [("source".to_owned(), "A".to_owned()), ("Two?".to_owned(), "B".to_owned())].into());
    }

    #[test]
    fn two_questions_with_the_same_words_keep_their_own_picks() {
        let questions = [Question { id: Some("a".into()), ..question("Which?", false) }, Question { id: Some("b".into()), ..question("Which?", false) }];
        let mut draft = QuestionDraft::default();
        pick(&questions[0], &mut draft, "A");
        assert!(!is_picked(&questions[1], &draft, "A"), "a pick for one question leaves the other unanswered");
        advance(&questions, &mut draft);
        pick(&questions[1], &mut draft, "B");
        let Some(Advance::Answers(answers)) = advance(&questions, &mut draft) else { panic!("answers") };
        assert_eq!(answers, [("a".to_owned(), "A".to_owned()), ("b".to_owned(), "B".to_owned())].into());
    }
}
