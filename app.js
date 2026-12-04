/* SB Stock Count — offline counting for NetSuite Physical Inventory Worksheets */
{
const VERSION = '1.1.3';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const LS = 'sbc_state', LS_SHEET = 'sbc_sheet';

/* ---------- state ---------- */
let S = {items:null, order:[], meta:null, aliases:{}, log:[], name:'', zone:'', zones:[], blind:false, beep:true, dev:'', seq:0,
  sync:{url:'', key:'', count:''}, remote:{}, pullAt:null, aliasPend:{}, itemsPend:0, itemsRemoteAt:null};
try { Object.assign(S, JSON.parse(localStorage.getItem(LS) || '{}')); } catch (e) {}
if (!S.dev) S.dev = Math.random().toString(36).slice(2, 8);
const save = () => { try { localStorage.setItem(LS, JSON.stringify(S)); } catch (e) { toast('Storage full or blocked!'); } };
save();
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

let ciMap = {};
const buildCi = () => { ciMap = {}; for (const k of S.order) ciMap[k.toUpperCase()] = k; };
buildCi();

/* ---------- helpers ---------- */
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 1800); }

function ask(html, {ok = 'OK', cancel = 'Cancel', onOpen} = {}) {
  return new Promise(res => {
    const d = $('#dlg');
    $('#dlgBody').innerHTML = html;
    $('#dlgOk').textContent = ok; $('#dlgOk').classList.toggle('hide', !ok);
    $('#dlgCancel').textContent = cancel;
    d.onclose = () => res(d.returnValue === 'ok' ? d : null);
    d.returnValue = '';
    d.showModal();
    const f = d.querySelector('input'); if (f) { f.focus(); f.select && f.select(); }
    if (onOpen) onOpen(d);
  });
}

let actx;
function beep(good) {
  if (!S.beep) return;
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const o = actx.createOscillator(), g = actx.createGain();
    o.frequency.value = good ? 1400 : 300; o.type = good ? 'sine' : 'square';
    g.gain.value = 0.15; o.connect(g); g.connect(actx.destination);
    o.start(); o.stop(actx.currentTime + (good ? 0.08 : 0.3));
  } catch (e) {}
  if (navigator.vibrate) navigator.vibrate(good ? 40 : [80, 60, 80]);
}

const resolveWith = (aliases, code) => {
  if (!code) return null;
  if (S.items && S.items[code]) return code;
  if (aliases[code]) return aliases[code];
  const up = code.toUpperCase();
  if (ciMap[up]) return ciMap[up];
  if (aliases[up]) return aliases[up];
  return S.items ? null : code; // no worksheet: trust the code
};
const resolve = code => resolveWith(S.aliases, code);
const desc = sku => (S.items && S.items[sku] ? S.items[sku].d : '');
const onHand = sku => (S.items && S.items[sku] ? S.items[sku].oh : null);
const fmt = n => (Math.round(n * 1000) / 1000).toLocaleString('da-DK');
const keyOf = e => e.sku || ('?' + e.code);

function totalsOf(log) { const m = {}; for (const e of log) { if (e.del) continue; const k = keyOf(e); m[k] = (m[k] || 0) + e.q; } return m; }
const liveLog = () => S.log.filter(e => !e.del);

/* ---------- worksheet parsing ---------- */
async function readXlsx(buf) {
  const zip = await JSZip.loadAsync(buf);
  const P = new DOMParser();
  const xml = async p => (zip.file(p) ? P.parseFromString(await zip.file(p).async('string'), 'application/xml') : null);
  // first sheet path
  let sheetPath = 'xl/worksheets/sheet1.xml';
  try {
    const wb = await xml('xl/workbook.xml'), rels = await xml('xl/_rels/workbook.xml.rels');
    const rid = wb.getElementsByTagName('sheet')[0].getAttribute('r:id');
    for (const r of rels.getElementsByTagName('Relationship')) if (r.getAttribute('Id') === rid) {
      const t = r.getAttribute('Target'); sheetPath = t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, '');
    }
  } catch (e) {}
  if (!zip.file(sheetPath)) throw new Error('No worksheet found in file');
  const ss = [];
  const sx = await xml('xl/sharedStrings.xml');
  if (sx) for (const si of sx.getElementsByTagName('si')) ss.push([...si.getElementsByTagName('t')].map(t => t.textContent).join(''));
  const doc = await xml(sheetPath);
  const rows = [];
  for (const row of doc.getElementsByTagName('row')) {
    const r = +row.getAttribute('r'), cells = {};
    for (const c of row.getElementsByTagName('c')) {
      const ref = c.getAttribute('r'), col = ref.replace(/\d+/g, ''), t = c.getAttribute('t');
      const v = c.getElementsByTagName('v')[0];
      let val = null;
      if (t === 'inlineStr') val = [...c.getElementsByTagName('t')].map(x => x.textContent).join('');
      else if (t === 's') val = v ? ss[+v.textContent] : null;
      else if (t === 'str' || t === 'b') val = v ? v.textContent : null;
      else if (v) val = Number(v.textContent);
      cells[col] = val;
    }
    rows.push({r, cells});
  }
  // header row
  const norm = s => String(s ?? '').trim().toLowerCase();
  let hdr = null, cols = {};
  for (const row of rows) {
    const inv = {}; for (const [c, v] of Object.entries(row.cells)) inv[norm(v)] = c;
    if (inv['item'] && inv['physical count']) { hdr = row.r; cols = {item: inv['item'], desc: inv['description'], oh: inv['on hand'], count: inv['physical count']}; break; }
  }
  if (!hdr) throw new Error('Could not find the "Item … Physical Count" header row');
  const items = {}, order = []; let dup = 0;
  for (const row of rows) {
    if (row.r <= hdr) continue;
    const sku = row.cells[cols.item];
    if (sku == null || sku === '' || /^total/i.test(String(sku))) continue;
    const oh = cols.oh ? row.cells[cols.oh] : 0;
    if (typeof oh !== 'number') continue; // parent/group header rows
    const k = String(sku).trim();
    if (items[k]) { dup++; continue; }
    items[k] = {d: cols.desc ? String(row.cells[cols.desc] ?? '') : '', oh, row: row.r};
    order.push(k);
  }
  const title = rows.filter(r => r.r < hdr).map(r => Object.values(r.cells).filter(Boolean).join(' ')).filter(Boolean);
  return {items, order, meta: {sheetPath, cols, hdr, title: title.join(' · '), count: order.length, dup}};
}

