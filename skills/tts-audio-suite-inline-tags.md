<!-- 来源：https://github.com/diodiogod/TTS-Audio-Suite/blob/main/docs/INLINE_EDIT_TAGS_USER_GUIDE.md （经 jsdelivr 镜像抓取），另核对同仓库 docs/STEP_AUDIO_EDITX_CHECKPOINTS.md；抓取日期 2026-11-25 -->
# TTS-Audio-Suite 内联编辑标签技能

> **用途**：你即将把用户的口播稿填进一个使用 TTS-Audio-Suite 节点的工作流。如果用户想要笑声、叹息、情绪、语气、语速这类效果，用本文件给正文插入**内联编辑标签（inline edit tags）**；用户没提效果，就输出干净正文，不要自作主张加标签。
> **来源**：TTS-Audio-Suite 官方 `docs/INLINE_EDIT_TAGS_USER_GUIDE.md` 与 `docs/STEP_AUDIO_EDITX_CHECKPOINTS.md`，抓取于 2026-11-25，对应套件 v4.4.0+。文档没写的标签、参数、取值一律不写。
> **机制**：这些标签在 TTS 生成**之前**被剥离，只用于 TTS 之后的 Step Audio EditX 二次处理。所以正文本身必须已经是通顺、可独立朗读的句子。

## 何时使用

- 目标工作流使用 TTS-Audio-Suite 的引擎节点，且内联标签面板处于 `Step Audio EditX` 模式；或工作流说明里明确支持「inline edit tags / 内联编辑标签」。
- 用户明确想要非语言声音（笑声、呼吸、叹气、咳嗽等）、整段情绪、说话风格、语速变化，或编辑后修复音色。
- 工作流若使用 `Higgs Audio v3` 或 `CosyVoice3` 的**原生生成标签**，或使用手动 `🎨 Step Audio EditX - Audio Editor` 节点（裸标签 + `n_edit_iterations` 参数），不要用本文件的写法。
- **文档没有停顿标签**：停顿靠正文标点与分段表达，不要发明 `<pause>` 之类的东西。

## 标签速查

统一语法：`<Tag>` 为默认 1 次迭代，`<Tag:N>` 为 N 次迭代；情绪、风格、语速把取值写在第一个冒号后（`<emotion:happy:2>`）。输入大小写不敏感，但按下表与规范拼写输出。

### 1. 非语言声音（位置决定插入点）

| 标签 | 作用 |
|---|---|
| `<Laughter>` / `<Laughter:N>` | 插入笑声 |
| `<Breathing>` | 插入呼吸声 |
| `<Sigh>` | 叹气 |
| `<Uhm>` | 「呃」的迟疑声 |
| `<Surprise-oh>` | 惊讶的「哦！」 |
| `<Surprise-ah>` | 惊讶的「啊！」 |
| `<Surprise-wa>` | 惊讶的「哇！」 |
| `<Confirmation-en>` | 肯定的「嗯」 |
| `<Question-ei>` | 疑问的「诶？」 |
| `<Dissatisfaction-hnn>` | 不满的「哼」 |

以下 14 个需要 `model_path` 选 `Step-Audio-EditX-2026-01-23`（新引擎节点默认；`2025-11-28` 旧权重不包含这些新声音，写了也不生效）：`<inhale>`、`<exhale>`、`<breath>`、`<laugh>`、`<chuckle>`、`<giggle>`、`<clears throat>`（别名 `<clears_throat>`）、`<snort>`、`<cough>`、`<Surprise-yo>`、`<Question-ah>`、`<Question-en>`、`<Question-yi>`、`<Question-oh>`。它们同样支持 `:<N>` 与管道语法，如 `<giggle:2>`。

### 2. 情绪（整段生效，位置随意）

`<emotion:VALUE>` 或 `<emotion:VALUE:N>`。取值：`happy`、`sad`、`angry`、`excited`、`fear`、`humour`、`surprised`、`disgusted`、`confusion`、`empathy`、`embarrass`、`depressed`、`coldness`、`admiration`；旧选项 `calm`、`fearful` 仍被接受。

### 3. 风格（整段生效，位置随意）

`<style:VALUE>` 或 `<style:VALUE:N>`。取值：`whisper`、`serious`、`child`、`older`、`girl`、`pure`、`sister`、`sweet`、`exaggerated`、`ethereal`、`generous`、`recite`、`act_coy`、`warm`、`shy`、`comfort`、`authority`、`chat`、`radio`、`soulful`、`gentle`、`story`、`vivid`、`program`、`news`、`advertising`、`roar`、`murmur`、`shout`、`deeply`、`loudly`、`arrogant`、`friendly`。

### 4. 语速（整段生效，位置随意）

`<speed:VALUE>` 或 `<speed:VALUE:N>`。取值只有四个：`faster`、`slower`、`more_faster`、`more_slower`。

### 5. 音色还原（整段生效，位置随意，永远最后执行）

