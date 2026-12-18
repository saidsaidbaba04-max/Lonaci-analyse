// server.js
const express = require('express');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();

const DATA_DIR = path.join(__dirname, 'data');
const LOCAL_DB_FILE = path.join(DATA_DIR, 'lotopro_db.json');

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---- Modèles MongoDB ----
const drawSchema = new mongoose.Schema({
  date: { type: String, required: true },
  game: { type: String, default: 'Cash' },
  numbers: { type: [Number], required: true },
  createdAt: { type: Date, default: Date.now }
});

const savedPatternSchema = new mongoose.Schema({
  title: { type: String, required: true },
  triggers: { type: [Number], default: [] },
  targets: { type: [Number], default: [] },
  notes: { type: String, default: '' },
  hitRate: { type: Number, default: 0 },
  hits: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now }
});

const settingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed, default: null },
  updatedAt: { type: Date, default: Date.now }
});

const DrawModel = mongoose.model('Draw', drawSchema);
const SchemaModel = mongoose.model('SavedSchema', savedPatternSchema);
const SettingModel = mongoose.model('Setting', settingSchema);

let dbMode = 'local-json';

function ensureLocalDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(LOCAL_DB_FILE)) {
    fs.writeFileSync(
      LOCAL_DB_FILE,
      JSON.stringify({ draws: [], schemas: [], settings: {} }, null, 2),
      'utf8'
    );
  }
}

function readLocalDb() {
  ensureLocalDb();
  try {
    return JSON.parse(fs.readFileSync(LOCAL_DB_FILE, 'utf8'));
  } catch {
    return { draws: [], schemas: [], settings: {} };
  }
}

function writeLocalDb(data) {
  ensureLocalDb();
  fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

async function connectDatabase() {
  if (!MONGODB_URI) {
    ensureLocalDb();
    dbMode = 'local-json';
    console.log('MONGODB_URI absent : utilisation du fichier local.');
    return;
  }
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    dbMode = 'mongodb';
    console.log('Connecté à MongoDB Atlas.');
  } catch (err) {
    dbMode = 'local-json';
    ensureLocalDb();
    console.error('Échec MongoDB, repli sur fichier local :', err.message);
  }
}

// ---- Accès unifié (1 lecture par requête) ----
async function loadState() {
  if (dbMode === 'mongodb') {
    const [draws, schemas, settings] = await Promise.all([
      DrawModel.find().sort({ date: -1, createdAt: -1 }).lean(),
      SchemaModel.find().sort({ createdAt: -1 }).lean(),
      SettingModel.find().lean()
    ]);
    const settingsMap = {};
    for (const s of settings) settingsMap[s.key] = s.value;
    return { draws, schemas, settings: settingsMap };
  }
  const local = readLocalDb();
  local.draws.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
  return local;
}

