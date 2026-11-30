# Changelog

本文件记录 dsh-comfyui 的对外变化。每个版本的安装包（`dsh-comfyui-<version>.tgz`）与源码一一对应；版本号同时钉在三处（`package.json`、客户端 `CARD_ART_ASSET_REV`、`__dshComfyDiag.version`），可从 GUI 控制台 `__dshComfyDiag.version` 反查当前加载的是哪一版。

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
