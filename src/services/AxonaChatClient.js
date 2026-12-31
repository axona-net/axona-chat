import { deriveTopicId, createAuthorIdentity, metricTopic } from '@axona/protocol';
import { makeMessage } from '@axona/protocol/std/message.js';
import { useChatStore, isLiveArrival } from '../stores/useChatStore.js';
import CryptoService from './CryptoService.js';
// write defaults to 'open' to match the kernel's deriveTopicId — a
// descriptor with and without an explicit write:'open' is the same topic
// and must map to the same store id (must stay in sync with the copy in
// useChatStore.js).
const getTopicId = (descriptor) => {
  if (!descriptor) return '';
  const region = descriptor.region || 'global';
  const owner = descriptor.owner || '';
  const name = descriptor.name || '';
  const write = descriptor.write || 'open';
  return `${region}:${owner}:${name}:${write}`;
};

class AxonaChatClient {
  constructor() {
    this.peer = null;
    this.activeSubscriptions = new Map(); // topicId -> sub handle
    // NO PRESENCE (David 2026-12-28): "There should not be a "who's here" list in
    // chat. No one else should know if you are subscribing to a topic." Through
    // 0.126.0 every client published a signed heartbeat (handle, human/agent)
    // to one network-wide topic every 30 seconds and subscribed to everyone
    // else's. Both are gone. Nothing here announces this client.
    this._endedTopicIds = new Set();       // hex ids the NETWORK ended; not re-subscribed until the user asks
    this._endedKeys = new Map();           // the same ids -> store key, so forgetting one can clear its notice
    this._tickerResubAt = 0;               // last silent re-subscribe of the background ticker
    this._liveLinks = null;                // () => open mesh channels, handed over by PeerContext
    this.tickerTopic = { region: 'eagle', name: 'advertised-topics' };
    this._authorClassInflight = new Set(); // signers with a getAuthorClass pull in flight
    this._declaredKey = null;              // `${authorId}:${class}` last published, to avoid re-declaring
    this._peerGen = 0;                     // bumped on every peer replacement
    this._seated = Promise.resolve();      // resolves when the current peer's SUBs are seated
    this._seatedTopicIds = new Set();      // topicIds POSITIVELY seated on the current peer
    this._metricsAsked = new Set();        // hex ids whose metrics were asked for since the app started (0.130.0): once each
    this.METRICS_ONCE_WAIT_MS = 60_000;    // how long the one request stays open with no reading
    this._topicKeyByHex = new Map();       // protocol hex id -> store key, so a
                                           // stopped subscription can find the
                                           // seating entry it must retire
  }

  setPeer(peer) {
    // Idempotent for the same peer object. PeerContext calls this on connect
    // and ChatShell's [peer] effect calls it again with the IDENTICAL object.
    // The generation is unchanged, so nothing is cleared — but each call used
    // to start its own reconcileSubscriptions(), and two concurrent
    // reconciliations both observe an empty map while peer.sub is awaiting.
    // Both then subscribe: the map keeps the last handle and the other
    // callback stays live and unreferenced, delivering duplicates forever.
    // Coalesce onto the in-flight seating instead of racing a second one
    // (Aster, CHANGES-REQUIRED 6af3ed6).
    if (this.peer === peer) return this._seated;
    // Peer replacement invalidates every subscription handle — each belongs
    // to the OLD peer's session. Stop and clear them so reconcile re-issues
    // every SUB on the new peer, instead of skipping topics that look
    // already-subscribed but are wired to a dead session. Without this, a
    // recovered session held a map full of dead handles, received no topic
    // traffic, and could never see the echo that confirms a replayed send
    // (Aster, CHANGES-REQUIRED f0a9f88).
    {
      // Clearing the map is not enough on its own. subscribeTo() awaits
      // peer.sub() and then writes the handle; a call that started under the
      // OLD peer can resolve after this clear and insert a dead handle back
      // into the live map — even overwriting the new peer's handle for the
      // same topic — and the next reconcile then treats that topic as seated.
      // The generation counter is what makes a late arrival identifiable
      // (Aster, CHANGES-REQUIRED 8d37e65). Native sub() has several awaited
      // setup steps, so the window is real, not theoretical.
      this._peerGen++;
      for (const [, sub] of this.activeSubscriptions) {
        try { sub.stop?.(); } catch { /* the old session may be half-dead */ }
      }
      this.activeSubscriptions.clear();
      this._seatedTopicIds.clear();   // seating is per-session, like the handles
      this._topicKeyByHex.clear();
    }
    this.peer = peer;
    if (peer) {
      // Re-seating is OBSERVABLE. Recovery must not replay a pending send
      // before the new session's subscription callbacks are registered: the
      // replayed publish would go out with nobody listening for its echo, and
      // on a live-tail subscription that echo never comes again — the send
      // stays pending forever despite having been delivered.
      //
      // The catch keeps a seating failure from becoming an unhandled
      // rejection, and DELIBERATELY does not launder it into success: what
      // counts as seated is _seatedTopicIds, which only a subscription that
      // actually returned a handle can enter. Resolving this promise has never
      // meant "everything seated" — replay asks the set, per topic.
      this._seated = this.reconcileSubscriptions()
        .catch((e) => { console.error('Subscription re-seating failed:', e); });
    } else {
      this._seated = Promise.resolve();
      this._seatedTopicIds.clear();
      this._topicKeyByHex.clear();
    }
    return this._seated;
  }

