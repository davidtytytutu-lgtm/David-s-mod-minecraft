/* ============================================================================
 * Mini serveur Minecraft Classic (protocole "classique" v7 + CPE minimal)
 * ----------------------------------------------------------------------------
 * Parle aux clients ClassiCube (dont le client web : WebSocket binaire,
 * sous-protocole "ClassiCube", paquets classiques bruts dans les frames).
 *
 * Fait pour tourner sur Render (lit process.env.PORT) ou en local :
 *   npm install && node server.js
 *
 * STRUCTURE : la partie "logique pure" ci-dessous n'utilise AUCUNE API Node
 * (que Uint8Array/DataView/TextEncoder) pour rester testable partout.
 * Le serveur reseau (http/ws/fs/zlib) est tout en bas, apres le marqueur.
 * ========================================================================== */

'use strict';

/* ------------------------------- constantes --------------------------- */

const PROTOCOL_VERSION = 7;

// Tailles des paquets recus du client (ID + contenu), en octets.
const CLIENT_PACKET_SIZE = {
  0x00: 131, // identification : version(1) + pseudo(64) + cle(64) + inutilise(1)
  0x01: 1,   // ping
  0x05: 9,   // set block : x(2) + y(2) + z(2) + mode(1) + type(1)
  0x08: 10,  // position : id(1) + x(2) + y(2) + z(2) + yaw(1) + pitch(1)
  0x0d: 66,  // chat : inutilise(1) + message(64)
  0x10: 67,  // CPE ExtInfo : nom(64) + nbExtensions(2)
  0x11: 69,  // CPE ExtEntry : nom(64) + version(4)
};

// Monde : X (largeur) * Y (hauteur) * Z (longueur).
// index bloc = (y * Z + z) * X + x  (verifie dans le moteur ClassiCube)
const WORLD_X = 128;
const WORLD_Y = 64;
const WORLD_Z = 128;

// Blocs vanille utilises pour la generation.
const B_AIR = 0, B_STONE = 1, B_GRASS = 2, B_DIRT = 3, B_BEDROCK = 7;
const B_WATER = 8, B_SAND = 12, B_LOG = 17, B_LEAVES = 18, B_GLASS = 20;

/* --------------------------- petites fonctions ------------------------ */

