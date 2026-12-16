const express = require('express');
const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = String(process.env.ADMIN_PIN || '1234').trim();
const MONGODB_URI = String(process.env.MONGODB_URI || '').trim();
const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || '').trim();
const SELF_PING_URL = String(process.env.SELF_PING_URL || '').trim();

const DB_FILE = path.join(__dirname, 'lotopro_db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

app.use(express.json({ limit: '15mb' }));
app.use(express.static(PUBLIC_DIR));

const defaultData = {
  draws: [],
  schemas: [],
  dailyProno: {
    title: 'Pronostic Yann jeux 10h',
    date: new Date().toISOString().slice(0, 10),
    slotLabel: 'Jeu 10h',
    twoSur: '10-40',
    perm: '10-40-20-50',
    note: ''
  }
};

let mongoCollection = null;
let dbMode = 'local-json';

function readLocalDb() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      fs.writeFileSync(DB_FILE, JSON.stringify(defaultData, null, 2), 'utf8');
      return { ...defaultData };
    }
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return {
      draws: Array.isArray(raw.draws) ? raw.draws : [],
      schemas: Array.isArray(raw.schemas) ? raw.schemas : [],
      dailyProno: raw.dailyProno ? { ...defaultData.dailyProno, ...raw.dailyProno } : { ...defaultData.dailyProno }
    };
  } catch (_) {
    return { ...defaultData };
  }
}