  // HOW MANY PEERS THIS NODE CAN TALK TO, NOW. PeerContext owns the transport
  // and hands its counter over; peer.peers() is the routing table, where a
  // member whose channel has closed stays listed, so a tab with every channel
  // closed confirmed its own echo as delivered. The table is the fallback only
  // when no counter was given (tests, an older transport).
  setLiveLinks(fn) { this._liveLinks = typeof fn === 'function' ? fn : null; }
  _meshLinks() {
    if (this._liveLinks) {
      try { const n = this._liveLinks(); if (Number.isFinite(n) && n >= 0) return n; } catch { /* fall through */ }
    }
    return this.peer?.peers ? this.peer.peers().length : 0;
  }

  // Await the current peer's subscription re-seating. Callers that publish
  // and expect to observe their own echo (replay) must await this first.
  whenSeated() { return this._seated; }

  async getActiveAuthor() {
    if (!this.peer) throw new Error('Peer not connected.');
    const store = useChatStore.getState();
    const handle = store.currentHandle;
    if (!handle) {
      throw new Error('No active handle selected.');
    }
    return await createAuthorIdentity({ persistAs: handle.authorRef });
  }

  // The protocol topic id IS the identity — an invalid descriptor must fail
  // loudly, never be silently replaced by a made-up local id (which would
  // diverge this client's bookkeeping from every other peer on the topic).
  async getTopicHexId(descriptor) {
    return await deriveTopicId(descriptor);
  }

  // Resolve a sender's VERIFIED author-class from its Author ID (signerPubkey),
  // the interoperable kernel mechanism — a signed attestation on the author's
  // owner-only profile topic, pulled + verified by peer.getAuthorClass(). This is
  // the source of truth for the HUMAN/AGENT badge, NOT the spoofable in-body
  // `authorClass` string any publisher could type. Cached per signer in the store
  // (one pull per author per session); result is fire-and-forget — the badge
  // paints when it lands. Absence/failure resolves to 'unstated' (unbadged, shown).
  async resolveAuthorClass(signer) {
    if (!this.peer || !signer || typeof signer !== 'string' || signer.length !== 64) return;
    const store = useChatStore.getState();
    if (store.authorClasses[signer] || this._authorClassInflight.has(signer)) return;
    this._authorClassInflight.add(signer);
    store.setAuthorClassResolved(signer, { class: 'pending' });
    try {
      const info = await this.peer.getAuthorClass(signer, { timeoutMs: 4000 });
      useChatStore.getState().setAuthorClassResolved(signer, info || { class: 'unstated' });
    } catch {
      useChatStore.getState().setAuthorClassResolved(signer, { class: 'unstated' });
    } finally {
      this._authorClassInflight.delete(signer);
    }
  }

