//! Images sent with a message: PNG, JPEG, GIF or WebP,
//! up to the size Claude takes.

use crate::base64;
use crate::protocol::ImageAttachment;
use std::path::Path;

/// The largest image Claude takes, in bytes before base64 (`MAX_IMAGE_BYTES` in the protocol).
pub const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
/// The most a message's images come to, in bytes before base64 (`MAX_MESSAGE_IMAGE_BYTES` in the protocol).
const MAX_MESSAGE_IMAGE_BYTES: usize = 12 * 1024 * 1024;
/// The image types Claude reads, by extension (`IMAGE_TYPES` in the protocol).
const TYPES: [(&str, &str); 5] = [("png", "image/png"), ("jpg", "image/jpeg"), ("jpeg", "image/jpeg"), ("gif", "image/gif"), ("webp", "image/webp")];
/// The extensions the attach dialog offers.
pub const EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

/// The type of the image a file holds, by its extension. None for any other file, and for a folder.
pub fn media_type(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_string_lossy().to_lowercase();
    TYPES.iter().find(|(e, _)| *e == extension).map(|(_, media_type)| *media_type).filter(|_| !path.is_dir())
}

/// Reads an image file. The error says why it cannot be sent.
pub fn read(path: &Path, media_type: &str) -> Result<ImageAttachment, String> {
    let name = path.file_name().map_or_else(|| "This file".to_owned(), |n| n.to_string_lossy().into_owned());
    let size = std::fs::metadata(path).map_err(|e| format!("{name} could not be read: {e}"))?.len();
    if size > MAX_IMAGE_BYTES {
        return Err(format!("{name} is larger than {} MB.", MAX_IMAGE_BYTES / 1024 / 1024));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("{name} could not be read: {e}"))?;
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
        std::fs::write(&png, [137, 80, 78, 71]).unwrap();
        assert_eq!([&text, &png, &folder].map(|path| media_type(path)), [None, Some("image/png"), None]);
        let image = read(&png, "image/png").unwrap();
        assert_eq!((image.media_type.as_str(), image.data.as_str()), ("image/png", "iVBORw=="));
        let _ = std::fs::remove_dir_all(dir);
    }
}
