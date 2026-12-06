//! session.json persistence and shell detection.

use crate::config::{app_dir, write_atomic};
use crate::pty::find_exe;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;

fn session_file() -> PathBuf {
    app_dir().join("session.json")
}

#[tauri::command]
pub fn session_load() -> Option<String> {
    fs::read_to_string(session_file()).ok()
}

#[tauri::command]
pub fn session_save(text: String) -> Result<(), String> {
    write_atomic(&session_file(), &text)
}

fn wsl_has_distros() -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    std::process::Command::new("reg")
        .args(["query", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).contains('{'))
        .unwrap_or(false)
}

fn git_bash() -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"]
        .iter()
        .filter_map(|v| std::env::var_os(v).map(PathBuf::from))
        .collect();
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        roots.push(PathBuf::from(local).join("Programs")); // per-user install
    }
    roots
        .into_iter()
        .map(|r| r.join("Git").join("bin").join("bash.exe"))
        .find(|p| p.is_file())
        .or_else(|| {
            // git.exe on PATH lives in <Git>\cmd\git.exe
            find_exe("git.exe")
                .and_then(|g| g.parent()?.parent().map(|d| d.join("bin").join("bash.exe")))
                .filter(|p| p.is_file())
        })
}

/// Shells available on this machine, in config.json "shells" format.
/// Async so the registry query runs off the UI thread.
#[tauri::command]
pub async fn detect_shells() -> Value {
    let mut m = Map::new();
    m.insert(
        "powershell".into(),
        json!({ "name": "PowerShell", "command": "pwsh.exe|powershell.exe", "args": ["-NoLogo"] }),
    );
    m.insert("cmd".into(), json!({ "name": "Command Prompt", "command": "cmd.exe", "args": [] }));
    if find_exe("wsl.exe").is_some() && wsl_has_distros() {
        m.insert("wsl".into(), json!({ "name": "WSL", "command": "wsl.exe", "args": [] }));
    }
    if let Some(bash) = git_bash() {
        m.insert(
            "gitbash".into(),
            json!({ "name": "Git Bash", "command": bash.to_string_lossy(), "args": ["--login", "-i"] }),
        );
    }
    Value::Object(m)
}
