// server.js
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
const TWO_SUR_SCHEMA_VERSION = 2;
const SCAN_LAGS = [1, 2, 3, 4, 5, 7, 10];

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

// --- COLLECTIONS SÉPARÉES (MÊME BASE MONGODB ATLAS) ---
const GAMES = {
  lonaci: {
    key: 'lonaci',
    label: 'Loto Lonaci (Côte d\'Ivoire)',
    defaultPronoTitle: 'Pronostic Yann jeux 10h',
    DrawModel: mongoose.models.Draw || mongoose.model('Draw', drawSchema, 'draws'),
    SchemaModel: mongoose.models.SchemaRule || mongoose.model('SchemaRule', schemaRuleSchema, 'schemas'),
    SettingModel: mongoose.models.Setting || mongoose.model('Setting', settingSchema, 'settings'),
    dbFile: path.join(DATA_DIR, 'lotopro_db.json'),
    twoSurFile: path.join(DATA_DIR, 'two_sur_patterns.json')
  },
  ghana: {
    key: 'ghana',
    label: 'Loto Ghana',
    defaultPronoTitle: 'Pronostic Ghana 5/90',
    DrawModel: mongoose.models.DrawGhana || mongoose.model('DrawGhana', drawSchema, 'draws_ghana'),
    SchemaModel: mongoose.models.SchemaRuleGhana || mongoose.model('SchemaRuleGhana', schemaRuleSchema, 'schemas_ghana'),
    SettingModel: mongoose.models.SettingGhana || mongoose.model('SettingGhana', settingSchema, 'settings_ghana'),
    dbFile: path.join(DATA_DIR, 'lotopro_ghana_db.json'),
    twoSurFile: path.join(DATA_DIR, 'two_sur_patterns_ghana.json')
  }
};

function resolveGame(req) {
  const raw = String(
    (req.query && req.query.game) ||
    (req.body && req.body.game) ||
    (req.headers && req.headers['x-game']) ||
    'lonaci'
  ).trim().toLowerCase();
  return raw === 'ghana' ? 'ghana' : 'lonaci';
}

function getGameCfg(game) {
  return game === 'ghana' ? GAMES.ghana : GAMES.lonaci;
}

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

function pad2(n) {
  return String(n).padStart(2, '0');
}