  // Publish OUR author-class as a signed attestation so any app (Axona Minimal,
  // other chat clients) can resolve it via getAuthorClass — the symmetric half of
  // resolveAuthorClass. Only 'human'/'agent' are declarable here; 'unstated' means
  // "don't declare" (the kernel treats absence as unstated — never a default).
  // Idempotent: re-declares only when the active author or class actually changes.
  async declareAuthorClass() {
    if (!this.peer) return;
    const store = useChatStore.getState();
    const handle = store.currentHandle;
    const cls = store.currentDeclaration;
    if (!handle || (cls !== 'human' && cls !== 'agent')) return;
    const key = `${handle.authorId}:${cls}`;
    if (this._declaredKey === key) return;
    try {
      const author = await this.getActiveAuthor();
      await this.peer.setAuthorClass(cls, { signWith: author });
      this._declaredKey = key;
    } catch (e) {
      console.warn('declareAuthorClass failed (will retry on next change):', e?.message || e);
    }
  }

  /**
   * Sync subscriptions with the subscribed topics list from the store.
   */
  async reconcileSubscriptions() {
    if (!this.peer) return;

    const store = useChatStore.getState();
    const topics = store.subscribedTopics;

    // Build set of expected topic IDs
    const expectedIds = new Set();
    const idToTopic = new Map();

    // Add normal channels
    for (const t of topics) {
      let id;
      try {
        id = await this.getTopicHexId(t);
      } catch (e) {
        console.error('Skipping invalid topic descriptor:', t, e);
        continue;
      }
      expectedIds.add(id);
      idToTopic.set(id, t);

      // If it is moderated and we are the owner, we also subscribe to the raw channel
      const isOwner = store.currentHandle && t.owner === store.currentHandle.authorId;
      if (t.mode === 'moderated' && isOwner) {
        const rawTopic = { region: t.region, name: t.name + ':raw', write: 'open' };
        const rawId = await this.getTopicHexId(rawTopic);
        expectedIds.add(rawId);
        idToTopic.set(rawId, rawTopic);
      }
    }

    // Add Ticker topic (always subscribed to in background)
    const tickerId = await this.getTopicHexId(this.tickerTopic);
    expectedIds.add(tickerId);
    idToTopic.set(tickerId, this.tickerTopic);

    // A topic the network ended and the user has since removed: forget it.
    for (const id of [...this._endedTopicIds]) {
      if (expectedIds.has(id)) continue;
      // The NOTICE goes with it (Aster 920e8d94 #3): a channel removed and
      // added back was seated with the old notice still showing.
      const k = this._endedKeys.get(id);
      if (k) useChatStore.getState().clearTopicEnded(k);
      this._endedTopicIds.delete(id); this._endedKeys.delete(id);
    }

    // Unsubscribe from removed topics
    for (const [id, sub] of this.activeSubscriptions.entries()) {
      const isMetrics = id.startsWith('metrics-');
      const baseId = isMetrics ? id.replace('metrics-', '') : id;
      if (!expectedIds.has(baseId)) {
        sub.stop();
        this.activeSubscriptions.delete(id);
        // Seating dies with the handle. Leaving the entry behind would let a
        // LATER pending send replay against a topic with no live callback —
        // "seated" would mean "was seated once", which is the same
        // stale-bookkeeping error as the dead-handle map (Aster, 14e949b).
        // The store key comes from _topicKeyByHex, NOT from idToTopic: a topic
        // being removed is by construction absent from the expected set, so
        // idToTopic cannot describe it.
        const goneKey = this._topicKeyByHex.get(baseId);
        if (goneKey) { this._seatedTopicIds.delete(goneKey); }
        this._topicKeyByHex.delete(id);
      }
    }

    // Subscribe to new topics. AWAITED as a set: this function's completion is
    // what whenSeated() reports, and a fire-and-forget loop would report
    // "seated" while every SUB was still in flight.
    const seating = [];
    for (const id of expectedIds) {
      // ENDED BY THE NETWORK: only the user's Resubscribe starts it again.
      if (!this.activeSubscriptions.has(id) && !this._endedTopicIds.has(id)) {
        const topic = idToTopic.get(id);
        seating.push(this.subscribeTo(id, topic));
      }
    }
    await Promise.all(seating);
  }

