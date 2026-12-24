const { test, expect } = require('@playwright/test');

// Settings screen: look per profile, home rows, subscriptions; own library.
const BASE = process.env.BASE || 'http://localhost:3000';
const WEBOS_UA = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36 WebAppManager';

async function home(page, request) {
  const p = await (await request.post(`${BASE}/api/profiles`, { data: { name: 'Vzhled ' + Math.random().toString(36).slice(2, 9) } })).json();
  await page.addInitScript(x => { if (!sessionStorage.getItem('filmbox_active_profile')) sessionStorage.setItem('filmbox_active_profile', JSON.stringify(x)) }, p);
  await page.goto(BASE);
  await page.locator('#popular-movies .movie-card:not(.skeleton-card)').first().waitFor({ timeout: 15000 });
  return p.id;
}
const settings = async (request, id) => (await (await request.get(`${BASE}/api/profiles`)).json()).find(p => p.id === id).settings;
const cssVar = (page, name) => page.evaluate(n => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);

test('colour and card size change at once and stay after a reload', async ({ page, request }) => {
  const id = await home(page, request);
  const width = () => page.locator('#popular-movies .movie-card').first().evaluate(e => e.getBoundingClientRect().width);
  const before = await width();
  await page.click('#settings-btn');
  await page.click('.settings-tab[data-panel="vzhled"]');
  await page.click('#settings-accent [data-value="blue"]');
  await page.click('[data-setting="cardSize"] [data-value="large"]');
  expect(await cssVar(page, '--accent')).toBe('#3478f0');
  await expect.poll(async () => { const s = await settings(request, id); return s.accent + s.cardSize; }).toBe('bluelarge');
  await page.reload();
  await page.locator('#popular-movies .movie-card:not(.skeleton-card)').first().waitFor();
  expect(await cssVar(page, '--accent')).toBe('#3478f0');
  expect(await width()).toBeGreaterThan(before * 1.15);
});

test('home rows can be moved and hidden', async ({ page, request }) => {
  const id = await home(page, request);
  await page.click('#settings-btn');
  await page.click('.settings-tab[data-panel="vzhled"]');
  const up = page.locator('[data-row="section-top-rated"][data-act="up"]');
  for (let i = 0; i < 2; i++) await up.click();
  await page.click('[data-row="section-popular"][data-act="hide"]');
  await expect(page.locator('#section-popular')).toBeHidden();
  await expect.poll(async () => { const s = await settings(request, id); return s.rowOrder.indexOf('section-top-rated') < s.rowOrder.indexOf('section-popular') && s.rowsHidden.length; }).toBe(1);
  const order = await page.evaluate(() => Array.from(document.querySelectorAll('#rows > section')).map(e => e.id));
  expect(order.indexOf('section-top-rated')).toBeLessThan(order.indexOf('section-popular'));
  await page.click('#settings-rows-reset');
  await expect.poll(async () => (await settings(request, id)).rowsHidden.length).toBe(0);
});

test('a ticked service shows up in the detail, on the home page and as a filter', async ({ page, request }) => {
  await home(page, request);
  await page.click('#settings-btn');
  await page.click('.settings-tab[data-panel="zdroje"]');
  await page.locator('#settings-services .service', { hasText: 'Netflix' }).first().click({ timeout: 8000 });
  await page.keyboard.press('Escape');
  await expect(page.locator('#settings-modal')).toBeHidden();
  await expect(page.locator('#services-section')).toBeVisible({ timeout: 8000 });
  await expect(page.locator('#browse-mine')).toBeVisible();
  await page.locator('#services-movies .movie-card').first().click();
  await expect(page.locator('#detail-owned')).toContainText('Otevřít Netflix', { timeout: 8000 });
});

test('settings work with the TV remote', async ({ browser, request }) => {
  const ctx = await browser.newContext({ userAgent: WEBOS_UA, viewport: { width: 1920, height: 1080 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await home(page, request);
  const key = code => page.evaluate(c => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { keyCode: c, bubbles: true, cancelable: true })), code);
  await key(405);
  await expect(page.locator('.settings-tab.active')).toBeFocused({ timeout: 4000 });
  await key(40);
  expect(await page.evaluate(() => document.activeElement.dataset.panel)).toBe('vzhled');
  await page.keyboard.press('Enter');
  await expect(page.locator('#panel-vzhled')).toBeVisible();
  await key(39);
  expect(await page.evaluate(() => !!document.activeElement.closest('#panel-vzhled'))).toBe(true);
  await key(461);
  await expect(page.locator('#settings-modal')).toBeHidden();
  await ctx.close();
});

test('TV search: letters by remote, results beside them, Back closes', async ({ browser, request }) => {
  const ctx = await browser.newContext({ userAgent: WEBOS_UA, viewport: { width: 1920, height: 1080 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await home(page, request);
  const key = code => page.evaluate(c => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { keyCode: c, bubbles: true, cancelable: true })), code);
  await key(403);
  await expect(page.locator('#tv-search')).toBeVisible();
  await expect(page.locator('#tv-keys [data-key="a"]')).toBeFocused({ timeout: 4000 });
  for (const c of 'man') await page.locator(`#tv-keys [data-key="${c}"]`).click();
  await expect(page.locator('#tv-search #search-movies .movie-card:not(.skeleton-card)').first()).toBeVisible({ timeout: 8000 });
  await page.locator('#tv-keys [data-key="f"]').focus();
  for (let i = 0; i < 3 && !(await page.evaluate(() => !!document.activeElement.closest('#tv-search-results'))); i++) await key(39);
  expect(await page.evaluate(() => !!document.activeElement.closest('#tv-search-results'))).toBe(true);
  await key(461);
  await expect(page.locator('#tv-search')).toBeHidden();
  await ctx.close();
});

test('own library: a film plays from the disk, a series lists its episodes', async ({ page, request }) => {
  const lib = await (await request.get(`${BASE}/api/library`)).json();
  test.skip(!lib.count, 'server without FILMBOX_LIBRARY_DIR');
  await home(page, request);
  const film = lib.items.find(d => d.mediaType === 'movie'), series = lib.items.find(d => d.mediaType === 'tv');
  if (series) {
    await page.locator('#library-movies .movie-card', { hasText: series.show }).click();
    await expect(page.locator('#library-list .library-item').first()).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await page.locator('#library-movies .movie-card', { hasText: film.show }).first().click();
  await page.waitForURL(/player/);
  await page.waitForFunction(() => document.querySelector('video').readyState >= 1, null, { timeout: 10000 });
  expect(await page.evaluate(() => document.querySelector('video').currentSrc)).toContain('/library/');
});
