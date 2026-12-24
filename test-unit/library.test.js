// Unit tests for library.js — own films on a disk: recognising names, serving files.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { createLibrary } = require('../library');

const TITLES = [
    { id: 1, media_type: 'movie', title: 'Pelíšky', release_date: '1999-04-08', poster_path: '/p.jpg' },
    { id: 2, media_type: 'tv', name: 'Přátelé', original_name: 'Friends', first_air_date: '1994-09-22', poster_path: '/f.jpg' }
];
function setup(files, tmdb) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filmbox-lib-'));
    const root = path.join(dir, 'filmy');
    Object.keys(files).forEach(f => { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, files[f]); });
    const calls = [];
    const make = () => createLibrary({ dirs: [root], dataDir: dir, tmdbFetch: tmdb || (async p => { calls.push(p); return { results: TITLES }; }) });
    return { dir, root, calls, make, end: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('films and episodes are recognised from file and folder names', async () => {
    const s = setup({
        'Pelíšky (1999) 1080p.mp4': 'a', 'Přátelé/Season 1/S01E02.mkv': 'bb', 'Přátelé/Season 1/03 - Ten s palcem.mkv': 'ccc',
        'dovolena_2019.mp4': 'd', 'Pelíšky.sample.mp4': 'x', 'poznamky.txt': 'x', '.skryte/film.mp4': 'x'
    });
    const lib = s.make();
    await lib.scan();
    const by = k => lib.list().filter(d => d.key === k)[0];
    assert.strictEqual(lib.list().length, 4);
    assert.strictEqual(by('movie:1').title, 'Pelíšky');
    assert.strictEqual(by('movie:1').res, 1080);
    assert.strictEqual(by('tv:2:S01E02').progressKey, '2:S01E02');
    assert.strictEqual(by('tv:2:S01E03').title, 'Přátelé S01E03');
    const own = lib.list().filter(d => !d.tmdbId)[0];
    assert.match(own.progressKey, /^u:[0-9a-f]{16}$/);
    assert.ok(!JSON.stringify(lib.list()).includes(s.dir.split(path.sep).pop()), 'folders on the server stay private');
    s.end();
});

test('names are asked about once; a TMDB outage is retried', async () => {
    let down = true, asked = 0;
    const s = setup({ 'Pelíšky (1999).mp4': 'a' }, async () => { asked++; if (down) throw new Error('down'); return { results: TITLES }; });
    const lib = s.make();
    await lib.scan();
    assert.strictEqual(lib.list()[0].tmdbId, null);
    down = false;
    await lib.scan();
    assert.strictEqual(lib.list()[0].tmdbId, 1);
    await lib.scan();
    await s.make().scan();
    assert.strictEqual(asked, 2);
    s.end();
});

test('subtitles: found next to the film, old Windows-1250 ones read right', async () => {
    const srt = Buffer.concat([Buffer.from('1\r\n00:00:01,000 --> 00:00:02,000\r\nP'), Buffer.from([0xf8]), Buffer.from('ítel\r\n', 'latin1')]);
    const s = setup({ 'Pelíšky (1999).mp4': 'a', 'Pelíšky (1999).cs.srt': srt });
    const lib = s.make();
    await lib.scan();
    const d = lib.list()[0];
    assert.strictEqual(d.subtitles[0].label, 'České');
    const vtt = await lib.subtitle(d.id, 0);
    assert.match(vtt, /^WEBVTT/);
    assert.match(vtt, /Přítel/);
    assert.strictEqual(await lib.subtitle(d.id, 5), null);
    assert.strictEqual(lib.video('nope'), null);
    s.end();
});

test('an unplugged disk is reported, not an error', async () => {
    const lib = createLibrary({ dirs: [path.join(os.tmpdir(), 'filmbox-neni-' + Date.now())], dataDir: os.tmpdir(), tmdbFetch: async () => ({ results: [] }) });
    await lib.scan();
    assert.strictEqual(lib.status().missing.length, 1);
    assert.deepStrictEqual(lib.list(), []);
});
