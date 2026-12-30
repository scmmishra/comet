use crate::format::grouped;
use crate::shell::Comet;
use rune::{El, TextStyle, col, row, text};
use rune_kit::{Keybind, KeybindVariant, Kit, Link, LinkVariant};

pub fn diff_changes(k: &Kit, added: u32, removed: u32) -> El {
    let font = TextStyle::new(11.0, 440.0).lh(11.0).tracking(0.05).features("'tnum' 1");
    row().gap(8.0).items_center().child(text(format!("+{}", grouped(added.into()))).font(font).color(k.c.success.fg)).child(text(format!("-{}", grouped(removed.into()))).font(font).color(k.c.danger.fg))
}

/// What stands in for content that is not there: a title, why, and the button that goes on.
pub fn notice(k: &Kit, title: &str, reason: Option<&str>, button: El) -> El {
    col()
        .items_center()
        .gap(6.0)
        .max_w(420.0)
        .child(text(title.to_owned()).font(crate::theme::medium(14.0)).color(k.c.text_base))
        .children(reason.map(|reason| text(reason.to_owned()).font(crate::theme::text(13.0)).color(k.c.text_muted).wrap()))
        .child(button)
}

/// A text cut to `lines`, with a button at the cut that shows it all and one below the whole text that cuts it again.
pub fn folded(words: El, lines: usize, open: bool, button: &str, toggle: impl Fn(&mut Comet) + 'static, k: &Kit) -> El {
    let label = if open { "Show less" } else { "Show all" };
    let button = Link::new(label).variant(LinkVariant::Muted).font(crate::theme::text(12.0)).on_press(toggle).build(k).expanded(open).key(button);
    let whole = col().min_w(0.0).items_start();
    // Rune gives a button it has no use for no room, but still paints it. The clip hides it.
    let at_cut = |button: El| rune::row().clip_rounded(0.0).child(button);
    if open { whole.child(words).child(button) } else { whole.child(words.max_lines(lines).ellipsis("… ").ellipsis_el(at_cut(button))) }
}

/// The surface of a popover that takes the keyboard. rune-kit's Popover leaves it with what had it, so keys
/// would go on to the composer behind, numbers would answer its question and Escape would stop the agent.
pub fn popover(k: &Kit, content: El) -> El {
    const RADIUS: f32 = 4.875;
    // The border takes a point of room in CSS, which Rune's does not.
    let surface = col().radius(RADIUS).fill(k.c.layer_02).border(1.0, crate::theme::outline(k.dark)).padding(1.0).child(content);
    k.elevate(surface, &k.elevation.md)
}

pub fn shortcut(keys: &str, k: &Kit) -> El {
    let keys: rune::Shortcut = keys.parse().expect("a shortcut");
    Keybind::new(&keys.menu_keycaps()).variant(KeybindVariant::Ghost).build(k)
}
