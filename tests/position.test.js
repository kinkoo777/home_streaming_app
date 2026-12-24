const { test, expect } = require('@playwright/test');

// Where you left off must survive a TV switched off at the wall, a server restart and
// a video TMDB doesn't know. Runs the real player on a generated silent recording.
const BASE = process.env.BASE || 'http://localhost:3000';
const LENGTH = 600;

function silence() {
  const rate = 8000, n = rate * LENGTH, buf = Buffer.alloc(44 + n, 128);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate, 28);
  buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34); buf.write('data', 36); buf.writeUInt32LE(n, 40);
  return buf;
}
const WAV = silence();
const url = (id, key) => `${BASE}/api/profiles/${id}/progress` + (key ? '/' + encodeURIComponent(key) : '');

async function setup(page, request, player) {
  const p = await (await request.post(`${BASE}/api/profiles`, { data: { name: 'Pozice ' + Math.random().toString(36).slice(2, 9) } })).json();
  await page.route('**/test.wav', r => {
    const m = /bytes=(\d+)-(\d*)/.exec(r.request().headers().range || '');
    const a = m ? +m[1] : 0, z = m && m[2] ? +m[2] : WAV.length - 1;
    return r.fulfill({ status: m ? 206 : 200, body: WAV.subarray(a, z + 1),
      headers: { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${a}-${z}/${WAV.length}` } : {}) } });
  });
  await page.addInitScript(([profile, data]) => {
    sessionStorage.setItem('filmbox_active_profile', JSON.stringify(profile));
    sessionStorage.setItem('filmbox_player', JSON.stringify(Object.assign({ mediaType: 'movie', source: { name: 'x', qualities: [{ src: '/test.wav', label: 'Auto' }], subtitles: [] } }, data)));
  }, [p, player]);
  return p.id;
}
const stored = async (request, id, key) => (await (await request.get(url(id))).json())[key];
const FILM = { title: 'ZkuÅ¡ebnÃ­ film', tmdbId: 157336 };
const seek = (page, t) => page.evaluate(x => { document.querySelector('video').currentTime = x }, t);

// Opened directly, without the click that normally leads here, the browser may refuse to autoplay.
async function play(page) {
  await page.waitForFunction(() => document.querySelector('video').readyState >= 3, null, { timeout: 10000 });
  await page.locator('#player-title').click();
  await page.evaluate(() => document.querySelector('video').play());
  await page.waitForFunction(() => document.querySelector('video').currentTime > 1, null, { timeout: 10000 });
}

test('opening a film and leaving at the resume question keeps the old position', async ({ page, request }) => {
  const id = await setup(page, request, FILM);
  await request.put(url(id, '157336'), { data: { seconds: 300, duration: LENGTH, title: FILM.title, tmdbId: 157336 } });
  await page.goto(BASE + '/player.html');
  await page.locator('.resume-prompt').waitFor({ timeout: 10000 });
  await page.waitForTimeout(1500);
  await page.goto('about:blank');
  expect((await stored(request, id, '157336')).seconds).toBe(300);
});

test('the position is saved while playing and right after a jump', async ({ page, request }) => {
  const id = await setup(page, request, FILM);
  await page.goto(BASE + '/player.html');
  await play(page);
  await seek(page, 200);
  await expect.poll(async () => ((await stored(request, id, '157336')) || {}).seconds || 0, { timeout: 5000 }).toBeGreaterThanOrEqual(200);
  await expect.poll(async () => (await stored(request, id, '157336')).seconds, { timeout: 14000 }).toBeGreaterThanOrEqual(205);
});

test('a position the server never got is sent by the next page', async ({ page, request }) => {
  const id = await setup(page, request, FILM);
  await page.goto(BASE + '/player.html');
  await play(page);
  await page.route('**/progress/*', r => r.abort());
  await page.evaluate(() => { navigator.sendBeacon = () => true });      // lost with the power
  await seek(page, 250);
  await page.waitForTimeout(4500);
  await page.goto('about:blank');
  expect(await stored(request, id, '157336')).toBeUndefined();
  await page.unroute('**/progress/*');
  await page.goto(BASE);
  await expect(page.locator('.continue-card[data-key="157336"]')).toBeVisible({ timeout: 10000 });
  expect((await stored(request, id, '157336')).seconds).toBeGreaterThanOrEqual(250);
  expect(await page.evaluate(() => localStorage.getItem('filmbox_unsaved'))).toBeNull();
});

test('a video TMDB does not know is remembered and can be resumed', async ({ page, request }) => {
  const id = await setup(page, request, { title: 'Svatba NovÃ¡kovi 2019.avi', tmdbId: null });
  await page.goto(BASE + '/player.html');
  await play(page);
  await seek(page, 120);
  await expect.poll(async () => Object.keys(await (await request.get(url(id))).json()).length, { timeout: 6000 }).toBe(1);
  await page.goto(BASE);
  const card = page.locator('.continue-card[data-key^="u:"]');
  await card.click({ timeout: 10000 });
  await expect(page.locator('#prehraj-query')).toHaveValue(/NovÃ¡kovi/);
});
