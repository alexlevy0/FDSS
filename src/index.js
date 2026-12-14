import createRegl from 'regl'
import mat4 from 'gl-mat4'
import fit from 'canvas-fit'
import GUI from 'lil-gui'
import shuffle from 'shuffle-array'
import Alea from 'alea'
import Delaunator from 'delaunator'
import createAudio from './audio'
import createAnalysis from './audio-analysis'
import createCamera, { CAMERA_SHOTS } from './camera'
import createTitleCard from './title-card'
import createAudioControls, { isTextField, prefersReducedMotion } from './audio-controls'
import createLiveInput from './live-input'
import createPlaylist from './playlist'
import createProductionPanel from './production-panel'
import createRenderBloom from './render-bloom'
import createRenderMeter from './render-meter'
import createRenderPost, { AGX_LOOKS } from './render-post'
import createRenderLut from './render-lut'
import detectHdr, { HDR_EXTENSIONS } from './gpu-hdr'
import createRenderBlur from './render-blur'
import createRenderGrid, { GRID_FORMS, GRID_SHAPES, shapeWeights, shapeFraming, shapePoint } from './render-grid'
import createRenderWaves from './render-waves'
import createRenderTaa from './render-taa'
import createRenderReflection from './render-reflection'
import createRenderParticles from './render-particles'
import createRenderDof from './render-dof'
import createRenderGodrays, { GODRAYS_MAX_SAMPLES } from './render-godrays'
import createRenderFog, { FOG_NOISE_PERIOD } from './render-fog'
import createRenderHistory from './render-history'
import createRenderSparks from './render-sparks'
import createRenderFlares, { FLARES_MAX_PASSES } from './render-flares'
import createLensDirt from './lens-dirt'
import createSettingsDrift from './settings-drift'
import createPalette from './palette'

// the viz canvas renders at the device pixel ratio, capped (retina phones
// report 3, which would triple the fill cost of every full-screen pass).
// Touch devices get a lower cap: phone GPUs pay for every full-res pass
// (trail blend, tonemap, FXAA) on far less fill rate than desktops.
const coarsePointer =
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(pointer: coarse)').matches
const display = { maxPixelRatio: coarsePointer ? 1.5 : 2 }
// frame-time governor (see governQuality): level 0 = settings as set in the
// panel; each level switches one more heavy pass off or down
const quality = { auto: true, level: 0 }
const QUALITY_MAX_LEVEL = 6
const governorPixelCap = () =>
  quality.auto ? (quality.level >= 6 ? 1 : quality.level >= 5 ? 1.5 : Infinity) : Infinity
const pixelRatio = () =>
  Math.max(0.5, Math.min(window.devicePixelRatio || 1, display.maxPixelRatio, governorPixelCap()))

const titleCard = createTitleCard()
const canvas = document.querySelector('canvas.viz')
const resize = fit(canvas, null, pixelRatio())
function refit () {
  // devicePixelRatio changes with browser zoom and when the window moves
  // between screens; every FBO follows canvas.width/height on the next frame
  resize.scale = pixelRatio()
  resize()
}
window.addEventListener(
  'resize',
  () => {
    refit()
    titleCard.resize()
  },
  false
)
const camera = createCamera(canvas, [2.5, 2.5, 2.5], [0, 0, 0])
// optional GPU features: each user checks regl.hasExtension() and falls back
const regl = createRegl({
  canvas,
  attributes: { antialias: false, alpha: false, depth: false, stencil: false },
  optionalExtensions: HDR_EXTENSIONS
})

let delaunay,
  points,
  positions,
  positionsBuffer,
  fabricElements,
  renderFrequencies,
  renderGrid

// Fabric springs, stored as flat arrays (one slot per point) instead of
// spring-animator objects: the per-frame update reads each point's
// "next value" tens of thousands of times. Same maths as spring-animator's
// createSpring(stiffness, dampening): next = v + vel + (dest - v) * stiffness
// - vel * dampening, with vel = v - last.
let springValue, springLast, springDest, springPeek, springStiffness, springDamping
// per point: band index (-1 = not tracking a band) and stereo pan (-1..1)
let pointBand, pointPan

const getFrameBuffer = (width, height) =>
  regl.framebuffer({
    color: regl.texture({
      shape: [Math.max(1, width), Math.max(1, height), 4]
    }),
    depth: false,
    stencil: false
  })

const fbo = getFrameBuffer(512, 512)
const freqMapFBO = getFrameBuffer(512, 512)

const renderToFBO = regl({ framebuffer: fbo })
const renderToFreqMapFBO = regl({ framebuffer: freqMapFBO })

const renderBlur = createRenderBlur(regl)

// HDR scene buffer when the GPU can render, blend and filter half floats (or
// floats); plain uint8 otherwise. Motion-blur trails decay in this buffer,
// so with HDR they fade all the way to black instead of leaving 8-bit ghosts.
const hdrInfo = detectHdr(regl)
const sceneTexture = regl.texture({
  width: Math.max(1, canvas.width),
  height: Math.max(1, canvas.height),
  type: hdrInfo.type,
  min: 'linear',
  mag: 'linear',
  wrap: 'clamp'
})
// The scene target also has a 16-bit depth buffer (resized with it), used
// only by the history rings (render-history.js): every other pass draws with
// depth disabled. Without it (an incomplete attachment), the rings still
// draw, only without their mutual occlusion.
let sceneFbo
let sceneDepth = true
try {
  sceneFbo = regl.framebuffer({ color: sceneTexture, depth: true, stencil: false })
} catch (e) {
  sceneDepth = false
  sceneFbo = regl.framebuffer({ color: sceneTexture, depth: false, stencil: false })
}
const renderToScene = regl({ framebuffer: sceneFbo })
const renderBloom = createRenderBloom(regl, hdrInfo)
const renderPost = createRenderPost(regl, hdrInfo)
// scene light meter for the auto exposure and the legibility controls
const renderMeter = createRenderMeter(regl)
// per-section 3D colour LUTs (procedural), blended on the CPU into one strip
// sampled after tone mapping. 32^3 (1024 x 32) on desktop; 16^3 on touch
// devices (16x less to rebuild during section transitions) and wherever the
// fragment shader has no highp (a 1024-wide coordinate in mediump would be
// off by half a texel)
function fragmentHighp () {
  const gl = regl._gl
  if (!gl || !gl.getShaderPrecisionFormat) return true
  try {
    const f = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)
    return !!f && f.precision > 0
  } catch (e) {
    return false
  }
}
const renderLut = createRenderLut(regl, { size: coarsePointer || !fragmentHighp() ? 16 : 32 })
// temporal AA of the composed scene (history buffers of the scene's type)
const renderTaa = createRenderTaa(regl, hdrInfo)
// depth: mirror floor, dust, depth of field, god rays
const renderReflection = createRenderReflection(regl, hdrInfo)
const renderParticles = createRenderParticles(regl, { count: coarsePointer ? 500 : 1500 })
const renderDof = createRenderDof(regl, Object.assign({ taps: coarsePointer ? 10 : 16 }, hdrInfo))
const renderGodrays = createRenderGodrays(regl, hdrInfo)
// volumetric ground fog on the scene, before the bloom (render-fog)
const renderFog = createRenderFog(regl, hdrInfo)
// cinematic layers: anamorphic streaks (quarter height; half width on
// desktop, quarter on touch) and a procedural lens dirt texture
const renderFlares = createRenderFlares(regl, Object.assign({ widthShift: coarsePointer ? 2 : 1 }, hdrInfo))
const lensDirt = createLensDirt(regl, { size: coarsePointer ? 256 : 512 })
// propagating waves on the fabric: a GPU wave equation in a small square
// texture (128 on touch devices), in the scene's HDR type when it has one
const WAVE_SIZE = coarsePointer ? 128 : 256
const renderWaves = createRenderWaves(regl, Object.assign({ size: WAVE_SIZE }, hdrInfo))

const tracks = [
  { title: '#4', artist: 'fievresdusamedisoir', path: 'audio/fievresdusamedisoir4.m4a' },
  { title: '#3', artist: 'fievresdusamedisoir', path: 'audio/fievresdusamedisoir3.mp3' },
  { title: '#2', artist: 'fievresdusamedisoir', path: 'audio/fievresdusamedisoir2.mp3' },
  { title: '#1', artist: 'fievresdusamedisoir', path: 'audio/fievresdusamedisoir.mp3' }
]

const audio = createAudio(tracks[0].path)
// per-frame audio features (log bands with AGC, aggregates, kick); updated
// once per frame in the render loop, read by everything that reacts to sound
const analysis = createAnalysis(audio)
const features = analysis.features
// live input (mic / virtual device / shared tab) feeding the same analysers;
// switching source starts the sections and tempo from scratch
const live = createLiveInput(audio)
live.subscribe((state) => {
  if (state.reason !== 'devices') analysis.resetStructure()
})
const liveSettings = { gain: 1 }

// per-track cosine palette, crossfaded on track change, drifting with energy
const palette = createPalette()

// production mode (P): a playlist of dropped files, crossfaded, feeding the
// same analysers. Entering / leaving it switches source, so the sections and
// tempo start from scratch, as for the live input. Between two playlist
// tracks they are NOT reset: the playlist is one continuous mix, like the
// bundled ones (whose internal transitions the tracker follows on its own),
// and a reset at each fade would drop the tempo lock and restart the
// section warm-up in the middle of the music every few minutes. Only the
// palette follows the tracks, at the middle of each crossfade (when the new
// track starts to dominate).
const playlist = createPlaylist(audio, { live })
playlist.subscribe((type, detail) => {
  if (type === 'mode') analysis.resetStructure()
  if (type === 'midpoint' && detail >= 0) palette.setTrack(detail)
})

// time dimension: the landscape of the last seconds of spectra in rings
// around the grid, and sparks thrown off the peaks on kicks (smaller on touch devices)
const renderHistory = createRenderHistory(regl, {
  rows: coarsePointer ? 96 : 192,
  cols: coarsePointer ? 40 : 64,
  // samples per column and per repeat of the spectrum (it runs twice
  // around a ring): 2 keeps the ridges detailed and the outer rings round
  // (505 samples a ring at 64 columns); touch devices take 1 (157 samples
  // at 40 columns: the single-spectrum ring's old cost and angular density)
  sub: coarsePointer ? 1 : 2,
  bandCount: features.bandCount
})
const renderSparks = createRenderSparks(regl, { count: coarsePointer ? 128 : 512 })

// The UI does not wait for the audio: iOS Safari buffers nothing before a
// user gesture (so 'canplay' may never fire), and a missing file must not
// leave a black page. Only the title font is waited for (briefly), since the
// title card samples the rendered text.
audio.ready.catch((err) => console.warn('audio failed to load', err))
const fontsReady = Promise.race([
  document.fonts && document.fonts.load
    ? document.fonts.load('48px "Open Sans"').catch(() => {})
    : Promise.resolve(),
  new Promise((resolve) => setTimeout(resolve, 1500))
])

fontsReady.then(() => {
  const audioControls = createAudioControls(audio, tracks, {
    onTrackChange: (i) => {
      palette.setTrack(i)
      // new mix: its sections and tempo start from scratch
      analysis.resetStructure()
    },
    live,
    production: playlist
  })
  // the production panel (top left, 25rem) and the Ensemble one (top
  // right, 23rem) overlap below ~51rem: one at a time there
  const panelsCollide = () => !!window.matchMedia && window.matchMedia('(max-width: 51rem)').matches
  let listenPanel = null
  const productionPanel = createProductionPanel(playlist, audioControls, {
    onOpen: () => { if (listenPanel && panelsCollide()) listenPanel.setOpen(false) }
  })
  // "Ensemble" (E): who is on the site, and listening in sync with them,
  // peer to peer. Loaded apart (the first frame does not need it) and
  // self-contained: if it or WebRTC is unavailable, the button stays hidden
  // or the panel says so, and nothing else changes.
  Promise.all([import('./listen-together'), import('./listen-panel')]).then(([lt, lp]) => {
    const together = lt.default({
      audio,
      tracks,
      controls: audioControls,
      live,
      playlist,
      // joining a group: the group decides when the music plays, a later
      // click on the scene no longer starts it
      onJoin: () => { if (cancelPlayWhenAllowed) cancelPlayWhenAllowed() }
    })
    listenPanel = lp.default(together, audioControls, {
      onOpen: () => { if (panelsCollide()) productionPanel.setOpen(false) }
    })
  }).catch((err) => console.warn('ensemble unavailable', err))
  // back from production: the palette of the mix the player is on
  playlist.subscribe((type, on) => {
    if (type === 'mode' && !on) palette.setTrack(audioControls.getCurrentTrack())
  })

  function loop () {
    window.requestAnimationFrame(loop)
    audioControls.tick()
    productionPanel.tick()
  }

  setup()

  // Warm-up: draw one frame synchronously, with the intro at 0 (pure black),
  // so shaders compile and every FBO is allocated now, while the title card
  // is showing, instead of stalling on the first visible frame. This replaces
  // the old "render for 1s then cancel" loop.
  warmUp()

  titleCard.show().then(() => {
    // The scene starts right away behind the title card (a 2D overlay above
    // the WebGL canvas) and fades in through `intro` while the title
    // particles fly off and the title canvas fades out.
    introStart = null
    // ?live=mic: listen to the room / a virtual device instead of the mixes
    // (getUserMedia needs no gesture; the context unlock is handled by
    // playWhenAllowed, which counts a live input as playing). On failure,
    // the mixes play as usual.
    if (startLive === 'mic') {
      live.start('mic').then((result) => {
        if (!result.ok && result.message) audioControls.showMessage(result.message)
        playWhenAllowed()
      }, () => playWhenAllowed())
    } else {
      playWhenAllowed()
    }
    camera.start()
    startLoop()
    window.requestAnimationFrame(loop)
    // the player comes in once the grid is mostly there, then auto-hides
    // after a few seconds without activity (the GUI stays behind the G key)
    audioControls.addHoverZone(gui.domElement)
    setTimeout(() => {
      audioControls.show({
        duration: introTiming.uiFade,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
      })
    }, prefersReducedMotion() ? 0 : introTiming.uiDelay)
  })
})

// Title -> scene transition. intro goes 0 -> 1 (ease-out) over
// settings.introDuration seconds from the first frame after entering; it
// scales the grid (height and opacity, via renderGrid's multiplier) and the
// bloom. Before entering it stays at 0, so the warm-up frame is black.
const introTiming = { uiDelay: 1400, uiFade: 1500 } // ms
let introStart = null
let introActive = false
function introAmount (time) {
  if (!introActive) return 0
  if (introStart === null) introStart = time
  const d = Math.max(0.001, settings.introDuration)
  const t = Math.min(1, Math.max(0, (time - introStart) / d))
  const inv = 1 - t
  return 1 - inv * inv * inv // easeOutCubic
}

// When the title card enters on its own there was no click, so browsers
// may block the sound: start it on the first interaction instead.
// Only events that count as a user gesture are used: for touch that is
// pointerup / touchend / click, never pointerdown (Chrome only grants
// activation on pointerdown for the mouse). The listeners stay until a
// play() really starts the sound, so a rejected try does not use them up.
const startLive = (() => {
  try { return new URLSearchParams(window.location.search).get('live') } catch (e) { return null }
})()

// stops waiting for that first interaction (set while waiting)
let cancelPlayWhenAllowed = null

