# Changelog

本文件记录 dsh-comfyui 的对外变化。每个版本的安装包与源码一一对应（0.8.4 及更早的产物名是 `dsh-comfyui-<version>.tgz`；**0.8.5 起包名为 scoped `@mugencomic/dsh-comfyui`，产物名 `mugencomic-dsh-comfyui-<version>.tgz`，同一个包同时发布到 npm**）；版本号同源钉在六处：`package.json` 的 `version`、客户端 `CLIENT_DIAG_VERSION`（＝GUI 控制台 `__dshComfyDiag.version`，可反查当前加载的是哪一版）、客户端 `CARD_ART_ASSET_REV`、`tests/verify-bundled-skill.mjs` 的字面钉（全仓唯一一处写死版本号的测试）、`README.md` 安装行同处的 Release 链接与 tgz 名。其余版本断言都从 `package.json` 读，漏 bump 会被点名而不是静默发旧版。

## 0.9.0 — 2026-12-04

本轮把「扩图」从只有像素边距的工具升级为带预览表的一等能力，另加导出压缩包、侧栏开始页入口与设置卡片排版；服务端与客户端都只增契约，不命中外补链时完全沿用 0.8.x 的行为。

- **① 设置页工作流卡片**：卡面名称 13px → 26px，`图片编辑 / 生视频 / 二采` 等标记从名称同行移到名字下面一行；2:1 卡面、38% 右侧留白、hover 环不变（`client/index.js:4285`、`:4287-4292`、`:4249`、`:4279`）。
- **② 扩图预览表（仿 TTS 表单注入）**：`comfy_outpaint` 在对话里注入「扩图预览表」，顶部 2×4 控件表四行——固定像素（上下左右边距）/ 固定比例（四边扩大比例）/ 目标比例（`9:16`、`2:3`、`4:5`、`1:1` 与反向、MP 1–4）/ 目标分辨率（宽高）；下方原图大小 slider（0.2–3，初始 1）；像素吸附 slider（0–20，初始 5）。预览区画目标尺寸框 + 灰底 + 原图（溢出部分半透明）：拖原图本体改四边、拖右下角等比缩放、拖尺寸框改目标比例（同时取消目标比例按钮的激活态），其余 placeholder 实时联动；拖拽/缩放带像素吸附。底部抽数 slider（1–4）与「生成扩图」按钮，提交由插件生成外补蒙版并跑扩图工作流。模型/子 agent 无法与用户交互时，`comfy_outpaint` 也接受同一组参数直接生图（`mode`/`margins`/`ratios`/`ratio`/`mp`/`width`/`height`/`scale`/`snap`/`count`）。服务端新路由 `GET /comfyui/outpaint/board` 与 `POST /comfyui/outpaint/run`（400/409/422/502 均中文点名键名与范围）。
- **③ 导出改压缩包**：`GET /comfyui/settings/export?format=zip`（或 `Accept: application/zip`）返回一个 zip：根 `dsh-comfyui-export.json`（工作流设置 + 通用设置 + 技能路径/内容）＋ `workflows/<名字>.json`（API 格式）＋ `skills/<kind>/<名字>.md`；导入仍是同一个 `POST /comfyui/settings/import`，按包体前 4 字节 PK magic 自动分流 zip / 旧单 json，旧 json 照旧可导。零新增依赖（自研 zip 读写，32 MiB 包体上限）。
- **④ 侧栏开始页入口**：`rightTabs.register` 增加 `guide` 卡（id `assets`，order 55），未开新会话时从开始页即可打开资产管理页；没有 sessionId 时资产筛选强制「全部资产」并锁住「当前会话」页签，有 sessionId 后解锁并恢复用户偏好（不写回偏好，避免污染）。
- **⑤ 外补链识别与剪链直插**：按节点特征（`孤海外补画板可视化` / `按目标宽高` / `按比例` / `按方向` / `GH_MaskCropV2` / `GH_CropRestore` / `ImagePadForOutpaint` 等）识别外补链，命中即把目标画布/边距/提示词直接写到画板与编码器输入上，跳过作者的提示词改写链，并在提示词末尾追加「移除图像中的灰色区域，无缝自然延展为完整图像。」（已有则不重复）；认不出外补链时保持 0.8.x 行为（边距走条目自己的 binding，不加减灰句），并在 notes 里说明。
- **测试**：86 套（80 `verify-*.mjs` + 6 `*_fixture_test.cjs`）全部 exit 0，断言合计 15,279 / 失败 0（V4 终验实测，只增不减）；新增 `tests/verify-outpaint-params.mjs`（731，含 `preview` 早退、count 三态、能力票正负样本与源根收窄）、`tests/verify-export-package.mjs`（279）、`tests/verify-sidebar-start-entry.mjs`（60，含「图标必须是裸组件引用」反向钉）、`tests/outpaint_form_fixture_test.cjs`（418，含 `tool/result` 失败卡过滤与签名 URL 失效自救）与真机外补链夹具 `tests/fixtures/outpaint-goohai-real.json`。
- **验收修复（同日，用户真机反馈后）**：①侧栏开始页白屏——宿主 `EntryBox` 把 `entry.icon` 当 React 组件渲染，原来传的是对象 `{size:26}`；改为模块级 `ComfyLogoGlyph` 裸引用（`client/index.js:7224`，注册 `:11586`）。③工具调用失败后仍出扩图卡——折叠层订阅 `tool/result` 按 callId 打 failed，节点值过滤（`:667/:700/:717-726/:744`）。④`comfy_outpaint` 输出 `value is not lossless JSON`——根因是未传抽数时 `geometry.count === undefined`；源头改成整键省略 + 出口 `makeJsonSafe`（`lib/runtime.js:2310`）。⑤模型对「往下扩一点」猜数字——`comfy_outpaint` 新增 `preview:true`（只返回引导表载荷、不跑图），描述写明模糊尺寸先预览、明确目标才直传。
- **已知限制**：客户端 `PH_VOCAB` 仍为 33 项（服务端 45 项），扩图新增的占位符在手绑下拉里显示「自定义」；`client/index.js` 的 `settingsReportSummaryOf` 未汇总 `report.workflows` 计数（客户端靠 written/report 行数兜底，数字正确）；`lib/outpaint.js` 快照不含实际抽数段（回执“抽数”按输入窗口值报）；拖框越界静默切档、半格死区、原图块短边无下限、`mode` 在尺寸框漂移时偶发错误分支（T38 的 L1–L4）等均为显示层细节，记 0.9.1；真实 GUI 的拖拽手感 / zip 解包 / 入口点击需在带 DSH cookie 的浏览器里补验（本轮环境无 cookie）。
- **0.9.0 已知限制补充（均不阻塞，记 0.9.1）**：`lib/outpaint.js` 的 note 文案说「九个白名单比例」而派生表是 7 个（T50-N1）；卡片侧保留 `X!` 反向记法、服务端不认，但 UI 不产生该形状、真实路径不可达（T50-N2）；`pixels` 模式下 `snap` 不影响画布几何（只影响 latent 取整与节点整除数），卡片标签已按此说明；原图「能力票」绑 `stat`（size+mtimeMs）不绑 inode，符号链接重指到同尺寸同 mtime 的文件不会作废；`/comfyui/outpaint/source` 的会话根按调用方自带的 `sessionId` 划窗、无归属校验（与既有 `/comfyui/assets` 同口径，无 ACAO + CORP same-origin）；签名 URL 失效后换签出同一枚 URL 时预览格可能「先闪一次碎图再回落占位」（T53-OBS1），静态无死锁。
- 版本六处同源：`package.json:3`、`client/index.js:209`（`CLIENT_DIAG_VERSION`）、`client/index.js:2256`（`CARD_ART_ASSET_REV`）、`tests/verify-bundled-skill.mjs:129`、`README.md:84`（Release 链接 + tgz 名）。
- **发布记录（2026-12-07）**：npm `@mugencomic/dsh-comfyui@0.9.0` 已发布（shasum `ebdc9fc2…`，142 文件 / 1.1 MB，bundled deps 6 个）；GitHub Release `v0.9.0` 与资产 `mugencomic-dsh-comfyui-0.9.0.tgz`（1,112,180 B / sha256 `f6f41c70…`）已上线；发版前回读 npm tarball 逐字节核对 `index.js`（`1FED3CB6…`）与 `client/index.js`（`B4FEBED8…`）与仓库一致；冻结树全量回归 **89 套 / PASS=89 / FAIL=0**、断言 15,474（见 `docs/0.9.0-final-verify-t22.md`，未随本仓发布）。

