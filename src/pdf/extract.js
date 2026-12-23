// 用 pdf.js 讀出每一頁的文字片段（含座標），再組成「行」與「段落區塊」。

const CJK_RE = /[　-〿぀-ヿ㐀-鿿豈-﫿＀-￯]/;

/**
 * @param {object} pdfjsLib  pdf.js 模組
 * @param {Uint8Array} bytes PDF 位元組
 * @returns {Promise<Array<{width,height,blocks}>>}
 */
export async function extractLayout(pdfjsLib, bytes, onProgress) {
  const task = pdfjsLib.getDocument({
    data: bytes.slice(),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  const doc = await task.promise;
  const pages = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const view = page.view; // [x0,y0,x1,y1]
      const tc = await page.getTextContent({ includeMarkedContent: false });
      // 取得每個字型的真實名稱（用來判斷粗體／斜體／等寬程式碼字型）
      const fontInfo = {};
      let rules = [];
      try {
        const opList = await page.getOperatorList();
        rules = findRules(opList, pdfjsLib.OPS);
        for (const id of Object.keys(tc.styles)) {
          if (page.commonObjs.has(id)) fontInfo[id] = fontStyle(page.commonObjs.get(id).name || "");
        }
      } catch (e) { /* 拿不到就當一般字型 */ }
      const items = [];
      for (const it of tc.items) {
        if (!it.str || !it.transform) continue;
        const [a, b, c, d, e, f] = it.transform;
        const size = Math.hypot(c, d) || Math.hypot(a, b);
        if (size < 1) continue;
        const rotated = Math.abs(b) > 0.01 * size || Math.abs(c) > 0.01 * size || a < 0;
        const style = tc.styles[it.fontName] || {};
        const asc = style.ascent && style.ascent > 0.4 ? style.ascent : 0.8;
        const desc = style.descent && style.descent < 0 ? style.descent : -0.2;
        items.push({
          str: it.str,
          x0: e,
          x1: e + (it.width || size * it.str.length * 0.5),
          base: f,
          top: f + asc * size,
          bottom: f + desc * size,
          size,
          rotated,
          font: it.fontName,
          vertical: style.vertical,
          bold: !!(fontInfo[it.fontName] && fontInfo[it.fontName].bold),
          italic: !!(fontInfo[it.fontName] && fontInfo[it.fontName].italic),
          mono: !!(fontInfo[it.fontName] && fontInfo[it.fontName].mono),
        });
      }
      pages.push({
        index: p - 1,
        view,
        width: view[2] - view[0],
        height: view[3] - view[1],
        blocks: buildBlocks(items.filter((x) => !x.rotated && !x.vertical && x.str !== ""), rules),
      });
      page.cleanup();
      onProgress && onProgress(p, doc.numPages);
    }
  } finally {
    await doc.destroy();
  }
  const sizes = [];
  for (const pg of pages) for (const b of pg.blocks) if (!b.grid && !b.code) sizes.push([b.size, b.text.length]);
  sizes.sort((a, b) => a[0] - b[0]);
  const total = sizes.reduce((t, x) => t + x[1], 0);
  let acc = 0, bodySize = 10;
  for (const [sz, n] of sizes) { acc += n; if (acc >= total / 2) { bodySize = sz; break; } }
  for (const pg of pages) for (const b of pg.blocks) b.bodySize = bodySize;
  return pages;
}

// ---------- 字型樣式 ----------
// 由字型名稱判斷：CMBX、Times-Bold、NimbusRomNo9L-Medi → 粗體；CMTI、…Italic → 斜體；CMTT、Courier、…Mono → 程式碼
export function fontStyle(rawName) {
  const n = String(rawName).replace(/^[A-Z]{6}\+/, "");
  const mono = /mono|courier|consol|menlo|typewriter|inconsolata|cmtt|cmitt|sftt|lmtt|txtt|nimbusmon|zi4|sourcecodepro|firacode|firamono|dejavusansm|ubuntumono|lucidaconsole|andalemono/i.test(n);
  const bold = /bold|black|heavy|semibold|demi|-medi\b|medi$|cmbx|cmb\d|cmssbx|bx\d+$|[-,_]bd\b|TB$|-SB$/i.test(n);
  const italic = !/cmmi|math/i.test(n) && /ital|oblique|slant|cmti|cmsl|cmssi|-it\b|TI$|-SI$|BI$|It$/i.test(n);
  return { name: n, bold, italic, mono };
}

// ---------- 表格的橫線（top/mid/bottom rule）----------
// 從繪圖指令找出「細長的水平線」：表格上下的框線大多是這種線；很短的則可能是分數線。
function findRules(opList, OPS) {
  const mul = (m1, m2) => [
    m1[0] * m2[0] + m1[1] * m2[2], m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2], m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4], m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
  const ap = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const rules = [];
  const addSeg = (x0, y0, x1, y1) => {
    const [a, b] = [ap(ctm, x0, y0), ap(ctm, x1, y1)];
    if (Math.abs(a[1] - b[1]) < 1.5 && Math.abs(a[0] - b[0]) > 4) {
      rules.push({ x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]), y: (a[1] + b[1]) / 2 });
    }
  };
  const { fnArray, argsArray } = opList;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i], args = argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mul(args, ctm);
    else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (args && args[0]) ctm = mul(args[0], ctm); }
    else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (fn === OPS.constructPath && args) {
      const [ops, coords] = args;
      let j = 0, cx = 0, cy = 0;
      for (const op of ops) {
        if (op === OPS.rectangle) {
          const [x, y, w, h] = coords.slice(j, j + 4); j += 4;
          const [p0, p1] = [ap(ctm, x, y), ap(ctm, x + w, y + h)];
          if (Math.abs(p1[1] - p0[1]) < 2 && Math.abs(p1[0] - p0[0]) > 4) {
            rules.push({ x0: Math.min(p0[0], p1[0]), x1: Math.max(p0[0], p1[0]), y: (p0[1] + p1[1]) / 2 });
          }
        } else if (op === OPS.moveTo) { cx = coords[j++]; cy = coords[j++]; }
        else if (op === OPS.lineTo) { const x = coords[j++], y = coords[j++]; addSeg(cx, cy, x, y); cx = x; cy = y; }
        else if (op === OPS.curveTo) j += 6;
        else if (op === OPS.curveTo2 || op === OPS.curveTo3) j += 4;
      }
    }
  }
  return rules;
}

