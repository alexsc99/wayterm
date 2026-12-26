import { execFileSync } from 'node:child_process'; import path from 'node:path';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function connect(port, pick) { let t; for (let i = 0; i < 80 && !t; i++) { try { t = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(pick); } catch {} if (!t) await sleep(500); }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; }); let id = 0; const w = new Map(); ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.id) { w.get(m.id)?.(m); w.delete(m.id); } };
  const send = (method, params = {}) => new Promise((r) => { w.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  return { send, run: async (e) => { const r = (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result; if (r?.exceptionDetails) console.log('!!', e.slice(0, 90), r.exceptionDetails.exception?.description?.slice(0, 160)); return r?.result?.value; } }; }
const page = await connect(9333, (x) => x.type === 'page'); const main = await connect(9334, () => true); const run = page.run;
const W = `process.mainModule.require('electron').BrowserWindow.getAllWindows()[0]`;
const state = () => main.run(`(()=>{const w=${W};return JSON.stringify({deckkraft:w.getOpacity(),bg:w.getBackgroundColor(),max:w.isMaximized(),maximierbar:w.isMaximizable(),groesse:w.isResizable(),grenzen:w.getBounds(),fokus:w.isFocused()})})()`);
const shot = async (n) => { await main.run(`${W}.focus()`); await sleep(900); execFileSync('pwsh', ['-NoProfile', '-File', 'ci/shot.ps1', path.resolve('..', 'out', `${n}.png`)]); console.log(n, await state(), await run(`getComputedStyle(document.documentElement).getPropertyValue('--surface-alpha')`)); };
const click = (sel, text) => run(`[...document.querySelectorAll('${sel}')].find(b=>(b.innerText.trim()||b.getAttribute('aria-label')||'').startsWith('${text}')).click()`);
const slider = (v) => run(`(()=>{const s=document.querySelector('[role=dialog] input[type=range]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(s,'${v}');s.dispatchEvent(new Event('input',{bubbles:true}))})()`);
const dialog = async () => { await click('header button', 'Erscheinungsbild'); await sleep(400); }; const done = async () => { await click('[role=dialog] button', 'Fertig'); await sleep(300); };
await sleep(1500); console.log('Windows', await run('electronAPI.systemVersion'), await main.run(`JSON.stringify(process.mainModule.require('electron').app.getGPUFeatureStatus())`));
await run(`[...document.querySelectorAll('aside button')].find(b=>b.innerText.includes('Terminal')).click()`); await sleep(400);
await run(`[...document.querySelectorAll('button')].find(b=>/Lokales Terminal/.test(b.innerText)).click()`); await sleep(3500);
await shot('1-standard');
await dialog(); await slider(60); await sleep(400); await shot('2-dialog-milchglas'); await done(); await shot('3-milchglas');
await main.run(`${W}.maximize()`); await sleep(600); await shot('4-milchglas-maximiert'); await main.run(`${W}.unmaximize()`); await sleep(600); await shot('5-milchglas-wieder-klein');
await run(`document.querySelector('header button').click()`); await sleep(400);
await dialog(); await click('[role=dialog] button', 'Nachtblau'); await done(); await shot('6-nachtblau-eingeklappt');
await dialog(); await run(`document.querySelector('[role=dialog] input[type=checkbox]').click()`); await sleep(300); await shot('7-dialog-fenster-durchsichtig'); await done();
await dialog(); await click('[role=dialog] button', 'Auf Standard'); await sleep(300); await done(); await shot('8-wieder-standard');
process.exit(0);
