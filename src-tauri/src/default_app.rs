//! Opening text and code files from the Finder with Interline by default, when the user asks.
//!
//! macOS never makes an app the default by itself: `tauri.macos.conf.json` only declares that
//! Interline can open these files, as an alternative to the app that opens them now. The
//! settings make Interline the default, as "Change All" in the Finder's Get Info window does,
//! and remember which app opened each kind of file before, so that it can be given back.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// The extensions Interline becomes the default app for. Each one is also declared in
/// `tauri.macos.conf.json`, or macOS would not let Interline open it by default. Left out:
/// pages, pictures and tables (`.html`, `.svg`, `.csv`), which other apps show; `.log`, which
/// Console reads; and `.mts`, which macOS takes for camera video. `.ts` is a video format to
/// macOS as well, but here it is TypeScript.
pub const EXTENSIONS: &[&str] = &[
    "txt",
    "text",
    "md",
    "markdown",
    "mdx",
    "js",
    "mjs",
    "cjs",
    "jsx",
    "ts",
    "tsx",
    "cts",
    "json",
    "jsonc",
    "json5",
    "css",
    "scss",
    "sass",
    "less",
    "vue",
    "svelte",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "env",
    "properties",
    "lock",
    "py",
    "rb",
    "go",
    "rs",
    "java",
    "kt",
    "c",
    "h",
    "cpp",
    "hpp",
    "cs",
    "php",
    "lua",
    "sql",
    "sh",
    "bash",
    "zsh",
    "diff",
    "patch",
];

/// Where Interline stands as the default app, for the settings.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Whether the app opens files from the file manager here: only on macOS so far.
    supported: bool,
    /// Whether this copy can become the default: an installed app, on macOS.
    available: bool,
    extensions: Vec<&'static str>,
    /// The extensions that open in Interline now.
    defaults: Vec<&'static str>,
    /// Some opened in other apps before Interline became their default, and still open in it.
    restorable: bool,
}

/// The apps that opened each extension before Interline became their default; None where
/// no app did.
#[derive(Default, Serialize, Deserialize, Debug, PartialEq)]
struct Previous(BTreeMap<String, Option<PathBuf>>);

const RECORD: &str = "default-apps.json";

fn load(dir: &Path) -> Previous {
    std::fs::read(dir.join(RECORD))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save(dir: &Path, previous: &Previous) -> Result<(), String> {
    let failed = || -> String {
        tr!(
            "无法记下原来的打开方式",
            "Couldn't keep a note of the apps that opened these files"
        )
        .into()
    };
    std::fs::create_dir_all(dir).map_err(|_| failed())?;
    let bytes = serde_json::to_vec_pretty(previous).map_err(|_| failed())?;
    std::fs::write(dir.join(RECORD), bytes).map_err(|_| failed())
}

/// What the system says about the apps that open each kind of file.
trait Handlers {
    /// This copy of Interline as an installed app; None for a development build.
    fn ours(&self) -> Option<PathBuf>;
    /// The app that opens files with this extension now.
    fn current(&self, extension: &str) -> Option<PathBuf>;
    /// Every app that can open them.
    fn candidates(&self, extension: &str) -> Vec<PathBuf>;
    fn set(&self, extension: &str, app: &Path) -> Result<(), String>;
}

fn not_installed() -> String {
    tr!(
        "只有安装好的 Interline 才能设为默认打开方式",
        "Only an installed copy of Interline can become the default app"
    )
    .into()
}

fn status_with(system: &impl Handlers, previous: &Previous) -> Status {
    let ours = system.ours();
    let defaults: Vec<&'static str> = match &ours {
        Some(ours) => EXTENSIONS
            .iter()
            .copied()
            .filter(|extension| system.current(extension).as_ref() == Some(ours))
            .collect(),
        None => Vec::new(),
    };
    let restorable = previous
        .0
        .keys()
        .any(|extension| defaults.contains(&extension.as_str()));
    Status {
        supported: cfg!(target_os = "macos"),
        available: ours.is_some(),
        extensions: EXTENSIONS.to_vec(),
        defaults,
        restorable,
    }
}

/// Makes Interline the default app for every extension, noting the app each one had.
fn make_default_with(system: &impl Handlers, previous: &mut Previous) -> Result<(), String> {
    let ours = system.ours().ok_or_else(not_installed)?;
    let mut failed = Vec::new();
    for extension in EXTENSIONS {
        let before = system.current(extension);
        // Already set, or set along with another extension of the same kind (`.yml`, `.yaml`).
        if before.as_ref() == Some(&ours) {
            continue;
        }
        match system.set(extension, &ours) {
            Ok(()) => {
                previous.0.insert((*extension).to_owned(), before);
            }
            Err(error) => failed.push(format!(".{extension}: {error}")),
        }
    }
    failures(failed)
}

