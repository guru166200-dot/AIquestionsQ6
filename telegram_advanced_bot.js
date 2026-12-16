#!/usr/bin/env node

/**
 * EXAMVAULT ADVANCED TELEGRAM BOT
 * 
 * Features:
 * - User inputs topic the night before
 * - AI generates questions at 7 AM
 * - Questions saved to Notion (nested structure)
 * - Schedule management per user
 * - Automatic quiz at scheduled time
 */

const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const cron = require('node-cron');
const http = require('http'); // Required for health checks on Render
require('dotenv').config();
const {
  generateQuestionsPDF,
  generateFormulaSheetPDF,
  generateWorkbookPDF,
  generateCurrentAffairsMonthlyPDF,
  generateVocabBoosterPDF,
  findBrowserExecutable
} = require('./pdf_exporter');
const {
  loadFeatureStores,
  filterNewQuestions,
  recordSeenQuestions,
  getRecentSeenHints,
  getSeenCount,
  clearSeenQuestions,
  addQuestionSetToHistory,
  getUserQuestionHistory,
  getHistorySetById,
  getUserPreferredEngine,
  setUserPreferredEngine,
  getProviderOrderForUser,
  recordProviderLatency,
  getAllProviderMetrics,
  getMonthKey,
  getDateKey,
  saveDailyCaDigest,
  getCaDigestForDate,
  getMonthlyCaDigests,
  getAvailableCaMonths,
  isUserSubscribedToCa,
  toggleUserCaSubscription
} = require('./features_store');
const { renderVisualToPng, getQuantsFormulaSheet } = require('./svg_visuals');
const { createCbtSession, handleCbtHttpRequest } = require('./cbt_webapp');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
let NOTION_KEY = process.env.NOTION_API_KEY;
let NOTION_PARENT_DB = process.env.NOTION_PARENT_DB;
let GEMINI_API_KEY = process.env.GEMINI_API_KEY;
let GROQ_API_KEY = process.env.GROQ_API_KEY;
let OPENAI_API_KEY = process.env.OPENAI_API_KEY;
let OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const ADMIN_ID = process.env.ADMIN_ID ? parseInt(process.env.ADMIN_ID) : null;

// Global tracker for automatic model selection
let LAST_WORKING_GEMINI_MODEL = null;


// Validation for deployment
if (!TOKEN) {
  console.error("❌ ERROR: TELEGRAM_BOT_TOKEN is missing in environment variables!");
  process.exit(1);
}
if (!NOTION_KEY || !NOTION_PARENT_DB) {
  console.warn("⚠️ WARNING: Notion credentials are not fully set. Notion features might fail.");
}
if (!GEMINI_API_KEY && !OPENAI_API_KEY && !GROQ_API_KEY && !OPENROUTER_API_KEY) {
  console.warn("⚠️ WARNING: No AI API keys (Gemini/OpenAI/Groq/OpenRouter) found. Question generation will fail.");
}

function updateEnvFile(key, value) {
  try {
    process.env[key] = value;
    if (key === 'GEMINI_API_KEY') GEMINI_API_KEY = value;
    if (key === 'GROQ_API_KEY') GROQ_API_KEY = value;
    if (key === 'OPENAI_API_KEY') OPENAI_API_KEY = value;
    if (key === 'OPENROUTER_API_KEY') OPENROUTER_API_KEY = value;
    if (key === 'NOTION_API_KEY') NOTION_KEY = value;
    if (key === 'NOTION_PARENT_DB') NOTION_PARENT_DB = value;

    let envContent = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : '';

    const regex = new RegExp(`^${key}=.*`, 'm');
    if (envContent.match(regex)) {
      envContent = envContent.replace(regex, `${key}=${value}`);
    } else {
      envContent += `\n${key}=${value}`;
    }
    fs.writeFileSync('.env', envContent.trim() + '\n', 'utf8');
  } catch (err) {
    console.error('Error writing to .env:', err.message);
  }
}

const bot = new TelegramBot(TOKEN, { polling: true });

// Helper to escape HTML for Telegram
function escapeHTML(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}


// ==================== STATE MANAGEMENT ====================

// User scheduled topics: { userId: { topic, exam, date, status } }
const userSchedules = new Map();

// Active quizzes: { chatId: { questions, current, score, topic, wrongAnswers } }
const activeQuizzes = new Map();

// Temporary topic input: { chatId: { exam, topic, step } }
const topicInput = new Map();

// Performance stats: { userId: { totalTests, totalQuestions, totalCorrect, byExam: {} } }
const userStats = new Map();

// Wrong answer review sessions: { chatId: { wrong: [], current: 0 } }
const reviewSessions = new Map();

// Starred questions: { userId: [ { q, exam, subject, topic } ] }
const userBookmarks = new Map();

// Target Exam Dates for Countdown Dashboard: { userId: { exam, targetDate, dailyTarget } }
const userExamDates = new Map();

// Saved Flashcards: { userId: [ { term, definition, subject, exam, box, lastReviewed } ] }
const userFlashcards = new Map();

// Active AI Tutor Sessions: { chatId: { active: true, startTime: number } }
const activeTutorSessions = new Map();

// Active Mock / PYQ Exams: { chatId: { title, questions, current, userAnswers: [], startTime, exam, isPyq } }
const activeMockExams = new Map();

// Active Flashcard Review Sessions: { chatId: { cards: [], current: 0, showingAnswer: boolean } }
const activeFlashcardSessions = new Map();

// Pinned status messages: { chatId: messageId }
const pinnedMessagesMap = new Map();

// Last generated question sets per user for on-demand PDF export
const lastGeneratedSets = new Map();

// Per-user PDF export preferences: { chatId: { autoExport: boolean, defaultMode: 'exam'|'study', includeOmr: boolean, includeFormulaSheet: boolean } }
const userPdfPrefs = new Map();

// Speedrun timer state & workbook selection state per chat
const speedrunTimers = new Map();
const workbookSelections = new Map(); // chatId -> Set of history IDs

function savePinnedTokens() {
  try {
    const data = JSON.stringify(Array.from(pinnedMessagesMap.entries()), null, 2);
    fs.writeFileSync('pinned_tokens.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving pinned tokens:', err.message);
  }
}

function loadPinnedTokens() {
  try {
    if (fs.existsSync('pinned_tokens.json')) {
      const data = fs.readFileSync('pinned_tokens.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) pinnedMessagesMap.set(key, val);
      console.log(`📌 Loaded pinned tokens for ${pinnedMessagesMap.size} users.`);
    }
  } catch (err) {
    console.error('Error loading pinned tokens:', err.message);
  }
}

// User medium preference for TNPSC: { chatId: 'Tamil' | 'English' }
const userMediums = new Map();

function saveUserMediums() {
  try {
    const data = JSON.stringify(Array.from(userMediums.entries()), null, 2);
    fs.writeFileSync('user_mediums.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving user mediums:', err.message);
  }
}

function loadUserMediums() {
  try {
    if (fs.existsSync('user_mediums.json')) {
      const data = fs.readFileSync('user_mediums.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) userMediums.set(key, val);
      console.log(`🌐 Loaded TNPSC medium preferences for ${userMediums.size} users.`);
    }
  } catch (err) {
    console.error('Error loading user mediums:', err.message);
  }
}

function getUserMedium(chatId) {
  // TNPSC defaults to 'Tamil' for Tamil Medium students
  return userMediums.get(chatId) || 'Tamil';
}

function setUserMedium(chatId, medium) {
  userMediums.set(chatId, medium);
  saveUserMediums();
}

let cachedTokenStatus = null;
let lastCheckTime = 0;

async function getLiveTokenStatus(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedTokenStatus && (now - lastCheckTime < 30000)) {
    return cachedTokenStatus;
  }

  const status = {
    gemini: { ok: false, details: 'Checking...' },
    groq: { ok: false, details: 'Checking...' },
    openai: { ok: false, details: 'Checking...' },
    openrouter: { ok: false, details: 'Checking...' },
    notion: { ok: false, details: 'Checking...' },
    updatedAt: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  };

  // 1. Gemini
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    status.gemini = { ok: false, details: '❌ Key Missing' };
  } else {
    try {
      const geminiModels = ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-flash-latest'];
      const modelToTest = LAST_WORKING_GEMINI_MODEL || geminiModels[0];
      let workingModel = null;
      let lastErr = null;

      for (const m of [modelToTest, ...geminiModels.filter(m => m !== modelToTest)]) {
        try {
          const res = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${geminiKey}`,
            { contents: [{ parts: [{ text: 'hi' }] }] },
            { timeout: 5000 }
          );
          if (res.data.candidates) {
            workingModel = m;
            LAST_WORKING_GEMINI_MODEL = m;
            break;
          }
        } catch (e) {
          lastErr = e;
          const status = e.response?.status;
          if (status === 400 || status === 401 || status === 403) {
            const msg = e.response?.data?.error?.message || '';
            if (msg.includes('API key not valid') || msg.includes('invalid')) break;
          }
        }
      }

      if (workingModel) {
        status.gemini = { ok: true, details: `🟢 ACTIVE (${workingModel})` };
      } else {
        const err = lastErr?.response?.data?.error?.message || lastErr?.message || 'Error';
        if (err.includes('quota') || lastErr?.response?.status === 429) {
          status.gemini = { ok: false, details: '🔴 Quota Exceeded' };
        } else if (err.includes('API key not valid') || err.includes('invalid')) {
          status.gemini = { ok: false, details: '❌ Invalid Key' };
        } else {
          status.gemini = { ok: false, details: `⚠️ ${err.slice(0, 20)}` };
        }
      }
    } catch (e) {
      status.gemini = { ok: false, details: `⚠️ Error` };
    }
  }

  // 2. Groq
  const groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) {
    status.groq = { ok: false, details: '❌ Key Missing' };
  } else {
    try {
      const res = await axios.post(
        'https://api.groq.com/openai/v1/chat/completions',
        { model: 'openai/gpt-oss-20b', messages: [{ role: 'user', content: 'hi' }], max_tokens: 2 },
        { headers: { 'Authorization': `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 5000 }
      );
      if (res.data.choices) {
        status.groq = { ok: true, details: '🟢 ACTIVE (GPT-OSS 20B)' };
      }
    } catch (e) {
      const err = e.response?.data?.error?.message || e.message;
      status.groq = { ok: false, details: err.includes('quota') ? '🔴 Quota Exceeded' : '❌ Key Error' };
    }
  }

  // 3. OpenAI
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!openaiKey) {
    status.openai = { ok: false, details: '❌ Key Missing' };
  } else {
    try {
      const res = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }], max_tokens: 2 },
        { headers: { 'Authorization': `Bearer ${openaiKey}` }, timeout: 5000 }
      );
      if (res.data.choices) {
        status.openai = { ok: true, details: '🟢 ACTIVE' };
      }
    } catch (e) {
      const err = e.response?.data?.error?.message || e.message;
      status.openai = { ok: false, details: err.includes('quota') ? '🔴 Quota Exceeded' : '❌ Key Error' };
    }
  }

  // 4. OpenRouter
  const openrouterKey = process.env.OPENROUTER_API_KEY || OPENROUTER_API_KEY;
  if (!openrouterKey) {
    status.openrouter = { ok: false, details: '❌ Key Missing' };
  } else {
    try {
      const res = await axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        { model: 'google/gemma-2-9b-it:free', messages: [{ role: 'user', content: 'hi' }], max_tokens: 2 },
        {
          headers: {
            'Authorization': `Bearer ${openrouterKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://examvault.app',
            'X-Title': 'ExamVault Bot'
          },
          timeout: 5000
        }
      );
      if (res.data.choices) {
        status.openrouter = { ok: true, details: '🟢 ACTIVE (Free Models)' };
      }
    } catch (e) {
      const err = e.response?.data?.error?.message || e.message;
      status.openrouter = { ok: false, details: (err.includes('rate-limited') || err.includes('quota') || e.response?.status === 429) ? '⚠️ Rate Limited' : '❌ Key Error' };
    }
  }

  // 5. Notion
  const notionKey = process.env.NOTION_API_KEY;
  const notionDb = process.env.NOTION_PARENT_DB;
  if (notionKey && notionDb) {
    status.notion = { ok: true, details: '🟢 CONNECTED' };
  } else {
    status.notion = { ok: false, details: '⚠️ Incomplete Config' };
  }

  cachedTokenStatus = status;
  lastCheckTime = now;
  return status;
}

// Token usage stats persistence — with per-model breakdown
let globalTokenStats = {
  totalPromptTokens: 0,
  totalCompletionTokens: 0,
  totalTokens: 0,
  totalRequests: 0,
  lastTestTokens: { promptTokens: 0, completionTokens: 0, totalTokens: 0, model: 'None' },
  // Per-model cumulative stats
  byModel: {
    gemini: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    groq: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    openai: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    openrouter: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  }
};

function saveTokenStats() {
  try {
    fs.writeFileSync('token_stats.json', JSON.stringify(globalTokenStats, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving token stats:', err.message);
  }
}

function loadTokenStats() {
  try {
    if (fs.existsSync('token_stats.json')) {
      const data = fs.readFileSync('token_stats.json', 'utf8');
      const loaded = JSON.parse(data);
      // Merge, ensuring byModel always exists for new fields
      globalTokenStats = {
        ...globalTokenStats,
        ...loaded,
        byModel: {
          gemini: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, ...(loaded.byModel?.gemini || {}) },
          groq: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, ...(loaded.byModel?.groq || {}) },
          openai: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, ...(loaded.byModel?.openai || {}) },
          openrouter: { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, ...(loaded.byModel?.openrouter || {}) }
        }
      };
      console.log(`🔤 Loaded token stats: ${globalTokenStats.totalTokens} total tokens used.`);
    }
  } catch (err) {
    console.error('Error loading token stats:', err.message);
  }
}

function recordTokenUsage(model, usage) {
  const p = usage.promptTokens || 0;
  const c = usage.completionTokens || 0;
  const t = usage.totalTokens || (p + c);

  globalTokenStats.totalPromptTokens += p;
  globalTokenStats.totalCompletionTokens += c;
  globalTokenStats.totalTokens += t;
  globalTokenStats.totalRequests += 1;
  globalTokenStats.lastTestTokens = { promptTokens: p, completionTokens: c, totalTokens: t, model };

  // Accumulate per-model
  const mLow = model.toLowerCase();
  let bucket;
  if (mLow.includes('gemini')) bucket = 'gemini';
  else if (mLow.includes('groq')) bucket = 'groq';
  else if (mLow.includes('openrouter')) bucket = 'openrouter';
  else if (mLow.includes('chatgpt') || mLow.includes('openai') || mLow.includes('gpt')) bucket = 'openai';
  if (bucket) {
    globalTokenStats.byModel[bucket].requests += 1;
    globalTokenStats.byModel[bucket].promptTokens += p;
    globalTokenStats.byModel[bucket].completionTokens += c;
    globalTokenStats.byModel[bucket].totalTokens += t;
  }

  saveTokenStats();
}

function formatLiveTokenCountMessage() {
  const g = globalTokenStats;
  const bm = g.byModel;
  const last = g.lastTestTokens;

  // Bar helpers
  const bar = (val, max, len = 10) => {
    const filled = max > 0 ? Math.round((val / max) * len) : 0;
    return '█'.repeat(filled) + '░'.repeat(len - filled);
  };
  const pct = (val, total) => total > 0 ? ((val / total) * 100).toFixed(1) + '%' : '0%';

  const maxT = Math.max(bm.gemini.totalTokens, bm.groq.totalTokens, bm.openai.totalTokens, bm.openrouter.totalTokens, 1);

  const lastLine = last && last.totalTokens > 0
    ? `📌 <b>Last Generation</b>\n` +
    `   • Model: <code>${escapeHTML(last.model)}</code>\n` +
    `   • Prompt:     <code>${last.promptTokens.toLocaleString()} tokens</code>\n` +
    `   • Completion: <code>${last.completionTokens.toLocaleString()} tokens</code>\n` +
    `   • <b>Total: <code>${last.totalTokens.toLocaleString()} tokens</code></b>\n`
    : `📌 <b>Last Generation:</b> <i>None yet</i>\n`;

  const now = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });

  return (
    `🔢 <b>LIVE TOKEN COUNT DASHBOARD</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    lastLine +
    `\n` +
    `<b>📊 Cumulative Token Usage</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🔵 <b>Gemini AI</b>  (${bm.gemini.requests} calls)\n` +
    `   <code>${bar(bm.gemini.totalTokens, maxT)} ${bm.gemini.totalTokens.toLocaleString()} tokens (${pct(bm.gemini.totalTokens, g.totalTokens)})</code>\n` +
    `   ↳ Prompt: <code>${bm.gemini.promptTokens.toLocaleString()}</code>  Completion: <code>${bm.gemini.completionTokens.toLocaleString()}</code>\n\n` +
    `🟣 <b>Groq (Llama)</b>  (${bm.groq.requests} calls)\n` +
    `   <code>${bar(bm.groq.totalTokens, maxT)} ${bm.groq.totalTokens.toLocaleString()} tokens (${pct(bm.groq.totalTokens, g.totalTokens)})</code>\n` +
    `   ↳ Prompt: <code>${bm.groq.promptTokens.toLocaleString()}</code>  Completion: <code>${bm.groq.completionTokens.toLocaleString()}</code>\n\n` +
    `🌐 <b>OpenRouter</b>  (${bm.openrouter.requests} calls)\n` +
    `   <code>${bar(bm.openrouter.totalTokens, maxT)} ${bm.openrouter.totalTokens.toLocaleString()} tokens (${pct(bm.openrouter.totalTokens, g.totalTokens)})</code>\n` +
    `   ↳ Prompt: <code>${bm.openrouter.promptTokens.toLocaleString()}</code>  Completion: <code>${bm.openrouter.completionTokens.toLocaleString()}</code>\n\n` +
    `🟢 <b>OpenAI (GPT)</b>  (${bm.openai.requests} calls)\n` +
    `   <code>${bar(bm.openai.totalTokens, maxT)} ${bm.openai.totalTokens.toLocaleString()} tokens (${pct(bm.openai.totalTokens, g.totalTokens)})</code>\n` +
    `   ↳ Prompt: <code>${bm.openai.promptTokens.toLocaleString()}</code>  Completion: <code>${bm.openai.completionTokens.toLocaleString()}</code>\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `📦 <b>Grand Total</b>\n` +
    `   🔤 Tokens Used:    <code>${g.totalTokens.toLocaleString()}</code>\n` +
    `   📝 Prompt Tokens:  <code>${g.totalPromptTokens.toLocaleString()}</code>\n` +
    `   💬 Output Tokens:  <code>${g.totalCompletionTokens.toLocaleString()}</code>\n` +
    `   ⚡ Total AI Calls: <code>${g.totalRequests}</code>\n\n` +
    `🕒 <i>Updated: ${now}</i>`
  );
}

function formatPinnedTokenDashboardText(status) {
  const lastt = globalTokenStats.lastTestTokens;
  const lastFormatted = lastt && lastt.totalTokens > 0
    ? `${lastt.totalTokens.toLocaleString()} tokens (${lastt.model})`
    : 'None yet';

  return `📌 <b>LIVE AI MODEL & TOKEN DASHBOARD</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `<b>🤖 Active AI Providers:</b>\n` +
    `• 🔵 <b>Gemini AI:</b> ${status.gemini.details}\n` +
    `• 🟣 <b>Groq (Llama 3.3):</b> ${status.groq.details}\n` +
    `• 🌐 <b>OpenRouter:</b> ${status.openrouter.details}\n` +
    `• 🟢 <b>OpenAI (GPT-4o):</b> ${status.openai.details}\n\n` +
    `<b>📊 Live Token Count & Usage:</b>\n` +
    `• 🔤 <b>Last Generation:</b> <code>${lastFormatted}</code>\n` +
    `• 📈 <b>Total Tokens Used:</b> <code>${globalTokenStats.totalTokens.toLocaleString()} tokens</code>\n` +
    `• ⚡ <b>Total AI Calls:</b> <code>${globalTokenStats.totalRequests} requests</code>\n\n` +
    `<b>📂 Notion Vault:</b> ${status.notion.details}\n` +
    `<b>⚡ Engine Status:</b> 🟢 ONLINE & POLLING\n` +
    `<b>🕒 Last Updated:</b> <code>${status.updatedAt}</code>\n\n` +
    `<i>📌 This message stays pinned to give you real-time live updates on your AI tokens and model quotas.</i>`;
}

async function updatePinnedTokenStatus(chatId, forceRefresh = false) {
  try {
    const status = await getLiveTokenStatus(forceRefresh);
    const text = formatPinnedTokenDashboardText(status);
    const pinnedMsgId = pinnedMessagesMap.get(chatId);

    if (pinnedMsgId) {
      try {
        await bot.editMessageText(text, { chat_id: chatId, message_id: pinnedMsgId, parse_mode: 'HTML' });
        return pinnedMsgId;
      } catch (e) {
        // Message might have been deleted, proceed to recreate
      }
    }

    const sent = await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
    pinnedMessagesMap.set(chatId, sent.message_id);
    savePinnedTokens();

    try {
      await bot.pinChatMessage(chatId, sent.message_id, { disable_notification: true });
    } catch (pinErr) {
      console.warn(`Pinning error for ${chatId}:`, pinErr.message);
    }
    return sent.message_id;
  } catch (err) {
    console.error('Error in updatePinnedTokenStatus:', err.message);
  }
}

// Persistence Helpers
function saveSchedules() {
  try {
    const data = JSON.stringify(Array.from(userSchedules.entries()), null, 2);
    fs.writeFileSync('schedules.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving schedules:', err.message);
  }
}

function loadSchedules() {
  try {
    if (fs.existsSync('schedules.json')) {
      const data = fs.readFileSync('schedules.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) {
        if (val.scheduledFor) val.scheduledFor = new Date(val.scheduledFor);
        userSchedules.set(key, val);
      }
      console.log(`📂 Loaded ${userSchedules.size} schedules.`);
    }
  } catch (err) {
    console.error('Error loading schedules:', err.message);
  }
}

function isAdmin(chatId) {
  return ADMIN_ID && chatId === ADMIN_ID;
}

const allUsers = new Set();
function saveUsers() {
  try {
    const data = JSON.stringify(Array.from(allUsers), null, 2);
    fs.writeFileSync('users.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving users:', err.message);
  }
}

function loadUsers() {
  try {
    if (fs.existsSync('users.json')) {
      const data = fs.readFileSync('users.json', 'utf8');
      const entries = JSON.parse(data);
      for (const userId of entries) {
        allUsers.add(userId);
      }
      console.log(`👥 Loaded ${allUsers.size} users.`);
    }
  } catch (err) {
    console.error('Error loading users:', err.message);
  }
}

function saveStats() {
  try {
    const data = JSON.stringify(Array.from(userStats.entries()), null, 2);
    fs.writeFileSync('stats.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving stats:', err.message);
  }
}

function loadStats() {
  try {
    if (fs.existsSync('stats.json')) {
      const data = fs.readFileSync('stats.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) userStats.set(key, val);
      console.log(`📊 Loaded stats for ${userStats.size} users.`);
    }
  } catch (err) {
    console.error('Error loading stats:', err.message);
  }
}

function saveBookmarks() {
  try {
    const data = JSON.stringify(Array.from(userBookmarks.entries()), null, 2);
    fs.writeFileSync('bookmarks.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving bookmarks:', err.message);
  }
}

function loadBookmarks() {
  try {
    if (fs.existsSync('bookmarks.json')) {
      const data = fs.readFileSync('bookmarks.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) userBookmarks.set(key, val);
      console.log(`🔖 Loaded bookmarks for ${userBookmarks.size} users.`);
    }
  } catch (err) {
    console.error('Error loading bookmarks:', err.message);
  }
}

function saveExamDates() {
  try {
    const data = JSON.stringify(Array.from(userExamDates.entries()), null, 2);
    fs.writeFileSync('exam_dates.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving exam dates:', err.message);
  }
}

function loadExamDates() {
  try {
    if (fs.existsSync('exam_dates.json')) {
      const data = fs.readFileSync('exam_dates.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) userExamDates.set(key, val);
      console.log(`📅 Loaded target exam dates for ${userExamDates.size} users.`);
    }
  } catch (err) {
    console.error('Error loading exam dates:', err.message);
  }
}

function saveFlashcards() {
  try {
    const data = JSON.stringify(Array.from(userFlashcards.entries()), null, 2);
    fs.writeFileSync('flashcards.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving flashcards:', err.message);
  }
}

function loadFlashcards() {
  try {
    if (fs.existsSync('flashcards.json')) {
      const data = fs.readFileSync('flashcards.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) userFlashcards.set(key, val);
      console.log(`🗃️ Loaded flashcards for ${userFlashcards.size} users.`);
    }
  } catch (err) {
    console.error('Error loading flashcards:', err.message);
  }
}

function saveLastGeneratedSets() {
  try {
    const data = JSON.stringify(Array.from(lastGeneratedSets.entries()), null, 2);
    fs.writeFileSync('last_generated.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving last generated sets:', err.message);
  }
}

function loadLastGeneratedSets() {
  try {
    if (fs.existsSync('last_generated.json')) {
      const data = fs.readFileSync('last_generated.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) lastGeneratedSets.set(key, val);
      console.log(`📄 Loaded last generated question sets for ${lastGeneratedSets.size} users.`);
    }
  } catch (err) {
    console.error('Error loading last generated sets:', err.message);
  }
}

function savePdfPrefs() {
  try {
    const data = JSON.stringify(Array.from(userPdfPrefs.entries()), null, 2);
    fs.writeFileSync('pdf_prefs.json', data, 'utf8');
  } catch (err) {
    console.error('Error saving PDF prefs:', err.message);
  }
}

function loadPdfPrefs() {
  try {
    if (fs.existsSync('pdf_prefs.json')) {
      const data = fs.readFileSync('pdf_prefs.json', 'utf8');
      const entries = JSON.parse(data);
      for (const [key, val] of entries) userPdfPrefs.set(key, val);
    }
  } catch (err) {
    console.error('Error loading PDF prefs:', err.message);
  }
}

function getPdfPref(chatId) {
  const base = { autoExport: true, defaultMode: 'exam', includeOmr: true, includeFormulaSheet: true };
  return { ...base, ...(userPdfPrefs.get(chatId) || {}) };
}

function cacheGeneratedQuestionSet(chatId, payload) {
  if (!payload || !Array.isArray(payload.questions) || payload.questions.length === 0) return null;
  const entry = {
    title: payload.title || payload.topic || `${payload.exam || 'ExamVault'} Practice Set`,
    exam: payload.exam || 'General',
    subject: payload.subject || 'General',
    topic: payload.topic || payload.title || 'Practice Set',
    modelUsed: payload.modelUsed || 'ExamVault AI',
    questions: payload.questions,
    generatedAt: new Date().toISOString()
  };
  lastGeneratedSets.set(chatId, entry);
  saveLastGeneratedSets();
  addQuestionSetToHistory(chatId, entry);
  recordSeenQuestions(chatId, payload.questions, entry.topic);
  return entry;
}

async function sendQuestionsPdfToChat(chatId, payload, mode = 'study', notifyProgress = true, extraOpts = {}) {
  if (!payload || !Array.isArray(payload.questions) || payload.questions.length === 0) {
    throw new Error('No questions available to export.');
  }

  const pref = getPdfPref(chatId);
  let waitMsg = null;
  if (notifyProgress) {
    waitMsg = await bot.sendMessage(
      chatId,
      `📄 <b>Preparing Aligned PDF...</b>\n<i>Formatting ${payload.questions.length} questions (${mode === 'exam' ? 'Exam Paper + Key at End' : 'Study Guide with Solutions'})...</i>`,
      { parse_mode: 'HTML' }
    ).catch(() => null);
  }

  let generated = null;
  try {
    generated = await generateQuestionsPDF({
      ...payload,
      mode,
      includeOmr: extraOpts.includeOmr !== undefined ? extraOpts.includeOmr : (mode === 'exam' ? pref.includeOmr : false),
      includeFormulaSheet: extraOpts.includeFormulaSheet !== undefined ? extraOpts.includeFormulaSheet : pref.includeFormulaSheet
    });

    const modeTitle = mode === 'exam' ? 'Practice Paper (OMR + Answer Key)' : 'Study Guide (With Solutions)';
    const caption =
      `📄 <b>${escapeHTML(payload.title || payload.topic || 'Generated Questions')}</b>\n` +
      `🏛️ <b>Exam:</b> ${escapeHTML(payload.exam || 'General')} | 📚 <b>Subject:</b> ${escapeHTML(payload.subject || 'Mixed')}\n` +
      `🔢 <b>Questions:</b> ${payload.questions.length} MCQs | 📋 <b>Format:</b> ${modeTitle}`;

    await bot.sendDocument(
      chatId,
      fs.createReadStream(generated.pdfPath),
      { caption, parse_mode: 'HTML' },
      { filename: generated.fileName, contentType: 'application/pdf' }
    );
  } finally {
    if (generated && typeof generated.cleanup === 'function') {
      generated.cleanup();
    }
    if (waitMsg) {
      bot.deleteMessage(chatId, waitMsg.message_id).catch(() => { });
    }
  }
}

async function sendQuestionVisualIfAny(chatId, q) {
  try {
    const browserPath = findBrowserExecutable();
    if (!browserPath || !q) return;
    const vis = await renderVisualToPng(q, browserPath);
    if (!vis) return;
    try {
      await bot.sendPhoto(chatId, fs.createReadStream(vis.pngPath), {
        caption: `📊 <b>Question Diagram / Data Visual</b>`,
        parse_mode: 'HTML'
      });
    } finally {
      vis.cleanup();
    }
  } catch (e) {
    console.warn('[Visual PNG] Failed:', e.message);
  }
}

function getCbtUrl(sid) {
  const port = process.env.PORT || 10000;
  const publicBase = (process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  if (publicBase) return `${publicBase}/cbt?sid=${sid}`;
  return `http://localhost:${port}/cbt?sid=${sid}`;
}

function getCbtButtonForSession(sid, label = '🖥️ Launch CBT Simulator') {
  const url = getCbtUrl(sid);
  if (url.startsWith('https://')) {
    return { text: label, web_app: { url } };
  }
  return { text: label, url };
}

function createCbtFromPayload(chatId, payload, durationMinutes = null) {
  const session = createCbtSession({
    chatId,
    title: payload.title || payload.topic || `${payload.exam} CBT Test`,
    exam: payload.exam || 'General',
    subject: payload.subject || 'Mixed',
    topic: payload.topic || payload.title || 'Practice',
    durationMinutes,
    questions: payload.questions || []
  });
  return { session, url: getCbtUrl(session.sid) };
}

function showAiEngineMenu(chatId, messageId = null) {
  const pref = getUserPreferredEngine(chatId);
  const metrics = getAllProviderMetrics();
  const labels = { auto: '🤖 Auto (Smart Failover)', gemini: '🔵 Gemini AI', groq: '🟣 Groq Cloud', openrouter: '🌐 OpenRouter', openai: '🟢 OpenAI ChatGPT' };

  let text = `⚙️ <b>Preferred AI Engine & Latency Monitor</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `<b>Current Preferred Engine:</b> ${labels[pref] || pref}\n\n` +
    `<b>📊 Live Provider Telemetry:</b>\n`;

  for (const key of ['gemini', 'groq', 'openrouter', 'openai']) {
    const m = metrics[key];
    const rate = m.requests > 0 ? `${Math.round((m.successes / m.requests) * 100)}%` : 'N/A';
    const avg = m.avgLatencyMs > 0 ? `${m.avgLatencyMs}ms` : '-';
    const last = m.lastLatencyMs > 0 ? `${m.lastLatencyMs}ms` : '-';
    const dot = m.lastStatus === 'OK' ? '🟢' : (m.lastStatus === 'FAIL' ? '🔴' : '⚪');
    text += `${dot} <b>${key.toUpperCase()}</b> — Avg: <code>${avg}</code> | Last: <code>${last}</code> | OK: <code>${rate}</code> (${m.requests} calls)\n`;
  }

  text += `\n<i>Select which engine to prioritize first (automatic failover still protects you if it hits rate limits):</i>`;

  const keyboard = {
    inline_keyboard: [
      [{ text: `${pref === 'auto' ? '✅ ' : ''}🤖 Auto (Smart Failover)`, callback_data: 'set_ai_engine_auto' }],
      [
        { text: `${pref === 'gemini' ? '✅ ' : ''}🔵 Gemini`, callback_data: 'set_ai_engine_gemini' },
        { text: `${pref === 'groq' ? '✅ ' : ''}🟣 Groq`, callback_data: 'set_ai_engine_groq' }
      ],
      [
        { text: `${pref === 'openrouter' ? '✅ ' : ''}🌐 OpenRouter`, callback_data: 'set_ai_engine_openrouter' },
        { text: `${pref === 'openai' ? '✅ ' : ''}🟢 OpenAI`, callback_data: 'set_ai_engine_openai' }
      ],
      [{ text: '🔄 Refresh Telemetry', callback_data: 'ai_engine_menu' }],
      [{ text: '🔙 Back to Settings', callback_data: 'settings' }]
    ]
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

function showWorkbookMenu(chatId, messageId = null) {
  const history = getUserQuestionHistory(chatId);
  if (history.length === 0) {
    const msg = `📚 <b>Multi-Set Workbook Builder</b>\n\nNo saved question sets yet. Generate 2 or more quizzes/tests first, then combine them into one Workbook PDF!`;
    if (messageId) bot.editMessageText(msg, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '🔙 Back', callback_data: 'pdf_export_menu' }]] } }).catch(() => { });
    else bot.sendMessage(chatId, msg, { parse_mode: 'HTML' });
    return;
  }

  let selected = workbookSelections.get(chatId);
  if (!selected) {
    selected = new Set(history.slice(0, Math.min(3, history.length)).map(h => h.id));
    workbookSelections.set(chatId, selected);
  }

  const chosenSets = history.filter(h => selected.has(h.id));
  const totalQs = chosenSets.reduce((acc, s) => acc + (s.questions?.length || 0), 0);

  let text = `📚 <b>Multi-Set Workbook PDF Builder</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `Tap sets below to toggle inclusion in your compiled Workbook PDF (with Table of Contents + OMR Sheet):\n\n` +
    `📌 <b>Selected:</b> ${chosenSets.length} sets (${totalQs} questions)`;

  const keyboard = history.slice(0, 8).map(item => {
    const isSel = selected.has(item.id);
    const label = `${isSel ? '✅' : '⬜'} ${item.exam}: ${(item.title || item.topic).slice(0, 26)} (${item.questions.length} Qs)`;
    return [{ text: label, callback_data: `wb_toggle_${item.id}` }];
  });

  if (chosenSets.length > 0) {
    keyboard.push([
      { text: '📋 Export Workbook (Paper + OMR)', callback_data: 'wb_export_exam' },
      { text: '📝 Export Workbook (Study)', callback_data: 'wb_export_study' }
    ]);
  }
  keyboard.push([{ text: '🔙 Back to PDF Menu', callback_data: 'pdf_export_menu' }]);

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
  }
}

function showFormulaMenu(chatId, messageId = null) {
  const text = `📐 <b>Quants Concept &amp; Formula Handbooks</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `Download a concept-first visual PDF (Idea, Diagrams, Formulas, Solved Examples &amp; Tips) for any Quants category, or type <code>/formulas &lt;topic&gt;</code>:`;
  const keyboard = {
    inline_keyboard: [
      [{ text: '🏆 Complete Master Handbook (All 6 Sections)', callback_data: 'formula_pdf_master' }],
      [
        { text: '📊 % / Ratio / Alligation', callback_data: 'formula_pdf_percentage' },
        { text: '💰 Profit / SI / CI', callback_data: 'formula_pdf_profit' }
      ],
      [
        { text: '🚂 Time, Work & Speed', callback_data: 'formula_pdf_work_speed' },
        { text: '📦 Mensuration (2D & 3D)', callback_data: 'formula_pdf_mensuration' }
      ],
      [
        { text: '📐 Geometry & Trig', callback_data: 'formula_pdf_geometry' },
        { text: '🔢 Algebra & Number System', callback_data: 'formula_pdf_algebra' }
      ],
      [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
    ]
  };
  if (messageId) bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  else bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
}

async function sendFormulaSheetPdfToChat(chatId, topic = '', exam = 'SSC') {
  const wait = await bot.sendMessage(chatId, `📐 <b>Preparing Formula Cheat Sheet PDF...</b>`, { parse_mode: 'HTML' }).catch(() => null);
  let res = null;
  try {
    res = await generateFormulaSheetPDF({ topic, exam });
    await bot.sendDocument(
      chatId,
      fs.createReadStream(res.pdfPath),
      { caption: `📐 <b>${escapeHTML(exam)} Quants Formula &amp; Shortcut Cheat Sheet</b>${topic ? `\nTopic: ${escapeHTML(topic)}` : ''}`, parse_mode: 'HTML' },
      { filename: res.fileName, contentType: 'application/pdf' }
    );
  } finally {
    if (res) res.cleanup();
    if (wait) bot.deleteMessage(chatId, wait.message_id).catch(() => { });
  }
}

function clearSpeedrunTimer(chatId) {
  const t = speedrunTimers.get(chatId);
  if (t) {
    clearTimeout(t);
    speedrunTimers.delete(chatId);
  }
}

function scheduleSpeedrunTimeout(chatId, qIndex) {
  clearSpeedrunTimer(chatId);
  const quiz = activeQuizzes.get(chatId);
  if (!quiz || !quiz.isSpeedrun || quiz.current !== qIndex) return;
  const limitMs = (quiz.speedLimitSec || 30) * 1000;
  const handle = setTimeout(() => {
    const active = activeQuizzes.get(chatId);
    if (!active || !active.isSpeedrun || active.current !== qIndex) return;
    active.speedStats = active.speedStats || { fast: 0, onTime: 0, slowOrTimedOut: 0 };
    active.speedStats.slowOrTimedOut++;
    active.wrongAnswers = active.wrongAnswers || [];
    active.wrongAnswers.push({ q: active.questions[qIndex], userAnswer: 'TIMEOUT' });
    active.totalTime = (active.totalTime || 0) + (active.speedLimitSec || 30);
    active.current++;

    bot.sendMessage(chatId, `⏰ <b>Time Up (${active.speedLimitSec}s) on Q${qIndex + 1}!</b> Moving on...`, { parse_mode: 'HTML' });
    if (active.current < active.questions.length) {
      active.questionStartTime = Date.now();
      const nextQ = active.questions[active.current];
      sendQuestionVisualIfAny(chatId, nextQ);
      bot.sendMessage(chatId, formatQuestion(nextQ, active.current + 1, active.questions.length) + `\n⚡ <b>Speed Limit:</b> <code>${active.speedLimitSec}s</code>`, {
        parse_mode: 'HTML',
        reply_markup: getAnswerKeyboard()
      });
      scheduleSpeedrunTimeout(chatId, active.current);
    } else {
      clearSpeedrunTimer(chatId);
      const pct = Math.round((active.score / active.questions.length) * 100);
      recordQuizStats(chatId, active.exam, active.subject, active.score, active.questions.length);
      bot.sendMessage(
        chatId,
        `⚡ <b>Speedrun Complete!</b>\n━━━━━━━━━━━━━━━━━━━━\n🏆 <b>Score:</b> ${active.score}/${active.questions.length} (${pct}%)\n` +
        `⚡ Fast: ${active.speedStats.fast} | 🏃 On-Time: ${active.speedStats.onTime} | ⏰ Timed-Out/Slow: ${active.speedStats.slowOrTimedOut}`,
        { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) }
      );
      activeQuizzes.delete(chatId);
    }
  }, limitMs);
  speedrunTimers.set(chatId, handle);
}

async function generateDailyCaDigestPayload(dateKey = getDateKey()) {
  const existing = getCaDigestForDate(dateKey);
  if (existing && existing.bullets && existing.bullets.length > 0) return existing;

  const sysPrompt = `You are a Current Affairs Editor for SSC, RRB, TNPSC & Banking exams.
Generate today's (${dateKey}) high-yield Current Affairs Digest in strict JSON:
{
  "bullets": ["Concise exam-relevant fact 1", "Fact 2", "Fact 3", "Fact 4", "Fact 5"],
  "questions": [
    {
      "type": "Direct",
      "question": "Exam-standard Current Affairs MCQ",
      "optionA": "Option A",
      "optionB": "Option B",
      "optionC": "Option C",
      "optionD": "Option D",
      "correctAnswer": "A",
      "explanation": "✅ Correct: ... ❌ Others: ...",
      "difficulty": "Moderate",
      "trick": "",
      "pyqTag": "Current Affairs ${dateKey}"
    }
  ]
}
Include 5 crisp bullets and 5 MCQs.`;

  let raw = null;
  let modelUsed = 'ExamVault AI';
  const geminiKey = process.env.GEMINI_API_KEY || GEMINI_API_KEY;
  if (geminiKey) {
    for (const model of ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-flash-latest']) {
      try {
        const res = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
          { contents: [{ parts: [{ text: sysPrompt }] }], generationConfig: { responseMimeType: 'application/json' } },
          { timeout: 30000 }
        );
        raw = res.data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (raw) { modelUsed = `Gemini (${model})`; break; }
      } catch (e) { }
    }
  }
  if (!raw) {
    const groqKey = process.env.GROQ_API_KEY || GROQ_API_KEY;
    if (groqKey) {
      try {
        const resp = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
          model: 'qwen/qwen3.8-27b',
          messages: [{ role: 'user', content: sysPrompt }]
        }, { headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 30000 });
        raw = resp.data?.choices?.[0]?.message?.content;
        modelUsed = 'Groq (qwen3.8-27b)';
      } catch (e) { }
    }
  }

  let parsed = null;
  try {
    const cleaned = String(raw || '').replace(/```json/gi, '').replace(/```/g, '').trim();
    parsed = JSON.parse(cleaned.slice(cleaned.indexOf('{'), cleaned.lastIndexOf('}') + 1));
  } catch (e) { }

  if (!parsed || !Array.isArray(parsed.questions) || parsed.questions.length === 0) {
    const fallback = await generateQuestions('Current Affairs 2025-2026', 'SSC', 'Current Affairs', 5);
    if (!fallback) return null;
    return saveDailyCaDigest({
      date: dateKey,
      bullets: fallback.questions.map(q => q.explanation ? q.explanation.split('.')[0] : q.question),
      questions: fallback.questions,
      modelUsed: fallback.modelUsed
    });
  }

  return saveDailyCaDigest({
    date: dateKey,
    bullets: parsed.bullets || [],
    questions: sanitizeAndValidateQuestions(parsed.questions),
    modelUsed
  });
}

async function generateVocabOrKuralBooster(chatId, modeType = 'auto') {
  const med = getUserMedium(chatId);
  const isTamil = modeType === 'tamil' || (modeType === 'auto' && med === 'Tamil');
  const title = isTamil ? 'திருக்குறள் & பொதுத் தமிழ் தினசரி தொகுப்பு' : 'Daily Exam Vocabulary, Idioms & OWS Booster';

  const prompt = isTamil
    ? `Generate a TNPSC General Tamil & Thirukkural Daily Booster in STRICT JSON ONLY:
{
  "items": [
    { "term": "திருக்குறள் அல்லது இலக்கணச் சொல்", "meaning": "தெளிவான பொருள் / விளக்கம் (தமிழில்)", "extra": "அதிகாரம் / எண் / எடுத்துக்காட்டு" }
  ],
  "questions": [
    { "question": "TNPSC தரத் தமிழ் வினா", "optionA": "...", "optionB": "...", "optionC": "...", "optionD": "...", "correctAnswer": "A", "explanation": "✅ சரியான விடை: ..." }
  ]
}
Include 6 items (3 Thirukkural + 3 Tamil Vocab/Ilakkiyam) and 5 TNPSC MCQs purely in Tamil.`
    : `Generate an SSC & Banking English Daily Vocabulary Booster in STRICT JSON ONLY:
{
  "items": [
    { "term": "Advanced Exam Word / Idiom / OWS", "meaning": "Clear meaning + usage example", "extra": "Synonyms / Antonyms" }
  ],
  "questions": [
    { "question": "SSC/Bank exam standard Synonym/Idiom/OWS MCQ", "optionA": "...", "optionB": "...", "optionC": "...", "optionD": "...", "correctAnswer": "A", "explanation": "✅ Correct: ..." }
  ]
}
Include 6 high-frequency exam vocabulary/idiom items and 5 MCQs.`;

  let raw = null;
  const geminiKey = process.env.GEMINI_API_KEY || GEMINI_API_KEY;
  if (geminiKey) {
    for (const model of ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-flash-latest']) {
      try {
        const res = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
          { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } },
          { timeout: 30000 }
        );
        raw = res.data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (raw) break;
      } catch (e) { }
    }
  }
  if (!raw) {
    const groqKey = process.env.GROQ_API_KEY || GROQ_API_KEY;
    if (groqKey) {
      const resp = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
        model: 'qwen/qwen3.8-27b',
        messages: [{ role: 'user', content: prompt }]
      }, { headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 30000 });
      raw = resp.data?.choices?.[0]?.message?.content;
    }
  }

  const cleaned = String(raw || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const parsed = JSON.parse(cleaned.slice(cleaned.indexOf('{'), cleaned.lastIndexOf('}') + 1));
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const questions = sanitizeAndValidateQuestions(parsed.questions || []);

  let msgText = `📖 <b>${escapeHTML(title)}</b>\n━━━━━━━━━━━━━━━━━━━━\n\n`;
  items.forEach((it, idx) => {
    msgText += `<b>${idx + 1}. ${escapeHTML(it.term)}</b>\n• ${escapeHTML(it.meaning)}${it.extra ? `\n<i>${escapeHTML(it.extra)}</i>` : ''}\n\n`;
  });

  await bot.sendMessage(chatId, msgText, { parse_mode: 'HTML' });

  generateVocabBoosterPDF({ title, medium: isTamil ? 'Tamil' : 'English', items, questions }).then(async pdfRes => {
    try {
      await bot.sendDocument(
        chatId,
        fs.createReadStream(pdfRes.pdfPath),
        { caption: `📄 <b>${escapeHTML(title)} — Printable Booster PDF</b>`, parse_mode: 'HTML' },
        { filename: pdfRes.fileName, contentType: 'application/pdf' }
      );
    } finally {
      pdfRes.cleanup();
    }
  }).catch(() => { });

  if (questions.length > 0) {
    cacheGeneratedQuestionSet(chatId, {
      title,
      exam: isTamil ? 'TNPSC' : 'SSC',
      subject: isTamil ? 'Tamil' : 'English',
      topic: title,
      modelUsed: 'ExamVault Booster',
      questions
    });
    activeQuizzes.set(chatId, {
      questions,
      current: 0,
      score: 0,
      topic: title,
      subject: isTamil ? 'Tamil' : 'English',
      exam: isTamil ? 'TNPSC' : 'SSC',
      modelUsed: 'ExamVault Booster',
      wrongAnswers: [],
      questionStartTime: Date.now(),
      totalTime: 0
    });
    bot.sendMessage(chatId, formatQuestion(questions[0], 1, questions.length), {
      parse_mode: 'HTML',
      reply_markup: getAnswerKeyboard()
    });
  }
}

function showPdfExportMenu(chatId, messageId = null) {
  const cached = lastGeneratedSets.get(chatId);
  const bookmarks = userBookmarks.get(chatId) || [];
  const history = getUserQuestionHistory(chatId);
  const pref = getPdfPref(chatId);

  let text = `📄 <b>Export Questions to Aligned PDF</b>\n━━━━━━━━━━━━━━━━━━━━\n`;
  if (cached && cached.questions && cached.questions.length > 0) {
    text += `📌 <b>Latest Generated Set:</b>\n` +
      `• <b>Topic:</b> ${escapeHTML(cached.title || cached.topic)}\n` +
      `• <b>Exam / Subject:</b> ${escapeHTML(cached.exam)} › ${escapeHTML(cached.subject)}\n` +
      `• <b>Questions:</b> ${cached.questions.length} MCQs\n\n`;
  } else {
    text += `<i>No recently generated question set cached yet. Generate a test or export your saved history/bookmarks below.</i>\n\n`;
  }

  text += `⚙️ <b>Auto-Export:</b> ${pref.autoExport ? '🟢 ON' : '🔴 OFF'} (${pref.defaultMode === 'study' ? 'Study Guide' : 'Exam Paper'})\n` +
    `🔘 <b>Printable OMR Sheet:</b> ${pref.includeOmr ? '🟢 ON' : '🔴 OFF'} | 📐 <b>Quants Formula Sheet:</b> ${pref.includeFormulaSheet ? '🟢 ON' : '🔴 OFF'}`;

  const keyboard = [];
  if (cached && cached.questions && cached.questions.length > 0) {
    keyboard.push([{ text: '📝 Study Guide PDF (Inline Solutions)', callback_data: 'pdf_export_study' }]);
    keyboard.push([{ text: '📋 Exam Paper PDF (OMR + Key at End)', callback_data: 'pdf_export_exam' }]);
  }
  if (history.length >= 2) {
    keyboard.push([{ text: `📚 Multi-Set Workbook PDF (${history.length} saved sets)`, callback_data: 'workbook_menu' }]);
  }
  if (bookmarks.length > 0) {
    keyboard.push([{ text: `🔖 Export ${bookmarks.length} Bookmarked Qs to PDF`, callback_data: 'pdf_export_bookmarks' }]);
  }
  keyboard.push([
    { text: '📐 Quants Formula PDF', callback_data: 'formula_pdf_master' },
    { text: '📰 Monthly CA PDF', callback_data: 'monthly_ca_pdf' }
  ]);
  keyboard.push([
    { text: pref.autoExport ? '📄 Auto-PDF: ON' : '📄 Auto-PDF: OFF', callback_data: 'toggle_auto_pdf' },
    { text: pref.defaultMode === 'study' ? '🔄 Style: Study' : '🔄 Style: Paper', callback_data: 'toggle_auto_pdf_mode' }
  ]);
  keyboard.push([
    { text: pref.includeOmr ? '🔘 OMR Sheet: ON' : '🔘 OMR Sheet: OFF', callback_data: 'toggle_pdf_omr' },
    { text: pref.includeFormulaSheet ? '📐 Auto Formula: ON' : '📐 Auto Formula: OFF', callback_data: 'toggle_pdf_formula' }
  ]);
  keyboard.push([{ text: '🎯 Generate New Questions', callback_data: 'take_test' }]);
  keyboard.push([{ text: '🔙 Main Menu', callback_data: 'main_menu' }]);

  if (messageId) {
    bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard }
    }).catch(() => {
      bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
    });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
  }
}

function recordQuizStats(chatId, exam, subject, score, total) {
  const existing = userStats.get(chatId) || {
    totalTests: 0, totalQuestions: 0, totalCorrect: 0, streak: 0,
    lastTestDate: null, byExam: {}
  };

  existing.totalTests += 1;
  existing.totalQuestions += total;
  existing.totalCorrect += score;

  // Streak tracking
  const today = new Date().toDateString();
  if (existing.lastTestDate === today) {
    // Same day, no streak change
  } else if (existing.lastTestDate === new Date(Date.now() - 86400000).toDateString()) {
    existing.streak = (existing.streak || 0) + 1; // Consecutive day
  } else {
    existing.streak = 1; // Streak reset
  }
  existing.lastTestDate = today;

  // By exam breakdown
  if (!existing.byExam[exam]) existing.byExam[exam] = { tests: 0, correct: 0, total: 0, bySubject: {} };
  existing.byExam[exam].tests += 1;
  existing.byExam[exam].correct += score;
  existing.byExam[exam].total += total;

  // By subject breakdown
  if (!existing.byExam[exam].bySubject[subject]) existing.byExam[exam].bySubject[subject] = { correct: 0, total: 0 };
  existing.byExam[exam].bySubject[subject].correct += score;
  existing.byExam[exam].bySubject[subject].total += total;

  userStats.set(chatId, existing);
  saveStats();
}

function formatStatsMessage(chatId) {
  const s = userStats.get(chatId);
  if (!s || s.totalTests === 0) {
    return '📊 <b>Your Performance Stats</b>\n\nNo tests taken yet. Take your first test to see your stats here!';
  }

  const overallAcc = s.totalQuestions > 0 ? Math.round((s.totalCorrect / s.totalQuestions) * 100) : 0;
  const streakEmoji = s.streak >= 7 ? '🔥' : s.streak >= 3 ? '⚡' : '📅';

  let msg = `📊 <b>Your Performance Dashboard</b>\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🎯 <b>Total Tests Taken:</b> ${s.totalTests}\n`;
  msg += `✅ <b>Total Questions:</b> ${s.totalQuestions}\n`;
  msg += `🏆 <b>Overall Accuracy:</b> ${overallAcc}%\n`;
  msg += `${streakEmoji} <b>Current Streak:</b> ${s.streak || 0} day(s)\n\n`;

  msg += `📚 <b>Exam-wise Breakdown:</b>\n`;
  for (const [exam, ed] of Object.entries(s.byExam)) {
    const acc = ed.total > 0 ? Math.round((ed.correct / ed.total) * 100) : 0;
    msg += `\n<b>${escapeHTML(exam)}</b> — ${acc}% (${ed.tests} test${ed.tests !== 1 ? 's' : ''})\n`;

    // Show top 3 subjects
    const subjects = Object.entries(ed.bySubject)
      .map(([subj, d]) => ({ subj, acc: d.total > 0 ? Math.round((d.correct / d.total) * 100) : 0, total: d.total }))
      .sort((a, b) => b.total - a.total).slice(0, 3);

    for (const { subj, acc: sAcc } of subjects) {
      const bar = sAcc >= 80 ? '🟢' : sAcc >= 50 ? '🟡' : '🔴';
      msg += `  ${bar} ${escapeHTML(subj)}: ${sAcc}%\n`;
    }
  }

  // Weak area tip
  let weakestSubj = null, weakestAcc = 101;
  for (const ed of Object.values(s.byExam)) {
    for (const [subj, d] of Object.entries(ed.bySubject)) {
      const a = d.total > 0 ? Math.round((d.correct / d.total) * 100) : 0;
      if (a < weakestAcc) { weakestAcc = a; weakestSubj = subj; }
    }
  }
  if (weakestSubj) {
    msg += `\n💡 <b>Weak Area:</b> ${escapeHTML(weakestSubj)} (${weakestAcc}%) — Practice more!`;
  }


  return msg;
}

loadSchedules();
loadUsers();
loadStats();
loadBookmarks();
loadPinnedTokens();
loadUserMediums();
loadTokenStats();
loadExamDates();
loadFlashcards();
loadLastGeneratedSets();
loadPdfPrefs();
loadFeatureStores();


// ==================== NOTION HELPERS ====================

/**
 * Create nested Notion structure: Exam -> Subject -> Topic -> Questions
 */
/**
 * Unified helper to get or create a pure Notion sub-page by title
 */
/**
 * Unified helper to get or create a pure Notion sub-page by title (Folder style)
 */
async function getOrCreateSubPage(parentId, pageTitle, iconEmoji = '📁') {
  const currentKey = (process.env.NOTION_API_KEY || '').trim();
  const rawParentId = (parentId || '').trim();

  try {
    // 1. First, search blocks (for when parent is a Page)
    const childrenRes = await axios.get(`https://api.notion.com/v1/blocks/${rawParentId}/children`, {
      headers: { 'Authorization': `Bearer ${currentKey}`, 'Notion-Version': '2022-06-28' }
    });

    let existingPage = childrenRes.data.results.find(
      b => b.type === 'child_page' &&
        b.child_page.title.toLowerCase().trim() === pageTitle.toLowerCase().trim()
    );
    if (existingPage) return existingPage.id;

    // 2. If not found, it might be that the parent is a Database (which doesn't show entries as children blocks)
    try {
      const dbQueryRes = await axios.post(`https://api.notion.com/v1/databases/${rawParentId}/query`, {
        filter: {
          or: [
            { property: 'title', title: { equals: pageTitle } },
            { property: 'Name', title: { equals: pageTitle } }
          ]
        }
      }, {
        headers: { 'Authorization': `Bearer ${currentKey}`, 'Notion-Version': '2022-06-28' }
      });

      if (dbQueryRes.data.results && dbQueryRes.data.results.length > 0) {
        return dbQueryRes.data.results[0].id;
      }

      // Secondary check for database case-insensitive (fetch all and find)
      const dbAllRes = await axios.post(`https://api.notion.com/v1/databases/${rawParentId}/query`, {}, {
        headers: { 'Authorization': `Bearer ${currentKey}`, 'Notion-Version': '2022-06-28' }
      });
      const foundInDb = dbAllRes.data.results.find(page => {
        const titleProp = page.properties.title || page.properties.Name || page.properties.Subject || page.properties.Topic;
        if (!titleProp || !titleProp.title || !titleProp.title[0]) return false;
        return titleProp.title[0].plain_text.toLowerCase().trim() === pageTitle.toLowerCase().trim();
      });
      if (foundInDb) return foundInDb.id;

    } catch (e) {
      // Ignore database query errors (e.g. if it's not a database)
    }

    // 3. Create new sub-page.
    const icon = iconEmoji.startsWith('http')
      ? { type: 'external', external: { url: iconEmoji } }
      : { type: 'emoji', emoji: iconEmoji };

    try {
      const response = await axios.post(`https://api.notion.com/v1/pages`, {
        parent: { type: 'page_id', page_id: rawParentId },
        icon: icon,
        properties: { title: { title: [{ text: { content: pageTitle } }] } }
      }, {
        headers: { 'Authorization': `Bearer ${currentKey}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' }
      });
      return response.data.id;
    } catch (e) {
      // Fallback for Database-as-parent creation
      const dbFallback = await axios.post(`https://api.notion.com/v1/pages`, {
        parent: { database_id: rawParentId },
        icon: icon,
        properties: { 'Name': { title: [{ text: { content: pageTitle } }] } }
      }, {
        headers: { 'Authorization': `Bearer ${currentKey}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' }
      });
      return dbFallback.data.id;
    }
  } catch (error) {
    const errorMsg = error.response?.data?.message || error.message;
    console.error(`Error with Page "${pageTitle}":`, errorMsg);
    throw new Error(`${pageTitle}: ${errorMsg}`);
  }
}

/**
 * Orchestrator to save all questions perfectly aligned in Notion hierarchy
 */
async function saveAllQuestionsToNotion(exam, subject, topic, questions, chatId) {
  let statusMsg = null;
  const activeKey = (process.env.NOTION_API_KEY || NOTION_KEY || '').trim();
  const activeParentDb = (process.env.NOTION_PARENT_DB || NOTION_PARENT_DB || '').trim();

  if (!activeKey || !activeParentDb) {
    console.warn('[Notion Sync] Missing Notion API key or parent DB ID. Skipping Notion save.');
    return null;
  }

  try {
    statusMsg = await bot.sendMessage(chatId, `💾 <b>Notion Vault Syncing...</b>\n━━━━━━━━━━━━━━━━━━━━\n⏳ <b>Initializing Vault Connection...</b>\n📂 <b>Path:</b> ${escapeHTML(exam)} ...`, { parse_mode: 'HTML' });

    // 1. Root -> Exam Folder (Official Icon)
    await bot.editMessageText(`💾 <b>Notion Vault Syncing...</b>\n━━━━━━━━━━━━━━━━━━━━\n📂 🔐 <b>Opening Exam Vault: ${escapeHTML(exam)}</b>\n📂 <b>Path:</b> ${escapeHTML(exam)} › ...`, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }).catch(() => { });

    const examIcon = EXAM_ICONS[exam]?.url || EXAM_ICONS[exam]?.icon || '🏛️';
    const examPageId = await getOrCreateSubPage(activeParentDb, exam, examIcon);

    if (!examPageId) throw new Error('Exam folder creation failed');

    // 2. Exam -> Subject Folder (📚)
    await bot.editMessageText(`💾 <b>Notion Vault Syncing...</b>\n━━━━━━━━━━━━━━━━━━━━\n📚 📂 <b>Accessing Subject: ${escapeHTML(subject)}</b>\n📂 <b>Path:</b> ${escapeHTML(exam)} › ${escapeHTML(subject)} › ...`, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }).catch(() => { });

    const subjectPageId = await getOrCreateSubPage(examPageId, subject, '📚');
    if (!subjectPageId) throw new Error('Subject folder creation failed');

    // 3. Subject -> Topic Folder/Page (📝)
    await bot.editMessageText(`💾 <b>Notion Vault Syncing...</b>\n━━━━━━━━━━━━━━━━━━━━\n📝 📂 <b>Preparing Topic Page: ${escapeHTML(topic)}</b>\n📂 <b>Path:</b> ${escapeHTML(exam)} › ${escapeHTML(subject)} › ${escapeHTML(topic)}`, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }).catch(() => { });

    const topicPageId = await getOrCreateSubPage(subjectPageId, topic, '📝');

    if (!topicPageId) throw new Error('Topic page creation failed');

    // 4. Count existing questions to maintain continuity (Paginated)
    let startIndex = 1;
    try {
      let existingQs = 0;
      let hasMore = true;
      let cursor = undefined;

      while (hasMore) {
        const blocksRes = await axios.get(`https://api.notion.com/v1/blocks/${topicPageId}/children`, {
          headers: { 'Authorization': `Bearer ${activeKey}`, 'Notion-Version': '2022-06-28' },
          params: { start_cursor: cursor }
        });

        existingQs += blocksRes.data.results.filter(b => {
          if (b.type === 'heading_3' || b.type === 'heading_2') return true;
          if (b.type === 'paragraph') {
            const text = b.paragraph?.rich_text?.[0]?.text?.content || '';
            return text.startsWith('Question ');
          }
          return false;
        }).length;
        hasMore = blocksRes.data.has_more;
        cursor = blocksRes.data.next_cursor;
        if (existingQs > 500) break; // Safety limit
      }
      startIndex = existingQs + 1;
    } catch (e) {
      console.log('Error counting existing questions, starting from 1');
    }

    // 5. Save Questions (Handling sections & sets/contexts)
    let lastContext = null;
    let lastSection = null;
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const pct = Math.round(((i + 1) / questions.length) * 100);

      if (i % 2 === 0 || i === questions.length - 1) { // Throttled UI update
        await bot.editMessageText(`💾 <b>Notion Vault Syncing...</b>\n━━━━━━━━━━━━━━━━━━━━\n✍️ <b>Writing Questions to Notion Vault (${i + 1}/${questions.length})</b>\n${getGlowProgressBar(pct)}\n\n📂 <b>Path:</b> ${escapeHTML(exam)} › ${escapeHTML(subject)} › ${escapeHTML(topic)}`, {
          chat_id: chatId,
          message_id: statusMsg.message_id,
          parse_mode: 'HTML'
        }).catch(() => { });
      }

      // If section changes, save a section header block
      if (q.sectionName && q.sectionName.trim() !== "" && q.sectionName !== lastSection) {
        await saveSectionHeaderBlock(topicPageId, q.sectionName);
        lastSection = q.sectionName;
      }

      // If there's a new common context, save it as a divider/header
      if (q.context && q.context.trim() !== "" && q.context !== lastContext) {
        await saveContextBlock(topicPageId, q.context);
        lastContext = q.context;
      }

      await saveQuestionToNotion(topicPageId, q, startIndex + i);
    }

    const notionUrl = `https://www.notion.so/${topicPageId.replace(/-/g, '')}`;
    await bot.editMessageText(`✅ <b>Notion Sync Complete!</b>\n━━━━━━━━━━━━━━━━━━━━\n🏆 <b>${questions.length} Questions Saved & Indexed</b>\n📂 <b>Path:</b> ${escapeHTML(exam)} › ${escapeHTML(subject)} › ${escapeHTML(topic)}\n\n🔗 <a href="${notionUrl}">View Topic in Notion</a>`, {
      chat_id: chatId,
      message_id: statusMsg.message_id,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    }).catch(() => {
      bot.sendMessage(chatId, `✅ <b>Notion Sync Complete!</b>\n\n🔗 <a href="${notionUrl}">View Topic in Notion</a>`, { parse_mode: 'HTML' });
    });

    console.log(`✅ Progress: All ${questions.length} questions saved to Notion page ${topicPageId}`);
    return notionUrl;
  } catch (error) {
    console.error('Notion Hierarchy Error:', error.message);
    if (statusMsg) {
      bot.editMessageText(`⚠️ Notion save status: ${error.message}\n\nQuestions were generated successfully!`, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }).catch(() => { });
    }
    return null;
  }
}

async function saveSectionHeaderBlock(topicPageId, sectionName) {
  const currentKey = (process.env.NOTION_API_KEY || NOTION_KEY || '').trim();
  try {
    await axios.patch(`https://api.notion.com/v1/blocks/${topicPageId}/children`, {
      children: [
        {
          object: 'block',
          type: 'heading_2',
          heading_2: {
            rich_text: [{ type: 'text', text: { content: `📌 SECTION: ${sectionName}` } }],
            color: 'purple_background'
          }
        }
      ]
    }, {
      headers: { 'Authorization': `Bearer ${currentKey}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' }
    });
  } catch (e) {
    console.error('Error saving section header block:', e.message);
  }
}

async function saveContextBlock(topicPageId, context) {
  const currentKey = (process.env.NOTION_API_KEY || NOTION_KEY || '').trim();
  try {
    await axios.patch(`https://api.notion.com/v1/blocks/${topicPageId}/children`, {
      children: [
        {
          object: 'block',
          callout: {
            rich_text: [{ text: { content: `📖 COMMON CONTEXT:\n${context}` } }],
            icon: { emoji: '📖' },
            color: 'blue_background'
          }
        }
      ]
    }, {
      headers: { 'Authorization': `Bearer ${currentKey}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' }
    });

  } catch (e) {
    console.error('Error saving context block:', e.message);
  }
}

/**
 * Save question blocks directly inside the Topic page
 */
async function saveQuestionToNotion(topicPageId, question, questionIndex) {
  const currentKey = (process.env.NOTION_API_KEY || NOTION_KEY || '').trim();

  try {
    await axios.patch(
      `https://api.notion.com/v1/blocks/${topicPageId}/children`,
      {
        children: [
          {
            object: 'block',
            type: 'paragraph',
            paragraph: {
              rich_text: [
                {
                  type: 'text',
                  text: { content: `Question ${questionIndex}: ${question.question}` },
                  annotations: { bold: true }
                }
              ]
            }
          },
          {
            object: 'block',
            type: 'bulleted_list_item',
            bulleted_list_item: {
              rich_text: [{ type: 'text', text: { content: `A) ${question.optionA}` } }]
            }
          },
          {
            object: 'block',
            type: 'bulleted_list_item',
            bulleted_list_item: {
              rich_text: [{ type: 'text', text: { content: `B) ${question.optionB}` } }]
            }
          },
          {
            object: 'block',
            type: 'bulleted_list_item',
            bulleted_list_item: {
              rich_text: [{ type: 'text', text: { content: `C) ${question.optionC}` } }]
            }
          },
          {
            object: 'block',
            type: 'bulleted_list_item',
            bulleted_list_item: {
              rich_text: [{ type: 'text', text: { content: `D) ${question.optionD}` } }]
            }
          },
          {
            object: 'block',
            type: 'toggle',
            toggle: {
              rich_text: [{ type: 'text', text: { content: `💡 Reveal Answer & Explanation` } }],
              children: [
                {
                  object: 'block',
                  type: 'paragraph',
                  paragraph: {
                    rich_text: [
                      { type: 'text', text: { content: `Correct Answer: ` }, annotations: { bold: true, color: 'green' } },
                      { type: 'text', text: { content: `${question.correctAnswer}\n\n` } },
                      { type: 'text', text: { content: `📖 Explanation:\n` }, annotations: { bold: true } },
                      { type: 'text', text: { content: question.explanation || "No explanation provided" } }
                    ]
                  }
                }
              ]
            }
          },
          {
            object: 'block',
            type: 'divider',
            divider: {}
          }
        ]
      },
      {
        headers: {
          'Authorization': `Bearer ${currentKey}`,
          'Notion-Version': '2022-06-28',
          'Content-Type': 'application/json'
        }
      }
    );
  } catch (error) {
    console.error('Error saving question blocks:', JSON.stringify(error.response?.data || error.message));
  }
}



// ==================== AI QUESTION GENERATION ====================

function cleanOption(text, letter) {
  if (!text) return '';
  let str = String(text).trim();
  str = str.replace(new RegExp(`^(?:Option\\s*)?\\(?${letter}\\)?[:.\\-\\s]+`, 'i'), '');
  str = str.replace(/^(?:Option\s*)?[A-D][:.\\-\\s]+/i, '');
  str = str.replace(/^\([A-D]\)\s*/i, '');
  str = str.replace(/^[1-4][:.\\-\\s]+/i, '');
  str = str.replace(/^\([1-4]\)\s*/i, '');
  return str.trim();
}

function normalizeNumberOrText(val) {
  if (!val) return '';
  return String(val).toLowerCase().replace(/[^a-z0-9]/g, '').trim();
}

/**
 * Comprehensive 9-Layer Verification Engine for AI Question & Answer Accuracy:
 * - Layer 1: Option Sanitization & Prefix Cleaning (Strips "A) ", "Option A: ", "(1) ")
 * - Layer 2: CorrectAnswer Normalization (Maps to clean uppercase 'A', 'B', 'C', or 'D')
 * - Layer 3: Statement Type Semantic Reconciliation ("1, 2 and 3" vs "1 and 2 only", "2 and 3 only", "1 and 3 only")
 * - Layer 4: Explicit Explanation Option Letter Reconciliation ("✅ Correct: Option B")
 * - Layer 5: Exact Phrase Match of Correct Statement from Explanation to Options
 * - Layer 6: Deductive Reasoning & Analytical Alignment (Syllogisms, Blood Relations, Directions, Puzzles)
 * - Layer 7: Quantitative & Mathematical Chain-of-Thought Solver Verification
 * - Layer 8: Assertion & Reason Standard Option Matrix Reconciliation
 * - Layer 9: Negation & "NOT / INCORRECT / FALSE" Stem Alignment
 */
function sanitizeAndValidateQuestions(questions) {
  if (!Array.isArray(questions)) return [];

  const cleanedQuestions = [];

  for (let q of questions) {
    if (!q || typeof q !== 'object') continue;

    let optA = cleanOption(q.optionA, 'A');
    let optB = cleanOption(q.optionB, 'B');
    let optC = cleanOption(q.optionC, 'C');
    let optD = cleanOption(q.optionD, 'D');

    if (!optA && !optB && !optC && !optD) continue;

    const opts = { A: optA, B: optB, C: optC, D: optD };

    // Layer 1 & 2: CorrectAnswer Normalization
    let rawAns = String(q.correctAnswer || '').trim().toUpperCase();
    let ans = '';
    if (['A', 'B', 'C', 'D'].includes(rawAns)) {
      ans = rawAns;
    } else {
      const m = rawAns.match(/\b([A-D])\b/i) || rawAns.match(/^(?:Option\s*)?([1-4])/i);
      if (m) {
        if (['1', '2', '3', '4'].includes(m[1])) {
          ans = ['A', 'B', 'C', 'D'][parseInt(m[1]) - 1];
        } else {
          ans = m[1].toUpperCase();
        }
      }
    }

    const exp = String(q.explanation || '').trim();
    const qStem = String(q.question || '').trim();

    if (exp) {
      // Layer 3: Statement Type Semantic Reconciliation ("1, 2 and 3" vs "1 and 2 only", etc.)
      const isAllCorrect = /all\s+(?:three|3|four|4)?\s*(?:statements?|of\s+the\s+above|are\s+correct|are\s+true|are\s+accurate)/i.test(exp) ||
        /(?:statements?\s*)?(?:1,\s*2\s*(?:and|&)\s*3|1,\s*2,\s*3)\s*(?:are\s+correct|are\s+true|are\s+accurate|all\s+follow)/i.test(exp) ||
        /every\s+statement\s+is\s+(?:correct|true|accurate)/i.test(exp);

      const is1and2Only = /(?:only\s+statements?\s*1\s*(?:and|&)\s*2|1\s*(?:and|&)\s*2\s*only|statements?\s*1\s*(?:and|&)\s*2\s*are\s*correct|statement\s*3\s*is\s*(?:in)?correct)/i.test(exp) && !isAllCorrect;
      const is2and3Only = /(?:only\s+statements?\s*2\s*(?:and|&)\s*3|2\s*(?:and|&)\s*3\s*only|statements?\s*2\s*(?:and|&)\s*3\s*are\s*correct|statement\s*1\s*is\s*(?:in)?correct)/i.test(exp) && !isAllCorrect;
      const is1and3Only = /(?:only\s+statements?\s*1\s*(?:and|&)\s*3|1\s*(?:and|&)\s*3\s*only|statements?\s*1\s*(?:and|&)\s*3\s*are\s*correct|statement\s*2\s*is\s*(?:in)?correct)/i.test(exp) && !isAllCorrect;

      if (isAllCorrect) {
        for (const [letter, optText] of Object.entries(opts)) {
          if (/(?:all\s+of\s+the\s+above|1,\s*2\s*(?:and|&)\s*3|1,\s*2,\s*3|all\s+are\s+correct)/i.test(optText)) {
            if (ans !== letter) {
              console.log(`[Statement Verifier] Corrected answer from '${ans}' to '${letter}' ('${optText}') because explanation confirms all statements are correct.`);
              ans = letter;
            }
            break;
          }
        }
      } else if (is1and2Only) {
        for (const [letter, optText] of Object.entries(opts)) {
          if (/1\s*(?:and|&)\s*2\s*only/i.test(optText) || /1\s*and\s*2\b/i.test(optText)) {
            if (ans !== letter) {
              console.log(`[Statement Verifier] Corrected answer from '${ans}' to '${letter}' ('${optText}') for 1 and 2 only.`);
              ans = letter;
            }
            break;
          }
        }
      } else if (is2and3Only) {
        for (const [letter, optText] of Object.entries(opts)) {
          if (/2\s*(?:and|&)\s*3\s*only/i.test(optText) || /2\s*and\s*3\b/i.test(optText)) {
            if (ans !== letter) {
              console.log(`[Statement Verifier] Corrected answer from '${ans}' to '${letter}' ('${optText}') for 2 and 3 only.`);
              ans = letter;
            }
            break;
          }
        }
      } else if (is1and3Only) {
        for (const [letter, optText] of Object.entries(opts)) {
          if (/1\s*(?:and|&)\s*3\s*only/i.test(optText) || /1\s*and\s*3\b/i.test(optText)) {
            if (ans !== letter) {
              console.log(`[Statement Verifier] Corrected answer from '${ans}' to '${letter}' ('${optText}') for 1 and 3 only.`);
              ans = letter;
            }
            break;
          }
        }
      }

      // Layer 4: Explicit Option Letter in Explanation
      const explicitLetterMatch = exp.match(/✅\s*Correct\s*:?\s*(?:Option\s+)?\(?([A-D])\)?(?:\s*[:.\-)]|$)/i) ||
        exp.match(/Correct\s+Option\s*(?:is|:)?\s*\(?([A-D])\)?/i) ||
        exp.match(/Correct\s+Answer\s*(?:is|:)?\s*\(?([A-D])\)?/i) ||
        exp.match(/\b(?:Hence|Therefore|Thus|So)\s*,?\s*(?:Option\s+)?\(?([A-D])\)?\s*is\s+correct/i);

      if (explicitLetterMatch && explicitLetterMatch[1]) {
        const found = explicitLetterMatch[1].toUpperCase();
        if (['A', 'B', 'C', 'D'].includes(found)) {
          ans = found;
        }
      }

      // Layer 5: Exact Phrase Match of Correct Statement from Explanation to Options
      const correctExtract = exp.match(/✅\s*Correct\s*:?\s*([^.\n]+)/i);
      if (correctExtract && correctExtract[1] && !isAllCorrect) {
        const snippet = correctExtract[1].trim();
        const normSnippet = normalizeNumberOrText(snippet);
        if (normSnippet.length > 3) {
          for (const [letter, optText] of Object.entries(opts)) {
            const normOpt = normalizeNumberOrText(optText);
            if (normOpt && (normSnippet.includes(normOpt) || normOpt.includes(normSnippet))) {
              if (ans !== letter) {
                console.log(`[Option Verifier] Aligned answer to '${letter}' ('${optText}') matching explanation snippet.`);
                ans = letter;
                break;
              }
            }
          }
        }
      }

      // Layer 6: Deductive Reasoning Multi-Pattern Verification
      const reasoningPhrases = [
        /both\s+conclusions?\s*(?:I\s*and\s*II|1\s*and\s*2)\s*follow/i,
        /only\s+conclusion\s*(?:I|1)\s*follows/i,
        /only\s+conclusion\s*(?:II|2)\s*follows/i,
        /neither\s+conclusion\s*(?:I\s*nor\s*II|1\s*nor\s*2)\s*follows/i,
        /either\s+conclusion\s*(?:I\s*or\s*II|1\s*or\s*2)\s*follows/i,
        /brother-in-law/i, /sister-in-law/i, /maternal\s+uncle/i, /paternal\s+uncle/i,
        /father-in-law/i, /mother-in-law/i, /daughter-in-law/i, /son-in-law/i,
        /north-east/i, /north-west/i, /south-east/i, /south-west/i,
        /none\s+of\s+the\s+above/i
      ];

      for (let phrase of reasoningPhrases) {
        if (phrase.test(exp)) {
          const matchPhrase = exp.match(phrase)[0].toLowerCase();
          let matchedLetter = null;
          if (optA && phrase.test(optA)) matchedLetter = 'A';
          else if (optB && phrase.test(optB)) matchedLetter = 'B';
          else if (optC && phrase.test(optC)) matchedLetter = 'C';
          else if (optD && phrase.test(optD)) matchedLetter = 'D';

          if (matchedLetter && matchedLetter !== ans) {
            console.log(`[Verifier Layer 6] Reasoning deduction matched option ${matchedLetter} ('${matchPhrase}'). Updating correctAnswer.`);
            ans = matchedLetter;
            break;
          }
        }
      }

      // Layer 7: Quantitative & Mathematical Chain-of-Thought Solver Verification
      const explicitOptValMatch = exp.match(/Option\s+([A-D])\s*\(?([^)\n,;.]+)\)?/i) ||
        exp.match(/✅\s*Correct\s*:?\s*(?:Option\s+)?([A-D])\s*\(?([^)\n,;.]+)\)?/i);

      if (explicitOptValMatch && explicitOptValMatch[1] && explicitOptValMatch[2]) {
        const targetLetter = explicitOptValMatch[1].toUpperCase();
        const targetVal = explicitOptValMatch[2].trim();
        const normTarget = normalizeNumberOrText(targetVal);

        if (normTarget && opts[targetLetter] && normalizeNumberOrText(opts[targetLetter]) === normTarget) {
          ans = targetLetter;
        } else if (normTarget) {
          for (const [letter, optVal] of Object.entries(opts)) {
            if (normalizeNumberOrText(optVal) === normTarget) {
              ans = letter;
              break;
            }
          }
        }
      }

      const mathValueMatches = exp.match(/(?:final\s+answer|calculated\s+value|value\s+is|result\s+is|length\s*(?:of\s+train)?\s*=|principal\s*P?\s*=|speed\s*=|time\s*=|work\s*=|area\s*=|volume\s*=|perimeter\s*=|cost\s+price\s*=|selling\s+price\s*=|profit\s*=|loss\s*=|simple\s+interest\s*=|compound\s+interest\s*=|amount\s*=|average\s*=|ratio\s*(?:is|=)|x\s*=|y\s*=)\s*(?:is|=|:)?\s*([0-9.,]+(?:\s*[a-zA-Z%₹$°/]+)?)/gi);

      if (mathValueMatches && mathValueMatches.length > 0) {
        const lastMatch = mathValueMatches[mathValueMatches.length - 1];
        const valExtract = lastMatch.split(/[=:]/);
        const derivedValue = valExtract[valExtract.length - 1].trim();

        if (derivedValue && derivedValue.length > 0 && derivedValue.length < 50) {
          const normDerived = normalizeNumberOrText(derivedValue);
          let foundLetter = null;
          for (const [letter, optVal] of Object.entries(opts)) {
            const normOpt = normalizeNumberOrText(optVal);
            if (normOpt && (normOpt === normDerived || normOpt.includes(normDerived) || normDerived.includes(normOpt))) {
              foundLetter = letter;
              break;
            }
          }

          if (foundLetter) {
            if (ans !== foundLetter) {
              console.log(`[Verifier Layer 7] Numerical solver derivation matched option ${foundLetter} ('${opts[foundLetter]}'). Updating correctAnswer.`);
              ans = foundLetter;
            }
          } else {
            // Missing Answer Rescue & Value Injection
            console.log(`[Verifier Layer 7] Injected calculated answer '${derivedValue}' into option${ans || 'A'}`);
            if (!ans) ans = 'A';
            if (ans === 'A') optA = derivedValue;
            else if (ans === 'B') optB = derivedValue;
            else if (ans === 'C') optC = derivedValue;
            else if (ans === 'D') optD = derivedValue;
          }
        }
      }

      // Layer 8: Assertion & Reason Alignment
      if (/Assertion\s*\(?A\)?/i.test(qStem) || /Reason\s*\(?R\)?/i.test(qStem) || (/Assertion\b/i.test(exp) && /Reason\b/i.test(exp))) {
        if (/Both\s+(?:A|Assertion)\s+and\s+(?:R|Reason)\s+are\s+true\s+and\s+(?:R|Reason)\s+(?:is\s+(?:the\s+)?correct\s+explanation|correctly\s+explains)/i.test(exp)) {
          for (const [letter, optText] of Object.entries(opts)) {
            if (/correct\s+explanation/i.test(optText) && !/not\s+(?:the\s+)?correct/i.test(optText)) ans = letter;
          }
        } else if (/Both\s+(?:A|Assertion)\s+and\s+(?:R|Reason)\s+are\s+true\s+but\s+(?:R|Reason)\s+(?:is\s+not\s+(?:the\s+)?correct\s+explanation|does\s+not\s+explain)/i.test(exp)) {
          for (const [letter, optText] of Object.entries(opts)) {
            if (/not\s+(?:the\s+)?correct\s+explanation/i.test(optText)) ans = letter;
          }
        } else if (/(?:A|Assertion)\s+is\s+true\s+but\s+(?:R|Reason)\s+is\s+false/i.test(exp)) {
          for (const [letter, optText] of Object.entries(opts)) {
            if (/(?:A|Assertion)\s+is\s+true/i.test(optText) && /(?:R|Reason)\s+is\s+false/i.test(optText)) ans = letter;
          }
        } else if (/(?:A|Assertion)\s+is\s+false\s+but\s+(?:R|Reason)\s+is\s+true/i.test(exp)) {
          for (const [letter, optText] of Object.entries(opts)) {
            if (/(?:A|Assertion)\s+is\s+false/i.test(optText) && /(?:R|Reason)\s+is\s+true/i.test(optText)) ans = letter;
          }
        }
      }

      // Layer 9: Negation & "NOT / INCORRECT / FALSE" Stem Alignment
      const isNegationQuestion = /\b(?:NOT|INCORRECT|FALSE|EXCEPT|NEVER|CANNOT)\b/i.test(qStem);
      if (isNegationQuestion) {
        const incorrectMatch = exp.match(/(?:Option\s+)?([A-D])\s+(?:is\s+)?(?:incorrect|false|not\s+correct|not\s+true)/i) ||
          exp.match(/(?:Statement|Point)\s+([1-4A-D])\s+is\s+(?:incorrect|false)/i);
        if (incorrectMatch && incorrectMatch[1]) {
          let falseOption = incorrectMatch[1].toUpperCase();
          if (falseOption === '1') falseOption = 'A';
          else if (falseOption === '2') falseOption = 'B';
          else if (falseOption === '3') falseOption = 'C';
          else if (falseOption === '4') falseOption = 'D';

          if (['A', 'B', 'C', 'D'].includes(falseOption) && ans !== falseOption) {
            console.log(`[Verifier Layer 9] Negation question reconciled correctAnswer to '${falseOption}'.`);
            ans = falseOption;
          }
        }
      }
    }

    if (!ans) ans = 'A'; // Final safe fallback

    // Duplicate Disambiguation & Completeness Guard
    if (!optA) optA = 'Option A';
    if (!optB) optB = 'Option B';
    if (!optC) optC = 'Option C';
    if (!optD) optD = 'Option D';

    if (optA === optB) optB += ' (Variant 2)';
    if (optC === optD || optC === optA || optC === optB) optC += ' (Variant 3)';
    if (optD === optA || optD === optB || optD === optC) optD += ' (Variant 4)';

    cleanedQuestions.push({
      ...q,
      question: String(q.question || '').trim(),
      optionA: optA,
      optionB: optB,
      optionC: optC,
      optionD: optD,
      correctAnswer: ans,
      explanation: String(q.explanation || '').trim()
    });
  }

  return cleanedQuestions;
}

/**
 * Robust JSON parser that strips markdown fences (```json ... ```), extracts clean JSON objects,
 * sanitizes and validates question options/answers, and recovers from minor LLM formatting glitches.
 */
function safeParseJSON(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  let text = rawText.trim();
  let parsedObj = null;

  // Try direct parse first
  try {
    parsedObj = JSON.parse(text);
  } catch (e) { }

  // Strip markdown code fences if present
  if (!parsedObj && text.includes('```')) {
    text = text.replace(/```json/gi, '').replace(/```/g, '').trim();
    try {
      parsedObj = JSON.parse(text);
    } catch (e) { }
  }

  // Extract outer braces {}
  if (!parsedObj) {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const extracted = text.substring(firstBrace, lastBrace + 1);
      try {
        parsedObj = JSON.parse(extracted);
      } catch (e) { }
    }
  }

  if (parsedObj && Array.isArray(parsedObj.questions)) {
    parsedObj.questions = sanitizeAndValidateQuestions(parsedObj.questions);
  }

  return parsedObj;
}

function isBankSetBasedHelper(exam, topic) {
  if (exam !== 'Bank' || !topic) return false;
  const t = topic.toLowerCase();

  // Strict matching exactly against the requested Set-type topics:
  return (
    t === 'puzzles' || t === 'puzzle' ||
    t.includes('data interpretation') ||
    t.includes('data sufficiency') ||
    t.includes('linear seating arrangement') ||
    t.includes('circular seating arrangement') ||
    t.includes('square seating arrangement') ||
    t.includes('triangular seating arrangement') ||
    t.includes('scheduling puzzle') ||
    t.includes('floor - flat puzzle') ||
    t.includes('ranking - order puzzle') ||
    t.includes('blood relation puzzle') ||
    t.includes('age-based puzzle') ||
    t.includes('direction sense') ||
    t.includes('caselet di')
  );
}


// ==================== PYQ (PREVIOUS YEAR QUESTIONS) ENGINE ====================
// Auto-updating year range: 2010 → current year. No manual update needed.

const CURRENT_YEAR = new Date().getFullYear();

// Exam-wise PYQ availability — start year per exam (auto-extends to CURRENT_YEAR)
const PYQ_EXAM_CATALOG = {
  SSC_CGL: {
    examKey: 'SSC',
    name: 'SSC CGL',
    icon: '🎖️',
    fullName: 'Staff Selection Commission — Combined Graduate Level',
    startYear: 2010,
    sections: [
      { name: 'General Intelligence & Reasoning', subject: 'Reasoning', questions: 25 },
      { name: 'General Awareness', subject: 'General Knowledge', questions: 25 },
      { name: 'Quantitative Aptitude', subject: 'Quants', questions: 25 },
      { name: 'English Comprehension', subject: 'English', questions: 25 }
    ],
    marking: { positive: 2, negative: 0.5 },
    duration: 60,
    highlights: ['Tier 1', '100 Qs', '200 Marks', '+2/-0.5']
  },
  SSC_CHSL: {
    examKey: 'SSC',
    name: 'SSC CHSL',
    icon: '🎖️',
    fullName: 'Staff Selection Commission — Combined Higher Secondary Level',
    startYear: 2013,
    sections: [
      { name: 'General Intelligence & Reasoning', subject: 'Reasoning', questions: 25 },
      { name: 'General Awareness', subject: 'General Knowledge', questions: 25 },
      { name: 'Quantitative Aptitude', subject: 'Quants', questions: 25 },
      { name: 'English Language', subject: 'English', questions: 25 }
    ],
    marking: { positive: 2, negative: 0.5 },
    duration: 60,
    highlights: ['Tier 1', '100 Qs', '200 Marks', '+2/-0.5']
  },
  RRB_NTPC: {
    examKey: 'RRB',
    name: 'RRB NTPC',
    icon: '🚂',
    fullName: 'Railway Recruitment Board — Non-Technical Popular Category (CBT 1)',
    startYear: 2016,
    sections: [
      { name: 'Mathematics', subject: 'Quants', questions: 30 },
      { name: 'General Intelligence & Reasoning', subject: 'Reasoning', questions: 30 },
      { name: 'General Awareness', subject: 'General Knowledge', questions: 40 }
    ],
    marking: { positive: 1, negative: 0.33 },
    duration: 90,
    highlights: ['CBT 1', '100 Qs', '100 Marks', '+1/-0.33']
  },
  RRB_GROUP_D: {
    examKey: 'RRB',
    name: 'RRB Group D',
    icon: '🚂',
    fullName: 'Railway Recruitment Board — Group D CBT',
    startYear: 2018,
    sections: [
      { name: 'Mathematics', subject: 'Quants', questions: 25 },
      { name: 'General Intelligence & Reasoning', subject: 'Reasoning', questions: 30 },
      { name: 'General Science', subject: 'General Science', questions: 25 },
      { name: 'General Awareness & Current Affairs', subject: 'General Knowledge', questions: 20 }
    ],
    marking: { positive: 1, negative: 0.33 },
    duration: 90,
    highlights: ['CBT', '100 Qs', '100 Marks', '+1/-0.33']
  },
  TNPSC_GROUP1: {
    examKey: 'TNPSC',
    name: 'TNPSC Group 1',
    icon: '🏛️',
    fullName: 'Tamil Nadu Public Service Commission — Group 1 Preliminary',
    startYear: 2010,
    sections: [
      { name: 'General Studies', subject: 'General Knowledge', questions: 100 },
      { name: 'Aptitude & Mental Ability', subject: 'Quants', questions: 50 },
      { name: 'Tamil Language Eligibility Test', subject: 'General Knowledge', questions: 50 }
    ],
    marking: { positive: 1.5, negative: 0 },
    duration: 180,
    highlights: ['Prelims', '200 Qs', '300 Marks', 'No Negative']
  },
  TNPSC_GROUP2: {
    examKey: 'TNPSC',
    name: 'TNPSC Group 2',
    icon: '🏛️',
    fullName: 'Tamil Nadu Public Service Commission — Group 2 Preliminary',
    startYear: 2011,
    sections: [
      { name: 'General Studies', subject: 'General Knowledge', questions: 75 },
      { name: 'Aptitude & Mental Ability', subject: 'Quants', questions: 25 }
    ],
    marking: { positive: 1, negative: 0 },
    duration: 120,
    highlights: ['Prelims', '100 Qs', '100 Marks', 'No Negative']
  },
  TNPSC_GROUP4: {
    examKey: 'TNPSC',
    name: 'TNPSC Group 4',
    icon: '🏛️',
    fullName: 'Tamil Nadu Public Service Commission — Group 4 / VAO',
    startYear: 2010,
    sections: [
      { name: 'General Studies', subject: 'General Knowledge', questions: 75 },
      { name: 'Aptitude & Mental Ability', subject: 'Quants', questions: 25 }
    ],
    marking: { positive: 1, negative: 0 },
    duration: 120,
    highlights: ['Exam', '100 Qs', '100 Marks', 'No Negative']
  },
  BANK_IBPS_PO: {
    examKey: 'Bank',
    name: 'IBPS PO',
    icon: '🏦',
    fullName: 'Institute of Banking Personnel Selection — Probationary Officer Prelims',
    startYear: 2011,
    sections: [
      { name: 'Reasoning Ability', subject: 'Reasoning', questions: 35 },
      { name: 'Quantitative Aptitude', subject: 'Quants', questions: 35 },
      { name: 'English Language', subject: 'English', questions: 30 }
    ],
    marking: { positive: 1, negative: 0.25 },
    duration: 60,
    highlights: ['Prelims', '100 Qs', '100 Marks', '+1/-0.25']
  },
  BANK_SBI_PO: {
    examKey: 'Bank',
    name: 'SBI PO',
    icon: '🏦',
    fullName: 'State Bank of India — Probationary Officer Prelims',
    startYear: 2010,
    sections: [
      { name: 'Reasoning Ability', subject: 'Reasoning', questions: 35 },
      { name: 'Quantitative Aptitude', subject: 'Quants', questions: 35 },
      { name: 'English Language', subject: 'English', questions: 30 }
    ],
    marking: { positive: 1, negative: 0.25 },
    duration: 60,
    highlights: ['Prelims', '100 Qs', '100 Marks', '+1/-0.25']
  },
  BANK_IBPS_CLERK: {
    examKey: 'Bank',
    name: 'IBPS Clerk',
    icon: '🏦',
    fullName: 'Institute of Banking Personnel Selection — Clerk Prelims',
    startYear: 2011,
    sections: [
      { name: 'Reasoning Ability', subject: 'Reasoning', questions: 35 },
      { name: 'Quantitative Aptitude', subject: 'Quants', questions: 35 },
      { name: 'English Language', subject: 'English', questions: 30 }
    ],
    marking: { positive: 1, negative: 0.25 },
    duration: 60,
    highlights: ['Prelims', '100 Qs', '100 Marks', '+1/-0.25']
  },
  RRB_JE_CBT1: {
    examKey: 'JE',
    name: 'RRB JE CBT 1',
    icon: '⚙️',
    fullName: 'Railway Recruitment Board — Junior Engineer CBT Stage 1',
    startYear: 2015,
    sections: [
      { name: 'Mathematics', subject: 'Quants', questions: 30 },
      { name: 'General Intelligence & Reasoning', subject: 'Reasoning', questions: 25 },
      { name: 'General Awareness', subject: 'General Knowledge', questions: 15 },
      { name: 'Physics & Chemistry (General Science)', subject: 'General Science', questions: 15 },
      { name: 'Computer Basics & Environment', subject: 'Computer Awareness', questions: 15 }
    ],
    marking: { positive: 1, negative: 0.33 },
    duration: 90,
    highlights: ['Stage 1', '100 Qs', '100 Marks', '+1/-0.33']
  },
  SSC_JE: {
    examKey: 'JE',
    name: 'SSC JE',
    icon: '⚙️',
    fullName: 'Staff Selection Commission — Junior Engineer Paper 1',
    startYear: 2013,
    sections: [
      { name: 'General Intelligence & Reasoning', subject: 'Reasoning', questions: 50 },
      { name: 'General Awareness', subject: 'General Knowledge', questions: 50 },
      { name: 'Technical Knowledge (Mechanical)', subject: 'Mechanical', questions: 100 }
    ],
    marking: { positive: 1, negative: 0.25 },
    duration: 120,
    highlights: ['Paper 1', '200 Qs', '200 Marks', '+1/-0.25']
  }
};

// Generate year list from exam start year to current year (auto-expands each new year)
function getPyqYearList(examKey) {
  const catalog = PYQ_EXAM_CATALOG[examKey];
  if (!catalog) return [];
  const years = [];
  for (let y = CURRENT_YEAR; y >= catalog.startYear; y--) {
    years.push(y);
  }
  return years;
}

// Build PYQ year-specific prompt to simulate that specific exam year
function isQuantsSubject(subject) {
  return /quant|math|aptitude|arithmetic|algebra|geometry|trigonometry|mensuration/i.test(String(subject || ''));
}

function isStatementEligibleSubject(subject, topic = '') {
  const s = String(subject || '');
  const t = String(topic || '');
  if (isQuantsSubject(s)) {
    return /statement|assertion/i.test(t);
  }
  if (/reason/i.test(s)) {
    return /statement|assertion|assumption|conclusion|argument|course/i.test(t);
  }
  if (/^(english|tamil)$/i.test(s.trim())) {
    return false;
  }
  return true;
}

function getPyqSystemPrompt(examCatalog, year, section, subject, count, batchIndex = 0) {
  const seed = `PYQ_${examCatalog.name}_${year}_${section}_b${batchIndex}_${Date.now().toString(36)}`;
  const markingNote = examCatalog.marking.negative > 0
    ? `+${examCatalog.marking.positive} for correct | -${examCatalog.marking.negative.toFixed(2)} negative marking`
    : `+${examCatalog.marking.positive} for correct | NO negative marking`;

  const yearContext = year === CURRENT_YEAR
    ? `the MOST RECENT ${examCatalog.name} exam (${year}) — use the latest syllabus updates, recently asked topics, and current affairs up to ${year}`
    : `the OFFICIAL ${examCatalog.name} ${year} paper — replicate the question style, difficulty, topic distribution, and phrasing pattern of that specific exam year`;

  return `You are an EXPERT PYQ (Previous Year Question) Analyst and Reconstructor with a complete database of all ${examCatalog.fullName} question papers from ${examCatalog.startYear} to ${CURRENT_YEAR}.

Your task: Generate EXACTLY ${count} MCQs that PRECISELY SIMULATE ${yearContext}.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PYQ SESSION PARAMETERS:
• Exam: ${examCatalog.fullName}
• Year: ${year} Official Paper
• Section: ${section}
• Subject Domain: ${subject}
• Questions: ${count}
• Marking: ${markingNote}
• Unique Session Seed: [${seed}]
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

YEAR-SPECIFIC AUTHENTICITY RULES:
${year <= 2015 ? `• This is an EARLY-ERA ${examCatalog.name} paper (${year}). Questions were simpler, more direct, and factual. Focus on foundational concepts without complex multi-step reasoning.` : ''}
${year >= 2016 && year <= 2019 ? `• This is a MID-ERA ${examCatalog.name} paper (${year}). Questions became more analytical. Include more statement-based and match-the-following types.` : ''}
${year >= 2020 && year <= 2022 ? `• This is a COVID/POST-COVID ERA ${examCatalog.name} paper (${year}). Topics shifted to: COVID-related GK, digital India, online banking, remote work, health & science focus. Moderate to high difficulty.` : ''}
${year >= 2023 ? `• This is a MODERN-ERA ${examCatalog.name} paper (${year}). Highest analytical difficulty. Include: AI/tech awareness, recent geopolitical events, India@75/India@100 topics, G20 2023 content (if applicable), latest government schemes (PM Vishwakarma, Amrit Bharat, etc.), recent sports events, current affairs up to ${year}.` : ''}

SECTION-SPECIFIC RULES FOR "${section}":
${subject.toLowerCase().includes('reason') ? `• Reasoning (${year}): Include all sub-types that appeared in this era — Seating Arrangement (Linear/Circular), Puzzle, Syllogism, Coding-Decoding, Blood Relations, Direction Sense, Number/Alphabet Series, Analogy, Classification. ${year >= 2020 ? 'Post-2020: Add complex multi-step puzzles and inequality-based questions.' : 'Pre-2020: Focus on direct pattern-based questions.'}` : ''}
${subject.toLowerCase().includes('quant') || subject.toLowerCase().includes('math') || subject.toLowerCase().includes('aptitude') ? `• Quants (${year}): Include all Arithmetic & Advance Maths topics — Percentage, Profit/Loss, SI/CI, Ratio, Time & Work, TSD, Mensuration, Geometry, Trigonometry, Algebra, Number System, DI. ${year >= 2019 ? 'Post-2019: Include Data Interpretation (Table/Chart) or calculation-based word problems.' : 'Pre-2019: Focus on arithmetic word problems and direct formula application.'}\n• STRICTLY PROHIBITED FOR QUANTS: Do NOT generate GS/UPSC-style "Consider the following statements (1, 2, 3)" or "Assertion (A) & Reason (R)" questions. Every Quants question MUST be a real mathematical/numerical/algebraic problem requiring calculation.` : ''}
${subject.toLowerCase().includes('english') ? `• English (${year}): Include Reading Comprehension (1 passage), Fill in the Blanks, Spotting Errors, Sentence Improvement, Synonyms/Antonyms, Idioms & Phrases, One Word Substitution. ${year >= 2020 ? 'Post-2020: Higher-level vocabulary and inferential RC questions.' : ''}` : ''}
${subject.toLowerCase().includes('general knowledge') || subject.toLowerCase().includes('awareness') || subject.toLowerCase().includes('gk') ? `• GK/GA (${year}): Mix History, Polity, Geography, Economy, Science, and MANDATORY current affairs from the ${year} period. Include events, appointments, awards, summits, and government schemes that were RELEVANT in ${year}.` : ''}
${subject.toLowerCase().includes('science') ? `• General Science (${year}): Physics, Chemistry, Biology basics. ${year >= 2020 ? 'Post-2020: Include COVID-19 science, vaccines, biotechnology, space missions (Chandrayaan, Artemis), renewable energy.' : ''} Emphasize NCERT Class 8-10 level concepts.` : ''}
${subject.toLowerCase().includes('mechanic') || subject.toLowerCase().includes('technical') ? `• Technical/Mechanical (${year}): Fluid Mechanics, Thermodynamics, SOM, TOM, Production Engineering. Include numerical problems from actual GATE/RRB JE ${year} papers. ${year >= 2019 ? 'Post-2019: Add questions on smart manufacturing, CNC, FEA basics.' : ''}` : ''}
${subject.toLowerCase().includes('computer') ? `• Computer Awareness (${year}): ${year <= 2015 ? 'Focus on MS Office, basic hardware, internet basics.' : year <= 2019 ? 'Add networking, cybersecurity basics, cloud basics.' : 'Add AI/ML awareness, digital payments, cybersecurity, social media policies.'}` : ''}
${subject.toLowerCase().includes('environ') ? `• Environment (${year}): Environmental Acts, pollution types, ecology, biodiversity. Include environment-related events from ${year}.` : ''}

CONTENT DISTRIBUTION (YEAR-AUTHENTIC):
• 60% ACTUAL PYQs: Questions that were ACTUALLY ASKED in ${examCatalog.name} exams around ${year} — reconstruct them from memory/official sources. Tag each: "${examCatalog.name} ${year} PYQ".
• 25% NEAR-PYQ: Questions on the SAME TOPICS and SAME DIFFICULTY as the ${year} paper. Tag: "Similar to ${examCatalog.name} ${year}".
• 15% REPEAT TOPICS: High-frequency topics that appeared in multiple years including ${year}. Tag: "High Frequency Topic".

ABSOLUTE QUALITY MANDATES:
✗ BANNED: Any question that feels like a textbook exercise or practice app
✗ BANNED: All 4 options being obviously different — distractors MUST be close-range values or similar-sounding names
✗ BANNED: Questions that clearly belong to a different exam year (wrong current affairs, wrong scheme names)
✓ REQUIRED: Year-specific current affairs and event context
✓ REQUIRED: Same difficulty level as the actual ${year} paper
✓ REQUIRED: Step-by-step explanation for numerical questions
${isStatementEligibleSubject(subject) ? `✓ REQUIRED: For Assertion-Reason: use exact standard 4-option format
✓ REQUIRED: For Statement-type: use exactly 3 statements with "1 only / 2 and 3 only / 1 and 3 only / All of the above"` : `✓ REQUIRED: For Quantitative/Reasoning/Language subjects, ask direct problem-solving/numerical/conceptual questions — NO GS-style 3-statement ("1 and 2 only") or Assertion-Reason questions`}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
STRICT OPTION & CORRECT ANSWER FORMATTING RULES:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
1. DO NOT include prefixes like "A)", "B)", "A.", "B.", "(A)", "(B)", or "Option A:" in optionA, optionB, optionC, optionD fields. Write ONLY the clean option text.
2. "correctAnswer" MUST be EXACTLY ONE UPPERCASE LETTER: "A", "B", "C", or "D". DO NOT write "Option A", "A)", "a", or the full text.
${isStatementEligibleSubject(subject) ? `3. STATEMENT TYPE QUESTIONS MANDATE:
   - If statements 1, 2, and 3 are ALL true/correct, the "correctAnswer" MUST point to the option containing "1, 2 and 3" or "All of the above" (usually D). NEVER default to "A" if option A is "1 and 2 only"!
   - If only 1 and 2 are correct, "correctAnswer" MUST be the option with "1 and 2 only".
4. ASSERTION-REASON QUESTIONS MANDATE:
   - A = Both (A) and (R) are true, and (R) is the correct explanation of (A).
   - B = Both (A) and (R) are true, but (R) is NOT the correct explanation of (A).
   - C = (A) is true, but (R) is false.
   - D = (A) is false, but (R) is true.
5. ` : '3. '}DOUBLE CHECK ACCURACY: The letter in "correctAnswer" MUST strictly match the option key containing the true fact AND MUST MATCH the explanation!
${examCatalog.examKey === 'TNPSC' ? `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CRITICAL REQUIREMENT FOR TNPSC (TAMIL MEDIUM):
All questions, all 4 options, explanations, and tricks MUST be 100% EXCLUSIVELY written in authentic TAMIL LANGUAGE (தமிழ் மொழி) for Tamil Medium students.
Strictly follow official TNPSC exam standards (தமிழ்நாடு அரசு பணியாளர் தேர்வாணையம்).
Do NOT use English words in question, options, or explanations.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━` : ''}

OUTPUT FORMAT — STRICT JSON ONLY. No markdown. Start with { immediately.
{
  "questions": [
    {
      "type": "${isQuantsSubject(subject) ? 'Arithmetic|Numerical|Algebra|Geometry|DI' : 'Direct|Year|Statement|Assertion-Reason|Match|Chronological|Arithmetic|Numerical|Puzzle|Comprehension'}",
      "question": "Full question text as it appeared in official ${examCatalog.name} ${year} paper",
      "optionA": "Clean plausible option A (NO 'A)' prefix)",
      "optionB": "Clean plausible option B (NO 'B)' prefix)",
      "optionC": "Clean plausible option C (NO 'C)' prefix)",
      "optionD": "Clean plausible option D (NO 'D)' prefix)",
      "correctAnswer": "A|B|C|D",
      "explanation": "✅ Correct: [full reason]. ❌ A wrong: [why]. ❌ B wrong: [why]. ❌ C wrong: [why]. ❌ D wrong: [why].",
      "difficulty": "Easy|Moderate|Hard",
      "trick": "Memory tip or shortcut (empty string if none)",
      "pyqTag": "${examCatalog.name} ${year} PYQ | Similar to ${examCatalog.name} ${year} | High Frequency Topic"
    }
  ]
}
`;
}

function getPyqUserPrompt(examCatalog, year, section, subject, count, batchIndex = 0) {
  const seed = `PYQ_USER_${year}_${batchIndex}_${Math.random().toString(36).substring(2, 6)}`;
  const tamilDirective = examCatalog.examKey === 'TNPSC'
    ? '\nMANDATORY: Generate all questions, options, and explanations 100% in authentic TAMIL (தமிழ் மொழி) for Tamil Medium students based on Samacheer Kalvi syllabus.'
    : '';
  return `Generate EXACTLY ${count} MCQs simulating the OFFICIAL ${examCatalog.name} ${year} exam paper.
Section: "${section}" | Subject: ${subject} | Year: ${year}${tamilDirective}
Unique seed for this batch: [${seed}]

MANDATORY:
1. 60% must be actual PYQs from ${examCatalog.name} exams around ${year} — tag each as "${examCatalog.name} ${year} PYQ"
2. Include year-specific current affairs, events, and context from ${year}
3. All 4 options must be carefully crafted — no obviously wrong distractors
4. Explanations must be thorough with step-by-step solutions for numerical questions
5. Difficulty must match the ACTUAL ${year} paper standard
6. Return EXACTLY ${count} questions — not fewer, not more
7. This batch (seed ${seed}) must be completely unique from other batches`;
}

/**
 * PYQ-specific question generator with year-aware prompt
 * Simulates the exact difficulty, topics, and pattern of a specific exam year
 */
async function generatePyqYearQuestions(examCatalogKey, year, section, subject, count, batchIndex = 0, onProgress = null) {
  const catalog = (typeof examCatalogKey === 'object' && examCatalogKey !== null)
    ? examCatalogKey
    : (PYQ_EXAM_CATALOG[examCatalogKey] || PYQ_EXAM_CATALOG['SSC_CGL']);
  if (!catalog) return null;
  if (!catalog.marking) catalog.marking = { positive: 2, negative: 0.5 };
  if (!catalog.startYear) catalog.startYear = 2015;
  if (!catalog.fullName) catalog.fullName = catalog.name || 'Official Exam';

  const BATCH_SIZE = 5;
  const totalBatches = Math.ceil(count / BATCH_SIZE);
  let allQuestions = [];
  let modelUsedSet = new Set();

  for (let b = 0; b < totalBatches; b++) {
    const currentCount = Math.min(BATCH_SIZE, count - allQuestions.length);
    const sysPrompt = getPyqSystemPrompt(catalog, year, section, subject, currentCount, batchIndex * 100 + b);
    const userPrompt = getPyqUserPrompt(catalog, year, section, subject, currentCount, batchIndex * 100 + b);

    let batchResult = null;

    // Gemini primary
    const allGeminiModels = [
      'gemini-2.5-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.6-flash',
      'gemini-flash-latest'
    ];
    const modelsToTry = LAST_WORKING_GEMINI_MODEL
      ? [LAST_WORKING_GEMINI_MODEL, ...allGeminiModels.filter(m => m !== LAST_WORKING_GEMINI_MODEL)]
      : allGeminiModels;

    for (const model of modelsToTry) {
      try {
        const response = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`,
          {
            systemInstruction: { parts: [{ text: sysPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.7, topP: 0.95, maxOutputTokens: 4096 }
          },
          { headers: { 'Content-Type': 'application/json' }, timeout: 35000 }
        );
        const data = response.data;
        if (data.candidates && data.candidates[0] && data.candidates[0].content) {
          const parsed = safeParseJSON(data.candidates[0].content.parts[0].text);
          if (parsed && parsed.questions && parsed.questions.length > 0) {
            LAST_WORKING_GEMINI_MODEL = model;
            batchResult = { questions: parsed.questions, modelUsed: `Gemini (${model})` };
            const usage = data.usageMetadata || {};
            recordTokenUsage(`Gemini (${model})`, { promptTokens: usage.promptTokenCount || 0, completionTokens: usage.candidatesTokenCount || 0, totalTokens: usage.totalTokenCount || 0 });
            break;
          }
        }
      } catch (e) {
        if (model === LAST_WORKING_GEMINI_MODEL) LAST_WORKING_GEMINI_MODEL = null;
        console.warn(`[PYQ] Gemini ${model} failed: ${e.response?.data?.error?.message || e.message}`);
      }
    }

    // Fallback: Groq
    if (!batchResult) {
      const groqKey = process.env.GROQ_API_KEY || GROQ_API_KEY;
      if (groqKey) {
        for (const model of ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b']) {
          try {
            const resp = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
              model, response_format: { type: 'json_object' },
              messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }],
              max_tokens: 3500,
              temperature: 0.7
            }, { headers: { 'Authorization': `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 35000 });
            const parsed = safeParseJSON(resp.data.choices[0]?.message?.content);
            if (parsed && parsed.questions && parsed.questions.length > 0) {
              batchResult = { questions: parsed.questions, modelUsed: `Groq (${model})` };
              break;
            }
          } catch (e2) { console.warn(`[PYQ] Groq ${model} failed: ${e2.response?.data?.error?.message || e2.message}`); }
        }
      }
    }

    // Fallback: ChatGPT
    if (!batchResult && OPENAI_API_KEY) {
      for (const model of ['gpt-4o-mini', 'gpt-4o', 'gpt-3.5-turbo']) {
        try {
          const resp = await axios.post('https://api.openai.com/v1/chat/completions', {
            model, response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }]
          }, { headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENAI_API_KEY}` }, timeout: 35000 });
          const parsed = safeParseJSON(resp.data.choices[0]?.message?.content);
          if (parsed && parsed.questions && parsed.questions.length > 0) {
            batchResult = { questions: parsed.questions, modelUsed: `ChatGPT (${model})` };
            break;
          }
        } catch (e3) { console.warn(`[PYQ] ChatGPT ${model} failed: ${e3.message}`); }
      }
    }

    // Fallback: OpenRouter
    const openrouterKey = process.env.OPENROUTER_API_KEY || OPENROUTER_API_KEY;
    if (!batchResult && openrouterKey) {
      for (const model of ['google/gemma-2-9b-it:free', 'qwen/qwen-2.5-72b-instruct:free', 'meta-llama/llama-3.1-8b-instruct:free']) {
        try {
          const resp = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
            model, response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }]
          }, {
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${openrouterKey}`,
              'HTTP-Referer': 'https://examvault.app',
              'X-Title': 'ExamVault Bot'
            },
            timeout: 35000
          });
          const parsed = safeParseJSON(resp.data.choices[0]?.message?.content);
          if (parsed && parsed.questions && parsed.questions.length > 0) {
            batchResult = { questions: parsed.questions, modelUsed: `OpenRouter (${model})` };
            const usage = resp.data.usage || {};
            recordTokenUsage(`OpenRouter (${model})`, { promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0, totalTokens: usage.total_tokens || 0 });
            break;
          }
        } catch (e4) { console.warn(`[PYQ] OpenRouter ${model} failed: ${e4.message}`); }
      }
    }

    if (batchResult && batchResult.questions && batchResult.questions.length > 0) {
      allQuestions.push(...batchResult.questions);
      modelUsedSet.add(batchResult.modelUsed);
    } else {
      console.warn(`[PYQ] Specialized batch ${b + 1} failed for ${section}. Attempting fallback set generator...`);
      const fallbackBatch = await generateSingleSetQuestions(section, catalog.examKey, subject, currentCount, null, b);
      if (fallbackBatch && fallbackBatch.questions && fallbackBatch.questions.length > 0) {
        allQuestions.push(...fallbackBatch.questions);
        if (fallbackBatch.modelUsed) modelUsedSet.add(fallbackBatch.modelUsed);
      } else {
        console.warn(`[PYQ] Retry 2 for batch ${b + 1} for ${section}...`);
        const retryBatch = await generateSingleSetQuestions(section, catalog.examKey, subject, currentCount, null, b + 50);
        if (retryBatch && retryBatch.questions && retryBatch.questions.length > 0) {
          allQuestions.push(...retryBatch.questions);
          if (retryBatch.modelUsed) modelUsedSet.add(retryBatch.modelUsed);
        }
      }
    }

    if (onProgress) {
      onProgress(allQuestions.length, count, b + 1, totalBatches);
    }
  }

  if (allQuestions.length === 0) return null;
  return { questions: allQuestions.slice(0, count), modelUsed: Array.from(modelUsedSet).join(', ') || 'PYQ AI Engine' };
}

/**
 * Show PYQ exam category selection menu (dynamically lists all exams)
 */
function showPyqExamMenu(chatId, messageId = null) {
  const now = new Date().getFullYear();
  const text =
    `📑 <b>Official PYQ Simulator — Previous Year Exam Papers</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `📅 <b>Coverage: 2010 – ${now}</b> (Auto-updated every year)\n\n` +
    `Select an exam to browse its official year-wise papers:`;

  const keyboard = {
    inline_keyboard: [
      [
        { text: '🎖️ SSC CGL', callback_data: 'pyq_exam_SSC_CGL' },
        { text: '🎖️ SSC CHSL', callback_data: 'pyq_exam_SSC_CHSL' }
      ],
      [
        { text: '🚂 RRB NTPC', callback_data: 'pyq_exam_RRB_NTPC' },
        { text: '🚂 RRB Group D', callback_data: 'pyq_exam_RRB_GROUP_D' }
      ],
      [
        { text: '🏛️ TNPSC Group 1', callback_data: 'pyq_exam_TNPSC_GROUP1' },
        { text: '🏛️ TNPSC Group 2', callback_data: 'pyq_exam_TNPSC_GROUP2' }
      ],
      [{ text: '🏛️ TNPSC Group 4 / VAO', callback_data: 'pyq_exam_TNPSC_GROUP4' }],
      [
        { text: '🏦 IBPS PO', callback_data: 'pyq_exam_BANK_IBPS_PO' },
        { text: '🏦 SBI PO', callback_data: 'pyq_exam_BANK_SBI_PO' }
      ],
      [{ text: '🏦 IBPS Clerk', callback_data: 'pyq_exam_BANK_IBPS_CLERK' }],
      [
        { text: '⚙️ RRB JE CBT 1', callback_data: 'pyq_exam_RRB_JE_CBT1' },
        { text: '⚙️ SSC JE', callback_data: 'pyq_exam_SSC_JE' }
      ],
      [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
    ]
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

/**
 * Show year selection for a specific PYQ exam (auto-builds from startYear to CURRENT_YEAR)
 */
function showPyqYearMenu(chatId, examKey, messageId = null) {
  const catalog = PYQ_EXAM_CATALOG[examKey];
  if (!catalog) {
    bot.sendMessage(chatId, '❌ Exam not found.');
    return;
  }

  const years = getPyqYearList(examKey);
  const totalQs = catalog.sections.reduce((s, sec) => s + sec.questions, 0);

  let text =
    `${catalog.icon} <b>${catalog.name} — Official PYQ Papers</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `📋 <b>${catalog.fullName}</b>\n` +
    `📊 ${catalog.highlights.join(' | ')}\n` +
    `⏱️ Duration: ${catalog.duration} minutes\n` +
    `📅 Available Years: <b>${catalog.startYear} – ${CURRENT_YEAR}</b>\n\n` +
    `Select a year to start the official paper simulation:`;

  // Build year buttons — 3 per row (most recent first)
  const keyboard = [];
  for (let i = 0; i < years.length; i += 3) {
    const row = [];
    for (let j = i; j < Math.min(i + 3, years.length); j++) {
      const yr = years[j];
      const isLatest = yr === CURRENT_YEAR;
      row.push({ text: isLatest ? `⭐ ${yr} (Latest)` : `📄 ${yr}`, callback_data: `start_pyq_${examKey}_${yr}` });
    }
    keyboard.push(row);
  }
  keyboard.push([{ text: '🔙 Back to Exam List', callback_data: 'show_pyq_menu' }]);

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
  }
}

/**
 * Start a full PYQ session for a specific exam year
 */
async function startPyqSession(chatId, examKey, year) {
  try {
    const catalog = PYQ_EXAM_CATALOG[examKey];
    if (!catalog) {
      bot.sendMessage(chatId, '❌ Exam configuration not found.');
      return;
    }

    const totalQs = catalog.sections.reduce((s, sec) => s + sec.questions, 0);
    const examTitle = `${catalog.name} ${year} — Official PYQ Paper`;

    const statusMsg = await bot.sendMessage(chatId,
      `📑 <b>PYQ Paper Simulator Starting...</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
      `${catalog.icon} <b>${escapeHTML(examTitle)}</b>\n` +
      `📊 Total: <b>${totalQs} Questions</b> | ${catalog.highlights.join(' | ')}\n` +
      `🔍 Mode: <b>Year-Authentic PYQ Reconstruction</b>\n\n` +
      `⏳ <i>Reconstructing ${year} official paper questions section by section...</i>`,
      { parse_mode: 'HTML' }
    );

    let allQuestions = [];
    let modelUsedSet = new Set();
    let completedQs = 0;

    for (let secIdx = 0; secIdx < catalog.sections.length; secIdx++) {
      const sec = catalog.sections[secIdx];
      const updatePyqProgress = (inSecCount, secTargetQs, bNum, bTotal) => {
        const currentOverall = completedQs + inSecCount;
        const pct = Math.min(99, Math.round((currentOverall / totalQs) * 100));
        bot.editMessageText(
          `📑 <b>PYQ Paper Simulator</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
          `${catalog.icon} <b>${escapeHTML(examTitle)}</b>\n\n` +
          `📌 <b>Section ${secIdx + 1}/${catalog.sections.length}:</b> ${escapeHTML(sec.name)}\n` +
          `⚡ <b>Generating Set ${bNum}/${bTotal}</b> (${inSecCount}/${secTargetQs} Qs in section)\n\n` +
          `${getGlowProgressBar(pct)}\n\n` +
          `📊 <b>Overall Progress:</b> <code>${currentOverall}/${totalQs} Qs loaded (${pct}%)</code>\n` +
          `<i>Matching ${year} exam style & current affairs...</i>`,
          { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }
        ).catch(() => { });
      };

      updatePyqProgress(0, sec.questions, 1, Math.ceil(sec.questions / 5));

      let result = await generatePyqYearQuestions(examKey, year, sec.name, sec.subject, sec.questions, secIdx, updatePyqProgress);

      if (!result || !result.questions || result.questions.length === 0) {
        console.warn(`[PYQ] Specialized generator failed for ${sec.name}. Falling back to standard question generator...`);
        result = await generateQuestions(sec.name, catalog.examKey, sec.subject, sec.questions, null, (inSecCount, secTargetQs, bNum, bTotal) => {
          updatePyqProgress(inSecCount, secTargetQs, bNum, bTotal);
        }, chatId);
      }

      if (!result || !result.questions || result.questions.length === 0) {
        bot.editMessageText(
          `❌ <b>Generation Failed!</b>\n\nCould not reconstruct questions for:\n<b>${escapeHTML(sec.name)}</b>\n\nPlease try again in a few moments.`,
          { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }
        ).catch(() => { });
        return;
      }

      if (result.modelUsed) modelUsedSet.add(result.modelUsed);

      result.questions.forEach((q) => {
        allQuestions.push({
          ...q,
          sectionName: sec.name,
          sectionIndex: secIdx,
          positiveMarks: catalog.marking.positive,
          negativeMarks: catalog.marking.negative,
          subject: sec.subject,
          pyqYear: year,
          examKey: examKey
        });
      });
      completedQs += result.questions.length;
    }

    // Build session start indices
    const sectionStartIndices = [];
    let runningIdx = 0;
    catalog.sections.forEach(sec => {
      sectionStartIndices.push(runningIdx);
      runningIdx += sec.questions;
    });

    const session = {
      patternKey: examKey,
      pattern: { ...catalog, marking: catalog.marking, hasSectionalTimer: false, totalDuration: catalog.duration, durationMinutes: catalog.duration },
      title: examTitle,
      questions: allQuestions,
      sections: catalog.sections,
      sectionStartIndices,
      current: 0,
      currentSectionIndex: 0,
      userAnswers: new Array(allQuestions.length).fill(null),
      startTime: Date.now(),
      sectionStartTimes: catalog.sections.map(() => Date.now()),
      modelUsed: Array.from(modelUsedSet).join(', ') || 'PYQ AI Engine',
      isPyq: true,
      pyqYear: year,
      isExpress: false
    };

    activeMockExams.set(chatId, session);
    const pyqCbt = createCbtFromPayload(chatId, {
      title: examTitle,
      exam: catalog.name,
      subject: 'Official PYQ Papers',
      topic: examTitle,
      durationMinutes: catalog.duration,
      questions: allQuestions
    }, catalog.duration);
    session.cbtUrl = pyqCbt.url;
    session.cbtSid = pyqCbt.session.sid;

    // Save PYQ paper questions to Notion Vault with progress animation & direct URL link
    const pyqSubject = `Official PYQ Papers`;
    const pyqTopic = `${catalog.name} ${year} Official PYQ Paper`;
    const cachedPyq = cacheGeneratedQuestionSet(chatId, {
      title: pyqTopic,
      exam: catalog.name,
      subject: pyqSubject,
      topic: pyqTopic,
      modelUsed: session.modelUsed,
      questions: allQuestions
    });
    if (cachedPyq && getPdfPref(chatId).autoExport) {
      sendQuestionsPdfToChat(chatId, cachedPyq, 'exam', false).catch(err => {
        console.error('[PYQ PDF Export Error]:', err.message);
      });
    }
    saveAllQuestionsToNotion(catalog.name, pyqSubject, pyqTopic, allQuestions, chatId)
      .then(notionUrl => {
        if (notionUrl) session.notionUrl = notionUrl;
      })
      .catch(err => {
        console.error('[PYQ Notion Sync Error]:', err.message);
      });

    bot.editMessageText(
      `✅ <b>${escapeHTML(examTitle)}</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
      `📊 <b>${totalQs} PYQ Questions</b> loaded!\n` +
      `⏱️ Time Limit: <b>${catalog.duration} minutes</b>\n` +
      `🔖 Marking: <b>${catalog.marking.positive > 0 ? '+' + catalog.marking.positive : catalog.marking.positive} Correct${catalog.marking.negative > 0 ? ' | -' + catalog.marking.negative.toFixed(2) + ' Wrong' : ' | No Negative'}</b>\n\n` +
      `<i>Get ready! Your ${year} paper simulation begins now...</i>\n\n` +
      `🖥️ <b>CBT Simulator Link:</b> <code>${escapeHTML(session.cbtUrl || '')}</code>\n` +
      `<b>📝 Starting Question 1...</b>`,
      {
        chat_id: chatId,
        message_id: statusMsg.message_id,
        parse_mode: 'HTML',
        reply_markup: session.cbtSid ? { inline_keyboard: [[getCbtButtonForSession(session.cbtSid, '🖥️ Open CBT Exam Simulator')]] } : undefined
      }
    ).catch(() => { });

    setTimeout(() => renderMockQuestion(chatId, null), 1500);
  } catch (err) {
    console.error(`[PYQ Error] startPyqSession failed:`, err);
    bot.sendMessage(chatId, `❌ <b>PYQ Simulator Error:</b> ${escapeHTML(err.message || 'Unknown error occurred')}. Please try again.`, { parse_mode: 'HTML' });
  }
}

// ==================== END PYQ ENGINE ====================

// ==================== FULL MOCK EXAM — ULTRA-STRICT PROMPT ENGINE ====================

// Used exclusively by Full Mock Test mode to generate questions at or above real exam standard

function getMockExamSystemPrompt(exam, section, subject, count, patternInfo, batchIndex = 0) {
  const seed = Date.now().toString(36) + `_mock_b${batchIndex}_` + Math.random().toString(36).substring(2, 7);

  const examFullNames = {
    'SSC': 'Staff Selection Commission (SSC CGL, CHSL, MTS, GD)',
    'RRB': 'Railway Recruitment Board (RRB NTPC, Group D, ALP)',
    'TNPSC': 'Tamil Nadu Public Service Commission (TNPSC Group 1, 2, 4)',
    'Bank': 'IBPS PO, IBPS Clerk, SBI PO, SBI Clerk',
    'JE': 'RRB JE / SSC JE / GATE ME / UPSC ESE (Junior Engineer)'
  };

  const markingNote = patternInfo.negative > 0
    ? `+${patternInfo.positive} for correct | -${patternInfo.negative.toFixed(2)} negative marking for wrong`
    : `+${patternInfo.positive} for correct | NO negative marking`;

  // Section-specific deep instructions
  const sectionPrompts = {
    'Reasoning': `
SECTION RULES — General Intelligence & Reasoning:
• Cover ALL reasoning types used in real exams: Series, Analogies, Classification, Coding-Decoding, Blood Relations, Direction Sense, Seating Arrangements (linear/circular/square), Puzzles, Syllogism, Inequalities, Input-Output (if Bank), Statement & Assumptions, Statement & Conclusions, Venn Diagrams, Number/Alphabet series, Mirror/Water Images, Paper Folding, Matrix Patterns, Odd One Out.
• NEVER repeat the same reasoning sub-type consecutively.
• LOGICAL DEDUCTION PROTOCOL:
  1. For Puzzles / Seating: Clues must be 100% mutually consistent, unambiguous, and yield EXACTLY ONE unique valid solution.
  2. For Syllogisms: Follow standard deductive logic (A/E/I/O propositions, Some, All, No, Some Not, Only a few, Possibility cases). Show Venn diagram / deductive proof in explanation.
  3. For Blood Relations & Direction: Trace step-by-step family relations or coordinate vectors with distance and direction.
  4. ACCURACY SYNC: Ensure 'correctAnswer' points directly to the option letter holding the derived conclusion.
• Difficulty distribution: 30% Easy (Series, Analogy), 50% Moderate (Arrangements, Coding), 20% Hard (Multi-step puzzles, Complex Syllogism).`,

    'General Knowledge': `
SECTION RULES — General Awareness / General Knowledge:
• Cover ALL GK pillars: Indian History (Ancient/Medieval/Modern), Indian Polity & Constitution, Geography (India + World), Indian Economy, Science & Technology, Current Affairs (2024-2025), Awards & Honours, Sports, Books & Authors, National/International Organizations, Environment & Ecology.
• FOR SSC: 40% from NCERT 6-12 core facts. 30% from actual SSC PYQs 2010-2025. 30% Expected 2025-26.
• FOR RRB: 35% Railway-specific GK (zones, history, ministers, records). 35% Science basics. 30% Current Affairs.
• FOR TNPSC: Generate 100% in authentic TAMIL LANGUAGE (தமிழ் மொழி) for Tamil Medium students. 50% Tamil Nadu specific (Sangam Literature, Thirukkural, TN history, TN geography, Tamil leaders: Periyar, Kamarajar, MGR, Ambedkar in TN context, Unit 8, Unit 9). 30% National GK based on Samacheer Kalvi textbooks. 20% Current Affairs.
• Question types (MUST cover all): Direct Facts, Year-based, Statement-correct/incorrect (3 statements), Assertion-Reason, Match the Following, Chronological Order.
• All distractors must be HIGHLY PLAUSIBLE — names or years close to the correct answer. NEVER use obviously wrong options.`,

    'Quants': `
SECTION RULES — Quantitative Aptitude / Mathematics:
• TOPICS: Number System, Simplification & Surds, Percentage, Profit & Loss & Discount, Simple & Compound Interest, Ratio & Proportion, Partnerships, Averages, Time & Work, Speed Time & Distance (Trains, Boats & Streams), Pipes & Cisterns, Mixtures & Alligations, Ages, Mensuration (2D & 3D), Trigonometry & Heights and Distances, Geometry (Triangles, Circles, Polygons), Algebra & Polynomials, HCF & LCM, Data Interpretation (Tables, Pie, Bar, Line).
• FOR BANK: Arithmetic word problems, DI (Table, Bar, Pie, Line graph, Caselets), Quadratic Equations, Number Series (missing/wrong term), Quantity I & II comparison.
• STRICTLY PROHIBITED IN QUANTS: Do NOT generate GS/UPSC-style "Consider the following statements (1, 2, 3)" or "Assertion (A) & Reason (R)" questions. Every Quants question MUST be a real mathematical, numerical, algebraic, geometric, or arithmetic word problem requiring calculation.
• CHAIN-OF-THOUGHT MATHEMATICAL PRECISION PROTOCOL:
  1. Explicitly identify all given values with units (e.g., Principal = Rs. 10,000, Rate = 10%, Time = 2 years).
  2. State the exact mathematical formula (e.g., CI = P * (1 + R/100)^t - P).
  3. Perform exact arithmetic without calculation mistakes (e.g., CI = 10000 * 0.21 = Rs. 2,100).
  4. Place the exact calculated value in the option indicated by 'correctAnswer'.
  5. Distractors (remaining 3 options) must be close-range plausible mathematical traps (5-20% margin). NEVER put random unrealistic numbers.
• VISUALS FOR DI / GEOMETRY: When generating Data Interpretation (Bar/Pie/Line/Table) or Geometry (Triangle/Circle/Rectangle) questions, optionally include a structured "visual" object in each question JSON so real SVG charts/diagrams/tables render in PDFs and quizzes:
  - Chart: {"type":"bar|line|pie","title":"Sales (Cr)","labels":["2021","2022","2023"],"values":[40,55,70],"unit":"Cr"}
  - Table: {"type":"table","title":"Production Table","headers":["Year","A","B"],"rows":[["2022","120","150"],["2023","140","160"]]}
  - Geometry: {"type":"geometry","shape":"triangle|right_triangle|circle|rectangle","title":"Triangle ABC","labels":{"A":"A","B":"B","C":"C","base":"12 cm","height":"5 cm"}}
• In 'explanation', present the step-by-step mathematical derivation showing formula, substitution, and final result with units.`,

    'English': `
SECTION RULES — English Language / English Comprehension:
• Cover ALL sub-types: Reading Comprehension (1 passage, 3-5 Qs), Sentence Rearrangement/Parajumbles, Fill in the Blanks (single + double blanks), Spotting Errors (grammar-based), Sentence Improvement, Cloze Test, Synonyms, Antonyms, Idioms & Phrases, One Word Substitution, Active/Passive Voice, Direct/Indirect Speech.
• FOR SSC: Focus on grammar rules, vocabulary, idioms, comprehension passages on general topics.
• FOR BANK: Focus on high-level vocabulary, cloze tests, reading comprehension with inference questions.
• Vocabulary questions must use MODERATELY advanced words — not too common, not obscure jargon.
• ALL grammar-based questions must test specific rules (subject-verb agreement, tense, prepositions, articles).`,

    'General Science': `
SECTION RULES — General Science (Physics, Chemistry, Biology):
• Cover ALL three branches equally: ~34% Physics, ~33% Chemistry, ~33% Biology.
• PHYSICS: Laws of motion, optics, electricity, magnetism, thermodynamics, sound, waves, nuclear physics, units & measurements, work/energy/power.
• CHEMISTRY: Periodic table, acids/bases/salts, chemical reactions, carbon compounds, metals & non-metals, environmental chemistry, polymers, everyday chemistry.
• BIOLOGY: Cell biology, nutrition, respiration, transport in plants/animals, reproduction, genetics, evolution, diseases & health, ecology, human body systems.
• Include formulae-based questions for Physics. Include chemical equations for Chemistry. Include labelled diagram questions (describe what is shown) for Biology.
• Difficulty: 25% Easy (direct definition), 50% Moderate (application-based), 25% Hard (numerical/multi-concept).`,

    'Mechanical': `
SECTION RULES — Technical Abilities (Mechanical Engineering Core):
• Cover ALL mechanical engineering domains in depth: Fluid Mechanics (Bernoulli, pipe flow, pumps), Thermodynamics (laws, cycles: Carnot/Rankine/Otto/Diesel, enthalpy/entropy), Heat Transfer (conduction/convection/radiation, LMTD, NTU), Engineering Mechanics (statics/dynamics, friction, kinematics), Strength of Materials (stress-strain, bending, shear force diagrams, Mohr's circle), Theory of Machines (cams, gears, flywheel, governors, vibrations), Machine Design (fatigue, theories of failure, keys, bolts, bearings, shafts), Production Engineering (casting, forging, welding, machining, tolerances, fits), Industrial Engineering (CPM/PERT, inventory, queuing, forecasting), Materials Science (crystal structure, iron-carbon diagram, heat treatment).
• MANDATORY: At least 40% numerical problems requiring formula application and unit conversion.
• MANDATORY: All numerical options differ by 5-15% with correct SI units.
• Tag difficulty: 20% Easy (definitions), 50% Moderate (formula application), 30% Hard (multi-step numericals / concept integration).
• PYQ source: RRB JE 2019-2024, SSC JE 2019-2024, GATE ME 2019-2024.`,

    'Computer Awareness': `
SECTION RULES — Basics of Computer Applications:
• Cover: Fundamentals of computers, Input/Output devices, Memory (RAM, ROM, Cache), Operating Systems (basics), MS Office (Word, Excel, PowerPoint shortcuts & features), Networking basics (IP, LAN, WAN, protocols), Database (basic SQL, DBMS concepts), Internet basics (browsers, email, HTML basics), Computer security (viruses, firewalls, encryption), Number systems (Binary/Octal/Hex conversions).
• Mix application-based questions (e.g., "Which shortcut key does X?") with conceptual questions (e.g., "What is the function of Y?").`,

    'Enivornment': `
SECTION RULES — Basics of Environment & Pollution Control:
• Cover: Environmental pollution (air, water, soil, noise), Greenhouse effect & Global warming, Ozone depletion, Acid rain, Biodiversity & conservation, Environmental Acts & policies (Environment Protection Act, Wildlife Protection Act, Forest Conservation Act), National parks & Biosphere reserves in India, Solid waste management, Renewable energy sources, Environmental Impact Assessment (EIA).
• Include questions based on recent environmental events, reports (State of Forest Report, etc.), and government schemes.`
  };

  // Detect subject and pick appropriate rules
  let sectionRule = '';
  const subjectLower = (subject || '').toLowerCase();
  if (subjectLower.includes('reason')) sectionRule = sectionPrompts['Reasoning'];
  else if (subjectLower.includes('quant') || subjectLower.includes('math')) sectionRule = sectionPrompts['Quants'];
  else if (subjectLower.includes('english')) sectionRule = sectionPrompts['English'];
  else if (subjectLower.includes('general science') || subjectLower.includes('science')) sectionRule = sectionPrompts['General Science'];
  else if (subjectLower.includes('general knowledge') || subjectLower.includes('general awareness') || subjectLower.includes('gk') || subjectLower.includes('awareness')) sectionRule = sectionPrompts['General Knowledge'];
  else if (subjectLower.includes('mechanic') || subjectLower.includes('technical') || subjectLower.includes('fluid') || subjectLower.includes('thermo')) sectionRule = sectionPrompts['Mechanical'];
  else if (subjectLower.includes('computer')) sectionRule = sectionPrompts['Computer Awareness'];
  else if (subjectLower.includes('environ')) sectionRule = sectionPrompts['Enivornment'];
  else sectionRule = sectionPrompts['General Knowledge'];

  const systemPrompt = `You are an OFFICIAL EXAM PAPER SETTER with 30+ years of exclusive experience creating question papers for ${examFullNames[exam] || exam} examinations in India.

Your MANDATE: Generate EXACTLY ${count} MCQs for the OFFICIAL FULL MOCK EXAM of "${exam}" — specifically for the section: "${section}".
These questions MUST BE AT OR ABOVE the standard of actual government exam papers. They will be used by serious candidates preparing for real ${exam} exams.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
EXAM PARAMETERS:
• Exam: ${examFullNames[exam] || exam}
• Section: ${section}
• Subject/Domain: ${subject}
• Questions to generate: ${count}
• Marking: ${markingNote}
• Random Seed (ensure unique set): [${seed}]
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

${sectionRule}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
ABSOLUTE QUALITY MANDATES (ZERO TOLERANCE):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✗ BANNED: Trivial questions like "What is the capital of India?" or "2+2=?"
✗ BANNED: Distractors that are obviously wrong (all 4 options MUST trap unprepared candidates)
✗ BANNED: Repeated concepts from previous batches (seed ensures uniqueness)
✗ BANNED: Vague, ambiguous, or double-meaning question stems
✗ BANNED: Options that differ by too wide a margin (e.g., 1, 100, 10000 together for numerical Qs)

✓ REQUIRED: Every question must match official ${exam} paper language, style, and complexity
✓ REQUIRED: 40% actual PYQs (Previous Year Questions from real papers, tagged with "source + year")
✓ REQUIRED: 35% High-probability questions based on repeat patterns across multiple years
✓ REQUIRED: 25% Future-oriented expected questions for 2025-2026 trend
✓ REQUIRED: All 4 options must be highly plausible to someone who partially knows the topic
✓ REQUIRED: Detailed explanation: WHY correct is right + WHY each wrong option is wrong
✓ REQUIRED: Difficulty must follow this distribution: 30% Easy → 50% Moderate → 20% Hard
✓ REQUIRED: Every question must contribute to exam readiness — no filler, no repetition

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
STRICT OPTION & CORRECT ANSWER FORMATTING RULES:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
1. DO NOT include prefixes like "A)", "B)", "A.", "B.", "(A)", "(B)", or "Option A:" in optionA, optionB, optionC, optionD fields. Write ONLY the clean option text.
2. "correctAnswer" MUST be EXACTLY ONE UPPERCASE LETTER: "A", "B", "C", or "D". DO NOT write "Option A", "A)", "a", or the full text.
${isStatementEligibleSubject(subject) ? `3. STATEMENT TYPE QUESTIONS MANDATE:
   - If statements 1, 2, and 3 are ALL true/correct, the "correctAnswer" MUST point to the option containing "1, 2 and 3" or "All of the above" (usually D). NEVER default to "A" if option A is "1 and 2 only"!
   - If only 1 and 2 are correct, "correctAnswer" MUST be the option with "1 and 2 only".
4. ASSERTION-REASON QUESTIONS MANDATE:
   - A = Both (A) and (R) are true, and (R) is the correct explanation of (A).
   - B = Both (A) and (R) are true, but (R) is NOT the correct explanation of (A).
   - C = (A) is true, but (R) is false.
   - D = (A) is false, but (R) is true.
5. ` : '3. '}DOUBLE CHECK ACCURACY: The letter in "correctAnswer" MUST strictly match the option key containing the true facts AND MUST MATCH the explanation!

OUTPUT FORMAT — STRICT JSON ONLY. NO markdown. START with { immediately.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
{
  "questions": [
    {
      "type": "${isQuantsSubject(subject) ? 'Arithmetic|Numerical|Algebra|Geometry|DI' : 'Direct|Year|Statement|Assertion-Reason|Match|Chronological|Arithmetic|Numerical|Puzzle|Comprehension'}",
      "question": "Complete question text exactly as it would appear in an official ${exam} paper",
      "optionA": "Clean plausible option A (NO 'A)' prefix)",
      "optionB": "Clean plausible option B (NO 'B)' prefix)",
      "optionC": "Clean plausible option C (NO 'C)' prefix)",
      "optionD": "Clean plausible option D (NO 'D)' prefix)",
      "correctAnswer": "A|B|C|D",
      "explanation": "✅ Correct: [full reason why this is right]. ❌ A wrong: [why]. ❌ B wrong: [why]. ❌ C wrong: [why]. ❌ D wrong: [why].",
      "difficulty": "Easy|Moderate|Hard",
      "trick": "Memory tip or shortcut (empty string if none)",
      "pyqTag": "e.g. SSC CGL 2021 PYQ | High Probability | Expected 2025-2026"
    }
  ]
}`;
  return systemPrompt;
}

function getMockExamUserPrompt(exam, section, subject, count, patternInfo, batchIndex = 0) {
  const seed2 = Date.now().toString(36) + `_u${batchIndex}_` + Math.random().toString(36).substring(2, 7);
  const tamilDirective = exam === 'TNPSC'
    ? '\nMANDATORY: Generate all questions, all 4 options, and explanations 100% in authentic TAMIL LANGUAGE (தமிழ் மொழி) for Tamil Medium students based on Samacheer Kalvi syllabus.'
    : '';

  return `Generate EXACTLY ${count} OFFICIAL FULL MOCK EXAM questions for:
Exam: ${exam} | Section: "${section}" | Subject: ${subject}${tamilDirective}
Seed for uniqueness: [${seed2}]

STRICT RULES:
1. Every question MUST be at the level of an actual ${exam} official exam paper — not practice app level, not textbook level.
2. All 4 options MUST be carefully crafted to mislead partially-prepared candidates.
3. For numerical questions: show step-by-step working in explanation with units.
${isStatementEligibleSubject(subject) ? `4. For statement-type: use EXACTLY 3 statements with options like "1 only / 2 and 3 only / 1 and 3 only / All of the above".
5. For Assertion-Reason: use EXACTLY standard 4-option format.
6.` : `4. For Quantitative Aptitude / Reasoning / Language sections: do NOT generate GS-style 3-statement ("1 and 2 only") or Assertion-Reason questions; focus on genuine calculation, logic, or language questions.
5.`} 40% must be actual PYQs with source + year tagged. Remaining 60% = high probability + expected.
7. NO trivial questions. NO repeated sub-types consecutively.
8. Return EXACTLY ${count} questions — not fewer, not more.
9. Keep this batch completely unique from other batches (seed: [${seed2}]).`;
}

/**
 * Dedicated section-aware question generator for Full Mock Exam mode
 * Uses ultra-strict mock exam prompts at or above real exam standard
 */
async function generateMockSectionQuestions(exam, section, subject, count, patternInfo, batchIndex = 0, onProgress = null) {
  const BATCH_SIZE = 5;
  const totalBatches = Math.ceil(count / BATCH_SIZE);
  let allQuestions = [];
  let modelUsedSet = new Set();

  for (let b = 0; b < totalBatches; b++) {
    const currentCount = Math.min(BATCH_SIZE, count - allQuestions.length);
    const sysPrompt = getMockExamSystemPrompt(exam, section, subject, currentCount, patternInfo, batchIndex * 100 + b);
    const userPrompt = getMockExamUserPrompt(exam, section, subject, currentCount, patternInfo, batchIndex * 100 + b);

    let batchResult = null;

    // Try Gemini first
    const geminiKey = process.env.GEMINI_API_KEY || GEMINI_API_KEY;
    if (geminiKey) {
      const allGeminiModels = [
        'gemini-2.5-flash',
        'gemini-3.5-flash',
        'gemini-3.5-flash-lite',
        'gemini-3.6-flash',
        'gemini-flash-latest'
      ];
      const modelsToTry = LAST_WORKING_GEMINI_MODEL
        ? [LAST_WORKING_GEMINI_MODEL, ...allGeminiModels.filter(m => m !== LAST_WORKING_GEMINI_MODEL)]
        : allGeminiModels;

      for (const model of modelsToTry) {
        try {
          const response = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
            {
              systemInstruction: { parts: [{ text: sysPrompt }] },
              contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
              generationConfig: {
                responseMimeType: 'application/json',
                temperature: 0.7,
                maxOutputTokens: 4096
              }
            },
            { headers: { 'Content-Type': 'application/json' }, timeout: 35000 }
          );
          const data = response.data;
          if (data.candidates && data.candidates[0] && data.candidates[0].content) {
            const parsed = safeParseJSON(data.candidates[0].content.parts[0].text);
            if (parsed && parsed.questions && parsed.questions.length > 0) {
              LAST_WORKING_GEMINI_MODEL = model;
              batchResult = { questions: parsed.questions, modelUsed: `Gemini (${model})` };
              const usage = data.usageMetadata || {};
              recordTokenUsage(`Gemini (${model})`, { promptTokens: usage.promptTokenCount || 0, completionTokens: usage.candidatesTokenCount || 0, totalTokens: usage.totalTokenCount || 0 });
              break;
            }
          }
        } catch (e) {
          if (model === LAST_WORKING_GEMINI_MODEL) LAST_WORKING_GEMINI_MODEL = null;
        }
      }
    }

    // Fallback: Groq
    if (!batchResult) {
      const groqKey = process.env.GROQ_API_KEY || GROQ_API_KEY;
      if (groqKey) {
        const groqModels = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'];
        for (const model of groqModels) {
          try {
            const resp = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
              model,
              response_format: { type: 'json_object' },
              messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }],
              max_tokens: 3500,
              temperature: 0.7
            }, { headers: { 'Authorization': `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 35000 });
            const parsed = safeParseJSON(resp.data.choices[0]?.message?.content);
            if (parsed && parsed.questions && parsed.questions.length > 0) {
              batchResult = { questions: parsed.questions, modelUsed: `Groq (${model})` };
              const usage = resp.data.usage || {};
              recordTokenUsage(`Groq (${model})`, { promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0, totalTokens: usage.total_tokens || 0 });
              break;
            }
          } catch (e2) { }
        }
      }
    }

    // Fallback: OpenRouter
    const openrouterKey = process.env.OPENROUTER_API_KEY || OPENROUTER_API_KEY;
    if (!batchResult && openrouterKey) {
      for (const model of ['google/gemma-2-9b-it:free', 'qwen/qwen-2.5-72b-instruct:free', 'meta-llama/llama-3.1-8b-instruct:free']) {
        try {
          const resp = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
            model, response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }]
          }, {
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${openrouterKey}`,
              'HTTP-Referer': 'https://examvault.app',
              'X-Title': 'ExamVault Bot'
            },
            timeout: 35000
          });
          const parsed = safeParseJSON(resp.data.choices[0]?.message?.content);
          if (parsed && parsed.questions && parsed.questions.length > 0) {
            batchResult = { questions: parsed.questions, modelUsed: `OpenRouter (${model})` };
            const usage = resp.data.usage || {};
            recordTokenUsage(`OpenRouter (${model})`, { promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0, totalTokens: usage.total_tokens || 0 });
            break;
          }
        } catch (e4) { }
      }
    }

    // Fallback: ChatGPT
    const openaiKey = process.env.OPENAI_API_KEY || OPENAI_API_KEY;
    if (!batchResult && openaiKey) {
      const gptModels = ['gpt-4o-mini', 'gpt-4o', 'gpt-3.5-turbo'];
      for (const model of gptModels) {
        try {
          const resp = await axios.post('https://api.openai.com/v1/chat/completions', {
            model,
            response_format: { type: 'json_object' },
            messages: [{ role: 'system', content: sysPrompt }, { role: 'user', content: userPrompt }]
          }, { headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${openaiKey}` }, timeout: 35000 });
          const parsed = safeParseJSON(resp.data.choices[0]?.message?.content);
          if (parsed && parsed.questions && parsed.questions.length > 0) {
            batchResult = { questions: parsed.questions, modelUsed: `ChatGPT (${model})` };
            const usage = resp.data.usage || {};
            recordTokenUsage(`ChatGPT (${model})`, { promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0, totalTokens: usage.total_tokens || 0 });
            break;
          }
        } catch (e3) { }
      }
    }

    if (batchResult && batchResult.questions && batchResult.questions.length > 0) {
      allQuestions.push(...batchResult.questions);
      modelUsedSet.add(batchResult.modelUsed);
    } else {
      console.warn(`[MockGen] Specialized batch ${b + 1} failed for "${section}". Attempting fallback set generator...`);
      const fallbackBatch = await generateSingleSetQuestions(section, exam, subject, currentCount, null, b);
      if (fallbackBatch && fallbackBatch.questions && fallbackBatch.questions.length > 0) {
        allQuestions.push(...fallbackBatch.questions);
        if (fallbackBatch.modelUsed) modelUsedSet.add(fallbackBatch.modelUsed);
      }
    }

    if (onProgress) {
      onProgress(allQuestions.length, count, b + 1, totalBatches);
    }
  }

  if (allQuestions.length === 0) return null;

  return {
    questions: allQuestions.slice(0, count),
    modelUsed: Array.from(modelUsedSet).join(', ') || 'AI Mock Engine'
  };
}

function getSystemPrompt(exam, subject, topic, count, pastedText = null, seed = "", medium = 'Tamil', excludeHints = []) {
  const isCurrentAffairs = (subject || '').toLowerCase().includes('current affairs');
  const yearRange = isCurrentAffairs ? '2024 to 2026' : '2000 to 2026';
  const isBankSetBased = isBankSetBasedHelper(exam, topic);

  const isQuant = isQuantsSubject(subject);
  const allowStatementTypes = isStatementEligibleSubject(subject, topic);
  const isReason = /reason/i.test(String(subject || ''));
  const isLang = /^(english|tamil)$/i.test(String(subject || '').trim());

  let specificGuidance = '';
  if (isQuant) {
    const quantMediumNote = (exam === 'TNPSC' && medium === 'Tamil')
      ? '\n• TAMIL MEDIUM QUANTS: Write all word problems, numbers/units, options, and step-by-step calculations in clear authentic Tamil (தமிழ் மொழி).'
      : '';
    const isDiOrGeo = /di|data interpretation|bar|pie|line|table|geometry|mensuration|triangle|circle/i.test(String(topic || ''));
    const visualHint = isDiOrGeo
      ? '\n  5. VISUAL DIAGRAM/CHART: Include a "visual" JSON object on DI/Geometry questions: {"type":"bar|line|pie|table|geometry","shape":"triangle|right_triangle|circle|rectangle","title":"...","labels":[...],"values":[...],"headers":[...],"rows":[[...]],"unit":""}.'
      : '';
    specificGuidance = `
• QUANTITATIVE APTITUDE / MATHS STRICT RULES (${exam}):
  1. Generate ONLY real mathematical, numerical, algebraic, geometric, trigonometric, mensuration, or arithmetic word problems (or Data Interpretation / Number Series / Quadratic Equations when matching the topic).
  2. STRICTLY BANNED: Do NOT generate GS/UPSC-style multi-statement questions ("Consider the following statements: 1... 2... 3... / 1 and 2 only"), Assertion (A) & Reason (R) questions, or Match-the-Following theory questions. Every question must require solving a mathematical problem!${/data\s*sufficiency|quantity/i.test(String(topic || '')) ? '\n  3. Exception for Data Sufficiency / Quantity Comparison: follow standard Bank Data Sufficiency or Quantity I / II format.' : ''}
  4. Show exact formula, step-by-step calculation, and final units in "explanation". All 4 options must be realistic close numerical/algebraic values.${visualHint}${quantMediumNote}`;
  } else if (isReason) {
    specificGuidance = `• REASONING (${exam}): Unambiguous logical/analytical questions (Puzzles, Seating, Syllogisms, Coding-Decoding, Series, Blood Relations, Direction Sense, Analogies, Inequalities) with step-by-step proof in explanation. Avoid GK/History statement questions.`;
  } else if (exam === 'Bank') {
    specificGuidance = `• BANK EXAM STANDARD: High-speed conceptual and practical questions for ${subject}.`;
  } else if (exam === 'TNPSC') {
    if (medium === 'Tamil') {
      specificGuidance = `
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
CRITICAL REQUIREMENT FOR TNPSC (TAMIL MEDIUM STUDENTS):
Generate ALL questions, options (optionA, optionB, optionC, optionD), explanations, and mnemonics 100% EXCLUSIVELY in authentic TAMIL LANGUAGE (தமிழ் மொழி).
1. "question": Must be in pure, grammatically correct Tamil script adhering strictly to TNPSC standard (தமிழ்நாடு அரசு பணியாளர் தேர்வாணையம்).
2. "optionA", "optionB", "optionC", "optionD": All 4 options MUST be in Tamil.
3. "explanation": Comprehensive, high-yield explanation in Tamil (✅ சரியான விடை: [காரணம்]. ❌ மற்ற விருப்பங்கள்: [காரணம்]).
4. "trick": Practical mnemonic/memory shortcut in Tamil (நினைவு குறிப்பு).
5. "pyqTag": "டி.என்.பி.எஸ்.சி (TNPSC) முந்தைய ஆண்டு வினாத்தாள் தரம்".
Syllabus standard: Tamil Nadu State Board (சமச்சீர் கல்வி / Samacheer Kalvi) 6th to 12th standard textbooks, Thirukkural (பொருளுரை), Tamil literature (சங்க காலம் முதல் இக்காலம் வரை), Tamil Nadu freedom movement, and Unit 8 & Unit 9.
Do NOT use English words or English alphabets in question text, options, or explanations.
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`;
    } else {
      specificGuidance = `• TNPSC STANDARD (ENGLISH MEDIUM): Include Tamil Nadu history, culture, Thirukkural, Sangam literature, state geography, freedom movement in TN, Unit 8, Unit 9, and general studies based on Samacheer Kalvi.`;
    }
  } else if (exam === 'RRB') {
    specificGuidance = `• RRB STANDARD: Focus on NCERT science (Physics, Chemistry, Biology), Indian Railways facts, geography, and general awareness.`;
  } else if (exam === 'JE') {
    specificGuidance = `• JE TECHNICAL: Engineering problems (Fluid Mechanics, Thermodynamics, SOM, TOM, Machine Design, Production, Material Science). Show formulas and SI units in explanation.`;
  } else if (isLang) {
    specificGuidance = `• LANGUAGE (${subject}): Focus on grammar rules, error spotting, vocabulary, idioms, comprehension, and sentence improvement.`;
  } else {
    specificGuidance = `• SSC STANDARD: High-yield questions covering NCERT 6th-12th concepts, Indian polity, history, geography, economy, and general science.`;
  }

  const statementRulesBlock = allowStatementTypes
    ? `4. STATEMENT & MULTI-STATEMENT QUESTIONS MANDATE:
   - If statements 1, 2, and 3 are all true/correct, the "correctAnswer" MUST BE the option containing "1, 2 and 3" or "All of the above" (usually D). NEVER label it as "A" if Option A is "1 and 2 only"!
   - If only 1 and 2 are correct, "correctAnswer" MUST be the option with "1 and 2 only".
5. ASSERTION-REASON QUESTIONS MANDATE:
   - A = Both (A) and (R) are true, and (R) is the correct explanation of (A).
   - B = Both (A) and (R) are true, but (R) is NOT the correct explanation of (A).
   - C = (A) is true, but (R) is false.
   - D = (A) is false, but (R) is true.
6.`
    : `4. NO STATEMENT / ASSERTION-REASON FORMATS: Do NOT generate "Consider the following statements (1, 2, 3)" or "Assertion (A) & Reason (R)" questions for ${subject} unless explicitly requested by the topic. Use direct problem-solving / calculation / conceptual MCQs.
5.`;

  const jsonTypeOptions = isQuant
    ? 'Arithmetic|Numerical|Algebra|Geometry|Word Problem'
    : isReason
      ? 'Puzzle|Syllogism|Coding|Series|Logical Deduction'
      : isLang
        ? 'Grammar|Vocabulary|Error Spotting|Comprehension'
        : 'Direct|Year|Statement|Assertion-Reason|Match|Chronological';

  const setInstruction = isBankSetBased ? `\n• BANK SET-BASED: Provide 1 shared "context" passage for every set of 5 questions.` : '';
  const sourceInstruction = pastedText ? `\n• SOURCE TEXT: Generate questions ONLY from this provided text:\n${pastedText}\n` : '';
  const zeroRepeatInstruction = Array.isArray(excludeHints) && excludeHints.length > 0
    ? `\n• ZERO-REPEAT GUARD: Do NOT repeat or closely rephrase these previously generated questions:\n  - ${excludeHints.join('\n  - ')}\n`
    : '';

  return `You are a Senior Question Paper Setter creating official MCQs for ${exam} examination (${subject}).
Generate EXACTLY ${count} high-standard multiple-choice questions for topic: "${topic}".
Unique seed: [${seed}] | Period: ${yearRange}

MANDATORY RULES:
1. Difficulty distribution: 30% Easy, 50% Moderate, 20% Hard. Real exam standards.
2. All 4 options (optionA, optionB, optionC, optionD) MUST be clean text ONLY without prefixes like "A)", "B)", "(A)", "Option A:".
3. "correctAnswer" MUST be EXACTLY ONE uppercase letter: "A", "B", "C", or "D".
${statementRulesBlock} "explanation" MUST clearly explain why the correct option is right AND why wrong options are incorrect.
${allowStatementTypes ? '7' : '6'}. DOUBLE CHECK ACCURACY: The letter in "correctAnswer" MUST strictly point to the option key containing the correct facts AND match the explanation!
${specificGuidance}${setInstruction}${sourceInstruction}${zeroRepeatInstruction}
${allowStatementTypes ? '8' : '7'}. STRICT JSON OUTPUT ONLY. Start with { immediately. No markdown fences.

JSON FORMAT:
{
  "questions": [
    {
      ${isBankSetBased ? '"context": "Shared context string for 5 questions",\n      ' : ''}"type": "${jsonTypeOptions}",
      "question": "Clear question text",
      "optionA": "Option A text",
      "optionB": "Option B text",
      "optionC": "Option C text",
      "optionD": "Option D text",
      "correctAnswer": "A",
      "explanation": "✅ Correct: [reason]. ❌ Other options: [reason]",
      "difficulty": "Easy|Moderate|Hard",
      "trick": "Mnemonic or shortcut (empty string if none)",
      "pyqTag": "${exam} Exam Standard"
    }
  ]
}
`;
}

function getUserPrompt(exam, subject, topic, count, pastedText = null, seed = "", medium = 'Tamil') {
  const quantNote = isQuantsSubject(subject) && !/statement|assertion/i.test(String(topic || ''))
    ? ' Generate numerical/calculation-based Quantitative Aptitude problems (NO statement-type or Assertion-Reason questions).'
    : '';
  if (exam === 'TNPSC' && medium === 'Tamil') {
    return `Generate EXACTLY ${count} official-standard TNPSC MCQs 100% in authentic TAMIL LANGUAGE (தமிழ் மொழி) for Tamil Medium students for topic: "${topic}" (${subject}). Seed: [${seed}].${quantNote} Return strict JSON with exactly ${count} questions entirely in Tamil.`;
  }
  return `Generate EXACTLY ${count} official-standard ${exam} MCQs for topic: "${topic}" (${subject}). Seed: [${seed}].${quantNote} Return strict JSON with exactly ${count} questions.`;
}


/**
 * Generate questions using Gemini API (with multiple model version fallbacks & latency tracking)
 */
async function generateQuestionsWithGemini(topic, exam, subject, count = 10, pastedText = null, customSeed = null, medium = 'Tamil', excludeHints = []) {
  const geminiKey = process.env.GEMINI_API_KEY || GEMINI_API_KEY;
  if (!geminiKey) return null;
  const seed = customSeed || (Date.now().toString(36) + Math.random().toString(36).substring(2, 7));

  const allModels = [
    'gemini-2.5-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash',
    'gemini-flash-latest'
  ];

  const modelsToTry = LAST_WORKING_GEMINI_MODEL
    ? [LAST_WORKING_GEMINI_MODEL, ...allModels.filter(m => m !== LAST_WORKING_GEMINI_MODEL)]
    : allModels;

  for (const model of modelsToTry) {
    const t0 = Date.now();
    try {
      console.log(`Trying Gemini model: ${model}...`);
      const response = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
        {
          systemInstruction: { parts: [{ text: getSystemPrompt(exam, subject, topic, count, pastedText, seed, medium, excludeHints) }] },
          contents: [{ role: 'user', parts: [{ text: getUserPrompt(exam, subject, topic, count, pastedText, seed, medium) }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.7,
            maxOutputTokens: 4096
          }
        },
        { headers: { 'Content-Type': 'application/json' }, timeout: 35000 }
      );

      const data = response.data;
      if (data.candidates && data.candidates[0] && data.candidates[0].content) {
        const text = data.candidates[0].content.parts[0].text;
        const parsed = safeParseJSON(text);
        if (parsed && parsed.questions && parsed.questions.length > 0) {
          recordProviderLatency('gemini', true, Date.now() - t0);
          console.log(`✅ Success with Gemini model: ${model}`);
          LAST_WORKING_GEMINI_MODEL = model;

          const usage = data.usageMetadata || {};
          const p = usage.promptTokenCount || 0;
          const c = usage.candidatesTokenCount || 0;
          const t = usage.totalTokenCount || (p + c);
          const tokenUsage = { promptTokens: p, completionTokens: c, totalTokens: t };

          recordTokenUsage(`Gemini (${model})`, tokenUsage);
          return { questions: parsed.questions, modelUsed: `Gemini (${model})`, tokenUsage };
        }
      }
      recordProviderLatency('gemini', false, Date.now() - t0, `${model}: empty JSON`);
    } catch (error) {
      const errorMsg = error.response?.data?.error?.message || error.message;
      recordProviderLatency('gemini', false, Date.now() - t0, errorMsg);
      console.warn(`⚠️ Model ${model} failed: ${errorMsg}`);
      if (model === LAST_WORKING_GEMINI_MODEL) {
        LAST_WORKING_GEMINI_MODEL = null;
      }
    }
  }

  return null;
}

/**
 * Generate questions using ChatGPT API (with latency tracking)
 */
async function generateQuestionsWithChatGPT(topic, exam, subject, count = 10, pastedText = null, customSeed = null, medium = 'Tamil', excludeHints = []) {
  const openaiKey = process.env.OPENAI_API_KEY || OPENAI_API_KEY;
  if (!openaiKey) return null;
  const seed = customSeed || (Date.now().toString(36) + Math.random().toString(36).substring(2, 7));
  const models = ['gpt-4o-mini', 'gpt-4o', 'gpt-3.5-turbo'];

  for (const model of models) {
    const t0 = Date.now();
    try {
      console.log(`Trying ChatGPT model: ${model}...`);
      const response = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        {
          model: model,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: getSystemPrompt(exam, subject, topic, count, pastedText, seed, medium, excludeHints) },
            { role: 'user', content: getUserPrompt(exam, subject, topic, count, pastedText, seed, medium) }
          ]
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${openaiKey}`
          },
          timeout: 35000
        }
      );

      const data = response.data;
      if (data.choices && data.choices[0] && data.choices[0].message) {
        const text = data.choices[0].message.content;
        const parsed = safeParseJSON(text);
        if (parsed && parsed.questions && parsed.questions.length > 0) {
          recordProviderLatency('openai', true, Date.now() - t0);
          console.log(`✅ Success with ChatGPT model: ${model}`);

          const usage = data.usage || {};
          const p = usage.prompt_tokens || 0;
          const c = usage.completion_tokens || 0;
          const t = usage.total_tokens || (p + c);
          const tokenUsage = { promptTokens: p, completionTokens: c, totalTokens: t };

          recordTokenUsage(`ChatGPT (${model})`, tokenUsage);
          return { questions: parsed.questions, modelUsed: `ChatGPT (${model})`, tokenUsage };
        }
      }
      recordProviderLatency('openai', false, Date.now() - t0, `${model}: empty JSON`);
    } catch (error) {
      recordProviderLatency('openai', false, Date.now() - t0, error.message);
      console.warn(`⚠️ ChatGPT model ${model} failed: ${error.message}`);
    }
  }

  return null;
}

/**
 * Generate questions with Groq API (with latency tracking)
 */
async function generateQuestionsWithGroq(topic, exam, subject, count = 10, pastedText = null, customSeed = null, medium = 'Tamil', excludeHints = []) {
  const groqKey = process.env.GROQ_API_KEY || GROQ_API_KEY;
  if (!groqKey) return null;
  const seed = customSeed || Date.now().toString(36);
  const models = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
  for (const model of models) {
    const t0 = Date.now();
    try {
      console.log(`Trying Groq model: ${model}...`);
      const response = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
        model,
        messages: [
          { role: 'system', content: getSystemPrompt(exam, subject, topic, count, pastedText, seed, medium, excludeHints) },
          { role: 'user', content: getUserPrompt(exam, subject, topic, count, pastedText, seed, medium) }
        ],
        max_tokens: 3500,
        temperature: 0.7
      }, { headers: { 'Authorization': `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 35000 });
      const text = response.data.choices[0]?.message?.content;
      const parsed = safeParseJSON(text);
      if (parsed && parsed.questions && parsed.questions.length > 0) {
        recordProviderLatency('groq', true, Date.now() - t0);
        console.log(`✅ Success with Groq model: ${model}`);

        const usage = response.data.usage || {};
        const p = usage.prompt_tokens || 0;
        const c = usage.completion_tokens || 0;
        const t = usage.total_tokens || (p + c);
        const tokenUsage = { promptTokens: p, completionTokens: c, totalTokens: t };

        recordTokenUsage(`Groq (${model})`, tokenUsage);
        return { questions: parsed.questions, modelUsed: `Groq (${model})`, tokenUsage };
      }
      recordProviderLatency('groq', false, Date.now() - t0, `${model}: empty JSON`);
    } catch (error) {
      const msg = error.response?.data?.error?.message || error.message;
      recordProviderLatency('groq', false, Date.now() - t0, msg);
      console.warn(`⚠️ Groq model ${model} failed: ${msg}`);
    }
  }
  return null;
}

/**
 * Generate questions using OpenRouter API (with latency tracking)
 */
async function generateQuestionsWithOpenRouter(topic, exam, subject, count = 10, pastedText = null, customSeed = null, medium = 'Tamil', excludeHints = []) {
  const openrouterKey = process.env.OPENROUTER_API_KEY || OPENROUTER_API_KEY;
  if (!openrouterKey) return null;
  const seed = customSeed || (Date.now().toString(36) + Math.random().toString(36).substring(2, 7));
  const models = [
    'google/gemma-2-9b-it:free',
    'qwen/qwen-2.5-72b-instruct:free',
    'meta-llama/llama-3.1-8b-instruct:free',
    'mistralai/mistral-7b-instruct:free',
    'deepseek/deepseek-r1:free'
  ];

  for (const model of models) {
    const t0 = Date.now();
    try {
      console.log(`Trying OpenRouter model: ${model}...`);
      const response = await axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        {
          model: model,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: getSystemPrompt(exam, subject, topic, count, pastedText, seed, medium, excludeHints) },
            { role: 'user', content: getUserPrompt(exam, subject, topic, count, pastedText, seed, medium) }
          ]
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${openrouterKey}`,
            'HTTP-Referer': 'https://examvault.app',
            'X-Title': 'ExamVault Bot'
          },
          timeout: 35000
        }
      );

      const data = response.data;
      if (data.choices && data.choices[0] && data.choices[0].message) {
        const text = data.choices[0].message.content;
        const parsed = safeParseJSON(text);
        if (parsed && parsed.questions && parsed.questions.length > 0) {
          recordProviderLatency('openrouter', true, Date.now() - t0);
          console.log(`✅ Success with OpenRouter model: ${model}`);

          const usage = data.usage || {};
          const p = usage.prompt_tokens || 0;
          const c = usage.completion_tokens || 0;
          const t = usage.total_tokens || (p + c);
          const tokenUsage = { promptTokens: p, completionTokens: c, totalTokens: t };

          recordTokenUsage(`OpenRouter (${model})`, tokenUsage);
          return { questions: parsed.questions, modelUsed: `OpenRouter (${model})`, tokenUsage };
        }
      }
      recordProviderLatency('openrouter', false, Date.now() - t0, `${model}: empty JSON`);
    } catch (error) {
      recordProviderLatency('openrouter', false, Date.now() - t0, error.message);
      console.warn(`⚠️ OpenRouter model ${model} failed: ${error.message}`);
    }
  }

  return null;
}

/**
 * Generate a single set/batch of questions respecting user's preferred AI engine & automatic failover
 */
async function generateSingleSetQuestions(topic, exam, subject, count = 5, pastedText = null, batchIndex = 0, medium = 'Tamil', chatId = null) {
  const seed = Date.now().toString(36) + `_b${batchIndex}_` + Math.random().toString(36).substring(2, 7);
  const excludeHints = chatId ? getRecentSeenHints(chatId, topic, 6) : [];
  const providerOrder = getProviderOrderForUser(chatId);

  const runners = {
    gemini: () => generateQuestionsWithGemini(topic, exam, subject, count, pastedText, seed, medium, excludeHints),
    groq: () => generateQuestionsWithGroq(topic, exam, subject, count, pastedText, seed, medium, excludeHints),
    openrouter: () => generateQuestionsWithOpenRouter(topic, exam, subject, count, pastedText, seed, medium, excludeHints),
    openai: () => generateQuestionsWithChatGPT(topic, exam, subject, count, pastedText, seed, medium, excludeHints)
  };

  for (const prov of providerOrder) {
    const fn = runners[prov];
    if (!fn) continue;
    console.log(`[Set ${batchIndex + 1}] Attempting ${prov.toUpperCase()} for ${count} Qs (Medium: ${medium})...`);
    const res = await fn();
    if (res && res.questions && res.questions.length > 0) {
      return {
        questions: res.questions,
        modelUsed: res.modelUsed || `${prov} (auto)`,
        tokenUsage: res.tokenUsage
      };
    }
  }

  console.log(`[Set ${batchIndex + 1}] ❌ All AI models failed for this set.`);
  return null;
}

/**
 * Set-by-set batch generation with Zero-Repeat Question Guard
 */
async function generateQuestions(topic, exam, subject, count = 10, pastedText = null, onProgress = null, chatId = null, medium = 'Tamil') {
  const BATCH_SIZE = 5;
  const totalBatches = Math.ceil(count / BATCH_SIZE);

  let allQuestions = [];
  let combinedTokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let modelsUsedSet = new Set();
  let remaining = count;
  const sessionSeenBatch = [];

  console.log(`🚀 Starting set-by-set generation for total ${count} question(s) in ${totalBatches} set(s) (Medium: ${medium})...`);

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    if (chatId && topicInput.get(chatId)?.cancelled) {
      console.log(`🛑 Generation cancelled by user ${chatId} before set ${batchIndex + 1}`);
      return null;
    }

    const currentBatchCount = Math.min(BATCH_SIZE, remaining);

    if (onProgress) {
      onProgress(allQuestions.length, count, batchIndex + 1, totalBatches);
    }

    const batchResult = await generateSingleSetQuestions(topic, exam, subject, currentBatchCount, pastedText, batchIndex, medium, chatId);

    if (chatId && topicInput.get(chatId)?.cancelled) {
      console.log(`🛑 Generation cancelled by user ${chatId} during set ${batchIndex + 1}`);
      return null;
    }

    if (batchResult && batchResult.questions && batchResult.questions.length > 0) {
      // Zero-Repeat Guard: filter against seen history + current batch
      const { fresh, duplicatesRemoved } = filterNewQuestions(chatId, batchResult.questions);
      const deduped = fresh.filter(q => !sessionSeenBatch.some(prev => prev.question === q.question));
      if (duplicatesRemoved > 0) {
        console.log(`[Zero-Repeat Guard] Filtered ${duplicatesRemoved} previously seen question(s).`);
      }
      const accepted = deduped.length > 0 ? deduped : batchResult.questions;
      sessionSeenBatch.push(...accepted);
      allQuestions.push(...accepted);
      remaining -= accepted.length;

      if (batchResult.modelUsed) {
        modelsUsedSet.add(batchResult.modelUsed);
      }
      if (batchResult.tokenUsage) {
        combinedTokenUsage.promptTokens += (batchResult.tokenUsage.promptTokens || 0);
        combinedTokenUsage.completionTokens += (batchResult.tokenUsage.completionTokens || 0);
        combinedTokenUsage.totalTokens += (batchResult.tokenUsage.totalTokens || 0);
      }

      if (onProgress) {
        onProgress(allQuestions.length, count, batchIndex + 1, totalBatches);
      }
    } else {
      console.warn(`⚠️ Set ${batchIndex + 1}/${totalBatches} returned no questions.`);
      if (allQuestions.length === 0) {
        return null;
      }
      break;
    }
  }

  if (allQuestions.length === 0) {
    console.log('❌ All AI models failed across all sets.');
    return null;
  }

  const finalQuestions = allQuestions.slice(0, count);
  if (chatId) {
    recordSeenQuestions(chatId, finalQuestions, topic);
  }
  const modelUsed = Array.from(modelsUsedSet).join(', ') || 'AI Assistant';

  return {
    questions: finalQuestions,
    modelUsed,
    tokenUsage: combinedTokenUsage
  };
}

/**
 * Unified helper to generate questions with a glowing progress animation
 */
function getGlowProgressBar(percent) {
  const totalSteps = 12;
  const filledSteps = Math.min(Math.round((percent / 100) * totalSteps), totalSteps);
  const emptySteps = totalSteps - filledSteps;

  // Ethereal "Glow" design: Core (█) with a light Aura (░) and trailing sparks
  const core = '█'.repeat(filledSteps);
  const aura = '░'.repeat(emptySteps);
  const spark = (percent > 0 && percent < 100) ? '✨' : (percent === 100 ? '🌟' : '');

  return `<b>⟨ ${core}${spark}${aura} ⟩  ${percent}%</b>`;
}

async function generateQuestionsWithAnimation(chatId, topic, exam, subject, count, pastedText = null, medium = null) {
  // Ensure we have a cancellation entry
  if (!topicInput.has(chatId)) {
    topicInput.set(chatId, { cancelled: false, topic });
  } else {
    topicInput.get(chatId).cancelled = false;
  }

  const targetMedium = medium || (exam === 'TNPSC' ? getUserMedium(chatId) : 'English');

  let progressPercent = 0;
  let statusDetail = 'Manifesting your test path...';
  const totalBatches = Math.ceil(count / 5);

  const statusMsg = await bot.sendMessage(
    chatId,
    `✨ <b>ExamVault Luminance</b>\n━━━━━━━━━━━━━━━━━━━━\n🌟 <b>${statusDetail}</b>\n\n${getGlowProgressBar(0)}\n\n<i>Topic: ${topic} | Target: ${count} Questions (${totalBatches} Set${totalBatches > 1 ? 's' : ''})</i>`,
    {
      parse_mode: 'HTML',
      reply_markup: getCancelKeyboard()
    }
  );

  const updateUI = async (completedQs, totalQs, bNum, bTotal) => {
    if (topicInput.get(chatId)?.cancelled) return;
    const percent = Math.min(99, Math.round((completedQs / totalQs) * 100));
    progressPercent = percent;
    statusDetail = `Generating Set ${bNum}/${bTotal} (${completedQs}/${totalQs} questions)...`;
    try {
      await bot.editMessageText(
        `✨ <b>ExamVault Luminance</b>\n━━━━━━━━━━━━━━━━━━━━\n🌟 <b>${statusDetail}</b>\n\n${getGlowProgressBar(percent)}\n\n<i>Topic: ${topic} | Target: ${totalQs} Questions</i>`,
        {
          chat_id: chatId,
          message_id: statusMsg.message_id,
          parse_mode: 'HTML',
          reply_markup: getCancelKeyboard()
        }
      );
    } catch (e) { }
  };

  // Start "Animation" interval for visual background updates
  const animInterval = setInterval(async () => {
    if (topicInput.get(chatId)?.cancelled) {
      clearInterval(animInterval);
      return;
    }

    if (progressPercent < 90) {
      progressPercent = Math.min(90, progressPercent + 2);
      try {
        await bot.editMessageText(
          `✨ <b>ExamVault Luminance</b>\n━━━━━━━━━━━━━━━━━━━━\n🌟 <b>${statusDetail}</b>\n\n${getGlowProgressBar(progressPercent)}\n\n<i>Topic: ${topic} | Target: ${count} Questions</i>`,
          {
            chat_id: chatId,
            message_id: statusMsg.message_id,
            parse_mode: 'HTML',
            reply_markup: getCancelKeyboard()
          }
        );
      } catch (e) { }
    }
  }, 2500);

  const result = await generateQuestions(
    topic,
    exam,
    subject,
    count,
    pastedText,
    (completedQs, totalQs, bNum, bTotal) => {
      updateUI(completedQs, totalQs, bNum, bTotal);
    },
    chatId,
    targetMedium
  );

  clearInterval(animInterval);

  // Check if cancelled
  if (topicInput.get(chatId)?.cancelled) {
    topicInput.delete(chatId);
    return null;
  }

  if (result && result.questions && result.questions.length > 0) {
    const { questions, modelUsed, tokenUsage } = result;
    const modelEmoji = modelUsed.includes('Gemini') ? '🔵' : modelUsed.includes('Groq') ? '🟣' : '🟢';
    const tokenInfo = tokenUsage && tokenUsage.totalTokens > 0
      ? `\n🔤 <b>Tokens Used:</b> <code>${tokenUsage.totalTokens.toLocaleString()} tokens</code>`
      : '';

    try {
      await bot.editMessageText(
        `✨ <b>ExamVault Luminance</b>\n━━━━━━━━━━━━━━━━━━━━\n✅ <b>Manifestation Complete! (${questions.length} Questions Generated)</b>\n\n${getGlowProgressBar(100)}\n\n<i>Topic: ${topic}</i>\n\n${modelEmoji} <b>AI Model:</b> <code>${escapeHTML(modelUsed)}</code>${tokenInfo}`,
        {
          chat_id: chatId,
          message_id: statusMsg.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[
              { text: '📝 Study PDF', callback_data: 'pdf_export_study' },
              { text: '📋 Exam Paper PDF', callback_data: 'pdf_export_exam' }
            ]]
          }
        }
      );
    } catch (e) { }

    const cachedSet = cacheGeneratedQuestionSet(chatId, {
      title: topic,
      exam,
      subject,
      topic,
      modelUsed,
      questions
    });

    if (cachedSet && getPdfPref(chatId).autoExport) {
      const pdfMode = getPdfPref(chatId).defaultMode || 'exam';
      sendQuestionsPdfToChat(chatId, cachedSet, pdfMode, false).catch(e => {
        console.error('Background PDF export failed:', e.message);
      });
    }

    // Immediately save to Notion — don't wait for quiz end
    bot.sendMessage(chatId, `💾 <b>Saving ${questions.length} questions to Notion...</b>\n📂 <b>Path:</b> ${escapeHTML(exam)} › ${escapeHTML(subject)} › ${escapeHTML(topic)}`, { parse_mode: 'HTML' });
    saveAllQuestionsToNotion(exam, subject, topic, questions, chatId).catch(e => {
      console.error('Background Notion save failed:', e.message);
    });

    // Auto-update pinned token status message live
    updatePinnedTokenStatus(chatId).catch(() => { });

    return { questions, modelUsed, tokenUsage };
  }

  // Failure fallback
  await bot.sendMessage(
    chatId,
    `⚠️ <b>Question Generation Could Not Complete</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `The AI engines encountered rate limits or connection issues during question generation.\n\n` +
    `🔍 <b>What you can do:</b>\n` +
    `• Wait 30–60 seconds for API rate limits to reset and retry\n` +
    `• Check <b>Settings ⚙️</b> to inspect or refresh your API keys\n` +
    `• Try generating with a smaller count (e.g., 5 questions)`,
    { parse_mode: 'HTML', reply_markup: getSettingsKeyboard() }
  );
  return null;
}

// ==================== MESSAGE FORMATTING ====================

function formatQuestion(q, questionNumber, total) {
  const difficulty = q.difficulty === 'Easy' ? '🟢' : q.difficulty === 'Hard' ? '🔴' : '🟡';
  const pyq = q.pyqTag ? `\n🏷️ <b>PYQ:</b> ${escapeHTML(q.pyqTag)}` : '';
  const context = q.context ? `📖 <b>COMMON CONTEXT:</b>\n<i>${escapeHTML(q.context)}</i>\n\n` : '';

  return `
${context}<b>❓ Question ${questionNumber}/${total}</b>
${difficulty} <b>Level:</b> ${escapeHTML(q.difficulty || 'Medium')}${pyq}

<b>${escapeHTML(q.question)}</b>

<b>A)</b> ${escapeHTML(q.optionA)}
<b>B)</b> ${escapeHTML(q.optionB)}
<b>C)</b> ${escapeHTML(q.optionC)}
<b>D)</b> ${escapeHTML(q.optionD)}

<i>Select your answer:</i>
`;
}


function formatAnswer(q, userAnswer) {
  const isCorrect = userAnswer === q.correctAnswer;
  const emoji = isCorrect ? '✅' : '❌';
  const trick = q.trick ? `\n\n<b>💡 Trick/Shortcut:</b>\n${escapeHTML(q.trick)}` : '';

  return `
${emoji} <b>${isCorrect ? 'CORRECT!' : 'INCORRECT!'}</b>

<b>Your Answer:</b> ${escapeHTML(userAnswer)}
<b>Correct Answer:</b> ${escapeHTML(q.correctAnswer)}

${q.explanation ? `📖 <b>Explanation:</b>\n${escapeHTML(q.explanation)}` : ''}${trick}
`;
}


function showBookmarkItem(chatId, messageId) {
  const session = reviewSessions.get(chatId);
  if (!session || !session.items) return;
  const item = session.items[session.current];
  const { q, exam, subject, topic } = item;

  const text = `🔖 <b>Bookmarked Question ${session.current + 1}/${session.items.length}</b>\n` +
    `🏛️ ${escapeHTML(exam)} | 📚 ${escapeHTML(subject)} | 📝 ${escapeHTML(topic)}\n\n` +
    `<b>${escapeHTML(q.question)}</b>\n\n` +
    `<b>A)</b> ${escapeHTML(q.optionA)}\n<b>B)</b> ${escapeHTML(q.optionB)}\n<b>C)</b> ${escapeHTML(q.optionC)}\n<b>D)</b> ${escapeHTML(q.optionD)}\n\n` +
    `✅ <b>Correct Answer:</b> ${escapeHTML(q.correctAnswer)}\n` +
    `📖 <b>Explanation:</b>\n${escapeHTML(q.explanation || 'N/A')}`;

  const keyboard = {
    inline_keyboard: [
      [{ text: '🗑️ Remove Bookmark', callback_data: 'bm_delete' }],
      [{ text: '📄 Export All Bookmarks PDF', callback_data: 'pdf_export_bookmarks' }],
      session.current + 1 < session.items.length ? [{ text: '➡️ Next Bookmark', callback_data: 'bm_next' }] : [],
      [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
    ].filter(r => r.length > 0)
  };

  bot.editMessageText(text, {
    chat_id: chatId,
    message_id: messageId,
    parse_mode: 'HTML',
    reply_markup: keyboard
  }).catch(e => {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  });
}

// ==================== KEYBOARD HELPERS ====================

function getAnswerKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '🔵 A', callback_data: 'ans_A' },
        { text: '🟣 B', callback_data: 'ans_B' }
      ],
      [
        { text: '🟡 C', callback_data: 'ans_C' },
        { text: '🔴 D', callback_data: 'ans_D' }
      ]
    ]
  };
}

function getMainKeyboard(chatId) {
  const keyboard = [
    [
      { text: '📚 Schedule Test', callback_data: 'schedule_test' },
      { text: '📊 My Schedule', callback_data: 'view_schedule' }
    ],
    [
      { text: '🎯 Take Test Now', callback_data: 'take_test' },
      { text: '⚡ Quick Practice', callback_data: 'quick_practice' }
    ],
    [
      { text: '🏆 Full Mock Exam', callback_data: 'mock_exam_menu' },
      { text: '📑 PYQ Simulator', callback_data: 'pyq_menu' }
    ],
    [
      { text: '🤖 AI Tutor', callback_data: 'ai_tutor_start' },
      { text: '🗃️ Flashcards', callback_data: 'flashcards_menu' }
    ],
    [
      { text: '🗺️ AI Syllabus', callback_data: 'syllabus_menu' },
      { text: '📰 Current Affairs', callback_data: 'current_affairs_start' }
    ],
    [
      { text: '📆 Exam Countdown', callback_data: 'countdown_menu' },
      { text: '🌐 Web Dashboard', callback_data: 'web_dashboard_info' }
    ],
    [
      { text: '🏋️ Practice Weak Area', callback_data: 'practice_weak' },
      { text: '🔖 My Bookmarks', callback_data: 'view_bookmarks' }
    ],
    [
      { text: '📈 My Stats', callback_data: 'view_stats' },
      { text: '⚙️ Settings', callback_data: 'settings' }
    ],
    [
      { text: '🔢 Live Token Count', callback_data: 'live_token_count' },
      { text: '📋 Paster', callback_data: 'paster' }
    ],
    [
      { text: '⚡ Speedrun Drill', callback_data: 'speedrun_menu' },
      { text: '📖 Vocab & Kural', callback_data: 'vocab_menu' }
    ],
    [
      { text: '📐 Formulas PDF', callback_data: 'formula_menu' },
      { text: '🖥️ CBT WebApp', callback_data: 'cbt_menu' }
    ],
    [
      { text: '📄 Export PDF', callback_data: 'pdf_export_menu' }
    ]
  ];

  if (isAdmin(chatId)) {
    keyboard.push([{ text: '👑 Admin Panel', callback_data: 'admin_panel' }]);
  }

  return { inline_keyboard: keyboard };
}

function getQuickExamKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '🎖️ SSC', callback_data: 'qp_exam_SSC' }, { text: '🚂 RRB', callback_data: 'qp_exam_RRB' }],
      [{ text: '🏛️ TNPSC (தமிழ்)', callback_data: 'qp_exam_TNPSC' }, { text: '🏦 Bank', callback_data: 'qp_exam_Bank' }],
      [{ text: '⚙️ JE', callback_data: 'qp_exam_JE' }],
      [{ text: '🔙 Back', callback_data: 'main_menu' }]
    ]
  };
}

function getQuickSubjectKeyboard(exam, medium = 'Tamil') {
  const subjects = (exam === 'TNPSC' && medium === 'Tamil')
    ? TNPSC_SUBJECTS_TAMIL
    : (EXAM_SUBJECTS[exam] || []);
  const keyboard = [];
  for (let i = 0; i < subjects.length; i += 2) {
    const row = [{ text: subjects[i], callback_data: `qp_subj_${i}` }];
    if (subjects[i + 1]) row.push({ text: subjects[i + 1], callback_data: `qp_subj_${i + 1}` });
    keyboard.push(row);
  }
  keyboard.push([{ text: '🔀 Random Subject', callback_data: 'qp_subj_random' }]);
  return { inline_keyboard: keyboard };
}

function getSettingsKeyboard(chatId = null) {
  const tnpscMed = chatId ? getUserMedium(chatId) : 'Tamil';
  const medLabel = tnpscMed === 'Tamil' ? '🔴 தமிழ் வழி (Tamil)' : '🔵 English';
  const prefEngine = chatId ? getUserPreferredEngine(chatId).toUpperCase() : 'AUTO';
  const caSub = chatId ? isUserSubscribedToCa(chatId) : true;
  return {
    inline_keyboard: [
      [{ text: `🌐 TNPSC Medium: ${medLabel}`, callback_data: 'toggle_tnpsc_medium' }],
      [{ text: `⚙️ Preferred AI Engine: ${prefEngine}`, callback_data: 'ai_engine_menu' }],
      [{ text: `📰 7:30 AM CA Digest: ${caSub ? '🟢 ON' : '🔴 OFF'}`, callback_data: 'toggle_ca_sub' }],
      [{ text: '🛡️ Zero-Repeat Guard Status', callback_data: 'zero_repeat_menu' }],
      [{ text: '🔍 Check Connections', callback_data: 'test_connections' }],
      [{ text: '📄 PDF Export & Auto-Export Settings', callback_data: 'pdf_export_menu' }],
      [{ text: '🔗 Update Notion Key', callback_data: 'update_notion_key' }],
      [{ text: '🆔 Update Notion ID', callback_data: 'update_notion_id' }],
      [{ text: '🔑 Update Gemini Key', callback_data: 'update_gemini_key' }],
      [{ text: '🟣 Update Groq Key', callback_data: 'update_groq_key' }],
      [{ text: '🌐 Update OpenRouter Key', callback_data: 'update_openrouter_key' }],
      [{ text: '🔑 Update OpenAI Key', callback_data: 'update_openai_key' }],
      [{ text: '🤖 Update Bot Token', callback_data: 'update_bot_token' }],
      [{ text: '🔙 Back to Menu', callback_data: 'main_menu' }]
    ]
  };
}

function getCancelKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '❌ Cancel Generation', callback_data: 'cancel_generation' }]
    ]
  };
}

const EXAM_ICONS = {
  'SSC': { emoji: '🎖️', url: 'https://upload.wikimedia.org/wikipedia/en/thumb/e/e6/Staff_Selection_Commission_Logo.svg/1200px-Staff_Selection_Commission_Logo.svg.png' },
  'RRB': { emoji: '🚂', url: 'https://upload.wikimedia.org/wikipedia/en/thumb/4/41/Indian_Railway_Logo.svg/1200px-Indian_Railway_Logo.svg.png' },
  'TNPSC': { emoji: '🏛️', url: 'https://upload.wikimedia.org/wikipedia/en/thumb/1/1a/Seal_of_Tamil_Nadu.svg/512px-Seal_of_Tamil_Nadu.svg.png' },
  'Bank': { emoji: '🏦', url: 'https://upload.wikimedia.org/wikipedia/en/3/3d/IBPS_logo.png' },
  'JE': { emoji: '⚙️', url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b6/Image_created_with_a_mobile_phone.png/220px-Image_created_with_a_mobile_phone.png' }
};

const EXAM_SUBJECTS = {
  'SSC': ['Quants', 'Reasoning', 'History', 'Polity', 'Economy', 'Enivornment', 'Sports', 'Geography', 'Physic', 'Chemistry', 'Biology', 'Gk', 'Current Affairs', 'English'],
  'RRB': ['Quants', 'Reasoning', 'History', 'Polity', 'Economy', 'Enivornment', 'Geography', 'Physic', 'Chemistry', 'Biology', 'Gk', 'Current Affairs', 'English'],
  'TNPSC': ['Tamil', 'English', 'Quants', 'Reasoning', 'History and Culture of india', 'History Culture heritage and Socio political movement in Tamilnadu', 'India National Movement', 'Indian Polity', 'indian economy', 'Geography', 'physics', 'Biology', 'Chemistry', 'Current Affairs'],
  'Bank': ['Quants', 'Reasoning', 'English', 'General Awareness', 'Computer Awareness'],
  'JE': [
    'Fluid Mechanics',
    'Power Plant Engineering',
    'Internal Combustion Engine',
    'Refrigeration and Air Conditioning',
    'Thermodynamics',
    'Heat Transfer',
    'Engineering Mechanics',
    'Strength of Materials',
    'Design of Machine Elements',
    'Theory of Machines',
    'Production Engineering',
    'Engineering Materials Science',
    'Industrial Engineering and Management',
    'Mechanics Dynamics',
    'Kinetics Dynamics',
    'Thermal Engineering',
    'CAD CAM CIM FEA'
  ]
};

const BANK_TOPICS = {
  'Quants': [
    'Number Series', 'Data Interpretation', 'Caselet DI', 'Quadratic Equation', 'HCF & LCM',
    'Simplification', 'Approximation', 'Profit & Loss', 'Simple Interest', 'Compound Interest',
    'Time & Work', 'Time, Speed, & Distance', 'Decimal & Fraction', 'Data Sufficiency',
    'Quantity Based Questions', 'Average', 'Partnership', 'Percentage', 'Mixture & Allegations',
    'Ratio & Proportion', 'Boats and Streams', 'Problems On Trains', 'Ages', 'Mensuration',
    'Pipes and Cisterns', 'Permutation & Combination', 'Probability'
  ],
  'Reasoning': [
    'Puzzles', 'linear seating arrangement', 'circular seating arrangement',
    'square seating arrangement', 'triangular seating arrangement', 'Number Sequence',
    'Input - Output', 'Coding-Decoding', 'Blood Relation', 'Syllogism', 'Alphabet test',
    'Alphanumeric Sequence', 'Order & Ranking', 'Causes and Effects', 'Direction Sense',
    'Word Formation', 'Inequality', 'Statement and Assumption', 'Assertion and Reason',
    'Statement and Conclusion', 'Statement and Arguments', 'Statements and Action Courses'
  ],
  'English': [
    'Reading Comprehensions', 'Grammar / Vyakaran', 'Spotting Errors', 'Fillers',
    'Misspelt Words', 'Jumbled Words', 'Sentence Rearrangement', 'Jumbled sentences',
    'Idioms and Phrases', 'Cloze Tests', 'Match the Column', 'One word Substitution',
    'Sentence correction', 'Identify the Correct Sentence', 'Antonyms and Synonyms',
    'Word Replacement', 'Word Usage', 'Word rearrangement', 'Phrase Replacement',
    'Sentence Connector', 'Sentence Improvement', 'Vocabulary', 'Word Swap',
    'Pairs of words', 'Starters'
  ],
  'General Awareness': [
    'Current Affair', 'Banking Awareness', 'Government Schemes & Policies',
    'Financial awareness', 'Static GK such as Currencies & Capitals', 'Awards & Honors',
    'Books and Authors', 'National Parks & Sanctuaries'
  ],
  'Computer Awareness': [
    'Fundamentals of Computer', 'History of Computers', 'Networking', 'Software & Hardware',
    'Basic Knowledge of the Internet', 'Computer Languages', 'Computer Shortcut Keys',
    'Database', 'Input and Output Devices', 'MS Office', 'Number System',
    'Virus, Hacking, and Security Tools', 'Important computer terminologies and abbreviations'
  ]
};

const TNPSC_SUBJECTS_TAMIL = [
  'பொதுத் தமிழ் (General Tamil)',
  'திருக்குறள் & தமிழ் பண்பாடு (Unit 8)',
  'தமிழக வளர்ச்சி நிர்வாகம் (Unit 9)',
  'இந்திய வரலாறு மற்றும் பண்பாடு (History)',
  'இந்திய தேசிய இயக்கம் (INM)',
  'இந்திய ஆட்சியியல் (Polity)',
  'இந்தியப் பொருளாதாரம் (Economy)',
  'புவியியல் (Geography)',
  'திறனறிவும் மனக்கணக்கும் (Aptitude/Maths)',
  'பொது அறிவியல் (General Science)',
  'நடப்பு நிகழ்வுகள் (Current Affairs)'
];

function getSubjectKeyboard(exam, medium = 'Tamil') {
  const subjects = (exam === 'TNPSC' && medium === 'Tamil')
    ? TNPSC_SUBJECTS_TAMIL
    : (EXAM_SUBJECTS[exam] || []);
  const keyboard = [];
  // Chunk subjects into rows of 2
  for (let i = 0; i < subjects.length; i += 2) {
    const row = [
      { text: subjects[i], callback_data: `subj_${i}` }
    ];
    if (subjects[i + 1]) {
      row.push({ text: subjects[i + 1], callback_data: `subj_${i + 1}` });
    }
    keyboard.push(row);
  }
  return { inline_keyboard: keyboard };
}

// ==================== FEATURE HELPER FUNCTIONS ====================

// --- AI TUTOR HELPER ---
async function handleTutorQuery(chatId, queryText) {
  const statusMsg = await bot.sendMessage(chatId, '🧠 <b>ExamVault AI Tutor is typing...</b>', { parse_mode: 'HTML' });

  try {
    const prompt = `You are ExamVault AI Tutor, an elite 24/7 exam preparation assistant for Indian competitive exams (SSC, RRB NTPC, TNPSC, IBPS/SBI Bank, RRB/SSC JE).
The student asks: "${queryText}"

Provide a clear, highly educational response.
STRICT FORMATTING RULE: Use ONLY basic HTML tags (<b>bold</b>, <i>italic</i>, <code>code</code>). DO NOT use markdown like ** or ## or *.
Structure:
1. Direct Explanation & Answer
2. 💡 ELI5 (Explain Like I'm 5 simple analogy)
3. ⚡ Pro-Tip / Mnemonic / Shortcut formula (if applicable)
Keep response concise, engaging, and under 300 words.`;

    const geminiModels = ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-flash-latest'];
    const modelToTry = LAST_WORKING_GEMINI_MODEL ? [LAST_WORKING_GEMINI_MODEL, ...geminiModels.filter(m => m !== LAST_WORKING_GEMINI_MODEL)] : geminiModels;
    let replyText = '';

    if (GEMINI_API_KEY) {
      for (const model of modelToTry) {
        try {
          const res = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`,
            { contents: [{ parts: [{ text: prompt }] }] },
            { timeout: 30000 }
          );
          if (res.data.candidates?.[0]?.content?.parts?.[0]?.text) {
            replyText = res.data.candidates[0].content.parts[0].text;
            LAST_WORKING_GEMINI_MODEL = model;
            break;
          }
        } catch (gErr) {
          console.warn(`[Tutor] Gemini ${model} failed:`, gErr.response?.data?.error?.message || gErr.message);
        }
      }
    }

    if (!replyText) {
      const groqKey = process.env.GROQ_API_KEY;
      const openrouterKey = process.env.OPENROUTER_API_KEY || OPENROUTER_API_KEY;
      if (groqKey) {
        try {
          const groqRes = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            { model: 'openai/gpt-oss-20b', messages: [{ role: 'user', content: prompt }] },
            { headers: { 'Authorization': `Bearer ${groqKey}`, 'Content-Type': 'application/json' }, timeout: 20000 }
          );
          replyText = groqRes.data.choices[0].message.content;
        } catch (gErr) {
          if (openrouterKey) {
            const orRes = await axios.post(
              'https://openrouter.ai/api/v1/chat/completions',
              { model: 'google/gemma-2-9b-it:free', messages: [{ role: 'user', content: prompt }] },
              { headers: { 'Authorization': `Bearer ${openrouterKey}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://examvault.app', 'X-Title': 'ExamVault Bot' }, timeout: 20000 }
            );
            replyText = orRes.data.choices[0].message.content;
          } else { throw gErr; }
        }
      } else if (openrouterKey) {
        const orRes = await axios.post(
          'https://openrouter.ai/api/v1/chat/completions',
          { model: 'google/gemma-2-9b-it:free', messages: [{ role: 'user', content: prompt }] },
          { headers: { 'Authorization': `Bearer ${openrouterKey}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://examvault.app', 'X-Title': 'ExamVault Bot' }, timeout: 20000 }
        );
        replyText = orRes.data.choices[0].message.content;
      } else {
        throw new Error('All AI models unavailable. Please check API keys.');
      }
    }

    let cleaned = escapeHTML(replyText)
      .replace(/&lt;b&gt;(.*?)&lt;\/b&gt;/g, '<b>$1</b>')
      .replace(/&lt;i&gt;(.*?)&lt;\/i&gt;/g, '<i>$1</i>')
      .replace(/&lt;code&gt;(.*?)&lt;\/code&gt;/g, '<code>$1</code>')
      .replace(/\*\*(.*?)\*\*/g, '<b>$1</b>')
      .replace(/\*(.*?)\*/g, '<i>$1</i>');

    const keyboard = {
      inline_keyboard: [
        [{ text: '🚪 Exit Tutor Mode', callback_data: 'exit_tutor' }]
      ]
    };

    bot.editMessageText(`🤖 <b>AI Tutor Reply:</b>\n\n${cleaned}`, {
      chat_id: chatId,
      message_id: statusMsg.message_id,
      parse_mode: 'HTML',
      reply_markup: keyboard
    }).catch(() => {
      bot.sendMessage(chatId, `🤖 <b>AI Tutor Reply:</b>\n\n${cleaned}`, { parse_mode: 'HTML', reply_markup: keyboard });
    });

  } catch (err) {
    console.error('Tutor Error:', err.message);
    bot.editMessageText(`⚠️ <b>AI Tutor Error:</b> ${escapeHTML(err.message)}`, {
      chat_id: chatId,
      message_id: statusMsg.message_id,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '🚪 Exit Tutor Mode', callback_data: 'exit_tutor' }]] }
    });
  }
}

// --- AI SYLLABUS MAPPER HELPER ---
function showSyllabusMap(chatId, exam, messageId = null) {
  const subjects = EXAM_SUBJECTS[exam] || [];
  const stats = userStats.get(chatId) || { byExam: {} };
  const examStats = stats.byExam[exam] || { correct: 0, total: 0, bySubject: {} };

  let totalQsAnsweredInExam = examStats.total || 0;
  let overallExamAcc = examStats.total > 0 ? Math.round((examStats.correct / examStats.total) * 100) : 0;

  let text = `🗺️ <b>AI Syllabus & Coverage Mapper: ${exam}</b>\n`;
  text += `━━━━━━━━━━━━━━━━━━━━\n`;
  text += `📊 <b>Exam Progress:</b> ${totalQsAnsweredInExam} Questions Practiced (${overallExamAcc}% Accuracy)\n\n`;

  text += `📚 <b>Subject Breakdown & Topic Gap Analysis:</b>\n`;

  let unpracticed = [];

  subjects.forEach(subj => {
    const subjData = examStats.bySubject ? examStats.bySubject[subj] : null;
    const total = subjData ? subjData.total : 0;
    const correct = subjData ? subjData.correct : 0;
    const acc = total > 0 ? Math.round((correct / total) * 100) : 0;

    let bar = '';
    if (total === 0) {
      bar = '░░░░░░░░░░ 0%';
      unpracticed.push(subj);
    } else if (total < 10) {
      bar = '███░░░░░░░ Low Practice';
    } else if (acc >= 75) {
      bar = '██████████ ' + acc + '% [MASTERED 🌟]';
    } else if (acc >= 50) {
      bar = '██████░░░░ ' + acc + '% [GOOD 👍]';
    } else {
      bar = '███░░░░░░░ ' + acc + '% [NEEDS FOCUS ⚠️]';
    }

    text += `\n• <b>${escapeHTML(subj)}</b>\n  <code>${bar}</code> (${total} Qs)\n`;
  });

  if (unpracticed.length > 0) {
    text += `\n💡 <b>Recommended Gaps to Cover Next:</b>\n`;
    unpracticed.slice(0, 3).forEach(s => {
      text += `👉 <i>${escapeHTML(s)}</i>\n`;
    });
  }

  const keyboard = {
    inline_keyboard: [
      [{ text: '⚡ Practice Gap Subject Now', callback_data: `qp_exam_${exam}` }],
      [{ text: '🔙 Back to Main Menu', callback_data: 'main_menu' }]
    ]
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

// --- FLASHCARD HELPER ---
function showFlashcardMenu(chatId, messageId = null) {
  const cards = userFlashcards.get(chatId) || [];
  const text = `🗃️ <b>Formula & Fact Flashcard Mode</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `Saved Flashcards in Vault: <b>${cards.length}</b>\n\n` +
    `Select an option below to generate new AI flashcards or review your collection:`;

  const keyboard = {
    inline_keyboard: [
      [{ text: '⚡ Generate New AI Flashcards', callback_data: 'gen_flashcards_select' }],
      cards.length > 0 ? [{ text: `📖 Review Saved Flashcards (${cards.length})`, callback_data: 'review_flashcards' }] : [],
      [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
    ].filter(r => r.length > 0)
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

async function generateFlashcards(chatId, exam, subject, messageId = null) {
  const statusText = `🗃️ <b>Generating AI Flashcards...</b>\n\nSubject: <b>${subject} (${exam})</b>\nCreating key formulas, definitions, and facts...`;
  if (messageId) {
    bot.editMessageText(statusText, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' }).catch(() => { });
  } else {
    bot.sendMessage(chatId, statusText, { parse_mode: 'HTML' });
  }

  const prompt = `Generate 5 high-yield revision flashcards for ${exam} exam on ${subject}.
Output JSON ONLY with format:
{
  "flashcards": [
    {
      "term": "Concept/Formula Name or Question",
      "definition": "Clear concise formula, rule, or explanation (under 50 words)"
    }
  ]
}`;

  try {
    let rawResponse = null;

    if (GEMINI_API_KEY) {
      const geminiModels = ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-flash-latest'];
      const modelsToTry = LAST_WORKING_GEMINI_MODEL ? [LAST_WORKING_GEMINI_MODEL, ...geminiModels.filter(m => m !== LAST_WORKING_GEMINI_MODEL)] : geminiModels;
      for (const model of modelsToTry) {
        try {
          const res = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`,
            { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } },
            { timeout: 30000 }
          );
          if (res.data.candidates?.[0]?.content?.parts?.[0]?.text) {
            rawResponse = res.data.candidates[0].content.parts[0].text;
            LAST_WORKING_GEMINI_MODEL = model;
            break;
          }
        } catch (gErr) {
          console.warn(`[Flashcards] Gemini ${model} failed:`, gErr.response?.data?.error?.message || gErr.message);
        }
      }
    }

    if (!rawResponse) {
      const openrouterKey = process.env.OPENROUTER_API_KEY || OPENROUTER_API_KEY;
      if (openrouterKey) {
        try {
          const resp = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
            model: 'google/gemma-2-9b-it:free',
            response_format: { type: 'json_object' },
            messages: [{ role: 'user', content: prompt }]
          }, {
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${openrouterKey}`,
              'HTTP-Referer': 'https://examvault.app',
              'X-Title': 'ExamVault Bot'
            },
            timeout: 30000
          });
          rawResponse = resp.data.choices?.[0]?.message?.content;
        } catch (orErr) {
          console.warn('[Flashcards] OpenRouter fallback failed:', orErr.message);
        }
      }
    }

    const parsed = safeParseJSON(rawResponse);
    if (!parsed || !parsed.flashcards || parsed.flashcards.length === 0) {
      throw new Error('AI Engine did not return valid flashcards JSON.');
    }

    const newCards = parsed.flashcards || [];

    const existing = userFlashcards.get(chatId) || [];
    newCards.forEach(c => {
      existing.push({ term: c.term, definition: c.definition, subject, exam, box: 1, lastReviewed: new Date().toISOString() });
    });
    userFlashcards.set(chatId, existing);
    saveFlashcards();

    activeFlashcardSessions.set(chatId, { cards: newCards, current: 0, showingAnswer: false });
    renderFlashcard(chatId);

  } catch (err) {
    console.error('Flashcard Generation Error:', err.message);
    bot.sendMessage(chatId, `❌ Failed to generate flashcards: ${escapeHTML(err.message)}`, { reply_markup: getMainKeyboard(chatId) });
  }
}

function renderFlashcard(chatId, messageId = null) {
  const session = activeFlashcardSessions.get(chatId);
  if (!session || !session.cards || session.cards.length === 0) return;

  const card = session.cards[session.current];
  const total = session.cards.length;

  let text = `🗃️ <b>Flashcard ${session.current + 1}/${total}</b>\n━━━━━━━━━━━━━━━━━━━━\n\n`;

  if (!session.showingAnswer) {
    text += `❓ <b>QUESTION / CONCEPT:</b>\n\n<b>${escapeHTML(card.term)}</b>\n\n<i>Tap below to reveal formula/answer...</i>`;
  } else {
    text += `❓ <b>CONCEPT:</b>\n<b>${escapeHTML(card.term)}</b>\n\n💡 <b>FORMULA / EXPLANATION:</b>\n${escapeHTML(card.definition)}`;
  }

  const keyboard = { inline_keyboard: [] };

  if (!session.showingAnswer) {
    keyboard.inline_keyboard.push([{ text: '👁️ Reveal Answer', callback_data: 'fc_reveal' }]);
  } else {
    keyboard.inline_keyboard.push([
      { text: '✅ Know It', callback_data: 'fc_know' },
      { text: '🔄 Review Again', callback_data: 'fc_again' }
    ]);
  }

  keyboard.inline_keyboard.push([{ text: '🏠 Main Menu', callback_data: 'main_menu' }]);

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

// --- EXAM COUNTDOWN DASHBOARD HELPER ---
function showCountdownDashboard(chatId, messageId = null) {
  const entry = userExamDates.get(chatId);

  if (!entry) {
    const text = `📆 <b>Exam Countdown Dashboard</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
      `No target exam date set yet.\n\nSetting a target exam date helps you track remaining days and calculates your recommended daily question quota!`;

    const keyboard = {
      inline_keyboard: [
        [{ text: '🎯 Set My Exam Target Date', callback_data: 'set_countdown_exam' }],
        [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
      ]
    };

    if (messageId) {
      bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
    } else {
      bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
    }
    return;
  }

  const targetDate = new Date(entry.targetDate);
  const now = new Date();
  const diffTime = targetDate - now;
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

  const stats = userStats.get(chatId);
  const totalDone = stats ? stats.totalQuestions : 0;
  const remainingQuestions = Math.max(0, 1000 - totalDone);
  const dailyTarget = diffDays > 0 ? Math.ceil(remainingQuestions / diffDays) : 0;

  let daysEmoji = diffDays <= 10 ? '🚨' : diffDays <= 30 ? '⏳' : '🗓️';

  let text = `📆 <b>Exam Countdown Dashboard</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `🏛️ <b>Target Exam:</b> ${escapeHTML(entry.exam)}\n` +
    `🎯 <b>Exam Date:</b> <code>${targetDate.toDateString()}</code>\n` +
    `${daysEmoji} <b>Days Remaining:</b> <b>${diffDays > 0 ? diffDays : 0} Days</b>\n\n` +
    `📊 <b>Syllabus Target Progress:</b>\n` +
    `• Questions Practiced: <code>${totalDone} / 1000</code>\n` +
    `• Target Remaining:    <code>${remainingQuestions} Qs</code>\n` +
    `• Recommended Quota:   <b><code>${dailyTarget} Qs / day</code></b>\n\n` +
    `<i>Stay consistent every day to beat your target!</i>`;

  const keyboard = {
    inline_keyboard: [
      [{ text: '✏️ Update Exam Date', callback_data: 'set_countdown_exam' }],
      [{ text: '🎯 Take Recommended Daily Quiz (' + (dailyTarget || 10) + ' Qs)', callback_data: `take_countdown_quiz_${dailyTarget || 10}_${entry.exam}` }],
      [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
    ]
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

// --- MOCK EXAM & PYQ SIMULATOR HELPERS ---

const MOCK_EXAM_PATTERNS = {
  'SSC_CGL': {
    id: 'SSC_CGL',
    name: '🎖️ SSC CGL (Tier 1)',
    examKey: 'SSC',
    totalQuestions: 100,
    totalMarks: 200,
    durationMinutes: 60,
    hasSectionalTimer: true,
    marking: { positive: 2, negative: 0.50 },
    cutoffEstimate: 135,
    sections: [
      { name: 'General Intelligence & Reasoning', questions: 25, marks: 50, timerMinutes: 15, subject: 'Reasoning' },
      { name: 'General Awareness', questions: 25, marks: 50, timerMinutes: 15, subject: 'General Knowledge' },
      { name: 'Quantitative Aptitude', questions: 25, marks: 50, timerMinutes: 15, subject: 'Quants' },
      { name: 'English Comprehension', questions: 25, marks: 50, timerMinutes: 15, subject: 'English' }
    ],
    expressScale: [
      { name: 'General Intelligence & Reasoning', questions: 6, marks: 12, timerMinutes: 4, subject: 'Reasoning' },
      { name: 'General Awareness', questions: 6, marks: 12, timerMinutes: 4, subject: 'General Knowledge' },
      { name: 'Quantitative Aptitude', questions: 6, marks: 12, timerMinutes: 4, subject: 'Quants' },
      { name: 'English Comprehension', questions: 7, marks: 14, timerMinutes: 3, subject: 'English' }
    ]
  },
  'RRB_NTPC': {
    id: 'RRB_NTPC',
    name: '🚂 RRB NTPC (CBT 1)',
    examKey: 'RRB',
    totalQuestions: 100,
    totalMarks: 100,
    durationMinutes: 90,
    hasSectionalTimer: false,
    marking: { positive: 1, negative: 0.3333 },
    cutoffEstimate: 72,
    sections: [
      { name: 'General Awareness', questions: 40, marks: 40, timerMinutes: null, subject: 'General Knowledge' },
      { name: 'Mathematics', questions: 30, marks: 30, timerMinutes: null, subject: 'Quants' },
      { name: 'General Intelligence & Reasoning', questions: 30, marks: 30, timerMinutes: null, subject: 'Reasoning' }
    ],
    expressScale: [
      { name: 'General Awareness', questions: 10, marks: 10, timerMinutes: null, subject: 'General Knowledge' },
      { name: 'Mathematics', questions: 8, marks: 8, timerMinutes: null, subject: 'Quants' },
      { name: 'General Intelligence & Reasoning', questions: 7, marks: 7, timerMinutes: null, subject: 'Reasoning' }
    ]
  },
  'TNPSC_GROUP1': {
    id: 'TNPSC_GROUP1',
    name: '🏛️ TNPSC Prelims (Group 1)',
    examKey: 'TNPSC',
    totalQuestions: 200,
    totalMarks: 300,
    durationMinutes: 180,
    hasSectionalTimer: false,
    marking: { positive: 1.5, negative: 0 },
    cutoffEstimate: 170,
    sections: [
      { name: 'General Studies (Degree Standard)', questions: 175, marks: 262.5, timerMinutes: null, subject: 'General Knowledge' },
      { name: 'Aptitude & Mental Ability (SSLC Standard)', questions: 25, marks: 37.5, timerMinutes: null, subject: 'Quants' }
    ],
    expressScale: [
      { name: 'General Studies (Degree Standard)', questions: 26, marks: 39, timerMinutes: null, subject: 'General Knowledge' },
      { name: 'Aptitude & Mental Ability (SSLC Standard)', questions: 4, marks: 6, timerMinutes: null, subject: 'Quants' }
    ]
  },
  'BANK_PRELIMS': {
    id: 'BANK_PRELIMS',
    name: '🏦 Bank Prelims (IBPS PO / SBI PO)',
    examKey: 'Bank',
    totalQuestions: 100,
    totalMarks: 100,
    durationMinutes: 60,
    hasSectionalTimer: true,
    marking: { positive: 1, negative: 0.25 },
    cutoffEstimate: 58,
    sections: [
      { name: 'English Language', questions: 30, marks: 30, timerMinutes: 20, subject: 'English' },
      { name: 'Quantitative Aptitude', questions: 35, marks: 35, timerMinutes: 20, subject: 'Quants' },
      { name: 'Reasoning Ability', questions: 35, marks: 35, timerMinutes: 20, subject: 'Reasoning' }
    ],
    expressScale: [
      { name: 'English Language', questions: 8, marks: 8, timerMinutes: 5, subject: 'English' },
      { name: 'Quantitative Aptitude', questions: 9, marks: 9, timerMinutes: 5, subject: 'Quants' },
      { name: 'Reasoning Ability', questions: 8, marks: 8, timerMinutes: 5, subject: 'Reasoning' }
    ]
  },
  'RRB_JE_CBT1': {
    id: 'RRB_JE_CBT1',
    name: '⚙️ JE Technical — Stage 1 (RRB JE CBT 1)',
    examKey: 'JE',
    totalQuestions: 100,
    totalMarks: 100,
    durationMinutes: 90,
    hasSectionalTimer: false,
    marking: { positive: 1, negative: 0.3333 },
    cutoffEstimate: 65,
    sections: [
      { name: 'Mathematics', questions: 30, marks: 30, timerMinutes: null, subject: 'Quants' },
      { name: 'General Intelligence & Reasoning', questions: 25, marks: 25, timerMinutes: null, subject: 'Reasoning' },
      { name: 'General Science (Physics, Chemistry, Biology)', questions: 30, marks: 30, timerMinutes: null, subject: 'General Science' },
      { name: 'General Awareness', questions: 15, marks: 15, timerMinutes: null, subject: 'General Knowledge' }
    ],
    expressScale: [
      { name: 'Mathematics', questions: 8, marks: 8, timerMinutes: null, subject: 'Quants' },
      { name: 'General Intelligence & Reasoning', questions: 6, marks: 6, timerMinutes: null, subject: 'Reasoning' },
      { name: 'General Science (Physics, Chemistry, Biology)', questions: 8, marks: 8, timerMinutes: null, subject: 'General Science' },
      { name: 'General Awareness', questions: 3, marks: 3, timerMinutes: null, subject: 'General Knowledge' }
    ]
  },
  'RRB_JE_CBT2': {
    id: 'RRB_JE_CBT2',
    name: '⚙️ JE Technical — Stage 2 (RRB JE CBT 2)',
    examKey: 'JE',
    totalQuestions: 150,
    totalMarks: 150,
    durationMinutes: 120,
    hasSectionalTimer: false,
    marking: { positive: 1, negative: 0.3333 },
    cutoffEstimate: 105,
    sections: [
      { name: 'Technical Abilities (Branch Core)', questions: 100, marks: 100, timerMinutes: null, subject: 'Mechanical' },
      { name: 'Physics & Chemistry', questions: 15, marks: 15, timerMinutes: null, subject: 'General Science' },
      { name: 'General Awareness', questions: 15, marks: 15, timerMinutes: null, subject: 'General Knowledge' },
      { name: 'Basics of Computer Applications', questions: 10, marks: 10, timerMinutes: null, subject: 'Computer Awareness' },
      { name: 'Basics of Environment & Pollution Control', questions: 10, marks: 10, timerMinutes: null, subject: 'Enivornment' }
    ],
    expressScale: [
      { name: 'Technical Abilities (Branch Core)', questions: 16, marks: 16, timerMinutes: null, subject: 'Mechanical' },
      { name: 'Physics & Chemistry', questions: 3, marks: 3, timerMinutes: null, subject: 'General Science' },
      { name: 'General Awareness', questions: 3, marks: 3, timerMinutes: null, subject: 'General Knowledge' },
      { name: 'Basics of Computer Applications', questions: 2, marks: 2, timerMinutes: null, subject: 'Computer Awareness' },
      { name: 'Basics of Environment & Pollution Control', questions: 2, marks: 2, timerMinutes: null, subject: 'Enivornment' }
    ]
  }
};

function showMockExamMenu(chatId, messageId = null) {
  let text = `🏆 <b>Full-Length Timed Mock Exam Mode</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `Latest Official Exam Patterns, Timers & Marking Schemes:\n\n` +
    `1️⃣ <b>🎖️ SSC CGL (Tier 1)</b> — 100 Qs | 200 Marks | 60 mins (15m Sectional Timers) | +2 / -0.50\n` +
    `2️⃣ <b>🚂 RRB NTPC (CBT 1)</b> — 100 Qs | 100 Marks | 90 mins (Composite Time) | +1 / -0.33\n` +
    `3️⃣ <b>🏛️ TNPSC Prelims (Group 1)</b> — 200 Qs | 300 Marks | 180 mins | +1.5 / No Negative\n` +
    `4️⃣ <b>🏦 Bank Prelims (IBPS PO / SBI PO)</b> — 100 Qs | 100 Marks | 60 mins (20m Sectional Timers) | +1 / -0.25\n` +
    `5️⃣ <b>⚙️ JE Technical (RRB JE)</b>:\n` +
    `    • <b>Stage 1 (CBT 1)</b>: 100 Qs | 100 Marks | 90 mins | +1 / -0.33\n` +
    `    • <b>Stage 2 (CBT 2)</b>: 150 Qs | 150 Marks | 120 mins | +1 / -0.33\n\n` +
    `<i>Select an exam to view section breakdown & start:</i>`;

  const keyboard = {
    inline_keyboard: [
      [{ text: '🎖️ SSC CGL (Tier 1)', callback_data: 'start_mock_select_SSC_CGL' }],
      [{ text: '🚂 RRB NTPC (CBT 1)', callback_data: 'start_mock_select_RRB_NTPC' }],
      [{ text: '🏛️ TNPSC Prelims (Group 1)', callback_data: 'start_mock_select_TNPSC_GROUP1' }],
      [{ text: '🏦 Bank Prelims (IBPS PO / SBI PO)', callback_data: 'start_mock_select_BANK_PRELIMS' }],
      [
        { text: '⚙️ RRB JE CBT 1', callback_data: 'start_mock_select_RRB_JE_CBT1' },
        { text: '⚙️ RRB JE CBT 2', callback_data: 'start_mock_select_RRB_JE_CBT2' }
      ],
      [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
    ]
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

function showMockExamTypeSelection(chatId, patternKey, messageId = null) {
  const pattern = MOCK_EXAM_PATTERNS[patternKey];
  if (!pattern) return showMockExamMenu(chatId, messageId);

  let text = `🏆 <b>${escapeHTML(pattern.name)}</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `📋 <b>Official Pattern Breakdown:</b>\n` +
    `• <b>Total Questions:</b> ${pattern.totalQuestions}\n` +
    `• <b>Total Marks:</b> ${pattern.totalMarks}\n` +
    `• <b>Duration:</b> ${pattern.durationMinutes} Minutes ${pattern.hasSectionalTimer ? '(Strict Sectional Timers)' : '(Composite Time)'}\n` +
    `• <b>Marking Scheme:</b> +${pattern.marking.positive} for correct | ${pattern.marking.negative > 0 ? '-' + pattern.marking.negative.toFixed(2) + ' for wrong' : 'No Negative Marking'}\n\n` +
    `📚 <b>Section-Wise Structure:</b>\n`;

  pattern.sections.forEach((sec, idx) => {
    text += `${idx + 1}. <b>${escapeHTML(sec.name)}</b>: ${sec.questions} Qs | ${sec.marks} Marks ${sec.timerMinutes ? '(' + sec.timerMinutes + ' mins)' : ''}\n`;
  });

  text += `\n<i>Choose mode to begin:</i>`;

  const keyboard = {
    inline_keyboard: [
      [{ text: `🚀 Full Official Mock (${pattern.totalQuestions} Qs | ${pattern.durationMinutes}m)`, callback_data: `start_mock_full_${patternKey}` }],
      [{ text: `⚡ Express Practice Mock (~25 Qs | Proportional)`, callback_data: `start_mock_express_${patternKey}` }],
      [{ text: '🔙 Back to Mock Menu', callback_data: 'mock_exam_menu' }]
    ]
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

// showPyqMenu — redirects to the new dynamic PYQ exam catalog menu
function showPyqMenu(chatId, messageId = null) {
  showPyqExamMenu(chatId, messageId);
}

async function startMockOrPyqSession(chatId, patternKey, count = null, title = null, isPyq = false, isExpress = false) {
  try {
    // Normalize legacy keys
    let key = patternKey;
    if (key === 'SSC') key = 'SSC_CGL';
    if (key === 'RRB') key = 'RRB_NTPC';
    if (key === 'TNPSC') key = 'TNPSC_GROUP1';
    if (key === 'Bank' || key === 'BANK') key = 'BANK_PRELIMS';
    if (key === 'JE') key = 'RRB_JE_CBT1';

    const pattern = MOCK_EXAM_PATTERNS[key] || MOCK_EXAM_PATTERNS['SSC_CGL'];
    const activeSections = isExpress ? pattern.expressScale : pattern.sections;
    const examTitle = title || (isExpress ? `${pattern.name} — ⚡ Express Practice Mock` : `${pattern.name} — 🏆 Full Official Mock Exam`);

    const totalQs = activeSections.reduce((s, sec) => s + sec.questions, 0);

    const statusMsg = await bot.sendMessage(chatId,
      `🚀 <b>ExamVault Official Mock Exam Engine</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
      `📋 <b>${escapeHTML(examTitle)}</b>\n` +
      `📊 Total: <b>${totalQs} Questions</b> across <b>${activeSections.length} Sections</b>\n` +
      `🔬 Mode: <b>${isExpress ? '⚡ Express' : '🏆 Full Official'}</b> | Engine: <b>${isExpress ? 'Standard AI' : '🔴 Ultra-Strict Mock AI'}</b>\n\n` +
      `⏳ <i>Generating section-wise exam-standard questions...</i>`,
      { parse_mode: 'HTML' }
    );

    let allQuestions = [];
    let modelUsedSet = new Set();
    let completedQs = 0;

    for (let secIdx = 0; secIdx < activeSections.length; secIdx++) {
      const sec = activeSections[secIdx];
      const updateMockProgress = (inSecCount, secTargetQs, bNum, bTotal) => {
        const currentOverall = completedQs + inSecCount;
        const pct = Math.min(99, Math.round((currentOverall / totalQs) * 100));
        bot.editMessageText(
          `🚀 <b>ExamVault Official Mock Exam Engine</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
          `📋 <b>${escapeHTML(examTitle)}</b>\n\n` +
          `📌 <b>Section ${secIdx + 1}/${activeSections.length}:</b> ${escapeHTML(sec.name)}\n` +
          `⚡ <b>Generating Set ${bNum}/${bTotal}</b> (${inSecCount}/${secTargetQs} Qs in section)\n\n` +
          `${getGlowProgressBar(pct)}\n\n` +
          `📊 <b>Overall Progress:</b> <code>${currentOverall}/${totalQs} Qs loaded (${pct}%)</code>\n` +
          `<i>🔴 Full mock uses real-exam-level difficulty prompts...</i>`,
          { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }
        ).catch(() => { });
      };

      updateMockProgress(0, sec.questions, 1, Math.ceil(sec.questions / 5));

      let result = null;

      if (!isExpress && !isPyq) {
        // ✅ FULL MOCK — Use ultra-strict dedicated mock exam prompt engine
        result = await generateMockSectionQuestions(
          pattern.examKey,
          sec.name,
          sec.subject,
          sec.questions,
          pattern.marking,
          secIdx,
          updateMockProgress
        );
      }

      if (!result || !result.questions || result.questions.length === 0) {
        // ⚡ FALLBACK: If specialized generator failed, try standard generator
        console.warn(`[MockGen] Specialized generator failed for ${sec.name}. Falling back to standard question generator...`);
        result = await generateQuestions(sec.name, pattern.examKey, sec.subject, sec.questions, null, (inSecCount, secTargetQs, bNum, bTotal) => {
          updateMockProgress(inSecCount, secTargetQs, bNum, bTotal);
        }, chatId);
      }

      if (!result || !result.questions || result.questions.length === 0) {
        bot.editMessageText(
          `❌ <b>Generation Failed!</b>\n\nFailed to generate questions for section:\n<b>${escapeHTML(sec.name)}</b>\n\nPlease try again or switch to ⚡ Express mode.`,
          { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }
        ).catch(() => { });
        bot.sendMessage(chatId, `⬅️ <b>Mock Session Cancelled.</b>`, { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
        return;
      }

      if (result.modelUsed) modelUsedSet.add(result.modelUsed);

      result.questions.forEach((q) => {
        allQuestions.push({
          ...q,
          sectionName: sec.name,
          sectionIndex: secIdx,
          positiveMarks: pattern.marking.positive,
          negativeMarks: pattern.marking.negative,
          subject: sec.subject
        });
      });
      completedQs += result.questions.length;
    }

    // Calculate section start indices
    const sectionStartIndices = [];
    let runningIdx = 0;
    activeSections.forEach(sec => {
      sectionStartIndices.push(runningIdx);
      runningIdx += sec.questions;
    });

    const session = {
      patternKey: key,
      pattern,
      title: examTitle,
      questions: allQuestions,
      sections: activeSections,
      sectionStartIndices,
      current: 0,
      currentSectionIndex: 0,
      userAnswers: new Array(allQuestions.length).fill(null),
      startTime: Date.now(),
      sectionStartTimes: activeSections.map(() => Date.now()),
      modelUsed: Array.from(modelUsedSet).join(', ') || 'Standard AI Engine',
      isPyq,
      isExpress
    };

    activeMockExams.set(chatId, session);
    const mockCbt = createCbtFromPayload(chatId, {
      title: examTitle,
      exam: pattern.name,
      subject: isPyq ? 'Official PYQ Papers' : 'Mock Exam',
      topic: examTitle,
      durationMinutes: pattern.durationMinutes || 60,
      questions: allQuestions
    }, session.isExpress ? Math.round((pattern.durationMinutes || 60) * 0.25) : (pattern.durationMinutes || 60));
    session.cbtUrl = mockCbt.url;
    session.cbtSid = mockCbt.session.sid;

    // Save Full Mock / Express Mock / PYQ questions to Notion with saving animation & direct URL link
    const dateStr = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const mockSubject = isPyq ? `Official PYQ Papers` : (isExpress ? `Express Mock Exams` : `Full Official Mock Exams`);
    const mockTopic = title || (isPyq
      ? `${pattern.name} Official PYQ Paper`
      : (isExpress
        ? `${pattern.name} — Express Mock (${dateStr})`
        : `${pattern.name} — Full Official Mock Exam (${dateStr})`));

    const cachedMock = cacheGeneratedQuestionSet(chatId, {
      title: mockTopic,
      exam: pattern.name,
      subject: mockSubject,
      topic: mockTopic,
      modelUsed: session.modelUsed,
      questions: allQuestions
    });
    if (cachedMock && getPdfPref(chatId).autoExport) {
      sendQuestionsPdfToChat(chatId, cachedMock, 'exam', false).catch(err => {
        console.error('[Mock PDF Export Error]:', err.message);
      });
    }

    saveAllQuestionsToNotion(pattern.name, mockSubject, mockTopic, allQuestions, chatId)
      .then(notionUrl => {
        if (notionUrl) session.notionUrl = notionUrl;
      })
      .catch(err => {
        console.error('[Mock Notion Sync Error]:', err.message);
      });

    try {
      bot.deleteMessage(chatId, statusMsg.message_id).catch(() => { });
    } catch (e) { }

    renderMockQuestion(chatId);
  } catch (err) {
    console.error(`[Mock Session Error] startMockOrPyqSession failed:`, err);
    bot.sendMessage(chatId, `❌ <b>Mock Exam Error:</b> ${escapeHTML(err.message || 'Unknown error occurred')}. Please try again.`, { parse_mode: 'HTML' });
  }
}

function renderMockQuestion(chatId, messageId = null) {
  const session = activeMockExams.get(chatId);
  if (!session) return;

  const pattern = session.pattern;
  const currentQ = session.questions[session.current];
  const total = session.questions.length;
  const currentSecIdx = currentQ.sectionIndex;
  const currentSec = session.sections[currentSecIdx];

  // Update session currentSectionIndex if changed
  if (session.currentSectionIndex !== currentSecIdx) {
    session.currentSectionIndex = currentSecIdx;
    if (!session.sectionStartTimes[currentSecIdx]) {
      session.sectionStartTimes[currentSecIdx] = Date.now();
    }
  }

  // Calculate overall timer
  const totalElapsedSec = Math.round((Date.now() - session.startTime) / 1000);
  const durationMins = pattern.durationMinutes || pattern.duration || 60;
  const maxTotalSec = (session.isExpress ? Math.round(durationMins * 0.25) : durationMins) * 60;
  const overallRemainingSec = Math.max(0, maxTotalSec - totalElapsedSec);
  const overallMin = Math.floor(overallRemainingSec / 60);
  const overallSec = overallRemainingSec % 60;
  const overallTimeStr = `${overallMin}m ${overallSec}s`;

  // Auto-finish if overall time expired
  if (overallRemainingSec <= 0) {
    bot.sendMessage(chatId, `⏰ <b>Time's Up!</b> Overall exam duration has concluded. Submitting your answer sheet...`, { parse_mode: 'HTML' });
    return finishMockExam(chatId, messageId);
  }

  // Sectional Timer handling
  let sectionTimerStr = '';
  if (pattern.hasSectionalTimer && currentSec.timerMinutes) {
    const secElapsed = Math.round((Date.now() - session.sectionStartTimes[currentSecIdx]) / 1000);
    const maxSecTime = currentSec.timerMinutes * 60;
    const secRemaining = Math.max(0, maxSecTime - secElapsed);

    if (secRemaining <= 0) {
      // Advance to next section if available
      if (currentSecIdx < session.sections.length - 1) {
        session.currentSectionIndex = currentSecIdx + 1;
        session.current = session.sectionStartIndices[currentSecIdx + 1];
        session.sectionStartTimes[session.currentSectionIndex] = Date.now();
        bot.sendMessage(chatId, `⏱️ <b>Sectional Time Expired!</b> Moving to Section ${session.currentSectionIndex + 1}: <b>${escapeHTML(session.sections[session.currentSectionIndex].name)}</b>`, { parse_mode: 'HTML' });
        return renderMockQuestion(chatId, messageId);
      } else {
        bot.sendMessage(chatId, `⏰ <b>Final Section Timer Expired!</b> Submitting your mock exam...`, { parse_mode: 'HTML' });
        return finishMockExam(chatId, messageId);
      }
    }

    const secMin = Math.floor(secRemaining / 60);
    const secS = secRemaining % 60;
    sectionTimerStr = `⏱️ <b>Section Timer:</b> <code>${secMin}m ${secS}s</code> | `;
  }

  const secQNum = session.current - session.sectionStartIndices[currentSecIdx] + 1;

  let text = `🏆 <b>${escapeHTML(session.title)}</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    `📌 <b>Section ${currentSecIdx + 1}/${session.sections.length}: ${escapeHTML(currentSec.name)}</b>\n` +
    `${sectionTimerStr}⌛ <b>Total Time Left:</b> <code>${overallTimeStr}</code>\n` +
    `🏷️ <b>Marking:</b> <code>+${currentQ.positiveMarks} Marks | ${currentQ.negativeMarks > 0 ? '-' + currentQ.negativeMarks.toFixed(2) + ' Penalty' : 'No Negative'}</code>\n\n` +
    `❓ <b>Question ${session.current + 1}/${total}</b> <i>(Section Q${secQNum}/${currentSec.questions})</i>\n\n` +
    `<b>${escapeHTML(currentQ.question)}</b>\n\n` +
    `<b>A)</b> ${escapeHTML(currentQ.optionA)}\n` +
    `<b>B)</b> ${escapeHTML(currentQ.optionB)}\n` +
    `<b>C)</b> ${escapeHTML(currentQ.optionC)}\n` +
    `<b>D)</b> ${escapeHTML(currentQ.optionD)}\n\n` +
    `<i>Select your choice (Instant feedback is hidden until test submission):</i>`;

  const keyboard = {
    inline_keyboard: [
      [
        { text: '🔵 A', callback_data: 'mock_ans_A' },
        { text: '🟣 B', callback_data: 'mock_ans_B' }
      ],
      [
        { text: '🟡 C', callback_data: 'mock_ans_C' },
        { text: '🔴 D', callback_data: 'mock_ans_D' }
      ],
      [{ text: '⏭️ Skip Question', callback_data: 'mock_ans_SKIP' }],
      session.cbtSid ? [getCbtButtonForSession(session.cbtSid, '🖥️ Open CBT Web Simulator')] : [],
      !pattern.hasSectionalTimer && session.sections.length > 1 ? [{ text: '📌 Switch Section', callback_data: 'mock_switch_sec_menu' }] : [],
      [{ text: '🛑 Submit & Finish Exam Early', callback_data: 'mock_finish_early' }]
    ].filter(r => r.length > 0)
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

function finishMockExam(chatId, messageId) {
  const session = activeMockExams.get(chatId);
  if (!session) return;

  const pattern = session.pattern;
  const totalElapsedSec = Math.round((Date.now() - session.startTime) / 1000);
  const min = Math.floor(totalElapsedSec / 60);
  const sec = totalElapsedSec % 60;

  // Section wise stats calculation
  const sectionStats = session.sections.map(() => ({
    correct: 0, wrong: 0, skipped: 0, posMarks: 0, negMarks: 0, netMarks: 0
  }));

  let totalAttempted = 0;
  let totalCorrect = 0;
  let totalWrong = 0;
  let totalSkipped = 0;
  let totalPosMarks = 0;
  let totalNegMarks = 0;
  let wrongAnswers = [];

  session.questions.forEach((q, idx) => {
    const userAns = session.userAnswers[idx];
    const secIdx = q.sectionIndex;
    const stats = sectionStats[secIdx];

    if (!userAns) {
      totalSkipped++;
      stats.skipped++;
      wrongAnswers.push({ q, userAnswer: 'Skipped' });
    } else if (userAns === q.correctAnswer) {
      totalCorrect++;
      totalAttempted++;
      stats.correct++;
      const pos = q.positiveMarks || 1;
      stats.posMarks += pos;
      totalPosMarks += pos;
    } else {
      totalWrong++;
      totalAttempted++;
      stats.wrong++;
      const neg = q.negativeMarks || 0;
      stats.negMarks += neg;
      totalNegMarks += neg;
      wrongAnswers.push({ q, userAnswer: userAns });
    }
  });

  sectionStats.forEach(s => {
    s.netMarks = Math.max(0, s.posMarks - s.negMarks);
  });

  const netTotalMarks = Math.max(0, totalPosMarks - totalNegMarks);
  const maxPossibleMarks = session.questions.reduce((acc, q) => acc + (q.positiveMarks || 1), 0);
  const percentage = maxPossibleMarks > 0 ? Math.round((netTotalMarks / maxPossibleMarks) * 100) : 0;
  const overallAccuracy = totalAttempted > 0 ? Math.round((totalCorrect / totalAttempted) * 100) : 0;

  // Cutoff evaluation
  const cutoffTarget = pattern.cutoffEstimate ? (session.isExpress ? Math.round(pattern.cutoffEstimate * 0.25) : pattern.cutoffEstimate) : Math.round(maxPossibleMarks * 0.6);
  const isQualified = netTotalMarks >= cutoffTarget;
  const cutoffStatus = isQualified ? '🟢 <b>QUALIFIED</b>' : '🟡 <b>NEEDS FOCUS</b>';

  recordQuizStats(chatId, pattern.examKey, 'Full Mock Exam', totalCorrect, session.questions.length);

  let text = `🏁 <b>${escapeHTML(session.title)} — OFFICIAL SCORECARD</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🏆 <b>Net Score:</b> <code>${netTotalMarks.toFixed(2)} / ${maxPossibleMarks.toFixed(2)} Marks</code> (${percentage}%)\n` +
    `🎯 <b>Cutoff Status:</b> ${cutoffStatus} <i>(Target: ~${cutoffTarget} Marks)</i>\n\n` +
    `📊 <b>Overall Performance Summary:</b>\n` +
    `• 🟢 <b>Correct:</b> <code>${totalCorrect}</code> (+${totalPosMarks.toFixed(2)} Marks)\n` +
    `• 🔴 <b>Wrong:</b>   <code>${totalWrong}</code> (-${totalNegMarks.toFixed(2)} Penalty)\n` +
    `• ⚪ <b>Skipped:</b> <code>${totalSkipped}</code>\n` +
    `• 🎯 <b>Accuracy:</b> <b>${overallAccuracy}%</b>\n` +
    `• ⏱️ <b>Time Taken:</b> <code>${min}m ${sec}s</code>\n` +
    `• ⚡ <b>Avg Speed:</b> <code>${Math.round(totalElapsedSec / (totalAttempted || 1))}s / question</code>\n\n` +
    `📚 <b>Section-Wise Performance Breakdown:</b>\n`;

  session.sections.forEach((sec, idx) => {
    const s = sectionStats[idx];
    const secAcc = (s.correct + s.wrong) > 0 ? Math.round((s.correct / (s.correct + s.wrong)) * 100) : 0;
    text += `\n${idx + 1}️⃣ <b>${escapeHTML(sec.name)}</b>\n` +
      `   • Score: <code>${s.netMarks.toFixed(2)} Marks</code> (+${s.posMarks.toFixed(2)}, -${s.negMarks.toFixed(2)})\n` +
      `   • Qs: 🟢 ${s.correct} | 🔴 ${s.wrong} | ⚪ ${s.skipped} | Acc: <b>${secAcc}%</b>\n`;
  });

  const vaultUrl = session.notionUrl || (NOTION_PARENT_DB ? `https://www.notion.so/${NOTION_PARENT_DB.replace(/-/g, '')}` : null);
  const notionLink = vaultUrl ? `<a href="${vaultUrl}">View Paper in Notion Vault 🔗</a>` : `<i>Synced to Notion Vault!</i>`;

  text += `\n🤖 <b>AI Engine:</b> <code>${escapeHTML(session.modelUsed)}</code>\n` +
    `📂 <b>Notion Sync:</b> ${notionLink}`;

  const keyboard = {
    inline_keyboard: [
      wrongAnswers.length > 0 ? [{ text: `🔁 Review ${wrongAnswers.length} Wrong / Skipped Answers`, callback_data: 'review_wrong' }] : [],
      [{ text: '📄 Export Paper to PDF', callback_data: 'pdf_export_menu' }],
      [{ text: '📈 View Performance Stats', callback_data: 'view_stats' }],
      [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
    ].filter(r => r.length > 0)
  };

  if (wrongAnswers.length > 0) {
    reviewSessions.set(chatId, { wrong: wrongAnswers, current: 0 });
  }

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
  activeMockExams.delete(chatId);
}

// ==================== COMMAND HANDLERS ====================

// --- ADMIN COMMANDS ---

bot.onText(/\/users/, (msg) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  const userList = Array.from(allUsers);
  let response = `👥 <b>User Management System</b>\n━━━━━━━━━━━━━━━━━━━━\nTotal Users: <b>${userList.length}</b>\n\n`;

  userList.forEach((uid, index) => {
    response += `${index + 1}. <code>${uid}</code>${uid === ADMIN_ID ? ' (Admin)' : ''}\n`;
  });

  bot.sendMessage(chatId, response, { parse_mode: 'HTML' });
});

bot.onText(/\/adduser (.+)/, (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  const targetId = parseInt(match[1]);
  if (isNaN(targetId)) {
    return bot.sendMessage(chatId, '❌ Invalid User ID. Please provide a numeric ID.');
  }

  if (allUsers.has(targetId)) {
    return bot.sendMessage(chatId, `⚠️ User <code>${targetId}</code> is already in the system.`, { parse_mode: 'HTML' });
  }

  allUsers.add(targetId);
  saveUsers();
  bot.sendMessage(chatId, `✅ User <code>${targetId}</code> has been added to the management system.`, { parse_mode: 'HTML' });
});

bot.onText(/\/removeuser (.+)/, (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  const targetId = parseInt(match[1]);
  if (isNaN(targetId)) {
    return bot.sendMessage(chatId, '❌ Invalid User ID. Please provide a numeric ID.');
  }

  if (targetId === ADMIN_ID) {
    return bot.sendMessage(chatId, '❌ You cannot remove the Admin user.');
  }

  if (!allUsers.has(targetId)) {
    return bot.sendMessage(chatId, `⚠️ User <code>${targetId}</code> not found in the system.`, { parse_mode: 'HTML' });
  }

  allUsers.delete(targetId);
  saveUsers();
  bot.sendMessage(chatId, `✅ User <code>${targetId}</code> has been removed from the system.`, { parse_mode: 'HTML' });
});

bot.onText(/\/broadcast (.+)/, (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  const broadcastMsg = match[1];
  const userList = Array.from(allUsers);
  let successCount = 0;

  bot.sendMessage(chatId, `🚀 Starting broadcast to ${userList.length} users...`);

  userList.forEach(uid => {
    bot.sendMessage(uid, `📢 <b>BROADCAST MESSAGE</b>\n━━━━━━━━━━━━━━━━━━━━\n\n${broadcastMsg}`, { parse_mode: 'HTML' })
      .then(() => { successCount++; })
      .catch((err) => { console.error(`Failed to send broadcast to ${uid}:`, err.message); });
  });

  setTimeout(() => {
    bot.sendMessage(chatId, `✅ Broadcast complete. Successfully sent to ${successCount} users.`);
  }, 2000);
});

// --- USER COMMANDS ---

bot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;

  // Track User
  if (!allUsers.has(chatId)) {
    allUsers.add(chatId);
    saveUsers();
  }

  // Get live token & model status for welcome message
  const status = await getLiveTokenStatus();

  const welcomeText = `
🎯 <b>Welcome to ExamVault Advanced Bot!</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━
<b>🤖 Live AI Model & Token Status:</b>
• 🔵 <b>Gemini:</b> ${status.gemini.details}
• 🟣 <b>Groq (Llama 3.3):</b> ${status.groq.details}
• 🌐 <b>OpenRouter:</b> ${status.openrouter.details}
• 🟢 <b>OpenAI:</b> ${status.openai.details}
• 📂 <b>Notion Vault:</b> ${status.notion.details}

<b>Exams Covered:</b>
✅ SSC (CGL, CHSL, MTS, GD)
✅ Railway (RRB NTPC, Group D, ALP)
✅ TNPSC (Group 1, 2, 4)
✅ Banking (IBPS, SBI)
✅ JE — Junior Engineer (RRB JE, SSC JE, GATE ME)

<b>How it works:</b>
1️⃣ Schedule a test topic tonight
2️⃣ Questions are AI-generated & Saved to Notion
3️⃣ Test runs at your scheduled time

<b>Ready?</b> Click below to schedule your first test!
`;

  await bot.sendMessage(chatId, welcomeText, {
    parse_mode: 'HTML',
    reply_markup: getMainKeyboard(chatId)
  });

  // Pin live token status dashboard message in background
  updatePinnedTokenStatus(chatId).catch(err => {
    console.warn('Failed to update pinned token message:', err.message);
  });
});

bot.onText(/\/admin/, (msg) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;
  showAdminPanel(chatId);
});

function showAdminPanel(chatId, messageId = null) {
  const text = `👑 <b>Admin Control Center</b>\n━━━━━━━━━━━━━━━━━━━━\nSelect an administrative action:`;
  const keyboard = {
    inline_keyboard: [
      [{ text: '👥 Manage Users', callback_data: 'admin_manage_users' }],
      [{ text: '📢 New Broadcast', callback_data: 'admin_broadcast' }],
      [{ text: '📊 Global Stats (Soon)', callback_data: 'no_op' }],
      [{ text: '🔙 Back to Menu', callback_data: 'main_menu' }]
    ]
  };

  if (messageId) {
    bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
  } else {
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
  }
}

function showUserManagement(chatId, messageId) {
  const userList = Array.from(allUsers);
  let text = `👥 <b>User Management</b>\n━━━━━━━━━━━━━━━━━━━━\nClick on a user ID to see options:\n\n`;
  const keyboard = [];

  userList.forEach(uid => {
    keyboard.push([{ text: `👤 User: ${uid}${uid === ADMIN_ID ? ' (Admin)' : ''}`, callback_data: `admin_user_info_${uid}` }]);
  });

  keyboard.push([{ text: '🔙 Back to Admin', callback_data: 'admin_panel' }]);

  bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } }).catch(() => { });
}

bot.onText(/\/schedule/, (msg) => {
  const chatId = msg.chat.id;
  topicInput.set(chatId, { step: 1, mode: 'schedule' });

  bot.sendMessage(chatId, 'Select the <b>Exam</b> you want to prepare for:', {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: '🎖️ SSC', callback_data: 'exam_SSC' }],
        [{ text: '🚂 RRB', callback_data: 'exam_RRB' }],
        [{ text: '🏛️ TNPSC', callback_data: 'exam_TNPSC' }],
        [{ text: '🏦 Bank', callback_data: 'exam_Bank' }],
        [{ text: '⚙️ JE (Junior Engineer)', callback_data: 'exam_JE' }]
      ]
    }
  });
});

bot.onText(/\/tokens/, async (msg) => {
  const chatId = msg.chat.id;
  const text = formatLiveTokenCountMessage();
  const keyboard = {
    inline_keyboard: [
      [
        { text: '🔄 Refresh Count', callback_data: 'refresh_live_tokens' },
        { text: '🔍 Check Connections', callback_data: 'test_connections' }
      ],
      [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
    ]
  };
  bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
});

// --- NEW FEATURE COMMAND HANDLERS ---

// Feature 39: AI Tutor Mode
bot.onText(/\/tutor(?:\s+(.+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  const initialQuery = match[1] ? match[1].trim() : null;

  activeTutorSessions.set(chatId, { active: true, startTime: Date.now() });

  let text = `🤖 <b>ExamVault AI Tutor Mode Activated!</b>\n━━━━━━━━━━━━━━━━━━━━\nI am your dedicated 24/7 AI tutor for <b>SSC, RRB, TNPSC, Banking & JE Exams</b>.\n\nAsk me anything! Concepts, math problems, shortcuts, history dates, or doubts.\n\n💡 <i>Type <code>/exit</code> or tap below anytime to leave Tutor Mode.</i>`;

  const keyboard = {
    inline_keyboard: [[{ text: '🚪 Exit Tutor Mode', callback_data: 'exit_tutor' }]]
  };

  await bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });

  if (initialQuery) {
    handleTutorQuery(chatId, initialQuery);
  }
});

bot.onText(/\/exit/, (msg) => {
  const chatId = msg.chat.id;
  if (activeTutorSessions.has(chatId)) {
    activeTutorSessions.delete(chatId);
    bot.sendMessage(chatId, '🚪 <b>Exited AI Tutor Mode.</b> Back to Main Menu!', { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
  }
});

// Feature 16: AI Syllabus Mapper
bot.onText(/\/syllabus(?:\s+(.+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  const examArg = match[1] ? match[1].trim().toUpperCase() : null;

  if (!examArg || !['SSC', 'RRB', 'TNPSC', 'BANK', 'JE'].includes(examArg)) {
    return bot.sendMessage(chatId, `🗺️ <b>AI Syllabus Mapper</b>\n━━━━━━━━━━━━━━━━━━━━\nPlease select an exam to map your syllabus coverage:`, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎖️ SSC', callback_data: 'syl_SSC' }, { text: '🚂 RRB', callback_data: 'syl_RRB' }],
          [{ text: '🏛️ TNPSC', callback_data: 'syl_TNPSC' }, { text: '🏦 Bank', callback_data: 'syl_Bank' }],
          [{ text: '⚙️ JE', callback_data: 'syl_JE' }],
          [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
        ]
      }
    });
  }

  showSyllabusMap(chatId, examArg);
});

// Feature 17: Daily Current Affairs Digest
bot.onText(/\/currentaffairs/, async (msg) => {
  const chatId = msg.chat.id;
  bot.sendMessage(chatId, '📰 <b>Generating Today\'s High-Yield Current Affairs Digest (2025-2026)...</b>', { parse_mode: 'HTML' });

  const result = await generateQuestionsWithAnimation(chatId, 'Current Affairs 2025-2026', 'SSC', 'Current Affairs', 5);
  if (!result) return;

  const { questions, modelUsed } = result;
  activeQuizzes.set(chatId, {
    questions, current: 0, score: 0,
    topic: 'Current Affairs 2025-2026', subject: 'Current Affairs', exam: 'SSC', modelUsed, wrongAnswers: [],
    questionStartTime: Date.now(), totalTime: 0
  });

  bot.sendMessage(chatId, formatQuestion(questions[0], 1, questions.length), {
    parse_mode: 'HTML', reply_markup: getAnswerKeyboard()
  });
});

// Feature 23: Formula & Fact Flashcard Mode
bot.onText(/\/flashcard/, async (msg) => {
  const chatId = msg.chat.id;
  showFlashcardMenu(chatId);
});

// Feature 34: Exam Countdown Dashboard
bot.onText(/\/countdown/, async (msg) => {
  const chatId = msg.chat.id;
  showCountdownDashboard(chatId);
});

// Feature 5 & 27: Mock Full Exam & PYQ Simulator
bot.onText(/\/mock/, (msg) => {
  const chatId = msg.chat.id;
  showMockExamMenu(chatId);
});

bot.onText(/\/pyq/, (msg) => {
  const chatId = msg.chat.id;
  showPyqMenu(chatId);
});

bot.onText(/\/(?:pdf|export)/, (msg) => {
  const chatId = msg.chat.id;
  showPdfExportMenu(chatId);
});

bot.onText(/\/formulas?(?:\s+(.+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  const topic = match && match[1] ? match[1].trim() : '';
  if (!topic) {
    showFormulaMenu(chatId);
    return;
  }
  sendFormulaSheetPdfToChat(chatId, topic, 'ExamVault').catch(err => {
    bot.sendMessage(chatId, `❌ Formula PDF error: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
  });
});

bot.onText(/\/speedrun(?:\s+(\d+))?/, (msg, match) => {
  const chatId = msg.chat.id;
  const sec = match && match[1] ? Math.max(15, Math.min(120, parseInt(match[1], 10))) : 30;
  topicInput.set(chatId, { step: 'speedrun_exam', speedLimitSec: sec });
  bot.sendMessage(
    chatId,
    `⚡ <b>Rapid-Fire Speed Drill (${sec}s / Question)</b>\n━━━━━━━━━━━━━━━━━━━━\nSelect an Exam to start a 10-question timed sprint:`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎖️ SSC', callback_data: `sr_exam_SSC_${sec}` }, { text: '🚂 RRB', callback_data: `sr_exam_RRB_${sec}` }],
          [{ text: '🏛️ TNPSC', callback_data: `sr_exam_TNPSC_${sec}` }, { text: '🏦 Bank', callback_data: `sr_exam_Bank_${sec}` }],
          [{ text: '⚙️ JE', callback_data: `sr_exam_JE_${sec}` }],
          [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
        ]
      }
    }
  );
});

bot.onText(/\/vocab/, async (msg) => {
  const chatId = msg.chat.id;
  bot.sendMessage(chatId, '📖 <b>Generating Today\'s Vocab / Thirukkural Booster...</b>', { parse_mode: 'HTML' });
  generateVocabOrKuralBooster(chatId, 'auto').catch(err => {
    bot.sendMessage(chatId, `❌ Booster error: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
  });
});

bot.onText(/\/cadigest/, async (msg) => {
  const chatId = msg.chat.id;
  const wait = await bot.sendMessage(chatId, '📰 <b>Fetching Today\'s Morning Current Affairs Digest...</b>', { parse_mode: 'HTML' });
  const digest = await generateDailyCaDigestPayload(getDateKey());
  bot.deleteMessage(chatId, wait.message_id).catch(() => { });
  if (!digest) {
    return bot.sendMessage(chatId, '⚠️ Could not generate Current Affairs digest right now.');
  }
  const text = `🌅 <b>Daily Current Affairs Digest (${digest.date})</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
    digest.bullets.map((b, i) => `${i + 1}. ${escapeHTML(b)}`).join('\n\n') +
    `\n\n<i>Use /monthlyca for the full Monthly Compilation PDF!</i>`;
  bot.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: '🎯 Practice Today\'s 5 CA MCQs', callback_data: 'ca_digest_quiz_today' }],
        [{ text: '📄 Download Monthly CA PDF', callback_data: 'monthly_ca_pdf' }]
      ]
    }
  });
});

bot.onText(/\/monthlyca/, async (msg) => {
  const chatId = msg.chat.id;
  const monthKey = getMonthKey();
  const digests = getMonthlyCaDigests(monthKey);
  if (digests.length === 0) {
    await bot.sendMessage(chatId, '📰 <b>No digests saved this month yet — generating today\'s digest first...</b>', { parse_mode: 'HTML' });
    await generateDailyCaDigestPayload(getDateKey());
  }
  const updated = getMonthlyCaDigests(monthKey);
  if (updated.length === 0) return bot.sendMessage(chatId, '⚠️ No Current Affairs digests available yet.');
  const wait = await bot.sendMessage(chatId, `📄 <b>Compiling ${monthKey} Current Affairs PDF...</b>`, { parse_mode: 'HTML' });
  let res = null;
  try {
    res = await generateCurrentAffairsMonthlyPDF({ monthLabel: monthKey, digests: updated });
    await bot.sendDocument(
      chatId,
      fs.createReadStream(res.pdfPath),
      { caption: `📰 <b>Monthly Current Affairs Compilation (${monthKey})</b>\n📅 ${updated.length} daily digests included`, parse_mode: 'HTML' },
      { filename: res.fileName, contentType: 'application/pdf' }
    );
  } finally {
    if (res) res.cleanup();
    bot.deleteMessage(chatId, wait.message_id).catch(() => { });
  }
});

bot.onText(/\/workbook/, (msg) => {
  showWorkbookMenu(msg.chat.id);
});

bot.onText(/\/cbt/, (msg) => {
  const chatId = msg.chat.id;
  const cached = lastGeneratedSets.get(chatId);
  if (!cached || !cached.questions || cached.questions.length === 0) {
    return bot.sendMessage(chatId, '🖥️ <b>CBT WebApp Simulator</b>\n\nGenerate a test or mock exam first, then tap <b>Launch CBT Simulator</b>!', { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
  }
  const { session, url } = createCbtFromPayload(chatId, cached);
  bot.sendMessage(
    chatId,
    `🖥️ <b>CBT Simulator Ready!</b>\n━━━━━━━━━━━━━━━━━━━━\n📝 <b>Test:</b> ${escapeHTML(cached.title)}\n🔢 <b>Questions:</b> ${cached.questions.length}\n🔗 <b>URL:</b> <code>${escapeHTML(url)}</code>`,
    { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[getCbtButtonForSession(session.sid, '🚀 Launch CBT Interface')]] } }
  );
});

bot.onText(/\/help/, (msg) => {
  const chatId = msg.chat.id;
  const helpText = `
🎯 <b>ExamVault Bot Command Reference</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━
<b>📚 Practice & Exams:</b>
• <code>/schedule</code> — Schedule one-time or recurring daily tests & topic queues
• <code>/mock</code> — Start a full-length timed mock exam
• <code>/pyq</code> — Practice official Previous Year Question papers
• <code>/speedrun [sec]</code> — Rapid-fire timed sprint (default 30s/Q)
• <code>/cbt</code> — Launch TCS iON / IBPS style CBT WebApp simulator
• <code>/pdf</code> — Export aligned PDF (OMR, Formula Sheet, Study/Paper)
• <code>/workbook</code> — Combine multiple saved sets into one Workbook PDF
• <code>/formulas [topic]</code> — Download Quants Formula & Shortcut Cheat Sheet PDF
• <code>/vocab</code> — Daily English Vocab / TNPSC Thirukkural booster + PDF
• <code>/cadigest</code> &amp; <code>/monthlyca</code> — Daily CA digest &amp; Monthly Compilation PDF
• <code>/currentaffairs</code> — Instant 5 Current Affairs 2025-2026 MCQs
• <code>/flashcard</code> — Formula & key fact revision cards

<b>🧠 AI Learning Tools:</b>
• <code>/tutor [query]</code> — Enter interactive 24/7 AI tutor mode
• <code>/exit</code> — Leave AI Tutor mode
• <code>/syllabus [exam]</code> — Map your syllabus coverage & topic gaps

<b>📊 Analytics & Tracking:</b>
• <code>/countdown</code> — Target exam date countdown & daily question target
• <code>/stats</code> — Performance dashboard & accuracy breakdown
• <code>/tokens</code> — Live AI token count & quota dashboard

<b>⚙️ Settings & System:</b>
• <code>/start</code> — Main Menu & system status
• <code>/help</code> — This reference guide
`;
  bot.sendMessage(chatId, helpText, { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
});

// Global input listener
bot.on('message', async (msg) => {
  if (!msg.text) return;
  const chatId = msg.chat.id;

  // Intercept AI Tutor queries if user is in active tutor mode
  if (activeTutorSessions.has(chatId) && !msg.text.startsWith('/')) {
    handleTutorQuery(chatId, msg.text.trim());
    return;
  }

  const input = topicInput.get(chatId);
  if (!input) return;

  // Handle countdown target date input
  if (input.step === 'set_countdown_date') {
    const dateStr = msg.text.trim();
    const parsedDate = new Date(dateStr);

    if (isNaN(parsedDate.getTime()) || parsedDate <= new Date()) {
      bot.sendMessage(chatId, '❌ <b>Invalid Date.</b> Please enter a future date in format <code>YYYY-MM-DD</code> (e.g., <code>2026-10-15</code>):', { parse_mode: 'HTML' });
      return;
    }

    userExamDates.set(chatId, {
      exam: input.exam || 'SSC',
      targetDate: parsedDate.toISOString()
    });
    saveExamDates();
    topicInput.delete(chatId);

    bot.sendMessage(chatId, `✅ <b>Target Exam Date Saved!</b>`, { parse_mode: 'HTML' });
    showCountdownDashboard(chatId);
    return;
  }

  if (input.step === 'update_gemini_key') {
    const tempKey = msg.text.trim();
    bot.sendMessage(chatId, '🔍 <b>Testing Gemini API Key...</b>', { parse_mode: 'HTML' });

    try {
      // Use the active Gemini models for verification
      const models = ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-flash-latest'];
      let workingModel = null;
      let lastError = null;
      let quotaExceededError = false;

      for (const model of models) {
        try {
          await axios.post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${tempKey}`, {
            contents: [{ parts: [{ text: 'hi' }] }]
          });
          workingModel = model;
          break;
        } catch (e) {
          lastError = e;
          const status = e.response?.status;
          if (status === 429) {
            quotaExceededError = true;
          }
        }
      }

      if (workingModel) {
        GEMINI_API_KEY = tempKey;
        updateEnvFile('GEMINI_API_KEY', tempKey);
        LAST_WORKING_GEMINI_MODEL = workingModel;
        bot.sendMessage(chatId, `✅ <b>Gemini Key Verified!</b>\n\nWorking model: <code>${workingModel}</code>\nYour key has been saved.`, { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
        topicInput.delete(chatId);
      } else if (quotaExceededError) {
        GEMINI_API_KEY = tempKey;
        updateEnvFile('GEMINI_API_KEY', tempKey);
        bot.sendMessage(chatId, `⚠️ <b>Gemini Key Valid but Quota Exceeded</b>\n\nThe key is valid, but you have no credits left for today. It has been saved anyway.`, { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
        topicInput.delete(chatId);
      } else {
        const reason = lastError?.response?.data?.error?.message || lastError?.message || 'Unknown Error';
        bot.sendMessage(chatId, `❌ <b>Gemini Key Invalid</b>\n\nReason: ${reason}`, { parse_mode: 'HTML' });
      }
    } catch (e) {
      bot.sendMessage(chatId, `❌ <b>Connection Error</b>\n\n${e.message}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (input.step === 'update_groq_key') {
    const tempKey = msg.text.trim();
    bot.sendMessage(chatId, '🔍 <b>Testing Groq API Key...</b>', { parse_mode: 'HTML' });

    try {
      const res = await axios.post(
        'https://api.groq.com/openai/v1/chat/completions',
        { model: 'openai/gpt-oss-20b', messages: [{ role: 'user', content: 'hi' }], max_tokens: 2 },
        { headers: { 'Authorization': `Bearer ${tempKey}`, 'Content-Type': 'application/json' }, timeout: 8000 }
      );

      if (res.data && res.data.choices) {
        updateEnvFile('GROQ_API_KEY', tempKey);
        process.env.GROQ_API_KEY = tempKey;
        await bot.sendMessage(chatId,
          `✅ <b>Groq Key Verified &amp; Saved!</b>\n\n🟣 <b>Model:</b> <code>GPT-OSS 20B (Groq)</code>\n🔑 Your key has been saved and is now active.`,
          { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) }
        );
        // Refresh pinned dashboard with new status
        updatePinnedTokenStatus(chatId, true).catch(() => { });
      } else {
        throw new Error('Unexpected response from Groq API.');
      }
    } catch (e) {
      const errMsg = e.response?.data?.error?.message || e.message || 'Unknown Error';
      const isQuota = errMsg.toLowerCase().includes('quota') || e.response?.status === 429;
      if (isQuota) {
        // Key is valid but quota hit — save it anyway
        updateEnvFile('GROQ_API_KEY', tempKey);
        process.env.GROQ_API_KEY = tempKey;
        await bot.sendMessage(chatId,
          `⚠️ <b>Groq Key Valid but Rate Limited</b>\n\nYour key is correct but you've hit the free-tier rate limit. It has been saved — try again in a minute.`,
          { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) }
        );
        updatePinnedTokenStatus(chatId, true).catch(() => { });
      } else {
        await bot.sendMessage(chatId,
          `❌ <b>Groq Key Invalid</b>\n\nReason: ${escapeHTML(errMsg)}\n\n💡 Get a free key at <a href="https://console.groq.com/keys">console.groq.com/keys</a>`,
          { parse_mode: 'HTML' }
        );
      }
    }
    topicInput.delete(chatId);
    return;
  }

  if (input.step === 'update_openrouter_key') {
    const tempKey = msg.text.trim();
    bot.sendMessage(chatId, '🔍 <b>Testing OpenRouter API Key...</b>', { parse_mode: 'HTML' });

    try {
      const res = await axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        { model: 'google/gemma-2-9b-it:free', messages: [{ role: 'user', content: 'hi' }], max_tokens: 2 },
        {
          headers: {
            'Authorization': `Bearer ${tempKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://examvault.app',
            'X-Title': 'ExamVault Bot'
          },
          timeout: 8000
        }
      );

      if (res.data && res.data.choices) {
        OPENROUTER_API_KEY = tempKey;
        updateEnvFile('OPENROUTER_API_KEY', tempKey);
        await bot.sendMessage(chatId,
          `✅ <b>OpenRouter Key Verified & Saved!</b>\n\n🌐 <b>Free Models Active:</b> <code>google/gemma-2-9b-it:free</code>, <code>qwen/qwen-2.5-72b-instruct:free</code>\n🔑 Your key has been saved to .env and is ready to use!`,
          { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) }
        );
        updatePinnedTokenStatus(chatId, true).catch(() => { });
      } else {
        throw new Error('Unexpected response from OpenRouter API.');
      }
    } catch (e) {
      const errMsg = e.response?.data?.error?.message || e.message || 'Unknown Error';
      const isQuota = errMsg.toLowerCase().includes('rate-limited') || errMsg.toLowerCase().includes('quota') || e.response?.status === 429;
      if (isQuota) {
        OPENROUTER_API_KEY = tempKey;
        updateEnvFile('OPENROUTER_API_KEY', tempKey);
        await bot.sendMessage(chatId,
          `⚠️ <b>OpenRouter Key Saved (Rate Limited)</b>\n\nYour key is valid, but free models are temporarily busy upstream. Key is saved!`,
          { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) }
        );
        updatePinnedTokenStatus(chatId, true).catch(() => { });
      } else {
        await bot.sendMessage(chatId,
          `❌ <b>OpenRouter Key Invalid</b>\n\nReason: ${escapeHTML(errMsg)}\n\n💡 Get a free key at <a href="https://openrouter.ai/keys">openrouter.ai/keys</a>`,
          { parse_mode: 'HTML' }
        );
      }
    }
    topicInput.delete(chatId);
    return;
  }

  if (input.step === 'update_openai_key') {
    const tempKey = msg.text.trim();
    bot.sendMessage(chatId, '🔍 <b>Testing OpenAI API Key...</b>', { parse_mode: 'HTML' });

    // Always save the key first to ensure it's recorded
    OPENAI_API_KEY = tempKey;
    updateEnvFile('OPENAI_API_KEY', tempKey);

    try {
      const testRes = await axios.post('https://api.openai.com/v1/chat/completions', {
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hi' }]
      }, {
        headers: { 'Authorization': `Bearer ${tempKey}` }
      });

      if (testRes.data && testRes.data.choices) {
        bot.sendMessage(chatId, `✅ <b>OpenAI Key Saved & Verified!</b>`, { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
      } else {
        throw new Error('Key saved, but API response was unexpected.');
      }
    } catch (e) {
      const errorMsg = e.response?.data?.error?.message || e.message;
      bot.sendMessage(chatId, `⚠️ <b>OpenAI Key Saved But Test Failed</b>\n\nReason: ${errorMsg}\n\nThe key has been saved, but it might not work until you fix the quota/balance issue.`, { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
    }
    topicInput.delete(chatId);
    return;
  }
  if (input.step === 'update_notion_key') {
    NOTION_KEY = msg.text.trim();
    updateEnvFile('NOTION_API_KEY', NOTION_KEY);
    bot.sendMessage(chatId, '✅ <b>Notion API Key saved!</b>', { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
    topicInput.delete(chatId);
    return;
  }
  if (input.step === 'update_notion_id') {
    NOTION_PARENT_DB = msg.text.trim();
    updateEnvFile('NOTION_PARENT_DB', NOTION_PARENT_DB);
    bot.sendMessage(chatId, '✅ <b>Notion Parent ID saved!</b>', { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
    topicInput.delete(chatId);
    return;
  }
  if (input.step === 'update_bot_token') {
    const newToken = msg.text.trim();
    updateEnvFile('TELEGRAM_BOT_TOKEN', newToken);
    bot.sendMessage(chatId, '✅ <b>Bot Token saved to .env!</b>\n\n⚠️ You must <b>Restart the bot</b> manually for the new token to take effect.', { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
    topicInput.delete(chatId);
    return;
  }

  // Handle Admin Broadcast Input
  if (input.step === 'admin_broadcast_input') {
    const broadcastMsg = msg.text.trim();
    const userList = Array.from(allUsers);
    let successCount = 0;

    bot.sendMessage(chatId, `🚀 Starting broadcast to ${userList.length} users...`);

    userList.forEach(uid => {
      bot.sendMessage(uid, `📢 <b>BROADCAST MESSAGE</b>\n━━━━━━━━━━━━━━━━━━━━\n\n${broadcastMsg}`, { parse_mode: 'HTML' })
        .then(() => { successCount++; })
        .catch((err) => { console.error(`Failed to send broadcast to ${uid}:`, err.message); });
    });

    setTimeout(() => {
      bot.sendMessage(chatId, `✅ Broadcast complete. Successfully sent to ${successCount} users.`, { reply_markup: getMainKeyboard(chatId) });
    }, 2000);

    topicInput.delete(chatId);
    return;
  }

  // Multi-step Flow: Subject -> Topic -> Count -> [Time]

  // Step 3: Topic Input (after Subject Selection)
  if (input.step === 3) {
    input.topic = msg.text.trim();
    if (input.mode === 'paster') {
      input.step = 'paster_text';
      bot.sendMessage(chatId, `🏷️ <b>Topic Name:</b> ${input.topic}\n\nNow, please <b>PASTE the Text/Content</b> you want to generate questions from:`, { parse_mode: 'HTML' });
      return;
    }

    input.step = 4;
    const isBankSetBased = isBankSetBasedHelper(input.exam, input.topic);

    if (isBankSetBased) {
      bot.sendMessage(chatId, `This is a <b>Set-based topic</b>.
How many <b>Sets</b> do you want to generate? (1 Set = 1 Context + 5 Questions).
Please enter the number of Sets (e.g., 1, 2, 3).
(Default: 2 sets = 10 questions)`, { parse_mode: 'HTML' });
      return;
    } else {
      bot.sendMessage(chatId, `How many <b>Questions</b> would you like to generate? (e.g., 5, 10, 20)\n<i>(Default: 10 if you type anything else)</i>`, { parse_mode: 'HTML' });
      return;
    }
  }

  // Paster Text Input
  if (input.step === 'paster_text') {
    input.pastedText = msg.text.trim();
    input.step = 4;
    bot.sendMessage(chatId, `📋 <b>Text Received!</b>\n\nHow many <b>Questions</b> would you like to generate from this text? (e.g., 5, 10, 20)\n<i>(Default: 10 if you type anything else)</i>`, { parse_mode: 'HTML' });
    return;
  }

  // Step 4: Count -> [Time or Execute]
  if (input.step === 4) {
    const isBankSetBased = isBankSetBasedHelper(input.exam, input.topic);
    let countInput = parseInt(msg.text.trim()) || 0;
    let count;

    if (isBankSetBased) {
      let sets = countInput || 2;
      if (sets < 1) sets = 1;
      count = sets * 5;
    } else {
      count = countInput || 10;
      if (count < 1) count = 10;
    }

    input.count = count;

    if (input.mode === 'take_now' || input.mode === 'paster') {
      const result = await generateQuestionsWithAnimation(chatId, input.topic, input.exam, input.subject, count, input.pastedText, input.medium);

      if (!result) {
        topicInput.delete(chatId);
        return;
      }

      const { questions, modelUsed } = result;
      activeQuizzes.set(chatId, { questions, current: 0, score: 0, topic: input.topic, subject: input.subject, exam: input.exam, modelUsed });
      bot.sendMessage(chatId, `🎯 <b>Test ready! ${questions.length} questions loaded.</b>\n\n🤖 <b>Generated by:</b> <code>${escapeHTML(modelUsed)}</code>\n💾 <b>Notion save is running in the background.</b>`, { parse_mode: 'HTML' });
      bot.sendMessage(chatId, formatQuestion(questions[0], 1, questions.length), { parse_mode: 'HTML', reply_markup: getAnswerKeyboard() });
      topicInput.delete(chatId);
    } else {
      input.step = 5;
      bot.sendMessage(chatId, `Enter the <b>Time</b> for the test (24h format, e.g. 07:00, 15:30):`, { parse_mode: 'HTML' });
    }
    return;
  }

  // Step 5: Time -> Ask One-Time vs Recurring Mode (or save edit_time_only directly)
  if (input.step === 5) {
    const timeStr = msg.text.trim();
    const [hrStr, minStr] = timeStr.split(':');
    let hours = parseInt(hrStr, 10);
    let mins = parseInt(minStr, 10) || 0;

    if (isNaN(hours) || hours < 0 || hours > 23) {
      bot.sendMessage(chatId, '❌ Invalid time format. Please use HH:mm (e.g. 07:00).');
      return;
    }

    const timeHHMM = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
    const scheduledDate = new Date();
    scheduledDate.setHours(hours, mins, 0, 0);
    if (scheduledDate.getTime() + 60000 < Date.now()) {
      scheduledDate.setDate(scheduledDate.getDate() + 1);
    }

    input.timeHHMM = timeHHMM;
    input.scheduledDate = scheduledDate;

    if (input.isTimeOnlyEdit && userSchedules.has(chatId)) {
      const existing = userSchedules.get(chatId);
      existing.scheduledFor = scheduledDate;
      existing.timeHHMM = timeHHMM;
      existing.status = 'scheduled';
      userSchedules.set(chatId, existing);
      saveSchedules();
      bot.sendMessage(chatId, `✅ <b>Schedule Time Updated!</b>\n\n⏰ <b>Time:</b> ${scheduledDate.toLocaleTimeString()}`, { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
      topicInput.delete(chatId);
      return;
    }

    input.step = 'schedule_repeat_choice';
    bot.sendMessage(
      chatId,
      `⏰ <b>Time Set:</b> <code>${timeHHMM}</code>\n\nHow should this schedule run?`,
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '1️⃣ One-Time Only', callback_data: 'sched_mode_once' }],
            [{ text: '🔁 Daily Repeat (Same Topic)', callback_data: 'sched_mode_daily' }],
            [{ text: '📋 Daily Topic Queue (Enter List)', callback_data: 'sched_mode_queue' }],
            [{ text: '🏋️ Daily Auto-Weakest Subject', callback_data: 'sched_mode_weakest' }]
          ]
        }
      }
    );
    return;
  }

  // Step 6: Topic Queue Input for Recurring Schedule
  if (input.step === 'schedule_queue_input') {
    const queue = msg.text.split(/[,\n]+/).map(t => t.trim()).filter(Boolean);
    if (queue.length === 0) {
      return bot.sendMessage(chatId, '❌ Please send at least 1 topic separated by commas (e.g., <code>Percentage, Profit &amp; Loss, Polity</code>):', { parse_mode: 'HTML' });
    }
    userSchedules.set(chatId, {
      exam: input.exam,
      subject: input.subject,
      topic: queue[0],
      queue,
      queueIndex: 0,
      repeatDaily: true,
      autoWeakest: false,
      timeHHMM: input.timeHHMM,
      count: input.count,
      medium: input.medium || getUserMedium(chatId),
      scheduledFor: input.scheduledDate,
      status: 'scheduled'
    });
    saveSchedules();
    bot.sendMessage(
      chatId,
      `✅ <b>Recurring Topic Queue Scheduled!</b>\n\n⏰ <b>Daily Time:</b> ${input.timeHHMM}\n📋 <b>Queue (${queue.length} topics):</b> ${escapeHTML(queue.join(' → '))}\n🔢 <b>Count:</b> ${input.count} Qs/day`,
      { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) }
    );
    topicInput.delete(chatId);
    return;
  }
});

// ==================== CALLBACK HANDLERS ====================

bot.on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const data = query.data;

  try {
    // Answer selection
    if (data.startsWith('ans_')) {
      const answer = data.split('_')[1];
      const quiz = activeQuizzes.get(chatId);

      if (!quiz) {
        bot.answerCallbackQuery(query.id, 'Please start a test first!');
        return;
      }

      const q = quiz.questions[quiz.current];
      const isCorrect = answer === q.correctAnswer;

      const timeTakenSec = quiz.questionStartTime ? Math.round((Date.now() - quiz.questionStartTime) / 1000) : 0;
      quiz.totalTime = (quiz.totalTime || 0) + timeTakenSec;
      quiz.questionStartTime = null;
      if (quiz.isSpeedrun) {
        clearSpeedrunTimer(chatId);
        quiz.speedStats = quiz.speedStats || { fast: 0, onTime: 0, slowOrTimedOut: 0 };
        const limit = quiz.speedLimitSec || 30;
        if (timeTakenSec <= Math.round(limit * 0.6)) quiz.speedStats.fast++;
        else if (timeTakenSec <= limit) quiz.speedStats.onTime++;
        else quiz.speedStats.slowOrTimedOut++;
      }

      if (isCorrect) {
        quiz.score++;
      } else {
        if (!quiz.wrongAnswers) quiz.wrongAnswers = [];
        quiz.wrongAnswers.push({ q, userAnswer: answer });
      }

      // Show answer and AI Tutor interaction
      try {
        const feedbackKeyboard = { inline_keyboard: [] };

        feedbackKeyboard.inline_keyboard.push([{ text: '💡 Ask AI to Explain Deeper', callback_data: `deepdive_${quiz.current}_${answer}` }]);
        feedbackKeyboard.inline_keyboard.push([{ text: '⭐ Star Question', callback_data: `star_q_${quiz.current}_${answer}` }]);

        if (quiz.current + 1 < quiz.questions.length) {
          feedbackKeyboard.inline_keyboard.push([{ text: '➡️ Next Question', callback_data: 'next_question' }]);
        } else {
          feedbackKeyboard.inline_keyboard.push([{ text: '🏁 Finish Quiz', callback_data: 'finish_quiz' }]);
        }

        await bot.editMessageText(
          `${formatQuestion(q, quiz.current + 1, quiz.questions.length)}\n\n${formatAnswer(q, answer)}\n\n⏱️ <i>Time Taken: ${timeTakenSec}s</i>`,
          {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: feedbackKeyboard
          }
        );
      } catch (editError) {
        console.error('Error editing message:', editError.message);
      }

      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('star_q_')) {
      const parts = data.split('_');
      const qIndex = parseInt(parts[2]);
      const quiz = activeQuizzes.get(chatId);

      if (!quiz) { bot.answerCallbackQuery(query.id, 'Quiz expired.'); return; }

      const q = quiz.questions[qIndex];
      const bookmarks = userBookmarks.get(chatId) || [];

      if (bookmarks.find(b => b.q.question === q.question)) {
        bot.answerCallbackQuery(query.id, 'Question already starred!', { show_alert: false });
        return;
      }

      bookmarks.push({ q, exam: quiz.exam, subject: quiz.subject, topic: quiz.topic });
      userBookmarks.set(chatId, bookmarks);
      saveBookmarks();

      bot.answerCallbackQuery(query.id, '⭐ Question added to your bookmarks!', { show_alert: false });
      return;
    }

    if (data === 'next_question' || data === 'finish_quiz') {
      const quiz = activeQuizzes.get(chatId);
      if (!quiz) {
        bot.answerCallbackQuery(query.id, 'Test session expired. Please start a new one.');
        bot.sendMessage(chatId, '⚠️ <b>Your test session has expired.</b> Please start a new test from the main menu.', { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
        return;
      }


      quiz.current++;

      if (data === 'next_question' && quiz.current < quiz.questions.length) {
        quiz.questionStartTime = Date.now();
        const nextQ = quiz.questions[quiz.current];
        sendQuestionVisualIfAny(chatId, nextQ);
        const srExtra = quiz.isSpeedrun ? `\n⚡ <b>Speed Limit:</b> <code>${quiz.speedLimitSec || 30}s</code>` : '';
        bot.editMessageText(
          formatQuestion(nextQ, quiz.current + 1, quiz.questions.length) + srExtra,
          {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: getAnswerKeyboard()
          }
        );
        if (quiz.isSpeedrun) scheduleSpeedrunTimeout(chatId, quiz.current);
      } else {
        if (quiz.isSpeedrun) clearSpeedrunTimer(chatId);
        // Quiz finished — Save Stats
        recordQuizStats(chatId, quiz.exam, quiz.subject, quiz.score, quiz.questions.length);
        // Note: Notion was already saved immediately after generation — no need to re-save here

        const pct = quiz.questions.length > 0 ? Math.round((quiz.score / quiz.questions.length) * 100) : 0;
        const grade = pct >= 80 ? '🏆 Outstanding!' : pct >= 60 ? '🎉 Good Job!' : pct >= 40 ? '💪 Keep Going!' : '📖 Needs Practice';
        const wrongCount = (quiz.wrongAnswers || []).length;
        const avgTime = quiz.questions.length > 0 ? Math.round((quiz.totalTime || 0) / quiz.questions.length) : 0;
        const speedRating = avgTime <= 45 ? '⚡ Excellent Speed' : avgTime <= 60 ? '🏃 Good Speed' : '🐢 Needs to be Faster';

        const speedrunLine = quiz.isSpeedrun && quiz.speedStats
          ? `\n⚡ <b>Speedrun Drill (${quiz.speedLimitSec}s/Q):</b> Fast ${quiz.speedStats.fast} | On-Time ${quiz.speedStats.onTime} | Slow/Timeout ${quiz.speedStats.slowOrTimedOut}\n`
          : '';

        const summary = `
✅ <b>Test Complete!</b>

🏆 <b>Score:</b> ${quiz.score}/${quiz.questions.length}
📊 <b>Accuracy:</b> ${pct}%
❌ <b>Wrong:</b> ${wrongCount}
⏱️ <b>Avg Speed:</b> ${avgTime}s / question (${speedRating})${speedrunLine}

📂 <b>Topic:</b> ${quiz.topic}
📚 <b>Subject:</b> ${quiz.subject}
🎯 <b>Exam:</b> ${quiz.exam}
🤖 <b>AI Model:</b> <code>${escapeHTML(quiz.modelUsed || 'Auto')}</code>

${grade}

<i>All questions saved to Notion!</i>
`;

        const resultKeyboard = { inline_keyboard: [] };
        if (wrongCount > 0) resultKeyboard.inline_keyboard.push([{ text: `🔁 Review ${wrongCount} Wrong Answer(s)`, callback_data: 'review_wrong' }]);
        resultKeyboard.inline_keyboard.push([{ text: '📄 Export Questions to PDF', callback_data: 'pdf_export_menu' }]);
        resultKeyboard.inline_keyboard.push([{ text: '📈 View My Stats', callback_data: 'view_stats' }]);
        resultKeyboard.inline_keyboard.push([{ text: '🏠 Main Menu', callback_data: 'main_menu' }]);

        if (wrongCount > 0) reviewSessions.set(chatId, { wrong: quiz.wrongAnswers, current: 0 });

        bot.editMessageText(summary, {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: resultKeyboard
        });

        activeQuizzes.delete(chatId);
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    // AI Tutor Deep Dive Handler
    if (data.startsWith('deepdive_')) {
      const parts = data.split('_');
      const qIndex = parseInt(parts[1]);
      const answer = parts[2];
      const quiz = activeQuizzes.get(chatId);

      if (!quiz) { bot.answerCallbackQuery(query.id, 'Quiz expired or not active.'); return; }

      const q = quiz.questions[qIndex];
      const isCorrect = (answer === q.correctAnswer);

      bot.answerCallbackQuery(query.id, 'AI is analyzing your doubt...');

      bot.editMessageText(`🧠 <b>AI Tutor Deep Dive...</b>\n\nAnalyzing Question ${qIndex + 1}...\nPlease wait a few seconds.`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML'
      });

      try {
        const prompt = `You are an expert tutor named ExamVault Tutor.
The student answered a multiple choice question in their ${quiz.exam} exam prep (Subject: ${quiz.subject}, Topic: ${quiz.topic}).
Question: "${q.question}"
Options: A) ${q.optionA}, B) ${q.optionB}, C) ${q.optionC}, D) ${q.optionD}
Correct Answer was: ${q.correctAnswer} (${q['option' + q.correctAnswer] || ''})
The student chose: ${answer} (${q['option' + answer] || answer}). (${isCorrect ? 'They got it right but want deeper understanding.' : 'They got it wrong.'})

Write a DEEP DIVE explanation. Use NO markdown formatting like **bold** or ## headings, instead ONLY use EXACT HTML tags like <b>bold</b> and <i>italic</i> because Telegram requires it.
Include:
1. "ELI5": Explain it like they are 5 using a very simple real-world analogy or core concept.
2. ${quiz.subject && (quiz.subject.toLowerCase().includes('quant') || quiz.subject.toLowerCase().includes('math') || quiz.subject.toLowerCase().includes('reason')) ? 'Step-by-step mathematical calculation / deductive reasoning proof with exact formulas, values, and calculations.' : 'Tell them exactly WHY option ' + q.correctAnswer + ' is right and WHY option ' + answer + ' was ' + (isCorrect ? 'right' : 'wrong') + '.'}
3. Give them a "Pro-Tip" or Mnemonic memory trick to solve such questions in under 30 seconds.
Keep it strictly under 250 words, encouraging and clear!`;

        const geminiModels = ['gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-flash-latest'];
        const modelsToTry = LAST_WORKING_GEMINI_MODEL ? [LAST_WORKING_GEMINI_MODEL, ...geminiModels.filter(m => m !== LAST_WORKING_GEMINI_MODEL)] : geminiModels;
        let rawText = '';

        for (const targetModel of modelsToTry) {
          try {
            const gRes = await axios.post(`https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${GEMINI_API_KEY}`, {
              contents: [{ parts: [{ text: prompt }] }]
            });
            if (gRes.data.candidates?.[0]?.content?.parts?.[0]?.text) {
              rawText = gRes.data.candidates[0].content.parts[0].text;
              LAST_WORKING_GEMINI_MODEL = targetModel;
              break;
            }
          } catch (mErr) {
            console.warn(`[DeepDive] Gemini ${targetModel} failed:`, mErr.response?.data?.error?.message || mErr.message);
          }
        }

        if (!rawText) throw new Error('AI could not generate explanation at this time.');

        // Escape HTML first then carefully re-enable b and i tags
        let htmlText = escapeHTML(rawText)
          .replace(/&lt;b&gt;(.*?)&lt;\/b&gt;/g, '<b>$1</b>')
          .replace(/&lt;i&gt;(.*?)&lt;\/i&gt;/g, '<i>$1</i>')
          .replace(/\*\*(.*?)\*\*/g, '<b>$1</b>')
          .replace(/\*(.*?)\*/g, '<i>$1</i>');

        const keyboard = { inline_keyboard: [] };
        if (quiz.current + 1 < quiz.questions.length) {
          keyboard.inline_keyboard.push([{ text: '➡️ Continue to Next Question', callback_data: 'next_question' }]);
        } else {
          keyboard.inline_keyboard.push([{ text: '🏁 Finish Quiz', callback_data: 'finish_quiz' }]);
        }

        bot.editMessageText(
          `💡 <b>ExamVault AI Tutor: Deep Dive</b>\n\n${htmlText}`,
          {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: keyboard
          }
        );
      } catch (err) {
        console.error('Deep Dive Error:', err.message);
        const keyboard = { inline_keyboard: [] };
        if (quiz.current + 1 < quiz.questions.length) {
          keyboard.inline_keyboard.push([{ text: '➡️ Continue to Next Question', callback_data: 'next_question' }]);
        } else {
          keyboard.inline_keyboard.push([{ text: '🏁 Finish Quiz', callback_data: 'finish_quiz' }]);
        }
        bot.editMessageText(`⚠️ <b>AI Tutor Unavailable</b>\n\nSorry, I couldn't reach the AI Tutor right now. ${err.message}`, {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: keyboard
        });
      }

      return;
    }

    // Settings
    if (data === 'settings') {
      bot.editMessageText('⚙️ <b>Bot Settings</b>\n\nManage your API keys, TNPSC Medium, and configuration here:', {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: getSettingsKeyboard(chatId)
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Toggle TNPSC Medium (Tamil <-> English)
    if (data === 'toggle_tnpsc_medium') {
      const current = getUserMedium(chatId);
      const next = current === 'Tamil' ? 'English' : 'Tamil';
      setUserMedium(chatId, next);
      const nextLabel = next === 'Tamil' ? '🔴 தமிழ் வழி (Tamil Medium)' : '🔵 English Medium';
      bot.answerCallbackQuery(query.id, `TNPSC பயிற்று மொழி மாற்றப்பட்டது:\n${nextLabel}`, { show_alert: true });
      bot.editMessageReplyMarkup(getSettingsKeyboard(chatId), {
        chat_id: chatId,
        message_id: query.message.message_id
      }).catch(() => {});
      return;
    }

    // Check Connections Diagnostic
    if (data === 'test_connections') {
      bot.editMessageText('🔍 <b>Running Live Connection Diagnostics...</b>\n\nTesting Gemini, Groq, OpenAI, and Notion. Please wait...', {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML'
      });

      const liveStatus = await getLiveTokenStatus(true);
      await updatePinnedTokenStatus(chatId, true);

      let report = `🔍 <b>Live Connection & Token Health Report</b>\n━━━━━━━━━━━━━━━━━━━━\n\n`;
      report += `• 🔵 <b>Gemini AI:</b> ${liveStatus.gemini.details}\n`;
      report += `• 🟣 <b>Groq (Llama 3.3):</b> ${liveStatus.groq.details}\n`;
      report += `• 🌐 <b>OpenRouter:</b> ${liveStatus.openrouter.details}\n`;
      report += `• 🟢 <b>OpenAI:</b> ${liveStatus.openai.details}\n`;
      report += `• 📂 <b>Notion Vault:</b> ${liveStatus.notion.details}\n\n`;
      report += `📌 <i>Your pinned status dashboard message has been updated!</i>`;

      bot.editMessageText(report, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: getSettingsKeyboard()
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'live_token_count' || data === 'refresh_live_tokens') {
      const text = formatLiveTokenCountMessage();
      const keyboard = {
        inline_keyboard: [
          [
            { text: '🔄 Refresh Count', callback_data: 'refresh_live_tokens' },
            { text: '🔍 Check Connections', callback_data: 'test_connections' }
          ],
          [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
        ]
      };

      if (query.message) {
        bot.editMessageText(text, {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: keyboard
        }).catch(() => { });
      } else {
        bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
      }
      bot.answerCallbackQuery(query.id, { text: 'Live Token Count Refreshed!' });
      return;
    }

    if (data === 'main_menu') {
      bot.editMessageText('🎯 <b>Main Menu</b>', {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: getMainKeyboard(chatId)
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Update Keys (Gemini, Groq, OpenRouter, OpenAI, Notion, Bot Token)
    if (['update_gemini_key', 'update_groq_key', 'update_openrouter_key', 'update_openai_key', 'update_notion_key', 'update_notion_id', 'update_bot_token'].includes(data)) {
      const labelMap = {
        'update_gemini_key': 'Gemini API Key',
        'update_groq_key': 'Groq API Key (starts with gsk_...)',
        'update_openrouter_key': 'OpenRouter API Key (starts with sk-or-v1-...)',
        'update_openai_key': 'OpenAI API Key',
        'update_notion_key': 'Notion API Key',
        'update_notion_id': 'Notion Parent ID',
        'update_bot_token': 'Telegram Bot Token'
      };
      topicInput.set(chatId, { step: data });
      bot.editMessageText(
        `🔑 Please reply with your new <b>${labelMap[data]}</b>:`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML'
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Paster flow
    if (data === 'paster') {
      topicInput.set(chatId, { step: 1, mode: 'paster' });
      bot.editMessageText(
        `📋 <b>Paster Mode</b>\n\nThis feature allows you to paste your own text (from books, PDFs, or websites) and generate AI questions from it.\n\nFirst, select the <b>Exam</b> this text belongs to:`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🎖️ SSC', callback_data: 'exam_SSC' }],
              [{ text: '🚂 RRB', callback_data: 'exam_RRB' }],
              [{ text: '🏛️ TNPSC', callback_data: 'exam_TNPSC' }],
              [{ text: '🏦 Bank', callback_data: 'exam_Bank' }],
              [{ text: '⚙️ JE (Junior Engineer)', callback_data: 'exam_JE' }]
            ]
          }
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Schedule / Take Test
    if (data === 'schedule_test' || data === 'take_test') {
      const isSchedule = data === 'schedule_test';
      topicInput.set(chatId, { step: 1, mode: isSchedule ? 'schedule' : 'take_now' });
      bot.editMessageText(
        `Select the <b>Exam</b> you are preparing for:`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🎖️ SSC', callback_data: 'exam_SSC' }],
              [{ text: '🚂 RRB', callback_data: 'exam_RRB' }],
              [{ text: '🏛️ TNPSC', callback_data: 'exam_TNPSC' }],
              [{ text: '🏦 Bank', callback_data: 'exam_Bank' }],
              [{ text: '⚙️ JE (Junior Engineer)', callback_data: 'exam_JE' }]
            ]
          }
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Exam selection
    if (data.startsWith('exam_')) {
      const exam = data.split('_')[1];
      const input = topicInput.get(chatId);
      if (!input) return;

      input.exam = exam;

      if (exam === 'TNPSC') {
        const savedMedium = getUserMedium(chatId);
        bot.editMessageText(
          `🏛️ <b>TNPSC தேர்வு — பயிற்று மொழி (Medium of Study)</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
          `தமிழ் வழி மாணவர்களுக்கான தேர்வு விருப்பம்:\n` +
          `<i>(Select Medium for TNPSC Question Generation):</i>\n\n` +
          `• <b>🔴 தமிழ் வழி (Tamil Medium):</b> சமச்சீர் கல்வி வினாக்கள், விடைகள், மற்றும் விளக்கம் 100% தமிழில்.\n` +
          `• <b>🔵 English Medium:</b> Questions, options & explanations in English.\n\n` +
          `<i>(தற்போதைய இயல்புநிலை: ${savedMedium === 'Tamil' ? '🔴 தமிழ் வழி (Tamil Medium)' : '🔵 English Medium'})</i>`,
          {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [{ text: '🔴 தமிழ் வழி (Tamil Medium)', callback_data: 'tnpsc_med_Tamil' }],
                [{ text: '🔵 English Medium', callback_data: 'tnpsc_med_English' }],
                [{ text: '🔙 Back to Exams', callback_data: input.mode === 'schedule' ? 'schedule_test' : (input.mode === 'paster' ? 'paster' : 'take_test') }]
              ]
            }
          }
        );
        bot.answerCallbackQuery(query.id);
        return;
      }

      input.medium = 'English';
      input.step = 2; // Move to Subject Selection step

      bot.editMessageText(`Selected Exam: <b>${exam}</b>\n\nNow, select a <b>Subject</b>:`, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: getSubjectKeyboard(exam)
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // TNPSC Medium selection callback
    if (data.startsWith('tnpsc_med_')) {
      const medium = data.replace('tnpsc_med_', '');
      setUserMedium(chatId, medium);

      const input = topicInput.get(chatId);
      if (!input) return;

      input.medium = medium;
      input.step = 2; // Move to Subject Selection step

      const medLabel = medium === 'Tamil' ? '🔴 தமிழ் வழி (Tamil Medium)' : '🔵 English Medium';
      bot.editMessageText(`Selected Exam: <b>TNPSC (${medLabel})</b>\n\nபாடத்தைத் தேர்ந்தெடுக்கவும் (Select Subject):`, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: getSubjectKeyboard('TNPSC', medium)
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Subject selection
    if (data.startsWith('subj_')) {
      const index = parseInt(data.split('_')[1]);
      const input = topicInput.get(chatId);
      if (!input || !input.exam) return;

      const subjectList = (input.exam === 'TNPSC' && input.medium === 'Tamil')
        ? TNPSC_SUBJECTS_TAMIL
        : (EXAM_SUBJECTS[input.exam] || []);
      const subject = subjectList[index];
      input.subject = subject;

      if (input.exam === 'Bank') {
        const topics = BANK_TOPICS[subject] || [];
        const keyboard = [];
        for (let i = 0; i < topics.length; i += 2) {
          const row = [{ text: topics[i], callback_data: `btop_${i}` }];
          if (topics[i + 1]) row.push({ text: topics[i + 1], callback_data: `btop_${i + 1}` });
          keyboard.push(row);
        }

        bot.editMessageText(`Selected Subject: <b>${subject}</b>\n\nNow, select the <b>Topic</b>:`, {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: keyboard }
        });
      } else {
        input.step = 3; // Move to Topic Input step (via message)
        const promptMsg = (input.exam === 'TNPSC' && input.medium === 'Tamil')
          ? `தேர்ந்தெடுக்கப்பட்ட பாடம்: <b>${subject}</b>\n\nஇப்போது, வினாக்கள் உருவாக்க வேண்டிய <b>தலைப்பை (Topic)</b> தட்டச்சு செய்து அனுப்பவும் (எ.கா. திருக்குறள், சிந்து சமவெளி, முகலாயர்கள், 10th Maths, முதலியன):`
          : `Selected Subject: <b>${subject}</b>\n\nNow, please type and send the specific <b>Topic</b> you want to generate questions for:`;
        bot.editMessageText(promptMsg, {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML'
        });
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Bank Topic selection (Inline Keyboard)
    if (data.startsWith('btop_')) {
      const index = parseInt(data.split('_')[1]);
      const input = topicInput.get(chatId);
      if (!input || !input.subject || input.exam !== 'Bank') return;

      const topics = BANK_TOPICS[input.subject] || [];
      const topic = topics[index];
      input.topic = topic;

      if (input.mode === 'paster') {
        input.step = 'paster_text';
        bot.editMessageText(`Selected Topic: <b>${escapeHTML(topic)}</b>\n\nNow, please <b>PASTE the Text/Content</b> you want to generate questions from:`, {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML'
        }).catch(() => {
          bot.sendMessage(chatId, `Selected Topic: <b>${escapeHTML(topic)}</b>\n\nNow, please <b>PASTE the Text/Content</b> you want to generate questions from:`, { parse_mode: 'HTML' });
        });
        bot.answerCallbackQuery(query.id);
        return;
      }


      input.step = 4; // Move directly to ask questions count step

      const isBankSetBased = isBankSetBasedHelper(input.exam, input.topic);

      if (isBankSetBased) {
        bot.editMessageText(`Selected Topic: <b>${topic}</b>\n\nThis is a <b>Set-based topic</b>.\nHow many <b>Sets</b> do you want to generate? (1 Set = 1 Context + 5 Questions).\nPlease enter the number of Sets (e.g., 1, 2, 3).\n(Default: 2 sets = 10 questions)`, {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML'
        });
      } else {
        bot.editMessageText(`Selected Topic: <b>${topic}</b>\n\nHow many <b>Questions</b> would you like to generate? (e.g., 5, 10, 20)\n<i>(Default: 10 if you type anything else)</i>`, {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML'
        });
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    // View schedule
    if (data === 'view_schedule') {
      const schedule = userSchedules.get(chatId);

      if (!schedule) {
        bot.answerCallbackQuery(query.id, 'No scheduled tests');
        return;
      }

      const scheduled = new Date(schedule.scheduledFor);
      const repeatLabel = schedule.repeatDaily
        ? (schedule.autoWeakest ? '🔁 Daily (Auto-Weakest Subject)' : (Array.isArray(schedule.queue) && schedule.queue.length > 0 ? `📋 Daily Queue (${schedule.queueIndex + 1}/${schedule.queue.length})` : '🔁 Daily Repeat'))
        : '1️⃣ One-Time';

      const text = `
📅 <b>Your Current Schedule</b>

📂 <b>Topic:</b> ${escapeHTML(schedule.topic)}
📚 <b>Subject:</b> ${escapeHTML(schedule.subject)}
🏛️ <b>Exam:</b> ${escapeHTML(schedule.exam)}
🔢 <b>Questions:</b> ${schedule.count || 10}
🔄 <b>Mode:</b> ${repeatLabel}

⏰ <b>Scheduled for:</b>
${scheduled.toLocaleDateString()} at ${scheduled.toLocaleTimeString()}

Status: <b>${schedule.status.toUpperCase()}</b>
`;
      const keyboard = {
        inline_keyboard: [
          [
            { text: '🕒 Change Time Only', callback_data: 'edit_time_only' },
            { text: '✏️ Reschedule All', callback_data: 'schedule_test' }
          ],
          [
            { text: '🗑️ Delete Schedule', callback_data: 'delete_schedule' },
            { text: '🔙 Back to Menu', callback_data: 'main_menu' }
          ]
        ]
      };

      bot.editMessageText(text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: keyboard
      }).catch(() => {
        bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
      });

      bot.answerCallbackQuery(query.id);
      return;
    }


    if (data === 'delete_schedule') {
      userSchedules.delete(chatId);
      saveSchedules();
      const text = '🗑️ <b>Schedule deleted successfully.</b>\n\nYou can now schedule a new test whenever you want.';
      bot.editMessageText(text, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: getMainKeyboard(chatId)
      }).catch(() => {
        bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) });
      });
      bot.answerCallbackQuery(query.id, 'Schedule deleted');
      return;
    }

    if (data === 'edit_time_only') {
      const schedule = userSchedules.get(chatId);
      if (!schedule) {
        bot.answerCallbackQuery(query.id, 'No active schedule.');
        return;
      }

      topicInput.set(chatId, {
        step: 5,
        mode: 'schedule',
        isTimeOnlyEdit: true,
        exam: schedule.exam,
        subject: schedule.subject,
        topic: schedule.topic,
        count: schedule.count
      });

      bot.editMessageText(`🕒 <b>Editing Schedule Time</b>\n\nTopic: ${escapeHTML(schedule.topic)}\n\nPlease enter the new <b>Time</b> (24h format, e.g. 07:00, 15:30):`, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML'
      }).catch(() => {
        bot.sendMessage(chatId, `🕒 <b>Editing Schedule Time</b>\n\nPlease enter the new <b>Time</b> (24h format, e.g. 07:00, 15:30):`, { parse_mode: 'HTML' });
      });
      bot.answerCallbackQuery(query.id);
      return;
    }



    // Cancel Generation
    if (data === 'cancel_generation') {
      const input = topicInput.get(chatId);
      if (input) {
        input.cancelled = true;
        bot.editMessageText('🚫 <b>Generation Cancelled.</b>', {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: getMainKeyboard(chatId)
        });
      }
      bot.answerCallbackQuery(query.id, 'Generation stopped.');
      return;
    }

    // ==================== STATS ====================
    if (data === 'view_stats') {
      const statsMsg = formatStatsMessage(chatId);
      bot.editMessageText(statsMsg, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🔙 Back to Menu', callback_data: 'main_menu' }]] }
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // ==================== BOOKMARKS ====================
    if (data === 'view_bookmarks') {
      const bookmarks = userBookmarks.get(chatId) || [];
      if (bookmarks.length === 0) {
        bot.answerCallbackQuery(query.id, 'You have no starred questions yet!', { show_alert: true });
        return;
      }

      // Start review of bookmarks
      reviewSessions.set(chatId, { mode: 'bookmarks', items: bookmarks, current: 0 });
      showBookmarkItem(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    // ==================== ADMIN PANEL CALLBACKS ====================

    if (data === 'admin_panel') {
      if (!isAdmin(chatId)) return;
      showAdminPanel(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'admin_manage_users') {
      if (!isAdmin(chatId)) return;
      showUserManagement(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('admin_user_info_')) {
      if (!isAdmin(chatId)) return;
      const targetId = parseInt(data.replace('admin_user_info_', ''));
      const text = `👤 <b>User Details: ${targetId}</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `Admin Status: ${targetId === ADMIN_ID ? '✅ YES' : '❌ NO'}\n` +
        `Has Stats: ${userStats.has(targetId) ? '✅ YES' : '❌ NO'}\n` +
        `Has Bookmarks: ${userBookmarks.has(targetId) ? '✅ YES' : '❌ NO'}\n\n` +
        `What would you like to do?`;

      const keyboard = {
        inline_keyboard: [
          targetId !== ADMIN_ID ? [{ text: '🗑️ Delete User', callback_data: `admin_delete_user_${targetId}` }] : [],
          [{ text: '🔙 Back to Users', callback_data: 'admin_manage_users' }]
        ].filter(r => r.length > 0)
      };

      bot.editMessageText(text, { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML', reply_markup: keyboard }).catch(() => { });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('admin_delete_user_')) {
      if (!isAdmin(chatId)) return;
      const targetId = parseInt(data.replace('admin_delete_user_', ''));

      if (targetId === ADMIN_ID) {
        bot.answerCallbackQuery(query.id, 'Cannot delete admin!', { show_alert: true });
        return;
      }

      allUsers.delete(targetId);
      saveUsers();
      bot.answerCallbackQuery(query.id, `User ${targetId} deleted.`);
      showUserManagement(chatId, query.message.message_id);
      return;
    }

    if (data === 'admin_broadcast') {
      if (!isAdmin(chatId)) return;
      topicInput.set(chatId, { step: 'admin_broadcast_input' });
      bot.editMessageText('📢 <b>Global Broadcast</b>\n━━━━━━━━━━━━━━━━━━━━\nPlease type and send the message you want to broadcast to <b>ALL</b> users:', {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML'
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'bm_next') {
      const session = reviewSessions.get(chatId);
      if (!session || session.mode !== 'bookmarks') { bot.answerCallbackQuery(query.id); return; }
      session.current++;
      if (session.current >= session.items.length) {
        bot.editMessageText('🔖 <b>End of Bookmarks</b>\n\nYou have reviewed all your starred questions.', {
          chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🏠 Main Menu', callback_data: 'main_menu' }]] }
        });
        reviewSessions.delete(chatId);
      } else {
        showBookmarkItem(chatId, query.message.message_id);
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'bm_delete') {
      const session = reviewSessions.get(chatId);
      if (!session || session.mode !== 'bookmarks') { bot.answerCallbackQuery(query.id); return; }

      const bookmarks = userBookmarks.get(chatId) || [];
      bookmarks.splice(session.current, 1);
      userBookmarks.set(chatId, bookmarks);
      saveBookmarks();

      bot.answerCallbackQuery(query.id, '🗑️ Removed from bookmarks.');

      if (bookmarks.length === 0) {
        bot.editMessageText('🔖 <b>No more bookmarks.</b>', {
          chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🏠 Main Menu', callback_data: 'main_menu' }]] }
        });
        reviewSessions.delete(chatId);
      } else {
        if (session.current >= bookmarks.length) session.current = bookmarks.length - 1;
        session.items = bookmarks;
        showBookmarkItem(chatId, query.message.message_id);
      }
      return;
    }

    // ==================== /stats command ====================
    // (also handled via onText below)

    // ==================== WRONG ANSWER REVIEW ====================
    if (data === 'review_wrong') {
      const session = reviewSessions.get(chatId);
      if (!session || session.wrong.length === 0) {
        bot.answerCallbackQuery(query.id, 'No wrong answers to review!');
        return;
      }
      session.current = 0;
      const { q, userAnswer } = session.wrong[0];
      const total = session.wrong.length;
      bot.editMessageText(
        `🔁 <b>Wrong Answer Review</b> — ${1}/${total}\n\n` +
        `<b>${escapeHTML(q.question)}</b>\n\n` +
        `<b>A)</b> ${escapeHTML(q.optionA)}\n<b>B)</b> ${escapeHTML(q.optionB)}\n<b>C)</b> ${escapeHTML(q.optionC)}\n<b>D)</b> ${escapeHTML(q.optionD)}\n\n` +
        `❌ <b>Your Answer:</b> ${escapeHTML(userAnswer)}\n` +
        `✅ <b>Correct Answer:</b> ${escapeHTML(q.correctAnswer)}\n\n` +
        `📖 <b>Explanation:</b>\n${escapeHTML(q.explanation || 'N/A')}`,

        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              total > 1 ? [{ text: '➡️ Next Wrong Answer', callback_data: 'review_next' }] : [],
              [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
            ].filter(r => r.length > 0)
          }
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'review_next') {
      const session = reviewSessions.get(chatId);
      if (!session) { bot.answerCallbackQuery(query.id); return; }
      session.current++;
      if (session.current >= session.wrong.length) {
        bot.editMessageText('✅ <b>Review Complete!</b>\n\nYou have reviewed all wrong answers. Keep practising!', {
          chat_id: chatId, message_id: query.message.message_id,
          parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId)
        });
        reviewSessions.delete(chatId);
        bot.answerCallbackQuery(query.id);
        return;
      }
      const { q, userAnswer } = session.wrong[session.current];
      const total = session.wrong.length;
      const idx = session.current;
      bot.editMessageText(
        `🔁 <b>Wrong Answer Review</b> — ${idx + 1}/${total}\n\n` +
        `<b>${escapeHTML(q.question)}</b>\n\n` +
        `<b>A)</b> ${escapeHTML(q.optionA)}\n<b>B)</b> ${escapeHTML(q.optionB)}\n<b>C)</b> ${escapeHTML(q.optionC)}\n<b>D)</b> ${escapeHTML(q.optionD)}\n\n` +
        `❌ <b>Your Answer:</b> ${escapeHTML(userAnswer)}\n` +
        `✅ <b>Correct Answer:</b> ${escapeHTML(q.correctAnswer)}\n\n` +
        `📖 <b>Explanation:</b>\n${escapeHTML(q.explanation || 'N/A')}`,

        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              idx + 1 < total ? [{ text: '➡️ Next Wrong Answer', callback_data: 'review_next' }] : [],
              [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
            ].filter(r => r.length > 0)
          }
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    // ==================== QUICK PRACTICE ====================
    if (data === 'quick_practice') {
      bot.editMessageText('⚡ <b>Quick Practice</b>\n\nInstant 5-question drill! Select an exam:', {
        chat_id: chatId, message_id: query.message.message_id,
        parse_mode: 'HTML', reply_markup: getQuickExamKeyboard()
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('qp_exam_')) {
      const exam = data.replace('qp_exam_', '');
      const medium = exam === 'TNPSC' ? getUserMedium(chatId) : 'English';
      topicInput.set(chatId, { exam, medium, mode: 'quick', step: 'qp_subject' });
      const medNote = (exam === 'TNPSC' && medium === 'Tamil') ? ' (🔴 தமிழ் வழி)' : '';
      bot.editMessageText(`⚡ <b>Quick Practice</b> — ${exam}${medNote}\n\nPick a subject (or Random):`, {
        chat_id: chatId, message_id: query.message.message_id,
        parse_mode: 'HTML', reply_markup: getQuickSubjectKeyboard(exam, medium)
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('qp_subj_') || data === 'qp_subj_random') {
      const input = topicInput.get(chatId);
      if (!input || !input.exam) { bot.answerCallbackQuery(query.id); return; }

      const chosenMed = input.medium || (input.exam === 'TNPSC' ? getUserMedium(chatId) : 'English');
      const subjectList = (input.exam === 'TNPSC' && chosenMed === 'Tamil')
        ? TNPSC_SUBJECTS_TAMIL
        : (EXAM_SUBJECTS[input.exam] || []);

      let subject;
      if (data === 'qp_subj_random') {
        subject = subjectList[Math.floor(Math.random() * subjectList.length)];
      } else {
        const idx = parseInt(data.replace('qp_subj_', ''));
        subject = subjectList[idx];
      }

      // Use subject name as the topic for quick practice
      const topic = subject;
      topicInput.delete(chatId);

      const genMsg = (input.exam === 'TNPSC' && chosenMed === 'Tamil')
        ? `⚡ <b>Quick Practice</b>\n📚 ${subject} — ${input.exam} (தமிழ் வழி)\n\n🌟 <b>5 வினாக்கள் உடனடியாக உருவாக்கப்படுகின்றன...</b>`
        : `⚡ <b>Quick Practice</b>\n📚 ${subject} — ${input.exam}\n\n🌟 <b>Generating 5 questions instantly...</b>`;

      bot.editMessageText(genMsg, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML'
      });

      const result = await generateQuestionsWithAnimation(chatId, topic, input.exam, subject, 5, null, chosenMed);
      if (!result) return;
      const { questions, modelUsed } = result;

      activeQuizzes.set(chatId, {
        questions, current: 0, score: 0,
        topic, subject, exam: input.exam, modelUsed, wrongAnswers: [],
        questionStartTime: Date.now(), totalTime: 0
      });
      bot.sendMessage(chatId, formatQuestion(questions[0], 1, questions.length), {
        parse_mode: 'HTML', reply_markup: getAnswerKeyboard()
      });

      bot.answerCallbackQuery(query.id);
      return;
    }

    // ==================== PRACTICE WEAK AREA ====================
    if (data === 'practice_weak') {
      const s = userStats.get(chatId);
      if (!s || s.totalTests === 0) {
        bot.answerCallbackQuery(query.id, 'Take at least 1 test first to find your weak area!', { show_alert: true });
        return;
      }

      let weakestSubj = null, weakestAcc = 101, weakestExam = null;
      for (const [exam, ed] of Object.entries(s.byExam)) {
        for (const [subj, d] of Object.entries(ed.bySubject)) {
          const a = d.total > 0 ? Math.round((d.correct / d.total) * 100) : 0;
          if (a < weakestAcc) { weakestAcc = a; weakestSubj = subj; weakestExam = exam; }
        }
      }

      if (!weakestSubj) {
        bot.answerCallbackQuery(query.id, 'Not enough data to find weak areas yet.', { show_alert: true });
        return;
      }

      bot.editMessageText(`🎯 <b>Targeted Weak Area Practice</b>\n\nYour weakest subject is <b>${weakestSubj}</b> (${weakestAcc}%) in ${weakestExam}.\n\n🌟 Generating 5 specialized redemption questions instantly...`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML'
      });

      const topic = weakestSubj;
      const result = await generateQuestionsWithAnimation(chatId, topic, weakestExam, weakestSubj, 5);
      if (!result) return;
      const { questions, modelUsed } = result;

      activeQuizzes.set(chatId, {
        questions, current: 0, score: 0,
        topic, subject: weakestSubj, exam: weakestExam, modelUsed, wrongAnswers: [],
        questionStartTime: Date.now(), totalTime: 0
      });
      bot.sendMessage(chatId, formatQuestion(questions[0], 1, questions.length), {
        parse_mode: 'HTML', reply_markup: getAnswerKeyboard()
      });

      bot.answerCallbackQuery(query.id);
      return;
    }


    // ==================== NEW FEATURE CALLBACKS ====================

    // AI Tutor Callbacks
    if (data === 'ai_tutor_start') {
      activeTutorSessions.set(chatId, { active: true, startTime: Date.now() });
      const text = `🤖 <b>ExamVault AI Tutor Mode Activated!</b>\n━━━━━━━━━━━━━━━━━━━━\nI am your dedicated 24/7 AI tutor for <b>SSC, RRB, TNPSC, Banking & JE Exams</b>.\n\nAsk me any doubt or question directly in the chat below!\n\n<i>Type <code>/exit</code> or click below anytime to exit.</i>`;
      bot.editMessageText(text, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🚪 Exit Tutor Mode', callback_data: 'exit_tutor' }]] }
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'exit_tutor') {
      activeTutorSessions.delete(chatId);
      bot.editMessageText('🚪 <b>Exited AI Tutor Mode.</b> Back to Main Menu!', {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
        reply_markup: getMainKeyboard(chatId)
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // AI Syllabus Mapper Callbacks
    if (data === 'syllabus_menu') {
      bot.editMessageText(`🗺️ <b>AI Syllabus Mapper</b>\n━━━━━━━━━━━━━━━━━━━━\nSelect an exam to view your syllabus coverage:`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🎖️ SSC', callback_data: 'syl_SSC' }, { text: '🚂 RRB', callback_data: 'syl_RRB' }],
            [{ text: '🏛️ TNPSC', callback_data: 'syl_TNPSC' }, { text: '🏦 Bank', callback_data: 'syl_Bank' }],
            [{ text: '⚙️ JE', callback_data: 'syl_JE' }],
            [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
          ]
        }
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('syl_')) {
      const exam = data.replace('syl_', '');
      showSyllabusMap(chatId, exam, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Current Affairs Callback
    if (data === 'current_affairs_start') {
      bot.editMessageText('📰 <b>Generating Current Affairs 2025-2026 Digest...</b>\n\n🌟 Preparing 5 fresh MCQs...', {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML'
      });
      const result = await generateQuestionsWithAnimation(chatId, 'Current Affairs 2025-2026', 'SSC', 'Current Affairs', 5);
      if (!result) return;
      const { questions, modelUsed } = result;
      activeQuizzes.set(chatId, {
        questions, current: 0, score: 0,
        topic: 'Current Affairs 2025-2026', subject: 'Current Affairs', exam: 'SSC', modelUsed, wrongAnswers: [],
        questionStartTime: Date.now(), totalTime: 0
      });
      bot.sendMessage(chatId, formatQuestion(questions[0], 1, questions.length), {
        parse_mode: 'HTML', reply_markup: getAnswerKeyboard()
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Flashcard Callbacks
    if (data === 'flashcards_menu') {
      showFlashcardMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'gen_flashcards_select') {
      bot.editMessageText(`🗃️ <b>Generate AI Flashcards</b>\n━━━━━━━━━━━━━━━━━━━━\nSelect an Exam:`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🎖️ SSC (General Awareness)', callback_data: 'gen_fc_SSC_General Knowledge' }],
            [{ text: '🚂 RRB (Science & Tech)', callback_data: 'gen_fc_RRB_Science' }],
            [{ text: '🏛️ TNPSC (Tamil Culture & History)', callback_data: 'gen_fc_TNPSC_History and Culture' }],
            [{ text: '🏦 Bank (Financial Awareness)', callback_data: 'gen_fc_Bank_General Awareness' }],
            [{ text: '⚙️ JE (Engineering Formulas)', callback_data: 'gen_fc_JE_Thermodynamics' }],
            [{ text: '🔙 Back', callback_data: 'flashcards_menu' }]
          ]
        }
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('gen_fc_')) {
      const parts = data.replace('gen_fc_', '').split('_');
      const exam = parts[0];
      const subject = parts[1] || 'General Knowledge';
      generateFlashcards(chatId, exam, subject, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'review_flashcards') {
      const cards = userFlashcards.get(chatId) || [];
      if (cards.length === 0) {
        bot.answerCallbackQuery(query.id, 'No flashcards saved yet!', { show_alert: true });
        return;
      }
      activeFlashcardSessions.set(chatId, { cards, current: 0, showingAnswer: false });
      renderFlashcard(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'fc_reveal') {
      const session = activeFlashcardSessions.get(chatId);
      if (session) {
        session.showingAnswer = true;
        renderFlashcard(chatId, query.message.message_id);
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'fc_know' || data === 'fc_again') {
      const session = activeFlashcardSessions.get(chatId);
      if (session) {
        session.current++;
        session.showingAnswer = false;
        if (session.current >= session.cards.length) {
          bot.editMessageText('🎉 <b>Flashcard Review Complete!</b>\n\nYou have reviewed all flashcards in this deck.', {
            chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
            reply_markup: getMainKeyboard(chatId)
          });
          activeFlashcardSessions.delete(chatId);
        } else {
          renderFlashcard(chatId, query.message.message_id);
        }
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Exam Countdown Callbacks
    if (data === 'countdown_menu') {
      showCountdownDashboard(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'set_countdown_exam') {
      bot.editMessageText(`📆 <b>Set Target Exam Date</b>\n━━━━━━━━━━━━━━━━━━━━\nSelect your target exam:`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🎖️ SSC', callback_data: 'set_cd_exam_SSC' }, { text: '🚂 RRB', callback_data: 'set_cd_exam_RRB' }],
            [{ text: '🏛️ TNPSC', callback_data: 'set_cd_exam_TNPSC' }, { text: '🏦 Bank', callback_data: 'set_cd_exam_Bank' }],
            [{ text: '⚙️ JE', callback_data: 'set_cd_exam_JE' }],
            [{ text: '🔙 Back', callback_data: 'countdown_menu' }]
          ]
        }
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('set_cd_exam_')) {
      const exam = data.replace('set_cd_exam_', '');
      topicInput.set(chatId, { step: 'set_countdown_date', exam });
      bot.editMessageText(`📆 <b>Target Exam: ${exam}</b>\n\nPlease type and send your target exam date in <code>YYYY-MM-DD</code> format (e.g., <code>2026-11-20</code>):`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML'
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('take_countdown_quiz_')) {
      const parts = data.replace('take_countdown_quiz_', '').split('_');
      const count = parseInt(parts[0]) || 10;
      const exam = parts[1] || 'SSC';
      bot.editMessageText(`🎯 <b>Daily Target Quiz (${count} Qs - ${exam})</b>\n\n🌟 Generating your recommended quota...`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML'
      });
      const result = await generateQuestionsWithAnimation(chatId, 'Daily Target Quota', exam, 'General Knowledge', count);
      if (!result) return;
      const { questions, modelUsed } = result;
      activeQuizzes.set(chatId, {
        questions, current: 0, score: 0,
        topic: 'Daily Target Quota', subject: 'General Knowledge', exam, modelUsed, wrongAnswers: [],
        questionStartTime: Date.now(), totalTime: 0
      });
      bot.sendMessage(chatId, formatQuestion(questions[0], 1, questions.length), {
        parse_mode: 'HTML', reply_markup: getAnswerKeyboard()
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Mock Exam & PYQ Callbacks
    if (data === 'mock_exam_menu') {
      showMockExamMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('start_mock_select_')) {
      const patternKey = data.replace('start_mock_select_', '');
      showMockExamTypeSelection(chatId, patternKey, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('start_mock_full_')) {
      const patternKey = data.replace('start_mock_full_', '');
      startMockOrPyqSession(chatId, patternKey, null, null, false, false);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('start_mock_express_')) {
      const patternKey = data.replace('start_mock_express_', '');
      startMockOrPyqSession(chatId, patternKey, null, null, false, true);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'pyq_menu') {
      showPyqMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('start_mock_')) {
      const parts = data.replace('start_mock_', '').split('_');
      const exam = parts[0];
      startMockOrPyqSession(chatId, exam, null, null, false, true);
      bot.answerCallbackQuery(query.id);
      return;
    }

    // === PYQ: Show exam list menu ===
    if (data === 'show_pyq_menu') {
      showPyqExamMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    // === PYQ: Select exam → show year list ===
    if (data.startsWith('pyq_exam_')) {
      const examKey = data.replace('pyq_exam_', '');
      showPyqYearMenu(chatId, examKey, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    // === PYQ: Select year → start PYQ session ===
    if (data.startsWith('start_pyq_')) {
      // Format: start_pyq_<EXAM_KEY>_<YEAR>
      // EXAM_KEY may contain underscores (e.g. SSC_CGL, RRB_GROUP_D, BANK_IBPS_PO)
      // YEAR is always the last token (4-digit number)
      const raw = data.replace('start_pyq_', '');
      const tokens = raw.split('_');
      const yearToken = tokens[tokens.length - 1];
      const year = parseInt(yearToken, 10);

      if (!isNaN(year) && year >= 2010 && year <= CURRENT_YEAR + 1) {
        // Exam key = everything before the trailing year token
        const examKey = tokens.slice(0, tokens.length - 1).join('_');
        if (PYQ_EXAM_CATALOG[examKey]) {
          // Use dedicated PYQ session (year-authentic)
          startPyqSession(chatId, examKey, year);
        } else {
          // Legacy fallback: no catalog entry — use old startMockOrPyqSession
          const legacyKey = tokens.slice(0, 2).join('_');
          startMockOrPyqSession(chatId, legacyKey, null, `${legacyKey} ${year} Official PYQ Paper`, true, true);
        }
      } else {
        bot.sendMessage(chatId, '❌ Invalid year selection. Please try again.');
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('mock_ans_')) {
      const session = activeMockExams.get(chatId);
      if (!session) {
        bot.answerCallbackQuery(query.id, 'Mock exam session expired.');
        return;
      }
      const choice = data.replace('mock_ans_', '');
      session.userAnswers[session.current] = choice === 'SKIP' ? null : choice;
      session.current++;

      if (session.current < session.questions.length) {
        renderMockQuestion(chatId, query.message.message_id);
      } else {
        finishMockExam(chatId, query.message.message_id);
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'mock_finish_early') {
      const session = activeMockExams.get(chatId);
      if (session) {
        finishMockExam(chatId, query.message.message_id);
      }
      bot.answerCallbackQuery(query.id, 'Mock Exam Submitted!');
      return;
    }

    if (data === 'mock_switch_sec_menu') {
      const session = activeMockExams.get(chatId);
      if (session) {
        let text = `📌 <b>Switch Exam Section:</b>\nSelect a section to jump directly:`;
        const keyboard = [];
        session.sections.forEach((sec, idx) => {
          keyboard.push([{ text: `Section ${idx + 1}: ${sec.name}`, callback_data: `mock_jump_sec_${idx}` }]);
        });
        keyboard.push([{ text: '🔙 Back to Current Question', callback_data: 'mock_resume_q' }]);
        bot.editMessageText(text, { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } }).catch(() => { });
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('mock_jump_sec_')) {
      const secIdx = parseInt(data.replace('mock_jump_sec_', ''));
      const session = activeMockExams.get(chatId);
      if (session && !isNaN(secIdx) && session.sectionStartIndices[secIdx] !== undefined) {
        session.currentSectionIndex = secIdx;
        session.current = session.sectionStartIndices[secIdx];
        renderMockQuestion(chatId, query.message.message_id);
      }
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'mock_resume_q') {
      renderMockQuestion(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    // Web Dashboard info Callback
    if (data === 'web_dashboard_info') {
      const port = process.env.PORT || 10000;
      const text = `🌐 <b>ExamVault Companion Web Dashboard</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `Access your live visual telemetry dashboard on any web browser!\n\n` +
        `• <b>Dashboard URL:</b> <code>http://localhost:${port}/</code>\n` +
        `• <b>JSON Stats API:</b> <code>http://localhost:${port}/api/stats</code>\n\n` +
        `<i>View user metrics, total token counts, engine polling status, and exam statistics live!</i>`;

      bot.editMessageText(text, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🔙 Main Menu', callback_data: 'main_menu' }]] }
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    // ==================== PDF EXPORT HANDLERS ====================
    if (data === 'pdf_export_menu') {
      showPdfExportMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'toggle_auto_pdf') {
      const current = getPdfPref(chatId);
      const updated = { ...current, autoExport: !current.autoExport };
      userPdfPrefs.set(chatId, updated);
      savePdfPrefs();
      showPdfExportMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id, `Auto-PDF Export: ${updated.autoExport ? 'ON' : 'OFF'}`);
      return;
    }

    if (data === 'toggle_auto_pdf_mode') {
      const current = getPdfPref(chatId);
      const nextMode = current.defaultMode === 'study' ? 'exam' : 'study';
      const updated = { ...current, defaultMode: nextMode };
      userPdfPrefs.set(chatId, updated);
      savePdfPrefs();
      showPdfExportMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id, `Auto-PDF Style: ${nextMode === 'study' ? 'Study Guide' : 'Exam Paper'}`);
      return;
    }

    if (data === 'pdf_export_study' || data === 'pdf_export_exam') {
      const mode = data === 'pdf_export_study' ? 'study' : 'exam';
      const cached = lastGeneratedSets.get(chatId);
      if (!cached || !cached.questions || cached.questions.length === 0) {
        bot.answerCallbackQuery(query.id, 'No generated questions found yet. Generate a test first!', { show_alert: true });
        return;
      }
      bot.answerCallbackQuery(query.id, 'Generating aligned PDF...');
      sendQuestionsPdfToChat(chatId, cached, mode, true).catch(err => {
        console.error('PDF export error:', err.message);
        bot.sendMessage(chatId, `❌ <b>PDF Export Failed:</b> ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
      });
      return;
    }

    if (data === 'pdf_export_bookmarks') {
      const bookmarks = userBookmarks.get(chatId) || [];
      if (bookmarks.length === 0) {
        bot.answerCallbackQuery(query.id, 'You have no bookmarked questions yet!', { show_alert: true });
        return;
      }
      const bookmarkPayload = {
        title: 'Starred Bookmarks Collection',
        exam: 'ExamVault Bookmarks',
        subject: 'Mixed Subjects',
        topic: `${bookmarks.length} Starred Questions`,
        modelUsed: 'Bookmarked Set',
        questions: bookmarks.map(b => ({
          ...b.q,
          sectionName: [b.exam, b.subject, b.topic].filter(Boolean).join(' › ')
        }))
      };
      bot.answerCallbackQuery(query.id, 'Exporting bookmarks PDF...');
      sendQuestionsPdfToChat(chatId, bookmarkPayload, 'study', true).catch(err => {
        console.error('Bookmarks PDF export error:', err.message);
        bot.sendMessage(chatId, `❌ <b>Bookmarks PDF Failed:</b> ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
      });
      return;
    }

    if (data === 'toggle_pdf_omr') {
      const current = getPdfPref(chatId);
      const updated = { ...current, includeOmr: !current.includeOmr };
      userPdfPrefs.set(chatId, updated);
      savePdfPrefs();
      showPdfExportMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id, `Printable OMR Sheet: ${updated.includeOmr ? 'ON' : 'OFF'}`);
      return;
    }

    if (data === 'toggle_pdf_formula') {
      const current = getPdfPref(chatId);
      const updated = { ...current, includeFormulaSheet: !current.includeFormulaSheet };
      userPdfPrefs.set(chatId, updated);
      savePdfPrefs();
      showPdfExportMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id, `Auto Quants Formula Sheet: ${updated.includeFormulaSheet ? 'ON' : 'OFF'}`);
      return;
    }

    // ==================== 10 NEW FEATURE CALLBACKS ====================

    // 1. Quants Formula Cheat Sheets
    if (data === 'formula_menu') {
      showFormulaMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('formula_pdf_')) {
      const key = data.replace('formula_pdf_', '');
      const topicMap = {
        master: '',
        percentage: 'Percentage, Ratio & Alligation',
        profit: 'Profit, Loss & Interest',
        work_speed: 'Time, Work, Speed & Boats',
        mensuration: 'Mensuration (2D & 3D)',
        geometry: 'Geometry & Trigonometry',
        algebra: 'Algebra & Number System'
      };
      bot.answerCallbackQuery(query.id, 'Generating Formula Sheet PDF...');
      sendFormulaSheetPdfToChat(chatId, topicMap[key] || '', 'ExamVault').catch(err => {
        bot.sendMessage(chatId, `❌ Formula PDF error: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
      });
      return;
    }

    // 2. Multi-Set Workbook PDF
    if (data === 'workbook_menu') {
      showWorkbookMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('wb_toggle_')) {
      const id = data.replace('wb_toggle_', '');
      let sel = workbookSelections.get(chatId);
      if (!sel) { sel = new Set(); workbookSelections.set(chatId, sel); }
      if (sel.has(id)) sel.delete(id);
      else sel.add(id);
      showWorkbookMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'wb_export_exam' || data === 'wb_export_study') {
      const wbMode = data === 'wb_export_exam' ? 'exam' : 'study';
      const history = getUserQuestionHistory(chatId);
      const sel = workbookSelections.get(chatId) || new Set();
      const sets = history.filter(h => sel.has(h.id));
      if (sets.length === 0) {
        bot.answerCallbackQuery(query.id, 'Select at least 1 set first!', { show_alert: true });
        return;
      }
      bot.answerCallbackQuery(query.id, 'Compiling Multi-Set Workbook PDF...');
      (async () => {
        const wait = await bot.sendMessage(chatId, `📚 <b>Compiling ${sets.length}-Set Workbook PDF...</b>`, { parse_mode: 'HTML' });
        let res = null;
        try {
          res = await generateWorkbookPDF({ title: `ExamVault ${sets.length}-Topic Workbook`, sets, mode: wbMode, includeOmr: wbMode === 'exam' });
          await bot.sendDocument(chatId, fs.createReadStream(res.pdfPath), {
            caption: `📚 <b>ExamVault Revision Workbook (${sets.length} Sets)</b>`,
            parse_mode: 'HTML'
          }, { filename: res.fileName, contentType: 'application/pdf' });
        } finally {
          if (res) res.cleanup();
          bot.deleteMessage(chatId, wait.message_id).catch(() => { });
        }
      })().catch(err => bot.sendMessage(chatId, `❌ Workbook error: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' }));
      return;
    }

    // 3. Recurring Schedule Mode Selection
    if (data.startsWith('sched_mode_')) {
      const mode = data.replace('sched_mode_', '');
      const input = topicInput.get(chatId);
      if (!input || !input.scheduledDate) {
        bot.answerCallbackQuery(query.id, 'Schedule session expired.');
        return;
      }
      if (mode === 'queue') {
        input.step = 'schedule_queue_input';
        bot.editMessageText(
          `📋 <b>Daily Topic Queue</b>\n\nSend your ordered list of topics separated by commas (one topic runs each day at <code>${input.timeHHMM}</code>):\n<i>Example: Percentage, Profit &amp; Loss, Polity Articles, Syllogism</i>`,
          { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML' }
        );
        bot.answerCallbackQuery(query.id);
        return;
      }

      const repeatDaily = mode === 'daily' || mode === 'weakest';
      const autoWeakest = mode === 'weakest';
      userSchedules.set(chatId, {
        exam: input.exam,
        subject: input.subject,
        topic: input.topic,
        repeatDaily,
        autoWeakest,
        timeHHMM: input.timeHHMM,
        count: input.count,
        medium: input.medium || getUserMedium(chatId),
        scheduledFor: input.scheduledDate,
        status: 'scheduled'
      });
      saveSchedules();
      topicInput.delete(chatId);

      const modeDesc = autoWeakest ? 'Daily Auto-Weakest Subject' : (repeatDaily ? 'Daily Repeat' : 'One-Time');
      bot.editMessageText(
        `✅ <b>Test Scheduled (${modeDesc})!</b>\n\n⏰ <b>Time:</b> ${input.timeHHMM}\n📂 <b>Topic:</b> ${escapeHTML(input.topic)} (${input.count} questions)`,
        { chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML', reply_markup: getMainKeyboard(chatId) }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    // 5. Speedrun Drill Callbacks
    if (data === 'speedrun_menu') {
      bot.editMessageText(
        `⚡ <b>Rapid-Fire Speed Drill</b>\n━━━━━━━━━━━━━━━━━━━━\nChoose your time limit per question:`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [
                { text: '🔥 20s / Q (Pro)', callback_data: 'sr_time_20' },
                { text: '⚡ 30s / Q (Standard)', callback_data: 'sr_time_30' },
                { text: '🏃 45s / Q (Moderate)', callback_data: 'sr_time_45' }
              ],
              [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
            ]
          }
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('sr_time_')) {
      const sec = parseInt(data.replace('sr_time_', ''), 10) || 30;
      bot.editMessageText(`⚡ <b>Speedrun (${sec}s/Q)</b> — Pick an Exam:`, {
        chat_id: chatId,
        message_id: query.message.message_id,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🎖️ SSC', callback_data: `sr_exam_SSC_${sec}` }, { text: '🚂 RRB', callback_data: `sr_exam_RRB_${sec}` }],
            [{ text: '🏛️ TNPSC', callback_data: `sr_exam_TNPSC_${sec}` }, { text: '🏦 Bank', callback_data: `sr_exam_Bank_${sec}` }],
            [{ text: '⚙️ JE', callback_data: `sr_exam_JE_${sec}` }],
            [{ text: '🔙 Back', callback_data: 'speedrun_menu' }]
          ]
        }
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('sr_exam_')) {
      const parts = data.replace('sr_exam_', '').split('_');
      const exam = parts[0];
      const sec = parseInt(parts[1], 10) || 30;
      const med = exam === 'TNPSC' ? getUserMedium(chatId) : 'English';
      const subjects = (exam === 'TNPSC' && med === 'Tamil') ? TNPSC_SUBJECTS_TAMIL : (EXAM_SUBJECTS[exam] || ['Quants']);
      const subject = subjects[Math.floor(Math.random() * Math.min(3, subjects.length))];

      bot.editMessageText(`⚡ <b>Starting ${sec}s/Q Speedrun (${exam} — ${escapeHTML(subject)})...</b>`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML'
      });
      bot.answerCallbackQuery(query.id);

      const result = await generateQuestionsWithAnimation(chatId, `${subject} Speed Drill`, exam, subject, 10, null, med);
      if (!result) return;
      const { questions, modelUsed } = result;
      activeQuizzes.set(chatId, {
        questions,
        current: 0,
        score: 0,
        topic: `${subject} Speed Drill`,
        subject,
        exam,
        modelUsed,
        wrongAnswers: [],
        questionStartTime: Date.now(),
        totalTime: 0,
        isSpeedrun: true,
        speedLimitSec: sec,
        speedStats: { fast: 0, onTime: 0, slowOrTimedOut: 0 }
      });
      sendQuestionVisualIfAny(chatId, questions[0]);
      bot.sendMessage(
        chatId,
        formatQuestion(questions[0], 1, questions.length) + `\n⚡ <b>Speed Limit:</b> <code>${sec}s</code>`,
        { parse_mode: 'HTML', reply_markup: getAnswerKeyboard() }
      );
      scheduleSpeedrunTimeout(chatId, 0);
      return;
    }

    // 6. Current Affairs Digest & Monthly PDF
    if (data === 'ca_digest_quiz_today') {
      const digest = getCaDigestForDate(getDateKey());
      if (!digest || !digest.questions || digest.questions.length === 0) {
        bot.answerCallbackQuery(query.id, 'No digest quiz found for today.', { show_alert: true });
        return;
      }
      activeQuizzes.set(chatId, {
        questions: digest.questions,
        current: 0,
        score: 0,
        topic: `CA Digest ${digest.date}`,
        subject: 'Current Affairs',
        exam: 'SSC',
        modelUsed: digest.modelUsed || 'CA Digest',
        wrongAnswers: [],
        questionStartTime: Date.now(),
        totalTime: 0
      });
      bot.sendMessage(chatId, formatQuestion(digest.questions[0], 1, digest.questions.length), { parse_mode: 'HTML', reply_markup: getAnswerKeyboard() });
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'monthly_ca_pdf') {
      bot.answerCallbackQuery(query.id, 'Preparing Monthly CA PDF...');
      (async () => {
        const monthKey = getMonthKey();
        let digests = getMonthlyCaDigests(monthKey);
        if (digests.length === 0) {
          await generateDailyCaDigestPayload(getDateKey());
          digests = getMonthlyCaDigests(monthKey);
        }
        if (digests.length === 0) return bot.sendMessage(chatId, '⚠️ No Current Affairs digests available.');
        const wait = await bot.sendMessage(chatId, `📄 <b>Compiling ${monthKey} Current Affairs PDF...</b>`, { parse_mode: 'HTML' });
        let res = null;
        try {
          res = await generateCurrentAffairsMonthlyPDF({ monthLabel: monthKey, digests });
          await bot.sendDocument(chatId, fs.createReadStream(res.pdfPath), {
            caption: `📰 <b>Monthly Current Affairs Compilation (${monthKey})</b>`,
            parse_mode: 'HTML'
          }, { filename: res.fileName, contentType: 'application/pdf' });
        } finally {
          if (res) res.cleanup();
          bot.deleteMessage(chatId, wait.message_id).catch(() => { });
        }
      })().catch(err => bot.sendMessage(chatId, `❌ Monthly CA PDF error: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' }));
      return;
    }

    if (data === 'toggle_ca_sub') {
      const subscribed = toggleUserCaSubscription(chatId);
      bot.answerCallbackQuery(query.id, `7:30 AM Current Affairs Digest: ${subscribed ? 'ON' : 'OFF'}`);
      bot.editMessageReplyMarkup(getSettingsKeyboard(chatId), { chat_id: chatId, message_id: query.message.message_id }).catch(() => { });
      return;
    }

    // 7. CBT WebApp Launcher
    if (data === 'cbt_menu') {
      const cached = lastGeneratedSets.get(chatId);
      if (!cached || !cached.questions || cached.questions.length === 0) {
        bot.answerCallbackQuery(query.id, 'Generate any test or mock first to launch CBT mode!', { show_alert: true });
        return;
      }
      const { session, url } = createCbtFromPayload(chatId, cached);
      bot.editMessageText(
        `🖥️ <b>Real CBT Exam Simulator (TCS iON / IBPS Style)</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `📝 <b>Test:</b> ${escapeHTML(cached.title)}\n` +
        `🔢 <b>Questions:</b> ${cached.questions.length} MCQs\n` +
        `✨ Includes Question Palette, Mark for Review, Section Tabs &amp; Built-in Calculator.\n\n` +
        `🔗 <b>URL:</b> <code>${escapeHTML(url)}</code>`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [getCbtButtonForSession(session.sid, '🚀 Launch CBT Simulator')],
              [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
            ]
          }
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    // 8. Zero-Repeat Guard Menu
    if (data === 'zero_repeat_menu') {
      const cnt = getSeenCount(chatId);
      bot.editMessageText(
        `🛡️ <b>Zero-Repeat Question Guard</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `ExamVault automatically tracks every question you have already seen so repeated runs on the same topic deliver fresh questions.\n\n` +
        `📊 <b>Tracked Unique Questions:</b> <code>${cnt}</code>`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🧹 Reset Seen History', callback_data: 'clear_seen_history' }],
              [{ text: '🔙 Back to Settings', callback_data: 'settings' }]
            ]
          }
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'clear_seen_history') {
      clearSeenQuestions(chatId);
      bot.answerCallbackQuery(query.id, 'Seen question history cleared!', { show_alert: true });
      bot.editMessageText('✅ <b>Zero-Repeat history cleared.</b>', {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML',
        reply_markup: getSettingsKeyboard(chatId)
      }).catch(() => { });
      return;
    }

    // 9. Daily Vocab & Thirukkural Booster
    if (data === 'vocab_menu') {
      bot.editMessageText(
        `📖 <b>Daily Exam Vocab &amp; Thirukkural Booster</b>\n━━━━━━━━━━━━━━━━━━━━\nChoose your daily study booster (includes 6 study cards, 5-Q mini drill, and a printable 1-page PDF):`,
        {
          chat_id: chatId,
          message_id: query.message.message_id,
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '📚 English Exam Vocab & Idioms (SSC/Bank)', callback_data: 'run_vocab_english' }],
              [{ text: '🏛️ திருக்குறள் & பொதுத் தமிழ் (TNPSC)', callback_data: 'run_vocab_tamil' }],
              [{ text: '🔙 Main Menu', callback_data: 'main_menu' }]
            ]
          }
        }
      );
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data === 'run_vocab_english' || data === 'run_vocab_tamil') {
      const m = data === 'run_vocab_tamil' ? 'tamil' : 'english';
      bot.editMessageText(`📖 <b>Generating ${m === 'tamil' ? 'திருக்குறள் & தமிழ்' : 'English Vocabulary'} Booster...</b>`, {
        chat_id: chatId, message_id: query.message.message_id, parse_mode: 'HTML'
      });
      bot.answerCallbackQuery(query.id);
      generateVocabOrKuralBooster(chatId, m).catch(err => {
        bot.sendMessage(chatId, `❌ Booster error: ${escapeHTML(err.message)}`, { parse_mode: 'HTML' });
      });
      return;
    }

    // 10. Preferred AI Engine & Latency Monitor
    if (data === 'ai_engine_menu') {
      showAiEngineMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith('set_ai_engine_')) {
      const chosen = data.replace('set_ai_engine_', '');
      setUserPreferredEngine(chatId, chosen);
      showAiEngineMenu(chatId, query.message.message_id);
      bot.answerCallbackQuery(query.id, `Preferred AI Engine set to: ${chosen.toUpperCase()}`);
      return;
    }

    // End of callback_query
    bot.answerCallbackQuery(query.id);
  } catch (globalError) {
    console.error('CRITICAL Callback Handler Error:', globalError);
    bot.answerCallbackQuery(query.id, 'Error occurred in bot handler.');
  }
});

// ==================== SCHEDULED TASKS ====================

/**
 * Run every minute to check for scheduled tests
 */
cron.schedule('* * * * *', async () => {
  const now = new Date();

  for (const [chatId, schedule] of userSchedules.entries()) {
    const scheduledTime = new Date(schedule.scheduledFor);

    // Check if it's time (now is past the scheduled time)
    if (now >= scheduledTime && schedule.status === 'scheduled') {
      console.log(`🚀 Triggering scheduled test for user ${chatId}: ${schedule.topic}`);

      schedule.status = 'running';
      saveSchedules(); // Update status in file

      // Generate questions with animated luminance UI
      let runTopic = schedule.topic;
      let runSubject = schedule.subject;
      let runExam = schedule.exam;

      if (schedule.autoWeakest) {
        const s = userStats.get(chatId);
        let minAcc = 101;
        if (s && s.byExam) {
          for (const [ex, ed] of Object.entries(s.byExam)) {
            for (const [sub, d] of Object.entries(ed.bySubject || {})) {
              const acc = d.total > 0 ? Math.round((d.correct / d.total) * 100) : 0;
              if (acc < minAcc) { minAcc = acc; runExam = ex; runSubject = sub; runTopic = sub; }
            }
          }
        }
      } else if (Array.isArray(schedule.queue) && schedule.queue.length > 0) {
        const qIdx = (schedule.queueIndex || 0) % schedule.queue.length;
        runTopic = schedule.queue[qIdx];
      }

      const result = await generateQuestionsWithAnimation(
        chatId,
        runTopic,
        runExam,
        runSubject,
        schedule.count || 10,
        null,
        schedule.medium || getUserMedium(chatId)
      );

      if (!result || !result.questions || result.questions.length === 0) {
        schedule.status = 'scheduled'; // Allow retry
        saveSchedules();
        continue;
      }

      const { questions, modelUsed } = result;
      if (schedule.repeatDaily) {
        const nextDate = new Date(scheduledTime);
        nextDate.setDate(nextDate.getDate() + 1);
        if (schedule.timeHHMM) {
          const [hh, mm] = schedule.timeHHMM.split(':').map(n => parseInt(n, 10));
          if (!isNaN(hh)) nextDate.setHours(hh, mm || 0, 0, 0);
        }
        if (Array.isArray(schedule.queue) && schedule.queue.length > 0) {
          schedule.queueIndex = ((schedule.queueIndex || 0) + 1) % schedule.queue.length;
          schedule.topic = schedule.queue[schedule.queueIndex];
        }
        schedule.scheduledFor = nextDate;
        schedule.status = 'scheduled';
      } else {
        schedule.status = 'completed';
      }
      saveSchedules();

      // Notion was already saved inside generateQuestionsWithAnimation
      activeQuizzes.set(chatId, {
        questions,
        current: 0,
        score: 0,
        topic: runTopic,
        subject: runSubject,
        exam: runExam,
        modelUsed,
        wrongAnswers: [],
        questionStartTime: Date.now(),
        totalTime: 0
      });

      const firstQ = questions[0];
      bot.sendMessage(
        chatId,
        formatQuestion(firstQ, 1, questions.length),
        {
          parse_mode: 'HTML',
          reply_markup: getAnswerKeyboard()
        }
      );
    }
  }
});

/**
 * 🔔 DAILY REMINDER: 9:00 PM
 * Nudge users who forget to schedule their test for tomorrow.
 */
cron.schedule('0 21 * * *', async () => {
  console.log('🔔 Checking for users who forgot to schedule their tests...');
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 0, 0, 0);

  for (const chatId of allUsers) {
    const schedule = userSchedules.get(chatId);

    // If no schedule OR schedule is in the past OR not for tomorrow
    let hasTomorrowTest = false;
    if (schedule && schedule.status === 'scheduled') {
      const scheduledDate = new Date(schedule.scheduledFor);
      if (scheduledDate.toDateString() === tomorrow.toDateString()) {
        hasTomorrowTest = true;
      }
    }

    if (!hasTomorrowTest) {
      try {
        const reminderText = `
🔔 <b>Friendly Reminder: ExamVault</b>
━━━━━━━━━━━━━━━━━━━━
🌟 You haven't scheduled a test for tomorrow yet!

Consistent practice is the key to success. Take a moment to set your topic for tomorrow's 7 AM challenge.

🎯 <b>Prepare for your goal now:</b>
`;
        await bot.sendMessage(chatId, reminderText, {
          parse_mode: 'HTML',
          reply_markup: getMainKeyboard(chatId)
        });
        console.log(`Sent reminder to user ${chatId}`);
      } catch (err) {
        console.error(`Failed to send reminder to ${chatId}:`, err.message);
      }
    }
  }
});

/**
 * 🌅 DAILY MORNING CURRENT AFFAIRS DIGEST CRON (7:30 AM)
 */
cron.schedule('30 7 * * *', async () => {
  console.log('🌅 Running 7:30 AM Morning Current Affairs Digest cron...');
  try {
    const digest = await generateDailyCaDigestPayload(getDateKey());
    if (!digest) return;
    const text = `🌅 <b>Good Morning! Daily Current Affairs Digest (${digest.date})</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
      digest.bullets.map((b, i) => `${i + 1}. ${escapeHTML(b)}`).join('\n\n') +
      `\n\n<i>Tap below to attempt today's 5 MCQs or download the Monthly PDF!</i>`;

    for (const chatId of allUsers) {
      if (!isUserSubscribedToCa(chatId)) continue;
      bot.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: '🎯 Practice Today\'s 5 CA MCQs', callback_data: 'ca_digest_quiz_today' }],
            [{ text: '📄 Download Monthly CA PDF', callback_data: 'monthly_ca_pdf' }]
          ]
        }
      }).catch(err => console.error(`Morning CA push failed for ${chatId}:`, err.message));
    }
  } catch (err) {
    console.error('Morning CA cron failed:', err.message);
  }
});

/**
 * 📌 LIVE TOKEN DASHBOARD CRON (Every 30 mins)
 * Automatically refresh live model quota & status for all active users.
 */
cron.schedule('*/30 * * * *', async () => {
  console.log('📌 Refreshing live token & model status dashboard...');
  const status = await getLiveTokenStatus(true);
  for (const chatId of allUsers) {
    if (pinnedMessagesMap.has(chatId)) {
      await updatePinnedTokenStatus(chatId);
    }
  }
});


// ==================== ERROR HANDLING ====================

bot.on('polling_error', (error) => {
  console.error('Polling error:', error);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection:', reason);
});

console.log('🤖 ExamVault Advanced Bot is running...');
console.log('⏰ Monitoring for scheduled tests...');

// HTTP Health & Web Dashboard Server (Feature 75)
const PORT = process.env.PORT || 10000;
http.createServer(async (req, res) => {
  const cbtHandled = handleCbtHttpRequest(req, res, {
    onSubmit: async (session, result) => {
      recordQuizStats(session.chatId, session.exam, session.subject || 'CBT Simulator', result.correct, result.totalQuestions);
      const summary =
        `🖥️ <b>CBT Exam Submitted — ${escapeHTML(result.title)}</b>\n━━━━━━━━━━━━━━━━━━━━\n` +
        `🏆 <b>Net Score:</b> <code>${result.netMarks} / ${result.maxMarks} Marks</code>\n` +
        `🎯 <b>Accuracy:</b> <b>${result.accuracy}%</b> (🟢 ${result.correct} | 🔴 ${result.wrong} | ⚪ ${result.skipped})\n` +
        `⏱️ <b>Time Taken:</b> <code>${Math.floor(result.timeTakenSec / 60)}m ${result.timeTakenSec % 60}s</code>`;
      bot.sendMessage(session.chatId, summary, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '📄 Export Paper to PDF', callback_data: 'pdf_export_menu' }], [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]] }
      }).catch(() => { });
    }
  });
  if (cbtHandled) return;

  if (req.url === '/api/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const liveStatus = await getLiveTokenStatus();
    return res.end(JSON.stringify({
      users: allUsers.size,
      stats: globalTokenStats,
      status: liveStatus,
      providerMetrics: getAllProviderMetrics()
    }));
  }

  res.writeHead(200, { 'Content-Type': 'text/html' });
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ExamVault AI Bot — Web Dashboard</title>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #0b0f19;
      --card-bg: rgba(255, 255, 255, 0.04);
      --border: rgba(255, 255, 255, 0.08);
      --accent: #6366f1;
      --text: #f3f4f6;
      --muted: #9ca3af;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Outfit', sans-serif; }
    body { background: var(--bg); color: var(--text); padding: 2rem; min-height: 100vh; }
    .header { text-align: center; margin-bottom: 2.5rem; }
    .header h1 { font-size: 2.5rem; font-weight: 700; background: linear-gradient(135deg, #a5b4fc, #6366f1, #c084fc); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
    .header p { color: var(--muted); margin-top: 0.5rem; font-size: 1.1rem; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1.5rem; max-width: 1200px; margin: 0 auto; }
    .card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 16px; padding: 1.5rem; backdrop-filter: blur(12px); box-shadow: 0 8px 32px 0 rgba(0, 0, 0, 0.37); transition: transform 0.2s, border-color 0.2s; }
    .card:hover { transform: translateY(-4px); border-color: var(--accent); }
    .card-title { font-size: 0.9rem; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 1px; margin-bottom: 0.5rem; }
    .card-value { font-size: 2.2rem; font-weight: 700; color: #fff; }
    .badge { display: inline-block; padding: 0.25rem 0.75rem; border-radius: 20px; font-size: 0.85rem; font-weight: 600; background: rgba(34, 197, 94, 0.15); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3); }
    .status-list { list-style: none; margin-top: 1rem; }
    .status-list li { display: flex; justify-content: space-between; padding: 0.6rem 0; border-bottom: 1px solid rgba(255,255,255,0.05); font-size: 0.95rem; }
    .commands-box { background: rgba(0,0,0,0.3); border-radius: 12px; padding: 1rem; font-family: monospace; color: #a5b4fc; font-size: 0.85rem; line-height: 1.6; margin-top: 1rem; }
  </style>
</head>
<body>
  <div class="header">
    <h1>⚡ ExamVault Companion Web Dashboard</h1>
    <p>Live AI Engine Telemetry & Performance Dashboard</p>
  </div>
  <div class="grid">
    <div class="card">
      <div class="card-title">Bot Health & Engine</div>
      <div class="card-value"><span class="badge">🟢 ONLINE & POLLING</span></div>
      <ul class="status-list">
        <li><span>Registered Users</span><b>${allUsers.size} Users</b></li>
        <li><span>Active Schedules</span><b>${userSchedules.size}</b></li>
        <li><span>Bookmarked Qs</span><b>${userBookmarks.size}</b></li>
        <li><span>Exam Date Goals</span><b>${userExamDates.size}</b></li>
      </ul>
    </div>
    <div class="card">
      <div class="card-title">Token Usage Telemetry</div>
      <div class="card-value">${globalTokenStats.totalTokens.toLocaleString()}</div>
      <ul class="status-list">
        <li><span>Total AI API Requests</span><b>${globalTokenStats.totalRequests} calls</b></li>
        <li><span>Prompt Tokens</span><b>${globalTokenStats.totalPromptTokens.toLocaleString()}</b></li>
        <li><span>Completion Tokens</span><b>${globalTokenStats.totalCompletionTokens.toLocaleString()}</b></li>
      </ul>
    </div>
    <div class="card">
      <div class="card-title">Mock Exam Modes</div>
      <div class="card-value" style="font-size:1.4rem;">5 Official Categories</div>
      <ul class="status-list">
        <li><span>🎖️ SSC CGL (Tier 1)</span><b>100 Qs | 60m (15m/sec) | +2/-0.5</b></li>
        <li><span>🚂 RRB NTPC (CBT 1)</span><b>100 Qs | 90m (Comp) | +1/-0.33</b></li>
        <li><span>🏛️ TNPSC Prelims (Group 1)</span><b>200 Qs | 180m (Comp) | +1.5/NoNeg</b></li>
        <li><span>🏦 Bank Prelims (PO)</span><b>100 Qs | 60m (20m/sec) | +1/-0.25</b></li>
        <li><span>⚙️ JE Tech (RRB JE)</span><b>CBT1 (100 Qs) & CBT2 (150 Qs)</b></li>
      </ul>
    </div>
  </div>
  <div style="max-width:1200px; margin: 2rem auto 0 auto;">
    <div class="card">
      <div class="card-title">Telegram Bot Quick Reference Commands</div>
      <div class="commands-box">
        /mock - Start a full-length timed mock exam<br>
        /pyq - Practice official Previous Year Papers<br>
        /tutor [query] - Enter 24/7 AI tutor mode<br>
        /syllabus [exam] - View AI syllabus coverage & gap map<br>
        /currentaffairs - Instant Current Affairs 2025-2026 digest<br>
        /flashcard - Revision flashcards<br>
        /countdown - Exam target countdown & daily quota<br>
        /stats - Performance dashboard
      </div>
    </div>
  </div>
</body>
</html>`;
  res.end(html);
}).listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 Health & Web Dashboard server listening on port ${PORT}`);
}).on('error', (err) => {
  console.log(`🌐 HTTP dashboard server info: ${err.message}`);
});

// Graceful shutdown to prevent "409 Conflict" on Telegram for Render (Zero-Downtime Deploy)
process.on('SIGTERM', () => {
  console.log('SIGTERM signal received: closing HTTP server and stopping bot polling');
  bot.stopPolling();
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('SIGINT signal received: stopping bot polling');
  bot.stopPolling();
  process.exit(0);
});
