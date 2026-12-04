/* SB Stock Count — offline counting for NetSuite Physical Inventory Worksheets */
{
const VERSION = '1.5.0';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const LS = 'sbc_state', LS_SHEET = 'sbc_sheet';

/* ---------- state ---------- */
let S = {items:null, order:[], meta:null, aliases:{}, log:[], name:'', zone:'', zones:[], blind:false, beep:true, dev:'', seq:0,
  sync:{url:'', key:'', count:''}, remote:{}, pullAt:null, aliasPend:{}, itemsPend:0, itemsRemoteAt:null,
  info:{}, infoPend:{}, infoAt:null,        // remembered per SKU: pieces per carton, grams per piece, bag weight, last method
  racks:{}, racksPend:{},                    // racks of the current count: {who, status}
  presets:[], ov:{q:'', st:'missing', rack:'*', stock:true}, zoom:2, camH:'M'};
try { Object.assign(S, JSON.parse(localStorage.getItem(LS) || '{}')); } catch (e) {}
if (!S.dev) S.dev = Math.random().toString(36).slice(2, 8);
if (S.meta && S.meta.sheetPath && S.meta.forCount === undefined) S.meta.forCount = S.sync.count || ''; // from before 1.5
const ownSheet = c => !!(S.meta && S.meta.sheetPath && S.meta.forCount === c); // this device has the original file for count c
const save = () => { try { localStorage.setItem(LS, JSON.stringify(S)); } catch (e) { toast('Storage full or blocked!'); } };
save();
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

let ciMap = {};
const buildCi = () => { ciMap = {}; for (const k of S.order) ciMap[k.toUpperCase()] = k; };
buildCi();

/* ---------- helpers ---------- */
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 1800); }

