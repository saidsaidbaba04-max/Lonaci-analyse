try { require('dotenv').config(); } catch (_) {}
const express = require('express');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const mongoose = require('mongoose');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = (process.env.ADMIN_PIN || '1234').trim();
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
const SELF_PING_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || 'https://lonaci-analyse.onrender.com').replace(/\/+$/, '');
const SELF_PING_INTERVAL_MS = 5 * 60 * 1000;

const DATA_DIR = path.join(__dirname, 'data');
const TWO_SUR_SCHEMA_VERSION = 12;
const STRATEGY_RANKING_VERSION = 2;
const MIN_TRIGGER_PAWNS_PLAYED = 2;
const SCAN_LAGS = [1, 2, 3, 4, 5, 7, 10];
const SEQ_STEPS = [1, -1, 10, -10];

const STRATEGY_LOOKBACKS = {
  lonaci: [
    { v: 10, label: '10 tirages (~1 jour)' },
    { v: 20, label: '20 tirages (~2 jours)' },
    { v: 30, label: '30 tirages (~3 jours)' },
    { v: 50, label: '50 tirages (~5 jours)' },
    { v: 70, label: '70 tirages (~7 jours)' },
    { v: 100, label: '100 tirages (~10 jours)' }
  ],
  ghana: [
    { v: 3, label: '3 jours avant' },
    { v: 5, label: '5 jours avant' },
    { v: 7, label: '7 jours avant' },
    { v: 10, label: '10 jours avant' },
    { v: 14, label: '14 jours avant' },
    { v: 20, label: '20 jours avant' },
    { v: 30, label: '30 jours avant' }
  ]
};

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const drawSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true, index: true },
  date: { type: String, required: true, index: true },
  slot: { type: Number, default: 1 },
  label: { type: String, required: true },
  gagnants: { type: [Number], required: true },
  machine: { type: [Number], default: [] },
  createdAt: { type: Date, default: Date.now }
}, { _id: false });

const schemaRuleSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true, index: true },
  title: { type: String, required: true },
  triggers: { type: [Number], default: [] },
  targets: { type: [Number], default: [] },
  createdAt: { type: Date, default: Date.now }
}, { _id: false });

const settingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, index: true },
  value: { type: mongoose.Schema.Types.Mixed, default: {} },
  updatedAt: { type: Date, default: Date.now }
}, { _id: false });

const GAMES = {
  lonaci: {
    key: 'lonaci', label: "Loto Lonaci (Côte d'Ivoire)", defaultPronoTitle: 'Pronostic Yann jeux 10h',
    DrawModel: mongoose.models.Draw || mongoose.model('Draw', drawSchema, 'draws'),
    SchemaModel: mongoose.models.SchemaRule || mongoose.model('SchemaRule', schemaRuleSchema, 'schemas'),
    SettingModel: mongoose.models.Setting || mongoose.model('Setting', settingSchema, 'settings'),
    dbFile: path.join(DATA_DIR, 'lotopro_db.json'),
    twoSurFile: path.join(DATA_DIR, 'two_sur_patterns.json'),
    rankingFile: path.join(DATA_DIR, 'two_sur_strategy_ranking_lonaci.json')
  },
  ghana: {
    key: 'ghana', label: 'Loto Ghana', defaultPronoTitle: 'Pronostic Ghana 5/90',
    DrawModel: mongoose.models.DrawGhana || mongoose.model('DrawGhana', drawSchema, 'draws_ghana'),
    SchemaModel: mongoose.models.SchemaRuleGhana || mongoose.model('SchemaRuleGhana', schemaRuleSchema, 'schemas_ghana'),
    SettingModel: mongoose.models.SettingGhana || mongoose.model('SettingGhana', settingSchema, 'settings_ghana'),
    dbFile: path.join(DATA_DIR, 'lotopro_ghana_db.json'),
    twoSurFile: path.join(DATA_DIR, 'two_sur_patterns_ghana.json'),
    rankingFile: path.join(DATA_DIR, 'two_sur_strategy_ranking_ghana.json')
  }
};

const resolveGame = req => String((req.query && req.query.game) || (req.body && req.body.game) || (req.headers && req.headers['x-game']) || 'lonaci').trim().toLowerCase() === 'ghana' ? 'ghana' : 'lonaci';
const getGameCfg = game => game === 'ghana' ? GAMES.ghana : GAMES.lonaci;
const defaultLookbackFor = game => game === 'ghana' ? 10 : 30;
const sanitizeLookback = (val, game = 'lonaci') => {
  const max = game === 'ghana' ? 30 : 100, def = defaultLookbackFor(game), n = Math.round(Number(val));
  return Number.isFinite(n) ? Math.max(2, Math.min(max, n)) : def;
};

