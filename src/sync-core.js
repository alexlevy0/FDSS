// "Ensemble": the pure, DOM-free part of listening together (no network, no
// audio element, no clock of its own: every function takes `now` in ms).
// listen-together.js does the networking and drives the player with it;
// everything here can be unit-tested in node.
//
// Clocks. Each browser stamps times with its own monotonic clock
// (performance.timeOrigin + performance.now(), in ms). Two browsers' clocks
// differ by an unknown offset (and drift apart by a few ppm), estimated per
// peer NTP-style: A sends t0, B answers with its time t1, A receives at t3:
// rtt = t3 - t0, offset (B - A) = t1 - (t0 + t3) / 2. The estimate keeps
// the latest samples and averages the offsets of the lowest-RTT ones (the
// least delayed by queues, so the most symmetric).
//
// Group state. Inside a group every member may play / pause / seek / change
// the set; the change is broadcast as { track, playing, pos, at, ver,
// author }: `pos` (seconds) is the position at time `at` (the sender's clock,
// converted to the receiver's on arrival). Concurrent changes are settled by
// last-writer-wins on (ver, author): a member's change takes ver + 1 of the
// state it saw; equal versions go to the greater author id.

export const PROTOCOL_VERSION = 1
export const NAME_MAX = 24
export const MAX_MESSAGE_BYTES = 2048
export const PRESENCE_EXPIRY_MS = 10000
// a peer whose data channel is still open but has gone quiet (background
// tab with throttled timers) stays listed, marked idle, up to this long
export const PRESENCE_STALE_MAX_MS = 90000
export const MODES = ['site', 'production', 'live']
// a position beyond this is nonsense for these mixes (the longest is ~1h46)
export const MAX_POSITION = 6 * 3600
// a state anchored further than this from "now" (after conversion) is refused
export const MAX_ANCHOR_SKEW_MS = 30000
// group-state versions: a joiner adopts at most VER_ADOPT_MAX (a real group
// never gets near it), a member's state may then only move ahead by
// VER_STEP_MAX at a time, so nobody can push the version to the ceiling
// and freeze everyone else's changes out
export const VER_MAX = Number.MAX_SAFE_INTEGER
export const VER_ADOPT_MAX = 1e9
export const VER_STEP_MAX = 1000
// how many member ids a state message vouches for
export const MEMBERS_MAX = 12

const ID_RE = /^[A-Za-z0-9_-]{4,64}$/
const GROUP_RE = /^[A-Za-z0-9_-]{6,32}$/

// ---- small validators ----

export function isId (v) {
  return typeof v === 'string' && ID_RE.test(v)
}

