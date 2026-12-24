// ================= SEARCH =================

const searchInput         = document.getElementById('search-input')
const searchResults       = document.getElementById('search-results')
const searchWrapper       = document.getElementById('search-wrapper')
const searchMobileBtn     = document.getElementById('search-mobile-btn')
const searchCloseBtn      = document.getElementById('search-close-mobile')
const searchMoviesSection = document.getElementById('search-movies-section')
const searchMoviesGrid    = document.getElementById('search-movies')

let searchFocusIdx = -1
let searchSeq = 0

function setSearchFocus(idx) {
  const items = searchResults.querySelectorAll('.search-item')
  if (!items.length) return
  searchFocusIdx = Math.max(-1, Math.min(idx, items.length - 1))
  items.forEach((el, i) => el.classList.toggle('focused', i === searchFocusIdx))
  if (searchFocusIdx >= 0) items[searchFocusIdx].scrollIntoView({ block: 'nearest' })
}

function openDropdown() { searchResults.classList.add('active') }
function closeDropdown() { searchResults.classList.remove('active'); searchFocusIdx = -1 }

// ── Search history ──

function getSearchHistory() {
  try { return JSON.parse(lsGet('filmbox_history', '[]')) || [] } catch (e) { return [] }
}
function addToHistory(q) {
  const h = getSearchHistory().filter(t => t !== q)
  h.unshift(q)
  lsSet('filmbox_history', JSON.stringify(h.slice(0, 8)))
}

function removeFromHistory(q) {
  lsSet('filmbox_history', JSON.stringify(getSearchHistory().filter(t => t !== q)))
}

function showHistory() {
  searchFocusIdx = -1
  const h = getSearchHistory()
  if (!h.length) { closeDropdown(); return }
  searchResults.innerHTML = `
    <div class="search-section-head">
      <span>Nedávné hledání</span>
      <button type="button" class="search-clear" data-clear-history>Vymazat</button>
    </div>
    ${h.map(t => `
      <div class="search-item search-recent" data-history="${escapeHtml(t)}">
        <span class="recent-icon"><i class="bi bi-clock-history"></i></span>
        <span class="recent-text">${escapeHtml(t)}</span>
        <button type="button" class="recent-remove" data-remove-history="${escapeHtml(t)}" aria-label="Odebrat z historie" tabindex="-1"><i class="bi bi-x-lg"></i></button>
      </div>`).join('')}`
  openDropdown()
}

function isPlayable(item) {
  return item && item.poster_path && (item.media_type === 'movie' || item.media_type === 'tv' || item.title)
}

// → { list, people, corrected } — forgives typos (finder.js on the server)
async function fetchSearch(query, pages) {
  const data = await apiFetch(`/tmdb/find?q=${encodeURIComponent(query)}${pages ? '&pages=' + pages : ''}`)
  const list = (data.results || []).filter(isPlayable)
  rememberMovies(list)
  return { list, people: data.people || [], corrected: data.corrected || null }
}
function runQuery(q) { performSearch(q) }

// Search the video sites with the typed text as-is, bypassing TMDB.
function directSearchRow(query) {
  const sites = typeof sitesLabel === 'function' ? sitesLabel() : 'zdrojích'
  return `
    <div class="search-item search-direct" data-direct="${escapeHtml(query)}">
      <span class="search-hist-icon"><i class="bi bi-collection-play"></i></span>
      <div class="search-item-info">
        <h4>Hledat „${escapeHtml(query)}“ na zdrojích</h4>
        <p>${escapeHtml(sites)} </p>
      </div>
    </div>`
}

function openDirectSearch(query) {
  const q = String(query || '').trim()
  if (!q) return
  addToHistory(q)
  closeDropdown()
  closeSearchUI()
  openPrehrajSearch(q)
}

const PERSON_ROLES = { Acting: 'Herectví', Directing: 'Režie', Writing: 'Scénář', Production: 'Produkce', Sound: 'Hudba', Camera: 'Kamera', Creator: 'Tvorba' }
const personPhoto = (p, size) => p.profile_path ? `<img src="${tmdbImg(p.profile_path, size)}" alt="" loading="lazy"/>` : ''