## 0.8.7 — 2026-12-03

0.8.6 收口后用户在真机上继续报的三处 BUG，全部只改客户端查表/声明顺序/测量口径，**服务端契约一字未动**。**本段已发版（2026-12-03）**：npm `@mugencomic/dsh-comfyui@0.8.7` 已上线，GitHub Release `v0.8.7`（tag `v0.8.7` → 公开镜像提交 `5c3d906`）附资产 `mugencomic-dsh-comfyui-0.8.7.tgz`，两条渠道的包逐字节同源（体积与 sha256 记在 HANDOFF 交接文档里，本文件本身在安装包内，不写自身摘要）。dev 侧仍未 `git commit`。滞后一笔（不是缺陷）：npm 同号不可覆盖 ⇒ **已发布那份 tarball 里的本文件仍是发版当时的文字**，发版事实以本仓库这份与 HANDOFF、`docs/0.8.7-bugfix-notes.md` 为准。

- **BUG①：会话流里那一格内联画廊整格消失（0.8.6 带出去的回归）** —— 0.8.6 t6 给「刚建成一份缩略副本就把这一屏的事实重取一次」加了 `thumbTick`，但那枚 `useState` 声明写在引用它的两张 effect 的依赖数组**之后**（`client/index.js:7886` 现移到 `:7936` / `:7962` 两张依赖数组之前）：JS 的 TDZ 让每一帧渲染都抛 `ReferenceError: Cannot access 'thumbTick' before initialization`，整个内联画廊渲染器被错误边界吞掉 ⇒ 那一格永远不出现（回合尾那条「本回合生成的 ComfyUI 产物」还在，所以看着像「画廊没了」而不是「插件崩了」）。修法就是把声明上移，两张依赖数组的内容一字未改。回归钉：`tests/verify-inline-gallery.mjs` §5.8 钉「声明位置早于两张依赖数组」＋ `new Function` 最小复现（坏顺序必抛、message 命中 `thumbTick`；好顺序不抛），281 → 287 条。
- **BUG②：条目卡上的标签编辑浮层内部长出滚动条、输入框被切掉半截** —— 0.8.6 t4 把浮层从抽屉里搬成视口级 `fixed` 之后，落位算术里的期望高还是那个缺省常量 `TAG_PANEL_H = 44`，而这一格真实内容（chips 一行 ＋ 上下 8px padding ＋ 输入框，外加可能的「已到 8 枚上限」/「保存中…」）自然高约 76–84px ⇒ `maxHeight=44` 就在浮层内部长出一条滚动条并把输入框切掉。改法：浮层挂载后（`useLayoutEffect`，paint 之前，不闪）现量 `tagPanelRef` 的 `scrollHeight`，用新纯函数 `tagPanelBoxHOf`（`client/index.js:1124-1129`）换算成 border-box 高（`scrollHeight` 不含边框，面板走 `box-sizing:border-box` ⇒ 不补上下边框就永远多 1px×2，滚动条只会从「切掉半截输入框」变成「切掉 2px」），再交给**同一个** `tagEditorRectOf` 重算 rect ⇒ 首行下挂／底部装不下上翻／四边留 8px／矮视口夹到 `vh-2*pad` 这套落位语义与 `overflowY:auto` 兜底一字不改地复用（测量 effect `client/index.js:2701-2716`；`openTags` 把锚点存进草稿 `:3127`，`writeTags` 三个分支都带过 `:3136-3143`，因为保存那一帧内容高会变）。`tagEditorStyleOf` 的 `maxHeight` 本来就派生自 `rect.height`，函数体一字未改。`tests/verify-drawer-tags.mjs` 123 → 191 条（内容高换算、`{height:84}` 三态落位、样式三态）。
- **BUG③：保存到会话后，那一回合的「重抽结果」整块连标题一起消失** —— 保存＝**复制**进会话（`lib/routes/assets.js:694-753`），随后 GET 把 tmp 那一行**改写**成会话行（`client` 读到的 `path` 换成会话副本、`saved:true`、新增 `savedFrom` 记下 tmp 原件，`lib/routes/assets.js:616-622`）；而回执 `paths`、工具回执里解析出的 `Saved:`、实时组 `files`、内联清单里的锚点说的还是写进会话文本回执的 **tmp 那串**。账本一重拉（组件重挂载 / effect 重跑），`assetRowIndexOf` / `matchAssetRows` 只按 `path` 认 ⇒ 查不到行 ⇒ 0.4.x t6-B 那条「查不到行就一格都不出、过滤后为空连标题都不渲染」把整块摘掉。修法只改两处查表：`assetRowIndexOf` 建行时补一个 `savedFrom` **别名键**指向同一个 row 对象（`client/index.js:7790`），`matchAssetRows` 在既有精确/后缀两轮**之前**加一轮精确 `savedFrom`（`client/index.js:7445-7453`，命中行的 `path` 一并记进 `seen` ⇒ 不会重复出格；行里没有 `savedFrom` 时这一轮零匹配 ⇒ 旧两轮顺序与结果一字不变）。**渲染地址、reveal/删除的键仍走 `row.path`，`row.path` 一个字都没改，也不为此多发任何请求。** 测试：`tests/gallery_fixture_test.cjs` 新增 §26（22 条，含真渲染层 `retry-items` 的 `<img>` 指向会话副本、「重抽结果 · 1 张」标题在、tmp 整树 0 次、去掉 `savedFrom` 的反向对照）331 → 353；`tests/verify-assets-save-semantics.mjs:318-340` 那条旧钉「客户端里 `savedFrom` 出现 0 次」随修法必然失效，按同语义换成反证（两处查表切片里确实出现 `savedFrom` ＋ 计数钉「全文件次数 = 两切片次数之和」⇒ 切片之外一次都没混进渲染地址），114 → 122 条。
- **版本号同源落到 0.8.7（六处）**：`package.json:3`、`client/index.js:209`（`CLIENT_DIAG_VERSION` → 可从 GUI 控制台 `__dshComfyDiag.version` 反查加载的是哪一版）、`client/index.js:2147`（`CARD_ART_ASSET_REV`，发版即换卡图 URL）、`tests/verify-bundled-skill.mjs:129`（唯一的字面钉）、`README.md:84` 同行两处（Release 链接 `releases/tag/v0.8.7` ＋ 产物名 `mugencomic-dsh-comfyui-0.8.7.tgz`）。`tests/verify-bundled-skill.mjs:138` 的 `packFile` 与其余版本断言（`verify-card-art`、`verify-client-report`、`verify-drawer-skill`、`verify-editor-bypass-ui`、`verify-asset-drag-resize`、`verify-settings-export-import`、`panel_zh_order_fixture_test`）都从 `package.json` 派生，不需要跟着改。
- **已知限制（与 0.8.6 相同，未变）**：`reasonCode` 仍未做 ⇒ 模型侧对服务端错误的分诊仍按中文措辞匹配；设置导入与技能写入不做 realpath 收口（已有目录联接时可越出 `store/`）；预设源的换源基址不可导入、DNS 解析不计入 15 s 抓取预算。本轮新增一条边界（不是缺陷）：标签浮层的**内容高超过视口可用高**时（矮窗口 / 8 枚 tag 撑到很高）仍会被 `tagEditorRectOf` 夹到 `vh-2*pad` 并由 `overflowY:auto` 兜底 —— 自适应只在视口装得下时消除内部滚动。
- 离线基线（本轮收口实测，按 `tests/` 根目录现字节枚举，版本号 bump 之后重跑）：**82 个可跑套件（77 个 `verify-*.mjs` + 5 个 fixture `.cjs`；`tests/` 根共 85 个文件，`probe-f2-entry-legacy.mjs` 不在闸门内），全部退出码 0 / 零失败**。本轮变动的套件断言数：`gallery_fixture_test` **353**（+22）、`verify-assets-save-semantics` **122**（+8）、`verify-inline-gallery` **287**（+6）、`verify-drawer-tags` **191**（+68），其余锚定的套件 `verify-gallery-round-scope` 184、`verify-drawer-align` 136、`verify-card-art` 255、`live_strip_fixture` 168、`panel_zh_order_fixture_test` 394、`verify-bundled-skill` 88、`verify-drawer-skill` 109、`verify-no-bare-style-props` 9 全绿。跨版本的「断言合计」本轮**不再报**：0.8.6 那句「每套日志里最大那个数字行求和」口径会被日志里非断言数字污染（实测某一跑 `verify-editor-bypass-ui` 打出一个 17,812 的耗时样数字，而它的成功行是 85 checks），与 0.8.6 的 13,453 不同口径 ⇒ 只能比套件数（只增不减）与逐套数字。