function ask(html, {ok = 'OK', cancel = 'Cancel', onOpen, validate, onOk, focus = true} = {}) {
  return new Promise(res => {
    const d = $('#dlg'), body = $('#dlgBody');
    body.innerHTML = html; body.onclick = body.oninput = null;
    $('#dlgOk').textContent = ok; $('#dlgOk').classList.toggle('hide', !ok);
    $('#dlgCancel').textContent = cancel;
    let busy = false;
    const okIf = !onOk ? (e => { if (validate && !validate()) { if (e) e.preventDefault(); return false; } return true; })
      : (e => { if (e) e.preventDefault(); if (busy) return false; busy = true; $('#dlgOk').disabled = true;
          Promise.resolve(onOk()).catch(() => false).then(r => { busy = false; $('#dlgOk').disabled = false; if (r) d.close('ok'); }); return false; });
    $('#dlgOk').disabled = false;
    $('#dlgOk').onclick = okIf;
    // Enter in a field means OK (the form's default button would otherwise be Cancel)
    body.onkeydown = e => { if (e.key === 'Enter' && ok && e.target.tagName === 'INPUT') { e.preventDefault(); if (okIf()) d.close('ok'); } };
    d.onclose = () => res(d.returnValue === 'ok' ? d : null);
    d.returnValue = '';
    d.showModal();
    const f = focus && d.querySelector('input'); if (f) { f.focus(); f.select && f.select(); }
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
// numbers and sums typed with comma or dot: "0,5", "5+19", "8x2+1" (null if not valid)
function evalSum(v) {
  const s = String(v ?? '').replace(/\s/g, '').replace(/,/g, '.').replace(/[x×X*]/g, '*').replace(/[÷:]/g, '/').replace(/[−–]/g, '-');
  if (!s) return null;
  let i = 0;
  const expr = () => { let a = term(); while (s[i] === '+' || s[i] === '-') { const o = s[i++], b = term(); a = o === '+' ? a + b : a - b; } return a; };
  const term = () => { let a = fac(); while (s[i] === '*' || s[i] === '/') { const o = s[i++], b = fac(); a = o === '*' ? a * b : a / b; } return a; };
  const fac = () => {
    if (s[i] === '-') { i++; return -fac(); }
    if (s[i] === '(') { i++; const a = expr(); if (s[i++] !== ')') throw 0; return a; }
    const m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i)); if (!m) throw 0; i += m[0].length; return parseFloat(m[0]);
  };
  try { const n = expr(); return i === s.length && isFinite(n) ? Math.round(n * 1e6) / 1e6 : null; } catch (e) { return null; }
}
const num = evalSum;
const isSum = v => /\d\s*[-+x×X*/÷:]\s*[\d(]/.test(String(v ?? ''));
const dv = n => (n == null || n === '' ? '' : String(n).replace('.', ','));
const natSort = (a, b) => a.localeCompare(b, 'da', {numeric: true, sensitivity: 'base'});
function howTxt(e) {
  const x = e.x; if (!x) return '';
  if (x.m === 'carton') return `${fmt(x.n)} × ${fmt(x.per)} per carton`;
  if (x.m === 'weight') return `${fmt(x.g)} g`;
  if (x.e) return x.e;
  return '';
}

function totalsOf(log) { const m = {}; for (const e of log) { if (e.del) continue; const k = keyOf(e); m[k] = (m[k] || 0) + e.q; } return m; }
const liveLog = () => S.log.filter(e => !e.del);

/* ---------- worksheet parsing ---------- */
// no recognised name column: use the column right after Item (unless it's On Hand / Physical Count)
function nextCol(c, avoid) {
  if (!c) return undefined;
  let n = 0; for (const ch of c) n = n * 26 + ch.charCodeAt(0) - 64;
  let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
  return avoid.includes(s) ? undefined : s;
}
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
    if (inv['item'] && inv['physical count']) {
      hdr = row.r;
      const name = ['description', 'display name', 'displayname', 'name', 'item name', 'item description', 'sales description', 'purchase description'].map(h => inv[h]).find(Boolean);
      cols = {item: inv['item'], desc: name || nextCol(inv['item'], [inv['on hand'], inv['physical count']]), oh: inv['on hand'], count: inv['physical count']};
      break;
    }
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

async function loadSheet(f, {publish = true, forCount = S.sync.count || ''} = {}) {
  try {
    const buf = await f.arrayBuffer();
    const p = await readXlsx(buf);
    S.items = p.items; S.order = p.order; S.meta = {...p.meta, file: f.name, loaded: Date.now(), forCount};
    buildCi();
    for (const e of S.log) { const s = resolve(e.code); if (s !== e.sku) { e.sku = s; e.synced = 0; } }
    try { localStorage.setItem(LS_SHEET, b64(buf)); } catch (e) { toast('Could not store worksheet copy'); }
    S.itemsPend = publish ? 1 : 0; // publish the item list to the team count
    save(); renderAll(); syncSoon();
    toast(`Loaded ${p.order.length} items`);
    return true;
  } catch (e) { await ask(`<b>Couldn't read that file</b><p class="mute">${esc(e.message)}</p>`, {ok: '', cancel: 'Close'}); return false; }
}
// Merge on a PC that didn't start the count: load the original file to download the filled worksheet (not re-published)
$('#mSheetIn').addEventListener('change', async ev => { const f = ev.target.files[0]; if (f) await loadSheet(f, {publish: false}); ev.target.value = ''; });

/* ---------- counting ---------- */
let last = null; // last event
const ended = () => SY() && !!S.closed;
const endedMsg = () => toast(`Count "${S.sync.count}" has ended. Scans are not added.`);
function addEvent(code, q, extra = {}) {
  code = String(code).trim(); if (!code) return;
  if (ended()) return endedMsg();
  const sku = resolve(code);
  const e = {id: S.dev + '-' + (++S.seq), c: S.sync.count || '', code, sku, q, who: S.name || '?', zone: S.zone || '', t: Date.now(), ...extra};
  S.log.push(e); save();
  last = e;
  renderLast(true); renderRecent(); syncSoon();
  return e;
}

/* "How many?" — loose pieces, master cartons, or by weight. Pieces per carton and
   piece weight are remembered per SKU (and shared with the team via sync). */
async function askQty(code, sku) {
  const k = sku || code, inf = S.info[k] || {};
  let m = inf.m || 'loose', out = null;
  const html = `<div class="mono" style="font-weight:700;font-size:20px;word-break:break-all">${esc(sku || code)}</div>
  <div class="mute">${sku ? esc(desc(sku)) + (sku !== code ? ` · scanned ${esc(code)}` : '') : '<span class="neg">Unknown barcode, not in the worksheet. You can still count it and link it to a SKU afterwards.</span>'}</div>
  <div class="seg" id="qMode" style="margin:12px 0 4px"><button type="button" data-m="loose">Loose</button><button type="button" data-m="carton">Carton</button><button type="button" data-m="weight">Weight</button></div>
  <div data-p="loose"><label class="fl">Pieces<input id="qL" class="big" inputmode="none" autocomplete="off" value="1"></label></div>
  <div data-p="carton"><div class="g2"><label class="fl">Cartons<input id="qCn" class="big" inputmode="none" autocomplete="off" value="1"></label><label class="fl">Pieces per carton<input id="qCp" class="big" inputmode="none" autocomplete="off" value="${dv(inf.per)}" placeholder="?"></label></div></div>
  <div data-p="weight">
    <label class="fl">Total weight on the scale (g)<input id="qWg" class="big" inputmode="none" autocomplete="off" placeholder="e.g. 342"></label>
    <div class="g2"><label class="fl">One piece weighs (g)<input id="qWu" inputmode="none" autocomplete="off" value="${dv(inf.ug)}" placeholder="?"></label><label class="fl">Bag / box weighs (g)<input id="qWt" inputmode="none" autocomplete="off" value="${dv(inf.tare ?? 0)}"></label></div>
    <details style="margin-top:8px"${inf.ug ? '' : ' open'}><summary class="mute">Don't know the piece weight? Weigh a sample</summary><div class="g2"><label class="fl">Pieces in sample<input id="qSn" inputmode="none" autocomplete="off" value="10"></label><label class="fl">Sample weighs (g)<input id="qSg" inputmode="none" autocomplete="off"></label></div></details>
  </div>
  <div class="kp" id="qKp">${['7','8','9','⌫','4','5','6','+','1','2','3','−',',','0','×','C'].map(k => `<button type="button" data-k="${k}"${'⌫+−×C'.includes(k) ? ' class="op"' : ''}>${k}</button>`).join('')}</div>
  <div class="qres"><span class="mute">Adds</span> <b id="qRes">–</b> <span class="mute">pcs${S.zone ? ' · rack ' + esc(S.zone) : ''}</span></div>
  <div id="qNote" class="mute"></div>`;
  const val = id => num($('#' + id).value);
  const calc = () => {
    if (m === 'loose') { const t = $('#qL').value, q = val('qL'); return q ? {q, x: isSum(t) ? {m, e: t.trim()} : {m}} : {err: t.trim() ? 'That sum doesn\'t add up. Check it.' : 'Enter how many pieces.'}; }
    if (m === 'carton') {
      const n = val('qCn'), per = val('qCp');
      if (!n) return {err: 'Enter the number of cartons.'};
      if (!(per > 0)) return {err: 'Enter how many pieces are in one carton. It is remembered for next time.'};
      return {q: Math.round(n * per * 1000) / 1000, x: {m, n, per}};
    }
    const w = val('qWg'), tare = val('qWt') || 0, sn = val('qSn'), sg = val('qSg');
    let ug = val('qWu'), fromSample = false;
    if (sn > 0 && sg > 0) { ug = Math.round(sg / sn * 10000) / 10000; fromSample = true; }
    if (!(ug > 0)) return {err: 'Enter what one piece weighs, or weigh a sample.'};
    if (!(w > 0)) return {err: 'Enter the total weight.'};
    if (w - tare <= 0) return {err: 'The total weight must be more than the bag/box.'};
    const raw = (w - tare) / ug;
    return {q: Math.round(raw), raw, fromSample, x: {m, g: w, ug, tare}};
  };
  const upd = () => {
    document.querySelectorAll('#qMode [data-m]').forEach(b => b.classList.toggle('on', b.dataset.m === m));
    document.querySelectorAll('#dlgBody [data-p]').forEach(p => p.classList.toggle('hide', p.dataset.p !== m));
    const c = calc(), notes = [];
    $('#qRes').textContent = c.err ? '–' : fmt(c.q);
    if (!c.err && m === 'loose' && c.x.e) notes.push(`${c.x.e} = ${fmt(c.q)}`);
    if (c.err) notes.push(c.err);
    else if (m === 'carton' && c.x.per !== inf.per) notes.push(inf.per ? `Changes the remembered ${fmt(inf.per)} per carton to ${fmt(c.x.per)}.` : `${fmt(c.x.per)} per carton will be remembered.`);
    else if (m === 'weight') {
      if (c.fromSample) notes.push(`One piece ≈ ${fmt(c.x.ug)} g`);
      if (c.x.ug !== inf.ug) notes.push(inf.ug ? `Changes the remembered piece weight (${fmt(inf.ug)} g).` : 'The piece weight will be remembered.');
      if (Math.abs(c.raw - c.q) > 0.3) notes.push(`⚠ Works out to ${fmt(c.raw)} pcs. Check the piece weight and bag weight.`);
    }
    $('#qNote').textContent = notes.join(' '); $('#qNote').classList.remove('neg');
  };
  let tgt = null; // field the keypad types into: the last one tapped
  const focusPanel = () => { const f = $(`#dlgBody [data-p="${m}"] input`); if (f) { tgt = f; f.focus(); f.select(); } };
  const key = k => {
    const f = tgt; if (!f) return;
    const a = f.selectionStart ?? f.value.length, b = f.selectionEnd ?? a, ins = {'−': '-', '×': 'x'}[k] || k;
    if (k === 'C') f.value = '';
    else if (k === '⌫') { if (a !== b) f.value = f.value.slice(0, a) + f.value.slice(b); else if (a > 0) { f.value = f.value.slice(0, a - 1) + f.value.slice(a); f.setSelectionRange(a - 1, a - 1); } }
    else { f.value = f.value.slice(0, a) + ins + f.value.slice(b); f.setSelectionRange(a + ins.length, a + ins.length); }
    upd();
  };
  const d = await ask(html, {ok: 'Add', focus: false,
    validate: () => { out = calc(); if (out.err) { $('#qNote').textContent = out.err; $('#qNote').classList.add('neg'); return false; } return true; },
    onOpen: () => {
      upd(); focusPanel();
      $('#qMode').onclick = e => { const b = e.target.closest('[data-m]'); if (b) { m = b.dataset.m; upd(); focusPanel(); } };
      $('#dlgBody').oninput = upd;
      $('#dlgBody').addEventListener('focusin', e => { if (e.target.tagName === 'INPUT') tgt = e.target; });
      const kp = $('#qKp');
      kp.onpointerdown = e => { if (e.target.closest('[data-k]')) e.preventDefault(); }; // keep the field focused
      kp.onclick = e => { const b = e.target.closest('[data-k]'); if (b) key(b.dataset.k); };
    }});
  if (!d) return null;
  out = calc(); if (out.err) return null;
  const ni = {...inf, m};
  if (out.x.per) ni.per = out.x.per;
  if (out.x.ug) { ni.ug = out.x.ug; ni.tare = out.x.tare; }
  if (JSON.stringify(ni) !== JSON.stringify(inf)) { ni.who = S.name; S.info[k] = ni; S.infoPend[k] = 1; save(); }
  return {q: out.q, x: out.x};
}

let qtyOpen = false;
async function countIt(code, extra = {}) {
  code = String(code).trim(); if (!code || qtyOpen || $('#dlg').open) return;
  if (ended()) return endedMsg();
  qtyOpen = true; let r;
  try { r = await askQty(code, resolve(code)); } finally { qtyOpen = false; }
  if (r) { addEvent(code, r.q, {...extra, x: r.x}); if (view !== 'count') { renderAll(); toast(`+${fmt(r.q)} ${resolve(code) || code}`); } }
  return r;
}
function scan(code) { beep(!!resolve(String(code).trim())); return countIt(code); }

$('#codeIn').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); const v = e.target.value; e.target.value = ''; if (v.trim()) scan(v); }
});