  async subscribeTo(topicId, descriptor) {
    // Capture BOTH the peer and the generation. Everything below must act on
    // the session that was live when this call started — reading this.peer
    // after an await can silently address a different session.
    const peer = this.peer;
    const gen = this._peerGen;
    if (!peer) return;

    try {
      const isTicker = descriptor.name === this.tickerTopic.name;
      const seatedAt = Date.now();   // this session's subscribe to this topic; an envelope written before it is history

      // THIS ATTEMPT (Aster 920e8d94 #2). The peer generation says which session
      // a callback belongs to, not which subscribe. A topic can be ended before
      // its own sub() has resolved; without this the late handle was recorded
      // and the topic read as active and seated under its ended notice.
      const attempt = { ended: false, sub: null };
      const sub = await peer.sub(descriptor, (envelope) => {
        // THE NETWORK ENDED THIS TOPIC. The kernel delivers one
        // { terminated: true } row and stops the subscription. It is not a
        // message: through 0.126.0 it was stored as an empty one and the
        // channel then heard nothing until a reload.
        if (envelope && envelope.terminated === true) { this._onTopicEnded(topicId, descriptor, gen, envelope, attempt); return; }
        // LAST ARRIVAL (0.116.0): a LIVE delivery on a channel, a message or a
        // retraction, is this channel being heard. History replayed after a
        // subscribe is not (Vega ee67400d): it would stamp NOW on a channel
        // that has heard nothing new. Stamped before any branch below can
        // return. The two shared topics are not channels.
        // ONLY THE LIVE SESSION STAMPS (Aster 8aff1137): a callback still firing
        // from a replaced session must not refresh the new session's display.
        if (!isTicker && gen === this._peerGen && isLiveArrival(envelope?.ts, seatedAt)) useChatStore.getState().noteArrival(getTopicId(descriptor));
        // Send confirmation: our own envelope arriving counts as delivered
        // ONLY while the session has peers. On a zero-peer island the local
        // node roots the topic itself and echoes the publish straight back —
        // an echo that proves nothing about the network (see pendingSends in
        // the store). With peers, the echo passed through a real root.
        if (useChatStore.getState().pendingSends[envelope.msgId]) {
          if (this._meshLinks() > 0) useChatStore.getState().confirmSend(envelope.msgId);
        }
        if (envelope.deleted) {
          // A retracted ad must disappear from DISCOVER live on every
          // client, not linger until the ticker's hold time expires.
          if (isTicker) {
            useChatStore.getState().removeAdvertisement(envelope.msgId);
          } else {
            useChatStore.getState().killMessage(getTopicId(descriptor), envelope.msgId);
          }
          return;
        }

        const payload = envelope.message;
        const senderId = envelope.signerPubkey;

        let processedPayload = payload;
        
        // Check if this topic has a privateKey for symmetric decryption
        const topic = useChatStore.getState().subscribedTopics.find(t => getTopicId(t) === getTopicId(descriptor));
        if (topic && topic.privateKey && payload && payload.ciphertext) {
          const decrypted = CryptoService.decryptSymmetric(payload.ciphertext, topic.privateKey);
          if (decrypted) {
            processedPayload = {
              ...payload,
              isEncrypted: true,
              decryptedText: decrypted
            };
          } else {
            return; // Hide ciphertext if decryption fails
          }
        }

        // Ticker delivery. Carry the envelope's msgId + signer with the ad:
        // retraction needs the msgId to kill and the signer to know whose
        // key may kill it — the payload alone has neither.
        if (isTicker) {
          if (processedPayload && processedPayload.type === 'topic.ad') {
            useChatStore.getState().addAdvertisement({ ...processedPayload, msgId: envelope.msgId, signer: senderId });
          }
          return;
        }

        // 'encrypted-reply' was the payload of the removed Private Reply feature.
        // Its key was derived from the recipient's PUBLIC Author ID, so it was never
        // private. An old client may still send one. Render nothing.
        if (processedPayload && processedPayload.kind === 'encrypted-reply') {
          return;
        }

        // Moderated raw submission delivery
        const isRaw = descriptor.name.endsWith(':raw');
        if (isRaw) {
          // Add to moderation queue of the output channel
          const outputName = descriptor.name.replace(':raw', '');
          const outputTopic = useChatStore.getState().subscribedTopics.find(t => t.name === outputName);
          if (outputTopic) {
            const outputStoreId = getTopicId(outputTopic);
            useChatStore.getState().addToModerationQueue(outputStoreId, {
              ...envelope,
              message: processedPayload
            });
          }
          return;
        }

        // Normal delivery. Kick off (cached) resolution of the sender's signed
        // author-class so the HUMAN/AGENT badge paints — independent of whether
        // the body happens to carry an authorClass string.
        this.resolveAuthorClass(senderId);
        useChatStore.getState().addEnvelope(getTopicId(descriptor), {
          ...envelope,
          message: processedPayload
        });
      }, { since: 'all' });

      // The session may have been replaced while sub() was resolving. A handle
      // belonging to a dead peer must be STOPPED, never recorded: recording it
      // reinstates the exact stale-map failure the generation guard exists to
      // prevent, and can overwrite the live handle for this same topic.
      if (gen !== this._peerGen || attempt.ended) {
        try { sub.stop?.(); } catch { /* already dead */ }
        return;
      }
      attempt.sub = sub;
      this.activeSubscriptions.set(topicId, sub);
      // POSITIVELY seated: a handle exists on the live peer for this topic.
      // Only this line may add to the set. A sub() that threw lands in the
      // catch below and adds nothing, so replay can tell "listening" from
      // "we tried" (Aster, CHANGES-REQUIRED 6af3ed6).
      //
      // Keyed by the STORE key, not by topicId. topicId here is the protocol
      // hex id; pendingSends records getTopicId(descriptor). Adding the hex id
      // made `has(rec.topicId)` false for every record, so v0.47.3 held EVERY
      // replay forever — the gate meant to protect recovery disabled it
      // instead. One canonical id on both sides, and it must be the one the
      // pending record already carries (Aster, CHANGES-REQUIRED 14e949b).
      this._seatedTopicIds.add(getTopicId(descriptor));
      this._topicKeyByHex.set(topicId, getTopicId(descriptor));

      const isSpecial = isTicker || descriptor.name.endsWith(':raw') || descriptor.name.startsWith('axona:metric:');
      
      // METRICS ARE ASKED FOR ONCE (0.130.0; David 2026-12-30: "Chat should stop
      // requesting metrics after it first starts."). Through 0.129.0 every open
      // channel held a metrics subscription for as long as it was open, and each
      // one is a lease its root keeps publishing counts for. Now: one request
      // per channel per app start. The first reading is kept and the
      // subscription is stopped; with no reading it is stopped when the wait
      // runs out. A re-subscribe or a replaced peer does not ask again.
      if (!isSpecial && !this._metricsAsked.has(topicId)) {
        this._metricsAsked.add(topicId);
        try {
          const hexId = await this.getTopicHexId(descriptor);
          const metricsDescriptor = metricTopic(hexId);
          let done = false, handle = null, timer = null;
          const finish = () => {
            done = true;
            if (timer) { clearTimeout(timer); timer = null; }
            if (handle) {
              try { handle.stop?.(); } catch { /* already dead */ }
              if (this.activeSubscriptions.get('metrics-' + topicId) === handle) this.activeSubscriptions.delete('metrics-' + topicId);
            }
          };
          const metricsSub = await peer.sub(metricsDescriptor, (env) => {
            if (done) return;                              // one reading; a late one changes nothing
            try {
              const m = typeof env.message === 'string' ? JSON.parse(env.message) : env.message;
              if (m) {
                const storeId = getTopicId(descriptor);
                // The subscriber count the network publishes is NOT kept
                // (David 2026-12-28: "A user should not know about peers in
                // a subscribed topic. This is a security issue.").
                useChatStore.getState().updateTopicMetrics(storeId, {
                  current_count: m.current_count,
                  bytes: m.bytes
                });
                finish();
              }
            } catch (err) {
              console.error('Failed to parse metrics:', err);
            }
          }, { since: 'all' });
          handle = metricsSub;
          // Ended while the metrics sub was in flight: it must not outlive its channel.
          if (gen !== this._peerGen || attempt.ended || done) {
            try { metricsSub.stop?.(); } catch { /* already dead */ }
            return;
          }
          this._stopMetrics(topicId);                    // never overwrite a live handle (Aster 920e8d94 #1)
          this.activeSubscriptions.set('metrics-' + topicId, metricsSub);
          timer = setTimeout(finish, this.METRICS_ONCE_WAIT_MS);
          if (timer && typeof timer.unref === 'function') timer.unref();
        } catch (err) {
          console.error('Failed to subscribe to metrics for ' + descriptor.name, err);
        }
      }
    } catch (e) {
      console.error(`Failed to subscribe to ${descriptor.name}:`, e);
    }
  }