## 0.8.6 — 2026-12-01

用户报的五项 BUG 全部收口，另加用户直接点名的两项新能力（通用设置导出/导入、按 kind+模型家族从 GitHub 拉预设技能），以及一条实机反馈（多图输入工作流）。版本号同步钉在 `package.json`、客户端 `CARD_ART_ASSET_REV`、`__dshComfyDiag.version` 三处；安装包 `mugencomic-dsh-comfyui-0.8.6.tgz` 已发布到 GitHub Release `v0.8.6` 与 npm `@mugencomic/dsh-comfyui@0.8.6`（体积与 sha256 记在 HANDOFF 交接文档里，本文件本身在安装包内，不写自身摘要）。

- **BUG①：卡片排第二行时标签编辑被裁切** —— 工作流条目的标签编辑改成视口级浮层（不再挤在卡片内部），卡片落在网格第二行时编辑框不再被卡片边缘裁掉，也仍能一次提交多个标签并清空。
- **BUG②：内联画廊逐张「掉回会话底部」** —— 卡片下方那一屏内联画廊改读**回合持久事实账本**（作业落盘即入账，不按时窗剪），不再依赖实时产物带那个 10 分钟窗口。旧行为是窗口一到点内联那格逐张空掉、图退回「本回合生成的 ComfyUI 产物」那一行，看起来像被踩到下面去。账本只在内存里：每回合最多 24 行、全局 96 行，超出淘汰最旧，不落盘。
- **BUG③：temp 出图后大图缩略副本失效 / 拖动大图让 DSH 客户端报错** —— 关闭「ComfyUI 保存副本」（temp 模式）时仍然生成插件侧缩略副本，大图的预览与拖拽都读副本；没有副本的超限原图不再被交给原生拖放 —— 先按需补建副本，建不出来给中文提示而不是把几十 MB 原图塞进宿主剪贴板。
- **新增：通用设置的「导出设置 / 导入设置」** —— 导出包是一个 JSON（`plugin`/`schema`/`version`/`exportedAt`/`settings`/`skills`），**含 `store/skills/` 下全部技能文件正文**，换机时技能一起走。导入按「先全量校验、不合格零写入」：任一条目不合格就整包拒绝并在报告里逐项点名（坏路径、超 262,144 bytes、非 UTF-8、同一路径出现两次都会拒），未知设置键跳过不动本机配置。
- **新增：按 kind + 模型家族下载 GitHub 预设技能** —— 技能抽屉里条目没有技能文件时，可按「条目 kind + 模型家族」从公开镜像仓库拉家族级预设技能（`presets/skills/<kind>/<family>.md`，7 份随镜像发布：`image/krea2`、`image/qwen`、`image/minimax-h3`、`edit/qwen`、`edit/minimax-h3`、`video/minimax-h3`、`tts/index-tts`；未识别的 `blank` 族故意不提供）。其中 `image/qwen.md` 就是 Qwen-Image 官方的 T2I 提示词改写七步法（由 `qwen-image-t2i-prompt-rules.md` 替换而来，qwen 族文生图条目下载即用）。拉取走服务端代理：主机闸门（默认拒绝环回 / 链路本地 / 内网 / ULA 与元数据地址，只有环境变量 `DSH_COMFYUI_PRESET_ALLOW_HOSTS` 能放行）、抓取超时硬上限 15 s、不可用时按钮不亮而不是报错。
- **新增：多图输入工作流自动识别与打标** —— 第 5 张及以后的图片输入（`LoadImage` 第 5–8 个、以及 `Qwen3VLInpaintBatch` 这类批处理类）不再被静默丢掉：槽名补成 `image_5…8`，`comfy_inspect` 追加 `image_name5..8` 与多图说明，导入时按传入顺序重绑槽位（MiniMax / Qwen 主图恒为 `image_1`、MOSS 是 0 基），运行时按本次实际图片数插连线。
- **改进：图像编辑卡片上的「主图定尺寸」标记** —— 输出尺寸由主图决定的条目（`mainImageSized`）在卡片上显示该标记，避免用户对着一个改不了尺寸的条目调分辨率。
- **`comfy_edit` 接受 `image_name5..8`** —— 与上面那条配套：模型侧可以给到第 5–8 张输入图的占位符名。
- **修复：公开镜像缺需求④的客户端入口** —— `github-export/client/index.js` 此前落后开发侧，从 GitHub / npm 装的镜像因此缺 0.8.5 需求④（条目 tag 编辑）的客户端代码。本轮把镜像按开发侧字节全量对齐（`index.js`、`client/index.js`、`lib/**`、`tests/**`、`cards/`、`skills/`、`cordis.patch.yml`、`package.json`、`README.md`、本文件），`presets/` 只在镜像侧发布。
- **修复：全新克隆的公开仓库首跑 `verify-stream-safety` 会假红** —— 该套件拿插件的资产临时目录当「传进来的是目录」这一分支的夹具，开发侧那个目录早就存在，新克隆里第一次跑它拿到的是 404 而不是 400（第二次跑才「恰好」绿）。现在在断言前把该目录建出来，只动夹具、不动断言，两种布局下都是确定的 400。
- **文档：README 与实现事实对齐（同日修订）** —— 截图说明改为「默认按设定的抽卡数生成」；第 6 节改成 `comfy_inspect` 查过一次后 `comfy_generate` / `comfy_edit` / `comfy_outpaint` / `comfy_video` **四个工具一次性注册**（`comfy_tts_form` 要查询覆盖到 `tts` 才放出），不再写「只放出该类型的一个」；第 10 节补一句「可拿任意一份过往一采结果直接二采，原生 ComfyUI 只能对上一次结果起跑」；「给条目绑 skill」小节补 0.8.6 的 GitHub 预设技能下载入口。
- 已知行为（不是缺陷）：重开会话时，如果那一回合的作业项已被宿主持久记录淘汰，首帧 `/comfyui/jobs` 回填拿不到它们，那一回合会退回「本回合生成的 ComfyUI 产物」那一行的显示 —— 这是 0.3.0 就有的既有语义；导入包里的预设技能换源基址不会被回填（报告里标为「未回填 · 需重设」），导入后要在面板重设一次。
- 已知限制：`reasonCode` 未做 ⇒ 模型侧对服务端错误的分诊仍按中文措辞匹配；预设源的换源基址本身不做导入（见上条），换源只能靠面板设置或环境变量 `DSH_COMFYUI_PRESET_BASE`，白名单只能靠环境变量 `DSH_COMFYUI_PRESET_ALLOW_HOSTS`（导入包改不到）；抓取超时只包「连上之后」的预算，换源域名解析不计入那 15 s，解析慢会白等；设置导入与技能写入不做 realpath 收口：若 `store/skills/` 下已存在目录联接，导入可写到 store 之外（需已有该联接，属纵深加固，排在 0.8.7）。
- 离线基线（本轮收口实测，按 `tests/` 根目录现字节枚举）：**82 个可跑套件 = 77 个 `verify-*.mjs` + 5 个 fixture `.cjs`（`tests/` 根共 85 个文件，`probe-f2-entry-legacy.mjs` 不在闸门里），全部退出码 0、零失败**；**带数字打印的 79 套断言合计 13,453**（另有 3 套成功行不带数字：`verify-no-bare-style-props`、`verify-inspect-gate`、`verify-pick-no-tag` ⇒ 这是下界；本轮口径＝每套日志里最大那个数字行求和）。对照 0.8.5 的 75 套 / 12,524 条只能比套件数（只增不减），**断言口径不同不做同比**，别把它读成同比下降。本轮中途出现过、随后由 **t25** 收口的两处测试侧红灯（都不涉及功能）：① `tests/gallery_fixture_test.cjs` 报 `ReferenceError: assetDragGuardPropsOf is not defined` —— 该夹具 `eval` 客户端片段做渲染断言，R5 拖拽闸门的 `assetDragGuardPropsOf`（定义在 `client/index.js:5487`，调用于 :5508/:6467/:6585/:8424）没进它的打桩作用域清单，补桩后 331 checks 全过；② `tests/verify-tts-voice-autobind.mjs` 把 `lib/runtime.js` 那条 import 的**整串字面量**当字面钉（钉的是 `import { applyBindings, bypassResolutionSelector, findTtsSeedTarget, findTtsVoiceTarget…`），而 t16 按字母序往里插了 `applyMultiImageSlots`（现 `lib/runtime.js:11`）⇒ 子串不匹配而红；`findTtsVoiceTarget` 一直在导入表里、`tts-voice-autobind` 那一步一直在 `lib/runtime.js:3109`，**TTS 语音功能从未缺失**，改法是把它改成按名字判定（现 89 checks 全过）。版本与镜像对齐之后，另在公开镜像目录里单独跑 `verify-bundled-skill`、`verify-stream-safety`、`verify-settings-export-import`、`verify-skill-preset-import` 四套自证（确切断言数写在收口记录里）：依赖 `store/` 夹具的段落按设计打 `SKIP`（公开仓库故意不带用户数据），不假绿也不硬红。