async function saveSetting(key, value) {
  if (dbMode === 'mongodb') {
    await SettingModel.findOneAndUpdate(
      { key },
      { key, value, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    return;
  }
  const local = readLocalDb();
  local.settings = local.settings || {};
  local.settings[key] = value;
  writeLocalDb(local);
}

// ---- Utilitaires Loto 5/90 ----
function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseNums(arr) {
  if (!Array.isArray(arr)) return [];
  const clean = [];
  for (const x of arr) {
    const n = parseInt(x, 10);
    if (Number.isInteger(n) && n >= 1 && n <= 90 && !clean.includes(n)) {
      clean.push(n);
    }
  }
  return clean;
}

function computeFollowers(drawsAsc, triggerNum, stepsAhead = 1, topK = 8) {
  const counts = {};
  let occurrences = 0;
  for (let i = 0; i < drawsAsc.length - stepsAhead; i++) {
    const current = drawsAsc[i].numbers || [];
    if (current.includes(triggerNum)) {
      occurrences++;
      const nextNums = drawsAsc[i + stepsAhead].numbers || [];
      for (const n of nextNums) {
        counts[n] = (counts[n] || 0) + 1;
      }
    }
  }
  const top = Object.entries(counts)
    .map(([num, count]) => ({
      number: Number(num),
      count,
      rate: occurrences > 0 ? Math.round((count / occurrences) * 100) : 0
    }))
    .sort((a, b) => b.count - a.count || a.number - b.number)
    .slice(0, topK);

  return { trigger: triggerNum, stepsAhead, occurrences, topFollowers: top };
}

function verifySchemaInDb(drawsAsc, triggers, targets, stepsAhead = 1) {
  const cleanTriggers = parseNums(triggers);
  const cleanTargets = parseNums(targets);
  let total = 0;
  let hits = 0;
  const matchedDates = [];

  for (let i = 0; i < drawsAsc.length - stepsAhead; i++) {
    const cur = drawsAsc[i].numbers || [];
    const hasTrigger = cleanTriggers.length === 0
      ? false
      : cleanTriggers.some((t) => cur.includes(t));
    if (!hasTrigger) continue;

    total++;
    const nxt = drawsAsc[i + stepsAhead].numbers || [];
    const hitNums = cleanTargets.filter((t) => nxt.includes(t));
    if (hitNums.length > 0) {
      hits++;
      if (matchedDates.length < 10) {
        matchedDates.push({
          fromDate: drawsAsc[i].date,
          toDate: drawsAsc[i + stepsAhead].date,
          hitNums
        });
      }
    }
  }

  return {
    triggers: cleanTriggers,
    targets: cleanTargets,
    stepsAhead,
    total,
    hits,
    hitRate: total > 0 ? Math.round((hits / total) * 100) : 0,
    matchedDates
  };
}

// ---- Outils de l'Agent IA (Function Calling) ----
const AGENT_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'get_recent_draws',
        description: 'Récupère les tirages les plus récents de la base de données.',
        parameters: {
          type: 'OBJECT',
          properties: {
            limit: { type: 'INTEGER', description: 'Nombre de tirages (1 à 30).' }
          }
        }
      },
      {
        name: 'search_draws',
        description: 'Recherche les tirages contenant un ou plusieurs numéros ou un jeu précis.',
        parameters: {
          type: 'OBJECT',
          properties: {
            numbers: {
              type: 'ARRAY',
              items: { type: 'INTEGER' },
              description: 'Numéros à rechercher (1 à 90).'
            },
            game: { type: 'STRING', description: 'Nom du jeu optionnel.' },
            limit: { type: 'INTEGER', description: 'Nombre maximal de résultats (max 30).' }
          }
        }
      },
      {
        name: 'analyze_followers',
        description: 'Analyse quels numéros sortent le plus souvent après un numéro déclencheur dans toute la base.',
        parameters: {
          type: 'OBJECT',
          properties: {
            trigger_number: { type: 'INTEGER', description: 'Numéro déclencheur (1 à 90).' },
            steps_ahead: { type: 'INTEGER', description: 'Décalage en tirages (défaut 1).' },
            top_k: { type: 'INTEGER', description: 'Nombre de suiveurs à retourner (défaut 8).' }
          },
          required: ['trigger_number']
        }
      },
      {
        name: 'verify_schema',
        description: 'Vérifie le taux de réussite historique d un ensemble de déclencheurs vers des cibles.',
        parameters: {
          type: 'OBJECT',
          properties: {
            triggers: {
              type: 'ARRAY',
              items: { type: 'INTEGER' },
              description: 'Numéros déclencheurs.'
            },
            targets: {
              type: 'ARRAY',
              items: { type: 'INTEGER' },
              description: 'Numéros cibles testés.'
            },
            steps_ahead: { type: 'INTEGER', description: 'Décalage (défaut 1).' }
          },
          required: ['triggers', 'targets']
        }
      },
      {
        name: 'list_schemas',
        description: 'Liste tous les schémas déjà enregistrés dans la base.'
      },
      {
        name: 'save_schema',
        description: 'Enregistre un nouveau schéma vérifié dans la base.',
        parameters: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            triggers: { type: 'ARRAY', items: { type: 'INTEGER' } },
            targets: { type: 'ARRAY', items: { type: 'INTEGER' } },
            notes: { type: 'STRING' }
          },
          required: ['title', 'triggers', 'targets']
        }
      }
    ]
  }
];

