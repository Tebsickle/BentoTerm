//! PtyManager: one ConPTY (via portable-pty) per pane.
//! Output is streamed to the frontend over a Tauri channel per PTY.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::State;

#[derive(Clone, Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum PtyEvent {
    Data { d: String },
    Exit { code: Option<u32> },
}

/// Largest terminal size we pass to ConPTY (it takes i16, and huge sizes make
/// conhost allocate enormous buffers).
const MAX_DIM: u16 = 1000;

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.clamp(2, MAX_DIM), cols: cols.clamp(2, MAX_DIM), pixel_width: 0, pixel_height: 0 }
}

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Input goes to a per-PTY writer thread so a blocked pipe never stalls
    /// the IPC thread or other panes, and keystroke order is preserved.
    input: Sender<String>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<u32, Session>>>,
    next: AtomicU32,
}

impl PtyManager {
    pub fn kill_all(&self) {
        if let Ok(mut map) = self.sessions.lock() {
            for s in map.values_mut() {
                let _ = s.killer.kill();
            }
        }
    }
}

/// Prompt hook for PowerShell: emits OSC 9;9 with the current directory so the
/// frontend can track it (the same sequence Windows Terminal uses).
const PS_HOOK: &str = r#"$global:__btPrompt = $function:prompt
function global:prompt {
  $loc = $executionContext.SessionState.Path.CurrentLocation
  $osc = ''
  if ($loc.Provider.Name -eq 'FileSystem') { $osc = "$([char]27)]9;9;`"$($loc.ProviderPath)`"$([char]27)\" }
  $osc + (& $global:__btPrompt)
}"#;

fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn encode_ps(script: &str) -> String {
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64(&utf16)
}

/// Resolve "a.exe|b.exe" alternatives: the first one that exists (absolute)
/// or is found on PATH wins. Never falls back to a bare name, which Windows
/// would resolve against BentoTerm's own working directory.
pub fn resolve_command(spec: &str) -> Option<PathBuf> {
    spec.split('|').map(str::trim).filter(|s| !s.is_empty()).find_map(find_exe)
}

pub fn find_exe(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.is_absolute() || name.contains('\\') || name.contains('/') {
        return p.is_file().then(|| p.to_path_buf());
    }
    let names: Vec<String> = if p.extension().is_some() {
        vec![name.to_string()]
    } else {
        let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        exts.split(';').filter(|e| !e.is_empty()).map(|e| format!("{name}{}", e.to_lowercase())).collect()
    };
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|f| f.is_file())
}

fn exe_name(p: &Path) -> String {
    p.file_name().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// Decode UTF-8 across chunk boundaries: incomplete trailing sequences are
/// carried over to the next read.
/// Invalid bytes become U+FFFD without corrupting a trailing partial character.
fn decode(carry: &mut Vec<u8>, chunk: &[u8]) -> String {
    if carry.is_empty() {
        if let Ok(s) = std::str::from_utf8(chunk) {
            return s.to_owned();
        }
    }
    carry.extend_from_slice(chunk);
    let mut out = String::with_capacity(carry.len());
    let mut pos = 0;
    loop {
        match std::str::from_utf8(&carry[pos..]) {
            Ok(s) => {
                out.push_str(s);
                pos = carry.len();
                break;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                out.push_str(std::str::from_utf8(&carry[pos..pos + valid]).unwrap_or_default());
                pos += valid;
                match e.error_len() {
                    Some(n) => {
                        out.push('\u{FFFD}');
                        pos += n;
                    }
                    None => break, // incomplete tail: keep for the next chunk
                }
            }
        }
    }
    carry.drain(..pos);
    out
}

/// Expand a leading "~" and %VAR% references; trims whitespace and quotes.
pub fn expand_path(p: &str) -> String {
    let p = p.trim().trim_matches('"');
    let p = if p == "~" || p.starts_with("~\\") || p.starts_with("~/") {
        format!("{}{}", home().display(), &p[1..])
    } else {
        p.to_string()
    };
    let mut out = String::new();
    let mut rest = p.as_str();
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) if end > 0 => {
                let name = &after[..end];
                match std::env::var(name) {
                    Ok(v) => out.push_str(&v),
                    Err(_) => out.push_str(&rest[start..start + end + 2]),
                }
                rest = &after[end + 1..];
            }
            _ => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// For the settings panel: does this folder exist (after expansion)?
/// Runs off the main thread: `is_dir` on an unreachable UNC path can block
/// for the SMB timeout.
#[tauri::command]
pub async fn dir_exists(path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        let p = expand_path(&path);
        p.is_empty() || Path::new(&p).is_dir()
    })
    .await
    .unwrap_or(false)
}

fn home() -> PathBuf {
    std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("C:\\"))
}

/// PowerShell accepts any unambiguous prefix of a parameter name, so match
/// prefixes of the parameters that make it run something and exit.
fn ps_runs_command(args: &[String]) -> bool {
    const PARAMS: [&str; 4] = ["command", "file", "encodedcommand", "commandwithargs"];
    args.iter().any(|a| {
        if !a.starts_with(['-', '/']) {
            return false;
        }
        let a = a.trim_start_matches(['-', '/']).to_lowercase();
        if a.is_empty() {
            return false;
        }
        a == "ec" || a == "cwa" || PARAMS.iter().any(|p| p.starts_with(a.as_str()))
    })
}

/// Async so it runs on a worker thread, not the UI thread (openpty,
/// CreateProcess and the PATH scan can take a while).
#[tauri::command]
pub async fn pty_spawn(
    state: State<'_, PtyManager>,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<u32, String> {
    let exe = resolve_command(&command).ok_or_else(|| format!("shell not found: {command}"))?;
    let name = exe_name(&exe);
    let mut args = args;
    let mut env: Vec<(&str, String)> = vec![("COLORTERM", "truecolor".into())];
    let mut dir: Option<PathBuf> = None;
    let cwd = cwd.map(|c| expand_path(&c)).filter(|c| !c.is_empty());

    match name.as_str() {
        "pwsh.exe" | "powershell.exe" => {
            if !ps_runs_command(&args) {
                args.push("-NoExit".into());
                args.push("-EncodedCommand".into());
                args.push(encode_ps(PS_HOOK));
            }
        }
        "cmd.exe" => {
            // Prefix the user's prompt (or the default) with an OSC 9;9 cwd report.
            let user = std::env::var("PROMPT").unwrap_or_else(|_| "$P$G".into());
            if !user.contains("]9;9;") {
                env.push(("PROMPT", format!("$e]9;9;$P$e\\{user}")));
            }
        }
        "bash.exe" => {
            env.push(("CHERE_INVOKING", "1".into())); // Git Bash: stay in the given cwd
            env.push((
                "PROMPT_COMMAND",
                r#"printf '\e]9;9;%s\e\\' "$(cygpath -w "$PWD" 2>/dev/null || echo "$PWD")""#.into(),
            ));
        }
        "wsl.exe" => {
            if let Some(c) = cwd.as_deref().filter(|c| c.starts_with('/')) {
                args.splice(0..0, ["--cd".to_string(), c.to_string()]);
            }
            // Report the Linux cwd via OSC 7; WSLENV forwards the variable into WSL.
            env.push((
                "PROMPT_COMMAND",
                r#"printf '\e]7;file://%s%s\e\\' "$HOSTNAME" "$PWD""#.into(),
            ));
            let wslenv = std::env::var("WSLENV").unwrap_or_default();
            env.push((
                "WSLENV",
                if wslenv.is_empty() { "PROMPT_COMMAND/u".into() } else { format!("{wslenv}:PROMPT_COMMAND/u") },
            ));
        }
        _ => {}
    }

    if let Some(c) = cwd.as_deref() {
        let p = Path::new(c);
        if p.is_dir() {
            dir = Some(p.to_path_buf());
        }
    }

    let mut cmd = CommandBuilder::new(&exe);
    cmd.args(&args);
    cmd.cwd(dir.unwrap_or_else(home));
    for (k, v) in env {
        cmd.env(k, v);
    }

    let pair = native_pty_system().openpty(pty_size(cols, rows)).map_err(|e| format!("openpty: {e}"))?;
    // Take the pipes before spawning so a failure here cannot leak a child.
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("failed to start {}: {e}", exe.display()))?;
    drop(pair.slave);
    let killer = child.clone_killer();

    // Writer: exits when the session (and so the sender) is dropped.
    let (input, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        for data in rx {
            if writer.write_all(data.as_bytes()).is_err() {
                break;
            }
            let _ = writer.flush();
        }
    });

    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    match state.sessions.lock() {
        Ok(mut map) => {
            map.insert(id, Session { master: pair.master, input, killer });
        }
        Err(_) => {
            let _ = child.kill();
            return Err("lock poisoned".into());
        }
    }

    let exit_code: Arc<Mutex<Option<u32>>> = Arc::default();

    // Reader: stream output until the pseudoconsole closes, then report exit.
    {
        let exit_code = exit_code.clone();
        let ch = on_event.clone();
        thread::spawn(move || {
            let mut buf = vec![0u8; 16 * 1024];
            let mut carry = Vec::new();
            let mut connected = true;
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    // Keep draining even if the webview is gone (e.g. reloaded):
                    // ConPTY can hang on close if its output is not read.
                    Ok(n) if connected => {
                        let s = decode(&mut carry, &buf[..n]);
                        if !s.is_empty() && ch.send(PtyEvent::Data { d: s }).is_err() {
                            connected = false;
                        }
                    }
                    Ok(_) => {}
                }
            }
            let code = *exit_code.lock().unwrap();
            let _ = ch.send(PtyEvent::Exit { code });
        });
    }

    // Waiter: when the child exits, close the pseudoconsole so the reader
    // drains and hits EOF (ConPTY does not EOF on its own).
    {
        let sessions = state.sessions.clone();
        thread::spawn(move || {
            let status = child.wait();
            *exit_code.lock().unwrap() = status.ok().map(|s| s.exit_code());
            // Give the reader a moment to drain the final output before the
            // pseudoconsole is closed.
            thread::sleep(Duration::from_millis(100));
            // Remove under the lock, but drop (ClosePseudoConsole, which can
            // block) after the guard is released.
            let gone = sessions.lock().ok().and_then(|mut m| m.remove(&id));
            drop(gone);
        });
    }

    Ok(id)
}

#[tauri::command]
pub fn pty_write(state: State<'_, PtyManager>, id: u32, data: String) -> Result<(), String> {
    let map = state.sessions.lock().map_err(|_| "lock poisoned")?;
    if let Some(s) = map.get(&id) {
        // Non-blocking: queued for this PTY's writer thread.
        let _ = s.input.send(data);
    }
    Ok(())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyManager>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = state.sessions.lock().map_err(|_| "lock poisoned")?;
    if let Some(s) = map.get(&id) {
        s.master
            .resize(pty_size(cols, rows))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, PtyManager>, id: u32) -> Result<(), String> {
    let mut map = state.sessions.lock().map_err(|_| "lock poisoned")?;
    if let Some(s) = map.get_mut(&id) {
        let _ = s.killer.kill();
    }
    Ok(())
}

/// Kill every PTY (used when the page reloads, e.g. in dev).
#[tauri::command]
pub fn pty_kill_all(state: State<'_, PtyManager>) {
    state.kill_all();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn b64() {
        assert_eq!(base64(b"Man"), "TWFu");
        assert_eq!(base64(b"Ma"), "TWE=");
        assert_eq!(base64(b"M"), "TQ==");
        assert_eq!(base64(b""), "");
    }

    #[test]
    fn expands_paths() {
        std::env::set_var("BT_TEST_DIR", r"C:\x");
        assert_eq!(expand_path(r"%BT_TEST_DIR%\y"), r"C:\x\y");
        assert_eq!(expand_path(r"%NOPE_NOT_SET%\y"), r"%NOPE_NOT_SET%\y");
        assert_eq!(expand_path(r#"  "C:\a b"  "#), r"C:\a b");
        assert!(expand_path(r"~\code").ends_with(r"\code"));
        assert!(!expand_path("~").starts_with('~'));
        assert_eq!(expand_path("/home/me"), "/home/me");
    }

    #[test]
    fn utf8_invalid_byte_then_split_char() {
        let mut carry = Vec::new();
        let mut a = b"a\xffb".to_vec();
        a.extend_from_slice(&"€".as_bytes()[..2]);
        let x = decode(&mut carry, &a);
        let y = decode(&mut carry, &"€".as_bytes()[2..]);
        assert_eq!(format!("{x}{y}"), "a\u{FFFD}b€");
    }

    #[test]
    fn ps_command_detection() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(!ps_runs_command(&v(&["-NoLogo"])));
        assert!(!ps_runs_command(&v(&["-NoLogo", "-ExecutionPolicy", "Bypass"])));
        assert!(ps_runs_command(&v(&["-c", "ls"])));
        assert!(ps_runs_command(&v(&["-Com", "ls"])));
        assert!(ps_runs_command(&v(&["-e", "AAAA"])));
        assert!(ps_runs_command(&v(&["-cwa", "x"])));
        assert!(ps_runs_command(&v(&["-File", "x.ps1"])));
    }

    #[test]
    fn utf8_carry() {
        let mut carry = Vec::new();
        let bytes = "héllo €".as_bytes();
        let split = bytes.len() - 1; // cut the euro sign
        let a = decode(&mut carry, &bytes[..split]);
        let b = decode(&mut carry, &bytes[split..]);
        assert_eq!(format!("{a}{b}"), "héllo €");
    }
}
