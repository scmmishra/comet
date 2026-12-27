use crate::base64;
use crate::core::Core;
use crate::protocol::{ClientMessage, ImageAttachment};
use rune::{Image, ImageCache, Waker};
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::{Duration, Instant};

pub type Kept = Rc<RefCell<HashMap<String, Image>>>;
type Assets = Rc<RefCell<HashMap<String, AssetEntry>>>;

pub const FILE_POINTS: f32 = 32.0;
const FILE_SCALE: f32 = 2.0;
pub const PICTURE_POINTS: f32 = 720.0;
pub const ATTACHED_POINTS: f32 = 240.0;
// 3072 pixels, as the iOS viewer decodes.
pub const VIEWED_POINTS: f32 = 1536.0;
const PROJECT_ICON: &str = "project-icon";
const IMAGE: &str = "image";

const GIF_START: &[u8] = b"GIF8";
const PNG_START: &[u8] = b"\x89PNG\r\n\x1a\n";
const WEBP_ANIMATES: u8 = 0x02;
// A missing image may appear later, as a turn writes it, so it is asked for again after this.
const MISSING_TTL: Duration = Duration::from_secs(3);
// Keep decoded full-size reply pictures bounded across long sessions. Project icons and small images stay cached.
const MAX_READY_IMAGES: usize = 64;
const REPLY_IMAGE_KEY_PREFIX: &str = "image@720pt:";
const _: () = assert!(PICTURE_POINTS as u32 == 720);

enum AssetEntry {
    Pending { points: f32 },
    Ready { image: Image, used: u64 },
    Missing(Instant),
}

#[derive(Default)]
pub struct Images {
    cache: Option<Rc<ImageCache>>,
    core: Option<Core>,
    assets: Assets,
    use_clock: Rc<Cell<u64>>,
    version: Cell<u64>,
    decoding: Rc<RefCell<Vec<Image>>>,
}

impl Images {
    pub fn setup(&mut self, waker: Waker) {
        self.cache = Some(Rc::new(ImageCache::new(waker)));
    }

    pub fn attach_core(&mut self, core: Core) {
        self.core = Some(core);
    }

    pub fn version(&self) -> u64 {
        self.version.get()
    }

    fn attached(&self, image: &ImageAttachment) -> Option<Image> {
        self.decode_base64(&image.data, ATTACHED_POINTS)
    }

    pub fn decode_base64(&self, data: &str, points: f32) -> Option<Image> {
        self.decode_bytes(base64::decode(data)?, points)
    }

    fn decode_bytes(&self, bytes: Vec<u8>, points: f32) -> Option<Image> {
        let cache = self.cache.as_ref()?;
        let picture = if animates(&bytes) { cache.load(bytes) } else { cache.load_scaled(bytes, points, FILE_SCALE) };
        if !picture.is_ready() {
            self.decoding.borrow_mut().push(picture.clone());
        }
        Some(picture)
    }

    pub fn landed(&self) -> bool {
        let mut decoding = self.decoding.borrow_mut();
        let before = decoding.len();
        decoding.retain(|picture| !picture.is_ready());
        decoding.len() < before
    }

    pub fn project_icon(&self, project: &str, path: &str) -> Option<Image> {
        let fetch = Fetch { key: format!("{PROJECT_ICON}:{project}\0{path}"), kind: PROJECT_ICON, project: Some(project.to_owned()), path: path.to_owned(), points: FILE_POINTS };
        fetch.run(&self.assets, &self.use_clock, self.core.as_ref())
    }

    pub fn image_asset(&self, project: Option<&str>, path: &str, points: f32) -> Option<Image> {
        Fetch::image(project, path, points).run(&self.assets, &self.use_clock, self.core.as_ref())
    }

    pub fn forget_image(&self, project: Option<&str>, path: &str, points: f32) {
        self.assets.borrow_mut().remove(&Fetch::image(project, path, points).key);
    }

