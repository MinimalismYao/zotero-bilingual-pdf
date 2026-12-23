// 把譯文放回原本的位置，並產生「左原文、右譯文」的雙語 PDF。
import {
  PDFDocument, PDFPage, PDFArray, PDFName, rgb, degrees, StandardFonts,
  pushGraphicsState, popGraphicsState, setLineWidth, setStrokingColor, setTextRenderingMode, TextRenderingMode,
} from "pdf-lib";
import { fontkit } from "./font.js";
import { hideTextInPage } from "./contentStream.js";

const CJK = /[⺀-鿿豈-﫿＀-￯　-〿]/;
// TeX 數學字型裡 pdf.js 對不到 Unicode 的符號，會以原始字碼（控制字元）出現
export const CTRL_MATH = { "\u0000": "\u2212", "\u0001": "\u00b7", "\u0002": "[", "\u0003": "]", "\u000f": "\u03b5", "\u0016": "", "\u001c": "‹‹", "\u001d": "››" };
// 疊在前一個字上面的重音（x̃、p̂ 沒有現成的單一字元）：借用獨立的重音符號畫上去
const MARKS = { "\u0300": "`", "\u0301": "´", "\u0302": "ˆ", "\u0303": "˜", "\u0304": "¯", "\u0307": "˙", "\u0308": "¨", "\u030c": "ˇ" };
const NO_LINE_START = /^[，。、；：！？）」』】》,.;:!?)\]}%]/;

/**
 * @param {Uint8Array} originalBytes
 * @param {Array} pages    extractLayout 的結果（blocks 內含 translation）
 * @param {Uint8Array} fontBytes  已處理過的單一字型
 * @param {object} opts { layout: 'side'|'alternate'|'mono', textColor:[r,g,b] }
 * @returns {Promise<Uint8Array>}
 */
