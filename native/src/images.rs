//! Images the app shows: those attached in the composer, those in the thread's messages, and image files
//! such as projects' icons and the images the panel opens. Each loads when a view first draws it, decoding off
//! the main thread in Rune's image cache, and frees once nothing holds its handle.

use crate::base64;
use crate::protocol::ImageAttachment;
use rune::{Image, ImageCache, Waker};
use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;

/// The pictures a view shows, by source, which it keeps while it holds them.
pub type Kept = Rc<RefCell<HashMap<String, Image>>>;

#[derive(Default)]
pub struct Images {
    /// None until the app's setup gives it a waker, and in tests. Shared, so a view can load images as it draws.
    cache: Option<Rc<ImageCache>>,
    waker: Option<Waker>,
    /// Image files, such as projects' icons, by path. A handle must live to keep its decoded pixels, and views
    /// read the app's state without changing it, so these are kept behind a cell.
    files: RefCell<HashMap<PathBuf, Image>>,
    /// Images in messages, in Markdown and in the panel that still decode. A decode that ends wakes the app, but the view runs
    /// only if `poll` says so.
    decoding: Rc<RefCell<Vec<Image>>>,
}

/// Icons are small, so files decode for 32 points at the Retina scale. SVG rasterizes at that size.
const FILE_POINTS: f32 = 32.0;
const FILE_SCALE: f32 = 2.0;
/// An SVG in text, such as a diagram in a plugin's Markdown, rasterizes for the width of the thread's column.
const PICTURE_POINTS: f32 = 720.0;
/// The longest side an attached image draws at, in a message. The composer and the queue draw it smaller, from
/// the same size, so an image keeps its decoded pixels as it moves from one to the next.
pub const ATTACHED_POINTS: f32 = 240.0;

/// What every GIF file starts with.
const GIF_START: &[u8] = b"GIF8";
/// What every PNG file starts with.
const PNG_START: &[u8] = b"\x89PNG\r\n\x1a\n";
/// The flag of an extended WebP's header that says it animates.
const WEBP_ANIMATES: u8 = 0x02;

impl Images {
    pub fn setup(&mut self, waker: Waker) {
        self.cache = Some(Rc::new(ImageCache::new(waker.clone())));
        self.waker = Some(waker);
    }

    /// An attached image, decoding off the main thread. The caller keeps the handle, since reading the image's
    /// base64 takes milliseconds. A large one decodes to the size it draws at, and a small one to its own. An
    /// animated one decodes at its own size, since Rune reads only the first frame of one it scales.
    fn attached(&self, image: &ImageAttachment) -> Option<Image> {
        let (cache, bytes) = (self.cache.as_ref()?, base64::decode(&image.data)?);
        let picture = if animates(&bytes) { cache.load(bytes) } else { cache.load_scaled(bytes, ATTACHED_POINTS, FILE_SCALE) };
        if !picture.is_ready() {
            self.decoding.borrow_mut().push(picture.clone());
        }
        Some(picture)
    }

    /// Whether one of those images ended decoding since the last call, so the views that show one run again.
    pub fn landed(&self) -> bool {
        let mut decoding = self.decoding.borrow_mut();
        let before = decoding.len();
        decoding.retain(|picture| !picture.is_ready());
        decoding.len() < before
    }

    /// An image file, decoding off the main thread on first use. None before the cache is set up.
    pub fn file(&self, path: &std::path::Path) -> Option<Image> {
        if let Some(cached) = self.files.borrow().get(path) {
            return Some(cached.clone());
        }
        let cache = self.cache.as_ref()?;
        let image = cache.file(path, FILE_POINTS, FILE_SCALE);
        self.files.borrow_mut().insert(path.to_owned(), image.clone());
        Some(image)
    }

