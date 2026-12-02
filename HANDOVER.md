# AnimeDiary 进度与交接

> 最后更新：**2026-12-03** · 当前版本 **1.3.62**
>
> 文档分工：结构看 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，功能与用法看
> [`README.md`](README.md)，AI 模块看 [`AI.md`](AI.md)，AI 工具手册看
> [`docs/AI-OPERATIONS.md`](docs/AI-OPERATIONS.md)。**本文只讲发版、部署和踩过的坑。**
>
> ⚠️ **从 1.3.36 起热更新不够用了**：`plugins/` 和 `dsh-video-storyboard` 不在热更新 zip 里。
> 每次升级必须覆盖整个程序目录（§2.3），只发热更新会看到新界面但没有 `/api/watch/*` 路由。

---

## 1. 一分钟上手

| 项 | 值 |
|---|---|
| 技术栈 | React 18 + TypeScript + Ant Design 5 + ECharts 5 + Vite 6 + Electron 33 |
| 主数据 | `%USERPROFILE%\Documents\AnimeDiary\番评分.xlsx`（**不入 git**） |
| 图片 | 同目录 `images\{番剧名}\` |
| 备份 | 同目录 `backups\`（写 Excel 前自动快照，滚动保留） |
| 安装位置 | `E:\AnimeDiary\AnimeDiary.exe` —— 绿色版目录（无注册表卸载项），升级靠覆盖 |
| 热更新源 | 默认 `https://github.com/Re02VClife/AnimeDiary/releases/latest/download`；本机可在 `%APPDATA%/anime-diary/update-config.json` 覆盖成本地目录 |
| 内置 API | 固定端口 **51730** |
| 插件 | `plugins/watch-analysis/`（拉片 + AI 影评），独立 ESM worker 子进程 |
| 开发 | `npm run dev:web`（浏览器 5173） / `npm run dev`（Electron） |
| 数据规模 | Excel 约 480 行：番剧 185 + 角色卡 222 + 自定义模板 11（2026-10 实测） |

质量门禁只有两个，**没有 linter**：

```bash
npx tsc --noEmit    # 类型检查（不覆盖 plugins/*.mjs，那些用 node --check）
npx vitest run      # 1064 通过 / 1070 用例（6 个跳过：需 AI_LIVE=1 才跑）
```

---

## 2. 发版流程

### 2.1 先判断走哪条路

| 改了什么 | 怎么发 |
|---|---|
| 只改前端 / `server/` | 热更新（§2.2） |
| **`plugins/`、依赖、`electron/`、`preload.js`** | **必须重打安装包并覆盖程序目录（§2.3）** |

热更新 zip 里没有 `plugins/` 和 `dsh-video-storyboard`，发了也跑不起来。

### 2.2 热更新

```bash
# 1. 改版本号：直接改 package.json 的 version，必须变
#    （.review/bump-version.js 已随本地工具目录消失）

# 2. 构建 + 打包（顺序不能反）
npx vite build                 # 先构建前端，同时写 dist/version.json
npm run update:pack            # 产出 release/web-update/{AnimeDiary-web-<v>.zip, latest.json}

# 3. 部署（二选一）
Copy-Item release\web-update\*.zip E:\AnimeDiary-updates\ -Force       # a) 本机更新源
Copy-Item release\web-update\latest.json E:\AnimeDiary-updates\ -Force
# b) 对外发布：把 zip 与 latest.json 传进 GitHub Release（§2.4）

# 4. 重启两次：第一次下载，第二次才跑新版本
Get-Process AnimeDiary | Stop-Process -Force
Start-Process 'E:\AnimeDiary\AnimeDiary.exe'
Start-Sleep 22; Get-Process AnimeDiary | Stop-Process -Force
Start-Process 'E:\AnimeDiary\AnimeDiary.exe'
```

**必须注意**

- **版本号必须变**，否则客户端认为已是最新、不会下载。
- `update:pack` **只做 `build:api` + 打包，不做前端构建**；先 `vite build`，
  否则打进去的是旧 dist（现象："更新成功但版本没变"）。
