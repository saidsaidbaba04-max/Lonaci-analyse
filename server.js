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

function cleanPlainText(str) {
  return String(str || '')
    .replace(/\*\*/g, '')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^-{3,}$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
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
    },
    lastAgentReport: null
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
        : def.dailyProno,
      lastAgentReport: raw.lastAgentReport || null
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

async function saveSetting(key, value) {
  if (dbMode === 'mongodb') {
    await SettingModel.findOneAndUpdate(
      { key },
      { $set: { value, updatedAt: new Date() } },
      { upsert: true, new: true }
    );
  } else {
    const local = readLocalDb();
    local[key] = value;
    writeLocalDb(local);
  }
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
    const [draws, schemas, pronoDoc, reportDoc] = await Promise.all([
      DrawModel.find({}).lean(),
      SchemaModel.find({}).lean(),
      SettingModel.findOne({ key: 'dailyProno' }).lean(),
      SettingModel.findOne({ key: 'lastAgentReport' }).lean()
    ]);
    const def = defaultState();
    return {
      draws,
      schemas,
      dailyProno: pronoDoc && pronoDoc.value ? { ...def.dailyProno, ...pronoDoc.value } : def.dailyProno,
      lastAgentReport: reportDoc && reportDoc.value ? reportDoc.value : null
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

// --- APPEL GEMINI ROBUSTE (TIMEOUT + 1 RETRY EN CAS DE SURCHARGE) ---
async function callGeminiWithRetry(payload) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(22000)
      });

      const json = await response.json().catch(() => ({}));
      if (response.ok) return json;

      const msg = (json.error && json.error.message) || `Erreur API Gemini (${response.status})`;
      if ((response.status === 429 || response.status === 503) && attempt === 0) {
        await new Promise(r => setTimeout(r, 1200));
        lastErr = new Error(msg);
        continue;
      }
      throw new Error(msg);
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('Échec de connexion à Gemini.');
}

// --- OUTILS DE L'AGENT IA (FUNCTION CALLING SUR TA BASE) ---

const AGENT_TOOLS = [
  {
    name: 'get_recent_draws',
    description: 'Retourne les N tirages les plus récents de la base de données (triés chronologiquement).',
    parameters: {
      type: 'OBJECT',
      properties: {
        limit: { type: 'INTEGER', description: 'Nombre de tirages récents à retourner (max 30).' }
      }
    }
  },
  {
    name: 'search_draws',
    description: 'Recherche des tirages exacts dans toute la base par numéro présent dans Gagnants, par nom de jeu ou par date.',
    parameters: {
      type: 'OBJECT',
      properties: {
        number: { type: 'INTEGER', description: 'Numéro à chercher dans Gagnants (1 à 90).' },
        label: { type: 'STRING', description: 'Nom partiel du jeu (ex: Cash, Digital, Reveil).' },
        date: { type: 'STRING', description: 'Date au format YYYY-MM-DD.' },
        limit: { type: 'INTEGER', description: 'Maximum de résultats (défaut 15).' }
      }
    }
  },
  {
    name: 'analyze_followers',
    description: 'Calcule exactement quels numéros sortent le plus souvent après un numéro donné sur TOUTE la base.',
    parameters: {
      type: 'OBJECT',
      properties: {
        number: { type: 'INTEGER', description: 'Numéro déclencheur (1 à 90).' },
        step: { type: 'INTEGER', description: 'Décalage : 1 pour le tirage juste après, 2 pour 2 tirages après (défaut 1).' }
      },
      required: ['number']
    }
  },
  {
    name: 'verify_schema',
    description: 'Teste un schéma sur TOUTE la base : occurrences des déclencheurs et sorties des cibles N tirages plus tard.',
    parameters: {
      type: 'OBJECT',
      properties: {
        triggers: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Numéros déclencheurs (1 à 90).' },
        targets: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Numéros cibles attendus (1 à 90).' },
        step: { type: 'INTEGER', description: 'Nombre de tirages après le déclencheur (défaut 1).' },
        matchAllTriggers: { type: 'BOOLEAN', description: 'true si TOUS les déclencheurs doivent être présents ensemble.' }
      },
      required: ['triggers', 'targets']
    }
  },
  {
    name: 'list_schemas',
    description: 'Liste tous les schémas enregistrés en base de données.',
    parameters: { type: 'OBJECT', properties: {} }
  },
  {
    name: 'save_schema',
    description: 'Enregistre un nouveau schéma validé dans la base MongoDB/JSON.',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: { type: 'STRING', description: 'Titre court et clair du schéma.' },
        triggers: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Numéros déclencheurs (1 à 90).' },
        targets: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Numéros cibles (1 à 90).' }
      },
      required: ['title', 'triggers', 'targets']
    }
  }
];

