// Headless preset preparation against production (pilot session, docs/ART.md §0.1): for each [style, time, view] of
// plan.json set the stage, wait until the view rests (canonical key v:<view>), call villarPhoto.debug.prepare().
//   SID=<pilot session id> [URL0=https://…/?v=prep] [OUT=out.json] NODE_PATH=$(npm root -g) \
//     node tools/prep-presets.mjs plan.json [w=1440 h=900 dpr=1 touch]
// The pilot id is never committed: it is passed in the environment. Jobs run when /api/photo?run=1 is pumped.
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const plan = JSON.parse(await readFile(process.argv[2], 'utf8'));
const W = Number(process.argv[3] || 1440), H = Number(process.argv[4] || 900), DPR = Number(process.argv[5] || 1.5), touch = process.argv[6] === 'touch';
const SID = process.env.SID;
if (!SID) { console.error('SID (a pilot session id) is required'); process.exit(1); }
const URL0 = process.env.URL0 || 'https://villar-blond.vercel.app/?v=prep';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  ...(process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY } } : {}),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--no-sandbox'],
});
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: DPR, hasTouch: touch, isMobile: touch, ...(touch ? { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' } : {}) });
await ctx.addInitScript((sid) => { try { localStorage.setItem('villar:photo:sid', sid); } catch {} }, SID);
const page = await ctx.newPage();
const errs = [];
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().slice(0, 200)); });
page.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
await page.goto(URL0, { waitUntil: 'domcontentloaded', timeout: 120000 });
// bring the stage into view (IntersectionObserver) and wait for the engine + photo layer
await page.evaluate(() => document.querySelector('#stage')?.scrollIntoView({ block: 'center' }));
const t0 = Date.now();
for (;;) {
  const ok = await page.evaluate(() => !!(window.villarPhoto && window.villarUI?.stage?.engine)).catch(() => false);
  if (ok) break;
  if (Date.now() - t0 > 300000) { log('engine/photo never ready', errs.slice(-5)); process.exit(2); }
  await page.waitForTimeout(2000);
}
log('ready in', Math.round((Date.now() - t0) / 1000), 's', await page.evaluate(() => JSON.stringify({ sid: window.villarUI.photo?.session, q: window.villarUI.stage.engine.quality })));

// the page's own photo loop stays off (a pilot session would develop every intermediate state); no rest SS on software GL
await page.evaluate(() => { const S = window.villarPhoto.debug.S; S.offUntil = 1e15; try { window.villarUI.stage.engine.debug.setRestSS(false); } catch {} });
// settled = textures loaded, fader idle, and the engine's pose key unchanged across two reads
const probe = () => page.evaluate(() => {
  const v = window.villarUI.stage.engine; if (!v) return { tex: 1, key: 'no-engine' };
  const d = v.debug || {};
  let tex = 0; try { tex = typeof d.materials?.pending === 'function' ? d.materials.pending() : 0; } catch {}
  let key = ''; try { key = window.__pose ? window.__pose(v) : v.pose().key; } catch {}
  return { tex, key, fade: !!d.fader?.active };
});
async function settle(maxMs = 180000) {
  const t = Date.now(); let last = null, quiet = 0;
  while (Date.now() - t < maxMs) {
    const p = await probe().catch(() => ({ tex: 1, key: 'err' }));
    quiet = !p.tex && !p.fade && p.key && p.key === last ? quiet + 1 : 0;
    last = p.key;
    if (quiet >= 2) return true;
    await page.waitForTimeout(2000);
  }
  return false;
}

await page.evaluate(() => import('/js/photo/engine.js').then((m) => { window.__pose = m.poseString; }));
const out = [];
await settle();
for (const job of plan) {
  const [style, time, view] = job;
  const t1 = Date.now();
  await page.evaluate(([s]) => { const ui = window.villarUI; if (ui.store.styleId() !== s) ui.switchStyle(s, { quiet: true }); }, [style]);
  await page.waitForTimeout(1500); await settle();
  await page.evaluate(([t]) => { const st = window.villarUI.stage; if (st.time !== t) st.setTime(t); }, [time]);
  await page.waitForTimeout(1500); await settle();
  await page.evaluate(([v]) => { const st = window.villarUI.stage; if (st.view !== v) st.setView(v); }, [view]);
  await page.waitForTimeout(4000); await settle();
  await page.waitForTimeout(6000); await settle(); // GI / shadows catch up
  // only a view at rest (canonical key v:<view>) is prepared
  let pose = '';
  for (let i = 0; i < 40; i++) { pose = await page.evaluate(() => window.__pose(window.villarUI.stage.engine)).catch(() => ''); if (pose.startsWith(`v:${view};`)) break; await page.waitForTimeout(3000); }
  const r = pose.startsWith(`v:${view};`) ? await page.evaluate(() => window.villarPhoto.debug.prepare()).catch((e) => ({ error: String(e).slice(0, 120) })) : { error: 'not-at-rest', pose };
  const state = await page.evaluate(() => ({ style: window.villarUI.store.styleId(), time: window.villarUI.stage.time, view: window.villarUI.stage.view }));
  const rec = { job, state, r, s: Math.round((Date.now() - t1) / 1000) };
  out.push(rec); log(JSON.stringify(rec));
  await writeFile(process.env.OUT || '/tmp/prep/out.json', JSON.stringify(out, null, 1));
}
if (errs.length) log('page errors:', errs.slice(-8));
await browser.close();