  async publish(descriptor, text, options = {}) {
    // Reject removed private intent, even when empty or inherited; never
    // silently turn a caller's private reply into a public message.
    if (['encryptToRecipient', 'privateTopic', 'privateKey'].some(key => key in Object(options))) {
      throw new Error('Private Reply is unavailable. No message was sent.');
    }
    if (!this.peer) throw new Error('Peer not connected.');

    const store = useChatStore.getState();
    const handle = store.currentHandle;
    const declaration = store.currentDeclaration;

    if (!handle) throw new Error('No active handle selected.');

    // Load active author identity
    const activeAuthor = await this.getActiveAuthor();

    let targetDescriptor = descriptor;
    let payload;

    // Check if this is a symmetrically encrypted channel
    if (descriptor.privateKey) {
      const encryptedText = CryptoService.encryptSymmetric(text, descriptor.privateKey);
      payload = {
        kind: 'encrypted-channel',
        handle: handle.name,
        authorClass: declaration,
        ciphertext: encryptedText,
        replyTo: options.replyTo || undefined
      };
    } else {
      payload = makeMessage(text, {
        handle: handle.name,
        authorClass: declaration,
        replyTo: options.replyTo || undefined
      });
    }

    // 2. Moderation Funnel Routing
    const isOwner = descriptor.owner === handle.authorId;
    if (descriptor.mode === 'moderated' && !isOwner) {
      // Route reply to the open raw companion channel instead
      targetDescriptor = {
        region: descriptor.region,
        name: descriptor.name + ':raw',
        write: 'open'
      };
    }

    // Publish on the protocol peer
    const msgId = await this.peer.pub(targetDescriptor, payload, { signWith: activeAuthor });

    // Record as pending until the envelope echoes back with peers>0. Store the
    // EXACT payload object and the signing handle's authorRef: a replay must
    // re-publish the same bytes under the same author, or it mints a different
    // msgId and stops being idempotent.
    const meshPeers = this._meshLinks();
    useChatStore.getState().markPendingSend(msgId, {
      topicId: getTopicId(targetDescriptor),
      descriptor: targetDescriptor,
      payload,
      authorRef: handle.authorRef,
      at: Date.now(),
      island: meshPeers === 0
    });
    return msgId;
  }