## 0.8.5 — 2026-11-30

视频类任务的判决权交回用户；音画一体的视频二采现在能真正续上；ComfyUI 侧的中间产物默认不再留副本。

- **视频不自评、不擅自重跑**：`comfy_video` 的回执与工具描述不再引导模型抽帧看图或「不满意就再抽一次」，只报状态与产物，判决权交给用户（三处真源同步：工具描述、纪律段、`kind==="video"` 的回执散文段）。视频渲染以分钟计，模型自评既不可靠又白烧 GPU。
- **BUG1：一采不再崩 `NestedTensor`**：切点上只有「音画一体的痕迹」而无拆流节点时，形态守卫不再往一采图里注入 `SaveLatent`（核心 `SaveLatent` 拿到打包 AV latent 会报 `'NestedTensor' object has no attribute 'contiguous'`，`nodes.py:558`），并在回执里点名：这个切点上没有拆流节点可证已拆流、本轮二采 latent 不可用、一采照常出片。防白烧靠形态守卫，不靠把支路排到图尾——ComfyUI 0.46 的 `ux_friendly_pick_node` 会优先挑 `OUTPUT_NODE`，`SaveLatent` 本身就是 `OUTPUT_NODE`。
- **视频二采现在能拿下 latent：插件自己注入拆流节点**（用户在 minimax-h3 真机实测的方案）。先用 `/object_info` 探测核心 `LTXVSeparateAVLatent` + `LTXVConcatAVLatent` 是否都在（不解析版本号、不用 `/system_stats`，每次运行最多探测一次、结果缓存 60 秒）；都在就在切点注入拆流节点，两份 latent 分别存成 `<stem>.latent` 与 `<stem>.audio.latent`，二采两路 `LoadLatent` → `LTXVConcatAVLatent` 回接原槽，**不重跑一采**。探测不过关 / 缺类 ⇒ 退回上一条的保守降级，一采照常出图。
- **BUG2：ComfyUI 侧默认不留副本**：面板新增「ComfyUI 保存副本」复选框（默认不勾选）。不勾选时图像/音频交付节点整节点换成核心 `PreviewImage`/`PreviewAudio`（产物落 `ComfyUI/temp/dsh-comfyui/…`，0.46 在启动与关闭时都会清 temp），视频类 `VHS_VideoCombine` 强制 `save_output=false`；勾选才保留作者原本的交付节点与格式（落 `ComfyUI/output/dsh-comfyui/…`）。代价：图像 PNG 不带元数据、音频强制 FLAC 128k。latent 不受这个开关影响，始终落 `output/`（二采要读它）；插件不会删除 ComfyUI 侧任何文件。
- **用户向 README + 实机截图 + 新图标**：包内 README 改为面向用户的特性介绍与安装/配置说明；仓库 `docs/screenshots/` 放实机截图（工作流设置 / t2i 实机 / edit 实机 / 参数绑定 / 面板「通用」页 / TTS 音色清单与重抽矩阵 / 条目 tag 编辑，共 **7 张**），仓库根 `screenshots.json` 声明它们，新图标 `assets/icon.png`（官方 ComfyUI 标识 + 蓝色透视环）。
- **包名改成 scoped：`@mugencomic/dsh-comfyui`**（12-01，同版本号就地热修，不另起版本）。npm 上裸名 `dsh-comfyui` 已被第三方占用，所以从 0.8.5 起包名、profile 里 patch 行的 `name:`、面板 slot 的 `key`、以及客户端 bundle 自报的 `__ModuleLoader__` 模块 id **四处必须同源**（bundle id 那处先前漏改，会让插件加载时撞 `client-modules: duplicate factory registration for "dsh-comfyui"`，GUI 报 `web boot: 1 entry did not activate`）。产物文件名相应变成 **`mugencomic-dsh-comfyui-<version>.tgz`**；`id: comfyui`（profile 层的补丁 id）不变。
- **同一个 0.8.5 已发布到 npm：`@mugencomic/dsh-comfyui@0.8.5`**（`--access public`，npmmirror 已同步）⇒ 也可以直接 `npm i @mugencomic/dsh-comfyui`。**先前 11-30 上传的那份 GitHub Release 资产对 scoped 安装者是坏的，已替换**为修好的那份（`mugencomic-dsh-comfyui-0.8.5.tgz`，907,411 B / sha256 前缀 `f21d6cc7`）⇒ 装过旧资产的用户请重装一次（或直接换成 npm 安装）。npm 为 staged publishing 自动留的占位版 `0.0.0-stage` 已标 deprecated。
- 已知限制：能力探测结果有 60 秒缓存（窗口内若 ComfyUI 重启并换了类集可能误判，失败可重试）；探测只证「拆流类可用」，不证该切点的形态确为 AV。
- 测试基线：新增 `tests/verify-av-latent-channel.mjs`（145 条断言：探测五态真跑、注入档一采→二采 e2e、缺音频侧车点名、降级档 e2e、回执三写入方共存）与 `tests/verify-temp-sink-rewrite.mjs`（158 条断言）。全量离线基线 **75 套件（70 个 `verify-*.mjs` + 5 个 `*.cjs` fixture）/ 12,524 条断言 / 0 失败**，入口语法检查 24 个文件（`index.js` + `lib` 递归 22 + `client/index.js`）全部通过。

