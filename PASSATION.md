# Passation : reprendre le projet Maison

Ce fichier sert à une nouvelle session Claude (ou un autre compte) pour savoir **ce qui existe, où ça en est, et comment publier**.
À lire avec `CLAUDE.md` (règles à respecter à chaque fois). Le dépôt est **public** : rien de personnel ici.

## 1. Ce qu'est le projet

| Partie | Où | Mise en ligne |
|---|---|---|
| Appli iPhone (PWA, ES5 sans build) | `docs/app.js`, `docs/app.css`, `docs/config.json`, `docs/sw.js`, `docs/changelog.json` | `git push` sur `main` → GitHub Pages (1 à 2 min) |
| Serveur n8n (VPS OVH) | tout le code est dans le gabarit `scripts/deploy-n8n.mjs` | `node scripts/deploy-n8n.mjs` (lit les secrets dans `.env` ou les variables d'environnement) |
| Relais caméras (VM de la Freebox) | `relais/` | se met à jour seul toutes les 15 min depuis `main` |

Outils : `scripts/bump.mjs` (numéro de version + changelog), `scripts/check-public.mjs` (refuse un secret ou un mot privé avant publication), `scripts/check-n8n-code.mjs` (contrôle du code serveur), `scripts/*-explore.mjs` (essais d'API).

## 2. Procédure « pousse » (quand le propriétaire dit « pousse »)

1. Vérifier la syntaxe de l'appli :
   `node -e "new Function(require('fs').readFileSync('docs/app.js','utf8'))"`
2. Si `scripts/deploy-n8n.mjs` a changé : `node scripts/deploy-n8n.mjs` (doit finir par « Workflow activé »).
3. Nouveau numéro de version (date et heure ajoutées toutes seules) :
   `node scripts/bump.mjs X.Y.Z "Titre court" "Changement 1 en français simple" "Changement 2"`
   - correction : dernier chiffre +1 ; nouveauté : chiffre du milieu +1.
   - aucun prénom, adresse ou secret dans les textes (le changelog est public).
4. `git add -A` puis `node scripts/check-public.mjs` : si **STOP**, retirer ce qui est signalé.
5. `git commit -m "vX.Y.Z : résumé"` (en français).
6. Pousser sur la branche de travail de la session **et** sur `main` :
   `git push -u origin <branche>` puis `git push origin HEAD:main`
7. Expliquer au propriétaire, simplement, ce qui change et lui dire : **fermer puis rouvrir l'appli**.

## 3. Secrets (jamais dans le dépôt)

Le serveur et les scripts lisent ces variables (valeurs dans `.env` sur le PC, ou dans les variables d'environnement de la session cloud) :

```
N8N_URL  N8N_API_KEY  MAISON_TOKEN  MAISON_TOKEN_<PRÉNOM> (un par personne)
EEDOMUS_API_USER  EEDOMUS_API_SECRET  APP_URL  PEOPLE_NAMES  PRIVATE_WORDS  METEO_POS
NETATMO_CLIENT_ID  NETATMO_CLIENT_SECRET  NETATMO_REFRESH_TOKEN
IMOU_APP_ID  IMOU_APP_SECRET
TUYA_CLIENT_ID  TUYA_CLIENT_SECRET  TUYA_DEV_SAUNA  TUYA_DEV_PAC  TUYA_DEV_ELEC
IAQUA_EMAIL  IAQUA_PASSWORD  IAQUA_EXO_SN  IAQUA_HPM_SN
QUANDIFY_EMAIL  QUANDIFY_PASSWORD
VAPID_PUBLIC  VAPID_PRIVATE
```

Sans `N8N_API_KEY` et `MAISON_TOKEN`, `deploy-n8n.mjs` s'arrête avec un message clair.

**Si `deploy-n8n.mjs` répond « 401 unauthorized »** : la clé n8n du `.env` est périmée. Le 12/12/2026, une nouvelle clé a été créée et mise dans l'environnement cloud Claude, mais pas forcément dans le `.env` du PC. Rappelle au propriétaire de copier la clé depuis n8n (Settings › n8n API, ou en créer une nouvelle) sur la ligne `N8N_API_KEY=` du `.env`. Ne lui demande jamais de la coller dans le chat.
Pour interroger le serveur pendant un diagnostic : POST JSON sur l'adresse `api` de `docs/config.json`, avec `token: MAISON_TOKEN` et `action` (ex. `nt.heating`, `cost`, `batt.state`, `loc.state`, `pres.log`, `eedweb.rules`).

## 4. Architecture du serveur (repères dans `deploy-n8n.mjs`)

- Une requête de l'appli = une exécution n8n ; une **minuterie toutes les 30 s** lance les surveillances : garage, eau, présence, retour, agenda, `boilerWatch` (relit aussi le chauffage toutes les 2 min), `relayWatch`, `meteoWatch`, `secuWatch`, `healthWatch`, `battWatch`…
- Mémoire : données statiques n8n (`SD`). Deux exécutions qui se chevauchent peuvent écraser `SD` : ce qui doit durer est écrit par la minuterie, et l'appli renvoie les réglages importants.
- Contraintes du gabarit : pas de backtick, pas de `${`, pas de `\n`, `[0-9]` au lieu de `\d`, ni `URL()` ni module `crypto` (voir `scripts/webpush-lib.js`).
- Notifications : `pushNotify({ tag, title, body })` ; chaque `tag` doit être déclaré dans l'appli (`ALR_GROUPS`, `ALR_TAGS`, description dans la liste des alertes) pour pouvoir être coupé dans Réglages.

## 5. Grandes fonctions de l'appli

Accueil (chauffage du séjour avec courbe, accès rapides portail / garage / sauna), Pièces (eedomus + Netatmo), Climat, Caméras (relais Freebox, sinon Imou ou Netatmo), Alarme (journal, sirènes, détecteurs), Plus : Énergie / Eau (coûts gaz, électricité Linky, eau Quandify, relevé ou estimé), Piscine (iAquaLink), Sauna et PAC (Tuya), Dehors (météo 7 jours : température, pluie, rafales), présences (eedomus + OwnTracks), alertes (Web Push).

Toujours : cache serveur, ne lire que le nouveau, dernier état gardé dans `localStorage` et affiché tout de suite.

## 6. État au 10 décembre 2026 (version 2.135.0)

Fait récemment :
- Présence : retour automatique à « présent » quand OwnTracks voit l'entrée dans la zone Maison (150 m) ; plus de fausse absence quand la position GPS est plus vieille que l'arrivée vue par eedomus.
- Règles eedomus nettoyées : un seul critère par personne dans « Compte Presences », délai de 60 s sur « R-DELAI Mouvement RDC » (eedomus suspend une règle déclenchée plus de 6 fois en 1 min), ancienne règle de rattrapage d'absence supprimée.
- Dehors : carte 7 jours à 3 onglets (température, pluie, rafales) ; alertes neige et tempête.
- Énergie : couleurs gaz `#FF8A5B`, électricité `#4ADE80`, eau `#38BDF8` partout ; anneau par énergie, partie estimée rayée ; budget 400 €/mois (gaz + électricité + eau lissée) ; journée en cours comptée au prorata des heures passées.
- Chauffage : pas d'alerte chaudière quand Netatmo ne répond plus (température figée) ; alerte « Relais Netatmo injoignable depuis 1 h » puis « revenu » ; piles du thermostat et des têtes Netatmo dans l'alerte piles ; courbe du séjour affichée tout de suite (relevés en direct + historique préparé par la minuterie).
- Graphique du chauffage : l'ancien « indice € par degré » est remplacé par « Chauffe selon le froid » : heures de chauffe comparées (en %) à la médiane des jours au même écart dedans/dehors sur 45 jours (`hxExpect` dans `app.js`), avec un trait bleu à chaque changement de température de l'eau de la chaudière (réglage enregistré dans Climat, action `flow.set`). Essai en cours : eau de la chaudière à 60°.

À surveiller ou en attente :
- Fausses absences restantes : elles viennent des automatisations Raccourcis « Arrivée / Départ » des iPhone. À observer quelques jours.
- Un des iPhone de la famille n'a pas encore la zone Maison dans OwnTracks (à faire quand le propriétaire le dira).
- Idées proposées sans réponse : remettre « présent » si l'iPhone était à la maison dans la dernière demi-heure ; ne pas mettre « absent » s'il y a du mouvement dans la maison ; éviter le doublon entre l'alerte neige et « Gel et neige le matin ».
- Tête thermostatique de la salle de bains à « moyen » (prochain changement de piles).
- Ne jamais piloter un vrai appareil pendant un test, ni supprimer une règle eedomus, sans l'accord du propriétaire.