async function executeAgentTool(name, args, cachedState) {
  const drawsDesc = cachedState.draws || [];
  const drawsAsc = [...drawsDesc].reverse();

  if (name === 'get_recent_draws') {
    const limit = Math.min(Math.max(parseInt(args.limit, 10) || 10, 1), 30);
    return {
      totalDrawsInDb: drawsDesc.length,
      draws: drawsDesc.slice(0, limit).map((d) => ({
        date: d.date,
        game: d.game,
        numbers: d.numbers
      }))
    };
  }

  if (name === 'search_draws') {
    const nums = parseNums(args.numbers);
    const game = (args.game || '').trim().toLowerCase();
    const limit = Math.min(Math.max(parseInt(args.limit, 10) || 15, 1), 30);
    const matches = drawsDesc.filter((d) => {
      if (game && !(d.game || '').toLowerCase().includes(game)) return false;
      if (nums.length > 0 && !nums.every((n) => (d.numbers || []).includes(n))) return false;
      return true;
    });
    return {
      totalMatches: matches.length,
      draws: matches.slice(0, limit).map((d) => ({
        date: d.date,
        game: d.game,
        numbers: d.numbers
      }))
    };
  }

  if (name === 'analyze_followers') {
    const triggerNum = parseInt(args.trigger_number, 10);
    const steps = Math.min(Math.max(parseInt(args.steps_ahead, 10) || 1, 1), 5);
    const topK = Math.min(Math.max(parseInt(args.top_k, 10) || 8, 1), 15);
    return computeFollowers(drawsAsc, triggerNum, steps, topK);
  }

  if (name === 'verify_schema') {
    const steps = Math.min(Math.max(parseInt(args.steps_ahead, 10) || 1, 1), 5);
    return verifySchemaInDb(drawsAsc, args.triggers, args.targets, steps);
  }

  if (name === 'list_schemas') {
    return {
      schemas: (cachedState.schemas || []).map((s) => ({
        title: s.title,
        triggers: s.triggers,
        targets: s.targets,
        hitRate: s.hitRate,
        hits: s.hits,
        total: s.total,
        notes: s.notes
      }))
    };
  }

  if (name === 'save_schema') {
    const triggers = parseNums(args.triggers);
    const targets = parseNums(args.targets);
    const verified = verifySchemaInDb(drawsAsc, triggers, targets, 1);
    const docData = {
      title: String(args.title || 'Schéma vérifié').slice(0, 120),
      triggers,
      targets,
      notes: String(args.notes || '').slice(0, 500),
      hitRate: verified.hitRate,
      hits: verified.hits,
      total: verified.total,
      createdAt: new Date()
    };

    if (dbMode === 'mongodb') {
      const created = await SchemaModel.create(docData);
      cachedState.schemas.unshift(created.toObject());
    } else {
      const local = readLocalDb();
      docData._id = 'loc_' + Date.now();
      local.schemas.unshift(docData);
      writeLocalDb(local);
      cachedState.schemas.unshift(docData);
    }
    return { saved: true, schema: docData };
  }

  return { error: `Outil inconnu : ${name}` };
}

async function callGeminiApi(payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(22000)
    });

    if ((res.status === 429 || res.status === 503) && attempt === 0) {
      await new Promise((r) => setTimeout(r, 1200));
      continue;
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return data;
  }
}

async function runGeminiAgentLoop({ systemText, contents, cachedState, maxSteps = 3 }) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY manquante dans Render.');
  }

  const toolsUsed = [];
  let convo = [...contents];

  for (let step = 0; step < maxSteps; step++) {
    const data = await callGeminiApi({
      systemInstruction: { parts: [{ text: systemText }] },
      contents: convo,
      tools: AGENT_TOOLS,
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 500
      }
    });

    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const fnCalls = parts.filter((p) => p.functionCall);

    if (fnCalls.length === 0) {
      const text = parts
        .filter((p) => typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
      return {
        text: text || 'Aucune réponse générée.',
        toolsUsed: [...new Set(toolsUsed)]
      };
    }

    convo.push({ role: 'model', parts });
    const responseParts = [];

    for (const part of fnCalls) {
      const { name, args } = part.functionCall;
      toolsUsed.push(name);
      const result = await executeAgentTool(name, args || {}, cachedState);
      responseParts.push({
        functionResponse: {
          name,
          response: result
        }
      });
    }

    convo.push({ role: 'user', parts: responseParts });
  }

  const finalData = await callGeminiApi({
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [
      ...convo,
      {
        role: 'user',
        parts: [{ text: 'Donne maintenant uniquement la réponse finale compacte à partir des outils déjà appelés.' }]
      }
    ],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 300
    }
  });

  const finalText = (finalData?.candidates?.[0]?.content?.parts || [])
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();

  return {
    text: finalText || 'Analyse terminée sans résultat exploitable.',
    toolsUsed: [...new Set(toolsUsed)]
  };
}

