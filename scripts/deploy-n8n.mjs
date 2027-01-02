// Crée ou met à jour le workflow n8n "Maison · API eedomus".
// Les secrets sont lus dans .env (jamais publié) ou, à défaut, dans les variables d'environnement
// (session Claude Code dans le cloud), et injectés uniquement dans n8n.
// Usage : node scripts/deploy-n8n.mjs
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');

function loadEnv() {
  const env = {};
  if (!existsSync(envPath)) { // pas de fichier .env : on prend les variables d'environnement
    for (const [k, v] of Object.entries(process.env)) if (/^[A-Z0-9_]+$/.test(k) && v) env[k] = v;
    if (!env.MAISON_TOKEN || !env.N8N_API_KEY) throw new Error('Secrets absents : ajoute le contenu de .env dans les variables de l’environnement cloud');
    return env;
  }
  for (const line of readFileSync(envPath, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

const env = loadEnv();
if (!env.MAISON_TOKEN) {
  env.MAISON_TOKEN = randomBytes(24).toString('base64url');
  appendFileSync(envPath, `\nMAISON_TOKEN=${env.MAISON_TOKEN}\n`);
  console.log('Nouveau jeton MAISON_TOKEN généré dans .env');
}

// Un jeton par personne : MAISON_TOKEN (principal) et MAISON_TOKEN_<PRENOM>.
// Ajouter : node scripts/deploy-n8n.mjs --add Prénom   ·   Révoquer : supprimer la ligne dans .env puis relancer.
const addIdx = process.argv.indexOf('--add');
if (addIdx > 0) {
  const who = process.argv[addIdx + 1];
  if (!who) throw new Error('Usage : --add Prénom');
  const key = 'MAISON_TOKEN_' + who.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!env[key]) {
    env[key] = randomBytes(24).toString('base64url');
    appendFileSync(envPath, `${key}=${env[key]}\n`);
    console.log(`Jeton ${key} ajouté dans .env`);
  }
}
const tokens = Object.entries(env)
  .filter(([k]) => /^MAISON_TOKEN(_[A-Z0-9]+)?$/.test(k))
  .map(([k, v]) => ({ who: k === 'MAISON_TOKEN' ? 'PRINCIPAL' : k.slice('MAISON_TOKEN_'.length), v }));

// Liste blanche : seuls ces modules / valeurs peuvent être pilotés depuis l'appli.
const cfg = JSON.parse(readFileSync(join(root, 'docs', 'config.json'), 'utf8'));
const settable = {};
const readable = new Set();
const allow = (id, vals) => { settable[id] = [...new Set([...(settable[id] || []), ...vals.map(String)])]; readable.add(String(id)); };
const read = (id) => id && readable.add(String(id));

for (const g of cfg.groups) for (const room of g.rooms) {
  read(room.temp);
  (room.temps || []).forEach((x) => read(x[0]));
  for (const it of room.items) {
    switch (it.type) {
      case 'light': allow(it.id, [it.on ?? 100, it.off ?? 0]); if (it.color) allow(it.color, (cfg.lightColors || []).map((x) => x[0])); break;
      case 'shutter': allow(it.id, [0, 100, 240]); break;
      case 'switch': allow(it.id, [0, 100]); break;
      case 'garage': allow(it.id, [1, 2]); break;
      case 'action': allow(it.id, [it.value]); break;
      case 'door': case 'sensor': read(it.id); break;
      case 'tuya-switch': case 'tuya-meter': break; // gérés par la liste blanche Tuya (CFG.tu.switchable)
      case 'iaqua-exo': case 'iaqua-hp': break;     // gérés par la liste blanche iAquaLink (action iq.set)
      case 'yesno': allow(it.id, [0, 1]); break;
      case 'choice': allow(it.id, it.options.map((o) => o[0])); break;
      case 'state': read(it.id); break;
      default: throw new Error(`Type inconnu: ${it.type}`);
    }
  }
}
// Onglet Alarme : réglages (oui/non, choix) et états (sirènes)
for (const it of (cfg.alarm && cfg.alarm.items) || []) {
  if (it.type === 'yesno') allow(it.id, [0, 1]);
  else if (it.type === 'choice') allow(it.id, it.options.map((o) => o[0]));
  else read(it.id);
}
// Onglet Alarme : heure prévue de l'activation automatique (phase de la journée, type de journée, minuterie des 20 min, famille)
Object.values((cfg.alarm && cfg.alarm.auto) || {}).forEach(read);
Object.values(cfg.heating).forEach((v) => typeof v === 'number' && read(v));
cfg.status.doors.forEach(read);
cfg.status.people.forEach((p) => read(typeof p === "object" ? p.id : p));
allow(cfg.dock.gate, [100]);
allow(cfg.dock.garage, [1, 2]);
allow(cfg.dock.alarm, [0, 12]);

const CODE_CFG = {
  user: env.EEDOMUS_API_USER,
  secret: env.EEDOMUS_API_SECRET,
  tokens: tokens.map((t) => t.v),
  // modules « présence » d'eedomus (un par personne) : reliés à OwnTracks par le prénom, lu dans eedomus (jamais écrit ici)
  people: ((cfg.status && cfg.status.people) || []).map(String),
  settable,
  readable: [...readable],
  // Modules suivis dans les journaux (3 jours) de l'accueil
  logs: {
    people: cfg.status.people.map((p) => ({ id: typeof p === 'object' ? p.id : p, name: '' })),
    alarm: [{ id: cfg.status.alarm, name: 'Alarme' }],
    doors: cfg.status.doors.map((id) => ({ id, name: (cfg.groups.flatMap((g) => g.rooms).flatMap((r) => r.items).find((it) => it.id === id) || {}).name || 'Porte' }))
      .concat([{ id: cfg.dock.gate, name: 'Portail' }, { id: cfg.dock.garage, name: 'Porte de garage' }]),
    garage: cfg.dock.garage,
  },
  nt: env.NETATMO_REFRESH_TOKEN ? {
    id: env.NETATMO_CLIENT_ID,
    secret: env.NETATMO_CLIENT_SECRET,
    refresh: env.NETATMO_REFRESH_TOKEN,
    // L'empreinte change seulement si on refait l'autorisation : n8n garde sinon son propre jeton (Netatmo le fait tourner).
    seed: createHash('sha256').update(env.NETATMO_REFRESH_TOKEN.split('|')[0]).digest('hex').slice(0, 16),
  } : null,
  deployedAt: Date.now(),
  // « nom dans eedomus = prénom affiché », gardé dans .env (pas dans les fichiers publics)
  // position de la météo (commune), gardée dans .env : METEO_POS=lat,lon,Nom
  meteoPos: env.METEO_POS ? (([la, lo, ...n]) => ({ lat: Number(la), lon: Number(lo), name: n.join(',').trim() || null }))(env.METEO_POS.split(',')) : null,
  smoke: ((cfg.alarm && cfg.alarm.items) || []).filter((t) => t.type === 'smoke').map((t) => ({ id: String(t.id), name: t.name })),
  // piles : nom court des modules surveillés (détecteurs, portes, sirènes), toujours surveillés même s'ils se taisent
  // [sorte, nom] : les détecteurs de mouvement, de fumée et les sirènes ont une pile ; un capteur de porte se change quand il ne répond plus
  battNames: Object.assign({ '930339': ['siren', 'Sirène 1'], '961108': ['siren', 'Sirène 2'] },
    Object.fromEntries(((cfg.alarm && cfg.alarm.items) || []).filter((t) => t.type === 'motion' || t.type === 'smoke').map((t) => [String(t.id), [t.type, t.name]])),
    Object.fromEntries(cfg.groups.flatMap((g) => g.rooms.flatMap((r) => r.items)).filter((t) => t.type === 'door').map((t) => [String(t.id), ['door', t.name]]))),
  // détecteurs de mouvement et portes : sans nouvelle depuis 30 jours, leur pile est sans doute vide
  battSilent: ((cfg.alarm && cfg.alarm.items) || []).filter((t) => t.type === 'motion').map((t) => String(t.id))
    .concat(cfg.groups.flatMap((g) => g.rooms.flatMap((r) => r.items)).filter((t) => t.type === 'door').map((t) => String(t.id))),
  // alarme qui sonne : état de l'alarme (14 = sirène), sirènes (100 = alarme) et détecteurs de mouvement (pour dire où)
  alarmW: cfg.alarm ? { status: String(cfg.alarm.status), sirens: ['930339', '961108'],
    motion: (cfg.alarm.items || []).filter((t) => t.type === 'motion').map((t) => ({ id: String(t.id), name: t.name })),
    zones: (cfg.alarm.items || []).filter((t) => t.group === 'zones' || t.group === 'mode' || t.group === 'guest').map((t) => String(t.id)),
    doors: cfg.groups.flatMap((g) => g.rooms.flatMap((r) => r.items)).filter((t) => t.type === 'door').map((t) => ({ id: String(t.id), name: t.name })) } : null,
  names: Object.fromEntries(String(env.PEOPLE_NAMES || '').split(',').map((x) => x.split('=').map((s) => s.trim())).filter((x) => x[0] && x[1])),
  qd: env.QUANDIFY_EMAIL ? { email: env.QUANDIFY_EMAIL, password: env.QUANDIFY_PASSWORD } : null,
  push: env.VAPID_PRIVATE ? { d: env.VAPID_PRIVATE, pub: env.VAPID_PUBLIC, sub: env.APP_URL || 'https://example.invalid/' } : null,
  iq: env.IAQUA_EMAIL ? { email: env.IAQUA_EMAIL, password: env.IAQUA_PASSWORD, exo: env.IAQUA_EXO_SN || null, hpm: env.IAQUA_HPM_SN || null } : null,
  im: env.IMOU_APP_ID ? { id: env.IMOU_APP_ID, secret: env.IMOU_APP_SECRET } : null,
  // clé commune avec le relais caméras de la Freebox : déduite du jeton principal (même valeur depuis le PC ou le cloud)
  // retention / presRetention : jours de conservation des vidéos Imou et Présence sur la Freebox (envoyés au relais)
  relay: { secret: createHash('sha256').update('relais-cameras|' + env.MAISON_TOKEN).digest('hex'), retention: 7, presRetention: 7,
    // caméras Imou retenues dans le résumé de la journée (extérieures)
    sumCams: ['piscine', 'jardin', 'garage'] },
  // trajet du matin vers le travail : jours (0 = dimanche), heures des contrôles, retard qui déclenche l'alerte (min), routes surveillées
  route: { days: [1, 2, 4], delay: 10, roads: ['A16', 'N42'],
    // aller (maison → travail) et retour (travail → maison) : heures des contrôles, dernière heure utile
    trips: [{ id: 'am', rev: false, checks: ['07:15', '07:30', '07:50'], end: '08:05' }, { id: 'pm', rev: true, checks: ['17:45', '18:00', '18:10'], end: '18:20' }] },
  tu: env.TUYA_CLIENT_ID ? {
    id: env.TUYA_CLIENT_ID, secret: env.TUYA_CLIENT_SECRET, base: 'https://openapi.tuyaeu.com',
    devices: { sauna: env.TUYA_DEV_SAUNA, pac: env.TUYA_DEV_PAC, elec: env.TUYA_DEV_ELEC },
    switchable: ['sauna'],
  } : null,
};

const PUSH_LIB = readFileSync(join(root, 'scripts', 'webpush-lib.js'), 'utf8');
const code = `
const CFG = ${JSON.stringify(CODE_CFG)};
const helpers = this.helpers;
const req = $input.first().json;
let body = req.body;
if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
body = body || {};
// Notifications chiffrées à envoyer : le code de n8n ne sait pas envoyer d'octets bruts (ils deviennent du texte),
// elles sortent donc comme fichiers binaires vers le nœud « Envoi notification » (HTTP Request), qui les envoie tels quels.
const OUT_PUSH = [];
const reply = (status, data) => [{ json: { status, data } }].concat(OUT_PUSH);
// Déclenchement par la minuterie (relevés d'énergie) : pas de requête HTTP, donc ni corps ni en-têtes.
const isCron = req.body === undefined && req.headers === undefined;
// relay.hello : appel du relais caméras de la Freebox, authentifié par sa propre signature (voir relayHello)
// OwnTracks (position envoyée par l'appli OwnTracks de chaque iPhone) : authentifié plus bas, par un mot de passe dérivé du jeton
const isOT = !isCron && !!(body && body._type && req.headers);
if (!isOT && !isCron && body.action !== 'push.pending' && body.action !== 'relay.hello' && body.action !== 'relay.events' && body.action !== 'relay.byd' && (!body.token || !CFG.tokens.includes(body.token))) return reply(401, { ok: false, error: 'unauthorized' });

const auth = 'api_user=' + encodeURIComponent(CFG.user) + '&api_secret=' + encodeURIComponent(CFG.secret);
async function eedomus(kind, query, attempt) {
  // Lecture : jusqu'à 2 nouveaux essais (0,6 s puis 1,5 s) si eedomus ne répond pas.
  // Commande (set) : rejouée UNIQUEMENT si l'erreur est un échec DNS (la requête n'est jamais partie),
  // pour ne jamais envoyer deux fois un ordre.
  attempt = attempt || 0;
  try {
    const raw = await helpers.httpRequest({
      url: 'https://api.eedomus.com/' + kind + '?' + auth + '&' + query,
      encoding: 'arraybuffer',
      json: false,
      timeout: 15000,
    });
    // eedomus écrit parfois l'apostrophe précédée d'une barre oblique, ce qui n'est pas du JSON valide
    const r = JSON.parse(Buffer.from(raw).toString('latin1').split(String.fromCharCode(92) + "'").join("'"));
    if (kind === 'get' && r.success !== 1 && attempt < 2) throw new Error('eedomus success=' + r.success);
    svcMark('eedomus', r.success === 1);
    return r;
  } catch (e) {
    if (attempt >= 2) svcMark('eedomus', false);
    const dns = /getaddrinfo|ENOTFOUND|EAI_AGAIN/i.test(String(e && (e.message || e.code) || ''));
    if (attempt >= 2 || (kind !== 'get' && !dns)) throw e;
    await new Promise((ok) => setTimeout(ok, attempt === 0 ? 600 : 1500));
    return eedomus(kind, query, attempt + 1);
  }
}

// ---------------- Porte de garage : état mémorisé (pas de capteur) ----------------
// Par défaut fermée. Mis à jour par les commandes (appli ou eedomus) et par les corrections manuelles.
function localNow() {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).forEach((x) => { p[x.type] = x.value; });
  return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second;
}
function garageSet(state, src) {
  const G = $getWorkflowStaticData('global');
  G.garage = { state, date: localNow(), src };
  G.garageLog = [{ state, date: G.garage.date, src }].concat(G.garageLog || []).slice(0, 40);
}
function garageState(events) {
  const G = $getWorkflowStaticData('global');
  let g = G.garage || { state: 'closed', date: '', src: 'défaut' };
  // commandes passées par eedomus (appli eedomus, scènes…) plus récentes que l'état mémorisé
  const cmd = (events || []).filter((e) => String(e.id) === String(CFG.logs.garage) && /ouverture|fermeture/i.test(e.text)).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  // la commande du garage est un contact bref (chaque commande fait bouger la porte, dans un sens ou dans l'autre) : état à vérifier
  if (cmd && cmd.date > g.date) { g = { state: 'unknown', date: cmd.date, src: 'commande' }; garageCheckSoon(); }
  const cam = G.garageCam || {}, refs = G.garageRefs || [];
  return Object.assign({}, g, { log: G.garageLog || [],
    cam: { at: cam.at || null, state: cam.state || null, margin: cam.margin ?? null, today: (G.garageCamCount && G.garageCamCount.n) || 0, err: G.garageCamErr ? G.garageCamErr.code + ' ' + G.garageCamErr.msg : null,
      refs: { open: refs.filter((r) => r.state === 'open').length, closed: refs.filter((r) => r.state === 'closed').length },
      list: refs.map((r) => ({ state: r.state, at: r.at || null, bright: r.bright ?? null })) } });
}
// Demander des photos de contrôle du garage juste après une commande (puis on insiste tant que l'état n'est pas sûr)
function garageCheckSoon() {
  const G = $getWorkflowStaticData('global');
  G.garageDues = [Date.now() + 20000, Date.now() + 45000, Date.now() + 75000];
  G.garageRetry = 8;
}
// Faut-il prendre une photo maintenant ? Si oui, renvoie l'adresse d'une photo toute fraîche de la caméra du garage
async function garageCamDue() {
  if (!CFG.im) return null;
  const G = $getWorkflowStaticData('global');
  const now = Date.now(), last = (G.garageCam && G.garageCam.tryAt) || 0;
  const dues = (G.garageDues || []).filter((t) => t <= now);
  // Photo toutes les 2 min ; si Imou se met en erreur (quota…), on ralentit tout seul : 5 min, puis 10 min
  // photo de contrôle : toutes les 15 min (et juste après chaque commande) ; quota Imou du mois presque atteint : toutes les heures
  const errs = (G.garageCamErr && G.garageCamErr.n) || 0, used = imUse().n, every = used > 24000 || errs >= 6 ? 60 : errs >= 2 ? 30 : 15;
  if (!dues.length && now - last < every * 60000 - 5000) return null;
  G.garageDues = (G.garageDues || []).filter((t) => t > now);
  G.garageCam = Object.assign({}, G.garageCam || {}, { tryAt: now });
  const d = (await imDevices()).find((x) => String(x.name).toLowerCase() === 'garage' && x.online);
  if (!d) return null;
  const r = await im('setDeviceSnapEnhanced', { deviceId: d.deviceId, channelId: d.channelId });
  const day = localNow().slice(0, 10);
  if (!G.garageCamCount || G.garageCamCount.day !== day) G.garageCamCount = { day, n: 0 };
  G.garageCamCount.n++; // compteur du jour (pour surveiller le quota Imou)
  if (r.code !== '0' || !r.data || !r.data.url) { G.garageCamErr = { n: ((G.garageCamErr && G.garageCamErr.n) || 0) + 1, code: r.code, msg: String(r.msg || '').slice(0, 80), at: now }; return null; }
  G.garageCamErr = null;
  await new Promise((ok) => setTimeout(ok, 2500)); // le temps que la photo soit disponible
  return r.data.url;
}

// ---------------- Netatmo ----------------
const SD = $getWorkflowStaticData('global');
if (isOT) return await otIn();
// Nouveau déploiement : on vide les données en cache (formats changés), on garde les jetons d'accès.
if (SD.deployedAt !== CFG.deployedAt) {
  ['ntHomes', 'ntHeat', 'ntCams', 'imDev', 'imLive', 'imSnap', 'imRec', 'tuState', 'tuSpec', 'iqState', 'ntHist', 'ntGraph', 'hist'].forEach((k) => { delete SD[k]; });
  SD.deployedAt = CFG.deployedAt;
}
function fail(httpStatus, code, detail) { const e = new Error(code); e.httpStatus = httpStatus; e.code = code; e.detail = detail; return e; }
function parse(x) { return typeof x === 'string' ? JSON.parse(x) : x; }

async function ntToken(force) {
  if (!SD.nt || SD.nt.seed !== CFG.nt.seed) SD.nt = { seed: CFG.nt.seed, refresh: CFG.nt.refresh, access: null, exp: 0 };
  if (!force && SD.nt.access && SD.nt.exp > Date.now() + 60000) return SD.nt.access;
  const form = 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(SD.nt.refresh) +
    '&client_id=' + encodeURIComponent(CFG.nt.id) + '&client_secret=' + encodeURIComponent(CFG.nt.secret);
  let j;
  try {
    j = parse(await helpers.httpRequest({ method: 'POST', url: 'https://api.netatmo.com/oauth2/token',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: form, json: false, timeout: 15000 }));
  } catch (e) { throw fail(502, 'netatmo_auth', String(e.message || e)); }
  if (!j.access_token) throw fail(502, 'netatmo_auth', j);
  SD.nt.access = j.access_token;
  if (j.refresh_token) SD.nt.refresh = j.refresh_token;
  SD.nt.exp = Date.now() + (j.expires_in || 10800) * 1000;
  return SD.nt.access;
}
async function nt(method, path, params, retry) {
  const tok = await ntToken(false);
  const qs = Object.entries(params || {}).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  try {
    const opts = { method, headers: { Authorization: 'Bearer ' + tok }, json: false, timeout: 15000 };
    if (method === 'GET') opts.url = 'https://api.netatmo.com/api/' + path + (qs ? '?' + qs : '');
    else { opts.url = 'https://api.netatmo.com/api/' + path; opts.body = qs; opts.headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'; }
    const out = parse(await helpers.httpRequest(opts)); svcMark('netatmo', true); return out;
  } catch (e) {
    // code HTTP : selon la version de n8n il est dans httpCode, response, cause… ou seulement dans le message (« status code 403 »)
    const st = e.httpCode || (e.response && e.response.status) || (e.cause && e.cause.status) || ((/status code ([0-9]{3})/.exec(String(e.message || '')) || [])[1]);
    // jeton refusé (une autre exécution a pu le renouveler entre-temps, ce qui l'invalide) : nouveau jeton, jusqu'à 2 fois
    if ((retry || 0) < 2 && (String(st) === '403' || String(st) === '401')) { SD.nt.access = null; SD.nt.exp = 0; if (retry) await new Promise((ok) => setTimeout(ok, 1200)); await ntToken(true); return nt(method, path, params, (retry || 0) + 1); }
    svcMark('netatmo', false);
    let bd = ''; try { bd = JSON.stringify((e.response && e.response.body) || e.description || e.cause && e.cause.response && e.cause.response.body || '').slice(0, 200); } catch (x) {}
    SD.ntErr = { at: Date.now(), st: String(st || ''), path, bd };
    throw fail(502, 'netatmo', String(e.message || e) + (bd ? ' ' + bd : ''));
  }
}
// POST avec un corps JSON (plannings : zones et timetable sont des tableaux)
async function ntJson(path, obj, retry) {
  const tok = await ntToken(false);
  try {
    return parse(await helpers.httpRequest({ method: 'POST', url: 'https://api.netatmo.com/api/' + path, json: false, timeout: 40000,
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(obj) }));
  } catch (e) {
    const st = e.httpCode || (e.response && e.response.status) || (e.cause && e.cause.status);
    if (!retry && (String(st) === '403' || String(st) === '401')) { SD.nt.access = null; await ntToken(true); return ntJson(path, obj, true); }
    let detail = String(e.message || e);
    try { const b = e.response && (e.response.body || e.response.data); if (b) detail += ' ' + (typeof b === 'string' ? b : JSON.stringify(b)); } catch (x) {}
    throw fail(502, 'netatmo', detail);
  }
}
// Vérifie un planning envoyé par l'appli avant de l'écrire chez Netatmo
function ntCheckSchedule(H, s) {
  const roomIds = H.heat.rooms.map((r) => String(r.id));
  if (!s || typeof s !== 'object') return 'planning manquant';
  if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 30) return 'nom invalide';
  if (!Array.isArray(s.zones) || !s.zones.length || s.zones.length > 12) return 'ambiances invalides';
  const zoneIds = [];
  for (const z of s.zones) {
    if (!Number.isInteger(z.id) || ![0, 1, 4, 5, 8].includes(z.type)) return 'ambiance invalide';
    if (z.name != null && (typeof z.name !== 'string' || z.name.length > 30)) return "nom d'ambiance invalide";
    if (!Array.isArray(z.rooms)) return 'pièces invalides';
    for (const r of z.rooms) {
      if (!roomIds.includes(String(r.id))) return 'pièce inconnue';
      const t = Number(r.t);
      if (!(t >= 5 && t <= 30) || (t * 2) % 1 !== 0) return 'température hors limites (5 à 30 °C)';
    }
    zoneIds.push(z.id);
  }
  if (!Array.isArray(s.timetable) || !s.timetable.length || s.timetable.length > 300) return 'plages invalides';
  let prev = -1;
  for (const t of s.timetable) {
    if (!Number.isInteger(t.o) || t.o < 0 || t.o > 10079 || t.o <= prev) return 'horaires invalides';
    if (!zoneIds.includes(t.z)) return 'plage sans ambiance';
    prev = t.o;
  }
  if (s.timetable[0].o !== 0) return 'le planning doit commencer lundi à 00:00';
  return null;
}
// Empreinte d'un planning (plages, températures des ambiances, Absent et Hors-gel) pour vérifier qu'il est bien enregistré
function ntPlanSig(s) {
  const tt = (s.timetable || []).map((t) => t.z + '@' + t.o).sort().join(',');
  const zs = (s.zones || []).map((z) => z.id + ':' + (z.rooms || []).map((r) => r.id + '=' + Number(r.t)).sort().join('/')).sort().join(',');
  return tt + '|' + zs + '|' + Number(s.hg != null ? s.hg : 7) + '|' + Number(s.away != null ? s.away : 12);
}
function ntScheduleBody(H, s) {
  return {
    home_id: H.heat.id, name: s.name.trim(),
    hg_temp: s.hg != null ? Number(s.hg) : 7, away_temp: s.away != null ? Number(s.away) : 12,
    zones: s.zones.map((z) => {
      // Format d'écriture Netatmo : rooms_temp [{ room_id, temp }] (différent du format de lecture)
      const o = { id: z.id, type: z.type, rooms_temp: z.rooms.map((r) => ({ room_id: String(r.id), temp: Number(r.t) })) };
      if (z.name) o.name = z.name;
      return o;
    }),
    timetable: s.timetable.map((t) => ({ zone_id: t.z, m_offset: t.o })),
  };
}

async function ntHomes() {
  if (SD.ntHomes && SD.ntHomes.at > Date.now() - 3600000) return SD.ntHomes;
  const hd = await nt('GET', 'homesdata', {});
  const homes = (hd.body && hd.body.homes) || [];
  const heat = homes.find((h) => h.therm_mode && (h.rooms || []).length);
  const cams = [];
  homes.forEach((h) => (h.modules || []).forEach((m) => { if (['NOC', 'NACamera', 'NDB', 'NSD'].includes(m.type)) cams.push({ home: h.id, id: m.id, name: m.name, type: m.type }); }));
  SD.ntHomes = {
    at: Date.now(),
    heat: heat ? { id: heat.id, tz: heat.timezone || 'Europe/Paris', coord: Array.isArray(heat.coordinates) ? [Math.round(heat.coordinates[0] * 100) / 100, Math.round(heat.coordinates[1] * 100) / 100] : null, rooms: heat.rooms.filter((r) => (r.module_ids || []).length).map((r) => ({ id: r.id, name: r.name, type: r.type })),
      // pièces équipées du thermostat (la chaudière y chauffe directement)
      thermRooms: (heat.modules || []).filter((m) => m.type === 'NATherm1' && m.room_id).map((m) => m.room_id),
      therm: (heat.modules || []).filter((m) => m.type === 'NATherm1').map((m) => ({ id: m.id, room: m.room_id, bridge: m.bridge || null })),
      // modules à piles (thermostat, têtes thermostatiques) : pour l'alerte des piles
      bmods: (heat.modules || []).filter((m) => m.type === 'NATherm1' || m.type === 'NRV').map((m) => ({ id: m.id, type: m.type, room: ((heat.rooms || []).find((r) => r.id === m.room_id) || {}).name || '' })),
      schedules: (heat.schedules || []).filter((s) => !s.type || s.type === 'therm').map((s) => ({
        id: s.id, name: s.name, selected: !!s.selected, isDefault: !!s.default,
        hg: s.hg_temp ?? null, away: s.away_temp ?? null,
        timetable: (s.timetable || []).map((t) => ({ z: t.zone_id, o: t.m_offset })).sort((a, b) => a.o - b.o),
        zones: (s.zones || []).map((z) => ({ id: z.id, name: z.name || null, type: z.type,
          rooms: (z.rooms || []).map((r) => ({ id: r.id, t: r.therm_setpoint_temperature ?? null })) })),
      })) } : null,
    cams,
  };
  return SD.ntHomes;
}
// Créneau en cours du planning : nom de la zone et heure du prochain changement (heure locale de la maison).
const ZONE_TYPE = { 0: 'Confort', 1: 'Nuit', 5: 'Éco', 4: 'Personnalisé', 8: 'Confort+' };
function ntSlot(sched, tz) {
  const tt = sched.timetable || [];
  if (!tt.length) return null;
  const parts = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).forEach((p) => { parts[p.type] = p.value; });
  const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday);
  const now = day * 1440 + Number(parts.hour) * 60 + Number(parts.minute);
  let cur = tt[tt.length - 1];
  for (const t of tt) if (t.o <= now) cur = t;
  let next = null;
  for (let i = 0; i < tt.length * 2 && !next; i++) {
    const t = tt[i % tt.length], off = t.o + (i >= tt.length ? 10080 : 0);
    if (off > now && t.z !== cur.z) next = { z: t.z, o: off };
  }
  const zone = (sched.zones || []).find((z) => z.id === cur.z) || {};
  const out = { zone: zone.name || ZONE_TYPE[zone.type] || null, until: null, untilDay: null };
  // les prochaines 24 h, pour la frise de l'appli : plage en cours puis chaque changement (nom, heure, consigne de chaque pièce)
  const zInfo = (zid) => { const z = (sched.zones || []).find((x) => x.id === zid) || {}; const t = {}; (z.rooms || []).forEach((r) => { t[r.id] = r.t; }); return { zone: z.name || ZONE_TYPE[z.type] || null, t }; };
  const seq = [Object.assign({ d: 0, at: null }, zInfo(cur.z))];
  let lastZ = cur.z;
  for (let i = 0; i < tt.length * 2; i++) {
    const t = tt[i % tt.length], off = t.o + (i >= tt.length ? 10080 : 0);
    if (off <= now || t.z === lastZ) continue;
    if (off - now > 1440) break;
    const mins = off % 1440;
    seq.push(Object.assign({ d: off - now, at: String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0') }, zInfo(t.z)));
    lastZ = t.z;
  }
  out.seq = seq; out.at = Date.now();
  if (next) {
    const o = next.o % 10080, d = Math.floor(o / 1440), mins = o % 1440;
    out.until = String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0');
    const diff = (d - day + 7) % 7;
    out.untilDay = next.o - now >= 1440 * 6 ? 'week' : diff === 0 ? 'today' : diff === 1 ? 'tomorrow' : ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'][d];
  }
  return out;
}
// courbe du moment (6 h ou 24 h, pas une période passée) : relevés en direct après le dernier point de l'historique Netatmo
function graphLive(data, roomId, b) {
  if (b.end || (b.range !== '6h' && b.range !== '1d')) return data;
  const last = data.rows.length ? data.rows[data.rows.length - 1][0] : data.begin;
  const live = ((SD.liveT || {})[roomId] || []).filter((q) => q[0] > last + 120).map((q) => [q[0], q[1], q[2], null, 1, !!q[3]]);
  return Object.assign({}, data, { live });
}
async function ntHeating(fresh) {
  if (!fresh && SD.ntHeat && SD.ntHeat.at > Date.now() - 20000) { SD.ntHeat.data.presence = presenceOut(); return SD.ntHeat.data; }
  const H = await ntHomes();
  if (!H.heat) throw fail(404, 'no_heating');
  const st = await nt('GET', 'homestatus', { home_id: H.heat.id });
  const home = (st.body && st.body.home) || {};
  // Netatmo répond parfois sans les pièces (incident chez eux) : on garde le dernier état connu plutôt que des « — »
  if (!(home.rooms || []).length) {
    // relais injoignable : début de la panne noté (alerte après 1 h, voir relayWatch)
    SD.ntDown = SD.ntDown || { since: Date.now() }; SD.ntDown.last = Date.now();
    SD.ntStatusErr = { at: Date.now(), detail: JSON.stringify({ home: Object.keys(home), errors: (st.body && st.body.errors) || null }).slice(0, 300) };
    if (SD.ntHeat && SD.ntHeat.data && SD.ntHeat.data.rooms.some((r) => r.temp != null)) return Object.assign({}, SD.ntHeat.data, { stale: true });
    throw fail(502, 'netatmo_status', SD.ntStatusErr.detail);
  }
  if (SD.ntDown) { const dn = SD.ntDown; SD.ntDown = null; if (dn.alerted) { const mn = Math.round((Date.now() - dn.since) / 60000); pushNotify({ tag: 'ntrelay', title: 'Relais Netatmo revenu', body: 'Le chauffage répond de nouveau, après ' + (mn >= 120 ? Math.round(mn / 60) + ' h' : mn + ' min') + ' de coupure.' }).catch(() => {}); } }
  const byId = {}; (home.rooms || []).forEach((r) => { byId[r.id] = r; });
  // niveau des piles Netatmo (full, high, medium, low, very_low), relu à chaque état complet
  SD.ntBatt = { at: Date.now(), m: (home.modules || []).filter((m) => m.battery_state || m.battery_level != null).map((m) => ({ id: m.id, type: m.type, state: m.battery_state || null, level: m.battery_level ?? null, reach: m.reachable !== false })) };
  // Chaudière : le thermostat (NATherm1) indique si la chaudière est en marche (boiler_status)
  const mods = home.modules || [];
  const boiler = mods.some((m) => m.boiler_status === true);
  const boilerKnown = mods.some((m) => Object.prototype.hasOwnProperty.call(m, 'boiler_status'));
  const thermRooms = (H.heat.thermRooms || []).map(String);
  const sel = H.heat.schedules.find((s) => s.selected) || null;
  const data = {
    ok: true, home: H.heat.id,
    schedule: sel ? sel.name : null,
    scheduleId: sel ? sel.id : null,
    schedules: H.heat.schedules.map((s) => ({ id: s.id, name: s.name })),
    slot: sel ? ntSlot(sel, H.heat.tz) : null,
    rooms: H.heat.rooms.map((r) => {
      const s = byId[r.id] || {};
      const power = s.heating_power_request ?? null;
      return { id: r.id, name: r.name, temp: s.therm_measured_temperature ?? null, setpoint: s.therm_setpoint_temperature ?? null,
        mode: s.therm_setpoint_mode || null, end: s.therm_setpoint_end_time || null, power,
        // une vanne ouverte ne chauffe que si la chaudière tourne (c'est le thermostat du séjour qui la commande)
        heating: boilerKnown ? boiler && ((power || 0) > 0 || thermRooms.includes(String(r.id))) : (power || 0) > 0, valve: power, open_window: !!s.open_window, therm: thermRooms.includes(String(r.id)) };
    }),
    boiler, boilerKnown,
    at: new Date().toISOString(),
  };
  // Heure d'allumage vue en direct (Netatmo ne transmet son historique qu'avec 30 à 60 min de retard) :
  // l'état est relu au moins toutes les 2 min, l'allumage a eu lieu entre la lecture précédente et celle-ci
  const BL = SD.heatLive = SD.heatLive || {}, nowMs = Date.now();
  data.rooms.forEach((r) => {
    const x = BL[r.id] = BL[r.id] || {};
    if (r.heating && !x.on) { x.on = true; x.since = x.at && nowMs - x.at < 6 * 60000 ? Math.round((x.at + nowMs) / 2) : nowMs; x.approx = !(x.at && nowMs - x.at < 6 * 60000); x.t0 = r.temp; }
    else if (!r.heating && x.on) {
      x.on = false; x.until = nowMs;
      // chauffe terminée, gardée 24 h : l'appli la montre dans le journal tant que l'historique Netatmo ne l'a pas
      x.log = (x.log || []).filter((q) => q[1] > nowMs - 86400000).concat([[x.since, nowMs, x.t0, r.temp, x.approx ? 1 : 0]]).slice(-30);
    }
    // dernière chauffe terminée avant que le journal existe : reprise une fois
    if (!x.log && !x.on && x.since && x.until && x.until > x.since && x.until > nowMs - 86400000) x.log = [[x.since, x.until, x.t0, null, x.approx ? 1 : 0]];
    x.at = nowMs;
    if (x.on) { r.heatSince = x.since; r.heatApprox = !!x.approx; r.heatT0 = x.t0; }
    const rec = (x.log || []).filter((q) => q[1] > nowMs - 6 * 3600000);
    if (rec.length) r.heatRecent = rec;
  });
  // relevés en direct gardés 3 h (un toutes les 4 min environ) : ils complètent la fin des courbes,
  // que l'historique Netatmo ne remplit qu'avec 30 à 60 min de retard
  const LV = SD.liveT = SD.liveT || {}, sNow = Math.floor(nowMs / 1000);
  data.rooms.forEach((r) => {
    if (r.temp == null) return;
    const a = LV[r.id] = (LV[r.id] || []).filter((q) => q[0] > sNow - 3 * 3600);
    if (!a.length || sNow - a[a.length - 1][0] >= 220) a.push([sNow, r.temp, r.setpoint, r.heating ? 1 : 0]);
  });
  // relevés en direct de la pièce du thermostat : l'accueil complète sa courbe sans attendre l'historique
  data.live = {}; thermRooms.forEach((id) => { if (LV[id]) data.live[id] = LV[id].map((q) => [q[0], q[1]]); });
  // Mode général de la maison : déduit des pièces (away / hg / schedule)
  const modes = data.rooms.map((r) => r.mode);
  data.mode = modes.length && modes.every((m) => m === 'away') ? 'away' : modes.length && modes.every((m) => m === 'hg') ? 'hg' : 'schedule';
  data.presence = presenceOut();
  // Confort+ temporaire en cours (Netatmo revient seul au planning à l'heure de fin)
  data.boost = SD.boost && SD.boost.until > Date.now() / 1000 ? { until: SD.boost.until, hours: SD.boost.hours } : null;
  SD.ntHeat = { at: Date.now(), data };
  return data;
}
// ---------------- Chauffage « Sur présence » ----------------
// Plus personne à la maison (présences eedomus) → Netatmo en mode Absent ; quelqu'un revient → le planning choisi avant le départ.
// L'absence doit être vue 2 fois de suite (≈ 1 min) pour éviter un aller-retour si un téléphone perd le Wi-Fi un instant.
// Alerte chaudière : chauffe depuis au moins 45 min sans que la pièce du thermostat principal (le séjour) ne se réchauffe.
// La chaudière s'allume et s'éteint par cycles : une « période de chauffe » ne se termine qu'après 15 min d'arrêt complet.
// ---- Compteur Linky (Enedis, via Conso API) : consommation de chaque jour, gardée ici ----
// Conso API est gratuit et bloque les adresses trop bavardes (règle : 1 appel par jour, 2 ou 3 au maximum).
// Donc : aucun appel si la veille est déjà connue ; sinon un essai à 11h05 et un à 17h05 (heure de Paris), pas plus,
// même si deux tâches du serveur se chevauchent (fenêtre d'une minute seulement + essai noté pour le jour et l'heure).
async function linkySync(force) {
  const L = SD.linky; if (!L || !L.tok || !L.prm) return;
  L.days = L.days || {};
  const P = parisParts(), today = P.year + '-' + P.month + '-' + P.day;
  if (!force) {
    const y = new Date(Date.UTC(+P.year, +P.month - 1, +P.day) - 86400000).toISOString().slice(0, 10).replace(/-/g, '');
    if (L.days[y] != null) return; // la veille est déjà là : rien à demander
    // une seule des deux exécutions de la minuterie (toutes les 30 s) tombe dans cette demi-minute : jamais deux appels en parallèle
    if (!((P.hour === '11' || P.hour === '17') && P.minute === '05' && new Date().getSeconds() < 30)) return;
    const slot = today + ' ' + P.hour;
    if (L.trySlot === slot) return;
    L.trySlot = slot;
  }
  L.syncAt = Date.now(); L.calls = (L.calls || []).filter((t) => t > Date.now() - 86400000).concat([Date.now()]);
  if (L.calls.length > 3) { L.err = 'trop d’appels aujourd’hui, attente du lendemain'; return; } // règle Conso API : 3 appels par jour au maximum, essais compris
  const back = Object.keys(L.days).length ? 10 : 365;
  const from = new Date(Date.UTC(+P.year, +P.month - 1, +P.day) - back * 86400000).toISOString().slice(0, 10);
  let raw;
  try {
    raw = await helpers.httpRequest({ method: 'GET', url: 'https://conso.boris.sh/api/consommation_quotidienne?pointId=' + L.prm + '&dateDebut=' + from + '&dateFin=' + today,
      headers: { Authorization: 'Bearer ' + L.tok, 'User-Agent': 'maison-eedomus (appli domotique privee)' }, json: true, timeout: 30000 });
  } catch (e) { L.err = String(e.httpCode || (e.response && e.response.status) || e.message || e).slice(0, 120); return; }
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { raw = {}; } }
  // nouveau format (2026) : grandeur[].points [{ v (Wh), d }] ; ancien : interval_reading [{ value, date }]
  const pts = [];
  ((raw && raw.grandeur) || []).forEach((g) => (g.points || []).forEach((p) => pts.push([p.d, Number(p.v), g.unite])));
  ((raw && raw.interval_reading) || []).forEach((p) => pts.push([p.date, Number(p.value), 'Wh']));
  pts.forEach((p) => { if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(p[0]) && isFinite(p[1])) L.days[p[0].slice(0, 10).replace(/-/g, '')] = Math.round(p[1] / (p[2] === 'kWh' ? 1 : 1000) * 1000) / 1000; });
  const ks = Object.keys(L.days).sort(); L.last = ks.length ? ks[ks.length - 1].replace(/^(....)(..)(..)$/, '$3/$2/$1') : null; L.err = null;
  try { await linkyCurve(false); } catch (e) {}
}
// ---- Voiture BYD : données envoyées par le relais (service relais-byd, bibliothèque non officielle pyBYD) ----
// Chaque envoi : état de recharge (batterie %, puissance) toutes les 5 à 15 min. Les kWh d'une recharge = puissance × temps
// entre deux relevés (20 min au plus), vérifiés par la hausse de la batterie (18,3 kWh utiles sur le Seal U DM-i 80 km).
// Entretien de la voiture : tous les ans ou tous les 15 000 km (le premier atteint). Départ : jour d'arrivée de la voiture
// et compteur lu au premier relevé BYD ; « Entretien fait » (appli) repart de ce jour et de ce compteur.
// Notification à 30 jours ou 1 000 km de l'échéance, puis à l'échéance.
async function carService(odo) {
  const CAR = SD.carCfg = SD.carCfg || {}; if (!isFinite(odo) || odo <= 0) return;
  // voiture neuve livrée à 0 km : premier entretien à 15 000 km (ensuite : compteur du dernier entretien + 15 000)
  if (CAR.svcOdo == null || (!CAR.svcDoneAt && CAR.svcOdo !== 0)) { CAR.svcOdo = 0; CAR.svcDate = CAR.svcDate || CAR.since || localNow().slice(0, 10).replace(/-/g, ''); }
  const due = carDue(odo); if (!due) return;
  const stage = due.km <= 0 || due.days <= 0 ? 2 : due.km <= 1000 || due.days <= 30 ? 1 : 0;
  if (stage > (CAR.svcSent || 0)) {
    CAR.svcSent = stage;
    await pushNotify({ tag: 'car', title: stage === 2 ? '🔧 Entretien de la voiture à faire' : '🔧 Entretien de la voiture bientôt',
      body: (stage === 2 ? 'Échéance atteinte' : 'Plus que ' + Math.max(0, due.days) + ' jours ou ' + Math.max(0, Math.round(due.km)) + ' km') + ' (tous les ans ou 15 000 km). Pense à prendre rendez-vous.' });
  }
}
function carDue(odo) {
  const CAR = SD.carCfg || {}; if (CAR.svcOdo == null || !CAR.svcDate) return null;
  if (!CAR.svcDoneAt && CAR.svcOdo !== 0) { CAR.svcOdo = 0; CAR.svcSent = 0; } // voiture livrée à 0 km
  const d0 = CAR.svcDate, dueDate = (Number(d0.slice(0, 4)) + 1) + d0.slice(4), dueKm = CAR.svcOdo + 15000;
  const days = Math.round((parisEpoch(dueDate.slice(0, 4) + '-' + dueDate.slice(4, 6) + '-' + dueDate.slice(6, 8) + ' 12:00:00') * 1000 - Date.now()) / 86400000);
  return { dueDate, dueKm, days, km: isFinite(odo) ? dueKm - odo : null };
}
// consommation électrique réelle : entre deux relevés, compteur qui monte, batterie qui baisse, essence qui ne bouge pas, pas de recharge entre-temps
// → énergie sortie de la batterie (baisse du % × capacité) / km parcourus. Cumulée dans SD.bydCons.
const CAR_BATT = 18.3;
function carCons(P, pAt, N, now) {
  if (!P || !pAt) return;
  const dKm = Number(N.odo) - Number(P.odo), dSoc = Number(P.soc) - Number(N.soc);
  if (!(dKm > 0 && dKm <= 300 && dSoc > 0 && dSoc <= 100)) return;
  if (Number(N.fuel) !== Number(P.fuel)) return; // le moteur essence a tourné
  if (SD.bydCur || (SD.bydSess || []).some((x) => x.end > pAt)) return; // recharge entre les deux relevés
  const C = SD.bydCons = SD.bydCons || { km: 0, kwh: 0, n: 0, since: now };
  C.km += dKm; C.kwh += dSoc / 100 * CAR_BATT; C.n++; C.at = now;
}
function relayByd(b) {
  const ts = Number(b.ts) || 0;
  if (Math.abs(Date.now() / 1000 - ts) > 300 || String(b.sig || '') !== hmac256hex(CFG.relay.secret, 'byd|' + ts)) return reply(401, { ok: false, error: 'unauthorized' });
  const d = (b.data && typeof b.data === 'object') ? b.data : {}, now = Date.now();
  const B = SD.bydLive = SD.bydLive || {};
  B.seen = now;
  if (d.err) { B.err = String(d.err).slice(0, 200); B.errAt = now; return reply(200, { ok: true }); }
  B.err = d.errCh || d.errRt ? String(d.errCh || d.errRt).slice(0, 200) : null;
  if (d.model) B.model = String(d.model).slice(0, 40);
  if (d.rt) { carCons(B.rt, B.rtAt, d.rt, now); B.rt = d.rt; B.rtAt = now; carService(Number(d.rt.odo)).catch(() => {}); }
  if (d.ch) {
    B.ch = d.ch; B.chAt = now;
    const kwRaw = Number(d.ch.kw), kw = isFinite(kwRaw) ? (/^w$/i.test(String(d.ch.unit || '')) ? kwRaw / 1000 : kwRaw) : 0;
    const soc = isFinite(Number(d.ch.soc)) ? Number(d.ch.soc) : null, on = Number(d.ch.state) === 1 && kw > 0.2;
    const S = SD.bydSess = SD.bydSess || [], cur = SD.bydCur;
    if (on) {
      if (!cur) SD.bydCur = { start: now, last: now, kwh: 0, soc0: soc, soc1: soc, kw };
      else { const dt = Math.min(now - cur.last, 20 * 60000) / 3600000; cur.kwh += ((cur.kw || kw) + kw) / 2 * dt; cur.last = now; cur.kw = kw; if (soc != null) cur.soc1 = soc; }
    } else if (cur) {
      if (soc != null) cur.soc1 = soc;
      if (cur.last - cur.start >= 10 * 60000) S.push({ start: cur.start, end: cur.last, kwh: Math.round(cur.kwh * 100) / 100, soc0: cur.soc0, soc1: cur.soc1 });
      SD.bydSess = S.slice(-300); SD.bydCur = null;
    }
    SD.carCache = null;
  }
  return reply(200, { ok: true });
}
// ---- Courbe de charge du Linky (puissance moyenne de chaque demi-heure) : sert à repérer les recharges de la voiture ----
// Un appel au plus par jour (dans les 3 permis par Conso API), juste après la lecture quotidienne ; 7 jours au plus par appel.
async function linkyCurve(force) {
  const L = SD.linky; if (!L || !L.tok || !L.prm) return;
  L.curve = L.curve || {};
  const P = parisParts(), today = P.year + '-' + P.month + '-' + P.day;
  if (!force && L.curveDay === today) return;
  L.calls = (L.calls || []).filter((t) => t > Date.now() - 86400000);
  if (L.calls.length >= 3) { L.curveErr = 'trop d’appels aujourd’hui'; return; }
  L.calls.push(Date.now()); L.curveDay = today;
  const ks = Object.keys(L.curve).sort(), last = ks[ks.length - 1];
  const d7 = new Date(Date.UTC(+P.year, +P.month - 1, +P.day) - 7 * 86400000).toISOString().slice(0, 10);
  let from = last ? new Date(Date.UTC(+last.slice(0, 4), +last.slice(4, 6) - 1, +last.slice(6, 8)) ).toISOString().slice(0, 10) : d7;
  if (from < d7) from = d7;
  let raw;
  try {
    raw = await helpers.httpRequest({ method: 'GET', url: 'https://conso.boris.sh/api/courbe_de_charge_consommation?pointId=' + L.prm + '&dateDebut=' + from + '&dateFin=' + today,
      headers: { Authorization: 'Bearer ' + L.tok, 'User-Agent': 'maison-eedomus (appli domotique privee)' }, json: true, timeout: 30000 });
  } catch (e) { L.curveErr = String(e.httpCode || (e.response && e.response.status) || e.message || e).slice(0, 160); return; }
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch (e) { raw = {}; } }
  const pts = [];
  ((raw && raw.grandeur) || []).forEach((g) => (g.points || []).forEach((q) => pts.push([q.d, Number(q.v), g.unite])));
  ((raw && raw.interval_reading) || []).forEach((q) => pts.push([q.date, Number(q.value), 'W']));
  let n = 0;
  pts.forEach((q) => {
    const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[ T]([0-9]{2}):([0-9]{2})/.exec(String(q[0] || '')); if (!m || !isFinite(q[1])) return;
    // la date est la FIN de la demi-heure : 00:00 = dernière demi-heure de la veille
    let day = m[1] + m[2] + m[3], slot = (+m[4] * 60 + +m[5]) / 30 - 1;
    if (slot < 0) { day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) - 86400000).toISOString().slice(0, 10).replace(/-/g, ''); slot = 47; }
    if (slot !== Math.floor(slot)) return;
    const w = /kW/.test(q[2] || '') ? q[1] * 1000 : q[1];
    (L.curve[day] = L.curve[day] || new Array(48).fill(null))[slot] = Math.round(w); n++;
  });
  Object.keys(L.curve).sort().slice(0, -90).forEach((k) => delete L.curve[k]); // 90 jours gardés
  L.curveErr = n ? null : 'aucune donnée (courbe de charge pas encore activée chez Enedis ?) ' + JSON.stringify(raw).slice(0, 120);
  L.curveAt = Date.now(); SD.carCache = null;
}
// Recharges de la voiture repérées dans la courbe : au moins 2 h de suite avec ~1,6 kW de plus que le fond de la journée
// (chargeur BYD 8 A sur prise : 1,6 à 1,8 kW). Le reste de la maison (fond) = 25 % des demi-heures les plus basses du jour.
function carState() {
  if (SD.carCache && SD.carCache.at > Date.now() - 60000) return SD.carCache.v;
  const L = SD.linky || {}, curve = L.curve || {}, CAR = SD.carCfg = Object.assign({ since: '20261231', cap: 1850, min: 1100, kwh100: 19.6, eff: 0.88, l100: 5.5, fuel: 1.75 }, SD.carCfg || {});
  const days = {}, sessions = [];
  const ks = Object.keys(curve).filter((d) => d >= CAR.since).sort();
  const flat = [];
  ks.forEach((d) => {
    const v = curve[d], ok = v.filter((x) => x != null).sort((a, b) => a - b);
    const base = ok.length ? ok[Math.floor(ok.length * 0.25)] : 0;
    v.forEach((w, i) => flat.push({ d, i, x: w == null ? null : w - base }));
  });
  let run = [];
  const close = () => {
    if (run.length >= 4) {
      let wh = 0; run.forEach((r) => { const e = Math.min(CAR.cap, r.x) * 0.5; wh += e; days[r.d] = (days[r.d] || 0) + e / 1000; });
      const a = run[0], b = run[run.length - 1], hm = (i) => String(Math.floor(i / 2)).padStart(2, '0') + 'h' + (i % 2 ? '30' : '00');
      const key = a.d + '|' + hm(a.i), skip = (CAR.skip || []).indexOf(key) >= 0;
      if (skip) run.forEach((r) => { days[r.d] -= Math.min(CAR.cap, r.x) * 0.5 / 1000; });
      sessions.push({ d: a.d, from: hm(a.i), to: hm(b.i + 1 > 47 ? 0 : b.i + 1), endDay: b.d, kwh: Math.round(wh / 100) / 10, h: run.length / 2, skip });
    }
    run = [];
  };
  flat.forEach((f) => { if (f.x != null && f.x >= CAR.min) run.push(f); else close(); });
  close();
  Object.keys(days).forEach((k) => { days[k] = Math.max(0, Math.round(days[k] * 100) / 100); });
  let v = { days, sessions: sessions.slice(-60), cfg: CAR, curveDays: ks.length, curveLast: ks[ks.length - 1] || null, curveErr: L.curveErr || null, src: 'linky' };
  const BS = (SD.bydSess || []).concat(SD.bydCur ? [Object.assign({ live: true, end: SD.bydCur.last }, SD.bydCur)] : []);
  if (SD.byd && SD.bydLive && SD.bydLive.chAt) {
    const bd = {}, hmP = (t) => { const p = new Date(t).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); return p.replace(':', 'h'); };
    const dayP = (t) => new Date(t).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' }).replace(/-/g, '');
    const ss = BS.map((x) => { const k = dayP(x.start); bd[k] = Math.round(((bd[k] || 0) + x.kwh) * 100) / 100;
      return { d: k, from: hmP(x.start), to: x.live ? 'en cours' : hmP(x.end), kwh: Math.round(x.kwh * 10) / 10, h: Math.round((x.end - x.start) / 360000) / 10, soc0: x.soc0, soc1: x.soc1, live: !!x.live }; });
    const L2 = SD.bydLive;
    v = { days: bd, sessions: ss.slice(-60), cfg: CAR, curveDays: Math.max(1, ks.length), curveLast: dayP(Date.now()), src: 'byd',
      live: { at: L2.chAt, model: L2.model || null, ch: L2.ch || null, rt: L2.rt || null, rtAt: L2.rtAt || null, err: L2.err || null }, batt: CAR_BATT, cons: SD.bydCons ? { km: Math.round(SD.bydCons.km), kwh: Math.round(SD.bydCons.kwh * 10) / 10, n: SD.bydCons.n, since: SD.bydCons.since } : null, svc: carDue(L2.rt ? Number(L2.rt.odo) : NaN) };
  }
  v.byd = { on: !!SD.byd, user: SD.byd ? SD.byd.user.replace(/^(.).*(@.*)$/, '$1…$2') : null, seen: (SD.bydLive && SD.bydLive.seen) || null, err: (SD.bydLive && SD.bydLive.err) || null };
  SD.carCache = { at: Date.now(), v };
  return v;
}
// ---- Gaz (GRDF) : consommation de chaque jour, lue chaque jour sur l'espace client GRDF avec le compte du propriétaire ----
// Identifiant et mot de passe saisis dans l'appli (Réglages), gardés ici seulement (jamais renvoyés à l'appli, jamais dans le dépôt).
// Même prudence que le Linky : aucun appel si la veille est déjà connue ; sinon un essai à 10h05, 14h05 et 19h05, 3 au plus par jour.
async function grdfHttp(jar, method, url, body) {
  for (let i = 0; i < 12; i++) {
    const hd = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Cookie: Object.keys(jar).map((k) => k + '=' + jar[k]).join('; ') };
    if (body) { hd['Content-Type'] = 'application/json'; hd.Accept = 'application/json; okta-version=1.0.0'; }
    const r = await helpers.httpRequest({ method, url, body: body || undefined, headers: hd, json: false, returnFullResponse: true, ignoreHttpStatusErrors: true, disableFollowRedirect: true, timeout: 30000 });
    [].concat((r.headers && r.headers['set-cookie']) || []).forEach((c) => { const m = String(c).match(/^([^=;]+)=([^;]*)/); if (m) jar[m[1].trim()] = m[2]; });
    const loc = r.headers && r.headers.location, st = r.statusCode;
    if (st >= 300 && st < 400 && loc) {
      url = /^https?:/.test(loc) ? loc : (url.match(/^https?:[/][/][^/]+/) || [''])[0] + (loc.charAt(0) === '/' ? '' : '/') + loc;
      method = 'GET'; body = null; continue;
    }
    const txt = typeof r.body === 'string' ? r.body : Buffer.isBuffer(r.body) ? r.body.toString('utf8') : JSON.stringify(r.body);
    return { status: st, text: txt, url, type: String((r.headers && r.headers['content-type']) || '') };
  }
  throw new Error('trop de redirections');
}
async function grdfLogin(G) {
  const jar = {};
  const s = await grdfHttp(jar, 'GET', 'https://monespace.grdf.fr/');
  const m = s.text.match(/"stateToken"[ ]*:[ ]*"([^"]+)"/);
  if (!m) throw new Error('page de connexion GRDF illisible (' + s.status + ')');
  const st = m[1].split(String.fromCharCode(92) + 'x2D').join('-');
  jar.ln = G.user;
  const a = await grdfHttp(jar, 'POST', 'https://connexion.grdf.fr/idp/idx/identify', JSON.stringify({ identifier: G.user, stateHandle: st }));
  if (a.status !== 200) throw new Error('identifiant refusé par GRDF (' + a.status + ')');
  let ja = {}; try { ja = JSON.parse(a.text); } catch (e) {}
  const b = await grdfHttp(jar, 'POST', 'https://connexion.grdf.fr/idp/idx/challenge/answer', JSON.stringify({ credentials: { passcode: G.pass }, stateHandle: ja.stateHandle }));
  let jb = {}; try { jb = JSON.parse(b.text); } catch (e) {}
  if (b.status !== 200 || !jb.success || !jb.success.href) {
    const msg = ((jb.messages && jb.messages.value) || []).map((x) => x.message).join(' ');
    throw new Error(b.status === 401 || /password|mot de passe|authentication failed/i.test(msg) ? 'identifiant ou mot de passe refusé par GRDF' : 'connexion GRDF refusée (' + b.status + (msg ? ' : ' + msg.slice(0, 80) : '') + ')');
  }
  const c = await grdfHttp(jar, 'GET', jb.success.href);
  if (c.status !== 200) throw new Error('connexion GRDF inachevée (' + c.status + ')');
  return jar;
}
async function grdfApi(jar, path) {
  const r = await grdfHttp(jar, 'GET', 'https://monespace.grdf.fr/api' + path);
  if (r.status === 429) throw new Error('GRDF limite les demandes, essai suivant plus tard');
  if (r.status !== 200 || /text[/]html/.test(r.type)) throw new Error('réponse GRDF inattendue (' + r.status + ')');
  return JSON.parse(r.text);
}
async function grdfSync(force) {
  const G = SD.grdf; if (!G || !G.user || !G.pass) return;
  SD.gasReal = SD.gasReal || {};
  const P = parisParts(), today = P.year + '-' + P.month + '-' + P.day;
  // lecture demandée depuis l'appli : faite ici par la minuterie (une requête longue de l'appli pourrait voir sa mémoire écrasée)
  if (!force && G.due && !(G.syncAt > Date.now() - 60000)) { G.due = false; force = true; }
  if (!force) {
    const y = new Date(Date.UTC(+P.year, +P.month - 1, +P.day) - 86400000).toISOString().slice(0, 10).replace(/-/g, '');
    if (G.lastDay && G.lastDay >= y) return; // la veille est déjà là
    if (!((P.hour === '10' || P.hour === '14' || P.hour === '19') && P.minute === '05' && new Date().getSeconds() < 30)) return;
    const slot = today + ' ' + P.hour;
    if (G.trySlot === slot) return;
    G.trySlot = slot;
  }
  G.calls = (G.calls || []).filter((t) => t > Date.now() - 86400000);
  if (G.calls.length >= 5) { G.err = 'trop d’essais aujourd’hui, attente du lendemain'; return; }
  G.calls.push(Date.now()); G.syncAt = Date.now();
  try {
    const jar = await grdfLogin(G);
    if (!G.pce) { const L = await grdfApi(jar, '/e-conso/pce?details=false'); const p = [].concat(L || [])[0]; if (!p || !p.idObject) throw new Error('aucun compteur gaz sur ce compte'); G.pce = String(p.idObject); }
    const back = G.lastDay ? 14 : 60;
    const from = new Date(Date.UTC(+P.year, +P.month - 1, +P.day) - back * 86400000).toISOString().slice(0, 10);
    const j = await grdfApi(jar, '/e-conso/pce/consommation/informatives?dateDebut=' + from + '&dateFin=' + today + '&pceList%5B%5D=' + encodeURIComponent(G.pce));
    const rel = ((j && j[G.pce]) || {}).releves || [];
    let n = 0;
    rel.forEach((x) => {
      const d = String(x.journeeGaziere || x.dateFinReleve || '').slice(0, 10), v = Number(x.energieConsomme);
      if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d) && x.energieConsomme != null && isFinite(v) && v >= 0 && v < 2000) { const k = d.replace(/-/g, ''); SD.gasReal[k] = Math.round(v * 10) / 10; n++; if (!G.lastDay || k > G.lastDay) G.lastDay = k; }
    });
    if (n) SD.gasAt = Date.now();
    G.err = null; G.ok = Date.now(); G.got = n;
  } catch (e) { G.err = String((e && e.message) || e).slice(0, 140); }
}
// Relais Netatmo injoignable depuis 1 h (Wi-Fi coupé, relais débranché) : une alerte, puis une autre quand il revient.
// ntHeating est relu toutes les 2 min par boilerWatch : SD.ntDown reste en place tant qu'aucune lecture ne réussit.
async function relayWatch() {
  const dn = SD.ntDown;
  if (!dn || dn.alerted || Date.now() - dn.since < 3600000 || Date.now() - (dn.last || dn.since) > 10 * 60000) return; // dernier échec de moins de 10 min
  dn.alerted = true;
  const p = parisParts(new Date(dn.since));
  await pushNotify({ tag: 'ntrelay', title: 'Relais Netatmo injoignable', body: 'Netatmo ne joint plus le relais du chauffage depuis ' + p.hour + 'h' + p.minute + '. Le thermostat chauffe toujours, mais l’appli ne voit plus les températures. Vérifier le Wi-Fi ou débrancher puis rebrancher le relais.', badge: 1 });
}
// Historique d'une pièce (Netatmo), gardé 10 min. La minuterie le relit d'avance pour le séjour : l'accueil l'a tout de suite.
async function ntRoomHist(H, roomId, hours, force) {
  SD.ntHist = SD.ntHist || {};
  const key = roomId + '|' + hours, c = SD.ntHist[key];
  if (!force && c && c.at > Date.now() - 600000) return c.data;
  const end = Math.floor(Date.now() / 1000), begin = end - hours * 3600;
  const r = await nt('GET', 'getroommeasure', { home_id: H.heat.id, room_id: roomId, scale: hours > 48 ? '1hour' : '30min', type: 'temperature', date_begin: begin, date_end: end, optimize: 'false', real_time: 'true' });
  const pts = [];
  const bd = r.body;
  if (Array.isArray(bd)) bd.forEach((blk) => (blk.value || []).forEach((v, i) => pts.push([blk.beg_time + i * (blk.step_time || 1800), v[0]])));
  else if (bd && typeof bd === 'object') Object.keys(bd).forEach((ts) => pts.push([Number(ts), bd[ts][0]]));
  pts.sort((a, b2) => a[0] - b2[0]);
  const data = { ok: true, room: roomId, points: pts.filter((p) => p[1] != null) };
  SD.ntHist[key] = { at: Date.now(), data };
  return data;
}
async function boilerWatch() {
  const W = SD.boilerW = SD.boilerW || {};
  if (W.checkAt && W.checkAt > Date.now() - 120000) return; // toutes les 2 min (Netatmo limite les appels)
  W.checkAt = Date.now();
  const D = await ntHeating(false);
  // historique du séjour relu d'avance (8 min, avant qu'il ne soit périmé pour l'appli)
  try { const H0 = await ntHomes(), tr = String(((H0.heat && H0.heat.thermRooms) || [])[0] || ''); const hc = SD.ntHist && SD.ntHist[tr + '|24']; if (tr && D && !D.stale && !(hc && hc.at > Date.now() - 480000)) await ntRoomHist(H0, tr, 24, true); } catch (e) {}
  // Netatmo ne répond plus (dernier état gardé) : température figée, pas de fausse alerte
  if (!D || !D.boilerKnown || D.stale) return;
  const H = await ntHomes(), tid = String(((H.heat && H.heat.thermRooms) || [])[0] || '');
  const room = (D.rooms || []).find((r) => String(r.id) === tid) || (D.rooms || [])[0];
  if (!room || room.temp == null) return;
  const now = Date.now(), t = Number(room.temp);
  // séjour déjà (presque) à sa consigne : la chaudière peut tourner pour d'autres pièces, ce n'est pas une panne
  if (room.setpoint == null || t >= Number(room.setpoint) - 0.2) { W.since = null; return; }
  if (D.boiler) {
    if (!W.since || now - (W.lastOn || 0) > 15 * 60000) { W.since = now; W.t0 = t; W.tmax = t; W.alerted = false; }
    W.lastOn = now;
  }
  if (!W.since) return;
  if (now - (W.lastOn || 0) > 15 * 60000) { W.since = null; return; } // période de chauffe terminée
  W.tmax = Math.max(W.tmax, t);
  const mins = Math.round((now - W.since) / 60000);
  if (!W.alerted && mins >= 45 && W.tmax - W.t0 < 0.1) {
    W.alerted = true;
    const hm = (ms) => { const p = parisParts(new Date(ms)); return p.hour + 'h' + p.minute; };
    await pushNotify({ tag: 'boiler', title: 'Vérifier la chaudière', body: mins + ' min de chauffe sans augmentation de température (' + room.name + ' : ' + String(W.t0).replace('.', ',') + '° à ' + hm(W.since) + ', ' + String(t).replace('.', ',') + '° maintenant)', badge: 1 });
  }
}
async function presenceCheck(force) {
  const P = SD.presence = SD.presence || { on: false, state: null, at: null, log: [] };
  if (!P.on || !CFG.nt) return P;
  if (!force && P.checkAt && P.checkAt > Date.now() - 55000) return P;
  P.checkAt = Date.now();
  const ids = (CFG.logs.people || []).map((x) => x.id);
  if (!ids.length) return P;
  const r = await eedomus('get', 'action=periph.caract&periph_id=' + ids.join(','));
  if (r.success !== 1) return P;
  const anyone = [].concat(r.body).some((x) => String(x.last_value) !== '0' && x.last_value !== '' && x.last_value != null);
  const want = anyone ? 'home' : 'away';
  // départ : 5 min de « personne » d'affilée avant de passer le chauffage en Absent (une fausse absence se corrige avant)
  if (want === 'away' && P.state !== 'away' && !force) { if (!P.awaySince) P.awaySince = Date.now(); if (Date.now() - P.awaySince < 5 * 60000) return P; }
  P.awaySince = 0;
  // maison vide depuis au moins 12 h : Hors-gel (sauf relance prévue) ; l'état de présence reste « away »
  if (want === 'away' && P.state === 'away' && !force) {
    if (!P.awayMs) P.awayMs = Date.now(); // absence en cours avant cette version : on compte à partir de maintenant
    if (!P.hg && !P.ret && Date.now() - P.awayMs >= 12 * 3600000) {
      const D0 = await ntHeating(false).catch(() => null);
      if (D0 && D0.mode === 'hg') { P.hg = true; return P; } // déjà en Hors-gel (données rejouées) : rien à refaire
      const H0 = await ntHomes(); if (!H0.heat) return P;
      await nt('POST', 'setthermmode', { home_id: H0.heat.id, mode: 'hg' });
      P.hg = true; SD.ntHeat = null;
      P.log = [{ state: 'hg', date: localNow(), plan: null }].concat(P.log || []).slice(0, 30);
      await pushNotify({ tag: 'heathg', title: 'Chauffage en Hors-gel', body: 'Personne à la maison depuis 12 h : le chauffage passe en Hors-gel. Le planning reprend au retour du premier.' });
    }
    return P;
  }
  if (want === P.state && !force) return P;
  SD.ntHomes = null; // planning choisi relu chez Netatmo (pas celui en cache)
  const H = await ntHomes();
  if (!H.heat) return P;
  if (want === 'away') {
    // planning en cours au moment du départ : remis tel quel au retour (Planning TT, Confort…)
    const sel0 = H.heat.schedules.find((s) => s.selected);
    if (sel0) { P.prevSched = sel0.id; P.prevName = sel0.name; }
    await nt('POST', 'setthermmode', { home_id: H.heat.id, mode: 'away' });
  } else {
    await nt('POST', 'setthermmode', { home_id: H.heat.id, mode: 'schedule' });
    // retour prévu dans l'appli : son planning (choisi pour le retour) passe avant celui d'avant le départ
    const want0 = (P.ret && P.ret.sched) || P.prevSched;
    if (P.ret && P.ret.name) P.prevName = P.ret.name;
    const prev = want0 && H.heat.schedules.find((s) => String(s.id) === String(want0));
    const sel = H.heat.schedules.find((s) => s.selected);
    if (prev && (!sel || String(sel.id) !== String(prev.id))) { await nt('POST', 'switchhomeschedule', { home_id: H.heat.id, schedule_id: prev.id }); SD.ntHomes = null; }
  }
  if (want === 'home' && P.ret) P.ret = null; // retour avant la relance prévue (ou après) : la présence a repris la main
  P.state = want; P.at = localNow(); P.hg = false; P.awayMs = want === 'away' ? Date.now() : 0;
  P.log = [{ state: want, date: P.at, plan: want === 'home' ? (P.prevName || null) : null }].concat(P.log || []).slice(0, 30);
  SD.ntHeat = null;
  return P;
}
function presenceOut() { const P = SD.presence || {}; return { on: !!P.on, setAt: P.setAt || 0, state: P.state || null, hg: !!P.hg, at: P.at || null, log: (P.log || []).slice(0, 10), ret: P.ret || null }; }
// ---- Relance programmée du chauffage (maison en Absent) : planning remis au jour et à l'heure choisis dans l'appli ----
// Si personne n'est rentré 3 h après la relance (présence suivie), retour en Absent et notification.
async function returnWatch() {
  const P = SD.presence; const R = P && P.ret; if (!R || !CFG.nt) return;
  const now = Date.now(), hm = (ms) => { const q = parisParts(new Date(ms)); return q.hour + 'h' + q.minute; };
  // « J'arrive à » : heure de relance recalculée toutes les 2 min d'après la pièce et la température dehors
  // durée de chauffe = (consigne − température de la pièce) ÷ vitesse de chauffe ; vitesse = a + b × température dehors (mesurée sur la maison)
  if (R.mode === 'arr' && !R.fired && !(R.chkAt > now - 115000)) {
    R.chkAt = now;
    const D = SD.ntHeat && SD.ntHeat.data, rm = D && (D.rooms || []).find((x) => String(x.id) === String(R.room));
    let out = null; try { const M = await meteo(false); out = M && M.now && M.now.t != null ? Number(M.now.t) : null; } catch (e) {}
    if (rm && rm.temp != null) {
      const rate = Math.max(0.3, R.a + R.b * (out == null ? R.out0 : out));
      const need = Math.max(0, R.target - rm.temp) / rate * 1.1 + 0.17; // 10 % et 10 min de marge (démarrage de la chaudière)
      R.at = Math.round(Math.max(R.arr - 6 * 3600000, R.arr - need * 3600000));
      R.tNow = rm.temp; R.outNow = out; R.rate = Math.round(rate * 100) / 100; R.need = Math.round(need * 60);
    }
  }
  if (!R.fired && now >= R.at) {
    if (now - R.at > 6 * 3600000) { P.ret = null; return; } // serveur arrêté trop longtemps : on ne relance pas des heures après
    R.fired = now; P.hg = false; // noté avant d'appeler Netatmo : jamais deux relances
    SD.ntHomes = null;
    const H = await ntHomes(); if (!H.heat) return;
    await nt('POST', 'setthermmode', { home_id: H.heat.id, mode: 'schedule' });
    const want = R.sched && H.heat.schedules.find((x) => String(x.id) === String(R.sched));
    const sel = H.heat.schedules.find((x) => x.selected);
    if (want && (!sel || String(sel.id) !== String(want.id))) await nt('POST', 'switchhomeschedule', { home_id: H.heat.id, schedule_id: want.id });
    SD.ntHomes = null; SD.ntHeat = null;
    const nm = (want && want.name) || (sel && sel.name) || 'planning';
    P.log = [{ state: 'ret', date: localNow(), plan: nm }].concat(P.log || []).slice(0, 30);
    await pushNotify({ tag: 'heatret', title: 'Chauffage relancé', body: 'Planning « ' + nm + ' » remis à ' + hm(now) + ' comme prévu.' });
    return;
  }
  if (R.fired && now - Math.max(R.fired, R.arr || 0) > 3 * 3600000) {
    const away = P.on && P.state === 'away';
    // une ancienne relance peut ressortir (deux exécutions qui se chevauchent) : passé 3 h 15, on l'efface sans rien faire ni prévenir
    const stale = now - Math.max(R.fired, R.arr || 0) > 3.25 * 3600000;
    P.ret = null;
    if (!away || stale) return;
    const H = await ntHomes(); if (!H.heat) return;
    await nt('POST', 'setthermmode', { home_id: H.heat.id, mode: 'away' });
    SD.ntHeat = null;
    P.log = [{ state: 'away', date: localNow(), plan: null }].concat(P.log || []).slice(0, 30);
    await pushNotify({ tag: 'heatret', title: 'Retour en mode Absent', body: 'Personne n’est rentré 3 h après la relance du chauffage : la maison repasse en Absent.' });
  }
}
// ---------------- Règles eedomus (site secure.eedomus.com) ----------------
// Compte saisi dans l'appli : l'iPhone n'envoie que l'identifiant et l'empreinte MD5 du mot de passe (ce qu'attend le site) ; jamais renvoyés.
// Seules deux pages sont lues : la liste des règles et le détail d'une règle.
async function ewHttp(jar, method, path, form) {
  const hd = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'X-Requested-With': 'XMLHttpRequest', Cookie: Object.keys(jar).map((k) => k + '=' + jar[k]).join('; ') };
  if (form) hd['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
  const go = () => helpers.httpRequest({ method, url: 'https://secure.eedomus.com/' + path, body: form || undefined, headers: hd, json: false, encoding: 'arraybuffer', returnFullResponse: true, ignoreHttpStatusErrors: true, disableFollowRedirect: true, timeout: 30000 });
  let r; try { r = await go(); } catch (e) { if (!/EAI_AGAIN|ECONNRESET|ETIMEDOUT/.test(String(e.message || e))) throw e; await new Promise((ok) => setTimeout(ok, 1500)); r = await go(); } // coupure réseau passagère du VPS
  [].concat((r.headers && r.headers['set-cookie']) || []).forEach((c) => { const m = String(c).match(/^([^=;]+)=([^;]*)/); if (m) jar[m[1].trim()] = m[2]; });
  return { status: r.statusCode, text: Buffer.from(r.body || '').toString('latin1') };
}
async function ewLogin(E) {
  const jar = {};
  await ewHttp(jar, 'GET', '?lng=fr');
  await ewHttp(jar, 'GET', 'json_panel_list.php'); // ouvre la session, comme la page du site
  const stars = new Array((Number(E.n) || 8) + 1).join('*');
  const r = await ewHttp(jar, 'POST', 'log_post.php', 'of=' + encodeURIComponent(E.of) + '&user_login=' + encodeURIComponent(E.user) + '&user_pass=' + encodeURIComponent(stars) + '&save=on&connexion=');
  let j = {}; try { j = JSON.parse(r.text); } catch (e) {}
  if (!j.success) { E.err = String((j.errors && j.errors.reason) || ('connexion refusée (' + r.status + ')')).replace(/<[^>]*>/g, '').slice(0, 160); throw new Error(E.err); }
  E.err = null; E.jar = jar; E.jarAt = Date.now();
  return jar;
}
async function ewGet(path) {
  const E = SD.eedweb;
  if (!E || !E.user) throw fail(400, 'no_account');
  for (let i = 0; i < 2; i++) {
    const jar = E.jar && E.jarAt > Date.now() - 15 * 60000 ? E.jar : await ewLogin(E);
    const r = await ewHttp(jar, 'GET', path);
    if (r.status === 200 && !/show_win_login|is_connected *= *0|not.connected/.test(r.text.slice(0, 3000))) return r.text;
    E.jar = null;
  }
  throw new Error('page eedomus illisible');
}
// liste des règles (cache 3 min), détail lisible d'une règle, interrupteur actif / inactif
function ewArr(t, k) {
  const i = t.indexOf('"' + k + '"'); if (i < 0) return [];
  const j = t.indexOf('[', i); let d = 0, e = j;
  for (; e < t.length; e++) { const ch = t.charAt(e); if (ch === '[') d++; else if (ch === ']') { d--; if (!d) break; } }
  try { return JSON.parse(t.slice(j, e + 1)); } catch (x) { return []; }
}
function ewStr(t, k) { const m = t.match(new RegExp('"' + k + '"[ ]*:[ ]*"([^"]*)"')); return m ? m[1] : ''; }
async function ewList(force) {
  const E = SD.eedweb;
  if (!force && E && E.list && E.listAt > Date.now() - 180000) return E.list;
  const j = JSON.parse(await ewGet('rule_list.php?v=2&controller_module_id=-1&controller_wizard_id=0&start=0&limit=1000'));
  const list = (j.data || []).map((x) => ({ id: x.rule_id, n: x.nom, g: x.groupe, a: x.active == 1 ? 1 : 0, l: x.last_exec || '', c: Number(x.exec_count) || 0, d: String(x.date_creation || '').slice(0, 10) }));
  SD.eedweb.list = list; SD.eedweb.listAt = Date.now();
  return list;
}
// noms des appareils (API eedomus, 1 h) et listes de valeurs (gardées)
async function ewNames() {
  const E = SD.eedweb;
  if (E.names && E.namesAt > Date.now() - 3600000) return E.names;
  const r = await eedomus('get', 'action=periph.list');
  const n = {}, all = [];
  [].concat(r.body || []).forEach((p) => {
    const nm = String(p.name || '').replace(/[ ]+/g, ' ').trim(); n[p.periph_id] = nm;
    all.push({ id: Number(p.periph_id), n: nm, r: String(p.room_name || ''), u: String(p.usage_name || ''), vt: String(p.value_type || ''), un: String(p.unit || '') });
  });
  // interrupteur virtuel recyclé : tenu par le serveur (oui d'octobre à avril) pour le sèche-serviettes
  n[TOWEL_P] = TOWEL_N; all.forEach((x) => { if (String(x.id) === TOWEL_P) x.n = TOWEL_N; });
  E.names = n; E.periphs = all; E.namesAt = Date.now();
  return n;
}
async function ewValues(ids) {
  const V = SD.eedVL = SD.eedVL || {};
  for (const id of ids) {
    if (V[id] || !(Number(id) > 0)) continue;
    try { const r = await eedomus('get', 'action=periph.value_list&periph_id=' + id); const m = {}; ((r.body && r.body.values) || []).forEach((v) => { m[v.value] = v.description; }); V[id] = m; } catch (e) { V[id] = {}; }
  }
  return V;
}
// macros d'un appareil (nom et étapes), gardées 1 jour : pour expliquer ce que fait une règle
async function ewMacroList(pid) {
  const E = SD.eedweb; E.mac = E.mac || {};
  const c = E.mac[pid]; if (c && c.at > Date.now() - 86400000) return c.list;
  let list = [];
  try { const j = JSON.parse(ewDec(await ewGet('macro_select.php?macro_controller_module_id=' + pid))); list = (j.macros || []).map((m) => ({ id: String(m.macro_id), n: String(m.name || ''), d: (m.detail || []).map((x) => [Number(x[0]) || 0, String(x[1] || ''), String(x[3] == null ? '' : x[3])]) })); } catch (e) { if (c) return c.list; }
  E.mac[pid] = { at: Date.now(), list };
  const ks = Object.keys(E.mac); if (ks.length > 150) ks.sort((x, y) => E.mac[x].at - E.mac[y].at).slice(0, ks.length - 150).forEach((k) => { delete E.mac[k]; });
  return list;
}
// condition « inférieur / supérieur à » sur une liste de valeurs : les valeurs qui la remplissent (ex. Couché ou Se couche)
function ewMatch(m, op, t) {
  if (!m || (op !== '<' && op !== '>' && op !== '!=') || !isFinite(Number(t))) return null;
  const ks = Object.keys(m).filter((k) => isFinite(Number(k)) && (op === '<' ? Number(k) < Number(t) : op === '>' ? Number(k) > Number(t) : String(k) !== String(t)));
  return ks.length && ks.length < Object.keys(m).length ? ks.sort((x, y) => Number(x) - Number(y)).map((k) => m[k]) : null;
}
async function ewRule(id) {
  const t = await ewGet('rules_select.php?rule_id=' + id);
  const names = await ewNames();
  const crit = ewArr(t, 'criteria_list'), act = ewArr(t, 'action_list'), cron = ewArr(t, 'cron_list');
  const ids = crit.map((c) => String(c.controller_module_id)).concat(act.map((a) => String(a.controller_module_id)));
  const V = await ewValues(ids.filter((x, i) => ids.indexOf(x) === i));
  const vt = (pid, v) => { const m = V[pid] || {}; return m[v] !== undefined ? m[v] : null; };
  return {
    id: Number(id), type: ewStr(t, 'rule_type_id'), group: ewGroupOf(t), name: ewStr(t, 'name'), active: ewStr(t, 'active') === '1', retrigger: Number(ewStr(t, 'retrigger_delay')) || 0, last: ewStr(t, 'last_exec'),
    notif: !!(ewStr(t, 'push_to') || ewStr(t, 'sms_to') || ewStr(t, 'mail_to')),
    cron: (ewStr(t, 'cron') === '1' ? cron : []).map((c) => ({ d: Number(c.day_of_week), h: Number(c.hour), m: Number(c.minute) })),
    crit: crit.map((c) => ({ p: Number(c.controller_module_id), pn: names[c.controller_module_id] || ('appareil ' + c.controller_module_id), op: c.criteria, t: c.target, tt: vt(String(c.controller_module_id), c.target), tm: ewMatch(V[String(c.controller_module_id)], c.criteria, c.target), k: c.type || 'e', o: c.operation || 'AND', vt: c.value_type || 'list' })),
    act: await Promise.all(act.map(async (a) => {
      const pid = String(a.controller_module_id), v = String(a.action), o = { p: Number(pid), pn: names[pid] || ('appareil ' + pid), v: a.action, vt: /^macro/.test(v) ? null : vt(pid, a.action), macro: /^macro/.test(v) };
      const m = v.match(/^macro[|]([0-9]+)$/);
      if (m && m[1] !== '0') {
        try {
          const mc = (await ewMacroList(pid)).find((x) => x.id === m[1]);
          if (mc) {
            if (!V[pid]) Object.assign(V, await ewValues([pid]));
            const U = { sec: 's', min: 'min', heu: 'h', jou: 'j' };
            o.mname = mc.n; o.steps = mc.d.map((x) => ({ w: x[0] ? x[0] + ' ' + (U[x[1]] || x[1]) : '', v: vt(pid, x[2]) != null ? vt(pid, x[2]) : x[2] }));
          }
        } catch (e) {}
      }
      return o;
    })),
  };
}
function ewGroupOf(t) { const m = t.match(/"controller_rule_group_id"[ ]*:[ ]*"?([0-9]+)/); return m ? Number(m[1]) : 0; }
// groupes de règles (liste du site, gardée 1 h)
function ewGroups(t) {
  const i = t.indexOf('controller_rule_group:'); if (i < 0) return null;
  const j = t.indexOf('[', i); let d = 0, e = j;
  for (; e < t.length; e++) { const ch = t.charAt(e); if (ch === '[') d++; else if (ch === ']') { d--; if (!d) break; } }
  try { return JSON.parse(t.slice(j, e + 1)).map((g) => ({ id: Number(g[0]), n: String(g[1]) })); } catch (x) { return null; }
}
// formulaire d'enregistrement : même format que le bouton Enregistrer du site (vérifié champ par champ)
function ewSelParse(t) {
  const g = (k) => ewStr(t, k);
  return { id: g('rule_id'), type: g('rule_type_id'), web: g('alert_web') === '1', audio: g('alert_audio') === '1', camera: g('mail_camera') === '1',
    to: { mail: g('mail_to'), sms: g('sms_to'), voice: g('voice_to'), push: g('push_to') }, subject: g('mail_subject'), body: g('mail_body') };
}
function ewFormBody(S, R) {
  const bq = String.fromCharCode(96), F = [];
  const add = (k, v) => F.push(encodeURIComponent(k) + '=' + encodeURIComponent(v == null ? '' : String(v)));
  add('name', R.name); add('rule_id', S.id || '-1');
  if (R.active) add('active', 'on');
  add('controller_rule_group_id', R.group); add('retrigger_delay', R.retrigger);
  if (R.cron.length) { add('prog_cron-checkbox', 'on'); R.cron.forEach((c, i) => { add('day_of_week[' + i + ']', c.d); add('hour[' + i + ']', c.h); add('minute[' + i + ']', c.m); }); }
  if (R.crit.length) {
    add('prog_criteria_-checkbox', 'on');
    R.crit.forEach((c, i) => {
      add('operation[' + i + ']', i && c.o === 'OR' ? 'OR' : 'AND'); add('criteria_offset[' + i + ']', ''); add('criteria_controller_module_id[' + i + ']', c.p);
      add('type[' + i + ']', c.k); add('criteria[' + i + ']', c.op);
      if (c.vt === 'list') { add('target_v[' + i + ']', c.t); add('filter_source_id[' + i + ']', 0); } else add('target[' + i + ']', c.t);
      add('criteria_order_by[' + i + ']', i);
    });
  }
  if (R.act.length) { add('prog_action_-checkbox', 'on'); R.act.forEach((a, i) => { add('action_offset[' + i + ']', ''); add('action_controller_module_id[' + i + ']', a.p); add('action[' + i + ']', a.v); add('action_order_by[' + i + ']', i); }); }
  const T = S.to || {};
  if (T.mail || T.sms || T.voice || T.push) {
    add('alert_notif-checkbox', 'on');
    if (S.web) add('alert_web', 'on');
    ['mail', 'sms', 'voice', 'push'].forEach((k) => String(T[k] || '').split(/[,;]/).filter(Boolean).forEach((u) => add(k + '_to[' + bq + u + bq + ']', 'on')));
    if (S.audio) add('alert_audio', 'on');
    if (S.camera) add('mail_camera', 'on');
    add('mail_subject', S.subject); add('mail_body', S.body);
  }
  return F.join('&');
}
// enregistre une règle (modifiée ou nouvelle) après vérification de chaque champ
const EW_OPS = ['==', '!=', '>', '<', '>=', '<='], EW_TYPES = ['e', 'u', 'd', 'c', 'i'], EW_RETRIG = ['0', '5', '30', '60', '300', '600', '1800', '3600', '7200', '43200', '86400', '604800', '2592000', '15768000', '-1'];
async function ewSave(b) {
  const E = SD.eedweb; if (!E || !E.user) throw fail(400, 'no_account');
  await ewNames();
  const P = {}; (E.periphs || []).forEach((p) => { P[p.id] = p; });
  const id = Math.round(Number(b.id) || 0);
  let S = { id: '-1', to: {} }, old = { act: [] };
  if (id > 0) {
    const t = await ewGet('rules_select.php?rule_id=' + id);
    S = ewSelParse(t);
    if (String(S.id) !== String(id)) throw fail(404, 'rule_not_found');
    if (S.type !== '1') throw fail(403, 'rule_menu', 'règle de menu : à modifier dans eedomus');
    old = { act: ewArr(t, 'action_list') };
  }
  const str = (v, n) => String(v == null ? '' : v).replace(/[ ]+/g, ' ').trim().slice(0, n);
  const name = str(b.name, 80); if (!name) throw fail(400, 'bad_name');
  const retrigger = EW_RETRIG.includes(String(b.retrigger)) ? String(b.retrigger) : '0';
  const okP = (p) => { p = Math.round(Number(p) || 0); if (!P[p]) throw fail(400, 'bad_periph', String(p)); return p; };
  const cron = [].concat(b.cron || []).slice(0, 30).map((c) => {
    const d = Math.round(Number(c.d)), h = Math.round(Number(c.h)), m = Math.round(Number(c.m));
    if (!(d >= -1 && d <= 7 && h >= -1 && h <= 23 && m >= -1 && m <= 59)) throw fail(400, 'bad_cron');
    return { d, h, m };
  });
  const crit = [].concat(b.crit || []).slice(0, 30).map((c) => {
    const p = okP(c.p);
    // « n'a pas changé depuis N minutes » : type a, opérateur ch, durée parmi celles du site
    if (c.k === 'a') { if (c.op !== 'ch' || !['1', '5', '10', '15', '30', '60', '120', '720', '1440'].includes(String(c.t))) throw fail(400, 'bad_crit'); }
    else if (!EW_OPS.includes(c.op) || !EW_TYPES.includes(c.k)) throw fail(400, 'bad_crit');
    return { p, op: c.op, k: c.k, o: c.o === 'OR' ? 'OR' : 'AND', t: str(c.t, 60), vt: P[p].vt === 'list' ? 'list' : P[p].vt || 'float' };
  });
  const act = [].concat(b.act || []).slice(0, 30).map((a) => {
    const p = okP(a.p), v = str(a.v, 60);
    // une macro ne peut être que gardée telle quelle (elle se règle dans eedomus)
    if (/^macro/.test(v) && !/^macro[|][0-9]+$/.test(v)) throw fail(400, 'bad_macro');
    return { p, v };
  });
  if (!act.length) throw fail(400, 'no_action');
  const group = Math.round(Number(b.group) || 0);
  const form = ewFormBody(S, { name, active: b.active !== false, retrigger, group, cron, crit, act });
  let r = null;
  for (let i = 0; i < 2; i++) {
    const jar = E.jar && E.jarAt > Date.now() - 15 * 60000 ? E.jar : await ewLogin(E);
    r = await ewHttp(jar, 'POST', 'rule_save.php', form);
    if (r.status === 200 && /"success"[ ]*:[ ]*true/.test(r.text)) break;
    E.jar = null;
    if (r.status === 200 && /"success"[ ]*:[ ]*false/.test(r.text)) { const m = r.text.match(/"msg"[ ]*:[ ]*"([^"]*)"/); throw fail(400, 'save_refused', m ? m[1].replace(/<[^>]*>/g, '').slice(0, 160) : ''); }
  }
  const m = r && r.text.match(/rule_id"?[ ]*:[ ]*"?([0-9]+)/);
  if (!m) throw fail(502, 'save_failed');
  E.listAt = 0;
  return Number(m[1]);
}
// règles de menu : ce sont les « actions associées » de chaque valeur d'un appareil (onglet Valeurs du site).
// eedomus enregistre toute la liste des valeurs d'un coup : on renvoie tout à l'identique sauf les actions de la valeur choisie.
function ewDec(t) { const u = Buffer.from(t, 'latin1').toString('utf8'); return u.indexOf(String.fromCharCode(65533)) >= 0 ? t : u; }
function ewHp(h) { try { const a = JSON.parse(String(h || '') || '[]'); return Array.isArray(a) ? a.filter((x) => Array.isArray(x) && x.length >= 2) : []; } catch (e) { return []; } }
async function ewMenuRaw(pid) {
  const j = JSON.parse(ewDec(await ewGet('json/icon_periph_show.php?controller_module_id=' + pid)));
  if (!j || !Array.isArray(j.value)) throw fail(502, 'menu_unreadable');
  return j;
}
// une valeur dont la règle de menu a été supprimée garde ses actions dans eedomus, mais elles ne tournent plus
function ewMenuLive(list, pn) {
  const sp = (t) => String(t || '').replace(/[ ]+/g, ' ').trim(), g = '[' + sp(pn) + ']';
  const mine = list.filter((x) => sp(x.g) === g);
  return (state) => mine.some((x) => sp(x.n) === sp(state));
}
async function ewMenu(pid) {
  const j = await ewMenuRaw(pid), names = await ewNames();
  const ids = []; j.value.forEach((r) => ewHp(r.http_params).forEach((a) => { const k = String(a[0]); if (Number(k) > 0 && ids.indexOf(k) < 0) ids.push(k); }));
  const V = await ewValues(ids);
  const vt = (p, v) => { const m = V[p] || {}; return m[v] !== undefined ? m[v] : null; };
  const live = ewMenuLive(await ewList(true), names[pid]);
  return { p: Number(pid), pn: names[pid] || ('appareil ' + pid), canAct: j.allow_action == 1, http: j.has_http == 1,
    values: j.value.map((r) => ({ v: String(r.value), s: String(r.state || ''), live: live(r.state), act: ewHp(r.http_params).map((a) => {
      const p = Number(a[0]), v = String(a[1]), mac = /^macro/.test(v);
      return { p, pn: p > 0 ? (names[p] || ('appareil ' + p)) : 'appareil supprimé', v, vt: mac ? null : vt(String(p), v), macro: mac, dead: !(p > 0 && names[p]) };
    }) })) };
}
async function ewMenuSave(b) {
  const E = SD.eedweb; if (!E || !E.user) throw fail(400, 'no_account');
  const pid = Math.round(Number(b.p) || 0); if (!(pid > 0)) throw fail(400, 'bad_periph');
  await ewNames();
  const P = {}; (E.periphs || []).forEach((p) => { P[p.id] = p; });
  const j = await ewMenuRaw(pid);
  // capteur à liste de valeurs (ex. détection DHCP : une adresse → une action) : modifiable si demandé explicitement
  if (j.has_http == 1 || (j.allow_action != 1 && !b.sensor)) throw fail(403, 'menu_locked', 'cet appareil ne se modifie pas ici');
  // valeurs à retirer de la liste (ex. ancienne adresse d'un téléphone)
  const drop = [].concat(b.drop || []).map(String);
  if (drop.indexOf(String(b.v)) >= 0) throw fail(400, 'bad_drop');
  j.value = j.value.filter((r) => drop.indexOf(String(r.value)) < 0);
  const row = j.value.find((r) => String(r.value) === String(b.v));
  if (!row) throw fail(404, 'value_not_found');
  // une macro ne peut qu'être gardée telle quelle : elle doit déjà exister dans ce menu pour le même appareil
  const had = []; j.value.forEach((r) => ewHp(r.http_params).forEach((a) => had.push(String(a[0]) + '|' + String(a[1]))));
  const act = [].concat(b.act || []).slice(0, 30).map((a) => {
    const p = Math.round(Number(a.p) || 0), v = String(a.v == null ? '' : a.v).replace(/[ ]+/g, ' ').trim().slice(0, 120);
    if (!P[p]) throw fail(400, 'bad_periph', String(p));
    if (!v) throw fail(400, 'bad_value');
    if (/^macro/.test(v) && had.indexOf(p + '|' + v) < 0) throw fail(400, 'bad_macro');
    return [p, v];
  });
  const hp = JSON.stringify(act);
  if (hp.length > 1024) throw fail(400, 'too_many');
  const bs = String.fromCharCode(92), nl = String.fromCharCode(10), cr = String.fromCharCode(13);
  const clean = (h) => String(h || '').replace(bs, '%5C').split(cr + nl).join('<br>').split(nl).join('<br>');
  // les valeurs dont la règle a été supprimée sont vidées : sinon eedomus pourrait recréer ces anciennes règles
  const live = ewMenuLive(await ewList(true), (await ewNames())[pid]);
  const F = [], add = (k, v) => F.push(encodeURIComponent(k) + '=' + encodeURIComponent(v == null ? '' : String(v)));
  j.value.forEach((r, i) => {
    add('value[' + i + ']', String(r.value).split("'").join('_'));
    add('mobile_action[' + i + ']', r.mobile_action == 1 || r.mobile_action === true ? 1 : 0);
    add('state_img[' + i + ']', r.state_img || 'default.png');
    add('state[' + i + ']', r.state || '');
    add('http_url[' + i + ']', r.http_url == null ? '' : r.http_url);
    add('http_type[' + i + ']', r.http_type || 'GET');
    add('http_params[' + i + ']', r === row ? hp : live(r.state) ? clean(r.http_params) : '[]');
  });
  const path = 'json/icon_value_update.php?controller_module_id=' + pid + '&show_hidden_value=false';
  let ok = false;
  for (let i = 0; i < 2 && !ok; i++) {
    const jar = E.jar && E.jarAt > Date.now() - 15 * 60000 ? E.jar : await ewLogin(E);
    const r = await ewHttp(jar, 'POST', path, F.join('&'));
    if (r.status === 200) { try { JSON.parse(ewDec(r.text)); ok = true; } catch (e) { E.jar = null; } } else E.jar = null;
  }
  if (!ok) throw fail(502, 'save_failed');
  // relecture : on vérifie que eedomus a bien gardé les nouvelles actions
  const after = await ewMenuRaw(pid), row2 = after.value.find((r) => String(r.value) === String(b.v));
  if (!row2 || JSON.stringify(ewHp(row2.http_params).map((a) => [Number(a[0]), String(a[1])])) !== hp) throw fail(502, 'save_not_applied');
  E.listAt = 0;
  return pid;
}
// texte d'une valeur de menu (ex. message Telegram) : remplace un morceau de texte, sans toucher au reste du menu ni aux actions
async function ewMenuLabel(b) {
  const E = SD.eedweb; if (!E || !E.user) throw fail(400, 'no_account');
  const pid = Math.round(Number(b.p) || 0); if (!(pid > 0)) throw fail(400, 'bad_periph');
  const from = String(b.from || ''), to = String(b.to == null ? '' : b.to);
  if (!from || from.length > 200 || to.length > 200 || (from + to).indexOf('[') >= 0 || (from + to).indexOf(']') >= 0) throw fail(400, 'bad_text');
  const j = await ewMenuRaw(pid);
  const row = j.value.find((r) => String(r.value) === String(b.v));
  if (!row) throw fail(404, 'value_not_found');
  const st = String(row.state || ''); if (st.indexOf(from) < 0) throw fail(404, 'text_not_found');
  const ns = st.split(from).join(to);
  const bs = String.fromCharCode(92), nl = String.fromCharCode(10), cr = String.fromCharCode(13);
  const clean = (h) => String(h || '').replace(bs, '%5C').split(cr + nl).join('<br>').split(nl).join('<br>');
  const F = [], add = (k, v) => F.push(encodeURIComponent(k) + '=' + encodeURIComponent(v == null ? '' : String(v)));
  j.value.forEach((r, i) => {
    add('value[' + i + ']', String(r.value).split("'").join('_'));
    add('mobile_action[' + i + ']', r.mobile_action == 1 || r.mobile_action === true ? 1 : 0);
    add('state_img[' + i + ']', r.state_img || 'default.png');
    add('state[' + i + ']', r === row ? ns : (r.state || ''));
    add('http_url[' + i + ']', r.http_url == null ? '' : r.http_url);
    add('http_type[' + i + ']', r.http_type || 'GET');
    add('http_params[' + i + ']', clean(r.http_params));
  });
  const path = 'json/icon_value_update.php?controller_module_id=' + pid + '&show_hidden_value=false';
  let ok = false;
  for (let i = 0; i < 2 && !ok; i++) {
    const jar = E.jar && E.jarAt > Date.now() - 15 * 60000 ? E.jar : await ewLogin(E);
    const r = await ewHttp(jar, 'POST', path, F.join('&'));
    if (r.status === 200) { try { JSON.parse(ewDec(r.text)); ok = true; } catch (e) { E.jar = null; } } else E.jar = null;
  }
  if (!ok) throw fail(502, 'save_failed');
  const after = await ewMenuRaw(pid), row2 = after.value.find((r) => String(r.value) === String(b.v));
  if (!row2 || String(row2.state) !== ns || after.value.length !== j.value.length) throw fail(502, 'save_not_applied');
  return { before: st, after: String(row2.state) };
}
async function ewToggle(ids, want) {
  const list = await ewList(true), todo = [];
  ids.forEach((id) => { const x = list.find((y) => String(y.id) === String(id)); if (x && !!x.a !== !!want) todo.push(x.id); });
  if (todo.length) await ewGet('json/rule_toggle.php?rule_list=' + todo.join(',') + ',');
  const after = await ewList(true);
  return { changed: todo, list: after };
}
// suppression définitive : seulement des règles déjà désactivées (sécurité), comme le bouton Supprimer du site
async function ewDelete(ids) {
  const list = await ewList(true), todo = [];
  ids.forEach((id) => { const x = list.find((y) => String(y.id) === String(id)); if (x && !x.a) todo.push(x.id); });
  for (const id of todo) await ewGet('rule_save.php?do=delete&rule_id=' + id);
  const after = await ewList(true);
  return { deleted: todo.filter((id) => !after.find((y) => y.id === id)), list: after };
}
// ---------------- Agenda (journées eedomus : travail / maison / absence) ----------------
// eedomus garde sa semaine type et toutes ses règles. Maison ajoute des exceptions (un jour, une période),
// écrites dans « Journée en cours » juste après minuit et dans « Journée de demain » (eedomus les relit pour ses règles).
const AG_TODAY = 828829, AG_TOMORROW = 828831;
function agDate(off) { const p = parisParts(new Date(Date.now() + (off || 0) * 86400000)); return p.year + '-' + p.month + '-' + p.day; }
function agDow(day) { return (new Date(day + 'T12:00:00Z').getUTCDay() + 6) % 7; } // 0 = lundi
function agFor(day, per) { let t = null; (per || (SD.agenda || {}).per || []).forEach((x) => { if (x.from <= day && day <= x.to) t = x.type; }); return t; }
function agType(txt) { txt = String(txt || ''); return /travail/i.test(txt) ? 1 : /maison/i.test(txt) ? 2 : /absence/i.test(txt) ? 3 : null; }
// semaine type d'eedomus, retrouvée dans l'historique de « Journée en cours » (9 semaines, jours d'exception Maison exclus)
async function agWeek(force) {
  const A = SD.agenda = SD.agenda || { per: [] };
  if (!force && A.week && A.weekAt > Date.now() - 12 * 3600000) return A.week;
  const r = await eedomus('get', 'action=periph.history&periph_id=' + AG_TODAY + '&start_date=' + encodeURIComponent(agDate(-64) + ' 00:00:00') + '&end_date=' + encodeURIComponent(agDate(1) + ' 00:00:00'));
  const h = ((r.body && r.body.history) || []).map((x) => ({ t: agType(x[0]), d: String(x[1]) })).filter((x) => x.t).sort((a, b) => (a.d < b.d ? -1 : 1));
  const cnt = [0, 1, 2, 3, 4, 5, 6].map(() => ({}));
  for (let i = -63; i <= 0; i++) {
    const day = agDate(i); if (agFor(day)) continue;
    let v = null; h.forEach((x) => { if (x.d <= day + ' 00:05:00') v = x.t; });
    if (v) { const c = cnt[agDow(day)]; c[v] = (c[v] || 0) + 1; }
  }
  const week = cnt.map((c) => { let best = null; Object.keys(c).forEach((k) => { if (best === null || c[k] > c[best]) best = k; }); return best ? Number(best) : null; });
  if (week.some((x) => x)) { A.week = week; A.weekAt = Date.now(); }
  return A.week || week;
}
async function agCur(force) {
  const A = SD.agenda = SD.agenda || { per: [] };
  if (!force && A.cur && A.curAt > Date.now() - 60000 && A.cur.day === agDate(0)) return A.cur;
  const r = await eedomus('get', 'action=periph.caract&periph_id=' + AG_TODAY + ',' + AG_TOMORROW);
  const b = [].concat(r.body || []), g = (id) => { const x = b.find((y) => String(y.periph_id) === String(id)); return x ? Number(x.last_value) || null : null; };
  A.cur = { day: agDate(0), today: g(AG_TODAY), tomorrow: g(AG_TOMORROW) }; A.curAt = Date.now();
  return A.cur;
}
async function agWrite(off, type) {
  const A = SD.agenda;
  await eedomus('set', 'action=periph.value&periph_id=' + (off ? AG_TOMORROW : AG_TODAY) + '&value=' + type);
  A.done = A.done || {}; A.done[off + agDate(off)] = { at: Date.now() };
  A.curAt = 0;
  A.log = [{ date: localNow(), day: agDate(off), type }].concat(A.log || []).slice(0, 30);
}
// minuterie : écrit l'exception du jour et du lendemain, puis vérifie une fois 5 min après ; ensuite on laisse eedomus
// (un changement fait à la main dans eedomus n'est pas combattu)
async function agendaWatch() {
  const A = SD.agenda; if (!A || !(A.per || []).length) return;
  const p = parisParts(); if (p.hour === '00' && Number(p.minute) < 3) return; // eedomus change la journée à minuit : on passe juste après
  A.done = A.done || {};
  const keep = {};
  for (const off of [0, 1]) {
    const day = agDate(off), want = agFor(day), k = off + day, d = A.done[k];
    if (d) keep[k] = d;
    if (!want || (d && (!d.mid || Date.now() - d.at < 300000))) continue; // déjà fait (revérifié une seule fois si écrit juste après minuit)
    const c = await agCur(true), v = off ? c.tomorrow : c.today;
    if (v !== want) await agWrite(off, want);
    // 2e passage seulement après une écriture faite juste après minuit (eedomus peut encore réécrire sa journée) ; sinon on ne revient plus dessus
    const nearMidnight = p.hour === '00' && Number(p.minute) < 15;
    keep[k] = { at: Date.now(), mid: !d && nearMidnight };
  }
  A.done = keep;
}
function agClean(per) {
  const y = agDate(-1);
  return (Array.isArray(per) ? per : []).filter((x) => x && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(x.from) && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(x.to) && x.from <= x.to && [1, 2, 3].includes(Number(x.type)) && x.to >= y)
    .slice(-60).map((x) => ({ from: x.from, to: x.to, type: Number(x.type), name: String(x.name || '').slice(0, 40) }));
}
async function agReply() {
  const A = SD.agenda = SD.agenda || { per: [] };
  let cur = null, week = null;
  try { cur = await agCur(false); } catch (e) {}
  try { week = await agWeek(false); } catch (e) {}
  return reply(200, { ok: true, today: agDate(0), cur, week, per: A.per || [], at: A.setAt || 0, notes: A.notes || null, notesAt: A.notesAt || 0, log: (A.log || []).slice(0, 10) });
}
// ---------------- Météo (Open-Meteo, modèles Météo-France) ----------------
// Position : celle de la maison dans Netatmo, arrondie à ~1 km. Cache 10 min ; la minuterie rafraîchit toutes les 15 min.
function parisParts(d) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(d || new Date()).forEach((x) => { p[x.type] = x.value; });
  return p;
}
function meteoWhen(iso, today) {
  const day = iso.slice(0, 10), h = Number(iso.slice(11, 13)) + 'h';
  const t = new Date(today + 'T12:00:00Z'), d = new Date(day + 'T12:00:00Z'), diff = Math.round((d - t) / 86400000);
  const jours = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
  return (diff <= 0 ? 'aujourd’hui' : diff === 1 ? 'demain' : jours[d.getUTCDay()]) + ' vers ' + h;
}
// Pluie et vent des 7 derniers jours (même service météo), heure par heure jusqu'à maintenant ; gardé 30 min
async function meteoPast() {
  const M = SD.meteoPast = SD.meteoPast || {};
  if (M.data && M.at > Date.now() - 1800000) return M.data;
  const H = CFG.meteoPos ? {} : await ntHomes();
  const c = CFG.meteoPos ? [CFG.meteoPos.lon, CFG.meteoPos.lat] : H.heat && H.heat.coord;
  if (!c) throw fail(503, 'no_location');
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + c[1] + '&longitude=' + c[0] + '&timezone=Europe%2FParis&past_days=7&forecast_days=1' +
    '&hourly=precipitation,wind_speed_10m,wind_gusts_10m';
  const j = await helpers.httpRequest({ method: 'GET', url, json: true, timeout: 15000 });
  const P = parisParts(), nowIso = P.year + '-' + P.month + '-' + P.day + 'T' + P.hour + ':00';
  const hh = j.hourly || {}, r1 = (v) => (v == null ? null : Math.round(v * 10) / 10), r0 = (v) => (v == null ? null : Math.round(v));
  const hours = (hh.time || []).map((t, i) => [t, r1(hh.precipitation[i]), r0(hh.wind_speed_10m[i]), r0(hh.wind_gusts_10m[i])]).filter((x) => x[0] <= nowIso).slice(-168);
  // cumul par jour calculé sur les heures déjà passées (pas la prévision de la fin de journée)
  const by = {}; hours.forEach((x) => { const d = x[0].slice(0, 10); by[d] = (by[d] || 0) + (x[1] || 0); });
  const days = Object.keys(by).sort().slice(-7).map((d) => ({ d, mm: Math.round(by[d] * 10) / 10 }));
  M.data = { ok: true, hours, days }; M.at = Date.now();
  return M.data;
}
async function meteo(force) {
  const M = SD.meteo = SD.meteo || {};
  if (!force && M.data && M.at > Date.now() - 600000) return M.data;
  let H = CFG.meteoPos ? {} : await ntHomes();
  if (H.heat && H.heat.coord === undefined) { SD.ntHomes = null; H = await ntHomes(); }
  const c = CFG.meteoPos ? [CFG.meteoPos.lon, CFG.meteoPos.lat] : H.heat && H.heat.coord;
  if (!c) throw fail(503, 'no_location');
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + c[1] + '&longitude=' + c[0] + '&timezone=Europe%2FParis&forecast_days=5' +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m,pressure_msl,is_day' +
    '&minutely_15=precipitation&forecast_minutely_15=16' +
    '&hourly=temperature_2m,precipitation_probability,precipitation,snowfall,weather_code,wind_speed_10m,wind_gusts_10m,is_day&forecast_hours=96' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,sunrise,sunset';
  // Modèle choisi automatiquement par Open-Meteo (« best match ») : comparé le 22/11/2026 à la station officielle
  // de l'aéroport voisin sur 7 jours, il est aussi juste que Météo-France seul (0,53° contre 0,51° d'écart moyen),
  // sans tendance à sous-estimer, avec moins de grosses erreurs, et il donne la probabilité de pluie et 5 jours.
  const j = await helpers.httpRequest({ method: 'GET', url, json: true, timeout: 15000 });
  const P = parisParts(), nowIso = P.year + '-' + P.month + '-' + P.day + 'T' + P.hour + ':' + P.minute, today = nowIso.slice(0, 10);
  const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10), r0 = (v) => (v == null ? null : Math.round(v));
  const cu = j.current || {}, hh = j.hourly || {}, dd = j.daily || {}, mm = j.minutely_15 || {};
  const now = { t: r1(cu.temperature_2m), feel: r1(cu.apparent_temperature), hum: r0(cu.relative_humidity_2m), rain: r1(cu.precipitation), code: cu.weather_code, wind: r0(cu.wind_speed_10m), gust: r0(cu.wind_gusts_10m), dir: r0(cu.wind_direction_10m), press: r0(cu.pressure_msl), day: cu.is_day ? 1 : 0, time: cu.time };
  const hours = (hh.time || []).map((t, i) => ({ t: t, temp: r1(hh.temperature_2m[i]), prob: hh.precipitation_probability ? hh.precipitation_probability[i] : null, mm: r1(hh.precipitation[i]), code: hh.weather_code[i], snow: hh.snowfall ? r1(hh.snowfall[i]) : null, wind: r0(hh.wind_speed_10m[i]), gust: r0(hh.wind_gusts_10m[i]), day: hh.is_day ? hh.is_day[i] : 1 }))
    .filter((x) => x.t.slice(0, 13) >= nowIso.slice(0, 13));
  const days = (dd.time || []).map((t, i) => ({ d: t, code: dd.weather_code[i], min: r1(dd.temperature_2m_min[i]), max: r1(dd.temperature_2m_max[i]), mm: r1(dd.precipitation_sum[i]), prob: dd.precipitation_probability_max ? dd.precipitation_probability_max[i] : null, wind: r0(dd.wind_speed_10m_max[i]), gust: r0(dd.wind_gusts_10m_max[i]), rise: String(dd.sunrise[i] || '').slice(11, 16), set: String(dd.sunset[i] || '').slice(11, 16) }));
  const alerts = [];
  // pluie dans les 3 prochaines heures (pas de 15 min)
  const slot = nowIso.slice(0, 14) + String(Math.floor(Number(P.minute) / 15) * 15).padStart(2, '0');
  const q = (mm.time || []).map((t, i) => ({ t: t, v: mm.precipitation[i] || 0 })).filter((x) => x.t >= slot).slice(0, 12);
  const wi = q.findIndex((x) => x.v >= 0.1);
  if (wi >= 0) {
    let end = wi, tot = 0; while (end < q.length && q[end].v >= 0.1) { tot += q[end].v; end++; }
    const mins = Math.max(0, Math.round((new Date(q[wi].t + ':00Z') - new Date(nowIso + ':00Z')) / 60000));
    const fin = end < q.length ? q[end].t.slice(11, 16).replace(':', 'h') : null;
    alerts.push({ type: 'rain', title: mins <= 5 ? 'Il pleut' : 'Pluie dans ' + mins + ' min', text: 'Environ ' + String(Math.max(0.1, Math.round(tot * 10) / 10)).replace('.', ',') + ' mm' + (fin ? ' jusqu’à ' + fin : ' (et plus)') + ' · pense au linge et à la pergola' });
  }
  // rafales de plus de 70 km/h dans les 4 jours
  const gh = hours.filter((x) => x.gust > 70);
  if (gh.length) {
    const mx = gh.reduce((m, x) => (x.gust > m.gust ? x : m), gh[0]);
    alerts.push({ type: 'wind', title: 'Rafales à ' + mx.gust + ' km/h ' + meteoWhen(mx.t, today), text: 'Replier la pergola et bien fermer le dôme de la piscine' + (gh[0].t !== mx.t ? ' (dès ' + meteoWhen(gh[0].t, today) + ')' : ''), key: gh[0].t.slice(0, 10), gust: mx.gust, first: gh[0].t });
  }
  // avis de tempête : rafales d'au moins 80 km/h, ou orage, dans les 4 jours
  const th = hours.filter((x) => x.gust >= 80 || (x.code >= 95 && x.code <= 99));
  if (th.length) {
    const mx = th.reduce((m, x) => (x.gust > m.gust ? x : m), th[0]), orage = th.some((x) => x.code >= 95);
    alerts.push({ type: 'storm', title: (mx.gust >= 80 ? 'Tempête : rafales à ' + mx.gust + ' km/h ' : 'Orage ') + meteoWhen(mx.gust >= 80 ? mx.t : th[0].t, today),
      text: (orage && mx.gust >= 80 ? 'Avec orage · ' : '') + 'Replier la pergola, fermer le dôme de la piscine, rentrer ce qui peut s’envoler' + (th[0].t !== mx.t ? ' (dès ' + meteoWhen(th[0].t, today) + ')' : ''),
      key: th[0].t.slice(0, 13), first: th[0].t, gust: mx.gust });
  }
  // neige dans les 4 jours (quantité prévue, ou temps « neige » : codes 71 à 77, 85, 86)
  const sh = hours.filter((x) => (x.snow || 0) >= 0.1 || (x.code >= 71 && x.code <= 77) || x.code === 85 || x.code === 86);
  if (sh.length) {
    let cm = 0; sh.forEach((x) => { cm += x.snow || 0; });
    alerts.push({ type: 'snow', title: 'Neige ' + meteoWhen(sh[0].t, today), text: (cm >= 0.5 ? 'Environ ' + String(Math.round(cm * 10) / 10).replace('.', ',') + ' cm · ' : '') + 'Prévoir la voiture et le chemin, protéger les plantes',
      key: sh[0].t.slice(0, 13), first: sh[0].t, cm: Math.round(cm * 10) / 10 });
  }
  // gel dans les 4 jours
  const fh = hours.filter((x) => x.temp != null && x.temp <= 0);
  if (fh.length) {
    const mn = fh.reduce((m, x) => (x.temp < m.temp ? x : m), fh[0]);
    alerts.push({ type: 'frost', title: 'Gel possible ' + meteoWhen(mn.t, today) + ' (' + String(mn.temp).replace('.', ',') + '°)', text: 'Vérifier la protection hors-gel de la piscine' });
  }
  M.data = { ok: true, at: Date.now(), now: now, hours: hours.slice(0, 24), days: days, alerts: alerts, src: 'Open-Meteo (Météo-France, DWD, ECMWF…)', place: CFG.meteoPos ? CFG.meteoPos.name : null };
  M.at = Date.now();
  return M.data;
}
// Historique de la température extérieure sur une période (heure de Paris, « AAAA-MM-JJ HH:MM ») :
// sonde de la pergola (eedomus) jusqu'au 22/11/2026 11:30, puis la météo locale (Open-Meteo, modèle choisi automatiquement).
// Au-delà de 40 jours : une moyenne par jour, pour garder une courbe lisible.
const OUT_SENSOR = '3227865', OUT_CUT = '2026-11-22 11:30';
async function outHist(from, to) {
  const ok = (v) => typeof v === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$/.test(v);
  if (!ok(from) || !ok(to) || from >= to) throw fail(400, 'bad_range');
  SD.outh = SD.outh || {};
  const key = from + '|' + to, c = SD.outh[key];
  if (c && c.at > Date.now() - (c.data.partial ? 30000 : to < OUT_CUT ? 86400000 : 900000)) return c.data;
  let pts = [], partial = false;
  if (from < OUT_CUT) {
    // eedomus limite les demandes rapprochées : en cas d'échec, on réessaie une fois après une courte pause
    const ask = () => eedomus('get', 'action=periph.history&periph_id=' + OUT_SENSOR + '&start_date=' + encodeURIComponent(from + ':00') + '&end_date=' + encodeURIComponent((to < OUT_CUT ? to : OUT_CUT) + ':00'));
    let r = null; try { r = await ask(); } catch (e) { r = null; }
    if (!r || r.success !== 1) { await new Promise((ok) => setTimeout(ok, 800)); try { r = await ask(); } catch (e) { r = null; } }
    if (!r || r.success !== 1) partial = true;
    const list = r && r.success === 1 ? ((r.body && (r.body.history || r.body)) || []) : [];
    (Array.isArray(list) ? list : []).forEach((x) => { const v = Number(x[0]), d = String(x[1] || '').slice(0, 16); if (d && !isNaN(v) && d < OUT_CUT) pts.push([d, v]); });
  }
  if (to > OUT_CUT) {
    let H = CFG.meteoPos ? {} : await ntHomes();
    const co = CFG.meteoPos ? [CFG.meteoPos.lon, CFG.meteoPos.lat] : H.heat && H.heat.coord;
    if (co) {
      const P = parisParts(), today = P.year + '-' + P.month + '-' + P.day, nowS = today + ' ' + P.hour + ':' + P.minute;
      const a = (from > OUT_CUT ? from : OUT_CUT).slice(0, 10), b = to.slice(0, 10) < today ? to.slice(0, 10) : today;
      // moins de 80 jours : prévisions récentes ; plus ancien : archive des prévisions
      const recent = (Date.now() - new Date(a + 'T12:00:00Z').getTime()) < 80 * 86400000;
      const host = recent ? 'https://api.open-meteo.com' : 'https://historical-forecast-api.open-meteo.com';
      const j = await helpers.httpRequest({ method: 'GET', url: host + '/v1/forecast?latitude=' + co[1] + '&longitude=' + co[0] + '&timezone=Europe%2FParis&start_date=' + a + '&end_date=' + b + '&hourly=temperature_2m', json: true, timeout: 20000 });
      const hh = j.hourly || {};
      (hh.time || []).forEach((t, i) => { const d = t.slice(0, 10) + ' ' + t.slice(11, 16), v = hh.temperature_2m[i]; if (v != null && d >= OUT_CUT && d >= from && d <= to && d <= nowS) pts.push([d, Math.round(v * 10) / 10]); });
    }
  }
  pts.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  const days = (new Date(to.slice(0, 10) + 'T12:00:00Z') - new Date(from.slice(0, 10) + 'T12:00:00Z')) / 86400000;
  if (days > 40) {
    const g = {}, order = [];
    pts.forEach((p) => { const k = p[0].slice(0, 10); if (!g[k]) { g[k] = [0, 0]; order.push(k); } g[k][0] += p[1]; g[k][1]++; });
    pts = order.map((k) => [k + ' 12:00', Math.round(g[k][0] / g[k][1] * 10) / 10]);
  }
  const data = { ok: true, daily: days > 40, points: pts, partial: partial };
  SD.outh[key] = { at: Date.now(), data };
  const ks = Object.keys(SD.outh).sort((x, y) => SD.outh[y].at - SD.outh[x].at);
  ks.slice(12).forEach((k) => { delete SD.outh[k]; });
  return data;
}
// Minuterie : prévisions rafraîchies toutes les 15 min ; notification une fois par épisode de rafales (plus de 70 km/h)
// Alerte du matin (jours de semaine, entre 7h30 et 8h) : gel (2° ou moins dehors, maintenant ou avant 9h) et neige prévue dans la journée.
// Une seule notification par jour, envoyée dès que la météo est disponible dans ce créneau.
const SNOW = [71, 73, 75, 77, 85, 86];
async function morningCheck(d) {
  const M = SD.meteo, P = parisParts(), today = P.year + '-' + P.month + '-' + P.day;
  const wd = new Date(Date.UTC(+P.year, +P.month - 1, +P.day)).getUTCDay(), hm = P.hour + ':' + P.minute;
  if (wd === 0 || wd === 6 || hm < '07:30' || hm >= '08:00' || M.morningDay === today || !d || !d.now) return;
  M.morningDay = today;
  const fr = (v) => String(v).replace('.', ',');
  const soon = (d.hours || []).filter((x) => x.t.slice(0, 10) === today && x.t.slice(11, 13) <= '09');
  const tmin = Math.min.apply(null, [d.now.t].concat(soon.map((x) => x.temp)).filter((v) => v != null));
  const snow = (d.hours || []).filter((x) => x.t.slice(0, 10) === today && SNOW.indexOf(Number(x.code)) >= 0);
  const parts = [];
  if (tmin <= 2) parts.push(tmin <= 0 ? 'Gel : ' + fr(tmin) + '° dehors' : 'Risque de gel : ' + fr(tmin) + '° dehors');
  if (snow.length) parts.push('Neige prévue ' + (snow[0].t.slice(11, 13) <= P.hour ? 'ce matin' : 'dès ' + Number(snow[0].t.slice(11, 13)) + 'h'));
  if (!parts.length) return;
  await pushNotify({ tag: 'morning', title: (snow.length ? '🌨️ ' : '❄️ ') + parts.join(' · '),
    body: 'Prévoir du temps pour dégivrer la voiture' + (snow.length ? ' et prudence sur la route' : '') + ' (il fait ' + fr(d.now.t) + '° maintenant)' });
}
// ---- Trajet du matin vers le travail (TomTom : temps de trajet avec le trafic du moment, accidents, travaux, fermetures) ----
// Clé TomTom et adresses gardées ici, jamais dans le dépôt ; l'iPhone en garde une copie et la renvoie si elle se perd.
// Lundi, mardi et jeudi : aller contrôlé à 7h15, 7h30 et 7h50, retour à 17h45, 18h et 18h10. Alerte seulement s'il y a un problème (sur les iPhone qui l'ont demandée).
const ROUTE_CAT = { 1: 'Accident', 2: 'Brouillard', 3: 'Danger', 4: 'Pluie', 5: 'Verglas', 6: 'Bouchon', 7: 'Voie fermée', 8: 'Route fermée', 9: 'Travaux', 10: 'Vent', 11: 'Inondation', 14: 'Véhicule en panne' };
function routeDist(a, b) { const k = Math.cos(a[1] * Math.PI / 180); return Math.hypot((a[0] - b[0]) * 111320 * k, (a[1] - b[1]) * 110540); }
async function routeStatus(rev) {
  const R = SD.route || {}, RC = CFG.route;
  if (!R.key || !R.from || !R.to) return null;
  const q = 'key=' + encodeURIComponent(R.key);
  const A = rev ? R.to : R.from, B = rev ? R.from : R.to;
  const j = await helpers.httpRequest({ method: 'GET', url: 'https://api.tomtom.com/routing/1/calculateRoute/' + A.lat + ',' + A.lon + ':' + B.lat + ',' + B.lon +
    '/json?' + q + '&traffic=true&travelMode=car&routeType=fastest&sectionType=traffic&language=fr-FR', json: true, timeout: 20000 });
  const r = (j.routes || [])[0]; if (!r) throw new Error('no_route');
  const s = r.summary || {}, pts = [];
  (r.legs || []).forEach((l) => (l.points || []).forEach((p) => pts.push([p.longitude, p.latitude])));
  let x0 = 180, x1 = -180, y0 = 90, y1 = -90;
  pts.forEach((p) => { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); });
  // incidents dans la zone du trajet, gardés s'ils touchent le trajet dans notre sens (ou ferment une des routes surveillées)
  const fields = '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description},from,to,delay,roadNumbers}}}';
  let inc = [];
  try {
    const k = await helpers.httpRequest({ method: 'GET', url: 'https://api.tomtom.com/traffic/services/5/incidentDetails?' + q + '&bbox=' + [x0 - 0.01, y0 - 0.01, x1 + 0.01, y1 + 0.01].map((v) => v.toFixed(5)).join(',') +
      '&fields=' + encodeURIComponent(fields) + '&language=fr-FR&timeValidityFilter=present', json: true, timeout: 20000 });
    inc = k.incidents || [];
  } catch (e) { inc = null; }
  const nInc = inc ? inc.length : -1; inc = inc || [];
  const near = (c) => { let b = 1e9, bi = -1; for (let i = 0; i < pts.length; i++) { const d = routeDist(c, pts[i]); if (d < b) { b = d; bi = i; } } return [b, bi]; };
  const items = [];
  inc.forEach((x) => {
    const p = x.properties || {}, g = x.geometry || {}, cat = Number(p.iconCategory);
    if (!ROUTE_CAT[cat] || [2, 4, 10].indexOf(cat) >= 0) return;
    const cs = g.type === 'Point' ? [g.coordinates] : (g.coordinates || []);
    if (!cs.length) return;
    const a = near(cs[0]), b = near(cs[cs.length - 1]);
    const roads = (p.roadNumbers || []).join('/'), watched = RC.roads.some((w) => (p.roadNumbers || []).indexOf(w) >= 0);
    // dans notre sens : l'incident commence avant de finir le long du trajet (l'autre chaussée est parcourue à l'envers)
    const onRoute = a[0] < 80 && b[0] < 80 && (cs.length < 2 || a[1] < b[1] || (a[1] === b[1] && routeDist(cs[0], cs[cs.length - 1]) < 200));
    if (!onRoute && !(cat === 8 && watched)) return;
    const ev = (p.events || [])[0] || {}, dl = Math.round((p.delay || 0) / 60);
    items.push({ id: String(p.id || '').slice(0, 60), cat, on: onRoute, delay: dl,
      txt: (roads ? roads + ' · ' : '') + (ev.description || ROUTE_CAT[cat]) + (p.from && p.to ? ' entre ' + p.from + ' et ' + p.to : '') + (dl >= 1 ? ' (+' + dl + ' min)' : '') + (onRoute ? '' : ' (sens à vérifier)') });
  });
  items.sort((u, v) => v.delay - u.delay);
  const travel = Math.round((s.travelTimeInSeconds || 0) / 60), delay = Math.round((s.trafficDelayInSeconds || 0) / 60);
  // alerte seulement pour un vrai problème : 10 min de retard ou plus au total, ou une route fermée sur le trajet.
  // Accidents, travaux, véhicules en panne sans gros retard sont seulement cités quand une alerte part.
  const bad = delay >= RC.delay || items.some((i) => i.cat === 8 && i.on);
  return { at: Date.now(), travel, usual: travel - delay, delay, km: Math.round((s.lengthInMeters || 0) / 100) / 10, items: items.slice(0, 6), bad, nInc };
}
async function routeNotify(item) {
  let n = 0;
  for (const k of Object.keys((SD.push && SD.push.subs) || {})) if (SD.push.subs[k].route) n += await pushNotify(item, k);
  return n;
}
async function routeWatch() {
  const R = SD.route, RC = CFG.route;
  if (!R || !R.key || !R.from || !R.to) return;
  const P = parisParts(), today = P.year + '-' + P.month + '-' + P.day, hm = P.hour + ':' + P.minute;
  const wd = new Date(Date.UTC(+P.year, +P.month - 1, +P.day)).getUTCDay();
  if (RC.days.indexOf(wd) < 0) return;
  const T = RC.trips.find((t) => hm >= t.checks[0] && hm < t.end);
  if (!T) return;
  const slot = T.checks.filter((c) => hm >= c).pop();
  R.t = R.t || {};
  const S = R.t[T.id] = (R.t[T.id] && R.t[T.id].day === today) ? R.t[T.id] : { day: today, slots: {}, alert: null };
  const sl = S.slots[slot] = S.slots[slot] || { n: 0 };
  if (sl.done || sl.n >= 3 || (sl.at && sl.at > Date.now() - 120000)) return; // 3 essais au plus par contrôle
  sl.n++; sl.at = Date.now();
  let st;
  try { st = await routeStatus(T.rev); } catch (e) { R.err = String(e.httpCode || (e.response && e.response.status) || e.message || e).slice(0, 80); return; }
  if (!st) return;
  sl.done = true; R.err = null; R[T.rev ? 'lastBack' : 'last'] = st;
  const ids = st.items.map((i) => i.id), A = S.alert, way = T.rev ? 'pour rentrer' : 'pour aller au travail';
  const fresh = A ? ids.filter((i) => A.ids.indexOf(i) < 0).length > 0 : true;
  const head = (T.rev ? 'Retour : ' : 'Aller : ') + st.travel + ' min de trajet au lieu de ' + st.usual + ' habituellement';
  if (st.bad && (!A || fresh || st.delay >= A.delay + 5)) {
    const top = st.items[0];
    const title = st.delay >= RC.delay ? '🚗 Bouchon : +' + st.delay + ' min ' + way : '🚧 ' + (top ? ROUTE_CAT[top.cat] + (top.on ? ' sur le trajet' : ' sur une route du trajet') : 'Problème sur le trajet') + ' ' + way;
    S.alert = { ids, delay: st.delay };
    await routeNotify({ tag: 'route', title, body: [head].concat(st.items.slice(0, 3).map((i) => i.txt)).join(' · ').slice(0, 300) });
  } else if (!st.bad && A) {
    S.alert = null;
    await routeNotify({ tag: 'route', title: '✅ Trajet dégagé ' + way, body: head });
  }
}
async function meteoWatch() {
  const M = SD.meteo = SD.meteo || {};
  try { if (M.data && M.at > Date.now() - 1200000) await morningCheck(M.data); } catch (e) {}
  if (M.at && M.at > Date.now() - 900000) return;
  if (M.tryAt && M.tryAt > Date.now() - 300000) return;
  M.tryAt = Date.now();
  const d = await meteo(true);
  try { await morningCheck(d); } catch (e) {}
  const dayOf = d.hours.length ? d.hours[0].t.slice(0, 10) : null;
  const near = (x) => x && x.first && (new Date(x.first + ':00Z') - new Date(d.now.time + ':00Z')) < 36 * 3600000; // on prévient au plus 36 h avant
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  // avis de tempête (une seule notification par épisode ; remplace alors celle du coup de vent)
  const st = (d.alerts || []).find((x) => x.type === 'storm');
  let stormNow = false;
  if (st && near(st)) {
    stormNow = true;
    // même épisode si une alerte est partie il y a moins de 24 h (la prévision décale souvent l'heure de début) ;
    // on ne renvoie que si les rafales prévues montent nettement (+15 km/h)
    if (!M.stormAt && M.stormKey) { M.stormAt = Date.now(); M.stormGust = st.gust || 0; } // épisode en cours avant cette règle
    const sameEp = M.stormAt && Date.now() - M.stormAt < 24 * 3600000 && !(st.gust >= (M.stormGust || 0) + 15);
    if (M.stormKey !== st.key && sameEp) M.stormKey = st.key;
    if (M.stormKey !== st.key) { M.stormKey = st.key; M.stormAt = Date.now(); M.stormGust = st.gust || 0; M.windKey = (((d.alerts || []).find((x) => x.type === 'wind')) || {}).key || M.windKey;
      await pushNotify({ tag: 'storm', title: '⚠️ ' + st.title, body: st.text }); }
  }
  // neige (une seule notification par épisode)
  const sn = (d.alerts || []).find((x) => x.type === 'snow');
  if (sn && near(sn) && M.snowKey !== sn.key && M.snowAt && Date.now() - M.snowAt < 24 * 3600000) M.snowKey = sn.key; // même épisode
  if (sn && near(sn) && M.snowKey !== sn.key) {
    M.snowKey = sn.key; M.snowAt = Date.now();
    await pushNotify({ tag: 'snow', title: '❄️ ' + sn.title, body: sn.text });
  }
  const w = (d.alerts || []).find((x) => x.type === 'wind');
  const soon = near(w) && !stormNow;
  if (w && soon && M.windKey !== w.key && M.windAt && Date.now() - M.windAt < 24 * 3600000) M.windKey = w.key; // même épisode
  if (w && soon && M.windKey !== w.key) {
    M.windKey = w.key; M.windAt = Date.now();
    const when = meteoWhen(w.first, d.hours.length ? d.hours[0].t.slice(0, 10) : w.key);
    await pushNotify({ tag: 'meteo', title: 'Rafales à ' + w.gust + ' km/h prévues', body: when.charAt(0).toUpperCase() + when.slice(1) + ' · replier la pergola et bien fermer le dôme de la piscine' });
  }
}
// ---------------- Détecteurs de fumée ----------------
// Lus toutes les 30 s (un seul appel eedomus pour tous). Passage à 100 = alarme : notification immédiate,
// rappel toutes les 3 min tant que ça dure, puis message de fin d'alerte.
// Sécurité (toutes les 30 s) : un seul appel à eedomus pour les détecteurs de fumée, l'alarme, ses sirènes et ses détecteurs
async function secuWatch() {
  const W = CFG.alarmW, ids = (CFG.smoke || []).map((x) => x.id).concat(W ? [W.status].concat(W.sirens, W.motion.map((x) => x.id), W.zones) : [], (CFG.logs.doors || []).map((x) => String(x.id))).filter((x, i, a) => a.indexOf(x) === i);
  if (!ids.length) return;
  const r = await eedomus('get', 'action=periph.caract&periph_id=' + ids.join(','));
  if (r.success !== 1) return;
  try { await smokeWatch(r); } catch (e) {}
  try { await alarmWatch(r); } catch (e) {}
}
async function smokeWatch(r) {
  const list = CFG.smoke || [];
  if (!list.length) return;
  const S = SD.smoke = SD.smoke || {};
  const hm = () => localNow().slice(11, 16).replace(':', 'h');
  for (const b of [].concat(r.body)) {
    const it = list.find((x) => x.id === String(b.periph_id)); if (!it) continue;
    const on = String(b.last_value) === '100', p = S[it.id] || {};
    if (on && (!p.on || (p.remind && Date.now() - p.remind > 180000))) {
      await pushNotify({ tag: 'smoke', title: '🔥 Alerte fumée : ' + it.name, body: (p.on ? 'Toujours en alarme' : 'Détecteur déclenché à ' + hm()) + ' · vérifie la maison tout de suite !', badge: 1 });
      S[it.id] = { on: true, since: p.on ? p.since : Date.now(), remind: Date.now() };
    } else if (!on && p.on) {
      await pushNotify({ tag: 'smoke', title: 'Fin d’alerte fumée : ' + it.name, body: 'Le détecteur est revenu à la normale à ' + hm(), badge: 0 });
      S[it.id] = { on: false };
    }
  }
}
// Piles des modules sans fil (eedomus) : une fois par jour (à partir de 10h), alerte pour celles à 20 % ou moins.
// Nouvelle pile faible : alerte tout de suite ; déjà signalée : rappel une fois par semaine. Pile changée (> 50 %) : oubliée.
async function battScan() {
  const r = await eedomus('get', 'action=periph.list');
  if (r.success !== 1) throw new Error('eedomus');
  const by = {};
  [].concat(r.body).forEach((p) => {
    const b = Number(p.battery); if (p.battery === '' || p.battery == null || !isFinite(b)) return;
    if (/invisible/i.test(String(p.room_name || ''))) return;
    const k = String(p.parent_periph_id && p.parent_periph_id !== '0' ? p.parent_periph_id : p.periph_id);
    // un module = plusieurs mesures (mouvement, température…) : on garde le nom du module principal ; eedomus ajoute la pièce au nom
    const room = String(p.room_name || '').trim(); let nm = String(p.name).trim();
    if (room && nm.length > room.length && nm.slice(-room.length - 1) === ' ' + room) nm = nm.slice(0, -room.length - 1);
    const fold = (x) => x.normalize('NFD').replace(/[^A-Za-z ]/g, '').toLowerCase();
    if (room && fold(nm).indexOf(fold(room)) < 0) nm += ' (' + room + ')';
    const main = String(p.periph_id) === k;
    if (!by[k] || (main && !by[k].main)) by[k] = Object.assign({ k, name: nm, batt: b, main, ids: [] }, by[k] ? { ids: by[k].ids } : {});
    by[k].ids.push(String(p.periph_id));
  });
  // seuls les modules utilisés : affichés dans l'appli (ou sirènes de l'alarme) et qui ont donné signe de vie depuis 6 mois
  const used = new Set(CFG.readable.map(String).concat(CFG.alarmW ? CFG.alarmW.sirens : []));
  const lc = SD.lastChange || {}, old = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10), BN = CFG.battNames || {};
  const out = Object.values(by).filter((x) => {
    const named = x.ids.find((i) => BN[i]); if (named) { x.kind = BN[named][0]; x.name = BN[named][1]; return true; } // détecteurs, portes, sirènes : toujours
    const mine = x.ids.filter((i) => used.has(i)); if (!mine.length) return false;
    const seen = mine.map((i) => String(lc[i] || '')).filter((d) => d); // dates connues des changements
    return !seen.length || seen.some((d) => d.slice(0, 10) >= old);
  }).map((x) => ({ k: x.k, name: x.name, kind: x.kind || null, batt: x.batt, ids: x.ids }));
  // modules muets : dernier signal de plus de 30 jours (détecteurs de mouvement, portes)
  const SIL = CFG.battSilent || [];
  if (SIL.length) {
    const c = await eedomus('get', 'action=periph.caract&periph_id=' + SIL.join(','));
    const last = {}; if (c.success === 1) [].concat(c.body).forEach((b) => { last[String(b.periph_id)] = String(b.last_value_change || ''); });
    const lim = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    out.forEach((x) => { const d = x.ids.map((i) => last[i]).filter((v) => v)[0]; if (d && d.slice(0, 10) < lim) x.mute = d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4) + (d.length >= 16 ? ' à ' + d.slice(11, 13) + 'h' + d.slice(14, 16) : ''); });
    // capteur qui répond encore (niveau de pile envoyé récemment) mais ne signale plus d'ouverture : aimant mal placé, pas une pile vide
    for (const x of out.filter((y) => y.mute)) {
      try {
        const raw = ewDec(await ewGet('config_select.php?controller_module_id=' + x.ids[0]));
        const m = raw.match(/battery_last_report"[^0-9]*([0-9]{4}-[0-9]{2}-[0-9]{2})/);
        if (m && m[1] >= lim) x.alive = m[1];
      } catch (e) {}
    }
  }
  // Netatmo : thermostat et têtes thermostatiques (niveau donné en mots, converti en pourcentage)
  try {
    const H = await ntHomes(), NB = SD.ntBatt;
    if (H.heat && NB && NB.at > Date.now() - 86400000) {
      const PC = { full: 100, high: 75, medium: 40, low: 20, very_low: 5 };
      NB.m.forEach((m) => {
        const md = (H.heat.bmods || []).find((x) => x.id === m.id); if (!md || PC[m.state] == null) return;
        out.push({ k: 'nt' + m.id, name: md.type === 'NATherm1' ? 'Thermostat Netatmo' : 'Tête Netatmo ' + md.room, kind: md.type === 'NATherm1' ? 'ntherm' : 'ntvalve', batt: PC[m.state], ids: [] });
      });
    }
  } catch (e) {}
  return out.map((x) => ({ k: x.k, name: battWhat(x), kind: x.kind, batt: x.batt, mute: x.mute || null, alive: x.alive || null }));
}
// ce qu'il faut changer, en clair : « pile du détecteur de mouvement Jardin », « capteur de la porte cellier »…
function battWhat(x) {
  const n = x.name, lo = n.charAt(0).toLowerCase() + n.slice(1);
  // références à racheter (données par le propriétaire)
  if (x.kind === 'motion') return 'pile du détecteur de mouvement ' + n + ' (pile CR123A)';
  if (x.kind === 'smoke') return 'pile du détecteur de fumée ' + n;
  if (x.kind === 'ntherm') return 'piles du thermostat Netatmo (3 piles AAA)';
  if (x.kind === 'ntvalve') return 'piles de la t' + n.slice(1) + ' (2 piles AA)';
  if (x.kind === 'siren') return 'pile de la ' + lo;
  if (x.kind === 'door') return 'capteur de la ' + lo + ' (Sensative Strips Guard 800, Z-Wave)';
  return 'pile : ' + n;
}
// à changer : pile à 20 % ou moins, ou module muet ; prochain changement : pile entre 20 et 40 %
function battSplit(B, all) {
  // capteur de porte : à changer seulement quand il ne répond plus ; sa pile basse annonce le prochain changement
  const now = (x) => x.mute || (x.kind !== 'door' && x.batt <= 20);
  B.low = all.filter(now).sort((a, b) => a.batt - b.batt);
  B.next = all.filter((x) => !now(x) && x.batt <= 40).sort((a, b) => a.batt - b.batt);
}
async function battWatch() {
  const B = SD.batt = SD.batt || { sent: {} };
  const P = parisParts(), today = P.year + '-' + P.month + '-' + P.day, hm = P.hour + ':' + P.minute;
  if (hm < '10:00' || B.day === today || (B.tryAt && B.tryAt > Date.now() - 600000)) return;
  B.tryAt = Date.now();
  const all = await battScan();
  B.day = today; B.at = Date.now();
  battSplit(B, all);
  all.forEach((x) => { if (x.batt > 50 && !x.mute) delete B.sent[x.k]; });
  const due = B.low.filter((x) => !B.sent[x.k] || Date.now() - B.sent[x.k] > 7 * 86400000);
  if (!due.length) return;
  const fresh = due.filter((x) => !B.sent[x.k]);
  due.forEach((x) => { B.sent[x.k] = Date.now(); });
  const nx = (B.next || []).slice(0, 3).map((x) => x.name.replace(/ [(].*$/, '') + ' (' + x.batt + ' %)');
  await pushNotify({ tag: 'batt', title: (B.low.every((x) => x.alive) ? '🧲 À vérifier : ' : '🔋 À changer : ') + B.low.map((x) => x.name.replace(/ [(].*$/, '')).join(', '),
    body: B.low.slice(0, 6).map((x) => (x.mute && x.alive ? x.name.charAt(0).toUpperCase() + x.name.slice(1) + '. Aucune ouverture détectée depuis le ' + x.mute + ', alors qu’il répond (pile ' + x.batt + ' %) : vérifie la position de l’aimant.' : x.mute ? x.name.charAt(0).toUpperCase() + x.name.slice(1) + '. Plus de connexion depuis le ' + x.mute + '.' : 'Pile faible : ' + x.name + ' (' + x.batt + ' %).')).join(' ') +
      (fresh.length ? '' : ' (rappel)') + (nx.length ? ' Bientôt à changer : ' + nx.join(', ') + '.' : '') });
}
// Chambre d'amis : le bouton « Invité à la maison » (volumétrique coupé le soir) est sur Oui
// depuis plus de 2 jours : on demande si c'est toujours le cas (entre 10h et 21h), rappel une fois par jour.
async function guestWatch() {
  const G = SD.guest = SD.guest || {};
  if (G.at && G.at > Date.now() - 10 * 60000) return;
  G.at = Date.now();
  const r = await eedomus('get', 'action=periph.caract&periph_id=3532306');
  if (r.success !== 1) return;
  const b = [].concat(r.body)[0] || {};
  if (String(b.last_value) !== '1') { G.sent = 0; return; }
  const since = String(b.last_value_change || '');
  const age = new Date(localNow().replace(' ', 'T') + 'Z') - new Date(since.replace(' ', 'T') + 'Z');
  if (!(age > 48 * 3600000)) return;
  const hm = localNow().slice(11, 16);
  if (hm < '10:00' || hm > '21:00' || (G.sent && Date.now() - G.sent < 23 * 3600000)) return;
  G.sent = Date.now();
  const days = Math.floor(age / 86400000);
  await pushNotify({ tag: 'guest', title: '🛏️ Toujours un invité à la maison ?', body: 'Le bouton est sur Oui depuis ' + days + ' jours (depuis le ' + since.slice(8, 10) + '/' + since.slice(5, 7) + '). Les détecteurs de mouvement ne surveillent plus la maison le soir : s’il n’y a plus d’invité, remettez-le sur Non dans l’onglet Alarme.' });
}
// Électrolyseur de la piscine (prise Tuya) : alerte s'il est coupé (relevé toutes les 14 min environ), rappel toutes les 3 h,
// message quand il est rallumé ; et chaque matin (à partir de 9h), alerte si la veille il a consommé moins de 1 kWh.
async function elecWatch() {
  if (!CFG.tu || !CFG.tu.devices.elec) return;
  const W = SD.elecW = SD.elecW || {}, d = SD.tuState && SD.tuState.data && SD.tuState.data.devices && SD.tuState.data.devices.elec;
  const hm = () => localNow().slice(11, 16).replace(':', 'h');
  if (d && SD.tuState.at > Date.now() - 30 * 60000) {
    if (d.on === false && (!W.off || Date.now() - W.remind > 3 * 3600000)) {
      await pushNotify({ tag: 'pool', title: '⚠️ Électrolyseur coupé', body: (W.off ? 'Toujours coupé depuis ' + W.since : 'La prise de l’électrolyseur est coupée (' + hm() + ')') + ' · la piscine n’est plus traitée, à rallumer' });
      SD.elecW = Object.assign(W, { off: true, since: W.off ? W.since : hm(), remind: Date.now() });
    } else if (d.on === true && W.off) {
      await pushNotify({ tag: 'pool', title: 'Électrolyseur rallumé', body: 'La prise de l’électrolyseur est de nouveau allumée (' + hm() + ')' });
      W.off = false;
    }
  }
  const P = parisParts(), today = P.year + P.month + P.day;
  if (P.hour < '09' || W.day === today) return;
  const days = enSeries('elec').days, y = new Date(Date.UTC(+P.year, +P.month - 1, +P.day) - 86400000).toISOString().slice(0, 10).replace(/-/g, '');
  const row = days.find((x) => x.k === y), hasToday = days.some((x) => x.k === today);
  if (!row || !hasToday) return; // relevé de la veille incomplet : on attend
  W.day = today; W.yKwh = row.kwh;
  if (row.kwh < 1 && !(await poolOffSeason())) await pushNotify({ tag: 'pool', title: '🔎 Électrolyseur à vérifier', body: 'Seulement ' + String(row.kwh).replace('.', ',') + ' kWh consommés hier (moins de 1 kWh) · vérifier qu’il fonctionne bien (prise, filtration, chloration)' });
}
// Eau de la piscine (sonde Ico, eedomus) : sous 3°, risque de gel (toute l'année) → faire tourner la pompe. Relevé toutes les 10 min,
// rappel toutes les 3 h tant que ça dure, message de fin quand l'eau remonte à 3,5° ou plus (pour éviter les allers-retours).
async function poolFrostWatch() {
  const F = SD.poolFrost = SD.poolFrost || {};
  if (F.at && F.at > Date.now() - 10 * 60000) return;
  F.at = Date.now();
  const r = await eedomus('get', 'action=periph.caract&periph_id=3557562');
  if (r.success !== 1) return;
  const b = [].concat(r.body)[0] || {}, t = Number(b.last_value);
  if (!isFinite(t) || String(b.last_value) === '') return;
  const age = new Date(localNow().replace(' ', 'T') + 'Z') - new Date(String(b.last_value_change).replace(' ', 'T') + 'Z');
  if (!(age < 12 * 3600000)) return; // sonde muette : mesure trop vieille, on ne conclut rien
  const fr = (v) => String(Math.round(v * 10) / 10).replace('.', ',');
  if (t < 3 && (!F.on || Date.now() - F.remind > 3 * 3600000)) {
    await pushNotify({ tag: 'poolfrost', title: '❄️ Eau de la piscine à ' + fr(t) + '°', body: (F.on ? 'Toujours froide · ' : '') + 'Risque de gel : faire tourner la pompe (filtration) pour éviter que l’eau gèle dans les tuyaux' });
    Object.assign(F, { on: true, remind: Date.now() });
  } else if (F.on && t >= 4) {
    await pushNotify({ tag: 'poolfrost', title: 'Piscine : fin du risque de gel', body: 'L’eau est remontée à ' + fr(t) + '°' });
    F.on = false;
  }
}
// Sèche-serviettes : eedomus ne connaît pas les mois. Le serveur tient un interrupteur virtuel (ancien « LEVER LES VOLETS LE MATIN
// SUR MVT », inutilisé) sur OUI d'octobre à avril et NON de mai à septembre ; la règle du sèche-serviettes s'en sert.
const TOWEL_P = '3082639', TOWEL_N = 'Période sèche-serviettes (octobre à avril)';
async function towelSeason() {
  const T = SD.towel = SD.towel || {};
  if (T.at && T.at > Date.now() - 3600000) return;
  T.at = Date.now();
  const m = Number(localNow().slice(5, 7)), want = m >= 10 || m <= 4 ? '1' : '0';
  const r = await eedomus('get', 'action=periph.caract&periph_id=' + TOWEL_P);
  if (r.success !== 1) { T.at = 0; return; }
  const b = [].concat(r.body)[0] || {};
  if (String(b.last_value) !== want) await eedomus('set', 'action=periph.value&periph_id=' + TOWEL_P + '&value=' + want);
}
// Piscine en hivernage : pas d'alerte sur la qualité de l'eau (pH, redox, eau trop chaude) d'octobre à avril ; seulement de mai à septembre.
async function poolOffSeason() {
  const m = Number(localNow().slice(5, 7));
  return m < 5 || m > 9;
}
// Sonnette et départ (vérifiés toutes les 30 s, une seule lecture eedomus) :
// - on sonne pendant que la famille est absente (présence « Aucune ») → notification ;
// - l'alarme vient de s'armer toute seule au départ de tous (présence « Aucune ») et une porte est ouverte → notification.
const BELL_P = '2991609', FAM_P = '920351', PHASE_P = '828830', AMODE_P = '922325';
async function homeWatch() {
  const H = SD.homeW = SD.homeW || {};
  // portes à capteur (entrée, cellier) : sans le portail (commande) ni le garage (il a sa propre alerte)
  const doors = (CFG.logs.doors || []).filter((d) => d.name !== 'Portail' && String(d.id) !== String(CFG.logs.garage));
  const ids = [BELL_P, FAM_P, PHASE_P, AMODE_P, String(CFG.logs.alarm[0].id), String(CFG.logs.garage)].concat(doors.map((d) => String(d.id)));
  const r = await eedomus('get', 'action=periph.caract&periph_id=' + ids.join(','));
  if (r.success !== 1) return;
  const by = {}; [].concat(r.body).forEach((b) => { by[String(b.periph_id)] = b; });
  const fam = by[FAM_P], bell = by[BELL_P], al = by[String(CFG.logs.alarm[0].id)];
  const away = fam && String(fam.last_value) === '0';
  const hm = (s) => String(s || '').slice(11, 16).replace(':', 'h');
  // garage commandé en dehors de l'appli Maison (raccourci, appli eedomus…) : on le signale aussi
  const gar = by[String(CFG.logs.garage)];
  if (gar) {
    const chg = String(gar.last_value_change || ''), v = String(gar.last_value);
    // décision 45 s plus tard : le temps que la commande de l'appli (autre exécution) ait noté qui l'a envoyée
    if (H.garChg && chg > H.garChg && (v === '1' || v === '2')) H.garPend = { seen: Date.now(), chg, v };
    H.garChg = chg;
    const P = H.garPend;
    if (P && Date.now() - P.seen > 45000) {
      H.garPend = null;
      const t = parisEpoch(P.chg) * 1000, W = $getWorkflowStaticData('global').garageWho || [];
      if (!W.some((x) => Math.abs(x.at - t) < 30000)) await pushNotify({ tag: 'garage', title: '🚗 Garage actionné hors de l’appli', body: 'Commande « ' + (P.v === '1' ? 'ouverture' : 'fermeture') + ' » à ' + hm(P.chg) + ', venue d’un autre outil (raccourci, appli eedomus…) : la porte bouge.' });
    }
  }
  // sonnette : chaque appui change la valeur (puis retour à « Stop » 3 s après)
  if (bell) {
    const chg = String(bell.last_value_change || ''), v = String(bell.last_value);
    if (H.bellChg && chg > H.bellChg) {
      const ring = v !== '0' || H.bellVal === '0'; // retour à « Stop » d'un appui déjà vu : on ne compte pas deux fois
      if (ring && away && (!H.bellSent || Date.now() - H.bellSent > 60000)) {
        H.bellSent = Date.now();
        await pushNotify({ tag: 'bell', title: '🔔 On a sonné à la porte', body: 'À ' + hm(chg) + ', pendant que vous êtes absents' });
      }
    }
    H.bellChg = chg; H.bellVal = v;
  }
  // la nuit (phase Couché ou Alarme volumétrique, mode Automatique) : une porte restée ouverte empêche l'armement des portes
  // → notification vers 23h40 (porte ouverte depuis 5 min), rappel à 0h30 ; à 1h01 eedomus arme alors le bas seulement
  const ph = by[PHASE_P] ? String(by[PHASE_P].last_value) : '', night = ph === '5' || ph === '7';
  const auto = by[AMODE_P] && String(by[AMODE_P].last_value) === '0';
  H.openAt = H.openAt || {};
  doors.forEach((d) => { const b = by[String(d.id)]; if (b && String(b.last_value) !== '0') { if (!H.openAt[d.id]) H.openAt[d.id] = Date.now(); } else delete H.openAt[d.id]; });
  if (!night) { H.nd1 = 0; H.nd2 = 0; }
  else if (auto && al && String(al.last_value) === '0') {
    const openN = doors.filter((d) => H.openAt[d.id] && Date.now() - H.openAt[d.id] >= 5 * 60000);
    const t = Number(localNow().slice(11, 16).replace(':', ''));
    if (openN.length && (t >= 2340 || t < 100)) {
      const nm = openN.map((d) => d.name.toLowerCase()).join(' et '), pl = openN.length > 1;
      const late = t >= 30 && t < 100;
      if (!H.nd1 || (late && !H.nd2)) {
        H.nd1 = Date.now(); if (late) H.nd2 = Date.now();
        await pushNotify({ tag: 'depart', title: '🚪 ' + (pl ? 'Portes ouvertes : ' : 'Porte ouverte : ') + nm, body: (late ? 'Rappel : ' : '') + 'l’alarme ne peut pas surveiller les portes. Fermez ' + (pl ? 'les portes' : 'la porte') + ', sinon à 1h seuls les détecteurs du bas seront activés.' });
      }
    }
  }
  // départ : alarme qui passe à « Activée » alors que tout le monde est parti (ou la nuit avec une porte ouverte : bas seulement)
  if (al) {
    const chg = String(al.last_value_change || ''), armed = String(al.last_value) === '12';
    if (armed && night && !away && chg && chg !== H.armChg && H.armChg) {
      const open = doors.filter((d) => by[String(d.id)] && String(by[String(d.id)].last_value) !== '0');
      if (open.length) await pushNotify({ tag: 'depart', title: '🛡️ Alarme activée, bas seulement', body: 'À ' + hm(chg) + ' : ' + open.map((d) => d.name.toLowerCase()).join(' et ') + (open.length > 1 ? ' restées ouvertes' : ' restée ouverte') + ', les portes ne sont pas surveillées. Les détecteurs de mouvement du bas le sont.' });
    }
    if (armed && away && chg && chg !== H.armChg) {
      const open = doors.filter((d) => by[String(d.id)] && String(by[String(d.id)].last_value) !== '0');
      if (H.armChg && open.length) await pushNotify({ tag: 'depart', title: '🚪 ' + open.map((d) => d.name).join(' et ') + (open.length > 1 ? ' restées ouvertes' : ' restée ouverte'), body: 'L’alarme s’est armée à ' + hm(chg) + ' au départ de tout le monde, mais ' + (open.length > 1 ? 'ces portes ne sont pas fermées' : 'cette porte n’est pas fermée') });
    }
    H.armChg = chg;
  }
}
// Redox de la piscine (sonde Ico, dans eedomus) : sous 550 mV (pas assez désinfectée) ou au-dessus de 740 mV.
// Vérifié toutes les 10 min, 2 relevés de suite hors limites, notifications entre 9h et 21h, rappel une fois par jour,
// message quand ça revient entre 570 et 720 mV. Remplace les messages Telegram d'eedomus.
async function poolRedoxWatch() {
  const X = SD.poolRedox = SD.poolRedox || {};
  if (X.at && X.at > Date.now() - 10 * 60000) return;
  X.at = Date.now();
  const r = await eedomus('get', 'action=periph.caract&periph_id=3557563');
  if (r.success !== 1) return;
  const b = [].concat(r.body)[0] || {}, v = Number(b.last_value);
  if (!isFinite(v) || String(b.last_value) === '' || v <= 0) return;
  const age = new Date(localNow().replace(' ', 'T') + 'Z') - new Date(String(b.last_value_change).replace(' ', 'T') + 'Z');
  if (!(age < 12 * 3600000)) return; // sonde muette : mesure trop vieille
  if (await poolOffSeason()) { X.n = 0; X.on = false; return; } // octobre à avril (hivernage) : pas d'alerte
  const hm = localNow().slice(11, 16), day = hm >= '09:00' && hm < '21:00', mv = Math.round(v) + ' mV';
  const bad = v < 550 ? 'low' : v > 740 ? 'high' : '';
  if (bad) {
    X.n = X.kind === bad ? (X.n || 0) + 1 : 1; X.kind = bad;
    if (X.n >= 2 && day && (!X.on || Date.now() - (X.remind || 0) > 23 * 3600000)) {
      await pushNotify({ tag: 'poolchem', title: bad === 'low' ? '🧪 Redox de la piscine trop bas : ' + mv : '🧪 Redox de la piscine trop haut : ' + mv,
        body: (X.on ? 'Toujours · ' : '') + (bad === 'low' ? 'Eau pas assez désinfectée (normal : 650 à 750 mV) : vérifier l’électrolyseur et le sel' : 'Trop de chlore (au-dessus de 740 mV) : baisser la production de l’électrolyseur') });
      Object.assign(X, { on: true, remind: Date.now() });
    }
  } else {
    X.n = 0;
    if (X.on && v >= 570 && v <= 720 && day) { await pushNotify({ tag: 'poolchem', title: 'Redox de la piscine revenu à la normale', body: mv }); X.on = false; }
  }
}
// Qualité de l'eau (électrolyseur iAquaLink) : pH trop bas / trop haut, eau trop chaude. Les mesures ne valent que pompe en marche
// depuis 20 min (eau qui circule) ; il faut 2 relevés de suite hors limites. Notifications seulement entre 9h et 21h,
// rappel une fois par jour tant que ça dure, message quand ça revient dans la normale (avec une marge pour éviter les allers-retours).
// Électrolyseur déconnecté (Wi-Fi) depuis plus d'1 h : une alerte, puis un message quand il revient. Relevé toutes les 10 min.
// Horloge de l'électrolyseur (non transmise par Fluidra) : chaque programme dit s'il est « en cours » selon l'heure de l'appareil.
// On compare avec l'heure réelle, seulement à plus de 20 min d'un début ou d'une fin (marge pour une horloge un peu en avance) ;
// deux relevés en désaccord de suite → alerte (une fois par jour au plus).
async function exoClockCheck(x, E) {
  if (!x.online || !Array.isArray(x.schedules)) return;
  const t = localNow(), nowM = Number(t.slice(11, 13)) * 60 + Number(t.slice(14, 16));
  const mins = (h) => { const m = /^([0-9]{1,2}):([0-9]{2})$/.exec(String(h || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const dist = (a, b) => { const d = Math.abs(a - b) % 1440; return Math.min(d, 1440 - d); };
  // écart d'horloge : un programme qui passe « en cours » (ou « arrêté ») = l'appareil croit être à son heure de début (ou de fin)
  const nowT = Date.now(), prev = E.clkPrev || {}, t0 = E.clkSeen || 0;
  x.schedules.filter((sc) => sc.enabled && sc.start !== sc.end).forEach((sc) => {
    const was = prev[sc.key]; if (was == null || was === !!sc.active || !t0 || nowT - t0 > 15 * 60000) return;
    const edge = mins(sc.active ? sc.start : sc.end); if (edge == null) return;
    const gap = (nowT - t0) / 60000; let off = nowM - gap / 2 - edge; off = ((off % 1440) + 1440 + 720) % 1440 - 720;
    E.clk = { off: Math.round(off), err: Math.max(1, Math.round(gap / 2)), at: nowT, prog: (sc.active ? 'début ' + sc.start : 'fin ' + sc.end) };
  });
  E.clkPrev = Object.fromEntries(x.schedules.map((sc) => [sc.key, !!sc.active])); E.clkSeen = nowT;
  let bad = null;
  x.schedules.filter((sc) => sc.enabled && sc.start !== sc.end).forEach((sc) => {
    const a = mins(sc.start), b = mins(sc.end); if (a == null || b == null) return;
    if (dist(nowM, a) < 20 || dist(nowM, b) < 20) return; // trop près d'un bord : on ne conclut rien
    const want = a < b ? nowM >= a && nowM < b : nowM >= a || nowM < b;
    if (want !== !!sc.active) bad = sc;
  });
  if (!bad) { E.clkBad = 0; return; }
  E.clkBad = (E.clkBad || 0) + 1;
  if (E.clkBad < 2 || E.clkSent === t.slice(0, 10)) return;
  E.clkSent = t.slice(0, 10);
  await pushNotify({ tag: 'poolexo', title: '⚠️ Électrolyseur : son heure semble fausse', body: 'Il est ' + t.slice(11, 13) + 'h' + t.slice(14, 16) + ' et il voit le programme ' + bad.start + '–' + bad.end + (bad.active ? ' en cours' : ' arrêté') + ' : la filtration ne tourne pas aux bonnes heures. Remets son heure sur son écran.' });
}
async function exoLinkWatch() {
  const E = SD.exoLink = SD.exoLink || {};
  // toutes les 2 min autour des débuts et fins de programme (mesure de l'heure de l'appareil), sinon toutes les 10 min
  const lt = localNow(), lm = Number(lt.slice(11, 13)) * 60 + Number(lt.slice(14, 16));
  const near = ((SD.iqState && SD.iqState.data && SD.iqState.data.exo && SD.iqState.data.exo.schedules) || []).filter((sc) => sc.enabled && sc.start !== sc.end).some((sc) => [sc.start, sc.end].some((h) => {
    const m = /^([0-9]{1,2}):([0-9]{2})$/.exec(String(h || '')); if (!m) return false; const d = Math.abs(lm - (Number(m[1]) * 60 + Number(m[2]))) % 1440; return Math.min(d, 1440 - d) <= 25; }));
  if (E.at && E.at > Date.now() - (near ? 2 : 10) * 60000) return;
  E.at = Date.now();
  if (!CFG.iq || !CFG.iq.exo) return;
  const d = await iqState(false), x = d && d.exo;
  if (!x) return;
  const hm = (t) => { const q = localNow(); return q.slice(11, 13) + 'h' + q.slice(14, 16); };
  // l'électrolyseur est alimenté à part (pas par la pompe) : hors ligne = vrai problème (Wi-Fi, disjoncteur, panne), toute l'année.
  // Son Wi-Fi décroche souvent 20 à 70 min : on prévient après 2 h sans réponse, puis on rappelle une fois par jour (à 9h).
  await exoClockCheck(x, E);
  const lim = 2 * 3600000, off = x.raw === false && x.offSince ? Date.now() - x.offSince : 0;
  const hr = Number(localNow().slice(11, 13)), today = localNow().slice(0, 10);
  if (off >= lim && E.alerted && off >= 20 * 3600000 && hr >= 9 && hr < 21 && E.remind !== today) {
    E.remind = today;
    const q = new Date(x.offSince).toLocaleString('sv-SE', { timeZone: 'Europe/Paris' }), dd = Math.floor(off / 86400000), hh = Math.floor(off % 86400000 / 3600000);
    await pushNotify({ tag: 'poolexo', title: '⚠️ Électrolyseur toujours hors ligne', body: 'Depuis ' + (dd ? dd + ' j ' : '') + hh + ' h (le ' + q.slice(8, 10) + '/' + q.slice(5, 7) + ' à ' + q.slice(11, 13) + 'h' + q.slice(14, 16) + '). Vérifie son disjoncteur et son Wi-Fi.' });
  }
  if (off >= lim && !E.alerted) {
    E.alerted = true; E.remind = today; E.offAt = x.offSince;
    await pushNotify({ tag: 'poolexo', title: '⚠️ Électrolyseur hors ligne', body: 'Il ne répond plus depuis plus de 2 heures (Wi-Fi coupé ou appareil éteint) : la piscine n’est peut-être plus traitée. Vérifie son alimentation et le Wi-Fi.' });
  } else if (x.raw === true && E.alerted) {
    E.alerted = false;
    // après une longue coupure (courant coupé), son horloge repart de 00:00 : ses programmes de filtration sont décalés
    const long = E.offAt && Date.now() - E.offAt > 2 * 3600000;
    await pushNotify({ tag: 'poolexo', title: 'Électrolyseur de nouveau en ligne', body: 'Il répond de nouveau (' + hm() + ').' + (long ? ' S’il a manqué de courant, son heure est repartie de 00:00 : remets-la sur son écran, sinon la filtration tourne aux mauvaises heures.' : '') });
    E.offAt = null;
  }
}
async function poolChemWatch() {
  const C = SD.poolChem = SD.poolChem || {};
  if (C.at && C.at > Date.now() - 10 * 60000) return;
  C.at = Date.now();
  if (!CFG.iq || !CFG.iq.exo) return;
  const d = await iqState(false), x = d && d.exo;
  if (!x || !x.online) return;
  if (x.pump !== 1) { C.pumpSince = 0; return; }
  if (!C.pumpSince) C.pumpSince = Date.now();
  if (Date.now() - C.pumpSince < 20 * 60000) return;
  const h = Number(localNow().slice(11, 13)), day = h >= 9 && h < 21;
  const fr = (v) => String(Math.round(v * 10) / 10).replace('.', ',');
  const sp = x.phSp || 7.4, water = x.water != null ? x.water : (d.hp && d.hp.water);
  if (await poolOffSeason()) return; // octobre à avril (hivernage) : pas d'alerte sur l'eau
  const checks = [
    { k: 'phlow', bad: x.ph != null && x.ph < 6.8, good: x.ph != null && x.ph >= 7.0, title: () => '🧪 pH de la piscine trop bas : ' + fr(x.ph), body: () => 'Réglage voulu ' + fr(sp) + ' · eau acide : vérifier le bidon de pH et la sonde', end: () => 'pH revenu à ' + fr(x.ph) },
    { k: 'phhigh', bad: x.ph != null && x.ph > 7.8, good: x.ph != null && x.ph <= 7.6, title: () => '🧪 pH de la piscine trop haut : ' + fr(x.ph), body: () => 'Réglage voulu ' + fr(sp) + ' · le chlore agit mal : vérifier le bidon de pH moins', end: () => 'pH revenu à ' + fr(x.ph) },
    { k: 'hot', bad: water != null && water >= 32, good: water != null && water <= 30, title: () => '🌡️ Eau de la piscine trop chaude : ' + fr(water) + '°', body: () => 'Risque d’algues : filtrer plus longtemps et vérifier le chlore', end: () => 'Eau redescendue à ' + fr(water) + '°' },
  ];
  for (const c of checks) {
    const P = C[c.k] = C[c.k] || {};
    if (c.bad) {
      P.n = (P.n || 0) + 1;
      if (P.n >= 2 && day && (!P.on || Date.now() - (P.remind || 0) > 22 * 3600000)) {
        await pushNotify({ tag: 'poolchem', title: c.title(), body: (P.on ? 'Toujours · ' : '') + c.body() });
        P.on = true; P.remind = Date.now();
      }
    } else {
      P.n = 0;
      if (P.on && c.good && day) { await pushNotify({ tag: 'poolchem', title: 'Piscine revenue à la normale', body: c.end() }); P.on = false; }
    }
  }
}
// ---- Services en panne : alerte quand un service ne répond plus depuis 1 h (rappel toutes les 6 h, message quand il revient) ----
// eedomus, Netatmo, Tuya : dernier appel réussi / raté (on n'alerte que si les appels échouent, pas s'il n'y a eu aucun appel).
// Relais caméras : dernier signal reçu. Caméras Imou : état envoyé par le relais (enregistrement arrêté).
// écrit au plus toutes les 5 min (chaque écriture des données du serveur augmente le risque d'écraser celle d'une autre exécution)
function svcMark(name, ok) {
  const S = SD.svc = SD.svc || {}, x = S[name] = S[name] || {}, now = Date.now(), k = ok ? 'ok' : 'fail';
  if (!x[k] || now - x[k] > 5 * 60000 || (ok && x.fail && x.fail > x.ok)) x[k] = now;
}
async function healthWatch() {
  const H = SD.health = SD.health || { open: {} };
  if (H.at && H.at > Date.now() - 5 * 60000) return;
  H.at = Date.now();
  const S = SD.svc || {}, HOUR = 3600000, now = Date.now(), down = {};
  const NAMES = { eedomus: 'Box eedomus', netatmo: 'Netatmo (chauffage, caméra Présence)', tuya: 'Tuya / Smart Life (sauna, prises)' };
  Object.keys(NAMES).forEach((k) => { const x = S[k]; if (x && x.fail && (!x.ok || x.fail > x.ok) && now - (x.ok || 0) > HOUR) down[k] = { name: NAMES[k], since: x.ok || null }; });
  const R = SD.relay || {};
  if (R.url && R.seen && now - R.seen > 20 * 60000) await relayProbe();
  if (R.url && R.seen && now - R.seen > HOUR) down.relay = { name: 'Relais caméras (Freebox)', since: R.seen };
  const names = H.camNames = H.camNames || {}; try { (await imDevices()).forEach((d) => { if (d.name) names[d.id] = d.name; }); } catch (e) {} // noms gardés : Imou peut ne pas répondre
  const camName = (id) => 'Caméra ' + (id === 'presence-live' ? 'Présence (enregistrement continu)' : names[id] || String(id).slice(0, 6));
  if (R.seen && now - R.seen < 30 * 60000 && R.status && R.status.cams) {
    H.camOff = H.camOff || {};
    R.status.cams.forEach((c) => {
      if ((SD.camMute || {})[c.id]) { delete H.open['cam:' + c.id]; return; } // alertes de cette caméra coupées (Réglages)
      if (c.ok) { delete H.camOff[c.id]; return; }
      H.camOff[c.id] = H.camOff[c.id] || now;
      // caméra du jardin : alerte dès 5 min sans enregistrement (les autres : 6 h)
      const fastCam = /jardin/i.test(names[c.id] || c.name || '');
      if (fastCam && now - H.camOff[c.id] > 5 * 60000) down['cam:' + c.id] = { name: 'Caméra ' + (names[c.id] || c.name || 'Jardin') + ' hors ligne', since: H.camOff[c.id], once: true, fast: true };
      else if (now - H.camOff[c.id] > 6 * HOUR) down['cam:' + c.id] = { name: camName(c.id) + ' (enregistrement arrêté)', since: H.camOff[c.id], once: true };
    });
  }
  const hm = (t) => { const d = new Date(t); return d.toLocaleString('fr-FR', { timeZone: 'Europe/Paris', weekday: 'short', hour: '2-digit', minute: '2-digit' }); };
  Object.keys(H.open).forEach((k) => { if (down[k] && H.open[k].name !== down[k].name) H.open[k].name = down[k].name; }); // nom réel si l'alerte n'avait que le code
  // première fois : les pannes déjà connues (caméra débranchée…) sont notées sans alerte
  if (!H.init) {
    H.init = now;
    Object.keys(down).forEach((k) => { H.open[k] = { at: now, remind: now, name: down[k].name }; });
    ((R.status && R.status.cams) || []).filter((c) => !c.ok).forEach((c) => { H.open['cam:' + c.id] = { at: now, remind: now, name: camName(c.id) }; H.camOff = H.camOff || {}; H.camOff[c.id] = now; });
    return;
  }
  H.mute = H.mute || {};
  H.last = Object.keys(down).map((k) => ({ k, name: down[k].name, since: down[k].since || null, muted: !!H.mute[k] }));
  for (const k of Object.keys(down)) {
    const o = H.open[k], d = down[k];
    if (H.mute[k]) { if (!o) H.open[k] = { at: now, remind: now, name: d.name }; continue; } // mise en pause : plus d'alerte jusqu'au retour
    if (!o || (!d.once && now - o.remind > 6 * HOUR)) {
      if (d.fast) { await pushNotify({ tag: 'health', title: '⚠️ ' + d.name, body: 'Elle n’enregistre plus depuis ' + hm(d.since) + ' (courant, Wi-Fi ou caméra débranchée ?)' }); H.open[k] = { at: o ? o.at : now, remind: now, name: d.name }; continue; }
      await pushNotify({ tag: 'health', title: '⚠️ ' + d.name + ' ne répond plus', body: (d.since ? 'Dernière réponse ' + hm(d.since) : 'Aucune réponse depuis plus d’une heure') + (o ? ' · toujours en panne' : '') });
      H.open[k] = { at: o ? o.at : now, remind: now, name: d.name };
    }
  }
  // caméra : « repart » seulement si le relais la voit vraiment enregistrer (sans nouvelles du relais, on ne conclut rien)
  const camOk = {}, fresh = R.seen && now - R.seen < 30 * 60000;
  ((R.status && R.status.cams) || []).forEach((c) => { camOk[c.id] = !!c.ok; });
  for (const k of Object.keys(H.open)) if (!down[k] && (k.indexOf('cam:') !== 0 || (fresh && camOk[k.slice(4)] === true))) {
    delete H.mute[k];
    const nm = k.indexOf('cam:') === 0 ? camName(k.slice(4)) + ' : enregistrement' : H.open[k].name;
    await pushNotify({ tag: 'health', title: '✅ ' + nm.replace(/ [(]enregistrement arrêté[)]$/, ' : enregistrement').replace(/ hors ligne : enregistrement$/, ' : enregistrement') + ' repart', body: 'Revenu ' + hm(now) });
    delete H.open[k];
  }
}
// Alarme de la maison : notification dès qu'elle sonne (sirène), rappel toutes les 3 min, puis message de fin
// historique du site eedomus : chaque changement avec sa source (Règle, Macro, Web…), et les lancements d'une règle avec leur déclencheur
// eedomus écrit les apostrophes des noms de règles avec une barre oblique devant (« l'étage » → l, barre, apostrophe), ce que JSON refuse
function ewJsonp(t) { t = String(t).split(String.fromCharCode(92) + "'").join("'"); const a = t.indexOf('('), b = t.lastIndexOf(')'); return JSON.parse(a >= 0 && b > a ? t.slice(a + 1, b) : t); }
async function ewHisto(pid, n, st) {
  const j = ewJsonp(ewDec(await ewGet('json/periph_histo.php?controller_module_id=' + pid + '&start=' + (Math.round(Number(st) || 0)) + '&limit=' + n + '&sort=value_time&dir=DESC&callback=cb')));
  return (j.lines || []).map((x) => ({ v: String(x.value || ''), at: String(x.value_time || ''), src: String(x.source_name || ''), det: String(x.source_detail || '') }));
}
async function ewRuleHisto(id, n) {
  const j = ewJsonp(ewDec(await ewGet('json/rule_histo.php?rule_id=' + id + '&start=0&limit=' + n + '&callback=cb')));
  return (j.lines || []).map((x) => ({ at: String(x.exec_time || ''), p: String(x.exec_controller_module_id || ''), pn: String(x.exec_controller_module || '') }));
}
// ---------------- Origine d'une intrusion ----------------
// Dès que l'état de l'alarme change, on relit son historique : « Tempo Intrusion » ou « Sirène » = alerte.
// On cherche alors ce qui l'a lancée : la règle d'intrusion eedomus qui vient de tourner (porte ou détecteur précis),
// sinon la porte ou le détecteur qui a changé juste avant.
const tLoc = (s) => new Date(String(s || '').replace(' ', 'T').slice(0, 19) + 'Z').getTime();
function intrName(pid, pn) {
  const W = CFG.alarmW, id = String(pid);
  const m = W.motion.find((x) => x.id === id); if (m) return { kind: 'motion', name: m.name };
  const d = W.doors.find((x) => x.id === id); if (d) return { kind: 'door', name: d.name };
  const n = String(pn || 'appareil ' + id).replace(/D[ée]tecteur (de )?[Mm]ouvement /, '').replace(/^Mvt /, '').replace(/ Alarme$/, '').replace(/[ ]+/g, ' ').trim();
  return { kind: /porte|fen[eê]tre|ouvert/i.test(n) ? 'door' : 'motion', name: n };
}
async function intrusionOrigin(t) {
  const W = CFG.alarmW, t0 = tLoc(t), out = [], seen = {};
  const add = (pid, pn, at, arm) => { const k = String(pid); if (seen[k]) return; seen[k] = 1; const x = intrName(pid, pn); out.push({ id: k, kind: x.kind, name: x.name, at: String(at || '').slice(0, 19), arm: !!arm }); };
  // 1) comment l'alarme a changé d'état (source notée par eedomus : macro, règle, web…)
  let how = null;
  try {
    const h = await ewHisto(W.status, 30);
    const e = h.filter((x) => /intrusion|sir/i.test(x.v) && Math.abs(tLoc(x.at) - t0) <= 5000).sort((a, b) => (a.at < b.at ? -1 : 1))[0];
    if (e) how = { src: e.src, det: e.det };
  } catch (e) {}
  if (!how) { const e2 = ((SD.alarmOwn && SD.alarmOwn.ev) || []).find((x) => x.id === String(W.status) && /intrusion|sir/i.test(x.v) && Math.abs(tLoc(x.at) - t0) <= 5000); if (e2) how = { src: e2.det ? 'Macro' : e2.src, det: e2.det }; }
  // déclenchée à la main (site web, appli, Google…) : c'est un test ou une commande, pas un détecteur
  if (how && how.src && !/r.gle|macro/i.test(how.src)) { out.how = how; return out; }
  // 2) la règle d'intrusion qui a tourné juste avant, avec l'appareil qui l'a déclenchée
  for (let k = 0; k < 2 && !out.length; k++) try {
    const list = await ewList(true);
    const rules = list.filter((x) => /intrusion|mvt haut/i.test(x.n) && !/^tempo intrusion/i.test(x.n) && x.l && tLoc(x.l) >= t0 - 120000);
    for (const x of rules.slice(0, 10)) {
      const rh = await ewRuleHisto(x.id, 10);
      const hits = rh.filter((y) => { const d = t0 - tLoc(y.at); return d >= -5000 && d <= 120000; });
      for (const y of hits) {
        // règle relancée par l'armement (état de l'alarme ou zone) : c'est le détecteur de la règle, encore en mouvement, qui compte
        if (y.p === String(W.status) || (W.zones || []).includes(y.p)) {
          // une règle qui surveille plusieurs détecteurs ne dit pas lequel : on laisse alors l'historique des détecteurs trancher
          const R = await ewRule(x.id), cs = R.crit.filter((z) => z.k !== 'e' && z.k !== 'i' && String(z.p) !== String(W.status) && !(W.zones || []).includes(String(z.p)));
          if (cs.length === 1) add(cs[0].p, cs[0].pn, y.at, true);
        } else add(y.p, y.pn, y.at);
      }
    }
  } catch (e) {}
  // sinon : les portes et détecteurs qui se sont déclenchés dans les 2 minutes avant (historique eedomus)
  if (!out.length) {
    const fmt = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    for (const x of W.motion.concat(W.doors)) for (let k = 0; k < 2; k++) {
      try {
        const h = await eedomus('get', 'action=periph.history&periph_id=' + x.id + '&start_date=' + encodeURIComponent(fmt(t0 - 120000)) + '&end_date=' + encodeURIComponent(fmt(t0 + 30000)));
        const on = (((h && h.body && h.body.history) || [])).filter((e) => /^(mouvement|ouvert)/i.test(String(e[0]))).map((e) => String(e[1])).sort();
        if (on.length) add(x.id, x.name, on[on.length - 1] <= t ? on[on.length - 1] : on[0]);
        break;
      } catch (e) { await new Promise((ok) => setTimeout(ok, 1000)); }
    }
  }
  out.sort((a, b) => (a.at < b.at ? -1 : 1));
  out.how = how;
  return out;
}
function intrHow(h) {
  if (!h || !h.src) return '';
  if (/r.gle|macro/i.test(h.src)) return '';
  return 'déclenchée à la main (' + h.src + (h.det ? ' : ' + h.det : '') + ')';
}
function intrText(src) {
  if (src.how && intrHow(src.how)) return intrHow(src.how);
  if (!src.length) return 'origine inconnue';
  return src.map((x) => (x.kind === 'door' ? x.name + ' ouverte' : 'mouvement ' + x.name) + (x.arm ? ' déjà en cours au moment de l’armement' : '') + (x.at ? ' à ' + x.at.slice(11, 16).replace(':', 'h') : '')).join(', ');
}
// où sont les personnes (dernière position OwnTracks), par exemple « Prénom : à la maison »
async function whereText() {
  try {
    const home = (SD.route && SD.route.from) || CFG.meteoPos || null, L = SD.loc || {}, out = [];
    for (const k of Object.keys(L).sort()) {
      const x = L[k]; if (!x || !x.name) continue;
      const d = home ? geoDist(x, home) : null, atHome = d != null && d <= Math.max(150, Math.min(400, x.acc || 0));
      let pl = atHome ? 'à la maison' : 'loin de la maison';
      if (!atHome) { try { const q = await placeOf(x.lat, x.lon); if (q) pl = q; } catch (e) {} if (d != null && d > 1000) pl += ' (' + Math.round(d / 1000) + ' km)'; }
      const old = Date.now() - x.at > 3600000 ? ' (position de ' + new Date(x.at + 3600000).toISOString().slice(11, 16).replace(':', 'h') + ')' : '';
      out.push(x.name + ' : ' + pl + old);
    }
    return out.length ? out.join(' · ') : '';
  } catch (e) { return ''; }
}
async function intrusionWatch(sb) {
  const W = CFG.alarmW, I = SD.intr = SD.intr || {};
  const chg = sb ? String(sb.last_value_change || '') : '';
  if (!chg || I.chg === chg) return;
  const prev = I.chg; I.chg = chg;
  if (!prev) return; // premier passage : rien à comparer
  const h = await eedomus('get', 'action=periph.history&periph_id=' + W.status + '&start_date=' + encodeURIComponent(prev));
  let ev = (((h && h.body && h.body.history) || [])).filter((x) => /intrusion|sirene|sir.ne/i.test(String(x[0])) && String(x[1]) > (I.last || '')).map((x) => ({ v: String(x[0]), at: String(x[1]) }));
  // eedomus n'enregistre plus ces changements : notre propre historique (alarmOwnWatch, juste avant)
  if (!ev.length) ev = ((SD.alarmOwn && SD.alarmOwn.ev) || []).filter((x) => x.id === String(W.status) && /intrusion|sir/i.test(x.v) && x.at > (I.last || '') && x.at >= String(prev).slice(0, 19)).map((x) => ({ v: x.v, at: x.at }));
  if (!ev.length) return;
  ev.sort((a, b) => (a.at < b.at ? -1 : 1));
  I.last = ev[ev.length - 1].at;
  const siren = ev.some((x) => /sir/i.test(x.v)), t = ev[0].at;
  const src = await intrusionOrigin(t), txt = intrText(src);
  const ringing = String(sb.last_value) === '14';
  const manual = intrHow(src.how), who = await whereText();
  const kindTxt = src.some((x) => x.kind === 'door') ? (src.some((x) => x.kind === 'motion') ? ' (porte + volumétrique)' : ' (porte)') : src.length ? ' (volumétrique)' : '';
  await pushNotify({ tag: 'alarm', title: (siren ? '🚨 Alarme' + kindTxt + ' : ' : '⚠️ Intrusion' + kindTxt + ' : ') + (manual ? 'déclenchée à la main' : src.length ? src.map((x) => x.name).filter((x, i, a) => a.indexOf(x) === i).join(', ') : 'origine inconnue'),
    body: txt.charAt(0).toUpperCase() + txt.slice(1) + (siren ? (ringing ? ' · la sirène sonne' : ' · sirène déclenchée') : ' · la sirène part si l’alarme n’est pas coupée') + ' · regarde les caméras' + (who ? ' · ' + who : ''), badge: 1 });
  if (ringing) SD.alarmRing = { on: true, at: t.slice(11, 16).replace(':', 'h'), remind: Date.now(), src: txt };
  SD.intrLog = (SD.intrLog || []).concat([{ at: t, siren, src, how: src.how || null }]).slice(-20);
}
// alertes des 30 derniers jours, retrouvées dans l'historique (à la demande de l'appli, gardé 15 min)
async function intrRecent() {
  if (SD.intrRec4 && SD.intrRec4.at > Date.now() - 900000) return SD.intrRec4.log;
  const W = CFG.alarmW, from = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10) + ' 00:00:00';
  const h = await eedomus('get', 'action=periph.history&periph_id=' + W.status + '&start_date=' + encodeURIComponent(from));
  const ev = (((h && h.body && h.body.history) || [])).filter((x) => /intrusion|sir/i.test(String(x[0]))).map((x) => ({ v: String(x[0]), at: String(x[1]) })).sort((a, b) => (a.at < b.at ? -1 : 1));
  const eps = [];
  ev.forEach((x) => { const e = eps[eps.length - 1]; if (e && tLoc(x.at) - tLoc(e.end) <= 180000) { e.end = x.at; if (/sir/i.test(x.v)) e.siren = true; } else eps.push({ at: x.at, end: x.at, siren: /sir/i.test(x.v) }); });
  const log = [];
  for (const e of eps.slice(-6)) { let src = await intrusionOrigin(e.at); if (!src.length && !src.how) src = await intrusionOrigin(e.at); log.push({ at: e.at, siren: !!e.siren, src, how: src.how || null }); }
  const known = {}; log.forEach((x) => { known[x.at] = 1; });
  const all = log.concat((SD.intrLog || []).filter((x) => !known[x.at])).sort((a, b) => (a.at < b.at ? -1 : 1)).slice(-20);
  SD.intrRec4 = { at: Date.now(), log: all }; SD.intrLog = all;
  return all;
}
// alarme qui vient de s'armer alors que quelqu'un RENTRE (il se rapproche et est à moins de 2 km, ou est rentré depuis moins de 15 min) : on prévient.
// Quelqu'un qui s'éloigne (il part de la maison) ne déclenche rien.
async function armArrivalWatch(sb) {
  const chg = sb ? String(sb.last_value_change || '') : '', st = sb ? String(sb.last_value) : '';
  const A = SD.armW = SD.armW || {};
  if (!chg || A.chg === chg) return;
  const first = !A.chg; A.chg = chg;
  if (first || st !== '12') return;
  const home = (SD.route && SD.route.from) || CFG.meteoPos || null; if (!home) return;
  const L = SD.loc || {}, H = SD.locHist || {}, now = Date.now(), who = [];
  Object.keys(L).forEach((k) => {
    const x = L[k]; if (!x || !x.name || now - x.at > 1800000) return;
    const d = geoDist(x, home), atHome = d <= Math.max(150, Math.min(400, x.acc || 0));
    // positions assez précises ; celles des 15 dernières minutes, plus la dernière position plus ancienne (moins d'1 h) comme point de départ
    const pts = (H[k] || []).filter((q) => (q[3] == null || q[3] <= 300) && q[0] > now - 3600000), dist = (q) => geoDist({ lat: q[1], lon: q[2] }, home);
    const rec = pts.filter((q) => q[0] > now - 900000), old = pts.filter((q) => q[0] <= now - 900000).pop();
    if (!rec.length) return;
    // à la maison dans la dernière demi-heure : il part (départ du matin, du midi…), il ne rentre pas
    if (!atHome && pts.some((q) => q[0] > now - 1800000 && dist(q) <= 400)) return;
    const before = dist(old || rec[0]), far = Math.max.apply(null, rec.map(dist)), near = Math.min.apply(null, rec.map(dist));
    // il était plus près (ou à la maison) dans le quart d'heure : il repart, il ne rentre pas (ex. retour du midi puis départ)
    if (!atHome && d <= 2000 && before > d + 100 && near >= d - 50) who.push(x.name + (d >= 500 ? ' est à ' + String(Math.round(d / 100) / 10).replace('.', ',') + ' km et se rapproche' : ' est tout près et se rapproche'));
    else if (atHome && far > 400) who.push(x.name + ' est devant la porte');
  });
  if (!who.length) return;
  const txt = who.length > 1 ? who.slice(0, -1).join(', ') + ' et ' + who[who.length - 1] : who[0];
  const names = who.map((w) => w.split(' ')[0]), nm = names.length > 1 ? names.slice(0, -1).join(', ') + ' et ' + names[names.length - 1] : names[0];
  await pushNotify({ tag: 'armarr', title: '🔔 Alarme activée alors que ' + nm + (names.length > 1 ? ' arrivent' : ' arrive'), body: txt + ' de la maison. L’alarme vient de s’activer toute seule car plus personne n’était à la maison. Pense à la couper (appli Maison, onglet Alarme) avant d’ouvrir la porte, sinon la sirène se déclenchera.', badge: 1 });
}
// Historique de l'alarme tenu par le serveur : depuis le 31/12/2026, eedomus n'enregistre plus les changements de l'alarme
// et de ses zones faits par ses règles. Dès que l'alarme ou une zone change (vu toutes les 30 s), on relit la liste des règles :
// chaque valeur (Activée, Tempo Intrusion Détectée, Sirene, Desactivée, OUI, NON…) y a sa date de dernier passage,
// et la règle qui a tourné à la même seconde dit pourquoi (Coucher, Famille partie…). 30 jours gardés.
// Historique des détecteurs de mouvement, portes, portail et garage tenu par le serveur (copie de secours de celui d'eedomus) :
// chaque changement vu toutes les 30 s, avec son heure exacte. Format court [id, état, date] : environ 50 octets par
// événement, quelques centaines par jour : mouvements 7 jours, ouvertures 30 jours (moins de 300 Ko).
function sensOwnWatch(by) {
  const W = CFG.alarmW, S = SD.sensOwn = SD.sensOwn || { chg: {}, ev: [] };
  const mot = {}; W.motion.forEach((x) => { mot[x.id] = 1; });
  const ids = W.motion.map((x) => x.id).concat((CFG.logs.doors || []).map((x) => String(x.id)));
  ids.forEach((id) => {
    const b = by[id]; if (!b) return; const c = String(b.last_value_change || '').slice(0, 19);
    if (S.chg[id] === c) return;
    const had = S.chg[id] !== undefined; S.chg[id] = c; if (!had || !c) return;
    let t = String(b.last_value_text || b.last_value || '');
    if (mot[id]) t = String(b.last_value) === '100' ? 'Mouvement' : 'Aucun mouvement';
    S.ev.push([id, t.slice(0, 30), c]);
  });
  // mouvements : 7 jours ; ouvertures (portes, portail, garage) : 30 jours
  const l7 = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10), l30 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  if (S.ev.length && (S.ev[0][2] < l7 || S.ev.length > 9000)) {
    const m = S.ev.filter((e) => mot[e[0]] && e[2] >= l7).slice(-6000), d = S.ev.filter((e) => !mot[e[0]] && e[2] >= l30).slice(-3000);
    S.ev = m.concat(d).sort((a, b) => (a[2] < b[2] ? -1 : 1));
  }
}
async function alarmOwnOrigin(A) {
  const W = CFG.alarmW;
  A.ev.forEach((e) => { if (e.src === 'Autre (appli, API)') e.src = 'Appli eedomus (ou autre outil), pas l’appli Maison'; });
  // intrusion ou sirène : quel détecteur ou quelle porte (une seule recherche par événement)
  for (const e of A.ev) {
    if (e.id !== String(W.status) || !/intrusion|sir/i.test(e.v) || e.oTry === 2) continue;
    e.oTry = 2;
    try { e.o = (await intrusionOrigin(e.at)).map((x) => ({ k: x.kind, n: x.name, at: String(x.at || '').slice(11, 19), arm: !!x.arm })); } catch (er) {}
    // ce qui a lancé la règle d'intrusion (historique de la règle) : un détecteur, une porte, ou l'armement lui-même
    try {
      const R = (await ewList(false)).find((x) => x.n === e.det);
      if (R) {
        const rh = await ewRuleHisto(R.id, 10), t0 = tLoc(e.at);
        const y = rh.filter((q) => Math.abs(t0 - tLoc(q.at)) <= 5000).sort((a, b) => Math.abs(t0 - tLoc(a.at)) - Math.abs(t0 - tLoc(b.at)))[0];
        if (y) { const arm = y.p === String(W.status) || (W.zones || []).includes(y.p), nm = arm ? null : intrName(y.p, y.pn);
          e.trig = { arm, k: nm ? nm.kind : null, n: nm ? nm.name : (y.p === String(W.status) ? 'armement de l’alarme' : 'changement de zone'), at: y.at.slice(11, 19) }; }
      }
    } catch (er) {}
  }
}
async function alarmOwnWatch(by) {
  const W = CFG.alarmW, A = SD.alarmOwn = SD.alarmOwn || { chg: {}, seen: {}, ev: [] };
  const ids = [W.status].concat(W.zones || []);
  let moved = false;
  const zn = { '1029080': 'Portes', '1029099': 'Détecteurs du bas', '1029098': 'Détecteurs de l’étage', '922325': 'Mode', '3532306': 'Invité' };
  ids.forEach((id) => { const b = by[id]; if (!b) return; const c = String(b.last_value_change || ''); if (A.chg[id] !== c) {
    if (A.chg[id] !== undefined) { moved = true;
      // zones et réglages : leur nouvel état, à l'heure exacte du changement (lu toutes les 30 s)
      if (id !== String(W.status)) { const v = String(b.last_value); A.ev.push({ id, v: (zn[id] || 'Zone') + ' : ' + (id === '922325' ? (v === '0' ? 'Automatique' : 'Manuel') : v === '1' ? 'OUI' : 'NON'), at: c.slice(0, 19), src: '', det: '' }); }
    }
    A.chg[id] = c; } });
  // eedomus met quelques secondes à noter la règle dans sa liste : on la relit pendant 5 min après chaque changement
  if (moved || A.pend === undefined) A.pend = Date.now() + 300000;
  const first = A.v !== 4; if (!moved && !first && !(A.pend > Date.now())) return alarmOwnOrigin(A);
  if (first) { A.seen = {}; A.ev = A.ev.filter((e) => e.id !== String(W.status)); }
  const list = await ewList(true), names = await ewNames();
  const norm = (g) => String(g || '').replace(/[ ]+/g, ' ').trim();
  // groupe d'une règle de menu : « [nom de l'appareil pièce] »
  const pre = ids.filter((id) => names[id]).map((id) => ['[' + norm(names[id]), id]).sort((a, b) => b[0].length - a[0].length);
  const gid = (g) => { g = norm(g); const m = pre.find((q) => g.indexOf(q[0]) === 0 && (g.charAt(q[0].length) === ' ' || g.charAt(q[0].length) === ']')); return m ? m[1] : null; };
  const others = list.filter((x) => x.l && norm(x.g).charAt(0) !== '[');
  list.forEach((x) => {
    const id = gid(x.g); if (!id || !x.l) return;
    if (A.seen[x.id] === x.l) return;
    const had = A.seen[x.id] !== undefined; A.seen[x.id] = x.l;
    if (!had && first && tLoc(x.l) < Date.now() + 3600000 - 24 * 3600000) return; // premier passage : on reprend seulement les dernières 24 h
    // la règle qui l'a fait : lancée juste avant ou à la même seconde ; une intrusion vient d'une règle « Intrusion » ;
    // « Désarmée : arrêt des sirènes » est une suite du désarmement, pas sa cause
    const t = tLoc(x.l), bad = /intrusion|sir/i.test(x.n);
    const c2 = others.filter((y) => { const d = t - tLoc(y.l); return d >= 0 && d <= 3000 && /alarme|pr.sence/i.test(y.n) && !/d.sarm.e : arr.t/i.test(y.n); })
      .sort((a, b) => ((bad ? (/intrusion/i.test(b.n) ? 1 : 0) - (/intrusion/i.test(a.n) ? 1 : 0) : 0) || (tLoc(b.l) - tLoc(a.l))));
    const why = c2.length ? c2[0].n : '';
    // pas une règle : commande de l'appli Maison (on sait de quel téléphone), sinon l'appli eedomus ou un autre outil
    const cm = why ? null : (SD.cmdLog || []).filter((q) => Math.abs(tLoc(q.at) - t) <= 20000).pop();
    A.ev.push({ id, v: x.n, at: x.l, src: why ? 'Règle' : cm ? 'Appli Maison' + (cm.who ? ' · ' + cm.who : '') : 'Appli eedomus (ou autre outil), pas l’appli Maison', det: why });
  });
  A.ev.forEach((e) => { if (e.id !== String(W.status) && !e.det && e.at) { const t = tLoc(e.at), y = others.filter((q) => { const d = t - tLoc(q.l); return d >= 0 && d <= 3000 && /alarme|pr.sence/i.test(q.n); })[0]; if (y) { e.det = y.n; e.src = 'Règle'; } } });
  A.init = 1; A.v = 4;
  await alarmOwnOrigin(A);
  const lim = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  A.ev = A.ev.filter((e) => e.at >= lim).sort((a, b) => (a.at < b.at ? -1 : 1)).slice(-500);
}
async function alarmWatch(r) {
  const W = CFG.alarmW; if (!W) return;
  const by = {}; [].concat(r.body).forEach((b) => { by[String(b.periph_id)] = b; });
  try { sensOwnWatch(by); } catch (e) {}
  try { await alarmOwnWatch(by); SD.alarmOwnErr = null; } catch (e) { SD.alarmOwnErr = String(e && (e.stack || e.message) || e).slice(0, 300); }
  try { await intrusionWatch(by[W.status]); } catch (e) {}
  try { await armArrivalWatch(by[W.status]); } catch (e) {}
  const st = by[W.status] ? String(by[W.status].last_value) : null;
  const ring = st === '14' || W.sirens.some((id) => by[id] && String(by[id].last_value) === '100');
  const A = SD.alarmRing = SD.alarmRing || {}, hm = () => localNow().slice(11, 16).replace(':', 'h');
  if (ring && (!A.on || Date.now() - A.remind > 180000)) {
    // détecteurs en mouvement ou déclenchés dans les 5 dernières minutes
    const lim = localNow().slice(0, 19).replace('T', ' ');
    const recent = W.motion.filter((m) => { const b = by[m.id]; if (!b) return false; if (Number(b.last_value) > 0) return true;
      const t = new Date(String(b.last_value_change).replace(' ', 'T') + 'Z').getTime(), n = new Date(lim + 'Z').getTime(); return n - t < 300000; }).map((m) => m.name);
    const who = await whereText();
    await pushNotify({ tag: 'alarm', title: '🚨 L’alarme de la maison sonne !', body: (A.on ? 'Toujours en alarme (depuis ' + A.at + ')' : 'Déclenchée à ' + hm()) +
      (A.src ? ' · ' + A.src : recent.length ? ' · mouvement : ' + recent.join(', ') : '') + ' · regarde les caméras' + (who ? ' · ' + who : ''), badge: 1 });
    SD.alarmRing = { on: true, at: A.on ? A.at : hm(), remind: Date.now(), src: A.src || null };
  } else if (!ring && A.on) {
    await pushNotify({ tag: 'alarm', title: 'L’alarme ne sonne plus', body: 'Fin de l’alarme à ' + hm() + (st === '0' ? ' · alarme désactivée' : ''), badge: 0 });
    SD.alarmRing = { on: false };
  }
}
async function ntCameras(fresh) {
  if (!fresh && SD.ntCams && SD.ntCams.at > Date.now() - 30000) return SD.ntCams.data;
  const H = await ntHomes();
  const out = [], events = [], vpnBy = {};
  const homeIds = [...new Set(H.cams.map((c) => c.home))];
  for (const hid of homeIds) {
    const st = await nt('GET', 'homestatus', { home_id: hid });
    const mods = {}; ((st.body && st.body.home && st.body.home.modules) || []).forEach((m) => { mods[m.id] = m; });
    H.cams.filter((c) => c.home === hid).forEach((c) => {
      const m = mods[c.id] || {}, vpn = m.vpn_url || null;
      vpnBy[c.id] = vpn;
      out.push({ id: c.id, name: c.name, type: c.type, on: m.monitoring === 'on', status: m.monitoring || m.status || null,
        light: m.floodlight || null, live: vpn ? vpn + '/live/files/high/index.m3u8' : null, liveLow: vpn ? vpn + '/live/files/low/index.m3u8' : null,
        snapshot: vpn ? vpn + '/live/snapshot_720.jpg' : null });
    });
    try {
      const ev = await nt('GET', 'getevents', { home_id: hid, size: 30 });
      ((ev.body && ev.body.home && ev.body.home.events) || []).forEach((e) => {
        const sub = (e.subevents || [])[0] || {};
        const vpn = vpnBy[e.module_id];
        // Clip vidéo de l'événement, lu depuis la carte SD de la caméra (tant que la caméra est en ligne)
        const video = vpn && e.video_id && (!e.video_status || e.video_status === 'available') ? vpn + '/vod/' + e.video_id + '/files/high/index.m3u8' : null;
        events.push({ id: e.id, camera: e.module_id, time: e.time, type: sub.type || e.type, message: e.message || null,
          snapshot: (sub.snapshot && sub.snapshot.url) || (e.snapshot && e.snapshot.url) || null, video });
      });
    } catch (e) { /* événements facultatifs */ }
  }
  events.sort((a, b) => b.time - a.time);
  const data = { ok: true, cameras: out, events: events.slice(0, 15), at: new Date().toISOString() };
  SD.ntCams = { at: Date.now(), data };
  return data;
}
// ---------------- Imou (caméras) ----------------
// Quotas gratuits : 30 000 requêtes et 2 Go de vidéo. Photos seulement à la demande, tout est mis en cache.
function md5(str) {
  // MD5 en JavaScript pur (le module crypto peut être interdit dans le nœud Code de n8n).
  function rh(n) { let s = ''; for (let j = 0; j <= 3; j++) s += ((n >> (j * 8 + 4)) & 0x0F).toString(16) + ((n >> (j * 8)) & 0x0F).toString(16); return s; }
  function ad(x, y) { const l = (x & 0xFFFF) + (y & 0xFFFF); return (((x >> 16) + (y >> 16) + (l >> 16)) << 16) | (l & 0xFFFF); }
  function rl(n, c) { return (n << c) | (n >>> (32 - c)); }
  function cm(q, a, b, x, s, t) { return ad(rl(ad(ad(a, q), ad(x, t)), s), b); }
  function ff(a, b, c, d, x, s, t) { return cm((b & c) | (~b & d), a, b, x, s, t); }
  function gg(a, b, c, d, x, s, t) { return cm((b & d) | (c & ~d), a, b, x, s, t); }
  function hh(a, b, c, d, x, s, t) { return cm(b ^ c ^ d, a, b, x, s, t); }
  function ii(a, b, c, d, x, s, t) { return cm(c ^ (b | ~d), a, b, x, s, t); }
  const u = unescape(encodeURIComponent(str)), nb = ((u.length + 8) >> 6) + 1, x = new Array(nb * 16).fill(0);
  for (let i = 0; i < u.length; i++) x[i >> 2] |= u.charCodeAt(i) << ((i % 4) * 8);
  x[u.length >> 2] |= 0x80 << ((u.length % 4) * 8); x[nb * 16 - 2] = u.length * 8;
  let a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
  for (let i = 0; i < x.length; i += 16) {
    const oa = a, ob = b, oc = c, od = d;
    a = ff(a, b, c, d, x[i], 7, -680876936); d = ff(d, a, b, c, x[i + 1], 12, -389564586); c = ff(c, d, a, b, x[i + 2], 17, 606105819); b = ff(b, c, d, a, x[i + 3], 22, -1044525330);
    a = ff(a, b, c, d, x[i + 4], 7, -176418897); d = ff(d, a, b, c, x[i + 5], 12, 1200080426); c = ff(c, d, a, b, x[i + 6], 17, -1473231341); b = ff(b, c, d, a, x[i + 7], 22, -45705983);
    a = ff(a, b, c, d, x[i + 8], 7, 1770035416); d = ff(d, a, b, c, x[i + 9], 12, -1958414417); c = ff(c, d, a, b, x[i + 10], 17, -42063); b = ff(b, c, d, a, x[i + 11], 22, -1990404162);
    a = ff(a, b, c, d, x[i + 12], 7, 1804603682); d = ff(d, a, b, c, x[i + 13], 12, -40341101); c = ff(c, d, a, b, x[i + 14], 17, -1502002290); b = ff(b, c, d, a, x[i + 15], 22, 1236535329);
    a = gg(a, b, c, d, x[i + 1], 5, -165796510); d = gg(d, a, b, c, x[i + 6], 9, -1069501632); c = gg(c, d, a, b, x[i + 11], 14, 643717713); b = gg(b, c, d, a, x[i], 20, -373897302);
    a = gg(a, b, c, d, x[i + 5], 5, -701558691); d = gg(d, a, b, c, x[i + 10], 9, 38016083); c = gg(c, d, a, b, x[i + 15], 14, -660478335); b = gg(b, c, d, a, x[i + 4], 20, -405537848);
    a = gg(a, b, c, d, x[i + 9], 5, 568446438); d = gg(d, a, b, c, x[i + 14], 9, -1019803690); c = gg(c, d, a, b, x[i + 3], 14, -187363961); b = gg(b, c, d, a, x[i + 8], 20, 1163531501);
    a = gg(a, b, c, d, x[i + 13], 5, -1444681467); d = gg(d, a, b, c, x[i + 2], 9, -51403784); c = gg(c, d, a, b, x[i + 7], 14, 1735328473); b = gg(b, c, d, a, x[i + 12], 20, -1926607734);
    a = hh(a, b, c, d, x[i + 5], 4, -378558); d = hh(d, a, b, c, x[i + 8], 11, -2022574463); c = hh(c, d, a, b, x[i + 11], 16, 1839030562); b = hh(b, c, d, a, x[i + 14], 23, -35309556);
    a = hh(a, b, c, d, x[i + 1], 4, -1530992060); d = hh(d, a, b, c, x[i + 4], 11, 1272893353); c = hh(c, d, a, b, x[i + 7], 16, -155497632); b = hh(b, c, d, a, x[i + 10], 23, -1094730640);
    a = hh(a, b, c, d, x[i + 13], 4, 681279174); d = hh(d, a, b, c, x[i], 11, -358537222); c = hh(c, d, a, b, x[i + 3], 16, -722521979); b = hh(b, c, d, a, x[i + 6], 23, 76029189);
    a = hh(a, b, c, d, x[i + 9], 4, -640364487); d = hh(d, a, b, c, x[i + 12], 11, -421815835); c = hh(c, d, a, b, x[i + 15], 16, 530742520); b = hh(b, c, d, a, x[i + 2], 23, -995338651);
    a = ii(a, b, c, d, x[i], 6, -198630844); d = ii(d, a, b, c, x[i + 7], 10, 1126891415); c = ii(c, d, a, b, x[i + 14], 15, -1416354905); b = ii(b, c, d, a, x[i + 5], 21, -57434055);
    a = ii(a, b, c, d, x[i + 12], 6, 1700485571); d = ii(d, a, b, c, x[i + 3], 10, -1894986606); c = ii(c, d, a, b, x[i + 10], 15, -1051523); b = ii(b, c, d, a, x[i + 1], 21, -2054922799);
    a = ii(a, b, c, d, x[i + 8], 6, 1873313359); d = ii(d, a, b, c, x[i + 15], 10, -30611744); c = ii(c, d, a, b, x[i + 6], 15, -1560198380); b = ii(b, c, d, a, x[i + 13], 21, 1309151649);
    a = ii(a, b, c, d, x[i + 4], 6, -145523070); d = ii(d, a, b, c, x[i + 11], 10, -1120210379); c = ii(c, d, a, b, x[i + 2], 15, 718787259); b = ii(b, c, d, a, x[i + 9], 21, -343485551);
    a = ad(a, oa); b = ad(b, ob); c = ad(c, oc); d = ad(d, od);
  }
  return rh(a) + rh(b) + rh(c) + rh(d);
}
function nonceId() { return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => { const r = Math.random() * 16 | 0; return (ch === 'x' ? r : (r & 3 | 8)).toString(16); }); }
// Imou limite les appels (environ 30 000 par mois, compte gratuit, remis à zéro chaque mois) : on compte tout, par méthode
function imUse() {
  const m = localNow().slice(0, 7), U = SD.imUse = SD.imUse && SD.imUse.month === m ? SD.imUse : { month: m, n: 0, by: {} };
  return U;
}
async function imCall(method, params) {
  const U = imUse(); U.n++; U.by[method] = (U.by[method] || 0) + 1;
  const time = Math.floor(Date.now() / 1000), nonce = nonceId();
  const sign = md5('time:' + time + ',nonce:' + nonce + ',appSecret:' + CFG.im.secret);
  const base = (SD.im && SD.im.domain) || 'https://openapi-fk.easy4ip.com';
  let r;
  try {
    r = parse(await helpers.httpRequest({ method: 'POST', url: base + '/openapi/' + method, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ system: { ver: '1.0', appId: CFG.im.id, sign, time, nonce }, id: nonce, params }), json: false, timeout: 20000 }));
  } catch (e) { throw fail(502, 'imou', String(e.message || e)); }
  return r.result || r;
}
async function imToken(force) {
  if (!SD.im) SD.im = {};
  if (!force && SD.im.token && SD.im.exp > Date.now() + 600000) return SD.im.token;
  const r = await imCall('accessToken', {});
  if (r.code !== '0') throw fail(502, 'imou_auth', r.msg);
  SD.im.token = r.data.accessToken;
  SD.im.exp = Date.now() + Math.min(Number(r.data.expireTime || 259200), 259200) * 1000;
  if (r.data.currentDomain) SD.im.domain = String(r.data.currentDomain).replace(/:443$/, '');
  return SD.im.token;
}
async function im(method, params, retry) {
  const token = await imToken(false);
  const r = await imCall(method, Object.assign({ token }, params));
  if (!retry && (r.code === 'TK1002' || r.code === 'TK1004' || /token/i.test(r.msg || '') && r.code !== '0')) { await imToken(true); return im(method, params, true); }
  return r;
}
async function imDevices() {
  if (SD.imDev && SD.imDev.at > Date.now() - 3600000) return SD.imDev.list; // 1 h : la liste change rarement (quota Imou)
  const r = await im('listDeviceDetailsByPage', { page: 1, pageSize: 50 });
  if (r.code !== '0') throw fail(502, 'imou', r.msg);
  const list = [];
  ((r.data && r.data.deviceList) || []).forEach((d) => (d.channelList || d.channels || [{ channelId: '0' }]).forEach((c) => {
    list.push({ id: d.deviceId + ':' + (c.channelId || '0'), deviceId: d.deviceId, channelId: String(c.channelId || '0'),
      name: d.deviceName || c.channelName || d.deviceId, model: d.deviceModel || null,
      online: (c.channelStatus || d.deviceStatus) === 'online' });
  }));
  SD.imDev = { at: Date.now(), list };
  return list;
}
async function imLive(d) {
  SD.imLive = SD.imLive || {};
  const c = SD.imLive[d.id];
  if (c && c.at > Date.now() - 1800000) return c;
  const p = { deviceId: d.deviceId, channelId: d.channelId };
  let info = await im('getLiveStreamInfo', p);
  if (info.code !== '0') { await im('bindDeviceLive', Object.assign({ streamId: 1 }, p)); info = await im('getLiveStreamInfo', p); }
  const streams = (info.data && info.data.streams) || [];
  const pick = (sid) => { const s = streams.find((x) => Number(x.streamId) === sid && /^https|proto=https/.test(x.hls)); return s ? s.hls : null; };
  const out = { at: Date.now(), sd: pick(1), hd: pick(0) };
  SD.imLive[d.id] = out;
  return out;
}
async function imSnap(d) {
  SD.imSnap = SD.imSnap || {};
  const c = SD.imSnap[d.id];
  if (c && c.at > Date.now() - 600000) return c.url; // 10 min (quota Imou)
  const r = await im('setDeviceSnapEnhanced', { deviceId: d.deviceId, channelId: d.channelId });
  const url = r.code === '0' && r.data ? r.data.url : null;
  SD.imSnap[d.id] = { at: Date.now(), url };
  return url;
}
async function imou(b) {
  if (!CFG.im) throw fail(503, 'imou_not_configured');
  if (b.action === 'im.usage') return { ok: true, usage: imUse() }; // appels Imou du mois (quota)
  if (b.action === 'im.cameras') {
    const devs = await imDevices();
    // toutes les caméras en même temps (au lieu d'une par une)
    const cams = await Promise.all(devs.map(async (d) => {
      const cam = { id: d.id, name: d.name, model: d.model, on: d.online, live: null, liveHd: null, snapshot: null };
      if (d.online) {
        const [l, sn] = await Promise.all([imLive(d).catch(() => null), b.snaps ? imSnap(d).catch(() => null) : null]);
        if (l) { cam.live = l.sd; cam.liveHd = l.hd; }
        cam.snapshot = sn;
      }
      return cam;
    }));
    return { ok: true, cameras: cams, at: new Date().toISOString() };
  }
  // Enregistrements de la carte SD d'une caméra, pour une journée (format AAAA-MM-JJ)
  if (b.action === 'im.records') {
    const d = (await imDevices()).find((x) => x.id === b.cam);
    if (!d || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(b.date))) throw fail(403, 'not_allowed');
    SD.imRec = SD.imRec || {};
    const key = d.id + '|' + b.date, c = SD.imRec[key];
    if (c && c.at > Date.now() - 60000) return c.data;
    const p = { deviceId: d.deviceId, channelId: d.channelId, beginTime: b.date + ' 00:00:00', endTime: b.date + ' 23:59:59', type: 'All' };
    const all = [];
    for (let page = 0; page < 4; page++) {
      const r = await im('queryLocalRecords', Object.assign({ queryRange: (page * 100 + 1) + '-' + (page * 100 + 100) }, p));
      if (r.code !== '0') { if (page === 0 && !/not.*exist|no.*record/i.test(r.msg || '')) throw fail(502, 'imou', r.msg); break; }
      const recs = (r.data && (r.data.records || r.data.recordList)) || [];
      recs.forEach((x) => all.push({ begin: x.beginTime, end: x.endTime, type: x.type || null, size: x.fileLength || null }));
      if (recs.length < 100) break;
    }
    all.sort((x, y) => (x.begin < y.begin ? 1 : -1));
    const data = { ok: true, cam: d.id, date: b.date, records: all };
    SD.imRec[key] = { at: Date.now(), data };
    Object.keys(SD.imRec).forEach((k) => { if (SD.imRec[k].at < Date.now() - 600000) delete SD.imRec[k]; });
    return data;
  }
  // Alertes Imou d'une journée (personne, véhicule, animal, mouvement) : pour légender les enregistrements
  if (b.action === 'im.alarms') {
    const d = (await imDevices()).find((x) => x.id === b.cam);
    if (!d || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(String(b.date))) throw fail(403, 'not_allowed');
    SD.imAl = SD.imAl || {};
    const P = parisParts(), today = P.year + '-' + P.month + '-' + P.day, key = d.id + '|' + b.date, c = SD.imAl[key];
    const dayEnd = new Date(b.date + 'T23:59:59+01:00').getTime() + 15 * 60000;
    if (c && (b.date < today && c.at > dayEnd ? true : c.at > Date.now() - 120000)) return c.data;
    const out = []; let next = '-1';
    for (let page = 0; page < 10; page++) {
      const r = await im('getAlarmMessage', { deviceId: d.deviceId, channelId: d.channelId, beginTime: b.date + ' 00:00:00', endTime: b.date + ' 23:59:59', count: '100', nextAlarmId: next });
      if (r.code !== '0') break;
      const L = (r.data && r.data.alarms) || [];
      L.forEach((a) => out.push({ time: Number(a.time) || 0, kind: String(a.msgType || '') + ' ' + String(a.labelType || '') }));
      if (L.length < 100 || !r.data.nextAlarmId || String(r.data.nextAlarmId) === next) break;
      next = String(r.data.nextAlarmId);
    }
    const data = { ok: true, cam: d.id, date: b.date, alarms: out };
    SD.imAl[key] = { at: Date.now(), data };
    Object.keys(SD.imAl).forEach((k) => { if (SD.imAl[k].at < Date.now() - 3 * 86400000) delete SD.imAl[k]; });
    return data;
  }
  // Lien de lecture HLS d'un enregistrement (valable quelques minutes)
  if (b.action === 'im.playback') {
    const d = (await imDevices()).find((x) => x.id === b.cam);
    const re = /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/;
    if (!d || !re.test(String(b.begin)) || !re.test(String(b.end)) || String(b.begin).slice(0, 10) !== String(b.end).slice(0, 10)) throw fail(403, 'not_allowed');
    const r = await im('createDeviceRecordHls', { deviceId: d.deviceId, channelId: d.channelId, beginTime: b.begin, endTime: b.end, recordType: 'localRecord', streamId: b.sd ? 1 : 0 });
    if (r.code !== '0' || !r.data || !r.data.url) throw fail(502, 'imou', r.msg);
    return { ok: true, url: r.data.url };
  }
  throw fail(400, 'unknown_action');
}

// ---------------- Relais caméras (machine virtuelle de la Freebox) ----------------
// Le relais enregistre les caméras Imou et sert les clips de la Présence en HTTPS, depuis la maison.
// Le serveur ne fait que délivrer des jetons signés (valables 1 jour) : les vidéos vont directement du relais à l'iPhone.
// Jumelage : l'appli demande un code (relay.pair), on le tape dans la VM, qui reçoit la clé commune.
// Ensuite la VM se signale toutes les 15 min (adresse publique, état) avec une signature faite avec cette clé.
async function relay(b) {
  const R = SD.relay = SD.relay || {};
  if (b.action === 'relay.pair') {
    R.pair = { code: String(100000 + Math.floor(Math.random() * 900000)), exp: Date.now() + 15 * 60000 };
    return { ok: true, code: R.pair.code, exp: R.pair.exp };
  }
  // Nom internet du relais (distinct de celui de la Freebox, pour marcher aussi en Wi-Fi à la maison) : transmis au relais
  if (b.action === 'relay.host') {
    const h = String(b.host || '').toLowerCase();
    if (!/^[a-z0-9-]+([.][a-z0-9-]+)+$/.test(h) || h.length > 100) throw fail(403, 'not_allowed');
    R.host = h;
    // adresse de secours (réseaux qui bloquent la principale, ex. Wi-Fi d'entreprise)
    const a = String(b.alt || '').toLowerCase();
    if (/^[a-z0-9-]+([.][a-z0-9-]+)+$/.test(a) && a.length <= 100) R.alt = a;
    return { ok: true, host: h, alt: R.alt || null };
  }
  if (b.action === 'relay.sign') {
    if (!R.url) return { ok: true, url: null };
    if (!R.seen || Date.now() - R.seen > 20 * 60000) await relayProbe(); // signal perdu ? on va voir nous-mêmes
    const exp = (Math.floor(Date.now() / 3600000) + 25) * 3600; // change toutes les heures : les vidéos restent en cache sur l'iPhone
    return { ok: true, url: R.url, alt: R.alt && R.url.indexOf(R.alt) < 0 ? 'https://' + R.alt : null, t: exp + '.' + hmac256hex(CFG.relay.secret, 'relais|' + exp), exp, seen: R.seen || null, status: R.status || null };
  }
  throw fail(400, 'unknown_action');
}
// Détections « personne » d'une journée, pour le résumé vidéo fabriqué par le relais (authentifié par sa signature)
// ---- Localisation (OwnTracks) : on ne garde que la dernière position de chaque personne, jamais d'historique ----
function otPass(tok) { return sha256hex('owntracks|' + tok).slice(0, 24); }
async function otIn() {
  const au = String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '');
  let user = '', pass = '';
  try { const raw = Buffer.from(au.replace(/^Basic +/i, ''), 'base64').toString('utf8'), i = raw.indexOf(':'); user = raw.slice(0, i); pass = raw.slice(i + 1); } catch (e) {}
  const idx = CFG.tokens.findIndex((t) => otPass(t) === pass);
  if (idx < 0) { SD.otFail = { at: Date.now(), user: user.slice(0, 20), plen: pass.length, hasAuth: !!au, p4: pass.slice(0, 4) }; return reply(401, []); }
  // « transition » : l'iPhone entre dans la zone de la maison (ou en sort) ; elle porte aussi la position
  if ((body._type === 'location' || body._type === 'transition') && isFinite(body.lat) && isFinite(body.lon)) {
    SD.loc = SD.loc || {};
    SD.loc['p' + idx] = { name: String(user || 'Moi').slice(0, 20), lat: Number(body.lat), lon: Number(body.lon), acc: Number(body.acc) || null,
      at: (Number(body.tst) || Math.floor(Date.now() / 1000)) * 1000, batt: isFinite(body.batt) ? Number(body.batt) : null, vel: isFinite(body.vel) ? Number(body.vel) : null };
    // déplacements des 7 derniers jours (choix de la famille) : [heure, lat, lon, précision], effacés au-delà de 7 jours
    SD.locHist = SD.locHist || {};
    const lim = Date.now() - 7 * 86400000, x = SD.loc['p' + idx];
    SD.locHist['p' + idx] = (SD.locHist['p' + idx] || []).filter((q) => q[0] > lim).concat([[x.at, Math.round(x.lat * 1e5) / 1e5, Math.round(x.lon * 1e5) / 1e5, x.acc]]).sort((a, b) => a[0] - b[0]).slice(-4000);
    try { await presArrive(x, body._type === 'transition' && body.event === 'enter'); } catch (e) {}
  }
  return reply(200, []);
}
function geoDist(a, b) { const k = Math.cos(a.lat * Math.PI / 180); return Math.hypot((a.lon - b.lon) * 111320 * k, (a.lat - b.lat) * 110540); }
async function placeOf(lat, lon) {
  SD.geo = SD.geo || {};
  const key = lat.toFixed(3) + ',' + lon.toFixed(3);
  if (SD.geo[key]) return SD.geo[key].t;
  let t = null;
  const R = SD.route || {};
  if (R.key) {
    try {
      const g = await helpers.httpRequest({ method: 'GET', url: 'https://api.tomtom.com/search/2/reverseGeocode/' + lat + ',' + lon + '.json?key=' + encodeURIComponent(R.key) + '&language=fr-FR', json: true, timeout: 10000 });
      const a = ((g.addresses || [])[0] || {}).address || {};
      t = [a.municipality || a.municipalitySubdivision, a.streetName].filter(Boolean).join(', ') || null;
    } catch (e) {}
  }
  const ks = Object.keys(SD.geo); if (ks.length > 200) ks.slice(0, 50).forEach((k) => { delete SD.geo[k]; });
  SD.geo[key] = { t, at: Date.now() };
  return t;
}
// ---- Cohérence présence : OwnTracks voit la personne loin de la maison, eedomus la croit encore présente → on passe eedomus à « absent » ----
// Prudence : position récente (moins de 15 min), précise (moins de 200 m), à plus de 500 m de la maison,
// et eedomus « présent » depuis au moins 10 min (pas juste après une arrivée). Une seule correction par départ, sans notification.
async function presWatch() {
  const L = SD.loc || {}, home = (SD.route && SD.route.from) || CFG.meteoPos || null;
  if (!home || !Object.keys(L).length) return;
  const PW = SD.presW = SD.presW || {};
  if (PW.at && PW.at > Date.now() - 60000) return;
  PW.at = Date.now();
  const away = Object.keys(L).map((k) => ({ k, x: L[k] })).filter((c) => Date.now() - c.x.at < 15 * 60000 && (c.x.acc || 0) <= 200 && geoDist(c.x, home) > 500);
  if (!away.length || !CFG.people.length) return;
  const r = await eedomus('get', 'action=periph.caract&periph_id=' + CFG.people.join(','));
  if (r.success !== 1) return;
  // prénom OwnTracks (sans accent) retrouvé dans le nom du module eedomus (« Présence <prénom> … »)
  const fold = (t) => String(t || '').normalize('NFD').replace(/[^A-Za-z]/g, '').toLowerCase();
  const by = {}, mods = [].concat(r.body);
  mods.forEach((b) => { by[String(b.periph_id)] = b; });
  const cand = away.map((c) => { const n = fold(c.x.name); const m = n.length >= 3 && mods.find((b) => fold(b.name).indexOf(n) >= 0); return m ? Object.assign(c, { id: String(m.periph_id) }) : null; }).filter(Boolean);
  for (const c of cand) {
    const b = by[c.id]; if (!b || String(b.last_value) !== '100') continue;
    const since = parisEpoch(b.last_value_change) * 1000; // heure de Paris
    if (Date.now() - since < 10 * 60000) continue;
    // arrivée vue par eedomus (Wi-Fi, téléphone) APRÈS la dernière position GPS : la position est périmée, on ne touche à rien
    // (le 8/12 : dernière position à 600 m à 17h42, arrivée à 17h44, remise « absente » à tort à 17h55 → sirène)
    if (since > c.x.at - 60000) continue;
    if (PW[c.id] && PW[c.id] > c.x.at - 60000) continue; // déjà corrigé pour ce départ
    await eedomus('set', 'action=periph.value&periph_id=' + c.id + '&value=0');
    PW[c.id] = Date.now();
    PW.log = (PW.log || []).concat([{ at: Date.now(), id: c.id, km: Math.round(geoDist(c.x, home) / 100) / 10 }]).slice(-20); // sans notification
  }
}
// ---- Arrivée : l'iPhone (OwnTracks) arrive à la maison, eedomus la croit absente → on passe eedomus à « présent » ----
// (choix de la famille : comme la caméra, la présence coupe l'alarme automatique). Position récente (moins de 10 min) :
// signal « entrée dans la zone Maison », ou position précise (moins de 200 m) à moins de 200 m de la maison.
async function presArrive(x, enter) {
  const home = (SD.route && SD.route.from) || CFG.meteoPos || null;
  if (!home || !CFG.people.length || Date.now() - x.at > 10 * 60000) return;
  if (!enter && ((x.acc || 0) > 200 || geoDist(x, home) > 200)) return;
  const PA = SD.presA = SD.presA || {};
  const fold = (t) => String(t || '').normalize('NFD').replace(/[^A-Za-z]/g, '').toLowerCase();
  const n = fold(x.name); if (n.length < 3) return;
  if (PA[n] && PA[n] > Date.now() - 5 * 60000) return; // déjà fait il y a moins de 5 min
  const r = await eedomus('get', 'action=periph.caract&periph_id=' + CFG.people.join(','));
  if (r.success !== 1) return;
  const m = [].concat(r.body).find((b) => fold(b.name).indexOf(n) >= 0);
  if (!m || String(m.last_value) === '100') return;
  PA[n] = Date.now();
  await eedomus('set', 'action=periph.value&periph_id=' + m.periph_id + '&value=100');
  PA.log = (PA.log || []).concat([{ at: Date.now(), id: String(m.periph_id), enter: !!enter }]).slice(-20);
}
// « AAAA-MM-JJ HH:MM:SS » à l'heure de Paris → secondes depuis 1970
function parisEpoch(str) {
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[ T]([0-9]{2}):([0-9]{2}):([0-9]{2})/.exec(String(str || '')); if (!m) return 0;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(asUtc)).forEach((x) => { p[x.type] = x.value; });
  const off = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - asUtc;
  return Math.round((asUtc - off) / 1000);
}
async function relayEvents(b) {
  const ts = Number(b.ts) || 0, day = String(b.date || '');
  if (Math.abs(Date.now() / 1000 - ts) > 300 || String(b.sig || '') !== hmac256hex(CFG.relay.secret, 'events|' + day + '|' + ts)) return reply(401, { ok: false, error: 'unauthorized' });
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)) return reply(400, { ok: false });
  const out = { ok: true, date: day, imou: {}, presence: [] };
  // résumé : seulement les caméras extérieures (et la Présence), seulement les personnes
  if (CFG.im) for (const d of (await imDevices()).filter((x) => CFG.relay.sumCams.includes(String(x.name).toLowerCase()))) {
    let al = null;
    try { const r = await imou({ action: 'im.alarms', cam: d.id, date: day }); al = r.alarms; out.imou[d.id] = al.filter((a) => /human|person/i.test(a.kind)).map((a) => a.time); } catch (e) { out.imou[d.id] = []; out.partial = true; }
    // caméra qui n'envoie aucune alerte à Imou (ex. garage) : on prend ses enregistrements de mouvement (carte SD) ;
    // le relais ne gardera que ceux où il voit vraiment une personne
    if (al && !al.length) {
      try {
        const r = await imou({ action: 'im.records', cam: d.id, date: day });
        out.imouRec = out.imouRec || {};
        out.imouRec[d.id] = (r.records || []).filter((x) => /motion/i.test(String(x.type || ''))).map((x) => [parisEpoch(x.begin), parisEpoch(x.end)]).filter((x) => x[0] && x[1] >= x[0]);
      } catch (e) {}
    }
  }
  if (CFG.nt) {
    try {
      const H = await ntHomes(), outdoor = H.cams.filter((c) => c.type === 'NOC').map((c) => c.id);
      const r = await netatmo({ action: 'nt.dayevents', date: day });
      out.presence = r.events.filter((e) => outdoor.includes(e.cam) && (e.types || []).includes('human')).map((e) => e.time);
    } catch (e) { out.partial = true; } // source indisponible : le relais ne conclura pas « personne », il réessaiera
  }
  return reply(200, out);
}
// Le signal du relais (toutes les 15 min) peut être perdu côté serveur quand deux exécutions se chevauchent :
// avant de le croire injoignable, le serveur l'interroge lui-même (état signé) et met à jour « vu » et l'état des caméras.
async function relayProbe() {
  const R = SD.relay || {};
  if (!R.url) return false;
  const exp = Math.floor(Date.now() / 1000) + 600, t = exp + '.' + hmac256hex(CFG.relay.secret, 'relais|' + exp);
  try {
    const j = await helpers.httpRequest({ method: 'GET', url: R.url + '/api/status?t=' + t, json: true, timeout: 8000 });
    if (!j || !j.ok) return false;
    R.seen = Date.now();
    R.status = { disk: j.disk || null, retention: j.retention || null, presence: j.presence || null,
      cams: (j.cams || []).slice(0, 12).map((c) => ({ id: String(c.id), ok: !!c.ok, gb: Number(c.gb) || 0, from: c.from || null })) };
    return true;
  } catch (e) { return false; }
}
// ---------------- Copie de sécurité des données (gardée sur la Freebox) ----------------
const BAK_KEYS = ['water', 'whp', 'gas', 'gasReal', 'gasMonths', 'gasPer', 'grdf', 'linky', 'carCfg', 'byd', 'bydSess', 'bydCons', 'cost', 'en', 'outh', 'agenda', 'delPlans', 'todoDone', 'zoneCol', 'ptNames',
  'push', 'locHist', 'presence', 'intrLog', 'flowLog', 'camMute', 'garageCalib', 'garageDues', 'guest', 'poolSeason'];
const BAK_SECRET = ['pass', 'password', 'tok', 'token', 'rt', 'idt', 'of', 'secret', 'user', 'email', 'refresh', 'access'];
function bakClean(v, depth) {
  if (!v || typeof v !== 'object' || depth > 8) return v;
  if (Array.isArray(v)) return v.map((x) => bakClean(x, depth + 1));
  const o = {}; Object.keys(v).forEach((k) => { if (!BAK_SECRET.includes(k)) o[k] = bakClean(v[k], depth + 1); }); return o;
}
function bakMake() { const o = { at: Date.now() }; BAK_KEYS.forEach((k) => { if (SD[k] != null) o[k] = bakClean(SD[k], 0); }); return o; }
function bakSizes() { const o = {}; BAK_KEYS.forEach((k) => { if (SD[k] != null) { try { o[k] = JSON.stringify(SD[k]).length; } catch (e) {} } }); return o; }
// complète sans rien écraser : ce que le serveur connaît déjà reste tel quel
function bakFill(dst, src, depth) {
  let n = 0;
  Object.keys(src).forEach((k) => {
    const s = src[k];
    if (dst[k] == null || (Array.isArray(dst[k]) && !dst[k].length && Array.isArray(s) && s.length)) { dst[k] = s; n++; }
    else if (depth < 3 && s && typeof s === 'object' && !Array.isArray(s) && typeof dst[k] === 'object' && !Array.isArray(dst[k])) n += bakFill(dst[k], s, depth + 1);
  });
  return n;
}
function bakRestore(B) {
  let n = 0;
  BAK_KEYS.forEach((k) => {
    if (!B[k] || typeof B[k] !== 'object') return;
    if (SD[k] == null) { SD[k] = B[k]; n++; } else if (typeof SD[k] === 'object') n += bakFill(SD[k], B[k], 0);
  });
  return n;
}
async function relayHello(b) {
  const R = SD.relay = SD.relay || {};
  const url = String(b.url || '');
  if (!/^https:[/][/][a-z0-9.-]+(:[0-9]+)?$/i.test(url)) return reply(400, { ok: false, error: 'bad_url' });
  const cams = async () => (CFG.im ? (await imDevices()).map((d) => ({ id: d.id, name: d.name, model: d.model })) : []);
  if (b.code) {
    if (!R.pair || R.pair.exp < Date.now() || String(b.code) !== R.pair.code) return reply(403, { ok: false, error: 'bad_code' });
    R.pair = null; R.url = url; R.seen = Date.now();
    return reply(200, { ok: true, secret: CFG.relay.secret, cams: await cams(), url });
  }
  const ts = Number(b.ts) || 0;
  if (Math.abs(Date.now() / 1000 - ts) > 300 || String(b.sig || '') !== hmac256hex(CFG.relay.secret, 'hello|' + url + '|' + ts)) return reply(401, { ok: false, error: 'unauthorized' });
  R.url = url; R.seen = Date.now();
  if (b.status && typeof b.status === 'object') R.status = { disk: b.status.disk || null, retention: b.status.retention || null,
    cams: (b.status.cams || []).slice(0, 12).map((c) => ({ id: String(c.id), ok: !!c.ok, gb: Number(c.gb) || 0, from: c.from || null })),
    presence: b.status.presence || null, bak: b.status.bak && typeof b.status.bak === 'object' ? { at: Number(b.status.bak.at) || null, sizes: b.status.bak.sizes || {} } : null };
  // caméra Présence : adresse chez Netatmo, pour que le relais l'enregistre en continu (il trouve ensuite son adresse locale)
  let presLive = null;
  // fresh : l'enregistreur a perdu le flux, adresse relue chez Netatmo (au plus une fois par minute)
  try { const cs = await ntCameras(!!b.fresh && !(SD.ntCams && SD.ntCams.at > Date.now() - 60000)); const pc = (cs.cameras || []).find((c) => c.type === 'NOC' && c.live); if (pc) presLive = pc.live.replace(/[/]live[/]files[/].*$/, ''); } catch (e) {}
  // Copie de sécurité des données sur la Freebox (toutes les 6 h) : historiques (eau, gaz, électricité, coûts, températures…),
  // réglages de l'appli (agenda, plannings, notifications…). Jamais de mot de passe ni de jeton : ces champs sont retirés.
  // Si le serveur a perdu une partie de sa mémoire (n8n peut l'écraser), la Freebox renvoie sa copie et on ne fait que compléter.
  let restored = 0;
  if (b.backup && typeof b.backup === 'object') restored = bakRestore(b.backup);
  else if (b.water && typeof b.water === 'object' && b.water.d) restored = bakRestore({ water: { d: b.water.d }, whp: b.water.h || {} }); // ancienne copie (eau seule)
  const bs = (b.status && b.status.bak) || {}, mine = bakSizes();
  const want = Object.keys(bs.sizes || {}).some((k) => BAK_KEYS.includes(k) && Number(bs.sizes[k]) > 200 && (mine[k] || 0) < Number(bs.sizes[k]) * 0.6) || (Number(b.status && b.status.water && b.status.water.days) || 0) > Object.keys((SD.water && SD.water.d) || {}).length;
  let backup = null;
  if (!R.bakAt || R.bakAt < Date.now() - 6 * 3600000 || restored) { backup = bakMake(); R.bakAt = Date.now(); }
  return reply(200, { ok: true, url, backup, restored, cfg: { byd: SD.byd ? { user: SD.byd.user, pass: SD.byd.pass, country: 'FR' } : { user: '', pass: '' }, retention: CFG.relay.retention, presRetention: CFG.relay.presRetention, host: R.host || null, alt: R.alt || null, presLive, bakWant: want } });
}

// ---------------- Smart Life / Tuya ----------------
function sha256Bytes(bytes) {
  // SHA-256 en JavaScript pur (le module crypto peut être interdit dans le nœud Code de n8n).
  const K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const l = bytes.length, withPad = ((l + 9 + 63) >> 6) << 6, m = new Uint8Array(withPad);
  m.set(bytes); m[l] = 0x80;
  const bits = l * 8; for (let i = 0; i < 8; i++) m[withPad - 1 - i] = Math.floor(bits / Math.pow(2, 8 * i)) & 0xff;
  const w = new Array(64);
  for (let o = 0; o < withPad; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = (m[o + 4 * i] << 24) | (m[o + 4 * i + 1] << 16) | (m[o + 4 * i + 2] << 8) | m[o + 4 * i + 3];
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  const out = new Uint8Array(32);
  H.forEach((v, i) => { out[4 * i] = v >>> 24; out[4 * i + 1] = (v >>> 16) & 0xff; out[4 * i + 2] = (v >>> 8) & 0xff; out[4 * i + 3] = v & 0xff; });
  return out;
}
function utf8(s) { const u = unescape(encodeURIComponent(s)), b = new Uint8Array(u.length); for (let i = 0; i < u.length; i++) b[i] = u.charCodeAt(i); return b; }
function hex(b) { return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join(''); }
function sha256hex(s) { return hex(sha256Bytes(utf8(s))); }
function hmac256hex(key, msg) {
  let k = utf8(key); if (k.length > 64) k = sha256Bytes(k);
  const kp = new Uint8Array(64); kp.set(k);
  const ip = kp.map((x) => x ^ 0x36), op = kp.map((x) => x ^ 0x5c), mb = utf8(msg);
  const inner = new Uint8Array(64 + mb.length); inner.set(ip); inner.set(mb, 64);
  const ih = sha256Bytes(inner), outer = new Uint8Array(96); outer.set(op); outer.set(ih, 64);
  return hex(sha256Bytes(outer));
}
${PUSH_LIB}
function pushKey(endpoint) { return sha256hex(String(endpoint)).slice(0, 16); }
// Envoie une notification à tous les iPhones abonnés (ou à un seul). Le texte attend dans une file, l'iPhone le récupère.
async function pushNotify(item, onlyKey) {
  if (!CFG.push) return 0;
  SD.push = SD.push || { subs: {}, delay: 2 };
  let sent = 0;
  for (const k of Object.keys(SD.push.subs)) {
    if (onlyKey && k !== onlyKey) continue;
    const s = SD.push.subs[k];
    if (s.off && s.off[item.tag] && item.tag !== 'test') continue; // alerte coupée sur cet iPhone
    const it = Object.assign({ at: Date.now() }, item);
    // historique gardé ici aussi (30 dernières) : l'iPhone le relit si le sien s'est effacé
    s.hist = (s.hist || []).concat([{ at: it.at, title: it.title, body: it.body || '', tag: it.tag || 'maison' }]).slice(-30);
    s.q = (s.q || []).filter((x) => x.at > Date.now() - 3600000 && x.tag !== item.tag).concat([it]).slice(-5);
    try {
      // Avec la clé de l'iPhone : le texte voyage chiffré DANS la notification (format « déclaratif » d'Apple, affiché même
      // si l'appli ne répond pas). Sans clé (ancienne inscription) : notification vide, l'iPhone vient chercher le texte.
      let hd = { TTL: '3600', Urgency: 'high', Authorization: 'vapid t=' + vapidJwt(s.endpoint, CFG.push) + ', k=' + CFG.push.pub };
      if (s.keys && s.keys.p256dh && s.keys.auth) {
        const tg = it.tag || 'maison', path = tg === 'garage' || tg === 'depart' ? '#logs=doors' : /^water/.test(tg) ? '#water' : tg === 'meteo' || tg === 'snow' || tg === 'storm' ? '#meteo' : tg === 'smoke' ? '#smoke' : '#notifs';
        const n = { title: it.title || 'Maison', body: it.body || '', navigate: (s.app || 'https://localhost/') + path, tag: tg, silent: false };
        if (it.badge != null) n.app_badge = String(it.badge);
        // format classique (iOS 16.4+) : un JSON simple, lu et affiché par l'appli ; le format « déclaratif » d'Apple était ignoré
        const plain = utf8(JSON.stringify(SD.push.fmt === 'decl' ? { web_push: 8030, notification: n } : { maison: 1, item: it }));
        const enc = webPushEncrypt(plain, s.keys.p256dh, s.keys.auth, b64urlDecode(CFG.push.d));
        hd['Content-Encoding'] = 'aes128gcm';
        OUT_PUSH.push({ json: { pushOut: { url: s.endpoint, headers: hd } }, binary: { data: { data: b64std(enc), mimeType: 'application/octet-stream', fileName: 'push.bin' } } });
        s.q = s.q.filter((x) => x !== it); s.lastOk = Date.now(); s.lastErr = null; sent++;
        continue;
      } else hd['Content-Length'] = '0';
      const r = await helpers.httpRequest({ method: 'POST', url: s.endpoint, body: '', json: false, returnFullResponse: true, ignoreHttpStatusErrors: true, timeout: 10000, headers: hd });
      const st = r.statusCode;
      if (st === 404 || st === 410) delete SD.push.subs[k];
      else if (st >= 200 && st < 300) { sent++; s.lastOk = Date.now(); s.lastErr = null; }
      else s.lastErr = st + ' ' + (typeof r.body === 'string' ? r.body : JSON.stringify(r.body || '')).slice(0, 120);
    } catch (e) { s.lastErr = String(e && e.message || e).slice(0, 120); }
  }
  return sent;
}
// Alerte « porte de garage ouverte depuis plus de N minutes » (vérifiée toutes les 30 s), rappel toutes les 30 min, puis « refermée »
// Message Telegram d'eedomus (module InfluBot, périphérique « Notifications Telegram ») : la valeur 18 envoie
// « Porte de garage ouverte depuis plus de 10 minutes ! Dois-je la fermer ? » avec un bouton OUI.
const TG_PERIPH = '1887810', TG_GARAGE = '18';
// eedomus n'envoie que si la valeur change : on repasse d'abord par 0 (« Ready », sans message), puis 18
async function garageTelegram() {
  try {
    await eedomus('set', 'action=periph.value&periph_id=' + TG_PERIPH + '&value=0');
    await new Promise((r) => setTimeout(r, 2500));
    await eedomus('set', 'action=periph.value&periph_id=' + TG_PERIPH + '&value=' + TG_GARAGE);
  } catch (e) { /* Telegram indisponible : la notification iPhone part quand même */ }
}
async function garageAlert() {
  if (!SD.garage) return;
  // notification iPhone seulement si un iPhone est inscrit ; le message Telegram part dans tous les cas
  const hasPush = !!(CFG.push && SD.push && Object.keys(SD.push.subs || {}).length);
  const notify = async (m) => { if (hasPush) await pushNotify(m); };
  const g = SD.garage, A = SD.garageAlert || {};
  const ms = (s) => Date.parse(String(s).replace(' ', 'T') + 'Z');
  const hm = (s) => String(s).slice(11, 16).replace(':', 'h');
  const dur = (m) => (m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0'));
  if (g.state === 'open') {
    const mins = Math.floor((ms(localNow()) - ms(g.date)) / 60000), delay = (SD.push && SD.push.delay) || 5;
    if (mins < delay) return;
    if (A.for !== g.date) {
      SD.garageAlert = { for: g.date, at: Date.now() };
      await garageTelegram();
      await notify({ tag: 'garage', title: 'Porte de garage ouverte', body: 'Ouverte depuis ' + dur(mins) + ' (à ' + hm(g.date) + ')', badge: 1 });
    } else if (Date.now() - A.at > 30 * 60000) {
      A.at = Date.now(); SD.garageAlert = A;
      await notify({ tag: 'garage', title: 'Porte de garage toujours ouverte', body: 'Ouverte depuis ' + dur(mins) + ' (à ' + hm(g.date) + ')', badge: 1 });
    }
  } else if (g.state === 'closed' && A.for) {
    SD.garageAlert = {};
    await notify({ tag: 'garage', title: 'Porte de garage fermée', body: 'Refermée à ' + hm(g.date), badge: 0 });
  }
}
async function tuReq(method, path, token, body) {
  body = body || '';
  const t = String(Date.now()), nonce = nonceId();
  const sts = [method, sha256hex(body), '', path].join(String.fromCharCode(10));
  const sign = hmac256hex(CFG.tu.secret, CFG.tu.id + (token || '') + t + nonce + sts).toUpperCase();
  const headers = { client_id: CFG.tu.id, sign, t, nonce, sign_method: 'HMAC-SHA256', 'Content-Type': 'application/json' };
  if (token) headers.access_token = token;
  let r;
  try { r = parse(await helpers.httpRequest({ method, url: CFG.tu.base + path, headers, body: body || undefined, json: false, timeout: 15000 })); }
  catch (e) { throw fail(502, 'tuya', String(e.message || e)); }
  return r;
}
async function tuToken(force) {
  SD.tu = SD.tu || {};
  if (!force && SD.tu.token && SD.tu.exp > Date.now() + 120000) return SD.tu.token;
  const r = await tuReq('GET', '/v1.0/token?grant_type=1', '', '');
  if (!r.success) throw fail(502, 'tuya_auth', r.msg);
  SD.tu.token = r.result.access_token; SD.tu.exp = Date.now() + r.result.expire_time * 1000;
  return SD.tu.token;
}
async function tu(method, path, body, retry) {
  const r = await tuReq(method, path, await tuToken(false), body);
  if (!r.success && !retry && (r.code === 1010 || r.code === 1011)) { await tuToken(true); return tu(method, path, body, true); }
  svcMark('tuya', !!r.success);
  if (!r.success) throw fail(502, 'tuya', r.code + ' ' + r.msg);
  return r.result;
}
async function tuScales(id) {
  SD.tuSpec = SD.tuSpec || {};
  if (SD.tuSpec[id] && SD.tuSpec[id].at > Date.now() - 86400000) return SD.tuSpec[id].s;
  const spec = await tu('GET', '/v1.0/devices/' + id + '/specifications');
  const s = {};
  (spec.status || []).forEach((x) => { try { const v = JSON.parse(x.values); if (v.scale !== undefined) s[x.code] = v.scale; } catch (e) {} });
  SD.tuSpec[id] = { at: Date.now(), s };
  return s;
}
async function tuState(fresh) {
  if (!fresh && SD.tuState && SD.tuState.at > Date.now() - 30000) return SD.tuState.data;
  const keys = Object.keys(CFG.tu.devices).filter((k) => CFG.tu.devices[k]);
  const ids = keys.map((k) => CFG.tu.devices[k]);
  const list = await tu('GET', '/v1.0/iot-03/devices/status?device_ids=' + ids.join(','));
  const devices = {};
  for (const k of keys) {
    const id = CFG.tu.devices[k], row = (list || []).find((x) => x.id === id) || { status: [] };
    const st = {}; (row.status || []).forEach((x) => { st[x.code] = x.value; });
    const sc = await tuScales(id), sv = (code) => st[code] === undefined ? null : st[code] / Math.pow(10, sc[code] || 0);
    const d = { on: typeof st.switch === 'boolean' ? st.switch : (typeof st.switch_1 === 'boolean' ? st.switch_1 : null), power: null, voltage: null, current: null, energy: null };
    if (st.cur_power !== undefined) { d.power = sv('cur_power'); d.voltage = sv('cur_voltage'); d.current = st.cur_current === undefined ? null : sv('cur_current') / 1000; }
    if (st.phase_a) { try { const p = JSON.parse(st.phase_a); d.power = Math.round(p.power * 1000); d.voltage = p.voltage; d.current = p.electricCurrent; } catch (e) {} }
    if (st.forward_energy_total !== undefined) d.energy = sv('forward_energy_total');
    d.countdown = st.countdown_1 || 0;
    devices[k] = d;
  }
  const data = { ok: true, devices, at: new Date().toISOString() };
  SD.tuState = { at: Date.now(), data };
  enRecord(devices);
  return data;
}

// ---- Relevés d'énergie (historique maison, car le service « Statistiques » de Tuya n'est pas activé) ----
// Compteurs : index kWh (forward_energy_total). Sauna : énergie intégrée à partir de la puissance mesurée.
// SD.en[clé] = { h: { AAAAMMJJHH: index au début de l'heure }, d: { AAAAMMJJ: index au début du jour }, last, t, p, acc }
function enKey(ts) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ts)).forEach((x) => { p[x.type] = x.value; });
  return p.year + p.month + p.day + p.hour;
}
function enRecord(devices) {
  SD.en = SD.en || {};
  const now = Date.now(), hk = enKey(now), dk = hk.slice(0, 8);
  const hCut = enKey(now - 9 * 86400000), dCut = enKey(now - 800 * 86400000).slice(0, 8);
  Object.keys(devices).forEach((k) => {
    const d = devices[k], e = SD.en[k] = SD.en[k] || { h: {}, d: {}, acc: 0, t: 0, p: null, last: null };
    let idx;
    if (d.energy != null) idx = d.energy;
    else {
      // intégration trapèze de la puissance (W) entre deux relevés espacés de moins de 20 min
      if (e.t && e.p != null) { const dt = (now - e.t) / 3600000; if (dt > 0 && dt < 0.34) e.acc += ((e.p + (d.power || 0)) / 2) / 1000 * dt; }
      idx = Math.round(e.acc * 10000) / 10000;
    }
    e.t = now; e.p = d.power || 0; e.last = idx;
    if (e.h[hk] === undefined) e.h[hk] = idx;
    if (e.d[dk] === undefined) e.d[dk] = idx;
    Object.keys(e.h).forEach((x) => { if (x < hCut) delete e.h[x]; });
    Object.keys(e.d).forEach((x) => { if (x < dCut) delete e.d[x]; });
  });
}
async function enSample() {
  // Minuterie toutes les 5 min : relevé si le sauna chauffe, sinon au plus tous les 14 min (forfait Tuya préservé).
  if (!CFG.tu) return;
  const sauna = SD.en && SD.en.sauna, heating = sauna && sauna.p > 50;
  const lastAt = SD.tuState ? SD.tuState.at : 0;
  if (!heating && Date.now() - lastAt < 14 * 60000) return;
  if (heating && Date.now() - lastAt < 55000) return; // la minuterie tourne toutes les 30 s : relevé au plus 1 fois par minute
  await tuState(true);
}
function enSeries(k) {
  const e = (SD.en || {})[k];
  if (!e) return { hours: [], days: [], since: null };
  const diff = (obj) => {
    const keys = Object.keys(obj).sort();
    return keys.map((key, i) => ({ k: key, kwh: Math.max(0, Math.round(((i + 1 < keys.length ? obj[keys[i + 1]] : e.last) - obj[key]) * 1000) / 1000) }));
  };
  const days = diff(e.d), hours = diff(e.h);
  return { hours, days, since: Object.keys(e.d).sort()[0] || null, index: e.last };
}

// ---------------- Coût de l'énergie (estimation) ----------------
// Gaz : heures de marche de la chaudière par jour (Netatmo sum_boiler_on), gardées en mémoire.
// 1re lecture : 400 jours ; ensuite seulement les 3 derniers jours (relecture complète une fois par semaine).
async function gasDays() {
  SD.gas = SD.gas || { d: {}, at: 0, full: 0 };
  if (SD.gas.at > Date.now() - 20 * 60000) return SD.gas;
  const H = await ntHomes();
  const ths = ((H.heat && H.heat.therm) || []).filter((t) => t.bridge);
  if (!ths.length) return SD.gas;
  const end = Math.floor(Date.now() / 1000), full = !(SD.gas.full > Date.now() - 7 * 86400000);
  const begin = full ? end - 400 * 86400 : end - 3 * 86400;
  const d = {};
  for (const th of ths) {
    const g = await nt('GET', 'getmeasure', { device_id: th.bridge, module_id: th.id, scale: '1day', type: 'sum_boiler_on', date_begin: begin, date_end: end, optimize: 'false', real_time: 'true' });
    const add = (ts, v) => { if (v == null) return; const k = enKey(Number(ts) * 1000).slice(0, 8); d[k] = Math.round(((d[k] || 0) + Number(v) / 3600) * 100) / 100; };
    const bd = g.body;
    if (Array.isArray(bd)) bd.forEach((blk) => (blk.value || []).forEach((v, i) => add(blk.beg_time + i * (blk.step_time || 86400), v[0])));
    else if (bd && typeof bd === 'object') Object.keys(bd).forEach((ts) => add(ts, bd[ts][0]));
  }
  Object.assign(SD.gas.d, d);
  const cut = enKey(Date.now() - 800 * 86400000).slice(0, 8);
  Object.keys(SD.gas.d).forEach((k) => { if (k < cut) delete SD.gas.d[k]; });
  SD.gas.at = Date.now(); if (full) SD.gas.full = Date.now();
  return SD.gas;
}
// ---------------- Quandify (compteur d'eau Water Grip) ----------------
// API de l'appli Quandify (celle de leur intégration Home Assistant officielle et de leur portail web).
async function qdLogin(force) {
  SD.qd = SD.qd || {};
  if (!force && SD.qd.idt && SD.qd.exp > Date.now() + 120000) return SD.qd;
  let L = null;
  if (SD.qd.rt && !force) { try { L = parse(await helpers.httpRequest({ method: 'POST', url: 'https://auth.prod.quandify.com/login/refresh', json: false, timeout: 15000, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: SD.qd.rt }) })); } catch (e) { L = null; } }
  if (!L || !L.id_token) L = parse(await helpers.httpRequest({ method: 'POST', url: 'https://auth.prod.quandify.com/login/email', json: false, timeout: 15000, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: CFG.qd.email, password: CFG.qd.password }) }));
  if (!L || !L.id_token) throw fail(502, 'quandify_auth');
  SD.qd.idt = L.id_token; SD.qd.rt = L.refresh_token || SD.qd.rt; SD.qd.org = L.organization_id || SD.qd.org;
  SD.qd.exp = Date.now() + Number(L.expires_in || 3600) * 1000;
  return SD.qd;
}
async function qd(path, query, retry) {
  const Q = await qdLogin(false);
  const qs = query ? '?' + Object.keys(query).map((k) => k + '=' + encodeURIComponent(query[k])).join('&') : '';
  try { return parse(await helpers.httpRequest({ method: 'GET', url: 'https://api.prod.quandify.com/organization/' + Q.org + '/' + path + qs, json: false, timeout: 20000, headers: { Authorization: 'Bearer ' + Q.idt } })); }
  catch (e) {
    const st = String(e.httpCode || (e.response && e.response.status) || '');
    if (!retry && (st === '401' || st === '403')) { await qdLogin(true); return qd(path, query, true); }
    throw e;
  }
}
// Eau : litres par jour gardés en mémoire (1re lecture depuis l'installation, ensuite les 3 derniers jours ; tout relu 1 fois par semaine)
async function waterDays() {
  SD.water = SD.water || { d: {}, at: 0, full: 0 };
  if (SD.water.at > Date.now() - 10 * 60000) return SD.water;
  if (!SD.water.dev || SD.water.devAt < Date.now() - 86400000) {
    const L = await qd('devices/');
    const dv = ((L && L.data) || []).filter((x) => !x.deleted_at);
    SD.water.dev = dv.map((x) => ({ id: x.id, node: x.node_id, since: Math.floor(Number(x.created_at) || 0) }));
    SD.water.devAt = Date.now();
  }
  const now = Math.floor(Date.now() / 1000), full = !(SD.water.full > Date.now() - 7 * 86400000);
  const d = {};
  for (const dev of SD.water.dev) {
    const from = full ? Math.max(dev.since - 86400, now - 800 * 86400) : now - 3 * 86400;
    const rows = await qd('devices/' + dev.id + '/consumption', { truncate: 'day', timezone: 'Europe/Paris', from, to: now });
    (Array.isArray(rows) ? rows : []).forEach((r) => { const k = enKey(Number(r.ts) * 1000 + 3600000).slice(0, 8); d[k] = Math.round(((d[k] || 0) + Number(r.value || 0)) * 10) / 10; });
  }
  // les jours déjà connus ne sont jamais effacés ; un jour de plus de 3 jours ne baisse pas (compteur réinitialisé, piles changées…)
  const old3 = enKey(Date.now() - 3 * 86400000).slice(0, 8);
  Object.keys(d).forEach((k) => { const o = SD.water.d[k]; if (o == null || k >= old3 || d[k] >= o) SD.water.d[k] = d[k]; });
  SD.water.at = Date.now(); if (full) SD.water.full = Date.now();
  return SD.water;
}
// Surveillance des fuites (toutes les minutes par la minuterie) + notifications iPhone
function hmParis(ms) { return new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' }).format(new Date(ms)).replace(':', 'h'); }
async function qdPost(path) {
  const Q = await qdLogin(false);
  return helpers.httpRequest({ method: 'POST', url: 'https://api.prod.quandify.com/organization/' + Q.org + '/' + path, json: false, timeout: 20000, headers: { Authorization: 'Bearer ' + Q.idt } });
}
async function waterWatch(force) {
  if (!CFG.qd) return null;
  SD.ww = SD.ww || { at: 0, devs: {} };
  if (!force && SD.ww.at > Date.now() - 55000) return SD.ww;
  SD.ww.at = Date.now();
  if (!SD.water || !SD.water.dev) await waterDays();
  for (const dev of SD.water.dev) {
    const j = await qd('devices/' + dev.id);
    const ls = j.leak_status || {}, st = j.status || {};
    const cur = {
      leak: ls.leak_state && ls.leak_state !== 'noLeak' ? String(ls.leak_state) : null,
      since: ls.started_at ? Number(ls.started_at) * 1000 : null, flow: Number(ls.mean_flow_lph) || 0, ack: !!ls.acknowledged,
      offline: !!j.is_offline, seen: j.last_seen ? Math.round(Number(j.last_seen) * 1000) : null,
      temp: st.avg_water_temp != null ? Math.round(st.avg_water_temp * 10) / 10 : null, total: st.total_volume != null ? Number(st.total_volume) : null,
      name: (j.node && j.node.name) || 'Compteur d’eau', at: Date.now(),
    };
    const prev = SD.ww.devs[dev.id] || {};
    cur.alertAt = prev.alertAt || 0; cur.offAlert = !!prev.offAlert;
    const kind = { smallLeak: 'une petite fuite', mediumLeak: 'une fuite', largeLeak: 'une grosse fuite' }[cur.leak] || 'une fuite';
    if (cur.leak && (!prev.leak || Date.now() - cur.alertAt > 15 * 60000)) {
      cur.alertAt = Date.now();
      await pushNotify({ tag: 'water', title: prev.leak ? 'Toujours une fuite d’eau !' : 'Fuite d’eau détectée !', body: 'Le compteur voit ' + kind + (cur.flow ? ' (' + Math.round(cur.flow) + ' litres par heure)' : '') + (cur.since ? ' depuis ' + hmParis(cur.since) : '') + '. Coupe l’arrivée d’eau si besoin.', badge: 1 });
    } else if (!cur.leak && prev.leak) {
      cur.alertAt = 0;
      await pushNotify({ tag: 'water', title: 'Fuite d’eau terminée', body: 'Le compteur ne voit plus de fuite (' + hmParis(Date.now()) + ').', badge: 0 });
    }
    // compteur muet depuis plus de 3 h (il ne donne pas de nouvelles à chaque minute) : la détection de fuite ne marche plus
    const mute = cur.offline || (cur.seen && Date.now() - cur.seen > 3 * 3600000);
    if (mute && !cur.offAlert && cur.seen && Date.now() - cur.seen > 3 * 3600000) {
      cur.offAlert = true;
      await pushNotify({ tag: 'wateroff', title: 'Compteur d’eau hors ligne', body: 'Plus de nouvelles depuis ' + hmParis(cur.seen) + ' : la détection de fuite ne marche plus. Appuie une fois sur le bouton du Water Grip et attends que la lumière devienne verte.', badge: null });
    }
    if (!mute && cur.offAlert) { cur.offAlert = false; await pushNotify({ tag: 'wateroff', title: 'Compteur d’eau de nouveau en ligne', body: 'Il répond de nouveau (' + hmParis(cur.seen || Date.now()) + ') : la détection de fuite marche.', badge: 0 }); }
    SD.ww.devs[dev.id] = cur;
  }
  return SD.ww;
}
function waterOut() {
  const W = SD.ww || { devs: {} };
  return Object.keys(W.devs).map((id) => { const d = W.devs[id]; return { id, name: d.name, leak: d.leak, since: d.since, flow: d.flow, ack: d.ack, offline: !!(d.offline || (d.seen && Date.now() - d.seen > 3 * 3600000)), seen: d.seen, temp: d.temp, total: d.total, at: d.at }; });
}
function costCfg() {
  SD.cost = Object.assign({ gasPrice: 0.12, kw: 10, kwSrc: 'défaut', elecPrice: 0.20, waterPrice: 5.13, budget: 250, meters: [] }, SD.cost || {});
  return SD.cost;
}
// Calibrage : 2 relevés du compteur gaz (m³) + heures de chauffe entre les deux = puissance moyenne réelle
function costCalibrate() {
  const C = costCfg(), m = C.meters;
  if (m.length < 2) return null;
  const a0 = m[0], a1 = m[m.length - 1], days = (a1.at - a0.at) / 86400000;
  let hours = 0;
  Object.keys(SD.gas ? SD.gas.d : {}).forEach((k) => { if (k >= a0.day && k < a1.day) hours += SD.gas.d[k]; });
  const kwh = (a1.idx - a0.idx) * 11.2;
  const res = { days: Math.round(days * 10) / 10, hours: Math.round(hours * 10) / 10, kwh: Math.round(kwh) };
  if (days >= 3 && hours >= 10 && kwh > 0) { const kw = kwh / hours; if (kw >= 2 && kw <= 40) { C.kw = Math.round(kw * 10) / 10; C.kwSrc = 'compteur'; res.kw = C.kw; } }
  return res;
}

// ---------------- iAquaLink (Zodiac / Fluidra) : électrolyseur eXO et pompe à chaleur ----------------
// API non officielle (celle de l'appli iAquaLink, documentée par l'intégration Home Assistant iaqualink-py).
const IQ_KEY = 'EOOEMOW4YR6QNB07', IQ_UA = 'okhttp/3.14.7';
async function iqLogin(force) {
  SD.iq = SD.iq || {};
  if (!force && SD.iq.idt && SD.iq.exp > Date.now() + 120000) return SD.iq.idt;
  let L;
  try {
    L = parse(await helpers.httpRequest({ method: 'POST', url: 'https://prod.zodiac-io.com/users/v1/login', json: false, timeout: 20000,
      headers: { 'Content-Type': 'application/json', 'User-Agent': IQ_UA },
      body: JSON.stringify({ api_key: IQ_KEY, email: CFG.iq.email, password: CFG.iq.password }) }));
  } catch (e) { throw fail(502, 'iaqua_auth', String(e.message || e)); }
  if (!L || !L.userPoolOAuth || !L.userPoolOAuth.IdToken) throw fail(502, 'iaqua_auth');
  SD.iq.idt = L.userPoolOAuth.IdToken;
  SD.iq.exp = Date.now() + Number(L.userPoolOAuth.ExpiresIn || 3600) * 1000;
  return SD.iq.idt;
}
async function iqShadow(sn, desired, retry) {
  const idt = await iqLogin(false);
  const opts = { method: desired ? 'POST' : 'GET', url: 'https://prod.zodiac-io.com/devices/v1/' + sn + '/shadow', json: false, timeout: 20000,
    headers: { Authorization: idt, 'User-Agent': IQ_UA } };
  if (desired) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify({ state: { desired } }); }
  try { return parse(await helpers.httpRequest(opts)); }
  catch (e) {
    const st = String(e.httpCode || (e.response && e.response.status) || '');
    if (!retry && (st === '401' || st === '403')) { await iqLogin(true); return iqShadow(sn, desired, true); }
    throw fail(502, 'iaqua', String(e.message || e));
  }
}
function iqExo(rep) {
  const s = ((rep.equipment || {}).swc_0) || {}, sens = {};
  ['sns_1', 'sns_2', 'sns_3'].forEach((k) => { if (s[k]) sens[String(s[k].sensor_type || '').toLowerCase()] = s[k]; });
  const sched = [];
  Object.keys(rep.schedules || {}).forEach((k) => {
    const x = rep.schedules[k];
    if (x && typeof x === 'object' && x.timer) sched.push({ key: k, id: x.id, name: x.name, endpoint: x.endpoint, enabled: !!x.enabled, active: !!x.active, start: x.timer.start, end: x.timer.end, rpm: x.rpm || null });
  });
  sched.sort((a, b) => (a.start < b.start ? -1 : 1));
  return {
    online: (rep.aws || {}).status === 'connected', since: (rep.aws || {}).timestamp || null,
    production: s.production ?? null, state: s.exo_state ?? null, swc: s.swc ?? null, swcLow: s.swc_low ?? null,
    boost: s.boost ?? null, boostTime: s.boost_time || null, low: s.low ?? null,
    phSp: s.ph_sp != null ? s.ph_sp / 10 : null, orpSp: s.orp_sp ?? null,
    ph: sens.ph && sens.ph.state ? sens.ph.value / 10 : null, orp: sens.orp && sens.orp.state ? sens.orp.value : null,
    water: sens['water temp'] && sens['water temp'].state ? sens['water temp'].value : null,
    pump: s.filter_pump ? s.filter_pump.state : null, error: s.error_code || 0, schedules: sched,
    // Aux 1 : éclairage de la piscine (spots), branché sur l'électrolyseur
    aux1: s.aux_1 ? s.aux_1.state : null, aux1Type: s.aux_1 ? s.aux_1.type : null,
  };
}
function iqHp(rep) {
  const h = ((rep.equipment || {}).hp_0) || {};
  return {
    online: (rep.aws || {}).status === 'connected', since: (rep.aws || {}).timestamp || null,
    on: h.state === 1, setpoint: h.tsp ?? null, water: h.sns_1 ? h.sns_1.value : null, air: h.sns_2 ? h.sns_2.value : null,
    heating: h.hp === 1, status: h.status ?? null, reason: h.reason ?? null,
  };
}
// Électrolyseur : le Wi-Fi décroche de temps en temps. Il n'est affiché « hors ligne » qu'après 5 min de coupure ;
// chaque changement d'état (décroché / reconnecté) est gardé dans un historique (100 derniers) renvoyé avec l'état.
function iqLink(x) {
  const now = Date.now(), raw = !!x.online, L = SD.iqLink = SD.iqLink || {};
  const c = L.exo = L.exo || { on: raw, seen: now, offSince: raw ? 0 : now - 3600000, log: [] };
  if (raw !== c.on) {
    c.log.push([now, raw ? 1 : 0]); if (c.log.length > 100) c.log.shift();
    c.on = raw; c.offSince = raw ? 0 : (c.seen || now);
  }
  c.seen = now;
  x.raw = raw; x.offSince = c.offSince || null; x.log = c.log.slice(-40);
  if (!raw && c.offSince && now - c.offSince < 5 * 60000) x.online = true;
}
async function iqState(fresh) {
  if (!fresh && SD.iqState && SD.iqState.at > Date.now() - 20000) return SD.iqState.data;
  const data = { ok: true, at: new Date().toISOString() };
  if (CFG.iq.exo) { const r = await iqShadow(CFG.iq.exo); data.exo = iqExo((r.state && r.state.reported) || {}); iqLink(data.exo); data.exo.clock = (SD.exoLink && SD.exoLink.clk) || null; }
  if (CFG.iq.hpm) { try { const r = await iqShadow(CFG.iq.hpm); data.hp = iqHp((r.state && r.state.reported) || {}); } catch (e) { data.hp = null; } }
  SD.iqState = { at: Date.now(), data };
  return data;
}
async function iaqua(b) {
  if (!CFG.iq) throw fail(503, 'iaqua_not_configured');
  if (b.action === 'iq.state') return iqState(!!b.fresh && !(SD.iqState && SD.iqState.at > Date.now() - 5000));
  // Programmes (timers) de l'eXO : filtration 1-4 (sch5-8, avec vitesse), électrolyseur 1-2 (sch1-2), aux 1-2 (sch9-10)
  if (b.action === 'iq.raw' && CFG.iq.exo) { const r = await iqShadow(CFG.iq.exo); const rep = (r.state && r.state.reported) || {}; const eq = rep.equipment && rep.equipment.swc_0 ? rep.equipment.swc_0 : {}; const pick = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => typeof v !== 'object' && !/sn|serial|mac|ip|ssid|key|token|id$/i.test(k))); return reply(200, { ok: true, hmi: JSON.stringify(rep.hmi || {}).replace(/[0-9A-F]{12,}/g, '').slice(0, 1500), main: JSON.stringify(rep.main || {}).slice(0, 1500), debug: pick(rep.debug), aws: pick(rep.aws), dm: pick(rep.debug_main), top: Object.keys(rep), keys: Object.keys(eq), clock: { top: Object.fromEntries(Object.entries(rep).filter(([k]) => /time|clock|date|hour|rtc/i.test(k))), swc: Object.fromEntries(Object.entries(eq).filter(([k]) => /time|clock|date|hour|rtc/i.test(k))) } }); } // lecture seule : heure de l'appareil
  if (b.action === 'iq.sched') {
    const allowed = ['sch1', 'sch2', 'sch5', 'sch6', 'sch7', 'sch8', 'sch9', 'sch10'];
    const hm = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
    if (!CFG.iq.exo || !allowed.includes(b.sch) || !hm.test(String(b.start)) || !hm.test(String(b.end))) throw fail(403, 'not_allowed');
    const s = { timer: { start: b.start, end: b.end }, enabled: b.start === b.end ? 0 : 1 };
    if (['sch5', 'sch6', 'sch7', 'sch8'].includes(b.sch) && b.rpm != null) {
      const r = Number(b.rpm);
      if (!(r >= 600 && r <= 3450)) throw fail(403, 'not_allowed');
      s.rpm = Math.round(r / 50) * 50;
    }
    const desired = { schedules: {} }; desired.schedules[b.sch] = s;
    await iqShadow(CFG.iq.exo, desired);
    SD.iqState = null;
    return { ok: true, sch: b.sch, enabled: s.enabled };
  }
  if (b.action === 'iq.set') {
    // Liste blanche des réglages autorisés, avec bornes
    const v = Number(b.value);
    let sn, desired;
    if (b.dev === 'exo' && CFG.iq.exo) {
      sn = CFG.iq.exo;
      if (b.key === 'boost' && (v === 0 || v === 1)) desired = { equipment: { swc_0: { boost: v } } };
      else if (b.key === 'swc' && v >= 0 && v <= 100 && v % 5 === 0) desired = { equipment: { swc_0: { swc: v } } };
      else if (b.key === 'ph_sp' && v >= 6.8 && v <= 7.6) desired = { equipment: { swc_0: { ph_sp: Math.round(v * 10) } } };
      else if (b.key === 'pump' && (v === 0 || v === 1)) desired = { equipment: { swc_0: { filter_pump: { state: v } } } };
      else if (b.key === 'aux1' && (v === 0 || v === 1)) desired = { equipment: { swc_0: { aux_1: { state: v } } } };
    } else if (b.dev === 'hp' && CFG.iq.hpm) {
      sn = CFG.iq.hpm;
      if (b.key === 'on' && (v === 0 || v === 1)) desired = { equipment: { hp_0: { state: v } } };
      else if (b.key === 'tsp' && v >= 15 && v <= 32 && (v * 2) % 1 === 0) desired = { equipment: { hp_0: { tsp: v } } };
    }
    if (!desired) throw fail(403, 'not_allowed');
    await iqShadow(sn, desired);
    SD.iqState = null;
    return { ok: true, dev: b.dev, key: b.key, value: v };
  }
  throw fail(400, 'unknown_action');
}

async function tuya(b) {
  if (!CFG.tu) throw fail(503, 'tuya_not_configured');
  // Reconstitution de l'historique à partir du journal Tuya (7 derniers jours au maximum)
  // Compteurs : relevés de l'index (forward_energy_total). Sauna : petites quantités consommées (add_ele) additionnées.
  if (b.action === 'tu.backfill') {
    const id = CFG.tu.devices[b.key];
    if (!id) throw fail(403, 'not_allowed');
    const sc = await tuScales(id);
    const code = b.key === 'sauna' ? 'add_ele' : 'forward_energy_total';
    const end = Date.now(), start = end - 7 * 86400000;
    const logs = [];
    let rowKey = null;
    for (let page = 0; page < 60; page++) {
      const q = { codes: code, end_time: String(end), size: '100', start_time: String(start) };
      if (rowKey) q.last_row_key = rowKey;
      const path = '/v2.0/cloud/thing/' + id + '/report-logs?' + Object.keys(q).sort().map((k) => k + '=' + q[k]).join('&');
      const r = await tu('GET', path);
      (r.logs || []).forEach((x) => logs.push([Number(x.event_time), Number(x.value)]));
      if (!r.has_more || !r.last_row_key) break;
      rowKey = r.last_row_key;
    }
    logs.sort((x, y) => x[0] - y[0]);
    const div = Math.pow(10, sc[code] || 0);
    SD.en = SD.en || {};
    const e = SD.en[b.key] = SD.en[b.key] || { h: {}, d: {}, acc: 0, t: 0, p: null, last: null };
    const hKeys = Object.keys(e.h).sort(), firstKey = hKeys[0] || enKey(Date.now());
    // série d'index (kWh) dans le temps
    let series = [];
    if (code === 'forward_energy_total') series = logs.map((x) => [x[0], x[1] / div]);
    else {
      // sauna : on remonte le temps à partir de l'index du premier relevé déjà enregistré
      const anchor = hKeys.length ? e.h[firstKey] : (e.last || 0);
      const before = logs.filter((x) => enKey(x[0]) < firstKey);
      let cum = anchor - before.reduce((s, x) => s + x[1] / div, 0);
      series = before.map((x) => { cum += x[1] / div; return [x[0], Math.round(cum * 10000) / 10000]; });
      series.unshift([start, anchor - before.reduce((s, x) => s + x[1] / div, 0)]);
    }
    let addedH = 0, addedD = 0;
    series.forEach(([t, idx]) => {
      const hk = enKey(t), dk = hk.slice(0, 8);
      if (hk >= firstKey) return; // on ne touche pas à l'historique déjà enregistré
      if (e.h[hk] === undefined || idx < e.h[hk]) { if (e.h[hk] === undefined) addedH++; e.h[hk] = idx; }
      if (e.d[dk] === undefined || idx < e.d[dk]) { if (e.d[dk] === undefined) addedD++; e.d[dk] = idx; }
    });
    // le jour le plus récent reconstitué doit aussi couvrir le début du jour déjà enregistré
    const todayK = firstKey.slice(0, 8);
    const sameDay = series.filter(([t]) => enKey(t).slice(0, 8) === todayK && enKey(t) < firstKey);
    if (sameDay.length && sameDay[0][1] < (e.d[todayK] ?? Infinity)) e.d[todayK] = sameDay[0][1];
    return { ok: true, key: b.key, logs: logs.length, addedHours: addedH, addedDays: addedD, from: logs.length ? new Date(logs[0][0]).toISOString() : null };
  }
  if (b.action === 'tu.energy') {
    if (!CFG.tu.devices[b.key]) throw fail(403, 'not_allowed');
    // les relevés d'énergie sont pris toutes les 30 s par la minuterie : un état Tuya de moins d'une minute suffit
    const st = await tuState(!(SD.tuState && SD.tuState.at > Date.now() - 60000));
    return Object.assign({ ok: true, key: b.key, now: st.devices[b.key] || null }, enSeries(b.key));
  }
  // Les trois compteurs d'un coup (accueil, onglet Plus) : une seule demande au lieu de trois
  if (b.action === 'tu.energyall') {
    const st = await tuState(!(SD.tuState && SD.tuState.at > Date.now() - 60000)), out = {};
    Object.keys(CFG.tu.devices).forEach((k) => { if (CFG.tu.devices[k].meter !== false) out[k] = Object.assign({ ok: true, key: k, now: st.devices[k] || null }, enSeries(k)); });
    return { ok: true, all: out };
  }
  // fresh : lecture directe chez Tuya (retour dans l'appli, ouverture d'une pièce), au plus une fois toutes les 5 s
  if (b.action === 'tu.state') return tuState(!!b.fresh && !(SD.tuState && SD.tuState.at > Date.now() - 5000));
  if (b.action === 'tu.switch') {
    if (!CFG.tu.switchable.includes(b.key) || typeof b.on !== 'boolean') throw fail(403, 'not_allowed');
    const id = CFG.tu.devices[b.key];
    await tu('POST', '/v1.0/iot-03/devices/' + id + '/commands', JSON.stringify({ commands: [{ code: 'switch', value: b.on }] }));
    SD.tuState = null;
    return { ok: true, key: b.key, on: b.on };
  }
  throw fail(400, 'unknown_action');
}

async function netatmo(b) {
  if (b.action === 'nt.heating') return ntHeating(false);
  if (b.action === 'nt.cameras') return ntCameras(!!b.fresh);
  // Dernière image d'une caméra Netatmo, téléchargée par le serveur et rendue en texte : l'appli la garde sur l'iPhone et l'affiche tout de suite
  if (b.action === 'nt.snap') {
    const cj = await ntCameras(false), cm = (cj.cameras || []).find((x) => x.id === String(b.id || ''));
    if (!cm || !cm.snapshot) throw fail(404, 'no_snapshot');
    const r = await helpers.httpRequest({ method: 'GET', url: cm.snapshot, json: false, encoding: 'arraybuffer', returnFullResponse: true, ignoreHttpStatusErrors: true, timeout: 55000 });
    if (r.statusCode !== 200) throw fail(502, 'snap_' + r.statusCode);
    return { ok: true, at: Date.now(), img: 'data:image/jpeg;base64,' + Buffer.from(r.body).toString('base64') };
  }
  if (b.action === 'nt.lasterr') return { ok: true, err: SD.ntErr || null, sync: SD.ntSyncErr || null }; // dernière erreur Netatmo (lecture seule)
  if (b.action === 'nt.diag') { // diagnostic : réponse brute de Netatmo
    const tok = await ntToken(!!b.force);
    const r = await helpers.httpRequest({ method: 'GET', url: 'https://api.netatmo.com/api/homesdata', headers: { Authorization: 'Bearer ' + tok }, json: false, returnFullResponse: true, ignoreHttpStatusErrors: true, timeout: 15000 });
    return { ok: true, status: r.statusCode, body: String(typeof r.body === 'string' ? r.body : JSON.stringify(r.body)).slice(0, 300), sameRefresh: SD.nt.refresh === CFG.nt.refresh, exp: SD.nt.exp };
  }
  // Détections Netatmo d'une journée (personne, véhicule, animal…) : pour légender les vidéos de la Présence gardées sur la Freebox.
  // Pages de 50 événements en remontant le temps ; journées passées gardées en mémoire, aujourd'hui relu au plus toutes les 2 min.
  if (b.action === 'nt.dayevents') {
    const day = String(b.date || '');
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)) throw fail(403, 'not_allowed');
    SD.ntDay = SD.ntDay || {};
    const P = parisParts(), today = P.year + '-' + P.month + '-' + P.day, c = SD.ntDay[day];
    const dayEnd = new Date(day + 'T23:59:59+01:00').getTime() + 15 * 60000; // un jour passé n'est complet que relu après sa fin
    if (c && (day < today && c.at > dayEnd ? true : c.at > Date.now() - 120000)) return c.data;
    const H = await ntHomes(), out = [];
    const t0 = Math.floor(new Date(day + 'T00:00:00+01:00').getTime() / 1000) - 3600, t1 = t0 + 26 * 3600; // marge pour l'heure d'été
    for (const hid of [...new Set(H.cams.map((x) => x.home))]) {
      let from = null;
      for (let page = 0; page < 20; page++) {
        const p = { home_id: hid, size: 50 }; if (from) p.event_id = from;
        const r = await nt('GET', 'getevents', p);
        const ev = ((r.body && r.body.home && r.body.home.events) || []).filter((e) => e.id !== from);
        ev.forEach((e) => { if (e.time >= t0 && e.time < t1) out.push({ time: e.time, cam: e.module_id, types: [...new Set((e.subevents || []).map((x) => x.type).filter(Boolean))].concat((e.subevents || []).length ? [] : [e.type]) }); });
        if (!ev.length || ev[ev.length - 1].time < t0) break;
        from = ev[ev.length - 1].id;
      }
    }
    const data = { ok: true, date: day, events: out.sort((x, y) => y.time - x.time) };
    SD.ntDay[day] = { at: Date.now(), data };
    Object.keys(SD.ntDay).sort().slice(0, -10).forEach((k) => { delete SD.ntDay[k]; });
    return data;
  }
  // Confort+ pendant quelques heures : toutes les pièces passent à la température de l'ambiance « Confort+ »
  // du planning en cours, avec une heure de fin ; Netatmo revient tout seul au planning ensuite.
  // cancel : retour immédiat au planning.
  if (b.action === 'nt.boost') {
    const H = await ntHomes();
    if (!H.heat) throw fail(404, 'no_heating');
    if (b.cancel) {
      const rooms = (SD.boost && SD.boost.rooms) || H.heat.rooms.map((r) => r.id);
      for (const id of rooms) { try { await nt('POST', 'setroomthermpoint', { home_id: H.heat.id, room_id: id, mode: 'home' }); } catch (e) {} }
      SD.boost = null;
      return ntHeating(true);
    }
    const hours = Math.max(1, Math.min(4, Math.round(Number(b.hours) || 2)));
    const sel = H.heat.schedules.find((x) => x.selected) || {};
    const zone = (sel.zones || []).find((z) => /^(confort|comfort) ?[+]$/i.test(String(z.name || '').trim()));
    const st = SD.ntHeat && SD.ntHeat.data ? SD.ntHeat.data.rooms : [];
    const end = Math.round(Date.now() / 1000 + hours * 3600), done = [];
    for (const r of H.heat.rooms) {
      const zr = zone && (zone.rooms || []).find((x) => String(x.id) === String(r.id));
      const cur = (st.find((x) => String(x.id) === String(r.id)) || {}).setpoint;
      const t = zr && zr.t != null ? Number(zr.t) : cur != null ? Math.min(23, Number(cur) + 1.5) : 21.5;
      try { await nt('POST', 'setroomthermpoint', { home_id: H.heat.id, room_id: r.id, mode: 'manual', temp: Math.round(t * 2) / 2, endtime: end }); done.push(r.id); } catch (e) {}
    }
    if (!done.length) throw fail(502, 'netatmo');
    SD.boost = { until: end, hours, rooms: done, at: Date.now() };
    return ntHeating(true);
  }
  if (b.action === 'nt.setpoint') {
    const H = await ntHomes();
    const room = H.heat && H.heat.rooms.find((r) => String(r.id) === String(b.room));
    if (!room) throw fail(403, 'not_allowed');
    if (b.mode === 'home') {
      await nt('POST', 'setroomthermpoint', { home_id: H.heat.id, room_id: room.id, mode: 'home' });
    } else {
      const t = Math.round(Number(b.temp) * 2) / 2;
      if (!(t >= 7 && t <= 30)) throw fail(403, 'not_allowed');
      const p = { home_id: H.heat.id, room_id: room.id, mode: 'manual', temp: t };
      const hours = Number(b.hours); if (hours > 0 && hours <= 12) p.endtime = Math.round(Date.now() / 1000 + hours * 3600);
      await nt('POST', 'setroomthermpoint', p);
    }
    return ntHeating(true);
  }
  // Graphique détaillé d'une pièce : température, consigne et % de chauffe, sur 6 h / 1 j / 1 sem / 1 mois / 1 an
  // Mesures fines d'une pièce sur une courte période (graphique d'une chauffe) : toutes les mesures Netatmo (« max »), sinon à la demi-heure
  if (b.action === 'nt.roomfine') {
    const H = await ntHomes();
    const room = H.heat && H.heat.rooms.find((r) => String(r.id) === String(b.room));
    const now = Math.floor(Date.now() / 1000), end = Math.min(now, Math.floor(Number(b.end) || now)), begin = Math.floor(Number(b.begin) || 0);
    if (!room || !begin || end - begin < 600 || end - begin > 12 * 3600) throw fail(403, 'not_allowed');
    SD.ntFine = SD.ntFine || {};
    const key = room.id + '|' + Math.floor(begin / 300) + '|' + Math.floor(end / 300), c = SD.ntFine[key];
    if (c && c.at > Date.now() - (end < now - 3600 ? 86400000 : 180000)) return c.data;
    const read = async (scale) => {
      const r = await nt('GET', 'getroommeasure', { home_id: H.heat.id, room_id: room.id, scale: scale, type: 'temperature,sp_temperature', date_begin: begin, date_end: end, optimize: 'false', real_time: 'true' });
      const rows = [], bd = r.body;
      if (Array.isArray(bd)) bd.forEach((blk) => (blk.value || []).forEach((v, i) => rows.push([blk.beg_time + i * (blk.step_time || 1800)].concat(v))));
      else if (bd && typeof bd === 'object') Object.keys(bd).forEach((ts) => rows.push([Number(ts)].concat(bd[ts])));
      return rows.sort((x, y) => x[0] - y[0]);
    };
    let rows = [], scale = 'max';
    try { rows = await read('max'); } catch (e) { rows = []; }
    if (rows.length < 3) { scale = '30min'; rows = await read('30min'); }
    const data = { ok: true, scale: scale, rows: rows };
    SD.ntFine[key] = { at: Date.now(), data: data };
    const ks = Object.keys(SD.ntFine).sort((x, y) => SD.ntFine[y].at - SD.ntFine[x].at);
    ks.slice(20).forEach((k) => { delete SD.ntFine[k]; });
    return data;
  }
  // Historique de l'indice chauffage, jour par jour : temps de marche de la chaudière, température moyenne de la pièce et de dehors
  if (b.action === 'nt.hidx') {
    const H = await ntHomes();
    const room = H.heat && H.heat.rooms.find((r) => String(r.id) === String(b.room));
    const th = room && (H.heat.therm || []).find((t) => String(t.room) === String(room.id));
    if (!room || !th || !th.bridge) throw fail(403, 'not_allowed');
    const days = Math.max(7, Math.min(190, Number(b.days) || 14));
    SD.hidx = SD.hidx || {};
    const key = room.id + '|' + days, c = SD.hidx[key];
    if (c && c.at > Date.now() - 1800000 && !b.raw) return c.data;
    const dayOf = (sec) => { const p = parisParts(new Date(sec * 1000)); return p.year + '-' + p.month + '-' + p.day; };
    const P0 = parisParts(), today = P0.year + '-' + P0.month + '-' + P0.day;
    const end = Math.floor(Date.now() / 1000), begin = parisEpoch(today + ' 00:00:00') - (days - 1) * 86400;
    const flat = (bd) => { const o = []; if (Array.isArray(bd)) bd.forEach((blk) => (blk.value || []).forEach((v, i) => o.push([blk.beg_time + i * (blk.step_time || 86400), v[0]]))); else if (bd && typeof bd === 'object') Object.keys(bd).forEach((ts) => o.push([Number(ts), bd[ts][0]])); return o; };
    const g = await nt('GET', 'getmeasure', { device_id: th.bridge, module_id: th.id, scale: '1day', type: 'sum_boiler_on', date_begin: begin, date_end: end, optimize: 'false', real_time: 'true' });
    const t = await nt('GET', 'getroommeasure', { home_id: H.heat.id, room_id: room.id, scale: '1day', type: 'temperature', date_begin: begin, date_end: end, optimize: 'false', real_time: 'true' });
    const out = await outHist(dayOf(begin) + ' 00:00', today + ' ' + P0.hour + ':' + P0.minute);
    if (b.raw) return { ok: true, boiler: flat(g.body).map((x) => [x[0], dayOf(x[0]), x[1]]), room: flat(t.body).map((x) => [x[0], dayOf(x[0]), x[1]]), out: (out.points || []).slice(0, 5) };
    const D = {};
    const at = (d) => (D[d] = D[d] || { d, sec: null, room: null, os: 0, on: 0 });
    flat(g.body).forEach((x) => { if (x[1] != null) at(dayOf(x[0])).sec = x[1]; });
    flat(t.body).forEach((x) => { if (x[1] != null) at(dayOf(x[0])).room = x[1]; });
    (out.points || []).forEach((p) => { const x = at(String(p[0]).slice(0, 10)); x.os += Number(p[1]); x.on++; });
    const rows = Object.keys(D).sort().filter((d) => d >= dayOf(begin) && d <= today).map((d) => { const x = D[d]; return [d, x.sec, x.room, x.on ? Math.round(x.os / x.on * 10) / 10 : null]; });
    // aujourd'hui : Netatmo transmet avec ~1 h de retard ; on prend la chauffe vue en direct par le serveur si elle est plus longue
    const t0d = parisEpoch(today + ' 00:00:00') * 1000, X = (SD.heatLive || {})[room.id] || {};
    let liveS = 0; (X.log || []).forEach((q) => { liveS += Math.max(0, q[1] - Math.max(q[0], t0d)); });
    if (X.on && X.since) liveS += Math.max(0, Date.now() - Math.max(X.since, t0d));
    liveS = Math.round(liveS / 1000);
    const tr = rows.find((r) => r[0] === today);
    if (tr) { if (liveS > (tr[1] || 0)) tr[1] = liveS; } else if (liveS) rows.push([today, liveS, null, null]);
    const data = { ok: true, room: room.id, today, rows, partial: !!out.partial };
    SD.hidx[key] = { at: out.partial ? Date.now() - 1500000 : Date.now() - 1500000, data }; // gardé 5 min (le jour en cours bouge)
    Object.keys(SD.hidx).forEach((k) => { if (SD.hidx[k].at < Date.now() - 7200000) delete SD.hidx[k]; });
    return data;
  }
  if (b.action === 'nt.roomgraph') {
    const H = await ntHomes();
    const room = H.heat && H.heat.rooms.find((r) => String(r.id) === String(b.room));
    const R = { '6h': [6 * 3600, '30min'], '1d': [86400, '30min'], '1w': [7 * 86400, '3hours'], '1m': [30 * 86400, '1day'], '1y': [365 * 86400, '1week'] }[b.range];
    if (!room || !R) throw fail(403, 'not_allowed');
    const end = Math.min(Math.floor(Date.now() / 1000), Number(b.end) || Math.floor(Date.now() / 1000));
    const begin = end - R[0];
    SD.ntGraph = SD.ntGraph || {};
    const key = room.id + '|' + b.range + '|' + Math.floor(end / 600), c = SD.ntGraph[key];
    if (c && c.at > Date.now() - 300000) return graphLive(c.data, room.id, b);
    const read = async (types) => {
      const r = await nt('GET', 'getroommeasure', { home_id: H.heat.id, room_id: room.id, scale: R[1], type: types, date_begin: begin, date_end: end, optimize: 'false', real_time: 'true' });
      const rows = [], bd = r.body;
      if (Array.isArray(bd)) bd.forEach((blk) => (blk.value || []).forEach((v, i) => rows.push([blk.beg_time + i * (blk.step_time || 1800)].concat(v))));
      else if (bd && typeof bd === 'object') Object.keys(bd).forEach((ts) => rows.push([Number(ts)].concat(bd[ts])));
      return rows.sort((x, y) => x[0] - y[0]);
    };
    let rows, types = ['temperature', 'sp_temperature', 'heating_power_request'];
    try { rows = await read(types.join(',')); }
    catch (e) { types = ['temperature']; rows = await read('temperature'); }
    // consigne vide (Netatmo ne la renvoie plus toujours avec la température) : demandée seule, puis rangée au plus près dans le temps

    if (rows.length && rows.every((r) => r[2] == null)) {
      try {
        const sp = await read('sp_temperature');
        const step = { '30min': 1800, '3hours': 10800, '1day': 86400, '1week': 604800 }[R[1]] || 1800;
        rows.forEach((r) => { let best = null, bd = Infinity; sp.forEach((q) => { const d = Math.abs(q[0] - r[0]); if (q[1] != null && d < bd) { bd = d; best = q[1]; } }); if (best != null && bd <= step) r[2] = best; });
        if (!types.includes('sp_temperature')) types = ['temperature', 'sp_temperature'];
      } catch (e) { /* consigne indisponible */ }
    }
    // Pièce du thermostat : % de chauffe = temps de marche de la chaudière (sum_boiler_on, en secondes par intervalle)
    const th = (H.heat.therm || []).find((t) => String(t.room) === String(room.id));
    let heatSrc = 'room', heatMissing = !!(th && th.bridge);
    if (th && th.bridge) {
      try {
        const g = await nt('GET', 'getmeasure', { device_id: th.bridge, module_id: th.id, scale: R[1], type: 'sum_boiler_on', date_begin: begin, date_end: end, optimize: 'false', real_time: 'true' });
        const step = { '30min': 1800, '3hours': 10800, '1day': 86400, '1week': 604800 }[R[1]] || 1800;
        const on = {}; const bd = g.body;
        if (Array.isArray(bd)) bd.forEach((blk) => (blk.value || []).forEach((v, i) => { on[blk.beg_time + i * (blk.step_time || step)] = v[0]; }));
        else if (bd && typeof bd === 'object') Object.keys(bd).forEach((ts) => { on[Number(ts)] = bd[ts][0]; });
        const keys = Object.keys(on).map(Number);
        if (keys.length) {
          heatSrc = 'boiler'; heatMissing = false;
          rows.forEach((r) => {
            // valeur la plus proche dans le temps (les horodatages des deux mesures ne tombent pas exactement pareil)
            let best = null, bd2 = Infinity; keys.forEach((k) => { const d = Math.abs(k - r[0]); if (d < bd2) { bd2 = d; best = k; } });
            r[3] = best != null && bd2 <= step ? Math.min(100, Math.round((on[best] || 0) / step * 100)) : null;
          });
        }
      } catch (e) { /* mesure chaudière indisponible */ }
    }
    // chaudière illisible (Netatmo a refusé cette demande) : courbe sans barres de chauffe, gardée 30 s seulement pour réessayer vite
    const data = { ok: true, room: room.id, range: b.range, begin, end, types, heatSrc, heatMissing, rows };
    SD.ntGraph[key] = { at: heatMissing ? Date.now() - 270000 : Date.now(), data };
    Object.keys(SD.ntGraph).forEach((k) => { if (SD.ntGraph[k].at < Date.now() - 1800000) delete SD.ntGraph[k]; });
    return graphLive(data, room.id, b);
  }
  // Historique de température d'une pièce Netatmo (pour les courbes), mis en cache 10 min
  if (b.action === 'nt.roomhist') {
    const H = await ntHomes();
    const room = H.heat && H.heat.rooms.find((r) => String(r.id) === String(b.room));
    if (!room) throw fail(403, 'not_allowed');
    return ntRoomHist(H, room.id, Math.max(1, Math.min(168, Number(b.hours) || 24)), false);
  }
  // Plannings complets (ambiances avec température par pièce, plages de la semaine)
  if (b.action === 'nt.schedules') {
    if (b.fresh) SD.ntHomes = null;
    const H = await ntHomes();
    if (!H.heat) throw fail(404, 'no_heating');
    return { ok: true, rooms: H.heat.rooms, schedules: H.heat.schedules, deleted: (SD.delPlans || []).map((x) => ({ at: x.at, name: x.s.name })) };
  }
  // Supprimer un planning (jamais celui qui est actif) : une copie est gardée pour pouvoir le rétablir
  if (b.action === 'nt.deleteschedule') {
    SD.ntHomes = null;
    const H = await ntHomes();
    const s = H.heat && H.heat.schedules.find((x) => String(x.id) === String(b.id));
    if (!s) throw fail(403, 'not_allowed');
    if (s.selected) throw fail(400, 'invalid', 'planning actif');
    SD.delPlans = (SD.delPlans || []).concat([{ at: Date.now(), s: { name: s.name, hg: s.hg, away: s.away, zones: s.zones, timetable: s.timetable } }]).slice(-5);
    await nt('POST', 'deletehomeschedule', { home_id: H.heat.id, schedule_id: s.id });
    SD.ntHomes = null;
    return { ok: true };
  }
  // Oublier un planning supprimé (il ne sera plus proposé au rétablissement)
  if (b.action === 'nt.forgetdeleted') { SD.delPlans = (SD.delPlans || []).filter((q) => q.at !== Number(b.at)); return { ok: true }; }
  // Rétablir un planning supprimé (recréé à l'identique, avec un nouveau numéro chez Netatmo)
  if (b.action === 'nt.restoreschedule') {
    const x = (SD.delPlans || []).find((q) => q.at === Number(b.at));
    if (!x) throw fail(404, 'not_found');
    SD.ntHomes = null;
    const H = await ntHomes();
    if (H.heat.schedules.length >= 10) throw fail(400, 'invalid', 'nombre maximum de plannings atteint');
    const err = ntCheckSchedule(H, x.s);
    if (err) throw fail(400, 'invalid', err);
    await ntJson('createnewhomeschedule', ntScheduleBody(H, x.s));
    SD.delPlans = SD.delPlans.filter((q) => q !== x); SD.ntHomes = null;
    return { ok: true };
  }
  // Modifier un planning existant (nom, ambiances, plages)
  if (b.action === 'nt.syncschedule') {
    SD.ntHomes = null;
    const H = await ntHomes();
    const cur = H.heat && H.heat.schedules.find((x) => String(x.id) === String(b.id));
    if (!cur) throw fail(403, 'not_allowed');
    const err = ntCheckSchedule(H, b.schedule);
    if (err) throw fail(400, 'invalid', err);
    const body = ntScheduleBody(H, b.schedule); body.schedule_id = cur.id;
    // Netatmo enregistre souvent le planning mais répond lentement ou par une erreur : dans ce cas on relit le planning
    // chez Netatmo, et s'il est bien celui envoyé, c'est réussi (avant : « Netatmo ne répond pas » alors que c'était enregistré)
    let r = null, bad = null;
    try { r = await ntJson('synchomeschedule', body); if (r && r.status && r.status !== 'ok') bad = JSON.stringify(r).slice(0, 300); } catch (e) { bad = String(e && e.message || e).slice(0, 300); }
    SD.ntHomes = null; SD.ntHeat = null;
    if (bad) {
      const want = ntPlanSig(b.schedule);
      let same = false;
      for (let i = 0; i < 3 && !same; i++) {
        await new Promise((ok) => setTimeout(ok, i ? 4000 : 2000));
        try { SD.ntHomes = null; const H2 = await ntHomes(); const now = H2.heat.schedules.find((x) => String(x.id) === String(cur.id)); same = !!now && ntPlanSig(now) === want; } catch (e) {}
      }
      SD.ntSyncErr = { at: Date.now(), msg: bad, saved: same, n: (body.zones || []).length, t: (body.timetable || []).length };
      if (!same) throw fail(502, 'netatmo', bad);
      return { ok: true, id: cur.id, verified: true };
    }
    return { ok: true, id: cur.id };
  }
  // Créer un nouveau planning (à partir d'une copie préparée par l'appli)
  if (b.action === 'nt.createschedule') {
    SD.ntHomes = null;
    const H = await ntHomes();
    if (H.heat.schedules.length >= 10) throw fail(400, 'invalid', 'nombre maximum de plannings atteint');
    const err = ntCheckSchedule(H, b.schedule);
    if (err) throw fail(400, 'invalid', err);
    const r = await ntJson('createnewhomeschedule', ntScheduleBody(H, b.schedule));
    SD.ntHomes = null;
    return { ok: true, id: (r.body && r.body.schedule_id) || null };
  }
  if (b.action === 'nt.schedule') {
    const H = await ntHomes();
    const s = H.heat && H.heat.schedules.find((x) => String(x.id) === String(b.id));
    if (!s) throw fail(403, 'not_allowed');
    await nt('POST', 'switchhomeschedule', { home_id: H.heat.id, schedule_id: s.id });
    SD.ntHomes = null; // le planning « sélectionné » a changé
    return ntHeating(true);
  }
  if (b.action === 'nt.presence') {
    SD.presence = SD.presence || { on: false, state: null, at: null, log: [] };
    SD.presence.on = !!b.on; SD.presence.setAt = Date.now();
    SD.presence.state = null; SD.presence.awaySeen = 0;
    if (SD.presence.on) await presenceCheck(true); // on applique tout de suite selon qui est là
    return ntHeating(true);
  }
  if (b.action === 'nt.return') {
    SD.presence = SD.presence || { on: false, state: null, at: null, log: [] };
    if (b.cancel) { SD.presence.ret = null; return ntHeating(true); }
    const at = Number(b.at);
    if (!isFinite(at) || at < Date.now() - 60000 || at > Date.now() + 31 * 86400000) throw fail(400, 'bad_time');
    const H = await ntHomes();
    const sc = b.sched && H.heat && H.heat.schedules.find((x) => String(x.id) === String(b.sched));
    const arr = Number(b.arr);
    SD.presence.ret = { at: Math.round(at), arr: isFinite(arr) && arr >= at && arr < at + 86400000 ? Math.round(arr) : null, sched: sc ? String(sc.id) : null, name: sc ? sc.name : null, setAt: Date.now() };
    if (b.mode === 'arr' && SD.presence.ret.arr) {
      const n = (v, lo, hi, d) => { v = Number(v); return isFinite(v) && v >= lo && v <= hi ? v : d; };
      const R = SD.presence.ret;
      R.mode = 'arr'; R.room = String(b.room || ''); R.target = n(b.target, 7, 30, 20); R.a = n(b.a, 0.1, 6, 1); R.b = n(b.b, -0.2, 0.3, 0); R.out0 = n(b.out0, -30, 40, 5);
      R.chkAt = 0; await returnWatch(); // heure de relance calculée tout de suite (sans relancer si ce n'est pas l'heure)
    }
    return ntHeating(true);
  }
  if (b.action === 'nt.mode') {
    if (!['schedule', 'away', 'hg'].includes(b.mode)) throw fail(403, 'not_allowed');
    const H = await ntHomes();
    await nt('POST', 'setthermmode', { home_id: H.heat.id, mode: b.mode });
    return ntHeating(true);
  }
  throw fail(400, 'unknown_action');
}

try {
  if (isCron) {
    await enSample();
    // Porte de garage : photo de la caméra si c'est le moment (toutes les 5 min, ou juste après une commande / une confirmation)
    try { await garageAlert(); } catch (e) {}
    try { await waterWatch(false); } catch (e) {}
    try { await presenceCheck(false); } catch (e) {}
    try { await returnWatch(); } catch (e) {}
    try { await agendaWatch(); } catch (e) {}
    try { await boilerWatch(); } catch (e) {}
    try { await relayWatch(); } catch (e) {}
    try { await meteoWatch(); } catch (e) {}
    try { await secuWatch(); } catch (e) {}
    try { await healthWatch(); } catch (e) {}
    try { await battWatch(); } catch (e) {}
    try { await guestWatch(); } catch (e) {}
    try { await elecWatch(); } catch (e) {}
    try { await poolFrostWatch(); } catch (e) {}
    try { await poolChemWatch(); } catch (e) {}
    try { await exoLinkWatch(); } catch (e) {}
    try { await poolRedoxWatch(); } catch (e) {}
    try { await towelSeason(); } catch (e) {}
    try { await homeWatch(); } catch (e) {}
    try { await presWatch(); } catch (e) {}
    try { await routeWatch(); } catch (e) {}
    try { await linkySync(false); } catch (e) {}
    try { await grdfSync(false); } catch (e) {}
    let gu = null; try { gu = await garageCamDue(); } catch (e) {}
    return (gu ? [{ json: { garageUrl: gu } }] : []).concat(OUT_PUSH); // aucune réponse HTTP à envoyer
  }
  if (body.action === 'ping') return reply(200, { ok: true });
  // ---- Eau : état du compteur et des fuites ----
  if (body.action === 'water.state' || body.action === 'water.ack') {
    if (!CFG.qd) return reply(503, { ok: false, error: 'water_not_configured' });
    if (body.action === 'water.ack') { for (const dev of (SD.water && SD.water.dev) || []) await qdPost('devices/' + dev.id + '/commands/acknowledge-alarm'); await waterWatch(true); }
    else await waterWatch(!!body.fresh && !(SD.ww && SD.ww.at > Date.now() - 15000));
    return reply(200, { ok: true, devices: waterOut() });
  }
  if (body.action === 'water.hours') {
    if (!CFG.qd) return reply(503, { ok: false, error: 'water_not_configured' });
    const day = String(body.day || '');
    if (!/^[0-9]{8}$/.test(day)) return reply(400, { ok: false, error: 'bad_day' });
    SD.wh = SD.wh || {};
    const today = enKey(Date.now()).slice(0, 8), c = SD.wh[day];
    if (c && (day < today || c.at > Date.now() - 180000)) return reply(200, { ok: true, day, hours: c.h });
    if (!SD.water || !SD.water.dev) await waterDays();
    const t0 = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8))) / 1000 - 7200, h = {};
    for (const dev of SD.water.dev) {
      const rows = await qd('devices/' + dev.id + '/consumption', { truncate: 'hour', timezone: 'Europe/Paris', from: t0, to: Math.min(t0 + 30 * 3600, Math.floor(Date.now() / 1000)) });
      (Array.isArray(rows) ? rows : []).forEach((r) => { const k = enKey(Number(r.ts) * 1000); if (k.slice(0, 8) === day) { const hh = Number(k.slice(8, 10)); h[hh] = Math.round(((h[hh] || 0) + Number(r.value || 0)) * 10) / 10; } });
    }
    SD.wh[day] = { at: Date.now(), h };
    const cut = enKey(Date.now() - 45 * 86400000).slice(0, 8);
    Object.keys(SD.wh).forEach((k) => { if (k < cut) delete SD.wh[k]; });
    return reply(200, { ok: true, day, hours: h });
  }
  // Eau : à quelle heure on consomme (moyenne par heure sur une période). Heures de chaque jour passé gardées (400 jours),
  // seuls les jours manquants sont lus chez Quandify, par paquets de 14 jours (au plus 6 paquets par appel : l'appli redemande).
  if (body.action === 'water.profile') {
    if (!CFG.qd) return reply(503, { ok: false, error: 'water_not_configured' });
    const from = String(body.from || ''), to = String(body.to || '');
    if (!/^[0-9]{8}$/.test(from) || !/^[0-9]{8}$/.test(to) || from > to) return reply(400, { ok: false, error: 'bad_range' });
    SD.whp = SD.whp || {};
    if (!SD.water || !SD.water.dev) await waterDays();
    const today = enKey(Date.now()).slice(0, 8), since = Math.min.apply(null, SD.water.dev.map((d) => d.since || 0));
    const sinceK = since ? enKey(since * 1000).slice(0, 8) : '00000000';
    const dayMs = (k) => Date.UTC(Number(k.slice(0, 4)), Number(k.slice(4, 6)) - 1, Number(k.slice(6, 8)));
    const keyOf = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
    const want = [];
    for (let t = dayMs(from); t <= dayMs(to); t += 86400000) { const k = keyOf(t); if (k < today && k > sinceK) want.push(k); }
    const miss = want.filter((k) => !SD.whp[k]);
    let chunks = 0;
    for (let i = 0; i < miss.length && chunks < 6; chunks++) {
      const a0 = miss[i], t0 = dayMs(a0) / 1000 - 7200, t1 = Math.min(t0 + 14 * 86400 + 4 * 3600, Math.floor(Date.now() / 1000));
      const got = {};
      for (const dev of SD.water.dev) {
        const rows = await qd('devices/' + dev.id + '/consumption', { truncate: 'hour', timezone: 'Europe/Paris', from: t0, to: t1 });
        (Array.isArray(rows) ? rows : []).forEach((r) => { const k = enKey(Number(r.ts) * 1000), d = k.slice(0, 8), hh = Number(k.slice(8, 10)); got[d] = got[d] || new Array(24).fill(0); got[d][hh] = Math.round((got[d][hh] + Number(r.value || 0)) * 10) / 10; });
      }
      // jours du paquet : avec ou sans relevé (sans relevé = 0 litre, journée gardée quand même pour ne pas la relire)
      for (let t = dayMs(a0); t < dayMs(a0) + 14 * 86400000; t += 86400000) { const k = keyOf(t); if (k >= today) break; if (!SD.whp[k]) SD.whp[k] = got[k] || new Array(24).fill(0); }
      while (i < miss.length && SD.whp[miss[i]]) i++;
    }
    const keys = Object.keys(SD.whp).sort(); keys.slice(0, Math.max(0, keys.length - 400)).forEach((k) => { delete SD.whp[k]; });
    const sum = new Array(24).fill(0); let n = 0;
    want.forEach((k) => { const h = SD.whp[k]; if (!h) return; n++; h.forEach((v, i) => { sum[i] += v; }); });
    return reply(200, { ok: true, from, to, days: n, partial: want.some((k) => !SD.whp[k]), avg: sum.map((v) => (n ? Math.round(v / n * 10) / 10 : 0)) });
  }
  // ---- Trajet vers le travail : clé TomTom et adresses (collées dans l'appli ou envoyées une fois), état, essai ----
  if (/^route[.](key|set|state|test)$/.test(String(body.action))) {
    const R = SD.route = SD.route || {};
    if (body.action === 'route.key') {
      const key = String(body.key || '').trim();
      if (!/^[A-Za-z0-9]{20,64}$/.test(key)) return reply(400, { ok: false, error: 'bad_key' });
      R.key = key; R.err = null;
    }
    if (body.action === 'route.set') {
      if (!R.key) return reply(400, { ok: false, error: 'no_key' });
      const geo = async (v) => {
        if (v && typeof v === 'object' && isFinite(v.lat) && isFinite(v.lon)) return { lat: Number(v.lat), lon: Number(v.lon), label: String(v.label || '').slice(0, 120) };
        const a = String(v || '').trim().slice(0, 160); if (a.length < 5) return null;
        const g = await helpers.httpRequest({ method: 'GET', url: 'https://api.tomtom.com/search/2/geocode/' + encodeURIComponent(a) + '.json?key=' + encodeURIComponent(R.key) + '&countrySet=FR&limit=1&language=fr-FR', json: true, timeout: 20000 });
        const x = (g.results || [])[0]; if (!x) return null;
        return { lat: x.position.lat, lon: x.position.lon, label: (x.address && x.address.freeformAddress) || a };
      };
      let f, t;
      try { f = await geo(body.from); t = await geo(body.to); } catch (e) { return reply(200, { ok: false, error: 'tomtom', detail: String(e.httpCode || (e.response && e.response.status) || e.message || e).slice(0, 80) }); }
      if (!f || !t) return reply(200, { ok: false, error: 'address_not_found' });
      R.from = f; R.to = t;
    }
    if (body.action === 'route.test') {
      try { const st = await routeStatus(false), sb = await routeStatus(true); if (st) R.last = st; if (sb) R.lastBack = sb; R.err = null; } catch (e) { R.err = String(e.httpCode || (e.response && e.response.status) || e.message || e).slice(0, 80); }
    }
    return reply(200, { ok: true, configured: !!R.key, from: R.from || null, to: R.to || null, last: R.last || null, lastBack: R.lastBack || null, err: R.err || null, cfg: CFG.route });
  }
  if (body.action === 'eedweb.account') {
    if (body.clear) { SD.eedweb = null; return reply(200, { ok: true, configured: false }); }
    if (body.user && /^[0-9a-f]{32}$/.test(String(body.of || ''))) {
      SD.eedweb = { user: String(body.user).slice(0, 120), of: String(body.of), n: Math.min(64, Math.max(1, Number(body.n) || 8)) };
      try { await ewLogin(SD.eedweb); } catch (e) { const err = SD.eedweb.err; SD.eedweb = null; return reply(200, { ok: true, configured: false, err: err || String(e.message || e) }); }
    }
    const E = SD.eedweb;
    return reply(200, { ok: true, configured: !!(E && E.user), user: E && E.user ? E.user.slice(0, 2) + '…' : null, err: (E && E.err) || null });
  }
  if (body.action === 'eedweb.rules') { const list = await ewList(!!body.fresh); return reply(200, { ok: true, list, at: SD.eedweb.listAt }); }
  if (body.action === 'eedweb.rule') { return reply(200, { ok: true, rule: await ewRule(Math.round(Number(body.id) || 0)) }); }
  if (body.action === 'eedweb.toggle') {
    // active ou désactive des règles (seulement celles qui ne sont pas déjà dans l'état voulu)
    const ids = [].concat(body.ids || []).map((x) => Math.round(Number(x) || 0)).filter((x) => x > 0).slice(0, 100);
    const r = await ewToggle(ids, !!body.active);
    return reply(200, { ok: true, changed: r.changed, list: r.list, at: SD.eedweb.listAt });
  }
  if (body.action === 'eedweb.periphs') {
    // appareils pour l'éditeur de règles (nom, pièce, type de valeur) et groupes de règles
    await ewNames();
    const E = SD.eedweb;
    if (!E.groups || !(E.groupsAt > Date.now() - 3600000)) { const g = ewGroups(await ewGet('rules_select.php?rule_id=-1')); if (g) { E.groups = g; E.groupsAt = Date.now(); } }
    return reply(200, { ok: true, periphs: E.periphs || [], groups: E.groups || [] });
  }
  if (body.action === 'eedweb.values') {
    const ids = [].concat(body.ids || []).map((x) => Math.round(Number(x) || 0)).filter((x) => x > 0).slice(0, 20);
    const V = await ewValues(ids.map(String)), out = {};
    ids.forEach((i) => { out[i] = V[i] || {}; });
    return reply(200, { ok: true, values: out });
  }
  if (body.action === 'eedweb.save') {
    const id = await ewSave(body.rule || {});
    let list = null; try { list = await ewList(true); } catch (e) {}
    return reply(200, { ok: true, id, rule: await ewRule(id), list, at: SD.eedweb.listAt });
  }
  if (body.action === 'eedweb.histo') {
    // lecture seule : historique d'un appareil avec la source de chaque changement (comme l'onglet Historique du site)
    const pid = Math.round(Number(body.p) || 0); if (!(pid > 0)) throw fail(400, 'bad_periph');
    return reply(200, { ok: true, lines: await ewHisto(pid, Math.min(100, Math.max(5, Number(body.n) || 30)), Math.max(0, Number(body.start) || 0)) });
  }
  if (body.action === 'eedweb.config') {
    // lecture seule : page de configuration d'un appareil (paramètres Z-Wave compris)
    const pid = Math.round(Number(body.p) || 0); if (!(pid > 0)) throw fail(400, 'bad_periph');
    return reply(200, { ok: true, raw: ewDec(await ewGet(body.radio ? 'radio_config_select.php?channel_controller_module_id=' + pid + '&is_camera=0&type=zwave' : 'config_select.php?controller_module_id=' + pid)).slice(0, 120000) });
  }
  if (body.action === 'eedweb.zsent') {
    // lecture seule : commandes Z-Wave envoyées à un appareil et réponses reçues (onglet Paramétrage radio)
    const pid = Math.round(Number(body.p) || 0); if (!(pid > 0)) throw fail(400, 'bad_periph');
    return reply(200, { ok: true, raw: ewDec(await ewGet('radio_sent_data_list.php?channel_controller_module_id=' + pid)).slice(0, 60000) });
  }
  if (body.action === 'eedweb.zget') {
    // demande à un capteur Z-Wave la valeur d'un de ses réglages (CONFIGURATION_GET) : ne change rien
    const pid = Math.round(Number(body.p) || 0), n = Math.round(Number(body.n));
    if (!(pid > 0)) throw fail(400, 'bad_periph'); if (!(n >= 0 && n <= 255)) throw fail(400, 'bad_param');
    const E = SD.eedweb; if (!E || !E.user) throw fail(400, 'no_account');
    let form = 'function_id=13&command_class_id=70&command_name_id=5&b1=' + n;
    if (body.set) {
      // CONFIGURATION_SET : taille 1, 2 ou 4 octets, valeur entière envoyée octet par octet (poids fort d'abord)
      const sz = Math.round(Number(body.size)), v = Math.round(Number(body.v));
      if (![1, 2, 4].includes(sz) || !(v >= 0 && v < Math.pow(256, sz))) throw fail(400, 'bad_value');
      form = 'function_id=13&command_class_id=70&command_name_id=4&b1=' + n + '&b2=' + sz;
      for (let k = 0; k < sz; k++) form += '&b' + (3 + k) + '=' + (Math.floor(v / Math.pow(256, sz - 1 - k)) % 256);
    }
    let r = null;
    for (let i = 0; i < 2; i++) {
      const jar = E.jar && E.jarAt > Date.now() - 15 * 60000 ? E.jar : await ewLogin(E);
      r = await ewHttp(jar, 'POST', 'radio_config_save.php?channel_controller_module_id=' + pid, form);
      if (r.status === 200 && /success/.test(r.text)) break;
      E.jar = null;
    }
    return reply(200, { ok: true, raw: ewDec(r ? r.text : '').slice(0, 2000) });
  }
  if (body.action === 'eedweb.macros') {
    // lecture seule : macros d'un appareil (étapes et délais), comme l'onglet Macros du site
    const pid = Math.round(Number(body.p) || 0); if (!(pid > 0)) throw fail(400, 'bad_periph');
    return reply(200, { ok: true, raw: ewDec(await ewGet('macro_select.php?macro_controller_module_id=' + pid)).slice(0, 30000) });
  }
  if (body.action === 'eedweb.rulehisto') {
    // lecture seule : derniers lancements d'une règle et l'appareil qui l'a déclenchée
    const id = Math.round(Number(body.id) || 0); if (!(id > 0)) throw fail(400, 'bad_rule');
    return reply(200, { ok: true, lines: await ewRuleHisto(id, Math.min(100, Math.max(5, Number(body.n) || 20))) });
  }
  if (body.action === 'alarm.recent') {
    let hist = null;
    try {
      const mine = SD.cmdLog || [];
      hist = (await ewHisto(CFG.alarmW.status, 15)).map((x) => ({ v: x.v, at: x.at, src: /api/i.test(x.src) && mine.some((c) => Math.abs(tLoc(c.at) - tLoc(x.at)) <= 20000) ? 'Maison' : x.src, det: x.det }));
    } catch (e) {}
    return reply(200, { ok: true, log: await intrRecent(), hist });
  }
  if (body.action === 'alarm.origin') {
    // lecture seule : ce qui a déclenché une alerte à cette heure-là (AAAA-MM-JJ HH:MM:SS, heure de Paris)
    const t = String(body.t || ''); if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/.test(t)) throw fail(400, 'bad_time');
    const src = await intrusionOrigin(t);
    return reply(200, { ok: true, src, text: intrText(src), log: (SD.intrLog || []).slice(-10) });
  }
  if (body.action === 'eedweb.menu') {
    const pid = Math.round(Number(body.p) || 0); if (!(pid > 0)) throw fail(400, 'bad_periph');
    return reply(200, { ok: true, menu: await ewMenu(pid) });
  }
  if (body.action === 'eedweb.menulabel') return reply(200, Object.assign({ ok: true }, await ewMenuLabel(body)));
  if (body.action === 'eedweb.menusave') {
    const pid = await ewMenuSave(body);
    let list = null; try { list = await ewList(true); } catch (e) {}
    const menu = await ewMenu(pid), row = menu.values.find((x) => x.v === String(body.v));
    // eedomus renumérote les règles de menu de cet appareil à chaque enregistrement
    const sp = (t) => String(t || '').replace(/[ ]+/g, ' ').trim();
    const hit = row && list && list.find((x) => sp(x.g) === '[' + sp(menu.pn) + ']' && sp(x.n) === sp(row.s));
    return reply(200, { ok: true, menu, rid: hit ? hit.id : null, list, at: SD.eedweb.listAt });
  }
  if (body.action === 'eedweb.delete') {
    const ids = [].concat(body.ids || []).map((x) => Math.round(Number(x) || 0)).filter((x) => x > 0).slice(0, 100);
    const r = await ewDelete(ids);
    return reply(200, { ok: true, deleted: r.deleted, list: r.list, at: SD.eedweb.listAt });
  }
  if (body.action === 'eedweb.get') {
    // lecture seule : liste des règles, ou détail d'une règle
    const path = body.what === 'rule' ? 'rules_select.php?rule_id=' + Math.round(Number(body.id) || 0) : 'rule_list.php?v=2&controller_module_id=-1&controller_wizard_id=0&start=0&limit=1000';
    const t = await ewGet(path);
    return reply(200, { ok: true, text: t.slice(0, 400000) });
  }
  // ---- Agenda : journées eedomus (travail / maison / absence) ----
  if (body.action === 'agenda') return agReply();
  if (body.action === 'agenda.notes') {
    // ce que change chaque type de journée (décrit par le propriétaire, d'après ses règles eedomus)
    const A = SD.agenda = SD.agenda || { per: [] }, at = Number(body.at) || Date.now();
    if (at >= (A.notesAt || 0)) {
      const n = body.notes || {}, o = {};
      [1, 2, 3].forEach((k) => { o[k] = String(n[k] || '').slice(0, 600); });
      A.notes = o; A.notesAt = Math.min(at, Date.now());
    }
    return agReply();
  }
  if (body.action === 'agenda.day') {
    // aujourd'hui (off 0) ou demain (off 1) : écrit tout de suite dans eedomus et gardé comme exception
    const off = body.off === 1 ? 1 : 0, type = Number(body.type);
    if (![1, 2, 3].includes(type)) throw fail(400, 'bad_type');
    const A = SD.agenda = SD.agenda || { per: [] }, day = agDate(off);
    let per = agClean(body.per || A.per).filter((x) => !(x.from === day && x.to === day));
    const week = await agWeek(false).catch(() => null), base = agFor(day, per) || (week && week[agDow(day)]);
    if (base !== type) per.push({ from: day, to: day, type, name: '' });
    A.per = per; A.setAt = Date.now();
    const c0 = await agCur(true).catch(() => null), v0 = c0 && (off ? c0.tomorrow : c0.today);
    if (v0 !== type) await agWrite(off, type); else { A.done = A.done || {}; A.done[off + day] = { at: Date.now() }; }
    return agReply();
  }
  if (body.action === 'agenda.save') {
    const A = SD.agenda = SD.agenda || { per: [] };
    const at = Number(body.at) || Date.now();
    if (at < (A.setAt || 0)) return agReply(); // une version plus récente est déjà là
    const old = A.per || [], per = agClean(body.per);
    A.per = per; A.setAt = Math.min(at, Date.now());
    // période retirée qui couvrait aujourd'hui ou demain : on remet la journée de la semaine type
    const week = await agWeek(false).catch(() => null);
    for (const off of [0, 1]) {
      const day = agDate(off), was = agFor(day, old), now = agFor(day, per);
      if (was && !now && week && week[agDow(day)] && week[agDow(day)] !== was) {
        const c = await agCur(true).catch(() => null), v = c && (off ? c.tomorrow : c.today);
        if (v !== week[agDow(day)]) await agWrite(off, week[agDow(day)]); // seulement si eedomus n'y est pas déjà
      }
      if (now && now !== was) { A.done = A.done || {}; delete A.done[off + day]; }
    }
    try { await agendaWatch(); } catch (e) {}
    return agReply();
  }
  // ---- Gaz réel (relevés GRDF Gazpar, saisis ou importés) : kWh par jour ----
  // ---- Compte GRDF (gaz) : saisi dans l'appli ; le mot de passe n'est jamais renvoyé ----
  if (body.action === 'gas.account') {
    SD.grdf = SD.grdf || {};
    if (body.clear) { SD.grdf = {}; return reply(200, { ok: true, configured: false }); }
    if (body.user != null || body.pass != null) {
      const u = String(body.user || '').trim(), pw = String(body.pass || '');
      if (!/^[^ @]+@[^ @]+[.][^ @]+$/.test(u) || u.length > 120) return reply(400, { ok: false, error: 'bad_user', detail: 'adresse e-mail illisible' });
      if (pw.length < 4 || pw.length > 200) return reply(400, { ok: false, error: 'bad_pass', detail: 'mot de passe vide' });
      const same = SD.grdf.user === u && SD.grdf.pass === pw;
      if (!same) { SD.grdf = { user: u, pass: pw, at: Date.now(), calls: SD.grdf.calls || [], due: !body.quiet }; }
    }
    if (body.sync && SD.grdf.user && !(SD.grdf.syncAt > Date.now() - 300000)) SD.grdf.due = true; // « Mettre à jour maintenant » : lu dans les 30 s, pas plus d'une fois toutes les 5 min
    const G = SD.grdf;
    if (!G.user) return reply(200, { ok: true, configured: false });
    const mask = G.user.replace(/^(.)[^@]*(@.*)$/, '$1…$2');
    return reply(200, { ok: !G.err, configured: true, user: mask, err: G.err || null, last: G.lastDay ? G.lastDay.replace(/^(....)(..)(..)$/, '$3/$2/$1') : null, syncAt: G.syncAt || null, got: G.got || 0, due: !!G.due, detail: G.err || null });
  }
  if (body.action === 'gas.real') {
    SD.gasReal = SD.gasReal || {};
    if (body.days || body.months || body.periods) SD.gasAt = Date.now(); // date de la dernière mise à jour des relevés gaz
    Object.keys(body.days || {}).slice(0, 800).forEach((d) => { const v = Number(body.days[d]); if (/^[0-9]{8}$/.test(d) && isFinite(v) && v >= 0 && v < 2000) SD.gasReal[d] = Math.round(v * 10) / 10; });
    // totaux mensuels GRDF (AAAAMM → kWh) : recalent l'estimation des jours sans facture ni relevé du jour
    SD.gasMonths = SD.gasMonths || {};
    Object.keys(body.months || {}).slice(0, 60).forEach((m) => { const v = Number(body.months[m]); if (/^[0-9]{6}$/.test(m) && isFinite(v) && v >= 0 && v < 20000) SD.gasMonths[m] = Math.round(v); });
    // relevés GRDF par période (export « données facturantes », le 1er et le 14 de chaque mois) : [{ s, e, kwh }]
    // fusion par date de début : un nouvel export complète (ou corrige) ce qui est déjà gardé
    if (Array.isArray(body.periods)) {
      const by = {}; (SD.gasPer || []).forEach((x) => { by[x.s] = x; });
      body.periods.filter((x) => x && /^[0-9]{8}$/.test(x.s) && /^[0-9]{8}$/.test(x.e) && x.s <= x.e && isFinite(x.kwh) && x.kwh >= 0 && x.kwh < 20000).forEach((x) => { by[x.s] = { s: x.s, e: x.e, kwh: Math.round(x.kwh) }; });
      SD.gasPer = Object.keys(by).sort().map((k) => by[k]).slice(-300);
    }
    return reply(200, { ok: true, days: SD.gasReal, months: SD.gasMonths, periods: (SD.gasPer || []).length });
  }
  // ---- Compteur Linky (Enedis, via Conso API) : consommation électrique réelle jour par jour ----
  // La clé (jeton Enedis) est collée dans l'appli ; gardée ici et renvoyée par l'iPhone si elle se perd.
  if (body.action === 'linky.token' || body.action === 'linky.probe' || body.action === 'linky.state') {
    SD.linky = SD.linky || {};
    if (body.action === 'linky.token') {
      // la clé copiée sur l'iPhone peut contenir des retours à la ligne ou des espaces : on les enlève
      const tok = String(body.tok || '').split('').filter((c) => c.charCodeAt(0) > 32 && c.charCodeAt(0) !== 160).join('').replace(/^Bearer/i, ''), prm = String(body.prm || '').replace(/[^0-9]/g, '');
      if (!/^[A-Za-z0-9._~+/=-]{20,4000}$/.test(tok)) return reply(400, { ok: false, error: 'bad_token', detail: 'clé illisible (' + tok.length + ' caractères)' });
      if (prm.length !== 14) return reply(400, { ok: false, error: 'bad_prm', detail: 'le numéro de compteur doit avoir 14 chiffres (' + prm.length + ' reçus)' });
      const same = SD.linky.tok === tok && SD.linky.prm === prm && SD.linky.days && Object.keys(SD.linky.days).length;
      SD.linky.tok = tok; SD.linky.prm = prm; SD.linky.at = Date.now();
      if (!same) { SD.linky.days = {}; try { await linkySync(true); } catch (e) {} }
    }
    if (!SD.linky.tok) return reply(200, { ok: true, configured: false });
    if (body.action === 'linky.state') return reply(200, { ok: true, configured: true, prm: SD.linky.prm.slice(0, 4) + '…' + SD.linky.prm.slice(-2), last: SD.linky.last || null, err: SD.linky.err || null });
    // essai : la consommation des derniers jours, réponse brute (pour vérifier la clé et le format) ; au plus une fois par heure
    if (body.action === 'linky.probe' && SD.linky.probeAt && SD.linky.probeAt > Date.now() - 3600000) return reply(429, { ok: false, error: 'too_soon' });
    if (body.action === 'linky.probe') SD.linky.probeAt = Date.now();
    const P = parisParts(), d1 = P.year + '-' + P.month + '-' + P.day, d0 = new Date(Date.UTC(+P.year, +P.month - 1, +P.day) - 7 * 86400000).toISOString().slice(0, 10);
    try {
      const raw = await helpers.httpRequest({ method: 'GET', url: 'https://conso.boris.sh/api/consommation_quotidienne?pointId=' + SD.linky.prm + '&dateDebut=' + d0 + '&dateFin=' + d1,
        headers: { Authorization: 'Bearer ' + SD.linky.tok, 'User-Agent': 'maison-eedomus (appli domotique privee)' }, json: false, timeout: 20000 });
      SD.linky.err = null;
      return reply(200, { ok: true, configured: true, sample: (typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 3000) });
    } catch (e) {
      SD.linky.err = String(e.httpCode || (e.response && e.response.status) || e.message || e).slice(0, 120);
      return reply(200, { ok: false, configured: true, error: 'linky', detail: SD.linky.err });
    }
  }
  // ---- Voiture électrique (recharge sur prise, repérée dans la courbe du Linky) ----
  if (body.action === 'car.cfg') {
    const CAR = SD.carCfg = SD.carCfg || {}, lim = { kwh100: [8, 40], eff: [0.6, 1], l100: [2, 15], fuel: [0.8, 3.5], min: [500, 3000], cap: [1000, 7500] };
    Object.keys(lim).forEach((k) => { const v = Number(body[k]); if (body[k] != null && isFinite(v) && v >= lim[k][0] && v <= lim[k][1]) CAR[k] = Math.round(v * 1000) / 1000; });
    if (/^[0-9]{8}$/.test(String(body.since || ''))) CAR.since = String(body.since); // jour d'arrivée de la voiture
    // « Entretien fait » : nouvelle échéance à partir d'aujourd'hui et du compteur actuel
    if (body.svcDone) { const o = SD.bydLive && SD.bydLive.rt ? Number(SD.bydLive.rt.odo) : NaN; CAR.svcDate = localNow().slice(0, 10).replace(/-/g, ''); if (isFinite(o) && o > 0) CAR.svcOdo = o; CAR.svcSent = 0; CAR.svcDoneAt = Date.now(); }
    // « pas la voiture » : la recharge repérée est écartée (ou de nouveau comptée)
    if (typeof body.skip === 'string' && /^[0-9]{8}[|][0-9]{2}h[0-9]{2}$/.test(body.skip)) { const L = CAR.skip = CAR.skip || []; const i = L.indexOf(body.skip); if (i >= 0) L.splice(i, 1); else L.push(body.skip); CAR.skip = L.slice(-100); }
    SD.carCache = null; return reply(200, { ok: true, car: carState() });
  }
  // compte BYD (dédié, partagé depuis l'appli BYD) : saisi dans l'appli, gardé ici et envoyé au relais ; jamais renvoyé à l'appli
  if (body.action === 'byd.set') {
    const u = String(body.user || '').trim(), pw = String(body.pass || '');
    if (!u && !pw) { SD.byd = null; SD.carCache = null; return reply(200, { ok: true, configured: false }); }
    if (!/^[^ @]+@[^ @]+[.][^ @]+$/.test(u) && !/^[+0-9]{6,16}$/.test(u)) return reply(400, { ok: false, error: 'bad_user' });
    if (!pw || pw.length > 21 || pw.indexOf('"') >= 0 || [...pw].some((ch) => ch.charCodeAt(0) < 32)) return reply(400, { ok: false, error: 'bad_pass' });
    SD.byd = { user: u, pass: pw, at: Date.now() }; SD.bydLive = null; SD.carCache = null;
    return reply(200, { ok: true, configured: true });
  }
  if (body.action === 'byd.state') {
    const L2 = SD.bydLive || {};
    return reply(200, { ok: true, configured: !!SD.byd, user: SD.byd ? SD.byd.user.replace(/^(.).*(@.*)$/, '$1…$2') : null, seen: L2.seen || null, err: L2.err || null, ch: L2.ch || null, rt: L2.rt || null, chAt: L2.chAt || null });
  }
  if (body.action === 'car.curve') return reply(200, { ok: true, curve: (SD.linky && SD.linky.curve) || {} }); // courbe brute (graphique, contrôle)
  if (body.action === 'car.fetch') { if (SD.linky) SD.linky.curveDay = null; await linkyCurve(true); SD.carCache = null; return reply(200, { ok: true, car: carState(), calls: ((SD.linky || {}).calls || []).length }); }
  // ---- Coût de l'énergie ----
  if (body.action === 'cost' || body.action === 'cost.cfg' || body.action === 'cost.meter') {
    const C = costCfg();
    if (body.action === 'cost.cfg') {
      const lim = { gasPrice: [0.03, 0.5], kw: [2, 40], elecPrice: [0.05, 0.6], waterPrice: [0.5, 20], budget: [10, 2000], gasFixed: [0, 200], ecsKwh: [0, 10000], elecFixed: [0, 200] };
      Object.keys(lim).forEach((k) => { const v = Number(body[k]); if (body[k] != null && isFinite(v) && v >= lim[k][0] && v <= lim[k][1]) { C[k] = Math.round(v * 10000) / 10000; if (k === 'kw') C.kwSrc = body.kwSrc === 'factures' ? 'factures' : 'manuel'; } });
      // factures de gaz réelles (relevées sur l'espace client du fournisseur) : [{ s: AAAAMMJJ, e: AAAAMMJJ, kwh, ttc }]
      // électricité réelle du compteur Linky (relevée sur l'espace client EDF) : { AAAAMMJJ: [kWh, € TTC, € abonnement] }
      if (body.elecDays && typeof body.elecDays === 'object') {
        const ed = Object.assign({}, C.elecDays || {});
        Object.keys(body.elecDays).forEach((d) => { const v = body.elecDays[d]; if (/^[0-9]{8}$/.test(d) && Array.isArray(v) && v.length === 3 && v.every((x) => isFinite(x))) ed[d] = v.map(Number); });
        const cut = Object.keys(ed).sort().slice(-800)[0]; Object.keys(ed).forEach((d) => { if (d < cut) delete ed[d]; });
        C.elecDays = ed; C.elecAt = Date.now();
        if (body.elecContract && typeof body.elecContract === 'string') C.elecContract = body.elecContract.slice(0, 80);
      }
      // anciens tarifs, appliqués jusqu'au jour indiqué (changement de contrat)
      if (body.prev && typeof body.prev === 'object' && /^[0-9]{8}$/.test(String(body.prev.until || ''))) {
        const pv = { until: String(body.prev.until) };
        ['gasPrice', 'gasFixed', 'elecPrice', 'elecFixed'].forEach((k) => { const v = Number(body.prev[k]); if (isFinite(v) && v >= 0 && v < 500) pv[k] = v; });
        C.prev = pv;
      }
      if (Array.isArray(body.gasBills)) C.billsAt = Date.now();
      if (Array.isArray(body.gasBills)) C.gasBills = body.gasBills.filter((x) => x && /^[0-9]{8}$/.test(x.s) && /^[0-9]{8}$/.test(x.e) && isFinite(x.kwh) && isFinite(x.ttc)).slice(0, 36).map((x) => ({ s: x.s, e: x.e, kwh: Number(x.kwh), ttc: Number(x.ttc) }));
      // nombre de chaque appareil non mesuré (estimation de l'électricité)
      if (body.appl && typeof body.appl === 'object') { C.appl = C.appl || {}; Object.keys(body.appl).slice(0, 40).forEach((id) => { const q = Number(body.appl[id]); if (/^[a-z0-9]{2,12}$/.test(id) && Number.isInteger(q) && q >= 0 && q <= 60) C.appl[id] = q; }); }
    }
    if (body.action === 'cost.meter') {
      if (body.reset) C.meters = [];
      else {
        const v = Number(String(body.index).replace(',', '.'));
        if (!isFinite(v) || v <= 0 || v > 9999999) return reply(400, { ok: false, error: 'bad_index' });
        const last = C.meters[C.meters.length - 1];
        if (last && v < last.idx) return reply(400, { ok: false, error: 'index_lower' });
        C.meters.push({ at: Date.now(), day: enKey(Date.now()).slice(0, 8), idx: v });
        C.meters = C.meters.slice(-10);
      }
    }
    let gasErr = null;
    if (CFG.nt) { try { await gasDays(); } catch (e) { gasErr = String(e && e.message || e).slice(0, 80); } }
    let waterErr = null;
    if (CFG.qd) { try { await waterDays(); } catch (e) { waterErr = String(e && e.message || e).slice(0, 80); } }
    const elecAll = Object.assign({}, C.elecDays || {});
    Object.keys((SD.linky && SD.linky.days) || {}).forEach((d) => {
      if (elecAll[d]) return;
      const kwh = SD.linky.days[d], pv = C.prev && C.prev.until && d <= C.prev.until ? C.prev : {};
      const price = pv.elecPrice != null ? pv.elecPrice : C.elecPrice, fixY = pv.elecFixed != null ? pv.elecFixed : C.elecFixed;
      if (!price) return;
      const fx = Math.round((fixY || 0) * 12 / 365 * 100) / 100;
      elecAll[d] = [kwh, Math.round((kwh * price + fx) * 100) / 100, fx];
    });
    const calib = costCalibrate();
    const elec = {};
    if (CFG.tu) Object.keys(CFG.tu.devices).forEach((k) => { const s = enSeries(k); const o = {}; s.days.forEach((x) => { o[x.k] = x.kwh; }); elec[k] = { days: o, since: s.since }; });
    let car = null; try { car = carState(); } catch (e) {}
    return reply(200, { ok: true, car, cfg: { gasPrice: C.gasPrice, kw: C.kw, kwSrc: C.kwSrc, elecPrice: C.elecPrice, waterPrice: C.waterPrice, budget: C.budget, meters: C.meters, appl: C.appl || {}, gasFixed: C.gasFixed || 0, ecsKwh: C.ecsKwh || null, gasBills: C.gasBills || [], billsAt: C.billsAt || null, elecFixed: C.elecFixed || 0, elecDays: elecAll, elecAt: C.elecAt || null, gasReal: SD.gasReal || {}, gasMonths: SD.gasMonths || {}, gasPer: SD.gasPer || [], gasAt: SD.gasAt || null, linkySyncAt: (SD.linky && SD.linky.syncAt) || null, linkyLast: (SD.linky && SD.linky.last) || null, grdfAuto: !!(SD.grdf && SD.grdf.user), grdfLast: (SD.grdf && SD.grdf.lastDay) || null, grdfErr: (SD.grdf && SD.grdf.err) || null, grdfSyncAt: (SD.grdf && SD.grdf.syncAt) || null, elecContract: C.elecContract || null, prev: C.prev || null },
      water: CFG.qd ? { days: SD.water ? SD.water.d : {}, err: waterErr } : null, calib, gas: { days: SD.gas ? SD.gas.d : {}, err: gasErr }, elec });
  }
  // ---- Notifications ----
  if (String(body.action || '').startsWith('push.')) {
    if (!CFG.push) return reply(503, { ok: false, error: 'push_not_configured' });
    SD.push = SD.push || { subs: {}, delay: 2 };
    const ep = String(body.endpoint || ''), k = ep ? pushKey(ep) : null;
    if (ep && !/^https:[/][/][a-z0-9.-]+[/]/i.test(ep)) return reply(400, { ok: false, error: 'bad_endpoint' });
    // Diagnostic (avec jeton) : état de chaque inscription, sans adresse ni clé
    if (body.action === 'push.diag') {
      if (!body.token || !CFG.tokens.includes(body.token)) return reply(401, { ok: false, error: 'unauthorized' });
      if (body.tag) { const out = []; Object.keys(SD.push.subs).forEach((x) => { (SD.push.subs[x].hist || []).filter((h) => h.tag === body.tag).forEach((h) => out.push({ who: SD.push.subs[x].name, at: h.at, title: h.title })); }); return reply(200, { ok: true, sent: out, exoLink: SD.exoLink || null }); } // lecture : notifications d'un type
      return reply(200, { ok: true, subs: Object.keys(SD.push.subs).map((x) => { const v = SD.push.subs[x]; return { host: String(v.endpoint || '').split('/')[2], name: v.name, at: v.at, keys: !!v.keys, app: !!v.app, lastOk: v.lastOk || null, lastErr: v.lastErr || null, q: (v.q || []).length, seen: v.seen || null, hist: (v.hist || []).length, last: (v.hist || []).slice(body.all ? -30 : -6).map((h) => (body.all ? localNow.call(null) && parisParts(new Date(h.at)).day + '/' + parisParts(new Date(h.at)).month + ' ' + parisParts(new Date(h.at)).hour + 'h' + parisParts(new Date(h.at)).minute + ' [' + h.tag + '] ' + h.title + ' | ' + h.body : new Date(h.at).toISOString().slice(11, 16) + ' ' + h.title)), off: v.off || {}, fmt: SD.push.fmt || null }; }) });
    }
    if (body.action === 'push.pending') {
      const s = k && SD.push.subs[k];
      if (!s) return reply(404, { ok: false, error: 'unknown' });
      const sn = body.seen || {};
      s.seen = { at: Date.now(), v: String(sn.v || '').slice(0, 20), data: !!sn.data, parsed: !!sn.parsed, shown: !!sn.shown, err: String(sn.err || '').slice(0, 100) };
      if (body.peek) return reply(200, { ok: true });
      const items = s.q || []; s.q = [];
      return reply(200, { ok: true, items });
    }
    if (body.action === 'push.sub' && k) {
      const kz = body.keys || {}, b64 = /^[A-Za-z0-9_-]{16,120}$/, app = String(body.app || '');
      SD.push.subs[k] = Object.assign(SD.push.subs[k] || {}, { endpoint: ep, name: String(body.name || '').slice(0, 30), at: Date.now() },
        b64.test(kz.p256dh || '') && b64.test(kz.auth || '') ? { keys: { p256dh: kz.p256dh, auth: kz.auth } } : {},
        /^https:[/][/][a-z0-9.-]+[/][^?#]*$/i.test(app) ? { app: app } : {});
    }
    if (body.action === 'push.unsub' && k) delete SD.push.subs[k];
    if (body.action === 'push.route' && k && SD.push.subs[k]) SD.push.subs[k].route = !!body.on; // alerte trajet sur cet iPhone
    // chaque alerte peut être coupée sur cet iPhone : { tag: true } = coupée
    if (body.action === 'push.prefs' && k && SD.push.subs[k] && body.off && typeof body.off === 'object') {
      const off = Object.assign({}, SD.push.subs[k].off || {});
      Object.keys(body.off).slice(0, 30).forEach((t) => { if (/^[a-z]{2,12}$/.test(t)) { if (body.off[t]) off[t] = true; else delete off[t]; } });
      SD.push.subs[k].off = off;
    }
    if (body.action === 'push.hist') return reply(200, { ok: true, hist: (k && SD.push.subs[k] && SD.push.subs[k].hist) || [] });
    if (body.action === 'push.cfg') { const d = Number(body.delay); if ([1, 2, 3, 5, 10, 15, 20, 30, 45, 60].includes(d)) SD.push.delay = d; }
    // Test lancé depuis le serveur (avec jeton) : une notification de test vers tous les iPhone inscrits
    if (body.action === 'push.testall') {
      if (!body.token || !CFG.tokens.includes(body.token)) return reply(401, { ok: false, error: 'unauthorized' });
      if (body.fmt === 'decl' || body.fmt === 'plain') SD.push.fmt = body.fmt === 'decl' ? 'decl' : null;
      const tg = /^(test|garage|water|meteo|smoke|boiler|alarm|batt|pool|poolfrost|poolchem|health|presence)$/.test(String(body.tag || '')) ? body.tag : 'test';
      const n = await pushNotify({ tag: tg, title: String(body.title || 'Maison').slice(0, 60), body: String(body.text || 'Test des notifications').slice(0, 120), badge: null });
      return reply(200, { ok: true, sent: n });
    }
    if (body.action === 'push.test') { const n = k && SD.push.subs[k] ? await pushNotify({ tag: 'test', title: 'Maison', body: 'Les notifications fonctionnent sur cet iPhone 👍', badge: null }, k) : 0; if (!n) return reply(200, { ok: false, error: (k && SD.push.subs[k] && SD.push.subs[k].lastErr) || 'not_subscribed' }); }
    return reply(200, { ok: true, on: !!(k && SD.push.subs[k]), keys: !!(k && SD.push.subs[k] && SD.push.subs[k].keys), route: !!(k && SD.push.subs[k] && SD.push.subs[k].route), off: (k && SD.push.subs[k] && SD.push.subs[k].off) || {}, delay: SD.push.delay || 5, count: Object.keys(SD.push.subs).length });
  }

  // Historique d'un capteur eedomus (liste blanche « readable »), mis en cache 10 min
  if (body.action === 'hist') {
    const id = String(body.id);
    if (!CFG.readable.includes(id)) return reply(403, { ok: false, error: 'not_allowed' });
    const hours = Math.max(1, Math.min(24 * 31, Number(body.hours) || 24));
    SD.hist = SD.hist || {};
    const key = id + '|' + hours, c = SD.hist[key];
    if (c && c.at > Date.now() - 600000) return reply(200, c.data);
    const fmtD = (d) => { const p = {}; new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(d).forEach((x) => { p[x.type] = x.value; }); return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second; };
    const r = await eedomus('get', 'action=periph.history&periph_id=' + encodeURIComponent(id) + '&start_date=' + encodeURIComponent(fmtD(new Date(Date.now() - hours * 3600000))) + '&end_date=' + encodeURIComponent(fmtD(new Date())));
    if (r.success !== 1) return reply(502, { ok: false, error: 'eedomus', detail: r.body });
    const list = (r.body && (r.body.history || r.body)) || [];
    // eedomus renvoie [valeur ou texte, date] : on garde la valeur numérique (courbes) ET le texte (journaux)
    const points = (Array.isArray(list) ? list : []).map((x) => {
      const raw = Array.isArray(x) ? x[0] : (x.value != null ? x.value : x[0]), date = Array.isArray(x) ? x[1] : (x.date || x[1]);
      const n = Number(raw);
      return [date, isNaN(n) ? null : n, String(raw)];
    }).filter((p) => p[0]).sort((a, b2) => (a[0] < b2[0] ? -1 : 1));
    const data = { ok: true, id, points };
    SD.hist[key] = { at: Date.now(), data };
    Object.keys(SD.hist).forEach((k) => { if (SD.hist[k].at < Date.now() - 3600000) delete SD.hist[k]; });
    return reply(200, data);
  }
  if (body.action === 'state') {
    // un module supprimé ou réappairé dans eedomus (« Peripheral does not exist ») ne doit pas bloquer toute l'appli :
    // on le retrouve en relisant par petits paquets, on l'écarte pendant 1 h et on le signale
    SD.missingP = SD.missingP || {};
    const skip = (id) => SD.missingP[id] && SD.missingP[id] > Date.now() - 3600000;
    const want = CFG.readable.filter((id) => !skip(id));
    let r = await eedomus('get', 'action=periph.caract&periph_id=' + want.join(','));
    let body = r.success === 1 ? [].concat(r.body) : null;
    if (!body && r.body && String(r.body.error_code) === '3') {
      body = [];
      for (let i = 0; i < want.length; i += 10) {
        const part = want.slice(i, i + 10), rp = await eedomus('get', 'action=periph.caract&periph_id=' + part.join(','));
        if (rp.success === 1) { body = body.concat(rp.body); continue; }
        for (const id of part) { const r1 = await eedomus('get', 'action=periph.caract&periph_id=' + id); if (r1.success === 1) body = body.concat(r1.body); else SD.missingP[id] = Date.now(); }
      }
    }
    if (!body) return reply(502, { ok: false, error: 'eedomus', detail: r.body });
    const states = {};
    for (const p of body) {
      states[p.periph_id] = { value: p.last_value, text: p.last_value_text, unit: (p.unit || '').trim(), changed: p.last_value_change };
      if (p.battery !== '' && p.battery != null && isFinite(Number(p.battery))) states[p.periph_id].batt = Number(p.battery); // pile (%) des modules sans fil
    }
    // mémorisé pour les journaux : ils ne relisent que les modules qui ont changé
    SD.lastChange = {}; Object.keys(states).forEach((k) => { SD.lastChange[String(k)] = states[k].changed; }); SD.lastChangeAt = Date.now();
    const BL = SD.byd && SD.bydLive && SD.bydLive.chAt ? SD.bydLive : null;
    return reply(200, { ok: true, states, car: BL ? { at: BL.chAt, ch: BL.ch || null, rt: BL.rt ? { soc: BL.rt.soc, evKm: BL.rt.evKm, fuel: BL.rt.fuel, km: BL.rt.km } : null } : null, intr: (SD.intrLog || []).slice(-10), names: CFG.names || {}, at: new Date().toISOString(), missing: Object.keys(SD.missingP).filter(skip), grdfOk: !!(SD.grdf && SD.grdf.user), agAt: (SD.agenda && SD.agenda.setAt) || 0 });
  }

  if (body.action === 'set') {
    const id = String(body.id), value = String(body.value);
    const allowed = CFG.settable[id];
    if (!allowed || !allowed.includes(value)) return reply(403, { ok: false, error: 'not_allowed' });
    const r = await eedomus('set', 'action=periph.value&periph_id=' + encodeURIComponent(id) + '&value=' + encodeURIComponent(value));
    if (r.success !== 1) return reply(502, { ok: false, error: 'eedomus', detail: r.body });
    // commandes de l'alarme envoyées par Maison : pour dire « depuis l'appli Maison » dans l'historique
    if (CFG.alarmW && id === String(CFG.alarmW.status)) SD.cmdLog = (SD.cmdLog || []).concat([{ at: localNow().slice(0, 19).replace('T', ' '), v: value, who: (CFG.names || {})['p' + CFG.tokens.indexOf(body.token)] || '' }]).slice(-50);
    // Porte de garage : on retient l'état d'après la commande envoyée depuis l'appli
    if (id === String(CFG.logs.garage) && (value === '1' || value === '2')) {
      garageSet('unknown', 'commande'); garageCheckSoon();
      // qui a commandé le garage (chaque téléphone a son jeton) : gardé 30 jours et annoncé à toute la famille
      const G = $getWorkflowStaticData('global'), k = 'p' + CFG.tokens.indexOf(body.token), who = (CFG.names || {})[k] || 'quelqu’un';
      G.garageWho = (G.garageWho || []).filter((x) => x.at > Date.now() - 30 * 86400000).concat([{ at: Date.now(), d: localNow(), who }]).slice(-100);
      await pushNotify({ tag: 'garage', title: '🚗 Garage actionné par ' + who, body: 'Commande envoyée depuis l’appli Maison à ' + localNow().slice(11, 16).replace(':', 'h') + ' : la porte bouge (ouverture ou fermeture).' });
    }
    return reply(200, { ok: true, id, value });
  }

  // Journaux des 3 derniers jours : présence, alarme, portes (+ état de la porte de garage)
  if (body.action === 'sens.own') { const S = SD.sensOwn || { ev: [] }; return reply(200, { ok: true, n: S.ev.length, size: JSON.stringify(S.ev).length, ev: S.ev.slice(-Math.min(500, Number(body.n) || 100)) }); }
  if (body.action === 'alarm.own') return reply(200, { ok: true, ev: ((SD.alarmOwn && SD.alarmOwn.ev) || []).slice(-100), err: SD.alarmOwnErr || null, v: SD.alarmOwn ? SD.alarmOwn.v : null, n: SD.alarmOwn ? Object.keys(SD.alarmOwn.chg).length : null }); // historique de l'alarme tenu par le serveur
  if (body.action === 'logs') {
    const kind = String(body.kind || '');
    const list = CFG.logs[kind];
    if (!Array.isArray(list)) return reply(403, { ok: false, error: 'not_allowed' });
    SD.logs = SD.logs || {};
    SD.logHist = SD.logHist || {};
    const c = SD.logs[kind];
    let events;
    if (c && c.at > Date.now() - 15000) events = c.events;
    else {
      let failed = 0, calls = 0;
      const fmtD = (d) => { const p = {}; new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(d).forEach((x) => { p[x.type] = x.value; }); return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second; };
      const pause = async () => { if (calls++) await new Promise((ok) => setTimeout(ok, 550)); }; // eedomus impose 0,5 s entre deux requêtes
      const ask = async (q) => { let r = null; for (let k = 0; k < 3 && !(r && r.success === 1); k++) { if (k) await new Promise((ok) => setTimeout(ok, 1500 * k)); try { r = await eedomus('get', q); } catch (e) { r = null; } } return r && r.success === 1 ? r : null; };
      // 1) Une seule question à eedomus : date du dernier changement de chaque module (ou celle que l'appli vient de lire)
      let lc = SD.lastChange && SD.lastChangeAt > Date.now() - 20000 ? SD.lastChange : null;
      if (!lc) { await pause(); const r0 = await ask('action=periph.caract&periph_id=' + list.map((x) => x.id).join(',')); if (r0) { lc = {}; [].concat(r0.body).forEach((p) => { lc[String(p.periph_id)] = p.last_value_change; }); } }
      const now = Date.now(), LDAYS = kind === 'doors' || kind === 'people' ? 7 : 3, from72 = fmtD(new Date(now - LDAYS * 24 * 3600000)); // portes et présences : 7 jours gardés
      // 2) On ne relit que les modules qui ont changé, et seulement la partie récente (le reste est déjà en mémoire)
      for (const it of list) {
        const id = String(it.id), old = SD.logHist[id], fresh = old && old.at > now - 6 * 3600000 && (old.days || 3) >= LDAYS;
        if (fresh && lc && lc[id] && lc[id] <= old.upTo) continue; // rien de nouveau depuis la dernière lecture
        const from = fresh ? fmtD(new Date(old.at - 120000)) : from72;
        await pause();
        const r = await ask('action=periph.history&periph_id=' + id + '&start_date=' + encodeURIComponent(from) + '&end_date=' + encodeURIComponent(fmtD(new Date())));
        if (!r) { failed++; continue; }
        const seen = {}, ev = [];
        ((r.body && r.body.history) || []).map((x) => [String(x[0]), x[1]]).concat(fresh ? old.ev : []).forEach((x) => { const k = x[1] + '|' + x[0]; if (!seen[k] && x[1] >= from72) { seen[k] = 1; ev.push(x); } });
        SD.logHist[id] = { at: now, upTo: fmtD(new Date(now)), ev, days: LDAYS };
      }
      events = [];
      list.forEach((it) => { const H = SD.logHist[String(it.id)]; (H ? H.ev : []).forEach((x) => { if (x[1] >= from72) events.push({ id: it.id, name: it.name, text: x[0], date: x[1] }); }); });
      events.sort((x, y) => (x.date < y.date ? 1 : -1));
      SD.logs[kind] = { at: Date.now(), events };
      SD.logsFail = SD.logsFail || {}; SD.logsFail[kind] = failed;
    }
    if (kind === 'doors' && SD.sensOwn) {
      const have = {}; events.forEach((e) => { have[e.id + '|' + e.date] = 1; });
      const nm = {}; (CFG.logs.doors || []).forEach((x) => { nm[String(x.id)] = x.name; });
      const lim7 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10); // ouvertures : 30 jours
      events = events.concat(SD.sensOwn.ev.filter((e) => nm[e[0]] && e[2] >= lim7 && !have[e[0] + '|' + e[2]]).map((e) => ({ id: Number(e[0]), name: nm[e[0]], text: e[1], date: e[2] }))).sort((x, y) => (x.date < y.date ? 1 : -1));
    }
    if (kind === 'alarm' && SD.alarmOwn) {
      const have = {}; events.forEach((e) => { have[e.id + '|' + e.date] = 1; });
      const lim3 = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
      events = events.concat(SD.alarmOwn.ev.filter((e) => e.id === String(CFG.alarmW.status) && e.at >= lim3 && !have[e.id + '|' + e.at]).map((e) => ({ id: Number(e.id), name: 'Alarme', text: e.v, date: e.at, src: e.det || e.src }))).sort((x, y) => (x.date < y.date ? 1 : -1));
    }
    const out = { ok: true, kind, events, partial: !!(SD.logsFail && SD.logsFail[kind]) };
    if (kind === 'doors') {
      out.garage = garageState(events);
      // commandes du garage : qui l'a actionné (appli Maison), sinon « hors appli » (raccourci, autre outil eedomus)
      const W = ($getWorkflowStaticData('global').garageWho || []), gid = String(CFG.logs.garage), since = W.length ? W[0].d : null;
      out.events = events.map((e) => {
        if (String(e.id) !== gid || !/ouverture|fermeture/i.test(e.text)) return e;
        const t = parisEpoch(e.date) * 1000, m = W.find((x) => Math.abs(x.at - t) < 20000);
        return Object.assign({}, e, { who: m ? m.who : since && e.date >= since ? 'hors appli' : null });
      });
    }
    return reply(200, out);
  }
  // Correction manuelle de l'état de la porte de garage (après vérification sur la caméra)
  // Alertes caméra par caméra (Réglages) : coupées jusqu'à ce que le propriétaire les réactive
  if (body.action === 'cam.alerts') {
    SD.camMute = SD.camMute || {};
    if (body.id && /^[A-Za-z0-9:_-]{3,40}$/.test(String(body.id))) { if (body.on) delete SD.camMute[body.id]; else SD.camMute[body.id] = Date.now(); }
    if (body.allOff) ((SD.relay && SD.relay.status && SD.relay.status.cams) || []).forEach((c) => { SD.camMute[c.id] = Date.now(); });
    let names = {}; try { (await imDevices()).forEach((d) => { names[d.id] = d.name; }); } catch (e) {}
    const cams = ((SD.relay && SD.relay.status && SD.relay.status.cams) || []).map((c) => ({ id: c.id, name: c.id === 'presence-live' ? 'Présence (enregistrement continu)' : names[c.id] || c.id.slice(0, 6), ok: c.ok, on: !SD.camMute[c.id] }));
    return reply(200, { ok: true, cams });
  }
  // Services en panne : liste actuelle et mise en pause d'une panne connue (ex. caméra débranchée exprès)
  if (body.action === 'health.state' || body.action === 'health.mute') {
    const H = SD.health = SD.health || { open: {} }; H.mute = H.mute || {};
    if (body.action === 'health.mute' && /^[a-z]+(:[A-Za-z0-9:_-]+)?$/.test(String(body.key || ''))) {
      if (body.on) H.mute[body.key] = Date.now(); else delete H.mute[body.key];
      (H.last || []).forEach((x) => { if (x.k === body.key) x.muted = !!body.on; });
    }
    return reply(200, { ok: true, list: H.last || [], at: H.at || null });
  }
  // Déplacements d'une journée : arrêts (5 min ou plus au même endroit) et trajets entre eux, avec les points pour la carte
  if (body.action === 'loc.day') {
    const k = String(body.who || ''), day = String(body.date || '');
    if (!/^p[0-9]+$/.test(k) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)) return reply(400, { ok: false });
    const t0 = parisEpoch(day + ' 00:00:00') * 1000, t1 = t0 + 86400000;
    const all = ((SD.locHist || {})[k] || []), pts = all.filter((q) => q[0] >= t0 && q[0] < t1);
    const before = all.filter((q) => q[0] < t0).pop(); // où la personne était en début de journée
    const P = (before ? [[t0, before[1], before[2], before[3]]] : []).concat(pts);
    const home = (SD.route && SD.route.from) || CFG.meteoPos || null, segs = [];
    let i = 0;
    while (i < P.length) {
      let j = i; const c = { lat: P[i][1], lon: P[i][2] };
      // une position imprécise (GPS pas encore accroché, précision de 1 à 2 km) reste rattachée à l'arrêt si l'arrêt est dans sa zone d'incertitude
      while (j + 1 < P.length && geoDist({ lat: P[j + 1][1], lon: P[j + 1][2] }, c) <= Math.max(200, Math.min(2000, P[j + 1][3] || 0))) j++;
      // arrêt : plusieurs positions au même endroit pendant 5 min ou plus (ou début / fin de journée) ; un point isolé en route n'en est pas un
      // un point seul compte aussi comme arrêt si le suivant arrive 10 min plus tard ou plus (OwnTracks n'envoie rien tant qu'on ne bouge pas)
      const last = j === P.length - 1, next = last ? Math.min(Date.now(), t1) : P[j + 1][0];
      const stayed = (j > i && P[j][0] - P[i][0] >= 5 * 60000) || next - P[j][0] >= 10 * 60000;
      // position de l'arrêt : la plus précise de ses positions
      let bi = i; for (let q = i; q <= j; q++) if ((P[q][3] == null ? 9999 : P[q][3]) < (P[bi][3] == null ? 9999 : P[bi][3])) bi = q;
      if (stayed || i === 0 || last) segs.push({ type: 'stop', from: P[i][0], to: last ? next : Math.max(P[j][0], next - (next - P[j][0] >= 10 * 60000 ? 60000 : next - P[j][0])), lat: P[bi][1], lon: P[bi][2], acc: P[bi][3] || 0, i0: i, i1: j });
      i = j + 1;
    }
    // trajets entre deux arrêts : distance parcourue
    const out = [];
    segs.forEach((g, n) => {
      if (n) {
        // distance : seulement entre positions précises (moins de 500 m d'incertitude), sinon les sauts d'une position imprécise gonflent le total
        const a = segs[n - 1], ok = []; for (let q = a.i1; q <= g.i0; q++) if (q === a.i1 || q === g.i0 || (P[q][3] || 0) <= 500) ok.push(q);
        let km = 0; for (let q = 1; q < ok.length; q++) km += geoDist({ lat: P[ok[q - 1]][1], lon: P[ok[q - 1]][2] }, { lat: P[ok[q]][1], lon: P[ok[q]][2] });
        out.push({ type: 'trip', from: a.to, to: g.from, km: Math.round(km / 100) / 10, p0: a.i1, p1: g.i0 });
      }
      // à la maison si la maison est dans la zone d'incertitude de la position de l'arrêt
      const atHome = home && geoDist(g, home) <= Math.max(200, Math.min(2000, g.acc || 0) + 50);
      out.push({ type: 'stop', from: g.from, to: g.to, lat: g.lat, lon: g.lon, home: !!atHome });
    });
    for (const g of out) if (g.type === 'stop' && !g.home) g.place = await placeOf(g.lat, g.lon);
    return reply(200, { ok: true, who: k, date: day, items: out, pts: P.map((q) => [q[1], q[2]]), acc: P.map((q) => q[3] == null ? null : Math.round(q[3])) });
  }
  // Localisation : dernière position de chaque personne (OwnTracks), distance à la maison, lieu approximatif
  if (body.action === 'loc.state' || body.action === 'loc.forget') {
    SD.loc = SD.loc || {};
    const me = 'p' + CFG.tokens.indexOf(body.token);
    if (body.action === 'loc.forget') { delete SD.loc[me]; if (SD.locHist) delete SD.locHist[me]; } // la personne arrête de partager : tout est effacé
    const home = (SD.route && SD.route.from) || CFG.meteoPos || null, out = [], lim7 = Date.now() - 7 * 86400000;
    Object.keys(SD.locHist || {}).forEach((k) => { SD.locHist[k] = SD.locHist[k].filter((q) => q[0] > lim7); if (!SD.locHist[k].length) delete SD.locHist[k]; });
    for (const k of Object.keys(SD.loc)) {
      const x = SD.loc[k], d = home ? Math.round(geoDist(x, home)) : null;
      const atHome = d != null && d <= Math.max(150, Math.min(400, x.acc || 0));
      out.push({ k, me: k === me, name: x.name, at: x.at, batt: x.batt, acc: x.acc, dist: d, home: atHome, lat: x.lat, lon: x.lon, place: atHome ? null : await placeOf(x.lat, x.lon) });
    }
    return reply(200, { ok: true, fail: SD.otFail || null, list: out.sort((a, b) => (b.me - a.me) || (a.name < b.name ? -1 : 1)), pass: otPass(body.token),
      zone: home ? { lat: Math.round(home.lat * 1e5) / 1e5, lon: Math.round(home.lon * 1e5) / 1e5 } : null });
  }
  // Température de l'eau de la chaudière (réglée à la main) : historique des réglages, au degré près
  if (body.action === 'flow.state' || body.action === 'flow.set') {
    SD.flowLog = SD.flowLog || [];
    if (body.action === 'flow.set') {
      const t = Math.round(Number(body.t));
      if (!(t >= 30 && t <= 80)) return reply(400, { ok: false, error: 'bad_value' });
      SD.flowLog = SD.flowLog.concat([{ at: Date.now(), t }]).slice(-200);
    }
    return reply(200, { ok: true, log: SD.flowLog });
  }
  // « Reste à faire » : lignes marquées faites depuis l'appli (Claude les retire ensuite de docs/changelog.json)
  // Noms des journées types des plannings (Netatmo ne garde que les horaires) : copie de secours de ce que l'iPhone garde
  // Couleurs choisies pour les ambiances des plannings (clé : planning|ambiance)
  if (body.action === 'pt.zcol') {
    SD.zoneCol = SD.zoneCol || {};
    const k = String(body.key || '').slice(0, 60), c = String(body.col || '');
    if (k && /^#[0-9A-Fa-f]{6}$/.test(c)) SD.zoneCol[k] = c;
    return reply(200, { ok: true, all: SD.zoneCol });
  }
  if (body.action === 'pt.names') {
    SD.ptNames = SD.ptNames || {};
    const src = String(body.src || '').slice(0, 40);
    if (body.types && Array.isArray(body.types) && src) {
      const types = body.types.slice(0, 7).map((t) => ({ name: String(t.name || '').slice(0, 24), sl: Array.isArray(t.sl) ? t.sl.slice(0, 48) : [], col: /^#[0-9A-Fa-f]{6}$/.test(String(t.col || '')) ? t.col : null })).filter((t) => t.name && t.sl.length);
      const names = {}; Object.keys(body.names || {}).slice(0, 30).forEach((k) => { names[String(k).slice(0, 20)] = String(body.names[k] || '').slice(0, 24); });
      SD.ptNames[src] = { at: Date.now(), types, names };
    }
    return reply(200, { ok: true, all: SD.ptNames });
  }
  if (body.action === 'todo.done' || body.action === 'todo.list') {
    SD.todoDone = SD.todoDone || [];
    const t = String(body.text || '').slice(0, 300);
    if (body.action === 'todo.done' && t && SD.todoDone.indexOf(t) < 0) SD.todoDone = SD.todoDone.concat([t]).slice(-100);
    return reply(200, { ok: true, done: SD.todoDone });
  }
  if (body.action === 'meteo') return reply(200, await meteo(!!body.force));
  if (body.action === 'meteo.past') return reply(200, await meteoPast());
  // journal des corrections de présence faites par le serveur (absent : GPS loin ; présent : arrivée GPS)
  // personnes reconnues par les caméras Netatmo : vue ou pas, dernière fois vue (diagnostic de présence)
  if (body.action === 'nt.persons') {
    const hd = await nt('GET', 'homesdata', {}), out = [];
    for (const h of ((hd.body && hd.body.homes) || []).filter((x) => (x.persons || []).length)) {
      const st = await nt('GET', 'homestatus', { home_id: h.id }), ps = {};
      ((st.body && st.body.home && st.body.home.persons) || []).forEach((p) => { ps[p.id] = p; });
      h.persons.forEach((p) => { const q = ps[p.id] || {}; out.push({ name: p.pseudo || null, away: q.out_of_sight == null ? null : !!q.out_of_sight, seen: q.last_seen ? q.last_seen * 1000 : null }); });
    }
    return reply(200, { ok: true, persons: out });
  }
  if (body.action === 'pres.log') return reply(200, { ok: true, absent: ((SD.presW || {}).log || []), present: ((SD.presA || {}).log || []) });
  // piles faibles (pour l'appli) : relevé du jour, refait si plus vieux que 6 h
  if (body.action === 'batt.state') {
    const B = SD.batt = SD.batt || { sent: {} };
    if (!B.at || B.at < Date.now() - 6 * 3600000 || body.force) { try { const all = await battScan(); battSplit(B, all); B.at = Date.now(); } catch (e) {} }
    if (body.resetSent) B.sent = {}; // la prochaine vérification renvoie l'alerte au nouveau format
    return reply(200, { ok: true, at: B.at || null, low: B.low || [], next: B.next || [], nt: SD.ntBatt ? SD.ntBatt.m.map((m) => [m.type, m.state]) : null });
  }
  if (body.action === 'meteo.morning') { // diagnostic de l'alerte du matin
    const M = SD.meteo || {}, P = parisParts();
    return reply(200, { ok: true, now: P.hour + ':' + P.minute, morningDay: M.morningDay || null, meteoAge: M.at ? Math.round((Date.now() - M.at) / 60000) : null, tNow: M.data && M.data.now ? M.data.now.t : null,
      hours: M.data ? (M.data.hours || []).slice(0, 4).map((x) => x.t.slice(11, 16) + ' ' + x.temp + ' code ' + x.code) : null, subs: SD.push ? Object.values(SD.push.subs || {}).map((x) => ({ seen: x.seen ? new Date(x.seen.at).toISOString() + ' shown=' + x.seen.shown + ' err=' + x.seen.err : null, q: (x.q || []).map((i) => i.tag + '@' + new Date(i.at).toISOString()), lastSent: x.lastSent || null, fail: x.fail || null })) : [] });
  }
  if (body.action === 'out.hist') return reply(200, await outHist(body.from, body.to));
  if (body.action === 'garage.mark') {
    if (body.state !== 'open' && body.state !== 'closed') return reply(403, { ok: false, error: 'not_allowed' });
    garageSet(body.state, 'manuel');
    // la prochaine photo deviendra une référence pour cet état (apprentissage jour / nuit)
    SD.garageCalib = { state: body.state, until: Date.now() + 5 * 60000 };
    SD.garageDues = [Date.now() + 25000];
    if (SD.logs) delete SD.logs.doors;
    return reply(200, { ok: true, garage: garageState([]) });
  }

  if (String(body.action || '').startsWith('nt.')) {
    if (!CFG.nt) return reply(503, { ok: false, error: 'netatmo_not_configured' });
    return reply(200, await netatmo(body));
  }
  if (body.action === 'bak.info') return reply(200, { ok: true, sizes: bakSizes(), at: (SD.relay && SD.relay.bakAt) || null, relay: (SD.relay && SD.relay.status && SD.relay.status.bak) || null });
  if (body.action === 'relay.hello') return await relayHello(body);
  if (body.action === 'relay.events') return await relayEvents(body);
  if (body.action === 'relay.byd') return relayByd(body);
  if (String(body.action || '').startsWith('relay.')) return reply(200, await relay(body));
  if (String(body.action || '').startsWith('im.')) return reply(200, await imou(body));
  if (String(body.action || '').startsWith('tu.')) return reply(200, await tuya(body));
  if (String(body.action || '').startsWith('iq.')) return reply(200, await iaqua(body));

  return reply(400, { ok: false, error: 'unknown_action' });
} catch (e) {
  if (isCron) return OUT_PUSH;
  if (e && e.httpStatus) return reply(e.httpStatus, { ok: false, error: e.code || 'error', detail: e.detail });
  return reply(500, { ok: false, error: 'exception', detail: String(e && e.message || e) });
}
`;

// Garde-fou : ne jamais déployer un code qui ne compile pas (sinon toute l'appli tombe).
try {
  new Function('$input', '$getWorkflowStaticData', 'Buffer', 'return (async function(){' + code + '\n});');
} catch (e) {
  console.error('ARRÊT : le code n8n ne compile pas ->', e.message);
  process.exit(1);
}

// Analyse de la photo du garage (nœud séparé, même mémoire que le workflow)
const garageCode = `
const G = $getWorkflowStaticData('global');
function localNow() {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).forEach((x) => { p[x.type] = x.value; });
  return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second;
}
let buf;
try { buf = await this.helpers.getBinaryDataBuffer(0, 'data'); } catch (e) { G.garageCam = Object.assign({}, G.garageCam || {}, { error: 'image' }); return []; }
// Lecture du BMP (24/32 bits ou 8 bits avec palette)
const off = buf.readUInt32LE(10), w = buf.readInt32LE(18), hh = buf.readInt32LE(22), bpp = buf.readUInt16LE(28), h = Math.abs(hh);
const rowSize = Math.floor((bpp * w + 31) / 32) * 4, palOff = 14 + buf.readUInt32LE(14);
const gray = [];
for (let y = 0; y < h; y++) {
  const row = hh < 0 ? y : h - 1 - y;
  for (let x = 0; x < w; x++) {
    let r, g, b;
    if (bpp >= 24) { const i = off + row * rowSize + x * (bpp / 8); b = buf[i]; g = buf[i + 1]; r = buf[i + 2]; }
    else { const k = buf[off + row * rowSize + x], pi = palOff + k * 4; b = buf[pi]; g = buf[pi + 1]; r = buf[pi + 2]; }
    gray.push(0.299 * r + 0.587 * g + 0.114 * b);
  }
}
// on ignore la zone de la date incrustée (en haut à droite), qui change à chaque photo
const keep = [];
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { if (!(y <= 2 && x >= Math.floor(w * 0.66))) keep.push(gray[y * w + x]); }
const mean = keep.reduce((s, v) => s + v, 0) / keep.length;
const sd = Math.sqrt(keep.reduce((s, v) => s + (v - mean) * (v - mean), 0) / keep.length) || 1;
const vec = keep.map((v) => Math.round((v - mean) / sd * 1000) / 1000);
const ncc = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s / a.length; };
G.garageRefs = G.garageRefs || [];
// Nettoyage unique : une photo enregistrée sous les deux états (porte encore en mouvement, mauvais bouton) brouille tout.
// Pour chaque groupe de photos quasi identiques, on garde l'état le plus souvent confirmé.
if (G.garageFix !== 1 && G.garageRefs.length) {
  const same0 = (x, y) => x.v.length === y.v.length && ncc(x.v, y.v) > 0.97;
  G.garageRefs = G.garageRefs.filter((r) => { const grp = G.garageRefs.filter((q) => same0(r, q)); const n = grp.filter((q) => q.state === r.state).length; return n * 2 >= grp.length; });
  G.garageFix = 1;
}
// Apprentissage : la photo qui suit une confirmation manuelle devient une référence (6 au maximum par état)
if (G.garageCalib && G.garageCalib.until > Date.now()) {
  // la dernière confirmation gagne : on retire les photos identiques enregistrées sous l'autre état
  G.garageRefs = G.garageRefs.filter((r) => r.state === G.garageCalib.state || r.v.length !== vec.length || ncc(vec, r.v) <= 0.97);
  G.garageRefs.push({ state: G.garageCalib.state, v: vec, at: Date.now(), bright: Math.round(mean) });
  const st = G.garageCalib.state, same = G.garageRefs.filter((r) => r.state === st);
  if (same.length > 6) G.garageRefs.splice(G.garageRefs.indexOf(same[0]), 1);
  G.garageCalib = null;
}
const best = { open: null, closed: null };
G.garageRefs.forEach((r) => { if (r.v.length !== vec.length) return; const c = ncc(vec, r.v); if (best[r.state] === null || c > best[r.state]) best[r.state] = c; });
let state = null, margin = null;
if (best.open !== null && best.closed !== null) {
  margin = Math.round((best.open - best.closed) * 1000) / 1000;
  if (margin > 0.08) state = 'open'; else if (margin < -0.08) state = 'closed';
}
G.garageCam = { at: Date.now(), tryAt: (G.garageCam && G.garageCam.tryAt) || Date.now(), state, margin, best, bright: Math.round(mean) };
// Porte encore en mouvement ou état pas sûr juste après une commande : nouvelle photo 30 s plus tard
if (!state && G.garage && G.garage.state === 'unknown' && (G.garageRetry || 0) > 0) { G.garageRetry--; G.garageDues = (G.garageDues || []).concat([Date.now() + 20000]); }
// État confirmé par la caméra : on met à jour l'état mémorisé s'il change (ou s'il était « à vérifier »)
if (state && (!G.garage || G.garage.state !== state)) {
  const prev = G.garage, fromCmd = prev && prev.state === 'unknown' && prev.src === 'commande' && prev.date;
  G.garage = { state, date: fromCmd || localNow(), src: 'camera' };
  G.garageLog = [{ state, date: G.garage.date, src: 'camera' }].concat(G.garageLog || []).slice(0, 40);
  if (G.logs) delete G.logs.doors;
}
return [];
`;
try { new Function('$getWorkflowStaticData', 'return (async function(){' + garageCode + '\n});'); }
catch (e) { console.error('ARRÊT : le code « Analyse garage » ne compile pas ->', e.message); process.exit(1); }

const NAME = 'Maison · API eedomus';
const PATH = 'maison';

const workflow = {
  name: NAME,
  nodes: [
    {
      parameters: {
        httpMethod: 'POST',
        path: PATH,
        responseMode: 'responseNode',
        options: { allowedOrigins: '*' },
      },
      id: randomUUID(),
      name: 'Webhook',
      type: 'n8n-nodes-base.webhook',
      typeVersion: 2,
      position: [0, 0],
      webhookId: '6d1f5c2e-6a0b-4c55-9d2a-3c8e5a1f0b01',
    },
    {
      // Minuterie : relevés d'énergie Smart Life toutes les 5 minutes (le code décide s'il faut vraiment interroger Tuya)
      parameters: { rule: { interval: [{ field: 'seconds', secondsInterval: 30 }] } },
      id: randomUUID(),
      name: 'Relevés énergie',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1.2,
      position: [0, 220],
    },
    {
      parameters: { jsCode: code },
      id: randomUUID(),
      name: 'eedomus',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: [260, 0],
    },
    {
      parameters: {
        respondWith: 'json',
        responseBody: '={{ JSON.stringify($json.data) }}',
        options: {
          responseCode: '={{ $json.status }}',
          responseHeaders: { entries: [{ name: 'Access-Control-Allow-Origin', value: '*' }] },
        },
      },
      id: randomUUID(),
      name: 'Réponse',
      type: 'n8n-nodes-base.respondToWebhook',
      typeVersion: 1.1,
      position: [760, -120],
    },
    // --- Notifications chiffrées : envoyées telles quelles (octets bruts) au service de notification d'Apple ---
    {
      parameters: { conditions: { string: [{ value1: '={{ $json.pushOut ? "oui" : "" }}', operation: 'isNotEmpty' }] } },
      id: randomUUID(), name: 'Notification ?', type: 'n8n-nodes-base.if', typeVersion: 1, position: [380, -240],
    },
    {
      parameters: {
        method: 'POST', url: '={{ $json.pushOut.url }}',
        sendHeaders: true, specifyHeaders: 'json', jsonHeaders: '={{ JSON.stringify($json.pushOut.headers) }}',
        sendBody: true, contentType: 'binaryData', inputDataFieldName: 'data',
        options: { timeout: 10000, response: { response: { neverError: true } } },
      },
      id: randomUUID(), name: 'Envoi notification', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [620, -300],
      onError: 'continueRegularOutput',
    },
    // --- Porte de garage vue par la caméra : photo → image réduite (32×24) → comparaison aux références ---
    {
      parameters: { conditions: { string: [{ value1: '={{ $json.garageUrl || "" }}', operation: 'isNotEmpty' }] } },
      id: randomUUID(), name: 'Photo garage ?', type: 'n8n-nodes-base.if', typeVersion: 1, position: [500, 0],
    },
    {
      parameters: { url: '={{ $json.garageUrl }}', options: { response: { response: { responseFormat: 'file' } } } },
      id: randomUUID(), name: 'Photo garage', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [760, 120],
    },
    {
      parameters: { operation: 'resize', width: 32, height: 24, resizeOption: 'ignoreAspectRatio', options: { format: 'bmp' } },
      id: randomUUID(), name: 'Réduire', type: 'n8n-nodes-base.editImage', typeVersion: 1, position: [980, 120],
    },
    {
      parameters: { jsCode: garageCode },
      id: randomUUID(), name: 'Analyse garage', type: 'n8n-nodes-base.code', typeVersion: 2, position: [1200, 120],
    },
  ],
  connections: {
    Webhook: { main: [[{ node: 'eedomus', type: 'main', index: 0 }]] },
    'Relevés énergie': { main: [[{ node: 'eedomus', type: 'main', index: 0 }]] },
    eedomus: { main: [[{ node: 'Notification ?', type: 'main', index: 0 }]] },
    'Notification ?': { main: [[{ node: 'Envoi notification', type: 'main', index: 0 }], [{ node: 'Photo garage ?', type: 'main', index: 0 }]] },
    'Photo garage ?': { main: [[{ node: 'Photo garage', type: 'main', index: 0 }], [{ node: 'Réponse', type: 'main', index: 0 }]] },
    'Photo garage': { main: [[{ node: 'Réduire', type: 'main', index: 0 }]] },
    'Réduire': { main: [[{ node: 'Analyse garage', type: 'main', index: 0 }]] },
  },
  settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none' },
};

const base = env.N8N_URL.replace(/\/+$/, '');
const headers = { 'X-N8N-API-KEY': env.N8N_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' };

async function api(method, path, body) {
  const res = await fetch(base + '/api/v1' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

async function findByName(name) {
  let cursor;
  do {
    const r = await api('GET', '/workflows?limit=100' + (cursor ? '&cursor=' + cursor : ''));
    const hit = r.data.find((w) => w.name === name);
    if (hit) return hit;
    cursor = r.nextCursor;
  } while (cursor);
  return null;
}

const existing = await findByName(NAME);
let wf;
if (existing) {
  // Conserver la mémoire du workflow (jeton Netatmo qui tourne) d'un déploiement à l'autre.
  const full = await api('GET', `/workflows/${existing.id}`);
  if (full.staticData) workflow.staticData = full.staticData;
  if (existing.active) await api('POST', `/workflows/${existing.id}/deactivate`);
  try {
    wf = await api('PUT', `/workflows/${existing.id}`, workflow);
  } catch (e) {
    if (!/staticData/.test(e.message)) throw e;
    delete workflow.staticData;
    wf = await api('PUT', `/workflows/${existing.id}`, workflow);
    console.log('Attention : la mémoire du workflow n\'a pas pu être conservée.');
  }
  console.log('Workflow mis à jour :', wf.id);
} else {
  wf = await api('POST', '/workflows', workflow);
  console.log('Workflow créé :', wf.id);
}
await api('POST', `/workflows/${wf.id}/activate`);
console.log('Workflow activé. URL :', `${base}/webhook/${PATH}`);
// Mémo local de l'identifiant (dossier private/ : seulement sur le PC, absent dans le cloud)
if (existsSync(join(root, 'private'))) writeFileSync(join(root, 'private', 'n8n-workflow-id.txt'), wf.id);
