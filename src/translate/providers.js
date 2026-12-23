// 翻譯服務：ChatGPT（OpenAI 相容 API）與 Antigravity（Google Gemini API）。
// http 物件由外部注入：{ post(url, headers, bodyObj) => {status, text}, get(url, headers) => {status, text} }

// 術語表：每行一組「原文 = 譯文」（也接受 →、=>、:、：、Tab）；# 開頭是註解
export function parseGlossary(text) {
  const out = [];
  for (const raw of String(text || "").split(/[\r\n;；]+/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(.+?)\s*(?:=>|→|->|=|：|:|\t)\s*(.+)$/);
    if (m && m[1].trim() && m[2].trim()) out.push([m[1].trim(), m[2].trim()]);
  }
  return out;
}

function glossaryRules(glossary) {
  const g = parseGlossary(glossary);
  if (!g.length) return "";
  return [
    "- Mandatory glossary. Whenever a source term below appears (any case, any inflected form such as plural, -ed or -ing, or inside a hyphenated compound), translate it exactly as given, in every segment, so the whole paper uses one consistent term:",
    ...g.map(([a, b]) => `  ${a} → ${b}`),
    "  Apply an entry only where the source word is used in that same technical sense; where the paper uses the word in another everyday sense (e.g. 'process' meaning a workflow rather than an OS process), translate it normally.",
    "  A capitalized word in mid-sentence that the paper uses as the name of one of its own software components or classes (e.g. Core, Fair, Topology) keeps its original form even if it matches an entry. This does not apply to people, institutions, places or ordinary title-case text, which are translated as usual.",
  ].join("\n");
}

function systemPrompt(targetLang, extra, glossary) {
  return [
    `You are a professional translator of scientific and academic papers. Translate every segment into ${targetLang}.`,
    "Rules:",
    "- Use precise, standard academic terminology used in that language's scientific literature.",
    "- Keep numbers, units, chemical formulas, gene/protein names, equations, citation markers (e.g. [12], (Smith et al., 2020), superscript numbers) and URLs unchanged.",
    "- Keep abbreviations (e.g. PHs, bMSCs, SDS-PAGE) in the original form.",
    "- Each output segment must translate exactly one input segment; never merge or split segments.",
    "- Section headings stay short headings. Output plain text only, no markdown.",
    "- Some segments mark bold with <b>…</b>, italic with <i>…</i>, superscript with <sup>…</sup> and subscript with <sub>…</sub> (math symbols such as <i>t</i><sub><i>p</i></sub>, citation numbers). Keep these tags, wrapping the words of the translation that correspond to the marked source words. Do not add tags that are not in the source.",
    "- Use one consistent translation for each technical term across all segments.",
    glossaryRules(glossary),
    '- Reply with JSON only: {"t": ["translation 1", "translation 2", ...]} with exactly the same number of items, same order.',
    extra ? `Additional instructions from the user: ${extra}` : "",
  ].filter(Boolean).join("\n");
}

function userPrompt(segments) {
  return JSON.stringify({ count: segments.length, segments });
}

function parseJsonArray(text, expected) {
  if (!text) throw new Error("模型沒有回傳內容");
  let s = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const first = s.indexOf("{"), lastB = s.lastIndexOf("}");
  let arr;
  try {
    const obj = JSON.parse(first >= 0 ? s.slice(first, lastB + 1) : s);
    arr = Array.isArray(obj) ? obj : obj.t || obj.translations || obj.segments;
  } catch (e) {
    const a0 = s.indexOf("["), a1 = s.lastIndexOf("]");
    if (a0 >= 0) arr = JSON.parse(s.slice(a0, a1 + 1));
  }
  if (!Array.isArray(arr)) throw new Error("模型回傳格式錯誤");
  if (arr.length !== expected) throw new Error(`段落數不符（預期 ${expected}，收到 ${arr.length}）`);
  return arr.map((x) => String(x ?? ""));
}