function normalizeLabelKey(label) {
  return String(label || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function reverseNumber(n) {
  const s = pad2(n);
  const rev = parseInt(s[1] + s[0], 10);
  if (!Number.isInteger(rev) || rev < 1 || rev > 90 || rev === n) return null;
  return rev;
}

function wilsonScorePercent(hits, total, z = 1.64) {
  if (!total || total <= 0 || hits <= 0) return 0;
  const p = hits / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  return Math.max(0, Math.round(((center - margin) / denom) * 1000) / 10);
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

function defaultState(game = 'lonaci') {
  const cfg = getGameCfg(game);
  return {
    draws: [],
    schemas: [],
    dailyProno: {
      title: cfg.defaultPronoTitle,
      date: todayISO(),
      slotLabel: 'Jeu 10h',
      twoSur: '',
      perm: '',
      note: ''
    },
    lastAgentReport: null
  };
}

function ensureLocalDb(game = 'lonaci') {
  const cfg = getGameCfg(game);
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(cfg.dbFile)) {
    fs.writeFileSync(cfg.dbFile, JSON.stringify(defaultState(game), null, 2), 'utf8');
  }
}

function readLocalDb(game = 'lonaci') {
  const cfg = getGameCfg(game);
  ensureLocalDb(game);
  try {
    const raw = JSON.parse(fs.readFileSync(cfg.dbFile, 'utf8'));
    const def = defaultState(game);
    return {
      draws: Array.isArray(raw.draws) ? raw.draws : [],
      schemas: Array.isArray(raw.schemas) ? raw.schemas : [],
      dailyProno: raw.dailyProno && typeof raw.dailyProno === 'object'
        ? { ...def.dailyProno, ...raw.dailyProno }
        : def.dailyProno,
      lastAgentReport: raw.lastAgentReport || null
    };
  } catch (_) {
    const def = defaultState(game);
    fs.writeFileSync(cfg.dbFile, JSON.stringify(def, null, 2), 'utf8');
    return def;
  }
}

function writeLocalDb(game, data) {
  const cfg = getGameCfg(game);
  ensureLocalDb(game);
  fs.writeFileSync(cfg.dbFile, JSON.stringify(data, null, 2), 'utf8');
}

async function saveSetting(game, key, value) {
  const cfg = getGameCfg(game);
  if (dbMode === 'mongodb') {
    await cfg.SettingModel.findOneAndUpdate(
      { key },
      { $set: { value, updatedAt: new Date() } },
      { upsert: true, new: true }
    );
  } else {
    const local = readLocalDb(game);
    local[key] = value;
    writeLocalDb(game, local);
  }
}

async function initDatabase() {
  if (!MONGODB_URI) {
    dbMode = 'local-json';
    ensureLocalDb('lonaci');
    ensureLocalDb('ghana');
    return;
  }

  try {
    await mongoose.connect(MONGODB_URI, {
      serverSelectionTimeoutMS: 12000,
      socketTimeoutMS: 20000
    });
    dbMode = 'mongodb';
    lastDbError = null;
    console.log('Connecté à MongoDB Atlas (Lonaci & Ghana séparés)');
  } catch (err) {
    dbMode = 'local-json';
    lastDbError = err.message || String(err);
    console.error('Erreur MongoDB Atlas, bascule sur JSON local :', lastDbError);
    ensureLocalDb('lonaci');
    ensureLocalDb('ghana');
  }
}

async function getFullState(game = 'lonaci') {
  const cfg = getGameCfg(game);
  if (dbMode === 'mongodb') {
    const [draws, schemas, pronoDoc, reportDoc] = await Promise.all([
      cfg.DrawModel.find({}).lean(),
      cfg.SchemaModel.find({}).lean(),
      cfg.SettingModel.findOne({ key: 'dailyProno' }).lean(),
      cfg.SettingModel.findOne({ key: 'lastAgentReport' }).lean()
    ]);
    const def = defaultState(game);
    return {
      draws,
      schemas,
      dailyProno: pronoDoc && pronoDoc.value ? { ...def.dailyProno, ...pronoDoc.value } : def.dailyProno,
      lastAgentReport: reportDoc && reportDoc.value ? reportDoc.value : null
    };
  }
  return readLocalDb(game);
}

function requireAdminPin(req, res, next) {
  const sentPin = String(req.headers['x-admin-pin'] || '').trim();
  if (sentPin && sentPin === ADMIN_PIN) {
    return next();
  }
  return res.status(401).json({ ok: false, error: 'PIN Admin invalide ou manquant.' });
}

// --- MOTEUR STATISTIQUE AVANCÉ ---
const WEIGHT_PROFILES = {
  balanced: { name: 'equilibre', lag: 1.0, sameGame: 1.15, reversal: 1.2, gap: 0.45, pairAfterLast: 0.45, pairGlobal: 0.25 },
  pairsFirst: { name: 'paires', lag: 0.9, sameGame: 1.1, reversal: 1.0, gap: 0.35, pairAfterLast: 0.8, pairGlobal: 0.45 },
  reversalsFirst: { name: 'retournes', lag: 1.05, sameGame: 1.0, reversal: 2.1, gap: 0.5, pairAfterLast: 0.4, pairGlobal: 0.2 }
};

function computeFollowersData(chron, num, step = 1, topK = 10) {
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
    .map(([n, count]) => ({
      num: n,
      count,
      ratePercent: occurrences > 0 ? Math.round((count / occurrences) * 100) : 0,
      wilsonPercent: wilsonScorePercent(count, occurrences)
    }))
    .sort((a, b) => b.wilsonPercent - a.wilsonPercent || b.count - a.count || a.num - b.num)
    .slice(0, topK);

  return { number: num, step, occurrences, topFollowers };
}

function computeSameGameFollowers(chron, targetLabelKey, triggers, topK = 6) {
  if (!targetLabelKey) return { gameKey: '', occurrences: 0, topFollowers: [] };
  const sameDraws = chron.filter(d => normalizeLabelKey(d.label) === targetLabelKey);
  const counts = new Map();
  let occurrences = 0;

  for (let i = 0; i < sameDraws.length - 1; i++) {
    const gA = (sameDraws[i].gagnants || []).slice(0, 5);
    if (!triggers.some(t => gA.includes(t))) continue;
    occurrences++;
    for (const nxt of (sameDraws[i + 1].gagnants || []).slice(0, 5)) {
      counts.set(nxt, (counts.get(nxt) || 0) + 1);
    }
  }

  const topFollowers = Array.from(counts.entries())
    .map(([num, count]) => ({
      num,
      count,
      ratePercent: occurrences > 0 ? Math.round((count / occurrences) * 100) : 0,
      wilsonPercent: wilsonScorePercent(count, occurrences)
    }))
    .sort((a, b) => b.wilsonPercent - a.wilsonPercent || b.count - a.count)
    .slice(0, topK);

  return { gameKey: targetLabelKey, sampleSize: sameDraws.length, occurrences, topFollowers };
}

function computeGapStats(chron) {
  const lastSeen = new Int32Array(91).fill(-1);
  const totalGaps = new Float64Array(91);
  const gapCounts = new Int32Array(91);
  const n = chron.length;

  for (let i = 0; i < n; i++) {
    const g = (chron[i].gagnants || []).slice(0, 5);
    for (const num of g) {
      if (num < 1 || num > 90) continue;
      if (lastSeen[num] !== -1) {
        totalGaps[num] += (i - lastSeen[num]);
        gapCounts[num] += 1;
      }
      lastSeen[num] = i;
    }
  }

  const stats = {};
  for (let num = 1; num <= 90; num++) {
    const currentGap = lastSeen[num] === -1 ? n : (n - 1 - lastSeen[num]);
    const avgGap = gapCounts[num] > 0 ? totalGaps[num] / gapCounts[num] : 18;
    const ratio = avgGap > 0 ? Math.round((currentGap / avgGap) * 100) / 100 : 1;
    stats[num] = {
      currentGap,
      avgGap: Math.round(avgGap * 10) / 10,
      ratio
    };
  }
  return stats;
}

function analyzeConsecutiveReversals(chron) {
  const n = chron.length;
  let totalMirrorChains = 0;
  let totalReturned3rd = 0;
  const byNumber = {};
  const activeSignals = [];

  for (let i = 0; i < n - 2; i++) {
    const d1 = (chron[i].gagnants || []).slice(0, 5);
    const d2 = (chron[i + 1].gagnants || []).slice(0, 5);
    const d3 = (chron[i + 2].gagnants || []).slice(0, 5);

    for (const num of d1) {
      const rev = reverseNumber(num);
      if (rev && d2.includes(rev)) {
        totalMirrorChains++;
        const returned = d3.includes(num);
        if (returned) totalReturned3rd++;
        byNumber[num] = byNumber[num] || { total: 0, hits: 0 };
        byNumber[num].total++;
        if (returned) byNumber[num].hits++;
      }
    }
  }

  const globalReturnRate = totalMirrorChains > 0 ? Math.round((totalReturned3rd / totalMirrorChains) * 100) : 0;
  const globalWilson = wilsonScorePercent(totalReturned3rd, totalMirrorChains);

  if (n >= 2) {
    const prev = (chron[n - 2].gagnants || []).slice(0, 5);
    const last = (chron[n - 1].gagnants || []).slice(0, 5);
    for (const num of prev) {
      const rev = reverseNumber(num);
      if (rev && last.includes(rev)) {
        const stat = byNumber[num] || { total: 0, hits: 0 };
        activeSignals.push({
          sequence: `${pad2(num)} -> ${pad2(rev)}`,
          anticipated: num,
          numberHits: stat.hits,
          numberTotal: stat.total,
          ratePercent: stat.total > 0 ? Math.round((stat.hits / stat.total) * 100) : globalReturnRate,
          wilsonPercent: stat.total >= 2 ? wilsonScorePercent(stat.hits, stat.total) : globalWilson
        });
      }
    }
  }

  return {
    totalMirrorChains,
    totalReturned3rd,
    globalReturnRatePercent: globalReturnRate,
    globalWilsonPercent: globalWilson,
    activeSignals
  };
}

function verifyPairTogether(chron, pair, triggers = [], step = 1) {
  const cleanPair = cleanNumList(pair, 2);
  if (cleanPair.length !== 2) return { error: 'Il faut exactement 2 numéros.' };
  const [a, b] = cleanPair;
  const cleanTriggers = cleanNumList(triggers, 8);

  let total = 0;
  let bothHits = 0;
  let anyHits = 0;

  if (cleanTriggers.length === 0) {
    total = chron.length;
    for (const d of chron) {
      const g = (d.gagnants || []).slice(0, 5);
      const hasA = g.includes(a);
      const hasB = g.includes(b);
      if (hasA && hasB) bothHits++;
      if (hasA || hasB) anyHits++;
    }
  } else {
    for (let i = 0; i < chron.length - step; i++) {
      const gA = (chron[i].gagnants || []).slice(0, 5);
      if (!cleanTriggers.some(t => gA.includes(t))) continue;
      total++;
      const gNext = (chron[i + step].gagnants || []).slice(0, 5);
      const hasA = gNext.includes(a);
      const hasB = gNext.includes(b);
      if (hasA && hasB) bothHits++;
      if (hasA || hasB) anyHits++;
    }
  }

  return {
    pair: [a, b],
    triggers: cleanTriggers,
    step,
    total,
    bothHits,
    bothRatePercent: total > 0 ? Math.round((bothHits / total) * 100) : 0,
    bothWilsonPercent: wilsonScorePercent(bothHits, total),
    anyHits,
    anyRatePercent: total > 0 ? Math.round((anyHits / total) * 100) : 0
  };
}

function scoreCandidatesWithProfile(chron, profile) {
  const totalDraws = chron.length;
  const lastDraw = chron[totalDraws - 1];
  const lastNums = new Set((lastDraw.gagnants || []).slice(0, 5));
  const scores = new Map();
  const signalCounts = new Map();

  function addScore(num, weight) {
    if (num < 1 || num > 90 || !Number.isFinite(weight) || weight <= 0) return;
    scores.set(num, (scores.get(num) || 0) + weight);
    signalCounts.set(num, (signalCounts.get(num) || 0) + 1);
  }

  const lagWeights = { 1: 1.4, 2: 1.15, 3: 1.1, 4: 0.95, 5: 1.0, 7: 0.85, 10: 1.0 };
  for (const lag of SCAN_LAGS) {
    if (totalDraws <= lag) continue;
    const refNums = (chron[totalDraws - lag].gagnants || []).slice(0, 5);
    const lw = (lagWeights[lag] || 0.9) * profile.lag;
    for (const trig of refNums) {
      const stats = computeFollowersData(chron, trig, lag, 6);
      if (stats.occurrences < 2) continue;
      for (const f of stats.topFollowers) {
        if (f.count < 2) continue;
        addScore(f.num, (f.wilsonPercent / 100) * Math.min(f.count, 6) * lw);
      }
    }
  }

  const sameGame = computeSameGameFollowers(chron, normalizeLabelKey(lastDraw.label), [...lastNums], 6);
  if (sameGame.occurrences >= 2) {
    for (const f of sameGame.topFollowers) {
      if (f.count >= 2) {
        addScore(f.num, (f.wilsonPercent / 100) * Math.min(f.count, 5) * profile.sameGame);
      }
    }
  }

  const reversals = analyzeConsecutiveReversals(chron);
  for (const sig of reversals.activeSignals) {
    addScore(sig.anticipated, (0.9 + sig.wilsonPercent / 100) * profile.reversal);
  }

  const gapStats = computeGapStats(chron);
  for (let num = 1; num <= 90; num++) {
    const gs = gapStats[num];
    if (gs.ratio >= 1.1 && gs.ratio <= 2.6) {
      addScore(num, Math.min(gs.ratio - 0.8, 1.5) * profile.gap);
    }
  }

  const rankedAll = Array.from(scores.entries())
    .map(([num, score]) => ({
      num,
      score: Math.round(score * 100) / 100,
      signals: signalCounts.get(num) || 0,
      gap: gapStats[num] ? gapStats[num].currentGap : 0,
      gapRatio: gapStats[num] ? gapStats[num].ratio : 1,
      isRepeatFromLast: lastNums.has(num)
    }))
    .sort((a, b) => b.score - a.score || b.signals - a.signals);

  const rankedNew = rankedAll.filter(x => !x.isRepeatFromLast);
  const topPool = (rankedNew.length >= 6 ? rankedNew : rankedAll).slice(0, 8);
  const topRepeat = rankedAll.find(x => x.isRepeatFromLast) || null;

  const pairCandidates = [];
  for (let i = 0; i < topPool.length; i++) {
    for (let j = i + 1; j < topPool.length; j++) {
      const a = topPool[i].num;
      const b = topPool[j].num;
      const globalPair = verifyPairTogether(chron, [a, b], [], 1);
      const afterLastPair = verifyPairTogether(chron, [a, b], [...lastNums], 1);
      const combinedScore =
        (topPool[i].score + topPool[j].score) * 0.45 +
        afterLastPair.bothWilsonPercent * profile.pairAfterLast +
        globalPair.bothWilsonPercent * profile.pairGlobal +
        afterLastPair.anyRatePercent * 0.08;

      pairCandidates.push({
        pair: [a, b],
        globalBothHits: globalPair.bothHits,
        globalTotal: globalPair.total,
        globalBothRatePercent: globalPair.bothRatePercent,
        afterLastBothHits: afterLastPair.bothHits,
        afterLastTotal: afterLastPair.total,
        afterLastBothRatePercent: afterLastPair.bothRatePercent,
        afterLastWilsonPercent: afterLastPair.bothWilsonPercent,
        afterLastAnyRatePercent: afterLastPair.anyRatePercent,
        score: Math.round(combinedScore * 100) / 100
      });
    }
  }
  pairCandidates.sort((a, b) => b.score - a.score || b.afterLastWilsonPercent - a.afterLastWilsonPercent);

  const bestPair = pairCandidates[0] || null;
  const bestPerm = topPool.slice(0, 4).map(x => x.num);

  let permTotal = 0;
  let permHits2Plus = 0;
  let permHitsAny = 0;
  for (let i = 0; i < chron.length - 1; i++) {
    const gA = (chron[i].gagnants || []).slice(0, 5);
    if (!gA.some(t => lastNums.has(t))) continue;
    permTotal++;
    const gNext = (chron[i + 1].gagnants || []).slice(0, 5);
    const c = bestPerm.filter(t => gNext.includes(t)).length;
    if (c >= 1) permHitsAny++;
    if (c >= 2) permHits2Plus++;
  }

  return {
    lastDraw: { date: lastDraw.date, label: lastDraw.label, gagnants: lastDraw.gagnants },
    sameGame,
    reversals,
    rankedNew: rankedNew.slice(0, 8),
    strongRepeatFromLast: topRepeat && topRepeat.score >= ((rankedNew[0] && rankedNew[0].score) || 0) * 0.85 ? topRepeat : null,
    bestPair,
    topPairs: pairCandidates.slice(0, 5),
    bestPerm,
    permHits2Plus,
    permTotal,
    perm2PlusRatePercent: permTotal > 0 ? Math.round((permHits2Plus / permTotal) * 100) : 0,
    perm2PlusWilsonPercent: wilsonScorePercent(permHits2Plus, permTotal),
    permAnyRatePercent: permTotal > 0 ? Math.round((permHitsAny / permTotal) * 100) : 0
  };
}

function runWalkForwardBacktest(chron, maxWindow = 25) {
  const totalDraws = chron.length;
  if (totalDraws < 18) {
    return {
      testedDraws: 0,
      bestProfileKey: 'balanced',
      bestProfileName: 'equilibre',
      note: 'Pas assez de tirages pour un backtest fiable (min 18).'
    };
  }

  const windowSize = Math.min(maxWindow, totalDraws - 12);
  const startIdx = totalDraws - windowSize;
  const results = {};

  for (const [key, profile] of Object.entries(WEIGHT_PROFILES)) {
    let twoSurExact2 = 0;
    let twoSurAtLeast1 = 0;
    let perm2Plus = 0;
    let permAtLeast1 = 0;

    for (let t = startIdx; t < totalDraws; t++) {
      const historySlice = chron.slice(0, t);
      const actual = (chron[t].gagnants || []).slice(0, 5);
      const pred = scoreCandidatesWithProfile(historySlice, profile);

      if (pred.bestPair) {
        const hitsTwo = pred.bestPair.pair.filter(n => actual.includes(n)).length;
        if (hitsTwo >= 2) twoSurExact2++;
        if (hitsTwo >= 1) twoSurAtLeast1++;
      }

      const hitsPerm = (pred.bestPerm || []).filter(n => actual.includes(n)).length;
      if (hitsPerm >= 2) perm2Plus++;
      if (hitsPerm >= 1) permAtLeast1++;
    }

    const totalScore = twoSurExact2 * 5 + perm2Plus * 3 + twoSurAtLeast1 * 0.5 + permAtLeast1 * 0.25;
    results[key] = {
      profileKey: key,
      profileName: profile.name,
      testedDraws: windowSize,
      twoSurExact2,
      twoSurExact2RatePercent: Math.round((twoSurExact2 / windowSize) * 100),
      twoSurAtLeast1,
      perm2Plus,
      perm2PlusRatePercent: Math.round((perm2Plus / windowSize) * 100),
      permAtLeast1,
      totalScore: Math.round(totalScore * 100) / 100
    };
  }

  const best = Object.values(results).sort((a, b) => b.totalScore - a.totalScore)[0];
  return {
    testedDraws: windowSize,
    bestProfileKey: best.profileKey,
    bestProfileName: best.profileName,
    bestSummary: best,
    allProfiles: results
  };
}

function scanAllPatterns(chron) {
  if (chron.length < 2) return { error: 'Pas assez de tirages dans la base.' };
  const backtest = runWalkForwardBacktest(chron, 25);
  const chosenProfile = WEIGHT_PROFILES[backtest.bestProfileKey] || WEIGHT_PROFILES.balanced;
  const prediction = scoreCandidatesWithProfile(chron, chosenProfile);

  return {
    totalDraws: chron.length,
    activeProfile: chosenProfile.name,
    backtest: {
      testedDraws: backtest.testedDraws,
      bestProfileName: backtest.bestProfileName,
      twoSurExact2: backtest.bestSummary ? backtest.bestSummary.twoSurExact2 : 0,
      twoSurExact2RatePercent: backtest.bestSummary ? backtest.bestSummary.twoSurExact2RatePercent : 0,
      perm2Plus: backtest.bestSummary ? backtest.bestSummary.perm2Plus : 0,
      perm2PlusRatePercent: backtest.bestSummary ? backtest.bestSummary.perm2PlusRatePercent : 0
    },
    ...prediction
  };
}

// --- TWO SÛR DÉJÀ JOUÉS & PLANS À VENIR (GAGNANTS + MACHINE, J-10 À J-1) ---
function drawContainsWithSource(draw, num, source) {
  if (!draw) return false;
  if (source === 'Machine') {
    return cleanFiveNums(draw.machine).includes(num);
  }
  return cleanFiveNums(draw.gagnants).includes(num);
}

function buildTwoSurPatternsAndPlans(chron, minPairCount = 2, lookback = 10) {
  const n = chron.length;
  const pairIndices = new Map();

  for (let i = 0; i < n; i++) {
    const g = [...new Set(cleanFiveNums(chron[i].gagnants))].sort((a, b) => a - b);
    for (let a = 0; a < g.length; a++) {
      for (let b = a + 1; b < g.length; b++) {
        const key = `${pad2(g[a])}-${pad2(g[b])}`;
        if (!pairIndices.has(key)) pairIndices.set(key, []);
        pairIndices.get(key).push(i);
      }
    }
  }

  const playedPairs = [];
  const patterns = [];
  const activeMap = new Map();

  for (const [pairKey, idxs] of pairIndices.entries()) {
    if (idxs.length < minPairCount) continue;

    const dates = idxs
      .map(idx => ({
        date: chron[idx].date,
        slot: chron[idx].slot || 0,
        label: chron[idx].label || 'Tirage',
        gagnants: cleanFiveNums(chron[idx].gagnants),
        machine: cleanFiveNums(chron[idx].machine)
      }))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.slot - a.slot);

    playedPairs.push({
      pair: pairKey,
      count: idxs.length,
      lastDate: dates[0] ? dates[0].date : '',
      lastLabel: dates[0] ? dates[0].label : '',
      dates
    });

    const validIdxs = idxs.filter(idx => idx >= 1);
    if (validIdxs.length < minPairCount) continue;

    const lagSourceHits = new Map();
    for (const idx of validIdxs) {
      const maxLag = Math.min(lookback, idx);
      for (let lag = 1; lag <= maxLag; lag++) {
        const prevDraw = chron[idx - lag];
        const prevGag = new Set(cleanFiveNums(prevDraw.gagnants));
        const prevMac = new Set(cleanFiveNums(prevDraw.machine));

        for (const num of prevGag) {
          const k = `${lag}__${num}__Gagnant`;
          lagSourceHits.set(k, (lagSourceHits.get(k) || 0) + 1);
        }
        for (const num of prevMac) {
          const k = `${lag}__${num}__Machine`;
          lagSourceHits.set(k, (lagSourceHits.get(k) || 0) + 1);
        }
      }
    }

    const allRepeatedTriggers = [];
    for (const [k, count] of lagSourceHits.entries()) {
      if (count < 2) continue;
      const ratePercent = Math.round((count / validIdxs.length) * 100);
      if (ratePercent < 50) continue;
      const [lagStr, numStr, source] = k.split('__');
      allRepeatedTriggers.push({
        lag: Number(lagStr),
        num: Number(numStr),
        source,
        count,
        total: validIdxs.length,
        ratePercent,
        wilsonPercent: wilsonScorePercent(count, validIdxs.length)
      });
    }

    if (!allRepeatedTriggers.length) continue;

    const bestTriggers = [...allRepeatedTriggers]
      .sort((a, b) => b.wilsonPercent - a.wilsonPercent || b.count - a.count || a.lag - b.lag)
      .slice(0, 6)
      .sort((a, b) => b.lag - a.lag || (a.source === 'Gagnant' ? -1 : 1) || a.num - b.num);

    const bestWilson = Math.max(...bestTriggers.map(t => t.wilsonPercent));
    const bestRate = Math.max(...bestTriggers.map(t => t.ratePercent));
    const bestCount = Math.max(...bestTriggers.map(t => t.count));

    patterns.push({
      id: `pat_${pairKey}`,
      pair: pairKey,
      pairOccurrences: validIdxs.length,
      repeatCount: bestCount,
      ratePercent: bestRate,
      wilsonPercent: bestWilson,
      triggers: bestTriggers,
      dates
    });

    const maxTriggerLag = Math.max(...bestTriggers.map(t => t.lag));
    const maxTargetIdx = n + maxTriggerLag - 1;

    for (let targetIdx = n; targetIdx <= maxTargetIdx; targetIdx++) {
      let matchedCount = 0;
      let missedCount = 0;
      let waitingCount = 0;

      const triggerChecks = bestTriggers.map(t => {
        const checkIdx = targetIdx - t.lag;
        if (checkIdx < 0) {
          missedCount++;
          return {
            lag: t.lag,
            num: t.num,
            source: t.source,
            count: t.count,
            total: t.total,
            ratePercent: t.ratePercent,
            status: 'rate',
            drawDate: null,
            drawLabel: null
          };
        }
        if (checkIdx < n) {
          const d = chron[checkIdx];
          const hit = drawContainsWithSource(d, t.num, t.source);
          if (hit) {
            matchedCount++;
            return {
              lag: t.lag,
              num: t.num,
              source: t.source,
              count: t.count,
              total: t.total,
              ratePercent: t.ratePercent,
              status: 'joue',
              drawDate: d.date,
              drawLabel: d.label
            };
          }
          missedCount++;
          return {
            lag: t.lag,
            num: t.num,
            source: t.source,
            count: t.count,
            total: t.total,
            ratePercent: t.ratePercent,
            status: 'rate',
            drawDate: d.date,
            drawLabel: d.label
          };
        }
        waitingCount++;
        return {
          lag: t.lag,
          num: t.num,
          source: t.source,
          count: t.count,
          total: t.total,
          ratePercent: t.ratePercent,
          status: 'attente',
          drawsUntilTrigger: checkIdx - n,
          drawDate: null,
          drawLabel: null
        };
      });

      if (missedCount > 0 || matchedCount === 0) continue;

      const drawsLeft = targetIdx - n;
      const allTriggersMatched = matchedCount === bestTriggers.length && waitingCount === 0;
      const status = allTriggersMatched && drawsLeft === 0
        ? 'alerte_jour_j'
        : drawsLeft === 0
          ? 'jour_j'
          : drawsLeft === 1
            ? 'veille'
            : 'en_cours';

      const key = `${pairKey}__${targetIdx}`;
      const existing = activeMap.get(key);
      if (!existing || matchedCount > existing.matchedCount || bestWilson > existing.wilsonPercent) {
        activeMap.set(key, {
          pair: pairKey,
          pairOccurrences: idxs.length,
          drawsLeft,
          status,
          allTriggersMatched,
          matchedCount,
          waitingCount,
          totalTriggers: bestTriggers.length,
          ratePercent: bestRate,
          wilsonPercent: bestWilson,
          triggersStatus: triggerChecks,
          dates
        });
      }
    }
  }

  playedPairs.sort((a, b) => b.count - a.count || String(b.lastDate).localeCompare(String(a.lastDate)));
  patterns.sort((a, b) => b.wilsonPercent - a.wilsonPercent || b.pairOccurrences - a.pairOccurrences);

  const activePlans = Array.from(activeMap.values())
    .sort((a, b) => {
      const aAlert = a.allTriggersMatched && a.drawsLeft === 0 ? 1 : 0;
      const bAlert = b.allTriggersMatched && b.drawsLeft === 0 ? 1 : 0;
      if (bAlert !== aAlert) return bAlert - aAlert;
      if (a.drawsLeft !== b.drawsLeft) return a.drawsLeft - b.drawsLeft;
      const aProg = a.matchedCount / Math.max(1, a.totalTriggers);
      const bProg = b.matchedCount / Math.max(1, b.totalTriggers);
      if (bProg !== aProg) return bProg - aProg;
      return b.wilsonPercent - a.wilsonPercent;
    })
    .slice(0, 40);

  return {
    schemaVersion: TWO_SUR_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    minPairCount,
    totalDraws: n,
    totalPlayedPairs: playedPairs.length,
    totalPatterns: patterns.length,
    playedPairs: playedPairs.slice(0, 200),
    activePlans
  };
}

async function refreshAndPersistTwoSurPatterns(game = 'lonaci', minPairCount = 2) {
  const cfg = getGameCfg(game);
  const full = await getFullState(game);
  const chron = sortDrawsChronologically(full.draws);
  const payload = buildTwoSurPatternsAndPlans(chron, minPairCount, 10);

  ensureLocalDb(game);
  fs.writeFileSync(cfg.twoSurFile, JSON.stringify(payload, null, 2), 'utf8');
  await saveSetting(game, 'twoSurPatterns', payload);
  return payload;
}

// --- APPEL GEMINI ROBUSTE ---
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

// --- OUTILS DE L'AGENT IA ---
const AGENT_TOOLS = [
  {
    name: 'scan_all_patterns',
    description: 'Scanner complet boosté : borne de Wilson anti-bruit, multi-décalages (1,2,3,4,5,7,10), même jeu/créneau, retournés AB->BA->AB, écarts, paires 2 sur 5 et backtest automatique auto-ajusté.',
    parameters: { type: 'OBJECT', properties: {} }
  },
  {
    name: 'get_two_sur_active_plans',
    description: 'Retourne les schémas Two sûr déjà joués (2+ fois) et les plans actifs en cours (avec pions déclencheurs Gagnant et Machine entre J-1 et J-10 et statut Alerte Jour J).',
    parameters: { type: 'OBJECT', properties: {} }
  },
  {
    name: 'run_backtest',
    description: 'Lance le backtest à l aveugle sur les derniers tirages pour comparer les profils de poids et afficher le vrai taux de réussite historique 2 sur 5.',
    parameters: {
      type: 'OBJECT',
      properties: {
        window: { type: 'INTEGER', description: 'Nombre de tirages à tester (défaut 25, max 40).' }
      }
    }
  },
  {
    name: 'check_reversals',
    description: 'Analyse les retournés consécutifs AB -> BA -> AB sur toute la base.',
    parameters: { type: 'OBJECT', properties: {} }
  },
  {
    name: 'verify_pair',
    description: 'Vérifie à quelle fréquence une paire de 2 numéros sort ENSEMBLE dans un même tirage Gagnants.',
    parameters: {
      type: 'OBJECT',
      properties: {
        pair: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Exactement 2 numéros (1 à 90).' },
        triggers: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Déclencheurs optionnels.' },
        step: { type: 'INTEGER', description: 'Décalage en tirages (1 à 15, défaut 1).' }
      },
      required: ['pair']
    }
  },
  {
    name: 'get_recent_draws',
    description: 'Retourne les N tirages les plus récents de la base de données.',
    parameters: {
      type: 'OBJECT',
      properties: {
        limit: { type: 'INTEGER', description: 'Nombre de tirages récents à retourner (max 30).' }
      }
    }
  },
  {
    name: 'search_draws',
    description: 'Recherche des tirages exacts dans toute la base par numéro, jeu ou date.',
    parameters: {
      type: 'OBJECT',
      properties: {
        number: { type: 'INTEGER', description: 'Numéro à chercher dans Gagnants (1 à 90).' },
        label: { type: 'STRING', description: 'Nom partiel du jeu.' },
        date: { type: 'STRING', description: 'Date au format YYYY-MM-DD.' },
        limit: { type: 'INTEGER', description: 'Maximum de résultats (défaut 15).' }
      }
    }
  },
  {
    name: 'analyze_followers',
    description: 'Calcule quels numéros sortent le plus souvent après un numéro donné sur TOUTE la base (avec score de Wilson).',
    parameters: {
      type: 'OBJECT',
      properties: {
        number: { type: 'INTEGER', description: 'Numéro déclencheur (1 à 90).' },
        step: { type: 'INTEGER', description: 'Décalage en tirages (1 à 15).' }
      },
      required: ['number']
    }
  },
  {
    name: 'verify_schema',
    description: 'Teste un schéma sur TOUTE la base (1+ et 2+ numéros gagnants).',
    parameters: {
      type: 'OBJECT',
      properties: {
        triggers: { type: 'ARRAY', items: { type: 'INTEGER' } },
        targets: { type: 'ARRAY', items: { type: 'INTEGER' } },
        step: { type: 'INTEGER' },
        matchAllTriggers: { type: 'BOOLEAN' }
      },
      required: ['triggers', 'targets']
    }
  },
  {
    name: 'list_schemas',
    description: 'Liste tous les schémas enregistrés en base.',
    parameters: { type: 'OBJECT', properties: {} }
  },
  {
    name: 'save_schema',
    description: 'Enregistre un nouveau schéma validé dans la base.',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: { type: 'STRING' },
        triggers: { type: 'ARRAY', items: { type: 'INTEGER' } },
        targets: { type: 'ARRAY', items: { type: 'INTEGER' } }
      },
      required: ['title', 'triggers', 'targets']
    }
  }
];

