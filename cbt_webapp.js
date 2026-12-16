const crypto = require('crypto');
const { renderVisualHtml } = require('./svg_visuals');

const cbtSessions = new Map(); // sid -> { sid, chatId, title, exam, subject, durationSeconds, sections, questions, createdAt, submittedResult }

function createCbtSession(payload) {
  const sid = crypto.randomBytes(8).toString('hex');
  const questions = Array.isArray(payload.questions) ? payload.questions : [];
  const durationMinutes = Number(payload.durationMinutes) || Math.max(10, Math.ceil(questions.length * 1.2));

  // Build section groupings
  const sectionsMap = new Map();
  questions.forEach((q, idx) => {
    const secName = q.sectionName || q.subject || payload.subject || 'General Section';
    if (!sectionsMap.has(secName)) {
      sectionsMap.set(secName, { name: secName, startIndex: idx, count: 0 });
    }
    sectionsMap.get(secName).count += 1;
  });

  const session = {
    sid,
    chatId: payload.chatId,
    title: payload.title || payload.topic || `${payload.exam || 'ExamVault'} CBT Test`,
    exam: payload.exam || 'General',
    subject: payload.subject || 'Mixed',
    topic: payload.topic || payload.title || 'Practice',
    durationSeconds: durationMinutes * 60,
    sections: Array.from(sectionsMap.values()),
    questions,
    createdAt: Date.now(),
    submittedResult: null
  };

  cbtSessions.set(sid, session);

  // Prune sessions older than 24h
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [key, val] of cbtSessions.entries()) {
    if (val.createdAt < cutoff) cbtSessions.delete(key);
  }

  return session;
}

function getCbtSession(sid) {
  return cbtSessions.get(sid) || null;
}

function evaluateCbtSubmission(session, userAnswers, timeTakenSec = 0) {
  if (session.submittedResult) return session.submittedResult;

  let correct = 0;
  let wrong = 0;
  let skipped = 0;
  let posMarks = 0;
  let negMarks = 0;
  const sectionStats = new Map();

  const detailed = session.questions.map((q, idx) => {
    const secName = q.sectionName || q.subject || session.subject || 'General Section';
    if (!sectionStats.has(secName)) {
      sectionStats.set(secName, { name: secName, correct: 0, wrong: 0, skipped: 0, netMarks: 0 });
    }
    const sec = sectionStats.get(secName);
    const chosen = userAnswers && userAnswers[idx] ? String(userAnswers[idx]).toUpperCase() : null;
    const pos = Number(q.positiveMarks) || 1;
    const neg = Number(q.negativeMarks) || 0;
    const isRight = chosen && chosen === String(q.correctAnswer || '').toUpperCase();

    if (!chosen) {
      skipped++;
      sec.skipped++;
    } else if (isRight) {
      correct++;
      posMarks += pos;
      sec.correct++;
      sec.netMarks += pos;
    } else {
      wrong++;
      negMarks += neg;
      sec.wrong++;
      sec.netMarks -= neg;
    }

    return {
      index: idx + 1,
      question: q.question,
      optionA: q.optionA,
      optionB: q.optionB,
      optionC: q.optionC,
      optionD: q.optionD,
      chosen,
      correctAnswer: q.correctAnswer,
      isCorrect: Boolean(isRight),
      explanation: q.explanation || '',
      trick: q.trick || ''
    };
  });

  const maxMarks = session.questions.reduce((acc, q) => acc + (Number(q.positiveMarks) || 1), 0);
  const netMarks = Math.max(0, posMarks - negMarks);
  const attempted = correct + wrong;
  const accuracy = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;

  const result = {
    title: session.title,
    exam: session.exam,
    subject: session.subject,
    totalQuestions: session.questions.length,
    correct,
    wrong,
    skipped,
    attempted,
    accuracy,
    posMarks: Number(posMarks.toFixed(2)),
    negMarks: Number(negMarks.toFixed(2)),
    netMarks: Number(netMarks.toFixed(2)),
    maxMarks: Number(maxMarks.toFixed(2)),
    timeTakenSec: Math.max(0, Math.round(Number(timeTakenSec) || 0)),
    sections: Array.from(sectionStats.values()).map(s => ({ ...s, netMarks: Number(Math.max(0, s.netMarks).toFixed(2)) })),
    detailed
  };

  session.submittedResult = result;
  return result;
}

