// Node 測試：用假的翻譯器跑完整流程
import fs from "node:fs";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { translatePdf } from "../src/pipeline.js";
import { extractLayout, isTranslatable } from "../src/pdf/extract.js";

const [, , input = "sample.pdf", out = "out.pdf", layout = "side"] = process.argv;
const pdfBytes = new Uint8Array(fs.readFileSync(input));
const fontBytes = new Uint8Array(fs.readFileSync("" + (process.env.FONT || "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc") + ""));

const ZH = "實驗室培育的牛肉類似物正逐漸成為培養肉生產中避免犧牲動物的替代方案。生產過程中最具挑戰性的部分是細胞的快速增殖，以及建立大量生產所需的三維結構。在本研究中，我們開發了一種以直接墨水書寫為基礎的三維生物列印培養肉平台。";
const mock = {
  name: "mock",
  async translateBatch(segs) {
    let k = 0;
    const zh = (len) => { let t = ""; while (t.length < len) t += ZH; const o = (t + t).slice(k % 40, k % 40 + len); k += len; return o; };
    // 保留 <b>/<i> 標記，只把標記中間的文字換成中文（像真的模型一樣）
    if (process.env.IDENT) return segs;
    if (process.env.PUNCT) return segs.map((s) => /^<b>/.test(s) ? "<b>功能錯誤。</b>排程器的第一層級正確性期望為功能正確性，測試。" : s);
    return segs.map((s) => s.split(/(<\/?[bi]>)/).map((p) => /^<\/?[bi]>$/.test(p) ? p : (p.trim() ? (p.trim().length <= 2 ? p : zh(Math.max(2, Math.round(p.length * (+process.env.RATIO || 0.4))))) : p)).join(""));
  },
};

const pages = await extractLayout(pdfjsLib, pdfBytes);
for (const pg of pages.slice(0, 1)) {
  for (const b of pg.blocks) console.log(isTranslatable(b) ? "T" : "-", b.lineCount, b.size.toFixed(1), `[${b.x0.toFixed(0)},${b.y0.toFixed(0)}–${b.x1.toFixed(0)},${b.y1.toFixed(0)}]`, b.text.slice(0, 80));
}
const t0 = Date.now();
const res = await translatePdf({
  pdfjsLib, pdfBytes, fontBytes, provider: mock, targetLang: "繁體中文（台灣）", layout,
  skipReferences: true, translateGrid: !!process.env.GRID, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  onStatus: () => {},
});
fs.writeFileSync(out, res.bytes);
console.log("segments", res.segments, "stats", res.stats, "ms", Date.now() - t0, "bytes", res.bytes.length);
