const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');
const PDFDocument = require('pdfkit');

/**
 * Find an installed Chromium/Edge executable for crisp HTML-to-PDF rendering.
 */
function findBrowserExecutable() {
  const candidates = [
    process.env.PDF_BROWSER_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch (e) { }
  }
  return null;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeFilename(name) {
  return String(name || 'ExamVault_Questions')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 70) || 'ExamVault_Questions';
}

/**
 * Format multi-line question text (Statements, Assertion/Reason, Lists) cleanly.
 */
function formatStemHtml(rawText) {
  const text = String(rawText || '').trim().replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  if (!text) return '';

  // Insert clean line breaks before common inline numbered statements if squashed on one line
  const formatted = text
    .replace(/\s+(?=(?:Statement|Conclusion)\s*(?:I{1,3}|IV|[1-4])\s*[:.)])/gi, '\n')
    .replace(/\s+(?=Assertion\s*\(?A\)?\s*[:.]|Reason\s*\(?R\)?\s*[:.])/gi, '\n');

  const lines = formatted.split('\n').map(l => l.trim()).filter(Boolean);
  return lines.map(line => {
    const isSubItem = /^(?:(?:Statement|Conclusion)\s*(?:I{1,3}|IV|[1-4])|Assertion\s*\(?A\)?|Reason\s*\(?R\)?|[1-4]\.|I{1,3}\.|\([ivx1-4]+\))/i.test(line);
    if (isSubItem) {
      return `<div class="stem-line stem-sub">${escapeHtml(line)}</div>`;
    }
    return `<div class="stem-line">${escapeHtml(line)}</div>`;
  }).join('');
}

/**
 * Decide whether 4 options fit cleanly in a 2x2 grid or need a 1-column vertical list.
 */
function shouldUseTwoColumnOptions(q) {
  const opts = [q.optionA, q.optionB, q.optionC, q.optionD].map(o => String(o || '').trim());
  if (opts.some(o => o.includes('\n') || o.length > 34)) {
    return false;
  }
  return true;
}

function getDifficultyBadgeClass(diff) {
  const d = String(diff || 'Medium').toLowerCase();
  if (d.includes('easy')) return 'badge-easy';
  if (d.includes('hard')) return 'badge-hard';
  return 'badge-medium';
}

/**
 * Build a clean, print-ready A4 HTML document with proper alignment & page-break control.
 */
