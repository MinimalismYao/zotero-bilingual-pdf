# 自用版的改動（基底：upstream cf8a587，外掛版本 1.9.5；目前 1.9.5.2）

1. **譯文存在本機**（`src/cache.js`）：每翻好一批就寫進 `<Zotero 資料夾>/zbp-cache/`，同一段文字只花一次額度。語言、術語表、額外指示、自動術語開關改變時視為新的譯文。
2. **已有譯文就直接開啟**；右鍵選單多兩項：「重做譯文 PDF（沿用已存的譯文）」「全部重新翻譯」。
3. **額度接力**（`src/translate/fallback.js`）：ChatGPT（Codex）與 Claude 互為備援，可在設定關掉。
4. **自動找到 CLI**：nvm 裡的 claude／codex、VS Code 擴充套件內附的 codex（Windows 與 Mac 的路徑未實測）。
5. **Codex 模型**：設定檔的預設模型已不在帳號可用清單時，改用清單第一個。
6. **Claude 呼叫**不載入個人設定與工具，固定開銷較小；預設模型 sonnet。
7. **加密 PDF** 一開始就擋下，不會翻完才失敗。
8. **一次選多篇**翻譯時，完成後不自動開啟，避免跳出一堆分頁。
9. **字型**：先跑一次 `python3 tools/make_font.py`，譯文 PDF 只嵌入用到的字。

外掛 ID 與更新網址已改掉，不會被原版的自動更新蓋掉；和原版共用設定名稱，**兩個不要同時安裝**。

更新來源是本 repo 的 Releases。發布：改 `addon/manifest.json` 與 `package.json` 的版本 → commit → 推送標籤 `v<版本>`。

打包：`npm ci --ignore-scripts && node build.mjs`；測試：`PDF=<論文> node test/cache-sim.mjs`