    /// An image file at its own size, such as one open in the panel, decoding off the main thread. It is
    /// not kept here: the caller's handle keeps it, so it frees when the caller lets it go. Each call reads the
    /// file. None before the cache is set up.
    pub fn picture(&self, path: &std::path::Path) -> Option<Image> {
        // A cache gives the handle it has for a path while anything holds it, so a changed file takes a cache of its
        // own. A raster image ignores the size, which only an SVG uses.
        let picture = ImageCache::new(self.waker.clone()?).file(path, FILE_POINTS, FILE_SCALE);
        self.decoding.borrow_mut().push(picture.clone());
        Some(picture)
    }

    /// Loads the image files a view shows, such as those a plugin's Markdown names, and keeps each in
    /// `kept` while the view holds it. Only an absolute path loads: the app fetches nothing from the network.
    pub fn file_loader(&self, kept: Kept) -> impl Fn(&str) -> Option<Image> + 'static {
        self.loader(kept, |src| Some(PathBuf::from(src)).filter(|path| path.is_absolute()))
    }

    /// `file_loader` for the images a reply names.
    pub fn reply_loader(&self, kept: Kept) -> impl Fn(&str) -> Option<Image> + 'static {
        self.loader(kept, crate::reply::image_file)
    }

    /// Loads the images whose sources `file` finds a path for.
    fn loader(&self, kept: Kept, file: fn(&str) -> Option<PathBuf>) -> impl Fn(&str) -> Option<Image> + 'static {
        let (cache, decoding) = (self.cache.clone(), self.decoding.clone());
        move |src: &str| {
            if let Some(picture) = kept.borrow().get(src) {
                return Some(picture.clone());
            }
            let picture = cache.as_ref()?.file(file(src)?, PICTURE_POINTS, FILE_SCALE);
            decoding.borrow_mut().push(picture.clone());
            kept.borrow_mut().insert(src.to_owned(), picture.clone());
            Some(picture)
        }
    }
}

/// Whether an image is a GIF, or a WebP or a PNG that animates.
fn animates(bytes: &[u8]) -> bool {
    match bytes {
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', b'V', b'P', b'8', b'X', _, _, _, _, flags, ..] => flags & WEBP_ANIMATES != 0,
        _ => bytes.starts_with(GIF_START) || bytes.strip_prefix(PNG_START).is_some_and(png_animates),
    }
}

/// Whether a PNG's chunks have an `acTL` before the first `IDAT`, as an animated PNG's do.
fn png_animates(mut chunks: &[u8]) -> bool {
    // A chunk is its length, its kind, its data and a checksum of four bytes.
    while let [a, b, c, d, kind @ ..] = chunks {
        if kind.starts_with(b"acTL") || kind.starts_with(b"IDAT") {
            return kind.starts_with(b"acTL");
        }
        let length = u32::from_be_bytes([*a, *b, *c, *d]) as usize;
        chunks = kind.get(4 + length + 4..).unwrap_or_default();
    }
    false
}

/// An image attached to a draft, and its picture once the composer has drawn it.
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

/// The pictures of a thread's messages and of its queue, each loaded as it first draws. They free with the thread.
#[derive(Default)]
pub struct Pictures {
    /// By message, then by place in it.
    by_message: RefCell<HashMap<String, HashMap<usize, Image>>>,
    /// Pictures of the messages sent from the composer, which stay decoded while the messages are on their way back.
    sent: Vec<Image>,
    /// The image files each reply shows.
    files: RefCell<HashMap<String, Kept>>,
}

impl Pictures {
    /// The picture of a message's image. None before the cache is set up, and for an image that is not base64.
    pub fn load(&self, images: &Images, message: &str, index: usize, image: &ImageAttachment) -> Option<Image> {
        if let Some(picture) = self.loaded(message, index) {
            return Some(picture);
        }
        let picture = images.attached(image)?;
        self.by_message.borrow_mut().entry(message.to_owned()).or_default().insert(index, picture.clone());
        Some(picture)
    }

    /// The size a message's image decoded to. None before it has.
    pub fn size(&self, message: &str, index: usize) -> Option<[u32; 2]> {
        self.loaded(message, index)?.size()
    }

    fn loaded(&self, message: &str, index: usize) -> Option<Image> {
        self.by_message.borrow().get(message)?.get(&index).cloned()
    }

