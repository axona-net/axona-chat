// @vitest-environment node
// =====================================================================
// metricsOnce.test.js — chat asks for a channel's metrics ONCE, when it
// first starts, and then stops (David 2026-12-30: "Chat should stop
// requesting metrics after it first starts.").
//
// Through 0.129.0 chat held a metrics subscription for EVERY channel for as
// long as the channel was open. Every such subscription is a lease the
// topic's root keeps publishing counts for.
//
//  1. the first reading is kept, and the metrics subscription is stopped
//  2. no reading within the wait: it is stopped all the same
//  3. a channel re-subscribed in the same session is NOT asked again
//  4. a replaced peer (reconnect) does NOT ask again
//  5. a channel added later in the session is asked once
// =====================================================================
import { describe, it, expect, beforeEach } from 'vitest';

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
const OTHER = { region: 'eagle', name: 'other-room', write: 'open' };
const KEY = `${LOBBY.region}::${LOBBY.name}:${LOBBY.write}`;

const makeFakePeer = () => {
  const p = {
    handlers: new Map(), subCalls: [], open: new Map(),
    openMetrics: () => [...p.open].filter(([n]) => n.startsWith('axona:metric:')).reduce((t, [, c]) => t + c, 0),
    metricSubs: () => p.subCalls.filter((n) => n.startsWith('axona:metric:')).length,
    sub: async (descriptor, handler) => {
      p.subCalls.push(descriptor.name);
      p.handlers.set(descriptor.name, handler);
      p.open.set(descriptor.name, (p.open.get(descriptor.name) || 0) + 1);
      let stopped = false;
      return { stop: () => { if (!stopped) { stopped = true; p.open.set(descriptor.name, p.open.get(descriptor.name) - 1); } } };
    },
    pub: async () => 'fake-msgid',
    peers: () => [{}],
  };
  return p;
};
const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const metricHandler = (p) => p.handlers.get([...p.handlers.keys()].find((n) => n.startsWith('axona:metric:')));

beforeEach(() => {
  AxonaChatClient.setPeer(null);
  AxonaChatClient.setLiveLinks(null);
  AxonaChatClient._endedTopicIds.clear(); AxonaChatClient._endedKeys?.clear();
  AxonaChatClient._tickerResubAt = 0;
  AxonaChatClient._metricsAsked?.clear();
  useChatStore.setState({ subscribedTopics: [LOBBY], currentHandle: { name: 'tester', authorId: 'ab'.repeat(32) }, currentDeclaration: 'human',
    endedTopics: {}, topicMetrics: {}, pendingSends: {}, lastArrival: {} });
});

describe('metrics are asked for once', () => {
  it('the first reading is kept and the metrics subscription is stopped', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    expect(A.metricSubs()).toBe(1);
    expect(A.openMetrics()).toBe(1);
    metricHandler(A)({ message: { current_count: 12, bytes: 900 } });
    await settle();
    expect(useChatStore.getState().topicMetrics[KEY]).toMatchObject({ current_count: 12, bytes: 900 });
    expect(A.openMetrics()).toBe(0);                                 // stopped after the first reading
    expect(A.open.get('lobby')).toBe(1);                             // the channel itself is untouched
  });

  it('a second reading on a stopped subscription changes nothing', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    const h = metricHandler(A);
    h({ message: { current_count: 12, bytes: 900 } }); await settle();
    h({ message: { current_count: 99, bytes: 1 } }); await settle();
    expect(useChatStore.getState().topicMetrics[KEY]).toMatchObject({ current_count: 12 });
  });

  it('with no reading it is stopped all the same when the wait runs out', async () => {
    const was = AxonaChatClient.METRICS_ONCE_WAIT_MS;
    AxonaChatClient.METRICS_ONCE_WAIT_MS = 150;
    try {
      const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle(60);
      expect(A.openMetrics()).toBe(1);
      await settle(250);
      expect(A.openMetrics()).toBe(0);
      expect(useChatStore.getState().topicMetrics[KEY]).toBeUndefined();
    } finally { AxonaChatClient.METRICS_ONCE_WAIT_MS = was; }
  });

  it('a channel ended and re-subscribed in the same session is not asked again', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    metricHandler(A)({ message: { current_count: 3, bytes: 10 } }); await settle();
    A.handlers.get('lobby')({ topic: LOBBY, terminated: true, generation: 1, ts: Date.now(), seq: 1 }); await settle();
    await AxonaChatClient.resubscribe(LOBBY); await settle();
    expect(A.metricSubs()).toBe(1);
    expect(A.openMetrics()).toBe(0);
  });

  it('a replaced peer does not ask again', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    metricHandler(A)({ message: { current_count: 3, bytes: 10 } }); await settle();
    const B = makeFakePeer(); AxonaChatClient.setPeer(B); await settle(150);
    expect(B.subCalls).toContain('lobby');                           // the channel is re-subscribed on the new peer
    expect(B.metricSubs()).toBe(0);                                  // its metrics are not
    expect(useChatStore.getState().topicMetrics[KEY]).toMatchObject({ current_count: 3 });   // the first reading stays
  });

  it('a channel added later in the session is asked once', async () => {
    const A = makeFakePeer(); AxonaChatClient.setPeer(A); await settle();
    expect(A.metricSubs()).toBe(1);
    useChatStore.setState({ subscribedTopics: [LOBBY, OTHER] }); await AxonaChatClient.reconcileSubscriptions(); await settle();
    expect(A.metricSubs()).toBe(2);
    await AxonaChatClient.reconcileSubscriptions(); await settle();
    expect(A.metricSubs()).toBe(2);
  });
});
