// Three rulings from David, 2026-12-28, and one fault read in source at 0.126.0.
//
// 1. "There should not be a "who's here" list in chat. No one else should know
//    if you are subscribing to a topic." Through 0.126.0 every client published
//    a signed heartbeat to one network-wide topic every 30 s and subscribed to
//    everyone else's. This file fails if either comes back.
// 2. "Add this notice to chat, but simply post that the network has ended the
//    topic. Add a button in that notice for the user to resubscribe." The kernel
//    delivers one { terminated: true } row and stops the subscription. 0.126.0
//    stored the row as an empty message and never subscribed again.
// 3. "A user should not know about peers in a subscribed topic." The subscriber
//    count on the metrics topic is not kept in the store.
// And: send confirmation asked the routing table whether the session had peers.
//    A member whose channel has closed stays in the table.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
  clear: () => mem.clear(),
};

import AxonaChatClient from '../AxonaChatClient.js';
import { useChatStore } from '../../stores/useChatStore.js';

const LOBBY = { region: 'eagle', name: 'lobby', write: 'open' };
const KEY = `${LOBBY.region}::${LOBBY.name}:${LOBBY.write}`;

const makeFakePeer = (opts = {}) => {
  const p = {
    handlers: new Map(), subCalls: [], pubCalls: [], failSub: new Set(), open: new Map(), gate: null,
    // `open` counts handles handed out and not stopped, per topic name. `gate`,
    // when set, holds sub() for the named topic AFTER the handler is registered,
    // so a test can fire the handler before the promise resolves.
    openMetrics: () => [...p.open].filter(([n]) => n.startsWith('axona:metric:')).reduce((t, [, c]) => t + c, 0),
    sub: async (descriptor, handler) => {
      p.subCalls.push(descriptor.name);
      if (p.failSub.has(descriptor.name)) throw new Error('sub refused');
      p.handlers.set(descriptor.name, handler);
      if (p.gate && p.gate.name === descriptor.name) await p.gate.promise;
      p.open.set(descriptor.name, (p.open.get(descriptor.name) || 0) + 1);
      let stopped = false;
      return { stop: () => { if (!stopped) { stopped = true; p.open.set(descriptor.name, p.open.get(descriptor.name) - 1); } } };
    },
    pub: async (descriptor, payload) => { p.pubCalls.push({ name: descriptor.name, payload }); return 'fake-msgid'; },
    peers: () => (opts.tableMembers ?? [{}]),
  };
  return p;
};
const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const ended = () => useChatStore.getState().endedTopics[KEY];
const lobbyMessages = () => (useChatStore.getState().messages?.[KEY] || []);

beforeEach(() => {
  AxonaChatClient.setPeer(null);
  AxonaChatClient.setLiveLinks(null);
  AxonaChatClient._endedTopicIds.clear(); AxonaChatClient._endedKeys?.clear();
  AxonaChatClient._tickerResubAt = 0;
  AxonaChatClient._metricsAsked?.clear();
  useChatStore.setState({ subscribedTopics: [LOBBY], currentHandle: { name: 'tester', authorId: 'ab'.repeat(32) }, currentDeclaration: 'human',
    endedTopics: {}, topicMetrics: {}, pendingSends: {}, lastArrival: {} });
});

describe('no presence', () => {
  it('subscribes to no presence topic and publishes no heartbeat', async () => {
    const timers = vi.spyOn(globalThis, 'setInterval');
    try {
      const A = makeFakePeer(); AxonaChatClient.setPeer(A);
      await settle(150);
      expect(A.subCalls.filter((n) => /presence|heartbeat/i.test(n))).toEqual([]);
      expect(A.pubCalls).toEqual([]);
      expect(timers.mock.calls.filter((c) => c[1] === 30000)).toEqual([]);   // the old 30 s beat
      expect(A.subCalls).toContain('lobby');
      expect(A.subCalls).toContain('advertised-topics');
    } finally { timers.mockRestore(); }
  });

  it('keeps no presence state and no presence actions', () => {
    const s = useChatStore.getState();
    expect('presence' in s).toBe(false);
    expect('updatePresence' in s).toBe(false);
    expect(typeof AxonaChatClient.startPresenceHeartbeat).toBe('undefined');
  });

  it('a message carrying an authorClass writes no sighting of its author anywhere in the store', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    const signer = 'cd'.repeat(32);
    const before = JSON.stringify(Object.keys(useChatStore.getState()).sort());
    A.handlers.get('lobby')({ msgId: 'm1', ts: Date.now(), signerPubkey: signer, message: { v: 1, text: 'hi', handle: 'x', authorClass: 'human' } });
    expect(JSON.stringify(Object.keys(useChatStore.getState()).sort())).toBe(before);
    expect(lobbyMessages().some((m) => m.msgId === 'm1')).toBe(true);     // the message itself still arrives
  });
});