async function executeAgentTool(name, args = {}, cachedState) {
  const chron = sortDrawsChronologically(cachedState.draws);

  if (name === 'get_recent_draws') {
    const limit = Math.max(1, Math.min(30, Number(args.limit) || 10));
    return {
      totalDraws: chron.length,
      draws: chron.slice(-limit).map(d => ({
        date: d.date,
        slot: d.slot,
        label: d.label,
        gagnants: d.gagnants,
        machine: d.machine
      }))
    };
  }

  if (name === 'search_draws') {
    const targetNum = Number(args.number);
    const labelQ = String(args.label || '').trim().toLowerCase();
    const dateQ = String(args.date || '').trim();
    const limit = Math.max(1, Math.min(25, Number(args.limit) || 15));

    const matched = chron.filter(d => {
      if (Number.isInteger(targetNum) && targetNum >= 1 && targetNum <= 90) {
        if (!(d.gagnants || []).includes(targetNum)) return false;
      }
      if (labelQ && !String(d.label || '').toLowerCase().includes(labelQ)) return false;
      if (dateQ && d.date !== dateQ) return false;
      return true;
    });

    return {
      totalFound: matched.length,
      draws: matched.slice(-limit).map(d => ({
        date: d.date,
        slot: d.slot,
        label: d.label,
        gagnants: d.gagnants,
        machine: d.machine
      }))
    };
  }

  if (name === 'analyze_followers') {
    const num = Number(args.number);
    const step = Math.max(1, Math.min(5, Number(args.step) || 1));
    const counts = new Map();
    let occurrences = 0;

    for (let i = 0; i < chron.length - step; i++) {
      if ((chron[i].gagnants || []).includes(num)) {
        occurrences++;
        for (const nxt of (chron[i + step].gagnants || []).slice(0, 5)) {
          counts.set(nxt, (counts.get(nxt) || 0) + 1);
        }
      }
    }

    const topFollowers = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, 10)
      .map(([n, count]) => ({ num: n, count }));

    return { number: num, step, occurrences, topFollowers };
  }

  if (name === 'verify_schema') {
    const triggers = cleanNumList(args.triggers, 8);
    const targets = cleanNumList(args.targets, 8);
    const step = Math.max(1, Math.min(5, Number(args.step) || 1));
    const matchAll = Boolean(args.matchAllTriggers);

    let matchedDraws = 0;
    let hitCount = 0;
    const examples = [];

    for (let i = 0; i < chron.length - step; i++) {
      const gA = (chron[i].gagnants || []).slice(0, 5);
      const triggered = matchAll
        ? triggers.length > 0 && triggers.every(t => gA.includes(t))
        : triggers.some(t => gA.includes(t));

      if (triggered) {
        matchedDraws++;
        const gNext = (chron[i + step].gagnants || []).slice(0, 5);
        const hits = targets.filter(t => gNext.includes(t));
        if (hits.length > 0) hitCount++;
        if (examples.length < 5) {
          examples.push({
            triggerDraw: `${chron[i].date} ${chron[i].label} [${gA.join('-')}]`,
            nextDraw: `${chron[i + step].date} ${chron[i + step].label} [${gNext.join('-')}]`,
            hits
          });
        }
      }
    }

    return {
      totalDrawsInDb: chron.length,
      triggers,
      targets,
      step,
      matchAllTriggers: matchAll,
      matchedDraws,
      hitCount,
      hitRatePercent: matchedDraws > 0 ? Math.round((hitCount / matchedDraws) * 100) : 0,
      examples
    };
  }

  if (name === 'list_schemas') {
    return { schemas: (cachedState.schemas || []).slice(0, 30) };
  }

  if (name === 'save_schema') {
    const title = String(args.title || '').trim().slice(0, 100);
    if (!title) return { saved: false, error: 'Titre manquant.' };
    const item = {
      id: `sch_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      title,
      triggers: cleanNumList(args.triggers, 8),
      targets: cleanNumList(args.targets, 8),
      createdAt: new Date().toISOString()
    };

    if (dbMode === 'mongodb') {
      const exists = await SchemaModel.findOne({ title: item.title }).lean();
      if (!exists) {
        await SchemaModel.create(item);
        cachedState.schemas.unshift(item);
      } else {
        return { saved: false, alreadyExists: true, schema: exists };
      }
    } else {
      const local = readLocalDb();
      if (local.schemas.some(s => s.title === item.title)) {
        return { saved: false, alreadyExists: true, title: item.title };
      }
      local.schemas.unshift(item);
      writeLocalDb(local);
      cachedState.schemas.unshift(item);
    }

    return { saved: true, schema: item };
  }

  return { error: `Outil inconnu : ${name}` };
}

async function runGeminiAgentLoop({ contents, systemText, maxSteps = 3, preloadedState = null }) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY non configurée.');
  }

  // 1 seule lecture MongoDB par requête agent (beaucoup plus rapide)
  const cachedState = preloadedState || (await getFullState());
  const workingContents = [...contents];
  const toolsUsed = [];
  const savedSchemas = [];

  for (let step = 0; step < maxSteps; step++) {
    const json = await callGeminiWithRetry({
      systemInstruction: { parts: [{ text: systemText }] },
      contents: workingContents,
      tools: [{ functionDeclarations: AGENT_TOOLS }]
    });

    const candidateContent = ((json.candidates || [])[0] || {}).content;
    if (!candidateContent || !Array.isArray(candidateContent.parts)) {
      return { reply: 'Aucune réponse reçue de l’agent.', toolsUsed, savedSchemas };
    }

    const functionCalls = candidateContent.parts.filter(p => p.functionCall);
    if (functionCalls.length === 0) {
      const finalText = candidateContent.parts
        .filter(p => typeof p.text === 'string')
        .map(p => p.text)
        .join('\n')
        .trim();
      return { reply: cleanPlainText(finalText || 'Analyse terminée.'), toolsUsed, savedSchemas };
    }

    workingContents.push(candidateContent);

    const responseParts = [];
    for (const part of functionCalls) {
      const fc = part.functionCall;
      const toolName = fc.name;
      const toolArgs = fc.args || {};
      toolsUsed.push(toolName);

      const toolResult = await executeAgentTool(toolName, toolArgs, cachedState);
      if (toolName === 'save_schema' && toolResult && toolResult.saved && toolResult.schema) {
        savedSchemas.push(toolResult.schema);
      }

      responseParts.push({
        functionResponse: {
          name: toolName,
          response: { result: toolResult }
        }
      });
    }

    workingContents.push({ role: 'user', parts: responseParts });
  }

  return {
    reply: 'Analyse terminée après plusieurs vérifications sur la base. Reformule ou précise ta demande pour aller plus loin.',
    toolsUsed,
    savedSchemas
  };
}

// Exécution automatique de l'agent dès qu'un nouveau tirage est ajouté
async function runAutoAgentAfterNewDraws(newDraws) {
  if (!GEMINI_API_KEY || !Array.isArray(newDraws) || !newDraws.length) return;
  try {
    const latest = newDraws[newDraws.length - 1];
    const systemText = `Tu es un agent autonome d'analyse Loto 5/90 connecté à la base de données (${dbMode}).
Un nouveau tirage vient d'être ajouté : ${latest.date} — ${latest.label} | Gagnants: [${(latest.gagnants || []).join(', ')}].

Utilise tes outils pour vérifier :
1. list_schemas() et analyze_followers() sur au moins 2 numéros de ce nouveau tirage (${(latest.gagnants || []).join(', ')}).
2. verify_schema() sur tes meilleurs candidats pour donner des chiffres réels.

Règles strictes :
- Base-toi UNIQUEMENT sur ce que tes outils retournent (cite les vrais compteurs et taux %).
- Priorise des nouveaux numéros (absents du dernier tirage) pour le Two sûr et la Perm. Si un numéro du dernier tirage ressort vraiment fort dans tes outils (vrai compteur de répétition ou schéma déclenché), tu peux le signaler à part sur une ligne "Répétition possible : XX (raison chiffrée)" — ne le mets dans la Perm que si les chiffres le justifient vraiment, jamais par habitude.
- Réponds en texte simple sans Markdown (pas de #, pas de **, pas de ---).
- Structure courte :
  Dernier tirage analysé : ...
  Signaux vérifiés : ...
  Two sûr : XX - YY
  Perm : AA - BB - CC - DD
  Rappel : tirages aléatoires et indépendants.
- N'appelle PAS save_schema pendant le rapport automatique.`;

    const result = await runGeminiAgentLoop({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Nouveau tirage ajouté : ${latest.date} ${latest.label} [${(latest.gagnants || []).join('-')}]. Fais ta vérification automatique.`
            }
          ]
        }
      ],
      systemText,
      maxSteps: 3
    });

    await saveSetting('lastAgentReport', {
      triggeredBy: `${latest.date} — ${latest.label} (${(latest.gagnants || []).join('-')})`,
      reply: result.reply,
      toolsUsed: Array.from(new Set(result.toolsUsed)),
      dbMode,
      createdAt: new Date().toISOString()
    });
  } catch (err) {
    console.error('Erreur Agent IA automatique :', err.message);
    await saveSetting('lastAgentReport', {
      triggeredBy: 'Dernier ajout',
      error: err.message,
      createdAt: new Date().toISOString()
    }).catch(() => {});
  }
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
      dailyProno: data.dailyProno,
      lastAgentReport: data.lastAgentReport
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/agent-report', requireAdminPin, async (req, res) => {
  try {
    const data = await getFullState();
    res.json({ ok: true, lastAgentReport: data.lastAgentReport || null });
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

    await saveSetting('dailyProno', prono);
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

      if (GEMINI_API_KEY) {
        runAutoAgentAfterNewDraws(toAdd).catch(() => {});
      }
    }

    const updated = await getFullState();
    res.json({
      ok: true,
      dbMode,
      addedCount: toAdd.length,
      duplicatesSkipped,
      agentTriggered: toAdd.length > 0 && Boolean(GEMINI_API_KEY),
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

// Chat / Agent IA interactif (rapide, 1 lecture DB, timeout géré)
app.post('/api/ai-chat', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }

    const { messages, imageBase64, mimeType } = req.body || {};
    const safeMessages = Array.isArray(messages) ? messages.slice(-10) : [];
    if (!safeMessages.length && !imageBase64) {
      return res.status(400).json({ ok: false, error: 'Écris un message ou joins une image.' });
    }

    const preloadedState = await getFullState();
    const chron = sortDrawsChronologically(preloadedState.draws);
    const lastDraw = chron[chron.length - 1] || null;

    const systemText = `Tu es un vrai agent IA d'analyse Loto 5/90 connecté uniquement à la base de données de l'application (${chron.length} tirages en mode ${dbMode}).
Dernier tirage enregistré : ${lastDraw ? `${lastDraw.date} — ${lastDraw.label} [${(lastDraw.gagnants || []).join(', ')}]` : 'aucun'}.

Consignes :
- Utilise tes outils (analyze_followers, verify_schema, search_draws, list_schemas) pour vérifier tes affirmations sur toute la base avant de répondre.
- Prends bien en compte les numéros du dernier tirage comme déclencheurs d'analyse.
- Priorise des nouveaux numéros (absents du dernier tirage) pour le Two sûr et la Perm. Si un numéro du dernier tirage ressort vraiment fort dans tes outils (vrai compteur de répétition ou schéma déclenché), tu peux le signaler à part sur une ligne "Répétition possible : XX (raison chiffrée)" — ne le mets dans la Perm que si les chiffres le justifient vraiment, jamais par habitude.
- Si l'utilisateur demande d'enregistrer un schéma, utilise save_schema.
- Réponds en texte simple sans Markdown (pas de #, pas de **, pas de ---).
- Cite les vrais chiffres retournés par tes outils et rappelle brièvement que les tirages restent aléatoires et indépendants.`;

    const contents = [];
    for (let i = 0; i < safeMessages.length; i++) {
      const m = safeMessages[i] || {};
      const role = m.role === 'model' ? 'model' : 'user';
      const text = String(m.text || '').trim();
      const parts = [];
      if (text) parts.push({ text });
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
          { text: 'Analyse cette image et vérifie les schémas dans ma base.' },
          { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }
        ]
      });
    }

    const result = await runGeminiAgentLoop({
      contents,
      systemText,
      maxSteps: 3,
      preloadedState
    });

    res.json({
      ok: true,
      dbMode,
      response: {
        reply: result.reply,
        toolsUsed: Array.from(new Set(result.toolsUsed)),
        savedSchemas: result.savedSchemas
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Analyse manuelle 1 clic (séparée du calcul local)
app.post('/api/ai-predict', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }

    const preloadedState = await getFullState();
    const chron = sortDrawsChronologically(preloadedState.draws);
    const lastDraw = chron[chron.length - 1] || null;
    if (!lastDraw) {
      return res.status(400).json({ ok: false, error: 'Aucun tirage enregistré dans la base.' });
    }

    const systemText = `Tu es un agent d'analyse Loto 5/90 connecté à la base de données (${chron.length} tirages, mode ${dbMode}).
Dernier tirage enregistré : ${lastDraw.date} — ${lastDraw.label} | Gagnants: [${(lastDraw.gagnants || []).join(', ')}].

Utilise tes outils (list_schemas, analyze_followers sur au moins 2 numéros du dernier tirage, et verify_schema sur tes candidats) pour vérifier les vrais chiffres.

Règles strictes :
- Prends bien en compte les 5 numéros du dernier tirage comme déclencheurs d'analyse.
- Priorise des nouveaux numéros (absents du dernier tirage) pour le Two sûr et la Perm. Si un numéro du dernier tirage ressort vraiment fort dans tes outils (vrai compteur de répétition ou schéma déclenché), tu peux le signaler à part sur une ligne "Répétition possible : XX (raison chiffrée)" — ne le mets dans la Perm que si les chiffres le justifient vraiment, jamais par habitude.
- Cite les vrais chiffres retournés par tes outils (occurrences, taux %, dates d'exemples).
- Réponds en texte simple sans Markdown (pas de #, pas de **, pas de ---).
- Structure courte :
  Dernier tirage analysé : ...
  Ce que la base montre : ...
  Two sûr : XX - YY
  Perm : AA - BB - CC - DD
  Rappel : tirages aléatoires et indépendants.`;

    const result = await runGeminiAgentLoop({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Analyse la base à partir du dernier tirage (${lastDraw.date} ${lastDraw.label} [${(lastDraw.gagnants || []).join('-')}]) et propose un Two sûr et une Perm.`
            }
          ]
        }
      ],
      systemText,
      maxSteps: 3,
      preloadedState
    });

    res.json({
      ok: true,
      dbMode,
      reply: result.reply,
      toolsUsed: Array.from(new Set(result.toolsUsed))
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

    const json = await callGeminiWithRetry({
      contents: [
        {
          parts: [
            { text: prompt },
            { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }
          ]
        }
      ],
      generationConfig: { responseMimeType: 'application/json' }
    });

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

    const json = await callGeminiWithRetry({
      contents: [
        {
          parts: [
            { text: prompt },
            { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }
          ]
        }
      ],
      generationConfig: { responseMimeType: 'application/json' }
    });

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