- **重启第二遍前确认进程数为 0**：单实例锁会让第二遍在第一遍没退干净时直接不启动，
  跑的仍是旧代码。
- 每个 release 必须**同时上传 zip 与 `latest.json`**，否则新装用户热更新 404。

### 2.3 重打安装包并覆盖程序目录

```bash
npm run build
Get-Process AnimeDiary | Stop-Process -Force
robocopy release\win-unpacked E:\AnimeDiary /E
# 关键：清掉旧前端缓存，否则启动仍优先加载 web-update 里的旧 dist
Remove-Item "$env:APPDATA\anime-diary\web-update" -Recurse -Force
Start-Process E:\AnimeDiary\AnimeDiary.exe
```

`E:\AnimeDiary.bak-1.3.6` 是回滚备份（含原 web-update 快照）。

### 2.4 GitHub 发布

本机直连 github.com / api.github.com 会被 TLS 重置，必须走 Clash 代理 `127.0.0.1:7897`；
curl 不加 `--ssl-no-revoke` 会因吊销检查离线报 `CRYPT_E_REVOCATION_OFFLINE`。

```powershell
git -c http.proxy=http://127.0.0.1:7897 -c https.proxy=http://127.0.0.1:7897 push origin master

# 取 token（Windows 凭据管理器；不要打印到终端）
$tok = ("protocol=https`nhost=github.com`n`n" | git credential fill) -replace '(?s).*password=', '' -replace "`n.*", ''

# 1) 建 release（target_commitish=master 会自动建 tag）
curl.exe --ssl-no-revoke -x http://127.0.0.1:7897 -X POST `
  -H "Authorization: Bearer $tok" -H "Accept: application/vnd.github+json" `
  -d '{"tag_name":"v1.3.62","name":"AnimeDiary 1.3.62","target_commitish":"master","body":"..."}' `
  "https://api.github.com/repos/Re02VClife/AnimeDiary/releases"

# 2) 传资产：安装包 / 热更新 zip / latest.json 三个都要
curl.exe --ssl-no-revoke -x http://127.0.0.1:7897 -X POST -H "Authorization: Bearer $tok" `
  -H "Content-Type: application/octet-stream" --data-binary "@release\AnimeDiary-Setup-1.3.62.exe" `
  "https://uploads.github.com/repos/Re02VClife/AnimeDiary/releases/<id>/assets?name=AnimeDiary-Setup-1.3.62.exe"
```

删 release 不会删 tag。`releases/latest` 只指向最新一个非 draft / 非 prerelease。

### 2.5 发版后必查

1. 服务器返回的 `index-*.js` 文件名变了（真的换了 bundle）。
2. `http://127.0.0.1:51730/version.json` 的 version 等于新版本号。
3. 用 CDP 跑一遍受影响界面，网络失败 / 慢请求 / 控制台报错三栏都为空才算验干净。

```bash
node .review/cdp.js .review/steps-xxx.json   # steps: eval / wait / waitMs / click / hover / key / shot
```

- 侧栏默认收起，`hover (24,30)` 才会展开；**弹窗遮罩会挡住它**，先点掉所有 `.ant-modal-close`。
- 求值里用 `location.reload()` 会销毁执行上下文让 CDP 报错，要拆成两轮跑。

---

## 3. 数据与 Excel

### 3.1 数据落点

```text
%USERPROFILE%\Documents\AnimeDiary\
├── 番评分.xlsx         ← 唯一真源；AI 的评分绝不写进去
├── images/             ← 海报与截图
├── audio/              ← 角色语音
├── backups/            ← Excel 写前快照
├── operations.jsonl    ← 写操作日志
├── watch-reports/      ← 拉片报告 + 分镜图（sheets/epN/*.jpg）
├── ai-reviews/         ← AI 影评（series.json / ep01.json …）
├── music-links.json    ← 音乐绑定
├── local-library.json  ← 本地番剧库绑定
└── frame-stats.json    ← 张数检测配置与记录（不进 Excel）
```

dev 模式的数据目录是**仓库根目录**，所以开发时不会碰安装版的真实文件
（也因此仓库根会散落 `frame-stats.json`、`music-links.json` 等，均已 gitignore）。