async function performSearch(query) {
  const seq = ++searchSeq
  let found
  try { found = await fetchSearch(query) } catch (e) {
    // TMDB unreachable — the sites can still be searched directly.
    if (seq !== searchSeq) return
    searchFocusIdx = -1
    searchResults.innerHTML = '<div class="search-empty">Databáze filmů teď neodpovídá.</div>' + directSearchRow(query)
    openDropdown()
    return
  }
  if (seq !== searchSeq) return            // a newer query already answered
  searchFocusIdx = -1
  const titles = found.list.slice(0, 6).map(movie => {
    const year = (movie.release_date || movie.first_air_date || '').slice(0, 4)
    return `
      <div class="search-item" data-id="${movie.id}" data-type="${movie.media_type}">
        <img src="${tmdbImg(movie.poster_path, 'w92')}" alt="" loading="lazy"/>
        <div class="search-item-info">
          <h4>${escapeHtml(movie.title || movie.name)}</h4>
          <p><span class="tag">${movie.media_type === 'tv' ? 'Seriál' : 'Film'}</span>${year}${movie.vote_average ? ' · ★ ' + Number(movie.vote_average).toFixed(1) : ''}</p>
        </div>
      </div>`
  }).join('')
  const people = found.people.slice(0, 3).map(p => `
      <div class="search-item search-person" data-person="${p.id}">
        <span class="search-face">${personPhoto(p, 'w92') || '<i class="bi bi-person"></i>'}</span>
        <div class="search-item-info">
          <h4>${escapeHtml(p.name)}</h4>
          <p>${escapeHtml([PERSON_ROLES[p.department]].concat((p.known || []).join(', ')).filter(Boolean).join(' · '))}</p>
        </div>
      </div>`).join('')
  // Someone's name typed in full: that person goes first.
  const nameFirst = people && plain(found.people[0].name).indexOf(plain(query)) >= 0 && !found.list.some(m => plain(m.title || m.name).indexOf(plain(query)) >= 0)
  searchResults.innerHTML =
    (found.corrected ? `<div class="search-note">Nic přesného. Mysleli jste <b>${escapeHtml(found.corrected)}</b>?</div>` : '') +
    (titles || people ? (nameFirst ? people + titles : titles + people) : '<div class="search-empty">Žádný film, seriál ani herec tomu neodpovídá.</div>') +
    directSearchRow(query) +
    (titles ? '<div class="search-footer"><kbd>Enter</kbd> všechny výsledky i s filtry</div>' : '')
  openDropdown()
}
const plain = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')

// ── Results page: titles, people and uploads from the sites, with filters ──
const peopleBlock = document.getElementById('search-people-block')
const sourcesBlock = document.getElementById('search-sources-block')
const sourcesList = document.getElementById('search-sources')
const sourcesSub = document.getElementById('search-sources-sub')
const filterBar = document.getElementById('search-filters')
const THIS_YEAR = new Date().getFullYear()
const PERIODS = [['new', 'Posledních 5 let', THIS_YEAR - 4, 9999], ['2010', '2010–2019', 2010, 2019], ['2000', '2000–2009', 2000, 2009], ['1990', '90. léta', 1990, 1999], ['old', 'Starší', 0, 1989]]
let resultList = [], resultSeq = 0
let resultFilter = { type: '', period: '', genre: '' }

const yearOf = m => parseInt((m.release_date || m.first_air_date || '').slice(0, 4), 10) || 0
function matches(m, f) {
  if (f.type && m.media_type !== f.type) return false
  if (f.genre && !(m.genre_ids || []).some(id => GENRE_NAMES[id] === f.genre)) return false
  const p = f.period && PERIODS.filter(x => x[0] === f.period)[0]
  return !p || (yearOf(m) >= p[2] && yearOf(m) <= p[3])
}

// Only offer what would show something: each filter counts with the other two applied.
function renderFilters() {
  const f = resultFilter
  const left = change => resultList.some(m => matches(m, Object.assign({}, f, change)))
  const chip = (kind, value, label) => `<button class="chip${f[kind] === value ? ' active' : ''}" data-filter="${kind}" data-value="${escapeHtml(value)}" aria-pressed="${f[kind] === value}">${escapeHtml(label)}</button>`
  const group = (kind, options) => {
    const shown = options.filter(o => f[kind] === o[0] || left({ [kind]: o[0] }))
    return shown.length > 1 || (shown.length && f[kind]) ? `<div class="filter-group">${shown.map(o => chip(kind, o[0], o[1])).join('')}</div>` : ''
  }
  const names = []
  resultList.forEach(m => (m.genre_ids || []).forEach(id => { if (GENRE_NAMES[id] && names.indexOf(GENRE_NAMES[id]) < 0) names.push(GENRE_NAMES[id]) }))
  filterBar.innerHTML = resultList.length < 2 ? '' :
    group('type', [['movie', 'Filmy'], ['tv', 'Seriály']]) + group('period', PERIODS) + group('genre', names.sort((a, b) => a.localeCompare(b, 'cs')).map(n => [n, n]))
}
function renderResults() {
  const shown = resultList.filter(m => matches(m, resultFilter))
  searchMoviesGrid.innerHTML = shown.map((m, i) => buildCard(m, { index: i })).join('')
}
filterBar.addEventListener('click', e => {
  const b = e.target.closest('[data-filter]')
  if (!b) return
  const kind = b.dataset.filter, value = b.dataset.value
  resultFilter[kind] = resultFilter[kind] === value ? '' : value      // the same chip again = off
  renderFilters()
  renderResults()
  const again = Array.prototype.filter.call(filterBar.querySelectorAll('[data-filter]'), x => x.dataset.filter === kind && x.dataset.value === value)[0]
  if (again) again.focus({ preventScroll: true })
})

