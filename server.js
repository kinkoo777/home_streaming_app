require('dotenv').config();
const admin = require('./admin');          // first: it collects console.error for the Server page
const express = require('express');
const { JSDOM } = require('jsdom');
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

function getSystemChromium() {
  if (process.platform !== 'linux') return undefined
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    try {
      const p = execSync(`which ${bin}`, { encoding: 'utf8' }).trim()
      if (p) return p
    } catch {}
  }
  return undefined
}
const { fetchVideoPage, fetchFastsharePage, fetchSledujtetoPage, getMp4Info, handleStream, isAllowedCdnUrl, cleanTrackLabel } = require('./stream');
const sec = require('./security');
const subtitles = require('./subtitles');
const { srtToVtt } = subtitles;
const { profiles: profilesDB, favorites: favoritesDB, watched: watchedDB, watchlists: watchlistsDB, progress: progressDB, intros: introsDB, history: historyDB, ratings: ratingsDB, household: householdDB, sanitizeProfile, DATA_DIR } = require('./db');
sec.useSessionStore(path.join(DATA_DIR, 'sessions.json'));
const taste = require('./src/js/taste');
const csfd = require('./csfd');
const introdetect = require('./introdetect');
const kidsFilter = require('./kids');
const { createFinder } = require('./finder');
const { createLibrary, libraryDirs } = require('./library');
const notify = require('./notify');
const { createDownloads } = require('./downloads');
const { createPicker } = require('./aipick');
const { computeStats, PERIODS } = require('./stats');
const { computeWrapped } = require('./wrapped');
const cast = require('./cast');
const relevance = require('./src/js/relevance');
const { normalizeUrl, detectFunnel } = require('./funnel');
const rooms = require('./rooms');
const { createCache, tmdbTtl } = require('./cache');
const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;
// Watch-together guests: a second, minimal server (room page + room API only) — the
// one to expose to the internet. GUEST_PORT=0 turns it off. PUBLIC_URL = its public
// address (e.g. https://pi.tailnet-name.ts.net from Tailscale Funnel), used in links.
const GUEST_PORT = process.env.GUEST_PORT !== undefined && process.env.GUEST_PORT !== '' ? parseInt(process.env.GUEST_PORT, 10) || 0 : PORT + 1;
const PUBLIC_URL = normalizeUrl(process.env.PUBLIC_URL);       // "pi.x.ts.net" works too
// Without PUBLIC_URL: a Tailscale Funnel to the guest port, if one is on (checked every 30 s).
let funnelUrl = null;
function refreshFunnel() {
    if (PUBLIC_URL || !GUEST_PORT) return;
    detectFunnel(GUEST_PORT, url => {
        if (url === funnelUrl) return;
        funnelUrl = url;
        console.log(url ? `Tailscale Funnel nalezen — odkazy na místnosti: ${url}` : 'Tailscale Funnel pro hosty už neběží');
    });
}
refreshFunnel();
setInterval(refreshFunnel, 30 * 1000).unref();

// ── Headless browser (fallback video extraction) ──
// Launched on first use, relaunched if Chromium dies, closed after 10 min idle,
// and at most 2 tabs at a time so parallel requests can't exhaust memory.
let browser = null;
let browserLaunch = null;
let browserIdleTimer = null;
const MAX_PAGES = 2;
let openPages = 0;
const pageWaiters = [];

async function getBrowser() {
    if (browser && browser.connected !== false) return browser;
    if (!browserLaunch) {
        browserLaunch = puppeteer.launch({
            headless: true,
            executablePath: getSystemChromium() || undefined,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        }).then(b => {
            browser = b;
            b.on('disconnected', () => {
                if (browser === b) browser = null;
                console.log('Headless prohlížeč ukončen — při další potřebě se spustí znovu');
            });
            return b;
        }).finally(() => { browserLaunch = null; });
    }
    return browserLaunch;
}

// Run fn(page) in a fresh tab, respecting the tab limit.
async function withPage(fn) {
    if (openPages >= MAX_PAGES) await new Promise(r => pageWaiters.push(r));
    openPages++;
    clearTimeout(browserIdleTimer);
    let p = null;
    try {
        p = await (await getBrowser()).newPage();
        return await fn(p);
    } finally {
        if (p) await p.close().catch(() => {});
        openPages--;
        const next = pageWaiters.shift();
        if (next) next();
        if (!openPages) {
            browserIdleTimer = setTimeout(() => { if (!openPages && browser) browser.close().catch(() => {}); }, 10 * 60 * 1000);
            if (browserIdleTimer.unref) browserIdleTimer.unref();
        }
    }
}


// No CORS: only pages served from here may use the API. Browsers also send an Origin
// header with cross-site POST/PUT/DELETE — refuse those, so another website open on
// the home network can't change or delete profiles (CORS alone doesn't stop simple
// text/plain or form posts).
function sameOrigin(req) {
    const origin = req.get('origin');
    if (!origin) return true;                    // same-origin GETs, curl, old engines
    try { return new URL(origin).host === req.get('host'); } catch { return false; }
}
app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || sameOrigin(req)) return next();
    res.status(403).json({ error: 'Požadavek z cizí stránky byl odmítnut' });
});
app.use('/vendor', express.static(path.join(__dirname, 'src', 'vendor'), { maxAge: '30d' }));          // fonts + icons
app.use(express.static(path.join(__dirname, 'src')));
// Room for the largest valid bodies (watchlists: 1000 titles each; profile pictures: 300 kB).
app.use(express.json({ limit: '2mb' }));

// ── Cache (persisted to disk so it survives restarts; lifetimes in cache.js) ──
const cache = createCache(path.join(DATA_DIR, 'tmdb-cache.json'));
const getCache = key => cache.get(key);
const setCache = (key, data, ttl) => cache.set(key, data, ttl);

// ── TMDB helper ──
const TMDB_READ_TOKEN = process.env.TMDB_READ_TOKEN;
if (!TMDB_READ_TOKEN) {
    console.error('Chybí TMDB_READ_TOKEN — nastavte ho v .env (viz .env.example)');
    process.exit(1);
}
const TMDB_AUTH = 'Bearer ' + TMDB_READ_TOKEN;
const TMDB_TIMEOUT = 8000;
const tmdbPending = new Map();         // path → promise: the same question is asked only once at a time
async function tmdbRequest(path) {
    for (let attempt = 0; ; attempt++) {
        let res;
        try {
            res = await fetch('https://api.themoviedb.org/3' + path, {
                headers: { accept: 'application/json', Authorization: TMDB_AUTH },
                signal: AbortSignal.timeout(TMDB_TIMEOUT)
            });
            if (res.ok) return await res.json();
        } catch { res = null; }
        // One more try for a dropped connection, a busy server or the rate limit.
        const retry = !res || res.status === 429 || res.status >= 500;
        if (!retry || attempt >= 1) {
            const err = new Error(res && res.status === 401 ? 'TMDB odmítlo přístupový token' : 'TMDB neodpovědělo');
            err.retryable = retry;
            throw err;
        }
        await new Promise(r => setTimeout(r, 400));
    }
}
function tmdbFetch(path) {
    const key = 'tmdb:' + path;
    const cached = getCache(key);
    if (cached) return Promise.resolve(cached);
    if (tmdbPending.has(path)) return tmdbPending.get(path);
    const job = tmdbRequest(path).then(data => {
        setCache(key, data, tmdbTtl(path));
        return data;
    }, err => {
        // TMDB is down: yesterday's rows beat an empty page.
        const old = err.retryable ? cache.stale(key) : null;
        if (old) return old;
        throw err;
    }).finally(() => tmdbPending.delete(path));
    tmdbPending.set(path, job);
    return job;
}

// ── TMDB proxy endpoints ──
// ── Kids profiles (kids.js): ?kids=1 → children's titles only ──
const { KIDS_DISCOVER, NOT_FOR_KIDS } = kidsFilter;
app.use('/tmdb', kidsFilter.middleware);

