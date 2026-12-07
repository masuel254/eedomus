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

def frames(path):
    vf = 'scale=1280:720,crop=%d:%d:%d:%d,fps=%d,format=gray' % (S, S, X, Y, FPS)
    out = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-threads', '1', '-i', path, '-vf', vf, '-f', 'rawvideo', '-'],
                         capture_output=True, timeout=500).stdout
    n = len(out) // (S * S)
    return np.frombuffer(out, np.uint8)[: n * S * S].reshape(n, S * S).astype(np.int16)

def blinking(w):
    # w : (temps, pixels). Un pixel « clignote » s'il varie nettement et se répète toutes les secondes
    # (ressemblance forte à 1 s d'écart, opposée à une demi-seconde d'écart).
    w = w[:, (w.max(0) - w.min(0)) >= 25].astype(np.float32)
    if w.shape[1] < 3: return 0
    w = w - w.mean(0); sd = w.std(0) + 1e-3; w = w / sd
    a1 = (w[FPS:] * w[:-FPS]).mean(0)            # 1 s d'écart
    a2 = (w[FPS // 2:] * w[:-(FPS // 2)]).mean(0)  # 0,5 s d'écart
    return int(((a1 > 0.45) & (a2 < -0.25)).sum())

def main():
    fr = frames(sys.argv[1])
    hits = []
    for i in range(0, len(fr) - WIN + 1, FPS):
        if blinking(fr[i:i + WIN]) >= 4: hits.append(i / FPS)
    # fenêtres voisines regroupées en un seul clignotement
    out = []
    for t in hits:
        if out and t - out[-1][1] <= 8: out[-1][1] = t + WIN / FPS
        else: out.append([t, t + WIN / FPS])
    print(json.dumps({'blinks': out, 'frames': int(len(fr))}))

if __name__ == '__main__':
    main()
