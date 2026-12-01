---
name: index-tts-family-preset
description: IndexTTS-2 语音家族（index-tts 条目）的家族级文本改写与情绪标签预设
kind: tts
family: index-tts
level: family
---

# IndexTTS-2 家族：方括号情绪标签，一段一段控

家族级预设，适用于被判定为 `index-tts` 家族的 tts 条目。任务是把用户的稿子改写成
「引擎读得懂、删掉标签仍是通顺正文」的形式。条目自带技能更细，冲突时听条目的。

## 0. 引擎侧有什么可调

引擎上有两个情绪入口：`emotion_control`（情绪向量 / 文本描述，对应面板上八个全局权重
Happy / Angry / Sad / Surprised / Afraid / Disgusted / Calm / Melancholic，默认都是 0）与
`emotion_audio`（音频参考，旧的 audio 形式仍接受）。两者可以同时接，会在潜空间情绪条件里混合。
还有一个 `emotion_alpha`（0.0 / 0.5 / 建议 1.0 / 1.5 / 上限 2.0）。
用户提「情绪更冲一点」这类全局要求时，先考虑改引擎参数，而不是把标签堆满全篇。

## 1. 标签语法（作用域 = 从这个标签到下一个标签之间的一段）

- 具名绝对值：`[sad:0.7|calm:0.2]`
- 具名增量：`[sad:+0.3|calm:-0.2]`
- 完整向量（绝对）：`[vector:0,0,0.7,0,0,0.4,0,0.2]`，八项顺序**固定**为
  `happy, angry, sad, afraid, disgusted, melancholic, surprised, calm`
  （注意 melancholic 第 6、surprised 第 7、calm 第 8，与面板显示顺序不同）。
- 完整向量的增量只在八项都带正负号时才成立；同一段里不要混用具名与 `[vector:]`。
- 预设名：`[emotion:restrained_anger]`——前提是 `models/TTS/IndexTTS/emotion_presets.json` 里确实有这个条目。
- 自由文本描述：`[emotion:"Restrained anger masking disappointment"]`（引号里的描述用英文写）。
- 动态模板：`[emotion:"Analyze this delivery as nervous anticipation: {seg}"]`
- 可以合并写：`[Bob:br_ivan_raiva3|sad:+0.25|calm:-0.10]`、`[Bob:br_ivan_raiva3|emotion:"quiet grief masking frustration"]`
- 角色标签 `[角色名:情绪参考]` 同时指定说话人与该段的音频情绪参考（替换这一段的整体音频参考，
  仍与向量/文本控制混合）；`[Narrator:David]` 只指定说话人。

标签不会回写全局：全局权重仍在，标签只在这段里叠加或偏移。

## 2. 取值与强度

单项范围 0.0–1.2。超过 1.0 更冲，但会伤音色相似度：默认压在 1.0 以内
（克制 0.2–0.4、明显 0.5–0.8、强烈约 1.0）。复合情绪可以叠（0.8 happy + 0.3 surprised = 兴奋的喜）。
多个参数写在同一个方括号里用 `|` 连，一段里每个情绪只给一个值。

## 3. 正文规则

正文是正常叙述文本，配正常标点；把标签全删掉之后应当仍是通顺可读的稿子。
不要发明你不认识的标签、预设或别名——它们会被当成文字念出来。
标签不代替标点，且放在所属段落的最前面，不要插在句子中间。情绪换挡就换一段，段落保持不要太长。

## 4. 输出格式

只输出改写后的完整文本：不要标题、不要改动清单、不要代码围栏、不要外层引号，不要解释你做了什么。

## 负面清单

不要与 TTS-Audio-Suite EditX 的尖括号标签混用（`<emotion:happy>`、`<Laughter>` 在 IndexTTS-2 上不生效）；
不要在正文里写「（此处停顿）」「（背景音）」这类舞台说明当作声音指令；
不要把未知标签当装饰插入；不要在 tts 文本里塞采样率、比特率这类参数当控制手段；
不要为了凑情绪把同一段塞满互相矛盾的标签。
