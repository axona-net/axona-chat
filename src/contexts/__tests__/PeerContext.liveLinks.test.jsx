// @vitest-environment jsdom
// The watchdog counts OPEN CHANNELS, is armed when connect() resolves, and
// replay is assessed for every node whatever its table holds.
//
// Why: David's Chrome tab, 2026-12-22 (app 0.124.0). Every relay had closed its
// channel to the tab and it ran three more hours under the same node id. The
// watchdog rebuilt only at a peer count of zero and read peer.peers(), the
// routing table's membership. Review of the first fix found three more holes
// (Aster ea132117, 6405114c): a node that lost its only link before the first
// tick never recovered; a link the transport re-dialled was torn down anyway;
// and replay after a reconnect was skipped outright when the table read 0 at
// the instant of adoption. On this branch the kernel's session serialises the
// old node's close with the new node's connect, so that part is fenced in
// PeerContext.environment.test.jsx and in the kernel.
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


const TICK_MS = 5000;
const RECOVER_AFTER_MS = 25_000;

// A fake connect() result whose routing TABLE and OPEN CHANNELS are set apart.
let n = 0;
const node = ({ table, links }) => {
  const state = { table, links };
  const peer = {
    name: `node-${++n}`, peers: () => Array.from({ length: state.table }, (_, i) => `p${i}`), onLog: () => {},
    leave: vi.fn(async () => ({ handoff: 'none', closed: true })),
    closeUrgent: vi.fn(async () => ({ handoff: 'skipped-urgent', closed: true })),
  };
  const transport = links === undefined ? undefined : { meshBoundCount: vi.fn(() => state.links) };
  return { state, peer, transport, nodeIdentity: { id: `bb${n}` }, status: { ready: true, peers: table, ms: 0, reason: 'connected' } };
};
const advance = async (ms) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const Status = () => { const { status } = usePeer(); return <span data-testid="s">{`${status.reason}|${status.peers}|${status.ready}`}</span>; };
const shown = (r) => r.getByTestId('s').textContent;
const mount = async () => { let r; await act(async () => { r = render(<PeerProvider><Status /></PeerProvider>); }); await advance(0); return r; };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  connect.mockReset(); client.setPeer.mockClear(); client.replayPendingSends.mockClear(); client.whenSeated.mockClear();
  client.replayPendingSends.mockImplementation(async () => ({ replayed: 0, held: 0, aborted: false }));
  grace.ms = 0;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  localStorage.setItem('axona-onboarded', '1');
});
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

describe('the watchdog counts open channels (disconnect branch)', () => {
  it('a node whose channels have ALL closed is rebuilt through the session, though its table still lists twelve members', async () => {
    const a = node({ table: 12, links: 9 }), b = node({ table: 4, links: 4 });
    connect.mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    const r = await mount();
    await advance(TICK_MS);
    expect(shown(r)).toBe('connected|9|true');               // the footer prints channels, not the table's 12
    a.state.links = 0;
    await advance(TICK_MS);
    expect(shown(r)).toBe('seeking-peers|0|false');
    expect(connect).toHaveBeenCalledTimes(1);
    await advance(RECOVER_AFTER_MS + 3 * TICK_MS);
    expect(a.peer.closeUrgent).toHaveBeenCalledTimes(1);     // the session closed the dead node first
    expect(connect).toHaveBeenCalledTimes(2);                // BEFORE: one, for ever
    expect(client.setPeer).toHaveBeenLastCalledWith(b.peer);
  });

  it('a node that loses its ONLY link before the first tick is still recovered', async () => {
    const a = node({ table: 12, links: 1 }), b = node({ table: 3, links: 3 });
    connect.mockResolvedValueOnce(a).mockResolvedValueOnce(b);
    await mount();
    await advance(1000);
    a.state.links = 0;
    await advance(RECOVER_AFTER_MS + 4 * TICK_MS);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('a link that comes back just before the teardown keeps the node: the session is not asked to end it', async () => {
    const a = node({ table: 5, links: 5 });
    connect.mockResolvedValue(a);
    await mount();
    await advance(TICK_MS);
    let last = -1, rechecks = 0;
    a.transport.meshBoundCount.mockImplementation(() => { const now = Date.now(); const again = now === last; last = now; if (again) rechecks++; return again ? 2 : 0; });
    await advance(RECOVER_AFTER_MS + 4 * TICK_MS);
    expect(rechecks).toBeGreaterThanOrEqual(1);
    expect(a.peer.closeUrgent).not.toHaveBeenCalled();
    expect(a.peer.leave).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('a transport that cannot say falls back to the table', async () => {
    const a = node({ table: 2, links: undefined });
    connect.mockResolvedValue(a);
    const r = await mount();
    await advance(TICK_MS);
    expect(shown(r)).toBe('connected|2|true');
  });
});

describe('replay is assessed for every node (Aster 6405114c)', () => {
  it('one live channel and an EMPTY table at adoption: replay still runs for that generation, and a record held then is published on the SAME node once it attaches', async () => {
    const a = node({ table: 0, links: 1 });                  // the table fills a moment later; the count at adoption is 0
    connect.mockResolvedValue(a);
    const answers = [{ replayed: 0, held: 1, aborted: false }, { replayed: 1, held: 0, aborted: false }];
    client.replayPendingSends.mockImplementation(async () => answers.shift() ?? { replayed: 0, held: 0, aborted: false });
    await mount();
    expect(client.whenSeated).toHaveBeenCalledTimes(1);
    expect(client.replayPendingSends).toHaveBeenCalledTimes(1);   // BEFORE: zero calls, in 65 s or ever
    a.state.table = 1;
    await advance(2_100);                                    // the held record is tried again after 2 s
    expect(client.replayPendingSends).toHaveBeenCalledTimes(2);
    const signal = client.replayPendingSends.mock.calls[0][0].signal;
    expect(client.replayPendingSends.mock.calls[1][0].signal).toBe(signal);   // the same node's signal: the same generation
    await advance(65_000);
    expect(client.replayPendingSends).toHaveBeenCalledTimes(2);   // nothing held: done
    expect(connect).toHaveBeenCalledTimes(1);                // and the node was not rebuilt to get there
  });

  it('a node with NO channel and no table is still assessed: the replay holds, and no publish is forced', async () => {
    const a = node({ table: 0, links: 0 });
    connect.mockResolvedValue(a);
    client.replayPendingSends.mockImplementation(async () => ({ replayed: 0, held: 1, aborted: false }));
    await mount();
    expect(client.replayPendingSends).toHaveBeenCalledTimes(1);
  });
});
