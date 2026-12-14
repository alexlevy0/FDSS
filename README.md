# Fièvres du Samedi Soir

A WebGL music visualization for the *Fièvres du Samedi Soir* mixes.

Each frequency bin of the track drives a node in a Delaunay mesh of springs;
the mesh is rendered to a texture, blurred, and used as a height/colour map
for an animated 3D grid, with motion blur and bloom on top.

Based on [audiofabric](https://github.com/rolyatmax/audiofabric) by Taylor Baldwin.

## Develop

```sh
npm install
npm run dev
```

## Build

```sh
npm run build    # outputs to dist/
npm run preview
```

Pushing to `master` deploys `dist/` to GitHub Pages through
`.github/workflows/deploy.yml` (Settings → Pages → Source: *GitHub Actions*).

## Structure

- `src/index.js` — setup, frequency mesh, render loop, tweak panel (lil-gui)
- `src/audio.js` — streamed `<audio>` + Web Audio analyser
- `src/title-card.js` — particle title screen
- `src/render-*.js` — grid, directional blur and bloom passes (regl)
- `src/listen-together.js`, `src/listen-panel.js`, `src/sync-core.js` —
  "Ensemble" (E key): who is on the site right now, and listening in sync
  with them, browser to browser over WebRTC (trystero, signaling through
  public Nostr relays: no server of ours). `sync-core.js` is the pure part
  (message validation, clock offsets, last-writer-wins, drift correction).
  Visitors join the room on page load: the others see their pseudo and
  what they play, and WebRTC shows their IP address to the other visitors
  and to the public relays. Unticking "Visible" in the panel leaves the room
- `public/` — audio mixes and fonts, copied as is
