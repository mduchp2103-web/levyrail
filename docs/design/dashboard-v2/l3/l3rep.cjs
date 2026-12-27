const { chromium } = require('playwright');
const port=process.argv[2]||'5197', N=+process.argv[3]||10, cpu=+(process.argv[4]||4), path=process.argv[5]||'/overview';
(async()=>{const b=await chromium.launch();let stuck=0;
for(let r=0;r<N;r++){const ctx=await b.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
await ctx.addInitScript(()=>{sessionStorage.setItem('lr-splash','1');window.__log=[];const of=window.fetch;});const p=await ctx.newPage();
const c=await ctx.newCDPSession(p);if(cpu>1){await c.send('Network.enable');await c.send('Network.emulateNetworkConditions',{offline:false,latency:562.5,downloadThroughput:184320,uploadThroughput:84375});await c.send('Emulation.setCPUThrottlingRate',{rate:cpu});}
const errs=[];p.on('console',m=>{if(m.type()==='error'||m.type()==='warning')errs.push(m.text().slice(0,150))});p.on('pageerror',e=>errs.push('PAGEERR '+e.message.slice(0,150)));
await p.goto('http://localhost:'+port+path,{waitUntil:'commit'});await p.waitForTimeout(20000);
const s=await p.evaluate(()=>{const m=document.querySelector('main');return m?{busy:[...m.querySelectorAll('[aria-busy="true"]')].map(e=>(e.getAttribute('aria-label')||e.className)+':'+e.textContent.slice(0,40)),a:m.querySelectorAll('a[href^="/actions/"]').length,len:m.innerText.length}:null});
const bad=!s||s.busy.length>0||s.a===0; if(bad)stuck++;
console.log(r,bad?'STUCK':'ok',JSON.stringify(s),errs.slice(0,3).join(' || '));await ctx.close();}
console.log('stuck',stuck,'of',N);await b.close();})();
