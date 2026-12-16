const express = require('express');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || '1234';
const MONGODB_URI = process.env.MONGODB_URI || '';

const PUBLIC_APP_URL =
  process.env.SELF_PING_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  `http://127.0.0.1:${PORT}`;

const PING_INTERVAL_MS = Number(process.env.PING_INTERVAL_MS) || 10 * 60 * 1000;
const AUTO_PING_ENABLED = process.env.AUTO_PING_ENABLED !== 'false';

const DATA_DIR = fs.existsSync('/data') ? '/data' : path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
const DB_FILE = path.join(DATA_DIR, 'lotopro_db.json');

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const DEFAULT_DAILY_PRONO = {
  title: 'Pronostic Yann jeux 10h',
  date: new Date().toISOString().slice(0, 10),
  slotLabel: 'Jeu 10h',
  twoSur: '10-40',
  perm: '10-40-20-50',
  note: '',
  updatedAt: new Date().toISOString()
};

const INITIAL_DATA = {
  draws: [
    { id: '2026-12-14_1', date: '2026-12-14', slot: 1, label: 'Digital Reveil 7h', gagnants: [38, 27, 45, 14, 36], machine: [67, 73, 68, 54, 62] },
    { id: '2026-12-14_2', date: '2026-12-14', slot: 2, label: 'Soleil', gagnants: [42, 9, 47, 55, 54], machine: [57, 75, 11, 90, 35] },
    { id: '2026-12-14_3', date: '2026-12-14', slot: 3, label: 'La Matinale', gagnants: [50, 58, 66, 56, 28], machine: [65, 25, 19, 5, 74] },
    { id: '2026-12-14_4', date: '2026-12-14', slot: 4, label: 'Emergence', gagnants: [23, 28, 12, 46, 18], machine: [64, 67, 52, 89, 21] },
    { id: '2026-12-14_5', date: '2026-12-14', slot: 5, label: 'Sika', gagnants: [21, 2, 61, 12, 18], machine: [85, 7, 80, 52, 35] },
    { id: '2026-12-14_6', date: '2026-12-14', slot: 6, label: 'Afterwork', gagnants: [79, 90, 24, 59, 8], machine: [5, 30, 75, 70, 73] },
    { id: '2026-12-14_7', date: '2026-12-14', slot: 7, label: 'Lucky Tuesday', gagnants: [10, 74, 15, 77, 42], machine: [] },
    { id: '2026-12-14_8', date: '2026-12-14', slot: 8, label: 'Digital 21h', gagnants: [39, 86, 49, 25, 64], machine: [87, 44, 56, 20, 71] },
    { id: '2026-12-14_9', date: '2026-12-14', slot: 9, label: 'Digital 22h', gagnants: [58, 73, 55, 10, 51], machine: [77, 48, 9, 30, 85] },
    { id: '2026-12-14_10', date: '2026-12-14', slot: 10, label: 'Digital 23h', gagnants: [83, 70, 20, 78, 16], machine: [64, 50, 17, 12, 76] }
  ],
  schemas: [],
  predictions: [],
  dailyProno: { ...DEFAULT_DAILY_PRONO },
  updatedAt: new Date().toISOString()
};

const StoreSchema = new mongoose.Schema(
  {
    key: { type: String, unique: true, required: true },
    draws: { type: Array, default: [] },
    schemas: { type: Array, default: [] },
    predictions: { type: Array, default: [] },
    dailyProno: { type: Object, default: () => ({ ...DEFAULT_DAILY_PRONO }) },
    updatedAt: { type: String, default: () => new Date().toISOString() }
  },
  { minimize: false }
);

const StoreModel = mongoose.model('LotoProStore', StoreSchema);

let useMongo = false;
let lastPingAt = null;
let pingCount = 0;

async function initDatabase() {
  if (!MONGODB_URI) {
    console.log('MONGODB_URI non défini : stockage fichier local (' + DB_FILE + ')');
    return;
  }
  try {
    await mongoose.connect(MONGODB_URI);
    useMongo = true;
    console.log('Connecté avec succès à MongoDB Atlas');

    const existing = await StoreModel.findOne({ key: 'main' }).lean();
    if (!existing) {
      let seed = INITIAL_DATA;
      if (fs.existsSync(DB_FILE)) {
        try {
          seed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        } catch (_) {}
      }
      await StoreModel.create({
        key: 'main',
        ...normalizePayload(seed),
        updatedAt: new Date().toISOString()
      });
    }
  } catch (err) {
    console.error('Erreur connexion MongoDB, repli fichier local :', err.message);
    useMongo = false;
  }
}

function normalizeDailyProno(raw) {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_DAILY_PRONO };
  return {
    title: String(raw.title || DEFAULT_DAILY_PRONO.title),
    date: String(raw.date || DEFAULT_DAILY_PRONO.date),
    slotLabel: String(raw.slotLabel || DEFAULT_DAILY_PRONO.slotLabel),
    twoSur: String(raw.twoSur ?? DEFAULT_DAILY_PRONO.twoSur),
    perm: String(raw.perm ?? DEFAULT_DAILY_PRONO.perm),
    note: String(raw.note ?? ''),
    updatedAt: raw.updatedAt || new Date().toISOString()
  };
}

