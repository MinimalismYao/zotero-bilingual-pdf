/* global Zotero, IOUtils, PathUtils, ChromeUtils, Services */
// Zotero 端的入口：讀偏好設定、找 PDF、跑流程、把結果存成附件。
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import * as pdfjsWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs";
import { translatePdf } from "./pipeline.js";
import { createChatGPTAny, createAntigravity, createClaude, codexLeanArgs } from "./translate/providers.js";
import { withFallback } from "./translate/fallback.js";
import { openCache } from "./cache.js";
import { DEFAULT_FONT_CANDIDATES, prepareFontBytes } from "./pdf/font.js";

// 讓 pdf.js 在主執行緒執行（不另開 Worker）
globalThis.pdfjsWorker = pdfjsWorker;

const PREFIX = "extensions.zotero-bilingual-pdf.";
const pref = (k, def) => {
  const v = Zotero.Prefs.get(PREFIX + k, true);
  return v === undefined || v === null || v === "" ? def : v;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const http = {
  async post(url, headers, body) {
    const xhr = await Zotero.HTTP.request("POST", url, {
      headers, body: JSON.stringify(body), responseType: "text", successCodes: false, timeout: 300000,
    });
    return { status: xhr.status, text: xhr.responseText };
  },
  async get(url, headers) {
    const xhr = await Zotero.HTTP.request("GET", url, { headers, responseType: "text", successCodes: false, timeout: 120000 });
    return { status: xhr.status, text: xhr.responseText };
  },
};

// ---------- 執行外部程式（agy / codex）----------
const env = (k) => { try { return Services.env.get(k); } catch (e) { return ""; } };
const home = () => env("HOME") || env("USERPROFILE");
const SEP = () => (Zotero.isWin ? ";" : ":");

// 從 Dock / 開始選單打開的 Zotero 常常拿不到終端機的 PATH，
// 導致 codex（Node 程式）找不到 node。這裡補上常見的安裝位置。
function augmentedPath(command) {
  const parts = [PathUtils.parent(command)];
  const h = home();
  if (Zotero.isWin) {
    parts.push(env("APPDATA") && PathUtils.join(env("APPDATA"), "npm"), "C:\\Program Files\\nodejs");
  } else {
    parts.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
      h && PathUtils.join(h, ".local", "bin"), h && PathUtils.join(h, ".npm-global", "bin"), h && PathUtils.join(h, ".volta", "bin"));
  }
  return parts.filter(Boolean).concat((env("PATH") || "").split(SEP())).filter((v, i, a) => v && a.indexOf(v) === i).join(SEP());
}

