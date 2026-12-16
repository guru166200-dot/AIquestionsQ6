const fs = require('fs');
const crypto = require('crypto');

const SEEN_FILE = 'seen_questions.json';
const HISTORY_FILE = 'question_history.json';
const AI_PREFS_FILE = 'ai_prefs.json';
const METRICS_FILE = 'provider_metrics.json';
const CA_DIGESTS_FILE = 'ca_digests.json';
const CA_SUBS_FILE = 'ca_subscribers.json';

const seenQuestionsMap = new Map();     // chatId -> Set/Array of hashes
const questionHistoryMap = new Map();   // chatId -> [ { id, title, exam, subject, topic, modelUsed, questions, createdAt } ]
const userAiPrefsMap = new Map();       // chatId -> 'auto' | 'gemini' | 'groq' | 'openrouter' | 'openai'
const providerMetricsMap = new Map();   // provider -> { requests, successes, failures, totalLatencyMs, avgLatencyMs, lastLatencyMs, lastStatus, lastError, updatedAt }
const caDigestsByMonth = new Map();     // 'YYYY-MM' -> [ { date, summaryBullets: [], questions: [], modelUsed } ]
const caSubscribersSet = new Set();     // chatIds subscribed to morning CA digest (allUsers opted in by default unless disabled)
const caOptOutSet = new Set();          // chatIds that explicitly opted out

function safeReadJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (e) {
    console.error(`[Store] Error reading ${filePath}:`, e.message);
  }
  return fallback;
}

function safeWriteJson(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error(`[Store] Error writing ${filePath}:`, e.message);
  }
}

function loadFeatureStores() {
  const seenEntries = safeReadJson(SEEN_FILE, []);
  if (Array.isArray(seenEntries)) {
    for (const [k, v] of seenEntries) seenQuestionsMap.set(k, Array.isArray(v) ? v : []);
  }

  const histEntries = safeReadJson(HISTORY_FILE, []);
  if (Array.isArray(histEntries)) {
    for (const [k, v] of histEntries) questionHistoryMap.set(k, Array.isArray(v) ? v : []);
  }

  const prefEntries = safeReadJson(AI_PREFS_FILE, []);
  if (Array.isArray(prefEntries)) {
    for (const [k, v] of prefEntries) userAiPrefsMap.set(k, v);
  }

  const metricEntries = safeReadJson(METRICS_FILE, []);
  if (Array.isArray(metricEntries)) {
    for (const [k, v] of metricEntries) providerMetricsMap.set(k, v);
  }

  const caEntries = safeReadJson(CA_DIGESTS_FILE, []);
  if (Array.isArray(caEntries)) {
    for (const [k, v] of caEntries) caDigestsByMonth.set(k, Array.isArray(v) ? v : []);
  }

  const caSubData = safeReadJson(CA_SUBS_FILE, { optOut: [] });
  if (Array.isArray(caSubData.optOut)) {
    for (const id of caSubData.optOut) caOptOutSet.add(id);
  }
}

// ==================== 1. ZERO-REPEAT QUESTION GUARD ====================