function buildQuestionsHtml({
  title,
  exam,
  subject,
  topic,
  modelUsed,
  questions,
  mode = 'study',
  generatedAt = new Date()
}) {
  const isExamMode = mode === 'exam';
  const safeTitle = escapeHtml(title || topic || `${exam || 'ExamVault'} Question Bank`);
  const safeExam = escapeHtml(exam || 'General');
  const safeSubject = escapeHtml(subject || 'Mixed Subjects');
  const safeTopic = escapeHtml(topic || title || 'Practice Set');
  const safeModel = escapeHtml(modelUsed || 'ExamVault AI');
  const dateStr = new Date(generatedAt).toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric'
  });
  const timeStr = new Date(generatedAt).toLocaleTimeString('en-IN', {
    hour: '2-digit', minute: '2-digit'
  });
  const modeLabel = isExamMode ? 'Practice Question Paper' : 'Study Guide (With Solutions)';

  // Group context indices so shared passages show range (e.g. Questions 1-5) once instead of repeating 5x
  const contextRanges = new Map();
  let i = 0;
  while (i < questions.length) {
    const ctx = String(questions[i].context || '').trim();
    if (ctx) {
      let j = i;
      while (j + 1 < questions.length && String(questions[j + 1].context || '').trim() === ctx) {
        j++;
      }
      contextRanges.set(i, { start: i + 1, end: j + 1, text: ctx });
      i = j + 1;
    } else {
      i++;
    }
  }

  let lastSection = null;
  const questionBlocksHtml = questions.map((q, idx) => {
    const qNum = idx + 1;
    let prefixHtml = '';

    // Section divider when Mock/PYQ section changes
    const secName = q.sectionName || (q.subject && q.subject !== subject ? q.subject : null);
    if (secName && secName !== lastSection) {
      lastSection = secName;
      prefixHtml += `
        <div class="section-banner">
          <span class="section-dot"></span>
          <span>Section: ${escapeHtml(secName)}</span>
        </div>`;
    }

    // Shared context / passage card (rendered once per group)
    if (contextRanges.has(idx)) {
      const range = contextRanges.get(idx);
      const label = range.start === range.end
        ? `Directions / Passage (Question ${range.start})`
        : `Directions / Common Passage (Questions ${range.start}–${range.end})`;
      prefixHtml += `
        <div class="context-card">
          <div class="context-title">${escapeHtml(label)}</div>
          <div class="context-body">${formatStemHtml(range.text)}</div>
        </div>`;
    }

    const useGrid = shouldUseTwoColumnOptions(q);
    const optionsList = [
      { key: 'A', text: q.optionA },
      { key: 'B', text: q.optionB },
      { key: 'C', text: q.optionC },
      { key: 'D', text: q.optionD }
    ];

    const correctKey = String(q.correctAnswer || '').trim().toUpperCase();

    const optionsHtml = optionsList.map(opt => {
      const isCorrect = !isExamMode && opt.key === correctKey;
      return `
        <div class="option-item ${isCorrect ? 'option-correct' : ''}">
          <span class="option-badge ${isCorrect ? 'option-badge-correct' : ''}">${opt.key}</span>
          <span class="option-text">${escapeHtml(opt.text)}</span>
          ${isCorrect ? '<span class="option-check">✓</span>' : ''}
        </div>`;
    }).join('');

    const diffLabel = escapeHtml(q.difficulty || 'Medium');
    const diffClass = getDifficultyBadgeClass(q.difficulty);
    const pyqBadge = q.pyqTag ? `<span class="meta-pill pill-pyq">${escapeHtml(q.pyqTag)}</span>` : '';

    let solutionHtml = '';
    if (!isExamMode) {
      const expText = String(q.explanation || '').trim();
      const trickText = String(q.trick || '').trim();
      solutionHtml = `
        <div class="solution-box">
          <div class="solution-header">
            <span class="answer-pill">Correct Answer: Option ${escapeHtml(correctKey)}</span>
          </div>
          ${expText ? `<div class="solution-exp">${formatStemHtml(expText)}</div>` : ''}
          ${trickText ? `<div class="solution-trick"><strong>Shortcut / Tip:</strong> ${escapeHtml(trickText)}</div>` : ''}
        </div>`;
    }

    if (prefixHtml) {
      const ctxLen = contextRanges.has(idx) ? contextRanges.get(idx).text.length : 0;
      const wrapClass = ctxLen <= 600 ? 'lead-group' : 'lead-group-flow';
      return `<div class="${wrapClass}">${prefixHtml}
      <article class="question-card">
        <div class="q-top">
          <div class="q-left">
            <span class="q-num">Q${qNum}</span>
          </div>
          <div class="q-tags">
            ${pyqBadge}
            <span class="meta-pill ${diffClass}">${diffLabel}</span>
          </div>
        </div>
        <div class="q-stem">${formatStemHtml(q.question)}</div>
        <div class="options-wrap ${useGrid ? 'options-grid' : 'options-stack'}">
          ${optionsHtml}
        </div>
        ${solutionHtml}
      </article></div>`;
    }

    return `
      <article class="question-card">
        <div class="q-top">
          <div class="q-left">
            <span class="q-num">Q${qNum}</span>
          </div>
          <div class="q-tags">
            ${pyqBadge}
            <span class="meta-pill ${diffClass}">${diffLabel}</span>
          </div>
        </div>
        <div class="q-stem">${formatStemHtml(q.question)}</div>
        <div class="options-wrap ${useGrid ? 'options-grid' : 'options-stack'}">
          ${optionsHtml}
        </div>
        ${solutionHtml}
      </article>`;
  }).join('');

  // Compact Answer Key Matrix (always included at end in Exam Mode; also handy summary in Study Mode)
  const answerCells = questions.map((q, idx) => {
    const ans = escapeHtml(String(q.correctAnswer || 'A').trim().toUpperCase());
    return `<div class="key-cell"><span class="key-q">Q${idx + 1}</span><span class="key-a">${ans}</span></div>`;
  }).join('');

  const answerKeySection = `
    <section class="answer-key-section ${isExamMode ? 'page-break' : ''}">
      <div class="section-heading">
        <h2>Answer Key</h2>
        <span class="section-sub">${questions.length} Questions</span>
      </div>
      <div class="key-grid">
        ${answerCells}
      </div>
    </section>`;

  // Detailed Solutions at the end for Practice / Exam Mode
  const detailedSolutionsSection = isExamMode ? `
    <section class="detailed-solutions">
      <div class="section-heading">
        <h2>Detailed Solutions &amp; Explanations</h2>
        <span class="section-sub">${safeTitle}</span>
      </div>
      ${questions.map((q, idx) => {
        const correctKey = escapeHtml(String(q.correctAnswer || 'A').trim().toUpperCase());
        const correctText = escapeHtml(q['option' + correctKey] || '');
        const expText = String(q.explanation || '').trim();
        const trickText = String(q.trick || '').trim();
        return `
          <div class="sol-row">
            <div class="sol-row-head">
              <span class="sol-qnum">Q${idx + 1}</span>
              <span class="answer-pill">Answer: ${correctKey}${correctText ? ` — ${correctText}` : ''}</span>
            </div>
            ${expText ? `<div class="sol-row-body">${formatStemHtml(expText)}</div>` : '<div class="sol-row-body muted">No explanation provided.</div>'}
            ${trickText ? `<div class="solution-trick"><strong>Shortcut / Tip:</strong> ${escapeHtml(trickText)}</div>` : ''}
          </div>`;
      }).join('')}
    </section>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${safeTitle}</title>
<style>
  @page {
    size: A4;
    margin: 14mm 13mm 16mm 13mm;
    @bottom-left {
      content: "ExamVault • ${safeExam.replace(/"/g, '')} • ${safeSubject.replace(/"/g, '')}";
      font-family: 'Segoe UI', 'Nirmala UI', Arial, sans-serif;
      font-size: 8.5pt;
      color: #64748b;
    }
    @bottom-right {
      content: "Page " counter(page) " of " counter(pages);
      font-family: 'Segoe UI', 'Nirmala UI', Arial, sans-serif;
      font-size: 8.5pt;
      font-weight: 600;
      color: #475569;
    }
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }

  body {
    font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans', Arial, sans-serif;
    font-size: 10pt;
    line-height: 1.5;
    color: #0f172a;
    background: #ffffff;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  /* Title / Cover Banner */
  .doc-header {
    border: 1.5px solid #c7d2fe;
    border-radius: 10px;
    overflow: hidden;
    margin-bottom: 14px;
    background: #ffffff;
    break-inside: avoid;
  }

  .doc-banner {
    background: linear-gradient(135deg, #1e1b4b 0%, #3730a3 55%, #4f46e5 100%);
    color: #ffffff;
    padding: 14px 18px;
  }

  .brand-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 8pt;
    letter-spacing: 0.9px;
    text-transform: uppercase;
    color: #c7d2fe;
    font-weight: 700;
    margin-bottom: 5px;
  }

  .mode-chip {
    background: rgba(255, 255, 255, 0.16);
    border: 1px solid rgba(255, 255, 255, 0.28);
    color: #ffffff;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 7.5pt;
    letter-spacing: 0.4px;
  }

  .doc-title {
    font-size: 15.5pt;
    font-weight: 700;
    line-height: 1.25;
    color: #ffffff;
  }

  .meta-bar {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    background: #f8fafc;
    border-top: 1px solid #e2e8f0;
  }

  .meta-cell {
    padding: 8px 12px;
    border-right: 1px solid #e2e8f0;
  }

  .meta-cell:last-child {
    border-right: none;
  }

  .meta-label {
    font-size: 7.2pt;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: #64748b;
    font-weight: 600;
    margin-bottom: 1px;
  }

  .meta-value {
    font-size: 9pt;
    font-weight: 600;
    color: #1e293b;
    word-break: break-word;
  }

  /* Section Banner */
  .lead-group {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .section-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    background: #eef2ff;
    border-left: 4px solid #4338ca;
    color: #1e1b4b;
    font-weight: 700;
    font-size: 10.5pt;
    padding: 7px 12px;
    border-radius: 0 6px 6px 0;
    margin: 14px 0 10px 0;
  }

  .section-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #4338ca;
    flex-shrink: 0;
  }

  /* Context / Directions Card */
  .context-card {
    background: #f8fafc;
    border: 1px solid #cbd5e1;
    border-left: 4px solid #0284c7;
    border-radius: 6px;
    padding: 10px 12px;
    margin: 10px 0;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .context-title {
    font-size: 8.5pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    color: #0369a1;
    margin-bottom: 5px;
  }

  .context-body {
    font-size: 9.3pt;
    color: #1e293b;
    line-height: 1.48;
  }

  /* Question Card */
  .question-card {
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    padding: 11px 13px;
    margin-bottom: 11px;
    background: #ffffff;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .q-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 6px;
  }

  .q-num {
    display: inline-block;
    background: #312e81;
    color: #ffffff;
    font-size: 8.5pt;
    font-weight: 700;
    padding: 2px 9px;
    border-radius: 5px;
    letter-spacing: 0.3px;
  }

  .q-tags {
    display: flex;
    gap: 6px;
    align-items: center;
  }

  .meta-pill {
    display: inline-block;
    font-size: 7.5pt;
    font-weight: 600;
    padding: 1.5px 7px;
    border-radius: 999px;
    border: 1px solid transparent;
  }

  .badge-easy {
    background: #ecfdf5;
    color: #047857;
    border-color: #a7f3d0;
  }

  .badge-medium {
    background: #fffbeb;
    color: #b45309;
    border-color: #fde68a;
  }

  .badge-hard {
    background: #fef2f2;
    color: #b91c1c;
    border-color: #fecaca;
  }

  .pill-pyq {
    background: #eff6ff;
    color: #1d4ed8;
    border-color: #bfdbfe;
  }

  .q-stem {
    font-size: 10pt;
    font-weight: 600;
    color: #0f172a;
    margin-bottom: 9px;
    line-height: 1.48;
  }

  .stem-line + .stem-line {
    margin-top: 3px;
  }

  .stem-sub {
    padding-left: 10px;
    font-weight: 500;
    color: #1e293b;
  }

  /* Options Alignment */
  .options-wrap {
    width: 100%;
  }

  .options-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px 10px;
  }

  .options-stack {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .option-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 5.5px 8px;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    background: #f8fafc;
    font-size: 9.4pt;
    line-height: 1.4;
  }

  .option-correct {
    background: #ecfdf5;
    border-color: #34d399;
    color: #064e3b;
  }

  .option-badge {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #ffffff;
    border: 1.2px solid #94a3b8;
    color: #334155;
    font-size: 8.2pt;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 1px;
  }

  .option-badge-correct {
    background: #059669;
    border-color: #059669;
    color: #ffffff;
  }

  .option-text {
    flex: 1;
    word-break: break-word;
  }

  .option-check {
    color: #059669;
    font-weight: 700;
    font-size: 9.5pt;
    flex-shrink: 0;
  }

  /* Solution & Trick Box */
  .solution-box {
    margin-top: 9px;
    padding: 8px 10px;
    background: #f8fafc;
    border: 1px solid #cbd5e1;
    border-left: 3.5px solid #059669;
    border-radius: 5px;
  }

  .solution-header {
    margin-bottom: 4px;
  }

  .answer-pill {
    display: inline-block;
    background: #d1fae5;
    color: #065f46;
    font-size: 8.3pt;
    font-weight: 700;
    padding: 1.5px 8px;
    border-radius: 4px;
  }

  .solution-exp {
    font-size: 9pt;
    color: #334155;
    line-height: 1.45;
  }

  .solution-trick {
    margin-top: 5px;
    padding: 4px 8px;
    background: #fffbeb;
    border: 1px solid #fde68a;
    border-radius: 4px;
    font-size: 8.6pt;
    color: #92400e;
  }

  /* Answer Key & Detailed Solutions */
  .page-break {
    page-break-before: always;
    break-before: page;
  }

  .answer-key-section,
  .detailed-solutions {
    margin-top: 16px;
  }

  .section-heading {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    border-bottom: 2px solid #312e81;
    padding-bottom: 5px;
    margin-bottom: 10px;
    break-after: avoid;
  }

  .section-heading h2 {
    font-size: 12.5pt;
    font-weight: 700;
    color: #1e1b4b;
  }

  .section-sub {
    font-size: 8.5pt;
    color: #64748b;
    font-weight: 600;
  }

  .key-grid {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 5px;
    margin-bottom: 16px;
  }

  .key-cell {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 5px 9px;
    border: 1px solid #cbd5e1;
    border-radius: 5px;
    background: #f8fafc;
    font-size: 8.8pt;
  }

  .key-q {
    font-weight: 600;
    color: #475569;
  }

  .key-a {
    font-weight: 700;
    color: #1e1b4b;
    background: #e0e7ff;
    padding: 1px 6px;
    border-radius: 4px;
  }

  .sol-row {
    border: 1px solid #e2e8f0;
    border-radius: 7px;
    padding: 9px 11px;
    margin-bottom: 8px;
    background: #ffffff;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .sol-row-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 5px;
  }

  .sol-qnum {
    background: #312e81;
    color: #ffffff;
    font-size: 8.2pt;
    font-weight: 700;
    padding: 1.5px 7px;
    border-radius: 4px;
  }

  .sol-row-body {
    font-size: 9pt;
    color: #334155;
    line-height: 1.45;
  }

  .muted {
    color: #94a3b8;
    font-style: italic;
  }

  .doc-footer-note {
    margin-top: 14px;
    padding-top: 8px;
    border-top: 1px dashed #cbd5e1;
    font-size: 8pt;
    color: #64748b;
    text-align: center;
  }
</style>
</head>
<body>
  <header class="doc-header">
    <div class="doc-banner">
      <div class="brand-row">
        <span>ExamVault AI • Generated Question Set</span>
        <span class="mode-chip">${escapeHtml(modeLabel)}</span>
      </div>
      <div class="doc-title">${safeTitle}</div>
    </div>
    <div class="meta-bar">
      <div class="meta-cell">
        <div class="meta-label">Exam</div>
        <div class="meta-value">${safeExam}</div>
      </div>
      <div class="meta-cell">
        <div class="meta-label">Subject / Topic</div>
        <div class="meta-value">${safeSubject} • ${safeTopic}</div>
      </div>
      <div class="meta-cell">
        <div class="meta-label">Questions</div>
        <div class="meta-value">${questions.length} MCQs</div>
      </div>
      <div class="meta-cell">
        <div class="meta-label">Generated</div>
        <div class="meta-value">${escapeHtml(dateStr)} (${escapeHtml(timeStr)})</div>
      </div>
    </div>
  </header>

  <main>
    ${questionBlocksHtml}
    ${answerKeySection}
    ${detailedSolutionsSection}
  </main>

  <div class="doc-footer-note">
    Generated by ExamVault Bot (${safeModel}) • ${escapeHtml(dateStr)}
  </div>
</body>
</html>`;
}