function playWhenAllowed () {
  // a live input counts as playing (the element is paused on purpose)
  const isRunning = () =>
    audio.isPlaying() &&
    (!audio.context || audio.context.state === 'running')
  audio.play().then((started) => {
    if (started || isRunning()) return
    const events = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']
    let pending = false
    let unsubscribe = null
    const remove = () => {
      cancelPlayWhenAllowed = null
      if (unsubscribe) { unsubscribe(); unsubscribe = null }
      events.forEach((e) => window.removeEventListener(e, unlock, true))
      audio.element.removeEventListener('play', onPlay)
      if (audio.context) audio.context.removeEventListener('statechange', onPlay)
    }
    const unlock = (e) => {
      if (pending) return
      if (e.type === 'pointerdown' && e.pointerType !== 'mouse') return
      // the player's own controls (play button, track list, Space) start
      // the sound themselves; unlocking here too would make them toggle it
      // straight back off. Same for the Ensemble panel: joining a group
      // plays or pauses as the group does.
      if (e.target && e.target.closest && e.target.closest('.controls-container, .sync-panel')) return
      if (e.type === 'keydown' && (e.code === 'Space' || e.key === 'Escape')) return
      // L starts the live mic itself (and resumes the context): starting
      // the file here too would blip it before the mic takes over
      if (e.type === 'keydown' && e.code === 'KeyL') return
      // same for P: production mode takes over the audio
      if (e.type === 'keydown' && e.code === 'KeyP') return
      // nor once production mode is on: the user has taken the audio over,
      // and leaving the mode later must not start a mix on the next click
      if (playlist.isActive()) { remove(); return }
      pending = true
      audio.play().then((ok) => {
        pending = false
        if (ok || isRunning()) remove()
      })
    }
    // started some other way (player), or the context finished resuming
    // after the first try: stop listening, so a later click on the scene
    // does not resume a track the user paused
    const onPlay = () => {
      // the element can fire 'play' while the context is still locked
      // (silent); keep listening in that case
      if (isRunning()) remove()
    }
    events.forEach((e) => window.addEventListener(e, unlock, true))
    cancelPlayWhenAllowed = remove
    // entering production (P, PROD, a drop) counts as taking control too
    unsubscribe = playlist.subscribe((type, on) => { if (type === 'mode' && on) remove() })
    audio.element.addEventListener('play', onPlay)
    if (audio.context) audio.context.addEventListener('statechange', onPlay)
  })
}

const settings = {
  seed: 0,

  introDuration: 2.5, // seconds for the scene to fade in after the title

  cameraKick: 0.035, // camera nudge on kicks (world units, ~peak offset)

  points: 2500,
  dampening: 0.7,
  stiffness: 0.55,
  freqPow: 1.2,
  connectedNeighbors: 4,
  neighborWeight: 0.96, // lower than before: log bands light up more points
  contrast: 0.8, // tuned by eye: stereo/section boosts flood the fabric below this
  pointsPerBand: 5,
  // 0 = every point follows the mono bands, 1 = the left half of the fabric
  // follows the left channel and the right half the right channel
  stereoWidth: 0.6,
  blurAngle: 0.25,
  blurMag: 7,

  gridLines: 180,
  linesDampening: 0.02,
  linesStiffness: 0.9,
  linesAnimationOffset: 12,
  // segments per grid line (each one a 4-vertex ribbon quad)
  gridSegments: coarsePointer ? 64 : 100,
  gridMaxHeight: 0.28,
  kickHeight: 0.35, // grid height pulse on kicks: height * (1 + kickHeight * kick)
  // ribbon lines, widths in device pixels (like the old 1px GL lines, so
  // the density of the grid does not change with the pixel ratio): thin in
  // quiet parts, thicker on the peaks; below 1px a line fades instead
  lineWidth: 1,
  lineWidthPeak: 2,
  lineWidthDepth: 0.5, // 0 = same width at any distance, 1 = perspective
  linePeakGain: 0.15, // extra brightness on the peaks (HDR)

  // grid reshuffles: on every phrase once the tempo is trusted, otherwise
  // on a fixed timer
  reshuffleOnPhrase: true,
  reshuffleConfidence: 0.45, // bpm confidence needed to follow phrases
  reshuffleMinGap: 6, // s, at least this long between phrase reshuffles
  reshuffleInterval: 9.5, // s, fallback timer

  // colour by height (grid): 0 = colour from the intensity only, 1 = from
  // the height only (valleys low on the palette ramp, peaks high)
  heightColor: 0.5,
  heightColorRange: 1, // height of a full 'peak', in units of gridMaxHeight
  heightTint: 0.25, // cooler valleys / warmer peaks (on top of the palette)

  // grid forms and camera shots: 'auto' follows the section table
  // (SECTION_LOOK below), anything else locks it
  gridForm: 'auto',
  formMorph: 5, // s, eased morph between two forms
  formHold: 75, // s on a form before a phrase may change it (0 = never)
  dotSize: 2.5, // device px, dots of the point-cloud form
  // 3D shapes of the fabric (render-grid GRID_SHAPES): the plane bends into
  // a well, a dome, a ball or a ring, chosen per section like the forms
  // (SECTION_LOOK shapes3d; 'auto') and changed on the same schedule
  // (formHold), with a slow eased morph; hard cuts in drops snap between
  // shapes. Same on touch devices: vertex ALU only (no fetch); the lit
  // shapes' finite-difference normals (two more shape evaluations per
  // vertex) go with lightDetail at governor level 3, the shapes themselves
  // at level 6
  shape3d: 'auto',
  shapes3dAmount: 0.75, // how far the fabric bends into the shape, 0 = always flat
  shapeMorphTime: 8, // s of the eased morph (x 2.5 with prefers-reduced-motion)
  cameraShot: 'auto',
  shotHold: 45, // s on a shot before a phrase may change it (0 = never)
  // hard cuts on bars while a drop dominates (and the tempo is trusted):
  // each cut jumps to another shot of SECTION_LOOK.drop.cuts with a
  // deterministic variation of its path (camera.cut); smooth blends
  // everywhere else. Structural: not drifted.
  dropCuts: true,
  cutEveryBars: 4, // bars between two cuts (1, 2, 4 or 8)
  cutConfidence: 0.5, // bpm confidence needed to cut on bars
  cutMinDrop: 0.5, // drop weight needed (and drop must be the section)

  // mirror floor: the grid reflected below its base, blurred at reduced
  // resolution and added under it (off by default on touch devices: it
  // draws the whole grid a second time)
  reflectionAmount: coarsePointer ? 0 : 0.35, // 0 = off
  reflectionFade: 3.5, // fade with the height above the mirror (peaks first)
  reflectionDepth: 0.08, // mirror plane, this far below the grid base
  reflectionBlur: 1.5, // blur radius, in texels of the reduced buffer
  reflectionScale: coarsePointer ? 0.35 : 0.5, // resolution of the buffer

  // dust: point sprites floating around the grid (additive)
  dustAmount: 0.45, // brightness, 0 = off
  dustDensity: 1, // share of the particles drawn (1500 desktop / 500 touch)
  dustSize: 2.5, // CSS px at the distance of the grid centre
  dustSpeed: 1,
  dustTreble: 1.2, // brightness added by the treble
  dustSparkle: 1, // flash of a random subset on each beat
  dustSparkleShare: 0.15, // fraction of the particles that flash

  // light depth of field: sharp around the projected grid centre, blurred
  // toward the edges and the foreground (no depth buffer: a radial focus)
  dofAmount: coarsePointer ? 0 : 0.2, // 0 = off (pass skipped)
  focusRadius: 0.55, // in half screen heights
  dofFalloff: 0.8, // distance over which the blur reaches its maximum
  dofForeground: 0.6, // below the focus point the blur starts sooner
  dofMaxRadius: 6, // device px at full blur

  // god rays: radial blur of the bright parts toward the grid centre
  godRays: coarsePointer ? 0.25 : 0.35, // master intensity, 0 = off
  godRaysBase: 0.15, // level without kick or drop
  godRaysKick: 1, // added on kicks
  godRaysDrop: 1.5, // added by the drop section weight
  godRaysDecay: 0.96,
  godRaysDensity: 0.7, // fraction of the way to the centre the rays span
  godRaysSamples: coarsePointer ? 16 : 40,
  godRaysThreshold: 0.08, // linear luminance feeding the rays

  // history landscape ("mix landscape"): past spectra as concentric rings
  // of lines around the grid, newest inside, strongest in breakdowns
  // (SECTION_LOOK)
  historyAmount: 0.8, // master, 0 = off
  historyLock: 'auto', // 'auto' follows the sections, 'on' / 'off' lock it
  historySeconds: 16, // s of music the landscape spans
  historyHeight: 0.3, // world units of a full-scale ridge
  historyStart: 1.25, // radius of the newest ring around the grid centre
  historyDepth: 5, // radial distance from the newest ring to the oldest
  historyFloor: 0.45, // contrast floor: quiet stays flat and dark
  historyBrightness: 0.9, // still dimmer than the grid (0.45 was invisible by eye)
  historyOcclusion: 0.85, // newer ridges hide the older ones behind them
  historyBase: 0.02, // opacity of flat (silent) lines
  historyLineWidth: 1, // device px
  historyFade: 1.5, // fade with age (exponent)
  historyFog: 0.5, // distance fog of the landscape

  // peak sparks: thrown off the highest points of the fabric on kicks
  sparksAmount: 0.6, // brightness, 0 = off
  sparksPerKick: coarsePointer ? 6 : 14,
  sparksDrop: 2, // extra sparks per kick at full drop weight (x (1 + this))
  sparksSpeed: 1, // launch speed
  sparksSpread: 0.35, // horizontal speed, relative to the launch speed
  sparksGravity: 3, // world units / s^2
  sparksDrag: 1.2, // air drag (1 / s): higher = sparks stop sooner
  sparksLife: 1.4, // s
  sparksStreak: 0.05, // s of motion in each streak
  sparksWidth: 1.6, // device px at the depth of the grid centre
  sparksMinPeak: 0.15, // fabric value a peak needs to throw sparks

  // percussion accents, distinct from the kick pulse (render-grid,
  // render-particles); features.onSnare / onHat from the analysis
  snareAmount: 0.5, // brightness of the front sweeping across the fabric, 0 = off
  snareWaveWidth: 0.18, // half width of the front, in base-plane units (fabric = 2)
  snareWaveTime: 0.45, // s for a front to cross the fabric
  snareLift: 0.015, // world units the front lifts the peaks it crosses
  hatAmount: 0.5, // ribbon glints on hi-hats, 0 = off
  hatShare: 0.06, // fraction of the ribbon segments that glint
  hatGlintDecay: 0.12, // s
  hatDust: 0.6, // dust twinkle on hi-hats, 0 = off
  hatDustShare: 0.08, // fraction of the dust that twinkles

  // propagating waves on the fabric (render-waves): kicks drop a broad
  // ring, snares a line wave running sideways, bass changes push gently at
  // the centre; damped, absorbed at the borders, at rest in silence
  waveAmount: 0.035, // world height of a full wave (grid peaks: 0.28), 0 = off
  waveSpeed: 0.9, // base-plane units / s (the fabric is 2 wide)
  waveDamping: 1.2, // 1 / s: amplitude halves in ~1.2 s
  kickImpulse: 0.45, // wave height dropped by a kick (0..1)
  // wave height of a snare line (0..1): a subtle relief only, the grid's
  // snare front is the snare's main visual (the waves' light exaggerates
  // slopes by waveRelief, 0.3 tilted the normal ~36 deg: a bright line)
  snareImpulse: 0.1,
  waveBass: 0.5, // continuous drive by bass changes, 0 = none

  // lighting of the fabric (render-grid): normals from the height field
  // (frequency relief + waves) modulate the emissive ribbons, measured
  // against the flat fabric, so flat areas keep their look. Per section
  // scale: SECTION_LOOK spec / rim
  lightAmount: 0.8, // master (and shading of the slopes), 0 = off
  specular: 0.35, // highlight of the orbiting key light
  rimLight: 0.4, // fresnel rim on the crests, in the palette's accent
  iridescence: 0.12, // thin-film hue shift with the view angle
  waveRelief: 5, // how much more the waves tilt the normals than they move
  lightOrbit: 0.05, // rad / s of the key light around the fabric (~2 min a turn)
  lightElevation: 0.55, // rad above the fabric's plane

  fogAmount: 0.85, // 0 = no fog
  fogStart: -0.3, // fog range, in view-space depth relative to the grid centre
  fogEnd: 1.6,
  fogDim: 0.5, // how much fogged lines also darken (besides fading)
  // volumetric height fog (render-fog), a post pass on the HDR scene: a
  // dark palette haze lying on the floor, denser with distance and in the
  // gaps, tinted toward the key light and the god-ray source, with slow
  // drifting wisps; thicker in breakdowns / builds, clears on the drop
  // (SECTION_LOOK fog). Named vol* because fogAmount above is the grid's
  // own distance fade. Lighter on touch devices (also a coarser buffer)
  volFogAmount: coarsePointer ? 0.15 : 0.22, // density at the floor, 0 = off
  volFogHeight: 0.35, // scale height above the floor (world units)
  volFogNoise: 0.55, // contrast of the drifting wisps, 0 = uniform haze

  motionBlur: true,
  motionBlurAmount: 0.45,

  bloomThreshold: 0.04, // linear luminance where the glow starts
  bloomKnee: 0.6, // soft knee, as a fraction of the threshold
  bloomIntensity: 0.55,
  bloomScatter: 0.75, // weight of each coarser mip: higher = wider glow
  bloomKick: 1.2, // bloom flash on kicks: intensity * (1 + bloomKick * kick)

  exposure: 0.75, // linear gain before tone mapping (tuned with ACES)
  // Legibility ("anti-blob"): on loud passages the dense bright fabric plus
  // bloom, god rays, halation and motion-blur trails turns into a soft white
  // mass where the ribbons can no longer be read. A light meter on the scene
  // (render-meter) gives a 'saturation' signal from the brightness of the
  // brightest few % of the frame, averaged over ~20 px cells and a few
  // beats (thin lines on black score low, a lit white mass high):
  // the auto exposure lowers the exposure, and the legibility controls raise
  // the bloom threshold and lower the bloom, rays, halation and trails.
  // Quiet passages measure below the knee and are left untouched (the auto
  // exposure only ever darkens).
  autoExposure: true,
  autoExposureStrength: 1, // 0 = off .. 2 = twice the correction (EV range clamped)
  legibility: 0.85, // 0..1, how much the glow layers back off when the image saturates
  // tone mapping: AgX (filmic, bright colours travel to white instead of
  // skewing hue) or ACES (the curve the look was tuned with). AgX gets an
  // automatic extra gain that matches ACES' brightness (render-post)
  tonemapper: 'agx',
  // 'fdss' (contrast matched to the ACES look) | 'base' | 'punchy' |
  // 'golden' (Blender's looks)
  agxLook: 'fdss',
  agxLookAmount: 1, // 0 = base AgX .. 1 = the full look
  agxWhite: 1.08, // display-space white gain: brings the soft AgX shoulder up
  // anti-aliasing: temporal (jittered projection + history) on desktop,
  // FXAA on touch devices (one full-res pass less, no history buffers)
  aa: coarsePointer ? 'fxaa' : 'taa',
  taaHistory: 0.9, // history weight per 1/60 s
  taaJitter: 1, // jitter amplitude, in pixels (1 = full pixel footprint)
  taaSamples: 8, // length of the Halton (2,3) jitter cycle
  taaClip: 1, // neighbourhood clipping of the history (0 = none: ghosts)
  taaReproject: true, // follow the camera on the grid plane
  vignette: 0.35,
  vignetteStart: 0.35,
  // radial offset at the corners, in uv units; 0 at rest on touch devices
  // (sub-pixel there anyway) so the extra post fetches only run on kicks
  chromaticAberration: 0, // any constant amount makes rainbow moire on the 1px lines
  chromaticKick: 0.004, // extra aberration on kicks
  grain: 0.03,

  // cinematic look (render-post / render-flares), all linear, before tone
  // mapping; section grading is in SECTION_LOOK (x grading)
  halation: 0.05, // red/orange glow around bright areas, 0 = off (0.12 veiled the grid)
  flares: coarsePointer ? 0.25 : 0.5, // anamorphic streaks master, 0 = off
  flaresBase: 0, // level outside drops (> 0 runs the flare passes all the time)
  flaresKick: 0.6, // added on kicks, inside drops only
  flaresDrop: 1.4, // added by the drop section weight
  flareLength: 1, // tap spacing of the streak blur (longer streaks)
  flareThreshold: 0.35, // linear luminance feeding the streaks
  flarePasses: coarsePointer ? 3 : FLARES_MAX_PASSES, // blur passes (reach)
  lensDirt: 0.25, // dirt on the lens, lit by strong bloom only, 0 = off
  grading: 1, // amount of the per-section colour grading, 0 = off
  // per-section 3D LUT looks (render-lut), display space after the grading;
  // blended with the same section weights, 0 = off (no fetch)
  lutAmount: 0.5
}