let dbMode = 'local-json', lastDbError = null;
const todayISO = () => new Date().toISOString().slice(0, 10);
const normalizeDateStr = (d, fb = todayISO()) => { const s = String(d || '').trim(); if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s; const f = String(fb || '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(f) ? f : todayISO(); };
const cleanFiveNums = arr => { if (!Array.isArray(arr)) return []; const out = []; for (const item of arr) { const n = Number(item); if (Number.isInteger(n) && n >= 1 && n <= 90 && !out.includes(n)) out.push(n); if (out.length === 5) break; } return out; };
const cleanNumList = (arr, maxLen = 8) => { if (!Array.isArray(arr)) return []; const out = []; for (const item of arr) { const n = Number(item); if (Number.isInteger(n) && n >= 1 && n <= 90 && !out.includes(n)) out.push(n); if (out.length >= maxLen) break; } return out; };
const pad2 = n => String(n).padStart(2, '0');
const normalizeLabelKey = l => String(l || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const reverseNumber = n => { const s = pad2(n), r = parseInt(s[1] + s[0], 10); return (!Number.isInteger(r) || r < 1 || r > 90 || r === n) ? null : r; };
const wilsonScorePercent = (hits, total, z = 1.64) => { if (!total || total <= 0 || hits <= 0) return 0; const p = hits / total, z2 = z * z, d = 1 + z2 / total, c = p + z2 / (2 * total), m = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total); return Math.max(0, Math.round(((c - m) / d) * 1000) / 10); };
const drawUniqueKey = (d, game = 'lonaci', fb = todayISO()) => { const dt = normalizeDateStr(d.date, fb); return game === 'ghana' ? dt : `${dt}__${cleanFiveNums(d.gagnants).slice().sort((a, b) => a - b).join('-')}`; };
const hasMachineNumbers = d => cleanFiveNums(d && d.machine).length > 0;
const pickPreferredDraw = (a, b) => { const aM = hasMachineNumbers(a), bM = hasMachineNumbers(b); if (bM && !aM) return b; if (aM && !bM) return a; return (b && b.createdAt ? new Date(b.createdAt).getTime() : 0) >= (a && a.createdAt ? new Date(a.createdAt).getTime() : 0) ? b : a; };
const sortDrawsChronologically = draws => [...(draws || [])].sort((a, b) => a.date !== b.date ? String(a.date).localeCompare(String(b.date)) : Number(a.slot || 0) - Number(b.slot || 0));
const cleanPlainText = str => String(str || '').replace(/\*\*/g, '').replace(/^#{1,6}\s*/gm, '').replace(/^-{3,}$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
const formatPotoLabel = (pos1Based, src) => {
  const ord = pos1Based === 1 ? '1er poto' : `${pos1Based}e poto`;
  return src === 'Machine' ? `${ord} machine` : ord;
};
const diffDaysISO = (a, b) => {
  const da = Date.parse(`${String(a || '').slice(0, 10)}T00:00:00Z`);
  const db = Date.parse(`${String(b || '').slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(da) || !Number.isFinite(db)) return 999;
  return Math.round((db - da) / 86400000);
};

function defaultState(game = 'lonaci') {
  const cfg = getGameCfg(game);
  return { draws: [], schemas: [], dailyProno: { title: cfg.defaultPronoTitle, date: todayISO(), slotLabel: game === 'ghana' ? 'Tirage 19h' : 'Jeu 10h', twoSur: '', perm: '', note: '' }, lastAgentReport: null };
}
function ensureLocalDb(game = 'lonaci') { const cfg = getGameCfg(game); if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); if (!fs.existsSync(cfg.dbFile)) fs.writeFileSync(cfg.dbFile, JSON.stringify(defaultState(game), null, 2), 'utf8'); }
function readLocalDb(game = 'lonaci') {
  const cfg = getGameCfg(game); ensureLocalDb(game);
  try {
    const raw = JSON.parse(fs.readFileSync(cfg.dbFile, 'utf8')), def = defaultState(game);
    return { draws: Array.isArray(raw.draws) ? raw.draws : [], schemas: Array.isArray(raw.schemas) ? raw.schemas : [], dailyProno: raw.dailyProno && typeof raw.dailyProno === 'object' ? { ...def.dailyProno, ...raw.dailyProno } : def.dailyProno, lastAgentReport: raw.lastAgentReport || null };
  } catch (_) { const def = defaultState(game); fs.writeFileSync(cfg.dbFile, JSON.stringify(def, null, 2), 'utf8'); return def; }
}
function writeLocalDb(game, data) { const cfg = getGameCfg(game); ensureLocalDb(game); fs.writeFileSync(cfg.dbFile, JSON.stringify(data, null, 2), 'utf8'); }

async function saveSetting(game, key, value) {
  const cfg = getGameCfg(game);
  if (dbMode === 'mongodb') await cfg.SettingModel.findOneAndUpdate({ key }, { $set: { value, updatedAt: new Date() } }, { upsert: true, new: true });
  else { const local = readLocalDb(game); local[key] = value; writeLocalDb(game, local); }
}

async function getFullState(game = 'lonaci') {
  const cfg = getGameCfg(game);
  if (dbMode === 'mongodb') {
    const [draws, schemas, pronoDoc, reportDoc] = await Promise.all([
      cfg.DrawModel.find({}).lean(), cfg.SchemaModel.find({}).lean(),
      cfg.SettingModel.findOne({ key: 'dailyProno' }).lean(), cfg.SettingModel.findOne({ key: 'lastAgentReport' }).lean()
    ]);
    const def = defaultState(game);
    return { draws, schemas, dailyProno: pronoDoc && pronoDoc.value ? { ...def.dailyProno, ...pronoDoc.value } : def.dailyProno, lastAgentReport: reportDoc && reportDoc.value ? reportDoc.value : null };
  }
  return readLocalDb(game);
}

async function getSavedLookback(game = 'lonaci') {
  const cfg = getGameCfg(game);
  try {
    if (dbMode === 'mongodb') {
      const doc = await cfg.SettingModel.findOne({ key: 'twoSurPatterns' }).lean();
      if (doc && doc.value && doc.value.lookback) return sanitizeLookback(doc.value.lookback, game);
    } else if (fs.existsSync(cfg.twoSurFile)) {
      const raw = JSON.parse(fs.readFileSync(cfg.twoSurFile, 'utf8'));
      if (raw && raw.lookback) return sanitizeLookback(raw.lookback, game);
    }
  } catch (_) {}
  return defaultLookbackFor(game);
}

async function cleanupDuplicateDraws(game = 'lonaci') {
  const cfg = getGameCfg(game), full = await getFullState(game), totalBefore = full.draws.length, groups = new Map();
  for (const d of full.draws) { const k = drawUniqueKey(d, game); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(d); }
  const kept = [], idsToDelete = [];
  for (const arr of groups.values()) {
    if (arr.length === 1) { kept.push(arr[0]); continue; }
    let best = arr[0]; for (let i = 1; i < arr.length; i++) best = pickPreferredDraw(best, arr[i]);
    kept.push(best); for (const item of arr) if (String(item.id) !== String(best.id)) idsToDelete.push(item.id);
  }
  if (idsToDelete.length > 0) {
    if (dbMode === 'mongodb') await cfg.DrawModel.deleteMany({ id: { $in: idsToDelete } });
    else { full.draws = kept; writeLocalDb(game, full); }
    await refreshAndPersistTwoSurPatterns(game, 2, null).catch(() => {});
    await refreshAndPersistStrategyRanking(game).catch(() => {});
  }
  return { removedCount: idsToDelete.length, totalBefore, totalAfter: kept.length, draws: kept };
}

async function initDatabase() {
  if (!MONGODB_URI) { dbMode = 'local-json'; ensureLocalDb('lonaci'); ensureLocalDb('ghana'); }
  else {
    try { await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 12000, socketTimeoutMS: 20000 }); dbMode = 'mongodb'; lastDbError = null; console.log('Connecté à MongoDB Atlas (Lonaci & Ghana séparés)'); }
    catch (err) { dbMode = 'local-json'; lastDbError = err.message || String(err); console.error('Erreur MongoDB Atlas, bascule JSON :', lastDbError); ensureLocalDb('lonaci'); ensureLocalDb('ghana'); }
  }
  for (const g of ['lonaci', 'ghana']) { try { await cleanupDuplicateDraws(g); } catch (_) {} }
}

const requireAdminPin = (req, res, next) => (String(req.headers['x-admin-pin'] || '').trim() === ADMIN_PIN) ? next() : res.status(401).json({ ok: false, error: 'PIN Admin invalide ou manquant.' });

const WEIGHT_PROFILES = {
  balanced: { name: 'equilibre', lag: 1.0, sameGame: 1.15, reversal: 1.2, gap: 0.45, pairAfterLast: 0.45, pairGlobal: 0.25 },
  pairsFirst: { name: 'paires', lag: 0.9, sameGame: 1.1, reversal: 1.0, gap: 0.35, pairAfterLast: 0.8, pairGlobal: 0.45 },
  reversalsFirst: { name: 'retournes', lag: 1.05, sameGame: 1.0, reversal: 2.1, gap: 0.5, pairAfterLast: 0.4, pairGlobal: 0.2 }
};

function computeFollowersData(chron, num, step = 1, topK = 10) {
  const counts = new Map(); let occurrences = 0;
  for (let i = 0; i < chron.length - step; i++) if ((chron[i].gagnants || []).includes(num)) { occurrences++; for (const nxt of (chron[i + step].gagnants || []).slice(0, 5)) counts.set(nxt, (counts.get(nxt) || 0) + 1); }
  return { number: num, step, occurrences, topFollowers: Array.from(counts.entries()).map(([n, count]) => ({ num: n, count, ratePercent: occurrences > 0 ? Math.round((count / occurrences) * 100) : 0, wilsonPercent: wilsonScorePercent(count, occurrences) })).sort((a, b) => b.wilsonPercent - a.wilsonPercent || b.count - a.count || a.num - b.num).slice(0, topK) };
}
function computeSameGameFollowers(chron, key, triggers, topK = 6) {
  if (!key) return { gameKey: '', occurrences: 0, topFollowers: [] };
  const sameDraws = chron.filter(d => normalizeLabelKey(d.label) === key), counts = new Map(); let occurrences = 0;
  for (let i = 0; i < sameDraws.length - 1; i++) { if (!triggers.some(t => (sameDraws[i].gagnants || []).slice(0, 5).includes(t))) continue; occurrences++; for (const nxt of (sameDraws[i + 1].gagnants || []).slice(0, 5)) counts.set(nxt, (counts.get(nxt) || 0) + 1); }
  return { gameKey: key, sampleSize: sameDraws.length, occurrences, topFollowers: Array.from(counts.entries()).map(([num, count]) => ({ num, count, ratePercent: occurrences > 0 ? Math.round((count / occurrences) * 100) : 0, wilsonPercent: wilsonScorePercent(count, occurrences) })).sort((a, b) => b.wilsonPercent - a.wilsonPercent || b.count - a.count).slice(0, topK) };
}
function computeGapStats(chron) {
  const lastSeen = new Int32Array(91).fill(-1), totalGaps = new Float64Array(91), gapCounts = new Int32Array(91), n = chron.length;
  for (let i = 0; i < n; i++) for (const num of (chron[i].gagnants || []).slice(0, 5)) { if (num < 1 || num > 90) continue; if (lastSeen[num] !== -1) { totalGaps[num] += (i - lastSeen[num]); gapCounts[num]++; } lastSeen[num] = i; }
  const stats = {}; for (let num = 1; num <= 90; num++) { const cg = lastSeen[num] === -1 ? n : (n - 1 - lastSeen[num]), ag = gapCounts[num] > 0 ? totalGaps[num] / gapCounts[num] : 18; stats[num] = { currentGap: cg, avgGap: Math.round(ag * 10) / 10, ratio: ag > 0 ? Math.round((cg / ag) * 100) / 100 : 1 }; } return stats;
}
function analyzeConsecutiveReversals(chron) {
  const n = chron.length; let totalMirrorChains = 0, totalReturned3rd = 0; const byNumber = {}, activeSignals = [];
  for (let i = 0; i < n - 2; i++) { const d1 = (chron[i].gagnants || []).slice(0, 5), d2 = (chron[i + 1].gagnants || []).slice(0, 5), d3 = (chron[i + 2].gagnants || []).slice(0, 5); for (const num of d1) { const rev = reverseNumber(num); if (rev && d2.includes(rev)) { totalMirrorChains++; const ret = d3.includes(num); if (ret) totalReturned3rd++; byNumber[num] = byNumber[num] || { total: 0, hits: 0 }; byNumber[num].total++; if (ret) byNumber[num].hits++; } } }
  const globalReturnRate = totalMirrorChains > 0 ? Math.round((totalReturned3rd / totalMirrorChains) * 100) : 0, globalWilson = wilsonScorePercent(totalReturned3rd, totalMirrorChains);
  if (n >= 2) { const prev = (chron[n - 2].gagnants || []).slice(0, 5), last = (chron[n - 1].gagnants || []).slice(0, 5); for (const num of prev) { const rev = reverseNumber(num); if (rev && last.includes(rev)) { const stat = byNumber[num] || { total: 0, hits: 0 }; activeSignals.push({ sequence: `${pad2(num)} -> ${pad2(rev)}`, anticipated: num, numberHits: stat.hits, numberTotal: stat.total, ratePercent: stat.total > 0 ? Math.round((stat.hits / stat.total) * 100) : globalReturnRate, wilsonPercent: stat.total >= 2 ? wilsonScorePercent(stat.hits, stat.total) : globalWilson }); } } }
  return { totalMirrorChains, totalReturned3rd, globalReturnRatePercent: globalReturnRate, globalWilsonPercent: globalWilson, activeSignals };
}
function verifyPairTogether(chron, pair, triggers = [], step = 1) {
  const cp = cleanNumList(pair, 2); if (cp.length !== 2) return { error: 'Il faut exactement 2 numéros.' };
  const [a, b] = cp, ct = cleanNumList(triggers, 8); let total = 0, bothHits = 0, anyHits = 0;
  if (!ct.length) { total = chron.length; for (const d of chron) { const g = (d.gagnants || []).slice(0, 5), hA = g.includes(a), hB = g.includes(b); if (hA && hB) bothHits++; if (hA || hB) anyHits++; } }
  else for (let i = 0; i < chron.length - step; i++) { if (!ct.some(t => (chron[i].gagnants || []).slice(0, 5).includes(t))) continue; total++; const gN = (chron[i + step].gagnants || []).slice(0, 5), hA = gN.includes(a), hB = gN.includes(b); if (hA && hB) bothHits++; if (hA || hB) anyHits++; }
  return { pair: [a, b], triggers: ct, step, total, bothHits, bothRatePercent: total > 0 ? Math.round((bothHits / total) * 100) : 0, bothWilsonPercent: wilsonScorePercent(bothHits, total), anyHits, anyRatePercent: total > 0 ? Math.round((anyHits / total) * 100) : 0 };
}
function scoreCandidatesWithProfile(chron, profile) {
  const totalDraws = chron.length, lastDraw = chron[totalDraws - 1], lastNums = new Set((lastDraw.gagnants || []).slice(0, 5)), scores = new Map(), signalCounts = new Map();
  const addScore = (n, w) => { if (n < 1 || n > 90 || !Number.isFinite(w) || w <= 0) return; scores.set(n, (scores.get(n) || 0) + w); signalCounts.set(n, (signalCounts.get(n) || 0) + 1); };
  const lagWeights = { 1: 1.4, 2: 1.15, 3: 1.1, 4: 0.95, 5: 1.0, 7: 0.85, 10: 1.0 };
  for (const lag of SCAN_LAGS) { if (totalDraws <= lag) continue; const lw = (lagWeights[lag] || 0.9) * profile.lag; for (const t of (chron[totalDraws - lag].gagnants || []).slice(0, 5)) { const s = computeFollowersData(chron, t, lag, 6); if (s.occurrences < 2) continue; for (const f of s.topFollowers) if (f.count >= 2) addScore(f.num, (f.wilsonPercent / 100) * Math.min(f.count, 6) * lw); } }
  const sameGame = computeSameGameFollowers(chron, normalizeLabelKey(lastDraw.label), [...lastNums], 6); if (sameGame.occurrences >= 2) for (const f of sameGame.topFollowers) if (f.count >= 2) addScore(f.num, (f.wilsonPercent / 100) * Math.min(f.count, 5) * profile.sameGame);
  const reversals = analyzeConsecutiveReversals(chron); for (const sig of reversals.activeSignals) addScore(sig.anticipated, (0.9 + sig.wilsonPercent / 100) * profile.reversal);
  const gapStats = computeGapStats(chron); for (let num = 1; num <= 90; num++) { const gs = gapStats[num]; if (gs.ratio >= 1.1 && gs.ratio <= 2.6) addScore(num, Math.min(gs.ratio - 0.8, 1.5) * profile.gap); }
  const rankedAll = Array.from(scores.entries()).map(([num, score]) => ({ num, score: Math.round(score * 100) / 100, signals: signalCounts.get(num) || 0, gap: gapStats[num] ? gapStats[num].currentGap : 0, gapRatio: gapStats[num] ? gapStats[num].ratio : 1, isRepeatFromLast: lastNums.has(num) })).sort((a, b) => b.score - a.score || b.signals - a.signals);
  const rankedNew = rankedAll.filter(x => !x.isRepeatFromLast), topPool = (rankedNew.length >= 6 ? rankedNew : rankedAll).slice(0, 8), topRepeat = rankedAll.find(x => x.isRepeatFromLast) || null, pairCandidates = [];
  for (let i = 0; i < topPool.length; i++) for (let j = i + 1; j < topPool.length; j++) {
    const a = topPool[i].num, b = topPool[j].num, gp = verifyPairTogether(chron, [a, b], [], 1), ap = verifyPairTogether(chron, [a, b], [...lastNums], 1);
    pairCandidates.push({ pair: [a, b], globalBothHits: gp.bothHits, globalTotal: gp.total, globalBothRatePercent: gp.bothRatePercent, afterLastBothHits: ap.bothHits, afterLastTotal: ap.total, afterLastBothRatePercent: ap.bothRatePercent, afterLastWilsonPercent: ap.bothWilsonPercent, afterLastAnyRatePercent: ap.anyRatePercent, score: Math.round(((topPool[i].score + topPool[j].score) * 0.45 + ap.bothWilsonPercent * profile.pairAfterLast + gp.bothWilsonPercent * profile.pairGlobal + ap.anyRatePercent * 0.08) * 100) / 100 });
  }
  pairCandidates.sort((a, b) => b.score - a.score || b.afterLastWilsonPercent - a.afterLastWilsonPercent);
  const bestPair = pairCandidates[0] || null, bestPerm = topPool.slice(0, 4).map(x => x.num); let permTotal = 0, permHits2Plus = 0, permHitsAny = 0;
  for (let i = 0; i < chron.length - 1; i++) { if (!(chron[i].gagnants || []).slice(0, 5).some(t => lastNums.has(t))) continue; permTotal++; const c = bestPerm.filter(t => (chron[i + 1].gagnants || []).slice(0, 5).includes(t)).length; if (c >= 1) permHitsAny++; if (c >= 2) permHits2Plus++; }
  return { lastDraw: { date: lastDraw.date, label: lastDraw.label, gagnants: lastDraw.gagnants }, sameGame, reversals, rankedNew: rankedNew.slice(0, 8), strongRepeatFromLast: topRepeat && topRepeat.score >= ((rankedNew[0] && rankedNew[0].score) || 0) * 0.85 ? topRepeat : null, bestPair, topPairs: pairCandidates.slice(0, 5), bestPerm, permHits2Plus, permTotal, perm2PlusRatePercent: permTotal > 0 ? Math.round((permHits2Plus / permTotal) * 100) : 0, perm2PlusWilsonPercent: wilsonScorePercent(permHits2Plus, permTotal), permAnyRatePercent: permTotal > 0 ? Math.round((permHitsAny / permTotal) * 100) : 0 };
}
function runWalkForwardBacktest(chron, maxWindow = 25) {
  const n = chron.length; if (n < 18) return { testedDraws: 0, bestProfileKey: 'balanced', bestProfileName: 'equilibre', note: 'Pas assez de tirages (min 18).' };
  const w = Math.min(maxWindow, n - 12), sIdx = n - w, results = {};
  for (const [k, p] of Object.entries(WEIGHT_PROFILES)) {
    let t2 = 0, t1 = 0, p2 = 0, p1 = 0;
    for (let t = sIdx; t < n; t++) { const act = (chron[t].gagnants || []).slice(0, 5), pr = scoreCandidatesWithProfile(chron.slice(0, t), p); if (pr.bestPair) { const h = pr.bestPair.pair.filter(x => act.includes(x)).length; if (h >= 2) t2++; if (h >= 1) t1++; } const hp = (pr.bestPerm || []).filter(x => act.includes(x)).length; if (hp >= 2) p2++; if (hp >= 1) p1++; }
    results[k] = { profileKey: k, profileName: p.name, testedDraws: w, twoSurExact2: t2, twoSurExact2RatePercent: Math.round((t2 / w) * 100), twoSurAtLeast1: t1, perm2Plus: p2, perm2PlusRatePercent: Math.round((p2 / w) * 100), permAtLeast1: p1, totalScore: Math.round((t2 * 5 + p2 * 3 + t1 * 0.5 + p1 * 0.25) * 100) / 100 };
  }
  const best = Object.values(results).sort((a, b) => b.totalScore - a.totalScore)[0];
  return { testedDraws: w, bestProfileKey: best.profileKey, bestProfileName: best.profileName, bestSummary: best, allProfiles: results };
}
function scanAllPatterns(chron) {
  if (chron.length < 2) return { error: 'Pas assez de tirages dans la base.' };
  const bt = runWalkForwardBacktest(chron, 25), prof = WEIGHT_PROFILES[bt.bestProfileKey] || WEIGHT_PROFILES.balanced;
  return { totalDraws: chron.length, activeProfile: prof.name, backtest: { testedDraws: bt.testedDraws, bestProfileName: bt.bestProfileName, twoSurExact2: bt.bestSummary ? bt.bestSummary.twoSurExact2 : 0, twoSurExact2RatePercent: bt.bestSummary ? bt.bestSummary.twoSurExact2RatePercent : 0, perm2Plus: bt.bestSummary ? bt.bestSummary.perm2Plus : 0, perm2PlusRatePercent: bt.bestSummary ? bt.bestSummary.perm2PlusRatePercent : 0 }, ...scoreCandidatesWithProfile(chron, prof) };
}

const drawContainsWithSource = (d, num, src) => d ? (src === 'Machine' ? cleanFiveNums(d.machine).includes(num) : cleanFiveNums(d.gagnants).includes(num)) : false;
const getNumAtPos = (d, src, pos) => {
  if (!d) return 0;
  const arr = src === 'Machine' ? cleanFiveNums(d.machine) : cleanFiveNums(d.gagnants);
  const v = arr[pos];
  return Number.isInteger(v) && v >= 1 && v <= 90 ? v : 0;
};

function buildDisplacementPlans(chron, lookback, minHits = 2) {
  const n = chron.length;
  if (n < 3) return { displacementSingles: [], displacementPairs: [] };

  const hitCounts = new Map();
  for (let idx = 2; idx < n; idx++) {
    const winNums = cleanFiveNums(chron[idx].gagnants);
    if (!winNums.length) continue;
    const maxLag = Math.min(lookback, idx);
    for (const num of winNums) {
      const occs = [];
      for (let lag = maxLag; lag >= 1; lag--) {
        const prev = chron[idx - lag];
        const g = cleanFiveNums(prev.gagnants);
        const m = cleanFiveNums(prev.machine);
        for (let p = 0; p < g.length; p++) if (g[p] === num) occs.push({ lag, src: 'Gagnant', pos: p });
        for (let p = 0; p < m.length; p++) if (m[p] === num) occs.push({ lag, src: 'Machine', pos: p });
      }
      if (occs.length < 2) continue;
      for (let a = 0; a < occs.length; a++) {
        for (let b = a + 1; b < occs.length; b++) {
          if (occs[a].lag <= occs[b].lag) continue;
          const key = `${occs[a].lag}_${occs[a].src}_${occs[a].pos}__${occs[b].lag}_${occs[b].src}_${occs[b].pos}`;
          hitCounts.set(key, (hitCounts.get(key) || 0) + 1);
        }
      }
    }
  }

  const activeSingles = [];
  for (const [key, approxHits] of hitCounts.entries()) {
    if (approxHits < minHits) continue;
    const [p1, p2] = key.split('__');
    const [lag1S, src1, pos1S] = p1.split('_');
    const [lag2S, src2, pos2S] = p2.split('_');
    const lag1 = Number(lag1S), pos1 = Number(pos1S), lag2 = Number(lag2S), pos2 = Number(pos2S);
    if (n < lag1 || n < lag2) continue;
    const x1 = getNumAtPos(chron[n - lag1], src1, pos1);
    const x2 = getNumAtPos(chron[n - lag2], src2, pos2);
    if (!x1 || x1 !== x2) continue;

    let realTriggeredCount = 0, realHits = 0;
    const hitDates = [], missedDates = [];
    for (let idx = lag1; idx < n; idx++) {
      const h1 = getNumAtPos(chron[idx - lag1], src1, pos1);
      const h2 = getNumAtPos(chron[idx - lag2], src2, pos2);
      if (!h1 || h1 !== h2) continue;
      realTriggeredCount++;
      const g = cleanFiveNums(chron[idx].gagnants);
      const rec = { num: h1, date: chron[idx].date, slot: chron[idx].slot || 0, label: chron[idx].label || 'Tirage', gagnants: g, machine: cleanFiveNums(chron[idx].machine) };
      if (g.includes(h1)) { realHits++; hitDates.push(rec); }
      else missedDates.push(rec);
    }
    if (realHits < minHits) continue;
    hitDates.sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.slot - a.slot);
    missedDates.sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.slot - a.slot);
    const d1 = chron[n - lag1], d2 = chron[n - lag2];
    const poto1 = formatPotoLabel(pos1 + 1, src1);
    const poto2 = formatPotoLabel(pos2 + 1, src2);
    activeSingles.push({
      key,
      num: x1,
      lag1, src1, pos1: pos1 + 1, poto1,
      lag2, src2, pos2: pos2 + 1, poto2,
      sameSource: src1 === src2,
      formula: `J-${lag1} ${poto1} → J-${lag2} ${poto2} → Jour J`,
      currentTrace: `${pad2(x1)} en ${poto1} le ${d1.date} • ${d1.label || 'Tirage'} → ${poto2} le ${d2.date} • ${d2.label || 'Tirage'} → attendu au Jour J`,
      realHits,
      realTriggeredCount,
      realSuccessRatePercent: realTriggeredCount > 0 ? Math.round((realHits / realTriggeredCount) * 100) : 100,
      hitDates: hitDates.slice(0, 15),
      missedDates: missedDates.slice(0, 15)
    });
  }

  const confluenceByNum = new Map();
  for (const s of activeSingles) confluenceByNum.set(s.num, (confluenceByNum.get(s.num) || 0) + 1);
  for (const s of activeSingles) s.confluenceCount = confluenceByNum.get(s.num) || 1;

  activeSingles.sort((a, b) => b.confluenceCount - a.confluenceCount || b.realSuccessRatePercent - a.realSuccessRatePercent || b.realHits - a.realHits || a.lag1 - b.lag1);
  const topSingles = activeSingles.slice(0, 60);

  const pairMap = new Map();
  for (let i = 0; i < Math.min(topSingles.length, 30); i++) {
    for (let j = i + 1; j < Math.min(topSingles.length, 30); j++) {
      const a = topSingles[i], b = topSingles[j];
      if (a.num === b.num) continue;
      const [first, second] = a.num < b.num ? [a, b] : [b, a];
      const pairKey = `${pad2(first.num)}-${pad2(second.num)}`;
      if (pairMap.has(pairKey)) continue;

      const maxLag = Math.max(first.lag1, second.lag1);
      let realTriggeredCount = 0, realHits = 0;
      const hitDates = [], missedDates = [];
      for (let idx = maxLag; idx < n; idx++) {
        const ax1 = getNumAtPos(chron[idx - first.lag1], first.src1, first.pos1 - 1);
        const ax2 = getNumAtPos(chron[idx - first.lag2], first.src2, first.pos2 - 1);
        const bx1 = getNumAtPos(chron[idx - second.lag1], second.src1, second.pos1 - 1);
        const bx2 = getNumAtPos(chron[idx - second.lag2], second.src2, second.pos2 - 1);
        if (!ax1 || ax1 !== ax2 || !bx1 || bx1 !== bx2 || ax1 === bx1) continue;
        realTriggeredCount++;
        const g = cleanFiveNums(chron[idx].gagnants);
        const [pA, pB] = ax1 < bx1 ? [ax1, bx1] : [bx1, ax1];
        const rec = { pair: `${pad2(pA)}-${pad2(pB)}`, date: chron[idx].date, slot: chron[idx].slot || 0, label: chron[idx].label || 'Tirage', gagnants: g, machine: cleanFiveNums(chron[idx].machine) };
        if (g.includes(ax1) && g.includes(bx1)) { realHits++; hitDates.push(rec); }
        else missedDates.push(rec);
      }
      hitDates.sort((x, y) => String(y.date).localeCompare(String(x.date)) || y.slot - x.slot);
      missedDates.sort((x, y) => String(y.date).localeCompare(String(x.date)) || y.slot - x.slot);
      const minConfluence = Math.min(first.confluenceCount || 1, second.confluenceCount || 1);
      const totalConfluence = (first.confluenceCount || 1) + (second.confluenceCount || 1);
      const sameRhythm = (first.lag1 === second.lag1 && first.lag2 === second.lag2) || (first.src1 === second.src1 && first.src2 === second.src2);
      pairMap.set(pairKey, {
        pair: pairKey,
        x: first,
        y: second,
        minConfluence,
        totalConfluence,
        sameRhythm,
        realHits,
        realTriggeredCount,
        realSuccessRatePercent: realTriggeredCount > 0 ? Math.round((realHits / realTriggeredCount) * 100) : 0,
        combinedScore: (first.realSuccessRatePercent + second.realSuccessRatePercent) / 2 + (realHits * 20) + (totalConfluence * 8),
        hitDates: hitDates.slice(0, 10),
        missedDates: missedDates.slice(0, 10)
      });
    }
  }

  const displacementPairs = Array.from(pairMap.values()).sort((a, b) => b.realHits - a.realHits || b.minConfluence - a.minConfluence || b.combinedScore - a.combinedScore).slice(0, 40);
  return { displacementSingles: topSingles, displacementPairs };
}

function buildSchemaCrossTwoSurStats(chron) {
  const n = chron.length;
  const empty = { totalSchemaHits: 0, lastTrigger: null, topPotos: [], nextDrawPairs: [], tenDaysPairs: [] };
  if (n < 4) return empty;

  const extractG = d => cleanFiveNums(d.gagnants).map((num, idx) => ({ num, pos: idx + 1 }));
  const schemaHits = [];
  const potoCounts = new Map();
  let totalPotoEvents = 0;

  for (let idx = 2; idx < n; idx++) {
    const aItems = extractG(chron[idx - 2]);
    const bItems = extractG(chron[idx - 1]);
    const cItems = extractG(chron[idx]);
    const cMap = new Map(cItems.map(x => [x.num, x.pos]));
    const matchedEvents = [];

    for (const a of aItems) {
      for (const b of bItems) {
        const d = b.num - a.num;
        if (!SEQ_STEPS.includes(d)) continue;
        const cDir = b.num + d;
        const cFb = a.num - 2 * d;
        if (cDir >= 1 && cDir <= 90 && cDir !== a.num && cDir !== b.num && cMap.has(cDir)) {
          const p = cMap.get(cDir);
          matchedEvents.push({ mode: 'Suite directe', step: d, a: a.num, b: b.num, c: cDir, poto: formatPotoLabel(p, 'Gagnant') });
        }
        if (cFb >= 1 && cFb <= 90 && cFb !== a.num && cFb !== b.num && cMap.has(cFb)) {
          const p = cMap.get(cFb);
          matchedEvents.push({ mode: 'Faux bond', step: d, a: a.num, b: b.num, c: cFb, poto: formatPotoLabel(p, 'Gagnant') });
        }
      }
    }

    if (matchedEvents.length > 0) {
      const uniquePotos = new Set();
      matchedEvents.forEach(ev => uniquePotos.add(ev.poto));
      for (const pl of uniquePotos) {
        potoCounts.set(pl, (potoCounts.get(pl) || 0) + 1);
        totalPotoEvents++;
      }
      schemaHits.push({ idx, date: chron[idx].date, label: chron[idx].label || 'Tirage', events: matchedEvents.slice(0, 3) });
    }
  }

  const nextPairMap = new Map();
  const tenDaysPairMap = new Map();

  const recordPairsFromDraw = (map, targetDraw, triggerHit, extraMeta = '') => {
    const g = [...new Set(cleanFiveNums(targetDraw.gagnants))].sort((a, b) => a - b);
    const posByNum = new Map();
    cleanFiveNums(targetDraw.gagnants).forEach((num, pIdx) => posByNum.set(num, formatPotoLabel(pIdx + 1, 'Gagnant')));
    const m = cleanFiveNums(targetDraw.machine);
    for (let i = 0; i < g.length; i++) {
      for (let j = i + 1; j < g.length; j++) {
        const pair = `${pad2(g[i])}-${pad2(g[j])}`;
        if (!map.has(pair)) map.set(pair, { pair, count: 0, potoCounts: new Map(), dates: [] });
        const entry = map.get(pair);
        entry.count++;
        const p1 = posByNum.get(g[i]) || '';
        const p2 = posByNum.get(g[j]) || '';
        if (p1) entry.potoCounts.set(p1, (entry.potoCounts.get(p1) || 0) + 1);
        if (p2) entry.potoCounts.set(p2, (entry.potoCounts.get(p2) || 0) + 1);
        entry.dates.push({ pair, date: targetDraw.date, slot: targetDraw.slot || 0, label: targetDraw.label || 'Tirage', gagnants: g, machine: m, seqText: extraMeta || `Après schéma du ${triggerHit.date} • ${triggerHit.label}` });
      }
    }
  };

  for (const sh of schemaHits) {
    if (sh.idx + 1 < n) recordPairsFromDraw(nextPairMap, chron[sh.idx + 1], sh, `Suite au schéma du ${sh.date} (${sh.label})`);
    const seenPairForThisTrigger = new Set();
    for (let k = sh.idx + 1; k < n; k++) {
      const dd = diffDaysISO(sh.date, chron[k].date);
      if (dd > 10) break;
      const g = [...new Set(cleanFiveNums(chron[k].gagnants))].sort((a, b) => a - b);
      const m = cleanFiveNums(chron[k].machine);
      const posByNum = new Map();
      cleanFiveNums(chron[k].gagnants).forEach((num, pIdx) => posByNum.set(num, formatPotoLabel(pIdx + 1, 'Gagnant')));
      for (let i = 0; i < g.length; i++) {
        for (let j = i + 1; j < g.length; j++) {
          const pair = `${pad2(g[i])}-${pad2(g[j])}`;
          if (seenPairForThisTrigger.has(pair)) continue;
          seenPairForThisTrigger.add(pair);
          if (!tenDaysPairMap.has(pair)) tenDaysPairMap.set(pair, { pair, count: 0, potoCounts: new Map(), dates: [] });
          const entry = tenDaysPairMap.get(pair);
          entry.count++;
          const p1 = posByNum.get(g[i]) || '';
          const p2 = posByNum.get(g[j]) || '';
          if (p1) entry.potoCounts.set(p1, (entry.potoCounts.get(p1) || 0) + 1);
          if (p2) entry.potoCounts.set(p2, (entry.potoCounts.get(p2) || 0) + 1);
          entry.dates.push({ pair, date: chron[k].date, slot: chron[k].slot || 0, label: chron[k].label || 'Tirage', gagnants: g, machine: m, seqText: `Croisé ${dd === 0 ? 'le même jour' : `+${dd}j`} après schéma du ${sh.date}` });
        }
      }
    }
  }

  const finalizePairs = (map, limit) => Array.from(map.values())
    .filter(x => x.count >= 2)
    .sort((a, b) => b.count - a.count || String(b.dates[0]?.date || '').localeCompare(String(a.dates[0]?.date || '')))
    .slice(0, limit)
    .map(x => {
      const topP = Array.from(x.potoCounts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([label, cnt]) => `${label} (${cnt}x)`);
      x.dates.sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.slot - a.slot);
      return { pair: x.pair, count: x.count, topPotosLabel: topP.join(' • '), dates: x.dates.slice(0, 10) };
    });

  const topPotos = Array.from(potoCounts.entries())
    .map(([label, count]) => ({ label, count, percent: totalPotoEvents > 0 ? Math.round((count / totalPotoEvents) * 100) : 0 }))
    .sort((a, b) => b.count - a.count);

  const lastHit = schemaHits.length ? schemaHits[schemaHits.length - 1] : null;
  const lastTrigger = lastHit ? {
    date: lastHit.date,
    label: lastHit.label,
    isLastDraw: lastHit.idx === n - 1,
    seqText: lastHit.events.map(e => `${pad2(e.a)} → ${pad2(e.b)} → ${pad2(e.c)} (${e.mode} • ${e.poto})`).join(' | ')
  } : null;

  return { totalSchemaHits: schemaHits.length, lastTrigger, topPotos, nextDrawPairs: finalizePairs(nextPairMap, 15), tenDaysPairs: finalizePairs(tenDaysPairMap, 20) };
}

function getTriggerSetForIndex(chron, idx, lookback) {
  const out = new Set(), maxLag = Math.min(lookback, idx);
  for (let lag = 1; lag <= maxLag; lag++) {
    const prev = chron[idx - lag];
    for (const num of new Set(cleanFiveNums(prev.gagnants))) out.add(`${lag}__${num}__Gagnant`);
    for (const num of new Set(cleanFiveNums(prev.machine))) out.add(`${lag}__${num}__Machine`);
  }
  return out;
}

function buildTwoSurPatternsAndPlans(chron, minPairCount = 2, lookbackInput = null, game = 'lonaci') {
  const lookback = sanitizeLookback(lookbackInput, game), n = chron.length, pairIndices = new Map();
  for (let i = 0; i < n; i++) {
    const g = [...new Set(cleanFiveNums(chron[i].gagnants))].sort((a, b) => a - b);
    for (let a = 0; a < g.length; a++) for (let b = a + 1; b < g.length; b++) { const k = `${pad2(g[a])}-${pad2(g[b])}`; if (!pairIndices.has(k)) pairIndices.set(k, []); pairIndices.get(k).push(i); }
  }
  const playedPairs = [], patterns = [], activeMap = new Map();

  for (const [pairKey, idxs] of pairIndices.entries()) {
    if (idxs.length < minPairCount) continue;
    const [pairA, pairB] = pairKey.split('-').map(Number);
    const allPairDates = idxs.map(idx => ({ date: chron[idx].date, slot: chron[idx].slot || 0, label: chron[idx].label || 'Tirage', gagnants: cleanFiveNums(chron[idx].gagnants), machine: cleanFiveNums(chron[idx].machine) })).sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.slot - a.slot);
    playedPairs.push({ pair: pairKey, count: idxs.length, lastDate: allPairDates[0] ? allPairDates[0].date : '', lastLabel: allPairDates[0] ? allPairDates[0].label : '', dates: allPairDates });

    const validIdxs = idxs.filter(idx => idx >= 1).slice(-20);
    if (validIdxs.length < minPairCount) continue;
    const triggerSets = validIdxs.map(idx => getTriggerSetForIndex(chron, idx, lookback));
    const pairPlanMap = new Map();

    for (let a = 0; a < validIdxs.length; a++) for (let b = a + 1; b < validIdxs.length; b++) {
      const sharedKeys = [];
      for (const k of triggerSets[a]) if (triggerSets[b].has(k)) sharedKeys.push(k);
      if (sharedKeys.length < MIN_TRIGGER_PAWNS_PLAYED) continue;
      const triggers = sharedKeys.map(k => { const [lag, num, source] = k.split('__'); return { lag: Number(lag), num: Number(num), source }; }).sort((x, y) => y.lag - x.lag || (x.source === 'Gagnant' ? -1 : 1) || x.num - y.num).slice(0, 8);
      const sig = triggers.map(t => `${t.lag}_${t.num}_${t.source}`).join('|');
      if (pairPlanMap.has(sig)) continue;
      const matchIdxs = [];
      for (let c = 0; c < validIdxs.length; c++) if (triggers.every(t => triggerSets[c].has(`${t.lag}__${t.num}__${t.source}`))) matchIdxs.push(validIdxs[c]);
      if (matchIdxs.length < 2) continue;
      const planDates = matchIdxs.map(idx => ({ date: chron[idx].date, slot: chron[idx].slot || 0, label: chron[idx].label || 'Tirage', gagnants: cleanFiveNums(chron[idx].gagnants), machine: cleanFiveNums(chron[idx].machine) })).sort((x, y) => String(y.date).localeCompare(String(x.date)) || y.slot - x.slot);
      pairPlanMap.set(sig, { sig, triggers: triggers.map(t => ({ ...t, count: matchIdxs.length, total: matchIdxs.length, ratePercent: 100 })), matchIdxs, planDates, ratePercent: Math.round((matchIdxs.length / validIdxs.length) * 100), wilsonPercent: wilsonScorePercent(matchIdxs.length, validIdxs.length) });
    }

    const pairPlans = Array.from(pairPlanMap.values()).sort((a, b) => b.matchIdxs.length - a.matchIdxs.length || b.triggers.length - a.triggers.length || String(b.planDates[0]?.date || '').localeCompare(String(a.planDates[0]?.date || '')));
    pairPlans.forEach((plan, pIdx) => {
      const planNumber = pIdx + 1, planLabel = `Plan #${planNumber}`;
      const maxLag = Math.max(...plan.triggers.map(t => t.lag));
      let realTriggeredCount = 0, realHits = 0;
      const realMissedDates = [];
      for (let idx = maxLag; idx < n; idx++) {
        if (plan.triggers.every(t => drawContainsWithSource(chron[idx - t.lag], t.num, t.source))) {
          realTriggeredCount++;
          const g = cleanFiveNums(chron[idx].gagnants);
          if (g.includes(pairA) && g.includes(pairB)) realHits++;
          else realMissedDates.push({ date: chron[idx].date, slot: chron[idx].slot || 0, label: chron[idx].label || 'Tirage', gagnants: g, machine: cleanFiveNums(chron[idx].machine) });
        }
      }
      realMissedDates.sort((x, y) => String(y.date).localeCompare(String(x.date)) || y.slot - x.slot);
      const realSuccessRatePercent = realTriggeredCount > 0 ? Math.round((realHits / realTriggeredCount) * 100) : 100;
      patterns.push({ id: `pat_${pairKey}_p${planNumber}`, pair: pairKey, planLabel, pairOccurrences: idxs.length, planOccurrences: plan.matchIdxs.length, ratePercent: plan.ratePercent, wilsonPercent: plan.wilsonPercent, realHits, realTriggeredCount, realSuccessRatePercent, realMissedDates, triggers: plan.triggers, planDates: plan.planDates, dates: allPairDates });
      for (let targetIdx = n; targetIdx <= n + maxLag - 1; targetIdx++) {
        let matchedCount = 0, missedCount = 0, waitingCount = 0;
        const triggerChecks = plan.triggers.map(t => {
          const checkIdx = targetIdx - t.lag;
          if (checkIdx < 0) { missedCount++; return { ...t, status: 'rate', drawDate: null, drawLabel: null }; }
          if (checkIdx < n) { const d = chron[checkIdx]; if (drawContainsWithSource(d, t.num, t.source)) { matchedCount++; return { ...t, status: 'joue', drawDate: d.date, drawLabel: d.label }; } missedCount++; return { ...t, status: 'rate', drawDate: d.date, drawLabel: d.label }; }
          waitingCount++; return { ...t, status: 'attente', drawsUntilTrigger: checkIdx - n, drawDate: null, drawLabel: null };
        });
        if (missedCount > 0 || matchedCount < MIN_TRIGGER_PAWNS_PLAYED) continue;
        const drawsLeft = targetIdx - n, allTriggersMatched = matchedCount === plan.triggers.length && waitingCount === 0;
        const triggerProgressPercent = Math.round((matchedCount / Math.max(1, plan.triggers.length)) * 100);
        const status = allTriggersMatched && drawsLeft === 0 ? 'alerte_jour_j' : drawsLeft === 0 ? 'jour_j' : drawsLeft === 1 ? 'veille' : 'en_cours';
        const activeKey = `${pairKey}__${plan.sig}__${targetIdx}`;
        if (!activeMap.has(activeKey)) activeMap.set(activeKey, { pair: pairKey, planNumber, planLabel, pairTotalPlans: pairPlans.length, pairOccurrences: idxs.length, planOccurrences: plan.matchIdxs.length, realHits, realTriggeredCount, realSuccessRatePercent, realMissedDates, lookback, drawsLeft, status, allTriggersMatched, matchedCount, waitingCount, totalTriggers: plan.triggers.length, triggerProgressPercent, ratePercent: plan.ratePercent, wilsonPercent: plan.wilsonPercent, triggersStatus: triggerChecks, planDates: plan.planDates, dates: allPairDates });
      }
    });
  }

  playedPairs.sort((a, b) => b.count - a.count || String(b.lastDate).localeCompare(String(a.lastDate)));
  patterns.sort((a, b) => b.planOccurrences - a.planOccurrences || b.triggers.length - a.triggers.length || b.wilsonPercent - a.wilsonPercent);
  const activePlans = Array.from(activeMap.values()).sort((a, b) => ((b.allTriggersMatched && b.drawsLeft === 0) ? 1 : 0) - ((a.allTriggersMatched && a.drawsLeft === 0) ? 1 : 0) || a.drawsLeft - b.drawsLeft || b.matchedCount - a.matchedCount || (b.matchedCount / Math.max(1, b.totalTriggers)) - (a.matchedCount / Math.max(1, a.totalTriggers)) || b.realSuccessRatePercent - a.realSuccessRatePercent || b.planOccurrences - a.planOccurrences).slice(0, 80);

  const { displacementSingles, displacementPairs } = buildDisplacementPlans(chron, lookback, 2);
  const schemaCrossStats = buildSchemaCrossTwoSurStats(chron);

  return { schemaVersion: TWO_SUR_SCHEMA_VERSION, updatedAt: new Date().toISOString(), minPairCount, minTriggerPawnsPlayed: MIN_TRIGGER_PAWNS_PLAYED, lookback, totalDraws: n, totalPlayedPairs: playedPairs.length, totalPatterns: patterns.length, playedPairs: playedPairs.slice(0, 200), activePlans, displacementSingles, displacementPairs, schemaCrossStats };
}

/* --- Origine & Efficacité réelle (100 % strictement avant chaque tirage, zéro triche) --- */
const SOURCE_META = {
  disp: { key: 'disp', label: 'Déplacements X', shortLabel: 'Déplacements X' },
  avenir: { key: 'avenir', label: 'À venir (100 %)', shortLabel: 'À venir' },
  cross: { key: 'cross', label: 'Potos & Croisés', shortLabel: 'Potos & Croisés' }
};

const addPred = (map, idx, pairKey) => {
  if (!map.has(idx)) map.set(idx, new Set());
  map.get(idx).add(pairKey);
};

function drawHasSchemaTriggerAt(chron, idx) {
  if (idx < 2) return false;
  const aNums = cleanFiveNums(chron[idx - 2].gagnants);
  const bNums = cleanFiveNums(chron[idx - 1].gagnants);
  const cSet = new Set(cleanFiveNums(chron[idx].gagnants));
  for (const a of aNums) {
    for (const b of bNums) {
      const d = b - a;
      if (!SEQ_STEPS.includes(d)) continue;
      const cDir = b + d;
      const cFb = a - 2 * d;
      if (cDir >= 1 && cDir <= 90 && cDir !== a && cDir !== b && cSet.has(cDir)) return true;
      if (cFb >= 1 && cFb <= 90 && cFb !== a && cFb !== b && cSet.has(cFb)) return true;
    }
  }
  return false;
}

// Source 1 : À venir (uniquement plans déclenchés à 100 % avec >= 2 réussites strictement avant idx)
function buildAvenirPredsForLookback(chron, lookback, pairIndices) {
  const n = chron.length;
  const preds = new Map();
  for (const [pairKey, idxs] of pairIndices.entries()) {
    if (idxs.length < 3) continue;
    const validIdxs = idxs.filter(idx => idx >= 1).slice(-20);
    if (validIdxs.length < 2) continue;
    const triggerSets = validIdxs.map(idx => getTriggerSetForIndex(chron, idx, lookback));
    const seenSigs = new Set();

    for (let a = 0; a < validIdxs.length; a++) {
      for (let b = a + 1; b < validIdxs.length; b++) {
        const sharedKeys = [];
        for (const k of triggerSets[a]) if (triggerSets[b].has(k)) sharedKeys.push(k);
        if (sharedKeys.length < MIN_TRIGGER_PAWNS_PLAYED) continue;
        const triggers = sharedKeys
          .map(k => { const [lag, num, source] = k.split('__'); return { lag: Number(lag), num: Number(num), source }; })
          .sort((x, y) => y.lag - x.lag || (x.source === 'Gagnant' ? -1 : 1) || x.num - y.num)
          .slice(0, 8);
        const sig = triggers.map(t => `${t.lag}_${t.num}_${t.source}`).join('|');
        if (seenSigs.has(sig)) continue;
        seenSigs.add(sig);

        const priorOccs = [];
        for (let c = 0; c < validIdxs.length; c++) {
          if (triggers.every(t => triggerSets[c].has(`${t.lag}__${t.num}__${t.source}`))) priorOccs.push(validIdxs[c]);
        }
        if (priorOccs.length < 2) continue;
        // Strictement avant le tirage : le plan n'existe qu'à partir de sa 2e occurrence déjà sortie
        const activeAfterIdx = priorOccs[1];
        const maxLag = Math.max(...triggers.map(t => t.lag));
        const startIdx = Math.max(maxLag, activeAfterIdx + 1);
        for (let idx = startIdx; idx < n; idx++) {
          if (triggers.every(t => drawContainsWithSource(chron[idx - t.lag], t.num, t.source))) {
            addPred(preds, idx, pairKey);
          }
        }
      }
    }
  }
  return preds;
}

// Source 2 : Déplacements X (calcul incrémental strictement avant idx)
function buildDisplacementPredsForLookback(chron, lookback) {
  const n = chron.length;
  const preds = new Map();
  const keyHitCounts = new Map();
  const gArr = chron.map(d => cleanFiveNums(d.gagnants));
  const mArr = chron.map(d => cleanFiveNums(d.machine));

  for (let idx = 2; idx < n; idx++) {
    const maxLag = Math.min(lookback, idx);
    // 1. Prédire AVANT de voir chron[idx]
    const occByNum = new Map();
    for (let lag = maxLag; lag >= 1; lag--) {
      const g = gArr[idx - lag];
      const m = mArr[idx - lag];
      for (let p = 0; p < g.length; p++) {
        const num = g[p];
        if (!occByNum.has(num)) occByNum.set(num, []);
        occByNum.get(num).push({ lag, src: 'G', pos: p });
      }
      for (let p = 0; p < m.length; p++) {
        const num = m[p];
        if (!occByNum.has(num)) occByNum.set(num, []);
        occByNum.get(num).push({ lag, src: 'M', pos: p });
      }
    }

    const activeScores = new Map();
    for (const [num, occs] of occByNum.entries()) {
      if (occs.length < 2) continue;
      let bestHits = 0;
      for (let a = 0; a < occs.length; a++) {
        for (let b = a + 1; b < occs.length; b++) {
          if (occs[a].lag <= occs[b].lag) continue;
          const k = `${occs[a].lag}${occs[a].src}${occs[a].pos}_${occs[b].lag}${occs[b].src}${occs[b].pos}`;
          const h = keyHitCounts.get(k) || 0;
          if (h >= 2 && h > bestHits) bestHits = h;
        }
      }
      if (bestHits >= 2) activeScores.set(num, bestHits);
    }

    if (activeScores.size >= 2) {
      const topNums = Array.from(activeScores.entries())
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .slice(0, 10)
        .map(x => x[0]);
      for (let i = 0; i < topNums.length; i++) {
        for (let j = i + 1; j < topNums.length; j++) {
          const [pA, pB] = topNums[i] < topNums[j] ? [topNums[i], topNums[j]] : [topNums[j], topNums[i]];
          addPred(preds, idx, `${pad2(pA)}-${pad2(pB)}`);
        }
      }
    }

    // 2. Ensuite seulement, mettre à jour l'historique avec les vrais gagnants de idx
    const winNums = gArr[idx];
    for (const num of winNums) {
      const occs = occByNum.get(num);
      if (!occs || occs.length < 2) continue;
      for (let a = 0; a < occs.length; a++) {
        for (let b = a + 1; b < occs.length; b++) {
          if (occs[a].lag <= occs[b].lag) continue;
          const k = `${occs[a].lag}${occs[a].src}${occs[a].pos}_${occs[b].lag}${occs[b].src}${occs[b].pos}`;
          keyHitCounts.set(k, (keyHitCounts.get(k) || 0) + 1);
        }
      }
    }
  }
  return preds;
}

// Source 3 : Potos & Croisés (J+1 après schéma ±1 / ±10 / Faux bond, strictement avant idx)
function buildCrossPredsForHistory(chron) {
  const n = chron.length;
  const preds = new Map();
  const nextPairCounts = new Map();
  let prevWasTrigger = false;

  for (let idx = 2; idx < n; idx++) {
    // 1. Si idx-1 a déclenché un schéma, prédire avec les paires déjà sorties >= 2 fois avant idx
    if (prevWasTrigger) {
      const candidates = Array.from(nextPairCounts.entries())
        .filter(([, c]) => c >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15);
      for (const [pairKey] of candidates) addPred(preds, idx, pairKey);

      // 2. Puis enregistrer les paires réellement sorties à idx après ce schéma
      const g = [...new Set(cleanFiveNums(chron[idx].gagnants))].sort((a, b) => a - b);
      for (let i = 0; i < g.length; i++) {
        for (let j = i + 1; j < g.length; j++) {
          const pk = `${pad2(g[i])}-${pad2(g[j])}`;
          nextPairCounts.set(pk, (nextPairCounts.get(pk) || 0) + 1);
        }
      }
    }
    prevWasTrigger = drawHasSchemaTriggerAt(chron, idx);
  }
  return preds;
}

function scorePredMap(chron, predMap) {
  let hits = 0, missed = 0;
  for (const [idx, pairSet] of predMap.entries()) {
    const winSet = new Set(cleanFiveNums(chron[idx].gagnants));
    for (const pairKey of pairSet) {
      const [a, b] = pairKey.split('-').map(Number);
      if (winSet.has(a) && winSet.has(b)) hits++;
      else missed++;
    }
  }
  const total = hits + missed;
  return { hits, missed, total, successRatePercent: total > 0 ? Math.round((hits / total) * 100) : 0 };
}

function computeLastDrawOrigins(lastIdx, lastGagnants, predMapsBySource) {
  const winSet = new Set(lastGagnants);
  const byPair = new Map();
  for (const srcKey of ['avenir', 'disp', 'cross']) {
    const pairSet = predMapsBySource[srcKey].get(lastIdx);
    if (!pairSet) continue;
    for (const pairKey of pairSet) {
      const [a, b] = pairKey.split('-').map(Number);
      if (!winSet.has(a) || !winSet.has(b)) continue;
      if (!byPair.has(pairKey)) byPair.set(pairKey, []);
      byPair.get(pairKey).push(srcKey);
    }
  }
  return Array.from(byPair.entries())
    .map(([pair, sources]) => ({
      pair,
      sources,
      sourceLabels: sources.map(k => SOURCE_META[k].shortLabel)
    }))
    .sort((a, b) => b.sources.length - a.sources.length || a.pair.localeCompare(b.pair));
}

function rankSourcesObj(statsByKey, bestBySource = null) {
  const arr = ['disp', 'avenir', 'cross'].map(key => {
    const s = statsByKey[key];
    const best = bestBySource ? bestBySource[key] : null;
    return {
      key,
      label: SOURCE_META[key].label,
      shortLabel: SOURCE_META[key].shortLabel,
      hits: s.hits,
      missed: s.missed,
      total: s.total,
      successRatePercent: s.successRatePercent,
      bestLookback: best ? best.lookback : null,
      bestLookbackLabel: best ? best.label : null,
      bestLookbackRate: best ? best.rate : 0
    };
  });
  arr.sort((a, b) => b.successRatePercent - a.successRatePercent || b.hits - a.hits || b.total - a.total);
  arr.forEach((item, idx) => { item.rank = idx + 1; });
  return arr;
}

function buildAllStrategiesRanking(chron, game = 'lonaci') {
  const n = chron.length;
  const presets = game === 'ghana' ? STRATEGY_LOOKBACKS.ghana : STRATEGY_LOOKBACKS.lonaci;
  const lastDraw = n > 0 ? chron[n - 1] : null;
  const lastGagnants = lastDraw ? cleanFiveNums(lastDraw.gagnants) : [];
  const lastDrawInfo = lastDraw ? { date: lastDraw.date, label: lastDraw.label || 'Tirage', gagnants: lastGagnants } : null;

  if (n < 4) {
    const emptySources = ['disp', 'avenir', 'cross'].map((k, i) => ({
      key: k, label: SOURCE_META[k].label, shortLabel: SOURCE_META[k].shortLabel,
      rank: i + 1, hits: 0, missed: 0, total: 0, successRatePercent: 0,
      bestLookback: null, bestLookbackLabel: null, bestLookbackRate: 0
    }));
    return {
      version: STRATEGY_RANKING_VERSION, game, totalDraws: n, updatedAt: new Date().toISOString(),
      lastDraw: lastDrawInfo, globalSources: emptySources, lastDrawOrigins: [],
      byLookback: {}, lookbackOptions: presets, winningSettingsOnLastDraw: [], strategies: []
    };
  }

  const lastIdx = n - 1;
  const pairIndices = new Map();
  for (let i = 0; i < n; i++) {
    const g = [...new Set(cleanFiveNums(chron[i].gagnants))].sort((a, b) => a - b);
    for (let a = 0; a < g.length; a++) {
      for (let b = a + 1; b < g.length; b++) {
        const k = `${pad2(g[a])}-${pad2(g[b])}`;
        if (!pairIndices.has(k)) pairIndices.set(k, []);
        pairIndices.get(k).push(i);
      }
    }
  }

  const crossPreds = buildCrossPredsForHistory(chron);
  const crossScore = scorePredMap(chron, crossPreds);

  const globalPreds = { avenir: new Map(), disp: new Map(), cross: crossPreds };
  const mergeInto = (target, src) => {
    for (const [idx, pairSet] of src.entries()) {
      for (const pk of pairSet) addPred(target, idx, pk);
    }
  };

  const byLookback = {};
  const bestBySource = {
    avenir: { lookback: null, label: null, rate: -1, hits: -1 },
    disp: { lookback: null, label: null, rate: -1, hits: -1 },
    cross: { lookback: null, label: null, rate: crossScore.successRatePercent, hits: crossScore.hits }
  };
  const winningSettingsOnLastDraw = [];

  for (const p of presets) {
    const avenirPreds = buildAvenirPredsForLookback(chron, p.v, pairIndices);
    const dispPreds = buildDisplacementPredsForLookback(chron, p.v);
    mergeInto(globalPreds.avenir, avenirPreds);
    mergeInto(globalPreds.disp, dispPreds);

    const aScore = scorePredMap(chron, avenirPreds);
    const dScore = scorePredMap(chron, dispPreds);

    if (aScore.total > 0 && (aScore.successRatePercent > bestBySource.avenir.rate || (aScore.successRatePercent === bestBySource.avenir.rate && aScore.hits > bestBySource.avenir.hits))) {
      bestBySource.avenir = { lookback: p.v, label: p.label, rate: aScore.successRatePercent, hits: aScore.hits };
    }
    if (dScore.total > 0 && (dScore.successRatePercent > bestBySource.disp.rate || (dScore.successRatePercent === bestBySource.disp.rate && dScore.hits > bestBySource.disp.hits))) {
      bestBySource.disp = { lookback: p.v, label: p.label, rate: dScore.successRatePercent, hits: dScore.hits };
    }

    const sources = rankSourcesObj({ avenir: aScore, disp: dScore, cross: crossScore });
    const origins = computeLastDrawOrigins(lastIdx, lastGagnants, { avenir: avenirPreds, disp: dispPreds, cross: crossPreds });
    if (origins.length > 0) {
      winningSettingsOnLastDraw.push({ lookback: p.v, label: p.label, pairs: origins.map(o => o.pair) });
    }
    byLookback[String(p.v)] = { lookback: p.v, label: p.label, sources, lastDrawOrigins: origins };
  }

  // Nettoyer les bestLookback vides
  for (const k of ['avenir', 'disp']) {
    if (bestBySource[k].rate < 0) bestBySource[k] = null;
  }
  bestBySource.cross = null; // Potos & Croisés est indépendant du recul

  const globalStats = {
    avenir: scorePredMap(chron, globalPreds.avenir),
    disp: scorePredMap(chron, globalPreds.disp),
    cross: crossScore
  };
  const globalSources = rankSourcesObj(globalStats, bestBySource);
  const lastDrawOrigins = computeLastDrawOrigins(lastIdx, lastGagnants, globalPreds);

  return {
    version: STRATEGY_RANKING_VERSION,
    game,
    totalDraws: n,
    updatedAt: new Date().toISOString(),
    lastDraw: lastDrawInfo,
    lookbackOptions: presets,
    globalSources,
    lastDrawOrigins,
    byLookback,
    winningSettingsOnLastDraw,
    strategies: []
  };
}

async function refreshAndPersistStrategyRanking(game = 'lonaci') {
  const cfg = getGameCfg(game);
  const full = await getFullState(game);
  const chron = sortDrawsChronologically(full.draws);
  const payload = buildAllStrategiesRanking(chron, game);
  ensureLocalDb(game);
  fs.writeFileSync(cfg.rankingFile, JSON.stringify(payload, null, 2), 'utf8');
  await saveSetting(game, 'twoSurStrategyRanking', payload);
  return payload;
}

async function refreshAndPersistTwoSurPatterns(game = 'lonaci', minPairCount = 2, lookback = null) {
  const cfg = getGameCfg(game), full = await getFullState(game), chron = sortDrawsChronologically(full.draws);
  const safeLookback = sanitizeLookback(lookback !== null ? lookback : await getSavedLookback(game), game);
  const payload = buildTwoSurPatternsAndPlans(chron, minPairCount, safeLookback, game);
  ensureLocalDb(game);
  fs.writeFileSync(cfg.twoSurFile, JSON.stringify(payload, null, 2), 'utf8');
  await saveSetting(game, 'twoSurPatterns', payload);
  return payload;
}

async function callGeminiWithRetry(payload) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(22000) });
      const json = await response.json().catch(() => ({}));
      if (response.ok) return json;
      const msg = (json.error && json.error.message) || `Erreur API Gemini (${response.status})`;
      if ((response.status === 429 || response.status === 503) && attempt === 0) { await new Promise(r => setTimeout(r, 1200)); lastErr = new Error(msg); continue; }
      throw new Error(msg);
    } catch (err) { lastErr = err; if (attempt === 0 && (err.name === 'TimeoutError' || err.name === 'AbortError')) continue; throw err; }
  }
  throw lastErr || new Error('Échec de connexion à Gemini.');
}