// Generateur pseudo-aleatoire deterministe (LCG) : monde identique a chaque boot.
function makeRng(seed) {
  let s = seed >>> 0;
  return function () {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// Encode une chaine "classique" : 64 octets, completee avec des espaces.
// Les caracteres non-ASCII deviennent '?' (la police du jeu est limitee).
function str64(s) {
  const out = new Uint8Array(64);
  out.fill(0x20);
  s = String(s);
  const n = Math.min(64, s.length);
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    out[i] = c < 128 ? c : 63; // 63 = '?'
  }
  return out;
}

// Decode une chaine classique : octets -> texte, espaces de fin retires.
function unstr64(bytes, offset) {
  let s = '';
  for (let i = 0; i < 64; i++) {
    const b = bytes[offset + i];
    s += b === 0 ? ' ' : String.fromCharCode(b < 128 ? b : 63);
  }
  return s.replace(/\s+$/, '');
}

function u16be(arr, offset, value) {
  arr[offset] = (value >>> 8) & 0xff;
  arr[offset + 1] = value & 0xff;
}
function i16be(arr, offset, value) {
  const v = value & 0xffff;
  arr[offset] = (v >>> 8) & 0xff;
  arr[offset + 1] = v & 0xff;
}

/* --------------------------- construction monde ----------------------- */

function blockIndex(x, y, z) {
  return (y * WORLD_Z + z) * WORLD_X + x;
}

// Monde plat + quelques arbres. Retourne { blocks, spawn }.
// spawn = { x, y, z } en COORDONNEES BLOCS (pieds du joueur).
function generateLevel(seed) {
  const blocks = new Uint8Array(WORLD_X * WORLD_Y * WORLD_Z);
  const rng = makeRng(seed);
  const GROUND = 31; // y du bloc d'herbe (0-indexe)

  for (let z = 0; z < WORLD_Z; z++) {
    for (let x = 0; x < WORLD_X; x++) {
      blocks[blockIndex(x, 0, z)] = B_BEDROCK;
      for (let y = 1; y < GROUND - 3; y++) blocks[blockIndex(x, y, z)] = B_STONE;
      for (let y = GROUND - 3; y < GROUND; y++) blocks[blockIndex(x, y, z)] = B_DIRT;
      blocks[blockIndex(x, GROUND, z)] = B_GRASS;
    }
  }
  // Petit lac de sable + eau pour le decor.
  for (let z = 20; z < 34; z++) {
    for (let x = 20; x < 34; x++) {
      const dx = x - 27, dz = z - 27;
      if (dx * dx + dz * dz < 36) {
        blocks[blockIndex(x, GROUND, z)] = B_SAND;
        blocks[blockIndex(x, GROUND - 1, z)] = B_SAND;
        if (dx * dx + dz * dz < 16) blocks[blockIndex(x, GROUND, z)] = B_WATER;
      }
    }
  }
  // Arbres (hors lac et hors spawn).
  let placed = 0, guard = 0;
  while (placed < 40 && guard++ < 2000) {
    const x = 4 + Math.floor(rng() * (WORLD_X - 8));
    const z = 4 + Math.floor(rng() * (WORLD_Z - 8));
    if (Math.abs(x - WORLD_X / 2) < 6 && Math.abs(z - WORLD_Z / 2) < 6) continue;
    if (blocks[blockIndex(x, GROUND, z)] !== B_GRASS) continue;
    const h = 4 + Math.floor(rng() * 2);
    for (let y = GROUND + 1; y <= GROUND + h; y++) blocks[blockIndex(x, y, z)] = B_LOG;
    for (let dy = h - 2; dy <= h + 1; dy++) {
      const r = dy <= h ? 2 : 1;
      for (let ox = -r; ox <= r; ox++) {
        for (let oz = -r; oz <= r; oz++) {
          if (ox === 0 && oz === 0 && dy <= h) continue;
          const bx = x + ox, by = GROUND + dy, bz = z + oz;
          if (bx < 0 || by >= WORLD_Y || bz < 0 || bz >= WORLD_Z) continue;
          const i = blockIndex(bx, by, bz);
          if (blocks[i] === B_AIR) blocks[i] = B_LEAVES;
        }
      }
    }
    placed++;
  }
  return { blocks, spawn: { x: WORLD_X / 2 + 0.5, y: GROUND + 1, z: WORLD_Z / 2 + 0.5 } };
}

// Charge utile du monde : les clients ClassiCube attendent un en-tete u32
// big-endian (= nombre de blocs) suivi des blocs bruts, le tout gzippe.
// (Sans cet en-tete, le client prend les 4 premiers blocs pour une taille
// absurde et le monde arrive vide.)
function levelPayload(blocks) {
  const out = new Uint8Array(4 + blocks.length);
  const v = blocks.length;
  out[0] = (v >>> 24) & 0xff;
  out[1] = (v >>> 16) & 0xff;
  out[2] = (v >>> 8) & 0xff;
  out[3] = v & 0xff;
  out.set(blocks, 4);
  return out;
}

/* ------------------------- paquets vers le client --------------------- */

function pIdentification(serverName, motd, isOp) {
  const p = new Uint8Array(131);
  p[0] = 0x00;
  p[1] = PROTOCOL_VERSION;
  p.set(str64(serverName), 2);
  p.set(str64(motd), 66);
  p[130] = isOp ? 0x64 : 0x00;
  return p;
}

function pPing() {
  return new Uint8Array([0x01]);
}

function pLevelInit() {
  return new Uint8Array([0x02]);
}

// Decoupe les donnees gzip en morceaux de 1024 octets (+ % d'avancement).
// Retourne un tableau de paquets 0x03 prets a envoyer, dans l'ordre.
function pLevelChunks(gzipped) {
  const total = gzipped.length;
  const out = [];
  const n = Math.max(1, Math.ceil(total / 1024));
  for (let i = 0; i < n; i++) {
    const p = new Uint8Array(1028);
    p[0] = 0x03;
    u16be(p, 1, 1024);
    const start = i * 1024;
    const len = Math.min(1024, total - start);
    p.set(gzipped.subarray(start, start + len), 3);
    // le reste du bloc de 1024 reste a zero (bourrage)
    p[1027] = Math.min(100, Math.floor(((i + 1) / n) * 100));
    out.push(p);
  }
  return out;
}

function pLevelFinalize() {
  const p = new Uint8Array(7);
  p[0] = 0x04;
  u16be(p, 1, WORLD_X);
  u16be(p, 3, WORLD_Y);
  u16be(p, 5, WORLD_Z);
  return p;
}

function pSpawnPlayer(id, name, fx, fy, fz, yaw, pitch) {
  const p = new Uint8Array(74);
  p[0] = 0x07;
  p[1] = id & 0xff;
  p.set(str64(name), 2);
  i16be(p, 66, fx); i16be(p, 68, fy); i16be(p, 70, fz);
  p[72] = yaw & 0xff; p[73] = pitch & 0xff;
  return p;
}

function pTeleport(id, fx, fy, fz, yaw, pitch) {
  const p = new Uint8Array(10);
  p[0] = 0x08;
  p[1] = id & 0xff;
  i16be(p, 2, fx); i16be(p, 4, fy); i16be(p, 6, fz);
  p[8] = yaw & 0xff; p[9] = pitch & 0xff;
  return p;
}

function pPosAndRot(id, dx, dy, dz, yaw, pitch) {
  return new Uint8Array([0x09, id & 0xff, dx & 0xff, dy & 0xff, dz & 0xff, yaw & 0xff, pitch & 0xff]);
}

function pPosOnly(id, dx, dy, dz) {
  return new Uint8Array([0x0a, id & 0xff, dx & 0xff, dy & 0xff, dz & 0xff]);
}

function pRotOnly(id, yaw, pitch) {
  return new Uint8Array([0x0b, id & 0xff, yaw & 0xff, pitch & 0xff]);
}

function pDespawn(id) {
  return new Uint8Array([0x0c, id & 0xff]);
}

function pChat(toId, message) {
  const p = new Uint8Array(66);
  p[0] = 0x0d;
  p[1] = toId & 0xff;
  p.set(str64(message).subarray(0, 64), 2);
  return p;
}

function pDisconnect(reason) {
  const p = new Uint8Array(65);
  p[0] = 0x0e;
  p.set(str64(reason), 1);
  return p;
}

function pExtInfo() {
  // CPE : on annonce notre logiciel, avec ZERO extension.
  // Le client repond avec sa liste (qu'on lit puis ignore).
  const p = new Uint8Array(67);
  p[0] = 0x10;
  p.set(str64('ClassicNode'), 1);
  u16be(p, 65, 0);
  return p;
}

function pSetBlock(x, y, z, type) {
  const p = new Uint8Array(8);
  p[0] = 0x06;
  u16be(p, 1, x); u16be(p, 3, y); u16be(p, 5, z);
  p[7] = type & 0xff;
  return p;
}

/* ---------------------- parseur du flux client (pur) ------------------- */

// Etat du parseur : { buf: Uint8Array (octets en attente), stage }.
// stage 0 = handshake (attend 0x00), stage 1 = jeu.
// pushBytes(state, bytes) -> tableau d'evenements decodes :
//   { t:'identify', version, name, key } | { t:'ping' } |
//   { t:'setblock', x,y,z, mode, type } | { t:'pos', x,y,z, yaw, pitch } |
//   { t:'chat', message } | { t:'cpe', count } |
//   { t:'error', reason }  (paquet inconnu -> deconnecter)
function pushBytes(state, bytes) {
  const events = [];
  const tmp = new Uint8Array(state.buf.length + bytes.length);
  tmp.set(state.buf, 0);
  tmp.set(bytes, state.buf.length);
  state.buf = tmp;
  for (;;) {
    if (state.buf.length < 1) break;
    const id = state.buf[0];
    const need = CLIENT_PACKET_SIZE[id];
    if (need === undefined) {
      events.push({ t: 'error', reason: 'Paquet inconnu' });
      state.buf = new Uint8Array(0);
      break;
    }
    if (state.buf.length < need) break; // paquet incomplet : on attend la suite
    const p = state.buf.subarray(0, need);
    state.buf = state.buf.slice(need);
    const dv = new DataView(p.buffer, p.byteOffset, p.length);
    if (id === 0x00) {
      events.push({
        t: 'identify',
        version: p[1],
        name: unstr64(p, 2),
        key: unstr64(p, 66),
      });
    } else if (id === 0x01) {
      events.push({ t: 'ping' });
    } else if (id === 0x05) {
      events.push({
        t: 'setblock',
        x: dv.getUint16(1), y: dv.getUint16(3), z: dv.getUint16(5),
        mode: p[7], type: p[8],
      });
    } else if (id === 0x08) {
      events.push({
        t: 'pos',
        x: dv.getInt16(2), y: dv.getInt16(4), z: dv.getInt16(6),
        yaw: p[8], pitch: p[9],
      });
    } else if (id === 0x0d) {
      events.push({ t: 'chat', message: unstr64(p, 2) });
    } else if (id === 0x10) {
      events.push({ t: 'cpe', count: dv.getUint16(65) });
      // Les paquets ExtEntry (0x11) qui suivent sont lus comme des
      // evenements 'cpe-entry' et ignores : il faut juste les consommer.
    } else if (id === 0x11) {
      events.push({ t: 'cpe-entry' });
    }
  }
  return events;
}

// Nettoie un pseudo : 2-16 caracteres simples, sinon null.
function cleanName(raw) {
  const name = String(raw || '').replace(/\s+$/g, '');
  if (name.length < 2 || name.length > 16) return null;
  if (!/^[A-Za-z0-9_.+-]+$/.test(name)) return null;
  return name;
}

// Decoupe un message chat en lignes de 64 caracteres (sans couper les mots
// si possible). Les codes couleur "&x" ne sont jamais coupes en deux.
function splitChat(text) {
  const lines = [];
  let rest = String(text);
  while (rest.length > 64) {
    let cut = 64;
    const sp = rest.lastIndexOf(' ', 64);
    if (sp > 40) cut = sp;
    if (rest[cut - 1] === '&') cut--; // ne pas couper un code couleur
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, '');
  }
  if (rest.length) lines.push(rest);
  return lines;
}

