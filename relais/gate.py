#!/usr/bin/env python3
# Repère le feu clignotant du portail dans l'enregistrement continu de la caméra Présence.
# Le feu (petit globe en haut du pilier gauche) clignote une fois par seconde quand le portail s'ouvre ou se ferme,
# de jour comme de nuit. Tout est fait sur la Freebox : aucune image ne sort de la maison.
# Usage : gate.py <vidéo>   →   {"blinks": [[début s, fin s], ...], "frames": n}
import sys, json, subprocess
import numpy as np

FPS = 8
X, Y, S = 223, 275, 44         # carré autour du feu, dans l'image 1280×720
WIN = FPS * 6                  # fenêtre d'analyse : 6 secondes
MINPX = 6                      # pixels qui clignotent ensemble, au minimum

def frames(path):
    vf = 'scale=1280:720,crop=%d:%d:%d:%d,fps=%d,format=gray' % (S, S, X, Y, FPS)
    out = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-threads', '1', '-i', path, '-vf', vf, '-f', 'rawvideo', '-'],
                         capture_output=True, timeout=500).stdout
    n = len(out) // (S * S)
    return np.frombuffer(out, np.uint8)[: n * S * S].reshape(n, S * S).astype(np.int16)

def blinking(w):
    # w : (temps, pixels). Un pixel « clignote » s'il varie nettement (au moins 30 de contraste) et se répète toutes les secondes
    # (ressemblance forte à 1 s d'écart, opposée à une demi-seconde d'écart). Le vrai feu est petit et très lumineux : ses pixels
    # qui clignotent sont groupés au même endroit. Le bruit de la caméra la nuit éparpille des pixels sur toute la zone : rejeté.
    idx = np.where((w.max(0) - w.min(0)) >= 30)[0]
    if len(idx) < MINPX: return 0
    v = w[:, idx].astype(np.float32)
    v = v - v.mean(0); v = v / (v.std(0) + 1e-3)
    a1 = (v[FPS:] * v[:-FPS]).mean(0)              # 1 s d'écart
    a2 = (v[FPS // 2:] * v[:-(FPS // 2)]).mean(0)  # 0,5 s d'écart
    sel = idx[(a1 > 0.45) & (a2 < -0.25)]
    if len(sel) < MINPX: return 0
    py, px = sel // S, sel % S
    near = int((((py - np.median(py)) ** 2 + (px - np.median(px)) ** 2) <= 100).sum())  # dans un rayon de 10 px
    return near if near >= 0.7 * len(sel) else 0

def main():
    fr = frames(sys.argv[1])
    hits = []
    for i in range(0, len(fr) - WIN + 1, FPS):
        if blinking(fr[i:i + WIN]) >= MINPX: hits.append(i / FPS)
    # fenêtres voisines regroupées en un seul clignotement ; un vrai clignotement donne un résultat à presque chaque seconde
    # (20 à 40 s de suite), le bruit isolé donne quelques résultats éparpillés : il faut au moins 8 résultats et la moitié des secondes
    groups = []
    for t in hits:
        if groups and t - groups[-1][1] <= 8: groups[-1][1] = t; groups[-1][2] += 1
        else: groups.append([t, t, 1])
    n = len(fr) / FPS
    out, st = [], []
    for a, b, k in groups:
        span = b - a + 1
        edge = a <= 2 or b + WIN / FPS >= n - 2  # morceau coupé par le bord de la tranche (suite dans la voisine)
        if k >= 0.5 * span and (k >= 8 or (edge and k >= 2)):
            out.append([a, b + WIN / FPS]); st.append([k, int(span)])
    print(json.dumps({'blinks': out, 'frames': int(len(fr)), 'st': st}))

if __name__ == '__main__':
    main()
