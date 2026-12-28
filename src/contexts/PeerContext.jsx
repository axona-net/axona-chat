import React, { createContext, useContext, useEffect, useState } from 'react';
import { connect } from '@axona/protocol/connect.js';
// The app-facing half of the disconnect system is in the kernel's std library:
// the environment monitor, the managed session, and the one desktop judgement.
import { createManagedSession, EnvironmentMonitor, attachBrowser, hiddenGraceMs } from '@axona/protocol/std';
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
// A pending send held because its topic was not attached yet is tried again
// after this long, doubling to the cap, for as long as the same node lives.
const REPLAY_RETRY_INITIAL_MS = 2_000;
const REPLAY_RETRY_MAX_MS = 30_000;
// ── Environment-gated disconnect (0.125.0; David 2026-12-22) ─────────────────
// The kernel's managed session owns the peer's life. When the page can no
// longer serve (hidden, frozen, offline, the machine asleep, the runtime under
// stress) the session ends that node AT ONCE and tells this app; when the page
// can serve again it builds a NEW node under a new id and tells this app to
// start its subscriptions. The app never holds a peer the session has ended.
//   hidden      leave at once on a phone; a desktop browser waits 30 s first
//   pagehide    leave, 1 s deadline          freeze / offline / sleep: close now
//   stress      ticks over 1 s late, or a full heap, for 10 s: leave; back after 10 s good
// The watchdog below is unchanged in purpose: a node that is ALLOWED to serve
// and has zero peers is wedged, and is rebuilt. It rebuilds through the
// session, and it never acts while the session is deliberately off the mesh.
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

    // HOW MANY PEERS THIS NODE CAN TALK TO, NOW: open, authenticated mesh
    // channels, asked of the transport connect() returned. NOT peer.peers():
    // that is the routing table's membership, and a member whose channel has
    // closed stays in the table. A tab whose every channel had closed read as
    // healthy and was never rebuilt (David's Chrome tab, 2026-12-22). A
    // transport that cannot say falls back to the table.
    const liveLinks = () => {
      const t = currentPeer ? lastResult?.transport : null;
      if (t && typeof t.meshBoundCount === 'function') {
        try { const n = t.meshBoundCount(); if (Number.isFinite(n) && n >= 0) return n; } catch { /* fall through */ }
      }
      return currentPeer?.peers ? currentPeer.peers().length : 0;
    };
    let initInFlight = false;    // init() running (first load or rebuild) — the tick must not start another
    let lastResult = null;       // what connect() returned for the generation being started
    let detachEnvironment = null; // set when the environment monitor is attached (after onboarding)
    let offMesh = null;          // why the session is deliberately off the mesh (null = it is meant to be on)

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

    // ── The session: one generation = one node under one fresh id ───────────
    const monitor = new EnvironmentMonitor({
      onDiagnostic: (e) => { if (import.meta.env?.DEV) console.debug('[axona-chat] environment:', e.kind); },
    });
    const session = createManagedSession({
      monitor,
      connect: async ({ signal }) => {
        // ONE peer for the whole session. Authorship is per-call: every
        // publish/kill passes { signWith } with the active handle's author
        // key (AxonaChatClient.getActiveAuthor), so switching handles must
        // NOT reconnect — tearing down live WebRTC meshes per persona switch
        // churned the mesh and spammed ICE failures. author:false because
        // connect()'s minted default author is never used.
        const connectionOpts = {
          bridge: bridgeUrl,
          location: storedLocation(),
          author: false,
          // Mesh-required semantics restored on kernel 4.61.2: the gate now
          // waits for a live WebRTC bind within this same 8s deadline instead
          // of judging at 0ms (the 2026-08-07 outage). The temporary
          // allowBridgeOnly stopgap from v0.48.1 is deliberately gone — a
          // node that truly cannot mesh should fail loud here, not chat into
          // the void.
          ready: { minPeers: 1, timeoutMs: 8000 }
        };
        const result = await connect({ ...connectionOpts, signal });
        lastResult = result;
        return result.peer;
      },
      // A return the SESSION started (the tab came back, the network came back)
      // whose connect() threw. Nobody awaited it, so it is reported here; the
      // tick sees "allowed to serve, no node" and retries on its backoff.
      onConnectError: (err) => {
        console.error('Peer reconnection failed:', err);
        if (active) setStatus({ ready: false, peers: 0, ms: 0, reason: err?.message || 'connection-failed' });
      },
      // The old node's transport would not stop. The session has NOT called it
      // disconnected and will dial no replacement beside it; the next return
      // (the tick's retry, the tab coming back) asks it to close again first.
      // Said plainly in the status, so the page does not read as "connecting".
      onCloseError: ({ reason, report, attempts }) => {
        console.error(`[axona-chat] the previous node did not close (${reason}, attempt ${attempts}):`, report?.closeError || report?.error || 'closure not confirmed');
        if (active) setStatus({ ready: false, peers: 0, ms: 0, reason: 'close-failed' });
      },
      // The session is ending this node. Synchronous: nothing of the old node
      // may be used after this returns.
      onStopSubscriptions: ({ reason }) => {
        offMesh = reason;
        currentPeer = null;
        zeroSince = null;
        AxonaChatClient.setPeer(null);
        if (!active) return;
        setPeer(null);
        setStatus({ ready: false, peers: 0, ms: 0, reason: `off-mesh: ${reason}` });
      },
      // A new node is up. setPeer() → reconcileSubscriptions() re-seats every
      // topic; then anything a dead node stranded is published again
      // (idempotent: same payload bytes → same content-addressed msgId).
      onStartSubscriptions: async ({ peer: p, nodeId, signal }) => {
        const result = lastResult;
        offMesh = null;
        if (!active || signal.aborted) return;
        setPeer(p);
        {
          let id = null;
          try { id = result?.nodeIdentity?.id ?? nodeId ?? p?._nodeIdHex?.() ?? null; } catch { id = null; }
          setNode((n) => ({ id: typeof id === 'string' ? id.toLowerCase() : null, builtAt: Date.now(), builds: n.builds + 1 }));
        }
        AxonaChatClient.setLiveLinks(liveLinks);   // send confirmation asks for open channels, as the watchdog does
        AxonaChatClient.setPeer(p);
        setStatus(result?.status || { ready: true, peers: 1, ms: 0, reason: 'connected' });

        // Attribute mesh dial failures. Firefox prints "WebRTC: ICE failed,
        // your TURN server appears to be broken" once per peer connection
        // whose ICE fails — on a churny testnet that's a dial to a peer that
        // just left (or one that can't do TURN from ITS side), not a TURN
        // outage. Log WHICH peer failed alongside each warning so the noise
        // is attributable.
        for (const lvl of ['debug', 'info', 'warn']) {
          try {
            p.onLog(lvl, (evt, data) => {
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

        // Fresh node: reset the zero-peer stopwatch, but NOT everConnected —
        // that flag means "this SESSION was ever connected", and it must
        // survive rebuilds (Aster, CHANGES-REQUIRED f0a9f88).
        zeroSince = null;
        currentPeer = p;
        // connect() is mesh-required: it resolved with a live link, so this
        // node HAS been connected. Set only by a positive tick before, a node
        // that lost its only link in its first 5 s never recovered (Aster
        // ea132117).
        everConnected = true;

        // WAIT for this node's SUBs to be seated before republishing. A replay
        // that goes out first has nobody registered to hear its echo, and on a
        // live-tail subscription that echo never comes again (Aster,
        // CHANGES-REQUIRED 8d37e65). Every new node does this now, not only a
        // watchdog rebuild: a node that left because its tab was hidden strands
        // sends exactly as a wedged one did.
        //
        // The client's own handles come first (whenSeated). They are not
        // attachment: replayPendingSends asks THIS node, per topic, whether it
        // is attached, and holds what is not. Held records are tried again
        // with a growing pause for as long as this node lives; the signal ends
        // the loop when the node is replaced or leaves (Aster, BLOCK 8190912f).
        // Replay is ASSESSED for every node, whatever its table holds at this
        // instant (Aster 6405114c). A count of table members taken here was 0
        // for a node whose table filled a moment later, and that node never
        // replayed at all. The per-topic tests inside replayPendingSends are
        // the gate: a record goes out only on a topic this node is attached
        // to, and what is held is tried again for as long as the node lives.
        try {
          await AxonaChatClient.whenSeated();
          if (signal.aborted) return;
          const first = await AxonaChatClient.replayPendingSends({ signal });
          if (first.held > 0 && !first.aborted) replayHeld(signal);     // not awaited: the generation is registered now
        } catch (e) { console.warn('[axona-chat] replay after reconnect failed:', e?.message || e); }
      },
    });

    // Records held because their topic was not attached yet: try again when it
    // may be. One loop per node, ended by that node's signal.
    const replayHeld = async (signal) => {
      for (let pause = REPLAY_RETRY_INITIAL_MS; active && !signal.aborted; pause = Math.min(pause * 2, REPLAY_RETRY_MAX_MS)) {
        await new Promise((wake) => {
          const t = setTimeout(done, pause);
          function done() { clearTimeout(t); signal.removeEventListener('abort', done); wake(); }
          signal.addEventListener('abort', done, { once: true });
        });
        if (!active || signal.aborted) return;
        let out;
        try { out = await AxonaChatClient.replayPendingSends({ signal }); }
        catch (e) { console.warn('[axona-chat] held replay failed:', e?.message || e); continue; }
        if (out.aborted || out.held === 0) return;
      }
    };

    const init = async ({ resume = false } = {}) => {
      initInFlight = true;
      setStatus({ ready: false, peers: 0, ms: 0, reason: 'connecting' });
      try {
        await waitForOnboarding();

        if (!active) return;

        // The environment is watched from here on, and only from here on: a
        // first-run page still in onboarding has no node to end and none to
        // bring back. Attached once; a rebuild does not attach again.
        if (!detachEnvironment) detachEnvironment = attachBrowser(monitor, window, document, { hiddenGraceMs: hiddenGraceMs(window) });
        // start() is idempotent: with a live generation it does nothing. A
        // connect that throws rejects here and the catch below reports it.
        if (resume) await session.resume(); else await session.start();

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
        // Read the links ONCE MORE before anything is torn down. The transport
        // re-dials by itself; a link that came back since the tick decided is
        // a node worth keeping (Aster ea132117).
        if (currentPeer && liveLinks() > 0) {
          zeroSince = null;
          nextRetryAt = 0; retryDelayMs = RETRY_INITIAL_MS;   // nothing was attempted: no backoff is owed
          return;
        }
        console.warn(`[axona-chat] session recovery: ${why} — rebuilding connection`);
        setStatus(prev => ({ ...prev, ready: false, reason: 'recovering' }));
        // End whatever node the session holds, with no hand-off: it has no
        // peers to hand anything to. Then build a new one. suspend() is a
        // no-op when there is no node; resume() rejects if connect() throws,
        // which init() below catches and reports.
        try { await session.suspend('watchdog', { urgent: true }); } catch { /* old node may be half-dead */ }
        currentPeer = null;
        if (!active) return;                                  // the page ended while the old node closed
        await init({ resume: true });
        // Success means PEERS, not merely a peer object. A rebuild whose
        // connect() threw leaves currentPeer null (init caught it); a rebuild
        // into an empty room leaves a peer with 0 peers. Both are failed
        // attempts that must keep the backoff growing. Seating and replay run
        // in onStartSubscriptions, for every new node.
        const meshPeers = currentPeer ? liveLinks() : 0;
        if (meshPeers > 0) retryDelayMs = RETRY_INITIAL_MS; // real recovery re-arms fast retry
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
      // Deliberately off the mesh (hidden, frozen, offline, asleep, stressed):
      // nothing is wedged, and the session returns by itself when the page can
      // serve. Rebuilding here would put back the node the session just ended.
      if (!monitor.serving) return;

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

    // A closing or hidden page hands off what it holds: the session does it.
    // pagehide is an orderly leave with a 1 s deadline (bodies first, then the
    // step-down, then the announcement); a page that comes back from the
    // back-forward cache returns as a new node on pageshow. The app's own
    // pagehide handler (0.103.0 to 0.124.0) is gone: two owners of one leave
    // was the CB6A-CHAT-2 defect waiting to happen again.
    init();

    return () => {
      active = false;
      if (interval) clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      document.removeEventListener('resume', onVisible);
      window.removeEventListener('online', onVisible);
      try { detachEnvironment?.(); } catch { /* */ }
      AxonaChatClient.setPeer(null);
      // close(): an orderly leave with the session's deadline, then nothing
      // more. A connect still in flight is cancelled and never adopted.
      Promise.resolve(session.close()).catch(() => {});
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
