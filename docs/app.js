/* Content audit dashboard. No build step, no libraries. */
{
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'team';
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};

const WORDS = ['', 'Poor', 'Weak', 'OK', 'Good', 'Great'];
const LABEL = { Keep: 'Keep', Update: 'Update', Remove: 'Remove', Check: 'Check URL', Rate: 'Not rated yet' };
const STAGES = [['seed', 'Seed'], ['sprout', 'Sprouting'], ['bud', 'Budding'], ['bloom', 'In bloom']];
const GROW = ['still a seed', 'sprouting', 'budding'];
const stageOf = (done, n) => !n || !done ? 0 : done >= n ? 3 : done / n >= .5 ? 2 : 1;
const CHEERS = {
  Keep: ['Healthy. Leave it be.', 'One less thing to fix.'],
  Update: ['Needs a little pruning.', 'Good roots, needs some work.'],
  Remove: ['Weeded out. Fewer pages, clearer site.', 'Making room to grow.'],
  Check: ['Flagged to check.'],
  Rate: ['Saved. Rate a few more quality checks to get a recommendation.']
};
const MODES = { auto: 'Automatic', partial: 'Partly automatic', manual: 'Your call' };
const KEY = 'contentAudit.reviews.v1';
const DEFAULT_H = [{"key": "relevant", "name": "Relevant", "question": "Does it need to exist? Does it meet user needs, fit the context and feel credible for the organisation?", "mode": "manual", "help": "Your call. If analytics are loaded, you'll see a suggestion based on traffic and engagement."}, {"key": "errorFree", "name": "Error-free", "question": "Is the content free from typos, broken links, cut-off text, and missing images?", "mode": "auto", "help": "Checked automatically: broken links, missing images, repeated words, common misspellings, placeholder and cut-off text."}, {"key": "informative", "name": "Informative", "question": "Is it reliable, accurate, up-to-date, detailed enough, trustworthy?", "mode": "partial", "help": "Partly automatic: how long since it was last edited, thin content and old dates. Accuracy needs a human."}, {"key": "structured", "name": "Structured", "question": "Is it organised in a way that makes it easy to scan? Are there clear headers, short paragraphs, and bullet points?", "mode": "auto", "help": "Checked automatically: one H1, heading order, text between headings, paragraph length and lists."}, {"key": "toneOfVoice", "name": "Tone of voice", "question": "Does it use consistent style, voice, and messaging? Is it free from jargon? Is it engaging?", "mode": "partial", "help": "Partly automatic: jargon list, passive voice, talking to 'you'. Check it against your TOV checker too."}, {"key": "accessible", "name": "Accessible and inclusive", "question": "Is it concise, easy to understand and does it follow our accessibility guidelines?", "mode": "auto", "help": "Checked automatically: reading ease, sentence length, image alt text, vague link text, page language."}, {"key": "actionable", "name": "Actionable", "question": "Is there a clear, appropriate next step?", "mode": "partial", "help": "Partly automatic: looks for links, buttons and forms that tell people what to do next. You decide if it's the right step."}];
const SITEMAP_COLS = {"url": ["page"], "lastEdited": ["last edited"], "publishing": ["responsible for publishing"], "editing": ["responsible for editing"], "tracking": ["responsible for tracking"], "removed": ["deleted, archived or changed url"]};
const MAP_KEY = 'contentAudit.siteMap.v1';
const TOV_KEY = 'contentAudit.toneOfVoice.v1';
const DEFAULT_VERDICT = { removeIfRelevantAtOrBelow: 1, removeBelowPercent: 40, keepAtOrAbovePercent: 80, updateIfAnyHeuristicAtOrBelow: 2 };

let data = { pages: [], heuristics: [], verdict: DEFAULT_VERDICT };
let reviews = store.get(KEY, {});
const PAGE_SIZE = 50;
let ui = { view: '', team: 'all', filter: 'all', q: '', sort: 'score', shown: PAGE_SIZE, open: -1, active: 0, list: [] };
let H = [];

/* ---------- scoring ---------- */
const rev = url => reviews[url] || {};
function rating(p, key) {
  const r = rev(p.url).ratings?.[key];
  if (r) return { v: r, mine: true };
  const a = p.heuristics?.[key]?.auto;
  return { v: a ?? null, mine: false };
}
function score(p) {
  const r = rev(p.url), V = { ...DEFAULT_VERDICT, ...data.verdict };
  if (p.error) return { total: null, pct: null, verdict: r.verdict || 'Check', provisional: !r.reviewed, rated: 0 };
  let total = 0, rated = 0, low = false, missing = false;
  for (const h of H) {
    const { v } = rating(p, h.key);
    if (v == null) { missing = true; continue; }
    total += v; rated++;
    if (v <= V.updateIfAnyHeuristicAtOrBelow) low = true;
  }
  const pct = rated ? Math.round(total / (rated * 5) * 100) : null;
  const relevant = rating(p, 'relevant').v;
  let verdict;
  if (relevant != null && relevant <= V.removeIfRelevantAtOrBelow) verdict = 'Remove';
  else if (pct != null && pct < V.removeBelowPercent) verdict = 'Remove';
  else if (pct != null && pct >= V.keepAtOrAbovePercent && !low) verdict = 'Keep';
  else verdict = 'Update';
  if (rated < Math.ceil(H.length / 2)) verdict = 'Rate';
  return { total, max: H.length * 5, rated, pct, verdict: r.verdict || verdict, auto: verdict, provisional: !r.reviewed || missing };
}

/* ---------- saving ---------- */
let saveT;
function touch(url, fn) {
  const r = reviews[url] || (reviews[url] = {});
  fn(r); r.updatedAt = new Date().toISOString();
  clearTimeout(saveT); saveT = setTimeout(() => store.set(KEY, reviews), 250);
}

