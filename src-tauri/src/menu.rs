//! The macOS menu bar, in the interface language. It mirrors Tauri's default menu, plus
//! Check for Updates and Settings items, and is built again whenever the language changes.

use tauri::menu::{
    AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Runtime};

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let name = app.package_info().name.clone();
    let metadata = AboutMetadata {
        name: Some(name.clone()),
        version: Some(app.package_info().version.to_string()),
        copyright: app.config().bundle.copyright.clone(),
        ..Default::default()
    };
    let about = tr!(format!("关于 {name}"), format!("About {name}"));
    let hide = tr!(format!("隐藏 {name}"), format!("Hide {name}"));
    let quit = tr!(format!("退出 {name}"), format!("Quit {name}"));
    let separator = || PredefinedMenuItem::separator(app);

    let app_menu = Submenu::with_items(
        app,
        &name,
        true,
        &[
            &PredefinedMenuItem::about(app, Some(&about), Some(metadata))?,
            &MenuItem::with_id(
                app,
                crate::CHECK_UPDATES_MENU,
                tr!("检查更新…", "Check for Updates…"),
                true,
                None::<&str>,
            )?,
            &separator()?,
            &MenuItem::with_id(
                app,
                crate::SETTINGS_MENU,
                tr!("设置…", "Settings…"),
                true,
                Some("Cmd+,"),
            )?,
            &separator()?,
            &PredefinedMenuItem::services(app, Some(tr!("服务", "Services")))?,
            &separator()?,
            &PredefinedMenuItem::hide(app, Some(&hide))?,
            &PredefinedMenuItem::hide_others(app, Some(tr!("隐藏其他", "Hide Others")))?,
            &PredefinedMenuItem::show_all(app, Some(tr!("全部显示", "Show All")))?,
            &separator()?,
            &PredefinedMenuItem::quit(app, Some(&quit))?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        tr!("文件", "File"),
        true,
        &[
            &MenuItem::with_id(
                app,
                crate::NEW_WINDOW_MENU,
                tr!("新建窗口", "New Window"),
                true,
                Some("Cmd+Shift+N"),
            )?,
            &separator()?,
            &PredefinedMenuItem::close_window(app, Some(tr!("关闭窗口", "Close Window")))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        tr!("编辑", "Edit"),
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(tr!("撤销", "Undo")))?,
            &PredefinedMenuItem::redo(app, Some(tr!("重做", "Redo")))?,
            &separator()?,
            &PredefinedMenuItem::cut(app, Some(tr!("剪切", "Cut")))?,
            &PredefinedMenuItem::copy(app, Some(tr!("拷贝", "Copy")))?,
            &PredefinedMenuItem::paste(app, Some(tr!("粘贴", "Paste")))?,
            &PredefinedMenuItem::select_all(app, Some(tr!("全选", "Select All")))?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        tr!("显示", "View"),
        true,
        &[&PredefinedMenuItem::fullscreen(
            app,
            Some(tr!("进入全屏幕", "Enter Full Screen")),
        )?],
    )?;
    let window = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        tr!("窗口", "Window"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(tr!("最小化", "Minimize")))?,
            &PredefinedMenuItem::maximize(app, Some(tr!("缩放", "Zoom")))?,
            &separator()?,
            &PredefinedMenuItem::close_window(app, Some(tr!("关闭窗口", "Close Window")))?,
        ],
    )?;
    let help = Submenu::with_id_and_items(app, HELP_SUBMENU_ID, tr!("帮助", "Help"), true, &[])?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &window, &help])
}