/// Gives each extension back to the app it had, or to another app that can open it when that
/// one is gone. Extensions the user has given to another app since are left as they are.
fn restore_with(system: &impl Handlers, previous: &mut Previous) -> Result<(), String> {
    let ours = system.ours().ok_or_else(not_installed)?;
    let mut failed = Vec::new();
    for (extension, before) in std::mem::take(&mut previous.0) {
        if system.current(&extension).as_ref() != Some(&ours) {
            continue;
        }
        let candidates = system.candidates(&extension);
        let target = before
            .as_ref()
            .filter(|app| candidates.contains(app))
            .or_else(|| candidates.iter().find(|app| **app != ours));
        // Nothing else opens it: it stays with Interline.
        let Some(target) = target else { continue };
        if let Err(error) = system.set(&extension, target) {
            failed.push(format!(".{extension}: {error}"));
            previous.0.insert(extension, before);
        }
    }
    failures(failed)
}

fn failures(failed: Vec<String>) -> Result<(), String> {
    if failed.is_empty() {
        return Ok(());
    }
    let list = failed.join("\n");
    Err(tr!(
        format!("有些文件类型没能改：\n{list}"),
        format!("Some kinds of file couldn't be changed:\n{list}")
    ))
}

pub fn status(config: &Path) -> Status {
    status_with(&system::System, &load(config))
}

pub fn make_default(config: &Path) -> Result<Status, String> {
    let mut previous = load(config);
    let result = make_default_with(&system::System, &mut previous);
    save(config, &previous)?;
    result.map(|()| status_with(&system::System, &previous))
}

pub fn restore(config: &Path) -> Result<Status, String> {
    let mut previous = load(config);
    let result = restore_with(&system::System, &mut previous);
    save(config, &previous)?;
    result.map(|()| status_with(&system::System, &previous))
}