const AGENT_TOOLS = [
  { name: 'scan_all_patterns', description: 'Scanner complet boosté.', parameters: { type: 'OBJECT', properties: {} } },
  { name: 'get_two_sur_active_plans', description: 'Retourne tous les plans Two sûr distincts en cours (minimum 2 pions joués), déplacements X et stats potos/croisés 10j.', parameters: { type: 'OBJECT', properties: {} } },
  { name: 'run_backtest', description: 'Backtest à l aveugle.', parameters: { type: 'OBJECT', properties: { window: { type: 'INTEGER' } } } },
  { name: 'check_reversals', description: 'Retournés AB -> BA -> AB.', parameters: { type: 'OBJECT', properties: {} } },
  { name: 'verify_pair', description: 'Fréquence d une paire dans Gagnants.', parameters: { type: 'OBJECT', properties: { pair: { type: 'ARRAY', items: { type: 'INTEGER' } }, triggers: { type: 'ARRAY', items: { type: 'INTEGER' } }, step: { type: 'INTEGER' } }, required: ['pair'] } },
  { name: 'get_recent_draws', description: 'Tirages récents.', parameters: { type: 'OBJECT', properties: { limit: { type: 'INTEGER' } } } },
  { name: 'search_draws', description: 'Recherche de tirages.', parameters: { type: 'OBJECT', properties: { number: { type: 'INTEGER' }, label: { type: 'STRING' }, date: { type: 'STRING' }, limit: { type: 'INTEGER' } } } },
  { name: 'analyze_followers', description: 'Numéros suiveurs.', parameters: { type: 'OBJECT', properties: { number: { type: 'INTEGER' }, step: { type: 'INTEGER' } }, required: ['number'] } },
  { name: 'verify_schema', description: 'Teste un schéma.', parameters: { type: 'OBJECT', properties: { triggers: { type: 'ARRAY', items: { type: 'INTEGER' } }, targets: { type: 'ARRAY', items: { type: 'INTEGER' } }, step: { type: 'INTEGER' }, matchAllTriggers: { type: 'BOOLEAN' } }, required: ['triggers', 'targets'] } },
  { name: 'list_schemas', description: 'Liste des schémas.', parameters: { type: 'OBJECT', properties: {} } },
  { name: 'save_schema', description: 'Enregistre un schéma.', parameters: { type: 'OBJECT', properties: { title: { type: 'STRING' }, triggers: { type: 'ARRAY', items: { type: 'INTEGER' } }, targets: { type: 'ARRAY', items: { type: 'INTEGER' } } }, required: ['title', 'triggers', 'targets'] } }
];