async function executeAgentTool(game, name, args = {}, cachedState) {
  const cfg = getGameCfg(game);
  const chron = sortDrawsChronologically(cachedState.draws);

  if (name === 'scan_all_patterns') return scanAllPatterns(chron);

  if (name === 'get_two_sur_active_plans') {
    const res = buildTwoSurPatternsAndPlans(chron, 2, 10);
    return {
      totalPlayedPairs: res.totalPlayedPairs,
      totalPatterns: res.totalPatterns,
      activePlans: res.activePlans.slice(0, 12)
    };
  }

  if (name === 'run_backtest') {
    const win = Math.max(10, Math.min(40, Number(args.window) || 25));
    return runWalkForwardBacktest(chron, win);
  }

  if (name === 'check_reversals') return analyzeConsecutiveReversals(chron);

  if (name === 'verify_pair') {
    const step = Math.max(1, Math.min(15, Number(args.step) || 1));
    return verifyPairTogether(chron, args.pair, args.triggers || [], step);
  }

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
    const step = Math.max(1, Math.min(15, Number(args.step) || 1));
    return computeFollowersData(chron, num, step, 10);
  }

  if (name === 'verify_schema') {
    const triggers = cleanNumList(args.triggers, 8);
    const targets = cleanNumList(args.targets, 8);
    const step = Math.max(1, Math.min(15, Number(args.step) || 1));
    const matchAll = Boolean(args.matchAllTriggers);

    let matchedDraws = 0;
    let hitCount = 0;
    let hit2PlusCount = 0;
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
        if (hits.length >= 1) hitCount++;
        if (hits.length >= 2) hit2PlusCount++;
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
      wilsonAnyPercent: wilsonScorePercent(hitCount, matchedDraws),
      hit2PlusCount,
      hit2PlusRatePercent: matchedDraws > 0 ? Math.round((hit2PlusCount / matchedDraws) * 100) : 0,
      wilson2PlusPercent: wilsonScorePercent(hit2PlusCount, matchedDraws),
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
      const exists = await cfg.SchemaModel.findOne({ title: item.title }).lean();
      if (!exists) {
        await cfg.SchemaModel.create(item);
        cachedState.schemas.unshift(item);
      } else {
        return { saved: false, alreadyExists: true, schema: exists };
      }
    } else {
      const local = readLocalDb(game);
      if (local.schemas.some(s => s.title === item.title)) {
        return { saved: false, alreadyExists: true, title: item.title };
      }
      local.schemas.unshift(item);
      writeLocalDb(game, local);
      cachedState.schemas.unshift(item);
    }

    return { saved: true, schema: item };
  }

  return { error: `Outil inconnu : ${name}` };
}