### 3.2 Excel 关键列

0-based，定义在 `features/anime-data/excel-mapping.ts`：

| 列 | 索引 | 说明 |
|---|---|---|
| A | 0 | 检索名 SEARCH_ALIAS |
| **B** | **1** | **名字 TITLE**（写回校验的基准） |
| C | 2 | 赋分 —— 公式列 |
| **D** | **3** | **综合(观感) OVERALL —— 公式列**，见 §4.2 |
| E/F/G/H | 4~7 | 音 / 制作 / 张数 / 作画 |
| I | 8 | 制作组 |
| J | 9 | 内容 —— 公式列 `=0.1*K+0.3*L+0.3*M+0.3*N` |
| K~O | 10~14 | 沉浸感 / 剧情 / 人设 / 深度 / 电波 |
| R | 17 | 首刷时间（Excel 序列号） |
| U | 20 | 偏差值 —— 公式列 |
| AL | 37 | 海报 URL |
| AM | 38 | 模板 ID |
| AQ | 42 | TEMPLATE_JSON（非默认模板的评分 + 自定义字段） |

`EDITABLE_COLS` 白名单**不含** C/D/J/U/Y —— 公式列一律不写。唯一例外是 §4.2 的 D 列重建。

### 3.3 写入的三道保护

1. **写前校验**：每条更新都带 `expectedTitle`，与目标行 B 列不符就整批拒绝并返回 409，
   一个字节都不写。"改了名存不进去"通常意味着前面某次写入没落盘。
2. **`EDITABLE_COLS` 白名单**：编辑路径只写这些列。⚠️ 白名单**只在客户端生效**，
   服务端没有第二道校验。
3. **原子写 + 快照**：`writeFileAtomic()` 走 `snapshotExcel()`；内容 hash 与最新快照相同
   则不产生新备份（"写了一样的内容"看不到新备份是正常的）。

⚠️ `/api/excel/write` 默认只写单元格的 `v`（整格覆盖）。要保留公式必须带可选的
`formula` 字段，否则原公式会被抹掉。

写回入口只有两个：`updateAnimeEntry()`（已有行）/ `appendAnimeEntry()`（新行）。
**两条路径都要照顾到** —— 曾经漏写 B 列标题，导致改名后下次保存必然 409 死循环。

### 3.4 分类与模板

- `category` **不存 Excel**：由 `mapRowToAnime` 派生（有评分且有评价 → watched，
  否则 watching），用户改动走 `saveCategory()` 存 localStorage。行删除会让
  `id = excel-<行号>` 漂移，`shiftCategoryMap` 负责迁移。
- 模板存 localStorage（`anime_diary_templates`），内置模板由代码工厂函数生成：
  `createDefaultTemplate()` 是番剧 9 维（8 个评分维 + `overall`，overall 权重 0）；
  `createCharacterTemplate()` 是角色 6 项（`overall` + 角色设计 / 性格 / 声优 / 萌点电波 / 好感度）。
- `CHARACTER_SEED_VERSION`（当前 `'7'`）是版本化种子：flag 记录已种子版本，
  用户删掉模板后不会复活；**改 `createCharacterTemplate()` 的维度必须 bump 它**。
- 用户实际使用的权重可能与 `DEFAULT_DIMENSIONS` 不同，任何算总评的地方都必须读
  `getTemplate()`，不能用硬编码兜底。

---

## 4. 改代码前必读的坑

### 4.1 单一实现