    /// The image files a reply shows, for its loader to keep them in.
    pub fn files(&self, reply: &str) -> Kept {
        self.files.borrow_mut().entry(reply.to_owned()).or_default().clone()
    }

    /// How many of the image files a reply shows have decoded.
    pub fn files_landed(&self, reply: &str) -> usize {
        self.files.borrow().get(reply).map_or(0, |kept| kept.borrow().values().filter(|picture| picture.is_ready()).count())
    }

    /// Frees the pictures of messages that are gone.
    pub fn keep(&mut self, message: impl Fn(&str) -> bool) {
        self.by_message.get_mut().retain(|id, _| message(id));
        self.files.get_mut().retain(|id, _| message(id));
    }

    /// Takes the pictures of a message the composer sends, so it shows them at once.
    /// Bounded so decoded handles from older echoed turns do not accumulate indefinitely.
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

    #[test]
    fn a_view_loads_an_image_file_by_absolute_path_and_keeps_it() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        let kept = Rc::new(std::cell::RefCell::new(HashMap::new()));
        let load = images.file_loader(kept.clone());
        let png = concat!(env!("CARGO_MANIFEST_DIR"), "/assets/Comet.icon/Assets/logo.png");
        let image = load(png).expect("an absolute path loads");
        assert!(image.wait().is_ok(), "{:?}", image.wait().err());
        assert_eq!(kept.borrow().len(), 1, "the view keeps what it loaded");
        assert!(load("relative/picture.png").is_none(), "a relative path does not load");
        assert!(load("https://example.com/picture.png").is_none(), "the app fetches nothing");
    }

    /// Names a load's pixels, so a picture that was kept tells from the same one loaded again. Whether it has
    /// decoded does not: a load may decode before the test looks.
    pub fn load_id(picture: &Image) -> u64 {
        picture.pixels().signature().0
    }

    /// A bitmap of one colour, which takes the least to write.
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
        // One pixel, black and then white, a tenth of a second each, over and over.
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
        // One pixel, black and then white, a tenth of a second each, over and over.
        let webp = "UklGRoAAAABXRUJQVlA4WAoAAAACAAAAAAAAAAAAQU5JTQYAAAAAAAAAAABBTk1GJgAAAAAAAAAAAAAAAAAAAGQAAABWUDhMDQAAAC8AAAAAKEABCtD/AgAAQU5NRiYAAAAAAAAAAAAAAAAAAABkAAAAVlA4TA0AAAAvAAAAAOh///vf/wIAAA==";
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEACgAAWn8w0AAAAApJREFUeJxjYAAAAAIAAUivpHEAAAAaZmNUTAAAAAEAAAABAAAAAQAAAAAAAAAAAAEACgAAwQzaBAAAAA5mZEFUAAAAAnicY/gPAAEBAQDDJ73EAAAAAElFTkSuQmCC";
        for animated in [webp, png] {
            let image = attach(animated);
            assert_eq!(image.wait(), Ok([1, 1]));
            assert!(image.is_animated(), "{animated}");
        }
        // A black line of 1000 pixels, in the same extended format as the animated one.
        let webp = "UklGRiwAAABXRUJQVlA4WAoAAAAAAAAA5wMAAAAAVlA4TA0AAAAv5wMAAChAAQrQ/wIAAA==";
        assert_eq!(attach(webp).wait(), Ok([480, 1]));
        let png = include_bytes!("../assets/Comet.icon/Assets/logo.png");
        assert_eq!(attach(&base64::encode(png)).wait(), Ok([480, 480]));
    }

    #[test]
    fn the_view_runs_once_an_open_image_decoded() {
        let mut images = Images::default();
        images.setup(std::sync::Arc::new(|| {}));
        let picture = images.picture(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/assets/Comet.icon/Assets/logo.png"))).unwrap();
        picture.wait().unwrap();
        assert!(images.landed());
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
        // The decoder wakes the app once it has let the picture go.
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
}