// ---------- 重音與數學帽子 ----------
// TeX 的 x̂、ã、Peña 是「字」和「符號」兩個獨立片段疊在一起 → 合成一個字，不然會變成「xˆ」「Pe ˜na」
const ACCENTS = { "ˆ": "\u0302", "˜": "\u0303", "¯": "\u0304", "ˉ": "\u0304", "\u0016": "\u0304", "˙": "\u0307", "¨": "\u0308", "ˇ": "\u030c", "´": "\u0301", "`": "\u0300" };
function composeAccents(items) {
  const drop = new Set(), changed = new Map();
  for (const ac of items) {
    const mark = ACCENTS[ac.str.trim()];
    if (!mark) continue;
    const cx = (ac.x0 + ac.x1) / 2;
    let host = null, best = 0.45 * ac.size;
    for (const it of items) {
      if (it === ac || !/^\p{L}/u.test(it.str) || changed.has(it) || Math.abs(it.base - ac.base) > 0.6 * it.size || it.size < 0.6 * ac.size || it.size > 1.6 * ac.size) continue;
      // 一長串字只看第一個字（TeX 會在重音處把字串切開）
      const first = [...it.str.trim()].length === 1 ? (it.x0 + it.x1) / 2 : it.x0 + 0.25 * it.size;
      const d = Math.abs(cx - first);
      if (d < best) { best = d; host = it; }
    }
    if (!host) continue;
    const [ch, ...rest] = [...host.str];
    changed.set(host, { ...host, str: ({ "ı": "i", "ȷ": "j" }[ch] || ch).concat(mark).normalize("NFC") + rest.join("") });
    drop.add(ac);
  }
  return drop.size ? items.filter((it) => !drop.has(it)).map((it) => changed.get(it) || it) : items;
}

// ---------- 演算法框 ----------
// 「Algorithm N」標題下方、到同寬的底線為止：每一步各自成段，不能像內文那樣接成一段
function markAlgorithms(lines, rules) {
  for (const cap of lines) {
    if (!/^algorithm\s+\d+/i.test(cap.text.trim())) continue;
    const wide = rules.filter((r) => r.x1 - r.x0 > 100 && r.x0 < cap.x0 + 2 * cap.size && r.x1 > cap.x1 - 2);
    const under = wide.filter((r) => r.y < cap.base && cap.base - r.y < 1.5 * cap.size).sort((a, b) => b.y - a.y)[0];
    if (!under) continue;
    const end = wide.filter((r) => r.y < under.y - cap.size && Math.abs(r.x0 - under.x0) < 3 && Math.abs(r.x1 - under.x1) < 3).sort((a, b) => b.y - a.y)[0];
    if (!end) continue;
    for (const l of lines) if (l.base < under.y && l.base > end.y && l.x0 >= under.x0 - 2 && l.x1 <= under.x1 + 4) l.algo = under;
  }
}

// ---------- 行內分數 ----------
// 正文裡的小分數（分子、分母用上下標大小的字，中間一條短線）若照座標由左到右讀，
// 上下兩列會交錯成亂碼 → 收成一個片段「(分子)/(分母)」。獨立成行的公式用正常大小的字，不受影響。
function collapseFractions(items, rules) {
  let out = items;
  for (const r of rules) {
    if (r.x1 - r.x0 > 250) continue;
    // 分數線旁邊、基準線略低於分數線的正常大小文字
    let main = null, best = Infinity;
    for (const it of out) {
      if (!it.str.trim() || it.runs || Math.abs(it.base - (r.y - 0.25 * it.size)) > 0.15 * it.size) continue;
      const d = Math.max(r.x0 - it.x1, it.x0 - r.x1);
      if (d > -1 && d < 1.5 * it.size && d < best) { best = d; main = it; }
    }
    if (!main) continue;
    const sz = main.size;
    const part = out.filter((it) => {
      const cx = (it.x0 + it.x1) / 2;
      return !it.runs && it.size < 0.86 * sz && cx > r.x0 - 1 && cx < r.x1 + 1 && Math.abs(it.base - r.y) < 1.2 * sz;
    });
    // 分數線上下有正常大小的字 → 獨立公式的大分數，不處理
    if (out.some((it) => {
      const cx = (it.x0 + it.x1) / 2;
      return it.str.trim() && it.size >= 0.86 * sz && cx > r.x0 && cx < r.x1 && Math.abs(it.base - r.y) < 1.2 * sz;
    })) continue;
    const side = (list) => {
      if (!list.some((it) => it.str.trim())) return null;
      const s = Math.max(...list.filter((it) => it.str.trim()).map((it) => it.size));
      const base = list.find((it) => it.size === s && it.str.trim()).base;
      const runs = itemsToRuns(list.slice().sort((p, q) => p.x0 - q.x0), s, base);
      if (!runs.length) return null;
      return runs.length === 1 && /^(\d[\d.]*|\p{L}+)$/u.test(runs[0].t) ? runs : [{ t: "(", b: false, i: false, s: "" }, ...runs, { t: ")", b: false, i: false, s: "" }];
    };
    const num = side(part.filter((it) => it.base > r.y)), den = side(part.filter((it) => it.base <= r.y));
    if (!num || !den) continue;
    const runs = [...num, { t: "/", b: false, i: false, s: "" }, ...den];
    const drop = new Set(part);
    out = out.filter((it) => !drop.has(it));
    out.push({
      ...main, str: runsText(runs), runs, bold: false, italic: false, mono: false,
      x0: r.x0, x1: r.x1, bar: r,
      top: Math.max(...part.map((it) => it.top)), bottom: Math.min(...part.map((it) => it.bottom)),
    });
  }
  return out;
}

// 「Table N」標題旁邊、上下有成組橫線圍起來的區域 → 表格
function tableRegions(lines, rules) {
  const regions = [];
  if (!rules.length) return regions;
  const caps = lines.filter((l) => /^(table|tab\.|figure|fig\.)\s*[\dIVXL]+\b/i.test(l.text.trim()));
  for (const cap of caps) {
    const isFig = /^fig/i.test(cap.text.trim());
    const near = rules.filter((r) => Math.min(r.x1, cap.x1 + 40) - Math.max(r.x0, cap.x0 - 40) > 0.5 * Math.min(r.x1 - r.x0, cap.x1 - cap.x0));
    for (const dir of [1, -1]) { // 1 = 表格在標題上方；-1 = 下方
      const side = near.filter((r) => (dir === 1 ? r.y > cap.top : r.y < cap.bottom))
        .sort((a, b) => Math.abs(a.y - cap.base) - Math.abs(b.y - cap.base));
      if (!side.length || Math.abs(side[0].y - cap.base) > 60) continue;
      const group = [side[0]];
      for (const r of side.slice(1)) {
        const last = group[group.length - 1];
        if (Math.abs(r.y - last.y) > 300) break;
        if (Math.abs(r.x0 - group[0].x0) < 6 && Math.abs(r.x1 - group[0].x1) < 6) group.push(r);
      }
      if (group.length < 2) continue;
      const ys = group.map((r) => r.y);
      const reg = { x0: Math.min(...group.map((r) => r.x0)) - 3, x1: Math.max(...group.map((r) => r.x1)) + 3, y0: Math.min(...ys) - 1, y1: Math.max(...ys) + 1 };
      const inside = lines.filter((l) => l !== cap && (l.base > reg.y0 && l.base < reg.y1) && l.x0 >= reg.x0 - 2 && l.x1 <= reg.x1 + 2);
      // 圖說旁的框線區：要有 4 列以上、而且不是整框斜體（避免誤抓「Finding」那種框）
      const ok = isFig ? inside.length >= 4 && !inside.every((l) => l.allItalic) : inside.length >= 2;
      if (ok) { regions.push(reg); break; }
    }
  }
  return regions;
}

