require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');

const app = express();
const PORT = process.env.PORT || 3000;

const ADMIN_PIN = process.env.ADMIN_PIN || '2026';
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'lotopro_db.json');

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const drawSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    date: { type: String, required: true, index: true },
    slot: { type: Number, required: true },
    label: { type: String, required: true },
    gagnants: { type: [Number], required: true },
    machine: { type: [Number], default: [] },
    source: { type: String, default: 'manual' },
    createdAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const schemaItemSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    title: { type: String, required: true },
    ruleType: { type: String, required: true },
    description: { type: String, required: true },
    active: { type: Boolean, default: true },
    createdAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const DrawModel = mongoose.models.Draw || mongoose.model('Draw', drawSchema, 'draws');
const SchemaModel = mongoose.models.SchemaRule || mongoose.model('SchemaRule', schemaItemSchema, 'schemas');

let dbMode = 'local-json';
let lastDbError = null;

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeNum(n) {
  const x = Number(n);
  if (!Number.isInteger(x) || x < 1 || x > 90) return null;
  return x;
}

function cleanFiveNums(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    const n = normalizeNum(item);
    if (n !== null && !out.includes(n)) out.push(n);
    if (out.length === 5) break;
  }
  return out;
}

function normalizeDateStr(d) {
  const s = String(d || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return todayISO();
}

function makeDrawFingerprint(draw) {
  const dt = normalizeDateStr(draw.date);
  const gagSorted = cleanFiveNums(draw.gagnants).slice().sort((a, b) => a - b).join('-');
  const lbl = String(draw.label || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return `${dt}__${lbl}__${gagSorted}`;
}

function makeDrawDateNumsFingerprint(draw) {
  const dt = normalizeDateStr(draw.date);
  const gagSorted = cleanFiveNums(draw.gagnants).slice().sort((a, b) => a - b).join('-');
  return `${dt}__nums__${gagSorted}`;
}

function defaultSeedData() {
  const d0 = todayISO();
  const d1 = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  return {
    draws: [
      {
        id: 'seed-1',
        date: d0,
        slot: 1,
        label: 'Reveil (10h00)',
        gagnants: [12, 27, 44, 68, 81],
        machine: [5, 19, 36, 53, 77],
        source: 'seed',
        createdAt: new Date().toISOString()
      },
      {
        id: 'seed-2',
        date: d0,
        slot: 2,
        label: 'Emergence (13h00)',
        gagnants: [8, 23, 41, 59, 86],
        machine: [14, 29, 47, 62, 73],
        source: 'seed',
        createdAt: new Date().toISOString()
      },
      {
        id: 'seed-3',
        date: d1,
        slot: 1,
        label: 'Reveil (10h00)',
        gagnants: [4, 18, 35, 61, 89],
        machine: [9, 22, 40, 58, 84],
        source: 'seed',
        createdAt: new Date().toISOString()
      }
    ],
    schemas: [
      {
        id: 'sch-1',
        title: 'Suivi Miroir / Dizaine',
        ruleType: 'mirror',
        description: 'Repère les retours de dizaine et symétries entre Gagnants et Machine.',
        active: true,
        createdAt: new Date().toISOString()
      },
      {
        id: 'sch-2',
        title: 'Équilibre Pair / Impair & Somme',
        ruleType: 'parity-sum',
        description: 'Surveille la répartition pair/impair et la zone de somme des 5 gagnants.',
        active: true,
        createdAt: new Date().toISOString()
      }
    ]
  };
}

function ensureLocalFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify(defaultSeedData(), null, 2), 'utf8');
  }
}

function readLocalDb() {
  ensureLocalFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return {
      draws: Array.isArray(parsed.draws) ? parsed.draws : [],
      schemas: Array.isArray(parsed.schemas) ? parsed.schemas : []
    };
  } catch (_) {
    const seed = defaultSeedData();
    fs.writeFileSync(DB_FILE, JSON.stringify(seed, null, 2), 'utf8');
    return seed;
  }
}

