try {
  require('dotenv').config();
} catch (_) {}

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');

const app = express();
const PORT = process.env.PORT || 3000;

const ADMIN_PIN = (process.env.ADMIN_PIN || '1234').trim();
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'lotopro_db.json');

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --- SCHÉMAS MONGOOSE ---
const drawSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    date: { type: String, required: true, index: true },
    slot: { type: Number, default: 1 },
    label: { type: String, required: true },
    gagnants: { type: [Number], required: true },
    machine: { type: [Number], default: [] },
    createdAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const schemaRuleSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    title: { type: String, required: true },
    triggers: { type: [Number], default: [] },
    targets: { type: [Number], default: [] },
    createdAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const settingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, index: true },
    value: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedAt: { type: Date, default: Date.now }
  },
  { _id: false }
);

const DrawModel = mongoose.models.Draw || mongoose.model('Draw', drawSchema, 'draws');
const SchemaModel = mongoose.models.SchemaRule || mongoose.model('SchemaRule', schemaRuleSchema, 'schemas');
const SettingModel = mongoose.models.Setting || mongoose.model('Setting', settingSchema, 'settings');

let dbMode = 'local-json';
let lastDbError = null;

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeDateStr(d, fallbackDate = todayISO()) {
  const s = String(d || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const fb = String(fallbackDate || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(fb)) return fb;
  return todayISO();
}

function cleanFiveNums(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 1 && n <= 90 && !out.includes(n)) {
      out.push(n);
    }
    if (out.length === 5) break;
  }
  return out;
}

function cleanNumList(arr, maxLen = 8) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 1 && n <= 90 && !out.includes(n)) {
      out.push(n);
    }
    if (out.length >= maxLen) break;
  }
  return out;
}

function drawUniqueKey(d, fallbackDate = todayISO()) {
  const dt = normalizeDateStr(d.date, fallbackDate);
  const gag = cleanFiveNums(d.gagnants).slice().sort((a, b) => a - b).join('-');
  return `${dt}__${gag}`;
}

function sortDrawsChronologically(draws) {
  return [...(draws || [])].sort((a, b) => {
    if (a.date !== b.date) return String(a.date).localeCompare(String(b.date));
    return Number(a.slot || 0) - Number(b.slot || 0);
  });
}

// Statistiques exactes calculées sur TOUTE la base de données
function computeExactDbStats(chronDraws) {
  const totalDraws = chronDraws.length;
  const allFreq = new Map();
  const recent20Freq = new Map();
  const followersAfterLast = new Map();

  for (const d of chronDraws) {
    for (const n of (d.gagnants || []).slice(0, 5)) {
      if (n >= 1 && n <= 90) allFreq.set(n, (allFreq.get(n) || 0) + 1);
    }
  }

  for (const d of chronDraws.slice(-20)) {
    for (const n of (d.gagnants || []).slice(0, 5)) {
      if (n >= 1 && n <= 90) recent20Freq.set(n, (recent20Freq.get(n) || 0) + 1);
    }
  }

  const lastDraw = chronDraws[chronDraws.length - 1] || null;
  if (lastDraw) {
    const lastSet = new Set((lastDraw.gagnants || []).slice(0, 5));
    for (let i = 0; i < chronDraws.length - 1; i++) {
      const gA = (chronDraws[i].gagnants || []).slice(0, 5);
      if (gA.some(num => lastSet.has(num))) {
        const gNext = (chronDraws[i + 1].gagnants || []).slice(0, 5);
        for (const nxt of gNext) {
          if (nxt >= 1 && nxt <= 90) {
            followersAfterLast.set(nxt, (followersAfterLast.get(nxt) || 0) + 1);
          }
        }
      }
    }
  }

  const topMap = (m, limit = 15) =>
    Array.from(m.entries())
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, limit)
      .map(([num, count]) => ({ num, count }));

  return {
    totalDraws,
    lastDraw: lastDraw
      ? {
          date: lastDraw.date,
          slot: lastDraw.slot,
          label: lastDraw.label,
          gagnants: lastDraw.gagnants,
          machine: lastDraw.machine
        }
      : null,
    topFrequenciesAllDraws: topMap(allFreq, 15),
    topFrequenciesLast20Draws: topMap(recent20Freq, 15),
    topFollowersAfterLastDraw: topMap(followersAfterLast, 15),
    recentDraws: chronDraws.slice(-25).map(d => ({
      date: d.date,
      slot: d.slot,
      label: d.label,
      gagnants: d.gagnants,
      machine: d.machine
    }))
  };
}

