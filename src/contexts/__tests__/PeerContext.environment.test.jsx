// @vitest-environment jsdom
// Environment-gated disconnect (0.125.0; David 2026-12-22). The kernel's managed
// session owns the peer's life, driven by the page's environment. Pinned here,
// with the REAL session and the REAL environment monitor and only connect()
// mocked:
//   - pagehide: one orderly leave with a 1 s deadline; the app's client is told
//     the node is gone BEFORE the leave; the watchdog does not dial while hidden.
//   - a hidden tab on a phone leaves at once (1.5 s deadline); visible again
//     builds a NEW node, re-seats, and replays stranded sends.
//   - a hidden tab on a desktop waits 30 s; back inside it, nothing happened.
//   - freeze: closed at once, no leave.
//   - a first-run page still in onboarding is not watched at all.
//   - unmount: one orderly leave, every listener gone.
// This file replaces PeerContext.pagehide.test.jsx (6a): the app no longer has
// a pagehide handler of its own. A back-forward-cache pagehide now leaves too,
// and the page returns as a new node on pageshow.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import React from 'react';

const { connect, client, grace } = vi.hoisted(() => ({
  connect: vi.fn(),
  client: { setPeer: vi.fn(), setLiveLinks: vi.fn(), whenSeated: vi.fn(async () => {}), replayPendingSends: vi.fn(async () => ({ replayed: 0, held: 0, aborted: false })) },
  grace: { ms: 0 },
}));
vi.mock('@axona/protocol/connect.js', () => ({ connect: (...a) => connect(...a) }));
vi.mock('../NetworkContext.jsx', () => ({ useNetwork: () => ({ bridgeUrl: 'wss://bridge.test' }) }));
vi.mock('../../services/AxonaChatClient.js', () => ({ default: client }));
// The REAL std session and monitor run here; only the desktop judgement is steered.
vi.mock('@axona/protocol/std', async (importOriginal) => ({ ...(await importOriginal()), hiddenGraceMs: () => grace.ms }));

import { PeerProvider, usePeer } from '../PeerContext.jsx';

let n = 0;
const node = () => {
  const order = [];
  const peer = {
    name: `node-${++n}`, peers: () => ['p1'], onLog: () => {},
    leave: vi.fn(async () => { order.push('leave'); return { handoff: 'none', closed: true }; }),
    closeUrgent: vi.fn(async () => { order.push('closeUrgent'); return { handoff: 'skipped-urgent', closed: true }; }),
    _transport: { stop: vi.fn(async () => {}) },
  };
  return { peer, order, nodeIdentity: { id: `aa${n}` }, status: { ready: true, peers: 1, ms: 0, reason: 'connected' } };
};
let vis = 'visible';
const setVisible = (v) => { vis = v; document.dispatchEvent(new Event('visibilitychange')); };
const fire = (target, type) => target.dispatchEvent(new Event(type));
const advance = async (ms) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const Reason = () => { const { status } = usePeer(); return <span data-testid="reason">{status.reason}</span>; };
const reason = (r) => r.getByTestId('reason').textContent;
const mount = async () => { let r; await act(async () => { r = render(<PeerProvider><Reason /></PeerProvider>); }); await advance(0); return r; };

beforeEach(() => {
  // The monitor compares the wall clock with performance.now(): both are faked together.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  connect.mockReset(); client.setPeer.mockClear(); client.replayPendingSends.mockClear(); client.whenSeated.mockClear();
  client.replayPendingSends.mockImplementation(async () => ({ replayed: 0, held: 0, aborted: false }));
  grace.ms = 0; vis = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => vis });
  localStorage.setItem('axona-onboarded', '1');
});
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

