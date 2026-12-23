/* global Zotero, Services */
// Zotero 7–11 啟動腳本
var ZBP_ID = "bilingual-pdf-local@zotero-plugin.local";
var ZBP_FTL = "zotero-bilingual-pdf.ftl";
var rootURI = null;
var menuIDs = [];
var paneID = null;
var notifierID = null;

function api(win) {
  win = win || Zotero.getMainWindow();
  if (!win.ZoteroBilingualPDF) {
    Services.scriptloader.loadSubScript(rootURI + "content/zbp.js", win);
  }
  return win.ZoteroBilingualPDF;
}

function selectedItems(win) {
  win = win || Zotero.getMainWindow();
  return win.ZoteroPane ? win.ZoteroPane.getSelectedItems() : [];
}

function openSettings() {
  Zotero.Utilities.Internal.openPreferences(paneID || undefined);
}

function install() {}
function uninstall() {}

async function startup({ id, rootURI: r }) {
  rootURI = r;
  await Zotero.initializationPromise;

  paneID = await Zotero.PreferencePanes.register({
    pluginID: ZBP_ID,
    src: rootURI + "content/preferences.xhtml",
    scripts: [rootURI + "content/preferences.js"],
    label: "雙語 PDF 翻譯",
    image: rootURI + "content/icon.svg",
  });

  // 給設定頁使用
  Zotero.BilingualPDF = { api, openSettings };

  if (Zotero.MenuManager) {
    // Zotero 8 以後的官方選單 API
    const cmd = (provider, options) => (event, context) => {
      const win = (event && event.target && event.target.ownerGlobal) || Zotero.getMainWindow();
      const items = (context && context.items) || selectedItems(win);
      api(win).run(items, provider, options);
    };
    menuIDs.push(Zotero.MenuManager.registerMenu({
      menuID: "zbp-item-menu",
      pluginID: ZBP_ID,
      target: "main/library/item",
      menus: [{
        menuType: "submenu",
        l10nID: "zbp-menu",
        menus: [
          { menuType: "menuitem", l10nID: "zbp-menu-chatgpt", onCommand: cmd("chatgpt") },
          { menuType: "menuitem", l10nID: "zbp-menu-antigravity", onCommand: cmd("antigravity") },
          { menuType: "menuitem", l10nID: "zbp-menu-claude", onCommand: cmd("claude") },
          { menuType: "menuitem", l10nID: "zbp-menu-redo-layout", onCommand: cmd(undefined, { redo: "layout" }) },
          { menuType: "menuitem", l10nID: "zbp-menu-redo-all", onCommand: cmd(undefined, { redo: "all" }) },
          { menuType: "menuitem", l10nID: "zbp-menu-settings", onCommand: () => openSettings() },
        ],
      }],
    }));
    menuIDs.push(Zotero.MenuManager.registerMenu({
      menuID: "zbp-tools-menu",
      pluginID: ZBP_ID,
      target: "main/menubar/tools",
      menus: [{ menuType: "menuitem", l10nID: "zbp-menu-settings", onCommand: () => openSettings() }],
    }));
  }

  for (const win of Zotero.getMainWindows()) onMainWindowLoad({ window: win });
  registerEndpoint();

  // 監聽「新增條目」：有新的 PDF 附件時自動翻譯（設定裡可開關）
  notifierID = Zotero.Notifier.registerObserver({
    notify(event, type, ids) {
      if (event !== "add" || type !== "item") return;
      if (!Zotero.Prefs.get("extensions.zotero-bilingual-pdf.auto.enabled", true)) return;
      const win = Zotero.getMainWindow();
      if (!win) return;
      try { api(win).onItemsAdded(ids); } catch (e) { Zotero.logError(e); }
    },
  }, ["item"], "zotero-bilingual-pdf");
}

