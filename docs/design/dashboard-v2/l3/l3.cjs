const { chromium } = require('playwright');
const PORT = process.argv[2] || '5197', REPS = Number(process.argv[3] || 3);
const base = 'http://localhost:' + PORT;
const init = () => {
  sessionStorage.setItem('lr-splash', '1');
  const W = (window.__m = { lt: [], cls: 0, lcp: 0, fcp: 0, useful: 0, frames: [] });
  new PerformanceObserver(l => { for (const e of l.getEntries()) W.lt.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true });
  new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput) W.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
  new PerformanceObserver(l => { for (const e of l.getEntries()) W.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
  new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.name === 'first-contentful-paint') W.fcp = e.startTime; }).observe({ type: 'paint', buffered: true });
  W.ok = () => {
    const m = document.querySelector('main'); if (!m) return false;
    const want = sessionStorage.getItem('l3-want');
    if (m.querySelector('[aria-busy="true"]')) return false;
    if (/Loading|Reading/.test(m.innerText)) return false;
    return want ? !!m.querySelector(want) : m.innerText.length > 100;
  };
  const tick = () => { if (!W.useful && W.ok()) W.useful = performance.now(); if (!W.useful) setTimeout(tick, 25); };
  setTimeout(tick, 0);
};
async function throttle(p) {
  const c = await p.context().newCDPSession(p);
  await c.send('Network.enable');
  await c.send('Network.emulateNetworkConditions', { offline: false, latency: 562.5, downloadThroughput: 184320, uploadThroughput: 84375 });
  await c.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  return c;
}
const sum = (lt, from = 0, to = 1e12) => { const x = lt.filter(([s]) => s >= from && s < to); return { n: x.length, total: Math.round(x.reduce((a, [, d]) => a + d, 0)), max: Math.round(Math.max(0, ...x.map(([, d]) => d))), tbt: Math.round(x.reduce((a, [, d]) => a + Math.max(0, d - 50), 0)) }; };
const med = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
async function newPage(b) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  await ctx.addInitScript(init);
  const p = await ctx.newPage(); await throttle(p); return p;
}
async function waitUseful(p, t0, ms = 30000) {
  await p.waitForFunction(() => window.__m.useful > 0 || window.__m.ok(), null, { timeout: ms, polling: 50 }).catch(() => {});
  return p.evaluate(t0 => { const W = window.__m; return (W.useful || performance.now()) - t0; }, t0);
}
(async () => {
  const b = await chromium.launch();
  const out = { port: PORT, cold: {}, flows: {} };
  const PEND = '/actions/00000000-0000-4000-8000-000000000000';
  const pages = { overview: ['/overview', 'a[href^="/actions/"]'], activity: ['/activity', 'a[href^="/actions/"]'], approvals: ['/approvals', 'a[href^="/actions/"]'], agents: ['/agents', 'tr:nth-of-type(10)'], action: [PEND, 'button'] };
  for (const [name, [path, want]] of Object.entries(pages)) {
    const runs = [];
    for (let r = 0; r < REPS; r++) {
      const p = await newPage(b);
      await p.addInitScript(w => sessionStorage.setItem('l3-want', w), want);
      await p.goto(base + path, { waitUntil: 'commit' });
      const useful = await waitUseful(p, 0);
      await p.waitForTimeout(3000);
      const m = await p.evaluate(() => window.__m);
      const s = sum(m.lt, m.fcp);
      runs.push({ fcp: Math.round(m.fcp), lcp: Math.round(m.lcp), useful: Math.round(useful), cls: +m.cls.toFixed(3), lt: s.n, ltMax: s.max, tbt: s.tbt });
      await p.context().close();
    }
    const keys = Object.keys(runs[0]);
    out.cold[name] = Object.fromEntries(keys.map(k => [k, med(runs.map(r => r[k]))]));
    console.log('cold', name, JSON.stringify(out.cold[name]), JSON.stringify(runs.map(r => r.useful)));
  }
  // SPA flows on one throttled page
  const p = await newPage(b);
  await p.goto(base + '/overview'); await waitUseful(p, 0); await p.waitForTimeout(2000);
  const nav = async (label, act, want) => {
    await p.evaluate(w => { sessionStorage.setItem('l3-want', w); window.__m.useful = 0; window.__m.cls0 = window.__m.cls; }, want);
    const t0 = await p.evaluate(() => performance.now());
    await act();
    await p.waitForFunction(() => window.__m.ok(), null, { timeout: 30000, polling: 25 }).catch(() => console.log('timeout', label));
    const t1 = await p.evaluate(() => performance.now());
    await p.waitForTimeout(1500);
    const m = await p.evaluate(() => window.__m);
    const r = { ms: Math.round(t1 - t0), ...sum(m.lt, t0), cls: +(m.cls - m.cls0).toFixed(3) };
    out.flows[label] = r; console.log('flow', label, JSON.stringify(r));
  };
  const bar = t => p.locator(`a[href="/${t}"]`).last().click();
  await nav('overview→approvals', () => bar('approvals'), 'a[href^="/actions/"]');
  await nav('approvals→activity', () => bar('activity'), 'a[href^="/actions/"]');
  await nav('back→approvals', () => p.goBack(), 'a[href^="/actions/"]');
  await nav('approvals→action', () => p.locator('main a[href^="/actions/"]').first().click(), 'button');
  // approve
  const btns = await p.$$eval('main button', bs => bs.map(b => b.textContent.trim()));
  console.log('buttons', JSON.stringify(btns));
  const ap = p.locator('main button', { hasText: /^Approve/ }).first();
  if (await ap.count()) {
    await p.evaluate(() => { window.__m.cls0 = window.__m.cls; });
    const t0 = await p.evaluate(() => performance.now());
    await ap.click();
    // a confirm step, if any
    await p.waitForTimeout(100);
    const conf = p.locator('[role="dialog"] button', { hasText: /Approve|Confirm/ }).first();
    if (await conf.count()) await conf.click();
    await p.waitForFunction(() => /Approved|AUTHORIZED|approved/.test(document.querySelector('main').innerText) && !document.querySelector('main [aria-busy="true"]'), null, { timeout: 30000, polling: 25 }).catch(() => console.log('approve: no change seen'));
    const t1 = await p.evaluate(() => performance.now());
    await p.waitForTimeout(1500);
    const m = await p.evaluate(() => window.__m);
    out.flows.approve = { ms: Math.round(t1 - t0), ...sum(m.lt, t0), cls: +(m.cls - m.cls0).toFixed(3) };
    console.log('flow approve', JSON.stringify(out.flows.approve));
  }
  await nav('back→approvals(2)', () => p.goBack(), 'a[href^="/actions/"]');
  // activity: load more to 1,000 and scroll
  await nav('→activity', () => bar('activity'), 'a[href^="/actions/"]');
  const lm = [];
  for (let i = 1; i < 40; i++) {
    const more = p.locator('main button', { hasText: 'Load more' });
    if (!(await more.count())) break;
    const n0 = await p.locator('main a[href^="/actions/"]').count();
    const t0 = await p.evaluate(() => performance.now());
    await more.click();
    await p.waitForFunction(n0 => document.querySelectorAll('main a[href^="/actions/"]').length > n0, n0, { timeout: 30000, polling: 25 }).catch(() => {});
    const t1 = await p.evaluate(() => performance.now());
    await p.waitForTimeout(200);
    const m = await p.evaluate(() => window.__m);
    lm.push({ i, rows: await p.locator('main a[href^="/actions/"]').count(), ms: Math.round(t1 - t0), ...sum(m.lt, t0) });
  }
  out.flows.loadMore = lm.filter(x => [1, 5, 10, 20, 30, 39].includes(x.i) || x === lm[lm.length - 1]);
  console.log('loadMore', JSON.stringify(out.flows.loadMore));
  // scroll the long list: frames and long tasks
  await p.evaluate(() => { window.scrollTo(0, 0); const W = window.__m; W.frames = []; let last = performance.now(); W.fr = true; const f = t => { W.frames.push(t - last); last = t; if (W.fr) requestAnimationFrame(f); }; requestAnimationFrame(f); });
  const t0 = await p.evaluate(() => performance.now());
  const H = await p.evaluate(() => document.documentElement.scrollHeight);
  for (let y = 0; y < H; y += 600) { await p.mouse.wheel(0, 600); await p.waitForTimeout(60); }
  await p.waitForTimeout(500);
  const sc = await p.evaluate(t0 => { const W = window.__m; W.fr = false; const f = W.frames.slice(1); return { height: document.documentElement.scrollHeight, frames: f.length, over50: f.filter(x => x > 50).length, over100: f.filter(x => x > 100).length, worst: Math.round(Math.max(...f)) }; }, t0);
  const m = await p.evaluate(() => window.__m);
  out.flows.scroll = { ...sc, ...sum(m.lt, t0), rows: await p.locator('main a[href^="/actions/"]').count() };
  console.log('scroll', JSON.stringify(out.flows.scroll));
  // a page change away from 1,000 rows, and back
  await nav('activity(1000)→overview', () => bar('overview'), 'a[href^="/actions/"]');
  await nav('back→activity', () => p.goBack(), 'a[href^="/actions/"]');
  require('fs').writeFileSync(`l3-${PORT}.json`, JSON.stringify(out, null, 1));
  await b.close();
})();