// ---------- 偵測欄間空白（gutter）----------
// 像看報紙：把每段文字的寬度「投影」到水平軸，中間一條幾乎沒有字的直縫就是欄與欄的分界。
function findGutters(items) {
  if (items.length < 20) return [];
  let minX = Infinity, maxX = -Infinity;
  for (const it of items) { minX = Math.min(minX, it.x0); maxX = Math.max(maxX, it.x1); }
  const W = Math.ceil(maxX - minX) + 1;
  if (W < 100) return [];
  const cov = new Float64Array(W);
  for (const it of items) {
    const a = Math.max(0, Math.floor(it.x0 - minX)), b = Math.min(W - 1, Math.ceil(it.x1 - minX));
    const h = it.top - it.bottom;
    for (let x = a; x <= b; x++) cov[x] += h;
  }
  const sorted = Array.from(cov).filter((v) => v > 0).sort((p, q) => p - q);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  // 標題、摘要這種橫跨兩欄的內容會把欄縫「墊高」一點，所以找中間區域的最低谷，
  // 只要谷底明顯低於一般文字區就算欄縫。
  let minCentral = Infinity;
  for (let x = Math.floor(W * 0.3); x < Math.ceil(W * 0.7); x++) minCentral = Math.min(minCentral, cov[x]);
  let thr = median * 0.12;
  if (minCentral > thr && minCentral <= median * 0.4) thr = minCentral + median * 0.06;
  const gutters = [];
  let runStart = -1;
  for (let x = 0; x <= W; x++) {
    const low = x < W && cov[x] <= thr;
    if (low && runStart < 0) runStart = x;
    if (!low && runStart >= 0) {
      const center = minX + (runStart + x - 1) / 2;
      const width = x - runStart;
      if (width >= 4 && center > minX + W * 0.2 && center < minX + W * 0.8) gutters.push(center);
      runStart = -1;
    }
  }
  return gutters;
}

// 整頁找不到欄縫時（例如頁面上方有橫跨兩欄的大表格），改成上下分段找
function findGuttersBanded(items) {
  let g = findGutters(items);
  if (g.length || items.length < 40) return g;
  let y0 = Infinity, y1 = -Infinity;
  for (const it of items) { y0 = Math.min(y0, it.base); y1 = Math.max(y1, it.base); }
  const H = y1 - y0;
  const found = [];
  for (const [a, b] of [[0, 0.5], [0.5, 1], [0, 0.34], [0.33, 0.67], [0.66, 1]]) {
    const part = items.filter((it) => it.base >= y0 + a * H && it.base <= y0 + b * H);
    if (part.length < 20) continue;
    for (const x of findGutters(part)) if (!found.some((f) => Math.abs(f - x) < 15)) found.push(x);
  }
  // 只留下「兩側都貼著一整排寬行文字」的欄縫；表格欄與欄之間的空白不算
  let minX = Infinity, maxX = -Infinity;
  for (const it of items) { minX = Math.min(minX, it.x0); maxX = Math.max(maxX, it.x1); }
  const wide = 0.25 * (maxX - minX);
  // 有些 PDF 每個字都是獨立片段，所以先把同一列、間距小的片段接成「一段文字」再量寬度
  const rows = new Map();
  for (const it of items) {
    const k = Math.round(it.base * 2) / 2;
    if (!rows.has(k)) rows.set(k, []);
    rows.get(k).push(it);
  }
  for (const r of rows.values()) r.sort((p, q) => p.x0 - q.x0);
  // 分段找到的欄縫只在「兩側真的有寬行文字」的高度範圍內有效（上方的大表格不能被切成兩欄）
  const range = new Map();
  const res = found.filter((x) => {
    let left = 0, right = 0, sz = 0;
    const hits = [];
    for (const r of rows.values()) {
      let a = null, b = null;
      const flush = () => {
        if (a !== null && b - a >= wide) {
          let hit = true;
          if (b <= x && b > x - 25) left++;
          else if (a >= x && a < x + 25) right++;
          else hit = false;
          if (hit) { hits.push(r[0].base); sz = Math.max(sz, r[0].size); }
        }
      };
      let prevX1 = -Infinity;
      for (const it of r) {
        const gap = it.x0 - prevX1;
        if (a === null || gap > 1.2 * it.size || (prevX1 <= x && it.x0 >= x)) { flush(); a = it.x0; }
        b = Math.max(b ?? it.x1, it.x1); prevX1 = Math.max(prevX1, it.x1);
      }
      flush();
    }
    if (left < 4 || right < 4) return false;
    // 把命中的高度分成連續的幾群；零星一兩行（例如表格標題剛好很寬）不算
    hits.sort((p, q) => p - q);
    const spans = [];
    let cur = null;
    for (const b of hits) {
      if (cur && b - cur.hi <= 4 * sz) { cur.hi = b; cur.n++; }
      else { cur = { lo: b, hi: b, n: 1 }; spans.push(cur); }
    }
    range.set(x, spans.filter((sp) => sp.n >= 3).map((sp) => [sp.lo - 1.5 * sz, sp.hi + 1.5 * sz]));
    return true;
  });
  res.range = range;
  return res;
}

// 欄縫在這個高度有沒有效（整頁找到的欄縫到處都有效；分段找到的只在它的範圍內）
const gutterAt = (gutters, g, base) => {
  const r = gutters.range && gutters.range.get(g);
  return !r || base === undefined || r.some(([lo, hi]) => base >= lo && base <= hi);
};

