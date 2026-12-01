//! What the pointer sends to a program that tracks the mouse.

use alacritty_terminal::term::TermMode;
use rune::{Mods, PointerButton};

/// A button a program that tracks the mouse hears.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Button {
    Left,
    Middle,
    Right,
    Back,
    Forward,
}

impl Button {
    /// The one xterm has a number for, if any.
    pub fn of(button: PointerButton) -> Option<Button> {
        Some(match button {
            PointerButton::Primary => Button::Left,
            PointerButton::Middle => Button::Middle,
            PointerButton::Secondary => Button::Right,
            PointerButton::Back => Button::Back,
            PointerButton::Forward => Button::Forward,
            _ => return None,
        })
    }

    fn code(self) -> usize {
        match self {
            Button::Left => 0,
            Button::Middle => 1,
            Button::Right => 2,
            Button::Back => 128,
            Button::Forward => 129,
        }
    }
}

/// A pointer event a program that tracks the mouse hears.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mouse {
    Press(Button),
    Release(Button),
    /// The pointer moved with the button down.
    Drag(Button),
    /// The pointer moved with no button down.
    Move,
    WheelUp,
    WheelDown,
}

/// The bytes xterm sends for a pointer event at a cell, in the encoding the program asked for: SGR,
/// UTF-8 or the original. None when the program does not track that event.
pub fn mouse_bytes(mode: TermMode, event: Mouse, col: usize, row: usize, mods: Mods) -> Option<String> {
    let tracked = match event {
        Mouse::Move => TermMode::MOUSE_MOTION,
        Mouse::Drag(_) => TermMode::MOUSE_DRAG | TermMode::MOUSE_MOTION,
        _ => TermMode::MOUSE_MODE,
    };
    if !mode.intersects(tracked) {
        return None;
    }
    let sgr = mode.contains(TermMode::SGR_MOUSE);
    let button = match event {
        Mouse::Press(button) => button.code(),
        // SGR names the released button. The original encoding has one code for any release.
        Mouse::Release(button) => if sgr { button.code() } else { 3 },
        Mouse::Drag(button) => button.code() + 32,
        Mouse::Move => 35,
        Mouse::WheelUp => 64,
        Mouse::WheelDown => 65,
    };
    let code = button + if mods.shift { 4 } else { 0 } + if mods.alt { 8 } else { 0 } + if mods.ctrl { 16 } else { 0 };
    let (x, y) = (col + 1, row + 1);
    if sgr {
        return Some(format!("\x1b[<{code};{x};{y}{}", if matches!(event, Mouse::Release(_)) { 'm' } else { 'M' }));
    }
    // Each value goes out as one character, 32 past it. Input reaches the core as text, so the original
    // encoding stops at ASCII, where xterm's raw bytes would not survive as UTF-8.
    let limit = if mode.contains(TermMode::UTF8_MOUSE) { 2015 } else { 95 };
    if x > limit || y > limit || code > limit {
        return None;
    }
    let char_of = |v: usize| char::from_u32(32 + v as u32);
    Some(format!("\x1b[M{}{}{}", char_of(code)?, char_of(x)?, char_of(y)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mouse_reports_as_the_program_asks() {
        let none = Mods::default();
        let shift = Mods { shift: true, ..Mods::default() };
        let click = TermMode::MOUSE_REPORT_CLICK;
        assert_eq!(mouse_bytes(TermMode::empty(), Mouse::Press(Button::Left), 0, 0, none), None, "a program that does not track the mouse hears nothing");
        assert_eq!(mouse_bytes(click | TermMode::SGR_MOUSE, Mouse::Press(Button::Left), 4, 2, none).as_deref(), Some("\x1b[<0;5;3M"));
        assert_eq!(mouse_bytes(click | TermMode::SGR_MOUSE, Mouse::Release(Button::Left), 4, 2, shift).as_deref(), Some("\x1b[<4;5;3m"));
        assert_eq!(mouse_bytes(click, Mouse::Press(Button::Left), 0, 0, none).as_deref(), Some("\x1b[M !!"));
        assert_eq!(mouse_bytes(click, Mouse::Release(Button::Left), 0, 0, none).as_deref(), Some("\x1b[M#!!"));
        assert_eq!(mouse_bytes(click, Mouse::Drag(Button::Left), 0, 0, none), None, "clicks alone leave drags out");
        assert_eq!(mouse_bytes(TermMode::MOUSE_DRAG | TermMode::SGR_MOUSE, Mouse::Drag(Button::Left), 1, 1, none).as_deref(), Some("\x1b[<32;2;2M"));
        assert_eq!(mouse_bytes(TermMode::MOUSE_DRAG, Mouse::Move, 1, 1, none), None, "drags alone leave moves out");
        assert_eq!(mouse_bytes(click | TermMode::SGR_MOUSE, Mouse::WheelDown, 0, 0, none).as_deref(), Some("\x1b[<65;1;1M"));
        assert_eq!(mouse_bytes(click, Mouse::Press(Button::Left), 200, 0, none), None, "the original encoding stops at ASCII");
        assert_eq!(mouse_bytes(click | TermMode::UTF8_MOUSE, Mouse::Press(Button::Left), 200, 0, none).as_deref(), Some("\x1b[M \u{e9}!"));
    }

    #[test]
    fn each_button_has_its_number() {
        let mode = TermMode::MOUSE_DRAG | TermMode::SGR_MOUSE;
        let press = |button| mouse_bytes(mode, Mouse::Press(button), 0, 0, Mods::default()).unwrap();
        assert_eq!([Button::Middle, Button::Right, Button::Back, Button::Forward].map(press), ["\x1b[<1;1;1M", "\x1b[<2;1;1M", "\x1b[<128;1;1M", "\x1b[<129;1;1M"]);
        assert_eq!(mouse_bytes(mode, Mouse::Drag(Button::Right), 0, 0, Mods::default()).as_deref(), Some("\x1b[<34;1;1M"));
        assert_eq!(mouse_bytes(mode, Mouse::Release(Button::Right), 0, 0, Mods::default()).as_deref(), Some("\x1b[<2;1;1m"));
        assert_eq!(mouse_bytes(TermMode::MOUSE_REPORT_CLICK, Mouse::Press(Button::Right), 0, 0, Mods::default()).as_deref(), Some("\x1b[M\"!!"));
        assert_eq!(mouse_bytes(TermMode::MOUSE_REPORT_CLICK, Mouse::Press(Button::Back), 0, 0, Mods::default()), None, "past ASCII");
    }
}