function b64(buf) { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }
function unb64(s) { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }

$('#sheetIn').addEventListener('change', async ev => {
  const f = ev.target.files[0]; if (!f) return;
  try {
    const buf = await f.arrayBuffer();
    const p = await readXlsx(buf);
    S.items = p.items; S.order = p.order; S.meta = {...p.meta, file: f.name, loaded: Date.now()};
    buildCi();
    for (const e of S.log) { const s = resolve(e.code); if (s !== e.sku) { e.sku = s; e.synced = 0; } }
    try { localStorage.setItem(LS_SHEET, b64(buf)); } catch (e) { toast('Could not store worksheet copy'); }
    S.itemsPend = 1; // publish item list to the team count
    save(); renderAll(); syncSoon();
    toast(`Loaded ${p.order.length} items`);
  } catch (e) { ask(`<b>Couldn't read that file</b><p class="mute">${esc(e.message)}</p>`, {ok: '', cancel: 'Close'}); }
  ev.target.value = '';
});

/* ---------- counting ---------- */
let last = null; // last event
function addEvent(code, q, extra = {}) {
  code = String(code).trim(); if (!code) return;
  const sku = resolve(code);
  const e = {id: S.dev + '-' + (++S.seq), c: S.sync.count || '', code, sku, q, who: S.name || '?', zone: S.zone || '', t: Date.now(), ...extra};
  S.log.push(e); save();
  last = e;
  beep(!!sku);
  renderLast(true); renderRecent(); syncSoon();
  return e;
}

function scan(code) {
  const qi = $('#qIn'); let q = Math.max(1, parseFloat(qi.value) || 1);
  addEvent(code, q);
  if (!$('#qLock').checked) qi.value = 1;
}

$('#codeIn').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); const v = e.target.value; e.target.value = ''; if (v.trim()) scan(v); }
});
$('#qMinus').onclick = () => { const i = $('#qIn'); i.value = Math.max(1, (parseFloat(i.value) || 1) - 1); };
$('#qPlus').onclick = () => { const i = $('#qIn'); i.value = (parseFloat(i.value) || 1) + 1; };

/* camera */
let qr = null, camOn = false, lastCode = '', lastSeen = 0;
function onDecode(text) {
  const now = Date.now();
  if (text === lastCode && now - lastSeen < 900) { lastSeen = now; return; } // same box still in view
  lastCode = text; lastSeen = now;
  scan(text);
}
async function startCam() {
  try {
    const F = Html5QrcodeSupportedFormats;
    qr = qr || new Html5Qrcode('reader', {verbose: false, experimentalFeatures: {useBarCodeDetectorIfSupported: true},
      formatsToSupport: [F.CODE_128, F.CODE_39, F.CODE_93, F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.ITF, F.CODABAR, F.QR_CODE, F.DATA_MATRIX]});
    $('#reader').classList.add('on');
    await qr.start({facingMode: 'environment'}, {fps: 12,
      videoConstraints: {facingMode: 'environment', width: {ideal: 1920}, height: {ideal: 1080}},
      qrbox: (w, h) => ({width: Math.floor(w * 0.88), height: Math.max(60, Math.floor(Math.min(h * 0.5, 180)))})}, onDecode, () => {});
    // sharper reads: continuous autofocus, and ~2x zoom so the phone can stay far enough back to focus
    try {
      const caps = qr.getRunningTrackCapabilities() || {}, adv = [];
      if ((caps.focusMode || []).includes('continuous')) adv.push({focusMode: 'continuous'});
      if (caps.zoom && caps.zoom.max > 1) adv.push({zoom: Math.max(caps.zoom.min || 1, Math.min(caps.zoom.max, 2))});
      if (adv.length) await qr.applyVideoConstraints({advanced: adv});
    } catch (e) {}
    camOn = true; $('#camBtn').textContent = 'Stop camera'; $('#camBtn').classList.replace('pri', 'dark');
  } catch (e) {
    $('#reader').classList.remove('on');
    ask(`<b>Camera not available</b><p class="mute">${esc(e && e.message || e)}</p><p class="mute">Allow camera access for this site in the browser settings. The page must be opened over https.</p>`, {ok: '', cancel: 'Close'});
  }
}
async function stopCam() {
  try { if (qr && camOn) await qr.stop(); } catch (e) {}
  camOn = false; $('#reader').classList.remove('on'); $('#camBtn').textContent = 'Start camera'; $('#camBtn').classList.replace('dark', 'pri');
}
$('#camBtn').onclick = () => (camOn ? stopCam() : startCam());
document.addEventListener('visibilitychange', () => { if (document.hidden && camOn) stopCam(); });

