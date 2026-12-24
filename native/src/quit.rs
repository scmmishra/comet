use crate::shell::Comet;
use rune::{QuitKeyEvent, QuitKeyResponse, Tx};

const AGAIN: &str = "Press ⌘Q again to quit";

pub fn on_key(s: &mut Comet, event: QuitKeyEvent, _: &mut Tx) -> QuitKeyResponse {
    if event == QuitKeyEvent::Pressed {
        if s.toasts.shows(AGAIN) {
            return QuitKeyResponse::PassThrough;
        }
        s.toasts.show(AGAIN, false);
    }
    QuitKeyResponse::Consume
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_command_q_quits_only_while_the_first_ones_message_shows() {
        let mut s = Comet::default();
        let key = |s: &mut Comet, event| on_key(s, event, &mut Tx::default());
        assert_eq!(key(&mut s, QuitKeyEvent::Pressed), QuitKeyResponse::Consume);
        assert_eq!(s.toasts.messages(), [AGAIN]);
        assert_eq!(key(&mut s, QuitKeyEvent::Released), QuitKeyResponse::Consume, "letting go is no second press");
        assert_eq!(key(&mut s, QuitKeyEvent::Pressed), QuitKeyResponse::PassThrough);
        s.toasts.age(crate::toasts::SHOWN_FOR);
        assert_eq!(key(&mut s, QuitKeyEvent::Pressed), QuitKeyResponse::Consume, "the message has gone");
    }
}