/* camera */
let qr = null, camOn = false, lastCode = '', lastSeen = 0, torchOn = false, camCaps = {};
function onDecode(text) {
  const now = Date.now();
  if ($('#dlg').open) { if (text === lastCode) lastSeen = now; return; } // ignore while the qty box is open
  if (text === lastCode && now - lastSeen < 900) { lastSeen = now; return; } // same box still in view
  lastCode = text; lastSeen = now;
  if (isJoin(text)) return joinFromScan(text);
  scan(text);
}
const CAMH = {S: '26vh', M: '36vh', L: '56vh'};
const applyCamSize = () => document.documentElement.style.setProperty('--camh', CAMH[S.camH] || CAMH.M);
applyCamSize();
// continuous autofocus, zoom (Setup) and the light, when the phone lets the browser control them
async function applyCam() {
  if (!qr || !camOn) return;
  try {
    camCaps = qr.getRunningTrackCapabilities() || {};
    const adv = [];
    if ((camCaps.focusMode || []).includes('continuous')) adv.push({focusMode: 'continuous'});
    if (camCaps.zoom && camCaps.zoom.max > 1) adv.push({zoom: Math.max(camCaps.zoom.min || 1, Math.min(camCaps.zoom.max, S.zoom || 1))});
    if (adv.length) await qr.applyVideoConstraints({advanced: adv});
  } catch (e) {}
  // the light: many phones only switch it on when it's asked for on its own, and some ignore it silently,
  // so check what the camera reports instead of trusting the request
  const t = camTrack();
  if (camCaps.torch && t) {
    const lit = () => { try { return t.getSettings().torch; } catch (e) { return undefined; } };
    try { await t.applyConstraints({advanced: [{torch: torchOn}]}); } catch (e) {}
    if (lit() !== torchOn) { try { await t.applyConstraints({torch: torchOn}); } catch (e) {} }
    if (torchOn && lit() === false) { torchOn = false; toast('This camera refused the light. Try another lens under Setup → Camera.'); }
  }
  renderCamInfo();
  $('#torchBtn').classList.toggle('hide', !camCaps.torch);
  $('#torchBtn').classList.toggle('on', torchOn);
  $('#torchBtn').textContent = torchOn ? 'Light on' : 'Light';
}
const camTrack = () => { const v = $('#reader video'); return v && v.srcObject && v.srcObject.getVideoTracks()[0]; };
function renderCamInfo() {
  const t = camTrack(), lbl = t ? t.label : '', yes = b => (b ? 'yes' : 'no');
  $('#camInfo').textContent = camOn ? `Using: ${lbl || 'camera'} · zoom ${yes(camCaps.zoom && camCaps.zoom.max > 1)} · light ${yes(camCaps.torch)} · autofocus ${yes((camCaps.focusMode || []).includes('continuous'))}` : 'Start the camera on the Count screen to see what this phone supports.';
}
async function listCams() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    $('#camSel').innerHTML = `<option value="">Automatic (back camera)</option>` + cams.map((c, i) => `<option value="${esc(c.deviceId)}">${esc(c.label || 'Camera ' + (i + 1))}</option>`).join('');
    $('#camSel').value = cams.some(c => c.deviceId === S.camId) ? S.camId : '';
  } catch (e) {}
}
async function startCam() {
  try {
    const F = Html5QrcodeSupportedFormats;
    qr = qr || new Html5Qrcode('reader', {verbose: false, experimentalFeatures: {useBarCodeDetectorIfSupported: true},
      formatsToSupport: [F.CODE_128, F.CODE_39, F.CODE_93, F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.ITF, F.CODABAR, F.QR_CODE, F.DATA_MATRIX]});
    $('#camWrap').classList.remove('hide');
    const start = cam => qr.start({facingMode: 'environment'}, {fps: 12,
      videoConstraints: {...cam, width: {ideal: 1920}, height: {ideal: 1080}},
      qrbox: (w, h) => ({width: Math.floor(w * 0.88), height: Math.max(60, Math.floor(Math.min(h * 0.5, 180)))})}, onDecode, () => {});
    if (S.camId) { try { await start({deviceId: {exact: S.camId}}); } catch (e) { S.camId = ''; save(); await start({facingMode: 'environment'}); } } // chosen lens gone? use the default
    else await start({facingMode: 'environment'});
    camOn = true; torchOn = false; $('#camBtn').textContent = 'Stop camera'; $('#camBtn').classList.replace('pri', 'dark');
    await applyCam(); listCams();
  } catch (e) {
    $('#camWrap').classList.add('hide');
    ask(`<b>Camera not available</b><p class="mute">${esc(e && e.message || e)}</p><p class="mute">Allow camera access for this site in the browser settings. The page must be opened over https.</p>`, {ok: '', cancel: 'Close'});
  }
}
async function stopCam() {
  try { if (qr && camOn) await qr.stop(); } catch (e) {}
  camOn = false; torchOn = false; $('#torchBtn').classList.add('hide');
  $('#camWrap').classList.add('hide'); $('#camBtn').textContent = 'Start camera'; $('#camBtn').classList.replace('dark', 'pri');
}
$('#torchBtn').onclick = () => { torchOn = !torchOn; applyCam(); };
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
  $('#lMeta').textContent = `${last.q > 0 ? '+' : ''}${fmt(last.q)}${howTxt(last) ? ' (' + howTxt(last) + ')' : ''} · rack ${last.zone || '–'}` + (!S.blind && oh != null ? ` · on hand ${fmt(oh)}` : '');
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
  if (ended()) return endedMsg();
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
  if (S.info[code] && !S.info[sku]) { S.info[sku] = S.info[code]; S.infoPend[sku] = 1; } // carton/weight data entered for the unknown code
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
  if (await countIt(b.dataset.s, {manual: 1})) { $('#findIn').value = ''; $('#findList').innerHTML = ''; }
};

function renderRecent() {
  const r = liveLog().slice(-12).reverse();
  $('#recent').innerHTML = r.length ? r.map(e => `<li><div class="grow"><span class="mono">${esc(e.sku || e.code)}</span> ${e.sku ? '' : '<span class="pill bad">unknown</span>'}${e.adj ? '<span class="pill">adj</span>' : ''}${e.manual ? '<span class="pill">manual</span>' : ''}<br><span class="mute">${esc(desc(e.sku))}${howTxt(e) ? ' · ' + esc(howTxt(e)) : ''} · rack ${esc(e.zone || '–')} · ${new Date(e.t).toLocaleTimeString('da-DK', {hour: '2-digit', minute: '2-digit'})}</span></div><b class="n">${e.q > 0 ? '+' : ''}${fmt(e.q)}</b></li>`).join('') : '<li class="mute">Nothing scanned yet</li>';
}

/* name & rack */
async function setName() {
  const d = await ask(`<b>Who's counting on this device?</b><input id="nmV" value="${esc(S.name)}" placeholder="Name" style="margin-top:8px">`);
  if (d) { S.name = $('#nmV').value.trim(); save(); renderHeader(); }
}
$('#whoBtn').onclick = setName;
$('#zoneBtn').onclick = setZone;
function renderHeader() {
  $('#whoBtn').textContent = S.name || 'Set name';
  $('#zoneBtn').textContent = 'Rack: ' + (S.zone || '–');
  $('#noCount').classList.toggle('hide', SY());
  $('#endedCard').classList.toggle('hide', !ended());
  if (ended()) $('#endedTxt').textContent = `Count "${S.sync.count}" has ended${S.closed.by ? ' (by ' + S.closed.by + ')' : ''}. Scans are not added any more.`;
  $('#noSheet').classList.toggle('hide', !!S.items || !SY() || ended());
  $('#noSheetTxt').textContent = SY() ? `Waiting for the item list from count "${S.sync.count}". It arrives by itself once the PC running the count has loaded the worksheet and shows Synced.` : 'Scans still work, but SKUs can\'t be checked.';
}