function writeLocalDb(data) {
  ensureLocalFile();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

async function initDatabase() {
  if (!MONGODB_URI) {
    dbMode = 'local-json';
    ensureLocalFile();
    return;
  }

  try {
    await mongoose.connect(MONGODB_URI, {
      serverSelectionTimeoutMS: 12000,
      socketTimeoutMS: 20000
    });
    dbMode = 'mongodb';
    lastDbError = null;
    console.log('Connecté à MongoDB Atlas');

    const countDraws = await DrawModel.countDocuments();
    const countSchemas = await SchemaModel.countDocuments();
    if (countDraws === 0 && countSchemas === 0) {
      const seed = defaultSeedData();
      await DrawModel.insertMany(seed.draws, { ordered: false }).catch(() => {});
      await SchemaModel.insertMany(seed.schemas, { ordered: false }).catch(() => {});
    }
  } catch (err) {
    dbMode = 'local-json';
    lastDbError = err.message || String(err);
    console.error('Erreur MongoDB Atlas, bascule sur lotopro_db.json :', lastDbError);
    ensureLocalFile();
  }
}

async function getAllData() {
  if (dbMode === 'mongodb') {
    const [draws, schemas] = await Promise.all([
      DrawModel.find({}).lean(),
      SchemaModel.find({}).lean()
    ]);
    return { draws, schemas };
  }
  return readLocalDb();
}

async function appendUniqueDraws(incomingDraws) {
  const current = await getAllData();
  const existingExact = new Set(current.draws.map(makeDrawFingerprint));
  const existingByDateNums = new Set(current.draws.map(makeDrawDateNumsFingerprint));

  const added = [];
  let duplicatesSkipped = 0;

  for (const raw of incomingDraws) {
    const gagnants = cleanFiveNums(raw.gagnants);
    if (gagnants.length !== 5) continue;

    const machine = cleanFiveNums(raw.machine);
    const date = normalizeDateStr(raw.date);
    const label = String(raw.label || `Tirage #${current.draws.length + added.length + 1}`).trim().slice(0, 80);
    const slot = Number(raw.slot) > 0 ? Number(raw.slot) : current.draws.filter(d => d.date === date).length + added.filter(d => d.date === date).length + 1;

    const candidate = {
      id: raw.id || `draw-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      date,
      slot,
      label,
      gagnants,
      machine,
      source: raw.source || 'admin',
      createdAt: new Date().toISOString()
    };

    const fpExact = makeDrawFingerprint(candidate);
    const fpDateNums = makeDrawDateNumsFingerprint(candidate);

    if (existingExact.has(fpExact) || existingByDateNums.has(fpDateNums)) {
      duplicatesSkipped++;
      continue;
    }

    existingExact.add(fpExact);
    existingByDateNums.add(fpDateNums);
    added.push(candidate);
  }

  if (added.length > 0) {
    if (dbMode === 'mongodb') {
      await DrawModel.insertMany(added, { ordered: false }).catch(() => {});
    } else {
      current.draws.push(...added);
      writeLocalDb(current);
    }
  }

  const updatedData = await getAllData();
  return {
    added,
    duplicatesSkipped,
    draws: updatedData.draws
  };
}

function checkAdminAuth(req, res, next) {
  const token = String(req.headers['x-admin-token'] || '');
  const expected = crypto.createHash('sha256').update(`lotopro:${ADMIN_PIN}`).digest('hex');
  if (token && token === expected) return next();
  return res.status(401).json({ ok: false, error: 'PIN Admin invalide ou session expirée.' });
}

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    dbMode,
    aiConfigured: Boolean(GEMINI_API_KEY),
    geminiModel: GEMINI_MODEL,
    lastDbError
  });
});

app.post('/api/auth/verify', (req, res) => {
  const pin = String((req.body && req.body.pin) || '').trim();
  if (pin !== ADMIN_PIN) {
    return res.status(401).json({ ok: false, error: 'Code PIN incorrect.' });
  }
  const token = crypto.createHash('sha256').update(`lotopro:${ADMIN_PIN}`).digest('hex');
  res.json({ ok: true, token });
});

app.get('/api/data', async (req, res) => {
  try {
    const data = await getAllData();
    res.json({
      ok: true,
      dbMode,
      aiConfigured: Boolean(GEMINI_API_KEY),
      draws: data.draws,
      schemas: data.schemas
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/draws', checkAdminAuth, async (req, res) => {
  try {
    const payload = req.body || {};
    const list = Array.isArray(payload.draws) ? payload.draws : [payload];
    const result = await appendUniqueDraws(list);
    res.json({
      ok: true,
      dbMode,
      addedCount: result.added.length,
      duplicatesSkipped: result.duplicatesSkipped,
      added: result.added,
      draws: result.draws
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/draws/:id', checkAdminAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!id) return res.status(400).json({ ok: false, error: 'ID manquant.' });

    if (dbMode === 'mongodb') {
      await DrawModel.deleteOne({ id });
    } else {
      const data = readLocalDb();
      data.draws = data.draws.filter(d => d.id !== id);
      writeLocalDb(data);
    }

    const updated = await getAllData();
    res.json({ ok: true, draws: updated.draws });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/schemas', checkAdminAuth, async (req, res) => {
  try {
    const { title, ruleType, description, active } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({ ok: false, error: 'Titre de règle requis.' });
    }
    const item = {
      id: `sch-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      title: String(title).trim().slice(0, 80),
      ruleType: String(ruleType || 'custom').trim().slice(0, 40),
      description: String(description || '').trim().slice(0, 240),
      active: active !== false,
      createdAt: new Date().toISOString()
    };

    if (dbMode === 'mongodb') {
      await SchemaModel.create(item);
    } else {
      const data = readLocalDb();
      data.schemas.push(item);
      writeLocalDb(data);
    }

    const updated = await getAllData();
    res.json({ ok: true, item, schemas: updated.schemas });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/schemas/:id', checkAdminAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (dbMode === 'mongodb') {
      await SchemaModel.deleteOne({ id });
    } else {
      const data = readLocalDb();
      data.schemas = data.schemas.filter(s => s.id !== id);
      writeLocalDb(data);
    }
    const updated = await getAllData();
    res.json({ ok: true, schemas: updated.schemas });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/parse-image', checkAdminAuth, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }
    const { imageBase64, mimeType, fallbackDate } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ ok: false, error: 'Image manquante.' });
    }

    const prompt = `Extrais tous les tirages de loterie 5/90 visibles sur cette image.
Pour chaque tirage, récupère :
- "date" au format YYYY-MM-DD (si une date est affichée sur la capture, utilise cette date exacte ; sinon utilise "${normalizeDateStr(fallbackDate)}").
- "label" : nom/créneau du tirage (ex: Reveil, Emergence, etc.).
- "gagnants" : tableau de 5 entiers entre 1 et 90.
- "machine" : tableau de 0 à 5 entiers entre 1 et 90.

Réponds UNIQUEMENT avec un objet JSON valide :
{"draws":[{"date":"YYYY-MM-DD","label":"...","gagnants":[1,2,3,4,5],"machine":[6,7,8,9,10]}]}`;

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: mimeType || 'image/jpeg',
                  data: imageBase64
                }
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: 'application/json'
        }
      })
    });

    const json = await response.json();
    const rawText = (((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);
    const draws = Array.isArray(parsed.draws)
      ? parsed.draws
          .map((d, idx) => ({
            date: normalizeDateStr(d.date || fallbackDate),
            slot: idx + 1,
            label: String(d.label || `Tirage #${idx + 1}`).trim(),
            gagnants: cleanFiveNums(d.gagnants),
            machine: cleanFiveNums(d.machine),
            source: 'ai-image'
          }))
          .filter(d => d.gagnants.length === 5)
      : [];

    res.json({ ok: true, draws });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ai-analyze', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'Analyse IA non configurée sur le serveur.' });
    }
    const { draws, schemas, topNumbers } = req.body || {};
    const prompt = `Tu es un analyste statistique LotoPro 5/90 (à but informatif et de suivi de schémas uniquement).
Voici les tirages récents : ${JSON.stringify((draws || []).slice(-25))}
Voici les schémas actifs : ${JSON.stringify(schemas || [])}
Voici les indicateurs locaux calculés : ${JSON.stringify(topNumbers || {})}

Fournis une synthèse claire en français : observations de fréquence, dizaines actives, correspondances Gagnants/Machine, et une sélection indicative de 5 numéros (1..90) basée sur ces schémas, en rappelant qu'il n'y a aucune garantie de gain.`;

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }]
      })
    });
    const json = await response.json();
    const analysis = (((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || 'Aucune analyse générée.';
    res.json({ ok: true, analysis });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Serveur LotoPro 5/90 démarré sur le port ${PORT} (${dbMode})`);
  });
});