function buildCbtHtmlPage(sid) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ExamVault CBT Simulator</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  :root {
    --navy: #1e293b;
    --blue: #2563eb;
    --indigo: #3730a3;
    --bg: #f1f5f9;
    --card: #ffffff;
    --border: #cbd5e1;
    --answered: #16a34a;
    --not-answered: #dc2626;
    --marked: #7c3aed;
    --ans-marked: #2563eb;
    --not-visited: #e2e8f0;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', 'Nirmala UI', Arial, sans-serif; }
  body { background: var(--bg); color: #0f172a; min-height: 100vh; display: flex; flex-direction: column; }

  .topbar {
    background: linear-gradient(90deg, #0f172a 0%, #1e3a8a 100%);
    color: #fff; padding: 10px 16px; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
  }
  .topbar-title { font-weight: 700; font-size: 1rem; }
  .topbar-sub { font-size: 0.78rem; color: #cbd5e1; }
  .topbar-right { display: flex; align-items: center; gap: 10px; }
  .timer-pill {
    background: rgba(255,255,255,0.14); border: 1px solid rgba(255,255,255,0.28);
    padding: 5px 12px; border-radius: 6px; font-weight: 700; font-variant-numeric: tabular-nums; font-size: 0.95rem;
  }
  .timer-warn { background: #dc2626; border-color: #fca5a5; }
  .btn { border: none; border-radius: 6px; padding: 7px 13px; font-weight: 600; font-size: 0.85rem; cursor: pointer; transition: opacity 0.15s; }
  .btn:hover { opacity: 0.9; }
  .btn-calc { background: #334155; color: #fff; border: 1px solid #64748b; }
  .btn-submit { background: #16a34a; color: #fff; }
  .btn-primary { background: #2563eb; color: #fff; }
  .btn-purple { background: #7c3aed; color: #fff; }
  .btn-outline { background: #fff; color: #334155; border: 1px solid #94a3b8; }

  .sections-bar {
    background: #e2e8f0; padding: 7px 16px; display: flex; gap: 8px; overflow-x: auto; border-bottom: 1px solid var(--border);
  }
  .sec-tab {
    background: #fff; border: 1px solid #94a3b8; color: #334155; padding: 5px 12px; border-radius: 5px;
    font-size: 0.82rem; font-weight: 600; cursor: pointer; white-space: nowrap;
  }
  .sec-tab.active { background: #1e3a8a; color: #fff; border-color: #1e3a8a; }

  .main-wrap {
    flex: 1; display: grid; grid-template-columns: 1fr 300px; gap: 12px; padding: 12px 16px; max-width: 1400px; width: 100%; margin: 0 auto;
  }
  @media (max-width: 900px) { .main-wrap { grid-template-columns: 1fr; } }

  .question-pane {
    background: var(--card); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; overflow: hidden;
  }
  .q-head {
    background: #f8fafc; padding: 10px 16px; border-bottom: 1px solid var(--border);
    display: flex; justify-content: space-between; align-items: center; font-size: 0.88rem; font-weight: 700;
  }
  .q-marks { color: #047857; font-size: 0.8rem; }
  .q-body { padding: 16px; flex: 1; overflow-y: auto; }
  .context-box {
    background: #f8fafc; border: 1px solid #cbd5e1; border-left: 4px solid #0284c7;
    padding: 10px 12px; border-radius: 6px; margin-bottom: 12px; font-size: 0.9rem; line-height: 1.5; white-space: pre-line;
  }
  .visual-box { margin-bottom: 12px; overflow-x: auto; }
  .di-table-wrap { border: 1px solid #cbd5e1; border-radius: 6px; overflow: hidden; margin: 6px 0; }
  .di-table-title { background: #eef2ff; padding: 6px 10px; font-weight: 700; font-size: 0.85rem; color: #1e1b4b; }
  .di-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
  .di-table th { background: #f1f5f9; padding: 6px 10px; text-align: left; border-bottom: 1px solid #cbd5e1; }
  .di-table td { padding: 6px 10px; border-bottom: 1px solid #e2e8f0; }

  .q-text { font-size: 1rem; font-weight: 600; line-height: 1.55; margin-bottom: 14px; white-space: pre-line; }
  .options-list { display: flex; flex-direction: column; gap: 9px; }
  .opt-card {
    display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border: 1.5px solid #cbd5e1;
    border-radius: 7px; cursor: pointer; background: #fff; transition: all 0.12s;
  }
  .opt-card:hover { border-color: #3b82f6; background: #eff6ff; }
  .opt-card.selected { border-color: #2563eb; background: #dbeafe; }
  .opt-key {
    width: 24px; height: 24px; border-radius: 50%; border: 1.5px solid #64748b; display: inline-flex;
    align-items: center; justify-content: center; font-weight: 700; font-size: 0.82rem; flex-shrink: 0; background: #fff;
  }
  .opt-card.selected .opt-key { background: #2563eb; color: #fff; border-color: #2563eb; }

  .q-footer {
    background: #f8fafc; padding: 10px 16px; border-top: 1px solid var(--border);
    display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap;
  }
  .q-footer-group { display: flex; gap: 8px; flex-wrap: wrap; }

  .palette-pane {
    background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 12px;
  }
  .legend-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; font-size: 0.76rem; }
  .legend-item { display: flex; align-items: center; gap: 6px; }
  .swatch {
    width: 22px; height: 22px; border-radius: 4px; display: inline-flex; align-items: center; justify-content: center;
    font-weight: 700; font-size: 0.72rem; color: #fff; flex-shrink: 0;
  }
  .sw-ans { background: var(--answered); }
  .sw-not-ans { background: var(--not-answered); }
  .sw-mark { background: var(--marked); border-radius: 50%; }
  .sw-ans-mark { background: var(--ans-marked); border-radius: 50%; }
  .sw-not-vis { background: var(--not-visited); color: #334155; border: 1px solid #94a3b8; }

  .palette-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; max-height: 340px; overflow-y: auto; }
  .pal-btn {
    height: 34px; border-radius: 5px; border: 1px solid #94a3b8; font-weight: 700; font-size: 0.82rem;
    cursor: pointer; background: var(--not-visited); color: #1e293b;
  }
  .pal-btn.current { outline: 2.5px solid #0f172a; outline-offset: 1px; }
  .pal-btn.st-ans { background: var(--answered); color: #fff; border-color: var(--answered); }
  .pal-btn.st-not-ans { background: var(--not-answered); color: #fff; border-color: var(--not-answered); }
  .pal-btn.st-mark { background: var(--marked); color: #fff; border-color: var(--marked); border-radius: 50%; }
  .pal-btn.st-ans-mark { background: var(--ans-marked); color: #fff; border-color: var(--ans-marked); border-radius: 50%; }

  /* Calculator Modal */
  .calc-box {
    position: fixed; right: 20px; top: 65px; width: 250px; background: #1e293b; color: #fff;
    border-radius: 10px; padding: 12px; box-shadow: 0 12px 30px rgba(0,0,0,0.35); z-index: 999; display: none;
  }
  .calc-disp {
    width: 100%; background: #0f172a; color: #4ade80; border: 1px solid #334155; border-radius: 6px;
    padding: 8px; font-size: 1.1rem; text-align: right; margin-bottom: 8px; font-family: monospace;
  }
  .calc-keys { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; }
  .calc-key { background: #334155; color: #fff; border: none; border-radius: 5px; padding: 8px; font-weight: 700; cursor: pointer; }
  .calc-key.op { background: #4f46e5; }
  .calc-key.eq { background: #16a34a; grid-column: span 2; }

  /* Result Screen */
  .result-wrap { max-width: 960px; margin: 20px auto; padding: 16px; width: 100%; }
  .score-card { background: #fff; border: 1px solid var(--border); border-radius: 10px; padding: 20px; margin-bottom: 16px; }
  .score-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin-top: 14px; }
  .stat-tile { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; text-align: center; }
  .stat-val { font-size: 1.35rem; font-weight: 700; color: #1e1b4b; }
  .stat-lbl { font-size: 0.78rem; color: #64748b; font-weight: 600; }
  .rev-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; }
  .badge-ok { background: #dcfce7; color: #166534; padding: 2px 8px; border-radius: 999px; font-size: 0.76rem; font-weight: 700; }
  .badge-bad { background: #fee2e2; color: #991b1b; padding: 2px 8px; border-radius: 999px; font-size: 0.76rem; font-weight: 700; }
  .badge-skip { background: #f1f5f9; color: #475569; padding: 2px 8px; border-radius: 999px; font-size: 0.76rem; font-weight: 700; }
</style>
</head>
<body>
  <div class="topbar">
    <div>
      <div class="topbar-title" id="examTitle">ExamVault CBT Simulator</div>
      <div class="topbar-sub" id="examSub">Loading session...</div>
    </div>
    <div class="topbar-right">
      <div class="timer-pill" id="timerPill">--:--</div>
      <button class="btn btn-calc" onclick="toggleCalc()">Calculator</button>
      <button class="btn btn-submit" id="submitTopBtn" onclick="submitExam(false)">Submit Test</button>
    </div>
  </div>

  <div class="sections-bar" id="sectionsBar"></div>

  <div class="main-wrap" id="examWorkspace">
    <div class="question-pane">
      <div class="q-head">
        <span id="qHeaderNum">Question 1</span>
        <span class="q-marks" id="qMarksInfo">+1.0 / 0.0</span>
      </div>
      <div class="q-body">
        <div id="contextBox" class="context-box" style="display:none;"></div>
        <div id="visualBox" class="visual-box" style="display:none;"></div>
        <div id="qText" class="q-text">Loading question...</div>
        <div id="optionsList" class="options-list"></div>
      </div>
      <div class="q-footer">
        <div class="q-footer-group">
          <button class="btn btn-purple" onclick="markAndNext()">Mark for Review &amp; Next</button>
          <button class="btn btn-outline" onclick="clearResponse()">Clear Response</button>
        </div>
        <div class="q-footer-group">
          <button class="btn btn-outline" onclick="prevQ()">Previous</button>
          <button class="btn btn-primary" onclick="saveAndNext()">Save &amp; Next</button>
        </div>
      </div>
    </div>

    <aside class="palette-pane">
      <div class="legend-grid">
        <div class="legend-item"><span class="swatch sw-ans" id="cntAns">0</span><span>Answered</span></div>
        <div class="legend-item"><span class="swatch sw-not-ans" id="cntNotAns">0</span><span>Not Answered</span></div>
        <div class="legend-item"><span class="swatch sw-mark" id="cntMark">0</span><span>Marked</span></div>
        <div class="legend-item"><span class="swatch sw-ans-mark" id="cntAnsMark">0</span><span>Ans &amp; Marked</span></div>
        <div class="legend-item"><span class="swatch sw-not-vis" id="cntNotVis">0</span><span>Not Visited</span></div>
      </div>
      <div style="font-weight:700;font-size:0.85rem;color:#334155;">Question Palette</div>
      <div class="palette-grid" id="paletteGrid"></div>
    </aside>
  </div>

  <div class="result-wrap" id="resultWrap" style="display:none;"></div>

  <div class="calc-box" id="calcBox">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
      <span style="font-size:0.8rem;font-weight:700;">CBT Calculator</span>
      <button onclick="toggleCalc()" style="background:none;border:none;color:#94a3b8;cursor:pointer;font-weight:700;">✕</button>
    </div>
    <input type="text" class="calc-disp" id="calcDisp" readonly value="" />
    <div class="calc-keys">
      <button class="calc-key" onclick="cPress('7')">7</button><button class="calc-key" onclick="cPress('8')">8</button><button class="calc-key" onclick="cPress('9')">9</button><button class="calc-key op" onclick="cPress('/')">/</button>
      <button class="calc-key" onclick="cPress('4')">4</button><button class="calc-key" onclick="cPress('5')">5</button><button class="calc-key" onclick="cPress('6')">6</button><button class="calc-key op" onclick="cPress('*')">*</button>
      <button class="calc-key" onclick="cPress('1')">1</button><button class="calc-key" onclick="cPress('2')">2</button><button class="calc-key" onclick="cPress('3')">3</button><button class="calc-key op" onclick="cPress('-')">-</button>
      <button class="calc-key" onclick="cPress('0')">0</button><button class="calc-key" onclick="cPress('.')">.</button><button class="calc-key" onclick="cClear()">C</button><button class="calc-key op" onclick="cPress('+')">+</button>
      <button class="calc-key" onclick="cBack()">⌫</button><button class="calc-key op" onclick="cSqrt()">√</button><button class="calc-key eq" onclick="cEval()">=</button>
    </div>
  </div>

<script>
  const SID = ${JSON.stringify(sid)};
  if (window.Telegram && window.Telegram.WebApp) {
    window.Telegram.WebApp.ready();
    window.Telegram.WebApp.expand();
  }

  let sessionData = null;
  let currentIdx = 0;
  let answers = [];
  let visited = [];
  let marked = [];
  let remainingSec = 0;
  let totalSec = 0;
  let timerHandle = null;
  let submitted = false;

  async function init() {
    const res = await fetch('/api/cbt/session?sid=' + encodeURIComponent(SID));
    if (!res.ok) {
      document.getElementById('examSub').textContent = 'Session not found or expired.';
      document.getElementById('qText').textContent = 'This CBT session has expired. Start a new one from Telegram.';
      return;
    }
    sessionData = await res.json();
    if (sessionData.submittedResult) {
      renderResult(sessionData.submittedResult);
      return;
    }
    document.getElementById('examTitle').textContent = sessionData.title;
    document.getElementById('examSub').textContent = sessionData.exam + ' • ' + sessionData.questions.length + ' Questions';

    const n = sessionData.questions.length;
    answers = new Array(n).fill(null);
    visited = new Array(n).fill(false);
    marked = new Array(n).fill(false);
    totalSec = sessionData.durationSeconds;
    remainingSec = totalSec;

    renderSections();
    goToQ(0);
    startTimer();
  }

  function startTimer() {
    updateTimerUI();
    timerHandle = setInterval(() => {
      if (submitted) return;
      remainingSec = Math.max(0, remainingSec - 1);
      updateTimerUI();
      if (remainingSec <= 0) {
        clearInterval(timerHandle);
        submitExam(true);
      }
    }, 1000);
  }

  function updateTimerUI() {
    const m = Math.floor(remainingSec / 60);
    const s = remainingSec % 60;
    const pill = document.getElementById('timerPill');
    pill.textContent = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    if (remainingSec <= 60) pill.classList.add('timer-warn');
  }

  function renderSections() {
    const bar = document.getElementById('sectionsBar');
    bar.innerHTML = '';
    (sessionData.sections || []).forEach(sec => {
      const btn = document.createElement('button');
      btn.className = 'sec-tab';
      btn.textContent = sec.name + ' (' + sec.count + ')';
      btn.onclick = () => goToQ(sec.startIndex);
      bar.appendChild(btn);
    });
  }

  function goToQ(idx) {
    if (!sessionData || idx < 0 || idx >= sessionData.questions.length) return;
    currentIdx = idx;
    visited[idx] = true;
    const q = sessionData.questions[idx];

    document.getElementById('qHeaderNum').textContent = 'Question ' + (idx + 1) + ' of ' + sessionData.questions.length;
    document.getElementById('qMarksInfo').textContent = '+' + (q.positiveMarks || 1) + ' Marks | ' + (q.negativeMarks > 0 ? '-' + q.negativeMarks + ' Neg' : 'No Negative');

    const ctxBox = document.getElementById('contextBox');
    if (q.context) { ctxBox.style.display = 'block'; ctxBox.textContent = q.context; }
    else { ctxBox.style.display = 'none'; }

    const visBox = document.getElementById('visualBox');
    if (q.visualHtml) { visBox.style.display = 'block'; visBox.innerHTML = q.visualHtml; }
    else { visBox.style.display = 'none'; visBox.innerHTML = ''; }

    document.getElementById('qText').textContent = q.question;

    const optsWrap = document.getElementById('optionsList');
    optsWrap.innerHTML = '';
    ['A', 'B', 'C', 'D'].forEach(letter => {
      const card = document.createElement('div');
      card.className = 'opt-card' + (answers[idx] === letter ? ' selected' : '');
      card.onclick = () => { answers[idx] = letter; renderOptionsSelection(); renderPalette(); };
      const badge = document.createElement('span');
      badge.className = 'opt-key';
      badge.textContent = letter;
      const txt = document.createElement('span');
      txt.textContent = q['option' + letter] || '';
      card.appendChild(badge);
      card.appendChild(txt);
      optsWrap.appendChild(card);
    });

    // Active section highlight
    const tabs = document.querySelectorAll('.sec-tab');
    (sessionData.sections || []).forEach((sec, sIdx) => {
      const end = sec.startIndex + sec.count;
      if (tabs[sIdx]) tabs[sIdx].classList.toggle('active', idx >= sec.startIndex && idx < end);
    });

    renderPalette();
  }

  function renderOptionsSelection() {
    const cards = document.querySelectorAll('.opt-card');
    const letters = ['A', 'B', 'C', 'D'];
    cards.forEach((c, i) => c.classList.toggle('selected', answers[currentIdx] === letters[i]));
  }

  function saveAndNext() {
    marked[currentIdx] = false;
    if (currentIdx + 1 < sessionData.questions.length) goToQ(currentIdx + 1);
    else renderPalette();
  }

  function markAndNext() {
    marked[currentIdx] = true;
    if (currentIdx + 1 < sessionData.questions.length) goToQ(currentIdx + 1);
    else renderPalette();
  }

  function clearResponse() {
    answers[currentIdx] = null;
    marked[currentIdx] = false;
    renderOptionsSelection();
    renderPalette();
  }

  function prevQ() {
    if (currentIdx > 0) goToQ(currentIdx - 1);
  }

  function renderPalette() {
    const grid = document.getElementById('paletteGrid');
    grid.innerHTML = '';
    let cAns = 0, cNotAns = 0, cMark = 0, cAnsMark = 0, cNotVis = 0;

    sessionData.questions.forEach((_, i) => {
      const btn = document.createElement('button');
      btn.className = 'pal-btn' + (i === currentIdx ? ' current' : '');
      btn.textContent = i + 1;
      btn.onclick = () => goToQ(i);

      const hasAns = Boolean(answers[i]);
      const isMk = Boolean(marked[i]);
      const isVis = Boolean(visited[i]);

      if (hasAns && isMk) { btn.classList.add('st-ans-mark'); cAnsMark++; }
      else if (isMk) { btn.classList.add('st-mark'); cMark++; }
      else if (hasAns) { btn.classList.add('st-ans'); cAns++; }
      else if (isVis) { btn.classList.add('st-not-ans'); cNotAns++; }
      else { cNotVis++; }

      grid.appendChild(btn);
    });

    document.getElementById('cntAns').textContent = cAns;
    document.getElementById('cntNotAns').textContent = cNotAns;
    document.getElementById('cntMark').textContent = cMark;
    document.getElementById('cntAnsMark').textContent = cAnsMark;
    document.getElementById('cntNotVis').textContent = cNotVis;
  }

  async function submitExam(auto = false) {
    if (submitted) return;
    if (!auto && !confirm('Submit the exam now?')) return;
    submitted = true;
    clearInterval(timerHandle);

    const timeTakenSec = Math.max(0, totalSec - remainingSec);
    const res = await fetch('/api/cbt/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sid: SID, answers, timeTakenSec })
    });
    const result = await res.json();
    renderResult(result);
  }

  function renderResult(r) {
    document.getElementById('examWorkspace').style.display = 'none';
    document.getElementById('sectionsBar').style.display = 'none';
    document.getElementById('submitTopBtn').style.display = 'none';
    const wrap = document.getElementById('resultWrap');
    wrap.style.display = 'block';

    let html = '<div class="score-card">' +
      '<h2>' + r.title + ' — CBT Scorecard</h2>' +
      '<p style="color:#475569;margin-top:4px;">Result synced to your Telegram chat.</p>' +
      '<div class="score-grid">' +
      '<div class="stat-tile"><div class="stat-val">' + r.netMarks + ' / ' + r.maxMarks + '</div><div class="stat-lbl">Net Marks</div></div>' +
      '<div class="stat-tile"><div class="stat-val">' + r.accuracy + '%</div><div class="stat-lbl">Accuracy</div></div>' +
      '<div class="stat-tile"><div class="stat-val" style="color:#16a34a;">' + r.correct + '</div><div class="stat-lbl">Correct</div></div>' +
      '<div class="stat-tile"><div class="stat-val" style="color:#dc2626;">' + r.wrong + '</div><div class="stat-lbl">Wrong</div></div>' +
      '<div class="stat-tile"><div class="stat-val">' + r.skipped + '</div><div class="stat-lbl">Unattempted</div></div>' +
      '<div class="stat-tile"><div class="stat-val">' + Math.floor(r.timeTakenSec / 60) + 'm ' + (r.timeTakenSec % 60) + 's</div><div class="stat-lbl">Time Taken</div></div>' +
      '</div></div>';

    (r.detailed || []).forEach(item => {
      const badge = !item.chosen
        ? '<span class="badge-skip">Skipped</span>'
        : (item.isCorrect ? '<span class="badge-ok">Correct (' + item.chosen + ')</span>' : '<span class="badge-bad">Wrong (You: ' + item.chosen + ' | Key: ' + item.correctAnswer + ')</span>');
      html += '<div class="rev-card">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;"><strong>Q' + item.index + '</strong>' + badge + '</div>' +
        '<div style="font-weight:600;margin-bottom:6px;white-space:pre-line;">' + item.question + '</div>' +
        '<div style="font-size:0.88rem;color:#047857;font-weight:600;">Correct Answer: Option ' + item.correctAnswer + ' — ' + (item['option' + item.correctAnswer] || '') + '</div>' +
        (item.explanation ? '<div style="font-size:0.86rem;color:#334155;margin-top:5px;">' + item.explanation + '</div>' : '') +
        '</div>';
    });

    wrap.innerHTML = html;
  }

  // Simple Calculator
  let calcStr = '';
  function toggleCalc() {
    const b = document.getElementById('calcBox');
    b.style.display = b.style.display === 'block' ? 'none' : 'block';
  }
  function cPress(ch) { calcStr += ch; document.getElementById('calcDisp').value = calcStr; }
  function cClear() { calcStr = ''; document.getElementById('calcDisp').value = ''; }
  function cBack() { calcStr = calcStr.slice(0, -1); document.getElementById('calcDisp').value = calcStr; }
  function cSqrt() {
    try {
      const val = Function('"use strict";return (' + (calcStr || '0') + ')')();
      calcStr = String(Number(Math.sqrt(val).toFixed(6)));
      document.getElementById('calcDisp').value = calcStr;
    } catch (e) { document.getElementById('calcDisp').value = 'Err'; calcStr = ''; }
  }
  function cEval() {
    try {
      if (!/^[0-9+\-*/().\s]+$/.test(calcStr)) throw new Error('bad');
      const val = Function('"use strict";return (' + calcStr + ')')();
      calcStr = String(Number(Number(val).toFixed(6)));
      document.getElementById('calcDisp').value = calcStr;
    } catch (e) { document.getElementById('calcDisp').value = 'Err'; calcStr = ''; }
  }

  init();
</script>
</body>
</html>`;
}

/**
 * Handle /cbt, /api/cbt/session, and /api/cbt/submit HTTP routes.
 * Returns true if the request was handled.
 */
function handleCbtHttpRequest(req, res, { onSubmit } = {}) {
  const urlObj = new URL(req.url, 'http://localhost');

  if (urlObj.pathname === '/cbt') {
    const sid = urlObj.searchParams.get('sid') || '';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(buildCbtHtmlPage(sid));
    return true;
  }

  if (urlObj.pathname === '/api/cbt/session' && req.method === 'GET') {
    const sid = urlObj.searchParams.get('sid') || '';
    const session = getCbtSession(sid);
    if (!session) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Session not found' }));
      return true;
    }

    if (session.submittedResult) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ submittedResult: session.submittedResult }));
      return true;
    }

    const safeQuestions = session.questions.map(q => ({
      question: q.question,
      optionA: q.optionA,
      optionB: q.optionB,
      optionC: q.optionC,
      optionD: q.optionD,
      context: q.context || '',
      visualHtml: renderVisualHtml(q),
      positiveMarks: q.positiveMarks || 1,
      negativeMarks: q.negativeMarks || 0,
      sectionName: q.sectionName || q.subject || session.subject
    }));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      sid: session.sid,
      title: session.title,
      exam: session.exam,
      subject: session.subject,
      durationSeconds: session.durationSeconds,
      sections: session.sections,
      questions: safeQuestions
    }));
    return true;
  }

  if (urlObj.pathname === '/api/cbt/submit' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 2e6) req.destroy();
    });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const session = getCbtSession(parsed.sid);
        if (!session) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Session not found' }));
          return;
        }
        const alreadySubmitted = Boolean(session.submittedResult);
        const result = evaluateCbtSubmission(session, parsed.answers, parsed.timeTakenSec);
        if (!alreadySubmitted && typeof onSubmit === 'function') {
          Promise.resolve(onSubmit(session, result)).catch(e => console.error('[CBT onSubmit Error]:', e.message));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return true;
  }

  return false;
}

module.exports = {
  createCbtSession,
  getCbtSession,
  evaluateCbtSubmission,
  handleCbtHttpRequest
};