/* ---------- racks ---------- */
// all scans of the current count: the team's (synced) plus this device's
function teamEvents() {
  const all = new Map(), c = S.sync.count;
  if (SY()) for (const r of Object.values(S.remote)) all.set(r.id, r);
  for (const x of S.log) if (!SY() || (x.c || c) === c) all.set(x.id, x);
  return [...all.values()].filter(e => !e.del);
}
const skuOf = e => resolve(e.code) || ('?' + e.code);
function rackStats(evs) {
  const m = {};
  for (const e of evs) { if (!e.zone) continue; const s = m[e.zone] = m[e.zone] || {n: 0, skus: new Set(), who: new Set()}; s.n++; s.skus.add(skuOf(e)); s.who.add(e.who); }
  return m;
}
const rackNames = (st = rackStats(teamEvents())) => [...new Set([...Object.keys(S.racks), ...Object.keys(st)])].sort(natSort);
function setRack(r, patch) { S.racks[r] = {...(S.racks[r] || {who: '', status: ''}), ...patch}; S.racksPend[r] = 1; save(); syncSoon(); }
function knownNames() { const n = new Set([S.name]); for (const r of Object.values(S.racks)) n.add(r.who); for (const e of Object.values(S.remote)) n.add(e.who); n.delete(''); n.delete(undefined); n.delete('?'); return [...n].sort(natSort); }
// start counting a rack: it becomes yours if nobody has it, and "Counting" if it was open
function useRack(r) {
  S.zone = r;
  if (r) { const R = S.racks[r]; if (!R || !R.who || !R.status) setRack(r, {who: (R && R.who) || S.name, status: (R && R.status) || 'counting'}); }
  save(); renderHeader();
}
function parseRacks(txt) {
  const out = [];
  for (let p of txt.split(/[,;\n]+/)) {
    p = p.trim(); if (!p) continue;
    const m = p.match(/^(.*?)(\d+)\s*-\s*(?:\1)?(\d+)$/);
    if (m && +m[3] >= +m[2] && +m[3] - +m[2] < 500) { const w = m[2].startsWith('0') ? m[2].length : 0; for (let i = +m[2]; i <= +m[3]; i++) out.push(m[1] + String(i).padStart(w, '0')); }
    else out.push(p);
  }
  return [...new Set(out)];
}
const ST = {'': 'Open', counting: 'Counting', done: 'Done'};

async function setZone() {
  const names = rackNames(), mine = names.filter(r => S.racks[r] && S.racks[r].who === S.name), other = names.filter(r => !mine.includes(r));
  const btn = r => `<button type="button" data-r="${esc(r)}" class="${r === S.zone ? 'pri' : ''}">${esc(r)}${S.racks[r] && S.racks[r].status === 'done' ? ' ✓' : ''}</button>`;
  let picked = null;
  const d = await ask(`<b>Which rack are you counting?</b>
    ${mine.length ? `<p class="mute" style="margin:10px 0 6px">Your racks</p><div class="row">${mine.map(btn).join('')}</div>` : ''}
    ${other.length ? `<p class="mute" style="margin:10px 0 6px">${mine.length ? 'Other racks' : 'Racks'}</p><div class="row" style="max-height:30vh;overflow:auto">${other.map(btn).join('')}</div>` : ''}
    <p class="mute" style="margin:10px 0 6px">Or type a rack</p><input id="znV" placeholder="e.g. 4, A2, Repair room" autocomplete="off">`,
    {ok: 'Use', focus: !names.length, onOpen: d => { $('#dlgBody').onclick = e => { const b = e.target.closest('[data-r]'); if (b) { picked = b.dataset.r; d.close('ok'); } }; }});
  if (!d) return;
  const r = picked || $('#znV').value.trim();
  if (r || !names.length) useRack(r);
}

async function rackDialog(r) {
  const R = S.racks[r] || {who: '', status: ''}, s = rackStats(teamEvents())[r];
  let st = R.status || '', goNow = false;
  const d = await ask(`<b style="font-size:18px">Rack ${esc(r)}</b>
    <p class="mute">${s ? `${s.skus.size} SKUs · ${s.n} scans · by ${esc([...s.who].join(', '))}` : 'Nothing counted here yet.'}</p>
    <div class="seg" id="raSt"><button type="button" data-s="">Open</button><button type="button" data-s="counting">Counting</button><button type="button" data-s="done">Done</button></div>
    <label class="fl">Assigned to<input id="raWho" list="raNames" value="${esc(R.who)}" placeholder="Name" autocomplete="off"></label>
    <datalist id="raNames">${knownNames().map(n => `<option value="${esc(n)}">`).join('')}</datalist>
    <button type="button" id="raGo" class="pri" style="width:100%;margin-top:12px">Count this rack now</button>`,
    {ok: 'Save', focus: false, onOpen: d => {
      const u = () => document.querySelectorAll('#raSt [data-s]').forEach(b => b.classList.toggle('on', b.dataset.s === st)); u();
      $('#raSt').onclick = e => { const b = e.target.closest('[data-s]'); if (b) { st = b.dataset.s; u(); } };
      $('#raGo').onclick = () => { goNow = true; d.close('ok'); };
    }});
  if (!d) return;
  let who = $('#raWho').value.trim();
  if (goNow) { who = who || S.name; st = st || 'counting'; }
  if (!S.racks[r] || who !== (R.who || '') || st !== (R.status || '')) setRack(r, {who, status: st});
  if (goNow) { useRack(r); go('count'); } else renderAll();
}

function renderRacks() {
  const st = rackStats(teamEvents()), names = rackNames(st), mine = $('#rMine').checked;
  const list = names.filter(r => !mine || (S.racks[r] && S.racks[r].who === S.name));
  const done = names.filter(r => S.racks[r] && S.racks[r].status === 'done').length;
  $('#rSum').textContent = names.length ? `${done} of ${names.length} done` : '';
  $('#rackList').innerHTML = list.map(r => {
    const R = S.racks[r] || {}, s = st[r], status = R.status || (s ? 'counting' : '');
    return `<li><button type="button" class="grow rk" data-rack="${esc(r)}"><b>${esc(r)}</b>${r === S.zone ? ' <span class="pill">you are here</span>' : ''}<br><span class="mute">${R.who ? esc(R.who) : 'Unassigned'}${s ? ` · ${s.skus.size} SKUs · ${s.n} scans` : ''}</span></button><span class="pill st-${status || 'open'}">${ST[status]}</span></li>`;
  }).join('') || `<li class="mute">${names.length ? 'No racks assigned to you.' : 'No racks yet. Add them here, or pick a rack on the Count screen.'}</li>`;
}
$('#rMine').onchange = renderRacks;
$('#rackList').onclick = e => { const b = e.target.closest('[data-rack]'); if (b) rackDialog(b.dataset.rack); };
$('#rAdd').onclick = async () => {
  const d = await ask(`<b>Add racks</b><p class="mute">Separate with commas. Ranges work: <span class="mono">1-12</span>, <span class="mono">A1-A8</span>.</p><input id="raNew" placeholder="e.g. 1-12, Cold room" autocomplete="off">`, {ok: 'Add'});
  if (!d) return;
  const add = parseRacks($('#raNew').value).filter(r => !S.racks[r]);
  for (const r of add) setRack(r, {who: '', status: ''});
  renderRacks(); toast(`${add.length} racks added`);
};

