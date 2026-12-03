//! The interface language of the messages the backend writes. The frontend decides it and
//! keeps it in step through the `set_locale` command; until then messages are Chinese.

use std::sync::atomic::{AtomicBool, Ordering};

static ENGLISH: AtomicBool = AtomicBool::new(false);

#[cfg(test)]
thread_local! {
    static TEST_ENGLISH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub fn set_english(english: bool) {
    ENGLISH.store(english, Ordering::Relaxed);
}

pub fn english() -> bool {
    #[cfg(test)]
    if TEST_ENGLISH.with(std::cell::Cell::get) {
        return true;
    }
    ENGLISH.load(Ordering::Relaxed)
}

/// Runs `job` with English messages on this thread only, so tests can run side by side.
#[cfg(test)]
pub fn in_english<T>(job: impl FnOnce() -> T) -> T {
    TEST_ENGLISH.with(|english| english.set(true));
    let result = job();
    TEST_ENGLISH.with(|english| english.set(false));
    result
}

/// Whether a locale such as "zh-Hans-CN" or "en-US" asks for Chinese.
pub fn is_chinese(locale: &str) -> bool {
    locale.to_ascii_lowercase().starts_with("zh")
}

/// The Chinese or the English form of a message, by the interface language. Both arms are
/// expressions of the same type, such as `&str` or a `format!`; only the chosen one runs.
macro_rules! tr {
    ($zh:expr, $en:expr $(,)?) => {
        if $crate::i18n::english() {
            $en
        } else {
            $zh
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_message_for_the_language() {
        let path = "a.txt";
        assert_eq!(
            tr!(format!("“{path}”已删除"), format!("\"{path}\" was deleted")),
            "“a.txt”已删除"
        );
        let english = in_english(|| tr!("提交", "Commit"));
        assert_eq!(english, "Commit");
        assert_eq!(tr!("提交", "Commit"), "提交");
    }

    #[test]
    fn recognises_chinese_locales() {
        for locale in ["zh", "zh-CN", "zh-Hans-CN", "zh_TW", "ZH-hk"] {
            assert!(is_chinese(locale), "{locale}");
        }
        for locale in ["en", "en-US", "ja-JP", ""] {
            assert!(!is_chinese(locale), "{locale}");
        }
    }
}