async function executeAgentTool(game, name, args = {}, cachedState) {
  const cfg = getGameCfg(game), chron = sortDrawsChronologically(cachedState.draws);
  if (name === 'scan_all_patterns') return scanAllPatterns(chron);
  if (name === 'get_two_sur_active_plans') { const lb = await getSavedLookback(game), res = buildTwoSurPatternsAndPlans(chron, 2, lb, game); return { lookback: lb, totalPlayedPairs: res.totalPlayedPairs, totalPatterns: res.totalPatterns, activePlans: res.activePlans.slice(0, 15), displacementPairs: res.displacementPairs.slice(0, 10), displacementSingles: res.displacementSingles.slice(0, 10), schemaCrossStats: res.schemaCrossStats }; }
  if (name === 'run_backtest') return runWalkForwardBacktest(chron, Math.max(10, Math.min(40, Number(args.window) || 25)));
  if (name === 'check_reversals') return analyzeConsecutiveReversals(chron);
  if (name === 'verify_pair') return verifyPairTogether(chron, args.pair, args.triggers || [], Math.max(1, Math.min(15, Number(args.step) || 1)));
  if (name === 'get_recent_draws') { const lim = Math.max(1, Math.min(30, Number(args.limit) || 10)); return { totalDraws: chron.length, draws: chron.slice(-lim).map(d => ({ date: d.date, slot: d.slot, label: d.label, gagnants: d.gagnants, machine: d.machine })) }; }
  if (name === 'search_draws') {
    const tn = Number(args.number), lq = String(args.label || '').trim().toLowerCase(), dq = String(args.date || '').trim(), lim = Math.max(1, Math.min(25, Number(args.limit) || 15));
    const m = chron.filter(d => (!Number.isInteger(tn) || tn < 1 || tn > 90 || (d.gagnants || []).includes(tn)) && (!lq || String(d.label || '').toLowerCase().includes(lq)) && (!dq || d.date === dq));
    return { totalFound: m.length, draws: m.slice(-lim).map(d => ({ date: d.date, slot: d.slot, label: d.label, gagnants: d.gagnants, machine: d.machine })) };
  }
  if (name === 'analyze_followers') return computeFollowersData(chron, Number(args.number), Math.max(1, Math.min(15, Number(args.step) || 1)), 10);
  if (name === 'verify_schema') {
    const tr = cleanNumList(args.triggers, 8), ta = cleanNumList(args.targets, 8), step = Math.max(1, Math.min(15, Number(args.step) || 1)), all = Boolean(args.matchAllTriggers);
    let md = 0, hc = 0, h2 = 0; const ex = [];
    for (let i = 0; i < chron.length - step; i++) {
      const gA = (chron[i].gagnants || []).slice(0, 5);
      if (all ? (tr.length > 0 && tr.every(t => gA.includes(t))) : tr.some(t => gA.includes(t))) { md++; const gN = (chron[i + step].gagnants || []).slice(0, 5), hits = ta.filter(t => gN.includes(t)); if (hits.length >= 1) hc++; if (hits.length >= 2) h2++; if (ex.length < 5) ex.push({ triggerDraw: `${chron[i].date} ${chron[i].label} [${gA.join('-')}]`, nextDraw: `${chron[i + step].date} ${chron[i + step].label} [${gN.join('-')}]`, hits }); }
    }
    return { totalDrawsInDb: chron.length, triggers: tr, targets: ta, step, matchAllTriggers: all, matchedDraws: md, hitCount: hc, hitRatePercent: md > 0 ? Math.round((hc / md) * 100) : 0, wilsonAnyPercent: wilsonScorePercent(hc, md), hit2PlusCount: h2, hit2PlusRatePercent: md > 0 ? Math.round((h2 / md) * 100) : 0, wilson2PlusPercent: wilsonScorePercent(h2, md), examples: ex };
  }
  if (name === 'list_schemas') return { schemas: (cachedState.schemas || []).slice(0, 30) };
  if (name === 'save_schema') {
    const title = String(args.title || '').trim().slice(0, 100); if (!title) return { saved: false, error: 'Titre manquant.' };
    const item = { id: `sch_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`, title, triggers: cleanNumList(args.triggers, 8), targets: cleanNumList(args.targets, 8), createdAt: new Date().toISOString() };
    if (dbMode === 'mongodb') { const ex = await cfg.SchemaModel.findOne({ title: item.title }).lean(); if (!ex) { await cfg.SchemaModel.create(item); cachedState.schemas.unshift(item); } else return { saved: false, alreadyExists: true, schema: ex }; }
    else { const local = readLocalDb(game); if (local.schemas.some(s => s.title === item.title)) return { saved: false, alreadyExists: true, title: item.title }; local.schemas.unshift(item); writeLocalDb(game, local); cachedState.schemas.unshift(item); }
    return { saved: true, schema: item };
  }
  return { error: `Outil inconnu : ${name}` };
}