// ---- what each section does to the scene ----------------------------------
// One row per section of the mix (see music-structure.js). The numbers are
// blended by the smoothed section weights every frame; the lists are drawn
// from on a section change, and again on a phrase once a long section has
// held a form / shot for settings.formHold / shotHold seconds. A name listed
// twice is twice as likely. 'groove' is the plain, most common state.
//   forms   grid form:   'grid' | 'circles' | 'radial' | 'points'
//   shots   camera shot: 'classic' | 'wide' | 'top' | 'graze' | 'dive'
//   cuts    shots the hard cuts pick from (settings.dropCuts; drop only),
//           never the current one
//   shapes3d 3D shape of the fabric: 'flat' | 'tunnel' | 'dome' | 'sphere' |
//           'torus' (x settings.shapes3dAmount); in a drop, every hard cut
//           also snaps to a shape drawn from this list
//   temp    colour temperature of the grid, -1 cool .. +1 warm
//   height  grid height factor
//   bloom   bloom intensity factor
//   history amount of the history landscape (x settings.historyAmount): the
//           landscape of the past shows when the music thins out
//   spec    specular factor of the fabric's lighting (x settings.specular)
//   rim     rim light factor (x settings.rimLight): the bare crests of a
//           breakdown catch more of it, a drop is lit by its own peaks
//   fog     volumetric fog factor (x settings.volFogAmount): the haze
//           gathers in breakdowns and builds and is blown away by the drop
//   colour grading of the final image (render-post, x settings.grading),
//   display-referred, after tone mapping; groove is the identity:
//   lift    raises (+) or crushes (-) the blacks, -0.2..0.2
//   gamma   mid tones: < 1 darker mids = more contrast, > 1 softer
//   gain    highlights multiplier
//   sat     saturation (1 = unchanged)
//   warmth  grading temperature, -1 cool .. +1 warm (at equal luminance)
const SECTION_LOOK = {
  breakdown: {
    forms: ['points', 'circles'], shots: ['wide', 'top'], shapes3d: ['flat', 'flat', 'torus'], temp: -0.35, height: 0.7, bloom: 0.7, history: 1, spec: 0.8, rim: 1.6, fog: 1.1,
    lift: 0, gamma: 1.03, gain: 0.96, sat: 0.8, warmth: -0.4
  },
  build: {
    forms: ['radial', 'circles'], shots: ['dive'], shapes3d: ['tunnel', 'tunnel', 'dome'], temp: 0.1, height: 1, bloom: 1, history: 0.35, spec: 1.1, rim: 1, fog: 1.3,
    lift: -0.004, gamma: 0.95, gain: 1.02, sat: 1.06, warmth: 0.05
  },
  drop: {
    forms: ['grid'], shots: ['graze'], cuts: ['graze', 'graze', 'classic', 'dive', 'wide', 'top'], shapes3d: ['flat', 'flat', 'dome', 'sphere', 'tunnel'], temp: 0.3, height: 1.25, bloom: 1.3, history: 0.2, spec: 1.3, rim: 0.8, fog: 0.35,
    lift: -0.01, gamma: 0.9, gain: 1.07, sat: 1.12, warmth: 0.35
  },
  groove: {
    forms: ['grid', 'grid', 'grid', 'circles'], shots: ['classic', 'classic', 'wide', 'graze'], shapes3d: ['flat', 'flat', 'flat', 'dome', 'dome'], temp: 0, height: 1, bloom: 1, history: 0.3, spec: 1, rim: 1, fog: 1,
    lift: 0, gamma: 1, gain: 1, sat: 1, warmth: 0
  }
}
const SECTIONS = ['breakdown', 'build', 'drop', 'groove']

// weighted blend of one numeric column of SECTION_LOOK
function sectionMix (key) {
  const w = features.section
  let sum = 0
  let total = 0
  for (const name of SECTIONS) {
    const x = w[name] || 0
    sum += x * SECTION_LOOK[name][key]
    total += x
  }
  return total > 1e-6 ? sum / total : SECTION_LOOK.groove[key]
}

// Section colour grading, from the SECTION_LOOK grading columns. The soft
// section weights linger (a drop's tension decays over tens of seconds), so
// each non-groove weight goes through a dead zone first: a groove-dominant
// state, even with some residue, grades exactly as the identity (and the
// post pass skips the grading), the rest of the weight goes to groove.
const grade = { lift: 0, gamma: 1, gain: 1, saturation: 1, warmth: 0 } // reused
const GRADE_KEYS = ['lift', 'gamma', 'gain', 'sat', 'warmth']
const gradeMix = { lift: 0, gamma: 0, gain: 0, sat: 0, warmth: 0 }
// the dead-zoned section weights (sum 1), shared with the section LUTs so
// the grade and the LUT of a section always come and go together
const lookWeights = { breakdown: 0, build: 0, drop: 0, groove: 1 }
function updateGrade (gk) {
  const w = features.section
  let total = 0
  for (const name of SECTIONS) total += Math.max(0, w[name] || 0)
  const inv = total > 1e-6 ? 1 / total : 0
  let rest = 1
  for (const key of GRADE_KEYS) gradeMix[key] = 0
  for (const name of SECTIONS) {
    if (name === 'groove') continue
    const x = smoothstep(0.35, 0.75, Math.max(0, w[name] || 0) * inv)
    lookWeights[name] = x
    if (x <= 0) continue
    const look = SECTION_LOOK[name]
    for (const key of GRADE_KEYS) gradeMix[key] += x * look[key]
    rest -= x
  }
  // overlapping dead-zoned weights (> 1 in all): renormalise
  if (rest < 0) {
    const k = 1 / (1 - rest)
    for (const key of GRADE_KEYS) gradeMix[key] *= k
    for (const name of SECTIONS) if (name !== 'groove') lookWeights[name] *= k
    rest = 0
  }
  lookWeights.groove = rest
  for (const key of GRADE_KEYS) gradeMix[key] += rest * SECTION_LOOK.groove[key]
  grade.lift = gradeMix.lift * gk
  grade.gamma = 1 + (gradeMix.gamma - 1) * gk
  grade.gain = 1 + (gradeMix.gain - 1) * gk
  grade.saturation = 1 + (gradeMix.sat - 1) * gk
  grade.warmth = gradeMix.warmth * gk
}

// picks forms and shots from the table (or the locks in settings)
const director = {
  formSince: 0,
  shapeSince: 0,
  shotSince: 0,
  cutting: false, // hard-cut mode (a confident drop)
  cutBars: 0, // bars since the last cut
  sinceCut: Infinity, // s since the last cut
  cutNow: false // a cut happened this frame (renderFrame resets TAA etc.)
}
const CUT_MIN_GAP = 1 // s, never more than one cut per second
// integer hash of the bar index (+ the seed): the same bar of the same
// beat clock always gives the same cut
function cutSeed (bar) {
  let h = (Math.floor(Number(settings.seed) || 0) * 374761393) ^ (bar * 668265263)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return (h ^ (h >>> 16)) | 0
}
function pickCut (list, current, seed) {
  let pool = (list || []).filter((s) => s !== current && CAMERA_SHOTS.indexOf(s) >= 0)
  if (!pool.length) pool = CAMERA_SHOTS.filter((s) => s !== current)
  const r = ((seed >>> 0) % 1000003) / 1000003
  return pool[Math.min(pool.length - 1, Math.floor(r * pool.length))]
}
// s of a shape morph (reduced motion: 2.5x slower)
const shapeMorphTime = () =>
  Math.max(0.5, Number(settings.shapeMorphTime) || 0) * (prefersReducedMotion() ? 2.5 : 1)
const pickFrom = (list, fallback) =>
  list && list.length ? list[Math.floor(Math.random() * list.length)] : fallback
function direct (dt) {
  // clamped: a hidden tab comes back with one huge frame, which must not
  // count as time spent on the current form / shot
  dt = Math.min(Math.max(dt || 0, 0), 0.1)
  director.formSince += dt
  director.shapeSince += dt
  director.shotSince += dt
  director.sinceCut += dt
  director.cutNow = false
  const look = SECTION_LOOK[features.sectionName] || SECTION_LOOK.groove
  const phrase = features.onPhrase && features.bpmConfidence >= settings.reshuffleConfidence
  // a long section: change on a phrase, or after 1.5x the hold without one
  const due = (since, hold) => hold > 0 && since >= hold && (phrase || since >= hold * 1.5)

  let form = null
  if (settings.gridForm !== 'auto') form = settings.gridForm
  else if (features.onSectionChange || due(director.formSince, settings.formHold)) {
    form = pickFrom(look.forms, 'grid')
    director.formSince = 0
  }
  if (form && form !== renderGrid.getForm()) {
    renderGrid.setForm(form, settings.formMorph)
    director.formSince = 0
  }

  // 3D shape: same schedule as the forms, its own clock; a slow morph
  // (slower still with reduced motion)
  const morph = shapeMorphTime()
  let shape = null
  if (settings.shape3d !== 'auto') shape = settings.shape3d
  else if (features.onSectionChange || due(director.shapeSince, settings.formHold)) {
    shape = pickFrom(look.shapes3d, 'flat')
    director.shapeSince = 0
  }
  if (shape && shape !== renderGrid.getShape()) {
    renderGrid.setShape(shape, morph)
    director.shapeSince = 0
  }

  // hard cuts: auto shots, a dominant drop, a trusted tempo, the camera
  // roaming on its own (never while the user holds it or it eases back)
  const auto = camera.settings.shots && settings.cameraShot === 'auto'
  const cutting = auto && settings.dropCuts &&
    features.sectionName === 'drop' &&
    (features.section.drop || 0) >= settings.cutMinDrop &&
    features.bpmConfidence >= settings.cutConfidence
  const every = Math.max(1, Math.round(settings.cutEveryBars) || 1)
  if (cutting && !director.cutting) director.cutBars = every // first bar cuts
  const leftCutting = director.cutting && !cutting
  director.cutting = cutting
  if (cutting) {
    // at most one cut per bar (onBar fires once per bar) and per second; a
    // cut refused (user, resuming, too soon) is retried on the next bar
    if (features.onBar) {
      director.cutBars++
      if (director.cutBars >= every && director.sinceCut >= CUT_MIN_GAP &&
          camera.getState() === 'roaming') {
        const seed = cutSeed(Math.floor(features.beat / 4))
        const name = pickCut(SECTION_LOOK.drop.cuts, camera.getShot(), seed)
        if (camera.cut(name, seed)) {
          director.cutBars = 0
          director.sinceCut = 0
          director.shotSince = 0
          director.cutNow = true
          // the cut also snaps the fabric's shape (drawn from the drop's
          // list with the cut's seed; it may stay): the jump is hidden by
          // the cut itself. Reduced motion: an eased morph instead
          if (settings.shape3d === 'auto' && settings.shapes3dAmount > 1e-3) {
            const list = SECTION_LOOK.drop.shapes3d || ['flat']
            const r = (((seed ^ 0x5bd1e995) >>> 0) % 1000003) / 1000003
            const s = list[Math.min(list.length - 1, Math.floor(r * list.length))]
            renderGrid.setShape(s, prefersReducedMotion() ? morph : 0)
            director.shapeSince = 0
          }
        }
      }
    }
    return // no eased shot changes while cutting
  }

  let shot = null
  if (!camera.settings.shots) shot = 'classic'
  else if (settings.cameraShot !== 'auto') shot = settings.cameraShot
  else if (features.onSectionChange || leftCutting || due(director.shotSince, settings.shotHold)) {
    shot = pickFrom(look.shots, 'classic')
    director.shotSince = 0
  }
  // the same shot as a cut's: still blends the cut's path variation out
  if (shot && (shot !== camera.getShot() || camera.hasVariation())) {
    camera.setShot(shot)
    director.shotSince = 0
  }
}

// Tweak panel: hidden by default, toggled with the G key (top-right,
// compact; styled in index.html).
const gui = new GUI({ title: 'réglages (G)' })
gui.hide()
let guiOpenedOnce = false
function toggleGUI () {
  const show = gui._hidden
  gui.show(show)
  if (show && !guiOpenedOnce) {
    guiOpenedOnce = true
    gui.open()
  }
}
window.addEventListener('keydown', (e) => {
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return
  if (e.code !== 'KeyG' && e.key !== 'g' && e.key !== 'G') return
  if (isTextField(e.target)) return
  e.preventDefault()
  toggleGUI()
})
// visual settings wander slightly (linearly) around their defaults
const drift = createSettingsDrift({ amount: 0.1, period: 20 })
const driftGUI = gui.addFolder('variation')
driftGUI.add(drift.settings, 'enabled').name('vary settings')
  .onChange((on) => { if (!on) drift.reset() })
driftGUI.add(drift.settings, 'amount', 0, 0.5).step(0.01).name('amount (±)')
driftGUI.add(drift.settings, 'period', 2, 120).step(1).name('period (s)')
const fabricGUI = gui.addFolder('fabric')
fabricGUI.add(settings, 'dampening', 0.01, 1).step(0.01).onChange(setup)
fabricGUI.add(settings, 'stiffness', 0.01, 1).step(0.01).onChange(setup)
fabricGUI.add(settings, 'connectedNeighbors', 0, 7).step(1).onChange(setup)
drift.add(fabricGUI.add(settings, 'neighborWeight', 0.8, 1).step(0.01), { amount: 0.012, absolute: true })
drift.add(fabricGUI.add(settings, 'contrast', 0, 0.9).step(0.01))
drift.add(fabricGUI.add(settings, 'freqPow', 0.5, 4).step(0.05))
fabricGUI.add(settings, 'pointsPerBand', 1, 10).step(1).onChange(setup)
drift.add(fabricGUI.add(settings, 'stereoWidth', 0, 1).step(0.01).name('stereo width'))
const audioGUI = gui.addFolder('audio')
drift.add(audioGUI.add(analysis.opts, 'agcAmount', 0, 1).step(0.01))
audioGUI.add(analysis.opts, 'agcRelease', 1, 60).step(0.5)
audioGUI.add(analysis.opts, 'maxGain', 1, 10).step(0.1)
audioGUI.add(analysis.opts, 'noiseGate', 0, 0.3).step(0.005)
// lifts a quiet mic before the analysis (live inputs only; the AGC handles
// the rest, the file-mode tuning is untouched)
audioGUI.add(liveSettings, 'gain', 0.5, 8).step(0.1).name('live gain')
  .onChange((v) => audio.setLiveGain(v))
