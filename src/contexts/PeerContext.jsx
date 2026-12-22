import React, { createContext, useContext, useEffect, useState } from 'react';
import { connect } from '@axona/protocol/connect.js';
import { useNetwork } from './NetworkContext.jsx';
import AxonaChatClient from '../services/AxonaChatClient.js';

const PeerContext = createContext();

// ── Recovery watchdog constants ──────────────────────────────────────────────
// Captured live 2026-08-05: an overnight-slept session woke at "Seeking Peers"
// and stayed there for ten hours — deaf inbound, and a publish sent from it
// self-rooted on a one-node island and never reached the network. The status
// interval was already measuring the failure every 5 seconds; it just never
// ACTED. These constants turn the measurement into reflexes.
const TICK_MS = 5000;
// A tick gap this much longer than the interval means the machine slept or the
// tab was suspended — timers don't drift 30s on a live page.
const SLEEP_GAP_MS = 30_000;
// Zero peers for this long while online = wedged, whatever the cause. The
// kernel's own reconnect (1s→16s backoff) gets ample time to win first; this
// fires only when every lower layer has failed to.
const RECOVER_AFTER_MS = 25_000;
// Backoff between recovery ATTEMPTS, so a genuinely-down network doesn't
// hot-loop full reconnects.
const RETRY_INITIAL_MS = 10_000;
const RETRY_MAX_MS = 60_000;
// Captured live 2026-11-01 20:26Z (Chrome on the M4, chat 0.101.0): the tab
// showed its last message and never moved again, while a Firefox tab beside it
// on the same mesh stayed live. The watchdog had fired once, the rebuild's
// connect() THREW (kernel >= 4.61.2 rejects with MESH_UNREACHABLE when no live
// WebRTC bind forms inside ready.timeoutMs — it does not resolve {ready:false}
// as the comments here once assumed), init's catch left no peer behind, and
// every later tick returned on `!currentPeer`. One thrown rebuild, then
// permanent deafness until reload. Chrome produces that thrown rebuild far
// more readily than Firefox: a tab hidden for 5+ minutes gets its timers
// throttled to one wakeup a minute, so a tick gap exceeds SLEEP_GAP_MS on its
// own, and the kernel's reconnect timers inside the 8 s connect deadline are
// throttled the same way. Since 0.102.0 a missing session is itself a
// watchdog condition: the tick keeps retrying on the same backoff, and a
// visibility/resume event retries at once.