async function runCommand(command, args, { workdir, timeoutMs = 600000, stdin = null } = {}) {
  const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
  let cmd = command, argv = args;
  if (Zotero.isWin && /\.(cmd|bat)$/i.test(command)) {
    // npm 裝的 codex.cmd 要透過 cmd.exe 執行
    cmd = env("ComSpec") || "C:\\Windows\\System32\\cmd.exe";
    argv = ["/d", "/s", "/c", command, ...args];
  }
  const proc = await Subprocess.call({
    command: cmd, arguments: argv, workdir, stderr: "pipe",
    environment: { PATH: augmentedPath(command) }, environmentAppend: true,
  });
  try {
    if (stdin != null) await proc.stdin.write(stdin);
    await proc.stdin.close();
  } catch (e) { /* ignore */ }
  const readAll = async (pipe) => {
    let s = "", chunk;
    while ((chunk = await pipe.readString())) s += chunk;
    return s;
  };
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([readAll(proc.stdout), readAll(proc.stderr)]);
    const { exitCode } = await proc.wait();
    if (timedOut) throw new Error(`${PathUtils.filename(command)} 執行逾時`);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

async function firstExisting(list) {
  for (const p of list.filter(Boolean)) {
    try { if (await IOUtils.exists(p)) return p; } catch (e) { /* ignore */ }
  }
  return "";
}

// nvm 與 VS Code 擴充套件的安裝路徑帶版本號，升級就會變：每次現找，取最新的一個
async function newestIn(dir, match, tail) {
  let kids = [];
  try { kids = await IOUtils.getChildren(dir); } catch (e) { return ""; }
  const found = kids.filter((p) => match.test(PathUtils.filename(p)))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return firstExisting(found.map((p) => PathUtils.join(p, ...tail)));
}
const findInNvm = (name) => newestIn(PathUtils.join(home(), ".nvm", "versions", "node"), /^v\d/, ["bin", name]);
async function findCodexInVSCode() {
  const base = Zotero.isWin ? env("USERPROFILE") : home();
  if (!base) return "";
  const os = Zotero.isWin ? "windows" : Zotero.isMac ? "macos" : "linux";
  for (const arch of Zotero.isMac ? ["aarch64", "x86_64"] : ["x86_64", "aarch64"]) {
    const p = await newestIn(PathUtils.join(base, ".vscode", "extensions"), /^openai\.chatgpt-/,
      ["bin", `${os}-${arch}`, Zotero.isWin ? "codex.exe" : "codex"]);
    if (p) return p;
  }
  return "";
}

async function pathSearch(name) {
  try {
    const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
    return await Subprocess.pathSearch(name, { PATH: augmentedPath("/") });
  } catch (e) {
    return "";
  }
}

async function findAgy() {
  const custom = pref("antigravity.agyPath", "");
  if (custom) return custom;
  const h = home(), local = env("LOCALAPPDATA");
  return (await firstExisting(Zotero.isWin
    ? [local && PathUtils.join(local, "agy", "bin", "agy.exe"), local && PathUtils.join(local, "agy", "bin", "agy.cmd")]
    : [h && PathUtils.join(h, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy", "/usr/bin/agy"]))
    || (await pathSearch(Zotero.isWin ? "agy.exe" : "agy"));
}

async function findCodex() {
  const custom = pref("openai.codexPath", "");
  if (custom) return custom;
  const h = home(), appdata = env("APPDATA");
  if (Zotero.isWin) {
    // 優先用 npm 套件內附的原生 codex.exe（不必經過 cmd.exe）
    const vend = appdata && PathUtils.join(appdata, "npm", "node_modules", "@openai", "codex", "vendor");
    return (await firstExisting([
      vend && PathUtils.join(vend, "x86_64-pc-windows-msvc", "codex", "codex.exe"),
      vend && PathUtils.join(vend, "aarch64-pc-windows-msvc", "codex", "codex.exe"),
      appdata && PathUtils.join(appdata, "npm", "codex.cmd"),
    ])) || (await pathSearch("codex.exe")) || (await pathSearch("codex.cmd")) || (await findCodexInVSCode());
  }
  return (await firstExisting(["/opt/homebrew/bin/codex", "/usr/local/bin/codex",
    h && PathUtils.join(h, ".local", "bin", "codex"), h && PathUtils.join(h, ".npm-global", "bin", "codex"),
    h && PathUtils.join(h, ".volta", "bin", "codex"), "/usr/bin/codex"])) || (await findInNvm("codex")) || (await pathSearch("codex")) || (await findCodexInVSCode());
}

async function findClaude() {
  const custom = pref("claude.claudePath", "");
  if (custom) return custom;
  const h = home(), appdata = env("APPDATA"), up = env("USERPROFILE");
  if (Zotero.isWin) {
    return (await firstExisting([
      up && PathUtils.join(up, ".local", "bin", "claude.exe"),
      appdata && PathUtils.join(appdata, "npm", "claude.cmd"),
    ])) || (await pathSearch("claude.exe")) || (await pathSearch("claude.cmd"));
  }
  return (await firstExisting([
    h && PathUtils.join(h, ".local", "bin", "claude"), h && PathUtils.join(h, ".claude", "local", "claude"),
    "/opt/homebrew/bin/claude", "/usr/local/bin/claude",
    h && PathUtils.join(h, ".npm-global", "bin", "claude"), h && PathUtils.join(h, ".volta", "bin", "claude"), "/usr/bin/claude",
  ])) || (await findInNvm("claude")) || (await pathSearch("claude"));
}

export async function claudeStatus() {
  const claude = await findClaude();
  if (!claude) throw new Error("找不到 claude。請先安裝 Claude Code，或在設定中填入 claude 的完整路徑。");
  const r = await runCommand(claude, ["auth", "status", "--text"], { workdir: await cliWorkdir(), timeoutMs: 60000 });
  const text = ((r.stdout || "") + "\n" + (r.stderr || "")).replace(/\x1b\[[0-9;]*m/g, "").trim();
  const head = `claude 位置：${claude}\n`;
  if (r.exitCode === 0) return head + (text || "已登入");
  return head + (text ? text + "\n\n" : "") + "尚未登入：請在終端機執行 claude，輸入 /login 用 Claude 帳號登入。";
}

const codexHome = () => env("CODEX_HOME") || PathUtils.join(home(), ".codex");

async function readTextSafe(p) {
  try { return await IOUtils.readUTF8(p); } catch (e) { return ""; }
}

async function cliWorkdir() {
  // 給 CLI 一個空資料夾當工作區，避免它碰到你的其他檔案
  const dir = PathUtils.join(Zotero.getTempDirectory().path, "zbp-cli-workspace");
  await IOUtils.makeDirectory(dir, { ignoreExisting: true });
  return dir;
}

export async function listAgyModels() {
  const agy = await findAgy();
  if (!agy) throw new Error("找不到 agy。請先安裝 Antigravity CLI，或在設定中填入 agy 的完整路徑。");
  const r = await runCommand(agy, ["models"], { workdir: await cliWorkdir(), timeoutMs: 60000 });
  const text = (r.stdout || r.stderr || "").replace(/\x1b\[[0-9;]*m/g, "").trim();
  return text || `（沒有輸出，結束碼 ${r.exitCode}）`;
}

/** 沒填模型時：設定檔的預設模型若已不在帳號可用清單裡，改用清單第一個（否則 codex 會直接回錯誤） */
async function codexModel() {
  const custom = pref("openai.cliModel", "");
  if (custom) return custom;
  try {
    const cfgText = await readTextSafe(PathUtils.join(codexHome(), "config.toml"));
    const def = (cfgText.split(/\n\s*\[/)[0].match(/^\s*model\s*=\s*["']([^"']+)["']/m) || [])[1] || "";
    const usable = JSON.parse(await readTextSafe(PathUtils.join(codexHome(), "models_cache.json"))).models
      .filter((m) => m.visibility === "list" && m.slug).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)).map((m) => m.slug);
    return !def || usable.includes(def) ? "" : usable[0] || "";
  } catch (e) { return ""; }
}

export async function listCodexModels() {
  // Codex 自己從伺服器抓下來的模型清單（和 /model 看到的一樣）
  const raw = await readTextSafe(PathUtils.join(codexHome(), "models_cache.json"));
  const cfgText = await readTextSafe(PathUtils.join(codexHome(), "config.toml"));
  const def = (cfgText.split(/\n\s*\[/)[0].match(/^\s*model\s*=\s*["']([^"']+)["']/m) || [])[1] || "";
  let lines = [];
  try {
    const ms = (JSON.parse(raw).models || []).filter((m) => m.visibility === "list" && m.slug)
      .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    lines = ms.map((m) => {
      const lv = (m.supported_reasoning_levels || []).map((r) => r.effort).filter(Boolean).join("/");
      return `${m.slug}${m.display_name && m.display_name !== m.slug ? "  " + m.display_name : ""}${lv ? "  [" + lv + "]" : ""}`;
    });
  } catch (e) { /* ignore */ }
  if (!lines.length) {
    if (!(await findCodex())) throw new Error("找不到 codex。請先安裝 Codex CLI（npm i -g @openai/codex），再執行 codex login。");
    return "還沒有模型清單：請先在終端機執行一次 codex（登入後它會下載清單），再按一次。";
  }
  return (def ? `目前 Codex 預設：${def}\n\n` : "") + lines.join("\n");
}

// 讓流程可以在翻譯前補上自動整理的術語（provider 每次讀 cfg.glossary）
function wrap(fn, cfg, ...rest) {
  const p = fn(cfg, ...rest);
  p.cfg = cfg;
  return p;
}

export async function makeProvider(name) {
  const which = name || pref("provider", "chatgpt");
  const extraPrompt = pref("extraPrompt", "");
  const glossary = pref("glossary", "");
  if (which === "claude") {
    return wrap(createClaude, {
      claudePath: await findClaude(),
      cliModel: pref("claude.cliModel", ""),
      effort: pref("claude.effort", "low"),
      workdir: await cliWorkdir(),
      runCommand,
      extraPrompt,
      glossary,
      tempFile: async () => PathUtils.join(Zotero.getTempDirectory().path, `zbp-claude-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`),
      writeText: (p, t) => IOUtils.writeUTF8(p, t),
      removeFile: async (p) => { try { await IOUtils.remove(p); } catch (e) { /* ignore */ } },
    });
  }
  if (which === "antigravity") {
    const mode = pref("antigravity.mode", "cli");
    return wrap(createAntigravity, {
      agyPath: mode === "cli" ? await findAgy() : "",
      cliModel: pref("antigravity.cliModel", ""),
      effort: pref("antigravity.effort", "low"),
      workdir: mode === "cli" ? await cliWorkdir() : undefined,
      runCommand,
      apiKey: pref("antigravity.apiKey", ""),
      mode,
      model: pref("antigravity.model", "gemini-flash-latest"),
      agent: pref("antigravity.agent", "antigravity-preview-09-2026"),
      extraPrompt,
      glossary,
    }, http, sleep);
  }
  const mode = pref("openai.mode", "cli");
  return wrap(createChatGPTAny, {
    mode,
    apiKey: pref("openai.apiKey", ""),
    model: pref("openai.model", "gpt-5-mini"),
    baseURL: pref("openai.baseURL", "https://api.openai.com/v1"),
    extraPrompt,
    glossary,
    codexPath: mode === "cli" ? await findCodex() : "",
    cliModel: mode === "cli" ? await codexModel() : "",
    effort: pref("openai.effort", "low"),
    workdir: mode === "cli" ? await cliWorkdir() : undefined,
    runCommand,
    leanArgs: async () => codexLeanArgs(await readTextSafe(PathUtils.join(codexHome(), "config.toml"))),
    tempFile: async () => PathUtils.join(Zotero.getTempDirectory().path, `zbp-codex-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`),
    readText: readTextSafe,
    removeFile: async (p) => { try { await IOUtils.remove(p); } catch (e) { /* ignore */ } },
  }, http);
}

/** 主要服務＋額度用完時接手的服務（ChatGPT 與 Claude 互為備援） */
async function makeProviderChain(name, onSwitch) {
  const which = name || pref("provider", "chatgpt");
  const main = await makeProvider(which);
  const backup = { chatgpt: "claude", claude: "chatgpt" }[which];
  if (!backup || !pref("fallback", true)) return main;
  const second = await makeProvider(backup);
  const c = second.cfg;
  // 沒安裝（或沒填 API Key）的服務不拿來接手，免得它的錯誤蓋掉真正的原因
  if (!(c.claudePath || c.codexPath || c.apiKey)) return main;
  return withFallback([main, second], onSwitch);
}

// 譯文快取放在 Zotero 資料夾底下的 zbp-cache（不會同步到其他電腦）
const cacheStore = {
  dir: () => PathUtils.join(Zotero.DataDirectory.dir, "zbp-cache"),
  read(name) { return readTextSafe(PathUtils.join(this.dir(), name)); },
  async write(name, text) {
    await IOUtils.makeDirectory(this.dir(), { ignoreExisting: true });
    const path = PathUtils.join(this.dir(), name);
    await IOUtils.writeUTF8(path, text, { tmpPath: path + ".tmp" });
  },
};

async function loadFont(targetLang) {
  const custom = pref("fontPath", "");
  const list = custom ? [custom]
    : Zotero.isWin ? DEFAULT_FONT_CANDIDATES.win
      : Zotero.isMac ? DEFAULT_FONT_CANDIDATES.mac
        // tools/make_font.py 產生的字型可以只嵌入用到的字，譯文 PDF 小很多
        : [PathUtils.join(home(), ".local", "share", "zbp", "NotoSansTC-Regular.ttf"), ...DEFAULT_FONT_CANDIDATES.linux];
  let lastErr = null;
  for (const p of list) {
    try {
      if (!(await IOUtils.exists(p))) continue;
      const bytes = new Uint8Array(await IOUtils.read(p));
      prepareFontBytes(bytes, targetLang); // 先檢查能不能用
      return bytes;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("找不到可用的中文字型。請到「設定 → 雙語 PDF 翻譯」選擇一個 .ttf 或 .ttc 字型檔（例如 C:\\Windows\\Fonts\\msjh.ttc）。");
}

async function findPdf(item) {
  if (item.isAttachment()) return item.isPDFAttachment() ? item : null;
  if (!item.isRegularItem()) return null;
  const best = await item.getBestAttachment();
  if (best && best.isPDFAttachment()) return best;
  for (const id of item.getAttachments()) {
    const a = Zotero.Items.get(id);
    if (a && a.isPDFAttachment()) return a;
  }
  return null;
}

function progress(title) {
  const pw = new Zotero.ProgressWindow({ closeOnClick: false });
  pw.changeHeadline("雙語 PDF 翻譯");
  const line = new pw.ItemProgress("attachmentPDF", title);
  pw.show();
  return {
    set(text, pct) { line.setText(`${title}：${text}`); if (pct != null) line.setProgress(Math.round(pct)); },
    done(text) { line.setText(text); line.setProgress(100); pw.startCloseTimer(5000); },
    fail(msg) {
      line.setError();
      line.setText(`${title}：失敗`);
      pw.addDescription(String(msg).slice(0, 400));
      pw.startCloseTimer(15000);
    },
  };
}

// 外掛自己產生的譯文附件，不要再拿去翻譯
const OUTPUT_TITLE_RE = /^(雙語|雙語交錯|譯文)對照 \(/;
const OUTPUT_FILE_RE = / - (雙語|雙語交錯|譯文)( p\d+-\d+)?\.pdf$/i;
const LAYOUT_SUFFIX = { side: "雙語", alternate: "雙語交錯", mono: "譯文" };
const ownOutputIDs = new Set();
function isOwnOutput(att) {
  return ownOutputIDs.has(att.id) ||
    OUTPUT_TITLE_RE.test((att.getField && att.getField("title")) || "") ||
    OUTPUT_FILE_RE.test(att.attachmentFilename || "");
}

/** 同一個 PDF、同樣版面與頁碼範圍，之前已經做好的譯文附件（檔案還在才算） */
async function findExisting(att, outName) {
  const parent = att.parentItemID && Zotero.Items.get(att.parentItemID);
  if (!parent) return null;
  for (const id of [...parent.getAttachments()].sort((x, y) => y - x)) { // 重做過的話有好幾份，取最新的
    const a = Zotero.Items.get(id);
    if (a && a.attachmentFilename === outName && isOwnOutput(a) && (await a.getFilePathAsync())) return a;
  }
  return null;
}

// redo：""＝已有譯文就直接開啟；"layout"＝重做 PDF，沿用已存的段落；"all"＝全部重翻
// cachedOnly：只用已存的譯文產生 PDF，缺任何一段就停下，保證不會用到額度
async function translateOne(item, providerName, { auto = false, attachment = null, redo = "", batch = false, cachedOnly = false } = {}) {
  const att = attachment || await findPdf(item);
  const title = (item.getDisplayTitle ? item.getDisplayTitle() : item.getField("title")) || "PDF";
  const short = title.length > 40 ? title.slice(0, 40) + "…" : title;
  const ui = progress(short);
  try {
    if (!att) throw new Error("這個項目沒有 PDF 附件");
    if (isOwnOutput(att)) throw new Error("這已經是翻譯好的 PDF，請選原文 PDF");
    const path = await att.getFilePathAsync();
    if (!path) throw new Error("找不到 PDF 檔案（可能尚未下載到本機）");
    const targetLang = pref("targetLang", "繁體中文（台灣）");
    const pr = String(pref("pageRange", "")).match(/^\s*(\d+)\s*[-–~]\s*(\d+)\s*$/);
    const layout = pref("layout", "side");
    const base = (att.attachmentFilename || "paper.pdf").replace(/\.pdf$/i, "");
    const suffix = LAYOUT_SUFFIX[layout] || LAYOUT_SUFFIX.side;
    const fileName = `${base} - ${suffix}${pr ? ` p${pr[1]}-${pr[2]}` : ""}.pdf`.replace(/[\\/:*?"<>|]/g, "_");
    const existing = redo ? null : await findExisting(att, fileName);
    if (existing) {
      ui.done(`${short}：已經有譯文，直接開啟（沒有使用額度）`);
      if (!auto && !batch) Zotero.Reader.open(existing.id);
      return { status: "exists", key: existing.key };
    }
    const provider = cachedOnly ? { name: "已存譯文" } : await makeProviderChain(providerName, (from, to, e) => {
      Zotero.debug(`[雙語翻譯] ${from} 不能用，改用 ${to}：${e.message}`);
      ui.set(`${from} 不能用，改用 ${to}`);
    });
    const isCli = !!provider.isCli;
    ui.set(`使用 ${provider.name}`, 1);
    // 複製成本視窗的 Uint8Array，避免跨 realm 的型別檢查失敗
    const [pdfRaw, fontRaw] = await Promise.all([IOUtils.read(path), loadFont(targetLang)]);
    const pdfBytes = new Uint8Array(pdfRaw);
    const fontBytes = new Uint8Array(fontRaw);
    const autoTerms = pref("autoGlossary", true);
    const cache = await openCache(cacheStore, `${att.libraryID}/${att.key}`,
      { targetLang, autoTerms, glossary: pref("glossary", ""), extraPrompt: pref("extraPrompt", "") }, { fresh: redo === "all" });
    const result = await translatePdf({
      pdfjsLib, pdfBytes, fontBytes, provider, targetLang,
      layout, cache, autoTerms, cachedOnly,
      skipReferences: pref("skipReferences", true),
      translateGrid: pref("translateGrid", false),
      concurrency: isCli ? Math.min(2, Number(pref("concurrency", 3)) || 1) : Number(pref("concurrency", 3)) || 3,
      maxChars: isCli ? 6000 : 3500, // agy 每次啟動有固定開銷，批次大一點比較划算
      pageRange: pr ? [Number(pr[1]), Number(pr[2])] : null,
      sleep,
      onStatus: (t, p) => ui.set(t, p),
    });

    // 本機工具要求重做時，直接更新原本那份譯文（Zotero 同步時會發現檔案變了並上傳）；
    // 使用者已經在上面做註解的不覆寫，另外產生一份
    if (cachedOnly && redo) {
      const old = await findExisting(att, fileName);
      if (old && !old.getAnnotations().length) {
        const path = await old.getFilePathAsync();
        await IOUtils.write(path, result.bytes, { tmpPath: path + ".tmp" });
        ui.done(`${short}：已更新譯文 PDF（沒有使用額度）`);
        return { status: "updated", key: old.key, segments: result.segments, bytes: result.bytes.length };
      }
    }

    const tmp = PathUtils.join(Zotero.getTempDirectory().path, `zbp-${Date.now()}-${fileName}`);
    await IOUtils.write(tmp, result.bytes);
    const parentItemID = att.parentItemID || undefined;
    const newAtt = await Zotero.Attachments.importFromFile({
      file: tmp,
      parentItemID,
      libraryID: parentItemID ? undefined : att.libraryID,
      title: `${suffix}對照 (${result.translated ? provider.name : "已存譯文"})`,
      fileBaseName: fileName.replace(/\.pdf$/, ""),
    });
    ownOutputIDs.add(newAtt.id);
    try { await IOUtils.remove(tmp); } catch (e) { /* ignore */ }
    if (result.autoTerms?.text && typeof Zotero.debug === "function") Zotero.debug("[雙語翻譯] 自動術語：\n" + result.autoTerms.text);
    const termNote = result.autoTerms?.count ? `，統一 ${result.autoTerms.count} 個術語` : "";
    ui.done(`${short}：${auto ? "自動翻譯" : ""}完成（${result.segments} 段，其中 ${result.cached} 段用已存的譯文${termNote}）`);
    if (auto ? pref("auto.openAfter", false) : !batch && pref("openAfter", true)) Zotero.Reader.open(newAtt.id);
    return { status: "created", key: newAtt.key, segments: result.segments, bytes: result.bytes.length };
  } catch (e) {
    Zotero.logError(e);
    ui.fail(e.message || e);
    return { status: "error", message: String(e.message || e) };
  }
}

// 所有翻譯（手動＋自動）排成一列，一次一篇，避免同時打爆額度
let queue = Promise.resolve();
function enqueue(job) {
  const p = queue.then(job, job);
  queue = p.catch(() => {});
  return p;
}

export function run(items, providerName, options = {}) {
  const list = (items || []).filter(Boolean);
  return Promise.all(list.map((it) => enqueue(() => translateOne(it, providerName, { ...options, batch: list.length > 1 }))));
}

/**
 * 給本機工具用（見 bootstrap.js 的 /zbp/attach）：用已存的譯文產生雙語 PDF，掛到該文獻底下。
 * keys：個人文庫裡 PDF 附件的 key。不會用到額度，也不會開啟 PDF。
 */
export async function attachCached(keys, { redo = false } = {}) {
  const out = [];
  for (const key of keys) {
    const att = await Zotero.Items.getByLibraryAndKeyAsync(Zotero.Libraries.userLibraryID, key);
    if (!att || att.deleted || !att.isPDFAttachment()) { out.push({ source: key, status: "error", message: "找不到這個 PDF 附件" }); continue; }
    const r = await enqueue(() => translateOne(att, undefined, { redo: redo ? "layout" : "", batch: true, cachedOnly: true }));
    out.push({ source: key, ...r });
  }
  return out;
}

// ---------- 新增條目時自動翻譯 ----------
const autoSeen = new Set();

async function waitForFile(att, timeoutMs = 5 * 60 * 1000) {
  // 「找到 PDF」下載時，附件條目常常比檔案先出現：等檔案到齊且大小穩定
  const start = Date.now();
  let lastSize = -1;
  while (Date.now() - start < timeoutMs) {
    const path = await att.getFilePathAsync();
    if (path) {
      try {
        const { size } = await IOUtils.stat(path);
        if (size > 0 && size === lastSize) return path;
        lastSize = size;
      } catch (e) { /* 還沒寫完 */ }
    }
    await sleep(3000);
  }
  return null;
}

function addedRecently(item, minutes = 10) {
  try {
    const d = Zotero.Date.sqlToDate(item.dateAdded, true);
    return d && Date.now() - d.getTime() < minutes * 60 * 1000;
  } catch (e) {
    return true;
  }
}

async function hasTranslation(parentID) {
  if (!parentID) return false;
  const parent = Zotero.Items.get(parentID);
  if (!parent) return false;
  return parent.getAttachments().some((id) => {
    const a = Zotero.Items.get(id);
    return a && a !== null && (ownOutputIDs.has(id) || OUTPUT_TITLE_RE.test(a.getField("title") || ""));
  });
}

export async function onItemsAdded(ids) {
  if (!pref("auto.enabled", false)) return;
  const items = Zotero.Items.get(ids).filter(Boolean);
  const pdfs = items.filter((it) =>
    it.isAttachment() && it.isPDFAttachment() && !autoSeen.has(it.id) &&
    !isOwnOutput(it) && addedRecently(it) &&
    it.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_LINKED_URL);
  if (!pdfs.length) return;
  // 一次匯入一大批（例如匯入整個資料夾、同步）時不要自動翻譯，避免一口氣用光額度
  const max = Number(pref("auto.maxBatch", 3)) || 3;
  if (pdfs.length > max) {
    Zotero.debug(`[雙語 PDF] 一次新增 ${pdfs.length} 個 PDF，超過 ${max}，略過自動翻譯`);
    return;
  }
  const provider = pref("auto.provider", "") || undefined; // 空白 = 預設服務
  for (const att of pdfs) {
    autoSeen.add(att.id);
    enqueue(async () => {
      if (await hasTranslation(att.parentItemID)) return;
      const path = await waitForFile(att);
      if (!path) { Zotero.debug(`[雙語 PDF] 等不到 PDF 檔案，略過 ${att.id}`); return; }
      const parent = att.parentItemID ? Zotero.Items.get(att.parentItemID) : att;
      await translateOne(parent, provider, { auto: true, attachment: att });
    });
  }
}

export async function testConnection(providerName) {
  const p = await makeProvider(providerName);
  const out = await p.translateBatch(["Cultured meat is an effective alternative to reduce global climate change."], pref("targetLang", "繁體中文（台灣）"));
  return `${p.name} 連線成功：${out[0]}`;
}

globalThis.ZoteroBilingualPDF = { run, attachCached, testConnection, listAgyModels, listCodexModels, claudeStatus, onItemsAdded };
