// 小型字型子集不能缺字：把「全部字型」與「子集」畫出來的字形逐一比對。
// 用法：FONT=/path/to/font.ttf node test/subset.mjs（需要 TrueType 字型，例如 tools/make_font.py 產生的）
import fs from "node:fs";
import os from "node:os";
import assert from "node:assert/strict";
import fontkit from "@pdf-lib/fontkit";
import { padSubsetGlyphs } from "../src/pdf/compose.js";

const bytes = fs.readFileSync(process.env.FONT || os.homedir() + "/.local/share/zbp/NotoSansTC-Regular.ttf");
const text = "Algorithm this neighbor 演算法參考文獻，。（）ÂÊθε";
async function check(pad) {
  const font = fontkit.create(bytes), subset = font.createSubset();
  if (pad) padSubsetGlyphs(subset);
  const ids = [...text].map((ch) => font.glyphForCodePoint(ch.codePointAt(0)).id);
  const mapped = ids.map((id) => subset.includeGlyph(id));
  const chunks = [];
  await new Promise((done, fail) => subset.encodeStream().on("data", (c) => chunks.push(c)).on("end", done).on("error", fail));
  const small = fontkit.create(Buffer.concat(chunks.map((c) => Buffer.from(c))));
  assert.equal(small.head.indexToLocFormat, 0, "這個測試要用到短格式");
  return ids.filter((id, i) => {
    try { return small.getGlyph(mapped[i]).path.toSVG() !== font.getGlyph(id).path.toSVG(); } catch (e) { return true; }
  }).length;
}
const before = await check(false), after = await check(true);
assert.equal(after, 0, `有 ${after} 個字形錯誤`);
console.log(`✅ 小型子集：未補齊時錯 ${before} 個字形，補齊後 0 個`);
