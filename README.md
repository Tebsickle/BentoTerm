# BentoTerm

A very lightweight Windows terminal multiplexer: several terminals in an auto-tiling grid, almost no UI.
Tauri 2 (Rust, ConPTY via `portable-pty`) + xterm.js, plain TypeScript, no framework.

## Use

| Action | Default key |
| --- | --- |
| New terminal (default shell) | `Ctrl+Shift+T` or the floating **+ New** button (bottom right) |
| New terminal with another shell | **▾** on the floating button |
| Close focused terminal | `Ctrl+Shift+W`, or **×** next to its name in the pane header |
| Move focus | `Alt+Arrows` |
| Maximize / restore a pane | `Ctrl+Shift+Z` or **⤢** in its header |
| Rename a terminal | double-click its name in the pane header |
| Swap two panes | drag a pane by its header (or `Alt`+drag anywhere) onto another; `Esc` cancels |
| Resize | drag any border; double-click a border to even it out |
| Copy / paste | `Ctrl+Shift+C` / `Ctrl+Shift+V` (or `Ctrl+V`). Control characters are stripped from pasted text. |

The grid picks its own shape (1, 2, 2+1, 2×2, 3+2, 3×3 …). Row heights and widths within a row are
resizable independently; adding or closing panes re-evens only the row that changed.

Typing `exit` closes the pane. The last pane can't be closed: when its shell exits, a fresh one starts in it.
If a shell fails to start (or exits with an error within a few seconds), the pane stays open with the
reason and restarts it when you press Enter.

A pane whose program is an AI coding CLI (Claude Code, Codex, Gemini, …) gets an amber border while it
waits for your input.

## Config

`%APPDATA%\BentoTerm\config.json` is created on first run with the shells found on this machine
(PowerShell, cmd, plus WSL and Git Bash if installed). Edit it by hand (it hot-reloads) or use **⚙** at the top left.

- `shells.<key>.command` can list alternatives: `"pwsh.exe|powershell.exe"` uses the first one found.
- `defaultCwd`: folder new terminals start in (empty = home; `~` and `%VARS%` work).
- `dragModifier`: `Alt`, `Ctrl`, `Shift` or `Meta`.
- `keybinds`: strings like `"Ctrl+Shift+T"`, `"Alt+Left"`. A bind needs Ctrl, Alt or Win (or is F1–F12) so it doesn't swallow typing.
- `font`: `{ "family": "...", "size": 6–48 }`; `gap`: pixels between panes (0–24); `animations`: `true`/`false`.
- `theme`: `{ "background", "foreground", "accent" }` as `#rrggbb` (other formats fall back to the defaults).

The session (layout, sizes, each pane's shell and working directory) is saved to
`%APPDATA%\BentoTerm\session.json` and restored on the next start. Working directories are tracked through
prompt hooks BentoTerm injects: OSC 9;9 for PowerShell / cmd / Git Bash, OSC 7 for WSL. Only local
drive paths and Linux paths are accepted from these (a program could print a network path to make
Windows connect to another machine).

## Develop

```
npm install
npm run tauri dev     # run
npm test              # unit tests (vitest)
cd src-tauri && cargo test
npm run tauri build   # installer in src-tauri/target/release/bundle/nsis
```

Requires Rust (MSVC toolchain), Node 18+, and WebView2 (built into Windows 11).

To drive the dev app from scripts, set `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333`
before `npm run tauri dev`, then connect over CDP. In dev builds `window.__bento.grid` exposes the grid.

## Layout

```
src/layout.ts     pure grid model (rows of panes, flex fractions) + tests
src/grid.ts       renders the model, focus navigation, zoom, enter/exit animations
src/motion.ts     spring physics for pane movement
src/splitter.ts   draggable borders
src/dragswap.ts   modifier+drag to swap panes
src/pane.ts       xterm.js terminal + PTY bridge + cwd tracking
src/termtext.ts   pure helpers: OSC cwd parsing, paste sanitizing, titles + tests
src/aiwatch.ts    detects an AI CLI waiting for input (amber border)
src/rail.ts       top bar (settings, title, window controls) + floating New ▾ button
src/settings.ts   settings overlay with keybind capture
src/keybinds.ts   combo parsing and dispatch (capture phase)
src/config.ts     config types, defaults, load/save, hot reload + tests
src/styles.css, src/animations.css
src-tauri/src/pty.rs      PtyManager (ConPTY), shell prompt hooks
src-tauri/src/config.rs   config file + watcher
src-tauri/src/session.rs  session file + shell detection
```