/**
 * Render HTML file to PDF using Edge/Chrome headless (--print-to-pdf).
 */
function renderHtmlWithBrowser(browserPath, htmlPath, pdfPath) {
  return new Promise((resolve, reject) => {
    const fileUrl = pathToFileURL(htmlPath).href;
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-pdf-header-footer',
      `--print-to-pdf=${pdfPath}`,
      fileUrl
    ];

    execFile(browserPath, args, { timeout: 45000 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(`Browser PDF render failed: ${err.message} ${stderr || ''}`.trim()));
      }
      if (!fs.existsSync(pdfPath) || fs.statSync(pdfPath).size === 0) {
        return reject(new Error('Browser PDF render produced an empty file.'));
      }
      resolve(pdfPath);
    });
  });
}

/**
 * Cross-platform fallback PDF renderer using PDFKit (when no Chromium/Edge binary is installed).
 */
function buildPdfWithPdfKit(options, pdfPath) {
  return new Promise((resolve, reject) => {
    const {
      title,
      exam,
      subject,
      topic,
      modelUsed,
      questions,
      mode = 'study',
      generatedAt = new Date()
    } = options;
    const isExamMode = mode === 'exam';

    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 42, bottom: 48, left: 42, right: 42 },
      bufferPages: true
    });

    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);

    // Register a Unicode TTF font if available on Windows/Linux for cleaner symbol support
    const fontCandidates = [
      'C:\\Windows\\Fonts\\segoeui.ttf',
      'C:\\Windows\\Fonts\\arial.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
    ];
    const boldCandidates = [
      'C:\\Windows\\Fonts\\segoeuib.ttf',
      'C:\\Windows\\Fonts\\arialbd.ttf',
      '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
    ];
    let regularFont = 'Helvetica';
    let boldFont = 'Helvetica-Bold';
    for (const f of fontCandidates) {
      if (fs.existsSync(f)) {
        doc.registerFont('CustomRegular', f);
        regularFont = 'CustomRegular';
        break;
      }
    }
    for (const f of boldCandidates) {
      if (fs.existsSync(f)) {
        doc.registerFont('CustomBold', f);
        boldFont = 'CustomBold';
        break;
      }
    }

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const leftX = doc.page.margins.left;

    // Header Banner
    const headerTop = doc.y;
    doc.save();
    doc.roundedRect(leftX, headerTop, pageWidth, 68, 6).fill('#312e81');
    doc.fillColor('#c7d2fe').font(boldFont).fontSize(8.5)
      .text(`EXAMVAULT AI  •  ${isExamMode ? 'PRACTICE QUESTION PAPER' : 'STUDY GUIDE (WITH SOLUTIONS)'}`, leftX + 14, headerTop + 11, { width: pageWidth - 28 });
    doc.fillColor('#ffffff').font(boldFont).fontSize(15)
      .text(String(title || topic || 'Question Set'), leftX + 14, headerTop + 26, { width: pageWidth - 28 });
    doc.restore();

    doc.y = headerTop + 74;
    const dateStr = new Date(generatedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    doc.roundedRect(leftX, doc.y, pageWidth, 24, 4).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.fillColor('#334155').font(regularFont).fontSize(8.5)
      .text(
        `Exam: ${exam || 'General'}   |   Subject: ${subject || 'Mixed'}   |   Questions: ${questions.length}   |   Date: ${dateStr}`,
        leftX + 10, doc.y + 7, { width: pageWidth - 20 }
      );
    doc.y += 34;

    const ensureSpace = (needed = 110) => {
      if (doc.y + needed > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
      }
    };

    let lastCtx = null;
    questions.forEach((q, idx) => {
      ensureSpace(120);

      const ctx = String(q.context || '').trim();
      if (ctx && ctx !== lastCtx) {
        lastCtx = ctx;
        doc.font(boldFont).fontSize(8.5).fillColor('#0369a1').text('Directions / Passage:', leftX, doc.y);
        doc.font(regularFont).fontSize(9).fillColor('#1e293b').text(ctx, leftX + 6, doc.y + 2, { width: pageWidth - 12 });
        doc.moveDown(0.5);
        ensureSpace(95);
      } else if (!ctx) {
        lastCtx = null;
      }

      // Question title row
      const qNumText = `Q${idx + 1}.`;
      doc.font(boldFont).fontSize(10).fillColor('#1e1b4b').text(qNumText, leftX, doc.y, { continued: true });
      doc.font(boldFont).fontSize(10).fillColor('#0f172a').text(` ${String(q.question || '').trim()}`, { width: pageWidth });
      doc.moveDown(0.35);

      const opts = [
        ['A', q.optionA],
        ['B', q.optionB],
        ['C', q.optionC],
        ['D', q.optionD]
      ];
      const correctKey = String(q.correctAnswer || '').trim().toUpperCase();

      opts.forEach(([letter, val]) => {
        ensureSpace(22);
        const isCorrect = !isExamMode && letter === correctKey;
        doc.font(isCorrect ? boldFont : regularFont)
          .fontSize(9.5)
          .fillColor(isCorrect ? '#047857' : '#1e293b')
          .text(`    ${letter})  ${String(val || '').trim()}${isCorrect ? '  ✓' : ''}`, leftX, doc.y, { width: pageWidth - 10 });
        doc.moveDown(0.18);
      });

      if (!isExamMode) {
        ensureSpace(45);
        doc.moveDown(0.2);
        doc.font(boldFont).fontSize(8.8).fillColor('#047857')
          .text(`    Answer: Option ${correctKey}`, leftX, doc.y);
        if (q.explanation) {
          doc.font(regularFont).fontSize(8.8).fillColor('#334155')
            .text(`    Explanation: ${String(q.explanation).trim()}`, leftX, doc.y + 1, { width: pageWidth - 10 });
        }
        if (q.trick) {
          doc.font(regularFont).fontSize(8.5).fillColor('#92400e')
            .text(`    Shortcut: ${String(q.trick).trim()}`, leftX, doc.y + 1, { width: pageWidth - 10 });
        }
      }

      doc.moveDown(0.45);
      doc.strokeColor('#e2e8f0').lineWidth(0.6)
        .moveTo(leftX, doc.y).lineTo(leftX + pageWidth, doc.y).stroke();
      doc.moveDown(0.55);
    });

    // Answer Key Page
    doc.addPage();
    doc.font(boldFont).fontSize(13).fillColor('#1e1b4b').text('Answer Key', leftX, doc.y);
    doc.moveDown(0.5);

    const cols = 5;
    const colWidth = pageWidth / cols;
    questions.forEach((q, idx) => {
      const col = idx % cols;
      if (col === 0) ensureSpace(24);
      const rowY = doc.y;
      const cellX = leftX + col * colWidth;
      doc.roundedRect(cellX + 2, rowY, colWidth - 6, 18, 3).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.font(boldFont).fontSize(8.5).fillColor('#1e1b4b')
        .text(`Q${idx + 1}: ${String(q.correctAnswer || 'A').trim().toUpperCase()}`, cellX + 8, rowY + 4, { width: colWidth - 16 });
      if (col === cols - 1 || idx === questions.length - 1) {
        doc.y = rowY + 23;
      }
    });

    if (isExamMode) {
      doc.moveDown(0.8);
      doc.font(boldFont).fontSize(13).fillColor('#1e1b4b').text('Detailed Solutions & Explanations', leftX, doc.y);
      doc.moveDown(0.5);
      questions.forEach((q, idx) => {
        ensureSpace(55);
        const correctKey = String(q.correctAnswer || 'A').trim().toUpperCase();
        doc.font(boldFont).fontSize(9.5).fillColor('#1e1b4b')
          .text(`Q${idx + 1}. Answer: ${correctKey}`, leftX, doc.y);
        if (q.explanation) {
          doc.font(regularFont).fontSize(9).fillColor('#334155')
            .text(String(q.explanation).trim(), leftX + 12, doc.y + 2, { width: pageWidth - 12 });
        }
        if (q.trick) {
          doc.font(regularFont).fontSize(8.5).fillColor('#92400e')
            .text(`Shortcut: ${String(q.trick).trim()}`, leftX + 12, doc.y + 2, { width: pageWidth - 12 });
        }
        doc.moveDown(0.5);
      });
    }

    // Page footers
    const range = doc.bufferedPageRange();
    for (let p = 0; p < range.count; p++) {
      doc.switchToPage(p);
      doc.font(regularFont).fontSize(8).fillColor('#64748b').text(
        `ExamVault (${modelUsed || 'AI'})  •  Page ${p + 1} of ${range.count}`,
        leftX,
        doc.page.height - 30,
        { width: pageWidth, align: 'center' }
      );
    }

    doc.end();
    stream.on('finish', () => resolve(pdfPath));
    stream.on('error', reject);
  });
}