function writeLocalDb(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

async function initDatabase() {
  if (!MONGODB_URI) {
    dbMode = 'local-json';
    readLocalDb();
    return;
  }

  try {
    const client = new MongoClient(MONGODB_URI);
    await client.connect();
    const db = client.db(process.env.MONGODB_DB || 'lotopro590');
    mongoCollection = db.collection('state');

    const existing = await mongoCollection.findOne({ _id: 'main' });
    if (!existing) {
      const initial = readLocalDb();
      await mongoCollection.insertOne({ _id: 'main', ...initial });
    }
    dbMode = 'mongodb';
    console.log('Connecté à MongoDB Atlas');
  } catch (err) {
    console.error('Erreur MongoDB, bascule sur lotopro_db.json :', err.message);
    mongoCollection = null;
    dbMode = 'local-json';
    readLocalDb();
  }
}

async function loadState() {
  if (mongoCollection) {
    const doc = await mongoCollection.findOne({ _id: 'main' });
    if (doc) {
      return {
        draws: Array.isArray(doc.draws) ? doc.draws : [],
        schemas: Array.isArray(doc.schemas) ? doc.schemas : [],
        dailyProno: doc.dailyProno ? { ...defaultData.dailyProno, ...doc.dailyProno } : { ...defaultData.dailyProno }
      };
    }
  }
  return readLocalDb();
}

async function saveState(nextState) {
  const clean = {
    draws: Array.isArray(nextState.draws) ? nextState.draws : [],
    schemas: Array.isArray(nextState.schemas) ? nextState.schemas : [],
    dailyProno: nextState.dailyProno ? { ...defaultData.dailyProno, ...nextState.dailyProno } : { ...defaultData.dailyProno }
  };

  writeLocalDb(clean);

  if (mongoCollection) {
    await mongoCollection.updateOne(
      { _id: 'main' },
      { $set: clean },
      { upsert: true }
    );
  }
  return clean;
}

function requireAdmin(req, res, next) {
  const pin = String(req.headers['x-admin-pin'] || req.body?.pin || '').trim();
  if (!pin || pin !== ADMIN_PIN) {
    return res.status(401).json({ error: 'Accès Admin refusé (PIN invalide).' });
  }
  next();
}

function extractHourOrder(label) {
  const m = String(label || '').match(/(\d{1,2})\s*h/i);
  if (m) return Number(m[1]) * 100;
  const low = String(label || '').toLowerCase();
  if (low.includes('reveil') || low.includes('réveil')) return 700;
  if (low.includes('soleil')) return 1200;
  if (low.includes('cash')) return 1400;
  if (low.includes('solution')) return 1600;
  if (low.includes('wari')) return 1700;
  if (low.includes('afterwork')) return 1800;
  return 0;
}

function sortChronologicalAsc(list) {
  return [...list].sort((a, b) =>
    String(a.date).localeCompare(String(b.date)) ||
    extractHourOrder(a.label) - extractHourOrder(b.label) ||
    Number(a.slot) - Number(b.slot)
  );
}

app.get('/api/health', async (_req, res) => {
  res.json({
    ok: true,
    dbMode,
    aiConfigured: Boolean(process.env.GEMINI_API_KEY || GEMINI_API_KEY)
  });
});

app.post('/api/auth', (req, res) => {
  const pin = String(req.body?.pin || '').trim();
  if (!pin || pin !== ADMIN_PIN) {
    return res.status(401).json({ ok: false, error: 'Code PIN incorrect.' });
  }
  res.json({ ok: true });
});

app.get('/api/data', async (_req, res) => {
  try {
    const state = await loadState();
    res.json({ ok: true, dbMode, ...state });
  } catch (err) {
    res.status(500).json({ error: 'Erreur lecture données : ' + err.message });
  }
});

app.post('/api/prono', requireAdmin, async (req, res) => {
  try {
    const current = await loadState();
    const incoming = req.body?.dailyProno || req.body || {};
    current.dailyProno = {
      ...current.dailyProno,
      title: String(incoming.title ?? current.dailyProno.title ?? '').trim(),
      date: String(incoming.date ?? current.dailyProno.date ?? '').trim(),
      slotLabel: String(incoming.slotLabel ?? current.dailyProno.slotLabel ?? '').trim(),
      twoSur: String(incoming.twoSur ?? current.dailyProno.twoSur ?? '').trim(),
      perm: String(incoming.perm ?? current.dailyProno.perm ?? '').trim(),
      note: String(incoming.note ?? current.dailyProno.note ?? '').trim(),
      updatedAt: new Date().toISOString()
    };
    const saved = await saveState(current);
    res.json({ ok: true, dailyProno: saved.dailyProno });
  } catch (err) {
    res.status(500).json({ error: 'Erreur sauvegarde pronostic : ' + err.message });
  }
});

app.post('/api/schemas', requireAdmin, async (req, res) => {
  try {
    const current = await loadState();
    const schema = req.body?.schema;
    if (!schema || !schema.title) {
      return res.status(400).json({ error: 'Schéma invalide.' });
    }
    const filtered = current.schemas.filter(s => s.title !== schema.title && s.id !== schema.id);
    current.schemas = [
      {
        id: String(schema.id || 'sch_' + Date.now()),
        title: String(schema.title).trim(),
        triggers: Array.isArray(schema.triggers) ? schema.triggers.map(Number).filter(n => n >= 1 && n <= 90) : [],
        targets: Array.isArray(schema.targets) ? schema.targets.map(Number).filter(n => n >= 1 && n <= 90).slice(0, 5) : [],
        createdAt: schema.createdAt || new Date().toISOString()
      },
      ...filtered
    ].slice(0, 100);

    const saved = await saveState(current);
    res.json({ ok: true, schemas: saved.schemas });
  } catch (err) {
    res.status(500).json({ error: 'Erreur sauvegarde schéma : ' + err.message });
  }
});

app.post('/api/draws', requireAdmin, async (req, res) => {
  try {
    const current = await loadState();
    const incomingDraws = Array.isArray(req.body?.draws) ? req.body.draws : (req.body?.draw ? [req.body.draw] : []);
    if (!incomingDraws.length) {
      return res.status(400).json({ error: 'Aucun tirage reçu.' });
    }

    for (const d of incomingDraws) {
      const date = String(d.date || '').trim();
      const label = String(d.label || `Créneau #${Number(d.slot) || 1}`).trim();
      const slot = Number(d.slot) || (extractHourOrder(label) ? Math.max(1, Math.min(10, Math.round(extractHourOrder(label) / 250))) : 1);
      const gagnants = Array.isArray(d.gagnants) ? d.gagnants.map(Number).filter(n => n >= 1 && n <= 90).slice(0, 5) : [];
      const machine = Array.isArray(d.machine) ? d.machine.map(Number).filter(n => n >= 1 && n <= 90).slice(0, 5) : [];

      if (!date || gagnants.length !== 5) continue;

      const existingIdx = current.draws.findIndex(
        item => item.date === date && String(item.label || '').toLowerCase() === label.toLowerCase()
      );
      const record = {
        id: existingIdx >= 0 ? current.draws[existingIdx].id : `draw_${date}_${slot}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        date,
        slot,
        label,
        gagnants,
        machine
      };

      if (existingIdx >= 0) {
        current.draws[existingIdx] = record;
      } else {
        current.draws.push(record);
      }
    }

    current.draws = sortChronologicalAsc(current.draws);
    const saved = await saveState(current);
    res.json({ ok: true, draws: saved.draws });
  } catch (err) {
    res.status(500).json({ error: 'Erreur enregistrement tirages : ' + err.message });
  }
});

app.delete('/api/draws/:id', requireAdmin, async (req, res) => {
  try {
    const targetId = String(req.params.id || '').trim();
    const current = await loadState();
    current.draws = sortChronologicalAsc(current.draws.filter(d => String(d.id) !== targetId));
    const saved = await saveState(current);
    res.json({ ok: true, draws: saved.draws });
  } catch (err) {
    res.status(500).json({ error: 'Erreur suppression tirage : ' + err.message });
  }
});

app.post('/api/parse-image', requireAdmin, async (req, res) => {
  try {
    const { imageBase64, mimeType, fallbackDate } = req.body || {};
    const apiKey = String(process.env.GEMINI_API_KEY || GEMINI_API_KEY || '').trim();
    if (!apiKey || !imageBase64) {
      return res.status(400).json({ error: 'IA ou image indisponible pour extraction directe.' });
    }

    const prompt = [
      'Extrais tous les tirages de loterie 5/90 visibles sur cette capture d\'écran.',
      'Réponds UNIQUEMENT en JSON valide sous cette forme :',
      '{"date":"YYYY-MM-DD","draws":[{"label":"Digital 23h","gagnants":[29,31,86,27,30],"machine":[76,87,38,6,79]}]}',
      `Si la date n'est pas explicite en YYYY-MM-DD, utilise "${fallbackDate || new Date().toISOString().slice(0, 10)}".`
    ].join('\n');

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }
            ]
          }]
        })
      }
    );

    const data = await response.json();
    if (!response.ok) {
      return res.status(502).json({ error: data?.error?.message || 'Erreur lecture image IA.' });
    }

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return res.status(422).json({ error: 'Format JSON non détecté par l\'IA.' });
    }

    const obj = JSON.parse(jsonMatch[0]);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(obj.date || ''))
      ? String(obj.date)
      : (fallbackDate || new Date().toISOString().slice(0, 10));

    const draws = (Array.isArray(obj.draws) ? obj.draws : [])
      .map((d, idx) => ({
        date,
        slot: idx + 1,
        label: String(d.label || `Tirage #${idx + 1}`).trim(),
        gagnants: Array.isArray(d.gagnants) ? d.gagnants.map(Number).filter(n => n >= 1 && n <= 90).slice(0, 5) : [],
        machine: Array.isArray(d.machine) ? d.machine.map(Number).filter(n => n >= 1 && n <= 90).slice(0, 5) : []
      }))
      .filter(d => d.gagnants.length === 5);

    res.json({ ok: true, date, draws });
  } catch (err) {
    res.status(500).json({ error: 'Erreur extraction image : ' + err.message });
  }
});

