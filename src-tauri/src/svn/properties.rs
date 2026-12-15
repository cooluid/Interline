//! Directory properties are local edits until the directory itself is selected for commit.
use super::{node, read, target, xml, Client, WorkingCopy};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;

#[derive(Deserialize)]
struct Listing {
    target: Option<Target>,
}
#[derive(Deserialize)]
struct Target {
    #[serde(default, rename = "property")]
    items: Vec<Value>,
}
#[derive(Deserialize)]
struct Value {
    #[serde(rename = "@name")]
    name: String,
    #[serde(rename = "@encoding")]
    encoding: Option<String>,
    #[serde(default, rename = "$text")]
    text: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Property {
    pub value: String,
    pub binary: bool,
}
type Values = BTreeMap<String, Property>;

fn values(data: &[u8]) -> Result<Values, String> {
    let result: Listing = xml(data)?;
    Ok(result
        .target
        .into_iter()
        .flat_map(|t| t.items)
        .map(|p| {
            // svn stores the values of its own properties with LF, but prints them with the
            // system's line ends: CRLF on Windows. Other values are printed as they are.
            let value = if p.name.starts_with("svn:") {
                p.text.replace("\r\n", "\n")
            } else {
                p.text
            };
            (
                p.name,
                Property {
                    value,
                    binary: p.encoding.is_some(),
                },
            )
        })
        .collect())
}

pub(super) fn render(data: &[u8]) -> Result<String, String> {
    let mut result = String::new();
    for (name, prop) in values(data)? {
        result.push_str(&format!(
            "{name}{}\n{}\n",
            if prop.binary { " (base64)" } else { "" },
            prop.value
        ));
    }
    Ok(result)
}

#[derive(Serialize)]
pub struct Properties {
    pub current: Values,
    pub base: Values,
}

fn list(root: &Path, path: &str, base: bool) -> Result<Values, String> {
    let path = target(path);
    let mut args = vec!["proplist", "--xml", "--verbose", "--depth", "empty"];
    if base {
        args.extend(["-r", "BASE"]);
    }
    args.push(&path);
    values(&read(root, tr!("读取属性", "Reading properties"), &args)?)
}

fn directory(root: &Path, path: &str) -> Result<(), String> {
    if !node(root, path)?.is_dir() {
        return Err(tr!("请选择受版本控制的目录", "Choose a versioned directory").into());
    }
    Ok(())
}

pub fn properties(wc: &WorkingCopy, path: &str) -> Result<Properties, String> {
    directory(wc.root(), path)?;
    Ok(Properties {
        current: list(wc.root(), path, false)?,
        base: list(wc.root(), path, true)?,
    })
}

#[derive(Deserialize)]
pub struct PropertyEdit {
    pub name: String,
    pub before: Option<String>,
    pub value: Option<String>,
}

pub fn set_property(client: &Client, path: &str, edit: PropertyEdit) -> Result<(), String> {
    let root = client.root();
    directory(root, path)?;
    let props = list(root, path, false)?;
    let old = props.get(&edit.name);
    if old.is_some_and(|p| p.binary) || old.map(|p| &p.value) != edit.before.as_ref() {
        return Err(tr!(
            "属性已变化或为二进制，请重新读取。",
            "The property changed or is binary. Reload it first."
        )
        .into());
    }
    let action = tr!("修改目录属性", "Editing directory properties");
    let path = target(path);
    if let Some(value) = edit.value {
        let failed = crate::workspace::io_error(action);
        let mut file = tempfile::NamedTempFile::new().map_err(&failed)?;
        file.write_all(value.as_bytes()).map_err(&failed)?;
        client.check(
            action,
            &[
                "propset".into(),
                "--file".into(),
                file.path().into(),
                "--".into(),
                edit.name.into(),
                path.into(),
            ],
        )?;
    } else {
        client.check(
            action,
            &["propdel".into(), "--".into(), edit.name.into(), path.into()],
        )?;
    }
    Ok(())
}

pub(super) fn clear_added(client: &Client, path: &str) -> Result<(), String> {
    for name in list(client.root(), path, false)?.into_keys() {
        client.check(
            tr!("恢复目录属性", "Restoring directory properties"),
            &[
                "propdel".into(),
                "--".into(),
                name.into(),
                target(path).into(),
            ],
        )?;
    }
    Ok(())
}
