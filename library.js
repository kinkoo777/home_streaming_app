// ================= OWN LIBRARY =================
// Films and episodes the household has on a disk by the server (FILMBOX_LIBRARY_DIR, or
// data/library when that folder exists). The folder is only ever read. Names are recognised
// the same way as uploads (src/js/relevance.js) and matched with TMDB for the poster and
// title; what TMDB doesn't know stays under its file name.
//
// library.json: { "<relative path>|<size>": { tmdbId, mediaType, title, posterPath, genres } | { none: time } }

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const relevance = require('./src/js/relevance');
const { srtToVtt } = require('./subtitles');

const VIDEO = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.ts': 'video/mp2t' };
const LANGS = { cs: 'České', cz: 'České', cze: 'České', ces: 'České', sk: 'Slovenské', slo: 'Slovenské', slk: 'Slovenské', en: 'Anglické', eng: 'Anglické' };
const MAX_FILES = 5000, MAX_DEPTH = 6;
const RETRY = 7 * 24 * 3600 * 1000;                    // ask TMDB again about unknown names once a week
const SKIP = /(^|[\s._-])(sample|trailer|ukazka)([\s._-]|$)/i;
const SEASON_DIR = /^(season|s[eé]rie|[rř]ada|s)\s*\d{1,2}$|^\d{1,2}\.?\s*(s[eé]rie|[rř]ada)$/i;
const pad = n => String(n).padStart(2, '0');