    pub fn take_asset(&self, key: String, data: Option<String>, missing: bool) -> bool {
        // A closed viewer forgets its image, and the core's answer may still come.
        let points = match self.assets.borrow().get(&key) {
            Some(AssetEntry::Pending { points }) => *points,
            _ => return false,
        };
        let picture = if missing { None } else { data.and_then(|data| self.decode_base64(&data, points)) };
        let entry = match picture {
            Some(image) => AssetEntry::Ready { image, used: next_tick(&self.use_clock) },
            None => AssetEntry::Missing(Instant::now()),
        };
        let mut assets = self.assets.borrow_mut();
        assets.insert(key, entry);
        evict_ready_images(&mut assets, MAX_READY_IMAGES);
        drop(assets);
        self.version.set(self.version.get() + 1);
        true
    }

    pub fn clear_missing(&self) {
        let mut assets = self.assets.borrow_mut();
        let before = assets.len();
        assets.retain(|_, entry| !matches!(entry, AssetEntry::Missing(_)));
        if assets.len() < before {
            self.version.set(self.version.get() + 1);
        }
    }

    // A reconnected core never answers what the old connection asked, so those ask again.
    pub fn reset_pending(&self) {
        let mut assets = self.assets.borrow_mut();
        let before = assets.len();
        assets.retain(|_, entry| !matches!(entry, AssetEntry::Pending { .. }));
        if assets.len() < before {
            self.version.set(self.version.get() + 1);
        }
    }

    pub fn file_loader(&self, project: Option<String>, kept: Kept) -> impl Fn(&str) -> Option<Image> + 'static {
        self.loader(project, kept, |src| (src.starts_with('/') || src.starts_with("~/")).then(|| src.to_owned()))
    }

    pub fn reply_loader(&self, project: Option<String>, kept: Kept) -> impl Fn(&str) -> Option<Image> + 'static {
        self.loader(project, kept, crate::reply::image_path)
    }

    fn loader(&self, project: Option<String>, kept: Kept, image_path: fn(&str) -> Option<String>) -> impl Fn(&str) -> Option<Image> + 'static {
        let (assets, clock, core) = (self.assets.clone(), self.use_clock.clone(), self.core.clone());
        move |src: &str| {
            if let Some(picture) = kept.borrow().get(src) {
                return Some(picture.clone());
            }
            let picture = Fetch::image(project.as_deref(), &image_path(src)?, PICTURE_POINTS).run(&assets, &clock, core.as_ref())?;
            kept.borrow_mut().insert(src.to_owned(), picture.clone());
            Some(picture)
        }
    }
}

fn next_tick(clock: &Cell<u64>) -> u64 {
    let next = clock.get() + 1;
    clock.set(next);
    next
}

fn evict_ready_images(assets: &mut HashMap<String, AssetEntry>, limit: usize) {
    let ready_images = assets.iter().filter(|(k, v)| k.starts_with(REPLY_IMAGE_KEY_PREFIX) && matches!(v, AssetEntry::Ready { .. })).count();
    if ready_images <= limit {
        return;
    }
    let to_drop = ready_images - limit;
    let mut candidates: Vec<(u64, String)> = assets
        .iter()
        .filter_map(|(k, v)| match v {
            AssetEntry::Ready { used, .. } if k.starts_with(REPLY_IMAGE_KEY_PREFIX) => Some((*used, k.clone())),
            _ => None,
        })
        .collect();
    candidates.sort_by_key(|(used, _)| *used);
    for (_, key) in candidates.into_iter().take(to_drop) {
        assets.remove(&key);
    }
}

struct Fetch {
    key: String,
    kind: &'static str,
    project: Option<String>,
    path: String,
    points: f32,
}

impl Fetch {
    fn image(project: Option<&str>, path: &str, points: f32) -> Fetch {
        // The key holds the size, since the same file decodes at each size a view asks for.
        let size = points as u32;
        let (key, project) = match project {
            Some(p) if !path.starts_with('/') && !path.starts_with("~/") => (format!("{IMAGE}@{size}pt:{p}\0{path}"), Some(p.to_owned())),
            _ => (format!("{IMAGE}@{size}pt:{path}"), None),
        };
        Fetch { key, kind: IMAGE, project, path: path.to_owned(), points }
    }

