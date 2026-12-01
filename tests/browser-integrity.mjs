import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const profile = await mkdtemp('/tmp/thor-integrity-browser-');
const mainKey = 'thor-app-v1';
const phaseKey = 'thor-phase1-v1';
const baseline = 'bbeb72d5f5fbb15ffb451922d93750f8d1db4b61';
const routes = new Map();
for (const file of ['index.html', 'phase1.html', 'thor-storage.js', 'thor-local.js', 'thor-config.js', 'thor-cloud.js', 'thor-sync-storage.js', 'thor-offline.js', 'thor-sw.js', "thor-coaching-data.js", "thor-coach.js", "coaching/coaching-exchange-v1.schema.json", "coaching/prescription-proposal-v1.schema.json"]) {
  routes.set('/' + file, await readFile(new URL('../' + file, import.meta.url)));
}
routes.set('/', routes.get('/index.html'));
for (const file of ['index.html', 'phase1.html']) {
  routes.set('/rollback/' + file, execFileSync('git', ['show', baseline + ':' + file],
    { cwd: new URL('..', import.meta.url) }));
}
routes.set('/fixture', Buffer.from('<!doctype html><title>Synthetic fixture</title>'));
function serve(req, res) {
  const path = new URL(req.url, 'http://localhost').pathname;
  const data = routes.get(path);
  res.writeHead(data ? 200 : 404, { 'Content-Type': path.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(data);
}
const server = createServer(serve);
const fixtureServer = createServer(serve);
await Promise.all([server, fixtureServer].map(instance =>
  new Promise(resolve => instance.listen(0, '127.0.0.1', resolve))));
const origin = 'http://127.0.0.1:' + server.address().port;
const otherOrigin = 'http://localhost:' + server.address().port;
const q = JSON.stringify;
let failures=0;
async function check(name, action) {
  try { console.log('PASS', name, JSON.stringify(await action() ?? {})); }
  catch(e) { failures++; console.log('FAIL', name, e.message); }
}
async function start() {
  const child = spawn(process.env.THOR_CHROMIUM || 'chromium', ['--headless','--no-sandbox','--disable-gpu',
    '--disable-background-networking','--no-first-run','--no-default-browser-check',
    '--no-proxy-server',
    '--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],
    { env:{...process.env,XDG_CONFIG_HOME:profile,XDG_CACHE_HOME:profile},stdio:'ignore' });
  for(let i=0; i<100; i++){
    const port=(await readFile(profile+'/DevToolsActivePort','utf8').catch(()=> '')).split('\n')[0];
    const base='http://127.0.0.1:'+port;
    if(port && await fetch(base+'/json/version').then(r=>r.ok).catch(()=>false)) return {child,base};
    await sleep(100);
  }
  child.kill();
  throw Error('browser failed to start');
}
async function tab(base) {
  const {webSocketDebuggerUrl}=await fetch(base+'/json/new?about:blank',{method:'PUT'}).then(r=>r.json());
  const socket=new WebSocket(webSocketDebuggerUrl);
  await new Promise((res,rej)=>{socket.addEventListener('open',res,{once:true});socket.addEventListener('error',rej,{once:true});});
  const requests=new Map();
  let id=0, dialogs=[];
  socket.addEventListener('message', e=>{
    const msg=JSON.parse(e.data);
    if(msg.method==='Page.javascriptDialogOpening'){
      dialogs.push(msg.params.message);
      send('Page.handleJavaScriptDialog',{accept:!msg.params.message.startsWith('Workout saved'),promptText:''}).catch(()=>{});
    }
    if(!requests.has(msg.id))return;
    const [res,rej]=requests.get(msg.id);requests.delete(msg.id);
    msg.error?rej(Error(msg.error.message)):res(msg.result);
  });
  function send(method,params={}){const n=++id;return new Promise((res,rej)=>{requests.set(n,[res,rej]);socket.send(JSON.stringify({id:n,method,params}));});}
  async function evalJS(expression){
    const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
    if(result.exceptionDetails)throw Error(result.result.description);
    return result.result.value;
  }
  async function poll(expression){
    for(let i=0;i<100;i++){
      const result=await evalJS(expression).catch(()=>false);
      if(result)return result;
      await sleep(50);
    }
    throw Error('Condition timed out: '+expression.slice(0,140));
  }
  async function open(path, host=origin){
    const url=host+path;
    await send('Page.navigate',{url});
    await poll('location.href==='+JSON.stringify(url)+' && !!document.querySelector("#nav button")');
  }
  await send('Page.enable');
  await send('Network.enable');
  await send('Network.setBlockedURLs',{urls:['https://*','http://*.supabase.co/*']});
  return {send,evalJS,poll,open,dialogs,close:()=>socket.close(), closePage:()=>send('Page.close')};
}
const go = (t, name) => t.evalJS(`document.querySelector(${q('#nav button[onclick*="' + name + '"]')}).click()`);
const text = (t, selector) => t.evalJS(`document.querySelector(${q(selector)}).textContent`);
const click = (t, selector) => t.evalJS(`document.querySelector(${q(selector)}).click()`);
const banner = '#storage-alert';
const saved = t => t.poll(`document.querySelector('${banner}').textContent.startsWith('Saved on this device') &&
  document.querySelector('#export-draft').hidden`);
const snapshot = (t, scope = phaseKey) => t.evalJS(`ThorStorage.open(${q(scope)}).then(store=>store.snapshot())`);
const pick = (snapshot, date) => snapshot.records.sessions.find(session => session.date === date);
const setValues = (t, index = 0) => t.evalJS(`[...document.querySelectorAll('.item .set')[${index}].querySelectorAll('input')].map(x=>x.type==='checkbox'?x.checked:x.value)`);
const field = (t, index, column, value) => t.evalJS(`(() => {
  const input = document.querySelectorAll('.item .set')[${index}].querySelectorAll('input')[${column}];
  if (input.disabled) throw Error('Workout input is disabled');
  if (input.type === 'checkbox') input.checked = ${q(value)};
  else input.value = ${q(String(value))};
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
async function set(t, index, weight, reps, rir) {
  await field(t, index, 0, weight);
  await field(t, index, 1, reps);
  await field(t, index, 2, rir);
  await field(t, index, 3, true);
  await saved(t);
}
async function workoutDate(t, date) {
  await t.evalJS(`(() => {
    const field = document.querySelector('[aria-label="Workout date"]');
    field.value = ${q(date)};
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}
async function reopen(t, id) {
  await go(t, 'workouts');
  await click(t, `button[onclick*="${id}"]`);
}
async function captureDownloads(t) {
  await t.evalJS('window.filesCaptured=[];download=(data,name,type)=>window.filesCaptured.push({data,name,type});');
}
async function importFile(t, backup) {
  await go(t, 'settings');
  await t.evalJS(`(() => {
    const input = document.querySelector('input[type=file]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([${q(JSON.stringify(backup))}], 'synthetic.json', { type: 'application/json' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change',{ bubbles: true }));
  })()`);
}
async function submit(t, handler, values) {
  await t.evalJS(`(() => {
    const form = document.querySelector(${q('form[onsubmit="' + handler + '(event)"]')});
    for (const [name, value] of Object.entries(${q(values)})) form.elements[name].value = value;
    if (!form.checkValidity()) throw Error('Invalid form values: ' + [...form.querySelectorAll(':invalid')].map(x=>x.name).join(','));
    form.requestSubmit();
  })()`);
}

let browser;
try {
  browser = await start();
  const main = await tab(browser.base), phase = await tab(browser.base);
  for (const [page, route, key, weight] of [[main, '/', mainKey, 70], [phase, '/phase1.html', phaseKey, 80]]) {
    await check(route + ' autosave, finish, refresh and reopen with stable IDs', async () => {
      await page.open(route);
      await go(page, 'workouts');
      await workoutDate(page, '2026-11-23');
      await set(page, 0, weight, 8, 2);
      const initial = pick(await snapshot(page, key), '2026-11-23');
      assert.equal(initial.status, 'in-progress');
      await click(page, 'button[onclick="ThorLocal.finish()"]');
      await saved(page);
      const finished = pick(await snapshot(page, key), '2026-11-23');
      assert.equal(finished.status, 'complete');
      assert.equal(finished.id, initial.id);
      assert.equal(finished.rows[0].id, initial.rows[0].id);
      await page.open(route);
      await reopen(page, initial.id);
      assert.deepEqual(await setValues(page), [String(weight), '8', '2', true]);
      return { weight, distinctSessionAndSetIds: initial.id !== initial.rows[0].id };
    });
  }

  await check('Profile and browser-origin isolation', async () => {
    assert.equal(pick(await snapshot(main, mainKey), '2026-11-23').rows[0].w, 70);
    assert.equal(pick(await snapshot(main, phaseKey), '2026-11-23').rows[0].w, 80);
    const fresh = await tab(browser.base);
    await fresh.open('/phase1.html', otherOrigin);
    assert.equal((await snapshot(fresh)).records.sessions.length, 0);
    fresh.close();
  });

  await check('Phase 1 JSON and CSV backup, cross-origin restore and idempotent import', async () => {
    await go(phase, 'settings');
    await captureDownloads(phase);
    await click(phase, 'button[onclick="ThorLocal.backup()"]');
    await click(phase, 'button[onclick="csv()"]');
    await phase.poll('window.filesCaptured.length===2');
    const files = await phase.evalJS('window.filesCaptured');
    const json = JSON.parse(files.find(file => file.type === 'application/json').data);
    const csv = files.find(file => file.type === 'text/csv').data;
    assert.equal(json.schemaVersion, 1);
    assert.match(csv, /"weight_lb","reps","rir","session_id","set_id"/);
    assert.match(csv, /"80","8","2"/);
    const other = await tab(browser.base);
    await other.open('/phase1.html', otherOrigin);
    await importFile(other, json);
    await other.poll(`document.querySelector('${banner}').textContent.startsWith('Backup restored')`);
    assert.deepEqual(await snapshot(other), json);
    await importFile(other, json);
    await other.poll(`document.querySelector('${banner}').textContent.startsWith('Backup restored')`);
    assert.deepEqual(await snapshot(other), json);
    const id = json.records.sessions[0].id;
    await reopen(other, id);
    assert.deepEqual(await setValues(other), ['80', '8', '2', true]);

    const conflict = structuredClone(json);
    conflict.records.sessions[0].rows[0].w = 200;
    conflict.records.entries.push({ id: 'should-not-import', collection: 'meals',
      data: { date: '2026-11-23', cal: 1, p: 1, c: 1, f: 1 }, createdAt: '2026-11-23' });
    await importFile(other, conflict);
    await other.poll(`document.querySelector('${banner}').textContent.includes('different saved data')`);
    assert.deepEqual(await snapshot(other), json);
    other.close();
  });

  await check('Phase 1 coaching report and existing nutrition, cardio, measurement, check-in and settings forms', async () => {
    for (const t of [main, phase]) {
      await go(t, 'nutrition');
      await submit(t, 'meal', { name: 'Synthetic meal', cal: 700, p: 40, c: 55, f: 20 });
      await saved(t);
      assert.match(await text(t, '#root'), /Synthetic meal/);
      await go(t, 'cardio');
      await submit(t, 'walk', { minutes: 21 });
      await saved(t);
      await go(t, 'measure');
      await submit(t, 'bodylog', { weight: 180, waist: 33, ...(t === main ? { neck: 14 } : {}) });
      await saved(t);
      await go(t, 'checkin');
      await submit(t, 'saveCheckin', { weight: 180, waist: 33, notes: 'Synthetic review' });
      await saved(t);
      await go(t, 'settings');
      await submit(t, 'targets', { cal: 2399 });
      await saved(t);
      const { entries, preferences } = (await snapshot(t, t === main ? mainKey : phaseKey)).records;
      assert.deepEqual(entries.map(item => item.collection).sort(), ['checkins', 'meals', 'measurements', 'walks']);
      assert.equal(preferences.find(item => item.id === 'cal').value, 2399);
    }
    await go(phase, 'checkin');
    const report = await phase.evalJS(`(async () => {
      let result;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {writeText: async text => {result=text}} });
      document.querySelector('button[onclick="copyCoachingReport()"]').click();
      return result;
    })()`);
    assert.match(report, /Synthetic review/);
    assert.match(report, /"weight":80/);
  });

  await check('Browser process restart preserves both histories and nutrition', async () => {
    main.close();
    phase.close();
    const exited = new Promise(resolve => browser.child.once('exit', resolve));
    browser.child.kill('SIGTERM');
    await exited;
    browser = await start();
    const page = await tab(browser.base);
    await page.open('/phase1.html');
    assert.equal(pick(await snapshot(page, mainKey), '2026-11-23').rows[0].w, 70);
    assert.equal(pick(await snapshot(page), '2026-11-23').rows[0].w, 80);
    for (const key of [mainKey, phaseKey]) {
      assert.ok((await snapshot(page, key)).records.entries.some(item => item.data.name === 'Synthetic meal'));
    }
    page.close();
  });

  await check('Two stale tabs save different dates and concurrent meals without replacing history', async () => {
    const a = await tab(browser.base), b = await tab(browser.base);
    await a.open('/phase1.html'); await b.open('/phase1.html');
    await go(a, 'workouts'); await go(b, 'workouts');
    await workoutDate(a, '2026-11-24'); await workoutDate(b, '2026-11-25');
    await Promise.all([set(a, 0, 90, 7, 2), set(b, 0, 100, 6, 1)]);
    const dates = (await snapshot(a)).records.sessions.map(session => session.date).sort();
    assert.deepEqual(dates, ['2026-11-23', '2026-11-24', '2026-11-25']);
    await go(a, 'nutrition'); await go(b, 'nutrition');
    await Promise.all([
      submit(a, 'meal', { name: 'Tab A', cal: 400, p: 20, c: 40, f: 10 }),
      submit(b, 'meal', { name: 'Tab B', cal: 500, p: 25, c: 50, f: 11 })
    ]);
    await Promise.all([saved(a), saved(b)]);
    const meals = (await snapshot(a)).records.entries.filter(record => record.collection === 'meals');
    assert.ok(meals.some(record => record.data.name === 'Tab A'));
    assert.ok(meals.some(record => record.data.name === 'Tab B'));
    a.close(); b.close();
    return { dates };
  });

  await check('Concurrent same-session merges and a stale same-field edit reports conflict', async () => {
    const a = await tab(browser.base), b = await tab(browser.base);
    await a.open('/phase1.html'); await b.open('/phase1.html');
    await go(a, 'workouts'); await go(b, 'workouts');
    await workoutDate(a, '2026-11-26'); await workoutDate(b, '2026-11-26');
    await Promise.all([set(a, 0, 91, 8, 2), set(b, 1, 96, 7, 3)]);
    let session = pick(await snapshot(a), '2026-11-26');
    assert.deepEqual(session.rows.map(row => row.w).sort(), [91, 96]);
    assert.equal(new Set(session.rows.map(row => row.id)).size, 2);
    await reopen(a, session.id); await reopen(b, session.id);
    await Promise.all([field(a, 0, 0, 92), field(b, 0, 2, 1)]);
    await Promise.all([saved(a), saved(b)]);
    assert.equal(pick(await snapshot(a), '2026-11-26').rows.find(row => row.set === 1).rir, 1);
    await field(b, 0, 0, 97);
    await b.poll(`document.querySelector('${banner}').textContent.includes('Another tab changed this set field')`);
    session = pick(await snapshot(a), '2026-11-26');
    assert.equal(session.rows.find(row => row.set === 1).w, 92);
    assert.equal(await b.evalJS('document.querySelector("#retry-local").hidden'), true);
    await captureDownloads(b);
    await click(b, '#export-draft');
    assert.equal(await b.evalJS('JSON.parse(window.filesCaptured[0].data).edits[0].patch.value'), 97);
    await click(b, '#reload-local');
    await b.poll(`document.querySelector('${banner}').textContent.startsWith('Loaded saved records')`);
    assert.equal((await setValues(b))[0], '92');
    // Clear this test's conflict explicitly before subsequent scenarios reuse the profile.
    await click(b, '#review-local');
    await click(b, 'button[onclick*="ThorLocal.dismissConflict"]');
    await b.poll(`document.querySelector('${banner}').textContent.startsWith('Held edit dismissed')`);
    a.close(); b.close();
  });

  await check('RIR-only draft reopens and clearing fields removes stale set projection', async () => {
    const t = await tab(browser.base);
    await t.open('/phase1.html'); await go(t, 'workouts'); await workoutDate(t, '2026-11-27');
    await field(t, 0, 2, 2); await saved(t);
    let session = pick(await snapshot(t), '2026-11-27');
    const id = session.rows[0].id;
    await t.open('/phase1.html'); await reopen(t, session.id);
    assert.deepEqual(await setValues(t), ['', '', '2', false]);
    await set(t, 0, 72.5, 8, 2);
    await field(t, 0, 0, ''); await field(t, 0, 1, ''); await field(t, 0, 2, '');
    await saved(t);
    session = pick(await snapshot(t), '2026-11-27');
    assert.deepEqual([session.rows[0].id, session.rows[0].w, session.rows[0].r, session.rows[0].rir, session.rows[0].done],
      [id, null, null, null, false]);
    assert.deepEqual(await setValues(t), ['', '', '', false]);
    assert.equal(await t.evalJS('db.workouts.some(x=>x.date==="2026-11-27")'), false);
    t.close();
  });

  await check('Interrupted IndexedDB transaction and quota-like write error are atomic and retryable', async () => {
    const t = await tab(browser.base);
    await t.open('/phase1.html'); await go(t, 'workouts'); await workoutDate(t, '2026-11-28');
    await t.evalJS(`window.originalPut=IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put=function(record) {
        const result=originalPut.call(this, record);
        if(this.name==='sessions') this.transaction.abort();
        return result;
      };`);
    await field(t, 0, 0, 105);
    await t.poll(`document.querySelector('${banner}').textContent.includes('not saved')`);
    assert.equal(pick(await snapshot(t), '2026-11-28'), undefined);
    await t.evalJS(`IDBObjectStore.prototype.put=function(record) {
      if(this.name==='sessions') throw new DOMException('Synthetic quota failure','QuotaExceededError');
      return originalPut.call(this, record);
    };`);
    await click(t, '#retry-local');
    await t.poll(`document.querySelector('${banner}').textContent.includes('Synthetic quota failure')`);
    assert.equal(pick(await snapshot(t), '2026-11-28'), undefined);
    await t.evalJS('IDBObjectStore.prototype.put=originalPut');
    await click(t, '#retry-local'); await saved(t);
    assert.equal(pick(await snapshot(t), '2026-11-28').rows[0].w, 105);
    t.close();
  });

  await check('Mobile Chromium at 320 and 390 CSS px retains fractional logging on both routes', async () => {
    const t = await tab(browser.base);
    const measured = [];
    for (const [route, scope] of [['/', mainKey], ['/phase1.html', phaseKey]]) {
      for (const width of [320, 390]) {
        await t.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 2, mobile: true });
        await t.send('Emulation.setTouchEmulationEnabled', { enabled: true });
        await t.open(route); await go(t, 'workouts'); await workoutDate(t, '2026-11-22');
        await set(t, 0, 75.5, 8, 2);
        assert.equal(pick(await snapshot(t, scope), '2026-11-22').rows[0].w, 75.5);
        measured.push({ route, requested: width, viewport: await t.evalJS('innerWidth') });
      }
    }
    t.close();
    return measured;
  });

  await check('Historical workout retains original prescription, fifth row, ID and phase after plan change', async () => {
    const t = await tab(browser.base);
    await t.open('/');
    async function setStart(offset) {
      await go(t, 'settings');
      const start = await t.evalJS(`(() => {const today=new Date();today.setDate(today.getDate()-${offset});return today.toISOString().slice(0,10)})()`);
      await submit(t, 'targets', { start });
      await saved(t);
    }
    await setStart(126);
    await go(t, 'workouts'); await workoutDate(t, '2026-11-21');
    assert.equal(await t.evalJS('document.querySelector(".item").querySelectorAll(".set").length'), 5);
    await set(t, 4, 77, 8, 2);
    const before = pick(await snapshot(t, mainKey), '2026-11-21');
    assert.equal(before.phase, 'Build');
    await setStart(0);
    await reopen(t, before.id);
    assert.deepEqual(await setValues(t, 4), ['77', '8', '2', true]);
    await set(t, 0, 76, 8, 2);
    const after = pick(await snapshot(t, mainKey), '2026-11-21');
    assert.deepEqual(after.plan, before.plan);
    assert.equal(after.phase, 'Build');
    assert.equal(after.rows.find(row => row.set === 5).id, before.rows[0].id);
    t.close();
  });

  const fixturePage = await tab(browser.base);
  const fixtureOrigin = 'http://127.0.0.1:' + fixtureServer.address().port;
  const fixtures = new Map();
  for (const [scope, name, weight] of [[mainKey, 'Chest + Back', 110], [phaseKey, 'Chest + Back A', 120]]) {
    const workout = {
      id: '2026-11-20-0', date: '2026-11-20', day: 0, name, phase: 'Legacy phase',
      sets: [{ exercise: 'Barbell bench press', set: 1, weight, reps: 8, rir: 2, done: true }],
      status: 'complete'
    };
    const duplicate = structuredClone(workout);
    duplicate.sets[0].weight++;
    fixtures.set(scope, JSON.stringify({
      start: '2026-10-24', selected: 0,
      targets: { cal: 2200, p: 160, c: 220, f: 55 },
      baseline: { weight: 200, waist: 40, neck: 15 },
      workouts: [workout, duplicate],
      meals: [{ date: '2026-11-20', name: 'Legacy meal', cal: 400, p: 30, c: 30, f: 10 }],
      walks: [{ date: '2026-11-20', minutes: '25' }],
      measurements: [{ date: '2026-11-20', weight: '188', waist: '33' }],
      checkins: [{ date: '2026-11-20', weight: '188', waist: '33' }],
      drafts: { '2026-11-20-0': { '0_0': { w: String(weight), r: '8', rir: '2', done: true } },
        '2026-11-19-0': { '0_0': { rir: '3' }, '25_3': { w: '55' } } }
    }, null, 2));
  }
  await fixturePage.send('Page.navigate', { url: fixtureOrigin + '/fixture' });
  await fixturePage.poll('document.title === "Synthetic fixture"');
  for (const [scope, raw] of fixtures) await fixturePage.evalJS(`localStorage.setItem(${q(scope)},${q(raw)})`);

  for (const [route, scope, weight] of [['/', mainKey, 110], ['/phase1.html', phaseKey, 120]]) {
    await check(route + ' migration preview, backup gate, duplicate history, rollback and re-open', async () => {
      await fixturePage.open(route, fixtureOrigin);
      await go(fixturePage, 'settings');
      assert.match(await text(fixturePage, '#root'), /2 workouts · 1 meals · 1 additional recovered drafts · 1 repeated/);
      const migrationButton = 'button[onclick="ThorLocal.migrate()"]';
      assert.equal(await fixturePage.evalJS(`document.querySelector(${q(migrationButton)}).disabled`), true);
      assert.equal((await snapshot(fixturePage, scope)).records.sessions.length, 0);
      await captureDownloads(fixturePage);
      await click(fixturePage, 'button[onclick="ThorLocal.downloadLegacy()"]');
      assert.equal(await fixturePage.evalJS('window.filesCaptured[0].data'), fixtures.get(scope));
      if (scope === mainKey) {
        await fixturePage.evalJS(`window.migrationPut=IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put=function(record) {
            const result=migrationPut.call(this,record);
            if(this.name==='entries') this.transaction.abort();
            return result;
          };`);
        await click(fixturePage, migrationButton);
        await fixturePage.poll(`document.querySelector('${banner}').textContent.startsWith('Migration could not complete')`);
        assert.ok(Object.values((await snapshot(fixturePage, scope)).records).every(store => store.length === 0));
        assert.equal(await fixturePage.evalJS(`localStorage.getItem(${q(scope)})`), fixtures.get(scope));
        await fixturePage.evalJS('IDBObjectStore.prototype.put=migrationPut');
      }
      await click(fixturePage, migrationButton);
      await fixturePage.poll(`document.querySelector('${banner}').textContent.startsWith('Legacy history migrated')`);
      const migrated = await snapshot(fixturePage, scope);
      assert.equal(migrated.records.sessions.length, 3);
      assert.equal(migrated.records.entries.length, 4);
      assert.deepEqual(migrated.records.sessions.filter(record => record.date === '2026-11-20')
        .map(record => record.rows[0].w).sort(), [weight, weight + 1]);
      assert.equal(pick(migrated, '2026-11-19').rows.length, 2);
      assert.equal(migrated.records.archives[0].raw, fixtures.get(scope));
      const historical = migrated.records.sessions.filter(record => record.date === '2026-11-20');
      for (const record of historical) {
        await reopen(fixturePage, record.id);
        assert.equal((await setValues(fixturePage))[0], String(record.rows[0].w));
      }
      await workoutDate(fixturePage, '2026-11-18');
      await set(fixturePage, 0, 140, 7, 3);
      const beforeRollback = await snapshot(fixturePage, scope);
      // The baseline revision can still see the exact original store after rollback.
      await fixturePage.open('/rollback/' + (route === '/' ? 'index.html' : 'phase1.html'), fixtureOrigin);
      assert.equal(await fixturePage.evalJS(`localStorage.getItem(${q(scope)})`), fixtures.get(scope));
      assert.deepEqual(await fixturePage.evalJS('db.workouts.map(record=>record.sets[0].weight)'), [weight, weight + 1]);
      await fixturePage.open(route, fixtureOrigin);
      assert.deepEqual(await snapshot(fixturePage, scope), beforeRollback);
      await importFile(fixturePage, JSON.parse(fixtures.get(scope)));
      await fixturePage.poll(`document.querySelector('${banner}').textContent.startsWith('Backup restored')`);
      assert.deepEqual(await snapshot(fixturePage, scope), beforeRollback);
    });
  }

  await check('Corrupt legacy JSON pauses logging, then verified backup recovery archives it and resumes logging', async () => {
    const t = await tab(browser.base);
    await t.open('/phase1.html', otherOrigin);
    const olderBackup = await snapshot(t);
    const raw = '{"workouts":';
    await t.evalJS(`localStorage.setItem(${q(phaseKey)},${q(raw)})`);
    await t.open('/phase1.html', otherOrigin);
    assert.match(await text(t, banner), /Legacy JSON cannot be read/);
    await go(t, 'settings');
    await captureDownloads(t);
    await click(t, 'button[onclick="ThorLocal.downloadLegacy()"]');
    assert.equal(await t.evalJS('window.filesCaptured[0].data'), raw);
    await go(t, 'workouts');
    assert.equal(await t.evalJS('document.querySelector(".set input").disabled'), true);
    assert.equal(await t.evalJS(`localStorage.getItem(${q(phaseKey)})`), raw);
    await importFile(t, olderBackup);
    await t.poll(`document.querySelector('${banner}').textContent.startsWith('Backup restored')`);
    await t.open('/phase1.html', otherOrigin);
    assert.equal(await text(t, banner), 'Local storage ready.');
    assert.equal((await snapshot(t)).records.archives[0].raw, raw);
    assert.equal(await t.evalJS(`localStorage.getItem(${q(phaseKey)})`), raw);
    t.close();
  });

  await check('Launch-format workouts import completed sets without explicit set numbers or status', async () => {
    const t = await tab(browser.base);
    await t.open('/', fixtureOrigin);
    const original = {
      workouts: [{ date: '2026-11-15', name: 'Chest + Back', sets: [
        { exercise: 'Barbell bench press', weight: 60, reps: 9, rir: 2 },
        { exercise: 'Barbell bench press', weight: 65, reps: 8, rir: 1 }
      ] }],
      meals: [], measurements: []
    };
    await importFile(t, original);
    await t.poll(`document.querySelector('${banner}').textContent.startsWith('Backup restored')`);
    const session = pick(await snapshot(t, mainKey), '2026-11-15');
    assert.equal(session.status, 'complete');
    assert.deepEqual(session.rows.map(row => [row.set, row.done]), [[1, true], [2, true]]);
    t.close();
  });
  fixturePage.close();
} finally {
  browser?.child.kill();
  server.close();
  fixtureServer.close();
}
process.exitCode = failures ? 1 : 0;
