// Two-step sign-in screens (ADR-041 draft, #2853; coordinator 8178195422 item 4). Words are drafts for C9.
// Built from the dashboard's own CSS (theme + main). The QR is drawn from qrcode-generator's module
// matrix, as ReceiptQr.tsx's qrModules does; no outside service.
const fs = require("fs");
const qrcode = require(process.argv[2]);
const SECRET = "ECWN ZTSJ QYOH R2TZ 7PG6 4O6L 6SEP 76YD";
const URI = `otpauth://totp/Levyrail:ana%40shop.example?secret=${SECRET.replace(/ /g, "")}&issuer=Levyrail&algorithm=SHA1&digits=6&period=30`;
function qr(text, px = 208) { const c = qrcode(0, "M"); c.addData(text, "Byte"); c.make(); const n = c.getModuleCount(), q = 4, t = n + 2 * q; let d = "";
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (c.isDark(r, k)) d += `M${k + q} ${r + q}h1v1h-1z`;
  return `<svg class="ts-qr" viewBox="0 0 ${t} ${t}" width="${px}" height="${px}" role="img" aria-label="QR code for your authenticator app" shape-rendering="crispEdges"><rect width="${t}" height="${t}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`; }
const CODES = ["YVOK-YSRY-APB4", "JJUK-QDHC-3SNE", "X6IB-HGJL-DRUO", "BL3D-TZJG-F2B7", "ZOBF-IE5Z-3RBA", "5ULI-ECGI-2F2G", "PO3X-524F-RNPR", "YUYS-4FNK-NBOL", "6PEP-J7VH-OYH4", "M7ZW-RWBL-JJL2"];
const css = fs.readdirSync("assets").filter((f) => /^(theme|main)-.*\.css$/.test(f)).map((f) => `<link rel="stylesheet" href="assets/${f}">`).join("");
const STYLE = `<style>
body{margin:0;background:var(--lr-color-bg);color:var(--lr-color-text);font-family:var(--lr-font-sans);font-size:var(--lr-text-md);line-height:1.5}
.ts-auth{max-width:400px;margin:0 auto;padding:40px 20px}
.ts-brand{font-weight:var(--lr-weight-semibold);margin:0 0 28px}
.ts-card{background:var(--lr-color-surface);border:1px solid var(--lr-color-border);border-radius:var(--lr-radius-lg);padding:24px}
h1{font-size:var(--lr-text-xl);line-height:1.25;margin:0 0 8px} h2{font-size:var(--lr-text-md);margin:0 0 6px}
.ts-lead{color:var(--lr-color-text-muted);margin:0 0 20px}
label{display:block;font-weight:var(--lr-weight-medium);margin:0 0 6px}
.ts-hint{color:var(--lr-color-text-subtle);font-size:var(--lr-text-sm);margin:6px 0 0}
.ts-code{box-sizing:border-box;width:100%;min-height:48px;padding:10px 12px;font:600 22px/1.2 var(--lr-font-mono);letter-spacing:.18em;border:1px solid var(--lr-color-border-strong,var(--lr-color-border));border-radius:var(--lr-radius-md);background:var(--lr-color-bg);color:var(--lr-color-text)}
.ts-code.rc{letter-spacing:.06em;font-size:18px}
.ts-code[aria-invalid=true]{border-color:var(--lr-color-danger)}
.ts-btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 18px;border-radius:var(--lr-radius-md);border:1px solid var(--lr-color-border);background:var(--lr-color-surface);color:var(--lr-color-text);font:inherit;font-weight:var(--lr-weight-semibold)}
.ts-btn.pri{background:var(--lr-color-accent);border-color:var(--lr-color-accent);color:var(--lr-color-on-accent)}
.ts-btn.wide{width:100%} .ts-btn[disabled]{opacity:.55}
.ts-link{background:none;border:0;padding:0;min-height:44px;font:inherit;color:var(--lr-color-accent);text-decoration:underline;text-underline-offset:2px}
.ts-row{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}
.ts-alert{margin:12px 0 0;padding:10px 12px;border-radius:var(--lr-radius-md);border:1px solid var(--lr-color-danger);color:var(--lr-color-text);background:color-mix(in srgb,var(--lr-color-danger) 8%,transparent);font-size:var(--lr-text-sm)}
.ts-note{margin:12px 0 0;padding:10px 12px;border-radius:var(--lr-radius-md);border:1px solid var(--lr-color-border);color:var(--lr-color-text-muted);font-size:var(--lr-text-sm)}
.ts-foot{color:var(--lr-color-text-subtle);font-size:var(--lr-text-sm);margin:16px 0 0}
.ts-steps{list-style:none;margin:0;padding:0;display:grid;gap:22px;counter-reset:s}
.ts-steps>li{counter-increment:s;display:grid;grid-template-columns:28px 1fr;gap:12px}
.ts-steps>li::before{content:counter(s);display:grid;place-items:center;width:28px;height:28px;border-radius:50%;border:1px solid var(--lr-color-border);font-weight:var(--lr-weight-semibold);font-size:var(--lr-text-sm)}
.ts-qrbox{display:inline-block;padding:8px;background:#fff;border-radius:var(--lr-radius-md);border:1px solid var(--lr-color-border);margin:6px 0 4px}
.ts-qr{display:block}
.ts-key{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px}
.ts-key code{font:600 15px/1.4 var(--lr-font-mono);letter-spacing:.04em;word-spacing:.2em}
.ts-codes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 16px;margin:14px 0 0;padding:14px;list-style:none;border:1px dashed var(--lr-color-border-strong,var(--lr-color-border));border-radius:var(--lr-radius-md);font:600 15px/1.6 var(--lr-font-mono);font-variant-numeric:tabular-nums}
.ts-check{display:flex;gap:10px;align-items:flex-start;margin:16px 0 0;font-weight:var(--lr-weight-regular)} .ts-check input{width:20px;height:20px;margin:2px 0 0}
.ts-shell{max-width:760px;margin:0 auto;padding:28px 20px 48px}
.ts-shell h1{margin-bottom:4px} .ts-ctx{color:var(--lr-color-text-muted);margin:0 0 20px}
.ts-sec{background:var(--lr-color-surface);border:1px solid var(--lr-color-border);border-radius:var(--lr-radius-lg)}
.ts-sec-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;padding:16px 20px;border-bottom:1px solid var(--lr-color-border)}
.ts-sec-body{padding:16px 20px}
.ts-pill{display:inline-flex;align-items:center;gap:6px;font-size:var(--lr-text-sm);font-weight:var(--lr-weight-semibold)}
.ts-pill::before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor}
.ts-on{color:var(--lr-color-success)} .ts-off{color:var(--lr-color-text-muted)}
.ts-low{color:var(--lr-color-text)}
dl.ts-dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;margin:0} dl.ts-dl dt{color:var(--lr-color-text-muted)} dl.ts-dl dd{margin:0}
.ts-label{display:block;text-align:right;padding:0 12px 10px;font:11px var(--lr-font-mono);color:var(--lr-color-text-subtle)}
@media (min-width:900px){.ts-auth{padding-top:72px}}
</style>`;
const page = (dark, title, body, tag) => `<!doctype html><html lang="en"${dark ? ' class="lr-dark" data-theme="dark"' : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Levyrail</title>${css}${STYLE}</head><body>${body}<span class="ts-label">${tag} · draft words for C9</span></body></html>`;
const auth = (inner) => `<main class="ts-auth"><p class="ts-brand">Levyrail</p><div class="ts-card">${inner}</div></main>`;
const S = {};
// A. The second step at sign-in.
S.step = () => auth(`<h1>One more step</h1><p class="ts-lead">Open your authenticator app and type the code it shows for Levyrail.</p>
<form><label for="c">Code from your authenticator app</label><input id="c" class="ts-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" value="" placeholder="" aria-describedby="h">
<p class="ts-hint" id="h">Six digits. The code changes every 30 seconds.</p>
<div class="ts-row"><button class="ts-btn pri wide">Sign in</button></div></form>
<p class="ts-foot"><button class="ts-link">Use a recovery code instead</button><br>This page works for 5 minutes. Reloading it means starting again from the <a href="#">sign-in page</a>.</p>`);
S.stepErr = () => auth(`<h1>One more step</h1><p class="ts-lead">Open your authenticator app and type the code it shows for Levyrail.</p>
<form><label for="c">Code from your authenticator app</label><input id="c" class="ts-code" inputmode="numeric" maxlength="6" value="" aria-invalid="true" aria-describedby="e">
<p class="ts-alert" role="alert" id="e">That code did not work. Type the code the app shows now. If this page is more than 5 minutes old, start again from the sign-in page.</p>
<div class="ts-row"><button class="ts-btn pri wide">Sign in</button></div></form>
<p class="ts-foot"><button class="ts-link">Use a recovery code instead</button><br>This page works for 5 minutes. After that, <a href="#">start again from the sign-in page</a>.</p>`);
S.stepLimit = () => auth(`<h1>One more step</h1><p class="ts-lead">Open your authenticator app and type the code it shows for Levyrail.</p>
<form><label for="c">Code from your authenticator app</label><input id="c" class="ts-code" inputmode="numeric" maxlength="6" value="" aria-describedby="e">
<p class="ts-alert" role="alert" id="e">Too many tries. You can try again at 08:15 UTC. A recovery code works now.</p>
<div class="ts-row"><button class="ts-btn pri wide">Sign in</button></div></form>
<p class="ts-foot"><button class="ts-link">Use a recovery code instead</button></p>`);
S.stepRc = () => auth(`<h1>One more step</h1><p class="ts-lead">Type one of the recovery codes you saved when you turned on two-step sign-in. Each code works once.</p>
<form><label for="c">Recovery code</label><input id="c" class="ts-code rc" inputmode="text" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="14" value="${CODES[0]}" aria-describedby="h">
<p class="ts-hint" id="h">12 letters and digits. The dashes are optional.</p>
<div class="ts-row"><button class="ts-btn pri wide">Sign in</button></div></form>
<p class="ts-foot"><button class="ts-link">Use the code from your app instead</button><br>No app and no recovery code? <a href="#">How to get back in</a></p>`);
// B. Settings: the card, off and on.
const shell = (inner) => `<main class="ts-shell"><h1>Security</h1><p class="ts-ctx">How you sign in to Levyrail. This applies to you in every account you belong to.</p>${inner}</main>`;
S.off = () => shell(`<section class="ts-sec"><div class="ts-sec-head"><h2>Two-step sign-in</h2><span class="ts-pill ts-off">Off</span></div><div class="ts-sec-body">
<p style="margin:0">After the e-mail link, the code or Google, Levyrail also asks for a code from an authenticator app on your phone. Someone who gets into your e-mail still cannot sign in.</p>
<div class="ts-row"><button class="ts-btn pri">Turn on</button></div></div></section>`);
S.on = () => shell(`<section class="ts-sec"><div class="ts-sec-head"><h2>Two-step sign-in</h2><span class="ts-pill ts-on">On</span></div><div class="ts-sec-body">
<dl class="ts-dl"><dt>Since</dt><dd>29 Dec 2026</dd><dt>Recovery codes</dt><dd>8 of 10 left</dd></dl>
<div class="ts-row"><button class="ts-btn">Move to a new phone</button><button class="ts-btn">New recovery codes</button><button class="ts-btn">Turn off</button></div></div></section>`);
S.onReq = () => shell(`<section class="ts-sec"><div class="ts-sec-head"><h2>Two-step sign-in</h2><span class="ts-pill ts-on">On</span></div><div class="ts-sec-body">
<dl class="ts-dl"><dt>Since</dt><dd>29 Dec 2026</dd><dt>Recovery codes</dt><dd class="ts-low">2 of 10 left. Make a new set before they run out.</dd></dl>
<div class="ts-row"><button class="ts-btn">Move to a new phone</button><button class="ts-btn pri">New recovery codes</button></div>
<p class="ts-note">Shop Example Ltd requires two-step sign-in for everyone in its account, so it cannot be turned off here.</p></div></section>`);
// C. Setup: scan, then confirm.
const setupSteps = (err) => `<ol class="ts-steps">
<li><div><h2>Scan this code with your authenticator app</h2><p class="ts-hint" style="margin-top:0">Any app that makes six-digit codes works, such as the one your phone already has for passwords.</p>
<div class="ts-qrbox">${qr(URI)}</div>
<details${err ? "" : " open"}><summary class="ts-link" style="display:inline-flex;align-items:center">Can't scan it? Type this key instead</summary><div class="ts-key"><code aria-label="Key, in groups of four">${SECRET}</code><button class="ts-btn" type="button">Copy key</button></div></details></div></li>
<li><div><label for="c"><span style="font-size:var(--lr-text-md);font-weight:var(--lr-weight-semibold)">Type the code the app shows</span></label>
<input id="c" class="ts-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6"${err ? ' aria-invalid="true" aria-describedby="e"' : ""}>
${err ? '<p class="ts-alert" role="alert" id="e">That code did not match. Check that the app added "Levyrail" and type the code it shows now.</p>' : '<p class="ts-hint">This proves the app and Levyrail agree. This page works for 15 minutes.</p>'}
<div class="ts-row"><button class="ts-btn pri">Turn on</button><button class="ts-btn">Cancel</button></div></div></li></ol>`;
S.setup = () => shell(`<section class="ts-sec"><div class="ts-sec-head"><h2>Turn on two-step sign-in</h2></div><div class="ts-sec-body">${setupSteps(false)}</div></section>`);
S.setupErr = () => shell(`<section class="ts-sec"><div class="ts-sec-head"><h2>Turn on two-step sign-in</h2></div><div class="ts-sec-body">${setupSteps(true)}</div></section>`);
S.required = () => `<main class="ts-auth" style="max-width:480px"><p class="ts-brand">Levyrail</p><div class="ts-card"><h1>Set up two-step sign-in</h1><p class="ts-lead">Shop Example Ltd requires it for everyone in its account. It takes about two minutes, and you need it once.</p>${setupSteps(false)}</div></main>`;
// D. Recovery codes, shown once.
const codes = (checked) => `<h2 style="font-size:var(--lr-text-lg)">Save your recovery codes</h2>
<p style="margin:0">If you lose your phone, a recovery code lets you sign in. Each code works once. <strong>This is the only time they are shown.</strong></p>
<ol class="ts-codes" aria-label="Recovery codes">${CODES.map((c) => `<li>${c}</li>`).join("")}</ol>
<div class="ts-row"><button class="ts-btn">Copy all</button><button class="ts-btn">Download as text</button></div>
<label class="ts-check"><input type="checkbox"${checked ? ' aria-invalid="true" aria-describedby="ce"' : ""}> <span>I saved these codes somewhere other than my phone</span></label>
${checked ? '<p class="ts-alert" role="alert" id="ce">Tick the box once the codes are saved. They cannot be shown again.</p>' : ""}
<div class="ts-row"><button class="ts-btn pri">Done</button></div>`;
S.codes = () => shell(`<section class="ts-sec"><div class="ts-sec-head"><h2>Two-step sign-in is on</h2><span class="ts-pill ts-on">On</span></div><div class="ts-sec-body">${codes(false)}</div></section>`);
S.codesUnticked = () => shell(`<section class="ts-sec"><div class="ts-sec-head"><h2>Two-step sign-in is on</h2><span class="ts-pill ts-on">On</span></div><div class="ts-sec-body">${codes(true)}</div></section>`);
// E. After a recovery-code sign-in: the 15 minutes to set up a new phone without a code (ADR-041 §2.3).
S.afterRecovery = () => shell(`<div class="ts-note" role="status" style="margin:0 0 16px;border-color:var(--lr-color-warning-border);background:var(--lr-color-warning-soft);color:var(--lr-color-text)"><strong>You signed in with a recovery code.</strong> Set up your new phone now: until 08:31 UTC no code is needed. You have 9 recovery codes left.</div>
<section class="ts-sec"><div class="ts-sec-head"><h2>Two-step sign-in</h2><span class="ts-pill ts-on">On</span></div><div class="ts-sec-body">
<dl class="ts-dl"><dt>Since</dt><dd>29 Dec 2026</dd><dt>Recovery codes</dt><dd>9 of 10 left</dd></dl>
<div class="ts-row"><button class="ts-btn pri">Move to a new phone</button><button class="ts-btn">New recovery codes</button><button class="ts-btn">Turn off</button></div></div></section>`);
// F. An older step tab after a newer first step in another tab (BroadcastChannel); it sends nothing more.
S.stepReplaced = () => auth(`<h1>One more step</h1>
<p class="ts-note" role="status" style="margin:0 0 16px">A newer sign-in started in another tab, so this one has stopped. Carry on in the other tab, or <a href="#">start again here</a>.</p>
<form><label for="c">Code from your authenticator app</label><input id="c" class="ts-code" inputmode="numeric" maxlength="6" disabled aria-describedby="h">
<p class="ts-hint" id="h">Six digits. The code changes every 30 seconds.</p>
<div class="ts-row"><button class="ts-btn pri wide" disabled>Sign in</button></div></form>`);
for (const [k, f] of Object.entries(S)) for (const dark of [false, true]) fs.writeFileSync(`${k}-${dark ? "dark" : "light"}.html`, page(dark, k, f(), k));
console.log(Object.keys(S).join(" "));
