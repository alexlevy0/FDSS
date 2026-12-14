// "Ensemble" panel: the UI of listen-together.js.
//
//   E key / ENSEMBLE button   open or close the panel (Escape and × close)
//
// The button carries the number of other people on the site right now.
// The panel: your pseudo (editable, kept in localStorage), a "visible"
// switch (off = out of the room entirely: nobody sees you, you see nobody),
// the connection status, your group (with "Quitter le groupe"), and the
// people online with their set, live timecode and play state, and a
// "Rejoindre" button (dimmed, for someone listening to a production
// playlist or a live input: nothing there can be shared; a click or tap
// says why). Each name carries a short tag from the peer id ("#a3f9"), so
// two people with the same pseudo can be told apart.
//
// Privacy: the panel says that being visible shows your pseudo and what you
// play, and your IP address (WebRTC) to the others and the public relays; a
// one-time notice says it on the first visit.
//
// Names come from strangers: they are only ever set with textContent.
// Focus behaves as in the production panel: a pointer click leaves no
// focus on a button (Space stays play / pause), the keyboard keeps it.

import { isTextField } from './audio-controls'
import { NAME_MAX } from './sync-core'

function formatSeconds (seconds) {
  seconds = Math.max(0, seconds || 0)
  const hours = (seconds / 3600) | 0
  const minutes = ((seconds % 3600) / 60) | 0
  const secs = String(seconds % 60 | 0).padStart(2, '0')
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}`
    : `${minutes}:${secs}`
}

function el (tag, className, text) {
  const e = document.createElement(tag)
  if (className) e.className = className
  if (text !== undefined) e.textContent = text
  return e
}

function button (className, text, label) {
  const b = el('button', className, text)
  b.type = 'button'
  if (label) {
    b.setAttribute('aria-label', label)
    b.title = label
  }
  return b
}

const NOTICE_KEY = 'fdss.together.notice'

const STATUS_TEXT = {
  unavailable: 'indisponible ici',
  failed: 'connexion impossible',
  full: 'salle pleine',
  off: 'invisible',
  connecting: 'connexion…',
  online: 'connecté',
  alone: 'connecté',
  unreachable: 'aucun pair joignable',
  offline: 'relais injoignables'
}

const EMPTY_TEXT = {
  unavailable: 'Ce navigateur ne permet pas la connexion directe entre navigateurs (WebRTC).',
  failed: 'Connexion impossible pour l\'instant : nouvel essai dans un moment (ou décoche puis recoche « Visible »).',
  full: 'Trop de monde connecté pour l\'instant : réessaie plus tard.',
  off: 'Tu es invisible : personne ne te voit, tu ne vois personne.',
  connecting: 'Recherche des autres auditeurs…',
  online: 'Personne d\'autre en ligne pour l\'instant.',
  alone: 'Personne d\'autre en ligne pour l\'instant.',
  unreachable: 'Quelqu\'un est là, mais le réseau empêche la connexion directe.',
  offline: 'Impossible de joindre les relais publics : réessaie plus tard.'
}

const NOT_JOINABLE = {
  production: 'Écoute sa playlist de production : ses morceaux sont sur son appareil, rien à partager',
  live: 'Écoute une entrée live (micro, onglet) : le son vient de son appareil, rien à partager'
}

export default function createListenPanel (together, controls, opts = {}) {
  const toggleBtn = document.querySelector('.sync-toggle')
  const countEl = toggleBtn ? toggleBtn.querySelector('.sync-count') : null

  // ---- markup ----

  const panel = el('aside', 'sync-panel')
  panel.setAttribute('aria-label', 'Ensemble')
  panel.tabIndex = -1
  panel.hidden = true

  const header = panel.appendChild(el('header', 'prod-header'))
  const heading = header.appendChild(el('div', 'prod-heading'))
  heading.appendChild(el('h2', 'prod-title', 'Ensemble'))
  const statusEl = heading.appendChild(el('span', 'sync-status'))
  statusEl.setAttribute('role', 'status')
  const closeBtn = header.appendChild(button('prod-icon prod-close', '×', 'Fermer (E)'))

  const selfRow = panel.appendChild(el('div', 'sync-self'))
  const nameLabel = selfRow.appendChild(el('label', 'sync-name-label'))
  nameLabel.appendChild(el('span', 'prod-setting-name', 'Ton pseudo'))
  const nameInput = nameLabel.appendChild(document.createElement('input'))
  const selfTag = el('span', 'sync-tag')
  nameInput.type = 'text'
  nameInput.className = 'sync-name'
  nameInput.maxLength = NAME_MAX * 2 // code points are counted on commit
  nameInput.autocomplete = 'off'
  nameInput.spellcheck = false
  nameInput.setAttribute('enterkeyhint', 'done')
  nameLabel.appendChild(selfTag)
  const visibleLabel = selfRow.appendChild(el('label', 'prod-setting prod-check sync-visible'))
  const visibleInput = visibleLabel.appendChild(document.createElement('input'))
  visibleInput.type = 'checkbox'
  visibleLabel.appendChild(el('span', 'prod-setting-name', 'Visible'))
  visibleLabel.title = 'Décoché : tu quittes la salle, personne ne te voit'

  const groupRow = panel.appendChild(el('div', 'sync-group'))
  const groupText = groupRow.appendChild(el('span', 'sync-group-text'))
  const leaveBtn = groupRow.appendChild(button('prod-btn sync-leave', 'Quitter le groupe'))

  const list = panel.appendChild(el('ul', 'sync-list'))
  list.setAttribute('aria-label', 'En ligne')
  const emptyEl = panel.appendChild(el('p', 'prod-empty sync-empty'))
  panel.appendChild(el('p', 'prod-hint sync-hint',
    'Rejoindre : vous écoutez le même set au même instant, et chacun contrôle lecture, pause et position pour tout le groupe.'))
  panel.appendChild(el('p', 'prod-hint sync-hint sync-privacy',
    'Visible : les autres voient ton pseudo et ce que tu écoutes, et la connexion directe leur montre ton adresse IP (aux relais publics aussi). Décoche « Visible » pour quitter la salle.'))

  document.body.appendChild(panel)
  controls.addHoverZone(panel)

  // ---- open / close ----

  let open = false
  let tickTimer = null

  function setOpen (value, focus) {
    if (open === value) return
    open = value
    panel.hidden = !value
    controls.pin('sync-panel', value)
    clearInterval(tickTimer)
    tickTimer = null
    if (value) {
      if (typeof opts.onOpen === 'function') opts.onOpen()
      render()
      // the timecodes move every second
      tickTimer = setInterval(render, 1000)
      if (focus === 'panel') panel.focus({ preventScroll: true })
      else if (focus) closeBtn.focus()
    } else if (panel.contains(document.activeElement)) {
      const a = document.activeElement
      if (a !== panel && toggleBtn && !toggleBtn.hidden) toggleBtn.focus({ preventScroll: true })
      else a.blur()
    }
    renderToggle()
  }

  if (toggleBtn) {
    toggleBtn.hidden = false
    toggleBtn.addEventListener('click', (e) => {
      setOpen(!open, e.detail === 0)
      if (e.detail > 0) toggleBtn.blur()
    })
  }
  closeBtn.addEventListener('click', () => setOpen(false))

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) {
      if (e.target && e.target.closest && e.target.closest('.live')) return
      setOpen(false)
      return
    }
    if (e.code !== 'KeyE' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return
    // letters belong to text fields (the pseudo, lil-gui)
    if (isTextField(e.target) || (e.target && e.target.closest && e.target.closest('.lil-gui'))) return
    if (!controls.isShown()) return
    e.preventDefault()
    setOpen(!open, 'panel')
  })

  // ---- self ----

  function commitName () {
    const committed = together.setName(nameInput.value)
    nameInput.value = committed
  }
  nameInput.addEventListener('change', commitName)
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      nameInput.blur()
    } else if (e.key === 'Escape') {
      // undo the edit; the panel's Escape then closes it
      nameInput.value = together.getView().name
    }
  })
  nameInput.addEventListener('blur', commitName)

  visibleInput.addEventListener('change', () => together.setVisible(visibleInput.checked))
  leaveBtn.addEventListener('click', (e) => {
    together.leaveGroup()
    controls.showMessage('Groupe quitté : tu reprends la main', 3000)
    if (e.detail === 0) closeBtn.focus() // the row disappears
  })

  // pointer clicks leave no focus on a button (Space stays play / pause)
  panel.addEventListener('click', (e) => {
    const b = e.target && e.target.closest && e.target.closest('button')
    if (b && e.detail > 0 && document.activeElement === b) b.blur()
  })
  let pointerInput = false
  panel.addEventListener('pointerdown', () => { pointerInput = true }, true)
  panel.addEventListener('keydown', () => { pointerInput = false }, true)
  visibleInput.addEventListener('change', () => { if (pointerInput) visibleInput.blur() })

  // ---- rows, keyed by peer id (a focused button survives a re-render) ----

  const rows = new Map()

  function makeRow (id) {
    const li = el('li', 'sync-peer')
    const dot = li.appendChild(el('span', 'sync-dot'))
    dot.setAttribute('aria-hidden', 'true')
    const who = li.appendChild(el('div', 'sync-who'))
    const nameLine = who.appendChild(el('span', 'sync-peer-line'))
    const nameEl = nameLine.appendChild(el('span', 'sync-peer-name'))
    const tagEl = nameLine.appendChild(el('span', 'sync-tag'))
    const detail = who.appendChild(el('span', 'sync-detail'))
    const badge = li.appendChild(el('span', 'sync-badge', 'ton groupe'))
    const joinBtn = li.appendChild(button('prod-btn sync-join', 'Rejoindre'))
    joinBtn.addEventListener('click', () => {
      const result = together.join(id)
      if (result && !result.ok && result.message) controls.showMessage(result.message, 5000)
      render()
    })
    return { li, nameEl, tagEl, detail, badge, joinBtn }
  }

  function describe (p) {
    if (p.mode === 'production') return 'playlist de production · rien à partager'
    if (p.mode === 'live') return 'entrée live · rien à partager'
    const parts = []
    parts.push(p.trackTitle || '—')
    parts.push(formatSeconds(p.position))
    parts.push(p.playing ? 'en lecture' : 'en pause')
    if (p.grouped && !p.inGroup) parts.push('en groupe')
    if (p.stale) parts.push('inactif')
    return parts.join(' · ')
  }

  // ---- render ----

  let lastCount = -1
  function renderToggle () {
    if (!toggleBtn) return
    const v = together.getView()
    toggleBtn.setAttribute('aria-expanded', String(open))
    toggleBtn.setAttribute('aria-pressed', String(!!v.group))
    toggleBtn.classList.toggle('is-off', !v.visible || !v.available)
    const n = v.visible ? v.count : 0
    if (n !== lastCount) {
      lastCount = n
      if (countEl) {
        countEl.textContent = n > 99 ? '99+' : String(n)
        countEl.hidden = n === 0
      }
      const label = n
        ? `Écouter ensemble (E) — ${n} ${n > 1 ? 'personnes' : 'personne'} en ligne`
        : 'Écouter ensemble (E)'
      toggleBtn.setAttribute('aria-label', label)
      toggleBtn.title = label
    }
  }

  function render () {
    renderToggle()
    if (!open) return
    const v = together.getView()
    statusEl.textContent = v.status === 'online' || v.status === 'alone'
      ? (v.count ? `connecté · ${v.count} autre${v.count > 1 ? 's' : ''} en ligne` : 'connecté · personne d\'autre')
      : STATUS_TEXT[v.status] || ''
    panel.dataset.status = v.status
    if (document.activeElement !== nameInput) nameInput.value = v.name
    selfTag.textContent = v.tag ? `#${v.tag}` : ''
    visibleInput.checked = v.visible
    visibleInput.disabled = !v.available

    groupRow.hidden = !v.group
    if (v.group) {
      groupText.textContent = v.pending
        ? 'Synchronisation…'
        : v.members.length
          ? `En groupe avec ${v.members.join(', ')}`
          : 'Seul·e dans ton groupe'
    }

    const ids = new Set(v.peers.map((p) => p.id))
    rows.forEach((row, id) => {
      if (!ids.has(id)) {
        row.li.remove()
        rows.delete(id)
      }
    })
    v.peers.forEach((p, i) => {
      let row = rows.get(p.id)
      if (!row) {
        row = makeRow(p.id)
        rows.set(p.id, row)
      }
      if (list.children[i] !== row.li) list.insertBefore(row.li, list.children[i] || null)
      row.nameEl.textContent = p.name
      row.tagEl.textContent = `#${p.tag}`
      row.li.classList.toggle('is-same-name', p.sameName)
      row.detail.textContent = describe(p)
      row.li.classList.toggle('is-playing', p.mode === 'site' && p.playing)
      row.li.classList.toggle('is-member', p.inGroup)
      row.li.classList.toggle('is-stale', p.stale)
      row.badge.hidden = !p.inGroup
      row.joinBtn.hidden = p.inGroup
      // not disabled: a tap on a phone (no tooltip) still says why
      const reason = NOT_JOINABLE[p.mode] || ''
      row.joinBtn.setAttribute('aria-disabled', String(!p.joinable))
      const label = reason || `Rejoindre ${p.name} #${p.tag}`
      row.joinBtn.setAttribute('aria-label', label)
      row.joinBtn.title = label
    })
    list.hidden = v.peers.length === 0
    emptyEl.hidden = v.peers.length > 0
    emptyEl.textContent = EMPTY_TEXT[v.status] || ''
  }

  let raf = 0
  together.subscribe(() => {
    if (raf) return
    raf = window.requestAnimationFrame(() => {
      raf = 0
      render()
    })
  })
  renderToggle()

  // first visit: say once what being visible means (the room is joined on
  // load, so that people see who is here)
  try {
    if (!window.localStorage.getItem(NOTICE_KEY) && together.getView().available) {
      window.localStorage.setItem(NOTICE_KEY, '1')
      controls.showMessage('Ensemble : les autres auditeurs voient ton pseudo, ce que tu écoutes et ton adresse IP. Bouton ENSEMBLE pour te rendre invisible.', 9000)
    }
  } catch (e) {}

  return {
    el: panel,
    isOpen: () => open,
    setOpen
  }
}
