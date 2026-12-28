// Mockup of the owner's totals page (8137951338). Sample numbers only. Built from the dashboard's own CSS
// and the shapes of v3/charts.tsx (LineChart, VerdictBars), StatCard, v3-card, v3-chip and v3-meter.
const fs = require("fs");
const W = 320;
function rnd(seed) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }
const days = (n) => [...Array(n)].map((_, i) => { const d = new Date(Date.UTC(2026, 11, 28)); d.setUTCDate(d.getUTCDate() - (n - 1 - i)); return d; });
const short = (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const fmt = (n) => n.toLocaleString("en-GB");
function line(vals, h, from = 0) { const max = Math.max(from + 1, ...vals.filter((v) => v !== null)); const step = W / (vals.length - 1); let d = ""; vals.forEach((v, i) => { if (v === null) return; d += (d ? "L" : "M") + (i * step).toFixed(1) + " " + (h - 2 - ((v - from) / (max - from)) * (h - 4)).toFixed(1); }); return d; }
function lineChart({ title, value, sub, ds, vals, h = 120, from = 0, ends }) {
  return `<figure class="v3-chart"><figcaption class="v3-chart-title">${title}</figcaption><p class="v3-chart-value">${value}<span class="v3-chart-sub"> ${sub}</span></p>
  <svg class="v3-chart-svg" viewBox="0 0 ${W} ${h}" preserveAspectRatio="none" height="${h}" aria-hidden="true"><path d="${line(vals, h, from)}" class="v3-line"/></svg>
  <p class="v3-chart-ends"><span>${short(ds[0])}${ends ? " · " + ends[0] : ""}</span><span>${short(ds[ds.length - 1])}${ends ? " · " + ends[1] : ""}</span></p></figure>`;
}
const KINDS = [["v", "Verified", "success"], ["m", "Mismatch", "danger"], ["r", "Not found or could not check", "neutral"]];
function bars({ title, value, sub, ds, rows, h = 120 }) {
  const tot = (r) => r.v + r.m + r.r; const max = Math.max(1, ...rows.map(tot)); const slot = W / rows.length; const bw = Math.max(2, slot * 0.7);
  let g = ""; rows.forEach((r, i) => { let y = h; const x = i * slot + (slot - bw) / 2; for (const [k, , tone] of KINDS) { if (!r[k]) continue; const hh = (r[k] / max) * (h - 2); y -= hh; g += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, hh - 1).toFixed(1)}" data-tone="${tone}" rx="1"/>`; } });
  return `<figure class="v3-chart"><figcaption class="v3-chart-title">${title}</figcaption><p class="v3-chart-value">${value}<span class="v3-chart-sub"> ${sub}</span></p>
  <svg class="v3-chart-svg" viewBox="0 0 ${W} ${h}" preserveAspectRatio="none" height="${h}" aria-hidden="true">${g}</svg>
  <p class="v3-chart-ends"><span>${short(ds[0])}</span><span>${short(ds[ds.length - 1])}</span></p>
  <ul class="v3-legend" aria-hidden="true">${KINDS.map(([k, w, t]) => `<li data-tone="${t}">${w} <b class="num">${fmt(rows.reduce((a, r) => a + r[k], 0))}</b></li>`).join("")}</ul></figure>`;
}
// A row of a ranked list: name, whole number, share only from 20 up, and a meter.
function meterRows(rows, base, { shareOf } = {}) {
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return `<ul class="om-rows">${rows.map(([name, n, note]) => { const pct = shareOf !== undefined && shareOf >= 20 && n !== shareOf ? ` <span class="om-pct">${Math.round((n / shareOf) * 100)}%</span>` : "";
    return `<li><div class="om-row-head"><span>${name}</span><span class="num">${fmt(n)}${pct}</span></div>
    <div class="v3-meter" aria-hidden="true"><span class="v3-meter-spent" style="width:${((n / max) * 100).toFixed(1)}%"></span></div>${note ? `<p class="om-note">${note}</p>` : ""}</li>`; }).join("")}</ul>`;
}
function spark(vals, h = 32) { return `<svg class="v3-chart-svg" viewBox="0 0 ${W} ${h}" preserveAspectRatio="none" height="${h}" aria-hidden="true"><path d="${line(vals, h)}" class="v3-line v3-line--ink"/></svg>`; }
function stat(label, value, hint, trend) { return `<div class="lr-stat" role="group"><p class="lr-stat-label">${label}</p><p class="lr-stat-value">${value}</p><p class="lr-stat-hint">${hint}</p>${trend ? `<div class="lr-stat-trend">${trend}</div>` : ""}</div>`; }
const card = (title, body, aside = "") => `<section class="v3-card"><div class="v3-card-head"><h2 class="v3-card-title">${title}</h2>${aside}</div><div class="v3-card-body om-pad">${body}</div></section>`;

function page(S) {
  const ds = days(30);
  return `<!doctype html><html lang="en"${S.dark ? ' class="lr-dark"' : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Service totals · Levyrail</title>
${fs.readdirSync("assets").filter((f) => /^(index|StatCard|Overview)-.*\.css$/.test(f)).map((f) => `<link rel="stylesheet" href="assets/${f}">`).join("")}
<style>
body{margin:0;background:var(--lr-color-bg);color:var(--lr-color-text);font-family:var(--lr-font-sans)}
.om-top{display:flex;align-items:center;justify-content:space-between;gap:12px;height:56px;padding:0 16px;border-bottom:1px solid var(--lr-color-border);background:var(--lr-color-surface)}
.om-brand{font-weight:var(--lr-weight-semibold)} .om-tag{color:var(--lr-color-text-subtle);font-size:var(--lr-text-sm)}
main{max-width:1200px;margin:0 auto;padding:20px 16px 48px}
.om-head{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:12px;margin-bottom:16px}
.om-head .v3-filter{margin:0}
.om-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:16px}
.om-stats .lr-stat{padding:14px}
.om-stats .lr-stat-value{font-size:var(--lr-text-xl)}
.om-grid{display:grid;gap:12px}
.om-pad{padding:16px}
.v3-card-title{margin:0;font-size:var(--lr-text-md);font-weight:var(--lr-weight-semibold)}
.om-rows{list-style:none;margin:0;padding:0;display:grid;gap:14px}
.om-row-head{display:flex;justify-content:space-between;gap:8px;margin-bottom:6px;font-size:var(--lr-text-sm)}
.num{font-variant-numeric:tabular-nums;font-weight:var(--lr-weight-semibold)}
.om-pct{color:var(--lr-color-text-subtle);font-weight:var(--lr-weight-regular);margin-left:4px}
.om-note{margin:6px 0 0;color:var(--lr-color-text-subtle);font-size:var(--lr-text-xs)}
.om-two{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.om-small .v3-chart-value{font-size:var(--lr-text-xl);margin-bottom:8px}
.om-apart{color:var(--lr-color-text-muted);font-size:var(--lr-text-sm);margin:16px 0 0;padding:12px 16px;border:1px dashed var(--lr-color-border);border-radius:var(--lr-radius-md)}
.om-apart b{color:var(--lr-color-text)}
.om-foot{color:var(--lr-color-text-subtle);font-size:var(--lr-text-xs);margin-top:16px}
.v3-legend b{margin-left:2px;color:var(--lr-color-text)}
@media (min-width:900px){ .om-stats{grid-template-columns:repeat(6,minmax(0,1fr))} .om-grid{grid-template-columns:repeat(2,minmax(0,1fr))} .om-wide{grid-column:1/-1} main{padding:28px 32px 56px} }
</style></head><body>
<header class="om-top"><span class="om-brand">Levyrail <span class="om-tag">· owner</span></span><span class="om-tag">Code checked · ends 05:02 UTC</span></header>
<main>
<div class="om-head"><div><h1 class="v3-head-title">Service totals</h1><p class="v3-head-context">Totals only, no customer data · updated 04:52 UTC</p></div>
<div class="v3-filter" role="group" aria-label="Range">${[7, 30, 90].map((n) => `<button class="v3-chip" aria-pressed="${n === 30}">${n} days</button>`).join("")}</div></div>
<div class="om-stats">${S.stats.map((s) => stat(...s)).join("")}</div>
<div class="om-grid">
${card("Checks a day", S.checks)}
${card("Accounts", S.accounts)}
${card("From account to public receipt", S.funnel)}
${card("Checks by source", S.sources)}
<div class="om-wide">${card("Health", S.health, `<a href="#" class="om-tag">Visits on Cloudflare ↗</a>`)}</div>
</div>
<p class="om-apart">Counted apart, not in the figures above: <b>4</b> test organisations and <b>11</b> sandbox accounts, <b>3,206</b> checks.</p>
<p class="om-foot">Sample numbers for the design review. Each chart has a table of the same numbers for screen readers.</p>
</main></body></html>`;
}
function full(dark) {
  const r = rnd(7); const ds = days(30);
  const acc = []; let a = 119; ds.forEach(() => { a += Math.floor(r() * 2.2); acc.push(a); });
  const rows = ds.map((_, i) => { const base = 22 + i * 1.1 + r() * 14; return { v: Math.round(base * 0.86), m: Math.round(base * (0.06 + r() * 0.04)), r: Math.round(base * 0.05) }; });
  const tv = rows.reduce((t, x) => t + x.v + x.m + x.r, 0);
  const jobs = ds.map(() => (r() < 0.6 ? 0 : r() < 0.7 ? 1 : 2)); const errs = ds.map(() => (r() < 0.7 ? 0 : Math.floor(1 + r() * 3)));
  return page({ dark,
    stats: [["Accounts", fmt(acc[29]), "+9 in 7 days"], ["Active in 7 days", "57", "+4 on the 7 before"], ["Checks", fmt(tv), "+212 in 7 days"], ["Receipts signed", "1,118", "+198 in 7 days"], ["Made public", "214", "+31 in 7 days"], ["Anchored", "1,090", "28 wait for the next anchor"]],
    checks: bars({ title: "VERIFIED, MISMATCH and the rest, per day", value: fmt(tv), sub: "in 30 days", ds, rows }),
    accounts: lineChart({ title: "All accounts, end of each day", value: fmt(acc[29]), sub: `+${acc[29] - acc[0]} in 30 days · 3 new today`, ds, vals: acc, h: 96, from: acc[0], ends: [acc[0], acc[29]] }),
    funnel: meterRows([["Accounts", acc[29]], ["Made a first check", 61], ["Got a first signed receipt", 48], ["Made a receipt public", 19]], acc[29], { shareOf: acc[29] }),
    sources: meterRows([["Notion", tv - 301 - 140 - 31], ["WordPress", 301], ["Shopify", 140], ["A public page", 31]], tv, { shareOf: tv }),
    health: `<div class="om-two om-small">${lineChart({ title: "Jobs waiting", value: "3", sub: "0 stuck", ds, vals: jobs, h: 32 })}${lineChart({ title: "Errors", value: "2", sub: "in 24 hours", ds, vals: errs, h: 32 })}</div>` });
}
function early(dark) {
  const ds = days(30); const acc = ds.map((_, i) => (i < 22 ? 0 : i < 27 ? 1 : i < 29 ? 2 : 3));
  const rows = ds.map((_, i) => ({ v: [26, 27, 29].includes(i) ? 1 : i === 28 ? 2 : 0, m: i === 29 ? 1 : 0, r: i === 27 ? 1 : 0 }));
  return page({ dark,
    stats: [["Accounts", "3", "+3 in 7 days"], ["Active in 7 days", "2", "No week before to compare"], ["Checks", "7", "+7 in 7 days"], ["Receipts signed", "4", "+4 in 7 days"], ["Made public", "1", "+1 in 7 days"], ["Anchored", "0", "4 wait for the next anchor"]],
    checks: bars({ title: "VERIFIED, MISMATCH and the rest, per day", value: "7", sub: "in 30 days", ds, rows }),
    accounts: lineChart({ title: "All accounts, end of each day", value: "3", sub: "+3 in 30 days · 1 new today", ds, vals: acc, h: 96, from: acc[0], ends: [acc[0], acc[29]] }),
    funnel: meterRows([["Accounts", 3], ["Made a first check", 2], ["Got a first signed receipt", 2], ["Made a receipt public", 1]], 3, { shareOf: 3 }) + `<p class="om-note">Shares show from 20 accounts.</p>`,
    sources: meterRows([["Notion", 6], ["A public page", 1]], 7, { shareOf: 7 }) + `<p class="om-note">Shares show from 20 checks.</p>`,
    health: `<div class="om-two om-small">${lineChart({ title: "Jobs waiting", value: "0", sub: "0 stuck", ds, vals: ds.map(() => 0), h: 40 })}<figure class="v3-chart"><figcaption class="v3-chart-title">Errors</figcaption><p class="v3-chart-value">0<span class="v3-chart-sub"> in 24 hours</span></p><p class="v3-chart-empty" style="height:40px">No errors yet</p></figure></div>` });
}
fs.writeFileSync("owner-light.html", full(false)); fs.writeFileSync("owner-dark.html", full(true));
fs.writeFileSync("owner-early-light.html", early(false)); fs.writeFileSync("owner-early-dark.html", early(true));
