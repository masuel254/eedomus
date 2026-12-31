// Relais caméras : tourne dans la machine virtuelle (Debian) de la Freebox.
// - sert les enregistrements Imou (morceaux de 10 min) et les clips de la Présence déposés sur la Freebox,
//   derrière Caddy (HTTPS), uniquement avec un jeton signé délivré par le serveur n8n (valable 1 jour) ;
// - « node relais.js hello » : se signale au serveur n8n (adresse publique, état), toutes les 15 min ;
// - « node relais.js pair CODE » : jumelage avec l'appli (code affiché dans Réglages) ;
// - « node relais.js clean » : supprime les vieux enregistrements (au-delà de RETENTION_DAYS, ou si le disque se remplit).
// Aucun module à installer (Node 18 de Debian). Réglages : /etc/relais/relais.env et /etc/relais/cameras.conf.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const ENVF = process.env.RELAIS_ENV || '/etc/relais/relais.env';
function loadEnv() {
  const e = {};
  try {
    fs.readFileSync(ENVF, 'utf8').split(/\r?\n/).forEach((l) => {
      const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) e[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    });
  } catch (x) { /* pas encore installé */ }
  return e;
}
function saveEnv(key, value) {
  let t = ''; try { t = fs.readFileSync(ENVF, 'utf8'); } catch (x) {}
  const line = key + '="' + String(value).replace(/"/g, '') + '"';
  const re = new RegExp('^' + key + '=.*$', 'm');
  t = re.test(t) ? t.replace(re, () => line) : t + (t && !t.endsWith('\n') ? '\n' : '') + line + '\n';
  fs.writeFileSync(ENVF, t, { mode: 0o600 });
}
let E = loadEnv();
const REC = () => E.REC_DIR || '/srv/relais/imou';
const PRES = () => E.PRESENCE_DIR || '';
const CAMS_FILE = '/etc/relais/cameras.conf';

function safeDir(id) { return String(id).replace(/[^A-Za-z0-9_-]/g, '_'); }
// ---------- Direct par la Freebox : la caméra est lue sur le réseau de la maison et renvoyée en morceaux d'1 s ----------
// Un ffmpeg par caméra regardée (copie sans réencodage), arrêté 45 s après la dernière demande. Fichiers en mémoire (/dev/shm).
const LIVE = {}, LIVE_ROOT = '/dev/shm/relais-live';
function liveStart(dir, fast) {
  // fast : caméra agrandie, réencodée avec une image complète par seconde (2 à 3 s de décalage) ; sinon simple copie (cases de la grille)
  const key = dir + (fast ? '' : '~c');
  let L = LIVE[key];
  if (L && L.proc && L.proc.exitCode === null && L.proc.signalCode === null) { L.at = Date.now(); return L; }
  let line = null; try { line = fs.readFileSync(CAMS_FILE, 'utf8').split(/\r?\n/).find((l) => l.trim() && safeDir(l.split('|')[0]) === dir); } catch (e) {}
  const url = line ? line.split('|')[2] : ''; if (!/^rtsp:/.test(url || '')) return null;
  const out = path.join(LIVE_ROOT, key); fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
  // H.265 : le dernier enregistrement dit le codec de la caméra (l'iPhone le veut étiqueté « hvc1 », en morceaux mp4)
  let hevc = false;
  try { const rd = path.join(REC(), dir), ns = fs.readdirSync(rd).filter((n) => /[.]mp4$/.test(n)).sort(); const last = ns[ns.length - 2] || ns[ns.length - 1];
    if (last) hevc = /hevc/.test(String(spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path.join(rd, last)], { encoding: 'utf8', timeout: 8000 }).stdout || '')); } catch (e) {}
  const args = ['-nostdin', '-v', 'error', '-rtsp_transport', 'tcp', '-timeout', '10000000', '-fflags', '+nobuffer+genpts', '-probesize', '400000', '-analyzeduration', '800000', '-i', url,
    '-map', '0:v:0'].concat(fast
      // image Imou 16:9 livrée en 640×480 : remise à sa vraie largeur ; une image complète par seconde
      ? ['-vf', 'scale=854:480,setsar=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '1', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0', '-b:v', '900k', '-maxrate', '1200k', '-bufsize', '900k']
      : ['-c:v', 'copy'].concat(hevc ? ['-tag:v', 'hvc1'] : [])).concat(['-map', '0:a:0?', '-c:a', 'aac', '-b:a', '32k', '-ar', '16000',
    '-f', 'hls', '-hls_time', '1', '-hls_list_size', '6', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_flags', 'delete_segments+independent_segments+omit_endlist', '-hls_segment_filename', path.join(out, 's%05d.m4s'), path.join(out, 'index.m3u8')]);
  const proc = spawn('ffmpeg', args, { stdio: 'ignore' });
  L = LIVE[key] = { proc, at: Date.now(), out, t0: Date.now() };
  proc.on('close', () => { if (LIVE[key] && LIVE[key].proc === proc) delete LIVE[key]; });
  return L;
}
setInterval(() => { Object.keys(LIVE).forEach((d) => { const L = LIVE[d]; if (Date.now() - L.at > 45000) { try { L.proc.kill('SIGTERM'); } catch (e) {} delete LIVE[d]; setTimeout(() => fs.rmSync(L.out, { recursive: true, force: true }), 2000); } }); }, 15000).unref(); // ne retient pas les commandes ponctuelles (hello, clean)
function liveServe(req, res, dir, file, tok, mode) {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(dir) || !/^(index[.]m3u8|init[.]mp4|s[0-9]{5}[.]m4s)$/.test(file)) return json(res, 404, { ok: false });
  const fast = mode !== 'c', L = liveStart(dir, fast); if (!L) return json(res, 404, { ok: false, error: 'no_camera' });
  const f = path.join(L.out, file);
  if (file !== 'index.m3u8') {
    return fs.readFile(f, (err, b) => {
      if (err) return json(res, 404, { ok: false });
      res.writeHead(200, Object.assign({ 'Content-Type': file === 'init.mp4' ? 'video/mp4' : 'video/iso.segment', 'Content-Length': b.length, 'Cache-Control': 'no-cache' }, CORS)); res.end(b);
    });
  }
  // liste de lecture : attend qu'il y ait au moins 2 morceaux (démarrage : 1 à 3 s), jeton ajouté à chaque adresse
  const t0 = Date.now();
  (function wait() {
    let txt = ''; try { txt = fs.readFileSync(f, 'utf8'); } catch (e) {}
    const n = (txt.match(/[.]m4s/g) || []).length;
    // au moins 2 s d'avance au démarrage (sinon la lecture saccade au début)
    if (n < (fast ? 3 : 1) && Date.now() - t0 < 15000 && L.proc.exitCode === null) return setTimeout(wait, 150);
    if (!n) return json(res, 504, { ok: false, error: 'camera_slow' });
    const q = '?t=' + encodeURIComponent(tok) + (fast ? '' : '&m=c');
    txt = txt.replace(/^(s[0-9]{5}[.]m4s)$/mg, '$1' + q).replace(/URI="init[.]mp4"/, 'URI="init.mp4' + q + '"');
    // l'iPhone démarre près du direct au lieu de 3 morceaux en arrière
    if (fast) txt = txt.replace('#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-START:TIME-OFFSET=-2.5');
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' }, CORS)); res.end(txt);
  })();
}