describe('a topic the network ended', () => {
  it('is marked ended, stored as no message, and its handle and seating are dropped', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    const n = lobbyMessages().length;
    const hex = await AxonaChatClient.getTopicHexId(LOBBY);
    expect(AxonaChatClient.activeSubscriptions.has(hex)).toBe(true);
    A.handlers.get('lobby')({ topic: LOBBY, terminated: true, generation: 7, ts: Date.now(), seq: 3 });
    expect(ended()).toMatchObject({ generation: 7 });
    expect(lobbyMessages().length).toBe(n);
    expect(useChatStore.getState().lastArrival[KEY]).toBeUndefined();     // an ending is not something heard
    expect(AxonaChatClient.activeSubscriptions.has(hex)).toBe(false);
    expect(AxonaChatClient._seatedTopicIds.has(KEY)).toBe(false);
  });

  it('is NOT quietly subscribed again by the next reconcile', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    A.handlers.get('lobby')({ topic: LOBBY, terminated: true, generation: 1, ts: Date.now(), seq: 1 });
    const calls = A.subCalls.filter((x) => x === 'lobby').length;
    await AxonaChatClient.reconcileSubscriptions();
    expect(A.subCalls.filter((x) => x === 'lobby').length).toBe(calls);
    expect(ended()).toBeTruthy();
  });

  it('Resubscribe subscribes again, clears the notice, and messages arrive', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    A.handlers.get('lobby')({ topic: LOBBY, terminated: true, generation: 1, ts: Date.now(), seq: 1 });
    const calls = A.subCalls.filter((x) => x === 'lobby').length;
    expect(await AxonaChatClient.resubscribe(LOBBY)).toBe(true);
    expect(A.subCalls.filter((x) => x === 'lobby').length).toBe(calls + 1);
    expect(ended()).toBeUndefined();
    expect(AxonaChatClient._seatedTopicIds.has(KEY)).toBe(true);
    A.handlers.get('lobby')({ msgId: 'after', ts: Date.now(), signerPubkey: 'cd'.repeat(32), message: { v: 1, text: 'back' } });
    expect(lobbyMessages().some((m) => m.msgId === 'after')).toBe(true);
  });

  it('a Resubscribe that fails leaves the notice, marked failed', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    A.handlers.get('lobby')({ topic: LOBBY, terminated: true, generation: 1, ts: Date.now(), seq: 1 });
    A.failSub.add('lobby');
    expect(await AxonaChatClient.resubscribe(LOBBY)).toBe(false);
    expect(ended()).toMatchObject({ failed: true });
    await AxonaChatClient.reconcileSubscriptions();                       // and still not started behind the user's back
    A.failSub.delete('lobby');
    expect(await AxonaChatClient.resubscribe(LOBBY)).toBe(true);
    expect(ended()).toBeUndefined();
  });

  it('a callback from a REPLACED session cannot end the live session\'s topic', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    const stale = A.handlers.get('lobby');
    const B = makeFakePeer(); AxonaChatClient.setPeer(B); await settle();
    stale({ topic: LOBBY, terminated: true, generation: 1, ts: Date.now(), seq: 1 });
    expect(ended()).toBeUndefined();
    expect(AxonaChatClient._seatedTopicIds.has(KEY)).toBe(true);
  });

  it('the background ticker is subscribed again without a notice, at most once a minute', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    const count = () => A.subCalls.filter((x) => x === 'advertised-topics').length;
    const c0 = count();
    A.handlers.get('advertised-topics')({ topic: null, terminated: true, generation: 1, ts: Date.now(), seq: 1 });
    await settle();
    expect(count()).toBe(c0 + 1);
    expect(Object.keys(useChatStore.getState().endedTopics)).toEqual([]);
    A.handlers.get('advertised-topics')({ topic: null, terminated: true, generation: 2, ts: Date.now(), seq: 2 });
    await settle();
    expect(count()).toBe(c0 + 1);                                         // inside the minute: left for the next reconcile
  });

  it('removing an ended channel forgets that it ended', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    const hex = await AxonaChatClient.getTopicHexId(LOBBY);
    A.handlers.get('lobby')({ topic: LOBBY, terminated: true, generation: 1, ts: Date.now(), seq: 1 });
    expect(AxonaChatClient._endedTopicIds.has(hex)).toBe(true);
    useChatStore.setState({ subscribedTopics: [] });
    await AxonaChatClient.reconcileSubscriptions();
    expect(AxonaChatClient._endedTopicIds.has(hex)).toBe(false);
  });
});

