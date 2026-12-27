const { chromium } = require('playwright');
const base='http://localhost:'+(process.argv[2]||'5199'), REPS=+(process.argv[3]||3);
const init=()=>{const W=(window.__m={lt:[],cls:0,lcp:0,fcp:0,lcpEl:''});
new PerformanceObserver(l=>{for(const e of l.getEntries())W.lt.push([e.startTime,e.duration])}).observe({type:'longtask',buffered:true});
new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput){W.cls+=e.value;W.shifts=(W.shifts||[]).concat(e.sources.map(s=>s.node&&s.node.nodeName+'.'+(s.node.className||'')).slice(0,2))}}).observe({type:'layout-shift',buffered:true});
new PerformanceObserver(l=>{for(const e of l.getEntries()){W.lcp=e.startTime;W.lcpEl=e.element?e.element.nodeName+'.'+(e.element.className||'')+':'+(e.size):''}}).observe({type:'largest-contentful-paint',buffered:true});
new PerformanceObserver(l=>{for(const e of l.getEntries())if(e.name==='first-contentful-paint')W.fcp=e.startTime}).observe({type:'paint',buffered:true});};
const med=a=>{const s=[...a].sort((x,y)=>x-y);return s[Math.floor(s.length/2)]};
(async()=>{const b=await chromium.launch();
for(const path of ['/','/early-access.html','/integrations.html','/how-it-works.html']){const runs=[];
for(let r=0;r<REPS;r++){const ctx=await b.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});await ctx.addInitScript(init);const p=await ctx.newPage();
const c=await ctx.newCDPSession(p);await c.send('Network.enable');await c.send('Network.emulateNetworkConditions',{offline:false,latency:562.5,downloadThroughput:184320,uploadThroughput:84375});await c.send('Emulation.setCPUThrottlingRate',{rate:4});
let bytes=0;c.on('Network.loadingFinished',e=>bytes+=e.encodedDataLength);
await p.goto(base+path,{waitUntil:'load',timeout:120000}).catch(e=>console.log('goto',e.message.slice(0,80)));
// hero motion: frames over 3 s
await p.evaluate(()=>{const W=window.__m;W.fr=[];let l=performance.now();const f=t=>{W.fr.push(t-l);l=t;if(W.fr.length<400&&!W.stop)requestAnimationFrame(f)};requestAnimationFrame(f);setTimeout(()=>W.stop=true,3000)});
await p.waitForTimeout(3500);
// scroll the page
const t0=await p.evaluate(()=>performance.now());const H=await p.evaluate(()=>document.documentElement.scrollHeight);
for(let y=0;y<H;y+=500){await p.mouse.wheel(0,500);await p.waitForTimeout(50)}await p.waitForTimeout(1500);
const m=await p.evaluate(()=>window.__m);const fr=m.fr.slice(1);
const lt=m.lt.filter(([s])=>s>=m.fcp);
runs.push({fcp:Math.round(m.fcp),lcp:Math.round(m.lcp),cls:+m.cls.toFixed(3),tbt:Math.round(lt.reduce((a,[,d])=>a+Math.max(0,d-50),0)),ltMax:Math.round(Math.max(0,...lt.map(([,d])=>d))),kB:Math.round(bytes/1024),heroOver50:fr.filter(x=>x>50).length,heroFrames:fr.length,scrollLt:m.lt.filter(([s])=>s>=t0).length,lcpEl:m.lcpEl,shifts:(m.shifts||[]).slice(0,4).join(',')});
await ctx.close();}
const k=['fcp','lcp','cls','tbt','ltMax','kB','heroOver50','heroFrames','scrollLt'];
console.log(path,JSON.stringify(Object.fromEntries(k.map(x=>[x,med(runs.map(r=>r[x]))]))),runs[0].lcpEl,'|',runs.map(r=>r.shifts).join(' / '));}
await b.close();})();
