use rune::{Anim, Beat, Curve, Easing, El, Sequence};

pub const SWAP: Anim = Anim::new(Curve::tween(0.16, Easing::EASE_OUT));
const FACE_SCALE: f32 = 0.7;
const FACE_BLUR: f32 = 2.0;

const AMBIENT_FPS: f32 = 30.0;
const DIM: f32 = 0.35;
const BREATHS: &[Beat] = &[
    Beat::new(0.0),
    Beat::new(1.2).opacity(DIM),
    Beat::new(2.4),
    Beat::new(3.6).opacity(DIM),
    Beat::new(4.8),
    Beat::new(6.0).opacity(DIM),
    Beat::new(7.2),
    Beat::new(8.4).opacity(DIM),
    Beat::new(9.6),
];
const PULSE: &[Beat] = &[Beat::new(0.0), Beat::new(0.9).opacity(DIM), Beat::new(1.8)];
const APPEAR: &[Beat] = &[Beat::new(0.0).opacity(0.0).scale(0.6), Beat::new(0.16).easing(Easing::EASE_OUT)];

// The core causes most of these changes, and Rune animates a mount or a layout only in a commit the user
// causes. A sequence plays in any commit, so these need no `Tx::animated`, which would move all of the window.

pub fn appear(el: El) -> El {
    el.sequence(Sequence::new(APPEAR).release())
}

/// For what waits for the user: it asks four times, then holds, so an old request costs no frames.
pub fn breathe(el: El) -> El {
    el.sequence(Sequence::new(BREATHS).release().fps(AMBIENT_FPS))
}

pub fn pulse(el: El) -> El {
    el.sequence(Sequence::new(PULSE).repeating().fps(AMBIENT_FPS))
}

/// One of several faces stacked in one place, of which one shows.
pub fn face(el: El, shown: bool) -> El {
    el.opacity(if shown { 1.0 } else { 0.0 })
        .scale(if shown { 1.0 } else { FACE_SCALE })
        .blur(if shown { 0.0 } else { FACE_BLUR })
        .opacity_motion(SWAP)
        .opacity_in_unprompted()
        .scale_motion(SWAP)
        .blur_motion(SWAP)
}