async function readJson(res) {
  let data = null;
  try { data = JSON.parse(res.text); } catch (e) { /* ignore */ }
  if (res.status < 200 || res.status >= 300) {
    const msg = data?.error?.message || data?.message || res.text?.slice(0, 300) || "";
    const err = new Error(`HTTP ${res.status}：${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------------- ChatGPT ----------------
export function createChatGPT(cfg, http) {
  const base = (cfg.baseURL || "https://api.openai.com/v1").replace(/\/+$/, "");
  return {
    name: `ChatGPT (${cfg.model})`,
    async translateBatch(segments, targetLang) {
      if (!cfg.apiKey) throw new Error("尚未設定 OpenAI API Key（設定 → 雙語 PDF 翻譯）");
      const body = {
        model: cfg.model || "gpt-5-mini",
        messages: [
          { role: "system", content: systemPrompt(targetLang, cfg.extraPrompt, cfg.glossary) },
          { role: "user", content: userPrompt(segments) },
        ],
        response_format: { type: "json_object" },
      };
      const res = await http.post(`${base}/chat/completions`, {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      }, body);
      const data = await readJson(res);
      return parseJsonArray(data?.choices?.[0]?.message?.content, segments.length);
    },
  };
}

// ---------------- Antigravity ----------------
// mode = "model"：直接呼叫 Antigravity 使用的 Gemini 模型（快，建議）
// mode = "agent"：呼叫 Gemini API 上的 Antigravity 代理（Interactions API，較慢、較耗 token）
const GEMINI = "https://generativelanguage.googleapis.com/v1beta";

export function createAntigravity(cfg, http, sleep) {
  const headers = { "Content-Type": "application/json", "x-goog-api-key": cfg.apiKey || "" };

  async function viaModel(segments, targetLang) {
    const model = cfg.model || "gemini-flash-latest";
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt(targetLang, cfg.extraPrompt, cfg.glossary) }] },
      contents: [{ role: "user", parts: [{ text: userPrompt(segments) }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
    };
    const res = await http.post(`${GEMINI}/models/${encodeURIComponent(model)}:generateContent`, headers, body);
    const data = await readJson(res);
    const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    return parseJsonArray(text, segments.length);
  }

  async function viaAgent(segments, targetLang) {
    const h = { ...headers, "Api-Revision": "2026-05-20" };
    const input = systemPrompt(targetLang, cfg.extraPrompt, cfg.glossary) +
      "\nDo not use any tools. Just translate and answer with the JSON.\n\n" + userPrompt(segments);
    const body = { agent: cfg.agent || "antigravity-preview-09-2026", input, background: true };
    if (cfg.model) body.agent_config = { type: "antigravity", model: cfg.model };
    let res = await http.post(`${GEMINI}/interactions`, h, body);
    if (res.status === 400 && /environment/i.test(res.text || "")) {
      body.environment = "remote";
      res = await http.post(`${GEMINI}/interactions`, h, body);
    }
    let data = await readJson(res);
    const started = Date.now();
    while (data && (data.status === "in_progress" || data.status === "queued")) {
      if (Date.now() - started > 10 * 60 * 1000) throw new Error("Antigravity 代理逾時");
      await sleep(2500);
      data = await readJson(await http.get(`${GEMINI}/interactions/${data.id}`, h));
    }
    if (data?.status && data.status !== "completed") throw new Error(`Antigravity 代理狀態：${data.status}`);
    return parseJsonArray(findOutputText(data), segments.length);
  }

  if (cfg.mode === "cli") return createAgyCli(cfg);
  return {
    name: cfg.mode === "agent" ? "Antigravity Agent" : `Antigravity (${cfg.model || "gemini-flash-latest"})`,
    async translateBatch(segments, targetLang) {
      if (!cfg.apiKey) throw new Error("尚未設定 Gemini / Antigravity API Key（設定 → 雙語 PDF 翻譯）");
      return cfg.mode === "agent" ? viaAgent(segments, targetLang) : viaModel(segments, targetLang);
    },
  };
}

// ---------------- Antigravity CLI（agy，用訂閱額度）----------------
// cfg: { agyPath, cliModel, effort, workdir, runCommand(cmd, args, {workdir, timeoutMs}) => {exitCode, stdout, stderr} }
const AGY_SCHEMA = JSON.stringify({
  type: "object",
  properties: { t: { type: "array", items: { type: "string" } } },
  required: ["t"],
});

export function agyArgs(cfg, prompt) {
  const args = ["-p", prompt, "--output-format", "json", "--json-schema", AGY_SCHEMA, "--mode", "plan"];
  if (cfg.cliModel) args.push("--model", cfg.cliModel);
  if (cfg.effort) args.push("--effort", cfg.effort);
  args.push("--print-timeout", "10m");
  return args;
}

export function parseAgyOutput(res, expected) {
  const out = (res.stdout || "").trim();
  let env = null;
  try { env = JSON.parse(out.slice(out.indexOf("{"))); } catch (e) { /* 不是 JSON */ }
  if (!env) {
    const err = (res.stderr || "").trim().split("\n").slice(-3).join(" ");
    if (/auth|log ?in|sign ?in/i.test(err)) throw new Error("agy 尚未登入：請先在終端機執行一次 agy 並用 Google 帳號登入");
    if (!out) throw new Error(`agy 沒有輸出（結束碼 ${res.exitCode}）${err ? "：" + err.slice(0, 300) : ""}`);
    return parseJsonArray(out, expected);
  }
  if (env.status && env.status !== "SUCCESS") {
    const msg = String(env.error || env.status);
    const e = new Error(`agy：${msg.slice(0, 300)}`);
    if (/quota|rate|limit|exhaust/i.test(msg)) e.status = 429;
    throw e;
  }
  const so = env.structured_output;
  if (so && Array.isArray(so.t)) {
    if (so.t.length !== expected) throw new Error(`段落數不符（預期 ${expected}，收到 ${so.t.length}）`);
    return so.t.map((x) => String(x ?? ""));
  }
  return parseJsonArray(env.response, expected);
}

function createAgyCli(cfg) {
  return {
    name: `Antigravity CLI${cfg.cliModel ? ` (${cfg.cliModel})` : ""}`,
    isCli: true,
    async translateBatch(segments, targetLang) {
      if (!cfg.agyPath) throw new Error("找不到 agy。請先安裝 Antigravity CLI，或在設定中填入 agy 的完整路徑。");
      const prompt = systemPrompt(targetLang, cfg.extraPrompt, cfg.glossary) +
        "\nThis is a pure translation task: do NOT use any tools, do NOT read or write files, do NOT run commands." +
        "\n\nINPUT:\n" + userPrompt(segments);
      const res = await cfg.runCommand(cfg.agyPath, agyArgs(cfg, prompt), { workdir: cfg.workdir, timeoutMs: 11 * 60 * 1000 });
      return parseAgyOutput(res, segments.length);
    },
  };
}

// Interactions API 回應格式可能有多種，盡量找出最後一段文字輸出
export function findOutputText(data) {
  if (!data) return "";
  if (typeof data.output_text === "string") return data.output_text;
  const texts = [];
  const walk = (v, key) => {
    if (!v) return;
    if (typeof v === "string") { if (key === "text" || key === "output_text") texts.push(v); return; }
    if (Array.isArray(v)) { v.forEach((x) => walk(x, key)); return; }
    if (typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "input" || k === "usage") continue;
        walk(x, k);
      }
    }
  };
  walk(data.outputs || data.output || data.steps || data, "");
  const withJson = texts.filter((t) => t.includes('"t"'));
  return (withJson.length ? withJson : texts).pop() || "";
}

// ---------------- 批次翻譯 ----------------
/**
 * 把所有段落分批送出，失敗時自動切小批重試。
 * @returns {Promise<string[]>}
 */
export async function translateAll(provider, texts, targetLang, { maxChars = 3500, maxItems = 40, concurrency = 3, onProgress, onBatch, sleep, isCancelled } = {}) {
  const results = new Array(texts.length).fill("");
  const batches = [];
  let cur = [], curLen = 0;
  texts.forEach((t, i) => {
    if (cur.length && (curLen + t.length > maxChars || cur.length >= maxItems)) { batches.push(cur); cur = []; curLen = 0; }
    cur.push(i); curLen += t.length;
  });
  if (cur.length) batches.push(cur);

  let done = 0;
  const runBatch = async (idxs, attempt = 0) => {
    if (isCancelled && isCancelled()) throw new Error("已取消");
    try {
      const out = await provider.translateBatch(idxs.map((i) => texts[i]), targetLang);
      idxs.forEach((i, k) => { results[i] = out[k]; });
      if (onBatch) await onBatch(idxs.map((i) => texts[i]), out);
    } catch (e) {
      if (e.status === 401 || e.status === 403) throw e; // 金鑰錯誤直接停
      if (e.status === 429 || e.status >= 500) {
        if (attempt >= 5) throw e;
        await sleep(2000 * 2 ** attempt);
        return runBatch(idxs, attempt + 1);
      }
      if (idxs.length > 1 && attempt < 3) {
        const mid = Math.ceil(idxs.length / 2);
        await runBatch(idxs.slice(0, mid), attempt + 1);
        await runBatch(idxs.slice(mid), attempt + 1);
        return;
      }
      if (attempt < 2) { await sleep(1000); return runBatch(idxs, attempt + 1); }
      throw e;
    }
  };

  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const b = batches[next++];
      await runBatch(b);
      done += b.length;
      onProgress && onProgress(done, texts.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, batches.length)) }, worker));
  return results;
}

// ---------------- ChatGPT CLI（Codex，用 ChatGPT 訂閱額度）----------------
// 參考 PaperRead 的作法：codex exec，提示從 stdin 傳入，最後一則回覆寫到 -o 指定的檔案。

const CODEX_FEATURES_OFF = ["apps", "plugins", "browser_use", "browser_use_external", "computer_use", "image_generation",
  "multi_agent", "memories", "goals", "skill_search", "in_app_browser", "tool_suggest", "realtime_conversation",
  "code_mode_host", "sleep_tool"];

/** 讀 ~/.codex/config.toml，產生「這次呼叫先關掉 MCP 服務與用不到的功能」的 -c 參數（不改使用者設定檔） */
export function codexLeanArgs(configText) {
  const out = [];
  if (configText) {
    const re = /^\s*\[\s*mcp_servers\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\]/gm;
    const seen = new Set();
    let m;
    while ((m = re.exec(configText))) {
      const raw = m[1];
      const name = /^["']/.test(raw) ? raw.slice(1, -1) : raw;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const key = /^[A-Za-z0-9_-]+$/.test(name) ? name : `"${name.replace(/["\\]/g, "\\$&")}"`;
      out.push("-c", `mcp_servers.${key}.enabled=false`);
    }
    const top = configText.split(/\n\s*\[/)[0];
    if (/^\s*notify\s*=/m.test(top)) out.push("-c", "notify=[]");
  }
  for (const f of CODEX_FEATURES_OFF) out.push("-c", `features.${f}=false`);
  return out;
}

