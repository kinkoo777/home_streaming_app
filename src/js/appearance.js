// ================= LOOK =================
// Each profile's own colour, card and text size, strength of the background light and
// home rows. Everything goes through CSS variables on <html>, so a change shows at once.
// Also loaded by player.html (colour and text only: there are no rows there).

;(function () {
  'use strict'
  // [main, second] — dark enough for white text on them
  const ACCENTS = {
    filmbox: ['#ff4d3d', '#ff8a1f'], ruby: ['#e11d48', '#fb5b7c'], gold: ['#c27a07', '#e8a92c'], green: ['#1f9d55', '#4cc27d'],
    teal: ['#0f9488', '#2cc5b5'], blue: ['#3478f0', '#4fb0ff'], violet: ['#8255f0', '#b388ff'], pink: ['#db2f86', '#ff74b5']
  }
  const CARD = { small: 0.82, medium: 1, large: 1.24 }
  const TEXT = { normal: 1, large: 1.12, xlarge: 1.25 }
  const GLOW = { off: 0, soft: 0.5, normal: 1, strong: 1.7 }

  // Home rows in their default order. keep: can't be hidden (the menu leads there).
  const ROWS = [
    { id: 'library-section', label: 'Moje knihovna' },
    { id: 'saved-section', label: 'Uloženo ve FilmBoxu' },
    { id: 'continue-watching-section', label: 'Pokračovat ve sledování' },
    { id: 'new-episodes-section', label: 'Nové díly' },
    { id: 'recommended-section', label: 'Doporučeno pro vás', also: 'because-rows' },
    { id: 'services-section', label: 'Ve vašem předplatném' },
    { id: 'upcoming-section', label: 'Brzy vyjde' },
    { id: 'watchlist-section', label: 'Můj seznam', keep: true },
    { id: 'favorites-section', label: 'Oblíbené' },
    { id: 'section-top10', label: 'Top 10 tento týden' },
    { id: 'section-popular', label: 'Populární' },
    { id: 'section-trending', label: 'Trendy' },
    { id: 'section-top-rated', label: 'Nejlépe hodnocené' },
    { id: 'series-section', label: 'Filmové série' },
    { id: 'browse-section', label: 'Procházet' },
    { id: 'watched-section', label: 'Zhlédnuto' }
  ]

  // Saved order first; rows added to FilmBox since then keep their default neighbour.
  function orderedRows(settings) {
    const saved = ((settings || {}).rowOrder || []).map(id => ROWS.filter(r => r.id === id)[0]).filter(Boolean)
    ROWS.forEach((r, i) => {
      if (saved.indexOf(r) >= 0) return
      const before = ROWS.slice(0, i).reverse().filter(x => saved.indexOf(x) >= 0)[0]
      saved.splice(before ? saved.indexOf(before) + 1 : 0, 0, r)
    })
    return saved
  }

  function applyRows(settings) {
    const box = document.getElementById('rows')
    if (!box) return
    const nodes = []
    orderedRows(settings).forEach(r => [r.id, r.also].forEach(id => { const el = id && document.getElementById(id); if (el) nodes.push(el) }))
    const now = Array.prototype.filter.call(box.children, el => nodes.indexOf(el) >= 0)
    if (now.some((el, i) => el !== nodes[i])) nodes.forEach(el => box.appendChild(el))
    const hidden = (settings || {}).rowsHidden || []
    ROWS.forEach(r => {
      const off = !r.keep && hidden.indexOf(r.id) >= 0
      ;[r.id, r.also].forEach(id => { const el = id && document.getElementById(id); if (el) el.classList.toggle('row-off', off) })
      Array.prototype.forEach.call(document.querySelectorAll('[data-target="' + r.id + '"]'), a => a.classList.toggle('row-off', off))
    })
  }

  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(',')
  function applyAppearance(settings) {
    const s = settings || {}, root = document.documentElement, set = (k, v) => root.style.setProperty(k, v)
    const a = ACCENTS[s.accent] || ACCENTS.filmbox
    set('--accent', a[0])
    set('--accent-2', a[1])
    set('--accent-rgb', rgb(a[0]))
    set('--accent-grad', 'linear-gradient(135deg, ' + a[0] + ' 0%, ' + a[1] + ' 100%)')
    set('--card-scale', String(CARD[s.cardSize] || 1))
    set('--ts', String(TEXT[s.textSize] || 1))
    set('--glow', String(s.glow in GLOW ? GLOW[s.glow] : 1))
    root.setAttribute('data-cards', s.cardSize || 'medium')
    applyRows(s)
  }

  window.FilmBoxLook = { ACCENTS, ROWS, orderedRows }
  window.applyAppearance = applyAppearance
})()