// ---------- 片段 → 行 ----------
function buildLines(items) {
  const gutters = findGuttersBanded(items.filter((x) => x.str.trim() !== ""));
  const crossesGutter = (a, b, sz, base) => {
    const gl = Math.min(a, b), gr = Math.max(a, b);
    return gr - gl > 0.45 * sz && gutters.some((g) => g > gl - 1 && g < gr + 1 && gutterAt(gutters, g, base));
  };
  const bucket = (v) => Math.round(v * 2) / 2;
  const sorted = items.slice().sort((p, q) => (bucket(q.base) - bucket(p.base)) || (p.x0 - q.x0));
  const lines = [];
  for (const it of sorted) {
    const blank = it.str.trim() === "";
    // 空白片段當「橋」接起同一行的字；但太寬的空白（表格欄與欄之間）不能接
    if (blank && it.x1 - it.x0 > 2.2 * it.size) continue;
    let best = null, bestScore = Infinity;
    for (let k = lines.length - 1; k >= 0 && k >= lines.length - 40; k--) {
      const ln = lines[k];
      const sz = Math.max(ln.size, it.size);
      const dy = Math.abs(ln.base - it.base);
      if (dy > 0.35 * sz) continue;
      // 字級差很多（例如首字放大的 S）不算同一行；上下標在後面另外處理
      if (!blank && Math.max(ln.size, it.size) / Math.min(ln.size, it.size) > 1.6) continue;
      const gap = it.x0 - ln.x1;
      const gapBack = ln.x0 - it.x1;
      if (gap > 1.1 * sz || gapBack > 1.1 * sz) continue;
      if (gap > 0 && crossesGutter(ln.x1, it.x0, sz, it.base)) continue;
      if (gapBack > 0 && crossesGutter(it.x1, ln.x0, sz, it.base)) continue;
      const score = dy + Math.max(0, gap, gapBack) * 0.1;
      if (score < bestScore) { best = ln; bestScore = score; }
    }
    if (best) addToLine(best, it);
    else if (!blank) lines.push(newLine(it));
  }
  mergeSmallIntoLines(lines);
  for (const ln of lines) finishLine(ln);
  lines.gutters = gutters;
  return lines;
}

// 上標/下標、圈圈數字（字小、垂直重疊、水平相鄰）併進主行。
// 行距很緊時，下一行的上標也會碰到上一行 → 挑位置最像「緊跟在某個字後面的上／下標」的那一行
function scriptFit(small, big) {
  const dy = (small.base - big.base) / big.size;
  let h = 2;
  for (const it of big.items) if (it.str.trim()) h = Math.min(h, Math.abs(small.x0 - it.x1) / big.size);
  return (dy >= 0 ? Math.abs(dy - 0.38) : Math.abs(dy + 0.18)) + 0.5 * h;
}
function mergeSmallIntoLines(lines) {
  let merged = true;
  while (merged) {
    merged = false;
    for (let a = 0; a < lines.length && !merged; a++) {
      const small = lines[a];
      let host = null, fit = Infinity;
      for (let b = 0; b < lines.length; b++) {
        if (a === b) continue;
        const big = lines[b];
        if (small.size > big.size * 0.85) continue;
        if (small.x1 - small.x0 > 4 * big.size && small.chars > 6) continue;
        const vOverlap = Math.min(small.top, big.top) - Math.max(small.bottom, big.bottom);
        if (vOverlap < 0.25 * small.size) continue;
        const gap = Math.max(small.x0 - big.x1, big.x0 - small.x1);
        if (gap > 0.6 * big.size) continue;
        const f = scriptFit(small, big);
        if (f < fit) { fit = f; host = big; }
      }
      if (host) {
        for (const it of small.items) addToLine(host, it, true);
        lines.splice(a, 1);
        merged = true;
      }
    }
  }
}

function finishLine(ln) {
  ln.items.sort((p, q) => p.x0 - q.x0);
  ln.runs = itemsToRuns(ln.items, ln.size, ln.base);
  ln.text = runsText(ln.runs);
  let monoChars = 0, all = 0, boldChars = 0, itChars = 0;
  for (const it of ln.items) {
    const n = it.str.replace(/\s/g, "").length;
    all += n; if (it.mono) monoChars += n; if (it.bold) boldChars += n; if (it.italic) itChars += n;
  }
  ln.allItalic = all > 0 && itChars / all >= 0.9;
  ln.code = all > 0 && monoChars / all >= 0.6;
  ln.allBold = all > 0 && boldChars / all >= 0.98;
  const first = ln.items.find((it) => it.str.trim());
  ln.startsBold = !!(first && first.bold);
}

function newLine(it) {
  return { items: [it], x0: it.x0, x1: it.x1, top: it.top, bottom: it.bottom, base: it.base, size: it.size, sizeW: it.size * it.str.length, chars: it.str.length };
}
function addToLine(ln, it, keepBase) {
  ln.items.push(it);
  ln.x0 = Math.min(ln.x0, it.x0);
  ln.x1 = Math.max(ln.x1, it.x1);
  ln.top = Math.max(ln.top, it.top);
  ln.bottom = Math.min(ln.bottom, it.bottom);
  if (!keepBase && it.str.trim() !== "") {
    ln.sizeW += it.size * it.str.length;
    ln.chars += it.str.length;
    ln.size = ln.sizeW / ln.chars;
  }
}

// ---------- 文字片段 → 帶樣式的「段」（runs）----------
function itemsToRuns(items, size, base) {
  const runs = [];
  let prev = null;
  const scriptOf = (it) => {
    if (base === undefined || it.size > 0.86 * size) return "";
    if (it.base > base + 0.18 * size) return "sup";
    if (it.base < base - 0.1 * size) return "sub";
    return "";
  };
  const push = (t, it) => {
    const last = runs[runs.length - 1];
    const b = !!it.bold, i = !!it.italic, sc = scriptOf(it);
    if (last && (last.b === b && last.i === i && last.s === sc || /^\s+$/.test(t))) last.t += t;
    else runs.push({ t, b, i, s: sc });
  };
  for (const it of items) {
    if (prev) {
      const gap = it.x0 - prev.x1;
      const tail = runsText(runs);
      const needSpace = gap > 0.12 * size && !/\s$/.test(tail) && !/^\s/.test(it.str) &&
        !(CJK_RE.test(tail.slice(-1)) && CJK_RE.test(it.str[0]));
      if (needSpace) push(" ", it);
    }
    if (it.runs) runs.push(...it.runs.map((r) => ({ ...r })));
    else push(it.str, it);
    prev = it;
  }
  for (const r of runs) r.t = r.t.replace(/\s+/g, " ");
  if (runs.length) { runs[0].t = runs[0].t.replace(/^\s+/, ""); runs[runs.length - 1].t = runs[runs.length - 1].t.replace(/\s+$/, ""); }
  return runs.filter((r) => r.t);
}
const runsText = (runs) => runs.map((r) => r.t).join("");

// ---------- 欄位 ----------
function assignColumns(lines, gutters) {
  for (const ln of lines) {
    const cx = (ln.x0 + ln.x1) / 2;
    let c = 0;
    ln.col = null;
    for (const g of gutters) {
      if (!gutterAt(gutters, g, ln.base)) continue;
      if (ln.x0 < g - 2 && ln.x1 > g + 2) { ln.col = -1; break; } // 橫跨欄縫的整行
      if (cx > g) c++;
    }
    // 這個高度沒有任何欄縫（例如分欄內文上方的整頁寬表格）→ 當成橫跨整頁的單欄區
    if (ln.col === null && gutters.length && !gutters.some((g) => gutterAt(gutters, g, ln.base))) ln.col = -1;
    if (ln.col === null) ln.col = c;
  }
}