function defaultState() {
  return {
    draws: [],
    schemas: [],
    dailyProno: {
      title: 'Pronostic Yann jeux 10h',
      date: todayISO(),
      slotLabel: 'Jeu 10h',
      twoSur: '10-40',
      perm: '10-40-20-50',
      note: ''
    }
  };
}

function ensureLocalDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify(defaultState(), null, 2), 'utf8');
  }
}

function readLocalDb() {
  ensureLocalDb();
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    const def = defaultState();
    return {
      draws: Array.isArray(raw.draws) ? raw.draws : [],
      schemas: Array.isArray(raw.schemas) ? raw.schemas : [],
      dailyProno: raw.dailyProno && typeof raw.dailyProno === 'object'
        ? { ...def.dailyProno, ...raw.dailyProno }
        : def.dailyProno
    };
  } catch (_) {
    const def = defaultState();
    fs.writeFileSync(DB_FILE, JSON.stringify(def, null, 2), 'utf8');
    return def;
  }
}

function writeLocalDb(data) {
  ensureLocalDb();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

async function initDatabase() {
  if (!MONGODB_URI) {
    dbMode = 'local-json';
    ensureLocalDb();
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
  } catch (err) {
    dbMode = 'local-json';
    lastDbError = err.message || String(err);
    console.error('Erreur MongoDB Atlas, bascule sur lotopro_db.json :', lastDbError);
    ensureLocalDb();
  }
}

async function getFullState() {
  if (dbMode === 'mongodb') {
    const [draws, schemas, pronoDoc] = await Promise.all([
      DrawModel.find({}).lean(),
      SchemaModel.find({}).lean(),
      SettingModel.findOne({ key: 'dailyProno' }).lean()
    ]);
    const def = defaultState();
    return {
      draws,
      schemas,
      dailyProno: pronoDoc && pronoDoc.value ? { ...def.dailyProno, ...pronoDoc.value } : def.dailyProno
    };
  }
  return readLocalDb();
}

function requireAdminPin(req, res, next) {
  const sentPin = String(req.headers['x-admin-pin'] || '').trim();
  if (sentPin && sentPin === ADMIN_PIN) {
    return next();
  }
  return res.status(401).json({ ok: false, error: 'PIN Admin invalide ou manquant.' });
}

// --- ROUTES API ---

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    dbMode,
    aiConfigured: Boolean(GEMINI_API_KEY),
    geminiModel: GEMINI_MODEL,
    lastDbError
  });
});

app.post('/api/auth', (req, res) => {
  const pin = String((req.body && req.body.pin) || '').trim();
  if (!pin || pin !== ADMIN_PIN) {
    return res.status(401).json({ ok: false, error: 'Code PIN incorrect.' });
  }
  return res.json({ ok: true });
});