function normalizePayload(raw) {
  const draws = Array.isArray(raw?.draws) ? [...raw.draws] : [];
  draws.sort((a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.slot) - Number(b.slot));
  return {
    draws,
    schemas: Array.isArray(raw?.schemas) ? raw.schemas : [],
    predictions: Array.isArray(raw?.predictions) ? raw.predictions : [],
    dailyProno: normalizeDailyProno(raw?.dailyProno),
    updatedAt: raw?.updatedAt || new Date().toISOString()
  };
}

async function readDB() {
  if (useMongo) {
    const doc = await StoreModel.findOne({ key: 'main' }).lean();
    if (doc) return normalizePayload(doc);
  }
  try {
    if (!fs.existsSync(DB_FILE)) {
      fs.writeFileSync(DB_FILE, JSON.stringify(INITIAL_DATA, null, 2), 'utf8');
      return normalizePayload(INITIAL_DATA);
    }
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return normalizePayload(parsed);
  } catch (err) {
    console.error('Erreur lecture DB locale:', err);
    return normalizePayload(INITIAL_DATA);
  }
}

async function writeDB(db) {
  const clean = normalizePayload(db);
  clean.updatedAt = new Date().toISOString();

  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(clean, null, 2), 'utf8');
  } catch (_) {}

  if (useMongo) {
    await StoreModel.findOneAndUpdate(
      { key: 'main' },
      {
        $set: {
          draws: clean.draws,
          schemas: clean.schemas,
          predictions: clean.predictions,
          dailyProno: clean.dailyProno,
          updatedAt: clean.updatedAt
        }
      },
      { upsert: true, new: true }
    );
  }
  return clean;
}

function requireAdmin(req, res, next) {
  const pin = req.headers['x-admin-pin'] || req.body?.pin;
  if (!ADMIN_PIN || ADMIN_PIN === 'OPEN') return next();
  if (String(pin) !== String(ADMIN_PIN)) {
    return res.status(401).json({ error: 'Code PIN administrateur requis ou incorrect.' });
  }
  next();
}

app.get('/api/ping', (req, res) => {
  res.json({
    alive: true,
    uptimeSeconds: Math.floor(process.uptime()),
    pingCount,
    lastPingAt,
    timestamp: new Date().toISOString()
  });
});

app.post('/api/auth', (req, res) => {
  const { pin } = req.body || {};
  if (!ADMIN_PIN || ADMIN_PIN === 'OPEN' || String(pin) === String(ADMIN_PIN)) {
    return res.json({ authorized: true });
  }
  return res.status(401).json({ authorized: false, error: 'Code PIN incorrect' });
});

app.get('/api/data', async (req, res) => {
  try {
    const db = await readDB();
    res.json({
      ...db,
      storageMode: useMongo ? 'mongodb' : 'local_file',
      autoPing: {
        enabled: AUTO_PING_ENABLED,
        intervalMs: PING_INTERVAL_MS,
        pingCount,
        lastPingAt
      }
    });
  } catch (err) {
    res.status(500).json({ error: 'Erreur lecture des données.' });
  }
});

app.post('/api/prono', requireAdmin, async (req, res) => {
  try {
    const incoming = req.body?.dailyProno || req.body?.prono || req.body;
    if (!incoming || typeof incoming !== 'object') {
      return res.status(400).json({ error: 'Pronostic invalide.' });
    }
    const db = await readDB();
    db.dailyProno = normalizeDailyProno({
      ...db.dailyProno,
      ...incoming,
      updatedAt: new Date().toISOString()
    });
    const saved = await writeDB(db);
    res.json({ ok: true, dailyProno: saved.dailyProno, updatedAt: saved.updatedAt });
  } catch (err) {
    res.status(500).json({ error: 'Erreur enregistrement du pronostic du jour.' });
  }
});

app.post('/api/draws', requireAdmin, async (req, res) => {
  try {
    const incoming = Array.isArray(req.body.draws) ? req.body.draws : [];
    if (!incoming.length) return res.status(400).json({ error: 'Aucun tirage fourni.' });

    const db = await readDB();
    const map = new Map(db.draws.map(d => [`${d.date}_${d.slot}`, d]));

    for (const item of incoming) {
      if (!item.date || !item.slot || !Array.isArray(item.gagnants) || item.gagnants.length !== 5) continue;
      const key = `${item.date}_${Number(item.slot)}`;
      map.set(key, {
        id: key,
        date: item.date,
        slot: Number(item.slot),
        label: item.label || `Créneau #${item.slot}`,
        gagnants: item.gagnants.map(Number),
        machine: Array.isArray(item.machine) ? item.machine.map(Number) : []
      });
    }

    db.draws = Array.from(map.values());
    const saved = await writeDB(db);
    res.json({ ok: true, totalDraws: saved.draws.length, updatedAt: saved.updatedAt });
  } catch (err) {
    res.status(500).json({ error: 'Erreur enregistrement des tirages.' });
  }
});