#[cfg(target_os = "macos")]
mod system {
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSBundle, NSError, NSString, NSURL};
    use objc2_uniform_type_identifiers::UTType;

    pub struct System;

    /// The kind of file macOS takes an extension for; a made-up one if no app declares it.
    fn content_type(extension: &str) -> Option<Retained<UTType>> {
        UTType::typeWithFilenameExtension(&NSString::from_str(extension))
    }

    fn path_of(url: &NSURL) -> Option<PathBuf> {
        url.path().map(|path| PathBuf::from(path.to_string()))
    }

    impl super::Handlers for System {
        fn ours(&self) -> Option<PathBuf> {
            let bundle = path_of(&NSBundle::mainBundle().bundleURL())?;
            // A development build runs as a bare program, outside an app bundle.
            bundle
                .extension()
                .is_some_and(|extension| extension == "app")
                .then_some(bundle)
        }

        fn current(&self, extension: &str) -> Option<PathBuf> {
            let kind = content_type(extension)?;
            NSWorkspace::sharedWorkspace()
                .URLForApplicationToOpenContentType(&kind)
                .and_then(|url| path_of(&url))
        }

        fn candidates(&self, extension: &str) -> Vec<PathBuf> {
            let Some(kind) = content_type(extension) else {
                return Vec::new();
            };
            let apps = NSWorkspace::sharedWorkspace().URLsForApplicationsToOpenContentType(&kind);
            (0..apps.count())
                .filter_map(|i| path_of(&apps.objectAtIndex(i)))
                .collect()
        }

        fn set(&self, extension: &str, app: &Path) -> Result<(), String> {
            let kind = content_type(extension).ok_or_else(|| {
                tr!("系统不认识这种文件", "macOS doesn't know this kind of file").to_owned()
            })?;
            let url = NSURL::fileURLWithPath(&NSString::from_str(&app.to_string_lossy()));
            let (sender, receiver) = mpsc::channel::<Option<String>>();
            let done = RcBlock::new(move |error: *mut NSError| {
                // SAFETY: the error, when there is one, is valid while the handler runs.
                let message =
                    unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string());
                let _ = sender.send(message);
            });
            NSWorkspace::sharedWorkspace()
                .setDefaultApplicationAtURL_toOpenContentType_completionHandler(
                    &url,
                    &kind,
                    Some(&done),
                );
            match receiver.recv_timeout(Duration::from_secs(10)) {
                Ok(None) => Ok(()),
                Ok(Some(message)) => Err(message),
                Err(_) => Err(tr!("系统没有回应", "macOS didn't answer").into()),
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod system {
    use std::path::{Path, PathBuf};

    /// Only the macOS app is set up to open files from the file manager.
    pub struct System;

    impl super::Handlers for System {
        fn ours(&self) -> Option<PathBuf> {
            None
        }
        fn current(&self, _extension: &str) -> Option<PathBuf> {
            None
        }
        fn candidates(&self, _extension: &str) -> Vec<PathBuf> {
            Vec::new()
        }
        fn set(&self, _extension: &str, _app: &Path) -> Result<(), String> {
            Err(super::not_installed())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    /// Apps by extension, as Launch Services would keep them. `.yml` and `.yaml` share a kind.
    struct Fake {
        ours: Option<PathBuf>,
        apps: RefCell<HashMap<String, PathBuf>>,
        installed: Vec<PathBuf>,
        refuse: Option<&'static str>,
    }

    fn kind(extension: &str) -> &str {
        if extension == "yml" {
            "yaml"
        } else {
            extension
        }
    }

    impl Handlers for Fake {
        fn ours(&self) -> Option<PathBuf> {
            self.ours.clone()
        }
        fn current(&self, extension: &str) -> Option<PathBuf> {
            self.apps.borrow().get(kind(extension)).cloned()
        }
        fn candidates(&self, _extension: &str) -> Vec<PathBuf> {
            self.installed.clone()
        }
        fn set(&self, extension: &str, app: &Path) -> Result<(), String> {
            if self.refuse == Some(extension) {
                return Err("refused".into());
            }
            self.apps
                .borrow_mut()
                .insert(kind(extension).to_owned(), app.to_owned());
            Ok(())
        }
    }

    fn app(name: &str) -> PathBuf {
        PathBuf::from(format!("/Applications/{name}.app"))
    }

    fn fake() -> Fake {
        let apps = [("js", "Xcode"), ("txt", "TextEdit"), ("yaml", "Xcode")]
            .into_iter()
            .map(|(extension, name)| (extension.to_owned(), app(name)))
            .collect();
        Fake {
            ours: Some(app("Interline")),
            apps: RefCell::new(apps),
            installed: vec![app("Xcode"), app("TextEdit"), app("Interline")],
            refuse: None,
        }
    }

    #[test]
    fn becomes_the_default_and_gives_each_kind_back() {
        let system = fake();
        let mut previous = Previous::default();
        assert!(!status_with(&system, &previous).restorable);

        make_default_with(&system, &mut previous).unwrap();
        let status = status_with(&system, &previous);
        assert_eq!(status.defaults.len(), EXTENSIONS.len());
        assert!(status.restorable);
        assert_eq!(previous.0["js"], Some(app("Xcode")));
        assert_eq!(previous.0["md"], None);
        // `.yml` went along with `.yaml`, so only `.yaml` is noted.
        assert!(!previous.0.contains_key("yml"));

        // The user gives `.txt` to another app in the Finder meanwhile: that stays.
        system.set("txt", &app("Xcode")).unwrap();
        restore_with(&system, &mut previous).unwrap();
        assert_eq!(system.current("js"), Some(app("Xcode")));
        assert_eq!(system.current("yml"), Some(app("Xcode")));
        assert_eq!(system.current("txt"), Some(app("Xcode")));
        // No app had `.md` before: it goes to another app that can open it.
        assert_eq!(system.current("md"), Some(app("Xcode")));
        assert!(previous.0.is_empty());
        assert!(status_with(&system, &previous).defaults.is_empty());
    }

    #[test]
    fn an_app_that_is_gone_is_replaced_and_failures_are_kept() {
        let mut system = fake();
        let mut previous = Previous::default();
        make_default_with(&system, &mut previous).unwrap();
        // Xcode was uninstalled, and macOS refuses to change `.txt`.
        system.installed = vec![app("TextEdit"), app("Interline")];
        system.refuse = Some("txt");
        let error = restore_with(&system, &mut previous).unwrap_err();
        assert!(error.contains(".txt"));
        assert_eq!(system.current("js"), Some(app("TextEdit")));
        assert_eq!(system.current("txt"), Some(app("Interline")));
        assert_eq!(previous.0.keys().collect::<Vec<_>>(), ["txt"]);
    }

    #[test]
    fn a_development_build_cannot_become_the_default() {
        let mut system = fake();
        system.ours = None;
        let mut previous = Previous::default();
        assert!(!status_with(&system, &previous).available);
        assert!(make_default_with(&system, &mut previous).is_err());
        assert_eq!(system.current("js"), Some(app("Xcode")));
    }

    #[test]
    fn every_extension_is_declared_in_the_bundle() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.macos.conf.json")).unwrap();
        let associations = config["bundle"]["fileAssociations"].as_array().unwrap();
        let extensions = |association: &serde_json::Value| -> Vec<String> {
            association["ext"]
                .as_array()
                .unwrap()
                .iter()
                .map(|extension| extension.as_str().unwrap().to_owned())
                .collect()
        };
        let declared: Vec<String> = associations.iter().flat_map(extensions).collect();
        for extension in EXTENSIONS {
            assert!(
                declared.iter().any(|d| d == extension),
                ".{extension} is not declared"
            );
        }
        // The bundler adds `LSItemContentTypes` for the extensions it knows a type for, and
        // macOS then ignores the entry's extension list. A list of bare extensions must hold
        // none of those.
        let typed_by_bundler = ["txt", "json", "xml", "html", "htm", "rtf", "svg", "pdf"];
        for association in associations {
            if association.get("contentTypes").is_none() {
                for extension in extensions(association) {
                    assert!(
                        !typed_by_bundler.contains(&extension.as_str()),
                        ".{extension} would hide the other extensions"
                    );
                }
            }
        }
    }

    #[test]
    fn keeps_its_note_between_runs() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()), Previous::default());
        let mut previous = Previous::default();
        previous.0.insert("js".into(), Some(app("Xcode")));
        previous.0.insert("md".into(), None);
        save(&dir.path().join("nested"), &previous).unwrap();
        assert_eq!(load(&dir.path().join("nested")), previous);
    }
}
