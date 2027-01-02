/* Maison — appli de pilotage eedomus + Netatmo (PWA).
   Le jeton d'accès n'est jamais dans le code : il est déposé une fois sur le téléphone
   via le lien d'installation (#k=...) et gardé dans le stockage local de l'iPhone. */
(function () {
  'use strict';

  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  };
  var m = location.hash.match(/k=([A-Za-z0-9_-]{16,})/);
  if (m) {
    store.set('maison.token', m[1]);
    var nm = location.hash.match(/n=([^&]+)/); if (nm) store.set('maison.name', decodeURIComponent(nm[1]));
  }
  var userName = store.get('maison.name') || '';

  var token = store.get('maison.token');
  var CFG = null, LOG = null, STATES = {}, lastOk = 0, offline = false;
  var NT = null, ntErr = false, ntRoom = store.get('maison.ntRoom') || '';
  var ntPend = null;           // { room, temp, timer } : consigne en cours de réglage
  var CAMS = null, camsAt = 0, camsLoading = false, liveCam = null, liveHd = true;
  var IM = null, imAt = 0, imLoading = false;
  var TU = null, tuPend = {};   // Smart Life : état des appareils, actions en cours
  // ---------- Cache commun gardé sur l'iPhone ----------
  // Dernières données reçues (appareils, chauffage, courbes, énergie…) : affichées dès l'ouverture, puis mises à jour derrière.
  var PC = {}; try { PC = JSON.parse(localStorage.getItem('maison-pc') || '{}') || {}; } catch (e) { PC = {}; }
  var pcTimer = 0;
  function pcGet(k, maxAge) { var c = PC[k]; return c && (!maxAge || Date.now() - c.at < maxAge) ? c : null; }
  function pcSet(k, v) {
    PC[k] = { at: Date.now(), v: v };
    clearTimeout(pcTimer); pcTimer = setTimeout(function () {
      try { localStorage.setItem('maison-pc', JSON.stringify(PC)); }
      catch (e) { PC = {}; try { localStorage.removeItem('maison-pc'); } catch (e2) {} } // place pleine : on repart de zéro
    }, 400);
  }
  (function () {
    var c;
    if ((c = pcGet('state', 12 * 3600e3))) { STATES = c.v || {}; lastOk = c.at; } // l'en-tête indique l'âge (« il y a 2 h ») jusqu'à la mise à jour
    if ((c = pcGet('nt', 12 * 3600e3))) NT = c.v;
    if ((c = pcGet('tu', 12 * 3600e3))) TU = c.v;
  })();
  var openRoom = store.get('maison.open') || 'salon';
  var newVersion = false;
  var pending = {};            // id -> { value, until } : affichage immédiat avant confirmation
  var app = document.getElementById('app');
  var tabsEl = document.getElementById('tabs');
  var TAB = store.get('maison.tab') || 'home';
  var sheet = document.getElementById('sheet');
  var toastEl = document.getElementById('toast'), toastT;

  // ---------- Outils ----------
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function icon(n) { return '<svg class="i"><use href="#' + n + '"/></svg>'; }
  function val(id) {
    var p = pending[id];
    if (p && p.until > Date.now()) return String(p.value);
    var s = STATES[id]; return s ? String(s.value) : undefined;
  }
  function num(id) { var v = parseFloat(val(id)); return isNaN(v) ? null : v; }
  function fmt(n, d) { return n == null || isNaN(n) ? '—' : Number(n).toFixed(d == null ? 1 : d).replace('.', ','); }
  function hhmm(ts) { return new Date(ts * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }); }
  function dateFr(iso) { var d = new Date(iso + 'T12:00:00'); return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }); }
  function toast(msg, err) {
    toastEl.textContent = msg; toastEl.className = 'toast' + (err ? ' err' : ''); toastEl.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(function () { toastEl.hidden = true; }, 2400);
  }
  function ago(t) {
    var s = Math.round((Date.now() - t) / 1000);
    if (s < 10) return "à l'instant"; if (s < 60) return 'il y a ' + s + ' s';
    return 'il y a ' + Math.round(s / 60) + ' min';
  }
  var vidFs = false;
  document.addEventListener('webkitbeginfullscreen', function () { vidFs = true; }, true);
  document.addEventListener('webkitendfullscreen', function () { vidFs = false; setTimeout(render, 300); }, true);
  document.addEventListener('fullscreenchange', function () { vidFs = !!document.fullscreenElement; if (!vidFs) setTimeout(render, 300); });
  function busy() { if (vidFs) return true; var ae = document.activeElement; if (ae && ae.type === 'time') return true; return document.querySelector('.confirming, .armed-confirm, .slide.dragging') || (TAB === 'cams' && document.querySelector('#app video') && allCams().map(function (c) { return c.id; }).join(',') === camsSig); }

  // ---------- API (n8n) ----------
  function api(body) {
    body.token = token;
    return fetch(CFG.api, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok || !j.ok) { var e = new Error(j.error || 'HTTP ' + r.status); e.status = r.status; e.detail = j.detail || null; throw e; }
          return j;
        });
      });
  }
  // alertes d'intrusion (avec leur origine), gardées aussi sur l'iPhone : le serveur peut perdre sa liste
  var INTR = []; try { INTR = JSON.parse(localStorage.getItem('maison-intr') || '[]'); } catch (e) {}
  // fresh = liste recalculée par le serveur (elle remplace) ; sinon on n'ajoute que les nouvelles alertes
  function intrMerge(list, fresh) {
    var by = {}; INTR.forEach(function (x) { if (x && x.at) by[x.at] = x; });
    (list || []).forEach(function (x) { if (x && x.at && (fresh || !by[x.at])) by[x.at] = x; });
    var all = Object.keys(by).sort().map(function (k) { return by[k]; }).slice(-15);
    if (JSON.stringify(all) === JSON.stringify(INTR)) return;
    INTR = all; try { localStorage.setItem('maison-intr', JSON.stringify(INTR)); } catch (e) {}
  }
  var intrAsk = 0, AHIST = []; try { AHIST = JSON.parse(localStorage.getItem('maison-ahist') || '[]'); } catch (e) {}
  // d'où vient un changement de l'alarme (source notée par eedomus)
  function srcTxt(src, det) {
    if (src === 'Maison') return 'depuis l’appli Maison';
    if (/r.gle/i.test(src)) return det ? 'règle « ' + det + ' »' : 'une règle automatique';
    if (/macro/i.test(src)) return det ? 'macro « ' + det + ' »' : 'une macro eedomus';
    if (/api/i.test(src)) return 'raccourci iPhone ou appli (API)';
    if (/web|site|portail/i.test(src)) return 'à la main sur le site eedomus';
    return src ? src + (det ? ' : ' + det : '') : 'source inconnue';
  }
  // Historique de l'alarme : volet repliable, avec le dernier changement résumé dans l'en-tête
  function ahLabel(v) {
    var t = String(v || '');
    if (/desactiv|désactiv/i.test(t)) return 'Alarme désactivée';
    if (/tempo.*intrusion/i.test(t)) return 'Intrusion détectée (25 s pour désactiver)';
    if (/temporis/i.test(t)) return 'Armement en cours (temporisé)';
    if (/sir.ne/i.test(t)) return 'Sirène déclenchée';
    if (/activ/i.test(t)) return 'Alarme activée';
    return t;
  }
  function alAcc(k, ic, title, sum, body) {
    return '<details class="acc2 pacc" data-pacc="' + k + '"' + (PACC[k] ? ' open' : '') + '><summary><span class="ic">' + icon(ic) + '</span><span class="alr-t"><b>' + esc(title) + '</b><small>' + esc(sum) + '</small></span>' + icon('down') + '</summary><div class="pacc-b"><div class="card2 flat">' + body + '</div></div></details>';
  }
  function ahistHTML() {
    if (!AHIST.length) return '';
    var when = function (x) { return x.at.slice(8, 10) + '/' + x.at.slice(5, 7) + ' à ' + x.at.slice(11, 16).replace(':', 'h'); };
    var rows = AHIST.slice(0, 8).map(function (x) {
      var on = /activ.e$/i.test(x.v) && !/desactiv|désactiv/i.test(x.v), off = /desactiv|désactiv/i.test(x.v);
      return '<div class="row"><span class="ic">' + icon(off ? 'shieldoff' : on ? 'shieldok' : 'shield') + '</span><span><b>' + esc(ahLabel(x.v)) + '</b><small>' + esc(when(x) + ' · par ' + srcTxt(x.src, x.det)) + '</small></span></div>';
    }).join('');
    return alAcc('ahist', 'clock', 'Historique de l’alarme', 'Dernier : ' + ahLabel(AHIST[0].v).replace(/^Alarme /, '') + ' le ' + when(AHIST[0]), rows);
  }
  function intrHTML() {
    if (Date.now() - intrAsk > 600000) { intrAsk = Date.now(); api({ action: 'alarm.recent' }).then(function (j) { var n = JSON.stringify(INTR) + JSON.stringify(AHIST); intrMerge(j.log, true); if (j.hist) { AHIST = j.hist; try { localStorage.setItem('maison-ahist', JSON.stringify(AHIST)); } catch (e) {} } else intrAsk = Date.now() - 540000; if (JSON.stringify(INTR) + JSON.stringify(AHIST) !== n && TAB === 'alarm' && !busy()) render(); }).catch(function () { intrAsk = 0; }); }
    var lim = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10), L = INTR.filter(function (x) { return x.at.slice(0, 10) >= lim; }).slice(-5).reverse();
    if (!L.length) return '';
    var MO = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
    var d0 = L[0], dd = Number(d0.at.slice(8, 10)) + ' ' + MO[Number(d0.at.slice(5, 7)) - 1] + ' à ' + d0.at.slice(11, 16).replace(':', 'h');
    return alAcc('intr', 'walk', 'Alertes d’intrusion (30 jours)', L.length + ' alerte' + (L.length > 1 ? 's' : '') + ' · dernière le ' + dd + (d0.siren ? ', avec sirène' : ''), L.map(function (x) {
      var d = Number(x.at.slice(8, 10)) + ' ' + MO[Number(x.at.slice(5, 7)) - 1] + ' à ' + x.at.slice(11, 16).replace(':', 'h');
      var man = x.how && x.how.src && !/r.gle|macro/i.test(x.how.src);
      var src = man ? 'Déclenchée à la main : ' + srcTxt(x.how.src, x.how.det) : (x.src || []).map(function (s) { return (s.kind === 'door' ? s.name + ' ouverte' : 'Mouvement ' + s.name) + (s.arm ? ' (déjà là à l’armement)' : '') + (s.at ? ' (' + s.at.slice(11, 19) + ')' : ''); }).join(' · ') || 'Origine inconnue';
      return '<div class="row"><span class="ic">' + icon(x.siren ? 'shield' : 'walk') + '</span><span><b>' + esc(src) + '</b><small>' + esc(d) + (x.siren ? ' · la sirène a été déclenchée' : ' · pré-alerte, sans sirène') + '</small></span></div>';
    }).join(''));
  }
  var CARH = null; try { CARH = JSON.parse(localStorage.getItem('maison-car') || 'null'); } catch (e) {}
  // ligne Voiture de l'accueil : autonomie électrique, batterie, recharge en cours
  function carQrow(qrow) {
    var c = CARH; if (!c) return '';
    var ch = c.ch, rt = c.rt || {}, soc = ch && ch.soc != null ? ch.soc : rt.soc, on = ch && Number(ch.state) === 1;
    var st = (rt.evKm ? fmt(rt.evKm, 0) + ' km élec. · ' : '') + (soc != null ? fmt(soc, 0) + ' %' : '') + (on ? ' · ⚡ en charge' + (ch.fullH >= 0 ? ', encore ' + ch.fullH + 'h' + String(ch.fullM || 0).padStart(2, '0') : '') : '') + (rt.fuel != null ? ' · essence ' + fmt(rt.fuel, 0) + ' %' : '');
    return qrow('car', on ? 'okc' : 'cool', 'Voiture', st, '<button class="qbtn" data-qcar>Voir</button>', ['car']);
  }
  var refreshing = false, fails = 0;
  function refresh() {
    if (refreshing || !token) return; refreshing = true;
    api({ action: 'state' }).then(function (j) {
      if (j.names && JSON.stringify(j.names) !== JSON.stringify(NAMES)) { NAMES = j.names; try { localStorage.setItem('maison-names', JSON.stringify(NAMES)); } catch (e) {} }
      if (j.car !== undefined) { CARH = j.car; try { localStorage.setItem('maison-car', JSON.stringify(CARH)); } catch (e) {} }
      if (j.grdfOk === false) grdfResend();
      if (j.agAt !== undefined) agGuard(j.agAt); // compte GRDF effacé côté serveur : l'iPhone le renvoie
      if (j.intr) intrMerge(j.intr);
      STATES = j.states; pcSet('state', j.states); lastOk = Date.now(); fails = 0; offline = false; if (!busy()) render();
    }).catch(function (e) {
      if (e.status === 401) { token = null; return setup(); }
      fails++;
      if (fails >= 2) { offline = true; render(); } else setTimeout(refresh, 3000); // une seule erreur : on réessaie vite, sans alarmer
    }).then(function () { refreshing = false; });
  }
  // « Sur présence » : si le serveur a perdu le choix fait sur cet iPhone (enregistrement concurrent), on le renvoie
  var presFix = 0;
  function presenceGuard(j) {
    var L = null; try { L = JSON.parse(localStorage.getItem('maison-presence') || 'null'); } catch (e) {}
    var P = j && j.presence; if (!L || !P || P.on === L.on || (P.setAt || 0) >= L.at || Date.now() - L.at > 7 * 86400000 || Date.now() - presFix < 20000) return;
    presFix = Date.now();
    api({ action: 'nt.presence', on: L.on }).then(function (k) { NT = k; if (!busy()) render(); }).catch(function () {});
  }
  var retFix = 0;
  // Le serveur peut perdre ou remettre une ancienne version de la relance (deux exécutions qui se chevauchent) :
  // l'iPhone garde la dernière version choisie (ou l'annulation) et la renvoie si le serveur n'a pas la même.
  function retGuard(j) {
    var L = null, X = 0; try { L = JSON.parse(localStorage.getItem('maison-ret') || 'null'); X = +localStorage.getItem('maison-retx') || 0; } catch (e) {}
    var P = (j && j.presence) || {}, R = P.ret, away = j && (j.mode === 'away' || j.mode === 'hg') && P.state !== 'home';
    var send = function (body) { if (Date.now() - retFix < 20000) return; retFix = Date.now(); api(body).then(function (k) { NT = k; if (!busy()) render(); }).catch(function () {}); };
    if (X) { // annulation choisie sur cet iPhone
      if (!R || R.fired || Date.now() - X > 86400000) { try { localStorage.removeItem('maison-retx'); } catch (e) {} return; }
      if ((R.setAt || 0) < X - 5000) return send({ action: 'nt.return', cancel: true });
      try { localStorage.removeItem('maison-retx'); } catch (e) {}
    }
    if (!L) return;
    var lim = L.mode === 'arr' ? L.arr - 300000 : L.at;
    if ((R && R.fired) || lim < Date.now() + 60000 || !away) { if (!R || R.fired) { try { localStorage.removeItem('maison-ret'); } catch (e) {} } return; }
    var same = R && String(R.sched || '') === String(L.sched || '') && (L.mode === 'arr' ? R.mode === 'arr' && R.arr === L.arr : R.mode !== 'arr' && R.at === L.at);
    if (same) return;
    if (R && (R.setAt || 0) > (L.setAt || 0) + 5000) { try { localStorage.removeItem('maison-ret'); } catch (e) {} return; } // réglé plus récemment ailleurs (autre iPhone)
    send(Object.assign({}, L, { action: 'nt.return', setAt: undefined, at: Math.max(L.at, Date.now() + 30000) }));
  }
  function refreshHeating() {
    if (!token) return;
    api({ action: 'nt.heating' }).then(function (j) { NT = j; pcSet('nt', j); ntErr = false; presenceGuard(j); retGuard(j); if (!busy()) render(); setTimeout(preloadGraphs, 4000); })
      .catch(function () { ntErr = true; if (!NT) render(); });
  }
  // dernière liste de caméras gardée sur l'iPhone (affichée tout de suite, rechargée derrière)
  (function () { try { var c = JSON.parse(localStorage.getItem('maison-cams') || 'null'); if (c && Date.now() - c.at < 3600000) { CAMS = c.nt || null; IM = c.im || null; } } catch (e) {} })();
  function saveCams() { try { localStorage.setItem('maison-cams', JSON.stringify({ at: Date.now(), nt: CAMS && !CAMS.error ? CAMS : null, im: IM && !IM.error ? IM : null })); } catch (e) {} }
  function loadCams(force) {
    if (camsLoading || (!force && CAMS && Date.now() - camsAt < 60000)) return;
    camsLoading = true;
    api({ action: 'nt.cameras', fresh: !!force }).then(function (j) { CAMS = j; camsAt = Date.now(); saveCams(); })
      .catch(function () { if (!CAMS) CAMS = { error: true, cameras: [], events: [] }; })
      .then(function () { camsLoading = false; snapRefresh(); if (!busy()) render(); if (!sheet.hidden && sheet.dataset.view === 'cams' && !sheet.querySelector('video')) renderCams(); });
  }
  // Smart Life (Tuya) : sauna et compteurs de la piscine
  // iAquaLink (Zodiac) : électrolyseur eXO et pompe à chaleur
  var IQ = null, iqPend = {}, iqStage = {}, iqNote = {};
  function refreshIq(fresh) {
    if (!token) return;
    api({ action: 'iq.state', fresh: fresh === true }).then(function (j) { IQ = j; pcSet('iq', j); if (!sheet.hidden && sheet.dataset.view === 'timers' && !TED) renderTimers(); if (!busy() && !Object.keys(iqPend).some(function (k) { return iqPend[k].timer; })) render(); }).catch(function () { if (!IQ) IQ = { error: true }; });
  }
  function iqVal(dev, key, base) { var st = iqStage[dev + ':' + key]; if (st != null) return st; var p = iqPend[dev + ':' + key]; return p && p.until > Date.now() ? p.v : base; }
  // Réglages à chiffre (chloration, pH, consigne eau) : on les prépare, puis on touche « Enregistrer » ; l'appli relit ensuite l'appareil et dit s'il a bien pris le réglage
  function iqLabel(key, v) { return key === 'swc' ? 'Chloration ' + v + ' %' : key === 'ph_sp' ? 'Consigne pH ' + fmt(v, 1) : key === 'tsp' ? 'Consigne eau ' + fmt(v, 1) + '°' : key; }
  function iqCur(dev, key) { var x = dev === 'exo' ? IQ.exo : IQ.hp; if (!x) return null; return dev === 'exo' ? (key === 'ph_sp' ? x.phSp : x[key]) : (key === 'tsp' ? x.setpoint : (x.on ? 1 : 0)); }
  function iqStaged(dev) { return Object.keys(iqStage).some(function (k) { return k.indexOf(dev + ':') === 0; }); }
  function iqHm() { var d = new Date(); return ('0' + d.getHours()).slice(-2) + 'h' + ('0' + d.getMinutes()).slice(-2); }
  function iqBar(dev) {
    var n = iqNote[dev], h = '';
    if (iqStaged(dev)) h += '<div class="iq-save"><span>Modifié, pas encore enregistré</span><button class="act" data-iq-cancel="' + dev + '">Annuler</button><button class="act primary" data-iq-save="' + dev + '">Enregistrer</button></div>';
    if (n && Date.now() - n.at < 180000) h += '<p class="iq-note ' + (n.ok === true ? 'ok' : n.ok === false ? 'bad' : 'wait') + '">' + esc(n.txt) + '</p>';
    return h;
  }
  // relit l'appareil quelques secondes après l'envoi et compare avec ce qu'on a demandé
  function iqCheck(dev, items) {
    setTimeout(function () {
      api({ action: 'iq.state', fresh: true }).then(function (j) {
        IQ = j; pcSet('iq', j);
        var bad = items.filter(function (it) { var c = iqCur(dev, it.key); return c == null || Math.abs(Number(c) - Number(it.v)) > 0.05; });
        iqNote[dev] = bad.length
          ? { ok: false, at: Date.now(), txt: '⚠️ Envoyé, mais l’appareil n’a pas encore confirmé (' + bad.map(function (it) { return it.label; }).join(', ') + '). Réessaie dans un instant.' }
          : { ok: true, at: Date.now(), txt: '✅ Enregistré à ' + iqHm() + ', confirmé par l’appareil : ' + items.map(function (it) { return it.label; }).join(', ') + '.' };
        if (!bad.length) toast('✅ Enregistré');
        render();
      }).catch(function () { iqNote[dev] = { ok: false, at: Date.now(), txt: '⚠️ Envoyé, mais impossible de vérifier pour le moment (iAquaLink ne répond pas).' }; render(); });
    }, 8000);
  }
  function iqSave(dev) {
    var items = [];
    Object.keys(iqStage).forEach(function (k) { if (k.indexOf(dev + ':') === 0) { var ky = k.split(':')[1]; items.push({ dev: dev, key: ky, v: iqStage[k], label: iqLabel(ky, iqStage[k]) }); } });
    if (!items.length) return;
    items.forEach(function (it) { iqPend[dev + ':' + it.key] = { v: it.v, until: Date.now() + 25000 }; delete iqStage[dev + ':' + it.key]; });
    iqNote[dev] = { ok: null, at: Date.now(), txt: 'Envoi à l’appareil…' }; render();
    var chain = Promise.resolve();
    items.forEach(function (it) { chain = chain.then(function () { return api({ action: 'iq.set', dev: dev, key: it.key, value: it.v }); }); });
    chain.then(function () { toast('Envoyé, vérification…'); iqCheck(dev, items); }).catch(function (e) {
      items.forEach(function (it) { delete iqPend[dev + ':' + it.key]; });
      iqNote[dev] = { ok: false, at: Date.now(), txt: '⚠️ Pas enregistré : ' + (e && e.status === 403 ? 'réglage non autorisé.' : 'iAquaLink ne répond pas, réessaie.') };
      render(); toast('Pas enregistré', true);
    });
  }
  function iqSend(dev, key, value, msg) {
    iqPend[dev + ':' + key] = { v: value, until: Date.now() + 20000 };
    return api({ action: 'iq.set', dev: dev, key: key, value: value }).then(function () {
      toast(msg + ' · envoyé');
    }).catch(function (e) { delete iqPend[dev + ':' + key]; iqNote[dev] = { ok: false, at: Date.now(), txt: '⚠️ Pas enregistré : ' + (e.status === 403 ? 'réglage non autorisé.' : 'iAquaLink ne répond pas, réessaie.') }; render(); toast('Pas enregistré', true); return false; });
  }
  var SCH = { vsp: 'Filtration', swc: 'Électrolyse', aux: 'Auxiliaire' };
  // appareil de la piscine hors ligne : depuis combien de temps (« 2 j 4 h ») et date exacte de la déconnexion
  function offDur(t) { var m = Math.max(0, Math.round((Date.now() - t) / 60000)), d = Math.floor(m / 1440), hh = Math.floor(m % 1440 / 60); return d ? d + ' j ' + hh + ' h' : hh >= 3 || !(m % 60) ? hh + ' h' : hh ? hh + ' h ' + String(m % 60).padStart(2, '0') : m + ' min'; }
  function offLine(t) { if (!t) return ''; var q = new Date(t); return '<p class="pool-off">Déconnecté depuis le ' + esc(q.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })) + ' à ' + String(q.getHours()).padStart(2, '0') + 'h' + String(q.getMinutes()).padStart(2, '0') + ' (' + offDur(t) + ')</p>'; }
  // heure estimée de l'électrolyseur (Fluidra ne la donne pas) : écart mesuré quand un programme démarre ou s'arrête
  function exoClockHTML(x) {
    var c = x.clock, p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    var nxt = (x.schedules || []).filter(function (s) { return s.enabled && s.start !== s.end; }).map(function (s) { return s.start; }).sort()[0];
    if (!c) return '<p class="pool-clk">🕐 Heure de l’électrolyseur : pas encore mesurée' + (nxt ? ' (au prochain début ou fin de programme, par exemple ' + esc(nxt) + ')' : '') + '</p>';
    var d = new Date(Date.now() + c.off * 60000), gap = Math.abs(c.off), m = new Date(c.at);
    var how = gap <= c.err ? 'à l’heure' : gap >= 60 ? (c.off > 0 ? 'en avance' : 'en retard') + ' de ' + Math.floor(gap / 60) + ' h ' + p2(gap % 60) : gap + ' min ' + (c.off > 0 ? 'd’avance' : 'de retard');
    return '<p class="pool-clk' + (gap >= 20 ? ' bad' : '') + '">🕐 Heure de l’électrolyseur : ≈ <b>' + p2(d.getHours()) + 'h' + p2(d.getMinutes()) + '</b> (' + how + ', à ' + c.err + ' min près) · mesurée au ' + esc(c.prog) + ' le ' + p2(m.getDate()) + '/' + p2(m.getMonth() + 1) + '</p>';
  }
  function poolExoHTML(it) {
    if (!IQ) return '<div class="pool"><p class="muted">Lecture de l\'électrolyseur…</p></div>';
    var x = IQ.exo; if (!x) return '<div class="pool"><p class="muted">Électrolyseur indisponible pour le moment.</p></div>';
    var swc = iqVal('exo', 'swc', x.swc), ph = iqVal('exo', 'ph_sp', x.phSp), boost = iqVal('exo', 'boost', x.boost), pump = iqVal('exo', 'pump', x.pump), off = !x.online;
    var sub = [x.ph != null ? 'pH ' + fmt(x.ph, 1) : null, x.orp != null ? 'Redox ' + x.orp + ' mV' : null, x.water != null ? 'Eau ' + x.water + '°' : null].filter(Boolean).join(' · ');
    var progs = (x.schedules || []).filter(function (s) { return s.enabled; }).map(function (s) {
      var kind = SCH[String(s.endpoint || '').replace(/[_0-9]+$/, '')] || s.name;
      return { kind: kind, txt: s.start + '–' + s.end + (s.active ? ' (en cours)' : '') };
    });
    var byKind = {}; progs.forEach(function (p) { (byKind[p.kind] = byKind[p.kind] || []).push(p.txt); });
    return '<div class="pool' + (off ? ' off' : '') + '">' +
      '<div class="pool-hd"><span class="ic">' + icon('drop') + '</span><span><b>' + esc(it.name) + '</b><small>' + esc(sub || '—') + '</small></span>' +
      '<span class="pill2 ' + (off ? 'bad' : 'ok') + '">' + (off ? 'Hors ligne' + (x.since ? ' · ' + offDur(x.since) : '') : 'Connecté') + '</span></div>' + (off ? offLine(x.since) : '') + (off ? '' : exoClockHTML(x)) +
      '<div class="pool-grid">' +
      '<div class="ctl"><small>Chloration</small><div class="stp"><button data-iq-step="exo:swc:-10"' + (off ? ' disabled' : '') + ' aria-label="Moins">−</button><b id="iq-exo-swc"' + (iqStage['exo:swc'] != null ? ' class="chg"' : '') + '>' + (swc == null ? '—' : swc + ' %') + '</b><button data-iq-step="exo:swc:10"' + (off ? ' disabled' : '') + ' aria-label="Plus">+</button></div></div>' +
      '<div class="ctl"><small>Consigne pH</small><div class="stp"><button data-iq-step="exo:ph_sp:-0.1"' + (off ? ' disabled' : '') + ' aria-label="Moins">−</button><b id="iq-exo-ph_sp"' + (iqStage['exo:ph_sp'] != null ? ' class="chg"' : '') + '>' + (ph == null ? '—' : fmt(ph, 1)) + '</b><button data-iq-step="exo:ph_sp:0.1"' + (off ? ' disabled' : '') + ' aria-label="Plus">+</button></div></div>' +
      '<button class="ctl tog' + (boost ? ' is-on' : '') + '" data-iq-tog="exo:boost"' + (off ? ' disabled' : '') + '><small>Boost' + (boost && x.boostTime ? ' · ' + esc(x.boostTime) : '') + '</small><span class="sw"></span></button>' +
      '<button class="ctl tog' + (pump ? ' is-on' : '') + '" data-iq-tog="exo:pump"' + (off ? ' disabled' : '') + '><small>Filtration</small><span class="sw"></span></button>' +
      (x.aux1 != null ? '<button class="ctl tog wide' + (iqVal('exo', 'aux1', x.aux1) ? ' is-on light' : '') + '" data-iq-tog="exo:aux1"' + (off ? ' disabled' : '') + '><small>' + icon('bulb') + 'Éclairage piscine</small><span class="sw"></span></button>' : '') +
      '</div>' + iqBar('exo') +
      '<button class="pool-sched" data-timers>' + icon('cal') + '<span>' + (progs.length ? Object.keys(byKind).map(function (k) { return '<b>' + esc(k) + '</b> ' + esc(byKind[k].join(' · ')); }).join('<br>') : 'Aucun programme actif') +
      '</span><span class="pool-edit">Programmes' + icon('down') + '</span></button>' +
      '</div>';
  }
  function poolHpHTML(it) {
    if (!IQ) return '';
    var x = IQ.hp; if (!x) return '<div class="pool"><p class="muted">Pompe à chaleur indisponible pour le moment.</p></div>';
    var on = iqVal('hp', 'on', x.on ? 1 : 0), tsp = iqVal('hp', 'tsp', x.setpoint), off = !x.online;
    var pill = off ? 'Hors ligne' + (x.since ? ' · ' + offDur(x.since) : '') : on ? (x.heating ? 'Chauffe' : 'En marche') : 'Arrêtée';
    var sub = [x.water != null ? 'Eau ' + fmt(x.water, 1) + '°' : null, x.air != null ? 'Air ' + fmt(x.air, 1) + '°' : null].filter(Boolean).join(' · ') + (off ? ' (dernières valeurs)' : '');
    return '<div class="pool' + (off ? ' off' : '') + '">' +
      '<div class="pool-hd"><span class="ic">' + icon('flame') + '</span><span><b>' + esc(it.name) + '</b><small>' + esc(sub || '—') + '</small></span>' +
      '<span class="pill2 ' + (off ? 'bad' : on ? 'heat' : '') + '">' + esc(pill) + '</span></div>' + (off ? offLine(x.since) : '') +
      '<div class="pool-grid">' +
      '<div class="ctl"><small>Consigne eau</small><div class="stp"><button data-iq-step="hp:tsp:-0.5"' + (off ? ' disabled' : '') + ' aria-label="Moins">−</button><b id="iq-hp-tsp"' + (iqStage['hp:tsp'] != null ? ' class="chg"' : '') + '>' + (tsp == null ? '—' : fmt(tsp, 1) + '°') + '</b><button data-iq-step="hp:tsp:0.5"' + (off ? ' disabled' : '') + ' aria-label="Plus">+</button></div></div>' +
      '<button class="ctl tog' + (on ? ' is-on heat' : '') + '" data-iq-tog="hp:on"' + (off ? ' disabled' : '') + '><small data-label>' + (off ? 'Dernier état : ' + (on ? 'marche' : 'arrêt') : on ? 'En marche' : 'Arrêtée') + '</small><span class="sw"></span></button>' +
      '</div>' + iqBar('hp') +
      (off ? '<p class="note-q">La pompe à chaleur ne communique plus avec le cloud Zodiac. Rallume-la (ou vérifie son Wi-Fi) pour la piloter.</p>' : '') +
      '</div>';
  }
  var IQ_LIM = { swc: [0, 100], ph_sp: [6.8, 7.6], tsp: [15, 32] };
  function iqStep(dev, key, delta) {
    var cur = iqCur(dev, key), st = iqStage[dev + ':' + key], p = iqPend[dev + ':' + key];
    var base = st != null ? st : (p && p.until > Date.now() ? p.v : cur);
    if (base == null) return;
    var lim = IQ_LIM[key], v = Math.round((base + delta) * 10) / 10;
    v = Math.max(lim[0], Math.min(lim[1], v));
    if (cur != null && Math.abs(v - cur) < 0.05) delete iqStage[dev + ':' + key]; else iqStage[dev + ':' + key] = v;
    delete iqNote[dev]; render();
  }

  function refreshTuya(fresh) {
    if (!token) return;
    api({ action: 'tu.state', fresh: fresh === true }).then(function (j) { TU = j; pcSet('tu', j); if (!busy()) render(); }).catch(function () {});
  }
  function tuDev(key) { return TU && TU.devices ? TU.devices[key] : null; }
  function tuOn(key) { var p = tuPend[key]; if (p && p.until > Date.now()) return p.on; var d = tuDev(key); return !!(d && d.on); }
  function watts(w) { return w == null ? '—' : w >= 1000 ? fmt(w / 1000, 2) + ' kW' : fmt(w, 0) + ' W'; }

  // Imou : photos demandées seulement à l'ouverture des caméras (quota gratuit limité)
  function loadImou(force) {
    if (imLoading || (!force && IM && Date.now() - imAt < 120000)) return;
    imLoading = true;
    api({ action: 'im.cameras', snaps: true }).then(function (j) { IM = j; imAt = Date.now(); saveCams(); })
      .catch(function (e) { var q = /OP1013|exceed limit/i.test((e && e.detail) || ''); if (!IM || q) IM = { error: true, quota: q, cameras: (IM && IM.cameras) || [] }; })
      .then(function () { imLoading = false; if (!busy()) render(); if (!sheet.hidden && sheet.dataset.view === 'cams' && !sheet.querySelector('video')) renderCams(); });
  }
  function norm(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim(); }
  function allCams() {
    var a = [];
    if (CAMS && CAMS.cameras) CAMS.cameras.forEach(function (c) { a.push(Object.assign({ src: 'netatmo' }, c)); });
    if (IM && IM.cameras) IM.cameras.forEach(function (c) { a.push(Object.assign({ src: 'imou' }, c)); });
    var cc = (CFG && CFG.cameras) || {}, hidden = (cc.hidden || []).map(norm), order = (cc.order || []).map(norm);
    a = a.filter(function (c) { return hidden.indexOf(norm(c.name)) < 0; });
    var rank = function (c) { var i = order.indexOf(norm(c.name)); return i < 0 ? 99 : i; };
    return a.sort(function (x, y) { return rank(x) - rank(y); });
  }
  function roomCams(room) {
    return allCams().filter(function (c) { return (c.src === 'netatmo' && room.camera) || (c.src === 'imou' && norm(c.name) === norm(room.name)); });
  }
  function roomHasCam(room) {
    if (room.camera) return true;
    return !!(IM && IM.cameras && IM.cameras.some(function (c) { return norm(c.name) === norm(room.name); })) || ['cellier', 'piscine', 'jardin', 'garage', 'salon'].indexOf(norm(room.name)) >= 0;
  }
  // ---------- Retour visible sur le bouton touché : vibration, « en cours » puis ✓ (au lieu d'un message en bas) ----------
  var FB = null, hapEl = null;
  function haptic() {
    try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) {}
    try { // iPhone : un interrupteur système caché donne une petite vibration (iOS 18 et plus)
      if (!hapEl) { hapEl = document.createElement('label'); hapEl.style.cssText = 'position:fixed;left:-99px;top:0;opacity:0;pointer-events:none'; hapEl.innerHTML = '<input type="checkbox" switch>'; document.body.appendChild(hapEl); }
      hapEl.click();
    } catch (e) {}
  }
  var FB_ATTR = ['qgo', 'yesno', 'choice', 'action', 'tuya', 'iqTog', 'ntStep', 'light', 'shutter', 'pushTest', 'routeTest'];
  function fbStart(el) {
    if (!el) return;
    for (var i = 0; i < FB_ATTR.length; i++) {
      var k = FB_ATTR[i]; if (el.dataset[k] == null) continue;
      var attr = 'data-' + k.replace(/[A-Z]/g, function (c) { return '-' + c.toLowerCase(); });
      FB = { sel: '[' + attr + '="' + String(el.dataset[k]).replace(/["\\]/g, '') + '"]', st: 'wait', t: Date.now() };
      haptic(); fbApply(); return;
    }
  }
  function fbDone(ok) { if (!FB || Date.now() - FB.t > 15000) return false; FB.st = ok ? 'ok' : 'err'; FB.t = Date.now(); fbApply(); setTimeout(function () { if (FB && FB.st !== 'wait' && Date.now() - FB.t >= 1400) { FB = null; fbApply(); } }, 1500); return true; }
  function fbApply() {
    Array.prototype.forEach.call(document.querySelectorAll('.fb-wait, .fb-ok, .fb-err'), function (x) { x.classList.remove('fb-wait', 'fb-ok', 'fb-err'); });
    if (!FB) return;
    if (FB.st === 'wait' && Date.now() - FB.t > 8000) { FB = null; return; }
    Array.prototype.forEach.call(document.querySelectorAll(FB.sel), function (x) { x.classList.add('fb-' + FB.st); });
  }
  document.addEventListener('click', function (e) { var el = e.target.closest && e.target.closest('button, [role="button"]'); if (el) fbStart(el); }, true);
  function send(id, value, opts) {
    opts = opts || {};
    if (opts.optimistic !== false) pending[id] = { value: value, until: Date.now() + 8000 };
    render();
    return api({ action: 'set', id: id, value: value }).then(function () {
      if (!fbDone(true) && opts.msg) toast(opts.msg);
      setTimeout(refresh, 1500); setTimeout(refresh, 6000);
    }).catch(function (e) {
      delete pending[id]; render(); fbDone(false);
      toast(e.status === 403 ? 'Action non autorisée' : 'La maison ne répond pas, réessaie', true);
    });
  }

  // ---------- État dérivé ----------
  function isOn(it) { var v = val(it.id); if (v === undefined) return false; return it.on !== undefined && isNaN(+it.on) ? v === String(it.on) : parseFloat(v) > 0; }
  function shutterPos(id) { var v = num(id); if (v == null) return null; if (v === 240) return 'stop'; if (v >= 99) return 'up'; if (v <= 0) return 'down'; return 'part'; }
  function doorOpen(id) { var v = val(id); return v !== undefined && v !== '0'; }
  function alarmArmed() { var v = val(CFG.status.alarm); return v !== undefined && v !== '0'; }
  function ntCurrentRoom() {
    if (!NT || !NT.rooms || !NT.rooms.length) return null;
    return NT.rooms.filter(function (r) { return String(r.id) === String(ntRoom); })[0] || NT.rooms[0];
  }

  function marks(room) {
    var h = '', lights = [], sh = [], doors = [];
    room.items.forEach(function (it) {
      if (it.type === 'light' || it.type === 'switch') lights.push(it);
      if (it.type === 'shutter') sh.push(it);
      if (it.type === 'door') doors.push(it);
    });
    if (lights.length) {
      var on = lights.filter(isOn).length;
      h += on ? '<span class="mark l">' + icon('bulb') + on + ' allumé' + (on > 1 ? 's' : '') + '</span>' : '<span class="mark">' + icon('bulb') + 'Éteint</span>';
    }
    if (sh.length) {
      var up = sh.filter(function (i) { return shutterPos(i.id) === 'up'; }).length;
      var down = sh.filter(function (i) { return shutterPos(i.id) === 'down'; }).length;
      h += '<span class="mark v">' + icon('blind') + (up === sh.length ? 'Ouverts' : down === sh.length ? 'Fermés' : up + '/' + sh.length + ' ouverts') + '</span>';
    }
    if (doors.length) {
      var open = doors.filter(function (d) { return doorOpen(d.id); }).length;
      h += open ? '<span class="mark bad">' + icon('door') + 'Porte ouverte</span>' : '<span class="mark d">' + icon('door') + 'Fermée</span>';
    }
    var kw = 0, hasMeter = false;
    room.items.forEach(function (it) {
      if (it.type === 'tuya-switch' && tuOn(it.key)) h += '<span class="mark heat">' + icon(it.icon || 'flame') + esc(it.name) + ' allumé</span>';
      if (it.type === 'tuya-meter' && tuDev(it.key)) { hasMeter = true; kw += tuDev(it.key).power || 0; }
    });
    if (hasMeter) h += '<span class="mark' + (kw > 5 ? ' l' : '') + '">' + icon('bolt') + watts(kw) + '</span>';
    var nc = roomCams(room).length;
    if (nc) h += '<span class="mark">' + icon('cam') + nc + ' caméra' + (nc > 1 ? 's' : '') + '</span>';
    return '<span class="marks">' + h + '</span>';
  }

  // ---------- Rendu : lignes des pièces ----------
  function rowHTML(it) {
    var id = it.id;
    if (it.type === 'light' || it.type === 'switch') {
      var on = isOn(it);
      return '<button class="row' + (on ? ' is-on' : '') + (pending[id] ? ' busy' : '') + '" data-light="' + id + '">' +
        '<span class="ic">' + icon(it.icon || 'bulb') + '</span><span><b>' + esc(it.name) + '</b><small>' + (on ? 'Allumé' : 'Éteint') + (it.color ? ' · ' + esc(colorName(it.color)) : '') + '</small></span><span class="sw"></span></button>' +
        (it.color ? '<div class="lcol">' + (CFG.lightColors || []).map(function (c) { var cur = String((STATES[it.color] || {}).value || '') === c[0]; return '<button class="' + (cur ? 'on' : '') + '" style="background:' + c[2] + '" data-lcolor="' + it.color + '|' + c[0] + '|' + id + '" aria-label="' + esc(c[1]) + '"></button>'; }).join('') + '</div>' : '');
    }
    if (it.type === 'shutter') {
      var p = shutterPos(id), n = num(id);
      var lbl = { up: 'Ouvert', down: 'Fermé', stop: 'Arrêté', part: 'Ouvert à ' + fmt(n, 0) + ' %' }[p] || '—';
      return '<div class="row"><span class="ic">' + icon('blind') + '</span><span><b>' + esc(it.name) + '</b><small>' + lbl + '</small></span><span class="tri">' +
        '<button data-shutter="' + id + '" data-v="100" class="' + (p === 'up' ? 'on' : '') + '" aria-label="Ouvrir">' + icon('up') + '</button>' +
        '<button data-shutter="' + id + '" data-v="240" class="' + (p === 'stop' ? 'on' : '') + '" aria-label="Stop">' + icon('stop') + '</button>' +
        '<button data-shutter="' + id + '" data-v="0" class="' + (p === 'down' ? 'on' : '') + '" aria-label="Fermer">' + icon('down') + '</button></span></div>';
    }
    if (it.type === 'door') {
      var o = doorOpen(id);
      return '<div class="row"><span class="ic">' + icon('door') + '</span><span><b>' + esc(it.name) + '</b><small>Contact de porte</small></span><span class="' + (o ? 'bad' : 'ok') + '">' + (o ? 'Ouverte' : 'Fermée') + '</span></div>';
    }
    if (it.type === 'garage') {
      var st = STATES[id] ? STATES[id].text : '';
      return '<div class="row"><span class="ic">' + icon('garage') + '</span><span><b>' + esc(it.name) + '</b><small>' + esc(st || '—') + '</small></span><span class="btns">' +
        '<button class="act" data-slideopen="garage:item-garage">Ouvrir / fermer</button></span></div>' + slideHTML('item-garage');
    }
    if (it.type === 'action') {
      return '<div class="row"><span class="ic">' + icon(it.icon || 'home') + '</span><span><b>' + esc(it.name) + '</b><small>' + (STATES[id] ? esc(STATES[id].text) : '') + '</small></span>' +
        (it.confirm ? '<button class="act" data-slideopen="gate:item-' + id + '">' + esc(it.label || 'OK') + '</button></div>' + slideHTML('item-' + id)
          : '<button class="act" data-action="' + id + '" data-v="' + esc(it.value) + '" data-msg="' + esc(it.name) + ' : envoyé">' + esc(it.label || 'OK') + '</button></div>');
    }
    if (it.type === 'yesno') {
      var yes = num(id) === 1;
      return '<button class="row' + (yes ? ' is-on yes' : '') + (pending[id] ? ' busy' : '') + '" data-yesno="' + id + '"><span class="ic">' + icon(it.icon || (CFG.alarm && CFG.alarm.items.indexOf(it) >= 0 ? 'shield' : 'blind')) + '</span>' +
        '<span><b>' + esc(it.name) + '</b><small>' + esc((yes ? 'Oui' : 'Non') + (it.sub ? ' · ' + it.sub : '') + (since(id) ? ' · ' + since(id) : '')) + '</small></span><span class="sw"></span></button>';
    }
    if (it.type === 'choice') {
      var cv = val(id);
      return '<div class="row choice"><span class="ic">' + icon(it.icon || 'gear') + '</span><span><b>' + esc(it.name) + '</b><small>' + esc((it.sub ? it.sub + ' · ' : '') + since(id)) + '</small></span><span></span>' +
        '<div class="chs">' + it.options.map(function (o) { return '<button class="' + (String(o[0]) === cv ? 'on' : '') + '" data-choice="' + id + ':' + o[0] + '">' + esc(o[1]) + '</button>'; }).join('') + '</div></div>';
    }
    if (it.type === 'motion') {
      var mv = num(id) > 0, ch = STATES[id] && STATES[id].changed ? new Date(STATES[id].changed.replace(' ', 'T')).getTime() : null;
      var old = ch && Date.now() - ch > 14 * 86400000;
      var ago2 = ch ? since(id).replace('depuis ', 'il y a ') : ''; // « à 09h04 · il y a 36 min »
      return '<div class="row motion' + (mv ? ' mv' : '') + (old ? ' old' : '') + '"><span class="ic">' + icon('walk') + '</span><span><b>' + esc(it.name) + '</b><small>' +
        esc(mv ? 'Mouvement détecté ' + since(id) : old ? 'Dernier signal ' + since(id) + ((STATES[id] || {}).batt == null ? ' · pile à vérifier ?' : '') : 'Dernier passage ' + ago2) + battHTML(id) + '</small></span>' +
        '<span class="mvdot">' + (mv ? 'Mouvement' : old ? 'Inactif ?' : 'Calme') + '</span></div>';
    }
    if (it.type === 'state') {
      var stx = STATES[id] ? STATES[id].text : '—', act = num(id) > 0;
      return '<div class="row"><span class="ic">' + icon(it.icon || 'shield') + '</span><span><b>' + esc(it.name) + '</b><small>' + esc(since(id)) + '</small></span><span class="' + (act ? 'bad' : 'ok') + '">' + esc(stx) + '</span></div>';
    }
    if (it.type === 'iaqua-exo') return poolExoHTML(it);
    if (it.type === 'iaqua-hp') return poolHpHTML(it);
    if (it.type === 'tuya-switch') {
      var d = tuDev(it.key), son = tuOn(it.key);
      var sub = !d ? 'Chargement…' : son ? 'Allumé' + (d.power > 5 ? ' · chauffe ' + watts(d.power) : '') : 'Éteint';
      return '<button class="row' + (son ? ' is-on heat' : '') + (tuPend[it.key] ? ' busy' : '') + '"' + (son ? ' data-tuya="' + esc(it.key) + '"' : ' data-slideopen="sauna-on:item-' + esc(it.key) + '"') + '>' +
        '<span class="ic">' + icon(it.icon || 'flame') + '</span><span><b>' + esc(it.name) + '</b><small data-label>' + esc(sub) + '</small></span><span class="sw"></span></button>' + slideHTML('item-' + it.key);
    }
    if (it.type === 'tuya-meter') {
      var m = tuDev(it.key), running = m && m.power > 5;
      var msub = !m ? 'Chargement…' : m.on === false ? 'Coupé par son compteur' : running ? 'En marche' : "À l'arrêt";
      if (m && m.energy != null) msub += ' · index ' + fmt(m.energy, 0) + ' kWh';
      msub += ' · détails';
      return '<button class="row meter' + (running ? ' run' : '') + '" data-energy="' + esc(it.key) + '" data-ename="' + esc(it.label || it.name) + '"><span class="ic">' + icon(it.icon || 'bolt') + '</span><span><b>' + esc(it.name) + '</b><small>' + esc(msub) + '</small></span>' +
        '<span class="val">' + (m ? watts(m.power) : '—') + '</span></button>';
    }
    if (it.type === 'sensor') {
      var x = num(id); if (x != null && it.scale) x = x * it.scale;
      return '<div class="row"><span class="ic">' + icon(it.icon || 'thermo') + '</span><span><b>' + esc(it.name) + '</b><small>' + (STATES[id] && STATES[id].changed ? 'Mesuré ' + esc(STATES[id].changed.slice(5, 16).replace(' ', ' à ').replace(/^(\d\d)-(\d\d)/, '$2/$1')) : '') + '</small></span>' +
        '<span class="val">' + fmt(x, it.decimals) + (x == null ? '' : esc(it.unit || '')) + '</span></div>';
    }
    return '';
  }

  // ---------- Rendu : chauffage (Netatmo) ----------
  var MODE_LABEL = { schedule: 'Planning', home: 'Planning', manual: 'Manuel', max: 'Boost', away: 'Absent', hg: 'Hors-gel', off: 'Arrêt' };
  // Chauffage « Sur présence » : Oui / Non
  // température extérieure en direct (météo de la maison) sur la carte chauffage de l'accueil
  function hcOut() {
    loadMeteo(false);
    var n = METEO && METEO.now; if (!n || n.t == null) return '';
    return '<em class="hc-out">' + wIcon(n.code, n.day, 16) + 'Dehors ' + fmt(n.t, 1) + '°</em>';
  }
  function presenceHTML() {
    var P = (NT && NT.presence) || { on: false };
    var sub = !P.on ? 'Suit le planning' : P.state === 'away' ? (P.hg ? 'Hors-gel (vide depuis 12 h)' : 'Absent') + (P.at ? ' · ' + P.at.slice(11, 16).replace(':', 'h') : '') : P.state === 'home' ? 'Présence · ' + ((NT && NT.schedule) || 'planning') + (P.at ? ' · ' + P.at.slice(11, 16).replace(':', 'h') : '') : 'Absent si personne, Hors-gel après 12 h, même planning au retour';
    if (P.ret && !P.ret.fired) sub += ' · relance ' + retWhen(P.ret.at);
    return '<div class="hc-pres"><span><b>Sur présence</b><small>' + esc(sub) + '</small></span>' +
      '<div class="seg2"><button class="' + (P.on ? 'on' : '') + '" data-presence="1">Oui</button><button class="' + (!P.on ? 'on' : '') + '" data-presence="0">Non</button></div></div>';
  }
  function colorName(cid) { var v = String((STATES[cid] || {}).value || ''), c = (CFG.lightColors || []).filter(function (x) { return x[0] === v; })[0]; return c ? c[1] : 'couleur'; }
  function heroHTML() {
    var h = CFG.heating;
    loadMeteo(false);
    var mn = METEO && METEO.now;
    var row3 = '<div class="row3"><span><b>' + fmt(mn ? mn.t : num(h.outside), 1) + '°</b>Dehors</span><span><b>' + fmt(mn ? mn.hum : num(h.humidity), 0) + ' %</b>Humidité</span>';
    var r = ntCurrentRoom();
    if (!r) {
      var t0 = num(h.roomTemp);
      return '<section class="hero" aria-label="Chauffage"><div class="hero-top"><span>Chauffage</span><span class="badge soon">' + icon('flame') + (ntErr ? 'Netatmo indisponible' : 'Connexion…') + '</span></div>' +
        ring(t0, null, '<small>Intérieur</small>') + row3 + '<span><b>' + fmt(num(h.upstairs), 1) + '°</b>Étage</span></div></section>';
    }
    var sp = ntPend && String(ntPend.room) === String(r.id) ? ntPend.temp : r.setpoint;
    var heatingRooms = NT.rooms.filter(function (x) { return roomHeat(x); }).length;
    var modeTxt = (MODE_LABEL[r.mode] || 'Planning') + (r.mode === 'manual' && r.end ? " jusqu'à " + hhmm(r.end) : '');
    var homeMode = NT.mode || 'schedule';
    return '<section class="hero" aria-label="Chauffage">' +
      '<div class="hero-top"><span>Chauffage · ' + esc(r.name) + '</span>' +
      (roomHeat(r) ? '<span class="badge heat">' + icon('flame') + 'Chauffe</span>' : '<span class="badge soon">' + icon('flame') + 'Au repos</span>') + '</div>' +
      schedHTML() +
      '<div class="dial"><button class="step" data-nt-step="-0.5" aria-label="Baisser la consigne">−</button>' +
      ring(r.temp, sp, '<em id="ntsp">Consigne ' + fmt(sp, 1) + '°</em><small>' + esc(modeTxt) + '</small>') +
      '<button class="step" data-nt-step="0.5" aria-label="Monter la consigne">+</button></div>' +

      '<div class="modes">' +
      '<button class="' + (homeMode === 'schedule' ? 'on' : '') + '" data-nt-mode="schedule">Planning</button>' +
      '<button class="' + (homeMode === 'away' ? 'on' : '') + '" data-nt-mode="away"><span>Absent</span></button>' +
      '<button class="' + (homeMode === 'hg' ? 'on' : '') + '" data-nt-mode="hg"><span>Hors-gel</span></button></div>' +
      modeTempsHTML() + retHTML(homeMode) +
      row3 + '<span><b>' + heatingRooms + '</b>' + (heatingRooms > 1 ? 'Pièces chauffent' : 'Pièce chauffe') + '</span></div>' +
      '</section>';
  }
  // ---------- Relance programmée du chauffage (maison en Absent / Hors-gel) ----------
  // RET : réglage en cours { d: jour (minuit, ms), m: minutes depuis minuit, sched: id du planning }
  var RET = null, retBusy = false;
  var JOURS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'], JOURSL = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
  function day0(t) { var d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function hmTxt(m) { return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0'); }
  function retWhen(at, long) {
    var d = new Date(at), diff = Math.round((day0(at) - day0(Date.now())) / 86400000);
    var j = diff === 0 ? 'aujourd’hui' : diff === 1 ? 'demain' : (long ? JOURSL : JOURS)[d.getDay()] + ' ' + d.getDate() + (long ? ' ' + d.toLocaleDateString('fr-FR', { month: 'short' }) : '');
    return j + ' à ' + hmTxt(d.getHours() * 60 + d.getMinutes());
  }
  function retLeft(at) { var m = Math.max(0, Math.round((at - Date.now()) / 60000)), j = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60); return 'dans ' + (j ? j + ' j ' : '') + (j || h ? h + ' h ' : '') + (m % 60) + ' min'; }
  // RET.mode : 'arr' = « J'arrive à » (la maison calcule l'heure de relance) ; 'at' = « Relancer à » (heure fixe)
  // RET.m : minutes depuis minuit (arrivée en mode 'arr', relance en mode 'at') ; RET.a : arrivée, minutes après la relance (mode 'at')
  function retNew(R) {
    if (R) {
      var arr = R.mode === 'arr' && R.arr, d = new Date(arr || R.at);
      return { mode: arr ? 'arr' : 'at', d: day0(arr || R.at), m: d.getHours() * 60 + d.getMinutes(), sched: R.sched || (NT && NT.scheduleId), a: R.arr && !arr ? Math.max(0, Math.round((R.arr - R.at) / 60000)) : 60 };
    }
    var late = new Date().getHours() >= 15;
    return { mode: 'arr', d: day0(Date.now() + (late ? 86400000 : 0)), m: 17 * 60 + 30, sched: NT && NT.scheduleId, a: 60 };
  }
  function retAt() { var d = new Date(RET.d); d.setHours(Math.floor(RET.m / 60), RET.m % 60, 0, 0); return d.getTime(); }
  function retHm(t) { var d = new Date(t); return hmTxt(d.getHours() * 60 + d.getMinutes()); }
  function retHTML(homeMode) {
    var P = (NT && NT.presence) || {}, R = P.ret;
    if (R && R.fired) return '<div class="retcard fired"><b>' + icon('flame') + 'Chauffage relancé à ' + retHm(R.fired) + (R.arr ? ' pour ton arrivée à ' + retHm(R.arr) : '') + '</b>' +
      (P.on ? '<small>Si personne n’est rentré vers ' + retWhen(Math.max(R.fired, R.arr || 0) + 3 * 3600000) + ', la maison repasse en Absent.</small>' : '') + '</div>';
    if (homeMode !== 'away' && homeMode !== 'hg') { RET = null; return ''; }
    if (R && !RET) {
      var pn = R.name || ((NT.schedules || []).filter(function (x) { return String(x.id) === String(R.sched); })[0] || {}).name || NT.schedule, keepTxt = '. Jusque-là, la maison reste en ' + (homeMode === 'hg' ? 'Hors-gel' : 'Absent') + '.';
      if (R.mode === 'arr') return '<div class="retcard prog"><div class="rc-hd"><span><b>Arrivée ' + esc(retWhen(R.arr, true)) + '</b><small class="mono">relance vers ' + retHm(R.at) + ' · ' + esc(retLeft(R.at)) + '</small></span><span class="pill2 heatp">Auto</span></div>' +
        '<small>La maison relance le chauffage pour que la pièce soit à ' + fmt(R.target, 1) + '° à ' + retHm(R.arr) + '. Heure recalculée toutes les 2 min' + (R.tNow != null ? ' (pièce ' + fmt(R.tNow, 1) + '°' + (R.outNow != null ? ', dehors ' + fmt(R.outNow, 1) + '°' : '') + ', ' + fmt(R.rate, 1) + '° par heure de chauffe)' : '') + '.</small>' +
        '<small>Planning « ' + esc(pn || '—') + ' » remis à ce moment' + keepTxt + '</small>' +
        '<div class="rc-b"><button class="act" data-ret-edit>Modifier</button><button class="act" data-ret-cancel>Annuler</button></div></div>';
      return '<div class="retcard prog"><div class="rc-hd"><span><b>Relance ' + esc(retWhen(R.at, true)) + '</b><small class="mono">' + esc(retLeft(R.at)) + '</small></span><span class="pill2 heatp">Prévu</span></div>' +
        (R.arr ? retEstHTML(R.at, R.arr, R.sched) : '') +
        '<small>Planning « ' + esc(pn || '—') + ' » remis à ' + esc(retHm(R.at)) + keepTxt + '</small>' +
        '<div class="rc-b"><button class="act" data-ret-edit>Modifier</button><button class="act" data-ret-cancel>Annuler</button></div></div>';
    }
    if (!RET) return '<button class="retopen" data-ret-edit>' + icon('flame') + '<span><b>Prévoir mon retour</b><small>Dis à quelle heure tu arrives : la maison sera chaude</small></span><span class="val">›</span></button>';
    var t0 = day0(Date.now()), days = [0, 1, 2].map(function (k) {
      var dt = t0 + k * 86400000, d = new Date(dt + 43200000);
      return '<button class="' + (RET.d === day0(dt + 43200000) ? 'on' : '') + '" data-ret-day="' + k + '">' + (k === 0 ? 'Auj.' : k === 1 ? 'Demain' : JOURS[d.getDay()].replace('.', '').replace(/^./, function (c) { return c.toUpperCase(); }) + '.') + '<small>' + (k === 2 ? d.getDate() + ' ' + d.toLocaleDateString('fr-FR', { month: 'short' }) : JOURS[d.getDay()] + ' ' + d.getDate()) + '</small></button>';
    }).join('');
    var other = RET.d > t0 + 2.5 * 86400000, od = new Date(RET.d + 43200000);
    days += '<label class="' + (other ? 'on' : '') + '">' + (other ? JOURS[od.getDay()] + ' ' + od.getDate() : 'Autre…') + '<small>' + (other ? od.toLocaleDateString('fr-FR', { month: 'short' }) : 'calendrier') + '</small><input type="date" id="ret-date" min="' + new Date(t0 + 43200000).toISOString().slice(0, 10) + '"></label>';
    var plans = (NT.schedules || []).map(function (x) { return '<option value="' + esc(x.id) + '"' + (String(x.id) === String(RET.sched) ? ' selected' : '') + '>' + esc(x.name) + '</option>'; }).join('');
    var at = retAt(), arrM = RET.mode === 'arr', past = at < Date.now() + 60000;
    var h = '<div class="retcard edit"><div class="rc-hd"><span><b>' + icon('flame') + 'Prévoir mon retour</b><small>' + (arrM ? 'La maison calcule seule quand relancer le chauffage, d’après la pièce et la température dehors.' : 'Le planning revient au jour et à l’heure choisis.') + '</small></span><button class="rc-x" data-ret-close aria-label="Fermer">×</button></div>' +
      '<div class="rc-mode"><button class="' + (arrM ? 'on' : '') + '" data-ret-mode="arr">J’arrive à</button><button class="' + (!arrM ? 'on' : '') + '" data-ret-mode="at">Relancer à</button></div>' +
      '<div class="rc-lbl">Jour</div><div class="rc-days">' + days + '</div>' +
      '<div class="rc-lbl">' + (arrM ? 'J’arrive à' : 'Relancer le chauffage à') + '</div><div class="rc-time"><button data-ret-step="-15" aria-label="15 min plus tôt">−</button><b>' + hmTxt(RET.m) + '</b><button data-ret-step="15" aria-label="15 min plus tard">+</button></div>';
    if (arrM) h += retAutoHTML(at, RET.sched);
    else h += '<div class="rc-lbl">J’arrive à</div><div class="rc-time sm"><button data-ret-arr="-15" aria-label="15 min plus tôt">−</button><b>' + hmTxt((RET.m + RET.a) % 1440) + '</b><button data-ret-arr="15" aria-label="15 min plus tard">+</button></div>' + retEstHTML(at, at + RET.a * 60000, RET.sched);
    return h + '<div class="rc-lbl">Planning remis</div><select id="ret-plan" class="rc-sel">' + plans + '</select>' +
      (past ? '<p class="rc-warn">Cette heure est déjà passée : choisis plus tard, ou relance tout de suite.</p>' : '') +
      '<button class="act primary rc-go' + (retBusy ? ' busy' : '') + '" data-ret-save' + (past ? ' disabled' : '') + '>' + (arrM ? 'Prévoir mon arrivée · ' : 'Programmer · ') + esc(retWhen(at, true)) + '</button>' +
      '<button class="act rc-now' + (retBusy ? ' busy' : '') + '" data-ret-now>' + icon('flame') + 'Je rentre : relancer tout de suite</button></div>';
  }
  // retour imminent : le planning revient tout de suite (relance dans les 30 s par la minuterie du serveur)
  function retNow() {
    if (retBusy) return;
    var body = { action: 'nt.return', sched: RET.sched, at: Date.now() + 15000, arr: Date.now() + 15 * 60000 };
    retBusy = true; render();
    api(body).then(function (j) {
      NT = j; RET = null; retBusy = false;
      try { localStorage.setItem('maison-ret', JSON.stringify(Object.assign({}, body, { action: undefined, setAt: Date.now() }))); localStorage.removeItem('maison-retx'); } catch (e) {}
      render(); toast('Chauffage relancé : le planning revient maintenant');
    }).catch(function () { retBusy = false; render(); toast('Pas enregistré, réessaie', true); });
  }
  // ---------- Vitesse de chauffe de la pièce, selon la température dehors ----------
  // 7 derniers jours (une mesure par demi-heure, gardés sur l'iPhone) + température dehors aux mêmes heures.
  // Montée : chaudière en route et pièce à plus de 0,4° sous sa consigne. Refroidissement : pas de chauffe, pièce au-dessus de sa consigne.
  // Vitesse = a + b × température dehors (droite ajustée sur les montées ; plus il fait froid dehors, plus la montée est lente).
  var retHlAsk = {};
  function heatRates(room) {
    var c = hlCache(room), rows = c ? c.rows : null;
    if ((!c || Date.now() - c.at > 6 * 3600000) && !retHlAsk[room]) { retHlAsk[room] = 1; hlRefresh(room).then(function () { if (TAB === 'climate' && !busy()) render(); }); }
    if (!rows || rows.length < 10) return null;
    var outs = outsGet(rows[0][0], rows[rows.length - 1][0], function () { if (TAB === 'climate' && !busy()) render(); });
    var outAt = function (t) { var best = null, bd = 5400; outs.forEach(function (p) { var dd = Math.abs(p[0] - t); if (dd < bd) { bd = dd; best = p[1]; } }); return best; };
    var up = 0, upT = 0, dn = 0, dnT = 0, S = [];
    for (var i = 1; i < rows.length; i++) {
      var a = rows[i - 1], b = rows[i], dt = b[0] - a[0];
      if (dt <= 0 || dt > 2400 || a[1] == null || b[1] == null || a[2] == null) continue;
      if (a[3] >= 50 && a[1] < a[2] - 0.4) { up += b[1] - a[1]; upT += dt; var o = outAt(a[0] + dt / 2); if (o != null) S.push([o, (b[1] - a[1]) / dt * 3600, dt]); }
      else if (!a[3] && a[1] > a[2] + 0.3) { dn += a[1] - b[1]; dnT += dt; }
    }
    if (upT < 5400) return null;
    var mean = Math.max(0.2, up / upT * 3600), r = { up: mean, a: mean, b: 0, down: dnT >= 7200 ? Math.max(0, dn / dnT * 3600) : null, hours: Math.round(upT / 3600 * 10) / 10, n: S.length };
    if (S.length >= 6) {
      var W = 0, mx = 0, my = 0, lo = 99, hi = -99; S.forEach(function (x) { W += x[2]; mx += x[0] * x[2]; my += x[1] * x[2]; lo = Math.min(lo, x[0]); hi = Math.max(hi, x[0]); });
      mx /= W; my /= W;
      if (hi - lo >= 3) {
        var sxy = 0, sxx = 0; S.forEach(function (x) { sxy += (x[0] - mx) * (x[1] - my) * x[2]; sxx += (x[0] - mx) * (x[0] - mx) * x[2]; });
        var bb = sxx ? Math.max(0, Math.min(0.12, sxy / sxx)) : 0; r.b = bb; r.a = my - bb * mx; r.lo = lo; r.hi = hi;
      }
    }
    return r;
  }
  function rateAt(k, out) { return Math.max(0.3, out == null ? k.up : k.a + k.b * out); }
  function outNow() { return METEO && METEO.now && METEO.now.t != null ? METEO.now.t : null; }
  // consigne de la pièce dans un planning à un instant donné (plages de la semaine, minutes depuis lundi 0h)
  function planSpAt(schedId, roomId, t) {
    var sp = PLANS && PLANS.schedules.filter(function (x) { return String(x.id) === String(schedId); })[0];
    if (!sp || !sp.timetable || !sp.timetable.length) return null;
    var d = new Date(t), o = ((d.getDay() + 6) % 7) * 1440 + d.getHours() * 60 + d.getMinutes();
    var tt = sp.timetable.slice().sort(function (a, b) { return a.o - b.o; }), cur = tt[tt.length - 1];
    tt.forEach(function (x) { if (x.o <= o) cur = x; });
    var z = sp.zones.filter(function (z0) { return String(z0.id) === String(cur.z); })[0], rr = z && (z.rooms || []).filter(function (x) { return String(x.id) === String(roomId); })[0];
    return rr && rr.t != null ? rr.t : null;
  }
  // température de la pièce à un moment futur, sans chauffage (elle refroidit jusqu'à la température Absent / Hors-gel)
  function retStartTemp(rm, k, t) {
    var cp = curPlan(), floor = NT.mode === 'hg' ? (cp ? cp.hg : 12) : (cp ? cp.away : 16), h0 = Math.max(0, (t - Date.now()) / 3600000);
    return Math.max(Math.min(rm.temp, floor), rm.temp - (k.down || 0.3) * h0);
  }
  function retEstimate(relance, arrive, sched) {
    var rm = ntCurrentRoom(); if (!rm || rm.temp == null) return null;
    var k = heatRates(rm.id); if (!k) return { room: rm, wait: true };
    var start = retStartTemp(rm, k, relance), rate = rateAt(k, outNow());
    var target = planSpAt(sched, rm.id, arrive); if (target == null) target = 21;
    var hh = Math.max(0, (arrive - relance) / 3600000), est = Math.min(Math.max(start, target), start + rate * hh);
    var need = target > start ? (target - start) / rate : 0;
    return { room: rm, start: start, target: target, est: est, rate: rate, need: need, hours: k.hours };
  }
  // mode « J'arrive à » : heure de relance calculée (même calcul que la maison : 10 % et 10 min de marge)
  function retAuto(arrive, sched) {
    var rm = ntCurrentRoom(); if (!rm || rm.temp == null) return null;
    var k = heatRates(rm.id); if (!k) return { room: rm, wait: true };
    var out = outNow(), rate = rateAt(k, out), target = planSpAt(sched, rm.id, arrive); if (target == null) target = 21;
    var rel = arrive, start = rm.temp;
    for (var i = 0; i < 3; i++) { start = retStartTemp(rm, k, rel); rel = arrive - (Math.max(0, target - start) / rate * 1.1 + 0.17) * 3600000; }
    rel = Math.max(rel, arrive - 6 * 3600000);
    return { room: rm, k: k, out: out, rate: rate, target: target, start: start, rel: rel, need: (arrive - rel) / 60000 };
  }
  function retAutoHTML(arrive, sched) {
    var A = retAuto(arrive, sched); if (!A) return '';
    if (A.wait) return '<div class="rc-est"><small>Calcul de la vitesse de chauffe du ' + esc(A.room.name) + '…</small></div>';
    var now = A.rel <= Date.now(), m = Math.round(A.need), dur = Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0');
    var dep = A.k.b > 0.005 ? ' Par 0° dehors : ' + fmt(Math.max(0.3, A.k.a), 1) + '°/h ; par 10° : ' + fmt(Math.max(0.3, A.k.a + A.k.b * 10), 1) + '°/h.' : '';
    return '<div class="rc-est ok"><div class="rc-e1"><span>Relance calculée</span><b>' + (now ? 'tout de suite' : '≈ ' + retHm(A.rel)) + '</b></div>' +
      '<small>Pour avoir ' + fmt(A.target, 1) + '° dans le ' + esc(A.room.name) + ' à ' + retHm(arrive) + ' : environ ' + dur + ' de chauffe, en partant de ' + fmt(A.start, 1) + '°' + (A.out != null ? ' avec ' + fmt(A.out, 1) + '° dehors' : '') + ' (' + fmt(A.rate, 1) + '° par heure).</small>' +
      '<small>Mesuré sur ' + fmt(A.k.hours, 1) + ' h de chauffe ces 7 derniers jours.' + dep + ' La maison recalcule l’heure toutes les 2 min, avec la température réelle de la pièce et dehors.</small></div>';
  }
  function retEstHTML(relance, arrive, sched) {
    var E = retEstimate(relance, arrive, sched); if (!E) return '';
    if (E.wait) return '<div class="rc-est"><small>Calcul de la vitesse de chauffe du ' + esc(E.room.name) + '…</small></div>';
    var ok = E.est >= E.target - 0.2, adv2 = new Date(arrive - Math.ceil(E.need * 4) / 4 * 3600000);
    return '<div class="rc-est' + (ok ? ' ok' : '') + '"><div class="rc-e1"><span>À ton arrivée, ' + esc(retHm(arrive)) + '</span><b>≈ ' + fmt(E.est, 1) + '°</b></div>' +
      '<small>' + esc(E.room.name) + ' : ' + fmt(E.start, 1) + '° au départ du chauffage, consigne ' + fmt(E.target, 1) + '°. Ta maison gagne environ ' + fmt(E.rate, 1) + '° par heure de chauffe (mesuré sur tes 7 derniers jours).</small>' +
      (ok ? '' : '<small class="rc-adv">Pour avoir ' + fmt(E.target, 1) + '° en arrivant, relance vers <b>' + hmTxt(adv2.getHours() * 60 + Math.floor(adv2.getMinutes() / 15) * 15) + '</b>, ou choisis « J’arrive à ».</small>') + '</div>';
  }
  function retSave() {
    var at = retAt(), arrM = RET.mode === 'arr'; if (at < Date.now() + 60000 || retBusy) return;
    var body = { action: 'nt.return', sched: RET.sched };
    if (arrM) {
      var A = retAuto(at, RET.sched); if (!A || A.wait) return toast('Calcul de la vitesse de chauffe en cours, réessaie dans quelques secondes', true);
      body.mode = 'arr'; body.arr = at; body.at = Math.max(Date.now() + 30000, Math.round(A.rel)); body.room = A.room.id; body.target = A.target; body.a = Math.round(A.k.a * 1000) / 1000; body.b = Math.round(A.k.b * 1000) / 1000; body.out0 = A.out != null ? A.out : 5;
    } else { body.at = at; body.arr = at + RET.a * 60000; }
    retBusy = true; render();
    api(body).then(function (j) {
      NT = j; RET = null; retBusy = false;
      try { localStorage.setItem('maison-ret', JSON.stringify(Object.assign({}, body, { action: undefined, setAt: Date.now() }))); localStorage.removeItem('maison-retx'); } catch (e) {}
      render(); toast(arrM ? 'Arrivée prévue ' + retWhen(body.arr) : 'Relance programmée ' + retWhen(at));
    }).catch(function () { retBusy = false; render(); toast('Pas enregistré, réessaie', true); });
  }
  // Planning Netatmo en cours (« Défaut · jusqu'à 18:00 ») et choix du planning
  var schedOpen = false;
  // Températures des modes Absent et Hors-gel (réglées dans le planning actif, chez Netatmo) : modifiables depuis Climat
  var MT = null; // { away, hg } en cours de réglage
  function curPlan() { return PLANS && NT ? PLANS.schedules.filter(function (x) { return String(x.id) === String(NT.scheduleId); })[0] : null; }
  function modeTempsHTML() {
    var sp = curPlan(); if (!sp) { if (!plansBusy && NT && NT.scheduleId) loadPlans(false).then(function () { if (TAB === 'climate' && !busy()) render(); }); return ''; }
    if (!MT) return '<button class="mtemps" data-mtemp>Absent <b>' + fmt(sp.away, 1) + '°</b> · Hors-gel <b>' + fmt(sp.hg, 1) + '°</b>' + icon('pen') + '</button>';
    var st = function (k, lab, v) { return '<div class="zr"><span>' + lab + '</span><div class="stp"><button data-mt="' + k + ':-0.5" aria-label="Moins">−</button><b>' + fmt(v, 1) + '°</b><button data-mt="' + k + ':0.5" aria-label="Plus">+</button></div></div>'; };
    return '<div class="mtedit">' + st('away', 'Absent', MT.away) + st('hg', 'Hors-gel', MT.hg) +
      '<div class="pc-btns"><button class="act" data-mtcancel>Annuler</button><button class="act primary" data-mtsave>Enregistrer</button></div>' +
      '<p class="note-q">Températures utilisées par toutes les pièces quand la maison passe en mode Absent ou Hors-gel (planning « ' + esc(sp.name) + ' »).</p></div>';
  }
  function modeTempsSave() {
    var sp = curPlan(); if (!sp || !MT) return;
    var body = { action: 'nt.syncschedule', id: sp.id, schedule: { name: sp.name, hg: MT.hg, away: MT.away, zones: sp.zones, timetable: sp.timetable } };
    toast('Enregistrement chez Netatmo…');
    syncPlan(body).then(function () { sp.hg = MT.hg; sp.away = MT.away; MT = null; toast('Absent ' + fmt(sp.away, 1) + '° · Hors-gel ' + fmt(sp.hg, 1) + '°'); render(); loadPlans(true); })
      .catch(function () { toast('Netatmo ne répond pas, réessaie', true); });
  }
  function schedHTML() {
    if (!NT || !NT.schedule) return '';
    var s = NT.slot || {}, when = '';
    if (NT.mode === 'away') when = 'Mode Absent';
    else if (NT.mode === 'hg') when = 'Mode Hors-gel';
    else if (s.until) {
      var dayTxt = s.untilDay === 'today' || s.untilDay === 'week' ? '' : s.untilDay === 'tomorrow' ? 'demain ' : s.untilDay + ' ';
      when = (s.zone ? s.zone + ' · ' : '') + "jusqu'à " + dayTxt + s.until;
    }
    else if (s.zone) when = s.zone;
    // une seule carte : toucher le nom change de planning ; le crayon ouvre l'éditeur du planning en cours
    var h = '<div class="mv1"><button class="sched' + (schedOpen ? ' open' : '') + '" data-sched-toggle aria-expanded="' + schedOpen + '"><span class="sched-ic">' + icon('cal') + '</span><span class="sched-t"><b>' + esc(NT.schedule) + '</b><small>' + esc(when) + '</small></span><span class="sched-ch" aria-label="Changer de planning">' + icon('down') + '</span></button>' +
      '<button class="mv1-ed" data-plan-cur aria-label="Modifier le planning ' + esc(NT.schedule) + '">' + icon('pen') + '</button></div>';
    // Confort+ temporaire : toutes les pièces en « Confort+ », retour automatique au planning à la fin
    var bo = boostNow();
    h += bo ? '<div class="boostrow on"><span>' + icon('flame') + '<b>Confort+</b> jusqu’à ' + esc(new Date(bo.until * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })) + '</span><button class="act" data-boost-cancel>Revenir au planning</button></div>'
      : '<div class="boostrow">' + [1, 2, 3].map(function (x) { return '<button class="act' + (x === 2 ? ' main' : '') + '" data-boost="' + x + '">' + icon('flame') + 'Confort+ ' + x + ' h</button>'; }).join('') + '</div>';
    if (schedOpen) h += schedListHTML();
    return h;
  }
  function schedListHTML() {
    return '<div class="schedlist">' + (NT.schedules || []).map(function (x) {
      return '<button class="' + (String(x.id) === String(NT.scheduleId) ? 'on' : '') + '" data-sched="' + esc(x.id) + '">' + esc(x.name) + '</button>';
    }).join('') + '<button class="manage" data-plans>' + icon('gear') + 'Tous les plannings (créer, copier, supprimer)</button></div>';
  }
  function ring(temp, setpoint, sub) {
    var pct = setpoint != null ? (setpoint - 7) / 23 : temp == null ? 0 : (temp - 10) / 20;
    var arc = (Math.max(0, Math.min(1, pct)) * 377).toFixed(1);
    return '<div class="ring"><svg viewBox="0 0 190 190" aria-hidden="true">' +
      '<circle cx="95" cy="95" r="80" fill="none" stroke="#262B32" stroke-width="11" stroke-linecap="round" stroke-dasharray="377 503"/>' +
      '<circle id="ntarc" cx="95" cy="95" r="80" fill="none" stroke="#FF8A5B" stroke-width="11" stroke-linecap="round" stroke-dasharray="' + arc + ' 503"/></svg>' +
      '<div class="v"><b>' + fmt(temp, 1) + '°</b>' + sub + '</div></div>';
  }

  // ---------- Glisser pour confirmer ----------
  // SLIDE = { key, where } : curseur affiché sous une tuile ou une ligne. Clés : gate, garage-1, garage-2, alarm-on, alarm-off, sauna-on
  var SLIDE = null, slideT = null, qBusy = {};
  var SLIDE_LABEL = {
    gate: 'Glisser pour actionner le portail', garage: 'Glisser pour la porte de garage', 'garage-1': 'Glisser pour ouvrir le garage', 'garage-2': 'Glisser pour fermer le garage',
    'alarm-on': "Glisser pour activer l'alarme", 'alarm-off': "Glisser pour désactiver l'alarme", 'sauna-on': 'Glisser pour allumer le sauna'
  };
  function openSlide(key, where) {
    SLIDE = SLIDE && SLIDE.key === key && SLIDE.where === where ? null : { key: key, where: where };
    clearTimeout(slideT); if (SLIDE) slideT = setTimeout(function () { SLIDE = null; if (!busy()) render(); }, 15000);
    render();
  }
  function slideHTML(where) {
    if (!SLIDE || SLIDE.where !== where) return '';
    var k = SLIDE.key, garage = false; // plus de choix Ouvrir / Fermer : une seule commande pour la porte de garage
    return '<div class="slidebox">' +
      (garage ? '<div class="seg2"><button class="' + (k === 'garage-1' ? 'on' : '') + '" data-slidekey="garage-1">Ouvrir</button><button class="' + (k === 'garage-2' ? 'on' : '') + '" data-slidekey="garage-2">Fermer</button></div>' : '') +
      '<div class="slide" data-slide="' + k + '"><span class="fill"></span><span class="knob">' + icon('chev') + '</span><span class="sl-t">' + esc(SLIDE_LABEL[k]) + '</span></div>' +
      '<button class="sl-x" data-slidex>Annuler</button></div>';
  }
  function doSlide(key) {
    SLIDE = null; clearTimeout(slideT);
    if (key === 'gate') send(CFG.dock.gate, 100, { optimistic: false, msg: 'Portail : commande envoyée' });
    else if (key === 'garage') { send(CFG.dock.garage, 1, { optimistic: false, msg: 'Porte de garage : commande envoyée' }); GAR = { state: 'unknown', date: '', src: 'commande', log: [], cam: GAR && GAR.cam }; setTimeout(function () { if (LOGS.doors) LOGS.doors.at = 0; loadLogs('doors', true); }, 3000); setTimeout(function () { if (LOGS.doors) LOGS.doors.at = 0; loadLogs('doors', true); }, 50000); }
    else if (key === 'garage-1' || key === 'garage-2') { send(CFG.dock.garage, key === 'garage-1' ? 1 : 2, { optimistic: false, msg: key === 'garage-1' ? 'Garage : ouverture envoyée' : 'Garage : fermeture envoyée' }); GAR = { state: 'unknown', date: '', src: 'commande', log: [] }; setTimeout(function () { if (LOGS.doors) LOGS.doors.at = 0; loadLogs('doors', true); }, 3000); }
    else if (key === 'alarm-on' || key === 'alarm-off') send(CFG.status.alarm, key === 'alarm-on' ? 12 : 0, { msg: key === 'alarm-on' ? 'Alarme activée' : 'Alarme désactivée' });
    else if (key === 'sauna-on') saunaSet(true);
    setTimeout(render, 600);
  }
  function saunaSet(want) {
    tuPend.sauna = { on: want, until: Date.now() + 10000 }; render();
    return api({ action: 'tu.switch', key: 'sauna', on: want }).then(function () {
      toast(want ? 'Sauna allumé' : 'Sauna éteint'); setTimeout(function () { refreshTuya(true); }, 2500); setTimeout(function () { refreshTuya(true); }, 8000);
    }).catch(function () { delete tuPend.sauna; render(); toast('Le sauna ne répond pas, réessaie', true); });
  }

  // ---------- Graphiques (historique réel) ----------
  var HISTN = {}, HISTE = {}, ENGT = null, engtAt = 0;
  // courbes déjà vues : reprises du cache (leur date d'origine est gardée, donc elles se mettent à jour si elles ont vieilli)
  (function () {
    var c;
    if ((c = pcGet('histn', 48 * 3600e3))) HISTN = c.v || {};
    if ((c = pcGet('histe', 7 * 86400e3))) HISTE = c.v || {};
    if ((c = pcGet('engt', 12 * 3600e3))) { ENGT = c.v; engtAt = c.at; }
    if ((c = pcGet('iq', 12 * 3600e3))) IQ = c.v;
  })();
  function histSave() {
    var strip = function (m) { var o = {}; Object.keys(m).forEach(function (k) { if (m[k] && m[k].points) o[k] = { at: m[k].at, points: m[k].points }; }); return o; };
    pcSet('histn', strip(HISTN)); pcSet('histe', strip(HISTE));
  }
  function loadRoomHist(room) {
    var c = HISTN[room]; if (c && (c.loading || Date.now() - c.at < 600000)) return;
    HISTN[room] = { loading: true, at: Date.now(), points: c ? c.points : null };
    api({ action: 'nt.roomhist', room: room, hours: 24 }).then(function (j) { HISTN[room] = { at: Date.now(), points: j.points }; histSave(); if (!busy()) render(); })
      .catch(function () { HISTN[room] = { at: Date.now() - 540000, points: c ? c.points : null }; });
  }
  function loadHistE(id, hours) {
    var key = id + '|' + hours, c = HISTE[key]; if (c && (c.loading || Date.now() - c.at < 600000)) return;
    HISTE[key] = { loading: true, at: Date.now(), points: c ? c.points : null };
    api({ action: 'hist', id: id, hours: hours }).then(function (j) { HISTE[key] = { at: Date.now(), points: j.points }; histSave(); if (!busy()) render(); })
      .catch(function () { HISTE[key] = { at: Date.now() - 540000, points: c ? c.points : null }; });
  }
  function loadEnergyToday() {
    if (Date.now() - engtAt < 300000) return; engtAt = Date.now();
    // une seule demande pour les trois compteurs (repli sur trois demandes si le serveur ne la connaît pas encore)
    api({ action: 'tu.energyall' }).then(function (j) { return j.all; }).catch(function () {
      var keys = ['elec', 'pac', 'sauna'], out = {};
      return Promise.all(keys.map(function (k) { return api({ action: 'tu.energy', key: k }).then(function (j) { out[k] = j; }).catch(function () {}); })).then(function () { return out; });
    }).then(function (out) { if (!out) return; ENGT = out; pcSet('engt', out); if (!busy()) render(); });
  }
  function energyToday() {
    // Somme des 3 appareils, heure par heure, pour aujourd'hui
    if (!ENGT) return null;
    var today = ymd(new Date()).replace(/-/g, ''), hours = [], total = 0, any = false;
    for (var i = 0; i < 24; i++) hours.push(null);
    Object.keys(ENGT).forEach(function (k) {
      (ENGT[k].hours || []).forEach(function (x) { if (x.k.slice(0, 8) === today) { var h = +x.k.slice(8, 10); hours[h] = (hours[h] || 0) + x.kwh; any = true; } });
      (ENGT[k].days || []).forEach(function (x) { if (x.k === today) total += x.kwh; });
    });
    var sumH = hours.reduce(function (s, v) { return s + (v || 0); }, 0);
    return { hours: hours, total: Math.max(total, sumH) };
  }
  // Courbe de l'accueil et du Climat : on ajoute la température en direct au bout de l'historique (qui a 30 à 60 min de retard)
  function spHist(hp, r) {
    var c = r && GRC[String(r.id) + '|1d'], rows = c && c.data && c.data.rows;
    if (!rows || !rows.length || !hp || !hp.points || !hp.points.length) return null;
    var ms = hp.points[0][0] > 1e11;
    return rows.filter(function (x) { return x[2] != null; }).map(function (x) { return [ms ? x[0] * 1000 : x[0], x[2]]; });
  }
  // Mesures de la pièce pour la courbe de l'accueil : la source la plus récente entre l'historique de l'accueil
  // et celui déjà chargé pour l'écran détaillé (préchargé en arrière-plan) : la courbe s'affiche tout de suite.
  function freshHist(id) {
    var a = HISTN[id], c = GRC && GRC[String(id) + '|1d'], rows = c && c.data && c.data.rows;
    var b = rows && rows.length ? { points: rows.filter(function (x) { return x[1] != null; }).map(function (x) { return [x[0], x[1]]; }) } : null;
    var last = function (o) { return o && o.points && o.points.length ? o.points[o.points.length - 1][0] : 0; };
    return last(b) > last(a) ? b : a;
  }
  function lastHours(pts, h) {
    if (!pts || !pts.length) return pts;
    var ms = pts[pts.length - 1][0] > 1e11, lim = (ms ? Date.now() : Date.now() / 1000) - h * (ms ? 3600000 : 3600);
    var keep = pts.filter(function (p) { return p[0] >= lim; });
    var real = pts.length > 1 ? pts[pts.length - 2][0] : 0, nowx = ms ? Date.now() : Date.now() / 1000; // avant-dernier point = dernière vraie mesure
    if (nowx - real > (ms ? 3 * 3600000 : 3 * 3600)) return null;
    // historique gardé sur l'iPhone trop ancien (appli rouverte le matin) : pas de fausse ligne droite, on attend le vrai
    return keep.length >= 3 ? keep : null;
  }
  function livePts(hp, r) {
    var pts = hp && hp.points ? hp.points.slice() : null;
    // relevés en direct du serveur (toutes les 4 min, 3 dernières heures) : la courbe se complète sans attendre l'historique
    var lv = r && NT && NT.live && NT.live[r.id];
    if (lv && lv.length) {
      if (!pts || !pts.length) pts = lv.length >= 3 ? lv.slice() : pts;
      else { var t1 = pts[pts.length - 1][0], sc = t1 > 1e11 ? 1000 : 1; lv.forEach(function (q) { if (q[0] * sc > t1 + 60 * sc) pts.push([q[0] * sc, q[1]]); }); }
    }
    if (!pts || !pts.length || !r || r.temp == null) return pts;
    var last = pts[pts.length - 1], ms = last[0] > 1e11, now = ms ? Date.now() : Date.now() / 1000;
    if (now - last[0] > (ms ? 60000 : 60)) pts.push([now, r.temp]); else pts[pts.length - 1] = [last[0], r.temp];
    return pts;
  }
  function spark(points, o) {
    // points : [[x, y], ...] (x croissant). o : { w, h, ref, color, labels, area }
    o = o || {}; var W = o.w || 300, H = o.h || 70, pad = 4, c = o.color || '#FF8A5B', AX = o.axis ? Math.round(W * 0.13) : 0, TX = [];
    if (!points || points.length < 2) return '<div class="spark-empty">' + (points ? 'Pas encore assez de mesures' : 'Chargement de l\'historique…') + '</div>';
    var xs = points.map(function (p) { return p[0]; }), ys = points.map(function (p) { return p[1]; });
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs);
    var spL = (o.spLine || []).filter(function (p) { return p[1] != null; });
    var all = o.zoom ? ys : ys.concat(spL.length ? spL.map(function (p) { return p[1]; }) : o.ref != null ? [o.ref] : []), y0 = Math.min.apply(null, all), y1 = Math.max.apply(null, all);
    if (y1 - y0 < 0.6) { var mid = (y0 + y1) / 2; y0 = mid - 0.3; y1 = mid + 0.3; }
    if (o.zoom) { y0 = Math.floor((y0 - 0.05) * 2) / 2; y1 = Math.ceil((y1 + 0.05) * 2) / 2; if (y1 - y0 < 1) y1 = y0 + 1; }
    else if (o.axis) { y0 = Math.floor(y0 - 0.2); y1 = Math.ceil(y1 + 0.2); if (y1 - y0 < 2) y1 = y0 + 2; }
    var X = function (v) { return pad + (v - x0) / Math.max(1, x1 - x0) * (W - AX - 2 * pad); }, Yr = function (v) { return pad + (1 - (v - y0) / (y1 - y0)) * (H - 2 * pad - 6) + 3; };
    var Y = function (v) { var y = Yr(v); return o.zoom ? Math.max(1, Math.min(H - 1, y)) : y; };
    var d = points.map(function (p, i) { return (i ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Y(p[1]).toFixed(1); }).join(' ');
    var gid = 'g' + Math.random().toString(36).slice(2, 8), hl = o.labels || o.hours ? 14 : 0;
    var HT = H + hl, lab = function (x, y, t, an, cl) { TX.push('<span class="sl' + (cl ? ' ' + cl : '') + '" style="left:' + (x / W * 100).toFixed(2) + '%;top:' + (y / HT * 100).toFixed(2) + '%;--ax:' + (an === 'start' ? '0' : an === 'end' ? '-100%' : '-50%') + '">' + t + '</span>'); };
    var s = '<svg class="spark" viewBox="0 0 ' + W + ' ' + (H + hl) + '" preserveAspectRatio="none"><defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + c + '" stop-opacity=".32"/><stop offset="1" stop-color="' + c + '" stop-opacity="0"/></linearGradient></defs>';
    if (o.axis) {
      // au plus 5 graduations (sinon les degrés se chevauchent sur les grands écarts)
      var stp = [0.5, 1, 2, 5, 10, 20].filter(function (x) { return (y1 - y0) / x <= 4.5; })[0] || 20; if (!o.zoom && stp < 1) stp = 1;
      var gv0 = Math.ceil(y0 / stp) * stp;
      for (var gv = gv0; gv <= y1; gv += stp) { var gy = Y(gv); s += '<line x1="' + pad + '" x2="' + (W - AX) + '" y1="' + gy.toFixed(1) + '" y2="' + gy.toFixed(1) + '" class="sp-ax"/>'; lab(W - AX + 5, gy - 6, String(gv).replace('.', ',') + (o.unit != null ? o.unit : '°'), 'start', 'ax'); }
    }
    if (spL.length) {
      // consigne heure par heure : marches d'escalier, limitées à la période de la courbe
      var sd = '', prev = null;
      spL.forEach(function (p) { var x = Math.max(x0, Math.min(x1, p[0])); if (prev == null) sd = 'M' + X(x0).toFixed(1) + ' ' + Y(p[1]).toFixed(1); else if (p[1] !== prev) sd += ' H' + X(x).toFixed(1) + ' V' + Y(p[1]).toFixed(1); prev = p[1]; });
      if (o.ref != null && o.ref !== prev) sd += ' H' + X(x1).toFixed(1) + ' V' + Y(o.ref).toFixed(1);
      s += '<path d="' + sd + ' H' + X(x1).toFixed(1) + '" fill="none" class="sp-ref sp-sp"/>';
    } else if (o.ref != null) s += '<line x1="0" x2="' + (W - AX) + '" y1="' + Y(o.ref).toFixed(1) + '" y2="' + Y(o.ref).toFixed(1) + '" class="sp-ref"/>';
    s += '<path d="' + d + ' L' + X(x1).toFixed(1) + ' ' + H + ' L' + X(x0).toFixed(1) + ' ' + H + ' Z" fill="url(#' + gid + ')"/>';
    s += '<path d="' + d + '" fill="none" stroke="' + c + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>';
    var last = points[points.length - 1]; s += '<circle cx="' + X(last[0]).toFixed(1) + '" cy="' + Y(last[1]).toFixed(1) + '" r="3.5" fill="' + c + '"/>';
    // o.hours : heures pleines réelles sous l'axe (08h, 12h, 16h…), tous les o.hours heures
    if (o.hours) {
      var ms = x0 > 1e11 ? 1 : 1000, st = o.hours * 3600000, t = new Date(x0 * ms); t.setMinutes(0, 0, 0);
      t.setHours(Math.ceil((t.getHours() + (x0 * ms > t.getTime() ? 1 : 0)) / o.hours) * o.hours);
      for (var tt = t.getTime(); tt <= x1 * ms; tt += st) {
        var xx = X(tt / ms); if (xx < 12 || xx > W - AX - 12) continue;
        s += '<line x1="' + xx.toFixed(1) + '" x2="' + xx.toFixed(1) + '" y1="0" y2="' + H + '" class="sp-ref" style="opacity:.35"/>';
        lab(xx, H + 1, String(new Date(tt).getHours()).padStart(2, '0') + 'h', 'middle');
      }
    }
    if (o.labels) o.labels.forEach(function (t, i) { lab(i / (o.labels.length - 1) * W, H + 1, t, i === 0 ? 'start' : i === o.labels.length - 1 ? 'end' : 'middle'); });
    return '<div class="spk">' + s + '</svg>' + TX.join('') + '</div>';
  }
  function miniBars(vals, o) {
    o = o || {}; var W = o.w || 160, H = o.h || 34, n = vals.length, g = 2, bw = (W - g * (n - 1)) / n;
    var mx = Math.max.apply(null, vals.map(function (v) { return v || 0; }).concat([0.001])), hi = o.hi;
    var s = '<svg class="spark" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">';
    vals.forEach(function (v, i) { var h = v == null ? 1.5 : Math.max(2, v / mx * (H - 2)); s += '<rect x="' + (i * (bw + g)).toFixed(1) + '" y="' + (H - h).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="1.5" class="' + (v == null ? 'mb-e' : i === hi ? 'mb-h' : 'mb') + '"/>'; });
    return s + '</svg>';
  }
  function schedWhen() {
    if (!NT) return '';
    var s = NT.slot || {};
    if (NT.mode === 'away') return 'Mode Absent';
    if (NT.mode === 'hg') return 'Mode Hors-gel';
    if (s.until) { var dayTxt = s.untilDay === 'today' || s.untilDay === 'week' ? '' : s.untilDay === 'tomorrow' ? 'demain ' : s.untilDay + ' '; return (s.zone ? s.zone + ' ' : '') + "jusqu'à " + dayTxt + s.until; }
    return s.zone || '';
  }

  // ---------- Eau : compteur Quandify, fuites ----------
  var WATER = null, waterAt = 0, waterBusy = false;
  try { WATER = JSON.parse(localStorage.getItem('maison-water') || 'null'); } catch (e) {}
  function loadWater(fresh) {
    if (waterBusy || (!fresh && Date.now() - waterAt < 30000)) return; waterBusy = true; waterAt = Date.now();
    api({ action: 'water.state', fresh: !!fresh }).then(function (j) {
      WATER = j.devices || []; try { localStorage.setItem('maison-water', JSON.stringify(WATER)); } catch (e) {}
      if (!busy()) render();
    }).catch(function (e) { if (e.status === 503) WATER = []; }).then(function () { waterBusy = false; });
  }
  function waterLeak() { return (WATER || []).filter(function (d) { return d.leak; })[0] || null; }
  function waterHTML() {
    loadWater(false);
    if (!WATER || !WATER.length) return '';
    return WATER.map(function (d) {
      var kind = { smallLeak: 'Petite fuite', mediumLeak: 'Fuite', largeLeak: 'Grosse fuite' }[d.leak] || 'Fuite';
      var sub = d.leak ? kind + (d.flow ? ' · ' + fmt(d.flow, 0) + ' L/h' : '') + (d.since ? ' · ' + sinceDate(ymd(new Date(d.since)) + ' ' + new Date(d.since).toTimeString().slice(0, 8)) : '')
        : d.offline ? 'Hors ligne depuis ' + (d.seen ? new Date(d.seen).toLocaleString('fr-FR', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '…') + ' · surveillance arrêtée'
        : 'Aucune fuite' + (d.temp != null ? ' · eau à ' + fmt(d.temp, 1) + '°' : '') + ' · relevé envoyé chaque heure' + (d.seen ? ' (dernier à ' + new Date(d.seen).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + ')' : '');
      return '<div class="card2 water' + (d.leak ? ' leak' : d.offline ? ' off' : '') + '" data-water><div class="row"><span class="ic">' + icon('drop') + '</span><span><b>Compteur d’eau</b><small>' + esc(sub) + '</small></span>' +
        '<span class="' + (d.leak ? 'bad' : d.offline ? 'warn2' : 'ok') + '">' + (d.leak ? 'FUITE' : d.offline ? 'Hors ligne' : 'OK') + ' ›</span></div>' +
        (d.leak ? '<p class="wl-txt">Le Water Grip voit de l’eau couler en continu. Vérifie robinets, chasse d’eau, arrosage, piscine… et coupe l’arrivée d’eau au compteur si besoin.</p>' +
          (d.ack ? '' : '<button class="act" data-waterack>J’ai vu, arrêter l’alarme du compteur</button>') : '') + '</div>';
    }).join('');
  }

  // ---------- Journaux des 3 derniers jours (présence, alarme, portes) ----------
  var LOGS = {}, GAR = null, logsView = null;
  function loadLogs(kind, quiet) {
    var ttl = kind === 'doors' && GAR && GAR.state === 'unknown' ? 12000 : 120000; // garage à vérifier : on redemande souvent
    if (!LOGS[kind]) { try { var sv = JSON.parse(localStorage.getItem('maison-logs-' + kind) || 'null'); if (sv && sv.events) LOGS[kind] = { at: 0, data: sv }; } catch (e) {} } // dernier journal connu, affiché tout de suite
    var c = LOGS[kind]; if (c && (c.loading || Date.now() - c.at < ttl)) return;
    LOGS[kind] = { loading: true, at: Date.now(), data: c ? c.data : null };
    api({ action: 'logs', kind: kind }).then(function (j) {
      LOGS[kind] = { at: j.partial ? Date.now() - 105000 : Date.now(), data: j }; if (j.garage) GAR = j.garage;
      if (j.garage && j.garage.state !== 'open' && navigator.clearAppBadge) { try { navigator.clearAppBadge(); } catch (e) {} } // pastille effacée dès que la porte n'est plus ouverte // incomplet : on redemande ~15 s plus tard
      if (j.partial) setTimeout(function () { loadLogs(kind, true); }, 16000);
      try { var keep = { events: j.events, kind: j.kind }; localStorage.setItem('maison-logs-' + kind, JSON.stringify(keep)); } catch (e) {}
      if (!busy()) render(); if (logsView === kind && !sheet.hidden && sheet.dataset.view === 'logs') renderLogs(); // pas si une autre fiche a été ouverte entre-temps
    }).catch(function () { LOGS[kind] = { at: Date.now() - 90000, data: c ? c.data : null }; if (!quiet) toast('eedomus ne répond pas, réessaie', true); });
  }
  function openLogs(kind) { logsView = kind; sheet.scrollTop = 0; openSheet('logs'); LOGS[kind] && (LOGS[kind].at = 0); loadLogs(kind); if (kind === 'doors') { loadImou(false); loadGate(); } }
  // Portail sans capteur : le relais de la Freebox repère le feu clignotant sur la caméra Présence.
  // Le feu clignote à l'ouverture puis à la fermeture : on regroupe les clignotements proches, puis on les alterne.
  var GATEV = null, gateAt = 0;
  try { GATEV = JSON.parse(localStorage.getItem('maison-gate') || 'null'); } catch (e) {}
  function loadGate() {
    if (Date.now() - gateAt < 60000) return; gateAt = Date.now();
    relayJson('/api/gate?days=7').then(function (j) {
      GATEV = j.events || []; try { localStorage.setItem('maison-gate', JSON.stringify(GATEV)); } catch (e) {}
      if (logsView === 'doors' && !sheet.hidden && sheet.dataset.view === 'logs') renderLogs();
    }).catch(function () { gateAt = Date.now() - 45000; });
  }
  // Ouvre l'enregistrement d'une caméra au moment d'un événement : garage → caméra Garage, portail → caméra Présence
  function camAt(which, date, label) {
    var cams = allCams(), c = which === 'garage' ? cams.filter(function (x) { return x.src === 'imou' && norm(x.name) === 'garage'; })[0]
      : (cams.filter(function (x) { return x.src !== 'imou' && /pr[ée]sence|ext/i.test(x.name); })[0] || cams.filter(function (x) { return x.src !== 'imou'; })[0]);
    if (!c) return toast('Caméra ' + (which === 'garage' ? 'Garage' : 'Présence') + ' introuvable', true);
    var day = date.slice(0, 10), rc = which === 'garage' ? c.id : 'presence-live';
    toast('Recherche de la vidéo…');
    return relayJson('/api/imou?cam=' + encodeURIComponent(rc) + '&date=' + day).then(function (j) {
      var g = (j.records || []).filter(function (r) { return r.url && r.begin <= date && date < r.end; })[0];
      if (!g) { toast('Vidéo pas encore prête sur la Freebox : voici la journée'); openRec(c.id); if (REC) { REC.date = day; loadRec(); } return; }
      var off = Math.max(0, secs(g.begin, date) - 8);
      openRec(c.id, { url: relayUrl(g.url) + (off ? '#t=' + off : ''), vpath: g.url, seek: off, relay: true, seg: g.begin, key: date, hd: false, hdOk: false,
        label: label + ' · ' + date.slice(11, 16) + ' · ' + new Date(date.replace(' ', 'T')).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }) });
      if (REC) { REC.date = day; REC.segs = j.records; loadRec(); }
    }).catch(function () { toast('Freebox injoignable pour le moment', true); });
  }
  function gateEvents() {
    var l = (GATEV || []).slice().sort(function (x, y) { return x.date < y.date ? -1 : 1; }), out = [];
    var tm = function (d) { return new Date(d.replace(' ', 'T')).getTime(); };
    l.forEach(function (g) {
      var t = tm(g.date), last = out[out.length - 1];
      if (last && t - last.end <= 20000) { last.end = Math.max(last.end, t + g.dur * 1000); return; } // même clignotement, à cheval sur deux tranches
      out.push({ date: g.date, t: t, end: t + g.dur * 1000, url: g.url, off: g.off });
    });
    out = out.filter(function (g) { return g.end - g.t >= 14000; }); // trop court : reflet ou phare de voiture, pas le feu
    var prev = null;
    out.forEach(function (g) { g.close = !!(prev && !prev.close && g.t - prev.end < 15 * 60000); prev = g; });
    return out.reverse();
  }
  function dayLabel(d) {
    var dt = new Date(d.replace(' ', 'T')), t0 = new Date(); t0.setHours(0, 0, 0, 0);
    var diff = Math.round((t0 - new Date(dt.getFullYear(), dt.getMonth(), dt.getDate())) / 86400000);
    if (diff <= 0) return "Aujourd'hui"; if (diff === 1) return 'Hier';
    var s = dt.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }); return s.charAt(0).toUpperCase() + s.slice(1);
  }
  // prénoms affichés : fournis par le serveur (gardés sur l'iPhone), jamais écrits dans les fichiers publics
  var NAMES = {}; try { NAMES = JSON.parse(localStorage.getItem('maison-names') || '{}') || {}; } catch (e) {}
  function personOf(text) { var n = String(text || '').replace(/\s+(pr[ée]sente?|absente?)$/i, ''); return NAMES[n] || n; }
  function logLine(kind, e) {
    if (kind === 'people') {
      var here = /pr[ée]sent/i.test(e.text);
      return { cls: here ? 'ok' : 'mu', ic: here ? 'home' : 'leave', txt: personOf(e.text) + (here ? ' est arrivé' + (/e$/i.test(e.text) ? 'e' : '') : ' est parti' + (/e$/i.test(e.text) ? 'e' : '')) };
    }
    if (kind === 'alarm') {
      var on = /activ[ée]e$/i.test(e.text) && !/d[ée]sactiv/i.test(e.text), bad = /sir[eè]ne|intrusion/i.test(e.text);
      return { cls: bad ? 'bad' : on ? 'ok' : 'mu', ic: 'shield', txt: 'Alarme ' + e.text.toLowerCase() };
    }
    var open = /ouvert|ouverture/i.test(e.text), isGar = /garage/i.test(e.name);
    return { cls: open ? 'warnc' : 'mu', ic: isGar ? 'garage' : /portail/i.test(e.name) ? 'gate' : 'door', txt: isGar ? 'Garage : commande ' + e.text.toLowerCase() + (e.who ? ' · ' + e.who : '') : e.name + ' ' + e.text.toLowerCase() };
  }
  // ---------- Localisation (OwnTracks) : chaque iPhone envoie sa position au serveur de la maison, seulement la dernière est gardée ----------
  var LOC = null, locAsk = 0;
  function locLoad(force) {
    if (!force && Date.now() - locAsk < 30000) return; locAsk = Date.now();
    api({ action: 'loc.state' }).then(function (j) { LOC = j; if (!sheet.hidden && sheet.dataset.view === 'logs' && logsView === 'people') renderLogs(); }).catch(function () {});
  }
  // présence eedomus de la même personne (prénom comparé sans accent) : heure d'arrivée « HHhMM » si elle est présente
  // et arrivée après la dernière position OwnTracks, sinon null
  function wifiHome(x) {
    var f = function (t) { return norm(t).replace(/[^a-z]/g, ''); }, a = f(x.name), r = null;
    if (a.length < 3) return null;
    ((CFG.status && CFG.status.people) || []).forEach(function (id) {
      var st = STATES[id] || {}, b = f(personOf(st.text));
      if (r || b.length < 3 || (a !== b && b.indexOf(a) !== 0 && a.indexOf(b) !== 0)) return;
      if (st.value === undefined || st.value === '0' || !st.changed) return;
      var dt = new Date(String(st.changed).replace(' ', 'T'));
      if (!isNaN(dt) && dt.getTime() > x.at) r = String(dt.getHours()).padStart(2, '0') + 'h' + String(dt.getMinutes()).padStart(2, '0');
    });
    return r;
  }
  function locHTML() {
    locLoad();
    var h = '<h3>Où est chacun</h3>', L = LOC && LOC.list || [], mine = L.filter(function (x) { return x.me; })[0];
    if (L.length) h += '<div class="card2 flat rs-list">' + L.map(function (x) {
      var m = Math.round((Date.now() - x.at) / 60000), ago = m < 2 ? 'à l’instant' : m < 60 ? 'il y a ' + m + ' min' : m < 1440 ? 'il y a ' + Math.round(m / 60) + ' h' : 'il y a ' + Math.round(m / 1440) + ' j';
      var where = x.home ? 'À la maison' : (x.place || 'Dehors') + (x.dist != null ? ' · ' + (x.dist < 1000 ? x.dist + ' m' : fmt(x.dist / 1000, x.dist < 10000 ? 1 : 0) + ' km') : '');
      var txt = where + ' · ' + ago + (x.batt != null ? ' · batterie ' + x.batt + ' %' : ''), home = x.home;
      // arrivée vue par eedomus (Wi-Fi de la maison) plus récente que la dernière position OwnTracks : elle l'emporte
      var wifi = !x.home && wifiHome(x);
      if (wifi) { home = true; txt = 'À la maison (Wi-Fi) · depuis ' + wifi; }
      return '<button class="row" data-locday="' + esc(x.k) + '" data-locname="' + esc(x.name) + '"><span class="ic' + (home ? ' okc' : '') + '">' + icon(home ? 'home' : 'walk') + '</span><span><b>' + esc(x.name) + (x.me ? ' (moi)' : '') + '</b><small>' + esc(txt) + '</small></span><span class="val">›</span></button>';
    }).join('') + '</div>';
    else if (LOC) h += '<p class="muted" style="margin:0 4px 10px">Personne ne partage encore sa position.</p>';
    if (!mine) h += '<div class="card2 flat rs-list"><button class="row" data-otsetup><span class="ic">' + icon('walk') + '</span><span><b>Partager la position de cet iPhone</b><small>Avec l’appli gratuite OwnTracks, réglée en un appui</small></span><span class="val">›</span></button></div>';
    else h += '<div class="card2 flat rs-list"><button class="row" data-otsetup><span class="ic">' + icon('gear') + '</span><span><b>Régler à nouveau OwnTracks</b><small>Si la position ne se met plus à jour</small></span><span class="val">›</span></button></div>';
    if (LOC && LOC.pass) h += '<details class="acc2 otman"><summary><span>Réglage à la main dans OwnTracks</span>' + icon('down') + '</summary><div class="alr-b">' +
      '<ul><li>OwnTracks › <b>i</b> › <b>Paramètres</b> › <b>Mode</b> : choisir <b>HTTP</b></li><li>Recopier les trois valeurs ci-dessous (toucher pour copier), activer <b>Authentification</b></li><li>Revenir à la carte et toucher la flèche d’envoi</li></ul>' +
      [['URL', CFG.api], ['Identifiant (UserID)', otUser()], ['Mot de passe', LOC.pass]].map(function (x) { return '<button class="otc" data-copy="' + esc(x[1]) + '"><small>' + esc(x[0]) + '</small><b>' + esc(x[1]) + '</b></button>'; }).join('') +
      '</div></details>';
    return h + '<p class="note-q">Chaque personne choisit de partager sa position depuis son iPhone. Seule la dernière position est gardée, sur le serveur de la maison uniquement (aucun historique, aucune autre société). Les déplacements des 7 derniers jours sont gardés puis effacés automatiquement ; toute la famille peut les voir. Touche une personne pour voir sa journée.</p>';
  }
  // Journée d'une personne : arrêts et trajets, carte du parcours (OpenStreetMap)
  var LOCD = null;
  function openLocDay(k, name) { LOCD = { k: k, name: name, date: ymd(new Date()), data: null }; sheet.scrollTop = 0; openSheet('locday'); loadLocDay(); }
  function loadLocDay() {
    var want = LOCD.date; LOCD.data = null; LOCD.trip = null; renderLocDay();
    api({ action: 'loc.day', who: LOCD.k, date: want }).then(function (j) { if (LOCD && LOCD.date === want) { LOCD.data = j; renderLocDay(); } }).catch(function () { if (LOCD) { LOCD.data = { err: true }; renderLocDay(); } });
  }
  // Synthèse de la journée : distance, temps de route, temps à la maison et ailleurs, part de la journée
  function locSumHTML(items, hm) {
    var km = 0, nt = 0, road = 0, homeT = 0, away = 0, longest = 0, places = {}, lastHome = null, lastLeave = null;
    items.forEach(function (g, i) {
      var dur = Math.max(0, g.to - g.from);
      if (g.type === 'trip') { nt++; km += g.km || 0; road += dur; if ((g.km || 0) > longest) longest = g.km || 0; var pv = items[i - 1]; if (pv && pv.home) lastLeave = g.from; }
      else if (g.home) { homeT += dur; if (i > 0) lastHome = g.from; }
      else { away += dur; places[(g.place || '').split(',')[0] || (g.lat + ',' + g.lon)] = 1; }
    });
    var t0 = new Date(LOCD.date + 'T00:00:00').getTime(), span = Math.max(3600000, Math.min(86400000, Date.now() - t0)), last = items[items.length - 1], atHome = last && last.type === 'stop' && last.home;
    var dtx = function (ms) { var m = Math.round(ms / 60000); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0'); };
    var pc = function (ms) { return Math.round(ms / span * 100); };
    var np = Object.keys(places).length;
    var st = function (ic, cls, lab, val, sub) { return '<div class="ls-t"><small class="' + cls + '">' + icon(ic) + lab + '</small><b class="mono">' + val + '</b><em>' + sub + '</em></div>'; };
    var h = '<div class="card2 locsum"><div class="ls-g">' +
      st('car', '', 'Distance', fmt(km, 1) + ' km', nt ? nt + ' trajet' + (nt > 1 ? 's' : '') : 'aucun trajet') +
      st('car', '', 'Temps de route', dtx(road), longest ? 'le plus long : ' + fmt(longest, longest < 10 ? 1 : 0) + ' km' : '—') +
      st('home', 'okt', 'À la maison', dtx(homeT), atHome && lastHome ? 'retour à ' + hm(lastHome) : lastLeave ? 'départ à ' + hm(lastLeave) : (atHome ? 'toute la journée' : '—')) +
      st('walk', 'bluet', 'Ailleurs', dtx(away), np ? np + ' lieu' + (np > 1 ? 'x' : '') : '—') + '</div>';
    h += '<div class="ls-bar"><span style="flex:' + homeT + ';background:#4ADE80"></span><span style="flex:' + road + ';background:#FACC15"></span><span style="flex:' + away + ';background:#38BDF8"></span><span style="flex:' + Math.max(0, span - homeT - road - away) + '"></span></div>' +
      '<div class="ls-lg"><span><i style="background:#4ADE80"></i><b>' + pc(homeT) + ' %</b> maison</span><span><i style="background:#FACC15"></i><b>' + pc(road) + ' %</b> route</span><span><i style="background:#38BDF8"></i><b>' + pc(away) + ' %</b> ailleurs</span></div></div>';
    return h;
  }
  function renderLocDay() {
    if (!LOCD) return;
    var d = LOCD.data, hm = function (t) { var x = new Date(t); return ('0' + x.getHours()).slice(-2) + 'h' + ('0' + x.getMinutes()).slice(-2); };
    var h = '<div class="sh-hd"><button class="back2" data-locback>' + icon('down') + 'Présence</button><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<h2 class="rec-title">' + esc(LOCD.name) + '</h2>' + weekStrip(LOCD.date, 'data-locdate', 7);
    if (!d) h += '<p class="muted">Lecture des déplacements…</p>';
    else if (d.err) h += '<p class="muted">Le serveur ne répond pas, réessaie dans un instant.</p>';
    else if (!d.items.length) h += '<p class="muted">Aucune position reçue ce jour-là.</p>';
    else {
      h += locSumHTML(d.items, hm) + '<div id="locmap" class="locmap"></div><div class="card2 flat rs-list tl">' + d.items.map(function (g, n) {
        // trajet : touché, il s'affiche en surbrillance sur la carte
        if (g.type === 'trip') return '<button class="row trip' + (LOCD.trip === n ? ' on' : '') + '"' + (g.p0 != null ? ' data-loctrip="' + n + '"' : '') + '><span class="ic">' + icon('car') + '</span><span><b>Trajet</b><small>' + hm(g.from) + ' → ' + hm(g.to) + (g.km ? ' · ' + fmt(g.km, 1) + ' km' : '') + '</small></span>' + (g.p0 != null ? '<span class="val">' + (LOCD.trip === n ? 'Sur la carte' : 'Voir') + '</span>' : '') + '</button>';
        var dur = Math.round((g.to - g.from) / 60000), ds = dur < 60 ? dur + ' min' : Math.floor(dur / 60) + ' h ' + ('0' + dur % 60).slice(-2);
        return '<a class="row" href="https://www.google.com/maps/search/?api=1&query=' + g.lat + ',' + g.lon + '" target="_blank" rel="noopener"><span class="ic' + (g.home ? ' okc' : '') + '">' + icon(g.home ? 'home' : 'walk') + '</span><span><b>' + esc(g.home ? 'Maison' : g.place || 'Lieu') + '</b><small>' + hm(g.from) + ' → ' + hm(g.to) + ' · ' + ds + '</small></span><span class="val">›</span></a>';
      }).join('') + '</div>';
    }
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
    if (d && d.pts && d.pts.length) drawLocMap(d.pts, d.items);
  }
  // carte : Leaflet chargé à la demande, fond OpenStreetMap
  // trajet choisi dans la liste : tracé en jaune, le reste de la journée estompé, carte cadrée dessus
  var LOCMAP = null;
  function locTrip(n) {
    if (!LOCD || !LOCD.data || !LOCMAP) return;
    var g = LOCD.data.items[n], M = LOCMAP;
    LOCD.trip = LOCD.trip === n ? null : n;
    if (M.hl) { M.m.removeLayer(M.hl); M.hl = null; }
    if (M.deco) { M.m.removeLayer(M.deco); M.deco = null; }
    M.line.setStyle({ opacity: LOCD.trip == null ? .9 : .35 });
    if (LOCD.trip != null && g && g.p0 != null) {
      var tp = M.pts.slice(g.p0, g.p1 + 1), it = LOCD.data.items, a = it[n - 1], z = it[n + 1], deco = L.layerGroup();
      M.hl = L.polyline(tp, { color: '#FACC15', weight: 6, opacity: 1 }).addTo(M.m);
      // sens du trajet : une flèche au milieu de chaque tronçon (au plus 8)
      var step = Math.max(1, Math.ceil((tp.length - 1) / 8));
      for (var i = 0; i + 1 < tp.length; i += step) {
        var p1 = M.m.project(tp[i]), p2 = M.m.project(tp[i + 1]); if (p1.distanceTo(p2) < 1) continue;
        var ang = Math.atan2(p2.y - p1.y, p2.x - p1.x) * 180 / Math.PI;
        L.marker([(tp[i][0] + tp[i + 1][0]) / 2, (tp[i][1] + tp[i + 1][1]) / 2], { interactive: false, keyboard: false,
          icon: L.divIcon({ className: 'triparr', iconSize: [22, 22], iconAnchor: [11, 11], html: '<svg viewBox="0 0 24 24" style="transform:rotate(' + ang.toFixed(0) + 'deg)"><path d="M5 12h12M12 6l6 6-6 6"/></svg>' }) }).addTo(deco);
      }
      // départ (vert) et arrivée (rouge) : touchés = lieu, heure et lien Google Maps
      var hm = function (t) { var x = new Date(t); return ('0' + x.getHours()).slice(-2) + 'h' + ('0' + x.getMinutes()).slice(-2); };
      var pin = function (ll, lab, cls, st, t) {
        var nm = st ? (st.home ? 'Maison' : st.place || '') : '';
        L.marker(ll, { icon: L.divIcon({ className: 'trippin ' + cls, iconSize: [64, 24], iconAnchor: [32, 30], html: '<span>' + lab + '</span>' }) }).addTo(deco)
          .bindPopup('<b>' + lab + '</b>' + (nm ? ' · ' + esc(nm) : '') + '<br>' + hm(t) + '<br><a href="https://www.google.com/maps/search/?api=1&query=' + ll[0] + ',' + ll[1] + '" target="_blank" rel="noopener">Ouvrir dans Google Maps</a>');
        L.circleMarker(ll, { radius: 7, color: '#fff', weight: 2, fillColor: cls === 'dep' ? '#22C55E' : '#EF4444', fillOpacity: 1 }).addTo(deco)
          .bindPopup('<b>' + lab + '</b>' + (nm ? ' · ' + esc(nm) : '') + '<br>' + hm(t) + '<br><a href="https://www.google.com/maps/search/?api=1&query=' + ll[0] + ',' + ll[1] + '" target="_blank" rel="noopener">Ouvrir dans Google Maps</a>');
      };
      pin(tp[0], 'Départ', 'dep', a, g.from);
      pin(tp[tp.length - 1], 'Arrivée', 'arr', z, g.to);
      M.deco = deco.addTo(M.m);
    }
    M.fit();
    sheet.querySelectorAll('[data-loctrip]').forEach(function (b) { var on = +b.dataset.loctrip === LOCD.trip; b.classList.toggle('on', on); var v = b.querySelector('.val'); if (v) v.textContent = on ? 'Sur la carte' : 'Voir'; });
    if (LOCD.trip != null) sheet.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function drawLocMap(pts, items) {
    var go = function () {
      var el = document.getElementById('locmap'); if (!el || !window.L) return;
      var m = L.map(el, { zoomControl: false, attributionControl: true });
      // fond au choix : plan (OpenStreetMap) ou satellite (Esri), choix gardé sur l'iPhone
      var plan = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' });
      // satellite : photos aériennes récentes de l'IGN (France), avec Esri dessous pour l'étranger
      var sat = L.layerGroup([L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Images © Esri' }),
        L.tileLayer('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/jpeg&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}', { maxZoom: 19, attribution: '© IGN' }),
        L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 })]);
      var cur = store.get('maison.mapsat') === '0' ? plan : sat; // satellite par défaut
      cur.addTo(m);
      var Tg = L.Control.extend({ options: { position: 'topright' }, onAdd: function () {
        var bt = L.DomUtil.create('button', 'mapsw'); bt.type = 'button'; bt.textContent = cur === sat ? 'Plan' : 'Satellite';
        L.DomEvent.disableClickPropagation(bt);
        bt.onclick = function () { m.removeLayer(cur); cur = cur === sat ? plan : sat; cur.addTo(m); store.set('maison.mapsat', cur === sat ? '1' : '0'); bt.textContent = cur === sat ? 'Plan' : 'Satellite'; };
        return bt; } });
      m.addControl(new Tg());
      var line = L.polyline(pts, { color: '#FF8A5B', weight: 4, opacity: .9 }).addTo(m);
      // arrêts : un rond par lieu (vert = maison), touché = nom, heures et lien vers Google Maps
      var hm = function (t) { var x = new Date(t); return ('0' + x.getHours()).slice(-2) + 'h' + ('0' + x.getMinutes()).slice(-2); };
      (items || []).filter(function (g) { return g.type === 'stop'; }).forEach(function (g) {
        L.circleMarker([g.lat, g.lon], { radius: 9, color: '#fff', weight: 2, fillColor: g.home ? '#4ADE80' : '#38BDF8', fillOpacity: 1 }).addTo(m)
          .bindPopup('<b>' + esc(g.home ? 'Maison' : g.place || 'Lieu') + '</b><br>' + hm(g.from) + ' → ' + hm(g.to) + '<br><a href="https://www.google.com/maps/search/?api=1&query=' + g.lat + ',' + g.lon + '" target="_blank" rel="noopener">Ouvrir dans Google Maps</a>');
      });
      L.circleMarker(pts[pts.length - 1], { radius: 6, color: '#fff', weight: 2, fillColor: '#FF8A5B', fillOpacity: 1 }).addTo(m);
      var fit = function () { m.invalidateSize(); var hl = LOCMAP && LOCMAP.hl; if (hl) m.fitBounds(hl.getBounds(), { padding: [30, 30], maxZoom: 17 }); else if (pts.length > 1) m.fitBounds(line.getBounds(), { padding: [24, 24], maxZoom: 18 }); else m.setView(pts[0], 18); };
      LOCMAP = { m: m, line: line, pts: pts, hl: null, fit: fit };
      fit();
      // la fiche s'ouvre avec une animation : la carte reprend sa vraie taille une fois affichée (sinon elle reste grise)
      [150, 450, 900].forEach(function (t) { setTimeout(function () { if (document.body.contains(el)) fit(); }, t); });
    };
    if (window.L) return go();
    if (!document.getElementById('leafcss')) { var c = document.createElement('link'); c.id = 'leafcss'; c.rel = 'stylesheet'; c.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'; document.head.appendChild(c); }
    var sc = document.createElement('script'); sc.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'; sc.onload = go; document.head.appendChild(sc);
  }
  // identifiant OwnTracks sans accent ni espace : l'iPhone n'envoie pas le mot de passe si l'identifiant contient « ç », « é »…
  function otUser() { return ((userName || 'Moi').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9_-]/g, '') || 'Moi'); }
  function otSetup() {
    if (!LOC || !LOC.pass) { locLoad(true); return toast('Un instant, réessaie', true); }
    var nm = otUser(), tid = nm.replace(/[^A-Za-zÀ-ÿ]/g, '').slice(0, 2).toUpperCase() || 'ME';
    var conf = { _type: 'configuration', mode: 3, url: CFG.api, auth: true, username: nm, password: LOC.pass, tid: tid, monitoring: 1, extendedData: true, cmd: false, allowRemoteLocation: false, ranging: false };
    // zone « Maison » (150 m) : l'iPhone prévient le serveur dès qu'il y entre, même sans bouger beaucoup
    if (LOC.zone) conf.waypoints = [{ _type: 'waypoint', desc: 'Maison', lat: LOC.zone.lat, lon: LOC.zone.lon, rad: 150, tst: 1765000000 }];
    var b64 = btoa(unescape(encodeURIComponent(JSON.stringify(conf))));
    location.href = 'owntracks:///config?inline=' + encodeURIComponent(b64);
    setTimeout(function () { if (!document.hidden) toast('Installe d’abord OwnTracks (App Store), puis touche à nouveau ce bouton'); }, 1800);
  }
  var garMsg = null, garMsgT = null; // retour visible après « Elle est ouverte / fermée »
  function renderLogs() {
    if (sheet.dataset.view !== 'logs') return;
    var kind = logsView, L = LOGS[kind], d = L && L.data;
    var title = { people: 'Présence', alarm: 'Alarme', doors: 'Portes' }[kind];
    var h = '<div class="sh-hd"><h2>' + title + '</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    // État actuel
    if (kind === 'people') {
      h += '<div class="card2 flat rs-list">' + CFG.status.people.map(function (id) {
        var st = STATES[id] || {}, here = st.value !== undefined && st.value !== '0';
        return '<div class="row"><span class="ic' + (here ? ' okc' : '') + '">' + icon(here ? 'home' : 'leave') + '</span><span><b>' + esc(personOf(st.text) || '—') + '</b><small>' + esc(since(id)) + '</small></span><span class="' + (here ? 'ok' : 'mu2') + '">' + (here ? 'Présent' : 'Absent') + '</span></div>';
      }).join('') + '</div>' + locHTML();
    } else if (kind === 'alarm') {
      var av = num(CFG.status.alarm), ast = (STATES[CFG.status.alarm] || {}).text || '—';
      h += '<div class="acard ' + (av ? 'ok' : '') + '"><span class="aic">' + icon('shield') + '</span><span><b>Alarme ' + esc(ast.toLowerCase()) + '</b><small>' + esc(since(CFG.status.alarm)) + '</small></span></div>';
    } else {
      var rows = CFG.status.doors.map(function (id) {
        var it = findItem(id) || { name: 'Porte' }, o = doorOpen(id);
        return '<div class="row"><span class="ic">' + icon('door') + '</span><span><b>' + esc(it.name) + '</b><small>' + esc(since(id)) + '</small></span><span class="' + (o ? 'bad' : 'ok') + '">' + (o ? 'Ouverte' : 'Fermée') + '</span></div>';
      });
      var g = STATES[CFG.dock.gate] || {}, go = g.value !== undefined && g.value !== '0';
      rows.push('<div class="row"><span class="ic">' + icon('gate') + '</span><span><b>Portail</b><small>' + esc(since(CFG.dock.gate)) + '</small></span><span class="' + (go ? 'bad' : 'ok') + '">' + esc(g.text || '—') + '</span></div>');
      var go2 = GAR && GAR.state === 'open';
      var src = GAR ? { commande: 'commande envoyée, état à confirmer', manuel: 'confirmé à la main', camera: 'vu par la caméra', 'défaut': 'état par défaut' }[GAR.src] || '' : '';
      var gu = GAR && GAR.state === 'unknown';
      rows.push('<div class="row"><span class="ic">' + icon('garage') + '</span><span><b>Porte de garage</b><small>' + esc((GAR && GAR.date ? sinceDate(GAR.date) + ' · ' : '') + src) + '</small></span><span class="' + (go2 ? 'bad' : gu ? 'warn2' : 'ok') + '">' + (GAR ? (go2 ? 'Ouverte' : gu ? 'À vérifier' : 'Fermée') : '…') + '</span></div>');
      h += '<div class="card2 flat rs-list">' + rows.join('') + '</div>';
      // Vérification par la caméra du garage
      var gc = IM && IM.cameras ? IM.cameras.filter(function (c) { return norm(c.name) === 'garage'; })[0] : null;
      // Contrôle automatique par la caméra (n8n compare la photo aux références ouverte / fermée)
      var cam = GAR && GAR.cam, camTxt = '';
      if (cam && cam.at) camTxt = 'Dernier contrôle par la caméra à ' + new Date(cam.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + ' : ' +
        (cam.state === 'open' ? 'ouverte' : cam.state === 'closed' ? 'fermée' : 'image pas assez claire') + (cam.err ? ' · caméra en erreur, contrôles ralentis' : cam.today ? ' · ' + cam.today + ' contrôles aujourd’hui' : '');
      var learn = cam && cam.refs ? 'Photos de référence : ' + cam.refs.open + ' ouverte, ' + cam.refs.closed + " fermée. Confirme aussi l'état une fois de nuit pour que la caméra le reconnaisse dans le noir." : '';
      h += '<div class="garcheck"><div class="gc-hd"><b>Vérifier la porte de garage</b><small>' + esc(camTxt || 'La caméra contrôle la porte toutes les 2 minutes et juste après chaque commande.') + '</small></div>' +
        (gc && gc.snapshot ? '<button class="gc-img" data-opencams="' + esc(gc.id) + '"><img alt="Caméra du garage" src="' + esc(gc.snapshot) + '"><span>Voir en direct ›</span></button>' : '<p class="muted">Photo de la caméra en cours de chargement…</p>') +
        (learn ? '<small class="gc-learn">' + esc(learn) + '</small>' : '') + (garMsg ? '<div class="gc-msg' + (garMsg.err ? ' err' : '') + '">' + esc(garMsg.t) + '</div>' : '') +
        '<div class="gc-btns"><button class="act' + (go2 ? ' on' : '') + '" data-garmark="open">Elle est ouverte</button><button class="act' + (GAR && !go2 ? ' on' : '') + '" data-garmark="closed">Elle est fermée</button></div></div>';
    }
    // Journal
    var nDays = kind === 'doors' || kind === 'people' ? '7' : '3';
    h += '<div class="lbl" style="margin-left:4px">' + nDays + ' derniers jours</div>';
    if (!d) h += '<p class="muted">Lecture de l\'historique eedomus…</p>';
    else {
      var evs = d.events.filter(function (e) { return !(kind === 'doors' && /en attente/i.test(e.text)); });
      var gev = kind === 'doors' ? gateEvents() : [];
      if (gev.length) {
        evs = evs.concat(gev.map(function (g, i) { return { date: g.date, gate: g, gi: i }; }))
          .sort(function (x, y) { return x.date < y.date ? 1 : -1; });
        h += '<p class="note-q">Portail : pas de capteur, les ouvertures et fermetures sont repérées par le feu clignotant sur la caméra Présence (quelques oublis ou erreurs possibles). Touche une ligne du portail ou du garage pour voir la vidéo.</p>';
      }
      if (d.partial) h += '<p class="muted">eedomus n’a pas tout envoyé, nouvel essai dans quelques secondes…</p>';
      else if (!evs.length) h += '<p class="muted">Aucun changement sur les ' + nDays + ' derniers jours.</p>';
      var cur = '';
      evs.forEach(function (e) {
        var dl = dayLabel(e.date); if (dl !== cur) { if (cur) h += '</div>'; h += '<div class="lday">' + esc(dl) + '</div><div class="card2 flat logs">'; cur = dl; }
        if (e.gate) { h += '<button class="lg gatel ' + (e.gate.close ? 'mu' : 'warnc') + '" data-camat="portail|' + esc(e.gate.date) + '|' + (e.gate.close ? 'Portail refermé' : 'Portail ouvert') + '"><span class="lt">' + esc(e.date.slice(11, 16)) + '</span><span class="li">' + icon('gate') + '</span><span>' + (e.gate.close ? 'Portail refermé' : 'Portail ouvert') + ' <small>(feu vu par la caméra)</small></span><span class="lcam">' + icon('cam') + '</span></button>'; return; }
        var l = logLine(kind, e), cw = kind === 'doors' ? (/garage/i.test(e.name) ? 'garage' : /portail/i.test(e.name) ? 'portail' : '') : '';
        if (cw) h += '<button class="lg gatel ' + l.cls + '" data-camat="' + cw + '|' + esc(e.date) + '|' + esc(l.txt) + '"><span class="lt">' + esc(e.date.slice(11, 16)) + '</span><span class="li">' + icon(l.ic) + '</span><span>' + esc(l.txt) + '</span><span class="lcam">' + icon('cam') + '</span></button>';
        else h += '<div class="lg ' + l.cls + '"><span class="lt">' + esc(e.date.slice(11, 16)) + '</span><span class="li">' + icon(l.ic) + '</span><span>' + esc(l.txt) + '</span></div>';
      });
      if (cur) h += '</div>';
    }
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }

  // ---------- Notifications reçues (30 dernières, gardées sur l'iPhone par le service worker) ----------
  var NOTIFS = [];
  function notifSeen() { return +(store.get('maison.notifs.seen') || 0); }
  function notifUnread() { var s = notifSeen(); return NOTIFS.filter(function (n) { return n.at > s; }).length; }
  function loadNotifs() {
    nfServer(); // l'historique du serveur, même si celui de l'iPhone est illisible ou vide
    if (!window.caches) return;
    caches.open('maison-notifs').then(function (c) { return c.match('./__notifs'); }).then(function (r) { return r ? r.json() : []; }).then(function (l) {
      var mine = nfClean(l || []), have = {}; mine.forEach(function (n) { have[n.at] = 1; });
      NOTIFS = mine.concat(NOTIFS.filter(function (n) { return !have[n.at]; })).sort(function (a, b) { return a.at - b.at; }).slice(-30);
      if (!sheet.hidden && sheet.dataset.view === 'notifs') { store.set('maison.notifs.seen', Date.now()); renderNotifs(); battNotifs(); }
      else if (CFG && lastOk && !busy()) render();
    }).catch(function () {});
  }
  // L'iPhone peut effacer son historique : le serveur garde aussi les 30 dernières de cet iPhone, on fusionne.
  // Les notifications supprimées à la main (ou « Tout effacer ») ne reviennent pas.
  function nfDel() { try { return JSON.parse(store.get('maison.notifs.del') || '[]'); } catch (e) { return []; } }
  function nfClean(l) { var cut = +(store.get('maison.notifs.cut') || 0), del = nfDel(); return l.filter(function (n) { return n.at > cut && del.indexOf(n.at) < 0; }); }
  var nfSrvAt = 0;
  function nfServer() {
    if (!CFG || !CFG.push || Date.now() - nfSrvAt < 30000 || !pushSupported()) return;
    nfSrvAt = Date.now();
    pushSub().then(function (s) { return s ? api({ action: 'push.hist', endpoint: s.endpoint }) : null; }).then(function (j) {
      if (!j || !j.hist || !j.hist.length) return;
      var have = {}; NOTIFS.forEach(function (n) { have[n.at] = 1; });
      var add = nfClean(j.hist.filter(function (n) { return !have[n.at]; })); if (!add.length) return;
      notifsWrite(NOTIFS.concat(add).sort(function (a, b) { return a.at - b.at; }).slice(-30));
      if (!sheet.hidden && sheet.dataset.view === 'notifs') renderNotifs();
    }).catch(function () {});
  }
  // NF_PREV : date de la visite précédente de la cloche ; les alertes plus récentes sont mises en avant (« Nouveau »)
  var NF_PREV = 0;
  function openNotifs() { nfSrvAt = 0; sheet.scrollTop = 0; NF_PREV = notifSeen(); store.set('maison.notifs.seen', Date.now()); openSheet('notifs'); loadNotifs(); battNotifs(); if (CFG) render(); }
  function goNotif(tag) {
    closeSheet();
    if (tag === 'garage') return openLogs('doors');
    if (tag === 'smoke' || tag === 'alarm') { TAB = 'alarm'; app.scrollTop = 0; return render(); }
    if (tag === 'meteo') { TAB = 'more'; render(); openMeteo(); return loadMeteo(true); }
    if (/^water/.test(tag)) { TAB = 'more'; loadWater(true); app.scrollTop = 0; return render(); }
    var go = function (t, id, fn) { TAB = t; store.set('maison.tab', TAB); if (fn) fn(); render(); app.scrollTop = 0; if (id) [150, 700].forEach(function (ms) { setTimeout(function () { var el = document.getElementById(id); if (el) el.scrollIntoView({ block: 'start' }); }, ms); }); };
    // piscine : onglet Plus, volet de la piscine déplié
    if (/^pool/.test(tag)) return go('more', 'm-piscine', function () { if (tag === 'poolexo' || tag === 'pool' || tag === 'poolchem') PACC.exo = true; });
    // piles et appareils qui ne répondent plus : liste détaillée dans Réglages, Alertes
    if (tag === 'batt' || tag === 'health') {
      ALR_OPEN['g-secu'] = true; ALR_OPEN[tag] = true; openSheet('settings');
      return setTimeout(function () { var el = sheet.querySelector('[data-alr="' + tag + '"]'); if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 120);
    }
    if (tag === 'storm' || tag === 'snow' || tag === 'morning' || tag === 'wind') { TAB = 'more'; render(); openMeteo(); return loadMeteo(true); }
    if (tag === 'car') { openCost(); openSheet('car'); return costLoad().then(function () { if (sheet.dataset.view === 'car') renderCar(); }).catch(function () {}); }
    if (tag === 'depart' || tag === 'bell') return openLogs('doors');
    if (tag === 'armarr' || tag === 'guest') return go('alarm');
    if (/^heat|^ntrelay|^boiler/.test(tag)) return go('climate');
    go('home');
  }
  // Suppression d'une notification (ou de toutes) : on réécrit la liste gardée sur l'iPhone
  function notifsWrite(list) {
    NOTIFS = list; renderNotifs(); if (CFG && !busy()) render();
    if (!window.caches) return;
    caches.open('maison-notifs').then(function (c) { return c.put('./__notifs', new Response(JSON.stringify(list), { headers: { 'Content-Type': 'application/json' } })); }).catch(function () {});
  }
  // lignes « Reste à faire » enlevées par glissement (gardées sur l'iPhone ; le serveur les note pour nettoyer la liste)
  function todoHidden() { try { return JSON.parse(store.get('maison.todohide') || '[]'); } catch (e) { return []; } }
  function todoDelete(x) {
    var h = todoHidden(); if (h.indexOf(x) < 0) h.push(x); store.set('maison.todohide', JSON.stringify(h));
    api({ action: 'todo.done', text: x }).catch(function () {});
    var row = sheet.querySelector('.nf-sw.td[data-todo="' + x.replace(/["\\]/g, '\\$&') + '"]');
    if (row) { row.classList.add('gone'); setTimeout(renderSettings, 220); } else renderSettings();
  }
  function nfPriDis() { try { return JSON.parse(store.get('maison.nf.pridis') || '{}'); } catch (e) { return {}; } }
  function notifDelete(at) {
    var row = sheet.querySelector('.nf-sw[data-nfat="' + at + '"]'), ats = String(at).split(',');
    var dl = nfDel(); ats.forEach(function (x) { dl.push(+x); }); store.set('maison.notifs.del', JSON.stringify(dl.slice(-100)));
    var go = function () { notifsWrite(NOTIFS.filter(function (n) { return ats.indexOf(String(n.at)) < 0; })); };
    if (row) { row.classList.add('gone'); setTimeout(go, 220); } else go();
  }
  // Glisser une notification vers la gauche : un peu = bouton « Supprimer », loin = supprimée
  var nfDrag = null;
  // jour plus ancien choisi dans le calendrier (résumé ou enregistrements)
  sheet.addEventListener('change', function (e) {
    var inp = e.target; if (!inp || !inp.dataset || !inp.dataset.pickfor || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(inp.value)) return;
    if (inp.dataset.pickfor === 'data-sumday' && SUM) { SUM.date = inp.value; SUM.st = null; SUM.err = false; SUM.tries = 0; return loadSummary(false); }
    if (inp.dataset.pickfor === 'data-recday' && REC) { REC.date = inp.value; REC.list = null; REC.segs = null; return loadRec(); }
  });
  sheet.addEventListener('pointerdown', function (e) {
    var row = e.target.closest('.nf-sw'); if (!row || e.target.closest('.nf-del')) return;
    sheet.querySelectorAll('.nf-sw.open').forEach(function (r) { if (r !== row) { r.classList.remove('open'); r.querySelector('.lg').style.transform = ''; } });
    nfDrag = { row: row, x0: e.clientX, y0: e.clientY, dx: 0, on: false, base: row.classList.contains('open') ? -96 : 0 };
  });
  sheet.addEventListener('pointermove', function (e) {
    if (!nfDrag) return;
    var dx = e.clientX - nfDrag.x0, dy = e.clientY - nfDrag.y0;
    if (!nfDrag.on) { if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.3) nfDrag.on = true; else if (Math.abs(dy) > 12) { nfDrag = null; return; } else return; }
    nfDrag.dx = Math.min(0, Math.max(-nfDrag.row.offsetWidth, nfDrag.base + dx));
    nfDrag.row.classList.add('drag'); var lg = nfDrag.row.querySelector('.lg'); lg.style.transition = 'none'; lg.style.transform = 'translateX(' + nfDrag.dx + 'px)';
    nfDrag.row.classList.toggle('far', nfDrag.dx < -nfDrag.row.offsetWidth * 0.55);
  });
  function nfDragEnd() {
    if (!nfDrag) return; var d = nfDrag; nfDrag = null;
    if (!d.on) return;
    sheet._nfSwiped = Date.now(); setTimeout(function () { if (!d.row.classList.contains('open')) d.row.classList.remove('drag'); }, 220);
    var lg = d.row.querySelector('.lg'); lg.style.transition = '';
    if (d.dx < -d.row.offsetWidth * 0.55) {
      if (d.row.dataset.ptdel != null) { lg.style.transform = ''; d.row.classList.remove('open'); return ptSwipeDel(+d.row.dataset.ptdel); }
      if (d.row.dataset.pldel != null) { lg.style.transform = 'translateX(-112px)'; d.row.classList.add('open'); return; } // planning : jamais supprimé d'un seul geste
      lg.style.transform = 'translateX(-100%)'; return d.row.dataset.todo != null ? todoDelete(d.row.dataset.todo) : notifDelete(d.row.dataset.nfat);
    }
    if (d.dx < -48) { lg.style.transform = 'translateX(-96px)'; d.row.classList.add('open'); }
    else { lg.style.transform = ''; d.row.classList.remove('open'); }
  }
  sheet.addEventListener('pointerup', nfDragEnd);
  sheet.addEventListener('pointercancel', nfDragEnd);
  function renderNotifs() {
    var h = '<div class="sh-hd"><h2>Notifications</h2><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<p class="muted" style="margin:0 4px 6px">Les 30 dernières reçues sur cet iPhone. Touche une alerte pour voir le détail, glisse-la vers la gauche pour la supprimer.</p>' +
      (NOTIFS.length ? '<div class="nf-all"><button class="act" data-nfclear data-confirm><span>Tout effacer</span></button></div>' : '');
    if (!NOTIFS.length) h += '<p class="muted" style="margin:14px 4px">Aucune notification enregistrée pour l’instant. Les prochaines s’afficheront ici.</p>';
    var ICN = { garage: 'garage', water: 'drop', wateroff: 'drop', meteo: 'wind', smoke: 'flame', boiler: 'flame' }, cur = '';
    var p2 = function (x) { return (x < 10 ? '0' : '') + x; }, dsOf = function (t) { var dt = new Date(t); return dt.getFullYear() + '-' + p2(dt.getMonth() + 1) + '-' + p2(dt.getDate()) + ' ' + p2(dt.getHours()) + ':' + p2(dt.getMinutes()); };
    // « À traiter » : alertes prioritaires dont le problème dure encore (pas de message de retour à la normale depuis)
    var PRI = { alarm: 2, smoke: 2, water: 2, wateroff: 2, poolexo: 2, pool: 2, poolchem: 2, poolfrost: 2, health: 2, ntrelay: 2, boiler: 2, batt: 30, car: 30, depart: 1 };
    var okRe = /de nouveau|revenu|fin d|termin|ne sonne plus|rallum|✅|normale|toujours un invit/i, dis = nfPriDis(), pri = [], inPri = {};
    Object.keys(PRI).forEach(function (tg) {
      var L = NOTIFS.filter(function (n) { return n.tag === tg; }); if (!L.length) return;
      var last = L[L.length - 1]; if (okRe.test(last.title) || Date.now() - last.at > PRI[tg] * 86400000) return;
      var k = L.length - 1; while (k > 0 && !okRe.test(L[k - 1].title)) k--;
      var ep = L.slice(k), since = ep[0].at;
      // électrolyseur : on sait s'il est revenu, et depuis quand il est coupé
      if (tg === 'poolexo' && IQ && IQ.exo) { if (IQ.exo.online) return; if (IQ.exo.since) since = IQ.exo.since; }
      if (tg === 'smoke' && !smokeOn().length) return;
      // piles et capteurs : relevé du serveur plus récent que l'alerte ; s'il n'y a plus rien à changer, la carte s'en va toute seule
      if (tg === 'batt' && BATT && BATT.at > last.at) { if (!BATT.low.length) return; last = battLive(last); }
      if (dis[tg] && dis[tg] >= last.at) return; // « C'est noté » : caché jusqu'à la prochaine alerte de ce type
      ep.forEach(function (n) { inPri[n.at] = 1; });
      pri.push({ tg: tg, n: last, since: since, cnt: ep.length, ats: ep.map(function (n) { return n.at; }) });
    });
    if (pri.length) {
      h += '<div class="lbl nf-lbl">À traiter · ' + pri.length + '</div>';
      pri.sort(function (a, b) { return b.n.at - a.n.at; }).forEach(function (x) {
        var q = new Date(x.since), when = q.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }) + ' à ' + p2(q.getHours()) + 'h' + p2(q.getMinutes());
        h += '<div class="nf-pri"><div class="nf-pri-h"><b>' + esc(x.n.title) + '</b><span class="nf-badge">PRIORITAIRE</span></div>' +
          '<small>' + esc(x.n.body || '') + '</small>' +
          '<div class="nf-live">' + (x.tg === 'batt' ? (/vérifier/i.test(x.n.title) ? '● À vérifier' : '● À changer') : '● Toujours en cours · depuis le ' + esc(when) + ' (' + offDur(x.since) + ')') + '</div>' +
          '<div class="nf-pri-b"><button class="act" data-notif="' + esc(x.tg) + '">Voir</button><button class="act" data-nfpridis="' + esc(x.tg) + '|' + x.n.at + '">C’est noté</button></div></div>';
      });
    }
    // « Infos » : le reste, les alertes qui se répètent le même jour regroupées (×6)
    var rest = NOTIFS.filter(function (n) { return !inPri[n.at]; }).slice().reverse(), grp = [], gk = {};
    rest.forEach(function (n) {
      var d = dsOf(n.at).slice(0, 10), key = n.tag + '|' + d + '|' + (okRe.test(n.title) ? 1 : 0);
      if (n.tag && n.tag !== 'garage' && n.tag !== 'bell' && gk[key]) { gk[key].ats.push(n.at); return; }
      grp.push(gk[key] = { tag: n.tag, d: d, n: n, ats: [n.at] });
    });
    if (grp.length && pri.length) h += '<div class="lbl nf-lbl">Infos</div>';
    grp.forEach(function (g) {
      var n = g.n, ds = dsOf(n.at);
      var dl = dayLabel(ds); if (dl !== cur) { if (cur) h += '</div>'; h += '<div class="lday">' + esc(dl) + '</div><div class="card2 flat logs">'; cur = dl; }
      var bad = PRI[n.tag] && !okRe.test(n.title);
      var nw = n.at > NF_PREV;
      h += '<div class="nf-sw" data-nfat="' + g.ats.join(',') + '"><button class="nf-del" data-nfdel="' + g.ats.join(',') + '">Supprimer</button>' +
        '<button class="lg nf' + (bad ? ' bad' : ' ok') + (nw ? ' new' : '') + '" data-notif="' + esc(n.tag || '') + '"><span class="lt">' + esc(ds.slice(11)) + '</span><span class="li">' + icon(ICN[n.tag] || 'bell') + '</span>' +
        '<span><b>' + esc(n.title) + (g.ats.length > 1 ? ' <em class="nf-x">×' + g.ats.length + '</em>' : '') + (nw ? ' <em class="nf-new">Nouveau</em>' : '') + '</b><small>' + esc(n.body || '') + '</small></span></button></div>';
    });
    if (cur) h += '</div>';
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }

  // ---------- Onglet Accueil ----------
  function homeHTML() {
    var s = CFG.status, armed = alarmArmed();
    var n = s.people.filter(function (id) { var v = val(id); return v !== undefined && v !== '0'; }).length;
    var gate = STATES[CFG.dock.gate] || {}, gateOpen = gate.value !== undefined && gate.value !== '0';
    var openDoors = s.doors.filter(doorOpen).length;
    loadLogs('doors', true);
    var garOpen = GAR && GAR.state === 'open', garUnk = GAR && GAR.state === 'unknown';
    var closed = !openDoors && !gateOpen && !garOpen && !garUnk;
    var what = gateOpen ? 'Portail ouvert' : garOpen ? 'Garage ouvert' : garUnk && !openDoors ? 'Garage à vérifier' : openDoors + ' porte' + (openDoors > 1 ? 's' : '') + ' ouverte' + (openDoors > 1 ? 's' : '');
    var wl = (loadWater(false), waterLeak());
    var sm = smokeOn();
    var h = '<div class="status">' + (sm.length ? '<button class="bad" data-goto="alarm">🔥 Fumée : ' + esc(sm.map(function (x) { return x.name; }).join(', ')) + ' !</button>' : '') + (wl ? '<button class="bad" data-goto="more">💧 Fuite d’eau !</button>' : '') + '<button class="' + (closed ? 'ok' : 'bad') + '" data-logs="doors">● ' + (closed ? 'Tout est fermé' : what) + '</button>' +
      '<button class="' + (armed ? 'ok' : '') + '" data-logs="alarm">' + icon('shield') + (armed ? 'Alarme activée' : 'Alarme désactivée') + '</button>' +
      '<button data-logs="people">' + icon(n ? 'home' : 'leave') + (n ? n + ' personne' + (n > 1 ? 's' : '') : 'Personne') + '</button></div>';
    // Chauffage
    var r = ntCurrentRoom();
    if (r) {
      loadRoomHist(r.id);
      var sp = ntPend && String(ntPend.room) === String(r.id) ? ntPend.temp : r.setpoint, hp = freshHist(r.id);
      h += '<div class="hcard"><button class="hc-top" data-graph="' + esc(r.id) + '"><span>Chauffage · ' + esc(r.name) + '</span><span class="' + (roomHeat(r) ? 'heat' : 'mu') + '">' + icon('flame') + (roomHeat(r) ? 'Chauffe' : NT.boiler ? 'Chaudière en marche' : 'Au repos') + '</span></button>' +
        '<button class="hc-mid" data-graph="' + esc(r.id) + '"><div class="big">' + fmt(r.temp, 1) + '°<em id="ntsp">Consigne ' + fmt(sp, 1) + '°</em>' + planNext(r) + hcOut() + staleNote() + '</div>' +
        '<div class="hc-sp">' + spark(lastHours(livePts(hp, r), 6), { w: 180, h: 66, ref: sp, spLine: spHist(hp, r), hours: 2, axis: true, zoom: true }) + '</div></button>' + planStrip(r) + manualHTML(r) + presenceHTML() +
        '<div class="hc-plan"><span><b>' + esc(NT.schedule || 'Planning') + '</b> · ' + esc(planNext(r) && NT.slot.zone ? NT.slot.zone : schedWhen()) + '</span>' +
        '<span class="stp2"><button data-nt-step="-0.5" aria-label="Baisser">−</button><button data-nt-step="0.5" aria-label="Monter">+</button></span></div></div>';
    } else {
      h += '<div class="hcard"><div class="hc-top"><span>Chauffage</span><span class="mu">' + (ntErr ? 'Netatmo indisponible' : 'Connexion…') + '</span></div></div>';
    }
    // Accès rapide
    var sd = tuDev('sauna'), son = tuOn('sauna'), gar = STATES[CFG.dock.garage] || {};
    var tile = function (k, ic, name, st, on) {
      return '<button class="q' + (on ? ' on' : '') + (SLIDE && SLIDE.where === 'home' && SLIDE.key.indexOf(k) === 0 ? ' sel' : '') + '" data-qa="' + k + '"><span class="ic">' + icon(ic) + '</span>' + name + '<small>' + esc(st) + '</small></button>';
    };
    // Accès rapide : de vrais boutons, un seul appui (plus besoin de glisser)
    var qrow = function (ic, cls, name, st, ctl, sk) { return '<div class="qrow"><span class="ic ' + cls + '">' + icon(ic) + '</span><span class="qn"><b>' + name + '</b><small>' + esc(st) + '</small></span>' + ctl + '</div>' + (sk ? sk.map(function (k) { return slideHTML('q-' + k); }).join('') : ''); };
    var qbtn = function (k, label) { return '<button class="qbtn' + (qBusy[k] ? ' busy' : '') + '" data-qgo="' + k + '">' + (qBusy[k] ? 'Envoi…' : label) + '</button>'; };
    var qseg = function (k, on, cls) { return '<span class="seg2 qseg"><button class="' + (on ? 'on ' + cls : '') + '" data-qgo="' + k + '-on">ON</button><button class="' + (!on ? 'on' : '') + '" data-qgo="' + k + '-off">OFF</button></span>'; };
    var gst = GAR ? GAR.state : null;
    h += '<div class="lbl">Accès rapide</div><div class="qlist">' +
      qrow('gate', 'cool', 'Portail', gate.text || '—', qbtn('gate', /ouvert/i.test(gate.text || '') ? 'Fermer' : /ferm/i.test(gate.text || '') ? 'Ouvrir' : 'Actionner'), ['gate']) +
      qrow('garage', 'cool', 'Garage', gst === 'open' ? 'Ouverte' : gst === 'closed' ? 'Fermée' : GAR ? 'À vérifier' : '…', qbtn('garage', gst === 'open' ? 'Fermer' : gst === 'closed' ? 'Ouvrir' : 'Ouvrir / fermer'), ['garage']) +
      // même bouton partout : il dit ce qu'il va faire (Ouvrir / Fermer, Allumer / Éteindre, Activer / Désactiver)
      qrow('flame', son ? 'warm' : 'cool', 'Sauna', !sd ? '…' : son ? (sd.power > 50 ? 'Allumé · ' + watts(sd.power) : 'Allumé') : 'Éteint', qbtn(son ? 'sauna-off' : 'sauna-on', son ? 'Éteindre' : 'Allumer'), ['sauna-on']) +
      qrow('shield', armed ? 'okc' : 'cool', 'Alarme', armed ? 'Activée' : 'Désactivée', qbtn(armed ? 'alarm-off' : 'alarm-on', armed ? 'Désactiver' : 'Activer'), ['alarm-off']) +
      agQrow() + carQrow(qrow) + '</div>';
    // Favoris
    var salon = findRoom('salon'), lit = salon ? salon.items.filter(function (it) { return it.type === 'light' && isOn(it); }).length : 0;
    var shut = [], allRooms = [];
    CFG.groups.forEach(function (g) { g.rooms.forEach(function (rm) { allRooms.push(rm); rm.items.forEach(function (it) { if (it.type === 'shutter') shut.push(it); }); }); });
    var up = shut.filter(function (i) { return shutterPos(i.id) === 'up'; }).length;
    loadEnergyToday();
    // pH : électrolyseur iAquaLink uniquement (la sonde Ondilo n'est plus utilisée)
    var ex = IQ && IQ.exo, ph = ex && ex.ph != null ? ex.ph : null, water = ex && ex.water != null ? ex.water : num(3557562);
    var et = energyToday(), hi = new Date().getHours();
    h += '<div class="lbl">Favoris</div><div class="fav">' +
      '<button class="fv' + (lit ? ' lit' : '') + '" data-goroom="salon">' + icon('bulb') + '<b>Salon</b><small>' + (lit ? lit + ' lumière' + (lit > 1 ? 's' : '') + ' allumée' + (lit > 1 ? 's' : '') : 'Lumières éteintes') + '</small></button>' +
      '<button class="fv" data-goroom="volets">' + icon('blind') + '<b>Volets</b><small>' + (up === 0 ? 'Tous fermés' : up === shut.length ? 'Tous ouverts' : up + ' / ' + shut.length + ' ouverts') + '</small></button>' +
      '<button class="fv" data-goto="more"><span class="fv-hd"><b>Piscine</b><span class="mono">' + (water != null ? fmt(water, 0) + '°' : '') + '</span></span>' +
      '<span class="fv-big">pH ' + fmt(ph, 1) + '</span>' +
      '<small>' + (ph != null ? (ph >= 7.0 && ph <= 7.6 ? 'Idéal' : 'À surveiller') : '') + (ex && ex.swc != null ? ' · chloration ' + ex.swc + ' %' : '') + '</small></button>' +
      '<button class="fv" data-goto="more"><span class="fv-hd"><b>Énergie</b><span class="mono">' + (et ? fmt(et.total, 1) + ' kWh' : '') + '</span></span>' +
      (et ? miniBars(et.hours, { w: 140, h: 30, hi: hi }) : '<div class="spark-empty">Chargement…</div>') + '<small>piscine + sauna, aujourd\'hui</small></button>' +
      '</div>';
    return h;
  }
  function findRoom(id) { var f = null; CFG.groups.forEach(function (g) { g.rooms.forEach(function (r) { if (r.id === id) f = r; }); }); return f; }

  // Consigne manuelle : bien visible, avec un bouton pour revenir au planning
  // Planning des prochaines heures pour la pièce affichée (donné par le serveur : plage en cours puis changements)
  function planSeq(r) {
    var sl = NT && NT.slot, q = sl && sl.seq;
    if (!q || !q.length || !r || NT.mode === 'away' || NT.mode === 'hg' || r.mode === 'manual' || r.mode === 'max') return null;
    var age = sl.at ? Math.max(0, Math.round((Date.now() - sl.at) / 60000)) : 0; // minutes écoulées depuis la lecture
    return q.map(function (x) { return { d: Math.max(0, x.d - age), at: x.at, zone: x.zone, t: x.t ? x.t[r.id] : null }; })
      .filter(function (x, i) { return i === 0 || x.d > 0; });
  }
  // Netatmo ne donne plus l'état des pièces : on affiche le dernier relevé, en le disant
  function staleNote() {
    if (!NT || !NT.stale || !NT.at) return '';
    var d = new Date(NT.at);
    return '<em class="hc-stale">Netatmo ne répond pas · relevé de ' + String(d.getHours()).padStart(2, '0') + 'h' + String(d.getMinutes()).padStart(2, '0') + '</em>';
  }
  function planNext(r) {
    // la consigne ne vient pas du planning : on dit d'où elle vient
    if (NT && NT.mode === 'away') return '<span class="hc-next away">' + icon('leave') + 'Absent</span>';
    if (NT && NT.mode === 'hg') return '<span class="hc-next away">Mode Hors-gel</span>';
    var q = planSeq(r); if (!q || q.length < 2 || q[1].t == null) return '';
    return '<span class="hc-next">' + esc(q[1].at) + ' → ' + fmt(q[1].t, 1) + '°</span>';
  }
  function planStrip(r) {
    var q = planSeq(r); if (!q || q.length < 2) return '';
    var W = 12 * 60, segs = [], soon = q[1].d / W < 0.16, lab = '<span style="left:0">' + (soon ? esc(q[1].at) : 'maintenant') + '</span>', lastL = soon ? q[1].d / W : 0;
    for (var i = 0; i < q.length && q[i].d < W; i++) {
      var end = i + 1 < q.length ? Math.min(W, q[i + 1].d) : W, w = end - q[i].d; if (w <= 0) continue;
      var warm = q[i].t != null && q[i].t >= 19;
      segs.push('<i class="' + (warm ? 'w' : 'c') + '" style="flex:' + w + '">' + (w >= 80 ? (q[i].t != null ? fmt(q[i].t, 1) + '°' : '') + (w >= 170 && q[i].zone ? ' ' + esc(q[i].zone) : '') : '') + '</i>');
      if (i > 0 && q[i].d / W < 0.88 && q[i].d / W - lastL >= 0.16) lastL = q[i].d / W, lab += '<span style="left:' + (q[i].d / W * 100).toFixed(1) + '%">' + esc(q[i].at) + '</span>';
    }
    return '<div class="hc-strip"><div class="hs-bar">' + segs.join('') + '</div><div class="hs-lab">' + lab + '</div></div>';
  }
  function manualHTML(r) {
    if (!r || (r.mode !== 'manual' && r.mode !== 'max')) return '';
    return '<div class="manual"><span>' + icon('hand') + '<b>' + (r.mode === 'max' ? 'Boost' : 'Manuel') + ' ' + fmt(r.setpoint, 1) + '°</b>' +
      (r.end ? " jusqu'à " + hhmm(r.end) : '') + '</span><button data-nt-homeroom="' + esc(r.id) + '">' + icon('x') + 'Retirer</button></div>';
  }
  function resetRoom(id) {
    var rm = (NT.rooms || []).filter(function (x) { return String(x.id) === String(id); })[0];
    toast('Retour au planning…');
    return api({ action: 'nt.setpoint', room: id, mode: 'home' }).then(function (j) { NT = j; render(); toast((rm ? rm.name : 'Pièce') + ' : retour au planning'); })
      .catch(function () { toast('Netatmo ne répond pas, réessaie', true); });
  }

  // ---------- Graphique détaillé d'une pièce (comme l'appli Netatmo) ----------
  var GR = null; // { room, range, end, data, idx, loading }
  var GR_RANGES = [['6h', '6H', 6 * 3600], ['1d', '1J', 86400], ['1w', '1S', 7 * 86400], ['1m', '1M', 30 * 86400], ['1y', '1A', 365 * 86400]];
  function openGraph(room) { GR = { room: String(room), range: '1d', end: null, data: null, idx: null }; sheet.scrollTop = 0; openSheet('graph'); loadGraph(); }
  // Courbes déjà vues gardées sur l'iPhone : affichées tout de suite, puis mises à jour en arrière-plan
  var GRC = {}; try { GRC = JSON.parse(localStorage.getItem('maison-gr') || '{}') || {}; } catch (e) {}
  function grSave(k, j) {
    GRC[k] = { at: Date.now(), data: j };
    var ks = Object.keys(GRC).sort(function (x, y) { return GRC[y].at - GRC[x].at; });
    ks.slice(40).forEach(function (x) { delete GRC[x]; });
    try { localStorage.setItem('maison-gr', JSON.stringify(GRC)); } catch (e) {}
  }
  // Netatmo n'a pas donné le temps de marche de la chaudière : on garde les barres de chauffe déjà connues (même heure à 15 min près)
  function grKeepHeat(prev, j) {
    if (!j || !prev || !prev.rows) return j;
    // consigne absente de la nouvelle lecture (Netatmo l'oublie parfois) : on reprend celle de la lecture précédente
    if ((j.rows || []).length && j.rows.every(function (r) { return r[2] == null; })) {
      var osp = prev.rows.filter(function (r) { return r[2] != null; });
      if (osp.length) j.rows.forEach(function (r) { var best = null, bd = 1801; osp.forEach(function (o) { var dd = Math.abs(o[0] - r[0]); if (dd < bd) { bd = dd; best = o; } }); if (best) r[2] = best[2]; });
    }
    if (!j.heatMissing) return j;
    var old = prev.rows.filter(function (r) { return r[3] != null; });
    if (!old.length) return j;
    (j.rows || []).forEach(function (r) {
      var best = null, bd = 901; old.forEach(function (o) { var dd = Math.abs(o[0] - r[0]); if (dd < bd) { bd = dd; best = o; } });
      if (best) r[3] = best[3];
    });
    return j;
  }
  function loadGraph() {
    if (!GR) return; var g = GR, want = g.room + '|' + g.range + '|' + g.end, ck = g.end ? null : g.room + '|' + g.range;
    var c = ck && GRC[ck];
    // 6 h jamais vues : on les tire tout de suite de la courbe 24 h gardée (même précision, une mesure par demi-heure)
    if (!c && ck && g.range === '6h' && GRC[g.room + '|1d']) {
      var dd = GRC[g.room + '|1d'].data, b6 = dd.end - 6 * 3600;
      c = { at: 0, data: Object.assign({}, dd, { begin: b6, rows: (dd.rows || []).filter(function (r) { return r[0] >= b6 - 1800; }) }) };
    }
    g.data = c ? c.data : null; g.idx = null; g.error = false;
    g.loading = !(c && Date.now() - c.at < 120000); renderGraph();
    if (!g.loading) return grPrefetch(g.room); // vue il y a moins de 2 min : rien à redemander
    api({ action: 'nt.roomgraph', room: g.room, range: g.range, end: g.end || undefined }).then(function (j) {
      j = grKeepHeat(c && c.data, j);
      if (j.heatMissing && (GR.hr = (GR.hr || 0) + 1) <= 3) setTimeout(function () { if (GR && GR.room + '|' + GR.range + '|' + GR.end === want && !sheet.hidden) { if (ck && GRC[ck]) GRC[ck].at = 0; loadGraph(); } }, 35000); // nouvel essai dans 35 s
      if (ck) grSave(ck, j);
      grPrefetch(g.room);
      if (!GR || GR.room + '|' + GR.range + '|' + GR.end !== want) return;
      GR.data = j; GR.idx = null; GR.loading = false; renderGraph();
    }).catch(function () { if (GR) { GR.loading = false; GR.error = true; renderGraph(); } });
  }
  // Les autres périodes de la pièce ouverte (6H, 1J, 1S, 1M) se préchargent en arrière-plan, une à la fois
  var grPf = false;
  function grPrefetch(room) {
    if (grPf) return; grPf = true;
    var todo = ['6h', '1d', '1w', '1m'].filter(function (r) { var c = GRC[room + '|' + r]; return !c || Date.now() - c.at > 600000; });
    (function next() {
      var r = todo.shift(); if (!r || !GR || GR.room !== room) { grPf = false; return; }
      if (GR.range === r) return next();
      api({ action: 'nt.roomgraph', room: room, range: r }).then(function (j) { var pc = GRC[room + '|' + r]; grSave(room + '|' + r, grKeepHeat(pc && pc.data, j)); }).catch(function () {}).then(function () { setTimeout(next, 300); });
    })();
  }
  // Préchargement discret des courbes du jour de toutes les pièces (une à la fois)
  var grPre = false;
  function preloadGraphs() {
    if (grPre || !NT || !NT.rooms || document.hidden) return; grPre = true;
    var ids = NT.rooms.map(function (x) { return String(x.id); }).filter(function (id) { var c = GRC[id + '|1d']; return !c || Date.now() - c.at > 600000; });
    (function next() {
      var id = ids.shift(); if (!id) { grPre = false; return hlPreload(); }
      api({ action: 'nt.roomgraph', room: id, range: '1d' }).then(function (j) { var pc = GRC[id + '|1d']; grSave(id + '|1d', grKeepHeat(pc && pc.data, j)); var cr = ntCurrentRoom(); if (cr && String(cr.id) === id && !busy() && sheet.hidden) render(); }).catch(function () {}).then(function () { setTimeout(next, 300); });
    })();
  }
  // Courbe du moment : on ajoute la valeur en direct (celle de l'accueil) au bout de l'historique Netatmo, qui a souvent 30 à 60 min de retard
  function grLive(d) {
    if (!d || !GR || GR.end || !NT || !NT.rooms) return null;
    var rm = NT.rooms.filter(function (x) { return String(x.id) === GR.room; })[0];
    if (!rm || rm.temp == null) return null;
    var sp = ntPend && String(ntPend.room) === String(rm.id) ? ntPend.temp : rm.setpoint;
    return [Math.floor(Date.now() / 1000), rm.temp, sp, rm.power != null ? rm.power : null, 1, roomHeat(rm)];
  }
  function grRows(d) {
    var rows = d ? (d.rows || []).filter(function (r) { return r[1] != null; }) : [], lv = grLive(d);
    // relevés en direct du serveur (toutes les 4 min environ) entre le dernier point Netatmo et maintenant
    if (d && d.live && !GR.end) d.live.forEach(function (q) { if (q[1] != null && (!rows.length || q[0] > rows[rows.length - 1][0] + 60)) rows.push(q); });
    if (lv && (!rows.length || lv[0] > rows[rows.length - 1][0] + 60)) rows = rows.concat([lv]);
    return rows;
  }
  function grEnd(d) { var lv = grLive(d); return lv ? Math.max(d.end, lv[0]) : d.end; }
  // Une pièce chauffe si sa vanne le demande, ou si la chaudière tourne et qu'elle est sous sa consigne (comme l'appli Netatmo)
  function roomHeat(x) { return !!x && (x.heating || (!!NT && !!NT.boiler && x.temp != null && x.setpoint != null && x.temp < x.setpoint)); }
  // Temps de chauffe sur la période affichée : % de chauffe de chaque mesure × durée jusqu'à la mesure suivante
  function grHeatTime(d) {
    var rows = d ? (d.rows || []).filter(function (r) { return r[3] != null; }) : [];
    if (rows.length < 2) return null;
    var gaps = [], sec = 0;
    for (var i = 1; i < rows.length; i++) gaps.push(rows[i][0] - rows[i - 1][0]);
    var med = gaps.slice().sort(function (a, b) { return a - b; })[Math.floor(gaps.length / 2)];
    rows.forEach(function (r, i) { var g = i < gaps.length ? Math.min(gaps[i], med * 3) : med; sec += (r[3] || 0) / 100 * g; });
    return { sec: sec, span: rows[rows.length - 1][0] - rows[0][0] + med };
  }
  function durTxt(sec) { var m = Math.round(sec / 60), h = Math.floor(m / 60); return h ? h + ' h ' + String(m % 60).padStart(2, '0') : m + ' min'; }
  // ---------- Journal des chauffes d'une pièce (7 derniers jours, mesures Netatmo à la demi-heure) ----------
  var HL = null;
  // Cache sur l'iPhone : les jours passés ne changent plus, on ne redemande que les dernières 24 h
  function hlCache(room) { try { return JSON.parse(localStorage.getItem('maison-hl-' + room) || 'null'); } catch (e) { return null; } }
  function hlMerge(room, rows) {
    var c = hlCache(room) || { rows: [] }, all = {}, lim = Math.floor(Date.now() / 1000) - 8 * 86400;
    c.rows.concat(rows || []).forEach(function (r) { if (r[0] >= lim) all[r[0]] = r; });
    c = { at: Date.now(), from: c.from, rows: Object.keys(all).map(function (t) { return all[t]; }).sort(function (x, y) { return x[0] - y[0]; }) };
    try { localStorage.setItem('maison-hl-' + room, JSON.stringify(c)); } catch (e) {}
    return c;
  }
  // Met à jour le journal d'une pièce : 1 seule demande si le cache couvre déjà la semaine, sinon les jours manquants
  function hlRefresh(room, onStep) {
    var now = Math.floor(Date.now() / 1000), c = hlCache(room), first = c && c.rows.length ? c.rows[0][0] : now;
    var days = Math.min(7, Math.max(1, Math.ceil((first - (now - 7 * 86400)) / 86400) + 1)), k = 0;
    if (c && c.full && Date.now() - c.at < 20 * 3600000) days = 1;
    return new Promise(function (done) {
      (function next() {
        if (k >= days) { var cc = hlCache(room); if (cc && days > 1) { cc.full = true; try { localStorage.setItem('maison-hl-' + room, JSON.stringify(cc)); } catch (e) {} } return done(); }
        var end = k ? now - k * 86400 : undefined; k++;
        api({ action: 'nt.roomgraph', room: room, range: '1d', end: end }).then(function (j) {
          var cc = hlMerge(room, j.rows); if (days === 1 || k === days) { cc.full = true; try { localStorage.setItem('maison-hl-' + room, JSON.stringify(cc)); } catch (e) {} }
          if (onStep) onStep(cc.rows);
        }).catch(function () {}).then(function () { setTimeout(next, 150); });
      })();
    });
  }
  function openHeatLog() {
    if (!GR) return; var room = GR.room, c = hlCache(room);
    HL = { room: room, rows: c ? c.rows : null, loading: true }; sheet.scrollTop = 0; openSheet('heatlog');
    if (c && Date.now() - c.at < 120000) { HL.loading = false; return renderHeatLog(); } // vu il y a moins de 2 min : rien à redemander
    hlRefresh(room, function (rows) { if (HL && HL.room === room) { HL.rows = rows; renderHeatLog(); } }).then(function () { if (HL && HL.room === room) { HL.loading = false; renderHeatLog(); } });
  }
  function heatSessions(rows) {
    rows = (rows || []).filter(function (r) { return r[3] != null; });
    var out = [], cur = null;
    rows.forEach(function (r, i) {
      if (r[3] > 0) {
        if (!cur) cur = { start: r[0], sum: 0, n: 0, t0: r[1], tmax: r[1] };
        cur.sum += r[3]; cur.n++; if (r[1] != null && (cur.tmax == null || r[1] > cur.tmax)) cur.tmax = r[1];
        cur.last = r[0];
      } else if (cur) { cur.end = r[0]; if (r[1] != null && r[1] > cur.tmax) cur.tmax = r[1]; out.push(cur); cur = null; }
    });
    if (cur) { cur.end = null; cur.step = rows.length > 1 ? rows[rows.length - 1][0] - rows[rows.length - 2][0] : 1800; out.push(cur); }
    return out;
  }
  function hlTime(t) { var d = new Date(t * 1000); return String(d.getHours()).padStart(2, '0') + 'h' + String(d.getMinutes()).padStart(2, '0'); }
  // Graphique de montée en température d'une chauffe : mesures fines Netatmo (toutes les 10 min), gardées sur l'iPhone
  var HLF = {}; try { HLF = JSON.parse(localStorage.getItem('maison-hlf') || '{}') || {}; } catch (e) {}
  function hlWin(x, on) {
    var now = Date.now() / 1000, t0 = x.start, t1 = on ? now : (x.end || x.last + 1800);
    var a = Math.min(t0 - 3600, t1 - 2 * 3600), b = on ? now : Math.min(now, t1 + 3600);
    return { t0: t0, t1: t1, a: Math.floor(a), b: Math.floor(b), on: on };
  }
  function hlFine(room, x, w) {
    var k = room + '|' + x.start + '|' + (w.on ? 'on' : x.end), c = HLF[k];
    if (!c || (!c.busy && w.on && Date.now() - c.at > 180000)) {
      HLF[k] = { at: c ? c.at : 0, rows: c ? c.rows : null, busy: true };
      api({ action: 'nt.roomfine', room: room, begin: w.a, end: w.b }).then(function (j) {
        HLF[k] = { at: Date.now(), rows: (j.rows || []).filter(function (r) { return r[1] != null; }) };
        if (!w.on) { var ks = Object.keys(HLF).sort(function (p, q) { return HLF[q].at - HLF[p].at; }); ks.slice(30).forEach(function (z) { delete HLF[z]; }); try { localStorage.setItem('maison-hlf', JSON.stringify(HLF)); } catch (e) {} }
        if (HL && HL.open === x.start) renderHeatLog();
      }).catch(function () { HLF[k] = { at: Date.now() - 120000, rows: c ? c.rows : null }; });
    }
    return HLF[k].rows;
  }
  // valeur à l'instant t : température interpolée entre deux mesures, consigne en escalier
  function hlAt(rows, t) {
    var k = 0; while (k < rows.length - 1 && rows[k + 1][0] <= t) k++;
    var a = rows[k], b = rows[Math.min(k + 1, rows.length - 1)], f = b[0] > a[0] ? Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0]))) : 0;
    return { t: t, temp: a[1] + (b[1] - a[1]) * f, sp: a[2] };
  }
  function hlCurHTML(g, t) {
    if (t == null) return 'Glisse le doigt sur la courbe pour lire l’heure et la température';
    var v = hlAt(g.rows, t), heat = t >= g.t0 && t <= g.t1, gain = t >= g.t0 ? v.temp - g.start : null;
    return '<b>' + hlTime(t) + '</b><span class="t">' + fmt(v.temp, 1) + '°</span>' + (v.sp != null ? '<span class="sp">consigne ' + fmt(v.sp, 1) + '°</span>' : '') +
      (heat ? '<span class="h">chauffe</span>' : '') + (gain != null ? '<span class="g">' + (gain >= 0 ? '+' : '') + fmt(gain, 1) + '° depuis l’allumage</span>' : '');
  }
  function hlGraph(x, on, rm) {
    var w = hlWin(x, on), fine = hlFine(HL.room, x, w);
    var rows = (fine && fine.length >= 2 ? fine : (HL.rows || [])).filter(function (r) { return r[0] >= w.a - 60 && r[0] <= w.b + 60 && r[1] != null; });
    if (on && rm && rm.temp != null && (!rows.length || Date.now() / 1000 - rows[rows.length - 1][0] > 300)) rows = rows.concat([[Math.floor(Date.now() / 1000), rm.temp, rm.setpoint]]);
    if (rows.length < 2) return '<div class="hl-g"><p class="muted">' + (fine ? 'Pas assez de mesures pour cette chauffe.' : 'Lecture des mesures…') + '</p></div>';
    var W = 340, H = 190, L = 36, R = 12, P = 8, T = 14, B = 24, x0 = rows[0][0], x1 = rows[rows.length - 1][0];
    var vs = []; rows.forEach(function (r) { vs.push(r[1]); if (r[2] != null) vs.push(r[2]); });
    var lo = Math.floor(Math.min.apply(null, vs) * 2) / 2 - 0.5, hi = Math.ceil(Math.max.apply(null, vs) * 2) / 2 + 0.5;
    var X = function (t) { return L + P + (t - x0) / Math.max(1, x1 - x0) * (W - L - R - 2 * P); }, Y = function (v) { return T + (1 - (v - lo) / (hi - lo)) * (H - T - B); };
    var st = rows.filter(function (r) { return r[0] >= w.t0 - 300; })[0] || rows[0];
    HL.gr = { rows: rows, x0: x0, x1: x1, W: W, L: L + P, R: R + P, t0: w.t0, t1: w.t1, start: st[1], X: X, Y: Y };
    var s = '<svg class="gsvg hl-svg" viewBox="0 0 ' + W + ' ' + H + '" data-hlsvg>';
    var za = Math.max(x0, w.t0), zb = Math.min(x1, w.t1);
    if (zb > za) s += '<rect x="' + X(za).toFixed(1) + '" y="' + T + '" width="' + (X(zb) - X(za)).toFixed(1) + '" height="' + (H - T - B) + '" class="hl-zone"/>';
    var stp = hi - lo > 3 ? 1 : 0.5;
    for (var v = Math.ceil(lo / stp) * stp; v <= hi + 1e-6; v += stp) s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(v).toFixed(1) + '" y2="' + Y(v).toFixed(1) + '" class="g-grid"/><text x="' + (L - 6) + '" y="' + (Y(v) + 3.5).toFixed(1) + '" class="g-yl" text-anchor="end">' + fmt(v, v % 1 ? 1 : 0) + '°</text>';
    // heures : toutes les 30 min si la période est courte, sinon toutes les heures ou 2 h
    var span = x1 - x0, every = span <= 3 * 3600 ? 1800 : span <= 7 * 3600 ? 3600 : 7200, hh = Math.ceil(x0 / every) * every;
    for (var tt = hh; tt <= x1; tt += every) { var xx = X(tt); if (xx < L + 14 || xx > W - R - 14) continue; s += '<line x1="' + xx.toFixed(1) + '" x2="' + xx.toFixed(1) + '" y1="' + (H - B) + '" y2="' + (H - B + 4) + '" class="g-grid"/><text x="' + xx.toFixed(1) + '" y="' + (H - 6) + '" class="g-xl" text-anchor="middle">' + (new Date(tt * 1000).getMinutes() ? hlTime(tt) : String(new Date(tt * 1000).getHours()).padStart(2, '0') + 'h') + '</text>'; }
    var sp = rows.filter(function (r) { return r[2] != null; });
    if (sp.length) { var dp = 'M' + X(sp[0][0]).toFixed(1) + ' ' + Y(sp[0][2]).toFixed(1); for (var i = 1; i < sp.length; i++) dp += ' H' + X(sp[i][0]).toFixed(1) + ' V' + Y(sp[i][2]).toFixed(1); s += '<path d="' + dp + ' H' + X(x1).toFixed(1) + '" class="g-sp" stroke-dasharray="5 4"/>'; }
    s += '<path d="' + rows.map(function (r, k) { return (k ? 'L' : 'M') + X(r[0]).toFixed(1) + ' ' + Y(r[1]).toFixed(1); }).join(' ') + '" class="g-t"/>';
    // curseur : toujours présent, masqué tant qu'on n'a pas touché la courbe (déplacé sans redessiner la page)
    var gt = HL.gt != null ? Math.max(x0, Math.min(x1, HL.gt)) : null, cv = gt != null ? hlAt(rows, gt) : null, hid = gt == null ? ' style="display:none"' : '';
    s += '<g class="hl-cg"' + hid + '><line class="g-cur hl-cl" x1="' + (gt != null ? X(gt) : 0).toFixed(1) + '" x2="' + (gt != null ? X(gt) : 0).toFixed(1) + '" y1="' + (T - 6) + '" y2="' + (H - B) + '"/>' +
      '<circle class="g-dsp hl-cs" r="4.5" cx="' + (gt != null ? X(gt) : 0).toFixed(1) + '" cy="' + (cv && cv.sp != null ? Y(cv.sp) : -20).toFixed(1) + '"/>' +
      '<circle class="g-dt hl-ct" r="6" cx="' + (gt != null ? X(gt) : 0).toFixed(1) + '" cy="' + (cv ? Y(cv.temp) : 0).toFixed(1) + '"/></g>';
    s += '</svg>';
    var head = '<div class="hl-cur' + (gt == null ? ' hint' : '') + '" data-hlcur>' + hlCurHTML(HL.gr, gt) + '</div>';
    // rythme de montée pendant la chauffe
    var inn = rows.filter(function (r) { return r[0] >= w.t0 - 300 && r[0] <= w.t1 + 300; }), txt = '';
    if (inn.length >= 2) {
      var f = inn[0], l = inn[inn.length - 1], dh = (l[0] - f[0]) / 3600, gain = l[1] - f[1], best = null, win = Math.min(3, inn.length - 1);
      // montée la plus rapide sur environ 30 min (lisse les petites variations du capteur)
      for (var k = win; k < inn.length; k++) { var g = (inn[k][1] - inn[k - win][1]) / Math.max(0.25, (inn[k][0] - inn[k - win][0]) / 3600); if (!best || g > best.g) best = { g: g, a: inn[k - win][0], b: inn[k][0] }; }
      txt = '<div class="hl-rate"><div><b>' + (gain >= 0 ? '+' : '') + fmt(gain, 1) + '°</b><small>en ' + durTxt(l[0] - f[0]) + '</small></div>' +
        '<div><b>' + (dh > 0 ? (gain >= 0 ? '+' : '') + fmt(gain / dh, 1) + '°' : '—') + '</b><small>par heure en moyenne</small></div>' +
        (best && best.g > 0 ? '<div><b>+' + fmt(best.g, 1) + '°</b><small>par heure au plus vite (' + hlTime(best.a) + '–' + hlTime(best.b) + ')</small></div>' : '<div><b>—</b><small>pas de vraie montée</small></div>') + '</div>';
      var op2 = outGet(outRange(w.t0 - 3600, w.t1), function () { if (HL && HL.open === x.start) renderHeatLog(); }), od = (op2 || []).filter(function (p) { return p[0] >= w.t0 - 3600 && p[0] <= w.t1 + 1800; });
      if (od.length) { var m = 0; od.forEach(function (p) { m += p[1]; }); txt += '<p class="hl-out">Dehors pendant la chauffe : ' + fmt(m / od.length, 1) + '° en moyenne</p>'; }
    }
    return '<div class="hl-g">' + head + s + '<div class="hl-leg"><span><i class="t"></i>Pièce</span><span><i class="sp"></i>Consigne</span><span><i class="z"></i>Chauffe</span></div>' + txt + '</div>';
  }
  function renderHeatLog() {
    if (!HL) return;
    var rm = NT && (NT.rooms || []).filter(function (x) { return String(x.id) === HL.room; })[0];
    var h = '<div class="sh-hd"><button class="back" data-hlback>' + icon('down') + 'Graphique</button><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<h2 class="hl-t">Chauffe · ' + esc(rm ? rm.name : 'Pièce') + '</h2><p class="muted hl-s">Allumages et arrêts des 7 derniers jours, à la demi-heure près' + (HL.loading ? ' · lecture en cours…' : '') + '</p>';
    var ss = heatSessions(HL.rows), live = rm && roomHeat(rm), now = Date.now() / 1000;
    if (!HL.rows) h += '<p class="muted">Lecture de l’historique Netatmo…</p>';
    // chauffe en direct pas encore dans l'historique Netatmo (transmis avec environ 1 h de retard)
    if (live && HL.rows && !ss.some(function (x) { return !x.end; })) {
      h += '<div class="hl-dh"><span>En ce moment</span><span>chauffe en cours</span></div><div class="hl-card"><div class="hl-row hl-live"><div class="hl-tl"><i class="live"></i></div><div class="hl-tx">' +
        '<div><b class="lv">Chauffe en cours</b>' + (rm && rm.temp != null ? ' <em>' + fmt(rm.temp, 1) + '° → consigne ' + fmt(rm.setpoint, 1) + '°</em>' : '') + '</div>' +
        (rm && rm.heatSince ? '<div class="hl-mid"><span>Allumage ' + (rm.heatApprox ? 'au plus tard ' : '') + 'à <b>' + hlTime(rm.heatSince / 1000) + '</b> (vu en direct) · depuis ' + durTxt(now - rm.heatSince / 1000) +
          (rm.heatT0 != null && rm.temp != null ? ' · de ' + fmt(rm.heatT0, 1) + '° à ' + fmt(rm.temp, 1) + '°' : '') + '. Le détail arrivera avec l’historique Netatmo (30 à 60 min de retard).</span></div>'
          : '<div class="hl-mid">L’heure d’allumage exacte apparaîtra ici d’ici une heure environ : Netatmo transmet son historique avec du retard.</div>') + '</div></div></div>';
    }
    else if (!ss.length) h += '<p class="muted">Aucune chauffe enregistrée sur cette période.</p>';
    // chauffes terminées vues en direct par le serveur, que l'historique Netatmo (30 à 60 min de retard) n'a pas encore
    // (affichée tant que l'historique Netatmo n'a pas de chauffe au même moment)
    var hist = ss.slice();
    ((rm && rm.heatRecent) || []).forEach(function (q) {
      var a0 = q[0] / 1000, a1 = q[1] / 1000;
      if (!hist.some(function (x) { return x.start <= a1 && (x.end || x.last + 1800) >= a0; })) ss.push({ start: Math.round(q[0] / 1000), end: Math.round(q[1] / 1000), live: true, approx: !!q[4], t0: q[2], tmax: q[3], sum: 0, n: 0 });
    });
    ss.sort(function (a, b) { return a.start - b.start; });
    var byDay = {}, order = [];
    ss.slice().reverse().forEach(function (x) {
      var d = new Date(x.start * 1000), p2 = function (v) { return (v < 10 ? '0' : '') + v; };
      var key = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' 12:00';
      if (!byDay[key]) { byDay[key] = []; order.push(key); } byDay[key].push(x);
    });
    order.forEach(function (key) {
      var list = byDay[key], tot = 0;
      list.forEach(function (x) { if (!x.end && !live) x.end = x.last + (x.step || 1800); x.dur = ((x.end || now) - x.start); tot += x.dur; });
      h += '<div class="hl-dh"><span>' + esc(dayLabel(key)) + '</span><span>' + list.length + ' chauffe' + (list.length > 1 ? 's' : '') + ' · ' + durTxt(tot) + '</span></div><div class="hl-card">';
      list.forEach(function (x) {
        var on = !x.end && live, avg = x.n ? Math.round(x.sum / x.n) : null;
        var tEnd = on && rm ? Math.max(rm.temp, x.tmax) : x.tmax, gain = x.t0 != null && tEnd != null && tEnd - x.t0 >= 0.1 ? ' · de ' + fmt(x.t0, 1) + '° à ' + fmt(tEnd, 1) + '°' : '';
        var op = HL.open === x.start;
        h += '<div class="hl-row' + (op ? ' op' : '') + '" data-hls="' + x.start + '" role="button" tabindex="0" aria-expanded="' + op + '"><div class="hl-tl"><i class="on"></i><span></span><i class="' + (on ? 'live' : 'off') + '"></i></div><div class="hl-tx">' +
          '<div><b>' + hlTime(x.start) + '</b> <em>allumage</em></div>' +
          '<div class="hl-mid">' + icon('flame') + durTxt(x.dur) + (x.live ? ' · vu en direct' : ' · ' + avg + ' % en moyenne') + gain + '</div>' +
          '<div>' + (on ? '<b class="lv">en cours</b>' : '<b>' + (x.end ? hlTime(x.end) : '—') + '</b> <em>arrêt</em>') + '</div></div>' +
          '<span class="hl-chev">' + icon('down') + '</span></div>' + (op ? hlGraph(x, on, rm) : '');
      });
      h += '</div>';
    });
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }
  // Journal des chauffes préchargé en arrière-plan (une pièce à la fois, au plus toutes les 15 min)
  var hlPre = false;
  function hlPreload() {
    if (hlPre || !NT || !NT.rooms || document.hidden) return; hlPre = true;
    var ids = NT.rooms.map(function (x) { return String(x.id); }).filter(function (id) { var c = hlCache(id); return !c || Date.now() - c.at > 900000; });
    (function next() { var id = ids.shift(); if (!id || document.hidden) { hlPre = false; return; } hlRefresh(id).then(function () { setTimeout(next, 400); }); })();
  }
  function graphSVG(d, idx) {
    if (!d) return '<p class="muted">Chargement…</p>';
    var rows = grRows(d);
    if (rows.length < 2) return '<div class="spark-empty">Pas de mesures sur cette période.</div>';
    var W = 340, H = 245, L = 30, R = 8, T = 16, B = 20, x0 = d.begin, x1 = grEnd(d);
    var temps = [], sps = [];
    rows.forEach(function (r) { temps.push(r[1]); if (r[2] != null) sps.push(r[2]); });
    var lo = Math.floor(Math.min.apply(null, temps.concat(sps)) - 0.5), hi = Math.ceil(Math.max.apply(null, temps.concat(sps)) + 0.5);
    if (hi - lo < 4) { hi = lo + 4; }
    var bandH = (H - T - B) * 0.28, X = function (t) { return L + (t - x0) / (x1 - x0) * (W - L - R); }, Y = function (v) { return T + (1 - (v - lo) / (hi - lo)) * (H - T - B); };
    var s = '<svg class="gsvg" viewBox="0 0 ' + W + ' ' + H + '" data-gsvg>';
    for (var v = lo; v <= hi; v++) s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(v).toFixed(1) + '" y2="' + Y(v).toFixed(1) + '" class="g-grid"/><text x="' + (L - 6) + '" y="' + (Y(v) + 3).toFixed(1) + '" class="g-yl" text-anchor="end">' + v + '</text>';
    // % de chauffe (barres orange en bas)
    var step = rows.length > 1 ? (X(rows[1][0]) - X(rows[0][0])) : 6, bw = Math.max(1.5, step * 0.6);
    rows.forEach(function (r) { if (r[3] > 0) { var hh = r[3] / 100 * bandH; s += '<rect x="' + (X(r[0]) - bw / 2).toFixed(1) + '" y="' + (H - B - hh).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + hh.toFixed(1) + '" rx="1" class="g-heat"/>'; } });
    // chauffe en cours (état en direct) : Netatmo transmet son historique avec ~1 h de retard, on montre donc la période depuis la dernière mesure
    // relevés en direct (toutes les 4 min environ) : bande orange claire sur chaque intervalle où la pièce chauffait
    // (les intervalles qui se suivent forment une seule bande, au moins 2 px de large pour rester visible)
    var spans = [];
    rows.forEach(function (r, i) {
      if (!i || !r[4] || !r[5]) return;
      var a0 = rows[i - 1][4] ? rows[i - 1][0] : Math.max(rows[i - 1][0], r[0] - 300), lst = spans[spans.length - 1];
      if (lst && lst[1] >= a0 - 1) lst[1] = r[0]; else spans.push([a0, r[0]]);
    });
    spans.forEach(function (sp2) { var xa = X(sp2[0]), w0 = Math.max(2, X(sp2[1]) - xa);
      s += '<rect x="' + xa.toFixed(1) + '" y="' + (H - B - bandH * 0.85).toFixed(1) + '" width="' + w0.toFixed(1) + '" height="' + (bandH * 0.85).toFixed(1) + '" class="g-heatlive"/>'; });
    // consigne (escalier rouge)
    var sp = rows.filter(function (r) { return r[2] != null; });
    if (sp.length) {
      var dp = 'M' + X(sp[0][0]).toFixed(1) + ' ' + Y(sp[0][2]).toFixed(1);
      for (var i = 1; i < sp.length; i++) dp += ' H' + X(sp[i][0]).toFixed(1) + ' V' + Y(sp[i][2]).toFixed(1);
      s += '<path d="' + dp + '" class="g-sp"/>';
    }
    // température (courbe bleue)
    var dt = rows.map(function (r, i) { return (i ? 'L' : 'M') + X(r[0]).toFixed(1) + ' ' + Y(r[1]).toFixed(1); }).join(' ');
    s += '<path d="' + dt + '" class="g-t"/>';
    // axe des temps
    var span = x1 - x0, per = d.end - x0, ticks = per <= 6 * 3600 ? 6 : per <= 86400 ? 6 : per <= 8 * 86400 ? 7 : per <= 31 * 86400 ? 5 : 6;
    for (var k = 0; k <= ticks; k++) {
      var t = x0 + span * k / ticks, dd = new Date(t * 1000), lab;
      if (per <= 86400) lab = String(dd.getHours()).padStart(2, '0') + 'h';
      else if (per <= 8 * 86400) lab = dd.toLocaleDateString('fr-FR', { weekday: 'short' }).replace('.', '');
      else if (per <= 31 * 86400) lab = dd.getDate() + '/' + (dd.getMonth() + 1);
      else lab = dd.toLocaleDateString('fr-FR', { month: 'short' }).replace('.', '');
      s += '<text x="' + X(t).toFixed(1) + '" y="' + (H - 6) + '" class="g-xl" text-anchor="' + (k === 0 ? 'start' : k === ticks ? 'end' : 'middle') + '">' + lab + '</text>';
    }
    // curseur
    var c = rows[idx == null ? rows.length - 1 : idx];
    if (c) {
      s += '<line x1="' + X(c[0]).toFixed(1) + '" x2="' + X(c[0]).toFixed(1) + '" y1="' + (T - 10) + '" y2="' + (H - B) + '" class="g-cur"/>';
      s += '<text x="' + X(c[0]).toFixed(1) + '" y="' + (T - 10) + '" class="g-xl" text-anchor="' + (X(c[0]) > W - 40 ? 'end' : 'middle') + '">' + (c[4] ? 'Maintenant' : new Date(c[0] * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })) + '</text>';
      if (c[2] != null) s += '<circle cx="' + X(c[0]).toFixed(1) + '" cy="' + Y(c[2]).toFixed(1) + '" r="5" class="g-dsp"/>';
      s += '<circle cx="' + X(c[0]).toFixed(1) + '" cy="' + Y(c[1]).toFixed(1) + '" r="5" class="g-dt"/>';
    }
    return s + '</svg>';
  }
  function renderGraph() {
    if (!GR) return;
    var rm = NT && (NT.rooms || []).filter(function (x) { return String(x.id) === GR.room; })[0];
    var h = '<div class="sh-hd"><h2>' + esc(rm ? rm.name : 'Pièce') + '</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    h += '<div class="en-tabs g5">' + GR_RANGES.map(function (r) { return '<button class="' + (GR.range === r[0] ? 'on' : '') + '" data-grange="' + r[0] + '">' + r[1] + '</button>'; }).join('') + '</div>';
    var span = GR_RANGES.filter(function (r) { return r[0] === GR.range; })[0][2], endT = GR.end || Math.floor(Date.now() / 1000), begT = endT - span;
    var fmtD = function (t) { return new Date(t * 1000).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: span > 86400 * 40 ? 'numeric' : undefined }); };
    h += '<div class="gnav"><button data-gstep="-1" aria-label="Période précédente">' + icon('down') + '</button><span>' + (span <= 86400 ? fmtD(endT) : fmtD(begT) + ' – ' + fmtD(endT)) + '</span>' +
      '<button data-gstep="1" aria-label="Période suivante"' + (GR.end ? '' : ' disabled') + '>' + icon('down') + '</button></div>';
    var d = GR.data, rows = grRows(d), c = rows.length ? rows[GR.idx == null ? rows.length - 1 : GR.idx] : null;
    var heatOn = c ? (c[4] ? !!c[5] || c[3] > 0 : c[3] > 0) : false;
    h += '<div class="gtiles">' +
      '<div class="gtile"><svg class="gti" style="color:#5B8CFF"><use href="#thermo"/></svg><b>' + (c ? fmt(c[1], 1) + '°' : '—') + '</b><small>Pièce</small></div>' +
      '<div class="gtile"><svg class="gti" viewBox="0 0 24 24" style="color:#FF7A7A" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></svg><b>' + (c && c[2] != null ? fmt(c[2], 1) + '°' : '—') + '</b><small>Consigne</small></div>' +
      '<button class="gtile w' + (heatOn ? ' on' : '') + '" data-heatlog><svg class="gti"><use href="#flame"/></svg><b>' + (c ? (heatOn ? 'Chauffe' : 'Repos') : '—') + '</b><small>' + (c && !c[4] && c[3] > 0 ? 'Chauffage ' + c[3] + ' %' : 'Chauffage') + ' ›</small></button>' +
      (function () {
        // curseur posé sur un moment passé : la température dehors à ce moment-là ; sinon la météo en direct
        loadMeteo(false); var n = METEO && METEO.now, o = null;
        if (c && GR.idx != null && !c[4] && d) { var rg = outRange(d.begin, grEnd(d)), oc = OUTH[rg.from + '|' + rg.to]; o = oc && outAt(oc.pts, c[0]); if (o && Math.abs(o[0] - c[0]) > (grEnd(d) - d.begin) / 20 + 3600) o = null; }
        if (o) return '<div class="gtile"><svg class="gti" style="color:#F4B860"><use href="#thermo"/></svg><b>' + fmt(o[1], 1) + '°</b><small>Dehors</small></div>';
        return '<div class="gtile"><span class="gti">' + (n && n.t != null ? wIcon(n.code, n.day, 20) : '') + '</span><b>' + (n && n.t != null ? fmt(n.t, 1) + '°' : '—') + '</b><small>Dehors</small></div>'; })() + '</div>';
    h += '<div class="gwrap">' + (GR.loading && !d ? '<p class="muted">Chargement…</p>' : GR.error && !d ? '<p class="muted">Netatmo ne répond pas, réessaie.</p>' : graphSVG(d, GR.idx) + outBandSVG(d, GR.idx)) + '</div>';
    var ht = d && grHeatTime(d), per = { '6h': 'ces 6 heures', '1d': 'ces 24 heures', '1w': 'cette semaine', '1m': 'ce mois-ci', '1y': 'cette année' }[GR.range];
    if (GR.end) per = 'cette période';
    // Résumé de la période : chauffe à gauche, température moyenne de la pièce à droite
    var tr = d ? (d.rows || []).filter(function (r) { return r[1] != null; }) : [], tm = null;
    if (tr.length) {
      var sT = 0, sS = 0, nS = 0, mn = Infinity, mx = -Infinity;
      tr.forEach(function (r) { sT += r[1]; if (r[1] < mn) mn = r[1]; if (r[1] > mx) mx = r[1]; if (r[2] != null) { sS += r[2]; nS++; } });
      tm = { avg: sT / tr.length, sp: nS ? sS / nS : null, min: mn, max: mx };
    }
    if (ht || tm) {
      var days = ht ? ht.span / 86400 : 0, perS = { '6h': 'sur 6 heures', '1d': 'sur 24 heures', '1w': 'sur la semaine', '1m': 'sur le mois', '1y': 'sur l’année' }[GR.range] || 'sur la période';
      // période glissante : on précise depuis quand (différent de « aujourd'hui depuis minuit » dans l'indice)
      if (!GR.end && (GR.range === '1d' || GR.range === '6h')) { var sinceT = new Date(Date.now() - (GR.range === '1d' ? 86400000 : 21600000)); perS = 'depuis ' + (GR.range === '1d' ? 'hier ' : '') + String(sinceT.getHours()).padStart(2, '0') + 'h' + String(sinceT.getMinutes()).padStart(2, '0'); }
      h += '<div class="gsum">' +
        '<div class="gs h"><div class="gsh">' + icon('flame') + 'Chauffe</div><b>' + (ht ? durTxt(ht.sec) : '—') + '</b><small>' + (ht ? Math.round(ht.sec / ht.span * 100) + ' % du temps' : 'pas de mesure') + '</small>' +
          '<div class="gsm"><span>' + (days >= 2 ? durTxt(ht.sec / days) + ' par jour' : perS) + '</span></div></div>' +
        '<div class="gs t"><div class="gsh"><svg class="i"><use href="#thermo"/></svg>Température moy.</div><b>' + (tm ? fmt(tm.avg, 1) + '°' : '—') + '</b><small>' + (tm && tm.sp != null ? 'consigne moyenne ' + fmt(tm.sp, 1) + '°' : perS) + '</small>' +
          '<div class="gsm"><span>' + (tm ? 'min ' + fmt(tm.min, 1) + '°' : '') + '</span><span>' + (tm ? 'max ' + fmt(tm.max, 1) + '°' : '') + '</span></div></div></div>';
      if (rm && rm.therm) h += hidxHTML(rm);
    }
    if (NT && NT.rooms) h += '<div class="rchips gch">' + NT.rooms.map(function (x) { return '<button class="rchip' + (String(x.id) === GR.room ? ' on' : '') + '" data-groom="' + esc(x.id) + '">' + esc(x.name) + '</button>'; }).join('') + '</div>';
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }
  // Indice chauffage : coût du gaz de la période ramené à l'écart de température dedans / dehors et au nombre de jours
  // (un jour froid coûte forcément plus cher : l'indice permet de comparer des jours et des réglages différents)
  var IDX_OPEN = false, costCfgAsk = 0;
  function heatIndexHTML(d, ht, tm) {
    var C = null; try { C = (JSON.parse(localStorage.getItem('maison-cost') || 'null') || {}).cfg; } catch (e) {}
    if (!C && Date.now() - costCfgAsk > 60000) { costCfgAsk = Date.now(); api({ action: 'cost' }).then(function (j) { try { localStorage.setItem('maison-cost', JSON.stringify(j)); } catch (e) {} if (GR) renderGraph(); }).catch(function () {}); }
    // même source que la bande « Dehors » du graphique
    var x0 = d.begin, x1 = grEnd(d), so = 0;
    var op = ((x1 - x0 > 40 * 86400 ? outGet(outRange(x0, x1)) : outsGet(x0, x1)) || []).filter(function (p) { return p[0] >= x0 && p[0] <= x1; });
    op.forEach(function (p) { so += p[1]; });
    var out = op.length ? so / op.length : null, days = ht.span / 86400;
    if (!C || out == null || days <= 0) return '';
    var kwh = ht.sec / 3600 * (C.kw || 12.9), eur = kwh * (C.gasPrice || 0.13), gap = Math.max(1, tm.avg - out), idx = eur / days / gap;
    var flow = FLOW && FLOW.log && FLOW.log.length ? FLOW.log[FLOW.log.length - 1].t : null;
    return '<div class="card2 hidx"><div class="gsh">' + icon('bolt') + 'Indice chauffage</div>' +
      '<b class="mono">' + fmt(idx, 2) + ' €</b><small>par degré d’écart et par jour</small>' +
      '<div class="gsm"><span>Gaz estimé ' + fmt(eur, 2) + ' €' + (days >= 2 ? ' (' + fmt(eur / days, 2) + ' €/jour)' : '') + '</span><span>écart ' + fmt(gap, 1) + '°</span></div>' +
      (flow ? '<div class="gsm"><span>Eau chaudière ' + flow + '°</span><span>' + fmt(kwh, 0) + ' kWh</span></div>' : '') +
      '<details class="nq"' + (IDX_OPEN ? ' open' : '') + ' data-idxinfo><summary><span class="nq-i">i</span>Ce que représente l’indice</summary><p class="note-q nq-in">' +
      'C’est le coût du gaz pour chauffer d’un degré l’écart entre la maison et l’extérieur, pendant une journée. ' +
      'Exemple : un indice de 0,90 € avec 20° d’écart (20° dedans, 0° dehors) donne 18 € de gaz ce jour-là. ' +
      'Comme il tient compte du froid dehors, on peut comparer des jours différents : plus l’indice est bas, plus le chauffage est économe. ' +
      'Il sert à trouver le meilleur réglage (température de l’eau de la chaudière, consignes) : change un réglage, attends quelques jours, compare l’indice. ' +
      'Pour l’instant le gaz est estimé (heures de chauffe × ' + fmt(C.kw || 12.9, 1) + ' kW × ' + fmt(C.gasPrice, 4) + ' €/kWh) ; il sera exact quand le compteur Gazpar sera relié.</p></details></div>';
  }
  // ---------- Historique de l'indice chauffage : barres par jour / semaine / mois, températures moyennes pièce et dehors ----------
  // Indice = gaz estimé (heures de chauffe × kW × prix du gaz à cette date) ÷ jours ÷ écart moyen (pièce − dehors)
  var HX = { mode: 'day', sel: null, busy: false }, HXD = {};
  try { HXD = JSON.parse(localStorage.getItem('maison-hidx') || '{}') || {}; } catch (e) {}
  function hidxLoad(room) {
    var c = HXD[room]; if (HX.busy || (c && Date.now() - c.at < 300000)) return; // 5 min : le jour en cours avance
    HX.busy = true;
    api({ action: 'nt.hidx', room: room, days: 190 }).then(function (j) {
      HXD = {}; HXD[room] = { at: Date.now(), rows: j.rows || [], today: j.today };
      try { localStorage.setItem('maison-hidx', JSON.stringify(HXD)); } catch (e) {}
    }).catch(function () {}).then(function () { HX.busy = false; if (GR && GR.room === room) renderGraph(); });
  }
  // Chauffe « habituelle » pour chaque jour : médiane des heures de chauffe des jours au même écart dedans / dehors
  // (45 derniers jours, maison occupée : séjour à 18,5° ou plus en moyenne, au moins 30 min de chauffe). Jour en cours : au prorata de l'heure.
  function hxExpect(rows, today) {
    var t0 = new Date(today + 'T12:00:00'); t0.setDate(t0.getDate() - 45); var lim = ymd(t0);
    var ref = rows.filter(function (r) { return r[0] < today && r[0] >= lim && r[1] != null && r[1] >= 1800 && r[2] != null && r[3] != null && r[2] >= 18.5; }).map(function (r) { return [r[0], r[2] - r[3], r[1] / 3600]; });
    var med = function (a) { a.sort(function (x, y) { return x - y; }); var m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
    var out = {}, now = new Date(), frac = Math.max(0.02, (now.getHours() * 60 + now.getMinutes()) / 1440);
    rows.forEach(function (r) {
      if (r[2] == null || r[3] == null) return; var g = r[2] - r[3], set = [];
      [1.5, 2.5, 3.5].some(function (w) { set = ref.filter(function (q) { return q[0] !== r[0] && Math.abs(q[1] - g) <= w; }).map(function (q) { return q[2]; }); return set.length >= 4; });
      if (set.length < 3) return;
      out[r[0]] = med(set) * (r[0] === today ? frac : 1);
    });
    return out;
  }
  function hidxBuckets(rows, C, mode, today) {
    var map = {}, out = [], dd = function (s) { return new Date(s + 'T12:00:00'); }, ymd2 = function (d) { return ymd(d); };
    rows.forEach(function (r) { map[r[0]] = r; });
    var t = dd(today), list = [];
    if (mode === 'day') for (var i = 13; i >= 0; i--) { var d = new Date(t); d.setDate(d.getDate() - i); list.push({ from: ymd2(d), to: ymd2(d), lab: 'LMMJVSD'.charAt((d.getDay() + 6) % 7), sub: String(d.getDate()), name: d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric' }).replace('.', '') }); }
    if (mode === 'week') { var m = new Date(t); m.setDate(m.getDate() - (m.getDay() + 6) % 7);
      for (var w = 7; w >= 0; w--) { var a = new Date(m); a.setDate(a.getDate() - 7 * w); var z = new Date(a); z.setDate(z.getDate() + 6);
        var th = new Date(a); th.setDate(th.getDate() + 3); var y0 = new Date(th.getFullYear(), 0, 4), wn = 1 + Math.round(((th - y0) / 86400000 - 3 + (y0.getDay() + 6) % 7) / 7);
        list.push({ from: ymd2(a), to: ymd2(z), lab: 'S' + wn, sub: a.getDate() + '/' + String(a.getMonth() + 1).padStart(2, '0'), name: 'semaine du ' + a.getDate() + '/' + String(a.getMonth() + 1).padStart(2, '0') }); } }
    if (mode === 'month') for (var k = 5; k >= 0; k--) { var f = new Date(t.getFullYear(), t.getMonth() - k, 1), l = new Date(t.getFullYear(), t.getMonth() - k + 1, 0);
      var mn = f.toLocaleDateString('fr-FR', { month: 'short' }).replace('.', ''); list.push({ from: ymd2(f), to: ymd2(l), lab: mn.slice(0, 4), name: f.toLocaleDateString('fr-FR', { month: 'long' }) }); }
    var EXP = hxExpect(rows, today);
    list.forEach(function (b) {
      var eur = 0, n = 0, sr = 0, so = 0, sec = 0, eh = 0, es = 0;
      for (var d = dd(b.from); ymd2(d) <= b.to && ymd2(d) <= today; d.setDate(d.getDate() + 1)) {
        var r = map[ymd2(d)]; if (!r || r[1] == null || r[2] == null || r[3] == null) continue;
        var c = tariffAt(C, ymd2(d).replace(/-/g, '')); eur += r[1] / 3600 * (c.kw || C.kw || 12.9) * (c.gasPrice || 0.13); sec += r[1]; sr += r[2]; so += r[3]; n++; var ex = EXP[ymd2(d)]; if (ex != null) { eh += ex; es += r[1]; }
      }
      b.cur = b.from <= today && today <= b.to;
      if (n && sec >= 600) { b.n = n; b.sec = sec; b.hpd = sec / 3600 / n; b.eur = eur; b.room = sr / n; b.out = so / n; b.gap = Math.max(1, b.room - b.out); b.idx = eur / n / b.gap; b.kwh = sec / 3600 * (C.kw || 12.9); }
      if (b.idx != null && eh >= 0.3) { b.exp = eh; b.esec = es; b.pct = es / 3600 / eh - 1; }
      out.push(b);
    });
    return out;
  }
  // Eau de la chaudière : pour chaque réglage testé, vitesse (temps de chauffe par degré d'écart), gaz réel GRDF par heure de chauffe
  // et gaz réel par degré d'écart. Jours pris en compte : réglage inchangé toute la journée, séjour à 18,5° ou plus, 30 min de chauffe au moins.
  function flowCardHTML(D, C) {
    var FL = FLOW && FLOW.log ? FLOW.log.slice().sort(function (a, b) { return a.at - b.at; }) : [];
    if (!FL.length || !D || !D.rows || !C) return '';
    var G = C.gasReal || {}, g = {};
    D.rows.forEach(function (r) {
      if (r[0] >= D.today || r[1] == null || r[2] == null || r[3] == null || r[1] < 1800 || r[2] < 18.5) return;
      var t0 = new Date(r[0] + 'T00:00:00').getTime(), t1 = t0 + 86400000, cur = null, chg = false;
      FL.forEach(function (x) { if (x.at <= t0) cur = x.t; else if (x.at < t1) chg = true; });
      if (cur == null || chg) return;
      var key = r[0].replace(/-/g, ''), gap = Math.max(1, r[2] - r[3]), hrs = r[1] / 3600;
      var o = g[cur] = g[cur] || { t: cur, n: 0, tg: 0, ng: 0, kwh: 0, hrs: 0, gap: 0, eur: 0 };
      o.n++; o.tg += hrs / gap;
      if (G[key] != null) { o.ng++; o.kwh += G[key]; o.hrs += hrs; o.gap += gap; o.eur += G[key] * (tariffAt(C, key).gasPrice || C.gasPrice || 0.13); }
    });
    var L = Object.keys(g).map(function (k) { var o = g[k]; o.tpg = o.tg / o.n; o.kph = o.hrs > 0 ? o.kwh / o.hrs : null; o.epg = o.gap > 0 ? o.eur / o.gap : null; return o; }).sort(function (a, b) { return b.t - a.t; });
    var h = '<div class="fc"><div class="gsh fc-h">' + icon('flame') + 'Eau de la chaudière · quelle température ?</div>';
    if (L.length < 2) return h + '<p class="muted">' + (L.length ? 'Un seul réglage relevé pour l’instant (' + L[0].t + '°, ' + L[0].n + ' jour' + (L[0].n > 1 ? 's' : '') + '). ' : 'Pas encore de jour exploitable. ') + 'Change la température dans Climat › Eau chaudière et laisse-la quelques jours : la comparaison apparaîtra ici.</p></div>';
    var by = L.slice().sort(function (a, b) { return b.n - a.n; }), A = by[0], B = by[1];
    var dt = B.tpg / A.tpg - 1, dc = (A.epg != null && B.epg != null) ? B.epg / A.epg - 1 : null, pc = function (x) { return Math.round(Math.abs(x) * 100); };
    var rel = Math.min(A.ng, B.ng) >= 5, title, col = 'ye';
    if (dc == null) title = 'Gaz réel pas encore disponible pour ' + (A.ng ? B.t : A.t) + '°';
    else if (dc <= -0.05) { title = B.t + '° coûte ' + pc(dc) + ' % de moins que ' + A.t + '°'; if (rel) col = 'gr'; }
    else if (dc >= 0.05) { title = B.t + '° coûte ' + pc(dc) + ' % de plus que ' + A.t + '°'; if (rel) col = 'or'; }
    else title = 'Même coût à ' + A.t + '° et ' + B.t + '°';
    var sp = dt <= -0.05 ? B.t + '° chauffe ' + pc(dt) + ' % plus vite' : dt >= 0.05 ? B.t + '° chauffe ' + pc(dt) + ' % plus lentement' : 'même vitesse de chauffe';
    h += '<div class="fc-ver ' + col + '"><b>' + esc(title) + '</b><span>' + esc(sp.charAt(0).toUpperCase() + sp.slice(1)) + (rel ? '.' : ' · trop peu de jours (' + A.t + '° : ' + A.ng + ', ' + B.t + '° : ' + B.ng + ' avec gaz relevé) : il en faut 5 par réglage pour en être sûr.') + '</span></div>';
    var metric = function (ttl, sub, key, fmtv, low) {
      var vals = L.map(function (o) { return o[key]; }).filter(function (v) { return v != null; }); if (!vals.length) return '';
      var mx = Math.max.apply(null, vals), mn = Math.min.apply(null, vals), diff = mn > 0 && mx / mn - 1 >= 0.05;
      var o = '<div class="fc-m">' + ttl + '<span>' + sub + '</span></div>';
      L.forEach(function (x) { var v = x[key], c = 'ye';
        if (v != null && diff) c = low ? (v === mn ? 'gr' : 'ye') : (v === mx ? 'or' : 'ye');
        o += '<div class="fc-r"><span class="fc-t">' + x.t + '°</span><div class="fc-bar">' + (v != null ? '<i class="' + c + '" style="width:' + Math.max(6, v / mx * 100).toFixed(0) + '%"></i>' : '<i class="no"></i>') + '</div><span class="fc-v ' + (v != null && diff && c !== 'ye' ? c : '') + '">' + (v != null ? fmtv(v) : '—') + '</span></div>' +
          '<div class="fc-n">' + x.n + ' jour' + (x.n > 1 ? 's' : '') + (key !== 'tpg' ? ' · gaz relevé ' + x.ng + ' jour' + (x.ng > 1 ? 's' : '') : '') + '</div>'; });
      return o;
    };
    h += metric('1 · Vitesse', 'temps de chauffe par degré d’écart, plus court = plus rapide', 'tpg', function (v) { return durTxt(v * 3600); }, true) +
      metric('2 · Gaz brûlé par heure de chauffe', 'kWh de gaz réel (compteur GRDF) ÷ heures de chauffe', 'kph', function (v) { return fmt(v, 1) + ' kWh/h'; }, false) +
      metric('3 · Coût par degré d’écart et par jour', 'gaz réel en €, le chiffre qui répond à « moins cher ? »', 'epg', function (v) { return fmt(v, 2) + ' €'; }, true);
    return h + '</div>';
  }
  function hidxHTML(rm) {
    var C = null; try { C = (JSON.parse(localStorage.getItem('maison-cost') || 'null') || {}).cfg; } catch (e) {}
    if (!C && Date.now() - costCfgAsk > 60000) { costCfgAsk = Date.now(); api({ action: 'cost' }).then(function (j) { try { localStorage.setItem('maison-cost', JSON.stringify(j)); } catch (e) {} if (GR) renderGraph(); }).catch(function () {}); }
    hidxLoad(String(rm.id));
    if (!FLOW && Date.now() - flowAsk > 120000) { flowAsk = Date.now(); api({ action: 'flow.state' }).then(function (j) { FLOW = j; if (GR) renderGraph(); }).catch(function () {}); }
    var D = HXD[String(rm.id)];
    var h = '<div class="card2 hidx hx"><div class="hx-hd"><div class="gsh">' + icon('bolt') + 'Chauffe selon le froid</div><div class="hx-seg">' +
      [['day', 'Jour'], ['week', 'Semaine'], ['month', 'Mois']].map(function (m) { return '<button class="' + (HX.mode === m[0] ? 'on' : '') + '" data-hxmode="' + m[0] + '">' + m[1] + '</button>'; }).join('') + '</div></div>';
    if (!C || !D) return h + '<p class="muted" style="margin:10px 0 2px">Lecture de l’historique Netatmo…</p></div>';
    var B = hidxBuckets(D.rows, C, HX.mode, D.today), ok = B.filter(function (b) { return b.idx != null; });
    if (!ok.length) return h + '<p class="muted" style="margin:10px 0 2px">Pas encore assez de mesures.</p></div>';
    var si = HX.sel != null && B[HX.sel] && B[HX.sel].idx != null ? HX.sel : B.length - 1; if (B[si].idx == null) si = B.indexOf(ok[ok.length - 1]);
    var S = B[si], okp = B.filter(function (b) { return b.pct != null; }), fullp = okp.filter(function (b) { return !b.cur; });
    var pc = function (v) { var k = Math.round(v * 100); return (k > 0 ? '+' : k < 0 ? '−' : '') + Math.abs(k) + ' %'; };
    var col = function (v) { return v <= -0.08 ? '#4ADE80' : v >= 0.08 ? '#FF8A5B' : '#F4B860'; };
    var when = S.cur ? { day: 'aujourd’hui', week: 'cette semaine', month: 'ce mois-ci' }[HX.mode] + ', en cours' : S.name;
    var lo = fullp.length ? fullp.reduce(function (a, b) { return b.pct < a.pct ? b : a; }) : null, hi = fullp.length ? fullp.reduce(function (a, b) { return b.pct > a.pct ? b : a; }) : null;
    if (S.pct != null) {
      h += '<div class="hx-big"><b class="mono" style="color:' + col(S.pct) + '">' + pc(S.pct) + '</b><span class="hx-what">' + (Math.abs(S.pct) < 0.08 ? 'comme d’habitude' : S.pct < 0 ? 'de chauffe en moins' : 'de chauffe en plus') + '</span></div>' +
        '<small>par rapport aux jours aussi froids · ' + esc(when) + '</small>' +
        '<p class="hx-say">' + durTxt(S.esec) + ' de chauffe, au lieu de ' + durTxt(S.exp * 3600) + (S.cur && HX.mode === 'day' ? ' d’habitude à cette heure-ci' : ' d’habitude') +
        (HX.mode === 'day' ? ' avec ' + fmt(S.gap, 1) + '° d’écart (séjour ' + fmt(S.room, 1) + '°, dehors ' + fmt(S.out, 1) + '°)' : ' pour le même froid') + '.</p>';
    } else h += '<div class="hx-big"><b class="mono">—</b></div><small>pas assez de jours comparables · ' + esc(when) + '</small>';
    // barres : au-dessus du trait = plus de chauffe que d'habitude pour ce froid, en dessous = moins
    var W = 340, R = 34, L = 2, n = B.length, bw = (W - L - R) / n, X = function (i) { return L + i * bw + bw / 2; };
    var up = 0.2, dn = 0.2; okp.forEach(function (b) { if (b.pct > up) up = b.pct; if (-b.pct > dn) dn = -b.pct; }); up = Math.min(up, 1.5) * 1.15; dn = Math.min(dn, 1) * 1.15;
    var H1 = 126, T1 = 16, B1 = 6, Y = function (v) { v = Math.max(-dn, Math.min(up, v)); return T1 + (up - v) / (up + dn) * (H1 - T1 - B1); }, Y0 = Y(0);
    var s = '<svg class="hx-svg" viewBox="0 0 ' + W + ' ' + H1 + '">';
    // changements du réglage « eau de la chaudière » : repère vertical au jour du changement
    var FL = FLOW && FLOW.log ? FLOW.log : [], fmk = {};
    FL.forEach(function (x) { var dk = ymd(new Date(x.at)); B.forEach(function (b, i) { if (dk >= b.from && dk <= b.to && (i > 0 || dk > b.from)) fmk[i] = x.t; }); });
    Object.keys(fmk).forEach(function (i) { var xx = (X(+i) - bw / 2).toFixed(1);
      s += '<line x1="' + xx + '" x2="' + xx + '" y1="10" y2="' + (H1 - 2) + '" class="hx-flow"/><text x="' + xx + '" y="8" text-anchor="middle" class="hx-fl">' + fmk[i] + '°</text>'; });
    s += '<line x1="0" x2="' + (W - R + 4) + '" y1="' + Y0.toFixed(1) + '" y2="' + Y0.toFixed(1) + '" class="hx-avg"/><text x="' + (W - 2) + '" y="' + (Y0 + 3).toFixed(1) + '" text-anchor="end" class="hx-ax">habit.</text>';
    B.forEach(function (b, i) {
      if (b.pct != null) { var x = X(i) - bw * 0.36, w = bw * 0.72, yv = Y(b.pct), top = Math.min(yv, Y0), ht = Math.max(2, Math.abs(yv - Y0));
        s += '<rect x="' + x.toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + ht.toFixed(1) + '" rx="3.5" fill="' + col(b.pct) + '" opacity="' + (b.cur ? .4 : .92) + '"' + (b.cur ? ' stroke="' + col(b.pct) + '" stroke-dasharray="3 2"' : '') + (i === si ? ' stroke="#EEF0F3" stroke-width="1.6"' : '') + '/>';
        if (b === lo || b === hi) s += '<text x="' + X(i).toFixed(1) + '" y="' + (b.pct >= 0 ? yv - 4 : yv + 11).toFixed(1) + '" text-anchor="middle" class="hx-v" fill="' + col(b.pct) + '">' + pc(b.pct) + '</text>'; }
      s += '<rect x="' + (X(i) - bw / 2).toFixed(1) + '" y="0" width="' + bw.toFixed(1) + '" height="' + H1 + '" fill="transparent" data-hxsel="' + i + '"/>';
    });
    s += '</svg>';
    // bandes des températures moyennes, chacune à sa propre échelle, alignées sur les barres
    var strip = function (key, c, title, step, labels) {
      var v = B.map(function (b) { return b.idx != null ? b[key] : null; }), vv = v.filter(function (x) { return x != null; });
      var mn = Math.min.apply(null, vv), mx2 = Math.max.apply(null, vv), lo2, hi2;
      for (var it = 0; it < 4; it++) { lo2 = Math.floor((mn - step * 0.3) / step) * step; hi2 = Math.ceil((mx2 + step * 0.3) / step) * step; if ((hi2 - lo2) / step <= 5) break; step *= 2; } // au plus 6 graduations
      var two = labels && B[0] && B[0].sub, H2 = labels ? (two ? 104 : 92) : 78, T2 = 20, B2 = labels ? (two ? 28 : 16) : 4, Yt = function (t) { return T2 + (1 - (t - lo2) / (hi2 - lo2)) * (H2 - T2 - B2); };
      var o = '<svg class="hx-svg" viewBox="0 0 ' + W + ' ' + H2 + '"><text x="2" y="11" class="hx-st" fill="' + c + '">' + title + '</text>';
      for (var g = lo2; g <= hi2 + 1e-9; g += step) o += '<line x1="2" x2="' + (W - R + 4) + '" y1="' + Yt(g).toFixed(1) + '" y2="' + Yt(g).toFixed(1) + '" class="hx-grid"/>' + (Math.abs(g - Math.round(g)) < 1e-6 ? '<text x="' + (W - 2) + '" y="' + (Yt(g) + 3).toFixed(1) + '" text-anchor="end" class="hx-ax">' + Math.round(g) + '°</text>' : '');
      var pts = []; v.forEach(function (x, i) { if (x != null) pts.push([X(i), Yt(x), x, i]); });
      if (pts.length > 1) o += '<polyline points="' + pts.map(function (p) { return p[0].toFixed(1) + ',' + p[1].toFixed(1); }).join(' ') + '" fill="none" stroke="' + c + '" stroke-width="2" stroke-linejoin="round"/>';
      var pmx = pts.reduce(function (a, b) { return b[2] > a[2] ? b : a; }, pts[0]), pmn = pts.reduce(function (a, b) { return b[2] < a[2] ? b : a; }, pts[0]);
      pts.forEach(function (p) { o += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="' + (p[3] === si ? 3.6 : 2.4) + '" fill="' + (p[3] === si ? '#EEF0F3' : c) + '" stroke="#15181D" stroke-width="1.4"/>'; });
      o += '<text x="' + pmx[0].toFixed(1) + '" y="' + (pmx[1] - 5).toFixed(1) + '" text-anchor="middle" class="hx-v" fill="' + c + '">' + fmt(pmx[2], 1) + '°</text>';
      if (pmn !== pmx) o += '<text x="' + pmn[0].toFixed(1) + '" y="' + (pmn[1] + 12 > H2 - B2 ? pmn[1] - 6 : pmn[1] + 12).toFixed(1) + '" text-anchor="middle" class="hx-v" fill="' + c + '">' + fmt(pmn[2], 1) + '°</text>';
      // repères sous les barres : jour de la semaine et date (jour) / numéro et début (semaine) / mois
      if (labels) B.forEach(function (b, i) { var cl = 'hx-ax' + (i === si ? ' on' : '');
        o += '<text x="' + X(i).toFixed(1) + '" y="' + (H2 - (two ? 15 : 3)) + '" text-anchor="middle" class="' + cl + '">' + esc(b.lab) + '</text>';
        if (two) o += '<text x="' + X(i).toFixed(1) + '" y="' + (H2 - 3) + '" text-anchor="middle" class="' + cl + ' hx-sub">' + esc(b.sub) + '</text>'; });
      return o + '</svg>';
    };
    var rr = ok.map(function (b) { return b.out; }), spread = Math.max.apply(null, rr) - Math.min.apply(null, rr);
    var hrow = function () {
      // heures de chauffe cumulées sur le jour, la semaine ou le mois
      var v = B.map(function (b) { return b.idx != null ? b.sec / 3600 : null; }), vv = v.filter(function (x) { return x != null; }), mxh = Math.max.apply(null, vv) || 1;
      var tt = HX.mode === 'day' ? 'Chauffe · heures par jour (de minuit à minuit)' : HX.mode === 'week' ? 'Chauffe · heures sur la semaine' : 'Chauffe · heures sur le mois';
      // une case par jour (ou par semaine / mois), heures écrites dedans, orange d'autant plus vif que la chaudière a tourné
      var o = '<svg class="hx-svg" viewBox="0 0 ' + W + ' 46"><text x="2" y="11" class="hx-st" fill="#FF8A5B">' + tt + '</text>';
      B.forEach(function (b, i) { if (v[i] == null) return; var w = bw - 3, x = X(i) - w / 2;
        o += '<rect x="' + x.toFixed(1) + '" y="18" width="' + w.toFixed(1) + '" height="24" rx="5" fill="#FF8A5B" opacity="' + (0.18 + 0.72 * v[i] / mxh).toFixed(2) + '"' + (i === si ? ' stroke="#EEF0F3" stroke-width="1.4"' : '') + '/>' +
          '<text x="' + X(i).toFixed(1) + '" y="34" text-anchor="middle" class="hx-cell">' + fmt(v[i], v[i] < 10 ? 1 : 0) + '</text>'; });
      return o + '<text x="' + (W - 2) + '" y="34" text-anchor="end" class="hx-ax">h</text></svg>';
    };
    var erow = function () {
      // gaz estimé de chaque jour (ou semaine / mois), même grille que les heures de chauffe
      var v = B.map(function (b) { return b.idx != null ? b.eur : null; }), vv = v.filter(function (x) { return x != null; }), mxe = Math.max.apply(null, vv) || 1;
      var tt = HX.mode === 'day' ? 'Gaz estimé · € par jour' : HX.mode === 'week' ? 'Gaz estimé · € sur la semaine' : 'Gaz estimé · € sur le mois';
      var o = '<svg class="hx-svg" viewBox="0 0 ' + W + ' 46"><text x="2" y="11" class="hx-st" fill="#4ADE80">' + tt + '</text>';
      B.forEach(function (b, i) { if (v[i] == null) return; var w = bw - 3, x = X(i) - w / 2;
        o += '<rect x="' + x.toFixed(1) + '" y="18" width="' + w.toFixed(1) + '" height="24" rx="5" fill="#4ADE80" opacity="' + (0.18 + 0.72 * v[i] / mxe).toFixed(2) + '"' + (i === si ? ' stroke="#EEF0F3" stroke-width="1.4"' : '') + '/>' +
          '<text x="' + X(i).toFixed(1) + '" y="34" text-anchor="middle" class="hx-cell">' + fmt(v[i], v[i] < 10 ? 1 : 0) + '</text>'; });
      return o + '<text x="' + (W - 2) + '" y="34" text-anchor="end" class="hx-ax">€</text></svg>';
    };
    h += s + '<div class="hx-strips">' + hrow() + erow() + strip('room', '#7CB2FF', 'Pièce · moyenne', 0.5, false) + strip('out', '#5EEAD4', 'Dehors · moyenne', spread > 10 ? 4 : 2, true) + '</div>' +
      '<div class="hx-leg"><span><i style="background:#4ADE80"></i>moins que d’habitude</span><span><i style="background:#F4B860"></i>pareil</span><span><i style="background:#FF8A5B"></i>plus</span></div>';
    var flow = FLOW && FLOW.log && FLOW.log.length ? FLOW.log[FLOW.log.length - 1].t : null, nm = { day: 'jour', week: 'semaine', month: 'mois' }[HX.mode];
    h += '<div class="hx-rows">' + (lo ? '<div><span>' + (HX.mode === 'week' ? 'Meilleure ' : 'Meilleur ') + nm + '</span><b>' + esc(lo.name) + ' · ' + pc(lo.pct) + '</b></div>' : '') +
      (hi && hi !== lo ? '<div><span>Moins bon</span><b>' + esc(hi.name) + ' · ' + pc(hi.pct) + '</b></div>' : '') +
      '<div><span>' + (S.cur && HX.mode === 'day' ? 'Chauffe depuis minuit' : 'Temps de chauffe') + '</span><b>' + durTxt(S.sec) + (S.n > 1 ? ' · ' + durTxt(S.sec / S.n) + ' par jour' : '') + '</b></div>' +
      '<div><span>Gaz estimé · écart</span><b>' + fmt(S.eur, 2) + ' € · ' + fmt(S.gap, 1) + '°</b></div>' +
      (S.sec > 0 ? '<div><span>Coût par heure de chauffe</span><b>' + fmt(S.eur / (S.sec / 3600), 2) + ' €/h</b></div>' : '') +
      '<div><span>Coût par degré d’écart</span><b>' + fmt(S.idx, 2) + ' €</b></div>' +
      (flow ? '<div><span>Eau chaudière (réglage actuel)</span><b>' + flow + '°</b></div>' : '') + '</div>';
    h += flowCardHTML(D, C);
    return h + '<details class="nq"' + (IDX_OPEN ? ' open' : '') + ' data-idxinfo><summary><span class="nq-i">i</span>Comment c’est calculé</summary><p class="note-q nq-in">' +
      'Chaque jour est comparé aux jours où il faisait aussi froid, c’est-à-dire avec le même écart entre le séjour et dehors (à 1,5° près), sur les 45 derniers jours. ' +
      'La chauffe « d’habitude » est la valeur du milieu de ces jours-là (les jours d’absence ne comptent pas). ' +
      'Barre verte sous le trait : la chaudière a moins tourné que d’habitude pour ce froid. Barre orange au-dessus : elle a plus tourné. ' +
      'Un jour de relance après une absence paraît forcément plus coûteux. Les traits verticaux marquent un changement de température de l’eau de la chaudière : compare les barres avant et après. ' +
      'Gaz estimé : heures de chauffe × ' + fmt(C.kw || 12.9, 1) + ' kW × prix du gaz à cette date. ' +
      '<br><br><b>Eau de la chaudière</b> : seuls les jours où le réglage n’a pas bougé de minuit à minuit comptent, avec le séjour à 18,5° ou plus et au moins 30 min de chauffe. Tout est ramené à l’écart entre le séjour et dehors, pour comparer un jour froid et un jour doux. ' +
      'Là, le gaz vient du compteur GRDF (environ 2 jours de retard) : il compte aussi l’eau chaude et la cuisine, pareil pour tous les réglages. Avec moins de 5 jours par réglage, la comparaison reste indicative.</p></details></div>';
  }
  function graphPick(e) {
    var svg = e.target.closest('[data-gsvg]'); if (!svg || !GR || !GR.data) return;
    var rows = grRows(GR.data); if (!rows.length) return;
    var rc = svg.getBoundingClientRect(), x = (e.clientX - rc.left) / rc.width * 340, L = 30, R = 8;
    var t = GR.data.begin + (x - L) / (340 - L - R) * (grEnd(GR.data) - GR.data.begin), best = 0, bd = Infinity;
    rows.forEach(function (r, i) { var dd = Math.abs(r[0] - t); if (dd < bd) { bd = dd; best = i; } });
    if (best !== GR.idx) { GR.idx = best; renderGraph(); }
  }
  // Courbes au doigt : un glissement vertical fait défiler la page ; un appui ou un glissement horizontal déplace le curseur
  var GD = null; // { pick, x, y, on }
  sheet.addEventListener('pointerdown', function (e) {
    var pick = e.target.closest('[data-gsvg]') ? graphPick : e.target.closest('[data-hlsvg]') ? hlPick : null; if (!pick) return;
    GD = { pick: pick, x: e.clientX, y: e.clientY, on: e.pointerType === 'mouse' };
    if (GD.on) pick(e);
  });
  sheet.addEventListener('pointermove', function (e) {
    if (!GD) return;
    if (!GD.on) {
      var dx = Math.abs(e.clientX - GD.x), dy = Math.abs(e.clientY - GD.y);
      if (dy > 8 && dy > dx) { GD = null; return; } // défilement de la page
      if (dx > 8) GD.on = true; else return;
    }
    GD.pick(e);
  });
  sheet.addEventListener('pointerup', function (e) { if (GD && !GD.on && Math.abs(e.clientX - GD.x) < 8 && Math.abs(e.clientY - GD.y) < 8) GD.pick(e); GD = null; });
  sheet.addEventListener('pointercancel', function () { GD = null; });
  // Curseur du graphique de montée : suit le doigt à la minute près, sans redessiner la page (fluide)
  function hlPick(e) {
    var svg = sheet.querySelector('[data-hlsvg]'); if (!svg || !HL || !HL.gr) return;
    var g = HL.gr, rc = svg.getBoundingClientRect(), x = (e.clientX - rc.left) / rc.width * g.W;
    var t = Math.max(g.x0, Math.min(g.x1, g.x0 + (x - g.L) / (g.W - g.L - g.R) * (g.x1 - g.x0)));
    t = Math.round(t / 60) * 60; if (t === HL.gt) return; HL.gt = t;
    var v = hlAt(g.rows, t), cx = g.X(t).toFixed(1), cg = svg.querySelector('.hl-cg'), cl = svg.querySelector('.hl-cl'), ct = svg.querySelector('.hl-ct'), cs = svg.querySelector('.hl-cs');
    cg.style.display = ''; cl.setAttribute('x1', cx); cl.setAttribute('x2', cx);
    ct.setAttribute('cx', cx); ct.setAttribute('cy', g.Y(v.temp).toFixed(1));
    cs.setAttribute('cx', cx); cs.setAttribute('cy', (v.sp != null ? g.Y(v.sp) : -20).toFixed(1));
    var hd = sheet.querySelector('[data-hlcur]'); if (hd) { hd.className = 'hl-cur'; hd.innerHTML = hlCurHTML(g, t); }
  }

  // ---------- Onglet Alarme ----------
  var ALARM_STATE = { 0: ['Désactivée', ''], 12: ['Activée', 'ok'], 13: ['Intrusion détectée', 'bad'], 14: ['Sirène en cours', 'bad'], 5: ['Activation temporisée', 'warnc'] };
  function since(id) { var s = STATES[id]; return s && s.changed ? sinceDate(s.changed) : ''; }
  // « à 09h04 · depuis 36 min » (avec le jour si ce n'est pas aujourd'hui)
  function sinceDate(d) {
    var dt = new Date(String(d).replace(' ', 'T')); if (isNaN(dt)) return '';
    var m = Math.max(0, Math.round((Date.now() - dt.getTime()) / 60000));
    var hm = String(dt.getHours()).padStart(2, '0') + 'h' + String(dt.getMinutes()).padStart(2, '0');
    var t0 = new Date(); t0.setHours(0, 0, 0, 0);
    var days = Math.round((t0 - new Date(dt.getFullYear(), dt.getMonth(), dt.getDate())) / 86400000);
    var when = days <= 0 ? 'à ' + hm : days === 1 ? 'hier à ' + hm : 'le ' + dt.getDate() + '/' + String(dt.getMonth() + 1).padStart(2, '0') + ' à ' + hm;
    if (days > 0) return when; // pas aujourd'hui : juste le jour et l'heure, sans durée
    var dur;
    if (m < 60) dur = m + ' min';
    else if (m < 48 * 60) { var hh = Math.floor(m / 60), mm = m % 60; dur = hh + ' h' + (hh < 10 && mm ? ' ' + String(mm).padStart(2, '0') : ''); }
    else { var dd = Math.round(m / 1440); dur = dd < 60 ? dd + ' jours' : Math.round(dd / 30) + ' mois'; }
    return when + ' · depuis ' + dur;
  }
  // Niveau de pile d'un détecteur sans fil (donné par eedomus) : jauge remplie selon le niveau, orange sous 40 %, rouge sous 20 %
  function battHTML(id) {
    var b = (STATES[id] || {}).batt; if (b == null) return '';
    var lv = b <= 20 ? ' low' : b <= 40 ? ' mid' : '';
    return '<span class="batt' + lv + '" title="Pile"><span class="bg"><i style="width:' + Math.max(8, Math.min(100, b)) + '%"></i></span>' + b + ' %</span>';
  }
  // Détecteurs de fumée (eedomus : 0 = OK, 100 = alarme)
  function smokeItems() { return ((CFG.alarm || {}).items || []).filter(function (it) { return it.type === 'smoke'; }); }
  function smokeOn() { return smokeItems().filter(function (it) { return String((STATES[it.id] || {}).value) === '100'; }); }
  function smokeHTML() {
    var items = smokeItems(); if (!items.length) return '';
    return '<div class="lbl">Détecteurs de fumée</div><div class="card2 flat">' + items.map(function (it) {
      var st = STATES[it.id] || {}, v = String(st.value == null ? '' : st.value), on = v === '100', none = v === '';
      return '<div class="row' + (on ? ' smoke-on' : '') + '"><span class="ic' + (on ? ' bad' : '') + '">' + icon('flame') + '</span><span><b>' + esc(it.name) + '</b><small>' +
        esc(none ? 'Aucun signal reçu par eedomus · à vérifier' : (it.sub ? it.sub + ' · ' : '') + since(it.id)) + battHTML(it.id) + '</small></span>' +
        '<span class="' + (on ? 'bad' : none ? 'mu2' : 'ok') + '">' + (on ? 'FUMÉE !' : none ? '—' : 'OK') + '</span></div>';
    }).join('') + '</div><p class="note-q">En cas de fumée, une notification part tout de suite sur les iPhone (et un rappel toutes les 3 minutes tant que l’alarme dure).</p>';
  }
  // Zone « Ouvertures » : l'interrupteur active la zone ; toucher le nom déplie les portes (ouverte / fermée, pile)
  var ZEXP = {}, MOT_ALL = false;
  function zoneDoorsHTML(it) {
    var id = it.id, yes = num(id) === 1, open = ZEXP[id];
    var doors = []; CFG.groups.forEach(function (g) { g.rooms.forEach(function (rm) { rm.items.forEach(function (d) { if (d.type === 'door') doors.push(d); }); }); });
    var nOpen = doors.filter(function (d) { return doorOpen(d.id); }).length;
    var h = '<div class="row zrow' + (yes ? ' is-on yes' : '') + (pending[id] ? ' busy' : '') + '"><span class="ic">' + icon('shield') + '</span>' +
      '<button class="zx" data-zexp="' + id + '"><b>' + esc(it.name) + '</b><small>' + esc((yes ? 'Oui' : 'Non') + ' · ' + doors.length + ' portes' + (nOpen ? ', ' + nOpen + ' ouverte' + (nOpen > 1 ? 's' : '') : ', toutes fermées') + (since(id) ? ' · ' + since(id) : '')) + '</small>' +
      '<span class="zchev' + (open ? ' up' : '') + '">' + icon('down') + '</span></button>' +
      '<button class="zsw" data-yesno="' + id + '" aria-label="Activer la zone"><span class="sw"></span></button></div>';
    if (open) h += '<div class="zdoors">' + doors.map(function (d) {
      var o = doorOpen(d.id), st = STATES[d.id] || {}, ch = st.changed ? new Date(st.changed.replace(' ', 'T')).getTime() : null, old = ch && Date.now() - ch > 30 * 86400000;
      return '<div class="row sub"><span class="ic">' + icon('door') + '</span><span><b>' + esc(d.name) + '</b><small>' + esc(old ? 'Dernier signal ' + since(d.id) + ' · détecteur muet ?' : (o ? 'Ouverte ' : 'Fermée ') + since(d.id)) + battHTML(d.id) + '</small></span>' +
        '<span class="' + (old ? 'mu2' : o ? 'bad' : 'ok') + '">' + (old ? '?' : o ? 'Ouverte' : 'Fermée') + '</span></div>';
    }).join('') + '</div>';
    return h;
  }
  // Prochaine activation automatique, d'après les règles eedomus : portes après 23h30 dès 20 min de calme en bas (au plus tard 1h01),
  // détecteurs du bas dès 1h, désactivation au lever (4h55) ; en journée, armement quand tout le monde est parti
  function chTs(id) { var s = STATES[id]; return s && s.changed ? new Date(s.changed.replace(' ', 'T')).getTime() : null; }
  function hmTs(t) { var d = new Date(t); return d.getHours() + 'h' + ('0' + d.getMinutes()).slice(-2); }
  function autoHTML(armed) {
    var A = CFG.alarm || { items: [] }, X = A.auto; if (!X || !STATES[X.phase]) return '';
    var mode = A.items.filter(function (it) { return it.group === 'mode'; })[0];
    if (mode && num(mode.id) === 100) return '<div class="aa"><div class="aa-h"><b>Activation automatique</b><span class="aa-off">Arrêtée</span></div><div class="aa-w">Mode Manuel : l’alarme ne s’active pas toute seule. Repassez en Automatique juste au-dessus.</div></div>';
    var now = Date.now(), d = new Date(), ph = num(X.phase), dl = num(X.delay), absent = num(X.day) === 3;
    var t2330 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 30).getTime(); if (d.getHours() < 12) t2330 -= 86400000;
    var dead = t2330 + 91 * 60000, lever = t2330 + 325 * 60000, night = ph === 5 || ph === 7, eve = ph === 3 || ph === 4;
    // dernier mouvement en bas (salon, cuisine, couloir) : pour dire où et quand
    var low = A.items.filter(function (it) { return it.type === 'motion' && /^(Salon|Cuisine|Couloir)$/.test(it.name); }), last = null;
    low.forEach(function (it) { var t = chTs(it.id); if (t && (!last || t > last.t)) last = { t: t, n: it.name }; });
    var inH = (CFG.status.people || []).filter(function (p) { return num(typeof p === 'object' ? p.id : p) === 100; }).length;
    if (armed && !inH && !night) { night = eve = false; }
    var calmAt = dl === 0 || dl == null ? null : (chTs(X.delay) || now) + 20 * 60000, wait = '', eta, big, why, h;
    if (calmAt && calmAt > now && (night || eve)) {
      var left = Math.ceil((calmAt - now) / 60000), ago = last ? Math.max(0, Math.round((now - last.t) / 60000)) : null, pct = Math.max(4, Math.min(100, 100 - left * 5));
      wait = '<div class="aa-wait"><span class="aa-dot"></span><span>' + (last && ago < 60 ? 'Mouvement ' + esc(last.n === 'Salon' ? 'au salon' : last.n === 'Cuisine' ? 'à la cuisine' : 'au couloir') + ' il y a <b>' + ago + ' min</b> · ' : 'Mouvement en bas · ') + 'encore <b>' + left + ' min</b> de calme</span></div><div class="aa-bar"><i style="width:' + pct + '%"></i></div>';
    }
    if (armed) {
      why = night || eve ? 'Désactivée toute seule après 4h55, au premier mouvement à l’étage (ou si quelqu’un est déjà en bas).' : 'Désactivée toute seule dès que le téléphone d’un membre de la famille revient à la maison.';
      h = '<div class="aa"><div class="aa-h"><b>Désactivation automatique</b><span>' + (night || eve ? '4h55' : '') + '</span></div><div class="aa-w">' + why + '</div></div>';
    } else if (night || (eve && now >= t2330)) {
      eta = calmAt && calmAt > now ? Math.min(calmAt, dead) : now;
      big = eta - now < 90000 || now >= dead ? 'imminent' : '~' + hmTs(eta);
      h = '<div class="aa"><div class="aa-h"><b>Activation automatique</b><span>' + big + '</span></div><div class="aa-w">' + (big === 'imminent' ? 'Le bas est calme : les portes vont être surveillées d’une minute à l’autre.' : 'Portes surveillées dès qu’il n’y a plus de mouvement en bas depuis 20 min. Au plus tard à <b>1h01</b>.') + '</div>' + wait + '</div>';
    } else if (eve) {
      eta = Math.min(Math.max(t2330, calmAt || 0), dead);
      h = '<div class="aa"><div class="aa-h"><b>Activation automatique</b><span>~' + hmTs(eta) + '</span></div><div class="aa-w">Portes surveillées à partir de 23h30, dès qu’il n’y a plus de mouvement en bas depuis 20 min. Au plus tard à <b>1h01</b>.</div>' + wait + '</div>';
    }
    var leave = '<div class="aa-l"><div><b>Si tout le monde part</b><small>Tout s’arme 1 à 2 min après le dernier départ</small></div><span>' + (inH ? inH + ' à la maison' : 'Personne') + '</span></div>';
    if (!h) h = '<div class="aa"><div class="aa-h"><b>Activation automatique</b><span>' + (inH ? 'au départ' : 'imminent') + '</span></div><div class="aa-w">' + (inH ? 'En journée, l’alarme s’arme toute seule quand tout le monde est parti (1 à 2 min après le dernier départ). ' + inH + ' à la maison. Ce soir : portes vers 23h30.' : 'Plus personne à la maison : l’alarme va s’armer.') + '</div></div>';
    // déroulé de la nuit (le soir et la nuit), l'étape suivante est marquée
    var tl = '';
    if (night || eve) {
      var rows = [
        [now >= t2330, '23h30', 'Coucher', 'Ensuite, les portes s’arment dès que le bas est calme.'],
        [armed, eta && !armed ? (eta - now < 90000 ? 'imminent' : '~' + hmTs(eta)) : '', 'Portes surveillées', 'Entrée et cellier. Ouvrir une porte lance un compte à rebours.'],
        [num(1029099) === 1, absent ? 'dès 0h' : 'dès 0h30', 'Détecteurs du bas (volumétrique)', 'Après 1 h sans mouvement au salon. Descendre depuis l’étage les coupe.'],
        [armed || now >= dead, '1h01', 'Portes au plus tard', 'Même si la télé est encore allumée. Porte restée ouverte : bas seulement.'],
        [now >= lever && !armed, '4h55', 'Lever', 'Désactivée au premier mouvement à l’étage, ou si quelqu’un est déjà en bas.']
      ], nx = -1;
      rows.forEach(function (r, i) { if (nx < 0 && !r[0]) nx = i; });
      tl = '<div class="lbl">' + (night || now >= t2330 ? 'Cette nuit' : 'Ce soir') + '</div><div class="card2 flat aa-tl">' + rows.map(function (r, i) {
        return '<div class="aa-r' + (r[0] ? ' done' : i === nx ? ' now' : '') + '"><span class="aa-t">' + esc(r[1]) + '</span><span><b>' + esc(r[2]) + (i === nx ? ' <em>Prochaine</em>' : '') + '</b><small>' + esc(r[3]) + '</small></span></div>';
      }).join('') + '</div>';
    }
    return h + tl + alOwnHTML() + (eve && !night ? '<div class="lbl">En journée</div><div class="card2 flat">' + leave + '</div>' : '');
  }
  // historique de l'alarme tenu par le serveur (eedomus ne l'enregistre plus) : les 2 derniers jours, le plus récent en haut
  var ALOWN = null, alownAsk = 0; try { ALOWN = JSON.parse(localStorage.getItem('maison-alown') || 'null'); } catch (e) {}
  function alOwnHTML() {
    if (Date.now() - alownAsk > 60000) { alownAsk = Date.now(); api({ action: 'alarm.own' }).then(function (j) { var ch = JSON.stringify(j.ev) !== JSON.stringify(ALOWN); ALOWN = j.ev; try { localStorage.setItem('maison-alown', JSON.stringify(ALOWN)); } catch (e) {} if (ch && TAB === 'alarm' && !busy()) render(); }).catch(function () {}); }
    if (!ALOWN || !ALOWN.length) return '';
    var lim = new Date(Date.now() - 48 * 3600000), lk = lim.getFullYear() + '-' + String(lim.getMonth() + 1).padStart(2, '0') + '-' + String(lim.getDate()).padStart(2, '0') + ' ' + String(lim.getHours()).padStart(2, '0') + ':' + String(lim.getMinutes()).padStart(2, '0');
    var L = ALOWN.filter(function (e) { return e.at >= lk; }).slice().reverse(); if (!L.length) return '';
    var lab = { 'Activée': ['🔒', 'Alarme activée'], 'Desactivée': ['🔓', 'Alarme désactivée'], 'Tempo Intrusion Détectée': ['⚠️', 'Intrusion détectée'], 'Sirene': ['🚨', 'Sirène'], 'Activation Temporisée': ['⏳', 'Activation temporisée'] };
    var today = new Date(), dk = function (at) { var q = new Date(+at.slice(0, 4), +at.slice(5, 7) - 1, +at.slice(8, 10)); var y = new Date(today); y.setDate(y.getDate() - 1); return q.toDateString() === today.toDateString() ? 'Aujourd’hui' : q.toDateString() === y.toDateString() ? 'Hier' : q.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }); };
    var h = '<div class="lbl">Ce qui s’est passé</div><div class="card2 flat aa-tl aa-own">', lastD = '';
    L.forEach(function (e) {
      var d = dk(e.at), m = lab[e.v] || ['•', e.v], bad = /intrusion|sir/i.test(e.v);
      if (d !== lastD) { h += '<div class="aa-d">' + esc(d) + '</div>'; lastD = d; }
      var sub = e.det ? String(e.det).replace(/^Alarme - /, '').replace(/^Présence - /, '') : e.src || '';
      var lines = sub ? [sub] : [];
      if (bad) {
        // le plus précis possible : porte ou volumétrique (quelle zone), quel détecteur et à quelle seconde, ce qui a lancé l'alerte
        var o = e.o || [], dr = o.filter(function (x) { return x.k === 'door'; }), mv = o.filter(function (x) { return x.k !== 'door'; }), rn = e.det || '';
        var rn0 = rn.split('(')[0], zone = /en bas|rdc|rez/i.test(rn0) ? 'rez-de-chaussée' : /haut|[ée]tage/i.test(rn0) ? 'étage' : '';
        var ty = dr.length && mv.length ? 'porte + volumétrique' : dr.length || /porte|ouverture/i.test(rn) ? 'porte' : mv.length || /volum|mouvement|mvt/i.test(rn) ? 'volumétrique' + (zone ? ' ' + zone : '') : '';
        var sec = function (a, b) { if (!a || !b) return ''; var d = Math.round((new Date('2000-01-01T' + b) - new Date('2000-01-01T' + a)) / 1000); return d > 0 ? ' (' + (d >= 60 ? Math.floor(d / 60) + ' min ' + String(d % 60).padStart(2, '0') + ' s' : d + ' s') + ' avant l’alerte)' : d === 0 ? ' (à la même seconde)' : ''; };
        var hs = function (t) { return t ? t.replace(':', 'h') : ''; };
        lines = [];
        if (e.trig) lines.push('Lancée par : ' + (e.trig.arm ? 'l’armement de l’alarme lui-même, pas un passage' : (e.trig.k === 'door' ? 'ouverture ' : 'détecteur ') + e.trig.n) + ' à ' + hs(e.trig.at));
        o.forEach(function (x) { lines.push((x.k === 'door' ? 'Porte : ' + x.n + ' ouverte à ' : 'Détecteur : ' + x.n + ' · dernier mouvement à ') + hs(x.at) + sec(x.at, e.at.slice(11, 19)) + (x.arm ? ' · encore en mouvement à l’armement' : '')); });
        if (!o.length) lines.push(e.oTry ? 'Aucun détecteur ni porte retrouvé dans les 2 min avant' : 'Recherche du détecteur…');
        if (rn) lines.push('Règle : ' + rn.replace(/^Alarme - /, ''));
        m = [m[0], m[1] + (ty ? ' (' + ty + ')' : '')];
      }
      h += '<div class="aa-r' + (bad ? ' bad' : '') + '"><span class="aa-t">' + esc(e.at.slice(11, 16).replace(':', 'h')) + '<em>' + esc(e.at.slice(17, 19)) + ' s</em></span><span><b>' + m[0] + ' ' + esc(m[1]) + '</b>' + lines.map(function (l) { return '<small>' + esc(l) + '</small>'; }).join('') + '</span></div>';
    });
    return h + '</div>';
  }
  function alarmHTML() {
    var A = CFG.alarm || { items: [] }, v = num(A.status), st = ALARM_STATE[v] || [(STATES[A.status] || {}).text || '—', ''], armed = v != null && v !== 0;
    // alarme activée : on dit ce qui est vraiment surveillé (portes, mouvements en bas, à l'étage)
    var zOn = function (id) { return num(id) === 1; }, zd = zOn(1029080), zb = zOn(1029099), ze = zOn(1029098);
    var dOpen = (CFG.status.doors || []).filter(function (id) { return num(id) != null && num(id) !== 0; });
    var what = '', zl = '', cls = st[1];
    if (v === 12) {
      what = zd && zb && ze ? ' · tout' : zd && zb ? ' · portes + bas' : zd && ze ? ' · portes + étage' : zd ? ' · portes' : zb && ze ? ' · bas + étage' : zb ? ' · bas seulement' : ze ? ' · étage seulement' : '';
      if (!zd && dOpen.length) cls = 'warnc';
      var zrow = function (on, warn, t, sub) { return '<div class="az' + (on ? ' on' : warn ? ' warn' : '') + '"><i>' + (on ? '✓' : warn ? '!' : '–') + '</i><b>' + esc(t) + '</b><small>' + esc(sub) + '</small></div>'; };
      var at = function (id) { var t = chTs(id); return t ? 'depuis ' + hmTs(t) : 'activée'; };
      zl = '<div class="azs">' +
        zrow(zd, !zd && dOpen.length, 'Portes', zd ? at(1029080) : dOpen.length ? (dOpen.length > 1 ? 'entrée et cellier ouvertes' : dOpen[0] === 3588466 ? 'porte du cellier ouverte' : 'porte d’entrée ouverte') : 'non surveillées') +
        zrow(zb, false, 'Mouvements en bas', zb ? at(1029099) : 'dès 0h30, après 1 h de calme') +
        zrow(ze, false, 'Mouvements à l’étage', ze ? at(1029098) : 'non surveillés') + '</div>';
    }
    var h = '<div class="acard ' + cls + (zl ? ' azc' : '') + '"><span class="aic">' + icon('shield') + '</span><span><b>Alarme ' + esc(st[0].toLowerCase()) + what + '</b><small>' + esc(since(A.status)) + '</small></span>' + zl + '</div>';
    // Deux choix illustrés à cocher, même présentation pour l'alarme et pour son mode (le choix actuel est entouré)
    var opt = function (on, attr, ic, t, sub) {
      return '<button class="aopt' + (on ? ' on' : '') + '" ' + attr + '><span class="rad"></span><span class="aic2">' + icon(ic) + '</span><b>' + esc(t) + '</b><small>' + esc(sub) + '</small></button>';
    };
    h += '<div class="lbl">Alarme</div><div class="aopts">' +
      opt(!armed, 'data-qgo="alarm-off"', 'shieldoff', qBusy['alarm-off'] ? 'Envoi…' : 'Désactivée', 'La maison n’est pas surveillée') +
      opt(armed, 'data-qgo="alarm-on"', 'shieldok', qBusy['alarm-on'] ? 'Envoi…' : 'Activée', v === 12 ? ([zd ? 'Portes' : '', zb ? 'bas' : '', ze ? 'étage' : ''].filter(Boolean).join(', ').replace(/^./, function (c) { return c.toUpperCase(); }) || 'Aucune zone') + ' surveillés' : 'Ouvertures et mouvements surveillés') + '</div>' + slideHTML('q-alarm-off');
    var mode = A.items.filter(function (it) { return it.group === 'mode'; })[0], mv = mode ? val(mode.id) : null;
    if (mode) {
      var mdesc = { 'Manuel': ['hand', 'Vous activez et désactivez vous-même'], 'Automatique': ['clock', 'eedomus active selon ses règles'] };
      h += '<div class="lbl">Mode de l’alarme</div><div class="aopts">' + mode.options.map(function (o) {
        var d = mdesc[o[1]] || ['gear', ''];
        return opt(String(o[0]) === mv, 'data-choice="' + mode.id + ':' + o[0] + '"', d[0], o[1], d[1]);
      }).join('') + '</div>';
    }
    var grp = function (g, title) {
      var items = A.items.filter(function (it) { return it.group === g; }); if (!items.length) return '';
      // détecteurs : mouvement en cours d'abord, puis du plus récent au plus ancien
      var more = '';
      if (g === 'motion') {
        items = items.slice().sort(function (x, y) {
          var mx = num(x.id) > 0, my = num(y.id) > 0; if (mx !== my) return mx ? -1 : 1;
          var cx = (STATES[x.id] || {}).changed || '', cy = (STATES[y.id] || {}).changed || ''; return cx < cy ? 1 : cx > cy ? -1 : 0;
        });
        // tous les détecteurs sont affichés (mouvement en cours en haut)
      }
      return '<div class="lbl">' + title + '</div><div class="card2 flat">' + items.map(function (it) { return it.doors ? zoneDoorsHTML(it) : rowHTML(it); }).join('') + more + '</div>';
    };
    // mode Manuel / Automatique juste sous « Activer l'alarme »
    // zones surveillées : volet repliable, l'en-tête dit lesquelles sont actives
    var zit = A.items.filter(function (it) { return it.group === 'zones'; }), zones = '';
    if (zit.length) {
      var zon = zit.filter(function (it) { return num(it.id) === 1; }).map(function (it) { return it.name.replace(/^Volumétrique /, 'Mouvement '); });
      zones = '<div class="lbl">Zones surveillées</div><details class="acc2 pacc" data-pacc="zones"' + (PACC.zones ? ' open' : '') + '><summary><span class="ic">' + icon('shield') + '</span><span class="alr-t"><b>' + (zon.length ? zon.length + ' sur ' + zit.length + ' activées' : 'Aucune zone activée') + '</b><small>' + esc(zon.join(' · ') || 'Touchez pour choisir') + '</small></span>' + icon('down') + '</summary><div class="pacc-b"><div class="card2 flat">' +
        zit.map(function (it) { return it.doors ? zoneDoorsHTML(it) : rowHTML(it); }).join('') + '</div></div></details>';
    }
    var jrn = intrHTML() + ahistHTML(); if (jrn) jrn = '<div class="lbl">Journal de l’alarme</div>' + jrn;
    // sous les deux choix : Invité, puis l'heure prévue de l'activation automatique
    h += grp('guest', 'Invité') + autoHTML(armed) + grp('motion', 'Détecteurs de mouvement') + zones + smokeHTML() + jrn;
    h += '<p class="note-q">Les réglages et les boutons ON / OFF s\'appliquent tout de suite, en un seul appui.</p>';
    return h;
  }

  // Netatmo met 1 à 2 min à remonter le nouvel état (vannes, chaudière) : on relit l'état ensuite
  function boostRecheck() { [70000, 150000].forEach(function (ms) { setTimeout(function () { api({ action: 'nt.heating', fresh: true }).then(function (j) { NT = j; pcSet('nt', j); if (!busy()) render(); }).catch(function () {}); }, ms); }); }
  // Confort+ en cours : donné par le serveur, ou reconnu sur les pièces (toutes en manuel avec la même heure de fin)
  function boostNow() {
    if (!NT) return null; var now = Date.now() / 1000;
    if (NT.boost && NT.boost.until > now) return NT.boost;
    var m = (NT.rooms || []).filter(function (x) { return x.mode === 'manual' && x.end > now; });
    if (m.length >= Math.max(2, (NT.rooms || []).length - 1) && m.every(function (x) { return Math.abs(x.end - m[0].end) < 120; })) return { until: m[0].end };
    return null;
  }
  // ---------- Onglet Climat ----------
  function climateHTML() {
    var h = heroHTML();
    var r = ntCurrentRoom();
    if (r) {
      loadRoomHist(r.id);
      var hp = freshHist(r.id), sp = ntPend && String(ntPend.room) === String(r.id) ? ntPend.temp : r.setpoint;
      h += manualHTML(r).replace('class="manual"', 'class="manual big"');
      h += '<div class="lbl">Pièces · touche pour régler</div><div class="card2 rooms2">' + NT.rooms.map(function (x) {
        var man = x.mode === 'manual' || x.mode === 'max';
        return '<div class="r2' + (x.id === r.id ? ' on' : '') + '"><button class="r2-b" data-ntroom="' + esc(x.id) + '"><span>' + (roomHeat(x) ? icon('flame') : '') + esc(x.name) + (man ? '<i class="mtag">manuel</i>' : '') + '</span>' +
          '<span class="mono">' + fmt(x.temp, 1) + '° <small>→ ' + fmt(x.setpoint, 1) + '°</small></span></button>' + (man ? '<button class="r2-x" data-nt-homeroom="' + esc(x.id) + '" aria-label="Retirer la consigne manuelle">' + icon('x') + '</button>' : '') + '</div>';
      }).join('') + '</div>';
      h += '<div class="lbl">Température · ' + esc(r.name) + ' · 24 h</div><button class="card2 gtap" data-graph="' + esc(r.id) + '">' +
        spark(lastHours(livePts(hp, r), 24), { w: 320, h: 90, ref: sp, spLine: spHist(hp, r), hours: 4, axis: true }) +
        '<div class="legend"><span><i style="background:#FF8A5B"></i>Mesurée</span><span><i class="dash"></i>Consigne ' + fmt(sp, 1) + '°</span><span class="more">Détails ›</span></div></button>';
    }
    return h + flowHTML();
  }
  // ---------- Température de l'eau de la chaudière (réglée à la main sur la chaudière) : notée ici, au degré près, avec la date ----------
  // Sert à comparer coût du gaz et confort selon le réglage (essais d'une semaine).
  var FLOW = null, flowAsk = 0, flowEdit = null;
  function flowHTML() {
    if (Date.now() - flowAsk > 120000) { flowAsk = Date.now(); api({ action: 'flow.state' }).then(function (j) { FLOW = j; if (TAB === 'climate' && !busy()) render(); }).catch(function () {}); }
    var cur = FLOW && FLOW.log && FLOW.log.length ? FLOW.log[FLOW.log.length - 1] : null, v = flowEdit != null ? flowEdit : cur ? cur.t : 60;
    var h = '<div class="lbl">Chaudière · température de l’eau</div><div class="card2 flow">' +
      '<div class="flow-top"><span><b class="mono">' + v + '°</b><small>' + (flowEdit != null && (!cur || flowEdit !== cur.t) ? 'Nouveau réglage, à enregistrer' : cur ? 'Réglée depuis le ' + new Date(cur.at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) + ' à ' + new Date(cur.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : 'Indique le réglage de la molette') + '</small></span>' +
      '<span class="stp2"><button data-flow="-1" aria-label="Moins un degré">−</button><button data-flow="1" aria-label="Plus un degré">+</button></span></div>';
    if (flowEdit != null && (!cur || flowEdit !== cur.t)) h += '<button class="act flow-save" data-flowsave>Enregistrer ' + v + '° (réglé maintenant sur la chaudière)</button>';
    if (FLOW && FLOW.log && FLOW.log.length > 1) h += '<div class="flow-hist">' + FLOW.log.slice(-5).reverse().map(function (x) { return '<span>' + new Date(x.at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) + ' · <b>' + x.t + '°</b></span>'; }).join('') + '</div>';
    return h + '</div><p class="note-q">Le thermostat ne peut pas lire la molette de la chaudière : note ici chaque changement, au degré près. L’appli pourra ainsi comparer le coût du gaz et le confort selon le réglage.</p>';
  }

  // ---------- Onglet Caméras ----------
  // onglet Caméras ouvert : la Freebox prépare le direct de chaque caméra Imou (relancé toutes les 20 s tant que l'onglet est affiché)
  var warmT = 0;
  function liveWarm() {
    if (!RELAY || !RELAY.url || document.hidden || TAB !== 'cams' || Date.now() - warmT < 20000) return; warmT = Date.now();
    allCams().filter(function (c) { return c.src === 'imou' && c.on; }).forEach(function (c) {
      fetch(relayUrl('/live/' + c.id.replace(/[^A-Za-z0-9_-]/g, '_') + '/warm')).catch(function () {});
    });
  }
  setInterval(liveWarm, 5000);
  function camsTabHTML() {
    var cams = allCams(), h = '';
    setTimeout(liveWarm, 0);
    camsSig = cams.map(function (c) { return c.id; }).join(',');
    h += '<button class="autolive' + (autoLive ? ' on' : '') + '" data-autolive><span><b>Tout en direct</b><small>' + (autoLive ? 'Les caméras démarrent seules (Imou en SD pour économiser le forfait)' : 'Touche une caméra pour la voir en direct') + '</small></span><span class="sw"></span></button>';
    if (RELAY && RELAY.url) h += '<button class="autolive sumbtn" data-summary><span><b>Résumé de la journée</b><small>Tous les passages de personnes, toutes caméras, en accéléré</small></span><span class="val">›</span></button>';
    // caméras en ligne sur deux colonnes (une caméra en direct prend toute la largeur) ; hors ligne : lignes compactes en bas
    var onl = cams.filter(function (c) { return c.on; }), off = cams.filter(function (c) { return !c.on; });
    h += '<div class="camgrid">' + onl.map(camCardHTML).join('') + '</div>';
    if (off.length) h += '<div class="lbl">Hors ligne</div><div class="card2 flat">' + off.map(function (c) {
      return '<div class="row"><span class="ic">' + icon('cam') + '</span><span><b>' + esc(c.name) + '</b><small class="bad">Hors ligne</small></span><button class="act" data-rec="' + esc(c.id) + '">' + icon('rec') + 'Enregistrements</button></div>';
    }).join('') + '</div>';
    if (!CAMS || !IM) h += '<p class="muted">Chargement des caméras…</p>';
    if (IM && IM.error) h += '<p class="muted">' + (IM.quota ? 'Caméras Imou en pause : le nombre d’appels gratuits du mois chez Imou est atteint. Elles reviennent le 1er du mois ; les vidéos enregistrées sur la Freebox restent visibles.' : 'Caméras Imou indisponibles pour le moment.') + '</p>';
    // Les clips de Presence sont dans « Enregistrements », comme pour les autres caméras
    return h;
  }

  // ---------- Météo (Météo-France via Open-Meteo, préparée par le serveur) ----------
  var METEO = null; try { METEO = JSON.parse(localStorage.getItem('maison-meteo') || 'null'); } catch (e) {}
  var meteoBusy = false;
  function loadMeteo(force) {
    if (meteoBusy || (!force && METEO && Date.now() - METEO.at < 600000)) return;
    meteoBusy = true;
    api({ action: 'meteo' }).then(function (j) {
      METEO = j; meteoBusy = false; try { localStorage.setItem('maison-meteo', JSON.stringify(j)); } catch (e) {}
      if (!sheet.hidden && sheet.dataset.view === 'meteo') renderMeteo(); else if (!sheet.hidden && sheet.dataset.view === 'graph') renderGraph(); else if (!busy()) render();
    }).catch(function () { meteoBusy = false; });
  }
  function wText(c, day) {
    if (c === 0) return day === 0 ? 'Ciel clair' : 'Ensoleillé';
    if (c === 1) return 'Peu nuageux'; if (c === 2) return 'Éclaircies'; if (c === 3) return 'Couvert';
    if (c === 45 || c === 48) return 'Brouillard';
    if (c >= 51 && c <= 55) return 'Bruine'; if (c === 56 || c === 57) return 'Bruine verglaçante';
    if (c === 61) return 'Pluie faible'; if (c === 63) return 'Pluie'; if (c === 65) return 'Forte pluie'; if (c === 66 || c === 67) return 'Pluie verglaçante';
    if (c >= 71 && c <= 77) return 'Neige'; if (c >= 80 && c <= 82) return 'Averses'; if (c === 85 || c === 86) return 'Averses de neige';
    if (c >= 95) return 'Orage'; return '—';
  }
  function wIcon(c, day, sz) {
    var s = '<svg class="wic" width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
    var cloud = '<path d="M7 18h10a4 4 0 0 0 .5-8A5.5 5.5 0 0 0 7 11a3.5 3.5 0 0 0 0 7z" stroke="#C9D2DD" fill="#15181D"/>';
    var rcloud = '<path d="M7 15h10a4 4 0 0 0 .5-8A5.5 5.5 0 0 0 7 8a3.5 3.5 0 0 0 0 7z" stroke="#C9D2DD" fill="#15181D"/>';
    var sun = day === 0 ? '<path d="M15 4.5A6 6 0 1 0 19.5 12 4.7 4.7 0 0 1 15 4.5z" stroke="#B9A6FF"/>' : '<circle cx="12" cy="12" r="4.5" stroke="#F4B860"/><path d="M12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1 1M17.4 17.4l1 1M5.6 18.4l1-1M17.4 6.6l1-1" stroke="#F4B860"/>';
    var small = day === 0 ? '<path d="M10 3.5A4.5 4.5 0 1 0 13.5 9 3.5 3.5 0 0 1 10 3.5z" stroke="#B9A6FF"/>' : '<circle cx="9" cy="8.5" r="3.3" stroke="#F4B860"/><path d="M9 2.5v1.3M3 8.5h1.3M4.8 4.3l.9.9M13.2 4.3l-.9.9" stroke="#F4B860"/>';
    if (c === 0) return s + sun + '</svg>';
    if (c === 1 || c === 2) return s + small + cloud + '</svg>';
    if (c === 3) return s + cloud + '</svg>';
    if (c === 45 || c === 48) return s + '<path d="M4 9h16M3 13h18M5 17h14" stroke="#C9D2DD"/></svg>';
    if (c >= 95) return s + rcloud + '<path d="M12 15l-2 4h3l-2 3" stroke="#F4B860"/></svg>';
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return s + rcloud + '<path d="M9 19h.01M13 20h.01M17 19h.01" stroke="#EEF0F3" stroke-width="2.6"/></svg>';
    return s + rcloud + '<path d="M9 18l-1 2.5M13 18l-1 2.5M17 18l-1 2.5" stroke="#7CB2FF"/></svg>';
  }
  function wDir(d) { return d == null ? '' : ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'][Math.round(d / 45) % 8]; }
  function wDay(iso, i) { if (i === 0) return 'Auj.'; var d = new Date(iso + 'T12:00:00'); return ['Dim.', 'Lun.', 'Mar.', 'Mer.', 'Jeu.', 'Ven.', 'Sam.'][d.getDay()]; }
  function deg(v) { return v == null ? '—' : fmt(v, 0) + '°'; }
  function meteoAlertsHTML(M) {
    return (M.alerts || []).map(function (x) {
      var ic = x.type === 'rain' ? '<path d="M7 13h10a4 4 0 0 0 .5-8A5.5 5.5 0 0 0 7 6a3.5 3.5 0 0 0 0 7zM9 17l-1 3M13 17l-1 3M17 17l-1 3"/>' : x.type === 'wind' ? '<path d="M3 8h11a3 3 0 1 0-3-3M3 12h16a3 3 0 1 1-3 3M3 16h8"/>' : x.type === 'storm' ? '<path d="M13 2L4 14h7l-2 8 9-12h-7z"/>' : '<path d="M12 2v20M4 6l16 12M20 6L4 18"/>';
      return '<div class="walert ' + x.type + '"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' + ic + '</svg><span><b>' + esc(x.title) + '</b>' + esc(x.text) + '</span></div>';
    }).join('');
  }
  function meteoHTML() {
    loadMeteo(false);
    var M = METEO;
    if (!M || !M.now) return '<div class="card2"><p class="muted">Chargement de la météo…</p></div>';
    var n = M.now, d0 = (M.days || [])[0] || {};
    var tags = (M.days || []).slice(1, 4).map(function (d, i) { return '<span class="wtag mono">' + wDay(d.d, i + 1) + ' ' + deg(d.min) + '/' + deg(d.max) + '</span>'; }).join('');
    return '<div class="card2 wcard" data-meteo role="button" tabindex="0">' +
      '<div class="wtop">' + wIcon(n.code, n.day, 54) + '<div class="wnow"><b>' + deg(n.t) + '</b><small>Ressenti ' + deg(n.feel) + ' · ' + esc(wText(n.code, n.day)) + '</small></div><div class="wtags">' + tags + '</div></div>' +
      '<div class="wstats">' +
        '<div><b class="mono">' + fmt(n.wind, 0) + ' km/h</b><small>Vent ' + wDir(n.dir) + '</small></div>' +
        '<div><b class="mono">' + fmt(n.gust, 0) + ' km/h</b><small>Rafales</small></div>' +
        '<div><b class="mono">' + fmt(d0.mm, 1) + ' mm</b><small>Pluie' + (d0.prob != null ? ' ' + d0.prob + ' %' : '') + '</small></div>' +
        '<div><b class="mono">' + fmt(n.hum, 0) + ' %</b><small>Humidité</small></div>' +
      '</div>' + meteoAlertsHTML(M) +
      '<div class="wfoot"><small>' + (M.place ? esc(M.place) + ' · ' : '') + 'mis à jour à ' + new Date(M.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + '</small><span class="more">Détails ›</span></div></div>';
  }
  function openMeteo() { sheet.scrollTop = 0; openSheet('meteo'); renderMeteo(); loadMeteo(false); }
  function renderMeteo() {
    var M = METEO, h = '<div class="sh-hd"><h2>Météo' + (M && M.place ? ' · ' + esc(M.place) : '') + '</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    if (!M || !M.now) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">Chargement…</p></div>'; return; }
    var n = M.now, d0 = (M.days || [])[0] || {};
    h += '<div class="card2"><div class="wtop">' + wIcon(n.code, n.day, 60) + '<div class="wnow"><b>' + deg(n.t) + '</b><small>Ressenti ' + deg(n.feel) + ' · ' + esc(wText(n.code, n.day)) + '</small></div></div>' +
      '<div class="wstats w3">' +
        '<div><b class="mono">' + fmt(n.wind, 0) + ' km/h</b><small>Vent ' + wDir(n.dir) + '</small></div>' +
        '<div><b class="mono">' + fmt(n.gust, 0) + ' km/h</b><small>Rafales</small></div>' +
        '<div><b class="mono">' + fmt(n.hum, 0) + ' %</b><small>Humidité</small></div>' +
        '<div><b class="mono">' + fmt(d0.mm, 1) + ' mm</b><small>Pluie auj.</small></div>' +
        '<div><b class="mono">' + fmt(n.press, 0) + '</b><small>Pression hPa</small></div>' +
        '<div><b class="mono">' + esc(d0.rise || '—') + '</b><small>Soleil · ' + esc(d0.set || '—') + '</small></div>' +
      '</div>' + meteoAlertsHTML(M) + '</div>';
    h += '<h3>Prochaines heures</h3><div class="card2 flat whours">' + (M.hours || []).map(function (x) {
      return '<div class="whr"><span class="mono">' + x.t.slice(11, 13) + 'h</span>' + wIcon(x.code, x.day, 24) + '<b class="mono">' + deg(x.temp) + '</b>' +
        '<span class="rain mono">' + (x.prob != null ? x.prob + ' %' : '') + (x.mm ? ' · ' + fmt(x.mm, 1) + ' mm' : '') + '</span>' +
        '<span class="mono' + (x.gust > 70 ? ' gst' : ' mu2') + '">' + fmt(x.gust, 0) + ' km/h</span></div>';
    }).join('') + '</div>';
    h += '<h3>Prochains jours</h3><div class="card2 flat whours">' + (M.days || []).map(function (d, i) {
      return '<div class="wdy"><b>' + wDay(d.d, i) + '</b>' + wIcon(d.code, 1, 24) + '<span class="mono">' + deg(d.min) + ' / ' + deg(d.max) + '</span>' +
        '<span class="rain mono">' + (d.prob != null ? d.prob + ' %' : '') + (d.mm ? ' · ' + fmt(d.mm, 1) + ' mm' : '') + '</span>' +
        '<span class="mono' + (d.gust > 70 ? ' gst' : ' mu2') + '">' + fmt(d.gust, 0) + ' km/h</span></div>';
    }).join('') + '</div>';
    h += '<p class="note-q">Prévisions Open-Meteo, qui choisit le meilleur modèle pour la commune (dont Météo-France). Comparé à la station officielle de l’aéroport voisin, il est le plus fiable : environ 0,5° d’écart en moyenne. Une notification te prévient quand des rafales de plus de 70 km/h sont prévues dans les 36 h.</p>';
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }
  // ---------- Température extérieure (historique) ----------
  // Le serveur assemble la sonde de la pergola (jusqu'au 22/11/2026) puis la météo locale ; moyenne par jour au-delà de 40 jours.
  // Gardé sur l'iPhone : affiché tout de suite, redemandé au plus toutes les 10 min (les périodes passées ne changent plus).
  var OUTH = {}; try { OUTH = JSON.parse(localStorage.getItem('maison-outh') || '{}') || {}; } catch (e) {}
  function ltStr(ms) { var d = new Date(ms), p = function (v) { return (v < 10 ? '0' : '') + v; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()); }
  function outRange(begSec, endSec) { var st = 600000; return { from: ltStr(Math.floor(begSec * 1000 / st) * st), to: ltStr(Math.floor(endSec * 1000 / st) * st) }; }
  // Série « Dehors » unique gardée sur l'iPhone (une valeur par mesure, jusqu'à 40 jours) : l'affichage est immédiat,
  // et l'on ne redemande que ce qui manque (le début de la période s'il n'est pas couvert, et les dernières heures).
  var OUTS = null; try { OUTS = JSON.parse(localStorage.getItem('maison-outs') || 'null'); } catch (e) {}
  OUTS = OUTS && OUTS.pts ? OUTS : { pts: [], from: null, at: 0 };
  function outsMerge(pts) {
    var m = {}; OUTS.pts.concat(pts).forEach(function (p) { m[p[0]] = p[1]; });
    var lim = Date.now() / 1000 - 41 * 86400;
    OUTS.pts = Object.keys(m).map(Number).filter(function (t) { return t >= lim; }).sort(function (a, b) { return a - b; }).map(function (t) { return [t, m[t]]; });
    try { localStorage.setItem('maison-outs', JSON.stringify(OUTS)); } catch (e) {}
  }
  var outsBusy = false;
  function outsGet(begSec, endSec, onNew) {
    var have = OUTS.from != null && OUTS.from <= begSec + 1800;
    var stale = !OUTS.at || Date.now() - OUTS.at > 600000;
    if (!outsBusy && (!have || stale)) {
      outsBusy = true;
      var last = OUTS.pts.length ? OUTS.pts[OUTS.pts.length - 1][0] : null;
      var from = have && last ? Math.max(begSec, last - 3 * 3600) : begSec, rg = outRange(from, Date.now() / 1000);
      api({ action: 'out.hist', from: rg.from, to: rg.to }).then(function (j) {
        outsMerge((j.points || []).map(function (p) { return [new Date(p[0].replace(' ', 'T') + ':00').getTime() / 1000, p[1]]; }));
        if (!j.partial) { if (!have) OUTS.from = OUTS.from == null ? from : Math.min(OUTS.from, from); OUTS.at = Date.now(); }
        try { localStorage.setItem('maison-outs', JSON.stringify(OUTS)); } catch (e) {}
        outsBusy = false; if (onNew) onNew();
      }).catch(function () { outsBusy = false; });
    }
    return OUTS.pts.filter(function (p) { return p[0] >= begSec - 3600 && p[0] <= endSec + 60; });
  }
  function outGet(rg, onNew) {
    var k = rg.from + '|' + rg.to, c = OUTH[k];
    if (!c || (!c.busy && Date.now() - c.at > (c.past ? 864e5 : 600000))) {
      OUTH[k] = { at: c ? c.at : 0, pts: c ? c.pts : null, busy: true };
      api({ action: 'out.hist', from: rg.from, to: rg.to }).then(function (j) {
        OUTH[k] = { at: j.partial ? Date.now() - 540000 : Date.now(), past: !j.partial && rg.to < ltStr(Date.now() - 3600000), pts: (j.points || []).map(function (p) { return [new Date(p[0].replace(' ', 'T') + ':00').getTime() / 1000, p[1]]; }) };
        var ks = Object.keys(OUTH).sort(function (a, b) { return OUTH[b].at - OUTH[a].at; }); ks.slice(16).forEach(function (x) { delete OUTH[x]; });
        try { localStorage.setItem('maison-outh', JSON.stringify(OUTH)); } catch (e) {}
        if (onNew) onNew();
      }).catch(function () { OUTH[k] = { at: Date.now() - 480000, pts: c ? c.pts : null }; });
    }
    return OUTH[k].pts;
  }
  // Pluie et rafales des 7 derniers jours : gardées sur l'iPhone, redemandées au plus toutes les 30 min
  var WXP = null; try { WXP = JSON.parse(localStorage.getItem('maison-wxpast') || 'null'); } catch (e) {}
  var wxpBusy = false, OTAB = 'temp'; try { OTAB = localStorage.getItem('maison-outtab') || 'temp'; } catch (e) {}
  function wxPast() {
    if (!wxpBusy && (!WXP || Date.now() - WXP.at > 1800000)) {
      wxpBusy = true;
      api({ action: 'meteo.past' }).then(function (j) {
        WXP = { at: Date.now(), hours: j.hours || [], days: j.days || [] };
        try { localStorage.setItem('maison-wxpast', JSON.stringify(WXP)); } catch (e) {}
        wxpBusy = false; if (!busy() && TAB === 'more') render();
      }).catch(function () { wxpBusy = false; if (WXP) WXP.at = Date.now() - 1500000; });
    }
    return WXP;
  }
  var JC = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'], JL = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
  function rainHTML(W) {
    var D = (W && W.days) || [];
    if (!D.length) return '<div class="spark-empty">Chargement de la pluie…</div>';
    var mx = Math.max.apply(null, D.map(function (d) { return d.mm; }).concat([2]));
    return '<div class="rbars">' + D.map(function (d) {
      var dt = new Date(d.d + 'T12:00:00'), h = d.mm > 0 ? Math.max(3, d.mm / mx * 100) : 0;
      return '<div class="rb"><span class="rv mono">' + (d.mm >= 0.1 ? fmt(d.mm, 1) : '–') + '</span><i style="height:' + h.toFixed(0) + '%"></i><small>' + JC[dt.getDay()] + '</small></div>';
    }).join('') + '</div>';
  }
  function outTempHTML() {
    var now = Date.now() / 1000, W = wxPast(), n = METEO && METEO.now, lab7 = ['−7 j', '−5 j', '−3 j', '−1 j', 'auj.'];
    var tabs = '<div class="en-tabs">' + [['temp', 'Température'], ['rain', 'Pluie'], ['gust', 'Rafales']].map(function (t) { return '<button class="' + (OTAB === t[0] ? 'on' : '') + '" data-otab="' + t[0] + '">' + t[1] + '</button>'; }).join('') + '</div>';
    var val = '—', body = '', foot = '';
    if (OTAB === 'rain') {
      var D = (W && W.days) || [], tot = 0, nd = 0; D.forEach(function (d) { tot += d.mm; if (d.mm >= 0.2) nd++; });
      val = W ? fmt(tot, 1) + ' mm' : '—';
      body = rainHTML(W);
      if (W) foot = '<p class="outf">' + (tot >= 0.1 ? '💧 <b>' + fmt(tot, 1) + ' mm</b> sur 7 jours · ' + (nd ? nd + (nd > 1 ? ' jours' : ' jour') + ' de pluie' : 'quelques gouttes') : 'Pas de pluie sur 7 jours') + '</p>';
    } else if (OTAB === 'gust') {
      var G = ((W && W.hours) || []).filter(function (h) { return h[3] != null; }).map(function (h) { return [new Date(h[0] + ':00').getTime() / 1000, h[3]]; });
      val = n && n.gust != null ? fmt(n.gust, 0) + ' km/h' : '—';
      body = W ? spark(G, { w: 320, h: 80, color: '#A78BFA', axis: true, ref: 70, unit: '', labels: lab7 }) : '<div class="spark-empty">Chargement du vent…</div>';
      if (G.length) { var pk = G.reduce(function (m, p) { return p[1] > m[1] ? p : m; }, G[0]), pd = new Date(pk[0] * 1000);
        foot = '<p class="outf">💨 Plus forte rafale <b>' + fmt(pk[1], 0) + ' km/h</b> ' + JL[pd.getDay()] + ' à ' + pd.getHours() + 'h · pointillés = alerte à 70 km/h</p>'; }
    } else {
      var pts = outsGet(now - 7 * 86400, now, function () { if (!busy() && TAB === 'more') render(); }), mn = null, mx = null;
      var cur = n && n.t != null ? n.t : (pts && pts.length ? pts[pts.length - 1][1] : null);
      (pts || []).forEach(function (p) { if (mn == null || p[1] < mn) mn = p[1]; if (mx == null || p[1] > mx) mx = p[1]; });
      val = cur != null ? fmt(cur, 1) + '°' : '—';
      body = spark(pts, { w: 320, h: 80, color: '#F4B860', axis: true, zoom: true, labels: lab7 });
      if (mn != null) foot = '<p class="outf">Mini ' + fmt(mn, 1) + '° · maxi ' + fmt(mx, 1) + '° sur la semaine</p>';
    }
    return '<div class="card2 outc"><div class="row-hd"><b>Dehors · 7 jours</b><span class="mono">' + val + '</span></div>' + tabs + body + foot + '</div>';
  }
  // Bandeau « Dehors » sous le graphique d'une pièce : même axe des heures (W 340, marges 30 et 8), échelle propre
  function outAt(pts, t) { var b = null, bd = Infinity; (pts || []).forEach(function (p) { var d = Math.abs(p[0] - t); if (d < bd) { bd = d; b = p; } }); return b; }
  // sondes extérieures de la maison affichées avec la météo (choix gardé sur l'iPhone)
  var OUT_SENS = [{ k: 'jardin', id: 2999507, name: 'Jardin', col: '#22C55E' }, { k: 'pergola', id: 3227865, name: 'Pergola', col: '#38BDF8' }];
  var OUT_SEL = { meteo: true, jardin: true, pergola: true }; try { var os0 = JSON.parse(store.get('maison.outsel') || 'null'); if (os0) OUT_SEL = os0; } catch (e) {}
  function outToggle(k) {
    var cur = k === 'meteo' ? OUT_SEL.meteo !== false : !!OUT_SEL[k];
    var n = (OUT_SEL.meteo !== false ? 1 : 0) + (OUT_SEL.jardin ? 1 : 0) + (OUT_SEL.pergola ? 1 : 0);
    if (cur && n <= 1) return false; // au moins une courbe
    OUT_SEL[k] = !cur; store.set('maison.outsel', JSON.stringify(OUT_SEL)); return true;
  }
  function outBandSVG(d, idx) {
    if (!d) return '';
    var x0 = d.begin, x1 = grEnd(d), reGr = function () { if (GR && sheet.dataset.view === 'graph' && !sheet.hidden) renderGraph(); };
    var W = 340, H = 96, L = 30, R = 8, T = 10, B = 6;
    // courbes choisies (au moins une) : Météo, Jardin, Pergola ; chacune avec ses min · moy · max
    var series = [], hrs = Math.ceil((Date.now() / 1000 - x0) / 3600) + 1, loading = false;
    if (OUT_SEL.meteo !== false) {
      var mp = ((x1 - x0 > 40 * 86400 ? outGet(outRange(x0, x1), reGr) : outsGet(x0, x1, reGr)) || []).filter(function (p) { return p[0] >= x0 - 3600 && p[0] <= x1 + 60; });
      if (mp.length > 1) series.push({ k: 'meteo', name: 'Météo', col: '#F4B860', pts: mp }); else loading = true;
    }
    OUT_SENS.forEach(function (sn) {
      if (!OUT_SEL[sn.k] || hrs > 24 * 35) return;
      var hk = hrs <= 26 ? 24 : hrs <= 24 * 8 ? 168 : 24 * 35; loadHistE(sn.id, hk);
      var hc = HISTE[sn.id + '|' + hk], sp = ((hc && hc.points) || []).map(function (q) { return [new Date(String(q[0]).replace(' ', 'T')).getTime() / 1000, q[1]]; })
        .filter(function (q) { return q[1] != null && q[0] >= x0 - 3600 && q[0] <= x1 + 60; });
      if (sp.length > 1) series.push({ k: sn.k, name: sn.name, col: sn.col, pts: sp }); else if (!hc || hc.loading) loading = true;
    });
    var leg = '<div class="olg">' + [{ k: 'meteo', name: 'Météo', col: '#F4B860' }].concat(OUT_SENS).map(function (sn) {
      var on = sn.k === 'meteo' ? OUT_SEL.meteo !== false : !!OUT_SEL[sn.k];
      return '<button class="' + (on ? 'on' : '') + '" data-outsel="' + sn.k + '"><i style="background:' + sn.col + '"></i>' + sn.name + '</button>'; }).join('') + '</div>';
    var head = '<div class="ohd"><b>Dehors</b></div>';
    if (!series.length) return head + leg + '<p class="muted" style="margin:6px 0 4px;font-size:13px">' + (loading ? 'Chargement…' : 'Pas de mesure sur cette période' + (hrs > 24 * 35 ? ' (sondes : 1 mois au plus)' : '')) + '</p>';
    var mn = Infinity, mx = -Infinity;
    series.forEach(function (e) {
      var inP = e.pts.filter(function (p) { return p[0] >= x0 && p[0] <= x1; }), use = inP.length ? inP : e.pts, sum = 0;
      e.mn = Infinity; e.mx = -Infinity; use.forEach(function (p) { sum += p[1]; if (p[1] < e.mn) e.mn = p[1]; if (p[1] > e.mx) e.mx = p[1]; }); e.av = sum / use.length;
      e.pts.forEach(function (p) { if (p[1] < mn) mn = p[1]; if (p[1] > mx) mx = p[1]; });
    });
    var pad = Math.max(0.4, (mx - mn) * 0.1), lo = Math.floor(mn - pad), hi = Math.ceil(mx + pad); if (hi - lo < 2) { lo = Math.floor((mn + mx) / 2) - 1; hi = lo + 2; }
    var X = function (t) { return L + (Math.max(x0, Math.min(x1, t)) - x0) / (x1 - x0) * (W - L - R); }, Y = function (v) { return T + (1 - (v - lo) / (hi - lo)) * (H - T - B); };
    var s = '<svg class="gsvg" viewBox="0 0 ' + W + ' ' + H + '" data-gsvg>';
    [lo, hi].concat(lo < 0 && hi > 0 ? [0] : [Math.round((lo + hi) / 2)]).forEach(function (v) { s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(v).toFixed(1) + '" y2="' + Y(v).toFixed(1) + '" class="g-grid"/><text x="' + (L - 6) + '" y="' + (Y(v) + 3).toFixed(1) + '" class="g-yl" text-anchor="end">' + v + '</text>'; });
    series.forEach(function (e, n) {
      var dp = e.pts.map(function (p, i) { return (i ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Y(p[1]).toFixed(1); }).join(' ');
      if (series.length === 1) s += '<path d="' + dp + ' L' + X(e.pts[e.pts.length - 1][0]).toFixed(1) + ' ' + (H - B) + ' L' + X(e.pts[0][0]).toFixed(1) + ' ' + (H - B) + ' Z" fill="' + e.col + '" opacity=".14"/>';
      s += '<path d="' + dp + '" fill="none" stroke="' + e.col + '" stroke-width="' + (series.length === 1 ? 2.2 : 1.8) + '" stroke-linejoin="round"/>';
    });
    var rows = grRows(d), c = rows[idx == null ? rows.length - 1 : idx], vals = [];
    if (c) s += '<line x1="' + X(c[0]).toFixed(1) + '" x2="' + X(c[0]).toFixed(1) + '" y1="' + T + '" y2="' + (H - B) + '" class="g-cur"/>';
    series.forEach(function (e) {
      var q = c ? outAt(e.pts, c[0]) : null;
      if (q && Math.abs(q[0] - c[0]) < (x1 - x0) / 20 + 3600) { s += '<circle cx="' + X(c[0]).toFixed(1) + '" cy="' + Y(q[1]).toFixed(1) + '" r="4" fill="' + e.col + '" stroke="#fff" stroke-width="1.4"/>'; e.now = q[1]; }
    });
    var stats = '<div class="ost">' + series.map(function (e) {
      return '<div><i style="background:' + e.col + '"></i><b style="color:' + e.col + '">' + e.name + (e.now != null ? ' ' + fmt(e.now, 1) + '°' : '') + '</b><span><em>min</em> ' + fmt(e.mn, 1) + '° <em>moy</em> ' + fmt(e.av, 1) + '° <em>max</em> ' + fmt(e.mx, 1) + '°</span></div>'; }).join('') + '</div>';
    return head + leg + s + '</svg>' + stats;
  }
  // ---------- Onglet Plus (piscine, énergie, météo, réglages) ----------
  // volets Piscine dépliés (gardés d'une ouverture à l'autre)
  var PACC = {}; try { PACC = JSON.parse(store.get('maison.pacc') || '{}') || {}; } catch (e) {}
  document.addEventListener('toggle', function (e) { var t = e.target; if (t && t.dataset && t.dataset.pacc) { PACC[t.dataset.pacc] = t.open; store.set('maison.pacc', JSON.stringify(PACC)); } }, true);
  function moreHTML() {
    var pis = findRoom('piscine'), sdb = findRoom('sdb'), h = '';
    // raccourcis en haut de la page vers chaque partie
    var wh = waterHTML();
    h += '<div class="rfilt jump">' + [['m-meteo', 'Météo'], wh ? ['m-eau', 'Eau'] : null, ['m-energie', 'Énergie'], ['m-piscine', 'Piscine'], ['m-regles', 'Règles']].filter(Boolean).map(function (x, i) { return '<button data-jump="' + x[0] + '"' + ((jumpOn || 'm-meteo') === x[0] ? ' class="on"' : '') + '>' + x[1] + '</button>'; }).join('') + '</div>';
    h += '<div class="lbl" id="m-meteo">Météo</div>' + meteoHTML() + outTempHTML();
    if (wh) h += '<div class="lbl" id="m-eau">Eau</div>' + wh;
    h += '<div class="lbl" id="m-energie">Énergie</div><div class="card2 flat">' +
      '<button class="row" data-cost><span class="ic" style="color:#FF8A5B">' + icon('flame') + '</span><span><b>Coût total</b><small>Gaz, électricité et eau · en €</small></span><span class="val">›</span></button>' +
      pis.items.filter(function (it) { return it.type === 'tuya-meter'; }).map(rowHTML).join('') +
      sdb.items.filter(function (it) { return it.type === 'tuya-meter'; }).map(rowHTML).join('') + '</div>';
    // Piscine : trois volets repliables (électrolyseur et qualité de l'eau, pompe à chaleur, températures)
    h += '<div class="lbl" id="m-piscine">Piscine</div>';
    var byId = function (id) { return pis.items.filter(function (it) { return String(it.id) === String(id); }); };
    var exo = pis.items.filter(function (it) { return it.type === 'iaqua-exo'; })[0], hp = pis.items.filter(function (it) { return it.type === 'iaqua-hp'; })[0];
    var X = IQ && IQ.exo, Hp = IQ && IQ.hp;
    // historique de connexion de l'électrolyseur : coupures du Wi-Fi (hors ligne affiché seulement après 5 min)
    var iqLogHTML = function (x) {
      var lg = (x && x.log) || [], rows = [], t0 = null, now = Date.now(), i;
      var fh = function (t) { return new Date(t).toLocaleString('fr-FR', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }); };
      var fd = function (ms) { var m = Math.max(1, Math.round(ms / 60000)); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60 ? ('0' + (m % 60)).slice(-2) : ''); };
      for (i = 0; i < lg.length; i++) { if (!lg[i][1]) t0 = lg[i][0]; else if (t0 != null) { rows.push([t0, lg[i][0]]); t0 = null; } }
      if (t0 != null) rows.push([t0, null]);
      var n24 = rows.filter(function (r) { return r[0] > now - 86400000; }).length;
      var sum = !lg.length ? 'aucune coupure relevée' : n24 + ' décrochage' + (n24 > 1 ? 's' : '') + ' en 24 h';
      return '<details class="nq"><summary><span class="nq-i">i</span>Historique de connexion · ' + sum + '</summary><div class="note-q nq-in">' +
        (x && x.raw === false && x.online ? '<p>Le Wi-Fi a décroché il y a moins de 5 min : l’appareil reste affiché en ligne le temps qu’il se reconnecte.</p>' : '') +
        (rows.length ? rows.slice(-15).reverse().map(function (r) { return '<p>' + fh(r[0]) + ' · ' + (r[1] ? 'coupé ' + fd(r[1] - r[0]) + ', reconnecté à ' + new Date(r[1]).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : 'hors ligne, pas encore reconnecté') + '</p>'; }).join('') : '<p>Chaque coupure sera notée ici avec son heure et sa durée.</p>') +
        '<p>Relevé quand l’appli ou le serveur interroge l’appareil : une coupure très courte peut ne pas apparaître.</p></div></details>';
    };
    var acc = function (k, ic, title, sum, pill, body) {
      return '<details class="acc2 pacc" data-pacc="' + k + '"' + (PACC[k] ? ' open' : '') + '><summary><span class="ic">' + icon(ic) + '</span><span class="alr-t"><b>' + esc(title) + '</b><small>' + esc(sum) + '</small></span>' +
        (pill ? '<span class="pill2 ' + pill[0] + '">' + esc(pill[1]) + '</span>' : '') + icon('down') + '</summary><div class="pacc-b">' + body + '</div></details>';
    };
    if (exo) h += acc('exo', 'drop', 'Électrolyseur et qualité de l’eau',
      [X && X.ph != null ? 'pH ' + fmt(X.ph, 1) : null, 'Redox ' + fmt(num(3557563), 0) + ' mV', 'Sel ' + fmt(num(3557566) > 100 ? num(3557566) / 1000 : num(3557566), 1) + ' g/L', X && X.swc != null ? 'Chlore ' + X.swc + ' %' : null].filter(Boolean).join(' · '),
      X ? (X.online ? ['ok', X.pump ? 'Filtration' : 'Connecté'] : ['bad', 'Hors ligne' + (X.since ? ' · ' + offDur(X.since) : '')]) : null,
      rowHTML(exo) + iqLogHTML(X) + '<div class="acc2b">' + [3557563, 3557566].map(byId).reduce(function (a, b) { return a.concat(b); }, []).map(rowHTML).join('') + '</div>');
    if (hp) h += acc('hp', 'flame', 'Pompe à chaleur',
      [Hp && Hp.setpoint != null ? 'Consigne ' + fmt(Hp.setpoint, 1) + '°' : null, Hp && Hp.water != null ? 'Eau ' + fmt(Hp.water, 1) + '°' : null].filter(Boolean).join(' · ') || '—',
      Hp ? (!Hp.online ? ['bad', 'Hors ligne' + (Hp.since ? ' · ' + offDur(Hp.since) : '')] : Hp.on ? ['heat', Hp.heating ? 'Chauffe' : 'En marche'] : ['', 'Arrêtée']) : null,
      rowHTML(hp));
    h += acc('temp', 'thermo', 'Températures', 'Eau ' + fmt(num(3557562), 1) + '° · Dôme ' + fmt(num(2999498), 1) + '°', null,
      '<div class="card2 flat">' + [3557562, 2999498].map(byId).reduce(function (a, b) { return a.concat(b); }, []).map(rowHTML).join('') + '</div>');
    h += '<div class="lbl" id="m-regles">Automatismes</div><div class="card2 flat"><button class="row" data-eedr><span class="ic" style="color:var(--cool)">' + icon('gear') + '</span><span><b>Règles eedomus</b><small>' +
      (EDR && EDR.list ? EDR.list.filter(function (x) { return x.a; }).length + ' actives sur ' + EDR.list.length + ' · voir, activer, désactiver' : 'Voir, activer, désactiver les règles de la box') + '</small></span><span class="val">›</span></button></div>';
    return h;
  }

  // Netatmo : la photo directe de la caméra met 4 à 16 s à venir. On garde la dernière sur l'iPhone, on l'affiche tout de suite et on la renouvelle derrière.
  var SNAP = {}, snapAt = {}, snapBusy = {};
  function snapGet(id) {
    if (SNAP[id] === undefined) { try { var o = JSON.parse(localStorage.getItem('maison-snap-' + id) || 'null'); SNAP[id] = o && o.img ? o : null; } catch (e) { SNAP[id] = null; } }
    return SNAP[id];
  }
  function snapRefresh() {
    if (!token || !CAMS || !CAMS.cameras) return;
    CAMS.cameras.forEach(function (c) {
      if (c.src === 'imou' || !c.snapshot || snapBusy[c.id] || Date.now() - (snapAt[c.id] || 0) < 90000) return;
      snapBusy[c.id] = true;
      api({ action: 'nt.snap', id: c.id }).then(function (j) {
        if (!j || !j.img) return;
        snapAt[c.id] = Date.now(); SNAP[c.id] = { at: j.at, img: j.img };
        try { localStorage.setItem('maison-snap-' + c.id, JSON.stringify(SNAP[c.id])); } catch (e) {}
        Array.prototype.forEach.call(document.querySelectorAll('img[data-sid]'), function (im) { if (im.getAttribute('data-sid') === c.id) im.src = j.img; });
      }).catch(function () { snapAt[c.id] = Date.now() - 60000; }).then(function () { snapBusy[c.id] = false; });
    });
  }
  function snapUrl(c) { if (c.src === 'netatmo') { var o = snapGet(c.id); if (o) return o.img; } return c.src === 'netatmo' ? 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==' : c.snapshot; }
  function camPreviewHTML(room) {
    var cams = roomCams(room);
    if (!cams.length) return '<div class="cam"><div>' + icon('cam') + '<br>' + ((room.camera && !CAMS) || (!IM) ? 'Chargement des caméras…' : 'Caméra indisponible') + '</div></div>';
    return '<div class="camstrip' + (cams.length === 1 ? ' one' : '') + '">' + cams.map(function (c) {
      return '<button class="camthumb" data-opencams="' + esc(c.id) + '">' + (c.snapshot ? '<img alt="" data-sid="' + esc(c.id) + '" src="' + esc(snapUrl(c)) + '" onerror="this.remove()">' : '') +
        '<span class="cname">' + esc(c.name) + '</span>' + (c.on ? '<span class="pill">LIVE</span>' : '<span class="pill off">Éteinte</span>') + '</button>';
    }).join('') + '</div>';
  }

  // ---------- Onglet Pièces (cartes + panneau) ----------
  var roomFilter = store.get('maison.roomf') || 'all', roomSheet = null;
  function roomStats(r) {
    var lights = r.items.filter(function (it) { return it.type === 'light'; }), on = lights.filter(isOn).length;
    var sh = r.items.filter(function (it) { return it.type === 'shutter'; });
    var up = sh.filter(function (i) { return shutterPos(i.id) === 'up'; }).length, down = sh.filter(function (i) { return shutterPos(i.id) === 'down'; }).length;
    var doors = r.items.filter(function (it) { return it.type === 'door'; }), openD = doors.filter(function (d) { return doorOpen(d.id); }).length;
    var parts = [];
    if (lights.length) parts.push(on ? on + ' lumière' + (on > 1 ? 's' : '') : 'éteint');
    if (sh.length) parts.push(sh.length > 1 ? (up === sh.length ? 'volets ouverts' : down === sh.length ? 'volets fermés' : up + '/' + sh.length + ' volets ouverts') : (up ? 'volet ouvert' : down ? 'volet fermé' : 'volet entrouvert'));
    if (doors.length) parts.push(openD ? 'porte ouverte' : 'porte fermée');
    r.items.forEach(function (it) {
      if (it.type === 'tuya-switch') parts.push(it.name.toLowerCase() + (tuOn(it.key) ? ' allumé' : ' éteint'));
      if (it.type === 'switch' && isOn(it)) parts.push(it.name.toLowerCase() + ' allumé');
      if (it.type === 'iaqua-exo' && IQ && IQ.exo && IQ.exo.ph != null) parts.push('pH ' + fmt(IQ.exo.ph, 1));
      if (it.type === 'garage') parts.push('porte de garage');
    });
    // Carte « Volets » de toute la maison : état de tous les volets
    var acts = r.items.filter(function (it) { return it.type === 'action' && (it.icon === 'up' || it.icon === 'down'); });
    if (acts.length && !sh.length) {
      var all = []; CFG.groups.forEach(function (g) { g.rooms.forEach(function (rm) { rm.items.forEach(function (it) { if (it.type === 'shutter') all.push(it); }); }); });
      var au = all.filter(function (i) { return shutterPos(i.id) === 'up'; }).length;
      parts.unshift(au === 0 ? 'tous fermés' : au === all.length ? 'tous ouverts' : au + ' / ' + all.length + ' ouverts');
    }
    if (!parts.length && r.items.some(function (it) { return it.type === 'sensor'; })) parts.push(r.items.filter(function (it) { return it.type === 'sensor'; }).length + ' mesures');
    return { lights: lights, on: on, sh: sh, openD: openD, acts: acts, text: parts.join(' · ') };
  }
  function roomsGridHTML() {
    var groups = CFG.groups.filter(function (g) { return g.rooms.length; });
    var h = '<div class="rfilt">' + [['all', 'Tout']].concat(groups.map(function (g, i) { return ['g' + i, g.name === 'Rez-de-chaussée' ? 'Rez-de-ch.' : g.name === 'Toute la maison' ? 'Volets' : g.name]; })).map(function (f) {
      return '<button class="' + (roomFilter === f[0] ? 'on' : '') + '" data-roomf="' + f[0] + '">' + esc(f[1]) + '</button>';
    }).join('') + '</div>';
    groups.forEach(function (g, gi) {
      if (roomFilter !== 'all' && roomFilter !== 'g' + gi) return;
      h += '<div class="lbl">' + esc(g.name) + '</div><div class="rgrid2' + (g.rooms.length === 1 ? ' one' : '') + '">' + g.rooms.map(function (r) {
        var s = roomStats(r), t = roomT(r), cam = roomHasCam(r);
        var q = '';
        if (s.lights.length) q += '<button class="qb' + (s.on ? ' l' : '') + '" data-lightall="' + r.id + '" aria-label="Lumières">' + icon('bulb') + '</button>';
        if (s.sh.length) q += '<button class="qb v" data-shutall="' + r.id + ':100" aria-label="Ouvrir les volets">' + icon('up') + '</button><button class="qb v" data-shutall="' + r.id + ':0" aria-label="Fermer les volets">' + icon('down') + '</button>';
        else s.acts.forEach(function (it) { q += '<button class="qb v" data-action="' + it.id + '" data-v="' + esc(it.value) + '" data-msg="' + esc(it.name) + '" aria-label="' + esc(it.name) + '">' + icon(it.icon) + '</button>'; });
        return '<div class="rc' + (s.on ? ' lit' : '') + (s.openD ? ' warn' : '') + '" data-roomopen="' + r.id + '" role="button" tabindex="0">' +
          '<div class="rc-hd"><b>' + esc(r.name) + '</b><span' + (r.temps ? ' class="rc-ts"' : '') + '>' + (r.temps ? roomTs(r).map(function (x) { return '<i>' + esc(x) + '</i>'; }).join('') : t == null ? '' : fmt(t, 1) + '°') + (cam ? icon('cam') : '') + '</span></div>' +
          '<small>' + esc(s.text || 'Détails') + '</small>' + (q ? '<div class="qa">' + q + '</div>' : '<div class="qa"><span class="qa-more">Détails ›</span></div>') + '</div>';
      }).join('') + '</div>';
    });
    return h;
  }
  function openRoomSheet(id) {
    roomSheet = id; sheet.scrollTop = 0; openSheet('room');
    var r = findRoom(id); if (!r) return;
    if (r.items.some(function (it) { return /^tuya-/.test(it.type); })) refreshTuya(true);
    if (r.items.some(function (it) { return /^iaqua-/.test(it.type); })) refreshIq(true);
    if (r.camera) loadCams(false); if (roomHasCam(r)) loadImou(false);
  }
  function allShutters() {
    var list = []; CFG.groups.forEach(function (g) { g.rooms.forEach(function (rm) { var sh = rm.items.filter(function (it) { return it.type === 'shutter'; }); if (sh.length) list.push({ room: rm, sh: sh }); }); });
    return list;
  }
  function renderShuttersSheet(r) {
    var groups = allShutters(), all = []; groups.forEach(function (g) { all = all.concat(g.sh); });
    var up = all.filter(function (i) { return shutterPos(i.id) === 'up'; }).length, down = all.filter(function (i) { return shutterPos(i.id) === 'down'; }).length;
    var h = '<div class="sh-hd"><h2>Volets</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    h += '<div class="rs-sub">' + (up === 0 ? 'Tous fermés' : up === all.length ? 'Tous ouverts' : up + ' ouverts sur ' + all.length) + '</div>';
    h += '<div class="shblock"><div class="shb-hd"><span><b>Toute la maison</b><small>' + all.length + ' volets</small></span>' +
      '<span class="tri"><button data-shutall="*:100" class="' + (up === all.length ? 'on' : '') + '" aria-label="Tout ouvrir">' + icon('up') + '</button><button data-shutall="*:240" aria-label="Tout arrêter">' + icon('stop') + '</button><button data-shutall="*:0" class="' + (down === all.length ? 'on' : '') + '" aria-label="Tout fermer">' + icon('down') + '</button></span></div></div>';
    groups.forEach(function (g) {
      var gu = g.sh.filter(function (i) { return shutterPos(i.id) === 'up'; }).length;
      h += '<div class="shblock"><div class="shb-hd"><span><b>' + esc(g.room.name) + '</b><small>' + (g.sh.length > 1 ? (gu === 0 ? 'fermés' : gu === g.sh.length ? 'ouverts' : gu + ' / ' + g.sh.length + ' ouverts') : (gu ? 'ouvert' : 'fermé')) + '</small></span>' +
        (g.sh.length > 1 ? '<span class="tri"><button data-shutall="' + g.room.id + ':100" aria-label="Ouvrir">' + icon('up') + '</button><button data-shutall="' + g.room.id + ':240" aria-label="Stop">' + icon('stop') + '</button><button data-shutall="' + g.room.id + ':0" aria-label="Fermer">' + icon('down') + '</button></span>' : '') + '</div>' +
        '<div class="shlist">' + g.sh.map(rowHTML).join('') + '</div></div>';
    });
    var settings = r.items.filter(function (it) { return it.type === 'yesno'; });
    if (settings.length) h += '<div class="lbl" style="margin-left:4px">Réglages</div><div class="card2 flat rs-list">' + settings.map(rowHTML).join('') + '</div>';
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }
  function renderRoomSheet() {
    var r = findRoom(roomSheet); if (!r) return;
    if (r.id === 'volets') return renderShuttersSheet(r);
    var s = roomStats(r), t = roomT(r), h = '';
    h += '<div class="sh-hd"><h2>' + esc(r.name) + '</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    h += '<div class="rs-sub">' + esc((r.temps ? roomTs(r) : [t == null ? null : fmt(t, 1) + '°']).concat([s.text]).filter(Boolean).join(' · ')) + '</div>';
    if (roomHasCam(r)) h += camPreviewHTML(r);
    if (s.lights.length) {
      h += '<div class="ltiles">' + s.lights.map(function (it) {
        var on = isOn(it);
        return '<button class="lt2' + (on ? ' on' : '') + (pending[it.id] ? ' busy' : '') + '" data-light="' + it.id + '"><span class="lt2-hd">' + icon('bulb') + '<span class="sw"></span></span><b>' + esc(it.name) + '</b><small>' + (on ? 'Allumée' : 'Éteinte') + '</small></button>';
      }).join('') + '</div>';
      // couleurs des lampes Hue de la pièce
      var colL = s.lights.filter(function (it) { return it.color; });
      if (colL.length) h += '<div class="card2 flat lcols">' + colL.map(function (it) { return '<div class="lcrow"><span><b>' + esc(it.name) + '</b><small>' + esc(colorName(it.color)) + '</small></span><div class="lcol">' + (CFG.lightColors || []).map(function (c) { var cur = String((STATES[it.color] || {}).value || '') === c[0]; return '<button class="' + (cur ? 'on' : '') + '" style="background:' + c[2] + '" data-lcolor="' + it.color + '|' + c[0] + '|' + it.id + '" aria-label="' + esc(c[1]) + '"></button>'; }).join('') + '</div></div>'; }).join('') + '</div>';
    }
    if (s.sh.length) {
      var up = s.sh.filter(function (i) { return shutterPos(i.id) === 'up'; }).length, down = s.sh.filter(function (i) { return shutterPos(i.id) === 'down'; }).length;
      h += '<div class="shblock"><div class="shb-hd"><span><b>' + (s.sh.length > 1 ? s.sh.length + ' volets' : 'Volet') + '</b><small>' + (up === s.sh.length ? 'Ouverts' : down === s.sh.length ? 'Fermés' : up + ' ouvert' + (up > 1 ? 's' : '') + ' sur ' + s.sh.length) + '</small></span>' +
        '<span class="tri"><button data-shutall="' + r.id + ':100" class="' + (up === s.sh.length ? 'on' : '') + '" aria-label="Tout ouvrir">' + icon('up') + '</button><button data-shutall="' + r.id + ':240" aria-label="Stop">' + icon('stop') + '</button><button data-shutall="' + r.id + ':0" class="' + (down === s.sh.length ? 'on' : '') + '" aria-label="Tout fermer">' + icon('down') + '</button></span></div>' +
        (s.sh.length > 1 ? '<div class="shlist">' + s.sh.map(rowHTML).join('') + '</div>' : '') + '</div>';
    }
    var others = r.items.filter(function (it) { return it.type !== 'light' && it.type !== 'shutter'; });
    var pools = others.filter(function (it) { return /^iaqua-/.test(it.type); }), rest = others.filter(function (it) { return !/^iaqua-/.test(it.type); });
    h += pools.map(rowHTML).join('');
    if (rest.length) h += '<div class="card2 flat rs-list">' + rest.map(rowHTML).join('') + '</div>';
    h += doorHistHTML(r);
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }
  // Historique des ouvertures / fermetures des portes de la pièce (Cellier, Entrée, Garage) : journal « portes » du serveur, 30 jours
  function doorHistHTML(r) {
    var ids = r.items.filter(function (it) { return CFG.status.doors.indexOf(it.id) >= 0 || it.id === CFG.dock.garage; }).map(function (it) { return String(it.id); });
    if (!ids.length) return '';
    loadLogs('doors', true);
    var L = LOGS.doors, d = L && L.data, h = '<div class="lbl" style="margin:14px 0 6px 4px">Historique · ouvertures et fermetures</div>';
    if (!d) return h + '<p class="muted">Lecture de l\'historique eedomus…</p>';
    var evs = d.events.filter(function (e) { return ids.indexOf(String(e.id)) >= 0 && !/en attente/i.test(e.text); });
    if (!evs.length) return h + '<p class="muted">Aucune ouverture sur les 30 derniers jours.</p>';
    var cur = '', out = '';
    evs.slice(0, 60).forEach(function (e) {
      var dl = dayLabel(e.date), dt = new Date(e.date.replace(' ', 'T')), isGar = String(e.id) === String(CFG.dock.garage);
      var open = /ouvert|ouverture/i.test(e.text), stop = /stop|arr[eê]t/i.test(e.text);
      if (dl !== cur) { if (cur) out += '</div>'; cur = dl; out += '<div class="dh-day">' + esc(dl) + (/^(Aujourd|Hier)/.test(dl) ? ' · ' + dt.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }) : '') + '</div><div class="card2 flat rs-list">'; }
      var lab = isGar ? (stop ? 'Arrêt demandé' : 'Commande ouvrir / fermer') : (open ? 'Ouverte' : /ferm/i.test(e.text) ? 'Fermée' : e.text);
      out += '<div class="row dh-row"><span class="ic' + (open ? ' warnc' : '') + '">' + icon(isGar ? 'garage' : 'door') + '</span><span><b>' + esc(lab) + '</b>' + (ids.length > 1 ? '<small>' + esc(e.name) + '</small>' : '') + '</span><span class="dh-t">' + dt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + '</span></div>';
    });
    return h + out + '</div>' + (ids.some(function (i) { return i === String(CFG.dock.garage); }) ? '<p class="muted" style="margin:6px 4px">La porte de garage n’a pas de capteur : on voit les commandes envoyées.</p>' : '') +
      (evs.length > 60 ? '<p class="muted" style="margin:6px 4px">' + evs.length + ' changements, les 60 derniers sont affichés.</p>' : '') + '<button class="act" style="margin:8px 0 0;width:100%" data-logs="doors">Journal de toutes les portes ›</button>';
  }
  function roomsHTML() {
    return CFG.groups.map(function (g) {
      return '<div class="sec-hd"><h2>' + esc(g.name) + '</h2></div><div class="acc">' + g.rooms.map(function (r) {
        var o = r.id === openRoom, t = roomT(r);
        var hasCam = roomHasCam(r);
        if (o && r.camera) loadCams(false);
        if (o && hasCam) loadImou(false);
        return '<div class="acc-item' + (o ? ' open' : '') + '" id="room-' + r.id + '"><button class="acc-head" data-room="' + r.id + '" aria-expanded="' + o + '">' +
          '<span><b>' + esc(r.name) + '</b>' + marks(r) + '</span><span class="temp">' + (t == null ? '' : fmt(t, 1) + '°') + '</span><span class="chev">' + icon('down') + '</span></button>' +
          (o ? '<div class="acc-body">' + (hasCam ? camPreviewHTML(r) : '') + r.items.map(rowHTML).join('') + '</div>' : '') +
          '</div>';
      }).join('') + '</div>';
    }).join('');
  }

  // pièce avec plusieurs températures nommées (ex. piscine : Eau, Dôme)
  function roomTs(r) { return (r.temps || []).map(function (x) { var v = num(x[0]); return v == null ? null : x[1] + ' ' + fmt(v, 1) + '°'; }).filter(Boolean); }
  function roomT(r) {
    if (r.ntTemp && NT && NT.rooms) { var nr = NT.rooms.filter(function (x) { return String(x.id) === String(r.ntTemp); })[0]; if (nr && nr.temp != null) return nr.temp; }
    return r.temp ? num(r.temp) : null;
  }
  var TITLES = { home: 'Accueil', rooms: 'Pièces', climate: 'Climat', cams: 'Caméras', alarm: 'Alarme', more: 'Plus' };
  // Notes explicatives : repliées derrière un « ⓘ » (on touche pour lire), pour alléger les écrans
  var NQ_OPEN = {};
  function infoize(root) {
    Array.prototype.forEach.call(root.querySelectorAll('p.note-q:not(.nq-in)'), function (p) {
      var k = (p.textContent || '').slice(0, 40), d = document.createElement('details');
      d.className = 'nq'; if (NQ_OPEN[k]) d.open = true;
      d.innerHTML = '<summary><span class="nq-i">i</span>En savoir plus</summary>';
      p.parentNode.insertBefore(d, p); p.classList.add('nq-in'); d.appendChild(p);
      d.addEventListener('toggle', function () { NQ_OPEN[k] = d.open; });
    });
  }
  try { new MutationObserver(function () { infoize(sheet); fbApply(); }).observe(sheet, { childList: true }); } catch (e) {}
  sheet.addEventListener('change', function (e) {
    var t = e.target; if (!t || !ED || !t.dataset || !t.dataset.edC) return;
    edSet(t.dataset.edC, t.type === 'checkbox' ? t.checked : t.value);
    var y = sheet.scrollTop; renderEedr(); sheet.scrollTop = y;
  });
  sheet.addEventListener('input', function (e) {
    var t = e.target; if (!t) return;
    if (t.id === 'ed-name' && ED) { ED.name = t.value; edArm = false; return; }
    if (t.id === 'ed-pq' && EDP) { EDP.q = t.value; var pl = document.getElementById('ed-plist'); if (pl) pl.innerHTML = edPListHTML(); return; }
    if (ED && t.dataset && t.dataset.edC && t.type === 'text') { edSet(t.dataset.edC, t.value); return; }
  });
  sheet.addEventListener('input', function (e) { if (e.target && e.target.id === 'er-q') { ER.q = e.target.value; var el = document.getElementById('er-list'); if (el) el.innerHTML = erListHTML(); } });
  function render() {
    if (!CFG || !token) return;
    var y = app.scrollTop, body;
    if (TAB === 'rooms') body = roomsGridHTML();
    else if (TAB === 'climate') body = climateHTML();
    else if (TAB === 'cams') body = camsTabHTML();
    else if (TAB === 'more') body = moreHTML();
    else if (TAB === 'alarm') body = alarmHTML();
    else body = homeHTML();
    var d = new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    app.innerHTML =
      '<header class="hd2"><div><small>' + (TAB === 'home' ? esc(d.charAt(0).toUpperCase() + d.slice(1)) + (userName ? ' · ' + esc(userName) : '') : '&nbsp;') + '</small><h1>' + TITLES[TAB] + '</h1></div>' +
      '<div class="hd-r"><div class="sync' + (offline ? ' off' : '') + '"><i></i>' + (offline ? 'Hors ligne' : lastOk ? ago(lastOk) : '…') + '</div>' +
      (TAB === 'home' ? '<button class="gear" data-notifs aria-label="Notifications">' + icon('bell') + (notifUnread() ? '<span class="cnt">' + notifUnread() + '</span>' : '') + '</button>' : '') +
      (TAB === 'home' ? '<button class="gear' + (newVersion ? ' dot' : '') + '" data-settings aria-label="Réglages">' + icon('gear') + '</button>' : '') + '</div></header>' +
      body + '<div class="foot">Maison v' + esc(LOG ? LOG.version : '…') + (lastOk ? ' · mis à jour ' + ago(lastOk) : '') + '</div>';
    app.scrollTop = y;
    tabsEl.hidden = false;
    Array.prototype.forEach.call(tabsEl.querySelectorAll('[data-tab]'), function (b) { b.classList.toggle('on', b.dataset.tab === TAB); });
    var mb = tabsEl.querySelector('[data-tab="more"]'); if (mb) mb.classList.toggle('dot', newVersion);
    if (!sheet.hidden && sheet.dataset.view === 'room' && !document.querySelector('#sheet .slide.dragging')) renderRoomSheet();
    if (!sheet.hidden && sheet.dataset.view === 'logs') renderLogs();
    var v = TAB === 'cams' && liveCam && document.getElementById('v-' + liveCam);
    attachLives(v ? v.parentNode : null);
    fbApply(); infoize(app);
  }

  function setup() {
    tabsEl.hidden = true;
    app.innerHTML = '<div class="setup"><h1>Maison</h1><p>Cette appli n\'est pas encore reliée à ta maison. Ouvre le lien d\'installation (QR code) depuis cet iPhone.</p></div>';
  }

  // ---------- Panneaux plein écran : caméras et réglages ----------
  function openSheet(view) {
    sheet.dataset.view = view; sheet.hidden = false; document.body.classList.add('noscroll');
    if (view === 'cams') { loadCams(true); loadImou(false); renderCams(); }
    else if (view === 'rec') renderRec();
    else if (view === 'summary') renderSummary();
    else if (view === 'energy') renderEnergy();
    else if (view === 'cost') renderCost();
    else if (view === 'water') renderWater();
    else if (view === 'costappl') renderCostAppl();
    else if (view === 'car') renderCar();
    else if (view === 'timers') renderTimers();
    else if (view === 'agenda') { loadAgenda(true); renderAgenda(); }
    else if (view === 'eedr') { edrLoad(false); renderEedr(); }
    else if (view === 'plans') renderPlans();
    else if (view === 'logs') renderLogs();
    else if (view === 'notifs') renderNotifs();
    else if (view === 'heatlog') renderHeatLog();
    else if (view === 'room') renderRoomSheet();
    else if (view === 'graph') renderGraph();
    else if (view === 'plan') renderPlan();
    else renderSettings();
  }
  function closeSheet() {
    if (PFS) { PFS = false; document.body.classList.remove('pfs'); }
    sheet.hidden = true; sheet.innerHTML = ''; liveCam = null; liveHd = true; REC = null; ENG = null; TED = null; AGE = null; AGN = false; PE = null; GR = null; roomSheet = null; logsView = null; HL = null; document.body.classList.remove('noscroll');
  }

  // ---------- Plannings Netatmo : liste, création, modification (comme l'appli Netatmo) ----------
  var PLANS = null, PE = null, plansBusy = false;
  var DAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
  var ZTYPE = { 0: 'Confort', 1: 'Nuit', 5: 'Éco', 8: 'Confort+', 4: 'Personnalisée' };
  var ZCOL = { 0: '#FF8A5B', 1: '#7C83FF', 5: '#4ADE80', 8: '#F4B860' };
  var ZPAL = ['#38BDF8', '#F472B6', '#A3E635', '#FBBF24', '#C084FC', '#2DD4BF', '#FB7185', '#60A5FA'];
  function zName(z) { return z.name || ZTYPE[z.type] || 'Ambiance'; }
  // couleur choisie pour une ambiance (gardée sur l'iPhone et sur le serveur de la maison), sinon couleur par défaut
  var ZCUS = {}; try { ZCUS = JSON.parse(localStorage.getItem('maison-zcol') || '{}') || {}; } catch (e) {}
  var ZCHOICE = ['#7C83FF', '#60A5FA', '#38BDF8', '#2DD4BF', '#4ADE80', '#A3E635', '#FACC15', '#F4B860', '#FB923C', '#FF8A5B', '#F87171', '#F472B6', '#C084FC', '#94A3B8'];
  function zKey(z) { return (PE ? PE.src : '') + '|' + z.id; }
  function zColor(z) { return ZCUS[zKey(z)] || ZCOL[z.type] || ZPAL[z.id % ZPAL.length]; }
  function zSetColor(z, c) {
    ZCUS[zKey(z)] = c; try { localStorage.setItem('maison-zcol', JSON.stringify(ZCUS)); } catch (e) {}
    api({ action: 'pt.zcol', key: zKey(z), col: c }).then(function (j) { if (j.all) { ZCUS = Object.assign({}, j.all, ZCUS); } }).catch(function () {});
  }
  function hmOf(o) { var m = o % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); }
  function roomName(id) { var r = (PLANS && PLANS.rooms || []).filter(function (x) { return String(x.id) === String(id); })[0]; return r ? r.name : 'Pièce'; }
  function loadPlans(fresh) {
    plansBusy = true;
    return api({ action: 'nt.schedules', fresh: !!fresh }).then(function (j) { PLANS = j; plansBusy = false; })
      .catch(function () { plansBusy = false; toast('Netatmo ne répond pas, réessaie', true); });
  }
  function openPlans() { PE = null; sheet.scrollTop = 0; openSheet('plans'); loadPlans(true).then(function () { if (sheet.dataset.view === 'plans') renderPlans(); }); }
  function renderPlans() {
    var h = '<div class="sh-hd"><h2>Plannings</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    if (!PLANS) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">Lecture des plannings Netatmo…</p></div>'; return; }
    h += '<div class="plist">' + PLANS.schedules.map(function (s) {
      var zs = s.zones.map(function (z) { return '<i style="background:' + zColor(z) + '"></i>'; }).join('');
      var card = '<div class="pcard' + (s.selected ? ' on' : '') + '"><div class="pc-hd"><b>' + esc(s.name) + '</b>' + (s.selected ? '<span class="pill2 ok">Actif</span>' : '') + '</div>' +
        '<small>' + s.zones.length + ' ambiances · ' + s.timetable.length + ' plages</small><div class="zdots">' + zs + '</div>' +
        '<div class="pc-btns">' + (s.selected ? '' : '<button class="act" data-pactivate="' + esc(s.id) + '">Activer</button>') +
        '<button class="act" data-pdup="' + esc(s.id) + '">Dupliquer</button><button class="act primary" data-pedit="' + esc(s.id) + '">Modifier</button></div></div>';
      // glisser vers la gauche : fait apparaître « Supprimer » (à toucher puis confirmer) ; jamais pour le planning actif
      return '<div class="nf-sw pl-sw" data-pldel="' + esc(s.id) + '"><button class="nf-del" data-plswdel="' + esc(s.id) + '"' + (s.selected ? '' : ' data-confirm') + '><span>' + (s.selected ? 'Actif' : 'Supprimer') + '</span></button><div class="lg pll">' + card + '</div></div>';
    }).join('') + '</div>';
    if (PLANS.deleted && PLANS.deleted.length) h += '<div class="lbl">Supprimés récemment</div><div class="card2 flat rs-list">' + PLANS.deleted.slice().reverse().map(function (x) {
      return '<div class="row"><span class="ic">' + icon('cal') + '</span><span><b>' + esc(x.name) + '</b><small>supprimé le ' + esc(new Date(x.at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) + ' à ' + new Date(x.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })) + '</small></span><button class="act" data-prestore="' + x.at + '">Rétablir</button></div>';
    }).join('') + '</div>';
    h += '<button class="act wide" data-pnew>' + icon('cal') + 'Nouveau planning</button>';
    h += '<p class="note-q">Un nouveau planning part d\'une copie du planning actif, que tu modifies ensuite. Glisse un planning vers la gauche pour le supprimer (sauf le planning actif) ; il reste quelques jours dans « Supprimés récemment ».</p>';
    sheet.innerHTML = '<div class="sh-in">' + h + '</div>';
  }
  function clonePlan(s) { return JSON.parse(JSON.stringify({ id: s.id, name: s.name, hg: s.hg, away: s.away, zones: s.zones, timetable: s.timetable })); }
  function createPlan(from, name) {
    var c = clonePlan(from); delete c.id; c.name = name.slice(0, 30);
    toast('Création du planning…');
    api({ action: 'nt.createschedule', schedule: c }).then(function () {
      toast('Planning « ' + c.name + ' » créé'); return loadPlans(true);
    }).then(function () { if (sheet.dataset.view === 'plans') renderPlans(); })
      .catch(function (e) { toast(e.message === 'invalid' ? 'Planning refusé' : 'Netatmo ne répond pas, réessaie', true); });
  }
  // ---- Éditeur ----
  function openPlan(id) {
    var s = PLANS.schedules.filter(function (x) { return String(x.id) === String(id); })[0]; if (!s) return;
    PE = { src: s.id, data: clonePlan(s), tab: 'week', day: (new Date().getDay() + 6) % 7, dirty: false, copy: null, zopen: null };
    api({ action: 'pt.zcol' }).then(function (j) { if (j.all) { var ch = false; Object.keys(j.all).forEach(function (k) { if (!ZCUS[k]) { ZCUS[k] = j.all[k]; ch = true; } }); if (ch && PE) renderPlan(); } }).catch(function () {});
    if (!PTS) api({ action: 'pt.names' }).then(function (j) {
      PTS = j.all || {}; if (!PE || PE.dirty || PE.T.open) return;
      var mine = false; try { mine = !!localStorage.getItem('maison-ptt-' + PE.src); } catch (e) {}
      if (mine && !PTS[String(PE.src)]) return ptSaveNames(); // noms gardés sur cet iPhone : copie de secours sur le serveur
      ptBuild(); if (sheet.dataset.view === 'plan') renderPlan();
    }).catch(function () {});
    ptBuild();
    sheet.scrollTop = 0; openSheet('plan');
  }
  function peTT() { return PE.data.timetable; }
  function peSort() {
    peTT().sort(function (a, b) { return a.o - b.o; });
    // Netatmo exige une plage le lundi à 00:00 : on la recrée avec l'ambiance en vigueur en fin de semaine
    if (!peTT().length || peTT()[0].o !== 0) { var last = peTT()[peTT().length - 1]; peTT().unshift({ o: 0, z: last ? last.z : PE.data.zones[0].id }); }
  }
  function zoneById(id) { return PE.data.zones.filter(function (z) { return z.id === id; })[0]; }
  function zoneAt(o) { var cur = peTT()[peTT().length - 1]; peTT().forEach(function (t) { if (t.o <= o) cur = t; }); return cur ? cur.z : null; }
  // ---------- Journées types (Netatmo garde une seule liste de plages pour la semaine) ----------
  // À l'ouverture, les jours identiques sont regroupés en « journées types » ; à chaque changement, la semaine est recalculée.
  var PT_COL = ['#5BA8FF', '#FF8A5B', '#4CD38A', '#C08BFF', '#F4B860', '#38BDF8', '#F87171'];
  function ptNames() { try { return JSON.parse(localStorage.getItem('maison-ptn-' + PE.src) || '{}') || {}; } catch (e) { return {}; } }
  function ptKey(t) { return PE.T.days.map(function (x, d) { return x === t.id ? d : null; }).filter(function (d) { return d != null; }).join(','); }
  function ptAuto(days) {
    var k = days.join(',');
    if (k === '0,1,2,3,4') return 'Semaine'; if (k === '5,6') return 'Week-end'; if (k === '0,1,2,3,4,5,6') return 'Tous les jours';
    if (days.length === 1) return DAYS[days[0]];
    return null; // nommée ensuite « Type A », « Type B »…
  }
  // Netatmo ne connaît que les jours : les journées types (noms, et celles attribuées à aucun jour) sont gardées sur l'iPhone
  // copie sur le serveur de la maison (si l'iPhone efface ses données, ou si Netatmo change le numéro du planning)
  var PTS = null;
  function ptSaved() {
    var own = []; try { own = JSON.parse(localStorage.getItem('maison-ptt-' + PE.src) || '[]') || []; } catch (e) {}
    if (own.length) return own;
    // sinon : noms connus pour les mêmes horaires, sur le serveur ou sous un autre numéro de planning gardé sur l'iPhone
    var all = [];
    if (PTS) Object.keys(PTS).forEach(function (k) { all = all.concat(k === String(PE.src) ? (PTS[k].types || []) : []); });
    if (PTS) Object.keys(PTS).forEach(function (k) { if (k !== String(PE.src)) all = all.concat(PTS[k].types || []); });
    try { for (var i = 0; i < localStorage.length; i++) { var lk = localStorage.key(i); if (lk && lk.indexOf('maison-ptt-') === 0) all = all.concat(JSON.parse(localStorage.getItem(lk) || '[]') || []); } } catch (e) {}
    return all;
  }
  function ptSaveNames() {
    var n = ptNames(); PE.T.types.forEach(function (t) { var k = ptKey(t); if (k) n[k] = t.name; });
    try {
      localStorage.setItem('maison-ptn-' + PE.src, JSON.stringify(n));
      localStorage.setItem('maison-ptt-' + PE.src, JSON.stringify(PE.T.types.map(function (t) { return { name: t.name, sl: t.sl, col: t.col }; })));
    } catch (e) {}
    api({ action: 'pt.names', src: String(PE.src), names: n, types: PE.T.types.map(function (t) { return { name: t.name, sl: t.sl, col: t.col }; }) }).then(function (j) { PTS = j.all || PTS; }).catch(function () {});
  }
  function ptBuild() {
    var sig = {}, types = [], days = [], names = ptNames();
    if (!Object.keys(names).length && PTS && PTS[String(PE.src)]) names = PTS[String(PE.src)].names || {};
    for (var d = 0; d < 7; d++) {
      var st = d * 1440, sl = [[0, zoneAt(st)]];
      peTT().forEach(function (t) { if (t.o > st && t.o < st + 1440) sl.push([t.o - st, t.z]); });
      var k = JSON.stringify(sl);
      if (!sig[k]) { sig[k] = { id: types.length + 1, sl: sl, d: [] }; types.push(sig[k]); }
      sig[k].d.push(d); days.push(sig[k].id);
    }
    var letter = 0, saved = ptSaved(), bySl = {};
    var colSl = {}, colNm = {}; saved.forEach(function (x) { bySl[JSON.stringify(x.sl)] = x.name; if (x.col) { colSl[JSON.stringify(x.sl)] = x.col; colNm[x.name] = x.col; } });
    types.forEach(function (t, i) { t.name = bySl[JSON.stringify(t.sl)] || names[t.d.join(',')] || ptAuto(t.d) || 'Type ' + 'ABCDEFG'.charAt(letter++); t.col = colSl[JSON.stringify(t.sl)] || colNm[t.name] || PT_COL[i % PT_COL.length]; delete t.d; });
    // journées types créées mais attribuées à aucun jour : on les remet
    saved.forEach(function (x) {
      if (types.length >= 7 || types.some(function (t) { return JSON.stringify(t.sl) === JSON.stringify(x.sl); })) return;
      if (!x.sl || !x.sl.length || !x.sl.every(function (b) { return PE.data.zones.some(function (z) { return z.id === b[1]; }); })) return;
      types.push({ id: types.length + 1, name: x.name, sl: x.sl, col: x.col || PT_COL[types.length % PT_COL.length] });
    });
    PE.T = { types: types, days: days, open: null, blk: null, nid: types.length + 1 };
  }
  setInterval(function () { var m = new Date().getHours() * 60 + new Date().getMinutes(); document.querySelectorAll('.pt-nowl').forEach(function (e) { e.style.left = (m / 1440 * 100).toFixed(2) + '%'; var t = e.querySelector('em'); if (t) t.textContent = String(Math.floor(m / 60)).padStart(2, '0') + 'h' + String(m % 60).padStart(2, '0'); }); }, 30000);
  function ptSwipeDel(id) {
    if (!PE || !PE.T) return;
    if (PE.T.days.some(function (x) { return x === id; })) { toast('Utilisée dans la semaine : attribue d’abord ces jours à une autre journée type', true); return renderPlan(); }
    if (PE.T.types.length <= 1) return renderPlan();
    var t = ptType(id); PE.T.types = PE.T.types.filter(function (x) { return x.id !== id; }); ptSaveNames(); renderPlan();
    toast('« ' + (t ? t.name : 'Journée type') + ' » supprimée');
  }
  function ptType(id) { return PE.T.types.filter(function (t) { return t.id === id; })[0]; }
  // Recalcule la semaine Netatmo à partir des journées types (en retirant les plages qui ne changent rien)
  function ptCompile() {
    var tt = [];
    PE.T.days.forEach(function (id, d) { ptType(id).sl.forEach(function (x) { tt.push({ o: d * 1440 + x[0], z: x[1] }); }); });
    PE.data.timetable = tt.filter(function (t, i) { return i === 0 || t.z !== tt[i - 1].z; });
    ptSaveNames(); peChanged();
  }
  function zTemp(z) {
    var ts = (z && z.rooms || []).map(function (r) { return r.t; }); if (!ts.length) return '—';
    var mn = Math.min.apply(null, ts), mx = Math.max.apply(null, ts);
    return mn === mx ? fmt(mn, 1) + '°' : fmt(mn, 1) + '–' + fmt(mx, 1) + '°';
  }
  function ptBar(sl) {
    return '<div class="dbar">' + sl.map(function (x, i) { var to = i + 1 < sl.length ? sl[i + 1][0] : 1440, z = zoneById(x[1]) || {}; return '<span style="flex:' + (to - x[0]) + ';background:' + zColor(z) + '"></span>'; }).join('') +
      '</div><div class="dbar-t">' + [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24].map(function (hh) { return '<span style="left:' + (hh / 24 * 100) + '%" class="' + (hh % 6 ? 'm' : '') + '"><i></i>' + hh + (hh % 6 ? '' : 'h') + '</span>'; }).join('') + '</div>'; // graduation toutes les 2 h
  }
  function ptDaysTxt(t) {
    var ds = PE.T.days.map(function (x, d) { return x === t.id ? d : null; }).filter(function (d) { return d != null; });
    if (!ds.length) return 'aucun jour';
    if (ds.length > 2 && ds[ds.length - 1] - ds[0] === ds.length - 1) return DAYS[ds[0]].slice(0, 3).toLowerCase() + ' → ' + DAYS[ds[ds.length - 1]].slice(0, 3).toLowerCase();
    return ds.map(function (d) { return DAYS[d].slice(0, 3).toLowerCase(); }).join(', ');
  }
  var PT_PX = 0.6; // hauteur de la frise : 0,6 px par minute
  // Ligne « Début » ou « Fin » : − heure + (i = numéro du bloc dont on change le début ; -1 : heure fixe 00:00 ou 24:00)
  function ptStepRow(lbl, i, m) {
    var v = m === 1440 ? '24:00' : hmOf(m);
    if (i < 0) return '<div class="pt-hr2"><span>' + lbl + '</span><div class="pt-stp fixed"><b class="mono">' + v + '</b></div></div>';
    return '<div class="pt-hr2"><span>' + lbl + '</span><div class="pt-stp"><button data-pt-step="' + i + ':-15" aria-label="15 min plus tôt">−</button>' +
      '<input type="time" step="900" class="slot-time" data-pt-time="' + i + '" value="' + v + '" aria-label="' + lbl + '">' +
      '<button data-pt-step="' + i + ':15" aria-label="15 min plus tard">+</button></div></div>';
  }
  // Ambiance en vigueur à une minute de la journée type
  function ptZoneAt(sl, m) { var z = sl[0][1]; sl.forEach(function (x) { if (x[0] <= m) z = x[1]; }); return z; }
  // Place un bloc de a à b (minutes) avec l'ambiance z ; ce qu'il recouvre disparaît, la suite reprend l'ambiance d'avant
  function ptInsert(sl, a, b, z) {
    var after = ptZoneAt(sl, b), out = sl.filter(function (x) { return x[0] < a || x[0] >= b; });
    if (b < 1440 && !out.some(function (x) { return x[0] === b; })) out.push([b, after]);
    out.push([a, z]); out.sort(function (p, q) { return p[0] - q[0]; });
    var res = []; out.forEach(function (x) { if (!res.length || res[res.length - 1][1] !== x[1]) res.push(x); });
    res[0][0] = 0; return res;
  }
  function ptAddHTML(t) {
    var A = PE.T.add, h = '<div class="pt-panel pt-addp"><div class="pt-ph"><b>Nouveau bloc</b><span class="pt-pa"><button class="close" data-pt-addclose aria-label="Annuler">×</button></span></div>';
    h += '<div class="pt-hrs">' + ['a', 'b'].map(function (k) {
      var v = A[k] === 1440 ? '24:00' : hmOf(A[k]);
      return '<div class="pt-hr2"><span>' + (k === 'a' ? 'De' : 'À') + '</span><div class="pt-stp"><button data-pt-astep="' + k + ':-15" aria-label="15 min plus tôt">−</button>' +
        '<input type="time" step="900" class="slot-time" data-pt-atime="' + k + '" value="' + v + '" aria-label="' + (k === 'a' ? 'Début' : 'Fin') + '"><button data-pt-astep="' + k + ':15" aria-label="15 min plus tard">+</button></div></div>';
    }).join('') + '</div>';
    h += '<div class="pt-zs pt-zrow">' + PE.data.zones.slice().sort(function (p, q) { return (q.id === A.z) - (p.id === A.z); }).map(function (z) { return '<button class="pt-chip' + (z.id === A.z ? ' on' : '') + '" data-pt-addz="' + z.id + '"><i style="background:' + zColor(z) + '"></i>' + esc(zName(z)) + ' <span>' + zTemp(z) + '</span></button>'; }).join('') + '</div>';
    h += '<button class="act primary wide" data-pt-addok>Ajouter ' + hmOf(A.a) + ' → ' + (A.b === 1440 ? '24:00' : hmOf(A.b)) + '</button></div>';
    return h;
  }
  function ptHomeHTML() {
    var T = PE.T, h = '';
    h += '<div class="en-card pt-week"><div class="pt-h"><b>Ma semaine</b><small>Touche un jour pour changer sa journée type</small></div><div class="pt-days">' + T.days.map(function (id, d) {
      var t = ptType(id), td = d === (new Date().getDay() + 6) % 7; return '<button class="pt-d' + (td ? ' today' : '') + '" style="background:' + t.col + '" data-pt-cycle="' + d + '" aria-label="' + DAYS[d] + ' : ' + esc(t.name) + (td ? ' (aujourd’hui)' : '') + '"><b>' + DAYS[d].slice(0, 1) + '</b><small>' + esc(t.name.slice(0, 6)) + '</small>' + (td ? '<i class="pt-now">auj.</i>' : '') + '</button>';
    }).join('') + '</div></div>';
    h += '<div class="lbl">Journées types</div>';
    h += T.types.map(function (t) {
      var none = !T.days.some(function (x) { return x === t.id; });
      // journée type d'aujourd'hui : petit curseur blanc à l'heure actuelle sur sa barre
      var isT = T.days[(new Date().getDay() + 6) % 7] === t.id, nowM = new Date().getHours() * 60 + new Date().getMinutes();
      var card = '<button class="pt-type' + (none ? ' none' : '') + '" data-pt-open="' + t.id + '"><div class="pt-th"><b><i style="background:' + t.col + '"></i>' + esc(t.name) + '</b><small>' + ptDaysTxt(t) + ' ›</small></div>' +
        (isT ? '<div class="pt-barw"><span class="pt-nowl" style="left:' + (nowM / 1440 * 100).toFixed(2) + '%"><em>' + String(Math.floor(nowM / 60)).padStart(2, '0') + 'h' + String(nowM % 60).padStart(2, '0') + '</em></span>' + ptBar(t.sl) + '</div>' : ptBar(t.sl)) +
        (none ? '<p class="pt-none">Pas encore utilisée : touche un jour dans « Ma semaine » jusqu’à ce qu’il affiche « ' + esc(t.name) + ' », puis Enregistrer. Glisse vers la gauche pour la supprimer.</p>' : '') + '</button>';
      // glisser vers la gauche pour supprimer : seulement une journée type attribuée à aucun jour (sinon ces jours n'auraient plus d'horaires)
      return '<div class="nf-sw pt-sw" data-ptdel="' + t.id + '"><button class="nf-del" data-ptswdel="' + t.id + '">' + (none ? 'Supprimer' : 'Utilisée') + '</button><div class="lg ptl">' + card + '</div></div>';
    }).join('');
    h += '<button class="act wide" data-pt-new>+ Nouvelle journée type</button>';
    var used = {}; T.types.forEach(function (t) { t.sl.forEach(function (x) { used[x[1]] = 1; }); });
    h += '<div class="lbl">Ambiances utilisées</div><div class="pt-leg">' + PE.data.zones.filter(function (z) { return used[z.id]; }).map(function (z) {
      return '<button class="pt-chip" data-pt-zone="' + z.id + '"><i style="background:' + zColor(z) + '"></i>' + esc(zName(z)) + ' <span>' + zTemp(z) + '</span></button>';
    }).join('') + '</div><p class="note-q">Touche une ambiance pour régler la température de chaque pièce.</p>';
    return h;
  }
  function ptEditHTML() {
    var T = PE.T, t = ptType(T.open), h = '';
    if (!t) { T.open = null; return ptHomeHTML(); }
    var ndays = T.days.filter(function (x) { return x === t.id; }).length;
    h += '<button class="back2 pt-back" data-pt-home>' + icon('down') + '<span>Ma semaine</span></button>';
    // carré de couleur : touché, il propose les couleurs au choix
    h += '<div class="pt-title"><button class="pt-colbtn" style="background:' + t.col + '" data-pt-colpick aria-label="Changer la couleur"></button><input id="pt-name" maxlength="24" value="' + esc(t.name) + '" aria-label="Nom de la journée type"></div>';
    if (T.colpick) h += '<div class="zcol pt-colrow"><span>Couleur</span><div>' + ZCHOICE.map(function (c) { return '<button class="zc' + (t.col.toLowerCase() === c.toLowerCase() ? ' on' : '') + '" style="background:' + c + '" data-pt-col="' + c + '" aria-label="Couleur"></button>'; }).join('') + '</div></div>';
    h += '<p class="muted pt-sub">' + (ndays ? 'Utilisée le ' + ptDaysTxt(t) + '. Un changement ici s’applique à ' + (ndays > 1 ? 'ces ' + ndays + ' jours' : 'ce jour') + '.' : 'Attribuée à aucun jour : touche un jour dans « Ma semaine » pour l’utiliser.') + '</p>';
    // frise verticale
    var hours = '', blocks = '';
    for (var hr = 0; hr <= 24; hr += 2) hours += '<span class="pt-hr" style="top:' + (hr * 60 * PT_PX) + 'px">' + String(hr).padStart(2, '0') + 'h</span>';
    t.sl.forEach(function (x, i) {
      var to = i + 1 < t.sl.length ? t.sl[i + 1][0] : 1440, z = zoneById(x[1]) || {}, ht = (to - x[0]) * PT_PX, sel = T.blk === i;
      blocks += '<div class="pt-blk' + (sel ? ' sel' : '') + (ht < 34 ? ' tiny' : '') + '" style="top:' + (x[0] * PT_PX) + 'px;height:' + Math.max(4, ht - 2) + 'px;background:' + zColor(z) + '" data-pt-blk="' + i + '" role="button" tabindex="0">' +
        (i ? '<span class="pt-hd" data-pt-drag="' + i + '" aria-label="Glisser pour changer l’heure"></span>' : '') +
        '<span class="pt-bl"><b>' + esc(zName(z)) + '</b><small>' + hmOf(x[0]) + ' → ' + (to === 1440 ? '24:00' : hmOf(to)) + '</small></span><span class="pt-bt">' + zTemp(z) + '</span></div>';
    });
    h += '<div class="en-card pt-tl"><div class="pt-col" style="height:' + (1440 * PT_PX) + 'px">' + hours + blocks + '</div></div>';
    if (T.add) h += ptAddHTML(t);
    h += '<div class="pc-btns">' + (T.add ? '' : '<button class="act primary" data-pt-add>+ Ajouter un bloc</button>') + (!ndays && T.types.length > 1 ? '<button class="act danger" data-pt-del data-confirm><span>Supprimer cette journée</span></button>' : '') + '</div>';
    h += '<p class="note-q">Touche un bloc pour changer ses heures (boutons − et +), son ambiance ou ses températures. Tu peux aussi glisser la poignée blanche d’un bloc.</p>';
    // panneau du bloc choisi
    if (!T.add && T.blk != null && t.sl[T.blk]) {
      var x0 = t.sl[T.blk], zb = zoneById(x0[1]) || {}, to0 = T.blk + 1 < t.sl.length ? t.sl[T.blk + 1][0] : 1440;
      h += '<div class="pt-panel"><div class="pt-ph"><b>' + esc(zName(zb)) + '</b><span class="pt-pa">' + (t.sl.length > 1 ? '<button class="pt-del" data-pt-blkdel aria-label="Supprimer ce bloc">Supprimer</button>' : '') + '<button class="close" data-pt-blkclose aria-label="Fermer">×</button></span></div>';
      // Début et Fin : boutons − / + par quart d'heure (ou toucher l'heure pour la roue de l'iPhone)
      h += '<div class="pt-hrs">' + ptStepRow('Début', T.blk ? T.blk : -1, x0[0]) + ptStepRow('Fin', T.blk + 1 < t.sl.length ? T.blk + 1 : -1, to0) + '</div>';
      h += '<div class="pt-zs pt-zrow">' + PE.data.zones.slice().sort(function (a, b) { return (b.id === x0[1]) - (a.id === x0[1]); }).map(function (z) { return '<button class="pt-chip' + (z.id === x0[1] ? ' on' : '') + '" data-pt-setz="' + z.id + '"><i style="background:' + zColor(z) + '"></i>' + esc(zName(z)) + '</button>'; }).join('') + '</div>';
      h += '<button class="act wide pt-tbtn" data-pt-temps>' + (PE.T.temps ? 'Masquer les températures' : 'Températures « ' + esc(zName(zb)) + ' » · ' + zTemp(zb)) + '</button>';
      if (PE.T.temps) h += '<div class="zrooms">' + (zb.rooms || []).map(function (r, ri) {
        return '<div class="zr"><span>' + esc(roomName(r.id)) + '</span><div class="stp"><button data-pe-t="' + zb.id + ':' + ri + ':-0.5" aria-label="Moins">−</button><b>' + fmt(r.t, 1) + '°</b><button data-pe-t="' + zb.id + ':' + ri + ':0.5" aria-label="Plus">+</button></div></div>';
      }).join('') + '</div><p class="pt-warn">Ces températures valent pour tous les blocs « ' + esc(zName(zb)) + ' » de la semaine.</p>';
      h += '</div>';
    }
    return h;
  }
  function dayBar(d) {
    var start = d * 1440, end = start + 1440, pts = [{ o: start, z: zoneAt(start) }];
    peTT().forEach(function (t) { if (t.o > start && t.o < end) pts.push(t); });
    var h = '<div class="dbar">';
    pts.forEach(function (p, i) {
      var to = i + 1 < pts.length ? pts[i + 1].o : end, z = zoneById(p.z) || {};
      h += '<span style="flex:' + (to - p.o) + ';background:' + zColor(z) + '" title="' + esc(zName(z)) + '"></span>';
    });
    return h + '</div><div class="dbar-l"><span>00h</span><span>06h</span><span>12h</span><span>18h</span><span>24h</span></div>';
  }
  function zoneOptions(sel) {
    return PE.data.zones.map(function (z) { return '<option value="' + z.id + '"' + (z.id === sel ? ' selected' : '') + '>' + esc(zName(z)) + '</option>'; }).join('');
  }
  function renderPlan() {
    if (!PE) return;
    var D = PE.data, h = '';
    h += '<div class="sh-hd"><button class="back2" data-pback' + (PE.dirty ? ' data-confirm' : '') + '>' + icon('down') + '<span>Plannings</span></button>' +
      '<button class="act primary' + (PE.dirty ? '' : ' dim') + '" data-psave>Enregistrer</button></div>';
    h += '<input class="pname" id="pe-name" maxlength="30" value="' + esc(D.name) + '" aria-label="Nom du planning">';
    h += '<div class="en-tabs"><button class="' + (PE.tab === 'week' ? 'on' : '') + '" data-ptab="week">Semaine</button><button class="' + (PE.tab === 'zones' ? 'on' : '') + '" data-ptab="zones">Ambiances</button></div>';
    if (PE.tab === 'week') {
      h += PE.T.open ? ptEditHTML() : ptHomeHTML();
    } else {
      h += D.zones.map(function (z) {
        var open = PE.zopen === z.id, used = peTT().some(function (t) { return t.z === z.id; });
        var temps = z.rooms.map(function (r) { return r.t; }), mn = Math.min.apply(null, temps), mx = Math.max.apply(null, temps);
        var s = '<div class="zcard"><button class="zhd" data-pe-zopen="' + z.id + '"><span class="sw-c" style="background:' + zColor(z) + '"></span><span><b>' + esc(zName(z)) + '</b><small>' +
          (temps.length ? (mn === mx ? fmt(mn, 1) + '°' : fmt(mn, 1) + '° à ' + fmt(mx, 1) + '°') : '—') + (used ? '' : ' · non utilisée') + '</small></span>' + icon('down') + '</button>';
        if (open) {
          if (z.type === 4) s += '<div class="zname"><label for="pe-zn">Nom</label><input id="pe-zn" maxlength="30" data-pe-zname="' + z.id + '" value="' + esc(z.name || '') + '"></div>';
          s += '<div class="zcol"><span>Couleur</span><div>' + ZCHOICE.map(function (c) { return '<button class="zc' + (zColor(z).toLowerCase() === c.toLowerCase() ? ' on' : '') + '" style="background:' + c + '" data-pe-zcol="' + z.id + ':' + c + '" aria-label="Couleur"></button>'; }).join('') + '</div></div>';
          s += '<div class="zrooms">' + z.rooms.map(function (r, ri) {
            return '<div class="zr"><span>' + esc(roomName(r.id)) + '</span><div class="stp"><button data-pe-t="' + z.id + ':' + ri + ':-0.5" aria-label="Moins">−</button><b>' + fmt(r.t, 1) + '°</b><button data-pe-t="' + z.id + ':' + ri + ':0.5" aria-label="Plus">+</button></div></div>';
          }).join('') + '</div>';
          s += '<div class="pc-btns"><button class="act" data-pe-zall="' + z.id + ':-0.5">Toutes −0,5°</button><button class="act" data-pe-zall="' + z.id + ':0.5">Toutes +0,5°</button>' +
            (z.type === 4 && !used ? '<button class="act danger" data-pe-zdel="' + z.id + '" data-confirm><span>Supprimer</span></button>' : '') + '</div>';
        }
        return s + '</div>';
      }).join('');
      h += '<button class="act wide" data-pe-zadd>+ Nouvelle ambiance</button>';
      if (!D.zones.some(function (z) { return /hors.?gel/i.test(z.name || ''); })) h += '<button class="act wide" data-pe-zhg>+ Ambiance Hors-gel (' + fmt(D.hg, 1) + '° partout)</button>';
      h += '<div class="zcard"><div class="zrooms">' +
        '<div class="zr"><span>Hors-gel</span><div class="stp"><button data-pe-hg="-0.5">−</button><b>' + fmt(D.hg, 1) + '°</b><button data-pe-hg="0.5">+</button></div></div>' +
        '<div class="zr"><span>Absent</span><div class="stp"><button data-pe-away="-0.5">−</button><b>' + fmt(D.away, 1) + '°</b><button data-pe-away="0.5">+</button></div></div></div></div>';
      h += '<p class="note-q">Une ambiance, c\'est une température pour chaque pièce. Les ambiances Confort, Nuit et Éco ne peuvent pas être supprimées.</p>';
    }
    var keep = sheet.scrollTop;
    sheet.innerHTML = '<div class="sh-in">' + h + '</div>';
    sheet.scrollTop = keep;
  }
  function peChanged() { PE.dirty = true; renderPlan(); }
  // Netatmo enregistre parfois le planning tout en répondant mal : avant d'annoncer un échec, on relit le planning chez Netatmo
  function planSig(p) {
    var tt = (p.timetable || []).map(function (t) { return t.z + '@' + t.o; }).sort().join(',');
    var zs = (p.zones || []).map(function (z) { return z.id + ':' + (z.rooms || []).map(function (r) { return r.id + '=' + Number(r.t); }).sort().join('/'); }).sort().join(',');
    return tt + '|' + zs + '|' + Number(p.hg != null ? p.hg : 7) + '|' + Number(p.away != null ? p.away : 12);
  }
  function syncPlan(body) {
    return api(body).catch(function (e) {
      if (e.message === 'invalid') throw e;
      toast('Vérification chez Netatmo…');
      return new Promise(function (ok) { setTimeout(ok, 3000); }).then(function () { return api({ action: 'nt.schedules', fresh: true }); }).then(function (j) {
        var now = (j.schedules || []).filter(function (x) { return String(x.id) === String(body.id); })[0];
        if (now && planSig(now) === planSig(body.schedule)) return { ok: true, verified: true };
        throw e;
      }, function () { throw e; });
    });
  }
  function savePlan() {
    var nameEl = document.getElementById('pe-name'); if (nameEl) PE.data.name = nameEl.value.trim() || PE.data.name;
    peSort();
    var body = { action: 'nt.syncschedule', id: PE.src, schedule: { name: PE.data.name, hg: PE.data.hg, away: PE.data.away, zones: PE.data.zones, timetable: PE.data.timetable } };
    toast('Enregistrement chez Netatmo…');
    syncPlan(body).then(function () {
      PE.dirty = false; toast('Planning « ' + PE.data.name + ' » enregistré'); renderPlan();
      loadPlans(true); setTimeout(refreshHeating, 1500);
    }).catch(function (e) { toast(e.message === 'invalid' ? 'Planning refusé : vérifie les horaires' : 'Netatmo ne répond pas, réessaie', true); });
  }
  function clampT(t) { return Math.max(5, Math.min(30, Math.round(t * 2) / 2)); }

  // ---------- Programmes (timers) de l'électrolyseur eXO, comme dans iAquaLink ----------
  var TED = null; // timer en cours de modification : { sch, start, end, rpm }
  var TGROUPS = [['Timers 1', ['sch5', 'sch1']], ['Timers 2', ['sch6', 'sch2']], ['Timers 3', ['sch7']], ['Timers 4', ['sch8']], ['Timer Aux 1', ['sch9']], ['Timer Aux 2', ['sch10']]];
  var TNAME = { sch5: 'Filtration 1', sch6: 'Filtration 2', sch7: 'Filtration 3', sch8: 'Filtration 4', sch1: 'Électrolyseur 1', sch2: 'Électrolyseur 2', sch9: 'Aux 1', sch10: 'Aux 2' };
  function tByKey() { var m = {}; ((IQ && IQ.exo && IQ.exo.schedules) || []).forEach(function (s) { m[s.key] = s; }); return m; }
  // ---------- Règles eedomus : liste, lecture en français, activer / désactiver ----------
  var EDR = (pcGet('eedr') || {}).v || null, edrBusy = false, ER = { view: 'list', f: 'sum', q: '', id: null, g: null, op: {} }, ERULE = {}, erTog = {};
  try { ERULE = JSON.parse(localStorage.getItem('maison-eedrule') || '{}'); } catch (e) {}
  function edrLoad(fresh) {
    if (edrBusy) return; edrBusy = true;
    api({ action: 'eedweb.rules', fresh: !!fresh }).then(function (j) { edrBusy = false; EDR = { list: j.list, at: Date.now() }; pcSet('eedr', EDR); if (sheet.dataset.view === 'eedr') renderEedr(); })
      .catch(function (e) { edrBusy = false; EDR = EDR || { err: e.message }; if (EDR) EDR.err = e.message; if (sheet.dataset.view === 'eedr') renderEedr(); });
  }
  function erDays(l) {
    if (!l || /jamais/i.test(l)) return null;
    if (/^[0-9]{4}-/.test(l)) return Math.floor((Date.now() - new Date(l.replace(' ', 'T')).getTime()) / 86400000);
    var m = l.match(/([0-9]+) j/); return m ? Number(m[1]) : 0;
  }
  function erWhen(l) {
    var d = erDays(l); if (d === null) return 'jamais lancée';
    if (/^[0-9]{4}-/.test(l)) { var t = new Date(l.replace(' ', 'T')); if (d < 1) return 'lancée à ' + hhmm(t); if (d < 7) return 'lancée il y a ' + d + ' j'; if (d < 365) return 'lancée le ' + t.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }); return 'lancée en ' + t.getFullYear(); }
    return 'lancée ' + l.toLowerCase().replace(/ [0-9]+ min$/, '');
  }
  function erNorm(t) { t = String(t || '').toLowerCase(); try { t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {} return t.trim(); }
  function erGroup(g) { return String(g || 'Sans groupe').replace(/^\[(.*)\]$/, 'Menu · $1').replace(/ \[Invisible\]/, ''); }
  function erRowHTML(x) {
    var d = erDays(x.l), bd = d === null ? '' : d > 365 ? '<span class="erb w">' + Math.floor(d / 365) + ' an' + (d >= 730 ? 's' : '') + '</span>' : '';
    return '<div class="er-row"><button class="er-open" data-er-open="' + x.id + '"><b>' + esc(x.n) + '</b><small>' + esc(erWhen(x.l)) + bd + '</small></button>' +
      '<button class="er-i' + (ER.op[x.id] ? ' on' : '') + '" data-er-i="' + x.id + '" aria-label="Ce que fait cette règle">i</button>' +
      '<button class="er-tg' + (x.a ? ' on' : '') + (erTog[x.id] ? ' busy' : '') + '" data-er-tog="' + x.id + '" aria-label="' + (x.a ? 'Désactiver' : 'Activer') + '"></button></div>' +
      (ER.op[x.id] ? '<div class="er-desc">' + (ERULE[x.id] ? erExplain(ERULE[x.id]) : ER.op[x.id] === 2 ? 'Lecture impossible pour l\'instant, réessaie.' : 'Lecture de la règle dans eedomus…') + '</div>' : '');
  }
  function erListHTML() {
    var L = (EDR && EDR.list) || [], q = erNorm(ER.q);
    var F = { on: function (x) { return x.a; }, off: function (x) { return !x.a; }, never: function (x) { return erDays(x.l) === null; }, old: function (x) { var d = erDays(x.l); return d !== null && d > 365; }, all: function () { return true; } };
    if (ER.f === 'sum' && !q) return erSumHTML(L);
    var sel = L.filter(F[ER.f] || F.all).filter(function (x) { return (!ER.g || erGroup(x.g) === ER.g) && (!q || erNorm(x.n + ' ' + x.g).indexOf(q) >= 0); });
    var gh = ER.g ? '<button class="er-gx" data-er-g="">' + esc(ER.g) + ' ×</button>' : '';
    if (!sel.length) return gh + '<p class="muted">Aucune règle.</p>';
    var G = {}, order = [];
    sel.forEach(function (x) { var g = erGroup(x.g); if (!G[g]) { G[g] = []; order.push(g); } G[g].push(x); });
    order.sort(function (a, b) { return (a.indexOf('Menu') === 0) - (b.indexOf('Menu') === 0) || a.localeCompare(b); });
    return gh + order.map(function (g) { return '<div class="er-g">' + esc(g) + ' · ' + G[g].length + '</div><div class="er-card">' + G[g].sort(function (a, b) { return a.n.localeCompare(b.n); }).map(erRowHTML).join('') + '</div>'; }).join('');
  }
  // tableau de synthèse : une ligne par groupe
  function erSumHTML(L) {
    var G = {}, T = { n: 0, a: 0, j: 0, o: 0 };
    L.forEach(function (x) {
      var g = erGroup(x.g), d = erDays(x.l), r = G[g] = G[g] || { n: 0, a: 0, j: 0, o: 0 };
      [r, T].forEach(function (z) { z.n++; if (x.a) z.a++; if (d === null) z.j++; else if (d > 365) z.o++; });
    });
    var order = Object.keys(G).sort(function (a, b) { return (a.indexOf('Menu') === 0) - (b.indexOf('Menu') === 0) || G[b].n - G[a].n; });
    var c = function (v, cl) { return '<td' + (v ? (cl ? ' class="' + cl + '"' : '') : ' class="z"') + '>' + (v || '·') + '</td>'; };
    return '<table class="er-sum"><thead><tr><th>Groupe</th><th>Règles</th><th>Actives</th><th>Jamais</th><th>+1 an</th></tr></thead><tbody>' +
      order.map(function (g) { var r = G[g]; return '<tr data-er-g="' + esc(g) + '"><td>' + esc(g) + '</td>' + c(r.n) + c(r.a, 'ok') + c(r.j, 'n') + c(r.o, 'w') + '</tr>'; }).join('') +
      '</tbody><tfoot><tr><td>Total</td>' + c(T.n) + c(T.a, 'ok') + c(T.j, 'n') + c(T.o, 'w') + '</tr></tfoot></table>' +
      '<p class="er-sub">Touche un groupe pour voir ses règles. « Jamais » : jamais lancée ; « +1 an » : pas lancée depuis plus d\'un an.</p>';
  }
  // une condition, une action, l'heure : en français
  function erHm(v) { v = String(v); if (!/^[0-9]{3,4}$/.test(v)) return v; v = ('0' + v).slice(-4); return Number(v.slice(0, 2)) + 'h' + v.slice(2); }
  function erVal(c) { return /horloge/i.test(c.pn) ? erHm(c.t) : (c.tt != null ? c.tt : c.t); }
  function erPn(n) { return String(n).replace(/ Ephemeride$/, '').replace(/^(.+) (\S+) \2$/, '$1 $2').replace(/^(\S+) \1$/, '$1'); }
  var ER_TRIG = { u: 'devient', d: 'devient à l\'instant', c: 'change de valeur', i: 'était', a: 'n\'a pas changé depuis' };
  function erDur(m) { m = Number(m) || 0; return m >= 60 ? (m / 60) + ' h' : m + ' min'; }
  function erCritTxt(c) {
    if (c.k === 'a') return esc(erPn(c.pn)) + ' <b>' + (c.op === 'hb' ? 'n\'a pas contacté le serveur depuis' : ER_TRIG.a) + '</b> ' + erDur(c.t);
    if (c.tm && c.tm.length && c.op !== '!=') return esc(erPn(c.pn)) + ' <b>est</b> ' + c.tm.map(esc).join(' ou ');
    var clock = /horloge/i.test(c.pn), v = esc(erVal(c));
    if (ER_TRIG[c.k] && c.op === '==') return esc(erPn(c.pn)) + ' <b>' + ER_TRIG[c.k] + '</b> ' + v;
    var op = { '==': 'est', '!=': 'n\'est pas', '>': clock ? 'est après' : 'est supérieur à', '<': clock ? 'est avant' : 'est inférieur à', '>=': clock ? 'est à partir de' : 'est au moins', '<=': clock ? 'est jusqu\'à' : 'est au plus' }[c.op] || c.op;
    return esc(erPn(c.pn)) + ' <b>' + op + '</b> ' + v + (c.k !== 'e' && ER_TRIG[c.k] ? ' <i>(' + ER_TRIG[c.k] + ')</i>' : '');
  }
  function erActTxt(a) { return esc(erPn(a.pn)) + ' → <b>' + (a.macro ? erActDo(a) : esc(a.vt != null ? a.vt : a.v)) + '</b>'; }
  var ER_J = { '-1': 'tous les jours', 0: 'le dimanche', 1: 'le lundi', 2: 'le mardi', 3: 'le mercredi', 4: 'le jeudi', 5: 'le vendredi', 6: 'le samedi', 7: 'le dimanche' };
  function erCronTxt(c) { return (ER_J[c.d] || 'jour ' + c.d) + (c.h < 0 ? ', toutes les heures' : ' à ' + c.h + 'h' + (c.m < 0 ? '' : ('0' + c.m).slice(-2))); }
  function erPhrase(R) {
    var trig = R.crit.filter(function (c) { return ER_TRIG[c.k] && c.k !== 'i'; }), cond = R.crit.filter(function (c) { return trig.indexOf(c) < 0; });
    var q = R.cron.length ? R.cron.map(erCronTxt).join(', ') : trig.length ? 'quand ' + trig.map(function (c) { return erCritTxt(c).replace(/<[^>]+>/g, ''); }).join(' ou ') : 'dès qu\'une condition change';
    var hasOr = R.crit.some(function (c, i) { return i && c.o === 'OR'; });
    var si = cond.length ? ', si ' + cond.map(function (c) { return erCritTxt(c).replace(/<[^>]+>/g, ''); }).join(hasOr ? ' / ' : ' et ') : '';
    var al = R.act.length ? R.act.map(function (a) { return erActTxt(a).replace(/<[^>]+>/g, ''); }).join(', ') : (R.notif ? 'envoie une notification' : 'ne fait rien');
    return '<b>' + q.charAt(0).toUpperCase() + q.slice(1) + '</b>' + si + ', alors <b>' + al + '</b>.';
  }
  // explication complète en phrases simples (petit « i » de la liste), en listes courtes
  function erShort(n) { return erPn(n).replace(/^D[ée]tect(eur|ion) (de )?Mouvement /i, '').replace(/^Philips Hue - /i, 'Hue '); }
  function erActDo(a) {
    if (/telegram|notification/i.test(a.pn) && !a.macro) return 'envoie le message « ' + esc(String(a.vt != null ? a.vt : a.v).replace(/\[\/?[A-Z]+\]/g, '').replace(/\[[A-Z]+:[^\]]*\]/g, '').trim()) + ' »';
    if (a.macro && String(a.v) === 'macro|0') return 'arrête la minuterie en cours';
    if (a.macro && a.steps && a.steps.length) return a.steps.map(function (st, i) {
      var v = '« ' + esc(st.v) + ' »';
      return i ? 'puis ' + (st.w ? st.w + ' plus tard ' : '') + 'sur ' + v : (st.w ? 'au bout de ' + st.w + ', met sur ' : 'met sur ') + v;
    }).join(', ');
    if (a.macro) return 'lance une minuterie programmée dans eedomus' + (a.mname ? ' (« ' + esc(a.mname) + ' »)' : '');
    return 'met sur « ' + esc(a.vt != null ? a.vt : a.v) + ' »';
  }
  function erExplain(R) {
    var plain = function (h) { return h.replace(/<[^>]+>/g, ''); }, li = function (a) { return '<ul class="er-ul"><li>' + a.join('</li><li>') + '</li></ul>'; };
    var trig = R.crit.filter(function (c) { return ER_TRIG[c.k] && c.k !== 'i'; }), cond = R.crit.filter(function (c) { return trig.indexOf(c) < 0; });
    var condOr = cond.some(function (c, i) { return i && c.o === 'OR'; }), h = '';
    // QUAND : on regroupe les déclencheurs qui attendent la même valeur (« passe à Mouvement »)
    if (R.cron.length) h += '<p><b>Elle se lance</b> ' + R.cron.map(erCronTxt).join(', ') + '.</p>';
    else if (trig.length) {
      var grp = {}, order = [];
      trig.forEach(function (c) {
        var k = (c.k === 'u' || c.k === 'd') && c.op === '==' ? 'passe à « ' + erVal(c) + ' »' : '';
        if (!k) { order.push({ one: plain(erCritTxt(c)) }); return; }
        if (!grp[k]) { grp[k] = []; order.push({ k: k }); } grp[k].push(esc(erShort(c.pn)));
      });
      var tOr = trig.every(function (c, i) { return !i || c.o === 'OR'; }), et = function (a) { return a.length > 1 ? a.slice(0, -1).join(', ') + ' et ' + a[a.length - 1] : a[0]; };
      var parts = order.map(function (o) { return o.one ? o.one : grp[o.k].length < 2 ? grp[o.k][0] + ' ' + esc(o.k) : tOr ? '<b>un seul</b> de ces appareils (n\'importe lequel) ' + esc(o.k) + ' : ' + grp[o.k].join(', ') : '<b>tous</b> ces appareils sont passés à « ' + esc(o.k.replace(/^passe à « | »$/g, '')) + ' » : ' + et(grp[o.k]); });
      h += parts.length > 1 ? '<p><b>Elle se lance quand ' + (tOr ? '<u>une seule</u> de ces choses arrive (OU) :' : '<u>toutes</u> ces choses sont réunies (ET) :') + '</b></p>' + li(parts) :
        '<p><b>Elle se lance quand</b> ' + parts[0] + '.</p>';
    } else h += '<p><b>Elle se lance</b> dès qu\'un des appareils de ses conditions change.</p>';
    if (cond.length) {
      // plusieurs « n'est pas » sur le même appareil (ET) : on dit plutôt les valeurs qui restent permises
      var nx = {}, cs = [];
      cond.forEach(function (c) {
        if (condOr || c.op !== '!=' || !c.tm || !c.tm.length) return cs.push(plain(erCritTxt(c)));
        if (nx[c.p]) { nx[c.p].tm = nx[c.p].tm.filter(function (v) { return c.tm.indexOf(v) >= 0; }); nx[c.p].n++; return; }
        nx[c.p] = { tm: c.tm.slice(), n: 1, i: cs.length, c: c }; cs.push('');
      });
      Object.keys(nx).forEach(function (k) { var o = nx[k]; cs[o.i] = o.n < 2 ? plain(erCritTxt(o.c)) : esc(erShort(erPn(o.c.pn))) + ' est ' + o.tm.map(esc).join(', ').replace(/, ([^,]*)$/, ' ou $1'); });
      h += cs.length > 1 ? '<p><b>Seulement si ' + (condOr ? '<u>au moins une</u> de ces conditions est vraie (OU) :' : '<u>toutes</u> ces conditions sont vraies en même temps (ET) :') + '</b></p>' + li(cs) : '<p><b>Seulement si</b> ' + cs[0] + '.</p>';
    }
    // ALORS : les appareils qui reçoivent le même ordre sont regroupés sur une ligne
    if (R.act.length) {
      var ag = {}, ao = [];
      R.act.forEach(function (a) { var d = erActDo(a); if (!ag[d]) { ag[d] = []; ao.push(d); } ag[d].push(esc(erShort(a.pn))); });
      h += '<p><b>Ce qu\'elle fait :</b></p>' + li(ao.map(function (d) { return '<b>' + (ag[d].length > 1 ? ag[d].slice(0, -1).join(', ') + ' et ' + ag[d][ag[d].length - 1] : ag[d][0]) + '</b> : ' + d; }).concat(R.notif ? ['envoie aussi une notification'] : []));
    } else h += '<p><b>Ce qu\'elle fait :</b> rien (aucune action)' + (R.notif ? ', sauf envoyer une notification' : '') + '.</p>';
    if (R.retrigger) h += '<p>Ensuite, elle attend ' + (R.retrigger >= 3600 ? Math.round(R.retrigger / 3600) + ' h' : R.retrigger >= 60 ? Math.round(R.retrigger / 60) + ' min' : R.retrigger + ' s') + ' avant de pouvoir se relancer.</p>';
    if (!R.cron.length && !trig.length && !cond.length) h = '<p><b>Elle ne se lance jamais toute seule</b> : pas d\'heure ni de condition. Elle ne part que si on l\'appelle à la main ou depuis une autre règle.</p>' + h.replace(/^<p>.*?<\/p>/, '');
    return h;
  }
  function erRuleLoad(id, again) {
    api({ action: 'eedweb.rule', id: id }).then(function (j) {
      ERULE[id] = j.rule; try { var keep = {}; Object.keys(ERULE).slice(-260).forEach(function (k) { keep[k] = ERULE[k]; }); localStorage.setItem('maison-eedrule', JSON.stringify(keep)); } catch (e) {}
      if (sheet.dataset.view === 'eedr' && ((ER.view === 'rule' && ER.id === id) || (ER.view === 'list' && ER.op[id]))) erRefresh();
    }).catch(function () { if (!again) return setTimeout(function () { erRuleLoad(id, true); }, 1500); if (ER.op[id]) { ER.op[id] = 2; erRefresh(); } if (ER.id === id) { ER.err = true; renderEedr(); } });
  }
  function erRuleHTML() {
    var x = ((EDR && EDR.list) || []).filter(function (y) { return y.id === ER.id; })[0] || {}, R = ERULE[ER.id];
    var h = '<div class="sh-hd"><button class="er-back" data-er-back>‹ Règles</button><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<div class="er-title"><h2>' + esc(x.n || (R && R.name) || 'Règle') + '</h2>' + (x.id ? '<button class="er-tg' + (x.a ? ' on' : '') + (erTog[x.id] ? ' busy' : '') + '" data-er-tog="' + x.id + '"></button>' : '') + '</div>' +
      '<p class="er-sub">' + esc(erGroup(x.g)) + ' · ' + esc(erWhen(x.l)) + (x.c ? ' · ' + x.c + ' fois' : '') + (x.a ? '' : ' · <b class="er-offt">désactivée</b>') + '</p>';
    if (!R) return h + '<p class="muted">' + (ER.err ? 'Lecture impossible pour l\'instant.' : 'Lecture de la règle dans eedomus…') + '</p>';
    h += '<div class="er-phrase">' + erPhrase(R) + '</div>';
    h += '<p class="note-q">Une règle eedomus se lit en trois parties. <b>QUAND</b> : le moment où la box la regarde (une heure fixe, ou dès qu\'un appareil change). <b>SI</b> : les conditions, qui doivent toutes être vraies (sauf « ou »). <b>ALORS</b> : ce que la box fait. ' +
      'Une condition marquée « devient » ou « change de valeur » est un <b>déclencheur</b> : c\'est elle qui lance la règle au moment où elle change. eedomus lit les ET / OU de haut en bas : (A OU B) ET C.</p>';
    var trig = R.crit.filter(function (c) { return ER_TRIG[c.k] && c.k !== 'i'; });
    h += '<div class="er-blk bq"><div class="er-h"><i>' + icon('clock') + '</i>QUAND</div>' +
      (R.cron.length ? R.cron.map(function (c) { return '<div class="er-it">' + esc(erCronTxt(c).replace(/^./, function (m) { return m.toUpperCase(); })) + '</div>'; }).join('') :
        trig.length ? trig.map(function (c) { return '<div class="er-it">' + erCritTxt(c) + '<em>déclencheur</em></div>'; }).join('') : '<div class="er-it">Dès qu\'un appareil des conditions change<em>pas d\'heure fixe</em></div>') + '</div>';
    var cond = R.crit.filter(function (c) { return trig.indexOf(c) < 0; });
    h += '<div class="er-blk bs"><div class="er-h"><i>?</i>SI' + (cond.length ? '' : ' · aucune condition') + '</div>' + cond.map(function (c) {
      var i = R.crit.indexOf(c), j = i ? '<div class="er-and">' + (c.o === 'OR' ? 'OU' : 'ET') + '</div>' : '';
      return (R.crit.indexOf(c) === R.crit.indexOf(cond[0]) ? '' : j) + '<div class="er-it">' + erCritTxt(c) + '</div>';
    }).join('') + '</div>';
    h += '<div class="er-blk ba"><div class="er-h"><i>' + icon('play') + '</i>ALORS</div>' + (R.act.length ? R.act.map(function (a) { return '<div class="er-it">' + erActTxt(a) + (a.macro ? '<em>macro : une suite d\'ordres réglée dans eedomus (ex. « ouvrir 2 min »)</em>' : '') + '</div>'; }).join('') : '<div class="er-it">' + (R.notif ? 'Envoie une notification' : 'Aucune action') + '</div>') + '</div>';
    h += '<div class="ed-acts">' + (R.type === '1' || !R.type ? '<button class="ed-save" data-ed-edit>Modifier cette règle</button>' : (R.type === '5' && R.crit[0] ? '<button class="ed-save" data-ed-menu>Modifier ce qu\'elle fait</button><p class="ed-hint">Règle de menu : elle part quand « ' + esc(erPn(R.crit[0].pn)) + ' » prend la valeur « ' + esc(erVal(R.crit[0])) + ' ». On peut changer ses actions ; le déclencheur, lui, ne change pas.</p>' : '<p class="ed-hint">Règle automatique d\'eedomus (planning, programmation…) : elle se modifie dans eedomus.</p>')) +
      (!x.a && (R.type === '1' || !R.type) ? '<button class="ed-del' + (ER.delArm ? ' armed-confirm' : '') + '" data-er-del="' + x.id + '">' + (ER.delArm ? 'Oui, supprimer définitivement' : 'Supprimer cette règle') + '</button>' : '') + '</div>';
    h += '<p class="er-sub">' + (R.retrigger ? 'Ne se relance pas avant ' + (R.retrigger >= 3600 ? Math.round(R.retrigger / 3600) + ' h' : Math.round(R.retrigger / 60) + ' min') + ' après une exécution.' : 'Peut se relancer à chaque fois que les conditions sont réunies.') + '</p>';
    return h;
  }
  function renderEedr() {
    if (sheet.dataset.view !== 'eedr') return;
    var h;
    if (ER.view === 'edit' && ED) h = edHTML();
    else if (ER.view === 'rule') h = erRuleHTML();
    else {
      var L = (EDR && EDR.list) || [];
      h = '<div class="sh-hd"><h2>Règles eedomus</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
      if (!L.length) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">' + (EDR && EDR.err ? (/no_account/.test(EDR.err) ? 'Relie d\'abord ton compte eedomus : Accueil → Journée → Changer → i.' : 'eedomus ne répond pas pour l\'instant.') : 'Lecture des règles dans eedomus…') + '</p></div>'; return; }
      var n = function (f) { return L.filter(f).length; };
      h += '<p class="note-q">Les règles sont les automatismes de la box eedomus (volets, alarme, lumières…). Elles tournent dans la box, même si Maison est fermée. ' +
        'Touche une règle pour la lire en français ; l\'interrupteur l\'active ou la désactive tout de suite dans eedomus (rien n\'est effacé).</p>' +
        '<button class="ed-new" data-ed-new>+ Nouvelle règle</button>' +
        '<input id="er-q" class="er-q" type="search" placeholder="Chercher une règle…" value="' + esc(ER.q) + '">' +
        '<div class="er-chips">' + [['sum', 'Tableau', ''], ['on', 'Actives', n(function (x) { return x.a; })], ['off', 'Désactivées', n(function (x) { return !x.a; })], ['never', 'Jamais lancées', n(function (x) { return erDays(x.l) === null; })], ['old', 'Plus d\'un an', n(function (x) { var d = erDays(x.l); return d !== null && d > 365; })], ['all', 'Toutes', L.length]]
          .map(function (c) { return '<button class="' + (ER.f === c[0] ? 'on' : '') + '" data-er-f="' + c[0] + '">' + c[1] + (c[2] === '' ? '' : ' ' + c[2]) + '</button>'; }).join('') + '</div>' +
        '<div id="er-list">' + erListHTML() + '</div>';
    }
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }
  // ---------- Éditeur de règles eedomus (modifier, créer) ----------
  var EDP_Y = 0, EP = (pcGet('eedp') || {}).v || null, epBusy = false, EVL = {}, evlBusy = {}, ED = null, EDP = null, edArm = false, edBusy = false, edErr = '';
  try { EVL = JSON.parse(localStorage.getItem('maison-eedvl') || '{}'); } catch (e) {}
  function edLoadP() {
    if (epBusy || (EP && EP.at > Date.now() - 3600e3)) return; epBusy = true;
    api({ action: 'eedweb.periphs' }).then(function (j) { epBusy = false; EP = { list: j.periphs, groups: j.groups, at: Date.now() }; pcSet('eedp', EP); if (ER.view === 'edit') renderEedr(); })
      .catch(function () { epBusy = false; });
  }
  function edVals(id) {
    if (!id || EVL[id] || evlBusy[id]) return; evlBusy[id] = 1;
    api({ action: 'eedweb.values', ids: [id] }).then(function (j) {
      delete evlBusy[id]; Object.keys(j.values || {}).forEach(function (k) { EVL[k] = j.values[k]; });
      try { localStorage.setItem('maison-eedvl', JSON.stringify(EVL)); } catch (e) {}
      if (ER.view === 'edit') renderEedr();
    }).catch(function () { delete evlBusy[id]; });
  }
  function edP(id) { return ((EP && EP.list) || []).filter(function (p) { return p.id === Number(id); })[0] || null; }
  function edPn(id, fb) { var p = edP(id); return p ? p.n : (fb || 'appareil ' + id); }
  function edKind(id) { var p = edP(id); if (!p) return 'list'; if (/horloge/i.test(p.n)) return 'clock'; return p.vt === 'list' ? 'list' : 'num'; }
  function edLabel(id, v) { var m = EVL[id]; return m && m[v] !== undefined ? m[v] : null; }
  function edFrom(R) {
    return { id: R ? R.id : 0, name: R ? R.name : '', active: R ? R.active : true, retrigger: String(R ? R.retrigger : 0), group: R ? R.group : (ER.gid || 0),
      notif: R ? R.notif : false,
      cron: R ? R.cron.map(function (c) { return { d: c.d, h: c.h, m: c.m }; }) : [],
      crit: R ? R.crit.map(function (c) { return { p: c.p, pn: c.pn, op: c.op, t: c.t, k: c.k, o: c.o }; }) : [],
      act: R ? R.act.map(function (a) { return { p: a.p, pn: a.pn, v: a.v, macro: a.macro }; }) : [] };
  }
  // la règle en cours d'écriture, au format de la lecture en français
  function edAsRule() {
    var D = ED;
    return { cron: D.cron, notif: D.notif, retrigger: Number(D.retrigger),
      crit: D.crit.filter(function (c) { return c.p; }).map(function (c) { return { p: c.p, pn: edPn(c.p, c.pn), op: c.op, t: c.t, tt: edLabel(c.p, c.t), k: c.k, o: c.o }; }),
      act: D.act.filter(function (a) { return a.p; }).map(function (a) { return { p: a.p, pn: edPn(a.p, a.pn), v: a.v, vt: a.macro ? null : edLabel(a.p, a.v), macro: a.macro }; }) };
  }
  function edOpts(list, cur) { return list.map(function (o) { return '<option value="' + esc(String(o[0])) + '"' + (String(o[0]) === String(cur) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join(''); }
  var ED_DAYS = [[-1, 'Tous les jours'], [1, 'Le lundi'], [2, 'Le mardi'], [3, 'Le mercredi'], [4, 'Le jeudi'], [5, 'Le vendredi'], [6, 'Le samedi'], [0, 'Le dimanche']];
  var ED_ROLE = [['e', 'est (condition)'], ['d', 'devient à l\'instant (déclencheur)'], ['u', 'devient (déclencheur)'], ['c', 'change de valeur (déclencheur)'], ['i', 'était (juste avant)']];
  var ED_OPS = [['==', 'égal à'], ['!=', 'différent de'], ['>', 'plus que / après'], ['<', 'moins que / avant'], ['>=', 'au moins'], ['<=', 'au plus']];
  var ED_RT = [['0', 'Oui, à chaque fois'], ['5', 'Après 5 s'], ['30', 'Après 30 s'], ['60', 'Après 1 min'], ['300', 'Après 5 min'], ['600', 'Après 10 min'], ['1800', 'Après 30 min'], ['3600', 'Après 1 h'], ['7200', 'Après 2 h'], ['43200', 'Après 12 h'], ['86400', 'Après 24 h'], ['604800', 'Après 1 semaine'], ['-1', 'Jamais (une seule fois)']];
  function edValHTML(kind, id, v, key) {
    if (!id) return '';
    if (kind === 'clock') { var s = ('0000' + String(v || '')).slice(-4); return '<input type="time" class="ed-in" data-ed-c="' + key + '" value="' + (v ? s.slice(0, 2) + ':' + s.slice(2) : '') + '">'; }
    if (kind === 'num') { var p = edP(id); return '<input type="text" inputmode="decimal" class="ed-in" data-ed-c="' + key + '" value="' + esc(v || '') + '" placeholder="valeur' + (p && p.un ? ' (' + esc(p.un) + ')' : '') + '">'; }
    var m = EVL[id]; if (!m) { edVals(id); return '<select class="ed-in" disabled><option>Lecture des valeurs…</option></select>'; }
    var ks = Object.keys(m); if (v !== '' && v != null && ks.indexOf(String(v)) < 0) ks.unshift(String(v));
    return '<select class="ed-in" data-ed-c="' + key + '"><option value="">Choisir…</option>' + ks.map(function (k) { return '<option value="' + esc(k) + '"' + (String(k) === String(v) ? ' selected' : '') + '>' + esc(m[k] !== undefined ? m[k] : k) + '</option>'; }).join('') + '</select>';
  }
  function edPickBtn(key, id, pn) { return '<button class="ed-pick" data-ed-pick="' + key + '">' + (id ? '<b>' + esc(erPn(edPn(id, pn))) + '</b>' : '<i>Choisir un appareil…</i>') + '<span>›</span></button>'; }
  function edHTML() {
    var D = ED, h = '<div class="sh-hd"><button class="er-back" data-ed-cancel>‹ Annuler</button><button class="close" data-close aria-label="Fermer">×</button></div>';
    if (EDP) return h + edPickerHTML();
    if (D.menu) return h + edMenuHTML(D);
    h += '<h2 class="ed-t">' + (D.id ? 'Modifier la règle' : 'Nouvelle règle') + '</h2>';
    h += '<p class="note-q">Une règle se construit en 3 parties. <b>QUAND</b> : à une heure fixe, ou au moment où un appareil change (un <b>déclencheur</b>). <b>SI</b> : des conditions qui doivent être vraies à ce moment-là. <b>ALORS</b> : ce que la box fait. ' +
      'Rien n\'est écrit dans la box avant que tu aies relu la phrase en bas et confirmé.</p>';
    h += '<label class="ed-l">Nom de la règle</label><input id="ed-name" class="ed-in wide" value="' + esc(D.name) + '" placeholder="Ex. : Volets salon au coucher du soleil" maxlength="80">';
    var G = (EP && EP.groups) || [];
    if (G.length) h += '<label class="ed-l">Groupe</label><select class="ed-in wide" data-ed-c="group">' + edOpts(G.map(function (g) { return [g.id, g.n]; }), D.group) + '</select>';
    // QUAND
    h += '<div class="er-blk bq"><div class="er-h"><i>' + icon('clock') + '</i>QUAND · heures fixes</div>';
    h += D.cron.map(function (c, i) {
      var hrs = [[-1, 'toutes les heures']].concat(Array.apply(null, Array(24)).map(function (x, k) { return [k, k + ' h']; }));
      var mns = [[-1, 'chaque minute']].concat(Array.apply(null, Array(60)).map(function (x, k) { return [k, ('0' + k).slice(-2)]; }));
      return '<div class="ed-row"><select class="ed-in" data-ed-c="cron:' + i + ':d">' + edOpts(ED_DAYS, c.d) + '</select><div class="ed-hm"><select class="ed-in" data-ed-c="cron:' + i + ':h">' + edOpts(hrs, c.h) + '</select><select class="ed-in" data-ed-c="cron:' + i + ':m">' + edOpts(mns, c.m) + '</select></div><button class="ed-x" data-ed-del="cron:' + i + '" aria-label="Enlever">×</button></div>';
    }).join('');
    h += '<button class="ed-add" data-ed-add="cron">+ Ajouter une heure fixe</button>' +
      '<p class="ed-hint">Sans heure fixe, la règle part au moment où un de ses <b>déclencheurs</b> (dans SI) change.</p></div>';
    // SI
    h += '<div class="er-blk bs"><div class="er-h"><i>?</i>SI · déclencheurs et conditions</div>';
    h += D.crit.map(function (c, i) {
      var key = 'crit:' + i, kind = edKind(c.p);
      return '<div class="ed-row col">' + (i ? '<select class="ed-in sm" data-ed-c="' + key + ':o">' + edOpts([['AND', 'ET'], ['OR', 'OU']], c.o) + '</select>' : '') +
        '<div class="ed-line">' + edPickBtn(key, c.p, c.pn) + '<button class="ed-x" data-ed-del="' + key + '" aria-label="Enlever">×</button></div>' +
        (c.p ? '<select class="ed-in" data-ed-c="' + key + ':k">' + edOpts(ED_ROLE, c.k) + '</select>' +
          '<div class="ed-line"><select class="ed-in op" data-ed-c="' + key + ':op">' + edOpts(ED_OPS, c.op) + '</select>' + edValHTML(kind, c.p, c.t, key + ':t') + '</div>' : '') + '</div>';
    }).join('');
    h += '<button class="ed-add" data-ed-add="crit">+ Ajouter un déclencheur ou une condition</button>' +
      '<p class="ed-hint"><b>Déclencheur</b> (« vient de passer à », « devient ») : lance la règle au moment du changement. <b>Condition</b> (« est ») : doit être vraie à ce moment-là, mais ne lance rien seule. ET : tout doit être vrai ; OU : l\'un ou l\'autre.</p></div>';
    h += edActHTML(D);
    h += '<label class="ed-l">Peut-elle se relancer juste après ?</label><select class="ed-in wide" data-ed-c="retrigger">' + edOpts(ED_RT, D.retrigger) + '</select>';
    h += '<label class="ed-chk"><input type="checkbox" data-ed-c="active"' + (D.active ? ' checked' : '') + '> Règle active</label>';
    if (D.notif) h += '<p class="ed-hint">Les notifications (mail, SMS, appel) réglées dans eedomus sont gardées.</p>';
    h += '<div class="ed-sum"><div class="ed-l">Vérifie avant d\'enregistrer</div><div class="er-phrase">' + (D.act.some(function (a) { return a.p; }) ? erPhrase(edAsRule()) : '<i>Ajoute au moins une action.</i>') + '</div>' +
      (edErr ? '<p class="ed-err">' + esc(edErr) + '</p>' : '') +
      '<button class="ed-save' + (edArm ? ' armed-confirm' : '') + '" data-ed-save' + (edBusy ? ' disabled' : '') + '>' + (edBusy ? 'Enregistrement…' : edArm ? 'Oui, enregistrer dans la box' : 'Enregistrer') + '</button>' +
      (edArm ? '<p class="ed-hint c">Touche encore pour confirmer. La règle sera écrite dans eedomus tout de suite.</p>' : '') + '</div>';
    return h;
  }
  // règle de menu : seules les actions se changent (eedomus les range dans la valeur de l'appareil)
  function edMenuHTML(D) {
    var M = D.menu, h = '<h2 class="ed-t">Modifier ce que fait la règle</h2>';
    h += '<div class="er-blk bq"><div class="er-h"><i>' + icon('clock') + '</i>QUAND (ne change pas)</div><div class="er-it">' + esc(erPn(M.pn)) + ' <b>devient</b> ' + esc(M.s) + '</div></div>';
    if (M.loading) return h + '<p class="muted">Lecture du menu dans eedomus…</p>';
    h += edActHTML(D);
    if (M.dead) h += '<p class="ed-hint">' + M.dead + ' action' + (M.dead > 1 ? 's' : '') + ' vers un appareil supprimé ser' + (M.dead > 1 ? 'ont' : 'a') + ' retirée' + (M.dead > 1 ? 's' : '') + '.</p>';
    h += '<p class="ed-hint">Les autres valeurs de « ' + esc(erPn(M.pn)) + ' » sont renvoyées à l\'identique. Si tu enlèves toutes les actions, la règle disparaît.</p>';
    var acts = D.act.filter(function (a) { return a.p; });
    h += '<div class="ed-sum"><div class="ed-l">Vérifie avant d\'enregistrer</div><div class="er-phrase">' + (acts.length ? erPhrase({ cron: [], crit: [{ p: M.p, pn: M.pn, op: '==', t: M.v, tt: M.s, k: 'd', o: 'AND' }], act: edAsRule().act }) : '<i>Aucune action : la règle sera supprimée.</i>') + '</div>' +
      (edErr ? '<p class="ed-err">' + esc(edErr) + '</p>' : '') +
      '<button class="ed-save' + (edArm ? ' armed-confirm' : '') + '" data-ed-save' + (edBusy ? ' disabled' : '') + '>' + (edBusy ? 'Enregistrement…' : edArm ? 'Oui, enregistrer dans la box' : 'Enregistrer') + '</button>' +
      (edArm ? '<p class="ed-hint c">Touche encore pour confirmer. eedomus renumérote alors les règles de ce menu.</p>' : '') + '</div>';
    return h;
  }
  function edMenuStart(R) {
    var c = R.crit[0];
    ED = { id: R.id, menu: { p: c.p, v: String(c.t), pn: c.pn, s: c.tt || R.name, loading: true, dead: 0 }, act: [], crit: [], cron: [], name: R.name };
    EDP = null; edArm = false; edErr = ''; ER.view = 'edit'; sheet.scrollTop = 0; edLoadP(); renderEedr();
    api({ action: 'eedweb.menu', p: c.p }).then(function (j) {
      if (!ED || !ED.menu) return;
      var row = (j.menu.values || []).filter(function (x) { return x.v === String(c.t); })[0];
      if (!row) { edErr = 'Valeur introuvable dans le menu eedomus.'; ED.menu.loading = false; return renderEedr(); }
      ED.menu.s = row.s; ED.menu.loading = false;
      ED.menu.dead = row.act.filter(function (a) { return a.dead; }).length;
      ED.act = row.act.filter(function (a) { return !a.dead; }).map(function (a) { return { p: a.p, pn: a.pn, v: a.v, macro: a.macro }; });
      ED.act.forEach(function (x) { if (edKind(x.p) === 'list') edVals(x.p); });
      renderEedr();
    }).catch(function () { if (ED && ED.menu) { edErr = 'eedomus ne répond pas, réessaie.'; ED.menu.loading = false; renderEedr(); } });
  }
  function edActHTML(D) {
    var h = '';
    h += '<div class="er-blk ba"><div class="er-h"><i>' + icon('play') + '</i>ALORS · ce que fait la box</div>';
    h += D.act.map(function (a, i) {
      var key = 'act:' + i;
      return '<div class="ed-row col"><div class="ed-line">' + (a.macro ? '<div class="ed-pick ro"><b>' + esc(erPn(edPn(a.p, a.pn))) + '</b></div>' : edPickBtn(key, a.p, a.pn)) + '<button class="ed-x" data-ed-del="' + key + '" aria-label="Enlever">×</button></div>' +
        (a.macro ? '<p class="ed-hint">Macro : suite d\'ordres réglée dans eedomus. Elle est gardée telle quelle (tu peux l\'enlever, pas la changer ici).</p>' : a.p ? '<div class="ed-line"><span class="ed-arrow">passe à</span>' + edValHTML(edKind(a.p), a.p, a.v, key + ':v') + '</div>' : '') + '</div>';
    }).join('');
    h += '<button class="ed-add" data-ed-add="act">+ Ajouter une action</button></div>';
    return h;
  }
  function edPickerHTML() {
    var L = (EP && EP.list) || [];
    if (!L.length) { edLoadP(); return '<p class="muted">Lecture des appareils eedomus…</p>'; }
    var q = erNorm(EDP.q || ''), sel = L.filter(function (p) { return !q || erNorm(p.n + ' ' + p.r + ' ' + p.u).indexOf(q) >= 0; });
    if (EDP.kind === 'act') sel = sel.filter(function (p) { return !/horloge|ephemeride/i.test(p.r + ' ' + p.n) || q; });
    var G = {}, order = [];
    sel.forEach(function (p) { var r = p.r || 'Autres'; if (!G[r]) { G[r] = []; order.push(r); } G[r].push(p); });
    order.sort(function (a, b) { return a.localeCompare(b); });
    return '<h2 class="ed-t">' + (EDP.kind === 'act' ? 'Quel appareil piloter ?' : 'Quel appareil surveiller ?') + '</h2>' +
      '<button class="er-back" data-ed-unpick>‹ Retour à la règle</button>' +
      '<input id="ed-pq" class="er-q" type="search" placeholder="Chercher un appareil, une pièce…" value="' + esc(EDP.q || '') + '">' +
      '<div id="ed-plist">' + edPListHTML(order, G) + '</div>';
  }
  function edPListHTML(order, G) {
    if (!order) { var L = (EP && EP.list) || [], q = erNorm(EDP.q || ''); G = {}; order = []; L.filter(function (p) { return !q || erNorm(p.n + ' ' + p.r + ' ' + p.u).indexOf(q) >= 0; }).forEach(function (p) { var r = p.r || 'Autres'; if (!G[r]) { G[r] = []; order.push(r); } G[r].push(p); }); order.sort(function (a, b) { return a.localeCompare(b); }); }
    if (!order.length) return '<p class="muted">Aucun appareil.</p>';
    return order.map(function (r) { return '<div class="er-g">' + esc(r) + '</div><div class="er-card">' + G[r].map(function (p) { return '<button class="ed-prow" data-ed-p="' + p.id + '"><b>' + esc(p.n) + '</b><small>' + esc(p.u) + '</small></button>'; }).join('') + '</div>'; }).join('');
  }
  function edStart(R) { ED = edFrom(R); EDP = null; edArm = false; edErr = ''; ER.view = 'edit'; sheet.scrollTop = 0; edLoadP(); ED.crit.concat(ED.act).forEach(function (x) { if (x.p && edKind(x.p) === 'list') edVals(x.p); }); renderEedr(); }
  function edSet(key, val) {
    var k = key.split(':'), D = ED;
    if (k[0] === 'group') D.group = Number(val);
    else if (k[0] === 'retrigger') D.retrigger = val;
    else if (k[0] === 'active') D.active = !!val;
    else if (k[0] === 'cron') D.cron[k[1]][k[2]] = Number(val);
    else if (k[0] === 'crit' || k[0] === 'act') {
      var x = D[k[0]][k[1]], f = k[2];
      if ((f === 't' || f === 'v') && edKind(x.p) === 'clock') val = String(val).replace(':', '');
      x[f] = val;
    }
    edArm = false; edErr = '';
  }
  function edCheck() {
    var D = ED;
    if (D.menu) { if (D.menu.loading) return 'Lecture du menu en cours…'; for (var a = 0; a < D.act.length; a++) { if (!D.act[a].p) return 'Choisis l\'appareil de l\'action n° ' + (a + 1) + '.'; if (D.act[a].v === '' || D.act[a].v == null) return 'Choisis ce que fait l\'action n° ' + (a + 1) + '.'; } return ''; }
    if (!String(D.name).trim()) return 'Donne un nom à la règle.';
    if (!D.act.length) return 'Ajoute au moins une action (ALORS).';
    for (var i = 0; i < D.crit.length; i++) { if (!D.crit[i].p) return 'Choisis l\'appareil de la condition n° ' + (i + 1) + '.'; if (D.crit[i].t === '' || D.crit[i].t == null) return 'Choisis la valeur de la condition n° ' + (i + 1) + '.'; }
    for (var j = 0; j < D.act.length; j++) { if (!D.act[j].p) return 'Choisis l\'appareil de l\'action n° ' + (j + 1) + '.'; if (D.act[j].v === '' || D.act[j].v == null) return 'Choisis ce que fait l\'action n° ' + (j + 1) + '.'; }
    return '';
  }
  var ED_ERR = { no_account: 'Compte eedomus non relié.', menu_locked: 'Ce menu ne se modifie pas ici.', save_not_applied: 'eedomus n\'a pas gardé le changement', value_not_found: 'Cette valeur n\'existe plus', too_many: 'Trop d\'actions pour ce menu', bad_value: 'Choisis ce que fait chaque action', rule_menu: 'C\'est une règle de menu d\'appareil : elle se modifie dans eedomus.', bad_periph: 'Un appareil n\'existe plus dans eedomus.', bad_macro: 'Une macro ne peut pas être ajoutée ici.', no_action: 'Ajoute au moins une action.', save_refused: 'eedomus a refusé la règle', bad_name: 'Donne un nom à la règle.' };
  function edSave() {
    var e = edCheck(); if (e) { edErr = e; edArm = false; return renderEedr(); }
    if (!edArm) { edArm = true; return renderEedr(); }
    var D = ED; edBusy = true; renderEedr();
    if (D.menu) return api({ action: 'eedweb.menusave', p: D.menu.p, v: D.menu.v, act: D.act.map(function (a) { return { p: a.p, v: a.v }; }) })
      .then(function (j) {
        edBusy = false; edArm = false; if (j.list) { EDR = { list: j.list, at: Date.now() }; pcSet('eedr', EDR); }
        ED = null; ER.err = false; sheet.scrollTop = 0;
        if (j.rid) { ER.view = 'rule'; ER.id = j.rid; delete ERULE[j.rid]; erRuleLoad(j.rid); } else ER.view = 'list';
        renderEedr(); toast(j.rid ? 'Actions enregistrées dans la box' : 'Règle de menu supprimée');
      }).catch(function (err) { edBusy = false; edArm = false; var m = String((err && err.message) || ''); edErr = (ED_ERR[m.split(':')[0]] || 'eedomus ne répond pas, réessaie') + '.'; renderEedr(); });
    api({ action: 'eedweb.save', rule: { id: D.id, name: String(D.name).trim(), active: D.active, retrigger: D.retrigger, group: D.group, cron: D.cron,
      crit: D.crit.map(function (c) { return { p: c.p, op: c.op, k: c.k, o: c.o, t: c.t }; }), act: D.act.map(function (a) { return { p: a.p, v: a.v }; }) } })
      .then(function (j) {
        edBusy = false; edArm = false; ERULE[j.id] = j.rule; if (j.list) { EDR = { list: j.list, at: Date.now() }; pcSet('eedr', EDR); }
        ED = null; ER.view = 'rule'; ER.id = j.id; ER.err = false; sheet.scrollTop = 0; renderEedr(); toast('Règle enregistrée dans la box');
      }).catch(function (err) { edBusy = false; edArm = false; var m = String((err && err.message) || ''); edErr = (ED_ERR[m.split(':')[0]] || 'eedomus ne répond pas, réessaie') + (/save_refused/.test(m) && err.detail ? ' : ' + err.detail : '') + '.'; renderEedr(); });
  }
  function erRefresh() { var el = document.getElementById('er-list'); if (ER.view === 'list' && el) el.innerHTML = erListHTML(); else renderEedr(); }
  function erToggle(id) {
    var x = ((EDR && EDR.list) || []).filter(function (y) { return y.id === id; })[0]; if (!x || erTog[id]) return;
    var want = !x.a; erTog[id] = 1; renderEedr();
    api({ action: 'eedweb.toggle', ids: [id], active: want }).then(function (j) {
      delete erTog[id]; EDR = { list: j.list, at: Date.now() }; pcSet('eedr', EDR);
      if (ERULE[id]) ERULE[id].active = want; erRefresh(); toast('« ' + x.n + ' » ' + (want ? 'activée' : 'désactivée'));
    }).catch(function () { delete erTog[id]; renderEedr(); toast('eedomus ne répond pas, réessaie', true); });
  }
  // ---------- Agenda : journées eedomus (travail / maison / absence) ----------
  // eedomus garde sa semaine type et ses règles ; Maison y ajoute des jours et des périodes (gardés aussi sur l'iPhone, renvoyés si le serveur les perd)
  var AG = (pcGet('agenda') || {}).v || null, agBusy = false, agAt = 0, AGM = 0, AGE = null, agResent = 0;
  var AGT = { 1: 'Travail', 2: 'Maison', 3: 'Absence' }, AGC = { 1: 'agw', 2: 'agm', 3: 'aga' };
  function agLocal() { try { return JSON.parse(localStorage.getItem('maison-agenda') || 'null'); } catch (e) { return null; } }
  function agKeep(j) {
    // le serveur peut perdre une période juste enregistrée (deux tâches qui se chevauchent) : si l'iPhone a une version
    // plus récente, on la garde (affichée et conservée) et agGuard la renvoie, au lieu de l'effacer avec l'ancienne
    var L = agLocal();
    if (L && L.at && L.at > (j.at || 0) && JSON.stringify(L.per || []) !== JSON.stringify(j.per || [])) { j.per = L.per || []; agPending(); }
    else { try { localStorage.setItem('maison-agenda', JSON.stringify({ per: j.per || [], at: j.at || 0 })); } catch (e) {} }
    AG = j; agAt = Date.now(); pcSet('agenda', j);
    var N = null; try { N = JSON.parse(localStorage.getItem('maison-agnotes') || 'null'); } catch (e) {}
    if (j.notes && (!N || (j.notesAt || 0) >= N.at)) { try { localStorage.setItem('maison-agnotes', JSON.stringify({ notes: j.notes, at: j.notesAt || 0 })); } catch (e) {} }
    else if (N && N.at > (j.notesAt || 0) && Date.now() - agResent > 60000) { agResent = Date.now(); api({ action: 'agenda.notes', notes: N.notes, at: N.at }).then(function (k) { AG = k; pcSet('agenda', k); }).catch(function () {}); }
  }
  var AGN = false; // édition du texte « ce qui change »
  function loadAgenda(force) {
    if (agBusy || (!force && AG && Date.now() - agAt < 60000)) return;
    agBusy = true;
    api({ action: 'agenda' }).then(function (j) { agBusy = false; agKeep(j); agGuard(j.at); if (!busy()) { render(); if (sheet.dataset.view === 'agenda') renderAgenda(); } }).catch(function () { agBusy = false; });
  }
  // le serveur a perdu ou a une version plus ancienne : l'iPhone renvoie la sienne
  // après un enregistrement : on revérifie le serveur 3 fois (45 s, 2 min, 5 min) et on renvoie si la période a disparu
  var agChk = [];
  function agPending() {
    if (agChk.length) return;
    [45, 120, 300].forEach(function (s) { agChk.push(setTimeout(function () { agResent = 0; loadAgenda(true); }, s * 1000)); });
    setTimeout(function () { agChk = []; }, 301000);
  }
  function agGuard(srvAt) {
    var L = agLocal(); if (!L || !L.at || (srvAt || 0) >= L.at || Date.now() - agResent < 20000) return;
    agResent = Date.now();
    api({ action: 'agenda.save', per: L.per, at: L.at }).then(function (j) { agKeep(j); }).catch(function () {});
  }
  function agIso(d) { return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function agDay(off) { var d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + off); return agIso(d); }
  function agDow(iso) { return (new Date(iso + 'T12:00:00').getDay() + 6) % 7; }
  function agExc(iso) { var t = null; ((AG && AG.per) || []).forEach(function (x) { if (x.from <= iso && iso <= x.to) t = x.type; }); return t; }
  function agTypeOf(iso) { var e = agExc(iso); return e || (AG && AG.week && AG.week[agDow(iso)]) || null; }
  function agShort(iso) { return new Date(iso + 'T12:00:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }); }
  function agQrow() {
    loadAgenda(false);
    var c = AG && AG.cur, t0 = c && c.today, t1 = c && c.tomorrow;
    var st = !AG ? '…' : (AGT[t0] || '?') + ' · demain ' + (AGT[t1] || '?').toLowerCase();
    return '<div class="qrow"><span class="ic">' + icon('cal') + '</span><span class="qn"><b>Planning eedomus</b><small>' + esc(st) + '</small></span><button class="qbtn" data-agenda>Changer</button></div>';
  }
  function agSeg(off, cur) {
    return '<div class="seg3" role="group">' + [1, 2, 3].map(function (t) { return '<button class="' + (cur === t ? 'on ' + AGC[t] : '') + '" data-ag-day="' + off + '" data-ag-t="' + t + '">' + AGT[t] + '</button>'; }).join('') + '</div>';
  }
  // MD5 (le site eedomus attend l'empreinte du mot de passe, pas le mot de passe)
  function md5(str) {
    function ad(x, y) { var l = (x & 0xFFFF) + (y & 0xFFFF); return (((x >> 16) + (y >> 16) + (l >> 16)) << 16) | (l & 0xFFFF); }
    function rl(n, c) { return (n << c) | (n >>> (32 - c)); }
    function cm(q, a, b, x, s, t) { return ad(rl(ad(ad(a, q), ad(x, t)), s), b); }
    function ff(a, b, c, d, x, s, t) { return cm((b & c) | (~b & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cm((b & d) | (c & ~d), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cm(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cm(c ^ (b | ~d), a, b, x, s, t); }
    str = unescape(encodeURIComponent(str));
    var n = ((str.length + 8) >> 6) + 1, x = [], i; for (i = 0; i < n * 16; i++) x[i] = 0;
    for (i = 0; i < str.length; i++) x[i >> 2] |= str.charCodeAt(i) << ((i % 4) * 8);
    x[i >> 2] |= 0x80 << ((i % 4) * 8); x[n * 16 - 2] = str.length * 8;
    var a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    var S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21], K = [];
    for (i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    for (i = 0; i < x.length; i += 16) {
      var oa = a, ob = b, oc = c, od = d, j, f, g, t;
      for (j = 0; j < 64; j++) {
        if (j < 16) { f = ff; g = j; } else if (j < 32) { f = gg; g = (5 * j + 1) % 16; } else if (j < 48) { f = hh; g = (3 * j + 5) % 16; } else { f = ii; g = (7 * j) % 16; }
        t = f(a, b, c, d, x[i + g] | 0, S[(j >> 4) * 4 + (j % 4)], K[j]); a = d; d = c; c = b; b = t;
      }
      a = ad(a, oa); b = ad(b, ob); c = ad(c, oc); d = ad(d, od);
    }
    var hex = ''; [a, b, c, d].forEach(function (v) { for (var k = 0; k < 4; k++) hex += ('0' + ((v >> (k * 8)) & 255).toString(16)).slice(-2); });
    return hex;
  }
  var EW = null, ewBusy = false, ewForm = false;
  function ewLocal() { try { return JSON.parse(localStorage.getItem('maison-eedweb') || 'null'); } catch (e) { return null; } }
  function ewLoad() {
    if (ewBusy || EW) return; ewBusy = true;
    api({ action: 'eedweb.account' }).then(function (j) {
      var L = ewLocal();
      // compte perdu par le serveur : l'iPhone le renvoie (empreinte seulement)
      if (!j.configured && L && L.user) return api({ action: 'eedweb.account', user: L.user, of: L.of, n: L.n }).then(function (k) { ewBusy = false; EW = k; renderAgenda(); });
      ewBusy = false; EW = j; renderAgenda();
    }).catch(function () { ewBusy = false; });
  }
  function ewHTML() {
    ewLoad();
    if (EW && EW.configured && !ewForm) return '<div class="ag-ew"><span>' + icon('shieldok') + 'Compte eedomus relié (' + esc(EW.user || '') + ') : Claude peut lire tes règles.</span><button class="ag-nedit" data-ew-edit>Changer</button> <button class="ag-nedit" data-ew-clear>Délier</button></div>';
    if (!ewForm) return '<button class="ag-nedit" data-ew-edit>' + icon('gear') + 'Relier mon compte eedomus (lecture des règles)</button>';
    return '<div class="ag-ed gr-form"><b>Compte eedomus</b><label>Identifiant ou e-mail<input id="ew-user" autocomplete="username" autocapitalize="off" spellcheck="false"></label>' +
      '<label>Mot de passe<input id="ew-pass" type="password" autocomplete="current-password"></label>' +
      '<p class="ag-hint">Le mot de passe ne quitte pas l\'iPhone : seule son empreinte (comme le fait le site eedomus) est envoyée au serveur, qui ne fait que lire les règles.</p>' +
      (EW && EW.err ? '<p class="ag-hint" style="color:var(--warn)">' + esc(EW.err) + '</p>' : '') +
      '<div class="ag-btns"><button class="act" data-ew-cancel>Annuler</button><button class="act primary" data-ew-save>Relier</button></div></div>';
  }
  function agInfoHTML() {
    var N = (AG && AG.notes) || {}, any = N[1] || N[2] || N[3];
    if (AGN) {
      return '<div class="ag-ed ag-notes"><b>Ce qui change selon la journée</b>' + [3, 2, 1].map(function (t) {
        return '<label><span class="ag-lab"><em class="' + AGC[t] + '"></em>' + AGT[t] + '</span><textarea id="ag-n' + t + '" rows="3" maxlength="600" placeholder="Ex. : alarme activée à 8h30, volets fermés toute la journée…">' + esc(N[t] || '') + '</textarea></label>';
      }).join('') + '<div class="ag-btns"><button class="act" data-ag-ncancel>Annuler</button><button class="act primary" data-ag-nsave>Enregistrer</button></div></div>';
    }
    var txt = 'Le type de journée est lu par tes règles eedomus (Programmation → Règles) : ce sont elles qui décident quoi faire. ' +
      'Maison ne pilote rien lui-même, il change seulement la journée dans eedomus.';
    var rows = [3, 2, 1].map(function (t) { return '<span class="ag-nrow"><em class="' + AGC[t] + '"></em><b>' + AGT[t] + ' :</b> ' + (N[t] ? esc(N[t]) : '<i>pas encore décrit</i>') + '</span>'; }).join('');
    return '<p class="note-q">' + esc(txt) + rows + '<button class="ag-nedit" data-ag-notes>' + icon('pen') + (any ? 'Modifier ces textes' : 'Décrire ce qui change') + '</button></p>' + ewHTML();
  }
  function renderAgenda() {
    if (sheet.dataset.view !== 'agenda') return;
    var h = '<div class="sh-hd"><h2>Planning eedomus</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    if (!AG) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">Lecture de l\'agenda eedomus…</p></div>'; return; }
    var c = AG.cur || {}, d0 = agDay(0), d1 = agDay(1), J = ['lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.', 'dim.'];
    h += '<div class="agcard"><div class="ag-t">Journée <span>dans eedomus</span></div>' +
      '<div class="ag-day"><b>Aujourd\'hui<small>' + J[agDow(d0)] + ' ' + agShort(d0) + '</small></b>' + agSeg(0, c.today) + '</div>' +
      '<div class="ag-day"><b>Demain<small>' + J[agDow(d1)] + ' ' + agShort(d1) + '</small></b>' + agSeg(1, c.tomorrow) + '</div>' +
      '<p class="ag-hint">Un choix est envoyé tout de suite à eedomus, qui applique ses règles.</p>' + agInfoHTML() + '</div>';
    // semaine type (réglée dans eedomus)
    var W = AG.week || [];
    h += '<div class="agcard"><div class="ag-t">Semaine type <span>réglée dans eedomus</span></div><div class="ag-week">' +
      ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'].map(function (n, i) { return '<span class="' + (AGC[W[i]] || '') + '">' + n + '</span>'; }).join('') + '</div></div>';
    // calendrier du mois
    var m0 = new Date(); m0.setDate(1); m0.setHours(12, 0, 0, 0); m0.setMonth(m0.getMonth() + AGM);
    var first = (m0.getDay() + 6) % 7, nd = new Date(m0.getFullYear(), m0.getMonth() + 1, 0).getDate(), cal = '';
    ['L', 'M', 'M', 'J', 'V', 'S', 'D'].forEach(function (x) { cal += '<i>' + x + '</i>'; });
    for (var k = 0; k < first; k++) cal += '<span class="nil"></span>';
    for (var dd = 1; dd <= nd; dd++) {
      var iso = agIso(new Date(m0.getFullYear(), m0.getMonth(), dd, 12)), t = agTypeOf(iso), ex = agExc(iso);
      cal += '<button class="' + (AGC[t] || '') + (ex ? ' ex' : '') + (iso === d0 ? ' now' : '') + (iso < d0 ? ' past' : '') + '"' + (iso < d0 ? ' disabled' : ' data-ag-pick="' + iso + '"') + '>' + dd + '</button>';
    }
    h += '<div class="agcard"><div class="ag-mh"><button data-ag-m="-1"' + (AGM <= 0 ? ' disabled' : '') + ' aria-label="Mois précédent">‹</button><b>' +
      m0.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }) + '</b><button data-ag-m="1"' + (AGM >= 11 ? ' disabled' : '') + ' aria-label="Mois suivant">›</button></div>' +
      '<div class="ag-cal">' + cal + '</div>' +
      '<div class="ag-leg"><span><em class="agw"></em>Travail</span><span><em class="agm"></em>Maison</span><span><em class="aga"></em>Absence</span><span>• ajouté dans Maison</span></div>';
    // éditeur de période
    if (AGE) {
      h += '<div class="ag-ed"><b>' + (AGE.i >= 0 ? 'Modifier la période' : 'Nouvelle période') + '</b>' +
        '<label>Nom (facultatif)<input id="ag-name" maxlength="40" placeholder="Vacances, déplacement…" value="' + esc(AGE.name || '') + '"></label>' +
        '<div class="ag-dates"><label>Du<input type="date" id="ag-from" min="' + d0 + '" value="' + AGE.from + '"></label><label>Au<input type="date" id="ag-to" min="' + d0 + '" value="' + AGE.to + '"></label></div>' +
        '<div class="seg3">' + [1, 2, 3].map(function (t) { return '<button class="' + (AGE.type === t ? 'on ' + AGC[t] : '') + '" data-ag-et="' + t + '">' + AGT[t] + '</button>'; }).join('') + '</div>' +
        '<div class="ag-btns"><button class="act" data-ag-cancel>Annuler</button><button class="act primary" data-ag-save>Enregistrer</button></div>' +
        (AGE.i >= 0 ? '<button class="ag-del" data-ag-del="' + AGE.i + '">Supprimer cette période</button>' : '') + '</div>';
    }
    // périodes à venir
    var per = (AG.per || []).map(function (x, i) { return { x: x, i: i }; }).filter(function (o) { return o.x.to >= d0; }).sort(function (a, b) { return a.x.from < b.x.from ? -1 : 1; });
    if (per.length) h += '<div class="ag-list">' + per.map(function (o) {
      var x = o.x, when = x.from === x.to ? 'le ' + agShort(x.from) : 'du ' + agShort(x.from) + ' au ' + agShort(x.to);
      return '<button class="ag-it" data-ag-edit="' + o.i + '"><span><b>' + esc(x.name || AGT[x.type]) + '</b><small>' + when + ' · ' + AGT[x.type] + '</small></span><em class="' + AGC[x.type] + '"></em></button>';
    }).join('') + '</div>';
    if (!AGE) h += '<button class="act wide" data-ag-new>+ Ajouter une période</button>';
    h += '</div><p class="ag-hint">Les jours ajoutés ici sont envoyés à eedomus la veille (journée de demain) puis juste après minuit. Le reste suit la semaine type d\'eedomus.</p>';
    // garder la position (l'iPhone remet parfois la page en haut quand son contenu est remplacé)
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
    requestAnimationFrame(function () { if (Math.abs(sheet.scrollTop - keep) > 2) sheet.scrollTop = keep; });
  }
  function agEdRead() { var f = document.getElementById('ag-from'), t = document.getElementById('ag-to'), n = document.getElementById('ag-name'); if (f) AGE.from = f.value; if (t) AGE.to = t.value; if (n) AGE.name = n.value.trim(); }
  function agSaveList(per, msg) {
    var at = Date.now();
    try { localStorage.setItem('maison-agenda', JSON.stringify({ per: per, at: at })); } catch (e) {}
    AG.per = per; AGE = null; renderAgenda();
    agPending();
    api({ action: 'agenda.save', per: per, at: at }).then(function (j) { agKeep(j); renderAgenda(); render(); toast(msg); }).catch(function () { toast('Agenda non enregistré, nouvel essai plus tard', true); });
  }
  function renderTimers() {
    var S = tByKey(), h = '<div class="sh-hd"><h2>Programmes</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    if (!IQ || !IQ.exo) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">Lecture de l\'électrolyseur…</p></div>'; return; }
    h += '<p class="note-q">Touche un programme pour le modifier. Mettre la même heure de début et de fin (00:00 – 00:00) le désactive.</p>';
    TGROUPS.forEach(function (g) {
      h += '<h3>' + esc(g[0]) + '</h3><div class="evlist">';
      g[1].forEach(function (k) {
        var s = S[k]; if (!s) return;
        var open = TED && TED.sch === k;
        h += '<button class="tm' + (s.enabled ? ' on' : '') + (open ? ' open' : '') + '" data-tm="' + k + '"><span><b>' + esc(TNAME[k]) + '</b><small>' +
          (s.enabled ? esc(s.start) + ' – ' + esc(s.end) + (s.active ? ' · en cours' : '') : 'Désactivé') + '</small></span>' +
          (s.rpm ? '<span class="tm-rpm">' + s.rpm + ' tr/min</span>' : '<span></span>') + icon('down') + '</button>';
        if (open) {
          h += '<div class="ted"><div class="ted-row"><label for="ted-start">Début</label><input id="ted-start" type="time" value="' + esc(TED.start) + '"></div>' +
            '<div class="ted-row"><label for="ted-end">Fin</label><input id="ted-end" type="time" value="' + esc(TED.end) + '"></div>' +
            (TED.rpm != null ? '<div class="ted-row"><label>Vitesse pompe</label><div class="stp"><button data-ted-rpm="-100" aria-label="Moins">−</button><b id="ted-rpm">' + TED.rpm + '</b><button data-ted-rpm="100" aria-label="Plus">+</button></div></div>' : '') +
            '<div class="ted-btns"><button class="act" data-ted-off>Désactiver</button><button class="act primary" data-ted-save>Enregistrer</button></div></div>';
        }
      });
      h += '</div>';
    });
    var keep = sheet.scrollTop;
    sheet.innerHTML = '<div class="sh-in">' + h + '</div>';
    sheet.scrollTop = keep;
  }
  function saveTimer(start, end) {
    var t = TED; if (!t) return;
    var body = { action: 'iq.sched', sch: t.sch, start: start, end: end };
    if (t.rpm != null) body.rpm = t.rpm;
    toast('Envoi du programme…');
    api(body).then(function () {
      // affichage immédiat, puis relecture de l'état réel
      var s = tByKey()[t.sch]; if (s) { s.start = start; s.end = end; s.enabled = start !== end; if (t.rpm != null) s.rpm = t.rpm; }
      TED = null; renderTimers(); render();
      toast(TNAME[t.sch] + (start === end ? ' désactivé' : ' : ' + start + ' – ' + end));
      setTimeout(function () { refreshIq(true); }, 5000);
      setTimeout(function () { refreshIq(true); if (!sheet.hidden && sheet.dataset.view === 'timers' && !TED) renderTimers(); }, 15000);
    }).catch(function (e) { toast(e.status === 403 ? 'Horaire invalide' : 'iAquaLink ne répond pas, réessaie', true); });
  }
  var autoLive = store.get('maison.autolive') === '1', camHd = {}, camsSig = '';
  var camSlow = {}; try { camSlow = JSON.parse(localStorage.getItem('maison-camslow') || '{}') || {}; } catch (e) {}
  var camTry = {}, camHdOn = {}, camRelayBad = {};
  // direct en retard (le lecteur de l'iPhone démarre plusieurs secondes derrière) : recalé sur le moment présent
  // (le lecteur garde normalement 3 à 4 s de réserve : on ne recale qu'au démarrage, puis seulement si le retard devient vraiment grand)
  function liveEdge(v, lim) {
    try { var sk = v.seekable; if (!sk || !sk.length) return; var end = sk.end(sk.length - 1); if (end - v.currentTime > lim) v.currentTime = Math.max(0, end - 3); } catch (e) {}
  }
  function liveWatch(v) {
    if (!v.dataset.fb) v.addEventListener('playing', function () { liveEdge(v, 6); }, { once: true }); // la Freebox indique déjà où démarrer
    var iv = setInterval(function () { if (!v.isConnected) return clearInterval(iv); if (!v.paused) liveEdge(v, 12); }, 10000);
  }
  // HD préparée en arrière-plan pendant que la SD s'affiche ; échangée sans écran noir quand elle joue
  function hdSwap(v) {
    var url = v.dataset.hdnext, id = v.id.slice(2); if (!url) return; delete v.dataset.hdnext;
    var h = document.createElement('video'); h.muted = true; h.playsInline = true; h.autoplay = true; h.setAttribute('playsinline', ''); h.controls = true;
    h.className = 'hdpre'; h.src = url; v.parentNode.insertBefore(h, v.nextSibling);
    var done = false, t = setTimeout(function () { if (!done) { done = true; h.remove(); } }, 25000); // la HD ne vient pas : on reste en SD
    h.addEventListener('playing', function () {
      if (done || !v.isConnected) return; done = true; clearTimeout(t);
      h.classList.remove('hdpre'); h.id = v.id; h.dataset.att = '1'; v.remove(); camHdOn[id] = true; liveWatch(h);
      var b = document.querySelector('[data-hd="' + id + '"]'); if (b) { b.classList.add('on'); b.textContent = 'HD'; }
    });
  }
  // Direct vidéo : message d'attente, nouvel essai automatique, passage en SD si la HD ne passe pas
  function attachLives(root) {
    Array.prototype.forEach.call((root || document).querySelectorAll('video[id^="v-"]'), function (v) {
      if (v.dataset.att) return; v.dataset.att = '1';
      var id = v.id.slice(2), card = v.closest('.camcard'), ov = document.createElement('div');
      ov.className = 'camwait'; ov.innerHTML = '<span class="spin"></span><span>' + (camTry[id] ? 'Nouvel essai (' + (camTry[id] + 1) + '/3)…' : 'Connexion à la caméra…') + '</span><b class="cwp">0 %</b>';
      // pourcentage de démarrage (estimé : ~2 s par la Freebox, ~8 s par Imou)
      var est = v.dataset.fb ? (v.dataset.fb === 'fast' ? 2500 : 5000) : 15000, tp = Date.now();
      var pt = setInterval(function () { var e = ov.querySelector('.cwp'); if (!e || !ov.isConnected) return clearInterval(pt); e.textContent = Math.min(95, Math.round((Date.now() - tp) / est * 100)) + ' %'; }, 150);
      if (card) card.appendChild(ov);
      var done = false, t0 = Date.now();
      var ok = function () { if (done) return; done = true; camTry[id] = 0; ov.remove(); hdSwap(v); if (Date.now() - t0 > 6000) { camSlow[id] = Date.now(); try { localStorage.setItem('maison-camslow', JSON.stringify(camSlow)); } catch (e) {} } };
      var fail = function () {
        if (done) return;
        // direct par la Freebox impossible : on repasse tout de suite par Imou
        if (v.dataset.fb) { done = true; camRelayBad[id] = Date.now(); setTimeout(function () { if (sheet.dataset.view === 'cams' && !sheet.hidden) renderCams(); else render(); }, 300); return; }
        done = true;
        var n = camTry[id] = (camTry[id] || 0) + 1;
        if (camHd[id] !== false && n === 1) { camHd[id] = false; camSlow[id] = Date.now(); try { localStorage.setItem('maison-camslow', JSON.stringify(camSlow)); } catch (e) {} }
        if (n < 3) { ov.innerHTML = '<span class="spin"></span><span>La caméra répond lentement, nouvel essai…</span>'; setTimeout(function () { if (sheet.dataset.view === 'cams' && !sheet.hidden) renderCams(); else render(); }, 1500); }
        else { camTry[id] = 0; ov.innerHTML = '<span>La caméra ne répond pas (Wi-Fi trop faible ?).</span><button class="act" data-live="' + id + '">Réessayer</button>'; }
      };
      v.addEventListener('playing', ok); v.addEventListener('loadeddata', ok); liveWatch(v);
      v.addEventListener('error', fail);
      setTimeout(function () { if (!done && v.isConnected) fail(); }, v.dataset.fb ? 12000 : 45000); // les caméras éloignées mettent jusqu'à 15 s à répondre
    });
  }
  function camCardHTML(c) {
    var live = ((autoLive && TAB === 'cams') || liveCam === c.id) && c.live;
    var hd = camHd[c.id] !== undefined ? camHd[c.id] : (!autoLive && liveCam === c.id && !camSlow[c.id]);
    var src = c.src === 'imou' && hd && c.liveHd ? c.liveHd : c.live, hdNext = '', viaFb = false;
    // Netatmo : qualité basse (moins lourde pour un Wi-Fi juste) dès qu'une caméra a été lente ou a échoué une fois
    if (c.src !== 'imou' && c.liveLow && (camHd[c.id] === false || camSlow[c.id])) src = c.liveLow;
    // direct par la Freebox (réseau de la maison) : démarre en 1 à 2 s ; la HD reste au choix par Imou (bouton HD)
    if (live && c.src === 'imou' && RELAY && RELAY.url && camHd[c.id] !== true && !(camRelayBad[c.id] && Date.now() - camRelayBad[c.id] < 600000)) {
      viaFb = true; hd = false; src = relayUrl('/live/' + c.id.replace(/[^A-Za-z0-9_-]/g, '_') + '/index.m3u8' + (liveCam === c.id ? '' : '?m=c'));
    }
    // pleine largeur seulement pour la caméra touchée (en « Tout en direct », la grille reste sur deux colonnes)
    return '<div class="camcard' + (live && liveCam === c.id ? ' wide' : '') + '" id="cc-' + esc(c.id) + '">' +
      (live ? (liveCam === c.id ? '' : '<div class="camtap" data-camwide="' + esc(c.id) + '" role="button" aria-label="Agrandir ' + esc(c.name) + '">') +
          '<video id="v-' + esc(c.id) + '" src="' + esc(src) + '"' + (viaFb ? ' data-fb="' + (liveCam === c.id ? 'fast' : 'copy') + '"' + (liveCam === c.id ? '' : ' class="unsqueeze"') : (live && c.src === 'imou' && !hd ? ' class="unsqueeze"' : '')) + ' autoplay muted playsinline' + (liveCam === c.id ? ' controls' : '') + '></video>' +
          (liveCam === c.id ? '' : '<span class="cexp">' + icon('expand') + '</span></div>')
        : '<button class="camimg" data-live="' + esc(c.id) + '"' + (c.live ? '' : ' disabled') + '>' + (c.snapshot ? '<img alt="" data-sid="' + esc(c.id) + '" src="' + esc(snapUrl(c)) + '">' : '') +
          '<span class="play">' + icon('play') + (c.live ? 'Voir en direct' : 'Indisponible') + '</span></button>') +
      '<div class="cammeta"><b>' + esc(c.name) + '</b><span class="cm-r">' + (live && liveCam === c.id ? '<button class="hdbtn cred" data-vfs="' + esc(c.id) + '" aria-label="Plein écran">' + icon('expand') + '</button>' : '') +
        (live && liveCam === c.id && autoLive ? '<button class="hdbtn cred" data-camwide="" aria-label="Réduire">' + icon('x') + '</button>' : '') +
      (live && c.src === 'imou' && c.liveHd ? '<button class="hdbtn' + (hd ? ' on' : '') + '" data-hd="' + esc(c.id) + '">' + (hd ? 'HD' : viaFb ? 'Passer en HD' : 'SD') + '</button>' : '') +
      '<button class="recbtn" data-rec="' + esc(c.id) + '" aria-label="Enregistrements">' + icon('rec') + '<span class="rt">Enregistrements</span></button>' +
      '<span class="' + (c.on ? 'ok' : 'bad') + '">' + (c.on ? 'En ligne' : 'Hors ligne') + '</span></span></div></div>';
  }

  // ---------- Enregistrements : carte SD Imou (par jour) et clips d'événements Netatmo ----------
  var REC = null; // { cam, date, list, loading, error, play: { url, label } }
  function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function camById(id) { return allCams().filter(function (c) { return c.id === id; })[0] || null; }
  function openRec(camId, play) {
    REC = { cam: camId, date: ymd(new Date()), list: null, loading: false, error: false, play: play || null, rate: +(store.get('maison.recrate') || 1) || 1 };
    liveCam = null; sheet.scrollTop = 0; relayGet(); openSheet('rec'); loadRec();
  }
  // Listes d'enregistrements gardées sur l'iPhone : un jour passé ne change plus (affiché sans rien redemander) ;
  // aujourd'hui s'affiche depuis le cache puis se met à jour.
  function recCache() { var c = pcGet('rec'); return c ? c.v : {}; }
  // ---------- Relais caméras de la Freebox : vidéos lues depuis la maison, en ~1 s, sans forfait Imou ----------
  // Le serveur donne l'adresse du relais et un jeton valable 1 jour (gardés sur l'iPhone). Sans relais : Imou / Netatmo comme avant.
  var RELAY = (pcGet('relay') || {}).v || null, relayP = null, relayAsk = 0, RELAY_PAIR = null;
  function relayGet(force) {
    if (!force && RELAY && RELAY.url && RELAY.exp * 1000 - Date.now() > 3600e3) return Promise.resolve(RELAY);
    if (!force && RELAY && !RELAY.url && pcGet('relay', 600e3)) return Promise.resolve(null); // pas de relais : on redemande toutes les 10 min
    if (!relayP) relayP = api({ action: 'relay.sign' }).then(function (j) { RELAY = j; pcSet('relay', j); relayP = null; return j.url ? j : null; },
      function () { relayP = null; return RELAY && RELAY.url && RELAY.exp * 1000 > Date.now() ? RELAY : null; });
    return relayP;
  }
  // adresse principale, ou adresse de secours si la principale ne répond pas sur ce réseau (ex. Wi-Fi d'entreprise)
  var relayAlt = false;
  function relayBase() { return relayAlt && RELAY.alt ? RELAY.alt : RELAY.url; }
  function relayUrl(path) { return relayBase() + path + (path.indexOf('?') < 0 ? '?' : '&') + 't=' + encodeURIComponent(RELAY.t); }
  function relayJson(path, second) {
    return relayGet().then(function (R) {
      if (!R) throw new Error('no_relay');
      return new Promise(function (ok, ko) {
        var done = false, t = setTimeout(function () { if (!done) { done = true; ko(new Error('timeout')); } }, 5000);
        fetch(relayUrl(path)).then(function (r) {
          if (r.status === 401 && RELAY) RELAY.exp = 0; // jeton refusé : on en redemandera un
          return r.json().then(function (j) { if (!r.ok || !j.ok) throw new Error('HTTP ' + r.status); return j; });
        }).then(function (j) { if (!done) { done = true; clearTimeout(t); ok(j); } }, function (e) { if (RELAY) RELAY.exp = 0; /* adresse ou jeton périmés : on les redemande au prochain essai */ if (!done) { done = true; clearTimeout(t); ko(e); } });
      });
    }).catch(function (e) {
      // pas de réponse : on bascule sur l'autre adresse et on réessaie une fois
      if (second || !RELAY || !RELAY.alt) throw e;
      relayAlt = !relayAlt; return relayJson(path, true);
    });
  }
  // La vidéo du relais ne se lit pas (Freebox injoignable…) : on bascule sur la source d'origine
  function relayFail(P) {
    if (!REC || REC.play !== P || P.fell) return; P.fell = true;
    if (P.alt) { P.url = P.alt.url; P.urlHd = P.alt.urlHd; P.hdOk = !!P.alt.urlHd; P.relay = false; renderRec(); return; }
    if (!P.imou) return;
    toast('Freebox injoignable : lecture depuis la caméra');
    api({ action: 'im.playback', cam: REC.cam, begin: P.imou.begin, end: P.imou.end, sd: true }).then(function (j) { if (REC && REC.play === P) { P.url = j.url; P.relay = false; renderRec(); } })
      .catch(function () { toast('Lecture impossible pour le moment, réessaie', true); });
  }
  function presAll() { return (pcGet('pres') || {}).v || {}; }
  function presStore(day, clips) {
    var a = presAll(); a[day] = { at: Date.now(), list: clips };
    Object.keys(a).sort().reverse().slice(15).forEach(function (k) { delete a[k]; }); pcSet('pres', a);
  }
  function presMatch(t) { // clip de la Freebox le plus proche d'un événement Netatmo (à 2 min près)
    var best = null, a = presAll();
    Object.keys(a).forEach(function (k) { (a[k].list || []).forEach(function (c) { var d = Math.abs(c.time - t); if (d <= 120 && (!best || d < best.d)) best = { d: d, c: c }; }); });
    return best && best.c;
  }
  // Détections Netatmo de la journée (personne, véhicule…), pour légender les vidéos de la Freebox
  var NTYPE = { human: 'Personne', vehicle: 'Véhicule', animal: 'Animal', movement: 'Mouvement', outdoor: 'Mouvement' };
  function nevAll() { return (pcGet('nev') || {}).v || {}; }
  function loadNev(day) {
    var past = day < ymd(new Date()), c = nevAll()[day];
    if (c) REC.nev = c.list;
    if (c && (past ? c.full : Date.now() - c.at < 120000)) return;
    api({ action: 'nt.dayevents', date: day }).then(function (j) {
      var a = nevAll(); a[day] = { at: Date.now(), list: j.events, full: past };
      Object.keys(a).sort().reverse().slice(15).forEach(function (k) { delete a[k]; }); pcSet('nev', a);
      if (REC && REC.date === day) { REC.nev = j.events; renderRec(); }
    }).catch(function () {});
  }
  function clipTypes(cl) { // ce que Netatmo a détecté pendant la vidéo
    var end = cl.time + Math.max(60, secs(cl.begin, cl.end)), seen = {};
    ((REC && REC.nev) || []).forEach(function (e) { if (e.time >= cl.time - 30 && e.time <= end) (e.types || []).forEach(function (t) { if (NTYPE[t]) seen[NTYPE[t]] = 1; }); });
    var k = Object.keys(seen); if (k.length > 1) k = k.filter(function (x) { return x !== 'Mouvement'; });
    return k.join(' + ');
  }
  function loadPres() {
    var want = REC.date, rc = presAll()[want];
    REC.clips = rc ? rc.list : null; REC.nev = null; loadNev(want);
    // enregistrement continu de la Présence (tranches de 10 min gardées sur la Freebox)
    REC.segs = null;
    relayJson('/api/imou?cam=presence-live&date=' + want).then(function (j) { if (REC && REC.date === want) { REC.segs = j.records; renderRec(); } }).catch(function () {});
    relayJson('/api/presence?date=' + want).then(function (j) {
      presStore(want, j.clips);
      if (REC && REC.date === want) { REC.clips = j.clips; REC.relay = true; renderRec(); }
    }).catch(function () { if (REC) { REC.relay = false; renderRec(); } });
    renderRec();
  }
  // Deux listes : les mouvements (carte SD, liste donnée par Imou) et la journée entière gardée sur la Freebox (tranches de 10 min).
  // Un mouvement se lit depuis la Freebox, au bon moment, quand la tranche qui le contient y est déjà.
  function loadRec() {
    var c = REC && camById(REC.cam); if (!c) return;
    if (c.src !== 'imou') return loadPres();
    var want = REC.date, key = c.id + '|' + want, fk = key + '|fb', C = recCache(), rc = C[key], fc = C[fk], past = want < ymd(new Date());
    if (rc) REC.list = rc.list;
    if (fc) REC.segs = fc.list;
    if (REC.ialKey !== key) { REC.ial = null; REC.ialKey = key; } loadIal(c.id, want);
    REC.error = false;
    var fresh = function (x) { return x && (past ? x.full : Date.now() - x.at < 60000); };
    var save = function (k, list) {
      var all = recCache(); all[k] = { at: Date.now(), list: list, full: past };
      var ks = Object.keys(all).sort(function (x, y) { return all[y].at - all[x].at; }); ks.slice(80).forEach(function (q) { delete all[q]; });
      pcSet('rec', all);
    };
    var mine = function () { return REC && REC.date === want && REC.cam === c.id; };
    if (!fresh(rc)) {
      REC.loading = !rc;
      api({ action: 'im.records', cam: c.id, date: want }).then(function (j) { save(key, j.records); if (mine()) { REC.list = j.records; REC.loading = false; renderRec(); } })
        .catch(function () { if (REC) { REC.loading = false; if (!REC.list) REC.error = true; renderRec(); } });
    } else REC.loading = false;
    // liste de la Freebox : toujours remise à jour en arrière-plan (repères de transcription), même pour un jour passé
    if (!fc || Date.now() - fc.at > 20000) relayJson('/api/imou?cam=' + encodeURIComponent(c.id) + '&date=' + want)
      .then(function (j) { save(fk, j.records); if (mine()) { REC.segs = j.records; renderRec(); } })
      .catch(function () { if (mine() && !REC.segs) { REC.segs = null; renderRec(); } });
    renderRec();
  }
  // Alertes Imou de la journée (personne, véhicule…) pour légender mouvements et tranches
  function ialAll() { return (pcGet('ial') || {}).v || {}; }
  function loadIal(cam, day) {
    var key = cam + '|' + day, past = day < ymd(new Date()), c = ialAll()[key];
    if (c) REC.ial = c.list;
    if (c && (past ? c.full : Date.now() - c.at < 120000)) return;
    api({ action: 'im.alarms', cam: cam, date: day }).then(function (j) {
      var a = ialAll(); a[key] = { at: Date.now(), list: j.alarms, full: past };
      Object.keys(a).sort(function (x, y) { return a[y].at - a[x].at; }).slice(40).forEach(function (k) { delete a[k]; }); pcSet('ial', a);
      if (REC && REC.cam === cam && REC.date === day) { REC.ial = j.alarms; renderRec(); }
    }).catch(function () {});
  }
  function ikind(k) { k = String(k || '').toLowerCase(); return /human|person/.test(k) ? 'Personne' : /car|vehicle|motor/.test(k) ? 'Véhicule' : /animal|pet/.test(k) ? 'Animal' : /motion|video/.test(k) ? 'Mouvement' : ''; }
  function recTypes(r) { // ce que la caméra Imou a détecté pendant cet enregistrement
    var b = new Date(r.begin.replace(' ', 'T')).getTime() / 1000, e = new Date(r.end.replace(' ', 'T')).getTime() / 1000, seen = {};
    ((REC && REC.ial) || []).forEach(function (a) { if (a.time >= b - 5 && a.time <= e + 5) { var k = ikind(a.kind); if (k) seen[k] = 1; } });
    var k = Object.keys(seen); if (k.length > 1) k = k.filter(function (x) { return x !== 'Mouvement'; });
    return k.join(' + ');
  }
  function segAt(t) { // tranche de la Freebox qui contient l'instant t (« AAAA-MM-JJ hh:mm:ss »)
    return ((REC && REC.segs) || []).filter(function (g) { return g.url && g.begin <= t && t < g.end; })[0] || null;
  }
  function secs(a, b) { return Math.max(0, Math.round((new Date(b.replace(' ', 'T')) - new Date(a.replace(' ', 'T'))) / 1000)); }
  // ---------- Transcription de ce qui se dit dans la vidéo (faite sur la Freebox, à la demande) ----------
  var TR = {}, trT = null;
  // ---------- Enregistrer une vidéo dans l'iPhone (Photos) ----------
  // 1er appui : la vidéo est préparée (le moment d'un mouvement est découpé sur la Freebox) puis téléchargée ;
  // 2e appui : la feuille de partage de l'iPhone s'ouvre, avec « Enregistrer la vidéo ».
  var SV = null; // { key, st: 'prep' | 'ready' | 'err', pct, file }
  // ce qui sera enregistré pour la vidéo en cours : la vidéo de la Freebox (ou le mouvement découpé), la HD d'Imou copiée par la Freebox,
  // ou, pour un mouvement lu depuis la carte SD, la vidéo de la Freebox dès qu'elle est prête
  // la carte SD de la caméra a-t-elle un enregistrement à ce moment-là ? (liste « Mouvements » = enregistrements de la carte)
  // liste pas encore lue : on laisse essayer
  function hdAvail(P) {
    if (!P || !P.imou) return false;
    var L = REC && REC.list; if (!L) return true;
    return L.some(function (r) { return r.begin < P.imou.end && r.end > P.imou.begin; });
  }
  function recAutoKey(P) {
    if (!P) return null;
    if (P.relay) return recSaveKey();
    if (P.hd && /^https:/.test(P.url || '')) return 'hd|/api/hdclip?u=' + encodeURIComponent(P.url);
    if (P.imou) return 'sd|' + P.imou.begin + '|' + P.imou.end;
    return null;
  }
  function recSaveKey() { var P = REC && REC.play; return P ? 'rec|' + (P.trq ? '/api/clip?' + P.trq : P.vpath) : ''; }
  function saveBtnHTML(key) {
    var on = SV && SV.key === key, st = on ? SV.st : '';
    var lab = st === 'prep' ? (SV.pct == null && SV.eta ? 'Copie HD… ' + (SV.eta > Date.now() ? 'encore ' + Math.ceil((SV.eta - Date.now()) / 1000) + ' s' : 'presque fini') : 'Préparation… ' + (SV.pct != null ? SV.pct + ' %' : '')) : st === 'ready' ? 'Enregistrer' : st === 'err' ? 'Réessayer' : 'Enregistrer';
    return '<button class="hdbtn svbtn' + (st === 'ready' ? ' on' : '') + '" data-save="' + esc(key) + '">' + icon('down') + '<span>' + lab + '</span></button>';
  }
  function saveRefresh() { var b = document.querySelector('[data-save]'); if (b && SV && b.dataset.save === SV.key) b.outerHTML = saveBtnHTML(SV.key); }
  function saveName() {
    var P = REC && REC.play, d = new Date(), base;
    if (SV && SV.key.indexOf('sum|') === 0) base = 'Résumé ' + (SUM && SUM.date || ymd(d));
    else { var c = P && camById(REC.cam); base = (c ? c.name + ' ' : '') + (P && P.label ? P.label.replace(/[·→]/g, ' ').replace(/[^0-9A-Za-zÀ-ÿ ]+/g, ' ') : ''); }
    return 'Maison ' + base.replace(/\s+/g, ' ').trim() + '.mp4';
  }
  function saveStart(key, auto) {
    // vidéo lue depuis la carte SD (tranche de la Freebox pas encore terminée) : on regarde si elle l'est maintenant
    if (key.indexOf('sd|') === 0) {
      var pp = key.split('|'), r0 = { begin: pp[1], end: pp[2] }, cam = REC && REC.cam, day = pp[1].slice(0, 10);
      SV = { key: key, st: 'prep', pct: null }; saveRefresh();
      return relayJson('/api/imou?cam=' + encodeURIComponent(cam) + '&date=' + day).then(function (j) {
        if (REC && REC.cam === cam) REC.segs = j.records;
        var g = segAt(r0.begin);
        if (!g || (g.end < r0.end && !segAt(g.end))) {
          SV = auto ? { key: key, st: 'wait', auto: key } : null; saveRefresh();
          var e = new Date(r0.end.replace(' ', 'T')), m = Math.ceil((Math.ceil((e.getMinutes() + 0.01) / 10) * 10 - e.getMinutes()) + 1);
          if (auto) return;
          return toast('La Freebox termine ce passage : réessaie dans ' + Math.max(1, m) + ' min', true);
        }
        var mt = trMotion(r0, g), nk = 'rec|/api/clip?' + mt.q;
        // le lecteur passe sur la vidéo de la Freebox (même moment), puis préparation
        var off0 = Math.max(0, secs(g.begin, r0.begin) - 3); REC.play.url = relayUrl(g.url) + (off0 ? '#t=' + off0 : ''); REC.play.relay = true; REC.play.hd = false; REC.play.vpath = g.url; REC.play.trq = mt.q; REC.play.trbase = mt.a; REC.play.trlab = mt.lab;
        SV = null; renderRec(); return saveStart(nk, auto);
      }).catch(function () { SV = null; saveRefresh(); if (!auto) toast('La Freebox ne répond pas', true); });
    }
    if (SV && SV.key === key && SV.st === 'ready') return auto ? null : saveShare();
    if (SV && SV.key === key && SV.st === 'prep') return auto ? null : toast('Encore quelques secondes…');
    var path = key.slice(key.indexOf('|') + 1); SV = { key: key, st: 'prep', pct: null }; saveRefresh();
    // HD : la caméra renvoie sa carte SD en temps réel, la copie dure donc à peu près la durée de la vidéo ; on affiche le temps restant
    var P0 = REC && REC.play;
    if (key.indexOf('hd|') === 0 && P0 && P0.imou) {
      SV.eta = Date.now() + (secs(P0.imou.begin, P0.imou.end) + 12) * 1000;
      var tick = setInterval(function () { if (!SV || SV.key !== key || SV.st !== 'prep' || SV.pct != null) return clearInterval(tick); saveRefresh(); }, 1000);
    }
    relayGet().then(function (R) {
      if (!R) throw new Error('relay');
      var x = new XMLHttpRequest(); x.open('GET', relayUrl(path.split('#')[0])); x.responseType = 'blob';
      x.onprogress = function (e) { if (SV && SV.key === key && e.lengthComputable) { SV.pct = Math.round(e.loaded / e.total * 100); saveRefresh(); } };
      x.onload = function () {
        if (!SV || SV.key !== key) return;
        if (x.status !== 200 && x.status !== 206) { SV.st = 'err'; saveRefresh(); return toast('La Freebox n’a pas pu préparer la vidéo', true); }
        SV.file = new File([x.response], saveName(), { type: 'video/mp4' }); SV.st = 'ready'; saveRefresh();
        if (!auto) toast('Vidéo prête : touche le bouton vert, puis « Enregistrer la vidéo »');
      };
      x.onerror = function () { if (SV && SV.key === key) { SV.st = 'err'; saveRefresh(); toast('La Freebox ne répond pas', true); } };
      x.send();
    }).catch(function () { if (SV && SV.key === key) { SV.st = 'err'; saveRefresh(); toast('La Freebox ne répond pas', true); } });
  }
  function saveShare() {
    var f = SV && SV.file; if (!f) return;
    if (navigator.canShare && navigator.canShare({ files: [f] })) {
      // dans le menu de l'iPhone, il faut choisir « Enregistrer la vidéo » (et non « Enregistrer dans Fichiers »)
      navigator.share({ files: [f] }).then(function () { SV = null; saveRefresh(); toast('C’est fait : regarde dans Photos › Récents'); })
        .catch(function (e) { if (e && e.name === 'AbortError') return toast('Annulé : choisis « Enregistrer la vidéo » dans le menu'); saveOpen(f, e && e.name); });
      return;
    }
    return saveOpen(f, 'noshare');
  }
  // si le menu de partage n'est pas disponible : la vidéo s'ouvre en plein écran avec le bouton de partage de l'iPhone
  function saveOpen(f, why) {
    var u = URL.createObjectURL(f), d = document.createElement('div'); d.className = 'svov';
    d.innerHTML = '<div class="svov-in"><video src="' + u + '" controls playsinline></video><p>Touche <b>Partager</b> (carré avec une flèche) dans la vidéo, puis <b>Enregistrer la vidéo</b>.</p>' +
      '<a class="act" href="' + u + '" download="' + esc(f.name) + '">Télécharger</a><button class="act" data-svclose>Fermer</button><small>(' + esc(String(why || '')) + ')</small></div>';
    document.body.appendChild(d);
    d.addEventListener('click', function (e) { if (e.target.closest('[data-svclose]')) { d.remove(); URL.revokeObjectURL(u); } });
  }

  function trHTML() {
    var P = REC && REC.play; if (!P || !P.vpath || !RELAY || !RELAY.url) return '';
    // la transcription demandée reste affichée même si la vidéo passe à la tranche suivante
    var mine = trKey(P), full = 'v=' + encodeURIComponent(P.vpath), vp = REC.trv && TR[REC.trv] && TR[REC.trv].state !== 'none' ? REC.trv : mine;
    if (!TRL[mine]) TRL[mine] = { lab: trLab(P), base: P.trbase || 0 };
    // mouvement pas transcrit seul, mais sa tranche entière l'est (ou est en cours) : on montre celle-ci
    if (vp === mine && mine !== full) {
      if (!TRL[full]) TRL[full] = { lab: trLab({ vpath: P.vpath }), base: 0 };
      if (TR[full] === undefined) { TR[full] = { state: 'none' }; trGet(full, false); }
      if (TR[mine] === undefined) { TR[mine] = { state: 'none' }; trGet(mine, false); }
      var tm = TR[mine], tf = TR[full];
      if ((!tm || tm.state === 'none') && (tf.state === 'ready' || tf.state === 'building')) vp = full;
    }
    var t = TR[vp];
    if (!t) { trGet(vp, false); return ''; }
    var other = vp !== mine && vp !== full, lab = (TRL[vp] || {}).lab;
    var h = '<div class="trbox"><div class="tr-hd"><b>Ce qui se dit' + (lab ? ' · ' + esc(lab) : '') + '</b>' + (other ? '<button class="lnk" data-trclose>Fermer</button>' : '');
    if (t.state === 'none' || t.state === 'error') h += '<button class="act" data-trgo>' + (t.state === 'error' ? 'Réessayer' : 'Transcrire') + '</button></div>' + (t.error ? '<p class="muted">' + esc(t.error) + '</p>' : '<p class="muted">La Freebox écoute le son ' + (P.trq ? 'de ce mouvement' : 'de ces 10 minutes') + ' et écrit ce qui se dit (' + (P.trq ? 'quelques minutes' : 'environ 45 min') + ', rien ne sort de la maison). Inutile de rester sur la vidéo.</p>');
    else if (t.state === 'building') h += '</div><p class="muted">' + (t.step === 'transcription' && t.total ? 'Écoute en cours : passage ' + t.done + ' / ' + t.total + ' (environ ' + Math.max(1, Math.round((t.total - t.done + 1) * 1.5)) + ' min)…' : 'Préparation du son…') + '</p>' + trLines(t.lines, vp === mine ? (P.trbase || 0) : vp === full ? 0 : null);
    else if (!t.lines.length) h += '</div><p class="muted">Personne ne parle de façon audible dans cette vidéo.</p>';
    else h += '</div>' + trLines(t.lines, vp === mine ? (P.trbase || 0) : vp === full ? 0 : null);
    return h + '</div>';
  }
  function trLines(lines, seek) {
    if (!lines || !lines.length) return '';
    return '<div class="trl">' + lines.map(function (l) {
      var m = Math.floor(l.t / 60), sec = Math.floor(l.t % 60);
      return '<button class="trline"' + (seek != null ? ' data-trseek="' + (seek + l.t) + '"' : '') + '><span class="mono">' + m + ':' + ('0' + sec).slice(-2) + '</span>' + esc(l.text) + '</button>';
    }).join('') + '</div>';
  }
  function trGet(vp, go) {
    relayJson('/api/tr?' + vp + (go ? '&go=1' : '')).then(function (j) {
      TR[vp] = j; TRF[vp] = 0; if (REC && REC.play && (trKey(REC.play) === vp || REC.trv === vp || 'v=' + encodeURIComponent(REC.play.vpath || '') === vp)) { var bx = sheet.querySelector('.trbox'); if (bx) bx.outerHTML = trHTML(); else renderRec(); }
      clearTimeout(trT); if (j.state === 'building') trT = setTimeout(function () { if (REC && REC.play && (trKey(REC.play) === vp || REC.trv === vp || 'v=' + encodeURIComponent(REC.play.vpath || '') === vp)) trGet(vp, false); }, 5000);
    }).catch(function () {
      // Freebox très occupée pendant une transcription : on patiente et on redemande, sans perdre ce qui est déjà affiché
      TRF[vp] = (TRF[vp] || 0) + 1;
      var keep = REC && REC.play && (trKey(REC.play) === vp || REC.trv === vp || 'v=' + encodeURIComponent(REC.play.vpath || '') === vp);
      // seulement si une transcription a vraiment été demandée (sinon on n'invente pas « en cours »)
      if (TRF[vp] < 10 && keep && (go || (TR[vp] && TR[vp].state === 'building'))) {
        if (!TR[vp] || TR[vp].state !== 'building') { TR[vp] = { state: 'building', step: 'démarrage', done: 0, total: 0 }; var bx = sheet.querySelector('.trbox'); if (bx) bx.outerHTML = trHTML(); }
        clearTimeout(trT); trT = setTimeout(function () { if (REC && REC.play && (trKey(REC.play) === vp || REC.trv === vp || 'v=' + encodeURIComponent(REC.play.vpath || '') === vp)) trGet(vp, go); }, 15000);
      } else if (go || (TR[vp] && TR[vp].state === 'building')) TR[vp] = { state: 'error', error: 'La Freebox ne répond pas pour le moment.' };
      else if (keep && TRF[vp] < 6) { clearTimeout(trT); trT = setTimeout(function () { if (REC && REC.play) trGet(vp, false); }, 15000); }
    });
  }
  var TRF = {}, TRL = {};
  // clé d'une transcription : la tranche de 10 min entière, ou seulement le moment d'un mouvement (plus rapide)
  function trKey(P) { return P.trq || 'v=' + encodeURIComponent(P.vpath); }
  function trLab(P) {
    if (P.trlab) return P.trlab;
    var hm = /([0-9]{2})([0-9]{2})[0-9]{2}\.mp4$/.exec(P.vpath || ''); return hm ? hm[1] + 'h' + hm[2] + ' (10 min)' : '';
  }
  // moment d'un mouvement dans sa tranche (avec 3 s de marge avant et après), éventuellement à cheval sur la tranche suivante
  function trMotion(r, g) {
    if (r === g) return { q: null, a: 0, lab: null };
    var a = Math.max(0, secs(g.begin, r.begin) - 3), d = Math.max(10, secs(r.begin, r.end) + 6), len = secs(g.begin, g.end), q = 'v=' + encodeURIComponent(g.url);
    if (a + d > len + 1) { var g2 = segAt(g.end); if (g2 && g2.url) q += '&v2=' + encodeURIComponent(g2.url); else d = Math.max(5, len - a); }
    return { q: q + '&a=' + a + '&d=' + d, a: a, d: d, lab: r.begin.slice(11, 16) + ' → ' + r.end.slice(11, 16) };
  }
  // repère dans la liste : vidéo transcrite, ou transcription en cours (la tranche de 10 min qui contient ce moment)
  function trTag(r) {
    var g = r.url ? r : segAt(r.begin); if (!g || !g.url) return '';
    var mt = trMotion(r, g), t = TR[mt.q || 'v=' + encodeURIComponent(g.url)], st = t && t.state !== 'none' && t.state !== 'error' ? t.state : null;
    if (!st && !mt.q) st = g.tr;
    if (!st && mt.q) (g.trs || []).forEach(function (x) { if (Math.abs(x.a - mt.a) <= 2) st = x.st; });
    // sinon, la tranche entière de 10 min qui contient ce mouvement
    if (!st && mt.q) { var tf = TR['v=' + encodeURIComponent(g.url)]; st = tf && (tf.state === 'ready' || tf.state === 'building') ? tf.state : g.tr; }
    return st === 'ready' ? ' <span class="trtag ok">Transcrite</span>' : st === 'building' ? ' <span class="trtag">Transcription…</span>' : '';
  }
  var RT = { videomotion: 'Mouvement', alarm: 'Alarme', human: 'Personne', manual: 'Manuel', regular: 'Continu', all: 'Enregistrement' };
  function dur(a, b) {
    var s = Math.max(0, (new Date(b.replace(' ', 'T')) - new Date(a.replace(' ', 'T'))) / 1000);
    return s < 60 ? Math.round(s) + ' s' : Math.floor(s / 60) + ' min ' + String(Math.round(s % 60)).padStart(2, '0');
  }
  function renderRec() {
    if (!REC) return;
    var c = camById(REC.cam);
    var h = '<div class="sh-hd"><button class="back2" data-recback>' + icon('down') + 'Caméras</button><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<h2 class="rec-title">' + esc(c ? c.name : 'Caméra') + ' · enregistrements</h2>';
    h += REC.play ? '<div class="camcard player' + (PFS ? ' fs' : '') + '"><video id="recv" src="' + esc(REC.play.url) + '" autoplay playsinline controls></video>' +
      '<div class="rates">' + [1, 2, 4, 8, 16].map(function (x) { return '<button class="' + (REC.rate === x ? 'on' : '') + '" data-rate="' + x + '">×' + x + '</button>'; }).join('') + fsBtn() + '</div>' +
      '<div class="cammeta"><b>' + esc(REC.play.label) + ' <span class="src-tag' + (REC.play.relay ? ' fb' : '') + '">' + (REC.play.relay ? 'Freebox' : c && c.src === 'imou' ? 'Carte SD' : 'Caméra') + '</span></b>' + '<span class="cm-r">' + (RELAY && RELAY.url && recAutoKey(REC.play) ? saveBtnHTML(recAutoKey(REC.play)) : '') + (REC.play.hdOk ? (REC.play.hd || hdAvail(REC.play) ? '<button class="hdbtn' + (REC.play.hd ? ' on' : '') + '" data-rechd>' + (REC.play.hd ? 'HD' : 'Passer en HD') + '</button>' : '<span class="hdbtn off">HD indisponible</span>') : '') + '</span></div></div>'
      : '<div class="camcard player empty"><span>' + icon('play') + 'Choisis un enregistrement ci-dessous</span></div>';
    h += trHTML();
    if (c && c.src === 'imou') {
      h += weekStrip(REC.date, 'data-recday');
      if (REC.loading && !REC.list) h += '<p class="muted">Lecture de la carte SD…</p>';
      else if (REC.error) h += '<p class="muted">La caméra ne répond pas. Réessaie dans un instant.</p>';
      var L = REC.all ? REC.segs : REC.list;
      if (REC.segs && REC.segs.length) h += '<div class="days seg2"><button class="' + (REC.all ? '' : 'on') + '" data-recall="0">Mouvements</button><button class="' + (REC.all ? 'on' : '') + '" data-recall="1">Toute la journée</button></div>';
      if (REC.all && !L) h += '<p class="muted">Lecture de la Freebox…</p>';
      else if (L && !L.length) h += '<p class="muted">' + (REC.all ? 'Rien d’enregistré sur la Freebox ce jour-là.' : 'Aucun mouvement ce jour-là.') + '</p>';
      else if (L) h += '<div class="evlist">' + L.map(function (r, i) {
        var playing = REC.play && REC.play.key === r.begin;
        return '<button class="ev rec' + (playing ? ' on' : '') + '" data-recplay="' + i + '"><span class="evic">' + icon('play') + '</span>' +
          '<span><b>' + esc(r.begin.slice(11, 16)) + ' → ' + esc(r.end.slice(11, 16)) + '</b><small>' + esc(recTypes(r) || RT[String(r.type || '').toLowerCase()] || 'Enregistrement') + ' · ' + dur(r.begin, r.end) + trTag(r) + '</small></span>' +
          '<span class="evt">' + (r.size ? fmt(r.size / 1048576, 1) + ' Mo' : '') + '</span></button>';
      }).join('') + '</div>';
      h += REC.segs && REC.segs.length ? '<p class="note-q">Les vidéos se lisent depuis la Freebox (qualité réduite, la caméra filme en continu). Les 10 dernières minutes et « Passer en HD » passent par la carte SD de la caméra.</p>'
        : '<p class="note-q">Enregistrements de la carte SD de la caméra. La lecture consomme le forfait vidéo Imou (2 Go gratuits).</p>';
    } else if (c) {
      if (REC.clips || (RELAY && RELAY.url)) {
        h += '<h3>Vidéos gardées sur la Freebox</h3>' + weekStrip(REC.date, 'data-recday');
        if (REC.segs && REC.segs.length) h += '<div class="days seg2"><button class="' + (REC.all ? '' : 'on') + '" data-recall="0">Passages</button><button class="' + (REC.all ? 'on' : '') + '" data-recall="1">Toute la journée</button></div>';
      }
      if (REC.all && REC.segs && REC.segs.length) {
        h += '<div class="evlist">' + REC.segs.map(function (r, i) {
          var playing = REC.play && REC.play.key === r.begin;
          return '<button class="ev rec' + (playing ? ' on' : '') + '" data-recplay="' + i + '"><span class="evic">' + icon('play') + '</span>' +
            '<span><b>' + esc(r.begin.slice(11, 16)) + ' → ' + esc(r.end.slice(11, 16)) + '</b><small>Enregistrement continu · ' + dur(r.begin, r.end) + trTag(r) + '</small></span>' +
            '<span class="evt">' + (r.size ? fmt(r.size / 1048576, 1) + ' Mo' : '') + '</span></button>';
        }).join('') + '</div>';
      } else if (REC.clips || (RELAY && RELAY.url)) {
        if (!REC.clips) h += '<p class="muted">' + (REC.relay === false ? 'La Freebox ne répond pas pour le moment.' : 'Lecture de la Freebox…') + '</p>';
        else if (!REC.clips.length) h += '<p class="muted">Aucune vidéo ce jour-là.</p>';
        else h += '<div class="evlist">' + REC.clips.map(function (cl, i) {
          var on = REC.play && REC.play.key === cl.url;
          return '<button class="ev rec' + (on ? ' on' : '') + '" data-presplay="' + i + '"><span class="evic">' + icon('play') + '</span>' +
            '<span><b>' + esc(cl.begin.slice(11, 16)) + (clipTypes(cl) ? ' · ' + esc(clipTypes(cl)) : '') + '</b><small>' + dur(cl.begin, cl.end) + '</small></span>' +
            '<span class="evt">' + fmt(cl.size / 1048576, 1) + ' Mo</span></button>';
        }).join('') + '</div>';
        h += '<h3>Derniers événements</h3>';
      }
      var evs = ((CAMS && CAMS.events) || []).filter(function (e) { return e.camera === c.id && e.video; });
      h += evs.length ? '<div class="evlist">' + evs.map(function (e) {
        var day = new Date(e.time * 1000), today = new Date().toDateString() === day.toDateString();
        var playing = REC.play && REC.play.key === e.id;
        return '<button class="ev rec' + (playing ? ' on' : '') + '" data-evplay="' + esc(e.id) + '">' + (e.snapshot ? '<img alt="" loading="lazy" src="' + esc(e.snapshot) + '">' : '<span class="evic">' + icon('cam') + '</span>') +
          '<span><b>' + esc(EV[e.type] || 'Événement') + '</b><small>' + (today ? "Aujourd'hui" : day.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' })) + '</small></span>' +
          '<span class="evt">' + hhmm(e.time) + '</span></button>';
      }).join('') + '</div>' : '<p class="muted">Aucun clip disponible pour le moment.</p>';
      h += '<p class="note-q">Clips des derniers événements, lus depuis la carte SD de la caméra.</p>';
    }
    var keep = sheet.scrollTop;
    sheet.innerHTML = '<div class="sh-in">' + h + '</div>';
    sheet.scrollTop = keep;
    var rv = document.getElementById('recv'), P = REC.play;
    // vidéo lancée : préparée tout de suite pour l'enregistrer d'un seul appui
    if (P && RELAY && RELAY.url) { var ak = recAutoKey(P); if (ak && (!SV || SV.key !== ak) && !(SV && SV.auto === ak)) setTimeout(function () { if (REC && REC.play === P) saveStart(ak, true); }, 600); }
    if (rv && P && P.relay) rv.addEventListener('error', function () { relayFail(P); });
    if (rv && P && P.relay && P.seek) rv.addEventListener('loadedmetadata', function () { try { if (rv.currentTime < P.seek - 2) rv.currentTime = P.seek; } catch (er) {} }, { once: true });
    // flux Imou en qualité réduite enregistré par la Freebox : image 16:9 livrée écrasée en 640×480, on lui rend sa largeur
    if (rv && P && P.relay && c && c.src === 'imou') rv.classList.add('unsqueeze');
    if (rv) { // vitesse choisie (avance rapide), gardée d'une vidéo à l'autre
      var sp = function () { try { rv.defaultPlaybackRate = REC.rate || 1; rv.playbackRate = REC.rate || 1; } catch (er) {} };
      sp(); rv.addEventListener('loadedmetadata', sp); rv.addEventListener('playing', sp, { once: true });
    }
    // tranche de la Freebox terminée : on enchaîne toute seule sur la suivante
    if (rv && P && P.relay && P.seg && REC.segs) rv.addEventListener('ended', function () {
      var nx = REC.segs.filter(function (g) { return g.begin > P.seg; }).sort(function (x, y) { return x.begin < y.begin ? -1 : 1; })[0];
      if (!nx || !REC || REC.play !== P) return;
      REC.play = { url: relayUrl(nx.url), relay: true, seg: nx.begin, label: nx.begin.slice(11, 16) + ' → ' + nx.end.slice(11, 16) + ' · suite', key: nx.begin, hd: false, hdOk: true, imou: { begin: nx.begin, end: nx.end } };
      renderRec(); var v3 = document.getElementById('recv'); if (v3) { var pr = v3.play(); if (pr && pr.catch) pr.catch(function () {}); }
    });
  }
  // Plein écran maison : le plein écran de l'iPhone ne permet que ×0,5 à ×2 ; celui-ci garde les boutons ×1 à ×8
  var PFS = false;
  function fsBtn() { return '<button class="fsb" data-pfs aria-label="' + (PFS ? 'Quitter le plein écran' : 'Plein écran') + '">' + icon(PFS ? 'x' : 'expand') + '</button>'; }
  function setPfs(on) {
    PFS = on; var card = sheet.querySelector('.camcard.player'); if (!card) return;
    card.classList.toggle('fs', on); var b = card.querySelector('[data-pfs]'); if (b) b.outerHTML = fsBtn();
    document.body.classList.toggle('pfs', on);
  }
  // ---------- Résumé de la journée : passages de personnes, toutes caméras, accélérés (fabriqué par le relais de la Freebox) ----------
  var SUM = null; // { date, st, loading, timer }
  function openSummary() { SUM = { date: ymd(new Date()), st: null }; relayGet(); sheet.scrollTop = 0; openSheet('summary'); loadSummary(false); }
  function loadSummary(build) {
    if (!SUM) return; var want = SUM.date;
    var c = (pcGet('sum2') || {}).v || {}; if (!SUM.st && c[want]) SUM.st = c[want];
    clearTimeout(SUM.timer);
    relayJson('/api/summary' + (build ? '/build' : '') + '?date=' + want).then(function (j) {
      if (!SUM || SUM.date !== want) return;
      SUM.st = j; SUM.err = false; SUM.tries = 0;
      if (j.state === 'ready' && j.parts && j.parts.length) { var a = (pcGet('sum2') || {}).v || {}; a[want] = j; Object.keys(a).sort().reverse().slice(10).forEach(function (k) { delete a[k]; }); pcSet('sum2', a); } // seuls les vrais films sont gardés sur l'iPhone
      if (j.state === 'building') {
        SUM.timer = setTimeout(function () { if (sheet.dataset.view === 'summary' && !sheet.hidden) loadSummary(false); }, 3000);
        // le film précédent est en cours de lecture : on ne met à jour que la barre d'avancement
        var pv = document.getElementById('sumv'), pg = document.querySelector('#sheet .sumprog');
        if (pv && pg && j.url && pv.getAttribute('src') === relayUrl(j.url)) { pg.outerHTML = sumProgHTML(j); return; }
      }
      // pas encore de résumé pour un jour passé : on le prépare tout de suite
      else if (j.state === 'none' && !build && want < ymd(new Date())) return loadSummary(true);
      renderSummary();
    }).catch(function () {
      if (!SUM || SUM.date !== want) return;
      SUM.err = true; SUM.tries = (SUM.tries || 0) + 1; renderSummary();
      if (SUM.tries < 4) SUM.timer = setTimeout(function () { if (sheet.dataset.view === 'summary' && !sheet.hidden) loadSummary(false); }, 4000); // la Freebox redémarrait peut-être : nouvel essai
    });
    renderSummary();
  }
  // avancement du montage : étape, barre, nouveaux passages montés, temps restant estimé (d'après le début de l'étape)
  function sumProgHTML(st) {
    var p = st.progress || {}, pct = p.step === 'assemblage' ? 97 : p.total ? Math.round(5 + 90 * p.done / p.total) : 3;
    var s0 = p.s0 || p.t0, el = s0 ? (Date.now() - s0) / 1000 : 0, rest = p.total && p.done ? Math.max(5, Math.round(el / p.done * (p.total - p.done))) : null;
    var nv = function (n) { return n + ' nouveau' + (n > 1 ? 'x' : '') + ' passage' + (n > 1 ? 's' : ''); };
    var lab = p.step === 'vérification' ? 'Vérification des personnes : ' + Math.min(p.done, p.total) + ' / ' + p.total : p.step === 'montage' ? 'Montage : ' + p.done + ' / ' + nv(p.total) : p.step === 'assemblage' ? 'Assemblage du film…' : 'Recherche des passages de la journée…';
    return '<div class="sumprog"><div class="sp-t"><b>' + esc(lab) + '</b><span>' + (rest ? 'encore ≈ ' + (rest < 60 ? rest + ' s' : Math.round(rest / 60) + ' min') : '') + '</span></div><div class="sp-bar"><i style="width:' + pct + '%"></i></div></div>' +
      (st.url ? '<p class="note-q">Le film ci-dessus est le montage précédent : il sera remplacé à la fin.</p>' : '');
  }
  // Choix du jour : les 7 derniers jours sur une seule ligne, du plus ancien à aujourd'hui (jour de la semaine + numéro)
  function weekStrip(sel, attr, only7) {
    // 1re case : un jour plus ancien (vidéos gardées 7 jours sur la Freebox, plus anciennes sur la carte SD des caméras), avec le calendrier de l'iPhone ; puis les 7 derniers jours
    var mn = new Date(); mn.setDate(mn.getDate() - 29); var mx = new Date(); mx.setDate(mx.getDate() - 7);
    var old = !!sel && sel <= ymd(mx), sd = old ? new Date(sel + 'T12:00:00') : null;
    var h = only7 ? '<div class="wkdays w7">' : '<div class="wkdays"><label class="pick' + (old ? ' on' : '') + '"><small>' + (old ? esc(sd.toLocaleDateString('fr-FR', { month: 'short' }).replace('.', '')) : 'avant') + '</small><b>' + (old ? sd.getDate() : icon('cal')) + '</b>' +
      '<input type="date" data-pickfor="' + attr + '" min="' + ymd(mn) + '" max="' + ymd(mx) + '" value="' + (old ? sel : ymd(mx)) + '" aria-label="Choisir un jour plus ancien"></label>';
    if (only7) h = h.split('<label class="pick')[0];
    for (var i = 6; i >= 0; i--) {
      var d = new Date(); d.setDate(d.getDate() - i);
      var wd = i === 0 ? 'auj.' : i === 1 ? 'hier' : d.toLocaleDateString('fr-FR', { weekday: 'short' }).replace('.', '');
      h += '<button class="' + (ymd(d) === sel ? 'on' : '') + (i === 0 ? ' today' : '') + '" ' + attr + '="' + ymd(d) + '"><small>' + esc(wd) + '</small><b>' + d.getDate() + '</b></button>';
    }
    return h + '</div>';
  }
  function renderSummary() {
    if (!SUM) return;
    var st = SUM.st, h = '<div class="sh-hd"><button class="back2" data-recback>' + icon('down') + 'Caméras</button><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<h2 class="rec-title">Résumé de la journée</h2>';
    var days = weekStrip(SUM.date, 'data-sumday');
    var ready = st && (st.state === 'ready' || st.state === 'building') && st.url && RELAY && RELAY.url; // pendant un nouveau montage, le film précédent reste visible
    h += ready ? '<div class="camcard player' + (PFS ? ' fs' : '') + '"><video id="sumv" src="' + esc(relayUrl(st.url)) + '" playsinline controls></video>' +
      '<div class="rates">' + [1, 2, 4, 8, 16].map(function (x) { return '<button class="' + ((SUM.rate || 4) === x ? 'on' : '') + '" data-sumrate="' + x + '">×' + x + '</button>'; }).join('') + fsBtn() + '</div>' +
      '<div class="cammeta"><b>' + st.parts.length + ' passage' + (st.parts.length > 1 ? 's' : '') + ' · ' + Math.floor(st.duration / 60) + ' min ' + String(st.duration % 60).padStart(2, '0') + ' en temps réel</b><span class="cm-r">' + saveBtnHTML('sum|' + st.url) + '<span class="src-tag fb">Freebox</span></span></div></div>'
      : '<div class="camcard player empty"><span>' + icon('play') + (st && st.state === 'building' ? 'Montage en cours… (voir ci-dessous)' : 'Pas encore de résumé') + '</span></div>';
    h += days;
    // heure du dernier montage (refait tout seul chaque heure pour aujourd'hui)
    if (st && st.builtAt && st.state !== 'building') {
      var bt = new Date(st.builtAt), isToday = SUM.date === ymd(new Date());
      h += '<p class="sum-at">Montage du ' + esc(bt.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric' })) + ' à ' + esc(bt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })) +
        (isToday ? ' · mis à jour tout seul toutes les 30 min' : '') + '</p>';
    }
    if (SUM.err) h += '<p class="muted">La Freebox ne répond pas pour le moment' + (SUM.tries < 4 ? ', nouvel essai…' : '.') + '</p>';
    else if (!st) h += '<p class="muted">Lecture de la Freebox…</p>';
    else if (st.state === 'building') h += sumProgHTML(st);
    else if (st.state === 'error') h += '<p class="muted">Le montage n’a pas abouti (' + esc(st.error || '?') + ').</p>';
    else if (st.state === 'ready' && !st.parts.length && !SUM.err) h += '<p class="muted">Personne n’a été détecté ce jour-là.</p>';
    if (st && st.state !== 'building' && SUM.date === ymd(new Date())) h += '<button class="act wide" data-sumbuild>' + (st.state === 'ready' ? 'Mettre à jour avec les derniers passages' : 'Préparer le résumé d’aujourd’hui') + '</button>';
    if (ready && st.parts.length) h += '<h3>Passages</h3><div class="evlist">' + st.parts.map(function (p) {
      var col = { presence: '#F97316', piscine: '#0EA5E9', jardin: '#22C55E', garage: '#EAB308' }[p.cam === 'presence' ? 'presence' : String(p.name).toLowerCase()] || '#8B5CF6';
      return '<button class="ev rec" data-sumat="' + p.at + '"><span class="evic" style="color:' + col + ';background:' + col + '22">' + icon('walk') + '</span><span><b>' + esc(p.name) + '</b><small>Personne</small></span><span class="evt">' + hhmm(p.time) + '</span></button>';
    }).join('') + '</div>';
    h += '<p class="note-q">Les passages de personnes détectés par les caméras Présence, Piscine, Jardin et Garage, extraits des enregistrements gardés sur la Freebox. Lu en accéléré ×4 par défaut : ×1 pour le temps réel. Le résumé d’aujourd’hui est refait tout seul toutes les 30 minutes ; celui de la veille une dernière fois après minuit.</p>';
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
    var v = document.getElementById('sumv');
    if (v) { var sp = function () { try { v.defaultPlaybackRate = SUM.rate || 4; v.playbackRate = SUM.rate || 4; } catch (e) {} }; sp(); v.addEventListener('loadedmetadata', sp); v.addEventListener('playing', sp, { once: true }); }
  }

  // ---------- Consommation électrique (électrolyseur, pompe à chaleur, sauna) ----------
  var ENG = null; // { key, name, tab: 'day'|'month'|'year', day: 'AAAAMMJJ', month: 'AAAAMM', year: 'AAAA', data, loading }
  function ymdK(d) { return ymd(d).replace(/-/g, ''); }
  function openEnergy(key, name) {
    var t = new Date();
    ENG = { key: key, name: name, tab: 'day', day: ymdK(t), month: ymdK(t).slice(0, 6), year: String(t.getFullYear()), data: (pcGet('eng-' + key) || {}).v || (ENGT && ENGT[key]) || null, loading: true };
    sheet.scrollTop = 0; openSheet('energy'); loadEnergy();
  }
  function loadEnergy() {
    if (!ENG) return; var k = ENG.key;
    api({ action: 'tu.energy', key: k }).then(function (j) { pcSet('eng-' + k, j); if (ENG && ENG.key === k) { ENG.data = j; ENG.loading = false; renderEnergy(); } })
      .catch(function () { if (ENG) { ENG.loading = false; ENG.error = true; renderEnergy(); } });
  }
  function kwh(v) { return v == null ? '—' : v < 10 ? fmt(v, 2) : v < 100 ? fmt(v, 1) : fmt(v, 0); }
  function bars(vals, labels, hi) {
    // Histogramme SVG : vals = [nombre|null], labels = { index: texte }, hi = index mis en avant
    var n = vals.length, W = 320, H = 150, top = 8, base = 124, gap = n > 20 ? 2 : 4, bw = (W - gap * (n - 1)) / n;
    var max = Math.max.apply(null, vals.map(function (v) { return v || 0; }).concat([0.001]));
    var s = '<svg class="bars" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Consommation">';
    s += '<line x1="0" x2="' + W + '" y1="' + base + '" y2="' + base + '" class="axis"/>';
    vals.forEach(function (v, i) {
      var x = i * (bw + gap), h = v == null ? 0 : Math.max(v > 0 ? 3 : 1.5, (v / max) * (base - top));
      if (v == null) s += '<rect x="' + x.toFixed(1) + '" y="' + (base - 1.5) + '" width="' + bw.toFixed(1) + '" height="1.5" rx="0.75" class="b-empty"/>';
      else s += '<rect x="' + x.toFixed(1) + '" y="' + (base - h).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="' + Math.min(3, bw / 2).toFixed(1) + '" class="' + (i === hi ? 'b-hi' : 'b') + '"><title>' + kwh(v) + ' kWh</title></rect>';
      s += '<rect x="' + (x - gap / 2).toFixed(1) + '" y="0" width="' + (bw + gap).toFixed(1) + '" height="' + H + '" fill="transparent" data-bi="' + i + '"/>'; // zone à toucher
      if (labels[i] !== undefined) { var anc = i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle', lx = i === 0 ? x : i === n - 1 ? x + bw : x + bw / 2; s += '<text x="' + lx.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="' + anc + '" class="lbl">' + labels[i] + '</text>'; }
    });
    return s + '</svg>';
  }
  function renderEnergy() {
    if (!ENG) return;
    var D = ENG.data || {}, now = D.now || {}, h = '';
    h += '<div class="sh-hd"><h2>' + esc(ENG.name) + '</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    if (ENG.loading && !ENG.data) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">Chargement…</p></div>'; return; }
    if (ENG.error && !ENG.data) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">Smart Life ne répond pas, réessaie dans un instant.</p></div>'; return; }
    // En-tête : index total (compteurs) ou énergie cumulée depuis le début des relevés (sauna)
    h += '<div class="en-total"><b>' + (now.energy != null ? fmt(now.energy, 2) : kwh(D.index)) + '</b><small>' + icon('bolt') +
      (now.energy != null ? 'Index total (kWh)' : 'kWh mesurés depuis le début des relevés') + '</small></div>';
    h += '<div class="en-live"><div><small>Puissance</small><b>' + watts(now.power) + '</b></div><div><small>Courant</small><b>' + (now.current == null ? '—' : fmt(now.current, 2) + ' A') + '</b></div>' +
      '<div><small>Tension</small><b>' + (now.voltage == null ? '—' : fmt(now.voltage, 1) + ' V') + '</b></div></div>';
    h += '<div class="en-tabs">' + [['day', 'Jour'], ['month', 'Mois'], ['year', 'Année']].map(function (t) {
      return '<button class="' + (ENG.tab === t[0] ? 'on' : '') + '" data-entab="' + t[0] + '">' + t[1] + '</button>'; }).join('') + '</div>';
    var hours = {}, days = {}; (D.hours || []).forEach(function (x) { hours[x.k] = x.kwh; }); (D.days || []).forEach(function (x) { days[x.k] = x.kwh; });
    var vals = [], labels = {}, total = 0, any = false, title = '', hi = -1, today = ymdK(new Date());
    if (ENG.tab === 'day') {
      for (var i = 0; i < 24; i++) { var hk = ENG.day + String(i).padStart(2, '0'), v = hours[hk]; vals.push(v === undefined ? null : v); if (v !== undefined) { total += v; any = true; } }
      [0, 6, 12, 18, 23].forEach(function (i) { labels[i] = String(i).padStart(2, '0') + 'h'; });
      if (ENG.day === today) hi = new Date().getHours();
      var dd = new Date(+ENG.day.slice(0, 4), +ENG.day.slice(4, 6) - 1, +ENG.day.slice(6, 8));
      title = ENG.day === today ? "Aujourd'hui" : dd.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
      if (days[ENG.day] !== undefined) total = days[ENG.day];
    } else if (ENG.tab === 'month') {
      var y = +ENG.month.slice(0, 4), mo = +ENG.month.slice(4, 6), nd = new Date(y, mo, 0).getDate();
      for (var d = 1; d <= nd; d++) { var dk = ENG.month + String(d).padStart(2, '0'), dv = days[dk]; vals.push(dv === undefined ? null : dv); if (dv !== undefined) { total += dv; any = true; } }
      [0, 9, 19, nd - 1].forEach(function (i) { labels[i] = String(i + 1); });
      if (ENG.month === today.slice(0, 6)) hi = new Date().getDate() - 1;
      title = new Date(y, mo - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
    } else {
      for (var mm = 1; mm <= 12; mm++) {
        var pre = ENG.year + String(mm).padStart(2, '0'), sum = null;
        Object.keys(days).forEach(function (k) { if (k.slice(0, 6) === pre) sum = (sum || 0) + days[k]; });
        vals.push(sum); if (sum != null) { total += sum; any = true; }
      }
      'JFMAMJJASOND'.split('').forEach(function (c, i) { labels[i] = c; });
      if (ENG.year === today.slice(0, 4)) hi = new Date().getMonth();
      title = ENG.year;
    }
    if (ENG.tab === 'day' && days[ENG.day] !== undefined) any = true;
    h += '<div class="en-card"><div class="en-period"><button data-enstep="-1" aria-label="Période précédente">' + icon('down') + '</button><span>' + esc(title.charAt(0).toUpperCase() + title.slice(1)) + '</span>' +
      '<button data-enstep="1" aria-label="Période suivante">' + icon('down') + '</button></div>' +
      '<div class="en-sum"><b>' + (any ? kwh(total) : '—') + '</b> kWh</div>' + bars(vals, labels, hi) + '</div>';
    if (D.since) {
      var s = D.since;
      h += '<p class="note-q">Historique enregistré par la maison depuis le ' + (+s.slice(6, 8)) + '/' + s.slice(4, 6) + '/' + s.slice(0, 4) +
        '. Les jours précédents de Smart Life ne sont pas accessibles. Détail heure par heure gardé 8 jours, jours et mois gardés 2 ans.</p>';
    }
    var keep = sheet.scrollTop;
    sheet.innerHTML = '<div class="sh-in">' + h + '</div>';
    sheet.scrollTop = keep;
  }

  // ---------- Coût de l'énergie (estimation : gaz via Netatmo, électricité via Smart Life) ----------

  // Appareils non mesurés : consommations moyennes annuelles (kWh/an pour 1 appareil), réglables en nombre
  var APPL = [
    { id: 'frigous', name: 'Réfrigérateur américain', sub: 'en marche 24 h/24', kwh: 450, q: 1 },
    { id: 'frigo', name: 'Réfrigérateur', sub: 'en marche 24 h/24', kwh: 250, q: 1 },
    { id: 'cave', name: 'Cave à vin', sub: 'en marche 24 h/24', kwh: 200, q: 1 },
    { id: 'sserv', name: 'Sèche-serviettes 750 W', sub: '≈ 3 h par jour, les jours où le chauffage tourne', kwh: 470, q: 2, heat: true },
    { id: 'spots', name: 'Spots et éclairage LED', sub: '≈ 40 points lumineux, 5 h par jour (plus en hiver)', kwh: 365, q: 1, light: true },
    { id: 'slinge', name: 'Sèche-linge', sub: '≈ 4 séchages par semaine', kwh: 450, q: 1 },
    { id: 'llinge', name: 'Lave-linge', sub: '≈ 5 lavages par semaine', kwh: 200, q: 1 },
    { id: 'lvaiss', name: 'Lave-vaisselle', sub: '≈ 5 lavages par semaine', kwh: 230, q: 1 },
    { id: 'tv', name: 'TV OLED 60 pouces', sub: '≈ 3 h par jour + veille', kwh: 150, q: 3 },
    { id: 'four', name: 'Four électrique du piano', sub: 'grand four, ≈ 3 fois par semaine', kwh: 150, q: 1 },
    { id: 'plancha', name: 'Plancha électrique', sub: '≈ 2 fois par semaine, 30 min', kwh: 125, q: 1 },
    { id: 'ecs', name: 'Eau chaude (chaudière gaz)', sub: 'douches, bains, vaisselle à la main… pour 3 personnes (moins l’été)', kwh: 1900, q: 1, gas: true, season: true },
    { id: 'feux', name: 'Feux du piano (gaz)', sub: 'cuisson de tous les jours', kwh: 250, q: 1, gas: true },
    { id: 'cafe', name: 'Machine à café', sub: 'avec la veille', kwh: 100, q: 1 },
    { id: 'micro', name: 'Micro-ondes', sub: '', kwh: 60, q: 1 },
    { id: 'hotte', name: 'Hotte', sub: 'moteur + éclairage', kwh: 40, q: 1 },
    { id: 'box', name: 'Box internet + décodeur TV', sub: 'en marche 24 h/24', kwh: 100, q: 1 },
    { id: 'vmc', name: 'VMC (ventilation)', sub: 'en marche 24 h/24 · mets 0 s’il n’y en a pas', kwh: 150, q: 1 },
    { id: 'divers', name: 'Ordinateurs, chargeurs, aspirateur, veilles…', sub: 'petits appareils', kwh: 300, q: 1 }
  ];
  var LIGHT_M = [1.35, 1.2, 1, 0.85, 0.7, 0.6, 0.6, 0.7, 0.85, 1.05, 1.25, 1.4]; // éclairage selon le mois
  var ECS_M = [1.25, 1.25, 1.15, 1, 0.85, 0.7, 0.6, 0.6, 0.75, 0.95, 1.15, 1.25]; // eau chaude : moins l'été (eau du réseau plus chaude, douches plus fraîches)
  function applKwh(D, it) { return it.id === 'ecs' && D.cfg.ecsKwh ? D.cfg.ecsKwh : it.kwh; }
  function applQ(D, it) { var a = D.cfg.appl || {}; return a[it.id] != null ? a[it.id] : it.q; }
  // kWh estimés d'un appareil pour un jour (AAAAMMJJ) ; le jour même est compté au prorata de l'heure
  function applDay(D, it, dk) {
    var q = applQ(D, it); if (!q) return 0;
    var m = +dk.slice(4, 6) - 1, v;
    if (it.heat) {
      var gh = D.gas.days[dk], heating = gh != null ? gh > 0.5 : (m <= 3 || m >= 9);
      v = heating ? 0.75 * 3 : 0;
    } else v = applKwh(D, it) / 365 * (it.light ? LIGHT_M[m] : it.season ? ECS_M[m] : 1);
    if (dk === ymdK(new Date())) { var t = new Date(); v *= (t.getHours() + t.getMinutes() / 60) / 24; }
    return v * q;
  }
  function applYear(D, it) { return it.heat ? 0.75 * 3 * 210 : applKwh(D, it); }
  var COST = null; // { tab, off, data, loading, error }
  var COST_ITEMS = [
    { k: 'gas', name: 'Chauffage (gaz)', icon: 'flame', color: '#FF8A5B', gas: true },
    { k: 'pac', name: 'Pompe à chaleur piscine', icon: 'thermo', color: '#FFC24B' },
    { k: 'elec', name: 'Électrolyseur + pompe', icon: 'bolt', color: '#5BA8FF' },
    { k: 'sauna', name: 'Sauna', icon: 'towel', color: '#B48CFF' },
    { k: 'car', name: 'Voiture (recharge)', icon: 'car', color: '#2DD4BF', car: true },
    { k: 'other', name: 'Reste de la maison (électricité)', icon: 'home', color: '#4CD38A' },
    { k: 'gasx', name: 'Eau chaude + cuisine (gaz, estimés)', icon: 'flame', color: '#FFB38F', gas: true },
    { k: 'gasfix', name: 'Abonnement gaz + taxes fixes', icon: 'cal', color: '#C9A38F', gas: true },
    { k: 'elecfix', name: 'Abonnement électricité', icon: 'cal', color: '#8FB3E0' },
    { k: 'water', name: 'Eau', icon: 'drop', color: '#38BDF8', water: true }
  ];
  function costLoad(body) {
    if (!COST) return;
    var b = body || { action: 'cost' };
    return api(b).then(function (j) {
      if (!COST) return; COST.data = j; COST.loading = false; COST.error = false;
      try { localStorage.setItem('maison-cost', JSON.stringify(j)); } catch (e) {}
      if (sheet.dataset.view === 'cost' && !sheet.hidden) renderCost();
      return j;
    }).catch(function (e) { if (COST) { COST.loading = false; COST.error = true; if (sheet.dataset.view === 'cost') renderCost(); } throw e; });
  }
  function openCost() {
    var cached = null; try { cached = JSON.parse(localStorage.getItem('maison-cost') || 'null'); } catch (e) {}
    COST = { tab: 'day', off: 0, data: cached, loading: true };
    sheet.scrollTop = 0; openSheet('cost'); costLoad().catch(function () {});
  }
  // Valeurs par jour (AAAAMMJJ) pour chaque poste, en kWh et en €
  function costAvgOf(D, k) {
    D._avg = D._avg || {}; if (D._avg[k] != null) return D._avg[k];
    var src = k === 'water' ? D.water && D.water.days : D.elec[k] && D.elec[k].days, today = ymdK(new Date()), s = 0, n = 0;
    Object.keys(src || {}).forEach(function (d) { if (d !== today) { s += src[d]; n++; } });
    return (D._avg[k] = n ? s / n : null);
  }
  function gasModelDay(D, d) {
    var h = D.gas.days[d] || 0, o = 0; APPL.forEach(function (it) { if (it.gas) o += applDay(D, it, d); });
    return h * D.cfg.kw + o;
  }
  function gasScale(D, dk) {
    // relevés GRDF par quinzaine (les plus précis après le relevé du jour) : total de la période / modèle de la période
    var GP = D.cfg.gasPer || [];
    for (var pi = 0; pi < GP.length; pi++) {
      var pp = GP[pi]; if (dk < pp.s || dk > pp.e) continue;
      D._gp = D._gp || {};
      if (D._gp[pi] == null) {
        var pm = 0, pr = 0, pt = new Date(+pp.s.slice(0, 4), +pp.s.slice(4, 6) - 1, +pp.s.slice(6, 8));
        for (var pg = 0; pg < 62 && ymdK(pt) <= pp.e; pg++) { var pk = ymdK(pt), rv0 = D.cfg.gasReal && D.cfg.gasReal[pk]; if (rv0 != null) pr += rv0; else pm += gasModelDay(D, pk); pt.setDate(pt.getDate() + 1); }
        D._gp[pi] = pm > 0 ? Math.max(0.3, Math.min(3, Math.max(0, pp.kwh - pr) / pm)) : 1;
      }
      return D._gp[pi];
    }
    // mois relevé par GRDF (prioritaire sur les factures, plus précis)  : correction = total du mois / modèle du mois (relevés du jour déduits)
    var gm = D.cfg.gasMonths && D.cfg.gasMonths[dk.slice(0, 6)];
    if (gm != null && !/^L/.test(dk)) {
      D._gm = D._gm || {}; var mk0 = dk.slice(0, 6);
      if (D._gm[mk0] == null) {
        var mod = 0, real = 0, t0 = new Date(+mk0.slice(0, 4), +mk0.slice(4, 6) - 1, 1);
        for (; ymdK(t0).slice(0, 6) === mk0; t0.setDate(t0.getDate() + 1)) { var k0 = ymdK(t0), rv = D.cfg.gasReal && D.cfg.gasReal[k0]; if (rv != null) real += rv; else mod += gasModelDay(D, k0); }
        D._gm[mk0] = mod > 0 ? Math.max(0.3, Math.min(3, Math.max(0, gm - real) / mod)) : 1;
      }
      return D._gm[mk0];
    }
    var B = D.cfg.gasBills || []; if (!B.length) return 1;
    D._gs = D._gs || {};
    for (var i = 0; i < B.length; i++) {
      var b = B[i]; if (dk < b.s || dk > b.e) continue;
      if (D._gs[i] == null) {
        var m = 0, t = new Date(+b.s.slice(0, 4), +b.s.slice(4, 6) - 1, +b.s.slice(6, 8)), end = b.e;
        for (var g = 0; g < 62 && ymdK(t) <= end; g++) { m += gasModelDay(D, ymdK(t)); t.setDate(t.getDate() + 1); }
        D._gs[i] = m > 0 ? Math.max(0.3, Math.min(3, b.kwh / m)) : 1;
      }
      return D._gs[i];
    }
    // jour pas encore facturé : même correction que la même période l'an dernier, sinon la moyenne de toutes les factures
    if (!/^L/.test(dk)) { var ly = (+dk.slice(0, 4) - 1) + dk.slice(4); for (var j = 0; j < B.length; j++) if (ly >= B[j].s && ly <= B[j].e) return gasScale(D, ly); }
    if (D._gsAll == null) { var rk = 0, mk = 0; B.forEach(function (b, i2) { rk += b.kwh; mk += b.kwh / gasScale(D, b.s); }); D._gsAll = mk > 0 ? rk / mk : 1; }
    return D._gsAll;
  }
  function linkyOf(D, d) { var L = D.cfg.elecDays; return L && L[d] ? L[d] : null; }
  function measDay(D, d) { var s = carDay(D, d) || 0; ['pac', 'elec', 'sauna'].forEach(function (k) { if (!D.elec[k]) return; var e = D.elec[k].days[d]; if (e == null) e = costAvgOf(D, k); s += e || 0; }); return s; }
  // recharges de la voiture repérées dans la courbe du Linky (null : jour pas encore connu)
  function carDay(D, d) { var C = D.car; if (!C || !C.curveLast || d > C.curveLast || d < C.cfg.since) return null; return C.days[d] || 0; }
  function applElecDay(D, d) { var o = 0; APPL.forEach(function (it) { if (!it.gas) o += applDay(D, it, d); }); return o; }
  // rapport « reste de la maison mesuré par le Linky » / « estimation des appareils », sur les jours connus
  function elecCal(D) {
    if (D._ec != null) return D._ec;
    var L = D.cfg.elecDays || {}, r = 0, e = 0;
    Object.keys(L).forEach(function (d) { r += Math.max(0, L[d][0] - measDay(D, d)); e += applElecDay(D, d); });
    return (D._ec = e > 0 && r > 0 ? r / e : 1);
  }
  // tarifs datés : avant un changement de contrat, les jours gardent leurs anciens prix (cfg.prev = { until: AAAAMMJJ, prix… })
  function tariffAt(c, day) {
    var p = c.prev; if (!p || !p.until || String(day) > p.until) return c;
    var o = {}; Object.keys(c).forEach(function (k) { o[k] = c[k]; });
    ['gasPrice', 'gasFixed', 'elecPrice', 'elecFixed'].forEach(function (k) { if (p[k] != null) o[k] = p[k]; });
    return o;
  }
  function costDay(D, k) {
    var c = tariffAt(D.cfg, COST_CUR), out = { kwh: 0, eur: 0, h: 0, any: false }, est = false, LK = linkyOf(D, COST_CUR);
    if (k === 'elecfix') { var fx = LK ? LK[2] : (c.elecFixed || 0) * 12 / 365 * dayFrac(COST_CUR); if (fx) { out.eur = fx; out.any = true; out.est = !LK; } return out; }
    if (k === 'other') {
      if (LK) {
        var mk = measDay(D, COST_CUR), ok2 = Math.max(0, LK[0] - mk);
        out.kwh = ok2; out.eur = Math.max(0, LK[1] - LK[2] - mk * c.elecPrice); out.any = true; out.real = true; return out;
      }
      out.kwh = applElecDay(D, COST_CUR) * elecCal(D) * dayFrac(COST_CUR); out.eur = out.kwh * c.elecPrice; out.any = true; out.est = true; return out;
    }
    if (k === 'car') { var ck = carDay(D, COST_CUR); if (ck != null) { out.kwh = ck; out.eur = ck * c.elecPrice; out.any = true; out.real = true; } return out; }
    if (k === 'water') {
      if (!D.water) return out;
      var lt = D.water.days[COST_CUR]; if (lt == null && COST_CUR === ymdK(new Date())) lt = 0; if (lt == null) { lt = costAvgOf(D, 'water'); est = true; }
      if (lt != null) { out.l = lt; out.kwh = 0; out.eur = lt / 1000 * (c.waterPrice || 5.13); out.any = true; out.est = est; }
      return out;
    }
    if (k === 'gas') {
      // relevé GRDF (Gazpar) du jour : gaz réel ; sinon heures de chauffe × puissance
      var gr = D.cfg.gasReal && D.cfg.gasReal[COST_CUR];
      if (gr != null) { out.kwh = gr; out.h = D.gas.days[COST_CUR] || 0; out.eur = gr * c.gasPrice; out.any = true; out.real = true; return out; }
      var h = D.gas.days[COST_CUR], isToday = COST_CUR === ymdK(new Date());
      // aujourd'hui sans chauffe encore relevée : 0 h (et non le même jour de l'an dernier)
      if (h == null && isToday) h = 0;
      if (h == null) { h = D.gas.days[(+COST_CUR.slice(0, 4) - 1) + COST_CUR.slice(4)]; est = h != null; }
      if (h != null) { out.h = h; out.kwh = h * c.kw * gasScale(D, COST_CUR); out.eur = out.kwh * c.gasPrice; out.any = true; out.est = est; }
    }
    else if (k === 'gasfix') { if (c.gasFixed) { out.eur = c.gasFixed * 12 / 365 * dayFrac(COST_CUR); out.any = true; } }
    // relevé GRDF réel : il compte déjà tout le gaz (chauffage, eau chaude, cuisson) ; pas d'ajout estimé
    else if (k === 'gasx' && D.cfg.gasReal && D.cfg.gasReal[COST_CUR] != null) { out.any = true; }
    else if (k === 'gasx') { var o = 0; APPL.forEach(function (it) { if (it.gas) o += applDay(D, it, COST_CUR); }); o *= gasScale(D, COST_CUR); o *= dayFrac(COST_CUR); out.kwh = o; out.eur = o * c.gasPrice; out.any = true; }
    else {
      var e = D.elec[k] && D.elec[k].days[COST_CUR]; if (e == null && D.elec[k] && COST_CUR === ymdK(new Date())) e = 0; if (e == null && D.elec[k]) { e = costAvgOf(D, k); est = e != null; }
      if (e != null) { out.kwh = e; out.eur = e * c.elecPrice; out.any = true; out.est = est; }
    }
    return out;
  }
  var COST_CUR = '';
  // aujourd'hui : les estimations ne comptent que la part de la journée déjà écoulée
  function dayFrac(d) { if (d !== ymdK(new Date())) return 1; var nw = new Date(); return (nw.getHours() * 60 + nw.getMinutes()) / 1440; }
  function costPeriod(tab0, off0, proj) {
    // Liste des jours de la période affichée + découpage pour le graphique
    var t = new Date(), tab = tab0 || COST.tab, off = off0 != null ? off0 : COST.off, days = [], groups = [], title = '';
    var dk = function (d) { return ymdK(d); };
    if (tab === 'day') {
      var d = new Date(t.getFullYear(), t.getMonth(), t.getDate() + off); days = [dk(d)];
      // « Hier · mercredi 2 décembre » : le jour et la date restent visibles
      var dl = d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
      title = off === 0 ? "Aujourd'hui · " + dl : off === -1 ? 'Hier · ' + dl : dl;
    } else if (tab === 'week') {
      for (var i = 6; i >= 0; i--) { var w = new Date(t.getFullYear(), t.getMonth(), t.getDate() + off * 7 - i); days.push(dk(w)); groups.push({ label: 'LMMJVSD'.charAt((w.getDay() + 6) % 7), days: [dk(w)] }); }
      var a0 = new Date(+days[0].slice(0, 4), +days[0].slice(4, 6) - 1, +days[0].slice(6, 8));
      title = off === 0 ? '7 derniers jours' : 'Semaine du ' + a0.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
    } else if (tab === 'month') {
      var m = new Date(t.getFullYear(), t.getMonth() + off, 1), nd = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
      for (var j = 1; j <= nd; j++) { var md = new Date(m.getFullYear(), m.getMonth(), j); if (md > t) break; days.push(dk(md)); groups.push({ label: j === 1 || j % 10 === 0 ? String(j) : '', days: [dk(md)] }); }
      title = m.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
    } else if (tab === 'quarter' || tab === 'half') {
      // 3 mois (une barre par semaine) ou 6 mois (une barre par mois), alignés sur les trimestres / semestres de l'année
      var len = tab === 'quarter' ? 3 : 6, cur0 = Math.floor(t.getMonth() / len) * len, s0 = new Date(t.getFullYear(), cur0 + off * len, 1), e0 = new Date(s0.getFullYear(), s0.getMonth() + len, 0);
      for (var qd = new Date(s0); qd <= e0 && qd <= t; qd = new Date(qd.getFullYear(), qd.getMonth(), qd.getDate() + 1)) days.push(dk(qd));
      if (tab === 'half') {
        for (var hm = 0; hm < 6; hm++) { var mm0 = new Date(s0.getFullYear(), s0.getMonth() + hm, 1), gk = dk(mm0).slice(0, 6); groups.push({ label: 'JFMAMJJASOND'.charAt(mm0.getMonth()), days: days.filter(function (x) { return x.slice(0, 6) === gk; }) }); }
      } else {
        for (var wi = 0; wi * 7 < Math.round((e0 - s0) / 86400000) + 1; wi++) {
          var ws = new Date(s0.getFullYear(), s0.getMonth(), 1 + wi * 7), wk = [];
          for (var wd = 0; wd < 7; wd++) { var x7 = dk(new Date(ws.getFullYear(), ws.getMonth(), ws.getDate() + wd)); if (days.indexOf(x7) >= 0) wk.push(x7); }
          groups.push({ label: ws.getDate() <= 7 ? 'JFMAMJJASOND'.charAt(ws.getMonth()) : '', days: wk, start: dk(ws) });
        }
      }
      var nq = s0.getMonth() / len + 1;
      title = (tab === 'quarter' ? (nq === 1 ? '1er' : nq + 'e') + ' trimestre ' : (nq === 1 ? '1er' : '2e') + ' semestre ') + s0.getFullYear() +
        ' · ' + s0.toLocaleDateString('fr-FR', { month: 'short' }).replace('.', '') + ' – ' + e0.toLocaleDateString('fr-FR', { month: 'short' }).replace('.', '');
    } else {
      var y = t.getFullYear() + off;
      for (var mo = 0; mo < 12; mo++) {
        var g = { label: 'JFMAMJJASOND'.charAt(mo), days: [] }, n2 = new Date(y, mo + 1, 0).getDate();
        for (var dd = 1; dd <= n2; dd++) { var yd = new Date(y, mo, dd); if (yd > t && !proj) break; g.days.push(dk(yd)); days.push(dk(yd)); }
        if (proj && new Date(y, mo, 1) > t) g.fut = true;
        groups.push(g);
      }
      title = String(y) + (proj && off === 0 ? ' · projection' : '');
    }
    return { days: days, groups: groups, title: title };
  }
  function costSum(D, list, k) {
    var s = { kwh: 0, eur: 0, h: 0, l: 0, est: 0, any: false };
    list.forEach(function (d) { COST_CUR = d; var v = costDay(D, k); if (v.any) { s.kwh += v.kwh; s.eur += v.eur; s.h += v.h || 0; s.l += v.l || 0; if (v.est) s.est += v.eur; s.any = true; } });
    return s;
  }
  function eur(v, dec) { return v == null ? '—' : fmt(v, dec == null ? (v < 10 ? 2 : 0) : dec) + ' €'; }
  // ---------- Import d'un fichier GRDF (Excel) : lu dans l'iPhone, relevés envoyés au serveur ----------
  function xlsxLib() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    return new Promise(function (ok, ko) { var sc = document.createElement('script'); sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'; sc.onload = function () { ok(window.XLSX); }; sc.onerror = ko; document.head.appendChild(sc); });
  }
  function gasImport(file) {
    toast('Lecture du fichier…');
    var rd = new FileReader();
    rd.onload = function () {
      xlsxLib().then(function (X) {
        var wb = X.read(new Uint8Array(rd.result), { type: 'array', cellDates: true }), per = [], days = {};
        var dkey = function (v) {
          if (v instanceof Date) return v.getFullYear() + String(v.getMonth() + 1).padStart(2, '0') + String(v.getDate()).padStart(2, '0');
          var m = /^([0-9]{2})[/]([0-9]{2})[/]([0-9]{4})/.exec(String(v || '')); return m ? m[3] + m[2] + m[1] : null;
        };
        wb.SheetNames.forEach(function (n) {
          var rows = X.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, blankrows: false }), hi = -1, cD = -1, cK = -1, kind = '';
          rows.forEach(function (r, i) {
            if (hi >= 0) return;
            r.forEach(function (c, j) { var t = String(c || '').toLowerCase(); if (/date de relev|^date|journ/.test(t) && cD < 0) cD = j; if (/kwh/.test(t) && cK < 0) cK = j; if (/date de relev/.test(t)) kind = 'per'; });
            if (cD >= 0 && cK >= 0) hi = i; else { cD = -1; cK = -1; kind = ''; }
          });
          if (hi < 0) return;
          var pts = [];
          rows.slice(hi + 1).forEach(function (r) { var d = dkey(r[cD]), v = Number(String(r[cK]).replace(',', '.')); if (d && isFinite(v) && r[cK] !== '' && r[cK] != null) pts.push([d, v]); });
          pts.sort(function (a, b) { return a[0] < b[0] ? -1 : 1; });
          if (kind === 'per') pts.forEach(function (p, i) {
            var nx = pts[i + 1], e;
            if (nx) { var t = new Date(+nx[0].slice(0, 4), +nx[0].slice(4, 6) - 1, +nx[0].slice(6, 8) - 1); e = ymdK(t); } else { var t2 = new Date(+p[0].slice(0, 4), +p[0].slice(4, 6) - 1, +p[0].slice(6, 8) + 12); e = ymdK(t2); }
            per.push({ s: p[0], e: e, kwh: p[1] });
          });
          else pts.forEach(function (p) { if (p[1] < 2000) days[p[0]] = p[1]; });
        });
        if (!per.length && !Object.keys(days).length) return toast('Fichier GRDF non reconnu', true);
        var gb = { action: 'gas.real', periods: per.length ? per : undefined, days: days };
        return api(gb).then(function () {
          if (Object.keys(days).length) gasCheckLater({ action: 'gas.real', days: days }, 0);
          toast((per.length ? per.length + ' relevés' : Object.keys(days).length + ' jours') + ' de gaz importés');
          if (COST) costLoad().catch(function () {});
        });
      }).catch(function () { toast('Impossible de lire ce fichier', true); });
    };
    rd.readAsArrayBuffer(file);
  }
  // ---------- Lire une capture de l'espace GRDF (vue Tableau) : lecture du texte dans l'iPhone, vérification, puis enregistrement ----------
  function ocrLib() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    return new Promise(function (ok, ko) { var sc = document.createElement('script'); sc.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js'; sc.onload = function () { ok(window.Tesseract); }; sc.onerror = ko; document.head.appendChild(sc); });
  }
  // image agrandie et passée en noir et blanc : les chiffres de GRDF sont alors bien mieux lus
  function ocrPrep(file) {
    return new Promise(function (ok, ko) {
      var img = new Image(), u = URL.createObjectURL(file);
      img.onload = function () {
        var k = Math.max(1, Math.min(4, 3200 / img.width)), cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
        var cx = cv.getContext('2d'); cx.imageSmoothingQuality = 'high'; cx.drawImage(img, 0, 0, cv.width, cv.height); URL.revokeObjectURL(u);
        var d = cx.getImageData(0, 0, cv.width, cv.height), p = d.data, lo = 255, hi = 0, i, y;
        for (i = 0; i < p.length; i += 4) { y = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2]; p[i] = y; if (y < lo) lo = y; if (y > hi) hi = y; }
        var sc = hi > lo ? 255 / (hi - lo) : 1;
        for (i = 0; i < p.length; i += 4) { y = (p[i] - lo) * sc > 150 ? 255 : 0; p[i] = p[i + 1] = p[i + 2] = y; p[i + 3] = 255; }
        cx.putImageData(d, 0, 0); ok(cv);
      };
      img.onerror = ko; img.src = u;
    });
  }
  // texte lu → { monthly, rows: [{ k: AAAAMMJJ ou AAAAMM, v, doute }] }
  function grdfParse(txt) {
    var L = txt.split('\n'), dates = [], monthly = false, out = [];
    var fixTok = function (t) { var m = { m: '111', M: '111', rn: '111', n: '11', l: '1', I: '1', '|': '1', O: '0', o: '0' }; if (m[t]) return { v: +m[t], doute: true }; var c = t.replace(/[^0-9]/g, ''); return c && c.length === t.replace(/[.,]/g, '').length ? { v: +c, doute: false } : c ? { v: +c, doute: true } : null; };
    for (var i = 0; i < L.length && !dates.length; i++) {
      var dm = L[i].match(/\b[0-9]{1,2}\/[0-9]{1,2}\/20[0-9]{2}\b/g), mm = L[i].match(/\b[01]?[0-9]\/20[0-9]{2}\b/g);
      if (dm && dm.length >= 2) dates = dm.map(function (x) { var a = x.split('/'); return [+a[2], +a[1], +a[0]]; });
      else if (mm && mm.length >= 2) { monthly = true; dates = mm.map(function (x) { var a = x.split('/'); return [+a[1], +a[0]]; }); }
    }
    if (!dates.length) return null;
    // les colonnes se suivent : on repart de la première date bien lue
    if (!monthly) { var f = dates.filter(function (d) { return d[1] >= 1 && d[1] <= 12 && d[2] >= 1 && d[2] <= 31; })[0]; if (!f) return null; var fi = dates.indexOf(f);
      dates = dates.map(function (d, j) { var t = new Date(f[0], f[1] - 1, f[2] + (j - fi)); return [t.getFullYear(), t.getMonth() + 1, t.getDate()]; }); }
    else { var g = dates.filter(function (d) { return d[1] >= 1 && d[1] <= 12; })[0]; if (!g) return null; var gi = dates.indexOf(g);
      dates = dates.map(function (d, j) { var t = new Date(g[0], g[1] - 1 + (j - gi), 1); return [t.getFullYear(), t.getMonth() + 1]; }); }
    var row = L.filter(function (l) { return /conso/i.test(l) && !/pass|r[ée]f|foyer|id[ée]ale/i.test(l); })[0] || '';
    var toks = row.replace(/^.*?k\s*wh/i, '').trim().split(/\s+/).filter(Boolean).slice(-dates.length);
    dates.forEach(function (d, j) {
      var k = d[0] + String(d[1]).padStart(2, '0') + (monthly ? '' : String(d[2]).padStart(2, '0')), t = toks[j];
      if (!t || /^[-—–]+$/.test(t)) return; // pas encore publié
      var r = fixTok(t); out.push({ k: k, v: r ? r.v : null, doute: !r || r.doute });
    });
    return { monthly: monthly, rows: out };
  }
  var GSHOT = null;
  // le serveur peut perdre un enregistrement si deux de ses tâches se chevauchent : on vérifie 40 s après, et on renvoie s'il manque quelque chose
  function gasCheckLater(body, n) {
    setTimeout(function () {
      api({ action: 'cost' }).then(function (j) {
        var have = (j.cfg && (body.months ? j.cfg.gasMonths : j.cfg.gasReal)) || {}, src = body.months || body.days;
        var miss = Object.keys(src).filter(function (k) { return have[k] == null || Math.abs(have[k] - src[k]) > 0.5; });
        if (!miss.length) { if (COST) { COST.data = j; try { localStorage.setItem('maison-cost', JSON.stringify(j)); } catch (e) {} if (sheet.dataset.view === 'cost') renderCost(); } return; }
        if (n < 2) api(body).then(function () { gasCheckLater(body, n + 1); }).catch(function () {});
      }).catch(function () {});
    }, 40000);
  }
  function gasShot(file) {
    toast('Lecture de la capture… (quelques secondes)');
    Promise.all([ocrLib(), ocrPrep(file)]).then(function (a) {
      // lecture ligne par ligne du tableau (mode « bloc de texte »), espaces conservés entre les colonnes
      return a[0].createWorker('eng').then(function (w) {
        return w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' }).then(function () { return w.recognize(a[1]); })
          .then(function (r) { w.terminate(); return r; }, function (e) { w.terminate(); throw e; });
      });
    }).then(function (r) {
      var P = grdfParse((r && r.data && r.data.text) || '');
      if (!P || !P.rows.length) return toast('Capture non reconnue : prends la vue « Tableau » de GRDF', true);
      // valeurs très éloignées des autres (jour) : à vérifier
      var vs = P.rows.filter(function (x) { return x.v != null; }).map(function (x) { return x.v; }).sort(function (a, b) { return a - b; }), med = vs.length ? vs[Math.floor(vs.length / 2)] : 0;
      var cf = COST && COST.data && COST.data.cfg, old = cf ? (P.monthly ? cf.gasMonths : cf.gasReal) || {} : {};
      P.rows.forEach(function (x) { if (x.v != null && !P.monthly && med > 20 && (x.v < med * 0.45 || x.v > med * 2.2)) x.doute = true; if (old[x.k] != null && x.v != null && Math.abs(old[x.k] - x.v) > 1) x.diff = old[x.k]; });
      GSHOT = P; gasShotShow();
    }).catch(function () { toast('Lecture impossible (connexion ?)', true); });
  }
  function gasShotShow() {
    var P = GSHOT, d = document.createElement('div'); d.className = 'svov gsov';
    var lab = function (k) { return P.monthly ? new Date(+k.slice(0, 4), +k.slice(4, 6) - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }) : new Date(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6, 8)).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }); };
    d.innerHTML = '<div class="svov-in gs-in"><b>' + (P.manual ? 'Saisir les relevés de gaz' : 'Vérifie les chiffres lus') + '</b><small>' + (P.manual ? 'Gaz par jour, en kWh (« Ma conso kWh » sur GRDF). Laisse vide les jours que tu n’as pas.' : (P.monthly ? 'Gaz par mois' : 'Gaz par jour') + ', en kWh. Les cases en orange sont à vérifier ; corrige si besoin.') + '</small>' +
      '<div class="gs-l">' + P.rows.map(function (x, i) { return '<label class="' + (!P.manual && (x.doute || x.v == null) ? 'doute' : '') + '"><span>' + esc(lab(x.k)) + (x.diff != null ? '<em>déjà enregistré : ' + x.diff + '</em>' : '') + '</span><input inputmode="numeric" data-gsi="' + i + '" value="' + (x.v != null ? x.v : '') + '"></label>'; }).join('') + '</div>' +
      '<div class="pc-btns"><button class="act" data-gsno>Annuler</button><button class="act primary" data-gsok>Enregistrer</button></div></div>';
    document.body.appendChild(d);
    d.addEventListener('click', function (e) {
      if (e.target.closest('[data-gsno]')) { d.remove(); GSHOT = null; return; }
      if (!e.target.closest('[data-gsok]')) return;
      var vals = {}, bad = false;
      d.querySelectorAll('[data-gsi]').forEach(function (inp) { var x = P.rows[+inp.dataset.gsi], v = inp.value.trim(); if (v === '') return; if (!/^[0-9]+([.,][0-9]+)?$/.test(v)) bad = true; vals[x.k] = parseFloat(v.replace(',', '.')); });
      if (bad) return toast('Un chiffre n’est pas valide', true);
      var body = P.monthly ? { action: 'gas.real', months: vals } : { action: 'gas.real', days: vals };
      api(body).then(function () {
        d.remove(); GSHOT = null; var nv = Object.keys(vals).length; toast(nv + (P.monthly ? ' mois' : nv > 1 ? ' jours' : ' jour') + ' de gaz enregistré' + (nv > 1 ? 's' : '')); if (COST) costLoad().catch(function () {});
        gasCheckLater(body, 0);
      }).catch(function () { toast('Enregistrement impossible, réessaie', true); });
    });
  }
  document.addEventListener('change', function (e) { if (e.target && e.target.id === 'gasshot' && e.target.files && e.target.files[0]) { gasShot(e.target.files[0]); e.target.value = ''; } });
  document.addEventListener('change', function (e) {
    if (!RET || !e.target) return;
    if (e.target.id === 'ret-date' && e.target.value) { var p = e.target.value.split('-'); RET.d = new Date(+p[0], +p[1] - 1, +p[2]).getTime(); render(); }
    if (e.target.id === 'ret-plan') RET.sched = e.target.value;
  });
  document.addEventListener('change', function (e) { if (e.target && e.target.id === 'gasfile' && e.target.files && e.target.files[0]) gasImport(e.target.files[0]); });
  function renderCost() {
    if (!COST) return;
    var D = COST.data, h = '<div class="sh-hd"><h2>Énergie / Eau</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    h += '<div class="en-tabs c4">' + [['day', 'Jour'], ['week', 'Semaine'], ['month', 'Mois'], ['year', 'Année']].map(function (t) {
      return '<button class="' + (COST.tab === t[0] ? 'on' : '') + '" data-costtab="' + t[0] + '">' + t[1] + '</button>'; }).join('') + '</div>';
    if (!D) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">' + (COST.error ? 'La maison ne répond pas, réessaie dans un instant.' : 'Calcul en cours…') + '</p></div>'; return; }
    var P = costPeriod(null, null, COST.tab === 'year' && COST.off === 0), c = D.cfg;
    var tot = {}, total = 0, gasE = 0, elE = 0, gasK = 0, elK = 0, waE = 0, waL = 0;
    var items = COST_ITEMS.filter(function (it) { return (!it.water || D.water) && (!it.car || !!D.car); });
    var estE = 0;
    items.forEach(function (it) { var s = costSum(D, P.days, it.k); tot[it.k] = s; total += s.eur; estE += s.est; if (it.water) { waE += s.eur; waL += s.l; } else if (it.gas) { gasE += s.eur; gasK += s.kwh; } else { elE += s.eur; elK += s.kwh; } });
    var budget = c.budget * (COST.tab === 'day' ? 1 / 30 : COST.tab === 'week' ? 7 / 30 : COST.tab === 'month' ? 1 : 12);
    // Relevé = chiffre du compteur officiel ce jour-là (Linky, GRDF, compteur d'eau) ; estimé = tout le reste
    var SPL = { gas: [0, 0], el: [0, 0], wa: [0, 0] };
    P.days.forEach(function (d) {
      var off = { gas: !!(D.cfg.gasReal && D.cfg.gasReal[d] != null), el: !!linkyOf(D, d), wa: !!(D.water && D.water.days[d] != null) };
      items.forEach(function (it) { COST_CUR = d; var v = costDay(D, it.k); if (!v.any) return; var g = it.water ? 'wa' : it.gas ? 'gas' : 'el'; SPL[g][off[g] ? 0 : 1] += v.eur; });
    });
    var relE = SPL.gas[0] + SPL.el[0] + SPL.wa[0]; estE = SPL.gas[1] + SPL.el[1] + SPL.wa[1];
    // Anneau : part de chaque énergie dans le total ; partie relevée pleine, partie estimée rayée
    var R = 70, CC = 2 * Math.PI * R, T = relE + estE, COLS = { gas: '#FF8A5B', el: '#4ADE80', wa: '#38BDF8' };
    var ring = '<svg viewBox="0 0 170 170" width="170" height="170"><defs>' + ['gas', 'el', 'wa'].map(function (g) {
      return '<pattern id="rh-' + g + '" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="' + COLS[g] + '" fill-opacity=".3"/><rect width="3" height="6" fill="' + COLS[g] + '"/></pattern>'; }).join('') +
      '</defs><circle cx="85" cy="85" r="' + R + '" fill="none" stroke="var(--s3)" stroke-width="14"/>', acc = 0;
    var segs = []; ['gas', 'el', 'wa'].forEach(function (g) { if (SPL[g][0] + SPL[g][1] > 0) segs.push(g); });
    if (T > 0) segs.forEach(function (g) {
      var f = (SPL[g][0] + SPL[g][1]) / T, gap = segs.length > 1 ? Math.min(3, CC * f / 3) : 0, fr = SPL[g][0] / T, fe2 = SPL[g][1] / T;
      [[fr, COLS[g]], [fe2, 'url(#rh-' + g + ')']].forEach(function (x, j) {
        if (x[0] <= 0) return;
        var len = CC * x[0] - (j === 1 || fe2 <= 0 ? gap : 0);
        if (len > 0.3) ring += '<circle cx="85" cy="85" r="' + R + '" fill="none" stroke="' + x[1] + '" stroke-width="14" stroke-dasharray="' + len.toFixed(1) + ' ' + CC.toFixed(1) + '" stroke-dashoffset="' + (-CC * acc).toFixed(1) + '" transform="rotate(-90 85 85)"/>';
        acc += x[0];
      });
    });
    ring += '</svg>';
    var tag = function (g) { var r = SPL[g][0], e = SPL[g][1]; return '<em class="' + (e < 0.005 ? 'ce-re">✓ relevé' : r < 0.005 ? 'ce-es">≈ estimé' : 'ce-es">≈ en partie') + '</em>'; };
    var nDays = P.days.length || 1;
    h += '<div class="en-card cost-hero"><div class="en-period"><button data-coststep="-1" aria-label="Période précédente">' + icon('down') + '</button><span>' + esc(P.title.charAt(0).toUpperCase() + P.title.slice(1)) + '</span>' +
      '<button data-coststep="1" aria-label="Période suivante"' + (COST.off >= 0 ? ' disabled' : '') + '>' + icon('down') + '</button></div>' +
      (P.title.indexOf('projection') > 0 ? '<span class="est">≈ projection sur l’année (mois à venir estimés)</span>' : '') +
      '<div class="cring">' + ring + '<div class="crc"><b class="mono">' + eur(total, 0) + '</b>' + (COST.tab === 'day' ? '' : '<small>' + eur(total / nDays, total / nDays < 10 ? 2 : 0) + ' par jour</small>') + '<small>budget ' + eur(budget, 0) + '</small></div></div>' +
      '<div class="ce-leg"><span><i class="ce-s"></i>relevé ' + eur(relE, 0) + '</span><span><i class="ce-h"></i>estimé ' + eur(estE, 0) + '</span></div>' +
      '<div class="cost-k"><div><i style="background:#FF8A5B"></i><small>Gaz</small><b class="mono">' + eur(gasE, 0) + '</b><span>' + fmt(gasK, 0) + ' kWh</span>' + tag('gas') + '</div>' +
      '<div><i style="background:#4ADE80"></i><small>Électricité</small><b class="mono">' + eur(elE, 0) + '</b><span>' + fmt(elK, 0) + ' kWh</span>' + tag('el') + '</div>' +
      (D.water ? '<div><i style="background:#38BDF8"></i><small>Eau</small><b class="mono">' + eur(waE, 0) + '</b><span>' + (waL >= 1000 ? fmt(waL / 1000, 1) + ' m³' : fmt(waL, 0) + ' L') + '</span>' + tag('wa') + '</div>' :
      '<div><i style="background:var(--mu)"></i><small>Par jour</small><b class="mono">' + eur(total / nDays, total / nDays < 10 ? 2 : 0) + '</b><span>moyenne</span></div>') + '</div>' +
      '<p class="ce-bud">Budget : <b>' + eur(c.budget, 0) + ' par mois</b> (gaz, électricité et eau)' + (COST.tab === 'month' ? '' : ', soit ' + eur(budget, 0) + (COST.tab === 'day' ? ' par jour' : COST.tab === 'week' ? ' par semaine' : ' par an')) + ' · modifiable dans Réglages du calcul</p></div>';
    // Mois : gaz relevé par GRDF, comparé au même mois de l'année précédente
    if (COST.tab === 'month' && P.days.length) {
      // total du mois : tableau mensuel GRDF, sinon somme des relevés par quinzaine qui commencent dans le mois (le 1er et le 14)
      var gmOf = function (m) { if (c.gasMonths && c.gasMonths[m] != null) return c.gasMonths[m]; var ps = (c.gasPer || []).filter(function (p) { return p.s.slice(0, 6) === m; }); return ps.length >= 2 ? ps.reduce(function (a, p) { return a + p.kwh; }, 0) : null; };
      var gmk = P.days[0].slice(0, 6), gmN = gmOf(gmk), gmP = gmOf((+gmk.slice(0, 4) - 1) + gmk.slice(4));
      if (gmN != null || gmP != null) {
        var dv = gmN != null && gmP ? Math.round((gmN / gmP - 1) * 100) : null;
        h += '<div class="en-card gascmp"><div><small>Gaz relevé par GRDF</small><b class="mono">' + (gmN != null ? fmt(gmN, 0) + ' kWh' : '—') + '</b></div>' +
          '<div><small>Même mois l’an dernier</small><b class="mono">' + (gmP != null ? fmt(gmP, 0) + ' kWh' : '—') + '</b></div>' +
          (dv != null ? '<div><small>Écart</small><b class="mono ' + (dv <= 0 ? 'ok' : 'bad') + '">' + (dv > 0 ? '+' : '') + dv + ' %</b></div>' : '') + '</div>';
      }
    }
    // Graphique empilé gaz / électricité
    if (P.groups.length) {
      var vals = P.groups.map(function (g) { var ga = costSum(D, g.days, 'gas').eur + costSum(D, g.days, 'gasx').eur + costSum(D, g.days, 'gasfix').eur, el = 0; ['pac', 'elec', 'sauna', 'car', 'other', 'elecfix'].forEach(function (k) { el += costSum(D, g.days, k).eur; }); return [ga, el, D.water ? costSum(D, g.days, 'water').eur : 0]; });
      var W = 320, H = 140, base = 116, n = vals.length, gap = n > 20 ? 2 : 5, bw = (W - gap * (n - 1)) / n, max = Math.max.apply(null, vals.map(function (v) { return v[0] + v[1] + v[2]; }).concat([0.01]));
      var s = '<svg class="bars" viewBox="0 0 ' + W + ' ' + H + '"><line x1="0" x2="' + W + '" y1="' + base + '" y2="' + base + '" class="axis"/>';
      vals.forEach(function (v, i) {
        var x = i * (bw + gap), hg = v[0] / max * (base - 10), he = v[1] / max * (base - 10), op = P.groups[i].fut ? ' opacity=".35"' : '';
        if (hg > 0) s += '<rect x="' + x.toFixed(1) + '" y="' + (base - hg).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + hg.toFixed(1) + '" rx="2"' + op + ' fill="#FF8A5B"/>';
        if (he > 0) s += '<rect x="' + x.toFixed(1) + '" y="' + (base - hg - he).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(he, 1).toFixed(1) + '" rx="2"' + op + ' fill="#4ADE80"/>';
        var hw = v[2] / max * (base - 10); if (hw > 0) s += '<rect x="' + x.toFixed(1) + '" y="' + (base - hg - he - hw).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(hw, 1).toFixed(1) + '" rx="2"' + op + ' fill="#38BDF8"/>';
        if (P.groups[i].label) s += '<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" class="lbl">' + P.groups[i].label + '</text>';
      });
      s += '<text x="' + W + '" y="10" text-anchor="end" class="lbl">' + eur(max, max < 10 ? 2 : 0) + '</text></svg>';
      h += '<div class="lbl">Coût ' + (COST.tab === 'year' ? 'par mois' : 'par jour') + '</div><div class="card2">' + s + '<div class="legend"><span><i style="background:#FF8A5B"></i>Gaz</span><span><i style="background:#4ADE80"></i>Électricité</span>' + (D.water ? '<span><i style="background:#38BDF8"></i>Eau</span>' : '') + '</div></div>';
    }
    // Détail par appareil
    var mx = Math.max.apply(null, items.map(function (it) { return tot[it.k].eur; }).concat([0.01]));
    h += '<div class="lbl">Détail</div><div class="card2 flat cost-list">' + items.map(function (it) {
      var s = tot[it.k], sub = it.k === 'gas' ? fmt(s.h, 0) + ' h de chauffe · ' + fmt(s.kwh, 0) + ' kWh' : (s.any ? kwh(s.kwh) + ' kWh' : 'pas encore de relevé');
      if (it.k === 'other') sub = kwh(s.kwh) + ' kWh · ' + (c.elecDays && Object.keys(c.elecDays).length ? 'compteur Linky moins les appareils mesurés' : 'réfrigérateurs, lumières, TV, linge…');
      if (it.k === 'gasx') sub = '≈ ' + kwh(s.kwh) + ' kWh de gaz · non vus par Netatmo';
      if (it.k === 'car') { var nk = s.kwh * D.car.cfg.eff / D.car.cfg.kwh100 * 100; sub = !(D.car.byd && D.car.byd.on) ? 'Touche pour relier la voiture (compte BYD)' : kwh(s.kwh) + ' kWh · ≈ ' + fmt(nk, 0) + ' km électriques · ' + (D.car.src === 'byd' ? 'BYD' : 'Linky'); }
      if (it.k === 'water') sub = (s.any ? fmt(s.l, 0) + ' litres · ' + fmt(s.l / 1000, 2) + ' m³' : 'pas encore de relevé') + ' · compteur Quandify';
      if (it.k === 'gasfix') { sub = fmt(c.gasFixed, 2) + ' € par mois'; tag = 'div'; }
      if (it.k === 'elecfix') { sub = fmt(c.elecFixed || 0, 2) + ' € par mois' + (c.elecContract ? ' · ' + c.elecContract : ''); tag = 'div'; }
      if ((it.k === 'gasfix' || it.k === 'elecfix') && c.prev) sub += ' (avant le ' + c.prev.until.slice(6, 8) + '/' + c.prev.until.slice(4, 6) + ' : ' + fmt(it.k === 'gasfix' ? c.prev.gasFixed : c.prev.elecFixed, 2) + ' €)';
      var tag = it.k === 'gas' || it.k === 'gasfix' || it.k === 'elecfix' ? 'div' : 'button';
      return '<' + tag + ' class="row"' + (tag === 'div' ? '' : it.k === 'water' ? ' data-water' : it.k === 'other' || it.k === 'gasx' ? ' data-costappl' : it.k === 'car' ? ' data-carcost' : ' data-energy="' + it.k + '" data-ename="' + esc(it.name) + '"') + '><span class="ic" style="color:' + it.color + '">' + icon(it.icon) + '</span>' +
        '<span><b>' + esc(it.name) + '</b><small>' + esc(sub) + '</small><span class="cbar"><i style="width:' + (s.eur / mx * 100).toFixed(0) + '%;background:' + it.color + '"></i></span></span>' +
        '<span class="val mono">' + eur(s.eur) + '</span></' + tag + '>';
    }).join('') + '<div class="row ctot"><span><b>Total ' + esc(COST.tab === 'day' ? 'du jour' : COST.tab === 'week' ? 'de la semaine' : COST.tab === 'month' ? 'du mois' : 'de l’année') + '</b><small>' + esc(P.title) + ' · gaz ' + eur(gasE, 0) + ' · électricité ' + eur(elE, 0) + (D.water ? ' · eau ' + eur(waE, 0) : '') + '</small></span><span class="val mono">' + eur(total, total < 10 ? 2 : 0) + '</span></div></div>';
    // Jours les plus chers
    if (COST.tab === 'month' || COST.tab === 'year') {
      var top = P.days.filter(function (d) { return d <= ymdK(new Date()); }).map(function (d) { var e = 0, gh = 0; items.forEach(function (it) { var v = costSum(D, [d], it.k); e += v.eur; if (it.k === 'gas') gh = v.h; }); return { d: d, e: e, h: gh }; })
        .filter(function (x) { return x.e > 0; }).sort(function (a, b) { return b.e - a.e; }).slice(0, 4);
      if (top.length) h += '<div class="lbl">Les jours qui ont coûté le plus</div><div class="card2 flat cost-list">' + top.map(function (x) {
        var dt = new Date(+x.d.slice(0, 4), +x.d.slice(4, 6) - 1, +x.d.slice(6, 8));
        return '<div class="row"><span><b>' + esc(dt.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'short' })) + '</b><small>' + fmt(x.h, 1) + ' h de chauffe</small></span><span class="val mono">' + eur(x.e) + '</span></div>';
      }).join('') + '</div>';
    }
    // Réglages du calcul
    var st = function (f, label, sub, val, step) {
      return '<div class="row"><span><b>' + label + '</b><small>' + sub + '</small></span><span class="cset"><b class="mono">' + val + '</b><span class="stp2"><button data-costset="' + f + ':' + (-step) + '" aria-label="Moins">−</button><button data-costset="' + f + ':' + step + '" aria-label="Plus">+</button></span></span></div>';
    };
    // réglages et données de calcul : repliés par défaut (état gardé sur l'iPhone)
    h += '<details class="acc2 pacc cacc" data-pacc="costset"' + (PACC.costset ? ' open' : '') + '><summary><span class="ic">' + icon('gear') + '</span><span class="alr-t"><b>Réglages du calcul</b><small>Prix, abonnements, chaudière, budget, factures et Linky</small></span>' + icon('down') + '</summary><div class="pacc-b">' +
      '<div class="card2 flat cost-list">' +
      st('gasPrice', 'Prix du gaz', 'TTC, en €/kWh' + (c.gasBills && c.gasBills.length ? ' (d’après tes factures ✓)' : ''), fmt(c.gasPrice, 3), 0.005) +
      st('gasFixed', 'Abonnement gaz + taxes fixes', 'en € par mois', fmt(c.gasFixed || 0, 2) + ' €', 1) +
      st('kw', 'Puissance de la chaudière', 'Vaillant ecoTEC pro 286 (5 à 24 kW) · moyenne réelle ' + (c.kwSrc === 'compteur' ? 'calculée avec ton compteur ✓' : c.kwSrc === 'factures' ? 'calculée avec tes factures ✓' : 'quand elle chauffe'), fmt(c.kw, 1) + ' kW', 0.5) +
      st('elecPrice', 'Prix de l’électricité', 'TTC, en €/kWh' + (c.elecDays && Object.keys(c.elecDays).length ? ' (moyenne heures pleines/creuses d’après EDF ✓)' : ''), fmt(c.elecPrice, 3), 0.005) +
      st('elecFixed', 'Abonnement électricité', 'en € par mois', fmt(c.elecFixed || 0, 2) + ' €', 1) +
      (D.water ? st('waterPrice', 'Prix de l’eau', 'en €/m³ (abonnement et taxes compris)', fmt(c.waterPrice, 2) + ' €', 0.05) : '') +
      st('budget', 'Budget mensuel', 'gaz, électricité et eau', fmt(c.budget, 0) + ' €', 10) + '</div>';
    // Factures de gaz réelles
    var GB = c.gasBills || [];
    if (GB.length) {
      var bk = 0, be = 0; GB.forEach(function (b) { bk += b.kwh; be += b.ttc; });
      var d0 = GB[0].s, d1 = GB[GB.length - 1].e, dd = function (s) { return (+s.slice(6, 8)) + '/' + s.slice(4, 6) + '/' + s.slice(0, 4); };
      h += '<div class="lbl">Factures de gaz réelles</div><div class="card2 flat cost-list"><div class="row"><span><b>' + GB.length + ' mois facturés</b><small>du ' + dd(d0) + ' au ' + dd(d1) + ' · relevés sur ton espace client' + (c.billsAt ? ' le ' + new Date(c.billsAt).toLocaleDateString('fr-FR') : '') + '</small></span><span class="val mono">' + eur(be, 0) + '</span></div>' +
        '<div class="row"><span><b>' + fmt(bk, 0) + ' kWh de gaz</b><small>les jours de ces périodes sont recalés pour retomber exactement sur tes factures</small></span><span></span></div></div>';
    }
    // Électricité réelle (Linky)
    var EK = Object.keys(c.elecDays || {}).sort();
    if (EK.length) {
      var ek = 0, ee = 0; EK.forEach(function (d) { ek += c.elecDays[d][0]; ee += c.elecDays[d][1]; });
      var df = function (s) { return (+s.slice(6, 8)) + '/' + s.slice(4, 6) + '/' + s.slice(0, 4); };
      h += '<div class="lbl">Électricité réelle (compteur Linky)</div><div class="card2 flat cost-list"><div class="row"><span><b>' + EK.length + ' jours mesurés</b><small>du ' + df(EK[0]) + ' au ' + df(EK[EK.length - 1]) + ' · relevés sur ton espace EDF' + (c.elecAt ? ' le ' + new Date(c.elecAt).toLocaleDateString('fr-FR') : '') + '</small></span><span class="val mono">' + eur(ee, 0) + '</span></div>' +
        '<div class="row"><span><b>' + fmt(ek, 0) + ' kWh</b><small>ces jours-là, l’électricité est exacte ; les autres jours sont estimés et recalés sur le Linky (× ' + fmt(elecCal(D), 2) + ')</small></span><span></span></div></div>';
    }
    h += '</div></details>';
    // (relevé manuel de l'index gaz retiré : les relevés GRDF importés recalent maintenant le gaz)
    var since = ['pac', 'elec', 'sauna'].map(function (k) { return D.elec[k] && D.elec[k].since; }).filter(Boolean).sort()[0];
    h += '<p class="note-q">Estimation. Jours sans relevé : gaz = même jour l’an dernier, eau et prises = moyenne des jours mesurés ; l’année en cours est projetée jusqu’au 31 décembre. Gaz = heures de chauffe de la chaudière (Netatmo) × puissance × prix ; seul le chauffage est compté (pas l’eau chaude ni la cuisson). Électricité = kWh mesurés par les prises Smart Life × prix, plus une estimation des autres appareils (consommations moyennes, réglables)' +
      (since ? ', relevés depuis le ' + (+since.slice(6, 8)) + '/' + since.slice(4, 6) : '') + '.' + (D.water ? ' Eau = litres comptés par le Water Grip Quandify × prix du m³ (depuis son installation).' : '') + (D.gas && D.gas.err ? ' Netatmo n’a pas répondu, chiffres du gaz peut-être incomplets.' : '') + (D.water && D.water.err ? ' Quandify n’a pas répondu, chiffres de l’eau peut-être incomplets.' : '') + '</p>';
    // import du fichier GRDF (« Données facturantes » ou consommation quotidienne) téléchargé sur monespace.grdf.fr
    var GPn = (D.cfg.gasPer || []).length, GPl = GPn ? D.cfg.gasPer[GPn - 1].e : null;
    var dFr = function (k) { return k ? (+k.slice(6, 8)) + '/' + k.slice(4, 6) + '/' + k.slice(0, 4) : null; };
    var GDk = Object.keys(D.cfg.gasReal || {}).sort(), GDl = GDk.length ? GDk[GDk.length - 1] : null;
    var whenAt = function (t) { if (!t) return ''; var d = new Date(t); return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) + ' à ' + String(d.getHours()).padStart(2, '0') + 'h' + String(d.getMinutes()).padStart(2, '0'); };
    // électricité : rien à faire, le compteur Linky (Enedis) est lu automatiquement chaque jour
    h += '<div class="lbl">Relevés des compteurs</div><div class="en-card gasimp"><div><b>Électricité · compteur Linky</b><small>' + 'Mise à jour automatique chaque jour (Enedis)' + (D.cfg.linkyLast ? '<br>Dernier jour reçu : <b>' + esc(D.cfg.linkyLast) + '</b>' : '') + (D.cfg.linkySyncAt ? '<br>Dernière lecture le ' + whenAt(D.cfg.linkySyncAt) : '') + '</small></div><span class="pill2 ok">Auto</span></div>';
    var GL = null; try { GL = JSON.parse(store.get('maison.grdf') || 'null'); } catch (e) {}
    var GA = D.cfg.grdfAuto || !!(GL && GL.user), manBtns = '<div class="gi-b"><a class="act" href="https://monespace.grdf.fr/" target="_blank" rel="noopener">Ouvrir mon espace GRDF</a><label class="act">' + icon('down') + 'Importer le fichier<input type="file" id="gasfile" accept=".xlsx,.xls,.csv" hidden></label><label class="act">' + icon('cam') + 'Lire une capture<input type="file" id="gasshot" accept="image/*" hidden></label><button class="act" data-gasman>' + icon('pen') + 'Saisir à la main</button></div>';
    // compte perdu côté serveur (mémoire réécrite par une autre exécution) : l'iPhone le renvoie, au plus toutes les 2 min
    if (!D.cfg.grdfAuto && GL && GL.user && Date.now() - grdfResent > 120000) { grdfResent = Date.now(); api({ action: 'gas.account', user: GL.user, pass: GL.pass }).then(function () { if (COST) costLoad().catch(function () {}); }).catch(function () {}); }
    if (GA && !grdfEdit) {
      var gErr = D.cfg.grdfErr;
      h += '<div class="en-card gasimp grc"><div><b>Gaz · compteur GRDF</b><small>Mise à jour automatique chaque jour (espace GRDF)' + (GDl ? '<br>Dernier jour reçu : <b>' + dFr(GDl) + '</b>' : '') + (D.cfg.grdfSyncAt ? '<br>Dernière lecture le ' + whenAt(D.cfg.grdfSyncAt) : '') + (gErr ? '<br><span class="bad">GRDF répond : ' + esc(gErr) + '</span>' : '') + '</small></div><span class="pill2 ' + (gErr ? 'warn' : 'ok') + '">' + (gErr ? 'À vérifier' : 'Auto') + '</span>' +
        '<div class="gi-b"><button class="act" data-grdf-sync>' + icon('down') + 'Mettre à jour maintenant</button><button class="act" data-grdf-edit>' + icon('pen') + 'Changer le compte</button></div></div>' +
        '<details class="gi-more"><summary>Autres façons d’ajouter des relevés</summary><div class="en-card gasimp grc">' + manBtns + '</div></details>';
    } else {
      h += '<div class="en-card gasimp grc"><div><b>Relevés de gaz GRDF</b><small>' + (GDl ? 'Dernier jour relevé : <b>' + dFr(GDl) + '</b><br>' : '') + (GPn ? 'Relevés par quinzaine jusqu’au ' + dFr(GPl) + '<br>' : 'Aucun relevé importé<br>') + (D.cfg.gasAt ? 'Mis à jour le ' + whenAt(D.cfg.gasAt) : '') + '</small></div>' +
        '<form class="gr-form" data-grdf-form onsubmit="return false"><b>Mise à jour automatique</b><small>Indique le compte de ton espace GRDF : le serveur de la maison lira ta consommation chaque jour. Le mot de passe reste sur ton serveur et sur ton iPhone, il n’est jamais affiché ni publié.</small>' +
        '<input id="gr-user" type="email" name="username" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="Adresse e-mail du compte GRDF">' +
        '<input id="gr-pass" type="password" name="password" autocomplete="current-password" placeholder="Mot de passe GRDF">' +
        '<span class="gi-b"><button class="act on" data-grdf-save>Relier mon compte GRDF</button>' + (GA ? '<button class="act" data-grdf-cancel>Annuler</button>' : '') + '</span></form>' + manBtns + '</div>' +
        '<p class="note-q">Sans compte relié : une fois par mois, « Ouvrir mon espace GRDF », Ma consommation › télécharger « Données facturantes », ou faire une capture de la vue « Tableau » et « Lire une capture ». Puis revenir ici et « Importer le fichier » (dossier Téléchargements).</p>';
    }
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }
  // Écran « Autres appareils » : liste réglable, consommation et coût par an
  function renderCostAppl() {
    var D = COST && COST.data; if (!D) return;
    var c = D.cfg, tot = 0, totE = 0, totG = 0, rows = APPL.map(function (it) {
      var q = applQ(D, it), y = applYear(D, it) * q, pr = it.gas ? c.gasPrice : c.elecPrice; tot += y; if (it.gas) totG += y * pr; else totE += y * pr;
      return '<div class="row"><span><b>' + esc(it.name) + '</b>' + (it.sub ? '<small>' + esc(it.sub) + '</small>' : '') + '<small class="ay">' + (q ? fmt(y, 0) + ' kWh/an' + (it.gas ? ' de gaz' : '') + ' · ≈ ' + eur(y * pr, 0) + ' par an' : 'non compté') + '</small></span>' +
        '<span class="cset"><b class="mono">× ' + q + '</b><span class="stp2"><button data-applq="' + it.id + ':-1" aria-label="Moins">−</button><button data-applq="' + it.id + ':1" aria-label="Plus">+</button></span></span></div>';
    }).join('');
    var h = '<div class="sh-hd"><button class="back" data-costback>' + icon('down') + ' Énergie / Eau</button><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<h2 class="sh-t">Autres appareils</h2>' +
      '<div class="en-card cost-hero"><span class="est">≈ estimation</span><div class="appl-tot"><b class="mono">' + eur((totE + totG) / 12, 0) + '</b><small>par mois en moyenne · ≈ ' + eur(totE + totG, 0) + '/an (électricité ' + eur(totE, 0) + ', gaz ' + eur(totG, 0) + ')</small></div></div>' +
      '<div class="lbl">Ajuste le nombre de chaque appareil</div><div class="card2 flat cost-list appl">' + rows + '</div>' +
      (D.cfg.elecDays && Object.keys(D.cfg.elecDays).length ? '<p class="note-q">Les jours connus du compteur Linky, l’électricité est exacte. Pour les autres jours, cette liste est multipliée par ' + fmt(elecCal(D), 2) + ' pour coller au Linky.</p>' : '') + '<p class="note-q">Consommations moyennes d’appareils récents pour un foyer de 3 personnes. Les sèche-serviettes ne comptent que les jours où le chauffage a tourné (Netatmo) ; l’éclairage compte plus en hiver. Pas de ballon électrique : l’eau chaude vient de la chaudière gaz, que Netatmo ne compte que pour le chauffage. La piscine et le sauna sont mesurés à part.</p>';
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }

  // ---------- Écran Voiture : recharges repérées dans la courbe du Linky, coût, comparaison avec l'essence ----------
  var carEdit = false, carPer = 'm', carDet = false;
  // consommation électrique réelle, mesurée par le serveur sur les trajets 100 % électriques
  function carConsHTML(C, k) {
    var c = C.cons, ok = c && c.km >= 20, v = ok ? c.kwh / c.km * 100 : null;
    return '<div class="en-card car-cons"><b class="mono">' + (ok ? fmt(v, 1) + ' kWh/100 km' : '— kWh/100 km') + '</b>' +
      '<small>' + (ok ? 'Consommation électrique réelle, mesurée sur ' + fmt(c.km, 0) + ' km de trajets 100 % électriques.' : 'Consommation électrique réelle : elle se mesure sur tes trajets 100 % électriques (batterie qui baisse, compteur qui monte, essence qui ne bouge pas)' + (c && c.km ? ' · ' + fmt(c.km, 0) + ' km mesurés, il en faut 20.' : '.')) + '</small>' +
      '<small>Réglage utilisé pour les calculs : ' + fmt(k.kwh100, 1) + ' kWh/100 km' + (ok && Math.abs(v - k.kwh100) >= 0.2 && v >= 8 && v <= 40 ? ' · <button class="linkbtn" data-carcons="' + (Math.round(v * 10) / 10) + '">utiliser la valeur mesurée</button>' : '') + '</small></div>';
  }
  function renderCar() {
    var D = COST && COST.data, C = D && D.car; if (!C) return;
    var c = D.cfg, k = C.cfg, pr = c.elecPrice, now = new Date(), mk = String(now.getFullYear()) + String(now.getMonth() + 1).padStart(2, '0');
    var all = C.sessions.filter(function (x) { return !x.skip; }), mon = all.filter(function (x) { return x.d.slice(0, 6) === mk; });
    var sum = function (L) { var t = 0; L.forEach(function (x) { t += x.kwh; }); return t; };
    var mK = sum(mon), mKm = mK * k.eff / k.kwh100 * 100, mE = mK * pr, mFuel = mKm / 100 * k.l100 * k.fuel;
    var h = '<div class="sh-hd"><button class="back" data-costback>' + icon('down') + ' Énergie / Eau</button><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<h2 class="sh-t">Voiture</h2>';
    // compte BYD : formulaire (pas encore relié, ou changement) ; sinon état en direct de la voiture
    var BY = C.byd || {};
    if (!BY.on || carEdit) {
      h += '<form class="gr-form" onsubmit="return false"><b>Relier la voiture (compte BYD)</b><small>Indique le compte BYD à qui tu as partagé la voiture (pas ton compte principal, sinon ton appli BYD serait déconnectée). Le relais de la Freebox lira la recharge et la batterie toutes les 5 à 15 min. Le mot de passe reste sur ton serveur, il n’est jamais affiché ni publié.</small>' +
        '<input id="byd-user" type="email" name="username" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="Adresse e-mail du compte BYD">' +
        '<input id="byd-pass" type="password" name="password" autocomplete="current-password" maxlength="21" placeholder="Mot de passe BYD (21 caractères au plus)">' +
        '<span class="gi-b"><button class="act on" data-byd-save>Relier la voiture</button>' + (BY.on ? '<button class="act" data-byd-cancel>Annuler</button>' : '') + '</span></form>';
    } else {
      var LV = C.live, ch = LV && LV.ch, rt = LV && LV.rt, ago = LV && LV.at ? Math.round((Date.now() - LV.at) / 60000) : null;
      if (!LV) h += '<div class="en-card"><b>Compte BYD relié (' + esc(BY.user || '') + ')</b><p class="muted">' + (BY.err ? 'BYD répond : ' + esc(BY.err) : 'En attente des premières données de la voiture (le relais s’installe, jusqu’à 30 min).') + '</p><button class="act" data-byd-edit>Changer le compte</button></div>';
      else {
        var on = ch && Number(ch.state) === 1, soc = ch && ch.soc != null ? ch.soc : rt && rt.soc;
        // BYD donne le temps restant (heures, minutes) : heure de fin = relevé + temps restant
        var fin = null;
        if (ch && ch.fullH != null && ch.fullH >= 0) { var fe = new Date(LV.at + (ch.fullH * 60 + (ch.fullM || 0)) * 60000); fin = ch.fullH + 'h' + String(ch.fullM || 0).padStart(2, '0') + ', pleine vers ' + String(fe.getHours()).padStart(2, '0') + 'h' + String(fe.getMinutes()).padStart(2, '0'); }
        // autonomie électrique : celle de BYD si elle est donnée, sinon batterie × autonomie pleine (80 km)
        var evKm = rt && rt.evKm != null && rt.evKm > 0 ? rt.evKm : soc != null ? soc / 100 * (C.cfg.fullKm || 80) : null;
        h += '<div class="en-card car-live"><div class="car-soc"><div class="car-big"><b class="mono">' + (evKm != null ? (rt && rt.evKm ? '' : '≈ ') + fmt(evKm, 0) + ' km' : '—') + '</b>' +
          (soc != null ? '<span class="car-pct' + (soc <= 20 ? ' low' : soc <= 40 ? ' mid' : '') + '"><i style="width:' + Math.max(4, Math.min(100, soc)) + '%"></i><b class="mono">' + fmt(soc, 0) + ' %</b></span>' : '') + '</div><small>en électrique' + (rt && rt.evKm && soc != null ? ' selon BYD (hiver, chauffage, réserve) · ≈ ' + fmt(soc / 100 * (C.cfg.fullKm || 80), 0) + ' km sur la base de 80 km pleine' : '') + '</small><small>' + (rt && rt.fuel != null ? 'essence ' + fmt(rt.fuel, 0) + ' %' : '') + (rt && rt.km != null ? ' · autonomie totale ' + fmt(rt.km, 0) + ' km' : '') + '</small>' + (rt && rt.odo != null ? '<small>Compteur : ' + fmt(rt.odo, 0) + ' km</small>' : '') + '</div>' +
          (soc != null ? '<div class="car-kwh"><span class="car-kbar"><i style="width:' + Math.max(2, Math.min(100, soc)) + '%"></i></span><span class="mono"><b>' + fmt(soc / 100 * (C.batt || 18.3), 1) + '</b> / ' + fmt(C.batt || 18.3, 1) + ' kWh</span></div><small>Batterie électrique : <b>' + fmt(C.batt || 18.3, 1) + ' kWh</b> (Seal U DM-i, 80 km en électrique)</small>' : '') +
          '<small class="muted">Relevé BYD ' + (ago == null ? '' : ago < 1 ? 'à l’instant' : 'il y a ' + ago + ' min') + (LV.err ? ' · ' + esc(LV.err) : '') + '</small> <button class="linkbtn" data-byd-edit>Compte BYD</button></div>';
      }
    }
    // entretien : tous les ans ou 15 000 km
    var SV = C.svc;
    if (SV) {
      var dd = SV.dueDate, dtx = dd.slice(6, 8) + '/' + dd.slice(4, 6) + '/' + dd.slice(0, 4), soon = SV.days <= 30 || (SV.km != null && SV.km <= 1000);
      h += '<div class="en-card car-svc' + (soon ? ' warnc' : '') + '"><b>🔧 Prochain entretien</b><small>Encore <b>' + (SV.km != null ? fmt(Math.max(0, SV.km), 0) + ' km' : '…') + '</b> ou jusqu’au <b>' + dtx + '</b> (' + Math.max(0, SV.days) + ' jours) : le premier atteint.</small><small>Entretien à ' + fmt(SV.dueKm, 0) + ' km au compteur ou le ' + dtx + ', puis tous les 15 000 km ou tous les ans.</small><button class="act" data-car-svc data-confirm><span>Entretien fait</span></button></div>';
    }
    // État : recharge en cours (barre de batterie, puissance, heure de fin) ou « Pas en charge » avec la dernière recharge
    var LV2 = C.live, ch2 = LV2 && LV2.ch, cur = all.filter(function (x) { return x.live; })[0], last = all.filter(function (x) { return !x.live; }).slice(-1)[0];
    var on2 = ch2 && Number(ch2.state) === 1, soc2 = ch2 && ch2.soc != null ? ch2.soc : LV2 && LV2.rt && LV2.rt.soc;
    var hm2 = function (t) { var q = new Date(t); return String(q.getHours()).padStart(2, '0') + 'h' + String(q.getMinutes()).padStart(2, '0'); };
    if (LV2 && on2) {
      var rem = ch2.fullH != null && ch2.fullH >= 0 ? ch2.fullH * 60 + (ch2.fullM || 0) : null;
      h += '<div class="en-card car-on"><span class="car-pill">⚡ RECHARGE EN COURS</span><div class="car-on-t"><b class="mono">' + (soc2 != null ? fmt(soc2, 0) + ' %' : '—') + '</b><small>' + (ch2.kw ? fmt(ch2.kw, 1) + ' kW' : '') + (cur ? ' · depuis ' + cur.from : '') + '</small></div>' +
        '<div class="car-bar"><i style="width:' + Math.max(2, Math.min(100, soc2 || 0)) + '%"></i></div>' +
        '<small class="muted">' + (rem != null ? 'Pleine vers <b>' + hm2(LV2.at + rem * 60000) + '</b> (encore ' + Math.floor(rem / 60) + 'h' + String(rem % 60).padStart(2, '0') + ')' : 'En charge') + (cur ? ' · déjà ' + kwh(cur.kwh) + ' kWh · ' + eur(cur.kwh * pr, 2) : '') + '</small></div>';
    } else if (LV2) {
      h += '<div class="en-card car-idle"><span class="car-plug">🔌</span><span><b>Pas en charge</b><small class="muted">' + (soc2 != null ? 'Batterie ' + fmt(soc2, 0) + ' %' : '') + (last ? ' · dernière recharge finie le ' + esc(new Date(+last.d.slice(0, 4), +last.d.slice(4, 6) - 1, +last.d.slice(6, 8)).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })) + ' à ' + last.to + ' (' + kwh(last.kwh) + ' kWh · ' + eur(last.kwh * pr, 2) + ')' : '') + '</small></span></div>';
    }
    // période : 7 derniers jours, mois (le précédent tant que le mois en cours est vide), 12 derniers mois
    var ymd = function (q) { return String(q.getFullYear()) + String(q.getMonth() + 1).padStart(2, '0') + String(q.getDate()).padStart(2, '0'); };
    var per = carPer, L = [], bars = [], ttl = '', ax = [];
    if (per === 'w') {
      for (var di = 6; di >= 0; di--) { var q = new Date(now); q.setDate(q.getDate() - di); var dk = ymd(q); bars.push({ k: dk, v: sum(all.filter(function (x) { return x.d === dk; })) }); }
      L = all.filter(function (x) { return x.d >= bars[0].k; }); ttl = '7 derniers jours'; ax = ['J-6', '', '', '', '', '', 'Auj.'];
    } else if (per === 'y') {
      for (var mi = 11; mi >= 0; mi--) { var q2 = new Date(now.getFullYear(), now.getMonth() - mi, 1), m2 = ymd(q2).slice(0, 6); bars.push({ k: m2, v: sum(all.filter(function (x) { return x.d.slice(0, 6) === m2; })) }); }
      L = all.filter(function (x) { return x.d.slice(0, 6) >= bars[0].k; }); ttl = '12 derniers mois';
      ax = bars.map(function (b, n) { return n % 3 === 0 || n === 11 ? new Date(+b.k.slice(0, 4), +b.k.slice(4, 6) - 1, 1).toLocaleDateString('fr-FR', { month: 'short' }) : ''; });
    } else {
      var mref = new Date(now.getFullYear(), now.getMonth(), 1), mk2 = mk;
      if (sum(mon) < 0.5) { var pv = new Date(now.getFullYear(), now.getMonth() - 1, 1), pk = ymd(pv).slice(0, 6); if (all.some(function (x) { return x.d.slice(0, 6) === pk; })) { mref = pv; mk2 = pk; } }
      var nd = new Date(mref.getFullYear(), mref.getMonth() + 1, 0).getDate();
      for (var dd2 = 1; dd2 <= nd; dd2++) { var dk2 = mk2 + String(dd2).padStart(2, '0'); bars.push({ k: dk2, v: sum(all.filter(function (x) { return x.d === dk2; })) }); }
      L = all.filter(function (x) { return x.d.slice(0, 6) === mk2; }); ttl = mref.toLocaleDateString('fr-FR', { month: 'long', year: mk2 === mk ? undefined : 'numeric' });
      ax = bars.map(function (b, n) { return n === 0 || n === 14 || n === nd - 1 ? String(n + 1) : ''; });
    }
    var pK = sum(L), pKm = pK * k.eff / k.kwh100 * 100, pE = pK * pr, pF = pKm / 100 * k.l100 * k.fuel, mx = Math.max.apply(null, bars.map(function (b) { return b.v; }).concat([0.1]));
    h += '<div class="seg3 car-seg">' + [['w', 'Semaine'], ['m', 'Mois'], ['y', 'Année']].map(function (p2) { return '<button class="' + (per === p2[0] ? 'on' : '') + '" data-carper="' + p2[0] + '">' + p2[1] + '</button>'; }).join('') + '</div>' +
      '<div class="car-tiles">' +
      '<div class="en-card"><b class="mono">' + eur(pE, 2) + '</b><small>coût de l’électricité</small></div>' +
      '<div class="en-card"><b class="mono ' + (pF >= pE ? 'ok' : '') + '">' + eur(Math.abs(pF - pE), 2) + '</b><small>' + (pF >= pE ? 'économisés' : 'de plus') + ' / essence</small></div>' +
      '<div class="en-card"><b class="mono">' + kwh(pK) + ' kWh</b><small>' + L.length + ' recharge' + (L.length > 1 ? 's' : '') + '</small></div>' +
      '<div class="en-card"><b class="mono">≈ ' + fmt(pKm, 0) + ' km</b><small>en électrique</small></div>' + carConsHTML(C, k) + '</div>' +
      '<div class="en-card car-chart"><small class="muted">kWh rechargés par ' + (per === 'y' ? 'mois' : 'jour') + ' · ' + esc(ttl) + '</small><div class="car-bars">' +
      bars.map(function (b) { return '<i class="' + (b.v ? '' : 'z') + '" style="height:' + (b.v ? Math.max(4, b.v / mx * 100) : 3) + (b.v ? '%' : 'px') + '" title="' + kwh(b.v) + ' kWh"></i>'; }).join('') + '</div>' +
      '<div class="car-ax">' + ax.map(function (a) { return '<span>' + esc(a) + '</span>'; }).join('') + '</div>' +
      '<small class="muted">Soit ' + eur(k.kwh100 / k.eff * pr, 2) + ' aux 100 km en électrique, contre ' + eur(k.l100 * k.fuel, 2) + ' en essence (' + fmt(k.l100, 1) + ' L/100 à ' + fmt(k.fuel, 2) + ' €).</small></div>';
    // détail des recharges : replié
    h += '<details class="acc2 car-det"' + (carDet ? ' open' : '') + ' data-cardet><summary><span>Détail des recharges</span><span class="cnt">' + C.sessions.length + '</span>' + icon('down') + '</summary><div class="cost-list">' + (C.sessions.length ? C.sessions.slice().reverse().map(function (x) {
      var dt = new Date(+x.d.slice(0, 4), +x.d.slice(4, 6) - 1, +x.d.slice(6, 8)).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
      return '<div class="row' + (x.skip ? ' car-skip' : '') + '"><span class="ic">' + icon('car') + '</span><span><b>' + esc(dt) + ' · ' + x.from + ' → ' + x.to + '</b><small>' + (x.skip ? 'pas la voiture : non comptée' : kwh(x.kwh) + ' kWh · ' + eur(x.kwh * pr, 2) + ' · ' + fmt(x.h, 1) + ' h' + (x.soc0 != null && x.soc1 != null ? ' · batterie ' + fmt(x.soc0, 0) + ' → ' + fmt(x.soc1, 0) + ' %' : '')) + '</small></span>' +
        (C.src === 'byd' ? '' : '<button class="act" data-carskip="' + x.d + '|' + x.from + '">' + (x.skip ? 'Compter' : 'Pas la voiture') + '</button>') + '</div>';
    }).join('') : '<p class="muted" style="padding:12px">Aucune recharge repérée pour l’instant.</p>') + '</div></details>';
    h += '<div class="lbl">Réglages</div><div class="card2 flat cost-list appl">' + [['kwh100', 'Consommation électrique', ' kWh/100 km', 0.2, 1], ['l100', 'Consommation en mode essence', ' L/100 km', 0.1, 1], ['fuel', 'Prix de l’essence', ' €/L', 0.01, 2]].map(function (r) {
      return '<div class="row"><span><b>' + r[1] + '</b><small>pour la comparaison</small></span><span class="cset"><b class="mono">' + fmt(k[r[0]], r[4]) + r[2] + '</b><span class="stp2"><button data-carcfg="' + r[0] + ':-' + r[3] + '" aria-label="Moins">−</button><button data-carcfg="' + r[0] + ':' + r[3] + '" aria-label="Plus">+</button></span></span></div>';
    }).join('') + '</div>';
    if (C.src === 'byd') h += '<p class="note-q">Recharges lues directement chez BYD (puissance de charge × durée), comptées à ' + fmt(pr, 3) + ' €/kWh.</p>';
    else h += '<p class="note-q">Le compteur Linky envoie sa courbe le lendemain : une recharge apparaît donc le jour suivant. Une recharge = au moins 2 h de suite avec environ 1,6 kW de plus que le reste de la maison (chargeur BYD 8 A sur prise). Si une ligne n’est pas une recharge (four, machines…), touche « Pas la voiture ». Prix de l’électricité : ' + fmt(pr, 3) + ' €/kWh ; ' + Math.round((1 - k.eff) * 100) + ' % de pertes de charge comptées.</p>';
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }

  // ---------- Écran Eau : consommation (litres, m³, €) par heure, jour, mois ----------
  var WAT = null; // { tab, off, data (réponse « cost »), hours: { AAAAMMJJ: {h: litres} } }
  var FOYER = 3, EAU_FR = 145; // personnes au foyer ; moyenne française en litres par personne et par jour
  function openWater() {
    var cached = (COST && COST.data) || null; if (!cached) { try { cached = JSON.parse(localStorage.getItem('maison-cost') || 'null'); } catch (e) {} }
    WAT = { tab: 'day', off: 0, data: cached, hours: {} };
    sheet.scrollTop = 0; openSheet('water');
    api({ action: 'cost' }).then(function (j) { if (!WAT) return; WAT.data = j; try { localStorage.setItem('maison-cost', JSON.stringify(j)); } catch (e) {} if (sheet.dataset.view === 'water') renderWater(); }).catch(function () {});
    waterHours(ymdK(new Date()));
  }
  function waterHours(dk) {
    if (!WAT) return;
    var today = ymdK(new Date()), wc = pcGet('wh', 0), wh = wc ? wc.v : {};
    // jours passés gardés sur l'iPhone ; aujourd'hui affiché depuis le cache puis relu (au plus toutes les 3 min)
    if (!WAT.hours[dk] && wh[dk]) WAT.hours[dk] = { h: wh[dk].h, at: wh[dk].at };
    var cur = WAT.hours[dk];
    if (cur && (cur.loading || (cur.h && (dk !== today || Date.now() - (cur.at || 0) < 180000)))) return;
    WAT.hours[dk] = { loading: true, h: cur && cur.h, at: cur && cur.at };
    api({ action: 'water.hours', day: dk }).then(function (j) {
      if (!WAT) return; WAT.hours[dk] = { h: j.hours, at: Date.now() };
      var keep = {}; Object.keys(wh).sort().slice(-20).forEach(function (d) { keep[d] = wh[d]; }); keep[dk] = { h: j.hours, at: Date.now() }; pcSet('wh', keep);
      if (sheet.dataset.view === 'water') renderWater();
    })
      .catch(function () { if (WAT) WAT.hours[dk] = { error: true }; if (sheet.dataset.view === 'water') renderWater(); });
  }
  // À quelle heure on consomme : moyenne par heure sur la période (jours complets), demandée au serveur et gardée par période
  var WPROF = {};
  function waterProfile(from, to) {
    var k = from + '-' + to, c = WPROF[k];
    if (!c) { var sv = pcGet('wprof', 0); if (sv && sv.v && sv.v[k]) c = WPROF[k] = sv.v[k]; }
    if (c && (c.loading || Date.now() - (c.at || 0) < (c.partial ? 3000 : 3600000))) return c;
    WPROF[k] = { loading: true, avg: c && c.avg, days: c && c.days, at: c && c.at };
    api({ action: 'water.profile', from: from, to: to }).then(function (j) {
      WPROF[k] = { avg: j.avg, days: j.days, partial: j.partial, at: Date.now() };
      var sv2 = (pcGet('wprof', 0) || {}).v || {}; sv2[k] = WPROF[k]; var ks = Object.keys(sv2); ks.slice(0, Math.max(0, ks.length - 12)).forEach(function (q) { delete sv2[q]; }); pcSet('wprof', sv2);
      if (sheet.dataset.view === 'water') renderWater();
      if (j.partial) setTimeout(function () { if (sheet.dataset.view === 'water') renderWater(); }, 3000);
    }).catch(function () { WPROF[k] = { error: true, at: Date.now(), avg: c && c.avg, days: c && c.days }; });
    return WPROF[k];
  }
  function waterProfileHTML(P) {
    if (!P || !P.days.length) return '';
    var c = waterProfile(P.days[0], P.days[P.days.length - 1]);
    var hd = '<div class="lbl">À quelle heure on consomme</div><div class="card2 en-card wprof">';
    if (!c || !c.avg) return hd + '<p class="muted">' + (c && c.error ? 'Compteur injoignable pour le moment.' : 'Lecture heure par heure…') + '</p></div>';
    if (!c.days) return hd + '<p class="muted">Pas encore de journée complète mesurée sur cette période.</p></div>';
    var a = c.avg, tot = a.reduce(function (x, y) { return x + y; }, 0), best = 0;
    a.forEach(function (v, i) { if (v > a[best]) best = i; });
    var lab = {}; [0, 6, 12, 18, 23].forEach(function (i) { lab[i] = String(i).padStart(2, '0') + 'h'; });
    var part = function (i0, i1) { var x = 0; for (var i = i0; i < i1; i++) x += a[i]; return tot ? Math.round(x / tot * 100) : 0; };
    var parts = [['Nuit', '0h – 6h', part(0, 6)], ['Matin', '6h – 12h', part(6, 12)], ['Après-midi', '12h – 18h', part(12, 18)], ['Soir', '18h – 24h', part(18, 24)]];
    return hd + '<div class="w-sum"><b>' + String(best).padStart(2, '0') + 'h – ' + String((best + 1) % 24).padStart(2, '0') + 'h</b><span class="mono">≈ ' + fmt(a[best], 0) + ' L par jour</span></div>' +
      bars(a, lab, best).replace(/ kWh<\/title>/g, ' L</title>') +
      '<div class="wp-parts">' + parts.map(function (p) { return '<div><small>' + p[0] + '</small><b class="mono">' + p[2] + ' %</b><span>' + p[1] + '</span></div>'; }).join('') + '</div>' +
      '<p class="w-hint">Moyenne par heure sur ' + c.days + ' jour' + (c.days > 1 ? 's' : '') + ' complet' + (c.days > 1 ? 's' : '') + (c.partial ? ' (lecture en cours…)' : '') + '</p></div>';
  }
  function litres(v) { return v == null ? '—' : v >= 1000 ? fmt(v / 1000, 2) + ' m³' : fmt(v, 0) + ' L'; }
  function renderWater() {
    if (!WAT) return;
    var D = WAT.data, price = D && D.cfg ? D.cfg.waterPrice || 5.13 : 5.13, days = D && D.water ? D.water.days : {};
    var h = '<div class="sh-hd"><h2>Eau</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    h += '<div class="en-tabs c6">' + [['day', 'Jour'], ['week', 'Semaine'], ['month', 'Mois'], ['quarter', '3 mois'], ['half', '6 mois'], ['year', 'Année']].map(function (t) {
      return '<button class="' + (WAT.tab === t[0] ? 'on' : '') + '" data-wtab="' + t[0] + '">' + t[1] + '</button>'; }).join('') + '</div>';
    if (!D) { sheet.innerHTML = '<div class="sh-in">' + h + '<p class="muted">Lecture du compteur…</p></div>'; return; }
    var P = costPeriod(WAT.tab, WAT.off), vals = [], labels = {}, total = 0, any = false, hi = -1, today = ymdK(new Date());
    if (WAT.tab === 'day') {
      var dk = P.days[0], H = WAT.hours[dk]; waterHours(dk);
      for (var i = 0; i < 24; i++) { var v = H && H.h ? (H.h[i] != null ? H.h[i] : (dk === today && i > new Date().getHours() ? null : 0)) : null; vals.push(v); if (v != null) { total += v; any = true; } }
      [0, 6, 12, 18, 23].forEach(function (i) { labels[i] = String(i).padStart(2, '0') + 'h'; });
      if (dk === today) hi = new Date().getHours();
      if (days[dk] != null && (!H || !H.h)) { total = days[dk]; any = true; }
    } else {
      P.groups.forEach(function (g, i) { var s = null; g.days.forEach(function (d) { if (days[d] != null) s = (s || 0) + days[d]; }); vals.push(s); if (s != null) { total += s; any = true; } if (g.label) labels[i] = g.label; });
      if (WAT.off === 0) { hi = vals.length - 1; while (hi > 0 && P.groups[hi] && !P.groups[hi].days.length) hi--; }
      if (WAT.tab === 'year') hi = WAT.off === 0 ? new Date().getMonth() : -1;
    }
    // barre touchée : sa date (ou son heure) et sa consommation
    var selTxt = '';
    if (WAT.sel != null && WAT.sel < vals.length) {
      var si = WAT.sel, sv = vals[si], sl;
      if (WAT.tab === 'day') sl = String(si).padStart(2, '0') + 'h – ' + String((si + 1) % 24).padStart(2, '0') + 'h';
      else {
        var g0 = P.groups[si], d0 = g0.days[0], dd0 = new Date(+d0.slice(0, 4), +d0.slice(4, 6) - 1, +d0.slice(6, 8));
        sl = !d0 ? '' : WAT.tab === 'year' || WAT.tab === 'half' ? dd0.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }) : WAT.tab === 'quarter' ? 'Semaine du ' + dd0.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' }) : dd0.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
      }
      hi = si;
      selTxt = '<div class="w-sel"><span>' + esc(sl.charAt(0).toUpperCase() + sl.slice(1)) + '</span><b class="mono">' + (sv == null ? 'pas de mesure' : litres(sv) + ' · ' + eur(sv / 1000 * price, 2)) + '</b></div>';
    }
    // moyenne par jour sur les journées complètes (aujourd'hui n'est pas fini) ; s'il n'y en a pas, on prend ce qu'on a
    var cd = P.days.filter(function (d) { return days[d] != null && d !== today; }), cl = 0; cd.forEach(function (d) { cl += days[d]; });
    var perDay = WAT.tab === 'day' ? total : cd.length ? cl / cd.length : total;
    h += '<div class="en-card wat"><div class="en-period"><button data-wstep="-1" aria-label="Période précédente">' + icon('down') + '</button><span>' + esc(P.title.charAt(0).toUpperCase() + P.title.slice(1)) + '</span>' +
      '<button data-wstep="1" aria-label="Période suivante"' + (WAT.off >= 0 ? ' disabled' : '') + '>' + icon('down') + '</button></div>' +
      '<div class="w-sum"><b class="mono">' + (any ? litres(total) : '—') + '</b><span class="mono">' + (any ? eur(total / 1000 * price, total / 1000 * price < 10 ? 2 : 0) : '') + '</span></div>' +
      bars(vals, labels, hi).replace(/ kWh<\/title>/g, ' L</title>') + (selTxt || '<p class="w-hint">Touche une barre pour voir le détail</p>') + '</div>';
    h += '<div class="cost-k w3">' +
      '<div><i style="background:#38BDF8"></i><small>Volume</small><b class="mono">' + (any ? fmt(total / 1000, total < 10000 ? 2 : 1) : '—') + '</b><span>m³</span></div>' +
      '<div><i style="background:#38BDF8"></i><small>Coût</small><b class="mono">' + (any ? eur(total / 1000 * price, 2) : '—') + '</b><span>à ' + fmt(price, 2) + ' €/m³</span></div>' +
      '<div><i style="background:var(--mu)"></i><small>Par personne</small><b class="mono">' + (any ? fmt(perDay / FOYER, 0) : '—') + '</b><span>' + (WAT.tab === 'day' ? 'litres ce jour-là' : 'litres / jour') + '</span></div></div>';
    h += waterProfileHTML(WAT.tab === 'day' ? null : P);
    if (WAT.tab !== 'day' && any) {
      var mx = -1, mk = ''; P.days.forEach(function (d) { if (days[d] != null && days[d] > mx) { mx = days[d]; mk = d; } });
      if (mk) { var dt = new Date(+mk.slice(0, 4), +mk.slice(4, 6) - 1, +mk.slice(6, 8)); h += '<div class="card2 flat cost-list"><div class="row"><span><b>Jour le plus gourmand</b><small>' + esc(dt.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })) + '</small></span><span class="val mono">' + litres(mx) + '</span></div>' +
        '<div class="row"><span><b>Moyenne par jour</b><small>pour toute la maison</small></span><span class="val mono">' + litres(perDay) + '</span></div>' +
        (WAT.tab === 'year' ? '<div class="row"><span><b>Projection sur l’année</b><small>moyenne des jours mesurés × 365 · ≈ ' + eur(perDay * 365 / 1000 * price, 0) + '</small></span><span class="val mono">' + litres(perDay * 365) + '</span></div>' : '') + '</div>'; }
    }
    // Comparaison avec la moyenne française (sur des journées complètes)
    var fullDays = P.days.filter(function (d) { return days[d] != null && d !== today; }), fl = 0;
    fullDays.forEach(function (d) { fl += days[d]; });
    if (fullDays.length) {
      var you = fl / fullDays.length / FOYER, pct = Math.round((1 - you / EAU_FR) * 100), mxv = Math.max(you, EAU_FR);
      var yYou = you * FOYER * 365 / 1000, yFr = EAU_FR * FOYER * 365 / 1000;
      h += '<div class="lbl">Comparé à la moyenne française</div><div class="card2 wcmp">' +
        '<div class="wc-row"><span>Vous</span><span class="wc-bar"><i style="width:' + (you / mxv * 100).toFixed(0) + '%"></i></span><b class="mono">' + fmt(you, 0) + ' L</b></div>' +
        '<div class="wc-row fr"><span>France</span><span class="wc-bar"><i style="width:' + (EAU_FR / mxv * 100).toFixed(0) + '%"></i></span><b class="mono">' + EAU_FR + ' L</b></div>' +
        '<p class="wc-msg ' + (pct >= 0 ? 'good' : 'bad') + '">' + (pct >= 0 ? 'Vous consommez <b>' + pct + ' % de moins</b> que la moyenne' : 'Vous consommez <b>' + (-pct) + ' % de plus</b> que la moyenne') + ' (litres par personne et par jour' + (fullDays.length > 1 ? ', moyenne sur ' + fullDays.length + ' jours' : '') + ').</p>' +
        '<div class="wc-year"><div><small>Vous, sur un an</small><b class="mono">' + fmt(yYou, 0) + ' m³</b><span>≈ ' + eur(yYou * price, 0) + '</span></div>' +
        '<div><small>Foyer moyen de ' + FOYER + '</small><b class="mono">' + fmt(yFr, 0) + ' m³</b><span>≈ ' + eur(yFr * price, 0) + '</span></div>' +
        '<div class="' + (yFr > yYou ? 'good' : 'bad') + '"><small>' + (yFr > yYou ? 'Économie' : 'En plus') + '</small><b class="mono">' + eur(Math.abs(yFr - yYou) * price, 0) + '</b><span>par an</span></div></div></div>';
    }
    if (WAT.tab === 'day' && WAT.hours[P.days[0]] && WAT.hours[P.days[0]].loading) h += '<p class="muted">Lecture heure par heure…</p>';
    h += '<p class="note-q">Mesuré par le compteur Quandify (Water Grip). Foyer de 3 personnes. Moyenne française : environ 145 litres par personne et par jour (douche, toilettes, linge, vaisselle, cuisine, ménage, jardin). La comparaison n’utilise que des journées complètes. Le prix du m³ se règle dans Énergie / Eau › Réglages du calcul.</p>' +
      '<p class="note-q">Si le compteur passe hors ligne (coupure du Wi-Fi) : appuie une fois sur le bouton du Water Grip, attends que la lumière devienne verte, et il se reconnecte tout seul.</p>';
    var keep = sheet.scrollTop; sheet.innerHTML = '<div class="sh-in">' + h + '</div>'; sheet.scrollTop = keep;
  }
  function stepEnergy(dir) {
    if (!ENG) return;
    if (ENG.tab === 'day') { var d = new Date(+ENG.day.slice(0, 4), +ENG.day.slice(4, 6) - 1, +ENG.day.slice(6, 8) + dir); if (d > new Date()) return; ENG.day = ymdK(d); }
    else if (ENG.tab === 'month') { var m = new Date(+ENG.month.slice(0, 4), +ENG.month.slice(4, 6) - 1 + dir, 1); if (m > new Date()) return; ENG.month = ymdK(m).slice(0, 6); }
    else { var y = +ENG.year + dir; if (y > new Date().getFullYear()) return; ENG.year = String(y); }
    renderEnergy();
  }

  function playEvent(id) {
    var e = ((CAMS && CAMS.events) || []).filter(function (x) { return x.id === id; })[0]; if (!e || !e.video) return;
    var lbl = (EV[e.type] || 'Événement') + ' · ' + new Date(e.time * 1000).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    // basse définition d'abord (démarre bien plus vite), bouton « Passer en HD »
    var alt = { url: e.video.replace('/files/high/', '/files/low/'), urlHd: /[/]files[/]high[/]/.test(e.video) ? e.video : null };
    var go = function () {
      var m = RELAY && RELAY.url && presMatch(e.time);
      // le clip déposé sur la Freebox (lu en ~1 s) ; sinon celui de la carte SD de la caméra
      var pl = m ? { url: relayUrl(m.url), relay: true, alt: alt, hdOk: false, label: lbl, key: e.id }
        : { url: alt.url, urlHd: alt.urlHd, hd: false, hdOk: !!alt.urlHd, label: lbl, key: e.id };
      if (!REC || REC.cam !== e.camera) return openRec(e.camera, pl);
      REC.play = pl; sheet.scrollTop = 0; renderRec();
    };
    if (RELAY && RELAY.url && !presMatch(e.time)) {
      var day = ymd(new Date(e.time * 1000));
      relayJson('/api/presence?date=' + day).then(function (j) { presStore(day, j.clips); }).catch(function () {}).then(go);
    } else go();
  }
  var EV = { human: 'Personne', vehicle: 'Véhicule', animal: 'Animal', movement: 'Mouvement', outdoor: 'Mouvement', person: 'Personne' };
  function renderCams() {
    var h = '<div class="sh-hd"><h2>Caméras</h2><button class="close" data-close aria-label="Fermer">×</button></div>';
    var cams = allCams();
    h += cams.map(camCardHTML).join('');
    if (!CAMS || !IM) h += '<p class="muted">Chargement des caméras…</p>';
    if (IM && IM.error) h += '<p class="muted">' + (IM.quota ? 'Caméras Imou en pause : le nombre d’appels gratuits du mois chez Imou est atteint. Elles reviennent le 1er du mois ; les vidéos enregistrées sur la Freebox restent visibles.' : 'Caméras Imou indisponibles pour le moment.') + '</p>';
    h += '<p class="note-q">Direct Imou en HD. Touche « HD » pendant le direct pour passer en SD et économiser le forfait vidéo (2 Go gratuits).</p>';
    if (CAMS && CAMS.cameras) {
      var names = {}; cams.forEach(function (c) { if (c.src === 'netatmo') names[c.id] = c.name; });
      var evs = (CAMS.events || []).filter(function (e) { return names[e.camera]; });
      h += '<h3>Derniers événements · ' + esc(Object.keys(names).map(function (k) { return names[k]; }).join(', ')) + '</h3>';
      h += evs.length ? '<div class="evlist">' + evs.map(function (e) {
        var day = new Date(e.time * 1000), today = new Date().toDateString() === day.toDateString();
        var tag = e.video ? 'button' : 'div';
        return '<' + tag + ' class="ev' + (e.video ? ' rec' : '') + '"' + (e.video ? ' data-evplay="' + esc(e.id) + '"' : '') + '>' + (e.snapshot ? '<img alt="" loading="lazy" src="' + esc(e.snapshot) + '">' : '<span class="evic">' + icon('cam') + '</span>') +
          '<span><b>' + esc(EV[e.type] || 'Événement') + '</b><small>' + esc(names[e.camera] || '') + (e.video ? ' · voir le clip' : '') + '</small></span>' +
          '<span class="evt">' + (today ? '' : day.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) + ' ') + hhmm(e.time) + '</span></' + tag + '>';
      }).join('') + '</div>' : '<p class="muted">Aucun événement récent.</p>';
    }
    var keep = sheet.scrollTop;
    sheet.innerHTML = '<div class="sh-in">' + h + '</div>';
    sheet.scrollTop = keep;
    var v = liveCam && document.getElementById('v-' + liveCam);
    attachLives(v ? v.parentNode : null);
    if (liveCam && sheet.dataset.jump === liveCam) { sheet.dataset.jump = ''; var cc = document.getElementById('cc-' + liveCam); if (cc) cc.scrollIntoView({ block: 'center' }); }
  }
  // ---------- Notifications iPhone ----------
  var PUSH = { on: false, delay: 2, loaded: false, busy: false };
  var PUSH_DELAYS = [1, 2, 3, 5, 10, 15, 20, 30, 45, 60];
  function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
  function pushStandalone() { return navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches); }
  function pushSub() { return navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }); }
  function pushLoad() {
    if (!pushSupported() || !CFG.push) return;
    PUSH.loaded = true;
    var sub = null;
    pushSub().then(function (s) { sub = s; return api({ action: 'push.get', endpoint: s ? s.endpoint : '' }); }).then(function (j) {
      PUSH.on = j.on; PUSH.delay = j.delay; PUSH.route = !!j.route; PUSH.off = j.off || {}; if (sheet.dataset.view === 'settings' && !sheet.hidden) renderSettings();
      // inscription d'avant (sans clé) : on envoie la clé de l'iPhone pour que le texte voyage dans la notification
      if (j.on && sub && !j.keys) api(pushSubBody(sub)).catch(function () {});
    }).catch(function () { PUSH.loaded = false; });
  }
  // Inscription : adresse de l'iPhone, sa clé de chiffrement et l'adresse de l'appli (ouverte en touchant la notification)
  function pushSubBody(s) {
    var j = s.toJSON ? s.toJSON() : {}, app = location.href.split('#')[0].split('?')[0];
    return { action: 'push.sub', endpoint: s.endpoint, keys: j.keys || null, app: app, name: userName };
  }
  function b64key(s) { var b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), u = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
  function pushToggle() {
    if (PUSH.busy) return; PUSH.busy = true; renderSettings();
    var end = function () { PUSH.busy = false; renderSettings(); };
    if (PUSH.on) {
      return pushSub().then(function (s) { return api({ action: 'push.unsub', endpoint: s ? s.endpoint : '' }).then(function () { return s && s.unsubscribe(); }); })
        .then(function () { PUSH.on = false; toast('Alertes désactivées sur cet iPhone'); }).catch(function () { toast('Impossible pour le moment, réessaie', true); }).then(end);
    }
    Notification.requestPermission().then(function (perm) {
      if (perm !== 'granted') throw new Error('refus');
      return navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64key(CFG.push.key) }); });
    }).then(function (s) { return api(pushSubBody(s)); })
      .then(function (j) { PUSH.on = j.on; PUSH.delay = j.delay; toast('Alertes activées sur cet iPhone'); })
      .catch(function (err) { toast(err && err.message === 'refus' ? 'Notifications refusées : autorise-les dans Réglages iPhone › Notifications › Maison' : 'Activation impossible, réessaie', true); })
      .then(end);
  }
  // Alertes envoyées par le serveur : titre, résumé, quand, et conditions exactes de déclenchement (affichées en accordéon)
  var ALR_OPEN = {}; // alertes dépliées (gardées quand les Réglages se redessinent)
  sheet.addEventListener('toggle', function (e) { var t = e.target; if (t && t.dataset && t.dataset.alr) ALR_OPEN[t.dataset.alr] = t.open; }, true);
  var ALR_GROUPS = [
    { id: 'secu', ic: 'shield', t: 'Sécurité', k: ['alarm', 'smoke', 'garage', 'depart', 'bell', 'guest', 'batt', 'health'] },
    { id: 'maison', ic: 'home', t: 'Maison et piscine', k: ['water', 'boiler', 'ntrelay', 'pool', 'poolexo', 'poolfrost', 'poolchem'] },
    { id: 'dehors', ic: 'car', t: 'Météo et trajet', k: ['storm', 'wind', 'snow', 'morning', 'route'] }
  ];
  // étiquettes des notifications de chaque alerte (pour la couper sur cet iPhone)
  var ALR_TAGS = { garage: ['garage'], water: ['water', 'wateroff'], alarm: ['alarm'], batt: ['batt'], pool: ['pool'], poolexo: ['poolexo'], poolfrost: ['poolfrost'], poolchem: ['poolchem'], smoke: ['smoke'], boiler: ['boiler'], ntrelay: ['ntrelay'], wind: ['meteo'], storm: ['storm'], snow: ['snow'], morning: ['morning'], health: ['health'], presence: ['presence'], guest: ['guest'], bell: ['bell'], depart: ['depart'] };
  function alrOff(k) { var t = ALR_TAGS[k]; return !!(t && PUSH.off && PUSH.off[t[0]]); }
  function alrSwitch(a) {
    if (a.k === 'route' || !ALR_TAGS[a.k]) return '';
    var on = !alrOff(a.k);
    return '<div class="alr-set"><span>Recevoir sur cet iPhone' + (/smoke|alarm|water/.test(a.k) && !on ? ' <b class="bad">(sécurité coupée)</b>' : '') + '</span><button class="sw-b' + (on ? ' is-on' : '') + '" data-alrtog="' + a.k + '" aria-label="Recevoir cette alerte"><span class="sw"></span></button></div>';
  }
  // alertes « enregistrement arrêté », caméra par caméra (pour toute la famille)
  var CAMAL = null, camalAsk = 0;
  function camAlertsHTML() {
    if (Date.now() - camalAsk > 120000) { camalAsk = Date.now(); api({ action: 'cam.alerts' }).then(function (j) { CAMAL = j; if (!sheet.hidden && sheet.dataset.view === 'settings') renderSettings(); }).catch(function () {}); }
    if (!CAMAL || !CAMAL.cams.length) return '';
    return '<div class="alr-set"><span><b>Caméras surveillées</b></span></div>' + CAMAL.cams.map(function (c) {
      return '<div class="alr-set"><span>' + esc(c.name) + (c.ok ? '' : ' · <i>arrêtée</i>') + '</span><button class="sw-b' + (c.on ? ' is-on' : '') + '" data-camal="' + esc(c.id) + '" aria-label="Alerte pour cette caméra"><span class="sw"></span></button></div>';
    }).join('') + '<p class="note-q">Une caméra coupée ici ne donne plus d’alerte (ni « ne répond plus », ni « repart ») jusqu’à ce que tu la réactives. Réglage commun à toute la famille.</p>';
  }
  var HEALTH = null, healthAsk = 0;
  function healthListHTML() {
    if (Date.now() - healthAsk > 120000) { healthAsk = Date.now(); api({ action: 'health.state' }).then(function (j) { HEALTH = j; if (!sheet.hidden && sheet.dataset.view === 'settings') renderSettings(); }).catch(function () {}); }
    if (!HEALTH) return '';
    if (!HEALTH.list.length) return '<div class="alr-set"><span>Tout répond normalement 👍</span></div>';
    return '<div class="alr-set"><span>En panne en ce moment :</span></div>' + HEALTH.list.map(function (x) {
      return '<div class="alr-set hl"><span>' + esc(x.name) + (x.muted ? ' · <i>en pause</i>' : '') + '</span><button class="lnk" data-hmute="' + esc(x.k) + '" data-on="' + (x.muted ? '0' : '1') + '">' + (x.muted ? 'Réactiver' : 'Mettre en pause') + '</button></div>';
    }).join('') + '<p class="note-q">« Mettre en pause » : plus d’alerte pour cette panne jusqu’à ce qu’elle soit réparée (par exemple une caméra débranchée exprès). L’alerte reprend toute seule ensuite.</p>';
  }
  var ALERTS = [
    { k: 'garage', ic: 'garage', t: 'Porte de garage ouverte', w: 'Toujours', s: function (d) { return 'Après ' + d + ' min ouverte'; }, c: [
      function (d) { return 'La porte de garage est ouverte depuis ' + d + ' min (réglable ci-dessous).'; },
      'Rappel toutes les 30 min tant qu’elle reste ouverte.',
      'L’état vient des commandes et des photos de contrôle de la caméra du garage.'] },
    { k: 'water', ic: 'drop', t: 'Fuite d’eau', w: 'Toujours', s: 'Alerte immédiate', c: [
      'Le compteur d’eau détecte une fuite (petite, moyenne ou grosse) : alerte immédiate.',
      'Rappel toutes les 15 min tant que la fuite dure, puis message « fuite terminée ».',
      'Alerte aussi si le compteur ne donne plus de nouvelles depuis 3 h.'] },
    { k: 'alarm', ic: 'shield', t: 'L’alarme sonne', w: 'Toujours', s: 'Alerte immédiate', c: [
      'L’alarme de la maison se déclenche (sirène) : alerte immédiate, vérifiée toutes les 30 s.',
      'Le message indique les détecteurs de mouvement qui ont vu quelque chose dans les 5 dernières minutes.',
      'Rappel toutes les 3 min tant qu’elle sonne, puis message « l’alarme ne sonne plus ».',
      'Pas d’alerte pendant le délai d’entrée (le temps de désactiver en rentrant).'] },
    { k: 'batt', ic: 'batt', t: 'Piles faibles', w: 'Tous les jours', s: 'À 20 % ou moins, vers 10h', c: [
      'Chaque jour vers 10h, contrôle de la pile des modules sans fil d’eedomus utilisés dans l’appli (détecteurs, portes, sondes) et des sirènes.',
      'Aussi le thermostat Netatmo (3 piles AAA) et les têtes thermostatiques (2 piles AA) : niveau « faible » = à changer, « moyen » = prochain changement.',
      'Les modules muets depuis plus de 6 mois (plus utilisés) sont ignorés.',
      'Pile à 20 % ou moins : alerte tout de suite la première fois, puis rappel une fois par semaine tant qu’elle n’est pas changée.',
      'Détecteurs de mouvement, de fumée et sirènes : changer la pile à 20 % ou moins, ou si le détecteur de mouvement ne donne plus de signal depuis 30 jours.',
      'Capteurs de porte : à changer quand ils ne répondent plus depuis 30 jours ; une pile basse les annonce en « prochain changement ».',
      'L’alerte cite aussi le prochain changement à prévoir (piles entre 20 et 40 %).',
      'Une pile remontée au-dessus de 50 % est considérée comme changée.'] },
    { k: 'pool', ic: 'drop', t: 'Électrolyseur de la piscine', w: 'Toujours', s: 'Coupé, ou moins de 1 kWh la veille', c: [
      'La prise de l’électrolyseur est coupée : alerte (vérifié toutes les 15 min environ), rappel toutes les 3 h, puis message quand il est rallumé.',
      'Chaque matin vers 9h : alerte si l’électrolyseur a consommé moins de 1 kWh la veille.'] },
    { k: 'poolfrost', ic: 'thermo', t: 'Gel de la piscine', w: 'Toujours', s: 'Eau sous 3°', c: [
      'L’eau de la piscine (sonde Ico) descend sous 3° : risque de gel, faire tourner la pompe (filtration).',
      'Vérifié toutes les 10 min ; rappel toutes les 3 h tant que l’eau reste froide.',
      'Message de fin quand l’eau remonte à 4° ou plus.'] },
    { k: 'poolchem', ic: 'drop', t: 'Qualité de l’eau de la piscine', w: 'Mai à septembre, 9h à 21h', s: 'pH hors 6,8 – 7,8, redox hors 550 – 740 mV, ou eau à 32° et plus', c: [
      'Mesures de l’électrolyseur iAquaLink (pas la sonde Ico), prises seulement quand la filtration tourne depuis 20 min (eau qui circule).',
      'pH sous 6,8 (trop bas) ou au-dessus de 7,8 (trop haut), ou eau à 32° ou plus : alerte après 2 relevés de suite (10 min d’écart).',
      'Rappel une fois par jour tant que ça dure ; message quand ça revient dans la normale (pH entre 7,0 et 7,6, eau à 30° ou moins).',
      'Redox (sonde Ico) : sous 550 mV ou au-dessus de 740 mV, après 2 relevés de suite ; rappel une fois par jour, message quand il revient entre 570 et 720 mV.',
      'Active seulement de mai à septembre : d’octobre à avril (hivernage), aucune alerte de pH, redox ou eau trop chaude.',
      'Notifications seulement entre 9h et 21h. Le risque de gel a sa propre alerte, juste au-dessus.'] },
    { k: 'health', ic: 'gear', t: 'Service en panne', w: 'Toujours', s: 'Sans réponse depuis 1 h', c: [
      'Box eedomus, Netatmo ou Tuya : alerte quand leurs réponses échouent depuis plus d’une heure.',
      'Relais caméras de la Freebox : alerte s’il n’a pas donné de nouvelles depuis plus d’une heure.',
      'Caméra Imou dont l’enregistrement est arrêté depuis plus d’une heure : une seule alerte (pas de rappel).',
      'Rappel toutes les 6 h tant que la panne dure, puis message « répond à nouveau ».'] },
    { k: 'bell', ic: 'bell', t: 'Sonnette pendant l’absence', w: 'Quand tout le monde est parti', s: 'Alerte immédiate', c: [
      'Quelqu’un sonne à la porte alors que la présence de la famille est « Aucune » : notification (vérifié toutes les 30 s).',
      'Une seule notification par minute, même si on sonne plusieurs fois.'] },
    { k: 'depart', ic: 'door', t: 'Porte ouverte au départ', w: 'Quand tout le monde est parti', s: 'À l’armement de l’alarme', c: [
      'L’alarme vient de s’armer toute seule parce que tout le monde est parti, mais la porte d’entrée ou du cellier est restée ouverte : notification.',
      'La nuit aussi : une porte ouverte depuis 5 min empêche l’armement des portes. Notification vers 23h40, rappel à 0h30, puis message à 1h si seuls les détecteurs du bas ont pu être activés.',
      'Vérifié toutes les 30 s ; la porte de garage a sa propre alerte.'] },
    { k: 'guest', ic: 'home', t: 'Chambre d’amis', w: '10h à 21h', s: 'Bouton sur Oui depuis plus de 2 jours', c: [
      'Le bouton « Invité à la maison » (onglet Alarme) est sur Oui depuis plus de 2 jours.',
      'Tant qu’il est sur Oui, le détecteur du couloir ne déclenche pas l’alarme : la notification demande s’il y a toujours quelqu’un.',
      'Vérifié toutes les 10 min, notification entre 10h et 21h, rappel une fois par jour tant que le bouton reste sur Oui.'] },
    { k: 'smoke', ic: 'flame', t: 'Détecteur de fumée', w: 'Toujours', s: 'Alerte immédiate', c: [
      'Un détecteur de fumée passe en alarme : alerte immédiate (vérifié toutes les 30 s).',
      'Rappel toutes les 3 min tant qu’il est en alarme, puis message de fin d’alerte.'] },
    { k: 'boiler', ic: 'flame', t: 'Chaudière', w: 'Toujours', s: 'Chauffe sans effet', c: [
      'La chaudière chauffe depuis au moins 45 min sans que le séjour ne se réchauffe.',
      'Pas d’alerte si le séjour est déjà presque à sa consigne (elle chauffe alors d’autres pièces).',
      'Une période de chauffe se termine après 15 min d’arrêt complet.'] },
    { k: 'ntrelay', ic: 'flame', t: 'Relais Netatmo', w: 'Toujours', s: 'Injoignable depuis 1 h', c: [
      'Netatmo ne joint plus le relais du chauffage depuis au moins 1 h (Wi-Fi coupé ou relais débranché).',
      'Le thermostat continue de chauffer, mais l’appli ne voit plus les températures.',
      'Une deuxième alerte prévient quand le relais répond de nouveau.'] },
    { k: 'poolexo', ic: 'drop', t: 'Électrolyseur hors ligne', w: 'Toujours', s: 'Sans réponse depuis 2 h, puis rappel chaque jour', c: [
      'L’électrolyseur de la piscine ne répond plus depuis plus de 2 heures (Wi-Fi coupé ou appareil éteint). Tant qu’il reste hors ligne, un rappel part chaque jour à 9h.',
      'Heure fausse : si ses programmes ne tournent pas aux bonnes heures (horloge remise à 00:00 après une coupure), une alerte demande de remettre son heure.',
      'Les petites coupures de Wi-Fi de moins d’une heure ne déclenchent rien : elles sont notées dans Piscine › Historique de connexion.',
      'Une deuxième alerte prévient quand il répond de nouveau.'] },
    { k: 'wind', ic: 'wind', t: 'Coup de vent', w: 'Toujours', s: 'Rafales de plus de 70 km/h', c: [
      'Des rafales de plus de 70 km/h sont prévues dans les 36 prochaines heures.',
      'Une seule alerte par épisode : replier la pergola et bien fermer le dôme de la piscine.'] },
    { k: 'storm', ic: 'wind', t: 'Avis de tempête', w: 'Toujours', s: 'Rafales de 80 km/h ou plus, ou orage', c: [
      'Des rafales d’au moins 80 km/h, ou un orage, sont prévus dans les 36 prochaines heures.',
      'Une seule alerte par épisode (elle remplace alors celle du coup de vent).'] },
    { k: 'snow', ic: 'thermo', t: 'Risque de neige', w: 'Toujours', s: 'Neige prévue dans les 36 h', c: [
      'De la neige est prévue dans les 36 prochaines heures, avec la quantité quand elle est connue.',
      'Une seule alerte par épisode, à toute heure et tous les jours.'] },
    { k: 'morning', ic: 'thermo', t: 'Gel et neige le matin', w: 'Semaine', s: 'Vers 7h30, du lundi au vendredi', c: [
      'Du lundi au vendredi, entre 7h30 et 8h, une seule fois par jour.',
      'Gel : 2° ou moins dehors, maintenant ou d’ici 9h.',
      'Neige : prévue à n’importe quelle heure de la journée.',
      'Pas de notification si aucune des deux conditions n’est remplie.'] },
    { k: 'route', ic: 'car', t: 'Trajet vers le travail', w: 'Lun · Mar · Jeu', s: 'Bouchons et travaux, matin et soir', c: [
      'Lundi, mardi et jeudi : aller (maison → travail) contrôlé à 7h15, 7h30 et 7h50, retour (travail → maison) à 17h45, 18h et 18h10. Par l’A16 et la N42.',
      'Bouchon : 10 min de retard ou plus par rapport au temps habituel, avec le trafic du moment.',
      'Route fermée sur le trajet : alerte même sans retard. Accidents, travaux et véhicules en panne sont cités dans l’alerte, sans en déclencher une à eux seuls.',
      'Nouvelle alerte seulement si ça s’aggrave (5 min de plus ou un nouvel incident), puis « trajet dégagé » quand c’est fini.',
      'Pas de notification si tout va bien. Seulement sur les iPhone où elle est activée ci-dessous.'] }
  ];
  // piles faibles en ce moment (relevé du serveur), affichées dans le volet de l'alerte
  var BATT = null, battAsk = 0;
  // relevé refait à l'ouverture des notifications, seulement si une alerte de pile y figure (au plus une fois par minute)
  var battNfAt = 0;
  function battNotifs() {
    if (Date.now() - battNfAt < 60000 || !NOTIFS.some(function (n) { return n.tag === 'batt'; })) return;
    battNfAt = Date.now();
    api({ action: 'batt.state', force: true }).then(function (j) {
      if (!j || !j.at || !j.low) return;
      BATT = j; battAsk = Date.now();
      if (!sheet.hidden && sheet.dataset.view === 'notifs') renderNotifs();
    }).catch(function () {});
  }
  // texte de la carte « À traiter » d'après l'état actuel, et non celui du jour de l'alerte
  function battLive(n) {
    var sh = function (x) { return x.name.replace(/ [(].*$/, ''); }, cap = function (t) { return t.charAt(0).toUpperCase() + t.slice(1); };
    return { at: n.at, tag: n.tag,
      title: (BATT.low.every(function (x) { return x.alive; }) ? '🧲 À vérifier : ' : '🔋 À changer : ') + BATT.low.map(sh).join(', '),
      body: BATT.low.map(function (x) {
        return cap(x.name) + (x.mute && x.alive ? '. Aucune ouverture détectée depuis le ' + x.mute + ', alors qu’il répond (pile ' + x.batt + ' %) : vérifie la position de l’aimant.' : x.mute ? '. Plus de connexion depuis le ' + x.mute + '.' : ' : ' + x.batt + ' %.');
      }).join(' ') };
  }
  function battListHTML() {
    if (Date.now() - battAsk > 300000) { battAsk = Date.now(); api({ action: 'batt.state' }).then(function (j) { BATT = j; if (!sheet.hidden && sheet.dataset.view === 'settings') renderSettings(); }).catch(function () {}); }
    if (!BATT) return '<div class="alr-set"><span class="mu">Relevé des piles…</span></div>';
    if (!BATT.low.length && !(BATT.next || []).length) return '<div class="alr-set"><span>Aucune pile faible en ce moment 👍</span></div>';
    var li = function (x) { return '<li>' + esc(x.name.charAt(0).toUpperCase() + x.name.slice(1)) + (x.mute && x.alive ? ' · répond (pile ' + x.batt + ' %) mais aucune ouverture détectée depuis le ' + esc(x.mute) + ' : aimant mal placé ?' : x.mute ? ' · plus de connexion depuis le ' + esc(x.mute) : ' : <b>' + x.batt + ' %</b>') + '</li>'; };
    return '<div class="alr-set"><span>À changer :</span></div><ul class="rt-items">' + BATT.low.map(li).join('') + '</ul>' +
      (BATT.next && BATT.next.length ? '<div class="alr-set"><span>Prochain changement :</span></div><ul class="rt-items">' + BATT.next.map(li).join('') + '</ul>' : '');
  }
  // ---------- Trajet vers le travail (TomTom) : clé collée ici, gardée aussi sur l'iPhone et renvoyée si le serveur l'a perdue ----------
  var ROUTE = null, routeAsk = 0, routeEdit = false;
  function routeLoad() {
    if (Date.now() - routeAsk < 60000) return;
    routeAsk = Date.now();
    api({ action: 'route.state' }).then(function (j) {
      ROUTE = j;
      var L = null; try { L = JSON.parse(store.get('maison.route') || 'null'); } catch (e) {}
      if (j.configured && j.from && j.to) store.set('maison.route', JSON.stringify({ key: (L && L.key) || null, from: j.from, to: j.to }));
      else if (L && L.key) api({ action: 'route.key', key: L.key }).then(function () { return L.from && L.to ? api({ action: 'route.set', from: L.from, to: L.to }) : null; }).catch(function () {});
      if (!sheet.hidden && sheet.dataset.view === 'settings') renderSettings();
    }).catch(function () {});
  }
  function routeHTML() {
    routeLoad();
    var R = ROUTE, h = '';
    if (!R || !R.configured || routeEdit) {
      return '<div class="lk-form rt-form"><b>Clé TomTom</b><small>Sur developer.tomtom.com, crée un compte gratuit puis copie la clé (« API key ») et colle-la ici.</small>' +
        '<input id="rt-key" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Colle la clé ici">' +
        '<button class="act" data-route-save>Enregistrer</button></div>';
    }
    var line = function (nm, L) {
      if (!L) return '<div class="alr-set"><span>' + nm + ' : pas encore de contrôle</span></div>';
      var t = new Date(L.at);
      return '<div class="alr-set"><span>' + nm + ' ' + (t.toDateString() === new Date().toDateString() ? 'à ' : 'le ' + t.getDate() + '/' + (t.getMonth() + 1) + ' à ') + t.getHours() + 'h' + ('0' + t.getMinutes()).slice(-2) + ' : <b>' + L.travel + ' min</b>' + (L.bad ? ' (+' + L.delay + ' min)' : ', normal') + '</span></div>' +
        (L.items && L.items.length ? '<ul class="rt-items">' + L.items.map(function (i) { return '<li>' + esc(i.txt) + '</li>'; }).join('') + '</ul>' : '');
    };
    if (!R.from || !R.to) h += '<div class="alr-set"><span>Adresses à renseigner</span></div>';
    else h += line('Aller', R.last) + line('Retour', R.lastBack);
    h += '<div class="alr-set"><span class="mu">' + (R.err ? 'Erreur : ' + esc(R.err) : 'Calculer maintenant, avec le trafic') + '</span><button class="lnk" data-route-test>Tester</button></div>';
    h += '<div class="alr-set"><span>Recevoir sur cet iPhone</span><button class="sw-b' + (PUSH.route ? ' is-on' : '') + '" data-route-me aria-label="Recevoir sur cet iPhone"><span class="sw"></span></button></div>' +
      '<div class="alr-set"><span class="mu">Clé TomTom enregistrée</span><button class="lnk" data-route-edit>Changer</button></div>';
    return h;
  }
  function pushHTML() {
    if (!CFG.push) return '';
    if (!PUSH.loaded) pushLoad();
    var h = '<h3>Notifications</h3>';
    if (!pushSupported() || !pushStandalone()) return h + '<p class="note-q">Pour recevoir les alertes, ouvre l’appli depuis son icône sur l’écran d’accueil (iPhone avec iOS 16.4 ou plus récent).</p>';
    var d = PUSH.delay, i = PUSH_DELAYS.indexOf(d);
    h += '<div class="card2 flat rs-list">' +
      '<button class="row' + (PUSH.on ? ' is-on' : '') + (PUSH.busy ? ' busy' : '') + '" data-push-toggle><span class="ic">' + icon('bell') + '</span><span><b>Alertes sur cet iPhone</b><small>' + (PUSH.on ? 'Notification et pastille sur l’icône' : 'Désactivées') + '</small></span><span class="sw"></span></button>' +
      (PUSH.on ? '<button class="row" data-push-test><span class="ic">' + icon('play') + '</span><span><b>Envoyer une notification de test</b><small>Pour vérifier que tout marche</small></span><span class="val">›</span></button>' : '') +
      '</div>' +
      // Une ligne repliée par alerte : touche pour voir exactement quand elle se déclenche
      // alertes rangées par thème : un volet par thème, puis un volet par alerte (moins de défilement)
      '<h3>Alertes</h3>' + ALR_GROUPS.map(function (g) {
        var list = ALERTS.filter(function (a) { return g.k.indexOf(a.k) >= 0; }); if (!list.length) return '';
        return '<details class="acc2 alrg" data-alr="g-' + g.id + '"' + (ALR_OPEN['g-' + g.id] ? ' open' : '') + '><summary><span class="ic">' + icon(g.ic) + '</span><span class="alr-t"><b>' + esc(g.t) + '</b><small>' +
          esc(list.map(function (a) { return a.t; }).join(' · ')) + '</small></span><span class="cnt">' + list.length + '</span>' + icon('down') + '</summary><div class="alrg-b">' + list.map(function (a) {
        return '<details class="acc2 alr" data-alr="' + a.k + '"' + (ALR_OPEN[a.k] ? ' open' : '') + '><summary><span class="ic">' + icon(a.ic) + '</span><span class="alr-t"><b>' + esc(a.t) + '</b><small>' + esc(typeof a.s === 'function' ? a.s(d) : a.s) + '</small></span>' +
          '<span class="' + (alrOff(a.k) ? 'mu2' : 'ok') + '">' + esc(alrOff(a.k) ? 'Coupée' : a.w) + '</span>' + icon('down') + '</summary><div class="alr-b"><ul>' +
          a.c.map(function (x) { return '<li>' + esc(typeof x === 'function' ? x(d) : x) + '</li>'; }).join('') + '</ul>' +
          alrSwitch(a) + (a.k === 'route' ? routeHTML() : '') + (a.k === 'batt' ? battListHTML() : '') + (a.k === 'health' ? healthListHTML() + camAlertsHTML() : '') +
          (a.k === 'garage' ? '<div class="alr-set"><span>Délai avant l’alerte : <b>' + d + ' min</b></span><span class="stp2"><button data-push-delay="' + (PUSH_DELAYS[i - 1] || d) + '" aria-label="Moins">−</button><button data-push-delay="' + (PUSH_DELAYS[i + 1] || d) + '" aria-label="Plus">+</button></span></div>' : '') +
          '</div></details>';
      }).join('') + '</div></details>';
      }).join('') +
      '<p class="note-q">Touche un thème puis une alerte pour voir exactement quand elle se déclenche. Le délai du garage est le même pour toute la famille. Chacun active les alertes sur son propre iPhone.</p>';
    return h;
  }
  function relayHTML() {
    if (!pcGet('relay', 300e3) && Date.now() - relayAsk > 60000) { // état rafraîchi à l'ouverture des Réglages
      relayAsk = Date.now();
      relayGet(true).then(function () { if (!sheet.hidden && sheet.dataset.view === 'settings') renderSettings(); });
    }
    var R = RELAY, st = R && R.status, h = '<h3>Relais caméras (Freebox)</h3><div class="card2 flat rs-list">';
    if (R && R.url) {
      var min = R.seen ? Math.round((Date.now() - R.seen) / 60000) : null, live = min !== null && min <= 35;
      var cs = (st && st.cams) || [], okc = cs.filter(function (c) { return c.ok; }).length;
      h += '<div class="row"><span class="ic">' + icon('cam') + '</span><span><b>Relais</b><small>' + (min === null ? 'Jamais vu' : min < 2 ? 'Vu à l’instant' : 'Vu il y a ' + (min < 120 ? min + ' min' : Math.round(min / 60) + ' h')) + '</small></span><span class="' + (live ? 'ok' : 'bad') + '">' + (live ? 'En ligne' : 'Injoignable') + '</span></div>';
      if (st) h += '<div class="row"><span class="ic">' + icon('rec') + '</span><span><b>Caméras Imou enregistrées</b><small>' +
        'Gardées ' + (st.retention || 14) + ' jours' + (st.disk ? ' · ' + st.disk.freeGb + ' Go libres' : '') + (st.presence && st.presence.clips ? ' · ' + st.presence.clips + ' vidéos de la Présence' : '') + '</small></span>' +
        '<span class="' + (okc === cs.length && cs.length ? 'ok' : 'bad') + '">' + okc + ' / ' + cs.length + '</span></div>';
    } else h += '<div class="row"><span class="ic">' + icon('cam') + '</span><span><b>Relais</b><small>Pas encore installé : les vidéos passent par Imou et Netatmo</small></span></div>';
    if (RELAY_PAIR && RELAY_PAIR.exp > Date.now()) h += '<div class="row"><span class="ic">' + icon('play') + '</span><span><b>Code : ' + esc(RELAY_PAIR.code.slice(0, 3) + ' ' + RELAY_PAIR.code.slice(3)) + '</b><small>À taper dans la machine virtuelle de la Freebox (valable 15 min)</small></span></div>';
    else h += '<button class="row" data-relay-pair><span class="ic">' + icon('play') + '</span><span><b>Associer le relais</b><small>Affiche un code pour l’installation sur la Freebox</small></span><span class="val">›</span></button>';
    return h + '</div>';
  }
  // ---------- Compteur Linky (Enedis) : clé collée ici, gardée aussi sur l'iPhone et renvoyée si le serveur l'a perdue ----------
  function grdfResend() {
    var GL = null; try { GL = JSON.parse(store.get('maison.grdf') || 'null'); } catch (e) {}
    if (!GL || !GL.user || Date.now() - grdfResent < 60000) return;
    grdfResent = Date.now(); api({ action: 'gas.account', user: GL.user, pass: GL.pass }).catch(function () {});
  }
  // lecture GRDF demandée : le serveur la fait dans les 30 s ; on suit le résultat (toutes les 10 s, 2 min au plus)
  function grdfWait(prev, n) {
    n = n || 0; if (!n) toast('Lecture de ton espace GRDF… (moins d’une minute)');
    if (n > 12) return toast('GRDF n’a pas encore répondu, réessaie plus tard', true);
    setTimeout(function () {
      api({ action: 'gas.account' }).then(function (j) {
        if (!j.configured || j.due || j.syncAt === prev) return grdfWait(prev, n + 1);
        toast(j.err ? 'GRDF répond : ' + j.err : 'Gaz à jour' + (j.last ? ' jusqu’au ' + j.last : '') + (j.got ? ' (' + j.got + ' jours lus)' : ''), !!j.err);
        if (COST) costLoad().catch(function () {});
      }).catch(function () { grdfWait(prev, n + 1); });
    }, 10000);
  }
  var LINKY = null, linkyAsk = 0, linkyEdit = false, grdfEdit = false, grdfResent = 0;
  function linkyHTML() {
    if (!LINKY && Date.now() - linkyAsk > 60000) {
      linkyAsk = Date.now();
      api({ action: 'linky.state' }).then(function (j) {
        LINKY = j;
        var L = store.get('maison.linky'); // clé perdue côté serveur : on la renvoie
        if (!j.configured && L) { try { L = JSON.parse(L); api({ action: 'linky.token', tok: L.tok, prm: L.prm }).catch(function () {}); } catch (e) {} }
        if (!sheet.hidden && sheet.dataset.view === 'settings') renderSettings();
      }).catch(function () {});
    }
    var h = '<h3>Compteur Linky (Enedis)</h3><div class="card2 flat rs-list">';
    if (LINKY && LINKY.configured && !linkyEdit) {
      h += '<div class="row"><span class="ic">' + icon('bolt') + '</span><span><b>Consommation électrique réelle</b><small>Compteur ' + esc(LINKY.prm) + (LINKY.last ? ' · dernier jour reçu : ' + esc(LINKY.last) : '') + (LINKY.err ? ' · erreur : ' + esc(LINKY.err) : '') + '</small></span><span class="' + (LINKY.err ? 'bad' : 'ok') + '">' + (LINKY.err ? 'À vérifier' : 'Reliée') + '</span></div>' +
        '<button class="row" data-linky-edit><span class="ic">' + icon('pen') + '</span><span><b>Changer la clé</b><small>Si Enedis a renouvelé l’autorisation</small></span><span class="val">›</span></button>';
    } else {
      h += '<div class="row lk-form"><span><b>Clé Conso API</b><small>Sur conso.boris.sh, autorise Enedis puis copie la clé affichée et colle-la ici.</small>' +
        '<input id="lk-tok" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Colle la clé ici">' +
        '<input id="lk-prm" type="text" inputmode="numeric" placeholder="N° de compteur (PRM, 14 chiffres)">' +
        '<button class="act" data-linky-save>Enregistrer</button></span></div>';
    }
    return h + '</div>';
  }
  // appels Imou du mois, en % du quota gratuit (30 000), avec la projection à la fin du mois
  var IMU = null, imuAsk = 0; try { IMU = JSON.parse(localStorage.getItem('maison-imu') || 'null'); } catch (e) {}
  function imUsageHTML() {
    if (Date.now() - imuAsk > 60000) { imuAsk = Date.now(); api({ action: 'im.usage' }).then(function (j) { IMU = j.usage; try { localStorage.setItem('maison-imu', JSON.stringify(IMU)); } catch (e) {} if (sheet.dataset.view === 'settings' && !sheet.hidden) renderSettings(); }).catch(function () {}); }
    if (!IMU) return '';
    var Q = 30000, d = new Date(), pct = IMU.n / Q * 100, el = (d.getDate() - 1) + (d.getHours() + d.getMinutes() / 60) / 24, nd = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    var proj = el > 0.2 ? IMU.n / el * nd / Q * 100 : null, cls = (proj || pct) > 90 ? 'bad' : (proj || pct) > 75 ? 'warn' : 'ok';
    return '<div class="kv"><span>Appels Imou (caméras) ce mois</span><b class="' + cls + '">' + fmt(pct, pct < 10 ? 1 : 0) + ' %</b></div>' +
      '<div class="kv"><span class="mu">' + fmt(IMU.n, 0) + ' sur 30 000' + (proj != null ? ' · fin du mois : ≈ ' + fmt(proj, 0) + ' %' : '') + '</span></div>';
  }
  function renderSettings() {
    var L = LOG || { version: '—', releases: [], works: [], todo: [] };
    var h = '<div class="sh-hd"><h2>Réglages</h2><button class="close" data-close aria-label="Fermer">×</button></div>' +
      '<div class="card ver"><div><b>Maison</b><small>Version ' + esc(L.version) + (L.date ? ' · ' + esc(dateFr(L.date)) + (L.time ? ' à ' + esc(L.time) : '') : '') + '</small></div>' +
      '<button class="act" data-update>Vérifier</button></div>' +
      '<div class="card"><div class="kv"><span>Connecté en tant que</span><b>' + esc(userName || '—') + '</b></div>' +
      '<div class="kv"><span>Box eedomus</span><b class="' + (offline ? 'bad' : 'ok') + '">' + (offline ? 'Hors ligne' : lastOk ? 'Connectée' : '…') + '</b></div>' +
      '<div class="kv"><span>Netatmo</span><b class="' + (NT ? 'ok' : ntErr ? 'bad' : '') + '">' + (NT ? 'Connecté' : ntErr ? 'Indisponible' : '…') + '</b></div>' + imUsageHTML() + '</div>' +
      pushHTML() + relayHTML() + linkyHTML() +
      '<h3>Suivi du projet</h3>' +
      '<details class="acc2"><summary><span>Ce qui fonctionne</span><span class="cnt ok">' + L.works.length + '</span>' + icon('down') + '</summary>' +
      '<ul class="lst ok">' + L.works.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></details>' +
      (function () { // « Reste à faire » : glisser une ligne vers la gauche pour l'enlever (gardé sur cet iPhone et signalé au serveur)
        var hid = todoHidden(), list = L.todo.filter(function (x) { return hid.indexOf(x) < 0; });
        return '<details class="acc2" data-alr="todo"' + (ALR_OPEN.todo ? ' open' : '') + '><summary><span>Reste à faire</span><span class="cnt todo">' + list.length + '</span>' + icon('down') + '</summary>' +
          '<div class="lst todo tdl">' + list.map(function (x) { return '<div class="nf-sw td" data-todo="' + esc(x) + '"><button class="nf-del" data-tododel="' + esc(x) + '">Supprimer</button><div class="lg tdi">' + esc(x) + '</div></div>'; }).join('') + '</div>' +
          (hid.length ? '<div class="alr-set" style="padding:0 14px 12px"><span class="mu">' + hid.length + ' ligne' + (hid.length > 1 ? 's' : '') + ' enlevée' + (hid.length > 1 ? 's' : '') + '</span><button class="lnk" data-todoback>Tout réafficher</button></div>' : '') +
          '</details>';
      })() +
      '<h3>Dernières versions</h3>' + L.releases.slice(0, 3).map(function (r, i) {
        return '<details class="acc2 rel"><summary><span class="rel-v">v' + esc(r.version) + '</span>' +
          '<span class="rel-t"><b>' + esc(r.title) + '</b><small>' + esc(dateFr(r.date)) + (r.time ? ' à ' + esc(r.time) : '') + '</small></span>' +
          (i === 0 ? '<span class="new">Actuelle</span>' : '') + icon('down') + '</summary>' +
          '<ul>' + r.changes.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul></details>';
      }).join('') + (L.releases.length > 3 ? '<p class="note-q">' + (L.releases.length - 3) + ' versions plus anciennes ne sont pas affichées.</p>' : '') +
      '<p class="note-q">Les mises à jour s\'installent toutes seules à l\'ouverture de l\'appli.</p>';
    // ce qui est en train d'être tapé (clé Linky) survit à un rafraîchissement de l'écran
    var keepV = {}; ['lk-tok', 'lk-prm'].forEach(function (id) { var el = document.getElementById(id); if (el) keepV[id] = el.value; });
    var keepS = sheet.scrollTop;
    sheet.innerHTML = '<div class="sh-in">' + h + '</div>';
    Object.keys(keepV).forEach(function (id) { var el = document.getElementById(id); if (el) el.value = keepV[id]; });
    sheet.scrollTop = keepS;
    if (newVersion) { newVersion = false; store.set('maison.seenVersion', L.version); render(); }
  }

  // ---------- Confirmation en deux temps (portail, garage, alarme, modes) ----------
  function confirmed(btn) {
    if (!btn.hasAttribute('data-confirm')) return true;
    if (btn._armed) { clearTimeout(btn._armed); btn._armed = null; btn.classList.remove('confirming', 'armed-confirm'); return true; }
    var label = btn.querySelector('[data-label]') || btn.querySelector('span') || btn, old = label.textContent;
    btn.classList.add(btn.closest('.dock') ? 'armed-confirm' : 'confirming');
    label.textContent = 'Confirmer ?';
    btn._armed = setTimeout(function () { btn._armed = null; btn.classList.remove('confirming', 'armed-confirm'); label.textContent = old; }, 3000);
    return false;
  }

  // ---------- Chauffage : réglage de la consigne ----------
  function stepSetpoint(delta) {
    var r = ntCurrentRoom(); if (!r) return;
    var base = ntPend && String(ntPend.room) === String(r.id) ? ntPend.temp : (r.setpoint || 19);
    var t = Math.max(7, Math.min(30, Math.round((base + delta) * 2) / 2));
    if (ntPend) clearTimeout(ntPend.timer);
    ntPend = { room: r.id, temp: t, timer: setTimeout(function () { commitSetpoint(r, t); }, 1200) };
    var el = document.getElementById('ntsp'); if (el) el.textContent = 'Consigne ' + fmt(t, 1) + '°';
    var arc = document.getElementById('ntarc'); if (arc) arc.setAttribute('stroke-dasharray', ((t - 7) / 23 * 377).toFixed(1) + ' 503');
  }
  function commitSetpoint(r, t) {
    api({ action: 'nt.setpoint', room: r.id, temp: t }).then(function (j) {
      NT = j; ntPend = null; render(); toast(r.name + ' : ' + fmt(t, 1) + '° (manuel)');
    }).catch(function () { ntPend = null; render(); toast('Netatmo ne répond pas, réessaie', true); });
  }

  // ---------- Interactions ----------
  // Plus : le bouton du haut suit la partie de la page affichée (Météo, Eau, Énergie…)
  var jumpOn = null, jumpLock = 0;
  function jumpSet(id) {
    jumpOn = id;
    Array.prototype.forEach.call(app.querySelectorAll('.rfilt.jump [data-jump]'), function (x) { x.classList.toggle('on', x.dataset.jump === id); });
  }
  app.addEventListener('scroll', function () {
    if (Date.now() - jumpLock < 900 || !app.querySelector('.rfilt.jump')) return;
    var top = app.getBoundingClientRect().top + 90, cur = null;
    Array.prototype.forEach.call(app.querySelectorAll('.rfilt.jump [data-jump]'), function (x) { var el = document.getElementById(x.dataset.jump); if (el && el.getBoundingClientRect().top <= top) cur = x.dataset.jump; });
    cur = cur || 'm-meteo'; if (cur !== jumpOn) jumpSet(cur);
  }, { passive: true });
  function appClick(e) {
    var b;
    if ((b = e.target.closest('[data-camat]'))) { var ca = b.dataset.camat.split('|'); return camAt(ca[0], ca[1], ca.slice(2).join('|')); }
    if ((b = e.target.closest('[data-settings]'))) return openSheet('settings');
    if (e.target.closest('[data-notifs]')) return openNotifs();
    if ((b = e.target.closest('[data-nfdel]'))) return notifDelete(b.dataset.nfdel);
    if ((b = e.target.closest('[data-nfpridis]'))) { var pd = b.dataset.nfpridis.split('|'), dd = nfPriDis(); dd[pd[0]] = +pd[1]; store.set('maison.nf.pridis', JSON.stringify(dd)); return renderNotifs(); }
    if (e.target.closest('[data-otsetup]')) return otSetup();
    if ((b = e.target.closest('[data-copy]'))) { var cv = b.dataset.copy; return (navigator.clipboard ? navigator.clipboard.writeText(cv) : Promise.reject()).then(function () { toast('Copié'); }).catch(function () { toast('Copie impossible : recopie à la main', true); }); }
    if ((b = e.target.closest('[data-locday]'))) return openLocDay(b.dataset.locday, b.dataset.locname);
    if ((b = e.target.closest('[data-locdate]'))) { LOCD.date = b.dataset.locdate; return loadLocDay(); }
    if ((b = e.target.closest('[data-loctrip]'))) return locTrip(+b.dataset.loctrip);
    if (e.target.closest('[data-locback]')) { LOCD = null; return openLogs('people'); }
    if (e.target.closest('[data-otstop]')) { if (!confirmed(e.target.closest('[data-otstop]'))) return; return api({ action: 'loc.forget' }).then(function (j) { LOC = j; renderLogs(); toast('Position effacée. Désinstalle OwnTracks pour arrêter l’envoi.'); }).catch(function () { toast('Impossible pour le moment', true); }); }
    if ((b = e.target.closest('[data-tododel]'))) return todoDelete(b.dataset.tododel);
    if (e.target.closest('[data-todoback]')) { store.set('maison.todohide', '[]'); return renderSettings(); }
    if ((b = e.target.closest('[data-nfclear]'))) { if (!confirmed(b)) { var cl = b.querySelector('span'); if (cl) cl.textContent = 'Effacer les ' + NOTIFS.length + ' ?'; return; } store.set('maison.notifs.cut', Date.now()); return notifsWrite([]); }
    if ((b = e.target.closest('[data-notif]'))) {
      if (sheet._nfSwiped && Date.now() - sheet._nfSwiped < 400) return; // fin d'un glisser : pas d'ouverture
      var op = b.closest('.nf-sw.open'); if (op) { op.classList.remove('open'); b.style.transform = ''; return; }
      return goNotif(b.dataset.notif);
    }
    if (e.target.closest('[data-cost]')) return openCost();
    if (e.target.closest('[data-qcar]')) { openCost(); openSheet('car'); return costLoad().then(function () { if (sheet.dataset.view === 'car') renderCar(); }).catch(function () {}); }
    if ((b = e.target.closest('[data-opencams]'))) { if (!sheet.hidden) closeSheet(); liveCam = b.dataset.opencams; liveHd = true; TAB = 'cams'; store.set('maison.tab', TAB); loadCams(false); loadImou(false); render();
      var cc = document.getElementById('cc-' + liveCam); if (cc) cc.scrollIntoView({ block: 'center' }); return; }
    // Accès rapide de l'accueil
    if ((b = e.target.closest('[data-logs]'))) return openLogs(b.dataset.logs);
    if ((b = e.target.closest('[data-garmark]'))) {
      var gs = b.dataset.garmark;
      var gsay = function (t, err, keep) { clearTimeout(garMsgT); garMsg = { t: t, err: err }; if (logsView) renderLogs(); if (!keep) garMsgT = setTimeout(function () { garMsg = null; if (logsView) renderLogs(); }, 60000); };
      gsay('Envoi…', false, true);
      return api({ action: 'garage.mark', state: gs }).then(function (j) {
        GAR = j.garage; render();
        gsay('✓ C’est noté : porte ' + (gs === 'open' ? 'ouverte' : 'fermée') + '. La caméra prend une photo de référence, le compteur ci-dessus se met à jour dans 40 secondes environ.');
        toast('Porte de garage : ' + (gs === 'open' ? 'ouverte' : 'fermée'));
        setTimeout(function () { api({ action: 'garage.mark', state: gs }).catch(function () {}); }, 4000); // envoyé 2 fois : le serveur perd parfois une écriture
        setTimeout(function () { if (LOGS.doors) LOGS.doors.at = 0; loadLogs('doors', true); }, 40000);
      }).catch(function () { gsay('Impossible d’enregistrer, réessaie.', true); });
    }
    if ((b = e.target.closest('[data-flow]'))) { var fc = FLOW && FLOW.log && FLOW.log.length ? FLOW.log[FLOW.log.length - 1].t : 60; flowEdit = Math.max(30, Math.min(80, (flowEdit != null ? flowEdit : fc) + +b.dataset.flow)); return render(); }
    if (e.target.closest('[data-flowsave]')) { var nv = flowEdit; return api({ action: 'flow.set', t: nv }).then(function (j) { FLOW = j; flowEdit = null; render(); }).catch(function () { toast('Réglage non enregistré, réessaie', true); }); }
    if ((b = e.target.closest('[data-outsel]'))) { if (!outToggle(b.dataset.outsel)) return toast('Garde au moins une courbe'); return GR ? renderGraph() : render(); }
    if (e.target.closest('[data-motall]')) { MOT_ALL = !MOT_ALL; return render(); }
    if ((b = e.target.closest('[data-zexp]'))) { ZEXP[b.dataset.zexp] = !ZEXP[b.dataset.zexp]; return render(); }
    if ((b = e.target.closest('[data-yesno]'))) { var yid = +b.dataset.yesno; return send(yid, num(yid) === 1 ? 0 : 1); }
    if ((b = e.target.closest('[data-choice]'))) { if (b.classList.contains('on')) return; var cp = b.dataset.choice.split(':'); return send(+cp[0], +cp[1]); }
    if ((b = e.target.closest('[data-graph]'))) return openGraph(b.dataset.graph);
    if ((b = e.target.closest('[data-nt-homeroom]'))) return resetRoom(b.dataset.ntHomeroom);
    if ((b = e.target.closest('[data-jump]'))) { jumpSet(b.dataset.jump); jumpLock = Date.now(); var jt = document.getElementById(b.dataset.jump); if (jt) app.scrollTo({ top: Math.max(0, app.scrollTop + jt.getBoundingClientRect().top - app.getBoundingClientRect().top - 8), behavior: 'smooth' }); return; }
    if ((b = e.target.closest('[data-qgo]'))) {
      var qg = b.dataset.qgo;
      if (b.classList.contains('on') || qBusy[qg]) return; // déjà dans cet état / déjà envoyé
      // règle unique : on glisse pour ce qui ouvre ou désarme la maison (portail, ouverture du garage, désactivation de l'alarme)
      // et pour allumer le sauna ; un appui simple suffit pour tout le reste
      if (qg === 'gate' || qg === 'alarm-off' || qg === 'sauna-on' || (qg === 'garage' && !(GAR && GAR.state === 'open'))) return openSlide(qg, 'q-' + qg);
      if (qg === 'sauna-on') return saunaSet(true);
      if (qg === 'sauna-off') return saunaSet(false);
      qBusy[qg] = true; setTimeout(function () { delete qBusy[qg]; render(); }, 2500);
      return doSlide(qg); // gate, garage, alarm-on, alarm-off
    }
    if ((b = e.target.closest('[data-qa]'))) {
      var qa = b.dataset.qa;
      if (qa === 'gate') return openSlide('gate', 'home');
      if (qa === 'garage') return openSlide('garage', 'home');
      if (qa === 'alarm') return openSlide(alarmArmed() ? 'alarm-off' : 'alarm-on', 'home');
      if (qa === 'sauna') { if (tuOn('sauna')) { SLIDE = null; return saunaSet(false); } return openSlide('sauna-on', 'home'); }
    }
    if (e.target.closest('[data-waterack]')) { return api({ action: 'water.ack' }).then(function (j) { WATER = j.devices; render(); toast('Alarme du compteur arrêtée'); }).catch(function () { toast('Impossible pour le moment, réessaie', true); }); }
    if ((b = e.target.closest('[data-otab]'))) { OTAB = b.dataset.otab; try { localStorage.setItem('maison-outtab', OTAB); } catch (x) {} return render(); }
    if (e.target.closest('[data-water]')) return openWater();
    if (e.target.closest('[data-meteo]')) return openMeteo();
    if ((b = e.target.closest('[data-presence]'))) {
      var pon = b.dataset.presence === '1', P0 = (NT && NT.presence) || {};
      if (!!P0.on === pon) return;
      NT.presence = { on: pon, state: null }; render();
      try { localStorage.setItem('maison-presence', JSON.stringify({ on: pon, at: Date.now() })); } catch (e) {}
      return api({ action: 'nt.presence', on: pon }).then(function (j) { NT = j; render(); toast(pon ? 'Chauffage sur présence : activé' : 'Chauffage sur présence : désactivé'); })
        .catch(function () { NT.presence = P0; render(); toast('Netatmo ne répond pas, réessaie', true); });
    }
    if ((b = e.target.closest('[data-lcolor]'))) {
      var lc = b.dataset.lcolor.split('|'), cname = ((CFG.lightColors || []).filter(function (x) { return x[0] === lc[1]; })[0] || [])[1] || '';
      STATES[lc[0]] = Object.assign({}, STATES[lc[0]], { value: lc[1] });
      if (!isOn(findItem(+lc[2]) || {})) send(+lc[2], 100, { optimistic: true, quiet: true }); // allume la lampe si elle est éteinte
      return send(+lc[0], lc[1], { optimistic: true, msg: 'Couleur : ' + cname });
    }
    if ((b = e.target.closest('[data-slideopen]'))) { var so = b.dataset.slideopen.split(':'); return openSlide(so[0], so[1]); }
    if ((b = e.target.closest('[data-slidekey]'))) { SLIDE.key = b.dataset.slidekey; return render(); }
    if (e.target.closest('[data-slidex]')) { SLIDE = null; return render(); }
    if ((b = e.target.closest('[data-goto]'))) { TAB = b.dataset.goto; store.set('maison.tab', TAB); app.scrollTop = 0; if (TAB === 'more') { refreshIq(true); refreshTuya(true); } return render(); }
    if ((b = e.target.closest('[data-roomf]'))) { roomFilter = b.dataset.roomf; store.set('maison.roomf', roomFilter); return render(); }
    if ((b = e.target.closest('[data-lightall]'))) {
      var lr = findRoom(b.dataset.lightall), ls = lr.items.filter(function (it) { return it.type === 'light'; }), anyOn = ls.some(isOn);
      ls.forEach(function (it) { if (isOn(it) === anyOn) send(it.id, anyOn ? (it.off !== undefined ? it.off : 0) : (it.on !== undefined ? it.on : 100)); });
      toast(lr.name + (anyOn ? ' : lumières éteintes' : ' : lumières allumées')); return;
    }
    if ((b = e.target.closest('[data-shutall]'))) {
      var sp = b.dataset.shutall.split(':'), sv = +sp[1], list, label;
      if (sp[0] === '*') { list = []; allShutters().forEach(function (g) { list = list.concat(g.sh); }); label = 'Tous les volets'; }
      else { var sr = findRoom(sp[0]); list = sr.items.filter(function (it) { return it.type === 'shutter'; }); label = sr.name; }
      list.forEach(function (it) { send(it.id, sv); });
      toast(label + ' : ' + (sv === 100 ? 'ouverture' : sv === 0 ? 'fermeture' : 'arrêt')); return;
    }
    if ((b = e.target.closest('[data-roomopen]'))) return openRoomSheet(b.dataset.roomopen);
    if ((b = e.target.closest('[data-goroom]'))) {
      TAB = 'rooms'; store.set('maison.tab', TAB); render(); return openRoomSheet(b.dataset.goroom);
    }
    // Caméras (onglet)
    if ((b = e.target.closest('[data-live]'))) { liveCam = b.dataset.live; liveHd = true; delete camHdOn[liveCam]; return render(); }
    if ((b = e.target.closest('[data-vfs]'))) { // plein écran de l'iPhone (paysage possible en tournant le téléphone)
      var vv = document.getElementById('v-' + b.dataset.vfs); if (!vv) return;
      // image Imou livrée écrasée (640×480 pour du 16:9) : plein écran maison, remise en 16:9 et tournée si l'iPhone est debout
      if (vv.videoWidth && vv.videoWidth / vv.videoHeight < 1.5) {
        var vc = vv.closest('.camcard'); if (!vc) return;
        vidFs = true; vv.controls = false; vc.classList.add('vfs');
        var vx = document.createElement('button'); vx.className = 'vfsx'; vx.setAttribute('data-vfsx', ''); vx.setAttribute('aria-label', 'Quitter le plein écran'); vx.innerHTML = icon('x'); vc.appendChild(vx);
        try { vv.play(); } catch (er) {}
        return;
      }
      try { if (vv.webkitEnterFullscreen) { vidFs = true; vv.webkitEnterFullscreen(); } else if (vv.requestFullscreen) vv.requestFullscreen(); } catch (er) { vidFs = false; toast('Plein écran impossible ici', true); }
      return;
    }
    if (e.target.closest('[data-vfsx]')) { var fc = document.querySelector('.camcard.vfs'); if (fc) fc.classList.remove('vfs'); vidFs = false; setTimeout(render, 100); return; }
    if ((b = e.target.closest('[data-camwide]'))) { // toucher une caméra en direct : agrandie (pleine largeur, image rapide) ; la croix la réduit
      liveCam = b.dataset.camwide || null; liveHd = true; if (liveCam) delete camHdOn[liveCam]; render();
      var cc = liveCam && document.getElementById('cc-' + liveCam); if (cc) cc.scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
    if ((b = e.target.closest('[data-hd]'))) { var hid = b.dataset.hd; camHd[hid] = camHd[hid] === true ? false : true; return render(); }
    if (e.target.closest('[data-autolive]')) { autoLive = !autoLive; store.set('maison.autolive', autoLive ? '1' : '0'); liveCam = null; return render(); }
    if (e.target.closest('[data-summary]')) return openSummary();
    if ((b = e.target.closest('[data-rec]'))) return openRec(b.dataset.rec);
    if ((b = e.target.closest('[data-evplay]'))) return playEvent(b.dataset.evplay);
    if ((b = e.target.closest('[data-ntroom]'))) { var fromList = !!b.closest('.rooms2'); ntRoom = b.dataset.ntroom; store.set('maison.ntRoom', ntRoom); ntPend = null; loadRoomHist(ntRoom); render(); if (fromList) app.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    if ((b = e.target.closest('[data-nt-step]'))) return stepSetpoint(parseFloat(b.dataset.ntStep));
    if ((b = e.target.closest('[data-nt-home]'))) {
      var r = ntCurrentRoom();
      return api({ action: 'nt.setpoint', room: r.id, mode: 'home' }).then(function (j) { NT = j; render(); toast(r.name + ' : retour au planning'); })
        .catch(function () { toast('Netatmo ne répond pas, réessaie', true); });
    }
    if (e.target.closest('[data-plans]')) { schedOpen = false; render(); return openPlans(); }
    if ((b = e.target.closest('[data-boost]'))) {
      var bh = +b.dataset.boost; b.classList.add('busy'); toast('Confort+ pendant ' + bh + ' h…');
      return api({ action: 'nt.boost', hours: bh }).then(function (j) { NT = j; pcSet('nt', j); render(); boostRecheck(); toast('Confort+ jusqu’à ' + new Date(j.boost ? j.boost.until * 1000 : Date.now() + bh * 3600e3).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) + ', puis retour au planning'); })
        .catch(function () { b.classList.remove('busy'); toast('Netatmo ne répond pas, réessaie', true); });
    }
    if (e.target.closest('[data-boost-cancel]')) {
      toast('Retour au planning…');
      return api({ action: 'nt.boost', cancel: true }).then(function (j) { NT = j; pcSet('nt', j); render(); boostRecheck(); toast('Retour au planning'); })
        .catch(function () { toast('Netatmo ne répond pas, réessaie', true); });
    }
    if (e.target.closest('[data-plan-cur]')) {
      schedOpen = false; render(); var cur = NT && NT.scheduleId;
      var go = function () { if (PLANS && PLANS.schedules && PLANS.schedules.some(function (x) { return String(x.id) === String(cur); })) openPlan(cur); else openPlans(); };
      if (PLANS && PLANS.schedules) { go(); loadPlans(true); return; }
      PE = null; sheet.scrollTop = 0; openSheet('plans'); return loadPlans(true).then(go);
    }
    if (e.target.closest('[data-sched-toggle]')) { schedOpen = !schedOpen; return render(); }
    if ((b = e.target.closest('[data-sched]'))) {
      var sid = b.dataset.sched, sname = b.textContent;
      if (NT && String(sid) === String(NT.scheduleId)) { schedOpen = false; return render(); }
      b.classList.add('busy');
      return api({ action: 'nt.schedule', id: sid }).then(function (j) { NT = j; schedOpen = false; render(); toast('Planning : ' + sname); })
        .catch(function () { b.classList.remove('busy'); toast('Netatmo ne répond pas, réessaie', true); });
    }
    if (e.target.closest('[data-mtemp]')) { var sp0 = curPlan(); if (sp0) { MT = { away: sp0.away, hg: sp0.hg }; render(); } return; }
    if ((b = e.target.closest('[data-mt]'))) { var mk = b.dataset.mt.split(':'); if (MT) { MT[mk[0]] = mk[0] === 'hg' ? Math.max(5, Math.min(15, Math.round((MT.hg + +mk[1]) * 2) / 2)) : Math.max(10, Math.min(25, Math.round((MT.away + +mk[1]) * 2) / 2)); render(); } return; }
    if (e.target.closest('[data-mtcancel]')) { MT = null; return render(); }
    if (e.target.closest('[data-mtsave]')) return modeTempsSave();
    if (e.target.closest('[data-ret-edit]')) { RET = retNew(NT && NT.presence && NT.presence.ret); return render(); }
    if (e.target.closest('[data-ret-close]')) { RET = null; return render(); }
    if ((b = e.target.closest('[data-ret-mode]')) && RET && RET.mode !== b.dataset.retMode) { RET.mode = b.dataset.retMode; RET.m = RET.mode === 'arr' ? (RET.m + RET.a) % 1440 : (RET.m - 60 + 1440) % 1440; return render(); }
    if ((b = e.target.closest('[data-ret-day]')) && RET) { RET.d = day0(day0(Date.now()) + (+b.dataset.retDay) * 86400000 + 43200000); return render(); }
    if ((b = e.target.closest('[data-ret-step]')) && RET) { RET.m = (RET.m + (+b.dataset.retStep) + 1440) % 1440; return render(); }
    if ((b = e.target.closest('[data-ret-arr]')) && RET) { RET.a = Math.max(0, Math.min(12 * 60, RET.a + (+b.dataset.retArr))); return render(); }
    if (e.target.closest('[data-ret-save]')) return retSave();
    if (e.target.closest('[data-ret-now]')) return retNow();
    if (e.target.closest('[data-ret-cancel]')) {
      if (!confirmed(e.target.closest('[data-ret-cancel]'))) return;
      try { localStorage.removeItem('maison-ret'); localStorage.setItem('maison-retx', String(Date.now())); } catch (er) {}
      return api({ action: 'nt.return', cancel: true }).then(function (j) { NT = j; render(); toast('Relance annulée'); }).catch(function () { toast('Netatmo ne répond pas, réessaie', true); });
    }
    if ((b = e.target.closest('[data-nt-mode]'))) {
      if (!confirmed(b)) return;
      var mode = b.dataset.ntMode;
      return api({ action: 'nt.mode', mode: mode }).then(function (j) { NT = j; render(); toast('Chauffage : ' + MODE_LABEL[mode]); })
        .catch(function () { toast('Netatmo ne répond pas, réessaie', true); });
    }
    if ((b = e.target.closest('[data-room]'))) {
      openRoom = openRoom === b.dataset.room ? '' : b.dataset.room; store.set('maison.open', openRoom);
      // Pièce avec un appareil Smart Life (sauna, compteurs) : état frais tout de suite
      CFG.groups.forEach(function (g) { g.rooms.forEach(function (rm) {
        if (rm.id === openRoom && rm.items.some(function (it) { return /^tuya-/.test(it.type); })) refreshTuya(true);
        if (rm.id === openRoom && rm.items.some(function (it) { return /^iaqua-/.test(it.type); })) refreshIq(true);
      }); });
      return render();
    }
    if (e.target.closest('[data-ew-edit]')) { ewForm = true; renderAgenda(); var eu = document.getElementById('ew-user'); if (eu) eu.focus(); return; }
    if (e.target.closest('[data-ew-cancel]')) { ewForm = false; return renderAgenda(); }
    if (e.target.closest('[data-ew-clear]')) { try { localStorage.removeItem('maison-eedweb'); } catch (er) {} api({ action: 'eedweb.account', clear: true }).then(function (j) { EW = j; renderAgenda(); toast('Compte eedomus délié'); }).catch(function () {}); return; }
    if ((b = e.target.closest('[data-ew-save]'))) {
      var wu = (document.getElementById('ew-user') || {}).value || '', wp = (document.getElementById('ew-pass') || {}).value || '';
      if (!wu.trim() || !wp) return toast('Identifiant et mot de passe', true);
      b.textContent = 'Connexion…'; b.disabled = true;
      var wof = md5(wp), wn = wp.length;
      api({ action: 'eedweb.account', user: wu.trim(), of: wof, n: wn }).then(function (j) {
        EW = j; if (j.configured) { ewForm = false; try { localStorage.setItem('maison-eedweb', JSON.stringify({ user: wu.trim(), of: wof, n: wn })); } catch (er) {} toast('Compte eedomus relié'); } else toast(j.err || 'Connexion refusée', true); renderAgenda();
      }).catch(function () { toast('Serveur injoignable', true); renderAgenda(); });
      return;
    }
    if (e.target.closest('[data-ag-notes]')) { AGN = true; renderAgenda(); var en = sheet.querySelector('.ag-notes'); if (en) en.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
    if (e.target.closest('[data-ag-ncancel]')) { AGN = false; return renderAgenda(); }
    if (e.target.closest('[data-ag-nsave]')) {
      var nn = {}; [1, 2, 3].forEach(function (t) { var x = document.getElementById('ag-n' + t); nn[t] = x ? x.value.trim() : ''; });
      var nat = Date.now(); try { localStorage.setItem('maison-agnotes', JSON.stringify({ notes: nn, at: nat })); } catch (er) {}
      AG.notes = nn; AG.notesAt = nat; AGN = false; renderAgenda();
      api({ action: 'agenda.notes', notes: nn, at: nat }).then(function (j) { agKeep(j); renderAgenda(); toast('Textes enregistrés'); }).catch(function () { toast('Pas enregistré sur le serveur, nouvel essai plus tard', true); });
      return;
    }
    if (e.target.closest('[data-eedr]')) { ER = { view: 'list', f: 'sum', q: '', id: null, g: null, op: {} }; sheet.scrollTop = 0; openSheet('eedr'); return; }
    if (e.target.closest('[data-ed-new]')) { ER.gid = 0; var gg = ER.g && EP && (EP.groups || []).filter(function (g) { return erGroup(g.n) === ER.g; })[0]; if (gg) ER.gid = gg.id; edStart(null); return; }
    if (e.target.closest('[data-ed-edit]')) { if (ERULE[ER.id] && (ERULE[ER.id].crit || []).some(function (c) { return c.k === 'a'; })) { toast('Cette règle utilise une durée : elle se modifie dans eedomus.', true); return; } if (ERULE[ER.id]) edStart(ERULE[ER.id]); return; }
    if (e.target.closest('[data-ed-menu]')) { if (ERULE[ER.id]) edMenuStart(ERULE[ER.id]); return; }
    if (e.target.closest('[data-ed-cancel]')) { if (EDP) { EDP = null; return renderEedr(); } var wasId = ED && ED.id; ED = null; ER.view = wasId ? 'rule' : 'list'; renderEedr(); return; }
    if (e.target.closest('[data-ed-unpick]')) { EDP = null; renderEedr(); sheet.scrollTop = EDP_Y || 0; return; }
    if ((b = e.target.closest('[data-ed-pick]'))) { var pk = b.dataset.edPick.split(':'); EDP = { kind: pk[0], i: Number(pk[1]), q: '' }; EDP_Y = sheet.scrollTop; edLoadP(); renderEedr(); sheet.scrollTop = 0; return; }
    if ((b = e.target.closest('[data-ed-p]'))) {
      var pid = Number(b.dataset.edP), x = ED[EDP.kind][EDP.i];
      if (x.p !== pid) { x.p = pid; x.pn = edPn(pid); if (EDP.kind === 'crit') { x.t = ''; } else { x.v = ''; x.macro = false; } }
      if (edKind(pid) === 'list') edVals(pid);
      EDP = null; edArm = false; edErr = ''; renderEedr(); sheet.scrollTop = EDP_Y || 0; return;
    }
    if ((b = e.target.closest('[data-ed-add]'))) {
      var ak = b.dataset.edAdd;
      if (ak === 'cron') ED.cron.push({ d: -1, h: 8, m: 0 });
      else if (ak === 'crit') ED.crit.push({ p: 0, pn: '', op: '==', t: '', k: ED.crit.length || ED.cron.length ? 'e' : 'u', o: 'AND' });
      else ED.act.push({ p: 0, pn: '', v: '' });
      edArm = false; edErr = ''; renderEedr();
      if (ak !== 'cron') { EDP = { kind: ak, i: ED[ak].length - 1, q: '' }; EDP_Y = sheet.scrollTop; edLoadP(); renderEedr(); sheet.scrollTop = 0; }
      return;
    }
    if ((b = e.target.closest('[data-ed-del]'))) { var dk = b.dataset.edDel.split(':'); ED[dk[0]].splice(Number(dk[1]), 1); if (dk[0] === 'crit' && ED.crit[0]) ED.crit[0].o = 'AND'; edArm = false; edErr = ''; renderEedr(); return; }
    if (e.target.closest('[data-ed-save]')) { edSave(); return; }
    if ((b = e.target.closest('[data-er-del]'))) {
      var did = Number(b.dataset.erDel);
      if (!ER.delArm) { ER.delArm = true; renderEedr(); setTimeout(function () { if (ER.delArm) { ER.delArm = false; renderEedr(); } }, 5000); return; }
      ER.delArm = false; b.disabled = true;
      api({ action: 'eedweb.delete', ids: [did] }).then(function (j) { EDR = { list: j.list, at: Date.now() }; pcSet('eedr', EDR); delete ERULE[did]; ER.view = 'list'; renderEedr(); toast('Règle supprimée'); })
        .catch(function () { renderEedr(); toast('eedomus ne répond pas, réessaie', true); });
      return;
    }
    if ((b = e.target.closest('[data-er-i]'))) { var ii = Number(b.dataset.erI); if (ER.op[ii]) delete ER.op[ii]; else { ER.op[ii] = 1; if (!ERULE[ii]) erRuleLoad(ii); } erRefresh(); return; }
    if ((b = e.target.closest('[data-er-tog]'))) { erToggle(Number(b.dataset.erTog)); return; }
    if ((b = e.target.closest('[data-er-open]'))) { ER.delArm = false; ER.view = 'rule'; ER.id = Number(b.dataset.erOpen); ER.err = false; ER.y = sheet.scrollTop; sheet.scrollTop = 0; renderEedr(); erRuleLoad(ER.id); return; }
    if (e.target.closest('[data-er-back]')) { ER.view = 'list'; renderEedr(); sheet.scrollTop = ER.y || 0; return; }
    if ((b = e.target.closest('[data-er-f]'))) { ER.f = b.dataset.erF; ER.g = null; return renderEedr(); }
    if ((b = e.target.closest('[data-er-g]'))) { ER.g = b.dataset.erG || null; if (ER.g && ER.f === 'sum') ER.f = 'all'; if (!ER.g) ER.f = 'sum'; return renderEedr(); }
    if (e.target.closest('[data-agenda]')) { AGE = null; AGM = 0; sheet.scrollTop = 0; openSheet('agenda'); return; }
    if ((b = e.target.closest('[data-ag-day]'))) {
      var aoff = Number(b.dataset.agDay), at2 = Number(b.dataset.agT), acur = AG && AG.cur && (aoff ? AG.cur.tomorrow : AG.cur.today);
      if (!AG || at2 === acur || b.classList.contains('busy')) return;
      b.classList.add('busy'); b.textContent = 'Envoi…';
      api({ action: 'agenda.day', off: aoff, type: at2, per: AG.per }).then(function (j) { agKeep(j); renderAgenda(); render(); toast((aoff ? 'Demain' : 'Aujourd\'hui') + ' : journée ' + AGT[at2].toLowerCase()); })
        .catch(function () { toast('eedomus ne répond pas, réessaie', true); renderAgenda(); });
      return;
    }
    if ((b = e.target.closest('[data-ag-m]'))) { AGM = Math.max(0, Math.min(11, AGM + Number(b.dataset.agM))); return renderAgenda(); }
    if ((b = e.target.closest('[data-ag-pick]'))) { var pd = b.dataset.agPick, pt = agTypeOf(pd); AGE = { i: -1, from: pd, to: pd, type: pt === 3 ? 2 : 3, name: '' }; renderAgenda(); var ed = sheet.querySelector('.ag-ed'); if (ed) ed.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
    if (e.target.closest('[data-ag-new]')) { var dn = agDay(1); AGE = { i: -1, from: dn, to: dn, type: 3, name: '' }; renderAgenda(); var ed2 = sheet.querySelector('.ag-ed'); if (ed2) ed2.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
    if ((b = e.target.closest('[data-ag-edit]'))) { var ei = Number(b.dataset.agEdit), ex0 = AG.per[ei]; if (!ex0) return; AGE = { i: ei, from: ex0.from, to: ex0.to, type: ex0.type, name: ex0.name || '' }; renderAgenda(); var ed3 = sheet.querySelector('.ag-ed'); if (ed3) ed3.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
    if ((b = e.target.closest('[data-ag-et]'))) {
      // choix Travail / Maison / Absence : on change seulement les boutons, sans redessiner la page (elle ne bouge plus)
      if (AGE) { AGE.type = Number(b.dataset.agEt); [].forEach.call(sheet.querySelectorAll('[data-ag-et]'), function (x) { var t = Number(x.dataset.agEt); x.className = AGE.type === t ? 'on ' + AGC[t] : ''; }); }
      return;
    }
    if (e.target.closest('[data-ag-cancel]')) { AGE = null; return renderAgenda(); }
    if (e.target.closest('[data-ag-save]')) {
      if (!AGE) return; agEdRead();
      if (!AGE.from || !AGE.to) return toast('Choisis les dates', true);
      if (AGE.to < AGE.from) { var sw = AGE.to; AGE.to = AGE.from; AGE.from = sw; }
      var np = (AG.per || []).slice(), item = { from: AGE.from, to: AGE.to, type: AGE.type, name: AGE.name };
      if (AGE.i >= 0) np[AGE.i] = item; else np.push(item);
      agSaveList(np, 'Période enregistrée');
      var li = sheet.querySelector('.ag-list'); if (li) li.scrollIntoView({ block: 'center', behavior: 'smooth' }); // montrer la période ajoutée
      return;
    }
    if ((b = e.target.closest('[data-ag-del]'))) {
      if (!b.classList.contains('armed-confirm')) { b.classList.add('armed-confirm'); b.textContent = 'Toucher encore pour supprimer'; return; }
      var dp = (AG.per || []).slice(); dp.splice(Number(b.dataset.agDel), 1); agSaveList(dp, 'Période supprimée'); return;
    }
    if (e.target.closest('[data-timers]')) { TED = null; sheet.scrollTop = 0; openSheet('timers'); refreshIq(true); return; }
    if ((b = e.target.closest('[data-iq-save]'))) return iqSave(b.dataset.iqSave);
    if ((b = e.target.closest('[data-iq-cancel]'))) { Object.keys(iqStage).forEach(function (k) { if (k.indexOf(b.dataset.iqCancel + ':') === 0) delete iqStage[k]; }); render(); return; }
    if ((b = e.target.closest('[data-iq-step]'))) {
      var ps = b.dataset.iqStep.split(':'); return iqStep(ps[0], ps[1], parseFloat(ps[2]));
    }
    if ((b = e.target.closest('[data-iq-tog]'))) {
      if (!confirmed(b)) return;
      var pt = b.dataset.iqTog.split(':'), dv = pt[0], ky = pt[1];
      var curV = dv === 'exo' ? iqVal('exo', ky, IQ.exo[ky]) : iqVal('hp', 'on', IQ.hp.on ? 1 : 0);
      var nv = curV ? 0 : 1;
      var names = { 'exo:boost': 'Boost', 'exo:pump': 'Filtration', 'exo:aux1': 'Éclairage piscine', 'hp:on': 'Pompe à chaleur' };
      iqPend[dv + ':' + ky] = { v: nv, until: Date.now() + 20000 }; render();
      var tl = names[dv + ':' + ky] + (nv ? ' : marche' : ' : arrêt');
      iqNote[dv] = { ok: null, at: Date.now(), txt: 'Envoi à l’appareil…' };
      return iqSend(dv, ky, nv, tl).then(function (okk) { if (okk !== false) iqCheck(dv, [{ dev: dv, key: ky, v: nv, label: tl }]); });
    }
    if ((b = e.target.closest('[data-energy]'))) return openEnergy(b.dataset.energy, b.dataset.ename);
    if ((b = e.target.closest('[data-tuya]'))) {
      if (!confirmed(b)) return;
      var key = b.dataset.tuya, want = !tuOn(key), nameT = b.querySelector('b').textContent;
      tuPend[key] = { on: want, until: Date.now() + 10000 }; render();
      return api({ action: 'tu.switch', key: key, on: want }).then(function () {
        toast(nameT + (want ? ' allumé' : ' éteint')); setTimeout(refreshTuya, 2500); setTimeout(refreshTuya, 8000);
      }).catch(function () { delete tuPend[key]; render(); toast(nameT + ' ne répond pas, réessaie', true); });
    }
    if ((b = e.target.closest('[data-light]'))) {
      var it = findItem(+b.dataset.light), on = isOn(it);
      return send(it.id, on ? (it.off !== undefined ? it.off : 0) : (it.on !== undefined ? it.on : 100));
    }
    if ((b = e.target.closest('[data-shutter]'))) return send(+b.dataset.shutter, +b.dataset.v);
    if ((b = e.target.closest('[data-action]'))) {
      if (!confirmed(b)) return;
      return send(+b.dataset.action, b.dataset.v, { optimistic: false, msg: b.dataset.msg });
    }
  }
  app.addEventListener('click', appClick);
  sheet.addEventListener('click', function (e) {
    var b;
    if (e.target.closest('[data-close]')) return closeSheet();
    if (sheet.dataset.view === 'room' || sheet.dataset.view === 'logs' || sheet.dataset.view === 'notifs' || sheet.dataset.view === 'locday' || sheet.dataset.view === 'agenda' || sheet.dataset.view === 'eedr') return appClick(e); // panneaux : mêmes commandes que l'appli
    if ((b = e.target.closest('[data-live]'))) { liveCam = b.dataset.live; liveHd = true; return renderCams(); }
    if (e.target.closest('[data-hd]')) { liveHd = !liveHd; return renderCams(); }
    if ((b = e.target.closest('[data-rec]'))) return openRec(b.dataset.rec);
    if ((b = e.target.closest('[data-entab]'))) { ENG.tab = b.dataset.entab; return renderEnergy(); }
    if (e.target.closest('[data-water]') && sheet.dataset.view === 'cost') { var ct = COST && COST.tab, co = COST && COST.off; openWater(); if (WAT && ct) { WAT.tab = ct; WAT.off = co || 0; renderWater(); } return; }
    if ((b = e.target.closest('[data-energy]')) && sheet.dataset.view === 'cost') return openEnergy(b.dataset.energy, b.dataset.ename);
    if (e.target.closest('[data-costappl]')) { sheet.scrollTop = 0; return openSheet('costappl'); }
    if (e.target.closest('[data-carcost]')) { sheet.scrollTop = 0; return openSheet('car'); }
    if (e.target.closest('[data-car-svc]')) {
      return api({ action: 'car.cfg', svcDone: true }).then(function (j) { if (COST && COST.data) COST.data.car = j.car; toast('Entretien noté : prochain dans 1 an ou 15 000 km'); if (sheet.dataset.view === 'car') renderCar(); }).catch(function () { toast('La maison ne répond pas, réessaie', true); });
    }
    var cpb = e.target.closest('[data-carper]'); if (cpb) { carPer = cpb.getAttribute('data-carper'); return renderCar(); }
    if (e.target.closest('[data-cardet] summary')) { carDet = !carDet; }
    if (e.target.closest('[data-byd-edit]')) { carEdit = true; return renderCar(); }
    if (e.target.closest('[data-byd-cancel]')) { carEdit = false; return renderCar(); }
    if (e.target.closest('[data-byd-save]')) {
      var bu = ((document.getElementById('byd-user') || {}).value || '').trim(), bp = (document.getElementById('byd-pass') || {}).value || '';
      if (!/^[^ @]+@[^ @]+[.][^ @]+$/.test(bu)) return toast('Indique l’adresse e-mail du compte BYD', true);
      if (!bp || bp.length > 21) return toast('Indique le mot de passe BYD (21 caractères au plus)', true);
      toast('Enregistrement…');
      return api({ action: 'byd.set', user: bu, pass: bp }).then(function () {
        carEdit = false; toast('Compte BYD enregistré : le relais s’y connecte dans les 15 à 30 min');
        return costLoad();
      }).then(function () { if (sheet.dataset.view === 'car') renderCar(); }).catch(function (er) { toast('Refusé : ' + ((er && er.message) === 'bad_pass' ? 'mot de passe trop long ou avec des guillemets' : 'vérifie l’adresse et le mot de passe'), true); });
    }
    if ((b = e.target.closest('[data-carcons]'))) {
      var cv = Number(b.dataset.carcons);
      return api({ action: 'car.cfg', kwh100: cv }).then(function (j) { if (COST && COST.data) { COST.data.car = j.car; try { localStorage.setItem('maison-cost', JSON.stringify(COST.data)); } catch (x) {} } toast('Réglage mis à ' + fmt(cv, 1) + ' kWh/100 km'); if (sheet.dataset.view === 'car') renderCar(); }).catch(function () { toast('La maison ne répond pas, réessaie', true); });
    }
    if ((b = e.target.closest('[data-carskip]')) || (b = e.target.closest('[data-carcfg]'))) {
      var cb = { action: 'car.cfg' };
      if (b.dataset.carskip) cb.skip = b.dataset.carskip;
      else { var cp = b.dataset.carcfg.split(':'), ck2 = COST.data.car.cfg; cb[cp[0]] = Math.round((ck2[cp[0]] + Number(cp[1])) * 100) / 100; ck2[cp[0]] = cb[cp[0]]; renderCar(); }
      api(cb).then(function (j) { if (COST && COST.data) { COST.data.car = j.car; try { localStorage.setItem('maison-cost', JSON.stringify(COST.data)); } catch (x) {} } if (sheet.dataset.view === 'car') renderCar(); }).catch(function () { toast('La maison ne répond pas, réessaie', true); });
      return;
    }
    if (e.target.closest('[data-costback]')) { sheet.scrollTop = 0; return openSheet('cost'); }
    if ((b = e.target.closest('[data-applq]'))) {
      var aq = b.dataset.applq.split(':'), it2 = APPL.filter(function (x) { return x.id === aq[0]; })[0], cfa = COST.data.cfg;
      cfa.appl = cfa.appl || {}; var nq = Math.max(0, Math.min(60, applQ(COST.data, it2) + +aq[1])); if (nq === applQ(COST.data, it2)) return;
      cfa.appl[aq[0]] = nq; renderCostAppl(); var pa = {}; pa[aq[0]] = nq;
      return api({ action: 'cost.cfg', appl: pa }).then(function (j) { COST.data = j; try { localStorage.setItem('maison-cost', JSON.stringify(j)); } catch (e) {} if (sheet.dataset.view === 'costappl') renderCostAppl(); })
        .catch(function () { toast('Réglage non enregistré, réessaie', true); });
    }
    if (WAT && sheet.dataset.view === 'water' && (b = e.target.closest('.en-card.wat [data-bi]'))) { var bi = +b.dataset.bi; WAT.sel = WAT.sel === bi ? null : bi; return renderWater(); }
    if ((b = e.target.closest('[data-wtab]'))) { WAT.tab = b.dataset.wtab; WAT.off = 0; WAT.sel = null; return renderWater(); }
    if ((b = e.target.closest('[data-wstep]'))) { var wo = WAT.off + +b.dataset.wstep; if (wo > 0) return; WAT.off = wo; WAT.sel = null; return renderWater(); }
    if ((b = e.target.closest('[data-costtab]'))) { COST.tab = b.dataset.costtab; COST.off = 0; return renderCost(); }
    if ((b = e.target.closest('[data-coststep]'))) { var nv2 = COST.off + +b.dataset.coststep; if (nv2 > 0) return; COST.off = nv2; return renderCost(); }
    if ((b = e.target.closest('[data-costset]'))) {
      var fs = b.dataset.costset.split(':'), cf = COST.data.cfg, nvv = Math.round((cf[fs[0]] + +fs[1]) * 10000) / 10000, q = { action: 'cost.cfg' };
      q[fs[0]] = nvv; cf[fs[0]] = nvv; if (fs[0] === 'kw') cf.kwSrc = 'manuel'; renderCost();
      return costLoad(q).catch(function () { toast('Réglage non enregistré, réessaie', true); costLoad().catch(function () {}); });
    }
    if (e.target.closest('[data-costmeter-reset]')) { if (!confirm('Effacer tous les relevés du compteur ?')) return; return costLoad({ action: 'cost.meter', reset: true }).catch(function () { toast('Impossible pour le moment', true); }); }
    if (e.target.closest('[data-costmeter]')) {
      var inp = document.getElementById('cost-idx'), v = inp && inp.value.trim();
      if (!v) return toast('Tape le chiffre du compteur', true);
      return costLoad({ action: 'cost.meter', index: v }).then(function () { toast('Relevé enregistré'); })
        .catch(function (err) { toast(/index_lower/.test(err.message) ? 'Ce chiffre est plus petit que le relevé précédent' : 'Chiffre non valable, vérifie-le', true); });
    }
    if (e.target.closest('[data-heatlog]')) return openHeatLog();
    var hls = e.target.closest('[data-hls]');
    if (hls && HL) { var st = Number(hls.dataset.hls); HL.open = HL.open === st ? null : st; HL.gt = null; return renderHeatLog(); }
    if (e.target.closest('[data-hlback]')) { HL = null; sheet.scrollTop = 0; return openSheet('graph'); }
    if ((b = e.target.closest('[data-outsel]'))) { if (!outToggle(b.dataset.outsel)) return toast('Garde au moins une courbe'); return renderGraph(); }
    if ((b = e.target.closest('[data-grange]'))) { GR.range = b.dataset.grange; GR.end = null; return loadGraph(); }
    if ((b = e.target.closest('[data-hxmode]'))) { HX.mode = b.dataset.hxmode; HX.sel = null; return renderGraph(); }
    if ((b = e.target.closest('[data-hxsel]'))) { var hs = +b.dataset.hxsel; HX.sel = HX.sel === hs ? null : hs; return renderGraph(); }
    if ((b = e.target.closest('[data-groom]'))) { GR.room = b.dataset.groom; GR.end = null; return loadGraph(); }
    if ((b = e.target.closest('[data-gstep]'))) {
      var span = GR_RANGES.filter(function (r) { return r[0] === GR.range; })[0][2], now = Math.floor(Date.now() / 1000);
      var ne = (GR.end || now) + (+b.dataset.gstep) * span; GR.end = ne >= now ? null : ne; return loadGraph();
    }
    // --- Plannings Netatmo ---
    if ((b = e.target.closest('[data-pactivate]'))) {
      var pid = b.dataset.pactivate; b.classList.add('busy');
      return api({ action: 'nt.schedule', id: pid }).then(function (j) { NT = j; render(); toast('Planning activé'); return loadPlans(true); })
        .then(function () { if (sheet.dataset.view === 'plans') renderPlans(); }).catch(function () { b.classList.remove('busy'); toast('Netatmo ne répond pas, réessaie', true); });
    }
    if ((b = e.target.closest('[data-pdup]'))) {
      var ps = PLANS.schedules.filter(function (x) { return String(x.id) === b.dataset.pdup; })[0];
      return ps && createPlan(ps, ps.name.slice(0, 22) + ' (copie)');
    }
    if (e.target.closest('[data-pnew]')) {
      var act = PLANS.schedules.filter(function (x) { return x.selected; })[0] || PLANS.schedules[0];
      return act && createPlan(act, 'Nouveau planning');
    }
    if ((b = e.target.closest('[data-plswdel]'))) {
      var ps = PLANS && PLANS.schedules.filter(function (x) { return String(x.id) === b.dataset.plswdel; })[0]; if (!ps) return;
      if (ps.selected) return toast('C’est le planning actif : active d’abord un autre planning', true);
      if (!confirmed(b)) return;
      toast('Suppression du planning…');
      return api({ action: 'nt.deleteschedule', id: ps.id }).then(function () { toast('« ' + ps.name + ' » supprimé'); return loadPlans(true); })
        .then(function () { if (sheet.dataset.view === 'plans') renderPlans(); }).catch(function () { toast('Netatmo a refusé, réessaie', true); });
    }
    if ((b = e.target.closest('[data-prestore]'))) {
      toast('Rétablissement…');
      return api({ action: 'nt.restoreschedule', at: +b.dataset.prestore }).then(function () { toast('Planning rétabli'); return loadPlans(true); })
        .then(function () { if (sheet.dataset.view === 'plans') renderPlans(); }).catch(function () { toast('Impossible de le rétablir pour le moment', true); });
    }
    if ((b = e.target.closest('[data-pedit]'))) return openPlan(b.dataset.pedit);
    if ((b = e.target.closest('[data-pback]'))) {
      if (PE && PE.dirty && !confirmed(b)) { var lb = b.querySelector('span'); if (lb) lb.textContent = 'Quitter sans enregistrer ?'; return; }
      PE = null; sheet.dataset.view = 'plans'; sheet.scrollTop = 0; return renderPlans();
    }
    if (e.target.closest('[data-psave]')) { if (PE && PE.dirty) savePlan(); return; }
    if ((b = e.target.closest('[data-ptab]'))) { PE.tab = b.dataset.ptab; PE.copy = null; return renderPlan(); }
    // ---- Journées types ----
    if ((b = e.target.closest('[data-pt-cycle]'))) { var cy = +b.dataset.ptCycle, ids = PE.T.types.map(function (t) { return t.id; }); PE.T.days[cy] = ids[(ids.indexOf(PE.T.days[cy]) + 1) % ids.length]; return ptCompile(); }
    if (e.target.closest('[data-pt-open]') && sheet._nfSwiped && Date.now() - sheet._nfSwiped < 400) return; // fin d'un glissement, pas un appui
    if ((b = e.target.closest('[data-pt-open]'))) { PE.T.open = +b.dataset.ptOpen; PE.T.blk = null; PE.T.add = null; sheet.scrollTop = 0; return renderPlan(); }
    if (e.target.closest('[data-pt-home]')) { PE.T.open = null; PE.T.blk = null; PE.T.add = null; sheet.scrollTop = 0; return renderPlan(); }
    if (e.target.closest('[data-pt-new]')) {
      if (PE.T.types.length >= 7) return toast('7 journées types au maximum', true);
      var src0 = ptType(PE.T.days[0]), nt0 = { id: PE.T.nid++, name: 'Nouvelle journée', col: PT_COL[PE.T.types.length % PT_COL.length], sl: JSON.parse(JSON.stringify(src0.sl)) };
      PE.T.types.push(nt0); ptSaveNames(); PE.T.open = nt0.id; PE.T.blk = null; sheet.scrollTop = 0; return renderPlan();
    }
    if (e.target.closest('[data-pt-colpick]')) { PE.T.colpick = !PE.T.colpick; return renderPlan(); }
    if ((b = e.target.closest('[data-pt-col]'))) { var tc = ptType(PE.T.open); if (tc) { tc.col = b.dataset.ptCol; PE.T.colpick = false; ptSaveNames(); return renderPlan(); } return; }
    if ((b = e.target.closest('[data-ptswdel]'))) return ptSwipeDel(+b.dataset.ptswdel);
    if ((b = e.target.closest('[data-pt-del]'))) {
      if (!confirmed(b)) return;
      PE.T.types = PE.T.types.filter(function (t) { return t.id !== PE.T.open; }); ptSaveNames(); PE.T.open = null; return renderPlan();
    }
    if ((b = e.target.closest('[data-pt-zone]'))) { PE.tab = 'zones'; PE.zopen = +b.dataset.ptZone; return renderPlan(); }
    if (e.target.closest('[data-pt-blkclose]')) { PE.T.blk = null; PE.T.temps = false; return renderPlan(); }
    if (e.target.closest('[data-pt-temps]')) { PE.T.temps = !PE.T.temps; return renderPlan(); }
    if (e.target.closest('[data-pt-blkdel]')) {
      var tb = ptType(PE.T.open); if (!tb || PE.T.blk == null || tb.sl.length < 2) return;
      // premier bloc supprimé : le suivant commence alors à 00:00
      tb.sl.splice(PE.T.blk, 1); if (PE.T.blk === 0) tb.sl[0][0] = 0; PE.T.blk = null; return ptCompile();
    }
    if ((b = e.target.closest('[data-pt-setz]'))) { var tz = ptType(PE.T.open); if (tz && tz.sl[PE.T.blk]) { tz.sl[PE.T.blk][1] = +b.dataset.ptSetz; return ptCompile(); } return; }
    if (e.target.closest('[data-pt-add]')) {
      // formulaire : de / à / ambiance ; proposé au milieu du bloc choisi (ou du plus long), 2 h, à l'heure pile
      var ta = ptType(PE.T.open); if (!ta) return;
      var bi = PE.T.blk != null ? PE.T.blk : 0, best = -1;
      if (PE.T.blk == null) ta.sl.forEach(function (x, i) { var len = (i + 1 < ta.sl.length ? ta.sl[i + 1][0] : 1440) - x[0]; if (len > best) { best = len; bi = i; } });
      var a0 = ta.sl[bi][0], a1 = bi + 1 < ta.sl.length ? ta.sl[bi + 1][0] : 1440, st = Math.min(1380, Math.max(0, Math.round((a0 + a1) / 2 / 60) * 60 - 60));
      var conf = PE.data.zones.filter(function (z) { return z.type === 0; })[0] || PE.data.zones[0];
      var zz = ta.sl[bi][1] === conf.id ? (PE.data.zones.filter(function (z) { return z.type === 1; })[0] || conf).id : conf.id;
      PE.T.add = { a: st, b: Math.min(1440, st + 120), z: zz }; PE.T.blk = null; PE.T.temps = false;
      renderPlan(); setTimeout(function () { var p = sheet.querySelector('.pt-addp'); if (p) p.scrollIntoView({ block: 'end', behavior: 'smooth' }); }, 50); return;
    }
    if (e.target.closest('[data-pt-addclose]')) { PE.T.add = null; return renderPlan(); }
    if ((b = e.target.closest('[data-pt-addz]'))) { PE.T.add.z = +b.dataset.ptAddz; return renderPlan(); }
    if ((b = e.target.closest('[data-pt-astep]'))) {
      var ap = b.dataset.ptAstep.split(':'), A = PE.T.add, nv = A[ap[0]] + (+ap[1]);
      if (ap[0] === 'a') A.a = Math.max(0, Math.min(A.b - 15, nv)); else A.b = Math.min(1440, Math.max(A.a + 15, nv));
      return renderPlan();
    }
    if (e.target.closest('[data-pt-addok]')) {
      var tn = ptType(PE.T.open), A2 = PE.T.add; if (!tn || !A2) return;
      tn.sl = ptInsert(tn.sl, A2.a, A2.b, A2.z); PE.T.add = null;
      tn.sl.forEach(function (x, j) { if (x[0] <= A2.a) PE.T.blk = j; });
      toast('Bloc ajouté · pense à Enregistrer'); return ptCompile();
    }
    if ((b = e.target.closest('[data-pt-step]'))) {
      // − / + : déplace le début du bloc i d'un quart d'heure, sans dépasser ses voisins
      var tsx = ptType(PE.T.open), sp = b.dataset.ptStep.split(':'), si = +sp[0]; if (!tsx || !tsx.sl[si] || !si) return;
      var lo2 = tsx.sl[si - 1][0] + 15, hi2 = (si + 1 < tsx.sl.length ? tsx.sl[si + 1][0] : 1440) - 15, nm = tsx.sl[si][0] + (+sp[1]);
      if (nm < lo2 || nm > hi2) return toast(nm < lo2 ? 'Le bloc d’avant serait trop court : supprime-le d’abord' : 'Le bloc suivant serait trop court : supprime-le d’abord', true);
      tsx.sl[si][0] = nm; return ptCompile();
    }
    if (e.target.closest('[data-pt-drag]')) return; // poignée : géré par le glisser
    if ((b = e.target.closest('[data-pt-blk]'))) { var nb = +b.dataset.ptBlk; PE.T.add = null; PE.T.blk = PE.T.blk === nb ? null : nb; PE.T.temps = false; return renderPlan(); }
    if ((b = e.target.closest('[data-pday]'))) { PE.day = +b.dataset.pday; PE.copy = null; return renderPlan(); }
    if ((b = e.target.closest('[data-pe-del]'))) { peTT().splice(+b.dataset.peDel, 1); peSort(); return peChanged(); }
    if (e.target.closest('[data-pe-add]')) {
      var base = PE.day * 1440, taken = peTT().map(function (t) { return t.o; }), mins = 12 * 60;
      while (taken.indexOf(base + mins) >= 0 && mins < 1410) mins += 30;
      if (taken.indexOf(base + mins) >= 0) return toast('Plus de place ce jour-là', true);
      var conf = PE.data.zones.filter(function (z) { return z.type === 0; })[0] || PE.data.zones[0];
      peTT().push({ o: base + mins, z: conf.id }); peSort(); return peChanged();
    }
    if (e.target.closest('[data-pe-copy]')) { PE.copy = PE.copy ? null : []; return renderPlan(); }
    if ((b = e.target.closest('[data-pe-cpday]'))) {
      var cd = +b.dataset.peCpday, ci = PE.copy.indexOf(cd);
      if (ci >= 0) PE.copy.splice(ci, 1); else PE.copy.push(cd); return renderPlan();
    }
    if (e.target.closest('[data-pe-cpall]')) { PE.copy = [0, 1, 2, 3, 4, 5, 6].filter(function (d) { return d !== PE.day; }); return renderPlan(); }
    if (e.target.closest('[data-pe-cpgo]')) {
      if (!PE.copy.length) return toast('Choisis au moins un jour', true);
      var s0 = PE.day * 1440, src = peTT().filter(function (t) { return t.o >= s0 && t.o < s0 + 1440; }).map(function (t) { return { r: t.o - s0, z: t.z }; });
      if (!src.some(function (t) { return t.r === 0; })) src.unshift({ r: 0, z: zoneAt(s0) });
      var targets = PE.copy.slice();
      PE.data.timetable = peTT().filter(function (t) { return targets.indexOf(Math.floor(t.o / 1440)) < 0; });
      targets.forEach(function (d) { src.forEach(function (t) { peTT().push({ o: d * 1440 + t.r, z: t.z }); }); });
      peSort(); PE.copy = null; toast('Copié vers ' + targets.length + ' jour' + (targets.length > 1 ? 's' : '')); return peChanged();
    }
    if ((b = e.target.closest('[data-pe-zcol]'))) { var zc = b.dataset.peZcol.split(':'), zz = PE.data.zones.filter(function (z) { return z.id === +zc[0]; })[0]; if (zz) { zSetColor(zz, zc[1]); return renderPlan(); } return; }
    if ((b = e.target.closest('[data-pe-zopen]'))) { var zid = +b.dataset.peZopen; PE.zopen = PE.zopen === zid ? null : zid; return renderPlan(); }
    if ((b = e.target.closest('[data-pe-t]'))) {
      var pt = b.dataset.peT.split(':'), zz = zoneById(+pt[0]); if (!zz) return;
      zz.rooms[+pt[1]].t = clampT(zz.rooms[+pt[1]].t + parseFloat(pt[2])); return peChanged();
    }
    if ((b = e.target.closest('[data-pe-zall]'))) {
      var pa = b.dataset.peZall.split(':'), za = zoneById(+pa[0]); if (!za) return;
      za.rooms.forEach(function (r) { r.t = clampT(r.t + parseFloat(pa[1])); }); return peChanged();
    }
    if ((b = e.target.closest('[data-pe-zdel]'))) {
      if (!confirmed(b)) return;
      var zd = +b.dataset.peZdel; PE.data.zones = PE.data.zones.filter(function (z) { return z.id !== zd; }); PE.zopen = null; return peChanged();
    }
    if (e.target.closest('[data-pe-zhg]')) {
      // ambiance « Hors-gel » à placer dans les journées types : toutes les pièces à la température hors-gel du planning
      if (PE.data.zones.length >= 12) return toast('12 ambiances au maximum', true);
      var hid0 = Math.max.apply(null, PE.data.zones.map(function (z) { return z.id; })) + 1, ref0 = PE.data.zones.filter(function (z) { return z.type === 0; })[0] || PE.data.zones[0];
      PE.data.zones.push({ id: hid0, name: 'Hors-gel', type: 4, rooms: ref0.rooms.map(function (r) { return { id: r.id, t: Math.max(7, PE.data.hg) }; }) });
      PE.zopen = hid0; toast('Ambiance Hors-gel ajoutée : place-la dans une journée type, puis Enregistrer'); return peChanged();
    }
    if (e.target.closest('[data-pe-zadd]')) {
      if (PE.data.zones.length >= 12) return toast('12 ambiances au maximum', true);
      var nid = Math.max.apply(null, PE.data.zones.map(function (z) { return z.id; })) + 1;
      var ref = PE.data.zones.filter(function (z) { return z.type === 0; })[0] || PE.data.zones[0];
      PE.data.zones.push({ id: nid, name: 'Nouvelle ambiance', type: 4, rooms: JSON.parse(JSON.stringify(ref.rooms)) });
      PE.zopen = nid; return peChanged();
    }
    if ((b = e.target.closest('[data-pe-hg]'))) { PE.data.hg = Math.max(5, Math.min(15, Math.round((PE.data.hg + parseFloat(b.dataset.peHg)) * 2) / 2)); return peChanged(); }
    if ((b = e.target.closest('[data-pe-away]'))) { PE.data.away = Math.max(10, Math.min(25, Math.round((PE.data.away + parseFloat(b.dataset.peAway)) * 2) / 2)); return peChanged(); }
    if ((b = e.target.closest('[data-tm]'))) {
      var k = b.dataset.tm, s = tByKey()[k];
      if (TED && TED.sch === k) TED = null;
      else TED = { sch: k, start: s.enabled ? s.start : '08:00', end: s.enabled ? s.end : '10:00', rpm: s.rpm || null };
      return renderTimers();
    }
    if ((b = e.target.closest('[data-ted-rpm]'))) {
      TED.rpm = Math.max(600, Math.min(3450, TED.rpm + parseInt(b.dataset.tedRpm, 10)));
      var rb = document.getElementById('ted-rpm'); if (rb) rb.textContent = TED.rpm; return;
    }
    if (e.target.closest('[data-ted-off]')) return saveTimer('00:00', '00:00');
    if (e.target.closest('[data-ted-save]')) {
      var st = (document.getElementById('ted-start') || {}).value, en = (document.getElementById('ted-end') || {}).value;
      if (!/^\d\d:\d\d$/.test(st || '') || !/^\d\d:\d\d$/.test(en || '')) return toast('Choisis une heure de début et de fin', true);
      if (st === en) return toast('Le début et la fin sont identiques : utilise « Désactiver »', true);
      return saveTimer(st, en);
    }
    if ((b = e.target.closest('[data-enstep]'))) return stepEnergy(+b.dataset.enstep);
    if (sheet.dataset.view === 'summary') {
      if ((b = e.target.closest('[data-sumday]'))) { SUM.date = b.dataset.sumday; SUM.st = null; SUM.err = false; SUM.tries = 0; return loadSummary(false); }
      if (e.target.closest('[data-sumbuild]')) { SUM.st = Object.assign({}, SUM.st, { state: 'building' }); renderSummary(); return loadSummary(true); }
      if ((b = e.target.closest('[data-sumrate]'))) { SUM.rate = +b.dataset.sumrate; var sv = document.getElementById('sumv'); if (sv) { sv.defaultPlaybackRate = SUM.rate; sv.playbackRate = SUM.rate; } Array.prototype.forEach.call(sheet.querySelectorAll('[data-sumrate]'), function (x) { x.classList.toggle('on', +x.dataset.sumrate === SUM.rate); }); return; }
      if ((b = e.target.closest('[data-sumat]'))) { var sv2 = document.getElementById('sumv'); if (sv2) { sheet.scrollTop = 0; try { sv2.currentTime = +b.dataset.sumat; } catch (er) {} var pp = sv2.play(); if (pp && pp.catch) pp.catch(function () {}); } return; }
    }
    if (e.target.closest('[data-pfs]')) return setPfs(!PFS);
    if (e.target.closest('[data-recback]')) return closeSheet(); // retour à l'onglet Caméras
    if ((b = e.target.closest('[data-recday]'))) { REC.date = b.dataset.recday; REC.list = null; REC.segs = null; return loadRec(); }
    // fiche des enregistrements
    if ((b = e.target.closest('[data-evplay]'))) return playEvent(b.dataset.evplay);
    if ((b = e.target.closest('[data-recall]'))) { REC.all = b.dataset.recall === '1'; return renderRec(); }
    if (e.target.closest('[data-trclose]')) { REC.trv = null; return renderRec(); }
    if (e.target.closest('[data-trgo]')) { var vp0 = trKey(REC.play); REC.trv = vp0; TR[vp0] = { state: 'building', step: 'démarrage' }; renderRec(); return trGet(vp0, true); }
    if ((b = e.target.closest('[data-trseek]'))) { var tv = document.getElementById('recv'); if (tv) { try { tv.currentTime = +b.dataset.trseek; tv.play(); } catch (er) {} } return; }
    if ((b = e.target.closest('[data-presplay]'))) {
      var cl = REC && REC.clips && REC.clips[+b.dataset.presplay]; if (!cl || !RELAY || !RELAY.url) return;
      REC.play = { url: relayUrl(cl.url), vpath: cl.url, relay: true, hdOk: false, key: cl.url, label: (clipTypes(cl) || 'Vidéo') + ' · ' + cl.begin.slice(11, 16) + ' · ' + new Date(cl.time * 1000).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }) };
      sheet.scrollTop = 0; return renderRec();
    }
    if (e.target.closest('[data-relay-pair]')) {
      toast('Demande du code…');
      return api({ action: 'relay.pair' }).then(function (j) { RELAY_PAIR = { code: j.code, exp: j.exp }; renderSettings(); })
        .catch(function () { toast('Serveur injoignable, réessaie', true); });
    }
    if ((b = e.target.closest('[data-recplay]'))) {
      var r = REC && (REC.all ? REC.segs : REC.list); r = r && r[+b.dataset.recplay]; if (!r) return;
      var label = (recTypes(r) ? recTypes(r) + ' · ' : '') + r.begin.slice(11, 16) + ' → ' + r.end.slice(11, 16) + ' · ' + new Date(r.begin.replace(' ', 'T')).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
      // gardé sur la Freebox : lecture immédiate (un mouvement démarre au bon moment dans sa tranche de 10 min)
      var g = r.url ? r : segAt(r.begin);
      if (g && RELAY && RELAY.url) {
        var off = g === r ? 0 : Math.max(0, secs(g.begin, r.begin) - 3);
        var mt = trMotion(r, g);
        REC.play = { url: relayUrl(g.url) + (off ? '#t=' + off : ''), vpath: g.url, seek: off, relay: true, seg: g.begin, label: label, key: r.begin, hd: false, hdOk: (camById(REC.cam) || {}).src === 'imou', imou: { begin: r.begin, end: r.end }, trq: mt.q, trbase: mt.a, trlab: mt.lab };
        sheet.scrollTop = 0; return renderRec();
      }
      b.classList.add('busy');
      // qualité réduite d'abord : démarre plus vite et consomme moins le forfait vidéo Imou ; « Passer en HD » relance en pleine qualité
      return api({ action: 'im.playback', cam: REC.cam, begin: r.begin, end: r.end, sd: true }).then(function (j) {
        REC.play = { url: j.url, label: label, key: r.begin, hd: false, hdOk: true, imou: { begin: r.begin, end: r.end } }; sheet.scrollTop = 0; renderRec();
      }).catch(function () { b.classList.remove('busy'); toast('Lecture impossible pour le moment, réessaie', true); });
    }
    if ((b = e.target.closest('[data-rate]'))) {
      REC.rate = +b.dataset.rate; store.set('maison.recrate', String(REC.rate));
      var vr = document.getElementById('recv'); if (vr) { try { vr.defaultPlaybackRate = REC.rate; vr.playbackRate = REC.rate; } catch (er) {} }
      Array.prototype.forEach.call(sheet.querySelectorAll('[data-rate]'), function (x) { x.classList.toggle('on', +x.dataset.rate === REC.rate); });
      return;
    }
    if (e.target.closest('[data-gasman]')) { // saisie à la main : du jour après le dernier relevé jusqu'à hier (14 jours au plus)
      var gr = (COST && COST.data && COST.data.cfg && COST.data.cfg.gasReal) || {}, ks = Object.keys(gr).sort(), last = ks[ks.length - 1], rows = [];
      var y = new Date(); y.setDate(y.getDate() - 1);
      var st = last ? new Date(+last.slice(0, 4), +last.slice(4, 6) - 1, +last.slice(6, 8) + 1) : new Date(y.getFullYear(), y.getMonth(), y.getDate() - 6);
      if (y - st > 13 * 864e5) st = new Date(y.getFullYear(), y.getMonth(), y.getDate() - 13);
      if (st > y) st = new Date(y.getFullYear(), y.getMonth(), y.getDate() - 2); // déjà à jour : les 3 derniers jours, pour corriger
      for (var t = new Date(st); t <= y; t.setDate(t.getDate() + 1)) { var k = ymdK(t); rows.push({ k: k, v: gr[k] != null ? gr[k] : null, doute: false }); }
      GSHOT = { monthly: false, manual: true, rows: rows }; return gasShotShow();
    }
    if ((b = e.target.closest('[data-save]'))) return saveStart(b.dataset.save);
    if ((b = e.target.closest('[data-rechd]'))) {
      var P = REC && REC.play; if (!P || P.hd) return;
      var vv = document.getElementById('recv'), at = vv ? Math.max(0, vv.currentTime - (P.relay ? P.seek || 0 : 0)) : 0; // la HD démarre au début du mouvement
      var go = function (url) { P.url = url; P.hd = true; P.relay = false; P.seek = 0; renderRec(); var v2 = document.getElementById('recv'); if (v2 && at) v2.addEventListener('loadedmetadata', function () { try { v2.currentTime = at; } catch (er) {} }, { once: true }); };
      if (P.urlHd) return go(P.urlHd);
      b.textContent = 'Chargement HD…';
      return api({ action: 'im.playback', cam: REC.cam, begin: P.imou.begin, end: P.imou.end }).then(function (j) { if (REC && REC.play === P) go(j.url); })
        .catch(function () { toast('HD indisponible pour le moment', true); renderRec(); });
    }
    if (e.target.closest('[data-grdf-edit]')) { grdfEdit = true; return renderCost(); }
    if (e.target.closest('[data-grdf-cancel]')) { grdfEdit = false; return renderCost(); }
    if (e.target.closest('[data-grdf-sync]')) {
      var GS = null; try { GS = JSON.parse(store.get('maison.grdf') || 'null'); } catch (er) {}
      var rq = { action: 'gas.account', sync: true }; if (GS && GS.user) { rq.user = GS.user; rq.pass = GS.pass; } // le compte part avec la demande : jamais « perdu »
      return api(rq).then(function (j) { if (!j.configured) return toast('Compte GRDF à relier de nouveau', true); grdfWait(j.syncAt); if (COST) costLoad().catch(function () {}); }).catch(function (er) { toast('GRDF ne répond pas : ' + ((er && er.detail) || 'réessaie plus tard'), true); });
    }
    if (e.target.closest('[data-grdf-save]')) {
      var gu = ((document.getElementById('gr-user') || {}).value || '').trim(), gp = (document.getElementById('gr-pass') || {}).value || '';
      if (!/^[^ @]+@[^ @]+[.][^ @]+$/.test(gu)) return toast('Indique l’adresse e-mail de ton compte GRDF', true);
      if (gp.length < 4) return toast('Indique ton mot de passe GRDF', true);
      toast('Connexion à ton espace GRDF…');
      return api({ action: 'gas.account', user: gu, pass: gp }).then(function (j) {
        store.set('maison.grdf', JSON.stringify({ user: gu, pass: gp })); grdfEdit = false; grdfResent = Date.now();
        grdfWait(j.syncAt); if (COST) costLoad().catch(function () {});
      }).catch(function (er) { toast('Refusé : ' + ((er && er.detail) || (er && er.message) || 'vérifie l’adresse et le mot de passe'), true); });
    }
    if (e.target.closest('[data-linky-edit]')) { linkyEdit = true; return renderSettings(); }
    if (e.target.closest('[data-linky-save]')) {
      var lt = ((document.getElementById('lk-tok') || {}).value || '').replace(/\s+/g, ''), lp = ((document.getElementById('lk-prm') || {}).value || '').replace(/[^0-9]/g, '');
      if (lt.length < 20) return toast('Colle la clé copiée sur conso.boris.sh', true);
      if (lp.length !== 14) return toast('Le numéro de compteur a 14 chiffres', true);
      toast('Vérification auprès d’Enedis…');
      return api({ action: 'linky.token', tok: lt, prm: lp }).then(function (j) {
        store.set('maison.linky', JSON.stringify({ tok: lt, prm: lp })); linkyEdit = false; LINKY = null; linkyAsk = 0;
        toast(j.ok ? 'Compteur relié, merci !' : 'Clé enregistrée, mais Enedis ne répond pas encore (' + (j.detail || '?') + ')', !j.ok); renderSettings();
      }).catch(function (er) {
        if (er && er.message === 'linky') { store.set('maison.linky', JSON.stringify({ tok: lt, prm: lp })); linkyEdit = false; LINKY = null; linkyAsk = 0; renderSettings(); return toast('Clé enregistrée, mais Enedis répond : ' + (er.detail || '?'), true); }
        toast('Refusé : ' + ((er && er.detail) || (er && er.message) || 'vérifie la clé et le numéro'), true); });
    }
    if (e.target.closest('[data-push-toggle]')) return pushToggle();
    if ((b = e.target.closest('[data-push-delay]'))) {
      var nd = +b.dataset.pushDelay; if (nd === PUSH.delay) return;
      var od = PUSH.delay; PUSH.delay = nd; renderSettings();
      return api({ action: 'push.cfg', delay: nd }).then(function (j) { PUSH.delay = j.delay; renderSettings(); }).catch(function () { PUSH.delay = od; renderSettings(); toast('Réglage non enregistré, réessaie', true); });
    }
    if (e.target.closest('[data-route-edit]')) { routeEdit = true; return renderSettings(); }
    if (e.target.closest('[data-route-save]')) {
      var rk = ((document.getElementById('rt-key') || {}).value || '').trim();
      if (!/^[A-Za-z0-9]{20,64}$/.test(rk)) return toast('Colle la clé copiée sur le site de TomTom', true);
      return api({ action: 'route.key', key: rk }).then(function (j) {
        var L = null; try { L = JSON.parse(store.get('maison.route') || 'null'); } catch (er) {}
        store.set('maison.route', JSON.stringify({ key: rk, from: (L && L.from) || j.from, to: (L && L.to) || j.to }));
        if (L && L.from && !j.from) api({ action: 'route.set', from: L.from, to: L.to }).catch(function () {});
        ROUTE = j; routeEdit = false; routeAsk = 0; toast('Clé enregistrée, merci !'); renderSettings();
      }).catch(function () { toast('Clé refusée, vérifie-la', true); });
    }
    if (e.target.closest('[data-route-test]')) {
      toast('Calcul du trajet avec le trafic…');
      return api({ action: 'route.test' }).then(function (j) { ROUTE = j; renderSettings(); toast(j.err ? 'TomTom ne répond pas (' + j.err + ')' : j.last ? 'Aller ' + j.last.travel + ' min, retour ' + (j.lastBack ? j.lastBack.travel : '?') + ' min maintenant' + (j.last.bad || (j.lastBack && j.lastBack.bad) ? ', problème détecté' : ', rien à signaler') : 'Adresses à renseigner', !!j.err); })
        .catch(function () { toast('Essai impossible, réessaie', true); });
    }
    if ((b = e.target.closest('[data-alrtog]'))) {
      if (!PUSH.on) return toast('Active d’abord les alertes sur cet iPhone (en haut)', true);
      var ak = b.dataset.alrtog, tags = ALR_TAGS[ak] || [], cut = !alrOff(ak), offs = {};
      PUSH.off = PUSH.off || {};
      tags.forEach(function (t) { offs[t] = cut; if (cut) PUSH.off[t] = true; else delete PUSH.off[t]; }); renderSettings();
      return pushSub().then(function (s) { return api({ action: 'push.prefs', endpoint: s ? s.endpoint : '', off: offs }); })
        .then(function (j) { PUSH.off = j.off || {}; renderSettings(); }).catch(function () { toast('Réglage non enregistré, réessaie', true); });
    }
    if ((b = e.target.closest('[data-camal]'))) {
      var cid = b.dataset.camal, cc = CAMAL.cams.filter(function (x) { return x.id === cid; })[0]; if (!cc) return;
      cc.on = !cc.on; renderSettings();
      return api({ action: 'cam.alerts', id: cid, on: cc.on }).then(function (j) { CAMAL = j; renderSettings(); }).catch(function () { toast('Réglage non enregistré, réessaie', true); });
    }
    if ((b = e.target.closest('[data-hmute]'))) {
      return api({ action: 'health.mute', key: b.dataset.hmute, on: b.dataset.on === '1' }).then(function (j) { HEALTH = j; renderSettings(); }).catch(function () { toast('Réglage non enregistré, réessaie', true); });
    }
    if (e.target.closest('[data-route-me]')) {
      if (!PUSH.on) return toast('Active d’abord les alertes sur cet iPhone (en haut)', true);
      var on = !PUSH.route; PUSH.route = on; renderSettings();
      return pushSub().then(function (s) { return api({ action: 'push.route', endpoint: s ? s.endpoint : '', on: on }); })
        .then(function (j) { PUSH.route = !!j.route; renderSettings(); toast(j.route ? 'Alerte trajet activée sur cet iPhone' : 'Alerte trajet désactivée sur cet iPhone'); })
        .catch(function () { PUSH.route = !on; renderSettings(); toast('Réglage non enregistré, réessaie', true); });
    }
    if (e.target.closest('[data-push-test]')) {
      toast('Envoi de la notification…');
      return pushSub().then(function (s) { return fetch(CFG.api, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ token: token, action: 'push.test', endpoint: s ? s.endpoint : '' }) }); })
        .then(function (r) { return r.json(); }).then(function (j) { toast(j.ok ? 'Notification envoyée : regarde en haut de l’écran' : 'Échec de l’envoi (' + (j.error || '?') + ')', !j.ok); })
        .catch(function () { toast('Échec de l’envoi, réessaie', true); });
    }
    if (e.target.closest('[data-update]')) {
      toast('Recherche de mise à jour…');
      swUpdate(function () { location.reload(); });
    }
  });
  // Champs de saisie de l'éditeur de planning (heure, ambiance, noms)
  sheet.addEventListener('change', function (e) {
    if (!PE) return;
    var t = e.target;
    if (t.id === 'pt-name' && PE.T) { var ty = ptType(PE.T.open), tn = t.value.trim().slice(0, 24); if (ty && tn && tn !== ty.name) { ty.name = tn; ptSaveNames(); renderPlan(); } return; }
    if (t.id === 'pe-name') { var nv = t.value.trim().slice(0, 30); if (nv && nv !== PE.data.name) { PE.data.name = nv; peChanged(); } return; }
    if (t.hasAttribute('data-pe-zname')) { var zn = zoneById(+t.dataset.peZname); if (zn && t.value.trim()) { zn.name = t.value.trim().slice(0, 30); peChanged(); } return; }
    if (t.hasAttribute('data-pe-zone')) { peTT()[+t.dataset.peZone].z = +t.value; return peChanged(); }
    // heure d'une plage : l'iPhone envoie un « change » à chaque cran des roues ; on n'applique qu'à la fermeture (bouton ✓)
  });
  function peTimeCommit(t) {
    if (!PE || !t.isConnected) return;
    var m = /^([0-9][0-9]):([0-9][0-9])$/.exec(t.value || ''); if (!m) return renderPlan();
    var o = PE.day * 1440 + (+m[1]) * 60 + (+m[2]), i = +t.dataset.peTime;
    if (!peTT()[i] || peTT()[i].o === o) return;
    if (o === 0 || peTT().some(function (x, j) { return j !== i && x.o === o; })) { toast('Une plage existe déjà à cette heure', true); return renderPlan(); }
    peTT()[i].o = o; peSort(); peChanged();
  }
  sheet.addEventListener('focusout', function (e) { var t = e.target; if (t && t.hasAttribute && t.hasAttribute('data-pe-time')) setTimeout(function () { peTimeCommit(t); }, 0); });
  // Heures du formulaire « Nouveau bloc »
  sheet.addEventListener('focusout', function (e) {
    var t = e.target; if (!t || !t.hasAttribute || !t.hasAttribute('data-pt-atime') || !PE || !PE.T || !PE.T.add) return;
    setTimeout(function () {
      var A = PE.T.add, k = t.dataset.ptAtime, m = /^([0-9][0-9]):([0-9][0-9])$/.exec(t.value || ''); if (!A || !m) return renderPlan();
      var o = Math.round(((+m[1]) * 60 + (+m[2])) / 15) * 15; if (k === 'b' && o === 0) o = 1440;
      if (k === 'a') { A.a = Math.min(o, 1425); if (A.b <= A.a) A.b = Math.min(1440, A.a + 60); } else { A.b = o; if (A.b <= A.a) A.a = Math.max(0, A.b - 60); }
      renderPlan();
    }, 0);
  });
  // Heure de début d'un bloc (journées types) : appliquée à la fermeture de la roue
  sheet.addEventListener('focusout', function (e) {
    var t = e.target; if (!t || !t.hasAttribute || !t.hasAttribute('data-pt-time') || !PE || !PE.T) return;
    setTimeout(function () {
      var ty = ptType(PE.T.open), i = +t.dataset.ptTime, m = /^([0-9][0-9]):([0-9][0-9])$/.exec(t.value || '');
      if (!ty || !ty.sl[i] || !m) return renderPlan();
      var o = (+m[1]) * 60 + (+m[2]); if (o === ty.sl[i][0]) return;
      if (o === 0 || ty.sl.some(function (x, j) { return j !== i && x[0] === o; })) { toast('Un bloc commence déjà à cette heure', true); return renderPlan(); }
      var z = ty.sl[i][1]; ty.sl[i][0] = o; ty.sl.sort(function (a, b) { return a[0] - b[0]; });
      ty.sl.forEach(function (x, j) { if (x[0] === o && x[1] === z) PE.T.blk = j; }); ptCompile();
    }, 0);
  });
  // Poignée d'un bloc : glisser verticalement change l'heure de début (par quart d'heure)
  var ptDrag = null;
  sheet.addEventListener('pointerdown', function (e) {
    var hd = e.target.closest('[data-pt-drag]'); if (!hd || !PE || !PE.T) return;
    var ty = ptType(PE.T.open), i = +hd.dataset.ptDrag; if (!ty || !ty.sl[i]) return;
    e.preventDefault(); ptDrag = { i: i, y0: e.clientY, m0: ty.sl[i][0], moved: false }; PE.T.blk = i;
  });
  sheet.addEventListener('pointermove', function (e) {
    if (!ptDrag) return; e.preventDefault();
    var ty = ptType(PE.T.open); if (!ty) return;
    var i = ptDrag.i, lo = ty.sl[i - 1][0] + 15, hi = (i + 1 < ty.sl.length ? ty.sl[i + 1][0] : 1440) - 15;
    var m = Math.max(lo, Math.min(hi, Math.round((ptDrag.m0 + (e.clientY - ptDrag.y0) / PT_PX) / 15) * 15));
    if (m !== ty.sl[i][0]) { ty.sl[i][0] = m; ptDrag.moved = true; if (!ptDrag.raf) ptDrag.raf = requestAnimationFrame(function () { if (ptDrag) ptDrag.raf = 0; renderPlan(); }); }
  }, { passive: false });
  function ptDragEnd() { if (!ptDrag) return; var mv = ptDrag.moved; ptDrag = null; if (mv) ptCompile(); else renderPlan(); }
  sheet.addEventListener('pointerup', ptDragEnd);
  sheet.addEventListener('pointercancel', ptDragEnd);
  // ---------- Barre d'onglets ----------
  tabsEl.addEventListener('click', function (e) {
    var b = e.target.closest('[data-tab]'); if (!b || !CFG) return;
    var t = b.dataset.tab;
    // une page est ouverte par-dessus : un onglet la ferme (le même onglet ramène simplement à son écran)
    if (!sheet.hidden) { closeSheet(); if (t === TAB) { render(); return; } }
    if (t === TAB) { app.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    if (TAB === 'cams') liveCam = null;
    TAB = t; store.set('maison.tab', TAB); SLIDE = null; app.scrollTop = 0;
    if (t === 'cams') { loadCams(false); loadImou(false); }
    if (t === 'more') { refreshIq(true); refreshTuya(true); loadEnergyToday(); }
    if (t === 'climate') { var r = ntCurrentRoom(); if (r) loadRoomHist(r.id); }
    if (t === 'alarm') refresh();
    render();
  });

  // ---------- Glisser pour confirmer (portail, garage, alarme, allumage du sauna) ----------
  var drag = null;
  document.addEventListener('pointerdown', function (e) {
    var k = e.target.closest('.slide .knob'); if (!k) return;
    var sl = k.parentNode;
    drag = { sl: sl, k: k, x0: e.clientX - k.offsetLeft, max: sl.clientWidth - k.offsetWidth - 4 };
    sl.classList.add('dragging'); k.style.transition = 'none';
    try { k.setPointerCapture(e.pointerId); } catch (x) {}
    e.preventDefault();
  });
  document.addEventListener('pointermove', function (e) {
    if (!drag) return;
    var x = Math.max(4, Math.min(drag.max, e.clientX - drag.x0));
    drag.k.style.left = x + 'px';
    drag.sl.style.setProperty('--p', ((x - 4) / Math.max(1, drag.max - 4)).toFixed(3));
  });
  function endDrag() {
    if (!drag) return;
    var d = drag; drag = null; d.k.style.transition = ''; d.sl.classList.remove('dragging');
    if (d.k.offsetLeft >= d.max - 8) { d.sl.classList.add('done'); doSlide(d.sl.dataset.slide); }
    else { d.k.style.left = '4px'; d.sl.style.setProperty('--p', 0); }
  }
  document.addEventListener('pointerup', endDrag);
  document.addEventListener('pointercancel', endDrag);
  function findItem(id) {
    var f = null;
    CFG.groups.forEach(function (g) { g.rooms.forEach(function (r) { r.items.forEach(function (it) { if (it.id === id) f = it; }); }); });
    return f;
  }

  // ---------- Mise à jour automatique ----------
  // Nouvelle version : on attend que le service worker ait fini de la télécharger (fichiers mis en cache) avant de recharger,
  // sinon l'appli se rouvrirait avec l'ancienne version (elle s'ouvre depuis le cache de l'iPhone). 10 s au plus.
  function swUpdate(go) {
    var once = false, fin = function () { if (!once) { once = true; go(); } };
    if (!(navigator.serviceWorker && navigator.serviceWorker.getRegistration)) return setTimeout(fin, 900);
    setTimeout(fin, 10000);
    navigator.serviceWorker.getRegistration().then(function (reg) {
      if (!reg) return fin();
      return reg.update().then(function () {
        var w = reg.installing || reg.waiting;
        if (!w) return setTimeout(fin, 900);
        if (w.state === 'activated') return fin();
        w.addEventListener('statechange', function () { if (w.state === 'activated' || w.state === 'redundant') fin(); });
      });
    }).catch(fin);
  }
  var updating = false;
  function checkUpdate() {
    if (updating || !LOG) return;
    fetch('changelog.json', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (l) {
      if (!l || !l.version || l.version === LOG.version) return;
      // pas de rechargement pendant une saisie (éditeur de planning, glissement, vidéo)
      if ((PE && PE.dirty) || document.querySelector('.slide.dragging') || TED) return;
      updating = true; toast('Mise à jour vers la version ' + l.version + '…');
      var go = function () { location.reload(); };
      swUpdate(go);
    }).catch(function () {});
  }
  setInterval(function () { if (!document.hidden) checkUpdate(); }, 180000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { checkUpdate(); clearBadge(); loadNotifs(); } });
  loadNotifs();
  // Pastille rouge sur l'icône : effacée à chaque ouverture de l'appli (l'alerte a été vue)
  function clearBadge() { try { if (navigator.clearAppBadge) navigator.clearAppBadge(); } catch (e) {} }
  clearBadge();

  // ---------- Démarrage ----------
  fetch('changelog.json', { cache: 'no-cache' }).then(function (r) { return r.json(); }).then(function (l) {
    LOG = l;
    var seen = store.get('maison.seenVersion');
    if (!seen) store.set('maison.seenVersion', l.version);
    else if (seen !== l.version) { newVersion = true; setTimeout(function () { toast('Appli mise à jour : version ' + l.version); }, 1200); }
    render();
  }).catch(function () {});

  fetch('config.json', { cache: 'no-cache' }).then(function (r) { return r.json(); }).then(function (c) {
    CFG = c;
    if (!token) return setup();
    render(); refresh(); refreshHeating(); refreshTuya(true); refreshIq(false);
    // alertes déjà activées sur cet iPhone : on vérifie l'inscription (et on envoie la clé si elle manque), sans attendre les Réglages
    setTimeout(function () { try { if (window.Notification && Notification.permission === 'granted' && !PUSH.loaded) pushLoad(); } catch (e) {} }, 4000);
    // série « Dehors » (7 jours) préparée en arrière-plan, pour que les graphiques l'affichent tout de suite
    setTimeout(function () { var n = Date.now() / 1000; outsGet(n - 7 * 86400, n); }, 7000);
    if (TAB === 'cams') { loadCams(false); loadImou(false); }
    if (TAB === 'more') { loadEnergyToday(); }
    setInterval(function () { if (!document.hidden) refreshIq(false); }, 60000);
    setInterval(function () { if (!document.hidden) refresh(); }, 10000);
    setInterval(function () { if (!document.hidden && GAR && GAR.state === 'unknown') loadLogs('doors', true); }, 15000);
    setInterval(function () { if (!document.hidden && !ntPend) refreshHeating(); }, 30000);
    setInterval(function () { if (!document.hidden) refreshTuya(); }, 30000);
    setInterval(function () { if (!document.hidden && lastOk && !busy()) render(); }, 30000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { refresh(); refreshHeating(); refreshTuya(true); setTimeout(function () { loadCams(false); loadImou(false); }, 2500); setTimeout(preloadGraphs, 6000); } });
    // caméras préchargées en arrière-plan : l'onglet Caméras s'affiche tout de suite
    setTimeout(function () { loadCams(false); loadImou(false); }, 2500);
    setTimeout(preloadGraphs, 6000);
  }).catch(function () { app.innerHTML = '<div class="setup"><h1>Maison</h1><p>Impossible de charger la configuration. Vérifie ta connexion.</p></div>'; });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(function () {});
    // toucher la notification « garage » ouvre le journal des portes
    navigator.serviceWorker.addEventListener('message', function (ev) {
      if (ev.data && ev.data.notifs) loadNotifs();
      if (ev.data && /#notifs/.test(ev.data.open || '')) openNotifs();
      if (ev.data && /logs=doors/.test(ev.data.open || '')) openLogs('doors');
      if (ev.data && /#smoke/.test(ev.data.open || '')) { TAB = 'alarm'; app.scrollTop = 0; render(); }
      if (ev.data && /#meteo/.test(ev.data.open || '')) { TAB = 'more'; render(); openMeteo(); loadMeteo(true); }
      if (ev.data && /#water/.test(ev.data.open || '')) { TAB = 'more'; loadWater(true); app.scrollTop = 0; render(); }
    });
  }
  if (/logs=doors/.test(location.hash)) setTimeout(function () { openLogs('doors'); }, 600);
  if (/#notifs/.test(location.hash)) setTimeout(function () { openNotifs(); }, 600);
  if (/#smoke/.test(location.hash)) TAB = 'alarm';
  if (/#meteo/.test(location.hash)) { TAB = 'more'; setTimeout(function () { openMeteo(); loadMeteo(true); }, 600); }
  if (/#water/.test(location.hash)) { TAB = 'more'; setTimeout(function () { loadWater(true); }, 300); }
})();