audioGUI.add(analysis.opts, 'kickSensitivity', 0, 5).step(0.05)
audioGUI.add(analysis.opts, 'kickMinFlux', 0, 0.1).step(0.001)
audioGUI.add(analysis.opts, 'kickRefractory', 0.05, 1).step(0.01)
audioGUI.add(analysis.opts, 'kickDecay', 0.05, 1).step(0.01)
audioGUI.add(analysis.opts, 'snareSensitivity', 0, 5).step(0.05)
audioGUI.add(analysis.opts, 'snareMinFlux', 0, 0.1).step(0.001)
audioGUI.add(analysis.opts, 'snareNoiseWeight', 0, 1).step(0.01)
audioGUI.add(analysis.opts, 'snareRefractory', 0.05, 1).step(0.01)
audioGUI.add(analysis.opts, 'snareDecay', 0.05, 1).step(0.01)
audioGUI.add(analysis.opts, 'snareKickWindow', 0, 0.2).step(0.005)
audioGUI.add(analysis.opts, 'snareKickMargin', 1, 4).step(0.05)
audioGUI.add(analysis.opts, 'hatSensitivity', 0, 5).step(0.05)
audioGUI.add(analysis.opts, 'hatMinFlux', 0, 0.1).step(0.001)
audioGUI.add(analysis.opts, 'hatRefractory', 0.02, 0.5).step(0.005)
audioGUI.add(analysis.opts, 'hatDecay', 0.02, 0.5).step(0.01)
audioGUI.close()
// music structure: sections, tempo, and what they drive
const structureStatus = { section: 'groove', tempo: '—' }
const structureGUI = gui.addFolder('structure')
const statusControllers = [
  structureGUI.add(structureStatus, 'section').disable(),
  structureGUI.add(structureStatus, 'tempo').disable()
]
const structureOpts = analysis.structureOpts
structureGUI.add(structureOpts, 'phraseBeats', [8, 16, 32]).name('phrase (beats)')
structureGUI.add(structureOpts, 'beatLock', 0, 1).step(0.01).name('beat lock')
structureGUI.add(structureOpts, 'sectionSensitivity', 0.25, 3).step(0.05).name('section sensitivity')
structureGUI.add(structureOpts, 'sectionSmoothing', 0.5, 10).step(0.1).name('section smoothing (s)')
structureGUI.add(structureOpts, 'sectionMinDuration', 1, 30).step(0.5).name('section min (s)')
structureGUI.add(settings, 'reshuffleOnPhrase').name('reshuffle on phrase')
structureGUI.add(settings, 'reshuffleConfidence', 0, 1).step(0.01).name('phrase confidence')
structureGUI.add(settings, 'reshuffleMinGap', 0, 30).step(0.5).name('phrase min gap (s)')
structureGUI.add(settings, 'reshuffleInterval', 2, 30).step(0.5).name('fallback timer (s)')
// numeric columns of SECTION_LOOK (forms / shots lists: edit the table)
for (const name of ['breakdown', 'build', 'drop']) {
  drift.add(structureGUI.add(SECTION_LOOK[name], 'height', 0.1, 2).step(0.01).name(`${name} height`))
  drift.add(structureGUI.add(SECTION_LOOK[name], 'bloom', 0.1, 2.5).step(0.01).name(`${name} bloom`))
  drift.add(structureGUI.add(SECTION_LOOK[name], 'temp', -1, 1).step(0.01).name(`${name} colour temp`), { amount: 0.05, absolute: true })
  drift.add(structureGUI.add(SECTION_LOOK[name], 'history', 0, 1).step(0.01).name(`${name} history`))
  drift.add(structureGUI.add(SECTION_LOOK[name], 'spec', 0, 3).step(0.01).name(`${name} specular`))
  drift.add(structureGUI.add(SECTION_LOOK[name], 'rim', 0, 3).step(0.01).name(`${name} rim`))
  drift.add(structureGUI.add(SECTION_LOOK[name], 'fog', 0, 3).step(0.01).name(`${name} fog`))
}
drift.add(structureGUI.add(SECTION_LOOK.groove, 'history', 0, 1).step(0.01).name('groove history'))
structureGUI.close()
let statusTimer = 0
function updateStructureStatus (dt) {
  statusTimer -= dt
  if (statusTimer > 0 || gui._hidden || gui._closed || structureGUI._closed) return
  statusTimer = 0.25
  const s = features.section
  const pct = (x) => Math.round(x * 100)
  structureStatus.section =
    `${features.sectionName} · b${pct(s.breakdown)} u${pct(s.build)} d${pct(s.drop)} g${pct(s.groove)}`
  structureStatus.tempo =
    `${features.bpm.toFixed(1)} bpm · ${pct(features.bpmConfidence)}% · ${(features.beat % 4) + 1}/4`
  statusControllers.forEach((c) => c.updateDisplay())
}
// legibility state (updateLegibility), declared before its GUI status rows
const legibility = {
  frame: 0, // frame counter for the meter's draw cadence
  stats: null, // last meter statistics
  measured: false,
  bright: 0, // meter level (see updateLegibility)
  satGoal: 0, // saturation target after the hysteresis
  saturation: 0, // 0..1, eased
  sinceRead: 0, // frames since the last meter readback
  sinceDraw: 0, // s since the last meter draw
  drawn: false, // the meter was drawn since the last readback
  reset: true, // the next meter draw restarts its time average
  ev: 0, // auto exposure correction, eased
  status: { exposure: '0.00 EV', saturation: '0%' }
}
const bloomGUI = gui.addFolder('bloom')
drift.add(bloomGUI.add(settings, 'bloomThreshold', 0, 1).step(0.005).name('threshold'))
drift.add(bloomGUI.add(settings, 'bloomKnee', 0, 1).step(0.01).name('knee'))
drift.add(bloomGUI.add(settings, 'bloomIntensity', 0, 3).step(0.01).name('intensity'))
drift.add(bloomGUI.add(settings, 'bloomScatter', 0, 1).step(0.01).name('scatter'))
drift.add(bloomGUI.add(settings, 'bloomKick', 0, 4).step(0.05).name('kick flash'))
// auto exposure + glow back-off on saturated frames, with the live values
const legibilityGUI = gui.addFolder('legibility')
legibilityGUI.add(settings, 'autoExposure').name('auto exposure')
drift.add(legibilityGUI.add(settings, 'autoExposureStrength', 0, 2).step(0.01).name('auto exposure strength'))
drift.add(legibilityGUI.add(settings, 'legibility', 0, 1).step(0.01).name('glow back-off'))
const legibilityStatusControllers = [
  legibilityGUI.add(legibility.status, 'exposure').name('adaptation').disable(),
  legibilityGUI.add(legibility.status, 'saturation').disable()
]
legibilityGUI.close()
let legibilityStatusTimer = 0
function updateLegibilityStatus (dt) {
  legibilityStatusTimer -= dt
  if (legibilityStatusTimer > 0 || gui._hidden || gui._closed || legibilityGUI._closed) return
  legibilityStatusTimer = 0.25
  legibility.status.exposure = `${legibility.ev >= 0 ? '+' : ''}${legibility.ev.toFixed(2)} EV`
  legibility.status.saturation =
    `${Math.round(legibility.saturation * 100)}% · bright ${legibility.bright.toFixed(2)}`
  legibilityStatusControllers.forEach((c) => c.updateDisplay())
}
const gridGUI = gui.addFolder('grid')
gridGUI.add(settings, 'gridLines', 10, 300).step(1).onChange(setup)
gridGUI.add(settings, 'linesAnimationOffset', 0, 100).step(1)
drift.add(gridGUI.add(settings, 'gridMaxHeight', 0.01, 0.8).step(0.01))
drift.add(gridGUI.add(settings, 'kickHeight', 0, 2).step(0.01))
gridGUI.add(settings, 'gridSegments', 16, 200).step(1).name('segments').onChange(setup)
drift.add(gridGUI.add(settings, 'lineWidth', 0.25, 4).step(0.05).name('line width (px)'))
drift.add(gridGUI.add(settings, 'lineWidthPeak', 0.25, 8).step(0.05).name('line width peak'))
drift.add(gridGUI.add(settings, 'lineWidthDepth', 0, 1).step(0.01).name('width depth'))
drift.add(gridGUI.add(settings, 'linePeakGain', 0, 1.5).step(0.01).name('peak brightness'))
drift.add(gridGUI.add(settings, 'heightColor', 0, 1).step(0.01).name('colour by height'))
drift.add(gridGUI.add(settings, 'heightTint', 0, 1).step(0.01).name('height tint'))
gridGUI.add(settings, 'heightColorRange', 0.2, 3).step(0.05).name('height colour range')
gridGUI.add(settings, 'gridForm', ['auto'].concat(GRID_FORMS)).name('form')
gridGUI.add(settings, 'formMorph', 0, 20).step(0.5).name('form morph (s)')
gridGUI.add(settings, 'formHold', 0, 300).step(5).name('form hold (s)')
drift.add(gridGUI.add(settings, 'dotSize', 0.5, 8).step(0.1).name('dot size (px)'))
gridGUI.add(settings, 'shape3d', ['auto'].concat(GRID_SHAPES)).name('3D shape')
drift.add(gridGUI.add(settings, 'shapes3dAmount', 0, 1).step(0.01).name('3D shape amount'))
gridGUI.add(settings, 'shapeMorphTime', 0.5, 30).step(0.5).name('3D morph (s)')
const depthGUI = gui.addFolder('depth')
drift.add(depthGUI.add(settings, 'reflectionAmount', 0, 1).step(0.01).name('reflection'))
drift.add(depthGUI.add(settings, 'reflectionFade', 0, 12).step(0.1).name('reflection fade'))
depthGUI.add(settings, 'reflectionDepth', 0, 0.5).step(0.005).name('mirror depth')
drift.add(depthGUI.add(settings, 'reflectionBlur', 0, 4).step(0.05).name('reflection blur'))
depthGUI.add(settings, 'reflectionScale', 0.25, 1).step(0.05).name('reflection res')
drift.add(depthGUI.add(settings, 'dustAmount', 0, 2).step(0.01).name('dust'))
depthGUI.add(settings, 'dustDensity', 0, 1).step(0.01).name('dust density')
drift.add(depthGUI.add(settings, 'dustSize', 0.5, 10).step(0.1).name('dust size'))
drift.add(depthGUI.add(settings, 'dustSpeed', 0, 5).step(0.05).name('dust speed'))
drift.add(depthGUI.add(settings, 'dustTreble', 0, 4).step(0.05).name('dust treble'))
drift.add(depthGUI.add(settings, 'dustSparkle', 0, 4).step(0.05).name('dust sparkle'))
depthGUI.add(settings, 'dustSparkleShare', 0, 1).step(0.01).name('sparkle share')
drift.add(depthGUI.add(settings, 'dofAmount', 0, 1).step(0.01).name('depth of field'))
drift.add(depthGUI.add(settings, 'focusRadius', 0, 2).step(0.01).name('focus radius'))
drift.add(depthGUI.add(settings, 'dofFalloff', 0.05, 2).step(0.01).name('focus falloff'))
drift.add(depthGUI.add(settings, 'dofForeground', 0, 3).step(0.05).name('focus foreground'))
depthGUI.add(settings, 'dofMaxRadius', 1, 16).step(0.5).name('dof max (px)')
drift.add(depthGUI.add(settings, 'godRays', 0, 2).step(0.01).name('god rays'))
drift.add(depthGUI.add(settings, 'godRaysBase', 0, 1).step(0.01).name('rays base'))
drift.add(depthGUI.add(settings, 'godRaysKick', 0, 4).step(0.05).name('rays kick'))
drift.add(depthGUI.add(settings, 'godRaysDrop', 0, 4).step(0.05).name('rays drop'))
drift.add(depthGUI.add(settings, 'godRaysDecay', 0.8, 1).step(0.001).name('rays decay'), { amount: 0.008, absolute: true })
drift.add(depthGUI.add(settings, 'godRaysDensity', 0.05, 1).step(0.01).name('rays length'))
depthGUI.add(settings, 'godRaysSamples', 4, GODRAYS_MAX_SAMPLES).step(1).name('rays samples')
depthGUI.add(settings, 'godRaysThreshold', 0, 1).step(0.005).name('rays threshold')
depthGUI.close()
const timeGUI = gui.addFolder('time')
drift.add(timeGUI.add(settings, 'historyAmount', 0, 1).step(0.01).name('history'))
timeGUI.add(settings, 'historyLock', ['auto', 'on', 'off']).name('history lock')
timeGUI.add(settings, 'historySeconds', 4, 60).step(1).name('history span (s)')
drift.add(timeGUI.add(settings, 'historyHeight', 0, 1).step(0.01).name('history height'))
timeGUI.add(settings, 'historyStart', 0.5, 4).step(0.05).name('history start')
drift.add(timeGUI.add(settings, 'historyDepth', 1, 12).step(0.1).name('history depth'))
drift.add(timeGUI.add(settings, 'historyFloor', 0, 0.95).step(0.01).name('history floor'), { amount: 0.03, absolute: true })
drift.add(timeGUI.add(settings, 'historyBrightness', 0, 2).step(0.01).name('history brightness'))
drift.add(timeGUI.add(settings, 'historyOcclusion', 0, 1).step(0.01).name('history occlusion'), { amount: 0.05, absolute: true })
timeGUI.add(settings, 'historyBase', 0, 0.3).step(0.005).name('history base')
drift.add(timeGUI.add(settings, 'historyLineWidth', 0.25, 4).step(0.05).name('history line (px)'))
drift.add(timeGUI.add(settings, 'historyFade', 0.2, 5).step(0.05).name('history fade'))
drift.add(timeGUI.add(settings, 'historyFog', 0, 1).step(0.01).name('history fog'))
timeGUI.add({ mode: `${renderHistory.mode} ${renderHistory.rows}x${renderHistory.cols}` }, 'mode')
  .name('history buffer').disable()
drift.add(timeGUI.add(settings, 'sparksAmount', 0, 3).step(0.01).name('sparks'))
timeGUI.add(settings, 'sparksPerKick', 0, 64).step(1).name('sparks per kick')
drift.add(timeGUI.add(settings, 'sparksDrop', 0, 5).step(0.05).name('sparks drop boost'))
drift.add(timeGUI.add(settings, 'sparksSpeed', 0.1, 3).step(0.01).name('sparks speed'))
drift.add(timeGUI.add(settings, 'sparksSpread', 0, 1.5).step(0.01).name('sparks spread'))
drift.add(timeGUI.add(settings, 'sparksGravity', 0, 10).step(0.05).name('sparks gravity'))
drift.add(timeGUI.add(settings, 'sparksDrag', 0, 5).step(0.05).name('sparks drag'))
timeGUI.add(settings, 'sparksLife', 0.2, 4).step(0.05).name('sparks life (s)')
drift.add(timeGUI.add(settings, 'sparksStreak', 0, 0.2).step(0.005).name('sparks streak (s)'))
drift.add(timeGUI.add(settings, 'sparksWidth', 0.5, 6).step(0.05).name('sparks width (px)'))
timeGUI.add(settings, 'sparksMinPeak', 0, 1).step(0.01).name('sparks min peak')
timeGUI.close()
const percGUI = gui.addFolder('percussion')
drift.add(percGUI.add(settings, 'snareAmount', 0, 2).step(0.01).name('snare front'))
drift.add(percGUI.add(settings, 'snareWaveWidth', 0.03, 0.6).step(0.005).name('snare width'))
percGUI.add(settings, 'snareWaveTime', 0.1, 1.5).step(0.01).name('snare sweep (s)')
drift.add(percGUI.add(settings, 'snareLift', 0, 0.1).step(0.001).name('snare lift'))
drift.add(percGUI.add(settings, 'hatAmount', 0, 2).step(0.01).name('hat glints'))
percGUI.add(settings, 'hatShare', 0, 0.5).step(0.005).name('glint share')
percGUI.add(settings, 'hatGlintDecay', 0.03, 0.5).step(0.01).name('glint decay (s)')
drift.add(percGUI.add(settings, 'hatDust', 0, 3).step(0.01).name('hat dust'))
percGUI.add(settings, 'hatDustShare', 0, 0.5).step(0.005).name('hat dust share')
percGUI.close()
const wavesGUI = gui.addFolder('waves')
drift.add(wavesGUI.add(settings, 'waveAmount', 0, 0.2).step(0.001).name('wave height'))
wavesGUI.add(settings, 'waveSpeed', 0.1, 3).step(0.05).name('wave speed')
wavesGUI.add(settings, 'waveDamping', 0.1, 5).step(0.05).name('wave damping')
drift.add(wavesGUI.add(settings, 'kickImpulse', 0, 1).step(0.01).name('kick impulse'))
drift.add(wavesGUI.add(settings, 'snareImpulse', 0, 1).step(0.01).name('snare impulse'))
drift.add(wavesGUI.add(settings, 'waveBass', 0, 2).step(0.01).name('bass drive'))
wavesGUI.add({ mode: `${renderWaves.mode} ${WAVE_SIZE}²` }, 'mode').name('wave buffer').disable()
wavesGUI.close()
const lightGUI = gui.addFolder('light')
drift.add(lightGUI.add(settings, 'lightAmount', 0, 2).step(0.01).name('light'))
drift.add(lightGUI.add(settings, 'specular', 0, 2).step(0.01))
drift.add(lightGUI.add(settings, 'rimLight', 0, 2).step(0.01).name('rim light'))
drift.add(lightGUI.add(settings, 'iridescence', 0, 1).step(0.01))
drift.add(lightGUI.add(settings, 'waveRelief', 0, 20).step(0.1).name('wave relief'))
lightGUI.add(settings, 'lightOrbit', 0, 0.5).step(0.005).name('light orbit (rad/s)')
lightGUI.add(settings, 'lightElevation', 0.05, 1.5).step(0.01).name('light elevation')
lightGUI.close()
const fogGUI = gui.addFolder('fog')
drift.add(fogGUI.add(settings, 'fogAmount', 0, 1).step(0.01))
drift.add(fogGUI.add(settings, 'fogStart', -3, 3).step(0.05))
drift.add(fogGUI.add(settings, 'fogEnd', -3, 4).step(0.05))
drift.add(fogGUI.add(settings, 'fogDim', 0, 1).step(0.01))
drift.add(fogGUI.add(settings, 'volFogAmount', 0, 1.5).step(0.01).name('ground fog'))
drift.add(fogGUI.add(settings, 'volFogHeight', 0.05, 1.5).step(0.01).name('fog height'))
drift.add(fogGUI.add(settings, 'volFogNoise', 0, 1).step(0.01).name('fog wisps'))
fogGUI.close()
const paletteGUI = gui.addFolder('palette')
paletteGUI.add(palette.settings, 'crossfade', 0, 10).step(0.1)
drift.add(paletteGUI.add(palette.settings, 'drift', 0, 0.3).step(0.005))
drift.add(paletteGUI.add(palette.settings, 'driftSpeed', 0, 2).step(0.01))
drift.add(paletteGUI.add(palette.settings, 'driftEnergy', 0, 3).step(0.01))
drift.add(paletteGUI.add(palette.settings, 'energyShift', 0, 0.5).step(0.01))
paletteGUI.close()
const postGUI = gui.addFolder('post')
drift.add(postGUI.add(settings, 'exposure', 0.1, 3).step(0.01))
postGUI.add(settings, 'tonemapper', ['agx', 'aces']).name('tone mapping')
postGUI.add(settings, 'agxLook', Object.keys(AGX_LOOKS)).name('agx look')
drift.add(postGUI.add(settings, 'agxLookAmount', 0, 1).step(0.01).name('agx look amount'), { amount: 0.05, absolute: true })
drift.add(postGUI.add(settings, 'agxWhite', 0.9, 1.2).step(0.005).name('agx white'), { amount: 0.01, absolute: true })
postGUI.add(settings, 'aa', ['taa', 'fxaa', 'off']).name('anti-aliasing')
  .onChange(() => renderTaa.reset())