export function codexArgs(cfg, outFile, lean) {
  const args = ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral", "--color", "never", "--json", "-o", outFile];
  if (cfg.cliModel) args.push("--model", cfg.cliModel);
  if (cfg.effort) args.push("-c", `model_reasoning_effort=${cfg.effort}`);
  return args.concat(lean || [], ["-"]);
}

/** 從 codex --json 的事件流裡找錯誤訊息 */
function codexError(res) {
  let msg = "";
  for (const line of (res.stdout || "").split("\n")) {
    const l = line.trim();
    if (!l.startsWith("{")) continue;
    try {
      const ev = JSON.parse(l);
      const m = ev.error?.message || ev.message || (ev.type === "error" ? JSON.stringify(ev) : "");
      if (m && /error|fail/i.test(ev.type || "") ) msg = m;
    } catch (e) { /* ignore */ }
  }
  return msg || (res.stderr || "").trim().split("\n").slice(-3).join(" ");
}

function createCodexCli(cfg) {
  return {
    name: `ChatGPT CLI (Codex${cfg.cliModel ? " · " + cfg.cliModel : ""})`,
    isCli: true,
    async translateBatch(segments, targetLang) {
      if (!cfg.codexPath) throw new Error("找不到 codex。請先安裝 Codex CLI 並登入 ChatGPT 帳號，或在設定中填入 codex 的完整路徑。");
      const prompt = systemPrompt(targetLang, cfg.extraPrompt, cfg.glossary) +
        "\nThis is a pure translation task: do NOT use any tools, do NOT read or write files, do NOT run commands." +
        "\n\nINPUT:\n" + userPrompt(segments);
      const outFile = await cfg.tempFile();
      try {
        let lean = await cfg.leanArgs();
        let res = await cfg.runCommand(cfg.codexPath, codexArgs(cfg, outFile, lean), { workdir: cfg.workdir, stdin: prompt, timeoutMs: 20 * 60 * 1000 });
        let text = await cfg.readText(outFile);
        if (!text.trim() && res.exitCode !== 0 && lean.length) {
          // 版本太舊不認某些 -c 參數：拿掉再試一次
          lean = [];
          res = await cfg.runCommand(cfg.codexPath, codexArgs(cfg, outFile, lean), { workdir: cfg.workdir, stdin: prompt, timeoutMs: 20 * 60 * 1000 });
          text = await cfg.readText(outFile);
        }
        if (!text.trim()) {
          const err = codexError(res);
          const e = new Error(/log ?in|auth|unauthori[sz]ed/i.test(err)
            ? "codex 尚未登入：請先在終端機執行 codex login（選 Sign in with ChatGPT）"
            : `codex 沒有回覆（結束碼 ${res.exitCode}）${err ? "：" + err.slice(0, 300) : ""}`);
          if (/usage limit|rate limit|quota|429/i.test(err)) e.status = 429;
          throw e;
        }
        return parseJsonArray(text, segments.length);
      } finally {
        await cfg.removeFile(outFile);
      }
    },
  };
}