function cleanCompactReportText(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*/g, '')
    .replace(/---+/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

async function runAutoAgentAfterNewDraws() {
  const cachedState = await loadState();
  const draws = cachedState.draws || [];
  if (draws.length < 2) {
    return null;
  }

  const latest = draws[0];
  const latestFormatted = (latest.numbers || []).map(pad2).join(', ');

  const systemText = [
    'Tu es un agent d analyse statistique Loto 5/90 travaillant UNIQUEMENT sur la base de données de l application via tes outils.',
    `Le dernier tirage enregistré est : ${latest.date} (${latest.game}) [${latestFormatted}].`,
    'Utilise analyze_followers sur les numéros du dernier tirage puis verify_schema sur les meilleurs candidats.',
    'Priorise des NOUVEAUX numéros absents du dernier tirage.',
    'Si un numéro du dernier tirage ressort vraiment fort dans les données vérifiées, tu peux l indiquer sur une ligne séparée : Répétition possible : XX (YY %)',
    'FORMAT STRICT OBLIGATOIRE : pas de paragraphe, pas d explication, pas de markdown (#, **, ---), pas de nom d outil.',
    'Retourne UNIQUEMENT ces lignes :',
    'Two sûr : XX - YY (ZZ % historique)',
    'Perm : AA - BB - CC - DD (WW % historique)',
    'Et seulement si justifié : Répétition possible : XX (YY %)'
  ].join('\n');

  const result = await runGeminiAgentLoop({
    systemText,
    contents: [
      {
        role: 'user',
        parts: [{ text: `Analyse le dernier tirage [${latestFormatted}] et donne uniquement le Two sûr, la Perm et leurs pourcentages historiques.` }]
      }
    ],
    cachedState,
    maxSteps: 3
  });

  const report = {
    text: cleanCompactReportText(result.text),
    latestDraw: {
      date: latest.date,
      game: latest.game,
      numbers: latest.numbers
    },
    totalDraws: draws.length,
    generatedAt: new Date().toISOString()
  };

  // Écrase toujours l'ancienne analyse (1 seule conservée en base)
  await saveSetting('lastAgentReport', report);
  return report;
}

// ---- Routes API ----
app.get('/api/status', async (req, res) => {
  try {
    const state = await loadState();
    res.json({
      ok: true,
      dbMode,
      model: GEMINI_MODEL,
      geminiConfigured: Boolean(GEMINI_API_KEY),
      totalDraws: (state.draws || []).length
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/draws', async (req, res) => {
  try {
    const state = await loadState();
    res.json({ ok: true, draws: state.draws || [] });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/draws', async (req, res) => {
  try {
    const date = String(req.body.date || '').trim() || new Date().toISOString().slice(0, 10);
    const game = String(req.body.game || 'Cash').trim();
    const numbers = parseNums(req.body.numbers);

    if (numbers.length !== 5) {
      return res.status(400).json({ ok: false, error: 'Entre exactement 5 numéros uniques entre 1 et 90.' });
    }

    let created;
    if (dbMode === 'mongodb') {
      created = await DrawModel.create({ date, game, numbers });
    } else {
      const local = readLocalDb();
      created = { _id: 'loc_' + Date.now(), date, game, numbers, createdAt: new Date().toISOString() };
      local.draws.unshift(created);
      writeLocalDb(local);
    }

    res.json({ ok: true, draw: created });

    // Déclenche automatiquement l'agent en arrière-plan (sans bloquer l'enregistrement)
    runAutoAgentAfterNewDraws().catch((err) => {
      console.error('Erreur agent auto :', err.message);
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/draws/:id', async (req, res) => {
  try {
    const id = req.params.id;
    if (dbMode === 'mongodb') {
      await DrawModel.findByIdAndDelete(id);
    } else {
      const local = readLocalDb();
      local.draws = (local.draws || []).filter((d) => String(d._id) !== String(id));
      writeLocalDb(local);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/schemas', async (req, res) => {
  try {
    const state = await loadState();
    res.json({ ok: true, schemas: state.schemas || [] });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/schemas', async (req, res) => {
  try {
    const state = await loadState();
    const drawsAsc = [...(state.draws || [])].reverse();
    const triggers = parseNums(req.body.triggers);
    const targets = parseNums(req.body.targets);
    const title = String(req.body.title || 'Schéma').trim();
    const notes = String(req.body.notes || '').trim();
    const verified = verifySchemaInDb(drawsAsc, triggers, targets, 1);

    const payload = {
      title,
      triggers,
      targets,
      notes,
      hitRate: verified.hitRate,
      hits: verified.hits,
      total: verified.total,
      createdAt: new Date()
    };

    if (dbMode === 'mongodb') {
      const created = await SchemaModel.create(payload);
      return res.json({ ok: true, schema: created });
    }
    const local = readLocalDb();
    payload._id = 'loc_' + Date.now();
    local.schemas.unshift(payload);
    writeLocalDb(local);
    res.json({ ok: true, schema: payload });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/schemas/:id', async (req, res) => {
  try {
    const id = req.params.id;
    if (dbMode === 'mongodb') {
      await SchemaModel.findByIdAndDelete(id);
    } else {
      const local = readLocalDb();
      local.schemas = (local.schemas || []).filter((s) => String(s._id) !== String(id));
      writeLocalDb(local);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/prono', async (req, res) => {
  try {
    const state = await loadState();
    const s = state.settings || {};
    res.json({
      ok: true,
      pronoTwoSur: s.pronoTwoSur || '',
      pronoPerm: s.pronoPerm || '',
      pronoNote: s.pronoNote || ''
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/prono', async (req, res) => {
  try {
    await saveSetting('pronoTwoSur', String(req.body.pronoTwoSur || '').trim());
    await saveSetting('pronoPerm', String(req.body.pronoPerm || '').trim());
    await saveSetting('pronoNote', String(req.body.pronoNote || '').trim());
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/agent-report', async (req, res) => {
  try {
    const state = await loadState();
    res.json({
      ok: true,
      report: (state.settings && state.settings.lastAgentReport) || null
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ai-predict', async (req, res) => {
  try {
    const report = await runAutoAgentAfterNewDraws();
    if (!report) {
      return res.status(400).json({ ok: false, error: 'Ajoute au moins 2 tirages pour lancer l analyse.' });
    }
    res.json({ ok: true, report });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ai-chat', async (req, res) => {
  try {
    const message = String(req.body.message || '').trim();
    const imageBase64 = req.body.imageBase64 || '';
    const imageMimeType = req.body.imageMimeType || 'image/jpeg';
    const history = Array.isArray(req.body.history) ? req.body.history.slice(-6) : [];

    if (!message && !imageBase64) {
      return res.status(400).json({ ok: false, error: 'Écris un message ou joins une image.' });
    }

    const cachedState = await loadState();
    const systemText = [
      'Tu es un agent IA LotoPro 5/90 travaillant UNIQUEMENT sur la base de données de l application grâce à tes outils.',
      'Ne modifie jamais le formulaire de pronostic Visiteur.',
      'Sois concis, direct et réponds en français en tutoyant l utilisateur.',
      'Quand tu donnes un pronostic, priorise les nouveaux numéros absents du dernier tirage et indique les pourcentages historiques vérifiés par tes outils.',
      '- Tu es multimodal : tu PEUX voir et analyser directement toute image jointe au message de l utilisateur. Si l utilisateur te parle d une image qui n est pas jointe à son dernier message, demande-lui simplement de la sélectionner à nouveau avec le bouton Choisir le fichier.',
      'Pas de markdown lourd (#, **, ---).'
    ].join('\n');

    const contents = [];
    for (const h of history) {
      if (h && h.role && h.text) {
        contents.push({
          role: h.role === 'model' ? 'model' : 'user',
          parts: [{ text: String(h.text).slice(0, 1200) }]
        });
      }
    }

    const userParts = [];
    if (message) {
      userParts.push({ text: message });
    } else {
      userParts.push({ text: 'Analyse cette image et vérifie les numéros/schémas visibles dans la base de données.' });
    }
    if (imageBase64) {
      userParts.push({
        inlineData: {
          mimeType: imageMimeType,
          data: imageBase64
        }
      });
    }
    contents.push({ role: 'user', parts: userParts });

    const result = await runGeminiAgentLoop({
      systemText,
      contents,
      cachedState,
      maxSteps: 3
    });

    res.json({
      ok: true,
      reply: cleanCompactReportText(result.text),
      toolsUsed: result.toolsUsed
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

connectDatabase().finally(() => {
  app.listen(PORT, () => {
    console.log(`LotoPro 5/90 démarré sur le port ${PORT} (${dbMode}, modèle: ${GEMINI_MODEL})`);
  });
});