- `<restore>`：用编辑前的原始音频做参考，做 1 次语音转换。
- `<restore:N>`：做 N 次转换（文档给出 N 为 1–5），效果更强。
- `<restore:N@M>`：用第 M 次迭代的音频做参考，做 N 次转换，保留部分效果（如保留气声、只修掉笑声带来的音色劣化）。

## 插入规则

- 非语言声音放在你想要它出现的位置：`你好 <Laughter> 世界` 与 `你好世界 <Laughter>` 效果不同；情绪、风格、语速、还原标签放句尾即可。
- 同一段里多个标签用管道写在一个标签内：`<Laughter:2|style:whisper|emotion:happy>`；或并列写：`<Laughter:2><style:whisper>`。两种都行，可以混用。
- **不要嵌套标签**，不要写 `<style:whisper<emotion:happy>>` 这类结构。
- 执行顺序由引擎决定，与书写顺序无关：情绪 → 风格 → 语速 → 非语言声音 → 音色还原。
- 迭代次数文档没给上限，但 1 次最稳、2 次可接受、3 次以上会明显改变甚至毁掉原始音色；默认写 1 次，用户明确要强效果才升到 2，不要主动写 4。
- 同一段的情绪、风格、语速各最多写一个，不要叠两个 `emotion`。
- 标签要写在方括号说话人标签与分段参数**之外**：`[Alice|seed:42] 你好 <Laughter>`，不要写成 `[Alice <Laughter>]`。

## 与正文的关系

- 正文按正常口播稿写：完整句子、正常标点、该有的停顿用标点与分段承担。标签只是附加，删掉标签后正文仍要通顺。
- 不要用标签代替标点，也不要把标签塞进句子中间切断语义（非语言声音例外，它本来就该插在语气转折处）。
- 要更强、更稳的效果时，官方建议在正文里带上对应语气词再挂标签，例如「我笑死了哈哈哈 <Laughter:2>」；但不要写括号旁白（如「（笑）」）。
- 语言必须落在支持范围内：中文（普通话为主）、英文、四川话、粤语、日语、韩语。法语、德语、西班牙语等不受支持，加了标签会掉口音、音质受损——这类稿子不要加任何标签。
- 单个分段（含 SRT 每条字幕）时长需在 0.5–30 秒之间，超出范围标签会被跳过；长稿拆成多个 `[Speaker]` 分段，而不是硬塞一个长段。

## 禁用与兜底

- 只写本文件列出的标签与取值。**不认识的标签一律不要写**：解析器不会报错，会把未知标签原样留在文本里、不产生编辑，TTS 可能把它念出来。
- 不要用文档示例里出现过、但枚举列表里没有的取值（如 `<emotion:worried>`、`<style:excited>`），以枚举列表为准。
- 不要写 SSML、`[laughs]`、emoji、markdown、括号情绪提示——它们不在解析范围内。
- ChatterBox v2/v3 有模型原生标签（`<laughter>`、`<giggle>`、`<whisper>` 等），裸标签走原生含义、效果不稳定；要用 Step 后期处理就让标签带上显式迭代（`<giggle:1>`）。
- 不确定用户是否有对应 checkpoint 时，只用基础 10 个声音标签与情绪/风格/语速，不用 1 月新增词汇。

## 输出格式

- 只输出改写后的文本：保留原有 `[Speaker]`、`[Speaker|参数]` 标签、分段与时间码，插入标签后直接给出全文。
- 不加标题、解释、改动清单、代码块，不要用引号包住整篇。

## 自检清单

- [ ] 工作流确实是 TTS-Audio-Suite 的 Step 内联模式，用户确实要效果？
- [ ] 每个标签的拼写、取值都在本文件的枚举里，没有自造标签？
- [ ] 非语言声音放对了位置，情绪/风格/语速/还原在句尾且每类最多一个？
- [ ] 没有嵌套，多个效果用管道或并列写法？
- [ ] 迭代次数默认 1，没有被写到 3 以上？
- [ ] 正文去掉标签后仍然通顺，标点与分段正常？
- [ ] 语言在支持列表内，单段时长在 0.5–30 秒之间？
- [ ] 输出只有全文，没有解释和代码块？

## 示例

**示例 1（单个笑声 + 情绪）**

原稿：这也太好笑了，我根本停不下来。

改写：这也太好笑了哈哈哈 <Laughter:2|emotion:happy>，我根本停不下来。

**示例 2（风格 + 语速 + 音色还原）**

原稿：[Bob] 你凑近一点听，这件事我只告诉你一个人，说慢一点。

改写：[Bob] 你凑近一点听，这件事我只告诉你一个人。 <style:whisper:2|speed:slower> <restore:1@2>

**示例 3（长段拆分，避免超时长被跳过）**

原稿：[Alice] 那天晚上我们走了很久很久，路上一个人都没有，风特别大，我一直在想白天发生的事，直到看见路灯下站着一个人影，我才突然意识到事情不对劲。

改写：
[Alice] 那天晚上我们走了很久很久，路上一个人都没有，风特别大。 <speed:slower>
[Alice] 我一直在想白天发生的事，直到看见路灯下站着一个人影。 <Sigh>
[Alice] 我才突然意识到，事情不对劲。 <emotion:fear>