async function runGeminiAgentLoop({ game = 'lonaci', contents, systemText, maxSteps = 3, preloadedState = null }) {
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY non configurée.');
  const cachedState = preloadedState || (await getFullState(game)), workingContents = [...contents], toolsUsed = [], savedSchemas = [];
  for (let step = 0; step < maxSteps; step++) {
    const json = await callGeminiWithRetry({ systemInstruction: { parts: [{ text: systemText }] }, contents: workingContents, tools: [{ functionDeclarations: AGENT_TOOLS }] });
    const c = ((json.candidates || [])[0] || {}).content;
    if (!c || !Array.isArray(c.parts)) return { reply: 'Aucune réponse reçue.', toolsUsed, savedSchemas };
    const fcs = c.parts.filter(p => p.functionCall);
    if (!fcs.length) return { reply: cleanPlainText(c.parts.filter(p => typeof p.text === 'string').map(p => p.text).join('\n').trim() || 'Analyse terminée.'), toolsUsed, savedSchemas };
    workingContents.push(c);
    const parts = [];
    for (const p of fcs) { const fc = p.functionCall; toolsUsed.push(fc.name); const r = await executeAgentTool(game, fc.name, fc.args || {}, cachedState); if (fc.name === 'save_schema' && r && r.saved && r.schema) savedSchemas.push(r.schema); parts.push({ functionResponse: { name: fc.name, response: { result: r } } }); }
    workingContents.push({ role: 'user', parts });
  }
  return { reply: 'Analyse incomplète, réessaie dans un instant.', toolsUsed, savedSchemas };
}

