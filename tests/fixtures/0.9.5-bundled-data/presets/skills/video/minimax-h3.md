---
name: minimax-h3-video-family-preset
description: MiniMax H3 视频家族（h3 视频条目）的家族级描述写法预设
kind: video
family: minimax-h3
level: family
---

# MiniMax H3 视频家族：按镜头写描述，关键帧指令放最前

家族级预设，适用于被判定为 `minimax-h3` 家族的 video 条目。这一族吃「结构化描述」：
段落顺序与标签写法比辞藻重要。条目自带的技能更细（含逐字模板），冲突时听条目的。

## 0. 先定模式

按用户给了什么素材选模式：只有文字 → T2VA；有首帧图 → I2VA；有首尾帧 → FL2VA/L2VA；
有参考的图/视频/音频 → Ref2VA。模式决定段落顺序，别混用。
时长要落在条目允许的区间内（通常 4–15 秒），描述的信息量要与这个时长匹配：8 秒写不满 12 个镜头就删镜头。

## 1. 段落顺序（不要打乱）

- 基础模式（T2VA / I2VA / FL2VA / L2VA）依次写：`integrated_multimodal_description` → `overall_soundscape` → `non_diegetic_music`。
- 参考改写模式（Ref2VA）依次写：`subject_definitions` → `summary` → `retention_analysis` → `detailed_description` → `overall_soundscape` → `non_diegetic_music`。
- 标签要全篇一致：`<Subject N>`、`<Picture N>`、`<Video N>`、`<Audio N>`，定义过几次就一直用几号，不要出现没定义过的标签。

## 2. 关键帧对齐指令必须是第一行

带首帧/首尾帧的写法，第一行就是对齐说明，逐字照模板写：
I2VA 形如 `For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.`；
FL2VA/L2VA 形如「Picture 1（来自 Shot 1）对齐 0.00 秒处；Picture 2（来自 Shot N）对齐 S.SS 秒处」，
其中 S.SS 恰好两位小数、等于本次有效时长，写完后空一行再进正文。时间轴写错，参考图就会贴错位置。

## 3. 逐镜头写什么

每个镜头按：构图 → 主体 → 环境 → 动作 → 运镜（运动类型 + 幅度 + 速度）→ 声音 → 被引用内容出现的确切时刻。
用具体可见的视觉与声音细节，代替「电影感」「很美」「震撼」这类空词。
对白、歌词、画面里可见的文字保持原语言；改写段落本身按条目要求用英文写。

## 4. 声音分两层

`overall_soundscape` 写环境声与画内声（脚步、雨、街道、器械声）；`non_diegetic_music` 只写画外配乐（情绪、乐器、节奏走向）。
两层不要混，也不要让配乐盖掉用户要求的对白或音效。

## 5. 自检

总时长对不对、镜头数与信息量是否匹配、有没有未定义的标签、时间标注是否与时长矛盾、
有没有把「剧情梗概」代替了逐镜头描述（梗概不能生成画面）。

## 负面清单

不要只写氛围词不写动作；不要用没定义过的 `<Subject N>` / `<Picture N>`；
不要让时间码超过实际时长；不要把画面文字翻译成别的语言；不要在视频条目里塞分辨率或帧率当控制手段。
