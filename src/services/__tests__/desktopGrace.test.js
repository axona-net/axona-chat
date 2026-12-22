// The app's one user-agent judgement: is this a desktop browser? Only a
// desktop gets the 30 s hidden-tab grace (David 2026-12-22). Unknown is not.
import { describe, it, expect } from 'vitest';
import { isDesktopBrowser, hiddenGraceMs, DESKTOP_HIDDEN_GRACE_MS } from '../desktopGrace.js';

const win = (navigator) => ({ navigator });
const UA = {
  macChrome: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36', maxTouchPoints: 0, userAgentData: { mobile: false, platform: 'macOS' } },
  winFirefox: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0', maxTouchPoints: 0 },
  linuxChrome: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36', maxTouchPoints: 0 },
  iphone: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', maxTouchPoints: 5 },
  ipadDesktopUA: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', maxTouchPoints: 5 },
  androidPhone: { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Mobile Safari/537.36', maxTouchPoints: 5, userAgentData: { mobile: true, platform: 'Android' } },
  androidTablet: { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36', maxTouchPoints: 5, userAgentData: { mobile: false, platform: 'Android' } },
  unknown: { userAgent: '' },
};

describe('desktopGrace', () => {
  it('30 seconds is the number David gave', () => { expect(DESKTOP_HIDDEN_GRACE_MS).toBe(30_000); });
  it.each(['macChrome', 'winFirefox', 'linuxChrome'])('%s is a desktop: 30 s grace', (k) => {
    expect(isDesktopBrowser(win(UA[k]))).toBe(true);
    expect(hiddenGraceMs(win(UA[k]))).toBe(30_000);
  });
  it.each(['iphone', 'ipadDesktopUA', 'androidPhone', 'androidTablet', 'unknown'])('%s is not a desktop: leave at once', (k) => {
    expect(isDesktopBrowser(win(UA[k]))).toBe(false);
    expect(hiddenGraceMs(win(UA[k]))).toBe(0);
  });
  it('no navigator at all is not a desktop', () => { expect(hiddenGraceMs({})).toBe(0); expect(hiddenGraceMs(undefined)).toBe(0); });
});
