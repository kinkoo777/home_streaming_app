// ================= MY LIBRARY =================
// Films and series from the household's own disk (library.js on the server): a home row,
// a list of episodes for each series, and a line on top of the source picker when the
// title you are about to play is already at home.

;(function () {
  'use strict'
  const section = document.getElementById('library-section')
  const track = document.getElementById('library-movies')
  const modal = document.getElementById('library-modal')
  let items = [], groups = [], open = null

  // One card per film or series; the newest files first.
  function group(list) {
    const map = {}
    list.forEach(d => {
      const k = d.mediaType === 'tv' ? 'tv:' + (d.tmdbId || d.show) : d.id
      if (!map[k]) map[k] = { id: k, title: d.show, posterPath: d.posterPath, year: d.year, tmdbId: d.tmdbId, tv: d.mediaType === 'tv', items: [], at: 0 }
      map[k].items.push(d)
      map[k].at = Math.max(map[k].at, d.addedAt || 0)
    })
    return Object.keys(map).map(k => map[k]).sort((a, b) => b.at - a.at)
  }

  function card(g, i) {
    const n = g.items.length
    const badge = g.tv ? n + (n === 1 ? ' díl' : n < 5 ? ' díly' : ' dílů') : g.items[0].label || ''
    return buildCard({ id: g.tmdbId || 0, title: g.title, poster_path: g.posterPath, media_type: g.tv ? 'tv' : 'movie', release_date: g.year ? g.year + '-01-01' : '' },
      { index: i, badge, hideWatchedBadge: true }).replace('class="movie-card', `data-library="${escapeHtml(g.id)}" class="movie-card library-card`)
  }

  window.reloadLibrary = function () {
    return fetch('/api/library').then(r => r.ok ? r.json() : null).then(d => {
      if (!d) return
      items = d.items || []
      groups = group(items)
      track.innerHTML = groups.slice(0, 60).map(card).join('')
      section.style.display = groups.length ? 'block' : 'none'
      if (window.updateRowArrows) window.updateRowArrows(track)
      // Still asking TMDB for the posters: look again in a moment.
      if (d.scanning) setTimeout(window.reloadLibrary, 5000)
      return d
    }).catch(() => {})
  }

  // Continue Watching: a film from the disk plays from the disk.
  window.playLibraryKey = function (key) {
    const d = items.filter(x => x.progressKey === key)[0]
    if (d) window.playLocal(d)
    return !!d
  }

  function openSeries(g) {
    open = g
    const progress = window._profileProgress || {}
    document.getElementById('library-title').textContent = g.title
    document.getElementById('library-sub').textContent = 'Z vaší knihovny'
    const list = g.items.slice().sort((a, b) => a.episode.season - b.episode.season || a.episode.number - b.episode.number)
    const last = list.filter(d => progress[d.progressKey]).sort((a, b) => String(progress[b.progressKey].updatedAt).localeCompare(String(progress[a.progressKey].updatedAt)))[0]
    document.getElementById('library-list').innerHTML = list.map(d => {
      const p = progress[d.progressKey]
      const done = p && (p.finished || (p.duration && p.seconds / p.duration > 0.9))
      return `<button class="source-item library-item${d === last ? ' recommended' : ''}" data-item="${d.id}"${d === last ? ' data-autofocus' : ''}>
        <span class="library-code">${d.episode.season}×${('0' + d.episode.number).slice(-2)}</span>
        <div class="source-info"><h4>${d.episode.season}. řada, ${d.episode.number}. díl</h4>
          <div class="source-tags">${d.label ? `<span>${d.label}</span>` : ''}${done ? '<span><i class="bi bi-check-lg"></i> Zhlédnuto</span>' : p && p.duration ? `<span>Zbývá ${Math.max(1, Math.round((p.duration - p.seconds) / 60))} min</span>` : ''}</div></div>
        <i class="bi bi-play-fill source-go"></i></button>`
    }).join('')
    openModal(modal, () => closeModal(modal))
  }
  document.getElementById('library-list').addEventListener('click', e => {
    const b = e.target.closest('[data-item]')
    const d = b && open && open.items.filter(x => x.id === b.dataset.item)[0]
    if (d) window.playLocal(d)
  })
  // Before cards.js opens the detail
  track.addEventListener('click', e => {
    const c = e.target.closest('[data-library]')
    if (!c || e.target.closest('[data-action]')) return
    e.stopPropagation()
    const g = groups.filter(x => x.id === c.dataset.library)[0]
    if (!g) return
    if (g.tv) openSeries(g); else window.playLocal(g.items[0])
  }, true)

  // ── Source picker: "you have this at home" ──
  const box = document.getElementById('prehraj-local')
  let seq = 0
  window.showLocalCopy = function (ctx) {
    const mine = ++seq
    box.innerHTML = ''
    if (!ctx.tmdbId) return
    const code = ctx.episode ? `S${('0' + ctx.episode.season).slice(-2)}E${('0' + ctx.episode.number).slice(-2)}` : ''
    if (ctx.mediaType === 'tv' && !code) return
    fetch('/api/downloads/find?key=' + encodeURIComponent(code ? `tv:${ctx.tmdbId}:${code}` : 'movie:' + ctx.tmdbId)).then(r => r.ok ? r.json() : null).then(d => {
      if (mine !== seq || !d || d.status !== 'done') return
      box.innerHTML = `<button class="source-item recommended" data-autofocus><span class="library-code"><i class="bi bi-hdd-fill"></i></span>
        <div class="source-info"><h4>${d.library ? 'Máte ve své knihovně' : 'Uloženo ve FilmBoxu'}</h4><div class="source-tags">${d.label ? `<span>${escapeHtml(d.label)}</span>` : ''}<span>Hraje bez internetu</span></div></div>
        <i class="bi bi-play-fill source-go"></i></button>`
      const b = box.querySelector('button')
      b.addEventListener('click', () => window.playLocal(d))
      if (document.body.classList.contains('kbd')) b.focus()
    }).catch(() => {})
  }

  // ── Settings → Zdroje ──
  const status = document.getElementById('settings-library-status'), scan = document.getElementById('settings-library-scan')
  window.renderLibraryStatus = function (d) {
    const show = s => {
      if (!s) { status.textContent = 'Server teď neodpovídá.'; return }
      scan.style.display = s.configured ? '' : 'none'
      if (!s.configured) {
        status.innerHTML = 'Zatím není nastavená. Na serveru přidejte do souboru <b>.env</b> řádek <b>FILMBOX_LIBRARY_DIR=/cesta/k/filmum</b> (třeba USB disk) a FilmBox restartujte. Filmy pozná podle názvu souboru, například „Pelíšky (1999).mp4“ nebo „Přátelé S01E02.mkv“.'
        return
      }
      status.textContent = (s.scanning ? 'Prohledávám… ' : '') + `${s.count} ${s.count === 1 ? 'video' : s.count > 1 && s.count < 5 ? 'videa' : 'videí'} ve složce ${s.folders.join(', ')}.` +
        (s.missing.length ? ` Nedostupné: ${s.missing.join(', ')}. Je disk připojený?` : '')
    }
    if (d) show(d); else fetch('/api/library').then(r => r.ok ? r.json() : null).then(show, () => show(null))
  }
  scan.addEventListener('click', () => {
    scan.disabled = true
    status.textContent = 'Prohledávám…'
    fetch('/api/library/scan', { method: 'POST' }).then(r => r.ok ? r.json() : null).then(s => { window.renderLibraryStatus(s); window.reloadLibrary() }, () => { status.textContent = 'Server teď neodpovídá.' })
      .then(() => { scan.disabled = false })
  })

  document.addEventListener('DOMContentLoaded', () => window.reloadLibrary())
  document.addEventListener('filmbox:online', () => window.reloadLibrary())
})()
