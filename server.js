#!/usr/bin/env node
/**
 * server.js
 * Local web app to browse, preview, select, copy files, and download a single
 * annotated .txt with all selected files stacked (BEGIN/END markers + metadata).
 * Includes a modal GUI directory picker for root/destination.
 */

const express = require("express");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "5mb" }));

// --- Configuration ---
const HOST = "127.0.0.1";
const PORT = 8011;
const ROOT_DEFAULT = process.cwd();
const DEFAULT_IGNORES = ".git,node_modules,venv,__pycache__,.pytest_cache,.mypy_cache,.DS_Store";
const DEFAULT_MAX_MB = 8; // per-file size limit for inclusion/preview

const TEXT_EXTS = new Set([
  ".txt",".md",".py",".js",".jsx",".ts",".tsx",".json",".yml",".yaml",".toml",".ini",
  ".c",".h",".hpp",".hh",".cpp",".cc",".rs",".go",".java",".cs",".rb",".php",".sh",
  ".bat",".ps1",".sql",".css",".scss",".sass",".html",".xml",".csv",".env",".cfg"
]);

// --- Helpers ---
function isProbablyText(absPath) {
  const ext = path.extname(absPath).toLowerCase();
  if (TEXT_EXTS.has(ext)) return true;
  try {
    const fd = fs.openSync(absPath, "r");
    const buf = Buffer.alloc(8192);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
    return true;
  } catch {
    return false;
  }
}

function safeUnderRoot(root, rel) {
  const full = path.resolve(root, rel);
  const rootAbs = path.resolve(root);
  return full.startsWith(rootAbs + path.sep) || full === rootAbs;
}

function parseIgnores(str) {
  return new Set((str || "").split(",").map(s => s.trim()).filter(Boolean));
}

function matchIgnore(ignoreSet, nameOrRel) {
  for (const tok of ignoreSet) {
    if (!tok) continue;
    if (tok.includes("*")) {
      const rx = new RegExp("^" + tok.split("*").map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
      if (rx.test(nameOrRel)) return true;
      for (const seg of nameOrRel.split(path.sep)) if (rx.test(seg)) return true;
    } else {
      if (nameOrRel === tok) return true;
      if (nameOrRel.split(path.sep).includes(tok)) return true;
      if (path.basename(nameOrRel) === tok) return true;
    }
  }
  return false;
}

async function listTree(root, ignores, maxBytes) {
  const ignoreSet = parseIgnores(ignores);
  root = path.resolve(root);

  async function walkDir(absDir, rel = "") {
    const base = rel ? path.basename(absDir) : path.basename(root) || root;
    const node = { name: base, rel, type: "dir", children: [] };
    let entries;
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true });
    } catch {
      return node;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    for (const ent of entries) {
      const absPath = path.join(absDir, ent.name);
      const relPath = rel ? path.join(rel, ent.name) : ent.name;
      if (matchIgnore(ignoreSet, ent.name) || matchIgnore(ignoreSet, relPath)) continue;
      try {
        const st = await fsp.stat(absPath);
        if (ent.isDirectory()) {
          node.children.push(await walkDir(absPath, relPath));
        } else if (ent.isFile()) {
          const size = st.size;
          const selectable = size <= maxBytes && isProbablyText(absPath);
          node.children.push({
            name: ent.name,
            rel: relPath.split(path.sep).join("/"),
            type: "file",
            size,
            selectable
          });
        }
      } catch { /* ignore */ }
    }
    return node;
  }

  return walkDir(root, "");
}

async function readFilePreview(root, rel, maxChars = 200_000) {
  if (!safeUnderRoot(root, rel)) return "<<invalid path>>";
  const full = path.resolve(root, rel);
  try {
    const fd = await fsp.open(full, "r");
    const buf = Buffer.alloc(maxChars + 1);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    await fd.close();
    let slice = buf.subarray(0, bytesRead);
    let text;
    try { text = slice.toString("utf8"); }
    catch { text = slice.toString("latin1"); }
    if (bytesRead > maxChars) text += "\n\n... [truncated]";
    return text;
  } catch (e) {
    return `<<unable to read: ${e.message}>>`;
  }
}