## 0.8.4 — 2026-11-30

远端 ComfyUI 的行为修复：没有传参数的媒体输入，连节点一起摘掉。

- **规则**：工作流里有 `image` / `image2…4` / `audio` / `video` 输入、而本次调用没给对应参数时，插件把那个加载节点的连线与节点本身一起从提交的图里删掉，不再把工作流里写死的默认文件名（作者机器 `ComfyUI/input/` 的相对路径）发给 ComfyUI。
- **为什么不是只断线**：ComfyUI 的 `/prompt` 会校验整张图里的每个节点，只要 `LoadImage` 还留在 prompt 里，它那个失效的文件名照样报 `Invalid image file`。0.8.2/0.8.3 只断下游连线，因此真机上仍会失败。
- 覆盖 `LoadImage` / `LoadImageMask` / `LoadImageBatch` / `LoadAudio` / `LoadAudioFile` / `VHS_LoadVideo` / `VHS_LoadVideoPath` / `LoadVideo`；判据是「这个槽有没有绑定占位符且本次真的给了参数」，与值是占位符还是字面文件名无关。空串、纯空白、`null` 都算没给。
- 顺手补一条已知限制：要固定使用某个输入文件，请绑成占位符每次传值（或把文件放进目标机的 `input/`）；插件不再替你沿用工作流里的默认文件名。
- 新增 `tests/verify-unsupplied-media-slots.mjs`（42 条断言：纯函数真值表 + 真机形态 `qwen-image-edit-4slot.json` 的 4 张预设图 + 接线自证）；全量离线基线 **71 套件 / 0 失败**。

