#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod pty;
mod session;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .manage(pty::PtyManager::default())
        .setup(|app| {
            config::start_watcher(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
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