/* last-scan card */
function renderLast(flash) {
  const c = $('#lastCard');
  if (!last) { c.classList.add('hide'); return; }
  c.classList.remove('hide');
  const k = keyOf(last), unk = !last.sku;
  c.classList.toggle('unk', unk);
  $('#lSku').textContent = last.sku || last.code;
  $('#lDesc').textContent = unk ? 'Unknown barcode — not in the worksheet' : desc(last.sku) + (last.sku !== last.code ? `  (scanned ${last.code})` : '');
  const tot = totalsOf(S.log)[k] || 0;
  const oh = onHand(last.sku);
  $('#lMeta').textContent = `${last.q > 0 ? '+' : ''}${fmt(last.q)} · zone ${last.zone || '–'}` + (!S.blind && oh != null ? ` · on hand ${fmt(oh)}` : '');
  $('#lTot').textContent = fmt(tot);
  if (SY() && last.sku) {
    const all = new Map(); for (const r of Object.values(S.remote)) all.set(r.id, r); for (const x of S.log) all.set(x.id, x);
    let tt = 0; for (const x of all.values()) if (!x.del && resolve(x.code) === last.sku) tt += x.q;
    $('#lTeam').textContent = `team total ${fmt(tt)}`;
  } else $('#lTeam').textContent = '';
  $('#lLink').classList.toggle('hide', !unk);
  if (flash) { c.classList.remove('flash'); void c.offsetWidth; c.classList.add('flash'); }
}
const adjust = q => { if (last) { const base = last; addEvent(base.code, q, {adj: 1}); } };
$('#lMinus').onclick = () => adjust(-1);
$('#lPlus').onclick = () => adjust(1);
$('#lSet').onclick = async () => {
  if (!last) return;
  const k = keyOf(last), cur = totalsOf(S.log)[k] || 0;
  const d = await ask(`<b>Set total for ${esc(last.sku || last.code)}</b><p class="mute">Counted on this device: ${fmt(cur)}</p><input id="setV" type="number" inputmode="decimal" value="${cur}">`);
  if (!d) return;
  const v = parseFloat($('#setV').value); if (isNaN(v)) return;
  if (v !== cur) addEvent(last.code, v - cur, {adj: 1});
};
$('#lUndo').onclick = () => {
  if (!last) return;
  const e = S.log.find(x => x.id === last.id); if (e) { e.del = 1; e.synced = 0; } // soft delete so it syncs
  save(); const lv = liveLog(); last = lv[lv.length - 1] || null; renderLast(); renderRecent(); syncSoon(); toast('Scan removed');
};
$('#lLink').onclick = () => last && linkCode(last.code);

async function pickSku(title) {
  let picked = null;
  const d = await ask(`<b>${esc(title)}</b><input id="pkIn" placeholder="Search SKU or description" style="margin-top:8px"><ul class="list" id="pkList" style="max-height:45vh;overflow:auto"></ul>`,
    {ok: '', onOpen: () => {
      const draw = () => { $('#pkList').innerHTML = search($('#pkIn').value, 30).map(s => `<li><button type="button" class="grow" style="text-align:left" data-s="${esc(s)}"><span class="mono">${esc(s)}</span><br><span class="mute">${esc(desc(s))}</span></button></li>`).join(''); };
      $('#pkIn').oninput = draw; draw();
      $('#pkList').onclick = e => { const b = e.target.closest('[data-s]'); if (b) { picked = b.dataset.s; $('#dlg').close('ok'); } };
    }});
  return d ? picked : null;
}
async function linkCode(code) {
  if (!S.items) return toast('Load the worksheet first');
  const sku = await pickSku(`Link barcode ${code} to…`);
  if (!sku) return;
  S.aliases[code] = sku; S.aliasPend[code] = 1;
  for (const e of S.log) if (e.code === code) { e.sku = sku; e.synced = 0; }
  save(); renderAll(); syncSoon(); toast(`${code} → ${sku}`);
}

function search(q, n) {
  q = q.trim().toLowerCase();
  if (!S.items) return [];
  const out = [];
  for (const s of S.order) { if (!q || s.toLowerCase().includes(q) || S.items[s].d.toLowerCase().includes(q)) { out.push(s); if (out.length >= n) break; } }
  return out;
}
$('#findIn').oninput = () => {
  const q = $('#findIn').value;
  $('#findList').innerHTML = q.trim() ? search(q, 12).map(s => `<li><div class="grow"><span class="mono">${esc(s)}</span><br><span class="mute">${esc(desc(s))}</span></div><button data-s="${esc(s)}">Add…</button></li>`).join('') || '<li class="mute">No match</li>' : '';
};
$('#findList').onclick = async e => {
  const b = e.target.closest('[data-s]'); if (!b) return;
  const d = await ask(`<b>${esc(b.dataset.s)}</b><p class="mute">${esc(desc(b.dataset.s))}</p><label>Quantity to add<input id="addV" type="number" inputmode="decimal" value="1"></label>`, {ok: 'Add'});
  if (!d) return;
  const v = parseFloat($('#addV').value); if (!v) return;
  addEvent(b.dataset.s, v, {manual: 1});
  $('#findIn').value = ''; $('#findList').innerHTML = '';
};