// Choisit le paquet de mouvement a diffuser, à partir de l'ancienne et de
// la nouvelle position (coordonnees "fixed point" entieres).
// Retourne null si rien n'a change.
function movePacket(id, o, n) {
  const dx = n.x - o.x, dy = n.y - o.y, dz = n.z - o.z;
  const posChanged = dx !== 0 || dy !== 0 || dz !== 0;
  const rotChanged = n.yaw !== o.yaw || n.pitch !== o.pitch;
  if (!posChanged && !rotChanged) return null;
  const small = Math.abs(dx) <= 127 && Math.abs(dy) <= 127 && Math.abs(dz) <= 127;
  if (!small) return pTeleport(id, n.x, n.y, n.z, n.yaw, n.pitch);
  if (posChanged && rotChanged) return pPosAndRot(id, dx, dy, dz, n.yaw, n.pitch);
  if (posChanged) return pPosOnly(id, dx, dy, dz);
  return pRotOnly(id, n.yaw, n.pitch);
}

// ===== FIN LOGIQUE PURE (testable sans Node) =====
/* ============================================================================
 * SERVEUR NODE (necessite Node.js + `npm install`)
 * ========================================================================== */

const IS_NODE = typeof require !== 'undefined' && typeof process !== 'undefined' && process.versions && process.versions.node;

