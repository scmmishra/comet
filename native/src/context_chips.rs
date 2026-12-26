
use std::collections::HashMap;

use rune::{El, Tx, row};
use rune_kit::{Badge, ControlSize, IconButton, IconButtonVariant, Kit};
use rune_theme_opencode::icons as ic;

use crate::shell::Comet;

pub struct TerminalOutput {
    terminal: String,
    text: String,
}

impl TerminalOutput {
    fn lines(&self) -> usize {
        self.text.lines().count()
    }

    fn message(&self) -> String {
        let fence = fence(&self.text);
        format!("Output of terminal `{}`:\n{fence}\n{}\n{fence}", self.terminal, self.text)
    }
}

pub fn fence(text: &str) -> String {
    let longest = text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    "`".repeat((longest + 1).max(3))
}

#[derive(Default)]
pub struct TerminalOutputs {
    by_tab: HashMap<String, Vec<TerminalOutput>>,
}

impl TerminalOutputs {
    pub fn of(&self, tab: &str) -> &[TerminalOutput] {
        self.by_tab.get(tab).map_or(&[], Vec::as_slice)
    }

    fn remove(&mut self, tab: &str, index: usize) {
        if let Some(outputs) = self.by_tab.get_mut(tab)
            && index < outputs.len()
        {
            outputs.remove(index);
        }
    }
}

impl Comet {
    pub fn add_terminal_output(&mut self, id: &str, text: &str, tx: &mut Tx) {
        let text = text.replace("\r\n", "\n").trim_matches('\n').to_owned();
        if text.trim().is_empty() {
            return;
        }
        let Some(tab) = self.workspace.tabs.iter().find(|t| t.terminals.iter().any(|t| t.id == id)) else { return };
        let Some(at) = tab.terminals.iter().position(|t| t.id == id) else { return };
        let terminal = self.terminals.names(tab).swap_remove(at);
        let tab = tab.id.clone();
        self.drafts.terminal_outputs.by_tab.entry(tab).or_default().push(TerminalOutput { terminal, text });
        tx.focus(crate::keyboard::COMPOSER, false);
    }

    pub fn take_context(&mut self, tab: &str) -> Option<String> {
        let outputs = self.drafts.terminal_outputs.by_tab.remove(tab).unwrap_or_default();
        let parts: Vec<String> = self.take_review_comments(tab).into_iter().chain(outputs.iter().map(TerminalOutput::message)).collect();
        (!parts.is_empty()).then(|| parts.join("\n\n"))
    }
}

pub fn chips(s: &Comet, tab: &str, k: &Kit) -> Option<El> {
    let comments = s.review_comments(tab);
    let outputs = s.drafts.terminal_outputs.of(tab);
    if comments == 0 && outputs.is_empty() {
        return None;
    }
    let comments = (comments > 0).then(|| {
        let words = if comments == 1 { "1 Review comment".to_owned() } else { format!("{comments} Review comments") };
        Badge::new(words).icon(&ic::COMMENT).standard().build(k).key("review-comments-chip")
    });
    let outputs = outputs.iter().enumerate().map(|(index, output)| output_chip(tab, index, output, k));
    Some(row().key("context-chips").w_full().items_center().gap(8.0).flex_wrap().px(14.0).pt(12.0).children(comments).children(outputs))
}

