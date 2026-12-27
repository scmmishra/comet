use rune::{Key, KeyEvent};

pub enum FindKey {
    Open,
    Step { forward: bool },
}

impl FindKey {
    pub fn of(event: &KeyEvent) -> Option<FindKey> {
        let mods = event.mods;
        match &event.key {
            _ if !mods.cmd || mods.ctrl || mods.alt => None,
            Key::Command('f') if !mods.shift => Some(FindKey::Open),
            Key::Command('g' | 'G') => Some(FindKey::Step { forward: !mods.shift }),
            _ => None,
        }
    }
}

pub fn step(current: Option<usize>, count: usize, forward: bool) -> Option<usize> {
    let last = count.checked_sub(1)?;
    Some(match (current, forward) {
        (None, true) => 0,
        (None, false) => last,
        (Some(at), true) => (at + 1) % count,
        (Some(at), false) => at.checked_sub(1).unwrap_or(last),
    })
}
