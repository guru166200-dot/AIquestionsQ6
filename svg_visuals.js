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
    keywords: ['percent', 'percentage', 'ratio', 'proportion', 'partnership', 'average', 'mixture', 'alligation'],
    title: 'Percentage, Ratio & Averages',
    items: [
      { name: 'Successive % Change', formula: 'Net % = x + y + (xy / 100)', tip: 'Use negative sign for decrease.' },
      { name: 'Fraction ↔ % Core', formula: '1/6 = 16.67%, 1/7 = 14.28%, 1/8 = 12.5%, 1/9 = 11.11%, 1/11 = 9.09%', tip: 'Memorize 1/2 to 1/16 for instant DI speed.' },
      { name: 'A → B by +x%, B → A by', formula: '[x / (100 + x)] × 100%', tip: 'If +25% up, then 20% down restores original.' },
      { name: 'Weighted Average / Alligation', formula: 'Ratio = (Dearer − Mean) : (Mean − Cheaper)', tip: 'Keep units identical across all three terms.' }
    ]
  },
  {
    key: 'profit',
    keywords: ['profit', 'loss', 'discount', 'si', 'ci', 'interest', 'simple', 'compound', 'installment'],
    title: 'Profit & Loss, SI & CI',
    items: [
      { name: 'Profit / Loss %', formula: 'P% = ((SP − CP) / CP) × 100  |  MP × (1 − D/100) = CP × (1 + P/100)', tip: 'Always calculate Profit/Loss on CP, Discount on MP.' },
      { name: 'Dishonest Dealer', formula: 'Gain % = (Error / True Value Used) × 100', tip: '900g instead of 1000g ⇒ (100/900)×100 = 11.11%.' },
      { name: 'Simple Interest', formula: 'SI = (P × R × T) / 100  |  A = P + SI', tip: 'For T in months, divide by 12; days by 365.' },
      { name: 'CI − SI Difference (2 & 3 yrs)', formula: '2 yrs: P(R/100)²  |  3 yrs: P(R/100)² × (3 + R/100)', tip: 'Fastest shortcut for SSC/Bank difference Qs.' }
    ]
  },
  {
    key: 'work_speed',
    keywords: ['time', 'work', 'pipe', 'cistern', 'speed', 'distance', 'train', 'boat', 'stream', 'race'],
    title: 'Time & Work, Speed, Trains & Boats',
    items: [
      { name: 'Work Equivalence (MDH)', formula: '(M₁ × D₁ × H₁) / W₁ = (M₂ × D₂ × H₂) / W₂', tip: 'Efficiency is inversely proportional to time taken.' },
      { name: 'km/h ↔ m/s', formula: 'km/h × (5/18) = m/s  |  m/s × (18/5) = km/h', tip: '18 km/h = 5 m/s; 36 km/h = 10 m/s; 72 km/h = 20 m/s.' },
      { name: 'Average Speed (Equal Dist.)', formula: 'Avg Speed = (2xy) / (x + y)', tip: 'Harmonic mean applies only when distances are equal.' },
      { name: 'Boats & Streams', formula: 'Downstream (D) = u + v  |  Upstream (U) = u − v  |  u = (D+U)/2, v = (D−U)/2', tip: 'Relative speed in trains: add if opposite, subtract if same.' }
    ]
  },
  {
    key: 'mensuration',
    keywords: ['mensuration', 'area', 'volume', 'perimeter', 'circle', 'cylinder', 'cone', 'sphere', 'cube', 'geometry', 'triangle'],
    title: 'Mensuration (2D/3D) & Geometry',
    items: [
      { name: 'Triangle Area', formula: 'Equilateral = (√3/4)a²  |  Heron: √[s(s−a)(s−b)(s−c)]', tip: 'Inradius r = Area/s; Circumradius R = abc/(4·Area).' },
      { name: 'Cylinder & Cone', formula: 'Cyl Vol = πr²h, CSA = 2πrh  |  Cone Vol = (1/3)πr²h, CSA = πrl', tip: 'Slant height l = √(r² + h²).' },
      { name: 'Sphere & Hemisphere', formula: 'Sphere Vol = (4/3)πr³, TSA = 4πr²  |  Hemisphere TSA = 3πr²', tip: 'Cone : Hemisphere : Cylinder (same r, h=r) = 1 : 2 : 3.' },
      { name: 'Polygon Angles', formula: 'Sum of interior = (n − 2) × 180°  |  Diagonals = n(n − 3) / 2', tip: 'Exterior angle of regular polygon = 360° / n.' }
    ]
  },
  {
    key: 'algebra_trig',
    keywords: ['algebra', 'trig', 'trigonometry', 'height', 'number', 'hcf', 'lcm', 'surd', 'quadratic', 'series', 'probability', 'permutation'],
    title: 'Algebra, Trigonometry & Number System',
    items: [
      { name: 'Reciprocal Identities', formula: 'x + 1/x = k ⇒ x² + 1/x² = k² − 2  |  x³ + 1/x³ = k³ − 3k', tip: 'If x − 1/x = k ⇒ x² + 1/x² = k² + 2.' },
      { name: 'Trig Core Identities', formula: 'sin²θ + cos²θ = 1  |  sec²θ − tan²θ = 1  |  cosec²θ − cot²θ = 1', tip: 'For a·sinθ + b·cosθ, max/min = ±√(a² + b²).' },
      { name: 'HCF & LCM', formula: 'HCF × LCM = Product of 2 numbers  |  HCF(a/b, c/d) = HCF(a,c)/LCM(b,d)', tip: 'Check divisibility rules (7, 11, 13, 8, 9) for elimination.' },
      { name: 'Arithmetic Progression', formula: 'Tₙ = a + (n−1)d  |  Sₙ = (n/2)[2a + (n−1)d] = n × Avg', tip: 'Sum of first n odd = n²; even = n(n+1).' }
    ]
  }
];

function getQuantsFormulaSheet(topic = '', exam = 'SSC') {
  const qLower = String(topic || '').toLowerCase();
  let matched = QUANTS_FORMULA_SECTIONS.filter(sec =>
    sec.keywords.some(kw => qLower.includes(kw))
  );

  // If no single topic matched or user asked for general Quants/Mock, include top core formulas across all 5 categories
  const isFullMaster = matched.length === 0;
  if (isFullMaster) {
    matched = QUANTS_FORMULA_SECTIONS;
  }

  return {
    title: isFullMaster ? `${exam} Quantitative Aptitude — Master Formula & Shortcut Sheet` : `${exam} Formula Sheet — ${topic}`,
    isFullMaster,
    sections: matched
  };
}

module.exports = {
  renderVisualHtml,
  renderVisualToPng,
  parseMarkdownTableFromText,
  getQuantsFormulaSheet,
  QUANTS_FORMULA_SECTIONS
};