export async function composeTranslatedPdf(originalBytes, pages, fontBytes, opts = {}) {
  const doc = await PDFDocument.load(originalBytes, { ignoreEncryption: true, updateMetadata: false });
  doc.registerFontkit(fontkit);
  const isCFF = fontBytes[0] === 0x4f && fontBytes[1] === 0x54 && fontBytes[2] === 0x54 && fontBytes[3] === 0x4f; // "OTTO"
  const font = await doc.embedFont(fontBytes, { subset: !(opts.fullFont || isCFF) });
  const charset = new Set(font.getCharacterSet());
  // 不做字型排版（shaping），每個字直接照字碼表取字形。
  // macOS 的 STHeiti、PingFang 等字型用 Apple 自己的排版表，fontkit 會誤套「直排字形」，
  // 讓全形括號（）變成 ︵︶、破折號 —— 變成 ｜｜。中文本來就不需要連字或字距調整。
  const fk = font.embedder && font.embedder.font;
  if (fk && typeof fk.glyphForCodePoint === "function") {
    fk.layout = (text) => ({ glyphs: Array.from(String(text), (ch) => fk.glyphForCodePoint(ch.codePointAt(0))) });
  }
  padSubsetGlyphs(font.embedder && font.embedder.subset);
  // 中文字型裡沒有的符號（† ‡ § ∗ 希臘字母…）改用 PDF 內建字型畫
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const helvOK = new Map();
  const canHelv = (ch) => {
    let ok = helvOK.get(ch);
    if (ok === undefined) { try { helv.encodeText(ch); ok = true; } catch (e) { ok = false; } helvOK.set(ch, ok); }
    return ok;
  };
  const SUBST = {
    ...CTRL_MATH, "\u27e8": "\u2039", "\u27e9": "\u203a", "\u223c": "~", "\u20d7": "", "\u0131": "i", "\u22c5": "\u00b7", "\u2219": "\u00b7", "\u22c6": "*", "\u22a4": "T",
    "\u225c": "=", "\u2254": ":=", "\ufe01": "", "\u0005": "", "\uf020": " ", "\uf0a0": " ", "\uf02b": "+", "\uf02d": "-", "\uf03d": "=", "\uf03e": ">",
    "\u2217": "*", "\u2212": "-", "\u2010": "-", "\u2011": "-", "\ufb01": "fi", "\ufb02": "fl", "\ufb00": "ff", "\ufb03": "ffi", "\u00a0": " ", "\u2009": " ", "\u200b": "" };
  const fonts = {
    pick(ch) {
      if (ch === " " || charset.has(ch.codePointAt(0))) return font;
      if (canHelv(ch)) return helv;
      return null;
    },
    normalize(str) {
      let out = "";
      for (const ch0 of str) {
        const ch = SUBST[ch0] !== undefined ? SUBST[ch0] : ch0;
        for (const c of ch) {
          if (MARKS[c]) { if (fonts.pick(MARKS[c])) out += c; continue; }
          if (fonts.pick(c)) { out += c; continue; }
          const parts = [...c.normalize("NFD")]; // 字型沒有的 ṽ → v＋重音
          if (parts.length > 1 && fonts.pick(parts[0])) { out += parts[0] + parts.slice(1).filter((m) => MARKS[m] && fonts.pick(MARKS[m])).join(""); continue; }
          // 數學斜體字母（𝑥 𝑖 𝑗…）、全形符號等：先換成一般寫法（x i j）再畫，換不了才用 ?
          const k = c.normalize("NFKC");
          out += k !== c && [...k].every((x) => fonts.pick(x)) ? k : "?";
        }
      }
      return out;
    },
  };
  const widthCache = new Map();
  const charW = (ch) => {
    if (MARKS[ch]) return 0;
    let w = widthCache.get(ch);
    if (w === undefined) {
      const f = fonts.pick(ch) || font;
      try { w = f.widthOfTextAtSize(ch, 1); } catch (e) { w = 0.5; }
      widthCache.set(ch, w);
    }
    return w;
  };
  const color = opts.textColor ? rgb(...opts.textColor) : rgb(0.08, 0.08, 0.08);

  const docPages = doc.getPages();
  // 先留一份原文頁面（只複製頁面字典，圖片與字型仍是同一份），雙語版才不會把每張圖存兩次
  const origPages = opts.layout === "mono" ? [] : docPages.map((p) => {
    const leaf = p.node.clone(doc.context);
    const contents = leaf.lookup(PDFName.of("Contents"));
    if (contents instanceof PDFArray) leaf.set(PDFName.of("Contents"), contents.clone(doc.context));
    return PDFPage.of(leaf, doc.context.register(leaf), doc);
  });
  const stats = { hidden: 0, fallbackPages: 0 };

  for (const pg of pages) {
    const page = docPages[pg.index];
    if (!page) continue;
    const blocks = pg.blocks.filter((b) => b.translation && b.translation.trim());
    if (!blocks.length) continue;
    const rects = blocks.map((b) => ({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, grid: !!b.grid }));
    let res = { hidden: 0, perRect: rects.map(() => ({ count: 0 })) };
    const keep = pg.blocks.filter((b) => !(b.translation && b.translation.trim()) && b.text && b.text.trim())
      .map((b) => ({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }));
    try { res = hideTextInPage(doc, page, rects, keep); } catch (e) { /* 解析失敗 → 全部改用白底覆蓋 */ }
    stats.hidden += res.hidden;
    if (res.hidden === 0) stats.fallbackPages++;
    blocks.forEach((b, k) => {
      const pr = res.perRect[k] || { count: 0 };
      if (!pr.count || pr.spill) {
        // 這一塊的原文藏不起來（例如出版社蓋上去的頁首、掃描檔）→ 用白底蓋住再寫譯文
        page.drawRectangle({ x: b.x0 - 1, y: b.y0 - 1, width: b.x1 - b.x0 + 2, height: b.y1 - b.y0 + 2, color: rgb(1, 1, 1) });
      }
      // 行內分數已改寫成 a/b：原本的分數線是圖形、藏不掉，蓋掉
      for (const r of b.bars || []) page.drawRectangle({ x: r.x0 - 0.5, y: r.y - 0.8, width: r.x1 - r.x0 + 1, height: 1.6, color: rgb(1, 1, 1) });
      // 沿用原文顏色（例如藍色標題）；接近黑色就用預設深灰
      let c = color;
      if (pr.color && Math.max(...pr.color) - Math.min(...pr.color) > 0.12) c = rgb(...pr.color);
      // 同一列右邊（或左邊）還有別的文字（例如作者名字一個接一個）：延伸時不能蓋過去
      let colX0 = b.colX0, colX1 = b.colX1;
      for (const o of pg.blocks) {
        if (o === b) continue;
        const ov = Math.min(o.y1, b.y1) - Math.max(o.y0, b.y0);
        if (ov < 0.5 * Math.min(o.y1 - o.y0, b.y1 - b.y0)) continue;
        if (o.x0 >= b.x1 - 1 && colX1 != null) colX1 = Math.min(colX1, o.x0 - 3);
        if (o.x1 <= b.x0 + 1 && colX0 != null) colX0 = Math.max(colX0, o.x1 + 3);
      }
      drawBlock(page, { ...b, colX0, colX1 }, b.translation.trim(), fonts, charW, c);
    });
  }

  if (opts.layout === "mono") return doc.save({ useObjectStreams: false });

  // 組雙語版
  const out = await PDFDocument.create();
  await doc.flush(); // 把用到的中文字型寫進 doc，才能一起複製過去
  const op = origPages;
  const tp = docPages;
  const box = (p) => {
    const c = p.getCropBox();
    return { left: c.x, bottom: c.y, right: c.x + c.width, top: c.y + c.height };
  };
  // 一次嵌入全部頁面：同一次呼叫裡，左右兩頁共用的圖片只會複製一份
  const embedded = await out.embedPages([...op, ...tp], [...op, ...tp].map(box));
  const eo = embedded.slice(0, op.length), et = embedded.slice(op.length);
  for (let i = 0; i < op.length; i++) {
    const w = eo[i].width, h = eo[i].height;
    if (opts.layout === "alternate") {
      out.addPage([w, h]).drawPage(eo[i], { x: 0, y: 0 });
      out.addPage([w, h]).drawPage(et[i], { x: 0, y: 0 });
    } else {
      const p = out.addPage([w * 2, h]);
      p.drawPage(eo[i], { x: 0, y: 0 });
      p.drawPage(et[i], { x: w, y: 0 });
    }
  }
  out.setTitle((doc.getTitle() || "Translated") + " (bilingual)");
  out.setProducer("Zotero Bilingual PDF Translator");
  const bytes = await out.save();
  bytes.stats = stats;
  return bytes;
}