    fn run(self, assets: &Assets, clock: &Cell<u64>, core: Option<&Core>) -> Option<Image> {
        {
            let mut map = assets.borrow_mut();
            match map.get_mut(&self.key) {
                Some(AssetEntry::Ready { image, used }) => {
                    *used = next_tick(clock);
                    return Some(image.clone());
                }
                Some(AssetEntry::Missing(at)) if at.elapsed() >= MISSING_TTL => {}
                Some(_) => return None,
                None => {}
            }
        }
        let core = core?;
        assets.borrow_mut().insert(self.key.clone(), AssetEntry::Pending { points: self.points });
        core.send(&ClientMessage::AssetGet { key: self.key, kind: self.kind.into(), project: self.project, path: self.path, req_id: None });
        None
    }
}

fn animates(bytes: &[u8]) -> bool {
    match bytes {
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', b'V', b'P', b'8', b'X', _, _, _, _, flags, ..] => flags & WEBP_ANIMATES != 0,
        _ => bytes.starts_with(GIF_START) || bytes.strip_prefix(PNG_START).is_some_and(png_animates),
    }
}

fn png_animates(mut chunks: &[u8]) -> bool {
    while let [a, b, c, d, kind @ ..] = chunks {
        if kind.starts_with(b"acTL") || kind.starts_with(b"IDAT") {
            return kind.starts_with(b"acTL");
        }
        let length = u32::from_be_bytes([*a, *b, *c, *d]) as usize;
        chunks = kind.get(4 + length + 4..).unwrap_or_default();
    }
    false
}

pub struct Attached {
    pub image: ImageAttachment,
    picture: OnceCell<Image>,
}

impl Attached {
    pub fn picture(&self, images: &Images) -> Option<&Image> {
        if self.picture.get().is_none() {
            let _ = self.picture.set(images.attached(&self.image)?);
        }
        self.picture.get()
    }
}

impl From<ImageAttachment> for Attached {
    fn from(image: ImageAttachment) -> Attached {
        Attached { image, picture: OnceCell::new() }
    }
}

#[derive(Default)]
pub struct Pictures {
    by_message: RefCell<HashMap<String, HashMap<usize, Image>>>,
    sent: Vec<Image>,
    files: RefCell<HashMap<String, Kept>>,
}

impl Pictures {
    pub fn load(&self, images: &Images, message: &str, index: usize, image: &ImageAttachment) -> Option<Image> {
        if let Some(picture) = self.loaded(message, index) {
            return Some(picture);
        }
        let picture = images.attached(image)?;
        self.by_message.borrow_mut().entry(message.to_owned()).or_default().insert(index, picture.clone());
        Some(picture)
    }

    pub fn size(&self, message: &str, index: usize) -> Option<[u32; 2]> {
        self.loaded(message, index)?.size()
    }

    fn loaded(&self, message: &str, index: usize) -> Option<Image> {
        self.by_message.borrow().get(message)?.get(&index).cloned()
    }

    pub fn files(&self, reply: &str) -> Kept {
        self.files.borrow_mut().entry(reply.to_owned()).or_default().clone()
    }

    pub fn files_landed(&self, reply: &str) -> usize {
        self.files.borrow().get(reply).map_or(0, |kept| kept.borrow().values().filter(|picture| picture.is_ready()).count())
    }

    pub fn keep(&mut self, message: impl Fn(&str) -> bool) {
        self.by_message.get_mut().retain(|id, _| message(id));
        self.files.get_mut().retain(|id, _| message(id));
    }