function renderRecent() {
  const r = liveLog().slice(-12).reverse();
  $('#recent').innerHTML = r.length ? r.map(e => `<li><div class="grow"><span class="mono">${esc(e.sku || e.code)}</span> ${e.sku ? '' : '<span class="pill bad">unknown</span>'}${e.adj ? '<span class="pill">adj</span>' : ''}${e.manual ? '<span class="pill">manual</span>' : ''}<br><span class="mute">${esc(desc(e.sku))} · ${esc(e.zone || '–')} · ${new Date(e.t).toLocaleTimeString('da-DK', {hour: '2-digit', minute: '2-digit'})}</span></div><b class="n">${e.q > 0 ? '+' : ''}${fmt(e.q)}</b></li>`).join('') : '<li class="mute">Nothing scanned yet</li>';
}

/* name & zone */
async function setName() {
  const d = await ask(`<b>Who's counting on this device?</b><input id="nmV" value="${esc(S.name)}" placeholder="Name" style="margin-top:8px">`);
  if (d) { S.name = $('#nmV').value.trim(); save(); renderHeader(); }
}
async function setZone() {
  const d = await ask(`<b>Zone / shelf you're counting</b><p class="mute">Helps spot double counts when merging.</p><input id="znV" list="znL" value="${esc(S.zone)}" placeholder="e.g. Rack A, Repair room"><datalist id="znL">${S.zones.map(z => `<option value="${esc(z)}">`).join('')}</datalist>`);
  if (d) { S.zone = $('#znV').value.trim(); if (S.zone && !S.zones.includes(S.zone)) S.zones.unshift(S.zone); S.zones = S.zones.slice(0, 20); save(); renderHeader(); }
}
$('#whoBtn').onclick = setName;
$('#zoneBtn').onclick = setZone;
function renderHeader() {
  $('#whoBtn').textContent = S.name || 'Set name';
  $('#zoneBtn').textContent = 'Zone: ' + (S.zone || '–');
  $('#noSheet').classList.toggle('hide', !!S.items);
}

/* ---------- my counts & export ---------- */
function renderMine() {
  const zf = $('#zoneFilter'), sel = zf.value;
  const L = liveLog();
  const zones = [...new Set(L.map(e => e.zone || ''))];
  zf.innerHTML = `<option value="*">All zones</option>` + zones.map(z => `<option value="${esc(z)}">${esc(z || '(no zone)')}</option>`).join('');
  if ([...zf.options].some(o => o.value === sel)) zf.value = sel;
  const log = zf.value && zf.value !== '*' ? L.filter(e => (e.zone || '') === zf.value) : L;
  const t = totalsOf(log), keys = Object.keys(t).filter(k => t[k] !== 0).sort();
  $('#myTotal').textContent = fmt(Object.values(t).reduce((a, b) => a + b, 0));
  $('#mySkus').textContent = keys.length; $('#myEv').textContent = log.length;
  document.querySelectorAll('.onh').forEach(x => x.classList.toggle('hide', S.blind));
  $('#myRows').innerHTML = keys.map(k => {
    const unk = k.startsWith('?'), s = unk ? k.slice(1) : k, oh = onHand(s);
    return `<tr><td><span class="mono">${esc(s)}</span> ${unk ? `<button class="pill bad" data-link="${esc(s)}">unknown – link</button>` : ''}<br><span class="mute">${esc(desc(s))}</span></td><td class="n"><b>${fmt(t[k])}</b></td><td class="n onh ${S.blind ? 'hide' : ''}">${oh == null ? '' : fmt(oh)}</td></tr>`;
  }).join('') || '<tr><td colspan="3" class="mute">No counts yet</td></tr>';
}
$('#zoneFilter').onchange = renderMine;
$('#myRows').onclick = e => { const b = e.target.closest('[data-link]'); if (b) linkCode(b.dataset.link); };

function exportFile() {
  const now = new Date(), p = n => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
  const data = {app: 'sb-stockcount', v: 1, dev: S.dev, who: S.name, sheet: S.meta && S.meta.title, exported: now.getTime(), aliases: S.aliases, log: S.log};
  const name = `count-${(S.name || 'device').replace(/[^\w-]+/g, '_')}-${stamp}.json`;
  return new File([JSON.stringify(data)], name, {type: 'application/json'});
}
function download(file) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
$('#expDl').onclick = () => { if (!S.log.length) return toast('Nothing to export'); download(exportFile()); };
$('#expShare').onclick = async () => {
  if (!S.log.length) return toast('Nothing to export');
  const f = exportFile();
  if (navigator.canShare && navigator.canShare({files: [f]})) { try { await navigator.share({files: [f], title: f.name}); return; } catch (e) { if (e.name === 'AbortError') return; } }
  download(f);
};
$('#clearMine').onclick = async () => {
  const d = await ask(`<b>Clear all ${S.log.length} scans on this device?</b><p class="mute">Export first! Type CLEAR to confirm.</p><input id="clrV" autocapitalize="characters">`, {ok: 'Clear'});
  if (d && $('#clrV').value.trim().toUpperCase() === 'CLEAR') {
    const unsynced = S.log.filter(e => !e.synced).length;
    if (SY() && unsynced && !(await ask(`<b>${unsynced} scans haven't synced yet</b><p class="mute">They will be lost. Clear anyway?</p>`, {ok: 'Clear'}))) return;
    S.log = []; last = null; save(); renderAll(); toast('Cleared');
  }
};

