use rune::{Anim, Drag, El, Phase};

const THRESHOLD: f32 = 4.0;

/// The drag that moves a tab along its strip. The other tabs step aside as it passes them.
#[derive(Default)]
pub struct StripDrag {
    held: Option<Held>,
    pressed: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct Held {
    id: String,
    from: usize,
    to: usize,
    dx: f32,
    step: f32,
}

impl StripDrag {
    /// Whether the button is down on a tab. The strip must not scroll then, or the tab leaves the pointer.
    pub fn pressed(&self) -> bool {
        self.pressed
    }

    /// Follows the pointer. Once a drag ends, names the tab and the place it goes to.
    pub fn follow(&mut self, id: &str, from: usize, widths: &[f32], gap: f32, d: &Drag) -> Option<(String, usize)> {
        match d.phase {
            Phase::Down => self.pressed = true,
            Phase::Move => {
                if self.held.is_some() || d.dx.abs() >= THRESHOLD {
                    self.held = held(id, from, widths, gap, d.dx);
                }
            }
            Phase::Up => {
                self.pressed = false;
                return self.held.take().filter(|_| !d.cancelled()).map(|held| (held.id, held.to));
            }
        }
        None
    }

    /// Draws a tab where the drag has it.
    pub fn place(&self, id: &str, index: usize, tab: El) -> El {
        let Some(held) = &self.held else { return tab.motion(rune::tok::motion::REFLOW) };
        let tab = tab.motion(rune::tok::motion::SNAP).offset(held.shift(index), 0.0);
        if held.id == id { tab.opacity(0.7).raise().offset_motion(Anim::INSTANT) } else { tab }
    }
}

impl Held {
    fn shift(&self, index: usize) -> f32 {
        let (from, to) = (self.from, self.to);
        if index == from {
            self.dx
        } else if from < index && index <= to {
            -self.step
        } else if to <= index && index < from {
            self.step
        } else {
            0.0
        }
    }
}

/// A tab moves past its neighbour once its leading edge passes the neighbour's middle. The strip's ends stop it.
fn held(id: &str, from: usize, widths: &[f32], gap: f32, dx: f32) -> Option<Held> {
    let width = *widths.get(from)?;
    let start = |index: usize| widths[..index].iter().map(|w| w + gap).sum::<f32>();
    let middle = |index: usize| start(index) + widths[index] / 2.0;
    let (left, end) = (start(from), start(widths.len()) - gap);
    let dx = dx.clamp(-left, (end - left - width).max(0.0));
    let to = if dx > 0.0 {
        (from + 1..widths.len()).take_while(|&i| left + width + dx > middle(i)).last()
    } else {
        (0..from).rev().take_while(|&i| left + dx < middle(i)).last()
    };
    Some(Held { id: id.to_owned(), from, to: to.unwrap_or(from), dx, step: width + gap })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GAP: f32 = 4.0;
    const PITCH: f32 = 214.0;
    const EVEN: [f32; 5] = [210.0; 5];

    #[test]
    fn tabs_between_the_place_and_the_target_step_aside() {
        let d = held("t", 1, &EVEN, GAP, 1.6 * PITCH).unwrap();
        assert_eq!(d.to, 3);
        let shifts: Vec<f32> = (0..5).map(|i| d.shift(i)).collect();
        assert_eq!(shifts, [0.0, 1.6 * PITCH, -PITCH, -PITCH, 0.0]);
        let d = held("t", 3, &EVEN, GAP, -1.4 * PITCH).unwrap();
        assert_eq!(d.to, 2, "a tab moves once it passes the middle of the next");
        assert_eq!(d.shift(2), PITCH);
    }

    #[test]
    fn the_dragged_tab_stays_inside_the_strip() {
        let d = held("t", 1, &EVEN[..3], GAP, -5.0 * PITCH).unwrap();
        assert_eq!((d.to, d.dx), (0, -PITCH));
        let d = held("t", 1, &EVEN[..3], GAP, 5.0 * PITCH).unwrap();
        assert_eq!((d.to, d.dx), (2, PITCH));
    }

    #[test]
    fn a_wide_tab_passes_a_narrow_one_at_the_end_and_the_narrow_one_steps_by_its_width() {
        let widths = [200.0, 40.0];
        let d = held("t", 0, &widths, GAP, 500.0).unwrap();
        assert_eq!((d.to, d.dx, d.shift(1)), (1, 44.0, -204.0));
        let d = held("t", 1, &widths, GAP, -110.0).unwrap();
        assert_eq!((d.to, d.shift(0)), (0, 44.0));
        assert_eq!(held("t", 0, &widths, GAP, 10.0).unwrap().to, 0, "a small move leaves it in place");
    }

    #[test]
    fn a_tab_that_is_gone_is_not_dragged() {
        assert_eq!(held("t", 2, &[10.0, 10.0], GAP, 5.0), None);
    }
}
