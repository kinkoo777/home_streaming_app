// ================= SEARCH THAT FORGIVES =================
// TMDB search ignores diacritics but not typos ("intersteler" finds nothing). When its
// answer doesn't look like what was typed, the query is compared with titles FilmBox
// already knows (popular and best rated films and series, everything found before) and
// with shorter forms of its words, and the closest titles win.

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Edits between two strings; swapped neighbours count as one.
function distance(a, b) {
    let before = [], prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) {
            row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
        }
        before = prev;
        prev = row;
    }
    return prev[b.length];
}

// 0–1: how much a title looks like the query (or starts like it: people rarely type it all).
function similarity(query, title) {
    const q = norm(query), t = norm(title);
    if (!q || !t) return 0;
    if (q === t) return 1;
    if (t.indexOf(q) === 0) return 0.95;
    if ((' ' + t).indexOf(' ' + q) >= 0) return 0.9;
    const close = (a, b) => 1 - distance(a, b) / Math.max(a.length, b.length);
    const words = t.split(' '), n = q.split(' ').length;
    return Math.max(close(q, t), 0.95 * close(q, words.slice(0, n).join(' ')), 0.9 * close(q, t.slice(0, q.length)));
}

const namesOf = m => [m.title, m.name, m.original_title, m.original_name].filter(Boolean);
const likeness = (q, m) => Math.max(0, ...namesOf(m).map(n => similarity(q, n)));
const isTitle = m => m && (m.media_type === 'movie' || m.media_type === 'tv');

// Shorter forms TMDB can complete: "intersteler" → "interst", "harri potr" → "harr pot".
function variants(query) {
    const words = norm(query).split(' ').filter(Boolean);
    const cut = w => (w.length < 4 ? w : w.slice(0, Math.max(3, Math.ceil(w.length * 0.62))));
    const longest = words.slice().sort((a, b) => b.length - a.length)[0] || '';
    return [...new Set([words.map(cut).join(' '), cut(longest), longest.slice(0, 4)])].filter(v => v.length >= 3 && v !== norm(query));
}

// deps: { tmdbFetch }
function createFinder({ tmdbFetch }) {
    const known = new Map();                     // normalised title → title
    let warmed = null;
    const learn = list => (list || []).forEach(m => {
        if (!m || m.media_type === 'person') return;
        namesOf(m).forEach(n => { const k = norm(n); if (k.length > 2) known.set(k, n); });
        while (known.size > 6000) known.delete(known.keys().next().value);
    });
    function warm() {
        if (!warmed) {
            const lists = ['/movie/popular', '/movie/top_rated', '/tv/popular', '/tv/top_rated'];
            warmed = Promise.all(lists.flatMap(p => [1, 2, 3].map(n => tmdbFetch(`${p}?language=cs-CZ&page=${n}`).then(d => learn(d.results), () => {}))));
            warmed.then(() => { if (known.size < 50) warmed = null; });          // TMDB was down: try again next time
        }
        return Promise.race([warmed, new Promise(r => setTimeout(r, 2500))]);
    }
    const search = (q, page) => tmdbFetch(`/search/multi?language=cs-CZ&include_adult=false&query=${encodeURIComponent(q)}${page > 1 ? '&page=' + page : ''}`)
        .then(d => { learn(d.results); return d.results || []; });

    // → { results: films and series, people, corrected: the title it was understood as | null }
    async function find(query, pages = 1) {
        const first = await search(query, 1);
        const more = pages > 1 && first.length >= 20
            ? await Promise.all(Array.from({ length: pages - 1 }, (_, i) => search(query, i + 2).catch(() => []))) : [];
        const all = first.concat(...more);
        const people = all.filter(m => m.media_type === 'person' && m.name);
        let results = all.filter(isTitle), corrected = null;

        const best = Math.max(0, ...results.map(m => likeness(query, m)), ...people.map(p => similarity(query, p.name)));
        if (best < 0.6 && norm(query).length >= 4) {
            await warm();
            const near = [...known.entries()].map(([k, title]) => ({ title, s: similarity(query, k) }))
                .filter(x => x.s >= 0.66).sort((a, b) => b.s - a.s).slice(0, 2).map(x => x.title);
            const tries = await Promise.all([...new Set(near.concat(variants(query)))].slice(0, 5).map(v => search(v, 1).catch(() => [])));
            const found = tries.flat().filter(isTitle).map(m => ({ m, s: likeness(query, m) })).filter(x => x.s >= 0.6)
                .sort((a, b) => b.s - a.s || (b.m.popularity || 0) - (a.m.popularity || 0));
            if (found.length) {
                corrected = found[0].m.title || found[0].m.name;
                results = found.map(x => x.m).concat(results);
            }
        }
        const seen = new Set();
        const once = m => { const k = m.media_type + m.id; if (seen.has(k)) return false; seen.add(k); return true; };
        return {
            results: results.filter(once),
            people: people.filter(once).sort((a, b) => similarity(query, b.name) - similarity(query, a.name)).slice(0, 12).map(p => ({
                id: p.id, name: p.name, profile_path: p.profile_path || null, department: p.known_for_department || null,
                known: (p.known_for || []).map(k => k.title || k.name).filter(Boolean).slice(0, 2)
            })),
            corrected
        };
    }
    return { find, learn, _known: known };
}

module.exports = { createFinder, similarity, distance, variants, norm };