    pub fn sent(&mut self, attached: &[Attached]) {
        const MAX_SENT_KEPT: usize = 16;
        self.sent.extend(attached.iter().filter_map(|a| a.picture.get().cloned()));
        if self.sent.len() > MAX_SENT_KEPT {
            let drop_count = self.sent.len() - MAX_SENT_KEPT;
            self.sent.drain(..drop_count);
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    const LOGO: &[u8] = include_bytes!("../assets/Comet.icon/Assets/logo.png");

    fn connected() -> (Images, Core) {
        let (mut images, core) = (Images::default(), Core::default());
        images.setup(std::sync::Arc::new(|| {}));
        images.attach_core(core.clone());
        (images, core)
    }

    fn asked(core: &Core) -> Vec<String> {
        core.sent().into_iter().map(|m| {
            assert_eq!(m["type"], "asset.get");
            m["key"].as_str().unwrap().to_owned()
        }).collect()
    }

    #[test]
    fn a_project_icon_is_asked_for_once_and_kept_once_it_comes() {
        let (images, core) = connected();
        assert!(images.project_icon("/code/x", "logo.png").is_none(), "nothing shows while the core reads it");
        assert!(images.project_icon("/code/x", "logo.png").is_none());
        let sent = core.sent();
        assert_eq!(sent, [serde_json::json!({ "type": "asset.get", "key": "project-icon:/code/x\u{0}logo.png", "kind": "project-icon", "project": "/code/x", "path": "logo.png" })]);
        let version = images.version();
        assert!(images.take_asset("project-icon:/code/x\0logo.png".into(), Some(base64::encode(LOGO)), false));
        assert_eq!(images.version(), version + 1);
        let icon = images.project_icon("/code/x", "logo.png").expect("it shows once it came");
        assert_eq!(icon.wait(), Ok([64, 64]), "an icon decodes at its small size");
        assert!(images.project_icon("/code/x", "logo.png").is_some());
        assert!(asked(&core).is_empty(), "it is not asked for again");
        images.project_icon("/code/x", "gone.png");
        images.take_asset("project-icon:/code/x\0gone.png".into(), None, true);
        assert!(images.project_icon("/code/x", "gone.png").is_none());
        assert_eq!(asked(&core), ["project-icon:/code/x\0gone.png"], "a missing icon is asked for once");
    }

    #[test]
    fn an_image_by_a_projects_path_is_keyed_by_the_project_and_one_by_an_absolute_path_is_not() {
        let (images, core) = connected();
        images.image_asset(Some("/code/x"), "shot.png", FILE_POINTS);
        images.image_asset(Some("/code/x"), "/tmp/shot.png", FILE_POINTS);
        images.image_asset(Some("/code/x"), "~/shot.png", FILE_POINTS);
        images.image_asset(None, "/tmp/shot.png", FILE_POINTS);
        let sent = core.sent();
        let keys: Vec<_> = sent.iter().map(|m| m["key"].as_str().unwrap()).collect();
        assert_eq!(keys, ["image@32pt:/code/x\0shot.png", "image@32pt:/tmp/shot.png", "image@32pt:~/shot.png"]);
        let projects: Vec<_> = sent.iter().map(|m| m.get("project").cloned()).collect();
        assert_eq!(projects, [Some("/code/x".into()), None, None], "an absolute path does not depend on the project folder");
    }

    #[test]
    fn an_image_asked_for_at_two_sizes_decodes_at_each() {
        let (images, core) = connected();
        images.image_asset(None, "/tmp/logo.png", FILE_POINTS);
        images.image_asset(None, "/tmp/logo.png", PICTURE_POINTS);
        let keys = asked(&core);
        assert_eq!(keys, ["image@32pt:/tmp/logo.png", "image@720pt:/tmp/logo.png"]);
        for key in keys {
            images.take_asset(key, Some(base64::encode(LOGO)), false);
        }
        assert_eq!(images.image_asset(None, "/tmp/logo.png", FILE_POINTS).unwrap().wait(), Ok([64, 64]));
        assert_eq!(images.image_asset(None, "/tmp/logo.png", PICTURE_POINTS).unwrap().wait(), Ok([1024, 1024]));
    }

    #[test]
    fn a_missing_image_is_asked_for_again_only_after_a_while_or_a_clear() {
        let (images, core) = connected();
        let key = "image@32pt:/tmp/later.png";
        images.image_asset(None, "/tmp/later.png", FILE_POINTS);
        images.take_asset(key.into(), None, true);
        assert!(images.image_asset(None, "/tmp/later.png", FILE_POINTS).is_none());
        assert_eq!(asked(&core), [key], "a missing image is not asked for on every frame");
        images.clear_missing();
        assert!(images.image_asset(None, "/tmp/later.png", FILE_POINTS).is_none());
        assert_eq!(asked(&core), [key], "a clear asks again");
        images.take_asset(key.into(), None, true);
        images.assets.borrow_mut().insert(key.into(), AssetEntry::Missing(Instant::now() - MISSING_TTL));
        images.image_asset(None, "/tmp/later.png", FILE_POINTS);
        assert_eq!(asked(&core), [key], "an old miss asks again");
        images.take_asset(key.into(), Some(base64::encode(LOGO)), false);
        assert!(images.image_asset(None, "/tmp/later.png", FILE_POINTS).is_some(), "it shows once it exists");
        assert!(asked(&core).is_empty());
    }

    #[test]
    fn data_that_is_not_base64_reads_as_missing() {
        let (images, core) = connected();
        images.image_asset(None, "/tmp/a.png", FILE_POINTS);
        images.take_asset("image@32pt:/tmp/a.png".into(), Some("not base64!".into()), false);
        assert!(images.image_asset(None, "/tmp/a.png", FILE_POINTS).is_none());
        images.image_asset(None, "/tmp/b.png", FILE_POINTS);
        images.take_asset("image@32pt:/tmp/b.png".into(), None, false);
        assert!(images.image_asset(None, "/tmp/b.png", FILE_POINTS).is_none());
        assert_eq!(asked(&core).len(), 2, "neither is asked for again");
        assert!(images.decode_base64("not base64!", PICTURE_POINTS).is_none());
    }

    #[test]
    fn a_reconnect_asks_again_for_what_had_not_come() {
        let (images, core) = connected();
        images.image_asset(None, "/tmp/a.png", FILE_POINTS);
        images.image_asset(None, "/tmp/b.png", FILE_POINTS);
        images.take_asset("image@32pt:/tmp/b.png".into(), Some(base64::encode(LOGO)), false);
        let _ = core.sent();
        images.reset_pending();
        images.image_asset(None, "/tmp/a.png", FILE_POINTS);
        images.image_asset(None, "/tmp/b.png", FILE_POINTS);
        assert_eq!(asked(&core), ["image@32pt:/tmp/a.png"]);
    }

    #[test]
    fn a_view_asks_for_an_image_by_absolute_or_home_path_and_keeps_it() {
        for reply in [false, true] {
            let (images, core) = connected();
            let kept = Rc::new(std::cell::RefCell::new(HashMap::new()));
            let project = Some("/code/x".to_owned());
            type Loader = Box<dyn Fn(&str) -> Option<Image>>;
            let load: Loader = if reply { Box::new(images.reply_loader(project, kept.clone())) } else { Box::new(images.file_loader(project, kept.clone())) };
            for other in ["relative/picture.png", "https://example.com/picture.png", "http://example.com/picture.png"] {
                assert!(load(other).is_none(), "{other}");
            }
            assert!(asked(&core).is_empty(), "the app fetches nothing by a relative path or a URL");
            assert!(load("/tmp/shot.png").is_none(), "nothing shows while the core reads it");
            assert!(load("~/shot.png").is_none());
            assert!(load("/tmp/shot.png").is_none());
            assert_eq!(asked(&core), ["image@720pt:/tmp/shot.png", "image@720pt:~/shot.png"]);
            assert!(kept.borrow().is_empty());
            images.take_asset("image@720pt:/tmp/shot.png".into(), Some(base64::encode(LOGO)), false);
            let image = load("/tmp/shot.png").expect("it shows once it came");
            assert_eq!(image.wait(), Ok([1024, 1024]), "a picture decodes at up to its full size");
            assert_eq!(kept.borrow().len(), 1, "the view keeps what it loaded");
            assert_eq!(load_id(&load("/tmp/shot.png").unwrap()), load_id(&image));
        }
    }

    #[test]
    fn the_view_runs_once_an_image_that_came_decoded() {
        let (images, _core) = connected();
        let picture = images.decode_base64(&base64::encode(LOGO), PICTURE_POINTS).unwrap();
        picture.wait().unwrap();
        assert!(images.landed());
        assert!(!images.landed());
    }

    impl Images {
        pub fn decoded(&self) {
            self.assets.borrow().values().for_each(|entry| if let AssetEntry::Ready { image, .. } = entry { image.wait().unwrap(); });
        }
    }

    pub fn load_id(picture: &Image) -> u64 {
        picture.pixels().signature().0
    }

    pub fn bitmap(width: u32, height: u32) -> ImageAttachment {
        let row = (width as usize * 3).next_multiple_of(4);
        let size = 54 + row * height as usize;
        let mut bytes = b"BM".to_vec();
        bytes.extend([size as u32, 0, 54, 40, width, height, 1 | 24 << 16, 0, 0, 0, 0, 0, 0].iter().flat_map(|n| n.to_le_bytes()));
        bytes.resize(size, 0x7f);
        ImageAttachment { media_type: "image/png".into(), data: base64::encode(&bytes) }
    }

    #[test]
    fn an_attached_image_decodes_to_the_size_it_draws_at_and_a_small_one_to_its_own() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        for (size, decoded) in [([1024, 1024], [480, 480]), ([2000, 500], [480, 120]), ([500, 2000], [120, 480]), ([300, 200], [300, 200]), ([40, 30], [40, 30])] {
            let image = images.attached(&bitmap(size[0], size[1])).expect("it loads");
            assert_eq!(image.wait(), Ok(decoded), "{size:?}");
        }
    }

    #[test]
    fn an_attached_gif_animates() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        let frame = |color: u8| [&[0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2][..], &[0x44 + 8 * color, 1, 0]].concat();
        let start = [&b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff\x21\xff\x0bNETSCAPE2.0\x03\x01\0\0\0"[..]].concat();
        let gif = [start, frame(0), frame(1), vec![0x3b]].concat();
        let image = images.attached(&ImageAttachment { media_type: "image/gif".into(), data: base64::encode(&gif) }).unwrap();
        assert_eq!(image.wait(), Ok([1, 1]));
        assert!(image.is_animated());
    }

    #[test]
    fn an_attached_webp_or_png_animates_if_it_has_frames_and_is_scaled_if_not() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        let attach = |data: &str| images.attached(&ImageAttachment { media_type: "image/png".into(), data: data.into() }).unwrap();
        let webp = "UklGRoAAAABXRUJQVlA4WAoAAAACAAAAAAAAAAAAQU5JTQYAAAAAAAAAAABBTk1GJgAAAAAAAAAAAAAAAAAAAGQAAABWUDhMDQAAAC8AAAAAKEABCtD/AgAAQU5NRiYAAAAAAAAAAAAAAAAAAABkAAAAVlA4TA0AAAAvAAAAAOh///vf/wIAAA==";
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEACgAAWn8w0AAAAApJREFUeJxjYAAAAAIAAUivpHEAAAAaZmNUTAAAAAEAAAABAAAAAQAAAAAAAAAAAAEACgAAwQzaBAAAAA5mZEFUAAAAAnicY/gPAAEBAQDDJ73EAAAAAElFTkSuQmCC";
        for animated in [webp, png] {
            let image = attach(animated);
            assert_eq!(image.wait(), Ok([1, 1]));
            assert!(image.is_animated(), "{animated}");
        }
        let webp = "UklGRiwAAABXRUJQVlA4WAoAAAAAAAAA5wMAAAAAVlA4TA0AAAAv5wMAAChAAQrQ/wIAAA==";
        assert_eq!(attach(webp).wait(), Ok([480, 1]));
        let png = include_bytes!("../assets/Comet.icon/Assets/logo.png");
        assert_eq!(attach(&base64::encode(png)).wait(), Ok([480, 480]));
    }

