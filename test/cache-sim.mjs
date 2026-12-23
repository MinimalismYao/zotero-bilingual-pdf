// 快取與額度接力的測試：載入打包後的 zbp.js，用假的 codex／claude，計算每種情況實際送出幾段。
// 用法：node build.mjs && PDF=/path/to/paper.pdf node test/cache-sim.mjs（要用約 8 頁以上的論文，太短測不到「中途用完」）
import vm from "node:vm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const HERE = new URL(".", import.meta.url).pathname;
const code = fs.readFileSync(HERE + "../addon/content/zbp.js", "utf8");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zbp-test-"));
const P = "extensions.zotero-bilingual-pdf.";
const FONT = process.env.FONT || "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc";
const prefs = { provider: "chatgpt", "openai.codexPath": "/fake/codex", "claude.claudePath": "/fake/claude", fontPath: FONT, autoGlossary: true };
const items = new Map(); let nextId = 1;
const mkAtt = (o) => { const a = { id: nextId++, key: "K" + nextId, libraryID: 1, ...o,
  isAttachment: () => true, isPDFAttachment: () => true, isRegularItem: () => false,
  getField: (f) => (f === "title" ? a.title : ""), getDisplayTitle: () => a.title, getFilePathAsync: async () => a.file, notes: [], getAnnotations: () => a.notes };
  items.set(a.id, a); if (o.parentItemID) items.get(o.parentItemID).children.push(a.id); return a; };
const paper = () => { const p = { id: nextId++, children: [], getAttachments: () => p.children }; items.set(p.id, p);
  return mkAtt({ parentItemID: p.id, title: "Full Text PDF", file: path.resolve(HERE, process.env.PDF || "sample.pdf"), attachmentFilename: "paper.pdf" }); };

let sent, opened, titles, fails, limit; // limit[cmd]：成功幾次之後開始回報額度用完
const reset = (l = {}) => { sent = { codex: [], claude: [] }; opened = []; titles = []; fails = []; limit = { codex: Infinity, claude: Infinity, ...l }; };
const Subprocess = { async pathSearch() { throw new Error("no"); },
  async call({ command, arguments: args }) {
    const who = path.basename(command); let input = ""; let done; const ready = new Promise((r) => (done = r)); let out = "";
    const finish = () => {
      const t = JSON.parse(input.slice(input.indexOf("INPUT:\n") + 7)).segments;
      if (sent[who].length >= limit[who]) {
        out = who === "codex" ? JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit." } })
          : JSON.stringify({ type: "result", is_error: true, result: "You've hit your limit · resets 3pm" });
        return done({ exitCode: 1 });
      }
      sent[who].push(t);
      const reply = JSON.stringify({ t: t.map((s) => "譯文" + s.replace(/<[^>]+>/g, "").slice(0, 12)) });
      if (who === "codex") fs.writeFileSync(args[args.indexOf("-o") + 1], reply); else out = JSON.stringify({ type: "result", is_error: false, result: reply });
      done({ exitCode: 0 });
    };
    let read = false;
    return { stdin: { write: async (t) => { input += t; }, close: async () => finish() },
      stdout: { readString: async () => { await ready; if (read) return ""; read = true; return out; } },
      stderr: { readString: async () => "" }, wait: () => ready, kill() {} };
  } };
const Zotero = { isLinux: true, Prefs: { get: (k) => prefs[k.replace(P, "")] }, DataDirectory: { dir: TMP }, getTempDirectory: () => ({ path: TMP }),
  Libraries: { userLibraryID: 1 },
  Items: { get: (x) => items.get(x), getByLibraryAndKeyAsync: async (_, k) => [...items.values()].find((i) => i.key === k) || false },
  Attachments: { async importFromFile(o) { titles.push(o.title); const f = path.join(TMP, `out-${nextId}.pdf`); fs.copyFileSync(o.file, f);
    return mkAtt({ parentItemID: o.parentItemID, title: o.title, file: f, attachmentFilename: o.fileBaseName + ".pdf" }); } },
  Reader: { open: (id) => opened.push(id) },
  ProgressWindow: class { constructor() { this.ItemProgress = class { setText() {} setProgress() {} setError() {} }; } changeHeadline() {} show() {} startCloseTimer() {} addDescription(d) { fails.push(d); } },
  logError() {}, debug() {} };
