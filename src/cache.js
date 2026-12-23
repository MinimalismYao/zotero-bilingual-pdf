// 譯文快取：每段譯文存在本機，同一段文字只花一次額度。
// 以「原文＋影響譯文的設定」為鍵，不含翻譯服務：Codex 翻到一半額度用完，Claude 可以接著翻剩下的。
// store 由外部注入：{ read(name) => string|"" , write(name, text) }

/** 53-bit 字串雜湊（cyrb53）；只用來當檔名與鍵，不涉及安全性 */
export function hash(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * 開啟一篇論文的快取。docKey 決定檔名；settings（語言、術語表、額外指示）不同時各存各的。
 * fresh = true：不讀舊譯文，但新譯文照樣存（覆蓋舊的）。
 */
export async function openCache(store, docKey, settings, { fresh = false } = {}) {
  const name = `${hash(docKey)}-${hash(docKey, 1)}.json`;
  const variant = hash(JSON.stringify(settings));
  let data = null;
  try { data = JSON.parse(await store.read(name)); } catch (e) { /* 沒有或壞掉：當作空的 */ }
  if (!data || data.version !== 1 || typeof data.variants !== "object" || !data.variants) data = { version: 1, variants: {} };
  if (fresh || !data.variants[variant]) data.variants[variant] = { terms: null, seg: {} };
  const v = data.variants[variant];
  const key = (text) => hash(text) + hash(text, 1);
  let writing = Promise.resolve();
  const save = () => {
    // 兩批同時完成時依序寫檔；寫檔失敗不影響翻譯
    writing = writing.then(() => store.write(name, JSON.stringify(data))).catch(() => {});
    return writing;
  };
  return {
    get: (text) => (Object.prototype.hasOwnProperty.call(v.seg, key(text)) ? v.seg[key(text)] : null),
    put(texts, translations) {
      texts.forEach((t, i) => { if (translations[i]) v.seg[key(t)] = translations[i]; });
      return save();
    },
    getTerms: () => v.terms,
    putTerms(terms) { v.terms = terms; return save(); },
  };
}