function cams() { // une ligne par caméra : id Imou|nom|adresse rtsp
  try {
    return fs.readFileSync(CAMS_FILE, 'utf8').split(/\r?\n/).filter((l) => l.trim() && l[0] !== '#')
      .map((l) => { const p = l.split('|'); return { id: p[0], name: p[1] || p[0], dir: safeDir(p[0]) }; });
  } catch (e) { return []; }
}
const pad = (n) => String(n).padStart(2, '0');
function local(d) { // la VM est réglée sur l'heure de Paris
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

// ---------- Jeton : « échéance.signature », signature = HMAC-SHA256(SECRET, 'relais|' + échéance) ----------
function okToken(t) {
  const m = /^([0-9]{9,11})\.([0-9a-f]{64})$/.exec(String(t || ''));
  if (!m || !E.SECRET) return false;
  const exp = Number(m[1]), now = Date.now() / 1000;
  if (exp < now || exp > now + 3 * 86400) return false;
  const want = crypto.createHmac('sha256', E.SECRET).update('relais|' + m[1]).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}

// ---------- Enregistrements Imou : REC_DIR/<caméra>/AAAAMMJJ-HHMMSS.mp4 ----------
// Un morceau terminé commence par « ftyp » puis « moov » (ffmpeg le réécrit ainsi à la fin des 10 min) :
// sinon il est encore en cours d'écriture, ou a été coupé net (illisible), et on ne le montre pas.
const headOk = new Map();
function complete(p, st) {
  const k = p + '|' + st.size;
  if (headOk.has(k)) return headOk.get(k);
  let ok = false;
  try {
    const fd = fs.openSync(p, 'r'), b = Buffer.alloc(64); fs.readSync(fd, b, 0, 64, 0); fs.closeSync(fd);
    const n = b.readUInt32BE(0);
    ok = b.toString('latin1', 4, 8) === 'ftyp' && n >= 8 && n <= 56 && b.toString('latin1', n + 4, n + 8) === 'moov';
  } catch (e) {}
  if (ok || Date.now() - st.mtimeMs > 900000) { headOk.set(k, ok); if (headOk.size > 30000) headOk.clear(); }
  return ok;
}
// ---------- Transcriptions ----------
const TRDIR = '/var/lib/relais/tr';
function trHash(file) { return crypto.createHash('sha1').update(file).digest('hex').slice(0, 20); }
function trFile(v) {
  v = String(v || ''); let file = null;
  const mm = /^\/v\/imou\/([A-Za-z0-9_-]+)\/([0-9]{8}-[0-9]{6}\.mp4)$/.exec(v);
  if (mm) file = path.join(REC(), mm[1], mm[2]);
  else if (v.indexOf('/v/presence/') === 0) { const rel = v.slice(12).split('/').map(decodeURIComponent).join('/'); if (!/(^|\/)\.\.?(\/|$)/.test(rel)) file = path.join(PRES(), rel); }
  return file && fs.existsSync(file) ? file : null;
}
let trList = { at: 0, names: [] };
function trState(name) { try { const s = JSON.parse(fs.readFileSync(path.join(TRDIR, name), 'utf8')).state; return s === 'ready' || s === 'building' ? s : null; } catch (e) { return null; } }
// transcriptions faites ou en cours pour une tranche : la tranche entière (tr) et les moments de mouvement (trs)
function trOf(file) {
  if (Date.now() - trList.at > 5000) { try { trList = { at: Date.now(), names: fs.readdirSync(TRDIR) }; } catch (e) { trList = { at: Date.now(), names: [] }; } }
  const h = trHash(file), o = {};
  trList.names.forEach((n) => {
    if (n.slice(0, 20) !== h) return;
    if (n === h + '.json') { const st = trState(n); if (st) o.tr = st; return; }
    const m = /^[0-9a-f]{20}-([0-9]+)-([0-9]+)\.json$/.exec(n); if (!m) return;
    const st = trState(n); if (st) (o.trs = o.trs || []).push({ a: +m[1], d: +m[2], st });
  });
  return o;
}

function imouDay(cam, date) {
  const dir = path.join(REC(), safeDir(cam));
  const day = date.replace(/-/g, '');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^[0-9]{8}-[0-9]{6}\.mp4$/.test(n)).sort(); } catch (e) { return { records: [], recording: false }; }
  const out = []; let recording = false;
  names.forEach((n, i) => {
    if (n.slice(0, 8) !== day) return;
    let st; try { st = fs.statSync(path.join(dir, n)); } catch (e) { return; }
    // le morceau en cours d'écriture n'est pas encore lisible (il le sera à la fin des 10 min)
    if (st.size < 20000 || !complete(path.join(dir, n), st)) { if (i === names.length - 1) recording = true; return; }
    const b = new Date(+n.slice(0, 4), +n.slice(4, 6) - 1, +n.slice(6, 8), +n.slice(9, 11), +n.slice(11, 13), +n.slice(13, 15));
    const e = st.mtimeMs > b.getTime() && st.mtimeMs - b.getTime() < 3600000 ? new Date(st.mtimeMs) : new Date(b.getTime() + 600000);
    // transcriptions déjà faites ou en cours dans cette tranche (repères dans la liste de l'appli)
    out.push(Object.assign({ begin: local(b), end: local(e), type: 'regular', size: st.size, url: '/v/imou/' + safeDir(cam) + '/' + n }, trOf(path.join(dir, n))));
  });
  out.reverse();
  return { records: out, recording };
}

// ---------- Clips de la Présence (dossier FTP sur la Freebox) ----------
// Plus de 20 000 vidéos sur le disque réseau : on garde un index en mémoire, et on ne relit que les dossiers modifiés.
let presCache = { at: 0, list: [] };
const presDirs = {}; // dossier -> { mtime, clips: [...], subs: [...] }
function clipTime(rel, st) {
  // date dans le nom (2026-11-22_18-05-03, 20261122_180503…) ou nombre de secondes ; sinon date du fichier
  const b = path.basename(rel);
  let m = /(20[0-9]{2})[-_.]?([01][0-9])[-_.]?([0-3][0-9])[-_T. ]?([0-2][0-9])[-_.:h]?([0-5][0-9])(?:[-_.:m]?([0-5][0-9])(?![0-9A-Za-z]))?/.exec(b);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  m = /(1[6-9][0-9]{8})/.exec(b);
  if (m) return new Date(+m[1] * 1000);
  return new Date(st.mtimeMs);
}
function presScanDir(root, d, depth, out) {
  let dst; try { dst = fs.statSync(d); } catch (e) { return; }
  let c = presDirs[d];
  if (!c || c.mtime !== dst.mtimeMs) {
    c = { mtime: dst.mtimeMs, clips: [], subs: [] };
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    ents.forEach((en) => {
      const p = path.join(d, en.name);
      if (en.isDirectory()) { if (depth < 6) c.subs.push(p); return; }
      if (!/\.(mp4|m4v|mov)$/i.test(en.name)) return;
      let st; try { st = fs.statSync(p); } catch (e) { return; }
      if (st.size < 20000 || Date.now() - st.mtimeMs < 10000) { c.mtime = -1; return; } // encore en cours d'envoi : dossier relu la prochaine fois
      const rel = path.relative(root, p), t = clipTime(rel, st);
      c.clips.push({ time: Math.floor(t.getTime() / 1000), begin: local(t), end: local(new Date(Math.max(st.mtimeMs, t.getTime()))), size: st.size,
        url: '/v/presence/' + rel.split(path.sep).map(encodeURIComponent).join('/') });
    });
    presDirs[d] = c;
  }
  c.clips.forEach((x) => out.push(x));
  c.subs.forEach((sd) => presScanDir(root, sd, depth + 1, out));
}
function presRefresh() {
  const root = PRES(), list = [];
  if (root) presScanDir(root, root, 0, list);
  list.sort((a, b) => b.time - a.time);
  presCache = { at: Date.now(), list };
}
function presList() {
  if (!presCache.at) presRefresh();
  else if (Date.now() - presCache.at > 30000 && !presCache.busy) { presCache.busy = true; setImmediate(presRefresh); } // mise à jour derrière, on répond tout de suite
  return presCache.list;
}

// ---------- État (pour Réglages dans l'appli et pour le serveur) ----------
let statusCache = { at: 0, data: null };
function status() {
  if (statusCache.data && Date.now() - statusCache.at < 60000) return statusCache.data;
  let disk = null;
  try { const s = fs.statfsSync(REC()); disk = { freeGb: Math.round(s.bavail * s.bsize / 1e9), totalGb: Math.round(s.blocks * s.bsize / 1e9) }; } catch (e) {}
  const list = cams().map((c) => {
    let names = []; try { names = fs.readdirSync(path.join(REC(), c.dir)).filter((n) => /\.mp4$/.test(n)).sort(); } catch (e) {}
    let last = null, bytes = 0;
    names.forEach((n) => { try { const st = fs.statSync(path.join(REC(), c.dir, n)); bytes += st.size; last = st.mtimeMs; } catch (e) {} });
    return { id: c.id, name: c.name, files: names.length, gb: Math.round(bytes / 1e8) / 10, lastWrite: last ? Math.floor(last / 1000) : null,
      ok: !!last && Date.now() - last < 120000, from: names[0] ? names[0].slice(0, 8) : null };
  });
  const pl = presList();
  const data = { ok: true, version: 1, disk, retention: +E.RETENTION_DAYS || 14, cams: list, presence: { dir: !!PRES(), clips: pl.length, last: pl[0] ? pl[0].time : null } };
  statusCache = { at: Date.now(), data };
  return data;
}