// deps: { dirs: [folder], dataDir, tmdbFetch }
function createLibrary({ dirs, dataDir, tmdbFetch }) {
    const file = path.join(dataDir, 'library.json');
    let known = {};
    try { known = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { known = {}; }
    let items = [], scanning = null, scannedAt = null, missing = [];

    async function walk(root, dir, depth, out) {
        let entries;
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return depth === 0 ? false : true; }
        const names = entries.filter(e => e.isFile()).map(e => e.name);
        for (const e of entries.sort((a, b) => a.name.localeCompare(b.name, 'cs', { numeric: true }))) {
            if (out.length >= MAX_FILES) break;
            if (e.name[0] === '.' || e.name[0] === '$') continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { if (depth < MAX_DEPTH) await walk(root, full, depth + 1, out); continue; }
            const ext = path.extname(e.name).toLowerCase();
            if (!e.isFile() || !VIDEO[ext] || SKIP.test(e.name)) continue;       // links are left alone
            const base = path.basename(e.name, path.extname(e.name));
            try {
                const st = await fs.promises.stat(full);
                out.push({
                    full, rel: path.relative(root, full).split(path.sep).join('/'), base, ext, size: st.size, addedAt: st.mtimeMs,
                    subs: names.filter(n => /\.(srt|vtt)$/i.test(n) && n.toLowerCase().indexOf(base.toLowerCase()) === 0).slice(0, 6).map(n => {
                        const tag = (/\.([a-z]{2,3})\.(srt|vtt)$/i.exec(n) || [])[1];
                        return { full: path.join(dir, n), lang: (tag || '').toLowerCase(), label: LANGS[(tag || '').toLowerCase()] || 'Titulky' };
                    })
                });
            } catch (err) { /* gone meanwhile */ }
        }
        return true;
    }

    // The film's name: from the file, or for "S01E02.mkv" / "Season 1/02.mkv" from the series' folder.
    function parse(f) {
        const p = relevance.parseReleaseName(f.base);
        const folders = f.rel.split('/').slice(0, -1).reverse();
        const inSeason = folders.length && SEASON_DIR.test(folders[0]);
        if (p.season == null && inSeason) {
            const n = /^(?:e|ep|epizoda|díl)?\s*(\d{1,3})(?!\d)/i.exec(f.base);
            if (n) { p.season = parseInt(/\d+/.exec(folders[0])[0], 10); p.episode = parseInt(n[1], 10); p.name = ''; }
        }
        if (!p.name || p.name.length < 2) {
            const folder = folders.filter(d => !SEASON_DIR.test(d))[0];
            if (folder) { const q = relevance.parseReleaseName(folder); p.name = q.name; p.year = p.year || q.year; }
        }
        return p;
    }

    async function recognise(f, p) {
        const key = f.rel + '|' + f.size;
        const was = known[key];
        if (was && (was.tmdbId || Date.now() - was.none < RETRY)) return was;
        if (!p.name) return null;
        let results;
        try { results = (await tmdbFetch(`/search/multi?language=cs-CZ&include_adult=false&query=${encodeURIComponent(p.name)}`)).results; }
        catch (e) { return null; }                      // TMDB away: the next scan asks again
        const m = relevance.pickTmdbMatch(p, results);
        known[key] = m ? { tmdbId: m.id, mediaType: m.media_type, title: m.title || m.name, posterPath: m.poster_path || null, year: parseInt((m.release_date || m.first_air_date || '').slice(0, 4), 10) || null }
            : { none: Date.now() };
        return known[key];
    }

    function toItem(f, p, m) {
        const tv = p.season != null && p.episode != null;
        const label = tv ? `S${pad(p.season)}E${pad(p.episode)}` : null;
        const matched = m && m.tmdbId && (m.mediaType === 'tv') === tv ? m : null;
        const name = matched ? matched.title : (p.name || f.base);
        const res = parseInt((/(2160|1080|720|576|480)[pi]?/i.exec(f.base) || [])[1], 10) || (/\b4k\b/i.test(f.base) ? 2160 : null);
        const id = crypto.createHash('sha1').update(f.rel).digest('hex').slice(0, 12);
        return {
            id, library: true, status: 'done', show: name, title: label ? `${name} ${label}` : name,
            tmdbId: matched ? matched.tmdbId : null, mediaType: tv ? 'tv' : 'movie', posterPath: matched ? matched.posterPath : null, year: matched ? matched.year : p.year || null,
            episode: tv ? { season: p.season, number: p.episode } : null, episodeLabel: label,
            key: matched ? (tv ? `tv:${matched.tmdbId}:${label}` : 'movie:' + matched.tmdbId) : null,
            progressKey: matched ? String(matched.tmdbId) + (label ? ':' + label : '') : relevance.titleKey(p.name ? `${p.name} ${p.year ? '(' + p.year + ')' : ''} ${label || ''}` : f.base),
            res, label: res ? (res === 2160 ? '4K' : res + 'p') : '', size: f.size, addedAt: f.addedAt,
            video: `/library/${id}/video`, subtitles: f.subs.map((s, i) => ({ src: `/library/${id}/sub/${i}`, label: s.label, lang: s.lang })),
            _full: f.full, _mime: VIDEO[f.ext], _subs: f.subs
        };
    }

    async function doScan() {
        const files = [];
        missing = [];
        for (const root of dirs) if (!(await walk(root, root, 0, files))) missing.push(root);
        const next = new Array(files.length);
        let at = 0;
        // Show the files at once; the posters follow as TMDB answers (four at a time).
        if (!items.length) items = files.map(f => toItem(f, parse(f), known[f.rel + '|' + f.size]));
        await Promise.all(Array.from({ length: 4 }, async () => {
            while (at < files.length) { const i = at++; const p = parse(files[i]); next[i] = toItem(files[i], p, await recognise(files[i], p)); }
        }));
        items = next;
        scannedAt = new Date().toISOString();
        if (!files.length && !Object.keys(known).length) return;
        try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(known)); fs.renameSync(file + '.tmp', file); }
        catch (err) { console.error('Knihovna:', err.message); }
    }
    function scan() {
        if (!scanning) scanning = doScan().catch(err => console.error('Knihovna:', err.message)).then(() => { scanning = null; });
        return scanning;
    }
    function start() {
        if (!dirs.length) return;
        scan();
        setInterval(scan, 10 * 60 * 1000).unref();
    }

    const pub = d => { const o = Object.assign({}, d); delete o._full; delete o._mime; delete o._subs; return o; };
    const byId = id => items.filter(d => d.id === id)[0];
    return {
        scan, start,
        status: () => ({ configured: dirs.length > 0, folders: dirs, missing, scanning: !!scanning, scannedAt, count: items.length }),
        list: () => items.map(pub),
        find: key => { const d = items.filter(x => x.key === key)[0]; return d ? pub(d) : null; },
        video: id => { const d = byId(id); return d ? { path: d._full, mime: d._mime } : null; },
        subtitle: async (id, n) => {
            const d = byId(id), s = d && d._subs[n];
            if (!s) return null;
            const buf = await fs.promises.readFile(s.full);
            // Old Czech subtitles are often in Windows-1250.
            let text = new TextDecoder('utf-8').decode(buf);
            if (text.indexOf('\uFFFD'.normalize()) >= 0) text = new TextDecoder('windows-1250').decode(buf);
            return /^\s*WEBVTT/.test(text) ? text : srtToVtt(text);
        }
    };
}

// FILMBOX_LIBRARY_DIR: one or more folders separated by ";". Without it data/library, if it's there.
function libraryDirs(dataDir) {
    const set = (process.env.FILMBOX_LIBRARY_DIR || '').split(';').map(s => s.trim()).filter(Boolean).map(s => path.resolve(s));
    if (set.length) return set;
    const own = path.join(dataDir, 'library');
    return fs.existsSync(own) ? [own] : [];
}

module.exports = { createLibrary, libraryDirs };
