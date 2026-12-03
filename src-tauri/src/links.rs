//! Web and mail links from a Markdown preview, opened in the system's browser or mail app.

use std::process::Command;

/// Only web and mail addresses: other schemes can start apps (`file:`, custom URL schemes).
fn checked(address: &str) -> Result<url::Url, String> {
    let refused = || {
        tr!(
            format!("只能打开网页或邮件地址：{address}"),
            format!("Only web and mail addresses can be opened: {address}")
        )
    };
    let url = url::Url::parse(address).map_err(|_| refused())?;
    match url.scheme() {
        "http" | "https" if url.host().is_some() => Ok(url),
        "mailto" => Ok(url),
        _ => Err(refused()),
    }
}

pub fn open(address: &str) -> Result<(), String> {
    let url = checked(address)?;
    let failed = |e: std::io::Error| {
        tr!(
            format!("无法打开链接：{e}"),
            format!("Couldn't open the link: {e}")
        )
    };
    #[cfg(target_os = "macos")]
    let program = "/usr/bin/open";
    #[cfg(windows)]
    let program = "explorer";
    #[cfg(all(unix, not(target_os = "macos")))]
    let program = "xdg-open";
    // The URL is one argument, never passed through a shell. Explorer reports failure even
    // when it opens the link, so the status is not checked.
    Command::new(program)
        .arg(url.as_str())
        .status()
        .map_err(failed)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::checked;

    #[test]
    fn opens_only_web_and_mail_addresses() {
        assert!(checked("https://example.com/a?b=c#d").is_ok());
        assert!(checked("http://example.com").is_ok());
        assert!(checked("mailto:someone@example.com").is_ok());
        for refused in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "vscode://open",
            "ftp://example.com",
            "https://",
            "docs/guide.md",
            "-a Calculator",
        ] {
            assert!(checked(refused).is_err(), "{refused}");
        }
    }
}