const IOUtils = { exists: async (p) => fs.existsSync(p) || p.startsWith("/fake/"), read: async (p) => new Uint8Array(fs.readFileSync(p)),
  write: async (p, b) => fs.writeFileSync(p, b), remove: async (p) => fs.rmSync(p), makeDirectory: async (p) => fs.mkdirSync(p, { recursive: true }),
  readUTF8: async (p) => fs.readFileSync(p, "utf8"), writeUTF8: async (p, t) => fs.writeFileSync(p, t), getChildren: async (p) => fs.readdirSync(p).map((f) => path.join(p, f)) };
const ctx = { Zotero, IOUtils, ChromeUtils: { importESModule: () => ({ Subprocess }) }, Services: { env: { get: (k) => (k === "HOME" ? TMP : "") } },
  PathUtils: { join: (...a) => a.join("/"), parent: (p) => path.dirname(p), filename: (p) => path.basename(p) },
  setTimeout: (f, ms, ...a) => setTimeout(f, Math.min(ms, 5), ...a), clearTimeout() {}, // 重試等待縮短
  TextDecoder, TextEncoder, URL, structuredClone, console, queueMicrotask, ReadableStream, Promise, Blob, AbortController, AbortSignal, DOMException, btoa, atob, performance,
  URLSearchParams, crypto, Intl, WebAssembly, MessageChannel, Event, EventTarget, Response, Headers, Request, setInterval, clearInterval };
// runCommand 的逾時計時器不能被縮短成立即 kill：kill 是空函式，但 timedOut 會變 true，所以長計時器不排
ctx.setTimeout = (f, ms, ...a) => (ms > 60000 ? 0 : setTimeout(f, Math.min(ms, 5), ...a));
ctx.globalThis = ctx; ctx.window = ctx; vm.createContext(ctx); vm.runInContext(code, ctx);
const run = (a, o) => ctx.ZoteroBilingualPDF.run([a], undefined, o);
const isTerms = (b) => b.every((s) => s.length < 40 && !/[.]/.test(s));
const segs = (who) => sent[who].flat();
const nCalls = () => sent.codex.length + sent.claude.length;
const noRepeat = (list) => assert.equal(new Set(list).size, list.length, "有段落被送了兩次");
let ok = 0; const pass = (m) => { ok++; console.log("✅", m); };

