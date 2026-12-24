// ================= POSITION BACKUP =================
// The player writes the position here every few seconds and removes it once the server
// confirms it. Whatever is left (TV switched off, Wi-Fi gone, server restarting) is sent
// by the next page that opens. Loaded by the home page and by player.html.
// localStorage filmbox_unsaved: { "profile|key": { at, body } }

;(function () {
  'use strict'
  const STORE = 'filmbox_unsaved'
  const LIMIT = 40

  function read() {
    try { const v = JSON.parse(localStorage.getItem(STORE) || '{}'); return v && typeof v === 'object' ? v : {} } catch (e) { return {} }
  }
  function write(all) {
    const keys = Object.keys(all)
    keys.sort((a, b) => all[b].at - all[a].at).slice(LIMIT).forEach(k => delete all[k])
    try { if (keys.length) localStorage.setItem(STORE, JSON.stringify(all)); else localStorage.removeItem(STORE) } catch (e) {}
  }
  const entryOf = v => Object.assign({}, v.body, { updatedAt: new Date(v.at).toISOString() })

  function keep(pid, key, body) {
    const all = read(), at = Date.now()
    all[pid + '|' + key] = { at, body }
    write(all)
    return at
  }
  // `at`: only if nothing newer was written since that save started.
  function clear(pid, key, at) {
    const all = read(), v = all[pid + '|' + key]
    if (!v || (at && v.at > at)) return
    delete all[pid + '|' + key]
    write(all)
  }
  function get(pid, key) {
    const v = read()[pid + '|' + key]
    return v ? entryOf(v) : null
  }

  // What the server has, with newer positions from this device on top.
  function merge(pid, map) {
    const all = read()
    Object.keys(all).forEach(k => {
      if (k.indexOf(pid + '|') !== 0) return
      const key = k.slice(pid.length + 1), mine = entryOf(all[k]), theirs = map[key]
      if (!theirs || String(theirs.updatedAt || '') < mine.updatedAt) map[key] = mine
    })
    return map
  }

  // Send what's left for this profile. A refused one (deleted profile, bad data) is dropped;
  // when the server is away or wants the PIN it stays for next time.
  function flush(pid) {
    const all = read()
    return Promise.all(Object.keys(all).filter(k => k.indexOf(pid + '|') === 0).map(k => {
      const v = all[k], key = k.slice(pid.length + 1)
      return fetch('/api/profiles/' + encodeURIComponent(pid) + '/progress/' + encodeURIComponent(key), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({}, v.body, { age: Math.max(0, Date.now() - v.at) }))
      }).then(r => { if (r.ok || r.status === 400 || r.status === 404) clear(pid, key, v.at) }, () => {})
    }))
  }

  window.FilmBoxProgress = { keep, clear, get, merge, flush }
})()