export function createChatGPTAny(cfg, http) {
  return cfg.mode === "cli" ? createCodexCli(cfg) : createChatGPT(cfg, http);
}

// ---------- Claude Code CLI（用 Claude 訂閱額度） ----------
/**
 * claude -p：系統提示寫在檔案裡（避免 Windows 命令列太長、引號出問題），段落從 stdin 送進去。
 * 關掉所有工具與 MCP，也不載入個人設定（CLAUDE.md、hooks），每次呼叫的固定開銷較小；不存對話紀錄，純翻譯。
 */
export function claudeArgs(cfg, sysFile, lean = false) {
  const args = ["-p", "--output-format", "json"];
  if (sysFile) args.push("--system-prompt-file", sysFile);
  if (!lean) args.push("--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--permission-mode", "dontAsk");
  if (cfg.cliModel) args.push("--model", cfg.cliModel);
  if (cfg.effort && !lean) args.push("--effort", cfg.effort);
  return args;
}

/** 解析 claude --output-format json 的輸出：{type:"result", is_error, result, ...} */
export function parseClaudeOutput(res, expected) {
  const out = (res.stdout || "").trim();
  let obj = null;
  const lines = out.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{"));
  for (const cand of [out, ...lines.reverse()]) {
    try { const o = JSON.parse(cand); if (o && (o.type === "result" || "result" in o || "is_error" in o)) { obj = o; break; } } catch (e) { /* next */ }
  }
  const errText = (res.stderr || "").trim().split("\n").slice(-3).join(" ");
  if (!obj) {
    const msg = errText || out.slice(0, 300);
    const e = new Error(/log ?in|auth|credential|not logged/i.test(msg)
      ? "claude 尚未登入：請先在終端機執行 claude，用 Claude 帳號登入（輸入 /login）"
      : `claude 沒有回覆（結束碼 ${res.exitCode}）${msg ? "：" + msg.slice(0, 300) : ""}`);
    e.cliOutput = msg;
    throw e;
  }
  if (obj.is_error || (obj.subtype && obj.subtype !== "success")) {
    const msg = String(obj.result || obj.error || obj.subtype || "未知錯誤");
    const e = new Error(/log ?in|not logged|authenticat|invalid api key|oauth/i.test(msg)
      ? "claude 尚未登入：請先在終端機執行 claude，用 Claude 帳號登入（輸入 /login）"
      : `claude：${msg.slice(0, 300)}`);
    if (/limit|rate|overload|429|529|quota/i.test(msg)) e.status = 429;
    e.cliOutput = msg;
    throw e;
  }
  if (obj.structured_output && Array.isArray(obj.structured_output.t)) {
    const t = obj.structured_output.t;
    if (t.length !== expected) throw new Error(`段落數不符（預期 ${expected}，收到 ${t.length}）`);
    return t.map((x) => String(x ?? ""));
  }
  return parseJsonArray(String(obj.result || ""), expected);
}

function createClaudeCli(cfg) {
  return {
    name: `Claude CLI${cfg.cliModel ? ` (${cfg.cliModel})` : ""}`,
    isCli: true,
    async translateBatch(segments, targetLang) {
      if (!cfg.claudePath) throw new Error("找不到 claude。請先安裝 Claude Code（claude）並登入 Claude 帳號，或在設定中填入 claude 的完整路徑。");
      const sys = systemPrompt(targetLang, cfg.extraPrompt, cfg.glossary) +
        "\nThis is a pure translation task: do not use tools, do not read or write files. The user message is the INPUT JSON.";
      const input = "INPUT:\n" + userPrompt(segments);
      const sysFile = await cfg.tempFile();
      await cfg.writeText(sysFile, sys);
      const run = (args, stdin) => cfg.runCommand(cfg.claudePath, args, { workdir: cfg.workdir, stdin, timeoutMs: 20 * 60 * 1000 });
      try {
        let res = await run(claudeArgs(cfg, sysFile), input);
        try {
          return parseClaudeOutput(res, segments.length);
        } catch (e) {
          // 舊版 claude 不認識某些參數（--effort、--permission-mode…）：只留最基本的參數再試一次
          const why = (res.stderr || "") + " " + (e.cliOutput || "");
          if (e.status === 429 || !/unknown option|unrecognized|invalid (value|option|argument)|not supported|effort|permission-mode|setting-sources|tools|system-prompt/i.test(why)) throw e;
          res = await run(claudeArgs(cfg, null, true), sys + "\n\n" + input);
          return parseClaudeOutput(res, segments.length);
        }
      } finally {
        await cfg.removeFile(sysFile);
      }
    },
  };
}

export function createClaude(cfg) {
  return createClaudeCli(cfg);
}
