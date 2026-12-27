use crate::images::{Images, VIEWED_POINTS};
use crate::protocol::ThreadItem;
use crate::shell::Comet;
use rune::{El, Image, el};
use rune_kit::{ImageZoom, Kit, Preview};

#[derive(Default)]
pub struct ImageViewer {
    pub zoom: ImageZoom,
    viewed: Option<Viewed>,
}

struct Viewed {
    tab: String,
    source: Source,
}

enum Source {
    Attached(Image),
    /// The thread's own picture shows until the core sends the file for its full size.
    File { project: Option<String>, path: String, small: Image },
}

impl Source {
    fn picture(&self, images: &Images) -> Image {
        match self {
            Source::Attached(picture) => picture.clone(),
            Source::File { project, path, small } => images.image_asset(project.as_deref(), path, VIEWED_POINTS).filter(Image::is_ready).unwrap_or_else(|| small.clone()),
        }
    }
}

impl Comet {
    pub fn view_attached_image(&mut self, tab: &str, message: &str, index: usize) {
        let Some(ThreadItem::User { images, .. }) = self.threads.get(tab).and_then(|t| t.item(message)) else { return };
        let Some(picture) = images.get(index).and_then(|image| self.images.decode_base64(&image.data, VIEWED_POINTS)) else { return };
        self.view_image(tab, Source::Attached(picture));
    }

    pub fn view_reply_image(&mut self, tab: &str, path: String, small: Image) {
        let project = self.workspace.tab(tab).map(|t| t.project.clone());
        self.view_image(tab, Source::File { project, path, small });
    }

    fn view_image(&mut self, tab: &str, source: Source) {
        self.close_image();
        self.viewer.viewed = Some(Viewed { tab: tab.to_owned(), source });
    }

    pub fn close_image(&mut self) {
        self.viewer.zoom.reset();
        if let Some(Viewed { source: Source::File { project, path, .. }, .. }) = self.viewer.viewed.take() {
            self.images.forget_image(project.as_deref(), &path, VIEWED_POINTS);
        }
    }

    pub fn close_image_of(&mut self, tab: &str) {
        if self.viewer.viewed.as_ref().is_some_and(|viewed| viewed.tab == tab) {
            self.close_image();
        }
    }
}

