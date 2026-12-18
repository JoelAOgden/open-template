use tauri::{
    menu::{Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
    AppHandle, Manager, Wry,
};

const NEW_PROJECT: &str = "new-project";
const OPEN_PROJECT: &str = "open-project";
const RECENT_PROJECTS: &str = "recent-projects";

pub fn build(app: &AppHandle<Wry>) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    let new = MenuItem::with_id(app, NEW_PROJECT, "New Project…", true, Some("CmdOrCtrl+N"))?;
    let open = MenuItem::with_id(
        app,
        OPEN_PROJECT,
        "Open Project…",
        true,
        Some("CmdOrCtrl+O"),
    )?;
    let recent = MenuItem::with_id(app, RECENT_PROJECTS, "Recent Projects…", true, None::<&str>)?;

    for item in menu.items()? {
        if let MenuItemKind::Submenu(submenu) = item {
            if submenu.text()? == "File" {
                let separator = PredefinedMenuItem::separator(app)?;
                submenu.prepend_items(&[&new, &open, &recent, &separator])?;
                return Ok(menu);
            }
        }
    }

    let file = Submenu::with_items(app, "File", true, &[&new, &open, &recent])?;
    menu.prepend(&file)?;
    Ok(menu)
}

pub fn on_event(app: &AppHandle<Wry>, event: MenuEvent) {
    let action = match event.id().as_ref() {
        NEW_PROJECT => "new",
        OPEN_PROJECT => "open",
        RECENT_PROJECTS => "recent",
        _ => return,
    };
    if let Some(window) = app.get_webview_window("main") {
        // Let the workspace handle draft saving and project selection.
        let _ = window.eval(format!(
            "window.dispatchEvent(new CustomEvent('open-template-project', {{ detail: '{action}' }}))"
        ));
    }
}