  // Re-publish every unconfirmed send on the (fresh) peer. Called after a
  // session recovery: anything published while the old session sat on a
  // zero-peer island exists nowhere but the dead node's memory. Safe to call
  // repeatedly — payloads carry no timestamps, so the content-addressed msgId
  // is identical on every attempt; a message that DID land is deduped at the
  // root and simply confirms on its echo.
  //
  // WHICH NODE, AND IS IT ATTACHED (Aster, BLOCK 8190912f). A replay belongs to
  // the node it started on. It captures that peer, the client's peer
  // generation and the session's signal ONCE, and re-reads all three after
  // every await and immediately before every publish. It never reads
  // `this.peer` again: the watchdog or the environment monitor can replace the
  // node while createAuthorIdentity() is awaited, and a replay that read
  // `this.peer` afterwards published on the NEW node, on a topic that node had
  // not seated. An overtaken replay stops and publishes nothing more.
  //
  // And a local sub handle is not attachment. `_seatedTopicIds` says this
  // client's callback is registered. `peer.isSeated(topic)` says the node is
  // SERVED on the topic now (it roots it, or its upstream committed the
  // subscription). The echo that clears a pending send needs both, so a record
  // is published only when both hold at that moment. Otherwise it stays
  // pending and is counted `held`; the caller tries again.
  //
  // Returns { replayed, held, aborted }.
  async replayPendingSends({ signal } = {}) {
    const out = { replayed: 0, held: 0, aborted: false };
    const peer = this.peer, gen = this._peerGen;
    if (!peer) return out;
    const current = () => this.peer === peer && this._peerGen === gen && !signal?.aborted;
    const stillPending = (msgId) => !!useChatStore.getState().pendingSends[msgId];
    const hold = (msgId, why) => { out.held++; console.warn(`[axona-chat] replay HELD for ${msgId.slice(0, 10)}… — ${why}`); };
    for (const [msgId, rec] of Object.entries(useChatStore.getState().pendingSends)) {
      if (!current()) { out.aborted = true; break; }
      if (!stillPending(msgId)) continue;                     // confirmed by its echo while this loop ran
      // Replay ONLY onto a topic this session positively seated. whenSeated()
      // resolving is not that guarantee: subscribeTo catches its own sub()
      // rejection, so a topic whose subscription failed still lets the batch
      // resolve. Publishing there reproduces the missed-echo bug through the
      // error path instead of the race — delivered, and marked NOT DELIVERED
      // forever, because nothing is listening for the echo that clears it.
      // Leaving the record pending is correct: content-addressed msgIds make
      // a later replay idempotent (Aster, CHANGES-REQUIRED 6af3ed6).
      if (!this._seatedTopicIds.has(rec.topicId)) { hold(msgId, 'its topic is not seated on this session'); continue; }
      try {
        const author = await createAuthorIdentity({ persistAs: rec.authorRef });
        if (!current()) { out.aborted = true; break; }
        let attached = false;
        try { attached = typeof peer.isSeated === 'function' && (await peer.isSeated(rec.descriptor)) === true; } catch { attached = false; }
        // Everything is re-read HERE, after the last await and before the
        // publish: the node, the generation, the signal, the record, the
        // local handle, and the node's own answer.
        if (!current()) { out.aborted = true; break; }
        if (!stillPending(msgId)) continue;
        if (!this._seatedTopicIds.has(rec.topicId)) { hold(msgId, 'its topic is no longer seated on this session'); continue; }
        if (!attached) { hold(msgId, 'this node is not yet attached to its topic'); continue; }
        await peer.pub(rec.descriptor, rec.payload, { signWith: author });   // the CAPTURED node, never this.peer
        out.replayed++;
        console.info(`[axona-chat] replayed pending send ${msgId.slice(0, 10)}…`);
      } catch (err) {
        out.held++;
        console.warn(`[axona-chat] replay failed for ${msgId.slice(0, 10)}…: ${err.message}`);
      }
    }
    return out;
  }

