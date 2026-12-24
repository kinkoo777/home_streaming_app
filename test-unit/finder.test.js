// Unit tests for finder.js — search that forgives typos and missing diacritics.
const test = require('node:test');
const assert = require('node:assert');
const { createFinder, similarity, distance } = require('../finder');

const CATALOG = [
    { id: 1, media_type: 'movie', title: 'Interstellar', popularity: 9 },
    { id: 2, media_type: 'movie', title: 'Pelíšky', popularity: 3 },
    { id: 3, media_type: 'tv', name: 'Přátelé', original_name: 'Friends', popularity: 8 },
    { id: 4, media_type: 'movie', title: 'Harry Potter a Kámen mudrců', popularity: 9 },
    { id: 5, media_type: 'person', name: 'Christopher Nolan', known_for_department: 'Directing', known_for: [{ title: 'Interstellar' }] }
];
// Like TMDB: every word must start some word of the name; typos find nothing.
const words = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
const tmdb = calls => async path => {
    calls.push(path);
    const u = new URL('http://x' + path);
    if (!u.pathname.startsWith('/search')) return { results: CATALOG.filter(m => m.media_type !== 'person') };
    const q = words(u.searchParams.get('query'));
    return { results: CATALOG.filter(m => { const w = words([m.title, m.name, m.original_name].filter(Boolean).join(' ')); return q.every(x => w.some(y => y.startsWith(x))); }) };
};

test('distance: swapped neighbours are one mistake', () => {
    assert.strictEqual(distance('matrix', 'martix'), 1);
    assert.strictEqual(distance('', 'abc'), 3);
});

test('similarity ignores case and diacritics and accepts an unfinished title', () => {
    assert.strictEqual(similarity('pelisky', 'Pelíšky'), 1);
    assert.ok(similarity('harry pot', 'Harry Potter a Kámen mudrců') > 0.9);
    assert.ok(similarity('matrix', 'Shrek') < 0.5);
});

test('typos still find the film and say what it was understood as', async () => {
    const f = createFinder({ tmdbFetch: tmdb([]) });
    for (const [q, id] of [['intersteler', 1], ['pelysky', 2], ['pratele', 3], ['hary poter', 4]]) {
        const r = await f.find(q);
        assert.ok(r.results.length, q);
        assert.strictEqual(r.results[0].id, id, q);
    }
    assert.strictEqual((await f.find('intersteler')).corrected, 'Interstellar');
});

test('a good match is not "corrected" and costs one request', async () => {
    const calls = [];
    const r = await createFinder({ tmdbFetch: tmdb(calls) }).find('interstellar');
    assert.strictEqual(r.corrected, null);
    assert.strictEqual(calls.length, 1);
});

test('people are found by name, with what they are known for', async () => {
    const r = await createFinder({ tmdbFetch: tmdb([]) }).find('nolan');
    assert.deepStrictEqual(r.people[0], { id: 5, name: 'Christopher Nolan', profile_path: null, department: 'Directing', known: ['Interstellar'] });
    assert.strictEqual(r.corrected, null);
});

test('nonsense finds nothing', async () => {
    const r = await createFinder({ tmdbFetch: tmdb([]) }).find('qqxxyyzz');
    assert.deepStrictEqual(r, { results: [], people: [], corrected: null });
});