/* ---------- data loading ---------- */
let checked = { pages: [] };
async function boot() {
  try {
    const res = await fetch('data/audit.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status);
    checked = await res.json();
  } catch { checked = { pages: [], heuristics: DEFAULT_H }; }
  const saved = store.get(MAP_KEY, null);
  if (saved?.pages?.length) {
    applySiteMap(saved, false);
  }
  else {
    setData(checked);
    if (!checked.pages.length) $('#hero-meta').textContent = 'No pages yet. Choose Upload site map to start.';
  }
  try {
    const res = await fetch('data/reviews.json', { cache: 'no-store' });
    if (res.ok) mergeReviews((await res.json()).reviews || {}, false);
  } catch {}
}
function setData(d) {
  data = d; data.verdict = { ...DEFAULT_VERDICT, ...(d.verdict || {}) };
  H = d.heuristics?.length ? d.heuristics : DEFAULT_H;
  if (d.generated) {
    const when = new Date(d.generated).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
    $('#hero-meta').textContent = `Automatic checks last run ${when}${d.spellcheck ? '' : ' (spellcheck was off)'}.`;
    $('#foot-source').textContent = `Site map: ${d.source || ''}`;
  }
  if (d.sample) $('#hero-meta').textContent = 'The tool will show sample pages from a made-up charity until you upload your site map.';
  if (d.uploaded) {
    const n = d.pages.filter(p => p.unchecked).length;
    const when = new Date(d.uploaded.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const src = `your uploaded site map, ${d.uploaded.name}`;
    $('#hero-meta').textContent = `Using ${src}: ${d.pages.length} pages${n ? `, ${n} not checked automatically yet` : ''}.`;
    $('#foot-source').textContent = `Site map: ${d.uploaded.name}, uploaded ${new Date(d.uploaded.at).toLocaleDateString('en-GB')}`;
  }
  applyTov(); renderHow(); route();
}
/* ---------- tone of voice ---------- */
let tov = store.get(TOV_KEY, null), pageText = null;
function tovFromRows(rows, kind) {
  if (!rows.length) return [];
  const h = rows[0].map(c => String(c || '').trim().toLowerCase());
  if (kind === 'principles') {
    const ip = Math.max(0, h.findIndex(c => /principle|value|trait|name/.test(c))), iq = h.findIndex(c => /check|question|means|descri|how/.test(c));
    return rows.slice(1).filter(r => String(r[ip] || '').trim()).map(r => ({ name: String(r[ip]).trim(), check: iq > -1 ? String(r[iq] || '').trim() : '' }));
  }
  const ia = Math.max(0, h.findIndex(c => /avoid|^words?$|phrase|don/.test(c))), iu = h.findIndex(c => /instead|^use|^do$|prefer|replace/.test(c));
  return rows.slice(1).filter(r => String(r[ia] || '').trim()).map(r => ({ avoid: String(r[ia]).trim(), use: iu > -1 ? String(r[iu] || '').trim() : '' }));
}
async function readTov(f) {
  if (/\.(xlsx|xlsm)$/i.test(f.name)) {
    const sheets = await readXlsx(await f.arrayBuffer());
    const w = sheets.find(x => /avoid|word/i.test(x.name)), p = sheets.find(x => /principle|value|tone|trait/i.test(x.name));
    return { words: tovFromRows((w || sheets.find(x => x !== p && !/how to/i.test(x.name)) || { rows: [] }).rows, 'words'), principles: p ? tovFromRows(p.rows, 'principles') : [] };
  }
  const rows = parseCSV(await f.text()), head = (rows[0] || []).join(' ').toLowerCase();
  return /principle/.test(head) ? { words: [], principles: tovFromRows(rows, 'principles') } : { words: tovFromRows(rows, 'words'), principles: [] };
}
async function applyTov() {
  if (tov?.words?.length && !pageText) {
    try { const r = await fetch('data/text.json', { cache: 'no-store' }); pageText = r.ok ? await r.json() : {}; } catch { pageText = {}; }
  }
  let checked = 0;
  for (const p of data.pages) {
    const t = p.heuristics?.toneOfVoice; if (!t || p.unchecked) continue;
    if (!p._tone0) p._tone0 = JSON.parse(JSON.stringify(t));
    const o = p._tone0, text = pageText?.[p.url];
    if (!tov?.words?.length || o.base == null || text == null) { p.heuristics.toneOfVoice = JSON.parse(JSON.stringify(o)); continue; }
    const low = text.toLowerCase(), esc2 = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = tov.words.filter(w => new RegExp(`\\b${esc2(w.avoid.toLowerCase())}\\b`).test(low));
    const issues = o.issues.slice(o.wordIssues ? 1 : 0), recs = o.recommendations.slice(o.wordIssues ? 1 : 0);
    if (found.length) {
      issues.unshift('Words to avoid: ' + found.slice(0, 8).map(w => w.avoid).join(', '));
      const swaps = found.filter(w => w.use).slice(0, 5).map(w => `“${w.avoid}” for “${w.use}”`);
      recs.unshift(swaps.length ? `Swap ${swaps.join(', ')}.` : 'Swap these for words from your tone of voice.');
    }
    p.heuristics.toneOfVoice = { ...o, issues, recommendations: recs, auto: Math.max(1, Math.min(5, Math.round(5 - o.base - Math.min(2, .5 * found.length)))),
      evidence: [`Checked against your tone of voice: ${found.length} ${found.length === 1 ? 'word' : 'words'} to avoid found`, ...o.evidence] };
    checked++;
  }
  renderTov(checked);
  if (ui.view) render();
}
function renderTov(checked) {
  const st = $('#tov-status'); if (!st) return;
  $('#tov-remove').hidden = !tov;
  if (!tov) { st.textContent = 'Using the built-in jargon list.'; return; }
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const parts = [tov.words.length && n(tov.words.length, 'word to avoid', 'words to avoid'), tov.principles.length && n(tov.principles.length, 'principle', 'principles')].filter(Boolean).join(' and ');
  const noText = tov.words.length && checked === 0 && data.pages.some(p => !p.unchecked);
  st.textContent = `Using ${tov.name}: ${parts}.` + (noText ? ' Run the automatic checks again to check your words on every page.' : '');
}
function tovPrompts() {
  if (!tov?.principles?.length) return '';
  return `<div class="tov-p"><p>Check it against your tone of voice</p><ul>${tov.principles.map(x => `<li><b>${esc(x.name)}</b>${x.check ? `: ${esc(x.check)}` : ''}</li>`).join('')}</ul></div>`;
}

/* ---------- uploaded site maps ---------- */
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',' || c === '\t') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
const findCol = (hdr, keys) => hdr.findIndex(h => { const x = String(h || '').replace(/\s+/g, ' ').trim().toLowerCase(); return keys.some(k => x.startsWith(k) || x.includes(k)); });
const normUrl = u => { try { const x = new URL(u.trim()); return x.hostname.replace(/^www\./, '').toLowerCase() + x.pathname.replace(/\/$/, ''); } catch { return u.trim(); } };
function readSiteMap(input) {
  const rows = Array.isArray(input) ? input : parseCSV(input), C = SITEMAP_COLS;
  let hi = rows.findIndex(r => findCol(r, C.tracking) > -1 && findCol(r, C.url) > -1);
  if (hi < 0) hi = rows.findIndex(r => findCol(r, C.url) > -1);
  if (hi < 0) throw new Error('no-header');
  const hdr = rows[hi], idx = Object.fromEntries(Object.entries(C).map(([k, v]) => [k, findCol(hdr, v)]));
  const out = [], seen = new Set();
  for (const r of rows.slice(hi + 1)) {
    const cell = k => idx[k] > -1 ? String(r[idx[k]] ?? '').trim() : '';
    const url = cell('url');
    if (!/^https?:\/\//i.test(url) || cell('removed') || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, lastEdited: excelDate(cell('lastEdited')), publishing: cell('publishing'), editing: cell('editing'), tracking: cell('tracking') || 'Unassigned' });
  }
  return out;
}
function excelDate(v) {
  if (!/^\d{5}(\.\d+)?$/.test(v)) return v;
  const d = new Date(Math.round((+v - 25569) * 864e5));
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
}
/* Minimal .xlsx reader: unzip with the browser's own decompressor, then read the sheet XML. */
async function unzip(buf) {
  const v = new DataView(buf), u8 = new Uint8Array(buf), files = {};
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not-zip');
  let p = v.getUint32(eocd + 16, true);
  const n = v.getUint16(eocd + 10, true), dec = new TextDecoder();
  for (let k = 0; k < n; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('bad-zip');
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nl));
    files[name] = { method, size, off };
    p += 46 + nl + xl + cl;
  }
  return async name => {
    const f = files[name]; if (!f) return null;
    const start = f.off + 30 + v.getUint16(f.off + 26, true) + v.getUint16(f.off + 28, true);
    const raw = u8.subarray(start, start + f.size);
    if (f.method === 0) return dec.decode(raw);
    if (f.method !== 8) throw new Error('zip-method');
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return await new Response(stream).text();
  };
}
async function readXlsx(buf) {
  const get = await unzip(buf), xml = t => new DOMParser().parseFromString(t, 'application/xml');
  const tags = (el, t) => [...el.getElementsByTagNameNS('*', t)];
  const wb = await get('xl/workbook.xml'); if (!wb) throw new Error('not-xlsx');
  const rels = xml(await get('xl/_rels/workbook.xml.rels') || '<r/>'), target = {};
  for (const r of tags(rels, 'Relationship')) target[r.getAttribute('Id')] = r.getAttribute('Target');
  const ssText = await get('xl/sharedStrings.xml');
  const shared = ssText ? tags(xml(ssText), 'si').map(si => tags(si, 't').map(t => t.textContent).join('')) : [];
  const col = ref => { let n = 0; for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  const sheets = [];
  for (const sh of tags(xml(wb), 'sheet')) {
    const rid = sh.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') || sh.getAttribute('r:id');
    let path = target[rid] || ''; path = path.startsWith('/') ? path.slice(1) : 'xl/' + path.replace(/^\.\//, '');
    const text = await get(path); if (!text) continue;
    const rows = [];
    for (const row of tags(xml(text), 'row')) {
      const r = [], ri = +(row.getAttribute('r') || rows.length + 1) - 1;
      for (const c of tags(row, 'c')) {
        const t = c.getAttribute('t'), vEl = tags(c, 'v')[0];
        let val = t === 'inlineStr' ? tags(c, 't').map(x => x.textContent).join('') : vEl ? vEl.textContent : '';
        if (t === 's') val = shared[+val] ?? '';
        if (t === 'b') val = val === '1' ? 'TRUE' : 'FALSE';
        r[c.getAttribute('r') ? col(c.getAttribute('r')) : r.length] = val;
      }
      rows[ri] = Array.from(r, x => x ?? '');
    }
    sheets.push({ name: sh.getAttribute('name') || '', rows: Array.from(rows, x => x ?? []) });
  }
  return sheets;
}
async function readUpload(f) {
  if (/\.xls$/i.test(f.name)) throw new Error('old-xls');
  if (/\.(xlsx|xlsm)$/i.test(f.name)) {
    const sheets = await readXlsx(await f.arrayBuffer());
    sheets.sort((a, b) => /live site map/i.test(b.name) - /live site map/i.test(a.name));
    for (const sh of sheets) { let pages = []; try { pages = readSiteMap(sh.rows); } catch {} if (pages.length) return { pages, sheet: sh.name }; }
    return { pages: [] };
  }
  return { pages: readSiteMap(await f.text()) };
}
function titleFromUrl(u) {
  try { const seg = new URL(u).pathname.split('/').filter(Boolean); const t = (seg.pop() || 'Home').replace(/[-_]+/g, ' ').replace(/\.\w+$/, ''); return t.charAt(0).toUpperCase() + t.slice(1); } catch { return u; }
}
function ageCheck(lastEdited) {
  const t = dateVal(lastEdited);
  if (t >= 9e15) return { auto: null, evidence: ['No last edited date in the site map'], issues: [], recommendations: [] };
  const months = Math.round((Date.now() - t) / (30.44 * 864e5));
  const pen = months > 36 ? 2.5 : months > 24 ? 1.5 : months > 12 ? 1 : 0;
  return { auto: Math.max(1, Math.min(5, Math.round(5 - pen))), evidence: [`Last edited ${months} months ago (site map)`, 'Accuracy and detail not checked yet'],
    issues: months > 12 ? [`Not edited for ${months} months`] : [], recommendations: months > 12 ? ['Check facts, figures and links are still current, then republish.'] : [] };
}
function applySiteMap(m, announce = true) {
  const known = new Map(checked.pages.map(p => [normUrl(p.url), p]));
  let reused = 0;
  const pages = m.pages.map(row => {
    const old = known.get(normUrl(row.url));
    if (old) { reused++; return { ...old, ...row }; }
    const path = (() => { try { return new URL(row.url).pathname.split('/').filter(Boolean)[0] || ''; } catch { return ''; } })();
    const heur = {};
    for (const h of DEFAULT_H) heur[h.key] = { auto: null, mode: h.mode, evidence: ['Not checked automatically yet'], issues: [], recommendations: [] };
    heur.informative = { ...ageCheck(row.lastEdited), mode: 'partial' };
    return { ...row, title: titleFromUrl(row.url), type: path ? path.replace(/-/g, ' ').replace(/^./, c => c.toUpperCase()) : 'Home', heuristics: heur, unchecked: true };
  });
  setData({ ...checked, sample: false, pages, heuristics: checked.heuristics?.length ? checked.heuristics : DEFAULT_H, uploaded: { name: m.name, at: m.at } });
  if (announce) toast(`Loaded ${pages.length} pages across ${new Set(pages.map(p => p.tracking)).size} teams${reused ? `. ${reused} already checked` : ''}.`);
}
function mergeReviews(incoming, preferIncoming) {
  let n = 0;
  for (const [url, r] of Object.entries(incoming)) {
    const mine = reviews[url];
    if (!mine || preferIncoming || (r.updatedAt || '') > (mine.updatedAt || '')) { reviews[url] = r; n++; }
  }
  store.set(KEY, reviews); render();
  return n;
}

/* ---------- teams + routing ---------- */
const teams = () => {
  const m = new Map();
  for (const p of data.pages) m.set(p.tracking || 'Unassigned', (m.get(p.tracking || 'Unassigned') || 0) + 1);
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
};
const teamPages = () => ui.team === 'all' ? data.pages : data.pages.filter(p => slug(p.tracking || 'Unassigned') === ui.team);
function route() {
  const h = location.hash.slice(1) || 'dashboard';
  const view = h === 'results' || h.startsWith('team-') ? 'results' : h === 'how-it-works' || h === 'tone-of-voice' ? 'how' : h === 'get-started' ? 'start' : 'dashboard';
  ui.team = h.startsWith('team-') ? h.slice(5) : 'all';
  if (view !== ui.view) { ui.view = view; scrollTo(0, 0); }
  ['dashboard', 'start', 'results', 'how'].forEach(v => { $(`#view-${v}`).hidden = v !== view; });
  $$('.nav a').forEach(a => a.dataset.view === view ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  document.title = { dashboard: 'Content audit', start: 'Get started · Content audit', results: 'Audit results · Content audit', how: 'How it works · Content audit' }[view];
  ui.shown = PAGE_SIZE; render();
  if (h === 'tone-of-voice') requestAnimationFrame(() => $('#tone-of-voice').scrollIntoView());
}
addEventListener('hashchange', route);

/* ---------- rendering ---------- */
function render() {
  renderTabs(); renderTally(); renderTeamCards(); renderTeam(); renderList();
}
function renderTabs() {
  const all = data.pages.length;
  const tabs = [['all', 'All teams', all, data.pages], ...teams().map(([t, n]) => [slug(t), t, n, data.pages.filter(p => (p.tracking || 'Unassigned') === t)])];
  $('#tabs').innerHTML = tabs.map(([s, name, n, ps]) => {
    const done = ps.filter(p => rev(p.url).reviewed).length;
    return `<a class="tab" role="tab" href="#${s === 'all' ? 'results' : 'team-' + s}" aria-selected="${ui.team === s}">${esc(name)} <span class="count" aria-label="${done} of ${n} reviewed">${done}/${n}</span></a>`;
  }).join('');
}
function counts(ps) {
  const c = { Keep: 0, Update: 0, Remove: 0, Check: 0, Rate: 0, reviewed: 0 };
  for (const p of ps) { const s = score(p); c[s.verdict]++; if (rev(p.url).reviewed) c.reviewed++; }
  return c;
}
function renderTeamCards() {
  const el = $('#team-cards'); if (!el) return;
  el.innerHTML = teams().map(([t]) => {
    const ps = data.pages.filter(p => (p.tracking || 'Unassigned') === t), c = counts(ps), si = stageOf(c.reviewed, ps.length);
    return `<li><a class="team-card" href="#team-${slug(t)}"><img src="assets/garden/stage-${STAGES[si][0]}.svg" alt="">
      <b>${esc(t)}</b><span class="tc-s">${STAGES[si][1]} · ${c.reviewed} of ${ps.length} reviewed</span>
      <span class="tc-c"><span><strong>${c.Keep}</strong> keep</span><span><strong>${c.Update}</strong> update</span><span><strong>${c.Remove}</strong> remove</span>${c.Check ? `<span><strong>${c.Check}</strong> couldn't load</span>` : ''}</span></a></li>`;
  }).join('') || '<li class="empty">Upload your site map to see your teams here.</li>';
}
function renderTally() {
  const ps = teamPages(), c = counts(ps), n = ps.length || 1, pct = Math.round(c.reviewed / n * 100), left = ps.length - c.reviewed;
  const si = stageOf(c.reviewed, ps.length);
  $('#tally').innerHTML = `<div class="card grow-card">
    <img src="assets/garden/stage-${STAGES[si][0]}.svg" alt="">
    <div><span class="n">${pct}%</span><b>${STAGES[si][1]}</b><span>${c.reviewed} of ${ps.length} pages reviewed${left ? `, ${left} to go` : ''}</span></div>
    <p class="grow-msg">${!ps.length ? 'Upload your site map to plant your content garden.' : si === 3 ? 'Your content garden is blooming! Keep up the good work, green fingers.' : `Your content garden is ${GROW[si]}. Review more pages to make your garden bloom!`}</p>
    <p class="counts"><span><b>${c.Keep}</b> keep</span><span><b>${c.Update}</b> update</span><span><b>${c.Remove}</b> remove</span>${c.Check ? `<span><b>${c.Check}</b> couldn't load</span>` : ''}${c.Rate ? `<span><b>${c.Rate}</b> not rated yet</span>` : ''}</p></div>`;
}
function renderTeam() {
  const ps = teamPages(), c = counts(ps);
  const name = ui.team === 'all' ? 'All teams' : (ps[0]?.tracking || 'Unassigned');
  $('#team-name').textContent = name;
  const L = Math.max(6, ...name.split(/\s+/).map(w => w.length));
  $('#team-name').style.fontSize = `clamp(28px, ${(42 / L).toFixed(2)}vw, 80px)`;
  $('#team-label').textContent = ui.team === 'all' ? `${teams().length} teams responsible for tracking` : 'Responsible for tracking';
  const left = ps.length - c.reviewed;
  $('#team-sub').textContent = !ps.length ? '' : left === 0 ? 'Plot tended. Every page reviewed.' : `${STAGES[stageOf(c.reviewed, ps.length)][1]}. ${c.reviewed} of ${ps.length} reviewed.`;
  for (const b of $$('#filters .chip')) {
    const f = b.dataset.f;
    const n = f === 'all' ? ps.length : f === 'todo' ? ps.length - c.reviewed : f === 'error' ? c.Check : c[f];
    b.innerHTML = `${b.textContent.replace(/\s*\d+$/, '')} <span class="c">${n}</span>`;
    b.setAttribute('aria-pressed', ui.filter === f);
  }
}
function visible() {
  const q = ui.q.trim().toLowerCase();
  let ps = teamPages().filter(p => {
    if (q && !(`${p.title} ${p.url}`.toLowerCase().includes(q))) return false;
    const s = score(p);
    if (ui.filter === 'todo') return !rev(p.url).reviewed;
    if (ui.filter === 'error') return !!p.error;
    if (ui.filter !== 'all') return s.verdict === ui.filter;
    return true;
  });
  const by = {
    score: (a, b) => (score(a).pct ?? -1) - (score(b).pct ?? -1),
    scoreDesc: (a, b) => (score(b).pct ?? -1) - (score(a).pct ?? -1),
    edited: (a, b) => dateVal(a.lastEdited) - dateVal(b.lastEdited),
    users: (a, b) => (b.users ?? -1) - (a.users ?? -1),
    title: (a, b) => String(a.title).localeCompare(String(b.title))
  }[ui.sort];
  return ps.sort(by);
}
function dateVal(s) {
  if (!s) return 9e15;
  const m = String(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) return new Date(+(m[3].length === 2 ? '20' + m[3] : m[3]), m[2] - 1, +m[1]).getTime();
  const t = Date.parse(s); return isNaN(t) ? 9e15 : t;
}
function sticker(s, extra = '') {
  const prov = s.provisional && !['Check', 'Rate'].includes(s.verdict);
  return `<span class="vwrap"><span class="vp v-${s.verdict} ${prov ? 'prov' : ''} ${extra}" title="${prov ? 'Suggested from the scores. Mark as reviewed to confirm.' : ''}">${LABEL[s.verdict]}</span>${prov ? '<small>suggested</small>' : ''}</span>`;
}
function strip(p) {
  return `<span class="strip">${H.map(h => {
    const { v, mine } = rating(p, h.key);
    return `<span class="cell s${v || 0} ${mine ? 'mine' : ''}" title="${esc(h.name)}: ${v ? v + ' ' + WORDS[v] : 'not rated'}${mine ? ' (your rating)' : ''}">${v || '?'}</span>`;
  }).join('')}</span>`;
}
function renderList() {
  ui.list = visible();
  const ps = ui.list.slice(0, ui.shown);
  $('#list').innerHTML = ps.map((p, i) => {
    const s = score(p);
    const meta = [p.type && `<span>${esc(p.type)}</span>`, p.lastEdited && `<span>Edited <b>${esc(p.lastEdited)}</b></span>`,
      p.users != null && `<span><b>${Number(p.users).toLocaleString('en-GB')}</b> users</span>`,
      ui.team === 'all' && `<span>${esc(p.tracking)}</span>`, p.error && `<span><b>${esc(p.error)}</b></span>`, p.unchecked && '<span><b>Not checked yet</b></span>'].filter(Boolean).join('');
    return `<li><button class="row" data-i="${i}">
      <span><span class="t">${esc(p.title)}</span><span class="u">${esc(p.url)}</span><span class="m">${meta}</span></span>
      ${p.error ? '<span class="strip"></span>' : strip(p)}
      <span class="score">${s.total != null ? `${s.total}<small>${s.pct}%${s.rated < H.length ? ` · ${s.rated}/${H.length} rated` : ''}</small>` : '–'}</span>
      <span>${sticker(s)}</span></button></li>`;
  }).join('') + (ui.list.length > ui.shown ? `<li><button class="btn btn--ghost" id="more">Show ${Math.min(PAGE_SIZE, ui.list.length - ui.shown)} more</button></li>` : '');
  const e = $('#empty');
  e.hidden = ui.list.length > 0;
  e.textContent = !data.pages.length ? 'Nothing to show yet. Load an audit.json file to get started.' : ui.filter === 'todo' ? 'Nothing left to review here. Lovely.' : 'No pages match.';
}
function renderHow() {
  const V = data.verdict || DEFAULT_VERDICT;
  $('#rules').innerHTML = `
    <li>${sticker({ verdict: 'Remove' })}<span>Relevant rated ${V.removeIfRelevantAtOrBelow} or less, or the page scores under ${V.removeBelowPercent}%.</span></li>
    <li>${sticker({ verdict: 'Update' })}<span>Anything in between, or any quality check rated ${V.updateIfAnyHeuristicAtOrBelow} or less.</span></li>
    <li>${sticker({ verdict: 'Keep' })}<span>Scores ${V.keepAtOrAbovePercent}% or more, with nothing weak.</span></li>`;
  $('#heur-list').innerHTML = H.map((h, i) => `<li><span class="star-num">${String(i + 1).padStart(2, '0')}</span><div><b>${esc(h.name)} <span class="mode">${MODES[h.mode] || ''}</span></b><span>${esc(h.question)}</span></div></li>`).join('');
}

/* ---------- review panel ---------- */
function openPanel(i) {
  if (i < 0 || i >= ui.list.length) return;
  ui.open = i; ui.active = 0;
  $('#panel').hidden = false; $('#scrim').hidden = false;
  document.body.style.overflow = 'hidden';
  renderPanel();
  $('#panel').focus();
}
function closePanel() {
  $('#panel').hidden = true; $('#scrim').hidden = true; document.body.style.overflow = '';
  ui.open = -1; render();
}
function renderPanel(keepScroll) {
  const p = ui.list[ui.open]; if (!p) return;
  const r = rev(p.url), s = score(p), body = $('#panel-body'), top = body.scrollTop;
  $('#p-pos').textContent = `${ui.open + 1} of ${ui.list.length}`;
  $('#p-prev').disabled = ui.open === 0; $('#p-next').disabled = ui.open === ui.list.length - 1;
  const facts = [['Team', p.tracking], ['Type', p.type], ['Last edited', p.lastEdited], ['Users', p.users != null ? Number(p.users).toLocaleString('en-GB') : null],
    ['Engagement', p.engagementRate != null ? Math.round(p.engagementRate * 100) + '%' : null], ['Words', p.words], ['Editing', p.editing], ['Publishing', p.publishing]]
    .filter(f => f[1] != null && f[1] !== '').map(([k, v]) => `<span>${k} <b>${esc(v)}</b></span>`).join('');
  body.innerHTML = `
    <div class="p-top">
      <div><h3 id="p-title">${esc(p.title)}</h3><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.url)} ↗</a><p class="facts">${facts}</p></div>
      <div class="p-score">${s.total != null ? `<img class="circ" src="assets/doodles/scribble-circle.svg" alt=""><div class="score">${s.total}<small>out of ${s.rated * 5}</small></div>` : ''}</div>
    </div>
    ${p.unchecked ? `<p class="alert alert--soft">The automatic checks haven't run on this page yet, so most ratings are blank. Rate it yourself, or run the audit on GitHub to fill them in.</p>` : ''}
    ${p.error ? `<p class="alert">${esc(p.error)}. Check the URL in the site map: has it moved, or should it be marked as deleted?</p>` : ''}
    ${p.redirectsTo ? `<p class="alert">This URL redirects to ${esc(p.redirectsTo)}. Update the site map.</p>` : ''}
    ${p.error ? '' : H.map((h, i) => heurBlock(p, h, i)).join('')}
    <div class="sign">
      <label>Recommendation
        <select id="f-verdict">
          <option value="">${esc(s.auto === 'Rate' ? 'Rate more quality checks first' : s.auto ? LABEL[s.auto] + ' (from the score)' : 'From the score')}</option>
          ${['Keep', 'Update', 'Remove'].map(v => `<option value="${v}" ${r.verdict === v ? 'selected' : ''}>${LABEL[v]}</option>`).join('')}
        </select></label>
      <label>2026 reviewed by<input type="text" id="f-by" value="${esc(r.reviewedBy || '')}" placeholder="${esc(store.get('contentAudit.me', ''))}"></label>
      <label>2026 review date<input type="date" id="f-date" value="${esc(r.reviewDate || '')}"></label>
      <label class="full">Notes<textarea id="f-notes" placeholder="Anything else: merge with another page, who to ask, deadlines">${esc(r.notes || '')}</textarea></label>
    </div>
    <div class="done-row">
      <span id="p-sticker">${sticker(s)}</span>
      <button class="btn" id="f-done">${r.reviewed ? 'Reviewed. Next page' : 'Mark as reviewed'}</button>
      ${r.reviewed ? '<button class="btn btn--ghost" id="f-undo">Undo review</button>' : ''}
    </div>
    <p class="kbd">Shortcuts: <kbd>1</kbd>–<kbd>5</kbd> rate, <kbd>↑</kbd><kbd>↓</kbd> move between checks, <kbd>←</kbd><kbd>→</kbd> pages, <kbd>Enter</kbd> mark as reviewed, <kbd>Esc</kbd> close.</p>`;
  if (keepScroll) body.scrollTop = top; else body.scrollTop = 0;
}
function heurBlock(p, h, i) {
  const r = rev(p.url), a = p.heuristics?.[h.key] || {}, mine = r.ratings?.[h.key], auto = a.auto, cur = mine ?? auto;
  const issues = r.issues?.[h.key] ?? (a.issues || []).join('\n');
  const recs = r.recs?.[h.key] ?? (a.recommendations || []).join('\n');
  const tip = h.help ? `<p class="tip">${esc(h.help)}${h.link ? ` <a href="${esc(h.link)}" target="_blank" rel="noopener">Open the guide ↗</a>` : ''}</p>` : '';
  return `<section class="h ${ui.active === i ? 'active' : ''}" data-h="${i}" data-key="${h.key}">
    <div class="h-head"><b>${esc(h.name)}</b><span class="mode">${MODES[a.mode || h.mode] || ''}</span></div>
    <p class="q">${esc(h.question)}</p>
    <div class="rate" role="group" aria-label="Rate ${esc(h.name)}">
      ${[1, 2, 3, 4, 5].map(n => `<button data-rate="${n}" aria-pressed="${cur === n}" class="${auto === n ? 'sugg' : ''}" aria-label="${n}, ${WORDS[n]}${auto === n ? ' (automatic rating)' : ''}">${n}</button>`).join('')}
      <span class="word">${cur ? WORDS[cur] + (mine ? '' : (auto != null ? ' (auto)' : '')) : (h.mode === 'manual' ? 'Your call' : 'Not rated')}</span>
      ${mine && auto != null ? `<button class="reset" data-reset="1">Back to auto (${auto})</button>` : ''}
    </div>
    ${(a.evidence || []).length ? `<ul class="ev">${a.evidence.map(e => `<li>${esc(e)}</li>`).join('')}</ul>` : '<div style="height:14px"></div>'}
    <label for="i-${h.key}">Issues</label><textarea id="i-${h.key}" data-field="issues">${esc(issues)}</textarea>
    <label for="r-${h.key}">Recommendations</label><textarea id="r-${h.key}" data-field="recs">${esc(recs)}</textarea>
    ${h.key === 'toneOfVoice' ? tovPrompts() : ''}
    ${tip}
  </section>`;
}
function refreshScore() {
  const p = ui.list[ui.open], s = score(p);
  const sc = $('.p-score .score'); if (sc) sc.innerHTML = `${s.total}<small>out of ${s.rated * 5}</small>`;
  $('#p-sticker').innerHTML = sticker(s);
  const opt = $('#f-verdict option'); if (opt) opt.textContent = s.auto === 'Rate' ? 'Rate more quality checks first' : `${LABEL[s.auto]} (from the score)`;
}
function setRating(i, n) {
  const p = ui.list[ui.open], h = H[i]; if (!p || !h || p.error) return;
  touch(p.url, r => { r.ratings = r.ratings || {}; if (n == null) delete r.ratings[h.key]; else r.ratings[h.key] = n; });
  ui.active = i; renderPanel(true); refreshScore();
  const b = $(`.h[data-h="${i}"]`); b?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function markReviewed() {
  const p = ui.list[ui.open]; if (!p) return;
  const by = $('#f-by').value.trim() || store.get('contentAudit.me', '');
  if (by) store.set('contentAudit.me', by);
  const already = rev(p.url).reviewed;
  touch(p.url, r => { r.reviewed = true; r.reviewedBy = by; r.reviewDate = $('#f-date').value || today(); });
  const s = score(p);
  if (!already) {
    $('#p-sticker').innerHTML = sticker(s, 'pop');
    const c = CHEERS[s.verdict]; toast(c[Math.floor(Math.random() * c.length)]);
    const ps = teamPages();
    if (ps.length > 1 && ps.every(q => rev(q.url).reviewed)) setTimeout(() => { confetti();  }, 500);
  }
  renderTabs(); renderTally(); renderTeam();
  setTimeout(() => { if (ui.open < ui.list.length - 1) { ui.open++; ui.active = 0; renderPanel(); } else renderPanel(true); }, already ? 0 : 650);
}

/* ---------- fun ---------- */
let toastT;
function toast(msg) { const t = $('#toast'); t.innerHTML = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2600); }
function confetti() {
  const ps = teamPages(), box = $('#confetti');
  const who = ui.team === 'all' ? 'Every team' : esc(ps[0].tracking);
  const card = `<div class="done-box"><div class="done-card"><img src="assets/garden/stage-bloom.svg" alt="" class="bloom"><h3>Plot tended</h3><p>${who}: all ${ps.length} pages reviewed.</p></div></div>`;
  const pics = ['leaf-olive', 'leaf-sage', 'leaf-sage', 'petal-blush', 'petal-marigold'];
  const fall = matchMedia('(prefers-reduced-motion: reduce)').matches ? '' : Array.from({ length: 30 }, () =>
    `<img class="fall" src="assets/garden/${pics[Math.floor(Math.random() * pics.length)]}.svg" alt="" style="left:${Math.random() * 100}%;width:${16 + Math.random() * 18}px;--d:${3 + Math.random() * 2}s;--x:${(Math.random() - .5) * 140}px;--r:${(Math.random() - .5) * 600}deg;animation-delay:${Math.random()}s">`).join('');
  box.innerHTML = fall + card;
  setTimeout(() => box.innerHTML = '', 5200);
}

/* ---------- exports ---------- */
function rowsFor(ps) {
  const head = ['Page URL', 'Page title', 'Page type', 'Last edited', 'Total users', 'Engagement rate', 'Responsible for publishing', 'Responsible for editing', 'Responsible for tracking'];
  for (const h of H) head.push(`${h.name}: rating`, `${h.name}: issues`, `${h.name}: recommendations`);
  head.push('Total', 'Out of', 'Score %', 'Recommendation', 'Reviewed', '2026 reviewed by', '2026 review date', 'Notes', 'Automatic check problem');
  const rows = ps.map(p => {
    const r = rev(p.url), s = score(p), a = p.heuristics || {};
    const row = [p.url, p.title, p.type, p.lastEdited, p.users ?? '', p.engagementRate != null ? Math.round(p.engagementRate * 100) + '%' : '', p.publishing, p.editing, p.tracking];
    for (const h of H) row.push(rating(p, h.key).v ?? '', r.issues?.[h.key] ?? (a[h.key]?.issues || []).join('; '), r.recs?.[h.key] ?? (a[h.key]?.recommendations || []).join('; '));
    row.push(s.total ?? '', s.rated * 5 || '', s.pct ?? '', s.verdict, r.reviewed ? 'Yes' : 'No', r.reviewedBy || '', r.reviewDate || '', r.notes || '', p.error || '');
    return row;
  });
  return [head, ...rows];
}
const toCSV = rows => rows.map(r => r.map(c => { const v = String(c ?? ''); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }).join(',')).join('\r\n');
const toTSV = rows => rows.map(r => r.map(c => String(c ?? '').replace(/[\t\n\r]+/g, ' ')).join('\t')).join('\n');
function download(name, text, type) {
  try {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    toast(`Saved ${esc(name)}`);
  } catch { toast("Couldn't download here. Try Copy instead."); }
}
async function doExport(kind) {
  $('#export-menu').hidden = true; $('#export-btn').setAttribute('aria-expanded', 'false');
  const team = ui.team === 'all' ? 'all-teams' : ui.team;
  if (kind === 'csv-tab') download(`content-audit-${team}-${today()}.csv`, toCSV(rowsFor(visibleAllFilters())), 'text/csv');
  if (kind === 'csv-all') download(`content-audit-all-${today()}.csv`, toCSV(rowsFor(data.pages)), 'text/csv');
  if (kind === 'reviews') download('reviews.json', JSON.stringify({ exported: new Date().toISOString(), reviews }, null, 1), 'application/json');
  if (kind === 'copy-tab') {
    try { await navigator.clipboard.writeText(toTSV(rowsFor(visibleAllFilters()))); toast('Copied. Paste it into your audit sheet.'); }
    catch { toast("Couldn't copy here. Try downloading the CSV."); }
  }
}
const visibleAllFilters = () => teamPages();

/* ---------- events ---------- */
$('#tabs').addEventListener('keydown', e => {
  if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  const t = $$('.tab'), i = t.indexOf(document.activeElement); if (i < 0) return;
  const n = t[(i + (e.key === 'ArrowRight' ? 1 : -1) + t.length) % t.length]; n.focus(); n.click();
});
$('#filters').addEventListener('click', e => { const b = e.target.closest('.chip'); if (!b) return; ui.filter = b.dataset.f; ui.shown = PAGE_SIZE; renderTeam(); renderList(); });
$('#search').addEventListener('input', e => { ui.q = e.target.value; ui.shown = PAGE_SIZE; renderList(); });
$('#sort').addEventListener('change', e => { ui.sort = e.target.value; renderList(); });
$('#list').addEventListener('click', e => {
  if (e.target.id === 'more') { ui.shown += PAGE_SIZE; renderList(); return; }
  const b = e.target.closest('.row'); if (b) openPanel(+b.dataset.i);
});
$('#tend-btn').addEventListener('click', () => {
  const i = ui.list.findIndex(p => !rev(p.url).reviewed);
  if (i < 0) { toast(ui.list.length ? 'Everything here is reviewed.' : 'No pages here yet.'); return; }
  openPanel(i);
});
$('#p-close').addEventListener('click', closePanel);
$('#scrim').addEventListener('click', closePanel);
$('#p-prev').addEventListener('click', () => { if (ui.open > 0) { ui.open--; ui.active = 0; renderPanel(); } });
$('#p-next').addEventListener('click', () => { if (ui.open < ui.list.length - 1) { ui.open++; ui.active = 0; renderPanel(); } });
$('#panel-body').addEventListener('click', e => {
  const sec = e.target.closest('.h');
  const rb = e.target.closest('[data-rate]');
  if (rb) { setRating(+sec.dataset.h, +rb.dataset.rate); return; }
  if (e.target.closest('[data-reset]')) { setRating(+sec.dataset.h, null); return; }
  if (e.target.id === 'f-done') { markReviewed(); return; }
  if (e.target.id === 'f-undo') { const p = ui.list[ui.open]; touch(p.url, r => { r.reviewed = false; }); renderPanel(true); renderTabs(); renderTally(); renderTeam(); return; }
  if (sec && +sec.dataset.h !== ui.active) { ui.active = +sec.dataset.h; $$('.h').forEach(x => x.classList.toggle('active', +x.dataset.h === ui.active)); }
});
$('#panel-body').addEventListener('input', e => {
  const p = ui.list[ui.open], t = e.target;
  if (t.dataset.field) { const key = t.closest('.h').dataset.key; touch(p.url, r => { (r[t.dataset.field] = r[t.dataset.field] || {})[key] = t.value; }); }
  if (t.id === 'f-by') touch(p.url, r => { r.reviewedBy = t.value; });
  if (t.id === 'f-date') touch(p.url, r => { r.reviewDate = t.value; });
  if (t.id === 'f-notes') touch(p.url, r => { r.notes = t.value; });
  if (t.id === 'f-verdict') { touch(p.url, r => { r.verdict = t.value || undefined; }); refreshScore(); }
});
$('#panel-body').addEventListener('change', e => { if (e.target.id === 'f-verdict') { const p = ui.list[ui.open]; touch(p.url, r => { r.verdict = e.target.value || undefined; }); refreshScore(); } });
document.addEventListener('keydown', e => {
  if ($('#panel').hidden) return;
  if (e.key === 'Escape') { closePanel(); return; }
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
  if (typing) return;
  if (/^[1-5]$/.test(e.key)) { e.preventDefault(); setRating(ui.active, +e.key); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); ui.active = Math.min(H.length - 1, ui.active + 1); renderPanel(true); $(`.h[data-h="${ui.active}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); ui.active = Math.max(0, ui.active - 1); renderPanel(true); $(`.h[data-h="${ui.active}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  else if (e.key === 'ArrowRight') $('#p-next').click();
  else if (e.key === 'ArrowLeft') $('#p-prev').click();
  else if (e.key === 'Enter' && (!e.target.closest('button') || e.target.closest('[data-rate]'))) { e.preventDefault(); markReviewed(); }
});
const menus = [['#export-btn', '#export-menu']];
const closeMenus = except => menus.forEach(([b, m]) => { if (m !== except) { $(m).hidden = true; $(b).setAttribute('aria-expanded', 'false'); } });
menus.forEach(([b, m]) => $(b).addEventListener('click', () => { closeMenus(m); $(m).hidden = !$(m).hidden; $(b).setAttribute('aria-expanded', String(!$(m).hidden)); }));
document.addEventListener('click', e => { if (!e.target.closest('.top-actions')) closeMenus(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#panel').hidden) closeMenus(); });
$('#export-menu').addEventListener('click', e => { const b = e.target.closest('[data-export]'); if (b) doExport(b.dataset.export); });
$('#map-file').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const { pages, sheet } = await readUpload(f);
    if (!pages.length) { toast("No page URLs found. The page column needs full URLs starting https://"); e.target.value = ''; return; }
    const m = { name: sheet ? `${f.name} (${sheet})` : f.name, at: new Date().toISOString(), pages };
    store.set(MAP_KEY, m); location.hash = 'dashboard'; applySiteMap(m);
  } catch (x) {
    toast(x.message === 'old-xls' ? 'That\u2019s an older Excel file (.xls). In Excel, choose File > Save As > Excel Workbook (.xlsx) and upload that.'
      : "That doesn't look like a site map. Upload the Live site map as an Excel (.xlsx) or CSV file.");
  }
  e.target.value = '';
});
$('#export-menu').addEventListener('click', e => {
  if (e.target.closest('[data-clear-map]')) {
    try { localStorage.removeItem(MAP_KEY); } catch {}
    setData(checked); toast('Back to the last automatic run.');
    $('#export-menu').hidden = true;
  }
});
$('#load-file').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try { checked = JSON.parse(await f.text()); try { localStorage.removeItem(MAP_KEY); } catch {} setData(checked); toast(`Loaded ${data.pages.length} pages`); } catch { toast("That file isn't an audit.json"); }
  e.target.value = '';
});
$('#tov-file').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const t = await readTov(f);
    if (!t.words.length && !t.principles.length) { toast('No words or principles found. Use the template and try again.'); }
    else { tov = { name: f.name, at: new Date().toISOString(), ...t }; store.set(TOV_KEY, tov); await applyTov(); toast('Tone of voice added.'); }
  } catch { toast("That file couldn't be read. Upload the template as Excel (.xlsx) or CSV."); }
  e.target.value = '';
});
$('#tov-remove').addEventListener('click', async () => {
  tov = null; try { localStorage.removeItem(TOV_KEY); } catch {}
  await applyTov(); toast('Back to the built-in jargon list.');
});
$('#export-menu').addEventListener('click', e => { if (e.target.closest('.menu-link')) closeMenus(); });
$('#import-reviews').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  try { const j = JSON.parse(await f.text()); const n = mergeReviews(j.reviews || j, false); toast(`Loaded ${n} reviews`); } catch { toast("That file isn't a reviews.json"); }
  e.target.value = ''; $('#export-menu').hidden = true;
});

boot();
}