if (IS_NODE && require.main === module) {
  const http = require('http');
  const zlib = require('zlib');
  const fs = require('fs');
  const path = require('path');
  const { WebSocketServer } = require('ws');

  const PORT = parseInt(process.env.PORT || '25565', 10);
  const SERVER_NAME = (process.env.SERVER_NAME || 'Serveur Test Classic').slice(0, 64);
  const MOTD = (process.env.MOTD || 'Bienvenue !').slice(0, 64);
  const MAX_PLAYERS = parseInt(process.env.MAX_PLAYERS || '32', 10);
  const WORLD_SEED = parseInt(process.env.WORLD_SEED || '1234', 10);
  const SAVE_FILE = path.join(__dirname, 'level.json');
  const ALL_OPS = (process.env.ALL_OPS || 'oui').toLowerCase() !== 'non';

  // --- monde (charge depuis le disque si present) ---
  let level = generateLevel(WORLD_SEED);
  const WORLD_VOLUME = WORLD_X * WORLD_Y * WORLD_Z;
  try {
    if (fs.existsSync(SAVE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8'));
      if (saved.x === WORLD_X && saved.y === WORLD_Y && saved.z === WORLD_Z) {
        const raw = zlib.gunzipSync(Buffer.from(saved.data, 'base64'));
        let arr = null;
        if (raw.length === 4 + WORLD_VOLUME && raw.readUInt32BE(0) === WORLD_VOLUME) {
          arr = raw.subarray(4); // format avec en-tete
        } else if (raw.length === WORLD_VOLUME) {
          arr = raw; // ancien format sans en-tete (serveur v1.0.0)
        }
        if (arr) {
          level.blocks = Uint8Array.from(arr);
          console.log('[srv] monde recharge depuis level.json');
        } else {
          console.log('[srv] sauvegarde incompatible, nouveau monde.');
        }
      }
    }
  } catch (e) {
    console.log('[srv] pas de sauvegarde valide, nouveau monde : ' + e.message);
  }

  let gzippedLevel = null; // Uint8Array (mis en cache)
  function refreshLevelCache() {
    gzippedLevel = Uint8Array.from(zlib.gzipSync(Buffer.from(levelPayload(level.blocks))));
  }
  refreshLevelCache();

  function saveLevel() {
    try {
      fs.writeFileSync(SAVE_FILE, JSON.stringify({
        x: WORLD_X, y: WORLD_Y, z: WORLD_Z,
        data: Buffer.from(zlib.gzipSync(Buffer.from(levelPayload(level.blocks)))).toString('base64'),
      }));
      console.log('[srv] monde sauvegarde.');
    } catch (e) {
      console.log('[srv] sauvegarde impossible : ' + e.message);
    }
  }
  setInterval(saveLevel, 120000);
  process.on('SIGTERM', () => { saveLevel(); process.exit(0); });
  process.on('SIGINT', () => { saveLevel(); process.exit(0); });

  // --- joueurs ---
  // client = { ws, id, name, x,y,z, yaw,pitch, stage, parseState, alive }
  const clients = new Set();
  const usedIds = new Set();
  function allocId() {
    for (let i = 0; i <= 127; i++) {
      if (!usedIds.has(i)) { usedIds.add(i); return i; }
    }
    return -1;
  }
  function send(ws, packet) {
    if (ws.readyState !== 1) return false;
    try {
      ws.send(Buffer.from(packet.buffer, packet.byteOffset, packet.length));
      return true;
    } catch (e) { return false; }
  }
  function broadcast(packet, except) {
    for (const c of clients) {
      if (c.stage !== 1) continue;
      if (except && c === except) continue;
      if (!send(c.ws, packet)) { try { c.ws.terminate(); } catch (e) {} }
    }
  }
  function broadcastChat(text) {
    for (const line of splitChat(text)) broadcast(pChat(0, line));
  }
  function kick(client, reason) {
    send(client.ws, pDisconnect(reason));
    setTimeout(() => { try { client.ws.close(); } catch (e) {} }, 200);
  }

  function spawnCoords() {
    return {
      x: Math.floor(level.spawn.x * 32),
      y: Math.floor(level.spawn.y * 32) + 51,
      z: Math.floor(level.spawn.z * 32),
      yaw: 0, pitch: 0,
    };
  }

  function handleCommand(client, cmd) {
    const parts = cmd.slice(1).split(' ');
    const name = (parts[0] || '').toLowerCase();
    if (name === 'help' || name === 'aide') {
      send(client.ws, pChat(0, 'Commandes : /help /spawn /players'));
    } else if (name === 'spawn') {
      const s = spawnCoords();
      client.x = s.x; client.y = s.y; client.z = s.z;
      client.yaw = s.yaw; client.pitch = s.pitch;
      send(client.ws, pTeleport(client.id, s.x, s.y, s.z, s.yaw, s.pitch));
      send(client.ws, pChat(0, 'Teleporte au spawn.'));
    } else if (name === 'players' || name === 'list' || name === 'joueurs') {
      const names = [...clients].filter((c) => c.stage === 1).map((c) => c.name);
      send(client.ws, pChat(0, 'En ligne (' + names.length + ') :'));
      const line = names.join(', ');
      for (const chunk of splitChat(line)) send(client.ws, pChat(0, chunk));
    } else {
      send(client.ws, pChat(0, 'Commande inconnue. Essaie /help'));
    }
  }

  function onPacket(client, ev) {
    if (ev.t === 'ping') {
      send(client.ws, pPing());
      return;
    }
    if (client.stage === 0) {
      if (ev.t !== 'identify') return; // on ignore tout avant le handshake
      if (ev.version !== PROTOCOL_VERSION) {
        kick(client, 'Mauvaise version (il faut la 1.3.x / v7).');
        return;
      }
      const name = cleanName(ev.name);
      if (!name) {
        kick(client, 'Pseudo invalide (2-16 lettres/chiffres).');
        return;
      }
      for (const c of clients) {
        if (c.stage === 1 && c.name.toLowerCase() === name.toLowerCase()) {
          kick(client, 'Ce pseudo est deja pris.');
          return;
        }
      }
      if ([...clients].filter((c) => c.stage === 1).length >= MAX_PLAYERS) {
        kick(client, 'Serveur plein, reessaie plus tard.');
        return;
      }
      const id = allocId();
      if (id < 0) {
        kick(client, 'Serveur plein, reessaie plus tard.');
        return;
      }
      client.name = name;
      client.id = id;
      client.stage = 1;
      const s = spawnCoords();
      client.x = s.x; client.y = s.y; client.z = s.z;
      client.yaw = s.yaw; client.pitch = s.pitch;

      send(client.ws, pIdentification(SERVER_NAME, MOTD, ALL_OPS));
      send(client.ws, pExtInfo());
      send(client.ws, pLevelInit());
      for (const chunk of pLevelChunks(gzippedLevel)) send(client.ws, chunk);
      send(client.ws, pLevelFinalize());
      // spawn de soi-meme (id 0xFF) + joueurs deja presents
      send(client.ws, pSpawnPlayer(0xff, name, s.x, s.y, s.z, s.yaw, s.pitch));
      for (const c of clients) {
        if (c === client || c.stage !== 1) continue;
        send(client.ws, pSpawnPlayer(c.id, c.name, c.x, c.y, c.z, c.yaw, c.pitch));
      }
      broadcast(pSpawnPlayer(id, name, s.x, s.y, s.z, s.yaw, s.pitch), client);
      broadcastChat('&e' + name + ' a rejoint le serveur.');
      console.log('[srv] + ' + name + ' (id ' + id + ')');
      return;
    }
    // --- en jeu ---
    if (ev.t === 'setblock') {
      const { x, y, z, mode, type } = ev;
      if (x >= WORLD_X || y >= WORLD_Y || z >= WORLD_Z) return;
      if (type > 49) return;
      const nt = mode === 0 ? B_AIR : type;
      level.blocks[blockIndex(x, y, z)] = nt;
      broadcast(pSetBlock(x, y, z, nt));
      return;
    }
    if (ev.t === 'pos') {
      const o = { x: client.x, y: client.y, z: client.z, yaw: client.yaw, pitch: client.pitch };
      const n = { x: ev.x, y: ev.y, z: ev.z, yaw: ev.yaw, pitch: ev.pitch };
      client.x = n.x; client.y = n.y; client.z = n.z;
      client.yaw = n.yaw; client.pitch = n.pitch;
      const pkt = movePacket(client.id, o, n);
      if (pkt) broadcast(pkt, client);
      return;
    }
    if (ev.t === 'chat') {
      const msg = ev.message;
      if (!msg) return;
      if (msg[0] === '/') { handleCommand(client, msg); return; }
      console.log('<' + client.name + '> ' + msg);
      broadcastChat(client.name + ': ' + msg);
      return;
    }
    // 'cpe' / 'cpe-entry' : reponse CPE du client, juste consommee.
  }

  // --- HTTP + WebSocket ---
  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      const n = [...clients].filter((c) => c.stage === 1).length;
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(SERVER_NAME + '\nJoueurs en ligne : ' + n + '/' + MAX_PLAYERS + '\n');
    } else {
      res.writeHead(404);
      res.end('introuvable');
    }
  });

  const wss = new WebSocketServer({
    server,
    // Le client web exige que le serveur confirme le sous-protocole,
    // sinon le navigateur refuse la connexion.
    handleProtocols: (protocols) => {
      const list = [...protocols];
      if (list.includes('ClassiCube')) return 'ClassiCube';
      return false;
    },
  });

  wss.on('connection', (ws) => {
    const client = {
      ws, id: -1, name: '?', x: 0, y: 0, z: 0, yaw: 0, pitch: 0,
      stage: 0, parseState: { buf: new Uint8Array(0) },
    };
    clients.add(client);
    let handshakeTimer = setTimeout(() => {
      if (client.stage === 0) { try { ws.close(); } catch (e) {} }
    }, 15000);

    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (data) => {
      const bytes = data instanceof Buffer
        ? new Uint8Array(data.buffer, data.byteOffset, data.length)
        : new Uint8Array(data);
      let events;
      try {
        events = pushBytes(client.parseState, bytes);
      } catch (e) {
        try { ws.close(); } catch (e2) {}
        return;
      }
      for (const ev of events) {
        if (ev.t === 'error') { try { ws.close(); } catch (e) {} return; }
        try { onPacket(client, ev); } catch (e) { console.log('[srv] erreur paquet : ' + e.message); }
      }
    });

    ws.on('close', () => {
      clearTimeout(handshakeTimer);
      clients.delete(client);
      if (client.stage === 1) {
        usedIds.delete(client.id);
        broadcast(pDespawn(client.id));
        broadcastChat('&e' + client.name + ' a quitte le serveur.');
        console.log('[srv] - ' + client.name);
      }
    });

    ws.on('error', () => {
      try { ws.close(); } catch (e) {}
    });
  });

  // Menage des connexions mortes (toutes les 30 s).
  setInterval(() => {
    for (const client of clients) {
      if (client.ws.isAlive === false) {
        try { client.ws.terminate(); } catch (e) {}
        continue;
      }
      client.ws.isAlive = false;
      try { client.ws.ping(); } catch (e) {}
    }
  }, 30000);

  server.listen(PORT, '0.0.0.0', () => {
    console.log('[srv] "' + SERVER_NAME + '" en ligne sur le port ' + PORT);
  });
}