async function runAutoAgentAfterNewDraws(game, newDraws) {
  if (!GEMINI_API_KEY || !Array.isArray(newDraws) || !newDraws.length) return;
  const cfg = getGameCfg(game);
  try {
    const latest = newDraws[newDraws.length - 1];
    const systemText = `Tu es un agent d'analyse ${cfg.label} 5/90 connecté uniquement à la base ${game.toUpperCase()} (${dbMode}). Appelle obligatoirement scan_all_patterns(). Réponds UNIQUEMENT :\nTwo sûr : XX - YY (ZZ % historique)\nPerm : AA - BB - CC - DD (WW % historique)\nBacktest (N tirages) : Two sûr X/N • Perm Y/N`;
    const result = await runGeminiAgentLoop({ game, contents: [{ role: 'user', parts: [{ text: `Nouveau tirage : ${latest.date} ${latest.label} [${(latest.gagnants || []).join('-')}]. Lance scan_all_patterns.` }] }], systemText, maxSteps: 3 });
    await saveSetting(game, 'lastAgentReport', { triggeredBy: `${latest.date} — ${latest.label} (${(latest.gagnants || []).join('-')})`, reply: result.reply, toolsUsed: Array.from(new Set(result.toolsUsed)), dbMode, createdAt: new Date().toISOString() });
  } catch (err) { await saveSetting(game, 'lastAgentReport', { triggeredBy: 'Dernier ajout', error: err.message, createdAt: new Date().toISOString() }).catch(() => {}); }
}

