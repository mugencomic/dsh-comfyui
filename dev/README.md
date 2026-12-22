# dev/ —— 开发通道（0.9.8 需求⑤，t6）

这一目录是**只在仓库开发环境里存在**的一条只读通道。它的开关只有一枚：**这一层有没有 `dev/channel.json`**
——没有用户设置项、不进设置页、不写进 settings.json。生产包不带这一格（`package.json` 的 `files` 白名单里没有 `dev`），
离线测试的临时复制包只复制 `index.js + lib/ + client/`（同样看不到 `dev/`），所以两种形态下这条通道都是**关**的：
`readDevChannel()` 回 `{ enabled:false, source:"absent" }`，`withDevWorkflowStore()` / `withDevBaseUrl()` 把原对象
原样还回去，插件行为与没有这个特性时一字不差。实现与两种拒绝姿势的细节写在 `lib/dev-channel.js` 文件头。

## 本轮清单（用户裁定，不要自作主张扩类别）

| 分类 | 条目 | 说明 |
| --- | --- | --- |
| `edit` | `image_minimax_h3_image_edit` | 用户 2026-12-21 上传的 minimaxH3 编辑图（**非 `_home`**、`#32` 可设宽高） |
| `upscale` | `utility_seedvr2_7b_int8_upscale_image_home` | 用户 2026-12-22 真机验证跑通的 SeedVR2 原生模板范例（ComfyUI 0.28+ 原生支持 SeedVR2）；从仓库根 `workflows/` 原样移入，根目录不再保留随包范例 |
| `image` / `inpaint` / `outpaint` / `tts` / `video` | —— | **待用户补充**：`channel.json` 里写成显式 `[]` 并在 `kindNotes` 留话。不要去工作区（`workflows/`、`store/`）找「长得像」的替代品塞进来 |

`channel.json` 的 `kinds` 是**分类清单的台账**：七个分类都要写出来，空分类写 `[]`。`lib/dev-channel.js` 会核对
`kinds` ↔ `entries` ↔ `kindNotes` 三者是否对得上，对不上就逐条 warn（空分类没留话也会 warn），
这样「有意留空」和「忘了写」看得见、`tests/verify-dev-channel.mjs` 也钉得住。

## 只读语义（三条硬规则）

1. **读路径叠加**：`list()` / `get()` / `graphOf()` / `getSkill()` 把 `dev/` 那份副本叠在用户 store 之上，
   **同名时开发通道优先**；`dir` / `indexPath` 仍指用户 store（不改变「数据在哪」这条事实）。
2. **写路径一律拒**，且**先拒后转发** ⇒ 一次盘都不写。`save` / `renameEntry` / `putSkill` 抛
   `DevChannelReadOnlyError`（继承 `WorkflowValidationError`，面板收到 400 + 说明）；
   `remove` 回 `false`（delete 路由认出是开发通道条目 ⇒ 回 400 + 只读说明）、`updateMeta` 回 `null`（拖动排序把这一行记进 `ignored`，
   不会因一行只读炸掉整次批量排序）、`delSkill` 回 `{ found:true, deleted:false }`。后一组刻意不抛，
   并写一行插件日志点名被拒的原因。
3. **不写回 `store/index.json`**：`dev/` 的条目与图副本只读自用，永远不会被灌进用户 store；
   反过来，**在设置页里删掉同名工作流只删掉用户 store 那一格**，开发通道那份照旧可用（这正是这条需求要的效果）。

面板里的实际表现：工作流列表里会多出一条（带「开发通道」徽标；它不是 store 里的东西，只读、不给删除/编辑/标签/技能按钮），拖动排序对它无效（那一行被忽略），
日志里会写明「开发通道条目 … 是仓库内置的只读副本」。

**模型可见性（0.9.8 后续约定）**：开发通道条目**不进入模型目录** —— `comfy_inspect`、常驻
工作流目录段、技能清单与中文透传清单都过滤掉 `source:"dev"` 的条目，自动选型（省略 `workflow` 时的
★ 默认与提示词点名）也只在用户 store 条目里选。只有用户 store 该分类**完全为空**时，`pickWorkflow`
才把开发通道条目当作本地执行兜底；显式传入开发通道条目名仍可执行。这样开发环境既保留本机 8188/夹具
兜底，又不会被开发条目干扰正常使用的 workflow 目录。

## baseUrl 默认层

裁决序：**`settings.json` 里显式存过的值 > 开发通道默认（`http://127.0.0.1:8188`）> profile Config > 空串**。
用户显式存过的 baseUrl 永远优先（不会因为开了开发通道就被改掉）；`Config.baseUrl` 的 zod 默认本来就是同一个 8188，
所以这一层在默认 profile 下不产生任何可见变化，它保证的是「开发通道开着时不可能连到别的机器去」。

## 夹具的来源与刷新

`entries[0]` 的元数据逐字取自本机 `store/index.json` 的同名条目；图副本是
`store/workflows/edit/image_minimax_h3_image_edit.json` 的**字节级复制**（44,961 B，
SHA256 `5F00AAC2CA5F4BC48EE5F8232EBD76B606D27F13821E787550B2423429A59879`），`channel.json` 的 `provenance` 里记着这两个来源，
`tests/verify-dev-channel.mjs` 会重算这份 SHA 并比对。

`entries[1]` 是 SeedVR2 高清放大条目，图副本为原根 `workflows/utility_seedvr2_7b_int8_upscale_image_home.json`
（SHA256 `3B639791294DBC8545EB6431119758AB801BCEE0E2ED947A15D91B14B8150A0F`），`file` 为
`workflows/upscale/utility_seedvr2_7b_int8_upscale_image_home.json`；`settings` 为 `null`（目标分辨率走全局
`upscaleMp`），绑定保留原图 / 种子 / 放大目标三个槽。

刷新夹具（本机 store 里那条改了之后）：重新复制那份图副本、把 `index.json` 里那一行的
`kind / file / defaults / bindings / updatedAt / tags / order / settings / rewriteBypass / multiImageInput / imageSlotMax`
原样搬进 `entries[0]`，`skill` 一律写 `null`（技能文件属于用户 store，夹具不带）。bindings 里**必须**保留
`width` / `height` 两行，否则 0.9.8 需求1 的强制宽高注入在这条条目上没有落点。

## 要新增一类 / 一条怎么做

1. 把图副本放进 `dev/workflows/<kind>/<name>.json`（文件名与条目名一致，条目名要匹配 `lib/workflows.js` 的 `NAME_RE`）。
2. 在 `channel.json` 的 `entries` 里加一行元数据（照上面「刷新夹具」的字段表；`file` 写 `workflows/<kind>/<name>.json`，
   必须落在 `dev/` 之内，越界的 `file` 会被丢掉并 warn）。
3. 把名字登记进 `kinds.<kind>`，并在 `kindNotes.<kind>` 写清这一类的来源（**用户没裁定的分类不要自己补**）。
4. 跑 `node tests/verify-dev-channel.mjs`：新增条目应当零告警、设置页看得见它、`comfy_inspect` 与自动选型过滤掉它、写路径照旧被拒。

## 这套件的边界

`tests/verify-dev-channel.mjs` 只在 `%TEMP%` 的 mkdtemp 目录里写盘，不碰仓库 `store/`、不碰用户的
`settings.json`、也不碰本目录的夹具（套件结尾比对本目录两份文件的 SHA）。它同时跑两份「复制包」形态
（带 `dev/` 与不带 `dev/`）来钉「生产/测试形态下这条通道不存在」。