/* ---------- merge ---------- */
let mFiles = []; // {name, data}
$('#mFiles').addEventListener('change', async ev => {
  for (const f of ev.target.files) {
    try {
      const data = JSON.parse(await f.text());
      if (data.app !== 'sb-stockcount' || !Array.isArray(data.log)) throw new Error('not a count file');
      mFiles = mFiles.filter(x => x.name !== f.name); mFiles.push({name: f.name, data});
    } catch (e) { toast(`${f.name}: ${e.message}`); }
  }
  ev.target.value = ''; renderMerge();
});
$('#mFileList').onclick = e => { const b = e.target.closest('[data-rm]'); if (b) { mFiles.splice(+b.dataset.rm, 1); renderMerge(); } };
$('#mMine').onchange = renderMerge; $('#mFilter').onchange = renderMerge; $('#mTeam').onchange = renderMerge;

let M = null;
function computeMerge() {
  const aliases = {}, evs = new Map();
  const add = (log, al) => { Object.assign(aliases, al || {}); for (const e of log) evs.set(e.id, e); };
  if (SY() && $('#mTeam').checked) add(Object.values(S.remote), {});
  for (const f of mFiles) add(f.data.log, f.data.aliases);
  if ($('#mMine').checked) add(S.log, {});
  Object.assign(aliases, S.aliases); // links made on this device always apply
  const tot = {}, by = {}, unknown = {};
  for (const e of [...evs.values()]) if (e.del) evs.delete(e.id);
  for (const e of evs.values()) {
    const sku = resolveWith(aliases, e.code);
    if (!sku || (S.items && !S.items[sku])) { const u = unknown[e.code] = unknown[e.code] || {q: 0, who: new Set()}; u.q += e.q; u.who.add(e.who); continue; }
    tot[sku] = (tot[sku] || 0) + e.q;
    const w = `${e.who}${e.zone ? ' / ' + e.zone : ''}`;
    (by[sku] = by[sku] || {})[w] = (by[sku][w] || 0) + e.q;
  }
  return {tot, by, unknown, n: evs.size};
}
function renderMerge() {
  $('#mSheet').innerHTML = S.meta ? `<b>${esc(S.meta.file)}</b> · ${S.meta.count} items<br>${esc(S.meta.title)}` + (S.meta.sheetPath ? '' : '<br><span class="neg">Item list came from sync. Load the .xlsx under Setup on this PC to download the filled worksheet.</span>') : '<span class="neg">No worksheet loaded — load it under Setup.</span>';
  $('#mTeamRow').classList.toggle('hide', !SY());
  $('#mTeamInfo').textContent = SY() ? `${Object.keys(S.remote).length} scans from count "${S.sync.count}"` + (lastOk ? ` · updated ${new Date(lastOk).toLocaleTimeString('da-DK', {hour: '2-digit', minute: '2-digit', second: '2-digit'})}` : '') : '';
  $('#mFileList').innerHTML = mFiles.map((f, i) => `<li><div class="grow"><b>${esc(f.data.who || '?')}</b> <span class="mute">${esc(f.name)} · ${f.data.log.length} scans</span></div><button data-rm="${i}">Remove</button></li>`).join('');
  M = computeMerge();
  const skus = S.items ? S.order : Object.keys(M.tot).sort();
  const counted = skus.filter(s => s in M.tot);
  const varN = counted.filter(s => M.tot[s] !== onHand(s)).length;
  const multi = counted.filter(s => Object.keys(M.by[s]).length > 1);
  const unc = skus.filter(s => !(s in M.tot) && (onHand(s) || 0) !== 0);
  const unkN = Object.keys(M.unknown).length;
  $('#mStats').innerHTML = [
    `<span class="pill">${M.n} scans</span>`, `<span class="pill">${counted.length} SKUs counted</span>`,
    `<span class="pill ${varN ? 'warn' : ''}">${varN} with variance</span>`, `<span class="pill ${multi.length ? 'warn' : ''}">${multi.length} counted by several</span>`,
    `<span class="pill">${unc.length} not counted (on hand ≠ 0)</span>`, unkN ? `<span class="pill bad">${unkN} unknown barcodes</span>` : ''].join('');
  const f = $('#mFilter').value;
  const list = f === 'counted' ? counted : f === 'var' ? counted.filter(s => M.tot[s] !== onHand(s)) : f === 'multi' ? multi : f === 'uncounted' ? unc : skus;
  $('#mRows').innerHTML = list.slice(0, 1000).map(s => {
    const oh = onHand(s), c = M.tot[s], v = c == null || oh == null ? null : c - oh;
    const b = M.by[s] ? Object.entries(M.by[s]).map(([w, q]) => `${esc(w)}: ${fmt(q)}`).join('<br>') : '';
    return `<tr><td><span class="mono">${esc(s)}</span><br><span class="mute">${esc(desc(s))}</span></td><td class="n">${oh == null ? '' : fmt(oh)}</td><td class="n"><b>${c == null ? '–' : fmt(c)}</b></td><td class="n ${v > 0 ? 'pos' : v < 0 ? 'neg' : ''}">${v == null || v === 0 ? '' : (v > 0 ? '+' : '') + fmt(v)}</td><td class="mute" style="font-size:12px">${b}</td></tr>`;
  }).join('') || '<tr><td colspan="5" class="mute">Nothing here</td></tr>';
  $('#mUnknown').innerHTML = unkN ? `<p><b class="neg">Unknown barcodes</b> <span class="mute">— not written to the worksheet. Link them on the device that scanned them (or here, if scanned here) and re-merge.</span></p><ul class="list">${Object.entries(M.unknown).map(([c, u]) => `<li><span class="mono grow">${esc(c)}</span><span class="mute">${esc([...u.who].join(', '))}</span><b class="n">${fmt(u.q)}</b><button data-link="${esc(c)}">Link…</button></li>`).join('')}</ul>` : '';
}
$('#mUnknown').onclick = async e => {
  const b = e.target.closest('[data-link]'); if (!b) return;
  await linkCode(b.dataset.link);
  // also apply to loaded files
  renderMerge();
};

