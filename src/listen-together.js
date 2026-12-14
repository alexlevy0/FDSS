// "Ensemble": see who is on the site right now and listen in sync with them,
// browser to browser, with no server of ours (the site stays static on
// GitHub Pages).
//
// Transport: WebRTC data channels through trystero (pinned, see
// package.json), loaded on demand so that a failure (old browser, WebRTC
// disabled or blocked, relays unreachable) only leaves the panel saying so:
// the player never depends on it.
//
// Signaling: trystero's default strategy, Nostr. The browsers only use
// public Nostr relays (wss, a handful picked at random from trystero's list,
// with redundancy) to exchange their encrypted connection offers; after
// that everything flows peer to peer. It connected two browsers in ~0.6 s on
// every try from here; it is also the only strategy bundled with trystero
// 0.27 (BitTorrent trackers and MQTT brokers are separate packages and have
// fewer public endpoints left). NAT traversal: trystero's public STUN
// servers only (Google, Cloudflare), no TURN: two peers that cannot reach
// each other directly (strict corporate / mobile NATs) simply do not see
// each other, and the panel says "aucun pair joignable".
//
// Identity: identity 'none', a throwaway key pair per page load: nothing is
// stored by trystero (no IndexedDB), and two tabs are two listeners. The
// display name is ours, a random French pseudo kept in localStorage and
// editable.
//
// Presence: everyone joins one room for the whole site and broadcasts
// { name, set, playing, position, group, mode } on change and every 2.5 s;
// a peer not heard for 10 s (or whose channel closes, or whose page is
// closed: we leave the room on pagehide) leaves the list. The room is a
// full mesh capped at MAX_USERS direct connections per browser (trystero's
// maxUsers): a crowd costs each browser a bounded number of connections.
// Privacy: being in the room shows your pseudo and what you play to the
// other visitors, and WebRTC shows them (and the relays) your IP address;
// the panel says so, a one-time notice too, and "Visible" leaves the room.
//
// Groups: "Rejoindre" puts you in that person's group (created on the fly
// if they had none). Control is shared: any member's play / pause / seek /
// set change becomes the group state (last writer wins, sync-core.js), every
// member's player follows it. Membership is what this browser verified
// itself, never what a presence claims: the person I joined (their state
// answered my "Rejoindre"), whoever joined me, and the members those vouch
// for in their state messages. "Quitter le groupe" also ignores those
// members' "Rejoindre" for a while, so leaving sticks. Only the site's sets
// can be shared (a production playlist or a live input is local): joining
// leaves those modes, entering one leaves the group.
//
// Sync: per-peer clock offsets (NTP-style pings over the data channel), the
// group state's time anchor converted to the local clock, then every second
// the element's position is compared with where the group is: a hard seek
// beyond 0.5 s (aimed ahead by the measured seek latency), otherwise a
// gentle playbackRate nudge (0.5 to 2 %, pitch not preserved: a resample is
// cleaner on music than a time-stretch, and inaudible at that size) until
// the gap is under ~10-25 ms. The output latency of each device is
// compensated, so what is heard lines up rather than what is decoded.
//
// Every incoming message is untrusted: size-capped, rate-limited per peer,
// validated field by field (sync-core.parseMessage), names only ever
// rendered as text.

import {
  PROTOCOL_VERSION, MAX_MESSAGE_BYTES,
  parseMessage, sanitizeName, randomName, randomId, isId,
  createRateLimiter, clockSample, addClockSample, estimateOffset, toLocalTime,
  isNewer, sameVersion, acceptableVersion, nextVersion, targetPosition, reanchor,
  plausibleAnchor, pickRefresher, MEMBERS_MAX,
  decideCorrection, updateSeekLatency, SEEK_LATENCY_DEFAULT,
  expiredPeers, isStale, presencePosition, stalestPeer, peerTag
} from './sync-core'

const APP_ID = 'fdss-fievresdusamedisoir-v1'
const ROOM_ID = 'presence'
const NAME_KEY = 'fdss.together.name'
const HIDDEN_KEY = 'fdss.together.hidden'
const HEARTBEAT_MS = 2500
const PING_EVERY_MS = 3000
const REFRESH_EVERY_MS = 5000
const JOIN_TIMEOUT_MS = 8000
const RELAY_TIMEOUT_MS = 20000
const RETRY_MS = 30000
// direct connections per browser (self included): trystero refuses more
const MAX_USERS = 32
// presence entries kept (a backstop: presence only comes over direct
// connections); when full, the stalest is forgotten
const MAX_PEERS = 64
// verified members remembered for one group
const KNOWN_MEMBERS_MAX = 64
// a group left alone this long (everybody else gone) dissolves
const GROUP_ALONE_MS = 20000
// after "Quitter le groupe", those members' "Rejoindre" is ignored this long
const REFUSE_MS = 10 * 60000
// a held seek key / a scrub sends one state, this long after the last move
const SEEK_COALESCE_MS = 200
// after a local seek / set change / play, the state is anchored again once
// the player really plays (or given up after this long)
const REANCHOR_MAX_MS = 8000