function normalizeQuestionStem(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hashQuestion(q) {
  const stem = normalizeQuestionStem(q && q.question ? q.question : q);
  if (!stem) return null;
  return crypto.createHash('sha1').update(stem).digest('hex').slice(0, 16);
}

function getSeenList(chatId) {
  return seenQuestionsMap.get(chatId) || [];
}

function isQuestionSeen(chatId, q) {
  const h = hashQuestion(q);
  if (!h) return false;
  const list = getSeenList(chatId);
  return list.some(item => (typeof item === 'string' ? item === h : item.h === h));
}

function filterNewQuestions(chatId, questions) {
  if (!Array.isArray(questions)) return { fresh: [], duplicatesRemoved: 0 };
  const batchHashes = new Set();
  const fresh = [];
  let duplicatesRemoved = 0;

  for (const q of questions) {
    const h = hashQuestion(q);
    if (!h) continue;
    if (batchHashes.has(h) || (chatId && isQuestionSeen(chatId, q))) {
      duplicatesRemoved++;
      continue;
    }
    batchHashes.add(h);
    fresh.push(q);
  }
  return { fresh, duplicatesRemoved };
}

function recordSeenQuestions(chatId, questions, topic = '') {
  if (!chatId || !Array.isArray(questions) || questions.length === 0) return;
  const existing = getSeenList(chatId).slice();
  const seenHashes = new Set(existing.map(item => (typeof item === 'string' ? item : item.h)));

  for (const q of questions) {
    const h = hashQuestion(q);
    if (!h || seenHashes.has(h)) continue;
    seenHashes.add(h);
    existing.push({
      h,
      topic: String(topic || '').slice(0, 60),
      stem: String(q.question || '').replace(/\s+/g, ' ').trim().slice(0, 90)
    });
  }

  // Keep latest 600 seen questions per user
  const trimmed = existing.slice(-600);
  seenQuestionsMap.set(chatId, trimmed);
  safeWriteJson(SEEN_FILE, Array.from(seenQuestionsMap.entries()));
}

function getRecentSeenHints(chatId, topic = '', limit = 8) {
  if (!chatId) return [];
  const list = getSeenList(chatId);
  const topicLower = String(topic || '').toLowerCase().trim();
  const matching = list
    .filter(item => typeof item === 'object' && item.stem && (!topicLower || String(item.topic || '').toLowerCase().includes(topicLower)))
    .slice(-limit)
    .map(item => item.stem);
  if (matching.length > 0) return matching;
  return list
    .filter(item => typeof item === 'object' && item.stem)
    .slice(-Math.min(5, limit))
    .map(item => item.stem);
}

function getSeenCount(chatId) {
  return getSeenList(chatId).length;
}

function clearSeenQuestions(chatId) {
  seenQuestionsMap.set(chatId, []);
  safeWriteJson(SEEN_FILE, Array.from(seenQuestionsMap.entries()));
}

// ==================== 2. MULTI-SET WORKBOOK HISTORY ====================

function addQuestionSetToHistory(chatId, entry) {
  if (!chatId || !entry || !Array.isArray(entry.questions) || entry.questions.length === 0) return null;
  const list = questionHistoryMap.get(chatId) || [];
  const record = {
    id: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title: entry.title || entry.topic || 'Practice Set',
    exam: entry.exam || 'General',
    subject: entry.subject || 'General',
    topic: entry.topic || entry.title || 'Practice Set',
    modelUsed: entry.modelUsed || 'ExamVault AI',
    questions: entry.questions,
    createdAt: entry.generatedAt || new Date().toISOString()
  };
  list.unshift(record);
  const trimmed = list.slice(0, 20);
  questionHistoryMap.set(chatId, trimmed);
  safeWriteJson(HISTORY_FILE, Array.from(questionHistoryMap.entries()));
  return record;
}

function getUserQuestionHistory(chatId) {
  return questionHistoryMap.get(chatId) || [];
}

function getHistorySetById(chatId, setId) {
  const list = getUserQuestionHistory(chatId);
  return list.find(item => item.id === setId) || null;
}

// ==================== 3. PREFERRED AI ENGINE & LATENCY MONITOR ====================

function getUserPreferredEngine(chatId) {
  return userAiPrefsMap.get(chatId) || 'auto';
}

function setUserPreferredEngine(chatId, engine) {
  const allowed = ['auto', 'gemini', 'groq', 'openrouter', 'openai'];
  const normalized = allowed.includes(engine) ? engine : 'auto';
  userAiPrefsMap.set(chatId, normalized);
  safeWriteJson(AI_PREFS_FILE, Array.from(userAiPrefsMap.entries()));
  return normalized;
}

function getProviderOrderForUser(chatId) {
  const defaultOrder = ['gemini', 'groq', 'openrouter', 'openai'];
  const pref = getUserPreferredEngine(chatId);
  if (pref === 'auto' || !defaultOrder.includes(pref)) return defaultOrder;
  return [pref, ...defaultOrder.filter(p => p !== pref)];
}

function recordProviderLatency(providerKey, ok, latencyMs, detail = '') {
  const key = String(providerKey || 'unknown').toLowerCase();
  const prev = providerMetricsMap.get(key) || {
    requests: 0,
    successes: 0,
    failures: 0,
    totalLatencyMs: 0,
    avgLatencyMs: 0,
    lastLatencyMs: 0,
    lastStatus: 'IDLE',
    lastError: '',
    updatedAt: null
  };

  prev.requests += 1;
  if (ok) {
    prev.successes += 1;
    prev.totalLatencyMs += Math.max(0, Math.round(latencyMs || 0));
    prev.avgLatencyMs = Math.round(prev.totalLatencyMs / prev.successes);
    prev.lastLatencyMs = Math.round(latencyMs || 0);
    prev.lastStatus = 'OK';
    prev.lastError = '';
  } else {
    prev.failures += 1;
    prev.lastLatencyMs = Math.round(latencyMs || 0);
    prev.lastStatus = 'FAIL';
    prev.lastError = String(detail || '').slice(0, 120);
  }
  prev.updatedAt = new Date().toISOString();

  providerMetricsMap.set(key, prev);
  safeWriteJson(METRICS_FILE, Array.from(providerMetricsMap.entries()));
  return prev;
}

function getAllProviderMetrics() {
  const providers = ['gemini', 'groq', 'openrouter', 'openai'];
  const out = {};
  for (const p of providers) {
    out[p] = providerMetricsMap.get(p) || {
      requests: 0,
      successes: 0,
      failures: 0,
      totalLatencyMs: 0,
      avgLatencyMs: 0,
      lastLatencyMs: 0,
      lastStatus: 'IDLE',
      lastError: '',
      updatedAt: null
    };
  }
  return out;
}

// ==================== 4. MORNING CURRENT AFFAIRS ARCHIVE ====================

function getMonthKey(date = new Date()) {
  const d = new Date(date);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

function getDateKey(date = new Date()) {
  const d = new Date(date);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function saveDailyCaDigest(digest) {
  const dateKey = digest.date || getDateKey();
  const monthKey = dateKey.slice(0, 7);
  const list = caDigestsByMonth.get(monthKey) || [];
  const idx = list.findIndex(item => item.date === dateKey);
  const entry = {
    date: dateKey,
    bullets: Array.isArray(digest.bullets) ? digest.bullets : [],
    questions: Array.isArray(digest.questions) ? digest.questions : [],
    modelUsed: digest.modelUsed || 'ExamVault AI',
    createdAt: new Date().toISOString()
  };
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);

  list.sort((a, b) => a.date.localeCompare(b.date));
  caDigestsByMonth.set(monthKey, list);
  safeWriteJson(CA_DIGESTS_FILE, Array.from(caDigestsByMonth.entries()));
  return entry;
}

function getCaDigestForDate(dateKey = getDateKey()) {
  const monthKey = dateKey.slice(0, 7);
  const list = caDigestsByMonth.get(monthKey) || [];
  return list.find(d => d.date === dateKey) || null;
}

function getMonthlyCaDigests(monthKey = getMonthKey()) {
  return caDigestsByMonth.get(monthKey) || [];
}

function getAvailableCaMonths() {
  return Array.from(caDigestsByMonth.keys()).sort().reverse();
}

function isUserSubscribedToCa(chatId) {
  return !caOptOutSet.has(chatId);
}

function toggleUserCaSubscription(chatId) {
  if (caOptOutSet.has(chatId)) {
    caOptOutSet.delete(chatId);
  } else {
    caOptOutSet.add(chatId);
  }
  safeWriteJson(CA_SUBS_FILE, { optOut: Array.from(caOptOutSet) });
  return !caOptOutSet.has(chatId);
}

module.exports = {
  loadFeatureStores,
  // Zero-repeat
  filterNewQuestions,
  recordSeenQuestions,
  getRecentSeenHints,
  getSeenCount,
  clearSeenQuestions,
  // History & Workbooks
  addQuestionSetToHistory,
  getUserQuestionHistory,
  getHistorySetById,
  // Preferred AI Engine & Latency
  getUserPreferredEngine,
  setUserPreferredEngine,
  getProviderOrderForUser,
  recordProviderLatency,
  getAllProviderMetrics,
  // Current Affairs Archive
  getMonthKey,
  getDateKey,
  saveDailyCaDigest,
  getCaDigestForDate,
  getMonthlyCaDigests,
  getAvailableCaMonths,
  isUserSubscribedToCa,
  toggleUserCaSubscription
};

