const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');

function escapeXml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CHART_COLORS = ['#4f46e5', '#06b6d4', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#ef4444'];

/**
 * Render a Bar Chart SVG from { title, labels: [], values: [], unit?: '', series?: [{ name, values }] }
 */
function renderBarChartSvg(spec) {
  const labels = Array.isArray(spec.labels) ? spec.labels : [];
  const series = Array.isArray(spec.series) && spec.series.length > 0
    ? spec.series
    : [{ name: spec.unit || 'Value', values: Array.isArray(spec.values) ? spec.values : [] }];

  if (labels.length === 0 || series[0].values.length === 0) return '';

  const width = 560;
  const height = 250;
  const padLeft = 52;
  const padRight = 22;
  const padTop = 36;
  const padBottom = series.length > 1 ? 58 : 42;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const allVals = series.flatMap(s => s.values.map(v => Number(v) || 0));
  const maxVal = Math.max(1, ...allVals) * 1.15;

  // Gridlines (5 ticks)
  let gridSvg = '';
  for (let t = 0; t <= 4; t++) {
    const val = (maxVal * t) / 4;
    const y = padTop + plotH - (plotH * t) / 4;
    const labelVal = maxVal >= 10 ? Math.round(val) : Number(val.toFixed(1));
    gridSvg += `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1" />`;
    gridSvg += `<text x="${padLeft - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="9.5" fill="#64748b">${labelVal}</text>`;
  }

  const groupW = plotW / labels.length;
  const barGap = 4;
  const maxBarW = Math.min(34, (groupW - 14) / series.length);
  const totalBarsW = series.length * maxBarW + (series.length - 1) * barGap;

  let barsSvg = '';
  labels.forEach((lbl, gIdx) => {
    const groupStartX = padLeft + gIdx * groupW + (groupW - totalBarsW) / 2;
    series.forEach((s, sIdx) => {
      const val = Number(s.values[gIdx]) || 0;
      const barH = Math.max(2, (val / maxVal) * plotH);
      const x = groupStartX + sIdx * (maxBarW + barGap);
      const y = padTop + plotH - barH;
      const color = CHART_COLORS[sIdx % CHART_COLORS.length];
      barsSvg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${maxBarW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="${color}" />`;
      barsSvg += `<text x="${(x + maxBarW / 2).toFixed(1)}" y="${(y - 4).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" fill="#1e293b">${escapeXml(val)}</text>`;
    });
    const lblX = padLeft + gIdx * groupW + groupW / 2;
    barsSvg += `<text x="${lblX.toFixed(1)}" y="${(padTop + plotH + 15).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="600" fill="#334155">${escapeXml(String(lbl).slice(0, 14))}</text>`;
  });

  let legendSvg = '';
  if (series.length > 1) {
    let lx = padLeft;
    const ly = height - 12;
    series.forEach((s, idx) => {
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      legendSvg += `<rect x="${lx}" y="${ly - 8}" width="10" height="10" rx="2" fill="${color}" />`;
      legendSvg += `<text x="${lx + 14}" y="${ly}" font-size="9.5" fill="#334155">${escapeXml(s.name || `Series ${idx + 1}`)}</text>`;
      lx += 95;
    });
  }

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:560px;height:auto;display:block;margin:6px auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;" xmlns="http://www.w3.org/2000/svg">
    <text x="${width / 2}" y="20" text-anchor="middle" font-size="11.5" font-weight="700" fill="#1e1b4b">${escapeXml(spec.title || 'Data Chart')}${spec.unit ? ` (${escapeXml(spec.unit)})` : ''}</text>
    ${gridSvg}
    <line x1="${padLeft}" y1="${padTop}" x2="${padLeft}" y2="${padTop + plotH}" stroke="#94a3b8" stroke-width="1.2" />
    <line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" stroke="#94a3b8" stroke-width="1.2" />
    ${barsSvg}
    ${legendSvg}
  </svg>`;
}

/**
 * Render a Line Chart SVG from { title, labels: [], values: [], series?: [...] }
 */
function renderLineChartSvg(spec) {
  const labels = Array.isArray(spec.labels) ? spec.labels : [];
  const series = Array.isArray(spec.series) && spec.series.length > 0
    ? spec.series
    : [{ name: spec.unit || 'Trend', values: Array.isArray(spec.values) ? spec.values : [] }];

  if (labels.length < 2 || series[0].values.length < 2) return renderBarChartSvg(spec);

  const width = 560;
  const height = 245;
  const padLeft = 52;
  const padRight = 24;
  const padTop = 36;
  const padBottom = series.length > 1 ? 56 : 40;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const allVals = series.flatMap(s => s.values.map(v => Number(v) || 0));
  const maxVal = Math.max(1, ...allVals) * 1.15;

  let gridSvg = '';
  for (let t = 0; t <= 4; t++) {
    const val = (maxVal * t) / 4;
    const y = padTop + plotH - (plotH * t) / 4;
    const labelVal = maxVal >= 10 ? Math.round(val) : Number(val.toFixed(1));
    gridSvg += `<line x1="${padLeft}" y1="${y.toFixed(1)}" x2="${width - padRight}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1" />`;
    gridSvg += `<text x="${padLeft - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" font-size="9.5" fill="#64748b">${labelVal}</text>`;
  }

  let linesSvg = '';
  const stepX = plotW / Math.max(1, labels.length - 1);
  labels.forEach((lbl, idx) => {
    const x = padLeft + idx * stepX;
    linesSvg += `<text x="${x.toFixed(1)}" y="${(padTop + plotH + 15).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="600" fill="#334155">${escapeXml(String(lbl).slice(0, 12))}</text>`;
  });

  series.forEach((s, sIdx) => {
    const color = CHART_COLORS[sIdx % CHART_COLORS.length];
    const pts = s.values.map((v, idx) => {
      const val = Number(v) || 0;
      const x = padLeft + idx * stepX;
      const y = padTop + plotH - (val / maxVal) * plotH;
      return { x, y, val };
    });
    const pathD = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    linesSvg += `<path d="${pathD}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" />`;
    pts.forEach(p => {
      linesSvg += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="#ffffff" stroke="${color}" stroke-width="2.2" />`;
      linesSvg += `<text x="${p.x.toFixed(1)}" y="${(p.y - 8).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" fill="#1e293b">${escapeXml(p.val)}</text>`;
    });
  });

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:560px;height:auto;display:block;margin:6px auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;" xmlns="http://www.w3.org/2000/svg">
    <text x="${width / 2}" y="20" text-anchor="middle" font-size="11.5" font-weight="700" fill="#1e1b4b">${escapeXml(spec.title || 'Trend Chart')}${spec.unit ? ` (${escapeXml(spec.unit)})` : ''}</text>
    ${gridSvg}
    <line x1="${padLeft}" y1="${padTop}" x2="${padLeft}" y2="${padTop + plotH}" stroke="#94a3b8" stroke-width="1.2" />
    <line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" stroke="#94a3b8" stroke-width="1.2" />
    ${linesSvg}
  </svg>`;
}

/**
 * Render a Pie Chart SVG from { title, labels: [], values: [], unit?: '%' }
 */
function renderPieChartSvg(spec) {
  const labels = Array.isArray(spec.labels) ? spec.labels : [];
  const values = Array.isArray(spec.values) ? spec.values.map(v => Math.max(0, Number(v) || 0)) : [];
  const total = values.reduce((a, b) => a + b, 0);
  if (labels.length === 0 || total <= 0) return '';

  const width = 520;
  const height = 225;
  const cx = 135;
  const cy = 120;
  const r = 78;

  let startAngle = -Math.PI / 2;
  let slicesSvg = '';
  let legendSvg = '';

  values.forEach((val, idx) => {
    const frac = val / total;
    const angle = frac * Math.PI * 2;
    const endAngle = startAngle + angle;
    const x1 = cx + r * Math.cos(startAngle);
    const y1 = cy + r * Math.sin(startAngle);
    const x2 = cx + r * Math.cos(endAngle);
    const y2 = cy + r * Math.sin(endAngle);
    const largeArc = angle > Math.PI ? 1 : 0;
    const color = CHART_COLORS[idx % CHART_COLORS.length];

    if (values.length === 1) {
      slicesSvg += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" />`;
    } else {
      slicesSvg += `<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${color}" stroke="#ffffff" stroke-width="1.8" />`;
    }

    const mid = startAngle + angle / 2;
    const lx = cx + r * 0.62 * Math.cos(mid);
    const ly = cy + r * 0.62 * Math.sin(mid);
    const pct = Math.round(frac * 100);
    if (pct >= 6) {
      slicesSvg += `<text x="${lx.toFixed(1)}" y="${(ly + 3).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#ffffff">${pct}%</text>`;
    }

    const legY = 58 + idx * 23;
    if (legY < height - 10) {
      legendSvg += `<rect x="250" y="${legY - 9}" width="11" height="11" rx="2.5" fill="${color}" />`;
      legendSvg += `<text x="268" y="${legY}" font-size="10" fill="#1e293b">${escapeXml(labels[idx] || `Item ${idx + 1}`)}: <tspan font-weight="700">${escapeXml(val)}${spec.unit ? escapeXml(spec.unit) : ''}</tspan></text>`;
    }

    startAngle = endAngle;
  });

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:520px;height:auto;display:block;margin:6px auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;" xmlns="http://www.w3.org/2000/svg">
    <text x="${width / 2}" y="22" text-anchor="middle" font-size="11.5" font-weight="700" fill="#1e1b4b">${escapeXml(spec.title || 'Distribution')}</text>
    ${slicesSvg}
    ${legendSvg}
  </svg>`;
}

/**
 * Render Geometry SVG diagrams (triangle, right_triangle, circle, rectangle)
 */
function renderGeometrySvg(spec) {
  const shape = String(spec.shape || spec.type || 'triangle').toLowerCase();
  const labels = spec.labels || {};
  const title = spec.title || 'Geometry Diagram';

  let shapeSvg = '';
  if (shape.includes('circle')) {
    shapeSvg = `
      <circle cx="150" cy="100" r="65" fill="#eef2ff" stroke="#312e81" stroke-width="2.2" />
      <circle cx="150" cy="100" r="3" fill="#dc2626" />
      <line x1="150" y1="100" x2="215" y2="100" stroke="#4f46e5" stroke-width="1.8" stroke-dasharray="4 3" />
      <text x="142" y="96" font-size="10.5" font-weight="700" fill="#dc2626">${escapeXml(labels.center || 'O')}</text>
      <text x="182" y="94" text-anchor="middle" font-size="10.5" font-weight="700" fill="#312e81">${escapeXml(labels.radius || 'r')}</text>
      ${labels.chord ? `<line x1="102" y1="144" x2="198" y2="144" stroke="#0284c7" stroke-width="2" /><text x="150" y="158" text-anchor="middle" font-size="10" font-weight="600" fill="#0369a1">${escapeXml(labels.chord)}</text>` : ''}
    `;
  } else if (shape.includes('rect') || shape.includes('square')) {
    shapeSvg = `
      <rect x="75" y="45" width="160" height="96" fill="#eef2ff" stroke="#312e81" stroke-width="2.2" />
      <line x1="75" y1="141" x2="235" y2="45" stroke="#0284c7" stroke-width="1.5" stroke-dasharray="4 3" />
      <text x="155" y="157" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e293b">${escapeXml(labels.length || labels.base || 'l')}</text>
      <text x="64" y="97" text-anchor="end" font-size="10.5" font-weight="700" fill="#1e293b">${escapeXml(labels.breadth || labels.height || 'b')}</text>
      ${labels.diagonal ? `<text x="162" y="88" font-size="10" font-weight="600" fill="#0369a1">${escapeXml(labels.diagonal)}</text>` : ''}
    `;
  } else if (shape.includes('right')) {
    shapeSvg = `
      <polygon points="80,40 80,150 230,150" fill="#eef2ff" stroke="#312e81" stroke-width="2.2" stroke-linejoin="round" />
      <polyline points="80,136 94,136 94,150" fill="none" stroke="#312e81" stroke-width="1.5" />
      <text x="72" y="38" font-size="10.5" font-weight="700" fill="#1e1b4b">${escapeXml(labels.A || 'A')}</text>
      <text x="68" y="158" font-size="10.5" font-weight="700" fill="#1e1b4b">${escapeXml(labels.B || 'B')}</text>
      <text x="235" y="158" font-size="10.5" font-weight="700" fill="#1e1b4b">${escapeXml(labels.C || 'C')}</text>
      <text x="68" y="98" text-anchor="end" font-size="10" font-weight="600" fill="#334155">${escapeXml(labels.height || labels.sideAB || 'h')}</text>
      <text x="155" y="166" text-anchor="middle" font-size="10" font-weight="600" fill="#334155">${escapeXml(labels.base || labels.sideBC || 'b')}</text>
      <text x="164" y="88" font-size="10" font-weight="600" fill="#0369a1">${escapeXml(labels.hypotenuse || labels.sideAC || '')}</text>
    `;
  } else {
    shapeSvg = `
      <polygon points="150,36 72,152 228,152" fill="#eef2ff" stroke="#312e81" stroke-width="2.2" stroke-linejoin="round" />
      <text x="150" y="28" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e1b4b">${escapeXml(labels.A || 'A')}</text>
      <text x="62" y="160" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e1b4b">${escapeXml(labels.B || 'B')}</text>
      <text x="238" y="160" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e1b4b">${escapeXml(labels.C || 'C')}</text>
      <text x="150" y="168" text-anchor="middle" font-size="10" font-weight="600" fill="#334155">${escapeXml(labels.base || labels.sideBC || '')}</text>
      <text x="98" y="94" text-anchor="end" font-size="10" font-weight="600" fill="#334155">${escapeXml(labels.sideAB || '')}</text>
      <text x="202" y="94" text-anchor="start" font-size="10" font-weight="600" fill="#334155">${escapeXml(labels.sideAC || '')}</text>
    `;
  }

  return `<svg viewBox="0 0 300 185" width="280" height="172" style="display:block;margin:6px auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;" xmlns="http://www.w3.org/2000/svg">
    <text x="150" y="16" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e1b4b">${escapeXml(title)}</text>
    ${shapeSvg}
  </svg>`;
}

/**
 * Render clean HTML Table from { title, headers: [], rows: [[]] }
 */
function renderDataTableHtml(spec) {
  const headers = Array.isArray(spec.headers) ? spec.headers : [];
  const rows = Array.isArray(spec.rows) ? spec.rows : [];
  if (headers.length === 0 && rows.length === 0) return '';

  const thead = headers.length > 0
    ? `<thead><tr>${headers.map(h => `<th>${escapeXml(h)}</th>`).join('')}</tr></thead>`
    : '';
  const tbody = `<tbody>${rows.map(r => `<tr>${(Array.isArray(r) ? r : [r]).map(c => `<td>${escapeXml(c)}</td>`).join('')}</tr>`).join('')}</tbody>`;

  return `<div class="di-table-wrap">
    ${spec.title ? `<div class="di-table-title">${escapeXml(spec.title)}</div>` : ''}
    <table class="di-table">${thead}${tbody}</table>
  </div>`;
}

/**
 * Auto-detect Markdown/pipe-delimited tables inside question/context text.
 */
function parseMarkdownTableFromText(text) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  const pipeLines = lines.filter(l => (l.match(/\|/g) || []).length >= 2);
  if (pipeLines.length < 2) return null;

  const parseRow = (line) => line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  const rows = [];
  let headers = null;

  for (const line of pipeLines) {
    if (/^\|?[\s:-]+\|[\s|:-]+$/.test(line)) continue; // separator |---|---|
    const cells = parseRow(line);
    if (!headers) headers = cells;
    else rows.push(cells);
  }
  if (!headers || rows.length === 0) return null;
  return { type: 'table', title: 'Data Table', headers, rows };
}

/**
 * Render any visual spec (or extracted table) to HTML/SVG string for PDFs or PNG conversion.
 */
function renderVisualHtml(q) {
  let spec = q && q.visual ? q.visual : null;
  if (!spec) {
    spec = parseMarkdownTableFromText(q?.context || q?.question || '');
  }
  if (!spec || typeof spec !== 'object') return '';

  const t = String(spec.type || '').toLowerCase();
  if (t === 'bar') return renderBarChartSvg(spec);
  if (t === 'line') return renderLineChartSvg(spec);
  if (t === 'pie') return renderPieChartSvg(spec);
  if (t === 'table') return renderDataTableHtml(spec);
  if (t === 'geometry' || t === 'triangle' || t === 'right_triangle' || t === 'circle' || t === 'rectangle') {
    return renderGeometrySvg(spec);
  }
  return '';
}

/**
 * Render an SVG/table visual into a temporary PNG using Edge headless for Telegram sendPhoto.
 */
async function renderVisualToPng(q, browserPath) {
  const visualHtml = renderVisualHtml(q);
  if (!visualHtml || !browserPath || !fs.existsSync(browserPath)) return null;

  const tempDir = path.join(os.tmpdir(), 'examvault_visuals');
  fs.mkdirSync(tempDir, { recursive: true });
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const htmlPath = path.join(tempDir, `vis_${stamp}.html`);
  const pngPath = path.join(tempDir, `vis_${stamp}.png`);

  const doc = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{margin:0;padding:12px;background:#ffffff;font-family:'Segoe UI',Arial,sans-serif;}
    .di-table-wrap{border:1px solid #cbd5e1;border-radius:8px;overflow:hidden;background:#fff;}
    .di-table-title{background:#eef2ff;color:#1e1b4b;font-weight:700;font-size:13px;padding:7px 12px;}
    .di-table{width:100%;border-collapse:collapse;font-size:12px;}
    .di-table th{background:#f1f5f9;color:#1e293b;text-align:left;padding:6px 10px;border-bottom:1.5px solid #cbd5e1;}
    .di-table td{padding:6px 10px;border-bottom:1px solid #e2e8f0;color:#334155;}
  </style></head><body><div id="wrap" style="display:inline-block;min-width:460px;">${visualHtml}</div></body></html>`;

  fs.writeFileSync(htmlPath, doc, 'utf8');

  try {
    await new Promise((resolve, reject) => {
      execFile(browserPath, [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--window-size=640,400',
        `--screenshot=${pngPath}`,
        pathToFileURL(htmlPath).href
      ], { timeout: 20000 }, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
    if (!fs.existsSync(pngPath) || fs.statSync(pngPath).size === 0) return null;
    return {
      pngPath,
      cleanup: () => {
        try { if (fs.existsSync(htmlPath)) fs.unlinkSync(htmlPath); } catch (e) { }
        try { if (fs.existsSync(pngPath)) fs.unlinkSync(pngPath); } catch (e) { }
      }
    };
  } catch (e) {
    try { if (fs.existsSync(htmlPath)) fs.unlinkSync(htmlPath); } catch (err) { }
    return null;
  }
}

// ==================== QUANTS FORMULA CHEAT SHEET CATALOG ====================

const QUANTS_FORMULA_SECTIONS = [
  {
    key: 'percentage',
    num: '01',
    accent: '#4f46e5',
    bgTint: '#eef2ff',
    group: 'arithmetic',
    keywords: ['percent', 'percentage', 'ratio', 'proportion', 'partnership', 'average', 'mixture', 'alligation', 'di', 'data interpretation'],
    title: 'Percentage, Ratio, Averages & Alligation',
    conceptSummary: 'Percentages express change per 100; Ratios compare quantities in the same unit; Alligation finds the mixing proportion of two items to achieve a target average.',
    conceptSvg: `<svg viewBox="0 0 540 76" width="100%" style="max-width:540px;height:auto;display:block;margin:4px auto;background:#ffffff;border:1px solid #c7d2fe;border-radius:6px;" xmlns="http://www.w3.org/2000/svg">
      <text x="12" y="16" font-size="9" font-weight="700" fill="#312e81">VISUAL: ALLIGATION CROSS METHOD (Mixing Two Quantities)</text>
      <rect x="20" y="24" width="110" height="20" rx="4" fill="#eef2ff" stroke="#818cf8"/><text x="75" y="37" text-anchor="middle" font-size="8.5" font-weight="700" fill="#1e1b4b">Cheaper (C)</text>
      <rect x="255" y="24" width="110" height="20" rx="4" fill="#eef2ff" stroke="#818cf8"/><text x="310" y="37" text-anchor="middle" font-size="8.5" font-weight="700" fill="#1e1b4b">Dearer (D)</text>
      <rect x="148" y="36" width="90" height="20" rx="4" fill="#4f46e5"/><text x="193" y="49" text-anchor="middle" font-size="8.5" font-weight="700" fill="#ffffff">Mean (M)</text>
      <line x1="130" y1="34" x2="148" y2="44" stroke="#6366f1" stroke-width="1.4"/><line x1="255" y1="34" x2="238" y2="44" stroke="#6366f1" stroke-width="1.4"/>
      <text x="455" y="36" text-anchor="middle" font-size="8.5" font-weight="700" fill="#047857">Mix Ratio (C : D)</text>
      <text x="455" y="51" text-anchor="middle" font-size="9" font-weight="800" fill="#1e1b4b">(D − M) : (M − C)</text>
      <text x="193" y="69" text-anchor="middle" font-size="7.8" fill="#475569">Ex: Mix ₹40/kg &amp; ₹70/kg rice for ₹50/kg ⇒ (70−50) : (50−40) = 20 : 10 = 2 : 1</text>
    </svg>`,
    items: [
      {
        name: 'Successive % Change & Reverse %',
        concept: 'Use when two percentage changes happen sequentially on the same value, or to find how much less B is when A is x% more.',
        formulas: [
          'Net % = x + y + (xy / 100)',
          'A is +x% more than B  ⇒  B is [x / (100 + x)] × 100% less'
        ],
        vars: 'x, y = % changes (+ for increase, − for decrease)',
        example: 'Price +20% then −10% ⇒ Net = 20 − 10 + (20×−10)/100 = +8% increase.',
        tip: 'If +25% up, then 25/125 = 20% down restores the original value.'
      },
      {
        name: 'Population / Depreciation (n years)',
        concept: 'Applies compound growth or decay over n equal time periods at a constant rate R% per period.',
        formulas: [
          'Value after n yrs = P × (1 ± R/100)ⁿ',
          'Value n yrs ago = P / (1 ± R/100)ⁿ'
        ],
        vars: 'P = Present value, R = Annual rate %, n = Years',
        example: 'Machine worth ₹10,000 depreciates 10%/yr for 2 yrs ⇒ 10000 × 0.9² = ₹8,100.',
        tip: 'Use + for population/growth and − for depreciation.'
      },
      {
        name: 'Ratio, Proportion & Partnership',
        concept: 'In partnerships, profit is shared directly in proportion to both the money invested and the duration it stayed invested.',
        formulas: [
          'Mean Prop. = √(ab)   |   Third Prop. = b² / a   |   Fourth = (bc)/a',
          'Profit Ratio = (Capital₁ × Time₁) : (Capital₂ × Time₂)'
        ],
        vars: 'a, b, c = quantities in proportion',
        example: 'A puts ₹4,000 for 12m, B puts ₹6,000 for 8m ⇒ Profit ratio = 48k : 48k = 1 : 1.',
        tip: 'Convert all time durations to the same unit (months or years) first.'
      },
      {
        name: 'Weighted Average & Replacement',
        concept: 'When x litres are drawn from V litres of pure liquid and replaced with water n times, concentration drops geometrically.',
        formulas: [
          'Weighted Avg = (n₁A₁ + n₂A₂) / (n₁ + n₂)',
          'Pure Left after n ops = V × (1 − x / V)ⁿ'
        ],
        vars: 'V = Total capacity, x = Replaced per step, n = Operations',
        example: '40L pure milk, 4L replaced with water twice ⇒ Milk left = 40 × (1 − 4/40)² = 32.4L.',
        tip: 'Notice (1 − x/V) is the fraction of original liquid kept after each step.'
      }
    ]
  },
  {
    key: 'profit',
    num: '02',
    accent: '#059669',
    bgTint: '#ecfdf5',
    group: 'arithmetic',
    keywords: ['profit', 'loss', 'discount', 'si', 'ci', 'interest', 'simple', 'compound', 'installment'],
    title: 'Profit & Loss, Discount, SI & CI',
    conceptSummary: 'CP is your cost; MP is the tag price; SP is what the customer pays. SI grows linearly on original Principal, while CI earns interest on previous interest.',
    conceptSvg: `<svg viewBox="0 0 540 68" width="100%" style="max-width:540px;height:auto;display:block;margin:4px auto;background:#ffffff;border:1px solid #a7f3d0;border-radius:6px;" xmlns="http://www.w3.org/2000/svg">
      <text x="12" y="15" font-size="9" font-weight="700" fill="#065f46">VISUAL: CP → SP → MP PRICING CHAIN</text>
      <rect x="20" y="23" width="115" height="22" rx="5" fill="#ecfdf5" stroke="#10b981"/><text x="77" y="37" text-anchor="middle" font-size="8.5" font-weight="700" fill="#064e3b">Cost Price (CP)</text>
      <rect x="210" y="23" width="120" height="22" rx="5" fill="#059669"/><text x="270" y="37" text-anchor="middle" font-size="8.5" font-weight="700" fill="#ffffff">Selling Price (SP)</text>
      <rect x="405" y="23" width="115" height="22" rx="5" fill="#ecfdf5" stroke="#10b981"/><text x="462" y="37" text-anchor="middle" font-size="8.5" font-weight="700" fill="#064e3b">Marked Price (MP)</text>
      <line x1="135" y1="34" x2="208" y2="34" stroke="#059669" stroke-width="1.6"/><text x="171" y="30" text-anchor="middle" font-size="7.5" font-weight="700" fill="#047857">+Profit%</text>
      <line x1="405" y1="34" x2="332" y2="34" stroke="#dc2626" stroke-width="1.6"/><text x="369" y="30" text-anchor="middle" font-size="7.5" font-weight="700" fill="#b91c1c">−Discount%</text>
      <text x="270" y="60" text-anchor="middle" font-size="7.8" fill="#334155">Key Bridge:  CP × (100 + Profit%) = SP = MP × (100 − Discount%)</text>
    </svg>`,
    items: [
      {
        name: 'Profit, Loss & Marked Price Bridge',
        concept: 'Both CP + Profit% and MP − Discount% lead to the exact same Selling Price (SP), giving a direct CP:MP ratio.',
        formulas: [
          'Profit % = ((SP − CP) / CP) × 100',
          'CP / MP = (100 − Discount%) / (100 ± Profit/Loss%)'
        ],
        vars: 'CP = Cost Price, SP = Selling Price, MP = Marked Price',
        example: '20% discount still yields 20% profit ⇒ CP/MP = (100−20)/(100+20) = 80/120 = 2/3.',
        tip: 'Profit/Loss is always on CP; Discount is always on MP.'
      },
      {
        name: 'Dishonest Dealer & Successive Discount',
        concept: 'If a seller gives less weight than billed, the profit is earned on the actual weight delivered, not the billed weight.',
        formulas: [
          'Gain % = (Error / True Weight Delivered) × 100',
          'Net Discount = d₁ + d₂ − (d₁ × d₂) / 100'
        ],
        vars: 'Error = Billed − Delivered weight; d₁, d₂ = Discounts %',
        example: 'Uses 800g for 1kg ⇒ Error = 200g ⇒ Gain = (200/800)×100 = 25%.',
        tip: 'Two successive discounts of 20% & 10% = 20+10−2 = 28% (not 30%).'
      },
      {
        name: 'Simple Interest (SI) vs Compound Interest (CI)',
        concept: 'SI adds the same interest every year; CI compounds interest onto Principal every cycle (yearly/half-yearly).',
        formulas: [
          'SI = (P × R × T) / 100   |   Amount = P + SI',
          'CI Amount = P × (1 + R/100)ᵀ   (Half-yearly: R/2, 2T)'
        ],
        vars: 'P = Principal, R = Rate % p.a., T = Time in years',
        example: '₹1,000 at 10% for 2 yrs: SI = ₹200 (100+100), CI = ₹210 (100+110).',
        tip: 'At SI, if money becomes n times in T yrs: (n − 1) × 100 = R × T.'
      },
      {
        name: 'CI − SI Difference Shortcut (2 & 3 Years)',
        concept: 'The extra amount in CI over SI in Year 2 is simply interest earned on Year 1’s SI.',
        formulas: [
          '2 Years:  CI − SI = P × (R / 100)²',
          '3 Years:  CI − SI = P × (R / 100)² × (3 + R / 100)'
        ],
        vars: 'CI − SI = Difference between CI & SI for same P, R, T',
        example: 'P = ₹5,000, R = 10%, T = 2 yrs ⇒ CI − SI = 5000 × (0.1)² = ₹50.',
        tip: 'For 2 yrs, CI / SI = (200 + R) / 200.'
      }
    ]
  },
  {
    key: 'work_speed',
    num: '03',
    accent: '#0284c7',
    bgTint: '#f0f9ff',
    group: 'arithmetic',
    keywords: ['time', 'work', 'pipe', 'cistern', 'speed', 'distance', 'train', 'boat', 'stream', 'race'],
    title: 'Time & Work, Speed, Trains & Boats',
    conceptSummary: 'Work = Rate × Time (assume Total Work = LCM of days). Speed = Distance / Time; in moving frames (trains/boats), add speeds in opposite motion and subtract in same direction.',
    conceptSvg: `<svg viewBox="0 0 540 66" width="100%" style="max-width:540px;height:auto;display:block;margin:4px auto;background:#ffffff;border:1px solid #bae6fd;border-radius:6px;" xmlns="http://www.w3.org/2000/svg">
      <text x="12" y="15" font-size="9" font-weight="700" fill="#0369a1">VISUAL: BOAT &amp; STREAM SPEEDS (Boat = u, Stream = v)</text>
      <rect x="20" y="23" width="235" height="22" rx="5" fill="#e0f2fe" stroke="#0284c7"/><text x="137" y="37" text-anchor="middle" font-size="8.5" font-weight="700" fill="#0c4a6e">Downstream (With Flow): D = u + v  →→</text>
      <rect x="285" y="23" width="235" height="22" rx="5" fill="#fff7ed" stroke="#ea580c"/><text x="402" y="37" text-anchor="middle" font-size="8.5" font-weight="700" fill="#7c2d12">Upstream (Against Flow): U = u − v  ←→</text>
      <text x="270" y="58" text-anchor="middle" font-size="7.8" fill="#334155">Reverse Recovery:  Still Water u = (D + U) / 2   |   Stream Speed v = (D − U) / 2</text>
    </svg>`,
    items: [
      {
        name: 'Chain Rule (MDH) & Combined Work',
        concept: 'Total man-hours needed per unit of work stay constant. For A & B, use LCM of their days as Total Work to avoid fractions.',
        formulas: [
          '(M₁ × D₁ × H₁) / W₁ = (M₂ × D₂ × H₂) / W₂',
          'A & B together = (a × b) / (a + b) days'
        ],
        vars: 'M = Men, D = Days, H = Hours/day, W = Work done',
        example: 'A = 10d, B = 15d ⇒ LCM = 30 units (A=3/d, B=2/d) ⇒ Together = 30/5 = 6 days.',
        tip: 'In Pipes & Cisterns, emptying pipe takes a minus (−) work rate.'
      },
      {
        name: 'Speed Units & Average Speed',
        concept: 'Average speed is Total Distance / Total Time — NEVER the plain arithmetic mean (x+y)/2 unless times are equal!',
        formulas: [
          'km/h × (5/18) = m/s   |   m/s × (18/5) = km/h',
          'Equal Distances: Avg Speed = (2xy) / (x + y)'
        ],
        vars: 'x, y = speeds for two equal halves of a journey',
        example: 'Go at 60 km/h, return at 40 km/h ⇒ Avg = (2×60×40)/(60+40) = 48 km/h.',
        tip: 'For fixed distance, Speed Ratio a:b ⇒ Time Ratio b:a.'
      },
      {
        name: 'Trains & Relative Speed',
        concept: 'A moving train must cover its own length plus any platform/second train length before clearing it completely.',
        formulas: [
          'Opposite Dir: v_rel = v₁ + v₂   |   Same Dir: v_rel = |v₁ − v₂|',
          'Crossing Time = (L₁ + L₂) / v_rel'
        ],
        vars: 'L₁, L₂ = Lengths (m); v₁, v₂ = Speeds (m/s)',
        example: '150m train at 54 km/h (15 m/s) crosses 300m bridge ⇒ (150+300)/15 = 30 sec.',
        tip: 'Pole / standing man has zero length (L₂ = 0).'
      },
      {
        name: 'Boats, Streams & Races',
        concept: 'River current helps the boat downstream (u + v) and opposes it upstream (u − v); their average recovers boat speed.',
        formulas: [
          'D = u + v,   U = u − v',
          'u = (D + U) / 2,   v = (D − U) / 2'
        ],
        vars: 'u = Boat speed in still water, v = Stream speed',
        example: 'D = 16 km/h, U = 10 km/h ⇒ Boat u = (16+10)/2 = 13 km/h, Stream v = 3 km/h.',
        tip: 'Total round-trip time for distance d: T = d/(u+v) + d/(u−v).'
      }
    ]
  },
  {
    key: 'mensuration',
    num: '04',
    accent: '#7c3aed',
    bgTint: '#f5f3ff',
    group: 'advance',
    keywords: ['mensuration', 'area', 'volume', 'perimeter', 'cylinder', 'cone', 'sphere', 'cube', 'cuboid', 'prism'],
    title: 'Mensuration (2D & 3D Solids)',
    conceptSummary: '2D measures flat Area & Perimeter (cm², cm). 3D measures Volume = Base Area × Height (or ⅓ for pointed Cone/Pyramid) and Surface Area (LSA/CSA excludes top & bottom).',
    conceptSvg: `<svg viewBox="0 0 540 72" width="100%" style="max-width:540px;height:auto;display:block;margin:4px auto;background:#ffffff;border:1px solid #ddd6fe;border-radius:6px;" xmlns="http://www.w3.org/2000/svg">
      <text x="12" y="15" font-size="9" font-weight="700" fill="#5b21b6">VISUAL: SAME RADIUS (r) &amp; HEIGHT (h = r) VOLUME RATIO = 1 : 2 : 3</text>
      <polygon points="75,24 52,60 98,60" fill="#ede9fe" stroke="#6d28d9" stroke-width="1.5"/><text x="112" y="42" font-size="8.2" font-weight="700" fill="#1e1b4b">Cone = ⅓πr³ (1)</text>
      <path d="M 225,54 A 22,22 0 0,1 269,54 Z" fill="#ede9fe" stroke="#6d28d9" stroke-width="1.5"/><text x="280" y="42" font-size="8.2" font-weight="700" fill="#1e1b4b">Hemi = ⅔πr³ (2)</text>
      <rect x="395" y="25" width="38" height="34" fill="#ede9fe" stroke="#6d28d9" stroke-width="1.5"/><text x="444" y="42" font-size="8.2" font-weight="700" fill="#1e1b4b">Cylinder = πr³ (3)</text>
    </svg>`,
    items: [
      {
        name: '2D Triangles & Quadrilaterals',
        concept: 'All flat areas reduce to ½ × Base × Height; Rhombus diagonals bisect each other at 90°.',
        formulas: [
          'Equilateral Δ: Area = (√3/4)a²,  Height = (√3/2)a',
          'Rhombus = ½ × d₁ × d₂   |   Trapezium = ½(a + b)h'
        ],
        vars: 'a, b = parallel sides; d₁, d₂ = diagonals; h = height',
        example: 'Rhombus diagonals 12 cm & 16 cm ⇒ Area = ½×12×16 = 96 cm² (side = 10 cm).',
        tip: 'Heron’s Formula: √[s(s−a)(s−b)(s−c)] where s = (a+b+c)/2.'
      },
      {
        name: 'Circle, Sector & Ring',
        concept: 'A sector is simply a fraction (θ / 360°) of the full circle’s circumference and area.',
        formulas: [
          'Area = πr²   |   Circumference = 2πr',
          'Arc = (θ/360°)×2πr   |   Sector Area = (θ/360°)×πr²'
        ],
        vars: 'r = radius, θ = central angle in degrees, π ≈ 22/7',
        example: 'r = 7 cm, θ = 90° ⇒ Sector Area = (90/360)×(22/7)×7² = 38.5 cm².',
        tip: 'Memorize: r = 7 ⇒ C = 44, A = 154; r = 14 ⇒ C = 88, A = 616.'
      },
      {
        name: 'Cylinder, Cone & Melting Rule',
        concept: 'When a 3D metal solid is melted and recast into another shape, Total Volume remains conserved (Vol₁ = Vol₂).',
        formulas: [
          'Cylinder: Vol = πr²h,  CSA = 2πrh,  TSA = 2πr(r + h)',
          'Cone: Vol = (1/3)πr²h,  CSA = πrl,  l = √(r² + h²)'
        ],
        vars: 'r = base radius, h = vertical height, l = slant height',
        example: 'Cone r = 3, h = 4 ⇒ slant l = √(3²+4²) = 5 ⇒ CSA = π×3×5 = 15π.',
        tip: 'For painted tents/pillars, paint area = CSA (excludes floor base).'
      },
      {
        name: 'Cube, Cuboid & Sphere',
        concept: 'The longest rod that fits inside a room (cuboid) lies along its 3D space diagonal √(l² + b² + h²).',
        formulas: [
          'Cuboid: Vol = lbh,  Diagonal = √(l² + b² + h²)',
          'Sphere: Vol = (4/3)πr³,  TSA = 4πr²  (Hemi TSA = 3πr²)'
        ],
        vars: 'l, b, h = cuboid dimensions; a = cube side; r = radius',
        example: 'Room 12×4×3 m ⇒ Longest rod = √(144+16+9) = √169 = 13 m.',
        tip: 'Cube: Diagonal = a√3, TSA = 6a², Lateral SA = 4a².'
      }
    ]
  },
  {
    key: 'geometry',
    num: '05',
    accent: '#db2777',
    bgTint: '#fdf2f8',
    group: 'advance',
    keywords: ['geometry', 'triangle', 'circle', 'polygon', 'angle', 'chord', 'tangent', 'trig', 'trigonometry', 'height'],
    title: 'Geometry & Trigonometry',
    conceptSummary: 'Geometry connects angles, chords, and triangle sides. Trigonometry links right-triangle angles (θ) to side ratios (SOH-CAH-TOA) to solve Heights & Distances.',
    conceptSvg: `<svg viewBox="0 0 540 76" width="100%" style="max-width:540px;height:auto;display:block;margin:4px auto;background:#ffffff;border:1px solid #fbcfe8;border-radius:6px;" xmlns="http://www.w3.org/2000/svg">
      <text x="12" y="15" font-size="9" font-weight="700" fill="#9d174d">VISUAL: RIGHT TRIANGLE TRIGONOMETRY (SOH - CAH - TOA)</text>
      <polygon points="40,24 40,64 130,64" fill="#fdf2f8" stroke="#be185d" stroke-width="1.8"/>
      <polyline points="40,56 48,56 48,64" fill="none" stroke="#be185d" stroke-width="1.2"/>
      <text x="34" y="46" text-anchor="end" font-size="8" font-weight="700" fill="#831843">p</text>
      <text x="85" y="72" text-anchor="middle" font-size="8" font-weight="700" fill="#831843">b</text>
      <text x="92" y="42" font-size="8" font-weight="700" fill="#831843">h</text>
      <text x="110" y="61" font-size="7.5" font-weight="700" fill="#be185d">θ</text>
      <text x="170" y="34" font-size="8.4" font-weight="700" fill="#1e1b4b">sin θ = p / h    (cosec θ = h / p)</text>
      <text x="170" y="49" font-size="8.4" font-weight="700" fill="#1e1b4b">cos θ = b / h    (sec θ = h / b)</text>
      <text x="170" y="64" font-size="8.4" font-weight="700" fill="#1e1b4b">tan θ = p / b    (cot θ = b / p)</text>
      <text x="435" y="42" text-anchor="middle" font-size="8" font-weight="700" fill="#9d174d">Pythagoras Theorem</text>
      <text x="435" y="56" text-anchor="middle" font-size="8.5" font-weight="800" fill="#1e1b4b">p² + b² = h²</text>
    </svg>`,
    items: [
      {
        name: 'Polygon Angles & Right-Δ Centres',
        concept: 'Exterior angles of ANY convex polygon always add up to 360° — making exterior angle (360°/n) the fastest way to find sides n.',
        formulas: [
          'Interior Sum = (n − 2)×180°  |  Diagonals = n(n − 3)/2',
          'Right Δ: Inradius r = (p + b − h)/2,  Circumradius R = h/2'
        ],
        vars: 'n = number of sides; p, b, h = right-triangle sides',
        example: 'Regular octagon (n=8): Exterior = 360/8 = 45° ⇒ Interior = 180−45 = 135°.',
        tip: 'For 6-8-10 right Δ: r = (6+8−10)/2 = 2, R = 10/2 = 5.'
      },
      {
        name: 'Circle Chord & Tangent Theorems',
        concept: 'A tangent is always perpendicular (90°) to the radius at the contact point; chords/secants obey equal product rules.',
        formulas: [
          'Intersecting Chords: PA × PB = PC × PD',
          'Tangent-Secant: PT² = PA × PB'
        ],
        vars: 'P = intersection point; T = tangent point on circle',
        example: 'Tangent PT = 6 cm, secant PA = 4 cm ⇒ 6² = 4 × PB ⇒ PB = 9 cm (chord AB = 5 cm).',
        tip: 'Angle subtended at centre = 2 × angle at circumference on same arc.'
      },
      {
        name: 'Trigonometric & Reciprocal Identities',
        concept: 'Using a² − b² = (a+b)(a−b) on sec²θ − tan²θ = 1 makes secθ + tanθ and secθ − tanθ exact reciprocals.',
        formulas: [
          'sin²θ + cos²θ = 1  |  sec²θ − tan²θ = 1  |  cosec²θ − cot²θ = 1',
          'secθ + tanθ = k  ⇒  secθ − tanθ = 1 / k'
        ],
        vars: 'k = any non-zero real value',
        example: 'If secθ + tanθ = 5, then secθ − tanθ = 1/5 = 0.2 ⇒ 2secθ = 5.2 ⇒ secθ = 2.6.',
        tip: 'Same reciprocal shortcut works for cosecθ ± cotθ.'
      },
      {
        name: 'Trig Maxima/Minima & Complementary Angles',
        concept: 'When two angles add to 90°, sine becomes cosine and tan·tan = 1, letting products collapse to 1 instantly.',
        formulas: [
          'a·sinθ + b·cosθ:  Max = +√(a² + b²),  Min = −√(a² + b²)',
          'If A + B = 90°: sinA = cosB,  tanA·tanB = 1,  sin²A + sin²B = 1'
        ],
        vars: 'A, B = complementary angles (A + B = 90°)',
        example: 'tan15° · tan75° = 1 (since 15°+75° = 90°); max of 3sinθ + 4cosθ = √(9+16) = 5.',
        tip: 'Min of a·sin²θ + b·cosec²θ (a≤b) = 2√(ab).'
      }
    ]
  },
  {
    key: 'algebra_number',
    num: '06',
    accent: '#d97706',
    bgTint: '#fffbeb',
    group: 'advance',
    keywords: ['algebra', 'number', 'hcf', 'lcm', 'surd', 'quadratic', 'series', 'probability', 'permutation', 'simplification', 'approximation', 'age'],
    title: 'Algebra, Number System & Progressions',
    conceptSummary: 'Algebraic identities convert hard powers into simple arithmetic. HCF is the largest common divisor (≤ smallest number); LCM is the smallest common multiple (≥ largest number).',
    conceptSvg: `<svg viewBox="0 0 540 62" width="100%" style="max-width:540px;height:auto;display:block;margin:4px auto;background:#ffffff;border:1px solid #fde68a;border-radius:6px;" xmlns="http://www.w3.org/2000/svg">
      <text x="12" y="15" font-size="9" font-weight="700" fill="#92400e">VISUAL: RECIPROCAL POWER LADDER (x + 1/x = k)</text>
      <rect x="20" y="23" width="105" height="24" rx="5" fill="#fef3c7" stroke="#d97706"/><text x="72" y="38" text-anchor="middle" font-size="8.5" font-weight="700" fill="#78350f">x + 1/x = k</text>
      <line x1="125" y1="35" x2="152" y2="35" stroke="#d97706" stroke-width="1.5"/>
      <rect x="152" y="23" width="120" height="24" rx="5" fill="#fffbeb" stroke="#d97706"/><text x="212" y="38" text-anchor="middle" font-size="8.5" font-weight="700" fill="#78350f">x² + 1/x² = k² − 2</text>
      <line x1="272" y1="35" x2="298" y2="35" stroke="#d97706" stroke-width="1.5"/>
      <rect x="298" y="23" width="130" height="24" rx="5" fill="#fffbeb" stroke="#d97706"/><text x="363" y="38" text-anchor="middle" font-size="8.5" font-weight="700" fill="#78350f">x⁴ + 1/x⁴ = (k²−2)² − 2</text>
      <text x="485" y="38" text-anchor="middle" font-size="8.2" font-weight="700" fill="#92400e">Cube: k³ − 3k</text>
      <text x="270" y="57" text-anchor="middle" font-size="7.6" fill="#475569">Ex: If x + 1/x = 3 ⇒ x² + 1/x² = 3² − 2 = 7 ⇒ x⁴ + 1/x⁴ = 7² − 2 = 47 | x³ + 1/x³ = 3³ − 9 = 18</text>
    </svg>`,
    items: [
      {
        name: 'Reciprocal Algebra Identities',
        concept: 'Squaring (x ± 1/x) cancels the middle product 2·x·(1/x) = 2, letting you jump straight to higher powers.',
        formulas: [
          'x + 1/x = k  ⇒  x² + 1/x² = k² − 2,   x³ + 1/x³ = k³ − 3k',
          'x − 1/x = k  ⇒  x² + 1/x² = k² + 2,   x³ − 1/x³ = k³ + 3k'
        ],
        vars: 'k = given constant value',
        example: 'x + 1/x = 4 ⇒ x² + 1/x² = 16 − 2 = 14;  x³ + 1/x³ = 64 − 12 = 52.',
        tip: 'If x + 1/x = √3, then x⁶ = −1 (classic SSC CGL shortcut).'
      },
      {
        name: 'Cubic Identity & Quadratic Roots',
        concept: 'Sum and product of quadratic roots give symmetric expressions (α² + β²) without ever solving the quadratic formula.',
        formulas: [
          'a³ + b³ + c³ − 3abc = ½(a+b+c)[(a−b)²+(b−c)²+(c−a)²]',
          'ax² + bx + c = 0:  α + β = −b/a,   α·β = c/a'
        ],
        vars: 'α, β = roots of quadratic equation',
        example: 'For x² − 5x + 6 = 0 ⇒ α+β = 5, αβ = 6 ⇒ α²+β² = 5² − 2(6) = 13.',
        tip: 'If a + b + c = 0, then a³ + b³ + c³ = 3abc immediately.'
      },
      {
        name: 'HCF, LCM & Divisibility Tests',
        concept: 'For fractions, take the requested operation (HCF/LCM) on the numerators and the opposite one on denominators.',
        formulas: [
          'HCF × LCM = Product of Two Numbers',
          'HCF(a/b, c/d) = HCF(a,c)/LCM(b,d)  |  LCM = LCM(a,c)/HCF(b,d)'
        ],
        vars: 'a/b, c/d = reduced fractions in lowest terms',
        example: 'HCF of 2/3 & 4/9 = HCF(2,4)/LCM(3,9) = 2/9.',
        tip: 'Divisibility by 72 ⇒ test coprime factors 8 (last 3 digits) & 9 (digit sum).'
      },
      {
        name: 'Arithmetic Progression (AP) & Series Sums',
        concept: 'An AP adds a fixed difference d every step; its sum equals Number of Terms × Average of First & Last Term.',
        formulas: [
          'Tₙ = a + (n − 1)d   |   Sₙ = (n / 2)[2a + (n − 1)d]',
          'Σn = n(n+1)/2   |   Σn² = n(n+1)(2n+1)/6   |   Σn³ = [n(n+1)/2]²'
        ],
        vars: 'a = first term, d = common difference, n = term count',
        example: 'Sum of 2+4+...+20 (10 terms) = 10 × (2+20)/2 = 110 (or n(n+1) = 10×11).',
        tip: 'Sum of first n odd numbers = n²; first n even numbers = n(n + 1).'
      }
    ]
  }
];

const QUANTS_QUICK_TABLES = {
  arithmetic: {
    title: 'Quick Conversion Reference: Fractions ↔ % & Speed',
    headers: ['Fraction', 'Percent', 'Fraction', 'Percent', 'km/h', 'm/s'],
    rows: [
      ['1/2', '50%', '1/8', '12.5%', '18 km/h', '5 m/s'],
      ['1/3', '33.33%', '1/9', '11.11%', '36 km/h', '10 m/s'],
      ['1/4', '25%', '1/11', '9.09%', '54 km/h', '15 m/s'],
      ['1/5', '20%', '1/12', '8.33%', '72 km/h', '20 m/s'],
      ['1/6', '16.67%', '1/15', '6.67%', '90 km/h', '25 m/s'],
      ['1/7', '14.28%', '1/16', '6.25%', '108 km/h', '30 m/s']
    ]
  },
  advance: {
    title: 'Standard Trigonometric Ratios & Common Pythagorean Triplets',
    headers: ['θ', '0°', '30°', '45°', '60°', '90°'],
    rows: [
      ['sin θ', '0', '1/2', '1/√2', '√3/2', '1'],
      ['cos θ', '1', '√3/2', '1/√2', '1/2', '0'],
      ['tan θ', '0', '1/√3', '1', '√3', '∞']
    ],
    triplets: ['3, 4, 5', '5, 12, 13', '8, 15, 17', '7, 24, 25', '9, 40, 41', '11, 60, 61', '12, 35, 37', '20, 21, 29']
  }
};

function getQuantsFormulaSheet(topic = '', exam = 'SSC') {
  const qLower = String(topic || '').toLowerCase();
  let matched = QUANTS_FORMULA_SECTIONS.filter(sec =>
    sec.keywords.some(kw => {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = (kw.length <= 3 || kw === 'age') ? `\\b${escaped}\\b` : `\\b${escaped}`;
      return new RegExp(pattern, 'i').test(qLower);
    })
  );

  const isFullMaster = matched.length === 0;
  if (isFullMaster) {
    matched = QUANTS_FORMULA_SECTIONS;
  }

  return {
    title: isFullMaster ? `${exam} Quantitative Aptitude — Master Formula & Shortcut Sheet` : `${exam} Formula Sheet — ${topic}`,
    isFullMaster,
    sections: matched,
    quickTables: QUANTS_QUICK_TABLES
  };
}

module.exports = {
  renderVisualHtml,
  renderVisualToPng,
  parseMarkdownTableFromText,
  getQuantsFormulaSheet,
  QUANTS_FORMULA_SECTIONS,
  QUANTS_QUICK_TABLES
};
