use super::{is_app_navigation, is_refused_local_request, is_untrusted_navigation_allowed};

#[test]
fn main_window_stays_on_the_app() {
    assert!(is_app_navigation("http://tauri.localhost/#/title/x"));
    assert!(is_app_navigation("tauri://localhost/"));
    assert!(is_app_navigation("about:blank"));
    for bad in ["javascript:alert(1)", "data:text/html,hi", "file:///C:/Windows/win.ini", "http://abxs.localhost/p?u=x", "https://example.com/", "ms-settings:privacy"] {
        assert!(!is_app_navigation(bad), "{bad} must be blocked");
    }
}

const LOCAL: [&str; 12] = [
    "http://localhost:8080/", "http://localhost./", "http://127.0.0.1:9000/x", "http://tool.localhost:3000/", "http://192.168.1.1/",
    "http://10.0.0.5/", "http://172.16.3.4/", "http://100.100.1.1/", "http://169.254.1.1/", "http://nas.local/", "http://[fd00::1]/", "http://[::1]/",
];

#[test]
fn provider_pages_stay_off_this_pc_and_its_network() {
    for uri in LOCAL {
        assert!(!is_untrusted_navigation_allowed(uri), "opened {uri}");
        // From a hidden window, whatever the request claims about itself.
        assert!(is_refused_local_request(uri, false, None), "{uri}");
        assert!(is_refused_local_request(uri, false, Some(crate::stream::app_origin())), "{uri}");
        // From a page embedded in the main window, also one that hides who it is.
        for page in [Some("https://embed.example/"), Some("null"), None] {
            assert!(is_refused_local_request(uri, true, page), "{uri} for {page:?}");
        }
        // The app itself: its stream gateway, an addon at home.
        assert!(!is_refused_local_request(uri, true, Some(crate::stream::app_origin())), "{uri}");
        assert!(!is_refused_local_request(uri, true, Some(&format!("{}/", crate::stream::app_origin()))), "{uri}");
    }
    for uri in ["https://embed.example/e/1", "https://1.1.1.1/", "http://[2606:4700::1111]/", "https://cdn.example:8443/a.m3u8"] {
        assert!(is_untrusted_navigation_allowed(uri), "{uri}");
        assert!(!is_refused_local_request(uri, false, None), "{uri}");
    }
    // Tauri answers these itself, and decides who may ask.
    for uri in ["http://asset.localhost/x", "http://abxs.localhost/p?u=x", "http://ipc.localhost/x", "data:text/html,x"] {
        assert!(!is_refused_local_request(uri, true, None), "{uri}");
    }
}

/// As the `Referer` of a request header it never arrived: it has to be DevTools' own `referrer`.
#[test]
fn a_providers_page_is_opened_from_somewhere() {
    let asked = super::navigation_from("https://provider.example/embed?a=\"b\"", "https://www.themoviedb.org/");
    let asked: serde_json::Value = serde_json::from_str(&asked).unwrap();
    assert_eq!(asked["url"], "https://provider.example/embed?a=\"b\"");
    assert_eq!(asked["referrer"], "https://www.themoviedb.org/");
    let odd: serde_json::Value = serde_json::from_str(&super::navigation_from("https://provider.example/", "about:blank")).unwrap();
    assert_eq!(odd["referrer"], "https://www.themoviedb.org/");
}