postGUI.add(settings, 'taaHistory', 0, 0.98).step(0.01).name('taa history')
postGUI.add(settings, 'taaJitter', 0, 2).step(0.05).name('taa jitter (px)')
postGUI.add(settings, 'taaSamples', [4, 8, 16]).name('taa samples')
postGUI.add(settings, 'taaClip', 0, 1).step(0.01).name('taa clipping')
postGUI.add(settings, 'taaReproject').name('taa reproject')
drift.add(postGUI.add(settings, 'vignette', 0, 1).step(0.01))
drift.add(postGUI.add(settings, 'vignetteStart', 0, 0.95).step(0.01))
postGUI.add(settings, 'chromaticAberration', 0, 0.02).step(0.0005)
drift.add(postGUI.add(settings, 'chromaticKick', 0, 0.04).step(0.0005))
drift.add(postGUI.add(settings, 'grain', 0, 0.15).step(0.005))
postGUI.add(display, 'maxPixelRatio', 0.5, 3).step(0.25).onChange(refit)
postGUI.add(quality, 'auto').name('auto quality').onChange(() => {
  governor.slow = governor.fast = 0
  refit()
})
postGUI.add(quality, 'level', 0, QUALITY_MAX_LEVEL).step(1).name('quality drop').listen().disable()
postGUI
  .add({ buffers: hdrInfo.hdr ? hdrInfo.type : 'uint8 (no HDR)' }, 'buffers')
  .disable()
postGUI.close()
// cinematic look: halation, anamorphic flares, lens dirt, section grading
const cinemaGUI = gui.addFolder('cinema')
drift.add(cinemaGUI.add(settings, 'halation', 0, 1).step(0.01))
drift.add(cinemaGUI.add(settings, 'flares', 0, 3).step(0.01))
drift.add(cinemaGUI.add(settings, 'flaresBase', 0, 1).step(0.01).name('flares base'))
drift.add(cinemaGUI.add(settings, 'flaresKick', 0, 4).step(0.05).name('flares kick'))
drift.add(cinemaGUI.add(settings, 'flaresDrop', 0, 4).step(0.05).name('flares drop'))
drift.add(cinemaGUI.add(settings, 'flareLength', 0.25, 4).step(0.05).name('flare length'))
cinemaGUI.add(settings, 'flareThreshold', 0, 2).step(0.01).name('flare threshold')
cinemaGUI.add(settings, 'flarePasses', 1, FLARES_MAX_PASSES).step(1).name('flare passes')
drift.add(cinemaGUI.add(settings, 'lensDirt', 0, 3).step(0.01).name('lens dirt'))
cinemaGUI.add(settings, 'grading', 0, 1).step(0.01).name('section grading')
// not drifted: every move of the amount rebuilds and re-uploads the 32^3
// LUT on the CPU (render-lut), and the section weights already vary it
cinemaGUI.add(settings, 'lutAmount', 0, 1).step(0.01).name('section LUT')
// per-section grading (SECTION_LOOK); not drifted: groove must stay the
// identity, and the others are already small offsets
const gradingGUI = cinemaGUI.addFolder('section grading')
for (const name of SECTIONS) {
  const row = SECTION_LOOK[name]
  gradingGUI.add(row, 'lift', -0.1, 0.1).step(0.001).name(`${name} lift`)
  gradingGUI.add(row, 'gamma', 0.5, 2).step(0.01).name(`${name} gamma`)
  gradingGUI.add(row, 'gain', 0.5, 1.5).step(0.01).name(`${name} gain`)
  gradingGUI.add(row, 'sat', 0, 2).step(0.01).name(`${name} saturation`)
  gradingGUI.add(row, 'warmth', -1, 1).step(0.01).name(`${name} warmth`)
}
gradingGUI.close()
cinemaGUI.close()
const cameraGUI = gui.addFolder('camera')
cameraGUI.add(camera.settings, 'roam')
cameraGUI.add(camera.settings, 'shots').name('shot switching')
cameraGUI.add(settings, 'cameraShot', ['auto'].concat(CAMERA_SHOTS)).name('shot')
cameraGUI.add(camera.settings, 'shotTransition', 0, 20).step(0.5).name('shot transition (s)')
cameraGUI.add(settings, 'shotHold', 0, 300).step(5).name('shot hold (s)')
cameraGUI.add(settings, 'dropCuts').name('drop cuts')
cameraGUI.add(settings, 'cutEveryBars', [1, 2, 4, 8]).name('cut every (bars)')
cameraGUI.add(camera.settings, 'cutVariation', 0, 1).step(0.05).name('cut variation')
cameraGUI.add(settings, 'cutConfidence', 0, 1).step(0.01).name('cut bpm confidence')
cameraGUI.add(settings, 'cutMinDrop', 0, 1).step(0.01).name('cut min drop')
cameraGUI.add(camera.settings, 'lookAhead', 0, 2).step(0.05).name('look past centre')
// adaptive framing: the roaming path dollies / re-centres so the lit fabric
// is framed like each shot frames the whole fabric (framingFill 0.8; higher
// = the lit part fills more, closer), within per-shot bounds (camera.js)
cameraGUI.add(camera.settings, 'autoFraming').name('auto framing')
drift.add(cameraGUI.add(camera.settings, 'framingFill', 0.3, 1.2).step(0.01).name('framing fill'), { amount: 0.04, absolute: true })
cameraGUI.add(camera.settings, 'framingSpeed', 1, 20).step(0.5).name('framing speed (s)')
drift.add(cameraGUI.add(camera.settings, 'roamSpeed', 0, 0.5).step(0.002).name('roam speed'))
drift.add(cameraGUI.add(camera.settings, 'drift', 0, 3).step(0.05))
cameraGUI.add(camera.settings, 'resumeDelay', 1, 30).step(0.5).name('resume after (s)')
cameraGUI.add(camera.settings, 'resumeDuration', 0.5, 10).step(0.1).name('resume ease (s)')
drift.add(cameraGUI.add(settings, 'cameraKick', 0, 0.2).step(0.005).name('kick nudge'))
cameraGUI.add(camera.settings, 'nudgeFrequency', 0.5, 6).step(0.1).name('nudge freq')
cameraGUI.add(camera.settings, 'nudgeDamping', 0.2, 1.5).step(0.05).name('nudge damping')
cameraGUI.close()
gui.add(settings, 'motionBlur')
gui.add(settings, 'introDuration', 0.1, 8).step(0.1).name('intro (s)')
drift.add(gui.add(settings, 'motionBlurAmount', 0.01, 1).step(0.01))

function setup () {
  const rand = new Alea(settings.seed)
  points = []

  renderGrid = createRenderGrid(regl, settings, { segments: settings.gridSegments })

  // fill up the points list with the frequency-tracking nodes: several
  // points per log band, low bands pulled toward the centre
  const bandCount = features.bandCount
  const perBand = Math.max(1, settings.pointsPerBand | 0)
  const trackedCount = bandCount * perBand
  for (let q = 0; q < trackedCount; q++) {
    const mag = Math.pow(rand(), 1 - q / trackedCount) * 0.9
    const rads = rand() * Math.PI * 2
    const position = [Math.cos(rads) * mag, Math.sin(rads) * mag]
    const id = points.length
    const point = createPoint(id, position)
    point.band = Math.floor(q / perBand)
    points.push(point)
  }

  while (points.length < settings.points) {
    points.push(createPoint(points.length, [rand() * 2 - 1, rand() * 2 - 1]))
  }

  function createPoint (id, position) {
    return {
      position: position,
      id: id,
      neighbors: new Set() // gonna fill this up with the results of delaunay
    }
  }

  const n = points.length
  pointBand = new Int16Array(n).fill(-1)
  pointPan = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    if (points[i].band !== undefined) pointBand[i] = points[i].band
    // soft crossover around the centre line, no seam between channels
    pointPan[i] = Math.max(-1, Math.min(1, points[i].position[0] / 0.25))
  }
  springValue = new Float64Array(n)
  springLast = new Float64Array(n)
  springDest = new Float64Array(n)
  springPeek = new Float64Array(n)
  // argument order of the old createSpring(dampening * stiffness, stiffness)
  springStiffness = settings.dampening * settings.stiffness
  springDamping = settings.stiffness

  delaunay = new Delaunator(points.map((pt) => pt.position))
  for (let j = 0; j < delaunay.triangles.length; j += 3) {
    const pt1 = delaunay.triangles[j]
    const pt2 = delaunay.triangles[j + 1]
    const pt3 = delaunay.triangles[j + 2]

    points[pt1].neighbors.add(pt2)
    points[pt1].neighbors.add(pt3)
    points[pt2].neighbors.add(pt1)
    points[pt2].neighbors.add(pt3)
    points[pt3].neighbors.add(pt1)
    points[pt3].neighbors.add(pt2)
  }

  points.forEach((pt) => {
    pt.neighbors = shuffle(Array.from(pt.neighbors)).slice(
      0,
      settings.connectedNeighbors
    )
  })

  // one vertex per point (x, y, value), drawn through an index buffer of
  // the delaunay triangles; only the values change from frame to frame
  positions = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    positions[i * 3] = points[i].position[0]
    positions[i * 3 + 1] = points[i].position[1]
  }
  if (positionsBuffer) positionsBuffer.destroy()
  positionsBuffer = regl.buffer({ usage: 'dynamic', type: 'float', data: positions })
  if (fabricElements) fabricElements.destroy()
  // uint16 indices (WebGL1 core) as long as the point count allows it
  const indices = n <= 65536
    ? new Uint16Array(delaunay.triangles)
    : new Uint32Array(delaunay.triangles)
  fabricElements = regl.elements({
    data: indices,
    primitive: 'triangles',
    type: n <= 65536 ? 'uint16' : 'uint32'
  })

  renderFrequencies = regl({
    vert: `
      attribute vec3 position;

      varying vec4 fragColor;

      void main() {
        float actualIntensity = position.z * 1.2;
        fragColor = vec4(vec3(actualIntensity), 1);
        gl_Position = vec4(position.xy, 0, 1);
      }
    `,
    frag: `
      precision highp float;
      varying vec4 fragColor;
      void main() {
        gl_FragColor = fragColor;
      }
    `,
    attributes: {
      position: positionsBuffer
    },
    elements: fabricElements
  })
}

// the value a spring would reach after one more step (spring.tick(1, false))
function peekSpring (i) {
  const v = springValue[i]
  const vel = v - springLast[i]
  return v + vel + (springDest[i] - v) * springStiffness - vel * springDamping
}

function update () {
  const bands = features.bands
  const bandsL = features.bandsL
  const bandsR = features.bandsR
  const width = Math.min(Math.max(settings.stereoWidth, 0), 1)
  const n = points.length
  const freqPow = settings.freqPow
  const neighborWeight = settings.neighborWeight
  // log bands put most points in the lows/mids, where music always has
  // energy: cut a floor so the fabric keeps dark areas between the peaks
  const contrast = Math.min(settings.contrast, 0.95)
  // every point's look-ahead value before this frame's steps
  for (let i = 0; i < n; i++) springPeek[i] = peekSpring(i)

  for (let i = 0; i < n; i++) {
    const pt = points[i]
    let value = 0
    const band = pointBand[i]
    if (band >= 0) {
      // left half follows the left channel, right half the right one,
      // blended toward mono by stereoWidth (identical for mono sources)
      const mono = bands[band]
      const pan = pointPan[i] * width
      const side = pan < 0 ? bandsL[band] : bandsR[band]
      const level = mono + Math.abs(pan) * (side - mono)
      const b = Math.max(0, level - contrast) / (1 - contrast)
      value = Math.pow(b, freqPow)
    }
    const neighbors = pt.neighbors
    const count = neighbors.length
    let neighborSum = 0
    for (let k = 0; k < count; k++) neighborSum += springPeek[neighbors[k]]
    const neighborAverage = count ? neighborSum / count : 0
    value = Math.max(value, neighborAverage * neighborWeight)

    // updateValue(value) + tick(): points processed later in this loop see
    // this one's new look-ahead, exactly as with the per-object springs
    springDest[i] = value
    const next = peekSpring(i)
    springLast[i] = springValue[i]
    springValue[i] = next
    springPeek[i] = peekSpring(i)
  }

  for (let i = 0; i < n; i++) positions[i * 3 + 2] = springPeek[i]
  positionsBuffer.subdata(positions)
}

// the highest points of the fabric this frame (after update()): world
// [x, y, value] of up to PEAK_COUNT points above minValue, best first
const PEAK_COUNT = 12
const peakList = []
for (let i = 0; i < PEAK_COUNT; i++) peakList.push([0, 0, 0])
const peakSources = [] // reused: the found peaks, as spark sources [x, y, z]
function findPeaks (minValue) {
  let found = 0
  const n = points ? points.length : 0
  for (let i = 0; i < n; i++) {
    const v = positions[i * 3 + 2]
    if (!(v > minValue)) continue // also skips NaN
    if (found === PEAK_COUNT && v <= peakList[PEAK_COUNT - 1][2]) continue
    // insertion into the sorted list (descending)
    let j = Math.min(found, PEAK_COUNT - 1)
    while (j > 0 && peakList[j - 1][2] < v) {
      const t = peakList[j]
      peakList[j] = peakList[j - 1]
      peakList[j - 1] = t
      j--
    }
    // peakList[j] is now the slot to overwrite (the smallest, or a free one)
    peakList[j][0] = positions[i * 3]
    peakList[j][1] = positions[i * 3 + 1]
    peakList[j][2] = v
    if (found < PEAK_COUNT) found++
  }
  return found
}

// Snare accents (the grid's front and the waves' line), rate limited: a
// 16th-note snare roll or a clap pattern fires onSnare ~8 times a second,
// and a full-strength sweep on each, alternating sides, strobes. Hits closer
// than SNARE_MIN_GAP to the last accepted one are ignored, the rest are
// weakened when they follow closely; the sweep only alternates sides when
// hits are spaced, so a roll reads as one direction. One side for both
// effects, so they read as one event.
const SNARE_MIN_GAP = 0.25 // s
const snareAccent = { fire: false, strength: 0, side: 1, last: -Infinity }
function stepSnareAccent (time) {
  snareAccent.fire = false
  if (!features.onSnare || !Number.isFinite(time)) return
  const gap = time - snareAccent.last
  // a seek backwards (gap < 0) counts as spaced
  if (gap >= 0 && gap < SNARE_MIN_GAP) return
  const x = gap >= 0 ? Math.min(Math.max((gap - SNARE_MIN_GAP) / 0.35, 0), 1) : 1
  snareAccent.strength = 0.5 + 0.5 * x * x * (3 - 2 * x)
  if (!(gap >= 0 && gap < 0.35)) snareAccent.side = -snareAccent.side
  snareAccent.last = time
  snareAccent.fire = true
}

