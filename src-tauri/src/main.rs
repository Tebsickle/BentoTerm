#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clipboard;
mod config;
mod pty;
mod session;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .manage(pty::PtyManager::default())
        .setup(|app| {
            config::start_watcher(app.handle().clone());
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.with_webview(|wv| unsafe { app_not_browser(&wv.controller()) });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            clipboard::clipboard_read,
            clipboard::clipboard_write,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_kill_all,
            pty::dir_exists,
            config::config_load,
            config::config_save,
            config::config_path,
            session::session_load,
            session::session_save,
            session::detect_shells,
        ])
        .build(tauri::generate_context!())
        .expect("error while building BentoTerm")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<pty::PtyManager>().kill_all();
            }
        });
}

/// Turn off the WebView2 features that make the window act like a browser.
/// Permission prompts are left as they are: none are approved for the page.
unsafe fn app_not_browser(c: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use windows_core::Interface;
    let Ok(s) = c.CoreWebView2().and_then(|w| w.Settings()) else { return };
    let _ = s.SetIsStatusBarEnabled(false); // link preview, bottom left
    let _ = s.SetIsZoomControlEnabled(false); // Ctrl +/-, Ctrl+wheel
    if let Ok(s4) = s.cast::<ICoreWebView2Settings4>() {
        let _ = s4.SetIsGeneralAutofillEnabled(false);
        let _ = s4.SetIsPasswordAutosaveEnabled(false);
    }
    if let Ok(s5) = s.cast::<ICoreWebView2Settings5>() {
        let _ = s5.SetIsPinchZoomEnabled(false);
    }
    if let Ok(s6) = s.cast::<ICoreWebView2Settings6>() {
        let _ = s6.SetIsSwipeNavigationEnabled(false);
    }
    // Dev builds keep these, for debugging.
    if !cfg!(debug_assertions) {
        let _ = s.SetAreDefaultContextMenusEnabled(false); // Back / Reload / Inspect
        let _ = s.SetAreDevToolsEnabled(false);
        if let Ok(s3) = s.cast::<ICoreWebView2Settings3>() {
            // F5, Ctrl+R, Ctrl+F, Ctrl+P, Ctrl+Shift+I... (editing keys like Ctrl+V still work)
            let _ = s3.SetAreBrowserAcceleratorKeysEnabled(false);
        }
    }
}