function colBounds(lines) {
  const b = {};
  for (const l of lines) {
    if (l.grid) continue;
    const k = l.col;
    if (!b[k]) b[k] = { x0: l.x0, x1: l.x1 };
    b[k].x0 = Math.min(b[k].x0, l.x0); b[k].x1 = Math.max(b[k].x1, l.x1);
  }
  return b;
}

// 一行實際有字的左右範圍（頭尾的空白片段不算）
function inkSpan(ln) {
  let x0 = Infinity, x1 = -Infinity;
  for (const it of ln.items) if (it.str.trim()) { x0 = Math.min(x0, it.x0); x1 = Math.max(x1, it.x1); }
  return x0 < x1 ? { x0, x1 } : { x0: ln.x0, x1: ln.x1 };
}

// ---------- 表格／圖內文字偵測 ----------
const isMarker = (t) => /^([\dIVX]+(\.\d+)*\.?|[•·▪◦\-–*]|\(\w{1,3}\)|\[\d+\]|\(\d+\))$/.test(t.trim());

function markGrid(lines) {
  const sameBand = (a, b) => a.col === b.col && Math.abs(a.base - b.base) < 0.45 * Math.max(a.size, b.size) &&
    Math.max(a.size, b.size) / Math.min(a.size, b.size) <= 1.6;
  const bands = new Map();
  for (const ln of lines) bands.set(ln, lines.filter((o) => sameBand(o, ln)));
  let pageX0 = Infinity, pageX1 = -Infinity;
  for (const l of lines) { pageX0 = Math.min(pageX0, l.x0); pageX1 = Math.max(pageX1, l.x1); }
  const pageW = Math.max(1, pageX1 - pageX0);
  const cbounds = colBounds(lines);
  const multi = (ln) => {
    const band = bands.get(ln);
    if (band.length < 2) return false;
    if (band.length === 2) {
      const [a, b] = band.slice().sort((p, q) => p.x0 - q.x0);
      if (isMarker(a.text) || isMarker(b.text)) return false;
      // 兩段都很寬 → 是左右兩欄的內文，不是表格
      if (a.x1 - a.x0 > 0.3 * pageW && b.x1 - b.x0 > 0.3 * pageW) return false;
    }
    // 段落裡被行內公式切開的一行：第一段就是一長串英文、從欄的左邊開始、而且整列靠得很近 → 不是表格
    const sb = band.slice().sort((p, q) => p.x0 - q.x0);
    const cb = cbounds[ln.col];
    const first = sb[0];
    const words = (first.text.match(/[A-Za-z]{2,}/g) || []).length;
    if (cb && words >= 4 && first.x1 - first.x0 > 0.35 * (cb.x1 - cb.x0) && Math.abs(first.x0 - cb.x0) < 2 * first.size &&
      sb.every((x, i) => i === 0 || x.x0 - sb[i - 1].x1 < 2.5 * x.size)) return false;
    // 第一段很短也一樣（「Here, θold」＋「is the vector of …」）：幾段之間沒有欄距、合起來排滿整欄、又有一串單字 → 內文
    if (cb) {
      const spans = sb.map(inkSpan).sort((p, q) => p.x0 - q.x0);
      let end = spans[0].x1, tight = true;
      for (const s of spans.slice(1)) { if (s.x0 - end > 0.9 * ln.size) tight = false; end = Math.max(end, s.x1); }
      const prose = (sb.map((x) => x.text).join(" ").match(/[A-Za-z]{3,}/g) || []).length;
      if (tight && prose >= 5 && Math.abs(spans[0].x0 - cb.x0) < 2 * ln.size && end - spans[0].x0 > 0.8 * (cb.x1 - cb.x0)) return false;
    }
    return true;
  };
  const aligned = (a, b, tol = 2) => Math.abs(a.x0 - b.x0) < tol || Math.abs(a.x1 - b.x1) < tol ||
    Math.abs((a.x0 + a.x1) / 2 - (b.x0 + b.x1) / 2) < tol;

  // (1) 一列切成多段，而且「上下附近的另一列」也是多段、且有對齊的格子 → 表格或圖內標籤。
  //     只有單獨一列多段（例如段落中間的圈圈數字、公式編號）不算。
  for (const ln of lines) {
    if (!multi(ln)) continue;
    const mine = bands.get(ln);
    for (const o of lines) {
      if (o.col !== ln.col || bands.get(o) === mine || mine.includes(o) || !multi(o)) continue;
      if (Math.abs(o.base - ln.base) > 5 * Math.max(o.size, ln.size)) continue;
      // 至少要有「不是行首」的格子對齊，或兩組以上對齊（只有左邊界對齊的，是一般段落）
      const other = bands.get(o);
      const left0 = Math.min(...mine.map((x) => x.x0)), left1 = Math.min(...other.map((x) => x.x0));
      let pairs = 0, inner = false;
      for (const a of mine) for (const b of other) {
        if (a === b || !aligned(a, b)) continue;
        pairs++;
        if (a.x0 > left0 + a.size && b.x0 > left1 + b.size) inner = true;
      }
      if (inner || pairs >= 2) { ln.grid = true; break; }
    }
  }
  for (const ln of lines) if (!ln.grid && bands.get(ln).some((o) => o.grid)) ln.grid = true;

  // (2) 欄距很窄的表格：連續 5 列以上，在同一個 x 位置都有「一段空白後開始的字」→ 表格的欄
  const byCol = {};
  for (const ln of lines) (byCol[ln.col] = byCol[ln.col] || []).push(ln);
  for (const col of Object.values(byCol)) {
    col.sort((a, b) => b.base - a.base);
    const anchors = col.map((ln) => {
      const xs = [];
      let prev = null;
      for (const it of ln.items) {
        if (!it.str.trim()) continue;
        if (prev && it.x0 - prev.x1 >= 0.3 * ln.size && it.x0 > ln.x0 + 1.5 * ln.size) xs.push(it.x0);
        prev = it;
      }
      return xs;
    });
    for (let i = 0; i < col.length; i++) {
      for (const x of anchors[i]) {
        let j = i;
        while (j + 1 < col.length && col[j].base - col[j + 1].base < 2.6 * col[j].size &&
          (anchors[j + 1].some((y) => Math.abs(y - x) < 0.8) || Math.abs(col[j + 1].x0 - x) < 0.8)) j++;
        if (j - i + 1 >= 5) for (let k = i; k <= j; k++) col[k].grid = true;
      }
    }
  }

  // (3) 夾在表格列之間的窄列（例如合併儲存格「Frame work」）也算表格
  const sorted = lines.slice().sort((a, b) => b.base - a.base);
  const w = colBounds(lines);
  for (let i = 1; i < sorted.length - 1; i++) {
    const ln = sorted[i];
    if (ln.grid) continue;
    const near = (o) => o.col === ln.col && o.grid && Math.abs(o.base - ln.base) < 2.2 * ln.size &&
      Math.min(o.x1, ln.x1) - Math.max(o.x0, ln.x0) > -ln.size;
    const cw = w[ln.col] ? w[ln.col].x1 - w[ln.col].x0 : 1e9;
    if (sorted.slice(0, i).some(near) && sorted.slice(i + 1).some(near) && ln.x1 - ln.x0 < 0.8 * cw) ln.grid = true;
  }
}