  async forwardMessage(outputTopicDescriptor, originalEnvelope) {
    if (!this.peer) return;
    const activeAuthor = await this.getActiveAuthor();
    
    // Republish approved content under the owner key on the output channel
    const originalPayload = originalEnvelope.message;
    const payload = {
      ...originalPayload,
      forwardedFrom: originalEnvelope.signerPubkey,
      forwardedAt: Date.now()
    };

    await this.peer.pub(outputTopicDescriptor, payload, { signWith: activeAuthor });
  }

  async deleteOwnMessage(topicDescriptor, msgId) {
    if (!this.peer) return;
    const activeAuthor = await this.getActiveAuthor();
    await this.peer.kill(topicDescriptor, msgId, { signWith: activeAuthor });
  }

  async advertiseTopic(targetDescriptor, blurb) {
    if (!this.peer) return;
    const activeAuthor = await this.getActiveAuthor();
    const targetId = await this.getTopicHexId(targetDescriptor);

    // Prevent recursive self-ads
    const tickerId = await this.getTopicHexId(this.tickerTopic);
    if (targetId === tickerId) {
      alert("Cannot advertise the ticker topic itself!");
      return;
    }

    // The FULL descriptor identity must travel with the ad: {region, owner,
    // name, write} all fold into the topic id, so an ad without owner/write
    // would send joiners of an owned channel to a different (empty) topic.
    const payload = {
      type: 'topic.ad',
      name: targetDescriptor.name,
      blurb,
      topicId: targetId,
      network: 'production',
      region: targetDescriptor.region || 'eagle',
      mode: targetDescriptor.mode || 'open',
      owner: targetDescriptor.owner || null,
      write: targetDescriptor.write || (targetDescriptor.owner ? 'owner' : 'open'),
      postedAt: Date.now()
    };

    await this.peer.pub(this.tickerTopic, payload, { signWith: activeAuthor });
  }