export const PeerProvider = ({ children }) => {
  const { bridgeUrl } = useNetwork();
  const [peer, setPeer] = useState(null);
  // WHICH NODE THIS IS (0.116.0). Every rebuild makes a new node with a new id.
  // On 2026-11-24 the id of a deaf tab was got by pasting a script into the
  // developer console; a person should be able to read it off the page.
  const [node, setNode] = useState({ id: null, builtAt: null, builds: 0 });
  const [status, setStatus] = useState({ ready: false, peers: 0, ms: 0, reason: 'connecting' });
  // Dev diagnostic: mesh dial outcomes, surfaced on-screen (see strip below).
  const [meshDiag, setMeshDiag] = useState({ ok: 0, failed: 0 });

  useEffect(() => {
    let active = true;
    let cleanup = null;
    let interval = null;
    // Watchdog state — plain locals, not React state: the tick reads and
    // writes them every 5s and nothing renders from them.
    let lastTickAt = Date.now();
    let zeroSince = null;        // when peers first read 0 (null = not zero)
    let everConnected = false;   // don't "recover" a session still bootstrapping
    let recovering = false;
    let retryDelayMs = RETRY_INITIAL_MS;
    let nextRetryAt = 0;
    let currentPeer = null;      // the live peer the tick health-checks
    let currentTransport = null; // its transport: the only thing that knows which channels are OPEN

    // HOW MANY PEERS THIS NODE CAN TALK TO, NOW. Open, authenticated mesh
    // channels, asked of the transport. NOT peer.peers(): that is the routing
    // table's membership, and a member whose channel has closed stays in the
    // table (the kernel has no removal path for it unless a sweep is armed,
    // and nobody arms it). Until 0.124.1 the watchdog read the table. A tab
    // whose every channel had closed still counted its table members, read as
    // healthy, and was never rebuilt: David's Chrome tab, 2026-12-22, a node
    // with no relay channel for three hours under an unchanged id.
    // A transport that cannot say falls back to the table, as before.
    const liveLinks = () => {
      const t = currentTransport;
      if (t && typeof t.meshBoundCount === 'function') {
        try { const n = t.meshBoundCount(); if (Number.isFinite(n) && n >= 0) return n; } catch { /* fall through */ }
      }
      return currentPeer?.peers ? currentPeer.peers().length : 0;
    };
    let initInFlight = false;    // init() running (first load or rebuild) — the tick must not start another

    // First run only: wait for onboarding to finish so the connection can
    // use the location the user just granted (or explicitly skipped).
    // Returning users (onboarded flag, or pre-feature installs that already
    // have handles) connect immediately.
    const isOnboarded = () => {
      try {
        return !!(localStorage.getItem('axona-onboarded') || localStorage.getItem('axona-handles'));
      } catch { return true; }
    };
    const waitForOnboarding = () => new Promise((resolve) => {
      if (isOnboarded()) return resolve();
      const done = () => { window.removeEventListener('axona-onboarded', done); resolve(); };
      window.addEventListener('axona-onboarded', done);
    });

    const storedLocation = () => {
      try {
        const raw = localStorage.getItem('axona-node-location');
        const loc = raw ? JSON.parse(raw) : null;
        if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)) return loc;
      } catch { /* fall through */ }
      return { lat: 38.0, lng: -77.0 };   // default region (US East)
    };

    const init = async () => {
      initInFlight = true;
      setStatus({ ready: false, peers: 0, ms: 0, reason: 'connecting' });
      try {
        await waitForOnboarding();
        const location = storedLocation();

        if (!active) return;

        // ONE peer for the whole session. Authorship is per-call: every
        // publish/kill passes { signWith } with the active handle's author
        // key (AxonaChatClient.getActiveAuthor), so switching handles must
        // NOT reconnect — tearing down live WebRTC meshes per persona switch
        // churned the mesh and spammed ICE failures. author:false because
        // connect()'s minted default author is never used.
        const connectionOpts = {
          bridge: bridgeUrl,
          location,
          author: false,
          // Mesh-required semantics restored on kernel 4.61.2: the gate now
          // waits for a live WebRTC bind within this same 8s deadline instead
          // of judging at 0ms (the 2026-08-07 outage). The temporary
          // allowBridgeOnly stopgap from v0.48.1 is deliberately gone — a
          // node that truly cannot mesh should fail loud here, not chat into
          // the void.
          ready: { minPeers: 1, timeoutMs: 8000 }
        };

        const result = await connect(connectionOpts);

        if (!active) {
          if (result.disconnect) result.disconnect();
          return;
        }

        setPeer(result.peer);
        {
          let id = null;
          try { id = result.nodeIdentity?.id ?? result.peer?._nodeIdHex?.() ?? null; } catch { id = null; }
          setNode((n) => ({ id: typeof id === 'string' ? id.toLowerCase() : null, builtAt: Date.now(), builds: n.builds + 1 }));
        }
        AxonaChatClient.setPeer(result.peer);
        setStatus(result.status || { ready: true, peers: 1, ms: 0, reason: 'connected' });

        // Attribute mesh dial failures. Firefox prints "WebRTC: ICE failed,
        // your TURN server appears to be broken" once per peer connection
        // whose ICE fails — on a churny testnet that's a dial to a peer that
        // just left (or one that can't do TURN from ITS side), not a TURN
        // outage. Log WHICH peer failed alongside each warning so the noise
        // is attributable.
        for (const lvl of ['debug', 'info', 'warn']) {
          try {
            result.peer.onLog(lvl, (evt, data) => {
              if (evt === 'pc-state' && data) {
                if (data.pc === 'failed') {
                  console.debug(
                    `[axona-mesh] dial to peer ${String(data.peerId).slice(0, 10)}… failed ` +
                    '(remote peer churned or cannot relay — not a local TURN problem)'
                  );
                  setMeshDiag(d => ({ ...d, failed: d.failed + 1 }));
                } else if (data.pc === 'connected') {
                  setMeshDiag(d => ({ ...d, ok: d.ok + 1 }));
                }
              }
            });
          } catch { /* level not supported — ignore */ }
        }
        // Returns the teardown's PROMISE. recover() waits on it before it
        // dials a replacement (0.124.1; Aster ea132117). Until then the
        // promise was dropped and the next connect started beside it.
        cleanup = () => {
          AxonaChatClient.setPeer(null);
          return result.disconnect ? result.disconnect() : undefined;
        };

        // Fresh connection: reset the zero-peer stopwatch, but NOT
        // everConnected — that flag means "this SESSION was ever connected",
        // and it must survive rebuilds. Resetting it here was the retry
        // killer Aster found (CHANGES-REQUIRED f0a9f88). At that time
        // connect() resolved {ready:false, peers:0} on its timeout; since
        // kernel 4.61.2 it REJECTS instead (MESH_UNREACHABLE), so on a failed
        // rebuild this line is never reached, init's catch below runs, and
        // currentPeer stays null. The tick treats that as a condition to
        // recover from, not a reason to stop (0.102.0).
        zeroSince = null;
        currentPeer = result.peer;
        currentTransport = result.transport ?? null;
        // connect() is mesh-required: it resolves only with a live link. So a
        // node that connected HAS been connected, from this line. Until
        // 0.124.1 the flag was set only by a tick that read a positive count;
        // a node that lost its only link before the first tick (5 s) was
        // "still bootstrapping" for ever and never recovered (Aster ea132117).
        everConnected = true;

      } catch (err) {
        console.error('Peer connection failed:', err);
        if (active) {
          setStatus({ ready: false, peers: 0, ms: 0, reason: err.message || 'connection-failed' });
        }
        // No retry here on purpose: the tick owns retry timing (backoff via
        // nextRetryAt), and a visibility/resume event can pull it forward.
      } finally {
        initInFlight = false;
      }
    };

    // ── Recovery: tear the whole session down and rebuild it ────────────────
    // Deliberately a FULL rebuild, not a nudge to whichever layer looks stuck.
    // The wedge has at least three distinct causes (socket reconnect loop died,
    // socket back but mesh never rebuilt, graduated client whose re-dial
    // watchdog failed) and the app cannot tell them apart from out here — but a
    // rebuild recovers all of them. setPeer() → reconcileSubscriptions()
    // re-seats every topic, and replayPendingSends() re-publishes anything the
    // dead session stranded on its island (idempotent: same payload bytes →
    // same content-addressed msgId).
    const recover = async (why) => {
      if (recovering || !active) return;
      const now = Date.now();
      if (now < nextRetryAt) return;
      recovering = true;
      nextRetryAt = now + retryDelayMs;
      retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
      try {
        // Read the links ONCE MORE, here, before anything is torn down. The
        // transport re-dials by itself; a link that came back since the tick
        // decided is a node worth keeping (Aster ea132117).
        if (currentPeer && liveLinks() > 0) {
          zeroSince = null;
          nextRetryAt = 0; retryDelayMs = RETRY_INITIAL_MS;   // nothing was attempted: no backoff is owed
          return;
        }
        console.warn(`[axona-chat] session recovery: ${why} — rebuilding connection`);
        setStatus(prev => ({ ...prev, ready: false, reason: 'recovering' }));
        // ONE NODE AT A TIME. The old node's teardown is awaited before the
        // replacement is dialled. This WAITS for disconnect(); it does not
        // prove closure: on kernel 4.175 disconnect() is best-effort and
        // resolves whether or not the transport stopped. A teardown that
        // rejects is logged and the rebuild goes on; one that never settles
        // holds the rebuild, and the status says why.
        const teardown = cleanup;
        cleanup = null;
        currentPeer = null;
        currentTransport = null;
        if (teardown) {
          setStatus(prev => ({ ...prev, ready: false, reason: 'closing-previous' }));
          try { await teardown(); }
          catch (e) { console.warn('[axona-chat] the previous node\'s teardown failed; rebuilding anyway:', e?.message || e); }
          if (!active) return;                                // the page ended while we waited
          setStatus(prev => ({ ...prev, ready: false, reason: 'recovering' }));
        }
        await init();                      // rebuilds peer + setPeer → re-seats subs
        // Success means PEERS, not merely a peer object. A rebuild whose
        // connect() threw leaves currentPeer null (init caught it); a rebuild
        // into an empty room leaves a peer with 0 peers. Both are failed
        // attempts that must keep the backoff growing. The tick keeps
        // retrying either way; replay waits for a session that can deliver.
        const meshPeers = currentPeer ? liveLinks() : 0;
        if (meshPeers > 0) {
          retryDelayMs = RETRY_INITIAL_MS; // real recovery re-arms fast retry
          // WAIT for the new session's SUBs to be seated before republishing.
          // A replay that goes out first has nobody registered to hear its
          // echo, and on a live-tail subscription that echo never comes again:
          // the message would be delivered and stay marked NOT DELIVERED
          // forever (Aster, CHANGES-REQUIRED 8d37e65).
          await AxonaChatClient.whenSeated();
          await AxonaChatClient.replayPendingSends();
        }
      } finally {
        recovering = false;
      }
    };

    // ── The tick: measure AND act ───────────────────────────────────────────
    // This interval used to only repaint the footer label. It now also detects
    // sleep (a tick gap no live page produces) and persistent zero-peers, and
    // triggers recovery — because a status line that watches the session die
    // and reports it politely is not a health system (I-6's lesson, app-side).
    const tick = () => {
      const now = Date.now();
      const gap = now - lastTickAt;
      lastTickAt = now;
      if (recovering || initInFlight) return;

      if (!currentPeer) {
        // No session at all: first connect threw, or a rebuild threw. Before
        // 0.102.0 this returned unconditionally and the watchdog was dead
        // from here until reload (the 2026-11-01 Chrome wedge). Keep retrying
        // on the backoff recover() maintains; a wake from suspend with no
        // session retries at once — the kernel's own timers slept too.
        if (gap > SLEEP_GAP_MS) nextRetryAt = 0;
        if (now >= nextRetryAt) recover('no session after a failed connect');
        return;
      }

      const peersCount = liveLinks();      // open channels, not table members
      setStatus(prev => ({
        ...prev,
        ready: peersCount > 0,
        peers: peersCount,
        reason: peersCount > 0 ? 'connected' : 'seeking-peers'
      }));

      if (peersCount > 0) { everConnected = true; zeroSince = null; return; }
      if (!everConnected) return;          // still bootstrapping — init owns it
      if (zeroSince === null) zeroSince = now;

      // Sleep detected AND we woke up deaf: don't wait out the threshold —
      // the kernel's backoff timers slept too, and the user is looking at
      // the screen right now.
      if (gap > SLEEP_GAP_MS) { recover(`wake after ~${Math.round(gap / 1000)}s suspend with 0 peers`); return; }
      if (navigator.onLine !== false && now - zeroSince > RECOVER_AFTER_MS) {
        recover(`0 peers for ${Math.round((now - zeroSince) / 1000)}s`);
      }
    };
    interval = setInterval(tick, TICK_MS);

    // Coming back to a hidden tab, a resumed (unfrozen) tab, or a returning
    // network is the moment the wedge becomes user-visible — check
    // immediately instead of within 5s, and if there is no session, do not
    // make the user wait out a backoff they cannot see.
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (!currentPeer && !recovering && !initInFlight) nextRetryAt = 0;
      tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    // Page Lifecycle API: Chromium freezes hidden tabs under memory pressure
    // and fires 'resume' when it thaws them; no visibilitychange accompanies
    // a thaw if the tab was already foregrounded by the click that thawed it.
    document.addEventListener('resume', onVisible);
    window.addEventListener('online', onVisible);

    // 6a (Closer-Born v0.6; David 2026-11-03 "go ahead with 6a"): a closing
    // tab hands off what it holds. Every node may hold a root or a backup, and
    // peer.leave() hands both to the next closest node. BEST EFFORT: the
    // handoff awaits lookups, and a page being torn down may never run them;
    // Chrome also freezes hidden tabs. A page entering the back-forward cache
    // (persisted) may come back, so it keeps its session.
    const onPageHide = (e) => {
      if (e && e.persisted) return;
      const p = currentPeer;
      if (!p || typeof p.leave !== 'function') return;
      // CB6A-CHAT-1 (Orion 12a4f349): timeoutMs 0 shrank leave()'s notify pause
      // before transport.stop() to nothing; the kernel default keeps it.
      // CB6A-CHAT-2 (Orion a7e17f28): the watchdog must not rebuild a session
      // the page is ending. currentPeer = null alone woke its no-session branch
      // (0.102.0), which disconnected the leaving peer mid-handoff and dialled a
      // new one. Disarm the watchdog and drop the unmount teardown first.
      active = false;
      if (interval) { clearInterval(interval); interval = null; }
      currentPeer = null;
      currentTransport = null;
      cleanup = null;
      try { Promise.resolve(p.leave({ drain: false, notify: true })).catch(() => {}); } catch { /* best effort */ }
    };
    window.addEventListener('pagehide', onPageHide);

    init();

    return () => {
      active = false;
      if (interval) clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      document.removeEventListener('resume', onVisible);
      window.removeEventListener('online', onVisible);
      window.removeEventListener('pagehide', onPageHide);
      if (cleanup) { try { Promise.resolve(cleanup()).catch(() => {}); } catch { /* ending */ } }
    };
  }, [bridgeUrl]); // Reconnect ONLY on bridge change — never on handle switch

  return (
    <PeerContext.Provider value={{ peer, status, node }}>
      {children}
      {/* Dev-only mesh diagnostic strip — visible even over the onboarding
          gate so connection health is observable without the console. */}
      {import.meta.env.DEV && (
        <div style={{
          position: 'fixed', bottom: 2, left: 2, zIndex: 9999,
          fontFamily: 'monospace', fontSize: 11, lineHeight: 1.2,
          background: 'rgba(0,0,0,0.75)', color: '#9f9',
          padding: '2px 8px', borderRadius: 4, pointerEvents: 'none'
        }}>
          mesh: {status.reason} · peers {status.peers} · dials ok {meshDiag.ok} / failed {meshDiag.failed}
        </div>
      )}
    </PeerContext.Provider>
  );
};

export const usePeer = () => useContext(PeerContext);