// ---------- Serveur HTTP (Caddy fait le HTTPS devant) ----------
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length' };
function json(res, code, data) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS));
  res.end(JSON.stringify(data));
}
function sendFile(req, res, root, rel) {
  const base = path.resolve(root), file = path.resolve(base, rel);
  if (!root || !file.startsWith(base + path.sep)) return json(res, 403, { ok: false, error: 'not_allowed' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { ok: false, error: 'not_found' });
    const h = Object.assign({ 'Content-Type': /\.mov$/i.test(file) ? 'video/quicktime' : 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' }, CORS);
    const m = /^bytes=([0-9]*)-([0-9]*)$/.exec(req.headers.range || '');
    let start = 0, end = st.size - 1, code = 200;
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') start = Math.max(0, st.size - Number(m[2]));
      else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), st.size - 1); }
      if (start > end || start >= st.size) { res.writeHead(416, Object.assign({ 'Content-Range': 'bytes */' + st.size }, CORS)); return res.end(); }
      code = 206; h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
    }
    h['Content-Length'] = end - start + 1;
    res.writeHead(code, h);
    if (req.method === 'HEAD') return res.end();
    const s = fs.createReadStream(file, { start, end });
    s.on('error', () => res.destroy());
    res.on('close', () => s.destroy());
    s.pipe(res);
  });
}
function serve() {
  const port = Number(E.PORT) || 8080;
  http.createServer((req, res) => {
    let u; try { u = new URL(req.url, 'http://x'); } catch (e) { return json(res, 400, { ok: false }); }
    if (req.method === 'OPTIONS') { res.writeHead(204, Object.assign({ 'Access-Control-Allow-Methods': 'GET, HEAD' }, CORS)); return res.end(); }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false });
    if (u.pathname === '/ping') return json(res, 200, { ok: true }); // seul accès sans jeton (vérifier que le relais répond)
    if (!okToken(u.searchParams.get('t'))) return json(res, 401, { ok: false, error: 'unauthorized' });
    try {
      const lv = /^[/]live[/]([A-Za-z0-9_-]+)[/]([A-Za-z0-9._-]+)$/.exec(u.pathname);
      // préchauffage : l'onglet Caméras est ouvert, le direct est préparé pour démarrer tout de suite à l'agrandissement
      if (lv && lv[2] === 'warm') { const ok = /^[A-Za-z0-9_-]{1,40}$/.test(lv[1]) && !!liveStart(lv[1], true); return json(res, ok ? 200 : 404, { ok }); }
      if (lv) return liveServe(req, res, lv[1], lv[2], u.searchParams.get('t'), u.searchParams.get('m'));
      if (u.pathname === '/api/status') return json(res, 200, status());
      // diagnostic (avec jeton) : journal des tâches du relais, mémoire, durée de marche ; pour comprendre un blocage à distance
      if (u.pathname === '/api/diag') {
        const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 }); return String(r.stdout || '') + String(r.stderr || ''); };
        return json(res, 200, { ok: true, uptime: run('uptime', []).trim(), mem: run('free', ['-m']), boots: run('journalctl', ['--list-boots', '--no-pager']).split('\n').slice(-4),
          clean: run('systemctl', ['status', 'relais-clean.service', 'relais-clean.timer', '--no-pager', '-n', '0']),
          procs: run('bash', ['-c', 'ps -eo pid,etimes,pcpu,rss,stat,ni,args --sort=-pcpu | grep -E "whisper|transcribe|ffmpeg -nostdin -v error -y -ss|python3" | grep -v grep | cut -c1-200']),
          units: run('bash', ['-c', 'systemctl list-units "relais-tr-*" --no-pager --plain --no-legend']),
          cams: run('journalctl', ['-u', /^[A-Za-z0-9_-]{1,40}$/.test(u.searchParams.get('unit') || '') ? 'relais-cam@' + u.searchParams.get('unit') : 'relais-cam@*', '-n', String(Math.min(2000, Number(u.searchParams.get('cn')) || 60)), '--no-pager', '-o', 'short-iso'].concat(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(u.searchParams.get('since') || '') ? ['--since', u.searchParams.get('since')] : [])),
          journal: run('journalctl', ['-u', 'relais-clean', '-u', 'relais-web', '-n', String(Math.min(400, Number(u.searchParams.get('n')) || 120)), '--no-pager', '-o', 'short-iso']),
          oom: run('journalctl', ['-k', '-g', 'oom|Out of memory|killed process', '-n', '20', '--no-pager']) });
      }
      // test de joignabilité d'un appareil du réseau de la maison (jeton obligatoire, adresses privées seulement) : ping, voisinage, port RTSP
      if (u.pathname === '/api/probe') {
        const ip = u.searchParams.get('ip') || '', port = Number(u.searchParams.get('port')) || 554;
        if (!/^192[.]168[.][0-9]{1,3}[.][0-9]{1,3}$/.test(ip) || port < 1 || port > 65535) return json(res, 403, { ok: false, error: 'not_allowed' });
        const run = (cmd, args, t) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: t || 8000 }); return (String(r.stdout || '') + String(r.stderr || '')).trim(); };
        const tcp = run('bash', ['-c', 'timeout 4 bash -c "exec 3<>/dev/tcp/' + ip + '/' + port + '" 2>&1 && echo ouvert || echo ferme']);
        return json(res, 200, { ok: true, ping: run('ping', ['-c', '2', '-W', '2', ip]).split('\n').slice(-2).join(' | '), neigh: run('ip', ['neigh', 'show', ip]), tcp, route: run('ip', ['-4', 'route', 'get', ip]) });
      }
      // test d'ouverture du flux d'une caméra (jeton obligatoire) : même ouverture que l'enregistreur, message d'erreur rendu sans mot de passe ni adresse de session
      if (u.pathname === '/api/probestream') {
        const id = u.searchParams.get('cam') || '', ip = u.searchParams.get('ip') || '';
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || (ip && !/^192[.]168[.][0-9]{1,3}[.][0-9]{1,3}$/.test(ip))) return json(res, 403, { ok: false, error: 'not_allowed' });
        let line = null; try { line = fs.readFileSync(CAMS_FILE, 'utf8').split(/\r?\n/).find((l) => l.trim() && safeDir(l.split('|')[0]) === id); } catch (e) {}
        let url = line ? String(line.split('|')[2] || '') : '';
        if (!/^rtsp:[/][/]/.test(url)) return json(res, 404, { ok: false, error: 'no_rtsp_camera' });
        if (ip) url = url.replace(/@[^:/]+/, '@' + ip);
        const secret = (/^rtsp:[/][/]([^@]*)@/.exec(url) || [])[1] || '', pw = secret.indexOf(':') >= 0 ? secret.slice(secret.indexOf(':') + 1) : '';
        const t0 = Date.now();
        const r = spawnSync('timeout', ['40', 'ffprobe', '-v', 'error', '-rtsp_transport', 'tcp', '-timeout', '20000000', '-analyzeduration', '10000000', '-probesize', '5000000', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', url], { encoding: 'utf8', timeout: 45000 });
        let out = (String(r.stdout || '') + ' | ' + String(r.stderr || '')).replace(/rtsp:[/][/][^@\s]*@/g, 'rtsp://***@');
        if (pw) out = out.split(pw).join('***');
        return json(res, 200, { ok: true, code: r.status, sec: Math.round((Date.now() - t0) / 100) / 10, out: out.trim().slice(0, 600) });
      }
      // nouvelle adresse d'une caméra RTSP (jeton obligatoire, adresses privées seulement) : remplace l'adresse dans la liste puis relance son enregistrement
      if (u.pathname === '/api/camip') {
        const id = u.searchParams.get('cam') || '', ip = u.searchParams.get('ip') || '';
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || !/^192[.]168[.][0-9]{1,3}[.][0-9]{1,3}$/.test(ip)) return json(res, 403, { ok: false, error: 'not_allowed' });
        let conf = ''; try { conf = fs.readFileSync(CAMS_FILE, 'utf8'); } catch (e) { return json(res, 500, { ok: false }); }
        let done = false;
        const out = conf.split(/\r?\n/).map((l) => {
          const f = l.split('|');
          if (!l.trim() || safeDir(f[0]) !== id || !/^rtsp:[/][/]/.test(f[2] || '')) return l;
          f[2] = f[2].replace(/@[^:/]+/, '@' + ip); done = true; return f.join('|');
        }).join('\n');
        if (!done) return json(res, 404, { ok: false, error: 'no_rtsp_camera' });
        fs.writeFileSync(CAMS_FILE + '.tmp', out); fs.renameSync(CAMS_FILE + '.tmp', CAMS_FILE);
        try { fs.writeFileSync('/var/lib/relais/fail-' + id, '0'); } catch (e) {}
        spawnSync('systemctl', ['restart', 'relais-cam@' + id + '.service'], { timeout: 20000 });
        return json(res, 200, { ok: true, cam: id, ip });
      }
      if (u.pathname === '/api/imou') {
        const cam = u.searchParams.get('cam') || '', date = u.searchParams.get('date') || '';
        if (!cams().some((c) => c.id === cam) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) return json(res, 403, { ok: false, error: 'not_allowed' });
        const r = imouDay(cam, date);
        return json(res, 200, { ok: true, cam, date, records: r.records, recording: r.recording });
      }
      if (u.pathname === '/api/gate') {
        const days = Math.min(14, Math.max(1, +u.searchParams.get('days') || 7)), from = local(new Date(Date.now() - days * 86400000));
        return json(res, 200, { ok: true, events: gateList().filter((x) => x.date >= from) });
      }
      if (u.pathname === '/api/presence') {
        const date = u.searchParams.get('date') || '';
        const all = presList();
        return json(res, 200, { ok: true, date, clips: /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date) ? all.filter((c) => c.begin.slice(0, 10) === date) : all.slice(0, 200) });
      }
      // diagnostic de la reconnaissance des personnes sur un enregistrement Imou
      if (u.pathname === '/api/detecttest') {
        const m2 = /^([A-Za-z0-9_-]+)\/([0-9]{8}-[0-9]{6}\.mp4)$/.exec(u.searchParams.get('f') || '');
        if (!m2) return json(res, 403, { ok: false });
        const file = path.join(REC(), m2[1], m2[2]);
        const r = spawnSync('python3', ['/opt/relais/detect.py', file, u.searchParams.get('off') || '0', u.searchParams.get('dur') || '20'], { encoding: 'utf8', timeout: 180000, env: Object.assign({}, process.env, { DETECT_DEBUG: '1', DETECT_MODE: u.searchParams.get('mode') || 'safe' }) });
        const v = spawnSync('python3', ['-c', 'import cv2; print(cv2.__version__)'], { encoding: 'utf8' });
        const im = spawnSync('ffmpeg', ['-v', 'error', '-ss', u.searchParams.get('off') || '0', '-i', file, '-frames:v', '1', '-vf', 'scale=320:-1', '-f', 'mjpeg', 'pipe:1'], { timeout: 60000, maxBuffer: 4e6 });
        const dsum = String(spawnSync('md5sum', ['/opt/relais/detect.py'], { encoding: 'utf8' }).stdout || '').slice(0, 8);
        let sizes = {}; try { fs.readdirSync('/opt/relais/models').forEach((n) => { sizes[n] = fs.statSync('/opt/relais/models/' + n).size; }); } catch (e) {}
        return json(res, 200, { ok: true, out: r.stdout, err: String(r.stderr || '').slice(-1500), cv: v.stdout, sizes, dsum, img: im.stdout && im.stdout.length ? Buffer.from(im.stdout).toString('base64') : null, imerr: String(im.stderr || '').slice(-300), ffv: String(spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).stdout || '').split('\n')[0] });
      }
      if (u.pathname === '/api/summary' || u.pathname === '/api/summary/build') {
        const date = u.searchParams.get('date') || '';
        if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) return json(res, 403, { ok: false, error: 'not_allowed' });
        if (u.pathname === '/api/summary/build') startSummary(date);
        return json(res, 200, sumState(date));
      }
      // transcription de ce qui se dit dans une vidéo (à la demande, faite ici, gardée ensuite)
      // vidéo à enregistrer sur l'iPhone : le moment d'un mouvement découpé (sans réencodage), éventuellement sur deux tranches
      if (u.pathname === '/api/clip') {
        const file = trFile(u.searchParams.get('v')), file2 = u.searchParams.get('v2') ? trFile(u.searchParams.get('v2')) : null;
        const a = Math.round(Number(u.searchParams.get('a'))), d = Math.round(Number(u.searchParams.get('d')));
        if (!file || (u.searchParams.get('v2') && !file2) || !(a >= 0 && a <= 3600 && d >= 3 && d <= 1800)) return json(res, 404, { ok: false, error: 'not_found' });
        const dir = '/var/lib/relais/clips'; fs.mkdirSync(dir, { recursive: true });
        const name = trHash(file) + '-' + a + '-' + d + (file2 ? '-2' : '') + '.mp4', out = path.join(dir, name);
        const list = path.join(dir, name + '.txt');
        clipMake(out, [async () => {
          fs.writeFileSync(list, "file '" + file.replace(/'/g, "'\\''") + "'\ninpoint " + a + '\n' + (file2 ? "file '" + file2.replace(/'/g, "'\\''") + "'\n" : ''));
          const r = await runAsync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-t', String(d), '-c', 'copy', '-movflags', '+faststart', out + '.tmp.mp4'], 120000);
          try { fs.unlinkSync(list); } catch (e) {}
          if (r.status !== 0) { try { fs.unlinkSync(out + '.tmp.mp4'); } catch (e) {} return false; }
          fs.renameSync(out + '.tmp.mp4', out); return true;
        }]).then((okk) => okk ? sendFile(req, res, dir, name) : json(res, 500, { ok: false, error: 'cut_failed' }));
        return;
      }
      // vidéo HD (lue chez Imou depuis la carte SD de la caméra) à enregistrer sur l'iPhone : copiée ici en mp4, sans réencodage
      if (u.pathname === '/api/hdclip') {
        const src = String(u.searchParams.get('u') || '');
        if (!/^https:[/][/][a-z0-9.-]+[.](imoulife|easy4ip)[.]com(:[0-9]+)?[/][^ ]+[.]m3u8([?][^ ]*)?$/.test(src)) return json(res, 403, { ok: false, error: 'not_allowed' });
        const dir = '/var/lib/relais/clips'; fs.mkdirSync(dir, { recursive: true });
        const name = 'hd-' + crypto.createHash('sha1').update(src.split('?')[0]).digest('hex').slice(0, 20) + '.mp4', out = path.join(dir, name);
        let detail = '';
        clipMake(out, [async () => {
          for (const audio of [true, false]) {
            const r = await runAsync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-extension_picky', '0', '-i', src, '-t', '1800'].concat(audio ? ['-c', 'copy', '-bsf:a', 'aac_adtstoasc'] : ['-map', '0:v:0', '-c', 'copy']).concat(['-movflags', '+faststart', out + '.tmp.mp4']), 240000);
            if (r.status === 0) { fs.renameSync(out + '.tmp.mp4', out); return true; }
            detail = String(r.stderr || '').replace(/https?:[/][/][^ ]+/g, '<url>').slice(-300);
          }
          try { fs.unlinkSync(out + '.tmp.mp4'); } catch (e) {}
          return false;
        }]).then((okk) => okk ? sendFile(req, res, dir, name) : json(res, 502, { ok: false, error: 'hd_failed', detail }));
        return;
      }
      if (u.pathname === '/api/tr') {
        // v : tranche de 10 min ; a et d (secondes) : seulement le moment d'un mouvement ; v2 : tranche suivante s'il est à cheval sur deux
        const file = trFile(u.searchParams.get('v')), file2 = u.searchParams.get('v2') ? trFile(u.searchParams.get('v2')) : null;
        if (!file || (u.searchParams.get('v2') && !file2)) return json(res, 404, { ok: false, error: 'not_found' });
        const a = Math.round(Number(u.searchParams.get('a'))), d = Math.round(Number(u.searchParams.get('d')));
        const win = u.searchParams.has('d') && a >= 0 && a <= 3600 && d >= 5 && d <= 1200;
        fs.mkdirSync(TRDIR, { recursive: true });
        const out = path.join(TRDIR, trHash(file) + (win ? '-' + a + '-' + d : '') + '.json');
        let cur = null; try { cur = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (e) {}
        const unit = 'relais-tr-' + path.basename(out, '.json');
        // tâche arrêtée en route (manque de mémoire, redémarrage) : relancée ; une tâche en attente ou en cours n'est jamais doublée
        const running = cur && cur.state === 'building' && spawnSync('systemctl', ['is-active', '--quiet', unit]).status === 0;
        const stale = cur && cur.state === 'building' && !running;
        // résultats d'une ancienne version de la transcription (erronée) : refaits
        const old = cur && cur.state === 'ready' && cur.v !== 2;
        if (old && !u.searchParams.get('go')) cur = null;
        if ((u.searchParams.get('go') && (!cur || cur.state === 'error' || old)) || stale) { // interrompue : relancée d'office
          fs.writeFileSync(out, JSON.stringify({ state: 'building', step: 'démarrage', done: 0, total: 0 }));
          // priorité très basse : les enregistrements et l'appli passent toujours avant
          spawnSync('systemd-run', ['--quiet', '--collect', '--unit', unit, '-p', 'Nice=19', '-p', 'CPUWeight=10', '-p', 'IOWeight=10', '-p', 'MemoryMax=700M',
            '/opt/relais/transcribe.sh', file, out].concat(win ? [String(a), String(d)].concat(file2 ? [file2] : []) : []), { timeout: 20000 });
          cur = { state: 'building', step: 'démarrage' };
        }
        return json(res, 200, Object.assign({ ok: true }, cur || { state: 'none' }));
      }
      const rs = /^\/v\/resume\/([0-9]{4}-[0-9]{2}-[0-9]{2}\.mp4)$/.exec(u.pathname);
      if (rs) return sendFile(req, res, SUMDIR(), rs[1]);
      let m = /^\/v\/imou\/([A-Za-z0-9_-]+)\/([0-9]{8}-[0-9]{6}\.mp4)$/.exec(u.pathname);
      if (m) return sendFile(req, res, REC(), m[1] + '/' + m[2]);
      if (u.pathname.indexOf('/v/presence/') === 0) {
        const rel = u.pathname.slice('/v/presence/'.length).split('/').map(decodeURIComponent).join('/');
        if (/(^|\/)\.\.?(\/|$)/.test(rel)) return json(res, 403, { ok: false });
        return sendFile(req, res, PRES(), rel);
      }
    } catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
    json(res, 404, { ok: false, error: 'not_found' });
  }).listen(port, '127.0.0.1', () => { console.log('Relais caméras à l’écoute sur 127.0.0.1:' + port); setTimeout(presRefresh, 1000); });
  // filet de sécurité : si la tâche des 15 min est bloquée, le relais donne quand même de ses nouvelles au serveur
  // et relance la tâche (mise à jour comprise) ; un état « injoignable » ne dure ainsi pas plus de 30 min
  setInterval(() => {
    let last = 0; try { last = fs.statSync('/var/lib/relais/hello-ok').mtimeMs; } catch (e) {}
    if (Date.now() - last < 30 * 60000) return;
    console.log('Filet de sécurité : pas de signal au serveur depuis 30 min, relance');
    hello().catch((e) => console.error('Signal au serveur impossible : ' + (e && e.message || e)));
    spawnSync('systemctl', ['kill', '--signal=KILL', 'relais-clean.service'], { timeout: 20000 });
    spawnSync('systemctl', ['start', '--no-block', 'relais-clean.service'], { timeout: 20000 });
  }, 10 * 60000);
  setInterval(() => { E = loadEnv(); }, 60000); // réglages relus sans redémarrer
}