describe('environment-gated disconnect in the chat', () => {
  it('pagehide: the client is told the node is gone, then ONE orderly leave with a 1 s deadline; the watchdog does not dial while the page is away', async () => {
    const a = node(); connect.mockResolvedValue(a);
    const r = await mount();
    expect(client.setPeer).toHaveBeenLastCalledWith(a.peer);
    const dials = connect.mock.calls.length;
    client.setPeer.mockClear();
    const seen = []; client.setPeer.mockImplementation((p) => seen.push(p === null ? 'client:null' : 'client:peer'));
    a.peer.leave.mockImplementation(async () => { seen.push('leave'); return { handoff: 'none', closed: true }; });
    fire(window, 'pagehide');
    await advance(0);
    expect(seen.slice(0, 2)).toEqual(['client:null', 'leave']);
    expect(a.peer.leave).toHaveBeenCalledTimes(1);
    expect(a.peer.leave).toHaveBeenCalledWith({ drain: true, notify: true, hardDeadlineMs: 1000 });
    expect(a.peer.closeUrgent).not.toHaveBeenCalled();
    fire(window, 'pagehide');
    await advance(120_000);                                    // two minutes of watchdog ticks
    expect(a.peer.leave).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls.length).toBe(dials);            // nothing was rebuilt behind the session's back
    // The watchdog stood down the whole time: the page still says WHY it is off
    // the mesh. It never showed "connecting" or "recovering" for a node that
    // was not meant to be there.
    expect(reason(r)).toBe('off-mesh: pagehide');
  });

  it('a hidden tab on a phone leaves AT ONCE with the 1.5 s deadline; visible again builds a NEW node, re-seats and replays', async () => {
    const a = node(), b = node();
    connect.mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    await mount();
    const replaysBefore = client.replayPendingSends.mock.calls.length;
    setVisible('hidden');
    await advance(0);
    expect(a.peer.leave).toHaveBeenCalledTimes(1);
    expect(a.peer.leave).toHaveBeenCalledWith({ drain: true, notify: true, hardDeadlineMs: 1500 });
    expect(client.setPeer).toHaveBeenLastCalledWith(null);
    expect(connect).toHaveBeenCalledTimes(1);
    setVisible('visible');
    await advance(5_000);                                      // the session's own re-entry backoff (2 s) is inside this
    expect(connect).toHaveBeenCalledTimes(2);
    expect(client.setPeer).toHaveBeenLastCalledWith(b.peer);
    expect(b.peer).not.toBe(a.peer);
    expect(client.replayPendingSends.mock.calls.length).toBe(replaysBefore + 1);
    expect(a.peer.leave).toHaveBeenCalledTimes(1);
  });

  it('a replay that HELD a record is tried again on the same node after 2 s, then 4 s, with that node\'s signal; it stops once nothing is held', async () => {
    const a = node(); connect.mockResolvedValue(a);
    const answers = [{ replayed: 0, held: 1, aborted: false }, { replayed: 0, held: 1, aborted: false }, { replayed: 1, held: 0, aborted: false }];
    client.replayPendingSends.mockImplementation(async () => answers.shift() ?? { replayed: 0, held: 0, aborted: false });
    await mount();
    const calls = () => client.replayPendingSends.mock.calls.length;
    expect(calls()).toBe(1);                                   // at reconnect: one record held, its topic not attached yet
    const signal = client.replayPendingSends.mock.calls[0][0].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    await advance(1_900); expect(calls()).toBe(1);
    await advance(200);   expect(calls()).toBe(2);             // 2 s: tried again, still held
    expect(client.replayPendingSends.mock.calls[1][0].signal).toBe(signal);
    await advance(3_700); expect(calls()).toBe(2);
    await advance(400);   expect(calls()).toBe(3);             // 4 s later: attached, published
    await advance(120_000);
    expect(calls()).toBe(3);                                   // nothing held: the loop is over
    expect(connect).toHaveBeenCalledTimes(1);                  // and none of this rebuilt the node
  });

  it('a node that leaves takes its held-replay loop with it: no further replay is attempted for it', async () => {
    const a = node(); connect.mockResolvedValue(a);
    client.replayPendingSends.mockImplementation(async () => ({ replayed: 0, held: 1, aborted: false }));   // never attaches
    await mount();
    const calls = () => client.replayPendingSends.mock.calls.length;
    await advance(2_100);
    expect(calls()).toBe(2);                                   // the loop IS running
    const signal = client.replayPendingSends.mock.calls[0][0].signal;
    fire(window, 'pagehide');                                  // the node leaves
    await advance(0);
    expect(signal.aborted).toBe(true);
    await advance(300_000);
    expect(calls()).toBe(2);                                   // five minutes on: not one more
  });

  it('a node whose transport will not stop is not replaced: the page says close-failed, dials nothing, and returns as a new node once the old one closes', async () => {
    const a = node(), b = node();
    connect.mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    let stuck = true;
    a.peer.leave.mockImplementation(async () => ({ handoff: 'none', closed: !stuck, ...(stuck ? { closeError: 'socket busy' } : {}) }));
    a.peer.closeUrgent.mockImplementation(async () => ({ handoff: 'skipped-urgent', closed: !stuck, ...(stuck ? { closeError: 'socket busy' } : {}) }));
    const r = await mount();
    setVisible('hidden');                                      // a phone: leave at once
    await advance(0);
    expect(a.peer.leave).toHaveBeenCalledTimes(1);
    expect(a.peer.closeUrgent).toHaveBeenCalledTimes(1);       // the session's one urgent close after the leave did not close
    expect(reason(r)).toBe('close-failed');
    setVisible('visible');
    await advance(40_000);                                     // the return, and the tick's own retries
    expect(connect).toHaveBeenCalledTimes(1);                  // NO second node beside the one that will not stop
    expect(reason(r)).toBe('close-failed');
    expect(a.peer.closeUrgent.mock.calls.length).toBeGreaterThan(1);   // each attempt asked it to close again
    stuck = false;                                             // it can close now
    await advance(120_000);
    expect(connect).toHaveBeenCalledTimes(2);                  // exactly one replacement
    expect(client.setPeer).toHaveBeenLastCalledWith(b.peer);
  });

  it('every connect() is given the generation signal, so a page that goes away mid-connect cancels it', async () => {
    let seenSignal = null;
    connect.mockImplementation((opts) => { seenSignal = opts.signal; return new Promise(() => {}); });   // never resolves
    await mount();
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal.aborted).toBe(false);
    fire(document, 'freeze');
    await advance(0);
    expect(seenSignal.aborted).toBe(true);
  });

  it('a hidden tab on a desktop waits 30 s: back at 10 s nothing happened; hidden for 30 s it leaves', async () => {
    grace.ms = 30_000;
    const a = node(); connect.mockResolvedValue(a);
    await mount();
    setVisible('hidden');
    await advance(10_000);
    expect(a.peer.leave).not.toHaveBeenCalled();
    setVisible('visible');
    await advance(60_000);
    expect(a.peer.leave).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);                  // the same node the whole time
    expect(client.setPeer).not.toHaveBeenCalledWith(null);
    setVisible('hidden');
    await advance(29_000);
    expect(a.peer.leave).not.toHaveBeenCalled();
    await advance(1_500);
    expect(a.peer.leave).toHaveBeenCalledTimes(1);
    expect(a.peer.leave).toHaveBeenCalledWith({ drain: true, notify: true, hardDeadlineMs: 1500 });
  });

  it('a frozen page is closed at once with no leave: there is no time to hand anything off', async () => {
    const a = node(); connect.mockResolvedValue(a);
    await mount();
    fire(document, 'freeze');
    await advance(0);
    expect(a.peer.closeUrgent).toHaveBeenCalledTimes(1);
    expect(a.peer.leave).not.toHaveBeenCalled();
    expect(client.setPeer).toHaveBeenLastCalledWith(null);
  });

  it('a first-run page still in onboarding is not watched: hiding and showing it dials nothing', async () => {
    localStorage.clear();
    const a = node(); connect.mockResolvedValue(a);
    await mount();
    setVisible('hidden'); await advance(1_000);
    setVisible('visible'); await advance(10_000);
    expect(connect).not.toHaveBeenCalled();
    localStorage.setItem('axona-onboarded', '1');
    await act(async () => { window.dispatchEvent(new Event('axona-onboarded')); });
    await advance(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(client.setPeer).toHaveBeenLastCalledWith(a.peer);
  });

  it('unmount: one orderly leave, and after it no page event reaches the old session', async () => {
    const a = node(); connect.mockResolvedValue(a);
    const r = await mount();
    r.unmount();
    await advance(2_000);
    expect(a.peer.leave).toHaveBeenCalledTimes(1);
    expect(client.setPeer).toHaveBeenLastCalledWith(null);
    expect(vi.getTimerCount()).toBe(0);                        // the watchdog tick and the monitor's clock are both stopped
    const dials = connect.mock.calls.length;
    fire(window, 'pagehide'); setVisible('hidden'); setVisible('visible'); fire(document, 'freeze');
    await advance(60_000);
    expect(a.peer.leave).toHaveBeenCalledTimes(1);
    expect(a.peer.closeUrgent).not.toHaveBeenCalled();
    expect(connect.mock.calls.length).toBe(dials);
  });
});