async function ensureDir(p) { await fsp.mkdir(p, { recursive: true }); }

async function copyFiles(root, files, dest) {
  let copied = 0;
  for (const rel of new Set(files)) {
    if (!safeUnderRoot(root, rel)) continue;
    const src = path.resolve(root, rel);
    try {
      const st = await fsp.stat(src);
      if (!st.isFile()) continue;
      const dst = path.resolve(dest, rel);
      await ensureDir(path.dirname(dst));
      await fsp.copyFile(src, dst);
      copied++;
    } catch {}
  }
  return copied;
}

function sha256FileSync(absPath) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  try {
    const buf = Buffer.alloc(65536);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

function isoLocal(ts) {
  try {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, "0");
    const offMin = -d.getTimezoneOffset();
    const sign = offMin >= 0 ? "+" : "-";
    const hh = pad(Math.floor(Math.abs(offMin)/60));
    const mm = pad(Math.abs(offMin)%60);
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`;
  } catch {
    return String(ts);
  }
}

function secondsSince2000UTC() {
  const base = Date.UTC(2000, 0, 1); // 2000-01-01T00:00:00Z
  return Math.floor((Date.now() - base) / 1000);
}

async function buildAnnotatedBundle(root, files) {
  const SEP = "=".repeat(80);
  const SUB = "-".repeat(80);
  const lines = [];
  const ts = isoLocal(Date.now());
  const absRoot = path.resolve(root);

  lines.push(SEP);
  lines.push("PROJECT BUNDLE (annotated)");
  lines.push(SEP);
  lines.push(`Generated : ${ts}`);
  lines.push(`Root      : ${absRoot}`);
  lines.push(`Selected  : ${files.length} file(s)`);
  lines.push("");

  for (const rel of files) {
    if (!safeUnderRoot(root, rel)) continue;
    const full = path.resolve(root, rel);
    let st;
    try { st = await fsp.stat(full); } catch { continue; }
    if (!st.isFile()) continue;

    const size = st.size;
    const mtime = isoLocal(st.mtimeMs);
    let text;
    try {
      const buf = await fsp.readFile(full);
      try { text = buf.toString("utf8"); }
      catch { text = buf.toString("latin1"); }
    } catch (e) {
      text = `<<unable to read: ${e.message}>>`;
    }
    let hash = "";
    try { hash = sha256FileSync(full); } catch {}

    lines.push(SEP);
    lines.push(`BEGIN FILE: ${rel}`);
    lines.push(`ABS      : ${full}`);
    lines.push(`SIZE     : ${size} bytes`);
    lines.push(`MTIME    : ${mtime}`);
    lines.push(`SHA256   : ${hash}`);
    lines.push(SUB);
    lines.push(text);
    if (!text.endsWith("\n")) lines.push(""); // ensure newline before footer
    lines.push(SEP);
    lines.push(`END FILE: ${rel}`);
    lines.push("");
  }

  return lines.join("\n");
}

// ---------- Directory Picker backend ----------
function isWindows() { return process.platform === "win32"; }

async function listRootChoices() {
  if (isWindows()) {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    const drives = [];
    await Promise.all(letters.map(async (L) => {
      const root = `${L}:/`;
      try { await fsp.access(root); drives.push(root); } catch {}
    }));
    drives.sort();
    return drives;
  } else {
    return ["/"];
  }
}

async function listSubdirs(parent) {
  let entries = [];
  try {
    const items = await fsp.readdir(parent, { withFileTypes: true });
    for (const it of items) {
      if (it.isDirectory()) entries.push(it.name);
    }
  } catch {}
  entries.sort((a,b)=>a.localeCompare(b, undefined, {sensitivity:"base"}));
  return entries;
}

// --- UI HTML (ZIP removed; TXT bundle added) ---
const INDEX_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<title>Node File Chooser</title>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<style>
:root { --gap: 12px; }
* { box-sizing: border-box; }
body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; }
header { padding: 12px 16px; border-bottom: 1px solid #eee; display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
header .row { display:flex; gap:8px; align-items:center; }
input[type=text], input[type=number] { padding:8px; border:1px solid #ccc; border-radius:8px; }
button, .btn { padding:8px 10px; border:1px solid #ccc; border-radius:8px; background:#fff; cursor:pointer; }
button.primary { background:#1f7aec; color:white; border-color:#1f7aec; }
button:disabled { opacity:.6; cursor:not-allowed; }
#main { display:grid; grid-template-columns: 40% 60%; height: calc(100vh - 58px); }
#treePane { border-right:1px solid #eee; padding:12px; overflow:auto;}
#previewPane { padding:12px; display:flex; flex-direction:column; height:100%; }
#fileInfo { font-size:.9rem; color:#666; margin-bottom:8px; }
#preview { white-space:pre; overflow:auto; border:1px solid #eee; border-radius:8px; padding:12px; flex:1; }
.node { margin-left: 18px; }
.dir > .title { font-weight:600; cursor:pointer; }
.file .title { cursor:pointer; }
.row { display:flex; align-items:center; gap:6px; }
.meta { color:#888; font-size:.85rem; }
.controls { display:flex; gap:8px; flex-wrap:wrap; }
.help { color:#666; font-size:.9rem; }
hr { border:none; border-top:1px solid #eee; margin:8px 0; }
small { color:#777; }
.badge { padding:2px 6px; border:1px solid #ddd; border-radius:999px; font-size:.8rem; }
</style>
</head>
<body>
<header>
  <div class="row">
    <label>Root:
      <input id="rootInput" type="text" style="min-width:420px"/>
    </label>
    <button id="pickRootBtn">Pick Root…</button>
    <button id="loadBtn" class="primary">Load Tree</button>
  </div>
  <div class="row">
    <label>Ignores:
      <input id="ignoresInput" type="text" style="min-width:300px"/>
    </label>
    <label>Max/MB:
      <input id="maxmbInput" type="number" step="0.5" min="0" style="width:80px"/>
    </label>
  </div>
  <div class="row controls">
    <button id="expandAll">Expand all</button>
    <button id="collapseAll">Collapse all</button>
    <button id="selAll">Select all</button>
    <button id="selNone">Select none</button>
    <input id="destInput" type="text" placeholder="Destination path for copy (server-side)" style="min-width:340px"/>
    <button id="pickDestBtn">Pick Dest…</button>
    <button id="copyBtn">Copy selected</button>
    <button id="bundleBtn">Download annotated TXT</button>
    <span class="badge" id="selectedCount">0 selected</span>
  </div>
</header>

<div id="main">
  <div id="treePane">
    <div class="help">Load the tree, then click a filename to preview. Toggle checkboxes to select files. Directory checkboxes select/deselect entire subtrees.</div>
    <hr/>
    <div id="treeRoot"></div>
  </div>
  <div id="previewPane">
    <div id="fileInfo"></div>
    <div id="preview"></div>
  </div>
</div>

<!-- Directory Picker Modal -->
<div class="modal-backdrop" id="pickerBackdrop" role="dialog" aria-modal="true" aria-labelledby="pickerTitle" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,.45); align-items:center; justify-content:center; z-index:9999;">
  <div class="modal" style="width:min(720px, 92vw); max-height:80vh; background:#fff; border-radius:12px; box-shadow:0 10px 40px rgba(0,0,0,.25); display:flex; flex-direction:column;">
    <header style="border-bottom:1px solid #eee; padding:12px 16px; gap:8px; display:flex;"><strong id="pickerTitle">Choose a directory</strong></header>
    <div class="content" style="padding:12px 16px; overflow:auto;">
      <div class="breadcrumb" id="crumbs" style="font-size:.9rem; color:#555; white-space:nowrap; overflow:auto;"></div>
      <div style="margin:8px 0;">
        <button id="upBtn">Up one level</button>
        <button id="rootsBtn">Show roots</button>
      </div>
      <div class="dirlist" id="dirlist" style="display:grid; grid-template-columns: 1fr 1fr; gap:8px;"></div>
    </div>
    <div class="footer" style="border-top:1px solid #eee; padding:12px 16px; display:flex; gap:8px; justify-content:flex-end;">
      <span id="currentPath" style="flex:1; align-self:center; color:#666; overflow:auto;"></span>
      <button id="chooseBtn" class="primary">Choose this folder</button>
      <button id="cancelBtn">Cancel</button>
    </div>
  </div>
</div>

<script>
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));

function api(path, params={}) {
  const url = new URL(path, window.location.origin);
  Object.entries(params).forEach(([k,v]) => url.searchParams.set(k, v));
  return fetch(url, {cache:"no-store"});
}

function humanSize(n){
  if (n === undefined || n === null) return "";
  const units = ["B","KB","MB","GB","TB"];
  let i = 0; let s = Number(n);
  while (s >= 1024 && i < units.length-1){ s/=1024; i++; }
  return s.toFixed(s<10?1:0) + " " + units[i];
}

function setSelectedCount(){
  const n = $$('#treeRoot input[type="checkbox"].file:checked').length;
  $('#selectedCount').textContent = n + ' selected';
}

function renderTree(node, parentEl){
  const container = document.createElement('div');
  container.className = 'node ' + node.type;

  if (node.type === 'dir'){
    const row = document.createElement('div');
    row.className = 'row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'dir';
    cb.dataset.rel = node.rel || '';
    cb.addEventListener('change', ()=>{
      container.querySelectorAll('input[type="checkbox"]').forEach(el=>{ el.checked = cb.checked; });
      setSelectedCount();
    });

    const title = document.createElement('span');
    title.className = 'title';
    let open = false;
    const toggle = ()=>{
      open = !open;
      childrenWrap.style.display = open ? 'block' : 'none';
      title.textContent = (open ? '▾ ' : '▸ ') + (node.rel ? node.name : (node.name || 'root'));
    };
    title.addEventListener('click', toggle);
    title.textContent = '▸ ' + (node.rel ? node.name : (node.name || 'root'));

    row.appendChild(cb);
    row.appendChild(title);
    container.appendChild(row);

    const childrenWrap = document.createElement('div');
    childrenWrap.style.display = 'none';
    (node.children || []).forEach(ch => renderTree(ch, childrenWrap));
    container.appendChild(childrenWrap);
  } else {
    const row = document.createElement('div');
    row.className = 'row file';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'file';
    cb.dataset.rel = node.rel;
    cb.disabled = !node.selectable;
    cb.addEventListener('change', setSelectedCount);

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = node.name;
    title.addEventListener('click', ()=>{
      $('#preview').textContent = 'Loading…';
      $('#fileInfo').textContent = node.rel + '  •  ' + humanSize(node.size) + (node.selectable ? '' : '  •  (preview disabled)');
      const root = $('#rootInput').value.trim();
      api('/api/file', {root, path: node.rel})
        .then(r=>r.ok?r.text():Promise.reject(r.statusText))
        .then(text=>{ $('#preview').textContent = text; })
        .catch(err=>{ $('#preview').textContent = '<<error: ' + err + '>>'; });
    });

    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = ' (' + humanSize(node.size) + (node.selectable?'':' • not text/too large') + ')';

    row.appendChild(cb);
    row.appendChild(title);
    row.appendChild(meta);
    container.appendChild(row);
  }

  parentEl.appendChild(container);
}

function flattenSelected(){
  return $$('#treeRoot input[type="checkbox"].file:checked').map(el => el.dataset.rel);
}

function openAll(){
  $$('#treeRoot .dir > .row .title').forEach(t=>{ if (t.textContent.startsWith('▸')) t.click(); });
}
function closeAll(){
  $$('#treeRoot .dir > .row .title').forEach(t=>{ if (t.textContent.startsWith('▾')) t.click(); });
}

function selectAll(){
  $$('#treeRoot input[type="checkbox"].file:not(:disabled)').forEach(cb => cb.checked = true);
  setSelectedCount();
}
function selectNone(){
  $$('#treeRoot input[type="checkbox"].file').forEach(cb => cb.checked = false);
  setSelectedCount();
}

function loadTree(){
  const root = $('#rootInput').value.trim();
  const ignores = $('#ignoresInput').value.trim();
  const maxmb = $('#maxmbInput').value || '${DEFAULT_MAX_MB}';
  $('#treeRoot').textContent = 'Loading…';
  $('#preview').textContent = '';
  $('#fileInfo').textContent = '';
  api('/api/tree', {root, ignores, maxmb})
    .then(r=>r.ok?r.json():Promise.reject(r.statusText))
    .then(tree=>{
      $('#treeRoot').innerHTML = '';
      renderTree(tree, $('#treeRoot'));
      const firstTitle = $('#treeRoot .dir > .row .title');
      if (firstTitle && firstTitle.textContent && firstTitle.textContent.startsWith('▸')) firstTitle.click();
      setSelectedCount();
    })
    .catch(err=>{
      $('#treeRoot').textContent = '<<error: ' + err + '>>';
    });
}

function copySelected(){
  const files = flattenSelected();
  const dest = $('#destInput').value.trim();
  if (files.length === 0){ alert('Select at least one file.'); return; }
  if (!dest){ alert('Choose a destination path.'); return; }
  const root = $('#rootInput').value.trim();
  fetch('/api/copy', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({root, files, dest})
  }).then(r=>r.json())
    .then(resp=>{
      if (resp.error) { alert('Copy failed: ' + resp.error); return; }
      alert('Copied ' + resp.copied + ' files to: ' + resp.dest);
    })
    .catch(err=> alert('Copy failed: ' + err));
}

function downloadBundle(){
  const files = flattenSelected();
  if (files.length === 0){ alert('Select at least one file.'); return; }
  const root = $('#rootInput').value.trim();
  fetch('/api/bundle', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({root, files})
  }).then(async (r)=>{
    if (!r.ok) { alert('Bundle failed: ' + (await r.text())); return; }
    const cd = r.headers.get('Content-Disposition') || '';
    let suggested = 'bundle.txt';
    const m = cd.match(/filename="([^"]+)"/);
    if (m) suggested = m[1];
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = suggested;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  }).catch(err=> alert('Bundle failed: ' + err));
}

/* ---------- Directory Picker (modal) ---------- */
let pickerTarget = null; // "#rootInput" or "#destInput"
let pickerPath = null;   // current path shown in modal

function showPicker(targetSelector){
  pickerTarget = targetSelector;
  $('#pickerBackdrop').style.display = 'flex';
  loadRoots();
}
function hidePicker(){
  $('#pickerBackdrop').style.display = 'none';
  pickerTarget = null;
  pickerPath = null;
  $('#dirlist').innerHTML = '';
  $('#crumbs').textContent = '';
  $('#currentPath').textContent = '';
}

function loadRoots(){
  api('/api/dir/roots').then(r=>r.json()).then(data=>{
    pickerPath = null;
    $('#crumbs').textContent = 'Roots';
    $('#currentPath').textContent = '';
    const list = $('#dirlist');
    list.innerHTML = '';
    data.roots.forEach(root=>{
      const d = document.createElement('div');
      d.className = 'diritem';
      d.textContent = root;
      d.addEventListener('click', ()=> loadDir(root));
      list.appendChild(d);
    });
  });
}

function loadDir(p){
  api('/api/dir/list', {parent: p}).then(r=>r.json()).then(data=>{
    pickerPath = data.parent;
    $('#crumbs').textContent = data.parent;
    $('#currentPath').textContent = data.parent;
    const list = $('#dirlist');
    list.innerHTML = '';

    if (data.up) {
      const up = document.createElement('div');
      up.className = 'diritem';
      up.textContent = '⬆️  .. (Up)';
      up.addEventListener('click', ()=>{
        if (data.upToRoots) loadRoots();
        else loadDir(data.upPath);
      });
      list.appendChild(up);
    }
    data.subdirs.forEach(name=>{
      const item = document.createElement('div');
      item.className = 'diritem';
      item.textContent = name;
      item.addEventListener('click', ()=>{
        const sep = ${JSON.stringify(path.sep)};
        const next = (data.parent.endsWith(sep) ? data.parent : data.parent + sep) + name;
        loadDir(next);
      });
      list.appendChild(item);
    });
  });
}

document.addEventListener('DOMContentLoaded', ()=>{
  // picker wiring
  $('#pickRootBtn').addEventListener('click', ()=> showPicker('#rootInput'));
  $('#pickDestBtn').addEventListener('click', ()=> showPicker('#destInput'));
  $('#cancelBtn').addEventListener('click', hidePicker);
  $('#rootsBtn').addEventListener('click', loadRoots);
  $('#upBtn').addEventListener('click', ()=>{
    if (!pickerPath) return loadRoots();
    api('/api/dir/up', {parent: pickerPath}).then(r=>r.json()).then(data=>{
      if (data.toRoots) loadRoots();
      else loadDir(data.parent);
    });
  });
  $('#chooseBtn').addEventListener('click', ()=>{
    const val = pickerPath || '';
    if (!val){ alert('Pick a folder.'); return; }
    document.querySelector(pickerTarget).value = val;
    hidePicker();
  });

  // core UI wiring
  $('#rootInput').value   = ${JSON.stringify(ROOT_DEFAULT)};
  $('#ignoresInput').value = ${JSON.stringify(DEFAULT_IGNORES)};
  $('#maxmbInput').value = ${JSON.stringify(String(DEFAULT_MAX_MB))};
  $('#loadBtn').addEventListener('click', loadTree);
  $('#expandAll').addEventListener('click', openAll);
  $('#collapseAll').addEventListener('click', closeAll);
  $('#selAll').addEventListener('click', selectAll);
  $('#selNone').addEventListener('click', selectNone);
  $('#copyBtn').addEventListener('click', copySelected);
  $('#bundleBtn').addEventListener('click', downloadBundle);

  loadTree(); // initial
});
</script>
</body>
</html>`;

// --- Routes ---
app.get("/", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8").send(INDEX_HTML);
});

app.get("/api/tree", async (req, res) => {
  const root = req.query.root || ROOT_DEFAULT;
  const ignores = req.query.ignores || DEFAULT_IGNORES;
  const maxmb = parseFloat(req.query.maxmb || DEFAULT_MAX_MB) || DEFAULT_MAX_MB;

  try {
    const stat = await fsp.stat(root);
    if (!stat.isDirectory()) return res.status(400).json({ error: "root must be a directory" });
  } catch {
    return res.status(400).json({ error: "root must be an existing directory" });
  }

  try {
    const tree = await listTree(root, ignores, Math.floor(maxmb * 1024 * 1024));
    res.json(tree);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/file", async (req, res) => {
  const root = req.query.root || ROOT_DEFAULT;
  const rel = req.query.path || "";
  if (!safeUnderRoot(root, rel)) return res.status(400).type("text/plain").send("<<invalid path>>");
  const full = path.resolve(root, rel);
  try {
    const stat = await fsp.stat(full);
    if (!stat.isFile()) return res.status(400).type("text/plain").send("<<not a file>>");
  } catch {
    return res.status(400).type("text/plain").send("<<not a file>>");
  }
  const text = await readFilePreview(root, rel);
  res.type("text/plain; charset=utf-8").send(text);
});

app.post("/api/copy", async (req, res) => {
  const { root, files, dest } = req.body || {};
  if (!root || !Array.isArray(files) || !dest) return res.status(400).json({ error: "root, files[], dest required" });

  try {
    const st = await fsp.stat(root);
    if (!st.isDirectory()) return res.status(400).json({ error: "root is not a directory" });
  } catch {
    return res.status(400).json({ error: "root does not exist" });
  }

  try {
    await fsp.mkdir(dest, { recursive: true });
  } catch (e) {
    return res.status(400).json({ error: "cannot create/access dest: " + e.message });
  }

  try {
    const copied = await copyFiles(root, files, dest);
    res.json({ ok: true, copied, dest });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Build and stream a single annotated .txt with a name based on root + seconds since 2000.
app.post("/api/bundle", async (req, res) => {
  const { root, files } = req.body || {};
  if (!root || !Array.isArray(files)) return res.status(400).type("text/plain").send("root and files[] required");

  try {
    const st = await fsp.stat(root);
    if (!st.isDirectory()) return res.status(400).type("text/plain").send("root is not a directory");
  } catch {
    return res.status(400).type("text/plain").send("root does not exist");
  }

  try {
    const content = await buildAnnotatedBundle(root, files);
    const base = path.basename(path.resolve(root)) || "bundle";
    const secs = secondsSince2000UTC();
    const name = `${base}_${secs}.txt`;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.send(content);
  } catch (e) {
    res.status(500).type("text/plain").send("bundle error: " + e.message);
  }
});

// ---- Directory Picker APIs ----
app.get("/api/dir/roots", async (req, res) => {
  try { res.json({ roots: await listRootChoices() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/dir/list", async (req, res) => {
  const parent = req.query.parent;
  if (!parent) return res.status(400).json({ error: "parent required" });
  try {
    const stats = await fsp.stat(parent);
    if (!stats.isDirectory()) return res.status(400).json({ error: "not a directory" });
  } catch { return res.status(400).json({ error: "not a directory" }); }

  try {
    const subdirs = await listSubdirs(parent);
    let up = true, upToRoots = false, upPath = null;
    if (process.platform === "win32") {
      const parsed = path.parse(parent);
      if (parsed.root === parent) { upToRoots = true; }
      else { upPath = path.resolve(parent, ".."); }
    } else {
      if (parent === "/") { upToRoots = true; }
      else { upPath = path.resolve(parent, ".."); }
    }
    res.json({ parent, subdirs, up, upToRoots, upPath });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/dir/up", async (req, res) => {
  const parent = req.query.parent;
  if (!parent) return res.status(400).json({ error: "parent required" });
  if (process.platform === "win32") {
    const parsed = path.parse(parent);
    if (parsed.root === parent) return res.json({ toRoots: true });
    return res.json({ parent: path.resolve(parent, ".."), toRoots: false });
  } else {
    if (parent === "/") return res.json({ toRoots: true });
    return res.json({ parent: path.resolve(parent, ".."), toRoots: false });
  }
});

// --- Start server ---
app.listen(PORT, HOST, () => {
  console.log(`Serving on http://${HOST}:${PORT}`);
  try {
    const { exec } = require("child_process");
    const url = `http://${HOST}:${PORT}/`;
    const cmd = process.platform === "win32" ? `start "" "${url}"`
      : process.platform === "darwin" ? `open "${url}"`
      : `xdg-open "${url}"`;
    exec(cmd);
  } catch {}
});