// ---------- Nettoyage ----------
function clean() {
  // vidéos découpées pour l'iPhone : gardées un jour
  try { const cd = '/var/lib/relais/clips'; fs.readdirSync(cd).forEach((n) => { const f = path.join(cd, n); if (Date.now() - fs.statSync(f).mtimeMs > 86400000) fs.rmSync(f, { force: true }); }); } catch (e) {}
  const days = Number(E.RETENTION_DAYS) || 14, minFree = (Number(E.MIN_FREE_GB) || 30) * 1e9;
  const limit = Date.now() - days * 86400000, files = [];
  let dirs = []; try { dirs = fs.readdirSync(REC()); } catch (e) { return; }
  dirs.forEach((d) => {
    let ns = []; try { ns = fs.readdirSync(path.join(REC(), d)); } catch (e) { return; }
    ns.filter((n) => /^[0-9]{8}-[0-9]{6}\.mp4$/.test(n)).forEach((n) => files.push({ p: path.join(REC(), d, n), n }));
  });
  files.sort((a, b) => (a.n < b.n ? -1 : 1));
  let gone = 0;
  files.forEach((f) => {
    const b = new Date(+f.n.slice(0, 4), +f.n.slice(4, 6) - 1, +f.n.slice(6, 8), +f.n.slice(9, 11), +f.n.slice(11, 13));
    if (b.getTime() < limit) { try { fs.unlinkSync(f.p); gone++; } catch (e) {} f.gone = true; }
  });
  // disque presque plein : on supprime les plus anciens, toutes caméras confondues
  const free = () => { try { const s = fs.statfsSync(REC()); return s.bavail * s.bsize; } catch (e) { return Infinity; } };
  for (const f of files) { if (free() >= minFree) break; if (f.gone) continue; try { fs.unlinkSync(f.p); gone++; } catch (e) {} }
  console.log('Nettoyage : ' + gone + ' fichier(s) supprimé(s)');
  cleanPresence();
  cleanSummaries();
  nightlySummary();
}
// Vidéos de la Présence : rangées par Netatmo dans PRESENCE_DIR/AAAA/MM/JJ/. On ne supprime que les vidéos
// de ces dossiers datés, au-delà de PRESENCE_RETENTION_DAYS (0 ou absent : on ne supprime rien).
function cleanPresence() {
  const root = PRES(), days = Number(E.PRESENCE_RETENTION_DAYS) || 0;
  if (!root || days < 7) return;
  const limit = new Date(Date.now() - days * 86400000), lim = limit.getFullYear() * 10000 + (limit.getMonth() + 1) * 100 + limit.getDate();
  const ls = (d) => { try { return fs.readdirSync(d).filter((n) => /^[0-9]+$/.test(n)); } catch (e) { return []; } };
  let gone = 0;
  ls(root).filter((y) => y.length === 4).forEach((y) => ls(path.join(root, y)).filter((mo) => mo.length === 2).forEach((mo) => {
    ls(path.join(root, y, mo)).filter((d) => d.length === 2).forEach((d) => {
      if (Number(y + mo + d) >= lim) return;
      const dir = path.join(root, y, mo, d);
      let names = []; try { names = fs.readdirSync(dir); } catch (e) { return; }
      names.filter((n) => /\.(mp4|m4v|mov|jpg)$/i.test(n)).forEach((n) => { try { fs.unlinkSync(path.join(dir, n)); gone++; } catch (e) {} });
      try { fs.rmdirSync(dir); } catch (e) { /* pas vide : on laisse */ }
    });
    try { fs.rmdirSync(path.join(root, y, mo)); } catch (e) {}
  }));
  if (gone) console.log('Présence : ' + gone + ' vieille(s) vidéo(s) supprimée(s)');
}

