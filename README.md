# Serveur Minecraft Classic (pour le client web ClassiCube)

Petit serveur Node.js qui parle le **protocole Minecraft Classic v7**
(+ CPE minimal) et accepte les clients **WebSocket** — donc le client web
ClassiCube (`classisphere.js`, sous-protocole `ClassiCube`).

## 1. Mettre sur GitHub

1. Crée un dépôt vide sur GitHub (ex. `minecraft-classic-server`), **sans**
   README ni .gitignore (ils sont déjà ici).
2. Dans ce dossier :
   ```bash
   git init
   git add package.json server.js render.yaml .gitignore README.md
   git commit -m "Serveur Minecraft Classic"
   git branch -M main
   git remote add origin https://github.com/TON_PSEUDO/minecraft-classic-server.git
   git push -u origin main
   ```

## 2. Mettre en ligne sur Render (gratuit)

**Option A — Blueprint (le plus simple) :**
1. Sur [render.com](https://render.com) : **New → Blueprint**, choisis ton dépôt.
2. Render détecte `render.yaml` et crée le service. Laisse les valeurs par défaut.
3. Attends le déploiement (2-3 min). Ton serveur est à :
   `https://minecraft-classic-server.onrender.com` (le nom peut varier).

**Option B — à la main :**
New → Web Service → ton dépôt. Réglages : Runtime `Node`,
Build Command `npm install`, Start Command `node server.js`, plan **Free**.

## 3. Se connecter depuis le jeu

Dans le menu **Multiplayer** du jeu :
- **Adresse** : juste le nom d'hôte, **sans** `https://`
  (ex. `minecraft-classic-server.onrender.com`)
- **Port** : `443`
- Le jeu utilise `wss://` tout seul (la page est en HTTPS, Render fournit le TLS).

> L'offre gratuite de Render **endort** le serveur après ~15 min sans
> joueurs : la première connexion peut prendre ~1 min (le temps qu'il se
> réveille). Ensuite c'est fluide. Le monde est réinitialisé à chaque
> redémarrage à froid (disque éphémère) — normal sur l'offre gratuite.

## 4. Tester en local avant (optionnel)

```bash
npm install
node server.js
```
Puis dans le jeu : adresse `127.0.0.1`, port `25565`.
Status : http://localhost:25565/ affiche les joueurs en ligne.

## 5. Réglages (variables d'environnement Render ou avant `node`)

| Variable      | Défaut               | Rôle                                      |
|---------------|----------------------|-------------------------------------------|
| `PORT`        | `25565`              | Fourni par Render, ne pas toucher         |
| `SERVER_NAME` | `Serveur Test Classic` | Nom affiché à la connexion              |
| `MOTD`        | `Bienvenue !`        | Message d'accueil                         |
| `MAX_PLAYERS` | `32`                 | Places max                                |
| `WORLD_SEED`  | `1234`               | Monde plat (+ arbres). Change = nouveau monde |
| `ALL_OPS`     | `oui`                | `oui` = tout le monde op, `non` = personne |

Le monde est sauvegardé dans `level.json` toutes les 2 min (et à l'arrêt).

## 6. Commandes dans le chat du jeu

- `/help` — aide
- `/spawn` — retour au point d'apparition
- `/players` — qui est en ligne

## Comment ça marche (résumé protocole)

1. Le client ouvre un WebSocket et envoie `0x00` (pseudo + clé).
   Le serveur répond `0x00` (nom, MOTD, op) + `0x10` ExtInfo (0 extension).
2. Le serveur envoie le monde : `0x02`, morceaux `0x03` (gzip découpé
   en blocs de 1024 octets), puis `0x04` (dimensions X, Y, Z).
   Le contenu gzipé = **en-tête u32 big-endian (nombre de blocs) + blocs
   bruts**. Ordre des blocs : `index = (y * Z + z) * X + x`
   (vérifié dans ClassiCube).
3. Apparition : `0x07` avec l'id `0xFF` pour soi-même, puis relais des
   positions (`0x08`/`0x09`/`0x0a`/`0x0b`), blocs (`0x06`) et chat (`0x0d`).