app.get('/ping', (_req, res) => { res.status(200).json({ ok: true, time: new Date().toISOString() }); });
app.get('/api/health', (req, res) => { res.json({ ok: true, dbMode, games: ['lonaci', 'ghana'], aiConfigured: Boolean(GEMINI_API_KEY), geminiModel: GEMINI_MODEL, lastDbError }); });
app.post('/api/auth', (req, res) => { const pin = String((req.body && req.body.pin) || '').trim(); return (!pin || pin !== ADMIN_PIN) ? res.status(401).json({ ok: false, error: 'Code PIN incorrect.' }) : res.json({ ok: true }); });
app.get('/api/data', async (req, res) => { try { const game = resolveGame(req), d = await getFullState(game); res.json({ ok: true, game, dbMode, aiConfigured: Boolean(GEMINI_API_KEY), draws: d.draws, schemas: d.schemas, dailyProno: d.dailyProno, lastAgentReport: d.lastAgentReport }); } catch (err) { res.status(500).json({ ok: false, error: err.message }); } });
app.get('/api/agent-report', requireAdminPin, async (req, res) => { try { const game = resolveGame(req), d = await getFullState(game); res.json({ ok: true, game, lastAgentReport: d.lastAgentReport || null }); } catch (err) { res.status(500).json({ ok: false, error: err.message }); } });