// fontkit 的錯誤：子集很小（字形資料 < 64 KB）時，字形位置以「÷2」的短格式儲存，
// 但奇數長度的字形沒有補齊，位置會算錯而大量缺字 → 每個字形都補到偶數長度
export function padSubsetGlyphs(subset) {
  if (!subset || typeof subset._addGlyph !== "function") return;
  const add = subset._addGlyph;
  subset._addGlyph = function (gid) {
    const index = add.call(this, gid);
    const data = this.glyf[index];
    if (data.length % 2) {
      // 要沿用 fontkit 自己的 Buffer 型別；多出來的那個位元組不會被讀到
      this.glyf[index] = data.constructor.concat([data, data.slice(0, 1)]);
      this.offset += 1;
    }
    return index;
  };
}

// ---------- 譯文中的 <b>/<i> 標記 → 帶樣式的片段 ----------
export function parseRuns(text, baseB, baseI) {
  const runs = [];
  let b = 0, i = 0, last = 0, m;
  let sc = "";
  const re = /<\s*(\/?)\s*(b|i|strong|em|sup|sub)\s*>/gi;
  const push = (t) => {
    t = t.replace(/<[^>]{0,20}>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/[‹›]/g, (c) => (c === "‹" ? "<" : ">"));
    if (t) runs.push({ t, b: baseB || b > 0, i: baseI || i > 0, s: sc });
  };
  while ((m = re.exec(text))) {
    push(text.slice(last, m.index));
    const close = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (tag === "b" || tag === "strong") b = Math.max(0, b + (close ? -1 : 1));
    else if (tag === "sup" || tag === "sub") sc = close ? "" : tag;
    else i = Math.max(0, i + (close ? -1 : 1));
    last = re.lastIndex;
  }
  push(text.slice(last));
  return runs;
}