    #[test]
    fn the_view_runs_once_an_open_image_decoded() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        let png = include_bytes!("../assets/Comet.icon/Assets/logo.png");
        let picture = images.decode_base64(&base64::encode(png), PICTURE_POINTS).unwrap();
        let waited = !images.decoding.borrow().is_empty();
        picture.wait().unwrap();
        assert_eq!(images.landed(), waited);
        assert!(!images.landed());
    }

    #[test]
    fn a_threads_pictures_load_once_and_free_with_it() {
        let mut images = Images::default();
        let (woke, wakes) = std::sync::mpsc::channel();
        images.setup(std::sync::Arc::new(move || woke.send(()).unwrap_or_default()));
        let image = bitmap(300, 200);
        let pictures = Pictures::default();
        assert_eq!(pictures.size("u1", 0), None);
        let picture = pictures.load(&images, "u1", 0, &image).unwrap();
        let waited_for = !images.decoding.borrow().is_empty();
        assert!(waited_for || picture.is_ready(), "a row that draws before it decoded draws again");
        wakes.recv().unwrap();
        assert_eq!(pictures.size("u1", 0), Some([300, 200]));
        assert_eq!(images.landed(), waited_for, "the view runs once it decoded");
        images.decoding.borrow_mut().push(picture.clone());
        assert!(images.landed(), "also when the decode ended before the row drew");
        assert!(!images.landed(), "and only once");
        let first = load_id(&picture);
        assert_eq!(load_id(&pictures.load(&images, "u1", 0, &image).unwrap()), first, "it is not read again");
        drop((picture, pictures));
        assert_ne!(load_id(&images.attached(&image).unwrap()), first, "nothing kept the decoded image");
    }

    #[test]
    fn a_sent_image_stays_decoded_until_its_message_comes_back() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        let attached = Attached::from(bitmap(301, 200));
        let picture = attached.picture(&images).unwrap();
        picture.wait().unwrap();
        let first = load_id(picture);
        let mut pictures = Pictures::default();
        pictures.sent(std::slice::from_ref(&attached));
        let image = attached.image.clone();
        drop(attached);
        assert_eq!(load_id(&pictures.load(&images, "u1", 0, &image).unwrap()), first);
    }

    #[test]
    fn clear_missing_and_reset_pending_bump_version_only_when_entries_are_removed() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        images.attach_core(Core::default());
        let v0 = images.version();
        images.clear_missing();
        images.reset_pending();
        assert_eq!(images.version(), v0, "no entries removed, version stays put");

        let _ = images.image_asset(None, "/a.png", PICTURE_POINTS);
        images.reset_pending();
        let v1 = images.version();
        assert!(v1 > v0, "removing a pending entry bumps version");
        images.reset_pending();
        assert_eq!(images.version(), v1, "second reset is a no-op");

        let _ = images.image_asset(None, "/missing.png", PICTURE_POINTS);
        images.take_asset("image@720pt:/missing.png".into(), None, true);
        let v2 = images.version();
        images.clear_missing();
        assert!(images.version() > v2, "clearing a missing entry bumps version so memoized rows re-ask");
    }

    #[test]
    fn ready_image_cache_evicts_oldest_images_and_keeps_project_icons() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        images.attach_core(Core::default());
        let png = base64::encode(include_bytes!("../assets/Comet.icon/Assets/logo.png"));
        let _ = images.project_icon("/repo", "icon.png");
        let _ = images.image_asset(None, "/plugin-item.png", FILE_POINTS);
        images.take_asset("project-icon:/repo\0icon.png".into(), Some(png.clone()), false);
        images.take_asset("image@32pt:/plugin-item.png".into(), Some(png.clone()), false);
        for i in 0..(MAX_READY_IMAGES + 4) {
            let _ = images.image_asset(None, &format!("/shot-{i}.png"), PICTURE_POINTS);
            images.take_asset(format!("image@720pt:/shot-{i}.png"), Some(png.clone()), false);
        }
        let assets = images.assets.borrow();
        let ready_images = assets.iter().filter(|(k, v)| k.starts_with(REPLY_IMAGE_KEY_PREFIX) && matches!(v, AssetEntry::Ready { .. })).count();
        assert_eq!(ready_images, MAX_READY_IMAGES);
        assert!(assets.contains_key("project-icon:/repo\0icon.png"), "project icons stay cached");
        assert!(assets.contains_key("image@32pt:/plugin-item.png"), "small plugin item images stay cached");
        assert!(!assets.contains_key("image@720pt:/shot-0.png"), "oldest image was evicted");
        assert!(assets.contains_key(&format!("image@720pt:/shot-{}.png", MAX_READY_IMAGES + 3)), "newest image stays");
    }
}