app.get('/api/two-sur-patterns', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req), cfg = getGameCfg(game), minPairCount = Number(req.query.minCount) === 3 ? 3 : 2;
    const requestedLookback = req.query.lookback !== undefined ? sanitizeLookback(req.query.lookback, game) : null;
    let payload = null;
    if (dbMode === 'mongodb') { const doc = await cfg.SettingModel.findOne({ key: 'twoSurPatterns' }).lean(); payload = doc && doc.value ? doc.value : null; }
    else if (fs.existsSync(cfg.twoSurFile)) payload = JSON.parse(fs.readFileSync(cfg.twoSurFile, 'utf8'));
    const targetLookback = requestedLookback !== null ? requestedLookback : ((payload && payload.lookback) ? sanitizeLookback(payload.lookback, game) : defaultLookbackFor(game));
    if (!payload || payload.schemaVersion !== TWO_SUR_SCHEMA_VERSION || !Array.isArray(payload.playedPairs) || !payload.schemaCrossStats || payload.minPairCount !== minPairCount || payload.minTriggerPawnsPlayed !== MIN_TRIGGER_PAWNS_PLAYED || sanitizeLookback(payload.lookback, game) !== targetLookback) {
      payload = await refreshAndPersistTwoSurPatterns(game, minPairCount, targetLookback);
    }
    res.json({ ok: true, game, ...payload });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/two-sur-patterns/refresh', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req), minPairCount = Number(req.body && req.body.minCount) === 3 ? 3 : 2;
    const lookback = (req.body && req.body.lookback !== undefined) ? sanitizeLookback(req.body.lookback, game) : null;
    const payload = await refreshAndPersistTwoSurPatterns(game, minPairCount, lookback);
    res.json({ ok: true, game, ...payload });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.get('/api/two-sur-strategies/ranking', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req), cfg = getGameCfg(game);
    const full = await getFullState(game);
    let payload = null;
    if (dbMode === 'mongodb') {
      const doc = await cfg.SettingModel.findOne({ key: 'twoSurStrategyRanking' }).lean();
      payload = doc && doc.value ? doc.value : null;
    } else if (fs.existsSync(cfg.rankingFile)) {
      payload = JSON.parse(fs.readFileSync(cfg.rankingFile, 'utf8'));
    }
    if (!payload || payload.version !== STRATEGY_RANKING_VERSION || !Array.isArray(payload.globalSources) || payload.totalDraws !== full.draws.length) {
      payload = await refreshAndPersistStrategyRanking(game);
    }
    res.json({ ok: true, game, ...payload });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/two-sur-strategies/ranking/refresh', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req);
    const payload = await refreshAndPersistStrategyRanking(game);
    res.json({ ok: true, game, ...payload });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/prono', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req), cfg = getGameCfg(game), inc = (req.body && req.body.dailyProno) || {};
    const prono = { title: String(inc.title || cfg.defaultPronoTitle).trim(), date: normalizeDateStr(inc.date), slotLabel: String(inc.slotLabel || (game === 'ghana' ? 'Tirage 19h' : 'Jeu 10h')).trim(), twoSur: String(inc.twoSur || '').trim(), perm: String(inc.perm || '').trim(), note: String(inc.note || '').trim(), updatedAt: new Date().toISOString() };
    await saveSetting(game, 'dailyProno', prono); res.json({ ok: true, game, dailyProno: prono });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/draws/dedupe', requireAdminPin, async (req, res) => {
  try { const game = resolveGame(req); res.json({ ok: true, game, ...(await cleanupDuplicateDraws(game)) }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/draws', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req), cfg = getGameCfg(game), body = req.body || {}, rawList = Array.isArray(body.draws) ? body.draws : [body];
    const current = await getFullState(game), existingByKey = new Map();
    for (const d of current.draws) { const k = drawUniqueKey(d, game); if (!existingByKey.has(k)) existingByKey.set(k, []); existingByKey.get(k).push(d); }
    let batchDate = null; for (const raw of rawList) if (raw && /^\d{4}-\d{2}-\d{2}$/.test(String(raw.date || '').trim())) { batchDate = String(raw.date).trim(); break; }
    const addedItems = [], replacedItems = [], touched = [];
    for (const raw of rawList) {
      const gagnants = cleanFiveNums(raw.gagnants); if (gagnants.length !== 5) continue;
      const machine = cleanFiveNums(raw.machine), date = normalizeDateStr(raw.date, batchDate || todayISO()), key = drawUniqueKey({ date, gagnants }, game, date), matches = existingByKey.get(key) || [];
      if (matches.length > 0) {
        const keep = matches[0], extraIds = matches.slice(1).map(x => x.id);
        const upd = { id: keep.id, date, slot: game === 'ghana' ? 1 : (Number(raw.slot) > 0 ? Number(raw.slot) : Number(keep.slot || 1)), label: String(raw.label || keep.label || 'Tirage').trim().slice(0, 80), gagnants, machine: machine.length === 5 ? machine : cleanFiveNums(keep.machine), createdAt: new Date().toISOString() };
        if (dbMode === 'mongodb') { await cfg.DrawModel.findOneAndUpdate({ id: keep.id }, { $set: upd }, { upsert: true }); if (extraIds.length > 0) await cfg.DrawModel.deleteMany({ id: { $in: extraIds } }); }
        else { current.draws = current.draws.filter(d => !extraIds.includes(d.id)); const idx = current.draws.findIndex(d => String(d.id) === String(keep.id)); if (idx >= 0) current.draws[idx] = upd; else current.draws.push(upd); }
        existingByKey.set(key, [upd]); replacedItems.push(upd); touched.push(upd);
      } else {
        const sdc = current.draws.filter(d => d.date === date).length + addedItems.filter(d => d.date === date).length;
        const item = { id: raw.id || `draw_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, date, slot: game === 'ghana' ? 1 : (Number(raw.slot) > 0 ? Number(raw.slot) : sdc + 1), label: String(raw.label || `Tirage #${sdc + 1}`).trim().slice(0, 80), gagnants, machine, createdAt: new Date().toISOString() };
        existingByKey.set(key, [item]); addedItems.push(item); touched.push(item);
      }
    }
    if (dbMode === 'mongodb') { if (addedItems.length > 0) await cfg.DrawModel.insertMany(addedItems, { ordered: false }).catch(() => {}); }
    else if (addedItems.length > 0 || replacedItems.length > 0) { current.draws.push(...addedItems); writeLocalDb(game, current); }
    let strategyRanking = null;
    if (addedItems.length > 0 || replacedItems.length > 0) {
      await refreshAndPersistTwoSurPatterns(game, 2, null).catch(() => {});
      strategyRanking = await refreshAndPersistStrategyRanking(game).catch(() => null);
      if (GEMINI_API_KEY) runAutoAgentAfterNewDraws(game, touched).catch(() => {});
    }
    const updated = await getFullState(game);
    res.json({ ok: true, game, dbMode, addedCount: addedItems.length, replacedCount: replacedItems.length, duplicatesSkipped: 0, agentTriggered: touched.length > 0 && Boolean(GEMINI_API_KEY), strategyRanking, draws: updated.draws });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.delete('/api/draws/:id', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req), cfg = getGameCfg(game), id = String(req.params.id || '').trim(); if (!id) return res.status(400).json({ ok: false, error: 'ID manquant.' });
    if (dbMode === 'mongodb') await cfg.DrawModel.deleteOne({ id }); else { const local = readLocalDb(game); local.draws = local.draws.filter(d => d.id !== id); writeLocalDb(game, local); }
    await refreshAndPersistTwoSurPatterns(game, 2, null).catch(() => {});
    await refreshAndPersistStrategyRanking(game).catch(() => {});
    const updated = await getFullState(game); res.json({ ok: true, game, draws: updated.draws });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/schemas', requireAdminPin, async (req, res) => {
  try {
    const game = resolveGame(req), cfg = getGameCfg(game), raw = (req.body && req.body.schema) || req.body || {}, title = String(raw.title || '').trim(); if (!title) return res.status(400).json({ ok: false, error: 'Titre manquant.' });
    const item = { id: raw.id || `sch_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`, title: title.slice(0, 100), triggers: cleanNumList(raw.triggers, 8), targets: cleanNumList(raw.targets, 8), createdAt: new Date().toISOString() };
    if (dbMode === 'mongodb') { const ex = await cfg.SchemaModel.findOne({ title: item.title }).lean(); if (!ex) await cfg.SchemaModel.create(item); }
    else { const local = readLocalDb(game); if (!local.schemas.some(s => s.title === item.title)) { local.schemas.unshift(item); writeLocalDb(game, local); } }
    const updated = await getFullState(game); res.json({ ok: true, game, schemas: updated.schemas });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/ai-chat', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    const game = resolveGame(req), cfg = getGameCfg(game), { messages, imageBase64, mimeType } = req.body || {}, safe = Array.isArray(messages) ? messages.slice(-10) : [];
    if (!safe.length && !imageBase64) return res.status(400).json({ ok: false, error: 'Écris un message ou joins une image.' });
    const ps = await getFullState(game), chron = sortDrawsChronologically(ps.draws), ld = chron[chron.length - 1] || null;
    const systemText = `Tu es un agent IA d'analyse ${cfg.label} 5/90 (${chron.length} tirages). Dernier tirage : ${ld ? `${ld.date} — ${ld.label} [${(ld.gagnants || []).join(', ')}]` : 'aucun'}. Réponds court en texte simple sans Markdown.`;
    const contents = []; for (let i = 0; i < safe.length; i++) { const m = safe[i] || {}, parts = []; if (String(m.text || '').trim()) parts.push({ text: String(m.text).trim() }); if (i === safe.length - 1 && m.role !== 'model' && imageBase64) parts.push({ inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }); if (parts.length) contents.push({ role: m.role === 'model' ? 'model' : 'user', parts }); }
    if (!contents.length && imageBase64) contents.push({ role: 'user', parts: [{ text: 'Analyse cette image.' }, { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }] });
    const result = await runGeminiAgentLoop({ game, contents, systemText, maxSteps: 3, preloadedState: ps });
    res.json({ ok: true, game, dbMode, response: { reply: result.reply, toolsUsed: Array.from(new Set(result.toolsUsed)), savedSchemas: result.savedSchemas } });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/ai-predict', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    const game = resolveGame(req), cfg = getGameCfg(game), ps = await getFullState(game), chron = sortDrawsChronologically(ps.draws), ld = chron[chron.length - 1] || null;
    if (!ld) return res.status(400).json({ ok: false, error: 'Aucun tirage enregistré.' });
    const systemText = `Tu es un agent d'analyse ${cfg.label} 5/90. Appelle obligatoirement scan_all_patterns(). Réponds UNIQUEMENT :\nTwo sûr : XX - YY (ZZ % historique)\nPerm : AA - BB - CC - DD (WW % historique)\nBacktest (N tirages) : Two sûr X/N • Perm Y/N`;
    const result = await runGeminiAgentLoop({ game, contents: [{ role: 'user', parts: [{ text: `Analyse ${game.toUpperCase()} (${ld.date} ${ld.label}).` }] }], systemText, maxSteps: 3, preloadedState: ps });
    const label = `${ld.date} — ${ld.label} (${(ld.gagnants || []).join('-')})`;
    await saveSetting(game, 'lastAgentReport', { triggeredBy: label, reply: result.reply, toolsUsed: Array.from(new Set(result.toolsUsed)), dbMode, createdAt: new Date().toISOString() });
    res.json({ ok: true, game, dbMode, lastDrawLabel: label, reply: result.reply, toolsUsed: Array.from(new Set(result.toolsUsed)) });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/parse-image', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    const { imageBase64, mimeType, fallbackDate } = req.body || {}; if (!imageBase64) return res.status(400).json({ ok: false, error: 'Image manquante.' });
    const sf = normalizeDateStr(fallbackDate);
    const json = await callGeminiWithRetry({ contents: [{ parts: [{ text: `Extrais tous les tirages 5/90 en JSON : {"draws":[{"date":"YYYY-MM-DD","label":"...","gagnants":[1,2,3,4,5],"machine":[6,7,8,9,10]}]}. Date défaut : "${sf}".` }, { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }] }], generationConfig: { responseMimeType: 'application/json' } });
    const parsed = JSON.parse((((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || '{}');
    res.json({ ok: true, draws: Array.isArray(parsed.draws) ? parsed.draws.map((d, i) => ({ date: normalizeDateStr(d.date || sf, sf), slot: i + 1, label: String(d.label || `Tirage #${i + 1}`).trim(), gagnants: cleanFiveNums(d.gagnants), machine: cleanFiveNums(d.machine) })).filter(d => d.gagnants.length === 5) : [] });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post('/api/ai-schema', requireAdminPin, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) return res.status(400).json({ ok: false, error: 'GEMINI_API_KEY non configurée.' });
    const { imageBase64, mimeType, recentDraws, schemas } = req.body || {}; if (!imageBase64) return res.status(400).json({ ok: false, error: 'Image manquante.' });
    const json = await callGeminiWithRetry({ contents: [{ parts: [{ text: `Analyse ce schéma Loto 5/90. Réponds en JSON : {"summary":"...","targets":[10,20,30,40]}. Récents : ${JSON.stringify((recentDraws || []).slice(-6))}. Schémas : ${JSON.stringify((schemas || []).slice(0, 6))}.` }, { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } }] }], generationConfig: { responseMimeType: 'application/json' } });
    const parsed = JSON.parse((((json.candidates || [])[0] || {}).content || {}).parts?.[0]?.text || '{}');
    res.json({ ok: true, analysis: { summary: String(parsed.summary || 'Analyse terminée.'), targets: cleanNumList(parsed.targets, 5) } });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

function startSelfPing() {
  if (process.env.DISABLE_SELF_PING === 'true') return;
  const pingUrl = `${SELF_PING_URL}/ping`;
  const client = pingUrl.startsWith('https://') ? https : http;
  const ping = () => {
    const req = client.get(pingUrl, { timeout: 10000 }, (res) => { res.resume(); });
    req.on('timeout', () => req.destroy());
    req.on('error', (err) => { console.warn(`Auto-ping ignoré (${pingUrl}) : ${err.message}`); });
  };
  console.log(`Auto-ping actif toutes les 5 min vers ${pingUrl}`);
  setTimeout(() => { ping(); setInterval(ping, SELF_PING_INTERVAL_MS); }, 30 * 1000);
}

app.use((req, res) => { res.sendFile(path.join(__dirname, 'public', 'index.html')); });
initDatabase().then(() => { app.listen(PORT, () => { console.log(`Serveur LotoPro 5/90 démarré sur le port ${PORT} (${dbMode})`); startSelfPing(); }); });
