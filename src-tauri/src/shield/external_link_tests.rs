use super::{external_web_url, is_youtube_embed_url};

#[test]
fn only_plain_web_links_leave_the_app() {
    assert_eq!(
        external_web_url("https://www.youtube.com/watch?v=abc123").as_deref(),
        Some("https://www.youtube.com/watch?v=abc123")
    );
    assert!(external_web_url(" https://www.imdb.com/title/tt0111161/ ").is_some());
    for bad in ["file:///C:/Windows", r"C:\Windows", "ms-settings:privacy", "javascript:alert(1)", "shell:startup", "https://user:pw@example.com/", ""] {
        assert!(external_web_url(bad).is_none(), "{bad} must not be opened");
    }
}

#[test]
fn recognises_youtube_embeds() {
    assert!(is_youtube_embed_url("https://www.youtube-nocookie.com/embed/abc?autoplay=1"));
    assert!(is_youtube_embed_url("https://www.youtube.com/embed/abc"));
    assert!(!is_youtube_embed_url("https://www.youtube.com/watch?v=abc"));
    assert!(!is_youtube_embed_url("https://evil.example/embed/abc"));
    assert!(!is_youtube_embed_url("http://www.youtube.com/embed/abc"));
}