// ---------- Échanges avec le serveur n8n ----------
async function post(body) {
  if (!E.API) throw new Error('API absente dans ' + ENVF);
  // 2 min au plus : un serveur qui ne répond pas ne doit jamais bloquer la tâche des 15 min
  const r = await fetch(E.API, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error((j && j.error) || 'HTTP ' + r.status);
  return j;
}
async function hello(fresh) {
  const ts = Math.floor(Date.now() / 1000), url = E.PUBLIC_URL;
  const sig = crypto.createHmac('sha256', E.SECRET).update('hello|' + url + '|' + ts).digest('hex');
  let st = null; try { st = status(); } catch (e) {}
  // copie de sécurité des données du serveur (historiques, réglages de l'appli) : gardée ici, jamais effacée ;
  // ses tailles sont annoncées, et elle est renvoyée en entier si le serveur l'a demandée (mémoire perdue)
  const BF = '/var/lib/relais/sauvegarde.json', OLDW = '/var/lib/relais/eau.json';
  let B = {}; try { B = JSON.parse(fs.readFileSync(BF, 'utf8')); } catch (e) {}
  try { if (!B.water && fs.existsSync(OLDW)) { const W = JSON.parse(fs.readFileSync(OLDW, 'utf8')); B.water = { d: W.d || {} }; B.whp = W.h || {}; } } catch (e) {}
  const sizes = {}; Object.keys(B).forEach((k) => { if (k !== 'at') sizes[k] = JSON.stringify(B[k]).length; });
  if (st) { st.bak = { at: B.at || null, sizes }; st.water = { days: Object.keys((B.water && B.water.d) || {}).length }; }
  let wantB = false; try { wantB = fs.existsSync('/var/lib/relais/sauvegarde-demande'); } catch (e) {}
  const j = await post({ action: 'relay.hello', url, ts, sig, status: st, fresh: !!fresh, backup: wantB ? B : undefined });
  if (wantB) { try { fs.unlinkSync('/var/lib/relais/sauvegarde-demande'); } catch (e) {} console.log('Sauvegarde renvoyée au serveur (' + (j.restored || 0) + ' élément(s) retrouvé(s))'); }
  if (j.backup && typeof j.backup === 'object') {
    // on complète la copie sans jamais rien effacer (un élément disparu côté serveur reste ici)
    const fill = (dst, src, depth) => { Object.keys(src).forEach((k) => {
      const v = src[k];
      if (depth < 3 && v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) fill(dst[k], v, depth + 1);
      else dst[k] = v;
    }); };
    const prevW = Object.assign({}, (B.water && B.water.d) || {});
    fill(B, j.backup, 0);
    // eau : un jour connu ne baisse jamais (compteur remis à zéro, piles changées)
    if (B.water && B.water.d) Object.keys(prevW).forEach((k) => { if (B.water.d[k] == null || B.water.d[k] < prevW[k]) B.water.d[k] = prevW[k]; });
    try {
      fs.mkdirSync('/var/lib/relais', { recursive: true });
      fs.writeFileSync(BF + '.tmp', JSON.stringify(B)); fs.renameSync(BF + '.tmp', BF);
      // une copie par jour gardée 30 jours (en cas d'erreur, on peut revenir en arrière)
      const day = local(new Date()).slice(0, 10), dd = '/var/lib/relais/sauvegardes';
      fs.mkdirSync(dd, { recursive: true }); fs.copyFileSync(BF, path.join(dd, day + '.json'));
      fs.readdirSync(dd).sort().slice(0, -30).forEach((n) => { try { fs.unlinkSync(path.join(dd, n)); } catch (e) {} });
      console.log('Sauvegarde des données à jour (' + Math.round(JSON.stringify(B).length / 1024) + ' ko)');
    } catch (e) { console.error('Sauvegarde impossible : ' + e.message); }
  }
  if (j.cfg && j.cfg.bakWant) { try { fs.writeFileSync('/var/lib/relais/sauvegarde-demande', '1'); } catch (e) {} }
  console.log('Serveur prévenu : ' + (j.url || url));
  try { fs.mkdirSync('/var/lib/relais', { recursive: true }); fs.writeFileSync('/var/lib/relais/hello-ok', String(Date.now())); } catch (e) {}
  // réglages décidés côté serveur (durées de conservation)
  const C = j.cfg || {};
  [['RETENTION_DAYS', C.retention], ['PRESENCE_RETENTION_DAYS', C.presRetention]].forEach(([k, v]) => {
    if (Number(v) >= 7 && Number(v) <= 365 && String(E[k]) !== String(v)) { saveEnv(k, Number(v)); console.log(k + ' = ' + v); }
  });
  // compte BYD de la voiture (saisi dans l'appli Maison) : pour le service relais-byd ; vide = connexion arrêtée
  if (C.byd && typeof C.byd === 'object') {
    [['BYD_USER', C.byd.user], ['BYD_PASS', C.byd.pass], ['BYD_COUNTRY', C.byd.country || 'FR']].forEach(([k, v]) => {
      v = String(v || '').replace(/[\r\n]/g, ''); if (String(E[k] || '') !== v) { saveEnv(k, v); console.log(k + (k === 'BYD_PASS' ? ' (mot de passe) mis à jour' : ' = ' + (k === 'BYD_USER' ? v.replace(/^(.).*(@.*)$/, '$1…$2') : v))); }
    });
    E = loadEnv();
  }
  // caméra Présence (Netatmo) : enregistrement continu de son flux en qualité moyenne, lu sur le réseau de la maison
  try { await presLive(C.presLive); } catch (e) { console.error('Présence en continu : ' + (e && e.message || e)); }
  // nouveau nom internet décidé côté serveur : certificat HTTPS (Caddy) et adresse annoncée
  const okH = (x) => x && /^[a-z0-9-]+([.][a-z0-9-]+)+$/.test(x);
  const want = [C.host, C.alt].filter(okH).join(', ');
  if (okH(C.host) && ('https://' + C.host !== E.PUBLIC_URL || want !== (E.CADDY_HOSTS || ''))) {
    // un ou deux noms (le second : adresse de secours) servis par Caddy avec leurs certificats
    fs.writeFileSync('/etc/caddy/Caddyfile', '# Relais caméras : HTTPS automatique (certificat Let\'s Encrypt), tout est transmis au relais\n' +
      want + ' {\n\treverse_proxy 127.0.0.1:' + (Number(E.PORT) || 8080) + '\n}\n');
    saveEnv('CADDY_HOSTS', want);
    require('child_process').execFileSync('systemctl', ['restart', 'caddy']);
    saveEnv('PUBLIC_URL', 'https://' + C.host); E = loadEnv();
    console.log('Nouveau nom : ' + C.host);
    await new Promise((ok) => setTimeout(ok, 20000)); // le temps d'obtenir le certificat
    return hello();
  }
}
// Le serveur donne l'adresse de la caméra chez Netatmo ; la caméra indique alors son adresse sur le réseau local.
// L'adresse change quand la caméra redémarre : elle est vérifiée à chaque signal (toutes les 15 min).
async function presLive(vpn) {
  const ID = 'presence-live', line = (u) => ID + '|Présence|' + u;
  let conf = ''; try { conf = fs.readFileSync(CAMS_FILE, 'utf8'); } catch (e) {}
  const lines = conf.split(/\r?\n/).filter((l) => l.trim()), cur = lines.find((l) => l.indexOf(ID + '|') === 0);
  if (!vpn || !/^https:[/][/][a-z0-9.-]+[/]/.test(vpn)) return;
  let url = null;
  try {
    const r = await fetch(vpn + '/command/ping', { signal: AbortSignal.timeout(15000) });
    const j = await r.json(); if (j && /^http:[/][/][0-9.]+[/]/.test(j.local_url || '')) url = j.local_url + '/live/files/medium/index.m3u8';
  } catch (e) {}
  if (!url) url = vpn + '/live/files/medium/index.m3u8'; // pas joignable en local : par Netatmo
  if (cur === line(url)) return;
  const out = lines.filter((l) => l.indexOf(ID + '|') !== 0).concat([line(url)]).join('\n') + '\n';
  fs.writeFileSync(CAMS_FILE + '.tmp', out); fs.renameSync(CAMS_FILE + '.tmp', CAMS_FILE);
  spawnSync('systemctl', ['enable', 'relais-cam@' + ID + '.service'], { timeout: 20000 });
  spawnSync('systemctl', ['restart', 'relais-cam@' + ID + '.service'], { timeout: 20000 });
  console.log('Présence : enregistrement continu ' + (url.indexOf('http://') === 0 ? 'en local' : 'par Netatmo'));
}
async function pair(code) {
  const j = await post({ action: 'relay.hello', url: E.PUBLIC_URL, code: String(code).replace(/[^0-9]/g, '') });
  if (!j.secret) throw new Error('réponse sans clé');
  saveEnv('SECRET', j.secret);
  fs.writeFileSync('/etc/relais/imou.json', JSON.stringify(j.cams || [], null, 1));
  console.log('Jumelage réussi : ' + (j.cams || []).length + ' caméra(s) Imou connue(s) du serveur');
}

// ---------- Résumé vidéo de la journée : les passages de personnes, toutes caméras, mis bout à bout ----------
// Les moments viennent du serveur (détections « personne » d'Imou et de Netatmo), les images des enregistrements gardés ici.
// Chaque passage est recadré en 640×360 et légendé (caméra, heure), puis tout est mis bout à bout.
const { spawn, spawnSync } = require('child_process');
function runAsync(cmd, args, timeoutMs) {
  return new Promise((ok) => {
    let err = '', done = false; const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', () => {}); p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} }, timeoutMs);
    p.on('close', (code) => { if (done) return; done = true; clearTimeout(t); ok({ status: code, stderr: err }); });
    p.on('error', () => { if (done) return; done = true; clearTimeout(t); ok({ status: -1, stderr: err }); });
  });
}
const clipBusy = {}; // une seule préparation à la fois par vidéo
async function clipMake(out, jobs) {
  if (fs.existsSync(out)) return true;
  if (!clipBusy[out]) clipBusy[out] = (async () => { for (const j of jobs) { const r = await j(); if (r) return true; } return false; })().finally(() => { delete clipBusy[out]; });
  return clipBusy[out];
}
const SUMDIR = () => path.join(REC(), '_resumes');
const SPEED = 1; // film à vitesse réelle : l'appli le lit en accéléré (×4 par défaut)
// parts : extraits déjà montés (gardés d'un montage à l'autre) ; det : résultats de la reconnaissance déjà faite
function sumPaths(date) { const d = SUMDIR(); return { mp4: path.join(d, date + '.mp4'), json: path.join(d, date + '.json'), lock: path.join(d, date + '.building'), parts: path.join(d, date + '.parts'), det: path.join(d, date + '.det.json') }; }
const PART_V = 1; // à changer si l'aspect des extraits change (couleurs, légende…) : tout sera refait
function jobKey(j) { return crypto.createHash('sha1').update([PART_V, j.cam, path.basename(j.file), j.off.toFixed(1), j.dur.toFixed(1)].join('|')).digest('hex').slice(0, 16); }
function sumState(date) {
  const P = sumPaths(date);
  let info = null; try { info = JSON.parse(fs.readFileSync(P.json, 'utf8')); } catch (e) {}
  let building = false;
  try { const st = fs.statSync(P.lock); building = Date.now() - st.mtimeMs < 40 * 60000; } catch (e) {}
  const ready = !!info && fs.existsSync(P.mp4) ; // un film d'une ancienne version reste affiché pendant qu'on le refait
  const old = ready && !((info.speed || 1) === SPEED && info.v === 5); // ancien montage : refait
  return { ok: true, date, state: building ? 'building' : ready || (info && info.empty) ? 'ready' : info && info.error ? 'error' : 'none', building,
    url: ready ? '/v/resume/' + date + '.mp4?v=' + (info.builtAt || 0) : null, parts: ready ? info.parts : [], duration: ready ? info.duration : 0,
    old, builtAt: info ? info.builtAt || null : null, checks: info && info.checks ? info.checks : [], error: info && info.error ? info.error : null, progress: building ? readProgress(P.lock) : null };
}
function readProgress(lock) { try { return JSON.parse(fs.readFileSync(lock, 'utf8')); } catch (e) { return null; } }
function startSummary(date) {
  const P = sumPaths(date);
  fs.mkdirSync(SUMDIR(), { recursive: true });
  try { const st = fs.statSync(P.lock); if (Date.now() - st.mtimeMs < 40 * 60000) return false; } catch (e) {}
  fs.writeFileSync(P.lock, JSON.stringify({ step: 'démarrage', done: 0, total: 0 }));
  // lancé à part (systemd-run) : le montage continue même si le relais redémarre ou si le nettoyage se termine
  const r = spawnSync('systemd-run', ['--quiet', '--collect', '--unit', 'relais-resume-' + date + '-' + Date.now(), '--setenv=TZ=Europe/Paris',
    '--setenv=RELAIS_ENV=' + ENVF, '-p', 'Nice=10', process.execPath, __filename, 'summary', date], { timeout: 20000 });
  if (r.status !== 0) spawn(process.execPath, [__filename, 'summary', date], { detached: true, stdio: 'ignore', env: process.env }).unref();
  return true;
}
function probeDur(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8', timeout: 30000 });
  return Number(String(r.stdout || '').trim()) || 0;
}
function windows(times, before, after) { // fenêtres autour des détections, fusionnées quand elles se touchent
  const w = [];
  times.slice().sort((a, b) => a - b).forEach((t) => {
    const a = t - before, b = t + after, last = w[w.length - 1];
    if (last && a <= last[1] + 3) last[1] = Math.max(last[1], b); else w.push([a, b]);
  });
  return w;
}
async function buildSummary(date) {
  const T0 = Date.now(), P = sumPaths(date); let S0 = T0, step = null;
  const progress = (o) => { if (o.step !== step) { step = o.step; S0 = Date.now(); } try { fs.writeFileSync(P.lock, JSON.stringify(Object.assign({ t0: T0, s0: S0 }, o))); } catch (e) {} };
  progress({ step: 'recherche', done: 0, total: 0 });
  const ts = Math.floor(Date.now() / 1000);
  const ev = await post({ action: 'relay.events', date, ts, sig: crypto.createHmac('sha256', E.SECRET).update('events|' + date + '|' + ts).digest('hex') });
  const jobs = []; // { t0, cam, name, file, off, dur, need (à confirmer par la reconnaissance) }
  // caméras Imou : tranches de 10 min gardées ici
  cams().forEach((c) => {
    const times = (ev.imou && ev.imou[c.id]) || [];
    if (!times.length && !(ev.imouRec && ev.imouRec[c.id] && ev.imouRec[c.id].length)) return;
    const dir = path.join(REC(), c.dir), day = date.replace(/-/g, '');
    let segs = [];
    try {
      segs = fs.readdirSync(dir).filter((n) => /^[0-9]{8}-[0-9]{6}\.mp4$/.test(n) && n.slice(0, 8) === day).map((n) => {
        const st = fs.statSync(path.join(dir, n));
        const b = new Date(+n.slice(0, 4), +n.slice(4, 6) - 1, +n.slice(6, 8), +n.slice(9, 11), +n.slice(11, 13), +n.slice(13, 15)).getTime() / 1000;
        return { file: path.join(dir, n), b, e: Math.min(st.mtimeMs / 1000, b + 3600), ok: complete(path.join(dir, n), st) };
      }).filter((g) => g.ok).sort((x, y) => x.b - y.b);
      segs.forEach((g, i) => { if (segs[i + 1]) g.e = Math.min(g.e, segs[i + 1].b); }); // une tranche s'arrête où commence la suivante
    } catch (e) {}
    windows(times, 4, 16).forEach(([a, b]) => {
      const g = segs.find((x) => a + 4 >= x.b && a + 4 < x.e); if (!g) return;
      const off = Math.max(0, a - g.b), dur = Math.min(b, g.e) - (g.b + off);
      if (dur >= 2) jobs.push({ t0: g.b + off, cam: c.id, name: c.name, file: g.file, off, dur });
    });
    // caméra sans alertes (ex. garage) : ses enregistrements de mouvement, gardés seulement si une personne y est vue
    ((ev.imouRec && ev.imouRec[c.id]) || []).forEach(([a, b]) => {
      if (times.some((t) => t >= a - 20 && t <= b + 20)) return; // déjà couvert par une alerte « personne »
      const g = segs.find((x) => a >= x.b && a < x.e); if (!g) return;
      const off = Math.max(0, a - 2 - g.b), dur = Math.min(Math.min(b + 3, a + 60), g.e) - (g.b + off);
      if (dur >= 2) jobs.push({ t0: g.b + off, cam: c.id, name: c.name, file: g.file, off, dur, need: true });
    });
  });
  // Présence : clips déposés par Netatmo sur la Freebox. Le nom ne donne que la minute de début (12:02) et le fichier
  // arrive avec un peu de retard : le vrai début est entre cette minute et « fin du dépôt − durée ». On prend large.
  if (PRES() && ev.presence && ev.presence.length) {
    const clips = presList().filter((c) => c.begin.slice(0, 10) === date);
    const durs = {};
    ev.presence.slice().sort((x, y) => x - y).forEach((t) => {
      const cl = clips.find((c) => {
        if (t < c.time - 5 || t > c.time + 600) return false;
        const f = path.join(PRES(), decodeURIComponent(c.url.slice('/v/presence/'.length)));
        if (durs[f] === undefined) durs[f] = probeDur(f) || 60;
        const upTo = new Date(c.end.replace(' ', 'T')).getTime() / 1000;
        c._f = f; c._lo = c.time; c._hi = Math.max(c.time, Math.min(c.time + 59, upTo - durs[f])); // début réel entre _lo et _hi
        return t <= c._hi + durs[f] + 5;
      });
      if (!cl) return;
      const off = Math.max(0, t - 3 - cl._hi), end = Math.min(durs[cl._f], t + 12 - cl._lo);
      const last = jobs[jobs.length - 1];
      if (last && last.file === cl._f && off <= last.off + last.dur + 2) { last.dur = Math.max(last.dur, end - last.off); return; } // même clip, passages rapprochés
      if (end - off >= 2) jobs.push({ t0: cl._lo + off, cam: 'presence', name: 'Présence', file: cl._f, off, dur: end - off });
    });
  }
  jobs.sort((x, y) => x.t0 - y.t0);
  // Caméras Imou : elles voient parfois une « personne » qui n'existe pas (ombre, feuillage, reflets).
  // On vérifie l'extrait avec un petit modèle de reconnaissance, ici sur la Freebox ; sans personne visible, on l'écarte.
  const DETECT = '/opt/relais/detect.py', canCheck = fs.existsSync(DETECT) && fs.existsSync('/opt/relais/models/mobilenet_iter_73000.caffemodel');
  // les passages déjà vérifiés lors d'un montage précédent ne sont pas revérifiés
  let det = {}; try { det = JSON.parse(fs.readFileSync(P.det, 'utf8')); } catch (e) {}
  const det2 = {}, toCheck = canCheck ? jobs.filter((x) => x.cam !== 'presence' && det[jobKey(x)] === undefined).length : 0;
  let checked = 0, dropped = 0; const checks = [];
  for (let i = jobs.length - 1; i >= 0; i--) {
    const j = jobs[i]; if (j.cam === 'presence') continue;
    if (!canCheck) { if (j.need) jobs.splice(i, 1); continue; } // sans reconnaissance, un simple mouvement n'est pas gardé
    const k = jobKey(j);
    let sc = det[k];
    if (sc === undefined) {
      progress({ step: 'vérification', done: ++checked, total: toCheck });
      // on regarde un peu plus large que l'extrait (la détection Imou peut être décalée de quelques secondes)
      const r = spawnSync('python3', [DETECT, j.file, String(Math.max(0, j.off - 6)), String(j.dur + 12)], { encoding: 'utf8', timeout: 180000 });
      sc = null; try { sc = JSON.parse(String(r.stdout || '').trim()).score; } catch (e) {}
      if (sc === undefined) sc = null;
    }
    if (sc !== null) det2[k] = sc; // un échec (null) sera retenté au prochain montage
    checks.push({ name: j.name, time: Math.floor(j.t0), score: sc });
    // caméra sans alerte (garage, intérieur, souvent peu éclairé) : seuil un peu plus bas, mais une personne doit être vue
    if ((!j.need && sc !== null && sc !== undefined && sc < 0.45) || (j.need && !(sc >= 0.35))) { jobs.splice(i, 1); dropped++; } // personne invisible : faux passage
  }
  try { fs.mkdirSync(SUMDIR(), { recursive: true }); fs.writeFileSync(P.det, JSON.stringify(det2)); } catch (e) {}
  // extraits gardés d'un montage à l'autre : seuls les nouveaux passages (ou ceux qui ont changé) sont montés
  fs.mkdirSync(P.parts, { recursive: true });
  let pidx = {}; try { pidx = JSON.parse(fs.readFileSync(path.join(P.parts, 'index.json'), 'utf8')); } catch (e) {}
  const fresh = jobs.filter((j) => !(pidx[jobKey(j)] && fs.existsSync(path.join(P.parts, jobKey(j) + '.mp4')))).length;
  let made = 0;
  const tmp = fs.mkdtempSync('/var/tmp/resume-'), font = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'].find((f) => fs.existsSync(f));
  const parts = []; let at = 0;
  try {
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i], key = jobKey(j), out = path.join(P.parts, key + '.mp4');
      if (pidx[key] && fs.existsSync(out)) { parts.push({ at: Math.round(at * 10) / 10, cam: j.cam, name: j.name, time: Math.floor(j.t0), file: out }); at += pidx[key]; continue; }
      progress({ step: 'montage', done: made++, total: fresh });
      const d = new Date(j.t0 * 1000), hm = pad(d.getHours()) + 'h' + pad(d.getMinutes());
      // caméras Imou : flux 16:9 livré écrasé en 640×480, remis en 640×360 ; Présence : déjà en 16:9
      let vf = (j.cam === 'presence' ? 'scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2' : 'scale=640:360') + ',setsar=1,setpts=PTS/' + SPEED + ',fps=15';
      // une couleur par caméra pour les repérer d'un coup d'œil
      const col = { presence: '0xF97316', piscine: '0x0EA5E9', jardin: '0x22C55E', garage: '0xEAB308' }[j.cam === 'presence' ? 'presence' : String(j.name).toLowerCase()] || '0x8B5CF6';
      if (font) vf += ",drawbox=x=0:y=0:w=iw:h=6:color=" + col + "@1:t=fill,drawtext=fontfile=" + font + ":text='" + j.name.replace(/[':\\%]/g, ' ') + " · %{pts\\:localtime\\:" + Math.floor(j.t0) + "\\:%H\\\\\\:%M\\\\\\:%S}':x=12:y=16:fontsize=22:fontcolor=white:box=1:boxcolor=" + col + "@0.85:boxborderw=6";
      const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(j.off), '-t', String(j.dur), '-i', j.file, '-an', '-vf', vf,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-r', '15', '-movflags', '+faststart', out + '.tmp.mp4'], { timeout: 300000 });
      if (r.status !== 0 || !fs.existsSync(out + '.tmp.mp4')) { try { fs.unlinkSync(out + '.tmp.mp4'); } catch (e) {} continue; }
      const pd = probeDur(out + '.tmp.mp4'); if (!pd) { try { fs.unlinkSync(out + '.tmp.mp4'); } catch (e) {} continue; }
      fs.renameSync(out + '.tmp.mp4', out); pidx[key] = pd;
      try { fs.writeFileSync(path.join(P.parts, 'index.json'), JSON.stringify(pidx)); } catch (e) {}
      parts.push({ at: Math.round(at * 10) / 10, cam: j.cam, name: j.name, time: Math.floor(j.t0), file: out });
      at += pd;
    }
    fs.mkdirSync(SUMDIR(), { recursive: true });
    if (!parts.length) {
      // des passages connus mais aucun extrait réussi : on garde le film précédent plutôt que de l'effacer
      if (jobs.length) throw new Error('aucun extrait lisible');
      // une source (Netatmo, Imou) n'a pas répondu : on ne conclut pas « personne », on garde l'état et on réessaiera
      if (ev.partial) throw new Error('détections indisponibles, nouvel essai bientôt');
      if (fs.existsSync(P.mp4) && sumState(date).parts.length) return;
      fs.writeFileSync(P.json, JSON.stringify({ date, builtAt: Date.now(), parts: [], duration: 0, empty: true }));
      try { fs.unlinkSync(P.mp4); } catch (e) {}
      return;
    }
    progress({ step: 'assemblage', done: jobs.length, total: jobs.length });
    const list = path.join(tmp, 'liste.txt');
    fs.writeFileSync(list, parts.map((p) => "file '" + p.file + "'").join('\n') + '\n');
    const full = path.join(tmp, 'resume.mp4');
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', full], { timeout: 600000 });
    if (r.status !== 0) throw new Error('assemblage impossible');
    fs.copyFileSync(full, P.mp4 + '.tmp'); fs.renameSync(P.mp4 + '.tmp', P.mp4);
    // les extraits qui ne servent plus (passage écarté ou modifié) sont effacés
    const used = {}; parts.forEach((p) => { used[path.basename(p.file, '.mp4')] = 1; });
    Object.keys(pidx).forEach((k) => { if (!used[k]) { delete pidx[k]; try { fs.unlinkSync(path.join(P.parts, k + '.mp4')); } catch (e) {} } });
    try { fs.writeFileSync(path.join(P.parts, 'index.json'), JSON.stringify(pidx)); } catch (e) {}
    fs.writeFileSync(P.json, JSON.stringify({ date, v: 5, checks, builtAt: Date.now(), speed: SPEED, duration: Math.round(at), parts: parts.map((p) => ({ at: p.at, cam: p.cam, name: p.name, time: p.time })) }));
  } finally {
    spawnSync('rm', ['-rf', tmp]);
  }
}
// chaque nuit (après 1h), le résumé de la veille est préparé tout seul
function nightlySummary() {
  // aujourd'hui : refait toutes les heures (de 6h à minuit) avec les nouveaux passages ;
  // hier : refait une dernière fois après minuit, pour les passages de la fin de soirée
  if (!E.SECRET) return;
  const now = new Date(), d = (x) => x.getFullYear() + '-' + pad(x.getMonth() + 1) + '-' + pad(x.getDate());
  const today = d(now), y = d(new Date(now.getTime() - 86400000));
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sy = sumState(y);
  if (!sy.building && (sy.state === 'none' || sy.state === 'error' || sy.old || (sy.builtAt && sy.builtAt < midnight + 5 * 60000))) startSummary(y);
  const st = sumState(today);
  if (now.getHours() >= 6 && !st.building && (st.state !== 'ready' || st.old || !st.builtAt || Date.now() - st.builtAt > 25 * 60000)) startSummary(today);
}
function cleanSummaries() {
  const days = Number(E.RETENTION_DAYS) || 14, lim = Date.now() - days * 86400000;
  let ns = []; try { ns = fs.readdirSync(SUMDIR()); } catch (e) { return; }
  // extraits et vérifications gardés pour refaire vite le montage : inutiles au-delà d'hier (le film suffit)
  const y = new Date(Date.now() - 86400000), yk = y.getFullYear() + '-' + pad(y.getMonth() + 1) + '-' + pad(y.getDate());
  ns.forEach((n) => { const m = /^([0-9]{4}-[0-9]{2}-[0-9]{2})[.](parts|det[.]json)$/.exec(n); if (m && m[1] < yk) { try { fs.rmSync(path.join(SUMDIR(), n), { recursive: true, force: true }); } catch (e) {} } });
  ns.forEach((n) => { const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})\./.exec(n); if (m && new Date(+m[1], +m[2] - 1, +m[3]).getTime() < lim) { try { fs.rmSync(path.join(SUMDIR(), n), { recursive: true, force: true }); } catch (e) {} } });
}