// monotonic, in ms since the epoch (roughly: only offsets between two
// browsers' clocks matter, and those are measured)
const timeOrigin = performance.timeOrigin || (Date.now() - performance.now())
const now = () => timeOrigin + performance.now()

function readStorage (key) {
  try { return window.localStorage.getItem(key) } catch (e) { return null }
}

function writeStorage (key, value) {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch (e) {}
}

function webrtcSupported () {
  return typeof window.RTCPeerConnection === 'function' &&
    window.isSecureContext !== false &&
    !!(window.crypto && window.crypto.subtle) &&
    typeof window.WebSocket === 'function'
}

export default function createListenTogether ({ audio, tracks, controls, live, playlist, onJoin }) {
  const el = audio.element
  const trackCount = tracks.length
  const listeners = new Set()

  let name = sanitizeName(readStorage(NAME_KEY) || '')
  if (!name) {
    name = randomName()
    writeStorage(NAME_KEY, name)
  }
  let visible = readStorage(HIDDEN_KEY) !== '1'
  const available = webrtcSupported()

  // ---- connection ----

  let room = null
  let sendRaw = null
  let selfId = null
  let relaySockets = null
  let connectEpoch = 0
  let connectedAt = 0
  let lastConnectFailAt = 0
  let lastFullAt = 0
  let failed = false // the library could not load / start
  let retryTimer = null
  const connected = new Set() // peer ids with an open channel

  // ---- peers / clocks ----

  const peers = new Map() // id -> { name, mode, track, playing, pos, group, lastSeen, receivedAt }
  const clocks = new Map() // id -> samples
  const pings = new Map() // ping id -> { peerId, t0 }
  let pingSeq = 1
  const limiter = createRateLimiter({ rate: 15, burst: 40 })
  // group states (each may seek or load a set) and set changes, per peer
  const stateLimiter = createRateLimiter({ rate: 2, burst: 10 })
  const trackLimiter = createRateLimiter({ rate: 0.5, burst: 3 })

  // ---- group ----

  let group = null
  let groupState = null // { track, playing, pos, at (local clock), ver, author }
  let pendingJoin = null // { peerId, until }: our "Rejoindre", awaiting their state
  const members = new Set() // verified members of my group (see the header)
  const knownMembers = new Set() // everyone verified in this group, re-admitted when back
  const refused = new Map() // peer id -> until: members I left, their "Rejoindre" ignored
  let aloneSince = 0
  let seekSendTimer = null // the window in which further seeks are coalesced
  let seekDirty = false // a coalesced seek state waits for the end of it
  let reanchorPending = null // { ver, until }: my state, to anchor once playing

  // ---- playback correction ----

  let seekLatency = SEEK_LATENCY_DEFAULT
  let lastSeekAt = -Infinity
  let residualPending = false
  let checkTimer = null
  let waitingGesture = false
  const pitchProps = ['preservesPitch', 'webkitPreservesPitch', 'mozPreservesPitch']
    .filter((p) => p in el)

  function emit () {
    listeners.forEach((fn) => { try { fn() } catch (e) {} })
  }

  function mode () {
    if (live && live.isActive()) return 'live'
    if (playlist && playlist.isActive()) return 'production'
    return 'site'
  }

  // ---- sending ----

  function send (msg, target) {
    if (!sendRaw) return
    sendRaw(Object.assign({ v: PROTOCOL_VERSION }, msg), target)
  }

  function presence () {
    const m = mode()
    const site = m === 'site'
    return {
      k: 'p',
      name,
      mode: m,
      track: site ? controls.getCurrentTrack() : -1,
      playing: site ? !el.paused : m === 'live' ? true : !!playlist.wantsPlay(),
      pos: site ? (el.currentTime || 0) : 0,
      group
    }
  }

  let presenceTimer = null
  function sendPresence (target) {
    if (!target) {
      clearTimeout(presenceTimer)
      presenceTimer = null
    }
    send(presence(), target)
  }
  // coalesces bursts of changes (a seek fires several events)
  function schedulePresence () {
    if (presenceTimer || !room) return
    presenceTimer = setTimeout(() => {
      presenceTimer = null
      sendPresence()
    }, 200)
  }

  function sendState (target) {
    // a joiner's provisional state (no author) is never passed on
    if (!groupState || !group || !groupState.author) return
    const s = reanchor(groupState, now())
    send({
      k: 's',
      group,
      track: s.track,
      playing: s.playing,
      pos: s.pos,
      at: s.at,
      ver: s.ver,
      author: s.author,
      // vouches for them: the others accept their states too
      members: groupMembers().slice(0, MEMBERS_MAX)
    }, target)
  }

  function cancelSeekSend () {
    clearTimeout(seekSendTimer)
    seekSendTimer = null
    seekDirty = false
  }

  // A seek goes out at once; the ones that follow within SEEK_COALESCE_MS
  // of each other (a held arrow key: one per repeat) become one state,
  // sent when they stop: the receivers' rate limit never drops the last.
  function sendSeek () {
    const first = seekSendTimer === null
    clearTimeout(seekSendTimer)
    seekSendTimer = setTimeout(() => {
      seekSendTimer = null
      if (seekDirty) {
        seekDirty = false
        sendState()
      }
    }, SEEK_COALESCE_MS)
    if (first) sendState()
    else seekDirty = true
  }

  function ping (peerId) {
    const id = pingSeq++
    if (pingSeq > 1e9) pingSeq = 1
    const t0 = now()
    pings.set(id, { peerId, t0 })
    send({ k: 'q', id, t0 }, peerId)
  }

  function pingBurst (peerId) {
    for (let i = 0; i < 5; i++) {
      setTimeout(() => { if (connected.has(peerId)) ping(peerId) }, i * 150)
    }
  }

  // ---- connect / disconnect ----

  async function connect () {
    if (room || !visible || !available) return
    const epoch = ++connectEpoch
    failed = false
    connectedAt = now()
    emit()
    let mod
    try {
      mod = await import('trystero')
    } catch (e) {
      if (epoch === connectEpoch) fail()
      return
    }
    // went invisible (or reconnected) while the library was loading
    if (epoch !== connectEpoch || !visible) return
    try {
      const r = mod.joinRoom({
        appId: APP_ID,
        identity: 'none',
        maxUsers: MAX_USERS,
        // a ceiling for anything trystero itself accepts; our own
        // messages are capped much lower below
        maxReceiveBytes: 65536
      }, ROOM_ID)
      const action = r.makeAction('fdss')
      action.onReceive(({ byteLength }) => byteLength <= MAX_MESSAGE_BYTES)
      action.onMessage((data, ctx) => onMessage(data, ctx && ctx.peerId))
      sendRaw = (msg, target) => {
        try {
          const p = action.send(msg, target ? { target } : undefined)
          if (p && p.catch) p.catch(() => {})
        } catch (e) {}
      }
      r.onPeerJoin(({ peerId }) => onPeerJoin(peerId))
      r.onPeerLeave(({ peerId }) => onPeerLeave(peerId))
      r.onError((err) => {
        if (err && (err.code === 'peer-connect-failed' || err.code === 'handshake-failed')) {
          lastConnectFailAt = now()
          emit()
        } else if (err && err.code === 'room-full') {
          lastFullAt = now()
          emit()
        }
      })
      r.getSelf().then((self) => {
        if (room !== r) return
        selfId = self && isId(self.peerId) ? self.peerId : null
        emit()
      }, () => {})
      room = r
      relaySockets = typeof mod.getRelaySockets === 'function' ? mod.getRelaySockets : null
      startTimers()
    } catch (e) {
      room = null
      sendRaw = null
      fail()
      return
    }
    emit()
  }

  // could not load or start (offline, a blocker, a hiccup after a deploy):
  // try again later, or as soon as the network is back
  function fail () {
    failed = true
    clearTimeout(retryTimer)
    retryTimer = setTimeout(retry, RETRY_MS)
    emit()
  }

  function retry () {
    clearTimeout(retryTimer)
    retryTimer = null
    if (failed && visible && !room) connect()
  }
  window.addEventListener('online', retry)

  function disconnect () {
    connectEpoch++
    clearTimeout(retryTimer)
    retryTimer = null
    failed = false
    stopTimers()
    const r = room
    room = null
    sendRaw = null
    selfId = null
    connected.clear()
    peers.clear()
    clocks.clear()
    pings.clear()
    if (r) {
      try {
        const p = r.leave()
        if (p && p.catch) p.catch(() => {})
      } catch (e) {}
    }
    emit()
  }

  // ---- peers ----

  function onPeerJoin (peerId) {
    if (!isId(peerId)) return
    connected.add(peerId)
    sendPresence(peerId)
    pingBurst(peerId)
    emit()
  }

  function onPeerLeave (peerId) {
    connected.delete(peerId)
    dropPeer(peerId)
  }

  function dropPeer (peerId) {
    const p = peers.get(peerId)
    peers.delete(peerId)
    clocks.delete(peerId)
    members.delete(peerId)
    limiter.forget(peerId)
    stateLimiter.forget(peerId)
    trackLimiter.forget(peerId)
    if (pendingJoin && pendingJoin.peerId === peerId) {
      pendingJoin = null
      if (!groupMembers().length) {
        setGroup(null)
        controls.showMessage(`${p ? p.name : 'Cette personne'} est partie avant la synchro`)
      }
    }
    emit()
  }

  // verified members still saying (in their presence) they are in it
  function groupMembers () {
    if (!group) return []
    const out = []
    members.forEach((id) => {
      const p = peers.get(id)
      if (p && p.group === group) out.push(id)
    })
    return out
  }

  function addMember (id) {
    if (!isId(id) || id === selfId) return
    if (!knownMembers.has(id) && knownMembers.size >= KNOWN_MEMBERS_MAX) return
    knownMembers.add(id)
    members.add(id)
  }

  // ---- incoming ----

  function onMessage (data, from) {
    if (!room || !isId(from)) return
    const t = now()
    if (!limiter.allow(from, t)) return
    const msg = parseMessage(data, { trackCount })
    if (!msg) return
    switch (msg.k) {
      case 'p': return onPresence(msg, from, t)
      case 's': return onState(msg, from, t)
      case 'j': return onJoined(msg, from)
      case 'q': return send({ k: 'r', id: msg.id, t0: msg.t0, t1: now() }, from)
      case 'r': return onPong(msg, from, t)
    }
  }

  function onPresence (msg, from, t) {
    const known = peers.get(from)
    if (!known && peers.size >= MAX_PEERS) {
      // full: forget the one heard from longest ago (never my group)
      const victim = stalestPeer(peers, (id) => members.has(id))
      if (!victim) return
      dropPeer(victim)
    }
    const before = known ? known.group : null
    peers.set(from, {
      name: msg.name,
      mode: msg.mode,
      track: msg.track,
      playing: msg.playing,
      pos: msg.pos,
      group: msg.group,
      lastSeen: t,
      receivedAt: t
    })
    if (group && msg.group === group) {
      // a member back (reconnected) is one again
      if (knownMembers.has(from)) members.add(from)
      // a member came into (or back to) my group: sync their clock now,
      // and send the state (they may have missed changes; extra copies are
      // harmless, last writer wins), to everyone: its member list vouches
      // for them to the others
      if (members.has(from) && before !== group) {
        pingBurst(from)
        sendState()
      }
    } else if (members.has(from)) {
      // left my group (joined another, production / live mode)
      members.delete(from)
    }
    emit()
  }

  function onPong (msg, from, t) {
    const p = pings.get(msg.id)
    if (!p || p.peerId !== from || p.t0 !== msg.t0) return
    pings.delete(msg.id)
    const sample = clockSample(msg.t0, msg.t1, t)
    if (sample) clocks.set(from, addClockSample(clocks.get(from) || [], sample))
  }

  // someone clicked "Rejoindre" on me
  function onJoined (msg, from) {
    const until = refused.get(from)
    if (until && until <= now()) refused.delete(from)
    if (mode() !== 'site' || !selfId || refused.has(from)) {
      // cannot be joined from production / live, or I left this person:
      // my presence (no group, or another) says so
      sendPresence(from)
      return
    }
    const p = peers.get(from)
    const who = p ? p.name : 'Quelqu\'un'
    // we clicked "Rejoindre" on each other at the same time: the smaller id
    // hosts (in the other's group id, with its own playback), the other
    // waits for that state
    const mutual = !!pendingJoin && pendingJoin.peerId === from
    if (mutual && selfId > from) return
    if (!group || mutual) {
      pendingJoin = null
      setGroup(msg.group)
      groupState = {
        track: controls.getCurrentTrack(),
        playing: !el.paused,
        pos: heardPosition(!el.paused),
        at: now(),
        ver: 1,
        author: selfId
      }
      startCheck()
    }
    // already grouped: the joiner gets this group's state (and switches to
    // it if they aimed at an older group id). Broadcast: the members learn
    // (from the member list) that the joiner is one of them
    addMember(from)
    sendState()
    controls.showMessage(`${who} a rejoint ton groupe`)
    emit()
  }

  function onState (msg, from, t) {
    const fromTarget = !!pendingJoin && pendingJoin.peerId === from
    // only a verified member of my group may drive it (or the person I
    // am joining, whose answer this is)
    if (!fromTarget && (!group || msg.group !== group || !members.has(from))) return
    if (mode() !== 'site') return
    if (!stateLimiter.allow(from, t)) return
    // a state is the sender's own, or a relay of a member's (the refresh
    // after its author left, a joiner's catch-up); a joiner takes the word
    // of the person it joined
    if (!fromTarget && msg.author !== from && msg.author !== selfId && !knownMembers.has(msg.author)) return
    // versions only move ahead by small steps (nobody can freeze the group)
    if (!acceptableVersion(msg, groupState, fromTarget)) return
    const at = toLocalTime(msg.at, estimateOffset(clocks.get(from), t), t)
    if (!plausibleAnchor(at, t)) return
    const incoming = {
      track: msg.track,
      playing: msg.playing,
      pos: msg.pos,
      at,
      ver: msg.ver,
      author: msg.author
    }
    const newer = isNewer(incoming, groupState)
    if (newer && groupState && incoming.track !== groupState.track && !trackLimiter.allow(from, t)) return
    if (fromTarget) {
      const p = peers.get(from)
      pendingJoin = null
      if (group !== msg.group) setGroup(msg.group)
      addMember(from)
      controls.showMessage(`Synchronisé avec ${p ? p.name : 'le groupe'}`)
    }
    // the members the sender vouches for
    msg.members.forEach(addMember)
    if (newer) {
      groupState = incoming
      // a local change still waiting to go out lost to this one
      cancelSeekSend()
      reanchorPending = null
      applyState()
      emit()
    } else if (sameVersion(incoming, groupState) && !reanchorPending) {
      // periodic refresh: same state, fresher anchor (not while my own
      // change waits for its real anchor)
      groupState = incoming
    }
  }

  // ---- group membership ----

  function setGroup (g) {
    if (group === g) return
    group = g
    members.clear()
    knownMembers.clear()
    aloneSince = 0
    cancelSeekSend()
    reanchorPending = null
    if (!g) {
      groupState = null
      pendingJoin = null
      stopCheck()
      setRate(1)
    }
    // right away (not debounced): a state message may follow, and the
    // receivers check membership against this presence
    if (room) sendPresence()
    emit()
  }

  function join (peerId) {
    const p = peers.get(peerId)
    if (!p || !room || !selfId) return { ok: false, message: 'Pas encore connecté' }
    if (p.mode !== 'site') {
      return { ok: false, message: `${p.name} écoute ${p.mode === 'live' ? 'une entrée live' : 'sa playlist de production'} : rien à partager` }
    }
    // joining someone again is my choice: their "Rejoindre" counts again
    refused.delete(peerId)
    if (group && p.group === group) {
      if (members.has(peerId)) return { ok: true }
      // in my group by their presence, not verified yet: just the
      // handshake (their answer makes them a member), my state stays
      pendingJoin = { peerId, until: now() + JOIN_TIMEOUT_MS }
      send({ k: 'j', group }, peerId)
      pingBurst(peerId)
      return { ok: true }
    }
    // only the site's sets can be shared (stop() also cancels a live start
    // still waiting on its permission prompt)
    if (live) live.stop()
    if (playlist && playlist.isActive()) playlist.leave()
    const g = p.group || randomId(12)
    // follow what their presence says until their state arrives
    groupState = {
      track: p.track >= 0 ? p.track : controls.getCurrentTrack(),
      playing: p.playing,
      pos: presencePosition(p, now()),
      at: now(),
      ver: 0,
      author: ''
    }
    pendingJoin = { peerId, until: now() + JOIN_TIMEOUT_MS }
    setGroup(g) // sends the presence first: the others check membership with it
    send({ k: 'j', group: g }, peerId)
    pingBurst(peerId)
    // inside the click: this is the gesture that unlocks the sound
    applyState(true)
    startCheck()
    if (typeof onJoin === 'function') {
      try { onJoin() } catch (e) {}
    }
    return { ok: true }
  }

  // "Quitter le groupe": those members cannot pull me back in for a while
  function leaveGroup () {
    const until = now() + REFUSE_MS
    knownMembers.forEach((id) => refused.set(id, until))
    setGroup(null)
  }

  // local play / pause / seek / set change from the player (audio-controls),
  // or a play / pause from elsewhere (OS media keys, the scene click)
  function onUserAction (type) {
    if (!group || !selfId || mode() !== 'site') return
    const playing = type === 'pause'
      ? false
      : type === 'seek'
        ? (groupState ? groupState.playing : !el.paused)
        : true
    // a burst of seeks (held arrow key): one version until it is sent
    const coalesce = type === 'seek' && seekDirty &&
      !!groupState && groupState.author === selfId
    groupState = {
      track: controls.getCurrentTrack(),
      playing,
      pos: heardPosition(playing),
      at: now(),
      ver: coalesce ? groupState.ver : nextVersion(groupState),
      author: selfId
    }
    pendingJoin = null
    setRate(1)
    lastSeekAt = -Infinity
    residualPending = false
    // The player is still seeking / loading: the timeline is anchored
    // again (same version) once it really plays, so the one who acted is
    // not left behind its own change. The others get the change now (and
    // start loading at once), then that anchor.
    reanchorPending = playing ? { ver: groupState.ver, until: now() + REANCHOR_MAX_MS } : null
    if (type === 'seek') {
      sendSeek()
    } else {
      cancelSeekSend()
      sendState()
    }
    startCheck()
    schedulePresence()
    emit()
  }

  // my own playing change, now that the player plays: anchor it there
  function maybeReanchor () {
    const r = reanchorPending
    if (!r) return
    const s = groupState
    if (!group || !s || !s.playing || s.author !== selfId || s.ver !== r.ver) {
      reanchorPending = null
      return
    }
    if (el.paused || el.seeking || el.readyState < 3) {
      if (now() > r.until) reanchorPending = null
      return
    }
    reanchorPending = null
    // right after a set starts, position 0 is not heard yet (output
    // latency): anchor 0 at the moment it will be
    const heard = (el.currentTime || 0) - outputLatency()
    const t = now()
    groupState = Object.assign({}, s, heard >= 0 ? { pos: heard, at: t } : { pos: 0, at: t - heard * 1000 })
    // a coalesced seek still waiting carries it
    if (!seekDirty) sendState()
  }
  // 'playing': started (again) after loading; 'seeked': a seek inside
  // buffered data, playback goes straight on ('canplay' would be too early:
  // the element is not moving yet)
  ;['playing', 'seeked'].forEach((type) => el.addEventListener(type, maybeReanchor))

  // A play or pause that did not go through the player's controls (OS
  // media keys, a headset unplugged, the site's "click to start" on the
  // scene) is the listener's too: the group follows, rather than the
  // alignment loop undoing it. Ours match the group state already: the
  // state is set before the element is told, and the paused flag is read
  // when the event arrives, so a play / pause pair counts as what it left.
  function onElementPlayState () {
    const s = groupState
    if (!group || !selfId || !s || !s.author || pendingJoin || mode() !== 'site') return
    // the end of a set (the player chains the next one), a set loading
    if (el.ended || el.readyState < 1 || controls.getCurrentTrack() !== s.track) return
    const playingNow = !el.paused
    if (playingNow !== s.playing) onUserAction(playingNow ? 'play' : 'pause')
  }
  el.addEventListener('play', onElementPlayState)
  el.addEventListener('pause', onElementPlayState)

  // ---- applying the group state to the player ----

  function outputLatency () {
    const c = audio.context
    if (!c) return 0
    const l = (Number(c.outputLatency) || 0) + (Number(c.baseLatency) || 0)
    return Math.min(0.5, Math.max(0, l))
  }

  // The group's timeline is what is heard: a playing element is ahead of
  // its speakers by the output latency. States are stamped with the heard
  // position, and each member aims its element at timeline + its own
  // latency (a paused position has no latency to account for).
  function heardPosition (playing) {
    const t = el.currentTime || 0
    return playing ? Math.max(0, t - outputLatency()) : t
  }

  function duration () {
    const d = el.duration
    return isFinite(d) && d > 0 ? d : 0
  }

  function seekElement (t) {
    const d = duration()
    const to = d ? Math.min(Math.max(0, t), Math.max(0, d - 0.05)) : Math.max(0, t)
    try { el.currentTime = to } catch (e) { return }
    lastSeekAt = now()
  }

  function setRate (r) {
    if (el.playbackRate === r) return
    // a nudge resamples (slight pitch change, clean transients); 1.0 gets
    // the default back
    pitchProps.forEach((p) => { try { el[p] = r === 1 } catch (e) {} })
    try { el.playbackRate = r } catch (e) {}
  }

  function ensurePlaying () {
    if (!el.paused && audio.context && audio.context.state === 'running') return
    audio.play().then((ok) => {
      if (ok || !groupState || !groupState.playing || waitingGesture) return
      // the browser wants a gesture before sound (no interaction yet)
      waitingGesture = true
      controls.showMessage('Clique ou touche l\'écran pour entendre le groupe', 6000)
      const events = ['pointerup', 'keydown', 'touchend']
      const once = () => {
        events.forEach((e) => window.removeEventListener(e, once, true))
        waitingGesture = false
        if (group && groupState) applyState()
      }
      events.forEach((e) => window.addEventListener(e, once, true))
    })
  }

  // fresh: called inside the "Rejoindre" click (a paused group still
  // unlocks the element for later remote plays)
  function applyState (fresh) {
    const s = groupState
    if (!s || mode() !== 'site') return
    const sameTrack = controls.getCurrentTrack() === s.track
    if (!sameTrack) controls.selectTrack(s.track)
    // the seek latency is learnt only from a seek inside a loaded set
    // towards a real state (not a joiner's guess from presence, nor a
    // whole set loading); a state applied without a seek learns nothing
    residualPending = false
    const t = now()
    if (s.playing) {
      const target = targetPosition(s, t) + outputLatency()
      const error = (el.currentTime || 0) - target
      if (Math.abs(error) > 0.5 || el.readyState < 1) {
        const learn = sameTrack && el.readyState >= 1 && !!s.author
        // a set just started (picked, or the previous one ended): its
        // author loads it too and anchors the timeline once it plays, so
        // no aiming ahead here (that would only put this player ahead)
        const aim = sameTrack || target > 2 ? seekLatency : 0
        seekElement(target + aim)
        residualPending = learn
      }
      ensurePlaying()
    } else {
      if (!el.paused) audio.pause()
      if (fresh && el.paused) {
        // iOS: an element started once in a gesture may be started later
        // without one; pausing in the same tick keeps it silent
        try {
          const p = el.play()
          el.pause()
          if (p && p.catch) p.catch(() => {})
        } catch (e) {}
        audio.resumeContext()
      }
      if (Math.abs((el.currentTime || 0) - s.pos) > 0.05) seekElement(s.pos)
    }
    setRate(1)
  }

  // ---- the alignment loop ----

  function startCheck () {
    if (!checkTimer) checkTimer = setTimeout(check, 1000)
  }

  function stopCheck () {
    clearTimeout(checkTimer)
    checkTimer = null
  }

  function check () {
    checkTimer = null
    if (!group || !groupState || mode() !== 'site') {
      setRate(1)
      return
    }
    const next = (ms) => { checkTimer = setTimeout(check, ms) }
    // my own change waits for the player to really play (its anchor):
    // nothing to correct against yet
    maybeReanchor()
    if (reanchorPending) return next(250)
    const s = groupState
    if (controls.getCurrentTrack() !== s.track) {
      applyState()
      return next(1000)
    }
    if (!s.playing) {
      if (!el.paused) audio.pause()
      setRate(1)
      return next(1000)
    }
    if (el.seeking || el.readyState < 3) return next(400)
    if (el.paused) {
      if (!el.ended) ensurePlaying()
      return next(1000)
    }
    const t = now()
    const target = targetPosition(s, t) + outputLatency()
    const d = duration()
    // the end of the set: let it end, the player moves on (and says so)
    if (d && target >= d - 0.3) {
      setRate(1)
      return next(500)
    }
    const error = el.currentTime - target
    if (residualPending) {
      residualPending = false
      if (t - lastSeekAt < 10000) seekLatency = updateSeekLatency(seekLatency, error)
    }
    const decision = decideCorrection({
      error,
      nudging: el.playbackRate !== 1,
      rate: el.playbackRate,
      sinceSeekMs: t - lastSeekAt
    })
    if (decision.action === 'seek') {
      setRate(1)
      seekElement(target + seekLatency)
      residualPending = true
    } else if (decision.action === 'rate') {
      setRate(decision.rate)
    }
    next(el.playbackRate !== 1 ? 500 : 1000)
  }

  // ---- timers ----

  let heartbeat = null
  let pinger = null
  let refresher = null

  function startTimers () {
    stopTimers()
    heartbeat = setInterval(() => {
      sendPresence()
      const t = now()
      expiredPeers(peers, t, (id) => connected.has(id)).forEach(dropPeer)
      pings.forEach((p, id) => { if (t - p.t0 > 10000) pings.delete(id) })
      if (pendingJoin && t > pendingJoin.until) {
        pendingJoin = null
        if (!groupMembers().length) {
          setGroup(null)
          controls.showMessage('Pas de réponse : synchro impossible pour l\'instant')
        }
      }
      // everybody else left: the group dissolves (after a grace period, a
      // member may be reconnecting)
      if (group && !pendingJoin && !groupMembers().length) {
        if (!aloneSince) aloneSince = t
        else if (t - aloneSince > GROUP_ALONE_MS) {
          setGroup(null)
          controls.showMessage('Plus personne dans ton groupe : tu reprends la main')
        }
      } else {
        aloneSince = 0
      }
      emit() // timecodes, status
    }, HEARTBEAT_MS)
    // clocks of the people that matter: my group and a pending join
    pinger = setInterval(() => {
      const ids = new Set(groupMembers())
      if (pendingJoin) ids.add(pendingJoin.peerId)
      ids.forEach((id) => { if (connected.has(id)) ping(id) })
    }, PING_EVERY_MS)
    // playing or paused: a member that missed a change (dropped message,
    // reconnect) gets it again within a period
    refresher = setInterval(() => {
      if (!group || !groupState || !groupState.author || !selfId || pendingJoin) return
      if (reanchorPending || seekDirty) return
      const ids = groupMembers()
      if (!ids.length) return
      if (pickRefresher(groupState.author, ids, selfId) === selfId) sendState()
    }, REFRESH_EVERY_MS)
  }

  function stopTimers () {
    clearInterval(heartbeat)
    clearInterval(pinger)
    clearInterval(refresher)
    clearTimeout(presenceTimer)
    heartbeat = pinger = refresher = presenceTimer = null
  }

  // ---- local changes that the others should see ----

  ;['play', 'pause', 'seeked', 'loadstart'].forEach((type) => {
    el.addEventListener(type, schedulePresence)
  })

  function onModeChange () {
    // a production playlist or a live input cannot be shared
    if (group && mode() !== 'site') {
      setGroup(null)
      controls.showMessage('Tu as quitté le groupe (mode ' + (mode() === 'live' ? 'live' : 'production') + ')')
    }
    schedulePresence()
    emit()
  }
  if (playlist) playlist.subscribe((type) => { if (type === 'mode') onModeChange() })
  if (live) live.subscribe((state) => { if (state.reason !== 'devices') onModeChange() })
  if (controls.onUserAction) controls.onUserAction(onUserAction)

  // closing the tab: say goodbye now (the others drop me at once instead of
  // after the presence timeout); back from the back / forward cache: again
  window.addEventListener('pagehide', () => {
    if (!room) return
    setGroup(null)
    disconnect()
  })
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && visible && available && !room) connect()
  })

  // ---- public ----

  function setName (value) {
    const n = sanitizeName(value)
    if (!n || n === name) return name
    name = n
    writeStorage(NAME_KEY, name)
    if (room) sendPresence()
    emit()
    return name
  }

  function setVisible (on) {
    on = !!on
    if (on === visible) return
    visible = on
    writeStorage(HIDDEN_KEY, on ? null : '1')
    if (on) {
      connect()
    } else {
      setGroup(null)
      disconnect()
    }
    emit()
  }

  function status () {
    if (!available) return 'unavailable'
    if (!visible) return 'off'
    if (failed) return 'failed'
    if (!room) return 'connecting'
    if (connected.size > 0 || peers.size > 0) return 'online'
    const t = now()
    if (lastFullAt && t - lastFullAt < 60000) return 'full'
    if (lastConnectFailAt && t - lastConnectFailAt < 60000) return 'unreachable'
    let open = 0
    try {
      const sockets = relaySockets ? relaySockets() : null
      if (sockets) Object.values(sockets).forEach((s) => { if (s && s.readyState === 1) open++ })
    } catch (e) {}
    if (open > 0) return 'alone'
    return t - connectedAt > RELAY_TIMEOUT_MS ? 'offline' : 'connecting'
  }

  function getView () {
    const t = now()
    const list = []
    // a group of one (everybody else left it) is no group to the others
    const groupSizes = new Map()
    const countIn = (g) => { if (g) groupSizes.set(g, (groupSizes.get(g) || 0) + 1) }
    countIn(group)
    peers.forEach((p) => countIn(p.group))
    const nameCount = new Map()
    peers.forEach((p) => {
      const key = p.name.toLocaleLowerCase('fr')
      nameCount.set(key, (nameCount.get(key) || 0) + 1)
    })
    peers.forEach((p, id) => {
      const inGroup = !!group && p.group === group && members.has(id)
      list.push({
        id,
        name: p.name,
        tag: peerTag(id),
        // another listener online with the same pseudo (or mine)
        sameName: nameCount.get(p.name.toLocaleLowerCase('fr')) > 1 ||
          p.name.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr'),
        mode: p.mode,
        track: p.track,
        trackTitle: p.track >= 0 && tracks[p.track] ? tracks[p.track].title : '',
        playing: p.playing,
        position: presencePosition(p, t),
        inGroup,
        grouped: !!p.group && groupSizes.get(p.group) > 1,
        stale: isStale(p, t),
        joinable: p.mode === 'site' && !inGroup && !!selfId
      })
    })
    list.sort((a, b) => (b.inGroup - a.inGroup) || a.name.localeCompare(b.name, 'fr'))
    return {
      available,
      visible,
      status: status(),
      name,
      tag: selfId ? peerTag(selfId) : '',
      group,
      pending: !!pendingJoin,
      mode: mode(),
      members: list.filter((p) => p.inGroup).map((p) => p.name),
      peers: list,
      count: list.filter((p) => !p.stale).length
    }
  }

  if (visible && available) connect()

  return {
    subscribe (fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    getView,
    setName,
    setVisible,
    join,
    leaveGroup
  }
}