app.get('/tmdb/search', async (req, res) => {
    const q = req.query.q;
    if (!q) return res.status(400).json({ error: 'Chybí q' });
    if (typeof q !== 'string' || q.length > 200) return res.status(400).json({ error: 'Neplatný dotaz' });
    try { res.json(await tmdbFetch(`/search/multi?language=cs-CZ&query=${encodeURIComponent(q)}`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// The search box: films, series and people, forgiving typos (finder.js). ?pages=1–3
const finder = createFinder({ tmdbFetch });
app.get('/tmdb/find', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length > 200) return res.status(400).json({ error: 'Neplatný dotaz' });
    try {
        const r = await finder.find(q, Math.min(3, Math.max(1, parseInt(req.query.pages, 10) || 1)));
        res.json(req.kids ? { ...r, people: [], corrected: null } : r);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/tmdb/hero', async (req, res) => {
    const p = req.kids ? `/discover/movie?language=cs-CZ&with_genres=10751&sort_by=popularity.desc&${KIDS_DISCOVER}` : '/trending/movie/week?language=cs-CZ';
    try { res.json(await tmdbFetch(p)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/tmdb/details', async (req, res) => {
    const id = sec.toId(req.query.id);
    const type = sec.tmdbType(req.query.type);
    if (!id || !type) return res.status(400).json({ error: 'Neplatné id nebo type (movie|tv)' });
    try {
        const [details, credits] = await Promise.all([
            tmdbFetch(`/${type}/${id}?language=cs-CZ`),
            tmdbFetch(`/${type}/${id}/credits?language=cs-CZ`)
        ]);
        res.json({ ...details, cast: (credits.cast || []).slice(0, 8) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/tmdb/videos', async (req, res) => {
    const id = sec.toId(req.query.id);
    const type = sec.tmdbType(req.query.type);
    if (!id || !type) return res.status(400).json({ error: 'Neplatné id nebo type (movie|tv)' });
    // Czech videos first, English ones when there are none (most films have no Czech trailer).
    try { res.json(await tmdbFetch(`/${type}/${id}/videos?language=cs-CZ&include_video_language=cs,en,null`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// Where else it streams in Czechia (TMDB's JustWatch data): { link, flatrate, free, ads, rent, buy }.
app.get('/tmdb/providers', async (req, res) => {
    const id = sec.toId(req.query.id);
    const type = sec.tmdbType(req.query.type);
    if (!id || !type) return res.status(400).json({ error: 'Neplatné id nebo type (movie|tv)' });
    try {
        const d = await tmdbFetch(`/${type}/${id}/watch/providers`);
        res.json((d.results && d.results.CZ) || {});
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// The streaming services available in Czechia, best known first → [{ id, name, logo }].
app.get('/tmdb/services', async (req, res) => {
    try {
        const lists = await Promise.all(['movie', 'tv'].map(t => tmdbFetch(`/watch/providers/${t}?language=cs-CZ&watch_region=CZ`)));
        const seen = new Map();
        lists.forEach(d => (d.results || []).forEach(p => {
            const rank = p.display_priorities && p.display_priorities.CZ != null ? p.display_priorities.CZ : p.display_priority || 999;
            const was = seen.get(p.provider_id);
            if (!was || rank < was.rank) seen.set(p.provider_id, { id: p.provider_id, name: p.provider_name, logo: p.logo_path || null, rank });
        }));
        res.json([...seen.values()].sort((a, b) => a.rank - b.rank).slice(0, 60).map(({ id, name, logo }) => ({ id, name, logo })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ČSFD rating ?title=&original=&year= → { rating, votes, url } | { rating: null }.
// Cached a week (a day when ČSFD has nothing / can't be reached).
app.get('/api/csfd', async (req, res) => {
    const t = s => (typeof s === 'string' ? s.trim().slice(0, 200) : '');
    const title = t(req.query.title), original = t(req.query.original);
    const year = parseInt(req.query.year, 10) || null;
    if (!title && !original) return res.status(400).json({ error: 'Chybí název' });
    const key = 'csfd:' + [title, original, year].join('|').toLowerCase();
    const cached = getCache(key);
    if (cached) return res.json(cached);
    let out = { rating: null };
    try { out = (await csfd.lookup({ title, original, year })) || { rating: null }; }
    catch (err) { console.error('ČSFD:', err.message); }
    setCache(key, out, out.rating != null ? 7 * 24 * 3600 * 1000 : 24 * 3600 * 1000);
    res.json(out);
});

app.get('/tmdb/similar', async (req, res) => {
    const id = sec.toId(req.query.id);
    const type = sec.tmdbType(req.query.type);
    if (!id || !type) return res.status(400).json({ error: 'Neplatné id nebo type (movie|tv)' });
    try { res.json(await tmdbFetch(`/${type}/${id}/similar?language=cs-CZ`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// Cinema / digital / disc release dates per country (the "Brzy vyjde" calendar).
app.get('/tmdb/release_dates', async (req, res) => {
    const id = sec.toId(req.query.id);
    if (!id) return res.status(400).json({ error: 'Neplatné id' });
    try { res.json(await tmdbFetch(`/movie/${id}/release_dates`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/tmdb/actor', async (req, res) => {
    const id = sec.toId(req.query.id);
    if (!id) return res.status(400).json({ error: 'Neplatné id' });
    try {
        const [person, credits] = await Promise.all([
            tmdbFetch(`/person/${id}?language=cs-CZ`),
            tmdbFetch(`/person/${id}/combined_credits?language=cs-CZ`)
        ]);
        // Czech biography is often empty — fall back to English
        let biography = person.biography;
        if (!biography) {
            const personEn = await tmdbFetch(`/person/${id}?language=en-US`);
            biography = personEn.biography || '';
        }
        // Directors and creators: what they made, not the odd cameo.
        const maker = ['Directing', 'Writing', 'Creator'].includes(person.known_for_department);
        const made = (credits.crew || []).filter(m => ['Director', 'Creator', 'Series Director'].includes(m.job));
        const seen = new Set();
        const works = (maker ? made : credits.cast || []).concat(maker ? [] : made)
            .filter(m => { const k = m.media_type + m.id; if (!m.poster_path || seen.has(k)) return false; seen.add(k); return true; })
            .sort((a, b) => (b.vote_count || 0) - (a.vote_count || 0))
            .slice(0, 20);
        res.json({ ...person, biography, works });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/tmdb/season', async (req, res) => {
    const id = sec.toId(req.query.id);
    const season = sec.season(req.query.season);
    if (!id || season == null) return res.status(400).json({ error: 'Neplatné id nebo season' });
    try { res.json(await tmdbFetch(`/tv/${id}/season/${season}?language=cs-CZ`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/tmdb/movies', async (req, res) => {
    const paths = {
        popular:   '/movie/popular?language=cs-CZ',
        trending:  '/trending/all/week?language=cs-CZ',
        top_rated: '/movie/top_rated?language=cs-CZ'
    };
    const kidsPaths = {
        popular:   `/discover/movie?language=cs-CZ&with_genres=10751&sort_by=popularity.desc&${KIDS_DISCOVER}`,
        trending:  `/discover/movie?language=cs-CZ&with_genres=16&sort_by=popularity.desc&${KIDS_DISCOVER}`,
        top_rated: `/discover/movie?language=cs-CZ&with_genres=10751&sort_by=vote_average.desc&vote_count.gte=300&${KIDS_DISCOVER}`
    };
    const p = (req.kids ? kidsPaths : paths)[req.query.type];
    if (!p) return res.status(400).json({ error: 'Neznámý type' });
    const page = Math.min(500, Math.max(1, parseInt(req.query.page, 10) || 1));   // TMDB caps at 500
    try { res.json(await tmdbFetch(p + `&page=${page}`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// Recommendations for one title (used to build "Doporučeno pro vás").
app.get('/tmdb/recommendations', async (req, res) => {
    const id = sec.toId(req.query.id);
    const type = sec.tmdbType(req.query.type);
    if (!id || !type) return res.status(400).json({ error: 'Neplatné id nebo type (movie|tv)' });
    try { res.json(await tmdbFetch(`/${type}/${id}/recommendations?language=cs-CZ`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// Browse by genre / year range / sort ("Procházet").
const DISCOVER_SORT = { popular: 'popularity.desc', rating: 'vote_average.desc', newest: null };
app.get('/tmdb/discover', async (req, res) => {
    const type = sec.tmdbType(req.query.type);
    if (!type) return res.status(400).json({ error: 'type musí být movie nebo tv' });
    const sort = Object.prototype.hasOwnProperty.call(DISCOVER_SORT, req.query.sort) ? req.query.sort : 'popular';
    const q = new URLSearchParams({ language: 'cs-CZ', include_adult: 'false' });
    q.set('sort_by', DISCOVER_SORT[sort] || (type === 'tv' ? 'first_air_date.desc' : 'primary_release_date.desc'));
    if (sort === 'rating') q.set('vote_count.gte', '200');                         // keep obscure 10/10s out
    if (sort === 'newest') q.set(type === 'tv' ? 'first_air_date.lte' : 'primary_release_date.lte', new Date().toISOString().slice(0, 10));
    const genre = sec.toId(req.query.genre);
    if (genre) q.set('with_genres', String(genre));
    if (req.kids) {
        if (!genre) q.set('with_genres', type === 'tv' ? '10762' : '10751');
        q.set('without_genres', NOT_FOR_KIDS.join(','));
    }
    // Only what runs on these services in a subscription: ?services=8,337
    const services = String(req.query.services || '').split(',').map(s => sec.toId(s)).filter(Boolean).slice(0, 40);
    if (services.length) {
        q.set('watch_region', 'CZ');
        q.set('with_watch_providers', services.join('|'));
        q.set('with_watch_monetization_types', 'flatrate|free|ads');
    }
    // Year range (decade chips in the UI): from / to, inclusive.
    const from = sec.toId(req.query.from), to = sec.toId(req.query.to);
    const field = type === 'tv' ? 'first_air_date' : 'primary_release_date';
    if (from && from >= 1900 && from <= 2100) q.set(field + '.gte', from + '-01-01');
    if (to && to >= 1900 && to <= 2100) q.set(field + '.lte', to + '-12-31');
    q.set('page', String(Math.min(500, Math.max(1, parseInt(req.query.page, 10) || 1))));
    try { res.json(await tmdbFetch(`/discover/${type}?${q}`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// A film series (TMDB collection) with its parts.
app.get('/tmdb/collection', async (req, res) => {
    const id = sec.toId(req.query.id);
    if (!id) return res.status(400).json({ error: 'Neplatné id' });
    try { res.json(await tmdbFetch(`/collection/${id}?language=cs-CZ`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// Client diagnostics (TV debugging): the page posts small event batches, which
// only end up in the server log. Size- and rate-limited per IP.
const clientLogHits = new Map();   // ip → { minute, count }
app.post('/api/client-log', (req, res) => {
    const ip = req.ip || '';
    const minute = Math.floor(Date.now() / 60000);
    const hit = clientLogHits.get(ip);
    if (hit && hit.minute === minute && hit.count >= 30) return res.status(429).end();
    clientLogHits.set(ip, hit && hit.minute === minute ? { minute, count: hit.count + 1 } : { minute, count: 1 });
    const events = req.body && Array.isArray(req.body.events) ? req.body.events.slice(0, 50) : [];
    const page = String(req.body && req.body.page || '').slice(0, 40);
    for (const ev of events) {
        const line = JSON.stringify({ event: String(ev && ev.event || '').slice(0, 40), t: ev && ev.t, data: ev && ev.data });
        console.log(`[client ${ip}${page}] ${line.slice(0, 600)}`);
    }
    res.status(204).end();
});

app.get('/tmdb/genres', async (req, res) => {
    const type = sec.tmdbType(req.query.type);
    if (!type) return res.status(400).json({ error: 'type musí být movie nebo tv' });
    try { res.json(await tmdbFetch(`/genre/${type}/list?language=cs-CZ`)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Online subtitles (OpenSubtitles, optional — see subtitles.js) ──
app.get('/subs/status', (req, res) => res.json({ enabled: subtitles.enabled() }));

app.get('/subs/search', async (req, res) => {
    const tmdbId = sec.toId(req.query.tmdbId);
    const type = sec.tmdbType(req.query.type);
    if (!tmdbId || !type) return res.status(400).json({ error: 'Neplatné tmdbId nebo type' });
    const season = sec.toId(req.query.season);
    const episode = sec.toId(req.query.episode);
    const key = `subs:${type}:${tmdbId}:${season}:${episode}`;
    const cached = getCache(key);
    if (cached) return res.json(cached);
    try {
        const list = await subtitles.search({ tmdbId, type, season, episode });
        setCache(key, list);
        res.json(list);
    } catch (err) {
        res.status(err.code === 503 ? 503 : 502).json({ error: err.message });
    }
});

app.get('/subs/file/:fileId', async (req, res) => {
    try {
        const vtt = await subtitles.download(req.params.fileId);
        res.set('Content-Type', 'text/vtt; charset=utf-8');
        res.send(vtt);
    } catch (err) {
        res.status(err.code === 503 ? 503 : 502).json({ error: err.message });
    }
});



function makeAbsolute(elements, base) {
    elements.forEach(v => {
        v.querySelectorAll('a[href]').forEach(a => {
            const href = a.getAttribute('href');
            if (href && href.startsWith('/')) a.setAttribute('href', base + href);
        });
        v.querySelectorAll('img[src], img[data-src]').forEach(img => {
            const dataSrc = img.getAttribute('data-src');
            if (dataSrc) {
                const abs = dataSrc.startsWith('/') ? base + dataSrc : dataSrc;
                img.setAttribute('src', abs);
                img.removeAttribute('data-src');
            } else {
                const src = img.getAttribute('src');
                if (src && src.startsWith('/')) img.setAttribute('src', base + src);
            }
        });
    });
}

async function searchPrehrajto(q) {
    const response = await fetch(
        `https://prehrajto.cz/hledej/${encodeURIComponent(q)}`,
        { headers: { 'User-Agent': 'Mozilla/5.0' } }
    );
    if (!response.ok) throw new Error('Prehrajto neodpovědělo');

    const html = await response.text();
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    const wrappers = [...doc.querySelectorAll('.video-wrapper')];
    makeAbsolute(wrappers, 'https://prehrajto.cz');
    const text = (root, sel) => { const el = root.querySelector(sel); return el ? el.textContent.replace(/\s+/g, ' ').trim() : null; };

    // Structured results — the client renders its own cards (never raw site HTML).
    return wrappers.map(w => {
        const a = w.querySelector('a.video--link[href], a[href]');
        if (!a) return null;
        const title = text(w, '.video__title') || a.getAttribute('title') || '';
        const thumb = w.querySelector('img.thumb1, img.thumb');
        const res = (title.match(/(2160|1080|720|480)p/i) || [])[1];
        return {
            title: title.trim(),
            url: a.getAttribute('href'),
            thumb: thumb ? thumb.getAttribute('src') : null,
            duration: text(w, '.video__tag--time'),
            size: text(w, '.video__tag--size'),
            format: text(w, '.video__tag--format'),
            res: res ? parseInt(res, 10) : null,
            dub: /cz\s*dab|dabing|czdab/i.test(title),
            subs: /titulky|cz\s*tit|\btit\b/i.test(title),
            source: 'prehrajto'
        };
    }).filter(r => r && r.url && isAllowedVideoUrl(r.url));
}

// fastshare.cloud loads results over AJAX (test2.php, base64 term) and returns
// an empty list to non-browser User-Agents.
async function searchFastshare(q) {
    const term = Buffer.from(q, 'utf8').toString('base64');
    const params = new URLSearchParams({
        u: '', term, search_purpose: '0', search_resolution: '0', plain_search: '0',
        limit: '1', order: '', type: 'video', step: '4', view: 'cz'
    });
    const response = await fetch(`https://fastshare.cloud/test2.php?${params}`, {
        headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest', Referer: 'https://fastshare.cloud/' },
        signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error('FastShare neodpovědělo');

    const doc = new JSDOM(await response.text()).window.document;
    const items = [...doc.querySelectorAll('li.search_item')];
    makeAbsolute(items, 'https://fastshare.cloud');
    const text = el => el ? el.textContent.replace(/\s+/g, ' ').trim() : null;
    // jsdom's querySelector() misses descendant matches on every item after the
    // first in this markup; querySelectorAll() finds them reliably.
    const one = (root, sel) => root.querySelectorAll(sel)[0] || null;

    return items.map(li => {
        const url = li.getAttribute('data-file-url') || one(li, '.video_detail a[href]')?.getAttribute('href');
        if (!url) return null;
        // Fallback: ".../11331345/matrix-1-1999-cz-dabing.mkv" → "matrix 1 1999 cz dabing mkv"
        const title = text(one(li, '.video_detail p a'))
            || decodeURIComponent(url.split('/').pop() || '').replace(/[-_.]+/g, ' ').trim();
        const thumb = one(li, 'img.videoThumbnail');
        const times = [...li.querySelectorAll('.vd_view .video_time')];
        const duration = text(times.find(t => t.querySelectorAll('.fa-clock-o').length));
        const size = text(one(li, '.vd_view .video_time.pull-right'));
        // "1920x800" → 1080, else fall back to a "1080p" tag in the file name
        const dims = times.map(text).map(t => t && t.match(/^(\d{3,4})x(\d{3,4})$/)).find(Boolean);
        const w = dims ? parseInt(dims[1], 10) : 0;
        const nameRes = (title.match(/(2160|1080|720|480)p/i) || [])[1];
        const res = w >= 3200 ? 2160 : w >= 1600 ? 1080 : w >= 1100 ? 720 : w > 0 ? 480 : nameRes ? parseInt(nameRes, 10) : null;
        const ext = (url.match(/\.([a-z0-9]{2,4})(?:$|\?)/i) || [])[1];
        return {
            title,
            url,
            thumb: thumb ? thumb.getAttribute('src') : null,
            duration,
            size,
            format: ext ? ext.toUpperCase() : null,
            res,
            dub: /cz\s*dab|dabing|czdab/i.test(title),
            subs: /titulky|cz\s*tit|\btit\b/i.test(title),
            source: 'fastshare'
        };
    }).filter(r => r && r.url && isAllowedVideoUrl(r.url));
}

// sledujteto.cz has a JSON search API (the page itself is an empty Vue shell).
async function searchSledujteto(q) {
    const response = await fetch(`https://www.sledujteto.cz/api/web/videos?${new URLSearchParams({ query: q, page: '1' })}`, {
        headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
        signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error('Sledujteto neodpovědělo');
    const files = ((await response.json()).data || {}).files || [];

    // "2h 9m 15s" → "02:09:15" (same shape as the other sources)
    const hms = t => {
        const m = String(t || '').match(/(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i);
        if (!m || !m[0].trim()) return null;
        return [m[1], m[2], m[3]].map(n => String(+n || 0).padStart(2, '0')).join(':');
    };

    return files.filter(f => f && !f.is_nsfw && f.is_processed !== false).map(f => {
        const title = String(f.name || f.filename || '').trim();
        const w = parseInt(String(f.movie_resolution || f.resolution || '').split('*')[0], 10) || 0;
        const nameRes = (title.match(/(2160|1080|720|480)p/i) || [])[1];
        const res = w >= 3200 ? 2160 : w >= 1600 ? 1080 : w >= 1100 ? 720 : w > 0 ? 480 : nameRes ? parseInt(nameRes, 10) : null;
        return {
            title,
            url: f.full_url || (f.url ? 'https://www.sledujteto.cz' + f.url : null),
            thumb: f.preview || null,
            duration: hms(f.movie_duration || f.duration),
            size: f.filesize || null,
            format: f.movie_codec ? String(f.movie_codec).toUpperCase() : null,
            res,
            dub: /cz\s*dab|dabing|czdab/i.test(title),
            subs: /titulky|cz\s*tit|\btit\b/i.test(title),
            source: 'sledujteto'
        };
    }).filter(r => r.url && isAllowedVideoUrl(r.url));
}

const SEARCHERS = { prehrajto: searchPrehrajto, fastshare: searchFastshare, sledujteto: searchSledujteto };

// ?sources=prehrajto,fastshare → only those sites; missing/empty → all of them.
function pickSources(raw) {
    const list = typeof raw === 'string' ? raw.split(',').map(s => s.trim()).filter(s => SEARCHERS[s]) : [];
    return list.length ? [...new Set(list)] : Object.keys(SEARCHERS);
}

// All chosen sites at once → combined results. Throws only if every site failed.
async function searchSources(q, sources) {
    const norm = q.toLowerCase().trim();
    // Cached per site, so toggling a source on/off doesn't refetch the others.
    const settled = await Promise.allSettled(sources.map(async name => {
        const key = `search5:${name}:${norm}`;
        const cached = getCache(key);
        if (cached) return cached;
        const results = await SEARCHERS[name](q);
        setCache(key, results);
        return results;
    }));
    // One site being down shouldn't hide the others' results.
    const failed = settled.filter(s => s.status === 'rejected');
    failed.forEach(f => console.error('SEARCH ERROR:', f.reason && f.reason.message));
    if (failed.length === settled.length) throw failed[0].reason;
    return settled.flatMap(s => s.status === 'fulfilled' ? s.value : []);
}

app.get('/search', async (req, res) => {
    const q = req.query.q;
    if (!q) return res.status(400).json({ error: 'Chybí query parameter "q"' });
    if (typeof q !== 'string' || q.length > 200) return res.status(400).json({ error: 'Neplatný dotaz' });
    try { res.json(await searchSources(q, pickSources(req.query.sources))); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Sources for watch-together rooms ──
// what = { tmdbId, mediaType: 'movie' | 'tv', episode: { season, number } | null }
// Uploads that really are this film / episode (relevance.js), best first by the
// room host's preferences (CZ dub / original, resolution) — what the room's
// source chooser lists.
const pad2 = n => String(n).padStart(2, '0');
async function listRoomSources(what, prefs) {
    const tv = what.mediaType === 'tv';
    const d = await tmdbFetch(`/${tv ? 'tv' : 'movie'}/${what.tmdbId}?language=cs-CZ`);
    const names = [...new Set((tv ? [d.name, d.original_name] : [d.title, d.original_title]).filter(Boolean))];
    const episode = tv && what.episode ? { season: what.episode.season, number: what.episode.number } : null;
    const code = episode ? ` S${pad2(episode.season)}E${pad2(episode.number)}` : '';
    const seen = new Set();
    const pool = [];
    for (const name of names) {
        let results = [];
        try { results = await searchSources(name + code, Object.keys(SEARCHERS)); } catch { continue; }
        for (const r of relevance.filterSources(results, { names, mediaType: tv ? 'tv' : 'movie', episode })) {
            if (r.url && !seen.has(r.url)) { seen.add(r.url); pool.push(r); }
        }
        if (pool.length >= 3) break;
    }
    return {
        title: (names[0] || 'Film') + code, posterPath: d.poster_path || null, episode, code: code.trim() || null,
        sources: relevance.rankSources(pool, prefs || {}).slice(0, 40).map(r => ({
            url: r.url, title: r.title, duration: r.duration || null, size: r.size || null, res: r.res || null,
            dub: !!r.dub, subs: !!r.subs, source: r.source || 'prehrajto', thumb: r.thumb || null
        }))
    };
}

// The same list for the player: more backups when the ones it came with are used up.
// ?id=603&type=movie | ?id=1399&type=tv&season=1&episode=2, &audio=&quality= (profile prefs)
app.get('/api/sources', async (req, res) => {
    const id = sec.toId(req.query.id);
    const tv = req.query.type === 'tv';
    const season = parseInt(req.query.season, 10), number = parseInt(req.query.episode, 10);
    if (!id || (tv && !(season >= 0 && number > 0))) return res.status(400).json({ error: 'Neplatný titul' });
    const prefs = {
        audioPref: ['dub', 'original', 'any'].includes(req.query.audio) ? req.query.audio : undefined,
        qualityPref: ['2160', '1080', '720'].includes(req.query.quality) ? req.query.quality : undefined
    };
    try { res.json(await listRoomSources({ tmdbId: id, mediaType: tv ? 'tv' : 'movie', episode: tv ? { season, number } : null }, prefs)); }
    catch (err) { res.status(502).json({ error: 'Zdroje se nepodařilo načíst' }); }
});

// → a player payload for the room. With `url`: exactly that upload, which must be one
// listRoomSources offers (search results are cached, so this is cheap); without:
// the first of the top three that resolves.
async function findRoomPlayer(what, prefs, url) {
    const list = await listRoomSources(what, prefs);
    const order = url ? list.sources.filter(s => s.url === url) : list.sources.slice(0, 3);
    if (url && !order.length) throw new Error('Tento zdroj už není v nabídce — načtěte seznam znovu');
    for (const pick of order) {
        try {
            const source = await resolveVideo(pick.url);
            const tv = what.mediaType === 'tv';
            return {
                title: list.title, tmdbId: what.tmdbId, mediaType: tv ? 'tv' : 'movie', posterPath: list.posterPath,
                episode: list.episode, episodeLabel: list.code,
                progressKey: list.code ? `${what.tmdbId}:${list.code}` : String(what.tmdbId),
                source, sourceSite: pick.source,
                alternatives: list.sources.filter(r => r !== pick).slice(0, 6)
                    .map(r => ({ url: r.url, title: r.title, source: r.source, dub: r.dub, res: r.res }))
            };
        } catch (err) {
            console.error('Zdroj pro místnost nefunguje:', pick.url, err.message);
        }
    }
    throw new Error(url ? 'Tento zdroj teď nefunguje — zkuste jiný' : `Pro „${list.title}“ se nenašel žádný funkční zdroj`);
}

// Film search for room members (the guest server has no other access to TMDB).
const roomTmdb = {
    slim: m => ({
        tmdbId: m.id, title: m.title || m.original_title || '', year: (m.release_date || '').slice(0, 4) || null,
        posterPath: m.poster_path || null, rating: m.vote_average ? Math.round(m.vote_average * 10) / 10 : null,
        overview: (m.overview || '').slice(0, 240)
    }),
    async search(q) {
        const d = await tmdbFetch(`/search/movie?language=cs-CZ&include_adult=false&query=${encodeURIComponent(q)}`);
        return (d.results || []).slice(0, 12).map(roomTmdb.slim);
    },
    async trending() {
        const d = await tmdbFetch('/trending/movie/week?language=cs-CZ');
        return (d.results || []).slice(0, 12).map(roomTmdb.slim);
    },
    async movie(id) {
        return roomTmdb.slim(await tmdbFetch(`/movie/${id}?language=cs-CZ`));
    }
};

// ── Search suggestions (each site's own "našeptávač") ──

const SUGGESTERS = {
    prehrajto: async q => {
        const r = await fetch(`https://prehrajto.cz/api/v1/public/suggest/${encodeURIComponent(q)}`, {
            headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(4000)
        });
        return ((await r.json()).items || []).map(i => i && i.name);
    },
    fastshare: async q => {
        const r = await fetch(`https://fastshare.cloud/search.php?${new URLSearchParams({ term: q })}`, {
            headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest' }, signal: AbortSignal.timeout(4000)
        });
        const list = await r.json();
        return Array.isArray(list) ? list.map(i => typeof i === 'string' ? i : i && (i.value || i.label)) : [];
    },
    sledujteto: async q => {
        const r = await fetch(`https://www.sledujteto.cz/api/web/search/suggestions?${new URLSearchParams({ query: q })}`, {
            headers: { 'User-Agent': UA, 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' }, signal: AbortSignal.timeout(4000)
        });
        const terms = ((await r.json()).data || {}).terms || [];
        return Array.isArray(terms) ? terms : Object.values(terms);
    }
};

// Short-lived and in-memory only — suggestions would bloat the persisted cache.
const suggestCache = new Map();
async function cachedSuggest(name, q) {
    const key = name + ':' + q;
    const hit = suggestCache.get(key);
    if (hit && Date.now() - hit.ts < 10 * 60 * 1000) return hit.data;
    const data = (await SUGGESTERS[name](q)).filter(t => typeof t === 'string' && t.trim()).map(t => t.trim());
    suggestCache.set(key, { data, ts: Date.now() });
    if (suggestCache.size > 500) suggestCache.delete(suggestCache.keys().next().value);
    return data;
}

// → [{ term, sources: ['fastshare', …] }], interleaved by each site's own ranking.
app.get('/suggest', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    if (q.length < 2 || q.length > 100) return res.json([]);
    const sources = pickSources(req.query.sources);
    const lists = await Promise.all(sources.map(name => cachedSuggest(name, q).catch(err => {
        console.error('SUGGEST ERROR:', name, err.message);
        return [];
    })));

    const key = t => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
    const merged = new Map();
    const longest = Math.max(0, ...lists.map(l => l.length));
    for (let i = 0; i < longest; i++) {
        lists.forEach((list, s) => {
            const term = list[i];
            if (!term) return;
            const k = key(term);
            if (!merged.has(k)) merged.set(k, { term, sources: [] });
            const entry = merged.get(k);
            if (!entry.sources.includes(sources[s])) entry.sources.push(sources[s]);
        });
    }
    res.json([...merged.values()].slice(0, 10));
});

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/117.0.0.0 Safari/537.36';
const BLOCK_TYPES = ['image', 'stylesheet', 'font'];

async function getVideoPrehrajto(url) {
    return withPage(async p => {
        await p.setUserAgent(UA);

        // Capture video stream URLs from network traffic — fires before DOM update
        const captured = new Set();
        const subsCaptured = new Set();
        await p.setRequestInterception(true);
        p.on('request', req => {
            try {
                const u = req.url();
                if (/\.(m3u8|mp4|mkv|webm)(\?|$)/i.test(u)) captured.add(u);
                if (/\.(vtt|srt)(\?|$)/i.test(u)) subsCaptured.add(u);
                if (BLOCK_TYPES.includes(req.resourceType())) {
                    req.abort().catch(() => {});
                } else {
                    req.continue().catch(() => {});
                }
            } catch (err) {
                // Silently handle request interception errors
                console.error('Request interception error:', err.message);
            }
        });

        // Read metadata from DOM as soon as it's available
        // Increased timeout and using fallback strategy
        try {
            await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        } catch (navError) {
            // If domcontentloaded times out, try with networkidle as fallback
            console.log('Navigation timeout, retrying with networkidle2...');
            await p.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
        }

        const metadata = await p.evaluate(() =>
            Array.from(document.querySelectorAll('div.video-wrap')).map(w => {
                const metas = w.querySelectorAll(':scope > meta[itemprop]');
                let name = null, duration = null, thumbnail = null;
                for (const m of metas) {
                    const prop = m.getAttribute('itemprop');
                    if (prop === 'name') name = m.content;
                    else if (prop === 'duration') duration = m.content;
                    else if (prop === 'thumbnailUrl') thumbnail = m.content;
                }
                // Subtitle <track> elements declared on the player, if any
                const tracks = Array.from(w.querySelectorAll('track')).map(t => ({
                    src:   t.src || t.getAttribute('src'),
                    label: t.label || t.getAttribute('label') || t.srclang || 'Titulky',
                    lang:  t.srclang || t.getAttribute('srclang') || ''
                })).filter(t => t.src);
                return { name, duration, thumbnail, tracks };
            })
        );

        // Wait for the video network request (max 8s)
        const deadline = Date.now() + 8000;
        while (captured.size === 0 && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 150));
        }

        if (captured.size === 0) throw new Error('Nepodařilo se zachytit video URL');

        // Merge subtitle tracks: those declared in the DOM plus any .vtt/.srt seen on the wire.
        const netSubs = [...subsCaptured].map(src => ({ src, label: 'Titulky', lang: '' }));

        return [...captured].map((src, i) => {
            const meta = metadata[i] ?? metadata[0] ?? {};
            const subtitles = [...(meta.tracks || []), ...netSubs]
                .filter((s, idx, arr) => arr.findIndex(x => x.src === s.src) === idx);
            return { ...meta, videoSrc: src, subtitles };
        });
    });
}

function hostOf(raw) {
    try {
        const u = new URL(raw);
        return (u.protocol === 'https:' || u.protocol === 'http:') ? u.hostname.toLowerCase() : null;
    } catch {
        return null;
    }
}

function isFastshareUrl(raw) {
    const host = hostOf(raw);
    return !!host && (host === 'fastshare.cloud' || host === 'www.fastshare.cloud');
}

function isSledujtetoUrl(raw) {
    const host = hostOf(raw);
    return !!host && (host === 'sledujteto.cz' || host === 'www.sledujteto.cz');
}

// Only allow scraping prehraj.to / fastshare / sledujteto hosts — prevents SSRF via attacker-supplied url
function isAllowedVideoUrl(raw) {
    const host = hostOf(raw);
    if (!host) return false;
    return host === 'prehrajto.cz' || host.endsWith('.prehrajto.cz') || isFastshareUrl(raw) || isSledujtetoUrl(raw);
}


// Proxy + normalize subtitle files (avoids cross-origin <track> failures).
// A subtitle file from the CDN (or an OpenSubtitles download) as WebVTT.
async function loadSubtitle(src) {
    const online = /^\/subs\/file\/(\d+)$/.exec(src);
    if (online) return subtitles.download(online[1]);
    // Subtitle files live on prehraj.to's CDN (premiumcdn.net), not prehrajto.cz itself.
    if (!isAllowedCdnUrl(src)) throw Object.assign(new Error('Nepovolená URL'), { code: 400 });
    const r = await fetch(src, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw Object.assign(new Error('Titulky se nepodařilo načíst'), { code: 502 });
    const text = await r.text();
    return /\.srt(\?|$)/i.test(src) || !/^\s*WEBVTT/.test(text) ? srtToVtt(text) : text;
}

app.get('/get_subtitle', async (req, res) => {
    const url = req.query.url;
    if (!url) return res.status(400).json({ error: 'Chybí query parameter "url"' });
    if (!isAllowedCdnUrl(url)) return res.status(400).json({ error: 'Nepovolená URL' });
    try {
        const vtt = await loadSubtitle(url);
        res.set('Content-Type', 'text/vtt; charset=utf-8');
        res.send(vtt);
    } catch (err) {
        res.status(err.code === 502 ? 502 : 500).json({ error: err.message });
    }
});

// Legacy headless-browser extraction → same shape as fetchVideoPage().
async function getVideoViaBrowser(url) {
    const vids = await getVideoPrehrajto(url);
    const first = vids[0] || {};
    const subs = new Map();
    vids.forEach(v => (v.subtitles || []).forEach(s => subs.set(s.src, { ...s, label: cleanTrackLabel(s.label, s.lang) })));
    return {
        name: first.name, duration: first.duration, thumbnail: first.thumbnail,
        qualities: vids.map((v, i) => ({ src: v.videoSrc, label: vids.length > 1 ? 'Zdroj ' + (i + 1) : 'Auto', res: null })),
        subtitles: [...subs.values()]
    };
}

// Returns { name, duration, thumbnail, width, height, pageUrl,
//           qualities: [{ src, label, res, hdr, transfer }], subtitles: [{ src, label, lang, default }] }
// Page URL (prehraj.to / fastshare / sledujteto) → { name, duration, …, qualities, subtitles, pageUrl }.
// Shared by /get_video and the watch-together rooms (refreshing expired links).
async function resolveVideo(url) {
    console.log(`Fetching video from: ${url}`);
    let video = null;
    if (isFastshareUrl(url)) {
        // Free stream is a plain <video><source> on the file page.
        video = await fetchFastsharePage(url);
    } else if (isSledujtetoUrl(url)) {
        // Stream link is issued per play via services/add-file-link.
        video = await fetchSledujtetoPage(url);
    } else {
        // Fast path: sources are listed in the page's inline script.
        try {
            video = await fetchVideoPage(url);
            if (!video.qualities.length) video = null;
        } catch (err) {
            console.error('Page extraction failed, falling back to browser:', err.message);
        }
        if (!video) {
            video = await getVideoViaBrowser(url);
        }
    }
    if (!video.qualities.length) throw new Error('Nepodařilo se získat odkaz na video');

    // Flag HDR-tagged files so the player can route them through /stream.
    await Promise.all(video.qualities.map(async q => {
        const info = await Promise.race([
            getMp4Info(q.src),
            new Promise(r => setTimeout(() => r(null), 6000))
        ]);
        q.transfer = info ? info.transfer : 'unknown';
        q.hdr = !!(info && info.hdr);
    }));

    console.log(`Found ${video.qualities.length} quality variant(s): ${video.qualities.map(q => q.label + (q.hdr ? ' HDR' : '')).join(', ')}`);
    return { ...video, pageUrl: url };
}

app.get('/get_video', async (req, res) => {
    const url = req.query.url;
    if (!url) return res.status(400).json({ error: 'Chybí query parameter "url"' });
    if (!isAllowedVideoUrl(url)) return res.status(400).json({ error: 'Nepovolená URL' });

    try {
        res.json(await resolveVideo(url));
    } catch (err) {
        console.error('VIDEO ERROR:', err);
        if (err.name === 'TimeoutError') {
            res.status(504).json({
                error: 'Časový limit vypršel při načítání stránky. Zkuste to prosím znovu.'
            });
        } else {
            res.status(500).json({ error: err.message });
        }
    }
});

// Range-aware proxy that rewrites HDR colour tags to BT.709 (see stream.js).
app.get('/stream', (req, res) => handleStream(req, res).catch(err => {
    console.error('STREAM ERROR:', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
}));



// ── "Pustit na TV" (cast.js) ──
app.get('/api/cast/receiver', (req, res) => { cast.connect(req, res); });
app.get('/api/cast/devices', (req, res) => res.json(cast.list()));
app.get('/api/cast/:id', (req, res) => {
    const d = cast.get(req.params.id);
    if (!d) return res.status(404).json({ error: 'Televize není připojená' });
    res.json(d);
});
// The TV player's playback state, for the phone remote. Also accepted as text/plain (beacon).
app.post('/api/cast/:id/state', express.json({ type: 'text/plain' }), (req, res) => {
    const key = req.get('x-cast-key') || (req.body && req.body.key);
    if (!cast.setState(req.params.id, String(key || ''), req.body)) return res.status(403).json({ error: 'Neznámý přijímač' });
    res.status(204).end();
});

// A player payload (what the source picker hands the player) from another device:
// every link must point at the allowed video sites. Returns an error message or null.
// local: also files served by FilmBox itself (saved copies, own library) — for the TV at
// home; guests of a watch-together room can't reach those.
const LOCAL_FILE = /^\/(downloads|library)\/[0-9a-f]{12}\/(video|sub\/\d{1,2})$/;
function checkPlayer(p, local) {
    const allowed = u => isAllowedCdnUrl(u) || (local === true && LOCAL_FILE.test(u));
    const src = p && p.source;
    if (!p || typeof p !== 'object' || !src || !Array.isArray(src.qualities) || !src.qualities.length || src.qualities.length > 12) return 'Chybí video';
    if (!src.qualities.every(q => q && typeof q.src === 'string' && allowed(q.src))) return 'Nepovolený odkaz na video';
    const subsOk = s => s && typeof s.src === 'string' && (allowed(s.src) || /^\/subs\/file\/\d+$/.test(s.src));
    if (src.subtitles != null && !(Array.isArray(src.subtitles) && src.subtitles.every(subsOk))) return 'Nepovolené titulky';
    if (src.pageUrl != null && !isAllowedVideoUrl(src.pageUrl)) return 'Nepovolená stránka videa';
    if (p.alternatives != null && !(Array.isArray(p.alternatives) && p.alternatives.every(a => a && isAllowedVideoUrl(a.url)))) return 'Nepovolený záložní zdroj';
    return null;
}

// What a phone may tell the TV to play: a checked player payload plus the profile
// (looked up here — a PIN profile needs the phone's own session, which is then
// passed on to the TV).
function castPlayCommand(req, b) {
    const profile = profilesDB.get(String(b.profileId || ''));
    if (!profile) return { status: 404, error: 'Profil nenalezen' };
    if (profile.pinHash && !sec.hasSession(req, profile.id)) return { status: 401, error: 'Vyžadován PIN' };
    const p = b.player;
    const bad = checkPlayer(p, true);
    if (bad) return { status: 400, error: bad };
    const startAt = Number(b.startAt);
    return {
        command: {
            type: 'play',
            player: p,
            profile: sanitizeProfile(profile),
            token: profile.pinHash ? req.get('x-profile-token') : null,
            startAt: Number.isFinite(startAt) && startAt >= 0 && startAt < 1e6 ? startAt : 0
        }
    };
}

const REMOTE_COMMANDS = ['toggle', 'pause', 'resume', 'seek', 'seekTo', 'next', 'stop', 'subs'];
app.post('/api/cast/:id/command', (req, res) => {
    const b = req.body || {};
    let command;
    if (b.type === 'play') {
        const r = castPlayCommand(req, b);
        if (r.error) return res.status(r.status).json({ error: r.error });
        command = r.command;
    } else if (b.type === 'room') {
        // Open a watch-together room on the TV (it joins as "Televize").
        const room = String(b.room || '');
        if (!/^[A-Za-z0-9_-]{16,64}$/.test(room) || !rooms._rooms.has(room)) return res.status(404).json({ error: 'Místnost nenalezena' });
        command = { type: 'room', room };
    } else if (REMOTE_COMMANDS.includes(b.type)) {
        command = { type: b.type };
        if (b.type === 'seek') {
            const by = Number(b.by);
            if (!Number.isFinite(by) || Math.abs(by) > 3600) return res.status(400).json({ error: 'Neplatný posun' });
            command.by = by;
        }
        if (b.type === 'seekTo') {
            const to = Number(b.to);
            if (!Number.isFinite(to) || to < 0 || to > 1e6) return res.status(400).json({ error: 'Neplatný čas' });
            command.to = to;
        }
    } else {
        return res.status(400).json({ error: 'Neznámý příkaz' });
    }
    if (!cast.send(req.params.id, command)) return res.status(404).json({ error: 'Televize není připojená' });
    res.json({ ok: true });
});

// ── Watch together (rooms.js) ──
// Links point at the guest server: its public address (PUBLIC_URL or a detected
// Tailscale Funnel), otherwise the address the host reached us on — which only
// works at home / inside Tailscale.
function roomLinks(hostname, id) {
    const pub = PUBLIC_URL || funnelUrl;
    if (pub) return { link: `${pub}/r/${id}`, public: true };
    return { link: `http://${hostname}:${GUEST_PORT || PORT}${GUEST_PORT ? '/r/' + id : '/watch.html?room=' + id}`, public: false };
}
// Marathon in rooms: the episode after S{season}E{number} (next season after a finale), or null.
const episodes = require('./src/js/episodes');
async function nextEpisodeOf(tmdbId, season, number) {
    let show = null;
    try { show = await tmdbFetch(`/tv/${tmdbId}?language=cs-CZ`); } catch (e) { return null; }
    const r = episodes.nextEpisode(show, season, number);
    return r.next ? { season: r.next.season, number: r.next.number } : null;
}
const roomOpts = { checkPlayer, resolveVideo, handleStream, loadSubtitle, linkFor: roomLinks, listSources: listRoomSources, findPlayer: findRoomPlayer, tmdb: roomTmdb, nextEpisode: nextEpisodeOf };
app.use('/api/rooms', rooms.router(Object.assign({ canCreate: true }, roomOpts)));

// ── Intros (skip-intro marks per show + season, shared by all profiles) ──
app.get('/api/intros/:tmdbId', (req, res) => {
    const tmdbId = sec.toId(req.params.tmdbId);
    if (!tmdbId) return res.status(400).json({ error: 'Neplatné tmdbId' });
    res.json(introsDB.list(tmdbId));
});
app.put('/api/intros/:tmdbId/:season', (req, res) => {
    const tmdbId = sec.toId(req.params.tmdbId);
    const season = sec.season(req.params.season);
    const marks = sec.intro(req.body);
    if (!tmdbId || season == null) return res.status(400).json({ error: 'Neplatné parametry' });
    if (!marks) return res.status(400).json({ error: 'Úvod musí začít v první půlhodině a trvat 5 s až 5 min' });
    introsDB.set(tmdbId, season, marks);
    res.json({ ok: true, season, ...marks });
});
// ── Automatic intro + credits detection (introdetect.js, needs ffmpeg) ──
// The player asks for it when a season has no mark yet: { episode, src } where src is
// this episode's (lowest quality) CDN link. The other episode is found like rooms do.
const introDetector = introdetect.createDetector({
    intros: introsDB,
    findEpisodeSrc: async (tmdbId, season, number) => {
        try {
            const p = await findRoomPlayer({ tmdbId, mediaType: 'tv', episode: { season, number } }, {});
            const low = p.source.qualities.slice().sort((a, b) => (a.res || 9999) - (b.res || 9999))[0];
            return low ? low.src : null;
        } catch (e) { return null; }
    }
});
app.post('/api/intros/:tmdbId/:season/detect', async (req, res) => {
    if (process.env.FILMBOX_AUTO_INTRO === '0') return res.status(403).json({ error: 'Rozpoznávání úvodů je vypnuté' });
    const tmdbId = sec.toId(req.params.tmdbId);
    const season = sec.season(req.params.season);
    const episode = parseInt(req.body && req.body.episode, 10);
    const src = req.body && req.body.src;
    if (!tmdbId || !season || !(episode > 0 && episode < 1000)) return res.status(400).json({ error: 'Neplatné parametry' });
    if (typeof src !== 'string' || !isAllowedCdnUrl(src)) return res.status(400).json({ error: 'Nepovolený odkaz na video' });
    if (!(await introdetect.hasFfmpeg())) return res.status(501).json({ error: 'Na serveru chybí ffmpeg' });
    const job = introDetector.request({ tmdbId, season, episode, src });
    res.status(202).json({ status: job.status });
});
app.get('/api/intros/:tmdbId/:season/detect', (req, res) => {
    const tmdbId = sec.toId(req.params.tmdbId);
    const season = sec.season(req.params.season);
    if (!tmdbId || season == null) return res.status(400).json({ error: 'Neplatné parametry' });
    const job = introDetector.status(tmdbId, season);
    res.json(job ? { status: job.status, error: job.error || null } : { status: 'none' });
});

app.delete('/api/intros/:tmdbId/:season', (req, res) => {
    const tmdbId = sec.toId(req.params.tmdbId);
    const season = sec.season(req.params.season);
    if (!tmdbId || season == null) return res.status(400).json({ error: 'Neplatné parametry' });
    res.json({ ok: introsDB.remove(tmdbId, season) });
});

// ====================
// PROFILES API
// ====================
// All input goes through security.js validators. Profiles with a PIN require a
// session token (X-Profile-Token / ?t=) for everything below except listing.

function libraryDelete(db) {
    return (req, res) => {
        const tmdbId = sec.toId(req.params.tmdbId);
        const mediaType = sec.mediaType(req.params.mediaType);
        if (!tmdbId || !mediaType) return res.status(400).json({ error: 'Neplatné parametry' });
        if (!db.remove(req.params.id, tmdbId, mediaType)) return res.status(404).json({ error: 'Položka nenalezena' });
        res.json({ ok: true });
    };
}

function libraryAdd(db) {
    return (req, res) => {
        const entry = sec.libraryEntry(req.body);
        if (!entry) return res.status(400).json({ error: 'tmdbId, mediaType (movie|tv) a title jsou povinné' });
        try {
            res.status(201).json(db.add(Object.assign({ profileId: req.params.id }, entry)));
        } catch (err) {
            res.status(err.code === 409 ? 409 : 400).json({ error: err.message });
        }
    };
}

app.get('/api/profiles', (req, res) => {
    res.json(profilesDB.list().map(sanitizeProfile));
});

app.post('/api/profiles', (req, res) => {
    const { changes, error } = sec.profileChanges(req.body, true);
    if (error) return res.status(400).json({ error });
    try {
        const profile = profilesDB.create({ name: changes.name, picture: changes.picture || null, theme: changes.theme || 'dark', kids: !!changes.kids });
        res.status(201).json(sanitizeProfile(profile));
    } catch (err) {
        res.status(err.code === 409 ? 409 : 400).json({ error: err.message });
    }
});

// Verify a PIN attempt → { ok, token }. Rate-limited; doesn't need a session.
// ── Household: parent PIN for kids profiles ──
app.get('/api/household', (req, res) => res.json({ parentPin: householdDB.hasParentPin() }));
function parentPinOk(req, res, pin) {
    const wait = sec.retryAfter(req, 'parent');
    if (wait) {
        res.set('Retry-After', String(wait));
        res.status(429).json({ error: `Příliš mnoho pokusů — zkuste to za ${Math.ceil(wait / 60)} min` });
        return false;
    }
    if (!householdDB.checkParentPin(pin)) { sec.recordFailure(req, 'parent'); return null; }
    sec.clearFailures(req, 'parent');
    return true;
}
app.post('/api/household/parent-pin/verify', (req, res) => {
    if (!householdDB.hasParentPin()) return res.json({ ok: true });
    const ok = parentPinOk(req, res, req.body && req.body.pin);
    if (ok !== false) res.json({ ok: !!ok });
});
// { pin: '1234' | null, currentPin } — changing or removing it needs the current one.
app.put('/api/household/parent-pin', (req, res) => {
    const b = req.body || {};
    if (householdDB.hasParentPin()) {
        const ok = parentPinOk(req, res, b.currentPin);
        if (ok === false) return;
        if (!ok) return res.status(403).json({ error: 'Nesprávný současný rodičovský PIN' });
    }
    try { householdDB.setParentPin(b.pin == null ? null : String(b.pin)); }
    catch (err) { return res.status(400).json({ error: err.message }); }
    res.json({ ok: true, parentPin: householdDB.hasParentPin() });
});

app.post('/api/profiles/:id/pin/verify', (req, res) => {
    const id = req.params.id;
    const profile = profilesDB.get(id);
    if (!profile) return res.status(404).json({ error: 'Profil nenalezen' });
    if (!profile.pinHash) return res.json({ ok: true, token: null });
    const wait = sec.retryAfter(req, id);
    if (wait) {
        res.set('Retry-After', String(wait));
        return res.status(429).json({ error: `Příliš mnoho pokusů — zkuste to za ${Math.ceil(wait / 60)} min` });
    }
    if (!profilesDB.verifyPin(id, String(req.body && req.body.pin != null ? req.body.pin : ''))) {
        sec.recordFailure(req, id);
        return res.json({ ok: false });
    }
    sec.clearFailures(req, id);
    res.json({ ok: true, token: sec.issueToken(id) });
});

// Gate: every other /api/profiles/:id… route of a PIN-protected profile needs a session.
app.use('/api/profiles/:id', (req, res, next) => {
    const profile = profilesDB.get(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Profil nenalezen' });
    if (profile.pinHash && !sec.hasSession(req, profile.id)) {
        return res.status(401).json({ error: 'Vyžadován PIN', pinRequired: true });
    }
    req.profile = profile;
    next();
});

app.get('/api/profiles/:id', (req, res) => {
    res.json(sanitizeProfile(req.profile));
});

app.put('/api/profiles/:id', (req, res) => {
    const { changes, error } = sec.profileChanges(req.body, false);
    if (error) return res.status(400).json({ error });
    // A kids profile becomes a normal one only with the parent PIN (when there is one).
    if (changes.kids === false && req.profile.kids && householdDB.hasParentPin()) {
        const wait = sec.retryAfter(req, 'parent');
        if (wait) return res.status(429).json({ error: `Příliš mnoho pokusů — zkuste to za ${Math.ceil(wait / 60)} min` });
        if (!householdDB.checkParentPin(req.body.parentPin)) {
            sec.recordFailure(req, 'parent');
            return res.status(403).json({ error: 'Vyžadován rodičovský PIN', parentPinRequired: true });
        }
        sec.clearFailures(req, 'parent');
    }
    try {
        res.json(sanitizeProfile(profilesDB.update(req.params.id, changes)));
    } catch (err) {
        res.status(err.code === 409 ? 409 : 400).json({ error: err.message });
    }
});

// Set (4 digits) or clear (null) the PIN. Setting one returns a fresh token so
// the current session stays unlocked; any change revokes older sessions.
app.post('/api/profiles/:id/pin', (req, res) => {
    const pin = req.body ? req.body.pin : undefined;
    try {
        const profile = profilesDB.setPin(req.params.id, pin == null || pin === '' ? null : String(pin));
        sec.revokeProfile(profile.id);
        res.json({ hasPin: !!profile.pinHash, token: profile.pinHash ? sec.issueToken(profile.id) : null });
    } catch (err) {
        res.status(err.code === 400 ? 400 : 500).json({ error: err.message });
    }
});

app.delete('/api/profiles/:id', (req, res) => {
    const id = req.params.id;
    profilesDB.delete(id);
    favoritesDB.deleteByProfile(id);
    watchedDB.deleteByProfile(id);
    watchlistsDB.deleteByProfile(id);
    progressDB.deleteByProfile(id);
    historyDB.deleteByProfile(id);
    ratingsDB.deleteByProfile(id);
    sec.revokeProfile(id);
    res.json({ ok: true });
});

// ── Favorites ──
app.get('/api/profiles/:id/favorites', (req, res) => res.json(favoritesDB.list(req.params.id)));
app.post('/api/profiles/:id/favorites', libraryAdd(favoritesDB));
app.delete('/api/profiles/:id/favorites/:tmdbId/:mediaType', libraryDelete(favoritesDB));

// ── Watched ──
app.get('/api/profiles/:id/watched', (req, res) => res.json(watchedDB.list(req.params.id)));
app.post('/api/profiles/:id/watched', libraryAdd(watchedDB));
app.delete('/api/profiles/:id/watched/:tmdbId/:mediaType', libraryDelete(watchedDB));

// ── Ratings 👎 / 👍 / 👍👍 ──
app.get('/api/profiles/:id/ratings', (req, res) => res.json(ratingsDB.list(req.params.id)));
app.put('/api/profiles/:id/ratings/:mediaType/:tmdbId', (req, res) => {
    const tmdbId = sec.toId(req.params.tmdbId);
    const type = sec.tmdbType(req.params.mediaType);
    const entry = sec.ratingEntry(req.body);
    if (!tmdbId || !type || !entry) return res.status(400).json({ error: 'Neplatné hodnocení' });
    const saved = ratingsDB.set(req.params.id, Object.assign({ tmdbId, mediaType: type }, entry));
    tasteCache.delete(req.params.id);
    res.json(saved || { removed: true });
});

// ── Taste (genre weights from ratings, favourites, watched, in progress) → "% shoda" ──
// Genres come from TMDB details (cached); rebuilt at most every 10 minutes or after a rating.
const tasteCache = new Map();          // profileId → { at, data }
async function profileTaste(id) {
    const hit = tasteCache.get(id);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
    const signals = [];
    const add = (tmdbId, mediaType, signal) => { if (tmdbId && (mediaType === 'movie' || mediaType === 'tv')) signals.push({ tmdbId: Number(tmdbId), mediaType, signal }); };
    ratingsDB.list(id).slice(0, 80).forEach(r => add(r.tmdbId, r.mediaType, r.rating === 2 ? 'love' : r.rating === 1 ? 'like' : 'dislike'));
    favoritesDB.list(id).slice(0, 40).forEach(f => add(f.tmdbId, f.mediaType, 'favorite'));
    watchedDB.list(id).slice(0, 60).forEach(w => add(w.tmdbId, w.mediaType, 'watched'));
    const prog = progressDB.getAll(id);
    Object.keys(prog).slice(0, 40).forEach(k => { const p = prog[k]; if (p && p.tmdbId) add(p.tmdbId, p.mediaType || 'movie', p.finished ? 'watched' : 'progress'); });
    const titles = [...new Map(signals.map(s => [s.mediaType + ':' + s.tmdbId, s])).values()].slice(0, 120);
    const genres = {};
    await Promise.race([
        Promise.all(titles.map(t => tmdbFetch(`/${t.mediaType}/${t.tmdbId}?language=cs-CZ`)
            .then(d => { genres[t.mediaType + ':' + t.tmdbId] = (d.genres || []).map(g => g.id); }, () => {}))),
        new Promise(r => setTimeout(r, 6000))
    ]);
    const data = taste.buildTaste(signals.map(s => ({ key: s.mediaType + ':' + s.tmdbId, genres: genres[s.mediaType + ':' + s.tmdbId] || [], signal: s.signal })));
    tasteCache.set(id, { at: Date.now(), data });
    return data;
}
app.get('/api/profiles/:id/taste', async (req, res) => {
    try { res.json(await profileTaste(req.params.id)); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Watchlists ──
app.get('/api/profiles/:id/watchlists', (req, res) => res.json(watchlistsDB.getByProfile(req.params.id)));
app.put('/api/profiles/:id/watchlists', (req, res) => {
    const lists = sec.watchlists(req.body);
    if (!lists) return res.status(400).json({ error: 'Neplatný formát seznamů' });
    watchlistsDB.saveByProfile(req.params.id, lists);
    res.json({ ok: true });
});

// ── Progress ── PUT from fetch(); POST from navigator.sendBeacon() on page close.
// A device may send a position it kept while offline: it never replaces a newer one,
// nor brings back an entry removed since.
const progressRemoved = new Map();          // "profile|key" → time
function saveProgress(req, res) {
    const { id, key } = req.params;
    const data = sec.progress(key, req.body);
    if (!data) return res.status(400).json({ error: 'Neplatná data průběhu' });
    const stored = progressDB.getAll(id)[key];
    const newer = Math.max((stored && Date.parse(stored.updatedAt)) || 0, progressRemoved.get(id + '|' + key) || 0);
    if (newer > Date.parse(data.updatedAt)) return res.json({ ok: true, stale: true });
    progressDB.set(id, key, data);
    res.json({ ok: true });
}
app.get('/api/profiles/:id/progress', (req, res) => res.json(progressDB.getAll(req.params.id)));
app.put('/api/profiles/:id/progress/:key', saveProgress);
// The player's beacon is sent as text/plain (old TV browsers reject JSON-typed beacons).
app.post('/api/profiles/:id/progress/:key', express.json({ type: 'text/plain' }), saveProgress);
app.delete('/api/profiles/:id/progress/:key', (req, res) => {
    progressRemoved.set(req.params.id + '|' + req.params.key, Date.now());
    if (progressRemoved.size > 1000) progressRemoved.delete(progressRemoved.keys().next().value);
    res.json({ ok: progressDB.remove(req.params.id, req.params.key) });
});

// ── Watch time + stats ──
// The player reports seconds actually played (with its progress saves; POST
// text/plain from the page-close beacon too).
function saveWatchTime(req, res) {
    const entry = sec.watchTime(req.body);
    if (!entry) return res.status(400).json({ error: 'Neplatný záznam sledování' });
    historyDB.add(req.params.id, entry);
    res.json({ ok: true });
}
app.post('/api/profiles/:id/watchtime', express.json({ type: 'text/plain' }), saveWatchTime);

// Genre shares of the watched time, from TMDB details of the most watched titles
// (cached). Best effort: missing TMDB just leaves the list shorter.
async function genreShares(titles) {
    const top = titles.slice(0, 25);
    const lookups = top.map(t => tmdbFetch(`/${t.mediaType}/${t.tmdbId}?language=cs-CZ`).then(d => ({ t, d }), () => null));
    const settled = await Promise.race([
        Promise.all(lookups),
        new Promise(r => setTimeout(() => r(null), 4000))
    ]);
    const byName = {};
    (settled || []).forEach(x => {
        if (!x || !x.d || !Array.isArray(x.d.genres) || !x.d.genres.length) return;
        // A title's time is split evenly between its genres.
        const share = x.t.seconds / x.d.genres.length;
        x.d.genres.forEach(g => { byName[g.name] = (byName[g.name] || 0) + share; });
    });
    return Object.keys(byName).map(name => ({ name, seconds: Math.round(byName[name]) }))
        .sort((a, b) => b.seconds - a.seconds).slice(0, 6);
}

app.get('/api/profiles/:id/stats', async (req, res) => {
    const id = req.params.id;
    const period = PERIODS.includes(req.query.period) ? req.query.period : 'month';
    const stats = computeStats({ history: historyDB.list(id), watched: watchedDB.list(id), progress: progressDB.getAll(id) }, period);
    stats.genres = await genreShares(stats.titles);
    delete stats.titles;
    res.json(stats);
});

// ── Chytré "Co dnes?" (aipick.js; needs ANTHROPIC_API_KEY) ──
const aiPicker = createPicker({ tmdbFetch, kidsOk: kidsFilter.kidsOk });
app.get('/api/ai', (req, res) => res.json({ enabled: aiPicker.enabled() }));
app.post('/api/profiles/:id/ai-pick', async (req, res) => {
    const query = typeof (req.body && req.body.query) === 'string' ? req.body.query.trim().slice(0, 300) : '';
    if (query.length < 3) return res.status(400).json({ error: 'Napište, na co máte chuť' });
    const id = req.params.id;
    const name = x => x.title + (x.mediaType === 'tv' ? ' (seriál)' : '');
    const ratings = ratingsDB.list(id);
    const ctx = {
        kids: !!req.profile.kids,
        liked: ratings.filter(r => r.rating > 0).map(name).concat(favoritesDB.list(id).map(name)),
        disliked: ratings.filter(r => r.rating < 0).map(name),
        watched: watchedDB.list(id).slice(0, 40).map(name),
        lists: watchlistsDB.getByProfile(id).reduce((a, l) => a.concat((l.movies || []).map(m => m.title || m.name).filter(Boolean)), []).slice(0, 30)
    };
    try { res.json({ picks: await aiPicker.pick(id, query, ctx) }); }
    catch (err) {
        if (!err.code || err.code >= 500) console.error('AI tip:', err.message);
        res.status(Number.isInteger(err.code) && err.code >= 400 && err.code < 600 ? err.code : 502).json({ error: err.code ? err.message : 'AI teď neodpovídá — zkuste to za chvíli' });
    }
});

// ── FilmBox Wrapped: the year in FilmBox (wrapped.js) ── ?year=2026 (default: this year)
app.get('/api/profiles/:id/wrapped', async (req, res) => {
    const id = req.params.id;
    const thisYear = new Date().getFullYear();
    const year = Math.min(thisYear, Math.max(2000, parseInt(req.query.year, 10) || thisYear));
    const w = computeWrapped({ history: historyDB.list(id), watched: watchedDB.list(id), progress: progressDB.getAll(id), ratings: ratingsDB.list(id) }, year);
    w.genres = await genreShares(w._titles);
    delete w._titles;
    // Who in the household watched how much (names and hours only).
    w.household = profilesDB.list().map(p => ({
        name: p.name, me: p.id === id,
        seconds: computeWrapped({ history: historyDB.list(p.id) }, year).seconds
    })).filter(p => p.seconds > 0).sort((a, b) => b.seconds - a.seconds);
    res.json(w);
});

// ── Export / wipe ──
app.get('/api/profiles/:id/export', (req, res) => {
    const id = req.params.id;
    res.json({
        exportedAt: new Date().toISOString(),
        profile:    sanitizeProfile(req.profile),
        favorites:  favoritesDB.list(id),
        watched:    watchedDB.list(id),
        watchlists: watchlistsDB.getByProfile(id),
        progress:   progressDB.getAll(id),
        ratings:    ratingsDB.list(id),
        history:    historyDB.list(id).map(({ date, items }) => ({ date, items }))
    });
});

app.delete('/api/profiles/:id/data', (req, res) => {
    const id = req.params.id;
    favoritesDB.deleteByProfile(id);
    watchedDB.deleteByProfile(id);
    watchlistsDB.deleteByProfile(id);
    progressDB.deleteByProfile(id);
    historyDB.deleteByProfile(id);
    ratingsDB.deleteByProfile(id);
    tasteCache.delete(id);
    res.json({ ok: true });
});

// ── New-episode notifications via ntfy (notify.js) ──
const notifier = notify.createNotifier({
    dataDir: DATA_DIR,
    profiles: profilesDB, progress: progressDB, watched: watchedDB, favorites: favoritesDB,
    tmdbFetch,
    post: notify.ntfyPost(process.env.NTFY_SERVER || 'https://ntfy.sh')
});
if (process.env.FILMBOX_NOTIFY !== '0') notifier.start();
app.post('/api/profiles/:id/notify/test', async (req, res) => {
    const topic = req.profile.settings && req.profile.settings.ntfyTopic;
    if (!topic) return res.status(400).json({ error: 'Nejdřív uložte téma' });
    try {
        await notifier.publish(topic, 'FilmBox: upozornění fungují 🎉', 'Až u seriálů, které sledujete, vyjde nový díl, dáme vědět sem.');
        res.json({ ok: true });
    } catch (err) { res.status(502).json({ error: 'ntfy není dostupné: ' + err.message }); }
});

// ── Keep on the Pi (downloads.js) ──
const downloads = createDownloads({
    dir: process.env.FILMBOX_DOWNLOAD_DIR || path.join(DATA_DIR, 'downloads'),
    dataDir: DATA_DIR,
    resolveVideo, getMp4Info, loadSubtitle, isAllowedCdnUrl, UA
});

// ── Own library: films on a disk by the server (library.js) ──
const library = createLibrary({ dirs: libraryDirs(DATA_DIR), dataDir: DATA_DIR, tmdbFetch });
library.start();
app.get('/api/library', (req, res) => res.json({ ...library.status(), items: library.list() }));
app.post('/api/library/scan', async (req, res) => { await library.scan(); res.json(library.status()); });
app.get('/library/:id/video', (req, res) => {
    const v = library.video(String(req.params.id));
    if (!v) return res.status(404).json({ error: 'Nenalezeno' });
    res.sendFile(v.path, { dotfiles: 'allow', headers: { 'Content-Type': v.mime } }, err => {
        if (err && !res.headersSent) res.status(404).json({ error: 'Soubor není dostupný. Je disk připojený?' });
    });
});
app.get('/library/:id/sub/:n', async (req, res) => {
    try {
        const vtt = await library.subtitle(String(req.params.id), parseInt(req.params.n, 10));
        if (vtt == null) return res.status(404).json({ error: 'Nenalezeno' });
        res.set('Content-Type', 'text/vtt; charset=utf-8').send(vtt);
    } catch (err) { res.status(404).json({ error: 'Titulky nejsou dostupné' }); }
});

app.get('/api/downloads', async (req, res) => {
    const free = await downloads.freeBytes();
    res.json({ items: downloads.list(), free: Number.isFinite(free) ? free : null });
});
app.get('/api/downloads/find', (req, res) => {
    const key = String(req.query.key || '');
    if (!/^(movie:\d+|tv:\d+:S\d{2}E\d{2,3})$/.test(key)) return res.status(400).json({ error: 'Neplatný klíč' });
    const saved = downloads.find(key);
    res.json((saved && saved.status === 'done' ? saved : library.find(key) || saved) || {});
});
// { player (as the player has it), src: the quality to keep }
app.post('/api/downloads', (req, res) => {
    const b = req.body || {};
    const bad = checkPlayer(b.player);
    if (bad) return res.status(400).json({ error: bad });
    try { res.status(201).json(downloads.add(b.player, typeof b.src === 'string' ? b.src : null)); }
    catch (err) { res.status(err.code === 400 ? 400 : 500).json({ error: err.message }); }
});
app.post('/api/downloads/:id/retry', (req, res) => {
    const d = downloads.retry(String(req.params.id));
    if (!d) return res.status(404).json({ error: 'Nenalezeno' });
    res.json(d);
});
app.delete('/api/downloads/:id', async (req, res) => {
    res.json({ ok: await downloads.remove(String(req.params.id)) });
});
app.get('/downloads/:id/video', (req, res) => {
    const f = downloads.videoFile(String(req.params.id));
    if (!f) return res.status(404).json({ error: 'Nenalezeno' });
    res.sendFile(f, { headers: { 'Content-Type': 'video/mp4' } });
});
app.get('/downloads/:id/sub/:n', (req, res) => {
    const f = downloads.subFile(String(req.params.id), parseInt(req.params.n, 10));
    if (!f) return res.status(404).json({ error: 'Nenalezeno' });
    res.sendFile(f, { headers: { 'Content-Type': 'text/vtt; charset=utf-8' } });
});

// ── Server page: version, updates, health (admin.js) ──
app.use('/api/admin', admin.router({
    dir: __dirname,
    dataDir: DATA_DIR,
    info: () => ({ rooms: rooms._rooms.size, funnel: PUBLIC_URL || funnelUrl || null, guestPort: GUEST_PORT || null })
}));

// ====================
// START SERVER
// ====================
// Started by the update restart (admin.js): the old process may still hold the port
// for a moment — retry for up to 20 s.
function listenWhenFree(server, port, onReady, onFail, tries = 0) {
    server.listen(port, '0.0.0.0', err => {
        if (err && err.code === 'EADDRINUSE' && process.env.FILMBOX_WAIT_PORT && tries < 40) {
            return setTimeout(() => listenWhenFree(server, port, onReady, onFail, tries + 1), 500);
        }
        if (err) return onFail(err);
        onReady();
    });
}
// Express 5 hands listen errors (e.g. port already in use) to this callback;
// exit non-zero so systemd / the terminal shows the failure instead of a silent exit.
listenWhenFree(app, PORT, () => console.log(`Server běží na portu ${PORT}`), err => {
    console.error(`Server nelze spustit na portu ${PORT}: ${err.message}`);
    process.exit(1);
});

// ── Guest server for watch-together links ──
// Only the room page, its own assets and the room API (joining, not creating).
// Nothing else of FilmBox — profiles, search, the library — exists on this port,
// so it's the one to expose to the internet (Tailscale Funnel, Cloudflare Tunnel…).
if (GUEST_PORT) {
    const guest = express();
    guest.disable('x-powered-by');
    guest.set('trust proxy', 'loopback');       // Funnel / tunnels connect from localhost
    guest.use((req, res, next) => {
        // The link is the invitation: never leak it in a Referer.
        res.set({ 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
        if (req.method === 'GET' || req.method === 'HEAD' || sameOrigin(req)) return next();
        res.status(403).json({ error: 'Požadavek z cizí stránky byl odmítnut' });
    });
    guest.use(express.json({ limit: '200kb' }));
    const page = path.join(__dirname, 'src', 'watch.html');
    guest.get('/r/:id', (req, res) => res.sendFile(page));
    guest.use('/vendor', express.static(path.join(__dirname, 'src', 'vendor'), { maxAge: '30d' }));   // fonts + icons
    for (const file of ['css/watch.css', 'js/watch.js', 'icons/favicon-32.png', 'icons/favicon-16.png', 'icons/icon-192.png', 'icons/apple-touch-icon.png']) {
        guest.get('/' + file, (req, res) => res.sendFile(path.join(__dirname, 'src', file)));
    }
    guest.use('/api/rooms', rooms.router(Object.assign({ canCreate: false }, roomOpts)));
    guest.use((req, res) => res.status(404).type('text').send('Nenalezeno'));
    listenWhenFree(guest, GUEST_PORT,
        () => console.log(`Server pro hosty (Sledovat společně) běží na portu ${GUEST_PORT}${PUBLIC_URL ? ' — veřejně ' + PUBLIC_URL : ''}`),
        // The main app keeps running without it.
        err => console.error(`Server pro hosty nelze spustit na portu ${GUEST_PORT}: ${err.message}`));
}