## 0.8.3 — 2026-11-30

远端 ComfyUI 的可读性修复，不改图、不改工作流语义。

- **写死的 input/ 文件名会说人话**：工作流里若把 LoadImage（含 LoadImageMask/LoadImageBatch）或 VHS_LoadVideo 的输入写成作者机器上的文件名，而目标 ComfyUI 的 input/ 里没有它，ComfyUI 只回一句 Invalid image file: …。现在 /prompt 被拒时（HTTP 400 与「已入队但子图校验失败」两条路径）会点名 #节点 Class.input = 文件名，并给出三条出路：用工具传 image/image2…image4 由插件上传、把节点改成 {{image_name}} 占位符后重新导入、或把文件拷进那台机器的 ComfyUI/input/（换机器会再坏）。
- 只有**字面文件名**会被点名：{{…}} 占位符、空串、None 与非字符串一律跳过（这些是插件自己传的，不该误报）。
- 新增 `tests/verify-preset-input-hint.mjs`（25 条断言：识别真值表、两条失败路径的提示拼装、两条负控、源码接线）；`lib/runtime.js` 从 `lib/workflows.js` 引入 `presetImageInputs`。
- 版本钉同步到 0.8.3（`package.json`、`CARD_ART_ASSET_REV`、`__dshComfyDiag.version`、`tests/verify-bundled-skill.mjs`），README 安装包名同步。