// smoothed amount of the history landscape (sections / lock)
let historyLevel = 0
// the fabric's bounding volume for the history pass (render-history
// gridBox: half side at the top, lowest and highest z, centre z, half side
// at the bottom), refreshed per frame
const historyGridBox = [1.02, 0, 0.35, 0, 1.02]

// Waves, per frame: impulses from this frame's onsets, the bass drive, and
// the quality tier (resolution / substeps: full up to level 1, 3/4 at 2-3,
// 1/2 at 4-5, off at 6). Off with prefers-reduced-motion (the waves are
// nothing but motion), when wave height is 0, or when the grid shader has
// no texture unit left for the wave map.
const waveState = { bassSlow: 0 }
const GOLDEN_ANGLE = 2.39996323
function updateWaves (dt, q, intro, reducedMotion) {
  const enabled = renderGrid.wavesSupported && renderWaves.supported &&
    settings.waveAmount > 1e-4 && !reducedMotion && q < 6
  // bass drive: the change of the bass against its own ~0.6 s average, so
  // a steady (or silent) bass pushes nothing and the fabric settles
  const bass = Number.isFinite(features.bass) ? features.bass : 0
  waveState.bassSlow += (bass - waveState.bassSlow) * (1 - Math.exp(-Math.min(Math.max(dt, 0), 0.1) / 0.6))
  const drive = settings.waveBass * 4 * Math.min(Math.max(bass - waveState.bassSlow, -0.25), 0.25) * intro
  if (enabled && intro > 0.3) {
    if (features.onKick && settings.kickImpulse > 0) {
      // the downbeat drops at the centre, the other beats on a ring
      // (golden angle per beat: never twice the same spot in a row)
      const beat = Math.floor(features.beat || 0)
      let x = 0
      let y = 0
      if (beat % 4 !== 0) {
        const a = beat * GOLDEN_ANGLE + (Number(settings.seed) || 0)
        x = Math.cos(a) * 0.42
        y = Math.sin(a) * 0.42
      }
      renderWaves.kick(x, y, settings.kickImpulse)
    }
    if (snareAccent.fire && settings.snareImpulse > 0) {
      // a line along the view direction, off-centre on the side the grid's
      // snare front starts from (shared side, see stepSnareAccent): its
      // wave runs sideways, in the front's direction
      const v = camera.getMatrix()
      const rx = Number.isFinite(v[0]) ? v[0] : 1
      const ry = Number.isFinite(v[4]) ? v[4] : 0
      const len = Math.hypot(rx, ry) || 1
      const s = -snareAccent.side
      renderWaves.snare((rx / len) * 0.38 * s, (ry / len) * 0.38 * s, -ry / len, rx / len,
        settings.snareImpulse * snareAccent.strength)
    }
  }
  const full = WAVE_SIZE
  return renderWaves.update({
    enabled,
    dt,
    speed: settings.waveSpeed,
    damping: settings.waveDamping,
    drive,
    size: q >= 4 ? full / 2 : q >= 2 ? Math.round(full * 0.75) : full,
    maxSteps: q >= 4 ? 2 : q >= 2 ? 3 : 4,
    force: warmingUp
  })
}

// Key light of the fabric: a direction slowly orbiting around the vertical
// at settings.lightElevation, so highlights wander over the relief instead
// of sitting in one spot for a whole mix. Frozen with prefers-reduced-motion
// (the light stays where it is). The phase starts from the seed.
const light = { phase: null, dir: [0, 0, 1] }
function updateLight (dt, reducedMotion) {
  if (light.phase === null) light.phase = (Number(settings.seed) || 0) * 1.7 + 0.8
  if (!reducedMotion) light.phase += Math.min(Math.max(dt || 0, 0), 0.1) * (settings.lightOrbit || 0)
  if (!Number.isFinite(light.phase)) light.phase = 0
  light.phase %= Math.PI * 2
  const el = Math.min(Math.max(Number(settings.lightElevation) || 0, 0.02), 1.55)
  light.dir[0] = Math.cos(light.phase) * Math.cos(el)
  light.dir[1] = Math.sin(light.phase) * Math.cos(el)
  light.dir[2] = Math.sin(el)
  return light.dir
}

// Volumetric ground fog (render-fog), per frame: the eased level (amount x
// the section's fog column, 0 from governor level 4), the slow drift of
// the wisps and the haze colours from the palette. The level clears fast
// (0.7 s, the drop blows it away) and gathers slowly (3 s), and the
// governor or the slider never pop it. Reduced motion: the wisps hold
// still (no drift, no evolution).
const fogLook = {
  level: 0,
  offset: [0, 0, 0], // noise drift (xy) and evolution (z), in noise cells
  wind: 0, // direction of the slowly turning wind (rad)
  base: [0, 0, 0], // linear, dark
  light: [0, 0, 0], // linear, toward the key light / ray source
  tmp: [0, 0, 0]
}
const FOG_NOISE_SCALE = 1.6 // noise cells per world unit (~3 wisps across the fabric)
// linearised palette colour at t, pulled 30% toward grey (the haze is a
// tint, never a saturated colour) and scaled to the luminance lum
function fogColor (out, t, lum) {
  const c = palette.evaluate(t, fogLook.tmp)
  for (let i = 0; i < 3; i++) c[i] = Math.pow(Math.max(c[i], 1e-4), 2.2)
  const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  const k = lum / Math.max(l, 1e-4)
  for (let i = 0; i < 3; i++) out[i] = Math.min(1, (c[i] * 0.7 + l * 0.3) * k)
  return out
}
function updateFog (dt, q, reducedMotion) {
  dt = Math.min(Math.max(dt || 0, 0), 0.1)
  const target = q >= 4 ? 0 : Math.max(0, Number(settings.volFogAmount) || 0) * sectionMix('fog')
  const tau = target < fogLook.level ? 0.7 : 3
  fogLook.level += (target - fogLook.level) * (1 - Math.exp(-dt / tau))
  if (!Number.isFinite(fogLook.level)) fogLook.level = 0
  if (!reducedMotion) {
    fogLook.wind = (fogLook.wind + dt * 0.013) % (Math.PI * 2)
    const speed = 0.05 * FOG_NOISE_SCALE // 0.05 world units / s
    fogLook.offset[0] += Math.cos(fogLook.wind) * speed * dt
    fogLook.offset[1] += Math.sin(fogLook.wind) * speed * dt
    fogLook.offset[2] += 0.06 * dt
    // the noise is periodic: wrapping keeps it seamless and small (mediump;
    // render-fog wraps the eye's part with it)
    for (let i = 0; i < 3; i++) {
      fogLook.offset[i] %= FOG_NOISE_PERIOD
      if (!Number.isFinite(fogLook.offset[i])) fogLook.offset[i] = 0
    }
  }
  fogColor(fogLook.base, 0.15, 0.012)
  fogColor(fogLook.light, 0.85, 0.045)
  return fogLook.level
}

// 3D shape of the fabric, per frame, after the director picked it: steps
// the eased morph, eases the amount (the slider, its drift, and the
// governor's last level, which flattens the fabric slowly instead of
// popping), then derives the effective weights, the dome's breathing, the
// torus spin and the camera framing. Reduced motion: no breathing, no spin.
const shapeLook = {
  amount: 0, // eased settings.shapes3dAmount
  weights: [0, 0, 0, 0], // effective tunnel, dome, sphere, torus
  params: [0.55, 0], // dome curvature (rad / unit), torus spin (rad)
  breath: 0, // phase of the dome's breathing
  frame: [0, 0, 1], // look-at z, eye rise, path radius
  center: [0, 0, 0], // the shape's centre (fog, DoF focus, TAA plane)
  total: 0, // sum of the effective weights (0 = flat)
  point: [0, 0, 0] // reused by shapePoint
}
const DOME_CURVE = 0.55
function updateShapes (dt, q, reducedMotion) {
  dt = Math.min(Math.max(dt || 0, 0), 0.1)
  renderGrid.stepShape(dt)
  const target = q >= 6 ? 0 : Math.min(Math.max(Number(settings.shapes3dAmount) || 0, 0), 1)
  // amount changes as slowly as a morph (a third of it as time constant)
  const tau = Math.max(0.5, shapeMorphTime() / 3)
  shapeLook.amount += (target - shapeLook.amount) * (1 - Math.exp(-dt / tau))
  if (!Number.isFinite(shapeLook.amount)) shapeLook.amount = 0
  if (shapeLook.amount < 1e-4 && target === 0) shapeLook.amount = 0
  const w = shapeWeights(shapeLook.weights, shapeLook.amount)
  shapeLook.total = w[0] + w[1] + w[2] + w[3]
  if (!reducedMotion) {
    // the dome breathes (+-10 % of its curvature, ~12 s a breath) and the
    // ring turns (~100 s a turn); both only show on their shape
    shapeLook.breath = (shapeLook.breath + dt * (Math.PI * 2 / 12)) % (Math.PI * 2)
    shapeLook.params[1] = (shapeLook.params[1] + dt * 0.06) % (Math.PI * 2)
  }
  shapeLook.params[0] = DOME_CURVE * (1 + 0.1 * Math.sin(shapeLook.breath))
  shapeFraming(shapeLook.frame, w)
  shapeLook.center[2] = shapeLook.frame[0]
  camera.setFrame(shapeLook.frame[0], shapeLook.frame[1], shapeLook.frame[2])
  // only the roaming path is framed: no work while it is off or while the
  // user holds the camera
  const framingOn = camera.settings.autoFraming && camera.getState() !== 'user'
  if (framingOn) updateFramingPoints(dt, !framingWasOn)
  framingWasOn = framingOn
}

// Sample points of the fabric for the camera's adaptive framing. The whole
// base plane is not what reads on screen: flat, quiet parts of the fabric
// are nearly black (and fogged on the far side), the music lights a region
// that is often much smaller (the low bands sit near the centre). So the
// plane is binned (8 x 8 cells over [-1, 1]^2) and each cell keeps a slow
// envelope of its highest point (rises in ~0.7 s, falls in ~5 s: beats
// never move it). Cells above a fraction of the brightest one are "lit";
// four points inside each (at +-0.3 of the cell: the corners would pad the
// box by half a cell of dark fabric), on the current 3D shape (shapePoint),
// at the floor and lifted by the cell's envelope height, are the points
// the camera frames. Nothing lit (silence, intro): the whole plane. A 5 x 5
// lattice of the whole plane at the floor is the reference the camera
// compares them with (each shot's own framing of the whole fabric). At most
// 537 shapePoint calls a frame (usually far fewer).
const FRAMING_BINS = 8
const framingAct = new Float32Array(FRAMING_BINS * FRAMING_BINS)
const framingNow = new Float32Array(FRAMING_BINS * FRAMING_BINS)
// cells x 4 points x 2 layers x xyz
const framingPoints = new Float32Array(FRAMING_BINS * FRAMING_BINS * 4 * 2 * 3)
const FRAMING_REF = 5 // reference lattice, per side
const framingRef = new Float32Array(FRAMING_REF * FRAMING_REF * 3)
const FRAMING_LIT = 0.25 // fraction of the brightest cell that counts as lit
let framingWasOn = false
// restart: the envelopes start from the current heights (after the framing
// was off or the user held the camera, the stored ones are stale)
function updateFramingPoints (dt, restart) {
  const B = FRAMING_BINS
  framingNow.fill(0)
  const n = points ? points.length : 0
  for (let i = 0; i < n; i++) {
    const v = positions[i * 3 + 2]
    if (!(v > 0)) continue // also skips NaN
    const bx = Math.min(B - 1, Math.max(0, Math.floor((positions[i * 3] + 1) * 0.5 * B)))
    const by = Math.min(B - 1, Math.max(0, Math.floor((positions[i * 3 + 1] + 1) * 0.5 * B)))
    const c = by * B + bx
    if (v > framingNow[c]) framingNow[c] = v
  }
  const up = restart ? 1 : 1 - Math.exp(-dt / 0.7)
  const down = restart ? 1 : 1 - Math.exp(-dt / 5)
  let top = 0
  for (let c = 0; c < B * B; c++) {
    const x = Math.min(framingNow[c], 2)
    const a = framingAct[c]
    framingAct[c] = a + (x - a) * (x > a ? up : down)
    if (!Number.isFinite(framingAct[c])) framingAct[c] = 0
    if (framingAct[c] > top) top = framingAct[c]
  }
  const all = !(top > 0.03)
  const lit = top * FRAMING_LIT
  // heights as the grid draws them (freq map = value x 1.2, clamped)
  const hScale = Math.max(0, Number(settings.gridMaxHeight) || 0) * sectionMix('height')
  const cell = 2 / B
  const p = shapeLook.point
  let k = 0
  for (let c = 0; c < B * B; c++) {
    const act = framingAct[c]
    if (!all && !(act >= lit)) continue
    const cx = ((c % B) + 0.5) * cell - 1
    const cy = (Math.floor(c / B) + 0.5) * cell - 1
    const lift = Math.min(1, act * 1.2) * hScale
    for (let q = 0; q < 4; q++) {
      // the whole plane (nothing lit): its outer corners, so the box is
      // the full fabric
      const o = all ? 0.5 : 0.3
      const x = cx + ((q & 1) ? o : -o) * cell
      const y = cy + ((q & 2) ? o : -o) * cell
      for (let layer = 0; layer < 2; layer++) {
        shapePoint(p, x, y, layer ? lift : 0, shapeLook.weights, shapeLook.params)
        framingPoints[k++] = p[0]
        framingPoints[k++] = p[1]
        framingPoints[k++] = p[2]
      }
    }
  }
  let r = 0
  for (let j = 0; j < FRAMING_REF; j++) {
    for (let i = 0; i < FRAMING_REF; i++) {
      shapePoint(p, (2 * i) / (FRAMING_REF - 1) - 1, (2 * j) / (FRAMING_REF - 1) - 1, 0,
        shapeLook.weights, shapeLook.params)
      framingRef[r++] = p[0]
      framingRef[r++] = p[1]
      framingRef[r++] = p[2]
    }
  }
  camera.setFramingPoints(framingPoints, k / 3,
    Math.max(1, canvas.width) / Math.max(1, canvas.height), framingRef, r / 3)
}

// projection and view are computed once per frame in renderFrame (the TAA
// pass needs the unjittered ones, the scene gets the jittered projection)
const frameProjection = new Float32Array(16)
const sceneProjection = new Float32Array(16)
const frameView = new Float32Array(16)
const mirrorProps = {} // reused props of the reflection draw
const renderGlobals = regl({
  uniforms: {
    projection: () => sceneProjection,
    view: () => frameView,
    time: ({ time }) => time
  }
})

const renderColoredQuad = regl({
  vert: `
    precision highp float;
    attribute vec2 position;
    void main() {
      gl_Position = vec4(position, 0, 1);
    }
  `,
  frag: `
    precision highp float;
    uniform vec4 color;
    void main () {
      gl_FragColor = color;
    }
  `,
  depth: { enable: false },
  blend: {
    enable: true,
    // alpha is reset to 0 rather than accumulated: in a half-float buffer
    // an ever-growing alpha would eventually overflow to Infinity
    func: {
      srcRGB: 'src alpha',
      srcAlpha: 0,
      dstRGB: 'one minus src alpha',
      dstAlpha: 0
    },
    equation: {
      rgb: 'add',
      alpha: 'add'
    }
  },
  uniforms: {
    color: regl.prop('color')
  },
  attributes: {
    position: [-1, -1, -1, 4, 4, -1]
  },
  count: 3,
  primitive: 'triangles'
})