/* ---------- overview: what's counted and what's missing ---------- */
function teamTotals() {
  const tot = {}, racks = {};
  for (const e of teamEvents()) { const s = skuOf(e); tot[s] = (tot[s] || 0) + e.q; if (e.zone) (racks[s] = racks[s] || new Set()).add(e.zone); }
  return {tot, racks};
}
function renderItems() {
  const o = S.ov;
  if (S.blind && o.st === 'var') o.st = 'counted';
  $('#oSt').value = o.st; $('#oStock').checked = o.stock; $('#oVar').classList.toggle('hide', S.blind);
  const rs = rackNames();
  $('#oRack').innerHTML = `<option value="*">All racks</option>` + rs.map(r => `<option value="${esc(r)}">Rack ${esc(r)}</option>`).join('');
  $('#oRack').value = rs.includes(o.rack) ? o.rack : '*';
  $('#oRack').classList.toggle('hide', o.st === 'missing');
  document.querySelectorAll('#v-over .onh').forEach(x => x.classList.toggle('hide', S.blind));
  $('#oPresets').innerHTML = S.presets.map((p, i) => `<span class="chip${p.q === o.q && p.st === o.st ? ' on' : ''}"><button type="button" data-pi="${i}">${esc(p.name)}</button><button type="button" data-px="${i}" aria-label="Remove ${esc(p.name)}">×</button></span>`).join('') + `<button type="button" class="chip add" id="oSave">+ Save filter</button>`;
  if (!S.items) { $('#oProg').innerHTML = ''; $('#oRows').innerHTML = `<tr><td colspan="4" class="mute">Load the worksheet under Setup, or join a synced count, to see what's missing.</td></tr>`; return; }
  const {tot, racks} = teamTotals();
  const words = o.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const scope = S.order.filter(s => {
    if (o.stock && !(onHand(s) || 0) && !(s in tot)) return false;
    const t = (s + ' ' + S.items[s].d).toLowerCase();
    return words.every(w => t.includes(w));
  });
  const nC = scope.filter(s => s in tot).length, pct = scope.length ? Math.floor(nC / scope.length * 100) : 0;
  let list = o.st === 'missing' ? scope.filter(s => !(s in tot)) : o.st === 'counted' ? scope.filter(s => s in tot) : o.st === 'var' ? scope.filter(s => s in tot && tot[s] !== onHand(s)) : scope;
  if (o.st !== 'missing' && $('#oRack').value !== '*') list = list.filter(s => racks[s] && racks[s].has(o.rack));
  $('#oProg').innerHTML = `<div class="bar"><i style="width:${pct}%"></i></div><div class="mute">${nC} of ${scope.length} items counted (${pct}%) · <b>${scope.length - nC} missing</b>${words.length ? ` · filter "${esc(o.q.trim())}"` : ''}</div>`;
  $('#oRows').innerHTML = list.slice(0, 500).map(s => {
    const c = tot[s], oh = onHand(s);
    return `<tr data-s="${esc(s)}"><td><span class="mono">${esc(s)}</span><br><span class="mute">${esc(desc(s))}</span></td><td class="n"><b>${c == null ? '–' : fmt(c)}</b></td><td class="n onh${S.blind ? ' hide' : ''}">${oh == null ? '' : fmt(oh)}</td><td class="mute" style="font-size:12px">${racks[s] ? esc([...racks[s]].sort(natSort).join(', ')) : ''}</td></tr>`;
  }).join('') + (list.length > 500 ? `<tr><td colspan="4" class="mute">Showing 500 of ${list.length}. Narrow the filter.</td></tr>` : '') || `<tr><td colspan="4" class="mute">${o.st === 'missing' && scope.length ? 'Nothing missing here 🎉' : 'Nothing here'}</td></tr>`;
}
function renderOver() { renderRacks(); renderItems(); }
const setOv = p => { Object.assign(S.ov, p); save(); renderItems(); };
$('#oQ').value = S.ov.q;
$('#oQ').oninput = e => setOv({q: e.target.value});
$('#oSt').onchange = e => setOv({st: e.target.value});
$('#oRack').onchange = e => setOv({rack: e.target.value});
$('#oStock').onchange = e => setOv({stock: e.target.checked});
$('#oRows').onclick = e => { const tr = e.target.closest('[data-s]'); if (tr) countIt(tr.dataset.s, {manual: 1}); };
$('#oPresets').onclick = async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.pi) { const p = S.presets[+b.dataset.pi]; $('#oQ').value = p.q; return setOv({q: p.q, st: p.st, stock: p.stock}); }
  if (b.dataset.px) { S.presets.splice(+b.dataset.px, 1); save(); return renderItems(); }
  if (b.id === 'oSave') {
    if (!S.ov.q.trim()) return toast('Type a filter first, e.g. SB2');
    const d = await ask(`<b>Save this filter</b><p class="mute">Shows as a button here on this device.</p><input id="psN" value="${esc(S.ov.q.trim())}" placeholder="e.g. SB2 spare parts">`, {ok: 'Save'});
    if (d && $('#psN').value.trim()) { S.presets.push({name: $('#psN').value.trim(), q: S.ov.q, st: S.ov.st, stock: S.ov.stock}); save(); renderItems(); }
  }
};

/* ---------- my counts & export ---------- */
function renderMine() {
  const zf = $('#zoneFilter'), sel = zf.value;
  const L = liveLog();
  const zones = [...new Set(L.map(e => e.zone || ''))];
  zf.innerHTML = `<option value="*">All racks</option>` + zones.map(z => `<option value="${esc(z)}">${esc(z ? 'Rack ' + z : '(no rack)')}</option>`).join('');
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
  const data = {app: 'sb-stockcount', v: 1, dev: S.dev, who: S.name, sheet: S.meta && S.meta.title, exported: now.getTime(), aliases: S.aliases, info: S.info, racks: S.racks, log: S.log};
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
      for (const [k, v] of Object.entries(data.info || {})) if (!S.info[k]) S.info[k] = v; // pieces per carton / piece weights from other devices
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
  $('#mSheet').innerHTML = S.meta ? `<b>${esc(S.meta.file)}</b> · ${S.meta.count} items<br>${esc(S.meta.title)}` + (S.meta.sheetPath ? '' : '<br><span class="neg">This PC got the item list through sync. To download the filled worksheet, load the original NetSuite .xlsx here:</span>') : '<span class="neg">No worksheet. It is chosen when the count is started. To download a filled worksheet on this PC, load the original NetSuite .xlsx here:</span>';
  $('#mSheetIn').classList.toggle('hide', !!(S.meta && S.meta.sheetPath));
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
async function api(path, opt = {}, cn = S.sync) {
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(cn.url.replace(/\/+$/, '') + '/rest/v1/' + path, {...opt, signal: ac.signal,
      headers: {apikey: cn.key, ...(cn.key.startsWith('eyJ') ? {Authorization: 'Bearer ' + cn.key} : {}), 'Content-Type': 'application/json', ...(opt.headers || {})}});
    const txt = await r.text();
    if (!r.ok) throw new Error(`${r.status} ${txt.slice(0, 140)}`);
    return txt ? JSON.parse(txt) : null;
  } finally { clearTimeout(to); }
}
const UPSERT = {Prefer: 'resolution=merge-duplicates,return=minimal'};
const toRow = (e, c) => ({id: e.id, count_id: e.c || c, code: e.code, sku: e.sku || null, q: e.q, who: e.who, zone: e.zone || '', t: e.t, adj: !!e.adj, manual: !!e.manual, del: !!e.del, dev: S.dev, x: e.x || null});
const fromRow = r => ({id: r.id, code: r.code, sku: r.sku, q: Number(r.q), who: r.who, zone: r.zone, t: r.t, adj: r.adj, manual: r.manual, del: r.del, dev: r.dev, x: r.x || null, synced: 1});