fn output_chip(tab: &str, index: usize, output: &TerminalOutput, k: &Kit) -> El {
    let lines = output.lines();
    let words = format!("{} · {lines} {}", output.terminal, if lines == 1 { "line" } else { "lines" });
    let tab = tab.to_owned();
    let remove = IconButton::new(&ic::XMARK_SMALL)
        .variant(IconButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .label("Remove terminal output")
        .on_press(move |s: &mut Comet| s.drafts.terminal_outputs.remove(&tab, index))
        .build(k)
        .preserve_focus_on_press(true);
    row().key(format!("terminal-output-{index}")).items_center().gap(2.0).child(Badge::new(words).icon(&ic::TERMINAL).standard().build(k)).child(remove)
}

#[cfg(test)]
mod tests {
    use crate::keyboard::tests::{click, press, run, sent, settle, type_words, window};
    use crate::shell::Comet;
    use rune::{Key, Runtime};

    fn open_menu(rt: &mut Runtime<Comet>, id: &str) {
        let [x, y, ..] = rt.presented(&crate::terminal_view::key(id)).unwrap().0;
        rt.secondary_down(x + 30.0, y + 5.0);
        settle(rt);
        rt.secondary_up(x + 30.0, y + 5.0);
        settle(rt);
    }

    fn selected(output: &str) -> (Runtime<Comet>, String) {
        let mut rt = window();
        run(&mut rt, crate::shell::commands::new_terminal);
        let id = rt.state.workspace.tabs[0].terminals[0].id.clone();
        let (of, output) = (id.clone(), output.to_owned());
        rt.update(move |s: &mut Comet, _| s.terminal_output(&of, &output));
        settle(&mut rt);
        open_menu(&mut rt, &id);
        click(&mut rt, "Select All");
        open_menu(&mut rt, &id);
        (rt, id)
    }

    fn labelled(rt: &Runtime<Comet>, label: &str) -> Option<(f32, f32)> {
        let r = rt.elements().into_iter().find(|e| e.label.as_deref() == Some(label))?.rect;
        Some((r[0] + r[2] / 2.0, r[1] + r[3] / 2.0))
    }

    fn shows_text(rt: &Runtime<Comet>, words: &str) -> bool {
        rt.elements().iter().any(|e| e.text.as_deref() == Some(words))
    }

    fn name(rt: &Runtime<Comet>) -> String {
        rt.state.terminals.names(&rt.state.workspace.tabs[0]).remove(0)
    }

    #[test]
    fn terminal_output_goes_before_the_message_in_a_block_naming_its_terminal() {
        let (mut rt, _) = selected("$ cargo build\r\nerror: oops\r\n");
        click(&mut rt, "Add to Message");
        let name = name(&rt);
        assert!(shows_text(&rt, &format!("{name} · 2 lines")), "a chip names the terminal and its lines");
        assert_eq!(rt.presented_focus_key(), Some(crate::keyboard::COMPOSER), "the keyboard goes to the composer");
        type_words(&mut rt, "Why");
        press(&mut rt, Key::Enter);
        let sends = sent(&rt, "session.send");
        assert_eq!(sends.len(), 1);
        assert_eq!(sends[0]["text"], format!("Output of terminal `{name}`:\n```\n$ cargo build\nerror: oops\n```\n\nWhy"));
        assert!(rt.state.drafts.terminal_outputs.of("t").is_empty(), "output goes once");
        assert!(!shows_text(&rt, &format!("{name} · 2 lines")));
    }

    #[test]
    fn outputs_pile_up_and_each_can_be_taken_off() {
        let (mut rt, id) = selected("one");
        click(&mut rt, "Add to Message");
        rt.update(move |s: &mut Comet, tx| s.add_terminal_output(&id, "\none\r\ntwo\n", tx));
        settle(&mut rt);
        let name = name(&rt);
        assert!(shows_text(&rt, &format!("{name} · 2 lines")));
        let (x, y) = labelled(&rt, "Remove terminal output").expect("a chip can be taken off");
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        settle(&mut rt);
        assert!(!shows_text(&rt, &format!("{name} · 1 line")), "the first chip went");
        assert!(shows_text(&rt, &format!("{name} · 2 lines")), "the second stays");
        press(&mut rt, Key::Enter);
        assert_eq!(sent(&rt, "session.send")[0]["text"], format!("Output of terminal `{name}`:\n```\none\ntwo\n```"), "output goes without words typed");
    }

    #[test]
    fn a_fence_outgrows_the_backticks_in_the_text() {
        assert_eq!(super::fence("+let a = 1;"), "```");
        assert_eq!(super::fence("+/// ```rust"), "````");
    }
}