// screen uv of the world point (0, 0, z) through view and projection, and
// whether it is in front of the camera; also the camera height (eye z)
const frameCenter = { uv: [0.5, 0.5], visible: 1, eyeZ: 1 }
function updateFrameCenter (proj, view, z) {
  // clip = P * V * (0, 0, z, 1), column-major
  let cx = 0
  let cy = 0
  let cw = 0
  for (let r = 0; r < 4; r++) {
    const v = view[8 + r] * z + view[12 + r] // view-space component r
    cx += proj[r * 4] * v
    cy += proj[r * 4 + 1] * v
    cw += proj[r * 4 + 3] * v
  }
  if (cw > 1e-4) {
    frameCenter.uv[0] = Math.min(Math.max((cx / cw) * 0.5 + 0.5, -1), 2)
    frameCenter.uv[1] = Math.min(Math.max((cy / cw) * 0.5 + 0.5, -1), 2)
  } else {
    frameCenter.uv[0] = 0.5
    frameCenter.uv[1] = 0.5
  }
  // fades out as the centre gets close to / behind the camera plane
  frameCenter.visible = Math.min(1, Math.max(0, (cw - 0.05) / 0.3))
  // eye = -R^T t
  frameCenter.eyeZ = -(view[8] * view[12] + view[9] * view[13] + view[10] * view[14])
}

// motionBlurAmount the reflection / dust brightness was tuned at
const ADDITIVE_LOOK_FADE = 0.45
// flare intensity below which the flare passes are skipped (barely visible)
const FLARES_MIN = 0.02

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

// ---- legibility: auto exposure + glow back-off (settings.autoExposure) ----
// The meter (render-meter) is drawn every few frames into a GPU-side time
// average of its cells (time constant BRIGHT_TAU) and read back rarely, at
// the start of a frame. `bright` is the linear luminance of the scene
// (scaled by the exposure) in the brightest part of the frame: the mean of
// the 95th and 98th percentiles of the cells' means, so a few px of crest do
// not count, a lit area of a few % of the frame does. Each cell is a mean
// over ~20x20 px: thin lines on black average out with their black gaps and
// stay low, a dense lit mass does not.
//
// The meter sees the scene only, before bloom, god rays, halation and the
// exposure, i.e. none of the layers its outputs change: no feedback loop
// through them (the motion-blur trails are in the scene and do get shorter
// as the image saturates; the hysteresis below absorbs that residual loop).
//
// On loud grooves the instantaneous level swings with every kick, so the
// average spans several beats (BRIGHT_TAU): the outputs follow the groove's
// level, not each kick (no pumping, kicks keep flashing).
const BRIGHT_TAU = 1.8 // s, symmetric GPU average of the meter cells
const METER_READ_PERIOD = 24 // frames between readbacks (~0.4 s at 60 fps)
const METER_READ_PERIOD_SLOW = 60 // ... when the frame time is over budget
const SAT_LO = 0.15 // bright level where the glow layers start backing off
const SAT_HI = 0.5 // ... and where they reach the full legibility amount
// hysteresis: the saturation target only falls once bright has dropped
// SAT_HYST below the level that raised it, so a residual loop (shorter
// trails -> lower meter -> longer trails) cannot cycle
const SAT_HYST = 0.06
const AE_KEY = 0.3 // bright level the auto exposure brings a saturated frame back toward
// fraction of the log excess corrected (1 = all of it): partial, a loud
// passage must still look louder; the glow back-off does most of the
// legibility work, the exposure only keeps the cores off the shoulder
const AE_SLOPE = 0.6
// the auto exposure only ever darkens: quiet and near-black passages keep
// their look exactly
const AE_MIN_EV = -1.5
// asymmetric easing on the already averaged level, in seconds: down within
// ~1-2 s, back up more slowly
const AE_TAU_DOWN = 1.1
const AE_TAU_UP = 3
const SAT_TAU_UP = 0.8
const SAT_TAU_DOWN = 2.5
const ease = (x, target, dt, tau) => x + (target - x) * (1 - Math.exp(-dt / tau))
// reads the meter (before this frame draws anything) and eases the outputs
function updateLegibility (dt, intro) {
  const d = Math.min(Math.max(dt || 0, 0), 0.1)
  const L = legibility
  L.sinceRead++
  const period = governor.ema > FRAME_BUDGET ? METER_READ_PERIOD_SLOW : METER_READ_PERIOD
  if (L.drawn && L.sinceRead >= period) {
    L.sinceRead = 0
    L.drawn = false
    const stats = renderMeter.read()
    // the readback waits for the GPU: the next frame's dt is not a measure
    // of the scene's cost (governQuality)
    governor.skipDt = true
    if (stats) {
      // relative to the exposure the knees were tuned at
      const expo = Math.max(0, Number(settings.exposure) || 0) / 0.75
      const bright = 0.5 * (stats.meanP95 + stats.meanP98) * expo
      if (Number.isFinite(bright)) {
        L.bright = bright
        L.measured = true
        L.stats = stats
      }
    }
  }
  // while the title card / intro fades in there is nothing to measure
  const live = L.measured && intro > 0.99
  if (live) {
    const rise = smoothstep(SAT_LO, SAT_HI, L.bright)
    const fall = smoothstep(SAT_LO - SAT_HYST, SAT_HI - SAT_HYST, L.bright)
    L.satGoal = Math.min(Math.max(L.satGoal, rise), fall)
  } else {
    L.satGoal = 0
  }
  L.saturation = ease(L.saturation, L.satGoal, d, L.satGoal > L.saturation ? SAT_TAU_UP : SAT_TAU_DOWN)
  let evTarget = 0
  const strength = Math.min(Math.max(Number(settings.autoExposureStrength) || 0, 0), 2)
  if (settings.autoExposure && live && strength > 0 && L.bright > AE_KEY) {
    evTarget = Math.max(AE_MIN_EV, -AE_SLOPE * strength * Math.log2(L.bright / AE_KEY))
  }
  L.ev = ease(L.ev, evTarget, d, evTarget < L.ev ? AE_TAU_DOWN : AE_TAU_UP)
  if (!Number.isFinite(L.ev)) L.ev = 0
  if (!Number.isFinite(L.saturation)) L.saturation = 0
  if (!Number.isFinite(L.satGoal)) L.satGoal = 0
}

let lastFrameTime = null
function startLoop () {
  lastFrameTime = null
  introActive = true
  return regl.frame(({ time }) => {
    const dt = lastFrameTime === null ? 1 / 60 : time - lastFrameTime
    lastFrameTime = time
    renderFrame(time, dt)
  })
}

// true during the warm-up frame: passes that are normally skipped while
// invisible draw once anyway (fully transparent), so their shaders compile now
let warmingUp = false
// eased amount of the section LUTs (settings.lutAmount, 0 at governor level 6)
let lutLevel = settings.lutAmount
function warmUp () {
  warmingUp = true
  try {
    regl.poll() // refresh viewport size outside regl.frame
    renderFrame(regl.now(), 1 / 60)
  } catch (err) {
    console.warn('warm-up frame failed', err)
  }
  warmingUp = false
}

// Frame-time governor: an EMA of the frame time; when it stays above the
// budget, one more heavy pass is dropped (depth of field, reflection and
// half the history rows + fewer flare passes, god ray samples + no history
// + half the sparks + no flares + fabric light from the wave slopes only,
// TAA -> FXAA + no ground fog (quarter-res, one noise octave from level
// 2), pixel ratio 1.5 + no fabric light, then 1 + no waves + the
// fabric eases back to flat from its 3D shape + the section LUTs ease
// out); when it stays well
// under, quality comes back one step at a time, more slowly (hysteresis),
// and even more slowly after a step up that had to be undone. Caveat: a
// browser that caps rAF to 30 fps (e.g. Safari in Low Power Mode) looks
// like a slow GPU and gets the lowest level; 'auto quality' turns it off.
const governor = {
  ema: 1 / 60,
  slow: 0, // seconds spent over budget
  fast: 0, // seconds spent well under budget
  warm: 0, // seconds since start (shader compiles, title card)
  sinceUp: Infinity, // seconds since the last step up
  upHold: 8, // seconds well under budget before a step up
  skipDt: false // the previous frame waited on a readback: ignore its dt
}
const FRAME_BUDGET = 0.02 // s, ~50 fps
const FRAME_GOOD = 0.0135 // s, ~74 fps or a vsync-locked 60 with headroom
function governQuality (dt) {
  // hidden tabs / stalls: not a measure of the GPU
  if (!(dt > 0) || dt > 0.25) return
  const g = governor
  g.warm += dt
  g.sinceUp += dt
  if (g.skipDt) {
    g.skipDt = false
    return
  }
  g.ema += (dt - g.ema) * (1 - Math.exp(-dt / 0.75))
  if (!quality.auto || g.warm < 4) return
  const before = quality.level
  if (g.ema > FRAME_BUDGET) {
    g.slow += dt
    g.fast = 0
    if (g.slow > 2 && quality.level < QUALITY_MAX_LEVEL) {
      // undoing a recent step up: wait longer before trying again
      if (g.sinceUp < 6) g.upHold = Math.min(g.upHold * 2, 120)
      quality.level++
      g.slow = 0
    }
  } else {
    g.slow = Math.max(0, g.slow - dt)
    g.fast = g.ema < FRAME_GOOD ? g.fast + dt : 0
    if (g.fast > g.upHold && quality.level > 0) {
      quality.level--
      g.fast = 0
      g.sinceUp = 0
    }
  }
  if (quality.level !== before) {
    // the EMA must re-measure at the new level before the next step
    g.ema = FRAME_BUDGET * 0.9
    if (Math.min(before, quality.level) < 6 && Math.max(before, quality.level) >= 5) refit()
  }
}

