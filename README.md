# 雙語 PDF 翻譯（Zotero 外掛）— 自用修改版

> 改自 [NightSky0425/zotero-bilingual-pdf](https://github.com/NightSky0425/zotero-bilingual-pdf) 1.9.5（作者 YING，MIT 授權）。
> 主要差別：譯文存在本機、不重複花額度；ChatGPT 與 Claude 額度用完時互相接手。完整清單見 [LOCAL_CHANGES.md](LOCAL_CHANGES.md)。
> 不要和原版同時安裝。這個版本的問題請不要回報給原作者。

在 Zotero 裡對論文按右鍵 → **用 ChatGPT／Antigravity／Claude 翻譯（雙語對照）**，
就會產生「左邊原文、右邊譯文」、版面不變的 PDF，並自動存成該項目的附件。

- 支援 Zotero 7、8、9、10、11
- 可以用 **ChatGPT、Claude、Gemini 的訂閱額度**（透過它們的命令列工具），不一定要 API Key
- 保留粗體、斜體；圖說、清單、表格都會照原位置排好
- 術語表＋自動統一術語，整篇論文用同一套譯名

## 安裝

1. 到 [Releases](../../releases/latest) 下載最新的 `zotero-bilingual-pdf-x.y.z.xpi`
   （Firefox 使用者請在連結上按右鍵 →「另存連結」，不要直接點）
2. Zotero → **工具 → 外掛（Plugins）**
3. 右上角齒輪 → **Install Plugin From File…** → 選剛下載的 `.xpi`
4. 開啟設定：Windows 是「編輯 → 設定」，macOS 是「Zotero → 設定」→ 左邊的 **雙語 PDF 翻譯**

之後有新版本時，Zotero 會自動更新（也可以在外掛頁面按齒輪 →「檢查更新」）。

## 選一個翻譯服務

三家都可以用「訂閱額度」或「API Key」兩種方式。訂閱額度不用另外付費，但要先在電腦上裝好對應的命令列工具並登入一次。

| 服務 | 用訂閱額度（推薦） | 用 API Key（另外計費） |
|---|---|---|
| ChatGPT | Codex CLI | OpenAI API |
| Claude | Claude Code CLI | — |
| Gemini | Antigravity CLI（agy） | Gemini API（有免費層） |

### ChatGPT：Codex CLI
1. 安裝：`npm i -g @openai/codex`（macOS 也可以 `brew install --cask codex`）
2. 終端機執行 `codex login`，選「Sign in with ChatGPT」
3. 外掛設定 → ChatGPT →「列出我能用的模型」，把想用的名稱填進「模型」欄（空白＝你的預設模型）
4. 模型建議 `luna`，思考程度 `low`（翻譯不需要深度推理，調高只會變慢、更耗額度）

### Claude：Claude Code CLI
1. 安裝
   - macOS／Linux：`curl -fsSL https://claude.ai/install.sh | bash`
   - Windows（PowerShell）：`irm https://claude.ai/install.ps1 | iex`
2. 終端機執行 `claude`，輸入 `/login` 用 Claude 帳號（Pro／Max）登入
3. 外掛設定 → Claude →「檢查登入狀態」，再按「測試 Claude」
4. 模型建議 `sonnet`，思考程度 `low`（翻譯不需要深度推理，調高只會變慢、更耗額度）

### Gemini：Antigravity CLI
1. 安裝
   - macOS／Linux：`curl -fsSL https://antigravity.google/cli/install.sh | bash`
   - Windows（PowerShell）：`irm https://antigravity.google/cli/install.ps1 | iex`
2. 終端機執行一次 `agy`，用 Google 帳號登入
3. 外掛設定 → Antigravity →「列出我能用的模型」
4. 模型建議 `hydrogen`，思考程度 `low`（翻譯不需要深度推理，調高只會變慢、更耗額度）

### 用 API Key
- OpenAI：platform.openai.com → API keys
- Gemini：aistudio.google.com → Get API key

API Key 會以明文存在 Zotero 的本機設定檔裡。

## 主要設定

| 設定 | 說明 |
|---|---|
| 術語表 | 每行一條，例如 `policy bug = 策略錯誤`。你填的譯名一定優先。 |
| 自動統一術語 | 翻譯前先挑出全文常見的專有名詞、統一譯一次，避免同一個詞在不同頁翻得不一樣。每篇多呼叫 AI 一次。 |
| 額外翻譯指示 | 自由填寫，例如「除非第一次出現，否則不要在譯文後面加英文」。 |
| 翻譯表格與圖裡的文字 | 逐格翻譯；空間小時字會很小。 |
| 不翻譯參考文獻 | References 之後保留原文。 |
| 自動翻譯 | 新增 PDF 時自動排隊翻譯（瀏覽器存入、拖入 PDF、「找到可用的 PDF」都算）。 |

## 運作原理

1. **讀版面**：pdf.js 取出每個字的座標，組成行、再組成段落（會自動偵測雙欄、表格、圖說）。
2. **翻譯**：段落分批送給 AI，要求回傳同樣數量的 JSON；失敗會自動切小批重試。
3. **隱藏原文**：改寫 PDF 內容串流，只把被翻譯的段落設成隱形，圖片、表格線、公式都保留。
4. **放回譯文**：在原段落的方框內排版中文，放不下時先縮行距、再縮字級。
5. **併排輸出**：原頁在左、譯頁在右，存成新附件。

## 字型

PDF 需要內嵌中文字型，預設自動使用系統字型：
- Windows：微軟正黑體 `msjh.ttc`
- macOS：蘋方 `PingFang.ttc`／Arial Unicode
- Linux：文泉驛／Noto Sans CJK

可變字型（檔名有 `[wght]` 的）會缺字，外掛不會使用。

## 已知限制

- 掃描檔（圖片 PDF）沒有文字層，需先 OCR。
- 圖裡畫上去的圓圈數字（①②③）可能蓋到譯文。
- 頁面有旋轉設定的 PDF，並排輸出的方向可能不對。
- 從 Dock／開始選單開啟的 Zotero 可能拿不到終端機的 PATH；找不到命令列工具時，請在設定裡填完整路徑（終端機執行 `which claude` 或 `where claude` 可查）。

## 開發

需要 Node.js 20 以上。

```bash
npm install
npm run build                 # 產生 dist/zotero-bilingual-pdf-x.y.z.xpi
node test/run.mjs test/sample.pdf test/out.pdf    # 用假翻譯器測試排版（FONT=字型路徑 可指定字型）
node test/terms-unit.mjs                          # 自動術語的單元測試
```

檔案結構：
```
src/pdf/extract.js          版面分析（行、段落、欄縫、表格）
src/pdf/contentStream.js    隱藏原文（內容串流改寫）
src/pdf/compose.js          回填譯文、雙語併排
src/pdf/font.js             字型挑選、TTC 拆解
src/translate/providers.js  ChatGPT／Antigravity／Claude、術語表
src/translate/terms.js      自動統一術語
src/pipeline.js             整體流程
src/zotero.js               Zotero 端（選單、附件、自動翻譯）
addon/                      manifest、bootstrap、設定頁、語系檔
```

### 發布新版本

1. 把 `addon/manifest.json` 和 `package.json` 的 `version` 改成新版本，例如 `1.9.4`
2. 提交（commit）並推送（push）到 GitHub
3. 在 GitHub 網頁 → Releases → **Draft a new release** → 標籤填 `v1.9.4` → **Publish release**
4. GitHub Actions 會自動打包，幾分鐘後 `.xpi` 和 `update.json` 會出現在那個 Release 裡；已安裝的人會收到自動更新

## 授權

MIT，詳見 [LICENSE](LICENSE)。使用的開源元件見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