// 本機工具把譯文存進快取後，用這個入口請外掛產生 PDF 並掛到文獻底下（之後 Zotero 照常同步）：
//   POST http://127.0.0.1:23119/zbp/attach  {"keys": ["PDF 附件的 key", …], "redo": false}
// 只在使用者開啟「允許此電腦上的其他應用程式與 Zotero 通訊」時有效；只用已存的譯文，不會用到額度。
// 網頁送來的請求由 Zotero 自己擋掉（未設定 allowRequestsFromUnsafeWebContent）。
var ATTACH_PATH = "/zbp/attach";
function registerEndpoint() {
  const Endpoint = function () {};
  Endpoint.prototype = {
    supportedMethods: ["POST"],
    supportedDataTypes: ["application/json"],
    init: async function (request) {
      const reply = (status, data) => [status, "application/json", JSON.stringify(data)];
      if (!Zotero.Prefs.get("httpServer.localAPI.enabled")) return reply(403, { error: "Local API is not enabled" });
      const keys = request.data && request.data.keys;
      if (!Array.isArray(keys) || !keys.length || !keys.every((k) => /^[A-Z0-9]{8}$/.test(k))) return reply(400, { error: "keys must be a list of item keys" });
      const win = Zotero.getMainWindow();
      if (!win) return reply(503, { error: "Zotero window is not open" });
      try {
        return reply(200, { results: await api(win).attachCached(Array.from(keys), { redo: request.data.redo === true }) });
      } catch (e) {
        Zotero.logError(e);
        return reply(500, { error: String(e.message || e) });
      }
    },
  };
  Zotero.Server.Endpoints[ATTACH_PATH] = Endpoint;
}

function onMainWindowLoad({ window: win }) {
  if (!win || !win.document) return;
  try { win.MozXULElement.insertFTLIfNeeded(ZBP_FTL); } catch (e) { /* ignore */ }
  if (Zotero.MenuManager) return;

  // Zotero 7：自己把選單插到項目右鍵選單
  const doc = win.document;
  if (doc.getElementById("zbp-menu")) return;
  const itemMenu = doc.getElementById("zotero-itemmenu");
  if (!itemMenu) return;
  const XUL = (tag) => doc.createXULElement(tag);
  const sep = XUL("menuseparator"); sep.id = "zbp-sep";
  const menu = XUL("menu"); menu.id = "zbp-menu"; menu.setAttribute("label", "雙語 PDF 翻譯");
  const popup = XUL("menupopup");
  const add = (label, fn) => {
    const mi = XUL("menuitem");
    mi.setAttribute("label", label);
    mi.addEventListener("command", fn);
    popup.appendChild(mi);
  };
  add("用 ChatGPT 翻譯（雙語對照）", () => api(win).run(selectedItems(win), "chatgpt"));
  add("用 Antigravity 翻譯（雙語對照）", () => api(win).run(selectedItems(win), "antigravity"));
  add("用 Claude 翻譯（雙語對照）", () => api(win).run(selectedItems(win), "claude"));
  add("重做譯文 PDF（沿用已存的譯文）", () => api(win).run(selectedItems(win), undefined, { redo: "layout" }));
  add("全部重新翻譯（會再用一次額度）", () => api(win).run(selectedItems(win), undefined, { redo: "all" }));
  popup.appendChild(XUL("menuseparator"));
  add("翻譯設定…", () => openSettings());
  menu.appendChild(popup);
  itemMenu.appendChild(sep);
  itemMenu.appendChild(menu);
}

function onMainWindowUnload({ window: win }) {
  if (!win || !win.document) return;
  for (const id of ["zbp-sep", "zbp-menu"]) win.document.getElementById(id)?.remove();
  win.document.querySelector(`[href="${ZBP_FTL}"]`)?.remove();
  delete win.ZoteroBilingualPDF;
  delete win.__zbpPdfjsLib;
  delete win.__zbpPdfjsWorker;
}

function shutdown() {
  if (notifierID) { Zotero.Notifier.unregisterObserver(notifierID); notifierID = null; }
  if (Zotero.MenuManager) for (const id of menuIDs) { try { Zotero.MenuManager.unregisterMenu(id); } catch (e) { /* ignore */ } }
  menuIDs = [];
  for (const win of Zotero.getMainWindows()) onMainWindowUnload({ window: win });
  delete Zotero.BilingualPDF;
  delete Zotero.Server.Endpoints[ATTACH_PATH];
}