function clearSearchResults() {
  resultSeq++
  resultList = []
  searchMoviesGrid.innerHTML = ''
  filterBar.innerHTML = ''
  peopleBlock.style.display = sourcesBlock.style.display = searchMoviesSection.style.display = 'none'
}
window.clearSearchResults = clearSearchResults

// opts.live: while typing on the TV — no scrolling or focus changes
window.showResults = async function (query, opts) {
  const live = opts && opts.live
  const seq = ++resultSeq
  const title = document.getElementById('search-results-title'), sub = document.getElementById('search-results-sub')
  searchMoviesSection.dataset.query = query
  title.textContent = `Výsledky pro „${query}“`
  if (!live || !resultList.length) { sub.textContent = ''; filterBar.innerHTML = ''; searchMoviesGrid.innerHTML = renderSkeletonsHTML(6) }
  sourcesBlock.style.display = 'none'
  searchMoviesSection.style.display = 'block'
  searchMoviesSection.classList.add('in')
  let found = { list: [], people: [], corrected: null }, failed = false
  try { found = await fetchSearch(query, live ? 1 : 3) } catch (e) { failed = true }
  if (seq !== resultSeq) return
  resultList = found.list
  resultFilter = { type: '', period: '', genre: '' }
  sub.textContent = failed ? 'Databáze filmů teď neodpovídá. Zkuste to za chvíli.'
    : found.corrected ? `Přesně tohle neznáme, ukazujeme nejbližší: ${found.corrected}`
    : found.list.length || found.people.length ? '' : 'Žádný film, seriál ani herec tomu neodpovídá. Zkuste kratší nebo původní název.'
  document.getElementById('search-people').innerHTML = found.people.map(p => `
    <div class="cast-item" tabindex="0" role="button" data-actor="${p.id}">
      ${personPhoto(p, 'w185') || '<div class="cast-placeholder"><i class="bi bi-person"></i></div>'}
      <span>${escapeHtml(p.name)}</span><small>${escapeHtml(PERSON_ROLES[p.department] || '')}</small>
    </div>`).join('')
  peopleBlock.style.display = found.people.length ? '' : 'none'
  renderFilters()
  renderResults()
}

let foundUploads = []
window.loadSearchSources = async function (query) {
  if (document.body.classList.contains('kids')) return
  const seq = resultSeq
  const mine = () => seq === resultSeq && searchMoviesSection.dataset.query === query
  sourcesBlock.style.display = ''
  sourcesSub.textContent = `Hledám na ${sitesLabel()}…`
  sourcesList.innerHTML = ''
  try {
    const res = await fetch(`/search?q=${encodeURIComponent(query)}${sitesParam()}`)
    if (!res.ok) throw new Error('')
    const all = (await res.json()).filter(r => r && r.url)
    if (!mine()) return
    foundUploads = all
    const best = relevantResults(all, query)
    const shown = (best.length ? best : all).slice().sort((a, b) => sourceScore(b) - sourceScore(a)).slice(0, 6)
    sourcesSub.textContent = shown.length ? 'Tady jsou i věci, které databáze filmů nezná.' : 'Na zdrojích se nic nenašlo.'
    sourcesList.innerHTML = shown.map((r, i) => sourceItemHTML(r, i, false)).join('')
  } catch (e) {
    if (mine()) sourcesSub.textContent = 'Zdroje teď neodpovídají.'
  }
}
sourcesList.addEventListener('click', e => {
  const b = e.target.closest('[data-url]')
  if (b) playFoundSource(b.dataset.url, foundUploads, searchMoviesSection.dataset.query)
})
peopleBlock.addEventListener('click', e => {
  const p = e.target.closest('[data-actor]')
  if (p) openActorModal(parseInt(p.dataset.actor, 10))
})

// Enter in the search box
async function showAllResults(query) {
  addToHistory(query)
  closeDropdown()
  searchSeq++                              // a suggestion still on its way must not reopen the dropdown
  clearTimeout(searchDebounce)
  closeSearchUI()
  searchInput.blur()
  const done = window.showResults(query)
  window.loadSearchSources(query)
  window.scrollTo({ top: Math.max(0, searchMoviesSection.getBoundingClientRect().top + window.pageYOffset - 90), behavior: 'smooth' })
  await done
  const first = searchMoviesGrid.querySelector('.movie-card') || document.getElementById('direct-search-movies')
  if (first && document.body.classList.contains('kbd') && !topModal()) setTimeout(() => first.focus({ preventScroll: true }), 300)
}