app.get('/api/data', async (req, res) => {
  try {
    const data = await getFullState();
    res.json({
      ok: true,
      dbMode,
      aiConfigured: Boolean(GEMINI_API_KEY),
      draws: data.draws,
      schemas: data.schemas,
      dailyProno: data.dailyProno
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/prono', requireAdminPin, async (req, res) => {
  try {
    const incoming = (req.body && req.body.dailyProno) || {};
    const prono = {
      title: String(incoming.title || 'Pronostic Yann jeux 10h').trim(),
      date: normalizeDateStr(incoming.date),
      slotLabel: String(incoming.slotLabel || 'Jeu 10h').trim(),
      twoSur: String(incoming.twoSur || '').trim(),
      perm: String(incoming.perm || '').trim(),
      note: String(incoming.note || '').trim(),
      updatedAt: new Date().toISOString()
    };

    if (dbMode === 'mongodb') {
      await SettingModel.findOneAndUpdate(
        { key: 'dailyProno' },
        { $set: { value: prono, updatedAt: new Date() } },
        { upsert: true, new: true }
      );
    } else {
      const local = readLocalDb();
      local.dailyProno = prono;
      writeLocalDb(local);
    }

    res.json({ ok: true, dailyProno: prono });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/draws', requireAdminPin, async (req, res) => {
  try {
    const body = req.body || {};
    const rawList = Array.isArray(body.draws) ? body.draws : [body];
    const current = await getFullState();
    const existingKeys = new Set(current.draws.map(d => drawUniqueKey(d)));

    let batchDate = null;
    for (const raw of rawList) {
      if (raw && /^\d{4}-\d{2}-\d{2}$/.test(String(raw.date || '').trim())) {
        batchDate = String(raw.date).trim();
        break;
      }
    }

    const toAdd = [];
    let duplicatesSkipped = 0;

    for (const raw of rawList) {
      const gagnants = cleanFiveNums(raw.gagnants);
      if (gagnants.length !== 5) continue;

      const machine = cleanFiveNums(raw.machine);
      const date = normalizeDateStr(raw.date, batchDate || todayISO());
      const sameDayCount =
        current.draws.filter(d => d.date === date).length +
        toAdd.filter(d => d.date === date).length;

      const item = {
        id: raw.id || `draw_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        date,
        slot: Number(raw.slot) > 0 ? Number(raw.slot) : sameDayCount + 1,
        label: String(raw.label || `Tirage #${sameDayCount + 1}`).trim().slice(0, 80),
        gagnants,
        machine,
        createdAt: new Date().toISOString()
      };

      const key = drawUniqueKey(item, date);
      if (existingKeys.has(key)) {
        duplicatesSkipped++;
        continue;
      }

      existingKeys.add(key);
      toAdd.push(item);
    }

    if (toAdd.length > 0) {
      if (dbMode === 'mongodb') {
        await DrawModel.insertMany(toAdd, { ordered: false }).catch(() => {});
      } else {
        current.draws.push(...toAdd);
        writeLocalDb(current);
      }
    }

    const updated = await getFullState();
    res.json({
      ok: true,
      dbMode,
      addedCount: toAdd.length,
      duplicatesSkipped,
      draws: updated.draws
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/draws/:id', requireAdminPin, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'ID manquant.' });

    if (dbMode === 'mongodb') {
      await DrawModel.deleteOne({ id });
    } else {
      const local = readLocalDb();
      local.draws = local.draws.filter(d => d.id !== id);
      writeLocalDb(local);
    }

    const updated = await getFullState();
    res.json({ ok: true, draws: updated.draws });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/schemas', requireAdminPin, async (req, res) => {
  try {
    const raw = (req.body && req.body.schema) || req.body || {};
    const title = String(raw.title || '').trim();
    if (!title) {
      return res.status(400).json({ ok: false, error: 'Titre du schéma manquant.' });
    }

    const item = {
      id: raw.id || `sch_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      title: title.slice(0, 100),
      triggers: cleanNumList(raw.triggers, 8),
      targets: cleanNumList(raw.targets, 8),
      createdAt: new Date().toISOString()
    };

    if (dbMode === 'mongodb') {
      const exists = await SchemaModel.findOne({ title: item.title }).lean();
      if (!exists) {
        await SchemaModel.create(item);
      }
    } else {
      const local = readLocalDb();
      if (!local.schemas.some(s => s.title === item.title)) {
        local.schemas.unshift(item);
        writeLocalDb(local);
      }
    }

    const updated = await getFullState();
    res.json({ ok: true, schemas: updated.schemas });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Analyse Gemini en 1 clic (séparée du calcul local)
app.post('/api/ai-predict', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }

    const state = await getFullState();
    const chronDraws = sortDrawsChronologically(state.draws);
    if (chronDraws.length < 2) {
      return res.status(400).json({
        ok: false,
        error: 'Ajoutez au moins 2 tirages dans la base pour lancer une analyse Gemini.'
      });
    }

    const stats = computeExactDbStats(chronDraws);
    const schemas = (state.schemas || []).slice(0, 15).map(s => ({
      title: s.title,
      triggers: s.triggers,
      targets: s.targets
    }));

    const prompt = `Tu es un assistant d'analyse statistique Loto 5/90.
Statistiques exactes calculées sur TOUTE la base (${stats.totalDraws} tirages) :
${JSON.stringify(stats)}
Schémas connus enregistrés :
${JSON.stringify(schemas)}

Examine les fréquences globales et récentes, les numéros qui suivent souvent le dernier tirage, et les éventuels schémas déclenchés.
Réponds uniquement en JSON valide :
{
  "twoSur": [10, 40],
  "perm": [10, 40, 20, 50],
  "analyse": "Explication concise en français (3 à 4 phrases) basée uniquement sur les chiffres exacts fournis.",
  "note": "Résumé court des signaux observés"
}
Règles strictes :
- "twoSur" : exactement 2 entiers distincts entre 1 et 90.
- "perm" : exactement 4 entiers distincts entre 1 et 90 (incluant les 2 du twoSur).`;

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    });

    const json = await response.json();
    if (!response.ok) {
      const apiErr = (json.error && json.error.message) || `Erreur API Gemini (${response.status})`;
      return res.status(response.status).json({ ok: false, error: apiErr });
    }

    const rawText = (((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);

    res.json({
      ok: true,
      dbMode,
      analyzedCount: stats.totalDraws,
      lastDrawLabel: stats.lastDraw ? `${stats.lastDraw.date} — ${stats.lastDraw.label || ''}`.trim() : '',
      prediction: {
        twoSur: cleanNumList(parsed.twoSur, 2),
        perm: cleanNumList(parsed.perm, 4),
        analyse: String(parsed.analyse || 'Analyse terminée.').trim(),
        note: String(parsed.note || '').trim(),
        generatedAt: new Date().toISOString()
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// NOUVELLE ROUTE : Chat interactif Gemini (texte + image + vérification sur toute la base)
app.post('/api/ai-chat', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }

    const { messages, imageBase64, mimeType } = req.body || {};
    const safeMessages = Array.isArray(messages) ? messages.slice(-16) : [];
    if (!safeMessages.length && !imageBase64) {
      return res.status(400).json({ ok: false, error: 'Écris un message ou joins une image.' });
    }

    const state = await getFullState();
    const chronDraws = sortDrawsChronologically(state.draws);
    const stats = computeExactDbStats(chronDraws);
    const schemas = (state.schemas || []).slice(0, 20).map(s => ({
      title: s.title,
      triggers: s.triggers,
      targets: s.targets
    }));

    const systemText = `Tu es un assistant interactif d'analyse statistique Loto 5/90 connecté directement à la base de données de l'utilisateur (${stats.totalDraws} tirages en mode ${dbMode}).

Voici les statistiques exactes calculées sur TOUTE la base de données :
${JSON.stringify(stats)}

Voici les schémas déjà enregistrés en base :
${JSON.stringify(schemas)}

Consignes :
- L'utilisateur peut t'expliquer un schéma, un comportement observé ou te joindre une image/capture.
- Vérifie ses hypothèses en te basant UNIQUEMENT sur les chiffres exacts et tirages fournis (ne jamais inventer un tirage absent).
- Si les tirages récents ne suffisent pas à confirmer un motif précis, dis-le honnêtement et explique ce que les données montrent réellement.
- Rappelle brièvement, si pertinent, que les tirages 5/90 restent aléatoires et indépendants.
- Quand tu proposes un pronostic concret, renseigne "twoSur" (2 entiers distincts 1..90) et "perm" (4 entiers distincts 1..90). Sinon mets [].
- Si l'utilisateur explique un schéma clair qui mérite d'être sauvegardé en base, renseigne "saveSchema" avec {"title":"...","triggers":[...],"targets":[...]}. Sinon mets null.

Réponds uniquement en JSON valide :
{
  "reply": "Ta réponse complète et claire en français.",
  "twoSur": [],
  "perm": [],
  "saveSchema": null
}`;

    const contents = [];
    for (let i = 0; i < safeMessages.length; i++) {
      const m = safeMessages[i] || {};
      const role = m.role === 'model' ? 'model' : 'user';
      const text = String(m.text || '').trim();
      const parts = [];
      if (text) parts.push({ text });
      // Attache l'image uniquement au tout dernier message utilisateur
      if (i === safeMessages.length - 1 && role === 'user' && imageBase64) {
        parts.push({
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: imageBase64
          }
        });
      }
      if (parts.length > 0) contents.push({ role, parts });
    }

    if (contents.length === 0 && imageBase64) {
      contents.push({
        role: 'user',
        parts: [
          { text: 'Analyse cette image en te basant sur ma base de données.' },
          { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }
        ]
      });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents,
        generationConfig: { responseMimeType: 'application/json' }
      })
    });

    const json = await response.json();
    if (!response.ok) {
      const apiErr = (json.error && json.error.message) || `Erreur API Gemini (${response.status})`;
      return res.status(response.status).json({ ok: false, error: apiErr });
    }

    const rawText = (((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || '{}';
    let parsed = {};
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      parsed = { reply: rawText };
    }

    const cleanSchema =
      parsed.saveSchema && typeof parsed.saveSchema === 'object' && parsed.saveSchema.title
        ? {
            title: String(parsed.saveSchema.title).trim().slice(0, 100),
            triggers: cleanNumList(parsed.saveSchema.triggers, 8),
            targets: cleanNumList(parsed.saveSchema.targets, 8)
          }
        : null;

    res.json({
      ok: true,
      dbMode,
      analyzedCount: stats.totalDraws,
      response: {
        reply: String(parsed.reply || 'Analyse terminée.').trim(),
        twoSur: cleanNumList(parsed.twoSur, 2),
        perm: cleanNumList(parsed.perm, 4),
        saveSchema: cleanSchema
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/parse-image', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }
    const { imageBase64, mimeType, fallbackDate } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ ok: false, error: 'Image manquante.' });
    }

    const safeFallback = normalizeDateStr(fallbackDate);
    const prompt = `Extrais tous les tirages de loterie 5/90 visibles sur cette capture.
Règles strictes :
- "date" au format YYYY-MM-DD : lis la date affichée sur la capture (ex: 16/12/2026 -> 2026-12-16). Si aucune date n'apparaît sur l'image, utilise "${safeFallback}".
- "label" : nom/heure du tirage (ex: Reveil, Soleil, Cash, Digital 23h).
- "gagnants" : tableau de 5 entiers entre 1 et 90.
- "machine" : tableau de 0 à 5 entiers entre 1 et 90.

Réponds uniquement en JSON valide :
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
    if (!response.ok) {
      const apiErr = (json.error && json.error.message) || `Erreur API Gemini (${response.status})`;
      return res.status(response.status).json({ ok: false, error: apiErr });
    }

    const rawText = (((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);

    const draws = Array.isArray(parsed.draws)
      ? parsed.draws
          .map((d, idx) => ({
            date: normalizeDateStr(d.date || safeFallback, safeFallback),
            slot: idx + 1,
            label: String(d.label || `Tirage #${idx + 1}`).trim(),
            gagnants: cleanFiveNums(d.gagnants),
            machine: cleanFiveNums(d.machine)
          }))
          .filter(d => d.gagnants.length === 5)
      : [];

    res.json({ ok: true, draws });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ai-schema', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }
    const { imageBase64, mimeType, recentDraws, schemas } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ ok: false, error: 'Image manquante.' });
    }

    const prompt = `Analyse cette capture de schéma Loto 5/90 par rapport aux tirages récents : ${JSON.stringify((recentDraws || []).slice(-6))} et schémas connus : ${JSON.stringify((schemas || []).slice(0, 6))}.
Réponds uniquement en JSON valide :
{"summary":"résumé court en français","targets":[10,20,30,40]}
où "targets" contient 2 à 5 entiers entre 1 et 90.`;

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
    if (!response.ok) {
      const apiErr = (json.error && json.error.message) || `Erreur API Gemini (${response.status})`;
      return res.status(response.status).json({ ok: false, error: apiErr });
    }

    const rawText = (((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);

    res.json({
      ok: true,
      analysis: {
        summary: String(parsed.summary || 'Analyse IA terminée.'),
        targets: cleanNumList(parsed.targets, 5)
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Serveur LotoPro 5/90 démarré sur le port ${PORT} (${dbMode})`);
  });
});
