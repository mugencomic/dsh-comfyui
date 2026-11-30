<img src="icon.svg" width="72" height="72" align="right" alt="dsh-comfyui">

# dsh-comfyui

把本机 / 局域网的 **[ComfyUI](https://github.com/comfyanonymous/ComfyUI) 工作流接进 [DeepSeek Harness](https://github.com/deepseek-ai)**：模型按需生图、编辑、扩图、生视频、做语音，产物直接进聊天画廊与右侧资产托盘；工作流在插件面板里拖拽上传、自动识别参数、排序打标签。

> 你在 ComfyUI 里搭好的 **API 格式**工作流就是插件的"模型库"——插件负责把提示词/尺寸/种子/参考图塞进去、把产物拿回来、把进度显示在输入框下面。

## 功能一览

| 工具 | 作用 | kind |
|---|---|---|
| `comfy_generate` | 文生图 | `image` |
| `comfy_edit` | 图像编辑（`image`～`image4` 多参考） | `edit` |
| `comfy_outpaint` | 扩图（左/右/上/下像素） | `outpaint` |
| `comfy_video` | 生视频（参考图/视频/音频，支持二采） | `video` |
| `comfy_tts_form` | 只读：取音色名单与默认值，GUI 渲染勾选卡 | `tts` |
| `comfy_inspect` | 只读：该 kind 的条目、槽位、默认值、技能路径 | 任意 |

- **查过才可见**：默认只暴露 `comfy_inspect`，查过一次才放出对应 kind 的生成工具；工作流目录、技能路径、中文透传状态同样在查询成功后的**下一轮**才进上下文。
- **面板即配置**：工作流拖进面板即可（名字取文件名、非法字符清洗、重名加 `-2`），自动绑定 prompt / negative / seed / steps / cfg / denoise / 宽高 / 多参考图 / TTS / 扩图四边；改绑定 280 ms 防抖自动保存。
- **每条目独立**：条目可单独设 `mp`（0.5–16）与 `count`（1–8），优先级 **工具显式参数 > 条目设置 > 全局面板**；列表最上方那条是 ★，模型省略 `workflow` 时只跑它。
- **画廊与资产**：输入框下方实时进度条，产物进画廊；右侧「ComfyUI 资产」托盘支持会话/全部、类型筛选、灯箱、保存到会话/另存为/删除/在资源管理器中显示，卡片可直接拖进输入框。
- **大图缩略图**：交付时超过宿主收图闸门（20 MiB / 64e6 px / 8192 px）的图片会自动生成显示副本，**显示与拖拽走副本、另存为仍拿原图**。
- **视频二采**：一采自动保存潜空间，二采从 `LoadLatent` 起跑；按钮由插件直跑，零对话回合。
- **崩溃加固**：全部 HTTP 路由有边界、流式响应统一兜底，文件被占用/客户端断开/ComfyUI 崩了只回 503/404，不带崩宿主。

## 环境要求

| 依赖 | 版本 / 说明 |
|---|---|
| DeepSeek Harness | `>=0.2.0-rc.1 <0.3.0-0`（桌面版即可） |
| Node.js | `>=20`（宿主自带运行时也可以） |
| ComfyUI | 本机或局域网可访问，默认 `http://127.0.0.1:8188` |

插件零图像依赖：缩放/缩略图都借 ComfyUI 自己的节点完成。

## 安装

1. 下载本仓库根目录的 **`dsh-comfyui-0.8.4.tgz`**（已含运行时文件与卡片图，无需额外 `npm install`）。
2. DSH GUI → **Settings → Plugins → Install from package**，选择该 tgz。
3. 在插件管理里把 **ComfyUI 工作流**（bundle `dsh-comfyui`）**启用**（默认装完是关闭的），然后**刷新 GUI 页面**。

> 插件详情页会先渲染本说明文档，**配置面板在文档下方**，往下滚即可；也可以用搜索直接跳「ComfyUI 工作流」。

源码方式（开发）：把仓库放到任意目录，在 DSH profile 的 `node_modules/dsh-comfyui` 上做 `link:` 挂载，执行一次 `pnpm install`（依赖均为已 vendor 的 `@deepseek-ai/*`）。改宿主侧需重启/重载插件，改 `client/index.js` 只需刷新页面。

## 首次配置

设置里搜索「ComfyUI 工作流」：

| 字段 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8188` | ComfyUI 地址，局域网填内网 IP |
| `timeoutMs` | `300000` | 单次生成超时，超时自动 `/interrupt` |
| `progressPosition` | `below` | 进度条位置：输入框下方 / 上方 / 侧边栏 |
| `galleryPosition` | `strip` | 画廊位置：紧贴进度条 / 放进对话框 |
| `imageMp` / `editMp` / `videoMp` | `1` / `1` / `0.5` | 未指定尺寸时的默认百万像素（全局滑杆 0.5–4） |
| `imageCount` / `editCount` / `outpaintCount` / `ttsCount` | `1` | 该 kind 的抽卡数（1–8） |
| `videoDuration` | `5` | 生视频默认时长（5–15 秒） |

面板按 kind 分页列出工作流卡片，支持拖拽排序、上传、标签、技能、条目级 mp/count、中文透传勾选，改动**即时生效**。工作流存插件目录 `store/`（升级不丢），不要手改 `settings.json` 里的工作流。

## 接入你自己的工作流

1. ComfyUI 里搭图 → **Save (API format)** 导出 JSON（不是普通导出）。
2. 在 JSON 里放占位符：整个值写成 `"{{width}}"` 会注入带类型的值；字符串里含 `"{{seed}}"` 按文本拼接。数值框在 UI 里打不出 `{{...}}`，先导出再手改，或用 `INTConstant` 中转。
3. 把 JSON 拖进对应 kind 页签。未填充的占位符会让调用**直接报错并点名该传什么**，不会把 `{{...}}` 发给 ComfyUI。

| 占位符 | 来源 |
|---|---|
| `{{prompt}}` / `{{negative}}` | 工具参数 |
| `{{seed}}` | 未指定时随机 |
| `{{width}}` `{{height}}` | `size`，如 `"1024x768"` |
| `{{steps}}` `{{cfg}}` / `{{denoise}}` | 同名参数（`denoise` 用于 edit） |
| `{{left}} {{right}} {{top}} {{bottom}}` | 扩图四边像素 |
| `{{text}}` `{{voice}}` | TTS 文本与音色 |
| `{{image_name}}` `{{image_name2}}`…`{{image_name4}}` | 参考图（本地路径会先上传） |
| `{{video_name_1}}`… / `{{audio_name_1}}`… | 视频参考槽 |

两个约定：**tags 只作展示**，不参与自动选型（省略 `workflow` 恒跑 ★）；**中文透传是条目级开关**，勾了才把中文提示词直传模型（否则插件先翻译），`comfy_inspect` 会列出真正开着的条目。

## 参数纪律

`steps` / `cfg` / `seed` / `count` / `duration` / `upscale` / `stage1Steps` **只在用户明确给出该值或张数时才传**，否则用界面/条目默认值；`cfg ≤ 1` 时自动丢弃 `negative`；不擅自改抽卡数或重抽。生成完成后只给简短评估与建议。

**提示词技能**：随包附带两份 TTS 文稿技能（`skills/index-tts-script-rewrite.md`、`skills/tts-audio-suite-inline-tags.md`），在卡片的抽屉里点提示词技能图标即可挂载，挂载后模型会先按技能改写文本再提交。

## 画廊、资产与缩略图

- 「再次重抽」按上一轮参数直跑（不经模型）；「改变提示词重抽」发一句「帮我优化一下提示词后再次生成」给模型。
- 托盘支持会话/全部切换、类型筛选、灯箱尺寸与比例记忆（localStorage）、自动刷新；临时产物带"临时"角标，保存后才长期保留。
- 超限大图带 `缩图` 徽标：显示与拖拽用缩略图副本，另存为/定位仍拿原图；保存时原图与副本一起进会话目录。`.gif` 不生成副本。

## 视频与二采

- `comfy_video` 不吃抽卡数，只有一个默认时长；参考槽没填会自动摘线。
- 一采产物连同 sidecar（seed/尺寸/参数/latent）落 tmp；二采从 `LoadLatent` 起跑，资产卡片上的「二采」按钮由插件直跑（`POST /comfyui/video/stage2`），已是二采结果的不挂按钮。保存/删除一采视频会带上伴生 latent。

## 已知限制

- 宿主 `imageLimits.mediaTypes` 不含 `image/png` 时无法生成缩略图副本，超限大图拖入仍会被拒（插件不替宿主猜类型表）。
- 旧资产（0.8.0 之前的大图）靠"超限且无副本"时自动懒生成补齐，失败静默回退原图。
- 二采 latent 通道只保证 AV（拆流 + 两路 `SaveLatent`）与 plain 图两条路径，其它形态给中文说明，不猜图结构。
- 提示词技能文件、`基于主图尺寸` 判定依赖网络结构启发式，边缘图可能漏判；手动绑定永远优先。
- 工作流条目存在插件目录，不随聊天会话同步；换设备需要重新导入。
- **没传参数的媒体输入会被摘掉**（`image` / `image2…4` / `audio` / `video`）：工作流里原本写着的默认文件名不会替你顶上——那是作者机器 `ComfyUI/input/` 的文件名，远端机器上必失败。要固定用某个输入文件，请在面板里把它绑成占位符并在每次调用时传值（或把文件放进目标机的 `input/`）。

## 排障

- **路由 404 / 面板空白**：确认 bundle 已启用并刷新页面；Web 端口以 GUI 地址为准（每次重启会变）。
- **生成失败**：先看工具错误原文；`still has unfilled placeholders` 就补参或删占位符。
- **大图拖不进输入框**：看卡片是否带 `缩图` 徽标；没有徽标说明宿主类型表不含 `image/png`，可「另存为」后手动附图。
- **系统代理**：把 ComfyUI 地址加进 no-proxy 名单（`127.0.0.1` 与本机 LAN IP）。

## 版本与文档

- 逐版记录：[CHANGELOG.md](CHANGELOG.md)
- 完整使用手册（含目录、TTS 13 旋钮、目录结构、逐条限制）：[docs/GUIDE.md](docs/GUIDE.md)
- 开发 / 发版交接：[docs/DEV-README.md](docs/DEV-README.md)

安装包与源码一一对应；版本号同时钉在 `package.json`、客户端 `CARD_ART_ASSET_REV` 与 `__dshComfyDiag.version`，可在控制台反查当前加载版本。

## 致谢

工作流节点生态来自 [ComfyUI](https://github.com/comfyanonymous/ComfyUI) 与各模型作者；卡面图按模型家族整理，随包以 `cards/*.webp` 附带。