app.delete('/api/draws/:id', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    db.draws = db.draws.filter(d => d.id !== req.params.id);
    const saved = await writeDB(db);
    res.json({ ok: true, totalDraws: saved.draws.length });
  } catch (err) {
    res.status(500).json({ error: 'Erreur suppression du tirage.' });
  }
});

app.post('/api/schemas', requireAdmin, async (req, res) => {
  try {
    const schema = req.body.schema;
    if (!schema || !schema.title) return res.status(400).json({ error: 'Schéma invalide.' });

    const db = await readDB();
    schema.id = schema.id || 'sch_' + Date.now();
    schema.createdAt = new Date().toISOString();
    db.schemas.unshift(schema);
    const saved = await writeDB(db);
    res.json({ ok: true, schema, totalSchemas: saved.schemas.length });
  } catch (err) {
    res.status(500).json({ error: 'Erreur enregistrement du schéma.' });
  }
});

app.delete('/api/schemas/:id', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    db.schemas = db.schemas.filter(s => s.id !== req.params.id);
    const saved = await writeDB(db);
    res.json({ ok: true, totalSchemas: saved.schemas.length });
  } catch (err) {
    res.status(500).json({ error: 'Erreur suppression du schéma.' });
  }
});

app.post('/api/predictions', requireAdmin, async (req, res) => {
  try {
    const pred = req.body.prediction;
    if (!pred) return res.status(400).json({ error: 'Pronostic invalide.' });

    const db = await readDB();
    pred.id = pred.id || 'pred_' + Date.now();
    db.predictions.unshift(pred);
    const saved = await writeDB(db);
    res.json({ ok: true, predictions: saved.predictions });
  } catch (err) {
    res.status(500).json({ error: 'Erreur enregistrement du pronostic.' });
  }
});

app.post('/api/import', requireAdmin, async (req, res) => {
  try {
    const { payload, mode } = req.body || {};
    if (!payload || !Array.isArray(payload.draws)) {
      return res.status(400).json({ error: 'Format JSON invalide.' });
    }

    const db = await readDB();
    if (mode === 'replace') {
      db.draws = payload.draws;
      db.schemas = Array.isArray(payload.schemas) ? payload.schemas : [];
      db.predictions = Array.isArray(payload.predictions) ? payload.predictions : [];
      if (payload.dailyProno) db.dailyProno = normalizeDailyProno(payload.dailyProno);
    } else {
      const drawMap = new Map(db.draws.map(d => [`${d.date}_${d.slot}`, d]));
      payload.draws.forEach(d => drawMap.set(`${d.date}_${d.slot}`, d));
      db.draws = Array.from(drawMap.values());

      const schMap = new Map(db.schemas.map(s => [s.id, s]));
      (payload.schemas || []).forEach(s => schMap.set(s.id, s));
      db.schemas = Array.from(schMap.values());

      const predMap = new Map(db.predictions.map(p => [p.id, p]));
      (payload.predictions || []).forEach(p => predMap.set(p.id, p));
      db.predictions = Array.from(predMap.values());

      if (payload.dailyProno) db.dailyProno = normalizeDailyProno(payload.dailyProno);
    }

    const saved = await writeDB(db);
    res.json({ ok: true, totalDraws: saved.draws.length, totalSchemas: saved.schemas.length });
  } catch (err) {
    res.status(500).json({ error: 'Erreur import JSON.' });
  }
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    storageMode: useMongo ? 'mongodb' : 'local_file',
    autoPing: {
      enabled: AUTO_PING_ENABLED,
      intervalMs: PING_INTERVAL_MS,
      pingCount,
      lastPingAt
    },
    timestamp: new Date().toISOString()
  });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function sendSelfPing() {
  const targetUrl = new URL('/api/ping', PUBLIC_APP_URL);
  const client = targetUrl.protocol === 'https:' ? https : http;

  const req = client.get(targetUrl.toString(), res => {
    res.resume();
    pingCount += 1;
    lastPingAt = new Date().toISOString();
    console.log(`[Auto-Ping #${pingCount}] ${targetUrl.toString()} -> HTTP ${res.statusCode}`);
  });

  req.on('error', err => {
    console.warn(`[Auto-Ping] Échec vers ${targetUrl.toString()} : ${err.message}`);
  });

  req.setTimeout(10000, () => {
    req.destroy();
  });
}

function startAutoPing() {
  if (!AUTO_PING_ENABLED) {
    console.log('Auto-ping désactivé (AUTO_PING_ENABLED=false)');
    return;
  }
  console.log(`Auto-ping activé toutes les ${Math.round(PING_INTERVAL_MS / 1000)}s vers ${PUBLIC_APP_URL}/api/ping`);
  setTimeout(sendSelfPing, 60 * 1000);
  setInterval(sendSelfPing, PING_INTERVAL_MS);
}

initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`LotoPro 5/90 Server démarré sur le port ${PORT}`);
    startAutoPing();
  });
});
