//! Images sent with a message: PNG, JPEG, GIF or WebP,
//! up to the size Claude takes.

use crate::base64;
use crate::protocol::ImageAttachment;
use std::path::Path;

/// The largest image Claude takes, in bytes before base64 (`MAX_IMAGE_BYTES` in the protocol).
pub const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
/// The most a message's images come to, in bytes before base64 (`MAX_MESSAGE_IMAGE_BYTES` in the protocol).
const MAX_MESSAGE_IMAGE_BYTES: usize = 12 * 1024 * 1024;
/// The extensions of the images Claude reads, which the attach dialog offers.
pub const EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

/// Whether a file is an image to send, by its extension. A folder is not.
pub fn is_image(path: &Path) -> bool {
    path.extension().is_some_and(|e| EXTENSIONS.contains(&e.to_string_lossy().to_lowercase().as_str())) && !path.is_dir()
}

/// The type of an image by its first bytes (`IMAGE_TYPES` in the protocol). A file's name can say otherwise,
/// and the agent refuses an image whose type is wrong.
fn sniff(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, ..] => Some("image/png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

/// Reads an image file. The error says why it cannot be sent.
pub fn read(path: &Path) -> Result<ImageAttachment, String> {
    let name = path.file_name().map_or_else(|| "This file".to_owned(), |n| n.to_string_lossy().into_owned());
    let size = std::fs::metadata(path).map_err(|e| format!("{name} could not be read: {e}"))?.len();
    if size > MAX_IMAGE_BYTES {
        return Err(format!("{name} is larger than {} MB.", MAX_IMAGE_BYTES / 1024 / 1024));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("{name} could not be read: {e}"))?;
    let media_type = sniff(&bytes).ok_or_else(|| format!("{name} is not a PNG, JPEG, GIF or WebP image."))?;
    Ok(ImageAttachment { media_type: media_type.to_owned(), data: base64::encode(&bytes) })
}

/// A pasted image, such as a screenshot, which the clipboard holds as PNG.
pub fn from_png(png: &[u8]) -> Result<ImageAttachment, String> {
    if png.len() as u64 > MAX_IMAGE_BYTES {
        return Err(format!("The pasted image is larger than {} MB.", MAX_IMAGE_BYTES / 1024 / 1024));
    }
    Ok(ImageAttachment { media_type: "image/png".into(), data: base64::encode(png) })
}

/// Checks that a message's images fit in one message. The error says why they do not.
pub fn check_total<'a>(images: impl IntoIterator<Item = &'a ImageAttachment>) -> Result<(), String> {
    // Four base64 characters hold three bytes.
    let total = images.into_iter().map(|image| image.data.len()).sum::<usize>() / 4 * 3;
    if total > MAX_MESSAGE_IMAGE_BYTES {
        return Err(format!("The message's images are larger than {} MB together.", MAX_MESSAGE_IMAGE_BYTES / 1024 / 1024));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_an_image_from_other_files_and_reads_it() {
        let dir = std::env::temp_dir().join(format!("comet-attach-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (text, png, folder) = (dir.join("notes.txt"), dir.join("shot.PNG"), dir.join("shots.png"));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(&text, "hi").unwrap();
        std::fs::write(&png, [137, 80, 78, 71, 13, 10, 26, 10]).unwrap();
        assert_eq!([&text, &png, &folder].map(|path| is_image(path)), [false, true, false]);
        let image = read(&png).unwrap();
        assert_eq!((image.media_type.as_str(), image.data.as_str()), ("image/png", "iVBORw0KGgo="));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn takes_an_image_s_type_from_its_bytes_not_its_name() {
        let dir = std::env::temp_dir().join(format!("comet-sniff-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let path = dir.join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        };
        let read_type = |path: &Path| read(path).map(|image| image.media_type);
        assert_eq!(read_type(&file("photo.png", &[0xFF, 0xD8, 0xFF, 0xE0])), Ok("image/jpeg".into()));
        assert_eq!(read_type(&file("anim.jpg", b"GIF89a")), Ok("image/gif".into()));
        assert_eq!(read_type(&file("shot.gif", b"RIFF\0\0\0\0WEBPVP8 ")), Ok("image/webp".into()));
        assert_eq!(read_type(&file("shot.webp", &[137, 80, 78, 71, 13, 10, 26, 10])), Ok("image/png".into()));
        assert_eq!(read_type(&file("notes.png", b"hello")), Err("notes.png is not a PNG, JPEG, GIF or WebP image.".into()));
        let _ = std::fs::remove_dir_all(dir);
    }
}
