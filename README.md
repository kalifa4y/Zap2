![Zap2 — Découpeur Vidéo au Silence](docs/preview.png)

# Zap2

Application web locale permettant de découper n'importe quelle vidéo en clips d'une durée cible réglable (**2 minutes par défaut**) grâce à `ffmpeg`, sans jamais couper en plein milieu d'une parole et sans aucune perte de contenu.

## Fonctionnalités

- **Sélection directe et glisser-déposer** : ouverture via le sélecteur Windows natif (zéro copie sur disque), collage du chemin local ou glisser-déposer en streaming.
- **Durée cible réglable** : 2 minutes par défaut, ajustable librement (boutons rapides `1`, `2`, `3`, `5`, `10` min ou saisie libre de `0.25` à `240` min).
- **Découpe au silence, zéro perte** :
  - Calibration sonore adaptative (`volumedetect`) et détection des silences dans la bande vocale (`200 Hz – 3500 Hz`).
  - Si la marque cible tombe en pleine parole, le clip se prolonge automatiquement jusqu'au prochain silence et coupe au milieu de celui-ci.
  - 100 % de la vidéo est conservée bout à bout : aucun passage ni silence n'est supprimé.
- **Nommage propre & titrage automatique (Whisper local)** :
  - Numérotation claire en tête (`01 - Clip.mp4`, `02 - Clip.mp4`…) avec préfixe personnalisable et détection automatique des noms source illisibles (hash/UUID).
  - Option **Titre auto depuis la voix** utilisant le filtre `whisper.cpp` intégré à `ffmpeg` (modèle local mis en cache dans `%USERPROFILE%\.cache\whisper-cpp`, sans service externe) pour nommer chaque clip selon les premières phrases prononcées.
- **Encodage rapide** : utilise automatiquement `h264_nvenc` (GPU NVIDIA) lorsqu'il est disponible, avec repli automatique sur `libx264` (ou copie directe `-c copy` si la vidéo tient en un seul clip).
- **Suivi en direct** : progression en temps réel (SSE + polling de secours), compteur de clip en cours, annulation propre et ouverture directe du dossier de sortie.

## Prérequis

- **Node.js** 20+
- **FFmpeg** et **FFprobe** disponibles dans le `PATH` (avec support du filtre `whisper` pour l'option de titrage automatique)

## Lancement rapide (Windows)

Double-cliquez sur `start.bat` (ou sur le raccourci Bureau) pour construire l'interface si nécessaire, démarrer le serveur local (`http://127.0.0.1:4242`) et ouvrir l'application dans votre navigateur.

## Commandes de développement

```bash
npm install
npm run dev
npm test
npm run typecheck
npm run build
```