## 0.8.2 — 2026-11-30

文档与分发包形态调整，无行为变更。

- **包内 README 换成用户手册**：插件详情页会渲染包内 `README.md`，之前装的是开发说明（66 KB，含测试与规范索引），所以设置面板被压在长文档下方。现在包内是约 9 KB 的用户手册（安装、首次配置、占位符、参数纪律、已知限制），开发说明移到仓库的 `docs/DEV-README.md`（不进包），完整手册在 `docs/GUIDE.md`。
- **`package.json` 描述缩短**：详情页标题下的那段描述原先是一整段中英长文，现改为一行中文；详细摘要仍在 `dshhub.summary`。
- **安装说明补两条**：装完需在插件管理里手动**启用**（默认关闭），以及"配置面板在说明文档下方"的提示。
- 版本钉同步到 0.8.2（`package.json`、`CARD_ART_ASSET_REV`、`__dshComfyDiag.version`、`tests/verify-bundled-skill.mjs`）。

## 0.8.1 — 2026-11-27

视频二采改「latent 通道 + 插件直跑」，并修掉新会话暴露的四个能力泄漏。

- **二采 latent 通道**：一采在最终输出之前自动挂保存支路（AV 图拆流成两路 `SaveLatent`，plain 图单路），二采工作流临时旁路整条一采链、从 `LoadLatent` 起跑 —— 不再依赖"找回同一种子重跑一采"，隔多少任务都能接上。
- **二采按钮直跑**：删掉"用「xxx」推进二采…"的对话话术，按钮直接 `POST /comfyui/video/stage2`，零对话回合；已是二采结果的视频不挂按钮，服务端同样 409。保存/删除会带上伴生 latent。
- **清单门**：`comfy_inspect` 之前，系统提示里不再出现工作流目录、技能路径、中文透传声明（按 agent 记账、fail-closed）；查询成功后清单在**下一轮**出现。
- **tags 不再参与选型**：省略 `workflow` 时恒选列表最上方 ★；标签只作展示。
- **条目级 mp/count 真正生效**：补上 `storedEntry` 丢失 `settings` 的缝，面板显示的 MP 与运行时一致。
- **中文透传改条目表权威**：`passthroughZh` 表存在就只看该表，不再被旧的 kind 级开关抬成 on。
- 新增 `tests/verify-preset-input-hint.mjs`（25 条断言：识别真值表、两条失败路径的提示拼装、两条负控、源码接线）；`lib/runtime.js` 从 `lib/workflows.js` 引入 `presetImageInputs`。

## 0.8.0 — 2026-11-27

**交付即生成"可拖显示副本"**，解决大图拖进输入框被宿主拒收的问题（在此之前 0.7.2–0.7.8 试过预缩、合成 `File`、剪贴板按钮等多条路）。

- 只有当图片超过宿主任一收图闸门（`maxImageBytes` 20 MiB / `maxImagePixels` 64e6 / `maxImageDimension` 8192）时，才用 ComfyUI 自己生成一份长边 ≤2048 且 ≤2,000,000 px 的 PNG 副本；未超限的图零额外开销。
- 副本与原图同级放在 `thumb/`，以 `.origin.json` 记归属；托盘卡片、灯箱、会话画廊、回合尾画廊、实时产物带**五处的显示与拖拽都走副本**，灯箱保持可拖，`另存为`/`在资源管理器中显示` 仍拿原图。
- 保存 = 原图 + 副本双份；删除 = 双删，单独删副本被拒；插件加载时清扫 tmp 并回收 sessions 侧孤儿副本。
- 旧超限资产由自动懒生成泵逐轮补齐（`POST /comfyui/assets/thumb-build`）。
- 新增 `tests/verify-preset-input-hint.mjs`（25 条断言：识别真值表、两条失败路径的提示拼装、两条负控、源码接线）；`lib/runtime.js` 从 `lib/workflows.js` 引入 `presetImageInputs`。