async function runGeminiAgentLoop({ game = 'lonaci', contents, systemText, maxSteps = 3, preloadedState = null }) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY non configurée.');
  }

  const cachedState = preloadedState || (await getFullState(game));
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
      return { reply: 'Aucune réponse reçue.', toolsUsed, savedSchemas };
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

      const toolResult = await executeAgentTool(game, toolName, toolArgs, cachedState);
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
    reply: 'Analyse incomplète, réessaie dans un instant.',
    toolsUsed,
    savedSchemas
  };
}

async function runAutoAgentAfterNewDraws(game, newDraws) {
  if (!GEMINI_API_KEY || !Array.isArray(newDraws) || !newDraws.length) return;
  const cfg = getGameCfg(game);
  try {
    const latest = newDraws[newDraws.length - 1];
    const systemText = `Tu es un agent d'analyse ${cfg.label} 5/90 connecté uniquement à la base ${game.toUpperCase()} (${dbMode}).
BUT DU JEU : pour gagner, il faut trouver 2 numéros parmi les 5 numéros Gagnants du prochain tirage.
Dernier tirage : ${latest.date} — ${latest.label} [${(latest.gagnants || []).join(', ')}].

Appelle obligatoirement scan_all_patterns() qui exécute : borne de Wilson anti-bruit, décalages (1,2,3,4,5,7,10), même jeu/créneau, retournés AB->BA->AB, écarts, paires 2 sur 5 et backtest auto-ajusté.

Règles strictes :
- Priorise des nouveaux numéros (absents du dernier tirage). Si strongRepeatFromLast est très fort, ajoute la ligne "Répétition possible : XX (YY %)" sinon ne l'ajoute pas.
- N'écris AUCUNE explication, AUCUN paragraphe, AUCUN Markdown (#, **, ---).
- N'appelle PAS save_schema.
- Réponds UNIQUEMENT avec ces lignes exactes :
Two sûr : XX - YY (ZZ % historique)
Perm : AA - BB - CC - DD (WW % historique)
Backtest (N tirages) : Two sûr X/N • Perm Y/N`;

    const result = await runGeminiAgentLoop({
      game,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Nouveau tirage : ${latest.date} ${latest.label} [${(latest.gagnants || []).join('-')}]. Lance scan_all_patterns et retourne uniquement le format compact demandé.`
            }
          ]
        }
      ],
      systemText,
      maxSteps: 3
    });

    await saveSetting(game, 'lastAgentReport', {
      triggeredBy: `${latest.date} — ${latest.label} (${(latest.gagnants || []).join('-')})`,
      reply: result.reply,
      toolsUsed: Array.from(new Set(result.toolsUsed)),
      dbMode,
      createdAt: new Date().toISOString()
    });
  } catch (err) {
    console.error(`Erreur Agent IA automatique (${game}) :`, err.message);
    await saveSetting(game, 'lastAgentReport', {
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
    games: ['lonaci', 'ghana'],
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
    const game = resolveGame(req);
    const data = await getFullState(game);
    res.json({
      ok: true,
      game,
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
    const game = resolveGame(req);
    const data = await getFullState(game);
    res.json({ ok: true, game, lastAgentReport: data.lastAgentReport || null });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/two-sur-patterns', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req);
    const cfg = getGameCfg(game);
    const minPairCount = Number(req.query.minCount) === 3 ? 3 : 2;
    let payload = null;
    if (dbMode === 'mongodb') {
      const doc = await cfg.SettingModel.findOne({ key: 'twoSurPatterns' }).lean();
      payload = doc && doc.value ? doc.value : null;
    } else if (fs.existsSync(cfg.twoSurFile)) {
      payload = JSON.parse(fs.readFileSync(cfg.twoSurFile, 'utf8'));
    }

    if (
      !payload ||
      payload.schemaVersion !== TWO_SUR_SCHEMA_VERSION ||
      !Array.isArray(payload.playedPairs) ||
      payload.minPairCount !== minPairCount
    ) {
      payload = await refreshAndPersistTwoSurPatterns(game, minPairCount);
    }

    res.json({ ok: true, game, ...payload });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/two-sur-patterns/refresh', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req);
    const minPairCount = Number(req.body && req.body.minCount) === 3 ? 3 : 2;
    const payload = await refreshAndPersistTwoSurPatterns(game, minPairCount);
    res.json({ ok: true, game, ...payload });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/prono', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req);
    const cfg = getGameCfg(game);
    const incoming = (req.body && req.body.dailyProno) || {};
    const prono = {
      title: String(incoming.title || cfg.defaultPronoTitle).trim(),
      date: normalizeDateStr(incoming.date),
      slotLabel: String(incoming.slotLabel || 'Jeu 10h').trim(),
      twoSur: String(incoming.twoSur || '').trim(),
      perm: String(incoming.perm || '').trim(),
      note: String(incoming.note || '').trim(),
      updatedAt: new Date().toISOString()
    };

    await saveSetting(game, 'dailyProno', prono);
    res.json({ ok: true, game, dailyProno: prono });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/draws', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req);
    const cfg = getGameCfg(game);
    const body = req.body || {};
    const rawList = Array.isArray(body.draws) ? body.draws : [body];
    const current = await getFullState(game);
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
        await cfg.DrawModel.insertMany(toAdd, { ordered: false }).catch(() => {});
      } else {
        current.draws.push(...toAdd);
        writeLocalDb(game, current);
      }

      await refreshAndPersistTwoSurPatterns(game, 2).catch(() => {});

      if (GEMINI_API_KEY) {
        runAutoAgentAfterNewDraws(game, toAdd).catch(() => {});
      }
    }

    const updated = await getFullState(game);
    res.json({
      ok: true,
      game,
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
    const game = resolveGame(req);
    const cfg = getGameCfg(game);
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ ok: false, error: 'ID manquant.' });

    if (dbMode === 'mongodb') {
      await cfg.DrawModel.deleteOne({ id });
    } else {
      const local = readLocalDb(game);
      local.draws = local.draws.filter(d => d.id !== id);
      writeLocalDb(game, local);
    }

    await refreshAndPersistTwoSurPatterns(game, 2).catch(() => {});

    const updated = await getFullState(game);
    res.json({ ok: true, game, draws: updated.draws });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/schemas', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req);
    const cfg = getGameCfg(game);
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
      const exists = await cfg.SchemaModel.findOne({ title: item.title }).lean();
      if (!exists) {
        await cfg.SchemaModel.create(item);
      }
    } else {
      const local = readLocalDb(game);
      if (!local.schemas.some(s => s.title === item.title)) {
        local.schemas.unshift(item);
        writeLocalDb(game, local);
      }
    }

    const updated = await getFullState(game);
    res.json({ ok: true, game, schemas: updated.schemas });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ai-chat', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }

    const game = resolveGame(req);
    const cfg = getGameCfg(game);
    const { messages, imageBase64, mimeType } = req.body || {};
    const safeMessages = Array.isArray(messages) ? messages.slice(-10) : [];
    if (!safeMessages.length && !imageBase64) {
      return res.status(400).json({ ok: false, error: 'Écris un message ou joins une image.' });
    }

    const preloadedState = await getFullState(game);
    const chron = sortDrawsChronologically(preloadedState.draws);
    const lastDraw = chron[chron.length - 1] || null;

    const systemText = `Tu es un agent IA d'analyse ${cfg.label} 5/90 connecté uniquement à la base ${game.toUpperCase()} (${chron.length} tirages, mode ${dbMode}).
BUT DU JEU : pour gagner, il faut trouver 2 numéros parmi les 5 numéros Gagnants du prochain tirage.
Dernier tirage : ${lastDraw ? `${lastDraw.date} — ${lastDraw.label} [${(lastDraw.gagnants || []).join(', ')}]` : 'aucun'}.

Consignes :
- Utilise scan_all_patterns(), get_two_sur_active_plans(), run_backtest(), check_reversals(), verify_pair(), analyze_followers(), verify_schema(), search_draws(), list_schemas() pour vérifier les vrais chiffres sur la base avant de répondre.
- Tu es multimodal : tu PEUX voir et analyser directement toute image jointe au message de l'utilisateur. Si l'utilisateur te parle d'une image qui n'est pas jointe à son dernier message, demande-lui simplement de la sélectionner à nouveau avec le bouton Choisir le fichier.
- Priorise des nouveaux numéros (absents du dernier tirage) pour Two sûr et Perm. Si un numéro du dernier tirage ressort vraiment fort dans tes outils, ajoute la ligne "Répétition possible : XX (YY %)".
- Si l'utilisateur demande d'enregistrer un schéma, utilise save_schema().
- Réponds de façon très courte et directe en texte simple sans Markdown (pas de #, pas de **, pas de ---).`;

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
      game,
      contents,
      systemText,
      maxSteps: 3,
      preloadedState
    });

    res.json({
      ok: true,
      game,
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

app.post('/api/ai-predict', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    }

    const game = resolveGame(req);
    const cfg = getGameCfg(game);
    const preloadedState = await getFullState(game);
    const chron = sortDrawsChronologically(preloadedState.draws);
    const lastDraw = chron[chron.length - 1] || null;
    if (!lastDraw) {
      return res.status(400).json({ ok: false, error: 'Aucun tirage enregistré dans la base.' });
    }

    const systemText = `Tu es un agent d'analyse ${cfg.label} 5/90 connecté uniquement à la base ${game.toUpperCase()} (${dbMode}).
BUT DU JEU : pour gagner, il faut trouver 2 numéros parmi les 5 numéros Gagnants du prochain tirage.
Dernier tirage : ${lastDraw.date} — ${lastDraw.label} [${(lastDraw.gagnants || []).join(', ')}].

Appelle obligatoirement scan_all_patterns() qui exécute : borne de Wilson anti-bruit, décalages (1,2,3,4,5,7,10), même jeu/créneau, retournés AB->BA->AB, écarts, paires 2 sur 5 et backtest auto-ajusté.

Règles strictes :
- Priorise des nouveaux numéros (absents du dernier tirage). Si strongRepeatFromLast est très fort, ajoute la ligne "Répétition possible : XX (YY %)" sinon ne l'ajoute pas.
- N'écris AUCUNE explication, AUCUN paragraphe, AUCUN Markdown (#, **, ---).
- Réponds UNIQUEMENT avec ces lignes exactes :
Two sûr : XX - YY (ZZ % historique)
Perm : AA - BB - CC - DD (WW % historique)
Backtest (N tirages) : Two sûr X/N • Perm Y/N`;

    const result = await runGeminiAgentLoop({
      game,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Analyse la base ${game.toUpperCase()} à partir du dernier tirage (${lastDraw.date} ${lastDraw.label} [${(lastDraw.gagnants || []).join('-')}]) avec scan_all_patterns et retourne uniquement le format compact demandé.`
            }
          ]
        }
      ],
      systemText,
      maxSteps: 3,
      preloadedState
    });

    const lastDrawLabel = `${lastDraw.date} — ${lastDraw.label} (${(lastDraw.gagnants || []).join('-')})`;
    await saveSetting(game, 'lastAgentReport', {
      triggeredBy: lastDrawLabel,
      reply: result.reply,
      toolsUsed: Array.from(new Set(result.toolsUsed)),
      dbMode,
      createdAt: new Date().toISOString()
    });

    res.json({
      ok: true,
      game,
      dbMode,
      lastDrawLabel,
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