// 斷行單位：中日韓文字逐字可斷，英文單字不拆開；每個單位帶著粗體/斜體
function tokenizeRuns(runs) {
  const units = [];
  const re = /[A-Za-z0-9À-ɏ\u0300-\u036fͰ-Ͽ_\-./%+=×·()[\]{}<>@#&*'"~^]+|\s+|./gsu;
  for (const r of runs) {
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(r.t))) units.push({ u: m[0], b: r.b, i: r.i, s: r.s || "" });
  }
  return units;
}

function wrapUnits(units, maxW, size, charW) {
  const lines = [];
  let cur = [], curW = 0;
  const uw = (u) => { let w = 0; for (const ch of u.u) w += charW(ch); return w * size * (u.b ? 1.02 : 1) * (u.s ? 0.7 : 1); };
  const hasText = () => cur.some((x) => x.u.trim());
  const flush = () => {
    while (cur.length && !cur[cur.length - 1].u.trim()) cur.pop();
    lines.push(cur); cur = []; curW = 0;
  };
  for (const u of units) {
    if (/^\s+$/.test(u.u)) {
      if (hasText()) { cur.push({ ...u, u: " " }); curW += charW(" ") * size; }
      continue;
    }
    const w = uw(u);
    if (curW + w <= maxW || !hasText() || NO_LINE_START.test(u.u)) {
      if (w > maxW && !hasText() && u.u.length > 1) {
        for (const ch of u.u) {
          const cw = uw({ ...u, u: ch });
          if (curW + cw > maxW && hasText()) flush();
          cur.push({ ...u, u: ch }); curW += cw;
        }
        continue;
      }
      cur.push(u); curW += w;
    } else {
      flush();
      cur.push(u); curW = w;
    }
  }
  if (hasText()) flush();
  return lines.map((ln) => ({ units: ln, width: ln.reduce((t, u) => t + uw(u), 0) }));
}

