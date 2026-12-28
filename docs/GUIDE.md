<img src="icon.svg" width="72" height="72" align="right" alt="dsh-comfyui">

# dsh-comfyui

把本机 / 局域网的 **[ComfyUI](https://github.com/comfyanonymous/ComfyUI) 工作流接进 [DeepSeek Harness](https://github.com/deepseek-ai)**：模型可以按需生图、编辑、扩图、生视频、做语音，产物直接进聊天的画廊与右侧资产托盘，工作流在插件面板里拖拽上传、自动识别参数、排序打标签。

> 一句话定位：**你在 ComfyUI 里搭好的 API 工作流就是插件的"模型库"**——插件负责把提示词/尺寸/种子/参考图这些参数塞进去、把产物拿回来、把进度显示在输入框下面。

---

## 目录

- [功能总览](#功能总览)
- [环境要求](#环境要求)
- [安装](#安装)
- [首次配置](#首次配置)
- [接入你自己的工作流](#接入你自己的工作流)
- [工具与参数](#工具与参数)
- [画廊、资产托盘与缩略图](#画廊资产托盘与缩略图)
- [TTS 勾选卡](#tts-勾选卡)
- [视频与二采](#视频与二采)
- [目录结构](#目录结构)
- [已知限制](#已知限制)
- [版本摘要](#版本摘要)
- [排障](#排障)

---

## 功能总览

### 模型侧工具

| 工具 | 作用 | kind |
|---|---|---|
| `comfy_generate` | 文生图 | `image` |
| `comfy_edit` | 图像编辑（支持 `image`～`image4` 多参考） | `edit` |
| `comfy_outpaint` | 扩图（左/右/上/下像素） | `outpaint` |
| `comfy_video` | 生视频（参考图/视频/音频，支持二采） | `video` |
| `comfy_tts_form` | 只读：取音色名单与默认值，GUI 渲染勾选卡 | `tts` |
| `comfy_inspect` | 只读：列出该 kind 的条目、槽位、默认值、技能路径 | 任意 |

`comfy_inspect` 同时是**能力清单的入口**：0.8.1 起，未查询之前系统提示里没有任何工作流名、技能路径、中文透传状态；查询成功后，清单在模型**下一轮**上下文里出现，与工具清单的时序规则一致。0.7.1 起工具本身也是"查过才可见"：默认只暴露 `comfy_inspect`，查过一次才放出对应 kind 的生成工具。

### 工作流接入

- **面板上传**：把 ComfyUI「保存 (API 格式)」导出的 JSON 拖进面板，或点上传选文件；条目名取文件名，非法字符自动清洗、重名自动加 `-2`。
- **自动绑定**：启发式识别 prompt / negative / seed（含采样器 seed 联动）/ steps / cfg / denoise / 宽高（含 `INTConstant` 按标题「宽/高/步数」识别）/ 多 `LoadImage` 按标题数字序映射 `image_name…image_name4` / TTS text·voice / 扩图四边。**已连线的输入不会被抢绑**，并支持"提示词回溯"（当 `prompt` 被连到 `PrimitiveStringMultiline` 这类字符串源节点时，沿连线一跳把它的值绑成 `{{prompt}}`）。
- **草稿改即存**：抽屉里改绑定，280 ms 防抖保存，没有保存按钮；已绑定变量置顶、可一键解绑。
- **每条目独立设置**：勾选"为该工作流单独设置"后，`mp`（0.5–16）与 `count`（1–8）独立生效，优先级 **工具显式参数 > 条目设置 > 全局面板**。
- **排序即优先级**：列表最上方那条是 ★，模型省略 `workflow` 时**只跑它**。
- **标签与技能**：每个条目可写 tags（0.8.1 起**只作展示，不参与自动选型**）和挂一份 `skill.md`（提示词技能，查询结果里给出绝对路径，模型会先读它）。
- **徽章**：`基于主图尺寸`（输出尺寸由输入图决定，指定尺寸无效）、`二采`（两段式视频）、`latent保存`（潜空间通道可用）。

### 画廊与资产

- 输入框下方 **ComfyUI 进度条**（SSE 实时：排队/上传/生成 xx%/完成/失败）。
- 产物画廊：默认紧贴进度条横向排布，也可切到"放进对话框"的回合尾宽格布局。
- 右侧 **ComfyUI 资产** 托盘：会话/全部切换、图片/音频/视频筛选、灯箱尺寸与比例可调（记忆在 localStorage）、新产物自动刷新、卡片可直接拖进输入框、保存到会话 / 另存为 / 删除、`在资源管理器中显示`。
- **大图缩略图（0.8.0）**：交付时若某张图超过宿主的收图闸门（20 MiB / 64e6 px / 8192 px），插件用 ComfyUI 自己生成一份长边 ≤2048 的 PNG 显示副本放在原图同级 `thumb/`；托盘卡片、灯箱、各画廊的**显示与拖拽都走副本**，`另存为`/`在资源管理器中显示`仍拿原图，保存时原图与副本一起进会话目录。没超限的图一个字节都不多走。

### 视频二采（0.8.1）

- 一采阶段在最终输出前**自动挂保存支路**把潜空间存下来（AV 图拆流成两路 `SaveLatent`），二采工作流**临时旁路整条一采链、从 `LoadLatent` 起跑**——不再靠"找回同一种子重跑一采"，隔多久、隔多少任务都能接上。
- 资产卡片上的「二采」按钮由**插件自己执行**（`POST /comfyui/video/stage2`），**零对话回合**；已是二采结果的视频不挂按钮。
- 保存 / 删除一采视频会**带上伴生 latent**；归档没承诺过 latent 时合法降级并提示，承诺了却找不到文件则明确 422 报错，不静默重跑。

### 稳定性

- 所有 HTTP 路由都套统一的边界（`guardRoute` / `guardedRegister`），流式响应统一走 `streamFileResponse`：文件被占用、客户端中途断开、ComfyUI 崩了都只回 503/404，**不会把整个宿主进程带崩**。
- Windows 上删除被预览占用的文件会短退避重试，仍失败回 `503 file-in-use` 并给中文提示。

---

## 环境要求

| 依赖 | 版本 / 说明 |
|---|---|
| DeepSeek Harness | `>=0.2.0-rc.1 <0.3.0-0`（桌面版即可） |
| Node.js | `>=20`（宿主自带运行时也可以） |
| ComfyUI | 本机或局域网可访问，默认 `http://127.0.0.1:8188` |

插件零图像依赖：缩放/缩略图都借 ComfyUI 自己的节点完成，不需要 `sharp` 之类原生模块。

---

## 安装

### 方式 A：装包（推荐）

1. 从本仓库的 [Releases](https://github.com/mugencomic/dsh-comfyui/releases) 下载最新的 **`mugencomic-dsh-comfyui-<版本>.tgz`**（已含运行时文件与卡片图，不需要额外 `npm install`）。
2. DSH GUI → **Settings → Plugins → Install from package**，选择这个 tgz。
3. 在插件管理里把 **ComfyUI 工作流**（bundle `@mugencomic/dsh-comfyui`）打开。
4. 确认 ComfyUI 在跑，然后**刷新 GUI 页面**（客户端组件在页面加载时挂载）。

### 方式 B：源码目录（开发）

把本仓库放到任意目录，在 DSH profile 的 `node_modules/@mugencomic/dsh-comfyui` 上做 `link:` 挂载，然后在插件包目录执行一次 `pnpm install`（依赖见 `package.json`，均为已 vendor 的 `@deepseek-ai/*` 包）。改完 `index.js` / `lib/**` 需要重启宿主或重载插件；改 `client/index.js` 后刷新页面即可。

---

## 首次配置

设置里搜索「ComfyUI 工作流」，常用项：

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8188` | ComfyUI 地址，局域网填内网 IP |
| `imageTimeoutMin` | `15`（分钟） | 图片 / 编辑 / 语音类一发作业的等待上限，到点自动 `/interrupt`（0.9.5 #20 起按类分档，口径见下面那段） |
| `videoTimeoutMin` | `45`（分钟） | 生视频一发作业的等待上限（0.9.5 #13：本机实测一采 15 秒竖版 ≈ 14 分钟，两段式要付两次这个钟） |
| `progressPosition` | `below` | 进度条位置：输入框下方 / 上方 / 侧边栏 |
| `galleryPosition` | `strip` | 画廊位置：紧贴进度条 / 放进对话框 |
| `saveCopies`（面板「ComfyUI 保存副本」） | 不勾选 | ComfyUI 是否在自己的 `output` 留副本，详见下文「产物落点与「ComfyUI 保存副本」」 |
| `imageMp` / `editMp` / `videoMp` | `1` / `1` / `0.5` | 未指定尺寸时的默认百万像素（全局滑杆 0.5–4） |
| `imageCount` / `editCount` / `outpaintCount` / `ttsCount` | `1` | 该 kind 的抽卡数（1–8）。**局部重绘（inpaint）不吃这四档**：插件侧恒 1 张（`INPAINT_DRAW_COUNT`，0.9.7 真机反馈 ⑤），条目级张数也不放行；只有这次提交显式带的 `count` 改得动它，而局部重绘那条带是 1–4，不是 1–8 |
| `videoDuration` | `5` | 生视频默认时长（5–15 秒） |
| `imageSizeMode` / `editSizeMode` | `auto` | 设为 `ask` 时，未给尺寸先反问用户 |

`imageTimeoutMin` / `videoTimeoutMin` 的口径是**一发一次计时**：一次提交工作流 + 等它跑完算一发，队列等待和生成时间合在这发里。0.9.5 #20 起按类分两档——图片档默认 15 分钟（900000 ms，沿用 0.9.4 的那个数），视频档默认 45 分钟（2700000 ms）。所以两段式视频两段各算一发（最坏 2 × 45 分钟），面板/工具把抽数设成 N 就是 N 发顺序提交（每发各自起表，吃的只是同一个**默认值**；不是整次调用共用一个 15 分钟预算），而一次提交里图自己批量产的多张共用那一发的计时。

两档都能改，且改完**下一次提交就生效**（不用重启、不用改配置文件）：一处在插件的 ComfyUI 设置卡，另一处在 **DSH 的「通用设置」页**（0.9.5 #20 新加的两行，图片档 / 视频档各一行）。图片档可填 1–240 分钟，视频档 1–600 分钟；数值本身只有一个真源（`lib/settings.js` 的档位与默认值，分钟换算成毫秒也只在那一处），运行侧读的就是你存的这份。

到点上会发生什么也变了（0.9.5 #9 / #10）：主窗口耗尽后插件**不立刻撒手**，而是按同一个 promptId 再观察一段尾窗（图片档 5 分钟、视频档 15 分钟起，地板 300000 ms），尾窗里渲染完就照常交付成片；连尾窗也用尽才落 `error`，而那句错误现在是一份**回执**——里面写着这一发的 `promptId`、ComfyUI 地址、以及服务端保存目录（`ComfyUI/temp|output/dsh-comfyui/<类型>/`），拿着它可以确认「还在跑」而不是「已经失败」。超时不等于作业被停止：这条路上插件只发带 `prompt_id` 的定向 `/interrupt`（0.9.5 #11），不是你重投一次的借口。

> 老配置里若显式写过 `timeoutMs`（profile 的 `cordis.patch.yml`，或旧包 `settings.json` 里带过来的那行），它在 0.9.5 起算 **LEGACY 显式覆盖**：那个数会**同时压住两档**（实测带 `"timeoutMs": 45000` 的旧备份会让视频档的 45 分钟整个失效）。0.9.5 已把仓根 `cordis.patch.yml` 里那行删掉；如果你从旧备份导入过，请在数据目录的 `settings.json` 里删掉 `timeoutMs` 那行。注意面板与通用设置页**只能填正整数、发不出「清除」所需的 null**，所以 UI 里目前没有撤销这个覆盖的入口（已登记 0.9.6）。

面板还会按 kind 分页展示工作流卡片，支持拖拽排序、上传、标签、技能、条目级 mp/count、中文透传勾选。所有面板改动**即时生效**，不需要改配置文件或重载插件。

> 数值类覆盖写在**数据目录**的 `settings.json` 里（0.9.5 #19 起不再在插件包目录），优先级高于 `cordis.patch.yml`。数据目录默认是 `<DSH home>/plugin-data/@mugencomic/dsh-comfyui`（本机一般是 `C:\Users\<你>\.dsh\plugin-data\@mugencomic\dsh-comfyui`）；工作流台账 `store/` 也在那儿，所以升级插件（宿主整目录替换包）不再冲掉你的条目与设置。**不要手工往 `store/` 里塞工作流**，工作流统一走面板的「工作流」页签。

### 产物落点与「ComfyUI 保存副本」

面板（ComfyUI 设置 → 通用）的「**ComfyUI 保存副本**」复选框决定 ComfyUI 侧留不留中间副本；两种模式下你在 DSH 里拿到的产物都在插件的会话归档（bundle 的 `sessions/<会话>/<类型>`），位置不变：

| 模式 | ComfyUI 侧落点 | 说明 |
|---|---|---|
| 不勾选（默认） | `ComfyUI/temp/dsh-comfyui/<类型>/…` | 图像交付节点改写成核心 `PreviewImage`、音频改写成核心 `PreviewAudio`、视频 `VHS_VideoCombine` 置 `save_output=false`——ComfyUI 不再往自己的 `output/` 写中间物；0.46 起 temp 随 ComfyUI 启停清空，插件自己不删 ComfyUI 侧的任何文件 |
| 勾选 | `ComfyUI/output/dsh-comfyui/<类型>/<文件名>` | 保留作者原交付节点与原格式（TTS 仍走 `SaveAudioAdvanced`），只把 `filename_prefix` 改写成 `dsh-comfyui/<类型>/<文件名>` |

代价与例外：**音频走 temp 时一律是 FLAC 128k**（核心 `PreviewAudio` 的固定输出，作者原格式只在勾选副本时保留）；**latent（`.latent` / `.audio.latent`）不受开关影响，一律留在 `output/`**——二采的 `LoadLatent` 要读它。旧版 ComfyUI（0.46 之前）不会自动清 temp，见[已知限制](#已知限制)。

---

## 接入你自己的工作流

1. 在 ComfyUI 里搭好图，用 **Save (API format)** 导出 JSON（不是普通导出）。
2. 在 JSON 里放 `{{占位符}}`：
   - 整个值就是 `"{{width}}"` → 注入**带类型的值**（数字参数直接变 JSON 数字）；
   - 字符串里含 `"{{seed}}"` → 按文本拼接。
   - 数值框在 ComfyUI UI 里打不出 `{{...}}`，先导出再手改，或用 `INTConstant` 中转。
3. 把 JSON 拖进插件面板对应 kind 页签。未填充的占位符会让调用**直接报错并点名该传什么**，不会把 `{{...}}` 发给 ComfyUI。

| 占位符 | 来源 |
|---|---|
| `{{prompt}}` / `{{negative}}` | 工具参数 |
| `{{seed}}` | 未指定时随机 |
| `{{width}}` `{{height}}` | `size`，如 `"1024x768"` |
| `{{steps}}` `{{cfg}}` / `{{denoise}}` | 同名参数（`denoise` 用于 edit；**局部重绘的降噪**从 1.0.0 起走蒙版卡里的滑条 → `/run`，它**不是** `comfy_inpaint` 的工具参数） |
| `{{left}} {{right}} {{top}} {{bottom}}` | 扩图四边像素 |
| `{{text}}` `{{voice}}` | TTS 文本与音色 |
| `{{image_name}}` `{{image_subfolder}}` | 参考图（本地路径会先 `POST /upload/image` 上传） |
| `{{image_name2}}`…`{{image_name4}}` | 多参考编辑 |
| `{{video_name_1}}`… / `{{audio_name_1}}`… | 视频参考槽 |

导入时有两条自动规则值得知道：

- **网络结构影响选型**：输出尺寸由输入图决定的条目会带 `基于主图尺寸` 徽章，模型在你明确要尺寸时不会选它。
- **中文透传是条目级开关**：面板上勾了才会把中文提示词直传模型（关闭时插件会先翻译），`comfy_inspect` 里会列出真正开着的条目。

---

## 工具与参数

```text
comfy_generate  { prompt, negative?, size? "WxH", steps?, cfg?, seed?, count?, aspectRatio?, workflow? }
comfy_edit      { prompt, image, image2?..image4?, denoise?, size?, ... }
comfy_outpaint  { prompt, image, left, right, top, bottom, ... }
comfy_video     { prompt, duration, image?.., video1?/video2?, audio1?/audio2?, upscale?, stage1Steps?, fromVideo?+stage2? }
comfy_tts_form  { text, language?, gender?, params? }   // 只读，返回音色矩阵
comfy_inspect   { kind?, workflow? }                    // 只读，返回条目/槽位/技能路径
```

参数纪律（也写进了插件的系统提示，模型侧会被约束）：

- `steps` / `cfg` / `seed` / `count` / `duration` / `upscale` / `stage1Steps` **只在用户明确给了那个值或张数时才传**，否则一律用界面/条目默认值。
- 有效 `cfg ≤ 1` 时插件自动丢弃 `negative`（数学上没有效果）。
- **不要**为了"更好看"擅自改抽卡数或重抽；生成完成后只给简短评估与建议。

---

## 画廊、资产托盘与缩略图

- 一轮出多张时，回合尾/输入框下会出现产物画廊；「再次重抽」按上一轮参数**直跑**（不经模型），失败只出红字回执；「改变提示词重抽」会发一句**「帮我优化一下提示词后再次生成」**给模型（这句刻意不含张数，避免模型自己加 `count=1`）。
- 资产托盘支持会话/全部切换、类型筛选、灯箱尺寸与比例记忆、自动刷新（本会话走 SSE 即时、全部资产每 4 s 对账）。
- 卡片可**直接拖进输入框**；临时产物带"临时"角标，保存后才长期保留。
- 大图（超宿主 20 MiB / 64 MP / 8192 px 任一）会自动带 `缩图` 徽标，显示与拖拽用缩略图副本，**原图另存/定位不受影响**（0.8.0）。

---

## TTS 勾选卡

1. 模型调用 `comfy_tts_form` 拿到音色名单（按语种/性别过滤）。
2. GUI 渲染勾选卡：选音色 × 重抽次数，提交后插件跑矩阵、结果直接落在卡片里（可逐个保存/另存为）。
3. 数值旋钮共 13 个：`max_chars_per_chunk`、`max_text_tokens_per_segment`、`temperature`、`top_p`、`top_k` + 八枚情绪（Happy/Angry/Sad/Surprised/Afraid/Disgusted/Calm/Melancholic）。**只有用户明确要求时才传**；没绑定的参数会按输入名直注到这一批的运行时图副本，绝不回写条目默认值。
4. 文本侧建议：先转简体、标点换成 TTS 友好的 `，。！？、；：`，避免破折号、裸省略号、括号、markdown 与长串数字。

---

## 视频与二采

- `comfy_video` 不吃抽卡数，只有一个默认时长滑块；参考槽没填的会自动摘线并从图里删掉，作者的 `None`/空串占位不会打挂生成。
- 两段式工作流会自动识别成"二采"，一采产物连同 sidecar（seed/尺寸/参数/latent 产物）落 tmp。
- 0.8.1 起二采从 `LoadLatent` 起跑、按钮零对话回合直跑，见上文[功能总览](#视频二采081)。

---

## 目录结构

```text
dsh-comfyui/
├─ index.js              # 宿主侧入口：6 个工具、系统提示段、路由注册
├─ lib/
│  ├─ runtime.js         # 提交/轮询/落盘/预览/缩略图/参数注入
│  ├─ workflows.js       # 工作流存储、自动绑定、槽位
│  ├─ settings.js        # 面板设置与条目级覆盖
│  ├─ pick.js            # 选型（显式 > 名字 > ★）
│  ├─ twopass.js         # 二采检测与 latent 切点
│  ├─ http.js            # 路由边界与流式响应
│  ├─ assets.js          # 资产扫描、缩略图归属、清扫
│  └─ routes/            # assets / workflows / tts / video / status / retry …
├─ client/index.js       # 客户端：进度条、画廊、资产托盘、TTS 卡、设置面板
├─ cards/*.webp          # 按模型家族的预设卡面（随包附带）
├─ skills/*.md           # 提示词技能（TTS 文稿改写等）
├─ workflows/*.json      # 示例工作流（纯示例，不自动进存储）
├─ cordis.patch.yml      # 插件声明与最小配置
└─ icon.svg
```

---

## 已知限制

- **旧版 ComfyUI（0.46 之前）不会自动清理 `temp/`**：默认不勾「ComfyUI 保存副本」时，中间物会留在 `ComfyUI/temp/dsh-comfyui/` 里随使用堆积（插件绝不替你删 ComfyUI 侧的任何文件）。退出方式就是面板里勾上「ComfyUI 保存副本」——副本回到 `output/dsh-comfyui/<类型>/`，由 ComfyUI / 你自己管理。
- 宿主 `imageLimits.mediaTypes` 不含 `image/png` 时，超出闸门的大图无法生成缩略图副本，拖入仍会被宿主任一闸门拒收（插件不替宿主猜类型表）。
- `.gif` 一律不生成缩略图副本。
- 旧资产（0.8.0 之前产生的大图）靠"超限且无副本"时自动懒生成补齐，失败静默回退原图、不显徽标。
- 二采的 latent 通道有两条被实测担保的路径：**AV**（切点音画一体时，插件自己注入核心 `LTXVSeparateAVLatent` 拆流 + 两路 `SaveLatent`，前提是 ComfyUI 里 `LTXVSeparateAVLatent` 与 `LTXVConcatAVLatent` 两个核心类都在）与 **plain 图**。其它形态、或拆流类缺失时判为 `mode=none` 并给中文说明，不猜图结构、也不往一采图里注入 `SaveLatent`（避免崩在半路的 `NestedTensor` 上白烧一采的采样时间）。
- 二采按钮路由不读 200 回执里的降级说明，`path B` 合法降级在 UI 上是静默的。
- 提示词技能文件、`基于主图尺寸` 判定都依赖网络结构启发式，边缘图可能漏判；手动绑定永远优先。

上面只列用户最常撞到的几条；逐版的实测口径变更记录在 **[CHANGELOG.md](CHANGELOG.md)** 各版的「已知限制」段落里。

---

## 版本摘要

完整逐版记录见 **[CHANGELOG.md](CHANGELOG.md)**。最近几版：

| 版本 | 关键变化 |
|---|---|
| **0.8.5** | 视频不自评、不擅自重跑（判决权交用户）；音画一体的视频二采由**插件自己注入拆流节点**拿下 latent，不再白烧一采；面板新增「**ComfyUI 保存副本**」（默认不勾＝中间副本落 ComfyUI 的 `temp/`，勾选才落 `output/`）；包内 README 重写为用户手册 + 四张实机截图 + 新图标 |
| 0.8.4 | 本次没给参数的媒体输入（`LoadImage` / `LoadAudio` / `VHS_LoadVideo` …）**连节点一起摘掉**，不再把作者机器 `input/` 里写死的文件名发给远端 ComfyUI（只断线不够，`/prompt` 会校验整张图） |
| 0.8.3 | 写死的 `input/` 文件名找不到时会**点名 #节点 + 文件名**并给三条出路（传参 / 改占位符 / 拷文件），不再只回 `Invalid image file` |
| 0.8.2 | 包内 README 换成用户手册（开发说明移到仓库 `docs/DEV-README.md`），详情页描述缩短，安装说明补「装完要手动启用」 |
| **0.8.1** | 视频二采改「latent 通道 + 插件直跑」；`comfy_inspect` 变成清单唯一入口（目录/技能/透传"查过才可见"）；tags 不再参与选型；条目级 mp/count 真正生效；中文透传改条目表权威 |
| 0.8.0 | 交付即生成"可拖显示副本"，绕过宿主 20 MiB 收图闸门；原图保留、另存/定位仍拿原图 |
| 0.7.8 | 图片拖拽交还浏览器原生；大图改「复制缩略图」按钮（后由 0.8.0 取代） |
| 0.7.1 | 工具按 kind 动态可见（先 `comfy_inspect` 后放工具）；默认 mp 上限 4、条目级上限 16 |
| 0.7.0 | TTS 结尾按钮收敛、保存态、资源管理器定位、参考图不复制纪律、视频缩略图；崩溃加固（路由边界 + 流错误） |

---

## 排障

- **路由 404**：确认 bundle 已启用；Web 端口以 GUI 地址为准（每次重启会变）。
- **生成失败**：先看工具错误原文；`still has unfilled placeholders` 就补参或删占位符。
- **大图拖不进输入框**：看卡片是否带 `缩图` 徽标；没有徽标说明宿主类型表不含 `image/png`，可改用「另存为」后手动附图。
- **系统代理**：把 ComfyUI 地址加进 no-proxy 名单（`127.0.0.1` 与本机 LAN IP）。
- **换设备后空白**：确认 `baseUrl` 指向那台机器能访问的 ComfyUI；工作流条目存在**数据目录**的 `store/`（`<DSH home>/plugin-data/@mugencomic/dsh-comfyui/store/`，0.9.5 起不再在插件包目录），不会随聊天会话同步 —— 换机器要靠面板的导出/导入搬。

---

## 致谢

- 工作流节点生态来自 [ComfyUI](https://github.com/comfyanonymous/ComfyUI) 与各模型作者。
- 卡面图按模型家族手绘/整理，随包以 `cards/*.webp` 附带。