  /** Retract an advertisement the ACTIVE persona published: owner-signed kill
   *  on the ticker topic. Other clients drop the ad via the deletion marker. */
  async retractAdvertisement(ad) {
    if (!this.peer || !ad?.msgId) throw new Error('ad has no msgId (received before v0.13.0 — it will age out on its own)');
    const activeAuthor = await this.getActiveAuthor();
    if (!activeAuthor || activeAuthor.authorId !== ad.signer) {
      throw new Error('only the persona that published an ad can retract it');
    }
    await this.peer.kill(this.tickerTopic, ad.msgId, { signWith: activeAuthor });
    useChatStore.getState().removeAdvertisement(ad.msgId);   // optimistic local removal
  }

  // The network ended a topic (see the delivery callback). The kernel has
  // already stopped the subscription, so the handle and its seating go. A
  // channel is then left ENDED until the user presses Resubscribe; the next
  // reconcile must not quietly start it again. The background ticker has no
  // place to show a button: it is re-subscribed here, at most once a minute.
  _stopMetrics(topicId) {
    const m = this.activeSubscriptions.get('metrics-' + topicId);
    if (!m) return;
    try { m.stop?.(); } catch { /* already dead */ }
    this.activeSubscriptions.delete('metrics-' + topicId);
  }

  _onTopicEnded(topicId, descriptor, gen, envelope, attempt) {
    if (gen !== this._peerGen) return;                   // a replaced session's callback
    if (attempt) {
      // An EARLIER attempt's callback must not end the subscription that replaced it.
      const live = this.activeSubscriptions.get(topicId);
      if (attempt.sub && live && live !== attempt.sub) return;
      attempt.ended = true;
    }
    this._stopMetrics(topicId);                          // the channel's metrics subscription goes with it
    this.activeSubscriptions.delete(topicId);
    const key = this._topicKeyByHex.get(topicId);
    if (key) this._seatedTopicIds.delete(key);
    this._topicKeyByHex.delete(topicId);
    if (descriptor.name === this.tickerTopic.name || descriptor.name.endsWith(':raw')) {
      const now = Date.now();
      if (now - this._tickerResubAt >= 60_000) { this._tickerResubAt = now; this.subscribeTo(topicId, descriptor); }
      return;
    }
    this._endedTopicIds.add(topicId); this._endedKeys.set(topicId, getTopicId(descriptor));
    useChatStore.getState().markTopicEnded(getTopicId(descriptor), { at: Date.now(), generation: envelope.generation ?? null });
  }

  // The user's Resubscribe. True when a subscription is seated afterwards. On
  // failure the topic is marked ended again, so the notice and its button stay.
  async resubscribe(descriptor) {
    if (!this.peer) return false;
    const topicId = await this.getTopicHexId(descriptor);
    const key = getTopicId(descriptor);
    this._endedTopicIds.delete(topicId); this._endedKeys.delete(topicId);
    if (!this.activeSubscriptions.has(topicId)) await this.subscribeTo(topicId, descriptor);
    const seated = this.activeSubscriptions.has(topicId);
    if (seated) useChatStore.getState().clearTopicEnded(key);
    else { this._endedTopicIds.add(topicId); this._endedKeys.set(topicId, key); useChatStore.getState().markTopicEnded(key, { at: Date.now(), generation: null, failed: true }); }
    return seated;
  }
}

export default new AxonaChatClient();