function selectSearchItem(id, type) {
  const movie = searchDataMap[id]
  if (!movie) return
  const title = movie.title || movie.name
  addToHistory(searchInput.value.trim() || title)
  closeDropdown()
  openDetailModal(movie.id, type || movie.media_type || 'movie', title)
}

searchResults.addEventListener('click', e => {
  const remove = e.target.closest('[data-remove-history]')
  if (remove) {
    e.stopPropagation()                              // the button is re-rendered away; don't let "click outside" close the list
    removeFromHistory(remove.dataset.removeHistory)
    showHistory()
    searchInput.focus()
    return
  }
  if (e.target.closest('[data-clear-history]')) {
    lsSet('filmbox_history', '[]')
    closeDropdown()
    searchInput.focus()
    return
  }
  const item = e.target.closest('.search-item')
  if (!item) return
  if (item.dataset.direct != null) { openDirectSearch(item.dataset.direct); return }
  if (item.dataset.history != null) {
    searchInput.value = item.dataset.history
    runQuery(item.dataset.history)
    searchInput.focus()
    return
  }
  if (item.dataset.person) {
    closeDropdown()
    openActorModal(parseInt(item.dataset.person, 10))
    return
  }
  selectSearchItem(parseInt(item.dataset.id, 10), item.dataset.type)
})

searchInput.addEventListener('focus', () => {
  if (window.openTvSearch) { searchInput.blur(); window.openTvSearch(); return }
  if (!searchInput.value.trim()) showHistory()
  else if (searchResults.innerHTML) openDropdown()
})

let searchDebounce = null
searchInput.addEventListener('input', () => {
  clearTimeout(searchDebounce)
  const q = searchInput.value.trim()
  if (q.length < 2) {
    if (!q) showHistory(); else closeDropdown()
    return
  }
  searchDebounce = setTimeout(() => runQuery(q), 280)
})

searchInput.addEventListener('keydown', e => {
  const active = searchResults.classList.contains('active')
  const items = searchResults.querySelectorAll('.search-item')
  if (e.key === 'ArrowDown' && active && items.length) {
    e.preventDefault()
    setSearchFocus(searchFocusIdx + 1)
  } else if (e.key === 'ArrowUp' && active && searchFocusIdx >= 0) {
    e.preventDefault()
    setSearchFocus(searchFocusIdx - 1)
  } else if (e.key === 'Delete' && active && searchFocusIdx >= 0 && items[searchFocusIdx] && items[searchFocusIdx].dataset.history != null) {
    // Delete removes the highlighted recent search.
    e.preventDefault()
    const idx = searchFocusIdx
    removeFromHistory(items[searchFocusIdx].dataset.history)
    showHistory()
    setSearchFocus(Math.min(idx, searchResults.querySelectorAll('.search-item').length - 1))
  } else if (e.key === 'Enter') {
    e.preventDefault()
    if (active && searchFocusIdx >= 0 && items[searchFocusIdx]) items[searchFocusIdx].click()
    else if (searchInput.value.trim().length >= 2) {
      showAllResults(searchInput.value.trim())
    }
  }
})

document.addEventListener('click', e => {
  if (!e.target.closest('.search-wrapper') && !e.target.closest('#search-mobile-btn')) closeDropdown()
})

// Called by tv.js on Back/Esc. Returns true if something was closed.
window.closeSearchUI = function () {
  let closed = false
  if (searchResults.classList.contains('active')) { closeDropdown(); closed = true }
  if (searchWrapper.classList.contains('mobile-open')) { searchWrapper.classList.remove('mobile-open'); closed = true }
  if (document.activeElement === searchInput) { searchInput.blur(); closed = true }
  return closed
}

// ── Mobile search overlay ──

searchMobileBtn.addEventListener('click', () => {
  searchWrapper.classList.add('mobile-open')
  searchInput.focus()
})
searchCloseBtn.addEventListener('click', () => {
  window.closeSearchUI()
  searchInput.value = ''
})

document.getElementById('clear-search-movies').addEventListener('click', () => {
  clearSearchResults()
})

// ── "/" focuses search from anywhere (unless already typing in a field) ──
document.addEventListener('keydown', e => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return
  const t = e.target
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
  if (topModal()) return
  e.preventDefault()
  if (getComputedStyle(searchMobileBtn).display !== 'none') searchWrapper.classList.add('mobile-open')
  searchInput.focus()
})

document.getElementById('direct-search-movies').addEventListener('click', () => openDirectSearch(searchMoviesSection.dataset.query))
