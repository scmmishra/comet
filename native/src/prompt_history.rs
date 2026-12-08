//! Prompt history: ↑ in an empty composer puts back the last message the user sent in the tab, and ↑ and ↓ walk
//! through the earlier ones. The prompts are the thread's own messages, so nothing new is kept. After T3 Code's
//! `composerPromptHistory.ts` (MIT).

use crate::protocol::ThreadItem;
use crate::shell::Comet;

/// The prompt the composer holds from the history, by its place among the tab's prompts. The walk ends once the
/// composer holds other text, such as when the user types.
pub struct Recalled {
    tab: String,
    entry: usize,
    text: String,
}

/// The prompts the user sent in the tab, oldest first. A prompt sent twice in a row is one entry, and a message of
/// only images is none.
fn prompts(s: &Comet, tab: &str) -> Vec<String> {
    let Some(thread) = s.threads.get(tab) else { return Vec::new() };
    let mut list: Vec<String> = Vec::new();
    for &place in thread.messages() {
        let ThreadItem::User { text, .. } = &thread.items[place] else { continue };
        let text = text.trim();
        if !text.is_empty() && list.last().map(String::as_str) != Some(text) {
            list.push(text.to_owned());
        }
    }
    list
}

impl Comet {
    /// Steps the prompt history for ↑ (`back`) or ↓. Says whether the key acted. It acts only with the caret on the
    /// field's first line for ↑ or its last for ↓, and only while the field is empty or holds what the walk put there.
    pub fn recall_prompt(&mut self, tab: &str, back: bool) -> bool {
        if self.answering(tab).is_some() || !self.drafts.attached(tab).is_empty() {
            return false;
        }
        let edit = self.drafts.message(tab).cloned().unwrap_or_else(|| rune::TextEdit::new(""));
        let (before, after) = edit.text.split_at(edit.focus.min(edit.text.len()));
        if edit.anchor != edit.focus || if back { before.contains('\n') } else { after.contains('\n') } {
            return false;
        }
        let active = self.drafts.recalled.as_ref().filter(|r| r.tab == tab && r.text == edit.text).map(|r| r.entry);
        if active.is_none() && !edit.text.is_empty() {
            return false;
        }
        let prompts = prompts(self, tab);
        let entry = match (active, back) {
            (None, true) => prompts.len().checked_sub(1),
            (Some(at), true) => at.checked_sub(1),
            (Some(at), false) => Some(at + 1).filter(|&next| next < prompts.len()),
            (None, false) => return false,
        };
        // ↑ past the oldest prompt keeps it. ↓ past the newest empties the field, where the walk began.
        if back && entry.is_none() {
            return active.is_some();
        }
        let text = entry.map_or(String::new(), |at| prompts[at].clone());
        self.drafts.recalled = entry.map(|entry| Recalled { tab: tab.to_owned(), entry, text: text.clone() });
        let edit = self.drafts.edit(tab);
        edit.set_selection(0, edit.text.len());
        edit.insert(&text);
        self.drafts.forget_list();
        true
    }
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{get, message, press, type_words, window};
    use rune::Key;
    use serde_json::json;

    fn composed(rt: &rune::Runtime<crate::shell::Comet>) -> String {
        rt.state.drafts.text("t").to_owned()
    }

    #[test]
    fn up_and_down_walk_the_prompts_sent_in_the_tab() {
        let mut rt = window();
        get(&mut rt, message(json!({ "type": "session.history", "tabId": "t", "items": [
            { "type": "user", "id": "u1", "text": "Fix it" },
            { "type": "user", "id": "u2", "text": "Add tests" },
            { "type": "user", "id": "u3", "text": "Add tests" },
            { "type": "user", "id": "u4", "text": "A background command ended.", "selfStarted": true }
        ] })));
        press(&mut rt, Key::Up);
        assert_eq!(composed(&rt), "Add tests");
        press(&mut rt, Key::Up);
        assert_eq!(composed(&rt), "Fix it", "a prompt sent twice in a row is one step, and the agent's own turn is none");
        press(&mut rt, Key::Up);
        assert_eq!(composed(&rt), "Fix it");
        press(&mut rt, Key::Down);
        assert_eq!(composed(&rt), "Add tests");
        press(&mut rt, Key::Down);
        assert_eq!(composed(&rt), "");
    }

    #[test]
    fn typing_ends_the_walk() {
        let mut rt = window();
        press(&mut rt, Key::Up);
        assert_eq!(composed(&rt), "Fix it");
        type_words(&mut rt, " now");
        press(&mut rt, Key::Up);
        press(&mut rt, Key::Down);
        assert_eq!(composed(&rt), "Fix it now");
    }

    #[test]
    fn up_in_a_composer_with_words_does_not_recall() {
        let mut rt = window();
        type_words(&mut rt, "Draft");
        press(&mut rt, Key::Up);
        assert_eq!(composed(&rt), "Draft");
    }
}
