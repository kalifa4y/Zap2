<p align="center">
  <img src="docs/logo.png" alt="Logo Zap2" width="96" height="96" />
</p>

<h1 align="center">Zap2</h1>

<p align="center">
  <img src="https://img.shields.io/badge/React-19-0d120f?style=flat-square&logo=react&logoColor=08EB08" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5.7-0d120f?style=flat-square&logo=typescript&logoColor=08EB08" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Vite-6-0d120f?style=flat-square&logo=vite&logoColor=08EB08" alt="Vite" />
  <img src="https://img.shields.io/badge/Tailwind_CSS-4-0d120f?style=flat-square&logo=tailwindcss&logoColor=08EB08" alt="Tailwind CSS" />
  <img src="https://img.shields.io/badge/FFmpeg-Native_%2B_WASM-0d120f?style=flat-square&logo=ffmpeg&logoColor=08EB08" alt="FFmpeg" />
  <img src="https://img.shields.io/badge/Fastify-5-0d120f?style=flat-square&logo=fastify&logoColor=08EB08" alt="Fastify" />
  <img src="https://img.shields.io/badge/Netlify-Ready-0d120f?style=flat-square&logo=netlify&logoColor=08EB08" alt="Netlify Ready" />
</p>

<p align="center">
  Découpeur vidéo intelligent piloté par <strong>FFmpeg</strong> : donnez-lui n'importe quelle vidéo, choisissez une durée cible (<strong>2 minutes par défaut</strong>), et obtenez des clips propres sans jamais couper en plein milieu d'une parole ni perdre une seule seconde de contenu.
</p>

<p align="center">
  <img src="docs/preview.png" alt="Aperçu de l'interface Zap2" width="100%" />
</p>

---

## Pourquoi Zap2 ?

- **Zéro parole coupée** : si la marque cible (ex. `2:00`) tombe pendant que quelqu'un parle, Zap2 prolonge automatiquement le clip jusqu'au prochain silence détecté dans la bande vocale (`200 Hz – 3500 Hz`) et coupe au milieu de ce silence.
- **Zéro perte de contenu** : 100 % de la vidéo est conservée bout à bout — aucun passage ni silence n'est supprimé.
- **Hybride automatique (En ligne + Local)** :
  - **En ligne (Netlify)** : tourne **100 % dans le navigateur** grâce à **FFmpeg WebAssembly** et `WORKERFS`. La vidéo reste sur l'appareil de l'utilisateur (aucun upload, aucun serveur requis).
  - **En local (PC)** : détecte automatiquement le serveur Fastify local et exploite votre `ffmpeg` natif, votre GPU NVIDIA (`h264_nvenc`) et le titrage vocal local via `whisper.cpp`.
- **Nommage propre** : numérotation en tête (`01 - Clip.mp4`, `02 - Clip.mp4`…), préfixe personnalisable et remplacement automatique des noms illisibles (hash/UUID).

---

## Comparatif En ligne vs Local

| Fonctionnalité | En ligne (Netlify / Navigateur) | Local (PC via `start.bat` ou Node) |
| :--- | :--- | :--- |
| **Hébergement requis** | Statique uniquement (Netlify) | Serveur local `127.0.0.1:4242` |
| **Confidentialité** | 100 % navigateur, zéro upload | 100 % disque local, zéro upload |
| **Moteur FFmpeg** | `@ffmpeg/ffmpeg` (WebAssembly + `WORKERFS`) | `ffmpeg` natif + GPU **NVENC** (`libx264` en secours) |
| **Découpe au silence sans perte** | Oui (bande vocale + prolongation au silence) | Oui (bande vocale + prolongation au silence) |
| **Modes de découpe** | Rapide (`-c copy`, sans perte) ou Précis (`libx264`) | Rapide GPU NVENC / CPU x264 exact à la frame |
| **Nommage propre (`01 - ...`)** | Oui (numérotation + préfixe au choix) | Oui + option **Titre auto depuis la voix (Whisper)** |
| **Export des clips** | Téléchargement individuel, `.zip` ou dossier local | Création directe dans le dossier choisi sur disque |
| **Fichiers très lourds (> 1 Go)** | Limité par la RAM navigateur | Illimité (streaming disque natif) |

---

## Installation et lancement en local

Suivez ces étapes pour faire tourner **Zap2** en local sur votre machine et profiter de la vitesse native, du GPU NVIDIA (`h264_nvenc`) et du titrage automatique Whisper.

### 1. Installer les prérequis

Vous avez besoin de **Git**, **Node.js (v20 ou plus)** et **FFmpeg + FFprobe** disponibles dans votre `PATH`.

#### Windows (PowerShell / Terminal)
```powershell
winget install OpenJS.NodeJS.LTS
winget install Gyan.FFmpeg
winget install Git.Git
```
> Fermez puis rouvrez votre terminal après l'installation pour que le `PATH` soit pris en compte.

#### macOS (Homebrew)
```bash
brew install node ffmpeg git
```

#### Linux (Ubuntu / Debian)
```bash
sudo apt update && sudo apt install -y nodejs npm ffmpeg git
```