/**
 * Generate a polished, well-aligned PDF file from generated questions.
 * Returns { pdfPath, fileName, engine, cleanup }
 */
async function generateQuestionsPDF(options) {
  const {
    title,
    exam,
    subject,
    topic,
    questions = [],
    mode = 'study'
  } = options || {};

  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error('No questions available to export to PDF.');
  }

  const stamp = Date.now();
  const baseName = sanitizeFilename(`${exam || 'ExamVault'}_${topic || title || subject || 'Questions'}_${mode === 'exam' ? 'Paper' : 'StudyGuide'}`);
  const tempDir = path.join(os.tmpdir(), 'examvault_pdfs');
  fs.mkdirSync(tempDir, { recursive: true });

  const htmlPath = path.join(tempDir, `${baseName}_${stamp}.html`);
  const pdfPath = path.join(tempDir, `${baseName}_${stamp}.pdf`);
  const fileName = `${baseName}.pdf`;

  const browserPath = findBrowserExecutable();
  let engine = 'pdfkit';

  if (browserPath) {
    try {
      const html = buildQuestionsHtml(options);
      fs.writeFileSync(htmlPath, html, 'utf8');
      await renderHtmlWithBrowser(browserPath, htmlPath, pdfPath);
      engine = path.basename(browserPath);
    } catch (browserErr) {
      console.warn('[PDF Exporter] Browser render failed, falling back to PDFKit:', browserErr.message);
      await buildPdfWithPdfKit(options, pdfPath);
      engine = 'pdfkit-fallback';
    }
  } else {
    await buildPdfWithPdfKit(options, pdfPath);
  }

  const cleanup = () => {
    try { if (fs.existsSync(htmlPath)) fs.unlinkSync(htmlPath); } catch (e) { }
    try { if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath); } catch (e) { }
  };

  return { pdfPath, fileName, engine, cleanup };
}

module.exports = {
  generateQuestionsPDF,
  buildQuestionsHtml,
  findBrowserExecutable,
  buildPdfWithPdfKit
};
