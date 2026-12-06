//! config.json / session.json live in %APPDATA%/BentoTerm. The config file is
//! watched and a "config-changed" event is emitted when it changes on disk.

use notify::{RecursiveMode, Watcher};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::channel;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub fn app_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .or_else(|| std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join("AppData").join("Roaming").into()))
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            eprintln!("BentoTerm: APPDATA and USERPROFILE unset; using the current directory");
            PathBuf::from(".")
        });
    base.join("BentoTerm")
}

pub fn config_file() -> PathBuf {
    app_dir().join("config.json")
}

/// Write via a temp file + fsync + rename so readers never see a half-written
/// file, even after a power loss. The temp name is unique per write.
pub fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    static SEQ: AtomicU32 = AtomicU32::new(0);
    let dir = path.parent().ok_or("invalid path")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let name = path.file_name().ok_or("invalid path")?.to_string_lossy();
    let tmp = dir.join(format!("{name}.{}.{}.tmp", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    let res = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn config_load() -> Option<String> {
    fs::read_to_string(config_file()).ok()
}

#[tauri::command]
pub fn config_save(text: String) -> Result<(), String> {
    write_atomic(&config_file(), &text)
}

#[tauri::command]
pub fn config_path() -> String {
    config_file().to_string_lossy().into_owned()
}

pub fn start_watcher(app: AppHandle) {
    thread::spawn(move || {
        let dir = app_dir();
        let fail = |what: &str, e: &dyn std::fmt::Display| {
            eprintln!("BentoTerm: config hot-reload disabled ({what}: {e})");
        };
        if let Err(e) = fs::create_dir_all(&dir) {
            return fail("create dir", &e);
        }
        let (tx, rx) = channel::<notify::Result<notify::Event>>();
        let mut watcher = match notify::recommended_watcher(tx) {
            Ok(w) => w,
            Err(e) => return fail("watcher", &e),
        };
        if let Err(e) = watcher.watch(&dir, RecursiveMode::NonRecursive) {
            return fail("watch", &e);
        }
        let is_config = |ev: &notify::Event| {
            ev.paths.iter().any(|p| p.file_name().is_some_and(|n| n == "config.json"))
        };
        while let Ok(res) = rx.recv() {
            let Ok(ev) = res else { continue };
            if !is_config(&ev) || ev.kind.is_access() {
                continue;
            }
            // Debounce bursts of events from a single save.
            while rx.recv_timeout(Duration::from_millis(150)).is_ok() {}
            let _ = app.emit("config-changed", ());
        }
    });
}