app.post('/api/ai-schema', requireAdmin, async (req, res) => {
  try {
    const { imageBase64, mimeType, recentDraws, schemas } = req.body || {};
    const apiKey = String(process.env.GEMINI_API_KEY || GEMINI_API_KEY || '').trim();

    if (!apiKey) {
      return res.status(400).json({
        error: 'GEMINI_API_KEY non configurée sur le serveur (mode local actif).'
      });
    }
    if (!imageBase64) {
      return res.status(400).json({ error: 'Aucune image reçue.' });
    }

    const prompt = [
      'Tu es un assistant d\'analyse de schémas Loto 5/90.',
      'Analyse cette image (schéma ou tirages) en français :',
      '1) Repère les numéros, répétitions, écarts (+1/-1/+10/-10), revers, doubles ou flèches/liens visibles.',
      '2) Compare avec les derniers tirages et schémas fournis.',
      '3) Propose les numéros à anticiper (max 5 entre 1 et 90) au format JSON strict :',
      '{"summary":"...","targets":[10,20,30]}',
      `Derniers tirages: ${JSON.stringify((recentDraws || []).slice(-8))}`,
      `Schémas connus: ${JSON.stringify((schemas || []).slice(0, 8))}`
    ].join('\n');

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }
            ]
          }]
        })
      }
    );

    const data = await response.json();
    if (!response.ok) {
      return res.status(502).json({
        error: data?.error?.message || 'Erreur appel API IA.'
      });
    }

    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    let parsed = { summary: rawText.trim(), targets: [] };
    if (jsonMatch) {
      try {
        const obj = JSON.parse(jsonMatch[0]);
        parsed = {
          summary: String(obj.summary || rawText.trim()),
          targets: Array.isArray(obj.targets)
            ? obj.targets.map(Number).filter(n => n >= 1 && n <= 90).slice(0, 5)
            : []
        };
      } catch (_) {}
    }

    res.json({ ok: true, analysis: parsed });
  } catch (err) {
    res.status(500).json({ error: 'Erreur analyse IA : ' + err.message });
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Serveur LotoPro 5/90 démarré sur le port ${PORT} (${dbMode})`);
  });

  if (SELF_PING_URL) {
    setInterval(() => {
      fetch(SELF_PING_URL).catch(() => {});
    }, 10 * 60 * 1000);
  }
});
