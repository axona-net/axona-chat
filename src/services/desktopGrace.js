// How long a hidden tab stays in the mesh before it leaves.
//
// David, 2026-12-22: "immediate leave everywhere, desktop-only 30 second
// grace." A phone suspends a hidden page in about three seconds (iOS) and cuts
// its background network inside a minute (Android): a node that waits there is
// stopped mid-wait and never leaves cleanly. A desktop browser keeps a hidden
// tab running, and a person flipping between tabs should not leave the mesh
// and rejoin it on every flip.
//
// THE APP makes this judgement, not the kernel: the kernel measures capability
// from behaviour and reads no user-agent string. This file is the one place
// axona-chat reads one. Unknown counts as not desktop.
export const DESKTOP_HIDDEN_GRACE_MS = 30_000;

export function isDesktopBrowser(win = globalThis.window) {
  const nav = win?.navigator;
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  if (/Mobi|Android|iPhone|iPad|iPod/i.test(ua)) return false;
  const uad = nav.userAgentData;
  if (uad && (uad.mobile === true || /Android|iOS/i.test(String(uad.platform || '')))) return false;
  if (/Macintosh/.test(ua) && Number(nav.maxTouchPoints) > 1) return false;   // iPadOS sends a desktop-class UA
  return /Windows NT|Macintosh|X11|Linux|CrOS/.test(ua);
}

export const hiddenGraceMs = (win = globalThis.window) => (isDesktopBrowser(win) ? DESKTOP_HIDDEN_GRACE_MS : 0);