本项目最高频的坑是"同一逻辑两份实现，改一份忘另一份"。入口清单在
[`docs/ARCHITECTURE.md` §10](docs/ARCHITECTURE.md#10-单一入口硬约定)，**动手前先 grep 函数名**。

历史教训：曾有多份没有任何 import 的死副本，改到它们身上不会有任何效果、重新构建后
文件名 hash 都不变。排查方法是扫全仓库 import 图，把「没有任何非测试文件引用」的源文件列出来。

### 4.2 总评口径 —— 三处必须一致

这是 1.0.47 修过的 bug，**改任何一处都要回来看这一节**。

| 位置 | 维度来源 |
|---|---|
| 网格卡片 / 侧栏排行榜 / 详情面板 | `getTemplate(entry.templateId).dimensions` |
| AI 套件 | `getTemplateDimensions(entry.templateId)` |
| Excel D 列 | 按模板权重重建的公式（见下） |

**曾经的错误写法**：

```js
// 错：templateId 为 undefined（默认模板不写模板 ID）时 t = null，
//     再被 || DEFAULT_DIMENSIONS 兜到代码硬编码权重上，用户改过的权重被忽略
const t = tid ? getTemplate(tid) : null;
const templateDims = t?.dimensions || DEFAULT_DIMENSIONS;

// 对：getTemplate(undefined) 本来就会回退到用户的默认模板
const templateDims = getTemplate(templateId).dimensions;
```

教训：`x ? f(x) : null` + `|| DEFAULT_*` 会把「自带兜底的函数」短路掉，让兜底值变成错的那一份。

**算法**（`core/overall.ts`，唯一实现）：

```text
dims = 模板.dimensions.filter(d => d.key !== 'overall')
生效维度 = 有权重 ? 权重>0 的维度 : 全部维度等权兜底
加权 = Σ(分×权重) / Σ权重        // 只累计 >0 的分
```

**Excel D 列**：历史上是另一套手工公式（只用 5 个维度），实测与应用口径大量对不上。
1.0.47 起由 `rebuildOverallFormula()` 按模板权重重建：

- 只处理默认模板的行（角色卡/自定义模板的维度没有独立列，公式表达不了）。
- 公式形如 `E2*0.1+F2*0.1+...+O2*0.13/1`，分母固定用模板权重和，没打分的维度按 0 计入。
- 同时写一份正确的缓存值（应用读缓存值，Excel 打开后自己重算）。
- 入口是侧栏「表格数据 → 按模板权重重建总评列」，**只由用户主动触发**。
- ⚠️ `templates` 必须显式传：默认 `loadTemplates()` 在打包后可能拿不到用户改过的权重。
- ⚠️ 改了模板权重后要再点一次重建，D 列才会跟着变。

### 4.3 桌面壳的四个约定

1. **标题栏右上角的系统按钮不吃 CSS**。`titleBarOverlay` 由 Electron 独立绘制，
   主题一变必须主进程改色（`ThemeContext` 发 IPC → `applyTitleBarOverlay()` 校验 `#RRGGBB`）。
   主进程另存 `userData/window-appearance.json`，窗口第一帧就是对的。
   ⚠️ 这部分在 `electron/` 里，**热更新覆盖不到**。
2. **Modal 的 `top` 不能再用 antd 默认值**：顶部有 36px 自定义标题栏，`App.css` 统一给了
   `top: calc(var(--app-titlebar-height,0px) + 12px)`。选择器必须是 `.ant-modal-content`
   （后代匹配），写 `> .ant-modal-content` 一条都不生效 —— antd 5 中间还套了一层无 class 的 div。
3. **侧栏是浮层，不是布局的一部分**：`position: absolute` 盖在主内容上，展开时不改变网格列数；
   `top` 由 TopBar 用 ResizeObserver 实测写入，写死 0 会盖住搜索框。
   **侧栏里不要再放设置项**（已收进 SettingsModal）。
4. **截图 IPC 有并发互斥**：`screenshot-desktop` 要解压到固定临时目录再 `cmd /c`，
   并发时必有一个失败（StrictMode 会把 effect 跑两遍），所以用 in-flight Promise 合并。

### 4.4 详情面板的实时预览

编辑评分时，雷达图与「临近分数榜」必须读 `liveAnime = { ...anime, scores, templateId }`，
不能读持久化条目，否则拖滑条只有数字在动、图与榜要重开才更新。

- 雷达图样本池要把当前条目顶替进去，百分位才是实时值。
- 百分位查表要有插值兜底：编辑中的分数往往不在样本里，`?? 0` 会让轴缩到圆心。
- `RadarChart` 的维度只依赖模板 ID，别把整个 `anime` 放进依赖（拖滑条时每帧 JSON.parse 模板会发涩）。

### 4.5 海报与去底

- 去底图约定文件名 `cover-nobg.png`。`applyCutout()` 只在**渲染时**替换 src，
  **绝不写回 state/Excel**，否则撤销去底后海报会指向不存在的文件。
- 加载失败先由 `fallbackPosterUrl()` 退回同目录 `cover.jpg`，再失败才露占位。
- 详情面板海报轮播跟着 `allImages.length` 启停；**不要**用闭包里的长度开定时器，
  切换到单图条目后 `slideIdx` 会越界，表现是"看几秒后变成默认图"。

### 4.6 侧栏滚动

侧栏整体滚动（`.app-sidebar { overflow-y:auto }`）。三个板块刻意**不设内层滚动条**：
内层 `overflow` 会吃掉滚轮。长度靠「默认只显示一部分 + 展开全部」控制，
别再往回加 `maxHeight + overflowY`。

### 4.7 编码与类型检查

- **不要**用 `(Get-Content -Raw) -replace ... | Set-Content` 改含中文的文件：
  `Set-Content` 默认 ANSI，会把中文写成 `?` 且不可逆。用编辑工具，或显式 `-Encoding utf8`。
- `tsc --noEmit` 的 `include` 是 `src / core / features / context / tests / server / plugins`。
  **`plugins/**/*.mjs` 不在检查范围**（没开 allowJs），改过 worker/adapter 要跑
  `node --check <file>.mjs`，或靠一次真实分析验证。
- 改过 `server/` 至少跑一次 `npm run build:api`（esbuild 顺带做语法/导入检查）。

### 4.8 运行期坑

- **Vite watch 必须忽略** `electron/`、`server/`、`*.xlsx`、`images/`、`audio/`、
  `.review/`、`*.tmpdir/`：否则原子写会触发 EBUSY 让 dev server 崩溃。别加回来。
- **`ELECTRON_RUN_AS_NODE` 污染**：从 Electron 应用的 shell（如 DSH）里启动 AnimeDiary
  会继承 `ELECTRON_RUN_AS_NODE=1`，Electron 退化成纯 Node，`app` 为 undefined 静默退出。
  脚本启动前先 `Remove-Item Env:ELECTRON_RUN_AS_NODE`；用户双击不受影响。
- **单实例锁**：开发时安装版占着锁，用 `--user-data-dir` 隔离。
- **`api.bgm.tv` 在境内被 DNS 污染**，而 Node 全局 fetch 不读系统代理。生产由 `net.fetch`
  （Chromium 栈）兜住；dev 走 `server/proxy-fetch.ts`。新加的服务端请求若在 dev 下要出网，
  记得传 `fetchImpl`。
- **UI 调试/截图不要弹可见窗口**：用离屏 Electron（`show:false` + `offscreen:true`；
  只隐藏窗口会停掉 rAF/CSS 动画，截到空白）或 CDP。

---

## 5. 拉片插件（watch-analysis）

### 5.1 依赖与降级

插件依赖下面这些**不打进安装包**的东西，缺了不会瘫，只会降级：

| 依赖 | 必需性 | 缺了会怎样 |
|---|---|---|
| FFmpeg | 拉片必需 | 依赖自检 `canRun:false`，面板禁用「开始分析」 |
| AI 网关（OpenAI 兼容） | 影评必需 | 影评按钮不可用 |
| Python 3.11 | 可选 | MEE / MOSS 自动跳过 |
| Music Evidence Engine 0.1.5 | 可选 | 影评拿不到配乐证据，音声/沉浸只能推断 |
| MOSS 本地 ASR | 可选 | 没有字幕的番没有台词 |

- 切镜引擎 `dsh-video-storyboard` **已打进安装包**。
- MEE **不在 PyPI 上**，要从上游 GitHub release 下 wheel；`python -m music_evidence_engine --help` 能跑即装好。
- MOSS 需要 conda env + 约 1.7GB 权重、吃 3–4GB 显存，**默认不跑**，必须显式选「语音识别」。
- 路径可用环境变量覆盖：`ANIMEDIARY_FFMPEG` / `ANIMEDIARY_MOSS_PYTHON` / `ANIMEDIARY_MOSS_MODEL`。
- 依赖自检：面板或 `GET /api/watch/deps`。

### 5.2 参数速查

| 参数 | 范围 | 语义 |
|---|---|---|
| 分镜图张数 | 0–10000，留空=自动 | `clamp(ceil(时长/80), 下限, 上限)`；24 分钟设 100–1000 时出 100 张（自动只有 18） |
| 读取字幕 | 开/关 | 关 = `transcript:'off'` |
| 语音识别兜底 | 开/关 | 找不到字幕文件才跑 MOSS |
| AI 看图数量 | 默认 100，上限 1000 | 整部番按集数平分；6 集 × 100 → 每集 16 张 |
| 影评预算 | 默认 200 万 token | 超出只告警不中断 |
| MOSS 分段 | 60–600 秒，默认 180 | 24 分钟整段会 CUDA OOM，分段后每段约 2.7GB 显存 |
| CPU 上限 / 进程优先级 | 25–100% | 写入 `watch-settings.json`；扫描阶段不受 CPU 上限控制（ffmpeg 由依赖内部启动） |

### 5.3 实测成本（2026-11）

| 场景 | 时间 | token |
|---|---|---|
| 单集 200 张图 | 117 秒 | 输入 172,316 + 输出 9,057 = **181,373**；请求体约 50MB |
| 整季 6 集 × 12 张（fanout） | 270.7 秒 | 输入 78,855 + 输出 18,615 = **97,470** |
| 整季 6 集（首次跑通，648 镜头/6 张） | 99.8 秒（思维链 86 秒） | 26,833 |
| 出 1000 张分镜图 | 3–4 分钟 | 占 2–3GB 磁盘（每张约 250KB） |
| MOSS 转写一集 24 分钟 | 4–5 分钟（分段 180 秒） | — |

**分镜图多 ≠ AI 看得多**：1000 张 ≈ 250MB 请求体，网关会拒收。想看几百张必须走 fanout
（每集一次调用 + 一次汇总，只发文字小结）。

### 5.4 关键设计

- **盲评默认开**：不把用户评分/点评发给 AI，否则模型只会复述你的曲线。面板可关。
- **fanout**：多集且总图数 > 60 自动拆；某一集失败只记一条 caveat，不中断整季。
- **影评挂后台**：`POST /api/watch/review/run` 立即返回 `runId`，关面板不取消，
  重新打开自动接回进度。SSE 接口保留但 UI 已不用（流会随连接断开）。
- **八维必须齐全**：缺证据也要给分并标 `inferred`，无从判断才 `null` + `none`，**禁止用 5.0 充数**。
- **维度白名单**：雷达图轴以模板维度为准，模型多编的维度不显示；旧名「声音」归一成「音声」。
- **配乐证据**（MEE）：`python -m music_evidence_engine <wav> --json`，CLI 会先往 stdout
  打一行中文再加 JSON，`JSON.parse(stdout)` 必炸，`parseMeeJson()` 负责从第一个 `{` 抠到最后一个 `}`。

### 5.5 插件踩坑清单

1. **Kazumi 的 HLS 分片被当成「集」**：`seg_00000.ts` 等 1774 个分片会让一部 6 集的番变
   1774 集。`isVideoFile` 里用 `HLS_SEGMENT` 正则排除。
2. **影评 JSON 被截断**：maxTokens 装不下 8 维度 + 正文；上游约 140 秒会掐断长输出，
   所以提示词强制「正文 1000 字以内 / timeline ≤6 / reason ≤40 字」。
3. **推理模型把预算全花在思维链上**：`finish_reason=length` 且正文为空；空正文时预算翻倍重试。
4. **雷达图对不齐**：Excel 里是英文 key，AI 返回中文名，必须用模板维度映射。
5. **正文重复图片**：同一 sheet 只插一次，重复降级成「（见上图）」；
   模型漏写扩展名时按「原样 → .jpg → .png」依次找。
6. **换渲染器后旧图残留**：worker 渲染前清同前缀旧文件。
7. **弹幕找不到文件**：按集号推导（`01.mp4` → `1/danmaku.json`）。
8. **弹幕广告**：含「群/交流/欢迎加入/打扰」且有 5 位以上数字的丢弃。
9. **切点误检**：闪白/快速运动会造成大量 <0.2 秒的假镜头。三道防线：扫描 `minGap:0.25`、
   单帧亮度尖峰过滤、<0.3 秒合并。**「格子」不是「镜头」**：报告里的 shots 由切点推导，
   格子另存 `payload.frames`。
10. **MOSS 分段转写**：整段喂会 CUDA OOM；按 180 秒切开、时间戳加段偏移合并。
    同一人在不同段可能编号不同。
11. **角色原声语音**：B 站必须带 `buvid3` cookie、WBI `w_rid` 签名、音频流带 `Referer`；
    YouTube 走不通（反机器人），只用 B 站且不用 yt-dlp。

---

## 6. 张数统计（外部计数器）

- 外部程序：ZSJC「动画作画张数计数器」（<https://github.com/Re02VClife/ZSJC>）。
  自动发现顺序：`ZSJC_EXE` → 常见安装路径 → 桌面快捷方式。
- 两种输入：`cel_counter_records.json`（实时记录，数组）与 `reports/*.json`（整季报告）。
- 口径：**张数 = 净张/秒**（live 用 `avg_fps_filtered`，batch 用 `avg_cels_per_sec`），
  写进 Excel G 列；整段净张数只存在记录里。
- 匹配三条线索（可信度排序）：本地库目录绑定 → Bangumi ID（含绑定链接里抠出的）→ 名字。
  都对不上时不自动写，只提示「未匹配番剧」。
- 批量报告目前只对上约 4/10，其余在「番剧张数」页手动挑。
- 启动用 `spawn(detached, stdio:'ignore')` + `unref()`，计数器是独立 GUI，不能挂在应用进程树上。

---

## 7. 待办

### 仍待处理

- [ ] 4 条检索名为空（该填什么已查清，见 git 历史）：`21世纪电气目录`、`记忆管理局`、
      `无职转生2上半`、`无职转生3上半`。改 B 列标题时要同步重命名 `images\` 下的目录。
- [ ] 2 行海报 URL 仍指向 `cover-nobg.png`（星野爱缺原图、今井绿改回零风险）。
- [ ] `辛恩·诺赞`（行 248）与 `辛・诺赞`（行 243）是同一角色的重复卡，前者图片目录为空。
- [ ] 源表里约 64 行垃圾数据未清。⚠️ 删行会让 `anime.id` 漂移，**必须走应用内删除**
      （`deleteExcelRow` + `shiftLocalRefsAfterRowDelete`），不要在 Excel 里手工删。
- [ ] 整季影评取样会撞上 OP/ED；相邻两集同一时刻可能生成相同分镜图。
      改进方向：跳过前 ~90 秒、按集错开相位。
- [ ] 表格视图不支持新增/删除行（删除走卡片入口），排序状态不持久化（刻意的）。
- [ ] 批量张数报告自动匹配率约 4/10；要全自动需按 subject id 调 Bangumi API 拿中日文名，
      并带缓存 + 走代理。

### 待定口味

- [ ] 侧栏折叠默认值（排行榜 20 名 / 时间轴 6 个月）
- [ ] 顶栏三个批量工具是否收进「批量工具」下拉

---

## 8. 验证手段速查

```bash
npx tsc --noEmit                 # 类型（不含 plugins/*.mjs）
npx vitest run                   # 单测（1064 通过 / 1070）
npm run build:api                # server/ 的语法检查 + 打包
node .review/check-poster.js     # 抽查 Excel 的 posterUrl（本地工具，可能不存在）
node .review/check-category.js   # 看 category 的派生结果
```

构建后想确认"改的代码真的进了产物"，在 `dist/assets/index-*.js` 里搜一个新写的字符串即可。
