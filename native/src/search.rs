
use rune_kit::search::Fold;

pub fn contains(text: &str, query: &str) -> bool {
    Fold::default().contains(text, query)
}

pub fn starts_with(text: &str, query: &str) -> bool {
    query.is_empty() || Fold::default().find(text, query).first().is_some_and(|m| m.start == 0)
}

pub fn names_link(word: &str, link: &str) -> bool {
    let bare = |url: &str| {
        let url = url.to_lowercase();
        url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")).map(str::to_owned).unwrap_or(url)
    };
    bare(word).strip_prefix(&bare(link)).is_some_and(|rest| rest.is_empty() || rest.starts_with(['/', '?', '#']))
}
