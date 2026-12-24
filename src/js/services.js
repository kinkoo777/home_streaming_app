// ================= MY SUBSCRIPTIONS =================
// Streaming services this profile pays for (Settings → Zdroje; TMDB ids in settings.services).
// A title that runs on one of them says so in its detail, with a button that opens the
// service; the home page gets a row and Procházet a filter. Data: JustWatch via TMDB.

;(function () {
  'use strict'
  let all = null
  const mine = () => ((getActiveProfile() || {}).settings || {}).services || []
  window.myServices = mine

  // Where to look the title up. Anything else opens its page on JustWatch.
  const OPEN = [
    [/netflix/i, q => 'https://www.netflix.com/search?q=' + q],
    [/disney/i, () => 'https://www.disneyplus.com/'],
    [/prime video|amazon/i, q => 'https://www.primevideo.com/search?phrase=' + q],
    [/apple tv/i, q => 'https://tv.apple.com/search?term=' + q],
    [/\bmax\b|hbo/i, () => 'https://www.max.com/'],
    [/skyshowtime/i, () => 'https://www.skyshowtime.com/'],
    [/voyo/i, () => 'https://voyo.nova.cz/']
  ]
  function urlFor(name, title, link) {
    const o = OPEN.filter(x => x[0].test(name))[0]
    return o ? o[1](encodeURIComponent(title)) : /^https:\/\//.test(link || '') ? link : null
  }

  // ── Detail (called by detail.js with what /tmdb/providers returned) ──
  window.renderOwned = function (box, p, title) {
    box.innerHTML = ''
    const ids = mine(), seen = {}
    const have = ['flatrate', 'free', 'ads'].reduce((l, k) => l.concat(p[k] || []), []).filter(x => ids.indexOf(x.provider_id) >= 0 && !seen[x.provider_id] && (seen[x.provider_id] = 1))
    box.style.display = have.length ? '' : 'none'
    if (!have.length) return
    box.innerHTML = '<strong>Máte v předplatném</strong>' + have.map(x => {
      const url = urlFor(x.provider_name, title, p.link)
      return `<a class="owned-service" tabindex="0" ${url && !window.IS_TV ? `href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"` : 'role="button"'} data-service="${escapeHtml(x.provider_name)}">` +
        (x.logo_path ? `<img src="${tmdbImg(x.logo_path, 'w92')}" alt="">` : '') + `<span>${window.IS_TV ? '' : 'Otevřít '}${escapeHtml(x.provider_name)}</span></a>`
    }).join('')
  }
  document.addEventListener('click', e => {
    const a = e.target.closest('.owned-service')
    // A TV can't play these services in a web page; their own app can.
    if (a && !a.hasAttribute('href')) showToast(`Film najdete v aplikaci ${a.dataset.service} na televizi`)
  })

  // ── Home row ──
  let seq = 0
  window.reloadServices = async function () {
    const section = document.getElementById('services-section'), ids = mine(), s = ++seq
    document.getElementById('browse-mine').style.display = ids.length ? '' : 'none'
    if (!ids.length) { section.style.display = 'none'; return }
    const get = type => apiFetch(`/tmdb/discover?type=${type}&services=${ids.join(',')}`).then(d => (d.results || []).filter(m => m.poster_path).map(m => Object.assign({ media_type: type }, m)), () => [])
    const [films, series] = await Promise.all([get('movie'), get('tv')])
    if (s !== seq) return
    const list = []
    for (let i = 0; i < Math.max(films.length, series.length); i++) { if (films[i]) list.push(films[i]); if (series[i]) list.push(series[i]) }
    rememberMovies(list)
    const names = (all || []).filter(x => ids.indexOf(x.id) >= 0).map(x => x.name)
    document.getElementById('services-sub').textContent = names.slice(0, 4).join(', ')
    document.getElementById('services-movies').innerHTML = list.slice(0, 30).map((m, i) => buildCard(m, { index: i })).join('')
    section.style.display = list.length ? 'block' : 'none'
    if (window.updateRowArrows) window.updateRowArrows(document.getElementById('services-movies'))
  }

  // ── Settings → Zdroje ──
  const grid = document.getElementById('settings-services')
  let showAll = false
  const load = () => all ? Promise.resolve(all) : apiFetch('/tmdb/services').then(l => (all = l))
  function draw(focusId) {
    const ids = mine()
    const list = all.filter((x, i) => showAll || i < 12 || ids.indexOf(x.id) >= 0)
    grid.innerHTML = list.map(x => `<button class="service${ids.indexOf(x.id) >= 0 ? ' active' : ''}" data-id="${x.id}" aria-pressed="${ids.indexOf(x.id) >= 0}">` +
      (x.logo ? `<img src="${tmdbImg(x.logo, 'w92')}" alt="">` : '') + `<span>${escapeHtml(x.name)}</span><i class="bi bi-check-circle-fill"></i></button>`).join('') +
      (list.length < all.length ? `<button class="btn btn-ghost btn-sm" data-all>Zobrazit všech ${all.length} služeb</button>` : '')
    const again = focusId && grid.querySelector(`[data-id="${focusId}"]`)
    if (again) again.focus()
  }
  window.renderServices = () => load().then(() => draw(), () => { grid.innerHTML = '<p class="settings-hint">Seznam služeb se teď nepodařilo načíst.</p>' })
  grid.addEventListener('click', async e => {
    if (e.target.closest('[data-all]')) { showAll = true; draw(); return }
    const b = e.target.closest('[data-id]')
    if (!b) return
    const id = parseInt(b.dataset.id, 10), ids = mine()
    b.classList.toggle('active')
    try { await window.saveProfileSettings({ services: ids.indexOf(id) >= 0 ? ids.filter(x => x !== id) : ids.concat(id) }) }
    catch (err) { showToast('Chyba: ' + err.message) }
    draw(id)
    window.reloadServices()
  })

  document.addEventListener('DOMContentLoaded', () => { if (mine().length) load().catch(() => {}).then(window.reloadServices) })
})()