#### Vérifier que tout est bien reconnu
```bash
node -v
npm -v
ffmpeg -version
ffprobe -version
```
Ces quatre commandes doivent afficher leurs numéros de version sans erreur.

---

### 2. Télécharger le projet et installer les dépendances

```bash
git clone https://github.com/kalifa4y/Zap2.git
cd Zap2
npm install
```

---

### 3. Lancer l'application en local

#### Option A — Lancement en 1 clic (Windows)
Double-cliquez simplement sur **`start.bat`** à la racine du dossier `Zap2` :
1. Vérifie `Node.js` et installe les dépendances si nécessaire.
2. Compile l'interface React (`npm run build`) au premier lancement.
3. Démarre le serveur local sur `http://127.0.0.1:4242` (ou ouvre directement l'onglet s'il tourne déjà).
4. Ouvre **Zap2** automatiquement dans votre navigateur par défaut.

#### Option B — Lancement manuel en production (Windows, macOS, Linux)
```bash
npm run build
npm start
```
Puis ouvrez **`http://127.0.0.1:4242`** dans votre navigateur. L'en-tête doit afficher **`FFmpeg local`** (et **`GPU NVENC`** si une carte NVIDIA compatible est détectée).

#### Option C — Mode développement (rechargement à chaud)
```bash
npm run dev
```
Lance simultanément le backend Fastify (`http://127.0.0.1:4242`) et le serveur Vite (`http://localhost:5173` avec proxy `/api`).

---

### 4. Dépannage rapide

- **`FFmpeg navigateur` s'affiche en local au lieu de `FFmpeg local`** : vérifiez que vous avez bien lancé `npm start` (ou `start.bat`) et que vous accédez à `http://127.0.0.1:4242` (et non à un aperçu statique sans backend), puis vérifiez `ffmpeg -version` dans votre terminal.
- **Le port `4242` est déjà utilisé (`EADDRINUSE`)** : une instance de Zap2 tourne déjà en arrière-plan. Ouvrez simplement `http://127.0.0.1:4242` dans votre navigateur ou fermez l'ancienne fenêtre de terminal.
- **Option Whisper en local** : au premier usage de *« Titre auto depuis la voix »*, Zap2 télécharge automatiquement une seule fois le modèle rapide `ggml-base-q5_1.bin` (~59 Mo) dans `%USERPROFILE%\.cache\whisper-cpp\` (nécessite une version de `ffmpeg` compilée avec le filtre `whisper`, incluse dans `Gyan.FFmpeg` 8.0+).

---

## Déploiement en ligne (Netlify)

Le dépôt inclut déjà [`netlify.toml`](netlify.toml) avec la configuration requise pour **FFmpeg WebAssembly** :

- **Build command** : `npm run build`
- **Publish directory** : `dist`
- **En-têtes d'isolation** : `Cross-Origin-Opener-Policy: same-origin` et `Cross-Origin-Embedder-Policy: credentialless`
- **Redirection SPA** : `/* -> /index.html` (`200`)

Il suffit de connecter le dépôt GitHub sur Netlify : chaque push sur `main` déploie automatiquement la version navigateur complète, sans aucune variable d'environnement ni serveur backend à payer.

---

## Structure du projet

```text
Zap2/
├── docs/
│   ├── logo.png                      # Logo officiel Zap2
│   └── preview.png                   # Capture d'écran de l'interface
├── public/
│   └── zap2.ico                      # Icône Windows & favicon navigateur
├── shared/
│   ├── naming.ts                     # Nettoyage des noms, détection hash/UUID, formatage 01 - ...
│   └── splitter.ts                   # Seuil adaptatif & algorithme de découpe au silence
├── server/                           # Mode Local (Node.js + Fastify + FFmpeg natif)
│   ├── dialogs.ts                    # Sélecteurs de fichiers/dossiers Windows natifs
│   ├── ffmpeg.ts                     # Probe, analyse vocale, découpage NVENC/x264
│   ├── index.ts                      # API REST, SSE temps réel & upload streaming
│   └── whisper.ts                    # Titrage vocal local via filtre ffmpeg whisper.cpp
├── src/                              # Interface React + Mode En ligne (FFmpeg WASM)
│   ├── engine/browserEngine.ts       # Moteur @ffmpeg/ffmpeg + WORKERFS + export ZIP
│   ├── utils/format.ts               # Formatage durées et tailles
│   ├── App.tsx                       # Interface unique hybride Local / Navigateur
│   └── types.ts                      # Types partagés frontend
├── netlify.toml                      # Configuration Netlify (COOP/COEP + build)
├── start.bat                         # Lanceur Windows en 1 clic
└── vite.config.ts                    # Config Vite + headers isolation & proxy dev
```

---

## Scripts disponibles

```bash
npm run dev         # Lance le serveur local + Vite en mode développement
npm run build       # Compile l'application frontend dans dist/
npm run preview     # Prévisualise le build statique pur (simule Netlify sur :4173)
npm start           # Démarre le serveur local de production sur 127.0.0.1:4242
npm run typecheck   # Vérification TypeScript stricte (tsc --noEmit)
npm test            # Exécute les tests unitaires et d'intégration FFmpeg (Vitest)
```
