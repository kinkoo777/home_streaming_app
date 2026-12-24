// ================= AMBIENT LIGHT =================
// The page takes its light from the film you're on: the hero slide, or the card under
// the pointer / remote. A poster is shrunk to 6×4 colours, blended smoothly into a tiny
// canvas, and CSS stretches that over the whole window: a soft colour wash that costs
// next to nothing, unlike a CSS blur, so it runs on TVs too.

;(function () {
  'use strict'

  const W = 6, H = 4, OUT_W = 48, OUT_H = 28, STEPS = 14, STEP_MS = 55
  const canvas = document.getElementById('ambient')
  const ctx = canvas && canvas.getContext && canvas.getContext('2d')
  if (!ctx) { window.setAmbient = function () {}; return }
  canvas.width = OUT_W
  canvas.height = OUT_H

  const cache = {}          // image path → colours (OUT_W·OUT_H·3 numbers)
  let shown = null          // colours on screen
  let wanted = null         // path asked for last
  let timer = null

  // Push colours apart and even out brightness: a grey film gives a dim wash, a neon one a rich one.
  function tune(data) {
    const out = []
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2]
      const mid = (r + g + b) / 3
      const k = 1.35, level = 0.62 + 34 / (mid + 40)
      ;[r, g, b].forEach(v => out.push(Math.max(0, Math.min(235, (mid + (v - mid) * k) * level))))
    }
    return spread(out)
  }

  // Cubic B-spline between the 6×4 colours: no visible grid, unlike plain bilinear scaling.
  function weights(size, out) {
    const list = []
    for (let i = 0; i < out; i++) {
      const pos = (i + 0.5) / out * size - 0.5, base = Math.floor(pos), t = pos - base
      const w = [(1 - t) * (1 - t) * (1 - t) / 6, (3 * t * t * t - 6 * t * t + 4) / 6, (-3 * t * t * t + 3 * t * t + 3 * t + 1) / 6, t * t * t / 6]
      list.push(w.map((v, j) => ({ at: Math.max(0, Math.min(size - 1, base - 1 + j)), v })))
    }
    return list
  }
  const WX = weights(W, OUT_W), WY = weights(H, OUT_H)
  function spread(c) {
    const out = []
    WY.forEach(ys => WX.forEach(xs => {
      for (let ch = 0; ch < 3; ch++) {
        let sum = 0
        for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) sum += c[(ys[a].at * W + xs[b].at) * 3 + ch] * ys[a].v * xs[b].v
        out.push(sum)
      }
    }))
    return out
  }

  function paint(c) {
    const img = ctx.createImageData(OUT_W, OUT_H)
    for (let i = 0, j = 0; j < c.length; i += 4, j += 3) {
      img.data[i] = c[j]; img.data[i + 1] = c[j + 1]; img.data[i + 2] = c[j + 2]; img.data[i + 3] = 255
    }
    ctx.putImageData(img, 0, 0)
    canvas.classList.add('on')
  }

  function fadeTo(target) {
    clearInterval(timer)
    const from = shown
    if (!from || document.body.classList.contains('reduce-motion')) { shown = target; paint(target); return }
    let n = 0
    timer = setInterval(() => {
      const k = Math.min(1, ++n / STEPS)
      shown = from.map((v, i) => v + (target[i] - v) * k)
      paint(shown)
      if (k === 1) clearInterval(timer)
    }, STEP_MS)
  }

  window.setAmbient = function (path) {
    if (!path || path === wanted) return
    wanted = path
    if (cache[path]) { fadeTo(cache[path]); return }
    const img = new Image()
    img.crossOrigin = 'anonymous'                 // TMDB sends CORS headers, so the pixels are readable
    img.onload = () => {
      try {
        const c = document.createElement('canvas')
        c.width = W; c.height = H
        const x = c.getContext('2d')
        x.drawImage(img, 0, 0, W, H)
        cache[path] = tune(x.getImageData(0, 0, W, H).data)
      } catch (e) { return }
      if (path === wanted) fadeTo(cache[path])
    }
    img.src = tmdbImg(path, 'w92')
  }

  // ── Follow the card in focus / under the pointer (after a short rest on it) ──
  let rest = null
  function follow(e) {
    const card = e.target && e.target.closest ? e.target.closest('.movie-card') : null
    if (!card) return
    clearTimeout(rest)
    rest = setTimeout(() => {
      const img = card.querySelector('.movie-poster > img')
      const m = img && /\/t\/p\/\w+(\/[\w.-]+)$/.exec(img.src)
      if (m) window.setAmbient(m[1])
    }, 260)
  }
  document.addEventListener('focusin', follow)
  if (!window.IS_TV) document.addEventListener('mouseover', follow, { passive: true })
})()