export function isGroupId (v) {
  return typeof v === 'string' && GROUP_RE.test(v)
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const isBool = (v) => typeof v === 'boolean'

function clamp (v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}

// Display name: string only, control / format characters removed, spaces
// collapsed, trimmed, at most NAME_MAX characters (code points, so an emoji
// is not cut in half). '' when nothing is left.
export function sanitizeName (raw) {
  if (typeof raw !== 'string') return ''
  // \p{C}: control, format (bidi overrides, zero-width), unassigned, private
  const cleaned = raw.slice(0, 256).replace(/\p{C}+/gu, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(cleaned).slice(0, NAME_MAX).join('').trim()
}

const NAME_ANIMALS = [
  'Hibou', 'Renard', 'Panda', 'Flamant', 'Castor', 'Lynx', 'Moineau',
  'Dauphin', 'Koala', 'Écureuil', 'Pingouin', 'Héron', 'Blaireau', 'Lama',
  'Corbeau', 'Homard', 'Paon', 'Tatou', 'Phoque', 'Yéti'
]
const NAME_TRAITS = [
  'disco', 'funky', 'cosmique', 'nocturne', 'groovy', 'électrique',
  'lunaire', 'fiévreux', 'doré', 'sauvage', 'pailleté', 'magnétique',
  'velours', 'stellaire', 'hypnotique', 'insomniaque', 'néon', 'solaire'
]

// a fun French pseudo, e.g. "Hibou cosmique"; `rand` () => [0, 1)
export function randomName (rand = Math.random) {
  const pick = (list) => list[Math.floor(rand() * list.length) % list.length]
  return sanitizeName(`${pick(NAME_ANIMALS)} ${pick(NAME_TRAITS)}`)
}

// random id from [A-Za-z0-9] (crypto when available)
export function randomId (length = 12, rand = null) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let bytes = null
  if (!rand && typeof crypto !== 'undefined' && crypto.getRandomValues) {
    bytes = crypto.getRandomValues(new Uint8Array(length))
  }
  let out = ''
  for (let i = 0; i < length; i++) {
    const r = bytes ? bytes[i] / 256 : (rand || Math.random)()
    out += chars[Math.floor(r * chars.length) % chars.length]
  }
  return out
}

// ---- messages ----
//
//   p  presence   { name, track, playing, pos, group, mode }
//   s  state      { group, track, playing, pos, at, ver, author, members }
//                 members: the ids the sender has verified in its group
//   j  join       { group }            "I joined you, in this group"
//   q  ping       { id, t0 }
//   r  pong       { id, t0, t1 }
//
// Every message also carries v (PROTOCOL_VERSION) and k (the kind). Anything
// else, any field of the wrong type or out of range, an unknown kind or
// another protocol version gives null: the message is dropped.

export function parseMessage (raw, { trackCount }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (raw.v !== PROTOCOL_VERSION || typeof raw.k !== 'string') return null
  switch (raw.k) {
    case 'p': {
      const name = sanitizeName(raw.name)
      if (!name) return null
      if (!MODES.includes(raw.mode)) return null
      if (!Number.isInteger(raw.track) || raw.track < -1 || raw.track >= trackCount) return null
      if (!isBool(raw.playing) || !isNum(raw.pos)) return null
      if (raw.group !== null && !isGroupId(raw.group)) return null
      return {
        k: 'p',
        name,
        mode: raw.mode,
        // only the site's sets have a meaningful position here
        track: raw.mode === 'site' ? raw.track : -1,
        playing: raw.playing,
        pos: raw.mode === 'site' ? clamp(raw.pos, 0, MAX_POSITION) : 0,
        // only a site listener can be in a group
        group: raw.mode === 'site' ? raw.group : null
      }
    }
    case 's': {
      if (!isGroupId(raw.group)) return null
      if (!Number.isInteger(raw.track) || raw.track < 0 || raw.track >= trackCount) return null
      if (!isBool(raw.playing) || !isNum(raw.pos) || !isNum(raw.at) || raw.at <= 0) return null
      if (!Number.isInteger(raw.ver) || raw.ver < 0 || raw.ver > VER_MAX) return null
      if (!isId(raw.author)) return null
      let members = []
      if (raw.members !== undefined) {
        if (!Array.isArray(raw.members) || raw.members.length > MEMBERS_MAX || !raw.members.every(isId)) return null
        members = Array.from(new Set(raw.members))
      }
      return {
        k: 's',
        group: raw.group,
        track: raw.track,
        playing: raw.playing,
        pos: clamp(raw.pos, 0, MAX_POSITION),
        at: raw.at,
        ver: raw.ver,
        author: raw.author,
        members
      }
    }
    case 'j':
      if (!isGroupId(raw.group)) return null
      return { k: 'j', group: raw.group }
    case 'q':
      if (!Number.isInteger(raw.id) || raw.id < 0 || raw.id > 1e9 || !isNum(raw.t0)) return null
      return { k: 'q', id: raw.id, t0: raw.t0 }
    case 'r':
      if (!Number.isInteger(raw.id) || raw.id < 0 || raw.id > 1e9 || !isNum(raw.t0) || !isNum(raw.t1)) return null
      return { k: 'r', id: raw.id, t0: raw.t0, t1: raw.t1 }
    default:
      return null
  }
}

// ---- rate limit: a token bucket per peer ----

export function createRateLimiter ({ rate = 15, burst = 40 } = {}) {
  const buckets = new Map()
  return {
    allow (key, now) {
      let b = buckets.get(key)
      if (!b) {
        b = { tokens: burst, at: now }
        buckets.set(key, b)
      }
      b.tokens = Math.min(burst, b.tokens + Math.max(0, now - b.at) * rate / 1000)
      b.at = now
      if (b.tokens < 1) return false
      b.tokens -= 1
      return true
    },
    forget (key) {
      buckets.delete(key)
    }
  }
}

// ---- clock offset ----

export const CLOCK_MAX_SAMPLES = 16
export const CLOCK_BEST = 4
export const CLOCK_MAX_RTT = 5000
// samples older than this are ignored: two clocks drift apart (tens of ppm
// is common), so an hour-old sample can be off by 100 ms
export const CLOCK_MAX_AGE_MS = 60000

// one ping / pong round: t0 and t3 in the local clock, t1 in the peer's.
// null for an impossible sample.
export function clockSample (t0, t1, t3) {
  if (![t0, t1, t3].every(isNum)) return null
  const rtt = t3 - t0
  if (rtt < 0 || rtt > CLOCK_MAX_RTT) return null
  return { offset: t1 - (t0 + t3) / 2, rtt, t: t3 }
}

// samples: newest last. Keeps the CLOCK_MAX_SAMPLES latest.
export function addClockSample (samples, sample) {
  if (!sample) return samples
  const next = samples.concat([sample])
  return next.length > CLOCK_MAX_SAMPLES ? next.slice(next.length - CLOCK_MAX_SAMPLES) : next
}

// { offset (peer - local, ms), rtt (best, ms), n } or null without fresh
// samples. Averages the CLOCK_BEST lowest-RTT samples among those taken
// within CLOCK_MAX_AGE_MS of `now` (default: the newest sample's time):
// their error is at most half their RTT asymmetry, the others carry
// queueing delay.
export function estimateOffset (samples, now) {
  if (!samples || !samples.length) return null
  const ref = isNum(now) ? now : samples[samples.length - 1].t
  const fresh = samples.filter((x) => ref - x.t <= CLOCK_MAX_AGE_MS)
  if (!fresh.length) return null
  const best = fresh.sort((a, b) => a.rtt - b.rtt).slice(0, CLOCK_BEST)
  const offset = best.reduce((s, x) => s + x.offset, 0) / best.length
  return { offset, rtt: best[0].rtt, n: fresh.length }
}

// a time stamped by a peer (its clock) in the local clock; without an
// estimate yet, the arrival time stands in (the one-way delay is lost)
export function toLocalTime (remoteAt, estimate, receivedAt) {
  if (!estimate) return receivedAt
  return remoteAt - estimate.offset
}

// ---- group state ----

// is `a` newer than `b` (last-writer-wins on (ver, author))
export function isNewer (a, b) {
  if (!b) return !!a
  if (!a) return false
  if (a.ver !== b.ver) return a.ver > b.ver
  return a.author > b.author
}

export function sameVersion (a, b) {
  return !!a && !!b && a.ver === b.ver && a.author === b.author
}

// may `incoming` replace `current` as far as its version goes. adopting: a
// joiner taking the state of the person it joined (its own is provisional)
export function acceptableVersion (incoming, current, adopting = false) {
  if (!incoming || !Number.isInteger(incoming.ver) || incoming.ver < 0) return false
  if (adopting || !current) return incoming.ver <= VER_ADOPT_MAX
  return incoming.ver <= current.ver + VER_STEP_MAX
}

// the version of a member's own change on top of `current`
export function nextVersion (current) {
  return Math.min(VER_MAX, (current ? current.ver : 0) + 1)
}

// where the group's playback is at `now` (local clock), in seconds
export function targetPosition (state, now) {
  if (!state) return 0
  const pos = state.playing ? state.pos + (now - state.at) / 1000 : state.pos
  return Math.max(0, pos)
}

// state re-anchored at `now` (same version): what a member sends when it
// relays the group's state (to a joiner, or as the periodic refresh). A
// playing state anchored ahead of `now` (a set starting: its position 0 is
// heard only after the output latency) is kept as it is.
export function reanchor (state, now) {
  if (state && state.playing && state.at > now) return Object.assign({}, state)
  return Object.assign({}, state, { pos: targetPosition(state, now), at: now })
}

// accept a received state anchored at localAt (already converted) only if
// that is plausible: not far in the future or the past
export function plausibleAnchor (localAt, now) {
  return isNum(localAt) && Math.abs(localAt - now) <= MAX_ANCHOR_SKEW_MS
}

// Who re-broadcasts the group's playing state every few seconds (so the
// members re-anchor on one timeline and clock drift cannot pile up): the
// author of the current state if still in the group, else the smallest id
// among the members (self included). Every member computes the same.
export function pickRefresher (author, memberIds, selfId) {
  const all = new Set(memberIds)
  all.add(selfId)
  if (author && all.has(author)) return author
  return Array.from(all).sort()[0]
}

// ---- playback alignment ----

export const SEEK_THRESHOLD = 0.5 // s: beyond this, jump
export const NUDGE_START = 0.025 // s: start correcting the rate beyond this
export const NUDGE_STOP = 0.01 // s: back to 1.0 under this (or on overshoot)
export const RATE_MIN_DELTA = 0.005
export const RATE_MAX_DELTA = 0.02
export const RATE_HORIZON = 4 // s: a rate nudge aims to close the gap in ~this
export const SEEK_COOLDOWN_MS = 3000

// error: local position - target (s, > 0 = ahead). nudging: whether a rate
// correction is in progress (its sign is the rate's). sinceSeekMs: time
// since the last hard seek. Returns { action: 'seek' | 'rate' | 'none', rate }.
export function decideCorrection ({ error, nudging = false, rate = 1, sinceSeekMs = Infinity }) {
  if (!isNum(error)) return { action: 'none', rate: 1 }
  const abs = Math.abs(error)
  if (abs > SEEK_THRESHOLD) {
    // a seek is still settling (or the network is stalling): do not stack
    // seeks, nudge meanwhile
    if (sinceSeekMs >= SEEK_COOLDOWN_MS) return { action: 'seek', rate: 1 }
    return { action: 'rate', rate: 1 - Math.sign(error) * RATE_MAX_DELTA }
  }
  // the correction overshot (the error changed sign): stop there
  const overshot = nudging && rate !== 1 && Math.sign(rate - 1) === Math.sign(error)
  if (abs < NUDGE_STOP || overshot || (!nudging && abs < NUDGE_START)) {
    return { action: rate === 1 ? 'none' : 'rate', rate: 1 }
  }
  const delta = clamp(abs / RATE_HORIZON, RATE_MIN_DELTA, RATE_MAX_DELTA)
  // ahead: slow down; behind: speed up
  return { action: 'rate', rate: 1 - Math.sign(error) * delta }
}

// Seeking a streamed file takes time (fetch, decode) during which the group
// moves on: a hard seek aims at target + the expected latency. After a seek
// the remaining error says how wrong the estimate was: a residual of -0.2 s
// (still behind) means it should have been 0.2 s larger.
export const SEEK_LATENCY_DEFAULT = 0.15
export const SEEK_LATENCY_MAX = 1.5

export function updateSeekLatency (estimate, residual) {
  if (!isNum(residual) || Math.abs(residual) > 2) return estimate
  return clamp(estimate - residual * 0.6, 0, SEEK_LATENCY_MAX)
}

// ---- presence ----

// peers: Map id -> { lastSeen, ... }. connected(id): whether the transport
// still has a live channel to it. Returns the ids to drop: silent for
// PRESENCE_EXPIRY_MS (or PRESENCE_STALE_MAX_MS while still connected).
export function expiredPeers (peers, now, connected = () => false) {
  const out = []
  peers.forEach((p, id) => {
    const silent = now - p.lastSeen
    if (silent > PRESENCE_STALE_MAX_MS) out.push(id)
    else if (silent > PRESENCE_EXPIRY_MS && !connected(id)) out.push(id)
  })
  return out
}

export function isStale (peer, now) {
  return now - peer.lastSeen > PRESENCE_EXPIRY_MS
}

// the peer to forget when the list is full: the one heard from longest ago
// (keep(id) true: never evicted, e.g. my group's members)
export function stalestPeer (peers, keep = () => false) {
  let out = null
  let oldest = Infinity
  peers.forEach((p, id) => {
    if (!keep(id) && p.lastSeen < oldest) {
      oldest = p.lastSeen
      out = id
    }
  })
  return out
}

// a short tag derived from a peer id ("a3f9"), shown next to the name so
// two people with the same pseudo can be told apart (FNV-1a, base 36)
export function peerTag (id) {
  if (typeof id !== 'string' || !id) return ''
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return (h % 1679616).toString(36).padStart(4, '0')
}

// position a peer's presence implies at `now` (for the live timecode)
export function presencePosition (peer, now) {
  if (!peer || peer.mode !== 'site') return 0
  return peer.playing ? Math.min(MAX_POSITION, peer.pos + (now - peer.receivedAt) / 1000) : peer.pos
}