async function syncNow() {
  if (!SY() || syncing) return renderSync();
  if (!navigator.onLine) { syncErr = ''; return renderSync(); }
  syncing = true; renderSync();
  const c = S.sync.count;
  try {
    // -1. has the count been ended (or reopened)?
    try {
      const [cr] = await api(`counts?id=eq.${enc(c)}&select=closed_at,closed_by`) || [];
      const was = !!S.closed; S.closed = cr && cr.closed_at ? {at: cr.closed_at, by: cr.closed_by || ''} : null;
      if (!was && S.closed) { if (camOn) stopCam(); toast(`Count "${c}" was ended${S.closed.by ? ' by ' + S.closed.by : ''}`); }
    } catch (e) {}
    // 0. share the worksheet's item list first, so phones get it even if a later step fails
    if (S.itemsPend && S.items && ownSheet(c)) {
      await api('counts?on_conflict=id', {method: 'POST', headers: UPSERT, body: JSON.stringify([{id: c, title: S.meta.title, file: S.meta.file, items: {order: S.order, items: S.items}}])});
      S.itemsPend = 0; S.itemsSharedAt = Date.now(); save();
    }
    // 0b. pull the item list if this device has no worksheet file of its own
    if (!ownSheet(c)) {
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
    // 1. push my unsynced scans (only those belonging to the current count)
    const pend = S.log.filter(e => !e.synced && (e.c || c) === c);
    for (let i = 0; i < pend.length; i += 500) {
      const batch = pend.slice(i, i + 500), rows = batch.map(e => toRow(e, c)), sent = rows.map(r => JSON.stringify(r));
      await api('scans?on_conflict=id', {method: 'POST', headers: UPSERT, body: JSON.stringify(rows)});
      batch.forEach((e, k) => { if (JSON.stringify(toRow(e, c)) === sent[k]) { e.synced = 1; e.c = c; } }); // changed mid-push? push again next time
      save();
    }
    // 2. push barcode links
    const ap = Object.keys(S.aliasPend).filter(k => S.aliases[k]);
    if (ap.length) { await api('aliases?on_conflict=count_id,code', {method: 'POST', headers: UPSERT, body: JSON.stringify(ap.map(code => ({count_id: c, code, sku: S.aliases[code]})))}); S.aliasPend = {}; }
    // 2b. remembered item data (shared by all counts) and racks of this count
    const ip = Object.keys(S.infoPend);
    if (ip.length) {
      const rows = ip.map(k => { const i = S.info[k] || {}; return {sku: k, per: i.per ?? null, ug: i.ug ?? null, tare: i.tare ?? null, m: i.m || null, who: i.who || S.name || null}; }), sent = rows.map(r => JSON.stringify(S.info[r.sku]));
      await api('item_info?on_conflict=sku', {method: 'POST', headers: UPSERT, body: JSON.stringify(rows)});
      rows.forEach((r, i) => { if (JSON.stringify(S.info[r.sku]) === sent[i]) delete S.infoPend[r.sku]; });
    }
    const rp = Object.keys(S.racksPend);
    if (rp.length) {
      const rows = rp.map(r => ({count_id: c, rack: r, who: (S.racks[r] || {}).who || '', status: (S.racks[r] || {}).status || ''})), sent = rows.map(r => JSON.stringify(S.racks[r.rack]));
      await api('racks?on_conflict=count_id,rack', {method: 'POST', headers: UPSERT, body: JSON.stringify(rows)});
      rows.forEach((r, i) => { if (JSON.stringify(S.racks[r.rack]) === sent[i]) delete S.racksPend[r.rack]; });
    }
    const isince = S.infoAt ? new Date(new Date(S.infoAt).getTime() - 60000).toISOString() : '1970-01-01T00:00:00Z';
    for (const r of await api(`item_info?updated_at=gt.${enc(isince)}&order=updated_at.asc&limit=10000`) || []) {
      if (!S.infoPend[r.sku]) S.info[r.sku] = {per: num(r.per), ug: num(r.ug), tare: num(r.tare), m: r.m || undefined, who: r.who || undefined};
      if (!S.infoAt || r.updated_at > S.infoAt) S.infoAt = r.updated_at;
    }
    for (const r of await api(`racks?count_id=eq.${enc(c)}&select=rack,who,status`) || []) if (!S.racksPend[r.rack]) S.racks[r.rack] = {who: r.who || '', status: r.status || ''};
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
  if (view === 'over') renderOver();
  renderLast(); renderHeader();
}
function renderSync() {
  const p = $('#syncPill');
  if (!SY()) { p.classList.add('hide'); return; }
  const n = S.log.filter(e => !e.synced && (e.c || S.sync.count) === S.sync.count).length;
  p.classList.remove('hide');
  p.dataset.s = syncing ? 'busy' : !navigator.onLine ? 'off' : syncErr ? 'err' : n ? 'wait' : 'ok';
 p.textContent = S.closed && !syncing ? `Count ended${n ? ' · ' + n + ' waiting' : ''}` : syncing ? 'Syncing…' : !navigator.onLine ? `Offline · ${n} waiting` : syncErr ? `Sync error${n ? ' · ' + n + ' waiting' : ''}` : n ? `${n} waiting` : 'Synced';
  p.title = syncErr || '';
}
$('#syncPill').onclick = () => { if (syncErr) ask(`<b>Sync error</b><p class="mute">${esc(syncErr)}</p>${/PGRST20[45]|42P01|42703|item_info|racks|'x'/.test(syncErr) ? '<p><b>The database needs updating for this app version:</b> run supabase.sql again in Supabase → SQL Editor.</p>' : ''}<p class="mute">Your scans are safe on this device and will be sent when sync works again.</p>`, {ok: '', cancel: 'Close'}); else syncNow(); };

// join code "<project>.<key>.<count>" for a normal Supabase project and publishable key; otherwise the old long code
function setupCode() {
  const m = /^https:\/\/([a-z0-9]+)\.supabase\.co\/*$/.exec(S.sync.url), k = S.sync.key;
  if (m && /^sb_publishable_[A-Za-z0-9_-]+$/.test(k)) return `${m[1]}.${k.slice(15)}.${S.sync.count}`;
  return btoa(unescape(encodeURIComponent(JSON.stringify({u: S.sync.url, k: S.sync.key, c: S.sync.count}))));
}
const SHORT_CODE = /^([a-z0-9]{8,})\.([A-Za-z0-9_-]{10,})\.(.+)$/s;
const isJoin = t => /[?&]setup=/.test(t) || SHORT_CODE.test(String(t).trim());
// accepts a short code, an old long code, or a whole invite link
function parseCode(code) {
  code = String(code || '').trim();
  const lm = /[?&]setup=([^&#\s]+)/.exec(code); if (lm) code = decodeURIComponent(lm[1]);
  const m = SHORT_CODE.exec(code);
  if (m) return {u: `https://${m[1]}.supabase.co`, k: 'sb_publishable_' + m[2], c: m[3]};
  const o = JSON.parse(decodeURIComponent(escape(atob(code))));
  if (!o.u || !o.k || !o.c) throw new Error('incomplete');
  return o;
}
function qrSvg(text) { const q = qrcode(0, 'M'); q.stringToBytes = qrcode.stringToBytesFuncs['UTF-8']; q.addData(text, 'Byte'); q.make(); return q.createSvgTag({cellSize: 4, margin: 8, scalable: true}); }
async function joinFromScan(text) {
  let o; try { o = parseCode(text); } catch (e) { return toast('Not a valid join code'); }
  if (SY() && o.c === S.sync.count && o.u === S.sync.url) return toast(`Already on count "${o.c}"`);
  if (await ask(`<b>Join count "${esc(o.c)}"?</b><p class="mute">This phone's scans will sync with everyone on that count.</p>`, {ok: 'Join'})) { applySync(o.u, o.k, o.c); toast(`Joined count "${o.c}"`); }
}
function applySync(u, k, c) {
  u = (u || '').trim(); k = (k || '').trim(); c = (c || '').trim();
  if (c !== S.sync.count) {
    if (S.sync.count) { S.racks = {}; S.racksPend = {}; } else for (const r of Object.keys(S.racks)) S.racksPend[r] = 1; // racks made before sync go to the count
    S.remote = {}; S.pullAt = null; S.itemsRemoteAt = null; S.closed = null;
    if (S.meta && !ownSheet(c)) { S.items = null; S.order = []; S.meta = null; buildCi(); } // another count's items: get this count's list instead
    if (S.items && ownSheet(c)) S.itemsPend = 1;
  }
  S.sync = {url: u, key: k, count: c};
  for (const a of Object.keys(S.aliases)) S.aliasPend[a] = 1;
  save(); renderAll(); syncNow();
}
function applyCode(code) {
  try { const o = parseCode(code); applySync(o.u, o.k, o.c); toast(`Joined count "${o.c}"`); return true; }
  catch (e) { toast('Invalid setup code'); return false; }
}
/* ---------- start a new count ---------- */
// "https://xxxx.supabase.co/rest/v1/", "xxxx.supabase.co" or just the project id → https://xxxx.supabase.co
function normUrl(u) {
  u = (u || '').trim().replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
  if (/^[a-z0-9]{15,}$/.test(u)) return `https://${u}.supabase.co`;
  if (u && !/^https?:\/\//.test(u)) u = 'https://' + u;
  return u;
}
// checks the URL, the key and that supabase.sql has been run; returns '' when all is well
async function testConn(cn) {
  if (!/^https:\/\/[^/]+$/.test(cn.url)) return 'The URL should look like https://xxxx.supabase.co (Supabase → Project Settings → API).';
  if (!cn.key) return 'Paste the publishable key (sb_publishable_…).';
  try {
    for (const q of ['counts?select=id,closed_at&limit=1', 'scans?select=x&limit=1', 'item_info?select=sku&limit=1', 'racks?select=rack&limit=1']) await api(q, {}, cn);
    return '';
  } catch (e) {
    const m = e.message || '';
    if (e.name === 'AbortError' || e instanceof TypeError) return "Can't reach that URL. Check it, and that this computer is online.";
    if (/^40[13]/.test(m) && /api key|apikey|JWT|Invalid/i.test(m)) return 'Supabase did not accept the key. Copy the publishable key again (Project Settings → API keys).';
    if (/42501|PGRST20[45]|42P01|42703/.test(m)) return 'The database is not set up for this app version. Run supabase.sql in Supabase → SQL Editor, then try again.';
    return 'Connection failed: ' + m;
  }
}
async function startCount() {
  const now = new Date(), p2 = n => String(n).padStart(2, '0');
  const suggest = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} Stock count`;
  const hasConn = !!(S.sync.url && S.sync.key), loose = S.log.filter(e => !e.c && !e.del).length;
  let file = null, warned = '';
  await ask(`<b style="font-size:18px">Start a new count</b>
    <label class="fl">Name of the count<input id="ncName" value="${esc(suggest)}" autocomplete="off"></label>
    <p class="mute" style="margin:4px 0 0">Use a new name for each stock count. Old counts stay in the database.</p>
    <label class="fl">NetSuite worksheet (.xlsx)<input type="file" id="ncFile" accept=".xlsx"></label>
    ${S.meta && S.meta.sheetPath ? `<p class="mute" style="margin:4px 0 0">Or keep the one already loaded: ${esc(S.meta.file)} (${S.meta.count} items).</p>` : ''}
    <details style="margin-top:12px"${hasConn ? '' : ' open'}><summary>Database connection${hasConn ? ' <span class="pos">· saved ✓</span>' : ''}</summary>
      <p class="mute" style="margin:6px 0 0">Set once on this computer. It only changes if you move to another Supabase project. Counters never need it: the join code carries it.</p>
      <label class="fl">Supabase project URL<input id="ncUrl" value="${esc(S.sync.url)}" placeholder="https://xxxx.supabase.co" autocomplete="off" spellcheck="false"></label>
      <label class="fl">Publishable key<input id="ncKey" value="${esc(S.sync.key)}" placeholder="sb_publishable_…" autocomplete="off" spellcheck="false"></label>
    </details>
    ${loose ? `<label class="chk mute"><input type="checkbox" id="ncLoose"> Add the ${loose} scans already on this device (not part of any count) to this count</label>` : ''}
    <div id="ncMsg" class="mute" style="margin-top:8px"></div>`,
    {ok: 'Start count', focus: false, onOpen: () => {
      $('#ncFile').onchange = e => { file = e.target.files[0] || null; };
      $('#dlgBody').oninput = () => { warned = ''; $('#dlgOk').textContent = 'Start count'; };
    }, onOk: async () => {
      const msg = (t, bad = true) => { $('#ncMsg').textContent = t; $('#ncMsg').classList.toggle('neg', bad); };
      const name = $('#ncName').value.trim(), cn = {url: normUrl($('#ncUrl').value), key: $('#ncKey').value.trim()};
      if (!name) return msg('Give the count a name.'), false;
      if (!file && !(S.meta && S.meta.sheetPath) && warned !== 'nofile') { warned = 'nofile'; $('#dlgOk').textContent = 'Start without worksheet'; return msg('No worksheet chosen. Counters will not see item names or what is missing. Choose one, or press again to start without.'), false; }
      msg('Checking the connection…', false);
      const err = await testConn(cn);
      if (err) { if (!$('#dlgBody details').open) $('#dlgBody details').open = true; return msg(err), false; }
      if (warned !== 'exists:' + name) {
        const ex = await api(`counts?id=eq.${enc(name)}&select=id`, {}, cn).catch(() => []), sc = await api(`scans?count_id=eq.${enc(name)}&select=id&limit=1`, {}, cn).catch(() => []);
        if ((ex && ex.length) || (sc && sc.length)) { warned = 'exists:' + name; $('#dlgOk').textContent = 'Continue that count'; return msg(`A count called "${name}" already exists. Press again to continue it, or change the name to start a fresh one.`), false; }
      }
      if (file && !(await loadSheet(file, {forCount: name}))) return msg('The worksheet could not be read.'), false;
      if (!file && S.meta && S.meta.sheetPath) S.meta.forCount = name; // keep the loaded worksheet for this count
      if (!(loose && $('#ncLoose') && $('#ncLoose').checked)) for (const e of S.log) if (!e.c) e.c = '(no count)'; // keep earlier loose scans out of this count
      S.sync = {...S.sync, url: cn.url, key: cn.key};
      applySync(cn.url, cn.key, name);
      if (warned === 'exists:' + name) setClosed(false, true); // continuing an ended count reopens it
      return true;
    }}).then(d => { if (d) setTimeout(() => { toast(`Count "${S.sync.count}" started`); $('#syCopy').click(); }, 300); });
}
async function setClosed(on, quiet) {
  const c = S.sync.count;
  try {
    await api('counts?on_conflict=id', {method: 'POST', headers: UPSERT, body: JSON.stringify([{id: c, closed_at: on ? new Date().toISOString() : null, closed_by: on ? S.name || '?' : null}])});
    S.closed = on ? {at: new Date().toISOString(), by: S.name || ''} : null; save();
    if (on && camOn) stopCam();
    if (!quiet) toast(on ? `Count "${c}" ended` : `Count "${c}" reopened`);
    renderAll(); return '';
  } catch (e) { return /42703|closed_at/.test(e.message) ? 'The database needs updating first: run supabase.sql in Supabase → SQL Editor.' : (e.name === 'AbortError' || e instanceof TypeError) ? 'No connection. Try again when online.' : e.message; }
}
async function endCount() {
  if (!SY()) return;
  await syncNow(); // send this device's last scans first
  const n = S.log.filter(e => !e.synced && (e.c || S.sync.count) === S.sync.count).length;
  await ask(`<b style="font-size:18px">End count "${esc(S.sync.count)}"?</b>
    <p class="mute">Every phone stops accepting scans for this count as soon as it has signal. Nothing is deleted: you can still review and download the filled worksheet under Merge, and reopen the count if you ended it by mistake.</p>
    <p class="mute">Phones that are offline right now send the scans they already made when they get signal again.</p>
    ${n ? `<p class="neg">${n} scans on this device haven't synced yet. They will be sent when sync works.</p>` : ''}
    <div id="ecMsg" class="neg"></div>`,
    {ok: 'End count', focus: false, onOk: async () => { const err = await setClosed(true); if (err) $('#ecMsg').textContent = err; return !err; }});
}
async function leaveCount() {
  const c = S.sync.count, n = S.log.filter(e => !e.synced && (e.c || c) === c).length;
  if (!(await ask(`<b>Leave count "${esc(c)}"?</b><p class="mute">This device stops syncing with it. Your scans stay under My counts.</p>${n ? `<p class="neg">${n} scans haven't synced yet and won't be sent unless you rejoin.</p>` : ''}`, {ok: 'Leave'}))) return;
  S.sync = {url: S.sync.url, key: S.sync.key, count: ''}; S.closed = null; save(); renderAll(); toast('Left the count');
}
$('#endCount').onclick = endCount;
$('#reopenCount').onclick = async () => { const err = await setClosed(false); if (err) ask(`<b>Couldn't reopen</b><p class="mute">${esc(err)}</p>`, {ok: '', cancel: 'Close'}); };
$('#leaveCount').onclick = leaveCount;
$('#endedLeave').onclick = leaveCount;
$('#startCount').onclick = startCount;
$('#ncStart').onclick = startCount;
$('#ncJoin').onclick = () => { go('setup'); $('#syScan').click(); };
$('#sySave').onclick = () => applySync(normUrl($('#syUrl').value), $('#syKey').value, $('#syCount').value);
$('#syApply').onclick = () => { if (applyCode($('#syCode').value)) $('#syCode').value = ''; };
$('#syCopy').onclick = async () => {
  if (!SY()) return toast('Set up sync first');
  const code = setupCode(), link = location.origin + location.pathname + '?setup=' + enc(code);
  const copy = (t, what) => navigator.clipboard ? navigator.clipboard.writeText(t).then(() => toast(what + ' copied'), () => toast('Copy failed: select and copy by hand')) : toast('Select and copy by hand');
  await ask(`<b>Invite to count "${esc(S.sync.count)}"</b>
    <p class="mute">In the app: <b>Setup → Scan join code</b> and point the camera at this. A phone's normal camera opens the link instead.</p>
    <div class="qr">${qrSvg(link)}</div>
    <label class="fl">Code (or type it under Setup → Join)<input id="cde" readonly value="${esc(code)}"></label>
    <div class="row" style="margin-top:10px"><button type="button" id="cpLink" class="grow">Copy link</button><button type="button" id="cpCode" class="grow">Copy code</button>${navigator.share ? '<button type="button" id="shLink" class="grow">Share…</button>' : ''}</div>`,
    {ok: '', cancel: 'Close', focus: false, onOpen: () => {
      $('#cpLink').onclick = () => copy(link, 'Link');
      $('#cpCode').onclick = () => copy(code, 'Code');
      if ($('#shLink')) $('#shLink').onclick = () => navigator.share({title: 'SB Stock Count', text: `Join count "${S.sync.count}"`, url: link}).catch(() => {});
      $('#cde').onfocus = e => e.target.select();
    }});
};
$('#syScan').onclick = () => { go('count'); if (!camOn) startCam(); toast('Point the camera at the join QR code'); };
window.addEventListener('online', syncNow);
window.addEventListener('offline', renderSync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
setInterval(syncNow, 15000);

/* ---------- setup ---------- */
$('#blind').checked = S.blind; $('#beep').checked = S.beep;
$('#blind').onchange = e => { S.blind = e.target.checked; save(); renderAll(); };
$('#beep').onchange = e => { S.beep = e.target.checked; save(); };
$('#camZoom').value = String(S.zoom); $('#camSize').value = S.camH;
$('#camZoom').onchange = e => { S.zoom = +e.target.value; save(); applyCam(); };
$('#camSize').onchange = e => { S.camH = e.target.value; save(); applyCamSize(); };
$('#camSel').onchange = e => { S.camId = e.target.value; save(); toast('Lens changed. It is used the next time you start the camera.'); };
function renderInfo() {
  const q = $('#infoQ').value.trim().toLowerCase();
  const ks = Object.keys(S.info).filter(k => (S.info[k].per || S.info[k].ug) && (!q || (k + ' ' + desc(k)).toLowerCase().includes(q))).sort(natSort);
  $('#infoList').innerHTML = ks.slice(0, 200).map(k => { const i = S.info[k]; return `<li><div class="grow"><span class="mono">${esc(k)}</span><br><span class="mute">${[i.per ? fmt(i.per) + ' per carton' : '', i.ug ? fmt(i.ug) + ' g per piece' + (i.tare ? ', bag ' + fmt(i.tare) + ' g' : '') : ''].filter(Boolean).join(' · ')}</span></div><button data-ik="${esc(k)}">Edit</button></li>`; }).join('') || '<li class="mute">Nothing yet. Filled in the first time someone counts by carton or weight.</li>';
}
$('#infoQ').oninput = renderInfo;
$('#infoList').onclick = async e => {
  const b = e.target.closest('[data-ik]'); if (!b) return;
  const k = b.dataset.ik, i = S.info[k] || {};
  const d = await ask(`<b>${esc(k)}</b><p class="mute">${esc(desc(k))}</p><label class="fl">Pieces per carton<input id="ieP" inputmode="decimal" value="${dv(i.per)}"></label><div class="g2"><label class="fl">One piece weighs (g)<input id="ieU" inputmode="decimal" value="${dv(i.ug)}"></label><label class="fl">Bag / box (g)<input id="ieT" inputmode="decimal" value="${dv(i.tare)}"></label></div><p class="mute">Leave a field empty to forget it.</p>`, {ok: 'Save'});
  if (!d) return;
  S.info[k] = {...i, per: num($('#ieP').value), ug: num($('#ieU').value), tare: num($('#ieT').value), who: S.name}; S.infoPend[k] = 1;
  save(); renderInfo(); syncSoon();
};
function renderSetup() {
  const share = !SY() ? '' : S.meta && S.meta.sheetPath ? (S.itemsPend ? `<br><span class="neg">Not shared with the team yet: waiting for sync${syncErr ? ' (sync error, tap the status at the top)' : ''}.</span>` : `<br><span class="pos">Shared with everyone on count "${esc(S.sync.count)}".</span>`) : S.meta ? `<br><span class="pos">Received from count "${esc(S.sync.count)}".</span>` : '';
  $('#sheetInfo').innerHTML = (S.meta ? `Worksheet: <b>${esc(S.meta.file)}</b> · ${S.meta.count} items${S.meta.dup ? `, <span class="neg">${S.meta.dup} duplicate SKUs ignored</span>` : ''}` : SY() ? `Worksheet not received yet. It arrives by itself once the PC that started "${esc(S.sync.count)}" shows Synced.${syncErr ? ' <span class="neg">Sync error on this device: tap the status at the top.</span>' : ''}` : '') + (S.meta ? share : '');
  renderCamInfo(); listCams();
  const a = Object.entries(S.aliases);
  renderInfo();
  $('#aliasList').innerHTML = a.length ? a.map(([c, s]) => `<li><span class="mono grow">${esc(c)} → ${esc(s)}</span><button data-rma="${esc(c)}">Remove</button></li>`).join('') : '<li class="mute">None</li>';
  $('#syUrl').value = S.sync.url; $('#syKey').value = S.sync.key; $('#syCount').value = S.sync.count;
  const tm = t => new Date(t).toLocaleString('da-DK', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
  $('#syState').innerHTML = !SY() ? 'Not in a count: scans stay on this device until exported.' : S.closed ? `Count <b>"${esc(S.sync.count)}"</b> <span class="neg">ended</span>${S.closed.by ? ' by ' + esc(S.closed.by) : ''} · ${tm(S.closed.at)}` : `Counting on <b>"${esc(S.sync.count)}"</b> · synced with the team`;
  $('#syCopy').classList.toggle('hide', !SY() || !!S.closed);
  $('#endCount').classList.toggle('hide', !SY() || !!S.closed);
  $('#reopenCount').classList.toggle('hide', !ended());
  $('#leaveCount').classList.toggle('hide', !SY());
  $('#appInfo').textContent = `Version ${VERSION} · device ${S.dev} · ${S.log.length} scans stored · ${navigator.onLine ? 'online' : 'offline'}`;
}
$('#aliasList').onclick = e => { const b = e.target.closest('[data-rma]'); if (b) { delete S.aliases[b.dataset.rma]; for (const x of S.log) x.sku = resolve(x.code); save(); renderAll(); } };

/* ---------- nav ---------- */
let view = 'count';
function go(v) {
  view = v;
  for (const s of ['count', 'over', 'list', 'merge', 'setup']) $('#v-' + s).classList.toggle('hide', s !== v);
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  if (v !== 'count' && camOn) stopCam();
  renderAll(); window.scrollTo(0, 0);
}
window.go = go;
document.querySelector('nav').onclick = e => { const b = e.target.closest('[data-v]'); if (b) go(b.dataset.v); };
function renderAll() {
  renderHeader(); renderRecent(); renderLast(); renderSync();
  if (view === 'over') renderOver();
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