// 非表格的同一行碎片（被圈圈數字、超連結、寬空白切開的）接回同一行
function rejoinPieces(lines) {
  const out = [];
  const used = new Set();
  const sorted = lines.slice().sort((a, b) => b.base - a.base || a.x0 - b.x0);
  for (const ln of sorted) {
    if (used.has(ln)) continue;
    used.add(ln);
    if (ln.grid || ln.code) { out.push(ln); continue; }
    let cur = ln;
    for (const o of sorted) {
      if (used.has(o) || o.grid || o.code || o.col !== cur.col) continue;
      if (Math.abs(o.base - cur.base) > 0.35 * Math.max(o.size, cur.size)) continue;
      const so = inkSpan(o), sc = inkSpan(cur);
      let gap = Math.max(so.x0 - sc.x1, sc.x0 - so.x1);
      // 「(…)²」：上標已先併進來、比右括號還靠右 → 只看正常大小的字來量間距
      if (gap < -0.5 * cur.size) {
        const main = inkSpan({ ...cur, items: cur.items.filter((it) => it.size > 0.86 * cur.size) });
        gap = Math.max(so.x0 - main.x1, main.x0 - so.x1);
      }
      if (gap < -0.5 * cur.size || gap > 3 * Math.max(o.size, cur.size)) continue;
      if (Math.max(o.size, cur.size) / Math.min(o.size, cur.size) > 1.6) continue;
      // 像作者列那樣、名字之間空很開：各自留在原位，不要接成一句（否則重畫時名字會擠在一起）
      if (gap > 1.8 * Math.max(o.size, cur.size)) continue;
      for (const it of o.items) addToLine(cur, it, o.size < 0.85 * cur.size);
      used.add(o);
    }
    if (cur.items.length !== ln.items.length || cur === ln) finishLine(cur);
    out.push(cur);
  }
  return out;
}

