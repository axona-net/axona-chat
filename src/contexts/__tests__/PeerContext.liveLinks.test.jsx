// @vitest-environment jsdom
// The watchdog counts OPEN CHANNELS, not routing-table members.
//
// Why this fence exists (David's Chrome tab, 2026-12-22, app 0.124.0): the tab
// stopped answering pings at 15:47:01Z and every relay closed its channel to
// it. Three hours later it still showed the same node id. It had never been
// rebuilt, because the watchdog rebuilt only at a peer count of zero, and the
// count it read was peer.peers(): the routing table's membership. A member
// whose channel has closed stays in the table. So a node that could talk to
// nobody read as healthy for ever, and the footer's "direct links" printed the
// table's size.
//
// The count is now the transport's meshBoundCount(): authenticated, open mesh
// channels. These tests hold the two apart on purpose: a table that is full
// beside channels that are gone, and the reverse.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import React from 'react';

const { connect, client } = vi.hoisted(() => ({
  connect: vi.fn(),
  client: { setPeer: vi.fn(), whenSeated: vi.fn(async () => {}), replayPendingSends: vi.fn(async () => {}) },
}));
vi.mock('@axona/protocol/connect.js', () => ({ connect: (...a) => connect(...a) }));
vi.mock('../NetworkContext.jsx', () => ({ useNetwork: () => ({ bridgeUrl: 'wss://bridge.test' }) }));
vi.mock('../../services/AxonaChatClient.js', () => ({ default: client }));

import { PeerProvider, usePeer } from '../PeerContext.jsx';

const TICK_MS = 5000;
const RECOVER_AFTER_MS = 25_000;

// A fake connect() result whose TABLE and whose OPEN CHANNELS are set apart.
// `transport: null` models a transport that cannot say.
const makeSession = (name, { table, links }) => {
  const state = { table, links };
  const peer = { name, peers: () => Array.from({ length: state.table }, (_, i) => `p${i}`), onLog: () => {} };
  const transport = links === undefined ? null : { meshBoundCount: vi.fn(() => state.links) };
  return { state, peer, transport, status: { ready: true, peers: state.table, ms: 0, reason: 'connected' }, disconnect: vi.fn() };
};
const advance = async (ms) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const Status = () => { const { status } = usePeer(); return <span data-testid="s">{`${status.reason}|${status.peers}|${status.ready}`}</span>; };
const shown = (r) => r.getByTestId('s').textContent;
const mount = async () => { let r; await act(async () => { r = render(<PeerProvider><Status /></PeerProvider>); }); await advance(0); return r; };

beforeEach(() => {
  vi.useFakeTimers();
  connect.mockReset(); client.setPeer.mockClear(); client.replayPendingSends.mockClear(); client.whenSeated.mockClear();
  localStorage.setItem('axona-onboarded', '1');
});
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

describe('the watchdog counts open channels', () => {
  it('a node whose channels have ALL closed is rebuilt, though its table still lists twelve members (the 2026-12-22 tab)', async () => {
    const a = makeSession('A', { table: 12, links: 9 });
    const b = makeSession('B', { table: 4, links: 4 });
    connect.mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    const r = await mount();
    await advance(TICK_MS);
    expect(shown(r)).toBe('connected|9|true');               // the footer prints the channels, not the table's 12

    a.state.links = 0;                                       // every relay closed its channel; the table is untouched
    await advance(TICK_MS);
    expect(a.peer.peers().length).toBe(12);                  // the table still says twelve
    expect(shown(r)).toBe('seeking-peers|0|false');          // the page no longer says connected
    expect(connect).toHaveBeenCalledTimes(1);                // not yet: the threshold is 25 s

    await advance(RECOVER_AFTER_MS + 2 * TICK_MS);
    expect(connect).toHaveBeenCalledTimes(2);                // BEFORE the fix: 1, for ever
    expect(a.disconnect).toHaveBeenCalledTimes(1);           // the dead node was ended
    expect(client.setPeer).toHaveBeenLastCalledWith(b.peer);
    await advance(TICK_MS);
    expect(shown(r)).toBe('connected|4|true');
  });

  it('a node with open channels is healthy whatever its table says, and is left alone', async () => {
    const a = makeSession('A', { table: 0, links: 6 });
    connect.mockResolvedValue(a);
    const r = await mount();
    await advance(10 * 60_000);                              // ten minutes of ticks
    expect(shown(r)).toBe('connected|6|true');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(a.disconnect).not.toHaveBeenCalled();
  });

  it('a wake from sleep with channels gone and a full table rebuilds at once, without waiting out the threshold', async () => {
    const a = makeSession('A', { table: 12, links: 5 });
    const b = makeSession('B', { table: 3, links: 3 });
    connect.mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    await mount();
    await advance(TICK_MS);
    a.state.links = 0;
    // The machine sleeps: the clock jumps two minutes, and the next tick sees the gap.
    vi.setSystemTime(Date.now() + 120_000);
    await advance(TICK_MS);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('a transport that cannot say, or whose answer is not a count, falls back to the table as before', async () => {
    const a = makeSession('A', { table: 2, links: undefined });   // no transport on the connect result
    connect.mockResolvedValueOnce(a);
    const r = await mount();
    await advance(TICK_MS);
    expect(shown(r)).toBe('connected|2|true');
    cleanup();

    for (const bad of [() => NaN, () => -1, () => 'three', () => { throw new Error('transport gone'); }]) {
      const s = makeSession('S', { table: 3, links: 0 });
      s.transport.meshBoundCount = vi.fn(bad);
      connect.mockReset(); connect.mockResolvedValue(s);
      const q = await mount();
      await advance(TICK_MS);
      expect(shown(q)).toBe('connected|3|true');
      cleanup();
    }
  });

  it('a rebuild into a node with a table and NO open channel is a failed attempt: the backoff keeps growing and it tries again', async () => {
    const a = makeSession('A', { table: 5, links: 5 });
    const dead = makeSession('D', { table: 5, links: 0 });   // connect() resolved, yet nothing is open
    const good = makeSession('G', { table: 5, links: 5 });
    connect.mockResolvedValueOnce(a).mockResolvedValueOnce(dead).mockResolvedValueOnce(good);
    await mount();
    await advance(TICK_MS);
    a.state.links = 0;
    await advance(RECOVER_AFTER_MS + 2 * TICK_MS);
    expect(connect).toHaveBeenCalledTimes(2);                // rebuilt into `dead`
    expect(client.replayPendingSends).not.toHaveBeenCalled();   // nothing is replayed onto a node that can reach nobody
    await advance(RECOVER_AFTER_MS + 60_000);
    expect(connect).toHaveBeenCalledTimes(3);                // and it did not stop there
    expect(client.setPeer).toHaveBeenLastCalledWith(good.peer);
  });
});
