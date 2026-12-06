// Pure helpers for text coming from (or going to) a terminal: no DOM, no xterm.

/** Short form of a path for display: the last two segments. */
export function shortPath(p: string | null): string {
  if (!p) return "";
  const sep = p.includes("\\") ? "\\" : "/";
  const parts = p.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return p;
  return "…" + sep + parts.slice(-2).join(sep);
}

/**
 * A program's terminal title as a tab name, or null to fall back to the shell name.
 * Drops leading status glyphs (Claude Code's ✳ / spinner) and titles that are just a
 * path, which is what shells and ConPTY report on their own ("C:\...\pwsh.exe").
 */
export function cleanTitle(raw: string): string | null {
  const t = raw.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  if (!t) return null;
  if (/^([A-Za-z]:)?[\\/~]/.test(t) || /\.exe$/i.test(t)) return null;
  return t.length > 60 ? t.slice(0, 60) + "…" : t;
}

/**
 * Only local drive paths ("C:\...") and Linux paths ("/home/...") are accepted
 * as a cwd. Any program can print OSC 7/9;9, and the cwd is saved and later
 * probed and spawned in: a UNC path ("\\host\share") would make Windows
 * connect to that host and send the user's NTLM credentials.
 */
export function isSafeCwd(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || (p.startsWith("/") && !p.startsWith("//"));
}

/** Parse OSC 7 (file://host/path) or OSC 9;9 ("C:\path") into a path. */
export function parseCwd(code: 7 | 9, data: string): string | null {
  const safe = (p: string) => (p && isSafeCwd(p) ? p : null);
  if (code === 9) {
    if (!data.startsWith("9;")) return null;
    return safe(data.slice(2).trim().replace(/^"(.*)"$/, "$1"));
  }
  const m = /^file:\/\/[^/]*(\/.*)$/.exec(data);
  if (!m) return null;
  let p: string;
  try {
    p = decodeURIComponent(m[1]);
  } catch {
    p = m[1];
  }
  // /C:/Users/x -> C:\Users\x ; Linux paths stay as they are.
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1).replace(/\//g, "\\");
  return safe(p);
}

/**
 * Clipboard text made safe to paste: drops control characters (except tab
 * and newlines), which removes any "ESC[201~" that would end bracketed paste
 * early and let the rest run as typed commands.
 */
export function sanitizePaste(t: string): string {
  return t.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}
