<img src="icon.svg" width="72" height="72" align="right" alt="dsh-comfyui">

# dsh-comfyui

把本机 / 局域网的 **[ComfyUI](https://github.com/comfyanonymous/ComfyUI) 工作流接进 [DeepSeek Harness](https://github.com/deepseek-ai)**：你在 ComfyUI 里搭好的 **API 格式**工作流就是插件的"模型库"。在 DSH 对话框里说一句"画一张雨中的霓虹街景"，插件把工作流跑起来，图当场出现在对话里——进度条在输入框下面，托盘在右边，下一句"把右边那栋楼改成中式塔楼"接着改。

实机截图（左起：插件面板「工作流」页 / t2i 实机 / edit 实机；「通用」页、TTS 音色卡、tag 编辑等更多截图见下文对应小节）：

| 工作流设置：模型自动选型的优先级、默认分辨率与抽卡数 | t2i 实机：默认按设定的抽卡数生成，模型点评并给出可调整方向 | edit 实机：把刚出的图直接说"换成叮当猫"，进度条在输入框下方 |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/settings-workflows.png" width="380" alt="工作流设置面板"> | <img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/chat-text2img.png" width="380" alt="文生图实机"> | <img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/chat-image-edit.png" width="380" alt="图像编辑实机"> |

| 局部重绘实机：用户在卡片里自己画蒙版，模型负责提示词 | 扩图实机：调整外扩方案与目标画布后生成 |
| --- | --- |
| <img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/inpaint-editor.png" width="430" alt="局部重绘蒙版编辑预览"> | <img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/outpaint-editor.png" width="430" alt="扩图预览表"> |

## 你会得到什么

### 1. 导入即绑定，七类任务开箱即用

ComfyUI 里 **Save (API format)** 导出的 JSON 拖进插件面板对应页签，插件自动识别并绑定提示词 / 负向词 / 种子 / 步数 / cfg / denoise / 宽高 / 多参考图 / 扩图四边 / TTS 文本与音色 / 放大目标 / 缩放节点的放大参数（0.9.10 起：`ImageScale`、`ImageResizeKJv2`、`ImageResize+`、`Image Resize`、`LayerUtility: ImageScaleByAspectRatio V2`、`ImageScaleBy`、`ImageScaleToTotalPixels` 这七类缩放节点会被认出来，按**节点自己**的算法与模式名单开口：想换插值算法、想按长边或短边放大、想让宽高走占位符，都在绑定里改；`comfy_inspect` 与生成回执也会把「这张图里有哪些缩放节点、各自能绑什么、这次到底写不写值」讲清楚），本机没有的自定义节点不会挡住导入。当前覆盖 **文生图、图像编辑、局部重绘、扩图、高清放大、生视频、TTS** 七类；改绑定即时保存、即时生效。

局部重绘（`comfy_inpaint`）作为图像编辑的候选：由用户在卡片里自行编辑蒙版，大模型仍然提供提示词进行重绘。0.9.10 起蒙版编辑卡里多一个 **「精确描述」**：插件按蒙版范围裁出一小块（四边各多 20 像素）交给当前会话里看得懂图的模型，让它把提示词写得更贴那块要重绘的内容，再把蒙版原样铺回新的编辑区等你确认（不会自己提交）；宿主模型不支持看图时这条路会明说原因，而不是硬试一次。画布现在**右键拖拽**平移（画布上方有一行提示），**滚轮**只缩放画布、不再把对话内容一起卷走。

#### 高清放大（`comfy_upscale`）

把一张原图交给高清放大工作流，插件会按你设定的目标面积（2K–约 4K，默认 4K）换算成该工作流实际接受的分辨率口径，一次调用恒出一张。支持 SeedVR2 原生模板与 SeedVR2VideoUpscaler 等工作流，导入后自动绑定原图、种子与放大目标，面板「高清放大」页签可调整目标分辨率。

<img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/upscale-settings.png" width="620" alt="高清放大设置页：默认目标分辨率与已添加的高清放大工作流">

### 2. 产物按会话归档，ComfyUI 侧不再堆中间文件

插件会把工作流的交付节点改写成语义，产物经 ComfyUI 的 `/view` 取回归档：**归档恒在插件 bundle 自己的 `sessions/<会话>/<类型>`**——你在 DSH 里拿到的产物位置不因开关而变。ComfyUI 那边留不留副本，由面板的「**ComfyUI 保存副本**」开关决定（默认**不勾选**）：不勾选时中间物走 ComfyUI 的 `temp/` 目录（0.46 起随启停自动清空，插件自己不删 ComfyUI 侧的任何文件），勾选后 ComfyUI 才在 `output/dsh-comfyui/<类型>/` 留一份副本（保留作者原格式）。音频走 temp 时统一是 FLAC 128k；视频的中间 latent 不受开关影响，一律留在 `output/`（二采的 `LoadLatent` 要读它）。整条路径重定向仍可在 profile 配置里关（`rewriteSavePath: false`，那时产物留在 ComfyUI 自己的 `output/`，插件取不到）。旧版 ComfyUI（0.46 之前）不会自动清 temp，需要自己清理或勾选「ComfyUI 保存副本」。

### 3. 提示词由 DSH 接入的大模型写，不由工作流自带的改写链写

工作流作者接上的提示词增强管线（`TextGenerate` / `StringReplace` / `JsonExtractString` / `ComfySwitchNode` 这类节点）在提交前会被整条剪掉，插件把模型写的提示词直接接到生成节点上——好处是提示词由 DSH 这一侧的大模型负责，而它**看得见整个会话**：

- **上下文连续**：同一会话里你可以接着说"再暗一点""去掉右下角水印""换个竖构图、人物往左"，模型基于上一轮的产物改，不用你复述前情。
- **用户可参与连续优化**：产物不满意就直接说哪里不满意，改到满意为止；也可以让模型"优化一下提示词再抽一次"。
- **按工作流挂提示词 skill**：卡片抽屉里给某条工作流挂一个 markdown 技能文件，模型提交前先按它的风格与构图要求改写文本。随包附两份 TTS 文稿技能（`skills/index-tts-script-rewrite.md`、`skills/tts-audio-suite-inline-tags.md`），你可以随时换成别的作者的版本，也可以自己迭代——不同工作流挂不同 skill，互不干扰。
- **中文透传按条目开关**：勾了才把中文原文交给模型，没勾插件先翻译再提交，避免模型把中文提示词直接喂给只吃英文的 CLIP。

已经在工作流里把占位符写成 `{{prompt}}` 的条目算"作者已经自己接管"，插件照原样走，不再剪链。

### 4. 多种模型工作流自动管理，面板上自己排优先

插件按任务类型自动管理多条工作流（Qwen-Image / FLUX / Krea / Z-Image / Anima / MiniMax H3 / LTX-Video / MOSS / IndexTTS / SeedVR…），卡面按模型家族自动配图。面板按类型分页，卡片**拖拽（或 ↑↓）排序，最上面那条带 ★ 的就是默认**——你没点名用哪条时只跑它。可以给条目打标签（模型读得到，按任务语义点名条目，见下文「导出 / 增加工作流」），也可以让模型按名字点名某条工作流。

### 5. 重抽数与百万分辨率：全局 + 单条两级，人和模型都能介入

每类任务都有全局的**抽卡数**（1–8）与**默认百万像素**（0.5–4），单条工作流还能各自覆盖（分辨率上限跟着该工作流尺寸节点走，最高 16）。优先级是 **本次调用的显式参数 > 该工作流的条目设置 > 全局面板**。你在面板里设一次，或者直接在对话里说"这次出 4 张""按 2MP 跑"，两边都算数。生视频按秒计费、一次只出一段，所以没有抽卡数；扩图尺寸跟主图走，没有百万像素档；高清放大也**没有抽卡数**（一次恒出一张），而且它的「百万像素」是另一把尺——那是**放大完成后的目标面积**，档位从 2K（3.6864）到 16.777，缺省 4K（8.2944），跟上面 0.5–4 那把互不夹。

### 6. `comfy_inspect` 统一调度，平时不注册一堆工具

常态下 DSH 只挂一个 `comfy_inspect`。它查过一次后，生成工具会在**下一轮**一次性放出：`comfy_generate` / `comfy_edit` / `comfy_inpaint` / `comfy_outpaint` / `comfy_video` / `comfy_upscale` 六个一起注册（TTS 表单 `comfy_tts_form` 要查询覆盖到 `tts` 才放出）；工作流目录、技能路径、中文透传状态也是查询成功后的**下一轮**才进上下文。一次性注册这几个工具没有问题，也不会常驻占用——也就是说：你在 DSH 里做别的会话任务（写代码、查资料）时，这套工作流清单不会白占上下文，也不会干扰其它工具。

### 7. TTS：先试听，再抽卡矩阵

对 **TTS-Audio-Suite**（以及 IndexTTS 类）工作流说一句 TTS 需求，插件把工作流里**已有的克隆声音样本**列成一张勾选卡：可按语种、性别筛选，每行都有「试听」按钮，**任务启动前就能听到那个音色长什么样**。勾中的音色 × 重抽次数 = 一张矩阵，插件逐行直跑，一次拿到多份结果横着对比，挑出最贴合你这段任务的那支声音——不用一个音色一轮对话地试。（模型侧走的是 TTS 表单工具 `comfy_tts_form`：语种、音色、情绪、分段与采样参数由它按你的话填成表单，你只管在勾选卡上挑。）

实机：说一句「生成一段语音：我要擦皮鞋」，插件列出该工作流里 35 个音色样本（已按语种筛剩 2/12），勾两支、重抽次数填 2 ⇒ 2×2 矩阵逐行直跑，卡片下方直接排队出结果：

<img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/tts-voice-matrix.png" width="620" alt="TTS 音色清单：语种筛选、每行试听、重抽次数矩阵">

### 8. DSH 原生 UI 注入：进度条在客户端里，结果在对话框里

ComfyUI 的任务进度（队列 / 采样步数 / 解码）以进度条形式显示在 DSH 客户端里，位置可选：输入框下方（默认）/ 上方 / 侧边栏。生成好的图、视频、音频当场出现在对话里，画廊可以紧贴进度条，也可以放进对话框——体验接近 LibAI 那类网页对话框，不用切回 ComfyUI 网页看结果。

### 9. 便利的资产托盘：结果拖回对话框继续下指令

右侧「ComfyUI 资产」列出本会话与全部产物，支持类型筛选、灯箱放大、保存到会话 / 另存为 / 删除 / 在资源管理器中显示。**把卡片直接拖回输入框**，就能接着下"把这张改成赛博朋克风""让这个人动起来""扩到 16:9"这类后续编辑或生视频指令。超过宿主收图闸门的大图会自动生成可拖的缩图副本：**显示与拖拽走副本，另存为 / 定位仍拿原图**。卡片上还有「再次重抽」（按上一轮参数直跑，不经模型）和「改变提示词重抽」。

### 10. 二采工作流自动识别、自动调度

插件认出"一采 → 二采"结构的视频工作流：一采会自动把潜空间存下来（AV 图拆两路 latent），二采直接从 `LoadLatent` 起跑，不再重跑一遍一采。**一采结果先给你预览**——你在哪一张卡片上点「二采」，就用哪份结果去做高清二采；这一步由插件直跑，不占对话回合，已经是二采结果的卡片不再挂这个按钮。

它比原生的二采工作流好在**可以回溯**：插件能拿**任意一份过往的一采结果**直接做二采（点哪张卡片就用哪份 latent），而原生 ComfyUI 的二采只能对**上一次**结果起跑——往前回溯哪怕种子还留着，也只能按记录重新采样一遍，等不到那份现成的潜空间。

---

## 安装

### 环境要求

| 依赖 | 版本 / 说明 |
|---|---|
| DeepSeek Harness | `>=0.2.0-rc.1 <0.4.0-0`（桌面版即可；本机实测宿主 `0.3.0-rc.2`） |
| Node.js | `>=20`（宿主自带运行时也可以） |
| ComfyUI | 本机或局域网可访问，默认 `http://127.0.0.1:8188` |

插件零图像依赖：缩放、缩略图都借 ComfyUI 自己的节点完成，不需要额外装 Python 包。

### 步骤

1. 到本仓库的 [Releases](https://github.com/mugencomic/dsh-comfyui/releases/tag/v1.0.3) 下载 **`mugencomic-dsh-comfyui-1.0.3.tgz`**（已含运行时文件与卡面图，无需 `npm install`）。**当前最新发布版是 `v1.0.3`（2026-12-31 发版）**：GitHub Release 与 tag `v1.0.3` 都已上线，npm 上也有同一版（`@mugencomic/dsh-comfyui@1.0.3`），装哪一边拿到的都是同一个包（本版包含局部重绘精准描述补充、局部重绘百万像素、节点一键检测、图片对比区与蒙版表对比按钮、「允许大模型读取生成图片」开关、托盘非图片不再误报失败、缺节点工作流识别与蒙版预览恢复，见 `CHANGELOG.md` 的 1.0.3 段；已知边界见该段）。要装上一版，用 [v1.0.2](https://github.com/mugencomic/dsh-comfyui/releases/tag/v1.0.2) 的 **`mugencomic-dsh-comfyui-1.0.2.tgz`**（**`v1.0.2` 已于 2026-12-31 发版**）。要装更早的版本，用 [v1.0.1](https://github.com/mugencomic/dsh-comfyui/releases/tag/v1.0.1) 的 **`mugencomic-dsh-comfyui-1.0.1.tgz`**（**`v1.0.1` 已于 2026-12-29 发版**）。要装更早的版本，用 [v1.0.0](https://github.com/mugencomic/dsh-comfyui/releases/tag/v1.0.0) 的 `mugencomic-dsh-comfyui-1.0.0.tgz`；再早用 [v0.9.10](https://github.com/mugencomic/dsh-comfyui/releases/tag/v0.9.10) 的 `mugencomic-dsh-comfyui-0.9.10.tgz`。
2. DSH GUI → **Settings → Plugins → Install from package**，选择该 tgz。
3. 在插件管理里把 **ComfyUI 工作流**（bundle `@mugencomic/dsh-comfyui`）**启用**（默认装完是关闭的），然后**刷新 GUI 页面**。

> 插件详情页会先渲染本说明文档，**配置面板在文档下方**，往下滚即可；也可以用搜索直接跳到「ComfyUI 工作流」。

源码方式（开发用）：把仓库放到任意目录，在 DSH profile 的 `node_modules/@mugencomic/dsh-comfyui` 上做 `link:` 挂载并执行一次 `pnpm install`（依赖均为已 vendor 的 `@deepseek-ai/*`）。改宿主侧需要重启 / 重载插件，改 `client/index.js` 只需刷新页面。

> **v1.0.3 已发版**（2026-12-31）：GitHub Releases 与 npm 上都有 1.0.3，它是当前**最新发布版**，也是上面第 1 步给的**可安装包**。本版包含 1.0.3 的七项体验需求与 1.0.2 的两条遗留待办——局部重绘的「精准描述补充」输入框 + 整图缩略一起送模型、局部重绘采样百万像素（全局 + 分工作流）、一键检测 Goohai / LayerStyle / KJNodes 缺哪些节点并给出可复制的安装指令、对话里的图片对比区（`compare_image_present`）与蒙版表里的「对比」按钮、「允许大模型读取生成图片」开关、资产托盘里非图片不再显示成红色失败、上传/导入的缺节点工作流也能识别换链、蒙版预览小图刷新后不再丢。逐条契约见 `docs/1.0.3-recon.md`，收口台账见 `HANDOFF-comfyui-plugin.md` 的 1.0.3 段；对外文案见 `CHANGELOG-user.md` 的 1.0.3 段（换链与链标签仍标注为**开发中功能**）。
>
> **v1.0.2 已发版**（2026-12-31）：GitHub Releases 与 npm 上都有 1.0.2。1.0.2 的更新内容见 `CHANGELOG.md` 的 1.0.2 段（换链与链标签标注为**开发中功能**），使用手册见 `docs/GUIDE.md`。
>
> **v1.0.1 已发版**（2026-12-29）：GitHub Releases 与 npm 上都有 1.0.1，六条体验需求见 `CHANGELOG.md` 的 1.0.1 段。
>
> **v1.0.0 已发版**（2026-12-28：dev 发布提交 `bb2b1e7` + 轻量 tag `v1.0.0` + GitHub Release + npm `@mugencomic/dsh-comfyui@1.0.0`）：如需回退，用 [v1.0.0](https://github.com/mugencomic/dsh-comfyui/releases/tag/v1.0.0) 的 **`mugencomic-dsh-comfyui-1.0.0.tgz`**。

### 首次配置

设置里搜索「ComfyUI 工作流」。这一页对应插件面板的两个层级：

#### 通用选项（面板「通用」页）

- **连接地址**：ComfyUI 的地址，本机默认 `http://127.0.0.1:8188`，局域网填内网 IP（`baseUrl`）。
- **进度条位置**：输入框下方 / 上方 / 侧边栏（`progressPosition`）。
- **回合尾画廊位置**：紧贴进度条 / 放进对话框（`galleryPosition`）。
- **ComfyUI 保存副本**：默认不勾选（temp 模式，见上文第 2 条）；勾选后 ComfyUI 才在 `output/dsh-comfyui/<类型>/` 留一份作者原格式副本（`saveCopies`）。

面板「通用」页实机（连接地址与生效地址、进度条位置、回合尾画廊位置、「ComfyUI 保存副本」默认不勾）：

<img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/settings-general.png" width="620" alt="ComfyUI 设置面板通用页">

#### 每个工作流分页

- **调用顺序**：拖拽（或 ↑↓）排序，最上面带 ★ 的就是默认条目；还能给条目打标签、挂技能（见下文「导出 / 增加工作流」）。
- **百万像素上限**：未指定尺寸时的默认分辨率，全局滑杆 0.5–4，单条工作流可覆盖（上限 16）。
- **重抽数**：该类型一次抽几张（1–8；生视频按时长计、一次一段，没有抽卡数；高清放大恒出一张，也没有这一项）。
- **高清放大目标分辨率**：只有「高清放大」页签有这一项，且它跟上一行不是同一把尺——那是**放大完成后的目标面积**，滑杆 3.6864（2K）–16.777（约 4096×4096），缺省 8.2944（4K），旁边有 2K / 4K / 4096² 三枚档位按钮，单条工作流可覆盖。

> 注意：DSH 设置页里这一页的选项名与说明是插件在 profile 侧声明的**英文**（宿主按声明原文显示），插件自己的设置面板（对话页里的抽屉）才是中文。

工作流条目存在插件目录 `store/`（升级不丢），不随聊天会话同步；请不要手改 `settings.json` 里的工作流。

## 导出 / 增加工作流

1. 在 ComfyUI 里搭好图 → **Save (API format)** 导出 JSON（不是普通导出）。
2. 把 JSON 拖进插件面板对应类型页签。插件导入时**自动识别并绑定**提示词 / 负向词 / 种子 / 步数 / cfg / 宽高 / 多参考图 / 扩图四边 / TTS 文本与音色等输入——你只需保证图是 API 格式，不需要先写占位符。

> 高级用户可在 JSON 里用 `{{...}}` 占位符手工指定绑定（如 `"{{seed}}"`、`"{{width}}"`、`"{{image_name}}"`；数值框打不出花括号就先导出再手改，或用 `INTConstant` 中转）。未填充的占位符会让调用**直接报错并点名该传什么**，不会把 `{{...}}` 原样发给 ComfyUI。

> 高清放大工作流直接在面板「高清放大」页签上传导入（例如 ComfyUI 原生的 SeedVR2 模板，或社区节点 `SeedVR2VideoUpscaler` 工作流）；导入时插件自动绑上参考图、种子与放大目标（前者绑每边倍率、后者绑目标短边），目标值由面板档位或对话里的分辨率说法决定。若 ComfyUI 侧缺模型或自定义节点，按它报错里点名的名字补齐即可。

导入后插件认出的绑定长这样（实机：一条 98 节点的工作流，提示词 / 种子 / 步数 / 宽高 / 二采大倍率都自动落位，不满意可以手改）：

<img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/workflow-bindings.png" width="400" alt="参数绑定与工作流参数设置">

**给条目打 tag**：tag 是给模型读的元数据——模型按任务语义判断后**显式点名**条目，不做字符串自动匹配（这条纪律写在 `comfy_inspect` 的说明里）。比如给 qwen2.1 打上「透明通道」，模型接到「要透明背景 / 带 alpha 的素材」这类任务时就会优先选它。

条目卡上的 tag 编辑实机（卡片下方那行就是 tag 输入，回车添加、逗号也可分隔；已打的 tag 带 × 可摘）：

<img src="https://raw.githubusercontent.com/mugencomic/dsh-comfyui/main/docs/screenshots/entry-tags.png" width="300" alt="条目卡上的 tag 编辑">

**给条目绑 skill**：卡片抽屉里给某条工作流挂一个 markdown 技能文件，模型提交前先按它的规范写提示词；不同工作流挂不同 skill 互不干扰，你可以换别的作者的版本，也可以自己迭代。例如 qwen2.1 的 skill 规范了透明通道开场句——透明背景 / 抠图 / 带 alpha 素材（图标、贴纸、按钮、组件、游戏资产）时以 `这是一张带透明通道的图片，扁平矢量风格的圆角方形应用图标，主体是一只⟨…⟩，背景完全透明（alpha 通道），无任何底板或环境。` 起头，英文等价 `This is a transparent-background image with an alpha channel, …`——模型接到这类指令就会用正确的提示词，从而真的生成带透明通道的图。

**0.8.6 起还能直接下载插件预设的技能**：条目没挂技能时，抽屉会按「kind + 模型家族」去插件预设库里探一下（例如 qwen 家族有 Qwen-Image 的提示词改写规范）——有就亮起「**从 GitHub 下载预设技能（family）**」按钮，点一下即下载并绑到条目上，效果与手工上传一份技能文件完全等效；没探到就把按钮置灰并说明原因。预设在服务端代理抓取（带主机闸门与 15 秒上限），客户端不直连 GitHub。

## 排障

- **路由 404 / 面板空白**：确认 bundle 已启用并刷新页面；Web 端口以 GUI 地址为准（每次重启会变）。
- **生成失败**：先看错误原文；提示 `still has unfilled placeholders` 就补参数或删掉占位符。
- **大图拖不进输入框**：看卡片是否带 `缩图` 徽标；没有徽标说明宿主类型表不含 `image/png`，可「另存为」后手动附图。
- **系统代理**：把 ComfyUI 地址加进 no-proxy 名单（`127.0.0.1` 与本机局域网 IP）。

## 待办

- **资产托盘姿势库**：用户可发图生成姿势骨骼 JSON，可编辑生成的骨骼 JSON，也可把姿势库里的姿势直接拖进对话框，让模型调用姿势参考工作流出图。

## 版本与文档

- 逐版记录：[CHANGELOG.md](CHANGELOG.md)
- 完整使用手册（含目录结构、TTS 可调旋钮、逐条限制）：[docs/GUIDE.md](https://github.com/mugencomic/dsh-comfyui/blob/main/docs/GUIDE.md)
- 开发 / 发版交接：[docs/DEV-README.md](https://github.com/mugencomic/dsh-comfyui/blob/main/docs/DEV-README.md)

## 致谢

工作流节点生态来自 [ComfyUI](https://github.com/comfyanonymous/ComfyUI) 与各模型作者；卡面图按模型家族整理，随包以 `cards/*.webp` 附带。