reset(); const a = paper(); await run(a); const full = nCalls(); assert.deepEqual(fails, []); assert.ok(full >= 2); assert.equal(titles.length, 1);
const everything = segs("codex"); pass(`第一次翻譯：呼叫 ${full} 次，${everything.length} 段（含術語）`);
reset(); await run(a); assert.equal(nCalls(), 0); assert.equal(titles.length, 0); assert.equal(opened.length, 1); pass("再點一次：0 次呼叫，直接開啟既有譯文");
reset(); await run(a, { redo: "layout" }); assert.equal(nCalls(), 0); assert.match(titles[0], /已存譯文/); const newest = Math.max(...items.keys());
reset(); await run(a); assert.deepEqual(opened, [newest]); pass("重做 PDF：0 次呼叫；之後點擊開啟最新一份");
prefs.layout = "mono"; reset(); await run(a); assert.equal(nCalls(), 0); assert.match(titles[0], /^譯文對照/); prefs.layout = "side"; pass("換成只有譯文的版面：0 次呼叫");
prefs.skipReferences = false; reset(); await run(a, { redo: "layout" }); const extra = segs("codex"); assert.ok(extra.every((s) => !everything.includes(s))); prefs.skipReferences = true; pass(`改成也翻參考文獻：只送新增的 ${extra.length} 段`);
prefs.glossary = "cell = 細胞"; reset(); await run(a, { redo: "layout" }); assert.ok(nCalls() > 0); delete prefs.glossary; pass("改術語表後重做：會重新翻譯（設定不同，不能沿用）");
reset(); await run(a, { redo: "all" }); assert.equal(nCalls(), full); pass("全部重新翻譯：重新呼叫");
const attach = (k, o) => ctx.ZoteroBilingualPDF.attachCached([k], o).then((r) => r[0]);
reset(); const fresh = paper(); let r1 = await attach(fresh.key); assert.equal(r1.status, "error"); assert.match(r1.message, /沒有譯文/); assert.equal(nCalls(), 0); assert.equal(titles.length, 0); pass("attachCached 遇到沒翻過的論文：停下，0 次呼叫、不產生附件");
await run(fresh); const own = items.get(fresh.parentItemID).children.find((i) => i !== fresh.id); items.delete(own); items.get(fresh.parentItemID).children.splice(1);
reset(); r1 = await attach(fresh.key); assert.equal(r1.status, "created"); assert.equal(nCalls(), 0); assert.equal(opened.length, 0); assert.equal(items.get(Math.max(...items.keys())).parentItemID, fresh.parentItemID);
r1 = await attach(fresh.key); assert.equal(r1.status, "exists"); assert.equal(titles.length, 1); assert.equal((await attach("NOPE")).status, "error");
const made = items.get(Math.max(...items.keys())); fs.writeFileSync(made.file, "舊"); r1 = await attach(fresh.key, { redo: true }); assert.equal(r1.status, "updated"); assert.equal(r1.key, made.key); assert.equal(titles.length, 1); assert.ok(fs.statSync(made.file).size > 1000);
made.notes = [1]; fs.writeFileSync(made.file, "有註解"); r1 = await attach(fresh.key, { redo: true }); assert.equal(r1.status, "created"); assert.equal(fs.readFileSync(made.file, "utf8"), "有註解"); assert.equal(nCalls(), 0); pass("attachCached 重做：更新同一份；有註解的不覆寫，另存一份");
pass("attachCached：用已存譯文掛到原文獻底下，0 次呼叫；重複執行不會多一份");

reset({ codex: 2 }); const b = paper(); await run(b); assert.deepEqual(fails, []); assert.equal(sent.codex.length, 2); assert.ok(sent.claude.length > 0);
noRepeat([...segs("codex"), ...segs("claude")]); assert.match(titles[0], /Codex.*＋Claude/); pass(`Codex 中途額度用完：Claude 接手 ${segs("claude").length} 段，沒有重送`);
reset({ codex: 2, claude: 0 }); const c = paper(); await run(c); assert.equal(titles.length, 0); assert.equal(fails.length, 1); const before = segs("codex");
reset(); await run(c); assert.deepEqual(fails, []); assert.equal(titles.length, 1); assert.ok(segs("codex").every((s) => !before.includes(s))); assert.ok(segs("codex").length > 0);
pass(`兩家都用完而失敗：已翻的 ${before.length} 段有存，下次只送剩下的 ${segs("codex").length} 段`);
prefs.fallback = false; reset({ codex: 1 }); await run(paper()); assert.equal(sent.claude.length, 0); assert.equal(fails.length, 1); delete prefs.fallback; pass("關掉接手：不會動用 Claude");
const cf = fs.readdirSync(TMP + "/zbp-cache"); fs.writeFileSync(`${TMP}/zbp-cache/${cf[0]}`, "{壞掉"); reset(); await run(a, { redo: "layout" }); await run(b, { redo: "layout" }); await run(c, { redo: "layout" }); assert.deepEqual(fails, []); pass("快取檔損壞：當作沒有，正常重翻");
fs.rmSync(TMP, { recursive: true }); console.log(`全部通過（${ok} 項）`);