// Aster 920e8d94: three faults in the first cut of this branch, each run and seen failing.
describe('subscription lifecycle around an ended topic (Aster 920e8d94)', () => {
  const end = (A, g) => A.handlers.get('lobby')({ topic: LOBBY, terminated: true, generation: g, ts: Date.now(), seq: g });

  // 0.130.0 (David 2026-12-30): metrics are asked for ONCE per channel per app start, so a
  // re-subscribe opens no second metrics subscription. This read 1,0,1,1,0 through 0.129.0.
  it('the channel\'s metrics subscription is stopped with it, and not opened again: handles outstanding 1,0,0,0,0', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    const seen = [A.openMetrics()];
    end(A, 1); await settle(); seen.push(A.openMetrics());
    await AxonaChatClient.resubscribe(LOBBY); await settle(); seen.push(A.openMetrics());
    end(A, 2); await settle(); await AxonaChatClient.resubscribe(LOBBY); await settle(); seen.push(A.openMetrics());
    useChatStore.setState({ subscribedTopics: [] }); await AxonaChatClient.reconcileSubscriptions(); seen.push(A.openMetrics());
    expect(seen).toEqual([1, 0, 0, 0, 0]);
  });

  it('a topic ended BEFORE its sub() resolved is not recorded as active or seated', async () => {
    const A = makeFakePeer();
    let release; A.gate = { name: 'lobby', promise: new Promise((r) => { release = r; }) };
    AxonaChatClient.setPeer(A); await settle();
    const hex = await AxonaChatClient.getTopicHexId(LOBBY);
    expect(AxonaChatClient.activeSubscriptions.has(hex)).toBe(false);       // still in flight
    end(A, 1);
    expect(ended()).toBeTruthy();
    release(); await settle();
    expect(AxonaChatClient.activeSubscriptions.has(hex)).toBe(false);
    expect(AxonaChatClient._seatedTopicIds.has(KEY)).toBe(false);
    expect(A.open.get('lobby')).toBe(0);                                    // the late handle was stopped
    expect(A.openMetrics()).toBe(0);                                        // and no metrics subscription was opened for it
    expect(ended()).toBeTruthy();
  });

  it('removing an ended channel and adding it back shows no old notice', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    end(A, 1); expect(ended()).toBeTruthy();
    useChatStore.setState({ subscribedTopics: [] }); await AxonaChatClient.reconcileSubscriptions();
    expect(ended()).toBeUndefined();
    useChatStore.setState({ subscribedTopics: [LOBBY] }); await AxonaChatClient.reconcileSubscriptions();
    expect(AxonaChatClient._seatedTopicIds.has(KEY)).toBe(true);
    expect(ended()).toBeUndefined();
  });
});

describe('the subscriber count', () => {
  it('is not kept from the metrics topic', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    const metricsName = [...A.handlers.keys()].find((n) => n.startsWith('axona:metric:'));
    expect(metricsName).toBeTruthy();
    A.handlers.get(metricsName)({ message: { current_count: 12, subscribers: 5, bytes: 900 } });
    const m = useChatStore.getState().topicMetrics[KEY];
    expect(m).toEqual({ current_count: 12, bytes: 900 });
    expect(JSON.stringify(useChatStore.getState().topicMetrics)).not.toContain('subscribers');
  });
});

describe('send confirmation', () => {
  const pending = () => useChatStore.getState().pendingSends['mine'];
  const arm = () => useChatStore.getState().markPendingSend('mine', { topicId: KEY, descriptor: LOBBY, payload: { v: 1, text: 'x' }, authorRef: 'r', at: Date.now(), island: false });
  const echo = (A) => A.handlers.get('lobby')({ msgId: 'mine', ts: Date.now(), signerPubkey: 'ab'.repeat(32), message: { v: 1, text: 'x' } });

  it('does NOT confirm an echo when the table has members but no channel is open', async () => {
    const A = makeFakePeer({ tableMembers: [{}, {}, {}] });
    AxonaChatClient.setLiveLinks(() => 0);
    AxonaChatClient.setPeer(A); await settle();
    arm(); expect(pending()).toBeTruthy();
    echo(A);
    expect(pending()).toBeTruthy();
  });

  it('confirms an echo when a channel is open', async () => {
    const A = makeFakePeer({ tableMembers: [{}] });
    AxonaChatClient.setLiveLinks(() => 2);
    AxonaChatClient.setPeer(A); await settle();
    arm(); echo(A);
    expect(pending()).toBeUndefined();
  });

  it('falls back to the table when no counter was given or it cannot answer', async () => {
    const A = makeFakePeer({ tableMembers: [{}] });
    AxonaChatClient.setLiveLinks(() => { throw new Error('no transport'); });
    AxonaChatClient.setPeer(A); await settle();
    arm(); echo(A);
    expect(pending()).toBeUndefined();
  });
});