const HEADING_RE = /^((\d+(\.\d+)*\.?|[IVX]+\.|[A-Z]\.)\s+\S|(abstract|introduction|conclusions?|references|acknowledg(e)?ments?|related work|discussion|results|methods?|background|evaluation)\b)/i;
// 「Figure 4:」「Table 2.」才是圖表標題；內文換行剛好以「Figure 16.4, every…」開頭的不是
const CAPTION_RE = /^((figure|fig\.|table|listing|algorithm|tab\.)\s*[\dA-Z]+(?:\.\d+)*\s*[.:](?=\s|$)|\([a-z0-9]{1,2}\)\s+[A-Z])/i;
const REAL_CAPTION_RE = /^(figure|fig\.|table|listing|algorithm|tab\.)\s*[\dA-Z]+(?:\.\d+)*\s*[.:]\s+\S+\s+\S+/i;
const BARE_CAPTION_RE = /^(figure|fig\.|table|listing|algorithm|tab\.)\s*[\dA-Z]+(?:\.\d+)*\s*[.:]$/i;
function isHeadingLine(ln) {
  const t = ln.text.trim();
  const words = t.split(/\s+/).length;
  if (words > 12 || /[.,;]$/.test(t) || !HEADING_RE.test(t)) return false;
  // 內文換行剛好以數字開頭（「9 provides a comparative analysis of ReEvo [92], …, and」）不是標題：
  // 編號後面接小寫字、含文獻引用、或以 and/of/the 這類虛詞結尾
  if (/^(\d+(\.\d+)*\.?|[IVX]+\.|[A-Z]\.)\s+[a-z]/.test(t) || /\[\d/.test(t) || /\s(and|or|of|the|to|in|a|an|for|with|by|on|as|at)$/i.test(t)) return false;
  return true;
}

// ---------- 行 → 段落區塊 ----------
function buildBlocks(items, allRules = []) {
  const rules = allRules.filter((r) => r.x1 - r.x0 > 30);
  const raw = buildLines(collapseFractions(composeAccents(items), allRules));
  assignColumns(raw, raw.gutters);
  markGrid(raw);
  // 有框線的表格：整塊標成表格
  for (const reg of tableRegions(raw, rules)) {
    for (const l of raw) if (l.base > reg.y0 && l.base < reg.y1 && l.x0 >= reg.x0 - 2 && l.x1 <= reg.x1 + 2) l.grid = true;
  }
  const joined = rejoinPieces(raw);
  assignColumns(joined, raw.gutters);
  // 圖表標題（Figure 4: …）常被一起圈進圖的範圍而標成表格，但它是要翻的句子
  joined.sort((p, q) => (q.top - p.top) || (p.x0 - q.x0));
  for (let i = 0; i < joined.length; i++) {
    const c = joined[i];
    if (!c.grid || !REAL_CAPTION_RE.test(c.text.trim())) continue;
    c.grid = false;
    let prev = c;
    for (let j = i + 1; j < joined.length; j++) {
      const l = joined[j];
      if (l.base >= prev.base) continue;
      if (prev.base - l.base > 1.6 * c.size) break;
      if (!l.grid || Math.abs(l.size - c.size) > 0.6 || Math.abs(l.x0 - c.x0) > 2 * c.size || CAPTION_RE.test(l.text.trim())) continue;
      l.grid = false; prev = l;
    }
  }
  // 段落開頭幾行剛好和旁邊的窄欄（例如 Keywords）同高，被誤判成表格：
  // 從段落第一行往上，把左右邊界一致、行距正常的整行文字接回段落
  joined.sort((p, q) => (q.top - p.top) || (p.x0 - q.x0));
  for (let i = 0; i < joined.length; i++) {
    const c = joined[i];
    if (c.grid || c.code || c.x1 - c.x0 < 20 * c.size) continue;
    let prev = c;
    for (let j = i - 1; j >= 0; j--) {
      const l = joined[j];
      if (l.x1 <= c.x0 || l.x0 >= c.x1 || l.base <= prev.base) continue;
      const lead = l.base - prev.base;
      if (lead > 1.6 * c.size || !l.grid) break;
      if (lead < 0.8 * c.size || Math.abs(l.size - c.size) > 0.3 * c.size || Math.abs(l.x0 - c.x0) > 0.5 * c.size || Math.abs(l.x1 - c.x1) > 2 * c.size) break;
      if (l.text.trim().split(/\s+/).length < 6) break;
      l.grid = false; prev = l;
    }
  }
  const lines = joined.sort((p, q) => (q.top - p.top) || (p.x0 - q.x0));
  markAlgorithms(lines, rules);
  const cb = colBounds(lines);
  // 橫跨兩欄的內容（標題、作者）以整頁文字範圍為準
  let px0 = Infinity, px1 = -Infinity;
  for (const l of lines) { px0 = Math.min(px0, l.x0); px1 = Math.max(px1, l.x1); }
  cb[-1] = { x0: px0, x1: px1 };
  const colW = (col) => (cb[col] ? cb[col].x1 - cb[col].x0 : 1e9);
  // 這一行是否「左右都留白」（置中的短行，例如標題、作者、單位）
  const floating = (l) => {
    const c = cb[l.col] || cb[-1];
    return l.x0 - c.x0 > 1.5 * l.size && c.x1 - l.x1 > 1.5 * l.size;
  };
  const blocks = [];
  for (const ln of lines) {
    let best = null, bestGap = Infinity;
    // 項目符號（• ◦ ▪ ■ ●）開頭的行：新的條列項目，不接在上一段後面
    const bulletStart = /^\s*[•◦▪■●‣∙]\s*\S/.test(ln.text);
    const bareCaption = BARE_CAPTION_RE.test(ln.text.trim());
    const startsNew = bulletStart || (CAPTION_RE.test(ln.text) && !bareCaption) || (isHeadingLine(ln) && ln.x1 < ln.x0 + 0.85 * colW(ln.col));
    const boldLead = ln.startsBold && !ln.allBold; // 粗體引導句開頭的新段落
    for (const bl of (ln.grid || ln.spread || startsNew) ? [] : blocks) {
      if (bl.grid || bl.spread || bl.code !== !!ln.code) continue;
      const lastLn = bl.lines[bl.lines.length - 1];
      // 粗體引導句換行（上一行整行粗體、還沒結束）→ 同一段；否則粗體開頭就是新段落
      if (boldLead && !(lastLn.allBold && !/[.:]$/.test(lastLn.text))) continue;
      const sz = Math.max(bl.size, ln.size);
      const ratio = ln.size / bl.size;
      if (ratio < 0.9 || ratio > 1.11) continue;
      if (!!ln.algo !== !!lastLn.algo) continue;
      // 演算法：上一行排到右邊界才可能是同一步驟折行
      if (ln.algo && (lastLn.x1 < ln.algo.x1 - 5 * ln.size || /^\d+\s*:/.test(ln.text))) continue;
      // 句尾剛好換行成「… provided in / Table 3.」：接在還沒結束的上一行後面才算內文
      if (bareCaption && /[.!?:]$/.test(lastLn.text)) continue;
      const vgap = (lastLn.base - 0.25 * lastLn.size) - (ln.base + 0.75 * ln.size);
      if (vgap < -0.45 * sz || vgap > 0.9 * sz) continue;
      const lead = lastLn.base - ln.base;
      if (lead < 0.8 * sz || lead > 2.0 * sz) continue;
      const ov = Math.min(bl.x1, ln.x1) - Math.max(bl.x0, ln.x0);
      const minW = Math.min(bl.x1 - bl.x0, ln.x1 - ln.x0);
      if (ov < 0.5 * minW) continue;
      // 上一行以連字號斷字（Fig- / ure），一定是同一段
      const hyphenCont = /[A-Za-z]-$/.test(lastLn.text) && /^[a-z]/.test(ln.text);
      if (!bl.code && !hyphenCont) {
        const indented = ln.x0 > bl.x0 + 0.8 * sz && ln.x0 - bl.x0 < 4 * sz && lastLn.x0 <= bl.x0 + 0.3 * sz;
        const colRight = Math.max(bl.x1, (cb[lastLn.col] || cb[-1]).x1);
        const prevShort = lastLn.x1 < colRight - 2.5 * sz && /[.!?:;。！？：；]$/.test(lastLn.text);
        if ((indented && bl.lines.length > 1) || prevShort) continue;
        if (bl.lines.length === 1 && isHeadingLine(lastLn) && lastLn.x1 < bl.x0 + 0.85 * colW(lastLn.col)) continue;
        // 粗體標題行 → 一般內文：分開
        if (bl.lines.every((l) => l.allBold) && !ln.allBold && !ln.startsBold && !/[.:]$/.test(lastLn.text)) continue;
        // 整行換了樣式（例如一般內文 → 斜體的 Finding 框）：分開
        if (ln.allItalic !== bl.lines.every((l) => l.allItalic)) continue;
        if (ln.allBold && !lastLn.allBold) continue;
        // 置中的短行（作者、單位）：中心點要對齊才算同一段
        // 但左邊切齊上一行的（條列項目、摘要的最後一行剛好比較短）是同一段的結尾，不是置中行
        // 右邊切齊的（段落首行縮排、下一行頂到左邊）也是同一段
        if ((floating(ln) || floating(lastLn)) && Math.abs(ln.x0 - lastLn.x0) > 1 && Math.abs(ln.x1 - lastLn.x1) > 1 && Math.abs((ln.x0 + ln.x1) / 2 - (lastLn.x0 + lastLn.x1) / 2) > 3) continue;
      }
      if (vgap < bestGap) { bestGap = vgap; best = bl; }
    }
    if (best) {
      best.lines.push(ln);
      best.x0 = Math.min(best.x0, ln.x0); best.x1 = Math.max(best.x1, ln.x1);
      best.top = Math.max(best.top, ln.top); best.bottom = Math.min(best.bottom, ln.bottom);
      best.sizeSum += ln.size * ln.text.length; best.len += ln.text.length;
      best.size = best.sizeSum / best.len;
    } else {
      blocks.push({ grid: !!ln.grid, spread: !!ln.spread, code: !!ln.code, col: ln.col, lines: [ln], x0: ln.x0, x1: ln.x1, top: ln.top, bottom: ln.bottom, size: ln.size, sizeSum: ln.size * ln.text.length, len: ln.text.length });
    }
  }
  mergeDropCaps(blocks);
  return blocks.filter((bl) => !bl.dead).map((bl, id) => {
    const runs = joinLineRuns(bl.lines.map((l) => l.runs));
    const plain = runsText(runs);
    let bChars = 0, iChars = 0, n = 0;
    for (const r of runs) { const k = r.t.replace(/\s/g, "").length; n += k; if (r.b) bChars += k; if (r.i) iChars += k; }
    const bold = n > 0 && bChars / n >= 0.9, italic = n > 0 && iChars / n >= 0.9;
    // 置中判斷：左右留白差不多，而且兩邊都有明顯留白
    const c = cb[bl.col] || cb[-1];
    const lm = bl.x0 - c.x0, rm = c.x1 - bl.x1;
    const tol = Math.max(4, 0.04 * (c.x1 - c.x0));
    // 置中：左右留白差不多（兩邊都有留白），或是橫跨整頁的標題剛好在頁面正中央
    const cx = (l) => (l.x0 + l.x1) / 2;
    const multiCentered = bl.lines.length > 1 && bl.lines.every((l) => Math.abs(cx(l) - cx(bl.lines[0])) < 3) &&
      bl.lines.some((l) => (l.x1 - l.x0) < (bl.x1 - bl.x0) - 3 * bl.size);
    const centered = !bl.grid && Math.abs(lm - rm) < tol &&
      ((lm > 1.5 * bl.size && rm > 1.5 * bl.size) || (bl.col === -1 && bl.lines.length === 1) || multiCentered);
    return {
      id,
      grid: bl.grid,
      code: bl.code,
      algo: !!bl.lines[0].algo,
      col: bl.col,
      x0: bl.x0, x1: bl.x1, y0: bl.bottom, y1: bl.top,
      size: bl.size,
      lineCount: bl.lines.length,
      lineHeight: bl.lines.length > 1 ? (bl.lines[0].base - bl.lines[bl.lines.length - 1].base) / (bl.lines.length - 1) : bl.size * 1.2,
      text: plain,
      src: runsToTagged(runs, bold, italic), // 送去翻譯的文字（粗斜體以 <b>/<i> 標記）
      bold, italic,
      align: centered ? "center" : "left",
      bars: bl.lines.flatMap((l) => l.items.filter((it) => it.bar).map((it) => it.bar)), // 行內分數的橫線，回填譯文時要蓋掉
      colX0: c.x0, colX1: c.x1, // 欄位左右界：單行短句可以往右延伸，不必縮小字
    };
  });
}

// 首字放大（例如段落開頭的大寫 S）：接到右邊那段的開頭，一起隱藏、一起翻
function mergeDropCaps(blocks) {
  for (const cap of blocks) {
    const t = cap.lines.map((l) => l.text).join("").trim();
    if (cap.lines.length !== 1 || !/^[A-Z]$/.test(t)) continue;
    const target = blocks.find((b) => b !== cap && !b.dead && !b.grid && b.size < cap.size / 1.6 &&
      b.lines[0].x0 >= cap.x1 - 2 && b.lines[0].x0 - cap.x1 < 1.2 * cap.size &&
      b.top >= cap.bottom && b.top <= cap.top + 1.2 * b.size);
    if (!target) continue;
    const first = target.lines[0];
    if (first.runs.length) first.runs[0] = { ...first.runs[0], t: t + first.runs[0].t };
    first.text = t + first.text;
    target.x0 = Math.min(target.x0, cap.x0);
    target.bottom = Math.min(target.bottom, cap.bottom);
    target.top = Math.max(target.top, cap.top);
    cap.dead = true;
  }
}

function joinLineRuns(lineRuns) {
  const out = [];
  for (const runs of lineRuns) {
    if (!runs.length) continue;
    if (out.length) {
      const last = out[out.length - 1];
      const nextT = runs[0].t;
      if (/[A-Za-z]-$/.test(last.t) && /^[a-z]/.test(nextT)) last.t = last.t.slice(0, -1); // 斷字連字號
      else if (!(CJK_RE.test(last.t.slice(-1)) && CJK_RE.test(nextT[0]))) last.t += " ";
    }
    for (const r of runs) {
      const last = out[out.length - 1];
      if (last && last.b === r.b && last.i === r.i && last.s === r.s) last.t += r.t;
      else out.push({ ...r });
    }
  }
  return out;
}

function runsToTagged(runs, allBold, allItalic) {
  const esc = (t) => t.replace(/</g, "‹").replace(/>/g, "›");
  return runs.map((r) => {
    let t = esc(r.t);
    if (!t.trim()) return t;
    const lead = t.match(/^\s*/)[0], trail = t.match(/\s*$/)[0];
    t = t.trim();
    if (r.i && !allItalic) t = `<i>${t}</i>`;
    if (r.b && !allBold) t = `<b>${t}</b>`;
    if (r.s) t = `<${r.s}>${t}</${r.s}>`;
    return lead + t + trail;
  }).join("");
}

/** 判斷區塊是否值得翻譯（排除程式碼、純數字、公式、太短的標籤） */
export function isTranslatable(block, opts = {}) {
  const t = block.text.trim();
  if (block.code) return false;
  // 演算法的控制語句（8: end if、10: for …）：保留原文，縮排與符號才不會亂
  if (block.algo && /^(\d+\s*:?\s*)?(end|for|foreach|while|if|else|elif|repeat|until|return|function|procedure|loop|do|then|break|continue)\b/i.test(t)) return false;
  if (block.grid && !opts.translateGrid) return false;
  // 表格裡一行同時包含好幾格數字（例如「7 47 3 2 2.13」）：翻譯時數字常被吃掉，保留原文
  if (block.grid && /(?:^|\s)[\d.,~%×µ]+(?:\s+[\d.,~%×µ]+){2,}(?:\s|$)/.test(t)) return false;
  const nWords = t.split(/\s+/).length;
  // 比內文小、又很短的字：多半是圖裡的標籤、座標軸
  if (!opts.translateGrid && block.bodySize && block.size < 0.88 * block.bodySize &&
      nWords <= 6 && block.lineCount <= 2 && !CAPTION_RE.test(t) && !HEADING_RE.test(t)) return false;
  // 頁首、頁尾（期刊名、卷期、頁碼）：在頁面上下緣、單行、字不比內文大
  if (opts.page && block.lineCount === 1 && block.size <= (block.bodySize || 99) * 1.05) {
    const [, py0, , py1] = opts.page.view;
    const m = 0.06 * (py1 - py0);
    if (block.y0 > py1 - m || block.y1 < py0 + m) return false;
  }
  if (t.length < 4) return false;
  const letters = (t.match(/[A-Za-zÀ-ɏ]/g) || []).length;
  const words = (t.match(/[A-Za-z]{2,}/g) || []).length;
  if (letters / t.length < 0.45) return false;
  if (words < 2 && t.length < 25) return /[A-Za-z]{4,}/.test(t);
  if (/^(doi|https?:|www\.)/i.test(t) && !/\s/.test(t)) return false;
  // 數學式：有運算符號、卻幾乎沒有一般英文單字（例如「ye p = ys p + ap, ye p ≤ A ∀p ∈ P (6)」）
  const proseWords = (t.match(/\b[A-Za-z]{4,}\b/g) || []).length;
  if (/[=≤≥≠∀∈∉∑∏∫⇒∪∩⊆√]/.test(t) && proseWords < 2) return false;
  // 公式的一部分（「maximize_θ Ê_t」）：帶上下標、整塊只有一個單字
  if (/<su[bp]>/.test(block.src || "") && words <= 1 && t.length < 40) return false;
  // 看起來像程式碼（大量符號、底線、括號）
  const codeChars = (t.match(/[{}();=_<>\[\]#]/g) || []).length;
  if (codeChars / t.length > 0.12 && /[;{}]|\w\(/.test(t)) return false;
  return true;
}
