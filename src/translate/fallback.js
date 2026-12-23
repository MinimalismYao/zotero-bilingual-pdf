// 額度接力：主要服務不能用（額度用完、找不到程式、沒登入）時，換下一個服務繼續翻。
// 已經翻好的段落不會重翻；換過去之後，這篇論文就不再換回來。

const UNAVAILABLE = /找不到|尚未登入|尚未設定|usage limit|hit your limit|rate limit|quota|model_not_found|not supported when using/i;
export const isUnavailable = (e) => e.status === 429 || e.status === 401 || e.status === 403 || UNAVAILABLE.test(e.message || "");

export function withFallback(providers, onSwitch = () => {}) {
  let at = 0;
  const used = new Set();
  const [first] = providers;
  // 流程會在翻譯途中改 cfg.glossary／cfg.extraPrompt：同步給每一個服務
  const cfg = {};
  for (const k of ["glossary", "extraPrompt"]) {
    Object.defineProperty(cfg, k, {
      enumerable: true,
      get: () => first.cfg[k],
      set: (v) => { for (const p of providers) p.cfg[k] = v; },
    });
  }
  return {
    cfg,
    isCli: providers.every((p) => p.isCli),
    get name() { return used.size ? [...used].join("＋") : providers[at].name; },
    async translateBatch(segments, targetLang) {
      for (;;) {
        const i = at;
        try {
          const out = await providers[i].translateBatch(segments, targetLang);
          used.add(providers[i].name);
          return out;
        } catch (e) {
          if (!isUnavailable(e) || i + 1 >= providers.length) throw e;
          // 兩批同時失敗時只換一次
          if (at === i) { at = i + 1; onSwitch(providers[i].name, providers[at].name, e); }
        }
      }
    },
  };
}