pub fn viewer(s: &Comet, tab: &str, window: [f32; 2], reduced_motion: bool, k: &Kit, layer: &mut Vec<El>) {
    let Some(viewed) = s.viewer.viewed.as_ref().filter(|viewed| viewed.tab == tab) else { return };
    let picture = viewed.source.picture(&s.images);
    let Some([w, h]) = picture.size() else { return };
    layer.push(el().key("image-dim").absolute(0.0, 0.0).w_full().h_full().fill(k.c.scrim));
    let image = el().key("viewed-image").role("image").label("Image").pixels(picture.pixels());
    let preview = Preview::new(|s: &mut Comet| &mut s.viewer.zoom, [w as f32, h as f32], image).label("Image").focus_return(s.keyboard_home()).on_close(|s: &mut Comet, _| s.close_image());
    layer.push(preview.build(&s.viewer.zoom, k, window, reduced_motion));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keyboard::tests::{click, get, message, press, sent, settle, window};
    use rune::{Key, Runtime};
    use serde_json::json;

    const SHOT: [u32; 2] = [1000, 500];

    fn with_images() -> Runtime<Comet> {
        let mut rt = window();
        rt.update(|s, _| s.images.setup(std::sync::Arc::new(|| {})));
        let shot = crate::images::tests::bitmap(SHOT[0], SHOT[1]);
        get(&mut rt, message(json!({ "type": "session.history", "tabId": "t", "items": [
            { "type": "user", "id": "u", "text": "Look", "images": [shot] },
            { "type": "text", "id": "a", "text": "![Shot](/code/x/shot.png)", "done": true }
        ] })));
        get(&mut rt, message(json!({ "type": "session.event", "tabId": "t", "event": { "kind": "status", "busy": true, "canStop": true } })));
        rt.state.threads.get("t").unwrap().pictures.load(&rt.state.images, "u", 0, &shot).unwrap().wait().unwrap();
        settle(&mut rt);
        let asked = sent(&rt, "asset.get")[0]["key"].clone();
        send_file(&mut rt, asked);
        rt
    }

    fn send_file(rt: &mut Runtime<Comet>, key: serde_json::Value) {
        get(rt, message(json!({ "type": "asset", "key": key, "data": crate::images::tests::bitmap(4000, 2000).data })));
        rt.state.images.decoded();
        settle(rt);
    }

    fn size(rt: &Runtime<Comet>) -> Option<[f32; 2]> {
        rt.presented("viewed-image").map(|(rect, _)| [rect[2], rect[3]])
    }

    fn open(rt: &mut Runtime<Comet>, label: &str) {
        let [x, y, w, h] = rt.elements().into_iter().find(|e| e.label.as_deref() == Some(label)).unwrap_or_else(|| panic!("{label} shows")).rect;
        rt.pointer_down(x + w / 2.0, y + h / 2.0);
        rt.pointer_up(x + w / 2.0, y + h / 2.0);
        settle(rt);
        if let Some(Viewed { source: Source::Attached(picture), .. }) = &rt.state.viewer.viewed {
            picture.wait().unwrap();
        }
        settle(rt);
    }

    #[test]
    fn a_click_on_a_message_s_image_shows_it_at_its_full_size() {
        let mut rt = with_images();
        open(&mut rt, "Open image");
        assert_eq!(size(&rt), Some([1000.0, 500.0]), "larger than the 480 pixels the thread draws");
        click(&mut rt, "viewed-image");
        assert!(size(&rt).is_some(), "a click on the image itself keeps it open");
    }

    #[test]
    fn a_click_on_a_reply_s_image_shows_it_and_then_the_whole_file() {
        let mut rt = with_images();
        open(&mut rt, "Shot");
        assert!(size(&rt).is_some(), "the picture the thread has shows at once");
        let asked = sent(&rt, "asset.get");
        assert_eq!(asked.len(), 1);
        send_file(&mut rt, asked[0]["key"].clone());
        let viewed = rt.state.viewer.viewed.as_ref().unwrap();
        assert_eq!(viewed.source.picture(&rt.state.images).size(), Some([3072, 1536]));
        press(&mut rt, Key::Escape);
        assert!(size(&rt).is_none());
        open(&mut rt, "Shot");
        assert_eq!(sent(&rt, "asset.get").len(), 1, "a closed image is not kept");
    }

    #[test]
    fn a_file_that_comes_after_the_image_closed_is_not_kept() {
        let mut rt = with_images();
        open(&mut rt, "Shot");
        let late = sent(&rt, "asset.get")[0]["key"].clone();
        press(&mut rt, Key::Escape);
        send_file(&mut rt, late);
        open(&mut rt, "Shot");
        let asked = sent(&rt, "asset.get");
        assert_eq!(asked.len(), 1, "the next look asks for the file again");
        send_file(&mut rt, asked[0]["key"].clone());
        let viewed = rt.state.viewer.viewed.as_ref().unwrap();
        assert_eq!(viewed.source.picture(&rt.state.images).size(), Some([3072, 1536]));
    }

    #[test]
    fn escape_and_a_click_outside_close_the_image_and_leave_the_agent_working() {
        type Way = (&'static str, fn(&mut Runtime<Comet>));
        let ways: [Way; 3] = [("Escape", |rt| press(rt, Key::Escape)), ("a click outside", |rt| {
            rt.pointer_down(20.0, 400.0);
            rt.pointer_up(20.0, 400.0);
            settle(rt);
        }), ("Close", |rt| click(rt, "image-preview-close"))];
        for (way, close) in ways {
            let mut rt = with_images();
            open(&mut rt, "Open image");
            assert!(size(&rt).is_some(), "{way}");
            close(&mut rt);
            assert!(size(&rt).is_none(), "{way}");
            assert!(rt.state.toasts.messages().is_empty(), "{way}: it is no first Escape to stop the agent");
            crate::keyboard::tests::type_words(&mut rt, "hi");
            assert_eq!(rt.state.drafts.text("t"), "hi", "{way}: the composer has the keyboard again");
        }
    }

    #[test]
    fn a_closed_tab_takes_its_open_image_along() {
        let mut rt = with_images();
        open(&mut rt, "Open image");
        assert!(size(&rt).is_some());
        rt.update(|s, _| s.edit(|w| w.close_tab("t")));
        settle(&mut rt);
        assert!(size(&rt).is_none() && rt.state.viewer.viewed.is_none());
    }
}