function renderFrame (time, dt) {
  governQuality(dt)
  const q = quality.auto ? quality.level : 0
  const aaMode = q >= 4 && settings.aa === 'taa' ? 'fxaa' : settings.aa
  drift.update(dt, !gui._hidden && !gui._closed)
  const intro = introAmount(time)
  // first thing that touches the GPU this frame: the (rare) meter readback
  // waits for the previous frames to finish, never for this one's passes
  const meterOn = settings.autoExposure || settings.legibility > 0
  if (meterOn) {
    updateLegibility(dt, intro)
  } else {
    legibility.saturation = legibility.satGoal = legibility.ev = 0
    legibility.reset = true // a fresh average when it is turned back on
  }
  // how much the glow layers back off: saturation x the legibility master
  const legible = legibility.saturation * Math.min(1, Math.max(0, Number(settings.legibility) || 0))
  analysis.update(dt)
  const pal = palette.update(dt, features.energy)
  updateStructureStatus(dt)
  updateLegibilityStatus(dt)
  if (features.onKick) camera.nudge(settings.cameraKick)
  // section mapping, from the SECTION_LOOK table (1 / 0 in a plain groove)
  const section = features.section
  const sectionHeight = sectionMix('height')
  const sectionBloom = sectionMix('bloom')
  const sectionTemp = sectionMix('temp')
  direct(dt)
  updateShapes(dt, q, prefersReducedMotion())
  camera.tick({ time, reducedMotion: prefersReducedMotion() })
  // a hard cut this frame: no temporal state may carry the previous shot
  // over (TAA history, motion-blur trails, the history landscape's lag)
  const cutNow = director.cutNow
  if (cutNow) renderTaa.reset()
  // percussion accents: a snare sends a front sideways across the screen
  // (the camera's right vector on the base plane, so it reads as lateral
  // from any shot), a hat a new set of glints. Reduced motion: a softer
  // flash and no lift (see percussionScale)
  stepSnareAccent(time)
  if (snareAccent.fire && settings.snareAmount > 1e-3 && intro > 0.3) {
    const v = camera.getMatrix()
    renderGrid.snare(snareAccent.strength, v[0], v[4], snareAccent.side)
  }
  if (features.onHat && settings.hatAmount > 1e-3) renderGrid.hat()
  update()
  renderToFBO(() => {
    renderFrequencies()
  })
  renderToFreqMapFBO(() => {
    const rads = settings.blurAngle * Math.PI
    const direction = [
      Math.cos(rads) * settings.blurMag,
      Math.sin(rads) * settings.blurMag
    ]
    renderBlur({
      iChannel0: fbo,
      direction: direction
    })
  })
  const width = Math.max(1, canvas.width)
  const height = Math.max(1, canvas.height)
  if (sceneFbo.width !== width || sceneFbo.height !== height) {
    sceneFbo.resize(width, height)
  }
  renderGrid.tick(dt, features)

  // camera matrices; with TAA the scene is rendered with a sub-pixel jitter
  const useTaa = aaMode === 'taa'
  mat4.perspective(frameProjection, Math.PI / 4, width / height, 0.01, 1000)
  const view = camera.getMatrix()
  for (let i = 0; i < 16; i++) frameView[i] = view[i]
  sceneProjection.set(frameProjection)
  if (useTaa) {
    const j = renderTaa.jitter(settings.taaSamples, settings.taaJitter)
    renderTaa.jitterProjection(sceneProjection, j[0], j[1], width, height)
  } else {
    renderTaa.reset() // history is stale when TAA comes back on
  }

  // the shape's centre: focus of the depth of field, source of the rays
  updateFrameCenter(frameProjection, frameView, shapeLook.center[2])

  // history landscape: records every frame (even when hidden), drawn with
  // the section amount; the governor halves it, then drops it (before
  // anything that makes the grid itself)
  renderHistory.update({
    dt,
    features,
    running: audio.isPlaying(),
    view: frameView,
    seconds: settings.historySeconds,
    snap: cutNow
  })
  const historyTarget = settings.historyLock === 'off'
    ? 0
    : settings.historyAmount * (settings.historyLock === 'on' ? 1 : sectionMix('history'))
  historyLevel += (historyTarget - historyLevel) * (1 - Math.exp(-Math.min(Math.max(dt, 0), 0.1) / 1.5))
  if (!(historyLevel === historyLevel)) historyLevel = 0
  const historyAmount = q >= 3 ? 0 : historyLevel * intro
  // flashes are toned down (not removed) for prefers-reduced-motion
  const reducedMotion = prefersReducedMotion()
  const wavesLive = updateWaves(dt, q, intro, reducedMotion)

  const gridProps = {
    frequencyVals: freqMapFBO,
    gridMaxHeight:
      settings.gridMaxHeight * sectionHeight *
      (1 + settings.kickHeight * features.kick),
    multiplier: intro,
    fogAmount: settings.fogAmount,
    fogStart: settings.fogStart,
    // smoothstep() is undefined when edge0 >= edge1
    fogEnd: Math.max(settings.fogEnd, settings.fogStart + 0.01),
    fogDim: settings.fogDim,
    paletteA: pal.paletteA,
    paletteB: pal.paletteB,
    paletteC: pal.paletteC,
    paletteD: pal.paletteD,
    paletteShift: pal.paletteShift,
    widthMin: settings.lineWidth,
    widthPeak: Math.max(settings.lineWidthPeak, settings.lineWidth),
    widthDepth: settings.lineWidthDepth,
    peakGain: settings.linePeakGain,
    heightColor: settings.heightColor,
    heightRef: settings.gridMaxHeight * Math.max(0.05, settings.heightColorRange),
    heightTint: settings.heightTint,
    sectionTemp,
    dotSize: settings.dotSize,
    snareAmount: settings.snareAmount * (reducedMotion ? 0.35 : 1),
    snareWidth: settings.snareWaveWidth,
    snareLift: reducedMotion ? 0 : settings.snareLift,
    hatAmount: settings.hatAmount * (reducedMotion ? 0.5 : 1),
    hatShare: settings.hatShare,
    // propagating waves: the wave map and its world height (0 = skipped)
    waveMap: renderWaves.texture,
    waveAmount: wavesLive ? settings.waveAmount : 0,
    // lighting: per vertex (2 extra freq-map fetches for the relief); the
    // governor keeps only the wave slopes from level 3 (no extra fetch)
    // and switches it off from level 5
    lightAmount: q >= 5 ? 0 : settings.lightAmount,
    lightDetail: q < 3,
    lightDir: updateLight(dt, reducedMotion),
    specAmount: settings.specular * sectionMix('spec'),
    rimAmount: settings.rimLight * sectionMix('rim'),
    iridAmount: settings.iridescence,
    waveRelief: settings.waveRelief,
    // 3D shape (all zero weights: flat, the shader skips it)
    shapeWeights: shapeLook.weights,
    shapeParams: shapeLook.params,
    shapeCenter: shapeLook.center
  }

  // peak sparks: on kicks, from the highest points of the fabric (more on
  // drops); heights follow the grid's (freq map = value * 1.2, clamped,
  // then blurred: roughly 0.85 of it at a peak)
  renderSparks.update(dt)
  if (features.onKick && settings.sparksAmount > 1e-3 && intro > 0.3) {
    const found = findPeaks(Math.max(0, settings.sparksMinPeak))
    if (found > 0) {
      peakSources.length = 0
      for (let i = 0; i < found; i++) {
        const pk = peakList[i]
        const h = Math.min(1, pk[2] * 1.2) * 0.85 * gridProps.gridMaxHeight * intro
        // from the bent fabric when it has a 3D shape
        const sp = shapePoint(shapeLook.point, pk[0], pk[1], h, shapeLook.weights, shapeLook.params)
        peakSources.push([sp[0], sp[1], sp[2]])
      }
      const drop = section.drop || 0
      const n = settings.sparksPerKick * (1 + settings.sparksDrop * drop) * (q >= 3 ? 0.5 : 1)
      renderSparks.emit(peakSources, Math.round(n), {
        speed: settings.sparksSpeed,
        spread: settings.sparksSpread,
        lift: 1 + 0.35 * drop
      })
    }
  }

  // motion-blur fade per frame, for the amount set per 1/60 s (the trail
  // length no longer depends on the refresh rate)
  const blurStep = Math.min(Math.max(dt, 0), 0.1) * 60
  // shorter trails when the image saturates: the smear of bright ribbons is
  // a large part of the white mass on loud passages. motionBlurAmount is the
  // fade per frame, so the trails get shorter as it moves toward 1. Kept
  // moderate: the ribbons are blended over the faded buffer, so their faint
  // parts also settle dimmer with a stronger fade (at 0.6 the fabric between
  // kicks went nearly black on mix #3)
  const blurBase = Math.min(Math.max(settings.motionBlurAmount, 0.01), 1)
  const blurAmount = blurBase + (1 - blurBase) * 0.3 * legible
  const blurFade = 1 - Math.pow(1 - blurAmount, blurStep)
  // the reflection and the dust are ADDED into the feedback buffer, so they
  // settle at 1 / blurFade times what is drawn each frame. Scale them by
  // blurFade so their brightness does not depend on motionBlurAmount (or on
  // the refresh rate), normalised to the look tuned at the default 0.45.
  // On a cut the feedback buffer is cleared (no smear of the previous
  // shot) to the black / zero alpha the fade converges to, and this frame's
  // additive layers get their settled brightness at once (1 / ADDITIVE...,
  // as with motion blur off), so the reflection and dust do not dip.
  const cutClear = cutNow && settings.motionBlur
  const additiveGain = (settings.motionBlur && !cutClear ? blurFade : 1) / ADDITIVE_LOOK_FADE
  renderToScene(() => {
    if (cutClear) {
      regl.clear({ color: [0, 0, 0, 0], depth: 1 })
    } else if (settings.motionBlur) {
      // depth first (only the history rings use it): cleared at the start
      // of the scene pass, so tiled GPUs need not load it from memory
      regl.clear({ depth: 1 })
      // renderColoredQuad({ color: [0.18, 0.18, 0.18, settings.motionBlurAmount] })
      // renderColoredQuad({ color: [0.08, 0.08, 0.08, settings.motionBlurAmount] })
      renderColoredQuad({
        color: [0.0, 0.0, 0.0, blurFade]
      })
    } else {
      regl.clear({
        // color: [0.18, 0.18, 0.18, 1],
        color: [0.08, 0.08, 0.08, 1],
        depth: 1
      })
    }
  })

  // the rings of the past around the grid: drawn first, so their black
  // occlusion strips never cover the grid, the reflection or the dust.
  // They occlude each other through the scene target's depth buffer,
  // cleared (depth only: the colour is the motion-blur feedback) in the
  // scene pass just above; nothing writes depth before this draw
  if (historyAmount > 1e-3 || warmingUp) {
    // the fabric's volume: the square (the ball is narrower; the other
    // shapes stay about inside it), from the well's bottom to the top of
    // the ball / dome / ring, plus the peaks: a static bound of what the
    // grid draws (freq map up to 1.2, the full kick pulse, the snare lift,
    // the waves), so the footprint never pulses with the kicks
    const sw = shapeLook.weights
    historyGridBox[0] = 1.02 - 0.3 * sw[2]
    const peaks = Math.max(0, Number(settings.gridMaxHeight) || 0) * sectionHeight * 1.2 *
      (1 + Math.max(0, Number(settings.kickHeight) || 0)) +
      Math.max(0, Number(settings.snareLift) || 0) + Math.max(0, Number(settings.waveAmount) || 0)
    historyGridBox[1] = -1.85 * sw[0] - 0.02
    historyGridBox[2] = peaks + 0.55 * sw[1] + 1.45 * sw[2] + 0.7 * sw[3]
    historyGridBox[3] = shapeLook.center[2]
    // the well narrows to its throat (radius ~0.45) at the bottom
    historyGridBox[4] = historyGridBox[0] - sw[0] * (historyGridBox[0] - 0.5)
    renderToScene(() => {
      renderGlobals(() => {
        renderHistory.draw({
          amount: historyAmount,
          palette: pal,
          height: settings.historyHeight,
          start: settings.historyStart,
          depth: settings.historyDepth,
          floor: settings.historyFloor,
          brightness: settings.historyBrightness,
          occlusion: settings.historyOcclusion,
          base: settings.historyBase,
          lineWidth: settings.historyLineWidth,
          fadePow: settings.historyFade,
          fog: settings.historyFog,
          // every other row from quality level 2 (same depth, no pop)
          share: q >= 2 ? 0.5 : 1,
          // skipped when off screen
          view: frameView,
          projection: frameProjection,
          force: warmingUp,
          // without it: no occlusion between rings (see sceneFbo)
          depthBuffer: sceneDepth,
          // where the rings must leave the fabric clear on screen
          gridBox: historyGridBox
        })
      })
    })
  }

  // line offsets for this frame, shared by the reflection and the grid
  renderGrid.prepare()

  // mirror floor, under the grid; hidden when the camera dips below it
  const mirrorPlane = -Math.max(0, settings.reflectionDepth)
  // the well (tunnel) sinks below the mirror plane: its reflection would
  // float above the floor, so the mirror fades out with it (the other
  // shapes rest on the floor and reflect correctly)
  const reflection = (q >= 2 ? 0 : settings.reflectionAmount) *
    smoothstep(mirrorPlane, mirrorPlane + 0.15, frameCenter.eyeZ) *
    (1 - Math.min(1, shapeLook.weights[0]))
  if (reflection > 1e-3) {
    const scale = Math.min(Math.max(settings.reflectionScale, 0.25), 1)
    renderReflection.render({
      width,
      height,
      scale,
      blur: settings.reflectionBlur,
      intensity: additiveGain,
      target: sceneFbo,
      draw: () => {
        renderGlobals(() => {
          renderGrid.draw(Object.assign(mirrorProps, gridProps, {
            // same physical width in the reduced buffer
            widthMin: gridProps.widthMin * scale,
            widthPeak: gridProps.widthPeak * scale,
            dotSize: gridProps.dotSize * scale,
            mirror: 1,
            mirrorPlane,
            mirrorFade: settings.reflectionFade,
            mirrorAmount: reflection
          }))
        })
      }
    })
  }

  renderToScene(() => {
    renderGlobals(() => {
      renderGrid(gridProps)
      renderParticles.render({
        dt,
        features,
        palette: pal,
        amount: settings.dustAmount * additiveGain,
        trebleGain: settings.dustTreble,
        sparkle: settings.dustSparkle,
        sparkleShare: settings.dustSparkleShare,
        hat: settings.hatDust * (reducedMotion ? 0.5 : 1),
        hatShare: settings.hatDustShare,
        size: settings.dustSize,
        speed: settings.dustSpeed,
        share: settings.dustDensity,
        pixelScale: pixelRatio(),
        intro
      })
      // sparks land on the mirror floor when it is shown, otherwise fade
      // out a little below the grid. They are added into the feedback
      // buffer too: x additiveGain like the dust (brightness and cap
      // independent of the refresh rate, the blur amount and cuts)
      renderSparks.render({
        palette: pal,
        amount: settings.sparksAmount * intro * additiveGain,
        gravity: settings.sparksGravity,
        drag: settings.sparksDrag,
        life: settings.sparksLife,
        streak: settings.sparksStreak,
        width: settings.sparksWidth,
        // (deeper in a well: sparks thrown from its walls fall down it)
        floorZ: reflection > 1e-3 ? mirrorPlane : -0.25 - 2 * shapeLook.weights[0],
        floorSoft: reflection > 1e-3 ? 0.015 : 0.12,
        maxBright: 4 * additiveGain,
        force: warmingUp
      })
    })
  })

  // TAA on the composed scene (grid + motion-blur trails), before bloom
  const sceneOut = useTaa
    ? renderTaa.render({
      scene: sceneFbo,
      width,
      height,
      dt,
      view: frameView,
      projection: frameProjection,
      // the reprojection follows a plane: on a 3D shape it is only right
      // near the shape's centre height, so the history weighs less (down
      // to 0.75 per 1/60 s) and is fully clipped as the shape grows
      historyWeight: Math.min(settings.taaHistory, 1 - (1 - settings.taaHistory) * (1 + 1.5 * Math.min(1, shapeLook.total))),
      clip: Math.max(settings.taaClip, Math.min(1, shapeLook.total)),
      reproject: settings.taaReproject,
      planeHeight: shapeLook.center[2]
    })
    : sceneFbo

  // god rays toward the grid centre, on kicks and drops (the fog glows
  // around the same source)
  const raysIntensity = settings.godRays * intro * frameCenter.visible *
    // the steady rays back off on saturated frames, the kick flash less
    ((settings.godRaysBase + settings.godRaysDrop * section.drop) * (1 - 0.8 * legible) +
      settings.godRaysKick * features.kick * (1 - 0.25 * legible))

  // volumetric ground fog on the composed scene: after TAA (its history,
  // like the motion-blur trails, must never hold the fog), before the depth
  // of field, the rays and the bloom. Quarter resolution and one noise
  // octave from governor level 2 (and on touch devices), off from level 4
  const fogLevel = updateFog(dt, q, reducedMotion) * intro
  const sceneFogged = fogLevel > 1e-3 || warmingUp
    ? renderFog.render({
      scene: sceneOut,
      width,
      height,
      view: frameView,
      center: shapeLook.center,
      // the well's bottom (render-grid SHAPE.tunnelDepth / rim) and a
      // bounding radius of the raised shapes (ball, dome, ring)
      wellDepth: 1.8 * shapeLook.weights[0],
      wellRadius: 1.35,
      occluderRadius: 0.85 * (0.7 * shapeLook.weights[2] + 0.9 * shapeLook.weights[1] + 1.1 * shapeLook.weights[3]),
      scale: (coarsePointer ? 0.25 : 0.5) * (q >= 2 ? 0.5 : 1),
      octaves: coarsePointer || q >= 2 ? 1 : 2,
      density: fogLevel,
      heightScale: settings.volFogHeight,
      noise: settings.volFogNoise,
      noiseScale: FOG_NOISE_SCALE,
      noiseOffset: fogLook.offset,
      baseColor: fogLook.base,
      lightColor: fogLook.light,
      lightDir: gridProps.lightDir,
      glowUv: frameCenter.uv,
      glowAmount: frameCenter.visible * (0.15 + 0.6 * Math.min(raysIntensity, 0.6))
    })
    : sceneOut
  // fog off (slider at 0, governor level 4): free its full-res buffer
  if (sceneFogged === sceneOut) renderFog.release()

  // light depth of field around the projected grid centre
  const dofAmount = q >= 1 ? 0 : settings.dofAmount
  const dofOn = dofAmount > 1e-3
  const sceneFinal = dofOn
    ? renderDof.render({
      scene: sceneFogged,
      width,
      height,
      focus: frameCenter.uv,
      amount: dofAmount,
      maxRadius: settings.dofMaxRadius,
      focusRadius: settings.focusRadius,
      falloff: settings.dofFalloff,
      foreground: settings.dofForeground
    })
    : sceneFogged

  const rays = raysIntensity > 1e-3
    ? renderGodrays.render({
      source: sceneFogged,
      width,
      height,
      light: frameCenter.uv,
      samples: q >= 3 ? Math.min(16, settings.godRaysSamples) : settings.godRaysSamples,
      decay: settings.godRaysDecay,
      density: settings.godRaysDensity,
      threshold: settings.godRaysThreshold
    })
    : null

  const bloom = renderBloom.render({
    source: sceneFinal,
    width,
    height,
    // a saturated frame only blooms its brightest crests: a dense lit fabric
    // stays lines instead of becoming a fog of glow
    threshold: settings.bloomThreshold * (1 + 6 * legible),
    knee: settings.bloomKnee,
    scatter: settings.bloomScatter
  })

  // light meter on the scene alone (render-meter, see updateLegibility):
  // every 2nd frame, every 4th from governor level 3; its GPU-side average
  // is read back rarely, at the start of a later frame
  legibility.sinceDraw += Math.min(Math.max(dt, 0), 0.25)
  if (meterOn) {
    legibility.frame = (legibility.frame + 1) % 4
    if (warmingUp || legibility.frame % (q >= 3 ? 4 : 2) === 0) {
      renderMeter.draw({
        source: sceneFinal,
        width,
        height,
        dt: legibility.sinceDraw,
        tau: BRIGHT_TAU,
        reset: legibility.reset
      })
      legibility.sinceDraw = 0
      legibility.reset = false
      legibility.drawn = true
    }
  }

  // anamorphic streaks on drops (kicks only add to them inside a drop);
  // fewer passes at quality level 2, off from level 3. Below a barely
  // visible level the passes are skipped (with flaresBase 0, everywhere
  // outside drops)
  const flaresDropGate = smoothstep(0.2, 0.6, section.drop || 0)
  const flaresRaw = q >= 3 ? 0 : settings.flares * intro *
    (settings.flaresBase + flaresDropGate *
      (settings.flaresKick * features.kick + settings.flaresDrop * section.drop))
  const flaresIntensity = flaresRaw > FLARES_MIN ? flaresRaw : 0
  const flares = flaresIntensity > 0 || warmingUp
    ? renderFlares.render({
      source: bloom.bright,
      width,
      height,
      threshold: settings.flareThreshold,
      passes: q >= 2 ? Math.min(3, settings.flarePasses) : settings.flarePasses,
      length: settings.flareLength
    })
    : null

  // section grading (identity in a groove-dominant state), then the
  // section LUTs with the same weights; the LUT amount eases (1 s) so the
  // governor's level 6 (LUT off: 2 full-res fetches saved) never pops
  updateGrade(Math.min(1, Math.max(0, settings.grading)))
  const lutTarget = q >= 6 ? 0 : Math.min(1, Math.max(0, Number(settings.lutAmount) || 0))
  lutLevel += (lutTarget - lutLevel) * (1 - Math.exp(-Math.min(Math.max(dt, 0), 0.25) / 1))
  if (!Number.isFinite(lutLevel)) lutLevel = 0
  // land exactly on the target: a steady section then rebuilds nothing
  if (Math.abs(lutTarget - lutLevel) < 0.002) lutLevel = lutTarget
  renderLut.update(lookWeights, lutLevel)
  renderPost.render({
    scene: sceneFinal,
    bloom: bloom.texture,
    godrays: rays,
    godraysIntensity: raysIntensity,
    width,
    height,
    // the base glow backs off more than the kick flash, so kicks still flash
    bloomIntensity:
      (intro *
        settings.bloomIntensity * sectionBloom *
        (1 - 0.55 * legible + settings.bloomKick * features.kick * (1 - 0.25 * legible))) /
      bloom.norm,
    exposure: settings.exposure * Math.pow(2, legibility.ev),
    ca:
      settings.chromaticAberration +
      settings.chromaticKick * features.kick,
    fxaa: aaMode === 'fxaa',
    vignette: settings.vignette,
    vignetteStart: settings.vignetteStart,
    grain: settings.grain,
    halo: bloom.halo,
    halation: (intro * settings.halation * sectionBloom * (1 - 0.8 * legible)) / bloom.haloNorm,
    flares,
    flaresIntensity: warmingUp ? 0 : flaresIntensity,
    dirt: lensDirt.texture,
    lensDirt: settings.lensDirt,
    grade,
    tonemapper: settings.tonemapper,
    agxLook: settings.agxLook,
    agxLookAmount: settings.agxLookAmount,
    agxWhite: settings.agxWhite,
    lut: renderLut
  })
}