// ---------- Feu du portail : repéré dans l'enregistrement continu de la Présence ----------
// Le portail n'a pas de capteur : quand il s'ouvre ou se ferme, son feu clignote (1 fois par seconde).
// gate.py cherche ce clignotement tranche par tranche ; le résultat est gardé dans _portail.json.
const GATE_F = () => path.join(REC(), '_portail.json');
const GATE_V = 3; // à changer si la détection change : tout sera refait
function gateRead() { try { const j = JSON.parse(fs.readFileSync(GATE_F(), 'utf8')); return j.v === GATE_V ? j : { v: GATE_V, segs: {} }; } catch (e) { return { v: GATE_V, segs: {} }; } }
async function gateScan() {
  const PY = '/opt/relais/gate.py', dir = path.join(REC(), 'presence-live');
  if (!fs.existsSync(PY)) return;
  const G = gateRead(), t0 = Date.now(), lim = local(new Date(Date.now() - 8 * 86400000)).slice(0, 10).replace(/-/g, '');
  let names = []; try { names = fs.readdirSync(dir).filter((n) => /^[0-9]{8}-[0-9]{6}\.mp4$/.test(n)).sort(); } catch (e) { return; }
  Object.keys(G.segs).forEach((n) => { if (n.slice(0, 8) < lim) delete G.segs[n]; });
  // les plus récentes d'abord ; la tranche en cours d'écriture attend la fin de ses 10 min
  for (const n of names.slice().reverse()) {
    if (Date.now() - t0 > 11 * 60000) break;
    if (G.segs[n] || n.slice(0, 8) < lim) continue;
    const f = path.join(dir, n); let st; try { st = fs.statSync(f); } catch (e) { continue; }
    if (st.size < 20000 || !complete(f, st)) continue;
    const r = spawnSync('nice', ['-n', '19', 'python3', PY, f], { encoding: 'utf8', timeout: 9 * 60000 });
    let o = null; try { o = JSON.parse(r.stdout); } catch (e) {}
    if (!o) { console.error('Feu du portail : analyse impossible de ' + n); continue; }
    G.segs[n] = { b: o.blinks || [], fr: o.frames || 0, st: o.st || [] };
    try { fs.writeFileSync(GATE_F() + '.tmp', JSON.stringify(G)); fs.renameSync(GATE_F() + '.tmp', GATE_F()); } catch (e) {}
  }
}
// clignotements des derniers jours : [{ date: 'AAAA-MM-JJ HH:MM:SS', dur, url, off }], les plus récents d'abord
let gateCache = { m: 0, list: [] };
function gateList() {
  let m = 0; try { m = fs.statSync(GATE_F()).mtimeMs; } catch (e) { return []; }
  if (m === gateCache.m) return gateCache.list;
  const G = gateRead(), list = [];
  Object.keys(G.segs).forEach((n) => {
    const b = new Date(+n.slice(0, 4), +n.slice(4, 6) - 1, +n.slice(6, 8), +n.slice(9, 11), +n.slice(11, 13), +n.slice(13, 15));
    const len = (G.segs[n].fr || 4800) / 8;
    // un vrai clignotement dure 12 à 40 s ; un morceau court n'est gardé que s'il touche le début ou la fin de la tranche (suite dans la voisine)
    G.segs[n].b.filter((x) => x[1] - x[0] >= 11 || x[0] <= 2 || x[1] >= len - 2).forEach((x) => list.push({ date: local(new Date(b.getTime() + x[0] * 1000)), dur: Math.round(x[1] - x[0]), off: x[0], url: '/v/imou/presence-live/' + n }));
  });
  list.sort((x, y) => (x.date < y.date ? 1 : -1));
  // une ouverture suivie d'une fermeture à cheval sur deux tranches : on garde les deux, l'appli les affiche telles quelles
  gateCache = { m, list };
  return list;
}

