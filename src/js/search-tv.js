// ================= SEARCH SCREEN FOR TVs =================
// Large letters under the remote, results beside them as you type. The field on top still
// opens the TV's own keyboard (with its microphone) for those who prefer it.
// The results are the same section as on the home page (search.js), moved in here.

;(function () {
  'use strict'
  const screen = document.getElementById('tv-search')
  const input = document.getElementById('tv-search-input')
  const keys = document.getElementById('tv-keys')
  const history = document.getElementById('tv-search-history')
  const results = document.getElementById('tv-search-results')
  const home = document.getElementById('search-home')
  if (!screen) return

  const ROWS = ['abcdef', 'ghijkl', 'mnopqr', 'stuvwx', 'yz0123', '456789']
  keys.innerHTML = ROWS.map(r => r.split('').map(c => `<button data-key="${c}">${c}</button>`).join('')).join('') +
    '<button class="wide" data-key=" " aria-label="Mezera">Mezera</button>' +
    '<button class="wide" data-key="back" aria-label="Smazat písmeno"><i class="bi bi-backspace"></i></button>' +
    '<button class="wide" data-key="clear">Vymazat</button>'

  let timer = null, sourcesTimer = null
  function changed() {
    clearTimeout(timer)
    clearTimeout(sourcesTimer)
    const q = input.value.trim()
    history.style.display = q ? 'none' : ''
    if (q.length < 2) { window.clearSearchResults(); return }
    timer = setTimeout(() => window.showResults(q, { live: true }), 450)
    // The video sites are slow to search: only once the typing has stopped.
    sourcesTimer = setTimeout(() => window.loadSearchSources(q), 2200)
  }

  function renderHistory() {
    const list = getSearchHistory()
    history.innerHTML = list.length ? '<h4 class="block-title">Nedávné hledání</h4>' + list.slice(0, 6).map(t =>
      `<button class="tv-recent" data-recent="${escapeHtml(t)}"><i class="bi bi-clock-history"></i><span>${escapeHtml(t)}</span></button>`).join('') : ''
    history.style.display = ''
  }

  window.openTvSearch = window.IS_TV ? open : null
  function open() {
    if (isModalOpen(screen)) return
    results.appendChild(document.getElementById('search-movies-section'))
    window.clearSearchResults()
    input.value = ''
    renderHistory()
    openModal(screen, close)
    setTimeout(() => keys.querySelector('button').focus(), 90)
  }
  function close() {
    clearTimeout(timer)
    clearTimeout(sourcesTimer)
    const q = input.value.trim()
    if (q.length > 2 && document.querySelector('#search-movies .movie-card')) addToHistory(q)
    window.clearSearchResults()
    home.appendChild(document.getElementById('search-movies-section'))
    closeModal(screen)
  }

  keys.addEventListener('click', e => {
    const b = e.target.closest('[data-key]')
    if (!b) return
    const k = b.dataset.key
    input.value = k === 'clear' ? '' : k === 'back' ? input.value.slice(0, -1) : input.value + k
    changed()
  })
  history.addEventListener('click', e => {
    const b = e.target.closest('[data-recent]')
    if (!b) return
    input.value = b.dataset.recent
    changed()
    keys.querySelector('button').focus()
  })
  input.addEventListener('input', changed)
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    changed()
    keys.querySelector('button').focus()          // closes the TV's keyboard
  })
})()
