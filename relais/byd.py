#!/usr/bin/env python3
# Voiture BYD : lit l'état de la recharge et de la batterie chez BYD (bibliothèque non officielle pyBYD),
# puis l'envoie au serveur Maison (n8n), signé avec la clé du relais. Tourne en continu (service relais-byd).
# Identifiant et mot de passe du compte BYD : envoyés par le serveur (BYD_USER, BYD_PASS dans /etc/relais/relais.env),
# jamais dans le dépôt. Rythme : toutes les 5 min pendant une recharge, toutes les 15 min sinon ; l'état complet
# (autonomie, essence, kilométrage) au plus une fois par heure, car il réveille la voiture.
import asyncio, hashlib, hmac, json, os, sys, time, urllib.request

ENVF = os.environ.get('RELAIS_ENV', '/etc/relais/relais.env')


def env():
    e = {}
    try:
        for l in open(ENVF, encoding='utf8').read().splitlines():
            if '=' in l and not l.lstrip().startswith('#'):
                k, v = l.split('=', 1)
                e[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return e


def post(E, data):
    ts = int(time.time())
    sig = hmac.new(E['SECRET'].encode(), ('byd|' + str(ts)).encode(), hashlib.sha256).hexdigest()
    body = json.dumps({'action': 'relay.byd', 'ts': ts, 'sig': sig, 'data': data}).encode()
    req = urllib.request.Request(E['API'], data=body, headers={'Content-Type': 'text/plain'})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b'{}')


def num(x):
    try:
        return None if x is None else float(x)
    except (TypeError, ValueError):
        return None


def val(x):
    return getattr(x, 'value', x)


async def run(E):
    from pybyd import BydClient, BydConfig
    cfg = BydConfig(username=E['BYD_USER'], password=E['BYD_PASS'], country_code=E.get('BYD_COUNTRY', 'FR'),
                    language='fr', time_zone='Europe/Paris', mqtt_enabled=False)
    async with BydClient(cfg) as c:
        await c.login()
        vs = await c.get_vehicles()
        if not vs:
            post(E, {'err': 'aucune voiture sur ce compte BYD (autorisation pas encore acceptée ?)'})
            return 1800
        vin, last_rt = vs[0].vin, 0
        name = vs[0].model_name or 'BYD'
        while True:
            E2 = env()
            if E2.get('BYD_USER') != E['BYD_USER'] or E2.get('BYD_PASS') != E['BYD_PASS']:
                return 5  # nouveaux identifiants : on se reconnecte
            out = {'at': int(time.time()), 'model': name}
            charging = False
            try:
                cs = await c.get_charging_status(vin)
                out['ch'] = {'soc': num(cs.soc), 'state': val(cs.charging_state), 'conn': val(cs.connect_state),
                             'wait': cs.wait_status, 'kw': num(cs.charge_power), 'unit': cs.charge_power_unit,
                             'fullH': cs.full_hour, 'fullM': cs.full_minute}
                charging = val(cs.charging_state) == 1
            except Exception as e:  # noqa: BLE001
                out['errCh'] = str(e)[:200]
            if time.time() - last_rt > 3600:
                try:
                    rt = await c.get_vehicle_realtime(vin)
                    out['rt'] = {'soc': num(rt.elec_percent), 'evKm': num(rt.ev_endurance), 'km': num(rt.endurance_mileage),
                                 'odo': num(rt.total_mileage), 'charging': val(rt.charging_state),
                                 'fuel': num(getattr(rt, 'oil_percent', None)), 'fuelKm': num(getattr(rt, 'oil_endurance', None)),
                                 'remH': rt.remaining_hours, 'remM': rt.remaining_minutes, 'tIn': num(rt.temp_in_car)}
                    last_rt = time.time()
                    if val(rt.charging_state) == 1:
                        charging = True
                except Exception as e:  # noqa: BLE001
                    out['errRt'] = str(e)[:200]
            try:
                post(E, out)
            except Exception as e:  # noqa: BLE001
                print('Envoi au serveur impossible : ' + str(e), flush=True)
            # toutes les 5 min, en charge ou non : un branchement se voit vite dans l'appli
            await asyncio.sleep(300)


def main():
    while True:
        E = env()
        if not (E.get('BYD_USER') and E.get('BYD_PASS') and E.get('SECRET') and E.get('API')):
            time.sleep(600)  # pas encore de compte BYD : on attend que le serveur l'envoie
            continue
        try:
            wait = asyncio.run(run(E))
        except Exception as e:  # noqa: BLE001
            msg = str(e)[:300]
            print('BYD : ' + msg, flush=True)
            try:
                post(E, {'err': msg})
            except Exception:  # noqa: BLE001
                pass
            wait = 1800 if 'uthentic' in msg or 'password' in msg.lower() else 600  # mauvais mot de passe : pas d'insistance
        time.sleep(wait)


if __name__ == '__main__':
    sys.exit(main())
