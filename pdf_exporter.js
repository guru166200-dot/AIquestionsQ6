const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');
const PDFDocument = require('pdfkit');
const { renderVisualHtml, getQuantsFormulaSheet } = require('./svg_visuals');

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

function escapeCssString(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ');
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
 * Format explanation lines cleanly, separating ✅ / ❌ reasoning clauses onto aligned rows.
 */
function formatExplanationHtml(rawExp) {
  const text = String(rawExp || '').trim().replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  if (!text) return '';

  // Split inline "✅ Correct: ... ❌ A wrong: ..." blocks onto clean separate lines
  const normalized = text
    .replace(/\s+(?=[✅❌])/g, '\n')
    .replace(/\n+/g, '\n');

  const lines = normalized.split('\n').map(l => l.trim()).filter(Boolean);
  return lines.map(line => {
    if (line.startsWith('✅')) {
      return `<div class="exp-line exp-right"><span class="exp-mark exp-mark-ok">✓</span><span>${escapeHtml(line.replace(/^✅\s*/, ''))}</span></div>`;
    }
    if (line.startsWith('❌')) {
      return `<div class="exp-line exp-wrong"><span class="exp-mark exp-mark-no">×</span><span>${escapeHtml(line.replace(/^❌\s*/, ''))}</span></div>`;
    }
    return `<div class="exp-line">${escapeHtml(line)}</div>`;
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

function renderFormulaSectionHtml(sec, compact = false) {
  const accent = sec.accent || '#4338ca';
  const bgTint = sec.bgTint || '#eef2ff';
  const showVisual = !compact && sec.conceptSvg;
  return `
    <div class="formula-sec">
      <div class="formula-sec-title" style="border-left-color:${accent};background:${bgTint};">
        <span class="formula-sec-num" style="background:${accent};">${escapeHtml(sec.num || '01')}</span>
        <span>${escapeHtml(sec.title)}</span>
      </div>
      ${sec.conceptSummary ? `<div class="formula-sec-summary">${escapeHtml(sec.conceptSummary)}</div>` : ''}
      ${showVisual ? `<div class="formula-sec-visual">${sec.conceptSvg}</div>` : ''}
      <div class="formula-grid">
        ${sec.items.map(it => {
          const lines = Array.isArray(it.formulas) ? it.formulas : [it.formula].filter(Boolean);
          return `
            <div class="formula-card">
              <div class="formula-card-top">
                <div class="formula-name">${escapeHtml(it.name)}</div>
                ${it.concept ? `<div class="formula-concept"><b>Idea:</b> ${escapeHtml(it.concept)}</div>` : ''}
                <div class="formula-eq-list">
                  ${lines.map(line => `<div class="formula-eq-line">${escapeHtml(line)}</div>`).join('')}
                </div>
                ${!compact && it.vars ? `<div class="formula-vars"><b>Where:</b> ${escapeHtml(it.vars)}</div>` : ''}
              </div>
              <div class="formula-card-foot">
                ${it.example ? `<div class="formula-example"><b>Ex:</b> ${escapeHtml(it.example)}</div>` : ''}
                ${it.tip ? `<div class="formula-tip"><b>Tip:</b> ${escapeHtml(it.tip)}</div>` : ''}
              </div>
            </div>`;
        }).join('')}
      </div>
    </div>`;
}

function renderArithmeticRefTableHtml(quickTables) {
  const t = quickTables && quickTables.arithmetic;
  if (!t) return '';
  return `
    <div class="ref-table-card">
      <div class="ref-table-head">${escapeHtml(t.title)}</div>
      <table class="ref-table">
        <thead><tr>${t.headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
        <tbody>${t.rows.map(r => `<tr>${r.map((c, idx) => `<td class="${idx % 2 === 0 ? 'ref-key' : 'ref-val'}">${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
    </div>`;
}

function renderAdvanceRefTableHtml(quickTables) {
  const t = quickTables && quickTables.advance;
  if (!t) return '';
  return `
    <div class="ref-table-card">
      <div class="ref-table-head">${escapeHtml(t.title)}</div>
      <table class="ref-table">
        <thead><tr>${t.headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
        <tbody>${t.rows.map(r => `<tr>${r.map((c, idx) => `<td class="${idx === 0 ? 'ref-key' : 'ref-val'}">${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
      ${Array.isArray(t.triplets) ? `<div class="triplets-strip"><b>Must-Know Pythagorean Triplets:</b> ${t.triplets.map(tr => `<span class="triplet-pill">${escapeHtml(tr)}</span>`).join('')}</div>` : ''}
    </div>`;
}

function buildFormulaSheetHtml(topic, exam, titleOverride = null, isStandalone = false) {
  const sheet = getQuantsFormulaSheet(topic, exam);
  const compact = !isStandalone;

  if (sheet.isFullMaster) {
    if (isStandalone) {
      const p1 = sheet.sections.slice(0, 2);
      const p2 = sheet.sections.slice(2, 4);
      const p3 = sheet.sections.slice(4, 6);
      return `
        <section class="formula-sheet-wrap">
          <div class="part-bar"><span>Part I: Percentage, Ratio &amp; Commercial Maths</span><span class="part-sub">Sections 01–02 &bull; Visual Concept Cards &amp; Examples</span></div>
          ${p1.map(s => renderFormulaSectionHtml(s, false)).join('')}

          <div class="page-break"></div>
          <div class="part-bar"><span>Part II: Time, Speed, Boats &amp; Mensuration</span><span class="part-sub">Sections 03–04 &bull; Quick Reference Tables</span></div>
          ${p2.map(s => renderFormulaSectionHtml(s, false)).join('')}
          ${renderArithmeticRefTableHtml(sheet.quickTables)}

          <div class="page-break"></div>
          <div class="part-bar"><span>Part III: Geometry, Trigonometry, Algebra &amp; Number System</span><span class="part-sub">Sections 05–06 &bull; Trig &amp; Triplets</span></div>
          ${p3.map(s => renderFormulaSectionHtml(s, false)).join('')}
          ${renderAdvanceRefTableHtml(sheet.quickTables)}
        </section>`;
    }

    const arithSecs = sheet.sections.filter(s => s.group === 'arithmetic');
    const advSecs = sheet.sections.filter(s => s.group !== 'arithmetic');
    return `
      <section class="formula-sheet-wrap">
        <div class="section-heading"><h2>${escapeHtml(titleOverride || sheet.title)}</h2><span class="section-sub">Part I: Arithmetic &amp; Commercial Maths</span></div>
        ${arithSecs.map(s => renderFormulaSectionHtml(s, true)).join('')}
        ${renderArithmeticRefTableHtml(sheet.quickTables)}

        <div class="page-break"></div>
        <div class="section-heading"><h2>${escapeHtml(titleOverride || sheet.title)}</h2><span class="section-sub">Part II: Advance Maths, Geometry &amp; Number System</span></div>
        ${advSecs.map(s => renderFormulaSectionHtml(s, true)).join('')}
        ${renderAdvanceRefTableHtml(sheet.quickTables)}
      </section>`;
  }

  const hasArith = sheet.sections.some(s => s.group === 'arithmetic');
  const hasAdv = sheet.sections.some(s => s.group !== 'arithmetic');
  const refHtml = isStandalone
    ? `${hasArith ? renderArithmeticRefTableHtml(sheet.quickTables) : ''}${hasAdv ? renderAdvanceRefTableHtml(sheet.quickTables) : ''}`
    : '';

  const subBar = isStandalone
    ? `<div class="part-bar"><span>Concept Breakdown &amp; Key Formulas</span><span class="part-sub">Visual Guide, Formulas, Solved Examples &amp; Shortcuts</span></div>`
    : `<div class="section-heading">
        <h2>${escapeHtml(titleOverride || sheet.title)}</h2>
        <span class="section-sub">Concept Guide, Formulas &amp; Solved Examples</span>
      </div>`;

  return `
    <section class="formula-sheet-wrap">
      ${subBar}
      ${sheet.sections.map(s => renderFormulaSectionHtml(s, compact)).join('')}
      ${refHtml}
    </section>`;
}

function buildOmrSheetHtml(totalQuestions, title, exam) {
  const rows = [];
  for (let i = 1; i <= totalQuestions; i++) {
    rows.push(`
      <div class="omr-row">
        <span class="omr-qnum">${String(i).padStart(2, '0')}</span>
        <span class="omr-bubbles">
          <span class="omr-bubble">A</span>
          <span class="omr-bubble">B</span>
          <span class="omr-bubble">C</span>
          <span class="omr-bubble">D</span>
        </span>
      </div>`);
  }

  return `
    <section class="omr-section page-break">
      <div class="omr-header">
        <div>
          <div class="omr-title">OMR ANSWER SHEET — ${escapeHtml(exam || 'EXAMVAULT')}</div>
          <div class="omr-sub">${escapeHtml(title || 'Practice Question Paper')} • ${totalQuestions} Questions</div>
        </div>
        <div class="omr-meta-box">
          <div>Candidate: ________________________</div>
          <div>Roll No: ____________ &nbsp; Score: _____ / ${totalQuestions}</div>
        </div>
      </div>
      <div class="omr-instructions">
        <strong>Instructions:</strong> Darken one circle completely per question using a blue/black ballpoint pen. Do not tick or cross.
      </div>
      <div class="omr-grid">
        ${rows.join('')}
      </div>
    </section>`;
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
  generatedAt = new Date(),
  includeFormulaSheet = false,
  includeOmr = false,
  tocChapters = null
}) {
  const isExamMode = mode === 'exam';
  const rawTitle = String(title || topic || `${exam || 'ExamVault'} Question Bank`);
  const rawExam = String(exam || 'General');
  const rawSubject = String(subject || 'Mixed Subjects');
  const safeTitle = escapeHtml(rawTitle);
  const safeExam = escapeHtml(rawExam);
  const safeSubject = escapeHtml(rawSubject);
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

  // Precompute section question counts for section headers
  const sectionCounts = new Map();
  for (const q of questions) {
    const secName = q.sectionName || (q.subject && q.subject !== subject ? q.subject : null);
    if (secName) {
      sectionCounts.set(secName, (sectionCounts.get(secName) || 0) + 1);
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
      const secCount = sectionCounts.get(secName) || 0;
      prefixHtml += `
        <div class="section-banner">
          <div class="section-banner-left">
            <span class="section-dot"></span>
            <span>Section: ${escapeHtml(secName)}</span>
          </div>
          ${secCount > 0 ? `<span class="section-count-pill">${secCount} Question${secCount === 1 ? '' : 's'}</span>` : ''}
        </div>`;
    }

    // Shared context / passage card (rendered once per group)
    const renderedContextVisuals = new Set();
    if (contextRanges.has(idx)) {
      const range = contextRanges.get(idx);
      const label = range.start === range.end
        ? `Directions / Passage (Question ${range.start})`
        : `Directions / Common Passage (Questions ${range.start}–${range.end})`;
      const ctxVisual = renderVisualHtml({ context: range.text, visual: q.contextVisual || (q.visual && range.end > range.start ? q.visual : null) });
      if (ctxVisual && q.visual && range.end > range.start) renderedContextVisuals.add(idx);
      prefixHtml += `
        <div class="context-card">
          <div class="context-title">${escapeHtml(label)}</div>
          <div class="context-body">${formatStemHtml(range.text)}</div>
          ${ctxVisual ? `<div class="visual-wrap">${ctxVisual}</div>` : ''}
        </div>`;
    }

    const qVisual = !renderedContextVisuals.has(idx) && q.visual
      ? renderVisualHtml({ visual: q.visual })
      : (!q.context ? renderVisualHtml({ question: q.question }) : '');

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
    const typeBadge = q.type ? `<span class="meta-pill pill-type">${escapeHtml(q.type)}</span>` : '';
    const pyqBadge = q.pyqTag ? `<span class="meta-pill pill-pyq">${escapeHtml(q.pyqTag)}</span>` : '';

    let solutionHtml = '';
    if (!isExamMode) {
      const expText = String(q.explanation || '').trim();
      const trickText = String(q.trick || '').trim();
      solutionHtml = `
        <div class="solution-box">
          <div class="solution-header">
            <span class="answer-pill">✓ Correct Answer: Option ${escapeHtml(correctKey)}</span>
          </div>
          ${expText ? `<div class="solution-exp">${formatExplanationHtml(expText)}</div>` : ''}
          ${trickText ? `<div class="solution-trick"><strong>Shortcut / Tip:</strong> ${escapeHtml(trickText)}</div>` : ''}
        </div>`;
    }

    const qNumFormatted = `Q${qNum}`;
    const cardHtml = `
      <article class="question-card">
        <div class="q-top">
          <div class="q-left">
            <span class="q-num">${qNumFormatted}</span>
          </div>
          <div class="q-tags">
            ${typeBadge}
            ${pyqBadge}
            <span class="meta-pill ${diffClass}">${diffLabel}</span>
          </div>
        </div>
        <div class="q-stem">${formatStemHtml(q.question)}</div>
        ${qVisual ? `<div class="visual-wrap">${qVisual}</div>` : ''}
        <div class="options-wrap ${useGrid ? 'options-grid' : 'options-stack'}">
          ${optionsHtml}
        </div>
        ${solutionHtml}
      </article>`;

    if (prefixHtml) {
      const ctxLen = contextRanges.has(idx) ? contextRanges.get(idx).text.length : 0;
      const wrapClass = ctxLen <= 600 ? 'lead-group' : 'lead-group-flow';
      return `<div class="${wrapClass}">${prefixHtml}${cardHtml}</div>`;
    }

    return cardHtml;
  }).join('');

  const isQuantDoc = /\b(?:quant|quants|quantitative|math|maths|mathematics|aptitude|arithmetic|algebra|geometry|trigonometry|mensuration|profit|discount|percentage|ratio|alligation|simple\s+interest|compound\s+interest|speed|boats?|trains?|number\s+system|simplification)\b/i.test(`${subject || ''} ${topic || ''}`);
  let formulaHtml = '';
  if (isQuantDoc && includeFormulaSheet !== false) {
    const formulaSheetData = getQuantsFormulaSheet(topic || subject, exam || 'ExamVault');
    const wrapClass = formulaSheetData.isFullMaster || formulaSheetData.sections.length > 2
      ? 'formula-lead-page'
      : 'formula-inline-box';
    formulaHtml = `<div class="${wrapClass}">${buildFormulaSheetHtml(topic || subject, exam || 'ExamVault', null, false)}</div>`;
  }

  const tocHtml = Array.isArray(tocChapters) && tocChapters.length > 0
    ? `<section class="toc-card">
        <div class="section-heading"><h2>Workbook Contents</h2><span class="section-sub">${tocChapters.length} Sets • ${questions.length} Questions</span></div>
        <table class="di-table">
          <thead><tr><th>#</th><th>Set / Topic</th><th>Exam &amp; Subject</th><th>Questions</th></tr></thead>
          <tbody>
            ${tocChapters.map((c, idx) => `<tr><td>${idx + 1}</td><td><b>${escapeHtml(c.title)}</b></td><td>${escapeHtml(c.exam)} • ${escapeHtml(c.subject)}</td><td>Q${c.startQ}–Q${c.endQ} (${c.count})</td></tr>`).join('')}
          </tbody>
        </table>
      </section>`
    : '';

  const omrSection = (includeOmr || isExamMode) ? buildOmrSheetHtml(questions.length, rawTitle, rawExam) : '';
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
            ${expText ? `<div class="sol-row-body">${formatExplanationHtml(expText)}</div>` : '<div class="sol-row-body muted">No explanation provided.</div>'}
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
    margin: 16mm 13mm 16mm 13mm;
    @top-left {
      content: "EXAMVAULT • ${escapeCssString(rawTitle.slice(0, 48))}";
      font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans Tamil', 'Lohit Tamil', Arial, sans-serif;
      font-size: 7.8pt;
      font-weight: 600;
      letter-spacing: 0.3px;
      color: #64748b;
    }
    @top-right {
      content: "${escapeCssString(rawExam)} • ${escapeCssString(modeLabel)}";
      font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans Tamil', 'Lohit Tamil', Arial, sans-serif;
      font-size: 7.8pt;
      color: #64748b;
    }
    @bottom-left {
      content: "ExamVault AI • ${escapeCssString(rawSubject)}";
      font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans Tamil', 'Lohit Tamil', Arial, sans-serif;
      font-size: 8.2pt;
      color: #64748b;
    }
    @bottom-right {
      content: "Page " counter(page) " of " counter(pages);
      font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans Tamil', 'Lohit Tamil', Arial, sans-serif;
      font-size: 8.2pt;
      font-weight: 600;
      color: #334155;
    }
  }

  @page :first {
    margin-top: 13mm;
    @top-left { content: none; }
    @top-right { content: none; }
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }

  body {
    font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans Tamil', 'Lohit Tamil', 'Noto Sans', Arial, sans-serif;
    font-size: 10pt;
    line-height: 1.52;
    color: #0f172a;
    background: #ffffff;
    font-variant-numeric: tabular-nums;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  /* Title / Cover Banner */
  .doc-header {
    border: 1px solid #c7d2fe;
    border-radius: 10px;
    overflow: hidden;
    margin-bottom: 14px;
    background: #ffffff;
    break-inside: avoid;
    box-shadow: 0 2px 6px rgba(30, 27, 75, 0.06);
  }

  .doc-accent-strip {
    height: 4px;
    background: linear-gradient(90deg, #4f46e5 0%, #06b6d4 50%, #10b981 100%);
  }

  .doc-banner {
    background: linear-gradient(135deg, #1e1b4b 0%, #312e81 55%, #4338ca 100%);
    color: #ffffff;
    padding: 13px 18px 14px 18px;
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
    margin-bottom: 6px;
  }

  .brand-left {
    display: flex;
    align-items: center;
    gap: 7px;
  }

  .brand-logo {
    width: 18px;
    height: 18px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.16);
    border: 1px solid rgba(255, 255, 255, 0.3);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 8pt;
    font-weight: 800;
    color: #ffffff;
    letter-spacing: 0;
  }

  .mode-chip {
    background: rgba(255, 255, 255, 0.16);
    border: 1px solid rgba(255, 255, 255, 0.3);
    color: #ffffff;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 7.4pt;
    letter-spacing: 0.5px;
  }

  .doc-title {
    font-size: 16pt;
    font-weight: 700;
    line-height: 1.25;
    color: #ffffff;
  }

  .doc-subtitle {
    margin-top: 3px;
    font-size: 8.8pt;
    color: #e0e7ff;
    font-weight: 400;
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
    font-size: 7pt;
    text-transform: uppercase;
    letter-spacing: 0.55px;
    color: #64748b;
    font-weight: 700;
    margin-bottom: 2px;
  }

  .meta-value {
    font-size: 9pt;
    font-weight: 600;
    color: #1e293b;
    word-break: break-word;
  }

  .candidate-bar {
    display: grid;
    grid-template-columns: 1.8fr 1fr 1fr;
    gap: 10px;
    padding: 7px 12px;
    background: #ffffff;
    border-top: 1px dashed #cbd5e1;
    font-size: 8.5pt;
    color: #475569;
  }

  .candidate-field {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }

  .candidate-line {
    flex: 1;
    border-bottom: 1px solid #94a3b8;
    height: 12px;
  }

  /* Section Banner */
  .lead-group {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .section-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    background: linear-gradient(90deg, #eef2ff 0%, #f8fafc 100%);
    border: 1px solid #e0e7ff;
    border-left: 4px solid #4338ca;
    color: #1e1b4b;
    font-weight: 700;
    font-size: 10.2pt;
    padding: 7px 12px;
    border-radius: 0 7px 7px 0;
    margin: 14px 0 10px 0;
  }

  .section-banner-left {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .section-count-pill {
    font-size: 7.8pt;
    font-weight: 600;
    color: #4338ca;
    background: #ffffff;
    border: 1px solid #c7d2fe;
    padding: 1.5px 8px;
    border-radius: 999px;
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
    border: 1px solid #cbd5e1;
    border-left: 3.5px solid #4338ca;
    border-radius: 8px;
    padding: 11px 14px;
    margin-bottom: 11px;
    background: #ffffff;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .q-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 7px;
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
    gap: 5px;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  .meta-pill {
    display: inline-block;
    font-size: 7.4pt;
    font-weight: 600;
    padding: 1.5px 7px;
    border-radius: 999px;
    border: 1px solid transparent;
  }

  .pill-type {
    background: #f1f5f9;
    color: #475569;
    border-color: #cbd5e1;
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
    width: 21px;
    height: 21px;
    border-radius: 5px;
    background: #ffffff;
    border: 1.2px solid #94a3b8;
    color: #334155;
    font-size: 8.2pt;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 0.5px;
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
    line-height: 1.48;
  }

  .exp-line {
    display: flex;
    align-items: flex-start;
    gap: 6px;
  }

  .exp-line + .exp-line {
    margin-top: 3px;
  }

  .exp-right {
    color: #064e3b;
    font-weight: 500;
  }

  .exp-wrong {
    color: #475569;
  }

  .exp-mark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
    border-radius: 50%;
    font-size: 7.5pt;
    font-weight: 800;
    flex-shrink: 0;
    margin-top: 2px;
  }

  .exp-mark-ok {
    background: #d1fae5;
    color: #047857;
  }

  .exp-mark-no {
    background: #fee2e2;
    color: #b91c1c;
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

  /* Visuals & Data Tables */
  .visual-wrap {
    margin: 8px 0 10px 0;
  }

  .di-table-wrap {
    border: 1px solid #cbd5e1;
    border-radius: 6px;
    overflow: hidden;
    background: #ffffff;
    margin: 6px 0;
  }

  .di-table-title {
    background: #eef2ff;
    color: #1e1b4b;
    font-weight: 700;
    font-size: 8.8pt;
    padding: 6px 10px;
  }

  .di-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 8.6pt;
  }

  .di-table th {
    background: #f1f5f9;
    color: #1e293b;
    text-align: left;
    padding: 5.5px 9px;
    border-bottom: 1.5px solid #cbd5e1;
    font-weight: 700;
  }

  .di-table td {
    padding: 5.5px 9px;
    border-bottom: 1px solid #e2e8f0;
    color: #334155;
  }

  /* Formula Cheat Sheet */
  .formula-lead-page {
    margin-bottom: 14px;
    page-break-after: always;
    break-after: page;
  }

  .formula-inline-box {
    margin-bottom: 14px;
    padding: 10px 12px;
    border: 1px solid #c7d2fe;
    border-radius: 9px;
    background: #fcfdff;
  }

  .formula-sec {
    margin-bottom: 9px;
    break-inside: avoid;
  }

  .formula-sec-title {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 9.2pt;
    font-weight: 700;
    color: #0f172a;
    background: #eef2ff;
    border-left: 4px solid #4338ca;
    padding: 4.5px 10px;
    border-radius: 0 6px 6px 0;
    margin-bottom: 6px;
  }

  .formula-sec-num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 20px;
    height: 17px;
    border-radius: 4px;
    color: #ffffff;
    font-size: 7.4pt;
    font-weight: 800;
    padding: 0 4px;
  }

  .formula-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    align-items: stretch;
  }

  .formula-sec-summary {
    font-size: 7.7pt;
    color: #334155;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 5px;
    padding: 4px 8px;
    margin-bottom: 6px;
    line-height: 1.35;
  }

  .formula-sec-visual {
    margin-bottom: 6px;
    text-align: center;
  }

  .formula-sec-visual svg {
    width: 100%;
    max-width: 100%;
    height: auto;
    display: block;
  }

  .formula-card {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    border: 1px solid #cbd5e1;
    border-radius: 7px;
    padding: 7px 9px;
    background: #f8fafc;
    break-inside: avoid;
  }

  .formula-card-top {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .formula-card-foot {
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin-top: 4px;
  }

  .formula-name {
    font-size: 8.2pt;
    font-weight: 700;
    color: #0f172a;
    margin-bottom: 1px;
  }

  .formula-concept {
    font-size: 7.5pt;
    color: #334155;
    line-height: 1.32;
  }

  .formula-eq-list {
    display: flex;
    flex-direction: column;
    gap: 2.5px;
    margin: 2px 0;
  }

  .formula-eq-line {
    font-size: 8pt;
    font-weight: 600;
    color: #1e1b4b;
    background: #ffffff;
    border: 1px solid #e2e8f0;
    border-radius: 4px;
    padding: 2.5px 6px;
    line-height: 1.32;
  }

  .formula-vars {
    font-size: 7.1pt;
    color: #475569;
    line-height: 1.28;
  }

  .formula-example {
    font-size: 7.3pt;
    color: #065f46;
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    border-radius: 4px;
    padding: 2.5px 6px;
    line-height: 1.3;
  }

  .formula-tip {
    font-size: 7.2pt;
    color: #92400e;
    background: #fffbeb;
    border: 1px solid #fde68a;
    border-radius: 4px;
    padding: 2.5px 6px;
    line-height: 1.3;
  }

  .ref-table-card {
    margin-top: 8px;
    border: 1px solid #cbd5e1;
    border-radius: 7px;
    overflow: hidden;
    background: #ffffff;
    break-inside: avoid;
  }

  .ref-table-head {
    background: #1e1b4b;
    color: #ffffff;
    font-size: 8.2pt;
    font-weight: 700;
    padding: 5px 10px;
    letter-spacing: 0.3px;
  }

  .ref-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 7.9pt;
    font-variant-numeric: tabular-nums;
  }

  .ref-table th {
    background: #f1f5f9;
    color: #334155;
    font-weight: 700;
    padding: 3.5px 7px;
    border-bottom: 1px solid #cbd5e1;
    text-align: center;
  }

  .ref-table td {
    padding: 3px 7px;
    border-bottom: 1px solid #e2e8f0;
    border-right: 1px solid #f1f5f9;
    text-align: center;
  }

  .ref-key {
    font-weight: 700;
    color: #1e1b4b;
    background: #f8fafc;
  }

  .ref-val {
    color: #334155;
    font-weight: 500;
  }

  .triplets-strip {
    padding: 6px 10px;
    background: #f8fafc;
    border-top: 1px solid #e2e8f0;
    font-size: 7.8pt;
    color: #1e293b;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
  }

  .triplet-pill {
    background: #e0e7ff;
    color: #312e81;
    font-weight: 700;
    padding: 1.5px 6px;
    border-radius: 4px;
    font-size: 7.6pt;
  }

  /* Printable OMR Bubble Sheet */
  .omr-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    border: 1.5px solid #312e81;
    border-radius: 8px;
    padding: 10px 14px;
    background: #eef2ff;
    margin-bottom: 8px;
  }

  .omr-title {
    font-size: 11.5pt;
    font-weight: 800;
    color: #1e1b4b;
  }

  .omr-sub {
    font-size: 8.5pt;
    color: #475569;
    margin-top: 2px;
  }

  .omr-meta-box {
    font-size: 8.3pt;
    color: #1e293b;
    line-height: 1.65;
    text-align: right;
  }

  .omr-instructions {
    font-size: 8.2pt;
    color: #334155;
    background: #f8fafc;
    border: 1px solid #cbd5e1;
    border-radius: 5px;
    padding: 5px 10px;
    margin-bottom: 10px;
  }

  .omr-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 5px 10px;
  }

  .omr-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border: 1px solid #cbd5e1;
    border-radius: 5px;
    padding: 4px 8px;
    background: #ffffff;
    break-inside: avoid;
  }

  .omr-qnum {
    font-size: 8.3pt;
    font-weight: 700;
    color: #1e293b;
    min-width: 22px;
  }

  .omr-bubbles {
    display: flex;
    gap: 5px;
  }

  .omr-bubble {
    width: 17px;
    height: 17px;
    border-radius: 50%;
    border: 1.4px solid #334155;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 7.2pt;
    font-weight: 700;
    color: #334155;
  }

  .toc-card {
    margin-bottom: 14px;
    break-inside: avoid;
  }
</style>
</head>
<body>
  <header class="doc-header">
    <div class="doc-accent-strip"></div>
    <div class="doc-banner">
      <div class="brand-row">
        <div class="brand-left">
          <span class="brand-logo">EV</span>
          <span>ExamVault AI • Question Bank</span>
        </div>
        <span class="mode-chip">${escapeHtml(modeLabel)}</span>
      </div>
      <div class="doc-title">${safeTitle}</div>
      <div class="doc-subtitle">${safeExam} &bull; ${safeSubject}${safeTopic && safeTopic !== safeTitle ? ` &bull; ${safeTopic}` : ''}</div>
    </div>
    <div class="meta-bar">
      <div class="meta-cell">
        <div class="meta-label">Exam</div>
        <div class="meta-value">${safeExam}</div>
      </div>
      <div class="meta-cell">
        <div class="meta-label">Subject</div>
        <div class="meta-value">${safeSubject}</div>
      </div>
      <div class="meta-cell">
        <div class="meta-label">Questions</div>
        <div class="meta-value">${questions.length} MCQs</div>
      </div>
      <div class="meta-cell">
        <div class="meta-label">Generated</div>
        <div class="meta-value">${escapeHtml(dateStr)} &bull; ${escapeHtml(timeStr)}</div>
      </div>
    </div>
    ${isExamMode ? `<div class="candidate-bar">
      <div class="candidate-field"><span>Name:</span><span class="candidate-line"></span></div>
      <div class="candidate-field"><span>Date:</span><span class="candidate-line"></span></div>
      <div class="candidate-field"><span>Score:</span><span class="candidate-line"></span><span>/ ${questions.length}</span></div>
    </div>` : ''}
  </header>

  <main>
    ${tocHtml}
    ${formulaHtml}
    ${questionBlocksHtml}
    ${omrSection}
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

function registerPdfKitFonts(doc, hasTamil = false) {
  const fontCandidates = hasTamil ? [
    '/usr/share/fonts/truetype/noto/NotoSansTamil-Regular.ttf',
    '/usr/share/fonts/truetype/lohit-tamil/Lohit-Tamil.ttf',
    '/usr/share/fonts/truetype/samyak-fonts/Samyak-Tamil.ttf',
    'C:\\Windows\\Fonts\\Nirmala.ttf',
    'C:\\Windows\\Fonts\\segoeui.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf'
  ] : [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    'C:\\Windows\\Fonts\\segoeui.ttf',
    'C:\\Windows\\Fonts\\Nirmala.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    'C:\\Windows\\Fonts\\arial.ttf'
  ];
  const boldCandidates = hasTamil ? [
    '/usr/share/fonts/truetype/noto/NotoSansTamil-Bold.ttf',
    '/usr/share/fonts/truetype/lohit-tamil/Lohit-Tamil.ttf',
    '/usr/share/fonts/truetype/samyak-fonts/Samyak-Tamil.ttf',
    'C:\\Windows\\Fonts\\NirmalaB.ttf',
    'C:\\Windows\\Fonts\\segoeuib.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf'
  ] : [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    'C:\\Windows\\Fonts\\segoeuib.ttf',
    'C:\\Windows\\Fonts\\NirmalaB.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    'C:\\Windows\\Fonts\\arialbd.ttf'
  ];

  let regularFont = 'Helvetica';
  let boldFont = 'Helvetica-Bold';
  let hasReg = false;
  let hasBold = false;
  for (const f of fontCandidates) {
    if (fs.existsSync(f)) {
      doc.registerFont('CustomRegular', f);
      regularFont = 'CustomRegular';
      hasReg = true;
      break;
    }
  }
  for (const f of boldCandidates) {
    if (fs.existsSync(f)) {
      doc.registerFont('CustomBold', f);
      boldFont = 'CustomBold';
      hasBold = true;
      break;
    }
  }
  return { regularFont, boldFont, hasUnicodeFont: hasReg && hasBold };
}

function sanitizePdfKitText(raw, hasUnicodeFont = false) {
  let out = String(raw === null || raw === undefined ? '' : raw).replace(/\r\n/g, '\n');
  if (hasUnicodeFont) return out;
  const map = {
    '⇒': '=>', '→': '->', '←': '<-', '↔': '<->',
    '−': '-', '–': '-', '—': '--',
    '₹': 'Rs.', '√': 'sqrt', 'π': 'pi', 'θ': 'theta',
    'α': 'alpha', 'β': 'beta', 'Δ': 'Delta', 'Σ': 'Sum',
    'ⁿ': '^n', 'ᵀ': '^T', '⁶': '^6', '⁴': '^4', '⁰': '^0',
    '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₀': '0',
    '⅓': '1/3', '⅔': '2/3', '≤': '<=', '≥': '>=',
    '≈': '~', '∞': 'infinity', '✓': '[OK]', '✅': '[OK]', '❌': '[X]', '⚡': '*', '★': '*'
  };
  out = out.replace(/[^\x00-\xFF]/g, (ch) => {
    if (map[ch] !== undefined) return map[ch];
    if ('•’‘“”'.includes(ch)) return ch;
    return ' ';
  });
  return out;
}

function drawPdfKitConceptVisual(doc, secKey, x, y, width, s, regularFont, boldFont, accent = '#4f46e5') {
  const h = 44;
  doc.save();
  doc.roundedRect(x, y, width, h, 4).fillAndStroke('#ffffff', '#cbd5e1');
  if (secKey === 'percentage') {
    doc.font(boldFont).fontSize(7).fillColor('#312e81').text('VISUAL: ALLIGATION CROSS METHOD (Mixing Two Quantities)', x + 8, y + 4);
    doc.roundedRect(x + 12, y + 15, 86, 14, 3).fillAndStroke('#eef2ff', '#818cf8');
    doc.fillColor('#1e1b4b').font(boldFont).fontSize(7).text('Cheaper (C)', x + 12, y + 18, { width: 86, align: 'center' });
    doc.roundedRect(x + 210, y + 15, 86, 14, 3).fillAndStroke('#eef2ff', '#818cf8');
    doc.fillColor('#1e1b4b').text('Dearer (D)', x + 210, y + 18, { width: 86, align: 'center' });
    doc.roundedRect(x + 114, y + 21, 80, 14, 3).fill('#4f46e5');
    doc.fillColor('#ffffff').text('Mean (M)', x + 114, y + 24, { width: 80, align: 'center' });
    doc.strokeColor('#6366f1').lineWidth(1).moveTo(x + 98, y + 22).lineTo(x + 114, y + 28).stroke();
    doc.moveTo(x + 210, y + 22).lineTo(x + 194, y + 28).stroke();
    doc.fillColor('#047857').font(boldFont).fontSize(7.2).text('Mix Ratio (C : D) = (D - M) : (M - C)', x + 312, y + 16, { width: width - 320 });
    doc.fillColor('#475569').font(regularFont).fontSize(6.5).text(s('Ex: ₹40 & ₹70 rice for ₹50 ⇒ (70-50):(50-40) = 2:1'), x + 312, y + 28, { width: width - 320 });
  } else if (secKey === 'profit') {
    doc.font(boldFont).fontSize(7).fillColor('#065f46').text(s('VISUAL: CP → SP → MP PRICING CHAIN'), x + 8, y + 4);
    const bw = 115;
    doc.roundedRect(x + 18, y + 15, bw, 14, 3).fillAndStroke('#ecfdf5', '#10b981');
    doc.fillColor('#064e3b').font(boldFont).fontSize(7).text('Cost Price (CP)', x + 18, y + 18, { width: bw, align: 'center' });
    doc.roundedRect(x + 195, y + 15, bw, 14, 3).fill('#059669');
    doc.fillColor('#ffffff').text('Selling Price (SP)', x + 195, y + 18, { width: bw, align: 'center' });
    doc.roundedRect(x + 375, y + 15, bw, 14, 3).fillAndStroke('#ecfdf5', '#10b981');
    doc.fillColor('#064e3b').text('Marked Price (MP)', x + 375, y + 18, { width: bw, align: 'center' });
    doc.strokeColor('#059669').lineWidth(1.2).moveTo(x + 133, y + 22).lineTo(x + 195, y + 22).stroke();
    doc.strokeColor('#dc2626').moveTo(x + 375, y + 22).lineTo(x + 310, y + 22).stroke();
    doc.fillColor('#047857').fontSize(6.5).text('+Profit%', x + 135, y + 13, { width: 58, align: 'center' });
    doc.fillColor('#b91c1c').text('-Discount%', x + 312, y + 13, { width: 60, align: 'center' });
    doc.fillColor('#475569').font(regularFont).fontSize(6.5).text('Key Bridge: CP × (100 + Profit%) = SP = MP × (100 - Discount%)', x + 10, y + 33, { width: width - 20, align: 'center' });
  } else if (secKey === 'work_speed') {
    doc.font(boldFont).fontSize(7).fillColor('#0369a1').text('VISUAL: BOAT & STREAM SPEEDS (Boat = u, Stream = v)', x + 8, y + 4);
    doc.roundedRect(x + 18, y + 15, 225, 14, 3).fillAndStroke('#e0f2fe', '#0284c7');
    doc.fillColor('#0c4a6e').font(boldFont).fontSize(7).text(s('Downstream (With Flow): D = u + v →'), x + 18, y + 18, { width: 225, align: 'center' });
    doc.roundedRect(x + 265, y + 15, 225, 14, 3).fillAndStroke('#ffedd5', '#ea580c');
    doc.fillColor('#7c2d12').text(s('Upstream (Against Flow): U = u - v ←'), x + 265, y + 18, { width: 225, align: 'center' });
    doc.fillColor('#334155').font(regularFont).fontSize(6.6).text('Reverse Recovery: Still Water u = (D + U) / 2   |   Stream Speed v = (D - U) / 2', x + 10, y + 33, { width: width - 20, align: 'center' });
  } else if (secKey === 'mensuration') {
    doc.font(boldFont).fontSize(7).fillColor('#5b21b6').text('VISUAL: SAME RADIUS (r) & HEIGHT (h = r) VOLUME RATIO = 1 : 2 : 3', x + 8, y + 4);
    doc.polygon([x + 34, y + 16], [x + 18, y + 36], [x + 50, y + 36]).fillAndStroke('#ede9fe', '#6d28d9');
    doc.fillColor('#1e1b4b').font(boldFont).fontSize(7.2).text(s('Cone = ⅓πr³ (1)'), x + 56, y + 22);
    doc.rect(x + 195, y + 20, 24, 15).fillAndStroke('#ede9fe', '#6d28d9');
    doc.fillColor('#1e1b4b').text(s('Hemi = ⅔πr³ (2)'), x + 225, y + 22);
    doc.rect(x + 360, y + 16, 22, 20).fillAndStroke('#ede9fe', '#6d28d9');
    doc.fillColor('#1e1b4b').text(s('Cylinder = πr³ (3)'), x + 388, y + 22);
  } else if (secKey === 'geometry') {
    doc.font(boldFont).fontSize(7).fillColor('#9d174d').text('VISUAL: RIGHT TRIANGLE TRIGONOMETRY (SOH - CAH - TOA)', x + 8, y + 4);
    doc.polygon([x + 28, y + 14], [x + 28, y + 37], [x + 86, y + 37]).fillAndStroke('#fdf2f8', '#be185d');
    doc.fillColor('#831843').font(boldFont).fontSize(6.5).text('p', x + 20, y + 22).text('b', x + 55, y + 36).text('h', x + 60, y + 19);
    doc.fillColor('#1e1b4b').fontSize(7).text(s('sin θ = p/h (cosec = h/p)  |  cos θ = b/h (sec = h/b)  |  tan θ = p/b (cot = b/p)'), x + 102, y + 17, { width: width - 110 });
    doc.fillColor('#9d174d').text('Pythagoras Theorem: p² + b² = h²', x + 102, y + 30);
  } else {
    doc.font(boldFont).fontSize(7).fillColor('#92400e').text('VISUAL: RECIPROCAL POWER LADDER (x + 1/x = k)', x + 8, y + 4);
    doc.roundedRect(x + 16, y + 14, 96, 15, 3).fillAndStroke('#fef3c7', '#d97706');
    doc.fillColor('#78350f').font(boldFont).fontSize(6.8).text('x + 1/x = k', x + 16, y + 18, { width: 96, align: 'center' });
    doc.roundedRect(x + 132, y + 14, 114, 15, 3).fillAndStroke('#fffbeb', '#d97706');
    doc.fillColor('#78350f').text(s('x² + 1/x² = k² - 2'), x + 132, y + 18, { width: 114, align: 'center' });
    doc.roundedRect(x + 266, y + 14, 134, 15, 3).fillAndStroke('#fffbeb', '#d97706');
    doc.fillColor('#78350f').text(s('x⁴ + 1/x⁴ = (k²-2)² - 2'), x + 266, y + 18, { width: 134, align: 'center' });
    doc.fillColor('#b45309').text(s('Cube: k³ - 3k'), x + 412, y + 18);
    doc.fillColor('#475569').font(regularFont).fontSize(6.4).text(s('Ex: x + 1/x = 3 ⇒ x² + 1/x² = 7 ⇒ x⁴ + 1/x⁴ = 47  |  x³ + 1/x³ = 18'), x + 10, y + 33, { width: width - 20, align: 'center' });
  }
  doc.restore();
  return y + h + 5;
}

async function buildFormulaSheetPdfKit(sheet, pdfPath, { forceHelvetica = false } = {}) {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 28, bottom: 32, left: 28, right: 28 },
    bufferPages: true
  });
  const stream = fs.createWriteStream(pdfPath);
  doc.pipe(stream);

  const fontInfo = forceHelvetica
    ? { regularFont: 'Helvetica', boldFont: 'Helvetica-Bold', hasUnicodeFont: false }
    : registerPdfKitFonts(doc, false);
  const { regularFont, boldFont, hasUnicodeFont } = fontInfo;
  const s = (v) => sanitizePdfKitText(v, hasUnicodeFont);

  const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const leftX = doc.page.margins.left;
  const maxY = doc.page.height - doc.page.margins.bottom;
  const gap = 8;
  const colW = (pageWidth - gap) / 2;

  const ensureSpace = (needed) => {
    if (doc.y + needed > maxY) {
      doc.addPage();
    }
  };

  const topY = doc.y;
  doc.save();
  doc.roundedRect(leftX, topY, pageWidth, 48, 6).fill('#1e1b4b');
  doc.rect(leftX, topY, pageWidth, 3.5).fill('#4f46e5');
  doc.fillColor('#c7d2fe').font(boldFont).fontSize(7.2)
    .text(s('EXAMVAULT AI  •  QUANTS REFERENCE HANDBOOK'), leftX + 12, topY + 9);
  const chipLabel = sheet.isFullMaster ? 'COMPLETE MASTER SHEET' : 'TOPIC CHEAT SHEET';
  doc.roundedRect(leftX + pageWidth - 118, topY + 7, 106, 13, 6).fill('#312e81');
  doc.fillColor('#ffffff').font(boldFont).fontSize(6.5)
    .text(chipLabel, leftX + pageWidth - 118, topY + 10.5, { width: 106, align: 'center' });
  doc.fillColor('#ffffff').font(boldFont).fontSize(12.5)
    .text(s(sheet.title), leftX + 12, topY + 23, { width: pageWidth - 24 });
  doc.restore();
  doc.y = topY + 56;

  const measureCard = (it) => {
    const innerW = colW - 14;
    let h = 10;
    doc.font(boldFont).fontSize(8);
    h += doc.heightOfString(s(it.name), { width: innerW }) + 3;
    if (it.concept) {
      doc.font(regularFont).fontSize(6.9);
      h += doc.heightOfString(s(`Idea: ${it.concept}`), { width: innerW }) + 4;
    }
    const lines = Array.isArray(it.formulas) ? it.formulas : [it.formula].filter(Boolean);
    lines.forEach(line => {
      doc.font(boldFont).fontSize(7.2);
      h += doc.heightOfString(s(line), { width: innerW - 8 }) + 7;
    });
    if (it.vars) {
      doc.font(regularFont).fontSize(6.4);
      h += doc.heightOfString(s(`Where: ${it.vars}`), { width: innerW }) + 4;
    }
    if (it.example) {
      doc.font(regularFont).fontSize(6.6);
      h += doc.heightOfString(s(`Ex: ${it.example}`), { width: innerW - 8 }) + 7;
    }
    if (it.tip) {
      doc.font(regularFont).fontSize(6.5);
      h += doc.heightOfString(s(`Tip: ${it.tip}`), { width: innerW - 8 }) + 7;
    }
    return Math.ceil(h + 4);
  };

  const drawCard = (it, cx, cy, ch) => {
    const padX = 7;
    const innerW = colW - padX * 2;
    doc.save();
    doc.roundedRect(cx, cy, colW, ch, 5).fillAndStroke('#f8fafc', '#cbd5e1');
    let cur = cy + 6;

    doc.font(boldFont).fontSize(8).fillColor('#0f172a').text(s(it.name), cx + padX, cur, { width: innerW });
    cur = doc.y + 2.5;

    if (it.concept) {
      doc.font(regularFont).fontSize(6.9).fillColor('#334155').text(s(`Idea: ${it.concept}`), cx + padX, cur, { width: innerW });
      cur = doc.y + 3;
    }

    const lines = Array.isArray(it.formulas) ? it.formulas : [it.formula].filter(Boolean);
    lines.forEach(line => {
      const txt = s(line);
      doc.font(boldFont).fontSize(7.2);
      const th = doc.heightOfString(txt, { width: innerW - 8 }) + 5;
      doc.roundedRect(cx + padX, cur, innerW, th, 3).fillAndStroke('#ffffff', '#cbd5e1');
      doc.fillColor('#1e1b4b').text(txt, cx + padX + 4, cur + 2.5, { width: innerW - 8 });
      cur += th + 2.5;
    });

    if (it.vars) {
      doc.font(regularFont).fontSize(6.4).fillColor('#475569').text(s(`Where: ${it.vars}`), cx + padX, cur + 1, { width: innerW });
      cur = doc.y + 3;
    }

    if (it.example) {
      const txt = s(`Ex: ${it.example}`);
      doc.font(regularFont).fontSize(6.6);
      const eh = doc.heightOfString(txt, { width: innerW - 8 }) + 5;
      doc.roundedRect(cx + padX, cur, innerW, eh, 3).fillAndStroke('#ecfdf5', '#a7f3d0');
      doc.fillColor('#065f46').text(txt, cx + padX + 4, cur + 2.5, { width: innerW - 8 });
      cur += eh + 2.5;
    }

    if (it.tip) {
      const txt = s(`Tip: ${it.tip}`);
      doc.font(regularFont).fontSize(6.5);
      const th = doc.heightOfString(txt, { width: innerW - 8 }) + 5;
      doc.roundedRect(cx + padX, cur, innerW, th, 3).fillAndStroke('#fffbeb', '#fde68a');
      doc.fillColor('#92400e').text(txt, cx + padX + 4, cur + 2.5, { width: innerW - 8 });
    }
    doc.restore();
  };

  sheet.sections.forEach(sec => {
    const accent = sec.accent || '#4338ca';
    const bgTint = sec.bgTint || '#eef2ff';
    const firstPairH = Math.max(
      sec.items[0] ? measureCard(sec.items[0]) : 0,
      sec.items[1] ? measureCard(sec.items[1]) : 0
    );
    ensureSpace(88 + firstPairH);

    const secY = doc.y;
    doc.save();
    doc.roundedRect(leftX, secY, pageWidth, 18, 3).fill(bgTint);
    doc.rect(leftX, secY, 3.5, 18).fill(accent);
    doc.roundedRect(leftX + 8, secY + 3, 18, 12, 2.5).fill(accent);
    doc.fillColor('#ffffff').font(boldFont).fontSize(7).text(s(sec.num || '01'), leftX + 8, secY + 5.5, { width: 18, align: 'center' });
    doc.fillColor('#0f172a').font(boldFont).fontSize(8.8).text(s(sec.title), leftX + 31, secY + 4.5, { width: pageWidth - 36 });
    doc.restore();
    doc.y = secY + 21;

    if (sec.conceptSummary) {
      const sumTxt = s(sec.conceptSummary);
      doc.font(regularFont).fontSize(7);
      const sumH = doc.heightOfString(sumTxt, { width: pageWidth - 12 }) + 6;
      doc.roundedRect(leftX, doc.y, pageWidth, sumH, 3).fillAndStroke('#f8fafc', '#e2e8f0');
      doc.fillColor('#334155').text(sumTxt, leftX + 6, doc.y + 3, { width: pageWidth - 12 });
      doc.y += sumH + 4;
    }

    doc.y = drawPdfKitConceptVisual(doc, sec.key, leftX, doc.y, pageWidth, s, regularFont, boldFont, accent);

    for (let i = 0; i < sec.items.length; i += 2) {
      const leftItem = sec.items[i];
      const rightItem = sec.items[i + 1];
      const rowH = Math.max(
        leftItem ? measureCard(leftItem) : 0,
        rightItem ? measureCard(rightItem) : 0
      );
      ensureSpace(rowH + 6);
      const rowY = doc.y;
      if (leftItem) drawCard(leftItem, leftX, rowY, rowH);
      if (rightItem) drawCard(rightItem, leftX + colW + gap, rowY, rowH);
      doc.y = rowY + rowH + 6;
    }
    doc.y += 4;
  });

  const hasArith = sheet.isFullMaster || sheet.sections.some(sec => sec.group === 'arithmetic');
  const hasAdv = sheet.isFullMaster || sheet.sections.some(sec => sec.group !== 'arithmetic');

  if (hasArith && sheet.quickTables && sheet.quickTables.arithmetic) {
    const t = sheet.quickTables.arithmetic;
    const rows = t.rows || [];
    const tblH = 16 + 14 + rows.length * 13;
    ensureSpace(tblH + 8);
    let ty = doc.y;
    doc.roundedRect(leftX, ty, pageWidth, tblH, 4).fillAndStroke('#ffffff', '#cbd5e1');
    doc.roundedRect(leftX, ty, pageWidth, 16, 4).fill('#1e1b4b');
    doc.fillColor('#ffffff').font(boldFont).fontSize(7.6).text(s(t.title), leftX + 8, ty + 4.5);
    ty += 16;
    const cW = pageWidth / (t.headers.length || 6);
    doc.rect(leftX, ty, pageWidth, 14).fill('#f1f5f9');
    (t.headers || []).forEach((hd, idx) => {
      doc.fillColor('#334155').font(boldFont).fontSize(7).text(s(hd), leftX + idx * cW, ty + 3.5, { width: cW, align: 'center' });
    });
    ty += 14;
    rows.forEach(r => {
      doc.strokeColor('#e2e8f0').lineWidth(0.5).moveTo(leftX, ty).lineTo(leftX + pageWidth, ty).stroke();
      r.forEach((cell, idx) => {
        const isKey = idx % 2 === 0;
        doc.font(isKey ? boldFont : regularFont).fontSize(7).fillColor(isKey ? '#1e1b4b' : '#334155')
          .text(s(cell), leftX + idx * cW, ty + 3, { width: cW, align: 'center' });
      });
      ty += 13;
    });
    doc.y = ty + 8;
  }

  if (hasAdv && sheet.quickTables && sheet.quickTables.advance) {
    const t = sheet.quickTables.advance;
    const tRows = t.rows || [];
    const tripStr = Array.isArray(t.triplets) ? t.triplets.join('   |   ') : '';
    const tblH = 16 + 14 + tRows.length * 13 + (tripStr ? 20 : 0);
    ensureSpace(tblH + 8);
    let ty = doc.y;
    doc.roundedRect(leftX, ty, pageWidth, tblH, 4).fillAndStroke('#ffffff', '#cbd5e1');
    doc.roundedRect(leftX, ty, pageWidth, 16, 4).fill('#1e1b4b');
    doc.fillColor('#ffffff').font(boldFont).fontSize(7.6).text(s(t.title), leftX + 8, ty + 4.5);
    ty += 16;
    const cW = pageWidth / (t.headers.length || 6);
    doc.rect(leftX, ty, pageWidth, 14).fill('#f1f5f9');
    (t.headers || []).forEach((hd, idx) => {
      doc.fillColor('#334155').font(boldFont).fontSize(7).text(s(hd), leftX + idx * cW, ty + 3.5, { width: cW, align: 'center' });
    });
    ty += 14;
    tRows.forEach(r => {
      doc.strokeColor('#e2e8f0').lineWidth(0.5).moveTo(leftX, ty).lineTo(leftX + pageWidth, ty).stroke();
      r.forEach((cell, idx) => {
        doc.font(idx === 0 ? boldFont : regularFont).fontSize(7).fillColor(idx === 0 ? '#1e1b4b' : '#334155')
          .text(s(cell), leftX + idx * cW, ty + 3, { width: cW, align: 'center' });
      });
      ty += 13;
    });
    if (tripStr) {
      doc.rect(leftX + 1, ty, pageWidth - 2, 19).fill('#f8fafc');
      doc.font(boldFont).fontSize(6.8).fillColor('#312e81')
        .text(s(`Must-Know Pythagorean Triplets:   ${tripStr}`), leftX + 8, ty + 6, { width: pageWidth - 16 });
    }
    doc.y = ty + 24;
  }

  const range = doc.bufferedPageRange();
  for (let p = 0; p < range.count; p++) {
    doc.switchToPage(p);
    doc.page.margins.bottom = 0;
    doc.font(regularFont).fontSize(7.5).fillColor('#64748b')
      .text(s('ExamVault AI • Quants Formula & Shortcut Handbook'), leftX, doc.page.height - 20, { width: pageWidth / 2, align: 'left', lineBreak: false });
    doc.font(boldFont).fontSize(7.5).fillColor('#334155')
      .text(`Page ${p + 1} of ${range.count}`, leftX + pageWidth / 2, doc.page.height - 20, { width: pageWidth / 2, align: 'right', lineBreak: false });
  }

  doc.end();
  await new Promise((res, rej) => { stream.on('finish', res); stream.on('error', rej); });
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

    // Register a Unicode TTF font if available on Windows/Linux for cleaner symbol & Tamil support
    const hasTamil = questions.some(q => /[\u0B80-\u0BFF]/.test(`${q.question || ''} ${q.optionA || ''} ${q.explanation || ''}`));
    const { regularFont, boldFont, hasUnicodeFont } = registerPdfKitFonts(doc, hasTamil);
    const s = (v) => sanitizePdfKitText(v, hasUnicodeFont);

    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const leftX = doc.page.margins.left;

    // Header Banner
    const headerTop = doc.y;
    doc.save();
    doc.roundedRect(leftX, headerTop, pageWidth, 68, 6).fill('#312e81');
    doc.fillColor('#c7d2fe').font(boldFont).fontSize(8.5)
      .text(`EXAMVAULT AI  •  ${isExamMode ? 'PRACTICE QUESTION PAPER' : 'STUDY GUIDE (WITH SOLUTIONS)'}`, leftX + 14, headerTop + 11, { width: pageWidth - 28 });
    doc.fillColor('#ffffff').font(boldFont).fontSize(15)
      .text(s(title || topic || 'Question Set'), leftX + 14, headerTop + 26, { width: pageWidth - 28 });
    doc.restore();

    doc.y = headerTop + 74;
    const dateStr = new Date(generatedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    doc.roundedRect(leftX, doc.y, pageWidth, 24, 4).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.fillColor('#334155').font(regularFont).fontSize(8.5)
      .text(
        s(`Exam: ${exam || 'General'}   |   Subject: ${subject || 'Mixed'}   |   Questions: ${questions.length}   |   Date: ${dateStr}`),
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
        doc.font(regularFont).fontSize(9).fillColor('#1e293b').text(s(ctx), leftX + 6, doc.y + 2, { width: pageWidth - 12 });
        doc.moveDown(0.5);
        ensureSpace(95);
      } else if (!ctx) {
        lastCtx = null;
      }

      // Question title row
      const qNumText = `Q${idx + 1}.`;
      doc.font(boldFont).fontSize(10).fillColor('#1e1b4b').text(qNumText, leftX, doc.y, { continued: true });
      doc.font(boldFont).fontSize(10).fillColor('#0f172a').text(s(` ${String(q.question || '').trim()}`), { width: pageWidth });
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
          .text(s(`    ${letter})  ${String(val || '').trim()}${isCorrect ? '  ✓' : ''}`), leftX, doc.y, { width: pageWidth - 10 });
        doc.moveDown(0.18);
      });

      if (!isExamMode) {
        ensureSpace(45);
        doc.moveDown(0.2);
        doc.font(boldFont).fontSize(8.8).fillColor('#047857')
          .text(`    Answer: Option ${correctKey}`, leftX, doc.y);
        if (q.explanation) {
          doc.font(regularFont).fontSize(8.8).fillColor('#334155')
            .text(s(`    Explanation: ${String(q.explanation).trim()}`), leftX, doc.y + 1, { width: pageWidth - 10 });
        }
        if (q.trick) {
          doc.font(regularFont).fontSize(8.5).fillColor('#92400e')
            .text(s(`    Shortcut: ${String(q.trick).trim()}`), leftX, doc.y + 1, { width: pageWidth - 10 });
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
            .text(s(String(q.explanation).trim()), leftX + 12, doc.y + 2, { width: pageWidth - 12 });
        }
        if (q.trick) {
          doc.font(regularFont).fontSize(8.5).fillColor('#92400e')
            .text(s(`Shortcut: ${String(q.trick).trim()}`), leftX + 12, doc.y + 2, { width: pageWidth - 12 });
        }
        doc.moveDown(0.5);
      });
    }

    // Page footers
    const range = doc.bufferedPageRange();
    for (let p = 0; p < range.count; p++) {
      doc.switchToPage(p);
      doc.page.margins.bottom = 0;
      doc.font(regularFont).fontSize(8).fillColor('#64748b').text(
        s(`ExamVault (${modelUsed || 'AI'})  •  Page ${p + 1} of ${range.count}`),
        leftX,
        doc.page.height - 30,
        { width: pageWidth, align: 'center', lineBreak: false }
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

async function renderCustomHtmlToPdf(htmlContent, filePrefix, fallbackBuilder = null) {
  const stamp = Date.now();
  const baseName = sanitizeFilename(filePrefix);
  const tempDir = path.join(os.tmpdir(), 'examvault_pdfs');
  fs.mkdirSync(tempDir, { recursive: true });
  const htmlPath = path.join(tempDir, `${baseName}_${stamp}.html`);
  const pdfPath = path.join(tempDir, `${baseName}_${stamp}.pdf`);
  const fileName = `${baseName}.pdf`;

  const browserPath = findBrowserExecutable();
  let engine = 'pdfkit';
  if (browserPath) {
    try {
      fs.writeFileSync(htmlPath, htmlContent, 'utf8');
      await renderHtmlWithBrowser(browserPath, htmlPath, pdfPath);
      engine = path.basename(browserPath);
    } catch (err) {
      if (fallbackBuilder) {
        await fallbackBuilder(pdfPath);
        engine = 'pdfkit-fallback';
      } else {
        throw err;
      }
    }
  } else if (fallbackBuilder) {
    await fallbackBuilder(pdfPath);
  } else {
    throw new Error('No PDF browser executable found for this document type.');
  }

  return {
    pdfPath,
    fileName,
    engine,
    cleanup: () => {
      try { if (fs.existsSync(htmlPath)) fs.unlinkSync(htmlPath); } catch (e) { }
      try { if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath); } catch (e) { }
    }
  };
}

/**
 * Standalone Quants Formula & Shortcut Cheat Sheet PDF
 */
async function generateFormulaSheetPDF({ topic = '', exam = 'SSC' } = {}) {
  const sheet = getQuantsFormulaSheet(topic, exam);
  const bodyHtml = buildFormulaSheetHtml(topic, exam, sheet.title, true);
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>${escapeHtml(sheet.title)}</title>
  <style>
    @page {
      size: A4;
      margin: 8.5mm 10.5mm 10.5mm 10.5mm;
      @bottom-left { content: "ExamVault AI • Quants Formula & Shortcut Handbook"; font-family: 'Segoe UI', Arial, sans-serif; font-size: 7.5pt; color: #64748b; }
      @bottom-right { content: "Page " counter(page) " of " counter(pages); font-family: 'Segoe UI', Arial, sans-serif; font-size: 7.5pt; font-weight: 600; color: #334155; }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', 'Nirmala UI', Arial, sans-serif; }
    body { color: #0f172a; font-variant-numeric: tabular-nums; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .banner { border: 1px solid #c7d2fe; border-radius: 8px; overflow: hidden; margin-bottom: 5px; }
    .banner-strip { height: 3px; background: linear-gradient(90deg, #4f46e5, #06b6d4, #10b981); }
    .banner-inner { background: linear-gradient(135deg,#1e1b4b 0%,#312e81 55%,#4338ca 100%); color: #fff; padding: 6.5px 13px; }
    .banner-top { display: flex; justify-content: space-between; align-items: center; font-size: 7pt; color: #c7d2fe; text-transform: uppercase; letter-spacing: 0.7px; font-weight: 700; }
    .banner-chip { background: rgba(255,255,255,0.16); border: 1px solid rgba(255,255,255,0.3); color: #fff; padding: 1px 7px; border-radius: 999px; font-size: 6.6pt; }
    .banner h1 { font-size: 12.2pt; margin-top: 2px; }
    .part-bar { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1.5px solid #312e81; padding-bottom: 2px; margin-bottom: 4px; font-size: 8.8pt; font-weight: 700; color: #1e1b4b; }
    .part-sub { font-size: 7.2pt; color: #4338ca; font-weight: 600; }
    .section-heading { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1.5px solid #312e81; padding-bottom: 2px; margin-bottom: 5px; }
    .section-heading h2 { font-size: 9.6pt; color: #1e1b4b; }
    .section-sub { font-size: 7.5pt; color: #4338ca; font-weight: 700; }
    .page-break { page-break-before: always; break-before: page; }
    .formula-sec { margin-bottom: 4px; break-inside: avoid; }
    .formula-sec-title { display: flex; align-items: center; gap: 6px; font-size: 8.1pt; font-weight: 700; color: #0f172a; background: #eef2ff; border-left: 4px solid #4338ca; padding: 2.2px 8px; border-radius: 0 5px 5px 0; margin-bottom: 2.5px; }
    .formula-sec-num { display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 14px; border-radius: 3.5px; color: #fff; font-size: 6.6pt; font-weight: 800; padding: 0 4px; }
    .formula-sec-summary { font-size: 6.9pt; color: #334155; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 4px; padding: 2px 6px; margin-bottom: 3px; line-height: 1.24; }
    .formula-sec-visual { margin-bottom: 3px; text-align: center; }
    .formula-sec-visual svg { width: 100%; max-width: 100%; height: auto; max-height: 68px; display: block; }
    .formula-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; align-items: stretch; }
    .formula-card { display: flex; flex-direction: column; justify-content: space-between; border: 1px solid #cbd5e1; border-radius: 5px; padding: 3.5px 6px; background: #f8fafc; break-inside: avoid; }
    .formula-card-top { display: flex; flex-direction: column; gap: 1.5px; }
    .formula-card-foot { display: flex; flex-direction: column; gap: 1.5px; margin-top: 2px; }
    .formula-name { font-size: 7.3pt; font-weight: 700; color: #0f172a; }
    .formula-concept { font-size: 6.6pt; color: #334155; line-height: 1.2; }
    .formula-eq-list { display: flex; flex-direction: column; gap: 1.5px; margin: 1px 0; }
    .formula-eq-line { font-size: 7pt; font-weight: 600; color: #1e1b4b; background: #fff; border: 1px solid #e2e8f0; border-radius: 3px; padding: 1.3px 4.5px; line-height: 1.2; }
    .formula-vars { font-size: 6.2pt; color: #475569; line-height: 1.18; }
    .formula-example { font-size: 6.5pt; color: #065f46; background: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 3px; padding: 1.3px 4.5px; line-height: 1.18; }
    .formula-tip { font-size: 6.4pt; color: #92400e; background: #fffbeb; border: 1px solid #fde68a; border-radius: 3px; padding: 1.3px 4.5px; line-height: 1.18; }
    .ref-table-card { margin-top: 4px; border: 1px solid #cbd5e1; border-radius: 5.5px; overflow: hidden; background: #fff; break-inside: avoid; }
    .ref-table-head { background: #1e1b4b; color: #fff; font-size: 7.3pt; font-weight: 700; padding: 2.5px 8px; }
    .ref-table { width: 100%; border-collapse: collapse; font-size: 7.1pt; }
    .ref-table th { background: #f1f5f9; color: #334155; font-weight: 700; padding: 1.8px 5px; border-bottom: 1px solid #cbd5e1; text-align: center; }
    .ref-table td { padding: 1.6px 5px; border-bottom: 1px solid #e2e8f0; border-right: 1px solid #f1f5f9; text-align: center; }
    .ref-key { font-weight: 700; color: #1e1b4b; background: #f8fafc; }
    .ref-val { color: #334155; font-weight: 500; }
    .triplets-strip { padding: 4.5px 9px; background: #f8fafc; border-top: 1px solid #e2e8f0; font-size: 7.4pt; color: #1e293b; display: flex; flex-wrap: wrap; align-items: center; gap: 4.5px; }
    .triplet-pill { background: #e0e7ff; color: #312e81; font-weight: 700; padding: 1px 5.5px; border-radius: 3.5px; font-size: 7.2pt; }
  </style></head><body>
    <div class="banner">
      <div class="banner-strip"></div>
      <div class="banner-inner">
        <div class="banner-top">
          <span>EV • ExamVault AI • Quants Reference Handbook</span>
          <span class="banner-chip">${sheet.isFullMaster ? 'COMPLETE MASTER SHEET' : 'TOPIC CHEAT SHEET'}</span>
        </div>
        <h1>${escapeHtml(sheet.title)}</h1>
      </div>
    </div>
    ${bodyHtml}
  </body></html>`;

  return renderCustomHtmlToPdf(html, `${exam}_Formula_Sheet_${topic || 'Master'}`, (pdfPath) => buildFormulaSheetPdfKit(sheet, pdfPath));
}

/**
 * Combine multiple generated question sets into a Multi-Set Workbook PDF.
 */
async function generateWorkbookPDF({ title = 'ExamVault Revision Workbook', sets = [], mode = 'exam', includeOmr = true } = {}) {
  if (!Array.isArray(sets) || sets.length === 0) {
    throw new Error('No question sets selected for workbook.');
  }

  let runningQ = 1;
  const tocChapters = [];
  const combinedQuestions = [];

  for (const s of sets) {
    const qs = Array.isArray(s.questions) ? s.questions : [];
    if (qs.length === 0) continue;
    const startQ = runningQ;
    const endQ = runningQ + qs.length - 1;
    tocChapters.push({
      title: s.title || s.topic || 'Practice Set',
      exam: s.exam || 'General',
      subject: s.subject || 'Mixed',
      startQ,
      endQ,
      count: qs.length
    });
    qs.forEach(q => {
      combinedQuestions.push({
        ...q,
        sectionName: `${s.exam || 'Exam'} › ${s.title || s.topic || s.subject || 'Set'}`
      });
    });
    runningQ += qs.length;
  }

  if (combinedQuestions.length === 0) {
    throw new Error('Selected sets contain no questions.');
  }

  return generateQuestionsPDF({
    title,
    exam: 'Multi-Set Workbook',
    subject: `${tocChapters.length} Topics Combined`,
    topic: title,
    modelUsed: 'ExamVault Workbook',
    questions: combinedQuestions,
    mode,
    includeFormulaSheet: false,
    includeOmr,
    tocChapters
  });
}

/**
 * Monthly Current Affairs Digest + MCQs Compilation PDF
 */
async function generateCurrentAffairsMonthlyPDF({ monthLabel, digests = [] } = {}) {
  if (!Array.isArray(digests) || digests.length === 0) {
    throw new Error('No Current Affairs digests recorded for this month yet.');
  }

  const allQuestions = [];
  const daysHtml = digests.map(d => {
    const startIdx = allQuestions.length + 1;
    const qs = Array.isArray(d.questions) ? d.questions : [];
    qs.forEach(q => allQuestions.push({ ...q, sectionName: `Digest ${d.date}` }));
    return `
      <div class="day-card">
        <div class="day-head">📅 ${escapeHtml(d.date)} <span style="font-weight:500;color:#64748b;">(${d.bullets.length} Highlights • ${qs.length} MCQs)</span></div>
        <ul class="bullet-list">
          ${(d.bullets || []).map(b => `<li>${escapeHtml(b)}</li>`).join('')}
        </ul>
        ${qs.length > 0 ? `<div class="day-qs"><b>Practice MCQs (Q${startIdx}–Q${startIdx + qs.length - 1}):</b><br>
          ${qs.map((q, idx) => `<div class="mini-q"><b>Q${startIdx + idx}.</b> ${escapeHtml(q.question)}<br><span>A) ${escapeHtml(q.optionA)} &nbsp; B) ${escapeHtml(q.optionB)} &nbsp; C) ${escapeHtml(q.optionC)} &nbsp; D) ${escapeHtml(q.optionD)}</span></div>`).join('')}
        </div>` : ''}
      </div>`;
  }).join('');

  const keyHtml = allQuestions.length > 0 ? `
    <div style="page-break-before:always;">
      <h2 style="font-size:13pt;color:#1e1b4b;border-bottom:2px solid #312e81;padding-bottom:4px;margin-bottom:10px;">Answer Key &amp; Explanations</h2>
      ${allQuestions.map((q, idx) => `<div class="sol-item"><b>Q${idx + 1}. Answer: ${escapeHtml(q.correctAnswer)}</b> — ${escapeHtml(q.explanation || '')}</div>`).join('')}
    </div>` : '';

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Current Affairs Monthly — ${escapeHtml(monthLabel)}</title>
  <style>
    @page { size: A4; margin: 14mm; @bottom-right { content: "Page " counter(page) " of " counter(pages); font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans Tamil', 'Lohit Tamil', Arial, sans-serif; font-size: 8pt; color: #64748b; } }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans Tamil', 'Lohit Tamil', Arial, sans-serif; }
    body { color: #0f172a; line-height: 1.48; font-size: 9.5pt; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .banner { background: linear-gradient(135deg,#1e1b4b,#0369a1); color: #fff; padding: 15px 18px; border-radius: 9px; margin-bottom: 14px; }
    .banner h1 { font-size: 15pt; margin-top: 3px; }
    .day-card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 11px 14px; margin-bottom: 11px; break-inside: avoid; }
    .day-head { font-weight: 700; font-size: 10.5pt; color: #1e1b4b; border-bottom: 1px solid #e2e8f0; padding-bottom: 5px; margin-bottom: 7px; }
    .bullet-list { padding-left: 18px; margin-bottom: 8px; }
    .bullet-list li { margin-bottom: 3px; }
    .day-qs { background: #f8fafc; border-radius: 6px; padding: 8px 10px; border: 1px solid #e2e8f0; }
    .mini-q { margin-top: 6px; font-size: 9pt; }
    .sol-item { border: 1px solid #e2e8f0; border-radius: 6px; padding: 7px 10px; margin-bottom: 6px; font-size: 9pt; break-inside: avoid; }
  </style></head><body>
    <div class="banner"><div style="font-size:8pt;color:#bae6fd;font-weight:700;letter-spacing:0.6px;">EXAMVAULT • MONTHLY CURRENT AFFAIRS COMPILATION</div><h1>${escapeHtml(monthLabel)} Digest &amp; Question Bank</h1><div style="font-size:8.5pt;color:#e0f2fe;margin-top:3px;">${digests.length} Daily Digests • ${allQuestions.length} Practice MCQs</div></div>
    ${daysHtml}
    ${keyHtml}
  </body></html>`;

  return renderCustomHtmlToPdf(html, `Current_Affairs_${monthLabel}`, async (pdfPath) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);
    const { regularFont, boldFont, hasUnicodeFont } = registerPdfKitFonts(doc, true);
    const s = (v) => sanitizePdfKitText(v, hasUnicodeFont);
    doc.font(boldFont).fontSize(15).text(s(`Current Affairs Compilation — ${monthLabel}`));
    doc.moveDown(0.6);
    digests.forEach(d => {
      doc.font(boldFont).fontSize(11).text(s(d.date));
      (d.bullets || []).forEach(b => doc.font(regularFont).fontSize(9.5).text(s(`• ${b}`)));
      doc.moveDown(0.4);
    });
    doc.end();
    await new Promise((res, rej) => { stream.on('finish', res); stream.on('error', rej); });
  });
}

/**
 * Daily Vocab / Thirukkural Booster PDF
 */
async function generateVocabBoosterPDF({ title, medium = 'English', items = [], questions = [] } = {}) {
  const cardsHtml = (items || []).map((it, idx) => `
    <div class="vocab-card">
      <div class="vocab-head"><span class="vocab-idx">#${idx + 1}</span> <b>${escapeHtml(it.term || it.kural || '')}</b></div>
      <div class="vocab-meaning">${escapeHtml(it.meaning || '')}</div>
      ${it.extra ? `<div class="vocab-extra">${escapeHtml(it.extra)}</div>` : ''}
    </div>`).join('');

  const qsHtml = (questions || []).map((q, idx) => `
    <div class="q-mini">
      <div><b>Q${idx + 1}.</b> ${escapeHtml(q.question)}</div>
      <div class="q-opts">A) ${escapeHtml(q.optionA)} &nbsp;|&nbsp; B) ${escapeHtml(q.optionB)} &nbsp;|&nbsp; C) ${escapeHtml(q.optionC)} &nbsp;|&nbsp; D) ${escapeHtml(q.optionD)}</div>
      <div class="q-ans">✓ Answer: <b>${escapeHtml(q.correctAnswer)}</b> — ${escapeHtml(q.explanation || '')}</div>
    </div>`).join('');

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>${escapeHtml(title)}</title>
  <style>
    @page { size: A4; margin: 13mm; @bottom-right { content: "Page " counter(page) " of " counter(pages); font-family: 'Segoe UI','Nirmala UI','Noto Sans Tamil','Lohit Tamil',Arial,sans-serif; font-size: 8pt; color: #64748b; } }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', 'Nirmala UI', 'Noto Sans Tamil', 'Lohit Tamil', Arial, sans-serif; }
    body { color: #0f172a; font-size: 9.4pt; line-height: 1.48; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .banner { background: linear-gradient(135deg,#312e81,#7c3aed); color: #fff; padding: 13px 16px; border-radius: 9px; margin-bottom: 12px; }
    .banner h1 { font-size: 14pt; margin-top: 3px; }
    .vocab-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 14px; }
    .vocab-card { border: 1px solid #cbd5e1; border-left: 3.5px solid #7c3aed; border-radius: 6px; padding: 8px 10px; background: #f8fafc; break-inside: avoid; }
    .vocab-head { font-size: 9.6pt; color: #1e1b4b; margin-bottom: 3px; }
    .vocab-idx { background: #ede9fe; color: #5b21b6; font-size: 7.8pt; font-weight: 700; padding: 1px 5px; border-radius: 4px; margin-right: 4px; }
    .vocab-meaning { font-size: 8.8pt; color: #334155; }
    .vocab-extra { font-size: 8.2pt; color: #0369a1; margin-top: 3px; }
    .q-mini { border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px 10px; margin-bottom: 7px; break-inside: avoid; }
    .q-opts { margin: 4px 0; color: #334155; font-size: 8.8pt; }
    .q-ans { color: #047857; font-size: 8.6pt; }
  </style></head><body>
    <div class="banner"><div style="font-size:8pt;color:#ddd6fe;font-weight:700;">EXAMVAULT DAILY BOOSTER (${escapeHtml(medium)})</div><h1>${escapeHtml(title)}</h1></div>
    <div class="vocab-grid">${cardsHtml}</div>
    ${qsHtml ? `<h2 style="font-size:11.5pt;color:#1e1b4b;margin-bottom:8px;border-bottom:1.5px solid #312e81;padding-bottom:3px;">Practice Drill</h2>${qsHtml}` : ''}
  </body></html>`;

  return renderCustomHtmlToPdf(html, title || 'Daily_Booster', async (pdfPath) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);
    const { regularFont, boldFont, hasUnicodeFont } = registerPdfKitFonts(doc, true);
    const s = (v) => sanitizePdfKitText(v, hasUnicodeFont);
    doc.font(boldFont).fontSize(14).text(s(title || 'Daily Booster'));
    (items || []).forEach((it, idx) => doc.font(regularFont).fontSize(9.5).text(s(`${idx + 1}. ${it.term || it.kural || ''} — ${it.meaning || ''}`)));
    doc.end();
    await new Promise((res, rej) => { stream.on('finish', res); stream.on('error', rej); });
  });
}

module.exports = {
  generateQuestionsPDF,
  generateFormulaSheetPDF,
  generateWorkbookPDF,
  generateCurrentAffairsMonthlyPDF,
  generateVocabBoosterPDF,
  buildQuestionsHtml,
  findBrowserExecutable,
  buildPdfWithPdfKit,
  buildFormulaSheetPdfKit
};