const cmd = process.argv[2] || 'serve';
if (cmd === 'serve') serve();
else if (cmd === 'clean') clean();
// « preslive » : demandé par l'enregistreur de la Présence quand son flux s'arrête (adresse de session changée) : adresse fraîche tout de suite
else if (cmd === 'preslive') hello(true).catch((e) => { console.error('Serveur injoignable : ' + e.message); process.exit(1); });
else if (cmd === 'hello') hello().catch((e) => { console.error('Serveur injoignable : ' + e.message); process.exit(1); });
else if (cmd === 'pair') pair(process.argv[3] || '').catch((e) => { console.error('Jumelage impossible : ' + e.message); process.exit(1); });
else if (cmd === 'gate') gateScan().catch((e) => { console.error('Feu du portail : ' + (e && e.message || e)); });
else if (cmd === 'status') console.log(JSON.stringify(status(), null, 1));
else if (cmd === 'summary') {
  const date = process.argv[3] || '';
  buildSummary(date).catch((e) => {
    if (fs.existsSync(sumPaths(date).mp4) && sumState(date).state === 'ready') return; // le film précédent reste disponible
    try { fs.writeFileSync(sumPaths(date).json, JSON.stringify({ date, builtAt: Date.now(), error: String(e.message || e) })); } catch (x) {}
  }).finally(() => { try { fs.unlinkSync(sumPaths(date).lock); } catch (e) {} });
}
else { console.error('Usage : node relais.js [serve|clean|hello|gate|pair CODE|status]'); process.exit(2); }