function drawBlock(page, b, text, fonts, charW, color) {
  let width = Math.max(10, b.x1 - b.x0);
  let bx0 = b.x0;
  // 單行的短句（清單項目、標題、符號定義）右邊通常是空的：先往欄位右緣延伸，放不下才縮小字
  if (b.lineCount === 1 && !b.grid && b.colX1 > b.x1) {
    if (b.align === "center") {
      const cx = (b.x0 + b.x1) / 2;
      const half = Math.min(cx - (b.colX0 ?? b.x0), b.colX1 - cx);
      if (half * 2 > width) { width = half * 2; bx0 = cx - half; }
    } else {
      width = b.colX1 - b.x0;
    }
  }
  const height = Math.max(b.size, b.y1 - b.y0);
  const runs = parseRuns(text, !!b.bold, !!b.italic);
  const units = tokenizeRuns(runs.map((r) => ({ ...r, t: fonts.normalize(r.t) })));
  const isCJK = CJK.test(text);
  const leadFactor = isCJK ? 1.32 : 1.2;
  let size = Math.min(b.size, 40);
  let lines = wrapUnits(units, width, size, charW);
  const minSize = Math.max(3.5, b.size * 0.5);
  // 放不下時先把行距縮緊（最緊 1.12 倍），還是放不下才縮小字
  const minLead = isCJK ? 1.12 : 1.08;
  while (size > minSize && lines.length * size * minLead > height + size * 0.35) {
    size *= 0.95;
    lines = wrapUnits(units, width, size, charW);
  }
  // 最後一行只剩 1～2 個字（例如標題斷成「…確定性測 / 試」）：字稍微縮小一點（最多 12%），把它拉回上一行
  if (isCJK && lines.length >= 2 && lines[lines.length - 1].units.length <= 2) {
    for (let s = size * 0.97; s >= size * 0.88; s *= 0.97) {
      const l2 = wrapUnits(units, width, s, charW);
      if (l2.length < lines.length) { size = s; lines = l2; break; }
    }
  }
  const lead = Math.min(size * leadFactor, Math.max(size * minLead, (height + size * 0.35) / lines.length));
  let y = b.y1 - size * 0.9;
  for (const ln of lines) {
    let x = b.align === "center" ? bx0 + (width - ln.width) / 2 : bx0;
    // 把同樣式、同字型的連續字合成一段再畫（上標往上、下標往下、字縮小）
    let seg = "", segB = false, segI = false, segS = "", segFont = null;
    const flush = () => {
      if (!seg) return;
      const sz = segS ? size * 0.7 : size;
      const dy = segS === "sup" ? size * 0.35 : segS === "sub" ? -size * 0.15 : 0;
      drawStyled(page, seg, x, y + dy, sz, segFont, color, segB, segI);
      let w = 0; for (const ch of seg) w += charW(ch);
      x += w * sz * (segB ? 1.02 : 1);
      seg = "";
    };
    for (const u of ln.units) {
      for (const ch of u.u) {
        if (MARKS[ch]) {
          const prev = seg.slice(-1);
          flush();
          if (!prev) continue;
          const sz = u.s ? size * 0.7 : size, mark = MARKS[ch];
          const dy = (u.s === "sup" ? size * 0.35 : u.s === "sub" ? -size * 0.15 : 0) + (/[\p{Lu}bdfhklt]/u.test(prev) ? 0.2 * sz : 0);
          drawStyled(page, mark, x - ((charW(prev) + charW(mark)) / 2) * sz, y + dy, sz, fonts.pick(mark), color, u.b, false);
          continue;
        }
        const f = fonts.pick(ch);
        if (seg && (f !== segFont || u.b !== segB || u.i !== segI || u.s !== segS)) flush();
        if (!seg) { segFont = f; segB = u.b; segI = u.i; segS = u.s; }
        seg += ch;
      }
    }
    flush();
    y -= lead;
  }
}

// 粗體：填色＋描邊（加粗筆畫）；斜體：文字往右傾斜 12°
function drawStyled(page, text, x, y, size, font, color, bold, italic) {
  if (!text.trim()) return;
  const opts = { x, y, size, font, color };
  if (italic) opts.ySkew = degrees(12);
  if (bold) {
    // 中文標點（。、，）加描邊會被「塗滿」，句號看起來像圓點 • → 標點照一般字畫
    const parts = text.split(/([。，、；：？！「」『』（）《》〈〉．・])/).filter(Boolean);
    let cx = x;
    for (const part of parts) {
      const o = { ...opts, x: cx };
      if (/^[。，、；：？！「」『』（）《》〈〉．・]$/.test(part)) {
        page.drawText(part, o);
      } else {
        page.pushOperators(pushGraphicsState(), setLineWidth(size * 0.035), setStrokingColor(color), setTextRenderingMode(TextRenderingMode.FillAndOutline));
        page.drawText(part, o);
        page.pushOperators(popGraphicsState());
      }
      let w;
      try { w = font.widthOfTextAtSize(part, size); } catch (e) { w = part.length * size; }
      cx += w * 1.02;
    }
  } else {
    page.drawText(text, opts);
  }
}
