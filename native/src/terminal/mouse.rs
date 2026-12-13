
use super::Mode;
use rune::{Mods, PointerButton};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Button {
    Left,
    Middle,
    Right,
    Back,
    Forward,
}

impl Button {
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

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mouse {
    Press(Button),
    Release(Button),
    Drag(Button),
    Move,
    WheelUp,
    WheelDown,
}

pub fn mouse_bytes(mode: Mode, event: Mouse, col: usize, row: usize, mods: Mods) -> Option<String> {
    let tracked = match event {
        Mouse::Move => mode.mouse_motion,
        Mouse::Drag(_) => mode.mouse_drag || mode.mouse_motion,
        _ => mode.mouse,
    };
    if !tracked {
        return None;
    }
    let sgr = mode.sgr_mouse;
    let button = match event {
        Mouse::Press(button) => button.code(),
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
    let limit = if mode.utf8_mouse { 2015 } else { 95 };
    if x > limit || y > limit || code > limit {
        return None;
    }
    let char_of = |v: usize| char::from_u32(32 + v as u32);
    Some(format!("\x1b[M{}{}{}", char_of(code)?, char_of(x)?, char_of(y)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: Mode = Mode { app_cursor: false, focus: false, mouse: false, mouse_drag: false, mouse_motion: false, sgr_mouse: false, utf8_mouse: false, alt_screen: false, alt_scroll: false, bracketed_paste: false, kitty: 0 };
    const CLICK: Mode = Mode { mouse: true, ..NONE };
    const DRAG: Mode = Mode { mouse: true, mouse_drag: true, ..NONE };
    const SGR: Mode = Mode { sgr_mouse: true, ..NONE };

    fn and(a: Mode, b: Mode) -> Mode {
        Mode { mouse: a.mouse || b.mouse, mouse_drag: a.mouse_drag || b.mouse_drag, sgr_mouse: a.sgr_mouse || b.sgr_mouse, utf8_mouse: a.utf8_mouse || b.utf8_mouse, ..NONE }
    }

    #[test]
    fn the_mouse_reports_as_the_program_asks() {
        let none = Mods::default();
        let shift = Mods { shift: true, ..Mods::default() };
        let click = CLICK;
        assert_eq!(mouse_bytes(NONE, Mouse::Press(Button::Left), 0, 0, none), None, "a program that does not track the mouse hears nothing");
        assert_eq!(mouse_bytes(and(click, SGR), Mouse::Press(Button::Left), 4, 2, none).as_deref(), Some("\x1b[<0;5;3M"));
        assert_eq!(mouse_bytes(and(click, SGR), Mouse::Release(Button::Left), 4, 2, shift).as_deref(), Some("\x1b[<4;5;3m"));
        assert_eq!(mouse_bytes(click, Mouse::Press(Button::Left), 0, 0, none).as_deref(), Some("\x1b[M !!"));
        assert_eq!(mouse_bytes(click, Mouse::Release(Button::Left), 0, 0, none).as_deref(), Some("\x1b[M#!!"));
        assert_eq!(mouse_bytes(click, Mouse::Drag(Button::Left), 0, 0, none), None, "clicks alone leave drags out");
        assert_eq!(mouse_bytes(and(DRAG, SGR), Mouse::Drag(Button::Left), 1, 1, none).as_deref(), Some("\x1b[<32;2;2M"));
        assert_eq!(mouse_bytes(DRAG, Mouse::Move, 1, 1, none), None, "drags alone leave moves out");
        assert_eq!(mouse_bytes(and(click, SGR), Mouse::WheelDown, 0, 0, none).as_deref(), Some("\x1b[<65;1;1M"));
        assert_eq!(mouse_bytes(click, Mouse::Press(Button::Left), 200, 0, none), None, "the original encoding stops at ASCII");
        assert_eq!(mouse_bytes(and(click, Mode { utf8_mouse: true, ..NONE }), Mouse::Press(Button::Left), 200, 0, none).as_deref(), Some("\x1b[M \u{e9}!"));
    }

    #[test]
    fn each_button_has_its_number() {
        let mode = and(DRAG, SGR);
        let press = |button| mouse_bytes(mode, Mouse::Press(button), 0, 0, Mods::default()).unwrap();
        assert_eq!([Button::Middle, Button::Right, Button::Back, Button::Forward].map(press), ["\x1b[<1;1;1M", "\x1b[<2;1;1M", "\x1b[<128;1;1M", "\x1b[<129;1;1M"]);
        assert_eq!(mouse_bytes(mode, Mouse::Drag(Button::Right), 0, 0, Mods::default()).as_deref(), Some("\x1b[<34;1;1M"));
        assert_eq!(mouse_bytes(mode, Mouse::Release(Button::Right), 0, 0, Mods::default()).as_deref(), Some("\x1b[<2;1;1m"));
        assert_eq!(mouse_bytes(CLICK, Mouse::Press(Button::Right), 0, 0, Mods::default()).as_deref(), Some("\x1b[M\"!!"));
        assert_eq!(mouse_bytes(CLICK, Mouse::Press(Button::Back), 0, 0, Mods::default()), None, "past ASCII");
    }
}
