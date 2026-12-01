//! What pasted text and dropped files send to the shell, and when the user is asked first.

use std::path::Path;

/// What pasting a text does.
#[derive(Debug, PartialEq)]
pub enum Paste {
    /// It goes to the program as these bytes.
    Send(String),
    /// It would act as keys the user did not press, so they are asked first.
    Ask,
}

/// What pasting `text` does in a program that brackets pastes, or does not. Without brackets a program takes a line
/// break as Return, so a shell runs each line, and takes a control character as its key.
pub fn paste(text: &str, bracketed: bool) -> Paste {
    let acts = without_last_break(text).chars().any(|c| c.is_control() && c != '\t');
    if acts && !bracketed { Paste::Ask } else { Paste::Send(paste_bytes(text, bracketed)) }
}

/// Pasted text as the program gets it. In brackets only the characters of a text go: Escape or a C1 control could
/// end the brackets, and the rest act as keys, such as Ctrl+C. Without brackets the last line break stays out, so
/// the last line waits for Return.
pub fn paste_bytes(text: &str, bracketed: bool) -> String {
    let returns = |text: &str| text.replace("\r\n", "\r").replace('\n', "\r");
    if !bracketed {
        return returns(without_last_break(text));
    }
    let text: String = returns(text).chars().filter(|c| !c.is_control() || matches!(c, '\r' | '\t')).collect();
    format!("\x1b[200~{text}\x1b[201~")
}

fn without_last_break(text: &str) -> &str {
    text.strip_suffix("\r\n").or_else(|| text.strip_suffix(['\n', '\r'])).unwrap_or(text)
}

/// The lines a paste would run, as the user reads them: a control character shows as its picture.
pub fn shown_lines(text: &str) -> Vec<String> {
    let picture = |c: char| match c {
        '\t' => ' ',
        '\0'..='\x1f' => char::from_u32(0x2400 + c as u32).unwrap_or(char::REPLACEMENT_CHARACTER),
        '\x7f' => '\u{2421}',
        c if c.is_control() => char::REPLACEMENT_CHARACTER,
        c => c,
    };
    let text = without_last_break(text).replace("\r\n", "\n").replace('\r', "\n");
    text.split('\n').map(|line| line.chars().map(picture).collect()).collect()
}

/// Files' paths as words of a command line, with room for the next word after them.
pub fn path_words<P: AsRef<Path>>(paths: &[P]) -> String {
    paths.iter().map(|path| quoted(&path.as_ref().to_string_lossy()) + " ").collect()
}

/// A word quoted for the shell, when it needs to be.
fn quoted(word: &str) -> String {
    // A character past ASCII means nothing to a shell.
    let plain = |c: char| c.is_ascii_alphanumeric() || !c.is_ascii() || "/._-+,:@%".contains(c);
    if word.chars().all(plain) { word.to_owned() } else { format!("'{}'", word.replace('\'', r"'\''")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_paste_cannot_end_its_own_brackets_or_press_keys() {
        assert_eq!(paste_bytes("a\r\n\tb\n", true), "\x1b[200~a\r\tb\r\x1b[201~");
        for text in ["a\x1b[201~b", "a\x1b[20\x1b[201~1~b", "a\u{9b}201~b", "a\x03\x04\x7fb"] {
            let bytes = paste_bytes(text, true);
            let inside = bytes.strip_prefix("\x1b[200~").and_then(|b| b.strip_suffix("\x1b[201~")).unwrap();
            assert!(!inside.chars().any(char::is_control), "{inside:?}");
        }
    }

    #[test]
    fn a_paste_that_would_run_asks_unless_the_program_brackets_it() {
        for text in ["one\ntwo", "one\rtwo\r", "one\n\n", "a\x1bb", "a\x03"] {
            assert_eq!(paste(text, false), Paste::Ask, "{text:?}");
            assert!(matches!(paste(text, true), Paste::Send(_)), "{text:?}");
        }
        for text in ["ls", "ls\n", "ls\r\n", "ls\r"] {
            assert_eq!(paste(text, false), Paste::Send("ls".into()), "{text:?} waits for Return");
        }
        assert_eq!(paste("a\tb", false), Paste::Send("a\tb".into()));
        assert_eq!(paste_bytes("one\r\ntwo\n", false), "one\rtwo");
    }

    #[test]
    fn the_question_shows_every_line_and_what_the_eye_cannot_see() {
        assert_eq!(shown_lines("ls\r\nrm\x1b[A\tx\u{9b}\n"), ["ls", "rm\u{241b}[A x\u{fffd}"]);
    }

    #[test]
    fn dropped_files_are_words_a_shell_reads_as_their_paths() {
        assert_eq!(path_words(&["/a/b-1.txt", "/a/é", "/My Files/it's $HOME"]), r"/a/b-1.txt /a/é '/My Files/it'\''s $HOME' ");
        assert_eq!(path_words(&["~x"]), "'~x' ");
    }
}