function patchSheetXml(xml, col, values) {
  for (const [row, v] of values) {
    const ref = col + row, key = `<c r="${ref}"`, cell = `t="n"><v>${v}</v></c>`;
    const i = xml.indexOf(key);
    if (i >= 0) {
      const j = xml.indexOf('>', i), tag = xml.slice(i, j + 1);
      const end = tag.endsWith('/>') ? j + 1 : xml.indexOf('</c>', j) + 4;
      const s = (tag.match(/\ss="(\d+)"/) || [])[1];
      xml = xml.slice(0, i) + `<c r="${ref}"${s ? ` s="${s}"` : ''} ${cell}` + xml.slice(end);
    } else {
      const ri = xml.search(new RegExp(`<row r="${row}"[ >]`)); if (ri < 0) continue;
      const re = xml.indexOf('</row>', ri); if (re < 0) continue;
      xml = xml.slice(0, re) + `<c r="${ref}" ${cell}` + xml.slice(re);
    }
  }
  return xml;
}
$('#mXlsx').onclick = async () => {
  const raw = localStorage.getItem(LS_SHEET);
  if (!raw || !S.meta) return toast('Load the worksheet under Setup first');
  if (!M) renderMerge();
  const zero = $('#mZero').checked, vals = [];
  for (const s of S.order) {
    const c = M.tot[s];
    if (c != null) vals.push([S.items[s].row, Math.round(c * 1000) / 1000]); else if (zero) vals.push([S.items[s].row, 0]);
  }
  if (Object.keys(M.unknown).length) {
    const d = await ask(`<b>${Object.keys(M.unknown).length} unknown barcodes</b><p class="mute">These counts will not be in the worksheet. Export anyway?</p>`, {ok: 'Export'});
    if (!d) return;
  }
  const zip = await JSZip.loadAsync(unb64(raw));
  const xml = await zip.file(S.meta.sheetPath).async('string');
  zip.file(S.meta.sheetPath, patchSheetXml(xml, S.meta.cols.count, vals));
  const blob = await zip.generateAsync({type: 'blob', compression: 'DEFLATE', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  download(new File([blob], S.meta.file.replace(/\.xlsx$/i, '') + '_counted.xlsx'));
  toast(`${vals.length} rows filled`);
};
$('#mCsv').onclick = () => {
  if (!M) renderMerge();
  const zero = $('#mZero').checked, q = v => `"${String(v).replace(/"/g, '""')}"`;
  const skus = S.items ? S.order : Object.keys(M.tot).sort();
  const lines = ['Item,Description,On Hand,Physical Count,Variance'];
  for (const s of skus) {
    const c = M.tot[s] != null ? M.tot[s] : zero ? 0 : null; if (c == null) continue;
    const oh = onHand(s);
    lines.push([q(s), q(desc(s)), oh ?? '', c, oh == null ? '' : c - oh].join(','));
  }
  download(new File(['﻿' + lines.join('\r\n')], `stockcount-${Date.now()}.csv`, {type: 'text/csv'}));
};

/* ---------- live sync (Supabase REST) ----------
   Scans are always saved locally first. When there is signal, unsynced scans are
   pushed (upsert by id, so retries never double count) and everyone's scans are pulled. */
function SY() { return !!(S.sync && S.sync.url && S.sync.key && S.sync.count); }
let syncing = false, syncErr = '', lastOk = 0, syncT;
function syncSoon() { clearTimeout(syncT); syncT = setTimeout(syncNow, 1500); }
const enc = encodeURIComponent;
async function api(path, opt = {}) {
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(S.sync.url.replace(/\/+$/, '') + '/rest/v1/' + path, {...opt, signal: ac.signal,
      headers: {apikey: S.sync.key, ...(S.sync.key.startsWith('eyJ') ? {Authorization: 'Bearer ' + S.sync.key} : {}), 'Content-Type': 'application/json', ...(opt.headers || {})}});
    const txt = await r.text();
    if (!r.ok) throw new Error(`${r.status} ${txt.slice(0, 140)}`);
    return txt ? JSON.parse(txt) : null;
  } finally { clearTimeout(to); }
}
const UPSERT = {Prefer: 'resolution=merge-duplicates,return=minimal'};
const toRow = (e, c) => ({id: e.id, count_id: e.c || c, code: e.code, sku: e.sku || null, q: e.q, who: e.who, zone: e.zone || '', t: e.t, adj: !!e.adj, manual: !!e.manual, del: !!e.del, dev: S.dev});
const fromRow = r => ({id: r.id, code: r.code, sku: r.sku, q: Number(r.q), who: r.who, zone: r.zone, t: r.t, adj: r.adj, manual: r.manual, del: r.del, dev: r.dev, synced: 1});

async function syncNow() {
  if (!SY() || syncing) return renderSync();
  if (!navigator.onLine) { syncErr = ''; return renderSync(); }
  syncing = true; renderSync();
  const c = S.sync.count;
  try {
    // 1. push my unsynced scans (only those belonging to the current count)
    const pend = S.log.filter(e => !e.synced && (e.c || c) === c);
    for (let i = 0; i < pend.length; i += 500) {
      const batch = pend.slice(i, i + 500), rows = batch.map(e => toRow(e, c)), sent = rows.map(r => JSON.stringify(r));
      await api('scans?on_conflict=id', {method: 'POST', headers: UPSERT, body: JSON.stringify(rows)});
      batch.forEach((e, k) => { if (JSON.stringify(toRow(e, c)) === sent[k]) { e.synced = 1; e.c = c; } }); // changed mid-push? push again next time
      save();
    }
    // 2. push barcode links and the item list
    const ap = Object.keys(S.aliasPend).filter(k => S.aliases[k]);
    if (ap.length) { await api('aliases?on_conflict=count_id,code', {method: 'POST', headers: UPSERT, body: JSON.stringify(ap.map(code => ({count_id: c, code, sku: S.aliases[code]})))}); S.aliasPend = {}; }
    if (S.itemsPend && S.items && S.meta && S.meta.sheetPath) {
      await api('counts?on_conflict=id', {method: 'POST', headers: UPSERT, body: JSON.stringify([{id: c, title: S.meta.title, file: S.meta.file, items: {order: S.order, items: S.items}}])});
      S.itemsPend = 0;
    }
    // 3. pull the item list if this device has no worksheet file of its own
    if (!(S.meta && S.meta.sheetPath)) {
      const head = await api(`counts?id=eq.${enc(c)}&select=updated_at`);
      if (head && head[0] && head[0].updated_at !== S.itemsRemoteAt) {
        const [cr] = await api(`counts?id=eq.${enc(c)}&select=title,file,items,updated_at`);
        if (cr && cr.items && cr.items.order) {
          S.items = cr.items.items; S.order = cr.items.order; S.itemsRemoteAt = cr.updated_at;
          S.meta = {title: cr.title, file: cr.file, count: S.order.length, remote: 1};
          buildCi(); for (const e of S.log) { const s = resolve(e.code); if (s !== e.sku) { e.sku = s; e.synced = 0; } }
          toast(`Item list synced (${S.order.length} items)`);
        }
      }
    }
    // 4. pull links and everyone's scans (incremental, with overlap)
    const al = await api(`aliases?count_id=eq.${enc(c)}&select=code,sku`) || [];
    for (const a of al) if (!S.aliases[a.code]) { S.aliases[a.code] = a.sku; for (const e of S.log) if (e.code === a.code && e.sku !== a.sku) { e.sku = a.sku; e.synced = 0; } }
    let since = S.pullAt ? new Date(new Date(S.pullAt).getTime() - 60000).toISOString() : '1970-01-01T00:00:00Z';
    for (let guard = 0; guard < 100; guard++) {
      const rows = await api(`scans?count_id=eq.${enc(c)}&updated_at=gt.${enc(since)}&order=updated_at.asc&limit=1000`) || [];
      for (const r of rows) S.remote[r.id] = fromRow(r);
      if (rows.length) { since = rows[rows.length - 1].updated_at; if (!S.pullAt || since > S.pullAt) S.pullAt = since; }
      if (rows.length < 1000) break;
    }
    lastOk = Date.now(); syncErr = '';
  } catch (e) { syncErr = e.name === 'AbortError' ? 'timeout' : e.message; }
  syncing = false; save(); renderSync();
  if (view === 'merge') renderMerge();
  renderLast(); renderHeader();
}
function renderSync() {
  const p = $('#syncPill');
  if (!SY()) { p.classList.add('hide'); return; }
  const n = S.log.filter(e => !e.synced && (e.c || S.sync.count) === S.sync.count).length;
  p.classList.remove('hide');
  p.dataset.s = syncing ? 'busy' : !navigator.onLine ? 'off' : syncErr ? 'err' : n ? 'wait' : 'ok';
  p.textContent = syncing ? 'Syncing…' : !navigator.onLine ? `Offline · ${n} waiting` : syncErr ? `Sync error${n ? ' · ' + n + ' waiting' : ''}` : n ? `${n} waiting` : 'Synced';
  p.title = syncErr || '';
}
$('#syncPill').onclick = () => { if (syncErr) ask(`<b>Sync error</b><p class="mute">${esc(syncErr)}</p><p class="mute">Your scans are safe on this device and will be sent when sync works again.</p>`, {ok: '', cancel: 'Close'}); else syncNow(); };

const setupCode = () => btoa(unescape(encodeURIComponent(JSON.stringify({u: S.sync.url, k: S.sync.key, c: S.sync.count}))));
function applySync(u, k, c) {
  u = (u || '').trim(); k = (k || '').trim(); c = (c || '').trim();
  if (c !== S.sync.count) { S.remote = {}; S.pullAt = null; S.itemsRemoteAt = null; if (S.meta && !S.meta.sheetPath) { S.items = null; S.order = []; S.meta = null; buildCi(); } if (S.items && S.meta && S.meta.sheetPath) S.itemsPend = 1; }
  S.sync = {url: u, key: k, count: c};
  for (const a of Object.keys(S.aliases)) S.aliasPend[a] = 1;
  save(); renderAll(); syncNow();
}
function applyCode(code) {
  try { const o = JSON.parse(decodeURIComponent(escape(atob(code.trim())))); applySync(o.u, o.k, o.c); toast(`Joined count "${o.c}"`); return true; }
  catch (e) { toast('Invalid setup code'); return false; }
}
$('#sySave').onclick = () => applySync($('#syUrl').value, $('#syKey').value, $('#syCount').value);
$('#syOff').onclick = () => { S.sync = {url: S.sync.url, key: S.sync.key, count: ''}; save(); renderAll(); toast('Sync off'); };
$('#syApply').onclick = () => { if (applyCode($('#syCode').value)) $('#syCode').value = ''; };
$('#syCopy').onclick = async () => {
  if (!SY()) return toast('Set up sync first');
  const link = location.origin + location.pathname + '?setup=' + enc(setupCode());
  await ask(`<b>Setup for count "${esc(S.sync.count)}"</b><p class="mute">Send the link (or the code) to the other counters. Opening it joins this count.</p><input id="lnk" readonly value="${esc(link)}"><p class="mute" style="margin-top:8px">Code (paste under Setup if the link opens in the wrong browser):</p><input id="cde" readonly value="${esc(setupCode())}">`,
    {ok: 'Copy link', onOpen: () => {}}) && navigator.clipboard && navigator.clipboard.writeText(link).then(() => toast('Link copied'), () => {});
};
window.addEventListener('online', syncNow);
window.addEventListener('offline', renderSync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
setInterval(syncNow, 15000);

/* ---------- setup ---------- */
$('#blind').checked = S.blind; $('#beep').checked = S.beep;
$('#blind').onchange = e => { S.blind = e.target.checked; save(); renderAll(); };
$('#beep').onchange = e => { S.beep = e.target.checked; save(); };
function renderSetup() {
  $('#sheetInfo').innerHTML = S.meta ? `<b>${esc(S.meta.file)}</b> — ${S.meta.count} items${S.meta.dup ? `, <span class="neg">${S.meta.dup} duplicate SKUs ignored</span>` : ''}<br>${esc(S.meta.title)}` : 'None loaded.';
  const a = Object.entries(S.aliases);
  $('#aliasList').innerHTML = a.length ? a.map(([c, s]) => `<li><span class="mono grow">${esc(c)} → ${esc(s)}</span><button data-rma="${esc(c)}">Remove</button></li>`).join('') : '<li class="mute">None</li>';
  $('#syUrl').value = S.sync.url; $('#syKey').value = S.sync.key; $('#syCount').value = S.sync.count;
  $('#syState').textContent = SY() ? `Sync on — count "${S.sync.count}"` : 'Sync off — scans stay on this device until exported.';
  $('#appInfo').textContent = `Version ${VERSION} · device ${S.dev} · ${S.log.length} scans stored · ${navigator.onLine ? 'online' : 'offline'}`;
}
$('#aliasList').onclick = e => { const b = e.target.closest('[data-rma]'); if (b) { delete S.aliases[b.dataset.rma]; for (const x of S.log) x.sku = resolve(x.code); save(); renderAll(); } };

/* ---------- nav ---------- */
let view = 'count';
function go(v) {
  view = v;
  for (const s of ['count', 'list', 'merge', 'setup']) $('#v-' + s).classList.toggle('hide', s !== v);
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  if (v !== 'count' && camOn) stopCam();
  renderAll(); window.scrollTo(0, 0);
}
window.go = go;
document.querySelector('nav').onclick = e => { const b = e.target.closest('[data-v]'); if (b) go(b.dataset.v); };
function renderAll() {
  renderHeader(); renderRecent(); renderLast(); renderSync();
  if (view === 'list') renderMine();
  if (view === 'merge') renderMerge();
  if (view === 'setup') renderSetup();
}
// keep the USB-scanner field focused on desktop
document.addEventListener('keydown', e => {
  if (view !== 'count' || $('#dlg').open) return;
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.tagName === 'TEXTAREA')) return;
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) $('#codeIn').focus();
});

renderAll();
{ // ?setup=... in the URL joins a count
  const q = new URLSearchParams(location.search).get('setup');
  if (q) { applyCode(q); history.replaceState(null, '', location.pathname); }
}
if (!S.name) setTimeout(setName, 300);
syncNow();
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  // when a new version takes over, reload once so the page runs the new code; check for updates whenever the app is reopened
  const hadSW = !!navigator.serviceWorker.controller; let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadSW && !reloaded) { reloaded = true; location.reload(); } });
  navigator.serviceWorker.register('sw.js', {updateViaCache: 'none'}).then(reg => {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(() => {});
}
}