## 0.7.8 — 2026-11-29

- 图片拖拽**交还浏览器原生行为**（撤掉 0.7.3 起关闭原生拖拽的改动），视频/音频仍走插件合成路径。
- 大图新增「复制缩略图」按钮（写入剪贴板后在输入框 Ctrl+V）；该入口在 0.8.0 被源级缩略图取代。

## 0.7.7 — 2026-11-29

- 新增取证通道 `GET/POST /comfyui/client-report`（32 条环形缓冲），客户端在启动与每次拖动时上报 `name / type / size / shrunk`，用于定位"拖进去变成文件名芯片"的真实原因。

## 0.7.6 — 2026-11-29

- 合成 `File` 的类型改由**文件名扩展名**推导（`DRAG_MIME_BY_EXT` / `dragMimeOfName` / `dragFileType`），修掉 `fetch` 回来 `blob.type` 为空串导致宿主判成普通文件的问题。

## 0.7.5 — 2026-11-29

- 缩略图编码改 **jpeg 优先**（→ webp → png），适配只收窄类型表的会话端点。

## 0.7.4 — 2026-11-29

- `imageLimits` 六键透出（新增 `maxImagePixels` / `maxImageDimension` / `mediaTypes`），客户端按宿主类型表选择编码族。

## 0.7.3 — 2026-11-29

- 卡片/灯箱内的 `<img>/<video>/<audio>` 改为不可拖，只保留外层卡片作为拖动入口 —— 修掉"一次拖动进来两份文件（副本 + 原图）"。

## 0.7.2 — 2026-11-29

- 拖动前按宿主三闸门（字节/像素/单边）预判，超限图后台预缩（`eagerShrinkRef` 串行队列），拖动时命中副本则直接用、未命中则拦下并提示"正在压缩"。

## 0.7.1 — 2026-11-26

- **工具按 kind 动态可见**：默认只暴露 `comfy_inspect`，查询成功后**下一步**才放出对应生成工具（`comfy_tts_form` 需那次查询覆盖 tts）。
- 默认百万像素上限 2.5 → **4**；条目级设置窗口放宽到 0.5–16（`NODE_MP_MAX`）。
- 「改变提示词重抽」的预设话术改成**「帮我优化一下提示词后再次生成」**（旧串会让模型自己补 `count=1`）。
- 对话内联画廊补上二采按钮与视频首帧缩略图；资产托盘补滚动条、删除被占用文件时短退避重试（`503 file-in-use`）。

## 0.7.0 — 2026-11-26

- TTS 勾选卡回执不再附带「再次重抽 / 改变提示词重抽」按钮（可重抽白名单收敛到四个生成工具）。
- TTS 勾选卡结果保存后按钮置灰、文案改「已保存」。
- 资产托盘灯箱新增「在资源管理器中显示」（`POST /comfyui/assets/reveal`）。
- 参考图输入纪律写进系统提示与四个生成工具的说明：用户给的图片按绝对路径原样传，**不得先复制到工作区**。
- 崩溃加固：所有路由套统一边界（`guardRoute` / `guardedRegister`），流式响应统一走 `streamFileResponse`，文件被占用/客户端断开不再把宿主进程带崩。
- 系统提示段改用迟到注入（`ctx.inject(["systemPrompt"], …)`），五段提示首次真正注册。

## 0.6.x — 2026-11-24 / 11-25

- **0.6.6**：TTS 13 个数值旋钮不必先绑定也能生效（按输入名直注到本次运行的图副本，不回写条目默认值）。
- **0.6.5**：TTS 默认值四档阶梯、参数绑定表检视。
- **0.6.3**：`comfy_tts_form` 新增 `params`（13 键，越界/未知键 400 点名）。
- **0.6.2**：提示词改写链**总是旁路**（注入 `PrimitiveStringMultiline` 直连生成节点），未安装的 opaque 节点运行时剔除。
- **0.6.1**：`comfy_edit` 回执禁止同轮重试、禁止把产物复制/导出到会话目录。
- **0.6.0**：条目级中文透传勾选、条目级 mp/count、`基于主图尺寸` 徽章、提示词回溯绑定、预览节点不算交付。

## 0.5.0 — 2026-11-20

- 删除 `comfy_tts`，改为 `comfy_tts_form` 只读表单 + GUI 勾选卡（音色 × 重抽矩阵由插件提交）。

## 0.4.x — 2026-11-19 / 11-20

- **0.4.1**：资产托盘自动刷新、灯箱尺寸/比例记忆、卡片拖进输入框、回合尾画廊位置可切换。
- **0.4.0**：工作流面板改为玻璃卡片列表（拖拽上传、排序、抽屉式绑定、改动即存），新增 `comfy_inspect`。

## 0.3.0 — 2026-11-18

- 工作流注册表从 `cordis.patch.yml` 迁到插件包目录 `store/`（面板管理，升级不丢）；旧条目启动时一次性自动迁移。

## 0.2.x — 2026-11-18 / 11-19

- **0.2.1**：二采自动绑定一采步数与放大倍率、`latent保存` 徽章、视频分辨率显示。
- **0.2.0**：生视频工具与二采工作流（默认只跑一采）、资产托盘、输入框下方进度条。

## 0.1.x — 2026-11-17 / 11-18

- 首个可用版本：`comfy_generate` / `comfy_edit` / `comfy_outpaint`、占位符传参、按 kind 分页的设置面板、卡面图。
