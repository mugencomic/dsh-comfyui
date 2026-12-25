/**
 * dsh-comfyui — Client half: ambient ComfyUI progress strip + plugin-card
 * settings panel (tabbed: general + per-kind workflow management).
 *
 * Data comes from the host job bus through the DSH web server:
 *   GET /comfyui/progress  — SSE stream of full job snapshots
 *   GET /comfyui/jobs      — one-shot snapshot used for initial resync
 * Workflow management talks to:
 *   GET  /comfyui/workflows            — stored entry list (selection-priority order)
 *   POST /comfyui/workflows/analyze    — candidates + auto-bindings
 *   POST /comfyui/workflows/save       — persist store entry
 *   POST /comfyui/workflows/delete     — remove store entry
 *   POST /comfyui/workflows/graph      — fetch entry graph JSON
 *   POST /comfyui/workflows/order      — drag-and-drop order of one kind tab
 *   POST /comfyui/workflows/meta       — entry tags (chip editing, posts per change)
 *   GET  /comfyui/card-art?family=    — bundled glass-card artwork per brand family
 *
 * Dynamic client chunks may only `require('react')`; styling uses the
 * --dsw-alias-* theme tokens (light/dark safe), never literal colors.
 *
 * @module dsh-comfyui/client
 */
window.__ModuleLoader__.load({
	// 这条 id 必须等于 npm 包名（0.8.5 起 scoped）：dsh-client-modules 的 boot graph 行按
	// **包名** keyed（Node 半 `graphRow(packageName…)`），而浏览器半 `register()` 按**本 bundle
	// 自报的 id** keyed（`stripClientSuffix(registration.id)`）。两者不同源 ⇒ 行永远「loaded
	// without registering」⇒ 回退单资源 URL 再执行一次 ⇒ `duplicate factory registration`
	// ⇒ `web boot: N entry did not activate`（2026-12-01 本机现场）。同源钉在 tests/verify-bundled-skill.mjs §7。
	id: "@mugencomic/dsh-comfyui",
	factory(require) {
		console.log("dsh-comfyui: client factory executed");
		const React = require("react");
		const h = React.createElement;

		const SLOT_BELOW = "conversation.composer.dock"; // "Ambient entries below the composer card."
		const SLOT_ABOVE = "conversation.input.dock"; // "Full-width entries above the composer card."
		const SLOT_SIDEBAR = "sidebar.footer.action"; // sidebar bottom actions (cost-meter uses this anchor)
		const SLOT_BY_LAYOUT = { below: SLOT_BELOW, above: SLOT_ABOVE, sidebar: SLOT_SIDEBAR };
		const KEEP_DONE_MS = 6000;
		const RESYNC_MS = 8000;

		/* Live layout switch bridge: the settings panel (plugin card) tells every
		apply fiber to re-wire the progress entry without a page reload. (Two
		fibers load per bundle — a single listener would leave the other's old
		slot entry behind.) */
		const liveLayoutWires = new Set();
		const addLiveLayout = (fn) => {
			liveLayoutWires.add(fn);
			return () => liveLayoutWires.delete(fn);
		};
		const requestLiveLayout = (layout) => {
			for (const wire of liveLayoutWires) {
				try {
					wire(layout);
				} catch {
					// ignore one fiber's failure, keep the others
				}
			}
		};

		const jobKey = (job) => `${job.promptId || job.id}|${job.workflow}`;

		const percentOf = (job) => {
			if (job.max > 0) return Math.min(100, Math.round((job.value / job.max) * 100));
			return job.state === "done" ? 100 : 0;
		};

		const isTerminal = (job) => job.state === "done" || job.state === "error" || job.state === "canceled";

		/** Drop terminal jobs older than KEEP_DONE_MS; stamp their seen time. */
		const prune = (jobs, now) =>
			jobs
				.map((job) => (isTerminal(job) ? { ...job, seenAt: job.seenAt ?? job.endedAt ?? now } : job))
				.filter((job) => !isTerminal(job) || now - (job.seenAt ?? now) <= KEEP_DONE_MS);

		/* ---- 0.3.0 live-draw helpers (pure, DOM-free; tests/live_strip_fixture_test.cjs evals this exact block) ----
		   实时逐张交付: 每抽 bus.finish 已带 files(落盘资产路径, lib/runtime.js :1626), SSE 快照重放保证刷新不丢。
		   产物带比进度条活得更久(进度 chip 6s 衰减, 图预览留 25min = SINGLE_BAND —— 0.9.4 I-c 从 10min 抬上来), 窗口按 job.endedAt 判定——旧任务经
		   snapshot 重放进来也不会复活。0.3.0 那会儿刻意不做会话过滤(dock 全局带, 回合内持久视图归
		   turnTail gallery);0.4.x t2-A 起这一条改掉了:归属在 store 的快照层做(liveScopedFor),
		   这里只留一枚纯比对 liveScopeMatches,空值一律放行以兜住没有 sessionId 的旧服务端。
		   失败抽不出图(state!=="done" 即空), 按改动最小。 */
		/* 0.9.4 I-c (docs/0.9.4-exploration.md §B-1 + §F #R-3 裁定): 10min -> 25min = SINGLE_BAND
		(= 作业等待上限 15min + 10min 余量；上限是 lib/runtime.js 的 DEFAULT_COMFY_JOB_TIMEOUT_MS)。
		这条窗的锚是 artifact.endedAt，跟作业跑多久无关(在飞的作业走 jobs + 占位格，从来不被这条窗剪)，
		它只决定「跑完之后这张图还在流动带里躺多久」，所以取【单抽口径】而不是 RUN_BAND(COUNT_MAX(8)×作业上限 + 收尾
		余量)：多抽的每一张各带自己的 endedAt，这条窗不需要横跨一整 run。抬到 25min 的理由是口径一致 ——
		服务端等待上限抬到 15 分钟(两段式视频两段各算 ⇒ 一次调用最坏 30 分钟)之后，10 分钟的尾巴会让
		「跑完一次长作业、刷一次新就没图」。卡面上早先写过「≥30 分钟」，队长按 #R-3 把它替换成精确档位
		SINGLE_BAND；长作业「在飞期间不被剪」由 INLINE_SCOPE_OPEN_MS / GALLERY_* / LIVE_NO_ANCHOR_SPAN_MS
		那四条 RUN_BAND 档负责，这条只管落地之后的尾巴。放大也不会让上一回合的产物复活(归属那一层另有
		liveScopedFor / liveGroupsForTurn 两道门)。 */
		const LIVE_ARTIFACT_WINDOW_MS = 25 * 60 * 1000; // = 1_500_000（SINGLE_BAND：作业上限 15min + 10min 尾巴）
		const LIVE_ARTIFACT_CAP = 16;
		const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
		const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv)$/i;
		const AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|flac)$/i;
		const artifactFilesOf = (job) =>
			job && job.state === "done" && Array.isArray(job.files)
				? job.files.filter((file) => typeof file === "string" && file.trim() !== "")
				: [];
		const artifactStampOf = (job) => Number(job && job.endedAt) || 0;
		const fileBaseOf = (path) => String(path).split(/[\\/]/).pop() || String(path);
		const fileIconOf = (path) => (IMAGE_EXT_RE.test(path) ? "" : VIDEO_EXT_RE.test(path) ? "🎬 " : AUDIO_EXT_RE.test(path) ? "🔊 " : "📄 ");
		/* 0.3.0 t4 (需求 11): 按来图分辨率出窗格 —— 固定高、宽按宽高比、两头 clamp，拿不到尺寸按 1:1。
		纯函数、无 DOM：组件把 assetRow 的 width/height 或 img onLoad 的 naturalWidth/Height 喂进来。
		clamp 是必要的：极端全景图会把装饰条撑爆，细长条又小到点不着。只返回 CSS 尺寸字符串，
		所以调用方可以直接 spread 进 style（多余键会让 React 报未知样式）。 */
		const STRIP_TILE_H = 96; // 实时产物带：固定高 96px
		const STRIP_W_MIN = 64; // 窄图也至少 64px，不然点不着
		const STRIP_W_MAX = 240; // 全景图最多 240px，不然一行放不下第二张
		const STRIP_FILES_PER_JOB = 8; // 每抽最多 8 枚窗格，超出显示 +n
		const GALLERY_TILE_H = 132; // 回合尾画廊：固定高 132px（原来是 132×132 死正方形）
		const GALLERY_W_MIN = 80;
		const GALLERY_W_MAX = 320;
		const tileBoxOf = (width, height, baseHeight, minWidth, maxWidth) => {
			const w = Number(width) || 0;
			const hgt = Number(height) || 0;
			const base = Number(baseHeight);
			const ratio = w > 0 && hgt > 0 ? w / hgt : 1;
			const raw = Math.round(base * ratio);
			const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, Number(minWidth)), Number(maxWidth)) : Number(minWidth);
			return { width: `${clamped}px`, height: `${base}px` };
		};

		// 0.4.x t2-A：作业归属的会话比对。owner 是服务端标在 job / 产物条目上的会话 id
		// （merge 已把它归一成字符串），scope 是客户端当前会话 id。两侧都「知道」且不等才
		// 判不属于 —— 任一侧为空一律放行，那是降级：旧服务端（0.4.x 之前 /comfyui/jobs 与
		// SSE 载荷里根本没有 sessionId）以及宿主没把 sessionId 传进这个消费者的场景。
		// 降级必须是放行而不是丢弃：否则旧服务端下实时行会整条空掉（t18 的回归）。
		const liveScopeMatches = (owner, scope) => {
			const o = typeof owner === "string" ? owner : "";
			const s = typeof scope === "string" ? scope : "";
			if (o === "" || s === "") return true;
			return o === s;
		};

		// 0.4.x t6-C：本轮打算出几张 —— 服务端 0.4.x t5 在 bus 作业上挂 attempt:{index,total}
		// （index 1-based、与 seed sidecar 第 N 张同号；total = 本轮 count），SSE 载荷原样带出。
		// 读不到就 0：不猜格数，占位格干脆不铺（旧服务端没有这个字段的降级行为）。
		// PLACEHOLDER_MAX 只是脏值兜底 —— 正常 count 到不了 16，真给出离谱数字也不能把 dock
		// 撑成几百个格子，超出的部分由窗格行末尾那枚 +n 兜。
		const PLACEHOLDER_MAX = 16;
		const attemptTotalOf = (job) => {
			const attempt = job && typeof job.attempt === "object" && job.attempt !== null ? job.attempt : null;
			const raw = attempt ? Number(attempt.total) : 0;
			if (!Number.isFinite(raw) || raw < 0) return 0;
			return Math.min(Math.floor(raw), PLACEHOLDER_MAX);
		};

		/* 0.4.x t6-C：一条作业在 dock 里占哪些格子（strip 与 dialog 共用同一段渲染）。
		withPlaceholders=false（strip）＝只给已落盘的那几张，格子数与 t2/t23 逐条相同；
		true（dialog）按 attempt.total 补足格子，还没抽出来的那几格 file=null，由调用方画成
		灰底「生成中」占位格 —— 用户抱怨的「结束才蹦出 4 张」有一半是【生成中看不见还剩几张】。
		落盘一张就原位顶掉一格：服务端逐张 publishLandedFiles，files[i] 就是第 i+1 抽
		（与 attempt.index 同号），按下标对齐就是「原位替换」，不需要额外的 id。
		total 比已落盘数小（旧服务端只给过 files、或字段丢了）时按已落盘数出格，不会少格。 */
		const tileSlotsOf = (artifact, withPlaceholders) => {
			const files = Array.isArray(artifact && artifact.files) ? artifact.files : [];
			if (withPlaceholders !== true) return files.map((file) => ({ file, index: 0 }));
			const declared = Number(artifact && artifact.total);
			const total = Number.isFinite(declared) && declared > files.length ? Math.min(Math.floor(declared), PLACEHOLDER_MAX) : files.length;
			const slots = [];
			for (let i = 0; i < total; i += 1) slots.push({ file: i < files.length ? files[i] : null, index: i + 1 });
			return slots;
		};

		// 0.4.x t2-C：dialog 位置下，composer dock 在生成过程中唯一的产物来源 —— 还在跑的
		// 作业已经落盘的那些文件。产物带（live.artifacts）只在作业 done 之后才有内容，dialog
		// 又不渲染它（见 ComfyProgress 的 tileSources），所以「生成中完全没画廊，结束才蹦出
		// 4 张」的修法就是从这里逐张出图。files 由服务端在每张落盘时挂到在飞 job 上
		// （lib/runtime.js 的 publishLandedFiles），作业终态后交给回合尾画廊接管，dock 不再显示。
		// 这里不判会话：能进 jobs 的已经按当前会话过滤过（liveScopedFor），dock 也不读产物带以外的东西。
		const inFlightTileArtifacts = (jobs) => {
			const out = [];
			for (const job of (Array.isArray(jobs) ? jobs : [])) {
				if (!job || typeof job !== "object") continue;
				if (job.state === "done" || job.state === "error" || job.state === "canceled") continue;
				// 不能借用 artifactFilesOf：它只认 done（产物带的语义），在飞作业会被它清空。
				// 这里的过滤跟 liveFileSources 那条链同一套口径：只要非空字符串路径。
				const files = Array.isArray(job.files)
					? job.files.filter((file) => typeof file === "string" && file.trim() !== "")
					: [];
				// 0.4.x t6-C：一张都还没落盘但服务端报了本轮张数（attempt.total）时也要出条目 ——
				// 这正是「生成中能看到还剩几张」的那一段，dock 里全是灰底占位格。旧服务端没有这个
				// 字段（total=0）时保持 t2 的老行为：没落盘就不出条目。
				const total = attemptTotalOf(job);
				if (files.length === 0 && total === 0) continue;
				out.push({
					key: `inflight|${job.id || job.promptId || ""}`,
					workflow: job.workflow || job.label || "ComfyUI",
					endedAt: Number(job.startedAt) || 0,
					files,
					total,
				});
			}
			return out;
		};
		/* ---- 0.5.0 t4（需求②）内联画廊：把生成画廊从 composer dock 搬进会话内容 ----
		真机症状（用户 m00003 截图 1/2）：dialog 位置下画廊其实长在输入框上方的 dock 里，不在会话内容里；
		有占位格但图不进格；重抽时第一轮的图混进重抽轮那一排。裁决见 docs/0.5.0-host-contract.md §0/§3
		（走 A2）：插件自带一个 conversation Definition（kind = GALLERY_NODE_KIND，target "chat"），按
		turn 号建 Context，buildViewNode 交一个 anchorSeq = 首条 Match.seq + GALLERY_ANCHOR_OFFSET 的 Chat
		节点，渲染器经 conversation.chat.node 的同名 key 挂上。为什么不用 A1（tool.call.toolview）：
		tool-call 行不带 groupTree，回合一结束就被折进过程组（CHAT:10441 / 3733 / 3753），做不到「回合
		开头就出现、跑完还在」。turnTail 上那条 comfyui.gallery 更不可能出现在回合开头：tailData 没有
		turn/end 就返回 null（CHAT:11094-11116），结构上只能存在于已关闭的回合。
		下面这组函数全是纯函数（不读宿主对象、不碰 DOM）：tests/verify-inline-gallery.mjs 直接喂假事件流
		和假作业表，断言 Definition 的 L1–L8 雷区、状态折叠、归属规则、重抽成轮、占位格原位填充。 */
		const GALLERY_NODE_KIND = "comfyui-gallery";
		// 只有这些工具会产出媒体文件；comfy_inspect / comfy_workflow / comfy_tts_form 不开画廊
		//（勾选卡提交的音频由 POST /comfyui/tts/run 的直跑作业产出，走下面的 turnId / 时间带归属）。
		/* 0.5.0 真机第 49 轮：TTS 的产物改由「表单卡结果区」呈现（克隆源 × 第 N 抽的音频控件），
		   所以 comfy_tts 不再进内联画廊——模型若无视表单自己跑 comfy_tts，音频也不会以画廊格
		   的形式顶在表格上方（产物仍在会话资产里，回合尾的交付块照常列出）。 */
		/* 0.9.6 需求②（T7/C2）：comfy_inpaint（局部重绘）也会产出媒体文件 —— 模型带着 mask 参数直跑
		   （preview=false 那一支）时成片落在资产里，应当顶在回合开头的画廊格里，所以进这份名单。
		   卡片里「提交修改」那条走 POST /comfyui/inpaint/run，不是工具调用，不进画廊（跟扩图同理）。 */
		/* 0.9.9 需求②（T4）：comfy_upscale（高清放大）同样只产出图片 —— 一次调用恒一张，成片落在
		   tmp/<会话>/upscale/ 里，应当顶在回合开头的画廊格里。它没有卡片表单（目标要么在会话里说、
		   要么在面板那一档设），所以这条只有工具调用一路进画廊。 */
		const GALLERY_TOOL_NAMES = new Set(["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_inpaint", "comfy_video", "comfy_upscale"]);
		/* 0.7.8：客户端自报的版本号，只用于真机诊断（启动时打一行、合成拖动时带上）。
		   它必须与 package.json 的 version 同步——tests/verify-client-report.mjs 钉着这条。 */
const CLIENT_DIAG_VERSION = "0.9.10";
		/* 0.7.7 真机诊断：把「客户端自己看到的事实」（本包版本、拖动时那份 File 的 name/type/size）
		   记到服务端环形表里（GET /comfyui/client-report 读回）。宿主按 File.type 分桶，而 synthetic
		   File 的 type 在浏览器侧与宿主侧未必一致，只有把实际塞进 DataTransfer 的那份记下来，才能
		   判定「为什么变成文件名芯片」——读 bundle 猜不出来（需求⑦ 已经返工五轮）。失败一律静默。 */
		const reportClient = (payload) => {
			try {
				window
					.fetch("/comfyui/client-report", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(payload),
						cache: "no-store",
						keepalive: true,
					})
					.catch(() => {});
			} catch {
				// 诊断失败不影响拖动/渲染本身
			}
		};
		// 直跑重抽（POST /comfyui/retry）只能回放这些工具；TTS 走表单矩阵，没有可回放的调用。
		/* 0.9.6 需求②：comfy_inpaint 也可回放 —— 它的入参里 mask 是本地蒙版路径（服务端 T5 的口径），
		   回放同一次调用就是把同一张蒙版重贴一遍，语义跟扩图回放同参数一致。 */
		/* 0.9.9 需求②：comfy_upscale 同样可回放 —— 它的 image 是本地原图路径、targetMp 是这次说的目标，
		   重放同一发就是「同一张图、同一个目标」再来一次，语义与扩图回放同参数一致。 */
		const REPLAYABLE_TOOL_NAMES = new Set(["comfy_generate", "comfy_edit", "comfy_outpaint", "comfy_inpaint", "comfy_video", "comfy_upscale"]);
		const GALLERY_TOOL_LABELS = { comfy_generate: "生成", comfy_edit: "编辑", comfy_outpaint: "扩图", comfy_inpaint: "局部重绘", comfy_tts: "语音", comfy_video: "视频", comfy_upscale: "高清放大" };
		// 合成节点相对首条 Match（正常就是 turn/start）的 seq 余量。宿主自己那组余量（CHAT:7648-7654）
		// 用了 -0.9 / -0.8 / -0.1 / +0.05 / +0.1，0.025 谁都不撞，位置正好落在用户输入行之后、助手行之前。
		const GALLERY_ANCHOR_OFFSET = 0.025;
		/* 0.5.0 真机（第 44 轮）：TTS 勾选卡原本走 A1（tool.call.toolview）。真机证明宿主把它按
		   groupTree=process 折走：卡片确实挂上过（__dshComfyLastTtsCard 有值、lastTtsError 为空），
		   但回合结束后整行被折进「过程」，用户看不到表，模型却以为表已经给到用户了。TTS 表单因此
		   也升 A2：自带 conversation Definition，在 tool/call 那一刻 materialize 一个 chat 节点，
		   groupTree:"turn" 让它不被 foldCompletedTurns 收走 —— 表单一直在会话流里、可反复提交。
		   偏移 0.02 比画廊的 0.025 早一点点：画廊画的是这一回合的产物，表单是发起这次生成的那张表。 */
		const TTS_FORM_NODE_KIND = "comfyui-tts-form";
		const TTS_FORM_TOOL_NAME = "comfy_tts_form";
		const TTS_FORM_ANCHOR_OFFSET = 0.02;
		/* 0.9.0 需求②（T3/C1）：扩图预览表用同一套 A2 机制，但 kind / tool 名与 TTS 卡不同名
		   （comfyui-outpaint-form / comfy_outpaint），两张表互不干扰、各自 materialize。
		   偏移 0.03 排在画廊 0.025、TTS 表单 0.02 之后：画廊画这一回合的产物、表单是发起那次的表，
		   扩图表是「同一张图还要不要再往外补一层」的后续控件，落在它们下面读着顺。 */
		const OUTPAINT_FORM_NODE_KIND = "comfyui-outpaint-form";
		const OUTPAINT_FORM_TOOL_NAME = "comfy_outpaint";
		const OUTPAINT_FORM_ANCHOR_OFFSET = 0.03;
		// 直跑重抽不开新回合（F-39 那条），服务端也没把 receiptId 挂到 bus job 上，所以「第 N 轮」只能
		// 按落盘时间成簇：同一轮里几张抽张相隔几秒，两轮重抽之间至少隔着「用户看完回执再点一次按钮」。
		/* 0.9.4 I-c：【不动】。① 它切的是【同一回合内】的轮，与单次作业跑多久无关；② 0.9.3+ 服务端每次
		   作业都带 attempt.index ⇒ inlineCluster 走 index 切簇，这条按时刻成簇的兜底在现服务端上是死路径
		   （docs/0.9.4-exploration.md §B 第 12 行）。真要按 15 分钟口径调它，得先裁定 #R-2/#R-4（跨 callId
		   聚合那套），不是这一张卡的范围。 */
		const INLINE_ROUND_GAP_MS = 20000;
		// 归属三件套（callId / turnId / origin）全缺时（旧服务端，以及表单直跑那批）退回时间带，前后各留余量。
		/* 0.9.4 I-c：【不动】（15s）。这条是时钟抖动 + SSE 抖动的对称余量，量的是「同一件事的两个时间戳能差
		   多远」，不是作业时长；上界那一侧真正管时长的是 INLINE_SCOPE_OPEN_MS（见下面那段）。 */
		const INLINE_SCOPE_SLACK_MS = 15000;
		/* 0.7.1 需求①（docs/0.7.1-design.md §1.5-1）：时间带兜底不再有「无限上界」。旧写法在 node.endedAt
		   缺失或不为正（这一回合的 turn/end 被历史窗口裁掉、或被压缩吃掉）时把上界写成 +Infinity ⇒ 这一
		   回合的画廊从此无限期吞后面的回合，用户看到的正是「第二次生成的图挂到上一轮末尾、上一轮容量被
		   改写」。现在缺 endedAt 就用 node.startedAt + 这个档位封顶。
		   0.9.4 I-c（docs/0.9.4-exploration.md §B 第 10 行 + §F #R-3 已裁定按 RUN_BAND）：这一档从
		   旧值 120_000 抬到 RUN_BAND，并且【刻意不再与 LIVE_ANCHOR_BEFORE_MS 同档】。旧口径 120s 的前提是
		   「一次正常生成也在 120s 之内」，这个前提在 0.9.4 之后不成立：服务端等待上限就是 lib/runtime.js
		   那枚 DEFAULT_COMFY_JOB_TIMEOUT_MS（15 分钟；两段式视频两段各计时 ⇒ 一次调用最坏 30 分钟）。
		   而 endedAt 缺失的回合恰恰就是【正在跑的这一回合】（turn/end 还没发出来），120s 的封顶会把跑到
		   第 2 分钟之后的每一抽判成「不是本回合」⇒ 内联画廊中途瞎掉：这条兜底最需要生效的场合，正是
		   旧档位最先失效的场合。
		   0.9.4 I-e（R-c 口径纠偏）：RUN_BAND 的【基数】从「表单窗 4 抽」纠正为【工具路 COUNT_MAX(8)】。
		   工具路真正的抽数闸是 lib/settings.js 的 COUNT_MAX = 8（经 lib/runtime.js 的 resolveDrawCount 生效，
		   也是 index.js 那四条 zod `.max(COUNT_MAX)` 的同一枚常量）；lib/outpaint.js 里那张扩图表单的
		   countMax = 4 只约束【表单那条路】，不是工具路的上限 —— 之前按 4 推 RUN_BAND 就是把表单窗当成了
		   工具路。count > 1 是【顺序】提交（docs/0.9.x-backlog.md:254）、每发各自计 15 分钟 ⇒ 单次调用的最坏
		   跨度 = 8 × 15 = 120 分钟。新档 = RUN_BAND = COUNT_MAX(8) × 作业上限(15min) + 收尾余量(2min)
		   = 7_320_000（122 分钟）：第一抽与最后一抽落盘之间能隔整整 120 分钟，按旧的 4 抽口径（62 分钟）会把
		   comfy_generate / comfy_edit 选 5–8 抽时早几抽的顺序落盘剪出这一回合。
		   同源的是【口径】不是【引用】：GALLERY_WINDOW_AFTER_MS / GALLERY_FALLBACK_BEFORE_MS /
		   LIVE_NO_ANCHOR_SPAN_MS 各写一份同样的字面量 —— 它们在不同的取块区间里（夹具按标记切源码，
		   跨块引用会让 new Function 抛 ReferenceError），同源由 tests/gallery_fixture_test.cjs 与
		   tests/verify-gallery-round-scope.mjs 里的公式钉兜住：改数值必须连那两处钉一起改。
		   LIVE_ANCHOR_BEFORE_MS（回合尾那条实时行）【不跟着抬】：它管的是下界余量，主路下界另有前一回合
		   收尾时间（F-34），放宽它只会把上一回合的产物挂进本轮（t19 那条 finding 的场景）。两条窗方向相反，
		   旧值撞在一起是巧合不是设计 —— tests/verify-gallery-round-scope.mjs 里那条「同档」钉已按此改写。
		   代价（这条兜底换的仍然是「少挂」而不是「串轮」，只是换得少了）：三件套（callId / turnId /
		   origin）全缺、且本回合清单里一条 callId 都没有的来源，122 分钟内都可能被算进这一回合。
		   0.9.3+ 的【工具路】作业一定带 callId + attempt.index（lib/runtime.js:4225-4230 busJobAttribution），
		   表单直跑那次 exec 不带（lib/runtime.js:4322-4323、lib/outpaint.js:2116：callId / turnId 全空串）——
		   所以走这条兜底的是旧服务端载荷与表单直跑那批，不是工具路主路。 */
		const INLINE_SCOPE_OPEN_MS = 7_320_000; // RUN_BAND：COUNT_MAX(8) × 15min + 2min（见上面那段）
		/* 0.7.1 需求①：来源带了 callId、本回合的 ComfyUI 清单里却一条 callId 都没有时（宿主没交 callId、
		   或这一回合的 tool/call 被裁窗），不按宽时间带兜底，改按「这条抽张【开始】的时刻离本回合的调用
		   证据有多远」判，只留 5s 容差：时钟抖动 + SSE 抖动用不完 5s，而两次任务只隔几秒时，宽窗口正是
		   把后一轮产物吃进前一轮的那道缝（见 inlineSourceInTurn 的 1b）。
	   0.9.4 I-c：【不动】（5s），而且它正是上面那条宽档的对照面 —— 长作业时代越宽的兜底带，越需要这条
	   「只认 5s 内调用证据」的窄门来防串轮；放宽宽带的代价就是靠它兜住。 */
		const INLINE_CALL_NEAR_MS = 5000;
		// 内联画廊渲染出来之后，同一回合尾巴上那条「本次运行 · 未归档」实时行就收起，否则同一批图在同一
		// 屏里出现两次。渲染器挂载时认领、卸载时释放（历史窗口把节点挤掉时自动退回原来的形态）。
		const inlineGalleryTurns = new Set();
		const inlineGalleryListeners = new Set();
		let inlineGalleryVersion = 0;
		const inlineGalleryTurnKey = (sessionId, turn) => `${sessionId ?? ""}|${turn ?? ""}`;
		const notifyInlineGallery = () => {
			inlineGalleryVersion += 1;
			for (const listener of inlineGalleryListeners) {
				try {
					listener();
				} catch {
					// 一个订阅者炸了不拖累其它订阅者
				}
			}
		};
		const claimInlineGalleryTurn = (sessionId, turn) => {
			if (turn === null || turn === undefined || turn === "") return false;
			const key = inlineGalleryTurnKey(sessionId, turn);
			if (inlineGalleryTurns.has(key)) return true;
			inlineGalleryTurns.add(key);
			notifyInlineGallery();
			return true;
		};
		const releaseInlineGalleryTurn = (sessionId, turn) => {
			const key = inlineGalleryTurnKey(sessionId, turn);
			// 释放这一回合时，把「这一屏画过哪些文件」一起清掉 —— 回合尾的交付行要能原样回来。
			const dropped = inlineGalleryTurns.delete(key);
			const cleared = inlineGalleryShown.delete(key);
			if (dropped || cleared) notifyInlineGallery();
		};
		const hasInlineGalleryTurn = (sessionId, turn) =>
			turn === null || turn === undefined || turn === "" ? false : inlineGalleryTurns.has(inlineGalleryTurnKey(sessionId, turn));
		const subscribeInlineGalleryTurns = (listener) => {
			inlineGalleryListeners.add(listener);
			return () => inlineGalleryListeners.delete(listener);
		};
		const inlineGalleryVersionOf = () => inlineGalleryVersion;
		/* 0.5.0 t14：这一屏内联画廊【真正画出来的】那些文件路径，记在同一把回合键上。回合尾的交付行
		   按这份清单去重：t4 的 inlineTurn 门只收起「本次运行 · 未归档」那条实时行，0.4.x 既有的
		   「本回合生成的 ComfyUI 产物」那一行照样把同一批图再画一遍（m00003 抱怨的同一屏两处）。
		   记的是渲染器交出去那一份，不是回合账本本身：0.8.6 起内联那一格读的是回合持久事实账本（inlineArtifactLedger，
		   不按时窗剪，全局上限 INLINE_LEDGER_CAP=96、每回合 INLINE_LEDGER_ROWS_MAX=24），清单跟着账本走；产物带那 25 分钟
		   窗口只管 dock / 实时条 / 托盘，不再决定这一格空不空 —— 去重不能把图变没，也不该因为窗口过期
		   把「本回合生成的 ComfyUI 产物」那一行再放回来（重开会话且那几项作业已被宿主持久记录淘汰时除外）。 */
		const inlineGalleryShown = new Map(); // 回合键 → 去重后的路径数组
		const INLINE_GALLERY_NO_FILES = []; // 没这一项时回同一个引用，订阅方 setState 不会白渲染一次
		const inlineGalleryShownFiles = (sessionId, turn) => {
			if (turn === null || turn === undefined || turn === "") return INLINE_GALLERY_NO_FILES;
			const listed = inlineGalleryShown.get(inlineGalleryTurnKey(sessionId, turn));
			return Array.isArray(listed) ? listed : INLINE_GALLERY_NO_FILES;
		};
		/* 0.7.1 需求①（docs/0.7.1-design.md §1.2 P2 / §1.5-3）：同一条路径只归最早认领它的那个回合。
		   归属降级时 turn7 与 turn8 会把同一张图各自认领一次（两份清单里都有它），两轮的容量都把它算进
		   去、回合尾的去重清单也跟着串（探针里的 shown(turn7)=a2,a3,a3,b1 | shown(turn8)=a3,b1）。写清单
		   之前先问一句「这条 path 是不是已经被更早的回合登记过」，是就不计入本回合 —— 先到先得。
		   回合号拿不到数字就不硬判（退回旧行为）：渲染器只在 claimedTurn 是安全整数时才 publish，
		   这条只用来兜「脏 turn 不该炸」的老约束。 */
		const inlineGalleryClaimedEarlier = (sessionId, turn, file) => {
			const mine = Number(turn);
			if (!Number.isFinite(mine)) return false;
			const session = String(sessionId ?? "");
			for (const [key, listed] of inlineGalleryShown) {
				if (!Array.isArray(listed) || listed.includes(file) !== true) continue;
				const cut = key.lastIndexOf("|");
				if (cut <= 0 || key.slice(0, cut) !== session) continue;
				const other = Number(key.slice(cut + 1));
				if (Number.isFinite(other) && other < mine) return true;
			}
			return false;
		};
		// 渲染器每帧都可能重算一遍格子，只有清单真的变了才惊动订阅者（否则形成渲染环）。
		const publishInlineGalleryShown = (sessionId, turn, files) => {
			if (turn === null || turn === undefined || turn === "") return false;
			const key = inlineGalleryTurnKey(sessionId, turn);
			const clean = [];
			const seenFiles = new Set();
			for (const file of Array.isArray(files) ? files : []) {
				if (typeof file !== "string" || file === "" || seenFiles.has(file)) continue;
				if (inlineGalleryClaimedEarlier(sessionId, turn, file)) continue; // 0.7.1：更早的回合已认领它，不再计入本回合容量
				seenFiles.add(file);
				clean.push(file);
			}
			const before = inlineGalleryShown.get(key);
			if (before === undefined && clean.length === 0) return false; // 本来就没有，也不用惊动订阅者
			if (before !== undefined && before.join("|") === clean.join("|")) return false;
			if (clean.length === 0) inlineGalleryShown.delete(key);
			else inlineGalleryShown.set(key, clean);
			notifyInlineGallery();
			return true;
		};
		// 一轮里所有文件（按轮序，脏值剔掉、去重交给 publish）——渲染器交格子和交清单同一口径。
		const inlineGalleryRoundFiles = (rounds) => {
			const files = [];
			for (const round of Array.isArray(rounds) ? rounds : []) {
				for (const file of Array.isArray(round && round.files) ? round.files : []) files.push(file);
			}
			return files;
		};
		// Definition + 渲染器是否真的挂上了：apply() 里两边都注册成功才置真。ComfyProgress 据此决定
		// dialog 下 dock 还出不出窗格 —— 没挂上（宿主没有 uiConversation 服务）就退回原来的在飞窗格，
		// 不让 dock 变成空白。
		let inlineGalleryRegistered = false;
		const setInlineGalleryRegistered = (on) => {
			inlineGalleryRegistered = on === true;
		};
		const inlineGalleryReady = () => inlineGalleryRegistered;
		// Definition 的状态折叠。start 与 update 共用这一个函数：宿主重放一个 Context 时会先
		// start(matches[0]) 再逐条 update（CONV:2965 / 2971），同一个事件序列必须折叠出同一个 state。
		// 任何事件都不抛 —— start/update 返回非对象会被 requireState 直接抛掉（备忘录 L4）。
		const galleryInit = () => ({ turn: null, anchorSeq: null, startedAt: null, endedAt: null, closed: false, comfy: [] });
		const galleryEventTurn = (event) => {
			const raw = event && event.data ? event.data.turn : Number.NaN;
			const turn = Number(raw);
			return Number.isSafeInteger(turn) && turn >= 0 ? turn : null;
		};
		// 流式里最早能认出「这是一次 ComfyUI 生成」的信号：assistant/live-chunk 的 tool-call-delta 带上
		// chunk.name（CHAT:10150-10157 里宿主自己也是靠这个字段建 root call 的）。真 tool/call 事件要等
		// 参数流完才落地，晚一拍。
		const galleryChunkTool = (event) => {
			const chunk = event && event.data ? event.data.chunk : null;
			if (!chunk || chunk.type !== "tool-call-delta") return "";
			return typeof chunk.name === "string" ? chunk.name : "";
		};
		function galleryFold(state, event) {
			const base = state ?? galleryInit();
			const turn = galleryEventTurn(event);
			if (turn === null) return base;
			const time = Number.isFinite(Number(event.time)) ? Number(event.time) : null;
			// 0.5.0 真机第 49 轮：锚点不再取 turn/start 的 seq。宿主把用户的可见消息渲染成一个
			// anchorSeq = user/message.seq 的 chat node（CHAT:9844-9894），而 turn/start 永远排在它
			// 前面（真机 ledger：turn/start seq=4 → step/start 6 → user/message 8）——照 turn/start
			// 锚就会把画廊顶到用户这轮发言的上面，正是用户要修的「在会话顶端」。
			// 我们最早能确认「这轮真的在生成 ComfyUI 内容」的时刻就是第一条 comfy 证据
			// （assistant/live-chunk 的 tool-call-delta，或真 tool/call）：那个事件的 seq 必然在
			// user/message 之后，锚在它上面 ⇒ 画廊落在用户发言下方、助手正文之前/之间。
			const next = base.turn === null ? { ...base, turn, startedAt: time } : base;
			const anchorAt = (state) =>
				state.anchorSeq === null && Number.isFinite(Number(event.seq)) ? { ...state, anchorSeq: Number(event.seq) } : state;
			const type = event ? event.type : "";
			if (type === "turn/end") return { ...next, closed: true, endedAt: time === null ? next.endedAt : time };
			if (type === "assistant/live-chunk") {
				const name = galleryChunkTool(event);
				if (!GALLERY_TOOL_NAMES.has(name) || next.comfy.some((entry) => entry.name === name)) return next;
				return { ...anchorAt(next), comfy: [...next.comfy, { callId: "", name, when: time === null ? 0 : time }] };
			}
			if (type === "tool/call") {
				const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
				if (!GALLERY_TOOL_NAMES.has(name)) return next;
				const rawCallId = event.data ? event.data.callId : undefined;
				const callId = rawCallId === undefined || rawCallId === null ? "" : String(rawCallId);
				if (callId !== "" && next.comfy.some((entry) => entry.callId === callId)) return next;
				// 先到的 tool-call-delta 只带工具名；真 tool/call 落地就把那一条升级成带 callId 的，
				// 不追加第二条（否则同一次生成会出现两个标题）。
				const slot = next.comfy.findIndex((entry) => entry.callId === "" && entry.name === name);
				const comfy = slot < 0
					? [...next.comfy, { callId, name, when: time === null ? 0 : time }]
					: next.comfy.map((entry, index) =>
							index === slot ? { callId, name, when: Number(entry.when) || (time === null ? 0 : time) } : entry,
						);
				return { ...anchorAt(next), comfy };
			}
			/* m03038①：工具这一轮报错（模型撞错参数、宿主再重试）时，把这枚条目标成 failed。
			   不标的话它永远留在 comfy 清单里，下面的补格循环会为它补一个「准备中」占位轮 ——
			   真机上就是首轮一次生成出现「两层画廊」，重试成功的那次落在第二层，回合结束才折回一层。 */
			if (type === "tool/result") {
				const data = event.data && typeof event.data === "object" ? event.data : {};
				const failed =
					data.ok === false ||
					(typeof data.error === "string" && data.error !== "") ||
					data.state === "error" ||
					data.state === "canceled";
				if (!failed) return next;
				const name = typeof data.name === "string" ? data.name : "";
				const rawCallId = data.callId;
				const callId = rawCallId === undefined || rawCallId === null ? "" : String(rawCallId);
				// callId 是权威键（宿主 tool/result 一定带）；拿不到才退回「同名且还没升级出 callId」那条。
				const hit = (entry) =>
					callId !== ""
						? entry.callId === callId
						: GALLERY_TOOL_NAMES.has(name) && entry.callId === "" && entry.name === name;
				if (!next.comfy.some(hit)) return next;
				return { ...next, comfy: next.comfy.map((entry) => (hit(entry) ? { ...entry, failed: true } : entry)) };
			}
			return next;
		}
		// 没有 ComfyUI 生成工具的回合不出节点（纯文本回合、别的插件的回合都不该多一块容器）。
		const galleryNodeValue = (state) =>
			state === null || state === undefined || state.turn === null || state.comfy.length === 0
				? null
				: {
						turn: state.turn,
						anchorSeq: Number.isFinite(state.anchorSeq) ? state.anchorSeq : 0,
						startedAt: state.startedAt,
						endedAt: state.endedAt,
						closed: state.closed,
						comfy: state.comfy,
					};
		// 节点交出去之后不能再收回：历史窗口把 Match 挤出去、buildViewNode 转脸返回 null，宿主会抛
		// `withdrew materialized target … use hidden visibility`（CONV:3204，备忘录 L5）。所以记下交过
		// 节点的 Context，之后再没数据就交一个同 key 的 visibility:"hidden" 节点，把收回改成隐藏。
		const inlineGalleryMaterialized = new WeakMap();
		/* 读回宿主 turn location 上我们自己发布的那条数据。0.5.0 真机第 46 轮的关键修正：
		   context.start.location 是 {kind:"turn"|"step", turn, step?}，数据表挂在 **location.turn.data**
		   （turn 对象上），而 data.get(KIND) 直接返回发布时的 value —— 不是 {owner,value} 信封。
		   照抄宿主 turn-tail 的取法（CHAT:10666-10669、CHAT:11161），写成 helper 供画廊与 TTS 表共用。 */
		const turnDataOf = (context) => {
			const location =
				context && context.start && context.start.location
					? context.start.location
					: context && context.matches && context.matches[0]
						? context.matches[0].location
						: null;
			const turn = location && (location.kind === "turn" || location.kind === "step") ? location.turn : null;
			const store = turn && turn.data && typeof turn.data.get === "function" ? turn.data : null;
			return { location, store };
		};
		function comfyGalleryDefinition() {
			const match = (event) => {
				const type = event ? event.type : "";
				if (type !== "turn/start" && type !== "turn/end" && type !== "tool/call" && type !== "assistant/live-chunk") return null;
				if (type === "assistant/live-chunk" && !GALLERY_TOOL_NAMES.has(galleryChunkTool(event))) return null;
				const turn = galleryEventTurn(event);
				if (turn === null) return null;
				// 一律 role:"start"（备忘录 L2）：历史窗口可能从回合中间开始喂事件，首条 Match 若不是
				// start，之后真正的 turn/start 会撞上 `received an update before its start Match`
				// （CONV:2877 / 2961）。已经 started 的 Context 再来 role:"start" 的 Match 只走 update
				// 分支 —— CONV:2874 的 starting 要求 context.start === undefined。
				return { id: String(turn), role: "start" };
			};
			return {
				kind: GALLERY_NODE_KIND,
				target: "chat",
				match,
				start: (_context, matched) => galleryFold(galleryInit(), matched.event),
				update: (context, matched) => galleryFold(context.state, matched.event),
				buildLocationData: (context, scope) => {
					if (scope !== "turn") return null;
					const value = galleryNodeValue(context.state);
					// L8：key 必须等于 Definition kind、kind 必须等于 scope、turn 是非负整数
					// （CONV:3210-3219）。
					return value === null ? null : { kind: "turn", turn: value.turn, key: GALLERY_NODE_KIND, value };
				},
				buildViewNode: (context) => {
					// 读回 buildLocationData 落到 turn location 上的那一条（照抄宿主 turn-tail 的写法，
					// CHAT:11160-11163），不要自己再算一遍 anchorSeq。
					const { location, store } = turnDataOf(context);
					const published = store ? store.get(GALLERY_NODE_KIND) : undefined;
					const value = published === undefined || published === null ? null : published;
					if (value === null) {
						if (inlineGalleryMaterialized.get(context) !== true) return null;
						return {
							key: context.key,
							kind: GALLERY_NODE_KIND,
							id: context.id,
							target: "chat",
							anchorSeq: GALLERY_ANCHOR_OFFSET,
							location: location ?? { kind: "unresolved" },
							visibility: "hidden",
							groupTree: "turn",
							data: null,
						};
					}
					inlineGalleryMaterialized.set(context, true);
					// L1：node.key 必须等于 context.key（CONV:3139）。groupTree:"turn" 让这一行不属于
					// 过程组 ⇒ 回合结束后也不会被 foldCompletedTurns 折起来（CHAT:175-189 / 3733 / 3753），
					// 这正是 A1 做不到、必须走 A2 的那件事。
					return {
						key: context.key,
						kind: GALLERY_NODE_KIND,
						id: context.id,
						target: "chat",
						anchorSeq: value.anchorSeq + GALLERY_ANCHOR_OFFSET,
						location,
						visibility: "visible",
						groupTree: "turn",
						data: value,
					};
				},
			};
		}
		/* TTS 表单的 A2 折叠态：一个回合里可能调多次 comfy_tts_form，就按 callId 记成一张 list，
		   每个 call 渲染一张独立的表（各自勾选、各自提交）。没有任何 comfy_tts_form 的回合不出节点。 */
		const ttsFormInit = () => ({ turn: null, anchorSeq: null, calls: [] });
		function ttsFormFold(state, event) {
			const base = state ?? ttsFormInit();
			const turn = galleryEventTurn(event);
			if (turn === null) return base;
			// 与画廊同一处修正（0.5.0 真机第 49 轮）：锚点取第一条 comfy_tts_form 的 tool/call
			// seq，而不是 turn/start 的 seq —— 后者排在用户发言（user/message）前面，会把勾选表
			// 顶到会话顶端；tool/call 一定发生在用户发言之后。
			const next = base.turn === null ? { ...base, turn } : base;
			if (!event || event.type !== "tool/call") return next;
			const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
			if (name !== TTS_FORM_TOOL_NAME) return next;
			const rawCallId = event.data ? event.data.callId : undefined;
			const callId = rawCallId === undefined || rawCallId === null ? "" : String(rawCallId);
			if (callId !== "" && next.calls.some((call) => call.callId === callId)) return next;
			const argsRaw = typeof event.data.arguments === "string" ? event.data.arguments : "";
			const anchorSeq =
				next.anchorSeq === null && Number.isFinite(Number(event.seq)) ? Number(event.seq) : next.anchorSeq;
			return { ...next, anchorSeq, calls: [...next.calls, { callId, argsRaw }] };
		}
		const ttsFormNodeValue = (state) =>
			state === null || state === undefined || state.turn === null || state.calls.length === 0
				? null
				: {
						turn: state.turn,
						anchorSeq: Number.isFinite(state.anchorSeq) ? state.anchorSeq : 0,
						calls: state.calls,
					};
		const ttsFormMaterialized = new WeakMap();
		function comfyTtsFormDefinition() {
			const match = (event) => {
				const type = event ? event.type : "";
				// 必须从 turn/start 就认领这个回合（0.5.0 真机第 45 轮）：只认 tool/call 的话，
				// Context 的 start.location 会落在 step 上（tool/call 是 step 级事件），
				// buildLocationData 拿到的 scope 就是 "step" 而不是 "turn" ⇒ 返回 null ⇒ 节点根本
				// 不 materialize（__dshComfyLastTtsFormNode 一直是 undefined）。turn/start 的
				// location 才是 turn 级；tool/call 之后以「role:start 其实是 update」的方式折进来。
				if (type !== "turn/start" && type !== "turn/end" && type !== "tool/call" && type !== "assistant/live-chunk") return null;
				if (type === "tool/call") {
					const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
					if (name !== TTS_FORM_TOOL_NAME) return null;
				}
				const turn = galleryEventTurn(event);
				if (turn === null) return null;
				// 与画廊同理：一律 role:"start"（历史窗口可能从回合中间开始喂事件）。首个 match
				// 若恰好是 tool/call（重放从回合中途开始），也会退化成 step 级 —— 这时宁可不出节点，
				// 也不要把节点挂到 step 上再被宿主拒掉。
				try {
					window.__dshComfyTtsFormMatch = (window.__dshComfyTtsFormMatch ?? 0) + 1;
					window.__dshComfyTtsFormLastMatchType = type;
				} catch {
					// 诊断写入失败不影响匹配
				}
				return { id: String(turn), role: "start" };
			};
			return {
				kind: TTS_FORM_NODE_KIND,
				target: "chat",
				match,
				start: (_context, matched) => ttsFormFold(ttsFormInit(), matched.event),
				update: (context, matched) => ttsFormFold(context.state, matched.event),
				buildLocationData: (context, scope) => {
					if (scope !== "turn") return null;
					const value = ttsFormNodeValue(context.state);
					return value === null ? null : { kind: "turn", turn: value.turn, key: TTS_FORM_NODE_KIND, value };
				},
				buildViewNode: (context) => {
					try {
						window.__dshComfyTtsFormBuild = (window.__dshComfyTtsFormBuild ?? 0) + 1;
					} catch {
						// 诊断写入失败不影响构建
					}
					const { location, store } = turnDataOf(context);
					const published = store ? store.get(TTS_FORM_NODE_KIND) : undefined;
					const value = published === undefined || published === null ? null : published;
					if (value === null) {
						if (ttsFormMaterialized.get(context) !== true) return null;
						return {
							key: context.key,
							kind: TTS_FORM_NODE_KIND,
							id: context.id,
							target: "chat",
							anchorSeq: TTS_FORM_ANCHOR_OFFSET,
							location: location ?? { kind: "unresolved" },
							visibility: "hidden",
							groupTree: "turn",
							data: null,
						};
					}
					ttsFormMaterialized.set(context, true);
					return {
						key: context.key,
						kind: TTS_FORM_NODE_KIND,
						id: context.id,
						target: "chat",
						anchorSeq: value.anchorSeq + TTS_FORM_ANCHOR_OFFSET,
						location,
						visibility: "visible",
						groupTree: "turn",
						data: value,
					};
				},
			};
		}
		/* 0.9.0 需求②（T3/C1）：扩图表的 A2 折叠态，跟 ttsFormFold 同一个形状 —— 一个回合里调多次
		   comfy_outpaint 就按 callId 记成一张 list，每个 call 渲染一张独立的表（各自改参数、各自提交、
		   各自一份「已提交」态）。没有任何 comfy_outpaint 调用的回合不出节点，也不会跟 TTS 表抢位置
		   （kind / tool 名都不同名，materialize 各走各的 WeakMap）。 */
		const outpaintFormInit = () => ({ turn: null, anchorSeq: null, calls: [] });
		/* 0.9.0 t31（用户验收：「工具报错时不要发出扩图编辑工具」）：给这张表补上失败过滤。谓辞照抄
		   画廊先例（本文件 :431-452，m03038① 那一版），再补宿主 tool/result 的另一路形状 ——
		   @deepseek-ai/dsh-client-ui-chat lib/client.js:10178-10198（rootResult）证明该事件的
		   event.data.message = { source:{callId}, content, isError }，外加可选 event.data.error / meta。
		   本插件的工具报错时不一定标 isError（路由回的是 {ok:false,error:"…"} 文本，宿主照样当正常结果
		   喂给模型），所以结果文本也要判。失败标记只来自事件流 ⇒ 刷新 / 历史重放能重建同一结论。 */
		const outpaintResultTextOf = (content) => {
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return "";
			const parts = [];
			for (const block of content) {
				if (typeof block === "string") parts.push(block);
				else if (block && typeof block.text === "string") parts.push(block.text);
			}
			return parts.join("\n");
		};
		const outpaintPayloadFailedText = (text) => {
			if (text === "") return false;
			const trimmed = text.trim();
			if (trimmed.startsWith("{")) {
				try {
					const parsed = JSON.parse(trimmed);
					if (parsed && typeof parsed === "object") {
						return parsed.ok === false || (typeof parsed.error === "string" && parsed.error !== "");
					}
				} catch {
					// 不是纯 JSON（前后还裹了说明文字），退回形状探针
				}
			}
			return /"(?:ok|success)"\s*:\s*false/.test(text) || /"error"\s*:\s*"[^"]/.test(text);
		};
		const outpaintResultFailedOf = (event) => {
			const data = event && event.data && typeof event.data === "object" ? event.data : {};
			if (data.ok === false) return true;
			if (typeof data.error === "string" && data.error !== "") return true;
			if (data.state === "error" || data.state === "canceled") return true;
			const message = data.message && typeof data.message === "object" ? data.message : null;
			if (message !== null && message.isError === true) return true;
			const content = message !== null ? message.content : data.output === undefined ? data.content : data.output;
			return outpaintPayloadFailedText(outpaintResultTextOf(content));
		};
		const outpaintResultCallIdOf = (event) => {
			const data = event && event.data && typeof event.data === "object" ? event.data : {};
			const direct = data.callId === undefined || data.callId === null ? "" : String(data.callId);
			if (direct !== "") return direct;
			const message = data.message && typeof data.message === "object" ? data.message : null;
			const source = message !== null && message.source && typeof message.source === "object" ? message.source : null;
			return source === null || source.callId === undefined || source.callId === null ? "" : String(source.callId);
		};
		/* 0.9.2 ②（真机②）：这张可编辑预览表【只给 preview 那一次调用】挂。
		   真机现象：一次 comfy_outpaint 出图，界面上会挂出一整张控件表；跑好几次就挂好几次。
		   根因不在服务端（服务端只有 preview:true 才回预览载荷，index.js:2401），而是这条 fold 只看
		   「有没有一条成功的 comfy_outpaint call」，从不看那次调用的 preview 旗标 ⇒ 每条跑图成功也照挂。
		   词表仍然只有 outpaintPreviewFlagOf 那一份（:9881，与内核 lib/outpaint.js:123 的 outpaintFlag 同源）：
		   缺省 / false / "false" ⇒ 不是预览；true / "true" / "1" / "yes" / "on" ⇒ 是预览。
		   argsRaw 是宿主流式记下的参数原文，可能截断或非法 JSON ⇒ parse 不动就退一条只探 preview 键的正则，
		   探不到就当【不是预览】（保守：不挂表，走通用结果视图），绝不把跑图那次当成待填的表单。 */
		const outpaintFormPreviewCallOf = (argsRaw) => {
			const text = typeof argsRaw === "string" ? argsRaw.trim() : "";
			if (text === "" || !text.includes("preview")) return false;
			try {
				const parsed = JSON.parse(text);
				return outpaintPreviewFlagOf(parsed && typeof parsed === "object" && parsed !== null ? parsed.preview : undefined) === true;
			} catch {
				return /"preview"\s*:\s*(?:true|"true"|"1"|"yes"|"on")\b/iu.test(text);
			}
		};
		function outpaintFormFold(state, event) {
			const base = state ?? outpaintFormInit();
			const turn = galleryEventTurn(event);
			if (turn === null) return base;
			// 锚点取第一条 comfy_outpaint 的 tool/call seq（跟 TTS 同一处修正，0.5.0 真机第 49 轮）：
			// turn/start 排在用户发言前面，会把表顶到会话顶端。
			const next = base.turn === null ? { ...base, turn } : base;
			/* 0.9.0 t31：tool/result 只用来给已有的 call 打 failed 标记，不新增条目、不改顺序、不改去重。
			   callId 是权威键；拿不到才退回「同名且还没交 callId」那一条（画廊先例同款兜底）。 */
			if (event && event.type === "tool/result") {
				if (!outpaintResultFailedOf(event)) return next;
				const callId = outpaintResultCallIdOf(event);
				const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
				const hit = (call) =>
					callId !== "" ? call.callId === callId : call.callId === "" && name === OUTPAINT_FORM_TOOL_NAME;
				if (!next.calls.some(hit)) return next;
				return { ...next, calls: next.calls.map((call) => (hit(call) ? { ...call, failed: true } : call)) };
			}
			if (!event || event.type !== "tool/call") return next;
			const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
			if (name !== OUTPAINT_FORM_TOOL_NAME) return next;
			const rawCallId = event.data ? event.data.callId : undefined;
			const callId = rawCallId === undefined || rawCallId === null ? "" : String(rawCallId);
			if (callId !== "" && next.calls.some((call) => call.callId === callId)) return next;
			const argsRaw = typeof event.data.arguments === "string" ? event.data.arguments : "";
			/* 0.9.2 ②（真机②）：不是 preview 的那一次（缺省 / false / 读不出来）根本不进这份 fold ⇒
			   通用结果视图（回执文本 + 产物画廊）照旧，界面上不再挂出一张「等着用户填」的可编辑表；
			   锚点也不为它挪。判定用 outpaintFormPreviewCallOf（词表 = outpaintPreviewFlagOf 那一份，
			   与内核 lib/outpaint.js:123 的 outpaintFlag 同源：outpaintFlag(undefined/null/false).value === false）。 */
			if (outpaintFormPreviewCallOf(argsRaw) !== true) return next;
			const anchorSeq =
				next.anchorSeq === null && Number.isFinite(Number(event.seq)) ? Number(event.seq) : next.anchorSeq;
			return { ...next, anchorSeq, calls: [...next.calls, { callId, argsRaw }] };
		}
		/* 0.9.0 t31：failed 的 call 不进 data ⇒ 那张表根本不出（同回合里成功那几条照常出，顺序与去重不变）。
		   全失败时 calls 为空 ⇒ 这里返回 null，已经 materialize 过的 Context 走 buildViewNode 既有的
		   visibility:"hidden" 那条路（宿主不许收回已交出的节点，见上面 :467-470 的备忘），界面上不留空容器。 */
		const outpaintFormNodeValue = (state) => {
			if (state === null || state === undefined || state.turn === null) return null;
			const calls = state.calls.filter((call) => call.failed !== true);
			if (calls.length === 0) return null;
			return {
				turn: state.turn,
				anchorSeq: Number.isFinite(state.anchorSeq) ? state.anchorSeq : 0,
				calls,
			};
		};
		const outpaintFormMaterialized = new WeakMap();
		function comfyOutpaintFormDefinition() {
			const match = (event) => {
				const type = event ? event.type : "";
				// 同 TTS：必须从 turn/start 就认领这个回合，否则 Context 的 start.location 落在 step 上
				// （tool/call 是 step 级事件）⇒ buildLocationData 的 scope 不是 "turn" ⇒ 返回 null ⇒
				// 节点根本不 materialize。
				// 0.9.0 t31：也认领 tool/result —— 失败过滤全靠它（宿主那条事件带 message.source.callId
				// 与 isError，见 @deepseek-ai/dsh-client-ui-chat lib/client.js:10178-10198）。这条事件不带
				// 工具名，所以先收下、由 outpaintFormFold 按 callId 落到本回合已有的 call 上；对不上就原样返回。
				if (type !== "turn/start" && type !== "turn/end" && type !== "tool/call" && type !== "tool/result") return null;
				if (type === "tool/call") {
					const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
					if (name !== OUTPAINT_FORM_TOOL_NAME) return null;
				}
				const turn = galleryEventTurn(event);
				if (turn === null) return null;
				try {
					window.__dshComfyOutpaintFormMatch = (window.__dshComfyOutpaintFormMatch ?? 0) + 1;
					window.__dshComfyOutpaintFormLastMatchType = type;
				} catch {
					// 诊断写入失败不影响匹配
				}
				return { id: String(turn), role: "start" };
			};
			return {
				kind: OUTPAINT_FORM_NODE_KIND,
				target: "chat",
				match,
				start: (_context, matched) => outpaintFormFold(outpaintFormInit(), matched.event),
				update: (context, matched) => outpaintFormFold(context.state, matched.event),
				buildLocationData: (context, scope) => {
					if (scope !== "turn") return null;
					const value = outpaintFormNodeValue(context.state);
					return value === null ? null : { kind: "turn", turn: value.turn, key: OUTPAINT_FORM_NODE_KIND, value };
				},
				buildViewNode: (context) => {
					try {
						window.__dshComfyOutpaintFormBuild = (window.__dshComfyOutpaintFormBuild ?? 0) + 1;
					} catch {
						// 诊断写入失败不影响构建
					}
					const { location, store } = turnDataOf(context);
					const published = store ? store.get(OUTPAINT_FORM_NODE_KIND) : undefined;
					const value = published === undefined || published === null ? null : published;
					if (value === null) {
						if (outpaintFormMaterialized.get(context) !== true) return null;
						return {
							key: context.key,
							kind: OUTPAINT_FORM_NODE_KIND,
							id: context.id,
							target: "chat",
							anchorSeq: OUTPAINT_FORM_ANCHOR_OFFSET,
							location: location ?? { kind: "unresolved" },
							visibility: "hidden",
							groupTree: "turn",
							data: null,
						};
					}
					outpaintFormMaterialized.set(context, true);
					return {
						key: context.key,
						kind: OUTPAINT_FORM_NODE_KIND,
						id: context.id,
						target: "chat",
						anchorSeq: value.anchorSeq + OUTPAINT_FORM_ANCHOR_OFFSET,
						location,
						visibility: "visible",
						groupTree: "turn",
						data: value,
					};
				},
			};
		}
		/* 同一次抽张的两条来源要认成同一条：SSE 在飞作业上有 promptId，产物带里只有 jobKey
		（顶层那个 `jobKey = ${promptId || id}|${workflow}`）。所以归一出一个比对键：有 promptId 就用，
		没有就从复合 key 里切前半段（ComfyUI 的 promptId 是 UUID，不含 |）。认不成就退回 key 本身，
		最差是那一格出现两次，不会把两轮并成一轮。 */
		const inlinePromptIdOf = (source) => {
			const direct = source ? source.promptId : undefined;
			if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
			if (direct !== undefined && direct !== null && typeof direct !== "object") {
				const text = String(direct);
				if (text !== "") return text;
			}
			const key = source ? source.key : undefined;
			if (typeof key !== "string") return "";
			const cut = key.indexOf("|");
			return (cut > 0 ? key.slice(0, cut) : key).trim();
		};
		/* 一条实时来源 —— SSE 推来的在飞作业，或产物带里已经落定的那一条 —— 归一成同一个形状，
		归属与成轮只读这些字段。服务端 0.5.0 起把 exec.callId / exec.name 摊进 bus job
		（lib/runtime.js 的 busJobAttribution），所以 callId 是权威键：docs/0.5.0-host-contract.md
		§3.4 的裁决是「宿主 exec 有 callId/rootCallId/name 但没有 turn，客户端能把 callId↔turn 对上」。
		直跑重抽的 stand-in exec（index.js retryExec）两样都没有，落回 origin+turnId 那一条规则。 */
		const inlineSourceOf = (source, fromBand) => {
			const state = source && typeof source.state === "string" ? source.state : fromBand === true ? "done" : "";
			const attempt = source && source.attempt && typeof source.attempt === "object" ? source.attempt : null;
			const rawCallId = source ? source.callId : undefined;
			const rawTurnId = source ? source.turnId : undefined;
			return {
				key: String((source && (source.key ?? source.promptId)) ?? ""),
				promptId: inlinePromptIdOf(source),
				callId: rawCallId === undefined || rawCallId === null ? "" : String(rawCallId),
				toolName: source && typeof source.toolName === "string" ? source.toolName : "",
				origin: source && typeof source.origin === "string" ? source.origin : "",
				turnId: typeof rawTurnId === "string" ? rawTurnId : Number.isFinite(rawTurnId) ? String(rawTurnId) : "",
				startedAt: Number(source && source.startedAt) || 0,
				when: Number(source && (source.endedAt ?? source.startedAt)) || 0,
				state,
				running: state !== "done" && state !== "error" && state !== "canceled",
				total: Number((attempt ? attempt.total : source ? source.total : 0)) || 0,
				index: Number((attempt ? attempt.index : source ? source.index : 0)) || 0,
				workflow: source ? String(source.workflow || source.label || "") : "",
				files: Array.isArray(source && source.files) ? source.files.filter((file) => typeof file === "string" && file.trim() !== "") : [],
			};
		};
		/* 归属判定（自上而下，命中即返回）：
		1) 两边都有 callId → 只认这一回合里那几次 ComfyUI 工具调用。这是 0.5.0 的精确路径，别的回合、
		   别的工具（comfy_workflow 之类不产媒体，压根不在 comfy 清单里）的产物一条都混不进来。
		1b) 0.7.1 需求①的反向否决（docs/0.7.1-design.md §1.2 P2 / §1.5-1）：来源带了 callId、本回合清单里
		   却一条 callId 都没有（宿主 tool/call 没交 callId，或这一回合的 turn/start + tool/call 被历史
		   窗口裁掉）时【不能】直接落时间带 —— 那正是「第二次生成的图挂到上一轮末尾、上一轮容量被改写」
		   的通道。改按时刻判：这条抽张【开始】的瞬间必须落在本回合事件窗口内（下界只留 INLINE_CALL_NEAR_MS
		   的时钟容差；上界就是 turn/end，不再加 slack —— turn/end 在工具结果返回之后才发，本回合所有
		   attempt 的开始必然早于它，晚于 turn/end 开始的只能是后一次任务），并且不早于本回合最早的
		   ComfyUI 调用证据 ± 同一容差。对不上就不属于本回合：宁可少挂一格，也不能把后一轮吃进前一轮。
		2) origin === "retry" 且服务端盖了 turnId → 只认那个 turnId 与本回合相等的那批（0.4.x F-34 那套
		   直跑标记）。这条就是「第一轮图混进重抽轮」的正解：上一轮的批次 turnId 也是这个回合，但它归
		   上一轮那个 cluster（下面 inlineCluster 按 attempt.index + 时间切），新一轮只拿自己那批文件。
		   0.7.1：retry 却没带 turnId 的情况不再落时间带 —— 内联画廊本来就按 row.origin !== "retry"
		   把整批重抽挡在外面（见 inlineRoundsFor 的来源过滤，0.5.0 真机第 49 轮），落到时间带只会串轮，
		   不会再有「那一轮一格都不出现」的代价：重抽由回合尾那个重抽块呈现。
		3) 其它带 turnId 的 → 同样只认相等。
		4) 只剩「三件套（callId / turnId / origin）全缺【且】本回合清单里没有任何 callId 证据」才退回
		   时间带：窗口 = 这一回合的首末事件时间 ± INLINE_SCOPE_SLACK_MS，node.endedAt 缺失时用
		   node.startedAt + INLINE_SCOPE_OPEN_MS 封顶（不再是 +Infinity）。这是旧服务端与表单直跑的兜底，
		   不是主路。 */
		function inlineSourceInTurn(source, node) {
			const turn = Number(node && node.turn);
			const comfy = node && Array.isArray(node.comfy) ? node.comfy : [];
			const known = comfy.filter((entry) => entry && entry.callId !== "");
			if (source.callId !== "") {
				if (known.length > 0) return known.some((entry) => entry.callId === source.callId);
				// 1b) 反否决：节点侧一条 callId 证据都没有 ⇒ 走窄带，不落宽时间带（0.7.1 需求①）。
				const began = source.startedAt > 0 ? source.startedAt : source.when;
				const from = Number(node && node.startedAt);
				if (!Number.isFinite(began) || began <= 0) return false;
				if (!Number.isFinite(from) || from <= 0) return false;
				const to = Number(node && node.endedAt);
				const ceiling = Number.isFinite(to) && to > 0 ? to : from + INLINE_SCOPE_OPEN_MS;
				if (began < from - INLINE_CALL_NEAR_MS || began > ceiling) return false;
				const firstCall = comfy.reduce((min, entry) => {
					const when = Number(entry && entry.when);
					return Number.isFinite(when) && when > 0 && (min === 0 || when < min) ? when : min;
				}, 0);
				return firstCall === 0 || began >= firstCall - INLINE_CALL_NEAR_MS;
			}
			if (source.origin === "retry" && source.turnId !== "") return source.turnId === String(turn);
			if (source.turnId !== "") return source.turnId === String(turn);
			// 4) 时间带只留给「三件套全缺 + 本回合没有任何 callId 证据」那两种形状（旧服务端 / 表单直跑）。
			if (known.length > 0 || source.origin !== "") return false;
			const from = Number(node && node.startedAt);
			if (!Number.isFinite(from) || from <= 0) return false;
			const to = Number(node && node.endedAt);
			const upper = Number.isFinite(to) && to > 0 ? to + INLINE_SCOPE_SLACK_MS : from + INLINE_SCOPE_OPEN_MS;
			const when = source.when > 0 ? source.when : source.startedAt;
			return Number.isFinite(when) && when > 0 && when >= from - INLINE_SCOPE_SLACK_MS && when <= upper;
		}
		/* 同一个桶里再切轮。服务端一次 runComfyUI 里每次抽张各有一条 bus job（lib/runtime.js:1150 那个
		for (let attempt = 1; attempt <= count) 把 attemptIndex/attemptTotal 摊进 job.attempt，F-35），
		所以「一轮」不能只看时间：一轮里的第 2 张往往在第 1 张落盘几十秒之后才开始。判据两条：
		- indexAware：attempt.index 回绕（<= 上一条）就是新一轮开始 —— 同一轮里 index 严格递增，
		  重抽第二次点「再来」时 index 从 1 重新开始。这条对 count=1 的连续重抽也成立。
		- 时间：同一桶里间隔超过 INLINE_ROUND_GAP_MS 也切一轮（旧服务端没有 attempt 字段时只有这条）。
		工具调用桶不走这里（见 inlineRoundsFor：同一 callId 就是同一次调用，永远一轮）。 */
		function inlineCluster(sources, indexAware) {
			const stamp = (source) => (source.startedAt > 0 ? source.startedAt : source.when);
			const sorted = [...sources].sort((left, right) => stamp(left) - stamp(right) || left.index - right.index);
			// 0.5.0 真机第 49 轮：只要每条来源都带 attempt.index（服务端 F-35 摊进来的），轮次边界
			// 就只认 index 回绕，不再用时间间隔切 —— count=3 的一轮里三张是串行跑的，每张之间
			// 可能隔几十秒，按时间切会把「一轮三抽」误判成三轮各一抽（用户看到的 3 轮 count=1）。
			// 时间这条只留给没有 attempt 字段的旧服务端。
			const everyIndexed = sorted.every((source) => source.index > 0);
			const clusters = [];
			let current = [];
			for (const source of sorted) {
				if (current.length > 0) {
					const previous = current[current.length - 1];
					const restarted = indexAware === true && source.index > 0 && source.index <= previous.index;
					const drifted = everyIndexed !== true && stamp(source) - stamp(previous) > INLINE_ROUND_GAP_MS;
					if (restarted || drifted) {
						clusters.push(current);
						current = [];
					}
				}
				current.push(source);
			}
			if (current.length > 0) clusters.push(current);
			return clusters;
		}
		/* 成轮：一个 tool call 一轮（多次抽张在同一 callId 下），直跑重抽按上面两条判据各成一轮。
		每一轮自带 files / total —— 「上一轮的图混进这一轮」在结构上就不可能：一份清单里只有这一轮的
		文件。files 按 attempt.index 排序，交给 tileSlotsOf(…, true) 就是「落一张顶一格」的原位填充，
		这就是「有占位格但图不进格」的正解（占位与产物走同一份 attempt 作用域）。 */
		function inlineRoundsFor(snapshot, node, persisted) {
			const turn = Number(node && node.turn);
			if (!Number.isSafeInteger(turn) || turn < 0) return [];
			const comfy = node && Array.isArray(node.comfy) ? node.comfy : [];
			const jobs = snapshot && Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
			const artifacts = snapshot && Array.isArray(snapshot.artifacts) ? snapshot.artifacts : [];
			/* 0.8.6 t5（需求②）：第三路来源 = 这一回合的持久事实账本（inlineLedgerRowsFor 给的，
			   不按 LIVE_ARTIFACT_WINDOW_MS 剪）。产物带到点逐张出局是【实时带】的语义（输入框上方那条
			   实时带与托盘要的就是这个），内联画廊要的却是「这一轮已经落盘的东西」，于是两路并读：
			   产物带排在前面（同一抽它更新），账本兜住掉出产物带窗口（0.9.4 起 25 分钟）的那几张 —— 这就是「图不再一张
			   一张掉到会话底部」那条修法。persisted 不传的旧调用（0.3.0 起的实时那侧）一字不变。 */
			const persistedRows = Array.isArray(persisted) ? persisted : [];
			const sources = [];
			const liveKeys = new Set();
			for (const job of jobs) {
				const source = inlineSourceOf(job, false);
				const id = source.promptId !== "" ? source.promptId : source.key;
				if (id !== "") liveKeys.add(id);
				if (source.files.length > 0 || source.running) sources.push(source);
			}
			const seenRowKeys = new Set();
			for (const artifact of [...artifacts, ...persistedRows]) {
				const source = inlineSourceOf(artifact, true);
				// 同一抽的两条来源（在飞作业 + 产物带）只认作业那条，别把文件数翻倍。比对键用 promptId
				// （产物带那条只有 jobKey，见上面 inlinePromptIdOf），拿不到才退回整条 key。
				const id = source.promptId !== "" ? source.promptId : source.key;
				if (id !== "" && liveKeys.has(id)) continue;
				// 同一抽在产物带与账本里各有一份：按行 key 只认先出现那条（产物带排前 ⇒ 状态更新）。
				if (source.key !== "" && seenRowKeys.has(source.key)) continue;
				if (source.key !== "") seenRowKeys.add(source.key);
				if (source.files.length > 0) sources.push(source);
			}
			const buckets = new Map();
			// 0.5.0 真机第 49 轮：直跑重抽（origin:"retry"）不再进内联画廊。重抽是「这一轮之后
			// 再来一次」，宿主没有新回合可挂，硬塞进本轮画廊就是用户说的「重抽图挤进首轮画廊」；
			// 它们由回合尾的重抽结果块（turnTail，位置在本轮下方）按 receipt / live 卡片渲染。
			for (const source of sources.filter((row) => inlineSourceInTurn(row, node) && row.origin !== "retry")) {
				const bucket =
					source.callId !== "" ? `call:${source.callId}` : source.origin === "retry" ? `retry:${source.turnId}` : source.toolName !== "" ? `tool:${source.toolName}` : "run";
				const rows = buckets.get(bucket);
				if (rows === undefined) buckets.set(bucket, [source]);
				else rows.push(source);
			}
			const rounds = [];
			for (const [bucket, rows] of buckets) {
				// call:桶不再切簇（同一次工具调用的几张抽张本来就是一轮）；其它桶按 attempt.index + 时间切。
				const clusters = bucket.startsWith("call:") ? [rows] : inlineCluster(rows, true);
				for (const cluster of clusters) {
					const ordered = [...cluster].sort((left, right) => left.index - right.index || left.when - right.when);
					const files = [];
					for (const source of ordered) files.push(...source.files);
					const earliest = ordered.reduce((min, source) => {
						const when = source.startedAt > 0 ? source.startedAt : source.when;
						return when > 0 && (min === 0 || when < min) ? when : min;
					}, 0);
					// 格子数：服务端每次抽张都带 attempt.total（lib/runtime.js F-35），直接信它，取一轮里
					// 报得最大的那个。没有那个字段的来源（旧服务端 / 一次给全的产物带）才估一个 —— 估法
					// 不能把 index 加进来，否则一轮三张会被估成 4 格（最后一张 index=3 再加它自己那张）。
					const declared = ordered.reduce((max, source) => {
						const own = source.total > 0 ? source.total : source.files.length + (source.index > 0 ? 1 : 0);
						return Math.max(max, own);
					}, 0);
					/* 0.7.1 需求①（docs/0.7.1-design.md §1.2 P4 / §1.5-2）：给容量补一条不变量
					   total >= files.length。占位语义一点没动 —— 分子分母里的 total 仍是「服务端自报这一轮
					   打算出几张」（一轮里报得最大的那个），这条只保证分母不小于已经落盘的张数。格子那边
					   tileSlotsOf 明确不截断超额的文件（declared < files.length 时格子就是文件数），所以
					   total 比 files.length 小就必然画出用户报的那副样子：标签「4/1 张」、格子却是 4 格。
					   补上之后标签与格子同一口径（格子数还受 PLACEHOLDER_MAX 夹，那是布局上限，另说）。 */
					const total = Math.max(declared, files.length);
					rounds.push({
						key: `${bucket}|${ordered.map((source) => source.key).sort()[0] ?? ""}`,
						bucket,
						retry: ordered.every((source) => source.origin === "retry"),
						toolName: ordered.map((source) => source.toolName).find((name) => name !== "") ?? "",
						running: ordered.some((source) => source.running),
						failed: !ordered.some((source) => source.running) && ordered.some((source) => source.state === "error" || source.state === "canceled"),
						pending: false,
						total,
						files,
						earliest,
					});
				}
			}
			// tool/call 已经到了、SSE 第一帧还没到的那几次生成也要有一格 —— 这才是「回合一开始就生成
			// 画廊」。回合已经关闭还不曾开跑的（工具报错、被取消）不再补格，免得留一张永远填不上的空卡。
			for (const entry of comfy) {
				// m03038①：报错过的条目不再补「准备中」占位轮（重试成功时它就是那层多出来的空画廊）。
				if (!entry || entry.failed === true || node.closed === true) continue;
				/* m03265①：failed 标不上时的兜底 —— 若已经有任何一轮真生成在这条调用之后开始，
				   说明这一条不是「还在等 SSE」，而是失败后被新一轮取代了（模型撞错参数再重试就是
				   这个形状）。不再为它补格，首轮就不会出现两层画廊。真实并行发起的两次调用此刻都
				   还没有任何轮次，仍然各自占位。 */
				const newestRoundStart = rounds.reduce((max, round) => Math.max(max, Number(round.earliest) || 0), 0);
				if (Number(entry.when) > 0 && newestRoundStart > Number(entry.when)) continue;
				const claimed = rounds.some(
					(round) => (entry.callId !== "" && round.bucket === `call:${entry.callId}`) || (entry.callId === "" && round.toolName === entry.name),
				);
				if (claimed) continue;
				rounds.push({
					key: `pending:${entry.callId !== "" ? entry.callId : entry.name}`,
					bucket: entry.callId !== "" ? `call:${entry.callId}` : `tool:${entry.name}`,
					retry: false,
					toolName: entry.name,
					running: true,
					failed: false,
					pending: true,
					// 占位轮的格子数：连 attempt.total 都还没来，先给一格「准备中」。等 SSE 第一帧带着
					// attempt.total 到，这一轮会被同一个 bucket 的真作业接管并按真张数铺开。
					total: 1,
					files: [],
					earliest: Number(node.startedAt) || 0,
				});
			}
			rounds.sort((left, right) => left.earliest - right.earliest);
			let retryRound = 0;
			for (const round of rounds) {
				round.label = round.retry ? `重抽第 ${(retryRound += 1)} 轮` : GALLERY_TOOL_LABELS[round.toolName] ?? round.toolName ?? "生成";
			}
			return rounds;
		}
		/* ---- 0.7.0 需求③⑤：灯箱 reveal / 二采 / 视频缩略图的纯函数（DOM-free，tests/verify-gallery-actions.mjs 直接求值这一段）----
		   这三件事的【判断与文案】全放这里，组件只负责接线：托盘卡片、共享灯箱、内联画廊、回合尾画廊
		   四处共用同一份，避免「一处改了另一处漂移」（0.7.0 的真机抱怨就是二采按钮只有托盘有、文案各写一份）。 */
		const ASSET_REVEAL_ROUTE = "/comfyui/assets/reveal"; // 服务端契约：lib/routes/assets.js 的 ASSET_REVEAL_ROUTE_PATH
		// POST body：只带 path，托管判定全在服务端（未托管 400/404，非 Windows 501，成功 {ok:true}）。
		const assetRevealBodyOf = (path) => ({ path });
		/* 失败那一行必须带 HTTP 状态（用户/队长都靠它定位），服务端给的 error 文案能拿到就一并显示
		   （R1 契约：400 越过托管根 / 404 no such file / 501 unsupported platform）。 */
		const assetRevealFailureNote = (status, errorText) => `在资源管理器中显示失败（HTTP ${Number(status) || 0}${typeof errorText === "string" && errorText !== "" ? `：${errorText}` : ""}）`;
		const assetRevealTransportNote = () => "在资源管理器中显示失败（请求发不出去）";
		// 成功给一句 1.5s 的小提示（R1 契约里标为可选）：灯箱常常一直开着，不能把提示钉在那儿。
		const ASSET_REVEAL_SUCCESS_NOTE = "已在资源管理器中打开";
		const ASSET_REVEAL_SUCCESS_MS = 1500;
		/* 二采按钮的可见性：kind 必须是 video；stage 未知（undefined / null，包括实时「临时」条目和
		   列表请求失败）→ 显示。已确认是二采结果 → 隐藏（再点只是白等几分钟，服务端会直接回 409
		   「该视频已是二采结果」）。与托盘卡片那条判定同源，别再各写一份。
		   0.8.1 需求①（t10）：判据换成【与服务端同一把尺】—— lib/routes/video.js 的 sidecarStageIsTwo
		   用的是 `String(stage).trim() === "2"`，因为 lib/runtime.js 落盘的 sidecar 里 stage 是字符串
		   "1"/"2"（0.8.0 既有格式），画廊那一行透传过来的值也可能是数字 2。客户端只认数字 2 的话，
		   就会出现「路由已经拦了、按钮还挂着」这种最难查的错位：点了才知道白点。 */
		const stage2ButtonVisible = (kind, stage) => kind === "video" && String(stage ?? "").trim() !== "2";
		/* 0.8.1 需求1c (t4)：推进二采不再往对话里发一句话（0.7.x 那句 stage2MessageOf 已删），改成客户端
		   直接 POST 这条插件路由 —— 服务端契约：lib/routes/video.js 的 VIDEO_STAGE2_ROUTE_PATH。body 只带
		   sessionId + 那支一采视频在盘上的绝对路径：工作流名与一采参数（prompt / steps / cfg / seed /
		   duration）都在它旁边那份 `<stem>.json` 归档里，服务端自己读回去。客户端这里一份都不传——第二份
		   参数就是第二份会漂移的真相，而且「当前选中的工作流」和「这支视频当初用的那条」在回溯旧结果时
		   根本不是同一个东西（planStageTwoRun 会按归档里的名字核对，用错条目就被拒）。 */
		const STAGE2_RUN_ROUTE = "/comfyui/video/stage2";
		const stage2RunBodyOf = (item, sessionId, cwd) => {
			const body = {
				sessionId: typeof sessionId === "string" ? sessionId : "",
				videoPath: item && typeof item.path === "string" ? item.path : "",
			};
			if (typeof cwd === "string" && cwd !== "") body.cwd = cwd;
			return body;
		};
		/* 失败那一行必须带 HTTP 状态（0.8.1 钉死的码位：400 body 不合法 / 404 视频或归档不在盘上、归档里的
		   工作流查无此条目 / 409 已是二采结果、这次二采已在跑或已取消 / 502 执行失败），服务端给的中文 error
		   能拿到就一并显示 —— 路由把 runtime 那句失败原样透出来，它就是「为什么没推进」的唯一线索。 */
		const stage2RunFailureNote = (status, errorText) => `推进二采失败（HTTP ${Number(status) || 0}${typeof errorText === "string" && errorText !== "" ? `：${errorText}` : ""}）`;
		const stage2RunTransportNote = () => "推进二采失败（请求发不出去）";
		const STAGE2_RUN_BUSY_LABEL = "二采中";
		const STAGE2_RUN_BUSY_TITLE = "这支视频的二采正在进行，别重复点";
		const STAGE2_RUN_DONE_NOTE = "已提交二采，新视频会在画廊里出现";
		const STAGE2_RUN_DONE_MS = 4000;
		const STAGE2_BUTTON_TITLE = "用这支一采视频推进二采";
		const STAGE2_BUTTON_LABEL = "二采";
		/* 资产列表行 → path→stage 缓存。只用服务端给的 stage（1|2），其余行不进表（保持「未知」＝显示按钮）。
		   rows 不是数组 / 行没有 path / stage 是脏值 → 一律不进表，绝不因为脏数据把按钮关掉。 */
		const assetStageMapOf = (rows) => {
			const stages = new Map();
			for (const row of Array.isArray(rows) ? rows : []) {
				if (!row || typeof row.path !== "string" || row.path === "") continue;
				if (row.stage === 1 || row.stage === 2) stages.set(row.path, row.stage);
			}
			return stages;
		};
		const assetStageOf = (stages, path) => (stages instanceof Map ? stages.get(path) : undefined);
		// 需求⑧ A4：卡片、灯箱、画廊都写这一个 raw 地址，谁都不许自己拼（拼错了句柄释放的比对就漏）。
		const assetRawSrcOf = (file) => `/comfyui/assets/raw?path=${encodeURIComponent(file)}`;
		/* ---- 0.8.0 §4.4/§4.5/J1：显示副本（服务端 ImageScale 出的 PNG）的纯函数 ------------------
		   服务端契约：lib/routes/assets.js 的 attachThumbFacts 给每条 image 行添七个键
		   （originPath / originBytes / scaled / displayPath / displayBytes / displayWidth / displayHeight），
		   且【只有副本确实存在】才 scaled=true；thumb-src 是 prefix 路由，形状
		   /comfyui/assets/thumb-src/<副本文件名>.png?path=<原图绝对路径>。两条硬规矩写在这里：
		   ① 配对只能读行里的 originPath，绝不从副本文件名剥后缀反推 —— 撞名回退会切成 a.jpg.png
		     （docs/0.8.0-thumb-design.md §4.3），那种名字不可逆推，剥后缀就指到一个不存在的 a.jpg；
		   ② scaled !== true 一律回退 assetRawSrcOf(原图)。thumb-src 虽然也能降级服务原图，但那条 URL
		     段里没有副本名，把原图名写进段里就会得到 filename=.jpg + Content-Type=image/png 的撒谎芯片
		     （0.7.6 的成因：File.type 由最终文件名反推），所以没副本时根本不发 thumb-src。 */
		const ASSET_THUMB_SRC_ROUTE = "/comfyui/assets/thumb-src"; // 服务端契约：ASSET_THUMB_SRC_ROUTE_PATH（prefix 路由）
		const ASSET_THUMB_BUILD_ROUTE = "/comfyui/assets/thumb-build"; // 服务端契约：ASSET_THUMB_BUILD_ROUTE_PATH（exact 路由，POST）
		// 原图路径：有 originPath 用 originPath，否则 path 自己就是原图（dock 实时件、scaled=false 的行）。
		const assetOriginPathOf = (row) => {
			if (!row || typeof row !== "object") return "";
			if (typeof row.originPath === "string" && row.originPath !== "") return row.originPath;
			return typeof row.path === "string" ? row.path : "";
		};
		// 副本地址；没有副本（scaled 不为 true / 没有 displayPath / 没有原图配对）⇒ null，调用方必须走 raw 回退。
		const assetThumbSrcOf = (row) => {
			if (!row || typeof row !== "object" || row.scaled !== true) return null;
			const copy = typeof row.displayPath === "string" ? row.displayPath : "";
			const origin = assetOriginPathOf(row);
			if (copy === "" || origin === "") return null;
			return `${ASSET_THUMB_SRC_ROUTE}/${encodeURIComponent(fileBaseOf(copy))}?path=${encodeURIComponent(origin)}`;
		};
		/* 四处显示地址（托盘卡片、托盘灯箱、对话内联画廊、回合尾画廊）唯一允许的出处：
		   有副本就用副本（可拖，拖出去携带的就是副本字节），否则退回原图 raw —— 即 0.7.8 的行为。 */
		const assetDisplaySrcOf = (row) => assetThumbSrcOf(row) || assetRawSrcOf(assetOriginPathOf(row));
		/* 列表行 → path→副本事实（画廊那边只有解析出来的 path，得靠这张表把七个键补回 item）。
		   只有 kind==="image" 且 path 干净的行进表：脏行不进，绝不让脏数据把显示地址指歪。 */
		const assetThumbFactsMapOf = (rows) => {
			const facts = new Map();
			for (const row of Array.isArray(rows) ? rows : []) {
				if (!row || typeof row.path !== "string" || row.path === "") continue;
				if (row.kind !== "image") continue;
				facts.set(row.path, {
					path: row.path,
					originPath: typeof row.originPath === "string" && row.originPath !== "" ? row.originPath : row.path,
					originBytes: Number.isFinite(row.originBytes) ? row.originBytes : Number.isFinite(row.size) ? row.size : null,
					originWidth: Number.isFinite(row.width) ? row.width : null,
					originHeight: Number.isFinite(row.height) ? row.height : null,
					scaled: row.scaled === true,
					displayPath: typeof row.displayPath === "string" ? row.displayPath : "",
					displayBytes: Number.isFinite(row.displayBytes) ? row.displayBytes : null,
					displayWidth: Number.isFinite(row.displayWidth) ? row.displayWidth : null,
					displayHeight: Number.isFinite(row.displayHeight) ? row.displayHeight : null,
				});
			}
			return facts;
		};
		const assetThumbFactsOf = (facts, path) => (facts instanceof Map ? facts.get(path) : undefined);
		/* 把副本事实并进一个只有 path 的 item（画廊的两处）。只添不覆盖：item 自带同名键时保留 item 的
		   （托盘的行对象本来就带全套七个键，别再自我覆盖一遍）。facts 缺失 ⇒ 原样返回，行为等同 0.7.8。 */
		const assetItemWithThumbFacts = (item, facts) => {
			if (!item || typeof item !== "object") return item;
			if (!facts || typeof facts !== "object") return { ...item, originPath: assetOriginPathOf(item) };
			const merged = { ...item };
			for (const key of ["originPath", "originBytes", "originWidth", "originHeight", "scaled", "displayPath", "displayBytes", "displayWidth", "displayHeight"]) {
				if (merged[key] === undefined && facts[key] !== undefined) merged[key] = facts[key];
			}
			if (typeof merged.originPath !== "string" || merged.originPath === "") merged.originPath = assetOriginPathOf(item);
			return merged;
		};
		/* 徽标「缩图」只在 scaled=true 出现：scaled=false 意味着服务端没能生成副本（或这张本来就没超闸门），
		   那种行既没有副本也不该提示，否则就是让用户对着一个不存在的副本发呆（0.8.0 §4.7 / J4）。 */
		const thumbBadgeVisible = (row) => !!row && typeof row === "object" && row.scaled === true;
		// MB 数字（灯箱那行说明与徽标 title 都要给人看个量级）：读不出来打 "?"，绝不打 NaN。
		const thumbMegabytesOf = (bytes) => (Number.isFinite(bytes) ? (bytes / (1024 * 1024)).toFixed(1) : "?");
		const thumbBytesTextOf = (bytes) => (Number.isFinite(bytes) ? `${thumbMegabytesOf(bytes)} MB` : "大小未知");
		// 副本长边：displayWidth/displayHeight 里取大的那个（服务端 THUMB_MAX_SIDE=2048，等比所以恒有一边等于它）。
		const thumbSideOf = (row) => {
			const w = row && Number.isFinite(row.displayWidth) ? row.displayWidth : 0;
			const hgt = row && Number.isFinite(row.displayHeight) ? row.displayHeight : 0;
			return Math.max(w, hgt);
		};
		const thumbPixelsTextOf = (width, height) => (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? `${Math.round(width)}×${Math.round(height)}` : "尺寸未知");
		/* 徽标 title：原图的字节/像素 + 副本的字节/长边，一行看完（验收④）。scaled=false 不会走到这里。
		   原图那两头数字有两个来源：托盘的行自带 width/height/size，画廊那边并进来的事实是
		   originWidth/originHeight/originBytes —— 两边都认，读不到才写「尺寸未知」，绝不 NaN。 */
		const thumbBadgeTitleOf = (row) => {
			if (!thumbBadgeVisible(row)) return "";
			const side = thumbSideOf(row);
			const ow = Number.isFinite(row.originWidth) ? row.originWidth : row.width;
			const oh = Number.isFinite(row.originHeight) ? row.originHeight : row.height;
			return `原图 ${thumbBytesTextOf(Number.isFinite(row.originBytes) ? row.originBytes : row.size)} / ${thumbPixelsTextOf(ow, oh)}；显示副本 ${thumbBytesTextOf(row.displayBytes)} / ${side > 0 ? `长边 ${side}px` : "尺寸未知"}。拖拽与显示走的都是副本，「另存为」与「在资源管理器中显示」取的是原图。`;
		};
		/* 灯箱那行说明（验收②）：说清楚「现在看到的这张就是拖动会带走的这张」，并把原图的两个出口点名。
		   数字一律来自服务端事实，读不出来就写 "?"，绝不自己编。无副本（scaled=false）时返回空串 ⇒ 不显示。 */
		const thumbDisplayNoteOf = (row) => {
			if (!thumbBadgeVisible(row)) return "";
			const side = thumbSideOf(row);
			return `当前显示 ${side > 0 ? `${side}px ` : ""}显示副本（${thumbMegabytesOf(row.displayBytes)} MB）——拖动携带这张；原图 ${thumbBytesTextOf(Number.isFinite(row.originBytes) ? row.originBytes : row.size)}，见『另存为』/『在资源管理器中显示』`;
		};
		// 懒生成的请求体：只带原图 path，闸门与配额判定全在服务端（GET thumb-src 里绝不生成）。
		const thumbBuildBodyOf = (path) => ({ path });
		/* ---- /0.8.0 thumb-display helpers ---- */
		/* 视频首帧缩略图：#t=0.1 让浏览器取第 0.1 帧（只 preload 元数据，不解码整段），muted + playsInline
		   才不会被自动播放策略拦掉。取不到（文件已删 → 404）时各画廊在 onError 里降级回 KIND_MEDIA_ICON 图标。 */
		const videoThumbSrcOf = (file) => `${assetRawSrcOf(file)}#t=0.1`;
		const VIDEO_THUMB_STYLE = { width: "100%", height: "100%", objectFit: "cover", display: "block" };
		/* ---- /0.7.0 gallery-action helpers ---- */
		/* ---- 0.8.6 t4（用户 0.8.6 需求①）：标签编辑浮层的落位算术（pure, DOM-free） ----
		现场缺陷：卡片排到第二行（网格最底那一行）时点开标签编辑，编辑行被网格那层 overflow:hidden 裁掉半截
		（用户原话：「当前工作流卡片处于第二行时，编辑 tag 会被边缘遮挡」）。旧形态是抽屉操作区正下方那条
		absolute 覆盖层（top:DRAWER_ROW_H），裁切链与 0.6.5 T15 的技能面板一模一样：卡片 wrapper 带 transform
		⇒ 挂在卡片里的 absolute／fixed 一律被网格那层 overflow:hidden 裁掉。所以照同一套解法搬：编辑器渲染在
		网格【之外】的视口级 fixed 浮层，落位由下面这组纯函数现算 ⇒ tests/verify-drawer-tags.mjs 在没有浏览器
		的环境下真跑首行／末行／矮视口三态。
		三条落位纪律：① rect 永远完全落在视口内（四周各留 TAG_VIEWPORT_PAD）；② 底部放不下就整块上翻到锚点按钮
		上方（两向都够时优先向下，离手最近），上翻后与锚点之间留 TAG_PANEL_GAP 那条缝 ⇒ 不覆盖锚点；③ 视口矮到
		连「锚点＋浮层」都塞不下时先保底部不越界：高度先夹进可用高，再按哪一侧余量大定侧，最后把 top 夹进
		[pad, vh-pad-height]。可保证不重叠的条件是 anchorH + 2*height + 2*gap + 2*pad ≤ vh（正常视口恒成立）；
		退化态只钉 containment 与确定性（同输入必得同输出），不读 DOM、不含任何随机。 */
		const TAG_VIEWPORT_PAD = 8; // 视口安全边距，与技能浮层同一口径（skillPanelRectOf 也留 8px）
		const TAG_PANEL_GAP = 6; // 浮层与锚点按钮之间那条缝 ⇒ 「不覆盖锚点」就靠它
		const TAG_PANEL_MIN_W = 240; // 与网格最窄轨道同宽：几枚 chips ＋ 输入框一行放得下
		const TAG_PANEL_MIN_H = 40; // 最小高度（chips 一行的自然高）
		const TAG_PANEL_H = 44; // 期望高度，与 DRAWER_ROW_H 同量级；矮视口下被夹小
		const tagNum = (value, fallback) => (Number.isFinite(value) ? value : fallback);
		/* tagEditorRectOf(anchorRect, viewport, panelSize) → { left, top, width, height, flipped }
		anchorRect：标签按钮的 getBoundingClientRect()（left/top/bottom/width/height），ref 未就绪时传 null；
		viewport：{ width, height }，调用方给 window.innerWidth／innerHeight；
		panelSize：可选 { width, height, gap, pad }，缺省走上面那组常量。
		纯算术：不读 DOM、不读全局；脏输入退到常量；坐标一律取整，绝不写出半像素。
		flipped=true 表示这一版是向上翻的（末行卡片与矮视口两态都走它，测试专门钉这个）。 */
		const tagEditorRectOf = (anchor, viewport, panelSize = {}) => {
			const size = panelSize && typeof panelSize === "object" ? panelSize : {};
			const pad = Math.max(0, tagNum(size.pad, TAG_VIEWPORT_PAD));
			const gap = Math.max(0, tagNum(size.gap, TAG_PANEL_GAP));
			const vw = Math.max(1, tagNum(viewport && viewport.width, TAG_PANEL_MIN_W * 2));
			const vh = Math.max(1, tagNum(viewport && viewport.height, TAG_PANEL_H * 6));
			const availW = Math.max(1, vw - pad * 2);
			const availH = Math.max(1, vh - pad * 2);
			const anchorLeft = anchor && Number.isFinite(anchor.left) ? anchor.left : pad;
			const anchorTop = anchor && Number.isFinite(anchor.top) ? anchor.top : pad;
			const anchorHeight = anchor && Number.isFinite(anchor.height) ? anchor.height : TAG_PANEL_MIN_H;
			const anchorBottom = anchor && Number.isFinite(anchor.bottom) ? anchor.bottom : anchorTop + anchorHeight;
			const anchorWidth = anchor && Number.isFinite(anchor.width) ? anchor.width : 0;
			// 宽度：先跟锚点所在那一行的自然宽（卡片宽），拿不到就取轨道下限；再按左右边距整块收进视口。
			const wantW = tagNum(size.width, Math.max(TAG_PANEL_MIN_W, anchorWidth));
			const width = Math.round(Math.max(Math.min(wantW, availW), Math.min(TAG_PANEL_MIN_W, availW)));
			// 高度：期望值夹进「视口去掉两条边距的可用高」⇒ 矮视口下浮层自己缩，多出的内容走内部滚动，绝不越界。
			const wantH = tagNum(size.height, TAG_PANEL_H);
			const height = Math.round(Math.max(Math.min(wantH, availH), Math.min(TAG_PANEL_MIN_H, availH)));
			const left = Math.round(Math.min(Math.max(anchorLeft, pad), Math.max(pad, vw - width - pad)));
			const below = Math.round(anchorBottom + gap);
			const above = Math.round(anchorTop - gap - height);
			const minTop = Math.min(pad, Math.max(0, vh - height));
			const maxTop = Math.max(minTop, Math.round(vh - pad - height));
			let flipped = false;
			if (below + height > vh - pad) {
				// 底部装不下 → 能上翻就上翻；两向都装不下（视口比「锚点＋浮层」还矮的退化态）就选余量大的那一侧。
				flipped = above >= pad ? true : anchorTop - gap - pad >= vh - pad - gap - anchorBottom;
			}
			const top = Math.round(Math.min(Math.max(flipped ? above : below, minTop), maxTop));
			return { left, top, width, height, flipped };
		};
		/* 0.8.7 BUG②（真机 m00104/m00105：浮层里长出滚动条、输入框被切掉半截）：把「面板里现量到的 scrollHeight」
		换算成 tagEditorRectOf 的 panelSize.height 该传的值。scrollHeight 是 padding box 那一侧的量法——含上下
		那 8px padding，但【不含】边框；而面板走 box-sizing:border-box，maxHeight 说的却是 border box 的高 ⇒ 不补
		上边框，内容永远比 maxHeight 高出那条 1px×2 的边框，滚动条只是从「切掉半截输入框」变成「切掉 2px」。
		纯函数：只吃三个数字，脏输入退 0；量不到（未挂载／隐藏 ⇒ scrollHeight 0 或 NaN）就返回 0，调用方据此
		保持原 rect 不动，绝不把浮层高度写成 0 那种塌缩。 */
		const tagPanelBoxHOf = (scrollHeight, borderTop, borderBottom) => {
			const content = Math.ceil(tagNum(scrollHeight, 0));
			if (!Number.isFinite(content) || content <= 0) return 0;
			const frame = Math.max(0, tagNum(borderTop, 0)) + Math.max(0, tagNum(borderBottom, 0));
			return Math.ceil(content + frame);
		};
		/* 样式：与 skillPanelStyleOf 同一套（fixed ＋ 视口坐标 ＋ 主题令牌 ＋ 投影）。zIndex 41 压在卡片(6)、
		抽屉(4)、旧覆盖层(5)、技能浮层(40) 之上；maxHeight 就是 rect.height 这道硬顶，但 0.8.7 BUG② 之后
		rect.height 不再是写死的 TAG_PANEL_H：它是组件那侧现量到的真实内容高（tagPanelRef 的 scrollHeight ＋
		边框，矮视口下由 tagEditorRectOf 夹进 vh-2*pad）⇒ 正常情况这一格刚好装得下、内部不再长出滚动条；
		只有视口装不下时 overflowY:auto 才作为退化态兜底。这里没有写死的 height：高度只由 minHeight/maxHeight
		两道界夹出来。rect 缺失（ref 未就绪）时退到左上边距处一条最小面板，不抛异常。 */
		const tagEditorStyleOf = (rect) => {
			const r = rect && typeof rect === "object" ? rect : {};
			return {
				position: "fixed",
				left: tagNum(r.left, TAG_VIEWPORT_PAD),
				top: tagNum(r.top, TAG_VIEWPORT_PAD),
				width: Math.max(160, tagNum(r.width, TAG_PANEL_MIN_W)),
				minHeight: TAG_PANEL_MIN_H,
				maxHeight: Math.max(TAG_PANEL_MIN_H, tagNum(r.height, TAG_PANEL_H)),
				overflowY: "auto",
				zIndex: 41,
				display: "flex",
				alignItems: "center",
				gap: "6px",
				flexWrap: "wrap",
				padding: "8px",
				borderRadius: "10px",
				border: "1px solid var(--dsw-alias-border-l1)",
				background: "var(--dsw-alias-bg-layer-1)",
				boxShadow: "0 10px 24px rgba(0, 0, 0, 0.38)",
				minWidth: 0,
				boxSizing: "border-box",
			};
		};
		/* ---- /0.8.6 t4 tag-editor placement helpers ---- */
		/* ---- 0.8.6 t5（需求②）：内联画廊读的是「这一回合已落盘的事实」，不是被产物带时间窗（0.9.4 起 25 分钟）剪掉的实时产物带 ----
		   实时产物带（artifacts，喂输入框上方那条实时带与托盘）必须继续按 LIVE_ARTIFACT_WINDOW_MS
		   活衰减——那是 0.3.0 t2 的设计，本次一字不动（0.9.4 I-c 只把那一档从 10min 抬到 25min，语义没动）。问题是 0.5.0 起会话流里那一格内联画廊也读它：
		   每张抽张各自卡在自己的活衰减边界（当时是 10 分钟）上逐张出局 ⇒ 格子空了 ⇒ 渲染器 return null ⇒ 认领被
		   release ⇒ 回合尾那条「本回合产物」行原样回来。用户看到的就是图一张一张「掉到会话底部」。
		   下面这几件修这个：账本行（形状与产物带一致，差别只有【不按时窗剪】）、就地并入、按会话/回合查、
		   以及「副本就绪才可拖」那枚闸门。全是纯函数（DOM-free），模块级那份 Map 由实时订阅那侧喂。 */
		const INLINE_LEDGER_CAP = 96;
		const INLINE_LEDGER_ROWS_MAX = 24;
		const INLINE_FACTS_DEBOUNCE_MS = 400;
		const INLINE_THUMB_PENDING_NOTE = "缩略副本未就绪：这张先用原图显示，拖拽按副本走（副本没就绪就不拖，不去搬原图），副本一就绪下一帧换过来";
		// 一次 done 抽张 → 一行持久事实。sessionId / turnId / origin 的归一口径与 merge 里那三行一致
		// （SSE 载荷里会话字段有 session 与 sessionId 两种写法），否则会话归属会分裂成两套。
		const inlineLedgerRowOf = (job, now) => {
			if (job === null || typeof job !== "object") return null;
			if (job.state !== "done") return null;
			const files = artifactFilesOf(job);
			if (files.length === 0) return null;
			const key = typeof job.key === "string" && job.key !== ""
				? job.key
				: `${String(job.promptId || job.id || "")}|${String(job.workflow || "")}`;
			if (key === "|" || key === "") return null;
			const endedAt = Number.isFinite(Number(job.endedAt)) ? Number(job.endedAt) : Number(now) || 0;
			const attempt = job.attempt && typeof job.attempt === "object" ? job.attempt : null;
			return {
				key,
				endedAt,
				workflow: String(job.workflow || ""),
				sessionId: typeof job.session === "string" ? job.session : typeof job.sessionId === "string" ? job.sessionId : "",
				turnId: job.turnId === undefined || job.turnId === null ? "" : String(job.turnId),
				origin: typeof job.origin === "string" ? job.origin : "",
				callId: typeof job.callId === "string" ? job.callId : "",
				toolName: typeof job.toolName === "string" ? job.toolName : "",
				startedAt: Number.isFinite(Number(job.startedAt)) ? Number(job.startedAt) : 0,
				total: attempt ? Number(attempt.total) || 0 : Number(job.total) || 0,
				index: attempt ? Number(attempt.index) || 0 : Number(job.index) || 0,
				files,
			};
		};
		// 就地并入：同 key 覆盖（后来的快照更正早那份），并裁到上限（endedAt 新→旧丢最旧）。
		const inlineLedgerApply = (ledger, incoming, now) => {
			if (!(ledger instanceof Map) || !Array.isArray(incoming)) return 0;
			let added = 0;
			for (const job of incoming) {
				const row = inlineLedgerRowOf(job, now);
				if (row === null) continue;
				if (!ledger.has(row.key)) added += 1;
				ledger.set(row.key, row);
			}
			if (ledger.size > INLINE_LEDGER_CAP) {
				const keep = [...ledger.values()].sort((a, b) => b.endedAt - a.endedAt).slice(0, INLINE_LEDGER_CAP);
				ledger.clear();
				for (const row of keep) ledger.set(row.key, row);
			}
			return added;
		};
		// 按会话 + 回合查这一轮已落盘的事实。会话字段两侧都非空才硬判（同 liveScopeMatches 的语义）；
		// 回合字段也是非空才硬判：turnId 为空的旧载荷留给 inlineSourceInTurn 的 callId / 时间带兜底，
		// 不在这里误伤（0.3.0 起就没有 call 关联的 SSE 作业照样要能归到它那一轮）。
		const inlineLedgerRowsFor = (ledger, sessionId, turn) => {
			if (!(ledger instanceof Map)) return [];
			const rows = [];
			for (const row of ledger.values()) {
				if (row.sessionId !== "" && typeof sessionId === "string" && sessionId !== "" && row.sessionId !== sessionId) continue;
				if (row.turnId !== "" && row.turnId !== String(turn === undefined || turn === null ? "" : turn)) continue;
				rows.push(row);
			}
			rows.sort((a, b) => b.endedAt - a.endedAt);
			return rows.length > INLINE_LEDGER_ROWS_MAX ? rows.slice(0, INLINE_LEDGER_ROWS_MAX) : rows;
		};
		/* 副本没就绪时的拖拽闸门：返回【要拦下这一次原生拖拽的理由】，副本就绪 ⇒ ""（照旧整块可拖，
		   拖出去携带的就是副本字节）。0.7.3 那一轮把可拖属性直接关掉，结果变成「图片变文件名芯片」，
		   两份套件（verify-thumb-display / verify-asset-drag-resize）从此钉死全文件不许把那枚属性
		   显式写成假值 —— 所以这次不动可拖属性，而是在 dragstart 上拦下这一次、并说清楚为什么：
		   有副本照旧能拖，没副本就不会把几十 MB 的原图交给宿主剪贴板（0.8.5「拖动大图触发 DSH 客户端
		   报错」正是后者）。闸门默认成立：脏 item / 查不到事实 ⇒ 一律拦（宁可让用户等一秒再拖，也不搬原图）。 */
		const inlineTileDragBlockOf = (item) => (assetThumbSrcOf(item) === null ? INLINE_THUMB_PENDING_NOTE : "");
		/* ---- /0.8.6 t5 inline persisted-facts helpers ---- */
		/* ---- /live-draw helpers ---- */

		/* ---- 0.3.0 t4 (需求 11) 画廊位置 store：strip = 产物窗格紧贴进度条（composer dock），
		dialog = 产物窗格收进会话流（0.5.0 起：回合开头那一格内联画廊，dock 只留进度行）。
		0.5.0 t16：缺省值从 strip 翻成 dialog —— 需求② 的交付形态就是内联画廊，第一次装的
		用户不该看到一个 0.4.x 的旧布局。翻的是【客户端】的缺省：服务端 lib/settings.js 的
		resolveGalleryPosition 缺省仍是 "strip"（lib 在本刀范围外，见给 captain 的汇报），
		而它的 effective 信封分不出「用户真存过 strip」与「没存值」，所以客户端改按 stored 读：
		存过就照存的那个，没存过按 GALLERY_POSITION_DEFAULT。GET /comfyui/settings 的信封带
		stored（原始存值表，脏值已被服务端剔掉），client-config 只带已解析值 ⇒ 那条退化成
		路由不可用时的兜底。进度装饰条与内联画廊订阅同一个 store ⇒ 设置面板选完立刻生效，不用
		刷新。（与 liveLayoutWires 同一已知限制：一个 bundle 会被装进两个 fiber，各自一份模块
		作用域，跨 fiber 靠刷新对齐。） */
		const gallerySubscribers = new Set();
		const GALLERY_POSITION_DEFAULT = "dialog";
		// 认值：只有这两个字符串算数，其余（含 undefined / 服务端脏值）一律回落缺省。
		const galleryPositionChoice = (value, fallback = GALLERY_POSITION_DEFAULT) => (value === "strip" || value === "dialog" ? value : fallback);
		let galleryPosition = GALLERY_POSITION_DEFAULT;
		const getGalleryPosition = () => galleryPosition;
		const setGalleryPosition = (value) => {
			const next = galleryPositionChoice(value);
			if (next === galleryPosition) return;
			galleryPosition = next;
			for (const listener of gallerySubscribers) {
				try {
					listener(next);
				} catch {
					// 一个订阅者炸了不拖累其它订阅者
				}
			}
		};
		const subscribeGalleryPosition = (listener) => {
			gallerySubscribers.add(listener);
			try {
				listener(galleryPosition);
			} catch {
				// ignore
			}
			return () => gallerySubscribers.delete(listener);
		};

		/* ---- 0.3.0 t4 (需求 11) 实时状态 store：一条 SSE + 一份快照 + 订阅者集合 ----
		进度装饰条（comfyui.progress）与回合尾画廊（comfyui.gallery，dialog 位置）共用同一份
		job/artifact 状态，所以 EventSource 全文件只此一条：两个组件各自 subscribeLive，不各开一条
		（浏览器对同一 URL 的 SSE 有连接数上限，两份快照也会互相打架：各自的 artifactRef 会把同一抽
		算两遍、衰减时序也不同）。
		merge / seenRef / artifactRef / setJobs / setArtifacts 刻意留在模块作用域且名字不变 ——
		tests/live_strip_fixture_test.cjs 按这些锚点切真代码求值（它注入自己的假 ref / setter，
		语义与组件真实形态一致）。 */
		const liveSubscribers = new Map();
		const seenRef = { current: /* @__PURE__ */ new Map() };
		// 0.3.0 live-draw: {key, endedAt, workflow, files[]}，独立于进度行的 6s 衰减
		const artifactRef = { current: /* @__PURE__ */ new Map() };
		let liveJobs = [];
		let liveArtifacts = [];
		let liveSource = null;
		let liveFeedStarted = false;
		// 0.4.x t2-A：实时通道是模块级单例（一条 SSE 喂所有挂载点），宿主却只有一份会话列表 ——
		// 切到别的会话时这条通道还在收别的会话的作业。t23 之前的写法是把收到的作业原样给出去，
		// 于是「切到别的会话，带临时标的画廊出现在旧会话；切回来又消失」。修法：raw 队列原样保留
		// （切回来当场恢复，不用重新等一轮 SSE），按 scope 派生快照。scope 由带 sessionId 的
		// 消费者申报（见 subscribeLive 的第二实参）。
		let liveSessionScope = "";
		const claimLiveScope = (sessionId) => {
			const scope = typeof sessionId === "string" ? sessionId : "";
			if (scope === "" || scope === liveSessionScope) return false;
			liveSessionScope = scope;
			return true;
		};
		// scope 优先取消费者自己的 sessionId（组件申报的那一份），没申报时退回模块 scope —— 即
		// 「最近一个申报过会话的消费者」＝当前会话。两侧都为空（旧宿主不传 session + 旧服务端不带
		// sessionId）时一律放行，等价于 t23 的旧行为，这就是缺失 sessionId 时的降级。
		const liveScopedFor = (sessionId) => {
			const scope = typeof sessionId === "string" && sessionId !== "" ? sessionId : liveSessionScope;
			return {
				jobs: liveJobs.filter((job) => liveScopeMatches(job.sessionId, scope)),
				artifacts: liveArtifacts.filter((item) => liveScopeMatches(item.sessionId, scope)),
			};
		};
		const liveSnapshot = () => liveScopedFor(liveSessionScope);
		const publishLive = () => {
			for (const [listener, sessionId] of liveSubscribers) {
				try {
					listener(liveScopedFor(sessionId));
				} catch {
					// ignore
				}
			}
		};
		// 兼容 React 的 updater 形态（RESYNC_MS 定时器走的是 setJobs((previous) => …)）
		const setJobs = (next) => {
			liveJobs = typeof next === "function" ? next(liveJobs) : next;
			publishLive();
		};
		const setArtifacts = (next) => {
			liveArtifacts = typeof next === "function" ? next(liveArtifacts) : next;
			publishLive();
		};

		const merge = (incoming) => {
			const now = Date.now();
			for (const job of incoming) {
				if (isTerminal(job)) {
					if (!seenRef.current.has(jobKey(job))) seenRef.current.set(jobKey(job), now);
				} else {
					seenRef.current.delete(jobKey(job));
				}
			}
			// 0.4.x t2：服务端（t1）给每条 bus job 标了 sessionId / turnId / origin。这里一次性归一成
			// 字符串（turnId 可能是数字），下游 —— 会话过滤、dock 窗格、回合尾归属判定 —— 只读这三个
			// 字段，不再各自去猜 session/sessionId。缺字段时留空串：那是旧服务端，空串在下游一律按
			// 「归属未知」放行，而不是当成「不属于本会话」。
			const stamped = incoming.map((job) => ({
				...job,
				seenAt: isTerminal(job) ? seenRef.current.get(jobKey(job)) : undefined,
				sessionId: typeof job.session === "string" ? job.session : typeof job.sessionId === "string" ? job.sessionId : "",
				turnId: typeof job.turnId === "string" ? job.turnId : Number.isFinite(job.turnId) ? String(job.turnId) : "",
				origin: typeof job.origin === "string" ? job.origin : "",
			}));
			setJobs(prune(stamped, now));
			// 0.3.0 live-draw: done+files 进独立产物带(endedAt 窗口过滤, 重放不复活旧产物)
			for (const job of stamped) {
				if (job.state !== "done") continue;
				// 0.4.x t2-B（F-39 延伸）：当年这里对 retry 一律 continue，因为终态重抽作业一进产物带就
				// 会冒到 strip 实时带上，看起来就是「上一轮重抽的图又冒出来」。0.5.0 内联画廊之后这样
				// 不对了：作业只活 KEEP_DONE_MS（6 秒），重抽轮跑完就连同它的归属信息一起被 prune 掉，
				// 重抽那一轮的内联画廊当场消失、只剩回执文本。现在让终态重抽也进产物带（带时间窗 0.9.4 起 25 分钟），
				// 「别串到别的界面」改成在消费端按 origin 显式过滤：strip 带（ComfyProgress）与回合尾
				// 的未归档行（liveGroupsOwned 规则 1）各自跳过 retry。
				if (job.origin === "retry" && inlineGalleryReady() === false) continue;
				const files = artifactFilesOf(job);
				if (files.length === 0) continue;
				const when = artifactStampOf(job) || now;
				if (when > now + 60_000 || now - when > LIVE_ARTIFACT_WINDOW_MS) continue;
				artifactRef.current.set(jobKey(job), {
					key: jobKey(job),
					endedAt: when,
					workflow: job.workflow || job.label || "ComfyUI",
					sessionId: job.sessionId,
					turnId: job.turnId,
					origin: job.origin,
					// 0.5.0 内联画廊的归属键：作业被 prune 之后，产物带这条就是它的全部身份 ——
					// 没有 callId/startedAt/attempt 就只能退回时间带兜底。
					callId: job.callId ?? "",
					toolName: job.toolName ?? "",
					startedAt: Number(job.startedAt) || 0,
					/* m03265②：作业被 prune 之后，这条产物带仍要能认出「属于哪一击重抽」——
					   同一 retryBatch 的多个 attempt 才能合并成一行，而不是跑完后又分成两层。 */
					retryBatch: typeof job.retryBatch === "string" ? job.retryBatch : "",
					total: Number(job.attempt && job.attempt.total) || 0,
					index: Number(job.attempt && job.attempt.index) || 0,
					files,
				});
			}
			setArtifacts(
				[...artifactRef.current.values()]
					.sort((a, b) => b.endedAt - a.endedAt)
					.slice(0, LIVE_ARTIFACT_CAP),
			);
		};

		/* 0.8.6 t5（需求②）：「这一回合已落盘的事实」账本（纯函数见上面 inlineLedger* 那几件）。
		   写在 merge 的【调用点】而不是 merge 里面，两个理由都成立：
		   ① merge 的实时语义（LIVE_ARTIFACT_WINDOW_MS 那条时窗、LIVE_ARTIFACT_CAP 上限、每秒那趟 purge）
		      原样留给输入框上方那条实时带与托盘 —— 账本不参与那条链，也就不会被那条链剪掉；
		   ② tests/live_strip_fixture_test.cjs 把 merge 真代码切出来、注入固定 13 枚假名求值，merge 体内
		      多出任何新的模块级自由名都会 ReferenceError 打挂那套（它不在本次可改范围）。
		   两个入口（SSE 帧与首帧 /comfyui/jobs）都改走这层包装：刷新页面后的首帧同样要把已落盘的
		   几张补回会话流里那一格，只挂 SSE 会在刷新后空一阵。 */
		const inlineArtifactLedger = new Map(); // jobKey → 已落盘事实行（不按时窗剪，上限 INLINE_LEDGER_CAP 由 inlineLedgerApply 守）
		const ingestLiveBatch = (jobs) => {
			inlineLedgerApply(inlineArtifactLedger, jobs, Date.now());
			merge(jobs);
		};

		const connectLiveFeed = () => {
			if (liveSource !== null) return;
			try {
				liveSource = new EventSource("/comfyui/progress");
			} catch {
				return;
			}
			liveSource.onmessage = (event) => {
				try {
					const payload = JSON.parse(event.data);
					if (Array.isArray(payload.jobs)) ingestLiveBatch(payload.jobs);
				} catch {
					/* ignore malformed frames */
				}
			};
			liveSource.onerror = () => {
				liveSource?.close();
				liveSource = null;
				// 断线重连只在还有人订阅时做（订阅者归零＝页面正在卸载）
				if (liveFeedStarted) setTimeout(connectLiveFeed, 5000);
			};
		};

		const startLiveFeed = () => {
			if (liveFeedStarted) return;
			liveFeedStarted = true;
			// 首帧快照：刷新页面也不丢正在跑的任务（SSE 只推变化）
			void fetch("/comfyui/jobs", { cache: "no-store" })
				.then((response) => (response.ok ? response.json() : { jobs: [] }))
				.then((payload) => Array.isArray(payload.jobs) && ingestLiveBatch(payload.jobs))
				.catch(() => {});
			connectLiveFeed();
			// keep terminal chips decaying even between SSE frames
			setInterval(() => {
				setJobs((previous) => prune(previous, Date.now()));
				const now = Date.now();
				let purged = false;
				for (const [key, artifact] of artifactRef.current) {
					if (now - artifact.endedAt > LIVE_ARTIFACT_WINDOW_MS) {
						artifactRef.current.delete(key);
						purged = true;
					}
				}
				if (purged) {
					setArtifacts(
						[...artifactRef.current.values()]
							.sort((a, b) => b.endedAt - a.endedAt)
							.slice(0, LIVE_ARTIFACT_CAP),
					);
				}
			}, RESYNC_MS);
		};

		/** 订阅实时快照：立刻拿到当前快照，顺手拉起（且只拉起一条）SSE。返回退订函数。
		第二实参 sessionId 是消费者申报的「我这一屏属于哪个会话」（t2-A）：申报了就按它过滤，
		并且它成为模块 scope（最后一个申报者＝当前会话 —— turnTail 上的 gallery/retry 与资产
		托盘一定拿得到 sessionId；composer dock 尽力申报：注册处把宿主 inject 递来的 sessionId 转给
		组件，宿主对这个槽不给就留空串，此时由前者代表当前会话）。
		不申报（无 sessionId 的旧挂载点）就继承模块 scope；两条都没有＝旧宿主 + 旧服务端，原样放行。
		退订不清 scope：切会话的瞬间 store 里全是旧会话的东西，清掉会闪成空快照，而且下一个申报者
		紧接着就会覆盖它。 */
		const subscribeLive = (listener, sessionId) => {
			liveSubscribers.set(listener, typeof sessionId === "string" ? sessionId : "");
			const claimed = claimLiveScope(sessionId);
			try {
				listener(liveScopedFor(sessionId));
			} catch {
				// ignore
			}
			if (claimed) publishLive();
			startLiveFeed();
			return () => liveSubscribers.delete(listener);
		};

		/** SSE 这条链此刻通不通：onerror 会把它置 null 并排 5s 重连，所以断开期间
		资产托盘自动退回 4s 兜底轮询，连上之后又自己收敛回去，不用额外记账。 */
		const liveFeedAlive = () => liveSource !== null;

		const useLiveSnapshot = (sessionId) => {
			const { useEffect, useState } = React;
			const [live, setLive] = useState(() => liveScopedFor(sessionId));
			useEffect(() => subscribeLive(setLive, sessionId), [sessionId]);
			return live;
		};

		/* 0.7.0 需求③：灯箱里的「在资源管理器中显示」（📂）。服务端 POST /comfyui/assets/reveal
		（t2/T6 + R1 复审交付）只认插件自己 store 里的文件：未托管 400、不存在 404、非 Windows 501、
		成功 {ok:true}，失败一律 {ok:false,error:"…"}。客户端把失败写成灯箱内的一行（HTTP 状态 +
		服务端那句 error），成功只给 1.5s 小提示；这一行绝不挡「关闭」，也不弹窗、不写全局状态 ——
		状态放组件自己的 useState，四个调用方（dock 窗格 / 两个画廊 / 托盘灯箱）都不用记账。
		绝不用 window.open / 客户端 shell 替代：统一走那条路由（托管闸门在服务端）。 */
		function AssetRevealButton({ item }) {
			const { useState, useEffect, useRef } = React;
			const [note, setNote] = useState(null); // null | { text, bad }
			const [busy, setBusy] = useState(false);
			const timerRef = useRef(0);
			useEffect(() => () => window.clearTimeout(timerRef.current), []);
			const flashSuccess = () => {
				window.clearTimeout(timerRef.current);
				setNote({ text: ASSET_REVEAL_SUCCESS_NOTE, bad: false });
				timerRef.current = window.setTimeout(() => setNote(null), ASSET_REVEAL_SUCCESS_MS);
			};
			// 服务端那句 error 是「为什么没开起来」的唯一线索，拿不到（非 JSON / 网络断）就只报状态码。
			const revealErrorText = async (response) => {
				try {
					const payload = await response.json();
					return payload && typeof payload.error === "string" ? payload.error : "";
				} catch {
					return "";
				}
			};
			const reveal = async () => {
				/* 0.8.0 验收③：reveal 只能指向原图。读资产行的 originPath（服务端 attachThumbFacts 给的
				   配对），拿不到才退回 item.path 自己 —— 绝不从副本文件名剥后缀去「还原」原图名：撞名回退
				   那条副本叫 a.jpg.png，剥后缀会指到一个不存在的 a.jpg 上（docs/0.8.0-thumb-design.md §4.3）。
				   scaled=false 的行 originPath 就是 path，行为与 0.7.8 逐字一致。 */
				const target = assetOriginPathOf(item);
				if (busy || target === "") return;
				setBusy(true);
				setNote(null);
				try {
					const response = await window.fetch(ASSET_REVEAL_ROUTE, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(assetRevealBodyOf(target)),
					});
					if (response.ok) flashSuccess();
					else setNote({ text: assetRevealFailureNote(response.status, await revealErrorText(response)), bad: true });
				} catch {
					setNote({ text: assetRevealTransportNote(), bad: true });
				} finally {
					setBusy(false);
				}
			};
			return h(
				"span",
				{ style: { display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginRight: "auto" } },
				h(
					"button",
					{
						type: "button",
						"aria-label": "在资源管理器中显示",
						title: "在资源管理器中显示",
						disabled: busy,
						onClick: () => {
							void reveal();
						},
						style: buttonStyle,
					},
					"📂 资源管理器",
				),
				note === null ? null : h("span", { role: "status", style: { fontSize: "11px", color: note.bad ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-secondary)" } }, note.text),
			);
		}
		/* 0.8.1 需求1c (t4)：「二采」按钮 = 直跑 POST /comfyui/video/stage2，零对话回合（0.7.x 那是拼一句
		中文丢回对话，让模型再调一次 comfy_video）。与 AssetRevealButton 同一个形状：busy 与提示放组件自己的
		useState —— 请求期间按钮禁用（防双击队列两次 GPU 活），失败/成功那一行就显示在按钮旁边，绝不弹窗、
		不往会话里写东西，四个调用方（托盘卡片 / 共享灯箱 / 内联画廊 / 回合尾画廊）也都不用记账。
		拿不到 sessionId（旧宿主没给、或灯箱那条 actions 为空的预览挂载点）就没有按钮：二采的新视频要落到
		那一采所在的会话目录，没有会话 id 连落哪儿都不知道 —— 与 0.7.x「没有 sendUser 就没有按钮」同源，
		只是条件换成了这次真正需要的东西。成功后不自己插卡片：新视频走 bus 进度 + 资产列表那条既有通道进画廊。 */
		function AssetStage2Button({ item, stage, sessionId, styleOverride }) {
			const { useState, useEffect, useRef } = React;
			const [note, setNote] = useState(null); // null | { text, bad }
			const [busy, setBusy] = useState(false);
			const timerRef = useRef(0);
			useEffect(() => () => window.clearTimeout(timerRef.current), []);
			// 服务端那句中文 error 是「为什么没推进」的唯一线索，拿不到（非 JSON / 网络断）就只报状态码。
			const stage2ErrorText = async (response) => {
				try {
					const payload = await response.json();
					return payload && typeof payload.error === "string" ? payload.error : "";
				} catch {
					return "";
				}
			};
			const runStage2 = async () => {
				if (busy) return;
				const body = stage2RunBodyOf(item, sessionId);
				if (body.videoPath === "" || body.sessionId === "") return;
				setBusy(true);
				setNote(null);
				try {
					const response = await window.fetch(STAGE2_RUN_ROUTE, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(body),
					});
					if (response.ok) {
						setNote({ text: STAGE2_RUN_DONE_NOTE, bad: false });
						timerRef.current = window.setTimeout(() => setNote(null), STAGE2_RUN_DONE_MS);
					} else {
						setNote({ text: stage2RunFailureNote(response.status, await stage2ErrorText(response)), bad: true });
					}
				} catch {
					setNote({ text: stage2RunTransportNote(), bad: true });
				} finally {
					setBusy(false);
				}
			};
			const visible = stage2ButtonVisible(item && item.kind, stage) && typeof sessionId === "string" && sessionId !== "";
			return visible
				? h(
						"span",
						{ style: { display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
						h(
							"button",
							{
								type: "button",
								title: busy ? STAGE2_RUN_BUSY_TITLE : STAGE2_BUTTON_TITLE,
								"aria-label": busy ? STAGE2_RUN_BUSY_TITLE : STAGE2_BUTTON_TITLE,
								disabled: busy,
								onClick: (event) => {
									if (event && typeof event.stopPropagation === "function") event.stopPropagation();
									void runStage2();
								},
								style: { ...buttonStyle, fontSize: "11px", padding: "1px 6px", ...(styleOverride || {}) },
							},
							busy ? STAGE2_RUN_BUSY_LABEL : STAGE2_BUTTON_LABEL,
						),
						note === null ? null : h("span", { role: "status", style: { fontSize: "11px", color: note.bad ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-secondary)" } }, note.text),
					)
				: null;
		}
		/* ---- 0.7.0 gallery-action builders（只依赖 h + buttonStyle + KIND_MEDIA_ICON + 上面那段纯函数）----
		   0.8.1 需求1c (t4)：这一段里原来的 assetStage2Button 已经删掉 —— 二采不再往对话里发话，那个按钮换成
		   上面的 AssetStage2Button 组件（它要 useState 管 busy/提示，纯 builder 装不下）。判定（kind=video 且
		   stage 未知/1）与文案仍然只在 0.7.0 纯函数段那一份，托盘卡片 / 共享灯箱 / 内联画廊 / 回合尾画廊四处
		   共用同一个组件，改一处全跟着变（0.7.0 的真机抱怨就是「二采只有托盘有、文案各写一份」）。
		   styleOverride 仍然只写位置差异（画廊那两处的绝对定位），基础外观（含 buttonStyle）留在组件里统一给。
		   这一段整块仍可被测试 new Function 求值（tests/verify-gallery-actions.mjs、
		   tests/gallery_fixture_test.cjs 都是切这一段，不抄副本）。 */
		/* 需求⑧ A4（0.7.0）：媒体读不进来（文件被删 → raw 404、被别的标签删掉）就换成图标占位块，
		不露碎图和黑块。判定与占位块只此一份，托盘卡片 / 灯箱 / 两个画廊都调它；「哪些路径坏了」仍然
		记在各组件自己的 state 里（灯箱坏了不代表卡片也坏了，反之也一样）。 */
		const ASSET_MEDIA_BROKEN_NOTE = "文件已不可读（可能已被删除）";
		const assetMediaBrokenOf = (broken, path) => !!(broken && path && broken[path] === true);
		const assetMediaFallback = (item, note) =>
			h(
				"div",
				{
					style: {
						display: "flex",
						flexDirection: "column",
						alignItems: "center",
						justifyContent: "center",
						gap: "6px",
						width: "100%",
						height: "100%",
						minHeight: "60px",
						padding: "6px",
						background: "var(--dsw-alias-bg-layer-2)",
						color: "var(--dsw-alias-label-secondary)",
						fontSize: "11px",
						textAlign: "center",
					},
					title: note,
				},
				h("span", { style: { fontSize: "28px", lineHeight: 1 } }, KIND_MEDIA_ICON[(item && item.kind) || ""] || "📄"),
				h("span", { style: { maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, (item && item.name) || ""),
				h("span", null, note),
			);
		/* ---- /0.7.0 gallery-action builders ---- */

		/* 灯箱：实时产物带与回合尾画廊共用同一份 markup（需求 11 要求两处点击行为一致）。
		item = { path, name, kind, size?, width?, height? }；size 缺位时 formatBytes 自己返回 ""。
		0.8.1 actions = { sessionId?, stage?, broken?, onMediaError? }：sessionId 决定这一处能不能出「二采」
		（两个画廊有、dock 窗格与预览浮层那条没有——二采要把新视频落到那一采所在的会话目录），stage 决定这支
		视频是否已是二采结果（未知 → 出按钮）。📂 按钮对 image/video/audio/未知 kind 一视同仁。 */
		const assetLightbox = (item, close, actions) =>
			item
				? h(
						"div",
						{
							role: "dialog",
							"aria-modal": "true",
							style: { position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999, padding: "24px" },
							onClick: (event) => {
								if (event.target === event.currentTarget) close();
							},
						},
						h(
							"div",
							{ style: { background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-primary)", borderRadius: "10px", padding: "12px", maxWidth: "min(860px, 92vw)", maxHeight: "90vh", display: "flex", flexDirection: "column", gap: "10px" } },
							h(
								"div",
								{ style: { display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "baseline" } },
								h("strong", { style: { fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, item.name),
								h("span", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)" } }, formatBytes(item.size) || (item.width && item.height ? `${item.width}×${item.height}` : "")),
							),
							/* 0.7.0 需求⑧ A4：资产可能在别处被删掉（另一个标签、清理任务），
							灯箱是最后看到它的地方。调用方（两个画廊）把手里的坏媒体标记与 onError 通过
							actions 递进来，这里就换同一份占位块，不露碎图，也不留未捕获 rejection。 */
							actions && actions.broken === true
								? assetMediaFallback(item, ASSET_MEDIA_BROKEN_NOTE)
								: item.kind === "image"
									/* 0.8.0 J1（推翻 0.7.8「灯箱禁拖原图」那半句）：灯箱里也显示显示副本，而且
									   保持可拖 —— 这里没写 draggable，浏览器默认就是可拖，拖出去的就是被服务
									   的那份字节（有副本 ⇒ 副本 PNG，无副本 ⇒ 原图）。不写 draggable:false 才是
									   验收要的「四处都能拖、带的都是副本」。 */
									? h("img", { src: assetDisplaySrcOf(item), alt: item.name, onError: actions ? actions.onMediaError : undefined, ...(actions && actions.dragProps ? actions.dragProps : {}), "data-asset-bytes": String(Number(item && item.scaled === true ? item.displayBytes : item && item.size) || 0), style: { display: "block", maxWidth: "100%", maxHeight: "64vh", margin: "0 auto" } })
									: item.kind === "video"
										? h("video", { src: assetRawSrcOf(item.path), controls: true, autoPlay: true, onError: actions ? actions.onMediaError : undefined, style: { display: "block", maxWidth: "100%", maxHeight: "64vh", margin: "0 auto" } })
										: h("audio", { src: assetRawSrcOf(item.path), controls: true, autoPlay: true, onError: actions ? actions.onMediaError : undefined, style: { width: "100%", padding: "16px" } }),
							// 0.8.0 验收②：只有真有副本（scaled=true）才给这一行；无副本时一个字都不添。
							item.kind === "image" && thumbDisplayNoteOf(item) !== ""
								? h("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)", lineHeight: "1.5" }, title: thumbBadgeTitleOf(item) }, thumbDisplayNoteOf(item))
								: null,
							/* 0.8.6 t6（BUG5 收尾）：这张现在是「原图 + 超过宿主附件上限 + 还没副本」时，调用方把
							   拦下这次拖拽的理由（dragNote）和那对闸门属性（dragProps，见 assetDragActionGateOf）
							   一起递进来，这里把同一句理由显出来，免得用户只看到「拖不动」却不知道在等什么。
							   判定为什么在调用侧、这里只接：tests/verify-gallery-actions.mjs 用一份【固定名单】
							   eval 这一段灯箱 markup（h/formatBytes/assetDisplaySrcOf/thumbDisplayNoteOf…），
							   这一段里出现任何模块级新名字都会让它 ReferenceError —— 走 actions 是这段保持
							   可 eval 的前提，也顺便把「谁有资格判这张该不该拦」留在手里有事实的那一侧。 */
							actions && typeof actions.dragNote === "string" && actions.dragNote !== ""
								? h("div", { style: { fontSize: "12px", color: "var(--dsw-alias-state-error-primary)", lineHeight: "1.5" } }, actions.dragNote)
								: null,
							h(
								"div",
								{ style: { display: "flex", gap: "8px", justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap" } },
								h(AssetRevealButton, { item }),
								h(AssetStage2Button, { item, stage: actions ? actions.stage : undefined, sessionId: actions && typeof actions.sessionId === "string" ? actions.sessionId : "" }),
								h("button", { type: "button", onClick: close, style: buttonStyle }, "关闭"),
							),
						),
					)
				: null;

		function ComfyProgress(props) {
			const layout = (props && props.layout) || "below";
			const { useEffect, useState } = React;
			// t2-A：能拿到 sessionId 就申报（宿主对 conversation.* 这一族槽的 inject 会给 sessionId：
			// 资产托盘 sidebar.right.pane.tab 那侧 inject:(sessionId) 已在用）。拿不到就留空串——
			// 空串不申报，等于继承模块 scope，也就是「最近一个申报过会话的消费者」（turnTail 上的
			// gallery / retry 与资产托盘都申报得到）所代表的当前会话。两条路都到不了（旧宿主 +
			// 旧服务端）时才退化成不过滤的旧行为，所以这里绝不会把实时行清空。
			const live = useLiveSnapshot(typeof props?.sessionId === "string" ? props.sessionId : "");
			// 画廊位置（需求 11）：dialog 时这里只留进度 chip，产物窗格搬到回合尾画廊的「实时」分组。
			const [position, setPosition] = useState(getGalleryPosition);
			useEffect(() => subscribeGalleryPosition(setPosition), []);
			// SSE 的 files 只有路径没有尺寸 → 尺寸从 img onLoad 的 naturalWidth/Height 补（拿不到按 1:1）。
			const [dims, setDims] = useState({});
			const [preview, setPreview] = useState(null);
			const jobs = live.jobs;
			const artifacts = live.artifacts;
			const showTiles = position !== "dialog";
			// 0.4.x t2-C → 0.5.0 内联画廊：窗格来源按位置分岔。strip = 产物带，但要显式剔掉 retry 那几条
			// ——产物带从今天起会把终态重抽也收进来（内联重抽画廊要能在作业被 prune 之后继续画那一轮），
			// strip 的行为不能跟着变。dialog = 图长在会话流里那一格（ComfyInlineGallery，A2 Definition），
			// dock 这里只留进度/状态行；inlineGalleryReady() 是没注册成功时的兜底（宿主不给 uiConversation
			// 之类），那时退回 0.4.x 的「dock 出在飞图」，别让画面上彻底没有图。
			const tileSources = showTiles
				? artifacts.filter((artifact) => artifact.origin !== "retry")
				: inlineGalleryReady() === true
					? []
					: inFlightTileArtifacts(jobs);

			if (jobs.length === 0 && tileSources.length === 0) return null;

			// 需求 11：SSE/assetRow 只给路径，没有尺寸 → 先按未知（tileBoxOf 走 1:1），
			// img 加载完再用 naturalWidth/Height 修正比例（未知/没变就不 setState，避免回环）。
			const noteDims = (file, element) => {
				const width = Number(element && element.naturalWidth) || 0;
				const height = Number(element && element.naturalHeight) || 0;
				if (width <= 0 || height <= 0) return;
				const known = dims[file];
				if (known && known.width === width && known.height === height) return;
				setDims((current) => ({ ...current, [file]: { width, height } }));
			};

			/* 0.3.0 live-draw: 每抽完成立刻出图(新在前)。需求 11：窗格不再按 job 分行 ——
			所有产物窗格进同一个 flex 行、放不下就换行流动；窗格按来图分辨率（高固定 96px，
			宽 clamp 64–240px）。workflow 名不再占一整列，挪进每张窗格的 title。 */
			const tiles = [];
			// 0.4.x t2-C：循环源是 tileSources —— strip 下＝产物带（与 t23 完全一致），dialog 下＝
			// inFlightTileArtifacts(jobs)（生成中逐张出图）。循环体两边共用：窗格尺寸、title、灯箱
			// 都走同一套 STRIP_* / tileBoxOf / noteDims，不另开一条渲染路径。
			for (const artifact of tileSources) {
				// 0.4.x t6-C：格子清单由 tileSlotsOf 给 —— strip 传 false，slots 就是已落盘那几张
				// （与 t2/t23 的 files 逐条一模一样）；dialog 传 true，按 attempt.total 补出还没抽
				// 出来的格子，slot.file===null 就是其中一格，画成灰底「生成中」占位格。落盘一张就
				// 按下标原位顶掉一格，所以「第 3 张出来了」不会让已出的两张跳动换位。
				const slots = tileSlotsOf(artifact, !showTiles);
				const shown = slots.slice(0, STRIP_FILES_PER_JOB);
				for (const slot of shown) {
					if (slot.file === null) {
						tiles.push(
							h(
								"div",
								{
									key: `${artifact.key}|pending|${slot.index}`,
									title: `${artifact.workflow} · 第 ${slot.index} 张还在生成`,
									"aria-label": `${artifact.workflow} 第 ${slot.index} 张还在生成`,
									style: {
										width: `${STRIP_W_MIN}px`,
										height: `${STRIP_TILE_H}px`,
										borderRadius: "8px",
										border: "1px dashed var(--dsw-alias-border-l1)",
										background: "var(--dsw-alias-bg-layer-2)",
										color: "var(--dsw-alias-label-secondary)",
										fontSize: "11px",
										display: "flex",
										alignItems: "center",
										justifyContent: "center",
										flex: "0 0 auto",
									},
								},
								"生成中",
							),
						);
						continue;
					}
					const file = slot.file;
					const known = dims[file];
					const tileTitle = `${artifact.workflow} · ${fileBaseOf(file)}`;
					if (IMAGE_EXT_RE.test(file)) {
						tiles.push(
							h("img", {
								key: `${artifact.key}|${file}`,
								src: assetRawSrcOf(file), // 0.8.0：这一格的数据源是 SSE 的 files 列表，只有路径没有资产行 ⇒ 走 raw 回退（同 0.7.8）；地址仍走 assetRawSrcOf，不许自己拼
								alt: fileBaseOf(file),
								title: tileTitle,
								loading: "lazy",
								onLoad: (event) => noteDims(file, event.currentTarget),
								onClick: () => setPreview({ path: file, name: fileBaseOf(file), kind: "image" }),
								style: {
									...tileBoxOf(known && known.width, known && known.height, STRIP_TILE_H, STRIP_W_MIN, STRIP_W_MAX),
									objectFit: "cover",
									borderRadius: "8px",
									display: "block",
									cursor: "zoom-in",
									border: "none",
									padding: "0",
									background: "transparent",
								},
							}),
						);
					} else if (VIDEO_EXT_RE.test(file) || AUDIO_EXT_RE.test(file)) {
						const mediaKind = VIDEO_EXT_RE.test(file) ? "video" : "audio";
						tiles.push(
							h(
								"button",
								{
									key: `${artifact.key}|${file}`,
									type: "button",
									title: tileTitle,
									onClick: () => setPreview({ path: file, name: fileBaseOf(file), kind: mediaKind }),
									style: { ...buttonStyle, maxWidth: `${STRIP_W_MAX}px` },
								},
								`${KIND_MEDIA_ICON[mediaKind] || "♪"} ${fileBaseOf(file)}`,
							),
						);
					} else {
						tiles.push(
							h(
								"span",
								{
									key: `${artifact.key}|${file}`,
									title: tileTitle,
									style: { fontSize: "11px", color: "var(--dsw-alias-label-secondary)", maxWidth: `${STRIP_W_MAX}px`, alignSelf: "center", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
								},
								`${fileIconOf(file)}${fileBaseOf(file)}`,
							),
						);
					}
				}
				// 0.4.x t6-C：计数口径从 files 换成 slots —— strip 下两者等长（+N 语义不变），
				// dialog 下超出 STRIP_FILES_PER_JOB 的是「格子」（含还没抽出来的那几格）。
				const rest = slots.length - shown.length;
				if (rest > 0) {
					tiles.push(
						h(
							"span",
							{ key: `rest-${artifact.key}`, title: `${artifact.workflow} 还有 ${rest} 个产物`, style: { fontSize: "11px", color: "var(--dsw-alias-label-secondary)", alignSelf: "center" } },
							`+${rest}`,
						),
					);
				}
			}

			const rows = jobs.slice(0, 4).map((job) => {
				const percent = percentOf(job);
				const running = job.state === "queued" || job.state === "uploading" || job.state === "running";
				const stageText =
					job.state === "queued"
						? "排队中…"
						: job.state === "uploading"
							? "上传图片…"
							: job.state === "running"
								? `生成中${job.max > 0 ? ` ${percent}%` : "…"}`
								: job.state === "done"
									? "已完成 ✓"
									: job.state === "canceled"
										? "已取消"
										: `失败：${String(job.error || "").slice(0, 60)}`;
				const barColor =
					job.state === "error"
						? "var(--dsw-alias-state-error-primary)"
						: job.state === "done"
							? "var(--dsw-alias-state-success-primary)"
							: "var(--dsw-alias-brand-primary)";
				return h(
					"div",
					{
						key: jobKey(job),
						style: { display: "flex", alignItems: "center", gap: "8px", minWidth: 0 },
					},
					h("span", { style: { fontWeight: 600, color: "var(--dsw-alias-label-primary)" } }, "ComfyUI"),
					h(
						"span",
						{
							title: job.label || job.workflow,
							style: {
								maxWidth: "16rem",
								overflow: "hidden",
								textOverflow: "ellipsis",
								whiteSpace: "nowrap",
								color: "var(--dsw-alias-label-secondary)",
							},
						},
						job.label || job.workflow,
					),
					h(
						"div",
						{
							role: "progressbar",
							"aria-valuenow": percent,
							"aria-valuemin": 0,
							"aria-valuemax": 100,
							style: {
								flex: "1 1 auto",
								minWidth: "80px",
								height: "6px",
								borderRadius: "3px",
								background: "var(--dsw-alias-bg-layer-2)",
								overflow: "hidden",
							},
						},
						h("div", {
							style: {
								width: `${job.state === "queued" ? 8 : Math.max(4, percent)}%`,
								height: "100%",
								borderRadius: "3px",
								background: barColor,
								opacity: running && job.max === 0 ? 0.55 : 1,
								transition: "width 0.4s ease",
							},
						}),
					),
					h(
						"span",
						{ title: job.stage || stageText, style: { fontVariantNumeric: "tabular-nums", color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap" } },
						stageText,
					),
				);
			});

			return h(
				"div",
				{
					style: {
						display: "flex",
						flexDirection: "column",
						gap: "4px",
						paddingBlock: "4px",
						paddingInline: "8px",
						fontSize: "12px",
						borderTop: "1px solid var(--dsw-alias-border-l1)",
						boxSizing: "border-box",
						// Match the composer card body width (same token dsh-cost-meter's
						// qstrip row uses: --dsh-chat-content-width, fallback 720px).
						...(layout === "sidebar"
							? { width: "100%", maxWidth: "230px", marginInline: "0" }
							: { width: "min(100%, var(--dsh-chat-content-width, 720px))", marginInline: "auto" }),
					},
				},
				tiles.length > 0
					? h(
							"div",
							{ key: "live-tiles", style: { display: "flex", flexWrap: "wrap", alignItems: "flex-start", gap: "6px", paddingBlock: "2px" } },
							...tiles,
						)
					: null,
				...rows,
				jobs.length > 4 ? h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-secondary)" } }, `+${jobs.length - 4} 个任务`) : null,
				// 灯箱用 fixed 定位（脱离这个 column 容器），点窗格即预览 —— 与回合尾画廊同一份 markup。
				/* 0.8.6 t6（BUG5）：实时带里的图同样是「刚落地、还没有副本」的那一批，所以这里也把闸门
				   递进灯箱（无副本 + 超过宿主附件上限 ⇒ <img> 拖不出去并写明在等什么；有副本 ⇒ 拖副本）。 */
				preview ? assetLightbox(preview, () => setPreview(null), assetDragActionGateOf(preview, preview.path)) : null,
			);
		}

		/* ---------------- shared bits for the settings panel ---------------- */

		const labelStyle = { color: "var(--dsw-alias-label-secondary)", fontSize: "12px" };
		const buttonStyle = {
			padding: "4px 10px",
			borderRadius: "6px",
			border: "1px solid var(--dsw-alias-border-l1)",
			background: "var(--dsw-alias-bg-layer-1)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: "12px",
			cursor: "pointer",
		};
		const inputStyle = {
			padding: "6px 8px",
			borderRadius: "6px",
			border: "1px solid var(--dsw-alias-border-l1)",
			background: "var(--dsw-alias-bg-layer-1)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: "12px",
			boxSizing: "border-box",
		};

		const jsonPost = async (path, body) => {
			const response = await window.fetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			const data = await response.json().catch(() => null);
			if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
			return data;
		};

		/* t21：重抽直跑要按状态码分流（202/409/404），jsonPost 会把非 2xx 折成 Error 并丢掉状态码，
		所以另开一个带状态的版本；jsonPost 本身一个字没改，既有调用方与 fixture 都不受影响。 */
		const jsonPostStatus = async (path, body) => {
			const response = await window.fetch(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			const data = await response.json().catch(() => null);
			return { status: response.status, ok: response.ok, data };
		};

		/* ---------------- workflow management (per kind tab) ---------------- */

		/* 0.9.6 需求②（T7/C2）：kind 白名单新增 inpaint（局部重绘）。KIND_LABELS 仍只服务「读得懂」的地方
		   （卡片无障碍名、抽屉与绑定行的 kind 名）——卡面那颗 kind chip 已按需求③ 摘掉。
		   0.9.6 需求②（T7/C2）：PH_VOCAB 补 mask_name（局部重绘蒙版占位符，服务端 T5 的 {{mask_name}} 口径），
		   追加在表尾：image_name..image_name4 的相对顺序是 tests/verify-per-entry-ui.mjs:412 钉死的，不动。 */
		const KIND_LABELS = { image: "生图", edit: "图片编辑", video: "生视频", tts: "TTS", outpaint: "扩图", inpaint: "局部重绘", upscale: "高清放大" };
		const PH_VOCAB = [
			"prompt",
			"negative",
			"seed",
			"width",
			"height",
			"steps",
			"cfg",
			"denoise",
			"left",
			"right",
			"top",
			"bottom",
			"text",
			"voice",
			"image_name",
			"image_name2",
			"image_name3",
			"image_name4",
			// 0.8.6 t17（需求① R6 配套）：多图输入的 5..8 号槽位名，紧跟 image_name4（1..4 原位不动），
			// 与服务端 lib/workflows.js 的 PH_VOCAB 同源（那边的 IMAGE_SLOT_PH 由 t16 在同一处落地）——
			// 不补的话新绑定的槽位名在面板上会落进「自定义」。
			"image_name5",
			"image_name6",
			"image_name7",
			"image_name8",
			"image_subfolder",
			"megapixel",
			"multiple",
			// 0.2.1: ResolutionSelector aspect ratio, 二采 upscaler multiplier, 一采 steps
			"aspect_ratio",
			"upscale",
			"stage1_steps",
			"duration",
			"video_name",
			"video_name2",
			"audio_name",
			"audio_name2",
			// 0.9.6 需求②：局部重绘蒙版占位符（黑白 PNG、白＝要重绘），与服务端 lib/workflows.js 的 mask_name 同源。
			"mask_name",
			   /* 0.9.10 需求①（R1，T17 收尾）：服务端 T3 的七枚缩放占位符，名字与服务端 lib/workflows.js 的
			   RESIZE_PH 逐字同源、顺序也一致（那边是绑定与 autoBind R23 的唯一记名，客户端不另起名字）。
			   仍旧【追加在表尾】：前 34 项的相对顺序是 tests/verify-per-entry-ui.mjs 与
			   tests/verify-tts-binding-vocab.mjs 钉着的，末位 mask_name 之后才轮到这七枚。
			   为什么要进这张表：R23 会把 ImageResizeKJv2 / ImageScale / ImageScaleToTotalPixels 这类节点的
			   upscale_method、keep_proportion、divisible_by 等输入自动绑成这些 ph；面板上没有这些名字时，
			   作者想看一眼「这条输入被谁占了」就得掉进「自定义…」手打，拼错就是一条绑不上的死绑定。
			   取值范围与枚举归【节点自己】（七个 class 各不相同），所以这里只给名字、不给取值。 */
			"resize_algorithm",
			"resize_mode",
			"resize_width",
			"resize_height",
			"resize_scale_value",
			"resize_scale_side",
			"resize_multiple_of",
		];
		/* 0.9.9 需求②：高清放大那一档【另开一张表】，而不是把三枚新占位符塞进上面那张共用表。原因：
		   上面那张表同时是 image/edit/outpaint/video 与 kind 缺失时的兜底词表，那五档的绑定下拉因此多不出
		   跟自己无关的选项；tests/verify-tts-binding-vocab.mjs 与 tests/verify-per-entry-ui.mjs 还逐字钉着
		   它的项数与末位（0.9.10 需求① 之后：41 项、末位 resize_multiple_of，mask_name 仍在它们之前）。
		   三者的【单位各不相同】（拆成三个的理由 —— 绑定是 ph→输入的直写，
		   不做单位换算）：target_mp＝目标面积（插件口径 1 MP = 1e6 px，落 ResizeImageMaskNode 的
		   resize_type.megapixels）；target_mult＝每边线性倍率（落 resize_type.multiplier，节点窗 0.01–8）；
		   target_short＝目标短边像素（落 SeedVR2VideoUpscaler 的 resolution）。三枚的值都由服务端
		   lib/runtime.js 的 upscale-target 那一步从目标面积换算出来，编辑器里手选只是让作者能把目标槽接上，
		   实际数值跑图时覆盖。服务端 lib/workflows.js 的 PH_VOCAB 是一张扁表（不分 kind），那边三枚已并入；
		   upscale 这张 = 共用表 + 那三枚，所以 0.9.10 那七枚 resize ph 在 upscale 档也一并可见（R23 在
		   kind=upscale 时确实会把 ImageScaleBy / ImageScaleToTotalPixels 绑成 resize_*，两档共存不冲突）。 */
		const PH_VOCAB_UPSCALE = [...PH_VOCAB, "target_mp", "target_mult", "target_short"];
		const PH_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
		/* 0.6.3 C7（需求①客户端）：占位符词表按 kind 分发。PH_VOCAB 一字未改，仍是 image/edit/outpaint/video
		四类的词表，同时也是 kind 缺失/未知时的兜底——phVocabFor 对这四类返回【同一个数组引用】，
		所以下面 renderCandidateRow 能用 `=== PH_VOCAB` 判出「没被收窄」，非 tts 的下拉逐字节不变。
		tts 那份取自 F5 / IndexTTS / MOSS 语音节点的 inputs：文本、音色、种子、两条切割参数、三条采样参数，
		再加 MOSS 的八枚情绪开关；最后八个的首字母大写必须与节点 inputs 逐字一致（占位符名最终要落到图里的
		输入名，写错就绑不上）。旧 TTS 条目里绑过、但已不在新表里的 ph 不会被吞：phOptionsFor 把它补成一条
		可选项，下拉里原样显示并保持选中。表本身由 tests/verify-tts-binding-vocab.mjs 逐条钉住。 */
		const PH_VOCAB_TTS = [
			"text",
			"voice",
			"narrator_voice",
			"seed",
			"max_chars_per_chunk",
			"max_text_tokens_per_segment",
			"temperature",
			"top_p",
			"top_k",
			"Happy",
			"Angry",
			"Sad",
			"Surprised",
			"Afraid",
			"Disgusted",
			"Calm",
			"Melancholic",
		];
		const phVocabFor = (kind) => (kind === "tts" ? PH_VOCAB_TTS : kind === "upscale" ? PH_VOCAB_UPSCALE : PH_VOCAB);
		/* 下拉的完整选项表：（不绑定）/ 该 kind 的词表 / 旧条目里已绑定但不在词表的 ph / 自定义…。
		bound 传空串或非字符串时只剩前后三档，跟 0.6.2 的表一致（tts 之外词表本来就没收窄）。 */
		const phOptionsFor = (kind, bound) => {
			const vocab = phVocabFor(kind);
			const list = [{ value: "", label: "（不绑定）" }, ...vocab.map((ph) => ({ value: ph, label: ph }))];
			if (typeof bound === "string" && bound !== "" && bound !== "__custom" && !vocab.includes(bound)) list.push({ value: bound, label: bound });
			list.push({ value: "__custom", label: "自定义…" });
			return list;
		};

		/* ---------------- 0.4.0 玻璃卡片列表的共用小件（t2） ----------------
		卡面按「品牌家族」取图：GET /comfyui/card-art?family=<key>（图就是仓库根
		cards/<key>.webp，640×320＝2:1；右半是品牌 mark，所以卡面文字只占左边，右侧留 38% 不给文字用）。
		family 优先用条目行里的 entry.family（lib/routes/workflows.js 现成字段，服务端可能稍后才落地）；
		缺就本地按名字判——规则与 lib/families.js 的 NAME_RULES 一字对齐：tokens＝名字切段后整段相等
		（允许「token＋纯数字尾巴」，如 qwen2 / krea2 / ltx2），joinedPrefixes＝去掉分隔符后的整名做
		前缀（只给不会误伤英文词的复合 token，所以 z-image / z image / zimageturbo 都算 zimage，而
		animation-helper 不会被认成 anima）。先列出的家族先赢（所以 flux-krea-distill 归 krea2）。
		都不中就是 "blank"（中性玻璃卡，永远有图）；图 class_type 那一层只有服务端看得见，客户端不做。 */
		const CARD_ART_ROUTE = "/comfyui/card-art";
		/* F-11（t10）：路由那边是 Cache-Control: public, max-age=86400（tests/verify-card-art.mjs 把
		这条当契约钉着），URL 又不带版本，换一张卡面图最长得被旧缓存黏住 24h。所以 URL 上带一枚
		素材版本号：换图（或改了 cards/*.webp 的内容）就把这里 bump 一次，浏览器自然当新资源取。
		tests/verify-card-art.mjs 断言它等于 package.json 的 version，等于把「发版时别忘」变成断言。
		路由只读 family 这个 query key，多带一个 v 对它完全透明（那边没动，也不在本轮改动范围内）。 */
const CARD_ART_ASSET_REV = "0.9.10";
		const FAMILY_RULES = [
			{ family: "index-tts", tokens: [], joinedPrefixes: ["indextts"] },
			{ family: "minimax-h3", tokens: ["minimax", "hailuo"], joinedPrefixes: ["minimax", "hailuo"] },
			{ family: "zimage", tokens: ["zimage"], joinedPrefixes: ["zimage"] },
			{ family: "krea2", tokens: ["krea"], joinedPrefixes: ["krea"] },
			{ family: "ltx2-3", tokens: ["ltx"], joinedPrefixes: ["ltx"] },
			{ family: "moss", tokens: ["moss"], joinedPrefixes: ["moss", "mossimage"] },
			{ family: "qwen", tokens: ["qwen"], joinedPrefixes: ["qwen"] },
			{ family: "flux", tokens: ["flux"], joinedPrefixes: ["flux"] },
			{ family: "anima", tokens: ["anima"], joinedPrefixes: [] },
			// 0.9.9：SeedVR 高清放大一族（lib/families.js 同名条目，逐字同步：
			// tests/verify-card-art.mjs F-10 与 tests/verify-moss-family.mjs §4 逐条比对）。
			{ family: "seedvr", tokens: ["seedvr"], joinedPrefixes: ["seedvr"] },
		];
		const familyOfName = (text) => {
			const segments = String(text || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
			if (!segments.length) return "";
			const joined = segments.join("");
			for (const rule of FAMILY_RULES) {
				for (const token of rule.joinedPrefixes || []) {
					if (joined.startsWith(token)) return rule.family;
				}
				for (const segment of segments) {
					for (const token of rule.tokens) {
						if (segment === token) return rule.family;
						if (segment.startsWith(token) && /^[0-9]+$/.test(segment.slice(token.length))) return rule.family;
					}
				}
			}
			return "";
		};
		const familyOf = (entry) => {
			const stated = String((entry && entry.family) || "").trim().toLowerCase();
			if (stated === "blank") return "blank"; // 服务端明说认不出就别再拿名字猜一遍
			return familyOfName(stated) || familyOfName(entry && entry.name) || "blank";
		};
		const cardArtSrc = (family) => `${CARD_ART_ROUTE}?family=${encodeURIComponent(family)}&v=${encodeURIComponent(CARD_ART_ASSET_REV)}`;

		/* 无输入框上传：名字只能来自文件名，所以这里把名字清洗成服务端认的那条
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/（lib/workflows.js 的 NAME_RE）：去扩展名，
		连续非法字符换一枚 -，掐掉首尾非字母数字（服务端会剥但不能剥光），截到 64；
		清洗空了给 "workflow"。重名按 -2、-3… 递增，且递增后缀要留在 64 字符以内。 */
		const cleanWorkflowName = (raw) => {
			const stem = String(raw || "").replace(/\.[A-Za-z0-9]+$/, "");
			const dashed = stem.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").replace(/[^A-Za-z0-9]+$/, "");
			return dashed.slice(0, 64) || "workflow";
		};
		const uniqueWorkflowName = (base, taken) => {
			const names = new Set((taken || []).map((name) => String(name)));
			if (!names.has(base)) return base;
			for (let n = 2; n < 1000; n += 1) {
				const suffix = `-${n}`;
				const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
				if (!names.has(candidate)) return candidate;
			}
			return `${base.slice(0, 59)}-999`;
		};

		/* 拖拽落子后的乐观显示序：names 里的条目按新序排在前面，没点到的（含新加的）
		保持服务端原序跟在后面。POST /order 失败就把它清空＝显示序回滚到服务端序。 */
		const applyLocalOrder = (list, names) => {
			if (!Array.isArray(names) || !names.length) return list;
			const wanted = names.map((name) => String(name));
			const rest = list.filter((entry) => !wanted.includes(String(entry && entry.name)));
			const head = wanted.map((name) => list.find((entry) => String(entry && entry.name) === name)).filter(Boolean);
			return head.concat(rest);
		};

		/* 0.6.1 C4（需求④再改版）：抽屉不再进网格 ⇒ 0.6.0 那套「插到行尾格（rowEndSlotAfter）＋
		按列数取模落列（drawerColumnOf）」的机制整体撤掉，抽屉改成锚在被点卡片 wrapper 底下的浮层
		（见 renderCard 的 wrapper 与 renderDrawer 的 absolute 定位）。这两条纯函数已删，
		回归钉见 tests/verify-drawer-align.mjs 的负向断言（抽屉不参与网格 ⇒ 别的卡片永不被推动）。 */
		const DRAWER_ROW_H = 44; // 单行操作区的紧凑高度；卡片上浮量＝它，抽屉正好盖在卡片原处
		/* 抽屉那条行只用图案：笔／标签／垃圾桶 ＋ 提示词技能的文件图标。图案本身 aria-hidden，
		动作名走按钮的 aria-label 与 title（读屏软件与鼠标 hover 都还读得到中文）。 */
		const drawerIcon = (paths) =>
			h(
				"svg",
				{ width: "15", height: "15", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", "data-icon": "drawer", style: { display: "block", flex: "0 0 auto" } },
				paths.map((d) => h("path", { key: d, d })),
			);
		const DRAWER_ICON_PATHS = {
			pencil: ["M4 20h4L20 8l-4-4L4 16v4z", "M14 6l4 4"],
			tags: ["M3 3h8l10 10-8 8L3 11V3z", "M7.5 7.5h.01"],
			trash: ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13", "M10 11v6", "M14 11v6"],
			skill: ["M6 3h9l4 4v14H6z", "M15 3v4h4", "M9 12h7", "M9 16h7"],
		};
		const drawerIconButtonStyle = { display: "inline-flex", alignItems: "center", justifyContent: "center", width: "30px", height: "30px", padding: "0", flex: "0 0 auto", border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", background: "var(--dsw-alias-bg-layer-2)", color: "var(--dsw-alias-label-primary)", cursor: "pointer" };
		const drawerZhChipStyle = { display: "inline-flex", alignItems: "center", gap: "4px", flex: "0 0 auto", color: "var(--dsw-alias-label-primary)", fontSize: "12px", whiteSpace: "nowrap" };
		/* 0.6.5 T15（用户 0.6.5 需求②）：抽屉里的「提示词技能」面板压成【一条行高】并改 fixed 锚定。
		旧形态是 absolute 浮在卡片底下（textarea 140px 高＋「保存技能」按钮），而网格那层带
		overflow:hidden（C4 为卡片上浮加的边界）⇒ 面板下半截连按钮一起被裁掉，用户点不到保存。
		现在面板渲染在网格【之外】（见下面 renderDrawer 之后、上传 file input 旁边的挂载），用触发按钮的
		getBoundingClientRect 换算视口坐标，因此与网格裁切彻底无关。卡片 wrapper 有 transform，
		在里面写 fixed 反而会被 transform 变成「相对卡片」并被网格裁掉 —— 这是它必须挂在网格外的原因。
		下面四段算术全是纯函数（不碰 DOM、不读全局），切片边界给 tests/verify-drawer-skill.mjs 真跑。 */
		const SKILL_PANEL_MIN_W = 220; // 契约：技能浮层最小宽度 220px
		const SKILL_PANEL_H = 38; // 契约：单行高度（36–44 之间，与操作区同量级）
		const skillBaseNameOf = (skillPath) => {
			if (typeof skillPath !== "string") return "";
			const parts = skillPath.split(/[\\/]+/).filter(Boolean); // 服务端 skill 是 "skills/edit/Minimax-H3--API.md"；反斜杠形态也认
			return parts.length ? parts[parts.length - 1] : "";
		};
		const skillHasFile = (entry) => !!(entry && typeof entry.skill === "string" && entry.skill !== "");
		// 两个请求体的形状（服务端只认这三个键：lib/routes/workflows.js:455-545）
		const skillDeleteBodyOf = (entryName, kindValue) => ({ name: String(entryName ?? ""), kind: String(kindValue ?? "") });
		const skillSaveBodyOf = (entryName, kindValue, text) => ({ ...skillDeleteBodyOf(entryName, kindValue), text: typeof text === "string" ? text : "" });
		const skillPanelRectOf = (anchor, viewportWidth, panelWidth = SKILL_PANEL_MIN_W) => {
			const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : SKILL_PANEL_MIN_W * 2;
			const want = Number.isFinite(panelWidth) && panelWidth > 0 ? panelWidth : SKILL_PANEL_MIN_W;
			// 优先取 220 下限；视口不够宽就收到 vw-16（左右各留 8px 边距），再窄有个 160px 的地板（比这更窄的视口浏览器自己也放不下）
			const width = Math.max(160, Math.min(Math.max(want, SKILL_PANEL_MIN_W), vw - 16));
			const left = anchor && Number.isFinite(anchor.left) ? anchor.left : 8;
			const bottom = anchor && Number.isFinite(anchor.bottom) ? anchor.bottom : 8;
			return { left: Math.round(Math.max(8, Math.min(left, vw - width - 8))), top: Math.round(bottom + 4), width: Math.round(width) };
		};
		const skillPanelStyleOf = (rect) => {
			const r = rect && typeof rect === "object" ? rect : { left: 8, top: 8, width: SKILL_PANEL_MIN_W };
			return {
				position: "fixed", left: r.left, top: r.top, width: r.width, height: SKILL_PANEL_H, zIndex: 40,
				display: "flex", alignItems: "center", gap: "6px", flexWrap: "nowrap", padding: "0 8px",
				borderRadius: "10px", border: "1px solid var(--dsw-alias-border-l1)", background: "var(--dsw-alias-bg-layer-1)",
				boxShadow: "0 10px 24px rgba(0, 0, 0, 0.38)", boxSizing: "border-box", minWidth: 0,
			};
		};
		/* 0.8.6 需求④：「从 GitHub 下载预设技能」那一行挂在技能浮层【正下方】另一条视口级 fixed 小条里。
		为什么不塞进技能浮层那一行：tests/verify-drawer-skill.mjs 钉死那一行是「两枚按钮＋一枚 span」的单行
		（×、选择技能文件、文件名），预设按钮塞进去既撞那条计数钉，又会在 nowrap 的 38px 单行里被挤掉 ——
		那正是 0.8.6 需求① 刚修掉的「第二行被边缘裁切」同一类毛病。坐标照 t4 的做法全交给纯函数：
		宽度至少容下一颗按钮加一句说明（SKILL_PRESET_BAR_MIN_W 起），右边界收进视口，顶部再夹进视口下沿，
		卡片排在第几行都裁不到它（网格那层 overflow:hidden 与卡片 transform 都管不到视口级 fixed）。 */
		const SKILL_PRESET_BAR_MIN_W = 320;
		const SKILL_PRESET_BAR_H = 34;
		const skillPresetBarRectOf = (rect, viewportWidth, viewportHeight) => {
			const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : SKILL_PANEL_MIN_W * 2;
			const base = rect && typeof rect === "object" ? rect : { left: 8, top: 8, width: SKILL_PANEL_MIN_W };
			const baseW = Number.isFinite(base.width) && base.width > 0 ? base.width : SKILL_PANEL_MIN_W;
			const width = Math.max(160, Math.min(Math.max(baseW, SKILL_PRESET_BAR_MIN_W), vw - 16));
			const wantLeft = Number.isFinite(base.left) ? base.left : 8;
			const left = Math.max(8, Math.min(wantLeft, vw - width - 8));
			const anchorBottom = (Number.isFinite(base.top) ? base.top : 8) + (Number.isFinite(base.height) && base.height > 0 ? base.height : SKILL_PANEL_H);
			let top = Math.round(anchorBottom + 4);
			if (Number.isFinite(viewportHeight) && viewportHeight > 0) top = Math.max(8, Math.min(top, Math.round(viewportHeight - SKILL_PRESET_BAR_H - 8)));
			return { left: Math.round(left), top, width: Math.round(width) };
		};
		const skillPresetBarStyleOf = (rect, viewportWidth, viewportHeight) => {
			const r = skillPresetBarRectOf(rect, viewportWidth, viewportHeight);
			return {
				position: "fixed", left: r.left, top: r.top, width: r.width, minHeight: SKILL_PRESET_BAR_H, zIndex: 40,
				display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", padding: "4px 8px",
				borderRadius: "10px", border: "1px solid var(--dsw-alias-border-l1)", background: "var(--dsw-alias-bg-layer-1)",
				boxShadow: "0 10px 24px rgba(0, 0, 0, 0.38)", boxSizing: "border-box", minWidth: 0,
			};
		};

		/* 编辑区（需求 3/4/5/6/7）：即改即存的 debounce 时长与「二采放大倍率」的取值域。
		debounce 280ms 落在需求给的 250–300ms 区间里：连着换 select、敲数字，只发一次
		POST /comfyui/workflows/save。upscale 的上下限跟服务端一个来源（lib/workflows.js:88-89
		UPSCALE_MIN/UPSCALE_MAX = 1/4）；UPSCALE_STEP 只是【退回值】：手输数字框真正吸附的步长取服务端下发的
		upscaleDomain.step（lib/workflows.js:92-96 PARAM_OPTIONS.upscale，实测 0.05），拿不到才按 0.5；
		定值走 preset 按钮、一点不吸附（F-13，见下面 clampUpscaleValue 的注释）。 */
		/* 0.6.0 C2（需求⑤：编辑页候选按节点分组 + ComfyUI 原生节点样式与社区配色）：
		节点主色按 class_type 归到社区习惯的六档，都没命中走白。判定先按 class_type，
		class_type 空（图里没 _meta 也没写 class）才退回节点的 title；六档顺序固定为
		紫 → 黄 → 红 → 蓝 → 绿 → 灰：CLIPTextEncode 不撞黄（黄只认 *CLIP…Loader 这几条），
		所以它自然落到绿（提示词）；VAELoader／VAEDecode／各种 Latent 走红；LoadImage 走灰。 */
		const NODE_ACCENT_RULES = [
			["purple", /UNETLoader|CheckpointLoader|LoraLoader|ModelLoader|ModelPatch|unet/i],
			["yellow", /CLIPLoader|DualCLIPLoader|CLIPVisionLoader|TripleCLIPLoader|clip.*loader/i],
			["red", /VAELoader|VAE(?:Decode|Encode)|VAEDecodeAudio|Latent|EmptyLatent|SaveLatent|LoadLatent/i],
			["blue", /KSampler|SamplerSelect|SamplerCustom|BasicScheduler|Scheduler|RandomNoise|BasicGuider|Guider|Sigma/i],
			["green", /PrimitiveString|String|Prompt|^Text|CLIPTextEncode/i],
			["gray", /LoadImage|LoadImageMask|VHS_Load|LoadVideo|LoadAudio/i],
		];
		const nodeAccentOf = (classType, title) => {
			const classText = String(classType === null || classType === undefined ? "" : classType);
			const hintText = classText === "" ? String(title === null || title === undefined ? "" : title) : "";
			const probe = classText + hintText;
			for (const rule of NODE_ACCENT_RULES) if (rule[1].test(probe)) return rule[0];
			return "white";
		};
		/* 节点卡的三件套色值：header 底（ComfyUI 那种深灰条）、header 文字、以及左侧 3px 竖条的类别色。
		集中放这里，renderEditor 里只引常量，不散落色值。 */
		const NODE_ACCENT_COLOR = { purple: "#9a6ce0", yellow: "#d4a72c", red: "#e06666", blue: "#6aa6e0", green: "#57b06a", gray: "#8f9aa8", white: "#d9dee6" };
		const NODE_HEADER_BG = "#2a2d34";
		const NODE_HEADER_TEXT = "#e9ecf2";
		/* 候选按【源节点】分组：一张节点卡一组。组序＝候选在图里第一次出现的顺序（服务端 graph 序，
		稳定不重排），组内按 input 名排。node 缺失的候选照样成组（key 是空串，卡头写「未标注节点」），
		一个都不丢：各组 items 加起来永远等于传进来的候选数（编辑区那行「N 个候选」按这个数写）。 */
		const groupCandidatesByNode = (candidates) => {
			const list = Array.isArray(candidates) ? candidates : [];
			const groups = [];
			const seen = new Map();
			for (const candidate of list) {
				const node = candidate && candidate.node !== null && candidate.node !== undefined ? String(candidate.node) : "";
				let group = seen.get(node);
				if (!group) {
					group = { node, classType: "", title: "", items: [] };
					seen.set(node, group);
					groups.push(group);
				}
				group.items.push(candidate);
				if (!group.classType && candidate && candidate.class) group.classType = String(candidate.class);
				if (!group.title && candidate && candidate.title) group.title = String(candidate.title);
			}
			for (const group of groups) group.items.sort((left, right) => String(left && left.input ? left.input : "").localeCompare(String(right && right.input ? right.input : "")));
			return groups;
		};
		/* 0.6.2 C6：服务端两份「这张图不会照原样跑」的答案进编辑区后怎么落地——
		rewriteBypass（改写链旁路，形状就是 lib/workflows.js detectRewriteChain 的答案：detected /
		targets[].{node,input,injected,chain,reason} / 顶层 chain、injected；reason 为 "self-encode"
		时只注入不剪）与 opaqueNodes（未安装节点的 id 数组）。所有判断都收在这几个纯函数里，
		renderEditor 只引结果、JSX 里不留条件。两份都空（0.6.1 那种旧条目）时一律给空答案：
		候选原样返回（连数组引用都不换），提示整块不渲染。 */
		const rewriteBypassOf = (source) => {
			const info = source && typeof source === "object" ? source.rewriteBypass : null;
			if (info === null || typeof info !== "object" || Array.isArray(info) || info.detected !== true) return null;
			const ids = (list) => (Array.isArray(list) ? list.map((id) => String(id)) : []);
			const targets = (Array.isArray(info.targets) ? info.targets : [])
				.filter((target) => target !== null && typeof target === "object" && typeof target.node === "string" && target.node !== "")
				.map((target) => ({ node: target.node, input: typeof target.input === "string" ? target.input : "", injected: typeof target.injected === "string" ? target.injected : "", chain: ids(target.chain) }));
			if (targets.length === 0) return null;
			return { reason: info.reason === "self-encode" ? "self-encode" : "rewrite-chain", targets, chain: ids(info.chain), injected: ids(info.injected) };
		};
		const opaqueNodeIdsOf = (source) => (source && Array.isArray(source.opaqueNodes) ? source.opaqueNodes.map((id) => String(id)) : []);
		/* 不提供候选行、也不出节点卡的那批 id：被剪掉的改写节点（顶层 chain 并上每个目标自己的 chain）
		加上未安装节点。注入节点只活在运行时那份图里，面板拿到的图里没有它，这里也不必放行。 */
		const hiddenNodeIdsOf = (source) => {
			const ids = new Set();
			const bypass = rewriteBypassOf(source);
			if (bypass !== null) {
				for (const id of bypass.chain) ids.add(id);
				for (const target of bypass.targets) for (const id of target.chain) ids.add(id);
			}
			for (const id of opaqueNodeIdsOf(source)) ids.add(id);
			return ids;
		};
		const visibleAnalyzeCandidatesOf = (source) => {
			const list = source && Array.isArray(source.candidates) ? source.candidates : [];
			const hidden = hiddenNodeIdsOf(source);
			if (hidden.size === 0) return list; // 旧条目：分组与计数走的是同一个引用，DOM 不会变
			return list.filter((candidate) => !hidden.has(candidate && candidate.node !== null && candidate.node !== undefined ? String(candidate.node) : ""));
		};
		const rewriteBypassNoticeOf = (source) => {
			const bypass = rewriteBypassOf(source);
			if (bypass === null) return "";
			const where = bypass.targets.map((target) => `#${target.node}${target.input === "" ? "" : `.${target.input}`}`);
			const cut = new Set(bypass.chain);
			for (const target of bypass.targets) for (const id of target.chain) cut.add(id);
			const tail = cut.size === 0 ? "这条链只注入、不剪上游节点" : `原链的 ${cut.size} 个节点运行时会从图里剪掉`;
			return `已旁路提示词改写链，运行时用注入的字符串节点替换原链${where.length === 0 ? "" : `（提示词写进 ${where.join("、")}）`}；${tail}。`;
		};
		const opaqueNoticeOf = (source) => {
			const ids = opaqueNodeIdsOf(source);
			if (ids.length === 0) return "";
			const shown = ids.slice(0, 4).map((id) => `#${id}`).join("、");
			return `含未安装节点，运行时会被剔除（${shown}${ids.length > 4 ? ` 等 ${ids.length} 处` : ""}）；这些节点不提供绑定。`;
		};
		const bypassNoticesOf = (source) => [rewriteBypassNoticeOf(source), opaqueNoticeOf(source)].filter((line) => line !== "");

		/* 0.6.0 C3（需求⑦）：条目级百万像素 / 重抽数。count 那把尺跟服务端 lib/settings.js 完全同一条
		（COUNT_MIN/COUNT_MAX）；mp 则有两把尺，0.7.1 需求④ 拍板（docs/0.7.1-decisions.md D1）：
		全局那把是 MP_MIN/MP_MAX＝0.5–4，因为那个数是【每一次该 kind 的调用】没指定尺寸时的默认，
		填大了等于每次调用都多烧一遍 GPU，所以故意留得温和；条目那把是 MP_MIN/NODE_MP_MAX＝0.5–16，
		因为「为该工作流单独设置」是用户点名给某一条 API 的决定，它能驱动的只有 ResolutionSelector
		那个节点，而那个节点自己的硬上限就是 16（lib/pixels.js 的 NODE_MP_MAX）——上限取节点上限，
		下限仍与全局同一个 0.5，条目永远不可能低于全局下限。客户端把条目那两枚数字框按【条目尺】
		校验（下面 ENTRY_MP_*），服务端 normalizeEntrySettings 是同一把尺的权威；非法值不写进草稿、
		不排保存，错误当场写在内联提示上，服务端 400 只是兜底。kind=tts 没有这套设置（语音合成
		没有像素尺寸，抽卡数走 ttsCount），服务端对 tts 的任何 settings 都回 400。
		下面三个纯函数是 tests/verify-per-entry-ui.mjs 切片求值的对象：注释里不放花括号，
		这样按花括号配对切出来的片段能直接 new Function 求值。 */
		const ENTRY_MP_MIN = 0.5;
		// 条目尺：上限是节点硬上限 NODE_MP_MAX（服务端 lib/pixels.js），不是全局滑杆的 MP_MAX=4。
		const ENTRY_MP_MAX = 16;
		const ENTRY_MP_STEP = 0.1;
		const ENTRY_COUNT_MIN = 1;
		const ENTRY_COUNT_MAX = 8;
		const ENTRY_COUNT_STEP = 1;
		// 服务端 lib/settings.js 里可吃条目级设置的 kind 同集合。
		const ENTRY_SETTINGS_KINDS = ["image", "edit", "outpaint", "video", "upscale"];
		/* 0.9.9 需求②：这一类【不设抽数】。upscale 与 video 同形 —— 服务端 kindTakesEntryCount 不含
		upscale，lib/runtime.js 的 UPSCALE_DRAW_COUNT=1 连条目级 count 都不读，所以这一档压根没有
		count 这个键。以前「无抽数」只有 video 一个例外，散在三处 `k !== "video"`；现在摊成一张表，
		下一类无抽数 kind 只改这里。 */
		const ENTRY_NO_COUNT_KINDS = ["video", "upscale"];
		/* 0.9.9 需求②：upscale 那一档的 mp 不是「生图分辨率」那把尺，而是【放大完成后的面积】，
		窗口与 lib/pixels.js 的 UPSCALE_MIN_MP/MAX 同源（3.6864 = 2K 2560×1440，16.777 = 4096×4096，
		即 ResizeImageMaskNode 的 16.0 节点-MP）。服务端 lib/settings.js 的 normalizeEntrySettings 对
		upscale 条目按这把尺【拒绝】非法值（不夹），这里同步同一把尺，免得存了才被 400 挡回来。 */
		const ENTRY_UPSCALE_MP_MIN = 3.6864;
		const ENTRY_UPSCALE_MP_MAX = 16.777;
		/* 0.9.9 需求②：面板滑杆那把全局尺（settings.upscaleMp）与上面条目尺同一窗口，同源于
		lib/pixels.js 的 UPSCALE_MIN_MP / UPSCALE_DEFAULT_MP / UPSCALE_MAX_MP。命名刻意与上面二采
		（生视频那对 UPSCALE_MIN/MAX ＝ 1–4 的 latent 放大器倍率）分开，两回事别混。 */
		const UPSCALE_TARGET_MP_MIN = 3.6864;
		const UPSCALE_TARGET_MP_DEFAULT = 8.2944;
		const UPSCALE_TARGET_MP_MAX = 16.777;
		/* 控件该不该出现、开不开、框里显示什么数，一个纯函数说完：没勾选时框里显示的是 effective
		（＝此刻真正生效的全局值），所以「首次勾选」＝把 effective 那份值原样接过来当初始值。
		video 没有重抽数这一问（服务端 effective.count 恒 1）；tts 整块不渲染，show=false。
		C3-B（t17）新增 showMp：这一档适不适用只认服务端给的 settingsEffective.mp——它明确是 null
		就说明这个 kind 根本没有百万像素口径（lib/settings.js 的 kindTakesEntryMp=false，例如 outpaint
		与 tts），客户端不许自己按 kind 字符串再推一遍；字段缺失（老服务端没这个键）算【适用】，
		免得把那边给过的数字吞掉。settingsRaw 里可能还留着历史 mp，只如实回读，不据它判适用性。 */
		const perEntryControlsOf = (entryKind, settingsStored, effective) => {
			const k = typeof entryKind === "string" ? entryKind : "";
			const stored = settingsStored && typeof settingsStored === "object" ? settingsStored : null;
			const eff = effective && typeof effective === "object" ? effective : {};
			const perWorkflow = stored !== null && stored.perWorkflow === true;
			const showCount = !ENTRY_NO_COUNT_KINDS.includes(k);
			const showMp = eff.mp !== null;
			const mpPick = showMp ? (perWorkflow && Number.isFinite(Number(stored.mp)) ? Number(stored.mp) : Number(eff.mp)) : null;
			const countPick = perWorkflow && Number.isFinite(Number(stored.count)) ? Number(stored.count) : Number(eff.count);
			return {
				show: ENTRY_SETTINGS_KINDS.includes(k),
				enabled: perWorkflow,
				perWorkflow,
				showCount,
				showMp,
				mp: Number.isFinite(mpPick) ? mpPick : null,
				count: showCount ? (Number.isFinite(countPick) ? countPick : 1) : 1,
				/* 「没有抽数」这一栏在回显里要说清是【这一类不设抽数】还是【视频重抽固定 1 次】——
				   两句是不同的事实，别把 upscale 念成视频。老服务端/老调用方没这个字段时按视频那句兜底。 */
				countFixedText: k === "upscale" ? "该类型不设抽数（恒出 1 张）" : "视频重抽固定 1 次",
				source: eff.source === "entry" ? "entry" : "global",
			};
		};
		/* 提交前的即时校验：mp 是条目尺 0.5–16 的数值（上限＝节点硬上限，不是全局滑杆的 4，理由见上面
		那段两把尺的说明），count 是 1–8 的整数（video 不校验 count，
		showMp=false 那一侧同样不校验，因为那一栏压根没有控件）。errors 按字段分开回报，
		调用方按栏挂提示：哪一栏非法就只挡哪一栏的写入，另一栏的合法改动照常提交（C3-A，t17）。 */
		const perEntrySettingsIssue = (entryKind, mpText, countText, showMp = true) => {
			const k = typeof entryKind === "string" ? entryKind : "";
			const errors = {};
			if (showMp !== false) {
				const mp = Number(mpText);
				/* upscale 用的是【目标面积】那把尺（2K–4096²），不是条目尺 0.5–16；两把尺的下限差得远，
				   拿 0.5 去放行 2K 以下的放大目标，等于让服务端在跑图时抛一个本可以当场挡住的错。 */
				const mpMin = k === "upscale" ? ENTRY_UPSCALE_MP_MIN : ENTRY_MP_MIN;
				const mpMax = k === "upscale" ? ENTRY_UPSCALE_MP_MAX : ENTRY_MP_MAX;
				const mpRange = k === "upscale" ? `${mpMin}–${mpMax}（高清放大这一档的量的是【放大完成后的面积】：2K=3.6864 是下限、4K=8.2944 是缺省、16.777 约等于 4096×4096 是上限）` : `${mpMin}–${mpMax}`;
				if (mpText === null || mpText === undefined || String(mpText).trim() === "" || !Number.isFinite(mp)) errors.mp = `百万像素必须是 ${mpRange} 之间的数值`;
				else if (mp < mpMin || mp > mpMax) errors.mp = `百万像素只能是 ${mpRange}（收到 ${mp}）`;
			}
			if (!ENTRY_NO_COUNT_KINDS.includes(k)) {
				const count = Number(countText);
				if (countText === null || countText === undefined || String(countText).trim() === "" || !Number.isInteger(count)) errors.count = `重抽数只能是 ${ENTRY_COUNT_MIN}–${ENTRY_COUNT_MAX} 的整数`;
				else if (count < ENTRY_COUNT_MIN || count > ENTRY_COUNT_MAX) errors.count = `重抽数只能是 ${ENTRY_COUNT_MIN}–${ENTRY_COUNT_MAX}（收到 ${count}）`;
			}
			return { ok: Object.keys(errors).length === 0, errors };
		};
		/* 要写给服务端的那份 settings：tts／未知 kind 一律不带这个键；没勾选只带 perWorkflow:false
		（服务端规定 mp/count 只能在勾选时携带）；勾选带 perWorkflow:true 加 mp，video 连 count 都不带
		（服务端 video 的 count 恒 1）。跟库里已存的那份一模一样就返回 null＝这次连 settings 键都不发
		（服务端：省略＝保留原值），免得每存一次都往 index.json 塞一份没人改过的设置；从没勾过、
		现在也没勾 → 同样 null（0.5.0 条目的 index.json 因此保持字节不变）。 */
		const perEntrySettingsPayload = (entryKind, draft, stored) => {
			const k = typeof entryKind === "string" ? entryKind : "";
			if (!ENTRY_SETTINGS_KINDS.includes(k)) return null;
			const d = draft && typeof draft === "object" ? draft : null;
			const payload = {};
			if (d !== null && d.perWorkflow === true) {
				payload.perWorkflow = true;
				/* C3-B（t17）：不适用那一档时草稿里 mp 就是 null——这里不能 Number(null)＝0 地把它当成
				一个数字塞进 payload（服务端会照着存 0 或直接 400）。count 同理，null 不算整数。 */
				const mp = d.mp === null || d.mp === undefined ? Number.NaN : Number(d.mp);
				/* 2 位小数对 0.5–4 那把尺够用（0.1 步进），但 upscale 的精确档位是 4 位小数（4K = 8.2944、
				   2K = 3.6864）——吸到 8.29 就等于把用户钉的 4K 悄悄改成 8.29 MP。upscale 按 4 位吸。 */
				if (Number.isFinite(mp)) payload.mp = k === "upscale" ? Math.round(mp * 1e4) / 1e4 : Math.round(mp * 100) / 100;
				if (!ENTRY_NO_COUNT_KINDS.includes(k)) {
					const count = d.count === null || d.count === undefined ? Number.NaN : Number(d.count);
					if (Number.isInteger(count)) payload.count = count;
				}
			} else payload.perWorkflow = false;
			const prev = stored && typeof stored === "object" ? stored : null;
			const prevOn = prev !== null && prev.perWorkflow === true;
			if (!prevOn && payload.perWorkflow === false) return null;
			if (prevOn && payload.perWorkflow === true) {
				const prevMp = Number(prev.mp);
				const prevCount = Number(prev.count);
				const sameMp = payload.mp === undefined ? !Number.isFinite(prevMp) : Number.isFinite(prevMp) && prevMp === payload.mp;
				const sameCount = payload.count === undefined ? !Number.isFinite(prevCount) : Number.isFinite(prevCount) && prevCount === payload.count;
				if (sameMp && sameCount) return null;
			}
			return payload;
		};
		/* 只读回显那一行（没勾选时它就是「当前生效的全局值」那句说明）：video 不提重抽次数。
		两处 Number 之前都先判 null／undefined——Number(null) 是 0，不判就会在【压根没量到数】的时候
		摆出一句「百万像素 0 MP」这种假数字。 */
		const perEntryReadoutOf = (controls) => {
			const c = controls && typeof controls === "object" ? controls : {};
			const mpKnown = !(c.mp === null || c.mp === undefined) && Number.isFinite(Number(c.mp));
			const mpText = mpKnown ? String(Math.round(Number(c.mp) * 100) / 100) : "未设置";
			const tail = c.perWorkflow === true ? "（该工作流）" : "（全局）";
			if (c.showMp === false) {
				const altCountKnown = !(c.count === null || c.count === undefined) && Number.isFinite(Number(c.count));
				const altCount = altCountKnown ? String(Number(c.count)) : "未设置";
				return c.showCount === false ? `该类型不适用百万像素 · 视频重抽固定 1 次${tail}` : `该类型不适用百万像素 · 重抽 ${altCount} 次${tail}`;
			}
			if (c.showCount === false) return `百万像素 ${mpText} MP · ${typeof c.countFixedText === "string" && c.countFixedText !== "" ? c.countFixedText : "视频重抽固定 1 次"}${tail}`;
			const countKnown = !(c.count === null || c.count === undefined) && Number.isFinite(Number(c.count));
			const countText = countKnown ? String(Number(c.count)) : "未设置";
			return `百万像素 ${mpText} MP · 重抽 ${countText} 次${tail}`;
		};
		/* 0.9.8 需求①：卡片第二行原先那枚「主图定尺寸」chip 连同它的判定函数一起删掉 ——
		   插件不再宣称能按图结构识别「宽高由主图决定」的条目（服务端列表行不再给 mainImageSized /
		   mainImageSizeNote，目录与 comfy_inspect 里那套标记也撤了），所以这里没有任何可判的依据；
		   宽高这件事改由 comfy_edit 的 size 参数文案对模型说清楚（index.js 的 EDIT_SIZE_PARAM）。 */
		const AUTOSAVE_DEBOUNCE_MS = 280;
		const UPSCALE_MIN = 1;
		const UPSCALE_MAX = 4;
		const UPSCALE_STEP = 0.5;
		const UPSCALE_PRESETS_FALLBACK = [1.25, 1.5, 1.75, 2];
		/* F-04（t10）：二采放大倍率的取值换算，客户端跟服务端同一把尺（UPSCALE_MIN/MAX 就是
		lib/workflows.js:88-89 那对常量的副本）。以前输入框只有 min/max 两个属性，手输 99 / 0 一路
		存进 store，直到跑图才在 lib/workflows.js:618 抛「upscale must be a number 1–4」——那时一张
		图已经跑废了。现在当场按【调用方给的步长】吸附再夹进 [MIN,MAX]（步长口径见下面 F-13 那条注释）；空值／非数字返回 null，调用方
		按「删掉这个键，回到图内原值」处理（跟 patchDefault 清空别的键一个语义）。
		服务端 /workflows/save 现在也会挡（lib/routes/workflows.js 的 assertStorableDefaults → 400），
		但客户端先夹一遍，用户就不会看到「存进去了又被打回」。 */
		/* F-13（t11）：step 参数决定要不要吸附网格。step===null＝【只夹区间、不吸附】——服务端下发的
		preset（1.25／1.75）本身就在合法域里，硬按 0.5 吸一遍会把「按钮上印的数」跟「存进去的数」
		变成两回事（实测 1.25 存成 1.5、1.75 存成 2）。手输数字框传服务端取值域的 step
		（lib/workflows.js:94 PARAM_OPTIONS.upscale.step，实测 0.05）；不传 step 参数仍按 UPSCALE_STEP
		吸附，保持 t10 的行为。 */
		const clampUpscaleValue = (value, step) => {
			if (value === undefined || value === null || value === "") return null;
			const raw = Number(value);
			if (!Number.isFinite(raw)) return null;
			const snap = step === null ? null : Number.isFinite(step) && step > 0 ? step : UPSCALE_STEP;
			const stepped = snap === null ? raw : snap > 0 ? Math.round(raw / snap) * snap : raw;
			const bounded = Math.min(UPSCALE_MAX, Math.max(UPSCALE_MIN, stepped));
			return Math.round(bounded * 1000) / 1000; // 0.1+0.2 这类浮点尾巴别带进 store
		};
		/* F-13（t11）：手输路径的吸附步长从服务端下发的 upscale 取值域取（没给就退回 UPSCALE_STEP）。 */
		const upscaleStepOf = (options) => {
			const domain = (options && options.upscale) || {};
			return Number.isFinite(domain.step) && domain.step > 0 ? domain.step : UPSCALE_STEP;
		};
		/* F-14（t11）：存量条目里可能躺着越界的 defaults.upscale——t3–t9 客户端还没 clamp 时存进去的，
		或者 cordis.patch.yml 的 defaults 迁移（那条路从不校验这个键）。服务端 /workflows/save 现在会挡
		（assertStorableDefaults → 400），而编辑区是【整份草稿回送】⇒ 之后改任何一处都 400，F-03 又不让
		带着未存改动退出编辑区，人就永久卡死。装载时先把这个键夹进 [MIN,MAX]（只夹不吸附，1.25 这类
		合法预设原样保留；读不出数的键直接删＝回到图内原值），下一次写入自然自愈。 */
		const normalizeStoredDefaults = (defaults) => {
			if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) return {};
			const next = { ...defaults };
			if (next.upscale !== undefined && next.upscale !== null && next.upscale !== "") {
				const bounded = clampUpscaleValue(next.upscale, null);
				if (bounded === null) delete next.upscale;
				else next.upscale = bounded;
			}
			return next;
		};
		/* F-17（t13）：二采倍率数字框「显示文本 → 提交值」的判定，抽成纯函数（fixture 能切这段真源码
		求值，不用造 DOM 事件）。旧写法是每键受控：手输小数按下「.」那一下 type=number 的 DOM 回报
		value="" ⇒ 当场 patchDefault("upscale", undefined) 把键删掉＋排一次保存，接着敲「5」变成 5
		再夹成 4 —— 用户想输 2.5，落库 4。现在打字期间只更新本地文本（跟本文件 CountRow 那处
		multiple／count 同一范式：onChange 只 setLocal，onBlur／回车才 commit），判定全在这里。
		返回 {commit, reason, value, text}：commit=false 一律不动 defaults、不排保存，text 是回填进框
		的显示值（退回当前已存值）；reason 只给人看：badInput | empty | partial | garbage | unchanged。 */
		const upscaleTextOf = (value) => (value === undefined || value === null || value === "" ? "" : String(value));
		const resolveUpscaleText = (text, current, step, badInput) => {
			const back = upscaleTextOf(current);
			// 兜底两条（需求给的最低限）：框里是空、或 validity.badInput —— 直接 return，什么都不动。
			if (badInput === true) return { commit: false, reason: "badInput", text: back };
			// t16：逗号当小数点处理 —— inputMode=decimal 在小数逗号区域打出来的就是「，」，
			// 不换过来「2,」会被判成乱码、文本被回填，等于把同一个洞从点号搬到逗号。只换第一个逗号。
			const raw = upscaleTextOf(text).trim().replace(",", ".");
			if (raw === "") return { commit: false, reason: "empty", text: back };
			if (!/^\d+(?:\.\d+)?$/.test(raw)) {
				// 「2.」「.5」是没输完的中间态；「abc」这类是乱码。两种都不提交，只把文本回填成已存值。
				return { commit: false, reason: /^[\d.]+$/.test(raw) ? "partial" : "garbage", text: back };
			}
			const value = clampUpscaleValue(raw, step); // 吸附＋夹区间：跟 patchDefault／服务端同一把尺
			if (value === null) return { commit: false, reason: "garbage", text: back };
			if (value === Number(current)) return { commit: false, reason: "unchanged", text: upscaleTextOf(value) };
			return { commit: true, reason: null, value, text: upscaleTextOf(value) };
		};
		/* 编辑区玻璃容器：半透明只能拿 token 换算（color-mix 把 bg-layer token 掺进
		transparent）。调用处会先写一条实色 token 兜底，再写这条，不认识 color-mix 的内核
		只丢掉后一条，不会变成全透明。 */
		const glassMix = (token, alpha) => `color-mix(in srgb, var(--dsw-alias-${token}) ${alpha}%, transparent)`;
		/* 悬浮栏在窄容器里改挂右下角的宽度阈值（需求 4：窄的时候别遮内容）。 */
		const RAIL_NARROW_PX = 640;
		/* 0.9.6 t15 需求① · t27：「增链为扩图」在设置页这一侧的两件东西。
		   ① 抽屉那颗图案自己另开一张路径表 —— 不能塞进 DRAWER_ICON_PATHS：
		      tests/verify-drawer-align.mjs:138 把那张表钉成「pencil,skill,tags,trash 四键不多不少」，
		      tests/verify-drawer-skill.mjs:216 又把抽屉行里的 drawerIcon( 调用钉成恰好四枚。
		      按钮整块由面板末尾的 renderChainAction 渲染（抽屉那行只放一次函数调用），
		      所以这两条计数钉都不动。 */
		const DRAWER_CHAIN_ICON_PATHS = Object.freeze(["M10 7H7a4 4 0 0 0 0 8h3", "M14 7h3a4 4 0 0 1 0 8h-3", "M9 11h6"]);
		/* 宽度算术（tests/verify-drawer-align.mjs:126-135 那条 240px 最窄列的账）：四枚图案 30px ＋ 本枚 24px
		   ＋ 六段 gap 6px ＋ 中文 chip 约 40px ＋ 左右内边距 16px ＝ 236px ≤ 240px。
		   这枚刻意比其它图案窄 6px，就是为了第五枚挤进最窄列时既不换行也不被 overflow:hidden 裁掉。 */
		const DRAWER_CHAIN_ICON_BTN_W = 24;
		/* ② 上传回执的口径（纯函数，测试跑现势）：保存路 kind=outpaint 时服务端才在回执里带
		   outpaintChainResult = { applied, alreadyChained, board, carrier, notes[], problems[] }
		   （lib/routes/workflows.js:298-… 造它，:953 挂上回执）；kind 不是 outpaint ⇒ 这条键压根不存在。
		   三态分开讲，别把「没链」混进「已上传，可以直接用」：
		   · 没这条键 ⇒ 与增链无关（旧文案原样，不打扰用户）
		   · applied:true ⇒ 链刚写上，扩图表单可以直接跑
		   · alreadyChained:true ⇒ 这条图本来就有外补画板（作者自带或已增过），没改图，也能直接跑
		   · 其余 ⇒ 【已上传但没有自动增链】：主句说清下一步在哪点（点【增链】），原因（problems／notes 原话）
		     与「会被 422 拒」这个后果进 detail → console.warn 诊断日志。
		   0.9.7 ②（backlog 375-378）：三支的可见文案都收成用户点名的那两句（「已完成补链」/「本来就有」/
		   「无外补蒙版节点组，点【增链】」），画板档位与服务端长说明退到 detail；三态的 level/chained 一个没松。 */
		const uploadChainDetailOf = (boardLabel, notes, problems, verdict) => {
			const bits = [`增链判定：${verdict}`];
			if (boardLabel !== "") bits.push(`画板档位：${boardLabel}`);
			if (notes.length > 0) bits.push(`服务端说明：${notes.join("；")}`);
			if (problems.length > 0) bits.push(`服务端提示：${problems.join("；")}`);
			return bits.join("；");
		};
		const uploadChainReceiptOf = (name, chainResult) => {
			const head = `已上传「${name}」`;
			if (chainResult === null || chainResult === undefined || typeof chainResult !== "object") {
				return { level: "ok", chained: false, unrelated: true, text: `${head}，模型现在可以用 workflow="${name}"。`, detail: "" };
			}
			const notes = outpaintChainStringsOf(chainResult.notes);
			const problems = outpaintChainStringsOf(chainResult.problems);
			const boardOut = chainResult.board && typeof chainResult.board === "object" ? chainResult.board : null;
			const boardLabel = boardOut ? OUTPAINT_FORM_KIT_LEVEL_LABELS[boardOut.kind] ?? boardOut.class ?? "" : "";
			if (chainResult.applied === true) {
				return {
					level: "ok",
					chained: true,
					unrelated: false,
					/* 0.9.7 ②（backlog 375-378）：用户点名的第二句就是「已完成补链」——画板档位、服务端 notes
					   不再挤进这条一闪而过的 toast，改走下面的 detail（调用处进 console.warn 诊断日志）。
					   「没链上」绝不混成成功：chained 只在 applied／alreadyChained 两支为 true，
					   第三支仍是 level:"error"（chain-ui 3.8/3.9 的语义护栏 + 自变异对照钉着这个形状）。 */
					text: `${head}，已完成补链。模型现在可以用 workflow="${name}"。`,
					detail: uploadChainDetailOf(boardLabel, notes, problems, "已完成补链"),
				};
			}
			if (chainResult.alreadyChained === true) {
				return {
					level: "ok",
					chained: true,
					unrelated: false,
					/* 幂等那支照旧不许冒领「已增链」：这里只说「本来就有，没有改动图」。 */
					text: `${head}，这条链本来就有，没有改动图。模型现在可以用 workflow="${name}"。`,
					detail: uploadChainDetailOf(boardLabel, notes, problems, "本来就有（服务端一个字节都没改）"),
				};
			}
			const why = problems.join("；") !== "" ? problems.join("；") : notes.join("；");
			return {
				level: "error",
				chained: false,
				unrelated: false,
				/* 0.9.7 ②：主句只留用户能行动的那句（无外补蒙版节点组 + 点【增链】）；「为什么没链上」
				   （problems／notes 原话）和 422 这个后果进 detail → console.warn，不再在 toast 里念节点类名。
				   level 仍是 error、chained 仍是 false ⇒ 文案变短没有把「这条目跑不了扩图」糊过去。 */
				text: `${head}，当前工作流无外补蒙版节点组，点击卡片下方【增链】按钮以正常使用。`,
				detail: `没有自动增链：${why !== "" ? why : "服务端没有给出原因"}；这条目现在跑不了扩图（提交会被服务端以 422 拒绝）——在这条工作流的卡片上点【增链】，或在扩图预览表里点同一颗按钮，就能把这条链补上。`,
			};
		};

		/* 条目级中文透传（SPEC-host-settings.md 补记2）：zhMap 是 settings GET/POST 信封里
		effective.passthroughZh 的整表快照（条目名→布尔；没有这一行＝关）。saveZh(条目名, 布尔)
		把改动并进当前整表后以 {passthroughZh: 整表} POST（整表替换，不是单键 patch），
		zhStatus 是那次写入的状态（saving|saved|error），沿用其它行的提示文案样式。
		勾选某条目＝宿主的动态 section 要求模型把用户明示的中文提示词原样作为该工具的
		prompt/text 传入（跑批回执也会点名这一条目）；不勾选＝不要求，模型可自行翻译。
		旧的五枚 kind 级开关（每个 kind 一枚布尔）已从面板整体移除：面板既不读也不写那些
		legacy 键——真机里已有的旧勾选仍靠服务端回退链（map 行 → legacy kind → false）生效，
		面板在某条目上点一次就写该条目的 map 行，完成这一条目的换算（取消勾选必须写显式 false，
		删行会退回 legacy 层＝又变成开）。 */
		function WorkflowPanel({ kind, zhMap, zhStatus, saveZh }) {
			const { useCallback, useEffect, useRef, useState } = React;
			const [entries, setEntries] = useState(null); // null = loading
			const [status, setStatus] = useState("");
			const [statusKind, setKindStatus] = useState("info"); // info|error|ok
			/* editor：null＝列表模式；否则 {name, family, graph, slots, defaults, candidates,
			bindings, customMode, options, busy}。需求 6 起 graph 存的是 /workflows/graph 拿回来的
			原对象（编辑态不再把图序列化成可编辑文本），只在即改即存 POST /save 时原样回传；
			defaults 也从 JSON 文本改成真对象——编辑区里没有任何 JSON 框了。 */
			const [editor, setEditor] = useState(null);
			/* 即改即存（需求 7）：saveState = {status: ""|saving|saved|error, message}，驱动编辑区
			顶部那枚 chip；saveTimer 是 debounce 句柄；editorRef 让 debounce 到点时读到最新的 editor
			（闭包里那份会过期）；pendingRef 是【本 debounce 窗口改过的字段表】(Map，见 F-02 注释)——
			POST 失败整表回滚，错误写在 chip 上，不静默。 */
			const [saveState, setSaveState] = useState({ status: "", message: "" });
			const saveTimer = useRef(null);
			const editorRef = useRef(null);
			const pendingRef = useRef(null);
			/* F-08（t10）：面板自己起的 UI 定时器（「已保存」chip 1.5s 复位、上传新卡 1.6s 高亮）都登记
			在这里，卸载时统一 clearTimeout —— 以前这两个没人管，切页签后还会打一次 setState。 */
			const uiTimers = useRef([]);
			/* F-05（t10）：卡片可按键盘操作，关掉抽屉时要把焦点送回那张卡，所以留一张 name→节点 的表。 */
			const cardRefs = useRef(new Map());
			/* F-05（t10）：抽屉展开后把焦点送进第一个动作。这里不用 autoFocus：抽屉挂载那一帧
			maxHeight 还是 0（展开动画），autoFocus 会在动画前抢焦点、顺带把页面滚一下。 */
			const drawerActionRef = useRef(null);
			/* 悬浮栏（需求 4）：editorShellRef 是编辑区外壳；实测宽度 < RAIL_NARROW_PX 时悬浮栏从
			sticky 侧挂改成挂右下角。回到顶部要滚的是最近的可滚祖先，不一定是 window。 */
			const editorShellRef = useRef(null);
			const [railNarrow, setRailNarrow] = useState(false);
			/* F-17（t13）：二采倍率数字框的【本地文本】。打字期间只动这个，不碰 defaults、不排保存；
			失焦或回车才解析提交（见 resolveUpscaleText）。跟着已存值同步的那个 effect 在下面。 */
			const [upscaleText, setUpscaleText] = useState("");
			/* 0.6.0 C3（需求⑦）：条目级百万像素 / 重抽数两个数字框的【本地文本】，套路跟 upscale 那两处
			一样（F-17）：打字期间只动这里，失焦或回车才校验提交；还有块内那行越界提示。 */
			const [entryMpText, setEntryMpText] = useState("");
			const [entryCountText, setEntryCountText] = useState("");
			const [entryMpError, setEntryMpError] = useState("");
			const [entryCountError, setEntryCountError] = useState("");

			/* ---- 卡片列表本体的本地 UI 态（0.4.0：拖拽排序 + 抽屉 + 无输入框上传） ----
			localOrder：拖拽落子的乐观显示序（名字数组）。POST /order 成功 → reload 后清空；
			失败 → 也清空＝显示序回滚到服务端序（服务端那边一次都没写进去）＋ flash。
			drag：{name, over, side} — 正在拖的卡 / 当前落点卡 / 插到它左半(before)还是右半(after)。
			openName：抽屉同时只开一个；再点同一张卡、点网格空白处、或进编辑态都收起。
			hoverName：悬停抬起（translateY(-2px)）靠本地态驱动，CSS :hover 在同一元素上跟
			transform 过渡打架（DSH 面板没有可挂钩的 hover token）。"__add__"＝首格虚线卡。
			（0.6.2 L1：这里曾有一个「现量出来的网格列数」state，C4 把抽屉改成锚定浮层后没人读它，已删。） */
			const [localOrder, setLocalOrder] = useState(null);
			const [drag, setDrag] = useState(null);
			const [openName, setOpenName] = useState(null);
			const [hoverName, setHoverName] = useState("");
			const [drawerIn, setDrawerIn] = useState(false); // 抽屉展开动画的 0→1
			/* 抽屉里两块内联编辑（都不是弹窗）：标签 chips 每改一次就 POST /meta；
			提示词技能（0.6.5 T15 改版）＝一条 fixed 单行浮层，只认服务端那份技能文件：面板里没有任何
			可编辑文本框，.md 只出现在这里，不进编辑区也不进上传流程。 */
			const [tagEdit, setTagEdit] = useState(null); // {name, tags, value, busy}
			const [skillEdit, setSkillEdit] = useState(null); // 0.6.5 T15：{name, busy, rect}——没有文本内容字段，技能正文只在插件 store/skills/ 的文件里
			/* 0.6.5 T15：技能浮层渲染在网格之外（卡片 wrapper 有 transform，在里面写 fixed 会被 transform
			接管、照样被网格 overflow 裁掉），所以需要三个 ref：触发按钮＝落位锚点；面板自身＝「点外面」判定；
			隐藏的 .md 选择器＝「选择技能文件」按钮弹它。 */
			const skillAnchorRef = useRef(null);
			const skillPanelRef = useRef(null);
			const skillFileInput = useRef(null);
			/* 0.8.6 t4（用户 0.8.6 需求①）：标签编辑器也搬出网格 ⇒ 同样的两个 ref：标签按钮＝落位锚点，
			浮层自身＝「点外面」判定。与技能那三个 ref 互不共用：两块浮层各自算各自的落位。 */
			const tagAnchorRef = useRef(null);
			const tagPanelRef = useRef(null);
			/* 0.8.7 BUG②（真机 m00104/m00105）：0.8.6 把浮层搬出网格之后，落位高仍是 tagEditorRectOf 的缺省期望
			高 TAG_PANEL_H=44，而这一格真实内容（chips 一行 ＋ 上下 8px padding ＋ 200px 宽输入框 ＋ 可能的
			「已到 8 枚上限」/「保存中…」提示）自然高约 76–84px ⇒ maxHeight=44 就在浮层内部长出一条滚动条，
			把输入框切掉半截。这里改成按真实内容高自适应：挂载后（paint 前，所以不闪）现量 tagPanelRef 的
			scrollHeight，把量到的内容高交给【同一个】tagEditorRectOf 重算 rect ⇒ 首行下挂／底部装不下上翻／
			四边留 8px／矮视口夹到 vh-2*pad 这套落位语义与内部滚动兜底全部原样复用，绝不自己算 top。
			四条硬规矩：① 这是无条件的顶层调用，`React.useLayoutEffect || useEffect` 是一次性的常量选择
			（不是条件调用），hooks 顺序每帧一致；② 只在浮层真的渲染出来那一格量（openName 必须等于
			tagEdit.name，否则面板根本不在 DOM 里）；③ 量不到（未挂载／隐藏到 0／脏值）就原样返回，绝不把
			高度写坏；④ 新 rect 与旧 rect 四值全同就一次 setState 都不发——否则 setTagEdit 会把自己依赖的
			[tagEdit, openName] 重新点着，无限自激。anchor 一路带在草稿里（openTags 存、writeTags 三个分支带过），
			重算才有锚点可用；拿不到锚点时 tagEditorRectOf 退到边距处那条最小面板，不抛异常。 */
			const layoutEffect = React.useLayoutEffect || useEffect;
			layoutEffect(() => {
				if (!tagEdit || openName !== tagEdit.name) return undefined;
				const panel = tagPanelRef.current;
				if (!panel) return undefined;
				const content = Math.ceil(panel.scrollHeight);
				if (!Number.isFinite(content) || content <= 0) return undefined;
				const cs = typeof window.getComputedStyle === "function" ? window.getComputedStyle(panel) : null;
				const wanted = tagPanelBoxHOf(content, cs && Number.parseFloat(cs.borderTopWidth), cs && Number.parseFloat(cs.borderBottomWidth));
				if (!(wanted > 0)) return undefined;
				const next = tagEditorRectOf(tagEdit.anchor || null, { width: window.innerWidth, height: window.innerHeight }, { height: wanted });
				const prev = tagEdit.rect || {};
				if (next.left === prev.left && next.top === prev.top && next.width === prev.width && next.height === prev.height) return undefined;
				setTagEdit((current) => (current && current.name === tagEdit.name ? { ...current, rect: next } : current));
				return undefined;
			}, [tagEdit, openName]);
			/* 0.6.5 T15（契约③）：浮层脱离文档流 ⇒ 关闭只能挂在事件上。Escape、点在面板与触发按钮之外、
			页面滚动、窗口尺寸变化都收起它（契约允许「关闭」或「重算」二选一，这里选关闭：卡片正在上浮动画里
			时重算出来的位置反而更飘）。scroll 必须 capture —— 面板可能被任何可滚的容器带着走，只订阅 window 会漏。 */
			useEffect(() => {
				if (!skillEdit) return undefined;
				const inside = (node) => {
					if (!node || typeof node !== "object") return false;
					const panel = skillPanelRef.current;
					const anchor = skillAnchorRef.current;
					if (panel && typeof panel.contains === "function" && panel.contains(node)) return true;
					// 触发按钮自己负责 toggle，不能先被这里关掉再被它打开
					return !!(anchor && typeof anchor.contains === "function" && anchor.contains(node));
				};
				const onKey = (event) => {
					if (event.key === "Escape") setSkillEdit(null);
				};
				const onPointerDown = (event) => {
					if (!inside(event.target)) setSkillEdit(null);
				};
				const dismiss = () => setSkillEdit(null);
				window.addEventListener("keydown", onKey);
				window.addEventListener("pointerdown", onPointerDown, true);
				window.addEventListener("scroll", dismiss, true);
				window.addEventListener("resize", dismiss);
				return () => {
					window.removeEventListener("keydown", onKey);
					window.removeEventListener("pointerdown", onPointerDown, true);
					window.removeEventListener("scroll", dismiss, true);
					window.removeEventListener("resize", dismiss);
				};
			}, [skillEdit]);
			/* 0.8.6 需求④：条目没有技能文件时，先探一次「GitHub 上有没有这个家族的预设技能」，
			有就给一颗「从 GitHub 下载预设技能（<family>）」的按钮，点了等于手工上传那份 .md。
			探测走 t2 那条 GET /comfyui/workflows/skill/preset?name=…，结果按 kind::family 缓存在模块级
			skillPresetCache 里 —— 同一抽屉反复开、同家族换条目，都只打一次网络（验收④）。
			family 认不出来（blank）就【一次都不打】：服务端同样会短路，客户端先短路省一个来回，
			并且把原因写进按钮 title（按钮这时是禁用态）。失败（404／网络／超时）三档文案不同，
			由 presetUnavailableNoteOf 分；想重试就点旁边那枚 ↻，它只清这一条 kind::family 的缓存。 */
			const [presetProbe, setPresetProbe] = useState({ name: "", busy: false, value: null, note: "", retry: 0 });
			const presetTargetOf = (entry) => visible.find((item) => item && String(item.name) === String(entry && entry.name));
			useEffect(() => {
				if (skillEdit === null) return undefined;
				const name = String(skillEdit.name);
				const target = visible.find((item) => item && String(item.name) === name);
				// 已经有技能文件（手工上传过或刚导入过）⇒ 这一栏不出现，也不用探测
				if (!target || (typeof target.skill === "string" && target.skill !== "")) {
					setPresetProbe((previous) => (previous.name === name && previous.value === null && previous.note === "" && previous.busy === false ? previous : { name, busy: false, value: null, note: "", retry: previous.retry }));
					return undefined;
				}
				const entryKind = String(target.kind || kind || "");
				const family = familyOf(target);
				if (family === "blank") {
					const value = { available: false, family, reason: "", local: "blank-family" };
					setPresetProbe((previous) => (previous.name === name && previous.value && previous.value.local === "blank-family" ? previous : { name, busy: false, value, note: "", retry: previous.retry }));
					return undefined;
				}
				const cached = skillPresetProbeCached(entryKind, family);
				if (cached) {
					setPresetProbe((previous) => (previous.name === name && previous.value === cached ? previous : { name, busy: false, value: cached, note: cached.available === true ? "" : presetUnavailableNoteOf(cached.reason), retry: previous.retry }));
					return undefined;
				}
				let cancelled = false;
				setPresetProbe((previous) => (previous.name === name && previous.busy === true ? previous : { name, busy: true, value: null, note: "", retry: previous.retry }));
				void window
					.fetch(`${SKILL_PRESET_ROUTE}?name=${encodeURIComponent(name)}`, { cache: "no-store" })
					.then((response) => (response && response.ok ? response.json() : null))
					.then((payload) => {
						if (cancelled) return;
						const value = payload && typeof payload === "object" ? payload : { available: false, family, reason: "" };
						skillPresetProbeStore(entryKind, family, value);
						setPresetProbe((previous) => ({ name, busy: false, value, note: value.available === true ? "" : presetUnavailableNoteOf(value.reason), retry: previous.retry }));
					})
					.catch(() => {
						if (cancelled) return;
						// 这一发根本没打出去（断网/插件路由没挂上）：不缓存，重试那枚 ↻ 会再探一次
						setPresetProbe((previous) => ({ name, busy: false, value: { available: false, family, reason: "", local: "probe-failed" }, note: presetUnavailableNoteOf(""), retry: previous.retry }));
					});
				return () => {
					cancelled = true;
				};
				// 依赖用【条目名 + kind + 重试计数】而不是整个 skillEdit：浮层里每点一次按钮都会 setSkillEdit，
				// 依赖 skillEdit 会把这发探测拆掉重建；retry 变了才重新探（↻ 清了缓存要能再探）。
			}, [skillEdit && skillEdit.name, kind, presetProbe.retry]);
			const retryPresetProbe = (entry) => {
				const target = presetTargetOf(entry);
				if (!target) return;
				skillPresetCache.delete(skillPresetCacheKeyOf(String(target.kind || kind || ""), familyOf(target)));
				setPresetProbe((previous) => ({ ...previous, note: "", value: null, busy: true, retry: previous.retry + 1 }));
			};
			/* 点下载＝POST /comfyui/workflows/skill/import-preset {name}。成功路径与手工上传完全一致：
			服务端把那份 .md 写进 skills/<kind>/<family>.md 并把条目的 skill 字段指过去，
			这边 flash + reload，浮层里的文件名跟着变成那份预设。409（已有技能，要 overwrite）
			与 502（上游拉不下来）都把服务端那句中文原样写在按钮旁边。 */
			const importPresetSkill = async (entry) => {
				const target = presetTargetOf(entry);
				if (!target) return;
				const draft = skillEdit && skillEdit.name === target.name ? skillEdit : { name: target.name, busy: false };
				setSkillEdit({ ...draft, busy: true });
				setPresetProbe((previous) => ({ ...previous, busy: true }));
				const response = await jsonPostStatus(SKILL_PRESET_IMPORT_ROUTE, { name: String(target.name) });
				if (response.ok) {
					const savedPath = String((response.data && response.data.path) || "");
					flash(`已为「${target.name}」下载并启用预设技能 ${savedPath || skillBaseNameOf(target.skill)}（模型调用该工作流时会收到提醒）。`, "ok");
					await reload();
					setSkillEdit((previous) => (previous && previous.name === target.name ? { ...previous, busy: false } : previous));
					setPresetProbe((previous) => ({ ...previous, busy: false, note: "" }));
					return;
				}
				const why = String((response.data && response.data.error) || `预设技能导入失败（HTTP ${response.status}）`);
				setSkillEdit((previous) => (previous ? { ...previous, busy: false } : previous));
				setPresetProbe((previous) => ({ ...previous, busy: false, note: why }));
			};
			/* 0.8.6 t4（用户 0.8.6 需求①）：标签编辑器现在是网格外的视口级 fixed 浮层 ⇒ 关闭时机沿用 0.6.5 那四条
			（Escape、点在浮层与标签按钮之外、页面滚动、窗口尺寸变化都收起它），不新增别的监听。唯一区别是依赖用
			【条目名】而不是整个 tagEdit：输入框每敲一个字符都会 setTagEdit，依赖 tagEdit 会让这四个订阅逐键拆建
			（泄漏与否全看清理是否对称，这里索性让它压根不重订阅）。四个 add／remove 一一对应，浮层没开时一个都不挂。 */
			const tagEditKey = tagEdit ? String(tagEdit.name) : "";
			useEffect(() => {
				if (!tagEditKey) return undefined;
				const inside = (node) => {
					if (!node || typeof node !== "object") return false;
					const panel = tagPanelRef.current;
					const anchor = tagAnchorRef.current;
					if (panel && typeof panel.contains === "function" && panel.contains(node)) return true;
					// 标签按钮自己负责 toggle，不能被这里先关掉再被它打开
					return !!(anchor && typeof anchor.contains === "function" && anchor.contains(node));
				};
				const onKey = (event) => {
					if (event.key === "Escape") setTagEdit(null);
				};
				const onPointerDown = (event) => {
					if (!inside(event.target)) setTagEdit(null);
				};
				const dismiss = () => setTagEdit(null);
				window.addEventListener("keydown", onKey);
				window.addEventListener("pointerdown", onPointerDown, true);
				window.addEventListener("scroll", dismiss, true);
				window.addEventListener("resize", dismiss);
				return () => {
					window.removeEventListener("keydown", onKey);
					window.removeEventListener("pointerdown", onPointerDown, true);
					window.removeEventListener("scroll", dismiss, true);
					window.removeEventListener("resize", dismiss);
				};
			}, [tagEditKey]);
			/* 无输入框上传：hidden file input（点虚线卡直接弹它）＋ 上传中标志 ＋ 新卡高亮。 */
			const uploadInput = useRef(null);
			const [uploading, setUploading] = useState(false);
			const [highlight, setHighlight] = useState("");

			const flash = (message, level) => {
				setStatus(message);
				setKindStatus(level || "info");
			};

			const reload = useCallback(async () => {
				try {
					const response = await window.fetch("/comfyui/workflows", { cache: "no-store" });
					if (response.status === 404) {
						setEntries([]);
						flash("工作流接口未安装：需要重载插件（或重启客户端）后生效。", "error");
						return;
					}
					const payload = await response.json();
					setEntries(Array.isArray(payload.entries) ? payload.entries : []);
				} catch {
					setEntries([]);
					flash("读取工作流列表失败。", "error");
				}
			}, []);

			/* ---- 0.9.6 t15 需求① · t27：这一页里「没有外补链」的扩图条目，抽屉里给一颗「增链为扩图」 ------
			   为什么这个入口得在设置页：外补链是【保存期】增的；保存那一步没成功（图里认不出落点、
			   或当时 /object_info 读不到画板节点类）就留下一条「待在扩图分类里但没有画板」的条目，
			   用户在扩图预览表里只看到「外补链：未命中」—— 0.9.5 之前那句结尾只说「请换一条」，等于没有出路（t27 的原始抱怨）。
			   判定只看 entry.outpaintChain（插件写下的增链元数据；lib/workflows.js:2578 只在有元数据时才带这条键）：
			   · 有这条键 ⇒ 已经增过链 ⇒ 按钮不出现（需求④：已增链的条目不误导）。
			   · 没有 ⇒ 出现。注意【作者自带外补画板】的图同样没有这条元数据，所以那种条目也会看到一颗按钮：
			     点下去服务端走幂等分支（alreadyChained:true，图一个字节不改），回执把真话讲完（「本来就有外补画板」），
			     这里随后把它本地收掉（chainHidden），绝不假称改过图。要在设置页【预先】分辨「作者自带」，
			     得让列表行也带外补链探测（现势 list 行没有那个字段）—— 已作为风险报给 captain / T10。 */
			/* 位置钉（0.9.6 t33 真机崩溃）：这整段——三个 useState/useRef 加上面三个常量——必须留在
				 ①所有条件 return【之前】（唯一的条件出口是下面 `if (editor) return renderEditor();`）：
				   hook 挂在出口之后，进编辑态就少 3 个 hook ⇒ React 报「Rendered fewer hooks than were
				   rendered by the previous commit」，整块设置区被插件的错误边界吞掉，页面只剩 README；
				 ②renderCard／renderDrawer 首次调用【之前】（抽屉在下面 gridChildren 那轮 forEach 里就现调）：
				   常量声明留在后面 ⇒ 点卡片时 chainActionAvailable 还在 TDZ ⇒ ReferenceError，症状同上。
				 回归钉：tests/verify-0.9.6-outpaint-chain-ui.mjs（挂真工厂体 + 点卡片 + 点铅笔进编辑器）。 */
			const [chainBusyName, setChainBusyName] = useState("");
			const [chainHidden, setChainHidden] = useState({});
			/* 防重入靠 ref 不靠 chainBusyName 状态：同一轮渲染里连点两下，闭包读到的还是旧值（setState 要下一次渲染
			   才可见），只判断状态就会写出两发 POST。ref 是同步的，状态只用来画「进行中」那一态。 */
			const chainBusyRef = useRef("");
			const chainActionAvailable = (entry) => {
				if (kind !== "outpaint") return false; // 只有扩图那一页掺这事（kind＝本页 tab）
				if (entry === null || entry === undefined) return false;
				if (entry.source !== "store") return false; // 内嵌默认条目改不了盘上的图
				if (entry.outpaintChain !== null && entry.outpaintChain !== undefined) return false;
				return chainHidden[entry.name] !== true;
			};
			const addChainToEntry = async (entry) => {
				if (chainBusyRef.current !== "") return; // 防重入：整页一次只发一发（连点两下＝两次写盘，服务端虽幂等但也多刷一次）
				chainBusyRef.current = entry.name;
				setChainBusyName(entry.name);
				try {
					const result = await jsonPostStatus(OUTPAINT_FORM_CHAIN_ROUTE, outpaintChainAddBodyOf(entry.name));
					const outcome = outpaintChainOutcomeOf(result);
					if (outcome.ok) {
						if (outcome.already) setChainHidden((previous) => ({ ...previous, [entry.name]: true }));
						flash(`「${entry.name}」${outpaintChainNoteOf(outcome)}`, "ok");
						// 成功 ⇒ 重拉列表（增链元数据回来了 ⇒ 按钮随之消失）；alreadyChained 那条靠 chainHidden 收掉。
						await reload();
					} else {
						flash(`「${entry.name}」${outpaintChainNoteOf(outcome)}`, "error");
					}
				} catch (error) {
					flash(`「${entry.name}」增链失败：${error && error.message ? error.message : String(error)}`, "error");
				} finally {
					chainBusyRef.current = "";
					setChainBusyName("");
				}
			};
			const renderChainAction = (entry) =>
				h(
					"button",
					{
						type: "button",
						"data-comfyui-add-chain": entry.name,
						"aria-label": `增链为扩图 ${entry.name}`,
						title: `把「${entry.name}」这张图里的字面边距控件换成外补画板连线（POST ${OUTPAINT_FORM_CHAIN_ROUTE}：先读 /object_info 确认画板节点类在这台机器上存在，再改这一条 API 图，并写下可撤销的增链元数据）。这条图要是本来就有外补画板，服务端一个字节都不会改，只回一句「本来就有」。`,
						disabled: chainBusyName !== "",
						onClick: (event) => {
							if (event && typeof event.stopPropagation === "function") event.stopPropagation(); // 别把这一发冒泡成「点空白收起抽屉」
							void addChainToEntry(entry);
						},
						style: { ...drawerIconButtonStyle, width: `${DRAWER_CHAIN_ICON_BTN_W}px`, color: "var(--dsw-alias-state-warn-primary, inherit)", cursor: chainBusyName === entry.name ? "default" : "pointer" },
					},
					chainBusyName === entry.name ? "…" : drawerIcon(DRAWER_CHAIN_ICON_PATHS),
				);

			useEffect(() => {
				void reload();
			}, [reload]);

			/* F-05（t10）：抽屉展开后把焦点送进第一个动作（编辑）；收起时由 toggleDrawer/closeDrawer 把焦点
			送回来源卡片。effect 而不是 autoFocus——抽屉挂载那一帧 maxHeight 还是 0（展开动画），
			autoFocus 会在动画前抢焦点、顺带把页面滚一下。 */
			useEffect(() => {
				if (openName === null) return;
				const node = drawerActionRef.current;
				if (node && typeof node.focus === "function") node.focus();
			}, [openName]);

			/* F-17（t13）：数字框里显示的是【本地文本】，它跟着「已存值」同步：进编辑态、POST 失败回滚、
			服务端刷回列表后都走这里。依赖取 defaults.upscale 这个原始值而不是 editor 对象——
			否则每次 setEditor 换个对象就会把用户正在打的字重置掉（本文件 CountRow 那两处同理）。 */
			const upscaleStored = editor && editor.defaults && editor.defaults.upscale !== undefined ? editor.defaults.upscale : undefined;
			useEffect(() => {
				setUpscaleText(upscaleTextOf(upscaleStored));
			}, [upscaleStored]);
			/* 0.6.0 C3（需求⑦）：条目级百万像素 / 重抽数同理——依赖取草稿里那两个【原始数值】而不是
			editor 对象，否则每次 setEditor 换个新对象就把用户正在打的字重置掉（同 F-17 的教训）。
			服务端刷回来、或写失败回滚之后，框里的字会跟着这两个值自动对齐，不用额外定时器。 */
			const entryMpStored = editor && editor.entrySettings ? editor.entrySettings.mp : null;
			const entryCountStored = editor && editor.entrySettings ? editor.entrySettings.count : null;
			useEffect(() => {
				setEntryMpText(entryMpStored === null || entryMpStored === undefined ? "" : String(entryMpStored));
			}, [entryMpStored]);
			useEffect(() => {
				setEntryCountText(entryCountStored === null || entryCountStored === undefined ? "" : String(entryCountStored));
			}, [entryCountStored]);

			const autoBindFor = async (graph, kindValue) => {
				try {
					// /analyze 两种 graph 形态都接（lib/routes/workflows.js:112-120），编辑态直接给对象
					const result = await jsonPost("/comfyui/workflows/analyze", { kind: kindValue, graph });
					const map = {};
					for (const b of result.bindings || []) map[`${b.node}|${b.input}`] = b.ph;
					/* 0.6.2 C6：/analyze 顺带给出两份「这图不会照原样跑」的答案——opaqueNodes（t29）与
					rewriteBypass（t30），都是 additive 字段；原样带进编辑态，渲染只读它们、不自己判图。 */
					return { candidates: result.candidates || [], bindings: map, options: result.options || null, opaqueNodes: Array.isArray(result.opaqueNodes) ? result.opaqueNodes : [], rewriteBypass: result.rewriteBypass ?? null };
				} catch (error) {
					flash(`解析失败：${error.message}`, "error");
					return null;
				}
			};

			/* 进编辑态（需求 6）：只带 name / family / graph（对象）/ slots / 已存 bindings / defaults，
			顺手 POST /analyze 取候选与取值域（options）。自动绑定只补没绑过的位子，已存绑定优先——
			合并规则跟改之前一个样，只是不再经过可编辑的 JSON 文本。 */
			const openEditor = async ({ name, family, graph, slots, bindings, defaults, settingsRaw, settingsEffective, rewriteBypass, source }) => {
				setOpenName(null); // 进编辑态就离开列表：抽屉别在返回后又弹出来
				setDrag(null);
				const storedDefaults = normalizeStoredDefaults(defaults); // F-14（t11）：存量越界的二采倍率装载即收敛，否则下一次写入永久 400
				const rawUpscale = defaults && typeof defaults === "object" ? defaults.upscale : undefined;
				const fixedUpscale = storedDefaults.upscale;
				if (rawUpscale !== undefined && rawUpscale !== null && (fixedUpscale === undefined || Number(rawUpscale) !== fixedUpscale)) {
					flash(
						fixedUpscale === undefined
							? `这条目的二采倍率原来是「${rawUpscale}」，读不出数，已清掉＝回到图内原值；接着改任何一处就会存上。`
							: `这条目的二采倍率原来是 ${rawUpscale}，超出 ${UPSCALE_MIN}–${UPSCALE_MAX}，已按 ${fixedUpscale} 收敛；接着改任何一处就会存上。`,
						"info",
					);
				}
				/* 0.6.0 C3（需求⑦）：条目级设置进编辑态一次到位——settingsRaw 是服务端原样给的那份
				（null＝没有这份＝跟随全局），settingsEffective 是「此刻生效值 + 它来自哪一层」，
				entrySettings 是编辑区控件自己的草稿（tts／非 store 条目＝null，整块不渲染），
				settingsPending 是等这次 debounce 要写给服务端的补丁（null＝不发 settings 键）。
				换条目就是整份重建，所以不会出现「上一条目的勾选状态串到这一条」。 */
				const entryControls = perEntryControlsOf(kind, settingsRaw ?? null, settingsEffective ?? null);
				const canEntrySettings = entryControls.show && (source || "") === "store";
				setEditor({ name: name || "", family: family || "", graph: graph || null, slots: Array.isArray(slots) ? slots : [], defaults: storedDefaults, candidates: null, bindings: bindings || {}, customMode: {}, options: null, busy: false, settingsRaw: settingsRaw ?? null, settingsEffective: settingsEffective ?? null, entrySettings: canEntrySettings ? { perWorkflow: entryControls.perWorkflow, mp: entryControls.mp, count: entryControls.count } : null, settingsPending: null, rewriteBypass: rewriteBypass ?? null, opaqueNodes: [] });
				setSaveState({ status: "", message: "" });
				pendingRef.current = null;
				flash("");
				const result = await autoBindFor(graph || {}, kind);
				/* 0.6.2 C6：/analyze 那份是这两位的权威来源（opaqueNodes 只有它给）；/graph 已经带来的
				rewriteBypass 用 ?? 兜底，别让异步返回把它擦掉。 */
				if (result) setEditor((previous) => (previous ? { ...previous, candidates: result.candidates, options: result.options, bindings: { ...result.bindings, ...previous.bindings }, opaqueNodes: result.opaqueNodes, rewriteBypass: result.rewriteBypass ?? previous.rewriteBypass ?? null } : previous));
			};

			const editEntry = async (entry) => {
				try {
					const result = await jsonPost("/comfyui/workflows/graph", { name: entry.name });
					// /graph 一并给出 family 与 slots（lib/routes/workflows.js:217-224）：家族徽标和
					// 「这张图到底有没有 upscale 槽」就用它，不在面板里重推一遍
					await openEditor({
						name: entry.name,
						family: result.family || entry.family || "",
						graph: result.graph,
						slots: result.slots,
						bindings: Object.fromEntries((entry.bindings || []).map((b) => [`${b.node}|${b.input}`, b.ph])),
						defaults: entry.defaults,
						// 0.6.0 C3（需求⑦）：条目级百万像素/重抽数两份答案都从服务端拿（列表行与 /graph
						// 同源：settingsRaw＝原样存的那份，settingsEffective＝生效值＋来源），面板不自己推。
						settingsRaw: result.settingsRaw ?? entry.settingsRaw ?? null,
						settingsEffective: result.settingsEffective ?? entry.settingsEffective ?? null,
						/* 0.6.2 C6：改写链旁路的判定一并从服务端拿（/graph 与列表行同源，见
						lib/routes/workflows.js 里的 rewriteBypassEntryFields）。面板不自己认改写链。 */
						rewriteBypass: result.rewriteBypass ?? null,
						source: entry.source,
					});
				} catch (error) {
					flash(`读取图失败：${error.message}`, "error");
				}
			};

			/* debounce 到点时得读到最新的 editor：事件处理里的 editor 是那次渲染的快照。
			（卸载时要不要补存见下面那条清理：0.4.0 t10 起改成「补存一次」，不再是丢掉。） */
			useEffect(() => {
				editorRef.current = editor;
			}, [editor]);
			/* F-07 + F-08（t10）：卸载路径（切 kind 页签会真的重挂：调用点带 key: tab；关面板同理）。
			以前这里只 clearTimeout(saveTimer)，于是 debounce 那 280ms 里的改动被静默吞掉。
			现在先把挂起的改动补存一次（quiet＝组件已经不在了，别再 setState；reload:false＝不重拉
			别人的列表），失败只留在 pendingRef 里，不当成已存。清理函数不能 await，所以这是
			fire-and-forget，但它至少不再丢。顺手把面板自起的 UI 定时器一起清掉（F-08）。 */
			useEffect(
				() => () => {
					if (saveTimer.current !== null) {
						window.clearTimeout(saveTimer.current);
						saveTimer.current = null;
					}
					if (editorRef.current && pendingRef.current && pendingRef.current.size > 0) void persistEditor({ keepDraftOnFailure: true, reload: false, quiet: true });
					for (const timer of uiTimers.current) window.clearTimeout(timer);
					uiTimers.current = [];
				},
				[],
			);

			const removeEntry = async (entry) => {
				if (!window.confirm(`删除存储的工作流「${entry.name}」？（不可撤销）`)) return;
				setOpenName(null); // 条目没了，抽屉（连同里面的标签/技能编辑）跟着收起
				setTagEdit(null);
				setSkillEdit(null);
				try {
					await jsonPost("/comfyui/workflows/delete", { name: entry.name });
					flash(`已删除「${entry.name}」。`, "ok");
					await reload();
				} catch (error) {
					flash(`删除失败：${error.message}`, "error");
				}
			};

			/* 抽屉展开动画：挂载后推到下一帧再给终值，maxHeight/opacity 才走得出过渡；
			prefers-reduced-motion: reduce 时不动画，直接以终值出现。 */
			const reduceMotion = () => {
				try {
					return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
				} catch {
					return false; // 没有 matchMedia 就当不减弱动效，动画照常（不会因此报错）
				}
			};
			useEffect(() => {
				if (!openName) {
					setDrawerIn(false);
					return undefined;
				}
				if (reduceMotion()) {
					setDrawerIn(true);
					return undefined;
				}
				setDrawerIn(false);
				const raf = window.requestAnimationFrame(() => setDrawerIn(true));
				return () => window.cancelAnimationFrame(raf);
			}, [openName]);

			/* 拖拽排序（取代 ↑/↓ 按钮，需求 4）：落点分目标卡的左半／右半，插入指示就是那一侧
			的 2px 内描边＋一点点让位。提交仍打 POST /comfyui/workflows/order，body 形状一字不差
			{ kind, names }：服务端按数组下标写 order=(index+1)*10，排的是这一 kind 的全部存储条目。
			乐观显示新序；失败 flash ＋ 回滚显示序（服务端一次都没写进去，所以不 reload）。 */
			const onCardDragStart = (event, entry) => {
				setOpenName(null);
				setDrag({ name: entry.name, over: "", side: "before" });
				if (event.dataTransfer) {
					event.dataTransfer.effectAllowed = "move";
					try {
						event.dataTransfer.setData("text/plain", entry.name);
					} catch {
						/* 有些实现对 setData 的方言不一样，拖拽本身不依赖这份数据 */
					}
				}
			};
			const onCardDragOver = (event, entry) => {
				if (!drag || drag.name === entry.name) return;
				event.preventDefault();
				if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
				const node = event.currentTarget;
				const rect = node && typeof node.getBoundingClientRect === "function" ? node.getBoundingClientRect() : null;
				const side = rect && rect.width > 0 && event.clientX > rect.left + rect.width / 2 ? "after" : "before";
				if (drag.over === entry.name && drag.side === side) return;
				setDrag({ ...drag, over: entry.name, side });
			};
			const onCardDragLeave = (entry) => {
				if (drag && drag.over === entry.name) setDrag({ ...drag, over: "" });
			};
			const onCardDrop = (event, entry) => {
				event.preventDefault();
				const from = drag ? drag.name : "";
				const side = drag && drag.over === entry.name ? drag.side : "before";
				setDrag(null);
				void commitOrder(from, entry.name, side);
			};
			const onCardDragEnd = () => setDrag(null);
			const commitOrder = async (fromName, targetName, side) => {
				if (!fromName || !targetName || fromName === targetName) return;
				const names = visible.map((entry) => entry.name);
				const index = names.indexOf(fromName);
				const target = names.indexOf(targetName);
				if (index < 0 || target < 0) return;
				names.splice(index, 1);
				let at = names.indexOf(targetName);
				if (at < 0) return;
				if (side === "after") at += 1;
				names.splice(Math.max(0, Math.min(names.length, at)), 0, fromName);
				setLocalOrder(names);
				try {
					await jsonPost("/comfyui/workflows/order", { kind, names });
					await reload();
					setLocalOrder(null); // 服务端序已到位，用回它
				} catch (error) {
					setLocalOrder(null); // 回滚显示序
					flash(`排序失败：${error.message}`, "error");
				}
			};

			/* 标签（需求 7）：chips 回车加、× 删，每改一枚就立刻 POST /meta（服务端只动元数据，不动图）。
			上限跟服务端校验取 8 枚，多出来的输入直接丢掉。0.8.6 t4（用户 0.8.6 需求①）只改呈现形态：编辑区
			从抽屉里那条 absolute 覆盖层搬成网格外的视口级 fixed 浮层，落位走模块级 tagEditorRectOf／
			tagEditorStyleOf ⇒ 卡片排在第二行也不再被网格 overflow:hidden 裁掉。数据契约一字未动：还是这一条
			POST /comfyui/workflows/meta、还是 8 枚上限、失败仍回滚到改动前那组 tags 并 flash。 */
			const TAG_MAX = 8;
			const tagDraft = (entry) => (tagEdit && tagEdit.name === entry.name ? tagEdit : { name: entry.name, tags: (entry && entry.tags) || [], value: "", busy: false });
			/* 0.8.6 t4：openTags 现量标签按钮的矩形 ＋ 当前视口，把算好的落位存进草稿 —— 浮层之后不再猜位置。
			（ref 未就绪时 tagEditorRectOf 退到边距处一条最小面板，不抛异常，也不写死任何卡片像素。）
			0.8.7 BUG②：同一个 box 也照存进 anchor —— 上面那条测量 effect 之后要按真实内容高重算 rect，得有锚点
			才落得回原来那一格；box 拿不到就存 null，tagEditorRectOf 那侧本来就认 null（退到边距处那条最小面板）。 */
			const openTags = (entry) => {
				const box = tagAnchorRef.current && typeof tagAnchorRef.current.getBoundingClientRect === "function" ? tagAnchorRef.current.getBoundingClientRect() : null;
				setTagEdit({ name: entry.name, tags: (entry.tags || []).slice(), value: "", busy: false, rect: tagEditorRectOf(box, { width: window.innerWidth, height: window.innerHeight }), anchor: box });
			};
			const closeTags = () => setTagEdit(null);
			const writeTags = async (entryName, previousTags, tags) => {
				// 0.8.6 t4：rect 一路带过去 —— busy／回滚都不重算落位，浮层不会在保存那一瞬跳到别处。
				// 0.8.7 BUG②：anchor 也一路带过去（三个 setTagEdit 都带）。保存那一帧内容高会变（多一枚 chips
				// ⇒ 多一个 chip 换行／多出「（已到 8 枚上限）」），测量 effect 要按内容高重算，锚点丢了就会被
				// 重算到边距处那条最小面板上 —— 浮层瞬跳位。rect 仍是「不重算」，只有高度随内容走。
				const rect = tagEdit && tagEdit.name === entryName ? tagEdit.rect : undefined;
				const anchor = tagEdit && tagEdit.name === entryName ? tagEdit.anchor : undefined;
				setTagEdit({ name: entryName, tags, value: "", busy: true, rect, anchor });
				try {
					await jsonPost("/comfyui/workflows/meta", { name: entryName, tags });
					await reload();
					setTagEdit({ name: entryName, tags, value: "", busy: false, rect, anchor });
				} catch (error) {
					setTagEdit({ name: entryName, tags: previousTags, value: "", busy: false, rect, anchor }); // 回滚到改动前
					flash(`标签保存失败：${error.message}`, "error");
				}
			};
			const addTag = (entry, raw) => {
				const draft = tagDraft(entry);
				const parts = String(raw === undefined ? draft.value : raw)
					.split(/[,，\s]+/)
					.map((tag) => tag.trim())
					.filter(Boolean);
				if (!parts.length) return;
				const tags = draft.tags.slice();
				for (const tag of parts) if (!tags.includes(tag) && tags.length < TAG_MAX) tags.push(tag);
				void writeTags(entry.name, draft.tags, tags);
			};
			const removeTag = (entry, tag) => {
				const draft = tagDraft(entry);
				void writeTags(entry.name, draft.tags, draft.tags.filter((item) => item !== tag));
			};

			/* 提示词技能（0.6.5 T15 改版，用户 0.6.5 需求②）：抽屉里那枚技能图标点开＝一条单行浮层，
			面板里没有任何可编辑文本框 —— 有技能就只显示文件名 ＋ ×，没技能就只显示「未启用技能」＋ 选文件。
			这里不再 GET /comfyui/workflows/skill：列表行本来就带服务端下发的技能路径（storeRow 的 skill 字段），
			没有技能时那个 GET 只会 404，白等一个来回。所以 openSkillArea 只负责算落位：锚点是触发按钮，
			宽度从它的自然宽度起算（30px 的图标必然落到 220px 下限），右边界由 skillPanelRectOf 收进视口。 */
			const openSkillArea = (entry) => {
				if (skillEdit && skillEdit.name === entry.name) {
					setSkillEdit(null);
					return;
				}
				const box = skillAnchorRef.current && typeof skillAnchorRef.current.getBoundingClientRect === "function" ? skillAnchorRef.current.getBoundingClientRect() : null;
				setSkillEdit({ name: entry.name, busy: false, rect: skillPanelRectOf(box, window.innerWidth) });
			};
			/* 契约①：× ＝ POST /comfyui/workflows/skill/delete，body 只有 name/kind（服务端只认这两个键）。
			成功先收起面板再 flash ＋ 重载 —— 重载后条目的 skill 字段空掉，面板即使还开着也只会显示未启用。 */
			const deleteSkillFile = async (entry) => {
				const draft = skillEdit && skillEdit.name === entry.name ? skillEdit : { name: entry.name, busy: false };
				setSkillEdit({ ...draft, busy: true });
				try {
					await jsonPost("/comfyui/workflows/skill/delete", skillDeleteBodyOf(entry.name, kind));
					setSkillEdit(null);
					flash(`已删除「${entry.name}」的提示词技能。`, "ok");
					await reload();
				} catch (error) {
					setSkillEdit((previous) => (previous ? { ...previous, busy: false } : previous));
					flash(`删除技能失败：${error.message}`, "error");
				}
			};
			/* 契约②：选完 .md/.txt 立刻读文本 POST /comfyui/workflows/skill（body 是 name/kind/text），
			中间没有编辑框、也没有二次确认。成功后面板【不关】：用户要亲眼看到文件名换成了新那份；失败才留在那里报错。 */
			const saveSkillFile = async (entry, text, fileName) => {
				const draft = skillEdit && skillEdit.name === entry.name ? skillEdit : { name: entry.name, busy: false };
				setSkillEdit({ ...draft, busy: true });
				try {
					await jsonPost("/comfyui/workflows/skill", skillSaveBodyOf(entry.name, kind, text));
					flash(`已为「${entry.name}」启用技能 ${fileName || skillBaseNameOf(entry.skill)}（模型调用该工作流时会收到提醒）。`, "ok");
					await reload();
					setSkillEdit((previous) => (previous && previous.name === entry.name ? { ...previous, busy: false } : previous));
				} catch (error) {
					setSkillEdit((previous) => (previous ? { ...previous, busy: false } : previous));
					flash(`保存技能失败：${error.message}`, "error");
				}
			};

			/* 无输入框上传（需求 1）：网格首格就是虚线卡，点它直接弹文件选择（accept .json）→
			FileReader 读文本 → POST /analyze（顺手把自动绑定结果拿到手）→ 名字取自文件名清洗＋
			重名递增 → POST /save（bindings＝自动绑定结果，defaults 先空）→ reload 并高亮新卡。
			全程没有名字框、没有 JSON 框；失败只 flash，绝不动已存在的条目。 */
			const clickUpload = () => {
				if (uploadInput.current && typeof uploadInput.current.click === "function") uploadInput.current.click();
			};
			const readTextAs = (file) =>
				new Promise((resolve, reject) => {
					const reader = new window.FileReader();
					reader.onload = () => resolve(String(reader.result || ""));
					reader.onerror = () => reject(new Error("文件读不出来"));
					reader.readAsText(file);
				});
			const onUploadFile = async (file) => {
				if (!file) return;
				setUploading(true);
				try {
					const graph = JSON.parse(await readTextAs(file));
					const analysed = await jsonPost("/comfyui/workflows/analyze", { kind, graph });
					const name = uniqueWorkflowName(cleanWorkflowName(file.name), visible.map((entry) => entry.name));
					/* 0.9.6 t15 需求① · t27：保存回执现在要看一眼 outpaintChainResult（kind=outpaint 时服务端才带这条键：
					   lib/routes/workflows.js:298-… 造它、:953 挂上回执）。以前这里把返回值整个扔掉，于是
					   「上传成功但没增链」和「上传并增链成功」听起来是同一句话，用户直到打开扩图表单才发现跑不了。
					   bindings 照 analysed 原样发，不做任何裁剪（T8 的 F1 是服务端 autoBind 那条路要修，客户端不绕）。 */
					const saved = await jsonPost("/comfyui/workflows/save", { name, kind, graph, bindings: (analysed && analysed.bindings) || [], defaults: {} });
					const receipt = uploadChainReceiptOf(name, saved && saved.outpaintChainResult);
					setOpenName(null);
					await reload();
					setHighlight(name); // 新卡点名高亮一圈，1.6s 后自己退
					// F-08b（t11）：这处也走登记 —— t10 只把「已保存」chip 那枚定时器收进 uiTimers，
					// 上传高亮这处漏了：切页签／关面板时它会打在已经不存在的组件上。
					registerUiTimeout(window.setTimeout(() => setHighlight((current) => (current === name ? "" : current)), 1600));
					/* 0.9.7 ②：长技术说明（画板档位／服务端 notes／problems／422 后果）不再塞进这条 toast，
					   改走宿主控制台这一行诊断（面板里 console.warn 是既有诊断口径，见拖拽拦下那条 :6142）；
					   服务端 notes 本身一字未改，仍原样在回执与日志里。 */
					if (typeof receipt.detail === "string" && receipt.detail !== "") {
						console.warn(`dsh-comfyui client: 上传增链回执细节 —— ${receipt.detail}`);
					}
					flash(receipt.text, receipt.level);
				} catch (error) {
					flash(`上传失败：${error.message}`, "error");
				} finally {
					setUploading(false);
				}
			};


			/* 即改即存（需求 7）：编辑态没有「保存」按钮，也没有 JSON 框／文件框——绑定 select、
			自定义占位符 input、已绑定区的 × 解绑、二采放大倍率，一改就进 280ms debounce，到点
			POST /comfyui/workflows/save，body 形状一字不差 { name, kind, graph, bindings, defaults }
			（graph 就是 /workflows/graph 拿回来的那份原对象，编辑态一个字都不改它）。成功 → 顶部
			chip 闪「已保存」＋ reload 让卡片上的绑定数跟着变；失败 → 回滚这次窗口里改过的【全部】字段
			（pendingRef 那张表，见 F-02 注释），错误写在 chip 上，不静默。标签与中文透传在抽屉里本来
			就是每改一次直接 POST /meta / settings——四处都是即改即存，没有统一的「保存」动作。 */
			const scheduleSave = () => {
				if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
				saveTimer.current = window.setTimeout(() => {
					saveTimer.current = null;
					void persistEditor();
				}, AUTOSAVE_DEBOUNCE_MS);
			};
			/* F-08（t10）：面板自起的 UI 定时器（「已保存」chip 1.5s 复位、上传新卡 1.6s 高亮）都登记
			进 uiTimers，卸载时统一 clearTimeout —— 见上面那条清理，以前这俩没人管。 */
			const registerUiTimeout = (timer) => {
				uiTimers.current.push(timer);
				return timer;
			};
			/* F-02（t10）：pendingRef 从「这一处」换成【本 debounce 窗口改过的字段表】（Map，槽位键
			`${type}:${key}`）。每个字段只记【第一次】改动前的值＝上一份真正写进服务端的草稿；同一字段
			连着改两次也只留第一条（退回中途值＝退回一个服务端从没存过的值）。写入成功＝整表清空（回滚
			基线往前推）；写入失败＝整表逐条退回。旧实现只有一条记录、后一次覆盖前一次：同一个 280ms
			窗口里改了绑定又改了倍率，POST 失败只回滚后改的那处，前一处停在界面上、服务端却一个字都没
			写过——界面跟服务端就这么悄悄分叉。 */
			const rememberPending = (record) => {
				if (pendingRef.current === null) pendingRef.current = new Map();
				const slot = `${record.type}:${record.key}`;
				if (!pendingRef.current.has(slot)) pendingRef.current.set(slot, record);
			};
			/* persistEditor(options)：options = { keepDraftOnFailure?, reload?, quiet? }
			- keepDraftOnFailure：失败时不回滚、不清 pendingRef —— 退出编辑区／卸载走这条：改动留在编辑
			区里，下一次写入会把整份草稿（连带这次没落盘的改动）再发一遍，等于自愈。
			- reload:false：调用方自己决定什么时候重拉列表（返回列表要只在 await 之后重拉一次）。
			- quiet:true：卸载路径专用，组件已经不在了，别再 setState。
			返回 true＝这次改动确实落到服务端（F-03 靠这个返回值决定要不要退出编辑区）。 */
			const persistEditor = async (options) => {
				const opts = options || {};
				const note = (state) => {
					if (!opts.quiet) setSaveState(state);
				};
				const busy = (value) => {
					if (!opts.quiet) setEditor((previous) => (previous ? { ...previous, busy: value } : previous));
				};
				/* F-14（t11）：服务端那把门回的是英文原文（defaults.upscale must be a number 1–4），
				chip 上必须点名「二采倍率」，否则用户不知道是哪个键被拒、去哪儿改。 */
				const failText = (error) => {
					const raw = error && error.message ? String(error.message) : "未知错误";
					if (/defaults\.upscale/.test(raw)) return `二采倍率（defaults.upscale）不在 ${UPSCALE_MIN}–${UPSCALE_MAX} 之内，服务端没收：${raw}`;
					return `保存失败：${raw}`;
				};
				const draft = editorRef.current;
				if (!draft) return false;
				if (!draft.graph || typeof draft.graph !== "object") {
					// 需求 6：编辑态没有 JSON 框能补图，graph 只能从 /workflows/graph 来。拿不到就
					// 当场说清楚并回滚这次改动，别让服务端在 isApiGraph 那回一句看不懂的原因。
					if (!opts.keepDraftOnFailure) rollbackPending();
					note({ status: "error", message: "图没读到（配置文件类条目不能在这编辑），这次改动没写入" });
					return false;
				}
				const bindings = [];
				const bad = [];
				for (const [key, ph] of Object.entries(draft.bindings)) {
					const [node, input] = key.split("|");
					if (ph && ph !== "__custom" && PH_RE.test(ph)) bindings.push({ node, input, ph });
					else if (ph && ph !== "__custom") bad.push(`${key} → ${ph}`);
				}
				if (bad.length) {
					if (!opts.keepDraftOnFailure) rollbackPending();
					note({ status: "error", message: `占位符名不合法：${bad.join("，")}` });
					return false;
				}
				note({ status: "saving", message: "" });
				busy(true);
				try {
					/* 0.6.0 C3（需求⑦）：settings 只在【这次真有待写的条目级设置】时捎上，键名与形状按
					服务端契约那三份：perWorkflow 必带，勾选时才带 mp 与 count——perEntrySettingsPayload
					算出 null 就连键都不发（服务端：省略＝保留原值），所以没有条目级改动的每一次保存，
					body 与 0.5.0 逐字相同。写成功后把这份补丁当成本地已存的那份挂回草稿，
					UI 立刻按「该工作流」回显，不用等刷新。 */
					const settingsPatch = draft.settingsPending && typeof draft.settingsPending === "object" ? draft.settingsPending : null;
					const saveBody = { name: draft.name, kind, graph: draft.graph, bindings, defaults: draft.defaults || {} };
					if (settingsPatch) saveBody.settings = settingsPatch;
					await jsonPost("/comfyui/workflows/save", saveBody);
					pendingRef.current = null; // F-02：这一窗口的改动都落库了，回滚基线往前推
					if (settingsPatch) setEditor((previous) => (previous ? { ...previous, settingsRaw: settingsPatch, settingsPending: null } : previous));
					note({ status: "saved", message: "已保存" });
					// 「已保存」1.5s 后自己退；期间的下一次写入会直接把 chip 换成新状态，不用定时器排队
					registerUiTimeout(window.setTimeout(() => setSaveState((current) => (current.status === "saved" ? { status: "", message: "" } : current)), 1500));
					if (opts.reload !== false) await reload();
					return true;
				} catch (error) {
					if (opts.keepDraftOnFailure) {
						// F-03：退出／卸载时写失败，改动原样留在编辑区（pendingRef 不清），chip 说清原因。
						note({ status: "error", message: `${failText(error)}（改动仍留在编辑区，接着改任何一处都会重试）` });
					} else {
						rollbackPending();
						note({ status: "error", message: failText(error) });
					}
					return false;
				} finally {
					busy(false);
				}
			};
			/* F-02：回滚＝把本窗口【改过的每一个字段】各自退回改动前的值，不是只退最后一处。退的是
			上一份成功写入的草稿状态，所以不会抹掉这个窗口之前已经落盘的改动。一条 binding 连带它的
			自定义占位符态；defaults 里则是单个键（value===undefined＝原来没这个键，删回去）。 */
			const rollbackPending = () => {
				const records = pendingRef.current;
				pendingRef.current = null;
				if (!records || records.size === 0) return;
				setEditor((previous) => {
					if (!previous) return previous;
					const bindings = { ...previous.bindings };
					const customMode = { ...previous.customMode };
					const defaults = { ...previous.defaults };
					let touchedBinding = false;
					let settingsRollback = null; // 0.6.0 C3（需求⑦）：这一窗口若动过条目级设置，整份退回改动前
					for (const record of records.values()) {
						if (record.type === "binding") {
							touchedBinding = true;
							if (record.ph === "") delete bindings[record.key];
							else bindings[record.key] = record.ph;
							if (record.custom) customMode[record.key] = true;
							else delete customMode[record.key];
						} else if (record.type === "settings") {
							settingsRollback = { raw: record.value, draft: record.draft, pending: record.pending };
						} else if (record.value === undefined) delete defaults[record.key];
						else defaults[record.key] = record.value;
					}
					if (settingsRollback) return { ...previous, defaults, settingsRaw: settingsRollback.raw, entrySettings: settingsRollback.draft, settingsPending: settingsRollback.pending };
					return touchedBinding ? { ...previous, bindings, customMode, defaults } : { ...previous, defaults };
				});
			};
			/* F-03 + F-07（t10）：「补存」只此一份。返回列表、切 kind 页签、卸载三条路都先跑它，
			不给「改了但没存」留机会。返回 true＝没有待写的改动，或者已经写成功。 */
			const flushPendingSave = async (options) => {
				if (saveTimer.current !== null) {
					window.clearTimeout(saveTimer.current);
					saveTimer.current = null;
				}
				if (pendingRef.current === null || pendingRef.current.size === 0) return true;
				return persistEditor(options);
			};
			/* 返回列表：先把挂起的改动落盘，【成功才退出】并重拉条目——列表里的绑定数／defaults／二采
			徽标都得跟着这次写入变。重拉只在 await 之后一次（旧的 fire-and-forget ＋两次 reload 会先画
			一帧改动前的列表，t7 的 F-09 那个成因按 F-03 的要求收敛掉，等于顺带修了它）。
			写失败就不退出：编辑区留着，chip ＋ 顶部 flash 两处可见，pendingRef 不清＝下一次改动连带重试。 */
			const backToList = async () => {
				const flushed = await flushPendingSave({ keepDraftOnFailure: true, reload: false });
				if (!flushed) {
					flash("改动没存上：编辑区先不关，接着改任何一处会自动重试（原因见右上角那枚红色提示）。", "error");
					return;
				}
				setEditor(null);
				setSaveState({ status: "", message: "" });
				pendingRef.current = null;
				await reload();
			};

			const setBinding = (key, ph) => {
				rememberPending({ type: "binding", key, ph: (editor.bindings || {})[key] || "", custom: !!(editor.customMode || {})[key] }); // F-02：攒进这张表，不再互相覆盖
				setEditor((previous) => {
					const bindings = { ...previous.bindings };
					const customMode = { ...previous.customMode };
					if (ph === "") delete bindings[key];
					else bindings[key] = ph;
					if (ph === "__custom") customMode[key] = true;
					else delete customMode[key];
					return { ...previous, bindings, customMode };
				});
				scheduleSave();
			};
			/* 已绑定变量区那枚 × ＝ 解绑，走的还是 setBinding(key, "")，一样即改即存。 */
			const unbindVariable = (key) => setBinding(key, "");

			/* defaults 存的是真对象（需求 6：JSON 文本框已经没了，也没有东西会「不是合法 JSON」）。
			改一个键＝即改即存；undefined／空串＝删掉这个键，回到「用工作流图内原值」。
			F-04（t10）：upscale 这个键进门就先过 clampUpscaleValue（吸附＋夹进 [1,4]）——
			数字框的 min/max 挡不住手输 99／0，那种值过去会一路落库，直到跑图才在拼装阶段炸
			（lib/workflows.js 的 upscale 校验）。服务端 /workflows/save 现在也按同一对常量兜底。
			F-13（t11）：第三个参数 options.noSnap 是给 preset 按钮那条路的——服务端给的细档
			（1.25／1.75）本来就在合法域里，只许夹区间、不许再按步长吸一遍（否则按钮印 1.25、
			存进去变 1.5）。手输数字框不传这个参数，按服务端取值域的步长吸附（upscaleStepOf）。 */
			const patchDefault = (key, value, options) => {
				const next = key === "upscale" ? clampUpscaleValue(value, options && options.noSnap ? null : upscaleStepOf(editor.options)) : value;
				rememberPending({ type: "default", key, value: (editor.defaults || {})[key] }); // F-02
				setEditor((previous) => {
					if (!previous) return previous;
					const defaults = { ...previous.defaults };
					if (next === undefined || next === null || next === "") delete defaults[key];
					else defaults[key] = next;
					return { ...previous, defaults };
				});
				scheduleSave();
			};
			/* 0.6.0 C3（需求⑦）：条目级百万像素／重抽数的三处动作（勾选、mp、count）走的还是同一套即改即存
			——rememberPending 记下改动前的基线（写失败要按它回滚），scheduleSave 排那 280ms 的 debounce，
			要写给服务端的 settings 补丁由上面的纯函数现算好挂在草稿的 settingsPending 上，
			persistEditor 只负责把它捎进那次 POST，自己不做任何取值判断。 */
			const patchEntrySettings = (nextDraft) => {
				rememberPending({ type: "settings", key: "settings", value: editor.settingsRaw ?? null, draft: editor.entrySettings ?? null, pending: editor.settingsPending ?? null });
				setEditor((previous) => {
					if (!previous) return previous;
					return { ...previous, entrySettings: nextDraft, settingsPending: perEntrySettingsPayload(kind, nextDraft, previous.settingsRaw) };
				});
				scheduleSave();
			};
			/* 勾选／取消：勾上的那一刻框里的初始值就是此刻生效的那一份（未勾选时显示的就是服务端给的
			settingsEffective），所以首次勾选以全局生效值初始化不需要额外取数；取消时草稿退回没勾选，
			补丁只剩 perWorkflow:false（服务端规定没勾选不许带 mp/count）。 */
			const toggleEntrySettings = (checked) => {
				const controls = perEntryControlsOf(kind, editor.settingsRaw ?? null, editor.settingsEffective ?? null);
				setEntryMpError("");
				setEntryCountError("");
				if (checked) {
					setEntryMpText(controls.showMp === false || controls.mp === null ? "" : String(controls.mp));
					setEntryCountText(controls.count === null ? "" : String(controls.count));
				}
				/* showMp=false 那一侧草稿里压根不带 mp：客户端不替用户抹掉 settingsRaw 里存过的历史 mp
				（服务端 kindTakesEntryMp 已经不把百万像素报给这一档，也不该由前端偷偷删键）。 */
				patchEntrySettings(checked ? { perWorkflow: true, mp: controls.showMp === false ? null : controls.mp, count: controls.count } : { perWorkflow: false, mp: null, count: null });
			};
			/* 数字框失焦或回车才提交（打字中间态不进草稿，同 upscale 的 F-17 套路）。
			C3-A（t17）：一次校验两栏，但提示按栏各挂各的、阻塞也只阻塞那一栏。本栏的值非法：只挂本栏
			提示，草稿一个字不动、也不排保存（非法值进不了 payload，服务端的 400 只剩兜底，见 persistEditor
			的失败分支），敲进去的那串字符留在框里。本栏合法而兄弟栏非法：本栏照常提交，兄弟栏那份非法文本
			不进草稿（它的值退回上次已提交的合法值），提示挂在兄弟栏自己那一行、不会因为这次失焦被抹掉。
			两栏都非法时两条提示同时可见。 */
			const commitEntryNumber = (field, rawText) => {
				const controls = perEntryControlsOf(kind, editor.settingsRaw ?? null, editor.settingsEffective ?? null);
				const mpText = field === "mp" ? String(rawText) : entryMpText;
				const countText = field === "count" ? String(rawText) : entryCountText;
				if (field === "mp") setEntryMpText(mpText);
				else setEntryCountText(countText);
				const issue = perEntrySettingsIssue(kind, mpText, countText, controls.showMp);
				setEntryMpError(controls.showMp === false ? "" : issue.errors.mp || "");
				setEntryCountError(issue.errors.count || "");
				if (issue.errors[field]) return; // 本栏非法：这一栏不写草稿、不排保存，提示已经在它自己那一行
				const draft = editor.entrySettings;
				if (!draft) return;
				const mpValue = issue.errors.mp === undefined ? Number(mpText) : draft.mp; // 兄弟栏非法 → 用它上次已提交的值
				const countValue = issue.errors.count === undefined && String(countText).trim() !== "" ? Number(countText) : draft.count;
				patchEntrySettings({ perWorkflow: true, mp: controls.showMp === false ? null : mpValue, count: countValue });
			};

			/* ---- render: list mode ---- */
			const scoped = (entries || []).filter((entry) => entry.kind === kind);
			// visible＝拖拽落子后的乐观显示序（localOrder 为空就是服务端序）
			const visible = applyLocalOrder(scoped, localOrder);
			/* ---- 编辑态（需求 3/4/5/6/7）：玻璃面板 + 置顶「已绑定变量」/「二采放大倍率」+ 即改即存 ----
			没有 JSON 编辑框、也没有保存按钮：graph 用 /workflows/graph 拿回来的对象原样回传，
			任何控件改完都走 AUTOSAVE_DEBOUNCE_MS debounce 的 POST /workflows/save。 */
			const renderEditor = () => {
				/* 0.6.1 C5（需求⑤再改版）：一行参数只剩【参数名 ＋ 值预览 ＋ 占位符下拉/自定义输入】——
				节点名与 #<id> . <input> 那截坐标文字不再摆在参数旁边（窄卡里它最占宽，而且卡顶已经写了节点名，
				重复一遍只会把卡撑宽）。参数名、已含 {{...}} 标记、值预览、绑定状态（下拉里的当前值）都还在；
				绑定 key 与 setBinding 调用一字未改，#<id> 只留在悬停 title 里。 */
				const renderCandidateRow = (candidate) => {
					const key = `${candidate.node}|${candidate.input}`;
					const bound = editor.bindings[key] || "";
					const options = [{ value: "", label: "（不绑定）" }, ...PH_VOCAB.map((ph) => ({ value: ph, label: ph })), { value: "__custom", label: "自定义…" }];
					/* 0.6.3 C7：下拉的词表按当前 tab 的 kind 取。phVocabFor 对 image/edit/outpaint/video 与未知 kind
					返回 PH_VOCAB 本身（同一引用），所以 kindOptions 就是上面那份 options，非 tts 一行都没变；
					只有 tts 换成收窄后的那份，且旧绑定不在表里时 phOptionsFor 会把它补进选项，
					下拉原样显示并保持选中（不再退化成自定义输入框，也不清空 editor.bindings[key]）。 */
					const kindOptions = phVocabFor(kind) === PH_VOCAB ? options : phOptionsFor(kind, bound);
					const boundInVocab = kindOptions === options ? PH_VOCAB.includes(bound) : kindOptions.some((option) => option.value === bound);
					const selValue = bound === "" ? "" : boundInVocab ? bound : "__custom";
					return h(
						"div",
						{
							key,
							style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 6px", padding: "4px 0", borderTop: "1px solid var(--dsw-alias-border-l1)", fontSize: "12px", minWidth: "0" },
						},
						h("span", { style: { color: "var(--dsw-alias-label-primary)", fontWeight: 600, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: `${candidate.input}（图内节点 #${candidate.node}）` }, candidate.input),
						candidate.ph ? h("span", { style: { color: "var(--dsw-alias-brand-primary)" } }, `已含 {{${candidate.ph}}}`) : null,
						h("span", { style: { ...labelStyle, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: candidate.valuePreview }, `= ${candidate.valuePreview ?? ""}`),
						h(
							"select",
							{ value: selValue, onChange: (event) => setBinding(key, event.target.value), style: { ...inputStyle, maxWidth: "100%" } },
							...kindOptions.map((option) => h("option", { key: option.value, value: option.value }, option.label)),
						),
						editor.customMode[key] || (bound !== "" && !boundInVocab)
							? h("input", { type: "text", value: bound === "__custom" ? "" : bound, placeholder: "自定义占位符名", onChange: (event) => setBinding(key, event.target.value), style: { ...inputStyle, width: "110px", maxWidth: "100%" } })
							: null,
					);
				};
				/* 0.6.1 C5（需求⑤再改版）：每节点一卡不变（组序/组内序/候选总数都没动），变的是样式三件事：
				(1) 整卡底色＝该节点类别主色的浅色渐层（不再是只靠左侧 3px 竖条撑配色），边框同色；
				(2) 卡顶只写节点名（_meta.title 优先，没有才退 class_type，再没有写「未标注节点」），
				#<id> 与 class_type 只留在悬停 title 里；header 仍是 ComfyUI 那种深灰条，靠同色下边框与主色底衬托；
				(3) 卡片不再各占整行——下面容器换成 auto-fill 网格，卡片自己不再管 marginTop，交给网格 gap。 */
				/* 0.6.2 C6：候选先过一遍服务端派生的「不可绑定」名单（被剪掉的改写链节点 + 未安装节点）。
				两份信息都没有（0.6.1 的旧条目）时这两个变量与改之前完全等价：纯函数原样返回同一个数组。 */
				const visibleCandidates = visibleAnalyzeCandidatesOf(editor);
				const bypassNoticeLines = bypassNoticesOf(editor);
				const nodeGroups = groupCandidatesByNode(visibleCandidates);
				const candidateCount = nodeGroups.reduce((sum, group) => sum + group.items.length, 0);
				const renderNodeCard = (group, groupIndex) => {
					const accentColor = NODE_ACCENT_COLOR[nodeAccentOf(group.classType, group.title)] || NODE_ACCENT_COLOR.white;
					const rows = group.items.map(renderCandidateRow);
					return h(
						"div",
						{
							key: `node:${group.node || "?"}:${groupIndex}`,
							title: `${group.classType || "未标注节点"} #${group.node || "?"}：这张卡里 ${group.items.length} 个可绑定输入`,
							style: {
								display: "flex",
								flexDirection: "column",
								minWidth: "0",
								border: `1px solid ${accentColor}`,
								borderRadius: "8px",
								overflow: "hidden",
								background: `linear-gradient(180deg, ${accentColor}40, ${accentColor}1f)`,
							},
						},
						h(
							/* 卡顶那行只有节点名：nowrap ＋ 省略号，宽度再窄也不会把卡撑开。 */
							"div",
							{
								style: {
									display: "flex",
									alignItems: "center",
									gap: "6px",
									padding: "4px 8px",
									backgroundColor: NODE_HEADER_BG,
									borderBottom: `1px solid ${accentColor}`,
									color: NODE_HEADER_TEXT,
									fontSize: "11px",
									lineHeight: "16px",
									whiteSpace: "nowrap",
									overflow: "hidden",
								},
							},
							h("span", { style: { flex: "1 1 auto", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis" }, title: `#${group.node || "?"} ${group.classType || ""}` }, group.title || group.classType || "未标注节点"),
						),
						h(
							"div",
							{ style: { display: "flex", flexDirection: "column", minWidth: "0", padding: "0 8px 4px" } },
							...rows,
						),
					);
				};
				/* 已绑定变量块（需求 3）：bindings 的 key 就是 "node|input"，chip 上那行灰字直接摆坐标。 */
				const boundChips = Object.keys(editor.bindings || {})
					.filter((key) => {
						const ph = editor.bindings[key];
						return typeof ph === "string" && ph !== "" && ph !== "__custom";
					})
					.map((key) => ({ key, ph: editor.bindings[key], node: key.split("|")[0], input: key.split("|")[1] || "" }));
				/* 二采放大倍率块（需求 5）：图里只要出现过 upscale（绑定 / 槽位 / defaults / 候选任一）就给，
				   不再要求它已经绑定——服务端 deriveSlots 把图内自带的 {{upscale}} 也报了出来。 */
				const hasUpscale =
					boundChips.some((chip) => chip.ph === "upscale") ||
					(editor.slots || []).some((slot) => slot && slot.ph === "upscale") ||
					Object.prototype.hasOwnProperty.call(editor.defaults || {}, "upscale") ||
					visibleCandidates.some((candidate) => candidate.ph === "upscale");
				const upscaleDomain = (editor.options && editor.options.upscale) || {};
				const upscaleMin = typeof upscaleDomain.min === "number" ? upscaleDomain.min : UPSCALE_MIN;
				const upscaleMax = typeof upscaleDomain.max === "number" ? upscaleDomain.max : UPSCALE_MAX;
				/* F-13（t11）：数字框的步进取服务端取值域（upscaleDomain.step，实测 0.05），没给才退回
				设计稿的 0.5；preset 按钮那条路完全不吸附（patchDefault 第三参 noSnap）——点 1.25 就存 1.25。 */
				const upscaleStep = upscaleStepOf(editor.options);
				const upscalePresets = Array.isArray(upscaleDomain.presets) && upscaleDomain.presets.length ? upscaleDomain.presets : UPSCALE_PRESETS_FALLBACK;
				/* F-17（t13）：只有失焦／回车才提交，打字期间一个字都不写进 defaults（判定全在
				resolveUpscaleText 那个纯函数里）。提交值已经过吸附＋夹区间，patchDefault 再走一遍
				同一把尺是幂等的；键不存在时 resolveUpscaleText 的 current 是 undefined ⇒ 照样提交。 */
				const commitUpscale = (rawText, badInput) => {
					const result = resolveUpscaleText(rawText, upscaleStored, upscaleStep, badInput);
					setUpscaleText(result.text);
					if (!result.commit) return; // 空／半截／乱码／badInput／跟已存值相同 ⇒ 不动、不排保存
					patchDefault("upscale", result.value);
				};
				// type=number 输入非数字时 DOM 的 value 是空串，靠 validity.badInput 才分得清「清空」跟「乱码」
				const upscaleBadInput = (node) => Boolean(node && node.validity && node.validity.badInput === true);
				const editorChipStyle = {
					border: "1px solid var(--dsw-alias-border-l1)",
					borderRadius: "999px",
					padding: "1px 8px",
					fontSize: "11px",
					color: "var(--dsw-alias-label-secondary)",
					backgroundColor: "transparent",
				};
				/* 玻璃块（需求 4）：先写一条 solid token，再写 color-mix——老内核不认 color-mix 时
				   浏览器丢弃后一条，实心底色还在，不会整块透明。 */
				const glassBlock = {
					display: "flex",
					flexDirection: "column",
					gap: "6px",
					padding: "10px 12px",
					border: "1px solid var(--dsw-alias-border-l1)",
					borderRadius: "12px",
					backgroundColor: "var(--dsw-alias-bg-layer-2)",
					background: glassMix("bg-layer-2", 55),
				};
				/* 0.6.0 C3（需求⑦）：条目级百万像素／重抽数这一整块（tts 与配置文件类条目整块不出，
				判据就是草稿里那份 entrySettings 是不是 null——建草稿时 openEditor 已经按 kind 与 source
				筛过一遍，切换条目会整体重建，所以这里不需要再判一次）。
				未勾选时两个框照样在，但带 disabled、框里显示的是此刻生效的那份全局值，上面那行灰字把
				同一份值写成一句人话；勾上才激活可编辑。video 只有百万像素这一问，重抽那格换成一句说明。
				取值域、校验、要发给服务端的补丁全在上面那三个纯函数里，这层只摆控件与那行内联错误。
				两个框跟 upscale 同一个理由用 type=text ＋ inputMode=decimal：type=number 的 value getter
				在「1.»这种中间态会回报空串，受控 value 会把用户正在敲的字吞掉（F-17 的教训）。
				min/max/step 在 type=text 下不生效，留着是取值域的机器可读副本，测试也钉着它们。 */
				const entryControls = perEntryControlsOf(kind, editor.settingsRaw ?? null, editor.settingsEffective ?? null);
				const entrySettingsBlock = editor.entrySettings
					? h(
							"div",
							{ style: glassBlock },
							h(
								"label",
								{ htmlFor: "per-entry-workflow-switch", style: { display: "flex", gap: "8px", alignItems: "center", cursor: "pointer" } },
								h("input", {
									id: "per-entry-workflow-switch",
									type: "checkbox",
									checked: entryControls.perWorkflow,
									onChange: (event) => toggleEntrySettings(event.target.checked),
								}),
								h("span", { style: { ...labelStyle, fontWeight: 600 } }, "为该工作流单独设置"),
							),
							h("span", { style: { ...labelStyle, opacity: 0.8 } }, perEntryReadoutOf(entryControls)),
							h(
								"span",
								{ style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
								entryControls.showMp
									? h("label", { htmlFor: "per-entry-mp-input", style: labelStyle }, "百万像素 MP")
									: h("span", { style: { ...labelStyle, opacity: 0.75 } }, "百万像素：该类型不适用这一档（服务端未给这个 kind 开百万像素口径）"),
								entryControls.showMp
									? h("input", {
									id: "per-entry-mp-input",
									type: "text",
									inputMode: "decimal",
									pattern: "[0-9]*[.,]?[0-9]*",
									min: String(ENTRY_MP_MIN),
									max: String(ENTRY_MP_MAX),
									step: String(ENTRY_MP_STEP),
									value: entryMpText,
									placeholder: "1",
									disabled: !entryControls.enabled,
									onChange: (event) => setEntryMpText(event.target.value), // 打字期间只更新本地文本，不进草稿
									onBlur: (event) => commitEntryNumber("mp", event.target.value),
									onKeyDown: (event) => {
										if (event.key === "Enter") {
											event.preventDefault();
											commitEntryNumber("mp", event.target.value);
										} else if (event.key === "Escape") {
											event.preventDefault();
											setEntryMpText(entryMpStored === null || entryMpStored === undefined ? "" : String(entryMpStored)); // Esc＝丢掉正在打的字，回到已提交值
											setEntryMpError("");
											event.target.blur();
										}
									},
									style: { ...inputStyle, width: "90px", opacity: entryControls.enabled ? 1 : 0.6 },
								})
								: null,
								entryControls.showMp && entryMpError ? h("span", { style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, entryMpError) : null,
								entryControls.showCount
									? h(
											"label",
											{ htmlFor: "per-entry-count-input", style: labelStyle },
											"重抽数",
										)
									: null,
								entryControls.showCount
									? h("input", {
											id: "per-entry-count-input",
											type: "text",
											inputMode: "numeric",
											pattern: "[0-9]*",
											min: String(ENTRY_COUNT_MIN),
											max: String(ENTRY_COUNT_MAX),
											step: String(ENTRY_COUNT_STEP),
											value: entryCountText,
											placeholder: "3",
											disabled: !entryControls.enabled,
											onChange: (event) => setEntryCountText(event.target.value),
											onBlur: (event) => commitEntryNumber("count", event.target.value),
											onKeyDown: (event) => {
												if (event.key === "Enter") {
													event.preventDefault();
													commitEntryNumber("count", event.target.value);
												} else if (event.key === "Escape") {
													event.preventDefault();
													setEntryCountText(entryCountStored === null || entryCountStored === undefined ? "" : String(entryCountStored));
													setEntryCountError("");
													event.target.blur();
												}
											},
											style: { ...inputStyle, width: "64px", opacity: entryControls.enabled ? 1 : 0.6 },
										})
									: h("span", { style: { ...labelStyle, opacity: 0.8 } }, "视频重抽固定 1 次（服务端按 kind 定，条目改不了）"),
								entryCountError ? h("span", { style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, entryCountError) : null,
								entryControls.enabled
									? h("span", { style: { ...labelStyle, opacity: 0.75 } }, entryControls.showMp === false ? `这一档不适用百万像素；重抽 ${ENTRY_COUNT_MIN}–${ENTRY_COUNT_MAX} 的整数，失焦或回车才存，打字途中不写入` : `百万像素 ${ENTRY_MP_MIN}–${ENTRY_MP_MAX}（按 ${ENTRY_MP_STEP} 步进）、重抽 ${ENTRY_COUNT_MIN}–${ENTRY_COUNT_MAX} 的整数；失焦或回车才存，打字途中不写入`)
									: h("span", { style: { ...labelStyle, opacity: 0.75 } }, "不勾选就跟随全局设置（上面那些框现在是只读的当前生效值）；勾上才改这一条工作流自己的。"),
							),
						)
					: null;
				const railCapsule = {
					display: "flex",
					flexDirection: "column",
					gap: "8px",
					padding: "8px",
					border: "1px solid var(--dsw-alias-border-l1)",
					borderRadius: "999px",
					backgroundColor: "var(--dsw-alias-bg-layer-2)",
					background: glassMix("bg-layer-2", 72),
					boxShadow: "0 10px 24px rgba(0, 0, 0, 0.16)",
					backdropFilter: "blur(12px) saturate(1.2)",
					WebkitBackdropFilter: "blur(12px) saturate(1.2)",
				};
				const railButtonStyle = {
					width: "34px",
					height: "34px",
					borderRadius: "50%",
					border: "1px solid var(--dsw-alias-border-l1)",
					backgroundColor: "transparent",
					color: "var(--dsw-alias-label-primary)",
					cursor: "pointer",
					fontSize: "15px",
					lineHeight: "1",
				};
				/* 面板自己不是滚动容器：往上找第一个真能滚的祖先，找不到就滚窗口。 */
				const scrollToEditorTop = () => {
					const behavior = reduceMotion() ? "auto" : "smooth";
					let node = editorShellRef.current;
					while (node) {
						if (node.scrollHeight > node.clientHeight + 4) {
							if (typeof node.scrollTo === "function") node.scrollTo({ top: 0, behavior });
							else node.scrollTop = 0;
							return;
						}
						node = node.parentElement;
					}
					if (typeof window.scrollTo === "function") window.scrollTo({ top: 0, behavior });
				};
				const saveChipTone =
					saveState.status === "error"
						? "var(--dsw-alias-state-error-primary)"
						: saveState.status === "saved"
							? "var(--dsw-alias-state-success-primary)"
							: "var(--dsw-alias-label-secondary)";
				/* 名字不再可编辑（需求 1）：编辑区标题只读显示名字 + kind 徽标 + 家族徽标；重命名入口整个删掉。 */
				const editorFamily = editor.family || familyOf({ name: editor.name });
				return h(
					"div",
					{
						ref: editorShellRef,
						// F-06（t10）：position:relative ＝悬浮栏的定位参照（它自己就是那块的包含块）；窄档再
						// 加 flexWrap，让悬浮栏换到主列下面那一行，主列 flex:"1 1 100%" 占满整行——不挤内容宽。
						style: { display: "flex", alignItems: "flex-start", gap: "12px", padding: "8px 0", position: "relative", flexWrap: railNarrow ? "wrap" : "nowrap" },
					},
					h(
						// 需求 4：编辑区是一块独立玻璃面板，跟下面的卡片列表明显分开
						"div",
						{
							style: {
								flex: railNarrow ? "1 1 100%" : "1 1 auto",
								minWidth: "0",
								display: "flex",
								flexDirection: "column",
								gap: "10px",
								padding: "12px",
								border: "1px solid var(--dsw-alias-border-l1)",
								borderRadius: "16px",
								backgroundColor: "var(--dsw-alias-bg-layer-1)",
								background: glassMix("bg-layer-1", 72),
								boxShadow: "0 12px 30px rgba(0, 0, 0, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.35)",
								backdropFilter: "blur(14px) saturate(1.25)",
								WebkitBackdropFilter: "blur(14px) saturate(1.25)",
							},
						},
						h(
							// 需求 4：返回按钮钉在编辑区右上（sticky top 12px），右边留给悬浮栏
							"div",
							{
								style: {
									position: "sticky",
									top: "12px",
									zIndex: 3,
									display: "flex",
									flexWrap: "wrap",
									alignItems: "center",
									gap: "8px",
									padding: "2px 0",
								},
							},
							h("span", { style: { fontSize: "14px", fontWeight: 700, color: "var(--dsw-alias-label-primary)" }, title: editor.name }, editor.name),
							h("span", { style: editorChipStyle }, `${kind}·${KIND_LABELS[kind] || kind}`),
							h("span", { style: editorChipStyle, title: "家族＝卡面图用的那条判定（服务端 entry.family 优先，缺了才按名字猜）" }, `家族 ${editorFamily}`),
							saveState.status
								? h(
										"span",
										{
											// 需求 7：即改即存的状态只在这枚 chip 上说，成功「已保存」、失败带原因，不静默
											style: { ...editorChipStyle, color: saveChipTone, borderColor: "currentColor" },
											"aria-live": "polite",
										},
										saveState.message || (saveState.status === "saving" ? "保存中…" : saveState.status === "saved" ? "已保存" : ""),
									)
								: null,
							h("span", { style: { flex: "1 1 auto" } }),
							h(
								"button",
								{
									type: "button",
									onClick: backToList,
									title: "回到卡片列表（顺手重新拉取条目）",
									style: { ...buttonStyle, height: "32px", padding: "0 14px", borderRadius: "999px" },
								},
								"← 返回列表",
							),
						),
						h(
							// 需求 3：已绑定变量置顶，× 就是解绑即存；下面的候选列表不过滤
							"div",
							{ style: glassBlock },
							h("span", { style: { ...labelStyle, fontWeight: 600 } }, `已绑定变量（${boundChips.length}）`),
							boundChips.length
								? h(
										"div",
										{ style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
										...boundChips.map((chip) =>
											h(
												"span",
												{ key: chip.key, style: { ...editorChipStyle, display: "inline-flex", alignItems: "center", gap: "6px", padding: "2px 4px 2px 10px" } },
												h("b", { style: { color: "var(--dsw-alias-brand-primary)", fontWeight: 600 } }, `{{${chip.ph}}}`),
												h("span", { style: { color: "var(--dsw-alias-label-secondary)", fontSize: "11px" } }, `#${chip.node} . ${chip.input}`),
												h(
													"button",
													{
														type: "button",
														title: "解绑并保存",
														onClick: () => unbindVariable(chip.key),
														style: { border: "none", backgroundColor: "transparent", color: "var(--dsw-alias-label-secondary)", cursor: "pointer", fontSize: "13px", lineHeight: "1", padding: "0 4px" },
													},
													"×",
												),
											),
										),
									)
								: h("span", { style: { ...labelStyle, opacity: 0.8 } }, "还没绑定：在下面「参数绑定」里挑一个 {{占位符}}，挑完自动存。"),
						),
						hasUpscale
							? h(
									// 需求 5：二采放大倍率紧跟已绑定区，改值写 defaults 即存
									"div",
									{ style: glassBlock },
									h("span", { style: { ...labelStyle, fontWeight: 600 } }, "二采放大倍率 upscale"),
									h(
										"span",
										{ style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
										/* F-17 的 DOM 层补漏（t16）：type=number 的 value getter 在「2.」这种非法中间态
										会回报空串 ⇒ setUpscaleText("") ⇒ 受控 value 一渲染就把用户刚敲的「2.」吞进框外，
										接着敲 5 得到 "5" → 提交夹成 4。判定函数写得再对也救不了：字在进判定之前就被 DOM 吃了。
										所以框本身换成文本框（inputMode=decimal 出小数键盘，pattern 只是提示），中间态是合法文本、
										本地文本不被清空；区间与步进仍旧交给 resolveUpscaleText + clampUpscaleValue 判定。
										min/max/step 在 type=text 下不生效，留着是服务端下发取值域的机器可读副本（断言也钉着它们）。 */
										h("input", {
											type: "text",
											inputMode: "decimal",
											pattern: "[0-9]*[.,]?[0-9]*",
											// 这个框旁边只有个 span 文案、没有 <label for>，换 type 后读屏更容易报不出这是哪个字段，
											// 所以把可见文案直接当无障碍名（t16 契约也要求保留这一层）。
											"aria-label": "二采放大倍率 upscale",
											min: String(upscaleMin),
											max: String(upscaleMax),
											step: String(upscaleStep),
											value: upscaleText,
											placeholder: "1.5",
											onChange: (event) => setUpscaleText(event.target.value), // F-17：打字期间只更新本地文本
											onBlur: (event) => commitUpscale(event.target.value, upscaleBadInput(event.target)), // t16：type=text 下 badInput 不会触发，这条留着是防御（哪天换回 number 仍在）
											onKeyDown: (event) => {
												if (event.key === "Enter") {
													event.preventDefault();
													commitUpscale(event.target.value, upscaleBadInput(event.target));
												} else if (event.key === "Escape") {
													event.preventDefault();
													setUpscaleText(upscaleTextOf(upscaleStored)); // Esc＝丢掉正在打的字，回到已存值
													event.target.blur();
												}
											},
											style: { ...inputStyle, width: "90px" },
										}),
										...upscalePresets.map((preset) => h("button", { key: preset, type: "button", title: `定值 ${preset}：原样存，不被倍率框步进吸附`, onClick: () => patchDefault("upscale", preset, { noSnap: true }), style: { ...buttonStyle, padding: "2px 8px" } }, String(preset))),
										h("button", {
											key: "upscale-clear",
											type: "button",
											title: "清掉倍率＝回到工作流图内原值（删掉 defaults.upscale）",
											disabled: upscaleStored === undefined,
											onClick: () => {
												setUpscaleText("");
												patchDefault("upscale", undefined);
											},
											style: { ...buttonStyle, padding: "2px 8px", opacity: upscaleStored === undefined ? 0.5 : 1 },
										}, "清除"),
										h("span", { style: { ...labelStyle, opacity: 0.75 } }, `${upscaleMin}–${upscaleMax}，倍率框按 ${upscaleStep} 步进、失焦或回车才存（打字途中不写入）；旁边按钮是定值，点它按原值存；「清除」＝回到图内原值`),
									),
								)
							: null,
						bypassNoticeLines.length
							? h(
									"div",
									/* 0.6.2 C6：服务端派生的两份小字提示（改写链已旁路 / 图里有未安装节点）。
									两条都没有时整块不渲染，旧条目（0.6.1 那份数据）的 DOM 与改之前一致。 */
									{ key: "bypass-notice", style: { display: "flex", flexDirection: "column", gap: "2px", marginTop: "8px" } },
									...bypassNoticeLines.map((line) => h("span", { style: { ...labelStyle, fontSize: "12px", opacity: 0.85 } }, line)),
								)
							: null,
						entrySettingsBlock,
						candidateCount
							? h(
									"div",
									{ style: { display: "flex", flexDirection: "column" } },
									h("span", { style: { ...labelStyle, fontWeight: 600 } }, `参数绑定（${candidateCount} 个候选 · 按 ${nodeGroups.length} 个节点分组；改一处就自动存，已绑定的也照样列在这里）`),
									h(
										"div",
										/* 0.6.1 C5（需求⑤再改版）：节点卡不再各占一整行，这里排成 auto-fill 网格——
										单卡最小 180px（契约要求 ≤200px），面板约 480px 宽时就起两列，宽度富余自动加列。 */
										{ style: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: "8px", alignItems: "start", marginTop: "8px" } },
										...nodeGroups.map(renderNodeCard),
									),
								)
							: h("span", { style: labelStyle }, "这张图里没有可绑定的输入（要么已经是 {{占位符}}，要么输入被连线了）。"),
					),
					h(
						// 需求 4：右侧 sticky 玻璃胶囊；实测容器 < 640px 时改成右下角浮动，不压内容
						// F-06（t10）：窄档那枚不再用 position:fixed —— fixed 锚的是浏览器视口，宿主把面板折成
						// 窄栏时它会浮到下面输入框那一带，而且编辑区卸载了它可能还挂着。现在两档都 sticky，
						// 参照系是 editorShell（下面那条 position:"relative"）：窄档换到主列下方、贴面板右下，
						// 永远不出面板，也随编辑区一起卸载。
						"div",
						{
							style: railNarrow
								? { ...railCapsule, position: "sticky", bottom: "12px", alignSelf: "flex-end", marginLeft: "auto", zIndex: 3 }
								: { ...railCapsule, position: "sticky", top: "40vh", alignSelf: "flex-start", zIndex: 3 },
						},
						h("button", { type: "button", "aria-label": "回到顶部", title: "回到顶部", onClick: scrollToEditorTop, style: railButtonStyle }, "↑"),
						h("button", { type: "button", "aria-label": "返回列表", title: "返回列表", onClick: backToList, style: railButtonStyle }, "▦"),
					),
				);
			};
			/* 悬浮栏要按编辑区自己的宽度决定贴边还是浮动：面板宿主可能被折叠成窄栏，
			所以量 editorShell 的 clientWidth，不量 window.innerWidth。 */
			useEffect(() => {
				const node = editorShellRef.current;
				if (editor === null || !node || typeof ResizeObserver !== "function") return undefined;
				const measure = () => setRailNarrow(node.clientWidth < RAIL_NARROW_PX);
				measure();
				const observer = new ResizeObserver(measure);
				observer.observe(node);
				return () => observer.disconnect();
			}, [editor]);
			if (editor) return renderEditor();
			/* ---- 卡片本体 / 抽屉 / 首格虚线卡（需求 1/2/3/5/6/7/8） ----
			卡面上的小件（chip 边框底色、名字墨色）是压在固定卡面图上的：cards/*.webp 是不随主题
			变的白色玻璃，所以这些颜色跟图走、不用主题 token——token 在暗色模式会变浅，浅字压浅图
			等于隐形。网格外的一切（上面的行、抽屉、帮助文案）照旧只用 token；错误文案也照旧用
			var(--dsw-alias-state-error-primary)。 */
			const CARD_INK = "#22262e";
			const CARD_INK_SOFT = "rgba(34,38,46,0.7)";
			const CARD_HALO = "0 1px 0 rgba(255,255,255,0.6)";
			const cardChip = (color) => ({
				fontSize: "10px",
				lineHeight: "16px",
				padding: "0 6px",
				borderRadius: "8px",
				border: "1px solid rgba(34,38,46,0.16)",
				background: "rgba(255,255,255,0.6)",
				color: color || CARD_INK_SOFT,
				whiteSpace: "nowrap",
				flex: "0 0 auto",
			});
			const linkStyle = { border: "none", background: "transparent", padding: "0", cursor: "pointer", color: "var(--dsw-alias-brand-primary)", fontSize: "12px" };
			const badgeTitle = (text) =>
				text === "二采"
					? "两段式工作流：默认只跑一采，二采按需推进"
					: text === "latent保存"
						? "一采会保存潜空间，二采从潜空间起跑"
						: text;
			const lift = (name) => hoverName === name && !(drag && drag.name === name);
			/* F-05（t10）：卡片是键盘可达的（同文件资产卡那套：role=button + tabIndex + Enter/Space），
			抽屉打开/收起集中在这里，关闭时焦点回到来源卡片——否则焦点会掉回 body，键盘用户按 Tab 得
			从页头重新走一遍。F-31（t23）把这段说明改成现状：t18 按需求 2「不许有排序按钮」删掉了抽屉里
			那两枚文字按钮，所以改顺序只剩卡面拖拽这一条路（commitOrder 仍是唯一落库入口）；键盘改顺序
			这轮没有提供，别照这段旧注释去抽屉里找按钮。 */
			const focusCard = (name) => {
				const node = cardRefs.current.get(name);
				if (node && typeof node.focus === "function") node.focus();
			};
			const toggleDrawer = (entry) => {
				const openedNow = openName === entry.name;
				setOpenName(openedNow ? null : entry.name);
				setTagEdit(null);
				setSkillEdit(null);
				if (openedNow) focusCard(entry.name); // 收起＝焦点回卡片（展开时靠抽屉里那枚 autoFocus）
			};
			const closeDrawer = (entry) => {
				setOpenName(null);
				setTagEdit(null);
				setSkillEdit(null);
				if (entry) focusCard(entry.name);
			};
			const renderCard = (entry, index) => {
				const family = familyOf(entry);
				const opened = openName === entry.name;
				const dragging = !!drag && drag.name === entry.name;
				const insertBefore = !!drag && drag.over === entry.name && drag.side === "before" && !dragging;
				const insertAfter = !!drag && drag.over === entry.name && drag.side === "after" && !dragging;
				/* 0.4.x t6：静息态不再画任何 ring —— 卡面图自带一圈玻璃边缘，容器再补 1px 内描边
				就是内外两道边（border-box + 图片 inset:0 ⇒ 那道线正好压在圆角内侧），静息阴影同理：
				0 1px 3px 那层在深色背景上只糊出一圈灰。于是静息态什么都不加，只有展开／新卡高亮才画
				2px 品牌环（inset）。拖放落点那 ±2px 品牌条是拖拽期间的临时状态，不是静息描边，保留。
				0.5.0 t3（需求③真机反馈「鼠标悬停到工作流卡片上多出一圈外框」）：t6 当时漏掉的最后一处
				就在 hover 这一支 —— lift 时那枚 6px/18px 的大落影在深色托盘底上渲染成一圈外扩的灰边，
				看过去就是"悬停多加了一圈框"（外轮廓本该只有卡面图那一圈；那串旧 token 由
				tests/verify-card-hover-ring.mjs 钉着，绝不许再回到 shadows 里）。
				现在悬停什么都不画：反馈换成正下方位移（translateY -2px）＋卡面与底色提亮，
				静息与悬停的外轮廓完全一致。回归钉：本文件 §t6 那组（tests/panel_zh_order_fixture_test.cjs）
				＋ tests/verify-card-hover-ring.mjs。 */
				const shadows = [];
				if (opened || highlight === entry.name) shadows.push("inset 0 0 0 2px var(--dsw-alias-brand-primary)");
				if (insertBefore) shadows.push("inset 2px 0 0 0 var(--dsw-alias-brand-primary)");
				if (insertAfter) shadows.push("inset -2px 0 0 0 var(--dsw-alias-brand-primary)");
				const nudged = insertBefore ? 3 : insertAfter ? -3 : 0;
				const tags = entry.tags || [];
				const badges = Array.isArray(entry.badges) && entry.badges.length ? entry.badges : [entry.twoPass ? "二采" : null, entry.latentReserve ? "latent保存" : null].filter(Boolean);
				const chips = [];
				if (entry.fileMissing) chips.push(h("span", { key: "missing", style: { ...cardChip("var(--dsw-alias-state-error-primary)"), textShadow: CARD_HALO } }, "文件缺失"));
				if (entry.source === "dev") chips.push(h("span", { key: "dev", style: cardChip(), title: "仓库内置的开发通道条目（只读，不属于用户 store）" }, "开发通道"));
				else if (entry.source !== "store") chips.push(h("span", { key: "config", style: cardChip() }, "配置文件"));
				if (entry.skill) chips.push(h("span", { key: "skill", style: cardChip(), title: entry.skill }, "技能"));
				/* 0.9.8 需求①：这里原来还有一枚「主图定尺寸」chip（mainImageSizeChipOf），随那套识别一起撤掉。 */
				for (const tag of tags.slice(0, 3)) chips.push(h("span", { key: `t:${tag}`, style: cardChip(), title: `#${tag}` }, `#${tag}`));
				if (tags.length > 3) chips.push(h("span", { key: "more", style: cardChip(), title: tags.slice(3).map((tag) => `#${tag}`).join(" ") }, `+${tags.length - 3}`));
				/* 0.6.1 C4（需求④再改版）：卡片外面包一层 position:relative 的 wrapper，它就是网格里的那一格。
				抽屉挂在【这层里面】（absolute 锚在 top:100%，见 renderDrawer），所以抽屉不再进网格：打开任意卡片，
				gridChildren 永远只有 addCard ＋ 每张卡各一个，序列与数量一模一样 ⇒ 别的卡片不会被推动、
				更不会从最左列跳到最右列（这正是 0.6.0 那版占格子留下的毛病）。上浮量也放这层：卡片让出来的那条
				DRAWER_ROW_H 正好被抽屉盖住。顶部被网格容器裁掉一点是用户明确允许的；卡片自己仍是 overflow:hidden，
				而抽屉是它的兄弟节点、不在卡片这层里，所以不会被这张卡裁掉。 */
				return h(
					"div",
					{
						key: `${entry.source}:${entry.name}`,
						style: {
							position: "relative",
							minWidth: 0,
							zIndex: opened ? 6 : 1,
							// 悬停抬起那条（tests/verify-card-hover-ring.mjs 钉着的原文）保持在前；
							// 打开抽屉时再多浮 DRAWER_ROW_H，于是抽屉正好落进卡片让出来的位置。
							transform: `translateY(${lift(entry.name) ? -2 : 0}px) translateY(${opened ? -DRAWER_ROW_H : 0}px) translateX(${nudged}px)`,
							transition: "transform 120ms ease",
						},
					},
					h(
						"div",
						{
							draggable: "true",
						title: `${entry.name} · ${entry.kind}${opened ? "（已展开）" : "（点击展开操作）"}`,
						// F-05（t10）：键盘可达 ＋ 展开态可读（读屏软件报得出「已展开／已折叠」）；ref 登记进
						// cardRefs，收起抽屉时把焦点送回这张卡。重排只有拖拽一条路（需求 2 不许任何排序按钮）。
						role: "button",
						tabIndex: 0,
						"aria-expanded": opened ? "true" : "false",
						"aria-label": `${entry.name}：${KIND_LABELS[entry.kind] || entry.kind}${opened ? "，已展开操作" : "，展开操作"}`,
						ref: (node) => {
							if (node) cardRefs.current.set(entry.name, node);
							else cardRefs.current.delete(entry.name);
						},
						onKeyDown: (event) => {
							// Enter／Space 展开或收起：卡片是 div，这两个键得自己接
							if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
								event.preventDefault();
								toggleDrawer(entry);
							}
						},
						onDragStart: (event) => onCardDragStart(event, entry),
						onDragOver: (event) => onCardDragOver(event, entry),
						onDragLeave: () => onCardDragLeave(entry),
						onDrop: (event) => onCardDrop(event, entry),
						onDragEnd: onCardDragEnd,
						onMouseEnter: () => setHoverName(entry.name),
						onMouseLeave: () => setHoverName((current) => (current === entry.name ? "" : current)),
						onClick: (event) => {
							event.stopPropagation(); // 别撞上根节点的「点空白收起」
							setOpenName(opened ? null : entry.name);
							setTagEdit(null);
							setSkillEdit(null);
						},
						style: {
							position: "relative",
							aspectRatio: "2 / 1",
							borderRadius: "16px",
							overflow: "hidden",
							boxSizing: "border-box",
							minWidth: 0,
							// t18：卡面图自带一圈边缘，容器再画 border 就是内外两道 ⇒ 描边一律走内侧 box-shadow
							// t3：悬停的反馈改成提亮（底色一层，卡面图那层见下面 img 的 filter），一圈都不加
							background: lift(entry.name) ? "var(--dsw-alias-bg-layer-2)" : "var(--dsw-alias-bg-layer-1)",
							cursor: "pointer",
							opacity: dragging ? 0.45 : 1,
							// 0.6.1 C4：抬起／让位的位移搬到外层 wrapper（抽屉要跟卡片一起浮），卡片这层只留
							// 内侧描边环在变；t18 钉着的那条 transition 原文不动（tests/verify-card-hover-ring.mjs
							// 与 panel_zh_order 都按字面认它），transform 那一档留在里面只是无副作用的声明。
							transition: "transform 120ms ease, box-shadow 120ms ease",
							boxShadow: shadows.join(", "),
						},
					},
					// 卡面图：铺满、裁切由 overflow:hidden 兜住；路由没到位（404）就把图藏掉，别露碎图标
					h("img", {
						src: cardArtSrc(family),
						alt: "",
						"aria-hidden": "true",
						draggable: "false",
						onError: (event) => {
							if (event.currentTarget) event.currentTarget.style.display = "none";
						},
						style: { position: "absolute", inset: 0, borderRadius: "inherit", width: "100%", height: "100%", objectFit: "cover", display: "block", pointerEvents: "none", filter: lift(entry.name) ? "brightness(1.06)" : "none", transition: "filter 120ms ease" },
					}),
					h(
						"div",
						{ style: { position: "relative", display: "flex", flexDirection: "column", justifyContent: "space-between", height: "100%", boxSizing: "border-box", minWidth: 0, padding: "12px 38% 12px 12px" } },
						/* 0.9.0 需求①：名字字号 13→26（恰好×2）；badges（二采/latent保存）与 kind chip
						从名字同一行挪到名字下一行；2:1 卡面靠右侧 38% 预留 + 卡片高度撑行，不破版。 */
						h(
							"div",
							{ style: { display: "flex", alignItems: "center", gap: "4px", minWidth: 0, overflow: "hidden" } },
							h("span", { key: "name", style: { color: CARD_INK, fontWeight: 600, fontSize: "26px", lineHeight: "30px", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textShadow: CARD_HALO }, title: entry.name }, entry.name),
						),
						h(
							"div",
							{ style: { display: "flex", alignItems: "center", gap: "4px", minWidth: 0, overflow: "hidden" } },
							...badges.map((text) => h("span", { key: `b:${text}`, style: cardChip(CARD_INK), title: badgeTitle(text) }, text)),
							/* 0.9.6 需求③（T7/C3）：这一行原本末尾还有一颗 kind chip（「生图 / 图片编辑 / 扩图 …」）。
						   工作流卡本来就按 kind 分页签陈列，卡面再印一颗分类标签是重复噪音 ⇒ 摘掉。
						   只摘卡面这一颗：badges（二采 / latent 保存）、下一行的 tags chips、技能 / +N
						   全部原样保留（0.9.8 需求① 起，「主图定尺寸」那颗 chip 已随那套识别一起撤掉）；
						   KIND_LABELS 本身留着，仍喂给卡片的 aria-label（读屏能读出类型）与抽屉、绑定行。 */
						),
						h(
							"div",
							{ style: { display: "flex", alignItems: "center", gap: "4px", minWidth: 0, overflow: "hidden", whiteSpace: "nowrap" } },
							...chips,
						),
					),
					),
					/* 0.6.1 C4：抽屉＝卡片在 wrapper 里的兄弟节点（absolute 锚在 top:100%），不进网格序列；
					卡片那层的 overflow:hidden 也裁不到它 —— 它不在卡片那层里。 */
					opened ? renderDrawer(entry) : null,
				);
			};
			/* 需求 1：首格不是按钮而是一张同样 2:1 的虚线卡，点它＝直接弹文件选择，没有任何输入框。 */
			const addCard = h(
				"button",
				{
					type: "button",
					title: "选一个 ComfyUI「Save (API Format)」导出的 .json，名字自动取文件名",
					onMouseEnter: () => setHoverName("__add__"),
					onMouseLeave: () => setHoverName((current) => (current === "__add__" ? "" : current)),
					onClick: (event) => {
						event.stopPropagation();
						clickUpload();
					},
					style: {
						aspectRatio: "2 / 1",
						borderRadius: "16px",
						border: "2px dashed var(--dsw-alias-border-l1)",
						color: "var(--dsw-alias-label-secondary)",
						cursor: "pointer",
						display: "flex",
						flexDirection: "column",
						alignItems: "center",
						justifyContent: "center",
						gap: "4px",
						fontSize: "12px",
						// t10（OBS-A）：这枚虚线瓦片跟 renderCard 那些卡是同一个视觉家族、同一套 hover 语言 ——
						// 0.5.0 t3 删掉卡面那枚 lift 落影时漏了这里，悬停还是多出一圈外扩落影
						// （旧 client/index.js:2057：boxShadow: lift("__add__") ? "0 6px 18px rgba(0,0,0,0.28)" : "none"）。
						// 现在悬停的反馈只有位移 + 底色提亮，外轮廓跟静息完全一致（虚线边框不变、不加 outline）。
						transition: "transform 120ms ease, background-color 120ms ease",
						transform: lift("__add__") ? "translateY(-2px)" : "none",
						backgroundColor: lift("__add__") ? "var(--dsw-alias-bg-layer-2)" : "transparent",
					},
				},
				h("span", { style: { fontSize: "22px", lineHeight: "22px" } }, "＋"),
				h("span", {}, uploading ? "上传中…" : "添加工作流"),
			);
			/* 抽屉只装这几样：编辑 / 标签 / 删除 ＋ 保留的中文透传勾选；标签和技能是内联展开的，
			不开弹窗。0.6.1 C4（需求④再改版）：抽屉不再「对齐到某一列」—— 0.6.0 那两条算格子
			的纯函数已删，抽屉由被点卡片的 wrapper 定位（宽度天然等于卡片宽）。拖拽换序、按 kind
			过滤后 visible 怎么变都不影响它，因为它不再算格子。 */
			const renderDrawer = (entry) => {
				const skill = skillEdit && skillEdit.name === entry.name ? skillEdit : null;
				const reduced = reduceMotion();
				const shown = reduced || drawerIn;
				const tagsOpen = tagEdit && tagEdit.name === entry.name;
				return h(
					"div",
					{
						key: `drawer:${entry.name}`,
						// F-05（t10）：抽屉是一段可命名区域，Escape 关掉并把焦点送回来源卡片。
						role: "group",
						"aria-label": `${entry.name} 的操作`,
						"aria-expanded": "true",
						onKeyDown: (event) => {
							if (event.key === "Escape" || event.key === "Esc") {
								event.stopPropagation();
								closeDrawer(entry);
							}
						},
						onClick: (event) => event.stopPropagation(),
						style: {
							/* 0.6.1 C4（需求④再改版）：抽屉不再进网格。卡片包了一层 position:relative 的
							wrapper，抽屉就锚在那层正下方：top:100% ＋ left:0/right:0 ⇒ 宽度天然等于卡片宽、
							左边缘天然与卡片对齐，既不需要列号（0.6.0 那两条算列号的纯函数已删），也不再有任何
							通栏声明。这一层不加水平 padding／margin，所以不会把宽度改窄；卡片打开时整体上浮
							DRAWER_ROW_H，抽屉正好盖进卡片让出来的那条位置 ⇒ 其它卡片一格都不被推动。 */
							position: "absolute",
							top: "100%",
							left: 0,
							right: 0,
							zIndex: 4,
							boxSizing: "border-box",
							minWidth: 0,
							opacity: shown ? 1 : 0,
							transform: reduced || shown ? "none" : "translateY(-6px)",
							transition: reduced ? "none" : "opacity 140ms ease, transform 140ms ease",
						},
					},
					/* 0.6.1 C4（需求④再改版）：整条操作区压成【一行图标】。API 名字与绑定／占位符计数那两行
					都不再渲染（名字卡面上就有；占位符清单留在编辑页与调用散文里），行内 nowrap 不换行、
					高度固定 DRAWER_ROW_H ＝ 卡片上浮量，这正是「其它卡片一格都不被推动」的前提。
					图标不写文字：动作名走 aria-label（读屏）＋ title（鼠标），删除仍用错误色。 */
					h(
						"div",
						{
							style: {
								display: "flex",
								alignItems: "center",
								gap: "6px",
								flexWrap: "nowrap",
								height: DRAWER_ROW_H,
								boxSizing: "border-box",
								padding: "0 8px",
								borderRadius: "10px",
								border: "1px solid var(--dsw-alias-border-l1)",
								background: "var(--dsw-alias-bg-layer-1)",
								boxShadow: "0 8px 20px rgba(0, 0, 0, 0.35)",
								minWidth: 0,
								overflow: "hidden",
							},
						},
						// t18 遗留约束：这里绝不允许出现「前移／后移」这类排序按钮 —— 需求 2 规定重排只有拖拽一条路。
						entry.source === "store" ? h("button", { type: "button", "aria-label": `编辑 ${entry.name}`, title: "编辑（打开参数绑定与默认值）", onClick: () => void editEntry(entry), style: drawerIconButtonStyle, ref: (node) => { drawerActionRef.current = node; } }, drawerIcon(DRAWER_ICON_PATHS.pencil)) : null,
						entry.source === "store" ? h("button", { type: "button", "aria-label": `标签 ${entry.name}`, title: "标签：回车加一枚、× 删一枚，改一次存一次", onClick: () => (tagsOpen ? closeTags() : openTags(entry)), style: drawerIconButtonStyle, ref: (node) => { tagAnchorRef.current = node; } }, drawerIcon(DRAWER_ICON_PATHS.tags)) : null,
						entry.source === "store" ? h("button", { type: "button", "aria-label": `删除 ${entry.name}`, title: "删除该工作流条目", onClick: () => void removeEntry(entry), style: { ...drawerIconButtonStyle, color: "var(--dsw-alias-state-error-primary)" } }, drawerIcon(DRAWER_ICON_PATHS.trash)) : null,
						/* 0.9.6 t15 需求① · t27：旧扩图条目没有外补链 ⇒ 这一行里多一颗补链图案。按钮整块住在面板末尾的
						   renderChainAction 里（这一行只有一次调用、不带任何属性字面量）：上面那几枚图案的读屏动作名与
						   悬停解释各有计数钉，在这一行里内联多写一枚就会把那些钉搞红。宽度算术见 DRAWER_CHAIN_ICON_BTN_W。 */
						chainActionAvailable(entry) ? renderChainAction(entry) : null,
						/* 中文透传收成一枚紧凑 chip（勾选框＋两字），整句解释留在 title —— 语义一条没改，
						只是不再占一整截宽度（原来「中文透传」四个字＋间距在 240px 列里会挤换行）。 */
						h(
							"label",
							{
								style: drawerZhChipStyle,
								title: `中文透传：「${entry.name}」勾选后用户明示的中文提示词将原样传入该条目（逐条目设置；不勾选＝不要求，模型可自行翻译）`,
							},
							h("input", { type: "checkbox", checked: (zhMap || {})[entry.name] === true, onChange: (event) => saveZh && saveZh(entry.name, event.target.checked) }),
							"中文",
						),
						h("span", { style: { flex: "1 1 auto", minWidth: 0 } }),
						// 提示词技能也从文字链收成图标 chip：点开还是原来那块内联面板（只是它现在浮着展开）
						entry.source === "store" ? h("button", { type: "button", "aria-label": skill ? `收起 ${entry.name} 的提示词技能` : `${entry.name} 的提示词技能`, title: skill ? "收起提示词技能" : "查看／启用／删除该工作流的提示词技能", onClick: () => void openSkillArea(entry), style: drawerIconButtonStyle, ref: (node) => { skillAnchorRef.current = node; } }, drawerIcon(DRAWER_ICON_PATHS.skill)) : null,
					),
						/* 0.8.6 t4（用户 0.8.6 需求①）：这里原来那条标签编辑行（absolute ＋ top:DRAWER_ROW_H
						＋ left/right:0 ⇒ 宽度＝卡片宽）整块搬出抽屉。它挂在卡片 wrapper 里，卡片排到第二行（网格最底
						那一行）时它从卡片下沿继续往下长，越过网格那层 overflow:hidden 的底边就被裁掉 —— 用户看到的
						就是「编辑 tag 会被边缘遮挡」。裁切链与 0.6.5 T15 的技能面板完全同源（卡片 wrapper 的 transform
						会接管定位后代），所以解法也同源：新形态是网格【之外】的视口级 fixed 浮层，挂载点在
						renderSkillPanel() 之后，落位走模块级 tagEditorRectOf／tagEditorStyleOf，底部放不下就整块上翻。
						这条动作行本身一字未动，只是少了一个 child ⇒ 与那次一样，卡片 DOM 只会更短，不会更长。 */
						/* 0.6.5 T15（用户 0.6.5 需求②）：这里原来的 absolute 技能面板（textarea 140px ＋「保存技能」／「删除技能」按钮 ＋ 说明句）
						整块从抽屉里搬走：它在网格内部，被那层 overflow:hidden 裁掉下半截（用户截图里保存按钮点不到，textarea 也只剩半截）。
						新形态是一条 38px 高的 fixed 单行浮层，渲染在网格【之外】（hidden .json upload input 之后），落位算术走模块级
						skillPanelRectOf／skillPanelStyleOf。抽屉的动作行本身一字未动：无技能条目在这里本来就渲染 null，
						少掉这个 child 后卡片 DOM 与 0.6.4 逐字节一致。 */
				);
			};
			const pickedIndex = openName === null ? -1 : visible.findIndex((entry) => entry.name === openName);
			const drawerEntry = pickedIndex >= 0 ? visible[pickedIndex] : null;
			/* 0.6.1 C4（需求④再改版，用户 0.6.1 反馈②）：抽屉【不再进网格】—— 它由被点卡片自己的 wrapper 承载
			（见 renderCard 末尾的 opened ? renderDrawer(entry) : null）。所以这里的序列永远是 addCard ＋ 每张可见卡
			各一个：打开／关闭任意卡片，卡片的数量与顺序都不变，也就再不会出现「第二行整排被推开、某张卡从最左列
			跳到最右列」。抽屉落位全靠 CSS（absolute ＋ top:100% ＋ left/right:0），不写死任何像素；
			窗口宽窄导致的换列由 CSS 的 auto-fill 自己算，JS 不参与，拖拽换序也照常。 */
			const gridChildren = [addCard];
			visible.forEach((entry, index) => {
				gridChildren.push(renderCard(entry, index));
			});
			/* 0.6.5 T15（契约①②③，用户 0.6.5 需求②）：提示词技能面板＝【一条 fixed 单行】，挂在网格之外
			（挂载点在下面那颗 hidden .json upload input 之后）。为什么必须在网格外：卡片 wrapper 带 transform，
			 transform 会接管 fixed 后代、把它退回「相对卡片」，于是照样被网格那层 overflow:hidden 裁掉 ——
			旧面板被切掉半截正是这个原因（用户截图）。挂在网格外＋视口坐标（skillPanelRectOf 由触发按钮的
			getBoundingClientRect 换算）才真正脱离裁切链。一行只有两种形态：
			有技能＝文件名 ＋ ×（×＝POST /comfyui/workflows/skill/delete）；
			没技能＝灰字「未启用技能」＋「选择技能文件」（选中即读文本 POST，没有中间编辑态、没有二次确认）。 */
			/* 0.8.6 需求④：「从 GitHub 下载预设技能」那一行。为什么单独一个函数、还单独画一条浮条：
			tests/verify-drawer-skill.mjs 钉死技能浮层里【恰好两枚按钮＋一枚 span】（×、选择技能文件、文件名），
			把预设按钮塞进那一行会撞那条计数钉；而且那一行是 flexWrap:nowrap 的单行 38px，多塞东西就回到
			0.8.6 需求① 刚修掉的「第二行被裁掉」那一类毛病。所以这条预设条按 t4 的做法挂在技能浮层【正下方】
			另一条视口级 fixed 小条（坐标来自模块级纯函数 skillPresetBarRectOf，夹进视口，不会被卡片裁切）。
			可用 → 按钮亮；不可用 → 按钮 disabled，title 是分档中文（404／超时／网络／认不出家族）；
			探测中 → 按钮 disabled 写着「探测中…」。重试 ↻ 只在「这一发压根没打出去」时出现。 */
			const renderPresetRow = (target) => {
				if (!target || skillHasFile(target)) return null;
				if (!skillEdit || String(skillEdit.name) !== String(target.name)) return null;
				const entryKind = String(target.kind || kind || "");
				const family = familyOf(target);
				const probed = presetProbe.name === String(target.name);
				const value = probed && presetProbe.value ? presetProbe.value : null;
				const available = !!value && value.available === true;
				const probing = !probed || presetProbe.busy === true;
				const busy = skillEdit.busy === true;
				const note = available
					? `GitHub 上有 ${entryKind}/${family} 这一份预设（${typeof value.bytes === "number" ? `${Math.round(value.bytes / 1024)} KB` : "大小未知"}），点了＝手工上传这份 .md`
					: probing
						? "正在探测有没有现成的预设技能…"
						: presetProbe.note || presetUnavailableNoteOf(value && value.reason);
				return h(
					"div",
					{
						key: `preset-row-${String(target.name)}`,
						role: "group",
						"aria-label": `${target.name} 的预设技能下载`,
						style: skillPresetBarStyleOf(skillEdit.rect, window.innerWidth, window.innerHeight),
						onClick: (event) => event.stopPropagation(),
					},
					h("button", {
						type: "button",
						disabled: !available || probing || busy,
						"aria-label": `为 ${target.name} 从 GitHub 下载预设技能`,
						title: available
							? `GitHub 上有这个家族的预设技能（kind=${entryKind}，family=${family}）：拉下来写进 ${entryKind}/${family}.md 并挂到本条目，等价于手工上传（要覆盖已有技能请先删除）`
							: note,
						onClick: () => void importPresetSkill(target),
						style: { ...buttonStyle, flex: "0 0 auto", fontSize: "12px", padding: "2px 8px" },
					}, busy ? "处理中…" : probing ? "探测中…" : PRESET_BUTTON_TEXT_OF(family)),
					h("span", { style: { ...labelStyle, flex: "1 1 160px", minWidth: 0 } }, note),
					value && value.available !== true && value.local === "probe-failed"
						? h("button", { type: "button", "aria-label": "重新探测预设技能", title: "清掉这条 kind+family 的探测缓存，再探一次", onClick: () => retryPresetProbe(target), style: { ...drawerIconButtonStyle, width: "24px", height: "24px", fontSize: "13px", lineHeight: "1" } }, "↻")
						: null,
				);
			};
			const renderSkillPanel = () => {
				if (!skillEdit) return null;
				const target = visible.find((item) => item && String(item.name) === String(skillEdit.name));
				if (!target) return null;
				const fileName = skillBaseNameOf(target.skill);
				return h(
					"div",
					{
						key: `skill-panel-${String(target.name)}`,
						ref: skillPanelRef,
						"aria-label": `${target.name} 的提示词技能`,
						style: skillPanelStyleOf(skillEdit.rect),
						onClick: (event) => event.stopPropagation(),
					},
					h("span", { title: fileName || "未启用技能", style: { ...labelStyle, flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, skillEdit.busy ? "处理中…" : fileName || "未启用技能"),
					fileName
						? h("button", { type: "button", disabled: skillEdit.busy, "aria-label": `删除 ${target.name} 的提示词技能`, title: `删除技能文件 ${fileName}`, onClick: () => void deleteSkillFile(target), style: { ...drawerIconButtonStyle, width: "24px", height: "24px", color: "var(--dsw-alias-state-error-primary)", fontSize: "15px", lineHeight: "1" } }, "×")
						: h("button", { type: "button", disabled: skillEdit.busy, "aria-label": `为 ${target.name} 选择提示词技能文件`, title: "选一个 .md／.txt 作为该工作流的提示词技能（选中即保存，不需要手抄内容）", onClick: () => { if (skillFileInput.current && typeof skillFileInput.current.click === "function") skillFileInput.current.click(); }, style: { ...buttonStyle, flex: "0 0 auto", fontSize: "12px", padding: "2px 8px" } }, skillEdit.busy ? "处理中…" : "选择技能文件"),
					// 隐藏的 .md／.txt 选择器只挂在无技能那一支：选完读文本直接 POST，全程没有可编辑文本框
					fileName ? null : h("input", { ref: skillFileInput, type: "file", accept: ".md,.txt,text/markdown,text/plain", style: { display: "none" }, onChange: (event) => { const picked = event.target.files && event.target.files[0]; event.target.value = ""; if (!picked) return; void readTextAs(picked).then((text) => saveSkillFile(target, text, picked.name)); } }),
					// 0.8.6 需求④：预设技能下载条（本体在 renderPresetRow，挂在技能浮层正下方那条独立 fixed 条里）
					renderPresetRow(target),
				);
			};
			/* 0.8.6 t4（用户 0.8.6 需求①）：标签编辑器＝【视口级 fixed 浮层】，挂在网格之外（下面 renderTagEditor()
			那一处挂载）。为什么必须在网格外：卡片 wrapper 带 transform，transform 会接管定位后代、把它退回「相对
			卡片」，于是 absolute／fixed 挂在卡片里都照样被网格那层 overflow:hidden 裁掉 —— 卡片排在第二行时编辑行
			被切掉半截正是这个原因。落位算术在模块级 tagEditorRectOf（首行往下挂、末行往上翻、矮视口夹进安全边距），
			样式在 tagEditorStyleOf（fixed ＋ zIndex 41）。数据契约与搬走前一字不差：chips 每改一枚仍立刻
			POST /comfyui/workflows/meta，上限仍是 TAG_MAX=8 枚（addTag 里挡），失败仍回滚到改动前并 flash。 */
			const renderTagEditor = () => {
				// 只跟当前打开的那条目配对：切到别的卡片（或抽屉已收起）就不渲染，绝不留一块浮在旧坐标上的面板
				if (!tagEdit || openName !== tagEdit.name) return null;
				const target = visible.find((item) => item && String(item.name) === String(tagEdit.name));
				if (!target) return null;
				const draft = tagDraft(target);
				return h(
					"div",
					{
						key: `tag-editor-${String(target.name)}`,
						ref: tagPanelRef,
						role: "group",
						"aria-label": `${target.name} 的标签`,
						"aria-expanded": "true",
						style: tagEditorStyleOf(tagEdit.rect),
						onClick: (event) => event.stopPropagation(),
						onKeyDown: (event) => {
							if (event.key === "Escape" || event.key === "Esc") {
								event.stopPropagation();
								closeTags();
							}
						},
					},
					...draft.tags.map((tag) =>
						h(
							"span",
							{ key: `chip:${tag}`, style: { ...buttonStyle, display: "inline-flex", alignItems: "center", gap: "4px" } },
							`#${tag}`,
							h("button", { type: "button", title: `删除标签 ${tag}`, "aria-label": `删除标签 ${tag}`, onClick: () => void removeTag(target, tag), style: { ...linkStyle, color: "var(--dsw-alias-state-error-primary)" } }, "×"),
						),
					),
					draft.tags.length === 0 ? h("span", { style: labelStyle }, "（还没有标签）") : null,
					// 8 枚上限原样留在 addTag 里挡，这里只是把「已经挡了」告诉用户（旧形态连提示都没有）
					draft.tags.length >= TAG_MAX ? h("span", { style: labelStyle }, `（已到 ${TAG_MAX} 枚上限）`) : null,
					h("input", {
						type: "text",
						value: draft.value,
						placeholder: `新标签，回车添加（逗号也可分隔，最多 ${TAG_MAX} 枚）`,
						onChange: (event) => setTagEdit({ ...draft, value: event.target.value }),
						onKeyDown: (event) => {
							if (event.key !== "Enter") return;
							event.preventDefault();
							addTag(target, undefined);
						},
						style: { ...inputStyle, width: "200px" },
					}),
					draft.busy ? h("span", { style: labelStyle }, "保存中…") : null,
				);
			};
			/* 「增链为扩图」那颗按钮（chainActionAvailable／addChainToEntry／renderChainAction 和它们的三个 hook）
			   住在 reload 之后、所有条件 return 之前 —— 见上面那段位置钉；搬回这里会当场炸穿设置页。 */

			return h(
				"div",
				{
					style: { display: "flex", flexDirection: "column", gap: "10px", padding: "8px 0" },
					// 点空白（卡片和抽屉以外）＝收起抽屉；再点同一张卡也收起
					onClick: () => {
						if (openName !== null) setOpenName(null);
					},
				},
				h(
					"div",
					{ style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
					h("button", { type: "button", onClick: reload, style: buttonStyle }, "刷新"),
					uploading ? h("span", { style: labelStyle }, "上传中…") : null,
				),
				h("span", { style: labelStyle }, "列表顺序＝模型自动选型的优先级：模型不点名 workflow 时按此顺序取第一个可用条目，第 1 位就是默认条目（拖动卡片调整，落点指示在目标卡的左半边或右半边）。"),
				zhStatus === "saving" || zhStatus === "saved" || zhStatus === "error"
					? h(
							"span",
							{ style: { ...labelStyle, color: zhStatus === "error" ? "var(--dsw-alias-state-error-primary)" : labelStyle.color } },
							zhStatus === "saving" ? "中文透传保存中…" : zhStatus === "saved" ? "中文透传已保存 ✓" : "中文透传保存失败，稍后重试",
						)
					: null,
				status
					? h("span", { style: { ...labelStyle, color: statusKind === "error" ? "var(--dsw-alias-state-error-primary)" : labelStyle.color } }, status)
					: null,
				h(
					"div",
					// 0.6.1 C4（需求④再改版）：抽屉不再进网格 ⇒ 同排卡片不会被抽屉撑高（alignItems:"start" 留着，
					// 作用只是让同一行的卡片顶端对齐，卡片仍是 2:1）。overflow:hidden 是新浮层模型的边界：
					// 卡片打开时整卡上浮 DRAWER_ROW_H，最上一行的顶部会被这层裁掉一点 —— 用户明确允许
					// 「上浮后顶部可以被裁切」，换来的是网格内部永不被推动。抽屉本身落在卡片让出的那条位置里，
					// 不会被这层裁掉。（0.6.2 L1：这层以前还要 JS 现量一次用来算格子，浮层模型下不需要了。）
					{ style: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: "12px", alignItems: "start", overflow: "hidden" } },
					...gridChildren,
				),
				// 无输入框上传：这颗 file input 永远藏着，点虚线卡才弹它；选完先清 value，同一个文件也能再选
				h("input", {
					ref: uploadInput,
					type: "file",
					accept: ".json,application/json",
					style: { display: "none" },
					onChange: (event) => {
						const file = event.target.files && event.target.files[0];
						event.target.value = "";
						void onUploadFile(file);
					},
				}),
				// 0.6.5 T15（契约③）：技能浮层挂在网格与那颗隐藏上传 input 之后 —— 网格外＋fixed 才不被 overflow 裁切。
				renderSkillPanel(),
				// 0.8.6 t4（用户 0.8.6 需求①）：标签编辑浮层同一挂载纪律（网格外＋视口坐标 fixed），紧挨技能浮层之后。
				renderTagEditor(),
				scoped.length === 0 ? h("span", { style: labelStyle }, "（此 kind 暂无条目；点第一格「＋ 添加工作流」，选一个 ComfyUI「Save (API Format)」导出的 .json 就成。cordis.patch.yml 的 workflows 列表已废弃，启动时旧条目会自动迁移进存储）") : null,
			);
		}

		/* Settings panel embedded in the plugin card (same slot pattern as
		dsh-cost-meter's "plugins.bundle.config" key registration). Talks to
		GET/POST /comfyui/settings (host settings store) and /comfyui/workflows*.
		Position switches apply live via the module bridge; baseUrl applies to the
		next job. Tabs: general + one workflow manager per kind. */
		const TABS = [
			["general", "通用"],
			["image", "生图"],
			["edit", "图片编辑"],
			["video", "生视频"],
			["tts", "TTS"],
			["outpaint", "扩图"],
				/* 0.9.6 需求②（T7/C2）：局部重绘条目页签（服务端 T5 的 kind=inpaint 条目管理）。 */
				["inpaint", "局部重绘"],
				/* 0.9.9 需求②（T4）：高清放大条目页签（kind=upscale 的条目管理 + 那一档的全局目标分辨率）。
				   排在最后，不动既有页签顺序（tests/panel_zh_order_fixture_test.cjs 钉面板中文顺序与标签）。 */
				["upscale", "高清放大"],
			];

		/* ---- 0.9.5 #20（用户 m00001）：通用设置里的【两档作业时间窗】，单位＝分钟 ------------------
		服务端那一半（t2）已经把设置做成两枚整数分钟键（键名见下面那枚 TIMEOUT_BAND_KEYS，只此一处），
		默认值与毫秒换算都在服务端一处（lib/settings.js）；读写走插件自己的 GET/POST /comfyui/settings
		信封（stored / effective / source）。这一节是客户端那一半，口径如下：
		· 客户端只做显示与写入：只发分钟。这里【不换算毫秒、不引用服务端的分钟常量、也不复制那两枚
		  默认分钟数】（tests/verify-0.9.5-timeout-window.mjs §L 按这条钉，抄了默认值就是第二个真源）；
		  当前值一律从信封现读，读不到就明说读不到，不自己编一个数冒充生效值。
		  也不再出现那枚老的 timeoutMs（它是显式覆盖，走 Config / settings.json，不是本页要管的东西）。
		· 一份组件、两处挂载：① 宿主通用设置页的 settings.general.item 槽（registerComfyuiTimeoutRows，
		  接线在 apply() 里）；② 插件自己那张设置卡的「通用」分页（GeneralPanel 里那两行）——槽不可用
		  （旧宿主没这个 key、或 inject 抛）时用户照样能配到，这就是兜底，两份永远同时存在。
		· 槽那一侧【不给任何 props】（契约：settings.general.item 的 ownerProps 是空的，「copy, current
		  value, and the write path are all yours」），所以行必须自带 label、自读当前值、自己写回，
		  并且 band（哪一档）是在注册时绑死的（ComfyTimeoutImageRow / ComfyTimeoutVideoRow）。
		· id 走 comfyui.* 命名空间：契约写着「a fresh id is added beside the shipped entries, while
		  reusing a shipped id puts you in THAT cell and replaces it」⇒ 绝不复用出厂那几枚（locale /
		  ui-theme / ui-conversation），否则是把宿主那一格顶掉。
		· 保存后【下一次提交】就生效（服务端每次提交现读设置），文案不写「重启生效」那种假承诺。
		· 越界与非整数在卡片上先拦（可读中文，只为少发一发必拒的请求），权威判定仍在服务端：400 的载荷
		  是 { error: 中文 }（lib/routes/settings.js:1050 + lib/http.js sendError），卡片把那句原样转述。
		· 超时之后会发生什么（回执、按 promptId 继续观察、不重投、不打断）只说行为，不复述服务端的
		  尾窗算术——那是 lib/runtime.js 的算术，抄一份到文案里就是又一处真源。 ---- */
		const SETTINGS_GENERAL_ITEM_SLOT = "settings.general.item";
		const TIMEOUT_BANDS = ["image", "video"];
		const TIMEOUT_BAND_KEYS = { image: "imageTimeoutMin", video: "videoTimeoutMin" };
		const TIMEOUT_BAND_SLOT_IDS = { image: "comfyui.timeout.image", video: "comfyui.timeout.video" };
		// 宿主自带那几行的 order 没有公开契约，这里取 40/41：只为两行彼此相邻、图片档在视频档之前。
		const TIMEOUT_BAND_ORDERS = { image: 40, video: 41 };
		const TIMEOUT_BAND_LABELS = {
			image: "作业时间窗 · 图片档（生图 / 编辑 / 扩图 / 语音，单位：分钟）",
			video: "作业时间窗 · 视频档（生视频，单位：分钟）",
		};
		/* 这段文案故意一个数字都不写：档位默认值、尾窗算法、毫秒数都是服务端事实（写在文案里就会变成
		第二个真源，服务端改了这里就成假话）。只讲用户要判断的行为。 */
		const TIMEOUT_BAND_HINTS = {
			image: "一发超过这一档还没回到终态，插件不再干等：它会把回执交给你（带 promptId），并按那个 promptId 继续观察到尾窗耗尽，期间不重投、也不打断 ComfyUI。",
			video: "视频动辄十几分钟，所以单独一档。超过这一档同样只是「交回执 + 继续观察」：不会取消 ComfyUI 那一发，也不会替你重抽。",
		};
		/* 卡片提交前的自查窗（真源 = lib/settings.js:216-218 那三枚：下限 / 图片档上限 / 视频档上限）。
		这里【只镜像可拦的硬边界，不镜像默认值】：默认值由服务端在信封里给（effective 永远带着两档的
		当前生效值），卡片不复制。这几枚边界和真源漂了，会被 tests/verify-0.9.5-client-settings.mjs
		那枚「与 lib/settings.js 现读常量逐一对账」的红钉抓住。 */
		const TIMEOUT_BAND_LIMITS = {
			image: { min: 1, max: 240 },
			video: { min: 1, max: 600 },
		};
		const timeoutBandLimitsOf = (band) => TIMEOUT_BAND_LIMITS[band] || TIMEOUT_BAND_LIMITS.image;
		const timeoutBandKeyOf = (band) => TIMEOUT_BAND_KEYS[band] || TIMEOUT_BAND_KEYS.image;
		/* 读当前生效值：优先 effective（服务端已把「没存过」换成它自己的默认），退一步看 stored；
		两个都没有（旧信封 / 读失败）就交回 null 并标 known:false —— 卡片宁可显示「读不到」，
		也不在客户端造一个冒充生效值的数。 */
		const timeoutBandValueOf = (payload, band) => {
			const key = timeoutBandKeyOf(band);
			const source = payload && typeof payload.source === "string" ? payload.source : "";
			const fromEffective = payload && payload.effective ? Number(payload.effective[key]) : Number.NaN;
			if (Number.isInteger(fromEffective) && fromEffective > 0) return { value: fromEffective, source, known: true };
			const fromStored = payload && payload.stored ? Number(payload.stored[key]) : Number.NaN;
			if (Number.isInteger(fromStored) && fromStored > 0) return { value: fromStored, source, known: true };
			return { value: null, source, known: false };
		};
		/* 提示文案的着色判据：空 / 读取中 / 保存中 / 已保存 / 「这一档没改动」都不是错误，其余按错误着色。
		单独抽出来是为了这套判据能被测试钉住（着色写错，用户就看不出那是报错）。 */
		const timeoutBandNotePendingOf = (note) => note === "" || note.indexOf("读取中") === 0 || note.indexOf("保存中") === 0;
		const timeoutBandNoteErrorOf = (note) => !timeoutBandNotePendingOf(note) && note.indexOf("已保存") !== 0 && note.indexOf("这一档没改动") !== 0;
		/* 提交前自查：整数 + 落在服务端那一扇窗里。文案点名「整数」「分钟」「范围」，
		并且说清算的是哪一档；不写「请重试」那种把人支开的废话。 */
		const timeoutBandDraftOf = (raw, band) => {
			const limits = timeoutBandLimitsOf(band);
			const text = String(raw === undefined || raw === null ? "" : raw).trim();
			if (text === "") return { ok: false, message: `${band === "video" ? "视频档" : "图片档"}要一个 ${limits.min}–${limits.max} 之间的整数分钟，空着不算设置。` };
			const parsed = Number(text);
			if (!Number.isInteger(parsed)) return { ok: false, message: `${band === "video" ? "视频档" : "图片档"}只收整数分钟（服务端同一判据：lib/settings.js 的 validTimeout），「${text}」不是整数。` };
			if (parsed < limits.min || parsed > limits.max) return { ok: false, message: `${band === "video" ? "视频档" : "图片档"}要在 ${limits.min}–${limits.max} 分钟之间（服务端同一扇窗），“${text}”发过去也是 400。` };
			return { ok: true, value: parsed };
		};
		/* 一行组件的本体（band 由外层那两枚具名组件绑死）：自己 GET 一次、自己 POST 写回，
		所以槽那一侧不需要任何 props，插件设置卡那一侧也只是 h(...) 挂上，不给 GeneralPanel 加参数
		（GeneralPanel 的签名与调用点字面量都被 tests/verify-client-settings-io.mjs 钉死）。
		注意它【不】共用 ComfySettings 那 20 多枚 state：那一段切片按调用顺序喂假 hook
		（tests/panel_zh_order_fixture_test.cjs），加一行状态就会把那份顺序钉翻。 */
		const timeoutBandRowBody = (band) => {
			const { useEffect, useState } = React;
			const limits = timeoutBandLimitsOf(band);
			const key = timeoutBandKeyOf(band);
			const [draft, setDraft] = useState(""); // 开局空着：当前值等信封回来填，卡片不自造默认值
			const [saved, setSaved] = useState(null); // null = 还没读到服务端生效值（不是「0 分钟」）
			const [known, setKnown] = useState(false);
			const [readSource, setReadSource] = useState("");
			const [note, setNote] = useState("读取中…"); // 读取中… | "" | 保存中… | 已保存… | 错误中文
			useEffect(() => {
				void window
					.fetch("/comfyui/settings", { cache: "no-store" })
					.then((response) => (response.status === 404 ? Promise.reject(new Error("404")) : response.json()))
					.then((payload) => {
						const got = timeoutBandValueOf(payload, band);
						setSaved(got.value);
						setKnown(got.known);
						setReadSource(got.source);
						// 只在「还没人动过输入框」时回填真值，免得把用户正在敲的数盖掉。
						setDraft((current) => (current === "" && got.value !== null ? String(got.value) : current));
						setNote(got.known ? "" : "服务端信封里没带这一档：不猜值，填了再保存");
					})
					.catch(() => setNote("读不到当前值（/comfyui/settings 没应答）：这一格先空着，填一个整数分钟再保存"));
			}, []);
			const commit = () => {
				const checked = timeoutBandDraftOf(draft, band);
				if (checked.ok !== true) {
					setNote(checked.message);
					return;
				}
				setDraft(String(checked.value));
				if (checked.value === saved) {
					setNote("这一档没改动，没发送请求。");
					return;
				}
				setNote("保存中…");
				void window
					.fetch("/comfyui/settings", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ [key]: checked.value }),
					})
					.then((response) => {
						if (response.ok) return response.json();
						// 服务端 400 的载荷是 { error: 中文 }（lib/http.js sendError）：原样转述，不自己编原因。
						return response.json().then((body) => Promise.reject(new Error(String((body && body.error) || `HTTP ${response.status}`)))).catch((error) => Promise.reject(error && error.message ? error : new Error(`HTTP ${response.status}`)));
					})
					.then((payload) => {
						const got = timeoutBandValueOf(payload, band);
						setSaved(got.value);
						setKnown(got.known);
						setReadSource(got.source);
						// 回显里带着生效值就以它为准；读不到也保住用户刚提交的那个数，别把它抹成空。
						setDraft(String(got.value === null ? checked.value : got.value));
						setNote(`已保存 ✓：下一次提交就按 ${got.value === null ? checked.value : got.value} 分钟计时（不用重启，也不用改 profile）`);
					})
					.catch((error) => setNote(`没保存进去：${String((error && error.message) || error).slice(0, 240)}`));
			};
			return h(
				"div",
				{
					"data-comfyui-timeout-band": band,
					style: { display: "flex", flexDirection: "column", gap: "4px", border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", padding: "8px 12px" },
				},
				h("span", { style: labelStyle }, TIMEOUT_BAND_LABELS[band] || TIMEOUT_BAND_LABELS.image),
				h(
					"div",
					{ style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
					h("input", {
						type: "number",
						min: String(limits.min),
						max: String(limits.max),
						step: "1",
						value: draft,
						"data-comfyui-timeout-input": band,
						onChange: (event) => setDraft(event.target.value),
						onBlur: commit,
						style: { ...inputStyle, width: "96px" },
					}),
					h("span", { style: labelStyle }, "分钟"),
					h("button", { type: "button", onClick: commit, "data-comfyui-timeout-save": band }, "保存"),
					h(
						"span",
						{ "data-comfyui-timeout-note": band, style: { ...labelStyle, color: timeoutBandNoteErrorOf(note) ? "var(--dsw-alias-state-error-primary)" : labelStyle.color } },
						note,
					),
				),
				h("span", { "data-comfyui-timeout-current": band, style: labelStyle }, `当前生效：${saved === null ? "读不到（服务端信封里没带这一档）" : `${saved} 分钟`}${known ? "" : " · 不猜值"}${readSource === "storage" ? " · 界面保存的值" : readSource === "config" ? " · 配置文件值" : ""}`),
				h("span", { style: labelStyle }, TIMEOUT_BAND_HINTS[band] || TIMEOUT_BAND_HINTS.image),
			);
		};
		// 两枚具名组件：槽注册与设置卡都认它们（具名比闭包生成的匿名组件好调试）。
		function ComfyTimeoutImageRow() {
			return timeoutBandRowBody("image");
		}
		function ComfyTimeoutVideoRow() {
			return timeoutBandRowBody("video");
		}
		const TIMEOUT_BAND_COMPONENTS = { image: ComfyTimeoutImageRow, video: ComfyTimeoutVideoRow };
		/* 往宿主通用设置页贡献两行。slots.inject 的工厂在槽被渲染时才跑，unregister 原样交回；
		两行各自 inject 一次（同一 slot key、不同 id）。返回值是一次性撤销两行，给 ctx.effect 的清理用。 */
		const registerComfyuiTimeoutRows = (slots) => {
			const disposers = [];
			for (const band of TIMEOUT_BANDS) {
				const component = TIMEOUT_BAND_COMPONENTS[band] || ComfyTimeoutImageRow;
				const dispose = slots.inject(SETTINGS_GENERAL_ITEM_SLOT, () => {
					const unregister = slots.register(
						{ name: SETTINGS_GENERAL_ITEM_SLOT, id: TIMEOUT_BAND_SLOT_IDS[band], order: TIMEOUT_BAND_ORDERS[band] },
						component,
					);
					return typeof unregister === "function" ? unregister : () => {};
				});
				if (typeof dispose === "function") disposers.push(dispose);
			}
			return () => {
				for (const dispose of disposers) {
					try {
						dispose();
					} catch {
						// 撤销失败不影响别的贡献
					}
				}
			};
		};

		function GeneralPanel({ state, save, changePosition, changeGalleryPosition, changeSaveCopies }) {
			const { baseUrl, effectiveBaseUrl, position, galleryPosition, saveCopies, status, source } = state;
			const statusText =
				status === "loading"
					? "读取设置…"
					: status === "saving"
						? "保存中…"
						: status === "saved"
							? "已保存 ✓"
							: status === "missing"
								? "设置保存接口尚未安装（当前版本只读位置）"
								: status === "error"
									? "读取或保存失败，稍后重试"
									: source === "storage"
										? "当前：界面保存的设置"
										: "当前：配置文件值";
			return h(
				"div",
				{ style: { display: "flex", flexDirection: "column", gap: "10px" } },
				h(
					"label",
					{ style: { display: "flex", flexDirection: "column", gap: "4px" } },
					h("span", { style: labelStyle }, "ComfyUI 服务器地址（留空 = 用配置文件里的地址）"),
					h("input", {
						type: "text",
						value: baseUrl,
						placeholder: effectiveBaseUrl || "http://127.0.0.1:8188",
						onChange: (event) => state.setBaseUrl(event.target.value),
						onBlur: () => save({ baseUrl: baseUrl.trim() }),
						style: inputStyle,
					}),
					h("span", { style: labelStyle }, `生效地址：${effectiveBaseUrl || "（未读取到）"}`),
				),
				h(
					"fieldset",
					{ style: { border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", padding: "8px 12px", display: "flex", flexDirection: "column", gap: "6px" } },
					h("legend", { style: { ...labelStyle, paddingInline: "4px" } }, "进度条位置"),
					...[
						["below", "对话框下方"],
						["above", "对话框上方"],
						["sidebar", "侧边栏"],
					].map(([value, text]) =>
						h(
							"label",
							{ key: value, style: { display: "flex", alignItems: "center", gap: "6px", color: "var(--dsw-alias-label-primary)", fontSize: "13px" } },
							h("input", { type: "radio", name: "comfyui-position", value, checked: position === value, onChange: () => changePosition(value) }),
							text,
						),
					),
				),
				/* 0.3.0 t4 (需求 11)：画廊位置 = 实时产物窗格放哪。值走
				POST /comfyui/settings {galleryPosition}，落在 settings.json，刷新后保持。
				0.5.0 t4（需求②）文案跟着改：dialog 不再是「回合末尾」——那一格由插件自带的会话
				Definition 画在【回合开头】的会话流里（ComfyInlineGallery），composer dock 在 dialog
				下只留进度行。0.5.0 t16：缺省值从 strip 翻成 dialog，dialog 排第一并带「（默认）」，
				strip 留作旧布局的开关（文案去掉「默认」）。设置项本身没动，还是这两枚 radio +
				同一个 POST；用户显式存过的值永远压过缺省（读法见上面 GET 那段）。 */
				h(
					"fieldset",
					{ style: { border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", padding: "8px 12px", display: "flex", flexDirection: "column", gap: "6px" } },
					h("legend", { style: { ...labelStyle, paddingInline: "4px" } }, "画廊位置"),
					...[
						["dialog", "放进会话流（回合开头画廊）（默认）"],
						["strip", "放进输入框上方（进度条窗格）"],
					].map(([value, text]) =>
						h(
							"label",
							{ key: `gallery-${value}`, style: { display: "flex", alignItems: "center", gap: "6px", color: "var(--dsw-alias-label-primary)", fontSize: "13px" } },
							h("input", { type: "radio", name: "comfyui-gallery-position", value, checked: galleryPosition === value, onChange: () => changeGalleryPosition(value) }),
							text,
						),
					),
				),
				/* 0.8.5 BUG2 「ComfyUI 保存副本」：默认不勾选 = temp 模式 —— ComfyUI 自己不再往
				output/dsh-comfyui/ 留中间副本（图像走核心 PreviewImage、音频走核心 PreviewAudio
				——后者代价是音频一律变成 FLAC 128k、视频 VHS_VideoCombine 置 save_output=false），
				工作副本落在 ComfyUI/temp/，随启停清空；勾选后 ComfyUI 才在 output/dsh-comfyui/<kind>/
				留一份副本（保留作者原格式）。两种模式下你真正拿到的产物都在插件的会话归档里，不变。
				latent（.latent/.audio.latent）不受影响，一律留在 output —— 二采要读它。 */
				h(
					"label",
					{ style: { display: "flex", alignItems: "flex-start", gap: "6px", color: "var(--dsw-alias-label-primary)", fontSize: "13px" } },
					h("input", { type: "checkbox", checked: saveCopies === true, onChange: (event) => changeSaveCopies(event.target.checked) }),
					h("span", { style: { display: "flex", flexDirection: "column", gap: "2px" } }, "让 ComfyUI 在自己的 output 目录留一份副本", h("span", { style: labelStyle }, "默认不勾选：中间物只进 ComfyUI 的 temp 目录（随启停清理）。音频在 temp 里一律是 FLAC 128k。latent 不受影响，仍留在 output。")),
				),
				/* 0.9.5 #20（用户 m00001）：两档作业时间窗（分钟）也挂在这一页。理由同上——GeneralPanel
				的签名与调用点字面量被 tests/verify-client-settings-io.mjs 钉死，不能加参数，所以两行
				走模块级那块自持状态的组件（它们自己 GET/POST /comfyui/settings）。宿主通用设置页那份
				（settings.general.item 槽）用的是【同一对组件】，这里这份就是槽不可用时的兜底。 */
				h(ComfyTimeoutImageRow),
				h(ComfyTimeoutVideoRow),
				/* 0.8.6 需求③（用户 m00001）：通用设置卡里这一行「导出设置 / 导入设置」。整块能力（端点、
				文件名、包校验、逐项中文报告、下载）都在模块级那块 t6 区里（那一行组件 + 它旁边那几枚
				纯函数），这里只挂一行 —— GeneralPanel 的签名与调用点字面量都被测试钉死，不能给它加参数。 */
				h(SettingsIoRow),
				h("span", { style: { ...labelStyle, color: status === "error" ? "var(--dsw-alias-state-error-primary)" : labelStyle.color } }, statusText),
				h("span", { style: labelStyle }, "工作流 JSON 上传与参数绑定见各 kind 分页；占位符 {{ph}} 机制对所有存储条目通用。"),
			);
		}

		/* Megapixel-default controls for the image/edit tabs (SPEC-megapixel-defaults):
		slider 0.5–4 step 0.1 = default total megapixels when the model omits
		size; multiple = snap width/height to multiples of N (1 = off). Persisted
		through the same POST /comfyui/settings store (keys imageMp/imageMultiple/
		editMp/editMultiple, host-validated). The slider is the GLOBAL ruler (MP_MAX = 4):
		「为该工作流单独设置」那一栏走的是另一把尺，上限到节点硬上限 16（见上面 ENTRY_MP_MAX），
		两边都服务端权威，滑杆这里只是不让自己存的值被 400 挡掉。 */
		function PixelDefaults({ kind, mp, multiple, save, status }) {
			const { useState } = React;
			const [mpLocal, setMpLocal] = useState(mp);
			const [multLocal, setMultLocal] = useState(String(multiple));
			const mpKey = kind === "image" ? "imageMp" : kind === "edit" ? "editMp" : "videoMp";
			const multKey = kind === "image" ? "imageMultiple" : kind === "edit" ? "editMultiple" : "videoMultiple";
			const commitMp = () => {
				if (mpLocal !== mp) save({ [mpKey]: mpLocal });
			};
			const commitMult = () => {
				const parsed = Number.parseInt(multLocal, 10);
				if (!Number.isFinite(parsed) || parsed < 1 || parsed > 256 || String(parsed) !== multLocal.trim()) {
					setMultLocal(String(multiple));
					return;
				}
				setMultLocal(String(parsed));
				if (parsed !== multiple) save({ [multKey]: parsed });
			};
			const side = Math.round(Math.sqrt(mpLocal * 1e6));
			return h(
				"fieldset",
				{ style: { border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", padding: "8px 12px", display: "flex", flexDirection: "column", gap: "6px" } },
				h("legend", { style: { ...labelStyle, paddingInline: "4px" } }, "默认分辨率（模型未指定 size 时）"),
				h(
					"div",
					{ style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
					h("input", {
						type: "range",
						min: "0.5",
						max: "4",
						step: "0.1",
						value: mpLocal,
						onChange: (event) => setMpLocal(Number(event.target.value)),
						onPointerUp: commitMp,
						onKeyUp: commitMp,
						style: { flex: "1 1 220px", maxWidth: "360px" },
					}),
					h("span", { style: { color: "var(--dsw-alias-label-primary)", fontSize: "13px", whiteSpace: "nowrap" } }, `${Number(mpLocal).toFixed(1)} MP（≈${side}×${side}）`),
					h("span", { style: labelStyle }, "百万像素"),
				),
				h(
					"label",
					{ style: { display: "flex", gap: "8px", alignItems: "center" } },
					h("span", { style: labelStyle }, "multiple（宽高对齐乘数，1=不修正）"),
					h("input", {
						type: "number",
						min: "1",
						max: "256",
						step: "1",
						value: multLocal,
						onChange: (event) => setMultLocal(event.target.value),
						onBlur: commitMult,
						style: { ...inputStyle, width: "90px" },
					}),
				),
				h("span", { style: labelStyle }, "换算规则：生图按 1:1；图片编辑按基底图宽高比；随后按 multiple 对齐。显式指定 size 不受影响。"),
				status === "saving"
					? h("span", { style: labelStyle }, "保存中…")
					: status === "saved"
						? h("span", { style: labelStyle }, "已保存 ✓")
						: status === "error"
							? h("span", { style: { color: "var(--dsw-alias-state-error-primary)" } }, "保存失败，请检查数值")
							: null,
			);
		}

		/* 0.9.9 需求②（T4）：高清放大那一档的全局【目标分辨率】控件。它复用的是「百万像素」这个单位，
		但量的是【放大完成后的面积】，所以窗口跟另外三档完全不同：下限 3.6864（2K 2560×1440）、缺省
		8.2944（4K UHD 3840×2160）、上限 16.777（4096×4096，也就是 ResizeImageMaskNode 那个 megapixels
		输入的 16.0 节点-MP）。服务端权威有两处：lib/settings.js 的 UPSCALE_KEYS（面板存值窗口，越界 400）
		与 lib/runtime.js 的 upscale-target 那一步（跑图时换算 + 拒绝非法目标，不夹值）。这里的滑杆只是
		不让用户存出一个会被挡掉的数；步长 0.1 落不到 8.2944 那种 4 位小数的精确档位，所以旁边给了
		【按档位直接赋值】的按钮——拖滑杆是估个大概，按按钮才是钉死 2K/4K。这一档没有 multiple 输入
		（放大节点自己保比例），也没有抽数（恒出 1 张）。 */
		function UpscaleTargetDefaults({ mp, save, status }) {
			const { useState, useEffect } = React;
			const [local, setLocal] = useState(mp);
			useEffect(() => setLocal(mp), [mp]);
			const commit = (value) => {
				const next = Number.isFinite(Number(value)) ? Number(value) : local;
				if (next < UPSCALE_TARGET_MP_MIN || next > UPSCALE_TARGET_MP_MAX) {
					setLocal(mp);
					return;
				}
				setLocal(next);
				if (next !== mp) save({ upscaleMp: next });
			};
			const side = Math.round(Math.sqrt(Number(local) * 1e6));
			return h(
				"fieldset",
				{ style: { border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", padding: "8px 12px", display: "flex", flexDirection: "column", gap: "6px" } },
				h("legend", { style: { ...labelStyle, paddingInline: "4px" } }, "默认目标分辨率（高清放大完成后的面积）"),
				h(
					"div",
					{ style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
					h("input", {
						"data-comfyui-upscale-mp-slider": "1",
						type: "range",
						min: String(UPSCALE_TARGET_MP_MIN),
						max: String(UPSCALE_TARGET_MP_MAX),
						step: "0.1",
						value: local,
						onChange: (event) => setLocal(Number(event.target.value)),
						onPointerUp: () => commit(local),
						onKeyUp: () => commit(local),
						style: { flex: "1 1 220px", maxWidth: "360px" },
					}),
					h("span", { "data-comfyui-upscale-mp-readout": String(local), style: { color: "var(--dsw-alias-label-primary)", fontSize: "13px", whiteSpace: "nowrap" } }, `${Number(local).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")} MP（≈${side}×${side}）`),
					h("span", { style: labelStyle }, "目标面积（百万像素）"),
				),
				h(
					"div",
					{ style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }, "data-comfyui-upscale-mp-presets": "1" },
					...[
						["2K 2560×1440", UPSCALE_TARGET_MP_MIN],
						["4K 3840×2160（缺省）", UPSCALE_TARGET_MP_DEFAULT],
						["上限 4096×4096", UPSCALE_TARGET_MP_MAX],
					].map(([label, value]) =>
						h(
							"button",
							{
								key: label,
								type: "button",
								"data-comfyui-upscale-mp-preset": String(value),
								onClick: () => commit(value),
								style: { ...inputStyle, cursor: "pointer", padding: "3px 8px" },
							},
							label,
						),
					),
				),
				h("span", { style: labelStyle }, "换算规则：这一档说的是【放大完成后的面积】，不是倍数；工作流绑的是每边倍率时，插件按 √(目标面积 ÷ 原图面积) 现算（ResizeImageMaskNode 只接受 0.01–8 倍）；绑的是目标短边时，按目标面积折算成短边像素。最终出图尺寸由节点决定。"),
				status === "saving"
					? h("span", { style: labelStyle }, "保存中…")
					: status === "saved"
						? h("span", { style: labelStyle }, "已保存 ✓")
						: status === "error"
							? h("span", { style: { color: "var(--dsw-alias-state-error-primary)" } }, "保存失败，请检查数值（这一档只收 3.6864–16.777）")
							: null,
			);
		}

		/* Per-kind 抽卡数 (SPEC-assets §2/§7): how many images one tool call makes
		when the model omits `count`. 1..8, host-validated, stored next to the
		other settings keys (imageCount/editCount/outpaintCount/ttsCount). */
		function CountRow({ kind, value, save, status }) {
			const { useState, useEffect } = React;
			const [local, setLocal] = useState(String(value));
			const key = `${kind}Count`;
			useEffect(() => setLocal(String(value)), [value]);
			const commit = () => {
				const parsed = Number.parseInt(local, 10);
				if (!Number.isFinite(parsed) || parsed < 1 || parsed > 8 || String(parsed) !== local.trim()) {
					setLocal(String(value));
					return;
				}
				setLocal(String(parsed));
				if (parsed !== value) save({ [key]: parsed });
			};
			return h(
				"div",
				{ style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
				h("span", { style: labelStyle }, "抽卡数（模型未指定 count 时，每次生成张数）"),
				h("input", {
					type: "number",
					min: "1",
					max: "8",
					step: "1",
					value: local,
					onChange: (event) => setLocal(event.target.value),
					onBlur: commit,
					style: { ...inputStyle, width: "80px" },
				}),
				status === "saving"
					? h("span", { style: labelStyle }, "保存中…")
					: status === "saved"
						? h("span", { style: labelStyle }, "已保存 ✓")
						: status === "error"
							? h("span", { style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, "保存失败")
							: null,
			);
		}

		/* 生视频 duration control (SPEC-video-twopass §1/§6): the video tool has
		no CountRow; instead each generation carries a slider value in seconds
		(5–15, step 0.5) persisted as videoDuration. */
		function DurationRow({ value, save, status }) {
			const { useState, useEffect } = React;
			const [local, setLocal] = useState(Number(value));
			useEffect(() => setLocal(Number(value)), [value]);
			const commit = () => {
				const parsed = Math.round(Number(local) * 2) / 2;
				if (!Number.isFinite(parsed) || parsed < 5 || parsed > 15) {
					setLocal(Number(value));
					return;
				}
				setLocal(parsed);
				if (parsed !== value) save({ videoDuration: parsed });
			};
			return h(
				"div",
				{ style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
				h("span", { style: labelStyle }, "默认视频时长（模型未指定 duration 时）"),
				h("input", {
					type: "range",
					min: "5",
					max: "15",
					step: "0.5",
					value: local,
					onChange: (event) => setLocal(Number(event.target.value)),
					onPointerUp: commit,
					onKeyUp: commit,
					style: { flex: "1 1 200px", maxWidth: "320px" },
				}),
				h("span", { style: { color: "var(--dsw-alias-label-primary)", fontSize: "13px", whiteSpace: "nowrap" } }, `${Number(local).toFixed(1)} 秒`),
				status === "saving"
					? h("span", { style: labelStyle }, "保存中…")
					: status === "saved"
						? h("span", { style: labelStyle }, "已保存 ✓")
						: status === "error"
							? h("span", { style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, "保存失败")
							: null,
			);
		}

		/* ------------------------------------------------------------------
		generated asset under the plugin tmp/sessions folders. Data comes from
		GET /comfyui/assets; delete/save/raw are the sibling routes. The tab
		type is registered in apply(); this body renders into
		sidebar.right.pane.tab under the same id.
		------------------------------------------------------------------ */
		const ASSET_RATIOS = ["16:9", "5:4", "1:1", "4:5", "9:16"];
		/* (6) 面板参数记忆：scope / 卡片尺寸 / 比例档 / 类型筛选写进 localStorage，
		下次打开面板沿用。存储不可用（SSR、隐私模式、配额满）或 JSON 坏了都不影响
		挂载——任何非法值都回落到下面的默认值。 */
		const ASSET_PREFS_KEY = "dsh-comfyui.assets.prefs.v1";
		const ASSET_PREFS_DEFAULT = { scope: "session", cardSize: 200, ratioIdx: 2, kindFilter: "all" };
		const ASSET_SCOPES = ["session", "all"];
		const ASSET_KIND_FILTERS = ["all", "image", "audio", "video"];
		const readAssetPrefs = () => {
			const prefs = { ...ASSET_PREFS_DEFAULT };
			try {
				if (typeof window === "undefined") return prefs;
				const storage = window.localStorage;
				if (!storage) return prefs;
				const raw = storage.getItem(ASSET_PREFS_KEY);
				if (typeof raw !== "string" || raw === "") return prefs;
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return prefs;
				if (ASSET_SCOPES.indexOf(parsed.scope) !== -1) prefs.scope = parsed.scope;
				if (Number.isFinite(parsed.cardSize) && parsed.cardSize >= 120 && parsed.cardSize <= 360) prefs.cardSize = parsed.cardSize;
				if (Number.isInteger(parsed.ratioIdx) && parsed.ratioIdx >= 0 && parsed.ratioIdx < ASSET_RATIOS.length) prefs.ratioIdx = parsed.ratioIdx;
				if (ASSET_KIND_FILTERS.indexOf(parsed.kindFilter) !== -1) prefs.kindFilter = parsed.kindFilter;
				return prefs;
			} catch {
				return { ...ASSET_PREFS_DEFAULT };
			}
		};
		const ratioCss = (ratio) => {
			const [w, hgt] = ratio.split(":").map(Number);
			return `${w} / ${hgt}`;
		};
		const formatDuration = (seconds) => {
			if (!Number.isFinite(seconds)) return "--";
			const total = Math.round(seconds);
			const m = Math.floor(total / 60);
			const s = total % 60;
			return `${m}:${String(s).padStart(2, "0")}`;
		};
		const formatBytes = (bytes) => {
			if (!Number.isFinite(bytes)) return "";
			if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
			if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
			return `${bytes} B`;
		};

		/* ---- 0.4.0 asset-tray helpers (pure, DOM-free; sliced by tests/assets_fixture_test.cjs) ---- */
		// 需求 8/9/10：自动刷新的判定、卡片宽度、工具条换行阈值、删除按钮的显隐样式，
		// 全部抽成能在 Node 里直接求值的小件——不碰 DOM、不读 React。
		const ASSET_TICK_MS = 1000; // 每秒走一次决策，真正的刷新节奏由 ASSET_POLL_MS 决定
		const ASSET_POLL_MS = 4000; // 兜底轮询：4s 一次（需求 8 指定，SSE 断了就靠它）
		const ASSET_RECONCILE_MS = 16000; // 只给「当前会话」页签用：产物事件是主路，这里防漏。全部资产页签恒按 ASSET_POLL_MS 轮，见 assetPollIntervalMs
		const ASSET_HIGHLIGHT_MS = 1000; // 新冒出来的卡片高亮 1s
		const ASSET_ROOMY_PX = 480; // 需求 10：620 太高（面板常态 520~560），降到 480
		const ASSET_CARD_MIN = 120;
		const ASSET_CARD_MAX = 360;
		const ASSET_CARD_DEFAULT = 200;
		const ASSET_DELETE_STYLE_ID = "dsh-comfyui-asset-del-css";
		// 需求 9：× 默认不显示，悬停／键盘聚焦到卡片才出现。内联 style 写不出 :hover /
		// :focus-within / @media，所以整段挂到 class 上；触屏（hover:none）必须常显，
		// 否则移动端删不掉文件。顺序有讲究：:disabled 放最后才盖得住显隐规则。
		const ASSET_DELETE_CSS = `
.dsh-comfyui-asset-del { opacity: 0; pointer-events: none; background: #d92d20; color: #ffffff; transition: opacity 120ms ease; }
.dsh-comfyui-asset-card:hover .dsh-comfyui-asset-del,
.dsh-comfyui-asset-card:focus-within .dsh-comfyui-asset-del { opacity: 1; pointer-events: auto; }
@media (hover: none) {
	.dsh-comfyui-asset-del { opacity: 1; pointer-events: auto; }
}
.dsh-comfyui-asset-del:hover { background: #b42318; }
.dsh-comfyui-asset-del:disabled { cursor: default; }
.dsh-comfyui-asset-card:hover .dsh-comfyui-asset-del:disabled,
.dsh-comfyui-asset-card:focus-within .dsh-comfyui-asset-del:disabled { opacity: 0.45; }
`;
		const isDocumentHidden = () => {
			try {
				return typeof document !== "undefined" && document.hidden === true;
			} catch {
				return false;
			}
		};
		const clampAssetCard = (size) => {
			const value = Number(size);
			if (!Number.isFinite(value)) return ASSET_CARD_DEFAULT;
			return Math.min(ASSET_CARD_MAX, Math.max(ASSET_CARD_MIN, Math.round(value)));
		};
		const assetRoomy = (clientWidth) => Number(clientWidth) >= ASSET_ROOMY_PX;
		// 需求 10：轨道定宽 cardSize，不再 minmax(cardSize, 1fr)——1fr 会把整段滑杆行程
		// 吞成「同一布局」，看上去拉了没反应。定宽之后 120…360 每档都肉眼可见，末行左对齐。
		const assetGridTemplate = (size) => `repeat(auto-fill, ${clampAssetCard(size)}px)`;
		// 「灯箱大小」控件本体：inline 时收紧成一小段（150~200px，flex 0 1 auto），别去
		// 挤别人的位置；换行时才占满整行。
		const assetInlineBoxStyle = (inline) => inline
			? { minWidth: "150px", maxWidth: "200px", flex: "0 1 auto" }
			: { minWidth: "150px", flex: "1 1 100%" };
		const assetQuery = (scope, sessionId) => `/comfyui/assets?scope=${encodeURIComponent(scope)}&sessionId=${encodeURIComponent(sessionId || "")}`;
		// 高亮用：只挑 next 里新增的 path，顺序照 next（服务端就是新→旧）。
		const newAssetPaths = (previous, next) => {
			const before = new Set((previous || []).map((item) => item && item.path).filter(Boolean));
			const seen = new Set();
			const added = [];
			for (const item of next || []) {
				const path = item && item.path;
				if (!path || before.has(path) || seen.has(path)) continue;
				seen.add(path);
				added.push(path);
			}
			return added;
		};
		const liveArtifactCount = (artifacts) => (artifacts || []).reduce((total, artifact) => total + ((artifact && Array.isArray(artifact.files)) ? artifact.files.length : 0), 0);
		// 轮询状态机（纯函数，不改入参）：hidden 期间一律不刷但记一笔欠账，可见后立刻
		// 补一次；正在飞的不叠第二发；其余按 pollMs 计时。
		const assetPollDecision = (state, now, hidden, pollMs) => {
			const current = { lastTickAt: 0, owed: false, inFlight: false, ...(state || {}) };
			const interval = Number.isFinite(pollMs) ? pollMs : ASSET_POLL_MS;
			if (hidden) return { action: "skip", next: { ...current, owed: true } };
			if (current.inFlight) return { action: "skip", next: current };
			if (!current.owed && now - current.lastTickAt < interval) return { action: "skip", next: current };
			return { action: "refresh", next: { ...current, owed: false, lastTickAt: now } };
		};
		// (0.4.0 需求 8 / 收口 t6 的 R8) 兜底轮询的间隔按页签定，不能只看 SSE 通不通：
		// 「全部资产」态下别的会话/标签写盘不会让本会话产物计数上涨，事件永远不来，
		// 所以即使 SSE 通着也要按 ASSET_POLL_MS(4s) 轮；「当前会话」态有事件即时带回来，
		// 慢对账只防漏，可以放长到 ASSET_RECONCILE_MS。scope 只有 session/all 两个取值
		// （页签按钮写死），缺值就按会话态那档处理。
		const assetPollIntervalMs = (scope, feedAlive, pollMs, reconcileMs) => {
			const poll = Number.isFinite(pollMs) ? pollMs : ASSET_POLL_MS;
			if (scope === "all") return poll;
			if (!feedAlive) return poll;
			return Number.isFinite(reconcileMs) ? reconcileMs : ASSET_RECONCILE_MS;
		};
		const ensureAssetCardCss = () => {
			try {
				if (typeof document === "undefined" || !document.head) return;
				if (document.getElementById(ASSET_DELETE_STYLE_ID)) return;
				const style = document.createElement("style");
				style.id = ASSET_DELETE_STYLE_ID;
				style.textContent = ASSET_DELETE_CSS;
				document.head.appendChild(style);
			} catch {
				// 样式注不进去也无妨：× 一直可见，只是没有淡入淡出。
			}
		};
		// 刷新时保住滚动位置：从面板往上找第一个真能滚的祖先（插件宿主是自定义滚动容器，
		// window.scrollY 未必是那个滚动条）。找不到就退回 window。
		const findScrollParent = (node) => {
			let current = node && node.parentElement ? node.parentElement : null;
			while (current) {
				if (current.scrollHeight > current.clientHeight + 4) return current;
				current = current.parentElement;
			}
			return null;
		};
		/* ---- 0.7.0 需求⑦⑧：托盘滚动层与删除链路的纯小件（能被测试直接求值）---- */
		/* 需求⑦ A1：0.7.0 起面板自带内层滚动层，panelRef 就挂在那一层上，所以先问「这个节点
		自己能不能滚」，不能滚再往上找祖先（0.4.x 没有自己的滚动层，只能靠祖先）。 */
		const findScrollSelfOrParent = (node) => {
			if (node && node.scrollHeight > node.clientHeight + 4) return node;
			return findScrollParent(node);
		};
		// 需求⑧ A2：删除失败后自动重试一次的间隔，给 Windows 上刚释放的文件锁留一点时间。
		const ASSET_DELETE_RETRY_MS = 150;
		/* 需求⑧ A2：raw 地址里代表这个文件的那一段。首帧缩略图会在后面追加 #t=0.1，灯箱与卡片
		用裸地址，宿主也可能把 src 解析成绝对地址，所以比对只看这一小段，不看整个 URL。 */
		const assetRawNeedleOf = (path) => `raw?path=${encodeURIComponent(path)}`;
		const assetElementSrc = (element) => {
			if (!element) return "";
			const attr = typeof element.getAttribute === "function" ? element.getAttribute("src") : null;
			if (typeof attr === "string" && attr !== "") return attr;
			return typeof element.src === "string" ? element.src : "";
		};
		const assetElementHoldsPath = (element, path) => {
			const src = assetElementSrc(element);
			const needle = assetRawNeedleOf(path);
			return typeof src === "string" && src !== "" && needle !== "" && src.includes(needle);
		};
		/* 需求⑧ A2 的关键一步：确认删除之后、发请求之前，把**整个文档**里指向这个文件的
		<video>/<audio> 全停掉并清空 src。只清面板内会漏 —— 0.7.0 的视频首帧缩略图长在聊天画廊里，
		同一个文件照样被 media 句柄锁着，服务端 rmSync 就抛 EPERM（用户 m00347 的现场正是：确认框
		点了、灯箱还开着、文件没删掉）。返回还原清单：最终没删成时把 src 填回去，别让卡片变空白格。 */
		const releaseAssetMediaHandles = (path) => {
			const released = [];
			try {
				if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return released;
				for (const element of Array.from(document.querySelectorAll("video,audio"))) {
					if (!assetElementHoldsPath(element, path)) continue;
					const src = assetElementSrc(element);
					try {
						if (typeof element.pause === "function") element.pause();
					} catch {
						/* 节点已被摘除：没什么可停的 */
					}
					try {
						if (typeof element.removeAttribute === "function") element.removeAttribute("src");
					} catch {
						/* 同上 */
					}
					try {
						if (typeof element.load === "function") element.load();
					} catch {
						/* 同上 */
					}
					released.push({ element, src });
				}
			} catch {
				/* 没有 document 的环境：当作没有句柄 */
			}
			return released;
		};
		const restoreAssetMediaHandles = (released) => {
			for (const entry of released || []) {
				try {
					if (entry && entry.element && typeof entry.element.setAttribute === "function" && entry.src) entry.element.setAttribute("src", entry.src);
				} catch {
					/* 节点已经不在了：重渲染会重新建 */
				}
			}
		};
		/* load() 只是同步清掉引用，真正把文件句柄交出去要过一轮渲染帧，所以删除请求必须等一帧再发。
		没有 rAF 的环境退回定时器：等待本身可以是 0，顺序不能变。 */
		const assetWaitOneFrame = () =>
			new Promise((resolve) => {
				try {
					if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
						window.requestAnimationFrame(() => resolve());
						return;
					}
				} catch {
					/* 退回定时器 */
				}
				window.setTimeout(() => resolve(), 0);
			});
		const assetWaitMs = (ms) =>
			new Promise((resolve) => {
				window.setTimeout(() => resolve(), ms);
			});
		/* 需求⑧ A2/A3：失败行的文案。t12 之后被占用的文件服务端会回 503 {ok:false,reason:"file-in-use"}，
		这句要告诉用户该关预览；其余情况把状态码写进文案，别再只有一句没头没尾的「删除失败」。 */
		const assetDeleteFailureNote = (status, reason) => {
			const code = Number(status) || 0;
			if (code === 503 && reason === "file-in-use") return "文件被占用，请关闭预览后重试";
			return `删除失败（HTTP ${code}）`;
		};
		// 错误体里有 reason 就读 reason（t12 的 file-in-use）；读不到就算了，状态码已经在文案里。
		const assetReadReason = async (response) => {
			try {
				const payload = await response.json();
				return payload && typeof payload.reason === "string" ? payload.reason : "";
			} catch {
				return "";
			}
		};
		/* ---- /0.7.0 托盘纯小件 ---- */
		/* ---- 0.7.1 需求⑦ drag-shrink helpers (pure, DOM-free; tests/verify-asset-drag-resize.mjs evals this block) ---- */
		/* 需求⑦ 用户裁决 D3＝「拖动时自动缩图」，托盘上不加 resize 按钮；队长 Q5 裁决＝目标长边先 2048，
		编码后仍超限就依次 1536/1024/768（最多四档，不做「按字节反推尺寸」那种复杂玩法），附件名加
		-preview 后缀（免得跟资产本身混名）。上限一律来自宿主：GET /comfyui/client-config 的 imageLimits
		（服务端读 ctx.get("attachments").imageLimits，与 lib/runtime.js 的 imagePreviewCap 同源）。
		这段里不许出现 20971520 之类的字面量 —— 宿主改口径，我们跟着走，不自己定数。 */
		const DRAG_SHRINK_SIDES = [2048, 1536, 1024, 768];
		const DRAG_SHRINK_QUALITY = 0.85;
		const DRAG_PREVIEW_SUFFIX = "-preview";
		/* blobCache 的两个键：原件键就是 item.path（灯箱、删除链路都按它清），预缩副本键加这个后缀。
		分成两个键而不是覆盖，是为了 ① 预缩失败时原件还在、拖动退回原图；② 删资产时一次清干净。 */
		const DRAG_SHRUNK_SUFFIX = ":shrunk";
		const dragShrunkKey = (path) => `${String(path ?? "")}${DRAG_SHRUNK_SUFFIX}`;
		/* 宿主没下发 imageLimits（或字段非正数）就返回 null：调用方据此完全不走预缩，
		而不是拿一个自己猜的上限去裁用户的图。两条都给了就取更严的那条（与服务端 cap 同判据）。 */
		const dragImageLimitBytes = (limits) => {
			if (!limits || typeof limits !== "object") return null;
			const positive = (key) => {
				const value = Number(limits[key]);
				return Number.isFinite(value) && value > 0 ? value : null;
			};
			const found = [positive("maxImageBytes"), positive("maxMessageImageBytes")].filter((value) => value !== null);
			return found.length === 0 ? null : Math.min(...found);
		};
		const dragNeedsShrink = (size, limits) => {
			const limit = dragImageLimitBytes(limits);
			const bytes = Number(size);
			return limit !== null && Number.isFinite(bytes) && bytes > limit;
		};
		/* 0.7.2（需求⑦ 真机复测）：宿主 composer 的收图闸门有三把，不是只有字节：
		   ① file.size > maxImageBytes            → 「单张图片不能超过 20 MB」
		   ② 解码后 w*h > maxImagePixels          → 「图片分辨率过大，请压缩后重试」
		   ③ 任一边 > maxImageDimension           → 「图片宽高不能超过 8192px」
		   0.7.1 只看了 ①，所以一张 15 MB 但 12000×9000 的 PNG 一路按原图送出，松手后被 ② 拒；
		   而 asset 列表行本来就带 size/width/height（lib/assets.js assetRow），判定不需要额外请求。 */
		const dragImagePixelLimit = (limits) => {
			const value = Number(limits && limits.maxImagePixels);
			return Number.isFinite(value) && value > 0 ? value : null;
		};
		const dragImageDimensionLimit = (limits) => {
			const value = Number(limits && limits.maxImageDimension);
			return Number.isFinite(value) && value > 0 ? value : null;
		};
		/* 返回 "bytes" / "pixels" / "dimension" / ""（空串＝不用预缩）。
		   顺序即宿主闸门的报错顺序：先字节后像素再边长，命中哪一把就按哪一把的文案缩。 */
		const dragItemTooLarge = (item, limits) => {
			const byteLimit = dragImageLimitBytes(limits);
			const bytes = Number(item && item.size);
			if (byteLimit !== null && Number.isFinite(bytes) && bytes > byteLimit) return "bytes";
			const width = Number(item && item.width);
			const height = Number(item && item.height);
			const known = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
			const pixelLimit = dragImagePixelLimit(limits);
			if (pixelLimit !== null && known && width * height > pixelLimit) return "pixels";
			const dimensionLimit = dragImageDimensionLimit(limits);
			if (dimensionLimit !== null && known && (width > dimensionLimit || height > dimensionLimit)) return "dimension";
			return "";
		};
		/* 0.7.4/0.7.5（需求⑦ 第三次真机复测）：宿主按 `imageLimits.mediaTypes.includes(file.type)`
		   给落下来的文件分流——不在表里的**一律当普通文件**，输入框里只剩一枚文件名芯片。
		   0.7.3 之前副本一律编 webp，碰上表里没有 image/webp 的会话就正好落进文件桶。
		   0.7.5：`/comfyui/client-config` 读到的表（全局附件存储）与 composer 真正用的那张表
		   （会话 prompt 端点下发、可能按模型收窄）**不一定相同**——全局表里有 webp 时 0.7.4 仍会编
		   webp，而会话表只要没 webp，副本照样变芯片。所以顺序改成 **jpeg 优先**：JPEG 是所有部署都收的
		   那一种（宿主 IMAGE_MEDIA_TYPES 的四个里它最不会缺席，且体积小），webp（保 alpha）与 png 只作
		   回退——回退仍按宿主给的表过滤，表里没有的那族一次都不编。 */
		const DRAG_ENCODE_PREFERENCE = ["image/jpeg", "image/webp", "image/png"];
		const dragPreviewMimes = (limits) => {
			const listed = limits && Array.isArray(limits.mediaTypes) ? limits.mediaTypes : null;
			if (listed === null) return ["image/jpeg", "image/webp"];
			return DRAG_ENCODE_PREFERENCE.filter((mime) => listed.includes(mime));
		};
		/* 预缩档位也要跟着边长闸门走：宿主说单边 1024，就没必要先编一张 2048 的大图再被拒。 */
		const dragTargetSides = (limits) => {
			const dimensionLimit = dragImageDimensionLimit(limits);
			const seen = [];
			for (const side of DRAG_SHRINK_SIDES) {
				const capped = dimensionLimit === null ? side : Math.min(side, dimensionLimit);
				if (capped > 0 && !seen.includes(capped)) seen.push(capped);
			}
			return seen;
		};
		/* 等比缩放：长边压到 side。原图本来就不比 side 长 ⇒ 像素不动，只换编码
		（一张 2000×2000 的 24 MB PNG 靠重编码就能进闸门，没必要再糊一遍）。 */
		const dragTargetSize = (width, height, side) => {
			const w = Number(width) || 0;
			const h = Number(height) || 0;
			const maxSide = Number(side) || 0;
			if (w <= 0 || h <= 0 || maxSide <= 0) return null;
			const longest = Math.max(w, h);
			if (longest <= maxSide) return { width: w, height: h, scaled: false };
			const ratio = maxSide / longest;
			return {
				width: Math.max(1, Math.round(w * ratio)),
				height: Math.max(1, Math.round(h * ratio)),
				scaled: true,
			};
		};
		/* 附件名：<原名去扩展名>-preview.<按 mime 定的扩展名>（Q5 裁决）。 */
		const dragPreviewName = (name, mime) => {
			const text = typeof name === "string" ? name : "";
			const dot = text.lastIndexOf(".");
			const stem = dot > 0 ? text.slice(0, dot) : text;
			const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : mime === "image/png" ? "png" : "";
			return ext === "" ? `${stem}${DRAG_PREVIEW_SUFFIX}` : `${stem}${DRAG_PREVIEW_SUFFIX}.${ext}`;
		};
		/* 0.7.6：DataTransfer 里那份 File 的 type 必须自己算，**不能信 blob.type**。
		   真机真相：从托盘拖进来的文件在 composer 里成了「待发送文件」芯片，连 <20 MB 的
		   krea2-t2i_00070_.png 也一样；而同一张图从资源管理器拖进去是缩略图 ⇒ 会话收图类型表
		   没问题，问题在这个 File 的 type 上。fetch 回来的 blob 在 dsh-app:// 协议下可以带空
		   type（宿主按 isImageMediaType(file.type) 分桶 ⇒ 空 type 直接进「普通文件」桶 = 芯片）。
		   所以按最终文件名（.png/.jpg/…）反推 MIME，blob.type 只当兜底。 */
		const DRAG_MIME_BY_EXT = {
			png: "image/png",
			jpg: "image/jpeg",
			jpeg: "image/jpeg",
			webp: "image/webp",
			gif: "image/gif",
			bmp: "image/bmp",
			mp4: "video/mp4",
			webm: "video/webm",
			mov: "video/quicktime",
			mkv: "video/x-matroska",
			mp3: "audio/mpeg",
			wav: "audio/wav",
			flac: "audio/flac",
			ogg: "audio/ogg",
			m4a: "audio/mp4",
		};
		const dragMimeOfName = (name) => {
			const text = typeof name === "string" ? name : "";
			const dot = text.lastIndexOf(".");
			if (dot < 0 || dot === text.length - 1) return "";
			const ext = text.slice(dot + 1).toLowerCase();
			return typeof DRAG_MIME_BY_EXT[ext] === "string" ? DRAG_MIME_BY_EXT[ext] : "";
		};
		const dragFileType = (name, blob) => {
			const byName = dragMimeOfName(name);
			if (byName !== "") return byName;
			const declared = blob && typeof blob.type === "string" ? blob.type : "";
			return declared !== "" ? declared : "application/octet-stream";
		};
		const dragMegabytes = (bytes) => {
			const value = Number(bytes);
			return Number.isFinite(value) ? (value / 1048576).toFixed(1) : "?";
		};
		/* 位图释放只此一处（t20 F2）：close 本身可能抛（有些实现会在已释放时抛），
		释放失败绝不能把结果带崩，所以吞掉；但出口必须走到这里。 */
		const dragCloseBitmap = (bitmap) => {
			try {
				if (bitmap && typeof bitmap.close === "function") bitmap.close();
			} catch {
				/* 释放失败不影响结果 */
			}
		};
		/* 失败可见（用户裁决：不许静默）。文案里必须带实际字节与宿主上限的数字，
		否则用户只知道「拖不动」，查不出是超限还是解码坏。 */
		const dragShrinkFailureNote = (size, limit, reason, attempts) => {
			const cap = dragMegabytes(limit);
			if (reason === "decode") return `这张 ${dragMegabytes(size)} MB 的图解不开（可能已损坏），无法预缩；拖过去按原图送出，宿主附件上限 ${cap} MB`;
			if (reason === "no-canvas") return `这个环境没有 canvas，无法预缩这张 ${dragMegabytes(size)} MB 的图；宿主附件上限 ${cap} MB`;
			const last = attempts && attempts.length > 0 ? attempts[attempts.length - 1] : null;
			const tried = last ? `已缩到 ${dragMegabytes(last.bytes)} MB（最长边 ${last.side}）` : "一档都编不出来";
			return `预缩失败：这张 ${dragMegabytes(size)} MB 超过宿主附件上限 ${cap} MB，${tried}；拖过去按原图送出，宿主会拒`;
		};
		/* 0.7.1 t20 F3：解不开不等于坏了。Chromium 的 createImageBitmap 对 GIF 动图这条路不保证解得出
		第一帧（合法文件也会失败），所以动图单独一句中性措辞：只陈述「不做预缩 + 按原图送出 + 上限多少」，
		不推断文件状态。分流只看 blob.type 里的 image/gif（hover 预取来的 blob 的 type 就是服务端给的
		content-type，与扩展名同源）；认不出来的一律走上面那句原话，不放宽其它情形。 */
		const dragLooksGif = (blob) => {
			const type = blob && typeof blob.type === "string" ? blob.type.toLowerCase() : "";
			return type.includes("image/gif");
		};
		const dragGifSkipNote = (size, limit) => `这张 ${dragMegabytes(size)} MB 的 GIF 动图不做预缩（浏览器解不动它，不是文件坏了），拖过去按原图送出，宿主附件上限 ${dragMegabytes(limit)} MB`;
		/* 0.7.1 t20 F2：canvas.toBlob 有「永远不回调」的真实形态（大图 + 内存紧张时 Chromium 会挂在这儿）。
		不回调这条 await 就永挂，外层那次 hover 连位图都释放不了 ⇒ 每 hover 一次漏一块位图。
		所以给一次编码一个上限：超时按「这一档编不出来」resolve(null)，ladder 照常退档 / 换编码族 /
		最终 failed（有提示、原图仍可拖）。timeoutMs 允许调用方注入（测试用它把这一路跑快），
		没注入就是 4s：webp 四档 + jpeg 四档最多八档 ⇒ 真挂死时这条链最坏约 32s 后自己收，
		而面板侧是 void + catch，UI 不会被它卡住。timer 在编码回调时清掉，不留悬钟。 */
		const DRAG_ENCODE_TIMEOUT_MS = 4000;
		/* canvas.toBlob 是回调式的，包成 Promise。type 拿回来是为了识破「这个 Chromium 不支持
		webp 编码」：要来的类型不对就直接退白底 jpeg，不再往下几档浪费 canvas。 */
		const dragEncodeBlob = (canvas, mime, quality, timeoutMs) => {
			const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : DRAG_ENCODE_TIMEOUT_MS;
			let timer = null;
			const encode = new Promise((resolve) => {
				try {
					if (!canvas || typeof canvas.toBlob !== "function") {
						resolve(null);
						return;
					}
					canvas.toBlob((blob) => resolve(blob && blob.size > 0 ? blob : null), mime, quality);
				} catch {
					resolve(null);
				}
			});
			const alarm = new Promise((resolve) => {
				try {
					timer = setTimeout(() => resolve(null), limit);
				} catch {
					resolve(null);
				}
			});
			/* 谁先定谁算：编码先回就正常退/停；钟先到就按「这一档编不出来」交回 null，ladder 照常降级。
			哪一路先定都把那条钟清掉 —— 不留悬钟（浏览器里是白占一个 task，node 求值时还会拖住进程退出）。
			超时后 toBlob 万一又回调了，那条 promise 已经输了，结果不会被偷偷换掉。 */
			return Promise.race([encode, alarm]).then((value) => {
				try {
					if (timer !== null) clearTimeout(timer);
				} catch {
					/* 清不掉也不改变结果 */
				}
				return value;
			});
		};
		const dragEncodeOnce = async (bitmap, host, target, mime, quality, opaque) => {
			let canvas = null;
			try {
				canvas = host.makeCanvas(target.width, target.height);
				if (!canvas) return null;
				const context = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
				if (!context) return null;
				if (opaque) {
					/* jpeg 没有 alpha：先铺白再画，透明区不会变黑块（0.6.x 灯箱那条同款处理）。 */
					context.fillStyle = "#ffffff";
					context.fillRect(0, 0, target.width, target.height);
				}
				context.drawImage(bitmap, 0, 0, target.width, target.height);
				/* 上限跟着宿主走：host 没注入就用 DRAG_ENCODE_TIMEOUT_MS 那个默认值。 */
				const blob = await dragEncodeBlob(canvas, mime, quality, host && host.encodeTimeoutMs);
				if (!blob) return null;
				return { blob, size: Number(blob.size) || 0, type: typeof blob.type === "string" ? blob.type : mime };
			} catch {
				return null;
			}
		};
		/* 预缩主流程。reason 由 dragItemTooLarge 给出（"bytes"/"pixels"/"dimension"），
		   0.7.1 的调用形态（不传）保持只看字节：未超限 ⇒ action:"none"，调用方什么都不做。
		   像素/边长超限时字节可能完全达标，但宿主照样拒收 ⇒ 这条路也要解码缩图。 */
		const shrinkBlobForDrag = async (blob, limits, host, reason) => {
			const limit = dragImageLimitBytes(limits);
			const size = Number(blob && blob.size) || 0;
			const forced = reason === "pixels" || reason === "dimension";
			if (!forced && (limit === null || size <= limit)) return { action: "none", limit, size };
			if (!host || typeof host.createImageBitmap !== "function" || typeof host.makeCanvas !== "function") {
				const note = forced ? `这个环境没有 canvas，无法预缩这张图；宿主的像素/边长闸门会拒收原图` : dragShrinkFailureNote(size, limit, "no-canvas", []);
				return { action: "failed", reason: "no-canvas", limit, size, note };
			}
			let bitmap = null;
			try {
				bitmap = await host.createImageBitmap(blob);
			} catch {
				bitmap = null;
			}
			if (!bitmap || !Number.isFinite(Number(bitmap.width)) || !Number.isFinite(Number(bitmap.height))) {
				/* 解不开或解出坏尺寸：位图要是有就顺手释放（t20 F2：漏一块是一块）。
				0.7.1 t20 F3：动图的措辞单独一句，不推断文件坏了（dragLooksGif 只认 blob.type）。 */
				dragCloseBitmap(bitmap);
				const note = dragLooksGif(blob) ? dragGifSkipNote(size, limit ?? size) : dragShrinkFailureNote(size, limit ?? size, "decode", []);
				return { action: "failed", reason: "decode", limit, size, note };
			}
			const attempts = [];
			/* 0.7.1 t20 F2：解码之后的一切出口（达标 / 换族 / 全部超限 / 中途抛异常 / toBlob 不回调后
			超时退档）都必须释放位图。原先 close 写在两条 ladder 之后，中途抛出或挂住就永远走不到那两行
			⇒ 每 hover 一次漏一块位图。挪进 finally：出口顺序与结果都不变（先定返回值再释放）。 */
			try {
				const pixelLimit = dragImagePixelLimit(limits);
				const dimensionLimit = dragImageDimensionLimit(limits);
				/* 达标判定：字节（若宿主给了）与像素/边长（若宿主给了）必须同时满足。
				   像素类触发时档位已按 dimensionLimit 封顶，所以三档之后基本必过。 */
				const fits = (target, encoded) => {
					if (limit !== null && encoded.size > limit) return false;
					if (pixelLimit !== null && target.width * target.height > pixelLimit) return false;
					if (dimensionLimit !== null && (target.width > dimensionLimit || target.height > dimensionLimit)) return false;
					return true;
				};
				const ladder = async (mime, opaque) => {
					for (const side of dragTargetSides(limits)) {
						const target = dragTargetSize(bitmap.width, bitmap.height, side);
						if (!target) break;
						const encoded = await dragEncodeOnce(bitmap, host, target, mime, DRAG_SHRINK_QUALITY, opaque);
						if (!encoded) return { outcome: null, supported: mime !== "image/webp" };
						if (encoded.type !== mime) {
							/* 要来的不是这个 mime ⇒ 这个环境（或宿主）压根不收这族，四档全跑没意义，换下一族 */
							return { outcome: null, supported: false };
						}
						attempts.push({ side, mime, bytes: encoded.size, width: target.width, height: target.height });
						if (fits(target, encoded)) {
							return { outcome: { action: "shrunk", blob: encoded.blob, mime, side, limit, size, attempts, reason: reason || "bytes" }, supported: true };
						}
					}
					return { outcome: null, supported: true };
				};
				/* 0.7.4/0.7.5：只编宿主 mediaTypes 里有的那几种；表里一个都没有时退回 jpeg→webp 老顺序
				（至少试这两族，编出来再被当文件也是宿主的选择，客户端不猜）。 */
				const mimes = dragPreviewMimes(limits);
				const order = mimes.length > 0 ? mimes : ["image/jpeg", "image/webp"];
				for (const mime of order) {
					const step = await ladder(mime, mime === "image/jpeg");
					if (step.outcome) return step.outcome;
				}
				const last = attempts.length > 0 ? attempts[attempts.length - 1] : null;
				const note = forced
					? `预缩失败：${last ? `已缩到 ${dragMegabytes(last.bytes)} MB（最长边 ${last.side}）` : "一档都编不出来"}，仍不合宿主的像素/边长闸门；拖过去按原图送出，宿主会拒`
					: dragShrinkFailureNote(size, limit, "oversize", attempts);
				return { action: "failed", reason: "oversize", limit, size, attempts, note };
			} finally {
				dragCloseBitmap(bitmap);
			}
		};
		/* ---- /0.7.1 需求⑦ drag-shrink helpers ---- */
		/* ---- /asset-tray helpers ---- */

		/* ---- 0.8.6 t6 缩略副本共用能力上提（用户 m00001 需求⑤ / BUG5） ----
		   T1 实测：服务端那份副本是好的（12/15 张 >20 MB 的原图都有 2.7–2.9 MB 的 scaled=true 副本），
		   坏在客户端 —— blob 缓存、宿主上限那份缓存、POST thumb-build 的队列，三样全锁在 AssetsPanel
		   的闭包里，会话流画廊那一格与托盘灯箱用不到 ⇒ 刚落地的大图查不到副本事实，<img> 回退 31 MB
		   原图，浏览器原生拖把原图交给宿主（image.fileTooLarge）。所以这一节把【能共用的账】提到模块级：
		   ① assetBlobCacheMap —— 原图字节 + 0.7.1 预缩副本的缓存（面板里的 blobCache 只是指向它的 ref 壳）；
		   ② assetDragLimitsBox + readAssetDragImageLimits —— 宿主附件上限只读一次，面板/画廊谁先到货谁读；
		   ③ assetThumbTry + assetThumbBuildRequest —— POST thumb-build 的在飞去重与串行（一次一发，
		      跨显示面也去重：tried 记「试过了」，within 记「服务端判它没超限」）；
		   ④ assetDragGateOf / assetThumbDragNoteOf / assetThumbMissingCopyOf —— 三处显示面（dock 卡片、
		      托盘灯箱、会话流格子）共用的闸门判定与中文说明，判定不散进组件里。
		   AssetsPanel 里同名变量只剩转发的薄壳：0.7.1 / 0.8.0 那几份套件钉死的是面板内的接线形状
		   （blobCache.current.delete(item.path)、"/comfyui/client-config"、void prepareDragShrink(item, blob)），
		   壳保形、语义走这里，不在面板里再养第二份账。 */
		const assetBlobCacheMap = new Map();
		const assetDragLimitsBox = { loaded: false, value: null, promise: null };
		const assetThumbTry = { tried: new Set(), busy: false, within: new Set() };
		const ASSET_THUMB_WITHIN_LIMITS_REASON = "within-limits";
		const ASSET_THUMB_FAILED_NOTE = "缩略副本生成失败：这张原图超过宿主附件上限，直接拖过去会被宿主按大小拒收（要原图请用「另存为」取，或在 ComfyUI 里重跑一张）";
		/* 上限的读法（面板里那段等价接线被两份套件按固定名单 eval，动不了，所以模块级这份是给画廊/托盘用的）：
		   同一个 box ⇒ 全页只打一次 /comfyui/client-config；读不到留 null，不猜一个数兜底。 */
		const readAssetDragImageLimits = (box, route) => {
			if (box === null || typeof box !== "object") return Promise.resolve(null);
			if (box.loaded) return Promise.resolve(box.value);
			if (box.promise) return box.promise;
			box.promise = window
				.fetch(route, { cache: "no-store" })
				.then((response) => (response && response.ok ? response.json() : null))
				.then((payload) => {
					box.value = payload && payload.imageLimits ? payload.imageLimits : null;
					box.loaded = true;
					box.promise = null;
					return box.value;
				})
				.catch(() => {
					// 读失败不记账：下一次再试，别让「宿主刚重启」变成整屏永不预缩、永不对表。
					box.promise = null;
					return null;
				});
			return box.promise;
		};
		const assetThumbBuildRequest = (box, row, onBuilt) => {
			const origin = assetOriginPathOf(row);
			if (!row || row.kind !== "image" || origin === "" || row.scaled === true) return Promise.resolve(null);
			if (box.tried.has(origin) || box.busy) return Promise.resolve(null);
			box.tried.add(origin);
			box.busy = true;
			return window
				.fetch(ASSET_THUMB_BUILD_ROUTE, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(thumbBuildBodyOf(origin)),
				})
				.then((response) => (response && response.ok ? response.json() : null))
				.then((payload) => {
					/* 真拿到副本（新建或 reused）才交给调用方去重读那一屏的事实，让那一格换 thumb-src；
					   400 within-limits（服务端判这张没超限）记进 within ⇒ 闸门放行，按原图拖也没事；
					   502 / 503（builder 没接上、建失败）只留在 tried：一次会话里绝不反复触发 mini-run，
					   闸门改口说「生成失败」那句，用户知道该走「另存为」而不是白等。 */
					if (payload && payload.ok === true) {
						if (typeof onBuilt === "function") onBuilt(payload);
						return payload;
					}
					if (payload && payload.reason === ASSET_THUMB_WITHIN_LIMITS_REASON) box.within.add(origin);
					return payload;
				})
				.catch(() => null)
				.then((payload) => {
					box.busy = false;
					return payload;
				});
		};
		const assetBlobPrefetch = (item, cache, onArrived) => {
			if (item && item.kind === "image" && item.scaled === true) return Promise.resolve(null);
			const cached = cache.get(item.path);
			if (cached) return Promise.resolve(cached);
			if (cache.has(item.path)) return Promise.resolve(null); // 在途，别再打一次
			cache.set(item.path, null);
			return window
				.fetch(assetRawSrcOf(item.path), { cache: "force-cache" })
				.then((response) => (response && response.ok ? response.blob() : Promise.reject(new Error(String(response.status)))))
				.then((blob) => {
					cache.set(item.path, blob);
					/* 原件一到手就交给调用方挂它自己的后处理（面板挂 0.7.1 那条拖动预缩）。
					   try/catch 是刻意的：后处理炸了绝不能顺这条链落到下面那个 .catch —— 那会把原件
					   从缓存里删掉，等于「预缩失败 ⇒ 根本拖不动」（0.7.2 真机复测的那条教训）。 */
					try {
						if (typeof onArrived === "function") onArrived(blob);
					} catch {
						/* 后处理自己兜不住也不影响原件到货这件事 */
					}
					return blob;
				})
				.catch(() => {
					cache.delete(item.path);
					return null;
				});
		};
		/* 会话流那一格的 item 是从 SSE 的路径拼出来的，只有那张事实表能给它字节/宽高。
		   这里把服务端 attachThumbFacts 的键（originBytes/originWidth/originHeight）换成
		   dragItemTooLarge 认的三个名字（size/width/height），拿不到就不写这个字段 ——
		   不写就是「判不了」，由调用方决定保守策略，绝不自己猜一个数。 */
		const assetFactsRowOf = (file, facts, dims) => {
			const row = { path: String(file ?? ""), kind: "image", scaled: false };
			const src = facts && typeof facts === "object" ? facts : null;
			if (src) {
				row.scaled = src.scaled === true;
				if (typeof src.originPath === "string" && src.originPath !== "") row.originPath = src.originPath;
				const size = Number(src.originBytes);
				if (Number.isFinite(size) && size > 0) row.size = size;
				const width = Number(src.originWidth);
				if (Number.isFinite(width) && width > 0) row.width = width;
				const height = Number(src.originHeight);
				if (Number.isFinite(height) && height > 0) row.height = height;
			}
			if (row.width === undefined || row.height === undefined) {
				const d = dims && typeof dims === "object" ? dims : null;
				if (d) {
					const w = Number(d.width);
					const hh = Number(d.height);
					if (row.width === undefined && Number.isFinite(w) && w > 0) row.width = w;
					if (row.height === undefined && Number.isFinite(hh) && hh > 0) row.height = hh;
				}
			}
			return row;
		};
		/* 该不该为这一张去 POST 一次 thumb-build：图片、还没副本、且【判得出超限】或【判不出】。
		   判不出也请求是刻意的：T1 那 15 张里刚落地那一刻字节数常常还没到货，而服务端有自己的闸门，
		   没超限它会回 within-limits（一次很便宜的 400），超限它就直接把副本建出来。
		   反过来「判不出就不建」等于把几十 MB 的原图留在 <img> 上，正是用户报的那次宿主报错。 */
		const assetThumbMissingCopyOf = (row, limits) => {
			if (!row || row.kind !== "image" || row.scaled === true) return false;
			if (limits === null || limits === undefined) return true;
			return dragItemTooLarge(row, limits) !== "";
		};
		/* 一屏（画廊的一格 / 回合尾那一块）里「还需要建副本」的图片清单：按 files 原序返回，
		   已经试过（tried）或服务端已判它没超限（within）的跳过。画廊的 effect 每轮只取第一条去 POST，
		   建好了再补下一张 —— 与 AssetsPanel 那条懒生成同一个节奏，两边共用 assetThumbTry 所以互不重复。 */
		const assetThumbBuildQueueOf = (files, factsOf, limits, box, dimsOf) => {
			const queue = [];
			if (!Array.isArray(files) || !(box && box.tried instanceof Set)) return queue;
			for (const file of files) {
				if (typeof file !== "string" || file === "") continue;
				// 画廊的一格里视频/音频也混在 files 里：副本生成器只管图片，扩展名不是图片就别去按它。
				if (!IMAGE_EXT_RE.test(file)) continue;
				const facts = typeof factsOf === "function" ? factsOf(file) : undefined;
				const dims = typeof dimsOf === "function" ? dimsOf(file) : undefined;
				const row = assetFactsRowOf(file, facts, dims);
				if (!assetThumbMissingCopyOf(row, limits)) continue;
				const origin = assetOriginPathOf(row);
				if (origin === "" || box.tried.has(origin) || box.within.has(origin)) continue;
				queue.push({ file, origin, row });
			}
			return queue;
		};
		/* 0.9.11 复测 [6]（队长裁定 D7/D8）：过大图那句【逐字】文案 —— 用户给的原文，一个字都不改。
		   它渲染在【被拖的那一张】身上（托盘卡片 meta + 灯箱里那一行），不是托盘顶部的通用横幅，
		   也不带任何按钮（路径本来就自动进剪贴板，见 t5 的 assetPathRefDragStartOf）。
		   它只是说明，【不参与闸门】：拦不拦只由下面 assetDragGateOf 那三把尺子决定。 */
		const ASSET_OVERSIZE_NOTE = "图片尺寸过大，拖入对话框输入会被DeepSeek Harness压缩。已将文件路径复制到剪贴板，在对话框中Ctrl+V粘贴使用这张图片";
		/* 0.9.11 复测 [6]（D8）：这一句是【判不出尺寸】那一支的说明。0.7.1 当年裁决「上限读不到就不拦也不猜」，
		   留下的正是复测反馈 [6] 后半段的绕过路：「放任那条提示、再拖一次，原图照样进对话」。
		   现在判不了 = 先拦（measuring），尺寸/上限读回来、或副本到位，闸门自己放行。 */
		const ASSET_DRAG_MEASURING_NOTE = "这一张的尺寸（或宿主那份附件上限）还没读回来，插件先不放原图进这次拖拽：等这一发回来再拖，带走的是合规的那份副本。";
		/* 尺寸闸门要成立，前提是【这一行判得出】：字节那把给了上限就得有 size；像素/边长那两把给了上限就必须有宽高。
		   判不出不是「没超限」，是「不知道有没有超限」—— 0.7.1 把两者混成了一件事（tests/verify-asset-drag-resize.mjs:747
		   钉的是 dragItemTooLarge 的口径，这里不动它，只把「判不出」这条单独认出来）。 */
		const assetDragFactsKnownOf = (item, limits) => {
			if (!item || item.kind !== "image") return false;
			const bytes = Number(item.size);
			const width = Number(item.width);
			const height = Number(item.height);
			if (dragImageLimitBytes(limits) !== null && !Number.isFinite(bytes)) return false;
			const dimsKnown = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
			if ((dragImagePixelLimit(limits) !== null || dragImageDimensionLimit(limits) !== null) && dimsKnown !== true) return false;
			return true;
		};
		/* 托盘 dock 卡片与托盘灯箱那两处 <img> 的闸门（队长 m00031 补的范围）：这两处的行来自资产列表，
		   本身带 scaled/size，所以判定按大小走 —— 有副本放行（拖的就是副本）、未超限放行（0.7.8 起
		   这两处一直是原生拖，不该因为这次修复被关掉）、已知超限且副本还没到位拦下、生成失败拦下并说明。
		   0.9.11 复测 [6]（队长裁定 D8）改掉最后一条：上限读不到以前是「不拦也不猜」= 整段闸门失效，
		   现在按 measuring 拦；缺宽高的行同理（宿主那两把像素/边长的尺子根本还没量到这张）。 */
		const assetDragGateOf = (item, limits, box) => {
			if (!item || item.kind !== "image") return { block: false, note: "" };
			if (assetThumbSrcOf(item) !== null) return { block: false, note: "" };
			const origin = assetOriginPathOf(item);
			if (origin === "") return { block: false, note: "" };
			if (box.tried.has(origin)) {
				if (box.within.has(origin)) return { block: false, note: "" };
				return { block: true, note: ASSET_THUMB_FAILED_NOTE };
			}
			if (limits === null || limits === undefined) return { block: true, note: ASSET_DRAG_MEASURING_NOTE };
			if (assetDragFactsKnownOf(item, limits) !== true) return { block: true, note: ASSET_DRAG_MEASURING_NOTE };
			if (dragItemTooLarge(item, limits) === "") return { block: false, note: "" };
			/* 0.9.11 t5（t3 F1）：这一支【只判断、不发布】。上一版把提示的发布写在这里，而这一支同时被
			   render 路径求值（灯箱的理由行走 assetDragActionGateOf、托盘 tile 与 turn-tail tile 每次渲染都
			   经 assetDragGuardPropsOf 备 dragProps）⇒ 发布 → notify → setState → 再 render → 再发布，
			   每一轮都把 until 续期，7 秒的自动消退永远收不干净。
			   发布只留在事件那一路：assetDragGuardPropsOf 的 onDragStart（用户真的起手拖、这一发被
			   preventDefault 拦下的那一刻）；render 侧只读 assetOversizeNoticeOf。
			   拦截本身与提示无关：提示出没出现、用户理不理，都改变不了 block:true（D8）。 */
			return { block: true, note: ASSET_OVERSIZE_NOTE };
		};
		/* 0.9.11 复测 [6]（D7）：按 path 建键的那份「过大图」提示。模块级盒子（跟 t5 那个引用盒子同一个理由：
		   拖起手的一方与渲染那一方不是同一个组件），但值按 path 存 ⇒ 每一格只读自己那一份，
		   提示就长在那张图下面。到点自己消退（publish 里那一枚 unref 的钟只负责叫醒订阅者重渲染，
		   真正的判过期在 assetOversizeNoticeOf 里按 now 算，不靠钟准不准）。 */
		const ASSET_OVERSIZE_NOTICE_MS = 7000;
		const assetOversizeNoticeBox = { byPath: new Map(), seq: 0, subs: new Set() };
		const assetOversizeNoticeNotify = (box) => {
			const subs = box && box.subs instanceof Set ? Array.from(box.subs) : [];
			for (const fn of subs) {
				try {
					fn();
				} catch (error) {
					console.warn(`dsh-comfyui client: 过大图提示的订阅者抛了（提示本身已写进盒子）—— ${error && error.message ? error.message : error}`);
				}
			}
		};
		const assetOversizeNoticePublish = (box, path, entry, now, ttl) => {
			if (!box || !(box.byPath instanceof Map)) return null;
			const key = typeof path === "string" ? path : "";
			if (key === "") return null;
			const at = Number(now) || 0;
			const ms = Number(ttl) > 0 ? Number(ttl) : ASSET_OVERSIZE_NOTICE_MS;
			const stamped = { ...(entry && typeof entry === "object" ? entry : {}), stamp: at, until: at + ms };
			box.byPath.set(key, stamped);
			box.seq = Number(box.seq || 0) + 1;
			assetOversizeNoticeNotify(box);
			if (typeof setTimeout === "function") {
				const timer = setTimeout(() => {
					box.byPath.delete(key);
					assetOversizeNoticeNotify(box);
				}, ms);
				if (timer && typeof timer.unref === "function") timer.unref();
			}
			return stamped;
		};
		const assetOversizeNoticeOf = (box, path, now) => {
			if (!box || !(box.byPath instanceof Map)) return null;
			const key = typeof path === "string" ? path : "";
			if (key === "") return null;
			const hit = box.byPath.get(key);
			if (!hit) return null;
			if (Number(now) >= Number(hit.until)) {
				box.byPath.delete(key);
				return null;
			}
			return hit;
		};
		const assetOversizeNoticeSubscribe = (box, fn) => {
			if (!box || typeof fn !== "function") return () => {};
			if (!(box.subs instanceof Set)) box.subs = new Set();
			box.subs.add(fn);
			return () => box.subs.delete(fn);
		};
		/* 把上面那道闸门落成一对 <img> 属性（title + onDragStart），四张显示面共用这同一条接线：
		   放行时返回空对象 —— 展开出去连一个多余属性都不加，未超限的图照旧交还给浏览器原生拖。
		   tag 只是 console 那行说明里的标识（默认拿 item.path），不参与判定。
		   这里【不】碰 draggable：0.7.3 那次关掉原生可拖换来的是「图片变文件名芯片」，
		   verify-thumb-display / verify-asset-drag-resize 两份套件从此钉死它不许回来。 */
		const assetDragGuardPropsOf = (item, limits, box, tag) => {
			const gate = assetDragGateOf(item, limits, box);
			if (!gate.block) return {};
			const label = String(tag === undefined || tag === null ? (item && item.path) || "" : tag);
			return {
				title: gate.note,
				onDragStart: (event) => {
					event.preventDefault();
					/* 0.9.11 复测 [6]（D7/D8）：拦下超限那一发的同时，把逐字文案就地挂到这一格（无按钮、约 7s 自动消退）。
					   D8 的硬口径：提示出没出现、用户理不理它，都不改变上面这一发已经被 preventDefault 拦死这一事实 ——
					   「不点知道了再拖一次」这条路以前能绕，现在绕不过去。 */
					if (gate.note === ASSET_OVERSIZE_NOTE) {
						assetOversizeNoticePublish(assetOversizeNoticeBox, assetOriginPathOf(item) || (item && item.path) || "", { verdict: dragItemTooLarge(item, limits), bytes: Number(item && item.size) || 0, width: Number(item && item.width) || 0, height: Number(item && item.height) || 0 }, Date.now(), ASSET_OVERSIZE_NOTICE_MS);
					}
					console.warn(`dsh-comfyui client: 拖拽已拦下 —— ${gate.note}（${label}）`);
				},
			};
		};
		/* 会话流那一格（t5 已把「没副本一律拦下」钉成闸门）只换【措辞】：t5 那句 INLINE_THUMB_PENDING_NOTE
		   对「刚落地、正在排队建副本」是对的；建过一次又失败之后再写「副本未就绪」就不诚实了，
		   这里按 tried/within 改口成 ASSET_THUMB_FAILED_NOTE。判定本身仍是 t5 那枚 inlineTileDragBlockOf。 */
		/* 灯箱（assetLightbox）不自己判该不该拦：它被 tests/verify-gallery-actions.mjs 用固定名单 eval，
		   段内不能出现新的模块级名字。所以调用方用这一枚把两样东西一次备好（dragNote＝显示出来的中文理由，
		   dragProps＝挂在 <img> 上的 onDragStart + title），谁手里有副本事实谁判。不拦时两样都是空。 */
		const assetDragActionGateOf = (item, tag) => {
			const gate = assetDragGateOf(item, assetDragLimitsBox.value, assetThumbTry);
			if (!gate.block) return { dragNote: "", dragProps: {} };
			return { dragNote: gate.note, dragProps: assetDragGuardPropsOf(item, assetDragLimitsBox.value, assetThumbTry, tag) };
		};
		const assetThumbDragNoteOf = (item, box) => {
			if (!item || item.kind !== "image") return "";
			if (assetThumbSrcOf(item) !== null) return "";
			const origin = assetOriginPathOf(item);
			if (origin !== "" && box.tried.has(origin) && !box.within.has(origin)) return ASSET_THUMB_FAILED_NOTE;
			return INLINE_THUMB_PENDING_NOTE;
		};
		/* ---- /0.8.6 t6 缩略副本共用能力上提（BUG5） ---- */

		/* ---- 0.9.11 t5 原图路径引用（A 方案：拖起手备好引用 + 一键复制 + 用户一次粘贴） ----
		   为什么要这一格（用户 m01691 的痛点，归因见 docs/0.9.11-rework-recon.md R6）：宿主 attachment-local
		   把聊天里的图片按自己的像素预算归一化（≈4MP，本机实测 3584×2016 的 PNG 进对话只剩 2730×1536 的 JPEG），
		   所以从资产托盘/画廊拖进对话的那一张【不是原图】，模型拿 comfy_* 的 image 也只能拿到那张缩过的副本路径。
		   最省事的修法是把原图路径写进正在编辑的那条消息，但这条路宿主没开：composer 的文本态由编辑器自持
		   （宿主 bundle 里 [data-composer-input] 那条注释写得很直白：编辑器自己取消 beforeinput 再落文本），
		   全 bundle 扫 insertMention / setComposerDraft / setDraftText / stageDroppedText 均 0 命中，
		   插件唯一能写文本的通道 sendUserMessage 会【新增一轮对话】—— 队长裁定不走（也不许 DOM 硬写宿主编辑器）。
		   所以这一发只做三件事：① dragstart 起手时把【原图】绝对路径按宿主 @ 引用的写法备好，并尝试写进剪贴板；
		   ② 托盘面板长出「待引用」这一行：整条路径可见、带一键复制与粘贴提示；③ 粘贴那一下由用户完成（A 方案的代价，写进回执）。
		   硬边界：不自动发送、不自动调工具、不碰宿主编辑器、不改宿主那个归一化预算、不新增对话轮次。
		   判定与文案全在这几个纯函数里，组件只接线（tests/verify-0.9.11-original-path.mjs 直接驱动它们）。 */
		/* 引用的写法：宿主对「用户点名的路径」认 @ 前缀，含空格的路径要用 @"..." 引起来。
		   这里一律用引号形式 —— 它对有空格的路径是必须的，对没空格的也不会错，省掉一条「什么时候该加引号」的分支。
		   路径里带引号或换行就没法安全引起来：宁可【不生成】引用，也不交出一条会歧义的假引用。 */
		const assetPathReferenceOf = (path) => {
			const value = typeof path === "string" ? path.trim() : "";
			if (value === "") return null;
			if (/["'’“”\r\n\u2028\u2029]/.test(value)) return null;
			return `@"${value}"`;
		};
		/* 只有插件自己服务的那两条地址才认：raw 的 path= 就是原图，thumb-src 的 path= 是服务端配对的 originPath。
		   别的 <img>（OS 里拖进来的图、别的插件的图、扩图卡的预览输出）一条都不认 —— 这就是「普通拖拽不被误加引用」
		   的机制保证，不靠调用方自觉。needle 用不带 host 的段，绝对/相对地址都认。 */
		const ASSET_PATH_REF_RAW_NEEDLE = "comfyui/assets/raw?path=";
		const ASSET_PATH_REF_THUMB_NEEDLE = "comfyui/assets/thumb-src/";
		const assetPathRefOriginFromSrcOf = (src, rawNeedle = ASSET_PATH_REF_RAW_NEEDLE, thumbNeedle = ASSET_PATH_REF_THUMB_NEEDLE) => {
			const value = typeof src === "string" ? src : "";
			if (value === "") return "";
			if (!value.includes(rawNeedle) && !value.includes(thumbNeedle)) return "";
			const at = value.lastIndexOf("?path=");
			if (at < 0) return "";
			const encoded = value.slice(at + 6).split("&")[0];
			if (encoded === "") return "";
			try {
				return decodeURIComponent(encoded);
			} catch {
				return "";
			}
		};
		/* 文案先声明再用：切片求值的夹具只会拿走它要的那几个函数，常量放在函数之前才不会撞 TDZ。 */
		const ASSET_PATH_REF_NOTE_ARMING = "原图路径引用已备好，正在写剪贴板…（这一行不阻塞拖拽）";
		const ASSET_PATH_REF_NOTE_COPIED = "原图路径已复制到剪贴板：在输入框按一次 Ctrl+V，这条 @ 引用就进消息。拖进对话的那张图是宿主归一化过的预览副本，要原图请用下面这条引用；不想让副本混进消息，把它从输入框删掉即可。";
		const ASSET_PATH_REF_NOTE_FAILED = "剪贴板这一发没写进去（浏览器要用户手势或权限）。引用没丢：点下面「复制」再试一次，或直接选中这条路径自己复制。";
		const ASSET_PATH_REF_NOTE_UNSAFE = "这一条的原图路径里带引号或换行，按宿主 @ 引用的写法会有歧义，所以没有生成引用（拖拽本身不受影响）。";
		const ASSET_PATH_REF_NOTE_MISSING = "这一条认不出原图绝对路径，没有生成引用（拖拽本身不受影响）。";
		/* 0.9.11 t7（复测⑥ F9，队长 m01836 + 用户确认）：拖一张【不会被宿主归一化】的图，插件不再顺手写剪贴板。
		   0.9.10 发版前收尾：正常小图（within-limits）连提示行也不发，拖拽完全静默（用户复测的那张 1.7MB 图）。
		   只有「为什么没抄」不是正常结论（阈值/事实读不出）时才发下面这一行说明。 */
		const ASSET_PATH_REF_NOTE_UNKNOWN = "这一发的字节数或像素读数拿不全（或者这台宿主没把归一化阈值交给插件），插件不猜一个阈值，所以没有动剪贴板。需要原图路径时点下面「复制」。";
		/* kind: none = 根本不是插件资产（一行状态都不该写）/ degraded = 是资产但引用交不出去（要可见说明）/ armed = 备好待粘 */
		/* 绝对路径的判点：@ 引用要的是【能直接打开的那一条】，相对路径对工具层没用（comfy_* 的 image 要绝对路径），
		   所以认得出路径但不是绝对的（比如被人改过的 ?path=a.png 这种）也一律降级，不交出一条打不开的引用。 */
		const assetPathRefAbsoluteOf = (value) => {
			const text = typeof value === "string" ? value.trim() : "";
			if (text === "") return false;
			if (/^[a-zA-Z]:[\\/]/.test(text)) return true; // Windows 盘符：D:\… 或 D:/…
			if (text.startsWith("\\\\")) return true; // UNC：\\nas\share\…
			if (text.startsWith("/")) return true; // POSIX 绝对路径
			return false;
		};
		const assetPathRefArmOf = (src) => {
			const path = assetPathRefOriginFromSrcOf(src);
			if (path === "") return { kind: "none", ref: null, path: "", note: "" };
			if (assetPathRefAbsoluteOf(path) !== true) return { kind: "degraded", ref: null, path, note: ASSET_PATH_REF_NOTE_MISSING };
			const ref = assetPathReferenceOf(path);
			if (ref === null) return { kind: "degraded", ref: null, path, note: ASSET_PATH_REF_NOTE_UNSAFE };
			return { kind: "armed", ref, path, note: "" };
		};
		/* 只走异步剪贴板 API：dragstart 里【绝不】碰 DOM（不建临时 textarea、不改选区）——
		   拖动过程中改 DOM 有把这一发拖动整条打断的风险，那正是验收「不破坏原有图片拖拽」要保的东西。
		   写不进去就退回那一行的「复制」按钮（点击那一路有用户手势，DOM 兜底才安全，见 CopyClickOf）。 */
		const assetPathRefCopyOf = async (text, options = {}) => {
			const value = typeof text === "string" ? text : "";
			if (value === "") return { ok: false, reason: "empty" };
			const clip = options.clip !== undefined ? options.clip : typeof navigator === "object" && navigator ? navigator.clipboard : null;
			if (clip && typeof clip.writeText === "function") {
				try {
					await clip.writeText(value);
					return { ok: true, reason: "" };
				} catch (error) {
					return { ok: false, reason: error && typeof error.name === "string" ? error.name : "write-failed" };
				}
			}
			return { ok: false, reason: clip ? "no-writetext" : "no-clipboard" };
		};
		/* 「复制」按钮那一路：异步 API 不行就按宿主自己那份剪贴板助手的写法兜底
		   （临时 readonly textarea + select + document.execCommand("copy")，用完即删）。 */
		const assetPathRefCopyClickOf = async (text, options = {}) => {
			const direct = await assetPathRefCopyOf(text, options);
			if (direct.ok === true) return direct;
			const doc = options.doc !== undefined ? options.doc : typeof document === "undefined" ? null : document;
			if (!doc || typeof doc.createElement !== "function" || typeof doc.execCommand !== "function" || !doc.body) return { ok: false, reason: direct.reason };
			let node = null;
			try {
				node = doc.createElement("textarea");
				node.value = typeof text === "string" ? text : "";
				node.setAttribute("readonly", "readonly");
				node.style.position = "fixed";
				node.style.top = "-1000px";
				node.style.opacity = "0";
				doc.body.appendChild(node);
				node.select();
				if (typeof node.setSelectionRange === "function") node.setSelectionRange(0, node.value.length);
				return doc.execCommand("copy") === true ? { ok: true, reason: "fallback" } : { ok: false, reason: "fallback-failed" };
			} catch {
				return { ok: false, reason: "fallback-threw" };
			} finally {
				if (node && typeof node.remove === "function") node.remove();
			}
		};
		/* 这一枚盒子是模块级的：拖起手的那一方（document 上的监听，挂在激活期）与看到它的那一方
		   （托盘面板 AssetsPanel）是两个组件，组件内 useState 传不过去。订阅就是最朴素的 Set，
		   值留在盒子里，所以托盘还没打开时拖的那一发不会丢：打开面板那一刻读到的是同一份。 */
		const assetPathRefBox = { value: null, seq: 0, subs: new Set() };
		/* 0.9.11 复测 [6]（队长裁定 D7）：这一行不再「挂着不走、要点「知道了」才关」。判过期不靠钟准不准：
		   渲染时按 now 量一次（assetPathRefShownOf），publish 里那枚 unref 的钟只负责叫醒订阅者重渲染。 */
		const ASSET_PATH_REF_ROW_MS = 7000;
		const assetPathRefShownOf = (entry, now, ttl) => {
			if (!entry || typeof entry !== "object") return null;
			const ms = Number(ttl) > 0 ? Number(ttl) : ASSET_PATH_REF_ROW_MS;
			return Number(now) >= (Number(entry.stamp) || 0) + ms ? null : entry;
		};
		/* 看得见的那一句压到一行（D7：「文字过长」）；长说明（含 Ctrl+V 的完整步骤、副本与原图的区别）整句
		   挪进这一行的 title，一个字都没删 —— 用户要的是「看得见的那行短」，不是把解释丢掉。 */
		const ASSET_PATH_REF_ROW_ARMING = "原图路径引用已备好（正在写剪贴板）";
		const ASSET_PATH_REF_ROW_COPIED = "原图路径已复制到剪贴板 · 在输入框按 Ctrl+V";
		const ASSET_PATH_REF_ROW_FAILED = "剪贴板没写进去 · 点「复制」再试";
		const ASSET_PATH_REF_ROW_UNKNOWN = "尺寸/阈值读不出 · 没有写剪贴板 · 需要路径点「复制」";
		const assetPathRefRowTextOf = (entry) => {
			if (!entry || typeof entry !== "object") return "";
			if (entry.kind === "armed") return ASSET_PATH_REF_ROW_ARMING;
			if (entry.kind === "copied") return ASSET_PATH_REF_ROW_COPIED;
			if (entry.kind === "failed") return ASSET_PATH_REF_ROW_FAILED;
			/* kind:"ready" 现在只剩「读不出」：正常小图（within-limits）已经不发布这一行。 */
			if (entry.kind === "ready") return ASSET_PATH_REF_ROW_UNKNOWN;
			return String(entry.note || "");
		};
		const assetPathRefPublish = (box, value, ttl) => {
			box.value = value;
			box.seq = Number(box.seq || 0) + 1;
			const subs = box.subs instanceof Set ? Array.from(box.subs) : [];
			for (const fn of subs) {
				try {
					fn(value);
				} catch (error) {
					console.warn(`dsh-comfyui client: 原图引用的订阅者抛了（引用本身已写进盒子）—— ${error && error.message ? error.message : error}`);
				}
			}
			/* 到点若这一份还没被新的 publish 顶掉（seq 护栏），整行自己关掉 —— 不需要用户点「知道了」。
			   value 为 null（清空）时不再续钟，免得链条自己养自己。 */
			if (value !== null && value !== undefined && typeof setTimeout === "function") {
				const at = Number(box.seq || 0);
				const ms = Number(ttl) > 0 ? Number(ttl) : ASSET_PATH_REF_ROW_MS;
				const timer = setTimeout(() => {
					if (Number(box.seq || 0) === at) assetPathRefPublish(box, null);
				}, ms);
				if (timer && typeof timer.unref === "function") timer.unref();
			}
			return value;
		};
		const assetPathRefSubscribe = (box, fn) => {
			if (!box || typeof fn !== "function") return () => {};
			if (!(box.subs instanceof Set)) box.subs = new Set();
			box.subs.add(fn);
			return () => box.subs.delete(fn);
		};
		const assetPathRefClear = (box) => assetPathRefPublish(box, null);
		/* dragstart 这一发只做「读 + 备 + 抄」：绝不 preventDefault、绝不改 dataTransfer ——
		   浏览器带副本字节这件事跟 0.8.0 起一模一样，一个字都没动。 */
		/* 0.9.11 t7 F9：阈值只从宿主来（GET /comfyui/client-config 新增的 attachmentNormalization，
		   服务端那份读法是 lib/routes/status.js 的 readNormalizationPolicy）。这一枚盒子与
		   assetDragLimitsBox 分家：那张表是【准入】闸门（插件按它拦拖 + 预缩），这张是【归一化】预算
		   （超了就会被宿主重编码，但准入并不拦）。两张表都是宿主下发的数字，客户端一个都不猜。
		   取数走【懒 + 重试】：装载时打一次（见 18k 行那处接线），失败不记账，下一次拖起手再试一次；
		   所以「第一次拖」在阈值还没读回来时按【未知 ⇒ 不抄】处理，绝不拿猜的数对表。 */
		const assetPathRefPolicyBox = { value: null, loaded: false, promise: null };
		const assetPathRefPolicyReadOf = (box, fetchImpl, route) => {
			if (!box || typeof fetchImpl !== "function" || typeof route !== "string" || route === "") return Promise.resolve(box ? box.value : null);
			if (box.loaded === true) return Promise.resolve(box.value);
			if (box.promise) return box.promise;
			box.promise = Promise.resolve()
				.then(() => fetchImpl(route, { cache: "no-store" }))
				.then((response) => (response && response.ok ? response.json() : null))
				.then((payload) => {
					const policy = payload && payload.attachmentNormalization && typeof payload.attachmentNormalization === "object" ? payload.attachmentNormalization : null;
					box.value = policy;
					box.loaded = true;
					box.promise = null;
					return policy;
				})
				.catch(() => {
					// 读失败不记账（与 readDragImageLimits 同一口径）：下一次拖起手再试，别让宿主重启变成永不读数
					box.promise = null;
					return null;
				});
			return box.promise;
		};
		/* 拖起手的那一张到底会不会被宿主压？事实（字节 / 宽高）从卡片那几格自己带的 data-asset-* 读数取
		   （见四处 <img> 接线），阈值只吃下发的两张表。命中任一上限 ⇒ 会被归一化 ⇒ 抄原图路径（救命绳）；
		   准入超限（imageLimits）同样抄，那一发本来就该走引用。事实或阈值读不出 ⇒ 【不抄】：
		   用户复测明确要的是「正常大小的图别动我剪贴板」，宁可让他多点一次「复制」，也不替他猜。
		   为什么不复用模块级 dragItemTooLarge：那枚要的是资产条目（含副本状态），判的是「能不能拖出去」，
		   这里要判的是「拖出去会不会被压」，两件事；且 t5 这一段被夹具按固定名单切片求值，
		   跨段引用会让那份夹具 ReferenceError（0.9.11 t5 起就吃过这条亏，注释写在 7120 行附近）。 */
		const assetPathRefFactsOf = (element) => {
			if (!element || typeof element.getAttribute !== "function") return null;
			const side = (name) => {
				const raw = element.getAttribute(name);
				if (raw === null || raw === undefined || String(raw).trim() === "") return null;
				const value = Number(String(raw).trim());
				return Number.isFinite(value) && value > 0 ? value : null;
			};
			const bytes = side("data-asset-bytes");
			/* 宽高优先吃元素自己的 naturalWidth / naturalHeight —— 因为【被拖走的就是这一张 <img> 正在显示的那份字节】：
			   有副本时它是副本（宿主不会压它），没副本时它就是原图（naturalWidth 正是原图像素）。
			   行里的 data-asset-w / data-asset-h 只作兜底（图还没解码、或这份行是 SSE 拼出来的时候）。
			   字节优先吃 data-asset-bytes：四处 <img> 在渲染时把「这一张真正会被拖走的字节」写在属性上
			   （有副本 = 副本字节，没副本 = 原图字节），不在拖拽时去查表、不新增请求。 */
			const naturalWidth = Number(element.naturalWidth);
			const naturalHeight = Number(element.naturalHeight);
			const width = Number.isFinite(naturalWidth) && naturalWidth > 0 ? naturalWidth : side("data-asset-w");
			const height = Number.isFinite(naturalHeight) && naturalHeight > 0 ? naturalHeight : side("data-asset-h");
			if (bytes === null && width === null && height === null) return null;
			return { bytes, width, height };
		};
		const assetPathRefCopyDecisionOf = (facts, policy, limits) => {
			const num = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
			if (!facts || typeof facts !== "object") return { copy: false, reason: "unknown-facts" };
			const bytes = num(facts.bytes);
			const width = num(facts.width);
			const height = num(facts.height);
			const longSide = width !== null || height !== null ? Math.max(width === null ? 0 : width, height === null ? 0 : height) : null;
			const pixels = width !== null && height !== null ? width * height : null;
			let inconclusive = false;
			const hit = (table, kind, caps) => {
				if (!table || typeof table !== "object") return "";
				const [capBytes, capPixels, capSide] = caps;
				if (capBytes === null && capPixels === null && capSide === null) return "";
				if (capBytes !== null) {
					if (bytes === null) inconclusive = true;
					else if (bytes > capBytes) return `${kind}-bytes`;
				}
				if (capPixels !== null) {
					if (pixels === null) inconclusive = true;
					else if (pixels > capPixels) return `${kind}-pixels`;
				}
				if (capSide !== null) {
					if (longSide === null) inconclusive = true;
					else if (longSide > capSide) return `${kind}-dimension`;
				}
				return "";
			};
			const pol = policy && typeof policy === "object" ? policy : null;
			const lim = limits && typeof limits === "object" ? limits : null;
			/* 准入表里字节那闸有两把（单张 / 整条消息），取更严的一条 —— 与 dragItemTooLarge 同一取法 */
			const byteCaps = [num(lim === null ? null : lim.maxImageBytes), num(lim === null ? null : lim.maxMessageImageBytes)];
			const strictBytes = byteCaps.every((value) => value === null) ? null : Math.min(...byteCaps.filter((value) => value !== null));
			const fromPolicy = hit(pol, "normalization", [num(pol === null ? null : pol.maxBytes), num(pol === null ? null : pol.maxPixels), num(pol === null ? null : pol.maxDimension)]);
			if (fromPolicy !== "") return { copy: true, reason: fromPolicy };
			const fromLimits = hit(lim, "admission", [strictBytes, num(lim === null ? null : lim.maxImagePixels), num(lim === null ? null : lim.maxImageDimension)]);
			if (fromLimits !== "") return { copy: true, reason: fromLimits };
			if (pol === null && lim === null) return { copy: false, reason: "unknown-policy" };
			return { copy: false, reason: inconclusive ? "unknown-facts" : "within-limits" };
		};
		const assetPathRefDragStartOf = (event, box, copyOptions, deps) => {
			const target = event && event.target ? event.target : null;
			const tag = target && typeof target.tagName === "string" ? String(target.tagName).toLowerCase() : "";
			if (tag !== "img") return false; // 视频/音频/文本的拖动一律不管：image 参数要的是图片路径
			const src = typeof target.getAttribute === "function" ? target.getAttribute("src") : typeof target.src === "string" ? target.src : "";
			const armed = assetPathRefArmOf(src);
			if (armed.kind === "none") return false;
			if (armed.kind === "degraded") {
				assetPathRefPublish(box, { kind: "degraded", ref: null, path: armed.path, note: armed.note, copyReason: "unsafe-path", stamp: Date.now() }, ASSET_PATH_REF_ROW_MS);
				return true;
			}
			/* 0.9.11 t7 F9（队长 m01836 的触发语义）：只有「会被宿主归一化」或「准入超限」的两发才备引用 + 抄剪贴板；
			   正常小图（within-limits）不写剪贴板也不发布提示行（清掉上一行后静默返回）；
			   读不出阈值/事实时仍留一个「读不出」的说明行。卡片上那个「复制」按钮照旧在。
			   deps 的形状：{ policy, limits } —— 给值或给 getter 都认（接线处给 getter，因为装载时读到哪张表算哪张，
			   不能让监听器抱着装载那一刻的旧快照）；两份表都读不回来 ⇒ decision 走 unknown-policy ⇒ 【不抄】。 */
			const readDep = (value) => (typeof value === "function" ? value() : value);
			const liveDeps = deps && typeof deps === "object" ? deps : {};
			const policy = readDep(liveDeps.policy);
			const limits = readDep(liveDeps.limits);
			const decision = assetPathRefCopyDecisionOf(assetPathRefFactsOf(target), policy, limits);
			if (decision.copy !== true) {
				if (decision.reason === "within-limits") {
					assetPathRefClear(box);
					return true;
				}
				assetPathRefPublish(box, { kind: "ready", ref: armed.ref, path: armed.path, note: ASSET_PATH_REF_NOTE_UNKNOWN, copyReason: decision.reason, stamp: Date.now() }, ASSET_PATH_REF_ROW_MS);
				return true;
			}
			assetPathRefPublish(box, { kind: "armed", ref: armed.ref, path: armed.path, note: ASSET_PATH_REF_NOTE_ARMING, copyReason: "", stamp: Date.now() }, ASSET_PATH_REF_ROW_MS);
			const task = assetPathRefCopyOf(armed.ref, copyOptions);
			if (task && typeof task.then === "function") {
				task.then((copy) => {
					assetPathRefPublish(box, {
						kind: copy.ok ? "copied" : "failed",
						ref: armed.ref,
						path: armed.path,
						note: copy.ok ? ASSET_PATH_REF_NOTE_COPIED : ASSET_PATH_REF_NOTE_FAILED,
						copyReason: copy.reason,
						stamp: Date.now(),
					}, ASSET_PATH_REF_ROW_MS);
				}).catch((error) => {
					assetPathRefPublish(box, { kind: "failed", ref: armed.ref, path: armed.path, note: ASSET_PATH_REF_NOTE_FAILED, copyReason: error && error.name ? error.name : "threw", stamp: Date.now() }, ASSET_PATH_REF_ROW_MS);
				});
			}
			return true;
		};
		/* 监听挂在 document 的捕获相：托盘卡片、内联画廊、回合尾画廊那三处 <img> 都在不同的组件里，
		   与其去改那三处组件的接线（它们各自被一份夹具按固定注入名单求值，改一处就得改一份夹具），
		   不如在这一处看住 dragstart —— 谁被拖都认得出来，认不出的一律不动。返回 disposer。 */
		const installAssetPathRefDragWatch = (box, doc, copyOptions, deps) => {
			if (!doc || typeof doc.addEventListener !== "function") {
				console.warn("dsh-comfyui client: 这个环境没有 document，原图路径引用的拖起手监听没挂上（面板里的「复制」按钮照旧可用）");
				return () => {};
			}
			/* 阈值那张表在【装载时】就打一次（失败不记账，下一次拖起手补打）：
			   否则第一次拖永远落在「读不出 ⇒ 不抄」上，用户会以为这功能没生效。 */
			const liveDeps = deps && typeof deps === "object" ? deps : {};
			if (liveDeps.policyBox && typeof liveDeps.fetch === "function" && typeof liveDeps.route === "string") void assetPathRefPolicyReadOf(liveDeps.policyBox, liveDeps.fetch, liveDeps.route);
			const onDragStart = (event) => {
				try {
					if (liveDeps.policyBox && liveDeps.policyBox.loaded !== true && typeof liveDeps.fetch === "function" && typeof liveDeps.route === "string") {
						void assetPathRefPolicyReadOf(liveDeps.policyBox, liveDeps.fetch, liveDeps.route);
					}
					assetPathRefDragStartOf(event, box, copyOptions, {
						policy: liveDeps.policyBox ? () => liveDeps.policyBox.value : liveDeps.policy,
						limits: liveDeps.limits,
					});
				} catch (error) {
					console.warn(`dsh-comfyui client: 备原图引用抛了（拖拽本身不受影响）—— ${error && error.message ? error.message : error}`);
				}
			};
			doc.addEventListener("dragstart", onDragStart, true);
			return () => {
				if (typeof doc.removeEventListener === "function") doc.removeEventListener("dragstart", onDragStart, true);
			};
		};
		/* ---- /0.9.11 t5 原图路径引用 ---- */

		/* ---- 0.8.6 t6 设置导出/导入 + GitHub 预设技能（需求③④ 的客户端一侧） ----
		   两处 UI（通用设置卡里那一行、技能抽屉里那一颗按钮）都放得下纯函数：
		   文件名、包校验、报告怎么读、预设不可用怎么分 404/超时/网络，全部在下面这几个函数里判，
		   组件只接线。端点走 t2 那四条：GET/POST settings/export|import、GET/POST skill/preset|import-preset。 */
		const SETTINGS_EXPORT_ROUTE = "/comfyui/settings/export";
		const SETTINGS_IMPORT_ROUTE = "/comfyui/settings/import";
		const SKILL_PRESET_ROUTE = "/comfyui/workflows/skill/preset";
		const SKILL_PRESET_IMPORT_ROUTE = "/comfyui/workflows/skill/import-preset";
		/* 文件名固定 dsh-comfyui-settings-<yyyyMMdd-HHmm>.json：先只留数字，再看够不够 12 位补那个
		   分隔横线（时间戳脏、被手工拼过也不至于出现空格/冒号；空串就保留空串，不拼出 undefined）。 */
		const settingsExportFileNameOf = (stamp) => {
			const digits = String(stamp ?? "").replace(/[^0-9]/g, "");
			const shaped = digits.length === 12 ? `${digits.slice(0, 8)}-${digits.slice(8)}` : digits;
			return `dsh-comfyui-settings-${shaped}.json`;
		};
		const settingsExportStampOf = (date) => {
			const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
			const two = (n) => String(n).padStart(2, "0");
			return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
		};
		const settingsExportJsonOf = (payload) => JSON.stringify(payload || {}, null, 2);
		/* 上传的那份【必须】是这份插件导出的包：plugin/schema 不对就直接本地拒，绝不发给服务端去猜，
		   也不给「改了名的别人的 json」留后门（t2 在服务端同一处也拒一次，两边口径一致）。 */
		const settingsImportRejectionOf = (parsed) => {
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "读出来的不是 JSON 对象，请选本插件「导出设置」生成的 .json";
			if (String(parsed.plugin || "") !== "dsh-comfyui") return "这不是 dsh-comfyui 插件的导出包（文件里没有 plugin:\"dsh-comfyui\"）";
			if (Number(parsed.schema) !== 1) return `导出包 schema=${parsed.schema === undefined ? "缺失" : parsed.schema}，本插件认的是 1`;
			if (parsed.settings === undefined && parsed.skills === undefined) return "导出包里至少要带 settings 或 skills 其中一个字段";
			return "";
		};
		/* 逐项中文报告（验收①要求「设置写入数/跳过数、技能恢复数、失败原因」都能看见）：
		   按 report 里每行的 action 数出来，再带最多 8 条带原因的明细（多了面板会被撑成一屏日志）。
		   服务端那半边的 action 只有这几档：staged→written（真写进去了）、skipped（值等价于清除覆盖，
		   不必单独落盘）、ignored（键被刻意挡住回填，典型是 presetSkillBaseUrl 这类换源基址：lib/settings.js:271
		   的 NON_IMPORTABLE_SETTING_KEYS → lib/routes/settings.js:242 记 {key, action:"ignored", reason}，
		   整包仍 200、其余设置照常写入）、rejected（不合格，整包拒写）。
		   ⇒ ignored 是【正常】结果，不是失败也不能被吞：它单独一档报「未回填·需要在面板里重设」，
		   并把服务端那句 reason 带进明细，用户才知道为什么这一项没跟着回来。
		   0.9.0（t10-F1）：report.workflows 接进同一套账——200 回执报「工作流恢复 N 条」，skipped/rejected
		   的行进明细（绑定降级 entry:"bindings[i]"、只有元数据缺图文件、解包落位失败这三类服务端都会
		   给 reason，t21 的逐条降级不再不可见）；400 拒收回执的「逐项明细」也由 rejected 行撑起来，
		   不再是空列表。恢复条数优先取 written.workflows（服务端权威），没有该键时按 written 行数兜底
		   （旧 json 包回执没有 written.workflows，两者都为 0，等价）。 */
		const settingsReportSummaryOf = (report) => {
			const rows = { settings: [], skills: [], workflows: [] };
			const src = report && typeof report === "object" ? report : null;
			if (src) {
				if (Array.isArray(src.settings)) rows.settings = src.settings;
				if (Array.isArray(src.skills)) rows.skills = src.skills;
				if (Array.isArray(src.workflows)) rows.workflows = src.workflows;
			}
			const count = (list, action) => list.filter((row) => row && row.action === action).length;
			const counts = (list) => ({
				written: count(list, "written"),
				skipped: count(list, "skipped"),
				ignored: count(list, "ignored"),
				rejected: count(list, "rejected"),
			});
			const sc = counts(rows.settings);
			const kc = counts(rows.skills);
			const wc = counts(rows.workflows);
			const srcWritten = src && typeof src.written === "object" && src.written !== null ? src.written : null;
			const wfRestored = srcWritten && Number.isFinite(srcWritten.workflows) ? srcWritten.workflows : wc.written;
			const wfSkipped = wc.skipped + wc.rejected;
			const bits = [`设置已写入 ${sc.written} 项`, `已跳过 ${sc.skipped} 项`, `技能恢复 ${kc.written} 份`, `工作流恢复 ${wfRestored} 条`];
			if (wfSkipped > 0) bits.push(`工作流跳过 ${wfSkipped} 条`);
			if (sc.ignored > 0) bits.push(`未回填·需在面板重设 ${sc.ignored} 项`);
			if (sc.rejected + kc.rejected + wc.rejected > 0) bits.push(`不合格 ${sc.rejected + kc.rejected + wc.rejected} 项`);
			const details = [];
			for (const row of rows.settings) {
				if (!row || typeof row.reason !== "string" || row.reason === "") continue;
				if (row.action === "ignored") details.push(`设置 ${row.key}：未回填·需在面板重设 —— ${row.reason}`);
				else if (row.action === "skipped") details.push(`设置 ${row.key}：已跳过 —— ${row.reason}`);
				else if (row.action === "rejected") details.push(`设置 ${row.key}：不合格 —— ${row.reason}`);
			}
			for (const row of rows.skills) {
				if (row && row.action === "rejected" && typeof row.reason === "string" && row.reason !== "") details.push(`技能 ${row.path}：不合格 —— ${row.reason}`);
			}
			for (const row of rows.workflows) {
				if (!row || typeof row !== "object") continue;
				const label = typeof row.name === "string" && row.name !== "" ? row.name : typeof row.entry === "string" && row.entry !== "" ? row.entry : "未具名工作流";
				// 绑定降级这类行带 entry（如 "bindings[2]"）⇒ 把它亮出来，用户才知道是哪一处绑定被降级
				const where = typeof row.entry === "string" && row.entry !== "" && row.entry !== label ? `（${row.entry}）` : "";
				if (row.action === "rejected" && typeof row.reason === "string" && row.reason !== "") details.push(`工作流 ${label}${where}：不合格 —— ${row.reason}`);
				else if (row.action === "skipped" && typeof row.reason === "string" && row.reason !== "") details.push(`工作流 ${label}${where}：已跳过 —— ${row.reason}`);
			}
			return { text: bits.join("，"), details: details.slice(0, 8), allDetails: details };
		};
		const settingsImportConfirmTextOf = (parsed) => {
			const skillCount = parsed && Array.isArray(parsed.skills) ? parsed.skills.length : 0;
			return `导入这份设置包？它会把随包的 ${skillCount} 份技能正文【覆盖】本机同名文件（skills/ 下同 path 直接替换），设置按键写回。想留本机版本请先「导出设置」。`;
		};
		const PRESET_BUTTON_TEXT_OF = (family) => `从 GitHub 下载预设技能（${family}）`;
		/* 服务端把上游失败的原因写成中文（fetchPresetFile，lib/routes/workflows.js:412-503）：
		   404 那句带「HTTP 404」、超时那句带「超时」、闸门拒绝带「预设源被拒」、超字节带「超过」、
		   blank 家族短路带「未识别」（lib/routes/workflows.js:237，联网之前就判定了）。
		   分诊顺序按「最具体 → 最笼统」：先把「根本没联网/本来就没有」这三档挑出来，剩下的才是
		   真·连不上。否则 blank 家族那句会被说成「预设源连不上」，用户会去查网络 —— 方向错了。 */
		const presetUnavailableNoteOf = (reason) => {
			const text = String(reason ?? "");
			if (text.includes("404")) return "GitHub 上没有这个家族的预设技能（上游回 404）";
			if (text.includes("未识别")) return "识别不出这个条目的模型家族：预设镜像本来就不发布这一族，不会去联网（可手动选技能文件）";
			if (text.includes("被拒")) return `预设源被主机闸门拒绝：${text}（内网/回环预设源需先加进 DSH_COMFYUI_PRESET_ALLOW_HOSTS）`;
			if (text.includes("超时")) return "拉取预设技能超时：稍后再点一次，或在通用设置里换一个预设源地址";
			if (text.includes("超过")) return "预设技能文件超过技能文件上限：未下载，请改用手工上传精简版";
			if (text !== "") return `预设源连不上：${text}`;
			return "预设源连不上：检查网络，或在通用设置里换一个预设源地址";
		};
		/* 导入成功之后要把「通用设置」那一屏重读一遍。ComfySettings 自己那条读取 effect 的依赖是
		   钉死的（panel_zh_order_fixture_test.cjs 按调用顺序喂假 hook，切片里一个字都不能动），
		   所以这里用一条模块级广播把「刚导入过」这件事递出去，由 ComfySettings 在切片之外订阅。
		   监听器炸了不能影响别的监听器，也不能把导入本身变成未捕获 rejection。 */
		const settingsImportedListeners = new Set();
		const subscribeSettingsImported = (listener) => {
			if (typeof listener !== "function") return () => undefined;
			settingsImportedListeners.add(listener);
			return () => settingsImportedListeners.delete(listener);
		};
		const announceSettingsImported = () => {
			for (const listener of [...settingsImportedListeners]) {
				try {
					listener();
				} catch {
					/* 某个订阅方自己炸了不影响导入这件事，也不留未捕获 rejection */
				}
			}
		};
		/* 导入之后重读那一屏要用的字段映射，口径照抄 ComfySettings 首屏那条读取：galleryPosition 认
		   stored 里存过的那个值（effective 那条的缺省还是旧口径），其余按 effective，payload 缺字段
		   就一个都不写。首屏那段落在 panel_zh_order_fixture_test.cjs 的切片里、逐字不能动，
		   所以这份映射单独放模块级，只服务「导入后重读」这一条路径。 */
		const hostSettingsFieldsOf = (payload) => {
			const fields = {};
			if (!payload || typeof payload !== "object") return fields;
			const effective = payload.effective && typeof payload.effective === "object" ? payload.effective : null;
			if (!effective) return fields;
			const stored = payload.stored && typeof payload.stored === "object" ? payload.stored : null;
			fields.baseUrl = (stored && stored.baseUrl) || "";
			fields.effectiveBaseUrl = effective.baseUrl || "";
			fields.position = effective.progressPosition || "below";
			if (stored && (stored.galleryPosition === "dialog" || stored.galleryPosition === "strip")) fields.galleryPosition = stored.galleryPosition;
			for (const key of ["saveCopies", "imageMp", "imageMultiple", "editMp", "editMultiple", "videoMp", "videoMultiple", "videoDuration", "upscaleMp"]) {
				if (effective[key] !== undefined) fields[key] = effective[key];
			}
			const counts = {};
			for (const kindKey of ["image", "edit", "outpaint", "tts"]) {
				if (effective[`${kindKey}Count`] !== undefined) counts[kindKey] = effective[`${kindKey}Count`];
			}
			if (Object.keys(counts).length > 0) fields.counts = counts;
			if (payload.source !== undefined) fields.source = payload.source || "";
			return fields;
		};
		/* 隐藏的 <input type=file> 选出来的设置包要读成文本。抽屉里另有一份同款的 readTextAs（它挂在
		   组件作用域，且被 verify-drawer-skill 的切片钉着位置），所以这里另起一枚模块级的，
		   不去把那份搬来搬去。 */
		const readTextFileAs = (file) =>
			new Promise((resolve, reject) => {
				const reader = new window.FileReader();
				reader.onload = () => resolve(String(reader.result === undefined || reader.result === null ? "" : reader.result));
				reader.onerror = () => reject(new Error("文件读不出来"));
				reader.readAsText(file);
			});
		/* 下载用的 Blob + <a download>，与「另存为」那条同一套路子（showSaveFilePicker 优先，
		   拿不到就退 anchor）。设置包是小 JSON，退 anchor 完全够。 */
		const downloadTextAs = (text, fileName) => {
			const blob = new window.Blob([String(text ?? "")], { type: "application/json" });
			const link = document.createElement("a");
			link.href = URL.createObjectURL(blob);
			link.download = String(fileName ?? "settings.json");
			link.rel = "noopener";
			document.body.appendChild(link);
			link.click();
			link.remove();
			window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
		};
		/* 0.9.0 需求③：导出改成压缩包后，响应体是二进制 zip（t4 的 lib/export-package.js 在服务端
		拼 Buffer），不能再走 response.json() / 文本 Blob —— 用 arrayBuffer 收，Content-Type
		按服务端给的实际值落 Blob（application/zip）。 */
		const downloadBytesAs = (bytes, fileName, mime) => {
			const blob = new window.Blob([bytes], { type: String(mime || "application/zip") });
			const link = document.createElement("a");
			link.href = URL.createObjectURL(blob);
			link.download = String(fileName ?? "dsh-comfyui-export.zip");
			link.rel = "noopener";
			document.body.appendChild(link);
			link.click();
			link.remove();
			window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
		};
		/* 0.9.0 需求③：导入要同时吃旧单 json 与新 zip。zip 按字节读（服务端 t4 靠包体前 4 字节
		PK magic 分流，客户端这边把整个文件原样发过去即可），json 沿用 FileReader 文本路。 */
		const readFileBytesAs = (file) =>
			new Promise((resolve, reject) => {
				const reader = new window.FileReader();
				reader.onload = () => resolve(reader.result instanceof ArrayBuffer ? new Uint8Array(reader.result) : new Uint8Array(0));
				reader.onerror = () => reject(new Error("文件读不出来"));
				reader.readAsArrayBuffer(file);
			});
		/* 0.9.0 需求③：从 Content-Disposition 里取服务端起的包名（attachment; filename="dsh-comfyui-export-<yyyyMMdd>-<HHmm>.zip"）。
		RFC 5987 filename*=UTF-8''… 优先；拿不到回退 filename="…"；再拿不到就按同一格式本地拼一个
		（ stamps 与服务端同款 yyyyMMdd-HHmm 本地时区）。 */
		const settingsZipFileNameOf = (disposition) => {
			const head = String(disposition || "");
			const utf8Match = head.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
			if (utf8Match) {
				try {
					const name = decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ""));
					if (name !== "") return name;
				} catch {
					/* 编码坏了就走下面的普通 filename */
				}
			}
			const plainMatch = head.match(/filename\s*=\s*"?([^";]+)"?/i);
			if (plainMatch && plainMatch[1].trim() !== "") return plainMatch[1].trim();
			const pad2 = (value) => String(value).padStart(2, "0");
			const now = new Date();
			const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
			return `dsh-comfyui-export-${stamp}.zip`;
		};
		/* 0.9.0 需求③：zip 导入的确认文案。zip 里没有 manifest 之外的可读 settings 文本，
		没法像旧 json 那样点名技能份数 —— 就按包的形态讲清楚要覆盖什么（工作流按名字整条重建）。 */
		const settingsZipImportConfirmText = () =>
			"导入这份压缩包会覆盖本机设置、按名字重建同名工作流（整条覆盖），并覆盖 skills/ 下的同名技能文件。要继续吗？";
		/* 0.9.0 需求③：zip 字节原样 POST（服务端靠前 4 字节 PK magic 分流，不看 content-type；
		成功/失败语义与旧 json 一致：先全量校验零写入 → report 逐项 → 部分成功）。 */
		const postZipImportStatus = async (bytes) => {
			const response = await window.fetch(SETTINGS_IMPORT_ROUTE, {
				method: "POST",
				headers: { "content-type": "application/zip" },
				body: bytes,
			});
			const data = await response.json().catch(() => null);
			return { status: response.status, ok: response.ok, data };
		};
		const skillPresetCacheKeyOf = (kind, family) => `${String(kind || "")}::${String(family || "")}`;
		/* 同一 kind+family 的探测结果在模块级缓存一次（验收④「同一抽屉重复打开不重复打网络」）；
		   404 只缓存这一份 kind::family，绝不缓存「全部」（没有通配预设，不能一棍子打死其它条目）。 */
		const skillPresetCache = new Map();
		const skillPresetProbeCached = (kind, family) => skillPresetCache.get(skillPresetCacheKeyOf(kind, family));
		const skillPresetProbeStore = (kind, family, value) => {
			skillPresetCache.set(skillPresetCacheKeyOf(kind, family), value);
			return value;
		};
		/* 通用设置卡里那一行（0.8.6 需求③ 的客户端一侧；0.9.0 需求③ 升级为压缩包）：
		   导出＝GET /comfyui/settings/export?format=zip → 服务端打一个 zip（settings json +
		   workflows/<名字>.json 全量 API + skills/* 技能文件）→ 按响应头文件名落盘；
		   导入＝同一个入口吃两种包：新 zip（前 4 字节 PK magic → 字节原样 POST，校验在服务端），
		   旧单 json（本地先验包 → window.confirm 说清「会覆盖技能文件」→ POST）→ 读 report 讲结果。
		   失败永远只写在这一行下面：面板其它部分照常能用，本机设置也不会被改一半
		   （服务端那一侧同理：有任何不合格项就整包不写，report 照样回）。 */
		function SettingsIoRow() {
			const { useState, useRef } = React;
			const [ioStatus, setIoStatus] = useState(""); // ""|exporting|importing
			const [ioReport, setIoReport] = useState(null); // {text, details[]}
			const [ioError, setIoError] = useState("");
			const ioFileRef = useRef(null);
			const exportSettings = () => {
				setIoStatus("exporting");
				setIoError("");
				setIoReport(null);
				void window
					.fetch(`${SETTINGS_EXPORT_ROUTE}?format=zip`, { cache: "no-store" })
					.then((response) => {
						if (!(response && response.ok)) return Promise.reject(new Error(`HTTP ${response ? response.status : 0}`));
						return response.arrayBuffer().then((bytes) => ({ bytes, response }));
					})
					.then(({ bytes, response }) => {
						// 服务端给的 Content-Disposition 带全名（dsh-comfyui-export-<yyyyMMdd>-<HHmm>.zip）；
						// 拿不到就按同一格式本地拼，绝不让浏览器落成随机名。
						const headerOf = (name) => (response.headers && typeof response.headers.get === "function" ? String(response.headers.get(name) || "") : "");
						const disposition = headerOf("content-disposition");
						const fileName = settingsZipFileNameOf(disposition);
						downloadBytesAs(bytes, fileName, "application/zip");
						// t10-F2：条目数/跳过数是服务端算的（x-dsh-export-entries 总带，形如 "12/4096"；
						// x-dsh-export-skipped 只在真有落不进包的文件时才带）。有头说头里的事实，没头不吹「全部」。
						const entries = headerOf("x-dsh-export-entries");
						const skipped = headerOf("x-dsh-export-skipped");
						let note = "内含设置与技能文件；工作流按包内条目带走";
						if (entries !== "") note += `，包内条目 ${entries}`;
						if (skipped !== "" && skipped !== "0") note += `，${skipped} 个文件没打进包（明细见导出日志）`;
						setIoReport({ text: `已导出压缩包 ${fileName}：${note}，导入面板可直接还原。`, details: [] });
						setIoStatus("");
					})
					.catch((error) => {
						setIoError(`导出失败：${error && error.message ? error.message : "未知错误"}`);
						setIoStatus("");
					});
			};
			const importSettings = (file) => {
				if (!file) return;
				setIoStatus("importing");
				setIoError("");
				setIoReport(null);
				void readFileBytesAs(file)
					.then((bytes) => {
						const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05) && (bytes[3] === 0x04 || bytes[3] === 0x06);
						if (!isZip) {
							const text = new TextDecoder("utf-8").decode(bytes);
							return { zip: false, parsed: JSON.parse(text) };
						}
						// zip 的合法性（manifest / 工作流 / 技能路径）由服务端 t4 全量校验，客户端不重复解包
						return { zip: true, bytes };
					})
					.then((bundle) => {
						// 不是本插件的旧 json 包：本地就拒，一字节都不发（zip 的校验在服务端）
						const rejection = bundle.zip ? "" : settingsImportRejectionOf(bundle.parsed);
						if (rejection !== "") {
							setIoError(`不能导入：${rejection}`);
							setIoStatus("");
							return null;
						}
						// 会覆盖技能文件 ⇒ 先让用户看见要覆盖什么（队长给的口径：导入要先确认）
						const confirmText = bundle.zip ? settingsZipImportConfirmText() : settingsImportConfirmTextOf(bundle.parsed);
						if (!window.confirm(confirmText)) {
							setIoReport({ text: "已取消：本机设置与技能文件都没动。", details: [] });
							setIoStatus("");
							return null;
						}
						const request = bundle.zip ? postZipImportStatus(bundle.bytes) : jsonPostStatus(SETTINGS_IMPORT_ROUTE, bundle.parsed);
						return request.then((response) => {
							const summary = settingsReportSummaryOf(response.data && response.data.report);
							if (response.ok) {
								setIoReport({ text: `导入完成：${summary.text}。`, details: summary.details });
								// 导入改的是服务端那份 settings.json ⇒ 这一屏的值要重读一遍才对得上
								announceSettingsImported();
							} else {
								setIoError(String((response.data && response.data.error) || `导入失败（HTTP ${response.status}）`));
								setIoReport({ text: "逐项明细（不合格的那些一项都没写入）：", details: summary.details });
							}
							setIoStatus("");
							return null;
						});
					})
					.catch((error) => {
						setIoError(error instanceof SyntaxError ? "这个文件不是合法 JSON：请把「导出设置」生成的那份原样选回来" : `导入失败：${error && error.message ? error.message : "未知错误"}`);
						setIoStatus("");
					});
			};
			return h(
				"fieldset",
				{ style: { border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", padding: "8px 12px", display: "flex", flexDirection: "column", gap: "6px" } },
				h("legend", { style: { ...labelStyle, paddingInline: "4px" } }, "导出 / 导入设置"),
				h(
					"div",
					{ style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
					h("button", { type: "button", disabled: ioStatus !== "", title: "把本机设置、包内工作流（API 格式）与技能文件打成一个压缩包下载下来（备份 / 换机器）", onClick: () => exportSettings(), style: { ...buttonStyle, fontSize: "12px", padding: "3px 10px" } }, ioStatus === "exporting" ? "导出中…" : "导出设置"),
					h("button", { type: "button", disabled: ioStatus !== "", title: "选本插件导出的压缩包或旧版单 JSON：先给你看会覆盖什么，确认之后才落盘", onClick: () => { if (ioFileRef.current && typeof ioFileRef.current.click === "function") ioFileRef.current.click(); }, style: { ...buttonStyle, fontSize: "12px", padding: "3px 10px" } }, ioStatus === "importing" ? "导入中…" : "导入设置"),
					h("span", { style: labelStyle }, "导出为压缩包（设置 + 包内工作流 + 技能文件）；导入同一入口兼容压缩包与旧版单 JSON，会覆盖本机 skills/ 下的同名文件。"),
				),
				// 隐藏的文件选择器只挂在这一行里：选完按字节读（PK magic 分流 zip / json），本地验 json 包 → 确认 → POST
				h("input", { ref: ioFileRef, type: "file", accept: ".zip,.json,application/zip,application/json", style: { display: "none" }, onChange: (event) => { const picked = event.target.files && event.target.files[0]; event.target.value = ""; if (!picked) return; importSettings(picked); } }),
				ioError !== ""
					? h("span", { style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, ioError)
					: null,
				ioReport
					? h(
							"div",
							{ style: { display: "flex", flexDirection: "column", gap: "2px" } },
							h("span", { style: { ...labelStyle, color: ioError !== "" ? "var(--dsw-alias-state-error-primary)" : labelStyle.color } }, ioReport.text),
							...ioReport.details.map((line, index) => h("span", { key: `io-detail-${index}`, style: { ...labelStyle, color: "var(--dsw-alias-label-secondary)" } }, line)),
						)
					: null,
			);
		}
		/* ---- /0.8.6 t6 设置导出/导入 + GitHub 预设技能 ---- */

		function AssetsPanel({ sessionId, sendUser }) {
			const { useEffect, useState, useCallback } = React;
			// (6) 只在首次挂载解析一次，后续 state 就是当前参数。
			const [bootPrefs] = useState(readAssetPrefs);
			/* 0.9.0 需求④：开始页入口打开资产页时宿主可能还没建会话（sessionId 为空/非字符串）。
			此时「当前会话」档没有意义（GET /comfyui/assets scope=session 缺 sessionId 会被服务端
			400 拒掉，docs/0.9.0-recon.md A4），所以本次强制 scope="all" 并把「当前会话」页签锁成
			不可选；强制档不写回 ASSET_PREFS/localStorage，拿到 sessionId 后（面板随新会话重挂）
			恢复既有默认与 localStorage 覆盖行为。 */
			const sessionLocked = typeof sessionId !== "string" || sessionId.trim() === "";
			const [scope, setScope] = useState(sessionLocked ? "all" : bootPrefs.scope);
			const effectiveScope = sessionLocked ? "all" : scope;
			const [cardSize, setCardSize] = useState(bootPrefs.cardSize);
			const [ratioIdx, setRatioIdx] = useState(bootPrefs.ratioIdx);
			const [items, setItems] = useState([]);
			const [status, setStatus] = useState("loading");
			const [error, setError] = useState("");
			/* 0.7.0 需求⑧ A3：删除/保存这类操作失败要有一条显眼的行，跟「列表读不出来」那行分开
			（两条挤在同一行里就会互相盖掉）。它渲染在滚动层之外，看得见不依赖用户滚到某处。 */
			const [actionError, setActionError] = useState("");
			/* 0.9.11 t5：拖起手备好的「原图路径引用」在这里只是模块级盒子的本地镜像（判定与文案都在
			   上面那段纯函数里）。订阅挂挂载期、卸载退订；盒子留值，所以托盘还没打开时拖的那一发不会丢，
			   打开面板这一刻读到的是同一份。 */
			const [pathRef, setPathRef] = useState(() => assetPathRefBox.value);
			useEffect(() => {
				setPathRef(assetPathRefBox.value);
				return assetPathRefSubscribe(assetPathRefBox, setPathRef);
			}, []);
			/* 0.9.11 复测 [6]（D7）：「图片尺寸过大」那句逐字文案按 path 存在模块级盒子里，
			   这里只是叫醒重渲染（判定与拦截在 assetDragGateOf / assetDragGuardPropsOf 那一侧）。
			   卡片 meta 与灯箱那行各自读自己那一份 ⇒ 提示长在【被拖那一张】身上，约 7s 自己消退。 */
			const [, setOversizeTick] = useState(0);
			useEffect(() => assetOversizeNoticeSubscribe(assetOversizeNoticeBox, () => setOversizeTick((current) => current + 1)), []);
			const [open, setOpen] = useState(null);
			const [busy, setBusy] = useState("");
			const [durations, setDurations] = useState({});
			const [dims, setDims] = useState({}); // (7) path → {w,h}，视频从 metadata 回填
			/* 0.7.0 需求⑧ A4：哪些文件的媒体读不进来（raw 404 / 文件已被删）→ 卡片与灯箱一律换成
			assetMediaFallback 的图标占位块，不再露碎图标和黑块。 */
			const [brokenMedia, setBrokenMedia] = useState({});
			const markMediaBroken = (path) => () => setBrokenMedia((current) => (current[path] === true ? current : { ...current, [path]: true }));
			const [kindFilter, setKindFilter] = useState(bootPrefs.kindFilter);
			// (0.4.0 需求 8) 自动刷新要记三本账：轮询状态机（lastTickAt/owed/inFlight）、
			// 列表镜像（判断哪些卡片是新增的，避免每次刷新都闪高亮）、新卡片高亮表。
			/* 0.7.0 需求⑦ A1：panelRef 现在挂在内层滚动层上（0.4.x 挂在面板根、只能去祖先里找滚动器），
			刷新前后就在这层读写 scrollTop。 */
			const pollRef = React.useRef({ lastTickAt: 0, owed: false, inFlight: false });
			const itemsRef = React.useRef([]);
			const timersRef = React.useRef([]);
			const panelRef = React.useRef(null);
			const [highlight, setHighlight] = useState(() => /* @__PURE__ */ new Set());
			// (0.4.0 需求 9) × 的显隐只能写在 CSS 里（:hover / :focus-within / @media），
			// 所以面板挂载时注一次样式，按 id 幂等；注不进去就退化成 × 常显。
			useEffect(() => {
				ensureAssetCardCss();
			}, []);
			// (6) 参数一变就写回；storage 不可用时忽略，记忆失效不等于面板坏掉。
			// 0.9.0 需求④：无会话锁档期间（sessionLocked）不写回——强制 scope=all 是本次兜底，
			// 不能变成用户的记忆偏好。
			useEffect(() => {
				if (sessionLocked) return;
				try {
					window.localStorage.setItem(ASSET_PREFS_KEY, JSON.stringify({ scope, cardSize, ratioIdx, kindFilter }));
				} catch {
					/* SSR / 隐私模式 / 配额满：静默跳过 */
				}
			}, [sessionLocked, scope, cardSize, ratioIdx, kindFilter]);
			/* 0.8.6 t6：这份 blob 缓存上提到模块级（assetBlobCacheMap），面板这边只留一个指过去的外壳 ——
			   会话流画廊与托盘灯箱要用同一个缓存（预取过的字节不该在两个显示面各取一次）。
			   外壳上的 .current 仍然是那张 Map，所以 0.7.1/0.7.2 钉在面板里的读写口径一字未动。 */
			const blobCache = React.useRef(assetBlobCacheMap);
			/* 0.7.1 需求⑦（用户裁决 D3＝拖动时自动缩图，托盘不加按钮）在这里挂三样东西：
			- dragLimitsRef：宿主附件上限，来自 GET /comfyui/client-config 的 imageLimits（服务端
			  readImageLimits 从 ctx.get("attachments").imageLimits 取，与 lib/runtime.js 的 imagePreviewCap
			  同源）。读不到就留 null ⇒ 完全不预缩：客户端不自己猜 20 MiB，也不自己定任何一个数。
			- shrinkNotes：path → 一行失败提示，卡片 meta 与灯箱头部各读它一次（不新增按钮）。
			- 预缩副本与原件在 blobCache 里是两个键（原件键=item.path，副本键=dragShrunkKey，
			  见上面 drag-shrink helpers 段里的 DRAG_SHRUNK_SUFFIX 注释）。 */
			/* 0.8.6 t6：上限盒上提成 assetDragLimitsBox，面板这里仍旧是一个指过去的 ref 壳 ——
			   托盘先到货就先读一次，会话流画廊后用同一份（谁都不该为同一件事再打一次 /comfyui/client-config）。 */
			const dragLimitsRef = React.useRef(assetDragLimitsBox);
			const [shrinkNotes, setShrinkNotes] = useState({});
			/* 0.8.0 §4.11（t1 §5 R4）：懒生成的在途记录。只有「已超限但没有副本」那一行才需要按一次
			   POST /comfyui/assets/thumb-build —— GET thumb-src 里服务端【绝不】生成（一次 mini-run ≈3.75 s，
			   会把托盘渲染卡死）。tried 记住试过的原图 path（失败也算试过）⇒ 一次会话里绝不反复触发 mini-run；
			   busy 保证客户端这边也串行，服务端另有自己的 inflight 队列，两边都不会并发写同一个 thumb/ 目录。
			   0.7.8 那条剪贴板按钮通路（按钮 + 它那份 path→中性提示的状态与三句文案）整条撤掉：显示与
			   拖拽现在都走服务端那份副本，剪贴板绕行不再需要（验收⑤）。 */
			/* 0.8.0 §4.11 的在飞记录现在归 assetThumbTry（模块级）：tried/busy 的语义一字未改，
			   只是跨显示面共用 —— 托盘已经为某张原图发过 POST，会话流那一格就不该再发第二次。 */
			const thumbTryRef = React.useRef(assetThumbTry);
			const requestThumbBuild = (row) =>
				assetThumbBuildRequest(thumbTryRef.current, row, () => load());
			const setShrinkNote = (path, note) => {
				setShrinkNotes((current) => {
					const key = String(path ?? "");
					if (note === "") {
						if (!(key in current)) return current;
						const next = { ...current };
						delete next[key];
						return next;
					}
					if (current[key] === note) return current;
					return { ...current, [key]: note };
				});
			};
			/* 0.8.6 t6：上限的取数与缓存（loaded / value / promise 那三件套）上提成
			   readAssetDragImageLimits(box, route) —— 面板与画廊共用【同一个】assetDragLimitsBox，
			   所以整页只会真打一次 /comfyui/client-config；路由仍由面板显式传（地址不散进模块级常量，
			   0.7.1 那条「客户端不许自己猜 20 MiB」的口径照旧：读不到就留 null ⇒ 完全不预缩、也不拦拖）。 */
			/* 上限的唯一来源是服务端下发的 imageLimits：只读一次、失败不记账（下一次 hover 再试），读不到就留 null
			⇒ 预缩整条跳过，绝不拿自定的数字去对表（0.7.1 契约①，也是当年 20 MiB 硬编翻车的反面教材）。
			0.8.6 t6：账本本体已搬到模块级 assetDragLimitsBox（画廊/托盘共用【一次】请求），但【取数这段接线】
			原样留在面板里 —— tests/verify-asset-drag-resize.mjs 与 tests/verify-client-config.mjs 都按固定名单
			eval 这一段再接线，段内出现模块级新名字会让那两份套件 ReferenceError。一句话：账是同一本，取数的手各留一只。 */
			const readDragImageLimits = () => {
				const box = dragLimitsRef.current;
				if (box.loaded) return Promise.resolve(box.value);
				if (box.promise) return box.promise;
				box.promise = window
					.fetch("/comfyui/client-config", { cache: "no-store" })
					.then((response) => (response && response.ok ? response.json() : null))
					.then((payload) => {
						box.value = payload && payload.imageLimits ? payload.imageLimits : null;
						box.loaded = true;
						box.promise = null;
						return box.value;
					})
					.catch(() => {
						// 读失败不记账：下一次再试，别让「宿主刚重启」变成整屏永不预缩、永不对表
						box.promise = null;
						return null;
					});
				return box.promise;
			};
			const prepareDragShrink = (item, blob) => {
				/* hover 预取到货的当场就把副本备好：dragstart 里只能同步 items.add，
				在那儿等 canvas 是一次无效操作。未超限件在 shrinkBlobForDrag 第一行就返回 none，
				既不 decode 也不建画布 ⇒ 对正常卡片这条链是零成本。
				0.7.1 t20 F1：这条链只对图片成立，所以 kind 判断放在取配置之前。宿主那个上限来自
				attachments.imageLimits，它约束的是「单张图」；托盘里的 video/audio 常态就比它大，
				拿 createImageBitmap 去解 mp4/mp3 必然失败，然后在卡片上弹一行「图解不开（可能已损坏）」
				——那是假告警，用户的文件没坏，也没有任何预缩可做。非 image 一律直接返回：
				不取配置、不 decode、不建画布、不写提示（startDrag 里那条 pending 提示同样只对图片写）。
				0.8.0：scaled===true 的行也不再预缩 —— 服务端已经出了显示副本，卡片与灯箱显示的是它、
				从 <img> 拖出去携带的也是它，这条本地 canvas 链对那张图既用不上、也不该再解一次 20 MB 的图。
				兜底只留给【没有副本又超限】的行（生成失败 / 宿主不收 image/png ⇒ J4 回退原图）。 */
				if (!item || item.kind !== "image" || item.scaled === true) return Promise.resolve(null);
				return readDragImageLimits()
					.then((limits) =>
						shrinkBlobForDrag(
							blob,
							limits,
							{
								createImageBitmap: typeof window.createImageBitmap === "function" ? (source) => window.createImageBitmap(source) : null,
								makeCanvas: (width, height) => {
									const canvas = document.createElement("canvas");
									canvas.width = width;
									canvas.height = height;
									return canvas;
								},
							},
							/* 0.7.2：宿主的三把闸门（字节/像素/边长）哪一把被踩，交给 shrinkBlobForDrag 决定怎么缩 */
							dragItemTooLarge(item, limits),
						),
					)
					.then((outcome) => {
						if (outcome.action === "shrunk") {
							blobCache.current.set(dragShrunkKey(item.path), outcome.blob);
							setShrinkNote(item.path, "");
							return;
						}
						if (outcome.action === "failed") {
							/* 失败不静默：提示里带实际 MB 与宿主上限的数字；副本键删掉，
							原件仍在缓存 ⇒ 拖动能送出原图，由宿主给它的拒收文案。 */
							blobCache.current.delete(dragShrunkKey(item.path));
							setShrinkNote(item.path, String(outcome.note || ""));
						}
					})
					.catch(() => {
						/* 这条链的异常绝不能顺链回溢到 prefetchBlob 末尾那个 .catch ——
						那会把原件从缓存里删掉，等于「预缩失败就根本拖不动」。这里就地吞掉。 */
					});
			};
			/* 0.8.0 验收⑤：0.7.8 那条「把预缩副本放进剪贴板、让用户在输入框 Ctrl+V」的按钮通路
			   （按钮本体 + 它那份 path→中性提示的状态 + 三句文案）整条删除。那条路是给「超限大图拖不进
			   宿主」这个症状兜的底；现在服务端在交付时就出了显示副本，卡片与灯箱显示的是副本、从 <img>
			   原生拖出去的也是副本，剪贴板绕行没有存在理由。没副本又超限的行仍留着 0.7.1 的拖动预缩兜底
			   （prepareDragShrink / shrinkNotes），那条不在本次删除范围。 */
			// 顶栏自适应：富余宽度够就把灯箱大小滑块并到筛选组右侧同一行
			const wrapRef = React.useRef(null);
			const [roomy, setRoomy] = useState(true);
			useEffect(() => {
				const node = wrapRef.current;
				if (!node) return undefined;
				const measure = () => setRoomy(assetRoomy(node.clientWidth)); // (0.4.0 需求 10b) 阈值 480，见 ASSET_ROOMY_PX
				measure();
				const observer = new ResizeObserver(measure);
				observer.observe(node);
				return () => observer.disconnect();
			}, []);

			// Dragging an asset into the composer must look like a normal file
			// drop (equivalent to @-attaching it). DataTransfer only accepts
			// values synchronously inside dragstart, so the bytes are fetched
			// ahead of time on pointer hover and replayed as a File there.
			/* 0.7.2：返回值改成 Promise —— 后台预缩队列（pumpEagerShrink）要串行等「原件到货」再缩，
			   而 hover 那条路依旧 fire-and-forget。已经到货/在途时按老口径立刻返回 null。 */
			/* 0.8.6 t6：取字节这一步上提成 assetBlobPrefetch(item, cache, onArrived)，缓存那张 Map 现在是
			   模块级的 assetBlobCacheMap（面板的 blobCache 只是指过去的外壳）⇒ 同一份原图字节在托盘预取过，
			   会话流那一格就不再打第二次。守卫口径一字未改：有服务端副本的图片根本不取原图（0.8.0），
			   在途占位、force-cache、raw 失败清占位都在。onArrived 挂的还是 0.7.1 那条拖动预缩。
			   最后那道 .catch 与 assetBlobPrefetch 里那道是同一件事的两层保险：内层保证任何调用方都不会
			   把在途占位留在缓存里，外层是 0.8.0 钉在面板里的收尾形状（delete 幂等，多跑一次没有副作用）。 */
			const prefetchBlob = (item) =>
				assetBlobPrefetch(item, blobCache.current, (blob) => {
					void prepareDragShrink(item, blob);
				}).catch(() => {
					blobCache.current.delete(item.path);
					return null;
				});

			/* 0.7.2（需求⑦ 真机复测：松手后仍报「单张图片不能超过 20 MB」）：预缩不能再只靠 hover。
			   hover 到 dragstart 之间往往不够一次 createImageBitmap + canvas 编码，于是原图进了
			   DataTransfer、被宿主拒收。现在列表一到手，就把「已知超限」（字节/像素/边长任一）的图片
			   排进后台队列串行预缩：一次只解一张，拖的时候副本通常已经在 blobCache 里。
			   队列只放还没被拖走/未缩好的项，缩过就不再重排（成功会写 dragShrunkKey）。 */
			const eagerShrinkRef = React.useRef({ running: false, queue: [], queued: new Set() });
			const pumpEagerShrink = () => {
				const box = eagerShrinkRef.current;
				if (box.running) return;
				const item = box.queue.shift();
				if (item === undefined) return;
				box.queued.delete(item.path);
				box.running = true;
				const finish = () => {
					box.running = false;
					if (box.queue.length > 0) setTimeout(pumpEagerShrink, 0);
				};
				const ready = blobCache.current.get(item.path) ? Promise.resolve(blobCache.current.get(item.path)) : prefetchBlob(item);
				ready
					.then((blob) => (blob ? prepareDragShrink(item, blob) : null))
					.catch(() => undefined)
					.then(finish, finish);
			};

			const startDrag = (event, item) => {
				/* 0.7.8 回退（用户裁决：「先回退不要破坏资产托盘拖拽的行为」）。
				   0.7.3 起我们关掉 <img> 原生可拖、改成自己合成一个 File 塞进 DataTransfer；结果托盘里的
				   图片——不分大小——落进输入框都只剩一枚文件名芯片。0.7.7 的取证把这条路钉死：我们构造的
				   File 的 name/type/size 完全正确（/comfyui/client-report 里 `image/png`、1,115,095 B），
				   宿主仍按普通文件收 ⇒ 差异在「合成 File」与「真实文件」的落点处理上，而那一层在插件侧
				   不可观测、也改不动。所以图片一律交还浏览器原生拖拽（真实文件带 path/type），合成文件
				   这条路只留给视频/音频（它们本来就该落成普通文件）。
				   0.8.0 验收⑥：图片的拖动源只剩卡片内部那张 <img>（卡片外层对图片不再声明 draggable），
				   而那张 <img> 的 src 就是服务端显示副本 ⇒ 原生拖动带的天然是副本字节，这里对图片仍直接
				   return，什么都不塞。留白处拖不出东西是刻意的：以前外层 draggable 会让从卡片空白处按下
				   也发起一次拖动，拿到的是一份没有字节的空拖动。 */
				if (item.kind === "image") return;
				const blob = blobCache.current.get(item.path);
				if (!blob) {
					prefetchBlob(item);
					event.preventDefault();
					return;
				}
				/* 0.7.1 需求⑦：预缩副本在 hover 阶段就备好了（prepareDragShrink），这里只查缓存、
				不 await。0.7.8 起图片不再走这条合成路线（见上），所以下面只对视频/音频成立 ——
				它们没有「预缩」这回事，shrunk 永远是空，原样落成普通文件即可。 */
				const shrunk = blobCache.current.get(dragShrunkKey(item.path));
				const payload = shrunk || blob;
				const fileName = shrunk ? dragPreviewName(item.name, shrunk.type) : item.name;
				/* 0.7.1 t20 F1：上面那条拦截提示只对图片写。宿主那几把闸门是「单张图」的，
				视频/音频超过它是常态而且没有预缩可做 ⇒ 给它们弹「这张 X MB 的图还没预缩好」是假告警。 */
				try {
					const file = new File([payload], fileName, { type: dragFileType(fileName, payload) });
					event.dataTransfer.items.add(file);
					event.dataTransfer.effectAllowed = "copy";
					/* 0.7.7 真机诊断：把这次真正塞进 DataTransfer 的那份 File 记到服务端环形表里
					   （GET /comfyui/client-report 读回）。宿主按 File.type 分桶，synthetic File 的
					   type 在浏览器侧与宿主侧未必一致，读 bundle 猜不出来。 */
					reportClient({
						kind: "drag",
						version: CLIENT_DIAG_VERSION,
						name: file.name,
						type: file.type,
						size: file.size,
						note: `item=${item.kind} shrunk=${shrunk ? "yes" : "no"} path=${item.name}`,
					});
				} catch {
					event.preventDefault();
				}
			};

			const load = useCallback(() => {
				setStatus("loading");
				setError("");
				// 0.7.0 需求⑧ A3：重读列表就是把托盘的状态重新对一遍，操作失败那行随之清掉（下次失败再写）。
				setActionError("");
				// 0.9.0 需求④：无会话时发 scope=all（sessionLocked 已保证 effectiveScope==="all"），
				// 不再拿空 sessionId 撞服务端 400。
				window
					.fetch(assetQuery(effectiveScope, sessionId), { cache: "no-store" })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
					.then((payload) => {
						setItems(Array.isArray(payload && payload.items) ? payload.items : []);
						setStatus("ready");
					})
					.catch((err) => {
						setStatus("error");
						setError(String((err && err.message) || err));
					});
			}, [effectiveScope, sessionId]);

			useEffect(() => {
				load();
			}, [load]);

			// (0.4.0 需求 8) items 的镜像：silentRefresh 要拿旧列表跟新列表比，才能只给
			// 真正新增的卡片描高亮，而不是每次刷新都闪一遍。
			useEffect(() => {
				itemsRef.current = items;
			}, [items]);

			/* 0.7.2（需求⑦ 真机复测）：把「已知超限的图片」排进后台预缩队列。
			   判据用列表行自带的 size/width/height（lib/assets.js assetRow），不需要额外请求；
			   宿主上限还没读回来就等它回来再排。已经缩好的（dragShrunkKey 在缓存里）跳过，
			   队列里已有的也不重复入队。
			   0.8.0：scaled===true 的行不入队 —— 服务端副本已经在位，显示与拖拽都走它，
			   本地再画一份是白干（这条链现在只兜「超限且没能生成副本」那一小撮，见下面的懒生成）。 */
			useEffect(() => {
				if (status !== "ready") return undefined;
				let cancelled = false;
				readDragImageLimits()
					.then((limits) => {
						if (cancelled || !limits) return;
						const box = eagerShrinkRef.current;
						for (const row of items) {
							if (!row || row.kind !== "image") continue;
							if (row.scaled === true) continue;
							if (!dragItemTooLarge(row, limits)) continue;
							if (blobCache.current.get(dragShrunkKey(row.path))) continue;
							if (box.queued.has(row.path)) continue;
							box.queued.add(row.path);
							box.queue.push(row);
						}
						pumpEagerShrink();
					})
					.catch(() => undefined);
				return () => {
					cancelled = true;
				};
			}, [items, status]);

			/* 0.8.0 §4.11（t1 §5 R4）：列表里「超限但没有副本」的图片行 → 按一次懒生成。
			   上限判据同上用行自带的 size/width/height，绝不在客户端自己写死 20 MiB。
			   串行由 requestThumbBuild 里的 busy 保证（服务端另有 inflight 队列）；每轮 items 只发一条，
			   生成成功会 load() ⇒ 这个 effect 再跑一轮，下一张接着补。失败的行已记 tried，不再重试，
			   它退回原图显示 + 0.7.1 的拖动预缩兜底（J4）。 */
			useEffect(() => {
				if (status !== "ready") return undefined;
				let cancelled = false;
				readDragImageLimits()
					.then((limits) => {
						if (cancelled || !limits) return;
						for (const row of items) {
							if (!row || row.kind !== "image" || row.scaled === true) continue;
							if (!dragItemTooLarge(row, limits)) continue;
							void requestThumbBuild(row);
							return;
						}
					})
					.catch(() => undefined);
				return () => {
					cancelled = true;
				};
			}, [items, status]);

			/* 0.7.0 需求⑧ A5：列表刷新后 open 指着的那条资产已经不在了（这一边删的、或别的标签删的），
			灯箱就自动关掉 —— 停在一条 404 的死物上只会让用户再撞一次错误。open 本来是 null 时这个函数
			什么都不做，所以 setOpen(null) 这条路不会报错。 */
			const closeLightboxIfMissing = () => {
				if (open && !items.some((row) => row && row.path === open.path)) setOpen(null);
			};
			useEffect(closeLightboxIfMissing, [items, open]);

			// (0.4.0 需求 8) 新出现的卡片高亮 ASSET_HIGHLIGHT_MS 后自动摘掉；
			// 定时器全记在 timersRef 里，卸载时一律清掉。
			const markHighlight = useCallback((paths) => {
				if (!paths || paths.length === 0) return;
				setHighlight((current) => {
					const next = new Set(current);
					for (const path of paths) next.add(path);
					return next;
				});
				const timer = window.setTimeout(() => {
					setHighlight((current) => {
						const next = new Set(current);
						for (const path of paths) next.delete(path);
						return next;
					});
					timersRef.current = timersRef.current.filter((id) => id !== timer);
				}, ASSET_HIGHLIGHT_MS);
				timersRef.current.push(timer);
			}, []);

			// (0.4.0 需求 8) 后台刷新：不闪「读取中…」、失败不清列表（留着旧的，欠一轮
			// 下次补），刷新前后把可滚动祖先的 scrollTop 原样写回，免得用户看着列表跳顶。
			const silentRefresh = useCallback(() => {
				const poll = pollRef.current;
				if (poll.inFlight) {
					poll.owed = true;
					return;
				}
				poll.inFlight = true;
				window
					.fetch(assetQuery(effectiveScope, sessionId), { cache: "no-store" })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
					.then((payload) => {
						const list = Array.isArray(payload && payload.items) ? payload.items : [];
						const added = newAssetPaths(itemsRef.current, list);
						// 0.7.0 需求⑦ A1：滚动层就是 panelRef 自己（老写法只往上找祖先，会写错对象）。
						const scroller = findScrollSelfOrParent(panelRef.current);
						const scrollTop = scroller ? scroller.scrollTop : window.scrollY;
						itemsRef.current = list;
						setItems(list);
						if (scroller) scroller.scrollTop = scrollTop;
						else window.scrollTo(0, scrollTop);
						markHighlight(added);
					})
					.catch(() => {
						pollRef.current.owed = true;
					})
					.finally(() => {
						pollRef.current.inFlight = false;
					});
			}, [effectiveScope, sessionId, markHighlight]);

			// (0.4.0 需求 8) 托盘开着就自己刷：「当前会话」页签的主路是订阅 t4 的 live store
			// （/comfyui/progress 的产物计数一涨就刷，绝不再开一条 SSE），慢对账只当兜底；
			// 「全部资产」页签收不到别的会话的事件，恒按 ASSET_POLL_MS(4s) 轮 —— 两种节奏
			// 由 assetPollIntervalMs 按 scope 决定。document.hidden 期间一律不发，回前台补一次。
			useEffect(() => {
				let unsubscribeLive = null;
				let lastLiveCount = -1; // 首帧快照只记基线，不刷
				try {
					unsubscribeLive = subscribeLive((snapshot) => {
						const count = liveArtifactCount(snapshot && snapshot.artifacts);
						if (lastLiveCount >= 0 && count > lastLiveCount) silentRefresh();
						lastLiveCount = count;
					}, sessionId);
				} catch {
					unsubscribeLive = null;
				}
				const ticker = window.setInterval(() => {
					// (0.4.0 需求 8 / 收口 t6 的 R8) 兜底节奏按页签定，不能只看 SSE 通不通：
					// 全部资产态恒 4s（本会话的产物事件带不来别的会话/标签写盘的文件，
					// 慢对账会让新文件最坏等 16s）；当前会话态 SSE 通着按 ASSET_RECONCILE_MS
					// 慢慢对账，链一断立刻改回 4s。
					const interval = assetPollIntervalMs(scope, liveFeedAlive(), ASSET_POLL_MS, ASSET_RECONCILE_MS);
					const decision = assetPollDecision(pollRef.current, Date.now(), isDocumentHidden(), interval);
					pollRef.current = decision.next;
					if (decision.action === "refresh") silentRefresh();
				}, ASSET_TICK_MS);
				const onVisibility = () => {
					if (!isDocumentHidden()) pollRef.current.owed = true;
				};
				try {
					document.addEventListener("visibilitychange", onVisibility);
				} catch {
					/* 没有 document 的环境：只靠定时器兜底 */
				}
				return () => {
					if (typeof unsubscribeLive === "function") unsubscribeLive();
					window.clearInterval(ticker);
					try {
						document.removeEventListener("visibilitychange", onVisibility);
					} catch {
						/* 同上 */
					}
					for (const timer of timersRef.current) window.clearTimeout(timer);
					timersRef.current = [];
					pollRef.current = { lastTickAt: 0, owed: false, inFlight: false };
				};
			}, [silentRefresh, scope, sessionId]);

			const noteDuration = (path, media) => {
				const seconds = media && media.duration;
				if (!Number.isFinite(seconds)) return;
				setDurations((current) => (current[path] === seconds ? current : { ...current, [path]: seconds }));
			};

			// (7) 后端对视频没有头部探测，分辨率就从已加载的 metadata 里补。
			const noteVideoDims = (path, media) => {
				const w = media && media.videoWidth;
				const height = media && media.videoHeight;
				if (!Number.isFinite(w) || !Number.isFinite(height) || w <= 0 || height <= 0) return;
				setDims((current) => {
					const prev = current[path];
					if (prev && prev.w === w && prev.h === height) return current;
					return { ...current, [path]: { w, h: height } };
				});
			};

			/* 0.7.0 需求⑧（A2/A3）：用户 m00347 的现场是「确认框弹出来了、我也点了确认，但灯箱还开着、
			文件还在」。真因不是 confirm 被吞（它在这个宿主里工作正常），而是灯箱/卡片/聊天画廊里那些
			<video preload=\"metadata\"> 还持有文件句柄，服务端 rmSync 抛 EPERM → 500，而客户端只把失败写成
			一行不起眼的小字。所以确认后按这个顺序走，**顺序不能换**：
			① 先释放句柄：关灯箱 + 停掉整个文档里指向这个文件的 video/audio，然后等一帧；
			② 再发删除请求；
			③ 成功：立刻把这一行从列表里摘掉（乐观移除，不空等一次往返），再 load() 复核；
			④ 失败：面板顶部显眼错误行（带 HTTP 状态码），约 150ms 后自动重试一次，仍失败才定错，
			   并把刚才清掉的媒体 src 填回去（文件还在，预览得能继续看）。
			window.confirm 保留：宿主里它是能用的原生模态，重写一套确认 UI 不在本任务范围。 */
			const remove = async (item) => {
				if (!window.confirm(`永久删除 ${item.name}？此操作不可撤销。`)) return;
				if (busy === item.path) return; // 这一行已经在删了：别并发
				setBusy(item.path);
				setActionError("");
				// ① 释放句柄（先关灯箱，免得 <video> 还挂在 DOM 上抓着文件）
				setOpen(null);
				const released = releaseAssetMediaHandles(item.path);
				await assetWaitOneFrame();
				const postDelete = () =>
					window.fetch("/comfyui/assets/delete", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ path: item.path }),
					});
				try {
					// ② 删除（t12 之前服务端只会 500，所以这一侧先自己重试一次兜住文件锁）
					let response = await postDelete();
					if (!response.ok) {
						setActionError(assetDeleteFailureNote(response.status, await assetReadReason(response)));
						await assetWaitMs(ASSET_DELETE_RETRY_MS);
						response = await postDelete();
					}
					if (!response.ok) {
						// ④ 两次都没删掉：错误行留在面板顶部，预览恢复原样
						setActionError(assetDeleteFailureNote(response.status, await assetReadReason(response)));
						restoreAssetMediaHandles(released);
						setBusy("");
						return;
					}
					// ③ 成功：乐观移除 + 清掉这条路径的缓存与坏图标记，再拉一次列表确认
					setItems((current) => current.filter((row) => row.path !== item.path));
					itemsRef.current = itemsRef.current.filter((row) => row.path !== item.path);
					blobCache.current.delete(item.path);
					/* 0.7.1 需求⑦：预缩副本与失败提示都按 path 记账，删资产时一并清掉，
					否则同名文件重新出现在列表里会带出上一份的提示文字/副本。 */
					blobCache.current.delete(dragShrunkKey(item.path));
					setShrinkNote(item.path, "");
					setBrokenMedia((current) => {
						if (!(item.path in current)) return current;
						const next = { ...current };
						delete next[item.path];
						return next;
					});
					setOpen(null);
					setBusy("");
					load();
				} catch (err) {
					setActionError(`删除失败（请求发不出去：${String((err && err.message) || err)}）`);
					restoreAssetMediaHandles(released);
					setBusy("");
				}
			};

			const saveToSession = (item) => {
				setBusy(item.path);
				window
					.fetch("/comfyui/assets/save", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ path: item.path, sessionId: sessionId || "" }),
					})
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
					.then(() => {
						setBusy("");
						setOpen(null);
						load();
					})
					.catch(() => {
						setBusy("");
						setError("保存失败");
					});
			};

			const saveAs = async (item) => {
				setBusy(item.path);
				setError("");
				try {
					/* 0.8.0 验收③：「另存为…」导出的必须是原图，不是显示副本 ⇒ 取 assetOriginPathOf(item)
					   那条 raw 地址（服务端 attachThumbFacts 给的 originPath 配对；没有副本时它就是 item.path
					   自己，于是这一条与 0.7.8 逐字等价）。这里绝不能用 assetDisplaySrcOf：那等于让用户存下一张
					   2048px 的 PNG 冒充原图。也绝不从副本文件名剥后缀去「还原」原图名（撞名回退叫 a.jpg.png）。
					   文件名沿用资产行的 name：行只会是原图行（walkAssetFiles 把副本目录剪掉了，副本不成行）。 */
					const response = await window.fetch(assetRawSrcOf(assetOriginPathOf(item) || item.path), { cache: "no-store" });
					if (!response.ok) throw new Error(String(response.status));
					const blob = await response.blob();
					const picker = window.showSaveFilePicker;
					if (typeof picker === "function") {
						try {
							const handle = await picker.call(window, { suggestedName: item.name });
							const writable = await handle.createWritable();
							await writable.write(blob);
							await writable.close();
							setBusy("");
							return;
						} catch (pickerError) {
							if (pickerError && pickerError.name === "AbortError") {
								setBusy("");
								return;
							}
						}
					}
					const link = document.createElement("a");
					link.href = URL.createObjectURL(blob);
					link.download = item.name;
					link.rel = "noopener";
					document.body.appendChild(link);
					link.click();
					link.remove();
					setTimeout(() => URL.revokeObjectURL(link.href), 10000);
					setBusy("");
				} catch {
					setBusy("");
					setError("另存为失败");
				}
			};

			const ratio = ASSET_RATIOS[ratioIdx] || "1:1";
			const visible = kindFilter === "all" ? items : items.filter((item) => item.kind === kindFilter);
			const gridStyle = {
				display: "grid",
				gridTemplateColumns: assetGridTemplate(cardSize), // (0.4.0 需求 10a) 定宽轨道：每一档都换个排布
				gap: "10px",
				alignItems: "start",
			};
			const cardStyle = {
				border: "1px solid var(--dsw-alias-border-l1)",
				borderRadius: "8px",
				overflow: "hidden",
				background: "var(--dsw-alias-bg-layer-1)",
				cursor: "pointer",
				display: "flex",
				flexDirection: "column",
			};
			const previewStyle = {
				width: "100%",
				aspectRatio: ratioCss(ratio),
				objectFit: "contain",
				background: "var(--dsw-alias-bg-layer-2)",
				display: "block",
			};
			const cardMetaStyle = { display: "flex", flexDirection: "column", gap: "2px", padding: "6px 8px", fontSize: "11px", color: "var(--dsw-alias-label-secondary)", minWidth: 0 };
			const cardNameStyle = { color: "var(--dsw-alias-label-primary)", fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
			const chipStyle = { alignSelf: "flex-start", padding: "0 6px", borderRadius: "999px", fontSize: "10px", border: "1px solid var(--dsw-alias-border-l1)" };
			/* (8) 操作从灯箱搬到卡片上：预览区右上角红 × 删除，meta 区下一行小按钮
			保存/另存。红 × 压在深浅不一的图片/视频帧上，所以用固定的危险色
			（主题变量里的错误色是文案色，压在画面上不够醒目）。
			(0.4.0 需求 9) 这里只留几何：底色、文字色、透明度一律交给注入的 CSS 类
			dsh-comfyui-asset-del —— 内联样式优先级压过 :hover / :focus-within /
			@media，写在这儿就淡不回去了，所以 hover 加深的状态也一并撤掉。 */
			const previewWrapStyle = { position: "relative", width: "100%" };
			const cardDeleteStyle = (disabled) => ({
				position: "absolute",
				top: "6px",
				right: "6px",
				zIndex: 2,
				width: "22px",
				height: "22px",
				padding: "0",
				border: "none",
				borderRadius: "999px",
				fontSize: "14px",
				lineHeight: "1",
				cursor: disabled ? "default" : "pointer",
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				boxShadow: "0 1px 4px rgba(0,0,0,0.35)",
			});
			const cardActionRowStyle = { display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "4px" };
			const cardTinyButtonStyle = { ...buttonStyle, fontSize: "11px", padding: "1px 6px" };

			/* 0.7.0 需求⑧ A4：媒体读不进来（文件已被删 → raw 404）就换成 assetMediaFallback 的图标占位块，
			不再露碎图和黑块。「坏没坏」记在这里的 brokenMedia，占位块本身跟两个画廊用的是同一份实现
			（需求④ 交接：别再写第二份 onError 降级）。地址一律走 assetDisplaySrcOf / assetRawSrcOf，别处不许自己拼。 */
			const preview = (item) => {
				if (assetMediaBrokenOf(brokenMedia, item.path)) return assetMediaFallback(item, ASSET_MEDIA_BROKEN_NOTE);
				/* 0.7.8 回退：卡里的媒体元素恢复浏览器原生可拖。0.7.3 曾把它们设成 draggable={false}、
				改由卡片合成 File，为的是让 DataTransfer 里只留一份 -preview 副本；但 0.7.7 的取证证明
				合成 File 落进输入框只会变成文件名芯片（连没超限的小图也一样），所以这条合成路线整体
				交给原生：真实文件带 path/type，宿主按图片收。拖动仍从卡片发起，但 DataTransfer 由浏览器
				填，我们不再干预（见 startDrag 里 item.kind === "image" 的提前返回）。 */
				/* 0.8.0 J1/验收①：卡片里的图就是显示副本（src 走 assetDisplaySrcOf ⇒ 有副本 thumb-src、
				   没副本原图 raw），而且保持 draggable:true —— 从卡片拖进输入框的那张 <img>，浏览器带的
				   就是被服务的那份字节（副本 PNG）。副本若在别处被清掉，thumb-src 会 404 → 走下面同一份
				   onError 占位块；下一次列表读取时服务端 attachThumbFacts 会把 scaled 改成 false，卡片自动
				   退回原图，所以这里不需要额外的重试状态。 */
				/* 0.8.6 t6（队长 m00031 补的范围）：dock 卡片这处 <img> 的拖拽以前【没有】闸门。
				   0.8.0 之后它的 src 通常已经是副本，但「副本还没建好」那一小段时间里回退的就是原图 ——
				   这时拖出去，几十 MB 直接进宿主（用户报的报错面之二）。判定与文案都在模块级的
				   assetDragGateOf 里，这里只接线：拦下时 preventDefault + 一行 console.warn，并把理由写进
				   title（hover 就知道为什么拖不动）。依旧不写 draggable:false（0.7.3 那次换来的教训钉在
				   两份套件里：别把图片变成文件名芯片）；未超限的图也不因为这次修复被关掉。
				   注意这一行的形状是钉住的：verify-thumb-display 认的是 `if (item.kind === "image") return
				   h("img", { src: assetDisplaySrcOf(item), alt: item.name, draggable: true` 这一串，
				   所以闸门只能提前算、属性只能往后加，不能把这句拆成块。 */
				if (item.kind === "image") return h("img", { src: assetDisplaySrcOf(item), alt: item.name, draggable: true, ...assetDragGuardPropsOf(item, dragLimitsRef.current.value, thumbTryRef.current), "data-asset-bytes": String(Number(item.scaled === true ? item.displayBytes : item.size) || 0), style: previewStyle, loading: "lazy", onError: markMediaBroken(item.path) });
				if (item.kind === "video")
					return h("video", {
						src: assetRawSrcOf(item.path),
						draggable: true,
						style: previewStyle,
						preload: "metadata",
						onError: markMediaBroken(item.path),
						onLoadedMetadata: (event) => {
							noteDuration(item.path, event.target);
							noteVideoDims(item.path, event.target);
						},
					});
				if (item.kind === "audio")
					return h(
						"div",
						{ style: { ...previewStyle, display: "flex", alignItems: "center", justifyContent: "center", flexDirection: "column", gap: "6px" } },
						h("span", { style: { fontSize: "28px", lineHeight: 1 } }, "♪"),
						h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-secondary)" } }, durations[item.path] !== undefined ? formatDuration(durations[item.path]) : "音频"),
						h("audio", { src: assetRawSrcOf(item.path), draggable: true, preload: "metadata", onError: markMediaBroken(item.path), onLoadedMetadata: (event) => noteDuration(item.path, event.target), style: { display: "none" } }),
					);
				return h("div", { style: previewStyle });
			};

			const metaOf = (item) => {
				if (item.kind === "image" && item.width && item.height) return `${item.width}×${item.height} · ${formatBytes(item.size)}`;
				const seconds = item.duration !== undefined ? item.duration : durations[item.path];
				if (item.kind === "video") {
					// (7) 优先后端的 width/height（sidecar 补的），否则用卡片 metadata 回填的 dims
					const noted = dims[item.path];
					const w = item.width || (noted && noted.w);
					const height = item.height || (noted && noted.h);
					const shape = w && height ? `${w}×${height} · ` : "";
					return `${shape}${formatDuration(seconds)} · ${formatBytes(item.size)}`;
				}
				return `${formatDuration(seconds)} · ${formatBytes(item.size)}`;
			};

			/* 0.8.6 t6（队长 m00031 补的范围）：托盘灯箱里这张 <img> 同样是原生拖，副本没建好的那段时间
			   回退的就是原图 —— 0.8.5 那次宿主报错的另一半就走这条路。判定与文案仍在模块级的
			   assetDragGateOf / assetDragGuardPropsOf 里，这里只接线（同一次渲染里判两次：一次给标题下面
			   那行说明，一次给 <img> 那对属性；纯函数、零副作用，比把闸门传来传去好读）。 */
			const lightboxGate = assetDragGateOf(open, dragLimitsRef.current.value, thumbTryRef.current);
			const lightbox = open
				? h(
						"div",
						{
							role: "dialog",
							"aria-modal": "true",
							style: { position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999, padding: "24px" },
							onClick: (event) => {
								if (event.target === event.currentTarget) setOpen(null);
							},
						},
						h(
							"div",
							{ style: { background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-primary)", borderRadius: "10px", padding: "12px", maxWidth: "min(860px, 92vw)", maxHeight: "90vh", display: "flex", flexDirection: "column", gap: "10px" } },
							h(
								"div",
								{ style: { display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "baseline" } },
								h("strong", { style: { fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, open.name),
								h("span", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)" } }, metaOf(open)),
							),
							/* 0.7.1 需求⑦：预缩失败/未就绪的那一行提示（不加按钮，原图仍可拖）。
							色值跟面板顶部错误行同源，走主题变量，别自造色号。
							0.8.0：服务端副本在位时这条链根本不跑（prepareDragShrink 对 scaled 行直接返回），
							所以这里只在「没副本又超限」的行上出现，不会跟下面那行副本说明打架。 */
							shrinkNotes[open.path]
								? h(
										"span",
										{ style: { fontSize: "12px", color: "var(--dsw-alias-state-error-primary)" } },
										String(shrinkNotes[open.path]),
								  )
								: null,
							/* 0.9.11 复测 [6]（D7）：这张刚在拖这一发被拦下时，逐字文案也长在灯箱里这张身上
							   （约 7s 自己消退）；下面那条闸门理由行只在「现在这张拖不动」时出现，两者同一句文案。 */
							assetOversizeNoticeOf(assetOversizeNoticeBox, open && open.path, Date.now())
								? h("span", { "data-asset-oversize-note": "lightbox", style: { fontSize: "12px", lineHeight: "16px", color: "var(--dsw-alias-state-warning-primary, #b26a00)" } }, ASSET_OVERSIZE_NOTE)
								: null,
							/* 0.8.0 验收②：托盘灯箱同样说明「现在显示的就是拖动会带走的这张」，并把原图的
							   两个出口点名。只有 scaled=true 才出这一行（thumbDisplayNoteOf 对无副本返回空串）。 */
							thumbDisplayNoteOf(open) !== ""
								? h("span", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)" }, title: thumbBadgeTitleOf(open) }, thumbDisplayNoteOf(open))
								: null,
							/* 0.8.6 t6：这张现在拖不动的话，把理由写在灯箱里（不用把鼠标停在图上猜 title）。
							   只有闸门拦下时才有这一行；放行（有副本 / 未超限）时什么都不加。 */
							lightboxGate.block
								? h("span", { style: { fontSize: "12px", color: "var(--dsw-alias-state-error-primary)" } }, lightboxGate.note)
								: null,
							h(
								"div",
								{ style: { position: "relative", overflow: "auto", background: "var(--dsw-alias-bg-layer-2)", borderRadius: "8px" } },
								!open.saved
									? h(
											"span",
											{
												style: {
													position: "absolute",
													top: "8px",
													left: "8px",
													zIndex: 2,
													padding: "1px 8px",
													borderRadius: "999px",
													fontSize: "10.5px",
													letterSpacing: "0.02em",
													color: "var(--dsw-alias-label-on-brand, #fff)",
													background: "linear-gradient(180deg, rgba(255,255,255,0.28), rgba(255,255,255,0.06)), var(--dsw-alias-brand-primary)",
													border: "1px solid rgba(255,255,255,0.45)",
													boxShadow: "inset 0 1px 0 rgba(255,255,255,0.5), 0 1px 6px rgba(0,0,0,0.25)",
													backdropFilter: "blur(8px)",
													WebkitBackdropFilter: "blur(8px)",
												},
												title: "临时文件：保存到会话后才会长期保留",
											},
											"临时",
										)
									: null,
								/* 0.7.0 需求⑧ A4：坏掉的媒体（raw 404）用跟卡片同一份占位块；图片地址走
								assetDisplaySrcOf（有副本=thumb-src，无副本=原图 raw），视频/音频仍走 assetRawSrcOf
								—— 删除时就是按 raw 地址去全文档比对 video/audio 的句柄的，两处都不许自己拼。 */
								assetMediaBrokenOf(brokenMedia, open.path)
									? assetMediaFallback(open, ASSET_MEDIA_BROKEN_NOTE)
									: open.kind === "image"
										? h("img", { src: assetDisplaySrcOf(open), alt: open.name, draggable: true, ...assetDragGuardPropsOf(open, dragLimitsRef.current.value, thumbTryRef.current), onError: markMediaBroken(open.path), "data-asset-bytes": String(Number(open.scaled === true ? open.displayBytes : open.size) || 0), style: { display: "block", maxWidth: "100%", maxHeight: "64vh", margin: "0 auto" } })
										: open.kind === "video"
											? h("video", { src: assetRawSrcOf(open.path), draggable: true, controls: true, autoPlay: true, onError: markMediaBroken(open.path), onLoadedMetadata: (event) => noteVideoDims(open.path, event.target), style: { display: "block", maxWidth: "100%", maxHeight: "64vh", margin: "0 auto" } })
											: h("audio", { src: assetRawSrcOf(open.path), draggable: true, controls: true, autoPlay: true, onError: markMediaBroken(open.path), style: { width: "100%", padding: "16px" } }),
							),
							/* (8) 删除/保存/另存已经搬到卡片上，灯箱只留 📂（0.7.0 需求③：在资源管理器中显示）与关闭。 */
							h(
								"div",
								{ style: { display: "flex", gap: "8px", justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap" } },
								h(AssetRevealButton, { item: open }),
								h("button", { type: "button", onClick: () => setOpen(null), style: buttonStyle }, "关闭"),
							),
						),
					)
				: null;

			/* 顶栏：玻璃质感控件。筛选组 + （富余时同行）灯箱大小滑块 + 比例分段滑块。 */
			const glassBarStyle = {
				display: "flex",
				alignItems: "center",
				gap: "4px",
				padding: "3px",
				borderRadius: "12px",
				background: "linear-gradient(180deg, rgba(255,255,255,0.20), rgba(255,255,255,0.06))",
				border: "1px solid rgba(255,255,255,0.30)",
				boxShadow: "inset 0 1px 0 rgba(255,255,255,0.45), 0 2px 10px rgba(0,0,0,0.10)",
				backdropFilter: "blur(10px) saturate(1.2)",
				WebkitBackdropFilter: "blur(10px) saturate(1.2)",
			};
			const segmentStyle = (active) => ({
				display: "flex",
				alignItems: "center",
				gap: "5px",
				padding: "3px 7px",
				borderRadius: "9px",
				fontSize: "10.5px",
				cursor: "pointer",
				whiteSpace: "nowrap",
				color: "var(--dsw-alias-label-primary)",
				fontWeight: active ? 600 : 400,
				border: `1px solid ${active ? "rgba(255,255,255,0.55)" : "transparent"}`,
				background: active ? "linear-gradient(180deg, rgba(255,255,255,0.55), rgba(255,255,255,0.22))" : "transparent",
				boxShadow: active ? "inset 0 1px 0 rgba(255,255,255,0.75), 0 1px 4px rgba(0,0,0,0.16)" : "none",
			});
			const sizeControl = (inline) =>
				h(
					"label",
					{ style: { ...glassBarStyle, ...assetInlineBoxStyle(inline), padding: "3px 9px", gap: "6px" } }, // (0.4.0 需求 10b) inline 时收紧到 150~200px，别挤别人
					h("span", { style: { ...labelStyle, whiteSpace: "nowrap", fontSize: "11px" } }, "灯箱大小"),
					h("input", {
						type: "range",
						min: "120",
						max: "360",
						step: "20",
						value: cardSize,
						onChange: (event) => setCardSize(Number(event.target.value)),
						style: { flex: "1 1 80px", height: "16px", accentColor: "var(--dsw-alias-brand-primary)", background: "transparent" },
					}),
				);
			const ratioControl = h(
				"div",
				{ style: { ...glassBarStyle, flex: "1 1 auto", justifyContent: "flex-start", flexWrap: "wrap" }, title: "预览比例（决定灯箱卡片的长宽比）" },
				h("span", { style: { ...labelStyle, whiteSpace: "nowrap", fontSize: "11px", padding: "0 4px" } }, "比例"),
				...ASSET_RATIOS.map((label, index) => {
					const [rw, rh] = label.split(":").map(Number);
					const glyphW = 13;
					const glyphH = Math.max(8, Math.min(Math.round((glyphW * rh) / rw), 20));
					const active = index === ratioIdx;
					return h(
						"button",
						{ key: label, type: "button", onClick: () => setRatioIdx(index), title: label, style: segmentStyle(active) },
						h("span", { style: { display: "inline-block", width: `${glyphW}px`, height: `${glyphH}px`, borderRadius: "2px", border: "1px solid currentColor", opacity: active ? 0.95 : 0.45 } }),
						h("span", null, label),
					);
				}),
			);
			const filterGroup = h(
				"div",
				{ style: { ...glassBarStyle, flex: "0 0 auto" } },
				h("span", { style: { ...labelStyle, whiteSpace: "nowrap", fontSize: "11px", padding: "0 4px" } }, "筛选"),
				...[
					["all", "全部"],
					["image", "图片"],
					["audio", "音频"],
					["video", "视频"],
				].map(([value, label]) => h("button", { key: value, type: "button", onClick: () => setKindFilter(value), style: segmentStyle(kindFilter === value) }, label)),
			);
			const controls = h(
				"div",
				{ ref: wrapRef, style: { display: "flex", flexDirection: "column", gap: "6px" } },
				h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } }, filterGroup, roomy ? sizeControl(true) : null),
				roomy ? null : sizeControl(false),
				ratioControl,
			);

			return h(
				"div",
				{ style: { display: "flex", flexDirection: "column", gap: "10px", padding: "10px", minHeight: 0, flex: "1 1 auto" } }, // 0.7.0 需求⑦ A1：根只负责高度分配（flex 1 1 auto + minHeight:0 必须在 style 里，掉出来就只是 DOM prop、不进 CSS），滚动交给下面的内层滚动层
				h(
					"div",
					{ style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" } },
				/* 0.9.0 需求④：无会话时「当前会话」页签锁成不可选（无 sessionId 的 scope=session 会被服务端 400 拒掉）。 */
					h(
						"button",
						{
							type: "button",
							disabled: sessionLocked,
							onClick: () => setScope("session"),
							title: sessionLocked ? "还没有会话：先发一条消息让会话跑起来，这里才可选。" : "只看本次会话生成的资产",
							style: { ...buttonStyle, fontWeight: scope === "session" ? 600 : 400, borderBottom: scope === "session" ? "2px solid var(--dsw-alias-brand-primary)" : "2px solid transparent", borderRadius: 0, opacity: sessionLocked ? 0.4 : 1, cursor: sessionLocked ? "not-allowed" : "pointer" },
						},
						"当前会话",
					),
					h("button", { type: "button", onClick: () => setScope("all"), title: "看本机全部 ComfyUI 资产（不限会话）", style: { ...buttonStyle, fontWeight: scope === "all" ? 600 : 400, borderBottom: scope === "all" ? "2px solid var(--dsw-alias-brand-primary)" : "2px solid transparent", borderRadius: 0 } }, "全部资产"),
					h("span", { style: { flex: "1 1 auto" } }),
					h("button", { type: "button", onClick: load, style: buttonStyle, title: "刷新" }, "刷新"),
				),
				controls,
				error ? h("span", { style: { fontSize: "12px", color: "var(--dsw-alias-state-error-primary)" } }, `${error}（${status === "error" ? "重试" : ""}）`) : null,
				/* 0.7.0 需求⑧ A3：删除/保存失败的显眼错误行，渲染在滚动层【之外】的面板顶部 —— 放进
				滚动层就得滚到那儿才看得见，而失败那一刻用户往往停在列表中间。失败前已经自动重试过一次
				（见 remove），所以这一行是「重试之后仍然失败」的定错，文案里带 HTTP 状态码。 */
				actionError
					? h(
							"div",
							{
								role: "alert",
								style: {
									display: "flex",
									gap: "8px",
									alignItems: "center",
									padding: "8px 10px",
									borderRadius: "10px",
									border: "1px solid var(--dsw-alias-state-error-primary)",
									background: "var(--dsw-alias-bg-layer-2)",
									color: "var(--dsw-alias-state-error-primary)",
									fontSize: "12px",
									fontWeight: 600,
									lineHeight: 1.4,
								},
							},
							h("span", { style: { flex: "1 1 auto" } }, actionError),
							h("button", { type: "button", onClick: load, style: buttonStyle, title: "重新读取资产列表" }, "刷新列表"),
						)
					: null,
				/* 0.9.11 t5（A 方案）：这一行就是「待引用」——拖起手时备好的原图路径引用摆在这儿，
				   整条路径可见、可一键复制、并写清怎么把它带进消息（用户自己粘一次）。
				   为什么不是自动写进输入框：宿主 composer 的文本态由编辑器自持，也没有对插件开放的草稿 API
				   （全 bundle 扫 insertMention / setComposerDraft / setDraftText 均 0 命中），唯一能写文本的
				   sendUserMessage 会新增一轮对话（队长裁定不走）。所以这一行只做「看得见 + 一次粘贴」：
				   不自动发送、不自动调工具、不碰宿主编辑器。放在滚动层之外，跟 A3 那条错误行同一个理由。 */
				pathRef
					? h(
							"div",
							{
								"data-asset-path-ref": pathRef.kind,
								role: "status",
								"aria-live": "polite",
								style: {
									display: "flex",
									gap: "8px",
									alignItems: "center",
									flexWrap: "wrap",
									padding: "8px 10px",
									borderRadius: "10px",
									border: `1px solid ${pathRef.kind === "degraded" || pathRef.kind === "failed" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-border-l1)"}`,
									background: "var(--dsw-alias-bg-layer-2)",
									color: "var(--dsw-alias-label-primary)",
									fontSize: "12px",
									lineHeight: 1.45,
								},
							},
							/* 0.9.11 复测 [6]（D7）：看得见的那一行换成短句（长说明整句进 title，一个字都没删），
							   样式从「顶部横幅」降成副行；这一行按 stamp 自动消退（publish 里的钟），
							   「知道了」「复制」两个按钮留着 —— 想立刻关掉或重试仍有出口，但它不再是必经一步。
							   这一行【不】参与尺寸闸门：闸门归 assetDragGateOf，两边互不依赖（D8）。 */
							h(
								"span",
								{
									"data-asset-path-ref-note": "1",
									title: String(pathRef.note || ASSET_PATH_REF_NOTE_ARMING),
									style: { flex: "1 1 auto", minWidth: "200px", fontSize: "11px", lineHeight: "15px", color: "var(--dsw-alias-label-secondary)" },
								},
								assetPathRefRowTextOf(pathRef) || String(pathRef.note || ASSET_PATH_REF_NOTE_ARMING),
							),
							pathRef.ref
								? h(
										"code",
										{
											"data-asset-path-ref-value": "1",
											title: "这一条就是原图的绝对路径（按宿主 @ 引用的写法）：粘到输入框，模型拿 comfy_* 的 image 就能直接吃原图，不是拖进来的那张副本",
											style: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: "11px", wordBreak: "break-all", padding: "2px 6px", border: "1px dashed var(--dsw-alias-border-l1)", borderRadius: "6px" },
										},
										String(pathRef.ref),
									)
								: null,
							pathRef.ref
								? h(
										"button",
										{
											type: "button",
											"data-asset-path-ref-copy": "1",
											title: "把这条原图路径引用复制到剪贴板，然后在输入框粘贴（Ctrl+V）",
											style: buttonStyle,
											onClick: () => {
												void assetPathRefCopyClickOf(pathRef.ref, {}).then((copy) => {
													assetPathRefPublish(assetPathRefBox, {
														kind: copy.ok ? "copied" : "failed",
														ref: pathRef.ref,
														path: pathRef.path,
														note: copy.ok ? ASSET_PATH_REF_NOTE_COPIED : ASSET_PATH_REF_NOTE_FAILED,
														copyReason: copy.reason,
														stamp: Date.now(),
													});
												});
											},
										},
										"复制",
									)
								: null,
							pathRef.ref ? h("button", { type: "button", "data-asset-path-ref-clear": "1", title: "关掉这一行（不影响拖拽，也不影响已经复制好的东西）", style: buttonStyle, onClick: () => assetPathRefClear(assetPathRefBox) }, "知道了") : null,
						)
					: null,
				/* 0.7.0 需求⑦ A1：0.4.x 把 panelRef 挂在根节点上、只能去祖先里找滚动容器，可这个宿主发的
				页签容器并不会滚（根只有 minHeight:0）—— 卡片一多就被裁掉，也没有滚动条。现在根负责高度分配，
				下面「读取中 / 两种空列表 / 网格」四行装进这一层内层滚动层，panelRef 也挂在这层，
				silentRefresh 的 scrollTop 就在这层读写。层的结束标记写在下面那句注释里。 */
				h(
					"div",
					{ ref: panelRef, style: { overflowY: "auto", overflowX: "hidden", minHeight: 0, flex: "1 1 auto", display: "flex", flexDirection: "column", gap: "10px" } },
				status === "loading" ? h("span", { style: labelStyle }, "读取资产列表…") : null,
				status === "ready" && items.length === 0 ? h("span", { style: labelStyle }, "还没有生成资产。让模型跑一次 comfy_generate / comfy_edit 后再回来。") : null,
				status === "ready" && items.length > 0 && visible.length === 0 ? h("span", { style: labelStyle }, "当前筛选下没有资产。") : null,
				visible.length > 0
					? h(
							"div",
							{ style: gridStyle },
							...visible.map((item) =>
								h(
									"div",
									{
										key: item.path,
										className: "dsh-comfyui-asset-card", // (0.4.0 需求 9) CSS 靠它判断 × 的显隐
										role: "button",
										tabIndex: 0,
										/* 0.8.0 验收⑥：图片卡片外层不再声明 draggable —— 图片唯一的拖动源是
										   内部那张 <img>（它带的是被服务的显示副本字节）。外层那条 draggable 留着
										   就会让「从卡片留白处按下拖一下」也发起一次拖动，而那次 dragstart 在
										   startDrag 里对图片直接 return，于是 DataTransfer 是空的：用户得到一个
										   没有字节的空拖动。video/audio 仍由外层发起（它们走合成 File 落普通文件）。 */
										draggable: item.kind === "image" ? undefined : "true",
										onClick: () => setOpen(item),
										onPointerEnter: () => prefetchBlob(item),
										onFocus: () => prefetchBlob(item),
										onDragStart: (event) => startDrag(event, item),
										onKeyDown: (event) => {
											if (event.target !== event.currentTarget) return; // 卡内按钮自己处理按键，别顺手开灯箱
											if (event.key === "Enter" || event.key === " ") setOpen(item);
										},
										// (0.4.0 需求 8) 后台刷新带出来的新卡片描一圈品牌色，1s 后自己褪掉
										style: highlight.has(item.path) ? { ...cardStyle, boxShadow: "0 0 0 2px var(--dsw-alias-brand-primary)" } : cardStyle,
									},
									h(
										"div",
										{ style: previewWrapStyle },
										preview(item),
										h(
											"button",
											{
												type: "button",
												className: "dsh-comfyui-asset-del", // (0.4.0 需求 9) 显隐／加深全在这条 class 的规则里
												"aria-label": "删除",
												title: "删除",
												disabled: busy === item.path,
												onClick: (event) => {
													event.stopPropagation(); // 删除不能同时打开灯箱
													if (busy === item.path) return;
													void remove(item); // remove 内部有 confirm（0.7.0 需求⑧：确认后先释放句柄，再发 DELETE）
												},
												style: cardDeleteStyle(busy === item.path),
											},
											"×",
										),
									),
									h(
										"div",
										{ style: cardMetaStyle },
										h("span", { style: cardNameStyle, title: item.name }, item.name),
										h("span", null, `${item.kind} · ${metaOf(item)}`),
										h("span", { style: chipStyle }, item.saved ? "已保存" : "临时"),
										/* 0.8.0 验收④：徽标「缩图」只在 scaled=true（服务端确实出了显示副本）时出现，
										   title 一行给完原图的字节/像素与副本的字节/长边。scaled=false —— 包括本来就没
										   超闸门的图和生成失败的图 —— 既不出徽标也不出提示：那张图显示的就是原图，
										   没有任何东西要解释（0.8.0 §4.7 / J4）。 */
										thumbBadgeVisible(item)
											? h("span", { style: chipStyle, title: thumbBadgeTitleOf(item) }, "缩图")
											: null,
										/* 0.7.1 需求⑦：预缩失败/未就绪就在这个 meta 块里加一行（不加按钮）。
										原图照样能拖出去，宿主会给它的拒收文案；这里只负责让用户知道为什么。
										0.8.0：这一行只在「超限又没有副本」的行上出现（副本行的预缩链根本不跑）。 */
										shrinkNotes[item.path]
											? h(
													"span",
													{ style: { fontSize: "11px", lineHeight: "14px", color: "var(--dsw-alias-state-error-primary)" } },
													String(shrinkNotes[item.path]),
											  )
											: null,
										/* 0.9.11 复测 [6]（队长裁定 D7）：刚才在这一格被拦下的那一发，把用户要的那句逐字
										   文案长在【这一张】下面（不是托盘顶部那条通用横幅），无按钮，约 7s 自己消退。
										   它只是说明：拦不拦由 assetDragGateOf 那三把尺子决定，与它出没出现无关（D8）。 */
										assetOversizeNoticeOf(assetOversizeNoticeBox, item.path, Date.now())
											? h(
													"span",
													{
														"data-asset-oversize-note": "card",
														style: { fontSize: "11px", lineHeight: "15px", color: "var(--dsw-alias-state-warning-primary, #b26a00)" },
													},
													ASSET_OVERSIZE_NOTE,
											  )
											: null,
										/* (8) 操作行：保存/另存从灯箱搬到卡片上（删除是预览区右上角的红 ×） */
										h(
											"div",
											{ style: cardActionRowStyle },
											!item.saved
												? h(
														"button",
														{
															type: "button",
															disabled: busy === item.path,
															onClick: (event) => {
																event.stopPropagation();
																saveToSession(item);
															},
															style: cardTinyButtonStyle,
														},
														"保存到会话",
													)
												: null,
											/* 0.8.0 验收⑤：这里原来那枚「把超限大图的缩小副本放进剪贴板」的按钮
											   （判据 dragItemTooLarge，只在超限时出现）已删除 —— 超限图现在从交付起
											   就有服务端副本，卡片与灯箱显示的是它、原生拖出去携带的也是它，
											   剪贴板那条绕行不再需要。操作行只剩「保存到会话」与「另存为…」。 */
											h(
												"button",
												{
													type: "button",
													disabled: busy === item.path,
													onClick: (event) => {
														event.stopPropagation();
														void saveAs(item);
													},
													style: cardTinyButtonStyle,
												},
												"另存为…",
											),
										),
										/* 0.7.0 需求⑤ / 0.8.1 需求1c：这一枚走共用的 AssetStage2Button —— 判定（kind=video
										且 stage 未知/1）与文案从此只有一份，灯箱和两个画廊跟着同步；点击是直跑
										POST /comfyui/video/stage2，sendUser 那条对话通道就此断开（不再有任何新消息）。 */
										h(AssetStage2Button, { item, stage: item.stage, sessionId }),
									),
								),
							),
						)
					: null,
				), // ← 内层滚动层到此结束（0.7.0 需求⑦ A1）：上面「读取中 / 两种空列表 / 网格」都在这一层里纵向滚动
				lightbox,
			);
		}

		/* (9) 顶部资产入口的官方 ComfyUI 标志。底色 #111925 与标志黄 #F0FF41 是品牌色，
		不跟主题变量走；svg 用内联 path，零依赖。 */
		const COMFY_LOGO_PATH = "M5.485 23.76c-.568 0-1.026-.207-1.325-.598-.307-.402-.387-.964-.22-1.54l.672-2.315a.605.605 0 00-.1-.536.622.622 0 00-.494-.243H2.085c-.568 0-1.026-.207-1.325-.598-.307-.403-.387-.964-.22-1.54l2.31-7.917.255-.87c.343-1.18 1.592-2.14 2.786-2.14h2.313c.276 0 .519-.18.595-.442l.764-2.633C9.906 1.208 11.155.249 12.35.249l4.945-.008h3.62c.568 0 1.027.206 1.325.597.307.402.387.964.22 1.54l-1.035 3.566c-.343 1.178-1.593 2.137-2.787 2.137l-4.956.01H11.37a.618.618 0 00-.594.441l-1.928 6.604a.605.605 0 00.1.537c.118.153.3.243.495.243l3.275-.006h3.61c.568 0 1.026.206 1.325.598.307.402.387.964.22 1.54l-1.036 3.565c-.342 1.179-1.592 2.138-2.786 2.138l-4.957.01h-3.61z";

		/* 0.9.0 t31（开始页白屏修复）：guide 的 icon 必须是【React 组件引用】。宿主 EntryBox 干的是
		`const Icon = entry.icon ?? CubeGlyph; … jsx(Icon, { size: description === void 0 ? 22 : 26 })`
		（@deepseek-ai/dsh-client-ui-sidebar-right lib/client.js:517-549，注册契约见其 README.zh.md:115），
		所以 icon 传对象（旧代码写的是 `icon: { size: 26 }`）会让 React 抛
		「Element type is invalid: expected a string or a class/function but got: object」，整棵 guide 树
		连带宿主自带五张卡一起消失 —— 真机现象就是新会话开始页「一个按钮都没有」。
		这里给一个模块级稳定引用（不是每次 render 现造，避免宿主把它当新组件重挂）：形状按宿主契约收
		{ size }，画的是与页头资产按钮同一枚官方标志（COMFY_LOGO_PATH + 品牌底色 #111925 / 标志黄 #F0FF41），
		viewBox 留 3 单位内边距，比例同 AssetsButton 的 15/20；className 宿主不传，留着可选。 */
		function ComfyLogoGlyph({ size = 26, className }) {
			const side = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : 26;
			return h(
				"svg",
				{
					width: side,
					height: side,
					viewBox: "-3 -3 30 30",
					...(className === undefined || className === null || className === "" ? {} : { className }),
					"aria-hidden": "true",
					style: { display: "block", flexShrink: 0 },
				},
				h("rect", { x: -3, y: -3, width: 30, height: 30, rx: 4.5, fill: "#111925" }),
				h("path", { d: COMFY_LOGO_PATH, fill: "#F0FF41" }),
			);
		}

		function AssetsButton({ open }) {
			return h(
				"button",
				{
					type: "button",
					onClick: open,
					title: "ComfyUI 资产",
					style: { ...buttonStyle, fontSize: "12px", padding: "4px 8px", display: "inline-flex", alignItems: "center", gap: "6px" },
				},
				h(
					"div",
					{
						style: { width: "20px", height: "20px", background: "#111925", borderRadius: "4px", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
					},
					h("svg", { width: 15, height: 15, viewBox: "0 0 24 24", "aria-hidden": "true", style: { display: "block" } }, h("path", { d: COMFY_LOGO_PATH, fill: "#F0FF41" })),
				),
				"资产",
			);
		}

		/* ------------------------------------------------------------------
		重抽按钮 (turn tail): when the turn this tail belongs to ran a comfy_*
		tool — the batch generation / edit queue — the tail shows "再次重抽" and
		"改变提示词重抽". Both send exactly what the user would have typed:
		the retry text is submitted through the session's conversation
		service, so the model re-runs the same workflow with new seeds.

		真机回修 (0.2.1 之后): 「改变提示词重抽」点击即直发预设消息 RETRY_PRESET_OPTIMIZE，
		不再出现输入框。旧模式（按契约保留说明，代码分支已移除）：点击 → setEditing(true)
		→ 组件内出现一个 <input> 让用户自己敲新提示词，Enter 或「发送」提交
		`再抽一次：提示词改为「${draft.trim()}」，工作流、尺寸与抽卡数沿用上一轮，不要询问我。`
		真机反馈说这不是用户要的事：他要的是「让模型去优化提示词并重抽」，而不是自己现场
		写提示词。所以直发成为唯一分支（默认且缺省），editing/draft 两个 state 与输入框
		一并删除；若要恢复输入框，上面那条模板串就是旧 payload。
		发送通道（0.4.x 之前的两个按钮）：两个按钮都走同一个 sendUser → sendUserMessage → 宿主
		sessions.scope(sessionId).get("conversation").send(text)。该 API 只接受 text，
		没有队列/附件参数——旧模式同样只传 text，所以上下文附件范围（参考图）由宿主按
		会话上下文决定，前后完全一致，不会因为这次改动丢参考图。
		「再次重抽」的 payload 一字未改（只是提为常量 RETRY_PRESET_SAME 供 fixture 断言）。
		fixture: tests/retry_fixture_test.cjs 钉住两个按钮的 payload 与「无输入框」；
		tests/gallery_fixture_test.cjs 是 gallery 的纯函数回归网（gallery 零改动）。
		------------------------------------------------------------------
		0.4.x t21（用户准许「再次重抽」直跑，不过模型）：上面那段「两个按钮都走 sendUser」现在
		只对「改变提示词重抽」成立 —— 提示词变了必须过一次生成，所以它照旧直发 RETRY_PRESET_OPTIMIZE。
		「再次重抽」改成 POST /comfyui/retry { sessionId, turnId, mode:"same" } 直跑上一次那次
		comfy_* 调用：202＝已受理（产物仍走 tmp/<sessionId> + 那条既有 SSE），409＝已有任务在跑，
		404＝这一回合没有可重放的调用。直跑不产生 tool/result 事件，所以对话里不会出现工具卡片，
		产物靠回合尾画廊的时间窗兜底与实时窗格出现。代价与好处一并写在这：少了模型那一跳，
		不再有机会改写参数、也不会反问；代价是这一回合没有回执卡片，回合尾画廊只能按时间窗认。
		RETRY_PRESET_SAME 因此不再是「再次重抽」的发送内容，留作旧（走模型）payload 的逐字记录：
		fixture 钉住它的文案，将来要恢复走模型那条路，原文就在这里。
		------------------------------------------------------------------ */
		/* ---- t21「已提交待落定」记账（模块级）-------------------------------------
		为什么放模块级：回合尾的 turnTail 由宿主渲染，宿主重渲染时这个组件会被重建，
		组件内 state 活不过一次重建（按下按钮到出图之间必然经历多次宿主重渲染）。
		不跨刷新持久化：刷新之后以 SSE 的实时作业为准 —— 该会话还有 running/queued 的
		comfy 作业时，两枚按钮同样禁用（见 comfyBusy）。 */
		const RETRY_MODE_SAME = "same";
		// 按下到落定的最短压制。202 只代表受理：runAttempt 先跑 RUN_ATTEMPT_STEPS 才 bus.start
		// （lib/runtime.js:1676 → :1697），这段窗口里 live store 还是空的，总线照面之前不能把按钮放回去。
		const RETRY_ARM_MIN_MS = 4_000;
		const retryPending = new Map(); // key = 会话 + 回合 → 按下那一刻(ms)
		const retryPendingSubs = new Set();
		const retryKey = (sessionId, turnId) => `${sessionId || ""}|${turnId === null || turnId === undefined ? "" : turnId}`;
		const publishRetryPending = () => {
			for (const listener of retryPendingSubs) {
				try {
					listener();
				} catch {
					// 一个订阅者炸了不拖累其它订阅者
				}
			}
		};
		const subscribeRetryPending = (listener) => {
			retryPendingSubs.add(listener);
			return () => retryPendingSubs.delete(listener);
		};
		const armRetry = (key) => {
			if (key === "") return false;
			if (retryPending.has(key)) return false; // 已经按下了：同一 tick 里的连点也拦住，不能只靠渲染期的 busy
			retryPending.set(key, Date.now());
			publishRetryPending();
			return true;
		};
		const releaseRetry = (key) => {
			if (retryPending.delete(key)) publishRetryPending();
		};
		const retryArmAt = (key) => {
			const armedAt = retryPending.get(key);
			return Number.isFinite(armedAt) ? armedAt : null;
		};
		/* 作业记录里没有会话字段（lib/runtime.js:1680-1696 的 busJob 只有 id/promptId/workflow/kind/
		label/state/value/max/stage/startedAt/endedAt/files/error），所以能按会话区分就区分，区分不了
		就按「本机 ComfyUI 正在跑」处理：宁可多禁一下，也不放第二次提交进去。服务端哪天在作业上带
		session，这里自动收敛成精确判定，客户端不用改。 */
		const jobSessionId = (job) => (typeof job?.session === "string" ? job.session : typeof job?.sessionId === "string" ? job.sessionId : "");
		const comfyBusy = (jobs, sessionId) =>
			(Array.isArray(jobs) ? jobs : []).some(
				(job) => (job?.state === "running" || job?.state === "queued") && (!sessionId || !jobSessionId(job) || jobSessionId(job) === sessionId),
			);
		/* 宿主没给 turn 标识时的兜底：取 chat store 里 turnOrder 的最后一项。回执按 turnId 归位，
		漏了它画廊就挂不上卡，所以这里宁可兜一层。 */
		const readLatestTurnId = (subscribeChat) => {
			if (typeof subscribeChat !== "function") return null;
			try {
				const order = subscribeChat((snapshot) => (snapshot?.timeline && Array.isArray(snapshot.timeline.turnOrder) ? snapshot.timeline.turnOrder : null));
				return Array.isArray(order) && order.length > 0 ? order[order.length - 1] : null;
			} catch {
				return null;
			}
		};

		const RETRY_PRESET_SAME = "再抽一次：沿用上一轮的工作流、提示词、尺寸与抽卡数，重新随机种子生成，不要询问我。";
		/* 0.7.1 需求③（用户实测）：旧串末尾那种把「重抽」和数量词连起来写的说法会被模型读成【再抽一张】，
		于是它自作主张加 count=1，把用户设的抽卡数覆盖掉。新串只用「再次生成」表达重跑：不提张数、
		不带「你」、不留尾标点，逐字由 tests/retry_fixture_test.cjs 钉住（直发文案全仓仅此一份，
		按钮 title 走常量插值，不会各改各的）。 */
		const RETRY_PRESET_OPTIMIZE = "帮我优化一下提示词后再次生成";

		function ComfyRetryActions({ sessionId, sendUser, turn, useChat }) {
			const { useEffect, useState } = React;
			const [notice, setNotice] = useState("");
			// bumpRetry：模块级 pending Map 一变就重渲染（按下／落定都不是组件内的事件）
			const [, bumpRetry] = useState(0);
			// 复用既有那条 SSE 的快照，绝不新开 EventSource。t2-A：申报本组件的 sessionId —— 快照里
			// 只留这个会话的作业，重试按钮的 busy 判定不会被别的会话的抽卡按住（宿主切会话后，
			// 上一会话还在跑的作业不该把新会话的重试按钮置灰）。
			const live = useLiveSnapshot(sessionId);
			const subscribeChat = typeof useChat === "function" ? useChat : (selector) => selector({});
			// turnId：直跑的回执按 turnId 归位（漏了画廊挂不上卡）；宿主没给就兜 turnOrder 最后一项
			let turnId = null;
			try {
				turnId = readTurnId(turn) ?? readLatestTurnId(subscribeChat);
			} catch {
				turnId = null;
			}
			const key = turnId === null ? "" : retryKey(sessionId, turnId);
			const armedAt = retryArmAt(key);
			// liveBusy＝实时作业里这一会话还有 running/queued；armed＝刚按下、总线还没照面
			const liveBusy = comfyBusy(live.jobs, sessionId);
			const busy = liveBusy || (armedAt !== null && Date.now() - armedAt < RETRY_ARM_MIN_MS);
			useEffect(() => subscribeRetryPending(() => bumpRetry((value) => value + 1)), []);
			// 落定窗口到点就释放：那时若还有作业在跑，liveBusy 会继续压住按钮（见上面的 busy）。
			// 注意这两个 useEffect 必须在下面那个 return null 之前——hook 数量得稳定。
			useEffect(() => {
				if (key === "" || armedAt === null || liveBusy) return;
				const wait = RETRY_ARM_MIN_MS - (Date.now() - armedAt);
				if (wait <= 0) {
					releaseRetry(key);
					return;
				}
				const timer = window.setTimeout(() => releaseRetry(key), wait);
				return () => window.clearTimeout(timer);
			}, [key, armedAt, liveBusy]);

			// Turn-scoped read, same helper as the gallery. The first draft walked
			// snapshot.order backwards from the end of the whole session and stopped
			// at the first non-command node — which on the real host is always THIS
			// turn's own turn-tail node (chatNode defaults visibility to "visible" and
			// the tail carries the +0.1 seq offset, so it is the last node of its turn)
			// whose data carries no `blocks` array: the probe returned false and the
			// buttons never rendered at all. That walk was also session-global, so an
			// older tail could report a newer turn's verdict.
			let comfyTurn = false;
			try {
				comfyTurn = subscribeChat((snapshot) => {
					const facts = extractComfyTurn(snapshot, turnId);
					/* 0.9.4 #21（队长裁定 #R-8 = 方案 A）：闸门在这里多加一条【独立】事实 ——
					   这一回合已经物化出一张可见的扩图卡 ⇒ 会话底部这组「再次重抽 / 改变提示词重抽」不再挂
					   （卡里本来就有两个重抽入口，见 extractComfyTurn 上面那段注释）。
					   retryable 那一半一字未动，也没有被改成 false：它继续回答「这回合有没有可回放的 comfy_ 调用」，
					   所以「四个生成类工具 ⇒ retryable=true」的既有钉（tests/verify-gallery-actions.mjs 那组）
					   继续绿；新事实叫 cardTurn，与 retryable 分离。
					   新事实这一半写成「不等于 true」而不是取反（`!== true` 而非 `!…`）：老快照、别家夹具的桩（例如
					   tests/retry_fixture_test.cjs 那个只返回 comfy/retryable 的桩）不带这个字段 ⇒ 缺失时
					   行为【等于改动前】照旧挂，不会因为多一个字段就把已有 UI 关掉。 */
					return facts !== null && facts.comfy === true && facts.retryable === true && facts.cardTurn !== true;
				}) === true;
			} catch {
				comfyTurn = false;
			}
			// turnId 连兜底都没拿到 → 整块不渲染：重抽按钮必须挂在它自己的回合上，
			// 不靠时间窗口猜（0.2.x 起就是这么判的，t21 的兜底只是多救一层，不是放弃这个判定）。
			if (turnId === null || !comfyTurn || typeof sendUser !== "function") return null;

			/* 「再次重抽」＝直跑：POST /comfyui/retry，不过模型。四个分支按契约分开落地，
			每个失败分支都先 releaseRetry（按钮可以马上再点），除非实时作业里真有别的东西在跑。 */
			const retrySame = () => {
				if (busy) return;
				if (!sessionId || key === "") {
					setNotice("重抽直跑没拿到会话／回合标识，走不通；可以用「改变提示词重抽」。");
					return;
				}
				if (!armRetry(key)) return; // 已经按过一次：同一 tick 里的连点在这儿拦住（此时还没重渲染，busy 是旧的）
				setNotice("");
				void (async () => {
					let outcome = null;
					try {
						// turnId 送字符串：lib/routes/retry.js 只把 body.turnId 的字符串形态留下（typeof
						// === "string"），宿主给的是数字，直接送会被落成 null —— 回执挂不回回合，画廊白找。
						outcome = await jsonPostStatus("/comfyui/retry", { sessionId, turnId: String(turnId), mode: RETRY_MODE_SAME });
					} catch {
						releaseRetry(key);
						setNotice("重抽请求没送出去（网络错了），可以再点一次。");
						return;
					}
					if (outcome && outcome.status === 202) {
						setNotice("已提交，生成中…");
						return;
					}
					releaseRetry(key);
					if (outcome && outcome.status === 409) {
						setNotice("已有任务在跑：等这一轮出完再抽。");
						return;
					}
					if (outcome && outcome.status === 404) {
						setNotice("本回合没有可重放的调用，请用「改变提示词重抽」。");
						return;
					}
					const why = outcome && outcome.data && outcome.data.error ? String(outcome.data.error) : outcome ? `HTTP ${outcome.status}` : "没有回执";
					setNotice(`重抽失败：${why}`);
				})();
			};

			const dispatch = (text) => {
				if (busy) return;
				if (key !== "" && retryArmAt(key) !== null) return;
				try {
					const sent = sendUser(text);
					if (sent === false) {
						if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
							void navigator.clipboard.writeText(text);
						}
						setNotice("发送通道不可用，重抽指令已复制到剪贴板，请粘贴发送。");
						return;
					}
					armRetry(key);
					setNotice("");
				} catch {
					setNotice("发送失败");
				}
			};

			return h(
				"div",
				{ style: { display: "flex", flexDirection: "column", gap: "6px", padding: "4px 0" } },
				h(
					"div",
					{ style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
					h(
						"button",
						{
							type: "button",
							style: { ...buttonStyle, fontSize: "12px", opacity: busy ? 0.55 : 1 },
							disabled: busy,
							"aria-disabled": busy ? "true" : "false",
							title: busy ? "已提交，生成中…" : "直跑这一回合上一次的 comfy 调用：不再经过模型，也不再有机会改参数或反问；生成期间不能再点",
							onClick: () => void retrySame(),
						},
						"再次重抽",
					),
					h("button", {
						type: "button",
						style: { ...buttonStyle, fontSize: "12px", opacity: busy ? 0.55 : 1 }, disabled: busy, "aria-disabled": busy ? "true" : "false",
						title: busy ? "已提交，生成中…" : `直接发送「${RETRY_PRESET_OPTIMIZE}」，让模型优化提示词后再次生成`,
						onClick: () => dispatch(RETRY_PRESET_OPTIMIZE),
					}, "改变提示词重抽"),
				),
				notice || busy ? h("span", { "aria-live": "polite", style: { ...labelStyle, color: "var(--dsw-alias-label-secondary)" } }, notice || "已提交，生成中…") : null,
			);
		}

		/* ------------------------------------------------------------------
		In-turn gallery (问题②): a turn-tail strip that shows every artifact
		the comfy_* calls of THIS turn produced, side by side, right above the
		retry buttons. No host change, no new server route:
		- Scoping: the host hands a turnTail entry the TurnLocation of the turn it
		  renders under, and every read below goes through that turn's own node
		  keys (snapshot.locations.getTurn). A strip therefore never shows another
		  turn's files, and an older tail never mirrors the newest turn.
		- Primary source: parse the tool-result text the chat store carries on the
		  tool-call node's data.root (kind "tool-result"). The server's
		  drawSummary (index.js) writes `... finished. Saved: <path, path, ...>`
		  whose absolute paths are exactly the `path` field of a GET /comfyui/assets
		  row, so the parsed list is matched against the session asset list to
		  recover kind / width / height / duration metadata.
		- Fallback source (the turn ran a comfy_* tool but its result text is not
		  in the store yet — streaming, or an older host that moved it): fetch the
		  session asset list once and keep rows whose mtime falls inside
		  [nodeTime − 2s, nodeTime + RUN_BAND], where nodeTime is the tool call's own
		  timestamp. 0.9.4 I-c: the old "+10s" upper edge encoded the assumption
		  "files land within seconds of the call node", which only holds for quick
		  jobs — a 15-minute job lands at nodeTime + its own duration, so the upper
		  edge now covers a whole sequential multi-draw run. With no timestamp at
		  all, use the fallback band anchored one minute in the past (see
		  GALLERY_FALLBACK_*) instead of anchoring at
		  "now". The band runs ONLY for the session's newest turn and ONLY while the
		  receipt is still missing: a receipt that named no file, or paths whose
		  rows are gone, renders nothing rather than sweeping an earlier turn's
		  artifacts into this turn.
		Both channels run through the pure helpers below so they can be fed
		fixtures outside the browser.
		------------------------------------------------------------------ */

		const GALLERY_WINDOW_BEFORE_MS = 2000; // mtime clock vs store timestamps is never exact
		/* 0.9.4 I-c（docs/0.9.4-exploration.md §B 第 5 行 + §F #R-3 已裁定按 RUN_BAND）：
		   窗口 = 资产落盘时刻与「这一回合 comfy 节点自己的时间戳」的比对带；锚 = 节点时间戳（很可能是
		   【调用发起】那一刻，也可能是完成那一刻，两种都只能往「更晚落盘」的方向偏）；旧值 10_000；
		   新值 = RUN_BAND = COUNT_MAX(8) × 作业上限(15min) + 收尾余量(2min) = 7_320_000（122 分钟）。
		   0.9.4 I-e（R-c 纠偏）把基数从「扩图表单窗 4 抽」改成【工具路 COUNT_MAX = 8】：lib/settings.js
		   的 COUNT_MAX 才是 comfy_generate / comfy_edit / comfy_outpaint 那条路的抽数闸（经 lib/runtime.js
		   的 resolveDrawCount 生效），lib/outpaint.js 那张表单的 countMax = 4 只管表单那条路；comfy_video 不在这条
		   名单里 —— 它单抽：resolveDrawCount 对 kind === "video" 直接返回 VIDEO_DRAW_COUNT = 1。
		   为什么必须抬：10s 编码的是「文件几秒内落盘」这个旧假设 —— 15 分钟作业的文件落在
		   nodeTime + 一整个作业上限之后，两段式视频再晚一倍，8 抽顺序落盘的跨度接近 8×15 = 120 分钟，这条网对
		   长作业【完全捞不到】。§B #7 那个「无真锚时最近 50 秒被排除」的空洞也是由这一条抬档盖住的
		   （锚仍不动，见下面 GALLERY_FALLBACK_ANCHOR_MS）。
		   为什么下界仍留 2s、不跟着抬：回合是串行的，上一回合的文件必然早于本回合节点时间，放宽下界
		   才是真串轮。上界放宽的串轮风险由调用点的守卫压住（matched/anchors 全空 + 没有回执文本 +
		   本会话最新一回合才跑这条网，见下面调用点那段 windowAssetRows 的守卫注释）：最新那一回合没有
		   「更晚的回合」可被污染；更早的回合根本不跑这条网。 */
		const GALLERY_WINDOW_AFTER_MS = 7_320_000; // RUN_BAND：COUNT_MAX(8) × 15min + 2min
		const GALLERY_MAX_ITEMS = 16;

		/* "Saved: a.png, b.mp4" → the path list. The server's gallery contract
		 * (index.js drawSummary → the note sits on the FOLLOWING line) guarantees a
		 * clean comma list today. Read it so that guarantee does not become load-
		 * bearing: anchor on the receipt's own "finished. Saved:" marker — an agent
		 * or Comfy error quoting the word "Saved:" must not hijack the list — then
		 * scan entries left to right and STOP at the first token that is not a
		 * plausible asset path (an absolute path with a media extension from
		 * lib/assets.js ASSET_KIND_BY_EXT). If prose ever slides back onto the same
		 * line, that cut truncates the list instead of inventing a phantom
		 * thumbnail, and a ".latent"/".json" sidecar in the middle is skipped
		 * rather than treated as the end of the run. */
		const ASSET_EXT_SET = new Set([
			".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp",
			".mp3", ".wav", ".flac", ".ogg", ".m4a",
			".mp4", ".webm", ".mov", ".mkv",
		]); // mirror of lib/assets.js ASSET_KIND_BY_EXT (read-only cross-check, 0.2.1)
		const GALLERY_SKIP_EXT_SET = new Set([".latent", ".json"]); // receipt lists them, panel never shows them

		const assetPathExt = (entry) => {
			const base = entry.split(/[\\/]/).pop().toLowerCase();
			const dot = base.lastIndexOf(".");
			return dot > 0 ? base.slice(dot) : "";
		};

		const parseSavedPaths = (text) => {
			if (typeof text !== "string" || text === "") return [];
			let matches = [...text.matchAll(/finished\.\s*Saved:\s*([^\r\n]*)/g)];
			if (matches.length === 0) matches = [...text.matchAll(/Saved:\s*([^\r\n]*)/g)];
			if (matches.length === 0) return [];
			const paths = [];
			for (const raw of matches[matches.length - 1][1].split(",")) {
				const entry = raw.trim();
				if (entry === "" || !/[\\/]/.test(entry)) break; // prose, not a path → end of list
				const ext = assetPathExt(entry);
				if (GALLERY_SKIP_EXT_SET.has(ext)) continue; // sidecar the receipt lists but the panel never shows
				if (ASSET_EXT_SET.has(ext)) {
					if (!paths.includes(entry)) paths.push(entry);
					continue;
				}
				// Unknown extension: prose fused onto the end of the line (the historical
				// failure mode) or a non-media entry. Repair by cutting at the first space
				// / quote / comma / semicolon — if what is left IS a media path keep it,
				// because such a note is always appended at the END of the line, so the
				// list ends right there. A whole path may legitimately contain a space
				// (C:\Users\Some Name\.dsh\…), which is why the entry is validated intact
				// before any cut is attempted. Either way the tail never becomes a phantom
				// thumbnail, and no entry is invented past it.
				const repaired = entry.split(/\s+/)[0].replace(/[";,].*$/, "");
				if (ASSET_EXT_SET.has(assetPathExt(repaired)) && !paths.includes(repaired)) paths.push(repaired);
				break;
			}
			return paths;
		};

		const blockText = (block) => {
			if (typeof block === "string") return block;
			if (block === null || typeof block !== "object") return "";
			let text = "";
			for (const key of ["output", "result", "content", "text"]) {
				const value = block[key];
				if (typeof value === "string" && value !== "") text += (text ? "\n" : "") + value;
				else if (Array.isArray(value)) {
					for (const part of value) {
						if (typeof part === "string") text += (text ? "\n" : "") + part;
						else if (part && typeof part.text === "string") text += (text ? "\n" : "") + part.text;
					}
				}
			}
			return text;
		};

		const nodeTimestamp = (node) => {
			for (const source of [node?.data, node]) {
				if (!source || typeof source !== "object") continue;
				for (const key of ["createdAt", "created_at", "startedAt", "startTime", "timestamp", "time"]) {
					const value = source[key];
					if (typeof value === "number" && Number.isFinite(value)) return value;
					if (typeof value === "string") {
						const parsed = Date.parse(value);
						if (Number.isFinite(parsed)) return parsed;
					}
				}
			}
			return null;
		};

		/** Which turn a turnTail occurrence was rendered for. The contract hands the
		 * entry a TurnLocation whose `.turn` is the numeric id the store indexes
		 * (TurnTailOwnerProps); a bare number is accepted too, since that is what
		 * the tail node's own `data.turn` carries and a runner forwarding it must
		 * keep working. null = the entry cannot scope itself to one turn, so it
		 * stays hidden instead of reading the whole session (the pre-fix bug: one
		 * turn's files lighting up under every other turn's tail). */
		const readTurnId = (turn) => {
			if (typeof turn === "number") return Number.isFinite(turn) ? turn : null;
			if (turn && typeof turn.turn === "number") return Number.isFinite(turn.turn) ? turn.turn : null;
			return null;
		};

		/** Facts about the comfy_* work of exactly ONE turn: the turn whose tail this
		 * slot occurrence renders under. The host hands a turnTail entry its
		 * TurnLocation (contract TurnTailOwnerProps: turn/seq/openFile) and the chat
		 * store answers `snapshot.locations.getTurn(numericTurnId)` with that turn's
		 * node keys — the same scoping the host's own lastContent() uses — so nothing
		 * in here ever reads another turn's nodes and an older turn's strip can never
		 * light up with a newer turn's files. Two host-shape facts the first draft
		 * got wrong and that the fixtures now pin: the nodes store is a
		 * MutableChatNodeStore, NOT a Map (duck-type the .get), and a tool result's
		 * text lives on the tool-call node's data.root (kind "tool-result", with
		 * content/callId/name/time), not on an assistant step's tool-call blocks
		 * (those carry no result text at all).
		 * Returns null when the store or the turn id is unusable — "no facts" —
		 * which is deliberately distinct from { comfy:false } = "this turn ran no
		 * comfy_* tool". hasResult says whether a comfy result text was visible:
		 * visible-but-pathless means the run saved nothing (show no strip, do NOT
		 * fall back to a time window); not-yet-visible is the streaming case the
		 * time window exists for. lastTurn mirrors the host's own
		 * timeline.turnOrder.at(-1) test: the wide no-anchor band is only defensible
		 * for the session's newest turn. prevTime (0.4.0 t23, F-34) is the same probe
		 * run on the PREVIOUS turn of timeline.turnOrder — the newest timestamp found
		 * there, or null when this is the first turn or that turn carries nothing
		 * timeable. The live group uses it as its lower bound instead of a fixed slack. */
		const extractComfyTurn = (snapshot, turnId) => {
			if (!snapshot || typeof snapshot.nodes?.get !== "function") return null;
			if (!Number.isFinite(turnId) || typeof snapshot.locations?.getTurn !== "function") return null;
			const keys = snapshot.locations.getTurn(turnId);
			if (!Array.isArray(keys)) return null;
			const paths = [];
			let comfy = false;
			// 重抽按钮只对「可回放的 comfy_* 工具」有意义：TTS 已改由 comfy_tts_form + 直跑矩阵完成，
			// 它的回合没有可回放的调用（真机 m02190①：表格后面还挂着两颗无效的重抽按钮）。
			let retryable = false;
			/* 0.9.4 #21（队长裁定 #R-8 = 方案 A）：新增一条与 retryable 完全【分离】的事实 cardTurn ——
			   「这一回合里有一张真的物化出来的扩图卡」。retryable 本身一字未改（它回答的是「这回合有没有
			   可回放的 comfy_ 调用」，0.7.0 需求① 那四个生成类工具的白名单语义原样保留），cardTurn 只回答
			   「这一回合的重抽入口在不在卡里」。闸门在下面的 ComfyRetryActions（同一文件里 facts 的唯一消费者）
			   从 retryable 改成 retryable && !cardTurn ⇒ 卡片回合不再在会话底部挂「再次重抽 / 改变提示词重抽」，
			   因为卡里本来就有两个重抽入口（同一张卡上的 data-outpaint-redraw，取值 "same" 与 "prompt"），
			   底部这组对扩图回合做的是什么：「再次重抽」＝直跑本回合上一次那条 comfy 调用（POST /comfyui/retry，
			   不再经过模型），「改变提示词重抽」＝发一句预设语让模型重新生成 —— 后者对扩图来说是一条【新的
			   comfy_outpaint 调用】= 另一张卡（见 #20 那条口径），不是「这张卡再抽一轮」。
			   判据两半，缺一不可（都由【本回合】的节点喂）：
			   ① 出现过 name === "comfy_outpaint" 的 comfy_ 调用 —— 就是上面 OUTPAINT_FORM_TOOL_NAME 那个值；
			   ② 同一回合里有一个 kind === "comfyui-outpaint-form"（= OUTPAINT_FORM_NODE_KIND）且 data
			      是对象的节点。那个节点就是 comfyOutpaintFormDefinition 的 buildViewNode 交出的【可见卡节点】
			      （visibility:"visible" + data:value 那条分支），它的 data 正是该回合 location store 发布的
			      OUTPAINT_FORM_NODE_KIND 值（同 Definition 的 buildLocationData：value 为 null 时根本不发布）；
			      store 里没值时 buildViewNode 只交 visibility:"hidden" + data:null 的占位，而本函数循环开头那行
			      `if (!data) continue` 本来就会跳过它 ⇒ 第②半不成立。⇒「那次 comfy_outpaint 调用失败所以不出卡」
			      （0.9.0 t31 的失败过滤）这类回合并不会被误关掉：它没有可见卡、也就没有卡内重抽入口，
			      底部那组照旧留着。
			   为什么这里写死两个字符串字面量、不直接引用上面那两个常量：extractComfyTurn 被别的测试夹具用
			   new Function 求值，注入表是固定的（tests/verify-gallery-actions.mjs 只喂 GALLERY_TOOL_NAMES /
			   parseSavedPaths / blockText / nodeTimestamp；tests/gallery_fixture_test.cjs 那张表更小，
			   而那份夹具不在本卡可改范围）。凭空多一个裸常量 = 在别人夹具里 ReferenceError。
			   同源改由钉锁：tests/verify-0.9.3-client.mjs 与 tests/verify-gallery-actions.mjs 都断言这两个
			   字面量与 OUTPAINT_FORM_TOOL_NAME / OUTPAINT_FORM_NODE_KIND 的声明值一字不差，改常量不改这里就红。
			   已知代价（写清，不藏）：一个回合里【既】有 comfy_generate 之类的调用、【又】物化了扩图卡时，
			   底部重抽组会一起消失（判据是回合级的）。这种混合回合本轮不按工具拆开处理 —— 拆开要让 facts
			   带 per-tool 明细，闸门与五处 GALLERY_TOOL_NAMES 用法都得跟着改；用户侧仍然能直接再说一句重抽，
			   卡内两个入口也还在。已作为观察项写进交付说明。 */
			const CARD_FORM_TOOL_NAME = "comfy_outpaint"; // 与上面 OUTPAINT_FORM_TOOL_NAME 同源，钉在两支测试里
			const CARD_FORM_NODE_KIND = "comfyui-outpaint-form"; // 与上面 OUTPAINT_FORM_NODE_KIND 同源，同上
			let cardFormCall = false;
			let cardFormPublished = false;
			let hasResult = false;
			let time = null;
			const noteTime = (value) => {
				const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
				if (Number.isFinite(ms) && (time === null || ms > time)) time = ms;
			};
			for (const key of keys) {
				const node = snapshot.nodes.get(key);
				const data = node && node.data;
				if (!data) continue;
				let nodeComfy = false;
				let nodeRetryable = false;
				const consider = (candidate) => {
					if (!candidate || typeof candidate !== "object") return;
					const name = typeof candidate.name === "string" ? candidate.name
						: typeof candidate.call?.name === "string" ? candidate.call.name : "";
					if (!name.startsWith("comfy_")) return;
					nodeComfy = true;
					// 0.7.0 需求①：只有那四个【真能重抽】的生成类工具才算可重抽。原来写的是
					// 「不是 comfy_tts_form 就 true」，于是 comfy_inspect（只读表单，没有可回放的调用）
					// 也会让整回合挂上「再次重抽 / 改变提示词重抽」两个按钮 —— 点了重放的是 inspect。
					// 白名单就是画廊那一套 GALLERY_TOOL_NAMES（同一批工具、同一批标签）。
					if (GALLERY_TOOL_NAMES.has(name)) nodeRetryable = true;
					/* 0.9.4 #21 判据①：卡工具的调用名。注意它【不】动 nodeRetryable / retryable ——
					   comfy_outpaint 仍在 GALLERY_TOOL_NAMES 里，retryable 的语义一字未改（队长 acceptance ③：
					   不许把 retryable 本身改成 false），关掉底部那组靠的是下面那条独立事实。 */
					if (name === CARD_FORM_TOOL_NAME) cardFormCall = true;
					// Result-shaped candidate = the tool already answered. Even when its
					// text names no file (a failed run) this turn produced nothing to show,
					// and the time-window band must NOT run on top of that.
					if (candidate.kind === "tool-result" || candidate.content !== undefined || candidate.isError !== undefined) hasResult = true;
					paths.push(...parseSavedPaths(blockText(candidate)));
					noteTime(candidate.time);
					noteTime(candidate.callTime);
				};
				if (node.kind === "tool-call") consider(data.root);
				/* 0.9.4 #21 判据②：本回合有没有【可见的】扩图卡节点。data 为 null 的隐藏占位节点在上面
				   `if (!data) continue` 已经被跳过，所以走到这里的一定是 buildViewNode :871-881 那条
				   visibility:"visible" + data:value 的分支 ⇒ 等价于「该回合 store 里发布了
				   OUTPAINT_FORM_NODE_KIND 的 value」。 */
				if (node.kind === CARD_FORM_NODE_KIND && typeof data === "object") cardFormPublished = true;
				if (Array.isArray(data.blocks)) {
					for (const block of data.blocks) consider(block);
				}
				if (nodeRetryable) retryable = true;
				if (nodeComfy) {
					comfy = true;
					noteTime(nodeTimestamp(node)); // host nodes carry no top-level time; keep the probe as a fallback
				}
			}
			const turnOrder = snapshot.timeline && Array.isArray(snapshot.timeline.turnOrder) ? snapshot.timeline.turnOrder : null;
			/* F-34（t23）：顺手量一下【前一回合】的收尾时间，给实时组的下界用。一轮里最晚的那条
			时间就是它的收尾时刻（tool-result 的 time/callTime 也在探测范围内）。没有前一轮、
			或那一轮压根没时间 → null，调用方退回固定余量。 */
			const maxTurnTime = (nodeKeys) => {
				let best = 0;
				for (const key of Array.isArray(nodeKeys) ? nodeKeys : []) {
					const node = snapshot.nodes.get(key);
					const stamps = [nodeTimestamp(node)];
					const data = node && node.data;
					if (data && data.root && typeof data.root === "object") stamps.push(Number(data.root.time) || 0, Number(data.root.callTime) || 0);
					if (data && Array.isArray(data.blocks)) {
						for (const block of data.blocks) stamps.push(Number(block && block.time) || 0, Number(block && block.callTime) || 0);
					}
					for (const ms of stamps) if (Number.isFinite(ms) && ms > best) best = ms;
				}
				return best;
			};
			let prevTime = null;
			if (turnOrder !== null) {
				const at = turnOrder.indexOf(turnId);
				const prevTurnId = at > 0 ? turnOrder[at - 1] : NaN;
				if (Number.isFinite(prevTurnId)) {
					const best = maxTurnTime(snapshot.locations.getTurn(prevTurnId));
					if (best > 0) prevTime = best;
				}
			}
			return { comfy, retryable, cardTurn: cardFormCall === true && cardFormPublished === true, paths: [...new Set(paths)], hasResult, time, prevTime, lastTurn: turnOrder === null ? false : turnOrder[turnOrder.length - 1] === turnId };
		};

		/** useChat is a store subscription (useSyncExternalStore underneath): the
		 * host's own selectors return primitives, so the per-turn facts are encoded
		 * into a short string here and decoded in the component. A fresh object per
		 * call would re-render and re-fetch on every tick. */
		const GALLERY_SIG_UNAVAILABLE = "u"; // store or turn id unusable → render nothing
		const GALLERY_SIG_NO_COMFY = "n"; // this turn ran no comfy_* tool → render nothing
		const GALLERY_SIG_EMPTY = "e"; // result visible, nothing saved → render nothing, no time band
		const gallerySignature = (facts) => {
			if (facts === null) return GALLERY_SIG_UNAVAILABLE;
			if (facts.comfy !== true) return GALLERY_SIG_NO_COMFY;
			if (facts.paths.length === 0 && facts.hasResult) return GALLERY_SIG_EMPTY;
			return `y|${Number.isFinite(facts.time) ? facts.time : -1}|${facts.lastTurn ? 1 : 0}|${facts.hasResult ? 1 : 0}|${Number.isFinite(facts.prevTime) ? facts.prevTime : -1}|${facts.paths.join(",")}`;
		};
		const readGallerySignature = (signature) => {
			const empty = { comfy: false, paths: [], hasResult: false, time: null, prevTime: null, lastTurn: false };
			if (typeof signature !== "string" || !signature.startsWith("y|")) return empty;
			const parts = signature.split("|");
			if (parts.length !== 6) return empty; // a path containing the delimiter: degrade to no strip
			const time = Number(parts[1]);
			const prevTime = Number(parts[4]);
			return {
				comfy: true,
				hasResult: parts[3] === "1",
				time: Number.isFinite(time) && time >= 0 ? time : null,
				prevTime: Number.isFinite(prevTime) && prevTime >= 0 ? prevTime : null,
				lastTurn: parts[2] === "1",
				paths: parts[5] === "" ? [] : parts[5].split(","),
			};
		};

		/** Match saved-absolute paths to asset rows by trailing path suffix. */
		const matchAssetRows = (paths, items) => {
			const rows = [];
			const seen = new Set();
			/* 0.8.7 t9：同一件事的另一半——保存到会话后服务端把 tmp 那一行改写成会话行（path → 会话副本，
			savedFrom 记下 tmp 原件），而锚点（回执 paths、工具回执解析出的 Saved:）说的还是 tmp 那串 ⇒
			只按 path 精确/后缀匹配，交付行也会在账本重拉后一起消失。所以先在【精确 savedFrom】这一轮把锚点
			认回来：每个 anchor 只产出一行，命中行的 path 一并记进 seen，后面两轮不会再重复出格。
			行里没有 savedFrom 时这一轮一个匹配都不产生 ⇒ 下面两轮的顺序与结果一字不变
			（含「同一文件的两种拼写 = 两行」那条既有钉），也不改 row.path、不新增请求。 */
			for (const anchorPath of paths) {
				if (seen.has(anchorPath)) continue;
				const alias = items.find((item) => item && typeof item.savedFrom === "string" && item.savedFrom === anchorPath);
				if (alias) {
					seen.add(anchorPath);
					seen.add(alias.path);
					rows.push(alias);
				}
			}
			for (const item of items) {
				if (!item || typeof item.path !== "string") continue;
				if (paths.includes(item.path) && !seen.has(item.path)) {
					seen.add(item.path);
					rows.push(item);
				}
			}
			for (const savedPath of paths) {
				if (seen.has(savedPath)) continue;
				const normalized = savedPath.replace(/\\/g, "/");
				const hit = items.find((item) => item && typeof item.path === "string" && item.path.replace(/\\/g, "/").endsWith(normalized));
				if (hit) {
					seen.add(savedPath);
					rows.push(hit);
				}
			}
			return rows;
		};

		/** Fallback: rows whose mtime falls in [anchorTime − before, anchorTime + after]. */
		const windowAssetRows = (items, anchorTime, beforeMs, afterMs) => {
			if (!Number.isFinite(anchorTime)) return [];
			return items.filter((item) => item && Number.isFinite(item.mtime) && item.mtime >= anchorTime - beforeMs && item.mtime <= anchorTime + afterMs);
		};

		const KIND_MEDIA_ICON = { video: "🎬", audio: "♪" };

		/* 0.3.0 t4 (需求 11)：galleryPosition=dialog 时，回合尾画廊额外挂一组「实时」窗格 —— 本次运行
		刚产出、还没被资产扫描收录的文件（来自模块级实时 store）。纯函数、可单测：artifacts 是 merge
		维护的产物带，knownPaths 是已归档条目的 path 集合。只按【精确 path】去重，不按 basename ——
		同名不同路径是两张合法文件，按名字去重会把真图藏掉。非媒体文件不出卡（它们在 strip 模式下本来
		就是文字 chip）；这里没有分辨率可查（SSE 不带宽高），所以宽度交给 tileBoxOf 的 1:1 兜底。 */
		/* 0.4.0 t10 (F-01)：实时组要不要出，是个纯判断，单独拎出来才测得到。live store 是
		【会话全域 + 产物带时间窗（0.9.4 I-c 起 25 分钟，之前是 10 分钟）】，不是回合级的；宿主对每一回合都挂一个 turnTail occurrence
		（见 ComfyTurnGallery :3058-3064 记的那次同类 bug），所以只有「本会话最新那一回合」才
		有资格挂未归档产物，否则上一回合尾巴下会挂出这一轮的图，而那块容器 title 写的是「本回合
		生成的 ComfyUI 产物」。宽时间带兜底早就按 facts.lastTurn 收口（:3270），这里同一道门。 */
		/* 0.4.0 t24 (F-40)：只认「最新那一回合」漏掉了【正在生成的那一回合】—— 真机症状是首轮生图时
		整个画廊不出现。宿主是在 turn/end 才把回合登记进 timeline.turnOrder（真机日志 session-f3f07704
		里回合的 turn/end 记录在 seq 32-34，回合内的事件全在它之前），所以在飞回合的 turnOrder 末项不是
		它自己 ⇒ lastTurn 恒假；同一时刻它也还没有 tool-result ⇒ facts.hasResult === false。于是门放宽成
		「dialog 且（最新回合 或 本轮还没有 tool-result）」，后者就是在飞；已交付的旧回合两条都不满足
		（hasResult 为真、又不是末项），不会误挂。这条判据不猜任何时间窗。注意：turnOrder 的登记时机我是
		从日志与现象推出来的，这个沙箱里读不到宿主 app.asar 下的源码，别当成宿主源码级结论。 */
		/* 0.5.0 t4：第四个实参 inlineTurn —— 这一回合自己那一格内联画廊已经在会话流里画出来了
		（ComfyInlineGallery 挂载时认领）。真就把这一回合的实时行收起：同一批图不该在一屏里出现两次，
		而内联那一格比这里快、比这里准（它就是按 callId / 本轮 attempt 作用域配的）。假值（内联画廊没
		挂上、或这一回合没有生成工具）时，整条判据跟 0.4.x 一字不差。 */
		const liveGroupVisible = (galleryPos, lastTurn, hasResult, inlineTurn) =>
			galleryPos === "dialog" && inlineTurn !== true && (lastTurn === true || hasResult === false);

		/* 0.4.0 t24 (F-39)：实时组不再是「摊平成一组塞进本回合那一行」。真机症状是重抽的新一批图
		挤到上一回合图片行的尾巴（直跑重抽不开新回合，宿主就不给这批图单独挂一块），而整组只有一个
		「未归档 N」，N 还跟实际格数对不上。现在按【作业组】各成一行：小标题 + 该组的格子。去重要问
		两边——本回合已交付 items 的 path，以及本会话回执的 receiptImagePaths(receipts)（那几张已经
		被回执锚定渲染过一次，实时行再挂一遍就是同一 path 出现两次）。limit 是【所有实时行的总格数】，
		按组顺序分配；某组全被去重掉就不出这一行（不留只有标题的空行）。标题里的数字由调用方按
		row.items.length 现拼，所以它永远等于这一行真正渲染的格数。 */
		const liveRowsForGroups = (groups, deliveredPaths, receiptPaths, limit, options = {}) => {
			const known = new Set();
			for (const path of Array.isArray(deliveredPaths) ? deliveredPaths : []) {
				if (typeof path === "string" && path !== "") known.add(path);
			}
			for (const path of Array.isArray(receiptPaths) ? receiptPaths : []) {
				if (typeof path === "string" && path !== "") known.add(path);
			}
			const cap = Number(limit);
			const rows = [];
			let used = 0;
			for (const group of Array.isArray(groups) ? groups : []) {
				if (!group || typeof group !== "object") continue;
				if (Number.isFinite(cap) && cap > 0 && used >= cap) break;
				const items = liveAssetItems([group], known, Number.isFinite(cap) && cap > 0 ? cap - used : 0);
				if (items.length === 0) {
					/* 重抽块要「点完立刻出现」：作业刚建、第一张还没落盘时也给一行（带 pending 标记），
					   这样用户能分清「没反应」和「正在出图」。工具组不开这个口子（避免空窗格）。 */
					if (options.keepEmptyRunning === true && group.running === true) rows.push({ workflow: typeof group.workflow === "string" ? group.workflow : "", running: true, items: [], pending: true, total: Number(group.total) || 0 });
					continue;
				}
				for (const item of items) known.add(item.path);
				used += items.length;
				rows.push({ workflow: typeof group.workflow === "string" ? group.workflow : "", running: group.running === true, items, total: Number(group.total) || 0 });
			}
			return rows;
		};

		/* 标题措辞钉在两处之外的一处：在飞的作业说「正在生成」，跑完但还没被资产扫描收录的说
		「本次运行 · 未归档」。这里【不写「重抽」】—— 一组刚落盘的未归档产物也可能是普通回合刚跑完的
		那一批，只有插件回执卡才有资格说「重抽」。workflow 缺值就不拼后缀，别写出「 · 」。 */
		const liveRowHeading = (row) => {
			const name = row && typeof row.workflow === "string" && row.workflow !== "" ? ` · ${row.workflow}` : "";
			return row && row.running === true ? `正在生成${name}` : `本次运行 · 未归档${name}`;
		};

		const liveAssetItems = (artifacts, knownPaths, limit) => {
			const rows = [];
			const seen = new Set();
			for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
				if (!artifact || !Array.isArray(artifact.files)) continue;
				for (const file of artifact.files) {
					if (typeof file !== "string" || seen.has(file) || knownPaths.has(file)) continue;
					const kind = IMAGE_EXT_RE.test(file) ? "image" : VIDEO_EXT_RE.test(file) ? "video" : AUDIO_EXT_RE.test(file) ? "audio" : "";
					if (kind === "") continue;
					seen.add(file);
					rows.push({ path: file, name: fileBaseOf(file), kind, live: true, workflow: artifact.workflow || "" });
					if (rows.length >= limit) return rows;
				}
			}
			return rows;
		};

		/* t18（需求 11 现场补充 · 用户反馈「生成过程中看不到，回合结束才出现在对话里」）：dialog 的实时组
		此前只读 merge 维护的产物带，而产物带只在一次抽【完抽】（state==="done"）时才建
		（artifactFilesOf 也这么判），所以生成过程中这一组基本是空的。这里把【job 自带的 files】
		并进同一条来源链：liveAssetItems 一直按【精确 path】去重，两个来源叠起来不会重复出卡，
		在飞（非终态）那一组还带 running 标记，给下面的时间过滤开口子。
		服务端现状（0.4.x 第四轮起）：job 建出来时 files: []，但每张文件落地时 lib/runtime.js 的
		publishLandedFiles 会 bus.update 追加 files，作业记录上还带着 sessionId / turnId / origin
		（busJobAttribution）。所以「逐张出图」是真的逐张：一张落地一帧推进带，不用等整条抽完。
		客户端这一半（dock 在 dialog 下出图）见 ComfyProgress 的 tileSources。 */
		const groupAttr = (value) => (typeof value === "string" ? value : Number.isFinite(value) ? String(value) : "");
		const liveFileSources = (jobs, artifacts) => {
			const groups = [];
			for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
				if (!artifact || !Array.isArray(artifact.files) || artifact.files.length === 0) continue;
				groups.push({
					workflow: artifact.workflow || "",
					when: Number(artifact.endedAt) || 0,
					running: false,
					// t2：merge 已经把 sessionId / turnId 归一成字符串挂在产物条目上（旧服务端是空串）。
					// 0.5.0 t4：origin 也从作业上原样带过来（产物带从今天起收进终态重抽那条，见 merge
					// 那段）——下面 liveGroupsOwned 的规则 1 正是靠它把重抽批次挡在回合尾实时行之外。
					sessionId: groupAttr(artifact.sessionId),
					turnId: groupAttr(artifact.turnId),
					origin: groupAttr(artifact.origin),
					// 0.5.0 真机 m03038③：重抽实时块要跟首轮内联画廊一样「先铺格、落一张顶一格」，
					// 所以这一组必须带着这一轮的抽张总数。0.7.1 需求①（docs/0.7.1-design.md §1.2 P6 /
					// §1.5-4）：merge 往产物带上写的是【平铺】的 total / index（见 merge 那段），不是作业上
					// 那个 attempt 对象 —— 只读 artifact.attempt.total 会让产物带来源的组永远 total=0，
					// 重抽实时行的占位格就永远不预扩（回合尾那个块的 slotCount 拿的是 max(total, 已落盘, 1)）。
					// 两种形状都认：在飞作业带的 attempt 优先，没有就吃平铺字段。
					total: Number(artifact.attempt?.total ?? artifact.total) || 0,
					retryBatch: groupAttr(artifact.retryBatch),
					files: artifact.files,
				});
			}
			for (const job of Array.isArray(jobs) ? jobs : []) {
				if (!job || !Array.isArray(job.files)) continue;
				const files = job.files.filter((file) => typeof file === "string" && file.trim() !== "");
				// 终态判定跟 isTerminal（文件上面那组 helper）用同一组字面值：没完的 job 一定是
				// 【正在跑的这一轮】，时间锚不该把它藏掉。
				const terminal = job.state === "done" || job.state === "error" || job.state === "canceled";
				/* 真机 m02190③（第三轮）：在飞但还没落盘的作业以前直接跳过 ⇒ 组都不存在，
				   回合尾连一行「重抽 · 正在生成（0）」都出不来，用户点完「再次重抽」看起来毫无反应，
				   直到最后一批图落盘才突然出现。保留空组给 liveRowsForGroups 的 keepEmptyRunning 用；
				   其它消费者（dock 窗格、内联画廊）按 files 取条目，空组不会多出任何格子。 */
				if (files.length === 0 && !terminal) {
					/* 只有重抽作业需要这条空行：工具路径的「本次运行」由内联画廊的占位格负责，
					   这里给所有在飞作业都造空组只会让辅助函数对脏输入的返回值变脏。 */
					if (groupAttr(job.origin) !== "retry") continue;
					groups.push({
						workflow: job.workflow || job.label || "",
						when: Number(job.endedAt) || Number(job.startedAt) || 0,
						running: true,
						sessionId: groupAttr(job.sessionId),
						turnId: groupAttr(job.turnId),
						origin: groupAttr(job.origin),
						total: Number(job.attempt && job.attempt.total) || 0,
						retryBatch: groupAttr(job.retryBatch),
						files: [],
					});
					continue;
				}
				if (files.length === 0) continue;
				groups.push({
					workflow: job.workflow || job.label || "",
					when: Number(job.endedAt) || Number(job.startedAt) || 0,
					running: !terminal,
					sessionId: groupAttr(job.sessionId),
					turnId: groupAttr(job.turnId),
					origin: groupAttr(job.origin),
					total: Number(job.attempt && job.attempt.total) || 0,
					retryBatch: groupAttr(job.retryBatch),
					files,
				});
			}
			return groups.sort((first, second) => second.when - first.when);
		};

		/* t2-D：归属判定（跟下面的时间过滤是两道门，谁也替代不了谁）。
		服务端（t1）给每条 bus job 标 sessionId / turnId / origin，merge 归一成字符串，产物条目也带上
		同名字段，所以两条来源到这儿都带着它们（旧服务端一律是空串）。自上而下的规则：
		1) origin === "retry" → 丢。重抽的产物只由回执卡（receipt.paths）展示，实时组再挂一遍就是
		   「上一轮重抽的图又冒出来」（F-39 的延伸）。回执卡那侧不受这里影响。
		2) 组带的 sessionId 与本会话都已知且不等 → 丢。这就是「切到别的会话，带临时标的画廊出现在
		   旧会话」那条：别的会话的作业哪怕时间上落在本回合附近，也不许挂到本回合尾巴下面。
		3) 组带了 turnId → 只有跟本回合 id 相等才留。客户端直跑重抽把宿主回合号作为 turnId 字符串
		   POST 给服务端（ComfyRetryActions 那条 jsonPostStatus），所以这一支是精确匹配；工具路径的
		   turnId 恒为空串（宿主不给），落到 4)。
		4) 组没有 turnId → 只认【还在跑】的组：跑着的作业必然属于当前这屏正在进行的回合。已结束又
		   没有回合标记的（工具路径跑完的那些）不在这里放行 —— 它们的文件此时已经在交付产物里
		   （liveAssetItems 按精确 path 去重），再挂一份就是多余的「临时」卡。
		5) sessionId / turnId / origin 三个全缺（旧服务端）→ 整组原样放行，退化回 t23 的时间带过滤。
		注意：能进 live.jobs 的作业已经按当前会话过滤过一层（store 的 liveScopedFor），但产物条目来自
		产物带时间窗（0.9.4 I-c 起 25 分钟，比在飞列表老得更多）—— 窗口越宽这一层越不能省。
		而且 dock 那条链能不能申报到 sessionId 取决于宿主给不给这个槽
		的 inject（不给就只是继承模块 scope）—— 所以这一层判定不能省。 */
		const liveGroupsOwned = (groups, sessionId, turnId) => {
			const rows = Array.isArray(groups) ? groups : [];
			const wantSession = groupAttr(sessionId);
			const wantTurn = groupAttr(turnId);
			const kept = [];
			for (const row of rows) {
				if (!row || typeof row !== "object") continue;
				const ownSession = groupAttr(row.sessionId);
				const ownTurn = groupAttr(row.turnId);
				const ownOrigin = groupAttr(row.origin);
				if (ownSession !== "" && wantSession !== "" && ownSession !== wantSession) continue;
				if (ownTurn !== "") {
					// 重抽作业只要带 turnId，就归它自己那一回合（回合尾的「本次运行」行）。
					// 不按 origin 一刀切：0.4.x 把它整个剔掉，于是直跑重抽要等回执落定才见图
					// （真机 m02190③：点完重抽，画廊要全部跑完才出现）。
					if (ownTurn === wantTurn) kept.push(row);
					continue;
				}
				if (ownOrigin === "retry") continue; // 没有 turnId 的重抽作业无法归属，留给回执块
				if (ownSession === "" && ownOrigin === "") {
					kept.push(row);
					continue;
				}
				if (row.running === true) kept.push(row);
			}
			return kept;
		};

		/* t18：串轮过滤。实时带是【会话全域 + 25 分钟窗口】（0.9.4 I-c：LIVE_ARTIFACT_WINDOW_MS 从 10min
		抬到 25min，带里因此更可能压着上一回合的产物），同一会话里上一回合的产物也在里面，
		而容器 title 写的是「本回合生成的 ComfyUI 产物」—— 上一轮的图挂到这一轮尾巴下面就是假证据。
		（t10 F-01 修的是【哪一回合有资格挂】，这条修的是【挂进来的条目得属于这一轮】，两道门叠用。）
		锚优先取 facts.time（store 里这一回合 comfy 节点的时间）；留 LIVE_ANCHOR_BEFORE_MS 的余量是
		因为节点时间与文件落盘时间有偏差，而且 facts.time 完全可能记的是节点【完成】时刻 —— 比它早
		开跑、先落盘的那几抽不能被藏掉。没有真锚时退一步：只认「最近一批」，即最新一枚往前
		LIVE_NO_ANCHOR_SPAN_MS 以内的，再早一律藏掉（宁可少挂，不串轮）。
		0.9.4 I-c（docs/0.9.4-exploration.md §B 第 13/14 行）两条分开裁定：
		- LIVE_NO_ANCHOR_SPAN_MS 旧值 90_000 → RUN_BAND = COUNT_MAX(8) × 作业上限(15min) + 收尾
		  余量(2min) = 7_320_000（122 分钟；0.9.4 I-e 把基数从扩图表单窗的 4 抽纠正为工具路 lib/settings.js
		  的 COUNT_MAX = 8，见 INLINE_SCOPE_OPEN_MS 那段注释）。这条「最近一批」的跨度在旧作业时代够用（一次
		  会话几抽也就一分多钟），但多抽是【顺序】提交（docs/0.9.x-backlog.md:254）：无真锚时 newest 是已落盘
		  的最新一枚，跨度按真实运行时长放宽之前，早落盘的那几抽会被这条 90s 网剪掉 —— 与 #20 那条「内联画廊
		  只挂 1 轮」是两回事，这条剪的是【本回合内部】的前几抽（选 5–8 抽时尤其明显）。
		- LIVE_ANCHOR_BEFORE_MS 故意【保持 120_000，不跟着抬】：它是【下界】余量（主路下界另有前一回合
		  收尾时间，见下面 F-34 那段），放宽只会把上一回合的产物挂进本轮，正是 t19 那条 finding 的场景。
		  它过去与 INLINE_SCOPE_OPEN_MS「同档」只是数值巧合，那条同档钉已按此拆开。 */
		const LIVE_ANCHOR_BEFORE_MS = 120_000;
		const LIVE_NO_ANCHOR_SPAN_MS = 7_320_000; // RUN_BAND：COUNT_MAX(8) × 15min + 2min
		const liveGroupsForTurn = (groups, anchorTime, previousTurnTime) => {
			const rows = Array.isArray(groups) ? groups : [];
			const stamp = Number(anchorTime);
			/* F-34（t23）：下界优先取【前一回合的收尾时间】，不再用固定 120s 余量。回合是串行的，
			上一轮的文件必然早于它自己那条 tool-result 的时间戳，所以这里【不留余量】—— 留了就会把
			「间隔 30s 连跑两轮」的上一轮产物挂进本轮（这正是 t19 那条 finding 的场景）。拿不到前
			回合时间才退回 LIVE_ANCHOR_BEFORE_MS（节点时间与落盘时间可能有偏差，见上面那段）。
			running 的作业仍然无条件保留：在飞的这一条属于本轮。 */
			const prev = Number(previousTurnTime);
			const floor = Number.isFinite(prev) && prev > 0 ? prev : stamp - LIVE_ANCHOR_BEFORE_MS;
			if (Number.isFinite(stamp) && stamp > 0) return rows.filter((group) => group.running === true || (Number(group && group.when) || 0) >= floor);
			let newest = 0;
			for (const group of rows) newest = Math.max(newest, Number(group && group.when) || 0);
			if (newest <= 0) return rows;
			return rows.filter((group) => group.running === true || (Number(group && group.when) || 0) >= newest - LIVE_NO_ANCHOR_SPAN_MS);
		};

		/* 0.4.0 t23（用户裁决：直跑重抽用「插件回执」代替伪造的工具卡片）。t21 把「再次重抽」
		改成 POST /comfyui/retry，t22 在服务端落了回执存储 + GET /comfyui/receipts?sessionId=…
		（{ receipts: [...] }，新的在前，最近 50 条）。直跑不产生对话事件，所以画廊自己去读回执：
		回执卡挂在这一回合画廊的最前面，并把回执里的 paths 当作【最高优先级】的图片锚点。
		下面这组是纯函数（不碰 DOM、不发请求），fixture 直接喂它们。 */
		const RECEIPT_MAX_CARDS = 4; // 一个回合最多挂 4 张回执卡：连点多次也不该把那一行撑爆

		/* 服务端当前把 turnId 存成字符串（lib/routes/retry.js 只认 string 的 body.turnId），
		宿主给的 turnId 却是数字 ⇒ 两边都 String() 之后再比，路由哪天放宽成数字也不用回来改这里。 */
		const receiptTurnMatch = (receipt, turnId) => {
			if (!receipt || typeof receipt !== "object") return false;
			if (receipt.turnId === null || receipt.turnId === undefined || receipt.turnId === "") return false;
			if (turnId === null || turnId === undefined || turnId === "") return false;
			return String(receipt.turnId) === String(turnId);
		};

		/* startedAt/endedAt 是 ISO 字符串（lib/retry-store.js 用 new Date().toISOString()）；
		脏数据一律当 0（排序时沉底），不抛异常。 */
		const receiptStamp = (receipt) => {
			const parsed = Date.parse(String(receipt && receipt.startedAt));
			if (Number.isFinite(parsed)) return parsed;
			const raw = Number(receipt && receipt.startedAt);
			return Number.isFinite(raw) ? raw : 0;
		};

		/* 挑出属于这一回合的回执，按 startedAt【正序】排（契约：多个按 startedAt 正序，最老的在上）。
		超出条数上限时留最近的那几条，但顺序仍是正序。 */
		const pickReceipts = (receipts, turnId, limit) => {
			const rows = (Array.isArray(receipts) ? receipts : []).filter((receipt) => receiptTurnMatch(receipt, turnId));
			rows.sort((a, b) => receiptStamp(a) - receiptStamp(b));
			const cap = Number(limit);
			return Number.isFinite(cap) && cap > 0 && rows.length > cap ? rows.slice(rows.length - cap) : rows;
		};

		/* 回执里的 paths 就是锚点（直跑没有 Saved: 文本可解析）。ok:false 的回执一条路径都不给，
		所以失败的重抽只出文案、绝不出图；同一精确 path 只留一次。 */
		const receiptImagePaths = (receipts) => {
			const paths = [];
			for (const receipt of Array.isArray(receipts) ? receipts : []) {
				if (!receipt || receipt.ok !== true || !Array.isArray(receipt.paths)) continue;
				for (const file of receipt.paths) {
					if (typeof file !== "string" || file.trim() === "" || paths.includes(file)) continue;
					paths.push(file);
				}
			}
			return paths;
		};

		/* 锚点合并：回执 paths 在前，工具回执解析出的 Saved: 在后。去重按精确字符串 ——
		matchAssetRows 自己那层 seen 管的是【行】，不是锚点，两者不重叠。 */
		const mergeAnchorPaths = (primary, secondary) => {
			const out = [];
			for (const path of [...(Array.isArray(primary) ? primary : []), ...(Array.isArray(secondary) ? secondary : [])]) {
				if (typeof path !== "string" || path.trim() === "" || out.includes(path)) continue;
				out.push(path);
			}
			return out;
		};

		/* 0.4.x t6-B：空窗格的根因 —— 交付 items 与回执 receipt.paths 都可能在【本回合那次资产
		查询】里查不到对应的行：文件被删、路径改了根、状态与磁盘错位（t19/t20 那几轮正是这类）。
		以前这些 path 照样进渲染，画出来就是一格取不到图的「空窗格」（真机反馈：「展示形式有点
		怪异，有一个空窗格」）。现在渲染前统一过一遍【本回合已经拿到】的资产行 —— 就是那次
		GET /comfyui/assets 的同一份结果，不新增任何请求：查不到行的 path 一格都不出，
		过滤后为空的组连标题都不渲染。 */
		const assetRowIndexOf = (rows) => {
			const index = new Map();
			for (const row of Array.isArray(rows) ? rows : []) {
				if (!row || typeof row !== "object" || typeof row.path !== "string" || row.path.trim() === "") continue;
				if (!index.has(row.path)) index.set(row.path, row);
				/* 0.8.7 t9：保存到会话之后，服务端把 tmp 那一行【改写】成会话行（path → 会话副本、saved:true、
				savedFrom → tmp 原件），而客户端所有锚点（回执 paths、实时组 files、内联清单）说的还是 tmp 那串。
				账本一旦重拉（组件重挂载 / effect 重跑）就查不到行 ⇒ 重抽块被过滤空、连标题一起消失（真机 m00306）。
				这里给 tmp 原件补一个【别名键】，指向同一个 row 对象 ⇒ 锚点命中会话副本行，tmp 被清扫后图还在。
				savedFrom 缺失 / 空白 / 与 path 同名 ⇒ 一个额外键都不加；那个键已被先出现的行占着就不覆盖。
				row.path 一字不改，也不为此多发任何请求。 */
				if (typeof row.savedFrom === "string" && row.savedFrom.trim() !== "" && !index.has(row.savedFrom)) index.set(row.savedFrom, row);
			}
			return index;
		};
		const onlyAssetItems = (items, index) => (Array.isArray(items) ? items : []).filter((item) => item && typeof item.path === "string" && index.has(item.path));

		// 重抽产物按 path 换成资产行（这样它才能走 galleryCard 那套尺寸/灯箱）；查不到就没有那一格。
		const retryAssetRows = (receipts, index) => {
			const rows = [];
			for (const path of receiptImagePaths(receipts)) {
				const row = index.get(path);
				if (row !== undefined) rows.push(row);
			}
			return rows;
		};

		// t6-A：同一张图不能既在交付行又在重抽行 —— 重抽产物从交付 items 里按 path 剔掉。
		const excludePaths = (items, paths) => {
			const list = Array.isArray(items) ? items : [];
			const drop = new Set(Array.isArray(paths) ? paths : []);
			if (drop.size === 0) return list;
			return list.filter((item) => !(item && drop.has(item.path)));
		};

		const receiptClock = (value) => {
			const ms = Date.parse(String(value));
			if (!Number.isFinite(ms)) return "";
			const stamp = new Date(ms);
			const two = (n) => String(n).padStart(2, "0");
			return `${two(stamp.getHours())}:${two(stamp.getMinutes())}`;
		};

		/* 契约文案：成功 `重抽 · <workflow> · <count> 张 · <HH:MM> · seed <seedUsed>`；
		失败 `<workflow> · 重抽失败`（失败回执的 workflow 可能是 null，退成「重抽」两个字），
		错误文案由 receiptCard 单独画成红字第二行。时间拿不到就写 --:--，不猜。 */
		const receiptLine = (receipt) => {
			if (!receipt || typeof receipt !== "object") return "重抽 · 重抽失败";
			const name = typeof receipt.workflow === "string" && receipt.workflow !== "" ? receipt.workflow : "重抽";
			if (receipt.ok !== true) return `${name} · 重抽失败`;
			const count = Number(receipt.count);
			const clock = receiptClock(receipt.startedAt);
			const seed = receipt.seedUsed === null || receipt.seedUsed === undefined || receipt.seedUsed === "" ? "?" : String(receipt.seedUsed);
			/* 成功回执的 workflow 服务端一定会填；真缺了就写「未知工作流」，别让「重抽 · 重抽 · 3 张」
			这种复读机文案出现在卡上（失败行才用「重抽」两个字兜底）。 */
			const who = typeof receipt.workflow === "string" && receipt.workflow !== "" ? receipt.workflow : "未知工作流";
			return `重抽 · ${who} · ${Number.isFinite(count) ? count : 0} 张 · ${clock === "" ? "--:--" : clock} · seed ${seed}`;
		};

		/* Last-resort time anchor for turns whose store node exposes no timestamp
		 * field. The band deliberately starts a minute in the past: anchoring at
		 * "now" would sweep artifacts from EARLIER turns of this session into a
		 * strip that claims to show only this turn, and rows written seconds ago
		 * are normally already reachable through the Saved: paths channel.
		 * 0.9.4 I-c (docs/0.9.4-exploration.md §B rows 7/8, ruling #R-3 = RUN_BAND):
		 * the anchor stays at now−60s and the width is what moves.
		 * GALLERY_FALLBACK_BEFORE_MS 5*60_000 → RUN_BAND = COUNT_MAX(8) × job cap (15min) +
		 * closing margin (2min) = 7_320_000 (0.9.4 I-e, R-c correction: the draw basis is
		 * the tool-path COUNT_MAX from lib/settings.js, NOT the outpaint form's countMax=4);
		 * the upper edge comes from
		 * GALLERY_WINDOW_AFTER_MS, also RUN_BAND. Old band was [now−6min, now−50s]:
		 * a 15-minute job (two-pass video ≈30min, sequential 8-draw run ≈120min)
		 * writes its files far outside that net, so the fallback caught nothing for
		 * long jobs at all. §B row 7's 50-second hole — rows written during the last
		 * minute were excluded — is closed by widening AFTER, NOT by moving the
		 * anchor: moving the anchor to "now" is what re-opens the cross-turn leak this
		 * band was built to avoid.
		 * Cost, stated plainly: this net now reaches ≈123 minutes back, so a row from an
		 * EARLIER turn of the same session can fall inside it. What bounds that is three
		 * gates plus one scope — the band runs only for the session's newest turn, only
		 * while the receipt text is still missing, only after the narrower channels
		 * (anchors / receipt paths) matched nothing, and the row pool is the session's
		 * own asset list (`scope=session`). There is NO turn key to filter by: an asset
		 * row carries path/name/kind/size/mtime/sessionId/saved and nothing else
		 * (lib/assets.js:419-427), so a turn-stamp on those rows is the real fix if this
		 * exposure ever bites — that would be a lib/ route change, outside this card, and
		 * it is the same family as ruling #R-4. */
		const GALLERY_FALLBACK_ANCHOR_MS = 60_000; // anchor = now − 1min (deliberately NOT moved)
		const GALLERY_FALLBACK_BEFORE_MS = 7_320_000; // RUN_BAND: band ≈ [now−123min, now+121min]

		/* 0.5.0 t4（需求②）：内联画廊渲染器 —— 这一格长在【会话流】里，不在 composer dock。它是
		comfyGalleryDefinition（上面 live-draw helper 块里那条 A2 Definition）的 keyed 渲染器：
		Definition 在 turn/start 那一瞬就把节点挂出来（anchorSeq = turn/start.seq + 0.025 ⇒ 落在用户输入行
		之后、助手行之前），所以「回合一开始就有画廊」是真的，不是跑完才补。
		为什么非得另开一条 Definition：0.4.x 的 comfyui.gallery 挂在 conversation.chat.turnTail 上，而宿主
		那条 Definition 的 tailData 没有 turn/end 就返回 null（CHAT:11094-11116），结构上只可能出现在
		【已关闭】的回合尾巴上 —— 用户截图 1 的「生成过程中会话里没有画廊」就是这么来的。
		一轮（一次工具调用 / 一次直跑重抽）一行；占位格与实时产物走同一份 attempt 作用域（tileSlotsOf），
		落一张顶一格；点图走跟 dock、回合尾画廊同一份 assetLightbox。 */
		function ComfyInlineGallery(props) {
			/* 0.8.6 t5：多要一枚 useRef —— 事实表的重取要节流（同一会话里连续来带的重渲染
			   不能连发好几发列表请求），这个「上次是什么时候发的」只能挂在 ref 上，不是 state。 */
			const { useState, useEffect, useRef } = React;
			const nodeData = props && props.node && props.node.data ? props.node.data : null;
			const sessionId = props && typeof props.sessionId === "string" ? props.sessionId : "";
			const live = useLiveSnapshot(sessionId);
			// SSE 只给路径不给尺寸 → 尺寸从 img onLoad 的 naturalWidth/Height 补（跟 dock 同一套路子）。
			const [dims, setDims] = useState({});
			const [open, setOpen] = useState(null);
			const [galleryPos, setGalleryPos] = useState(getGalleryPosition);
			useEffect(() => subscribeGalleryPosition(setGalleryPos), []);
			/* 0.7.0 需求⑤：这一格里的「二采」按钮要往会话里发一句话，靠宿主 inject 进来的 sendUser
			（见 comfyui-inline-gallery 渲染器那条 inject）；宿主没给就没有这一枚按钮。 */
			const sendUser = props && typeof props.sendUser === "function" ? props.sendUser : null;
			/* 0.7.0 需求⑤：按钮还要知道这支视频是不是【已经】是二采结果（stage 2 就别再给一次）。
			整会话资产列表一次 GET（与回合尾画廊同款请求）→ assetStageMapOf 建 path→stage。
			请求失败留空表 ⇒ 全部按「未知」处理 ⇒ 按钮照旧出现：宁可多点一次（服务端会明说「该视频已是
			二采结果」），也不让按钮凭空消失。 */
			const [assetStages, setAssetStages] = useState(null);
			/* 0.8.0 验收①/③：还是那一次 GET，不新增请求 —— 顺手把 path→副本事实（服务端 attachThumbFacts
			   的七个键）也存下来。这一格的 item 是从 SSE 的路径拼出来的，没有资产行，全靠这张表才知道
			   「这一张有显示副本、原图在哪」。请求失败 ⇒ 空表 ⇒ 显示回退原图 raw、另存为/reveal 指向 path
			   自己，等于 0.7.8 的行为，绝不会因为表没到货就画不出图。 */
			const [assetThumbs, setAssetThumbs] = useState(null);
			/* 0.8.7 BUG①：这枚 state 必须先声明 —— 下面 factsGateRef（事实表重取）与副本排队那两张
			   effect 的依赖数组都引用 thumbTick，声明写在依赖数组之后就是 TDZ：每次渲染都抛
			   ReferenceError（Cannot access 'thumbTick' before initialization），渲染器被边界吞掉
			   ⇒ 会话流里那一格永远画不出来（0.8.6 t6 就是这么埋的；回归钉在 verify-inline-gallery §5.8）。 */
			const [thumbTick, setThumbTick] = useState(0);
			/* 0.8.6 t5（需求②）：rounds 先算 —— 它既是这一格的格子来源，也是「事实表要不要重取」的信号。
			   第三实参 = 这一回合的持久事实账本（inlineArtifactLedger，不按时窗剪），所以产物带到点
			   （那一档 0.9.4 I-c 起是 25 分钟）不再逐张出局；同一抽在产物带里那份优先（inlineRoundsFor 内按行 key 去重）。
			   认领与去重那条链（claimInlineGalleryTurn / publishInlineGalleryShown / inlineGalleryClaimedEarlier）
			   一字未改：修的是「格子从哪来」，不是「格子归谁」。 */
			const rounds = inlineRoundsFor(
				live,
				nodeData,
				inlineLedgerRowsFor(inlineArtifactLedger, sessionId, nodeData && nodeData.turn),
			).filter((round) => !(round.failed === true && round.files.length === 0));
			/* 这一轮的文件集合签名：变了就说明「又落了一张」⇒ 下面那张事实表要重取。
			   刻意不复用 inlineGalleryRoundFiles 那枚口径 —— 它在渲染器里只许出现两处
			   （认领 + 它自己的 effect 依赖，verify-inline-gallery 钉着计数），这里再引一处就变成三处。 */
			const roundFileSig = rounds.map((round) => `${round.key}=${round.files.length}=${round.files.join(",")}`).join("#");
			/* T1 实测根因：这一格的 item 是从 SSE 的路径拼出来的，没有资产行，「有没有副本、副本在哪」
			   只能查那张表；而它从前只在 [sessionId] 变化时取一次 —— 本页这一会话生成之前那份列表里
			   没有刚出的文件 ⇒ 查不到事实 ⇒ 显示回退原图、拖出去的也是原图（几十 MB 那张直接进宿主
			   剪贴板就是用户报的「拖动大图触发客户端报错」）。现在跟着这一轮的文件集合重取：
			   还是那【一处】请求（不逐格一发），只是会再发；换会话那一次仍旧立刻取，同一会话里的
			   重取按 INLINE_FACTS_DEBOUNCE_MS 节流（SSE 一帧一次渲染，不节流就连发好几发同样的列表）。 */
			const factsGateRef = useRef({ sessionId: "", at: 0 });
			useEffect(() => {
				if (sessionId === "") return undefined;
				const gate = factsGateRef.current;
				const firstForSession = gate.sessionId !== sessionId;
				gate.sessionId = sessionId;
				const wait = firstForSession ? 0 : Math.max(0, gate.at + INLINE_FACTS_DEBOUNCE_MS - Date.now());
				let cancelled = false;
				const timer = setTimeout(() => {
					gate.at = Date.now();
					void window
						.fetch(`/comfyui/assets?scope=session&sessionId=${encodeURIComponent(sessionId)}`)
						.then((response) => (response && response.ok ? response.json() : null))
						.then((payload) => {
							if (cancelled) return;
							setAssetStages(assetStageMapOf(payload && payload.items));
							setAssetThumbs(assetThumbFactsMapOf(payload && payload.items));
						})
						.catch(() => {
							if (cancelled) return;
							setAssetStages(new Map());
							setAssetThumbs(new Map());
						});
				}, wait);
				return () => {
					cancelled = true;
					clearTimeout(timer);
				};
			// 0.8.6 t6：thumbTick 也进依赖 —— 刚建成一份副本，这一屏的事实就得重取一次。
			}, [sessionId, thumbTick, roundFileSig]);
			const stageOf = (file) => (assetStages instanceof Map ? assetStages.get(file) : undefined);
			const thumbFactsOf = (file) => assetThumbFactsOf(assetThumbs, file);
			/* 0.8.6 t6（BUG5 根因收尾，队长 m00031 那条「画廊要按需建副本」）：这一格里「超过宿主附件上限
			   又还没副本」的图，先把服务端副本排上队，而不是等用户去拖那一版 31MB 的原图。
			   上限本身走 GET /comfyui/client-config（模块级的 assetDragLimitsBox，整页只读一次；面板 hover
			   时也会读同一份），读到 null 就保持「不猜」—— 那时 assetThumbMissingCopyOf 仍然放行请求，
			   因为服务端有自己的闸门：没超限它回 within-limits（一次便宜的 400），超限就把副本建出来。
			   一次 effect 只发一发（assetThumbTry.busy 也把并发兜住）：真机那 15 张 31MB 的图同时打
			   thumb-build 会把 sharp 排成长队，而这一格要的是「按文件顺序在后台补、别互相抢」。
			   副本建成 ⇒ setThumbTick 顶一下 ⇒ 上面那张事实表重取 ⇒ 这一格换成 thumb-src ⇒ 拖走的也是副本。 */
			useEffect(() => {
				if (sessionId === "" || rounds.length === 0) return undefined;
				if (assetDragLimitsBox.value === null && !assetDragLimitsBox.promise) {
					void readAssetDragImageLimits(assetDragLimitsBox, "/comfyui/client-config");
				}
				const files = [];
				for (const round of rounds) {
					for (const file of round.files) {
						if (typeof file === "string" && file !== "" && !files.includes(file)) files.push(file);
					}
				}
				const queue = assetThumbBuildQueueOf(files, thumbFactsOf, assetDragLimitsBox.value, assetThumbTry, (file) => dims[file]);
				if (queue.length === 0) return undefined;
				void assetThumbBuildRequest(assetThumbTry, queue[0].row, () => setThumbTick((n) => n + 1));
				return undefined;
			}, [sessionId, thumbTick, roundFileSig]);
			/* 视频首帧取不到（文件被删 → raw 404）就把这一格降回图标 + 文件名，不留一个黑洞。 */
			const [thumbBroken, setThumbBroken] = useState({});
			/* m03038①：失败且一张都没落盘的轮次不画（只剩一行「这一轮失败」的小标题，真机上看起来
			   就是多出来的一层空画廊）。失败但落过图的轮次照旧保留。 */
			const claimedTurn = nodeData && Number.isSafeInteger(nodeData.turn) ? nodeData.turn : null;
			/* 这一格真的在会话里画出来了 ⇒ 同一回合尾巴上那条「本次运行 · 未归档」实时行就收起，
			否则同一批图在一屏里出现两次（回合尾那块的 title 还写着「本回合生成的 ComfyUI 产物」）。
			认领按 (会话, 回合) 记：历史窗口把这一格挤掉、或用户把画廊位置切回 strip 时 release 掉，
			回合尾的行为自动退回原形态。
			注意这条 effect 必须在那道 `return null` 之前——钩子数量每次渲染都得一致。 */
			useEffect(() => {
				if (galleryPos !== "dialog" || claimedTurn === null || rounds.length === 0) return undefined;
				claimInlineGalleryTurn(sessionId, claimedTurn);
				// 0.5.0 t14：同一刻把「这一屏画了哪些文件」交给回合尾 —— 交付行按这份清单去重，
				// 免得同一批图在回合开头（这一格）与回合尾（本回合生成的 ComfyUI 产物）各出现一次。
				publishInlineGalleryShown(sessionId, claimedTurn, inlineGalleryRoundFiles(rounds));
				return () => releaseInlineGalleryTurn(sessionId, claimedTurn);
			}, [sessionId, claimedTurn, rounds.length, galleryPos, inlineGalleryRoundFiles(rounds).join("|")]);
			// strip 模式（0.5.0 t16 起是【非】默认，用户显式选才走这条）：产物窗格归 composer dock，
			// 会话流里这格不画 —— 否则同一批图会在输入框
			// 上方和会话流里各出现一次。Definition 照样登记（切回 dialog 时不用等下一回合就有节点）。
			if (galleryPos !== "dialog" || nodeData === null || rounds.length === 0) return null;
			const noteDims = (file, element) => {
				const width = Number(element && element.naturalWidth) || 0;
				const height = Number(element && element.naturalHeight) || 0;
				if (width <= 0 || height <= 0) return;
				const known = dims[file];
				if (known && known.width === width && known.height === height) return;
				setDims((current) => ({ ...current, [file]: { width, height } }));
			};
			const boxOf = (file) => {
				const known = dims[file];
				return tileBoxOf(known ? known.width : 0, known ? known.height : 0, GALLERY_TILE_H, GALLERY_W_MIN, GALLERY_W_MAX);
			};
			const tileCard = (round, file, index) => {
				const kind = IMAGE_EXT_RE.test(file) ? "image" : VIDEO_EXT_RE.test(file) ? "video" : AUDIO_EXT_RE.test(file) ? "audio" : "";
				const name = fileBaseOf(file);
				/* 0.8.0：item 一出生就带上副本事实 ⇒ 灯箱里的 <img> 走副本、reveal 与「另存为」走原图，
				   三处读的是同一份服务端配对（originPath），不靠文件名猜。表没到货时 facts 是 undefined，
				   只补一个 originPath=path ⇒ 显示与动作都跟 0.7.8 一致。 */
				const item = assetItemWithThumbFacts({ path: file, name, kind: kind === "" ? "file" : kind, live: true }, thumbFactsOf(file));
				const box = boxOf(file);
				if (kind === "image") {
					/* 0.8.6 t5（用户 m00001 需求④ 的客户端这一半）：这一格拖出去的东西只按【缩略副本】走。
					   副本没就绪就拦下这一次 dragstart（外加控制台一行说明），而不是把几十 MB 的原图交给宿主
					   剪贴板 —— 0.8.5「temp 出图后拖动大图触发 DSH 客户端报错」就是后者：那时副本还没建，
					   拖的正是原图。这里【不】写 draggable:false：0.7.3 那轮把可拖属性关掉换来的是
					   「图片变文件名芯片」，两份套件（verify-thumb-display / verify-asset-drag-resize）从此钉死
					   它不许回来；拦 dragstart 既保住「有副本照旧整块可拖」，也不放原图出门。
					   显示仍回退原图（没副本总得让用户看见这张），但理由写进 title：hover 就知道它现在为什么拖不动。
					   判定与文案都出自 inlineTileDragBlockOf（live-draw 纯函数块），组件只接线 ——
					   0.8.6 t6 把同款判定铺到了另外三面（回合尾画廊、两处灯箱、托盘 dock，走 assetDragGateOf
					   / assetDragGuardPropsOf，按大小放行未超限的图）；这一格【保留】t5 那条更严的
					   「没副本一律先拦下」，因为会话流里刚落地那几十 MB 的原图最容易被顺手拖走，
					   而它同时也是最先被画廊按需排队建副本的那一格（见上面 thumbTick 那条 effect）。 */
					const dragBlock = inlineTileDragBlockOf(item);
					/* 0.8.6 t6：判定不变，只把【措辞】按副本处在哪一步分档 —— 刚落地/正在排队是 t5 那句
					   「副本未就绪」，服务端建过一次又失败就换成那句「生成失败…请用另存为」，
					   免得用户对着一个永远等不到的副本白等。 */
					const dragNote = assetThumbDragNoteOf(item, assetThumbTry);
					return h(
						"button",
						{
							key: `${round.key}-${index}-${file}`,
							type: "button",
							style: { ...box, padding: 0, border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", overflow: "hidden", background: "var(--dsw-alias-bg-layer-2)", cursor: "zoom-in" },
							title: `${name} · ${round.label}（本次运行产物，点击放大）${dragBlock === "" ? "" : ` · ${dragNote}`}`,
							onClick: () => setOpen(item),
						},
						/* 0.8.0 验收①：这一格的 src 走 assetDisplaySrcOf —— 有副本就是 thumb-src（拖出去带的是
						   副本字节），没副本回退原图 raw，地址仍由统一函数出、不许自己拼。视频/音频那一支不动。 */
						h("img", { src: assetDisplaySrcOf(item), alt: name, loading: "lazy", onDragStart: (event) => { if (dragBlock !== "") { event.preventDefault(); console.warn(`dsh-comfyui client: 拖拽已拦下 —— ${dragNote}（${file}）`); } }, onLoad: (event) => noteDims(file, event.currentTarget), "data-asset-bytes": String(Number(item.scaled === true ? item.displayBytes : item.size) || 0), style: { width: "100%", height: "100%", objectFit: "cover", display: "block" } }),
					);
				}
				const broken = thumbBroken[file] === true;
				const showVideoThumb = kind === "video" && !broken;
				/* 视频格换成首帧缩略图（0.7.0 需求⑤）。二采按钮是格子的【兄弟】节点而不是按钮的子节点
				（button 里套 button 是非法 HTML，点击也会先触发开窗），所以外层再包一层 relative 容器。
				首帧取不到（文件已删 → raw 404）→ onError 记账，这一格降回「图标 + 文件名」。 */
				return h(
					"div",
					{
						key: `${round.key}-${index}-${file}`,
						style: { ...box, position: "relative", display: "flex" },
					},
					h(
						"button",
						{
							type: "button",
							style: { width: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "4px", padding: showVideoThumb ? "0" : "6px", border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px", overflow: "hidden", background: "var(--dsw-alias-bg-layer-2)", color: "var(--dsw-alias-label-primary)", cursor: showVideoThumb ? "zoom-in" : "pointer" },
							title: `${name} · ${round.label}（本次运行产物，点击放大）`,
							onClick: () => setOpen(item),
						},
						showVideoThumb
							? h("video", { src: videoThumbSrcOf(file), muted: true, playsInline: true, preload: "metadata", onError: () => setThumbBroken((current) => ({ ...current, [file]: true })), style: VIDEO_THUMB_STYLE })
							: h(
									"span",
									{ style: { display: "flex", flexDirection: "column", alignItems: "center", gap: "4px" } },
									h("span", { style: { fontSize: "20px", lineHeight: 1 } }, KIND_MEDIA_ICON[kind] || "📄"),
									h("span", { style: { fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" } }, name),
								),
					),
					h(AssetStage2Button, { item, stage: stageOf(file), sessionId, styleOverride: { position: "absolute", right: "4px", bottom: "4px" } }),
				);
			};
			const roundBlock = (round) => {
				// 占位格数 = 这一轮的 attempt.total（tileSlotsOf 里再夹到 PLACEHOLDER_MAX），file===null 的
				// 那几格就是「还没抽出来」的那几张；落一张顶掉一格，已出的不会换位跳动。
				const rawSlots = tileSlotsOf({ total: round.total, files: round.files }, true);
				// tool/call 刚到、attempt.total 还没随 SSE 来的那一轮：先给一格「准备中」。
				// 不这么兜一下，那一轮会画成只有标题的空行 —— 而那一格正是需求② 要的
				// 「回合一开始就出现的占位格」。（终态/失败轮不补，免得留一张永远填不上的格子。）
				const slots = rawSlots.length === 0 && (round.pending === true || round.running === true) ? [{ file: null, index: 1 }] : rawSlots;
				const status = round.running ? "生成中" : round.failed ? "这一轮失败" : "已完成";
				return h(
					"div",
					{ key: round.key, style: { display: "flex", flexDirection: "column", gap: "6px" } },
					h(
						"span",
						{ style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary)" } },
						`${round.label} · ${status}${round.total > 0 ? ` · ${round.files.length}/${round.total} 张` : round.files.length > 0 ? ` · ${round.files.length} 张` : ""}`,
					),
					h(
						"div",
						{ style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "stretch" } },
						...slots.map((slot, index) =>
							slot.file === null
								? h(
										"div",
										{
											key: `${round.key}-ph-${index}`,
											style: { ...tileBoxOf(0, 0, GALLERY_TILE_H, GALLERY_W_MIN, GALLERY_W_MAX), display: "flex", alignItems: "center", justifyContent: "center", border: "1px dashed var(--dsw-alias-border-l1)", borderRadius: "8px", background: "var(--dsw-alias-bg-layer-2)", fontSize: "12px", color: "var(--dsw-alias-label-secondary)" },
											title: `${round.label} · 第 ${index + 1} 张还在生成`,
										},
										round.pending ? "准备中" : "生成中",
									)
								: tileCard(round, slot.file, index),
						),
					),
				);
			};
			return h(
				"div",
				{
					"data-comfyui-inline-gallery": `turn-${nodeData.turn}`,
					style: { display: "flex", flexDirection: "column", gap: "10px", margin: "6px 0", padding: "8px 10px", border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "10px", background: "var(--dsw-alias-bg-layer-1)" },
					title: "本回合的 ComfyUI 生成画廊（回合一开始就出现，产物逐张填入）",
				},
				...rounds.map(roundBlock),
				// 0.8.1 需求1c：把 sessionId 与这一支视频的 stage 交给共用灯箱 ⇒ 灯箱里也有 📂 与「二采」（二采直跑路由，不再发话）。
				// 0.8.6 t6（BUG5）：末尾那对 dragNote/dragProps＝灯箱里的拖拽闸门（无副本+超限⇒拦下并写明理由）。
				open === null ? null : assetLightbox(open, () => setOpen(null), { sessionId, stage: stageOf(open.path), broken: thumbBroken[open.path] === true, onMediaError: () => setThumbBroken((current) => ({ ...current, [open.path]: true })), ...assetDragActionGateOf(open, open.path) }),
			);
		}

		/* 0.7.0 需求⑤：多一个 sendUser（宿主 inject 给这一格，见 comfyui.gallery 那条注册）——回合尾画廊
		的视频格要出「二采」按钮，点它得往会话里发一句话。宿主没给就没有这一枚按钮，别的照旧。 */
		function ComfyTurnGallery({ sessionId, turn, useChat, sendUser }) {
			const { useEffect, useRef, useState } = React;
			// The host scopes a turnTail occurrence to its own turn through ownerProps
			// (TurnTailOwnerProps.turn is a TurnLocation; its numeric id is .turn).
			// Without that id there is no safe way to tell which turn this strip
			// belongs to, so the gallery stays hidden instead of repeating one turn's
			// artifacts under every other turn's tail — the bug the first draft had.
			const turnId = readTurnId(turn);
			const subscribeChat = typeof useChat === "function" ? useChat : (selector) => selector({});
			let signature = GALLERY_SIG_UNAVAILABLE;
			try {
				// The selector returns a primitive string (store subscriptions must not
				// see a fresh object per call) and a probe throw degrades to "no
				// gallery" — never to a broken chat render.
				signature = subscribeChat((snapshot) => gallerySignature(extractComfyTurn(snapshot, turnId)));
			} catch {
				signature = GALLERY_SIG_UNAVAILABLE;
			}
			const facts = readGallerySignature(signature);
			const [items, setItems] = useState([]);
			/* 0.4.x t6-B：同一份 GET /comfyui/assets 的【整份】行（会话级），不额外发请求。渲染前
			拿它当账本，把 items 与回执 paths 里查不到行的 path 挡掉 —— 空窗格就是这么来的。 */
			const [assetRows, setAssetRows] = useState([]);
			const [open, setOpen] = useState(null);
			/* 0.5.0 t4：这一回合的产物现在优先由会话流里那一格内联画廊（ComfyInlineGallery）呈现。它画
			出来之后，这里再挂一条「本次运行 · 未归档」实时行就是同一批图在同一屏里出现两次（而且那块
			容器的 title 还写着「本回合生成的 ComfyUI 产物」）。认领/释放由渲染器管（卸载或被历史窗口
			挤掉就 release），这里只订阅那个集合的变化，把门交给 liveGroupVisible 的第四个实参。
			内联画廊没挂上的宿主（拿不到 uiConversation 服务）里 hasInlineGalleryTurn 恒假 ⇒ 行为跟
			0.4.x 一字不差，这是那条回退路径的关键。 */
			const [inlineTurn, setInlineTurn] = useState(() => hasInlineGalleryTurn(sessionId, turnId));
			/* 0.5.0 t14：光知道「这一回合有内联画廊」还不够 —— 那一格这帧实际画了哪几个文件也要跟着，
			交付行按这份清单去重（同一批图不在回合开头和回合尾各出现一次）。清单从模块级 store 现读，
			这里只把它当 state 用：清单没变时 store 回同一个引用，React 自己就不重渲染。 */
			const [inlineShown, setInlineShown] = useState(() => inlineGalleryShownFiles(sessionId, turnId));
			useEffect(() => {
				const refresh = () => {
					setInlineTurn(hasInlineGalleryTurn(sessionId, turnId));
					setInlineShown(inlineGalleryShownFiles(sessionId, turnId));
				};
				const dispose = subscribeInlineGalleryTurns(refresh);
				refresh();
				return () => {
					if (typeof dispose === "function") dispose();
				};
			}, [sessionId, turnId]);
			const [durations, setDurations] = useState({});
			/* 0.7.0 需求⑤：视频首帧取不到（文件已删 → raw 404）就把这一格降回「图标 + 文件名」，
			不留一个黑洞（key 是资产 path；与 t10 的缺失资产容错同一套路）。 */
			const [thumbBroken, setThumbBroken] = useState({});
			/* 0.7.0 需求⑤：二采按钮要知道这支视频是不是【已经】是二采结果。stage 直接吃这份【已有的】
			资产账本（assetRows，就是那次 GET /comfyui/assets 的结果）——绝不多发一次请求；行里没有 stage
			（实时「临时」条目、取数失败）就是「未知」→ 出按钮，宁可多点一次也不让功能凭空消失。 */
			const videoStages = assetStageMapOf(assetRows);
			const stageOf = (item) => assetStageOf(videoStages, item.path);
			/* 0.8.0 验收①：还是这份【已有的】账本，零额外请求 —— 顺手建 path→副本事实表，galleryCard 与
			   它的灯箱都吃这张表（有副本 ⇒ 显示走 thumb-src、动作走 originPath）。 */
			const thumbFacts = assetThumbFactsMapOf(assetRows);
			const factsOf = (item) => assetThumbFactsOf(thumbFacts, item && item.path);
			/* t23：这一回合的插件回执（直跑重抽留下的），以及「直跑刚落定」的计数器。
			busyRef 记着上一拍实时作业表是不是忙：忙→空闲那一刻补一次 GET /comfyui/receipts，
			因为直跑不开新回合（没有新的 tool 事件、签名也不变），没有别的信号会触发重拉。 */
			const [receipts, setReceipts] = useState([]);
			const [receiptTick, setReceiptTick] = useState(0);
			const busyRef = useRef(false);
			/* 0.3.0 t4 (需求 11)：订阅模块级实时 store（与进度装饰条共用唯一那条 SSE，这里禁止
			再开一条）＋画廊位置。两个 hook 都在无条件路径上，hook 顺序稳定。t2-A：这里申报本画廊的
			sessionId —— turnTail 上的组件一定拿得到 sessionId（slots.register 的 inject 给的就是它），
			所以「当前会话」由它代表；快照里别的会话的作业与产物条目从此进不了本画廊。 */
			const live = useLiveSnapshot(sessionId);
			const [liveDims, setLiveDims] = useState({}); // t18：实时条目（在飞／刚落地）没有资产行的 width/height，只能从 img onLoad 补
			/* t18：跟装饰条的 noteDims 同一套路 —— SSE 只给路径，比例从 naturalWidth/Height 补；
			拿不到（0×0、还没落地的 404）就留着 tileBoxOf 的 1:1 兜底，且未知/没变不 setState，不回环。 */
			const noteLiveDims = (file, element) => {
				const width = Number(element && element.naturalWidth) || 0;
				const height = Number(element && element.naturalHeight) || 0;
				if (width <= 0 || height <= 0) return;
				setLiveDims((current) => (current[file] && current[file].width === width && current[file].height === height ? current : { ...current, [file]: { width, height } }));
			};
			const [galleryPos, setGalleryPos] = useState(getGalleryPosition);
			useEffect(() => subscribeGalleryPosition(setGalleryPos), []);

			useEffect(() => {
				// facts is a pure function of signature, so signature is the dep that
				// matters (every useState below is unconditional, hook order is stable).
				if (!sessionId || facts.comfy !== true) {
					setItems((current) => (current.length === 0 ? current : []));
					setAssetRows((current) => (current.length === 0 ? current : []));
					setReceipts((current) => (current.length === 0 ? current : []));
					return undefined;
				}
				let alive = true;
				/* t23（需求「重抽回执卡」）：同一个 effect 里再拉一次插件回执（GET /comfyui/receipts），
				跟 /comfyui/assets 同生命周期、同依赖，失败静默 —— 没有回执就退回「解析工具回执里的
				Saved:」与时间窗兜底，绝不能因为回执路由不在就藏掉产物。两个请求并发发出去、一起结算，
				这样【回执里的 paths】能参与锚点优先级，而不是慢一拍。 */
				const assetsWork = window
					.fetch(`/comfyui/assets?scope=session&sessionId=${encodeURIComponent(sessionId)}`, { cache: "no-store" })
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
					.then((payload) => ({ ok: true, payload }))
					.catch(() => ({ ok: false, payload: null })); // 语义照旧：资产读不到 → 本回合清空（下面判 ok）
				const receiptsWork = window
					.fetch(`/comfyui/receipts?sessionId=${encodeURIComponent(sessionId)}`, { cache: "no-store" })
					.then((response) => (response.ok ? response.json() : null))
					.catch(() => null);
				void Promise.all([assetsWork, receiptsWork]).then(([assetsResult, receiptPayload]) => {
					if (!alive) return;
					const receiptRows = pickReceipts(receiptPayload && receiptPayload.receipts, turnId, RECEIPT_MAX_CARDS);
					setReceipts(receiptRows);
					if (!assetsResult.ok) {
						setItems([]);
						setAssetRows([]); // t6-B：账本跟着清，否则上一回合的行会让本回合的空窗格蒙混过关
						return;
					}
					const rows = Array.isArray(assetsResult.payload && assetsResult.payload.items) ? assetsResult.payload.items : [];
					setAssetRows(rows); // t6-B：同一次请求的结果顺手留一份当账本（不新增请求）
					// 锚点优先级（t23）：回执 paths（直跑没有工具卡片，也就没有 Saved: 文本可解析）优先，
					// 其次工具回执里解析出的 Saved: 列表，最后才是下面那条时间窗兜底。
					const anchors = mergeAnchorPaths(receiptImagePaths(receiptRows), facts.paths);
					let matched = anchors.length > 0 ? matchAssetRows(anchors, rows) : [];
					if (matched.length === 0 && anchors.length === 0 && facts.hasResult === false && facts.lastTurn) {
						// Time-window net, and ONLY for the case it exists for: this turn
						// ran a comfy_* tool whose result text is not in the store yet
						// (streaming) and it is the session's newest turn. A receipt that
						// parsed to no file, or paths whose rows are gone (deleted or
						// re-rooted), renders an empty strip instead: widening the net in
						// those states would sweep an earlier turn's artifacts into this
						// turn. 0.9.4 I-c: both branches now share the same upper edge
						// (GALLERY_WINDOW_AFTER_MS = RUN_BAND = COUNT_MAX(8) × job cap + closing
						// margin) and differ ONLY in the lower one — a real store timestamp
						// keeps the narrow 2s margin (a real anchor is never off by an hour),
						// the anchorless fallback reaches RUN_BAND back from now−60s (see
						// GALLERY_FALLBACK_*). The upper edge has to cover the job itself:
						// the node timestamp is the call node's own stamp — whenever it was
						// taken, the files of a 15-minute job land a full job later, and a
						// sequential 8-draw run (COUNT_MAX = 8 in lib/settings.js; the outpaint
						// form's countMax = 4 is only that form's cap) spans eight job caps.
						const hasRealAnchor = facts.time !== null;
						matched = windowAssetRows(
							rows,
							hasRealAnchor ? facts.time : Date.now() - GALLERY_FALLBACK_ANCHOR_MS,
							hasRealAnchor ? GALLERY_WINDOW_BEFORE_MS : GALLERY_FALLBACK_BEFORE_MS,
							GALLERY_WINDOW_AFTER_MS,
						);
					}
					setItems(matched.slice(0, GALLERY_MAX_ITEMS));
				});
				return () => {
					alive = false;
				};
			}, [signature, sessionId, turnId, receiptTick]);

			/* t23：直跑落定后补一次 GET。直跑不开新回合（没有新的 tool 事件，签名也不变），
			所以这里盯实时作业表：busy → 空闲 的那一刻把 receiptTick 拨一格，让上面那个 effect
			重跑一遍。数据只读 useLiveSnapshot 已经拿到的快照 —— 全文件只有一条长连接（在
			connectLiveFeed 里），这里绝不能再开第二条。 */
			useEffect(() => {
				if (comfyBusy(live.jobs, sessionId)) {
					busyRef.current = true;
					return undefined;
				}
				if (!busyRef.current) return undefined;
				busyRef.current = false;
				setReceiptTick((value) => value + 1);
				return undefined;
			}, [live.jobs, sessionId]);

			const noteDuration = (path, media) => {
				const seconds = media && media.duration;
				if (!Number.isFinite(seconds)) return;
				setDurations((current) => (current[path] === seconds ? current : { ...current, [path]: seconds }));
			};

			/* 需求 11：dialog 位置下这里要额外挂实时组，所以「本回合有产物」不再是唯一条件。
			0.4.0 t10 (F-01)：实时组还要过 liveGroupVisible —— 只有本会话最新那一回合才挂实时产物。
			0.4.0 t23 (F-34)：实时组的下界优先取【前一回合的收尾时间】facts.prevTime，取不到才退固定余量。
			t23 还有一条：只有插件回执（直跑重抽）时 items 可能是空的 —— 直跑不进对话、没有工具卡片，
			那张回执卡就是这一回合唯一的可见证据，不能被这道门挡掉。 */
			const liveAnchor = facts.time === null ? 0 : facts.time; // t18：store 没给这一回合的时间 → 传 0，走「只认最近一批」的退路
			// t2-D：两道门叠用 —— liveGroupsOwned 管【归属】（本会话 / 本回合 / 剔除重抽），
			// liveGroupsForTurn 管【时间带】（锚 ± 前回合下界）。归属门在前：先藏掉别的会话和别的
			// 回合（乃至上一轮重抽）的产物，剩下的再交给时间判。旧服务端没有任何归属字段时
			// liveGroupsOwned 原样放行，于是整条链退化回 t23 的行为。
			const liveGroups = liveGroupsForTurn(
				liveGroupsOwned(liveFileSources(live.jobs, live.artifacts), sessionId, turnId),
				liveAnchor,
				facts.prevTime,
			); // t18：在飞 files ∪ 产物带；t23：下界优先用前回合时间
			/* 0.5.0 真机 m02190③（第二轮）：直跑重抽（origin:"retry"、带本回合 turnId）的实时组不能
			   跟工具组的「本次运行」行挤在同一条门后面 —— dialog 下有内联画廊时那条门整组收起，于是
			   重抽的图要等回执落定才出现。这里把重抽组拆出来单独成块：点完「再次重抽」立刻出现
			   「重抽 · 正在生成」，files 每落一张就长一格（bus 的 publishLandedFiles 增量推），
			   跑完回执接棒（下面 retryItems 会剔掉这里已经画过的 path）。 */
			/* m03265②：一次重抽（count=N）在 runtime 里是 N 个独立的 attempt job —— 不按 batch 合并
			   的话，「刚生成（1）」和「正在生成（0/2）」就是两块叠着的画廊。同一张回执（retryBatch）
			   的组先并成一行（文件相加、total 取最大、when 取最早），再按时间升序：最新一次重抽永远
			   在回合尾最下方。没有 batch 的组（旧服务端 / 单抽）原样各成一行。 */
			const retryLiveGroups = (() => {
				const merged = [];
				const byBatch = new Map();
				for (const group of liveGroups.filter((row) => row.origin === "retry")) {
					const batch = typeof group.retryBatch === "string" ? group.retryBatch : "";
					if (batch === "") {
						merged.push(group);
						continue;
					}
					const existing = byBatch.get(batch);
					if (existing === undefined) {
						const row = { ...group, files: [...group.files] };
						byBatch.set(batch, row);
						merged.push(row);
						continue;
					}
					existing.files = [...existing.files, ...group.files];
					existing.running = existing.running || group.running;
					existing.total = Math.max(Number(existing.total) || 0, Number(group.total) || 0);
					const firstWhen = Number(existing.when) || 0;
					const nextWhen = Number(group.when) || 0;
					if (nextWhen > 0 && (firstWhen === 0 || nextWhen < firstWhen)) existing.when = nextWhen;
				}
				return merged.sort((first, second) => (Number(first.when) || 0) - (Number(second.when) || 0));
			})();
			const toolLiveGroups = liveGroups.filter((group) => group.origin !== "retry");
			/* t24 (F-40)：这里多传 facts.hasResult —— 本轮还没有 tool-result 就是在飞的回合，这时
			lastTurn 也是假（宿主 turn/end 才登记回合），旧的两参数版本会让首轮生图整个画廊不出现。
			t24 (F-39)：实时条目从「摊平成一组」改成按作业组各成一行，去重问两边：本回合已交付 items
			的 path，以及本会话回执的 receiptImagePaths(receipts)。liveCount 只为下面那道门服务，
			标题里的数字另有来源（row.items.length），所以两者不会互相伪装。 */
			/* 0.4.x t6-B：渲染前先过一次账本（本回合那次资产查询的整份结果）——
			knownItems＝items 里真能查到行的那些（查不到的 path 就是空窗格，一格都不出）；
			retryItems＝回执 paths 里真能查到行的那些，换成资产行好走 galleryCard 那套尺寸/灯箱。
			t6-A：deliveredItems＝knownItems 减掉重抽那几张（两条来源同排会重复显示同一张图）。
			三个名字都只在这条渲染路径上算，不影响上面那条取数 effect 的语义。 */
			const assetIndex = assetRowIndexOf(assetRows);
			const knownItems = onlyAssetItems(items, assetIndex);
			/* 0.5.0 t14（含 OBS-G 收口）：一条规则 —— 同一磁盘路径在这一回合只出现一次，回合开头的内联
			画廊优先。它已经画过的那些文件（渲染器 publish 的那份清单）从回合尾的【两处图块】里剔掉：
			・ retryItems：回执派生的「重抽结果」图块。内联画廊里那一轮「重抽第 N 轮」画过的就不在这重画；
			  组本身的结构与「重抽结果 · N 张」这个标签一字未动，只是不重复出格（全被画过 → 整块为空，
			  按 t6-B 那条「为空就不渲染」连标题都不留）。
			・ deliveredItems：交付行（重复的主源）。
			receipts 那一块本身没有图块，只有信息卡（tests/gallery_fixture_test.cjs 一直钉着
			imgCountUnder(receipts) === 0），所以回执的文字行全部照旧，不受这条门影响。
			清单为空（内联画廊没注册 / strip 位置 / 那一格被历史窗口挤掉）⇒ 两处都原样，回合尾跟
			0.4.x 一字不差 —— 去重永远不会把图变没。 */
			const inlineShownSet = new Set(inlineShown);
			/* m03712：重抽产物在这一屏只许出现一次 —— 跑着的时候是下面那条「重抽 · 正在生成」
			   实时行，跑完是它自己那条回执块（retry-items-<receiptId>）。以前这里把「所有还
			   在时间窗口里的重抽组」（含已经跑完、回执已落盘的那批）都当实时路径，回执块被
			   剔空、图掉进再下面 delivered 那条「本回合生成的产物」大块 —— 用户看到的现象
			   就是「实时行压在上轮结果上方」「两轮重抽结束后并成一块」。现在分两套路径：
			   retryLivePaths＝当前实时行真正画着的（跑着的组，或跑完但回执还没到的组）；
			   retryAllPaths＝这一回合所有重抽产物（实时组 + 回执），delivered 一律不收。 */
			const receiptPathSet = new Set(receiptImagePaths(receipts));
			const fileListOf = (group) => (Array.isArray(group.files) ? group.files.filter((file) => typeof file === "string" && file !== "") : []);
			const retryGroupsLive = retryLiveGroups.filter((group) => {
				if (group.running === true) return true;
				const files = fileListOf(group);
				return files.length > 0 && files.some((file) => !receiptPathSet.has(file));
			});
			const retryLivePaths = new Set();
			for (const group of retryGroupsLive) {
				for (const file of fileListOf(group)) retryLivePaths.add(file);
			}
			const retryAllPaths = new Set(receiptPathSet);
			for (const group of retryLiveGroups) {
				for (const file of fileListOf(group)) retryAllPaths.add(file);
			}
			const retryItems = retryAssetRows(receipts, assetIndex).filter((row) => !inlineShownSet.has(row.path) && !retryLivePaths.has(row.path));
			/* m03038③：跑完的重抽不再并成一块「重抽结果 · N 张」。每条回执各成一块、按时间升序 ——
			   第一次重抽在上、第二次在下，位置与「实时块在下方」一致；全部结束时也不会刷新成一个大块。 */
			const retryStampOf = (receipt) => Date.parse(String((receipt && (receipt.endedAt || receipt.startedAt)) || "")) || 0;
			const retryReceiptBlocks = [];
			for (const receipt of receipts) {
				const blockItems = retryAssetRows([receipt], assetIndex).filter((row) => !inlineShownSet.has(row.path) && !retryLivePaths.has(row.path));
				if (blockItems.length > 0) retryReceiptBlocks.push({ receipt, items: blockItems });
			}
			retryReceiptBlocks.sort((first, second) => retryStampOf(first.receipt) - retryStampOf(second.receipt));
			const deliveredItems = excludePaths(knownItems, [...retryItems.map((row) => row.path), ...retryAllPaths, ...inlineShown]);
			const liveRows = liveGroupVisible(galleryPos, facts.lastTurn, facts.hasResult, inlineTurn) ? liveRowsForGroups(toolLiveGroups, knownItems.map((item) => item.path), receiptImagePaths(receipts), GALLERY_MAX_ITEMS) : [];
			/* 重抽块不跟上面那条门：它就是「用户点了按钮之后要立刻看见东西」的那一块。
			   strip 位置不在这里画（dock 的实时窗格本来就显示同一批），只在 dialog 下补这一块。 */
			const retryLiveRows = galleryPos === "dialog" && retryGroupsLive.length > 0
				? liveRowsForGroups(retryGroupsLive, knownItems.map((item) => item.path), receiptImagePaths(receipts), GALLERY_MAX_ITEMS, { keepEmptyRunning: true })
				: [];
			const liveCount = liveRows.reduce((total, row) => total + row.items.length, 0)
				+ retryLiveRows.reduce((total, row) => total + row.items.length, 0);
			// t6-B：这道门的 items 口径同步换成 knownItems（账本查不到的行不算数）；只有回执时
			// receipts.length 仍能让画廊出现（t23 那条语义不变）。
			if (facts.comfy !== true || (knownItems.length === 0 && liveCount === 0 && receipts.length === 0 && retryLiveRows.length === 0)) return null;

			/* 0.3.0 t4 (需求 11)：窗格不再是固定 132×132 方格，而是固定高 132、宽按来图分辨率
			（资产行自带 width/height），clamp 80–320；容器 flex-wrap 所以一行放得下就一行，
			放不下自然换行，多行不裁剪。 */
			const rowStyle = { display: "flex", flexWrap: "wrap", gap: "8px", padding: "6px 0 2px", alignItems: "stretch" };
			/* t24 (F-39)：外壳不再是「一条 flex 行装下所有东西」，而是「一列若干行」：交付行 + 每个
			实时组一行。行内仍是 wrap 的 flex，所以一格一行放不下自己换行，这部分行为没变。 */
			const shellStyle = { display: "flex", flexDirection: "column", gap: "2px" };
			const groupLabelStyle = { width: "100%", fontSize: "11px", color: "var(--dsw-alias-label-secondary)" };
			const imageCardStyle = {
				position: "relative",
				border: "1px solid var(--dsw-alias-border-l1)",
				borderRadius: "8px",
				overflow: "hidden",
				background: "var(--dsw-alias-bg-layer-2)",
				cursor: "zoom-in",
				padding: "0",
			};
			const mediaCardStyle = {
				minHeight: "64px",
				border: "1px solid var(--dsw-alias-border-l1)",
				borderRadius: "8px",
				background: "var(--dsw-alias-bg-layer-1)",
				color: "var(--dsw-alias-label-primary)",
				cursor: "pointer",
				display: "flex",
				flexDirection: "column",
				alignItems: "center",
				justifyContent: "center",
				gap: "4px",
				padding: "8px 6px",
			};
			const nameStyle = { fontSize: "10.5px", color: "var(--dsw-alias-label-secondary)", maxWidth: `${GALLERY_W_MAX - 16}px`, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
			const liveTagStyle = { fontSize: "10px", color: "var(--dsw-alias-label-secondary)", border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "999px", padding: "1px 6px" };
			const liveBadgeStyle = { ...liveTagStyle, position: "absolute", top: "6px", left: "6px", zIndex: 1, background: "var(--dsw-alias-bg-layer-1)" };
			/* t23：回执卡的宽度跟窗格同一把尺（GALLERY_W_MIN–GALLERY_W_MAX），文字可换行不裁切；
			它是信息卡不是缩略图，所以没有 zoom-in、也不绑 lightbox。 */
			const receiptCardStyle = {
				minWidth: `${GALLERY_W_MIN}px`,
				maxWidth: `${GALLERY_W_MAX}px`,
				border: "1px solid var(--dsw-alias-border-l1)",
				borderRadius: "8px",
				background: "var(--dsw-alias-bg-layer-2)",
				padding: "8px",
				display: "flex",
				flexDirection: "column",
				gap: "4px",
			};
			const receiptNameStyle = { fontSize: "11px", color: "var(--dsw-alias-label-primary)", lineHeight: 1.35 };
			const receiptErrorStyle = { fontSize: "10.5px", color: "var(--dsw-alias-state-error-primary)", lineHeight: 1.35 };
			const cardBox = (item) => {
				// t18：已归档条目用资产行的 width/height；实时条目没有这两个字段（SSE 只给路径），
				// 于是吃 liveDims —— img onLoad 补到的真实像素比例，窗格就跟来图比例走，不再一律 1:1。
				const known = liveDims[item.path];
				const width = known && known.width ? known.width : item.width;
				const height = known && known.height ? known.height : item.height;
				return tileBoxOf(width, height, GALLERY_TILE_H, GALLERY_W_MIN, GALLERY_W_MAX);
			};

			/* 0.3.0 t4 (需求 11)：灯箱抽到模块级 assetLightbox，与 strip 模式共用同一份点击预览
			行为（两种位置下点同一个文件的观感必须一致），这里只负责开关。
			0.8.1 需求1c：这一处把 sessionId 与这支视频的 stage 交给灯箱 ⇒ 灯箱里也有 📂 与「二采」（直跑路由，不发话）。 */
			/* 0.8.6 t6（BUG5）：末尾那对 dragNote/dragProps＝灯箱里的拖拽闸门（见 assetDragActionGateOf）：
			   这一侧的格子来自 SSE + 回合持久账本，副本事实要靠 /comfyui/assets 那份补齐（上面那份 effect），
			   没副本又超过宿主附件上限 ⇒ <img> 拖不出去并写明「副本未就绪」，有副本 ⇒ 拖的就是副本。 */
			const lightbox = open === null ? null : assetLightbox(open, () => setOpen(null), { sessionId, stage: stageOf(open), broken: thumbBroken[open.path] === true, onMediaError: () => setThumbBroken((current) => ({ ...current, [open.path]: true })), ...assetDragActionGateOf(open, open.path) });

			/* 单张卡片的构造（实时组与已归档组共用）：图片窗格固定高 GALLERY_TILE_H、宽按来图
			分辨率 tileBoxOf 派生（clamp GALLERY_W_MIN–GALLERY_W_MAX），媒体卡片同样按宽度给位。
			实时条目额外带「临时」标记 —— 它还没被资产扫描收录，可能被清掉，点进去行为一致。 */
			const galleryCard = (rawItem, options = {}) => {
				/* 0.8.0 验收①/②/③：卡片一出生就先跟那份【已有的】资产账本对一次表 —— 有副本就带上
				   scaled / displayPath / originPath 等事实。于是 setOpen 传进灯箱的也是带事实的对象：
				   灯箱显示的是副本、能说出「当前显示的是副本」，而「另存为」与「在资源管理器中显示」
				   读的是 originPath。账本里查不到这一条（实时在飞件、取数失败）⇒ 只补 originPath=path，
				   显示与动作跟 0.7.8 一模一样。 */
				const item = assetItemWithThumbFacts(rawItem, factsOf(rawItem));
				// m03038②：重抽实时块用同一套卡片、但不要「临时」徽标 —— 它跟首轮画廊是同一形态，
				// 只差这枚角标，用户看着就像两种东西。徽标只留给「本次运行 · 未归档」那条工具行。
				const showBadge = item.live ? options.badge !== false : false;
				const box = cardBox(item);
				if (item.kind === "image") {
					return h(
						"button",
						{
							key: item.path,
							type: "button",
							style: { ...imageCardStyle, ...box },
							title: `${item.name}${item.width && item.height ? ` · ${item.width}×${item.height}` : ""}${item.live ? " · 本次运行产物（未归档）" : ""}`,
							onClick: () => setOpen(item),
						},
						/* 0.8.0 验收①：这一格的 src 也走 assetDisplaySrcOf（有副本=thumb-src，拖出携带副本字节；
						   无副本=原图 raw）。地址仍只有这一个出处，别处不许自己拼 raw。 */
						/* 0.8.6 t6（BUG5 第四面）：回合尾这格的 <img> 以前同样没有闸门。它的行来自
						   GET /comfyui/assets（带 scaled / size / width / height），所以判定不用额外查东西：
						   有副本 ⇒ 拖的是副本；超限又没副本 ⇒ 按下去 + title 里那句中文。 */
						h("img", { src: assetDisplaySrcOf(item), alt: item.name, loading: "lazy", ...assetDragGuardPropsOf(item, assetDragLimitsBox.value, assetThumbTry), onLoad: item.live ? (event) => noteLiveDims(item.path, event.currentTarget) : undefined, "data-asset-bytes": String(Number(item.scaled === true ? item.displayBytes : item.size) || 0), style: { width: "100%", height: "100%", objectFit: "cover", display: "block" } }),
						item.live && showBadge ? h("span", { style: liveBadgeStyle }, "临时") : null,
					);
				}
				const seconds = item.duration !== undefined ? item.duration : durations[item.path];
				const brokenThumb = thumbBroken[item.path] === true;
				const showVideoThumb = item.kind === "video" && !brokenThumb;
				const card = h(
					"button",
					{ key: item.path, type: "button", style: { ...mediaCardStyle, width: box.width, padding: showVideoThumb ? "0" : "8px 6px", overflow: "hidden" }, title: `${item.name}${Number.isFinite(seconds) ? ` · ${formatDuration(seconds)}` : ""}${item.live ? " · 本次运行产物（未归档）" : ""}`, onClick: () => setOpen(item) },
					// 0.7.0 需求⑤：视频格不再是一枚 🎬 图标，而是首帧缩略图（取不到 → onError 降回图标 +
					// 文件名，与内联画廊、托盘预览三处同一套路）。首帧在位时文件名不再重复一遍（title 里有）。
					showVideoThumb
						? h("video", { src: videoThumbSrcOf(item.path), muted: true, playsInline: true, preload: "metadata", onError: () => setThumbBroken((current) => ({ ...current, [item.path]: true })), style: VIDEO_THUMB_STYLE })
						: h("span", { style: { fontSize: "20px", lineHeight: 1 } }, KIND_MEDIA_ICON[item.kind] || "📄"),
					showVideoThumb ? null : h("span", { style: nameStyle }, item.name),
					item.live && showBadge ? h("span", { style: liveTagStyle }, "临时") : null,
					Number.isFinite(seconds) ? h("span", { style: nameStyle }, formatDuration(seconds)) : null,
					item.kind === "audio" ? h("audio", { src: `/comfyui/assets/raw?path=${encodeURIComponent(item.path)}`, preload: "metadata", onLoadedMetadata: (event) => noteDuration(item.path, event.target), style: { display: "none" } }) : null,
				);
				/* 「二采」是格子的【兄弟】节点而不是按钮的子节点（button 里套 button 是非法 HTML，点进去
				也会先触发开窗）。只有真出按钮时才多包一层 relative 容器：图片 / 音频 / 已二采的视频卡片
				DOM 形状跟原来一模一样。 */
				const stage2 = h(AssetStage2Button, { item, stage: stageOf(item), sessionId, styleOverride: { position: "absolute", right: "4px", bottom: "4px" } });
				return stage2 === null ? card : h("div", { key: item.path, style: { position: "relative", display: "inline-flex" } }, card, stage2);
			};

			/* t23：插件回执卡（直跑重抽留下的那张）。成功行 `重抽 · 工作流 · N 张 · HH:MM · seed …`；
			失败行 `工作流 · 重抽失败` + 红字错误。服务端已把 error 折成一行并截到 300 字，这里再兜
			一层（哪天折叠规则漏了换行也不会把这一行撑成一段）。失败回执天生没有 paths，锚点那层
			（receiptImagePaths）也跳过它，所以失败的重抽只有文案、不会出图。 */
			const receiptCard = (receipt, index) => h(
				"div",
				{
					key: `receipt-${receipt.id || index}`,
					style: receiptCardStyle,
					title: receipt.ok === true
						? `插件回执：${receipt.workflow || "未知工作流"} · ${Array.isArray(receipt.paths) && receipt.paths.length > 0 ? `锚点 ${receipt.paths.length} 个文件` : "没有可显示的文件"}`
						: `插件回执：重抽失败（${receipt.tool || "comfy"}）`,
				},
				h("span", { style: receiptNameStyle }, receiptLine(receipt)),
				receipt.ok === true ? null : h("span", { style: receiptErrorStyle }, String(receipt.error || "未知错误").replace(/\s*\n\s*/g, " ")),
			);

			/* t24 (F-39)：一个实时组 = 一行。小标题由纯函数 liveRowHeading 决定（措辞只有一处），括号里的
			数字是 row.items.length —— 就是这一行真正渲染出来的格数，不是整组的计数，所以「N 跟实际格数
			对不上」这条不可能再犯。 */
			const liveRowBlock = (row, index) => h(
				"div",
				{ key: `live-row-${index}`, style: rowStyle, title: "本次运行产出、尚未归档（点击放大）" },
				h("span", { style: groupLabelStyle }, `${liveRowHeading(row)}（${row.items.length}）`),
				...row.items.map(galleryCard),
			);

			/* 重抽实时块：一个作业组一行，标题说清是重抽、还在跑还是刚跑完。 */
			const retryLiveHeading = (row) => {
				const name = row && typeof row.workflow === "string" && row.workflow !== "" ? ` · ${row.workflow}` : "";
				return row && row.running === true ? `重抽 · 正在生成${name}` : `重抽 · 刚生成${name}`;
			};
			const retryLiveRowBlock = (row, index) => {
				/* m03038②：跟首轮内联画廊同形 —— 先按 attempt.total 铺满占位格，落一张顶掉一格，
				   且不带「临时」徽标（那张角标是工具行「本次运行 · 未归档」的语义，不是重抽的）。 */
				const total = Number(row.total) > 0 ? Number(row.total) : 0;
				const slotCount = Math.max(total, row.items.length, 1);
				const slots = [];
				for (let slot = 0; slot < slotCount; slot += 1) slots.push(row.items[slot] ?? null);
				const count = total > 0 ? `${row.items.length}/${total}` : `${row.items.length}`;
				return h(
					"div",
					{ key: `retry-live-${index}`, style: rowStyle, title: "重抽正在产出（点完按钮立刻出现，逐张落盘；归档后进「重抽结果」）" },
					h("span", { style: groupLabelStyle }, `${retryLiveHeading(row)}（${count}）`),
					h(
						"div",
						{ style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "stretch" } },
						...slots.map((item, slotIndex) =>
							item === null
								? h(
										"div",
										{
											key: `retry-live-${index}-ph-${slotIndex}`,
											style: { ...tileBoxOf(0, 0, GALLERY_TILE_H, GALLERY_W_MIN, GALLERY_W_MAX), display: "flex", alignItems: "center", justifyContent: "center", border: "1px dashed var(--dsw-alias-border-l1)", borderRadius: "8px", background: "var(--dsw-alias-bg-layer-2)", fontSize: "12px", color: "var(--dsw-alias-label-secondary)" },
											title: `重抽第 ${index + 1} 轮 · 第 ${slotIndex + 1} 张还在生成`,
										},
										row.pending === true && row.items.length === 0 ? "准备中" : "生成中",
									)
								: galleryCard(item, { badge: false }),
						),
					),
				);
			};

			/* 0.4.x t6-A：三块各自独立，都是 shell（一列）的直接子级。以前回执文字卡混在交付那一行
			里：它的宽度按窗格那把尺（GALLERY_W_MIN/MAX）画一张只有文字的信息卡，用户看到的就是
			「一排缩略图中间夹着一枚空窗格」，重抽的图也像是被塞回上一轮的画廊（真机反馈②）。
			现在回执单独一块（自己的小标题行）、重抽产物单独一组（「重抽结果 · N 张」）、交付行只剩
			真正交付的那几张。为空的块连标题都不出 —— 空标题配空行也是一种空窗格。 */
			return h(
				"div",
				{ style: shellStyle },
				receipts.length === 0
					? null
					: h(
							"div",
							{ key: "receipts", style: rowStyle, title: "插件回执：这一回合直跑重抽留下的记录（与产物分开看）" },
							h("span", { style: groupLabelStyle }, `插件回执（直跑重抽 ${receipts.length}）`),
							...receipts.map(receiptCard),
						),
				...retryReceiptBlocks.map((block, index) =>
					h(
						"div",
						{
							key: `retry-items-${block.receipt && block.receipt.id ? block.receipt.id : index}`,
							style: rowStyle,
							title: "这一轮重抽产出的文件（点击放大）",
						},
						h("span", { style: groupLabelStyle }, `重抽结果 · ${block.items.length} 张${block.receipt && typeof block.receipt.workflow === "string" && block.receipt.workflow !== "" ? ` · ${block.receipt.workflow}` : ""}`),
						...block.items.map((item) => galleryCard(item)),
					),
				),
				...retryLiveRows.map(retryLiveRowBlock),
				deliveredItems.length === 0
					? null
					: h(
							"div",
							{ key: "delivered", style: rowStyle, title: "本回合生成的 ComfyUI 产物（点击放大）" },
							...deliveredItems.map(galleryCard),
						),
				...liveRows.map(liveRowBlock),
				lightbox,
			);
		}

		/* =====================================================================
		   0.5.0 t3（需求①）：comfy_tts_form 的聊天内联勾选卡
		   ---------------------------------------------------------------------
		   宿主在每条 tool-call 行里开一个 keyed 子槽 tool.call.toolview（宿主 TOOL bundle
		   client.js:1967-1972：renderSlot("tool.call.toolview", owner, {entryKey: toolName,
		   fallback: GenericToolCard})），key 命中就替掉那行的默认外观，别的工具行不受影响。
		   宿主先例就是 ask_user_question 那张"表单＋按钮"卡（TOOL:2417-2432），说明这个槽
		   足以承载交互控件并回调宿主服务；inject:(sessionId)=>… 是这个槽的既有形态。
		   owner 摊平给组件的 props：{ callId, toolName, phase, block, cwd, home, loadImage,
		   useDisclosure, inspect }（TOOL:1935-1975）。

		   为什么卡片要自己去 GET /comfyui/tts/voices：comfy_tts_form 的 output 只声明了
		   schema:{type:"json"} + render，没有 presentationMeta ⇒ 宿主塞进 block.meta 里没有结构化
		   JSON，工具结果到卡片手里只剩 render 出来的那段文本（还会截到前 40 行）。路由那边
		   （lib/routes/tts.js）和工具 execute 用的是同一个 payload builder ttsFormPayloadOf，
		   所以按工具参数（text/language/gender）再拉一次 = 拿到的就是模型刚看到的那份清单，
		   不会漂移；顺带还给了"刷新清单"的能力（音色文件变了 / 刚上传 kind=tts 工作流）。
		   路由不可达时退一步去解析工具结果文本（ttsFormRosterFromResult），至少表还在。

		   纪律：这张卡只经 tool.call.toolview 长在聊天内容里 —— 不写 composer dock，
		   不碰 turnTail／ComfyTurnGallery（那是 T4 画廊那一轮的字段）。提交只走
		   POST /comfyui/tts/run（服务端 lib/routes/tts.js），模型不参与后续，产物落
		   tmp/<sessionId>/tts 并进 bus job，跟 comfy_tts 工具的产物同源。 */
		const TTS_FORM_TOOL_KEY = "comfy_tts_form";
		const TTS_FORM_VOICES_ROUTE = "/comfyui/tts/voices";
		const TTS_FORM_RUN_ROUTE = "/comfyui/tts/run";
		const TTS_FORM_SAMPLE_ROUTE = "/comfyui/tts/sample";
		const TTS_COUNT_LS_KEY = "comfyui.tts.count"; // 卡上的临时值，只影响这张卡，不改设置页 ttsCount
		const TTS_SUBMIT_LS_PREFIX = "comfyui.tts.submit."; // 「已提交」要活过刷新（docs/0.5.0-host-contract.md §4）
		const TTS_RESULT_LS_PREFIX = "comfyui.tts.result."; // 矩阵结果（音色×第N抽→文件）也要活过刷新/折叠
		const TTS_FORM_COUNT_MIN = 1;
		const TTS_FORM_COUNT_MAX = 4; // 跟服务端 lib/voices.js TTS_FORM_COUNT_MIN/MAX 同一条带
		const TTS_FORM_COUNT_FALLBACK = 2; // 临时值和工具 defaults 都没有时的兜底
		const TTS_RUN_MAX_ROWS = 16; // 服务端 lib/voices.js TTS_RUN_MAX_ROWS：音色 × 次数的上限
		const TTS_FORM_TEXT_PREVIEW = 160; // text 在卡上只做只读摘要，超了就截
		const TTS_FORM_TABLE_ROWS = 60; // 再长的清单也不许把聊天撑爆

		const clampTtsCount = (value) => {
			const parsed = Number.parseInt(value, 10);
			if (!Number.isInteger(parsed)) return null;
			return Math.min(TTS_FORM_COUNT_MAX, Math.max(TTS_FORM_COUNT_MIN, parsed));
		};
		// localStorage 在宿主 webview 里可用，但隐私模式／被禁的存储会抛：读失败＝没有临时值。
		const readTtsCountOverride = () => {
			try {
				const store = window.localStorage;
				if (!store) return null;
				return clampTtsCount(store.getItem(TTS_COUNT_LS_KEY));
			} catch {
				return null;
			}
		};
		const writeTtsCountOverride = (value) => {
			try {
				if (window.localStorage) window.localStorage.setItem(TTS_COUNT_LS_KEY, String(value));
			} catch {
				// 存不下就只是下次回到 defaults 优先级链，不该打断拖动
			}
		};

		/* 「中-男性-嘎子哥-东北/high.wav」→「中-男性-嘎子哥-东北 · high」：结果区按克隆源分组时
		   用它当小标题，比裸路径好认。 */
		const ttsVoiceDisplayName = (voicePath) =>
			String(voicePath ?? "")
				.replace(/^voices_examples\//, "")
				.split("/")
				.filter((segment) => segment !== "")
				.map((segment) => segment.replace(/\.[^.]+$/, ""))
				.join(" · ");
		const ttsSampleSrc = (voicePath) => `${TTS_FORM_SAMPLE_ROUTE}?voice=${encodeURIComponent(String(voicePath ?? ""))}`;
		const ttsAssetSrc = (filePath) => `/comfyui/assets/raw?path=${encodeURIComponent(String(filePath ?? ""))}`;
		/* 结果区从「一批」改成「多批」：同一张表可以点多次开始生成，每次是一批
		   {at, count, rows}；旧格式 {rows,count,at} 读的时候归一成一批（向后兼容）。 */
		const readTtsResult = (callId) => {
			if (callId === "") return null;
			try {
				const raw = window.localStorage ? window.localStorage.getItem(TTS_RESULT_LS_PREFIX + callId) : null;
				if (typeof raw !== "string" || raw === "") return null;
				const parsed = JSON.parse(raw);
				if (parsed && Array.isArray(parsed.runs)) return parsed;
				if (parsed && Array.isArray(parsed.rows) && parsed.rows.length > 0) return { runs: [{ at: parsed.at ?? 0, count: parsed.count ?? null, rows: parsed.rows }] };
				return null;
			} catch {
				return null;
			}
		};
		const writeTtsResult = (callId, value) => {
			if (callId === "") return;
			try {
				if (!window.localStorage) return;
				window.localStorage.setItem(TTS_RESULT_LS_PREFIX + callId, JSON.stringify(value));
				// OBS-4：这张表的结果只在当前会话有用，键不淘汰会越攒越多；按 at 留最近 8 张。
				const keep = [];
				for (let index = 0; index < window.localStorage.length; index += 1) {
					const key = window.localStorage.key(index);
					if (!key || !key.startsWith(TTS_RESULT_LS_PREFIX)) continue;
					let at = 0;
					try {
						const parsed = JSON.parse(window.localStorage.getItem(key) || "null");
						at = parsed && Array.isArray(parsed.runs) && parsed.runs[0] && Number.isFinite(parsed.runs[0].at) ? parsed.runs[0].at : 0;
					} catch {
						at = 0;
					}
					keep.push({ key, at });
				}
				keep.sort((a, b) => b.at - a.at);
				for (const stale of keep.slice(8)) window.localStorage.removeItem(stale.key);
			} catch {
				// 存不下就只是刷新后丢结果区，回执文字仍在
			}
		};

		/* 工具参数怎么从 owner 里拿：结果态在 block.call.argsRaw，进行态在 block.argsRaw
		   （跟宿主自己的 toolRowModel TOOL:307-320 一个取法）；万一宿主给的是已解析的 args
		   对象，也接。拿不到就返回 null —— 卡要能空跑不崩。 */
		const ttsFormToolArgs = (block) => {
			if (!block || typeof block !== "object") return null;
			const raws = [];
			if (block.call && typeof block.call.argsRaw === "string") raws.push(block.call.argsRaw);
			if (typeof block.argsRaw === "string") raws.push(block.argsRaw);
			for (const raw of raws) {
				if (typeof raw !== "string" || raw.trim() === "") continue;
				try {
					const parsed = JSON.parse(raw);
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
				} catch {
					// 流式 args 还没成一份合法 JSON：这轮先不解析，等下一次渲染
				}
			}
			const loose = block.call && block.call.args && typeof block.call.args === "object" ? block.call.args : null;
			if (loose === null) return null;
			const out = {};
			for (const key of ["text", "language", "gender", "voice"]) if (typeof loose[key] === "string") out[key] = loose[key];
			// 0.6.3 C9 (t41)：params 是对象不是字符串，宽松路径也要带上，否则模型估的那 13 个旋钮到不了运行侧。
			if (loose.params && typeof loose.params === "object" && !Array.isArray(loose.params)) out.params = loose.params;
			return Object.keys(out).length > 0 ? out : null;
		};

		/* 勾选卡的 params 腿（0.6.3 C9 / t41）：comfy_tts_form 入参里那 13 个语音旋钮
		   （max_chars_per_chunk / max_text_tokens_per_segment / temperature / top_p / top_k
		   加八枚情绪）得原样送到 POST /comfyui/tts/run，运行侧才认它们——白名单住在
		   lib/runtime.js 的 TTS_PARAM_SPECS，键名与大小写由服务端点名（越界与未知键它 400 回执）。
		   这里只判「有没有」：不挑键、不改写、不校验范围——客户端提前过滤会把
		   「模型估错参数」变成静默丢弃，那条该露出来的 400 就永远不露。
		   非对象 / 数组 / 空对象 ⇒ null ⇒ 提交体里连 params 这个键都不出现。 */
		const ttsRunParamsOf = (source) => {
			const raw = source && typeof source === "object" ? source.params : undefined;
			if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
			const keys = Object.keys(raw);
			if (keys.length === 0) return null;
			const out = {};
			for (const key of keys) out[key] = raw[key];
			return out;
		};
		const ttsFormResultText = (block) => {
			const content = block && Array.isArray(block.content) ? block.content : [];
			const parts = [];
			for (const item of content) if (item && typeof item.text === "string") parts.push(item.text);
			return parts.join("\n");
		};
		/* 兜底解析：工具 render 出来的行是 `${lang}/${gender}\t${label}\t${path}`（index.js:915）。
		   路由不可达时用它，至少表格还在；代价是工具文本只列前 40 条（truncated 要写在卡上）。 */
		const ttsFormRosterFromResult = (block) => {
			const text = ttsFormResultText(block);
			const voices = [];
			const seen = {};
			for (const line of text.split("\n")) {
				const parts = line.split("\t");
				if (parts.length !== 3) continue;
				const head = parts[0].trim();
				const label = parts[1].trim();
				const path = parts[2].trim();
				const slash = head.indexOf("/");
				if (slash <= 0 || label === "" || path === "" || seen[path]) continue;
				seen[path] = true;
				voices.push({ path, label, lang: head.slice(0, slash).trim(), gender: head.slice(slash + 1).trim() });
			}
			const suggested = [];
			const sug = text.match(/suggested=([^\n]*)/);
			if (sug) {
				for (const item of sug[1].split(",")) {
					const trimmed = item.trim();
					if (trimmed !== "" && trimmed !== "(none)") suggested.push(trimmed);
				}
			}
			const countMatch = text.match(/defaults:\s*count=(\d+)/);
			return {
				voices,
				suggested,
				defaults: { count: clampTtsCount(countMatch ? countMatch[1] : null) },
				truncated: /…\(\+\d+ 个音色/.test(text),
			};
		};

		const ttsFormShellStyle = {
			display: "flex",
			flexDirection: "column",
			gap: "8px",
			maxWidth: "min(760px, 100%)",
			boxSizing: "border-box",
			padding: "10px 12px",
			borderRadius: "10px",
			border: "1px solid var(--dsw-alias-border-l1)",
			background: "var(--dsw-alias-bg-layer-1)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: "12px",
			lineHeight: 1.45,
		};
		const ttsFormThStyle = { textAlign: "left", fontWeight: 600, padding: "4px 6px", color: "var(--dsw-alias-label-secondary)", borderBottom: "1px solid var(--dsw-alias-border-l1)", whiteSpace: "nowrap" };
		const ttsFormTdStyle = { padding: "3px 6px", verticalAlign: "top", color: "var(--dsw-alias-label-secondary)" };

		/* 0.5.0 真机诊断：把卡片包进一个自带的 ErrorBoundary。宿主那条 keyed 槽一旦渲染抛错，
		   SlotErrorBoundary 会把这条 entry 直接退役（abdicate），之后只剩 GenericToolCard 兜底，
		   Console 里往往只留一行红字，排查等于摸黑。包一层以后：错误显示在聊天行里、顺手存进
		   window.__dshComfyTtsCardError，卡片也不会被退役（下一轮事件还能重试渲染）。 */
		/* 测试夹具（tests/*_fixture_test.cjs）里的 React 是极简桩，可能没有 Component；真实宿主里
		   一定有。基类取 React.Component，缺了就退到一个自带 setState 的最小实现 —— 只影响桩环境，
		   真机上行为不变（错误仍被边界接住并显示在聊天行里）。 */
		const ComfyBoundaryBase =
			React && React.Component
				? React.Component
				: class {
						constructor(props) {
							this.props = props ?? {};
							this.state = {};
						}
						setState(next) {
							const patch = typeof next === "function" ? next(this.state, this.props) : next;
							this.state = { ...this.state, ...(patch ?? {}) };
						}
					};
		class ComfyTtsCardBoundary extends ComfyBoundaryBase {
			constructor(props) {
				super(props);
				this.state = { error: null };
			}
			static getDerivedStateFromError(error) {
				return { error };
			}
			componentDidCatch(error, info) {
				try {
					window.__dshComfyTtsCardError = {
						message: String((error && error.message) || error),
						stack: String((error && error.stack) || "").slice(0, 3000),
						componentStack: String((info && info.componentStack) || "").slice(0, 3000),
					};
				} catch {
					// 诊断写入失败不影响兜底 UI
				}
			}
			render() {
				const error = this.state.error;
				if (!error) return this.props.children;
				return h(
					"div",
					{ style: { ...ttsFormShellStyle, borderColor: "var(--dsw-alias-state-error-primary)" } },
					h("div", { style: { fontWeight: 600, color: "var(--dsw-alias-state-error-primary)" } }, "TTS 音色表单渲染失败（已隔离，不影响对话）"),
					h("div", { style: ttsFormTdStyle }, String((error && error.message) || error)),
					h("div", { style: { ...labelStyle, opacity: 0.7 } }, "完整堆栈见 Console：__dshComfyTtsCardError"),
				);
			}
		}
		/* 0.9.0 需求②（T3/C1）：扩图预览表 = 「2x4 控件表 + 原图大小/吸附/抽数 + 生成扩图」。
		   和 TTS 勾选表同一套 A2 两半（comfyOutpaintFormDefinition 在 :689 → 本组件的渲染器
		   挂在同名 key 上）；工具参数里模型能预填多少就预填多少，用户改的只是这张表的副本。
		   结构段只做「能渲染、能提交、能显示目标尺寸」；拖拽原图/拖角/拖尺寸框在 0.9.0 t5 叠上来，
		   它们只改这里的 draft，不改协议。 */
		/* ---- 0.9.0 扩图卡 · 常量 + 纯换算段 -------------------------------
		   这一段里没有 DOM、没有网络、没有 window：tests/outpaint_form_fixture_test.cjs 按这对标记
		   整段现势求值（并拿 lib/outpaint.js 的 resolveOutpaintGeometry 对拍），所以这里改了什么，
		   测试跑的就是什么；往这段里塞任何副作用都会把回归网打断。 */
		const OUTPAINT_FORM_RUN_ROUTE = "/comfyui/outpaint/run";
		const OUTPAINT_FORM_BOARD_ROUTE = "/comfyui/outpaint/board";
		/* 0.9.6 t15 需求① · t27：保存期增链没成功（旧条目压根没链、或那一步被挡下）时，
		   「增链为扩图」这个动作在客户端只做三件小事：造请求体、把回执读成结构、再换成一句中文回执。
		   这一段仍然【无 DOM / 无网络 / 无 window】—— tests/outpaint_form_fixture_test.cjs 按段标记
		   整段现势求值，所以这里改了口径，测试跑的就是现势。
		   回执形状（服务端 lib/routes/workflows.js:1085-1132 的 POST /workflows/outpaint-chain）：
		   · 刚写上链 ⇒ 200 { alreadyChained:false, outpaintChain, board:{kind,class,node,…}, carrier, notes[], problems[], graphFile }
		   · 本来就有外补链（作者自带 / 已经增过）⇒ 200 { alreadyChained:true, outpaintChain: 存着的元数据或 null, … }，图一个字节没改
		   · 没成 ⇒ 400 / 500 / 502 + body { error:"中文" }（sendError），或 200 里 problems 非空
		   ⚠️ 列表行只在【有插件元数据】时才带 outpaintChain（lib/workflows.js:2578）⇒ 「没有这条键」既可能是
		   作者自带画板、也可能是旧条目没链，两者在列表里分不出来 ⇒ 卡上这颗按钮只看预览表读到的 kit，不拿这条键去猜。 */
		const OUTPAINT_FORM_CHAIN_ROUTE = "/comfyui/workflows/outpaint-chain";
		const outpaintChainAddBodyOf = (name) => ({
			name: typeof name === "string" ? name : String(name === null || name === undefined ? "" : name),
			action: "add",
		});
		const outpaintChainStringsOf = (list) =>
			Array.isArray(list)
				? list.filter((text) => typeof text === "string" && text.trim() !== "").map((text) => text.trim())
				: [];
		const outpaintChainOutcomeOf = (result) => {
			const data = result && typeof result === "object" && result.data && typeof result.data === "object" ? result.data : null;
			const status = result && typeof result.status === "number" ? result.status : 0;
			const serverError = data && typeof data.error === "string" ? data.error.trim() : "";
			const already = !!data && data.alreadyChained === true;
			const stamped = !!data && data.outpaintChain !== null && data.outpaintChain !== undefined;
			const boardOut = data && data.board && typeof data.board === "object" ? data.board : null;
			const notes = outpaintChainStringsOf(data && data.notes);
			const problems = outpaintChainStringsOf(data && data.problems);
			// 「成功」只有两种：这次真写上链（带回元数据）或本来就有链。2xx 但两样都没有 ⇒ 按没成处理，别假称成功。
			const ok = !!result && result.ok === true && (already || stamped);
			if (ok) return { ok: true, already, chained: !already, board: boardOut, notes, problems, problem: "" };
			return {
				ok: false,
				already: false,
				chained: false,
				board: null,
				notes,
				problems,
				problem: serverError !== "" ? serverError : problems.join("；") || `HTTP ${status}`,
			};
		};
		/* 0.9.7 ②（backlog 375-378 · 队长裁定）：可见回执收成用户点名的那两句 —— 成功就是「已完成补链」，
		   幂等只说「本来就有」，失败仍带服务端原话（那是用户唯一能行动的信息）。画板档位与服务端 notes
		   不再进主提示，改走下面这把 outpaintChainDetailOf：卡片那一格的 title（tooltip）读得到，
		   服务端 notes／problems 本身一字未改，照样进回执与日志——命中哪种讲哪种，不美化、不替它圆场。
		   0.9.6 那两条语义护栏原地保留：没链上不能混成成功（chain-ui 3.8/3.9 + 自变异对照）、
		   幂等不能冒领「已增链」（chain-ui 2.9、card-render 14.4）。 */
		const outpaintChainDetailOf = (outcome) => {
			if (!outcome) return "";
			if (!outcome.ok) {
				const bits = [`服务端原话：${outcome.problem || "没有给出原因"}`];
				if (Array.isArray(outcome.notes) && outcome.notes.length > 0) bits.push(`notes：${outcome.notes.join("；")}`);
				if (Array.isArray(outcome.problems) && outcome.problems.length > 0) bits.push(`problems：${outcome.problems.join("；")}`);
				return bits.join("；");
			}
			const level = outcome.board ? OUTPAINT_FORM_KIT_LEVEL_LABELS[outcome.board.kind] ?? outcome.board.class ?? "" : "";
			const bits = [];
			if (level !== "") bits.push(`画板档位：${level}`);
			if (Array.isArray(outcome.notes) && outcome.notes.length > 0) bits.push(`服务端说明：${outcome.notes.join("；")}`);
			if (Array.isArray(outcome.problems) && outcome.problems.length > 0) bits.push(`服务端提示：${outcome.problems.join("；")}`);
			return bits.join("；");
		};
		const outpaintChainNoteOf = (outcome) => {
			if (!outcome) return "";
			if (!outcome.ok) return `增链失败：${outcome.problem || "服务端没有给出原因"}`;
			return outcome.already ? "这条链本来就有，没有改动图。" : "已完成补链。";
		};
		const OUTPAINT_FORM_COUNT_MIN = 1;
		const OUTPAINT_FORM_COUNT_MAX = 4;
		const OUTPAINT_FORM_MP_MIN = 1;
		const OUTPAINT_FORM_MP_MAX = 4;
		/* 0.9.3 t17 B（真机第三批·数值）：吸附窗口收成【0–48】，卡片默认【16】。
		   旧口径有三处不一致：常量 max 20、draft 初值兜底 5、快照读回兜底 5，
		   而预览（outpaintPreviewOf）/ 提交体（outpaintRunBodyOf）/ 整除数换算里兜底又是 0
		   ⇒ 用户在真机上看到的默认值「一会儿 0 一会儿 8」。现在【卡片造 draft 的两处】（初值 / 快照读回）
		   统一走 OUTPAINT_FORM_SNAP_DEFAULT；纯函数里「这个数压根不是数」的兜底仍留 0 = 不吸
		   （outpaintPreviewOf / outpaintRunBodyOf / 整除数换算）——那是缺数据的保守值，不是用户档。
		   「原图大小 / 像素吸附」两把滑条本来就读这两个常量 ⇒ 卡片与滑杆面板同一口径，不需要改第二处。
		   旧快照（≤48）原值保留，>48 由同一条 clamp 夹到 48 ⇒ 不需要迁移代码。
		   0.9.5 #5（backlog 0.9.4 第 16 条①收尾）：这里以前留着一句「已知口径冲突：index.js:2383 仍写
		   『像素吸附 0–20』⇒ 已报队长」，那条上报早已结案 —— 服务端那扇窗由 0.9.3 t18 抬到 48，现势
		   `index.js:2671` 的参数短说明写的就是「像素吸附 0–48（…卡片滑条是同一扇窗（0–48），滑条默认 16…)」。
		   唯一真源 = `lib/outpaint.js:162` 的 `OUTPAINT_LIMITS.snapMax = 48`（路由 400 的中文与 board 回显的
		   `limits.snap` 都从它派生，board 载荷里卡片也读得到）；下面这三枚常量是同一扇窗的【客户端副本】，
		   改一处必须同步另一处，同源钉在 tests/verify-outpaint-params.mjs §Q 与
		   tests/verify-description-regression-pins.mjs:177-178。历史段里的 0–20（docs/0.9.0-tool-descriptions-zh.md、
		   CHANGELOG 0.9.0 段）是当时冻结口径，不许追改。 */
		const OUTPAINT_FORM_SNAP_MIN = 0;
		const OUTPAINT_FORM_SNAP_MAX = 48;
		const OUTPAINT_FORM_SNAP_DEFAULT = 16;
		const OUTPAINT_FORM_SCALE_MIN = 0.2;
		const OUTPAINT_FORM_SCALE_MAX = 3;
		// 九档比例：前四档与反向比，最后 1:1（1:1 的反向就是自己）。末尾 ! 表示反向。
		const OUTPAINT_FORM_RATIO_TOKENS = ["9:16", "2:3", "4:5", "1:1", "5:4", "3:2", "16:9"];
		const OUTPAINT_FORM_MODE_LABELS = { pixels: "固定像素", ratio: "固定比例", targetRatio: "目标比例", resolution: "目标分辨率" };
		/* 0.9.3 ④ + t6 复审 F-b：draft.mode 现在只有【三档】—— 「固定比例」那一行写的是同一份整数 pads
		   （OUTPAINT_FORM_ROW_MODE.ratios === "pixels"），UI 上那行仍然借用 MODE_LABELS.ratio 当行名，
		   所以 MODE_LABELS 里留着 ratio 是对的，但【卡记忆恢复】不能再认它：0.9.2 的旧快照里 mode="ratio"
		   要是原样放回来，这张卡就落进一条没人再写的档（拖原图块、run body、换算三处的 "ratio" 分支只是
		   防脏值的兜底），行为说不清。恢复白名单收成三档，旧快照里的 ratio 回落 pixels（② 的原图块拖回
		   「改四边」，而不是静默退回平移）。 */
		const OUTPAINT_FORM_RESTORE_MODES = { pixels: true, targetRatio: true, resolution: true };
		/* 行标签 radio（F6）下面那行小字：这一档往服务端发的是哪一族字段。 */
		const OUTPAINT_FORM_MODE_HINTS = { pixels: "四边像素 ±3000", ratio: "四边比例 0–3", targetRatio: "比例 + MP 换算", resolution: "目标宽高 64–4096" };
		/* F1（t8 复核 F1）：UI 是四档，线上只有三个 mode 词（lib/outpaint.js:46 OUTPAINT_MODES）。
		   「固定比例」不是新的 mode，它是 mode=pixels 的另一种给法（ratios 而非 padsPx），所以这张表
		   把 UI 档映射成 wire 词；提交与预填都只走它，fixture 钉的是表里的 wire 值。 */
		const OUTPAINT_FORM_WIRE_MODE = { pixels: "pixels", ratio: "pixels", targetRatio: "ratio", resolution: "resolution" };
		/* 0.9.3 ⑦：卡内轮次键（cardRun）的形状闸，与服务端 lib/outpaint.js:2116 同一张正则
		   （tests/verify-0.9.3-server.mjs 钉服务端那张，新夹具跨侧对拍这两张必须同字）。
		   这一枚由卡片每次 submit 自造，只用于认领这一轮的逐张 live 产物与回执 slots ——
		   它【不是】tool callId：同一张预览表重抽多次，每次都算新的一轮（F-B11/B12 会并轮）。 */
		const OUTPAINT_CARD_RUN_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
		/* 生成一枚合法轮次键：callId（卡片身份）+ 递增序号 + 提交时刻，全部把非法字符换成 "_"，
		   末尾裁到 64。纯函数：同一入参出同一个键 ⇒ 夹具可钉死，不依赖 Math.random。 */
		const outpaintCardRunOf = (callId, seq, stamp) => {
			const raw = `${String(callId ?? "card").replace(/[^A-Za-z0-9_-]/g, "_")}-r${Math.max(1, Math.round(outpaintNumOf(seq, 1)))}-${Math.abs(Math.round(outpaintNumOf(stamp, 0))) || 1}`;
			const safe = raw.replace(/[^A-Za-z0-9_-]/g, "_");
			if (safe.length >= 8) return safe.slice(0, 64);
			return `${safe}${"x".repeat(8 - safe.length)}`.slice(0, 64);
		};
		/* F3：卡片的输入窗口 = 服务端 OUTPAINT_LIMITS（lib/outpaint.js:60）的窗口，
		   越界值既不写进 draft、也不进提交体；数值由 fixture 跨侧钉（读 lib/outpaint.js 的常量比对）。 */
		const OUTPAINT_FORM_RES_MIN = 64;
		const OUTPAINT_FORM_RES_MAX = 4096;
		const OUTPAINT_FORM_PAD_ABS = 3000;
		const OUTPAINT_FORM_ROUND_TO = 32;
		const OUTPAINT_FORM_RATIO_EXPAND_MAX = 3;
		// 服务端 OUTPAINT_LIMITS.ratioPairMax：W:H 两个数各自的整数上限（超了就退回白名单档）。
		const OUTPAINT_FORM_RATIO_PAIR_MAX = 100;
		// 服务端 OUTPAINT_LIMITS.maxSingleSideCrop（lib/outpaint.js:78）：latent 与画布的单边差超过它，
		// 编码器就不再补灰边、改走整图缩放 → 内核直接 400，卡片提前禁提交。
		const OUTPAINT_FORM_CROP_TOL = 64;
		// 服务端 PAD_COLOR（lib/outpaint.js:44）；board 返回 padColor 时以服务端那份为准。
		const OUTPAINT_FORM_PAD_COLOR = "#808080";
		// board/preview 报「这一轮四边是怎么来的」，F4 要求用户能看出吸附有没有改画布
		const OUTPAINT_FORM_PADS_SOURCE_LABELS = {
			asked: "用户填的四边原值（吸附没改动画布，原样提交）",
			snapped: "吸附改了画布 → 按 distributePads 居中重算四边",
			distributed: "按「目标画布 − 原图」居中分配（distributePads）",
		};
		const OUTPAINT_FORM_KIT_LEVEL_LABELS = { "goohai-board": "孤海外补画板", "goohai-trio": "孤海裁剪三件套", "core-pad": "核心补边节点", none: "未命中" };
		const outpaintNumOf = (value, fallback) => {
			const parsed = Number(value);
			return Number.isFinite(parsed) ? parsed : fallback;
		};
		const outpaintClampOf = (value, lo, hi, fallback) => {
			const parsed = Number(value);
			if (!Number.isFinite(parsed)) return fallback;
			return Math.min(hi, Math.max(lo, parsed));
		};
		/* F4：预览换算不得自成一派。以下五个函数是服务端 lib/outpaint.js 的同一串算式在卡片里的
		   即时预览版：roundTo(:162) / ratioCanvas(:228) / snapCanvas(:570，只 ceil) / distributePads(:581) /
		   latent(:453)。tests/outpaint_form_fixture_test.cjs 会 dynamic import 真内核
		   resolveOutpaintGeometry，把同一份 draft 的 canvas / pads 逐值对拍，漂移就判红。 */
		const outpaintRoundToOf = (value, multiple) => (multiple > 0 ? Math.round(value / multiple) * multiple : Math.round(value));
		const outpaintPadIntOf = (value) => Math.max(-OUTPAINT_FORM_PAD_ABS, Math.min(OUTPAINT_FORM_PAD_ABS, Math.round(outpaintNumOf(value, 0))));
		const outpaintRatioExpandOf = (value) => Math.max(0, Math.min(OUTPAINT_FORM_RATIO_EXPAND_MAX, outpaintNumOf(value, 0)));
		const outpaintResIntOf = (value) => Math.max(OUTPAINT_FORM_RES_MIN, Math.min(OUTPAINT_FORM_RES_MAX, Math.round(outpaintNumOf(value, OUTPAINT_FORM_RES_MIN))));
		/* ratios → 像素：服务端 ratioExpandToPixels（lib/outpaint.js:221）就是 trunc(边长 × 比例)。 */
		const outpaintRatioPxOf = (side, ratio) => {
			const edge = Number(side);
			const expand = outpaintRatioExpandOf(ratio);
			if (!Number.isFinite(edge) || edge <= 0) return 0;
			return Math.trunc(edge * expand);
		};
		/* distributePads（t16 内核 :581-599）：目标画布 − 缩放后的原图 → 四边居中分配，奇数余数给右/下，
		   ±marginAbs 夹取（超限带 note），任一边为负再补一条「画板保底 10%，可能裁不到底」的 note。
		   只有 ratio / resolution 两族走它 —— pixels 族的四边是用户填的原值，内核不改（:470-480）。 */
		const outpaintDistributeOf = (canvas, base, notes) => {
			if (!canvas || !base) return null;
			const dw = canvas.width - base.width;
			const dh = canvas.height - base.height;
			const pads = { left: Math.trunc(dw / 2), right: dw - Math.trunc(dw / 2), top: Math.trunc(dh / 2), bottom: dh - Math.trunc(dh / 2) };
			for (const key of ["left", "right", "top", "bottom"]) {
				if (Math.abs(pads[key]) > OUTPAINT_FORM_PAD_ABS) {
					if (notes) notes.push(`${key} 边距 ${pads[key]}px 超出画板节点 ±${OUTPAINT_FORM_PAD_ABS} 的范围，已夹取`);
					pads[key] = Math.max(-OUTPAINT_FORM_PAD_ABS, Math.min(OUTPAINT_FORM_PAD_ABS, pads[key]));
				}
			}
			return pads;
		};
		/* ratioCanvas（:228）：先定长边（sqrt(面积 × 长边/短边比)），再按同一长边推短边；
		   两边各按 32 取整并夹 64–4096 —— 不是「每边各自按 mp 面积开方」，那样长边会偏小。
		   0.9.11 t5（t3 F2）：把「面积窗口」（MP 滑条那 1–4）从这个算法里拆出来。内核 ratioCanvas
		   （lib/outpaint.js:322-326）同样把 mp 夹进 1–4 ⇒ 窗口内的提交仍走 ratio+mp，与内核一字同式
		   （fixture 的现势对拍不破）；窗口外的面积改用 resolution 族表达（width/height 能表达任意画布），
		   那条路【不夹面积】，所以这里要留一份不按窗口夹的算法 outpaintRatioCanvasRealOf。 */
		const outpaintRatioCanvasAreaOf = (aspect, areaPx) => {
			if (!aspect) return null;
			const w = aspect.w;
			const h = aspect.h;
			if (!(w > 0) || !(h > 0) || !(areaPx > 0)) return null;
			const longSide = Math.sqrt(areaPx * (Math.max(w, h) / Math.min(w, h)));
			const longRounded = Math.min(OUTPAINT_FORM_RES_MAX, Math.max(OUTPAINT_FORM_RES_MIN, outpaintRoundToOf(longSide, OUTPAINT_FORM_ROUND_TO)));
			const shortRounded = Math.min(OUTPAINT_FORM_RES_MAX, Math.max(OUTPAINT_FORM_RES_MIN, outpaintRoundToOf(longRounded * (Math.min(w, h) / Math.max(w, h)), OUTPAINT_FORM_ROUND_TO)));
			return { width: w >= h ? longRounded : shortRounded, height: w >= h ? shortRounded : longRounded };
		};
		/* 窗口内：与内核 ratioCanvas 同式（先把 mp 夹进滑条窗口 1–4）。 */
		const outpaintRatioCanvasOf = (aspect, mp) => outpaintRatioCanvasAreaOf(aspect, Math.min(OUTPAINT_FORM_MP_MAX, Math.max(OUTPAINT_FORM_MP_MIN, outpaintNumOf(mp, 1))) * 1000000);
		/* 窗口外（0.9.11 t5 F2）：按【真实面积】开，不夹滑条窗口；提交那一发同时改走 resolution 族。 */
		const outpaintRatioCanvasRealOf = (aspect, mp) => outpaintRatioCanvasAreaOf(aspect, outpaintNumOf(mp, 0) * 1000000);
		/* ===== 镜像 lib/outpaint.js 的换算（改这里必须同步改内核，fixture 现势对拍） ======
		   t16 落 X1（内核 :470-480 / :560-578）后语义变成：
		   · pixels（固定像素 / 固定比例）= 原图(含 scale) + 四边 **精确相加**，插件**不吸画布、
		     也不居中重算四边**（守恒 `原图 + 四边 == 画布`；snap 只走画板节点「整除数」combo
		     0/8/16/32/64 与 latent 的 32 取整两条路，四边原样提交）；
		   · ratio / resolution 画布是插件选的，允许吸，但**只向上取整**（ceil）——向下取整会把
		     目标画布压到原图以下 = 凭空多一次向内裁；
		   · 四边还要过识别到的画板变体自己的口径（内核 VARIANT_PAD_RULES：按比例 / 按方向 只接受 ≥0；
		     核心补边（ImagePadKJ 一类）与 ExtendCanvasV2 从 0.9.9 需求①起**能向内裁** —— 前者由插件在
		     画板上游插核心 ImageCrop 先裁原图、后者自己就吃负数；可视化向内裁每轴保底 10% 原图。
		     向内裁的上限从 0.9.9 起按**每轴合计**算，不是每边）；
		   · 长边超编码器上限（4096）时按这一轴两条**向外补边**的相对比例分摊差量，向内裁的负边距原样
		     保留（D13：老代码一见负数就报「吸不下」，等于禁止内扩 + 超上限同时出现）；
		   · latent 按 32 取整，与画布差超过节点 cover-crop 容差 64px 时服务端会直接报错。
		   卡片按这份语义画预览，**不在交互层另立第二套几何**；内核再改（t16 之后）就同步改这里，
		   fixture 的 11 组对拍会立刻变红提醒。 */
		/* snapCanvas(…, { round: "ceil" })（内核 :570-578）：snap 是「几像素一档」，0 = 不吸附；
		   吸完夹 1–maxSide；snap 为小数或非整数时不吸（内核那句 Number.isInteger(snap)）。 */
		const outpaintSnapCeilOf = (width, height, snap, maxSide) => {
			const w = Math.round(width);
			const h = Math.round(height);
			if (!Number.isInteger(snap) || snap < 1) return { width: w, height: h, snapped: false };
			const stepOne = (value) => Math.min(maxSide, Math.max(1, Math.max(snap, Math.ceil(value / snap) * snap)));
			const next = { width: stepOne(w), height: stepOne(h) };
			return { width: next.width, height: next.height, snapped: next.width !== w || next.height !== h };
		};
		/* 守恒式 canvasFromPads（内核 :601-607）：画布 = 原图(含 scale) + 四边（负 = 向内裁）。
		   pixels 档只走这一条，不做任何取整。 */
		const outpaintCanvasFromPadsOf = (base, pads) => ({
			width: Math.max(1, Math.round(base.width + pads.left + pads.right)),
			height: Math.max(1, Math.round(base.height + pads.top + pads.bottom)),
		});
		/* 0.9.11 retest 复测③（队长裁定 D3/D4/D5）：四行读数的【唯一】派生口。
		   病灶（用户复测原话「点击目标宽高比/目标分辨率有『档位切换』感：固定像素、固定比例、目标宽高比、
		   目标分辨率四组数值联动基准错开」）：pads 与 width/height 各存各的 ——
		   · 改「目标宽」只写 width（pads 一动不动 ⇒「外扩边距」那行读数不变，预览外框却按内核的画布扩了）；
		   · 改「外扩边距 / 外扩比例」只写 pads（width/height 一动不动 ⇒「目标分辨率」那两格显示旧数，
		     而提交又不发它们 = 用户说的「两数不变但无效」）；
		   · 点目标比例 chip 又拿 draft.mp 里那个【陈旧面积】重算画布（截图里占位写 1.5MP，chip 一点面积翻倍）。
		   合起来就是「切到另一套参数」。统一口径：几何只有一份 = 画布 + 四边（守恒式），四行都是它的显示：
		   · outpaintGeomFromPadsOf：这一行拥有四边（固定像素 / 外扩比例 / 拖裁框）⇒ 宽高由 canvasFromPads 派生；
		   · outpaintGeomFromCanvasOf：这一行拥有画布（目标分辨率 / 目标比例 chip / MP 滑条）⇒ 四边由内核同款
		     distributePads 派生，画布先过内核 snapCanvas(round:"ceil")（D4：打 1300 · 吸附 16px ⇒ 1312，
		     每边比逻辑值 +50 多出的那 6px 就是这一格吸附，UI 必须明说，不能让用户以为少了 6px）；
		   · 两条都顺手把 mp 收养成【当前生效面积】（D3：chip 只改形状不改面积，面积只有 MP 滑条能显式改）。
		     0.9.11 t5（t3 F2）：收养的是真实面积，不再夹进滑条那 1–4 的窗口 —— 上一版把 1312×624
		     （0.8187MP）抬成 1MP，于是点一下 chip 面积凭空涨 22%（复测③ 的「档位切换感」），
		     而且滑条读数（1）与卡片画的画布（0.82MP）说的不是同一个数。窗口只约束滑条与 ratio+mp 提交族：
		     面积落在窗外时提交改走 resolution 族（见 outpaintRunBodyOf），滑条自己仍只能在 1–4 里拖
		     —— 用户一拖就是显式改面积（D3）。0.1 是滑条步长，也是这个收养值的下限（再小的画布也读 0.1MP）。
		   · 线上提交体仍是三族（D5：padsPx / ratio+mp / width+height 各自保留，内核接受面一字不动）。 */
		const outpaintGeomAdoptMpOf = (canvas) => (canvas && Number.isFinite(canvas.width) && Number.isFinite(canvas.height) && canvas.width > 0 && canvas.height > 0
			? Math.max(0.1, Math.round((canvas.width * canvas.height) / 100000) / 10)
			: null);
		const outpaintGeomFromPadsOf = (base, pads) => {
			if (!base || !pads) return null;
			const canvas = outpaintCanvasFromPadsOf(base, pads);
			return { source: "pads", canvas, pads, width: canvas.width, height: canvas.height, mp: outpaintGeomAdoptMpOf(canvas), snapped: false, snapFrom: null };
		};
		const outpaintGeomFromCanvasOf = (base, canvas, snap, notes) => {
			if (!base || !canvas) return null;
			const asked = { width: Math.round(canvas.width), height: Math.round(canvas.height) };
			const snappedCanvas = outpaintSnapCeilOf(asked.width, asked.height, snap, OUTPAINT_FORM_RES_MAX);
			const target = { width: snappedCanvas.width, height: snappedCanvas.height };
			const pads = outpaintDistributeOf(target, base, Array.isArray(notes) ? notes : []);
			if (pads === null) return null;
			return {
				source: "canvas",
				canvas: target,
				pads,
				width: target.width,
				height: target.height,
				mp: outpaintGeomAdoptMpOf(target),
				snapped: snappedCanvas.snapped === true,
				snapFrom: asked,
			};
		};
		/* 画板变体的边距口径（内核 VARIANT_PAD_RULES / axisCropBudget / fitPadsToVariantRule）。padRule 由
		   board 路由给（payload.padRule），认不出变体时是 null。这里镜像的是**夹取**那半边；
		   forbidCrop:true（按比例 / 按方向）那半边内核直接抛 422（节点会自己把负数夹成 0 = 写的和跑的
		   不是一个数），卡片把它变成 blockedReason，让用户在点「生成扩图」之前就看得见，而不是等一次 422。 */
		const outpaintPadAxesOf = [["left", "right", "width"], ["top", "bottom", "height"]];
		/* axisCropBudget（内核 :818-822）：这一轴**合计**最多能向内裁几像素 —— visual 照节点的
		   `_limit_crops`（外补画板（可视化）.py:14-25：budget = size − ceil(size×0.1)，每轴保底 10% 原图）；
		   预裁 / 原生裁档（core-pad、extend-canvas）= 向内裁后这一轴至少留 cropKeepMin px。读不出边长 → null（不猜）。 */
		const outpaintCropBudgetOf = (rule, side) => {
			if (!rule) return null;
			const edge = Number(side);
			if (!Number.isFinite(edge) || edge <= 0) return null;
			if (Number.isFinite(rule.cropFloorRatio)) return edge - Math.ceil(edge * (1 - rule.cropFloorRatio));
			if (Number.isFinite(rule.cropKeepMin)) return edge - rule.cropKeepMin;
			return null;
		};
		/* 单边**输入窗口**的下限：键入 / 拖拽拿它当闸（单看一边时，这一边的向内裁本来就不可能超过整轴的
		   预算，所以这里比内核的第 1 步紧一点不影响结果）。内核第 1 步只按 rule.min 夹，每轴合计的账由
		   outpaintFitPadsOf 的第 2 步按**节点同一分摊写法**结清 ⇒ 卡片预览的数 == 提交 body 的数。 */
		const outpaintPadFloorOf = (rule, side) => {
			if (!rule) return null;
			const budget = outpaintCropBudgetOf(rule, side);
			if (budget !== null) return Math.max(-budget, Number.isFinite(rule.min) ? rule.min : Number.NEGATIVE_INFINITY);
			return Number.isFinite(rule.min) ? rule.min : null;
		};
		const outpaintFitPadsOf = (pads, rule, base, notes) => {
			if (!rule || !pads) return { pads, blocked: "" };
			let next = pads;
			let blocked = "";
			// 1) 单边窗口（内核 fitPadsToVariantRule 第 1 步 :838-856：只按 rule.min / rule.max 夹，
			//    向内裁的「这一轴还能裁多少」不在这里结，留给下面第 2 步按节点的口径结）。
			for (const key of ["left", "right", "top", "bottom"]) {
				const floor = Number.isFinite(rule.min) ? rule.min : null;
				const ceil = Number.isFinite(rule.max) ? rule.max : null;
				const value = pads[key];
				if (floor !== null && value < floor) {
					if (rule.forbidCrop === true) {
						blocked = `${rule.variant} 画板节点的 ${key} 只接受 ${rule.min}..${rule.max}（这个节点不接受向内裁）：现在填了 ${value}px。把这一边改成 ≥${rule.min}，或换一条用「${"孤海外补画板可视化"}」的工作流（它自己就能向内裁；core-pad 与 ExtendCanvasV2 这两档也能向内扩 —— 前者由插件在画板上游预裁原图、后者节点自己吃负数）。`;
						continue;
					}
					next = { ...next, [key]: floor };
					if (notes) notes.push(`${key} 超出该画板允许的 ${rule.min}..${rule.max}，已夹到 ${floor}${rule.forbidCrop === "resize" ? "（按目标宽高是「扩比例」口径：目标比原图小时它会先等比缩小原图再按负边距裁，原图区逐像素守恒不成立）" : ""}`);
					continue;
				}
				if (ceil !== null && value > ceil) {
					next = { ...next, [key]: ceil };
					if (notes) notes.push(`${key} 超过该节点上限 ${ceil}px，已夹到 ${ceil}`);
				}
			}
			// 2) 每轴的向内裁**合计**（内核 :861-874）：孤海节点限的是每轴合计（不是每边），预裁档是
			//    「向内裁后至少留 1px」。分摊也照节点的写法（floor(budget×a/(a+b)+0.5)，另一边吃余数），
			//    否则卡片画的预览、回执的四边和画板实际跑的四边又是三个数（0.9.9 需求① D1 的根因）。
			for (const [ka, kb, sideKey] of outpaintPadAxesOf) {
				const budget = outpaintCropBudgetOf(rule, base ? base[sideKey] : null);
				if (budget === null) continue;
				const a = Math.min(0, Number(next[ka]) || 0);
				const b = Math.min(0, Number(next[kb]) || 0);
				if (a + b >= -budget) continue;
				const aAbs = -a;
				const bAbs = -b;
				const first = Math.floor((budget * aAbs) / (aAbs + bAbs) + 0.5);
				next = { ...next, [ka]: aAbs > 0 ? -first : next[ka], [kb]: bAbs > 0 ? -(budget - first) : next[kb] };
				if (notes) notes.push(`${ka}/${kb} 向内裁合计 ${a + b}px，超过这一轴原图 ${base ? base[sideKey] : "?"}px 能裁的上限 -${budget}px（${Number.isFinite(rule.cropFloorRatio) ? "画板节点每轴保底 10% 原图" : `向内裁后这一轴至少留 ${rule.cropKeepMin}px`}）：已按原比例分摊 → ${next[ka]} / ${next[kb]}；请求 ${a + b}px / 生效 ${next[ka] + next[kb]}px / 被夹掉 ${-a - b + next[ka] + next[kb]}px（0.9.11 复测② D2：卡片与预览显示的是生效值，不是请求值）`);
			}
			return { pads: next, blocked };
		};
		/* shrinkPadsToMaxSide（内核 :886-…）：长边超上限就把差量按这一轴两条**向外补边**的相对比例分摊，
		   分摊后守恒式仍成立（画布 = 原图 + 新四边）。0.9.9 需求① D13：向内裁在这一轴上是**缩**画布的，
		   老代码一见负数就报 impossible ⇒ 「内扩 + 长边超上限」直接被卡片禁掉；现在只吸向外补边，
		   负边距原样保留，只有向外补边不够吸才是 impossible（服务端同一口径，会 400）。 */
		const outpaintShrinkPadsOf = (pads, canvas, base, limits) => {
			const maxSide = Number(limits && limits.maxSide) > 0 ? Number(limits.maxSide) : OUTPAINT_FORM_RES_MAX;
			const horizontal = canvas.width >= canvas.height;
			const ka = horizontal ? "left" : "top";
			const kb = horizontal ? "right" : "bottom";
			const axisSide = horizontal ? base.width : base.height;
			const longSide = horizontal ? canvas.width : canvas.height;
			const delta = longSide - maxSide;
			if (delta <= 0) return { pads, canvas, shrank: 0 };
			if (axisSide > maxSide) return { pads, canvas, shrank: 0, impossible: `原图${horizontal ? "宽" : "高"} ${axisSide}px 本身就超过编码器上限 ${maxSide}：把原图大小降到 ≤ ${(maxSide / Math.max(1, axisSide)).toFixed(3)}（这一条不是边距能救的）` };
			const grow = Math.max(0, pads[ka]) + Math.max(0, pads[kb]);
			if (grow < delta) return { pads, canvas, shrank: 0, impossible: `画布长边 ${longSide} 超过编码器上限 ${maxSide}，而${horizontal ? "左右" : "上下"}这一轴的向外补边只有 ${grow}px，吸不下 ${delta}px 的差量：把${horizontal ? "左右" : "上下"}向外的补边之和降到 ≤ ${Math.max(0, grow - delta)}px（向内裁的负边距不参与吸附，原样保留）` };
			const keep = grow - delta;
			const next = { ...pads };
			// 向内裁（负边距）不参与吸附（内核同一写法）：它在这一轴上是缩画布的，动它等于改用户要裁的量。
			// 只分摊向外补边；某一边本来就是负/零时，差量全落在另一边的正补边上，守恒照旧成立。
			const posA = Math.max(0, pads[ka]);
			const posB = Math.max(0, pads[kb]);
			const newA = posA === 0 ? 0 : Math.floor((keep * posA) / grow);
			next[ka] = pads[ka] < 0 ? pads[ka] : newA;
			next[kb] = pads[kb] < 0 ? pads[kb] : keep - newA;
			return { pads: next, canvas: outpaintCanvasFromPadsOf(base, next), shrank: delta };
		};
		/* 一次预览 = 服务端 resolveOutpaintGeometry(:325) 的同一串。
		   返回 { canvas, pads, askedPads, padsSource, latent, scaledSource, snap, notes, blocked, cropGap }；
		   padsSource = "asked"（pixels：用户填的就是最终值，内核原样提交）|
		                "snapped"（pixels 但长边超上限 → 内核按相对比例改过四边）|
		                "distributed"（ratio / resolution：按目标画布 − 原图 居中分配）|
		                "nodeRule"（四边被画板变体口径夹过 → 画布随之重算）；
		   blocked ≠ "" = 这条参数组合服务端会 422/400，卡片据此禁按钮；
		   cropGap = |latent − canvas| 的最大单边差，> limits.maxSingleSideCrop(64) 时服务端报错。 */
		const outpaintPreviewOf = (source, draft, padOptions) => {
			if (!source || !(outpaintNumOf(source.width, 0) > 0) || !(outpaintNumOf(source.height, 0) > 0)) return null;
			const notes = [];
			const rule = padOptions && padOptions.padRule ? padOptions.padRule : null;
			const limits = padOptions && padOptions.limits ? padOptions.limits : null;
			const maxSide = Number(limits && limits.maxSide) > 0 ? Number(limits.maxSide) : OUTPAINT_FORM_RES_MAX;
			const cropTol = Number(limits && limits.maxSingleSideCrop) > 0 ? Number(limits.maxSingleSideCrop) : OUTPAINT_FORM_CROP_TOL;
			const scale = outpaintClampOf(draft.scale, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, 1);
			const base = scale === 1 ? { width: Math.round(source.width), height: Math.round(source.height) } : {
				width: Math.max(1, Math.round(source.width * scale)),
				height: Math.max(1, Math.round(source.height * scale)),
			};
			const snap = Math.round(outpaintClampOf(draft.snap, OUTPAINT_FORM_SNAP_MIN, OUTPAINT_FORM_SNAP_MAX, 0));
			let canvas = null;
			let pads = null;
			let askedPads = null;
			let padsSource = "asked";
			let blocked = "";
			if (draft.mode === "targetRatio") {
				/* 0.9.11 t7（t6 F7）：预览与提交体【同一条族规则】—— 见 outpaintRunBodyOf 的 ratio 支
				   （0.9.11 t5 那一段：真实面积落在内核 mp 窗口之外时，这一发改走 resolution 族）。
				   内核 ratio 族的 mp 窗口是 1–4（lib/outpaint.js:167 mpMin=1、ratioCanvas :322-326 同样夹 1–4），
				   预览要是无条件按窗口换算，卡片上画的画布与真跑出来的就是两个数：<1MP 被抬进 1MP、>4MP 被压回 4MP。
				   窗外取这一行已经联动出来的宽高（chip 会把真实宽高写进 draft），没有就按【真实面积】换算
				   （outpaintRatioCanvasRealOf，与提交体同一枚）；窗内仍走与内核 ratioCanvas 同式的 outpaintRatioCanvasOf。
				   后面 snap + 居中分配照原样跑，吸附口径没动（0.9.3 ⑩：打的数留在框里，真跑时内核同样向上 ceil 吸）。 */
				const aspect = outpaintRatioAspectOf(draft.ratio);
				const mpReal = outpaintNumOf(draft.mp, 1);
				const outsideWindow = aspect !== null && (mpReal < OUTPAINT_FORM_MP_MIN || mpReal > OUTPAINT_FORM_MP_MAX);
				const box = outsideWindow
					? (outpaintNumOf(draft.width, 0) > 0 && outpaintNumOf(draft.height, 0) > 0
						? { width: outpaintNumOf(draft.width, 0), height: outpaintNumOf(draft.height, 0) }
						: outpaintRatioCanvasRealOf(aspect, mpReal))
					: outpaintRatioCanvasOf(aspect, outpaintClampOf(draft.mp, OUTPAINT_FORM_MP_MIN, OUTPAINT_FORM_MP_MAX, 1));
				if (!box) return null;
				const snapped = outpaintSnapCeilOf(box.width, box.height, snap, maxSide);
				canvas = { width: snapped.width, height: snapped.height };
				pads = outpaintDistributeOf(canvas, base, notes);
				padsSource = "distributed";
			} else if (draft.mode === "resolution") {
				/* 0.9.2 ⑨：这一档的两格可以留空（draft 为 null）= 跟其它档联动，联动值就是
				   「按当前生效四边算出的画布」。留空时不再被 outpaintResIntOf 夹成 64，
				   也不回落到 1024 那个写死的初值 —— 于是「清空 → 恢复联动」真的能清空。
				   两格都填了才按用户给的宽高走（0.9.1 口径不变）。 */
				const linked = outpaintLinkedCanvasOf(source, draft);
				const asked = {
					width: outpaintResIntOf(draft.width ?? (linked ? linked.width : undefined)),
					height: outpaintResIntOf(draft.height ?? (linked ? linked.height : undefined)),
				};
				const snapped = outpaintSnapCeilOf(asked.width, asked.height, snap, maxSide);
				canvas = { width: snapped.width, height: snapped.height };
				pads = outpaintDistributeOf(canvas, base, notes);
				padsSource = "distributed";
			} else {
				askedPads = draft.mode === "ratio"
					? {
						left: outpaintRatioPxOf(base.width, draft.ratios.left),
						right: outpaintRatioPxOf(base.width, draft.ratios.right),
						top: outpaintRatioPxOf(base.height, draft.ratios.top),
						bottom: outpaintRatioPxOf(base.height, draft.ratios.bottom),
					}
					: {
						left: outpaintPadIntOf(draft.pads.left),
						right: outpaintPadIntOf(draft.pads.right),
						top: outpaintPadIntOf(draft.pads.top),
						bottom: outpaintPadIntOf(draft.pads.bottom),
					};
				pads = { ...askedPads };
				padsSource = "asked";
				if (snap >= 1) notes.push(`snap=${snap} 在固定像素档不改四边也不吸画布（守恒：原图 + 四边 == 画布），只经画板节点「整除数」与 latent 的 ${OUTPAINT_FORM_ROUND_TO} 取整生效`);
			}
			// 四边先过画板变体口径（内核 step 3，:450-467）：改过且画布已知 → 按新四边重算画布。
			if (rule && pads) {
				const fitted = outpaintFitPadsOf(pads, rule, base, notes);
				if (fitted.blocked !== "") blocked = fitted.blocked;
				if (fitted.pads !== pads) {
					pads = fitted.pads;
					padsSource = "nodeRule";
					if (canvas) canvas = outpaintCanvasFromPadsOf(base, pads);
				}
			}
			// pixels 档的画布在这里才落地（内核 :475-480）：精确相加，不吸附。
			if (pads && !canvas) canvas = outpaintCanvasFromPadsOf(base, pads);
			// 长边超上限：按相对比例分摊差量（内核 step 5，:484-497）。
			if (pads && canvas) {
				const shrunk = outpaintShrinkPadsOf(pads, canvas, base, limits || { maxSide });
				if (shrunk.impossible) blocked = blocked || shrunk.impossible;
				if (shrunk.shrank > 0) {
					pads = shrunk.pads;
					canvas = shrunk.canvas;
					if (padsSource === "asked") padsSource = "snapped";
					notes.push(`画布长边超 ${maxSide}：已按这一轴两条边距的相对比例分摊掉 ${shrunk.shrank}px（内核 shrinkPadsToMaxSide）`);
				}
			}
			const latent = {
				width: Math.min(maxSide, Math.max(OUTPAINT_FORM_ROUND_TO, outpaintRoundToOf(canvas.width, OUTPAINT_FORM_ROUND_TO))),
				height: Math.min(maxSide, Math.max(OUTPAINT_FORM_ROUND_TO, outpaintRoundToOf(canvas.height, OUTPAINT_FORM_ROUND_TO))),
			};
			const cropGap = Math.max(Math.abs(latent.width - canvas.width), Math.abs(latent.height - canvas.height));
			if (cropGap > cropTol) blocked = blocked || `画布 ${canvas.width}×${canvas.height} 与 latent ${latent.width}×${latent.height} 差 ${cropGap}px，超过编码器 cover-crop 容差 ${cropTol}px（服务端会 400）：把四边或目标尺寸调到 ${OUTPAINT_FORM_ROUND_TO} 附近，或把 snap 用 8/16/32/64 让画板按整除数自己对齐`;
			return { canvas, pads, askedPads, padsSource, latent, scaledSource: base, snap, notes, blocked, cropGap };
		};
		/* F5 的等效比例：能约成整数比（两个数都 ≤ ratioPairMax）就写精确值，否则退回白名单里
		   按 log 距离最近的一档并标 ≈。服务端 parseOutpaintRatio 只接受 W:H 两个 1–100 的整数
		   （lib/outpaint.js:183），所以约出 1024:576 这种是无效 token，不能直接回填。 */
		const outpaintGcdOf = (a, b) => {
			let x = Math.abs(Math.round(outpaintNumOf(a, 0)));
			let y = Math.abs(Math.round(outpaintNumOf(b, 0)));
			while (y !== 0) {
				const next = x % y;
				x = y;
				y = next;
			}
			return x;
		};
		const outpaintEquivalentRatioOf = (canvas) => {
			const w = Math.round(outpaintNumOf(canvas && canvas.width, 0));
			const h = Math.round(outpaintNumOf(canvas && canvas.height, 0));
			if (w <= 0 || h <= 0) return "";
			const g = outpaintGcdOf(w, h) || 1;
			const rw = Math.round(w / g);
			const rh = Math.round(h / g);
			if (rw >= 1 && rh >= 1 && rw <= OUTPAINT_FORM_RATIO_PAIR_MAX && rh <= OUTPAINT_FORM_RATIO_PAIR_MAX) return `${rw}:${rh}`;
			let best = null;
			let bestDistance = Number.POSITIVE_INFINITY;
			for (const token of OUTPAINT_FORM_RATIO_TOKENS) {
				const aspect = outpaintRatioAspectOf(token);
				if (!aspect) continue;
				const distance = Math.abs(Math.log(w / h) - Math.log(aspect.w / aspect.h));
				if (distance < bestDistance) {
					bestDistance = distance;
					best = token;
				}
			}
			return best ? `≈${best}` : "";
		};
		/* F5：非激活行的 placeholder 是「按服务端口径算出来的等效值」，不是空占位符。
		   像素行 ← 当前档的 pads（ratioExpandToPixels / distributePads 口径）；
		   比例行 ← pads ÷ 该边原图边长（就是 ratios 的定义）；
		   分辨率行 ← 当前档算出来的画布宽高。 */
		const outpaintEquivalentOf = (preview, draft) => {
			if (!preview || !preview.scaledSource || !preview.pads) return null;
			const base = preview.scaledSource;
			const pads = preview.pads;
			const sideRatio = (side, pad) => (side > 0 ? Math.round((pad / side) * 100) / 100 : 0);
			const canvas = preview.canvas;
			return {
				pads,
				ratios: {
					left: sideRatio(base.width, pads.left),
					right: sideRatio(base.width, pads.right),
					top: sideRatio(base.height, pads.top),
					bottom: sideRatio(base.height, pads.bottom),
				},
				/* 0.9.2 ⑦：这一边的【补边占该边的百分比】，现算现取（pad ÷ 该边原图边长 × 100，留 1 位小数），
				   绝不从上面那个折过 2 位小数的 ratios 字段乘回来 —— 128 ÷ 1024 = 0.125 会被折成 0.13，
				   乘 100 就成了 13%，用户看得见的数与提交体里的数对不上。ratios 字段保留（0.9.1 的等效读数
				   照旧可钉），显示口径一律走这一份。 */
				percent: {
					left: outpaintRatioPercentOf(base.width > 0 ? pads.left / base.width : 0),
					right: outpaintRatioPercentOf(base.width > 0 ? pads.right / base.width : 0),
					top: outpaintRatioPercentOf(base.height > 0 ? pads.top / base.height : 0),
					bottom: outpaintRatioPercentOf(base.height > 0 ? pads.bottom / base.height : 0),
				},
				canvas,
				base,
				/* F5 另两路等效：分辨率档看「这画布等效哪个比例」，目标比例档看「等效多少 MP」。
				   能约成 ≤ratioPairMax 的整数比就直接写整数比，约不出来才退回白名单最近档（前缀 ≈）。 */
				ratioToken: outpaintEquivalentRatioOf(canvas),
				/* 0.9.11 t5（t3 F2）：这一枚读数与收养值共用一份口径（outpaintGeomAdoptMpOf）：读【真实
				   等效面积】，不夹滑条窗口。夹过一次，旁边那个「占位 … · X MP」就在替一块画布说另一个数
				   （0.82MP 的画布读成 1MP），与「所见即所得」这条硬约束相反。 */
				mp: outpaintGeomAdoptMpOf(canvas),
			};
		};
		/* F8：激活档四边全 0 = 这一档没有外扩（服务端 pixels 模式对此直接报错，:391-394）。
		   目标比例 / 目标分辨率两档永远有目标画布，不算「零外扩」。
		   0.9.3 ④：四边只有 pads 一份真源（比例行是它的百分比视图），所以这一句只查 pads ——
		   0.9.2 那条 `mode === "ratio"` 分支随档位合并一起删除。 */
		const outpaintZeroExtensionOf = (draft) => {
			if (draft.mode === "pixels") return ["left", "right", "top", "bottom"].every((key) => outpaintPadIntOf(draft.pads[key]) === 0);
			return false;
		};
		/* F1：UI 档 ↔ 线上 mode。提交用 wireModeOf，预填反解用 uiModeOf（服务端把 固定比例 也回成
		   mode=pixels，所以反解要看 ratios 里有没有非零值）。 */
		const outpaintWireModeOf = (uiMode) => OUTPAINT_FORM_WIRE_MODE[uiMode] ?? "pixels";
		/* 预填时模型可能给 padsPx / margins / 平铺 left…，任一给了非零像素就算「固定像素」档。 */
		const outpaintHasPadsOf = (args) => {
			const pads = outpaintPadsOf(args);
			return ["left", "right", "top", "bottom"].some((key) => pads[key] !== 0);
		};
		const outpaintHasRatiosOf = (args) => {
			const ratios = outpaintRatiosOf(args);
			return ["left", "right", "top", "bottom"].some((key) => ratios[key] !== 0);
		};
		/* F2（反解方向）：预填读的是**线上词表**（mode 只有 pixels / ratio / resolution），
		   缺省 mode 时照抄服务端 resolveOutpaintGeometry:348 的推断顺序
		   （有边距或有扩大比例 → pixels；否则有 ratio → ratio；否则有 width/height → resolution），
		   再把 pixels 那一档按 ratios 有没有非零值分回「固定像素 / 固定比例」两行。
		   模型只给了 ratio + mp 时点亮的是「目标比例」行，不是「固定像素」。 */
		const outpaintUiModeOf = (args) => {
			if (!args || typeof args !== "object") return "pixels";
			const wire = typeof args.mode === "string" ? args.mode : "";
			if (wire === "ratio") return "targetRatio";
			if (wire === "resolution") return "resolution";
			if (wire === "pixels" || wire === "") {
				const hasPads = outpaintHasPadsOf(args);
				const hasRatios = outpaintHasRatiosOf(args);
				/* 0.9.3 ④：预填里只给了 ratios（模型口径仍是服务端 ratios）时【不再】切到一条独立的
				   「固定比例」档 —— 那族四边与 pads 是同一套几何的两种写法，卡片只留 pads 一份真源。
				   ratios 在 board 量到原图尺寸后换算成整数四边（outpaintRatioPxOf，就是服务端
				   ratioExpandToPixels 那一条），换算前不显示假像素：换算落在 board effect 里，一次性的。 */
				if (hasPads || hasRatios) return "pixels";
				if (outpaintRatioAspectOf(args.ratio)) return "targetRatio";
				if (outpaintNumOf(args.width, 0) > 0 && outpaintNumOf(args.height, 0) > 0) return "resolution";
				return "pixels";
			}
			/* 线上词表里没有的 mode（老会话里的脏值）回落到像素档，卡片不因此崩。 */
			return "pixels";
		};
		/* ==== 0.9.2 真机⑦⑨：百分比口径 + 「留空跟其它档走」的联动 ===============
		   ⑦ 固定比例那一行的【口径】：draft / 线上仍是服务端的 ratios（补边 ÷ 该边原图边长，0–3，
		      lib/outpaint.js:159 ratioExpandToPixels 把它换算成 pad），框里显示与输入的是【百分比】——
		      draft 0.2 ⇔ 框里 20（补这条边的 20%）。显示保留 1 位小数：0.012 ⇔ 1.2%、128/1024 ⇔ 12.5%，
		      用户输 1.2 得到 draft 0.012，小数在「输入 → draft → 显示 → 等效像素 → 提交体」全链路都不吞
		      （0.9.1 吞小数的是【显示】那一步：等效比例先被 Math.round(x*100)/100 折成 2 位小数，
		      128/1024 = 0.125 存成 0.13，再乘 100 成 13%；1.2% 那一档直接被折掉）。
		   ⑨ 目标分辨率那两格留空（draft.width / draft.height 为 null）= 这一格跟其它档联动：
		      联动值 = 按当前生效四边算出的画布（固定像素 / 固定比例谁有值用谁，都没有就是原图尺寸）。
		      placeholder 显示的就是这一份，run 提交也取这一份 ⇒ 看见的数字 == 交上去的数字。 */
		const OUTPAINT_FORM_RATIO_PERCENT_MAX = 300;
		const outpaintRatioPercentOf = (expand) => Math.round(outpaintNumOf(expand, 0) * 1000) / 10;
		const outpaintPercentInputOf = (value, current) => {
			if (String(value ?? "").trim() === "") return 0;
			const percent = Number(value);
			if (!Number.isFinite(percent)) return outpaintNumOf(current, 0);
			// ÷100 之后先把二进制粉尘抹掉（1.2 / 100 = 0.012000000000000001 ⇒ 0.012），再由 clamp 管语义上限。
			return outpaintClampOf(Math.round((percent / 100) * 1e6) / 1e6, 0, OUTPAINT_FORM_RATIO_EXPAND_MAX);
		};
		/* 这一边【当前生效】的补边占该边的百分比（placeholder / 读数用，不是 draft 值本身）：
		   分母是缩放后原图的这一条边，与原图块同一份数字；pad 为负（向内裁）就给负百分比。
		   现算现取，绝不经过那个折过 2 位小数的等效比例字段。 */
		const outpaintPercentEchoOf = (preview, edge) => {
			if (!preview || !preview.pads || !preview.scaledSource) return null;
			const side = edge === "left" || edge === "right" ? preview.scaledSource.width : preview.scaledSource.height;
			if (!(side > 0)) return null;
			return outpaintRatioPercentOf(outpaintNumOf(preview.pads[edge], 0) / side);
		};
		/* ==== 0.9.3 ④：固定像素 / 固定比例 = 同一套几何的两个视图（四边只有 pads 一份真源） ====
		   比例行的读数由 pads 现算（上面那枚 outpaintPercentEchoOf，分母 = 该边【缩放后】原图边长，
		   与图里那块原图同一份数字），编辑比例行则按当前边长把百分比乘回整数 pads。
		   0.9.2 的病根：pads 与 ratios 是两族状态，谁被改过谁生效，另一族的输入框当场失效
		   （B3b：把右边距 128→800，另外三条百分比读数还在按旧 pads 显示；B4a：回到像素行又重算一遍）。
		   现在两行都读写同一族 ⇒ 改任一行另一行实时跟着变，也不再有「切档」这回事（配合 ⑨：
		   左侧两枚行名不再有激活态）。 */
		const outpaintPercentSideOf = (preview, edge) => {
			if (!preview || !preview.scaledSource) return 0;
			return edge === "left" || edge === "right" ? preview.scaledSource.width : preview.scaledSource.height;
		};
		/* 这一边【应当显示】的百分比（0.9.3 ④）：由 draft 的整数 pads ÷ 缩放后原图边长现算，
		   1 位小数、0 给空串（与 0.9.2 ⑦ 的口径一致：输入 20 = 补这条边的 20%，范围 0–300%）。
		   没有 preview（原图尺寸还没量到）就报 null ⇒ 这一格显示 placeholder，不编一个假百分比。 */
		const outpaintPadPercentOf = (preview, pads, edge) => {
			const side = outpaintPercentSideOf(preview, edge);
			if (!(side > 0)) return null;
			const pad = outpaintPadIntOf(pads ? pads[edge] : 0);
			return outpaintRatioPercentOf(pad / side);
		};
		/* 编辑比例行 → 写回整数 pads（0.9.3 ④）：pad = round(该边缩放后原图边长 × 百分比 ÷ 100)，
		   再夹进 padWindow（比 ±3000 更紧的那一份，board 给）。`side` 由调用点按边给（左/右用宽、上/下用高）。
		   取整规则钉死为 Math.round：1024 边 × 12.5% = 128；奇数差（1023×12.5% = 127.875）取 128，
		   反向读回 12.5%，两条读数在同一份 pads 上收敛，不来回漂移。
		   空串 / 非数 ⇒ 这一格原样不动（与 outpaintInputPadOf 同一口径：清空不等于输 0）。
		   注意：**不吸 snap**（队长裁定 8：联动回写不过 snap）—— 用户要 12.5% 就给他 128，
		   不是 125；snap 只管输入框自己提交时的贴边归零与拖拽落点。 */
		const outpaintPercentToPadOf = (value, side, range, fallback) => {
			const back = Number.isFinite(Number(fallback)) ? Math.round(Number(fallback)) : 0;
			if (!(Number(side) > 0)) return back;
			if (value === null || value === undefined) return back;
			if (typeof value === "string" && value.trim() === "") return back; // ← Number("") === 0，必须自己挡
			const percent = Number(value);
			if (!Number.isFinite(percent)) return back;
			const min = range && Number.isFinite(Number(range.min)) ? Number(range.min) : -OUTPAINT_FORM_PAD_ABS;
			const max = range && Number.isFinite(Number(range.max)) ? Number(range.max) : OUTPAINT_FORM_PAD_ABS;
			const pct = Math.max(-OUTPAINT_FORM_RATIO_PERCENT_MAX, Math.min(OUTPAINT_FORM_RATIO_PERCENT_MAX, percent));
			return Math.max(min, Math.min(max, Math.round((Number(side) * pct) / 100)));
		};
		const outpaintLinkedPadsOf = (base, draft) => {
			if (!draft) return { left: 0, right: 0, top: 0, bottom: 0 };
			/* t6 复审 F-e（medium，真 bug）：outpaintHasRatiosOf 吃的是【载荷 bag】（内部 outpaintRatiosOf(args)
			   读 args.ratios），这里原来传的是 draft.ratios（四边那张表）⇒ 它去读 draft.ratios.ratios ⇒ 恒 false
			   ⇒ 只给 ratios 的预填永远换算不出四边（挂载折叠 effect、run body 的 pixels 兜底、分辨率档 linked
			   画布三条路一起废）。写成 bag 口径 { ratios: draft.ratios }，与 :9784 / :11621 那两处同一口径。
			   负控：tests/verify-0.9.3-client.mjs §12 把这一行改回 draft.ratios ⇒ §4 那三条必须红。 */
			if (draft.mode === "ratio" || outpaintHasRatiosOf({ ratios: draft.ratios })) {
				return {
					left: outpaintRatioPxOf(base.width, draft.ratios ? draft.ratios.left : 0),
					right: outpaintRatioPxOf(base.width, draft.ratios ? draft.ratios.right : 0),
					top: outpaintRatioPxOf(base.height, draft.ratios ? draft.ratios.top : 0),
					bottom: outpaintRatioPxOf(base.height, draft.ratios ? draft.ratios.bottom : 0),
				};
			}
			return {
				left: outpaintPadIntOf(draft.pads ? draft.pads.left : 0),
				right: outpaintPadIntOf(draft.pads ? draft.pads.right : 0),
				top: outpaintPadIntOf(draft.pads ? draft.pads.top : 0),
				bottom: outpaintPadIntOf(draft.pads ? draft.pads.bottom : 0),
			};
		};
		const outpaintLinkedCanvasOf = (source, draft) => {
			if (!source || !(outpaintNumOf(source.width, 0) > 0) || !(outpaintNumOf(source.height, 0) > 0) || !draft) return null;
			const scale = outpaintClampOf(draft.scale, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, 1);
			const base = scale === 1
				? { width: Math.round(source.width), height: Math.round(source.height) }
				: { width: Math.max(1, Math.round(source.width * scale)), height: Math.max(1, Math.round(source.height * scale)) };
			return outpaintCanvasFromPadsOf(base, outpaintLinkedPadsOf(base, draft));
		};
		/* F2：提交体只放**生效档**的字段 + 公共键（sessionId/cwd/workflow/image/scale/snap/count/prompt）。
		   非生效档的 draft 值不进 body，越界值也就无从伤到别的档（F3）；
		   sourceWidth/sourceHeight 带上 board 量到的尺寸 —— 路由侧 `params.sourceWidth ?? 盘上文件头`
		   （lib/routes/outpaint.js:306），带上它才能保证「预览所见 = 执行所得」。
		   0.9.3 两处改动：
		   ④ 「固定像素 / 固定比例」合并成同一套几何 ⇒ 线上 pixels 档**一律发 padsPx**，不再发 ratios
		      （服务端 resolveOutpaintGeometry 的 ratioExpandToPixels 只是 padsPx 的另一条来路，
		      docs/0.9.3-exploration.md B5c 已证两条等价；卡片只留一份真源就不用两条来路）。
		   ⑦ 每次提交带一个自造的**轮次键** cardRun（^[A-Za-z0-9_-]{8,64}$，服务端 lib/outpaint.js:2116
		      同一张闸），在飞作业与回执都回显它 ⇒ 卡片能把「这一轮的逐张产物」认领到自己身上。
		      这一枚**不是** tool callId（F-B11/B12：同一张卡重抽多次必须各算一轮）。 */
		const outpaintRunBodyOf = (target, draft, source, cardRun) => {
			const wire = outpaintWireModeOf(draft.mode);
			const body = {
				sessionId: target.sessionId,
				cwd: target.cwd,
				workflow: target.workflow,
				image: target.image,
				mode: wire,
			};
			if (typeof cardRun === "string" && OUTPAINT_CARD_RUN_PATTERN.test(cardRun)) body.cardRun = cardRun;
			if (wire === "pixels") {
				let pads = { left: outpaintPadIntOf(draft.pads.left), right: outpaintPadIntOf(draft.pads.right), top: outpaintPadIntOf(draft.pads.top), bottom: outpaintPadIntOf(draft.pads.bottom) };
				/* 0.9.3 ④（队长裁定 8）：pixels 族线上【只发 padsPx】，ratios 那条来路不再发。
				   但模型预填 / 旧快照可能只给了 ratios（服务端 ratios 口径，UI 里那个独立的「固定比例」档
				   已退休）—— 这时四边必须当场按原图尺寸换算成整数像素，否则「框里有百分比、线上是四个 0」。
				   换算走 outpaintLinkedPadsOf（= 服务端 ratioExpandToPixels 同一条 outpaintRatioPxOf），
				   docs/0.9.3-exploration.md B5c 已证两条来路等价。只在【四边全 0 且 ratios 非零】时接管，
				   用户填过任何一个像素值就以他的为准（不覆盖）。 */
				if (pads.left === 0 && pads.right === 0 && pads.top === 0 && pads.bottom === 0
					&& outpaintHasRatiosOf(draft) && source && outpaintNumOf(source.width, 0) > 0 && outpaintNumOf(source.height, 0) > 0) {
					pads = outpaintLinkedPadsOf({ width: Math.round(source.width), height: Math.round(source.height) }, draft);
				}
				body.padsPx = pads;
			} else if (wire === "ratio") {
				const aspect = outpaintRatioAspectOf(draft.ratio);
				const mpReal = outpaintNumOf(draft.mp, 1);
				/* 0.9.11 t5（t3 F2）：内核 ratio 族的 mp 窗口是 1–4（lib/outpaint.js:167 mpMin=1、
				   ratioCanvas :322-326 同样夹 1–4）。真实面积落在窗外时再发 ratio+mp，内核会把面积夹进
				   窗口 ⇒ 卡片上画的画布与真跑出来的画布是两个数（复测③ 的另一半：0.82MP 的点 16:9，
				   面积被抬到 1.03MP）。窗口不放宽（队长裁定），这一发改用 resolution 族提交【同一块画布】：
				   width/height 取这一行已经联动出来的生效画布，与预览同一个数。三族线上提交体一字不增（D5）。 */
				if (aspect !== null && (mpReal < OUTPAINT_FORM_MP_MIN || mpReal > OUTPAINT_FORM_MP_MAX)) {
					const linked = outpaintLinkedCanvasOf(source, draft);
					const fromArea = outpaintRatioCanvasRealOf(aspect, mpReal);
					const canvas = outpaintNumOf(draft.width, 0) > 0 && outpaintNumOf(draft.height, 0) > 0
						? { width: draft.width, height: draft.height }
						: (fromArea !== null ? fromArea : linked);
					body.mode = "resolution";
					body.width = outpaintResIntOf(canvas ? canvas.width : undefined);
					body.height = outpaintResIntOf(canvas ? canvas.height : undefined);
				} else {
					body.ratio = aspect ? `${aspect.w}:${aspect.h}` : "1:1";
					body.mp = outpaintClampOf(draft.mp, OUTPAINT_FORM_MP_MIN, OUTPAINT_FORM_MP_MAX, 1);
				}
			} else {
				// 0.9.2 ⑨：这一格留空（draft 为 null）不是「交 0 / 交 1024」，而是交【当前其它档联动出来的画布】——
				// 与卡片 placeholder 同一份 outpaintLinkedCanvasOf，看见的数字 == 交上去的数字。
				const linked = outpaintLinkedCanvasOf(source, draft);
				body.width = outpaintResIntOf(draft.width ?? (linked ? linked.width : undefined));
				body.height = outpaintResIntOf(draft.height ?? (linked ? linked.height : undefined));
			}
			body.scale = outpaintClampOf(draft.scale, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, 1);
			body.snap = Math.round(outpaintClampOf(draft.snap, OUTPAINT_FORM_SNAP_MIN, OUTPAINT_FORM_SNAP_MAX, 0));
			body.count = Math.round(outpaintClampOf(draft.count, OUTPAINT_FORM_COUNT_MIN, OUTPAINT_FORM_COUNT_MAX, 1));
			body.prompt = draft.prompt;
			if (source && outpaintNumOf(source.width, 0) > 0 && outpaintNumOf(source.height, 0) > 0) {
				body.sourceWidth = Math.round(source.width);
				body.sourceHeight = Math.round(source.height);
			}
			return body;
		};
		const outpaintFormToolArgs = (block) => {
			try {
				const raw = block && block.call ? block.call.argsRaw : "";
				if (typeof raw !== "string" || raw.trim() === "") return null;
				const parsed = JSON.parse(raw);
				return parsed && typeof parsed === "object" ? parsed : null;
			} catch {
				return null;
			}
		};
		/* 模型直接传参可能是 {padsPx:{left}}、{margins:{left}} 或平铺 left/right/top/bottom。 */
		const outpaintPadsOf = (args) => {
			const bag = args && args.padsPx && typeof args.padsPx === "object" ? args.padsPx : args && args.margins && typeof args.margins === "object" ? args.margins : args || {};
			const read = (key) => Math.round(outpaintNumOf(bag ? bag[key] : undefined, 0));
			return { left: read("left"), right: read("right"), top: read("top"), bottom: read("bottom") };
		};
		const outpaintRatiosOf = (args) => {
			const bag = args && args.ratios && typeof args.ratios === "object" ? args.ratios : {};
			const read = (key) => Math.max(0, Math.min(3, outpaintNumOf(bag[key], 0)));
			return { left: read("left"), right: read("right"), top: read("top"), bottom: read("bottom") };
		};
		/* 「9:16」→ { w: 9, h: 16 }；末尾带 ! 的是反向比。 */
		const outpaintRatioAspectOf = (ratio) => {
			const text = String(ratio ?? "").trim();
			const match = /^(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)(!?)$/u.exec(text);
			if (!match) return null;
			let w = Number(match[1]);
			let h = Number(match[2]);
			if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
			if (match[3] === "!") {
				const swap = w;
				w = h;
				h = swap;
			}
			return { w, h };
		};
		/* ===== t5：预览交互的纯换算（指针位移 → draft 字段） ======================
		   这层只干一件事：把「拖了多少像素」翻译成 draft 里的字段（pads / ratios / scale /
		   ratio+mp / width+height）。几何仍然只有 outpaintPreviewOf 一份说了算 —— 吸附、画布、
		   四边重算、latent 全走服务端口径，交互层不另立第二套几何，也**不硬编码「像素档到底
		   吸不吸附」**（那是内核语义，X1 / F4-X1FOLLOW 归 t16）：交互层只把写进去的四边预先落
		   在吸附格上，于是内核吸不吸附这两种语义下，用户拖出来的位置都能原样活下来。
		   入参约定：preview 是 pointerdown 那一刻的 outpaintPreviewOf 快照（已经吸附过），
		   delta 是相对 pointerdown 的**累计**位移，单位已经换算成「画布真实像素」（屏幕像素
		   除以预览等比系数 fit）。返回值 { patch, switched }：patch 摊进 draft，switched 表示
		   这次拖动把控件表切到了另一行（线上词表装不下当前行的字段时才切，见各函数注释）。 */
		const OUTPAINT_FORM_PREVIEW_MAX = 260; // 预览最长边：画进 DOM 前把画布等比压到这里
		const OUTPAINT_FORM_HIT_PX = 16; // 手柄命中区最小边长（t5 验收：≥16px）
		const OUTPAINT_FORM_GHOST_OPACITY = "0.35"; // 框外/被裁部分的不透明度（t5 验收：≤0.5）
		/* 0.9.2 ⑥：0.9.1 只有右 / 下 / 右下角三枚手柄，向左、向上扩只能靠输入框或先把画布拉大。
		   现在四条边 + 两枚角都能拖，改的就是对应那条边的 draft（见 outpaintFrameDragOf 的镜像锚点）。
		   corner = 右下角（右下同时拉两条边，0.9.1 的口径不变），cornerTL = 左上角（左上同时拉两条边）。 */
		const OUTPAINT_FORM_FRAME_EDGES = ["left", "top", "right", "bottom", "corner", "cornerTL"];
		/* 0.9.2 ③：内容比视口小时也要能平移，但不能把内容整块推出去 —— 推到只剩这么多像素可见就停。 */
		const OUTPAINT_FORM_PAN_KEEP_PX = 48;
		/* 0.9.3 ⑩：落点吸附改口径 —— 阈值不再把值折到「每 snap 一档」的格点上，只做一件事：
		   **贴原图边的小值归 0**（|落点| < snap ⇒ 0，也就是「差一两个像素就当没扩」），其余一律
		   保留用户/拖拽的真实整数。0.9.2 的整除吸附是「吞输入」的机制之一：snap=5 时输入 100
		   在键入途中被吸成 0/105，用户根本不知道数被改了（真机⑩）。
		   与 outpaintSnapCeilOf 的分工照旧：那个镜像内核 snapCanvas，吸的是**目标画布边长**且只向上
		   取整（只有 targetRatio / resolution 两族用它，本次一字未动）；这里吸的是位移 / 边距 /
		   手柄落点，0 与负数都是合法值（向内裁），所以既不抬到一档也不改成 ceil。
		   两套口径的分工（队长裁定 4）：**键入路径**在 Enter / 失焦提交时走 outpaintInputPadOf
		   （夹取 + 贴边归零，中间态完全不碰）；**拖拽路径**每帧走这一枚（贴边归零 + 取整）。 */
		const outpaintSnapStepOf = (value, snap) => {
			const step = Math.round(outpaintNumOf(snap, 0));
			const num = Math.round(outpaintNumOf(value, 0));
			if (!(step >= 1)) return num;
			return Math.abs(num) < step ? 0 : num;
		};
		/* 预览等比系数：画布最长边压到 maxSide（默认 260），只缩不放。 */
		const outpaintFitOf = (canvas, maxSide) => {
			const long = Math.max(outpaintNumOf(canvas && canvas.width, 0), outpaintNumOf(canvas && canvas.height, 0));
			if (!(long > 0)) return 0;
			return Math.min(1, outpaintNumOf(maxSide, OUTPAINT_FORM_PREVIEW_MAX) / long);
		};
		/* 边距 ↔ 屏幕矩形（R3 在这里收）：stage = 目标框，source = 原图块，
		   source.left/top 直接取 pads 的左/上、**允许负数** —— 负边距就是向内裁，原图块必须
		   画到框外去，不能再被 Math.max(0,…) 吞掉（t15 复核 R3：那样画布内裁看起来什么都没变）。
		   frame = stage ∪ source 的外接框：溢出/被裁的部分要有地方画；frameOffset = stage 在
		   frame 里的原点。cropped 告诉卡片要不要画「被裁掉的那块」的虚线。 */
		/* 0.9.2 ⑤（真机④）：fit 不再由「当前画布长边」每次现算。0.9.1 的 fit = min(1, 260/画布长边)
		   把目标画布钉成约 260px，于是右边距 128→800 会让 fit 0.254→0.133：原图块从 208px 缩到 136px，
		   用户看到的是「我改个参数，画面自己缩放」。现在 fit 由【卡片在首次载入 / 复位时】算一次并传进来
		   （fitLock > 0 就用它），几何变化只让内容区（stage/frame）长大，原图的屏幕尺度一个像素都不动；
		   只有点「复位」或换原图（首次载入）才重算。fitLock 缺省（0/缺省参数）时仍是 0.9.1 的口径，
		   这样 outpaintFitOf / outpaintFrameGeomOf 自己的夹具不必改语义，改的是卡片传进来的那一份。 */
		const outpaintFrameGeomOf = (preview, maxSide, fitLock) => {
			if (!preview || !preview.canvas || !preview.scaledSource || !preview.pads) return null;
			const locked = Number(fitLock) > 0 ? Number(fitLock) : 0;
			const fit = locked > 0 ? locked : outpaintFitOf(preview.canvas, maxSide);
			if (!(fit > 0)) return null;
			/* 首算口径（0.9.1 那条 min(1,260/长边)）：卡片拿它当 fitLock 的初值，
			   这样「首次载入」的画面与 0.9.1 完全一致，之后才不再随几何重算。 */
			const fit0 = outpaintFitOf(preview.canvas, maxSide);
			const stage = { width: Math.max(1, Math.round(preview.canvas.width * fit)), height: Math.max(1, Math.round(preview.canvas.height * fit)) };
			const source = {
				width: Math.max(1, Math.round(preview.scaledSource.width * fit)),
				height: Math.max(1, Math.round(preview.scaledSource.height * fit)),
				left: Math.round(outpaintNumOf(preview.pads.left, 0) * fit),
				top: Math.round(outpaintNumOf(preview.pads.top, 0) * fit),
			};
			const minX = Math.min(0, source.left);
			const minY = Math.min(0, source.top);
			const maxX = Math.max(stage.width, source.left + source.width);
			const maxY = Math.max(stage.height, source.top + source.height);
			const frame = { width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
			const cropped = source.left < 0 || source.top < 0 || source.left + source.width > stage.width + 1 || source.top + source.height > stage.height + 1;
			return { fit, fit0, stage, source, frame, frameOffset: { x: -minX, y: -minY }, cropped };
		};
		/* 0.9.2 ⑩（真机⑨）：原图块不再被 stage 的 overflow:hidden 裁掉（那正是「点一下比例按钮原图就
		   少一块、得再点画布才回来」的机制）。裁切改成【画在那些溢出块上的阴影】：frame 坐标系里
		   「原图块 − 目标框」的几块矩形，鼠标不动、参数不变就有确定的矩形可钉。返回空数组 = 原图整块都在
		   目标框内（没有要裁的）。矩形是屏幕像素（frame 坐标系，与 vg.stage / vg.ghost 同一份数字）。 */
		const outpaintCropShadesOf = (vg) => {
			if (!vg || !vg.ghost || !vg.stage) return [];
			const s = vg.ghost;
			const t = vg.stage;
			const leftW = Math.max(0, Math.min(s.left + s.width, t.left) - s.left);
			const rightW = Math.max(0, s.left + s.width - Math.max(s.left, t.left + t.width));
			const topH = Math.max(0, Math.min(s.top + s.height, t.top) - s.top);
			const bottomH = Math.max(0, s.top + s.height - Math.max(s.top, t.top + t.height));
			const midTop = s.top + topH;
			const midHeight = Math.max(0, s.height - topH - bottomH);
			const rects = [];
			if (leftW > 0 && midHeight > 0) rects.push({ left: s.left, top: midTop, width: leftW, height: midHeight, edge: "left" });
			if (rightW > 0 && midHeight > 0) rects.push({ left: s.left + s.width - rightW, top: midTop, width: rightW, height: midHeight, edge: "right" });
			if (topH > 0 && s.width > 0) rects.push({ left: s.left, top: s.top, width: s.width, height: topH, edge: "top" });
			if (bottomH > 0 && s.width > 0) rects.push({ left: s.left, top: s.top + s.height - bottomH, width: s.width, height: bottomH, edge: "bottom" });
			return rects;
		};
		/* 0.9.11 R3（用户 2026-12-24 验收③「点目标比例后原图拖不动、右下角手柄也调不了」）：
		   尺寸框那六枚手柄过去一律钉在 vg.frame 上，而 frame = stage ∪ source 的【外接框】。
		   向内裁（目标框比原图小）时 frame 就是原图那块 ⇒ 右/下/右下角手柄落在原图的外沿，
		   离屏幕上看得见的那个目标框角差着被裁掉的整段（现场探针：2730×1536 原图 + 9:16 目标
		   ⇒ 可见框宽 104、手柄却在 260 那一侧，差 62px，还压在斜纹阴影里）。用户按看得见的位置
		   去按，按到的是原图块 ⇒ 那一发是「挪原图 / 平移视角」，读起来就像「手柄没了、原图拖不动」。
		   这一枚把命中区锚到【看得见的那一块】：原图块比目标框大（= 这一趟在向内裁）时，手柄贴 stage；
		   外扩/等尺寸（原图块不大于目标框）时仍旧贴 frame ⇒ 0.9.9 之前所有外扩的命中位置一字不变。
		   返回的是 frame 坐标系里的一个矩形（与 vg.stage / vg.ghost 同一份数字），交给
		   outpaintHandleStyleOf 排六枚手柄；它只读这三个量，不写任何状态。 */
		const outpaintHandleAnchorOf = (stage, ghost, frame) => {
			const f = frame && frame.width > 0 && frame.height > 0 ? frame : null;
			if (!f) return { left: 0, top: 0, width: 0, height: 0 };
			const s = stage && stage.width > 0 && stage.height > 0 ? stage : null;
			const g = ghost && ghost.width > 0 && ghost.height > 0 ? ghost : null;
			// 「向内裁」的判据就用现场那份现成的比较：原图块哪一轴比目标框长，那一轴的手柄就该贴目标框。
			if (s && g && (g.width > s.width + 1 || g.height > s.height + 1)) {
				return { left: Math.round(s.left), top: Math.round(s.top), width: Math.round(s.width), height: Math.round(s.height) };
			}
			return { left: 0, top: 0, width: Math.round(f.width), height: Math.round(f.height) };
		};
		/* 拖原图本体 → 四边边距（t5 验收 1）。画布尺寸守恒：位移是「把原图在框里挪一挪」，
		   不是缩放，所以左右之和 / 上下之和不变，只换分配。落点先按阈值取档（验收 4：拖完落在
		   每 snap 一档的格子上；阈值 0 = 只取整），再夹进 [0, ±3000]：拖动期间不产生负边距 =
		   不把原图推出目标框（向内裁留给输入框/拖尺寸框去做，那里 422 语义清楚）。
		   写回哪一族由当前行决定：固定像素 → pads；固定比例 → ratios = pads ÷ 该边缩放后原图边长
		   （服务端 ratioExpandToPixels 的逆运算）；目标比例 / 目标分辨率这两族的四边是
		   distributePads 居中算出来的，表达不了「原图偏心」，所以连着把行切到「固定像素」。 */
		/* 0.9.3 ②（真机②）：把「按住原图块拖 = 改四边」这条链路**加回来**（0.9.2 ⑥ 曾因真机③⑨ 摘掉它，
		   见上面那段 0.9.2 注释），但语义钉死成用户这次要的三件事：
		   · **同时改四边**，不是平移 —— 画布尺寸守恒、每一轴两条边距之和守恒（moveAxis 只做再分配），
		     视角 pan/zoom 一个像素都不动（卡片那侧走独立的 pan 通道，见 applyDragFrame 的 body 分支）；
		   · **不跨档**（队长裁定 6）：只有四边归用户所有的 pixels 档能写；targetRatio / resolution
		     两档的四边是内核 distributePads 从「目标画布 − 原图」居中派生的，写进去的数和跑出来的数
		     不是一个数，所以这两档返回 null ⇒ 卡片退回「拖内容区 = 平移视角」；
		   · **负边距保留符号**：向内裁是合法值（服务端 ±3000），夹取窗口用 board 给的 padWindow
		     （range），不再夹进 [0, ±3000] —— 0.9.2 那句「拖动期间不产生负边距」连同它的
		     `Math.max(0, …)` 一起作废，因为原图块已经不被 overflow 裁了（outpaintCropShadesOf）。
		   固定比例档自 0.9.3 ④ 起不再有独立的 ratios 状态：四边只有 pads 一份真源，
		   比例行是同一套几何的百分比视图，所以这里一律写 pads（旧的那条 ratios 分支删除）。 */
		const outpaintBodyDragOf = (preview, mode, delta, snap, range, reposition) => {
			if (!preview || !preview.pads || !preview.scaledSource) return null;
			/* 0.9.11 R3（队长裁定 D2 = 方案 ii「挪裁框」开关）+ 复测③（t2 把卡片默认态翻成【打开】）：
			   开关关着 ⇒ 这一支与 0.9.3 ② 一字不变（targetRatio / resolution 两档返回 null，
			   卡片在按下那一刻就把那一发分给「平移视角」，纯函数层不跨档）。那条不跨档的钉在
			   tests/outpaint_form_fixture_test.cjs:1088（ratios 族）与 :1091-1092（targetRatio 族：
			   第六个参数不传 ⇒ null），另加 tests/verify-0.9.3-client.mjs:1488、tests/verify-0.9.11-retest.mjs §C4 与
			   tests/verify-0.9.11-rework.mjs §5b:366 —— 本文件里那条引用以前写错成
			   verify-0.9.3-client.mjs:1476（那一行现在是别的东西），t5 F4 改正。
			   开关打开（现默认） ⇒ 同一套 moveAxis 数学照搬到这两档：位移分摊到对侧、【每一轴两条边距之和不变】
			   ⇒ 目标画布尺寸一个像素都不动，只是裁框在原图里挪位（用户要的就是「把裁框挪到原图某一块上」）。
			   这两档的 pads 本来是内核 distributePads 居中算出来的，所以这一动的落点由 outpaintDragPatchOf
			   把那行切到「固定像素」并明说（switched=true）：不这么做的话，写进 draft 的 pads 与
			   跑出来的 pads 就是两个数（0.9.3 当年正是为此返回 null）。 */
			if (mode !== "pixels" && reposition !== true) return null;
			const min = range && Number.isFinite(Number(range.min)) ? Number(range.min) : -OUTPAINT_FORM_PAD_ABS;
			const max = range && Number.isFinite(Number(range.max)) ? Number(range.max) : OUTPAINT_FORM_PAD_ABS;
			const totalX = outpaintNumOf(preview.pads.left, 0) + outpaintNumOf(preview.pads.right, 0);
			const totalY = outpaintNumOf(preview.pads.top, 0) + outpaintNumOf(preview.pads.bottom, 0);
			const moveAxis = (before, other, shift) => {
				const total = before + other;
				let first = Math.max(min, Math.min(max, outpaintSnapStepOf(outpaintNumOf(before, 0) + outpaintNumOf(shift, 0), snap)));
				let second = total - first;
				// 对面那条边被窗口夹住时，把夹掉的量退回这一边，保证这一轴之和不变。
				if (second > max) {
					second = max;
					first = Math.max(min, Math.min(max, total - max));
				} else if (second < min) {
					second = min;
					first = Math.max(min, Math.min(max, total - min));
				}
				return { first, second };
			};
			const x = moveAxis(outpaintNumOf(preview.pads.left, 0), outpaintNumOf(preview.pads.right, 0), outpaintNumOf(delta && delta.x, 0));
			const y = moveAxis(outpaintNumOf(preview.pads.top, 0), outpaintNumOf(preview.pads.bottom, 0), outpaintNumOf(delta && delta.y, 0));
			return { patch: { pads: { left: x.first, right: x.second, top: y.first, bottom: y.second } }, switched: false, reposition: reposition === true };
		};
		/* 0.9.3 ⑧（真机⑧）：拖原图右下角**不得改动目标分辨率**。
		   「目标分辨率」档的两格在 0.9.2 ⑨ 之后允许留空（draft.width/height = null = 跟其它档联动），
		   联动值就是当前画布 —— 于是这一档里画布其实是**派生**的，拖角把原图缩小，画布跟着缩，
		   框里那两格读数就跟着一起缩（真机⑧抱怨的正是这个）。裁定口径：拖角只改原图大小，
		   目标分辨率那一行的两格读数**逐值不变**，缩掉/长出来的量全部由四边（distributePads）吸收。
		   做法：在留空的那一格把拖之前的画布**定格**进 width/height（只格一格，另一格用户填了就不动它），
		   此后画布不再随原图缩；四边由 outpaintPreviewOf 的 distributePads 自动重算（不写进 draft，
		   这一档的四边本来就是派生的，写进 draft 反而制造第二份真源）。
		   原图拖到比画布还大 ⇒ 这一档只能让画布不得不放大（pads 只能 ≥0 的方向由内核 ceil 定），
		   卡片在状态行说一句，不假装无事发生。 */
		const outpaintScaleFreezeCanvasOf = (preview, draft) => {
			if (!preview || !preview.canvas || !draft) return null;
			const patch = {};
			let froze = false;
			if (draft.width === null || draft.width === undefined) {
				patch.width = Math.round(preview.canvas.width);
				froze = true;
			}
			if (draft.height === null || draft.height === undefined) {
				patch.height = Math.round(preview.canvas.height);
				froze = true;
			}
			return froze ? patch : null;
		};
		/* 0.9.3 ②⑧：拖拽落点写回 pads 的那枚量化（队长裁定 4：拖拽路径与输入提交路径同一口径 ——
		   贴原图边的小值归 0、其余取整，不再把落点折到「每 snap 一档」的格点上）。
		   两套口径的分工写在这里，不在卡片里另立第三套：
		   · **拖拽路径**（body / scale / frame 三枚手柄 + 原图块）每帧走这一枚：落点是连续量，
		     只把「离原图边不到 snap 像素」的那点吸附归零（这就是「贴边」的全部含义），其它一律如实取整；
		   · **键入路径**中途完全不碰值（缓冲），Enter / 失焦才走 outpaintInputPadOf：先夹进 padWindow，
		     再做同一条贴边归零，其余保留用户打的整数原值。
		   两条都不做整除吸附（0.9.2 的 snapStepOf 四舍五入到整除 snap 是「吞输入」的另一半机制，
		   真机⑩：输入 100 会被夹成 0/105 这类数）。 */
		const outpaintDragPadOf = (value, snap) => outpaintSnapStepOf(value, snap);
		/* 0.9.3 ⑧：拖原图右下角（等比缩放原图）在**固定像素 / 固定比例**档必须守恒目标画布 ——
		   原图缩多少，四边就补多少（每一轴按拖之前两边的相对比例分摊，负数保号），
		   于是「目标分辨率读数」不因拖角而变（真机⑧）。目标比例 / 目标分辨率两档画布由
		   distributePads 从目标定，不在这条路径上（它们只 patch scale，见 outpaintScaleDragOf）。
		   range = padWindow（board 给的窗口），夹在窗口内 ⇒ 原图比画布大时 pads 只能贴 0，
		   此时画布不得不放大（overflow:true，卡片在状态行说实话）。 */
		const outpaintScalePadsOf = (preview, base, range) => {
			if (!preview || !preview.canvas || !preview.pads || !base) return null;
			const min = range && Number.isFinite(Number(range.min)) ? Number(range.min) : -OUTPAINT_FORM_PAD_ABS;
			const max = range && Number.isFinite(Number(range.max)) ? Number(range.max) : OUTPAINT_FORM_PAD_ABS;
			let overflow = false;
			const axis = (canvasSide, baseSide, before, other) => {
				const total = canvasSide - baseSide;
				if (total < 0) overflow = true;
				const sum = Math.abs(outpaintNumOf(before, 0)) + Math.abs(outpaintNumOf(other, 0));
				let first = sum > 0 ? Math.round((total * Math.abs(outpaintNumOf(before, 0))) / sum) : Math.trunc(total / 2);
				first = Math.max(min, Math.min(max, first));
				let second = total - first;
				if (second > max) {
					second = max;
					first = Math.max(min, Math.min(max, total - max));
				} else if (second < min) {
					second = min;
					first = Math.max(min, Math.min(max, total - min));
				}
				return { first, second };
			};
			const x = axis(preview.canvas.width, base.width, preview.pads.left, preview.pads.right);
			const y = axis(preview.canvas.height, base.height, preview.pads.top, preview.pads.bottom);
			return { pads: { left: x.first, right: x.second, top: y.first, bottom: y.second }, overflow };
		};
		/* 0.9.3 ②⑧：拖拽起手时按档位决定这次要 patch 什么（纯函数，夹具直接钉这张表）。
		   · body（拖原图块）：固定像素 / 固定比例 → 只写 pads（改四边、守恒画布，见 outpaintBodyDragOf）；
		     目标比例 / 目标分辨率 → null，卡片退回「拖内容区 = 平移视角」（队长裁定 6：不跨档）。
		   · scale（拖原图右下角）：固定像素 / 固定比例 → scale + pads（画布守恒）；
		     目标分辨率 → scale + 把留空的目标宽高定格（outpaintScaleFreezeCanvasOf），读数逐值不变；
		     目标比例 → 只 scale（画布由 ratio×mp 定，本来就不随原图缩）。 */
		const outpaintDragPatchOf = (kind, mode, preview, draft, result, range) => {
			if (!result || !result.patch) return null;
			const patch = { ...result.patch };
			if (kind === "body") {
				/* 0.9.11 R3（队长裁定 D2）：卡片那枚「挪裁框」开关【打开】时，outpaintBodyDragOf 才会
				   在结果上带 reposition:true。这时候 targetRatio / resolution 两档也允许写四边，代价是
				   把那一行切到「固定像素」并明说（switched=true）—— 不切过去，写进 draft 的 pads 与
				   内核 distributePads 跑出来的 pads 就是两个数（0.9.3 ② 当年正为此返回 null）。
				   开关关着 ⇒ 下面那两条判断与 0.9.3 一字不变（不跨档的钉仍旧绿）。 */
				if (result.reposition === true && mode !== "pixels" && mode !== "ratio") {
					return { patch: { ...patch, mode: "pixels" }, switched: true, overflow: false, reposition: true };
				}
				if (mode !== "pixels" && mode !== "ratio") return null;
				return { patch, switched: false, overflow: false };
			}
			if (kind === "scale") {
				/* `base` 是 outpaintScaleDragOf 捎带给卡片的【落点原图边长】，不是 draft 字段：
				   用完就从 patch 上摘掉，绝不能被 setDraft 铺开成 draft.base（那会多出一份真源）。 */
				const base = patch.base;
				delete patch.base;
				if (mode === "pixels" || mode === "ratio") {
					const pads = outpaintScalePadsOf(preview, base, range);
					if (!pads) return { patch, switched: false, overflow: false };
					/* pads 必须是【一个 pads 对象】挂回 patch，不能把四个键摊平到 patch 顶层 ——
					   摊平了 setDraft 会把 left/right/top/bottom 变成 draft 上的野键，draft.pads 反而没动。 */
					return { patch: { ...patch, pads: pads.pads }, switched: false, overflow: pads.overflow };
				}
				if (mode === "resolution") {
					const froze = outpaintScaleFreezeCanvasOf(preview, draft);
					return { patch: froze ? { ...patch, ...froze } : patch, switched: false, overflow: false };
				}
				return { patch, switched: false, overflow: false };
			}
			return { patch, switched: result.switched === true, overflow: false };
		};
		/* 拖原图右下角 → 等比缩放（t5 验收 2）。吸附落在「手柄落点」= 缩放后的原图边长上（0.9.3 ⑩：
		   落点走同一份「贴边归零、其余取整」口径 —— 对缩放柄来说「边」就是原图的 1:1 位：
		   落点离未缩放的原图边长不到 snap 像素就归位成 scale=1，其余一律取整到三位小数，
		   **不再**把落点折到「每 snap 一档」的格点上（0.9.2 那种整除吸附在真机⑩ 里是吞输入的一半病根）。
		   slider 的 0.05 步进只管 slider，不管拖拽；scale 夹在 0.2–3。宽高各按同一条比例算
		   （取两边增长系数的平均），所以宽高比守恒 = 只改原图大小不改比例。
		   0.9.3 ②⑧：patch 里带上落点后的原图边长（`base`），卡片据此在固定像素 / 固定比例档
		   把四边按画布守恒重算（outpaintScalePadsOf），目标分辨率读数才不会被拖角带着缩；
		   目标比例 / 目标分辨率档四边由 distributePads 居中 ⇒ 框不动、原图在框里缩放。 */
		const outpaintScaleDragOf = (preview, source, startScale, delta, snap) => {
			if (!preview || !preview.scaledSource || !preview.pads) return null;
			const srcW = Math.max(1, Math.round(outpaintNumOf(source && source.width, preview.scaledSource.width)));
			const srcH = Math.max(1, Math.round(outpaintNumOf(source && source.height, preview.scaledSource.height)));
			const base = preview.scaledSource;
			const grownW = Math.max(1, base.width + Math.round(outpaintNumOf(delta && delta.x, 0)));
			const grownH = Math.max(1, base.height + Math.round(outpaintNumOf(delta && delta.y, 0)));
			const factor = (grownW / base.width + grownH / base.height) / 2;
			const coarse = outpaintClampOf(outpaintNumOf(startScale, 1) * factor, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, startScale);
			const step = Math.abs(outpaintNumOf(snap, 0));
			/* 0.9.3 ⑧/⑩ 的分工写在这里，别和四边那条混起来：
			   · 四边（body / frame 落点）走 outpaintDragPadOf = outpaintSnapStepOf → 【贴边归零、其余取整】，
			     不再把值折到能整除 snap 的格点（真机⑩ 投诉的就是这个）；
			   · 缩放柄的落点是【原图边长】，不是边距：0.9.1 验收 2 钉的是「每 5px 一档」（落点吸在格上），
			     这条口径这次一个字没动 —— ⑧ 要改的是四边怎么跟着补，不是让缩放柄失去档位。
			   两步都过之后再谈「贴回 1:1」：落点离原图边长不到一个阈值 ⇒ 直接给 scale=1（拖一两个像素不该留个 1.002）。 */
			const coarseLanded = coarse * srcW;
			const landed = step >= 1 ? Math.round(coarseLanded / step) * step : Math.round(coarseLanded);
			const scale = landed - srcW !== 0 && Math.abs(landed - srcW) < step
				? 1
				: outpaintClampOf(Math.round((landed / srcW) * 1000) / 1000, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, startScale);
			return {
				patch: {
					scale,
					base: { width: Math.max(1, Math.round(srcW * scale)), height: Math.max(1, Math.round(srcH * scale)) },
				},
				switched: false,
			};
		};
		/* 0.9.3 t17 A（真机第三批·行为）：「原图大小」滑条改的是【同一个效果】，不是第二套公式。
		   旧写法在滑条上直接 patch({scale}) ⇒ 四边锁死、目标画布被原图拖着走（用户投诉的「视图乱跳」）。
		   拖原图右下角那枚手柄走的是 outpaintScaleDragOf → outpaintDragPatchOf("scale", …)：
		   固定像素 / 固定比例档把缩出来的量按【画布守恒】分摊回四边（outpaintScalePadsOf），
		   目标分辨率档把留空的两格定格（outpaintScaleFreezeCanvasOf）⇒ 目标读数一字不变。
		   这里只负责把滑条给的 scale 换成【与手柄同一形状】的落点（patch:{scale, base}），
		   落点边长 = 原图 1:1 边长 × scale，与 outpaintScaleDragOf 的 :10127 那一行逐字同式；
		   之后仍旧交 outpaintDragPatchOf("scale", …) 那条唯一入口 ⇒ 两条路不可能各写一套四边算法。
		   滑条不再做「落点吸档」：它的 0.05 步进就是它的档位（手柄那头的 snap 档位口径不动）。 */
		const outpaintScaleSetPatchOf = (preview, source, nextScale) => {
			if (!preview || !preview.scaledSource) return null;
			const srcW = Math.max(1, Math.round(outpaintNumOf(source && source.width, preview.scaledSource.width)));
			const srcH = Math.max(1, Math.round(outpaintNumOf(source && source.height, preview.scaledSource.height)));
			const scale = outpaintClampOf(outpaintNumOf(nextScale, 1), OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, 1);
			return {
				patch: {
					scale,
					base: { width: Math.max(1, Math.round(srcW * scale)), height: Math.max(1, Math.round(srcH * scale)) },
				},
				switched: false,
			};
		};
		/* 拖尺寸框（右边 / 下边 / 右下角）→ 改目标尺寸，也就是改目标宽高比（t5 验收 3）。
		   落点吸附与内核同一条口径：固定像素/固定比例档吸的是**四边**（画布 = 原图 + 四边，精确相加，
		   插件不吸画布），目标比例 / 目标分辨率档吸的是**画布**且只**向上取整**（outpaintSnapCeilOf ≡
		   内核 snapCanvas(…, {round:"ceil"})，:570-578），再夹 64–4096。
		   写回哪一族按「线上词表能不能精确表达这次拖出来的框」决定，否则预览就是假数：
		   · 固定像素 / 固定比例 → 只改这一边的边距（框往里推 = 负值 = 向内裁，服务端允许 ±3000）；
		     固定比例档要换算成 ratios，超过 0–3 线上装不下 → 退回目标分辨率；
		   · 目标比例 → 只有「约得成 1–100 的整数比」且「面积落在 mp 的 1–4 窗口里」才留在这行：
		     ratio 写成拖出来的精确整数比（不在 7 个按钮档里 → 按钮因此全部失活，正是验收 3 要的
		     「取消原按钮激活态」），mp 按新面积重算（= MP slider 显示值随面积变）；
		     约不成整数比或面积出窗 → 这族只有按钮档 + 1–4MP，装不下 → 切「目标分辨率」写 width/height；
		   · 目标分辨率 → width/height 直接改成新画布。 */
		const outpaintFrameDragOf = (preview, mode, edge, delta, snap) => {
			if (!preview || !preview.canvas || !preview.scaledSource || !preview.pads) return null;
			if (!OUTPAINT_FORM_FRAME_EDGES.includes(edge)) return null;
			/* 0.9.2 ⑥：0.9.1 只有 right/bottom/corner ⇒ horizontal/vertical 各一条。现在左、上、左上角
			   也能拖：符号反过来（向左/向上拖是【放大】画布，向右/向下拖是收窄），锚点也镜像
			   （拖左边 → 动的是左 pad，右/下保持不动）。右/下/右下角的口径逐字不变。 */
			const horizontal = edge === "right" || edge === "corner" || edge === "left" || edge === "cornerTL";
			const vertical = edge === "bottom" || edge === "corner" || edge === "top" || edge === "cornerTL";
			const pullsLeft = edge === "left" || edge === "cornerTL";
			const pullsTop = edge === "top" || edge === "cornerTL";
			const stepX = outpaintSnapStepOf(outpaintNumOf(delta && delta.x, 0), snap);
			const stepY = outpaintSnapStepOf(outpaintNumOf(delta && delta.y, 0), snap);
			const asked = {
				width: preview.canvas.width + (horizontal ? (pullsLeft ? -stepX : stepX) : 0),
				height: preview.canvas.height + (vertical ? (pullsTop ? -stepY : stepY) : 0),
			};
			const steppedInt = Math.round(outpaintClampOf(snap, OUTPAINT_FORM_SNAP_MIN, OUTPAINT_FORM_SNAP_MAX, 0));
			const base = preview.scaledSource;
			if (mode === "pixels" || mode === "ratio") {
				// 吸四边：没拖的那几条边一个像素都不动；拖到的那条按「拖到的画布 − 原图 − 对面那条边」算，落在 snap 格上。
				const pads = {
					left: pullsLeft
						? outpaintPadIntOf(outpaintSnapStepOf(asked.width - base.width - preview.pads.right, snap))
						: outpaintPadIntOf(preview.pads.left),
					top: pullsTop
						? outpaintPadIntOf(outpaintSnapStepOf(asked.height - base.height - preview.pads.bottom, snap))
						: outpaintPadIntOf(preview.pads.top),
					right: pullsLeft
						? outpaintPadIntOf(preview.pads.right)
						: (horizontal ? outpaintPadIntOf(outpaintSnapStepOf(asked.width - base.width - preview.pads.left, snap)) : outpaintPadIntOf(preview.pads.right)),
					bottom: pullsTop
						? outpaintPadIntOf(preview.pads.bottom)
						: (vertical ? outpaintPadIntOf(outpaintSnapStepOf(asked.height - base.height - preview.pads.top, snap)) : outpaintPadIntOf(preview.pads.bottom)),
				};
				if (mode === "pixels") return { patch: { pads }, switched: false };
				const sideRatio = (side, pad) => pad / Math.max(1, side);
				const ratios = {
					left: sideRatio(base.width, pads.left),
					right: sideRatio(base.width, pads.right),
					top: sideRatio(base.height, pads.top),
					bottom: sideRatio(base.height, pads.bottom),
				};
				if (Math.max(Math.abs(ratios.left), Math.abs(ratios.right), Math.abs(ratios.top), Math.abs(ratios.bottom)) > OUTPAINT_FORM_RATIO_EXPAND_MAX + 1e-9) {
					// ratios 族装不下（服务端 ratioExpand 上限 0–3）→ 退回目标分辨率族，宽高先夹 64–4096（R1）。
					return { patch: { mode: "resolution", width: outpaintResIntOf(asked.width), height: outpaintResIntOf(asked.height) }, switched: true };
				}
				return { patch: { ratios: { left: outpaintRatioExpandOf(ratios.left), right: outpaintRatioExpandOf(ratios.right), top: outpaintRatioExpandOf(ratios.top), bottom: outpaintRatioExpandOf(ratios.bottom) } }, switched: false };
			}
			const snapped = outpaintSnapCeilOf(asked.width, asked.height, steppedInt, OUTPAINT_FORM_RES_MAX);
			const canvas = { width: outpaintResIntOf(snapped.width), height: outpaintResIntOf(snapped.height) };
			if (mode === "targetRatio") {
				const ratioText = outpaintEquivalentRatioOf(canvas);
				const area = canvas.width * canvas.height;
				const exact = /^[0-9]+:[0-9]+$/u.test(ratioText);
				const inMpWindow = area >= OUTPAINT_FORM_MP_MIN * 1000000 && area <= OUTPAINT_FORM_MP_MAX * 1000000;
				if (exact && inMpWindow) {
					return { patch: { ratio: ratioText, mp: Math.round((area / 1000000) * 10) / 10 }, switched: false };
				}
				return { patch: { mode: "resolution", width: canvas.width, height: canvas.height }, switched: true };
			}
			return { patch: { width: canvas.width, height: canvas.height }, switched: false };
		};
		/* ==== t41：卡片语义纯函数 ==========================================
		   这四枚只读「展示语义」，一律不碰几何：几何仍然只有 outpaintPreviewOf 一份。
		   放在纯段最末尾（closing marker 之前），所以 t27/t28 盯的换算段与拖拽段逐字未动。 */
		/* 4) 模型经 harness 传布尔时可能被序列化成 "True"/"true"/"1"。服务端 lib/outpaint.js 的 outpaintFlag
		   先 trim + toLowerCase 再比 OUTPAINT_FLAG_TRUE_WORDS(:61) = ["true","1","yes","on"]，
		   卡片这边照抄同一份词表与同一步归一（两边只有一份口径），未知词一律按 false，跟服务端一致。
		   这只影响卡片的展示语义（这条 call 是 preview 预览而非跑完扩图），不参与任何几何换算。 */
		const OUTPAINT_FORM_FLAG_TRUE_WORDS = ["true", "1", "yes", "on"];
		const outpaintPreviewFlagOf = (value) => {
			if (value === true) return true;
			if (typeof value !== "string") return false;
			return OUTPAINT_FORM_FLAG_TRUE_WORDS.includes(value.trim().toLowerCase());
		};
		/* 3) board/run 的错误一律是 sendError 的 `{"error": 中文}`（lib/http.js:21），不是 ok 字段，
		   也不是 {error:{message}}。卡片要显示的永远是服务端那句话本身，拿不到才退回通用文案。 */
		const outpaintBoardErrorTextOf = (payload) => {
			if (typeof payload === "string") return payload.trim();
			if (!payload || typeof payload !== "object") return "";
			if (typeof payload.error === "string") return payload.error.trim();
			if (payload.error && typeof payload.error.message === "string") return payload.error.message.trim();
			if (typeof payload.message === "string") return payload.message.trim();
			return "";
		};
		/* 1) workflow 允许缺：服务端 board 会把缺省解析成 kind=outpaint 的 ★ 条目并回填 payload.workflow，
		   defaulted=true 时卡片要标出「默认条目」，让用户看得见是谁替选的（表里没有选择器，就别谎称有）。 */
		const outpaintWorkflowNameOf = (boardName, argsName) =>
			typeof boardName === "string" && boardName !== "" ? boardName : typeof argsName === "string" ? argsName : "";
		const outpaintWorkflowLabelOf = (boardName, defaulted, argsName) => {
			const name = outpaintWorkflowNameOf(boardName, argsName);
			if (name === "") return "";
			return defaulted === true ? `${name}（默认条目）` : name;
		};
		/* t51：「签名 URL 失效」的自救。服务端 t49 把 sig 绑到 path + size + mtimeMs，于是铸过 URL
		   之后用户就地覆盖 / 删除 / 换名挪走原图，这张 URL 就废了（改过 → 400、票里的路径已不在根内 → 也是 400 ——
		   这条路由故意不当存在性预言机、stat 能开但读不了 → 503；vet-server 在 t49 回执里点明）。
		   <img> 读不到响应 body，客户端分辨不出这三态，所以只做「读不进来」这一件事，文案三态兜住。
		   记账【沿用】画廊那一份，不新造第二套降级：:1826-1828 的 ASSET_MEDIA_BROKEN_NOTE /
		   assetMediaBrokenOf、:6143-6144 的 brokenMedia + markMediaBroken，:6791 那句注释明确
		   「别再写第二份 onError 降级」。markMediaBroken 是画廊组件里的局部工厂（跨组件调不到），
		   这里在同一形状上写卡片自己那一份，键用 sourceUrl（一张卡只有一张原图）；判定仍走模块级
		   assetMediaBrokenOf(:1827)，所以「坏没坏」的谓辞全仓只有一份。URL 当键也顺手解决了复位：
		   重试后服务端按新 stat 重签 ⇒ URL 变了 ⇒ 旧账自然不牵连，不靠一次性闭包标记。 */
		const OUTPAINT_FORM_SRC_BROKEN_NOTE = "原图在磁盘上已经变了或不在原位，按『重试』重新取一次";
		const outpaintMarkSrcBrokenOf = (url, setMap) => () => {
			if (typeof url !== "string" || url === "") return;
			setMap((current) => (current[url] === true ? current : { ...current, [url]: true }));
		};
		const outpaintClearSrcBrokenOf = (url, setMap) => () => {
			if (typeof url !== "string" || url === "") return;
			setMap((current) => (current[url] !== true ? current : { ...current, [url]: false }));
		};
		/* 2) 预览区里的真实原图：有同源 URL（服务端 `outpaintSourceUrl`，`lib/routes/outpaint.js:324` —— 它只是
		   `outpaintSourceTicket`（同文件 :339 起）的一层薄壳，真正判定住在铸票器开头：:342 `if (!isAbsolute(raw))`
		   交的就是 `{ url: null, code: "not-absolute" }`；铸票与读回共用 `outpaintSourceEligible` 同一条资格谓辞，
		   所以「签得出 ⇒ 取得到」是结构性成立，带 sig 的票覆盖规范化绝对路径 + 字节数 + mtimeMs。
		   0.9.5 #5：旧注释写的「`lib/routes/outpaint.js:207` 现拼」在 0.9.3 ① 带码改造之后已不存在。）
		   没有 URL（image 为空 / 相对路径 / 服务端给 null）就交 null，
		   卡片保留原来那块「原图」标注框 ⇒ 不出现破图。第三个参数 handlers 是卡片传进来的
		   onError / onLoad（t51）：props 仍由纯函数一次性交出，state 接线留在卡片里。 */
		const outpaintSourceImgPropsOf = (sourceUrl, box, handlers) => {
			if (typeof sourceUrl !== "string" || sourceUrl === "") return null;
			if (!box || !(Number(box.width) > 0) || !(Number(box.height) > 0)) return null;
			return {
				src: sourceUrl,
				alt: "原图",
				"data-outpaint-source-img": "true",
				/* handlers 只带 onError / onLoad，放在 onDragStart 之前 ⇒ 下面那两层拖拽保险不可能被它覆盖。 */
				...(handlers && typeof handlers === "object" ? handlers : {}),
				/* t47：这里【不】写关掉可拖属性的那行字面量 —— 0.7.3 那轮关可拖换来的是「图片变文件名芯片」，
				   tests/verify-thumb-display.mjs:158 / verify-asset-drag-resize.mjs:772+868 / verify-inline-gallery.mjs:620
				   三份套件用「冒号后带空格」的同一种写法把它按全文件 0 命中钉死不许回来，本仓 :1889 / :6808 / :8343
				   三处注释同一教训，合法做法就是拦 dragstart（本仓先例见 :5725 assetDragGuardPropsOf）。两层保险：
				   ① style.pointerEvents = "none" ⇒ 这张 <img> 根本不是命中目标，拖动无从在它身上发起，
				      手势全部落到外层 data-outpaint-source-box（t5 的 pointerdown/move/up 接线，与此无关）；
				   ② onDragStart 兜住「将来有人把 pointerEvents 摘掉」的情况：按下想拖原图的那一次直接作废，
				      既不交图片字节、也不会变成文件名芯片。 */
				onDragStart: (event) => {
					if (event && typeof event.preventDefault === "function") event.preventDefault();
					return false;
				},
				style: { width: `${Math.round(box.width)}px`, height: `${Math.round(box.height)}px`, objectFit: "fill", display: "block", pointerEvents: "none" },
			};
		};
		/* F8 + R2 + t16 + t41：拦提交的原因只有四种（image 空 / 没有 sessionId / preview.blocked / 零外扩）。
		   t41 删掉了「没有 workflow」那一条：服务端会自己解析 ★ 条目，卡片拦它是说谎。挪成纯函数后
		   fixture 能直接跑它，所以 (d) 有真断言而不是只看源码串。 */
		const outpaintBlockedReasonOf = (input) => {
			const image = input && typeof input.image === "string" ? input.image : "";
			const sessionId = input && typeof input.sessionId === "string" ? input.sessionId : "";
			const preview = input ? input.preview : null;
			const modeLabel = input && typeof input.modeLabel === "string" ? input.modeLabel : "";
			if (image === "") return "工具参数里没有 image 路径：这张表先只读参数，等 comfy_outpaint 带上原图再提交。";
			if (sessionId === "") return "没有会话上下文（sessionId 为空），服务端会以 400 拒绝这次提交。";
			if (preview && preview.blocked) return preview.blocked;
			if (input && input.zeroExtension)
				return `${modeLabel}档四边都是 0：没有任何外扩，等于不扩图（服务端 mode=pixels 要求给四边像素或扩大比例）。请给至少一边一个非 0 值，或改选「目标比例 / 目标分辨率」档。`;
			return "";
		};
		/* ===== 0.9.1 UX①②③④⑤：画布视角（平移 / 缩放 / 复位）+ 手动输入吸附 =====
		   这一整段只管「怎么看这张表」，不管「扩什么」：视角三值（zoom / panX / panY）刻意不进 draft，
		   所以不可能进 outpaintRunBodyOf 的 body（tests/outpaint_form_fixture_test.cjs 有「body 键 ⊆
		   kernel.OUTPAINT_RUN_FIELDS」这条闸，视角键一旦漏进去就红）；扩图几何仍然只有 outpaintPreviewOf 一份。
		   段内不许出现渲染调用 / 宿主全局量 / 框架调用（夹具 :324 钉着这条），所以这里全是纯换算。 */
		const OUTPAINT_FORM_ZOOM_MIN = 0.4; // 视角缩放下限：再小就看不清整张画布的边界
		const OUTPAINT_FORM_ZOOM_MAX = 4; // 视角缩放上限：单步 ×1.25，八步到顶，键盘按 +- 也够用
		const OUTPAINT_FORM_ZOOM_STEP = 1.25;
		const OUTPAINT_FORM_VIEWPORT_H = 320; // 画布视口高度（宽随卡片，高写死，超出的部分靠平移看）
		const OUTPAINT_FORM_GRID_PX = 20; // 网格基准格距（模型空间），×zoom 就是屏幕格距 ⇒ 网格随视角缩放
		/* 画布底色：中性深灰，不用主题别名。理由：这张画布要在浅色与深色两套主题里都给出同一个
		   「PS 画布外区」的观感，浅色主题下 var(--dsw-alias-bg-layer-2) 几乎是白的，正是用户要的「不再白底」
		   那一头；网格线走 rgba(255,255,255,…) 半透明白，画布恒定深灰 ⇒ 两套主题都可读，且不是裸的未定义别名。 */
		const OUTPAINT_FORM_CANVAS_BG = "rgb(52,52,52)";
		const OUTPAINT_FORM_VIEW_RESET = { zoom: 1, panX: 0, panY: 0 };
		/* 放大 / 缩小：只动 zoom，方向错了或传的不是数就原地不动。 */
		const outpaintZoomStepOf = (zoom, direction) => {
			const current = Number(zoom) > 0 ? Number(zoom) : 1;
			const step = Number(direction) > 0 ? OUTPAINT_FORM_ZOOM_STEP : Number(direction) < 0 ? 1 / OUTPAINT_FORM_ZOOM_STEP : 1;
			return Math.min(OUTPAINT_FORM_ZOOM_MAX, Math.max(OUTPAINT_FORM_ZOOM_MIN, current * step));
		};
		/* 把 outpaintFrameGeomOf 那份**已经按 fit 缩过**的几何再按视角 zoom 放大一档。
		   两个系数各有用途，别混：
		   · scale = fit × zoom = 「每 1 模型像素占多少屏幕像素」，拖拽位移换算（dx_screen / scale）必须用它，
		     否则在放大过的画布上拖 10px 会当成模型空间的 10/fit px（越放大越离谱）；
		   · coord() 只乘 zoom —— 传进来的 geom 已经是 fit-scaled 的屏幕像素，再乘 fit 就是缩两次。
		   坐标一律「先取整、再用取整后的两端相减求边长」⇒ 相邻两块永远严丝合缝（1px 不错位），
		   这条对深灰网格上那块 padColor 实心底尤其重要，否则边上会留一条底色毛刺。
		   zoom=1 时逐值恒等 geom（复位视角 = 0.9.0 那张表的画法，不是一整套新几何）。 */
		const outpaintViewGeomOf = (geom, zoom) => {
			if (!geom) return null;
			const z = Number(zoom) > 0 ? Number(zoom) : 1;
			const fit = Number(geom.fit) > 0 ? Number(geom.fit) : 1;
			const scale = fit * z;
			const coord = (value) => Math.round(Number(value) * z);
			const rect = (x, y, w, h) => {
				const x0 = coord(x);
				const y0 = coord(y);
				return { left: x0, top: y0, width: coord(x + w) - x0, height: coord(y + h) - y0 };
			};
			const offset = geom.frameOffset;
			const frame = rect(0, 0, geom.frame.width, geom.frame.height);
			const stage = rect(offset.x, offset.y, geom.stage.width, geom.stage.height);
			// ghost 与 stage 内的原图块是同一个矩形，只是一个画在 frame 坐标系、一个画在 stage 坐标系。
			const ghost = rect(offset.x + geom.source.left, offset.y + geom.source.top, geom.source.width, geom.source.height);
			return {
				zoom: z,
				scale,
				frame: { width: frame.width, height: frame.height },
				// 视角层的内容尺寸 = frame 那块（stage ∪ source 的外接框），平移钳位与居中都按它算。
				view: { width: frame.width, height: frame.height },
				stage,
				ghost,
				sourceInStage: { left: ghost.left - stage.left, top: ghost.top - stage.top, width: ghost.width, height: ghost.height },
			};
		};
		/* 平移的边界：内容比视口小 ⇒ 钉回 0（配合 VIEW_LAYER 的 left/top:50% 就是居中，复位视角因此
		   不需要知道视口像素宽）；内容比视口大 ⇒ 最多把内容中心推到视口中心那一侧，永远不许整块拖出视野。
		   content / box 都是屏幕像素（调用点给 vg.view 与实测 clientWidth/clientHeight）。 */
		const outpaintPanClampOf = (pan, content, box) => {
			const clampValue = (value, bound) => {
				const v = Number(value);
				if (!Number.isFinite(v)) return 0;
				return Math.min(bound, Math.max(-bound, v));
			};
			const boxW = Number(box && box.width);
			const boxH = Number(box && box.height);
			/* 拿不到视口实测（夹具那种假 DOM、卡片还没挂载）就退回「钉 0 = 50% 居中」，
			   与 0.9.1 一样不 NaN —— 没有量出来的视口就没有「留多少像素在视野里」可谈。 */
			if (!(Number.isFinite(boxW) && boxW > 0 && Number.isFinite(boxH) && boxH > 0)) {
				return { x: clampValue(pan ? pan.x : 0, 0), y: clampValue(pan ? pan.y : 0, 0) };
			}
			const limit = (extent, viewport) => {
				const e = Number(extent) > 0 ? Number(extent) : 0;
				const over = (e - viewport) / 2;
				if (over > 0) return over;
				/* 0.9.2 ③（真机③）：内容比视口小【不再】钉回 0。0.9.1 这里是 `free > 0 ? free : 0`，
				   而 fit 把内容压到约 260px、真机视口约 720×320 ⇒ 每一张卡都被钉死，拖空白位移永远 0px。
				   现在允许在视口里自由放，底线是这一轴至少还有 OUTPAINT_FORM_PAN_KEEP_PX 像素留在画面里，
				   不许整块推出去（内容比视口大那一头的 ±(内容−视口)/2 口径逐字不变）。 */
				return (viewport - e) / 2 + Math.max(0, e - OUTPAINT_FORM_PAN_KEEP_PX);
			};
			return {
				x: clampValue(pan ? pan.x : 0, limit(content ? content.width : 0, boxW)),
				y: clampValue(pan ? pan.y : 0, limit(content ? content.height : 0, boxH)),
			};
		};
		/* 网格随视角缩放：格距 = 基准格距 × zoom（取整至少 4px，否则密成一团灰），细线压粗线，
		   粗线每 5 格一条 = 视口里能读出「这是一张多大的画布」。颜色用半透明白压在恒定深灰底上，
		   深浅主题都不受影响（画布本身不跟随主题）。背景色留在样式常量里，这里只交 image / size 两键。 */
		const outpaintGridBackgroundOf = (zoom) => {
			const cell = Math.max(4, Math.round(OUTPAINT_FORM_GRID_PX * (Number(zoom) > 0 ? Number(zoom) : 1)));
			const fine = "rgba(255,255,255,0.06)";
			const coarse = "rgba(255,255,255,0.14)";
			const line = (color) => `linear-gradient(to right, ${color} 1px, transparent 1px), linear-gradient(to bottom, ${color} 1px, transparent 1px)`;
			return {
				backgroundImage: `${line(fine)}, ${line(coarse)}`,
				backgroundSize: `${cell}px ${cell}px, ${cell * 5}px ${cell * 5}px`,
			};
		};
		/* 手动输入（四边输入框 / 目标宽高输入框）也要吃「像素吸附」：先按窗口夹取整，再按阈值吸附到格点，
		   与拖拽同一口径（outpaintSnapStepOf）。snap=0 ⇒ 原样返回，什么都不吸（验收 6 的后半句）。
		   夹取在吸附之前是有意的：先吸后夹会让「吸附后越界」被夹回一个不落在阈值整数倍上的值；
		   吸附后越过上限就退到不超过上限的最大格点（floor(max/step)*step），窗口内仍是格点。
		   注意 padWindow（board.padRule 给的窗口，可能是 direction 档的 0..3000）比 ±PAD_ABS 更紧，
		   所以这里收 range 而不是直接调 outpaintPadIntOf 那对硬边界。 */
		const outpaintInputPadOf = (value, snap, range, fallback) => {
			const min = range && Number.isFinite(Number(range.min)) ? Number(range.min) : -OUTPAINT_FORM_PAD_ABS;
			const max = range && Number.isFinite(Number(range.max)) ? Number(range.max) : OUTPAINT_FORM_PAD_ABS;
			// 输入框被清空 / 不是数 ⇒ 这一格原样不动（沿用当前值，不让一次清空就把这一边归零）。
			// 注意这里不能图省事交给 outpaintNumOf：Number("") === 0 是有限数，清空会被当成「用户输入了 0」。
			const back = Number.isFinite(Number(fallback)) ? Math.round(Number(fallback)) : 0;
			if (value === null || value === undefined) return back;
			if (typeof value === "string" && value.trim() === "") return back; // ← Number("") === 0，所以这一支必须自己挡
			const num = Number(value);
			if (!Number.isFinite(num)) return back;
			const clamped = Math.max(min, Math.min(max, Math.round(num)));
			/* 0.9.3 ⑩（真机⑩「输入吸附吞输入」）：提交时机只做「贴原图边归零」这一件事 ——
			   0 < |值| < snap ⇒ 0（差一两个像素就当这一边没扩），其余**原样保留用户打的整数**。
			   0.9.2 的口径是夹完再吸到每 snap 一档的格点（123→125、122→120、−7→−5、1024→1025），
			   等于把用户输入的像素值四舍五入到整除 snap，真机上就是「我打的数被偷偷改了」。
			   队长裁定 4 否掉它：夹取窗口照旧（padWindow 比 ±3000 更紧，所以收 range），
			   整除吸附此后只活在两处不吞输入的地方 —— 画板节点的「整除数」combo（服务端）与
			   targetRatio / resolution 档的画布 ceil 吸附（outpaintSnapCeilOf，本次一字未动）。 */
			return outpaintSnapStepOf(clamped, snap);
		};
		/* 0.9.3 ⑩（真机⑩）键入【中途】的口径：只做窗口夹取 + 取整，**不贴边归零、不整除吸附**。
		   队长裁定 4：「键入 / 箭头全程只夹不吸（缓冲），Enter / 失焦才 commit」。
		   这一份存在的意义是让【另一行】和预览能跟着打字实时联动（④），同时框里的数字不被改写：
		   夹取窗口仍要夹（否则 padWindow 的闸会在输入框里先失守），但 1 → 1、3 → 3、101 → 101。
		   归零吸附只在 outpaintInputPadOf（commit 那一步）发生。 */
		const outpaintInputPadLiveOf = (value, range, fallback) => {
			const min = range && Number.isFinite(Number(range.min)) ? Number(range.min) : -OUTPAINT_FORM_PAD_ABS;
			const max = range && Number.isFinite(Number(range.max)) ? Number(range.max) : OUTPAINT_FORM_PAD_ABS;
			const back = Number.isFinite(Number(fallback)) ? Math.round(Number(fallback)) : 0;
			if (value === null || value === undefined) return back;
			if (typeof value === "string" && value.trim() === "") return back; // ← Number("") === 0，清空不等于输 0
			const num = Number(value);
			if (!Number.isFinite(num)) return back;
			return Math.max(min, Math.min(max, Math.round(num)));
		};
		/* 目标宽/高输入框（0.9.3 ⑩）：只走服务端那条边距闸（outpaintResIntOf：64..4096），**不再吃整除吸附**。
		   目标画布的吸附另有唯一权威那条路（outpaintPreviewOf 里的 outpaintSnapCeilOf 对画布做 ceil 吸），
		   输入框再把值吸一遍就是「框里一个数、图里另一个数」同屏。snap 形参保留只为调用点与夹具不破。 */
		const outpaintInputSideOf = (value, snap) => outpaintResIntOf(value);
		/* 只有非 0 的那几条边才算方向（负数是向内裁，不是方向）。这条与卡上「四边 L… R… T… B…」同一数据源
		   （preview.pads），是 0.9.1 需求②-九那条方向标识的同一份口径；这里先把纯换算交出去，
		   文案接线在 t4 的控件表里挂（同一份数据源，不另起一张表）。 */
		// 有几侧真的在外扩（>0 才算方向；向内裁的负数不算）。与下面的中文标识同一份口径。
		const outpaintDirectionCountOf = (pads) => (pads ? ["left", "right", "top", "bottom"].filter((key) => Number(pads[key]) > 0).length : 0);
		const outpaintDirectionOf = (pads) => {
			if (!pads) return "";
			const hits = [];
			if (Number(pads.top) > 0) hits.push("上");
			if (Number(pads.bottom) > 0) hits.push("下");
			if (Number(pads.left) > 0) hits.push("左");
			if (Number(pads.right) > 0) hits.push("右");
			return hits.join("");
		};
		/* ghost 层（stage 底下那整块原图）也挂真原图：与 stage 里那块**同一个 sourceUrl**（同一张票，
		   不另签第二张），pointerEvents:none 不抢 t5 的拖拽手势，整层的透明度仍由外层 OUTPAINT_FORM_GHOST_OPACITY
		   统一压（≤0.5 那条闸钉在外层，不在这里重复）。 */
		const outpaintSourceGhostPropsOf = (sourceUrl, box) => {
			if (typeof sourceUrl !== "string" || sourceUrl === "") return null;
			if (!box || !(Number(box.width) > 0) || !(Number(box.height) > 0)) return null;
			return {
				src: sourceUrl,
				alt: "原图整块",
				"data-outpaint-source-ghost-img": "true",
				onDragStart: (event) => {
					if (event && typeof event.preventDefault === "function") event.preventDefault();
					return false;
				},
				style: { width: `${Math.round(box.width)}px`, height: `${Math.round(box.height)}px`, objectFit: "fill", display: "block", pointerEvents: "none" },
			};
		};
		/* 说明 / debug / notes 这类长解释句默认不显示，只在开发模式下出现（0.9.1 需求②-①）。
		   开发模式两个来源：工具参数带 debug（与 comfy_outpaint 的 debug 旗标同一形状），
		   或宿主自己注入一个调试开关全局量（真机验收时手动打开用）。这里只判工具参数那一路：
		   这一段是纯函数，宿主全局量由卡片那一侧读、并在这里当参数喂进来。 */
		const outpaintFormDevModeOf = (args) => {
			if (!args || typeof args !== "object") return false;
			const value = args.debug;
			return value === true || (typeof value === "string" && OUTPAINT_FORM_FLAG_TRUE_WORDS.includes(value.trim().toLowerCase()));
		};
		/* ---- 0.9.1 需求②-六/七/八/九 + 需求③：控件表与内联画廊的纯换算段 ---- */
		/* 需求②-九：四边输入框的边标识。顺序就是线上 padsPx 的顺序（左 / 右 / 上 / 下 ——
		   服务端 ratioExpandToPixels 与画板节点 49.左/右/上/下 都是这个次序），所以 DOM 顺序、
		   输入框读数「L… R… T… B…」与提交字段三者对得上，不再按视觉顺序排。 */
		const OUTPAINT_FORM_EDGE_KEYS = ["left", "right", "top", "bottom"];
		const OUTPAINT_FORM_EDGE_LABELS = { left: "左", right: "右", top: "上", bottom: "下" };
		/* 需求②-六：2x4 表不再有点得来的档位标签 —— 用户改哪一行的值，哪一行就是当前生效档。
		   行键 → UI 档位；wire 映射仍只有一份（OUTPAINT_FORM_WIRE_MODE），这里不发明新口径。 */
		/* 0.9.3 ④（真机④⑨）：「固定像素」与「固定比例」不再是两档，而是**同一套几何的两个视图**：
		   四边只有 pads（整数像素）一份真源，比例行 = pad ÷ 该边缩放后原图边长 × 100 的派生显示，
		   两行同时可编辑、互相实时联动（改像素行 ⇒ 比例行百分比跟着变；改比例行 ⇒ 按当前边长乘回
		   整数 pads）。所以 ratios 这一族**退出档位**：两行都映射到 pixels 档，档位切换（「谁被改过
		   谁生效」）整条机制作废。wire 词表照旧（两行都发 mode=pixels，0.9.3 起一律发 padsPx）。 */
		const OUTPAINT_FORM_ROW_MODE = { pads: "pixels", ratios: "pixels", ratio: "targetRatio", resolution: "resolution" };
		/* 需求②-七：按钮三态的唯一判定。0.9.0 的问题是开局就把默认那一档 / 默认比例画成带黑描边的
		   激活态，用户第一眼看到的「已选中」不是自己选的。0.9.1 起：值还是开局那份（args 给的或默认值）
		   ⇒ 视同非激活（同一份样式，无描边差异）；用户真动过之后才进入激活态（实心，不靠描边）。
		   engaged = 这一路被用户动过；selected = 这一路当前的选择。返回值只有 "active" / "idle" 两态。 */
		const outpaintButtonStateOf = (engaged, selected) => (engaged === true && selected === true ? "active" : "idle");
		const outpaintEngagedOf = (current, initial) => current !== initial;
		/* 需求③：预览表下方的内联画廊。数据源 = run 回执的 files（本次产物绝对路径），
		   不查会话台账（台账会把同会话历史产物混进来，recon §7.1）。URL 一律走既有的 assetRawSrcOf，
		   点开走既有的 assetLightbox —— 这里只做清洗 / 去重 / 截断 / 文件名 / 步骤图归属，零新路由零新依赖。
		   debug 步骤图（lib/runtime.js 落 tmp/<sid>/outpaint-debug/，文件名 dshdbg-<stepKey>…）与普通产物
		   同一份 files、同一份取字节机制，只是这里额外把它们标成「步骤图」。 */
		const OUTPAINT_FORM_GALLERY_MAX = 16;
		const OUTPAINT_FORM_DEBUG_SUBDIR_MARK = "outpaint-debug";
		const OUTPAINT_FORM_DEBUG_FILE_PREFIX = "dshdbg-";
		const OUTPAINT_FORM_DEBUG_STEP_KEYS = ["source", "board", "boardMask", "crop", "cropMask", "modelRef", "decoded", "restored"];
		const outpaintGalleryFilesOf = (files, cap) => {
			const limit = Number(cap) > 0 ? Math.floor(Number(cap)) : OUTPAINT_FORM_GALLERY_MAX;
			const kept = [];
			const seen = new Set();
			if (Array.isArray(files)) {
				for (const file of files) {
					if (typeof file !== "string" || file.trim() === "") continue;
					const path = file.trim();
					if (seen.has(path)) continue;
					seen.add(path);
					kept.push(path);
					if (kept.length >= limit) break;
				}
			}
			return kept;
		};
		// 文件名：Windows 与 POSIX 分隔符都要认（回执给的是服务端 join 出来的绝对路径）。
		const outpaintGalleryNameOf = (path) => {
			if (typeof path !== "string" || path.trim() === "") return "";
			const parts = path.trim().split(/[\\/]+/);
			return parts[parts.length - 1] || "";
		};
		// 这张是不是步骤探针图：优先认回执 debugFiles 的结构化清单；清单缺席就从落盘名反推
		// （名字 = dshdbg-<stepKey>[-aN]-<stem>，lib/runtime.js:4356）。认不出来返回 null。
		const outpaintGalleryStepOf = (path, debugFiles) => {
			if (typeof path !== "string" || path.trim() === "") return null;
			const target = path.trim();
			if (Array.isArray(debugFiles)) {
				for (const row of debugFiles) {
					if (row && typeof row.path === "string" && row.path.trim() === target) {
						// label 用 || 而不是 ??：服务端偶尔给一个空串也算「没标签」，别渲染一张空徽标。
						return { step: String(row.step ?? ""), label: String(row.label || row.step || "步骤图"), note: typeof row.note === "string" ? row.note : "" };
					}
				}
			}
			const name = outpaintGalleryNameOf(target);
			if (name.startsWith(OUTPAINT_FORM_DEBUG_FILE_PREFIX)) {
				// 落盘名前缀后面那一段只有在这八个步骤键里才算一步；认不出来的（例如以后加新步骤）
				// 仍标成「步骤图」，不硬报一个假步骤名。清单本身也钉在测试里，防 lib/runtime.js 漂移。
				const raw = name.slice(OUTPAINT_FORM_DEBUG_FILE_PREFIX.length).split("-")[0] || "";
				const step = OUTPAINT_FORM_DEBUG_STEP_KEYS.includes(raw) ? raw : "";
				return { step, label: step === "" ? "步骤图" : `步骤 ${step}`, note: "" };
			}
			if (target.split(/[\\/]+/).includes(OUTPAINT_FORM_DEBUG_SUBDIR_MARK)) {
				return { step: "", label: "步骤图", note: "" };
			}
			return null;
		};
		/* debug 步骤探针里取回失败的那些行（path 为 null，只有 note）：画廊不能渲染一张不存在的图，
		   但要照实说这一步为什么没有图 ⇒ 单独一行，按回执顺序。 */
		const outpaintGalleryMissingStepsOf = (debugFiles) => {
			if (!Array.isArray(debugFiles)) return [];
			return debugFiles
				// 只认对象行（跟 outpaintGalleryStateOf 兜底那份同一口径）：混进来的原始值不算一步，
				// 否则界面上会多出一句「步骤图：」后面空着的废话。
				.filter((row) => row && typeof row === "object" && (typeof row.path !== "string" || row.path.trim() === ""))
				.map((row) => ({ step: String(row.step ?? ""), label: String(row.label ?? row.step ?? "步骤图"), note: String(row.note ?? "") }));
		};
		/* 一次 run 回执 → 画廊那一份状态。files = 本次产物（含夹带在 files 里的 debug 步骤图），
		   debugFiles = 步骤清单（用于标「步骤图」与解释取不回的那几步）。回执没有 files 但步骤图已落地时
		   （跑图失败、只落了探针），兜底成从 debugFiles 挑出的有效路径 ⇒「debug 产物存在时能展示步骤图」。
		   error 只在这一次提交本身失败时写（网络/HTTP），空态与失败态在渲染分支里各有一句人话。 */
		const outpaintGalleryStateOf = (receipt) => {
			const debugFiles = receipt && Array.isArray(receipt.debugFiles) ? receipt.debugFiles : [];
			const files = outpaintGalleryFilesOf(receipt && receipt.files);
			const fromSteps = debugFiles
				.filter((row) => row && typeof row === "object" && typeof row.path === "string" && row.path.trim() !== "")
				.map((row) => row.path.trim());
			return { files: files.length > 0 ? files : outpaintGalleryFilesOf(fromSteps), debugFiles, error: "" };
		};
		/* 0.9.2 ④（真机④）：board 明明量到了原图尺寸、却铸不出可用的原图 URL 时，卡上要讲出【为什么】。
		   0.9.3 ①（真机①）改了口径：0.9.2 这段理由是【客户端猜】的三因合一（不是绝对路径 / 不在允许根 /
		   不在位图白名单，外加「把 image 换成绝对路径就一定出图」这条建议），而真机① 的真实原因是
		   「DSH 附件对象是内容寻址的无扩展名文件」—— 猜的三条一条都不中，建议还是反的（T1 §1 根因：
		   铸票与读回都按扩展名，量尺寸却按魔数）。t2 起服务端把拒绝理由【结构化】回传：
		   board payload.source.urlReason = 八个码位之一（ok / empty / not-absolute / not-on-disk /
		   ext / not-image / not-file / too-large），urlReasonText = 一行中文真话（lib/routes/outpaint.js
		   的 OUTPAINT_SOURCE_REASON_TEXT，:133-145）。客户端只【转述】它，不再自己编原因；真没带原因时
		   （旧服务端）也只说「没给原因 + 码名」，不编。仍只在「ready + 有 source + URL 空」这一路讲话：
		   error 态另有服务端那句真话（走 board.error），srcBroken 有 t51 那一行，都不重复。返回 "" = 没什么要补的。
		   0.9.5 #5（0.9.4 I-b F-4 欠的那一半）：那八个码位是【完整集】，board 路可达的只有其中【六个】——
		   ok / empty / ext / not-file / not-image / too-large；not-absolute 与 not-on-disk 在这条路上观测不到，
		   因为服务端在铸票前已经把 imagePath 按会话工作区 resolve 成绝对路径、并对 sourceAbs 先 existsSync 掉 404
		   （逐字口径与服务端那份同源：lib/routes/outpaint.js:773-782）。⇒ 本函数【不】为那两个码写专门文案：
		   它们只在纯函数直调与工具路里出现，真收到也只走上面那条「没给原因 + 码名」的兜底真话，不猜、不编。 */
		const outpaintSourceIssueOf = (board, srcBroken) => {
			if (!board || board.status !== "ready" || !board.source) return "";
			if (srcBroken === true) return "";
			if (typeof board.sourceUrl === "string" && board.sourceUrl !== "") return "";
			const text = typeof board.sourceReasonText === "string" ? board.sourceReasonText.trim() : "";
			if (text !== "") return text;
			const code = typeof board.sourceReason === "string" && board.sourceReason !== "" ? board.sourceReason : "无";
			return `原图尺寸读到了，但 board 没签出可用的原图 URL（服务端给的原因码：${code}）。按「重试」再取一次；还不行就看插件日志里同一条 outpaint board 记录。`;
		};
		/* ---- /0.9.0 扩图卡 · 常量 + 纯换算段 ----------------------------- */
		const OUTPAINT_FORM_CARD_STYLE = {
			display: "flex",
			flexDirection: "column",
			gap: "8px",
			maxWidth: "min(760px, 100%)",
			boxSizing: "border-box",
			padding: "10px 12px",
			borderRadius: "10px",
			border: "1px solid var(--dsw-alias-border-l1)",
			background: "var(--dsw-alias-bg-layer-1)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: "12px",
			lineHeight: 1.45,
		};
		const OUTPAINT_FORM_LABEL_STYLE = { color: "var(--dsw-alias-label-secondary)", fontSize: "12px", minWidth: "64px", paddingTop: "2px" };
		/* F6 → 0.9.1 需求②-六/七：四档的行标签格不再是可点的 radio —— 它只是这一行的名字，
		   生效档由「用户改了哪一行的值」决定（见 OUTPAINT_FORM_ROW_MODE）。样式沿用标签的字号/宽度，
		   刻意不再写 cursor（不可点就不该有手型），激活态也不再靠描边表达：
		   0.9.0 的 borderColor: brand-primary 让开局那一眼看到一圈黑描边，而那一格并不是用户选的。
		   现在初始态与非激活态是同一份样式，激活态是实心一整块（浅色主题里就是全黑）。 */
		const OUTPAINT_FORM_RADIO_STYLE = {
			color: "var(--dsw-alias-label-secondary)",
			fontSize: "12px",
			minWidth: "64px",
			padding: "2px 4px",
			borderRadius: "6px",
			border: "1px solid transparent",
			background: "transparent",
			fontFamily: "inherit",
			textAlign: "left",
			cursor: "default",
		};
		const OUTPAINT_FORM_RADIO_ACTIVE_STYLE = {
			...OUTPAINT_FORM_RADIO_STYLE,
			background: "var(--dsw-alias-brand-primary)",
			color: "var(--dsw-alias-label-primary-inverse, #fff)",
			fontWeight: 600,
		};
		const OUTPAINT_FORM_CELL_STYLE = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" };
		const OUTPAINT_FORM_INPUT_STYLE = {
			width: "64px",
			padding: "2px 6px",
			borderRadius: "6px",
			border: "1px solid var(--dsw-alias-border-l1)",
			background: "var(--dsw-alias-bg-layer-1)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: "12px",
			boxSizing: "border-box",
		};
		const OUTPAINT_FORM_BUTTON_STYLE = {
			padding: "2px 8px",
			borderRadius: "6px",
			border: "1px solid var(--dsw-alias-border-l1)",
			background: "transparent",
			color: "var(--dsw-alias-label-secondary)",
			fontSize: "12px",
			cursor: "pointer",
		};
		const OUTPAINT_FORM_BUTTON_ACTIVE_STYLE = {
			...OUTPAINT_FORM_BUTTON_STYLE,
			background: "var(--dsw-alias-brand-primary)",
			color: "var(--dsw-alias-label-primary-inverse, #fff)",
			fontWeight: 600,
		};
		const OUTPAINT_FORM_SLIDER_STYLE = { flex: "1 1 120px", minWidth: "90px", accentColor: "var(--dsw-alias-brand-primary)" };
		/* 0.9.1 需求②-八：抽数单独一行。0.9.0 把 原图大小 / 像素吸附 / 抽数 三组挤在同一条 flex 行里，
		   而那条行会换行（flexWrap 默认 wrap）+ 每个滑条 flex:"1 1 120px" ⇒ 窄窗口里「抽数」的
		   label 与滑条会被拆到两行去。现在：这一行 flexWrap: nowrap，label 不折行，
		   滑条定宽（4 档 → 76px 足够 1..4 的刻度手感），读数也 nowrap。 */
		const OUTPAINT_FORM_COUNT_ROW_STYLE = { display: "flex", alignItems: "center", gap: "6px", flexWrap: "nowrap" };
		const OUTPAINT_FORM_COUNT_LABEL_STYLE = { fontSize: "11px", color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap" };
		const OUTPAINT_FORM_COUNT_SLIDER_STYLE = { flex: "0 0 76px", width: "76px", minWidth: "76px", accentColor: "var(--dsw-alias-brand-primary)" };
		/* 0.9.1 需求②-九：四边输入框前面的边标识（左/右/上/下）。顺序 = padsPx 的 wire 顺序，
		   跟读数「L… R… T… B…」和画板节点 49.左/右/上/下 对得上；描边只用既有别名，
		   深浅两套主题都成立（不写死灰）。 */
		const OUTPAINT_FORM_EDGE_TAG_STYLE = {
			fontSize: "11px",
			lineHeight: "18px",
			color: "var(--dsw-alias-label-secondary)",
			border: "1px solid var(--dsw-alias-border-l1)",
			borderRadius: "4px",
			padding: "0 4px",
			background: "transparent",
			whiteSpace: "nowrap",
		};
		/* 0.9.1 需求③：预览表下方的内联画廊。缩略图走既有 assetRawSrcOf（同一条已签票），
		   点开走既有 assetLightbox；这里只有排版与状态样式，全部走别名或中性半透值。 */
		const OUTPAINT_FORM_GALLERY_SECTION_STYLE = { display: "flex", flexDirection: "column", gap: "4px" };
		const OUTPAINT_FORM_GALLERY_HEAD_STYLE = { fontSize: "11px", color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap" };
		const OUTPAINT_FORM_GALLERY_STYLE = { display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "flex-start" };
		const OUTPAINT_FORM_GALLERY_ITEM_STYLE = {
			position: "relative",
			display: "flex",
			flexDirection: "column",
			gap: "2px",
			border: "1px solid var(--dsw-alias-border-l1)",
			borderRadius: "4px",
			padding: "2px",
			background: "transparent",
			cursor: "pointer",
			maxWidth: "116px",
			/* 0.9.1 需求③：这一格是【按得开】的按钮，不是贴了 onClick 的 span —— 键盘 Tab 到、回车也能放大；
			   按钮的默认字体与左对齐要显式跟卡片其余文字一致（浏览器默认会把按钮文字居中并换字体）。 */
			fontFamily: "inherit",
			textAlign: "left",
		};
		/* 0.9.3 t17（真机⑦「没有空占位格」）：pending / failed 格过去只有 maxWidth 没有宽高，
		   里面又没有图 ⇒ 整格塌成一行小字，看不出「这一抽在排队」。给一个跟缩略图同尺寸
		   （108×80，对齐 OUTPAINT_FORM_GALLERY_THUMB_STYLE）的方框，抽号居中写在框里：
		   虚线框 = 还在排队，红框 = 这一抽失败（原因小字与 title 照旧保留）。 */
		const OUTPAINT_FORM_GALLERY_TILE_BOX_STYLE = {
			display: "flex",
			alignItems: "center",
			justifyContent: "center",
			width: "108px",
			height: "80px",
			fontSize: "12px",
			textAlign: "center",
		};
		const OUTPAINT_FORM_GALLERY_THUMB_STYLE = {
			display: "block",
			width: "108px",
			height: "80px",
			objectFit: "contain",
			background: "var(--dsw-alias-bg-layer-1)",
			borderRadius: "2px",
		};
		const OUTPAINT_FORM_GALLERY_NAME_STYLE = {
			display: "block",
			fontSize: "10px",
			color: "var(--dsw-alias-label-secondary)",
			whiteSpace: "nowrap",
			overflow: "hidden",
			textOverflow: "ellipsis",
			maxWidth: "108px",
		};
		const OUTPAINT_FORM_GALLERY_BADGE_STYLE = {
			position: "absolute",
			left: "4px",
			top: "4px",
			fontSize: "10px",
			lineHeight: "16px",
			padding: "0 4px",
			borderRadius: "3px",
			background: "var(--dsw-alias-brand-primary)",
			color: "var(--dsw-alias-label-primary-inverse, #fff)",
		};
		/* 0.9.3 t17 P7（真机①：那块斜纹「不知道是什么」）：图例贴在 frame 层左下角。
		   绝对定位 + pointerEvents:none + zIndex 比斜纹更高 ⇒ 不撑高卡片、不挡手柄与原图块的命中区。
		   只写颜色和半透明，不引入新的 --dsw-alias-* 令牌（那批令牌有套件按用点钉数）。 */
		const OUTPAINT_FORM_LEGEND_STYLE = {
			position: "absolute",
			left: "4px",
			bottom: "4px",
			zIndex: 4,
			fontSize: "10px",
			lineHeight: "14px",
			opacity: 0.8,
			pointerEvents: "none",
			whiteSpace: "nowrap",
			background: "rgba(0,0,0,0.45)",
			padding: "1px 4px",
			borderRadius: "3px",
		};
		/* 0.9.4 #19（用户 2026-12-10 14:25 真机：「不需要旁边那行小字说明」）：那句话【内容没错】，
		   错的是它一直占在画布角上。这里把整句原样搬进 title + aria-label（悬停与读屏仍然说得出斜纹是什么），
		   可见文案换成空串 ⇒ 图例块照旧按条件挂载（真出现斜纹、或手上正在拖时），只是退成纯可访问性挂点。
		   不引入新的偏好开关：backlog 那版「默认关的开关」要多一条卡片偏好读写 + 一个控件，比这贵，
		   而且与 0.9.3 t17 D 的「小字瘦身」方向重复。
		   斜纹矩形本身（data-outpaint-crop-shade，数字出自纯函数 outpaintCropShadesOf）一个字未改：
		   黑影斜纹位置是 t26 裁定「真机通过、不许再动」的三项之一，本卡不许以复查名义碰它。 */
		const OUTPAINT_FORM_LEGEND_NOTE = "斜纹 = 原图整块里超出目标画布、会被裁掉的部分";
		/* 0.9.2 ⑩（真机⑨）：被目标画布裁掉的那几块原图 —— 斜纹阴影，不是不透明灰块。
		   它在原图块之后画、盖在图上，所以「这一条会被向内裁」一眼看得见，同时图本身不缺不少。
		   尺寸由纯函数 outpaintCropShadesOf 给（矩形可钉），不靠 overflow:hidden 去裁。 */
		const OUTPAINT_FORM_CROP_SHADE_STYLE = {
			position: "absolute",
			boxSizing: "border-box",
			border: "1px dashed rgba(255,255,255,0.35)",
			background: "repeating-linear-gradient(45deg, rgba(0,0,0,0.55) 0 6px, rgba(0,0,0,0.15) 6px 12px)",
			pointerEvents: "none",
			zIndex: 3,
		};
		/* 0.9.2 ⑥（真机⑤）：六枚尺寸框手柄的位置 / 光标 / 文案（左·上·右·下·右下角·左上角）。
		   0.9.1 只有右 / 下 / 右下角三枚，拖左边与上边完全没有命中区 —— 用户口径是「只有右和下能拖」。
		   命中区一律 ≥OUTPAINT_FORM_HIT_PX，贴对应那条边；两个角各自压住它那一侧的两条边（corner 压右/下、
		   cornerTL 压左/上），四角互不重叠 ⇒ 同一个点只可能落进一枚手柄。样式仍全透明（不可见灰条）。 */
		const outpaintHandleStyleOf = (frame, edge) => {
			const hit = OUTPAINT_FORM_HIT_PX;
			/* 0.9.11 R3：这一枚以前只认 {width,height}（隐含 left/top=0，因为手柄永远贴 frame 那块），
			   现在收 outpaintHandleAnchorOf 给的【带 left/top 的矩形】：向内裁时那是目标框（stage）在
			   frame 坐标系里的位置。left/top 缺省（旧调用、旧夹具只传 width/height）就按 0 算
			   ⇒ 外扩那一族的落点逐字节不变。 */
			const ox = Number.isFinite(Number(frame && frame.left)) ? Math.round(Number(frame.left)) : 0;
			const oy = Number.isFinite(Number(frame && frame.top)) ? Math.round(Number(frame.top)) : 0;
			if (edge === "left" || edge === "cornerTL") {
				return {
					left: `${ox}px`,
					top: `${oy}px`,
					width: `${hit}px`,
					height: edge === "left" ? `${frame.height}px` : `${hit}px`,
				};
			}
			if (edge === "top") {
				return { left: `${ox + hit}px`, top: `${oy}px`, width: `${Math.max(0, frame.width - hit * 2)}px`, height: `${hit}px` };
			}
			if (edge === "bottom") {
				return { left: `${ox + hit}px`, top: `${oy + frame.height - hit}px`, width: `${Math.max(0, frame.width - hit * 2)}px`, height: `${hit}px` };
			}
			if (edge === "right") {
				return { left: `${ox + frame.width - hit}px`, top: `${oy + hit}px`, width: `${hit}px`, height: `${Math.max(0, frame.height - hit * 2)}px` };
			}
			// corner = 右下角（两轴一起改），最后画 ⇒ 压在右边与下边两条命中区之上，和 0.9.1 一样。
			return { left: `${ox + frame.width - hit}px`, top: `${oy + frame.height - hit}px`, width: `${hit}px`, height: `${hit}px` };
		};
		const outpaintHandleCursorOf = (edge) => {
			if (edge === "corner") return "nwse-resize";
			if (edge === "cornerTL") return "nesw-resize";
			return edge === "left" || edge === "right" ? "ew-resize" : "ns-resize";
		};
		const outpaintHandleLabelOf = (edge) => {
			if (edge === "left") return "拖尺寸框左侧命中区 = 改目标宽度（左边距跟着走，右边钉住）";
			if (edge === "top") return "拖尺寸框上侧命中区 = 改目标高度（上边距跟着走，下边钉住）";
			if (edge === "right") return "拖目标框右侧命中区 = 改目标宽度";
			if (edge === "bottom") return "拖目标框下侧命中区 = 改目标高度";
			if (edge === "cornerTL") return "拖目标框左上角命中区 = 同时改目标宽高（新目标比例）";
			return "拖目标框右下角命中区 = 同时改目标宽高（新目标比例）";
		};
		const outpaintHandleTitleOf = (edge) => {
			if (edge === "left") return "拖尺寸框左边（改目标宽：这一条边距跟着变，对侧钉住）";
			if (edge === "top") return "拖尺寸框上边（改目标高：这一条边距跟着变，对侧钉住）";
			if (edge === "right") return "拖尺寸框（改目标宽）";
			if (edge === "bottom") return "拖尺寸框（改目标高）";
			if (edge === "cornerTL") return "拖尺寸框左上角（同时改目标宽高 → 新目标比例）";
			return "拖尺寸框（同时改目标宽高 → 新目标比例）";
		};
		/* 取回失败 / 加载失败：不能渲染成破图，也不能什么都不说（recon §8.2 :305 那条同源要求）。 */
		const OUTPAINT_FORM_GALLERY_BROKEN_STYLE = {
			display: "flex",
			alignItems: "center",
			justifyContent: "center",
			width: "108px",
			height: "80px",
			boxSizing: "border-box",
			fontSize: "10px",
			color: "var(--dsw-alias-label-secondary)",
			border: "1px dashed var(--dsw-alias-border-l1)",
			borderRadius: "2px",
			background: "transparent",
		};
		/* 0.9.1 需求②-二：这一层壳只剩排版（纵向排 + 间距）。0.9.0 它自带浅底 + 虚线边，
		   浅色主题下就是一块白 —— 预览区改成深灰网格画布后，底色与边框都由画布自己给
		   （OUTPAINT_FORM_CANVAS_STYLE），壳再刷一层白就把「不再白底」抵消掉，所以这里刻意不写 background / border。 */
		const OUTPAINT_FORM_PREVIEW_STYLE = { display: "flex", flexDirection: "column", gap: "6px" };

		/* F7 → 0.9.1 需求②-二：预览区改成「深灰网格画布」。
		   0.9.0 这里画的是三层：灰底画板（服务端 PAD_COLOR 的补色区）+ 原图框 + 目标框；灰层与内框是兄弟节点，
		   所以灰层的 opacity 不会把原图一起淡掉 —— 那套层级语义在 0.9.1 仍然成立，只是外面多了一层画布视口
		   （canvas → view-layer → frame/ghost/stage/source，见上面那段层序注释）。
		   画布视口 = 固定高 + overflow:hidden 的「窗口」，里面按 zoom 放大的内容靠 transform 平移；
		   网格走 backgroundImage（outpaintGridBackgroundOf），底色是 OUTPAINT_FORM_CANVAS_BG 的恒定深灰
		   ⇒ 浅色主题下不再是白底，深色主题也不刺眼。灰底那一层仍然吃 board.padColor（服务端补色才是真相）。 */
		const OUTPAINT_FORM_STAGE_STYLE = { position: "relative", flex: "0 0 auto", borderRadius: "4px", boxSizing: "border-box" };
		const OUTPAINT_FORM_CANVAS_STYLE = {
			position: "relative",
			flex: "0 0 auto",
			width: "100%",
			height: `${OUTPAINT_FORM_VIEWPORT_H}px`,
			overflow: "hidden",
			borderRadius: "6px",
			border: "1px solid var(--dsw-alias-border-l1)",
			background: OUTPAINT_FORM_CANVAS_BG,
			/* 画布里的文字（原图读不进来时那句「原图」占位）必须在恒定深灰上可读，两套主题都一样 ⇒ 直接用半透明白，
			   不借用主题的 label 别名（浅色主题的深灰字压在深灰画布上就是读不出）。 */
			color: "rgba(255,255,255,0.85)",
			cursor: "grab",
			touchAction: "none",
			boxSizing: "border-box",
		};
		/* 视角层：left/top:50% 加 translate(-50% + pan) ⇒ 内容比视口小时天然居中（「复位视角」因此不需要实测视口宽），
		   内容比视口大时 pan 的钳位由 outpaintPanClampOf 保证整块永远拖不出视野。transform 只挪这一层，
		   层内每一个数字都还是同一份 vg（outpaintViewGeomOf）给的模型像素，几何仍然只有 outpaintPreviewOf 一份。 */
		const OUTPAINT_FORM_VIEW_LAYER_STYLE = {
			position: "absolute",
			left: "50%",
			top: "50%",
			boxSizing: "border-box",
			touchAction: "none",
		};
		const OUTPAINT_FORM_SOURCE_BOX_STYLE = {
			position: "absolute",
			/* 需求②-三/四：不再垫一块浅色底（浅色主题下那就是一张白纸扣在深灰画布上），块内换成真原图；
			   描边改用半透明白，恒定深灰画布上两套主题都读得出来。 */
			border: "1px solid rgba(255,255,255,0.35)",
			background: "transparent",
			borderRadius: "3px",
			boxSizing: "border-box",
		};
		const OUTPAINT_FORM_PREVIEW_ROW_STYLE = { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" };
		const OUTPAINT_FORM_KIT_STYLE = { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", fontSize: "12px" };

		/* ===== t5 + 0.9.1：可拖拽预览的层序 ==============================
		   视口两层（0.9.1 需求②-二）：canvas = 深灰网格画布（OUTPAINT_FORM_CANVAS_STYLE，固定高 + overflow:hidden
		   就是那块「窗口」，网格 backgroundImage 的格距随 zoom 变），里面套 view = 视角层
		   （OUTPAINT_FORM_VIEW_LAYER_STYLE：left/top:50% + translate(-50% + pan)，拖空白平移、放大缩小只改 zoom）。
		   下面四层都画在视角层里，每一个数字都出自同一份 outpaintViewGeomOf(geom, zoom)，几何仍然只有
		   outpaintPreviewOf 一份；视角三值不进 draft ⇒ 不进提交 body。
		   层序（从底到顶）：
		   1) frame  = stage ∪ source 的外接框（outpaintFrameGeomOf.frame）：向内裁 / 溢出要有地方画，
		      所以画布框不再等于可视框；虚线边 = 目标画布之外的部分。
		   2) ghost  = **整块**原图矩形，画在 stage 底下、不透明度 OUTPAINT_FORM_GHOST_OPACITY（≤0.5）：
		      它在 stage 之外的部分就是「被裁掉 / 溢出」的那部分，看得见但不参与最终像素。
		      （t5 验收 5 二选一里我选的是**半透明 ghost + stage overflow:hidden 裁切**，不是 CSS mask：
		      mask 要算 mask-image 的偏移串，跨内核改口径时容易和几何算式脱节。）
		   3) stage  = 目标画布（灰底 = 服务端 PAD_COLOR，**不透明**，这样 ghost 不会从底下透上来），
		      overflow:hidden 把原图块真裁掉。
		   4) source = 缩放后的原图块（落在 stage 内，负边距时它的左/上为负 = 已经被 stage 裁了一截）。
		   手柄层：右下角一个等比缩放手柄（≥16px 命中区）+ 右边/下边/右下角三个尺寸框手柄；
		   尺寸框那三条 0.9.1 起【不可见】（需求②-五），只剩命中区 + cursor + aria-label。
		   所有 CSS 都写在 style: 对象里（tests/verify-no-bare-style-props.mjs 不许 bare style props）。 */
		const OUTPAINT_FORM_FRAME_STYLE = { position: "relative", flex: "0 0 auto", boxSizing: "border-box", touchAction: "none" };
		const OUTPAINT_FORM_GHOST_STYLE = {
			position: "absolute",
			boxSizing: "border-box",
			/* 0.9.1 需求②-三：ghost 层现在里面是真原图（同一个 sourceUrl，见 outpaintSourceGhostPropsOf），
			   所以这块不再垫浅色底；描边换半透明白虚线，深灰画布上两套主题都在。
			   整块的淡出仍由外层那个 OUTPAINT_FORM_GHOST_OPACITY 统一压，图片自己不另设透明度。 */
			border: "1px dashed rgba(255,255,255,0.45)",
			borderRadius: "3px",
			background: "transparent",
			touchAction: "none",
		};
		/* 0.9.1 需求②-五：尺寸框的三条交互覆盖层不可见。0.9.0 这里是右边 / 下边两条 rgba(127,127,127,0.22)
		   的半透明灰条（原图上再压一块 0.55 的方块），用户要的是「DOM 里没有可见灰条」：
		   背景与描边都改成 transparent，命中区原样保留（各边 ≥OUTPAINT_FORM_HIT_PX，cursor 给 ew / ns / nwse-resize，
		   再加 aria-label 写明这一条拖的是什么），只有真在拖的那一条临时描一圈亮边 —— 那是反馈，不是常驻灰条。
		   本文件的新钉：这个样式常量里既没有 rgba(127,127,127 也没有 var(--dsw-alias-bg-layer。 */
		const OUTPAINT_FORM_HANDLE_STYLE = {
			position: "absolute",
			boxSizing: "border-box",
			border: "1px solid transparent",
			borderRadius: "3px",
			background: "transparent",
			cursor: "move",
			touchAction: "none",
		};
		/* 0.9.1 需求②-五（t6 F-01）：右下角这枚 scale 命中区与尺寸框那三条手柄【同一口径】—— 静态样式里
		   背景与描边都是 transparent，只有真在拖它的时候渲染处临时给一圈亮边（反馈，不是常驻方块）。
		   0.9.0 起它一直是半透明白底方块，用户那句「右侧/底侧的半透明交互覆盖层不要」字面就盖在右/下交界处，
		   所以「保留可见」不是能默认替用户做的决定；改成隐形也不损失②-二要的拖拽语义：
		   命中区（OUTPAINT_FORM_HIT_PX）、cursor: nwse-resize、aria-label 三样都在，与三条手柄完全同款。 */
		const OUTPAINT_FORM_SCALE_HANDLE_STYLE = {
			position: "absolute",
			boxSizing: "border-box",
			border: "1px solid transparent",
			borderRadius: "3px",
			background: "transparent",
			cursor: "nwse-resize",
			touchAction: "none",
		};
		const OUTPAINT_FORM_DRAG_STYLE = { fontSize: "11px", opacity: 0.8 };
		/* 说明行（preview 旗标 :10596 这类「给用户的解释句」）的公共排版：与 OUTPAINT_FORM_LABEL_STYLE 同族的
		   secondary 文本，字号/不透明度沿用上面 DRAG_STYLE 那一档，lineHeight 让这一长句折行时不挤。
		   color 在这里也留一份，且与调用点 :10596 覆盖的值是同一字面量 ⇒ 单独 spread 它也是一条完整可读的说明行，
		   不会引入 undefined、也不会被覆盖成别的观感。
		   刻意不写 position / display / padding / background：这一行是卡片 flex 列（OUTPAINT_FORM_CARD_STYLE）的
		   普通块级子节点，跳出文档流或加内衬会让它跟 2x4 控件表错位。 */
		const OUTPAINT_FORM_NOTE_STYLE = {
			color: "var(--dsw-alias-label-secondary)",
			fontSize: "11px",
			lineHeight: 1.5,
			fontWeight: 400,
			opacity: 0.8,
		};

		/* 一行「档位 radio（行标签格本身） + 控件」；2 列 × 4 行就是需求里的 2x4 控件表。
		   F6：label 传进来的是节点（modeRadio 的结果）而不是纯文本——四档的选择器就是这一行的标签，
		   表头不再另占一排按钮。选中态由 aria-pressed 表达，样式只是它的显示。 */
		const outpaintFormRow = (label, controls, key) =>
			h("div", { key, style: { display: "flex", alignItems: "flex-start", gap: "8px" } }, label, h("div", { style: OUTPAINT_FORM_CELL_STYLE }, controls));

		/* ==== 0.9.3 ③（真机③）：预览表的「参数记忆」====================================
		   真机③：切出会话再回来（卡片 unmount→remount），四边 / 比例 / 目标比例 / 分辨率 / 原图大小 /
		   吸附 / 抽数、视角和内联画廊全没了。T1 §3 实测：0.9.2 的扩图卡在 window.localStorage 里
		   【一个键都没有】（E6b/E6c），所以这不是「恢复逻辑有 bug」，是从没存过。
		   这里按【会话 + 工具调用】存一份快照：comfyui.outpaint.card.<sessionId>.<callId>，
		   镜像三条既有做法（ASSET_PREFS_KEY :5001、TTS_COUNT_KEY :9030、readTtsResult(callId) :9061
		   的 LRU keep 8）：版本戳 + LRU + 解析失败回初始。只存参数、视角与轮次【元数据】：
		   图片字节不落盘（产物本来就在盘上，画廊按绝对路径再取一次，不落第二份）。
		   硬边界：认不出这张卡是谁（缺 sessionId 或缺 callId）就【既不存也不读】——
		   「不同预览表互不串参数」比「能记住」更硬，宁可什么都不记，也不让两张卡共用一份记忆。 */
		const OUTPAINT_CARD_PREFS_PREFIX = "comfyui.outpaint.card.";
		const OUTPAINT_CARD_PREFS_VERSION = "1";
		const OUTPAINT_CARD_PREFS_KEEP = 8;
		/* t6 复审 F-a（docs/0.9.3-t3-client-plan.md:82 早裁了，初版没落实）：draft / 视角这两个【连续量】
		   的落盘走防抖 —— ② 的原图块拖、⑧ 的拖角、平移都是每 rAF 帧改 state，不防抖就等于一次拖动写上百次
		   localStorage（每次还要 prune 扫一遍全部键）。定时器在 React 提交之后起算（effect 里 setTimeout），
		   所以「最后一次改动后 300ms 写」= 键入 / 拖动停下来就把这一档写全。
		   轮次结构（roundsState）与提交 / 回执 / 失败、复位、pointerup、beforeunload / pagehide 一律【立写】，
		   不等这 300ms —— 那些是离散事件，写晚了就真的丢。 */
		const OUTPAINT_CARD_PREFS_DEBOUNCE_MS = 300;
		/* 队长裁定 2：卡内画廊保留最近 5 轮、每轮最多 16 格（16 = 会话流那个 PLACEHOLDER_MAX，同一个数）。 */
		const OUTPAINT_CARD_ROUND_LIMIT = 5;
		/* 每轮格子数上限：与【会话流那份】占位上限同一个数（client/index.js:133 的 PLACEHOLDER_MAX = 16），
		   但这里不能直接引用那个常量 —— 离线夹具（verify-outpaint-card-render / verify-outpaint-form-gallery）
		   是把扩图卡这一段单独切出来求值的，文件顶部那一组常量不在切片里，直接写 PLACEHOLDER_MAX 会
		   ReferenceError（subscribeLive 同理，所以卡里那处订阅用 typeof 守卫）。
		   写死 16 + 钉在注释里：两侧要漂就在 tests/verify-0.9.3-client.mjs 的 §T 红。 */
		const OUTPAINT_CARD_TILE_LIMIT = 16;
		const outpaintCardPrefKeyOf = (sessionId, callId) => {
			const sid = typeof sessionId === "string" ? sessionId.trim() : "";
			const cid = typeof callId === "string" ? callId.trim() : "";
			if (sid === "" || cid === "") return "";
			return `${OUTPAINT_CARD_PREFS_PREFIX}${sid}.${cid}`;
		};
		const outpaintCardPrefKeysOf = (storage) => {
			const keys = [];
			if (!storage) return keys;
			try {
				for (let i = 0; i < storage.length; i += 1) {
					const key = storage.key(i);
					if (typeof key === "string" && key.startsWith(OUTPAINT_CARD_PREFS_PREFIX)) keys.push(key);
				}
			} catch {
				return keys;
			}
			return keys;
		};
		const outpaintCardPrefsReadOf = (storage, key) => {
			if (!storage || key === "") return null;
			try {
				const raw = storage.getItem(key);
				if (typeof raw !== "string" || raw === "") return null;
				const parsed = JSON.parse(raw);
				return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
			} catch {
				// 坏 JSON / 上个版本留下的怪形状：当没有这份记忆，绝不把脏对象往下传。
				return null;
			}
		};
		/* LRU：按快照自己的 savedAt 淘汰最旧的（keep 默认 8，照 readTtsResult 那套）。
		   这一张卡刚写的那条 savedAt 最新 ⇒ 不会被自己挤掉。 */
		const outpaintCardPrefsPruneOf = (storage, keep = OUTPAINT_CARD_PREFS_KEEP) => {
			if (!storage) return 0;
			const keys = outpaintCardPrefKeysOf(storage);
			if (keys.length <= keep) return keys.length;
			const stamped = keys.map((key) => {
				const snap = outpaintCardPrefsReadOf(storage, key);
				return { key, at: snap ? outpaintNumOf(snap.savedAt, 0) : 0 };
			});
			stamped.sort((a, b) => a.at - b.at);
			for (let i = 0; i < stamped.length - keep; i += 1) {
				try {
					storage.removeItem(stamped[i].key);
				} catch {
					// 删不掉也不能把写入路径打断。
				}
			}
			return keep;
		};
		const outpaintCardPrefsWriteOf = (storage, key, snapshot, keep = OUTPAINT_CARD_PREFS_KEEP) => {
			if (!storage || key === "" || !snapshot) return false;
			try {
				storage.setItem(key, JSON.stringify(snapshot));
				outpaintCardPrefsPruneOf(storage, keep);
				return true;
			} catch {
				// 配额满 / 隐私模式：记忆是锦上添花，绝不让这张卡崩掉（崩了才是真机③ 的加重版）。
				return false;
			}
		};
		/* 「复位」按钮清的就是这一条：记忆没了，下次开卡回到 args + 初始常量。 */
		const outpaintCardPrefsClearOf = (storage, key) => {
			if (!storage || key === "") return false;
			try {
				storage.removeItem(key);
				return true;
			} catch {
				return false;
			}
		};
		/* 快照读回来先【消毒】：认不出的字段回各自的初始值，绝不把脏数喂进几何换算。
		   版本戳不符 ⇒ 整份丢掉（升级后不背旧账），卡片退回初始常量而不是白屏。 */
		const outpaintCardDraftRestoreOf = (raw) => {
			const src = raw && typeof raw === "object" ? raw : null;
			if (!src) return null;
			const pads = {};
			const ratios = {};
			for (const edge of OUTPAINT_FORM_EDGE_KEYS) {
				pads[edge] = outpaintPadIntOf(src.pads ? src.pads[edge] : 0);
				const ratioRaw = src.ratios ? src.ratios[edge] : null;
				ratios[edge] = ratioRaw === null || ratioRaw === undefined || String(ratioRaw).trim() === ""
					? null
					: Math.max(-OUTPAINT_FORM_RATIO_EXPAND_MAX, Math.min(OUTPAINT_FORM_RATIO_EXPAND_MAX, outpaintNumOf(ratioRaw, 0)));
			}
			return {
				// t6 复审 F-b：只认三档（旧快照里的 "ratio" 回落 pixels，见 OUTPAINT_FORM_RESTORE_MODES 那段注释）。
				mode: Object.prototype.hasOwnProperty.call(OUTPAINT_FORM_RESTORE_MODES, src.mode) ? src.mode : "pixels",
				pads,
				ratios,
				ratio: typeof src.ratio === "string" && outpaintRatioAspectOf(src.ratio) ? src.ratio : "9:16",
				mp: outpaintClampOf(src.mp, OUTPAINT_FORM_MP_MIN, OUTPAINT_FORM_MP_MAX, 1),
				width: src.width === null || src.width === undefined || String(src.width).trim() === "" ? null : outpaintResIntOf(src.width),
				height: src.height === null || src.height === undefined || String(src.height).trim() === "" ? null : outpaintResIntOf(src.height),
				scale: outpaintClampOf(src.scale, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, 1),
				snap: Math.round(outpaintClampOf(src.snap, OUTPAINT_FORM_SNAP_MIN, OUTPAINT_FORM_SNAP_MAX, OUTPAINT_FORM_SNAP_DEFAULT)),
				count: Math.round(outpaintClampOf(src.count, OUTPAINT_FORM_COUNT_MIN, OUTPAINT_FORM_COUNT_MAX, 1)),
				prompt: typeof src.prompt === "string" ? src.prompt : "",
			};
		};
		const outpaintCardViewRestoreOf = (raw) => {
			const src = raw && typeof raw === "object" ? raw : {};
			return {
				zoom: Math.max(0.05, Math.min(8, outpaintNumOf(src.zoom, 1))),
				panX: Math.max(-20000, Math.min(20000, outpaintNumOf(src.panX, 0))),
				panY: Math.max(-20000, Math.min(20000, outpaintNumOf(src.panY, 0))),
				fitLock: Math.max(0, Math.min(64, outpaintNumOf(src.fitLock, 0))),
			};
		};
		/* 轮次快照里只有元数据：每格的文件路径 + 成没成 + 服务端那句 error。
		   路径读回来照原样（在不在盘上由 <img> 的 onError 说真话），坏行丢掉不影响整轮。 */
		const outpaintCardRoundSlotRestoreOf = (raw) => {
			const src = raw && typeof raw === "object" ? raw : {};
			const slot = Math.round(outpaintNumOf(src.slot, 0));
			if (slot < 1 || slot > OUTPAINT_CARD_TILE_LIMIT) return null;
			return {
				slot,
				/* 0.9.3 ⑤⑦：一格存的是【那一抽的整批文件】（主图 + 它自己的 debug 步骤图），
				   不再是单张 —— 服务端 slots 行的 files 就是这个形状（t2 buildOutpaintSlots），
				   0.9.1 那份「步骤图也进画廊、带徽标、不重排」的读数因此一格不丢。 */
				files: (Array.isArray(src.files) ? src.files : []).filter((file) => typeof file === "string" && file !== "").slice(0, OUTPAINT_FORM_GALLERY_MAX),
				ok: src.ok === true || src.ok === false ? src.ok : null,
				error: typeof src.error === "string" ? src.error : "",
			};
		};
		const outpaintCardRoundRestoreOf = (raw) => {
			const src = raw && typeof raw === "object" ? raw : null;
			if (!src) return null;
			const slots = (Array.isArray(src.slots) ? src.slots : [])
				.map(outpaintCardRoundSlotRestoreOf)
				.filter((slot) => slot !== null)
				.slice(0, OUTPAINT_CARD_TILE_LIMIT);
			return {
				cardRun: typeof src.cardRun === "string" && OUTPAINT_CARD_RUN_PATTERN.test(src.cardRun) ? src.cardRun : "",
				seq: Math.round(outpaintNumOf(src.seq, 0)),
				params: typeof src.params === "string" ? src.params : "",
				total: Math.max(1, Math.min(OUTPAINT_CARD_TILE_LIMIT, Math.round(outpaintNumOf(src.total, slots.length || 1)))),
				closed: src.closed === true,
				error: typeof src.error === "string" ? src.error : "",
				slots,
			};
		};
		const outpaintCardRoundsRestoreOf = (raw) => {
			const src = raw && typeof raw === "object" ? raw : {};
			const parsed = (Array.isArray(src.rounds) ? src.rounds : [])
				.map(outpaintCardRoundRestoreOf)
				.filter((round) => round !== null);
			/* 0.9.3 t17（真机截图里那七行「第 1 轮」）：盘上那份快照本身就可能带重复行 ——
			   同一张卡被宿主重挂过、两边各写一次自己的 rounds。读回时先按 cardRun 去重
			   （同一个 cardRun 只留【填得更满】的那一行），再排序、再截最近 5 轮。
			   去重【不】计入 folded，见下面 t21 F-4 那段。 */
			const byRun = new Map();
			for (const round of parsed) {
				const key = round.cardRun === "" ? `seq:${round.seq}` : round.cardRun;
				const prev = byRun.get(key);
				if (!prev || outpaintRoundFilledOf(prev) <= outpaintRoundFilledOf(round)) byRun.set(key, round);
			}
			const unique = [...byRun.values()];
			unique.sort((a, b) => a.seq - b.seq);
			const kept = unique.slice(-OUTPAINT_CARD_ROUND_LIMIT);
			/* 0.9.3 t21 F-4（t19 复审点名的用户可见错文案）：折叠账【只记真的被截掉的轮】。
			   去重掉的那些是【同一轮的重复行】（宿主把同一张卡重挂过、两边各写一次自己的 rounds），
			   不是「更早的历史被折进计数」——旧写法把 deduped 也加进 folded，于是真机上会出现
			   「屏上只有 1 轮、首行却写另有 6 轮已折叠」这种对不上的话。
			   这条账与 outpaintRoundAppendOf(:11282) / outpaintRoundMergeOf(:11308) 是同一条口径：
			   只有 while 里 shift 掉最早那一轮才 +1；按 cardRun 认出来的重复行既不追加也不计数。 */
			return {
				rounds: kept,
				folded: Math.max(0, Math.round(outpaintNumOf(src.folded, 0))) + (unique.length - kept.length),
			};
		};
		const outpaintCardSnapshotOf = (draft, view, roundsState, at = Date.now(), reposition) => {
			const snap = {
				v: OUTPAINT_CARD_PREFS_VERSION,
				savedAt: at,
				draft: outpaintCardDraftRestoreOf(draft),
				/* fitLock 在卡里是【数字】（首屏定下的 fit，0 = 没锁），写快照就按数字写 ——
				   之前这里写的是 `=== true` 的布尔，读回来 outpaintNumOf 认不出 ⇒ 锁永远回不来。 */
				view: { zoom: view.zoom, panX: view.panX, panY: view.panY, fitLock: outpaintNumOf(view.fitLock, 0) },
				rounds: { rounds: (roundsState.rounds || []).map((round) => ({ ...round })), folded: outpaintNumOf(roundsState.folded, 0) },
			};
			/* 0.9.11 R3（挪裁框开关）：只有【打开】才写这一个键 —— 关着是默认值，旧快照（0.9.3–0.9.10
			   写下的那批）里没有这个键，读回来按「关闭」处理，于是【不升版本号、不迁移、不重写】旧条目
			   （0.9.3 ③ 那条「记忆不能变成关不掉的粘性」也照旧：复位走的是删键 + 立写初始快照）。 */
			if (reposition === true) snap.reposition = true;
			return snap;
		};
		const outpaintCardRestoreOf = (snapshot) => {
			if (!snapshot || snapshot.v !== OUTPAINT_CARD_PREFS_VERSION) return null;
			const draft = outpaintCardDraftRestoreOf(snapshot.draft);
			if (!draft) return null;
			/* 0.9.11 R3：读回那个键；缺键 ⇒ false（旧快照原样可用）。 */
			return { draft, view: outpaintCardViewRestoreOf(snapshot.view), rounds: outpaintCardRoundsRestoreOf(snapshot.rounds), reposition: snapshot.reposition === true };
		};
		/* 0.9.11 retest 复测③（拖拽那一半）：卡片级【默认值】的判口，与上面那枚恢复函数分开——
		   恢复函数说的还是【快照里写了什么】（缺键 ⇒ false，0.9.11 R3 的钉一字不动），
		   这一枚说的是【这张卡没被用户动过开关时该按哪一态】：
		   · 快照里显式写着 false ⇒ false（留给以后真要把关闭态存下来的写法，今天写不出来，见实现报告）；
		   · 其余一律 true ⇒ 用户复测③ 的原话「选中目标宽高比后仍无法拖拽原图主体，只能拖原图右下角」
		     就是 0.9.11 R3 把「挪裁框」默认关着造成的：按住原图块在 targetRatio / resolution 两档退回
		     「平移视角」，看起来像「那块拖不动」。默认打开 ⇒ 按住原图块 = 把裁框在原图里挪
		     （每一轴两条边距之和守恒 ⇒ 目标画布一个像素不变），第一拖把那一行切到「固定像素」并明说；
		   · 纯函数级的「不跨档」钉（outpaintBodyDragOf 第六个参数不是字面 true ⇒ null，
		     tests/outpaint_form_fixture_test.cjs:1088（ratios 族）与 :1091-1092（targetRatio 族：第六个参数不传 ⇒ null）、
		     tests/verify-0.9.3-client.mjs:1488、tests/verify-0.9.11-rework.mjs §5b:366、tests/verify-0.9.11-retest.mjs §C4）
		     因此全部原样成立。旧注释误指 verify-0.9.3-client.mjs:1476（那一行现在是别的东西），t5 F4 已改正一处、
		     这一处是同类残留，t7 F8 一并改正。 */
		const outpaintBodyRepositionDefaultOf = (snapshot) => !(snapshot && typeof snapshot === "object" && snapshot.reposition === false);

		/* ==== 0.9.3 ⑤/⑦（真机⑤⑦）：卡内多轮次画廊 ======================================
		   真机⑤：第二次重抽把第一次那排图顶掉了（0.9.2 只有一个 gallery slot，setGallery 每次整体替换）。
		   真机⑦：抽 N 张时卡上只有最后一张，跑完才出现，中途看不到。
		   口径（队长裁定 1/2/3）：
		   · 每次 submit 自造一个 cardRun（^[A-Za-z0-9_-]{8,64}$），它是【唯一】的轮次认领键 ——
		     bus 上卡片作业没有 callId/turnId（走 formExec），拿 callId 当轮次键会把两张卡并成一轮
		     （t2 的 F-B11/B12），所以这里绝不用 callId；
		   · 一轮 = 一个 cardRun + 最多 16 格，格子号 = 服务端 attempt.index = 回执 slots 的 slot
		     （t2 buildOutpaintSlots 注释钉死：三个号同源，失败的抽也占一行 ok:false）；
		   · 只在卡内显示，不给卡片 run 盖 turnId ⇒ 宿主回合尾画廊看不见这批，不会重复显示；
		   · 上限 5 轮，超出的【最早的轮】折叠成一个计数（用户看得见「另有 N 轮已折叠」），
		     而不是静默删掉，也不无界增长（内存保护）。 */
		const outpaintRoundTitleOf = (seq) => `第 ${seq} 轮`;
		/* 一行参数摘要（轮次标题下那行）：只用会被记住的 draft，改提示词重抽时看得出来是哪一轮。 */
		const outpaintRoundParamsOf = (draftValue, previewValue) => {
			const bits = [OUTPAINT_FORM_MODE_LABELS[draftValue.mode] ?? draftValue.mode];
			if (draftValue.mode === "pixels") bits.push(`四边 L${draftValue.pads.left} R${draftValue.pads.right} T${draftValue.pads.top} B${draftValue.pads.bottom}`);
			else if (draftValue.mode === "targetRatio") bits.push(`比例 ${draftValue.ratio} · ${draftValue.mp}MP`);
			else if (draftValue.mode === "resolution") bits.push(`目标 ${draftValue.width ?? "联动"}×${draftValue.height ?? "联动"}`);
			if (outpaintNumOf(draftValue.scale, 1) !== 1) bits.push(`原图 ${Math.round(draftValue.scale * 100) / 100}×`);
			bits.push(`吸附 ${draftValue.snap}px`);
			bits.push(`抽 ${draftValue.count} 张`);
			if (previewValue && previewValue.canvas) bits.push(`画布 ${previewValue.canvas.width}×${previewValue.canvas.height}`);
			const prompt = typeof draftValue.prompt === "string" ? draftValue.prompt.trim() : "";
			if (prompt !== "") bits.push(`提示词「${prompt.length > 24 ? `${prompt.slice(0, 24)}…` : prompt}」`);
			return bits.join(" · ");
		};
		const outpaintRoundSlotsOf = (total) => {
			const n = Math.max(1, Math.min(OUTPAINT_CARD_TILE_LIMIT, Math.round(outpaintNumOf(total, 1))));
			const slots = [];
			for (let i = 0; i < n; i += 1) slots.push({ slot: i + 1, files: [], ok: null, error: "" });
			return slots;
		};
		const outpaintRoundOf = (cardRun, seq, params, total) => ({
			cardRun,
			seq,
			params,
			total: Math.max(1, Math.min(OUTPAINT_CARD_TILE_LIMIT, Math.round(outpaintNumOf(total, 1)))),
			slots: outpaintRoundSlotsOf(total),
			closed: false,
			error: "",
		});
		/* 0.9.3 t17（真机：截图里七行「第 1 轮」）：追加一轮不再无脑 push，三条不变量：
		   ① 同一个 cardRun 只占一行 —— 命中就【原位替换】（宿主中途把同一张卡重挂一次、
		     或同一轮的回执/live 再来一遍，都不该多出一行）；
		   ② seq 单调 —— 传入的 seq 不能低于「已知最大 seq + 1」。旧写法用内存里的
		     roundSeqRef+1，宿主重挂后归零 ⇒ 七行都叫「第 1 轮」（t1 截图）；
		   ③ 上限仍旧只折【最早的】轮，折叠计数可见。 */
		const outpaintRoundSeqSeedOf = (state) => {
			let max = 0;
			for (const round of (Array.isArray(state && state.rounds) ? state.rounds : [])) {
				const seq = Math.round(outpaintNumOf(round && round.seq, 0));
				if (seq > max) max = seq;
			}
			return max;
		};
		const outpaintRoundAppendOf = (state, round, limit = OUTPAINT_CARD_ROUND_LIMIT) => {
			const rounds = [...(Array.isArray(state.rounds) ? state.rounds : [])];
			let folded = Math.max(0, Math.round(outpaintNumOf(state.folded, 0)));
			const at = round && round.cardRun ? rounds.findIndex((one) => one && one.cardRun === round.cardRun) : -1;
			if (at >= 0) {
				// 同一轮再来一次：原位替换，不追加、不折行、seq 取两者较大（快照那份可能更新）。
				const prev = rounds[at];
				rounds[at] = { ...round, seq: Math.max(Math.round(outpaintNumOf(round.seq, 0)), Math.round(outpaintNumOf(prev && prev.seq, 0))) };
			} else {
				rounds.push({ ...round, seq: Math.max(Math.round(outpaintNumOf(round && round.seq, 1)), outpaintRoundSeqSeedOf(state) + 1) });
			}
			while (rounds.length > limit) {
				rounds.shift();
				folded += 1;
			}
			return { rounds, folded };
		};
		/* 0.9.3 t17：把「内存里这一份」与「盘上快照那一份」按 cardRun 取并集。
		   场景：宿主把同一张卡重挂（或同一份 props 挂了两份实例）时，两边各自往轮次里追加，
		   谁也不认谁 ⇒ 截图里那种「七行第 1 轮」。提交前先把盘上那份并进来，
		   同一 cardRun 以【格子填得更满】的那份为准（比较已填格数），seq 排序、超上限折最早的。
		   注意这不是「跨实例共享状态」——假 React 夹具一个 harness 只有一个实例，
		   那条机制没法在这里验证；真正的重复挂载属于宿主行为，卡片改成【同一 cardRun 只会有一行】
		   就把症状钉死了（acceptance ③ 的另一分支）。 */
		const outpaintRoundMergeOf = (a, b, limit = OUTPAINT_CARD_ROUND_LIMIT) => {
			const listA = Array.isArray(a && a.rounds) ? a.rounds : [];
			const listB = Array.isArray(b && b.rounds) ? b.rounds : [];
			const byRun = new Map();
			let folded = Math.max(0, Math.round(outpaintNumOf(a && a.folded, 0))) + Math.max(0, Math.round(outpaintNumOf(b && b.folded, 0)));
			for (const round of [...listA, ...listB]) {
				if (!round) continue;
				const key = typeof round.cardRun === "string" && round.cardRun !== "" ? round.cardRun : `seq:${Math.round(outpaintNumOf(round.seq, 0))}`;
				const prev = byRun.get(key);
				if (!prev) byRun.set(key, round);
				else byRun.set(key, outpaintRoundFilledOf(prev) <= outpaintRoundFilledOf(round) ? round : prev);
			}
			const rounds = [...byRun.values()].sort((x, y) => Math.round(outpaintNumOf(x.seq, 0)) - Math.round(outpaintNumOf(y.seq, 0)));
			while (rounds.length > limit) {
				rounds.shift();
				folded += 1;
			}
			return { rounds, folded };
		};
		/* 0.9.3 t17：最新且【未闭合】的那一轮 = 重挂载后要把 cardRunRef 认回来的那一轮
		   （认回来，逐张 live 才能继续往原来那一排的空格里填，而不是永远 pending）。 */
		const outpaintRoundOpenOf = (state) => {
			const list = Array.isArray(state && state.rounds) ? state.rounds : [];
			let open = null;
			for (const round of list) {
				if (!round || round.closed === true) continue;
				if (!open || Math.round(outpaintNumOf(round.seq, 0)) > Math.round(outpaintNumOf(open.seq, 0))) open = round;
			}
			return open;
		};
		const outpaintRoundMapOf = (state, cardRun, patchFn) => {
			if (cardRun === "") return state;
			return { ...state, rounds: (Array.isArray(state.rounds) ? state.rounds : []).map((round) => (round.cardRun === cardRun ? patchFn(round) : round)) };
		};
		/* 逐张实时填入（⑦）：bus 作业的 files 是【这一抽】落地的文件、随落盘逐次增长
		   （t2 publishLandedFiles：lib/runtime.js:4230 每次 saveUnique 后紧跟一次），attempt.index 就是格子号。
		   只动那一格 ⇒ 整排不会因一次增量刷新而重建，先落的那几张也不会闪没。 */
		const outpaintRoundLiveOf = (state, cardRun, files, attempt) => {
			if (cardRun === "") return state;
			const list = (Array.isArray(files) ? files : []).filter((file) => typeof file === "string" && file !== "");
			return outpaintRoundMapOf(state, cardRun, (round) => {
				const total = Math.max(1, Math.min(OUTPAINT_CARD_TILE_LIMIT, Math.round(outpaintNumOf(attempt && attempt.total, round.total))));
				const index = Math.max(1, Math.min(OUTPAINT_CARD_TILE_LIMIT, Math.round(outpaintNumOf(attempt && attempt.index, 1))));
				const slots = round.slots.slice();
				while (slots.length < total) slots.push({ slot: slots.length + 1, files: [], ok: null, error: "" });
				const at = slots[index - 1] ? slots[index - 1] : { slot: index, files: [], ok: null, error: "" };
				slots[index - 1] = list.length > 0 ? { ...at, files: list.slice(0, OUTPAINT_FORM_GALLERY_MAX), ok: true, error: "" } : { ...at, ok: at.ok === true ? true : null };
				return { ...round, total, slots };
			});
		};
		/* 回执（整轮跑完）：slots 行给每格的最终 files / ok / error；slots:null ⇒ 退回 attempt.total
		   那份占位（t2 evidence_note 的兜底口径），整排不塌。失败格显示服务端 error 原样。 */
		const outpaintRoundReceiptOf = (state, cardRun, payload) => {
			if (cardRun === "") return state;
			const rows = Array.isArray(payload && payload.slots) ? payload.slots : [];
			const message = payload && typeof payload.error === "string" ? payload.error : "";
			return outpaintRoundMapOf(state, cardRun, (round) => {
				const slots = round.slots.slice();
				/* 兜底（t2 evidence_note：slots:null ⇒ 退回按 job.attempt.total 铺占位）：服务端这一路
				   给不出【逐抽 → 文件】的对应关系时，卡片不猜谁是谁：整批产物摆在【第一格】，
				   其余格子留占位并在格子里说清是没对应上（0.9.1 那份「回执 files 几张就几张、
				   步骤图带徽标、顺序照回执」的读数因此一字不改地成立）。 */
				if (rows.length === 0) {
					const files = outpaintGalleryStateOf(payload || {}).files;
					const next = slots.map((slot, i) => (i === 0 && files.length > 0 ? { ...slot, files: files.slice(0, OUTPAINT_FORM_GALLERY_MAX), ok: true, error: "" } : slot));
					return { ...round, slots: next, closed: true, error: message !== "" ? message : round.error };
				}
				let total = slots.length;
				for (const row of rows) {
					const at = Math.round(outpaintNumOf(row && (row.slot ?? row.attemptIndex), 0));
					if (at < 1 || at > OUTPAINT_CARD_TILE_LIMIT) continue;
					while (slots.length < at) slots.push({ slot: slots.length + 1, files: [], ok: null, error: "" });
					const files = (Array.isArray(row && row.files) ? row.files : []).filter((file) => typeof file === "string" && file !== "");
					const failed = row && row.ok === false;
					slots[at - 1] = {
						slot: at,
						files: files.length > 0 ? files.slice(0, OUTPAINT_FORM_GALLERY_MAX) : slots[at - 1].files,
						ok: failed ? false : true,
						error: row && typeof row.error === "string" ? row.error : "",
					};
					total = Math.max(total, at);
				}
				return { ...round, slots, total, closed: true, error: message !== "" ? message : round.error };
			});
		};
		/* 提交本身失败（HTTP / 网络）：把这一轮里【还没落地】的格子标成失败并写那句真话，
		   已经落地的格子原样留着 —— 不重建整排（真机⑦：一失败就整排塌掉是最刺眼的）。 */
		const outpaintRoundFailOf = (state, cardRun, message) => {
			const text = typeof message === "string" && message !== "" ? message : "这次提交失败";
			return outpaintRoundMapOf(state, cardRun, (round) => ({
				...round,
				closed: true,
				error: text,
				/* 只标【还没落图】的那些格：已经实时填上的格子原样留着（真机⑦：一失败就整排塌掉）。 */
				slots: round.slots.map((slot) => (slot.files.length === 0 && slot.ok !== true ? { ...slot, ok: false, error: text } : slot)),
			}));
		};
		const outpaintRoundFilledOf = (round) => round.slots.filter((slot) => Array.isArray(slot.files) && slot.files.length > 0).length;
		/* 0.9.3 t17：这一轮其实【已经跑完】了（每抽都落了图），只是回执没等到 / 卡片当时被摘掉。
		   挂载时遇到这种轮子就地闭合，别让它挂着不来的回执把格子停在「正在生成…」。
		   有失败抽的轮子不算 sealed（失败格的文案由回执或服务端 error 决定）。 */
		const outpaintRoundSealedOf = (round) => {
			if (!round || !(Math.round(outpaintNumOf(round.total, 0)) > 0)) return false;
			const slots = Array.isArray(round.slots) ? round.slots : [];
			if (slots.length < Math.round(outpaintNumOf(round.total, 0))) return false;
			return slots.every((slot) => Array.isArray(slot.files) && slot.files.length > 0);
		};
		const outpaintRoundFailedOf = (round) => round.slots.filter((slot) => slot.ok === false).length;
		const outpaintRoundFoldNoteOf = (folded) => (folded > 0 ? `另有 ${folded} 轮已折叠（卡内只保留最近 ${OUTPAINT_CARD_ROUND_LIMIT} 轮）` : "");

		function ComfyOutpaintFormCardSafe(props) {
			return h(ComfyOutpaintFormBoundary, null, h(ComfyOutpaintFormCard, props));
		}

		class ComfyOutpaintFormBoundary extends ComfyBoundaryBase {
			constructor(props) {
				super(props);
				this.state = { error: null };
			}
			static getDerivedStateFromError(error) {
				return { error: error || new Error("outpaint form render failed") };
			}
			componentDidCatch(error) {
				try {
					window.__dshComfyOutpaintCardError = error;
				} catch {
					// 诊断写入失败不影响聊天
				}
			}
			render() {
				const error = this.state ? this.state.error : null;
				if (!error) return this.props.children;
				return h(
					"div",
					{ style: { ...OUTPAINT_FORM_CARD_STYLE, borderColor: "var(--dsw-alias-state-error-primary)" } },
					h("div", { style: { fontWeight: 600, color: "var(--dsw-alias-state-error-primary)" } }, "扩图预览表渲染失败（已隔离，不影响对话）"),
					h("div", null, String((error && error.message) || error)),
					h("div", { style: { opacity: 0.7 } }, "完整堆栈见 Console：__dshComfyOutpaintCardError"),
				);
			}
		}

		/* A2 渲染器：node.data = { turn, anchorSeq, calls:[{callId,argsRaw}] }，每个 call 一张表。 */
		function ComfyOutpaintFormNode(props) {
			const node = props && props.node ? props.node : null;
			const value = node && node.data ? node.data : null;
			const calls = value && Array.isArray(value.calls) ? value.calls : [];
			const sessionId = props && typeof props.sessionId === "string" ? props.sessionId : "";
			const cwd = props && typeof props.cwd === "string" ? props.cwd : "";
			if (calls.length === 0) return null;
			return h(
				"div",
				{ "data-comfyui-outpaint-form": value.turn, style: { display: "flex", flexDirection: "column", gap: "10px", maxWidth: "min(760px, 100%)", boxSizing: "border-box" } },
				calls.map((call, index) =>
					h(ComfyOutpaintFormCardSafe, {
						key: call.callId || `outpaint-form-${index}`,
						phase: "result",
						callId: call.callId || "",
						block: { kind: "tool-result", call: { name: OUTPAINT_FORM_TOOL_NAME, argsRaw: call.argsRaw }, content: [] },
						sessionId,
						cwd,
					}),
				),
			);
		}

		function ComfyOutpaintFormCard(props) {
			const { useEffect, useMemo, useRef, useState } = React;
			const block = props.block;
			const sessionId = typeof props.sessionId === "string" ? props.sessionId : "";
			const cwd = typeof props.cwd === "string" ? props.cwd : "";
			const args = useMemo(() => outpaintFormToolArgs(block), [block]);
			/* t41-4) workflow 允许缺（服务端 t40 会解析 ★ 条目）；preview 写成字符串 "True"/"true"/"1"
			   也算 true —— 内核 lib/outpaint.js:61 的 flag 口径，卡片拿来只多挂一条说明，不参与几何。 */
			const previewFlag = outpaintPreviewFlagOf(args ? args.preview : undefined);
			const workflow = args && typeof args.workflow === "string" ? args.workflow : "";
			const image = args && typeof args.image === "string" ? args.image : "";
			/* 0.9.2 ⑨（真机⑧）：目标分辨率那两格【默认留空】= 跟其它档联动，placeholder 才是那格的数。
			   0.9.1 这里写死 1024 兜底，于是框里永远有一个用户没填过的数：placeholder 看不见（真机⑧），
			   「清空恢复联动」也做不到（空串被 outpaintInputSideOf 回填旧值）。args 真给了 width/height
			   （或 targetWidth/targetHeight）才带上那一份数。 */
			const draftSide = (name, alias) => {
				const raw = args ? (args[name] ?? args[alias]) : undefined;
				return raw === undefined || raw === null || String(raw).trim() === "" ? null : outpaintInputSideOf(raw, 0);
			};
			/* 0.9.3 ③（真机③）：这张卡的身份 = 【会话 + 工具调用】。宿主 A2 渲染器已经把 callId 递下来
			   （ComfyOutpaintFormNode 的 callId: call.callId），旧挂载点没给就从 block.call.id 兜一手；
			   两条都没有 ⇒ cardKey = "" ⇒ 不存也不读（宁可失忆，也绝不和别的预览表共用一份记忆）。
			   读只在挂载那一刻做一次（ref 惰性初始化）：不随每次渲染重读，更不会把用户刚改的值冲回去。
			   恢复优先于 args：切出会话再回来时，卡上要回到【提交前那份参数与视角】，
			   而不是 args / 初始常量 —— 这正是真机③ 抱怨的那件事。 */
			const callId = typeof props.callId === "string" ? props.callId : block && block.call && typeof block.call.id === "string" ? String(block.call.id) : "";
			const cardKey = outpaintCardPrefKeyOf(sessionId, callId);
			const cardStorage = () => (window && window.localStorage ? window.localStorage : null);
			const restoredRef = useRef(undefined);
			if (restoredRef.current === undefined) {
				/* 0.9.11 retest 复测③：这里多留一份【原始快照】（未经恢复函数归一），
				   只给下面那枚「挪裁框」默认值判「这张卡有没有被显式关掉过」用；
				   恢复函数本身的口径（缺键 ⇒ false）一字未动 ⇒ 0.9.11 R3 的钉原样绿。 */
				const rawSnapshot = outpaintCardPrefsReadOf(cardStorage(), cardKey);
				restoredRef.current = { raw: rawSnapshot, restored: outpaintCardRestoreOf(rawSnapshot) };
			}
			const restored = restoredRef.current.restored;
			const repositionSnapshot = restoredRef.current.raw;
			const initialDraft = () => ({
				/* F1/F2（预填反解）：mode 走 outpaintUiModeOf，读的是**线上词表**（服务端只会回
				   pixels / ratio / resolution，固定像素与固定比例都回 pixels），不是把 args.mode 当 UI 键。 */
				mode: outpaintUiModeOf(args),
				pads: outpaintPadsOf(args),
				ratios: outpaintRatiosOf(args),
				ratio: args && typeof args.ratio === "string" && outpaintRatioAspectOf(args.ratio) ? String(args.ratio) : "9:16",
				mp: outpaintClampOf(args ? args.mp : undefined, OUTPAINT_FORM_MP_MIN, OUTPAINT_FORM_MP_MAX, 1),
				width: draftSide("width", "targetWidth"),
				height: draftSide("height", "targetHeight"),
				scale: outpaintClampOf(args ? args.scale : undefined, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, 1),
				snap: Math.round(outpaintClampOf(args ? args.snap : undefined, OUTPAINT_FORM_SNAP_MIN, OUTPAINT_FORM_SNAP_MAX, OUTPAINT_FORM_SNAP_DEFAULT)),
				count: Math.round(outpaintClampOf(args ? args.count : undefined, OUTPAINT_FORM_COUNT_MIN, OUTPAINT_FORM_COUNT_MAX, 1)),
				prompt: args && typeof args.prompt === "string" ? args.prompt : "",
			});
			const [draft, setDraft] = useState(() => (restored ? restored.draft : initialDraft()));
			/* 0.9.11 R3（队长裁定 D2 = 方案 ii「挪裁框」开关；卡片默认态在复测③ 翻成打开，见下面第二段注释）：
			   关着 = 0.9.3 ② 的原样：targetRatio / resolution 两档按住原图块仍旧是【平移视角】，
			   纯函数层「不传第六个参数 ⇒ null」那条不跨档的钉一字不动
			   （tests/outpaint_form_fixture_test.cjs:1091-1092；旧注释误指 verify-0.9.3-client.mjs:1476，t5 F4 改正）。
			   打开 = 这两档也能按住原图把裁框在原图里挪：每一轴两条边距之和不变 ⇒ 目标画布尺寸守恒，
			   代价是那一行切到「固定像素」并明说（四边从内核居中派生变成用户手里的四个显式数）。
			   它是这张卡的一个【交互开关】，不是扩图参数 ⇒ 绝不进提交 body
			   （OUTPAINT_RUN_FIELDS 那条白名单钉仍旧过），只随卡片快照多存一个键：
			   写入端只在打开时写键 ⇒ 旧快照（没这个键）读回来是【打开】（0.9.11 复测③ 起的默认态）。
			   0.9.11 t5 F6 登记的已知偏离：写入端只在 true 时写键（tests/verify-0.9.11-retest.mjs §E 钉着这一行），
			   所以【显式关掉】这一发不会被持久化 —— 刷新之后回到默认「打开」。三态快照要等队长裁决再改。 */
			/* 0.9.11 retest 复测③：默认态从「关闭」翻成「打开」（用户复测原话：选中目标宽高比后
			   仍无法拖拽原图主体，只能拖原图右下角）。翻转只发生在这一枚 useState 的初值，
			   走 outpaintBodyRepositionDefaultOf：没被显式关掉过 ⇒ 打开；显式 false ⇒ 关闭。
			   纯函数级的「不跨档」语义（第六个参数不是字面 true ⇒ null）与开关按钮、三态 DOM 读数
			   全部原样保留，关掉那一发仍旧退回「平移视角」。 */
			const [reposition, setReposition] = useState(() => outpaintBodyRepositionDefaultOf(repositionSnapshot));
			/* 0.9.11 R3：拖手柄 / 挪裁框把控件表切了行（routed.switched）时，那句话以前只落进一行灰字 note，
			   用户读成「右下角手柄调不了」。这里多一份状态，让它在预览区下方以警示色单独成行
			   （与「向内裁」「latent 与画布差」那两行同一处、同一色），灰字 note 照旧写、不删。 */
			const [dragNotice, setDragNotice] = useState(null); // null | { kind: "switched" | "reposition", text: string }
			/* board 路由（GET /comfyui/outpaint/board）带回首条真值：原图尺寸、外补链识别结果、
			   该画板变体的边距窗口（payload.padRule，t7 F6：±3000 只是「可视化」的口径，按方向 /
			   核心补边只接受 ≥0）、以及服务端 limits（含 maxSingleSideCrop）。预览与输入夹紧都用它们，
			   所以表单跑出来的数不会被服务端在背后改过。 */
			/* t41：board 载荷现在带 workflow / workflowDefaulted / source.url / notes，失败还要带回服务端
			   那句中文（sendError 的 {"error":…}，lib/http.js:21）⇒ 空态一律走 boardEmpty，
			   旧写法把同一份字面量抄了 4 处，加字段必漏。 */
			const boardEmpty = (status, error) => ({
				status,
				error: typeof error === "string" ? error : "",
				workflow: "",
				defaulted: false,
				source: null,
				sourceUrl: "",
				sourceReason: "",
				sourceReasonText: "",
				kit: null,
				padRule: null,
				limits: null,
				notes: [],
				padColor: OUTPAINT_FORM_PAD_COLOR,
			});
			const [board, setBoard] = useState(() => boardEmpty(image === "" ? "missing" : "loading"));
			/* t41-3) status==="error" 时预览区给「重试」：它只把这个计数 +1，而 effect 的 deps 带着它
			   ⇒ 走的还是同一条取数路径，不新写第二份 fetch。 */
			const [boardTick, setBoardTick] = useState(0);
			/* t51：原图 <img> 读不进来的记账（签名 URL 作废 = 就地覆盖 / 删除 / 挪走 / 读不了）。
			   形状照画廊 :6143-6144（map + 工厂），判定用模块级 assetMediaBrokenOf(:1827)，
			   随每次渲染重取（不是闭包里的一次性标记），所以回落 / 复位都在同一条数据路径上。 */
			const [srcBrokenMap, setSrcBrokenMap] = useState({});
			const [submitting, setSubmitting] = useState(false);
			const [note, setNote] = useState("");
			/* 0.9.6 t15 需求① · t27：这条卡自己的「增链为扩图」入口（只在预览表读到 kit.detected===false 时出现，
			   见下面 kit 那段；已增链 / 作者自带画板的条目不会看到它）。
			   chainBusy = 防重入（连点两下 = 两次写盘，服务端那条路幂等但也多刷一次图）；
			   chainNote = 这一发点完的回执（成功 / 本来就有 / 失败三态都在里面）。
			   两样都【不写进快照】：它讲的是「刚才那次点按钮」，不是用户填的参数，刷新后不该假装还在。 */
			const [chainBusy, setChainBusy] = useState(false);
			const [chainNote, setChainNote] = useState("");
			/* 0.9.7 ②：可见回执只有短句（「已完成补链」/「本来就有」/「增链失败：<原话>」）；
			   档位、服务端 notes／problems 这些技术细节跟着走同一格的 title（tooltip／诊断），
			   不再挤在主提示里。与 chainNote 同源、同样不写进快照。 */
			const [chainNoteDetail, setChainNoteDetail] = useState("");
			/* 同上：防重入用 ref（状态要下一次渲染才可见，同一轮里连点两下会写两次盘），chainBusy 只负责把按钮画成「增链中…」。 */
			const chainBusyRef = useRef(false);
			const addOutpaintChain = async () => {
				if (chainBusyRef.current) return;
				const entryName = outpaintWorkflowNameOf(board.workflow, workflow);
				if (entryName === "") {
					setChainNote("增链失败：这条卡还没解析出工作流条目名，没有发请求。");
					setChainNoteDetail("卡片没能从预览表里解析出条目名 ⇒ 这一发压根没发请求（不是服务端拒绝的）。");
					return;
				}
				chainBusyRef.current = true;
				setChainBusy(true);
				setChainNote("");
				setChainNoteDetail("");
				try {
					const result = await jsonPostStatus(OUTPAINT_FORM_CHAIN_ROUTE, outpaintChainAddBodyOf(entryName));
					const outcome = outpaintChainOutcomeOf(result);
					setChainNote(outpaintChainNoteOf(outcome) || `增链失败：HTTP ${result.status}`);
					setChainNoteDetail(outpaintChainDetailOf(outcome));
					// 成功 / 本来就有 ⇒ 让 board 重取一次（走同一条 effect，不新写第二份 fetch）：kit 会换成命中，按钮随之消失。
					if (outcome.ok) setBoardTick((tick) => tick + 1);
				} catch (error) {
					setChainNote(`增链失败：${error && error.message ? error.message : String(error)}`);
					setChainNoteDetail(`请求本身没走通：${error && error.message ? error.message : String(error)}`);
				} finally {
					chainBusyRef.current = false;
					setChainBusy(false);
				}
			};
			/* t5：当前正在拖的东西（"" = 没拖）。只用来切光标/取消文本选中，不参与几何。 */
			const [dragging, setDragging] = useState("");
			/* 已提交态：切成功后留在卡上（画布 / latent / 四边 / 产物数），参数照旧可读可改，
			   再改参数就把这条撤掉（见 patch）。 */
			const [submitted, setSubmitted] = useState(null);
			/* 0.9.1 需求②-七（按钮三态）：0.9.0 一开卡就把「默认那一格」画成带描边的激活态，
			   于是用户第一眼看到的「已选中」并不是自己选的。0.9.1 的口径：
			   · 开局（用户一次都没动）⇒ 所有格子一律非激活样式，默认那格也不例外 ⇒ 初始态 === 非激活态；
			   · 用户真动过这一族（改档位行 / 点比例 / 改比例值）⇒ 选中那格才是实心全黑的激活态。
			   这里只记两件事：开卡那一刻的档位与比例（initialRef，只为把「开局那格不算激活」讲清楚），
			   以及这一族被碰过没有（touchedRef）。样式唯一入口 = outpaintButtonStateOf(touched, selected)。 */
			const initialRef = useRef(null);
			if (initialRef.current === null) {
				initialRef.current = {
					mode: draft.mode,
					ratio: draft.ratio,
					// 开局选中的是第几个比例徽标（-1 = args 给了个表外值，那一格谁都不该亮）。
					ratioIndex: OUTPAINT_FORM_RATIO_TOKENS.indexOf(draft.ratio),
				};
			}
			const touchedRef = useRef({ mode: false, ratio: false });
			/* 需求②-七的唯一判定入口：这一路被用户动过 **且** 用户选的就是这一格 ⇒ 激活态。
			   档位标签只有「这一族」的概念（动过档位行 + 当前生效档）；比例徽标要精确到第几格，
			   因为「改比例值」和「点徽标」在用户眼里是同一件事（拖角改出来的 5:8 也应当把那格点亮）。
			   没在初始档里的那一格永远不亮 ⇒ 开局一次都没动时，没有任何一格带描边/实心。 */
			const engagedOf = (family, index) => {
				if (touchedRef.current[family] !== true) return false;
				if (family === "mode") return true;
				const initial = initialRef.current;
				if (index === initial.ratioIndex) return false;
				return outpaintEngagedOf(draft.ratio, initial.ratio);
			};
			/* 0.9.1 需求③：本次产物 + debug 步骤图（run 回执的 files / debugFiles）。
			   单独一份 state，不塞进 submitted ⇒ 提交成功那一刻实时上图，不需要刷新或重开这张卡。 */
			const [gallery, setGallery] = useState(null);
			const [galleryBroken, setGalleryBroken] = useState({});
			const [galleryOpen, setGalleryOpen] = useState(null);
			/* 0.9.3 ⑤/⑦（真机⑤⑦）：卡内轮次画廊。0.9.2 这里只有一个 gallery 槽位，每次 setGallery
			   整体替换 ⇒ 第二次重抽把第一次那排顶掉（真机⑤）；抽 N 张时也只有回执那一刻的一排
			   （真机⑦）。现在一轮 = 一个 cardRun + 最多 16 格：格子号 = 服务端 attempt.index =
			   回执 slots 的 slot（t2 buildOutpaintSlots 注释钉死三个号同源，失败抽也占一行）。
			   cardRunRef / roundSeqRef 不进 state：它们是「这一轮是谁」的账，不是要显示的东西。
			   初始值从 ③ 的快照恢复 ⇒ 切出会话再回来，画廊和参数一起回来。 */
			const [roundsState, setRoundsState] = useState(() => {
				const initial = restored ? restored.rounds : { rounds: [], folded: 0 };
				/* 0.9.3 t17（真机：离开再回来，那一排永远「正在生成…」）：
				   如果离开时这一轮已经【每格都有图】了（只是回执没等到 / 卡片被摘掉），
				   就地闭合 —— 否则它挂着一个永远不会来的回执，格子停在 pending。
				   还缺格子的轮次保持 open：挂载时把它的 cardRun 认回 cardRunRef（下面那段），
				   逐张 live 事件就能接着往原来那一排里填，不重建、不倒退。 */
				const open = outpaintRoundOpenOf(initial);
				if (!open || !outpaintRoundSealedOf(open)) return initial;
				return { ...initial, rounds: initial.rounds.map((round) => (round.cardRun === open.cardRun ? { ...round, closed: true } : round)) };
			});
			const cardRunRef = useRef("");
			const roundSeqRef = useRef(0);
			if (restored) {
				/* 快照里 rounds 那一层是 { rounds: [...], folded: n }（outpaintCardRoundsRestoreOf 的形状，
				   :11419 的 state 初始值就是它），不是裸数组 —— 0.9.3 早期这里直接 for-of 了那个对象，
				   带快照的卡一挂载就抛 TypeError（③ 等于白屏）。取内层数组，并加 Array.isArray 兜底。 */
				for (const round of (Array.isArray(restored.rounds?.rounds) ? restored.rounds.rounds : [])) {
					if (outpaintNumOf(round.seq, 0) > roundSeqRef.current) roundSeqRef.current = outpaintNumOf(round.seq, 0);
				}
				/* 0.9.3 t17（真机截图里那七行「第 1 轮」的另一半）：宿主把同一张卡重挂一次，
				   新实例的 cardRunRef 是空串 ⇒ 逐张 live 的过滤（job.cardRun === cardRunRef.current）
				   永远不相交 ⇒ 那一轮再也填不上；而旧实例的 setRoundsState 已经没人接，
				   它追加的那几行也一起留在屏上。挂载时把【最新且未闭合】那一轮的 cardRun 认回来，
				   新实例就接着填同一排（配合纯层「同一 cardRun 只占一行 + seq 单调」，重复行不再出现）。 */
				const open = outpaintRoundOpenOf(restored.rounds);
				if (open && typeof open.cardRun === "string" && open.cardRun !== "") cardRunRef.current = open.cardRun;
			}
			const patch = (patchValue) => {
				/* 需求②-七：只有用户主动动过的这一族才允许进入激活态（patch 是所有 draft 改动的唯一入口，
				   拖拽那条走 setDraft，所以在 applyDragFrame 里另记一笔）。 */
				if (patchValue && patchValue.mode !== undefined) touchedRef.current.mode = true;
				if (patchValue && patchValue.ratio !== undefined) touchedRef.current.ratio = true;
				/* 0.9.11 R3：上面那行拖拽回执讲的是【上一次拖动】改了什么。用户接着手动改任何字段
				   （点比例按钮、键入边距、拖滑条）之后它还挂着，会被读成「刚才那次改动还在生效」。
				   patch 是所有 draft 改动的唯一入口（拖拽那条走 setDraft，不经过这里），所以在这一枚清
				   最省事，而且不会在拖动途中把自己清掉。 */
				setDragNotice(null);
				setDraft((current) => ({ ...current, ...patchValue }));
			};
			/* R1（t15 复核）：输入即时按窗口夹紧，界面上永远显示**生效值**，不会出现「框里 99999、
			   实际 3000」这种两套数。窗口优先取 board 给的该画板变体口径（payload.padRule），
			   没有才退回服务端粗尺 ±marginAbs。 */
			const padWindow = () => {
				const rule = board.padRule;
				const abs = board.limits && Number.isFinite(board.limits.marginAbs) ? board.limits.marginAbs : OUTPAINT_FORM_PAD_ABS;
				const min = rule && Number.isFinite(rule.min) ? rule.min : -abs;
				const max = rule && Number.isFinite(rule.max) ? rule.max : abs;
				return { min, max };
			};
			/* 0.9.1 需求②-六：改哪一行 = 哪一行生效（四档标签已不可点，见 rowLabel）。
			   行键 → UI 档位只读那一份 OUTPAINT_FORM_ROW_MODE；wire 口径仍是 OUTPAINT_FORM_WIRE_MODE
			   那一份，没有新增第三种口径。 */
			/* 0.9.3 ④⑩：四格输入的【唯一】写入口。行键 → UI 档的 mode 字面量在这里只出现一次
			   （0.9.1 需求②-六 / t17 F-06 的「切档写入恰好一处」防串钉仍然成立），
			   commit 这一个开关决定走不走 snap 那一步：
			   · commit=true（Enter / 失焦 / 上下箭头）→ outpaintInputPadOf：先按窗口夹取整
			     （窗口优先 board.padRule，没有才退 ±marginAbs，与 0.9.0 的 R1 同一套），
			     再按 snap 只做「贴原图边的小值归 0」，其余【原样保留用户整数】；
			   · commit=false（键入中途）→ outpaintInputPadLiveOf：【只夹不吸】，
			     框里仍是用户自己打的那串字符（真机⑩ 的「输 100 被夹成 0 / 数值被吞」就是旧口径
			     把值四舍五入到能整除 snap 的格点：123→128、122→120、100@5→0），联动照跟。
			   写回的就是生效值 ⇒ 输入框读数、预览、提交 body 三处同一份数。 */
			/* 0.9.11 retest 复测③（队长裁定 D3/D4）：四行联动的基准块 = 缩放后的原图块
			   （内核 distributePads 的 base，与预览、提交 body 同一份 = preview.scaledSource）。
			   geomSync 把「谁拥有四边」这一族写完，顺手把【目标分辨率那两格 + MP 面积】摊成同一份几何的
			   派生读数 ⇒ 用户之后去看「目标分辨率」看到的不是旧数，而是这份几何的等效宽高（D5：提交体
			   仍旧按 mode 发 padsPx，那两格只是显示 + 在 resolution 档才是线上字段）。
			   预览还没回来（base 读不出）就退回「只写这一族」的旧写法，绝不拿 null 去派生。 */
			const geomBase = () => (preview && preview.scaledSource ? preview.scaledSource : null);
			const geomSync = (current, patchValue) => {
				const geom = outpaintGeomFromPadsOf(geomBase(), patchValue.pads);
				if (geom === null) return patchValue;
				return { ...patchValue, pads: geom.pads, width: geom.width, height: geom.height, mp: geom.mp === null ? current.mp : geom.mp };
			};
			const patchPadEdge = (key, value, commit) => setDraft((current) => {
				touchedRef.current.mode = true;
				const pad = commit
					? outpaintInputPadOf(value, current.snap, padWindow(), current.pads[key])
					: outpaintInputPadLiveOf(value, padWindow(), current.pads[key]);
				return geomSync(current, { ...current, mode: OUTPAINT_FORM_ROW_MODE.pads, pads: { ...current.pads, [key]: pad } });
			});
			const patchPads = (key, value) => patchPadEdge(key, value, true);
			const patchPadsLive = (key, value) => patchPadEdge(key, value, false);
			/* 0.9.3 ④（真机④）：比例行的【唯一】写入口 —— 这一行不再【是一档】，也不再持有自己那份状态：
			   它和上面那行是同一套几何的两种显示。框里输入的仍是百分比（20 = 补这条边的 20%，
			   0.9.2 ⑦ 的口径不回退），但写回的是【整数 pads】（单一真源，队长裁定 8）：
			   pad = 该边【缩放后】边长 × 百分比 ÷ 100，取整规则钉死 Math.round（1024 边 × 12.5% = 128，
			   读回 12.5%，两行读数在同一份 pads 上收敛，不会来回漂）；脏输入回落这一边【当前 pad】。
			   commit=true 时再走一次 snap（贴边归零），键入中途不走去联动回写不整除吸附。
			   改这一行不再切档：两行恒可编辑，谁都不靠「谁被改过」当 active 档（与 ⑨ 一起去掉）。
			   0.9.2 的病灶正是这里存了两族：改一条百分比把另三条像素作废（T1 §4 的 B3b/B3c：
			   1000×720 → 800×720，生效四边只剩 {0,0,120,0}），现在不可能再发生。 */
			const patchRatioEdge = (key, value, commit) => setDraft((current) => {
				touchedRef.current.mode = true;
				const raw = outpaintPercentToPadOf(value, outpaintPercentSideOf(preview, key), padWindow(), current.pads[key]);
				const pad = commit ? outpaintSnapStepOf(raw, current.snap) : raw;
				return geomSync(current, { ...current, mode: OUTPAINT_FORM_ROW_MODE.ratios, pads: { ...current.pads, [key]: pad } });
			});
			const patchRatios = (key, value) => patchRatioEdge(key, value, true);
			const patchRatiosLive = (key, value) => patchRatioEdge(key, value, false);

			useEffect(() => {
				if (image === "") {
					setBoard(boardEmpty("missing"));
					return undefined;
				}
				let alive = true;
				setBoard(boardEmpty("loading"));
				/* t51：每次重新取数都把「原图读不进来」的账清一次。新 board 必然带按当前 stat 重签的
				   URL（sig 含 size+mtimeMs，vet-server t49 确认重铸是纯函数、零成本），旧账再留着只会
				   把还能看的图锁死；onLoad 那道清账（下面 sourceImg 的 handlers）是第二重保险。 */
				setSrcBrokenMap({});
				const query = new window.URLSearchParams();
				/* t41-1) workflow 为空就**不带**这个参数，也照常拉 board：服务端 t40 会按目录顺序解析
				   kind=outpaint 的 ★ 条目（同 comfy_inspect 的 autoDefaults.outpaint），回
				   data.workflow + data.workflowDefaulted，并在 data.notes 里点名挑了谁。 */
				if (workflow !== "") query.set("workflow", workflow);
				query.set("image", image);
				/* t41-2) 原图 URL 的允许根要按会话工作区算（lib/routes/outpaint.js:491 读这两个参数去签
				   source.url），不传就签不出桌面/工作区原图的 URL，卡片只能退回占位框。 */
				query.set("sessionId", sessionId);
				if (cwd !== "") query.set("cwd", cwd);
				window
					.fetch(`${OUTPAINT_FORM_BOARD_ROUTE}?${query.toString()}`, { cache: "no-store" })
					.then(async (response) => {
						/* t41-3) 非 2xx 也要读 body：插件所有路由的错误都是 sendError 的 {"error": 中文}
						   （lib/http.js:19-23）。旧写法 `response.ok ? json : null` 把「原图不在盘上」
						   「本机没有 kind=outpaint 条目」这类真话整个吞了，只剩界面写死的一句猜测。 */
						let payload = null;
						try {
							payload = await response.json();
						} catch {
							payload = null;
						}
						return { status: response.status, ok: response.ok, payload };
					})
					.then((result) => {
						if (!alive) return;
						const data = result.payload;
						const source = data && data.source && outpaintNumOf(data.source.width, 0) > 0 ? data.source : null;
						const serverError = outpaintBoardErrorTextOf(data);
						setBoard({
							status: source ? "ready" : "error",
							error:
								source !== null
									? ""
									: serverError !== ""
										? serverError
										: `原图 / 画板读取失败（HTTP ${result.status}）：服务端没给出可读的 error 字段。`,
							workflow: data && typeof data.workflow === "string" ? data.workflow : "",
							defaulted: data && data.workflowDefaulted === true,
							source,
							sourceUrl: source && typeof source.url === "string" ? source.url : "",
							/* 0.9.3 ①（真机①）：t2 把「为什么签不出」结构化回传（source.urlReason 稳定码 +
							   source.urlReasonText 一行中文）。卡面只转述它（见 outpaintSourceIssueOf），
							   不再自己猜三因；URL 只从这份载荷取，客户端绝不自己拼 sig。 */
							sourceReason: source && typeof source.urlReason === "string" ? source.urlReason : "",
							sourceReasonText: source && typeof source.urlReasonText === "string" ? source.urlReasonText : "",
							kit: data ? data.kit : null,
							padRule: data && data.padRule ? data.padRule : null,
							limits: data && data.limits ? data.limits : null,
							notes: Array.isArray(data && data.notes) ? data.notes : [],
							padColor: data && typeof data.padColor === "string" ? data.padColor : OUTPAINT_FORM_PAD_COLOR,
						});
					})
					.catch((error) => {
						if (alive) setBoard(boardEmpty("error", `board 请求没走通（网络）：${(error && error.message) || error}`));
					});
				return () => {
					alive = false;
				};
			}, [image, workflow, sessionId, cwd, boardTick]);

			/* F4/F7：预览 = outpaintPreviewOf，也就是服务端 resolveOutpaintGeometry(:325) 的同一串
			   （缩放原图 → 四边 → 画布 → latent；t16 后 pixels 精确相加不吸画布、ratio/resolution 只向上吸）。
			   卡片显示的画布与四边就是服务端将要执行的数；跨侧对拍在 fixture 里跑（dynamic import
			   lib/outpaint.js），这里刻意不留第二份算式。 */
			const preview = outpaintPreviewOf(board.source, draft, { padRule: board.padRule, limits: board.limits });
			const equivalent = outpaintEquivalentOf(preview, draft);
			/* F7 + t5：预览的三块矩形（目标框 / 原图块 / 外接框）由纯函数算，负边距（向内裁）在这里
			   不再被 Math.max(0,…) 吞掉；卡片只把矩形画进 DOM。 */
			/* 0.9.1 需求②-二：画布视角三值（zoom / panX / panY）单独存 state，【不】进 draft ⇒
			   不可能进 outpaintRunBodyOf 的 body（夹具那条「body 的键 ⊆ kernel.OUTPAINT_RUN_FIELDS」就是它的闸）。
			   几何仍然只由上面 outpaintPreviewOf + outpaintFrameGeomOf 一份说了算，这一段只回答「怎么看这张表」。 */
			/* 0.9.3 ③（真机③）：视角也在记忆里 —— 真机③ 抱怨的是「切出去再回来，参数和画面都回到初始」，
			   只恢复参数不恢复 zoom/pan 等于恢复了一半。fitLock 存的是【锁住的那一档 fit 数值】
			   （0 = 没锁，首帧现算），所以下面换原图时照样重新锁一次，不会把旧原图的尺度背到新原图上。 */
			const [view, setView] = useState(() => (restored ? { zoom: restored.view.zoom, panX: restored.view.panX, panY: restored.view.panY } : { ...OUTPAINT_FORM_VIEW_RESET }));
			/* 0.9.2 ⑤（真机④）：fit 只在【首次载入 / 换原图 / 点复位】时算一次，之后调四边、抽数、档位
			   带来的画布几何变化一律不改 fit ⇒ 肉眼看到的原图与画布尺度不变，只有内容区（尺寸框）变大。
			   0.9.1 的 fit = min(1, 260 ÷ 当前画布长边) 每次渲染现算：右边距 128→800 让画布 1280→1952，
			   fit 0.203→0.133，原图块 208px→136px —— 用户看到的是「我改个参数，画面自己缩放」。
			   首算的口径与 0.9.1 完全一致（outpaintFitOf 那份），只是从此锁住；换原图或点复位重新锁一次，
			   用户主动缩放/复位仍是唯一能改屏幕尺度的入口（zoom 叠在锁住的 fit 上）。 */
			/* 0.9.5 #8（0.9.3 待办 R2-L2）：这一段的锁值改成 useMemo 派生 —— 旧写法在【render 阶段】写两枚 ref
			   （fitLockKeyRef / fitLockRef），React 明令禁止这个位置：并发渲染下被丢弃的那一趟也会写 ref，
			   StrictMode 双调用同样，锁值于是可能被一趟作废的渲染污染。语义逐条保持不动：
			   · deps = [boardKey, frameReady, fitReset.n] ⇒ 只有三件事能重算锁：【换原图】（boardKey 变）、
			     【board 从还没成形到成形】（frameReady 翻一次）、【用户主动复位】（resetCardMemory / resetView
			     把 fitReset 写成「{ key: 复位当时那一档 boardKey, n: 复位次数 +1 }」；n 保证连着点两次复位
			     也能重新锁，key 保证作废只作用于当前这一档）；
			   · 同一张原图上调四边 / 抽数 / 改档位 / 改原图大小 ⇒ preview 形状变了，但 boardKey 与 frameReady
			     都不变 ⇒ 锁值不动 ⇒ 画面不跟着缩放（真机④/⑤ 那条抱怨，钉在 verify-outpaint-card-render.mjs 的
			     画布 1280→1952 原图块逐值不变那组）；
			   · preview 刻意【不进】deps —— 进了它就等于「几何一变就重锁」，正是要修掉的行为；factory 里读到的
			     是触发那一趟的 preview，与旧写法「boardKey 变了那一趟现算并锁住」取的是同一份几何；
			   · 记忆里的锁（restored.view.fitLock）仍只在【第一次认出这块画板】那一趟套回去，换原图照样重锁；
			     restored 本身是挂载时读一次的 ref（见上面 restoredRef），对该卡是常量 ⇒ 不必进 deps；
			   · 复位那条支路逐字等价于旧的「ref 清零 + 下一趟现算」：fitReset.key 记的是复位发生在【哪一档
			     boardKey】上，所以作废只对当前这一档生效，之后换原图仍按 restored 重新锁（旧写法也是这个顺序）。
			   首帧现算走 outpaintFrameGeomOf 自己交出的 fit0（喂 0 时 fit 就等于 fit0），跟旧 :11942 写进 ref
			   的数是同一个真源的同一个数，不新起第二份算式。 */
			const boardKey = board.source && outpaintNumOf(board.source.width, 0) > 0
				? `${Math.round(board.source.width)}x${Math.round(board.source.height)}`
				: "";
			const frameReady = !!(preview && preview.canvas && preview.scaledSource && preview.pads);
			const [fitReset, setFitReset] = useState({ key: "", n: 0 });
			const fitLock = useMemo(() => {
				if (boardKey === "" || !frameReady) return 0;
				const memorized = restored && restored.view.fitLock > 0 && fitReset.key !== boardKey ? restored.view.fitLock : 0;
				if (memorized > 0) return memorized;
				const firstCalc = outpaintFrameGeomOf(preview, OUTPAINT_FORM_PREVIEW_MAX, 0);
				return firstCalc ? firstCalc.fit0 : 0;
			}, [boardKey, frameReady, fitReset.n]);
			const geom = outpaintFrameGeomOf(preview, OUTPAINT_FORM_PREVIEW_MAX, fitLock);
			const previewFit = geom ? geom.fit : 0;
			const stageSize = geom ? geom.stage : null;
			const sourceBox = geom ? geom.source : null;
			/* vg = 同一份模型像素几何再按 zoom 放大一档；viewFit（= fit × zoom）是拖拽换算屏幕位移的分母，
			   所以「放大之后拖四边」跟「不放大拖四边」落点一致（拖同样的手位移 = 同一档模型像素）。 */
			const vg = outpaintViewGeomOf(geom, view.zoom);
			const viewFit = vg ? vg.scale : 0;
			/* 0.9.2 ⑩（真机⑨）：切换目标比例 / 拖 MP 滑条 ⇒ 居中分配的 pad 可能为负（原图比目标画布大 =
			   向内裁）。0.9.1 用不透明灰 stage 的 overflow:hidden 把溢出的那块【裁掉】，用户看到的是
			   「点一下比例按钮原图就少一块／消失」，而且只能再去原图块上挪一下才回来（那一下把 pad 夹回 ≥0
			   并顺手翻了档位）。现在原图块一律画全（不被 stage 裁），要裁的那几块改用阴影标出来：
			   矩形由纯函数算，鼠标不动、参数不变就有确定的矩形可钉，谁都不靠「再点一下画布」恢复。 */
				const cropShades = vg ? outpaintCropShadesOf(vg) : [];
				/* 0.9.11 R3（用户 2026-12-24 验收③「右下角手柄无法调整」的病根之一）：六枚尺寸框手柄以前
				   一律锚在 vg.frame = stage ∪ 原图 的外接框上。纯内向（目标框比原图小）时那块外接框就是
				   原图本身 ⇒ 右/下/右下角命中区跑到【原图外沿】，而看得见的目标框四边在里头一圈，
				   光标在那个位置不变 ←→/↕/↘，用户读成「手柄失灵」。这一枚把命中区改锚到【看得见的那一圈】
				   （outpaintHandleAnchorOf：原图哪一轴比目标框长，那一轴就贴 stage）。
				   外扩的原样不变：那种形状下 frame == 目标框 ∪ 原图且原图不溢出，anchor 逐值等于 vg.frame
				   （left/top = 0），vg.frame 那份数字一字不改地留在下面给别的层用。 */
				const handleAnchor = vg ? outpaintHandleAnchorOf(vg.stage, vg.ghost, vg.frame) : null;
			/* 0.9.3 ④（真机④ / 队长裁定 8）：模型预填只有 ratios（服务端 ratios 口径）时，卡片不再为此
			   保留一条独立的「固定比例」状态 —— 等 board 量到原图尺寸，把 ratios 一次性换算成整数四边
			   （outpaintLinkedPadsOf 走的就是服务端 ratioExpandToPixels 那条 outpaintRatioPxOf），
			   换算完把 ratios 归零：此后四边只有 pads 一份真源，比例行只是它的百分比视图。
			   不做这一步就会出事故：0.9.2 靠 draft.ratios 参与预览换算，④ 之后预览只读 pads ——
			   预填的 ratios 会变成「看着有值、提交却是零外扩」。
			   只换算一次；用户 / 板子已经给过非零四边就不动他的数（不覆盖）。 */
			const ratioPrefillRef = useRef(false);
			useEffect(() => {
				if (ratioPrefillRef.current) return undefined;
				const base = board.source;
				if (!base || !(outpaintNumOf(base.width, 0) > 0) || !(outpaintNumOf(base.height, 0) > 0)) return undefined;
				ratioPrefillRef.current = true;
				setDraft((current) => {
					if (current.mode !== "pixels" || !outpaintHasRatiosOf(current)) return current;
					if (OUTPAINT_FORM_EDGE_KEYS.some((key) => outpaintPadIntOf(current.pads[key]) !== 0)) return current;
					return { ...current, pads: outpaintLinkedPadsOf(base, current), ratios: { left: 0, right: 0, top: 0, bottom: 0 } };
				});
				return undefined;
			}, [board.source]);
			const gridBackground = outpaintGridBackgroundOf(view.zoom);
			/* 0.9.3 ③（真机③）+ t6 复审 F-a：写记忆分【两类时机】，快照内容一字不变（只有参数、视角和
			   轮次的元数据，图片字节不落盘），挪的只是写盘时机。
			   · draft / 视角（连续量：键入、拖原图块、拖角、平移每 rAF 帧都在改）→ 300ms 防抖，
			     定时器在 React 提交之后（effect 里）起算；每来一次新改动把上一发撤掉，
			     于是「手停下来 300ms 后写一次」，而不是一次拖动写上百次 localStorage。
			   · roundsState（开新一轮 / 逐张落图 / 回执 / 失败）→ 立即写，不等防抖：那是离散事件。
			   写之前在 cardPrefsSnapshotRef 上留一份快照，pointerup（endDrag / endPan）、beforeunload /
			   pagehide、提交与复位走 flushCardPrefs() 把在途的防抖结算掉 —— 「拖完就切会话 / 刷新」
			   不该丢最后那一帧；【原地卸载 / 换卡】那一发由下面那条 deps 只认 cardKey 的 effect 的 cleanup
			   结算（t16 F-g：beforeunload / pagehide 只兜「离页」，宿主切会话是把这张卡卸掉，不发离页事件）。
			   cardKey 为空 ⇒ 整个不写（没标识的卡不占记忆）。
			   写失败（配额 / 隐私模式）静默 —— 记忆没了不能把这张卡弄崩。
			   「复位」按钮走 outpaintCardPrefsClearOf 把这一条删掉，并【立写】复位后的初始快照。 */
			const cardPrefsTimerRef = useRef(0);
			const cardPrefsSnapshotRef = useRef(null);
			const flushCardPrefsRef = useRef(() => {});
			const cardSnapshotNow = () => outpaintCardSnapshotOf(
				draft,
				{ zoom: view.zoom, panX: view.panX, panY: view.panY, fitLock },
				roundsState,
				undefined,
				reposition,
			);
			const flushCardPrefs = () => {
				const pending = cardPrefsTimerRef.current;
				if (pending) {
					clearTimeout(pending);
					cardPrefsTimerRef.current = 0;
				}
				const snapshot = cardPrefsSnapshotRef.current;
				if (cardKey === "" || !snapshot) return false;
				return outpaintCardPrefsWriteOf(cardStorage(), cardKey, snapshot);
			};
			flushCardPrefsRef.current = flushCardPrefs;
			useEffect(() => {
				if (cardKey === "") return undefined;
				const snapshot = cardSnapshotNow();
				cardPrefsSnapshotRef.current = snapshot;
				flushCardPrefsRef.current = flushCardPrefs;
				const timer = setTimeout(() => {
					cardPrefsTimerRef.current = 0;
					outpaintCardPrefsWriteOf(cardStorage(), cardKey, snapshot);
				}, OUTPAINT_CARD_PREFS_DEBOUNCE_MS);
				cardPrefsTimerRef.current = timer;
				return () => clearTimeout(timer);
			}, [cardKey, draft, view, reposition]);
			useEffect(() => {
				if (cardKey === "") return undefined;
				const snapshot = cardSnapshotNow();
				cardPrefsSnapshotRef.current = snapshot;
				flushCardPrefsRef.current = flushCardPrefs;
				outpaintCardPrefsWriteOf(cardStorage(), cardKey, snapshot);
				return undefined;
			}, [cardKey, roundsState]);
			/* 离页兜底：宿主没给 addEventListener（旧宿主 / 离线夹具）就整段跳过，不因此报错。 */
			useEffect(() => {
				const bus = window && typeof window.addEventListener === "function" ? window : null;
				if (!bus) return undefined;
				const onLeave = () => flushCardPrefsRef.current();
				bus.addEventListener("beforeunload", onLeave);
				bus.addEventListener("pagehide", onLeave);
				return () => {
					bus.removeEventListener("beforeunload", onLeave);
					bus.removeEventListener("pagehide", onLeave);
				};
			}, [cardKey]);
			/* t6 复审 F-a（t16 F-g 补最后一块）：【原地卸载】也要结算那一发防抖。上面 draft/视角 那条
			   cleanup 只 clearTimeout —— 它每次键入都会跑，所以不能在那儿 flush（那等于把防抖拆回
			   「每帧立写」）。这条 effect 的 deps 只认 cardKey ⇒ 它的 cleanup 只在卸载 / 换卡时跑，那时把
			   在途的防抖用最新快照同步结算一次（flushCardPrefs 自己会 clearTimeout，不重复写两遍）。
			   为什么必须有：宿主「切会话再回来」走的是把这张卡从树上摘掉，不发 beforeunload / pagehide ⇒
			   300ms 窗内改完参数就切走，原来会丢最后一次改动（docs/0.9.3-t3-client-wiring.md §6.3 承诺的
			   「卸载立写」此前只有离页那半边兑现）。flush 只写盘、不 setState ⇒ 卸载后不会再触发任何 effect。
			   全文件这条 effect 声明【只能有一处】：写两遍功能上幂等但卸载会连写两次，t15 之后的 vet-verify
			   在 V1 窗口里抓到过一份重复插入，套件 §3 的 F-g 形状钉按计数钉死（出现次数 ≠ 1 就红）。 */
			useEffect(() => () => flushCardPrefsRef.current(), [cardKey]);
			/* 0.9.3 ⑦（真机⑦）：逐张实时填入 —— t2 把每张落地图【当场】推上 bus 作业
			   （lib/runtime.js:4230 publishLandedFiles ⇒ job.files 逐次增长；job.attempt:{index,total}
			   给「第几抽 / 一共几抽」，:4303/:4317）。卡片只认自己那一轮的 cardRun：
			   bus 上卡片作业没有 callId / turnId（走 formExec，t2 busJobAttribution 六键都空），
			   拿 callId 当轮次键会把两张卡并成一轮（t2 的 F-B11/B12），所以这里【只按 cardRun】认领。
			   subscribeLive 可能不存在（旧宿主 / 离线夹具），typeof 守卫 + 退订；订阅不通也不影响
			   整排 —— 回执那一路仍会把每一格填上（⑦ 的兜底）。 */
			useEffect(() => {
				if (typeof subscribeLive !== "function") return undefined;
				const listener = (snapshot) => {
					const run = cardRunRef.current;
					if (run === "") return;
					const jobs = snapshot && Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
					for (const job of jobs) {
						if (!job || job.cardRun !== run) continue;
						setRoundsState((current) => outpaintRoundLiveOf(current, run, job.files, job.attempt));
					}
				};
				const unsubscribe = subscribeLive(listener, sessionId);
				return () => {
					if (typeof unsubscribe === "function") unsubscribe();
				};
			}, [sessionId]);
			/* 0.9.3 ③（真机③）：「复位」清掉【这一张卡】的记忆 —— 记忆不能变成关不掉的粘性：
			   删掉 comfyui.outpaint.card.<sessionId>.<callId> 这一条，并把内存里的
			   draft / 视角 / 轮次 / 输入缓冲 / 回执读数一并回到初始（等价于刚挂载的空白卡）。
			   只删这一条：别的预览表（不同 callId）的记忆一字不动（③ 不串卡）。
			   删完上面那条 persist effect 会把【初始值】重新写回同一条键，这是有意的：
			   复位后的卡本来就该是「下次开卡 = 这套初始参数」，而不是「下次开卡又翻出旧记忆」。 */
			const resetCardMemory = () => {
				outpaintCardPrefsClearOf(cardStorage(), cardKey);
				/* t6 复审 F-a：复位是【立写】路径 —— 删掉这一条之后立刻把「复位后的初始快照」写回去，
				   不等 300ms 防抖：否则「点了复位马上切会话 / 刷新」会让上一份旧记忆留在盘上，
				   下次开卡又翻出旧参数（正是 ③ 要避免的那种粘性）。快照用 initialDraft() + 视角复位常量，
				   与下面那串 setX 完全同一套初始值。 */
				const blank = outpaintCardSnapshotOf(
					initialDraft(),
					{ zoom: OUTPAINT_FORM_VIEW_RESET.zoom, panX: OUTPAINT_FORM_VIEW_RESET.panX, panY: OUTPAINT_FORM_VIEW_RESET.panY, fitLock: 0 },
					{ rounds: [], folded: 0 },
				);
				cardPrefsSnapshotRef.current = blank;
				flushCardPrefs();
				setDraft(initialDraft());
				setView({ ...OUTPAINT_FORM_VIEW_RESET });
				/* 0.9.11 R3：「挪裁框」属于这张卡的记忆之一 ⇒ 复位也把它清回默认（关闭），
				   连带那行警示回执一起消失；别的预览表不受影响（同上一条 ③ 的口径）。 */
				setReposition(false);
				setDragNotice(null);
				/* 0.9.5 #8：复位不再写 ref（旧 `fitLockRef.current = 0` 靠「下一趟 render 现算再锁」），
				   改成把「复位发生在哪一档 boardKey + 第几次复位」写进 state ⇒ 下面那颗 useMemo 重算并按
				   当前几何现算锁。只作废当前这一档：之后换原图仍按记忆里的 fit 重新锁，跟旧写法同一顺序。 */
				setFitReset((current) => ({ key: boardKey, n: current.n + 1 }));
				setRoundsState({ rounds: [], folded: 0 });
				setInputBuffer({});
				setGallery(null);
				setGalleryBroken({});
				setSubmitted(null);
				cardRunRef.current = "";
				roundSeqRef.current = 0;
				setNote(cardKey === "" ? "这张卡没有会话/调用标识，本来也没有记忆可清。" : "已清掉这张卡记住的参数、视角与轮次（别的预览表不受影响）。");
			};
			const canvasRef = useRef(null);
			const panRef = useRef(null);
			/* 平移视角（需求②-二 + 0.9.2 ③）：点到画布【任何一处】都走到这里 —— 深灰网格空白与原图内容块
			   吃同一条 pan 路径（内容块不再改四边，改尺寸只用手柄）；尺寸框的六枚手柄与缩放手柄的 beginDrag
			   仍然先 stopPropagation，两条拖不打架。指针捕获与钳位都固定在【视口】元素 canvasRef 上
			   （不再取 event.currentTarget：点在内容块上时那是内层元素，量出来的宽高不是视口）。
			   钳位用实测 clientWidth / clientHeight（视口宽随卡片宽度走，不在 JS 里硬编）。光标态复用 dragging。 */
			const beginPan = (event) => {
				if (submitting || !vg) return;
				event.stopPropagation();
				if (typeof event.preventDefault === "function") event.preventDefault();
				const node = canvasRef.current;
				const pointerId = outpaintNumOf(event.pointerId, null);
				if (node && pointerId !== null && typeof node.setPointerCapture === "function") {
					try {
						node.setPointerCapture(pointerId);
					} catch (error) {
						void error;
					}
				}
				panRef.current = {
					pointerId,
					startX: outpaintNumOf(event.clientX, 0),
					startY: outpaintNumOf(event.clientY, 0),
					baseX: view.panX,
					baseY: view.panY,
					node,
					box: {
						width: outpaintNumOf(node && node.clientWidth, vg.view.width),
						height: outpaintNumOf(node && node.clientHeight, vg.view.height),
					},
				};
				setDragging("pan");
			};
			const movePan = (event) => {
				const pan = panRef.current;
				if (!pan || !vg) return;
				event.stopPropagation();
				if (pan.pointerId !== null && outpaintNumOf(event.pointerId, null) !== pan.pointerId) return;
				const dx = outpaintNumOf(event.clientX, 0) - pan.startX;
				const dy = outpaintNumOf(event.clientY, 0) - pan.startY;
				const clamped = outpaintPanClampOf({ x: pan.baseX + dx, y: pan.baseY + dy }, vg.view, pan.box);
				setView((current) => (current.panX === clamped.x && current.panY === clamped.y ? current : { ...current, panX: clamped.x, panY: clamped.y }));
			};
			const endPan = (event) => {
				const pan = panRef.current;
				if (!pan) return;
				if (event) event.stopPropagation();
				const node = pan.node;
				if (node && pan.pointerId !== null && typeof node.releasePointerCapture === "function") {
					try {
						node.releasePointerCapture(pan.pointerId);
					} catch (error) {
						void error;
					}
				}
				panRef.current = null;
				setDragging("");
				/* t6 复审 F-a：pointerup 是防抖的兜底结算点 —— 平移每帧走防抖，抬手这一下把在途那一发
				   立即写掉（这一轮写的还是【已提交】的那份快照；若这一帧又改了 state，紧接着的 effect
				   会重新起表再写一次，两头都不会丢）。 */
				flushCardPrefs();
			};
			/* 放大 / 缩小 / 复位视角（需求②-二）：只动 view，一次都不碰 draft，也就一个扩图参数都不发。
			   缩放之后把 pan 重新钳一次，免得放大后内容停在视野外；复位 = 默认缩放 + pan 归零，
			   配合视角层那个 left/top:50% 就是「居中」，不需要知道视口像素宽。 */
			const zoomBy = (direction) => {
				setView((current) => {
					const zoom = outpaintZoomStepOf(current.zoom, direction);
					const measured = canvasRef.current;
					const box = {
						width: outpaintNumOf(measured && measured.clientWidth, 0),
						height: outpaintNumOf(measured && measured.clientHeight, 0),
					};
					const ratio = current.zoom > 0 ? zoom / current.zoom : 1;
					const content = vg ? { width: Math.round(vg.view.width * ratio), height: Math.round(vg.view.height * ratio) } : { width: 0, height: 0 };
					const clamped = outpaintPanClampOf({ x: current.panX, y: current.panY }, content, box);
					return { zoom, panX: clamped.x, panY: clamped.y };
				});
			};
			/* 0.9.2 ⑤：复位 = 回到「按当前画布首算一次 fit」的基准（锁放开，下一渲染重新锁）+ zoom 1 + pan 0。
			   这是用户能主动改屏幕尺度的另一个入口。
			   0.9.5 #8：「锁放开」这一步以前是 render 外把 ref 清零、下一趟 render 里现算再锁；现在把复位档位
			   写进 fitReset，同一趟 render 的 useMemo 就按当前几何现算 fit0 ⇒ 下一趟直接锁到新基准，数字不变。 */
			const resetView = () => {
				setFitReset((current) => ({ key: boardKey, n: current.n + 1 }));
				setView({ ...OUTPAINT_FORM_VIEW_RESET });
			};
			/* 0.9.11 R3（队长裁定 D2 = 方案 ii）：那颗「挪裁框」开关的落点。它只动一个【交互布尔】+
			   一句人话：不碰 draft、一个扩图参数都不发、不请求服务端 —— 与 ＋/－/复位视角 同一类控件。
			   顺手清掉上一拖留下的那行警示回执（它讲的是【上一次拖动】的结果，开关都改了还挂着会读成
			   「还在生效」）。开关值随这张卡的快照存一个键（见 outpaintCardSnapshotOf / RestoreOf），
			   默认打开（0.9.11 复测③ D5 翻态）⇒ 这两档按住原图块 = 挪裁框；这一枚关掉才退回 0.9.3 ②
			   「这两档按住原图 = 平移，不跨档」那条老语义（关掉态在纯函数层钉着：
			   tests/outpaint_form_fixture_test.cjs:1088 / :1091-1092、tests/verify-0.9.3-client.mjs:1488、
			   tests/verify-0.9.11-rework.mjs §5b:366、tests/verify-0.9.11-retest.mjs §C4）。 */
			const toggleReposition = () => {
				const next = reposition !== true;
				setReposition(next);
				setDragNotice(null);
				setNote(next
					? "已打开「挪裁框」：在「目标比例」「目标分辨率」两档按住原图块拖 = 把目标裁框在原图里挪位置（每一轴两条边距之和守恒 ⇒ 目标画布尺寸一个像素不变），第一拖会把那一行控件表切到「固定像素」并在预览区下方明说。不想挪就把这一枚关掉，那一发交回「平移视角」。"
					: "已关掉「挪裁框」：「目标比例」「目标分辨率」两档按住原图块交回「平移视角」（0.9.3 ② 的老语义；0.9.11 复测③ 起这一枚默认是【打开】的，关掉只是这一张卡里退回平移，刷新后会回到打开）；要自己定四边就用「固定像素」那一档，或者再点这一枚开关。");
			};
			/* 开发模式（需求②-①）：说明 / debug / notes 这类长解释句默认不显示，只在开发模式下出现。
			   两个入口：工具参数带 debug（与 comfy_outpaint 的 debug 旗标同一形状），
			   或宿主注入 window.__dshComfyDevMode（真机验收 / 排障时手动打开）。 */
			const devMode = outpaintFormDevModeOf(args) || (typeof window !== "undefined" && window.__dshComfyDevMode === true);
			/* 需求②-九的方向标识先在这里算好（与状态行「四边 L… R… T… B…」同一份 preview.pads，不另起一张表）；
			   t4 的控件表把标识挂到行标签上时直接复用这一份。 */
			const directionLabel = preview && preview.pads ? outpaintDirectionOf(preview.pads) : "";
			/* t41-2) 服务端签得出原图 URL（source.url 非空）就把预览里的「原图」文字换成真图；签不出
			   （image 是相对路径 / BMP 不在白名单 / 读不出文件头）保留带尺寸标注的占位框，不会白屏。
			   拖拽仍挂在外层 data-outpaint-source-box 上，img 自己 pointerEvents:false 不抢事件。 */
			/* t51：URL 非空但读不进来（改过 → 400 / 票里的路径已不在根内 → 也是 400 / 读不了 → 503）时 srcBroken
			   为真 ⇒ 这一格回落成「原图」占位（与签不出 URL 时同一视觉），状态行给一句三态都兜住的
			   真话，并把「重试」按钮放行（见下面状态行里那个 data-outpaint-retry 按钮）。整张卡【不】进错误态：参数、几何、
			   提交、其他状态行照旧可用 —— 失效的只是那张预览图的字节。 */
			const srcBroken = assetMediaBrokenOf(srcBrokenMap, board.sourceUrl);
			/* 0.9.2 ④：ready 但 URL 铸不出来时的那句「为什么」（纯函数一份口径，状态行与占位框都用它）。 */
			const sourceIssue = outpaintSourceIssueOf(board, srcBroken);
			/* 0.9.1 需求②-三：原图块里渲染【真原图】，URL 只认 board.sourceUrl（服务端在同一张票上签的
			   source.url，字节走 GET /comfyui/outpaint/source；绝不走 /assets/raw —— 桌面上的原图不在托管根里）。
			   尺寸按 vg.sourceInStage = 模型像素 × fit × zoom，跟这块框的边框同一份数字。
			   签不出 URL（sourceUrl 为空）或读不进字节（srcBroken）都回落成带尺寸的占位块 + 状态行一句真话，
			   所以「白色空块」这一种观感在这里不存在：画布恒定深灰，占位块 transparent + 白字。 */
			/* 0.9.3 t17 P7：图框改由 vg.ghost 定尺寸（原图块已搬到 frame 层）。outpaintSourceImgPropsOf
			   只用 box 的 width/height（不写 left/top ⇒ 定位由父元素负责），vg.ghost 与旧的 vg.sourceInStage
			   宽高本来就相同，所以这张 <img> 的像素尺寸一个字没变，只是不再经由 stage 坐标系解释。 */
			const sourceImg = outpaintSourceImgPropsOf(board.sourceUrl, vg ? vg.ghost : null, {
				onError: outpaintMarkSrcBrokenOf(board.sourceUrl, setSrcBrokenMap),
				onLoad: outpaintClearSrcBrokenOf(board.sourceUrl, setSrcBrokenMap),
			});
			/* ghost 层（stage 底下那整块原图）挂【同一张票、同一个 URL】，不另签第二张；
			   srcBroken 时两层都不放图，免得出现两个破图图标。淡出仍由外层 OUTPAINT_FORM_GHOST_OPACITY 统一压，
			   图片自己不另设透明度（那条 ≤0.5 的闸也就仍然钉在一处）。 */
			const ghostImg = srcBroken ? null : outpaintSourceGhostPropsOf(board.sourceUrl, vg ? vg.ghost : null);
			/* ===== t5：拖拽只换算位移，几何仍由 outpaintPreviewOf 一份说了算 ==============
			   约定：pointerdown 时把当时的 preview / mode / scale / snap 快照进 ref，之后每次
			   move 都从**快照** + 累计位移算出绝对值写回 draft（不是增量累加，所以掉帧、重复事件、
			   丢一次 up 都不会漂移）；move 合并进一帧 rAF。监听器只挂在被拖的那个元素上（React
			   props），不新增全局监听；卸载时取消待执行的 rAF。 */
			const dragRef = useRef(null);
			const rafRef = useRef(0);
			const applyDragFrame = () => {
				const drag = dragRef.current;
				if (!drag || !(drag.fit > 0)) return;
				const delta = { x: drag.dx / drag.fit, y: drag.dy / drag.fit };
				const raw = drag.kind === "body"
					? outpaintBodyDragOf(drag.preview, drag.mode, delta, drag.snap, drag.range, drag.reposition)
					: drag.kind === "scale"
						? outpaintScaleDragOf(drag.preview, drag.source, drag.scale, delta, drag.snap)
						: outpaintFrameDragOf(drag.preview, drag.mode, drag.edge, delta, drag.snap);
				/* 0.9.3 ②⑧：三枚拖法过【同一条】落点写回口径（outpaintDragPatchOf），卡片不再各写一套：
				   · body（按住原图块）= 同时改四边，zoom / pan 一个字都不动（T1 §2 C7a-c：每轴总量守恒，
				     负 pad 保号）；目标比例 / 目标分辨率档返回 null ⇒ 那一档里按住原图块本来就是平移
				     （分流在按下那一刻做，见 beginSourceDrag —— 绝不在写回这步偷偷改 mode，队长裁定 6）；
				   · scale（原图右下角）= 只改原图大小：固定像素档把缩掉/长出来的量按【画布守恒】分摊回
				     四边（⑧ 的另一半），目标分辨率档把留空的两格定格 ⇒ 框里读数逐值不变、四边吸收；
				   · frame（尺寸框六枚手柄）语义一字未改。 */
				const routed = outpaintDragPatchOf(drag.kind, drag.mode, drag.preview, drag.draft, raw, drag.range);
				commitDragPatch(routed);
			};
			/* 0.9.3 t17 A：routed → draft 的【唯一】写回入口。applyDragFrame（三枚拖法）与
			   「原图大小」滑条都从这里过，所以「拖手柄」与「拖滑条」得到的四边必然同值
			   （滑条那一路见 patchScaleAbsorb：它只把 scale 换成手柄同形状的落点 patch，公式不复制）。
			   0.9.1 验收 2/3 的两条人话（换档 / 向内裁）原样留在这里，一条都不少。 */
			const commitDragPatch = (routed) => {
				if (!routed) return;
				/* 需求②-七：拖拽也是「用户动过」，所以记一笔 touched；需求②-六：拖四边 / 拖角改的是
				   四边或目标尺寸，档位跟着 result.patch.mode 走（只有 frame 那一路可能 switched）。 */
				touchedRef.current.mode = true;
				setDraft((current) => ({ ...current, ...routed.patch }));
				if (routed.switched) {
					const switchedText = `这一档的字段在线上表达不了刚才的改动（只装得下按钮档 + MP，或四边比例超 0–3），已把控件表切到「${OUTPAINT_FORM_MODE_LABELS[routed.patch.mode]}」，参数照旧可读。`;
					setNote(switchedText);
					/* 0.9.11 R3（用户 2026-12-24 验收③「右下角手柄无法调整」）：这一句以前【只】进上面那行
					   灰字 note —— 它离预览区远、颜色淡，用户看不到，于是把「手柄在看得见的位置之外」这一动
					   读成手柄失灵。现在同一件事在预览区下方以警示色单独成行（与「向内裁」那行同一处同一色）。
					   挪裁框那一发要说的不是「线上表达不了」而是另一笔账：目标画布没动，只是四边从
					   内核居中派生变成用户手里的四个显式数（每轴两条边距之和守恒 ⇒ 画布尺寸不变）。 */
					setDragNotice(routed.reposition === true
						? {
							kind: "reposition",
							text: `已按「挪裁框」把裁框在原图里挪好：目标画布尺寸一个像素没动（每一轴两条边距之和守恒），控件表切到「${OUTPAINT_FORM_MODE_LABELS[routed.patch.mode]}」——这一档的四边本来是内核居中派生的，现在变成你手里的四个显式数。不想挪就把开关关掉，那一发回到「平移视角」。`,
						}
						: { kind: "switched", text: switchedText });
				}
				else if (routed.overflow) setNote("原图已经比目标框大了：四边转成向内裁（负数），目标框不会跟着原图走 —— 这就是 0.9.3 ⑧ 要的「拖原图不许把目标读数拖着走」；想要留白请把缩放柄或滑条往回拖。");
			};
			/* 0.9.3 t17 A：「原图大小」滑条 = 与右下角手柄同一个效果入口（真机第三批 A）。
			   之前它直接 patch({scale}) ⇒ 四边锁死、目标画布被原图带着缩（视图乱跳）。
			   现在：滑条值 → outpaintScaleSetPatchOf（手柄同形状的落点）→ outpaintDragPatchOf("scale")
			   → commitDragPatch。固定像素 / 固定比例档四边吸收、目标分辨率档定格留空两格，
			   与手柄路径逐值一致（§15 现场钉：0.45→0.60 后目标读数一字不变、pads 与
			   outpaintScalePadsOf 同值、也与手柄落在同一 scale 时同值）。 */
			const patchScaleAbsorb = (value) => {
				if (!preview || submitting) return;
				const raw = outpaintScaleSetPatchOf(preview, board.source, value);
				commitDragPatch(outpaintDragPatchOf("scale", draft.mode, preview, { mode: draft.mode, width: draft.width, height: draft.height }, raw, padWindow()));
			};
			/* 0.9.3 ②（真机②）：按住原图块【改四边】—— 这条链路 0.9.2 ③ 刻意摘掉过（当时的问题是
			   「拖十像素把被裁的图抹回来 + 顺手把档位翻成固定像素」，见下面 source-box 那段旧注释）。
			   用户 0.9.3 明确要求加回来，但语义钉死成「同时改四边」，不是平移：
			   位移按 outpaintBodyDragOf 分摊到对侧（每轴总量守恒、负 pad 保留符号、夹在边距窗口内），
			   视角（zoom / pan / 锁住的 fit）完全不动。
			   分档：固定像素 / 固定比例档走 body 拖；目标比例 / 目标分辨率档四边是派生值写不进去 ⇒
			   那两档按住原图块仍是平移（不跨档）。
			   手柄命中优先按【DOM 顺序】保证，不靠 z-index 猜：尺寸框的六枚边手柄与原图右下角的
			   缩放柄都在原图块【之后】渲染 ⇒ 同一落点上手柄在上层、先吃掉 pointerdown（T1 §2 C9 现场验过），
			   原图块只在没被手柄压住的区域接事件；拖深灰空白照旧走画布的 beginPan。 */
			const beginSourceDrag = (event) => {
				/* 只有 pixels 档能写四边（④ 之后「固定比例」行的 mode 也是 "pixels" —— 它写同一份 pads）。
				   "ratio" 这个旧 UI 档在 0.9.3 没有任何入口能进入（uiModeOf 不再返回它、ROW_MODE 不再映射它），
				   万一从旧快照/旧 board 带进来，outpaintBodyDragOf 会返回 null ⇒ 这里直接退回平移，
				   不在拖动里跨档（队长裁定 6）。 */
				/* 0.9.11 R3（队长裁定 D2）+ 复测③：上面那句「那两档按住原图块仍是平移」只在用户把
				   「挪裁框」这一枚【关掉】时才成立。开关打开 ⇒ 这两档也走 body 拖（四边写回 + 那一行切到「固定像素」，
				   切档由 commitDragPatch 明说）；开关关着 ⇒ 这一行与 0.9.3 逐字节同义。
				   复测③ 之前默认是关的（0.9.3 ② 摘掉这条链路的理由：拖十像素把被裁的图抹回来 + 顺手改档，
				   对没打算挪裁框的用户是坑）；复测③ 用户明确要「选中目标宽高比后能按住原图主体挪裁框」，
				   于是默认翻成打开（翻态只发生在 useState 初值那一处，纯函数语义与关掉后退回平移都没动），
				   代价是这两档的拖动会显式切到「固定像素」行 —— 由 commitDragPatch 当场说清。 */
				if (draft.mode === "pixels" || reposition === true) return beginDrag("body", "")(event);
				return beginPan(event);
			};
			const beginDrag = (kind, edge) => (event) => {
				/* 0.9.1：闸与分母都改看 viewFit（= fit × zoom），不是 fit 单独一档 —— 放大视角之后
				   拖四边 / 拖角 / 拖缩放，落点换算与不放大时一致（同样的手位移 = 同一档模型像素），
				   而写回的仍然是同一批 draft 字段 ⇒ 提交 body 的语义与 0.9.0 完全一致。 */
				if (!preview || !(viewFit > 0) || submitting) return;
				/* 验收 7：不冒泡到宿主（会话流的滚动/选中/拖放都会被这一步截掉），并阻止默认（文本选中、
				   图片原生拖拽）；touch-action:none 在 style 里，触屏的滚动手势因此不会跟手打架。 */
				event.stopPropagation();
				if (typeof event.preventDefault === "function") event.preventDefault();
				const node = event.currentTarget;
				const pointerId = outpaintNumOf(event.pointerId, null);
				if (node && pointerId !== null && typeof node.setPointerCapture === "function") {
					try {
						node.setPointerCapture(pointerId);
					} catch (error) {
						void error;
					}
				}
				dragRef.current = {
					kind,
					edge: edge || "",
					pointerId,
					startX: outpaintNumOf(event.clientX, 0),
					startY: outpaintNumOf(event.clientY, 0),
					dx: 0,
					dy: 0,
					fit: viewFit,
					preview,
					mode: draft.mode,
					scale: draft.scale,
					snap: draft.snap,
					source: board.source,
					/* 0.9.3 ②⑧：按下那一刻把【夹取窗口】和两格目标宽高快照进拖拽上下文 ——
					   整次拖动都用同一份窗口（board 的 padWindow 比 ±3000 更紧），
					   缩放落点重算四边（outpaintScalePadsOf）与「目标分辨率档把留空两格定格」
					   （outpaintScaleFreezeCanvasOf 读 draft.width/height）都靠它；
					   不这么钉的话，同一次拖动里两个 rAF 会拿不同真源，框会抖。 */
					range: padWindow(),
					draft: { mode: draft.mode, width: draft.width, height: draft.height },
					/* 0.9.11 R3：按下那一刻把「挪裁框」也钉进上下文（与 mode / range 同一份快照口径：
					   整次拖动语义不变，中途用户去点那枚开关不会把正在拖的这一发改性）。 */
					reposition: reposition === true,
					node,
				};
				setDragging(edge ? `${kind}:${edge}` : kind);
			};
			const moveDrag = (event) => {
				const drag = dragRef.current;
				if (!drag) return;
				event.stopPropagation();
				if (drag.pointerId !== null && outpaintNumOf(event.pointerId, null) !== drag.pointerId) return;
				drag.dx = outpaintNumOf(event.clientX, 0) - drag.startX;
				drag.dy = outpaintNumOf(event.clientY, 0) - drag.startY;
				drag.live = { x: drag.dx, y: drag.dy };
				if (rafRef.current) return;
				rafRef.current = window.requestAnimationFrame(() => {
					rafRef.current = 0;
					applyDragFrame();
				});
			};
			const endDrag = (event) => {
				const drag = dragRef.current;
				if (!drag) return;
				if (event) event.stopPropagation();
				if (rafRef.current) {
					window.cancelAnimationFrame(rafRef.current);
					rafRef.current = 0;
				}
				drag.dx = outpaintNumOf(event && event.clientX, drag.startX + drag.dx) - drag.startX;
				drag.dy = outpaintNumOf(event && event.clientY, drag.startY + drag.dy) - drag.startY;
				applyDragFrame();
				const node = drag.node;
				if (node && drag.pointerId !== null && typeof node.releasePointerCapture === "function") {
					try {
						node.releasePointerCapture(drag.pointerId);
					} catch (error) {
						void error;
					}
				}
				dragRef.current = null;
				setDragging("");
				/* t6 复审 F-a：同上，拖四边 / 拖角 / 拖边框的落点每帧走防抖，抬手这一下立结算。 */
				flushCardPrefs();
			};
			/* 0.9.3 ②：原图块这一层现在可能装着【两种】拖 —— 固定像素 / 固定比例档的 body 拖（改四边），
			   和目标比例 / 目标分辨率档退回的平移（beginSourceDrag 在按下那一刻只启动其中一种）。
			   dragRef 与 panRef 各查各的，没启动那一半是安全空转（movePan / endPan 自己 return），
			   所以这里把两条 move/up 串起来，而不是让这一层只能服务一种拖。 */
			const sourcePointerMove = (event) => {
				moveDrag(event);
				movePan(event);
			};
			const sourcePointerEnd = (event) => {
				endDrag(event);
				endPan(event);
			};
			// 验收 7：没有全局监听，所以只需要收掉这一张卡自己排的那一帧 rAF。
			useEffect(() => () => {
				if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
				rafRef.current = 0;
			}, []);
			/* F8 + R2 + t16：三种拦法都在提交前说清楚，不让用户空跑一趟 GPU 或等一次 422/400。 */
			const zeroExtension = outpaintZeroExtensionOf(draft);
			/* t41：这里只剩四种原因（image / sessionId / preview.blocked / 零外扩）。旧的第二条
			   （以「参数里没交工作流」为由拦下提交）已删：服务端 t40 会解析 ★ 条目，卡片拦它就是谎报。
			   原因串本身挪进纯函数 outpaintBlockedReasonOf，fixture 能直接跑（也断言 workflow 缺席不影响它）。 */
			const blockedReason = outpaintBlockedReasonOf({
				image,
				sessionId,
				preview,
				zeroExtension,
				modeLabel: OUTPAINT_FORM_MODE_LABELS[draft.mode],
			});
			const submitOutpaint = async (roundNote) => {
				if (submitting) return;
				if (blockedReason !== "") {
					setNote(blockedReason);
					return;
				}
				/* 0.9.3 ⑤⑦（真机⑤⑦）：每一次提交 = 内联画廊里【新开的一轮】，旧轮一个字都不删。
				   轮次键 = 自己造的 cardRun：t2 把 cardRun 加进 run body 白名单（OUTPAINT_RUN_FIELDS
				   / OUTPAINT_CARD_RUN_PATTERN，lib/outpaint.js:2104/:2116），回执原样回显 payload.cardRun
				   （:596），在飞的 bus 作业也带同名 cardRun + attempt:{index,total}（lib/runtime.js:4303/:4317），
				   每张落地图【当场】推上 bus（:4230 publishLandedFiles ⇒ job.files 逐次增长）⇒
				   提交那一刻先按 count 摆 N 个占位格，之后按 slot=attempt.index 逐格填。
				   轮次键【不能】拿预览 callId：卡片那条链路走 formExec，exec 上没有 callId/turnId，
				   按 callId 认领会把两张卡并成同一轮（t2 契约里的 F-B11/B12）。
				   造号不用 Math.random（callId-r{序号}-{时间戳}，纯函数 outpaintCardRunOf）⇒ 夹具可复现。 */
				/* 0.9.3 t17（真机截图里那七行「第 1 轮」的去重面）：卡内记忆按 cardKey 共享，
				   宿主把同一张卡重挂（或同一份 props 挂了两份实例）时，两边各自 append 就会写出
				   同 cardRun / 同 seq 的多行，而且新实例的 roundSeqRef 从 0 起跳 ⇒ 又全是「第 1 轮」。
				   提交前先把【盘上那份】并进内存（同 cardRun 只留填得更满的那一行），再把 roundSeqRef
				   播种到并集里的最大 seq ⇒ 无论第几次重挂，seq 都单调递增。
				   必须在 flushCardPrefs() 之前读盘：先写后读的话盘 == 内存，合并就成了空操作。 */
				const diskRounds = outpaintCardRestoreOf(outpaintCardPrefsReadOf(cardStorage(), cardKey));
				if (diskRounds) {
					setRoundsState((current) => outpaintRoundMergeOf(current, diskRounds.rounds, OUTPAINT_CARD_ROUND_LIMIT));
					for (const round of (Array.isArray(diskRounds.rounds?.rounds) ? diskRounds.rounds.rounds : [])) {
						if (outpaintNumOf(round.seq, 0) > roundSeqRef.current) roundSeqRef.current = outpaintNumOf(round.seq, 0);
					}
				}
				const seq = roundSeqRef.current + 1;
				const cardRun = outpaintCardRunOf(callId, seq, Date.now());
				roundSeqRef.current = seq;
				cardRunRef.current = cardRun;
				/* t6 复审 F-a：提交是【立写】路径 —— 先把在途的 draft 防抖结算掉（这一轮要交的参数当场落盘，
				   不等 300ms），紧接着下面那次 setRoundsState 由轮次 effect 立即再写一次（带上新开的那一轮）。 */
				flushCardPrefs();
				const roundTotal = outpaintClampOf(outpaintNumOf(draft.count, 1), OUTPAINT_FORM_COUNT_MIN, OUTPAINT_FORM_COUNT_MAX, 1);
				setRoundsState((current) => outpaintRoundAppendOf(current, outpaintRoundOf(cardRun, seq, outpaintRoundParamsOf(draft, preview), roundTotal), OUTPAINT_CARD_ROUND_LIMIT));
				setSubmitting(true);
				setNote(roundNote || "");
				try {
					/* F2/F3：提交体只带**激活档**那一族的字段（固定像素→padsPx、固定比例→ratios、
					   目标比例→ratio+mp、目标分辨率→width+height），非激活档的 draft 值一个都不进 body，
					   所以别的档里越界的数（例如分辨率 99999）不会伤到这次提交；mode 走
					   OUTPAINT_FORM_WIRE_MODE，线上只出现 pixels / ratio / resolution 三个词。
					   0.9.3 ④：固定比例那一行现在也写整数 pads ⇒ 线上永远发 padsPx（队长裁定 8：
					   服务端 B5c 已证两种写法等价，少一条换算路径）。cardRun 是第四个新增字段。 */
					const outcome = await jsonPostStatus(OUTPAINT_FORM_RUN_ROUTE, outpaintRunBodyOf({ sessionId, cwd, workflow: outpaintWorkflowNameOf(board.workflow, workflow), image }, draft, board.source, cardRun));
					const data = outcome.data;
					if (!outcome.ok) {
						const reason = (data && data.error) || "插件没给出可读的 error 字段";
						setNote(`提交失败（HTTP ${outcome.status}）：${reason}`);
						/* 0.9.3 ⑦：整轮失败【不重建整排】—— 只把还没落图的格子标失败并写服务端原话，
						   已经实时填上的格子留着（t2 的 slots 行里失败抽也占一行 ok:false）。 */
						setRoundsState((current) => outpaintRoundFailOf(current, cardRun, `HTTP ${outcome.status}：${reason}`));
						setGallery({ ...outpaintGalleryStateOf(data), error: `这次提交失败（HTTP ${outcome.status}）：${reason}` });
						return;
					}
					const size = data && data.canvas ? `${data.canvas.width}×${data.canvas.height}` : "—";
					setSubmitted({ canvas: size, latent: data && data.latent ? `${data.latent.width}×${data.latent.height}` : "—", pads: data && data.padsPx ? `L${data.padsPx.left} R${data.padsPx.right} T${data.padsPx.top} B${data.padsPx.bottom}` : "节点自算", files: Array.isArray(data.files) ? data.files.length : 0, notes: Array.isArray(data.notes) ? data.notes : [] });
					/* 0.9.1 需求③：本次产物当场进卡片下方的内联画廊（不等会话流里的缩略图、也不需要重开卡）。
					   0.9.3 ⑤⑦：这条数据现在按【轮次 + 槽位】落 —— payload.slots 每行 {slot,attemptIndex,
					   files,ok,error?}（lib/runtime.js:4248 buildOutpaintSlots，三个号同源），
					   slots 缺失（旧服务端 / null）就退回整排 files，占位宽度按 job.attempt.total。
					   跟会话流那份回合尾画廊仍各走各的数据源。 */
					setGallery(outpaintGalleryStateOf(data));
					setRoundsState((current) => outpaintRoundReceiptOf(current, cardRun, data));
					setNote("");
				} catch (error) {
					const reason = `提交失败（网络）：${(error && error.message) || error}`;
					setNote(reason);
					/* 失败态也要在画廊位置说一句人话，而不是让那块区域空着让人以为没跑。 */
					setRoundsState((current) => outpaintRoundFailOf(current, cardRun, reason));
					setGallery({ files: [], debugFiles: [], error: `这次提交失败：${(error && error.message) || error}` });
				} finally {
					setSubmitting(false);
				}
			};
			/* 0.9.3 ⑥（真机⑥）：「再次重抽」「改变提示词重抽」挪到「生成扩图」旁边（同一行），
			   语义按队长裁定 3 钉死，两条都只在【本卡】里走 submitOutpaint：
			   · 再次重抽 = 用当前 draft 原样再提交一次（新 cardRun、不带 seed ⇒ 服务端 seed 白名单
			   不给就随机；t2 已实现），产出进上面那条轮次模型，旧轮保留；
			   · 改变提示词重抽 = 只把焦点交给卡内提示词框（改完按「生成扩图」= 又一轮）。
			   这里刻意【不】用会话尾那两条链路（client/index.js:7440-7521 的 ComfyRetryActions）：
			   「改变提示词重抽」在那里是直发那条预设「优化提示词后再次生成」消息走模型，「再次重抽」是
			   打插件那条直跑重试路由重放【模型那次调用】—— 卡片自己 POST /comfyui/outpaint/run 的 run
			   不进 retryStore（T1 §6 探针），点它只会把模型上一次调用再跑一遍，产物进会话流回合尾画廊、
			   不进卡内，还多出一份重复。卡内因此【不得】出现那条直跑重试路由的调用，也不得 sendUser。
			   注入机制的回答（写进 t3 报告）：扩图结果并没有「统一方案注入在会话结尾」——
			   三条路各走各的：① 工具结果卡内联（slots.inject("conversation.chat.node")，本卡就是它）、
			   ② 回合尾画廊（turnTail 两处：ComfyRetryActions + ComfyTurnGallery，按 turnId 聚合）、
			   ③ live 产物（全插件唯一那条 /comfyui/progress 进度 SSE 长连接 → ComfyLive*，不进会话流；连接持有者是 :1617 的模块级 store，卡片这段不自己连）。
			   本卡的轮次画廊只按 cardRun 卡内显示，不给 run 盖 turnId（队长裁定 2），所以回合尾不会重复显示。 */
			const promptRef = useRef(null);
			const redrawSame = () => {
				void submitOutpaint("再次重抽：按当前参数再抽一轮，上一轮的图留在下面。");
			};
			const redrawPrompt = () => {
				const node = promptRef.current;
				if (node && typeof node.focus === "function") {
					try {
						node.focus();
					} catch (error) {
						void error;
					}
				}
				setNote("焦点已交给「扩图提示词」：改完按「生成扩图」就是新的一轮，旧轮保留。");
			};


			/* 0.9.1 需求②-六（取消切档）：四档标签不再是可点的 radio —— 它只是这一行的名字。
			   0.9.3 ⑨（真机⑨）：「固定像素」「固定比例」这两行【连激活态也没有了】—— 它们不再是两个档，
			   而是同一套几何的两个显示（④：改哪一边都写同一份整数 pads），所以「哪一行是生效档」
			   这个问题对这两行根本不存在：不再渲染 data-outpaint-row-active、不给激活样式（那圈主题描边），
			   只保留 SETTINGS 风格的行名与可读性。
			   队长裁定 9 的边界：另外两行（目标比例 / 目标分辨率）仍是【独立档】，
			   它们的 engaged/selected 语义原样保留（点比例 chip、拖 MP、改目标宽高仍会把生效档切过去，
			   行标签仍会亮），所以下面只把 pixels / ratio 两行排除在激活态之外，不改别的行。
			   R4（t15 复核）保留：title 讲清这一档在线上发什么字段。 */
			const rowLabel = (mode) => {
				const state = outpaintButtonStateOf(engagedOf("mode"), draft.mode === mode);
				const plain = mode === "pixels" || mode === "ratio";
				return h(
					"span",
					{
						"aria-disabled": "true",
						"aria-label": `扩图方式：${OUTPAINT_FORM_MODE_LABELS[mode]}（改这一行的值就用这一档，不必点标签）`,
						title: `${OUTPAINT_FORM_MODE_LABELS[mode]} · ${OUTPAINT_FORM_MODE_HINTS[mode]} · 线上 mode=${OUTPAINT_FORM_WIRE_MODE[mode]}${mode === "ratio" ? "（0.9.3 ④：和固定像素是同一套几何的两个显示，写同一份 pads，线上发 padsPx）" : mode === "pixels" ? "（0.9.3 ④：和固定比例是同一套几何的两个显示，写同一份 pads，线上发 padsPx）" : ""}`,
						"data-outpaint-mode": mode,
						/* 0.9.3 ⑨：这两行【连属性都不出现】—— 不是把 true 改成 false 留着，
						   而是让「有没有激活态」这件事在 DOM 上就不存在（夹具钉的就是缺席）。 */
						...(plain ? {} : { "data-outpaint-row-active": state === "active" ? "true" : "false" }),
						style: plain || state !== "active" ? OUTPAINT_FORM_RADIO_STYLE : OUTPAINT_FORM_RADIO_ACTIVE_STYLE,
					},
					h("span", { style: { fontWeight: 600 } }, OUTPAINT_FORM_MODE_LABELS[mode]),
					h("span", { style: { display: "block", fontSize: "11px", opacity: 0.75, fontWeight: 400 } }, OUTPAINT_FORM_MODE_HINTS[mode]),
				);
			};
			/* 0.9.1 需求②-九：四边输入框各挂一个边标识。DOM 顺序 = 线上 padsPx 的顺序（左 / 右 / 上 / 下），
			   与读数「L… R… T… B…」和画板节点 49.左/右/上/下 一致；输入框自己的 aria-label 已经带方向，
			   所以这个纯装饰标识对读屏隐藏，免得同一个方向被读两遍。 */
			const edgeTag = (edge) =>
				h(
					"span",
					{
						key: `edge-${edge}`,
						"data-outpaint-edge": edge,
						"aria-hidden": "true",
						title: `${OUTPAINT_FORM_EDGE_LABELS[edge]}侧 · 线上 padsPx.${edge}`,
						style: OUTPAINT_FORM_EDGE_TAG_STYLE,
					},
					OUTPAINT_FORM_EDGE_LABELS[edge],
				);
			/* 0.9.1 需求②-六：比例按钮任何时候都能点（点了就把生效档切到目标比例 + 选这个比例），
			   0.9.0 那句「先点亮目标比例这一行才能选」的禁用条件随之取消。
			   需求②-七：开局（用户没动过比例）默认那格不高亮 ⇒ 初始态与非激活态同一份样式；
			   用户点过之后选中那格才实心全黑（描边两态一致，差异只在填充）。 */
			const ratioButton = (token, index) => {
				const state = outpaintButtonStateOf(engagedOf("ratio", index), draft.ratio === token);
				return h(
					"button",
					{
						key: token,
						type: "button",
						onClick: () => patch(ratioChipPatch(token)),
						style: state === "active" ? OUTPAINT_FORM_BUTTON_ACTIVE_STYLE : OUTPAINT_FORM_BUTTON_STYLE,
						"aria-pressed": state === "active" ? "true" : "false",
						/* R4：比例按钮的 title 讲清「按谁算面积」以及 MP 只在这一档起作用；
						   拖尺寸框换算出的自由比例（如 13:23）不在这七个按钮里，届时全都不高亮。 */
						title: `目标比例 ${token} · 面积按 MP ${draft.mp}（≈${Math.round(draft.mp * 100) / 100}MP）· 提交发 ratio + mp · 点一下生效档就是目标比例${draft.ratio === token ? " · 当前比例" : ""} · 0.9.11 复测③：点这一枚先把【当前生效画布】的面积收养成 MP 再换形状（不再拿滑条上那个陈旧值开面积），四边与「目标分辨率」两格同时跟着联动`,
					},
					token,
				);
			};
			const slider = (value, min, max, step, onInput, key, label, options) => {
				const off = options && options.disabled === true;
				/* 0.9.1 需求②-八：滑条默认仍是 `flex:"1 1 120px"` 那一份弹性宽；需要定宽的地方
				   （抽数只有 1–4 四档，弹性宽反而会让它在窄窗口里把 label 挤到上一行）传 options.style。 */
				const baseStyle = options && options.style ? options.style : OUTPAINT_FORM_SLIDER_STYLE;
				return h("input", {
					key,
					type: "range",
					min,
					max,
					step,
					value,
					disabled: off,
					"aria-disabled": off ? "true" : "false",
					title: (options && options.hint) || "",
					style: off ? { ...baseStyle, opacity: 0.5 } : baseStyle,
					onChange: (event) => onInput(Number(event.target.value)),
					"aria-label": label,
				});
			};
			/* 0.9.1 需求②-六（t7 F-02 改的这段注释）：取消切档之后【调用点不再传 disabled】——
			   四行输入同时可改，改哪一行就用那一行那一档。这里的 off 透传留着，是给这一张卡以后
			   要临时锁掉某一行时用的（现在没有任何调用点读它，也不给任何一行带来 disabled）。
			   F5 那份口径没变：没在改的那几行 value 照旧留着可读，placeholder 换成按服务端口径现算的
			   等效值。两路口径都抄服务端：ratioExpandToPixels = trunc(该边原图边长 × 比例)
			   （lib/outpaint.js:221），distributePads = 目标画布 − 缩放后原图，居中分给四边、奇数余数给右/下
			   （:514）。等效值来自 outpaintEquivalentOf，不在这里另算一遍。 */
			/* 0.9.3 ⑩（真机⑩「输入吸附吞输入」）：受控输入改成【键入缓冲 + 提交时归一】。
			   0.9.2 的写法是 onChange 把值当场送进 clamp+吸附，于是「输入 100」这个过程里
			   框会被自己改写：空串→0、"3" 在 snap=5 时被归零、123 被折成 125、122 被折成 120 ——
			   用户看到的是「我打的数被偷偷改掉」（T1 §10）。现在分两段：
			   · 键入 / 箭头：框里的 value = 缓冲【原样字符串】（含空串与中间态，逐字符不被改写），
			     送给 draft 的那一路走「只夹不吸」（live: outpaintInputPadLiveOf / patchPadsLive），
			     所以另一行的百分比读数、预览、等效文案仍实时联动（④ 要的就是这个实时性）；
			   · Enter / 失焦：commit 才把「贴原图边的小值归 0」这半步补上（outpaintInputPadOf /
			     outpaintSnapStepOf），其余【保留用户整数原值】—— 输 100 就留 100，snap=5 也不再折格点。
			   上下箭头自己接（number 的原生 step 会直接改 value、绕开缓冲）：步进 1、只夹不吸，
			   所以能从 100 走到 101（裁定 4 的「可留 101」）。缓冲在 commit 后清掉 ⇒ 框里显示归一后的真值。 */
			const [inputBuffer, setInputBuffer] = useState({});
			const bufferHas = (key) => Object.prototype.hasOwnProperty.call(inputBuffer, key);
			const bufferClear = (key) => setInputBuffer((current) => {
				if (!Object.prototype.hasOwnProperty.call(current, key)) return current;
				const next = { ...current };
				delete next[key];
				return next;
			});
			const numberInput = (value, onInput, key, label, step, options) => {
				const optionsOfInput = options ?? {};
				const off = optionsOfInput.disabled === true;
				const live = optionsOfInput.live;     // 键入中途：只夹不吸（实时联动）
				const commit = optionsOfInput.commit; // Enter / 失焦：补上归一
				const arrow = optionsOfInput.arrow;   // 箭头：步进 1 + 只夹不吸
				const shown = bufferHas(key) ? inputBuffer[key] : value;
				const doCommit = () => {
					if (!bufferHas(key)) return;
					const raw = inputBuffer[key];
					bufferClear(key);
					if (commit) commit(raw);
					else onInput(raw);
				};
				return h("input", {
					key,
					type: "number",
					step: step ?? 1,
					value: shown,
					placeholder: optionsOfInput.placeholder ?? "",
					disabled: off,
					"aria-disabled": off ? "true" : "false",
					title: optionsOfInput.hint ?? "",
					"data-outpaint-input-buffered": commit || live ? "true" : "false",
					style: off ? { ...OUTPAINT_FORM_INPUT_STYLE, opacity: 0.6 } : OUTPAINT_FORM_INPUT_STYLE,
					onChange: (event) => {
						const raw = event.target.value;
						setInputBuffer((current) => ({ ...current, [key]: raw }));
						if (live) live(raw);
						else onInput(raw);
					},
					onKeyDown: (event) => {
						const pressed = event && event.key;
						if (pressed === "Enter") {
							doCommit();
							return;
						}
						if (pressed !== "ArrowUp" && pressed !== "ArrowDown") return;
						if (typeof event.preventDefault === "function") event.preventDefault();
						const from = Number(bufferHas(key) ? inputBuffer[key] : value);
						const base = Number.isFinite(from) ? from : 0;
						const next = arrow ? arrow(base + (pressed === "ArrowUp" ? 1 : -1)) : String(base + (pressed === "ArrowUp" ? 1 : -1));
						setInputBuffer((current) => ({ ...current, [key]: next }));
						if (live) live(next);
					},
					onBlur: commit || live ? doCommit : undefined,
					"aria-label": label,
				});
			};

			/* 0.9.1 需求②-六：四档标签不可点，生效档 = 用户最后改动的那一行，所以 activeRow 只用来
			   说话（hint / 占位文案说清「当前是哪一档在生效」），不再拿它去禁用任何控件。 */
			const activeRow = (mode) => draft.mode === mode;
			/* 0.9.2 ⑦：padEcho / ratioEcho 这两份读撤了 —— 比例行的占位换成下面这份百分比读数，
			   像素行的占位也用它（0.125 那种两位数比例显示成 13% 是错的，应当是 12.5%）。 */
			/* 0.9.2 ⑦（真机⑦）：等效补边【百分比】读数 —— 生效 pad ÷ 该边原图边长 × 100，按当前真值现算。
			   不能拿 outpaintEquivalentOf 那份 ratios 乘 100：它先 round 到两位（128 ÷ 1024 = 0.125 → 0.13），
			   显示就成了 13%，实际是 12.5%。 */
			const ratioPercentEcho = (key) => {
				const percent = outpaintPercentEchoOf(preview, key);
				return percent === null ? "需原图尺寸" : `${percent}%`;
			};
			const echoCanvas = equivalent && equivalent.canvas ? `${equivalent.canvas.width}×${equivalent.canvas.height}` : "需原图尺寸";
			/* 0.9.1 需求②-六：目标分辨率的两个输入框也吃同一套「改哪行 = 哪行生效」。
			   夹取仍在 outpaintInputSideOf 里（只夹 64–4096，窗口口径与 0.9.0 的 R1 一致）；
			   0.9.3 ⑩ 之后这一族【不再吸格点】（打 100 就留 100），所以这两格的 live 与 commit 是同一个函数：
			   键入中途只夹、Enter / 失焦把框里回写成那份规范化值（t14 F-c —— 0.9.3 初版没传 live/commit，
			   onBlur 是 undefined、缓冲也不清，于是 snap=5 打「50」：框里 50、线上 64，两套数）。
			   0.9.2 ⑨（真机⑧）：清空 = 这一格不再自定 ⇒ 写 null，回到「由其它档联动」，
			   0.9.1 那份「空串回填旧值」让用户永远清不掉、placeholder 永远看不见（框里常驻 1024）。 */
			/* 0.9.11 retest 复测③（D4 的 bench 钉在这里）：「目标分辨率」这一行拥有的是【画布】，
			   所以它写完必须把四边按内核 distributePads 摊回去。用户例（目标宽 1200→1300 · 吸附 16px ·
			   缩放后原图块 969×624）：1300 先按内核 snapCanvas(round:"ceil") 吸到 1312 ⇒ 画布 1312×624 ⇒
			   四边左 171 / 右 172（= 每边各 +50 的逻辑值再被吸附抬 6px），而不是「外扩边距一动不动」。
			   框里显示的就是生效值（0.9.3 ⑩ 对「外扩边距」两行「打 100 就留 100」的口径不回退 ——
			   那一行的输入本身就是生效值，这一行的输入要过吸附才是生效值）。
			   键入中途（live）仍旧只夹不摊：1 / 13 / 130 这种半截数不该把四边折成负数；
			   Enter / 失焦（final=true）才结算，结算那一刻四行读数一次对齐。 */
			const patchSide = (key, value, final) => setDraft((current) => {
				touchedRef.current.mode = true;
				const side = String(value ?? "").trim() === "" ? null : outpaintInputSideOf(value, current.snap);
				/* 0.9.1 ②-六（t17 F-06 计数钉：这一行【切生效档】的写入只留这一处，三个分支共用 next）
				   + 0.9.11 retest 复测③（队长裁定 D3）：清空也留在「目标分辨率」这一行 ——
				   旧写法把 mode 抹成 null，等于凭空把用户从刚点的那一档踢出去，也是「档位切换感」的一路。 */
				const next = { ...current, mode: OUTPAINT_FORM_ROW_MODE.resolution, [key]: side };
				const base = geomBase();
				const linkedCanvas = equivalent && equivalent.canvas ? equivalent.canvas : null;
				const otherKey = key === "width" ? "height" : "width";
				const other = current[otherKey] ?? (linkedCanvas ? linkedCanvas[otherKey] : (base ? base[otherKey] : null));
				if (final !== true || side === null || base === null || other === null || other === undefined) return next;
				const geom = outpaintGeomFromCanvasOf(base, { width: key === "width" ? side : other, height: key === "height" ? side : other }, current.snap, []);
				if (geom === null) return next;
				if (geom.snapped === true) {
					setNote(`目标画布按「像素吸附 ${current.snap}px」向上吸到 ${geom.width}×${geom.height}（你打的是 ${geom.snapFrom.width}×${geom.snapFrom.height}）：每一轴两条补边因此比不打折的逻辑值多几像素 —— 这不是丢边距，是吸附格点（「像素吸附」调成 0 就不吸）。`);
				}
				/* 0.9.3 ⑩ 不回退：框里留【用户打的那个数】（打 1300 就留 1300，吸附折的格点不写回框），
				   摊平用的是【吸完格点的画布】⇒ 四边与 MP 是生效值（复测③ 要的「改目标宽 ⇒ 边距跟着动」成立），
				   框里那一格则继续是「你打的值 + 提交时内核同样 ceil 吸附」的旧口径（t14 F-c 的钉）。 */
				return { ...next, pads: geom.pads, mp: geom.mp === null ? current.mp : geom.mp };
			});
			/* 0.9.11 retest 复测③（D3）：MP 滑条是【唯一】能显式改面积的入口 —— 它一改，画布按 ratio×mp
			   重算，四边与「目标分辨率」两格跟着摊平（旧写法只写 mp，那两格与四边都不动 ⇒ 用户读到的是
			   「滑条动了、画布没动」）。mp 本身照用户打的值留着，不被派生值回写（滑条不跳格）。 */
			const patchMp = (value) => setDraft((current) => {
				touchedRef.current.mode = true;
				const mp = outpaintClampOf(value, OUTPAINT_FORM_MP_MIN, OUTPAINT_FORM_MP_MAX, current.mp);
				/* 0.9.1 ②-六：这一行【切生效档】只留这一处写入（两个分支共用 next）。 */
				const next = { ...current, mode: OUTPAINT_FORM_ROW_MODE.ratio, mp };
				const geom = outpaintGeomFromCanvasOf(geomBase(), outpaintRatioCanvasOf(outpaintRatioAspectOf(current.ratio), mp), current.snap, []);
				if (geom === null) return next;
				return { ...next, pads: geom.pads, width: geom.width, height: geom.height };
			});
			/* 0.9.11 retest 复测③（队长裁定 D3）：点「目标比例」那排 chip = 只改形状、不改面积 ——
			   先把【当前生效画布】的等效面积收养进 draft.mp（MP 滑条当场显示这份收养值），再按 token 算画布，
			   四边与「目标分辨率」两格一次摊平。旧写法拿【陈旧的 draft.mp】（截图③里滑条写 1.5MP，
			   而生效画布 1200×624 只有 0.75MP）去开面积 ⇒ 一点 chip 画布从 0.75MP 跳到 1.5MP，
			   这就是用户说的「档位切换感 / 面积跳变」。
			   生效画布读不出来（预览还没回来）就退回旧口径（只改 ratio），绝不拿 null 去开面积。 */
			const ratioChipPatch = (token) => {
				const adopted = outpaintGeomAdoptMpOf(equivalent && equivalent.canvas ? equivalent.canvas : null);
				const mp = adopted === null ? draft.mp : adopted;
				/* 0.9.11 t5（t3 F2）：这里用【不按窗口夹】的那一枚（outpaintRatioCanvasRealOf）：
				   生效面积本来就在滑条窗口（1–4MP）之外时，按窗口夹等于把面积抬进窗口 ——
				   969×624（0.605MP）点 4:3 会跳到 1152×864（+64.6%），正是用户抱怨的「档位切换感」。
				   面积守恒后，画布落在窗外表达不了的那一发由 outpaintRunBodyOf 改走 resolution 族
				   （同一块 width/height），三族提交体不增（D5）。 */
				const geom = outpaintGeomFromCanvasOf(geomBase(), outpaintRatioCanvasRealOf(outpaintRatioAspectOf(token), mp), draft.snap, []);
				if (geom === null) return { mode: "targetRatio", ratio: token, mp };
				return { mode: "targetRatio", ratio: token, mp, pads: geom.pads, width: geom.width, height: geom.height };
			};
			/* 需求②-九：一行四边控件 = 四对「边标识 + 输入框」，对内的顺序就是 wire padsPx 的顺序。
			   需求②-六：四行同时可用 ⇒ 没有任何一处再拿 activeRow 去 disabled（0.9.0 那种写法已作废）。
			   0.9.3 ④（真机④）：上下这两行现在【是同一套几何的两个显示】，不再是两个档 ——
			   上面输入整数像素、下面输入【百分比】（20 = 补这条边的 20%，0.9.2 ⑦ 的口径不回退），
			   两边写的都是【同一份整数 pads】（单一真源，队长裁定 8），所以：
			   · 改像素 ⇒ 下面那行的百分比读数当场跟着变（比例 = pad ÷ 该边【缩放后】边长 × 100，
			     沿用既有那份 1 位小数读数 outpaintPadPercentOf，12.5% 不会被显示成 13%）；
			   · 改百分比 ⇒ 上面那行的像素边距当场跟着变（pad = 该边边长 × 百分比 ÷ 100，取整钉死 Math.round，
			     回读同一份 pads 不会来回漂）；
			   · draft.ratios 自 0.9.3 起降级为【派生显示】（不再持有状态、不参与换算），
			     线上永远发 padsPx（服务端 B5c 已证两种写法等价，少一条换算路径）。
			   0.9.2 的病灶正是两族状态互不写穿：改一条百分比把另三条像素作废
			   （T1 §4 的 B3b/B3c：1000×720 → 800×720，生效四边只剩 {0,0,120,0}），现在不可能再发生。
			   0.9.3 ⑩（真机⑩）：每个框都走【键入缓冲】—— live 只夹不吸（联动实时），
			   commit（Enter / 失焦）才补贴边归零；箭头步进 1、只夹不吸（能停在 101）。
			   step="any" 保留：0.9.1 的 step 0.1 会把 1.25 判成 stepMismatch、把小数在滚轮/校验上洗掉。 */
			const ratioPercentShown = (edge) => {
				const percent = outpaintPadPercentOf(preview, draft.pads, edge);
				return percent === null || percent === 0 ? "" : percent;
			};
			const padControls = OUTPAINT_FORM_EDGE_KEYS.map((edge) => [
				edgeTag(edge),
				numberInput(draft.pads[edge], (value) => patchPads(edge, value), `px-${edge}`, `${OUTPAINT_FORM_EDGE_LABELS[edge]}扩像素`, 1, {
					placeholder: ratioPercentEcho(edge),
					hint: "px · 这一边的补边（负数向内裁）· 键入过程只夹进该画板窗口，不改你打的数字；Enter / 失焦 才把贴原图边的小值按「像素吸附」归 0（0 = 不吸）· 上下箭头步进 1 · 下面那行百分比当场跟着变",
					live: (value) => patchPadsLive(edge, value),
					commit: (value) => patchPads(edge, value),
					arrow: (next) => String(outpaintInputPadLiveOf(next, padWindow(), 0)),
				}),
			]).flat();
			const ratioPadControls = OUTPAINT_FORM_EDGE_KEYS.map((edge) => [
				edgeTag(edge),
				numberInput(ratioPercentShown(edge), (value) => patchRatios(edge, value), `rt-${edge}`, `${OUTPAINT_FORM_EDGE_LABELS[edge]}扩比例 %`, "any", {
					placeholder: ratioPercentEcho(edge),
					hint: `这一边补的宽度占该边【缩放后】边长的百分比（20 = 补 20%）· 0–${OUTPAINT_FORM_RATIO_PERCENT_MAX}% · 与上面那行是同一份 pads：改这里 ⇒ 上面像素跟着变，改上面 ⇒ 这里跟着变 · 线上发 padsPx`,
					live: (value) => patchRatiosLive(edge, value),
					commit: (value) => patchRatios(edge, value),
					arrow: (next) => String(Math.max(0, Math.round(next))),
				}),
			]).flat();
			const rows = [
				outpaintFormRow(
					rowLabel("pixels"),
					[
						...padControls,
						h("span", { key: "px-hint", style: { opacity: 0.7 } }, "px · 负数向内裁"),
					],
					"row-pixels",
				),
				outpaintFormRow(
					rowLabel("ratio"),
					[
						...ratioPadControls,
						h("span", { key: "rt-hint", style: { opacity: 0.7 } }, `% · 上限 ${OUTPAINT_FORM_RATIO_PERCENT_MAX}%`),
					],
					"row-ratios",
				),
				outpaintFormRow(
					rowLabel("targetRatio"),
					[
						h("span", { key: "ratio-buttons", style: { display: "flex", flexWrap: "wrap", gap: "4px" } }, OUTPAINT_FORM_RATIO_TOKENS.map(ratioButton)),
						h(
							"span",
							{ key: "mp", style: { display: "flex", alignItems: "center", gap: "4px" } },
							h("span", { style: { whiteSpace: "nowrap" } }, "MP"),
							slider(draft.mp, OUTPAINT_FORM_MP_MIN, OUTPAINT_FORM_MP_MAX, 0.1, patchMp, "mp-slider", "百万像素", { hint: "只在「目标比例」这一行生效（Captain 裁定 #1：不动条目级 mp）· 拖它就把生效档切到本行 · 旁边那行「占位 16:9 · 2.1MP」是当前【生效】档的等效面积，不是本行的目标 · 滑条只能在 1–4MP 里拖（内核 ratio+mp 那一族也只在 1–4 里表达）；生效面积在窗外时，这一发按「目标分辨率」族提交同一块画布 —— 旁边两个读数说的是真实面积，不是窗口值" }),
							h("span", { key: "mp-readout", style: { fontVariantNumeric: "tabular-nums" } }, `${Math.round(draft.mp * 10) / 10}MP`),
							/* F5：这一档的等效读数——生效档就是本行时是「ratio+MP 换算出的画布」，
							   否则是「当前生效档等效的 ratio + MP」（服务端 ratioCanvas 口径反算）。
							   0.9.3 t17 C：可见文案压成数据本身（`占位 16:9 · 2.1MP`），
							   「＝当前生效档等效」这类解释性措辞删掉，口径说明留在 MP 滑条的 title 里。 */
							h("span", { key: "ratio-echo", style: { opacity: 0.75, fontVariantNumeric: "tabular-nums" } }, activeRow("targetRatio") ? `→ ${echoCanvas}` : `占位 ${echoCanvas}${equivalent && equivalent.mp ? ` · ${equivalent.mp}MP` : ""}`),
						),
					],
					"row-ratio",
				),
				outpaintFormRow(
					rowLabel("resolution"),
					[
						numberInput(draft.width ?? "", (value) => patchSide("width", value), "res-w", "目标宽", 32, { placeholder: equivalent && equivalent.canvas ? String(equivalent.canvas.width) : "需原图尺寸", hint: "0.9.2 ⑨：留空＝这一格跟其它档联动（占位就是联动出来的等效宽高，提交也交这一份）· 输入即时夹到 64–4096（R1）· 0.9.3 ⑩：输入框不再被「像素吸附」折格点（打 100 就留 100），吸附只剩提交时的「贴边归零」；目标画布那侧的 ceil 吸附口径不变 · t14 F-c：失焦 / Enter 把框里回写成规范化值（打 50 失焦就是 64，不再框里 50、线上 64）· 0.9.11 复测③：这一格拥有的是【画布】—— Enter / 失焦 结算时先按「像素吸附」向上吸到格点（打 1300 · 吸附 16px ⇒ 1312），再把四边按内核居中式摊开（每边 = 画布差 ÷ 2，奇数余数给右/下），于是「外扩边距」「外扩比例」两行与 MP 当场跟着联动；吸附多出来的那几像素在提示行点名（不是丢边距，「像素吸附」调 0 就不吸）", live: (value) => patchSide("width", value), commit: (value) => patchSide("width", value, true), arrow: (next) => String(outpaintInputSideOf(next, draft.snap)) }),
						h("span", { key: "x", style: { opacity: 0.7 } }, "×"),
						numberInput(draft.height ?? "", (value) => patchSide("height", value), "res-h", "目标高", 32, { placeholder: equivalent && equivalent.canvas ? String(equivalent.canvas.height) : "需原图尺寸", hint: "0.9.2 ⑨：留空＝联动（所见占位 == 所交宽高），输入过就以输入为准，清空回到联动 · 输入即时夹到 64–4096（R1）· 0.9.3 ⑩：和「目标宽」同一口径 —— 输入框不再被「像素吸附」折格点（打 100 就留 100），吸附只剩提交时的「贴边归零」；目标画布那侧的 ceil 吸附口径不变 · t14 F-c：失焦 / Enter 把框里回写成规范化值（打 50 失焦就是 64）· 0.9.11 复测③：与「目标宽」同一口径 —— 这一格动的是画布，失焦 / Enter 按「像素吸附」结算并把四边按内核居中式摊开（守恒式：画布 = 原图(含缩放) + 四边），四行读数一次对齐", live: (value) => patchSide("height", value), commit: (value) => patchSide("height", value, true), arrow: (next) => String(outpaintInputSideOf(next, draft.snap)) }),
						h("span", { key: "res-hint", style: { opacity: 0.7 } }, `px · 长边 ≤${OUTPAINT_FORM_RES_MAX}`),
					],
					"row-resolution",
				),
			];

			/* 需求③：画廊的派生量（步骤图计数 / 取不回中间图的步骤），都从纯函数那一份口径来。 */
			const galleryStepCount = gallery ? gallery.files.filter((path) => outpaintGalleryStepOf(path, gallery.debugFiles) !== null).length : 0;
			const galleryMissing = gallery ? outpaintGalleryMissingStepsOf(gallery.debugFiles) : [];
			/* 0.9.3 ⑦（真机⑦）：一轮里【一格】的三种状态各画各的 —— 0.9.2 的做法是「回执里有几张就画几张」，
			   于是抽 4 张时中途只有最后一张、跑完才齐（真机⑦），而且提交一失败整段换成失败态、
			   已经落地的图全没了。现在：
			   · 已落地 → 缩略图 + 「第 k/total 抽 · 文件名」，点开走既有灯箱（零新路由）；
			   · 失败   → 只标那一格，写【服务端 error 原样】（t2 slots 行 ok:false 那行的 error），整排不塌；
			   · 占位   → 虚线格 + 抽号，跑之前就在（提交那一刻按 count 摆满），
			     闭合了还没落地的格子说「这一抽没图」，不假装还在转。
			   格子号 = slot = 服务端 attempt.index = 回执 slots 的 slot（t2 注释钉死三个号同源）。 */
			const galleryTileOf = (round, slot) => {
				const label = `第 ${slot.slot}/${round.total} 抽`;
				const key = `tile-${round.cardRun}-${slot.slot}`;
				const files = Array.isArray(slot.files) ? slot.files : [];
				if (files.length > 0) {
					/* 0.9.1 那个条目原样搬进来（button + 缩略图 + 名字 + 步骤徽标 + onError + 灯箱），
					   只是数据源从「整排 files」换成「这一抽的 files」：主图在前、它自己的 debug 步骤图在后，
					   顺序照回执，不重排（F-04b）。slot 里的文件顺序 = 服务端落盘顺序。 */
					return h(
						"div",
						{
							key,
							"data-outpaint-tile": "filled",
							"data-outpaint-tile-slot": String(slot.slot),
							"data-outpaint-tile-files": String(files.length),
							style: { display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "flex-start" },
						},
						...files.map((file) => h(
							"button",
							{
								key: `tile-item-${round.cardRun}-${slot.slot}-${file}`,
								type: "button",
								"data-outpaint-gallery-item": "true",
								"data-outpaint-gallery-slot": String(slot.slot),
								"data-outpaint-gallery-step": (outpaintGalleryStepOf(file, gallery ? gallery.debugFiles : []) || {}).step || "",
								title: (() => {
									const step = outpaintGalleryStepOf(file, gallery ? gallery.debugFiles : []);
									return step && step.note ? `${label} · ${outpaintGalleryNameOf(file)} · ${step.note}` : `${label} · ${outpaintGalleryNameOf(file)}`;
								})(),
								onClick: () => setGalleryOpen({ path: file, name: outpaintGalleryNameOf(file), kind: "image" }),
								"aria-label": `放大 ${outpaintGalleryNameOf(file)}${(() => {
									const step = outpaintGalleryStepOf(file, gallery ? gallery.debugFiles : []);
									return step ? `（${step.label}）` : "";
								})()}`,
								style: OUTPAINT_FORM_GALLERY_ITEM_STYLE,
							},
							galleryBroken[file] === true
								? h("span", { key: "tile-broken", style: OUTPAINT_FORM_GALLERY_BROKEN_STYLE }, "取不到这张")
								: h("img", {
									key: "tile-thumb",
									"data-outpaint-gallery-thumb": "true",
									src: assetRawSrcOf(file),
									alt: outpaintGalleryNameOf(file),
									loading: "lazy",
									style: OUTPAINT_FORM_GALLERY_THUMB_STYLE,
									onError: () => setGalleryBroken((current) => (current[file] === true ? current : { ...current, [file]: true })),
								}),
							h("span", { key: "tile-name", style: OUTPAINT_FORM_GALLERY_NAME_STYLE }, outpaintGalleryNameOf(file)),
							(() => {
								const step = outpaintGalleryStepOf(file, gallery ? gallery.debugFiles : []);
								return step ? h("span", { key: "tile-badge", style: OUTPAINT_FORM_GALLERY_BADGE_STYLE }, step.label) : null;
							})(),
						)),
					);
				}
				if (slot.ok === false) {
					return h(
						"div",
						{
							key,
							"data-outpaint-tile": "failed",
							"data-outpaint-tile-slot": String(slot.slot),
							"data-outpaint-tile-error": slot.error || "",
							title: slot.error || "这一抽没落地",
							style: { ...OUTPAINT_FORM_GALLERY_ITEM_STYLE, borderColor: "var(--dsw-alias-state-error-primary)" },
						},
						h("span", { key: "tile-box", "data-outpaint-tile-box": "failed", style: { ...OUTPAINT_FORM_GALLERY_TILE_BOX_STYLE, color: "var(--dsw-alias-state-error-primary)" } }, `${label} 失败`),
						h("span", { key: "tile-why", style: OUTPAINT_FORM_GALLERY_BROKEN_STYLE }, slot.error !== "" ? slot.error : "这一抽没落地（服务端没给原因，看插件日志里同一条 job）"),
					);
				}
				return h(
					"div",
					{
						key,
						"data-outpaint-tile": "pending",
						"data-outpaint-tile-slot": String(slot.slot),
						title: round.closed ? `${label}：这一抽没图` : `${label}：正在生成，落一张填一格`,
						style: { ...OUTPAINT_FORM_GALLERY_ITEM_STYLE, opacity: 0.6, borderStyle: "dashed" },
					},
					h("span", { key: "tile-box", "data-outpaint-tile-box": "pending", style: OUTPAINT_FORM_GALLERY_TILE_BOX_STYLE }, label),
					h("span", { key: "tile-why", style: { opacity: 0.7, fontSize: "11px" } }, round.closed ? "这一抽没图" : "正在生成…"),
				);
			};

			return h(
				"div",
				/* 0.9.3 t17（真机③「七行第 1 轮」的判据）：把这张卡的记忆主键写在 DOM 上。
				   真机只要 `document.querySelectorAll('[data-outpaint-card-key="sess.call"]').length`
				   就能回答「宿主到底挂了几份同一张预览表」——重复挂载属于宿主行为，卡片这边
				   能做的是【同一 cardRun 只画一行 + seq 单调】，把症状钉死；但根因要不要修在宿主侧，
				   得先用这条查询取证（夹具那侧做不到：假 React 一个 harness 只有一个组件实例）。
				   无标识的卡（没有 sessionId 或 callId）写空串，本身就是一种可诊断的状态。 */
				{ style: OUTPAINT_FORM_CARD_STYLE, "data-comfyui-outpaint-card": OUTPAINT_FORM_TOOL_NAME, "data-outpaint-card-key": cardKey },
				h(
					"div",
					{ style: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px", flexWrap: "wrap" } },
					h("span", { style: { fontWeight: 600 } }, "扩图预览表"),
					/* t41-1) 标题右侧显示的是 **board 解析出来的**条目名（workflow 缺省时就是服务端按目录
					   顺序挑中的 ★ 条目），defaulted 时点名「默认条目」；board 还没回来才退回 args 里的名字。 */
					h(
						"span",
						{ style: { opacity: 0.7 } },
						[outpaintWorkflowLabelOf(board.workflow, board.defaulted, workflow), image]
							.filter((part) => typeof part === "string" && part !== "")
							.join(" · ") || "comfy_outpaint",
					),
				),
				previewFlag
					? h(
						"div",
						{ key: "preview-flag", "data-outpaint-preview-flag": "true", title: "这条 comfy_outpaint 带的是 preview=true（字符串也算）：服务端只回了参数预览，没有跑图；下面这张表就是那次预览用的参数。", style: { ...OUTPAINT_FORM_NOTE_STYLE, color: "var(--dsw-alias-label-secondary)" } },
						/* 0.9.3 t17 C（真机第三批·文案）：整段「preview=true 是什么意思」的可见说明删掉，
						   只留一行最小提示；原话整句收进 title（鼠标停上去还在），可访问性不降。
						   这句可见的最小提示【不能删】：不写就没人知道这张表本身不出图，
						   ⑪ 的「止步于预览」语义也靠它（队长原话：不同意就别自删）。 */
						"预览 · 确认参数后按「生成扩图」出图",
					)
					: null,
				/* F6 → 0.9.1 需求②-六：这里只剩 2x4 控件表本身（4 行 × 「行标签｜该行控件」两列），
				   行标签不可点，生效档 = 用户最后改动的那一行。 */
				...rows,
				/* 0.9.1 需求②-①：这一大段「服务端口径怎么算」的解释句默认不显示，只在开发模式下可见
				   （args 带 debug，或宿主置 window.__dshComfyDevMode）。文案一字不改，只是收进开发模式。
				   0.9.5 #5：句里那句「0.9.1 起『固定像素/固定比例』的画布 = …」的版本标记删了 —— 用户读不出
				   「0.9.1 起」是什么，而这条事实今天仍然成立（pixels 既不吸画布也不重算四边，t16 F3），
				   所以按现势口径直接陈述，不再挂版本号；钉在 tests/outpaint_form_fixture_test.cjs 与
				   tests/verify-outpaint-card-render.mjs 的「t17 F-07 版本口径」那两条同步改成新说法。 */
				devMode
					? h("div", { key: "hint-mode", "data-outpaint-dev-hint": "true", style: { opacity: 0.7, fontSize: "11px" } }, "四行输入都可以直接改，改哪一行就用那一行那一档（不必点行标签）；没在改的那几行照旧留着可读值，占位符是按当前生效档现算的等效值（服务端口径：ratioExpandToPixels = trunc(该边原图边长 × 比例)；distributePads = 目标画布 − 缩放后原图，居中分四边、余数给右/下；ratioCanvas 先按 MP 定长边再 32 取整，再按 snap 向上吸）。吸附阈值 0 = 不吸；「固定像素/固定比例」的画布 = 缩放后原图 + 四边（精确相加，不吸画布），吸附通过画板节点的整除数 {0,8,16,32,64} 与 latent 的 32 取整起作用。")
					: null,
				h(
					"div",
					{ style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
					h("span", { style: OUTPAINT_FORM_LABEL_STYLE }, "原图大小"),
					/* 0.9.3 t17 A/C：滑条的说明走 options.hint（slider 把它挂成 title，:12277），
					   不再是可见小字；改法本身改成 patchScaleAbsorb —— 与拖原图右下角同一入口。
					   0.9.3 t21 F-2（t19 复审 low）：preview 为空（board 还没给原图尺寸、或原图尺寸读不出来）
					   时这条滑条【禁用】—— 旧写法它看着能拖，一拖 patchScaleAbsorb 第一行就 return，
					   松手回弹，用户以为卡住了。禁用态由 slider 统一给（disabled + aria-disabled + 半透明，:12410）。
					   注意只禁用这一条：吸附/抽数不依赖 preview，board 没到也照旧可改。 */
					slider(draft.scale, OUTPAINT_FORM_SCALE_MIN, OUTPAINT_FORM_SCALE_MAX, 0.05, (value) => patchScaleAbsorb(value), "scale-slider", "原图大小", { disabled: preview === null, hint: `缩放系数 ${OUTPAINT_FORM_SCALE_MIN.toFixed(2)}–${OUTPAINT_FORM_SCALE_MAX.toFixed(2)}（服务端 round(source × scale) 后再排四边）· 也可以直接拖原图右下角，两条是同一个效果：目标读数不动、四边吸收（0.9.3 t17 A）${preview === null ? " · 现在没得改：原图尺寸还没读出来" : ""}` }),
					h("span", { style: { fontVariantNumeric: "tabular-nums" } }, draft.scale.toFixed(2)),
					/* 0.9.3 t17 C：label 下面那行「拖拽落点 + 画板整除数」删掉（同一件事在滑条 title 里）。 */
					h("span", { style: OUTPAINT_FORM_LABEL_STYLE }, "像素吸附"),
					slider(draft.snap, OUTPAINT_FORM_SNAP_MIN, OUTPAINT_FORM_SNAP_MAX, 1, (value) => patch({ snap: Math.round(value) }), "snap-slider", "像素吸附", { hint: "0 = 不吸；>0 时拖拽落点对齐到该阈值的整数倍，并把画板节点的整除数设成最接近的 8/16/32/64；latent 与画布差超过 64px 时服务端会 400" }),
					h("span", { style: { fontVariantNumeric: "tabular-nums" } }, `${draft.snap}px`),
				),
				/* 0.9.1 需求②-八：抽数单独一行。0.9.0 把它跟「原图大小 / 像素吸附」挤在同一条会换行的
				   flex 行里，窄窗口里「抽数」这两个字会和它的滑条被拆到两行去（label 在上一行末尾、
				   滑条掉到下一行开头）。现在：这一行 flexWrap:nowrap、label nowrap、滑条定宽 76px
				   （只有 1–4 四档，弹性宽没有意义，反而会把 label 顶走）。 */
				h(
					"div",
					{ key: "count-row", "data-outpaint-count-row": "true", style: OUTPAINT_FORM_COUNT_ROW_STYLE },
					h("span", { style: OUTPAINT_FORM_COUNT_LABEL_STYLE }, "抽数"),
					slider(draft.count, OUTPAINT_FORM_COUNT_MIN, OUTPAINT_FORM_COUNT_MAX, 1, (value) => patch({ count: Math.round(value) }), "count-slider", "抽数", { style: OUTPAINT_FORM_COUNT_SLIDER_STYLE, hint: "一次跑几张（1–4，与 comfy_outpaint 的 count 同义；默认走条目/全局设置）" }),
					h("span", { key: "count-readout", "data-outpaint-count-readout": "true", style: { fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" } }, `${draft.count}`),
				),
				h(
					"div",
					{ key: "preview-area", style: OUTPAINT_FORM_PREVIEW_STYLE },
					/* 0.9.1 需求②-二：画布上方只有视角控件（缩小 / 放大 / 复位），点击一次都不发扩图参数；
					   开发模式（需求②-①）下这一行末尾多一条视角读数，默认不显示。 */
					h(
						"div",
						{ key: "view-toolbar", "data-outpaint-view-toolbar": "true", style: OUTPAINT_FORM_PREVIEW_ROW_STYLE },
						h("button", { key: "view-out", type: "button", "data-outpaint-view": "out", "aria-label": "缩小画布视角", title: "只改画布视角：图与网格一起缩小，扩图参数一个都不动", onClick: () => zoomBy(-1), style: OUTPAINT_FORM_BUTTON_STYLE }, "－"),
						h("button", { key: "view-in", type: "button", "data-outpaint-view": "in", "aria-label": "放大画布视角", title: "只改画布视角：图与网格一起放大，扩图参数一个都不动", onClick: () => zoomBy(1), style: OUTPAINT_FORM_BUTTON_STYLE }, "＋"),
						h("button", { key: "view-reset", type: "button", "data-outpaint-view": "reset", "aria-label": "复位画布视角", title: "回到默认缩放并把画布居中（同样不改任何扩图参数）", onClick: resetView, style: OUTPAINT_FORM_BUTTON_STYLE }, "复位视角"),
						/* 0.9.11 R3（用户 2026-12-24 验收③）：这一枚就是「目标比例 / 目标分辨率」两档里
						   唯一能把裁框挪到原图内某一块的入口 —— 关着（默认）时那一发是平移视角，
						   用户于是把整张卡读成「点了目标比例按钮就动不了」。两态样式只差 background / color /
						   fontWeight 三个键（verify-outpaint-card-render.mjs §8 的开关态口径），
						   不加边框、不加尺寸 ⇒ 切换时那一行的布局一字不动。 */
						/* 0.9.11 retest 复测③：默认态已翻成【打开】（outpaintBodyRepositionDefaultOf）——
						   上面那段「0.9.11 R3 关着（默认）时用户把整张卡读成『点了目标比例按钮就动不了』」
						   正是这一轮复测③ 的原话，所以把默认改掉；这一枚开关留着，关掉只是这一张卡里
						   退回「平移视角」（显式关掉不跨刷新记忆：快照只在打开时写键，
						   verify-0.9.11-rework.mjs:383-388 那三条钉不改 ⇒ 刷新后回到打开，实现报告里点名）。 */
						h(
							"button",
							{
								key: "view-reposition",
								type: "button",
								"data-outpaint-reposition": reposition === true ? "on" : "off",
								"aria-pressed": reposition === true ? "true" : "false",
								"aria-label": "按住原图 = 挪裁框（目标画布尺寸不变）",
								title: "只改这张预览表的拖拽语义，一个扩图参数都不发：开（0.9.11 复测③ 起的默认）= 按住原图块把目标裁框在原图里挪，每一轴两条边距之和守恒 ⇒ 目标画布尺寸不变，那一行控件表会切到「固定像素」并明说；关 = 「目标比例」「目标分辨率」两档按住原图块退回平移视角（0.9.3 ② 的老语义，用户明确要退回时才关；关掉只在这一张卡里生效，刷新后回到打开）。",
								onClick: toggleReposition,
								style: {
									...OUTPAINT_FORM_BUTTON_STYLE,
									...(reposition === true ? { background: "var(--dsw-alias-brand-primary, inherit)", color: "var(--dsw-alias-brand-contrast, inherit)", fontWeight: 600 } : null),
								},
							},
							"挪裁框",
						),
						h("span", { key: "view-readout", "data-outpaint-view-readout": "true", style: { fontVariantNumeric: "tabular-nums", opacity: 0.8 } }, `视角 ${Math.round(view.zoom * 100)}%`),
						devMode
							? h(
								"span",
								{ key: "view-debug", "data-outpaint-view-debug": "true", style: OUTPAINT_FORM_NOTE_STYLE },
								`开发模式：内容 ${vg ? `${vg.view.width}×${vg.view.height}` : "—"}px · fit ${previewFit ? previewFit.toFixed(3) : "—"} · 平移 ${view.panX},${view.panY} · 说明与 notes 现在可见`,
							)
							: null,
					),
					/* ===== 0.9.1 需求②-二/三/四/五：深灰网格画布 + 视角层（层序见上面那段注释）=====
					   canvas = 恒定深灰底 + 随 zoom 变格距的网格（outpaintGridBackgroundOf），固定高 + overflow:hidden；
					   view-layer = 视角层，left/top:50% 加 translate(-50% + 平移) ⇒ 内容比视口小时自动居中；
					   frame / ghost / stage / source 四层全部按 vg（outpaintViewGeomOf(geom, zoom)）的数字画，
					   与不缩放时是同一份几何，只是再乘一档 zoom。
					   四处拖：画布空白 = 平移视角；原图本体 = 四边；原图右下角 = 等比缩放（同步「原图大小」slider）；
					   尺寸框右/下边 + 右下角 = 目标尺寸（切档规则见 outpaintFrameDragOf，手柄 0.9.1 起不可见）。
					   位移只由纯函数换算，几何仍然只有 outpaintPreviewOf 一份，视角三值不进 draft、不进 body。 */
					h(
						"div",
						{
							key: "canvas",
							"data-outpaint-canvas": "true",
							"aria-label": "扩图画布：拖空白处平移视角，按住原图调四边，拖原图右下角调原图大小，拖目标框右/下/右下角调目标尺寸",
							title: "深灰网格画布 · 拖空白 = 平移视角 · ＋/－ 只改视角",
							ref: canvasRef,
							onPointerDown: beginPan,
							onPointerMove: movePan,
							onPointerUp: endPan,
							onPointerCancel: endPan,
							style: {
								...OUTPAINT_FORM_CANVAS_STYLE,
								...gridBackground,
								backgroundPosition: `${view.panX}px ${view.panY}px`,
								cursor: dragging === "pan" ? "grabbing" : "grab",
							},
						},
						vg && stageSize
							? h(
								"div",
								{
									key: "view-layer",
									"data-outpaint-view-layer": "true",
									style: { ...OUTPAINT_FORM_VIEW_LAYER_STYLE, width: `${vg.view.width}px`, height: `${vg.view.height}px`, transform: `translate(calc(-50% + ${view.panX}px), calc(-50% + ${view.panY}px))` },
								},
								h(
									"div",
									{
										key: "frame",
										"data-outpaint-frame": "true",
										style: { ...OUTPAINT_FORM_FRAME_STYLE, width: `${vg.frame.width}px`, height: `${vg.frame.height}px`, userSelect: dragging === "" ? "auto" : "none", cursor: dragging === "" ? "inherit" : "grabbing" },
									},
									h("div", {
										key: "source-ghost",
										"data-outpaint-source-ghost": "true",
										title: `原图整块 ${preview.scaledSource.width}×${preview.scaledSource.height}（超出目标框的部分会被裁掉）`,
										style: { ...OUTPAINT_FORM_GHOST_STYLE, width: `${vg.ghost.width}px`, height: `${vg.ghost.height}px`, left: `${vg.ghost.left}px`, top: `${vg.ghost.top}px`, opacity: OUTPAINT_FORM_GHOST_OPACITY },
									}, ghostImg ? h("img", { key: "source-ghost-img", ...ghostImg }) : null),
								h(
									"div",
									{
										key: "stage",
										"data-outpaint-stage": "true",
										title: `目标画布 ${preview.canvas.width}×${preview.canvas.height}（灰底 = 服务端补色 ${board.padColor || OUTPAINT_FORM_PAD_COLOR}）`,
										style: { ...OUTPAINT_FORM_STAGE_STYLE, position: "absolute", left: `${vg.stage.left}px`, top: `${vg.stage.top}px`, width: `${vg.stage.width}px`, height: `${vg.stage.height}px`, background: board.padColor || OUTPAINT_FORM_PAD_COLOR, overflow: "visible" },
									}),
								h(
									"div",
									{
										key: "source-box",
											"data-outpaint-source-box": "true",
											/* 0.9.3 ②（真机②）：按住原图块【改四边】—— 这条链路 0.9.2 ③ 刻意摘掉过，
											   当时成立的两条毛病（内容比视口小时「哪儿都拖不动」、拖十像素把被裁的图
											   抹回来还顺手把档位从目标比例翻成固定像素）现在都不复存在：
											   分流在按下那一刻做（beginSourceDrag），固定像素 / 固定比例档走 body 拖
											   —— 语义是「同时改四边」（每轴总量守恒、负 pad 保号、视角一个值都不动），
											   目标比例 / 目标分辨率档那两行的四边是派生值写不进去 ⇒ 那两档仍走平移，
											   任何情况下都【不改 draft.mode】（队长裁定 6：不跨档）。
											   手柄优先：尺寸框六枚边手柄与原图右下角缩放柄都在本块【之后】渲染 ⇒
											   同一落点上手柄在上层先吃 pointerdown（DOM 顺序，不靠 z-index 猜）。
											   钳位与捕获仍在视口元素上（beginPan 取 canvasRef.current），
											   所以从这一层按下平移也按视口宽高钳位。 */
											/* 0.9.11 R3（队长裁定 D2）：那句「两档里按住原图仍是平移视角」今天
											   只对【没打开挪裁框】的用户成立，所以拆成两态各说各的：
											   关（默认）= 0.9.3 ② 的原句一字不动（outpaint_form_fixture_test.cjs:231
											   钉的就是这一整串）；开 = 说清这一发是「把裁框在原图里挪」、
											   每一轴两条边距之和守恒 ⇒ 目标画布尺寸不变。 */
											"aria-label": reposition === true
												? "按住原图拖动 = 挪裁框：把目标裁框在原图里挪位置（每一轴两条边距之和守恒 ⇒ 目标画布尺寸不变；四边由派生值变成显式数，那一行控件表切到「固定像素」）；拖原图右下角缩放柄或尺寸框边手柄的优先级更高"
												: "按住原图拖动 = 同时改四边边距（视角不动）；拖原图右下角缩放柄或尺寸框边手柄的优先级更高；「目标比例」「目标分辨率」两档里按住原图仍是平移视角",
											title: `原图（缩放后）${preview.scaledSource.width}×${preview.scaledSource.height} · 按住拖动 = ${reposition === true && draft.mode !== "pixels" && draft.mode !== "ratio" ? "挪裁框（目标框在原图里挪，尺寸不变）" : "改四边（每边互相守恒，向内裁用负数）"} · 缩放与目标尺寸用右下角 / 边手柄`,
											onPointerDown: beginSourceDrag,
											/* 0.9.3 ②：这一层可能装着两种拖（body 改四边 / 退回的平移），
											   所以 move/up 走【串联】的两条 —— 没启动的那半自己空转。 */
											onPointerMove: sourcePointerMove,
											onPointerUp: sourcePointerEnd,
											onPointerCancel: sourcePointerEnd,
											/* 把「这一层在按下那一刻会走哪条拖」显式写在 DOM 上，夹具就不用靠猜：
											   固定像素 / 固定比例 → body（改四边），另两档 → pan（平移）。 */
											/* 0.9.11 R3：多出来第三种「reposition」= 这一层在按下那一刻走的是
											   「挪裁框」（另两档 + 开关打开）。默认（开关关着）这一枚的取值与
											   0.9.3–0.9.10 逐字相同：固定像素/固定比例 → body，另两档 → pan。 */
											"data-outpaint-source-drag": draft.mode === "pixels" || draft.mode === "ratio"
												? "body"
												: reposition === true ? "reposition" : "pan",
											/* 0.9.3 t17 P7（真机①「拖出边界时旁边出现半透明黑影子」）：这一层与它下面的
											   斜纹都改挂到 **frame 层**，四值 = vg.ghost（与 data-outpaint-source-ghost
											   逐字相等）。过去的病根是坐标系混用：这块用 vg.sourceInStage（= vg.ghost
											   − vg.stage 的 **stage 坐标**），而斜纹矩形是 outpaintCropShadesOf(vg) 的
											   **frame 坐标**、却画在本块里面 ⇒ 两套原点差了一次 frameOffset，
											   斜纹就跑到原图「旁边」去了。现在同一层、同一坐标系，几何数字一个字没改：
											   frame = stage ∪ 原图 的外接框，frameOffset={x:-minX,y:-minY} 把 stage 挪进 frame，
											   ghost.left/top = frameOffset + round(pads × fit)（再乘 zoom），coord(v)=round(v×zoom)。 */
											style: { ...OUTPAINT_FORM_SOURCE_BOX_STYLE, width: `${vg.ghost.width}px`, height: `${vg.ghost.height}px`, left: `${vg.ghost.left}px`, top: `${vg.ghost.top}px`, cursor: dragging === "pan" || dragging === "body" ? "grabbing" : "grab", touchAction: "none" },
										},
										sourceImg && !srcBroken
											? h("img", { key: "source-img", ...sourceImg })
											: h("span", { style: { fontSize: "11px", opacity: 0.8 } }, "原图"),
										/* 0.9.2 ④（真机④）：占位框不再只有「原图」两个字 —— 讲得出为什么画不出来。
										   0.9.3 ①（真机①）：这句不再自己猜原因。0.9.2 的三态「URL 签不出来 /
										   读不进来 / 等待原图」是客户端【三因猜测】（T1 §1 的根因：真凶是服务端
										   按扩展名铸 URL，附件对象没有扩展名，客户端把这条猜成「URL 签不出来」，
										   跟真话差了一层）。现在 t2 把稳定原因码与中文原话随载荷给出
										   （source.urlReason / source.urlReasonText，八个码 ok/empty/not-absolute/
										   not-on-disk/ext/not-image/not-file/too-large，lib/routes/outpaint.js:133-145），
										   卡片只转述：字节读不进来 → 「读不进来」；URL 空 → 「拿不到原图」并把
										   服务端原话放进 title（下面那条状态行给整句）。
										   0.9.5 #5（0.9.4 I-b F-4 的「两处别再打架」）：那八个码位是完整集，
										   board 路只会给其中六个（ok / empty / ext / not-file / not-image /
										   too-large）—— not-absolute 与 not-on-disk 在这条路上观测不到，服务端
										   铸票前已把 imagePath resolve 成绝对路径、不在盘上的先 404
										   （逐字口径同源：lib/routes/outpaint.js:773-782）；真收到也只走
										   outpaintSourceIssueOf 那句「原因码：xxx」兜底，卡片不为它们写文案。
										   这是另一个元素，占位那句「原图」本身一个字没改。 */
										sourceImg && !srcBroken
											? null
											: h("span", {
												key: "source-reason",
												"data-outpaint-source-reason": "true",
												"data-outpaint-source-reason-code": board.sourceReason || "",
												title: srcBroken ? OUTPAINT_FORM_SRC_BROKEN_NOTE : sourceIssue !== "" ? sourceIssue : "board 还没回原图",
												style: { fontSize: "10px", opacity: 0.7, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
											}, srcBroken ? "读不进来" : sourceIssue !== "" ? "拿不到原图" : "等待原图"),
									),
									/* 0.9.2 ⑩（真机⑨）：被裁的块 = 原图矩形 − 目标画布矩形（最多四块），
									   矩形由纯函数 outpaintCropShadesOf 给，这里只画。层序在【原图块之后】⇒
									   阴影压在图上：目标框不裁图，被裁的位置一眼看得见，参数不动就有确定的
									   矩形可钉，不再靠「再点一下画布」把图找回来。
									   0.9.3 t17 P7（真机①「拖出边界时旁边出现一块半透明黑影子，不知道是什么」）：
									   这些矩形是 **frame 坐标**，过去却画在 stage 里的原图块内（那块自己用 stage 坐标）
									   ⇒ 双重偏移，斜纹跑到原图「旁边」去了，看着就像一块来路不明的黑影。
									   现在原图块与斜纹同在 frame 层、同一坐标系，数字一字未改。 */
									...cropShades.map((shade) => h("div", {
										key: `crop-shade-${shade.edge}`,
										"data-outpaint-crop-shade": shade.edge,
										title: `${OUTPAINT_FORM_EDGE_LABELS[shade.edge] || shade.edge}侧超出目标画布（向内裁：提交体里那一边是负边距）`,
										style: { ...OUTPAINT_FORM_CROP_SHADE_STYLE, left: `${shade.left}px`, top: `${shade.top}px`, width: `${shade.width}px`, height: `${shade.height}px` },
									})),
									/* 0.9.3 t17（同一条真机反馈：那块影子「不知道是什么」）：只在真出现斜纹、
									   或手上正在拖的时候挂一枚图例 ⇒ 条件挂载一字未改。
									   0.9.4 #19（用户 2026-12-10 14:25 真机：「不需要旁边那行小字说明」）：
									   可见文案换成空串，整句说明搬进 title + aria-label（OUTPAINT_FORM_LEGEND_NOTE）
									   ⇒ 屏幕上看不到字，悬停与读屏仍然说得出那块黑影是什么。
									   绝对定位 + pointerEvents:none ⇒ 不增加卡片常驻高度、不挡任何命中区，
									   也不改变上面那四块矩形的任何一个数字（队长 acceptance ④ + t26 保护区）。 */
									...(cropShades.length > 0 || dragging !== "" ? [h("span", {
										key: "geom-legend",
										"data-outpaint-legend": "true",
										title: OUTPAINT_FORM_LEGEND_NOTE,
										"aria-label": OUTPAINT_FORM_LEGEND_NOTE,
										style: OUTPAINT_FORM_LEGEND_STYLE,
									}, "")] : []),
								/* 需求②-五：尺寸框手柄【不可见】。0.9.0 这里是右边 / 下边两条半透明灰条（外加右下角一块更实的灰），
								   现在样式常量里背景与描边都是 transparent ⇒ DOM 里没有可见灰条；命中区原样保留
								   （各边 ≥OUTPAINT_FORM_HIT_PX，右下角最后画所以它压住右/下两条边，同一点拖角就是两轴一起改），
								   可拖性由 cursor（ew / ns / nwse-resize）与 aria-label 表达，只有真在拖的那一条临时描一圈亮边（反馈，不是常驻灰条）。
								   原图块右下角那枚 scale 命中区（下面一点）走的是同一套做法，见 OUTPAINT_FORM_SCALE_HANDLE_STYLE 上那段。
								   拖出来的语义与 0.9.0 一字未改：还是 outpaintFrameDragOf(同一份 preview, mode, edge, 位移, snap)。 */
								...OUTPAINT_FORM_FRAME_EDGES.map((edge) => h("div", {
									key: `frame-handle-${edge}`,
									"data-outpaint-frame-handle": "true",
									"data-outpaint-frame-edge": edge,
									"aria-label": outpaintHandleLabelOf(edge),
									title: outpaintHandleTitleOf(edge),
									onPointerDown: beginDrag("frame", edge),
									onPointerMove: moveDrag,
									onPointerUp: endDrag,
									onPointerCancel: endDrag,
									style: {
										...OUTPAINT_FORM_HANDLE_STYLE,
										/* 0.9.11 R3：锚点换成 handleAnchor（见上面那枚常量）。手柄样式常量、
										   尺寸、光标、拖出来的换算（outpaintFrameDragOf 读的还是同一份 preview）
										   全没改 ⇒ 外扩几何与 0.9.0–0.9.10 逐像素相同。 */
										...outpaintHandleStyleOf(handleAnchor || vg.frame, edge),
										cursor: outpaintHandleCursorOf(edge),
										borderColor: dragging === `frame:${edge}` ? "rgba(255,255,255,0.75)" : "transparent",
									},
								})),
								h("div", {
									key: "scale-handle",
									"data-outpaint-scale-handle": "true",
									"aria-label": "拖原图右下角命中区 = 等比缩放原图（同步「原图大小」滑条）",
									title: `拖右下角等比缩放原图（当前 ${Math.round(draft.scale * 100) / 100}×）`,
									onPointerDown: beginDrag("scale", ""),
									onPointerMove: moveDrag,
									onPointerUp: endDrag,
									onPointerCancel: endDrag,
									style: {
										...OUTPAINT_FORM_SCALE_HANDLE_STYLE,
										left: `${vg.ghost.left + vg.ghost.width - OUTPAINT_FORM_HIT_PX}px`,
										top: `${vg.ghost.top + vg.ghost.height - OUTPAINT_FORM_HIT_PX}px`,
										width: `${OUTPAINT_FORM_HIT_PX}px`,
										height: `${OUTPAINT_FORM_HIT_PX}px`,
										background: dragging === "scale" ? "rgba(255,255,255,0.55)" : "transparent",
										borderColor: dragging === "scale" ? "rgba(255,255,255,0.75)" : "transparent",
									},
								}),
							),
						)
						: null,
					),
					h(
						"div",
						{ key: "preview-text", style: { display: "flex", flexDirection: "column", gap: "2px" } },
						h("span", { style: { fontWeight: 600 } }, preview ? `目标画布 ${preview.canvas.width}×${preview.canvas.height} · latent ${preview.latent.width}×${preview.latent.height}` : "画布待取原图尺寸"),
						h(
							"span",
							{ key: "pads-line", style: { opacity: 0.8, fontVariantNumeric: "tabular-nums" } },
							preview && preview.pads
								? `四边 L${preview.pads.left} R${preview.pads.right} T${preview.pads.top} B${preview.pads.bottom} · 方向 ${directionLabel || "无"} · 吸附 ${preview.snap}px · 边距来源：${OUTPAINT_FORM_PADS_SOURCE_LABELS[preview.padsSource] ?? preview.padsSource}`
								: "四边待算（没有原图尺寸时只有「按比例」画板能自算）",
						),
						board.source
							? h("span", { key: "src", style: { opacity: 0.8 } }, `原图 ${board.source.width}×${board.source.height}${board.source.name ? ` · ${board.source.name}` : ""} · 缩放后 ${preview ? `${preview.scaledSource.width}×${preview.scaledSource.height}` : "—"}`)
							: h("span", { key: "missing", style: { opacity: 0.8 } }, board.status === "loading"
								? "正在读取原图尺寸…"
								: board.status === "missing"
									? "工具参数里没有 image 路径：这张表先只读参数，等 comfy_outpaint 带上原图再提交。"
									: board.error !== ""
										? board.error
										: "原图 / 画板读取失败（服务端 /comfyui/outpaint/board 没有回应可读的 error 字段）"),
						/* t41-3) board 失败时把服务端那句真话显示在上面，并给一条重试（只 +1 计数，
						   走的就是同一条 effect 取数路径）；缺省解析出的条目说明也照 board.notes 显示。 */
						/* t51：签名 URL 作废时 board.status 还是 "ready"（原图尺寸是上一轮读到的真值），
						   所以这里单独补一行三态都兜住的真话，并把重试的放行条件放宽到 srcBroken。
						   客户端分不出改过 / 已不在原位 / 读不了哪一种（<img> 读不到 body），文案就写粗一点，
						   但三种都在「变了或不在原位」里面；重试点下去走上面同一条 effect ⇒ 服务端按当前
						   stat 重签 ⇒ 新 URL，旧账在 effect 开头已被清掉。 */
						srcBroken
							? h("span", { key: "src-broken", "data-outpaint-src-broken": "true", style: { color: "var(--dsw-alias-label-secondary)" } }, OUTPAINT_FORM_SRC_BROKEN_NOTE)
							: null,
						/* 0.9.2 ④（真机④）：board 明明量到了原图尺寸、却铸不出可用的原图 URL —— 0.9.1 的 board
						   把用户输入的相对名【原样】交给签名口（outpaintSourceUrl 只认绝对路径），于是
						   source.url = null，卡上就只剩一块写死的「原图」占位，用户看不出为什么。
						   这里把「为什么画不出」写在状态行上（outpaintSourceIssueOf 一份口径），
						   并把「重试」也放行：服务端那条 resolve 口径修好后，重取一次就出图。 */
						sourceIssue !== ""
							? h("span", { key: "src-issue", "data-outpaint-src-issue": "true", style: { color: "var(--dsw-alias-label-secondary)" } }, sourceIssue)
							: null,
						board.status === "error" || srcBroken || sourceIssue !== ""
							? h(
								"button",
								{
									key: "retry",
									type: "button",
									onClick: () => setBoardTick((tick) => tick + 1),
									"data-outpaint-retry": "true",
									title: "参数没变，只是再向 /comfyui/outpaint/board 要一次（原图尺寸 / 条目解析 / 原图 URL 重签）",
									style: { ...OUTPAINT_FORM_INPUT_STYLE, width: "auto", padding: "3px 10px", cursor: "pointer" },
								},
								"重试",
							)
							: null,
						/* 0.9.1 需求②-①：服务端 notes（缺省挑中的条目、向内裁到多少这类解释）默认不显示，只在开发模式下可见。
						   它们讲的「为什么」在常显状态行里已经有等价读数（四边 / 边距来源 / crop 行 / latent 差），
						   所以关掉不丢信息；devMode 下原样输出，一个字都不改（服务端那句真话不能被客户端改写）。 */
						devMode && board.notes.length > 0
							? h("span", { key: "board-notes", "data-outpaint-board-notes": "true", style: { opacity: 0.7, fontSize: "11px" } }, board.notes.join("；"))
							: null,
						/* F7 后半：board 带回 kit 就把外补链可用性写在卡上。detected=false 时必须可见，
						   并把服务端 422（kitMissingError，lib/outpaint.js:851）的要点讲清楚：
						   没有可剪的外补链，这次提交会以 422 被拒。 */
						board.status === "ready" && board.kit
							? h(
								"span",
								/* 0.9.7 ②（backlog 375-378）：可见那一句只剩「未命中 + 点【增链】」；节点类名清单
								   （孤海外补画板可视化 / ImagePadForOutpaint / ImagePadKJ / LayerUtility: ExtendCanvasV2）、
								   服务端 422（kitMissingError，lib/outpaint.js:851）怎么拒、增链这一步到底改什么，
								   整段挪进这一行的 title（tooltip 里一条不少；源码里同时有「外补链：未命中」与
								   「422」这条事实钉也照样成立）。 */
								{
									key: "kit",
									"data-outpaint-kit": board.kit.detected ? "detected" : "missing",
									title: board.kit.detected
										? "这条工作流里有外补画板（或可换成按比例分支 / 核心补边节点）：扩图提交会按它写边距。"
										: "外补链：未命中 —— 这条工作流里没有「孤海外补画板可视化 / 按目标宽高 / 按比例 / 按方向」任一节点，也没有核心 ImagePadForOutpaint / ImagePadKJ / LayerUtility: ExtendCanvasV2；提交会被服务端以 422 拒绝。下面「增链」就是补这条链的：把这条图里的字面边距控件换成外补画板连线，点一次就好（前提：这台机器上画板节点类存在、并且图里认得出落点）。",
									style: { ...OUTPAINT_FORM_KIT_STYLE, color: board.kit.detected ? "var(--dsw-alias-label-secondary)" : "var(--dsw-alias-state-error-primary)" },
								},
								board.kit.detected
									? `外补链：命中（${OUTPAINT_FORM_KIT_LEVEL_LABELS[board.kit.level] ?? board.kit.level}）${board.kit.ratioSupport === false && draft.mode === "targetRatio" ? " · 这条链不支持按比例，已按四边像素写入" : ""}`
									: "外补链：未命中 —— 当前工作流无外补蒙版节点组，点击卡片下方【增链】按钮以正常使用",
							)
							: null,
						/* 0.9.6 t15 需求① · t27：缺链不再是「请换一条工作流」的死路。这条卡自己读到
						   kit.detected===false ⇒ 就地给「增链为扩图」，点了发 POST /comfyui/workflows/outpaint-chain
						   {name, action:"add"}（服务端会先读 /object_info 确认画板节点在这台机器上存在，再改这一条 API 图并记下可撤销的元数据）。
						   判定只看预览表的 kit，不看列表行的 outpaintChain（那条键只在有插件元数据时才有，
						   作者自带画板与旧条目没链在列表里长得一模一样）⇒ 已增链 / 自带链的条目不会出现这颗按钮（需求④）。
						   按钮不带 data-outpaint-kit，免得把「kit 行恰一枚」那条计数钉搞红。 */
						board.status === "ready" && board.kit && board.kit.detected === false
							? h(
								"button",
								{
									key: "add-chain",
									type: "button",
									"data-outpaint-add-chain": chainBusy ? "busy" : "idle",
									disabled: chainBusy,
									onClick: () => {
										addOutpaintChain();
									},
									title: `向 ${OUTPAINT_FORM_CHAIN_ROUTE} 发 {name, action:"add"}：把「${outpaintWorkflowNameOf(board.workflow, workflow)}」里的字面边距控件换成外补画板连线（只改这一条 API 图，并写下可撤销的增链元数据）`,
									style: { ...OUTPAINT_FORM_INPUT_STYLE, width: "auto", padding: "3px 10px", cursor: chainBusy ? "default" : "pointer" },
								},
								/* 0.9.7 ②（队长裁定）：可见文字对齐 backlog 那句里的「【增链】按钮」⇒ 按钮就叫「增链」。
								   这条动作的真名、POST 落点、可撤销元数据那些细节仍在上面的 title 里；
								   设置页抽屉那颗是图案按钮，aria-label 照旧写「增链为扩图 条目名」（读屏那条不红）。 */
								chainBusy ? "增链中…" : "增链",
							)
							: null,
						chainNote !== ""
							? h("span", { key: "chain-note", "data-outpaint-chain-note": "true", title: chainNoteDetail, style: { ...OUTPAINT_FORM_KIT_STYLE, color: chainNote.indexOf("增链失败") === 0 ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-secondary)" } }, chainNote)
							: null,
						/* 0.9.1 需求②-①（t6 F-02）：默认视图只留【一句】短句（带 data-outpaint-hint，值是 "short"），
						   那条 169 字的完整口径句收进开发模式（值换成 "full"）。两种模式下这一行都有且只有一枚，
						   §3 钉默认只出现短句、长句里那些独有措辞默认 ×0；§3d 钉开发模式下长句原样回来。
						   为什么默认还要留一句：0.9.1 起四条命中区（三边 + 原图右下角）全隐形，
						   「光标才会变」这件事得有个地方说一次；同样的话读屏那边在画布 aria-label 里已经给过。
						   0.9.5 #5：长句里那枚「0.9.1 起这些手柄不可见」的版本标记删了 —— 这条事实今天没变
						   （手柄仍然不可见，只是命中区在光标变化时露出来），用户不需要版本号就能读懂；
						   下面那四条措辞钉（命中区在光标变成 / 这些手柄不可见 / 等比缩放原图大小 / 落点按阈值归零）
						   一字未动，只有版本前缀没了。 */
						devMode
							? h("span", { key: "drag-hint", "data-outpaint-hint": "full", style: OUTPAINT_FORM_DRAG_STYLE }, "拖画布空白 = 平移视角（＋/－ 与「复位视角」只改视角，不动扩图参数）· 按住原图拖 = 同时改四边（视角不动，画布大小不变；0.9.3 ② 按真机反馈加回）· 拖原图右下角 = 等比缩放原图大小（同步「原图大小」滑条；「目标分辨率」档下目标宽高不动，四边跟着联动，0.9.3 ⑧）· 拖尺寸框右/下边或右下角 = 改目标尺寸（切到能表达它的档；这些手柄不可见，命中区在光标变成 ←→ / ↕ / ↘ 时才露出来）· 落点按「像素吸附」阈值贴边归零（四边比阈值还小就当贴在原图边上归 0，其余保留你拖到的整数，0.9.3 ⑩）")
							: h("span", { key: "drag-hint", "data-outpaint-hint": "short", style: OUTPAINT_FORM_DRAG_STYLE }, reposition === true
								/* 0.9.11 R3：开关打开时这一枚短句要说真话（这一发不是「调四边」那么笼统，
								   而是「把裁框挪位置」）。默认（关着）这一串与 0.9.5–0.9.10 逐字节相同。
								   0.9.11 retest 复测③：这一枚现在是【默认】态，短句照旧要过
								   verify-outpaint-card-render.mjs F-02 的两条钉（≤80 字 + 四个手势关键词
								   「调四边 / 缩放 / 改尺寸 / 平移视角」都在），所以措辞收成
								   「调四边而每轴之和不变」——既说「挪」也说守恒，长度 69 字。 */
								? "按住原图 = 挪裁框（调四边而每轴之和不变） · 拖原图右下角 = 缩放原图 · 拖目标框边/角 = 改尺寸 · 拖画布空白 = 平移视角"
								: "拖原图 = 调四边 · 拖原图右下角 = 缩放原图 · 拖目标框边/角 = 改尺寸 · 拖画布空白 = 平移视角"),
						/* 0.9.11 R3（用户 2026-12-24 验收③）：拖手柄把控件表切了行 / 挪完裁框之后，那句话以前
						   只落在最下面那行灰字 note 里（离预览区远、颜色淡），用户读成「手柄调不了」。
						   这里在同一处、用警示色把它顶出来一行；灰字 note 照旧写（别的链路还在读它）。
						   颜色写法沿用上面 chain-note 那枚的行内 var() —— 不新增 OUTPAINT_FORM_* 常量
						   （card-render §6 要求每个常量被引用 ≥2 次，加一枚一次性常量会自己红）。 */
						dragNotice
							? h("span", {
								key: "drag-notice",
								"data-outpaint-drag-notice": dragNotice.kind,
								role: "status",
								"aria-live": "polite",
								title: "这一行讲的是刚才那一次拖动改了什么（参数仍在预览表里，随时能改回来）",
								style: { ...OUTPAINT_FORM_DRAG_STYLE, color: "var(--dsw-alias-state-warn-primary, inherit)", fontWeight: 600 },
							}, dragNotice.text)
							: null,
						/* 0.9.1 需求②-九（最小版）：把这张表到底是哪几侧在外扩写成人话。数值就是状态行
						   「四边 L… R… T… B…」那份 preview.pads，不另起一张表；t4 的控件表把方向标识挂到行标签上时复用同一个
						   outpaintDirectionOf。为什么值得单独标：恰有一条边非 0 时，GH_MaskCropV2 的裁剪框会退化成那一条带
						   （t1 §4-R1：docs/0.9.1-outpaint-recon.md:110-123），模型看到的参考就不是整张原图 ——
						   服务端那条补偿由 t2 修，卡片先把这种形状在界面上说清楚，不让人对着灰带猜。 */
						preview && directionLabel !== ""
							? h(
								"span",
								{ key: "direction-line", "data-outpaint-direction": directionLabel, style: OUTPAINT_FORM_DRAG_STYLE },
								`方向：${directionLabel}${outpaintDirectionCountOf(preview.pads) === 1 ? "（只有这一侧外扩：模型看到的裁剪框会退化成这一条带，参考会失真 —— 把另一侧也给一点，或改用四边都有外扩的设法）" : ""}`,
							)
							: null,
						geom && geom.cropped
							? h(
								"span",
								{ key: "crop-line", style: { ...OUTPAINT_FORM_DRAG_STYLE, color: "var(--dsw-alias-state-warn-primary, inherit)" }, "data-outpaint-crop": "true" },
								/* 0.9.11 复测② D2（队长 2026-12-24 裁定「所见即所得」）：这一行原先只印生效值，
								   末尾甩一句「裁不到这么深时服务端会在 notes 里讲」——用户打的是 652、框里显示的是
								   被画板每轴保底夹过的 599，那 53px 像凭空消失了。现在把【请求 / 生效 / 差】三个数
								   当场端出来（draft.pads = 卡片上打的那份，preview.pads = 服务端生效的那份），
								   图上那截虚线本来就按生效值画 ⇒ 数字与图一致，不再有"偷偷夹小"。 */
								(() => {
									const cutText = (edge) => {
										const typed = Number(draft.pads ? draft.pads[edge] : 0) || 0;
										const live = Number(preview.pads[edge]) || 0;
										if (typed >= 0 || live >= 0 || typed === live) return "";
										return `${OUTPAINT_FORM_EDGE_LABELS[edge]} 请求 ${typed}px / 生效 ${live}px（被画板保底夹掉 ${Math.abs(typed) - Math.abs(live)}px）`;
									};
									const clamped = ["left", "right", "top", "bottom"].map(cutText).filter((t) => t !== "").join("；");
									const cut = (edgeA, edgeB) => Math.abs(Math.min(0, preview.pads[edgeA])) + Math.abs(Math.min(0, preview.pads[edgeB]));
									return `向内裁：原图块有 ${cut("left", "right")}×${cut("top", "bottom")}px 落在目标框外（图上那截虚线半透明 = 会被裁掉的像素；这一发按生效值画）。${clamped === "" ? "" : `被夹小的轴：${clamped}。`}${clamped === "" ? "「孤海外补画板（可视化）」每轴保底 10% 原图：这一次没触到上限。" : "这台 ComfyUI 有核心 ImageCrop 时，向内裁由插件在画板上游预裁原图完成（成图里裁框之外不再留原图，画布尺寸不变）；缺该节点才退回画板自己裁（每轴保底 10% 原图）。"}`;
								})(),
							)
							: null,
						preview && preview.cropGap !== 0
							? h(
								"span",
								{ key: "latent-gap", style: { ...OUTPAINT_FORM_DRAG_STYLE, color: "var(--dsw-alias-state-warn-primary, inherit)" } },
								`latent 与画布差 ${preview.cropGap}px：编码器 cover-crop 超过服务端容差 ${OUTPAINT_FORM_CROP_TOL}px 会以 400 拒绝（把「像素吸附」调到 8/16/32/64 即可对齐）。`,
							)
							: null,
					),
				),
				/* 0.9.1 需求③ → 0.9.3 ⑤⑦（真机⑤⑦）：这一段现在是【多轮】内联画廊。
				   0.9.2 只有一个槽（`gallery` 每次被整体替换）⇒ 第二次「再次重抽」把第一次那排顶掉（真机⑤），
				   抽 N 张时中途只有最后一张（真机⑦）。现在按 roundsState 渲染：
				   · 一轮 = 一次提交（含重抽 / 改提示词重抽），旧轮【永不覆盖】；标题「第 N 轮」+ 那一轮的参数摘要，
				     所以「这张是哪一轮、当时什么参数」回头看得到；
				   · 一轮里先按抽数摆【占位格】（标抽号），随 t2 的逐张 live 事件按格子号填，跑完保持整排
				     （见上面 galleryTileOf 的三态）；
				   · 上限 OUTPAINT_CARD_ROUND_LIMIT 轮，更早的折进【计数】而非静默删（内存保护，且用户看得见
				     「另有 N 轮已折叠」，队长裁定 2）；每轮最多 OUTPAINT_CARD_TILE_LIMIT 格；
				   · 显示边界：只卡内（按 cardRun 认领），不给卡片 run 盖 turnId ⇒ 宿主回合尾那份画廊不会
				     再显示一遍（真机⑤ 的重复显示有一半来自那里）。
				   `gallery`（0.9.1 那份回执数据）继续驱动【提交级失败】、【一张都没有】与【debug 步骤取不回】
				   那三条真话，语义一字未改；只有缩略图的数据源换成按格子的那一份。 */
				roundsState.rounds.length === 0 && gallery === null
					? null
					: h(
						"div",
						{ key: "outpaint-gallery", "data-outpaint-gallery": "true", style: OUTPAINT_FORM_GALLERY_SECTION_STYLE },
						h(
							"div",
							{
								key: "gallery-head",
								"data-outpaint-gallery-head": "true",
								/* 0.9.4 #20（队长裁定 #R-2 = C1：只校正【对外口径】，产品行为一行未改）：真机那句
								   「同一张扩图卡连做两轮，只剩最后一轮」的成因由 tests/probe-0.9.4-card-rounds.mjs
								   （ALL PASS 32/32）判掉 (a) 同 cardRun 原位并轮与 (b) 保留窗 5 轮 / 卡片记忆 LRU 8，
								   落在 (c)：每一次新的 comfy_outpaint 调用 = 新的 callId = 另一个回合节点 = 【另一张卡】，
								   各记自己的轮次。「保留最近 5 轮」从来就是【同一张卡内】的口径（outpaintRoundAppendOf /
								   OUTPAINT_CARD_ROUND_LIMIT / 存储键 comfyui.outpaint.card.<sessionId>.<callId> 一行未动）。
								   ⇒ 这里只把那句口径写进 title + aria-label（t17 D 删掉的可见小字不加回来）；
								   C2（卡头给「上一张卡」入口）留 0.9.5 候选，C3（跨 callId 聚合成一张卡）本轮明确不做。 */
								title: "内联画廊：同一张扩图卡内保留最近 5 轮（更早的轮次折进折叠计数）；每一次新的 comfy_outpaint 调用是另一张卡，各记自己的轮次",
								"aria-label": "内联画廊：同一张扩图卡内保留最近 5 轮；每一次新的 comfy_outpaint 调用是另一张卡",
								style: OUTPAINT_FORM_GALLERY_HEAD_STYLE,
							},
							/* 0.9.3 t17 D（真机第三批·文案）：头部只留【读数】——轮数、折叠数、本次产物数。
							   删掉的两句解释：「卡内保留最近 5 轮」（上限在下面的 data-outpaint-rounds-note
							   与折叠注里仍然说得到）、「点缩略图放大」（每格本来就有 aria-label「放大 …」
							   与 title，键盘也按得开）⇒ 信息没丢，只是不再占一行小字。
							   0.9.4 #20 把「同一张卡内 / 换一次调用就是另一张卡」放进口径挂点（上面的 title），
							   可见文案仍然是纯读数 ⇒ t17 D 的方向不变。 */
							`内联画廊 · ${roundsState.rounds.length} 轮${roundsState.folded > 0 ? ` · ${outpaintRoundFoldNoteOf(roundsState.folded)}` : ""}${gallery && gallery.files.length > 0 ? ` · 本次产物 ${gallery.files.length} 张${galleryStepCount > 0 ? ` · 其中 debug 步骤图 ${galleryStepCount} 张` : ""}` : ""}`,
						),
						/* 0.9.3 ③（真机③）：「复位」清掉【本卡】的记忆（draft / 视角 / 轮次），
						   下一次开卡回到 args + 初始常量 —— 记忆不能变成关不掉的粘性。
						   只删这一张卡的键（sessionId+callId），别的卡不受影响。 */
						h(
							"div",
							{ key: "gallery-actions", "data-outpaint-card-actions": "true", style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
							h(
								"button",
								{
									key: "card-reset",
									type: "button",
									"data-outpaint-card-reset": "true",
									disabled: cardKey === "",
									"aria-disabled": cardKey === "" ? "true" : "false",
									title: cardKey === "" ? "这张卡没有会话/调用标识，本来也没记忆可清" : "清掉这张卡记住的参数、视角与轮次（别的预览表不受影响），本轮内存里的当前值也回到初始",
									onClick: resetCardMemory,
									style: OUTPAINT_FORM_BUTTON_STYLE,
								},
								"复位（清掉这张卡的记忆）",
							),
							roundsState.rounds.length > 0
								? h("span", { key: "rounds-note", "data-outpaint-rounds-note": String(roundsState.rounds.length), style: { opacity: 0.7, fontSize: "11px" } }, `${roundsState.rounds.length} 轮 · 最近一轮在最后一排`)
								: null,
						),
						gallery && gallery.error
							? h("div", { key: "gallery-error", "data-outpaint-gallery-error": "true", style: OUTPAINT_FORM_GALLERY_BROKEN_STYLE }, `画廊暂时没图：${gallery.error}`)
							: null,
						...roundsState.rounds.map((round) => h(
							"div",
							{
								key: `round-${round.cardRun}`,
								"data-outpaint-round": "true",
								"data-outpaint-round-seq": String(round.seq),
								"data-outpaint-round-run": round.cardRun,
								"data-outpaint-round-closed": round.closed ? "true" : "false",
								style: { display: "flex", flexDirection: "column", gap: "4px", borderTop: "1px solid var(--dsw-border-color, rgba(255,255,255,0.12))", paddingTop: "6px" },
							},
							h(
								"div",
								{ key: "round-head", "data-outpaint-round-head": "true", style: OUTPAINT_FORM_GALLERY_HEAD_STYLE },
								`${outpaintRoundTitleOf(round.seq)} · ${round.params} · 已落地 ${outpaintRoundFilledOf(round)}/${round.slots.length} 抽${round.closed ? "" : " · 生成中"}${outpaintRoundFailedOf(round) > 0 ? ` · 失败 ${outpaintRoundFailedOf(round)} 抽` : ""}`,
							),
							round.error
								? h("div", { key: "round-error", "data-outpaint-round-error": "true", style: OUTPAINT_FORM_GALLERY_BROKEN_STYLE }, round.error)
								: null,
							h(
								"div",
								{ key: "round-strip", "data-outpaint-round-strip": "true", "data-outpaint-gallery-strip": "true", style: OUTPAINT_FORM_GALLERY_STYLE },
								...round.slots.map((slot) => galleryTileOf(round, slot)),
							),
						)),
						gallery && gallery.files.length === 0 && !gallery.error
							? h(
								"div",
								{ key: "gallery-empty", "data-outpaint-gallery-empty": "true", style: OUTPAINT_FORM_GALLERY_BROKEN_STYLE },
								"这次回执里没有可显示的文件（服务端一张都没落地时就 502 了，具体原因见插件日志与上面那行状态）。",
							)
							: null,
						/* 步骤图取回失败的那几步（debugFiles 里 path 为 null）：照实说，不画破图。 */
						galleryMissing.length > 0
							? h(
								"div",
								{ key: "gallery-missing", "data-outpaint-gallery-missing": "true", style: OUTPAINT_FORM_GALLERY_BROKEN_STYLE },
								galleryMissing.map((row) => `${row.label}：${row.note}`).join("；"),
							)
							: null,
					),
				h("textarea", {
					ref: promptRef,
					value: draft.prompt,
					rows: 3,
					placeholder: "提示词（模型会把「移除图像中的灰色区域，无缝自然延展为完整图像。」拼进去）",
					style: { ...OUTPAINT_FORM_INPUT_STYLE, width: "100%", minHeight: "56px", resize: "vertical", fontFamily: "inherit" },
					onChange: (event) => patch({ prompt: String(event.target.value ?? "") }),
					"aria-label": "扩图提示词",
				}),
				h(
					"div",
					{ key: "submit-row", "data-outpaint-submit-row": "true", style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
					h(
						"button",
						{
							type: "button",
							"data-outpaint-submit": "true",
							/* 0.9.3 ⑤⑦：submitOutpaint 现在收一个【可选】的轮次说明串（重抽那两条按钮用），
							   所以这里不能把 click 事件对象直接交给它（那会被当成说明串塞进 note）。 */
							onClick: () => {
								void submitOutpaint();
							},
							/* F8：零外扩（或没有 image / 没有 sessionId）时按钮直接禁用，
							   原因写在 title 和下面那行读得出的中文里，不让用户空跑一趟。 */
							disabled: submitting || blockedReason !== "",
							"aria-disabled": submitting || blockedReason !== "" ? "true" : "false",
							title: blockedReason !== "" ? blockedReason : "",
							style: {
								...OUTPAINT_FORM_BUTTON_ACTIVE_STYLE,
								padding: "4px 12px",
								opacity: submitting || blockedReason !== "" ? 0.55 : 1,
								cursor: submitting ? "progress" : blockedReason !== "" ? "not-allowed" : "pointer",
							},
						},
						submitting ? "扩图执行中…" : "生成扩图",
					),
					/* 0.9.3 ⑥（真机⑥）：这两枚就在「生成扩图」旁边（同一个 flex 行、紧邻、DOM 序在它之后），
					   用户不用滚到会话结尾去找。两条都只在卡内走同一条 submitOutpaint 链路
					   （见上面 redrawSame / redrawPrompt 那段：新 cardRun、不发 seed、不 sendUser、不打
					   插件那条直跑重试路由），产物进【上面那圈轮次】，旧轮保留。
					   禁用态跟「生成扩图」一致（执行中 / 被拦原因非空时都不让再排一轮）——
					   「改变提示词重抽」只是把焦点交给提示词框，不改任何参数，所以只在执行中禁用。 */
					h(
						"button",
						{
							key: "redraw-same",
							type: "button",
							"data-outpaint-redraw": "same",
							onClick: redrawSame,
							disabled: submitting || blockedReason !== "",
							"aria-disabled": submitting || blockedReason !== "" ? "true" : "false",
							title: blockedReason !== "" ? blockedReason : "按当前参数再抽一轮（新的一条轮次，上一轮的图留着；不带 seed ⇒ 服务端重新随机）",
							style: {
								...OUTPAINT_FORM_BUTTON_STYLE,
								padding: "4px 12px",
								opacity: submitting || blockedReason !== "" ? 0.55 : 1,
								cursor: submitting ? "progress" : blockedReason !== "" ? "not-allowed" : "pointer",
							},
						},
						"再次重抽",
					),
					h(
						"button",
						{
							key: "redraw-prompt",
							type: "button",
							"data-outpaint-redraw": "prompt",
							onClick: redrawPrompt,
							disabled: submitting,
							"aria-disabled": submitting ? "true" : "false",
							title: "把焦点交给下面的「扩图提示词」框：改完按「生成扩图」就是新的一轮（旧轮保留）",
							style: {
								...OUTPAINT_FORM_BUTTON_STYLE,
								padding: "4px 12px",
								opacity: submitting ? 0.55 : 1,
								cursor: submitting ? "progress" : "pointer",
							},
						},
						"改变提示词重抽",
					),
					/* 已提交态：切到这里并保留参数可读（输入框照旧显示当前值，可改可再提交）。 */
					submitted
						? h(
							"span",
							{ key: "submitted", "data-outpaint-submitted": "true", style: { ...OUTPAINT_FORM_KIT_STYLE, color: "var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary))" } },
							`已提交 · 画布 ${submitted.canvas} · latent ${submitted.latent} · 四边 ${submitted.pads} · 产物 ${submitted.files} 张`,
						)
						: null,
					h(
						"span",
						{ key: "note", style: { color: blockedReason !== "" && !submitted ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-secondary)", fontSize: "12px" } },
						note !== "" ? note : blockedReason,
					),
				),
				submitted && Array.isArray(submitted.notes) && submitted.notes.length > 0
					? h("div", { key: "submitted-notes", style: { opacity: 0.75, fontSize: "11px" } }, submitted.notes.join("；"))
					: null,
				/* 需求③：点开缩略图用的灯箱就是既有那一份（assetLightbox）——这里只交 path/name/kind、
				   sessionId，以及「这张取不到」时的错误回调；不另起一份预览层，零新依赖。
				   stage / 拖拽参数是可选的，卡片这张不传（扩图产物已经在对话里，不需要再往画板拖）。 */
				galleryOpen === null
					? null
					: assetLightbox(galleryOpen, () => setGalleryOpen(null), {
						sessionId,
						broken: galleryBroken[galleryOpen.path] === true,
						onMediaError: () => {
							const lost = galleryOpen.path;
							setGalleryBroken((current) => (current[lost] === true ? current : { ...current, [lost]: true }));
						},
					}),
			);
		}

		function ComfyTtsFormCardSafe(props) {
			return h(ComfyTtsCardBoundary, null, h(ComfyTtsFormCard, props));
		}

		/* A2 渲染器：node.data 就是 Definition 交出来的 { turn, anchorSeq, calls:[{callId,argsRaw}] }。
		   每个 call 一张表，props 拼成 T3 那张卡认识的形状（block.call.argsRaw 取工具参数），
		   卡片的「清单拉取 / 勾选 / 次数 / 提交」一概复用，不另写一套。 */
		function ComfyTtsFormNode(props) {
			const node = props && props.node ? props.node : null;
			const value = node && node.data ? node.data : null;
			const calls = value && Array.isArray(value.calls) ? value.calls : [];
			const sessionId = props && typeof props.sessionId === "string" ? props.sessionId : "";
			const cwd = props && typeof props.cwd === "string" ? props.cwd : "";
			if (calls.length === 0) return null;
			try {
				window.__dshComfyLastTtsFormNode = { turn: value.turn, calls: calls.length };
			} catch {
				// 诊断写入失败不影响渲染
			}
			return h(
				"div",
				{
					"data-comfyui-tts-form": value.turn,
					style: { display: "flex", flexDirection: "column", gap: "10px", maxWidth: "min(760px, 100%)", boxSizing: "border-box" },
				},
				calls.map((call, index) =>
					h(ComfyTtsFormCardSafe, {
						key: call.callId || `tts-form-${index}`,
						phase: "result",
						callId: call.callId || "",
						block: { kind: "tool-result", call: { name: TTS_FORM_TOOL_NAME, argsRaw: call.argsRaw }, content: [] },
						sessionId,
						cwd,
					}),
				),
			);
		}

		function ComfyTtsFormCard(props) {
			const { useEffect, useMemo, useRef, useState } = React;
			const block = props.block;
			const phase = typeof props.phase === "string" ? props.phase : "";
			const sessionId = typeof props.sessionId === "string" ? props.sessionId : "";
			const callId = typeof props.callId === "string" ? props.callId : "";
			const cwd = typeof props.cwd === "string" ? props.cwd : "";
			const args = useMemo(() => ttsFormToolArgs(block), [block]);
			const text = args && typeof args.text === "string" ? args.text : "";
			const language = args && typeof args.language === "string" ? args.language : "";
			const gender = args && typeof args.gender === "string" ? args.gender : "";
			const namedVoice = args && typeof args.voice === "string" ? args.voice : "";
			// 0.5.0 真机诊断：卡片一旦被宿主挂上就先记一笔，配合 __dshComfyDiag() 区分
			// 「注册没命中（entryKey≠toolName）」与「卡片自己渲染崩了」。
			try {
				window.__dshComfyLastTtsCard = { phase, callId, hasBlock: !!block, text };
			} catch {
				// 诊断写入失败不影响卡片
			}
			// catch 里要读结果文本，但 block 不能进依赖表（对象身份不稳定会反复重发请求）
			const blockRef = useRef(block);
			blockRef.current = block;

			const [payload, setPayload] = useState(null);
			const [loadState, setLoadState] = useState("loading"); // loading | ready | error
			const [loadNote, setLoadNote] = useState("");
			const [reloadTick, setReloadTick] = useState(0);
			const [picked, setPicked] = useState(null); // null＝用户没动过，用默认勾选
			const [count, setCount] = useState(() => readTtsCountOverride()); // null＝还没临时值
			const [submitState, setSubmitState] = useState("idle");
			const [receipt, setReceipt] = useState(null);
			const [priorNote, setPriorNote] = useState("");
			// 0.5.0 真机第 49 轮：筛选切换 / 音色样本试听 / 矩阵结果（音色×第N抽的音频控件）
			const [showAll, setShowAll] = useState(false);
			const [playingVoice, setPlayingVoice] = useState("");
			const [previewNote, setPreviewNote] = useState("");
			const previewAudioRef = useRef(null);
			const [results, setResults] = useState(() => readTtsResult(callId));
			const [saveNote, setSaveNote] = useState("");
			/* 0.7.0 需求②：哪个结果文件已经存进会话，按【文件路径】记在组件状态里。原来只有一行
			saveNote 文案（下一次点任何保存动作都被顶掉），用户回头又点一遍、又落一份副本。
			记在这里 ⇒ 组件重渲染（勾选卡一直在重绘）也不会忘；存失败的文件不进这个集合，照旧可重试。 */
			const [savedFiles, setSavedFiles] = useState(() => new Set());
			const isSaved = (file) => savedFiles.has(file);

			/* 0.5.0 真机第 49 轮修正：试听不再抽一个常驻 <audio controls> 抽屉（用户看到的
			   0:00 / 无声多半是控件没拿到流），改成点一下就用 Audio() 播一遍，再点或播完即停。 */
			const stopPreviewAudio = () => {
				const audio = previewAudioRef.current;
				previewAudioRef.current = null;
				if (audio) {
					try {
						audio.onended = null;
						audio.onerror = null;
						audio.pause();
					} catch {
						// 播放器已释放
					}
				}
				setPlayingVoice("");
			};
			const playPreview = (path) => {
				if (playingVoice === path) {
					stopPreviewAudio();
					return;
				}
				stopPreviewAudio();
				setPreviewNote("");
				try {
					const audio = new window.Audio(ttsSampleSrc(path));
					previewAudioRef.current = audio;
					setPlayingVoice(path);
					audio.onended = () => {
						if (previewAudioRef.current === audio) stopPreviewAudio();
					};
					audio.onerror = () => {
						if (previewAudioRef.current !== audio) return;
						stopPreviewAudio();
						setPreviewNote("试听失败：样本音频没取到，确认插件管理页已「刷新」（新增的 /comfyui/tts/sample 路由要服务端重载）。");
					};
					void audio.play().catch((error) => {
						if (previewAudioRef.current !== audio) return;
						stopPreviewAudio();
						const message = error instanceof Error ? error.message : String(error);
						setPreviewNote(`试听失败：${message}`);
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					setPreviewNote(`试听失败：${message}`);
				}
			};
			useEffect(() => () => stopPreviewAudio(), []);

			/* 清单来源：工具跑完（phase==="result"）之后按工具参数去路由拉一份结构化清单
			   （跟 ttsFormPayloadOf 同源）。参数没变就不重发；「刷新清单」只 bump reloadTick。 */
			useEffect(() => {
				if (phase !== "result") return undefined;
				let cancelled = false;
				setLoadState("loading");
				setLoadNote("");
				const params = new URLSearchParams();
				if (text !== "") params.set("text", text);
				if (language !== "") params.set("language", language);
				if (gender !== "") params.set("gender", gender);
				const qs = params.toString();
				void window
					.fetch(`${TTS_FORM_VOICES_ROUTE}${qs === "" ? "" : `?${qs}`}`, { cache: "no-store" })
					.then(async (response) => {
						const data = await response.json().catch(() => null);
						if (cancelled) return;
						if (data && Array.isArray(data.voices)) {
							setPayload(data); // data.error / data.workflowError 留在 payload 里，渲染那侧分开显示
							setLoadState("ready");
							return;
						}
						throw new Error((data && data.error) || `HTTP ${response.status}`);
					})
					.catch((error) => {
						if (cancelled) return;
						const message = error instanceof Error ? error.message : String(error);
						const fallback = ttsFormRosterFromResult(blockRef.current);
						if (fallback.voices.length > 0) {
							setPayload(fallback);
							setLoadState("ready");
							setLoadNote(`音色清单路由不可达（${message}）；下面是从工具结果文本里读出来的${fallback.truncated ? "（工具文本只列了前 40 条）" : ""}。`);
						} else {
							setPayload(null);
							setLoadState("error");
							setLoadNote(message);
						}
					});
				return () => {
					cancelled = true;
				};
			}, [phase, text, language, gender, reloadTick]);

			// 「已提交」落 localStorage（刷新／折叠后这张卡还在，回执不能只活在组件里）
			useEffect(() => {
				if (callId === "") return undefined;
				try {
					const raw = window.localStorage ? window.localStorage.getItem(TTS_SUBMIT_LS_PREFIX + callId) : null;
					if (typeof raw === "string" && raw !== "") {
						const parsed = JSON.parse(raw);
						if (parsed && typeof parsed.text === "string") setPriorNote(parsed.text);
					}
				} catch {
					// 读不到就只显示当前组件里的回执
				}
				setResults(readTtsResult(callId));
				return undefined;
			}, [callId]);

			/* 表格清单：payload.voices 是服务端按模型给的语种/性别筛过的那份；allVoices 只在
			   真筛掉了东西时才出现，用来做「显示全部音色」。 */
			const matchedVoices = payload && Array.isArray(payload.voices) ? payload.voices : [];
			const allVoices = payload && Array.isArray(payload.allVoices) ? payload.allVoices : [];
			const canShowAll = allVoices.length > matchedVoices.length;
			const voices = showAll && canShowAll ? allVoices : matchedVoices;
			const voicePaths = useMemo(() => voices.map((row) => (row && typeof row.path === "string" ? row.path : "")).filter((path) => path !== ""), [payload, showAll]);
			/* 默认勾选（0.5.0 真机第 49 轮修正）：用户要求「不预勾选任何语音」——列表已经是按
			   语种/性别筛过的那份，预勾 suggested 反而让人以为已经替自己选好了。唯一例外是
			   用户点名了某个音色（voice 参数），那时只勾它一个，省得再找。 */
			const defaultPicked = useMemo(() => {
				if (!payload) return [];
				const pathSet = new Set(voicePaths);
				return namedVoice !== "" && pathSet.has(namedVoice) ? [namedVoice] : [];
			}, [payload, voicePaths, namedVoice]);
			const chosen = picked === null ? defaultPicked : picked;
			const toggleVoice = (path) => {
				setPicked(chosen.indexOf(path) >= 0 ? chosen.filter((item) => item !== path) : chosen.concat([path]));
			};

			/* 次数优先级：临时值(localStorage) > 工具 defaults.count（它就是设置页 ttsCount，服务端
			   resolveTtsCount 已经折好了）> 兜底 2。拖动即时写临时值，所以「表单再次打开优先临时值」。 */
			const defaultCount = clampTtsCount(payload && payload.defaults ? payload.defaults.count : null);
			const countValue = count !== null ? count : (defaultCount !== null ? defaultCount : TTS_FORM_COUNT_FALLBACK);
			const countSource = count !== null ? "临时值（只影响这张卡）" : defaultCount !== null ? "工具默认值（＝设置页 ttsCount）" : "默认值";
			const onCountChange = (event) => {
				const next = clampTtsCount(event && event.target ? event.target.value : null);
				if (next === null) return;
				setCount(next);
				writeTtsCountOverride(next);
			};

			const matrixRows = chosen.length * countValue;
			const tooMany = matrixRows > TTS_RUN_MAX_ROWS;
			const busy = submitState === "busy";
			const canSubmit = chosen.length > 0 && !busy && !tooMany && text !== "" && sessionId !== "";

			const submit = async () => {
				if (!canSubmit) return;
				setSubmitState("busy");
				setReceipt(null);
				const body = { sessionId, text, voices: chosen, count: countValue };
				if (cwd !== "") body.cwd = cwd; // 服务端按 cwd 落会话工作目录（lib/routes/tts.js:134）
				if (payload && payload.workflow && typeof payload.workflow.name === "string" && payload.workflow.name !== "") body.workflow = payload.workflow.name;
				// params 加在最后一个键之后：不带它时，提交体与 0.6.3 之前逐字节一致（旧流程零变化）。
				const runParams = ttsRunParamsOf(args) || ttsRunParamsOf(payload);
				if (runParams !== null) body.params = runParams;
				let outcome;
				try {
					outcome = await jsonPostStatus(TTS_FORM_RUN_ROUTE, body);
				} catch (error) {
					outcome = { status: 0, ok: false, data: null, transport: error instanceof Error ? error.message : String(error) };
				}
				const data = outcome.data;
				if (outcome.ok && data && data.ok === true) {
					const rows = Array.isArray(data.rows) ? data.rows : [];
					const total = data.matrix && Number.isFinite(data.matrix.rows) ? data.matrix.rows : rows.length || matrixRows;
					const landed = rows.filter((row) => row && Array.isArray(row.files) && row.files.length > 0).length;
					const line = `已提交 ${chosen.length} 音色 × ${countValue} 次（共 ${total} 次渲染）· ${landed === total ? "全部落盘" : `${landed}/${total} 条落盘`}`;
					const bad = rows.find((row) => row && (typeof row.error === "string" && row.error !== "" || (Array.isArray(row.failures) && row.failures.length > 0)));
					const detail = bad ? String(bad.error || (bad.failures || []).join("；")) : "";
					setReceipt({ ok: true, text: line, detail });
					setPriorNote(line);
					// 结果区：按「克隆源 × 第 N 抽」留一份（音频控件要能对应上哪段来自哪个样本）
					const keep = rows.filter((row) => row && (Array.isArray(row.files) ? row.files.length > 0 : false));
					if (keep.length > 0) {
						// 多批并存：同一张表点第二、第三次开始生成，结果区追加「第 N 批」，
						// 不再覆盖上一批（真机：第二次的产物只在资产栏可见，表里看不到）。
						const latest = readTtsResult(callId);
						const prevRuns = latest && Array.isArray(latest.runs) ? latest.runs : [];
						const value = { runs: [{ at: Date.now(), count: countValue, rows: keep }, ...prevRuns].slice(0, 12) };
						setResults(value);
						writeTtsResult(callId, value);
					}
					try {
						if (callId !== "" && window.localStorage) window.localStorage.setItem(TTS_SUBMIT_LS_PREFIX + callId, JSON.stringify({ text: line, at: Date.now() }));
					} catch {
						// 存不下就只影响刷新后的那行提示
					}
				} else {
					const why = (data && data.error) || outcome.transport || `HTTP ${outcome.status}`;
					setReceipt({ ok: false, text: `提交失败（HTTP ${outcome.status}）：${why}`, detail: "" });
				}
				setSubmitState("idle"); // 不锁死：改完勾选还能再提一次
			};

			/* 结果文件的两个保存动作跟资产边栏同源：/comfyui/assets/save 落会话、
			   /comfyui/assets/raw 取 blob 走系统「另存为」。
			   0.7.0 需求②：已经保存过的文件直接返回（重复点不再发请求），成功才记进 savedFiles ——
			   失败不进账（按钮还能再点），「另存为」不受这条影响。
			   0.7.1 需求⑥（裁决＝方案 A：保存＝复制到会话，不搬走 tmp 原件）：服务端 200 的响应体里
			   带的是【会话里的新路径 dest】，按钮态现在以 dest 为准（需求点名的「不再只记旧 tmp 路径」）。
			   旧键（回执里的 tmp 路径）【同时保留】，两条理由：① 这些按钮递进来的仍然是回执里的 tmp
			   路径，只记 dest 会让按钮在资产列表刷新之前还能再点一次，多复制出一份 `-<i>` 的重复文件；
			   ② 已经只记了 tmp 键的旧状态继续有效（savedFiles 是组件内状态，刷新即清，没有迁移负担）。
			   渲染那一侧【不改写路径】，仍然用回执里的 tmp 路径 —— 保存后原件还在原地，
			   /comfyui/assets/raw?path=<tmp> 照样出图，这才是需求⑥ 不裂图的根因。 */
			const saveResultToSession = async (file) => {
				if (savedFiles.has(file)) return;
				setSaveNote("");
				try {
					const response = await window.fetch("/comfyui/assets/save", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ path: file, sessionId }),
					});
					let dest = "";
					if (response.ok) {
						try {
							const body = await response.json();
							if (typeof body?.path === "string") dest = body.path;
						} catch {
							/* 响应体读不动也不回滚：服务端已经落盘了，dest 只是按钮态的补充键 */
						}
					}
					if (response.ok) {
						setSavedFiles((current) => {
							const next = new Set(current);
							next.add(file);
							if (dest !== "") next.add(dest);
							return next.size === current.size ? current : next;
						});
					}
					setSaveNote(response.ok ? `已保存到会话：${file.split(/[\\/]/).pop()}` : `保存失败（HTTP ${response.status}）`);
				} catch {
					setSaveNote("保存失败（请求发不出去）");
				}
			};
			const saveResultAs = async (file) => {
				setSaveNote("");
				try {
					const response = await window.fetch(ttsAssetSrc(file), { cache: "no-store" });
					if (!response.ok) throw new Error(String(response.status));
					const blob = await response.blob();
					const name = file.split(/[\\/]/).pop() || "tts.flac";
					const picker = window.showSaveFilePicker;
					if (typeof picker === "function") {
						try {
							const handle = await picker.call(window, { suggestedName: name });
							const writable = await handle.createWritable();
							await writable.write(blob);
							await writable.close();
							return;
						} catch (pickerError) {
							if (pickerError && pickerError.name === "AbortError") return;
						}
					}
					const link = document.createElement("a");
					link.href = URL.createObjectURL(blob);
					link.download = name;
					link.rel = "noopener";
					document.body.appendChild(link);
					link.click();
					link.remove();
					setTimeout(() => URL.revokeObjectURL(link.href), 10000);
				} catch {
					setSaveNote("另存为失败");
				}
			};

			const rows = [];
			rows.push(
				h(
					"div",
					{ key: "head", style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" } },
					h("span", { style: { fontWeight: 600 } }, "TTS 音色表单"),
					payload && payload.workflow && payload.workflow.name ? h("span", { style: labelStyle }, `工作流 ${payload.workflow.name}`) : null,
					payload && Array.isArray(payload.supportedLanguages) && payload.supportedLanguages.length > 0
						? h("span", { style: labelStyle }, `可读语种 ${payload.supportedLanguages.join("/")}`)
						: null,
					payload && payload.stale ? h("span", { style: labelStyle }, "（音色清单是缓存的旧值）") : null,
					phase !== "result" ? h("span", { style: labelStyle }, "工具还在跑…") : null,
					h("button", { type: "button", style: { ...buttonStyle, padding: "2px 8px" }, title: "重新读 ComfyUI 的音色清单（音色文件变了、或刚上传 kind=tts 工作流之后点它）", onClick: () => setReloadTick((tick) => tick + 1) }, "刷新清单"),
				),
			);
			rows.push(h("div", { key: "text", style: labelStyle, title: text }, `文本：${text === "" ? "（工具调用没带 text）" : text.length > TTS_FORM_TEXT_PREVIEW ? `${text.slice(0, TTS_FORM_TEXT_PREVIEW)}…` : text}`));
			if (payload && typeof payload.warn === "string" && payload.warn !== "") {
				// 真机 m02851③：模型没翻译就把中文原文配给 language=英文 —— 不拦，但必须让人看见。
				rows.push(h("div", { key: "script-warn", style: { ...labelStyle, color: "var(--dsw-alias-state-warning-primary, #b26a00)", padding: "4px 0" } }, `⚠ ${payload.warn}`));
			}

			if (loadNote !== "") rows.push(h("div", { key: "note", style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, loadNote));
			const languageRefused = payload && payload.errorKind === "language-unsupported";
			/* 真机 m02644② / m02851②：模型在不知道语种能力时会硬撞 comfy_tts_form。这时再渲染一张
			   永远提交不了的表，对用户只是噪音（结论工具行里已有、模型也会转述）。整卡不出 —— 返回
			   null 是安全的：本组件所有 hook 都在上面，后面只剩 JSX 组装。 */
			if (languageRefused) {
				try {
					window.__dshComfyTtsRefused = payload.language ?? "";
				} catch {
					// 诊断写入失败不影响渲染
				}
				return null;
			}
			if (payload && payload.error) rows.push(h("div", { key: "roster-error", style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, `读不到音色清单：${payload.error}`));
			if (payload && payload.workflowError) rows.push(h("div", { key: "workflow-error", style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, payload.workflowError));

			if (phase !== "result" || loadState === "loading") {
				rows.push(h("div", { key: "placeholder", style: { ...labelStyle, padding: "6px 0" } }, "等待音色清单…"));
			} else if (loadState === "error" || voices.length === 0) {
				rows.push(h("div", { key: "empty", style: { ...labelStyle, padding: "6px 0" } }, loadState === "error" ? "等待音色清单（没拿到清单，可以点「刷新清单」重试）" : "等待音色清单（这份清单里没有可选音色）"));
			} else {
				const shown = voices.slice(0, TTS_FORM_TABLE_ROWS);
				const filter = payload && payload.filter ? payload.filter : null;
				rows.push(
					h(
						"div",
						{ key: "toolbar", style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
						h("span", { style: labelStyle }, `已选 ${chosen.length} / ${voices.length}`),
						h("button", { type: "button", style: { ...buttonStyle, padding: "2px 8px" }, onClick: () => setPicked(voicePaths.slice(0)) }, "全选"),
						h("button", { type: "button", style: { ...buttonStyle, padding: "2px 8px" }, onClick: () => setPicked([]) }, "清空"),
						canShowAll
							? h("button", { type: "button", style: { ...buttonStyle, padding: "2px 8px" }, onClick: () => setShowAll((current) => !current) }, showAll ? "只看匹配" : `显示全部（${allVoices.length}）`)
							: null,
					),
				);
				if (filter && canShowAll) {
					const bits = [];
					if (filter.language) bits.push(`语种 ${filter.language.label || filter.language.token}`);
					if (filter.gender) bits.push(`性别 ${filter.gender.label || filter.gender.token}`);
					rows.push(
						h(
							"div",
							{ key: "filter", style: { ...labelStyle, opacity: 0.85 } },
							`已按 ${bits.join(" / ")} 筛选：匹配 ${filter.matched} / ${filter.total} 个音色${showAll ? "（当前显示全部）" : ""}`,
						),
					);
				}
				rows.push(
					h(
						"div",
						{ key: "table", style: { maxHeight: "260px", overflowY: "auto", border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "8px" } },
						h(
							"table",
							{ style: { width: "100%", borderCollapse: "collapse", tableLayout: "auto" } },
							h(
								"thead",
								null,
								h(
									"tr",
									null,
									h("th", { style: ttsFormThStyle }, "选"),
									h("th", { style: ttsFormThStyle }, "音色"),
									h("th", { style: ttsFormThStyle }, "语种"),
									h("th", { style: ttsFormThStyle }, "性别"),
									h("th", { style: ttsFormThStyle }, "试听"),
									h("th", { style: ttsFormThStyle }, "路径"),
								),
							),
							h(
								"tbody",
								null,
								...shown.map((row) =>
									h(
										"tr",
										{ key: row.path, style: { background: chosen.indexOf(row.path) >= 0 ? "rgba(127,127,127,0.10)" : "transparent" } },
										h("td", { style: ttsFormTdStyle }, h("input", { type: "checkbox", checked: chosen.indexOf(row.path) >= 0, onChange: () => toggleVoice(row.path), "aria-label": `选择音色 ${row.label}` })),
										h("td", { style: { ...ttsFormTdStyle, color: "var(--dsw-alias-label-primary)" } }, row.label),
										h("td", { style: ttsFormTdStyle }, row.lang || "?"),
										h("td", { style: ttsFormTdStyle }, row.gender || "?"),
										h(
											"td",
											{ style: ttsFormTdStyle },
											h(
												"button",
												{
													type: "button",
													style: { ...buttonStyle, padding: "1px 7px" },
													title: `试听这个克隆音色的示例：${row.path}`,
													onClick: () => playPreview(row.path),
												},
												playingVoice === row.path ? "播放中…" : "试听",
											),
										),
										h("td", { style: { ...ttsFormTdStyle, fontFamily: "monospace", wordBreak: "break-all", opacity: 0.8 }, title: row.path }, row.path),
									),
								),
							),
						),
					),
				);
				if (voices.length > shown.length) rows.push(h("div", { key: "more", style: labelStyle }, `清单还有 ${voices.length - shown.length} 个音色没显示（这张卡最多列 ${TTS_FORM_TABLE_ROWS} 条）`));
				if (previewNote !== "") rows.push(h("div", { key: "preview-note", style: { ...labelStyle, opacity: 0.9 } }, previewNote));
				if (chosen.length === 0) rows.push(h("div", { key: "picked-hint", style: labelStyle }, "尚未选择音色 —— 上面列表里勾选需要的克隆音色（默认不预选）后再开始生成。"));
			}

			rows.push(
				h(
					"div",
					{ key: "count", style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
					h("span", { style: labelStyle }, "重抽次数"),
					h("input", {
						type: "range",
						min: String(TTS_FORM_COUNT_MIN),
						max: String(TTS_FORM_COUNT_MAX),
						step: "1",
						value: String(countValue),
						disabled: busy,
						onChange: onCountChange,
						title: "每个音色跑几次；每次换一个 seed。拖动即存临时值，不改设置页的 ttsCount。",
						style: { width: "170px" },
					}),
					h("span", { style: { ...labelStyle, minWidth: "22px", textAlign: "right" } }, String(countValue)),
					h("span", { style: labelStyle }, `（${countSource}）`),
				),
			);

			rows.push(
				h(
					"div",
					{ key: "submit", style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
					h(
						"button",
						{
							type: "button",
							disabled: !canSubmit,
							onClick: () => void submit(),
							title: busy ? "插件正在按矩阵逐条直跑…" : "插件直接按「音色 × 重抽次数」提交 comfy_tts，模型不参与后续",
							style: { ...buttonStyle, background: "var(--dsw-alias-brand-primary)", color: "#ffffff", opacity: canSubmit ? 1 : 0.55, cursor: canSubmit ? "pointer" : "default" },
						},
						busy ? "提交中…" : "开始生成",
					),
					h("span", { style: labelStyle }, busy ? `正在跑 ${matrixRows} 次渲染（逐条排队，产物直接进本会话的 TTS 资产）…` : `将提交 ${chosen.length} 音色 × ${countValue} 次 = ${matrixRows} 次渲染`),
				),
			);
			if (tooMany) rows.push(h("div", { key: "too-many", style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, `矩阵太大：${chosen.length} 个音色 × ${countValue} 次 = ${matrixRows} 次渲染，最多 ${TTS_RUN_MAX_ROWS} 次（减少音色或重抽次数）`));
			if (sessionId === "") rows.push(h("div", { key: "no-session", style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, "没拿到会话标识，这张卡提交不出去（宿主没给 sessionId）。"));
			else if (text === "") rows.push(h("div", { key: "no-text", style: { ...labelStyle, color: "var(--dsw-alias-state-error-primary)" } }, "工具调用没带 text：这张卡没有要朗读的句子，先让模型把文本带进表单。"));
			if (receipt) {
				rows.push(h(
					"div",
					{ key: "receipt", style: { ...labelStyle, color: receipt.ok ? "var(--dsw-alias-state-success-primary)" : "var(--dsw-alias-state-error-primary)" } },
					receipt.text + (receipt.detail ? ` — ${receipt.detail}` : ""),
				));
			} else if (priorNote !== "") {
				rows.push(h("div", { key: "prior", style: labelStyle }, `上次已提交：${priorNote}（改勾选或次数可以再提一次）`));
			}
			/* 结果区：多批并存，一批一个「第 N 批 · 时间」小节；批内一个克隆源一组，
			   组内按第 N 抽排；每段音频直接可播，旁边就是保存/另存为。
			   这样「哪段来自哪个音色、哪一抽」不用去资产面板里猜。 */
			const resultRuns = results && Array.isArray(results.runs) ? results.runs : [];
			if (resultRuns.length > 0) {
				const batchCount = resultRuns.length;
				rows.push(
					h(
						"div",
						{ key: "results", style: { display: "flex", flexDirection: "column", gap: "8px", borderTop: "1px solid var(--dsw-alias-border-l1)", paddingTop: "6px" } },
						...resultRuns.map((run, runIndex) => {
							const groups = [];
							const runRows = run && Array.isArray(run.rows) ? run.rows : [];
							for (const row of runRows) {
								if (!row || typeof row.voice !== "string") continue;
								let group = groups.find((item) => item.voice === row.voice);
								if (group === undefined) {
									group = { voice: row.voice, rows: [] };
									groups.push(group);
								}
								group.rows.push(row);
							}
							const timeText = run && Number.isFinite(run.at) && run.at > 0 ? new Date(run.at).toLocaleTimeString("zh-CN", { hour12: false }) : "";
							return h(
								"div",
								{ key: `run:${runIndex}:${run && run.at ? run.at : 0}`, style: { display: "flex", flexDirection: "column", gap: "5px" } },
								h("div", { style: { fontWeight: 600 } }, `第 ${batchCount - runIndex} 批${timeText === "" ? "" : ` · ${timeText}`} · 每个音色 ${run && run.count ? run.count : "?"} 抽`),
								...groups.map((group) =>
									h(
										"div",
										{ key: `voice:${runIndex}:${group.voice}`, style: { display: "flex", flexDirection: "column", gap: "3px" } },
										h("div", { style: { ...labelStyle, color: "var(--dsw-alias-label-primary)" } }, ttsVoiceDisplayName(group.voice)),
										...group.rows.map((row) =>
											h(
												"div",
												{ key: `round:${runIndex}:${group.voice}:${row.round}`, style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
												h("span", { style: { ...labelStyle, minWidth: "96px" } }, `第 ${row.round} 抽 · seed ${row.seed}`),
												...(Array.isArray(row.files) ? row.files : []).map((file) =>
													h("audio", { key: `a:${file}`, src: ttsAssetSrc(file), controls: true, preload: "metadata", title: file, style: { height: "30px" } }),
												),
												...(Array.isArray(row.files) ? row.files : []).map((file) =>
													// 0.7.0 需求②：保存成功后这一格【结清】——按钮变灰写着「已保存」，
													// 重复点击不再发请求（disabled 挡掉，handler 里也再挡一层）。
													// 失败不进 savedFiles ⇒ 还能重试；「另存为」不受这条影响。
													isSaved(file)
														? h("button", { key: `s:${file}`, type: "button", disabled: true, "aria-disabled": true, "aria-label": `已保存到会话：${file}`, title: `已保存到会话：${file}`, style: { ...buttonStyle, padding: "1px 7px", opacity: 0.55, cursor: "default" } }, "已保存")
														: h("button", { key: `s:${file}`, type: "button", style: { ...buttonStyle, padding: "1px 7px" }, title: `保存到会话资产：${file}`, onClick: () => void saveResultToSession(file) }, "保存"),
												),
												...(Array.isArray(row.files) ? row.files : []).map((file) =>
													h("button", { key: `d:${file}`, type: "button", style: { ...buttonStyle, padding: "1px 7px" }, title: `另存为：${file}`, onClick: () => void saveResultAs(file) }, "另存为"),
												),
											),
										),
									),
								),
							);
						}),
						saveNote === "" ? null : h("div", { key: "save-note", style: labelStyle }, saveNote),
					),
				);
			}
			if (phase === "result" && ttsFormResultText(block) !== "") {
				rows.push(
					h(
						"details",
						{ key: "raw", style: labelStyle },
						h("summary", { style: { cursor: "pointer" } }, "工具原始输出（模型看到的文本）"),
						h("pre", { style: { whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: "11px", margin: "4px 0 0", opacity: 0.85 } }, ttsFormResultText(block)),
					),
				);
			}
			return h("div", { style: ttsFormShellStyle, "data-comfyui-tts-form": TTS_FORM_TOOL_KEY }, ...rows);
		}

		function ComfySettings() {
			const { useEffect, useRef, useState } = React;
			const [tab, setTab] = useState("general");
			const [baseUrl, setBaseUrl] = useState("");
			const [effectiveBaseUrl, setEffectiveBaseUrl] = useState("");
			const [position, setPosition] = useState("below");
			// 0.3.0 t4 (需求 11)：画廊位置（strip|dialog）。这里只存 local state（不调模块 store，
			// 免得 tests/panel_zh_order_fixture_test.cjs 段落 D 切这段求值时踩到外部符号）；
			// 真正广播给两个面板的是 changeGalleryPosition（在段落 D 切片之外）。
			// 0.5.0 t16：缺省值翻成 dialog（会话流内联画廊），跟模块 store 的
			// GALLERY_POSITION_DEFAULT 一致；这里仍写死字面量，不引外部符号（段落 D 切片约束）。
			const [galleryPosition, setGalleryPositionValue] = useState("dialog");
			const [saveCopies, setSaveCopies] = useState(false); // 0.8.5 BUG2 「ComfyUI 保存副本」
			const [imageMp, setImageMp] = useState(1);
			const [imageMultiple, setImageMultiple] = useState(32);
			const [editMp, setEditMp] = useState(1);
			const [editMultiple, setEditMultiple] = useState(32);
			const [videoMp, setVideoMp] = useState(0.5);
			const [videoMultiple, setVideoMultiple] = useState(32);
			const [videoDuration, setVideoDuration] = useState(5);
			/* 0.9.9 需求②：高清放大那一档的全局目标面积（settings.upscaleMp，单位百万像素）。
			   缺省就是 4K UHD 的面积 8.2944；服务端 view().upscaleMp 一定给数（fallback 同源），
			   这里的首值只在校准信封到之前兜一下 UI。 */
			const [upscaleMp, setUpscaleMp] = useState(8.2944);
			const [counts, setCounts] = useState({ image: 1, edit: 1, outpaint: 1, tts: 1 });
			// 条目级 zh-passthrough：effective.passthroughZh 整表快照（条目名→布尔；没有这一行＝关）。
			// 面板不再读取任何 legacy kind 级键（每个 kind 一枚布尔）——回退链在服务端。
			// zhMapRef 让连续两次勾选都基于「当前整表」：前一次 POST 还没回来也不会丢掉上一次改动。
			const [zhMap, setZhMap] = useState({});
			const zhMapRef = useRef({});
			const [zhStatus, setZhStatus] = useState(""); // ""|saving|saved|error
			const [status, setStatus] = useState("loading"); // loading|ready|saving|saved|error|missing
			const [source, setSource] = useState("");

			// GET 与 POST 的信封都走这里：只认 passthroughZh 里的布尔行，整表替换本地快照。
			const applyZhEnvelope = (effective) => {
				const raw = effective && effective.passthroughZh;
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
				const next = {};
				for (const name of Object.keys(raw)) if (typeof raw[name] === "boolean") next[name] = raw[name];
				zhMapRef.current = next;
				setZhMap(next);
			};

			useEffect(() => {
				void window
					.fetch("/comfyui/settings", { cache: "no-store" })
					.then((response) => (response.status === 404 ? Promise.reject(new Error("404")) : response.json()))
					.then((payload) => {
						if (payload && payload.effective) {
							setBaseUrl((payload.stored && payload.stored.baseUrl) || "");
							setEffectiveBaseUrl(payload.effective.baseUrl || "");
							setPosition(payload.effective.progressPosition || "below");
							/* 0.5.0 t16：存值优先 —— payload.stored 是原始存值表（脏值已被服务端剔掉，
							见 tests/verify-gallery-position.mjs 的 stored 断言），真存过的那个值说了算；
							没存过就按客户端缺省 dialog。不看 effective：服务端那条的缺省仍是 "strip"
							（lib/settings.js 在本刀范围外），它把「没存值」压成 strip，照它读就翻不了默认。 */
							setGalleryPositionValue(payload.stored && (payload.stored.galleryPosition === "dialog" || payload.stored.galleryPosition === "strip") ? payload.stored.galleryPosition : "dialog");
							if (payload.effective.saveCopies !== undefined) setSaveCopies(payload.effective.saveCopies === true);
							if (payload.effective.imageMp !== undefined) setImageMp(payload.effective.imageMp);
							if (payload.effective.imageMultiple !== undefined) setImageMultiple(payload.effective.imageMultiple);
							if (payload.effective.editMp !== undefined) setEditMp(payload.effective.editMp);
							if (payload.effective.editMultiple !== undefined) setEditMultiple(payload.effective.editMultiple);
							if (payload.effective.videoMp !== undefined) setVideoMp(payload.effective.videoMp);
							if (payload.effective.videoMultiple !== undefined) setVideoMultiple(payload.effective.videoMultiple);
							if (payload.effective.videoDuration !== undefined) setVideoDuration(payload.effective.videoDuration);
							if (payload.effective.upscaleMp !== undefined) setUpscaleMp(payload.effective.upscaleMp);
							const nextCounts = {};
							for (const kind of ["image", "edit", "outpaint", "tts"]) {
								const value = payload.effective[`${kind}Count`];
								if (value !== undefined) nextCounts[kind] = value;
							}
							if (Object.keys(nextCounts).length > 0) setCounts((current) => ({ ...current, ...nextCounts }));
							applyZhEnvelope(payload.effective);
							setSource(payload.source || "");
						}
						setStatus("ready");
					})
					.catch(() => {
						// Host settings route not installed yet — fall back to read-only client-config.
						void window
							.fetch("/comfyui/client-config", { cache: "no-store" })
							.then((response) => (response.ok ? response.json() : null))
							.then((clientConfig) => {
								if (clientConfig && clientConfig.progressPosition) setPosition(clientConfig.progressPosition);
								if (clientConfig && clientConfig.galleryPosition) setGalleryPositionValue(clientConfig.galleryPosition === "dialog" ? "dialog" : "strip");
								setStatus(clientConfig ? "missing" : "error");
							})
							.catch(() => setStatus("error"));
					});
			}, []);

			/* 既有的 settings POST 通道：count / pixels / duration / 位置 / 条目级中文透传都走这里，
			错误提示样式（status）也一致。返回「永不 reject 的布尔 promise」只是为了让 saveZhEntry
			能区分保存成功与失败；其余调用方忽略返回值，行为不变。 */
			const save = (patch) => {
				setStatus("saving");
				return window
					.fetch("/comfyui/settings", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(patch),
					})
					.then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
					.then((payload) => {
						if (payload && payload.effective) {
							setEffectiveBaseUrl(payload.effective.baseUrl || "");
							if (payload.effective.saveCopies !== undefined) setSaveCopies(payload.effective.saveCopies === true);
							if (payload.effective.imageMp !== undefined) setImageMp(payload.effective.imageMp);
							if (payload.effective.imageMultiple !== undefined) setImageMultiple(payload.effective.imageMultiple);
							if (payload.effective.editMp !== undefined) setEditMp(payload.effective.editMp);
							if (payload.effective.editMultiple !== undefined) setEditMultiple(payload.effective.editMultiple);
							if (payload.effective.videoMp !== undefined) setVideoMp(payload.effective.videoMp);
							if (payload.effective.videoMultiple !== undefined) setVideoMultiple(payload.effective.videoMultiple);
							if (payload.effective.videoDuration !== undefined) setVideoDuration(payload.effective.videoDuration);
							if (payload.effective.upscaleMp !== undefined) setUpscaleMp(payload.effective.upscaleMp);
							const nextCounts = {};
							for (const kind of ["image", "edit", "outpaint", "tts"]) {
								const value = payload.effective[`${kind}Count`];
								if (value !== undefined) nextCounts[kind] = value;
							}
							if (Object.keys(nextCounts).length > 0) setCounts((current) => ({ ...current, ...nextCounts }));
								applyZhEnvelope(payload.effective);
								// POST 回显也带 stored（＝刚写进去的那个值），保存后本地立刻对齐服务端真值。
								// 0.5.0 t16：与 GET 同一条读法（存值优先，没存过按客户端缺省 dialog），
								// 不读 effective —— 那条的缺省是服务端的 "strip"。
								setGalleryPositionValue(payload.stored && (payload.stored.galleryPosition === "dialog" || payload.stored.galleryPosition === "strip") ? payload.stored.galleryPosition : "dialog");
								setSource(payload.source || "");
							}
							setStatus("saved");
						return true;
					})
					.catch(() => {
						setStatus("error");
						return false;
					});
			};

			/* 条目级中文透传：先取当前整表（zhMapRef ＝ 最近一次信封里的 effective.passthroughZh），
			只改这一条目的一行，再以 { passthroughZh: 完整map } POST —— 整表替换，不是单键 patch。
			取消勾选必须写显式 false：删掉这一行会退回服务端的 legacy kind 层（可能又是「开」）。 */
			const saveZhEntry = (name, next) => {
				const previous = zhMapRef.current;
				const map = { ...previous };
				map[name] = next === true;
				zhMapRef.current = map; // 乐观：勾选框立刻反映新值，连续改动也基于这张最新整表
				setZhMap(map);
				setZhStatus("saving");
				void save({ passthroughZh: map }).then((ok) => {
					if (ok === false) {
						zhMapRef.current = previous; // 保存失败：回滚这一条目，别留假状态
						setZhMap(previous);
					}
					setZhStatus(ok === false ? "error" : "saved");
				});
			};

			const changePosition = (value) => {
				setPosition(value);
				requestLiveLayout(value); // live preview without waiting for save
				save({ progressPosition: value });
			};

			/* 0.3.0 t4 (需求 11)：画廊位置即选即生效 —— 先广播给模块 store（进度装饰条与回合尾
			画廊都订阅它，不用刷新），再 POST {galleryPosition} 落到 settings.json。失败不回滚：
			跟上面的 changePosition 一致（服务端路由会 400 拒非法值，两个值都在白名单里）。 */
			const changeGalleryPosition = (value) => {
				const next = value === "dialog" ? "dialog" : "strip";
				setGalleryPositionValue(next);
				setGalleryPosition(next);
				save({ galleryPosition: next });
			};

			/* 0.8.5 BUG2 「ComfyUI 保存副本」：与画廊位置同一套「即点即存」模式，但它没有模块 store
			订阅（不实时改布局），勾选状态本身就是全部 UI。显式 false 也会 POST —— 不勾选（默认走
			ComfyUI temp，不往 output 留副本）是用户的真实选择，必须落进 settings.json。 */
			const changeSaveCopies = (next) => {
				setSaveCopies(next === true);
				save({ saveCopies: next === true });
			};

			/* 0.8.6 需求③：导入设置成功之后把这一屏重读一遍 —— 否则界面上留的还是导入前的值，
			用户会以为没生效。为什么不直接给首屏那条读取加个依赖：panel_zh_order_fixture_test.cjs 切的是
			`const [tab, setTab] = useState("general");` 到 `const changePosition = (value) => {` 那一段，
			并按调用顺序喂假 hook，那段（含它的 [] 依赖）逐字不能动；所以重读挂在切片之外的这条订阅上，
			字段映射走模块级的 hostSettingsFieldsOf（口径照抄首屏那条）。 */
			useEffect(() => {
				const reloadAfterImport = () => {
					void window
						.fetch("/comfyui/settings", { cache: "no-store" })
						.then((response) => (response && response.ok ? response.json() : null))
						.then((payload) => {
							const fields = hostSettingsFieldsOf(payload);
							if (fields.baseUrl !== undefined) setBaseUrl(fields.baseUrl);
							if (fields.effectiveBaseUrl !== undefined) setEffectiveBaseUrl(fields.effectiveBaseUrl);
							if (fields.position !== undefined) setPosition(fields.position);
							if (fields.galleryPosition !== undefined) setGalleryPositionValue(fields.galleryPosition);
							if (fields.saveCopies !== undefined) setSaveCopies(fields.saveCopies === true);
							if (fields.imageMp !== undefined) setImageMp(fields.imageMp);
							if (fields.imageMultiple !== undefined) setImageMultiple(fields.imageMultiple);
							if (fields.editMp !== undefined) setEditMp(fields.editMp);
							if (fields.editMultiple !== undefined) setEditMultiple(fields.editMultiple);
							if (fields.videoMp !== undefined) setVideoMp(fields.videoMp);
							if (fields.videoMultiple !== undefined) setVideoMultiple(fields.videoMultiple);
							if (fields.videoDuration !== undefined) setVideoDuration(fields.videoDuration);
							if (fields.upscaleMp !== undefined) setUpscaleMp(fields.upscaleMp);
							if (fields.counts !== undefined) setCounts((current) => ({ ...current, ...fields.counts }));
							if (fields.source !== undefined) setSource(fields.source);
							applyZhEnvelope(payload && payload.effective);
							setStatus("ready");
						})
						.catch(() => setStatus("error"));
				};
				return subscribeSettingsImported(reloadAfterImport);
			}, []);

			return h(
				"div",
				{ style: { display: "flex", flexDirection: "column", gap: "10px", padding: "12px 0" } },
				h("h3", { style: { margin: 0, fontSize: "14px", color: "var(--dsw-alias-label-primary)" } }, "ComfyUI 设置"),
				h(
					"div",
					{ role: "tablist", style: { display: "flex", gap: "2px", borderBottom: "1px solid var(--dsw-alias-border-l1)", flexWrap: "wrap" } },
					...TABS.map(([key, text]) =>
						h(
							"button",
							{
								key,
								type: "button",
								role: "tab",
								"aria-selected": tab === key,
								onClick: () => setTab(key),
								style: {
									padding: "6px 12px",
									fontSize: "12px",
									border: "none",
									borderBottom: tab === key ? "2px solid var(--dsw-alias-brand-primary)" : "2px solid transparent",
									background: "transparent",
									color: tab === key ? "var(--dsw-alias-label-primary)" : "var(--dsw-alias-label-secondary)",
									fontWeight: tab === key ? 600 : 400,
									cursor: "pointer",
								},
							},
							text,
						),
					),
				),
				tab === "general"
					? h(GeneralPanel, { state: { baseUrl, setBaseUrl, effectiveBaseUrl, position, galleryPosition, saveCopies, status, source }, save, changePosition, changeGalleryPosition, changeSaveCopies })
					: h(
							"div",
							{ style: { display: "flex", flexDirection: "column", gap: "10px" } },
							tab === "video"
								? h(DurationRow, { key: "video-duration", value: videoDuration, save, status })
								/* 0.9.6 需求②：inpaint 页签先不渲染抽卡数行 —— 服务端 lib/settings.js
								   只枚举 outpaintCount / ttsCount，没有 inpaintCount，渲染了会往
								   settings POST 里塞一个未知键。T5 加上那个键之后，这里放行并把
								   "inpaint" 加进 :6181 一带的 kindKey 循环即可。 */
								/* 0.9.9 需求②：upscale 页签同样不渲染抽卡数行，但理由不同且是【永久】的 ——
								   这一类不设抽数（服务端 kindTakesEntryCount 不含 upscale、
								   lib/runtime.js 的 UPSCALE_DRAW_COUNT=1 连条目级 count 都不读），
								   根本没有 upscaleCount 这个键可存。 */
								: tab === "inpaint" || tab === "upscale"
									? null
									: h(CountRow, { key: `${tab}-count`, kind: tab, value: counts[tab], save, status }),
							/* 0.9.9 需求②：高清放大那一档渲染的是【目标面积】控件（3.6864–16.777），
							   不是 PixelDefaults 那把 0.5–4 的生图尺 —— 两者同名不同义，混用会把 4K
							   夹回 4 MP。这一档也没有 multiple（对齐由放大节点自己保比例决定）。 */
							tab === "upscale"
								? h(UpscaleTargetDefaults, { key: "upscale-target", mp: upscaleMp, save, status })
								: tab === "image" || tab === "edit" || tab === "video"
									? h(PixelDefaults, {
											key: `pixels-${tab}`,
											kind: tab,
											mp: tab === "image" ? imageMp : tab === "edit" ? editMp : videoMp,
											multiple: tab === "image" ? imageMultiple : tab === "edit" ? editMultiple : videoMultiple,
											save,
											status,
										})
									: null,
							// 条目级「中文透传」勾选框在各条目卡片里：zhMap 取自 settings GET 信封的
							// effective.passthroughZh，写入复用同一个 settings POST 通道（整表替换）。
							h(WorkflowPanel, { key: tab, kind: tab, zhMap, zhStatus, saveZh: saveZhEntry }),
						),
			);
		}

		/* ==================================================================================================
		   0.9.6 需求②（T7/C2）：局部重绘蒙版编辑器 —— comfy_inpaint 的 A2 卡片
		   ------------------------------------------------------------------------------------------------
		   用户原文（钉死，逐条对应）：
		     ① 调用 comfy_inpaint 后，对话框内出现蒙版编辑器 ⇒ 这份 A2（kind comfyui-inpaint-form / 工具名
		       comfy_inpaint），与扩图表同一机制，锚点 = 本回合【第一条 preview=true 的】comfy_inpaint call。
		     ② 顶部：画笔 / 橡皮擦的图案滑块（图案切换，不是文字）+ 清空蒙版按钮。
		     ③ 第二行：画笔半径、画笔边缘羽化（默认 0）、蒙版不透明度（默认 100%）三条滑条。
		     ④ 第三行：红 / 绿 / 蓝 / 黄四枚圆形颜色按钮（默认红，切换后编辑区蒙版颜色变）
		       + 预览蒙版最大不透明度滑条（默认 80%）。
		     ⑤ 下方网格画布（像扩图预览表）：拖空白处平移预览位置、缩放 / 重置视图；点击落在原图上，
		       按当前画笔 / 橡皮状态涂上或清除蒙版。
		     ⑥ 编辑器内不得有任何【文字引导说明】⇒ 可见文字只有按钮名（清空蒙版 / 提交修改）与数值读数；
		       解释一律进 title / aria-label（读屏与悬浮能读到，屏幕上不印说明句）。
		     ⑦ 底部「提交修改」⇒ 插件上传原图与蒙版到对应工作流。
		     ⑧ 交互状态持久化，跨会话 / 刷新不丢 ⇒ 本地快照（localStorage）+ 服务端蒙版库（GET/POST
		       /comfyui/inpaint/mask，粒度 = 条目 × 原图）两层，见下面 inpaintCardPrefsOf 那段注释。
		   服务端契约照 docs/0.9.6-recon.md §3.3 / §3.4 / §3.6 与 docs/0.9.6-captain-rulings.md 裁定 2、3：
		     · 蒙版导出 = 逐原图像素的黑白 PNG（白 = 要重绘，R 通道 255，不带 alpha）：编辑器里那份 master
		       只把「覆盖度」存进 alpha，提交前逐像素把 alpha>=128 摊成不透明白、其余摊成不透明黑。
		       ComfyUI 的 LoadImage 对 MASK 取 1-alpha、无 alpha 时退成 64×64 全 0（nodes.py:1772 / :1795-1799），
		       所以极性只能靠 LoadImageMask 的 channel:"red" 读 —— 黑白 + R 通道这份口径不能改。
		     · 提交路：先 POST /comfyui/inpaint/mask 落盘（{workflow,image,pngBase64,sessionId,overwrite}）
		       拿到 path，再 POST /comfyui/inpaint/run（体 = INPAINT_RUN_FIELDS：sessionId,cwd,workflow,
		       image,mask,prompt,negative,seed,count,strict,cardRun,mp,width,height ＋ 裁定 3 的 image2..image8
		       参考插槽透传）。run 体上限 32 KiB ⇒ 蒙版绝不塞进 run 体，只带盘上路径。
		     · mask 必填：没有笔迹就不提交（提交前挡下，回执中文），不发送 mask 缺失的 run（服务端也会 400）。
		     · v1 不吃条目百万像素 ⇒ 卡片不渲染 mp / 张数档的编辑控件；mp/width/height 只在【那次工具调用
		       自己带了】的时候原样透传，不替用户测算。
		     · 不吃扩图几何：卡片里没有 mode / pads / ratio / 画板那批控件（recon §3.8 明确列为越界）。
		   卡片里没有提示词输入框（用户规格的三行控件 + 画布 + 提交按钮里没有），prompt / negative 从那次
		   工具调用原样透传，读得到但不给改（要改请在会话里让模型重发一次 comfy_inpaint）。
		   ================================================================================================== */

		/* ---- 常量：这一段【无 DOM、无网络、无 window】，tests/verify-0.9.6-inpaint-editor.mjs 整段求值 ---- */
		const INPAINT_FORM_NODE_KIND = "comfyui-inpaint-form";
		const INPAINT_FORM_TOOL_NAME = "comfy_inpaint";
		/* 偏移排在扩图表 0.03 之后：扩图表是「要不要往外补一层」，蒙版编辑器是「在这层里改哪一块」，
		   同回合两张表都在时，蒙版编辑器落在下面读着顺（0.02 画廊 / 0.025 / 0.03 / 0.035 互不撞）。 */
		const INPAINT_FORM_ANCHOR_OFFSET = 0.035;
		const INPAINT_FORM_BOARD_ROUTE = "/comfyui/inpaint/board";
		const INPAINT_FORM_RUN_ROUTE = "/comfyui/inpaint/run";
		const INPAINT_FORM_MASK_ROUTE = "/comfyui/inpaint/mask";
		/* 0.9.10 需求③④（R4）：卡片上「精确描述」那条路。它【不跑图】，只把裁好的一小块交给
		   这次会话的模型换一个说法（服务端 lib/routes/inpaint.js 的 refineHandler）。 */
		const INPAINT_REFINE_ROUTE = "/comfyui/inpaint/refine";
		const INPAINT_FORM_TOOL_DEFAULT = "brush";
		const INPAINT_FORM_TOOLS = ["brush", "eraser"];
		/* 四色圆形按钮（用户规格：红 / 绿 / 蓝 / 黄，默认红）。rgb 只服务【显示】—— 提交前一律二值化到
		   白/黑，色相不参与提交（recon §3.3：编辑器 UI 层用半透明色叠加显示，色相不参与提交）。 */
		const INPAINT_FORM_COLORS = [
			/* label 只进 title / aria-label：编辑器里【不印任何引导文字】（用户规格），但纯图标的按钮
			   在无障碍树里得有名字，读屏才知道这四枚是红绿蓝黄。 */
			{ key: "red", css: "rgb(240,72,72)", label: "红色" },
			{ key: "green", css: "rgb(56,190,110)", label: "绿色" },
			{ key: "blue", css: "rgb(64,134,255)", label: "蓝色" },
			{ key: "yellow", css: "rgb(244,196,48)", label: "黄色" },
		];
		const INPAINT_FORM_COLOR_DEFAULT = "red";
		const INPAINT_FORM_RADIUS_MIN = 1;
		const INPAINT_FORM_RADIUS_MAX = 256;
		const INPAINT_FORM_RADIUS_DEFAULT = 24;
		const INPAINT_FORM_FEATHER_MIN = 0;
		const INPAINT_FORM_FEATHER_MAX = 128;
		const INPAINT_FORM_FEATHER_DEFAULT = 0; // 用户规格：画笔边缘羽化默认 0
		const INPAINT_FORM_OPACITY_MIN = 1;
		const INPAINT_FORM_OPACITY_MAX = 100;
		const INPAINT_FORM_MASK_OPACITY_DEFAULT = 100; // 用户规格：蒙版不透明度默认 100%
		const INPAINT_FORM_PREVIEW_OPACITY_DEFAULT = 80; // 用户规格：预览蒙版最大不透明度默认 80%
		const INPAINT_FORM_VIEWPORT_H = 320;
		const INPAINT_FORM_ZOOM_MIN = 0.2;
		const INPAINT_FORM_ZOOM_MAX = 8;
		const INPAINT_FORM_ZOOM_STEP = 1.25;
		/* zoom === 0 是「适配窗口」哨兵：真实倍率由视口实测尺寸算（跟扩图同一手法，宽度随卡片走，
		   不在 JS 里硬编像素）。重置视图 = 退回这份哨兵 + 清零平移。 */
		const INPAINT_FORM_VIEW_RESET = { zoom: 0, panX: 0, panY: 0 };
		const INPAINT_FORM_PAN_KEEP_PX = 48;
		/* 二值化阈值：master 的 alpha >= 这个值就算「要重绘」。取 128 = 8 位的中点，
		   于是「蒙版不透明度 50% 涂一笔」留下 alpha=128 → 仍然算笔迹（用户把不透明度调低只是让预览淡，
		   不该悄悄把这一笔丢掉）。 */
		const INPAINT_MASK_ALPHA_CUT = 128;
		/* 0.9.10 需求③④：外接矩形四边各外扩这么多原图像素（用户规格）。与服务端 lib/inpaint.js 的
		   INPAINT_REFINE_PAD_PX 是同一个口径的两份拷贝：服务端只拿它做「裁块尺寸与 bbox 对不对得上」的
		   说明（它不解像素），真正外扩的是这里 —— 改一处必须同步另一处，verify-0.9.10-refine.mjs 钉着这两份。 */
		const INPAINT_REFINE_PAD_PX = 20;
		const INPAINT_FORM_MULTI_SLOTS = [2, 3, 4, 5, 6, 7, 8]; // 裁定 3：image2..image8 参考插槽透传
		const INPAINT_CARD_RUN_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
		const INPAINT_CARD_PREFS_PREFIX = "comfyui.inpaint.card.";
		const INPAINT_CARD_PREFS_KEEP = 8;
		const INPAINT_CARD_PREFS_CHARS = 420000; // 单卡快照 JSON 的字符闸（超了先丢笔、再丢回捡层）
		const INPAINT_CARD_STROKE_CAP = 3000; // 单卡记多少笔（点序列），超出的新笔不再记
		/* 0.9.7 ⑦：撤销栈深度 —— 每步存的是一份「改动前」的内容快照（笔 + 回捡层 + 清空标记 + 蒙版路径），
		   所以「清空蒙版」也能被撤销回来。与上面那份 INPAINT_CARD_STROKE_CAP 各管各的：那个管落盘快照的笔数，
		   这个管内存里可回退的步数。 */
		const INPAINT_FORM_HISTORY_CAP = 30;
		const INPAINT_CARD_FILES_KEEP = 12; // 卡内记住的成片张数（只为刷新后仍有缩略图）

		/* ---- 布尔词表：照内核 lib/outpaint.js 的 outpaintFlag(:123-135) 逐步归一 —— 布尔原样、
		   null/undefined/空串按 false、String(value) trim+toLowerCase 后查真值词/假值词，
		   两张表【之外】的写法一律 false（服务端那句是「没有替你猜」，:135）。词表逐字取自
		   OUTPAINT_FLAG_TRUE_WORDS(:94) / OUTPAINT_FLAG_FALSE_WORDS(:95)：真 true/1/yes/on、
		   假 false/0/no/off，不新增「y」这类服务端不认的写法。
		   ⚠️ 与卡片侧那枚窄口径 outpaintPreviewFlagOf(:10633) 有意不同：那枚只管【展示语义】，
		   非字符串一律 false；这枚还要喂 run 体里的 strict（服务端会把 String(1) 当 true），
		   所以这边保留 String 归一，好让「卡片认为的 strict」与「服务端认为的 strict」同一口径。
		   两枚的 preview 词表在 T5/T7 对账时与 INPAINT 的 preview 词表一并核定（探针是下面那枚
		   inpaintFormPreviewCallOf，它把这把尺子喂给 argsRaw 的 preview 键）。 ---- */
		const INPAINT_FORM_FLAG_TRUE_WORDS = Object.freeze(["true", "1", "yes", "on"]);
		const INPAINT_FORM_FLAG_FALSE_WORDS = Object.freeze(["false", "0", "no", "off"]);
		const inpaintFlagOf = (value) => {
			if (typeof value === "boolean") return value;
			if (value === null || value === undefined) return false;
			// 数字走 String 归一，与内核同一把尺子：1 ⇒ "1" ⇒ true；2 ⇒ "2" ⇒ 表外 ⇒ false。
			const text = String(value).trim().toLowerCase();
			if (text === "") return false;
			if (INPAINT_FORM_FLAG_TRUE_WORDS.includes(text)) return true;
			if (INPAINT_FORM_FLAG_FALSE_WORDS.includes(text)) return false;
			return false; // 表外写法不猜（内核 :135 同口径；它还会在 notes 里点名字段，那是服务端的事）
		};
		/* 只探 preview 键（名称无关）：argsRaw 是宿主流式记下的参数原文，可能被截断或非法 JSON。
		   parse 不动就退一条正则，探不到就当【不是预览】⇒ 不挂编辑器（保守：绝不把直跑那次当成待填的表，
		   同扩图 0.9.2 ② 那条真机结论）。 */
		const inpaintFormPreviewCallOf = (argsRaw) => {
			const text = typeof argsRaw === "string" ? argsRaw.trim() : "";
			if (text === "" || !text.includes("preview")) return false;
			try {
				const parsed = JSON.parse(text);
				return inpaintFlagOf(parsed && typeof parsed === "object" && parsed !== null ? parsed.preview : undefined) === true;
			} catch {
				return /"preview"\s*:\s*(?:true|"true"|"1"|"yes"|"on")\b/iu.test(text);
			}
		};

		/* ---- 回合折叠态（A2）：一个回合里调多次 comfy_inpaint 就按 callId 记成一张 list，
		   每个 call 一张独立编辑器（各自画蒙版、各自提交、各自一份「已提交」态）。失败谓辞【复用】扩图
		   那一份（outpaintResultTextOf / outpaintPayloadFailedText / outpaintResultFailedOf /
		   outpaintResultCallIdOf，本文件 :714-756）—— 两条路吃的是宿主同一形状的事件流，不另起一份判定。 ---- */
		const inpaintFormInit = () => ({ turn: null, anchorSeq: null, calls: [] });
		function inpaintFormFold(state, event) {
			const base = state ?? inpaintFormInit();
			const turn = galleryEventTurn(event);
			if (turn === null) return base;
			// 锚点取第一条 comfy_inpaint 的 tool/call seq（跟 TTS / 扩图同一处修正）：turn/start 排在
			// 用户发言前面，会把编辑器顶到会话顶端。
			const next = base.turn === null ? { ...base, turn } : base;
			if (event && event.type === "tool/result") {
				if (!outpaintResultFailedOf(event)) return next;
				const callId = outpaintResultCallIdOf(event);
				const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
				const hit = (call) =>
					callId !== "" ? call.callId === callId : call.callId === "" && name === INPAINT_FORM_TOOL_NAME;
				if (!next.calls.some(hit)) return next;
				return { ...next, calls: next.calls.map((call) => (hit(call) ? { ...call, failed: true } : call)) };
			}
			if (!event || event.type !== "tool/call") return next;
			const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
			if (name !== INPAINT_FORM_TOOL_NAME) return next;
			const rawCallId = event.data ? event.data.callId : undefined;
			const callId = rawCallId === undefined || rawCallId === null ? "" : String(rawCallId);
			if (callId !== "" && next.calls.some((call) => call.callId === callId)) return next;
			const argsRaw = typeof event.data.arguments === "string" ? event.data.arguments : "";
			// 不是 preview 的那一次（缺省 / false / 读不出来）根本不进这份 fold ⇒ 走通用结果视图 + 画廊格。
			if (inpaintFormPreviewCallOf(argsRaw) !== true) return next;
			const anchorSeq = next.anchorSeq === null && Number.isFinite(Number(event.seq)) ? Number(event.seq) : next.anchorSeq;
			return { ...next, anchorSeq, calls: [...next.calls, { callId, argsRaw }] };
		}
		const inpaintFormNodeValue = (state) => {
			if (state === null || state === undefined || state.turn === null) return null;
			const calls = state.calls.filter((call) => call.failed !== true);
			if (calls.length === 0) return null;
			return {
				turn: state.turn,
				anchorSeq: Number.isFinite(state.anchorSeq) ? state.anchorSeq : 0,
				calls,
			};
		};
		const inpaintFormMaterialized = new WeakMap();
		function comfyInpaintFormDefinition() {
			const match = (event) => {
				const type = event ? event.type : "";
				// 必须从 turn/start 就认领这个回合，否则 Context 的 start.location 落在 step 上
				// （tool/call 是 step 级事件）⇒ buildLocationData 的 scope 不是 "turn" ⇒ 返回 null ⇒
				// 节点根本不 materialize。tool/result 不带工具名，先收下、由 inpaintFormFold 按 callId 落。
				if (type !== "turn/start" && type !== "turn/end" && type !== "tool/call" && type !== "tool/result") return null;
				if (type === "tool/call") {
					const name = event.data && typeof event.data.name === "string" ? event.data.name : "";
					if (name !== INPAINT_FORM_TOOL_NAME) return null;
				}
				const turn = galleryEventTurn(event);
				if (turn === null) return null;
				try {
					window.__dshComfyInpaintFormMatch = (window.__dshComfyInpaintFormMatch ?? 0) + 1;
					window.__dshComfyInpaintFormLastMatchType = type;
				} catch {
					// 诊断写入失败不影响匹配
				}
				return { id: String(turn), role: "start" };
			};
			return {
				kind: INPAINT_FORM_NODE_KIND,
				target: "chat",
				match,
				start: (_context, matched) => inpaintFormFold(inpaintFormInit(), matched.event),
				update: (context, matched) => inpaintFormFold(context.state, matched.event),
				buildLocationData: (context, scope) => {
					if (scope !== "turn") return null;
					const value = inpaintFormNodeValue(context.state);
					return value === null ? null : { kind: "turn", turn: value.turn, key: INPAINT_FORM_NODE_KIND, value };
				},
				buildViewNode: (context) => {
					try {
						window.__dshComfyInpaintFormBuild = (window.__dshComfyInpaintFormBuild ?? 0) + 1;
					} catch {
						// 诊断写入失败不影响构建
					}
					const { location, store } = turnDataOf(context);
					const published = store ? store.get(INPAINT_FORM_NODE_KIND) : undefined;
					const value = published === undefined || published === null ? null : published;
					if (value === null) {
						if (inpaintFormMaterialized.get(context) !== true) return null;
						return {
							key: context.key,
							kind: INPAINT_FORM_NODE_KIND,
							id: context.id,
							target: "chat",
							anchorSeq: INPAINT_FORM_ANCHOR_OFFSET,
							location: location ?? { kind: "unresolved" },
							visibility: "hidden",
							groupTree: "turn",
							data: null,
						};
					}
					inpaintFormMaterialized.set(context, true);
					return {
						key: context.key,
						kind: INPAINT_FORM_NODE_KIND,
						id: context.id,
						target: "chat",
						anchorSeq: value.anchorSeq + INPAINT_FORM_ANCHOR_OFFSET,
						location,
						visibility: "visible",
						groupTree: "turn",
						data: value,
					};
				},
			};
		}

		/* ---- 那次工具调用的参数读法（名称无关的通用小函数；卡片只读自己那一条 call 的参数）---- */
		const inpaintToolArgsOf = (block) => {
			try {
				const raw = block && block.call && typeof block.call.argsRaw === "string" ? block.call.argsRaw : "";
				if (raw === "") return {};
				const parsed = JSON.parse(raw);
				return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
			} catch {
				return {};
			}
		};
		const inpaintTextArgOf = (args, key) => (args && typeof args[key] === "string" ? args[key].trim() : "");
		/* 0.9.7 ⑬：卡片侧「这条调用到底带没带提示词」的唯一判据。服务端内核门用的是 lib/inpaint.js 的
		   inpaintPromptSubmitted（同一个式子）；客户端这份不能 import 服务端模块，所以两边各写一遍、必须同形。
		   卡片上没有提示词输入框 ⇒ 真值只有工具调用带进来的 promptArg：不回落条目 defaults、
		   不回落工作流图里挂着的字面默认词、也不为这事多发一个请求。 */
		const inpaintPromptSubmittedOf = (value) => typeof value === "string" && value.trim() !== "";
		const inpaintPromptEchoTextOf = (value) => (inpaintPromptSubmittedOf(value) ? value.trim() : "");
		/* 0.9.7 ⑥：画廊那一格蒙版预览的取数。优先用插件已经铸好的那张票（落盘回执 / 回捡里的 url），
		   没票才退回 assetRawSrcOf(盘上路径)——同 0.8.0 那两条先例：数据源只有路径时走 raw。绝不自己拼第三条 URL。 */
		const inpaintMaskTileSrcOf = (tile) => {
			if (!tile || typeof tile !== "object") return "";
			if (typeof tile.url === "string" && tile.url !== "") return tile.url;
			if (typeof tile.path === "string" && tile.path !== "") return assetRawSrcOf(tile.path);
			return "";
		};
		const inpaintMaskTileSizeOf = (tile) => {
			const wide = tile && Number.isFinite(Number(tile.width)) && Number(tile.width) > 0 ? Number(tile.width) : 0;
			const high = tile && Number.isFinite(Number(tile.height)) && Number(tile.height) > 0 ? Number(tile.height) : 0;
			return wide > 0 && high > 0 ? `${wide}×${high}` : "";
		};
		/* 刷新 / 跨会话恢复时给那一格兜底：快照里的 maskPath 与回捡层的 url 指的就是盘上那张。 */
		const inpaintMaskTileSeedOf = (applied) => {
			const layers = applied && Array.isArray(applied.layers) ? applied.layers : [];
			const last = layers.length > 0 ? layers[layers.length - 1] : null;
			const savedPath = applied && typeof applied.maskPath === "string" ? applied.maskPath : "";
			const layerUrl = last && typeof last.url === "string" ? last.url : "";
			if (savedPath === "" && layerUrl === "") return null;
			return { url: layerUrl, path: savedPath, width: 0, height: 0 };
		};
		/* {{prompt}} 这类「运行期由绑定填进图里」的占位符字面量不是用户能读的提示词 ⇒ 当空处理，
		   卡片只把它原样带回 run 体（见 inpaintRunBodyOf：透传用的是那份未 trim 的原值）。 */
		const inpaintPromptEchoOf = (args) => {
			const t = inpaintTextArgOf(args, "prompt");
			return t === "{{prompt}}" ? "" : t;
		};
		const inpaintIntArgOf = (args, key) => {
			const raw = args ? args[key] : undefined;
			if (raw === undefined || raw === null || raw === "") return undefined;
			const n = Number(raw);
			return Number.isFinite(n) ? Math.trunc(n) : undefined;
		};
		const inpaintNumArgOf = (args, key) => {
			const raw = args ? args[key] : undefined;
			if (raw === undefined || raw === null || raw === "") return undefined;
			const n = Number(raw);
			return Number.isFinite(n) ? n : undefined;
		};
		/* 裁定 3：image2..image8 参考插槽。客户端只把【那次调用自己带的】槽位原样透传，
		   不渲染额外的选图控件 —— 用户原文把编辑器的三行控件 + 画布 + 提交按钮钉死了，
		   再加一排「参考图」按钮就偏离规格；槽位的落点在服务端（multi-image-slots 步放开 inpaint）。 */
		const inpaintRefSlotsOf = (args) => {
			const out = {};
			for (const index of INPAINT_FORM_MULTI_SLOTS) {
				const value = inpaintTextArgOf(args, `image${index}`);
				if (value !== "") out[`image${index}`] = value;
			}
			return out;
		};
		const inpaintRefSlotKeysOf = (refs) =>
			Object.keys(refs || {})
				.map((key) => Number(String(key).replace("image", "")))
				.filter((n) => Number.isFinite(n))
				.sort((a, b) => a - b);

		/* ---- 卡内幂等键与本地快照（形状沿用扩图那份，前缀另起一份，两张卡互不覆盖）---- */
		const inpaintCardRunOf = (callId, seq, stamp) => {
			const base = `${String(callId || "call").replace(/[^A-Za-z0-9_-]/g, "")}-${String(seq ?? 0).replace(/[^A-Za-z0-9_-]/g, "")}-${String(stamp).replace(/[^A-Za-z0-9_-]/g, "")}`;
			const trimmed = base.slice(0, 64);
			return trimmed.length >= 8 ? trimmed : `${trimmed}${"x".repeat(8 - trimmed.length)}`;
		};
		const inpaintCardPrefKeyOf = (sessionId, callId) => {
			const sid = sessionId === undefined || sessionId === null ? "" : String(sessionId);
			const cid = callId === undefined || callId === null ? "" : String(callId);
			if (sid === "" || cid === "") return "";
			return `${INPAINT_CARD_PREFS_PREFIX}${sid}.${cid}`;
		};
		const inpaintCardPrefKeysOf = (storage) => {
			const keys = [];
			if (!storage) return keys;
			try {
				for (let i = 0; i < storage.length; i += 1) {
					const key = storage.key(i);
					if (typeof key === "string" && key.startsWith(INPAINT_CARD_PREFS_PREFIX)) keys.push(key);
				}
			} catch {
				// 隐私模式 / 配额异常：当作没有历史卡
			}
			return keys;
		};
		const inpaintCardPrefsReadOf = (storage, key) => {
			if (!storage || key === "") return null;
			try {
				const raw = storage.getItem(key);
				if (typeof raw !== "string" || raw === "") return null;
				const parsed = JSON.parse(raw);
				return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
			} catch {
				return null;
			}
		};
		const inpaintCardPrefsPruneOf = (storage, keep) => {
			const keys = inpaintCardPrefKeysOf(storage);
			if (keys.length <= keep) return;
			const rows = [];
			for (const key of keys) {
				const snapshot = inpaintCardPrefsReadOf(storage, key);
				rows.push({ key, savedAt: snapshot && Number.isFinite(Number(snapshot.savedAt)) ? Number(snapshot.savedAt) : 0 });
			}
			rows.sort((a, b) => b.savedAt - a.savedAt);
			for (const row of rows.slice(keep)) {
				try {
					storage.removeItem(row.key);
				} catch {
					// 删不动就算了，下一次写入再试
				}
			}
		};
		/* 快照字符闸：超了先砍最旧的笔（笔是本卡的编辑历史，砍了还有服务端蒙版兜底），再砍回捡层，
		   最后砍成片列表；控件参数与视图状态永远保留（那是「刷新不丢」的最小集合）。 */
		const inpaintCardPrefsFitOf = (snapshot) => {
			const out = { ...snapshot };
			const fits = () => {
				try {
					return JSON.stringify(out).length <= INPAINT_CARD_PREFS_CHARS;
				} catch {
					return false;
				}
			};
			if (fits()) return out;
			while (Array.isArray(out.strokes) && out.strokes.length > 0 && !fits()) {
				out.strokes = out.strokes.slice(Math.ceil(out.strokes.length / 2));
				out.strokesTrimmed = true;
			}
			if (fits()) return out;
			if (Array.isArray(out.layers) && out.layers.length > 0) {
				out.layers = [];
				out.layersTrimmed = true;
			}
			if (fits()) return out;
			out.files = [];
			return out;
		};
		const inpaintCardPrefsWriteOf = (storage, key, snapshot) => {
			if (!storage || key === "" || !snapshot) return false;
			try {
				storage.setItem(key, JSON.stringify(inpaintCardPrefsFitOf({ ...snapshot, savedAt: Date.now() })));
				inpaintCardPrefsPruneOf(storage, INPAINT_CARD_PREFS_KEEP);
				return true;
			} catch {
				return false;
			}
		};

		/* ---- 请求载荷（逐键按 recon §3.4）---- */
		const inpaintBoardQueryOf = ({ sessionId, cwd, workflow, image, mask }) => {
			const query = new window.URLSearchParams();
			if (workflow) query.set("workflow", workflow);
			if (image) query.set("image", image);
			if (mask) query.set("mask", mask);
			if (sessionId) query.set("sessionId", sessionId);
			if (cwd) query.set("cwd", cwd);
			return query.toString();
		};
		const inpaintMaskQueryOf = ({ sessionId, cwd, workflow, image }) => inpaintBoardQueryOf({ sessionId, cwd, workflow, image, mask: "" });
		const inpaintMaskSaveBodyOf = ({ sessionId, workflow, image }, pngDataUrl) => {
			const base64 = typeof pngDataUrl === "string" ? pngDataUrl.replace(/^data:image\/png;base64,/, "") : "";
			const body = { workflow, image, pngBase64: base64, overwrite: true };
			if (sessionId) body.sessionId = sessionId;
			return body;
		};
		/* run 体：INPAINT_RUN_FIELDS 那批键 + 裁定 3 的 image2..8。可选键（seed/count/strict/mp/width/height）
		   只在【那次调用带了值】时才带，不带 = 让服务端走条目/全局默认（纪律：客户端从不替用户测算）。 */
		const inpaintRunBodyOf = ({ sessionId, cwd, workflow, image }, draft, refs, cardRun) => {
			const body = { sessionId, cwd, workflow, image, mask: draft.maskPath };
			if (typeof draft.prompt === "string" && draft.prompt !== "") body.prompt = draft.prompt;
			if (typeof draft.negative === "string" && draft.negative !== "") body.negative = draft.negative;
			for (const key of ["seed", "count", "mp", "width", "height"]) {
				if (draft[key] !== undefined && draft[key] !== null && Number.isFinite(Number(draft[key]))) body[key] = Number(draft[key]);
			}
			if (draft.strict === true) body.strict = true;
			if (INPAINT_CARD_RUN_PATTERN.test(String(cardRun || ""))) body.cardRun = cardRun;
			for (const key of inpaintRefSlotKeysOf(refs).map((n) => `image${n}`)) {
				if (typeof refs[key] === "string" && refs[key] !== "") body[key] = refs[key];
			}
			return body;
		};
		const inpaintRunOptionalDraftOf = (args) => {
			const draft = { strict: inpaintFlagOf(args ? args.strict : undefined) };
			for (const key of ["seed", "count", "width", "height"]) {
				const n = inpaintIntArgOf(args, key);
				if (n !== undefined) draft[key] = n;
			}
			const mp = inpaintNumArgOf(args, "mp");
			if (mp !== undefined) draft.mp = mp;
			return draft;
		};
		const inpaintFormErrorOf = (status, data) => {
			if (data && typeof data === "object") {
				const error = typeof data.error === "string" && data.error !== "" ? data.error : "";
				const note = typeof data.note === "string" && data.note !== "" ? data.note : "";
				const detail = [error, note].filter((t) => t !== "").join("；");
				if (detail !== "") return detail;
			}
			return `HTTP ${status}`;
		};
		/* board / mask 回执里的原图尺寸：服务端按原图量好的那两份（卡片不自己重算）。 */
		const inpaintBoardSizeOf = (payload) => {
			const source = payload && payload.source && typeof payload.source === "object" ? payload.source : {};
			const width = Number(source.width);
			const height = Number(source.height);
			return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
		};
		const inpaintBoardImageSrcOf = (payload) => {
			const source = payload && payload.source && typeof payload.source === "object" ? payload.source : {};
			for (const key of ["url", "raw", "asset"]) {
				if (typeof source[key] === "string" && source[key] !== "") return source[key];
			}
			return "";
		};
		const inpaintBoardNotesOf = (payload) => (Array.isArray(payload && payload.notes) ? payload.notes.filter((t) => typeof t === "string" && t !== "") : []);
		/* 0.9.7 ⑪：编辑表下面不再念用户逐字点名的那三句技术说明（蒙版落点戳记 / 带 alpha 通道 / 没点名 workflow
		   用了哪条条目，见 docs/0.9.x-backlog.md §0.9.7 需求⑪）。服务端 notes、日志与回执一个字都没少，
		   只是卡片不念这几句；会出事的那几句仍然保留（没有蒙版落点、尺寸不一致、strict 闸、
		   原图或蒙版读不回来）—— 新夹具按这几句逐条钉，删错一句就红。
		   0.9.7 反馈轮 ③：「蒙版或原图的尺寸量不出来…」这一行也不再念给用户（用户点名不想知道）。
		   服务端 maskSizeAudit 与 strict 尺寸闸【一字未动】：核对结果照旧进 notes / 日志 / 回执，只是卡片
		   这一层不显示；尺寸不一致那句（「蒙版是 W×H、原图是 …」）仍然显示，别顺手删掉。
		   「原图的尺寸读不出来」「这张原图不在盘上」「查询里带的 mask 路径在盘上找不到」是不同文案，也仍保留。 */
		const INPAINT_FORM_NOTE_DROP = ["蒙版走插件注入的", "带 alpha 通道", "没有点名 workflow", "原边来自 LoadImage", "蒙版或原图的尺寸量不出来"];
		const inpaintFormNoteKeepOf = (notes) =>
			(Array.isArray(notes) ? notes : []).filter((t) => typeof t === "string" && t !== "" && !INPAINT_FORM_NOTE_DROP.some((drop) => t.includes(drop)));
		/* 蒙版落点念给用户（recon §3.6 的 landing）：没有蒙版入口的条目【不该】被 comfy_inpaint 用，
		   但真撞上了就把话说清，不假装能提交。 */
		const inpaintBoardLandingNoteOf = (payload) => {
			const landing = payload && payload.landing && typeof payload.landing === "object" ? payload.landing : null;
			if (!landing) return "";
			if (landing.detected === true) return "";
			const none = landing.source === "none" || landing.node === undefined || landing.node === null;
			return none ? "这条图里没有任何吃蒙版的节点，局部重绘无法注入" : "";
		};
		const inpaintServerMaskOf = (payload) => {
			const mask = payload && payload.mask && typeof payload.mask === "object" ? payload.mask : null;
			if (!mask || mask.missing === true) return null;
			const url = typeof mask.url === "string" ? mask.url : "";
			const path = typeof mask.path === "string" ? mask.path : "";
			if (url === "" && path === "") return null;
			/* 0.9.7 ⑨：把服务端量好的宽高与那份三态审计一起带回来（老写法只留 url/path，回捡时尺寸信息
			   当场丢掉 ⇒ 后面只能盲画）。sizeMatch 三态：true / false / null（服务端量不出来）。 */
			const sizeMatch = mask.sizeMatch === true ? true : mask.sizeMatch === false ? false : null;
			return { url, path, width: Number(mask.width) || 0, height: Number(mask.height) || 0, sizeMatch };
		};
		const inpaintMaskHasPathOf = (mask) => Boolean(mask && typeof mask.path === "string" && mask.path !== "");

		/* ==== 0.9.10 需求③④（R4）「精确描述」的算术层（纯函数，不读 DOM、不碰画布） ====
		   服务端只读 PNG 文件头（lib/pixels.js / readImageSizeFromPath / readImageDimsHead 全是读头），
		   插件里【没有】逐像素解码 ⇒ 找外接矩形与裁块只能在浏览器里做（docs/0.9.10-recon.md R4 §2）。
		   这两枚函数把「怎么算」与「怎么画」分开：算法在这里，画布动作在下面的 inpaintRefineCropOf。 */
		/* 蒙版外接矩形：master 是「黑 + 覆盖度 alpha」（见 inpaintRebuildMaster / inpaintColorize），
		   所以白色蒙版区 ⇔ alpha >= INPAINT_MASK_ALPHA_CUT，与提交那侧的 inpaintBinaryPixelsOf 同一把阈值。
		   返回【原图像素坐标】的 {x,y,w,h}（左上角含、宽高按像素数）；没有笔迹 ⇒ null。
		   贴边的蒙版不会外扩出界（外扩在 inpaintRefineRectOf 里夹住），空蒙版在这里就是 null。 */
		const inpaintMaskBBoxOf = (data, width, height, alphaCut = INPAINT_MASK_ALPHA_CUT) => {
			const w = Number(width) || 0;
			const h = Number(height) || 0;
			const cut = Number.isFinite(Number(alphaCut)) ? Number(alphaCut) : INPAINT_MASK_ALPHA_CUT;
			if (w <= 0 || h <= 0 || data === null || data === undefined || typeof data.length !== "number") return null;
			let minX = w;
			let minY = h;
			let maxX = -1;
			let maxY = -1;
			for (let y = 0; y < h; y += 1) {
				const row = y * w * 4;
				for (let x = 0; x < w; x += 1) {
					if (Number(data[row + x * 4 + 3]) < cut) continue;
					if (x < minX) minX = x;
					if (x > maxX) maxX = x;
					if (y < minY) minY = y;
					if (y > maxY) maxY = y;
				}
			}
			if (maxX < minX || maxY < minY) return null;
			return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
		};
		/* 四边外扩 padPx 并夹回原图：贴边那一侧只会少扩、不会裁出界，也不会裁出 0 宽 0 高。
		   交出去的那块【按原图坐标】算，服务端拿它只是为了在指令里告诉模型「这块在原图的哪儿」。 */
		const inpaintRefineRectOf = (bbox, size, padPx = INPAINT_REFINE_PAD_PX) => {
			const pad = Number.isFinite(Number(padPx)) && Number(padPx) >= 0 ? Number(padPx) : INPAINT_REFINE_PAD_PX;
			const w = Number(size && size.width) || 0;
			const h = Number(size && size.height) || 0;
			if (bbox === null || bbox === undefined || w <= 0 || h <= 0) return null;
			const bx = Number(bbox.x) || 0;
			const by = Number(bbox.y) || 0;
			const bw = Number(bbox.w) || 0;
			const bh = Number(bbox.h) || 0;
			if (bw <= 0 || bh <= 0) return null;
			const x0 = Math.max(0, Math.floor(bx - pad));
			const y0 = Math.max(0, Math.floor(by - pad));
			const x1 = Math.min(w, Math.ceil(bx + bw + pad));
			const y1 = Math.min(h, Math.ceil(by + bh + pad));
			if (x1 <= x0 || y1 <= y0) return null;
			return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
		};
		/* 请求体：字段白名单与服务端 lib/inpaint.js 的 INPAINT_REFINE_FIELDS 一字对齐（多一个键服务端就 400）。
		   cropPng 交裸 base64（服务端 decodeInpaintCrop 两种形状都剥，但裸的省一截 URL 长度）。
		   currentPrompt 交的是【那条工具调用带的原句】，不是上一次改写后的结果 —— 免得 refine 套 refine 越描越偏。 */
		const inpaintRefineBodyOf = (context, crop, currentPrompt, maskPath) => {
			const body = {
				workflow: (context && typeof context.workflow === "string") ? context.workflow : "",
				image: (context && typeof context.image === "string") ? context.image : "",
				cropPng: crop && typeof crop.dataUrl === "string" ? crop.dataUrl.replace(/^data:image\/png;base64,/i, "") : "",
				bbox: crop && crop.bbox ? { x: crop.bbox.x, y: crop.bbox.y, w: crop.bbox.w, h: crop.bbox.h } : { x: 0, y: 0, w: 0, h: 0 },
			};
			if (context && typeof context.sessionId === "string" && context.sessionId !== "") body.sessionId = context.sessionId;
			if (typeof currentPrompt === "string" && currentPrompt !== "") body.currentPrompt = currentPrompt;
			if (typeof maskPath === "string" && maskPath !== "") body.maskPath = maskPath;
			return body;
		};
		/* 回执读数（纯函数）：成功就交出改写后的那句；失败 / 空 / 形状不对 ⇒ 空串，调用方【保持原提示词不动】。 */
		const inpaintRefinePromptOf = (payload) => {
			if (payload === null || typeof payload !== "object" || payload.ok !== true) return "";
			return typeof payload.refinedPrompt === "string" ? payload.refinedPrompt.trim() : "";
		};
		/* 失败原因翻成一行用户能读的话（服务端把原因写在 error + notes 里，这里补 HTTP 那一层）。
		   每一条都以「原提示词一个字没改」收尾（recon R4 验收④：失败要清晰提示，不能静默换词）。 */
		const inpaintRefineNoteOf = (payload, status) => {
			if (payload !== null && typeof payload === "object" && typeof payload.error === "string" && payload.error !== "") {
				const notes = Array.isArray(payload.notes) ? payload.notes.filter((t) => typeof t === "string" && t !== "") : [];
				return notes.length > 0 ? `${payload.error}（${notes.join("；")}）` : payload.error;
			}
			const okStatus = status === undefined || status === null || (status >= 200 && status < 300);
			return okStatus ? "精确描述没拿到可用的改写：原提示词一个字没改" : `精确描述失败（HTTP ${status}）：原提示词一个字没改`;
		};

		/* ---- 视图几何（纯函数，不读 DOM）：zoom===0 = 适配窗口；平移以中心为原点。
		   0.9.7 ④：平移余量的口径改成与本文件 outpaintPanClampOf 里那份 limit() 逐字同口径。老写法
		   lim = max(0,(内容−视口)/2) 在「内容比视口小」那一侧被钉成 0：竖屏原图（1125×2436）适配窗口时
		   几何宽 ≈148px、视口 ≈736px ⇒ limX 恒 0 ⇒ 横向拖空白一动不动，只有纵向能拖（真机反馈）。 ---- */
		const inpaintFitZoomOf = (frame, size) => {
			if (!frame || !size) return 1;
			const fw = Number(frame.width);
			const fh = Number(frame.height);
			if (!(fw > 0) || !(fh > 0) || !(size.width > 0) || !(size.height > 0)) return 1;
			const fit = Math.min(fw / size.width, fh / size.height);
			return Math.min(INPAINT_FORM_ZOOM_MAX, Math.max(INPAINT_FORM_ZOOM_MIN, fit));
		};
		const inpaintZoomOf = (view, frame, size) => {
			const zoom = Number(view && view.zoom);
			if (Number.isFinite(zoom) && zoom > 0) return Math.min(INPAINT_FORM_ZOOM_MAX, Math.max(INPAINT_FORM_ZOOM_MIN, zoom));
			return inpaintFitZoomOf(frame, size);
		};
		const inpaintViewGeomOf = (view, frame, size) => {
			const zoom = inpaintZoomOf(view, frame, size);
			const width = size.width * zoom;
			const height = size.height * zoom;
			const panX = Number(view && view.panX);
			const panY = Number(view && view.panY);
			const cx = (Number(frame && frame.width) || 0) / 2 + (Number.isFinite(panX) ? panX : 0);
			const cy = (Number(frame && frame.height) || 0) / 2 + (Number.isFinite(panY) ? panY : 0);
			return { zoom, width, height, x: cx - width / 2, y: cy - height / 2 };
		};
		const inpaintPanClampOf = (pan, frame, size, zoom) => {
			const geomW = size.width * zoom;
			const geomH = size.height * zoom;
			/* 内容超出视口 → ±(内容−视口)/2（口径一字不改）；内容比视口小 → 允许在视口里自由放，
			   底线是这一轴至少还有 INPAINT_FORM_PAN_KEEP_PX 像素留在画面里，不许整块推出去
			   （那颗常量 0.9.2 给扩图接上了、inpaint 这边 0.9.6 声明了却没接上）。 */
			const limit = (extent, viewport) => {
				const e = Number(extent) > 0 ? Number(extent) : 0;
				const vp = Number(viewport) > 0 ? Number(viewport) : 0;
				const over = (e - vp) / 2;
				if (over > 0) return over;
				return (vp - e) / 2 + Math.max(0, e - INPAINT_FORM_PAN_KEEP_PX);
			};
			const limX = limit(geomW, Number(frame.width) || 0);
			const limY = limit(geomH, Number(frame.height) || 0);
			const clamp = (value, lim) => {
				const n = Number(value);
				if (!Number.isFinite(n)) return 0;
				if (lim === 0) return 0;
				return Math.min(lim, Math.max(-lim, n));
			};
			return { x: clamp(pan && pan.x, limX), y: clamp(pan && pan.y, limY) };
		};
		const inpaintZoomStepOf = (view, frame, size, direction) => {
			const current = inpaintZoomOf(view, frame, size);
			const next = direction > 0 ? current * INPAINT_FORM_ZOOM_STEP : current / INPAINT_FORM_ZOOM_STEP;
			return Math.min(INPAINT_FORM_ZOOM_MAX, Math.max(INPAINT_FORM_ZOOM_MIN, next));
		};
		const inpaintPointInGeomOf = (point, geom) =>
			!!point && !!geom && point.x >= geom.x && point.x <= geom.x + geom.width && point.y >= geom.y && point.y <= geom.y + geom.height;
		/* 画布坐标 → 原图像素坐标（落点算在原图里，蒙版画布按原图像素尺寸建，导出就是逐像素）。
		   落在原图之外 ⇒ null ⇒ 那一下是「拖空白平移」，不涂蒙版（用户规格）。 */
		const inpaintSourcePointOf = (point, geom) => {
			if (!inpaintPointInGeomOf(point, geom) || !(geom.zoom > 0)) return null;
			return { x: (point.x - geom.x) / geom.zoom, y: (point.y - geom.y) / geom.zoom };
		};
		/* 两笔之间的插值：拖得快时两点相距几十像素，直接连线会断成虚线 ⇒ 按 1/4 笔宽采样补点。
		   纯函数，夹具逐条钉（补点数、零长度笔不炸）。 */
		const inpaintStrokePointsOf = (from, to, diameter) => {
			if (!to) return [];
			if (!from) return [to];
			const dx = to.x - from.x;
			const dy = to.y - from.y;
			const distance = Math.sqrt(dx * dx + dy * dy);
			const stepLen = Math.max(0.5, (Number(diameter) || 1) / 4);
			const steps = Math.min(400, Math.max(1, Math.ceil(distance / stepLen)));
			const points = [];
			for (let i = 1; i <= steps; i += 1) points.push({ x: from.x + (dx * i) / steps, y: from.y + (dy * i) / steps });
			return points;
		};
		/* 画笔半径以【原图像素】计（导出就是逐像素，半径口径必须与蒙版像素一致，否则缩放窗口时
		   同一笔会留下粗细不同的痕）。屏显直径 = 半径×2×倍率。 */
		const inpaintStrokeGeomOf = (radius, zoom) => {
			const r = Math.min(INPAINT_FORM_RADIUS_MAX, Math.max(INPAINT_FORM_RADIUS_MIN, Number(radius) || INPAINT_FORM_RADIUS_DEFAULT));
			const z = Number(zoom) > 0 ? Number(zoom) : 1;
			return { radius: r, diameter: r * 2, screenDiameter: r * 2 * z };
		};
		/* 0.9.7 ③（光标形状，纯函数，夹具钉）：没按下时按「指针在原图上 / 在空白网格上」给 none / grab
		   （老写法整个视口恒定 crosshair，空白处没有手形，用户看不出那里可以拖）；按下之后（正在绘制或正在
		   平移）形状锁在按下那一刻，跨原图与空白移动期间不换形，否则一笔拖到边界上光标会跳一下。
		   返回值就是 CSS cursor 值，调用方写进视口元素的 style.cursor。
		   0.9.7 反馈轮 ①：原图上不再给 crosshair —— 用户点名那个十字准星多余，画笔圆圈
		   （data-inpaint-brush-ring，直径 = 半径×2×倍率）已经把落点和笔锋粗细说清楚了，两套标记叠在
		   一起反而碍事。原图区现在给 cursor:"none"（什么都不显示，只剩圆圈）；空白区仍是手形 grab
		   （那里能平移），按下 / 平移期间照旧锁形——只是原图侧锁的那一把现在叫 "none"。 */
		const inpaintCursorOf = (overSource, lockedCursor) => {
			const locked = typeof lockedCursor === "string" && lockedCursor !== "" ? lockedCursor : "";
			if (locked !== "") return locked;
			return overSource === true ? "none" : "grab";
		};
		/* 光标圈的屏显直径 = 半径×2×当前倍率（与落笔粗细同一份 inpaintStrokeGeomOf，于是「圈多大」与
		   「那一笔涂多大」永远对得上）；至少 1px，免得缩到很小时圈塌成看不见。 */
		const inpaintBrushRingDiameterOf = (radius, zoom) => Math.max(1, Math.round(inpaintStrokeGeomOf(radius, zoom).screenDiameter));
		/* 0.9.7 ⑧：视口里的控件（右下角 +/−/重置）不该吃视口的 pointerdown。根因：beginPan 里的
		   setPointerCapture 把 pointerup 与随后派生的 click 重定向到【视口】⇒ 按钮 onClick 永远不触发
		   （真机反馈「视图按钮点了不生效」）；而且按钮压在原图上时，同一下 pointerdown 还先落进 beginStroke
		   ⇒ 顺手在原图上涂一个点。这里自己走 parentNode 链，不调 target.closest()：测试桩没有 closest，
		   真实 DOM 有，两种都能走（夹具另有 closest 版元素与「不挡控件子树就复现 bug」的负对照）。 */
		const INPAINT_FORM_UI_ATTR = "data-inpaint-ui";
		const inpaintControlHostOf = (target) => {
			let node = target;
			for (let depth = 0; node && depth < 16; depth += 1) {
				if (typeof node.getAttribute === "function") {
					if (node.getAttribute(INPAINT_FORM_UI_ATTR) !== null) return node;
				} else if (node[INPAINT_FORM_UI_ATTR] !== undefined && node[INPAINT_FORM_UI_ATTR] !== null) {
					return node;
				}
				const next = node.parentNode;
				if (!next || next === node) break;
				node = next;
			}
			return null;
		};
		/* 一笔 = 工具 + 半径 + 羽化 + 原图像素点列。两份不透明度【不进这一笔】：按用户规格与 recon §3.3
		   （「编辑器 UI 层用半透明色叠加显示……提交前把笔迹二值化到 255」），蒙版不透明度与预览最大不透明度
		   都只是显示口径，导出永远是逐像素黑白 —— 所以调不透明度既不改笔、也不改提交结果。 */
		const inpaintStrokeOf = (tool, state, points) => ({
			tool: tool === "eraser" ? "eraser" : "brush",
			radius: Math.min(INPAINT_FORM_RADIUS_MAX, Math.max(INPAINT_FORM_RADIUS_MIN, Math.round(Number(state.radius) || INPAINT_FORM_RADIUS_DEFAULT))),
			feather: Math.min(INPAINT_FORM_FEATHER_MAX, Math.max(INPAINT_FORM_FEATHER_MIN, Math.round(Number(state.feather) || 0))),
			points: (points || []).map((p) => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 })),
		});
		/* 快照里的笔要能被重放 ⇒ 只存上面那四个数 + 点列；读回来时逐键夹紧（用户手改 localStorage 也不炸）。 */
		const inpaintStrokeRestoreOf = (raw) => {
			if (!raw || typeof raw !== "object") return null;
			const points = Array.isArray(raw.points)
				? raw.points
						.filter((p) => p && typeof p === "object" && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
						.map((p) => ({ x: Number(p.x), y: Number(p.y) }))
				: [];
			if (points.length === 0) return null;
			return inpaintStrokeOf(raw.tool, { radius: raw.radius, feather: raw.feather, maskOpacity: raw.opacity }, points);
		};
		const inpaintControlStateOf = (snapshot) => {
			const src = snapshot && typeof snapshot === "object" ? snapshot : {};
			const clampInt = (value, lo, hi, fallback) => {
				const n = Number(value);
				return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback;
			};
			const color = INPAINT_FORM_COLORS.some((c) => c.key === src.color) ? src.color : INPAINT_FORM_COLOR_DEFAULT;
			return {
				tool: INPAINT_FORM_TOOLS.includes(src.tool) ? src.tool : INPAINT_FORM_TOOL_DEFAULT,
				color,
				radius: clampInt(src.radius, INPAINT_FORM_RADIUS_MIN, INPAINT_FORM_RADIUS_MAX, INPAINT_FORM_RADIUS_DEFAULT),
				feather: clampInt(src.feather, INPAINT_FORM_FEATHER_MIN, INPAINT_FORM_FEATHER_MAX, INPAINT_FORM_FEATHER_DEFAULT),
				maskOpacity: clampInt(src.maskOpacity, INPAINT_FORM_OPACITY_MIN, INPAINT_FORM_OPACITY_MAX, INPAINT_FORM_MASK_OPACITY_DEFAULT),
				previewOpacity: clampInt(src.previewOpacity, INPAINT_FORM_OPACITY_MIN, INPAINT_FORM_OPACITY_MAX, INPAINT_FORM_PREVIEW_OPACITY_DEFAULT),
				view: {
					zoom: Number.isFinite(Number(src.view && src.view.zoom)) && Number(src.view.zoom) >= 0 ? Number(src.view.zoom) : INPAINT_FORM_VIEW_RESET.zoom,
					panX: Number.isFinite(Number(src.view && src.view.panX)) ? Number(src.view.panX) : 0,
					panY: Number.isFinite(Number(src.view && src.view.panY)) ? Number(src.view.panY) : 0,
				},
			};
		};
		/* 提交前的蒙版二值化：master 的 alpha（覆盖度，笔的不透明度已经摊在里面）>= INPAINT_MASK_ALPHA_CUT
		   → 不透明白，其余 → 不透明黑；不带 alpha（recon §3.3：带 alpha 反而引入 1-alpha 那套语义）。
		   纯算法（ImageData 由调用方给），夹具直接喂假 ImageData 钉死。 */
		const inpaintBinaryPixelsOf = (sourceData, targetData) => {
			const src = sourceData && sourceData.data;
			const dst = targetData && targetData.data;
			if (!src || !dst || src.length !== dst.length) return false;
			for (let i = 0; i < src.length; i += 4) {
				const covered = src[i + 3] >= INPAINT_MASK_ALPHA_CUT;
				const v = covered ? 255 : 0;
				dst[i] = v;
				dst[i + 1] = v;
				dst[i + 2] = v;
				dst[i + 3] = 255;
			}
			return true;
		};
		/* 回捡服务端蒙版（黑白 PNG）→ master 的覆盖度：R 通道（>=128）当「要重绘」，写黑 + alpha=255。
		   与提交口径互逆，夹具同样喂假 ImageData 钉。 */
		const inpaintCoveragePixelsOf = (sourceData, targetData) => {
			const src = sourceData && sourceData.data;
			const dst = targetData && targetData.data;
			if (!src || !dst || src.length !== dst.length) return false;
			for (let i = 0; i < src.length; i += 4) {
				const red = src[i];
				const alpha = red >= INPAINT_MASK_ALPHA_CUT ? 255 : 0;
				dst[i] = 0;
				dst[i + 1] = 0;
				dst[i + 2] = 0;
				dst[i + 3] = alpha;
			}
			return true;
		};
		/* 有没有笔迹：只看 alpha（扫描按行跨采样，够快够准）。mask 必填 ⇒ 没笔迹不提交。
		   ⚠️ 喂进来的是【master 那份覆盖度像素】，不是 inpaintBinaryPixelsOf 之后的那份 —— 后者的
		   alpha 恒为 255（黑白蒙版不带透明），拿它判 ink 会永远判成「有笔迹」，空蒙版就悄悄提交了。
		   夹具 §2 专门钉这一条（空画布导出 ink === false）。 */
		const inpaintPixelsHaveInkOf = (imageData) => {
			const data = imageData && imageData.data;
			if (!data || data.length === 0) return false;
			const stride = 4 * Math.max(1, Math.floor(Math.sqrt(data.length / 4)) || 1);
			for (let i = 3; i < data.length; i += stride) {
				if (data[i] >= INPAINT_MASK_ALPHA_CUT) return true;
			}
			for (let i = 3; i < data.length; i += 4) {
				if (data[i] >= INPAINT_MASK_ALPHA_CUT) return true;
			}
			return false;
		};
		/* 本地快照的组成（刷新 / 跨会话恢复的最小完备集）：控件参数 + 视图 + 笔 + 回捡层 + 提交态。
		   layers 只存【服务端蒙版 url】（一张票，不存 base64）⇒ 快照小、且票失效时就只剩笔迹。 */
		const inpaintSnapshotOf = (state) => {
			const out = {
				v: 1,
				tool: state.tool,
				color: state.color,
				radius: state.radius,
				feather: state.feather,
				maskOpacity: state.maskOpacity,
				previewOpacity: state.previewOpacity,
				view: { zoom: state.view.zoom, panX: state.view.panX, panY: state.view.panY },
				cleared: state.cleared === true,
				layers: Array.isArray(state.layers) ? state.layers.filter((l) => l && typeof l.url === "string" && l.url !== "").map((l) => ({ url: l.url })) : [],
				strokes: Array.isArray(state.strokes) ? state.strokes.slice(-INPAINT_CARD_STROKE_CAP) : [],
			};
			if (typeof state.maskPath === "string" && state.maskPath !== "") out.maskPath = state.maskPath;
			if (Array.isArray(state.files) && state.files.length > 0) out.files = state.files.slice(0, INPAINT_CARD_FILES_KEEP);
			if (typeof state.note === "string" && state.note !== "") out.note = state.note;
			/* 0.9.11 R1（队长裁定 D1）：改写好的那句【进本卡快照】。以前它故意不落盘（折叠/刷新就回原句），
			   于是用户按完按钮过了一会儿回来看，预览又变回原句 —— 那正是「看不出提示词变没变」的另一半原因。
			   空串不写键 ⇒ 旧快照（没这个键）读出来就是「没改写过」，不必升级 v、也不必迁移旧快照。 */
			if (typeof state.refinedPrompt === "string" && state.refinedPrompt !== "") out.refinedPrompt = state.refinedPrompt;
			return out;
		};
		const inpaintSnapshotApplyOf = (snapshot) => {
			const base = inpaintControlStateOf(snapshot);
			const src = snapshot && typeof snapshot === "object" ? snapshot : {};
			return {
				...base,
				cleared: src.cleared === true,
				layers: Array.isArray(src.layers) ? src.layers.filter((l) => l && typeof l.url === "string" && l.url !== "").map((l) => ({ url: l.url })) : [],
				strokes: Array.isArray(src.strokes) ? src.strokes.map(inpaintStrokeRestoreOf).filter((s) => s !== null) : [],
				maskPath: typeof src.maskPath === "string" ? src.maskPath : "",
				files: Array.isArray(src.files) ? src.files.filter((f) => typeof f === "string" && f !== "").slice(0, INPAINT_CARD_FILES_KEEP) : [],
				note: typeof src.note === "string" ? src.note : "",
				refinedPrompt: typeof src.refinedPrompt === "string" ? src.refinedPrompt : "",
			};
		};


		/* ---- 0.9.6 需求②：编辑器样式（沿用扩图预览表那套 token，视觉与扩图表同族）---- */
		const INPAINT_FORM_CARD_STYLE = {
			display: "flex",
			flexDirection: "column",
			gap: "8px",
			maxWidth: "min(760px, 100%)",
			padding: "10px 12px",
			borderRadius: "10px",
			border: "1px solid var(--dsw-alias-border-l1)",
			background: "var(--dsw-alias-bg-layer-1)",
			color: "var(--dsw-alias-label-primary)",
			fontSize: "12px",
			boxSizing: "border-box",
		};
		const INPAINT_FORM_ROW_STYLE = { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" };
		const INPAINT_FORM_CELL_STYLE = { display: "inline-flex", alignItems: "center", gap: "6px" };
		const INPAINT_FORM_NOTE_STYLE = { color: "var(--dsw-alias-label-secondary)", whiteSpace: "pre-wrap", wordBreak: "break-word" };
		const INPAINT_FORM_BUTTON_STYLE = {
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: "8px",
			background: "var(--dsw-alias-bg-layer-2)",
			color: "var(--dsw-alias-label-primary)",
			cursor: "pointer",
			fontSize: "12px",
			padding: "4px 10px",
		};
		const INPAINT_FORM_SUBMIT_STYLE = {
			border: "1px solid var(--dsw-alias-brand-primary)",
			borderRadius: "8px",
			background: "var(--dsw-alias-brand-primary)",
			color: "var(--dsw-alias-label-primary-inverse, #fff)",
			cursor: "pointer",
			fontSize: "12px",
			fontWeight: 600,
			padding: "6px 14px",
		};
		const INPAINT_FORM_DISABLED_STYLE = { opacity: 0.45, cursor: "default" };
		/* 顶部那枚「画笔 / 橡皮擦图案滑块」：两段 + 一枚随选择滑动的滑块（图案不是文字）。 */
		const INPAINT_FORM_SWITCH_STYLE = {
			position: "relative",
			display: "inline-flex",
			alignItems: "center",
			gap: "0",
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: "999px",
			background: "var(--dsw-alias-bg-layer-2)",
			padding: "2px",
			overflow: "hidden",
		};
		const INPAINT_FORM_SWITCH_KNOB_STYLE = {
			position: "absolute",
			top: "2px",
			left: "2px",
			width: "calc(50% - 2px)",
			height: "calc(100% - 4px)",
			borderRadius: "999px",
			background: "var(--dsw-alias-brand-primary)",
			transition: "transform 120ms ease-out",
			pointerEvents: "none",
		};
		const INPAINT_FORM_SWITCH_ITEM_STYLE = {
			position: "relative",
			display: "inline-flex",
			alignItems: "center",
			justifyContent: "center",
			width: "34px",
			height: "26px",
			border: "none",
			background: "transparent",
			color: "var(--dsw-alias-label-secondary)",
			cursor: "pointer",
			padding: "0",
		};
		const INPAINT_FORM_SWITCH_ITEM_ACTIVE_STYLE = { color: "var(--dsw-alias-label-primary-inverse, #fff)" };
		const INPAINT_FORM_COLOR_BTN_STYLE = {
			width: "22px",
			height: "22px",
			borderRadius: "50%",
			border: "1px solid var(--dsw-alias-border-l2)",
			cursor: "pointer",
			padding: "0",
		};
		const INPAINT_FORM_COLOR_BTN_ACTIVE_STYLE = { boxShadow: "0 0 0 2px var(--dsw-alias-brand-primary)" };
		const INPAINT_FORM_SLIDER_STYLE = { width: "108px", accentColor: "var(--dsw-alias-brand-primary)" };
		const INPAINT_FORM_READOUT_STYLE = { color: "var(--dsw-alias-label-secondary)", minWidth: "34px", textAlign: "right", fontVariantNumeric: "tabular-nums" };
		const INPAINT_FORM_VIEWPORT_STYLE = {
			position: "relative",
			height: `${INPAINT_FORM_VIEWPORT_H}px`,
			borderRadius: "8px",
			border: "1px solid var(--dsw-alias-border-l1)",
			overflow: "hidden",
			/* 0.9.7 反馈轮 ①：这里【不能】写死 crosshair —— 原图上的十字准星是用户点名要去掉的，
			   基础值给空白区的手形（刚进视口、还没移动过的那一下也先看着像「能拖」），原图上的
			   cursor:"none" 由 inpaintCursorOf 在 pointermove 里给（见上面那条纯函数的注释）。 */
			cursor: "grab",
			touchAction: "none",
			userSelect: "none",
		};
		/* 0.9.7 ③：画笔光标圈。直径在 render 里按 半径×当前倍率 给（跟着 radius/zoom 走，夹具在树上读得到），
		   位置在 pointermove 里命令式写 left/top（不给每次移动都触发一次重渲染）；pointerEvents:none 保证它
		   永远不吃 pointerdown（否则它自己就变成 ⑧ 那个 bug）。默认 hidden，进画即显。 */
		const INPAINT_FORM_BRUSH_RING_STYLE = {
			position: "absolute",
			left: "0",
			top: "0",
			transform: "translate(-50%, -50%)",
			borderRadius: "50%",
			border: "1px solid rgba(255,255,255,0.9)",
			pointerEvents: "none",
			visibility: "hidden",
			boxSizing: "border-box",
		};
		/* 0.9.7 ⑩：滑条前面的可见文字标签（0.9.6 只有 title/aria-label：读屏够，肉眼看不出哪根是哪根）。 */
		const INPAINT_FORM_LABEL_STYLE = { color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap" };
		const INPAINT_FORM_LAYER_STYLE = { position: "absolute", left: "0", top: "0", width: "100%", height: "100%", pointerEvents: "none" };
		const INPAINT_FORM_VIEW_BTN_ROW_STYLE = { position: "absolute", right: "6px", bottom: "6px", display: "flex", gap: "4px", alignItems: "center" };
		const INPAINT_FORM_VIEW_BTN_STYLE = {
			width: "26px",
			height: "24px",
			lineHeight: "1",
			border: "1px solid var(--dsw-alias-border-l2)",
			borderRadius: "6px",
			background: "var(--dsw-alias-bg-layer-2)",
			color: "var(--dsw-alias-label-primary)",
			cursor: "pointer",
			padding: "0",
		};
		/* 0.9.7 ⑦：撤销那枚图案按钮（与视口里的视图按钮同一族尺寸，不带文字）。声明在 VIEW_BTN_STYLE 之后：
		   这一片都是普通 const，先引用会踩 TDZ（切片求值当场炸）。 */
		const INPAINT_FORM_GLYPH_BTN_STYLE = { ...INPAINT_FORM_VIEW_BTN_STYLE, width: "30px", height: "26px" };
		const INPAINT_FORM_GALLERY_ROW_STYLE = { display: "flex", gap: "6px", flexWrap: "wrap" };
		const INPAINT_FORM_THUMB_STYLE = { width: "84px", height: "84px", objectFit: "cover", borderRadius: "6px", border: "1px solid var(--dsw-alias-border-l1)" };
		/* 0.9.7 ⑥：画廊里那一格蒙版预览。蒙版是黑底白笔，缩略图上大片黑很容易和「取不到」混起来 ⇒
		   给它一层棋盘底（contain 不裁像素）+ 一行尺寸读数，用户一眼确认自己编辑的那张真提交出去了。 */
		const INPAINT_FORM_MASK_TILE_STYLE = { display: "flex", flexDirection: "column", gap: "2px", alignItems: "center" };
		const INPAINT_FORM_MASK_THUMB_STYLE = { ...INPAINT_FORM_THUMB_STYLE, objectFit: "contain", background: "repeating-conic-gradient(#c8c8c8 0% 25%, #f2f2f2 0% 50%) 50% / 12px 12px" };
		const INPAINT_FORM_MASK_CAPTION_STYLE = { color: "var(--dsw-alias-label-secondary)", fontSize: "11px", whiteSpace: "nowrap" };
		const INPAINT_FORM_GALLERY_BROKEN_STYLE = { color: "var(--dsw-alias-state-error-primary)", fontSize: "11px", whiteSpace: "nowrap" };
		/* 0.9.7 反馈轮 ②：蒙版格「取不到」时不再打一行红字（用户点名不想知道这类内部故障提示）。
		   这一格改成一块和缩略图同尺寸的虚线空位：尺寸不跳、位置还在（data-inpaint-mask-broken 仍是
		   状态标记，夹具与排查都靠它），下面那行「蒙版 W×H」的 caption 照旧 —— 用户看得见蒙版尺寸，
		   只是看不到「取不到蒙版」那句话。产物格那句「取不到这张」【保留】：那是用户要点的图，不报
		   出来他会以为图本来就没有。 */
		const INPAINT_FORM_MASK_BROKEN_STYLE = { width: "84px", height: "84px", borderRadius: "6px", border: "1px dashed var(--dsw-alias-border-l1)", background: "repeating-conic-gradient(#c8c8c8 0% 25%, #f2f2f2 0% 50%) 50% / 12px 12px" };
		/* 0.9.7 ⑫：只读回显本次提交给 ComfyUI 的 prompt（唯一真值 = 那条工具调用带进来的 promptArg）。 */
		const INPAINT_FORM_PROMPT_ROW_STYLE = { display: "flex", gap: "6px", alignItems: "baseline", flexWrap: "wrap" };
		const INPAINT_FORM_PROMPT_TEXT_STYLE = { color: "var(--dsw-alias-label-primary)", whiteSpace: "pre-wrap", wordBreak: "break-word", fontStyle: "italic" };
		/* 0.9.11 R1（用户 2026-12-24 验收①：按下「精确描述」看不出当前蒙版编辑区的提示词预览到底变没变）：
		   这一发的反馈不能只剩卡上那一行灰字。四种状态各有各的长相（正在跑 / 改成了 / 模型没改成 / 失败），
		   改写的旧句也留在旁边划出来对照。颜色全部沿用卡上已有的令牌，不新造配色，也不加引导长句。 */
		const INPAINT_FORM_FEEDBACK_PROGRESS_STYLE = { ...INPAINT_FORM_NOTE_STYLE, color: "var(--dsw-alias-brand-primary)", fontWeight: 600 };
		const INPAINT_FORM_FEEDBACK_OK_STYLE = { ...INPAINT_FORM_NOTE_STYLE, color: "var(--dsw-alias-label-primary)" };
		const INPAINT_FORM_FEEDBACK_WARN_STYLE = { ...INPAINT_FORM_NOTE_STYLE, color: "var(--dsw-alias-brand-primary)" };
		const INPAINT_FORM_FEEDBACK_ERROR_STYLE = { ...INPAINT_FORM_NOTE_STYLE, color: "var(--dsw-alias-state-error-primary)", fontWeight: 600 };
		const INPAINT_FORM_PROMPT_CHIP_STYLE = { border: "1px solid var(--dsw-alias-brand-primary)", borderRadius: "6px", padding: "0 6px", fontSize: "11px", color: "var(--dsw-alias-brand-primary)", whiteSpace: "nowrap" };
		const INPAINT_FORM_PROMPT_BEFORE_STYLE = { ...INPAINT_FORM_PROMPT_TEXT_STYLE, color: "var(--dsw-alias-label-secondary)", textDecoration: "line-through" };
		/* 网格画布底：与扩图预览表同一份斜纹 + 双档网格（细 20px / 粗 100px），蒙版画布透明叠在上面，
		   所以画出来的网格就是「空白处」的视觉信号，用户一眼能看出「这块不是原图」。 */
		const INPAINT_FORM_CANVAS_BG = "rgb(52,52,52)";
		const INPAINT_FORM_GRID_PX = 20;
		const inpaintGridBackgroundOf = (finePx, coarsePx, lineColor) => {
			const fine = finePx || INPAINT_FORM_GRID_PX;
			const coarse = coarsePx || INPAINT_FORM_GRID_PX * 5;
			const line = (size) =>
				`linear-gradient(to right, ${lineColor} 1px, transparent 1px), linear-gradient(to bottom, ${lineColor} 1px, transparent 1px)`;
			return `${line(fine)}, ${line(coarse)}`;
		};
		const INPAINT_FORM_GRID_IMAGE = inpaintGridBackgroundOf(INPAINT_FORM_GRID_PX, INPAINT_FORM_GRID_PX * 5, "rgba(255,255,255,0.07)");

		const inpaintCardStorageOf = () => {
			try {
				return window.localStorage ?? null;
			} catch {
				return null;
			}
		};
		const inpaintCanvasOf = (width, height) => {
			const canvas = window.document.createElement("canvas");
			canvas.width = Math.max(1, Math.round(width));
			canvas.height = Math.max(1, Math.round(height));
			return canvas;
		};
		const inpaintContextOf = (canvas) => {
			try {
				return canvas && typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
			} catch {
				return null;
			}
		};
		const inpaintColorCssOf = (colorKey) => {
			const hit = INPAINT_FORM_COLORS.find((c) => c.key === colorKey);
			return hit ? hit.css : INPAINT_FORM_COLORS[0].css;
		};
		/* 笔迹画进 master（原图像素尺寸，黑色 + alpha 存覆盖度）。feather 用 shadowBlur 近似软边，
		   导出口径取 alpha 的中点（INPAINT_MASK_ALPHA_CUT），于是羽化就是「把选区边界软化一圈」。 */
		const inpaintPaintStroke = (ctx, stroke, size) => {
			if (!ctx || !stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) return;
			const r = stroke.radius;
			ctx.save();
			ctx.globalCompositeOperation = stroke.tool === "eraser" ? "destination-out" : "source-over";
			ctx.fillStyle = "#000";
			ctx.lineCap = "round";
			ctx.lineJoin = "round";
			if (stroke.feather > 0) {
				ctx.shadowBlur = stroke.feather;
				ctx.shadowColor = "#000";
			}
			for (const point of stroke.points) {
				if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
				if (size && (point.x < -r * 4 || point.y < -r * 4 || point.x > size.width + r * 4 || point.y > size.height + r * 4)) continue;
				ctx.beginPath();
				ctx.arc(point.x, point.y, r, 0, Math.PI * 2);
				ctx.fill();
			}
			ctx.restore();
		};
		/* 0.9.7 ⑨：回捡层贴进 master 之前先对尺寸（纯函数，夹具钉）。true = 与原图逐像素一致；
		   false = 不一致（这一层不能用）；null = 这一层自己量不出宽高（交给下面的绘制闸去判）。 */
		const inpaintLayerFitsOf = (layer, size) => {
			if (!layer || !size) return null;
			const w = Number(layer.width);
			const h = Number(layer.height);
			if (!Number.isFinite(w) || !Number.isFinite(h) || !(w > 0) || !(h > 0)) return null;
			return w === Number(size.width) && h === Number(size.height);
		};
		/* 尺寸不一致这一层没法用：话术跟服务端 maskSizeAudit 同一族（「插件不替你缩放」），不另编第二套口径，
		   免得卡片与回执两处数字对不上（⑪ 的保留名单也认这句）。 */
		const inpaintLayerSizeNoteOf = (layer, size) =>
			`历史蒙版是 ${Number(layer && layer.width) || "?"}×${Number(layer && layer.height) || "?"}、原图是 ${size ? size.width : "?"}×${size ? size.height : "?"}，插件不替你缩放：这一层没有铺进画布（免得看着一套、提交另一套）。`;
		/* 回捡层（盘上那张黑白 PNG）贴进 master 之前先摊成覆盖度：黑底 + alpha（R>=128 → alpha 255）。
		   直接 drawImage 会把整张【不透明】黑白图盖满 master ⇒ 全图都算「要重绘」，这是必须避开的一步，
		   所以这里过一遍 inpaintCoveragePixelsOf（与提交口径 inpaintBinaryPixelsOf 互逆，夹具各钉一条）。 */
		/* 0.9.11 复测 [1]（队长裁定 D1）：「精确描述」把蒙版复制到新编辑区之后，卡片要【就地】把这一份接成
		   唯一图层，不再走「清空笔迹 + bump boardTick 等 board GET → mask GET → 解码」那条回捡链 —— 链在飞的
		   几百毫秒里 master 是空白的，同时 ready 里 board.loading 那一项把「提交修改」禁成灰钮，用户按下去
		   一个请求都不发（复测反馈 [1] 的「按提交没反应」）。这里把落盘回执 + 本地导出 + 原图尺寸合成那一层
		   的描述：宽高读不出、或与原图尺寸不一致 ⇒ 返回 null（这种层 inpaintPaintLayerImage 会跳过 = 画布还是
		   空的），调用方据此退回旧那条回捡链并把话说清楚，绝不出现「清掉了又铺不回」。 */
		const inpaintSeedLayerOf = (savedData, exported, size) => {
			const data = savedData && typeof savedData === "object" ? savedData : null;
			const serverUrl = data && typeof data.url === "string" ? data.url : "";
			const localUrl = exported && typeof exported.dataUrl === "string" ? exported.dataUrl : "";
			const layerUrl = serverUrl !== "" ? serverUrl : localUrl;
			if (layerUrl === "") return null;
			const wantW = Math.round(Number(size && size.width) || 0);
			const wantH = Math.round(Number(size && size.height) || 0);
			const width = Math.round(Number(data && data.width) || 0);
			const height = Math.round(Number(data && data.height) || 0);
			/* 走本地 dataUrl 那一支时，那份导出就是刚才按 size 画出来的 ⇒ 它的宽高天生等于 size；
			   回执少这两个数不必把整条快路废掉。服务端那条取图票不一样：它指的是【盘上那张】，
			   回执读不出宽高就没人能证明它跟原图同尺寸 —— 那种宁可不铺（铺一层尺寸对不上的层，
			   inpaintPaintLayerImage 会跳过它，画布还是空的，等于白折腾一趟）。 */
			const ownExport = serverUrl === "" && localUrl !== "";
			if (ownExport && width === 0 && height === 0 && wantW > 0 && wantH > 0) {
				return { url: layerUrl, width: wantW, height: wantH, sizeMatch: true };
			}
			if (!(width > 0) || !(height > 0) || !(wantW > 0) || !(wantH > 0)) return null;
			if (width !== wantW || height !== wantH) return null;
			return { url: layerUrl, width, height, sizeMatch: true };
		};
		const inpaintPaintLayerImage = (ctx, img, size) => {
			if (!ctx || !img || !size) return false;
			/* 0.9.7 ⑨：老写法 lctx.drawImage(img, 0, 0, size.width, size.height) 把历史蒙版【静默拉伸】到当前
			   原图尺寸 —— 尺寸不一致时用户看到的是「按原图比例摊开的一份蒙版」，提交出去的却是另一套像素，
			   整张错位。现在：量得出尺寸且不一致 ⇒ 这一层不铺（返回 false，调用方负责把 audit 话术端出来）；
			   一致才画，并且只按它自己的尺寸画（drawImage 三参，绝不拿 size 去拉伸）。 */
			const iw = Number(img.width);
			const ih = Number(img.height);
			if (Number.isFinite(iw) && Number.isFinite(ih) && iw > 0 && ih > 0 && (iw !== Number(size.width) || ih !== Number(size.height))) return false;
			const layer = inpaintCanvasOf(size.width, size.height);
			const lctx = inpaintContextOf(layer);
			if (!lctx) return false;
			try {
				lctx.drawImage(img, 0, 0);
				const src = lctx.getImageData(0, 0, size.width, size.height);
				const dst = lctx.createImageData(size.width, size.height);
				if (inpaintCoveragePixelsOf(src, dst) !== true) return false;
				lctx.clearRect(0, 0, size.width, size.height);
				lctx.putImageData(dst, 0, 0);
				ctx.drawImage(layer, 0, 0);
				return true;
			} catch {
				// 取不到像素（跨源被挡 / 票过期）就跳过这一层，不炸编辑器
				return false;
			}
		};
		/* master = 回捡层（盘上那张黑白蒙版，按原图像素铺满）→ 再重放本地笔迹。
		   顺序写死：先层后笔，于是「刷新后捡回服务端蒙版 + 继续画」与刷新前看到的是同一份。 */
		const inpaintRebuildMaster = (master, size, layers, strokes, layerImages) => {
			const ctx = inpaintContextOf(master);
			if (!ctx || !size) return [];
			const skipped = [];
			ctx.save();
			ctx.globalCompositeOperation = "source-over";
			ctx.clearRect(0, 0, size.width, size.height);
			for (const layer of layers || []) {
				const img = layerImages && layerImages.get ? layerImages.get(layer.url) : null;
				if (!img) continue;
				if (inpaintPaintLayerImage(ctx, img, size) !== true) skipped.push(layer);
			}
			ctx.restore();
			for (const stroke of strokes || []) inpaintPaintStroke(ctx, stroke, size);
			/* 0.9.7 ⑨：把「哪几层因为尺寸对不上没铺上」交回调用方去说（调用方不接也不炸）。 */
			return skipped;
		};
		/* 把 master（黑 + alpha）染成当前颜色：source-in 只染已有覆盖度，不动 alpha ⇒ 换颜色不重画笔迹。 */
		const inpaintColorize = (master, colorKey) => {
			const out = inpaintCanvasOf(master.width, master.height);
			const ctx = inpaintContextOf(out);
			if (!ctx) return out;
			ctx.drawImage(master, 0, 0);
			ctx.globalCompositeOperation = "source-in";
			ctx.fillStyle = inpaintColorCssOf(colorKey);
			ctx.fillRect(0, 0, out.width, out.height);
			ctx.globalCompositeOperation = "source-over";
			return out;
		};
		/* 提交前的导出：逐像素二值化（白 = 要重绘），不带 alpha。 */
		const inpaintExportMaskOf = (master, size) => {
			const out = inpaintCanvasOf(size.width, size.height);
			const ctx = inpaintContextOf(out);
			const srcCtx = inpaintContextOf(master);
			if (!ctx || !srcCtx) return { canvas: out, dataUrl: "", ink: false };
			let src = null;
			let dst = null;
			try {
				src = srcCtx.getImageData(0, 0, size.width, size.height);
				dst = ctx.createImageData(size.width, size.height);
			} catch {
				return { canvas: out, dataUrl: "", ink: false };
			}
			if (inpaintBinaryPixelsOf(src, dst) !== true) return { canvas: out, dataUrl: "", ink: false };
			try {
				ctx.putImageData(dst, 0, 0);
			} catch {
				return { canvas: out, dataUrl: "", ink: false };
			}
			const ink = inpaintPixelsHaveInkOf(src);
			let dataUrl = "";
			try {
				dataUrl = typeof out.toDataURL === "function" ? out.toDataURL("image/png") : "";
			} catch {
				dataUrl = "";
			}
			return { canvas: out, dataUrl, ink };
		};

		/* 0.9.10 需求③④（R4）：按【原图坐标】裁出蒙版那一小块。三步：master 的 alpha 找外接矩形 →
		   四边外扩 20 并夹回原图 → 从【原图】上 drawImage 那块。为什么从原图裁、不从蒙版裁：模型要看的
		   是那块【画面】长什么样（蒙版只有黑白，看不出「要去掉的是哪样东西」）。
		   返回 { error, bbox, rect, dataUrl }：error="empty"（没笔迹）/ "pixels"（画布或 drawImage 取不到）。 */
		const inpaintRefineCropOf = (master, sourceImage, size, padPx = INPAINT_REFINE_PAD_PX) => {
			const none = { error: "pixels", bbox: null, rect: null, dataUrl: "" };
			if (!master || !size || Number(size.width) <= 0 || Number(size.height) <= 0) return none;
			const masterCtx = inpaintContextOf(master);
			if (!masterCtx) return none;
			let src = null;
			try {
				src = masterCtx.getImageData(0, 0, size.width, size.height);
			} catch {
				return none;
			}
			const bbox = inpaintMaskBBoxOf(src && src.data ? src.data : src, size.width, size.height);
			if (bbox === null) return { error: "empty", bbox: null, rect: null, dataUrl: "" };
			const rect = inpaintRefineRectOf(bbox, size, padPx);
			if (rect === null) return { error: "empty", bbox, rect: null, dataUrl: "" };
			const out = inpaintCanvasOf(rect.width, rect.height);
			const ctx = inpaintContextOf(out);
			if (!ctx) return { error: "pixels", bbox, rect, dataUrl: "" };
			try {
				ctx.drawImage(sourceImage, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
			} catch {
				return { error: "pixels", bbox, rect, dataUrl: "" };
			}
			let dataUrl = "";
			try {
				dataUrl = typeof out.toDataURL === "function" ? out.toDataURL("image/png") : "";
			} catch {
				dataUrl = "";
			}
			return { error: null, bbox, rect, dataUrl };
		};

		/* ---- 图标（SVG，全部不带文字）---- */
		const ComfyInpaintToolGlyph = (tool) =>
			h(
				"svg",
				{ viewBox: "0 0 20 20", width: "16", height: "16", fill: "none", stroke: "currentColor", strokeWidth: "1.6", "aria-hidden": "true" },
				tool === "eraser"
					? h(
							"path",
							{
								d: "M4 14.5 L9.5 9 L14.5 14 L11 17 H6 Z M9.5 9 L13.5 5 L17 8.5 L14.5 11",
								strokeLinecap: "round",
								strokeLinejoin: "round",
							},
						)
					: h(
							"path",
							{
								d: "M4 16 C6 16 6.5 14.5 8 13 L13.5 7.5 C14.6 6.4 16 6.9 16.6 7.5 C17.2 8.1 17.6 9.4 16.5 10.5 L11 16 C10 17 8.5 17.4 7 17 Z M12.5 6.5 L15 9",
								strokeLinecap: "round",
								strokeLinejoin: "round",
							},
						),
			);
				const ComfyInpaintViewGlyph = (kind) =>
					h(
						"svg",
						{ viewBox: "0 0 20 20", width: "14", height: "14", fill: "none", stroke: "currentColor", strokeWidth: "1.6", "aria-hidden": "true" },
						kind === "retry"
							? h("path", { d: "M16 10 A6 6 0 1 1 10.5 4.2 M13.5 2.6 L10.8 4.3 L13.2 6.6", strokeLinecap: "round", strokeLinejoin: "round" })
							: kind === "reset"
							? h("path", { d: "M4 8 V4 H8 M16 8 V4 H12 M4 12 V16 H8 M16 12 V16 H12", strokeLinecap: "round", strokeLinejoin: "round" })
							: h("path", { d: kind === "in" ? "M4 10 H16 M10 4 V16" : "M4 10 H16", strokeLinecap: "round" }),
					);
		/* 0.9.7 ⑦：撤销图案（逆时针回勾）。用户只要「撤销」这一枚按钮，重做仍走 Ctrl+Y —— 不摆第二枚按钮。 */
		const ComfyInpaintUndoGlyph = () =>
			h(
				"svg",
				{ viewBox: "0 0 20 20", width: "16", height: "16", fill: "none", stroke: "currentColor", strokeWidth: "1.6", "aria-hidden": "true" },
				h("path", { d: "M4.5 9.5 H13 A4 4 0 0 1 13 17.5 H8.5 M7.2 6.2 L4.2 9.5 L7.2 12.6", strokeLinecap: "round", strokeLinejoin: "round" }),
			);

		function ComfyInpaintFormCardSafe(props) {
			return h(ComfyInpaintFormBoundary, null, h(ComfyInpaintFormCard, props));
		}

		class ComfyInpaintFormBoundary extends ComfyBoundaryBase {
			constructor(props) {
				super(props);
				this.state = { error: null };
			}
			static getDerivedStateFromError(error) {
				return { error: error || new Error("inpaint form render failed") };
			}
			componentDidCatch(error) {
				try {
					window.__dshComfyInpaintCardError = error;
				} catch {
					// 诊断写入失败不影响聊天
				}
			}
			render() {
				const error = this.state ? this.state.error : null;
				if (!error) return this.props.children;
				return h(
					"div",
					{ style: { ...INPAINT_FORM_CARD_STYLE, borderColor: "var(--dsw-alias-state-error-primary)" } },
					h("div", { style: { fontWeight: 600, color: "var(--dsw-alias-state-error-primary)" } }, "局部重绘编辑器渲染失败（已隔离，不影响对话）"),
					h("div", null, String((error && error.message) || error)),
					h("div", { style: { opacity: 0.7 } }, "完整堆栈见 Console：__dshComfyInpaintCardError"),
				);
			}
		}

		/* A2 渲染器：node.data = { turn, anchorSeq, calls:[{callId,argsRaw}] }，每个 call 一张独立编辑器。 */
		function ComfyInpaintFormNode(props) {
			const node = props && props.node ? props.node : null;
			const value = node && node.data ? node.data : null;
			const calls = value && Array.isArray(value.calls) ? value.calls : [];
			const sessionId = props && typeof props.sessionId === "string" ? props.sessionId : "";
			const cwd = props && typeof props.cwd === "string" ? props.cwd : "";
			if (calls.length === 0) return null;
			return h(
				"div",
				{ "data-comfyui-inpaint-form": value.turn, style: { display: "flex", flexDirection: "column", gap: "10px", maxWidth: "min(760px, 100%)", boxSizing: "border-box" } },
				calls.map((call, index) =>
					h(ComfyInpaintFormCardSafe, {
						key: call.callId || `inpaint-form-${index}`,
						phase: "result",
						callId: call.callId || "",
						block: { kind: "tool-result", call: { name: INPAINT_FORM_TOOL_NAME, argsRaw: call.argsRaw }, content: [] },
						sessionId,
						cwd,
					}),
				),
			);
		}

		function ComfyInpaintFormCard(props) {
			const { useCallback, useEffect, useMemo, useRef, useState } = React;
			const args = useMemo(() => inpaintToolArgsOf(props && props.block), [props && props.block]);
			const blockCall = props && props.block && props.block.call ? props.block.call : null;
			const argCallId = blockCall && typeof blockCall.id === "string" ? blockCall.id : "";
			const callId = props && typeof props.callId === "string" && props.callId !== "" ? props.callId : argCallId;
			const sessionId = props && typeof props.sessionId === "string" ? props.sessionId : "";
			const cwd = props && typeof props.cwd === "string" ? props.cwd : "";
			const image = inpaintTextArgOf(args, "image");
			const workflowArg = inpaintTextArgOf(args, "workflow");
			const argsMask = inpaintTextArgOf(args, "mask");
			const promptArg = inpaintTextArgOf(args, "prompt");
			const negativeArg = inpaintTextArgOf(args, "negative");
			const refs = useMemo(() => inpaintRefSlotsOf(args), [args]);
			const optional = useMemo(() => inpaintRunOptionalDraftOf(args), [args]);
			const refCount = inpaintRefSlotKeysOf(refs).length;
			const cardKey = inpaintCardPrefKeyOf(sessionId, callId);

			/* 快照只读一次（刷新 / 跨会话恢复的入口）。读不到 = null ⇒ 下面全部退回默认值，
			   默认值就是用户规格写死的那几个：红、画笔、半径 24、羽化 0、蒙版不透明度 100%、预览 80%。 */
			const restoredRef = useRef(null);
			if (restoredRef.current === null) {
				const snapshot = inpaintCardPrefsReadOf(inpaintCardStorageOf(), cardKey);
				restoredRef.current = { snapshot, applied: inpaintSnapshotApplyOf(snapshot) };
			}
			const applied = restoredRef.current.applied;

			const [tool, setTool] = useState(applied.tool);
			const [color, setColor] = useState(applied.color);
			const [radius, setRadius] = useState(applied.radius);
			const [feather, setFeather] = useState(applied.feather);
			const [maskOpacity, setMaskOpacity] = useState(applied.maskOpacity);
			const [previewOpacity, setPreviewOpacity] = useState(applied.previewOpacity);
			const [view, setView] = useState(applied.view);
			const [board, setBoard] = useState({ loading: Boolean(image), error: "", payload: null });
			const [boardTick, setBoardTick] = useState(0);
			const [size, setSize] = useState(null);
			const [sourceSrc, setSourceSrc] = useState("");
			const [sourceReady, setSourceReady] = useState(false);
			const [note, setNote] = useState(applied.note);
			const [files, setFiles] = useState(applied.files);
			const [busy, setBusy] = useState(false);
			/* 0.9.10 需求③④（R4）：refining = 「精确描述」正在跑 ⇒ 那一枚按钮据此禁用，连点不会重复花一次
			   真模型调用（验收①）；refinedPrompt = 改写后的那句，空串 = 用户没按过、按了但失败、或模型把原句
			   原样交回 ⇒ 提交与回显照旧用那条工具调用带的原句（验收④：失败不动提示词）。refineSeqRef 只用来
			   丢弃「卡片已经重开之后才回来」的那一发回执。
			   0.9.11 R1（队长裁定 D1）改口：refinedPrompt 【进本卡快照】—— 刷新 / 折叠回来仍是改写后那句，
			   回显那行也照旧标「已改写」。新的一次调用 = 新 cardKey ⇒ 天然是空的；按下「清空蒙版」时也一并清掉。 */
			const [refining, setRefining] = useState(false);
			const [refinedPrompt, setRefinedPrompt] = useState(applied.refinedPrompt);
			const refineSeqRef = useRef(0);
			/* 0.9.11 R1：这一发的四态回执（正在跑 / 改成了 / 模型没改成 / 失败）单独一行、单独一种颜色，
			   不跟卡上那行灰字 note 挤在一起；位置固定在提示词回显【下面】、提交行【上面】——
			   视线从改完的句子扫到按钮正好路过它，跑与不跑都不跳版。 */
			const [refineFeedback, setRefineFeedback] = useState(null);
			/* 回显与提交读同一枚真值 ⇒ 不会出现「看到的是 A、提交出去的是 B」。 */
			const effectivePrompt = refinedPrompt !== "" ? refinedPrompt : promptArg;
			const [maskSavedAt, setMaskSavedAt] = useState(0);
			/* 0.9.7 ⑤：画廊某一格取不到图时（票过期 / 文件被移走）就地标 broken，别让整排缩略图一起没。 */
			const [galleryBroken, setGalleryBroken] = useState({});
			/* 0.9.7 ⑥：内联画廊里那一格蒙版预览。真值只有两个来源：这次 submit 的落盘回执，
			   以及刷新后回捡到的那份历史蒙版 / 快照里的 maskPath。不为此新发请求。 */
			const [maskTile, setMaskTile] = useState(inpaintMaskTileSeedOf(applied));
			const [frame, setFrame] = useState({ width: 0, height: INPAINT_FORM_VIEWPORT_H });
			/* masterBuild：只在【尺寸变了】或【回捡层增减】时整张重建 master；笔迹走增量上画（下面
			   beginStroke / extendStroke 直接画），displayTick 只负责让绘制 effect 重画一次视口。
			   不这么分的话，每一次 pointermove 都要重放全部历史笔 —— 大原图会卡。 */
			const [masterBuild, setMasterBuild] = useState(0);
			const [displayTick, setDisplayTick] = useState(0);

			const viewportRef = useRef(null);
			const sourceImageRef = useRef(null);
			const maskCanvasRef = useRef(null);
			const masterRef = useRef(null);
			const tintRef = useRef(null);
			const layerImagesRef = useRef(new Map());
			const strokesRef = useRef(applied.strokes);
			const layersRef = useRef(applied.layers);
			const redoRef = useRef([]);
			/* 0.9.7 反馈轮 ④：这一份只给撤销读数用，别把它当撤销栈的副本 ——
			   X = 【连续】撤销了几步（撤销 +1、重做 −1、新笔或清空归零），historyRef 的语义一个字没动。
			   Y = 现在栈深 + X（也就是「本来能撤的总步数」，封顶 INPAINT_FORM_HISTORY_CAP）。
			   渲染点只有第一行末位那一枚「已撤销X/Y步」；X=0 时整枚不渲染。 */
			const undoneRef = useRef(0);
			const clearedRef = useRef(applied.cleared);
			const maskPathRef = useRef(applied.maskPath);
			const drawingRef = useRef(null);
			const panRef = useRef(null);
			const prefsTimerRef = useRef(0);
			const seqRef = useRef(0);
			/* 0.9.11 复测 [1]（队长裁定 D1 ③）：这张卡【至少成功读到过一次 board】的记号。ready 里那一枚
			   board.loading 只在首屏有意义；之后任何一次刷新/重试在飞时都不该再把「提交修改」禁掉几百毫秒。 */
			const boardSettledRef = useRef(false);
			/* 0.9.7 ⑦③⑧：撤销栈（内存里的，不落盘）+ 按下期锁定的光标形状 + 光标圈那一层 DOM。
			   historyTick 只为让「撤销按钮该不该灰着」跟着栈深走（ref 自己不会触发重渲染）。 */
			const historyRef = useRef([]);
			const cursorLockRef = useRef("");
			const brushRingRef = useRef(null);
			const [historyTick, setHistoryTick] = useState(0);

			/* ---- 快照落盘（防抖 + 提交前 flush）---- */
			const writePrefs = useCallback(
				(extra) => {
					if (cardKey === "") return;
					const snapshot = inpaintSnapshotOf({
						tool,
						color,
						radius,
						feather,
						maskOpacity,
						previewOpacity,
						view,
						cleared: clearedRef.current,
						layers: layersRef.current,
						strokes: strokesRef.current,
						maskPath: maskPathRef.current,
						files,
						note,
						refinedPrompt,
						...(extra && typeof extra === "object" ? extra : {}),
					});
					inpaintCardPrefsWriteOf(inpaintCardStorageOf(), cardKey, snapshot);
				},
				[cardKey, tool, color, radius, feather, maskOpacity, previewOpacity, view, files, note, refinedPrompt],
			);
			useEffect(() => {
				if (cardKey === "") return undefined;
				if (prefsTimerRef.current) window.clearTimeout(prefsTimerRef.current);
				prefsTimerRef.current = window.setTimeout(() => writePrefs(), 400);
				return () => {
					if (prefsTimerRef.current) window.clearTimeout(prefsTimerRef.current);
					prefsTimerRef.current = 0;
				};
			}, [cardKey, writePrefs]);
			/* 卸载前把最后一批改动落盘（防抖计时器不能等）：writePrefsRef 只为了在 []-deps 的
			   卸载 effect 里拿到最新的 writePrefs，不改变落盘条件。 */
			const writePrefsRef = useRef(writePrefs);
			writePrefsRef.current = writePrefs;
			/* 0.9.7 ⑦：每一步「改动之前」的内容四件套（笔 + 回捡层 + 清空标记 + 蒙版路径）进栈，撤销 = 弹出并
			   整份还原。于是「清空蒙版」也只是一步普通改动 ⇒ 撤得回来（0.9.6 的 undo 只摘最后一笔，清空当场
			   把 redoRef 也清了，清空之后就再也回不去）。栈深封顶 INPAINT_FORM_HISTORY_CAP，只占内存。 */
			const pushHistory = (label) => {
				historyRef.current = [
					...historyRef.current,
					{
						label: label === "clear" ? "clear" : "edit",
						strokes: strokesRef.current.map((s) => ({ ...s, points: Array.isArray(s.points) ? s.points.slice() : [] })),
						layers: layersRef.current.map((l) => ({ ...l })),
						cleared: clearedRef.current === true,
						maskPath: maskPathRef.current,
					},
				].slice(-INPAINT_FORM_HISTORY_CAP);
				setHistoryTick((n) => n + 1);
			};
			useEffect(
				() => () => {
					if (prefsTimerRef.current) {
						window.clearTimeout(prefsTimerRef.current);
						prefsTimerRef.current = 0;
					}
					writePrefsRef.current();
				},
				[],
			);

			/* ---- 打开时拉一次 board（原图尺寸 / 取图 url / 落点），并拉一次 mask（盘上那张）---- */
			useEffect(() => {
				if (image === "") {
					setBoard({ loading: false, error: "这次调用没带原图路径（image），编辑器无法按原图像素建蒙版", payload: null });
					return undefined;
				}
				let cancelled = false;
				setBoard({ loading: true, error: "", payload: null });
				const query = inpaintBoardQueryOf({ sessionId, cwd, workflow: workflowArg, image, mask: argsMask });
				window
					.fetch(`${INPAINT_FORM_BOARD_ROUTE}?${query}`, { cache: "no-store" })
					.then((response) => response.json().then((body) => ({ status: response && response.status, body })))
					.then(({ status, body }) => {
						if (cancelled) return;
						const okStatus = status === undefined || (status >= 200 && status < 300);
						if (!okStatus || !body || typeof body !== "object") {
							setBoard({ loading: false, error: inpaintFormErrorOf(status, body), payload: null });
							/* 0.9.11 复测 [1]（裁定 D1）：板读失败以前只塞进按钮的 hover title —— 一颗 disabled
							   的灰钮按下去什么都看不见。现在当场写进卡上那行 note。 */
							setNote(`这张卡的画板信息读不回来（HTTP ${status === undefined ? "?" : status}）：${inpaintFormErrorOf(status, body)}这一发读回来之前「提交修改」是禁用的，可以重开这张卡。`);
							return;
						}
						boardSettledRef.current = true;
						setBoard({ loading: false, error: "", payload: body });
						const landing = inpaintBoardLandingNoteOf(body);
						/* 0.9.7 ⑪：board 那份 notes 里三句技术说明（落点戳记 / alpha / 没点名 workflow）不在编辑表
						   下面念；会出事的那几句照旧念（落点缺失、尺寸不一致、strict、原图或蒙版读不回）。 */
						const notes = inpaintFormNoteKeepOf(inpaintBoardNotesOf(body));
						if (landing !== "") setNote(landing);
						else if (notes.length > 0) setNote(notes.join("；"));
						setSize(inpaintBoardSizeOf(body));
						setSourceSrc(inpaintBoardImageSrcOf(body));
					})
					.catch((error) => {
						if (cancelled) return;
						setBoard({ loading: false, error: `读不到这条工作流的局部重绘信息：${(error && error.message) || error}`, payload: null });
						setNote(`读不到这条工作流的局部重绘信息：${(error && error.message) || error}（这一发读回来之前「提交修改」是禁用的，可以重开这张卡）`);
					});
				return () => {
					cancelled = true;
				};
			}, [image, workflowArg, argsMask, sessionId, cwd, boardTick]);

			/* 原图取回来当底图（按原图像素，与蒙版一一对应）。 */
			useEffect(() => {
				if (sourceSrc === "") return undefined;
				let cancelled = false;
				setSourceReady(false);
				const img = new window.Image();
				img.onload = () => {
					if (cancelled) return;
					sourceImageRef.current = img;
					setSourceReady(true);
				};
				img.onerror = () => {
					if (cancelled) return;
					sourceImageRef.current = null;
					setSourceReady(false);
					setNote("原图取不回来（取图票过期或文件已移动），可以重开这张卡重试");
				};
				img.src = sourceSrc;
				return () => {
					cancelled = true;
				};
			}, [sourceSrc]);

			/* 把盘上那张蒙版取回来铺成回捡层（loadMaskLayer 必须先于下面的回捡 effect 声明）。 */
			const loadMaskLayer = useCallback((url) => {
				if (typeof url !== "string" || url === "") return;
				if (layerImagesRef.current.get(url)) {
					setMasterBuild((n) => n + 1);
					return;
				}
				const img = new window.Image();
				img.onload = () => {
					layerImagesRef.current.set(url, img);
					setMasterBuild((n) => n + 1);
				};
				img.onerror = () => {
					layersRef.current = layersRef.current.filter((layer) => layer.url !== url);
					setMasterBuild((n) => n + 1);
					/* 0.9.11 复测 [1]（裁定 D1）：这一层解图失败以前是【静默】丢层 ⇒ 画布空白，此后每次按提交
					   都只撞上「蒙版是空的」那道闸，用户看不出是这张历史蒙版的文件没了/坏了。 */
					setNote("那层历史蒙版的图取不回来（文件被移走或换了位置 / 损坏 / 取图票过期），插件没有把它铺进画布：画布现在是空的，请重新画一块再提交。");
				};
				img.src = url;
			}, []);

			/* 本地快照里没有笔迹、也没被清空过 ⇒ 从盘上那张蒙版回捡（这就是「持久化」的语义：
			   同一条目 + 同一张原图，重开卡片捡回上次画的）。 */
			useEffect(() => {
				if (image === "" || workflowArg === "") return undefined;
				if (strokesRef.current.length > 0 || layersRef.current.length > 0 || clearedRef.current === true) return undefined;
				let cancelled = false;
				const query = inpaintMaskQueryOf({ sessionId, cwd, workflow: workflowArg, image });
				window
					.fetch(`${INPAINT_FORM_MASK_ROUTE}?${query}`, { cache: "no-store" })
					.then((response) => response.json().then((body) => ({ status: response && response.status, body })))
					.then(({ status, body }) => {
						if (cancelled) return;
						const okStatus = status === undefined || (status >= 200 && status < 300);
						if (!okStatus || !body || typeof body !== "object") {
							/* 0.9.11 复测 [1]（裁定 D1）：这一支以前【一个字都不说】。注意库里【本来没有】这张的
							   蒙版是正常情形（回执 mask:null），那种仍然保持静默，不对新卡乱报警。 */
							setNote(`历史蒙版读不回来（HTTP ${status === undefined ? "?" : status}）：画布现在是空的，可以直接画一块，提交按你画的那份走。`);
							return;
						}
						const mask = inpaintServerMaskOf(body);
						if (mask === null) return;
						if (mask.url === "") {
							setNote(`盘上那张蒙版读得到路径（${mask.path}）但铸不出取图票，插件没有把它铺进画布：可以直接画一块，或在 ComfyUI 资产里确认这一张还在。`);
							return;
						}
						/* 0.9.7 ⑨：回捡之前先对尺寸（服务端 maskSizeAudit 那份三态审计 + 卡片自己量的原图宽高）。
						   不一致 ⇒ 这一层【不铺】：0.9.6 在这里只留 url/path，宽高与审计当场丢掉，随后
						   inpaintPaintLayerImage 按当前原图尺寸把那张历史蒙版拉伸铺上 ⇒ 画看到的是一套像素、
						   提交出去的是另一套。不一致时把服务端那句话端出来（没有就用同族那句），并留下路径
						   让用户至少知道盘上那张是谁的。 */
						if (inpaintLayerFitsOf(mask, size) === false) {
							const auditNotes = inpaintFormNoteKeepOf(inpaintBoardNotesOf(body));
							setNote(auditNotes.length > 0 ? auditNotes.join("；") : inpaintLayerSizeNoteOf(mask, size));
							return;
						}
						maskPathRef.current = mask.path || "";
						layersRef.current = [{ url: mask.url, width: mask.width, height: mask.height, sizeMatch: mask.sizeMatch }];
						setMaskTile({ url: mask.url, path: mask.path, width: mask.width, height: mask.height });
						loadMaskLayer(mask.url);
					})
					.catch(() => {
						/* 0.9.11 复测 [1]：取数这一发失败也要说出来（库里没有历史蒙版不会走到这一支）。 */
						setNote("历史蒙版这一发取数失败（网络中断）：画布是空的，可以直接画一块再提交。");
					});
				return () => {
					cancelled = true;
				};
			}, [image, workflowArg, sessionId, cwd, loadMaskLayer, size]);

			/* ---- 视口尺寸实测（宽度随卡片走，不在 JS 里硬编像素）---- */
			useEffect(() => {
				const el = viewportRef.current;
				if (!el) return undefined;
				const measure = () => {
					const width = Number(el.clientWidth) || Number(el.getBoundingClientRect().width) || 0;
					const height = Number(el.clientHeight) || INPAINT_FORM_VIEWPORT_H;
					setFrame((prev) => (Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1 ? prev : { width, height }));
				};
				measure();
				if (typeof window.ResizeObserver !== "function") return undefined;
				const observer = new window.ResizeObserver(measure);
				observer.observe(el);
				return () => {
					try {
						observer.disconnect();
					} catch {
						// 断不开就算了
					}
				};
			}, []);

			/* ---- master 画布：按原图像素尺寸建一份；只在尺寸或回捡层变化时整张重建（笔迹增量上画）---- */
			useEffect(() => {
				if (!size) {
					masterRef.current = null;
					tintRef.current = null;
					return;
				}
				const current = masterRef.current;
				if (!current || current.width !== size.width || current.height !== size.height) {
					masterRef.current = inpaintCanvasOf(size.width, size.height);
				}
				const skipped = inpaintRebuildMaster(masterRef.current, size, layersRef.current, strokesRef.current, layerImagesRef.current);
				tintRef.current = null;
				/* 0.9.7 ⑨：有回捡层因为尺寸对不上没铺上 ⇒ 当场把话说出来（不静默跳过，也不去拉伸它）。 */
				if (skipped.length > 0) setNote(inpaintLayerSizeNoteOf(skipped[0], size));
				setDisplayTick((n) => n + 1);
			}, [size, masterBuild]);

			/* ---- 绘制：网格底（CSS 背景）→ 原图 → 蒙版（染当前颜色）。
			   显示不透明度 = min(蒙版不透明度, 预览蒙版最大不透明度)：前者是「这一层画布压多实」，
			   后者是「叠在原图上的上限」，两者都只影响看，不参与提交（提交按逐像素黑白）。 ---- */
			useEffect(() => {
				const maskCanvas = maskCanvasRef.current;
				if (!maskCanvas) return;
				const ctx = inpaintContextOf(maskCanvas);
				if (!ctx) return;
				const width = Math.max(1, Math.round(frame.width) || maskCanvas.width || 1);
				const height = Math.max(1, Math.round(frame.height) || INPAINT_FORM_VIEWPORT_H);
				if (maskCanvas.width !== width || maskCanvas.height !== height) {
					maskCanvas.width = width;
					maskCanvas.height = height;
				}
				ctx.clearRect(0, 0, width, height);
				const geom = inpaintViewGeomOf(view, { width, height }, size || { width: 1, height: 1 });
				const sourceImage = sourceImageRef.current;
				if (sourceImage && size) {
					try {
						ctx.drawImage(sourceImage, geom.x, geom.y, geom.width, geom.height);
					} catch {
						// 原图取不到就不画底图，网格照常
					}
				}
				const master = masterRef.current;
				if (master && size) {
					if (!tintRef.current || tintRef.current.width !== master.width || tintRef.current.height !== master.height) {
						tintRef.current = inpaintColorize(master, color);
					}
					const layerOpacity = Math.max(INPAINT_FORM_OPACITY_MIN, Math.min(INPAINT_FORM_OPACITY_MAX, Number(maskOpacity) || INPAINT_FORM_MASK_OPACITY_DEFAULT));
					const previewCap = Math.max(INPAINT_FORM_OPACITY_MIN, Math.min(INPAINT_FORM_OPACITY_MAX, Number(previewOpacity) || INPAINT_FORM_PREVIEW_OPACITY_DEFAULT));
					ctx.save();
					ctx.globalAlpha = Math.min(layerOpacity, previewCap) / 100;
					try {
						ctx.drawImage(tintRef.current, geom.x, geom.y, geom.width, geom.height);
					} catch {
						// 染色层画不动就算了（下一笔会重建）
					}
					ctx.restore();
				}
			}, [frame, view, size, color, maskOpacity, previewOpacity, displayTick, sourceReady]);

			/* 颜色变了只重染色层（换色不改笔迹）。 */
			useEffect(() => {
				tintRef.current = null;
				setDisplayTick((n) => n + 1);
			}, [color]);

			/* ---- 交互 ---- */
			const pointOfEvent = (event) => {
				const el = viewportRef.current;
				if (!el || typeof el.getBoundingClientRect !== "function") return null;
				const rect = el.getBoundingClientRect();
				return { x: Number(event.clientX) - rect.left, y: Number(event.clientY) - rect.top };
			};
			const currentGeom = () => inpaintViewGeomOf(view, { width: frame.width, height: frame.height }, size || { width: 1, height: 1 });
			/* 0.9.7 ③：光标形状与光标圈的位置都命令式写 —— pointermove 每帧都走这条路，不该每下都触发一次
			   重渲染。假 DOM 的元素桩可能没有 style，所以全部判空（真浏览器里 style 恒在）。 */
			const setViewportCursor = (cursor) => {
				const el = viewportRef.current;
				if (el && el.style) el.style.cursor = cursor;
			};
			/* 光标圈只在【指针落在原图上】时显（空白网格上是手形，不画圈）；直径由 render 按 半径×倍率 给。 */
			const setBrushRing = (point, geom) => {
				const el = brushRingRef.current;
				if (!el || !el.style) return;
				if (!point || !geom || inpaintPointInGeomOf(point, geom) !== true) {
					el.style.visibility = "hidden";
					return;
				}
				el.style.left = `${Math.round(point.x)}px`;
				el.style.top = `${Math.round(point.y)}px`;
				el.style.visibility = "visible";
			};
			const flushPrefs = () => {
				if (prefsTimerRef.current) {
					window.clearTimeout(prefsTimerRef.current);
					prefsTimerRef.current = 0;
				}
				writePrefs();
			};
			const beginStroke = (event) => {
				/* 0.9.7 ⑧：视口里的控件子树（右下角那三枚视图按钮）不该落成一笔 —— 老写法按钮压在原图上，
				   点一下 = 在原图上涂一个点。挡在函数开头，不从 onClick 那边补（captain 裁的口径）。 */
				if (inpaintControlHostOf(event && event.target) !== null) return false;
				if (!size || !masterRef.current) return false;
				const point = pointOfEvent(event);
				const geom = currentGeom();
				const sourcePoint = inpaintSourcePointOf(point, geom);
				if (sourcePoint === null) return false;
				/* 0.9.7 ⑦：一笔落笔前先把「落笔之前」的状态压进撤销栈 —— 撤销就是把这一整笔去掉。
				   落在空白网格上（sourcePoint === null）的按下不占一步，栈里不会攒一堆空步子。 */
				pushHistory("edit");
				const stroke = inpaintStrokeOf(tool, { radius, feather }, [sourcePoint]);
				strokesRef.current = [...strokesRef.current, stroke];
				redoRef.current = [];
				// 0.9.7 反馈轮 ④：新的一步（一笔下去 / 一次清空）落地 ⇒ 连续撤销计数归零，第一行那枚「已撤销 X/Y 步」随之消失。
				undoneRef.current = 0;
				drawingRef.current = { index: strokesRef.current.length - 1, last: sourcePoint, geom };
				inpaintPaintStroke(inpaintContextOf(masterRef.current), stroke, size);
				tintRef.current = null;
				setDisplayTick((n) => n + 1);
				return true;
			};
			const extendStroke = (event) => {
				const active = drawingRef.current;
				if (!active) return false;
				const point = pointOfEvent(event);
				const sourcePoint = inpaintSourcePointOf(point, active.geom);
				if (sourcePoint === null) return true;
				const stroke = strokesRef.current[active.index];
				if (!stroke) return false;
				const step = inpaintStrokeGeomOf(stroke.radius, active.geom.zoom);
				const extra = inpaintStrokePointsOf(active.last, sourcePoint, step.diameter);
				if (extra.length === 0) return true;
				const merged = [...stroke.points, ...extra];
				strokesRef.current[active.index] = { ...stroke, points: merged.length > 20000 ? merged.slice(merged.length - 20000) : merged };
				inpaintPaintStroke(
					inpaintContextOf(masterRef.current),
					{ ...stroke, points: [{ x: active.last.x, y: active.last.y }, ...extra] },
					size,
				);
				active.last = sourcePoint;
				tintRef.current = null;
				setDisplayTick((n) => n + 1);
				return true;
			};
			const endStroke = () => {
				if (!drawingRef.current) return;
				drawingRef.current = null;
				if (strokesRef.current.length > INPAINT_CARD_STROKE_CAP) {
					// 笔数超过快照闸：把最旧的笔【烤进】master 已经做过了（master 一直在画），只是不再进快照
					strokesRef.current = strokesRef.current.slice(-INPAINT_CARD_STROKE_CAP);
				}
				flushPrefs();
			};
			const beginPan = (event) => {
				/* 0.9.7 ⑧：同上，控件子树也不进平移 —— 老写法这里 setPointerCapture 之后，pointerup 与随后
				   派生的 click 全被重定向到视口，按钮 onClick 一辈子不触发（+ / − / 重置点了没反应）。 */
				if (inpaintControlHostOf(event && event.target) !== null) return;
				const point = pointOfEvent(event);
				if (point === null) return;
				panRef.current = { pointerId: event.pointerId, startX: point.x, startY: point.y, panX: Number(view.panX) || 0, panY: Number(view.panY) || 0 };
				try {
					if (viewportRef.current && typeof viewportRef.current.setPointerCapture === "function" && event.pointerId !== undefined) {
						viewportRef.current.setPointerCapture(event.pointerId);
					}
				} catch {
					// 抓不住指针不影响平移
				}
			};
			const movePan = (event) => {
				const active = panRef.current;
				if (!active) return;
				const point = pointOfEvent(event);
				if (point === null) return;
				const zoom = inpaintZoomOf(view, { width: frame.width, height: frame.height }, size || { width: 1, height: 1 });
				const clamped = inpaintPanClampOf({ x: active.panX + (point.x - active.startX), y: active.panY + (point.y - active.startY) }, { width: frame.width, height: frame.height }, size || { width: 1, height: 1 }, zoom);
				setView({ zoom, panX: clamped.x, panY: clamped.y });
			};
			const endPan = () => {
				if (!panRef.current) return;
				panRef.current = null;
				flushPrefs();
			};
			const onPointerDown = (event) => {
				/* 0.9.7 ⑧：三处挡控件子树（beginStroke / beginPan / 这里），一处漏了都算没修。 */
				if (inpaintControlHostOf(event && event.target) !== null) return;
				/* 0.9.7 ③：按下那一刻把光标形状锁住（在原图上 = 反馈轮 ① 之后的 none，空白处 = grabbing 手形）：
				   整段拖拽期间跨原图与空白移动都不换形，抬手才解。 */
				const pressPoint = pointOfEvent(event);
				// 0.9.7 反馈轮 ①：原图侧那把「锁」从 "crosshair" 换成 "none"（圆圈在原图上照样跟着走），空白侧仍是 grabbing。
				cursorLockRef.current = inpaintCursorOf(inpaintPointInGeomOf(pressPoint, currentGeom()) === true, "") === "none" ? "none" : "grabbing";
				setViewportCursor(cursorLockRef.current);
				if (event && event.button === 2) {
					beginPan(event);
					return;
				}
				if (beginStroke(event)) return;
				beginPan(event);
			};
			const onPointerMove = (event) => {
				if (drawingRef.current) {
					extendStroke(event);
					/* 0.9.7 ③：正在落笔时光标圈跟着走（形状已经锁住，这里只管圈）。 */
					setBrushRing(pointOfEvent(event), drawingRef.current.geom);
					return;
				}
				if (panRef.current) {
					movePan(event);
					/* ③：平移期间形状锁在按下那一刻 —— 哪怕指针从空白拖进原图也不换成十字。 */
					setViewportCursor(inpaintCursorOf(null, cursorLockRef.current));
					return;
				}
				/* ③：没按下 = 悬停取样：原图上 → 十字 + 圈，空白网格上 → 手形（用户要的就是这个区别）。 */
				const point = pointOfEvent(event);
				const geom = currentGeom();
				const overSource = inpaintPointInGeomOf(point, geom) === true;
				setViewportCursor(inpaintCursorOf(overSource, cursorLockRef.current));
				setBrushRing(point, geom);
			};
			const onPointerUp = (event) => {
				/* 0.9.7 ③：抬手解锁光标，并按落点重新给一次形状（下一次移动会继续跟）。 */
				cursorLockRef.current = "";
				setViewportCursor(inpaintCursorOf(inpaintPointInGeomOf(pointOfEvent(event), currentGeom()) === true, ""));
				endStroke();
				try {
					if (viewportRef.current && typeof viewportRef.current.releasePointerCapture === "function" && event && event.pointerId !== undefined) {
						viewportRef.current.releasePointerCapture(event.pointerId);
					}
				} catch {
					// 释放失败无所谓
				}
				endPan();
			};
			/* 0.9.7 ③：指针离开视口 → 光标圈收掉（不然圈会留在边缘上骗人）。 */
			const onPointerLeave = (event) => {
				if (drawingRef.current || panRef.current) return;
				setBrushRing(null, null);
				setViewportCursor(inpaintCursorOf(false, ""));
			};
			/* 0.9.10 需求⑤（R5）：画布视口里的滚轮【只操作视图】，会话内容不跟着滚。
			   原先这条缩放挂在 React 的合成 wheel 属性上 —— 合成 wheel 在文档根上是 passive 注册的，
			   passive 监听里 preventDefault() 不生效（浏览器只让非 passive 监听挡默认滚动），
			   结果就是：视图缩了一格，整条会话也顺手往下滚了一屏。改成在视口元素上挂【原生】监听，
			   显式把 passive 关成 false 才有权 preventDefault；再 stopPropagation 挡住往宿主冒的那一层。
			   视口【外】的滚轮一个字节都不动，照常滚会话。
			   effect 不给 deps ⇒ 每次渲染先 remove 再 add：处理器因此永远闭包到当下的
			   view / frame / size（不会拿旧倍率去算新倍率），组件卸载时 cleanup 必定跑到（监听不残留）。
			   右键拖拽平移（beginPan / onContextMenu）一行没改，这里只搬滚轮这一条。 */
			const applyWheelZoom = (event) => {
				const direction = Number(event.deltaY) > 0 ? -1 : 1;
				const zoom = inpaintZoomStepOf(view, { width: frame.width, height: frame.height }, size || { width: 1, height: 1 }, direction);
				const clamped = inpaintPanClampOf({ x: Number(view.panX) || 0, y: Number(view.panY) || 0 }, { width: frame.width, height: frame.height }, size || { width: 1, height: 1 }, zoom);
				setView({ zoom, panX: clamped.x, panY: clamped.y });
				if (prefsTimerRef.current) window.clearTimeout(prefsTimerRef.current);
				prefsTimerRef.current = window.setTimeout(() => writePrefs(), 400);
			};
			const wheelLayoutEffect = React.useLayoutEffect || useEffect;
			wheelLayoutEffect(() => {
				const el = viewportRef.current;
				if (!el || typeof el.addEventListener !== "function") return undefined;
				const onViewportWheel = (event) => {
					if (typeof event.preventDefault === "function") event.preventDefault();
					if (typeof event.stopPropagation === "function") event.stopPropagation();
					applyWheelZoom(event);
				};
				el.addEventListener("wheel", onViewportWheel, { passive: false });
				return () => {
					if (typeof el.removeEventListener === "function") el.removeEventListener("wheel", onViewportWheel);
				};
			});
			const zoomBy = (direction) => {
				const zoom = inpaintZoomStepOf(view, { width: frame.width, height: frame.height }, size || { width: 1, height: 1 }, direction);
				const clamped = inpaintPanClampOf({ x: Number(view.panX) || 0, y: Number(view.panY) || 0 }, { width: frame.width, height: frame.height }, size || { width: 1, height: 1 }, zoom);
				setView({ zoom, panX: clamped.x, panY: clamped.y });
			};
			const resetView = () => {
				setView({ ...INPAINT_FORM_VIEW_RESET });
				flushPrefs();
			};
			const clearMask = () => {
				pushHistory("clear");
				strokesRef.current = [];
				layersRef.current = [];
				redoRef.current = [];
				// 0.9.7 反馈轮 ④：新的一步（一笔下去 / 一次清空）落地 ⇒ 连续撤销计数归零，第一行那枚「已撤销 X/Y 步」随之消失。
				undoneRef.current = 0;
				clearedRef.current = true;
				drawingRef.current = null;
				panRef.current = null;
				/* 清空 = 与盘上那张脱钩（只清引用，不写盘：写盘只在提交时发生），下一次提交会覆盖它。 */
				maskPathRef.current = "";
				if (masterRef.current && size) {
					const ctx = inpaintContextOf(masterRef.current);
					if (ctx) ctx.clearRect(0, 0, size.width, size.height);
				}
				tintRef.current = null;
				setMaskSavedAt(0);
				setNote("蒙版已清空（画布上没有笔迹）");
				/* 0.9.11 R1（裁定 D1 的「新图 / 清除时清空」）：蒙版都清了，那句按旧蒙版改写出来的提示词就没有
				   对应的块了 ⇒ 一并清掉：快照里那个键随之消失，回显回到那条工具调用的原句。 */
				setRefinedPrompt("");
				setRefineFeedback(null);
				setDisplayTick((n) => n + 1);
				writePrefs({ cleared: true, strokes: [], layers: [], maskPath: "", refinedPrompt: "" });
			};
			const undo = () => {
				/* 0.9.7 ⑦：撤销按【步】走 —— 一笔是一步，「清空蒙版」也是一步（连同那之前捡回的回捡层一起还原）。
				   栈空时点撤销：一个请求都不发、盘上一个字节都不写（撤销只在内存里走），只把话说明白。 */
				if (historyRef.current.length === 0) {
					setNote("没有可撤销的编辑（撤销栈是空的；撤销不往盘上写东西，也不动盘上那份蒙版）");
					return;
				}
				const step = historyRef.current[historyRef.current.length - 1];
				historyRef.current = historyRef.current.slice(0, -1);
				/* 重做没有按钮（captain 裁的），Ctrl+Y 仍可用：把撤销前那批笔原样放进 redoRef。 */
				redoRef.current = strokesRef.current.slice();
				strokesRef.current = step.strokes;
				layersRef.current = step.layers;
				clearedRef.current = step.cleared === true;
				maskPathRef.current = step.maskPath;
				drawingRef.current = null;
				if (masterRef.current && size) inpaintRebuildMaster(masterRef.current, size, layersRef.current, strokesRef.current, layerImagesRef.current);
				tintRef.current = null;
				setMaskSavedAt(0);
				/* 0.9.7 反馈轮 ④：撤销不再打一行长文案 —— 「已撤销一步（还能再撤 N 步；重做走 Ctrl+Y）」和
				   「已撤销「清空蒙版」：笔迹和捡回的蒙版都回来了」都不再出现（用户点名要简洁）。撤了几步由
				   第一行末位那枚「已撤销X/Y步」读数说；撤掉的是笔还是清空，画布上本来就看得见。
				   这里只把上一条遗留的提示清掉，免得上一句（比如「蒙版已清空」）挂着像是刚发生的事。
				   栈空那句「没有可撤销的编辑…」照旧保留（见 undo 开头那个 return）。 */
				undoneRef.current += 1;
				setNote("");
				setDisplayTick((n) => n + 1);
				setHistoryTick((n) => n + 1);
				flushPrefs();
			};
			const redo = () => {
				if (redoRef.current.length === 0) return;
				/* 0.9.7 ⑦：重做也记一步，undo → redo → undo 才不会撤到栈空却回不去。 */
				pushHistory("edit");
				// 0.9.7 反馈轮 ④：重做一步 = 少撤一步（撤销读数 X 往回走；走到 0 就不渲染了）。
				if (undoneRef.current > 0) undoneRef.current -= 1;
				const last = redoRef.current[redoRef.current.length - 1];
				redoRef.current = redoRef.current.slice(0, -1);
				strokesRef.current = [...strokesRef.current, last];
				clearedRef.current = false;
				if (masterRef.current && size) inpaintRebuildMaster(masterRef.current, size, layersRef.current, strokesRef.current, layerImagesRef.current);
				tintRef.current = null;
				setDisplayTick((n) => n + 1);
				flushPrefs();
			};
			const onKeyDown = (event) => {
				const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
				const modifier = event.ctrlKey === true || event.metaKey === true;
				if (!modifier || key === "") return;
				if (key === "z" && event.shiftKey !== true) {
					event.preventDefault();
					undo();
				} else if ((key === "y" && event.shiftKey !== true) || (key === "z" && event.shiftKey === true)) {
					event.preventDefault();
					redo();
				}
			};

			/* ---- 提交：先 POST /comfyui/inpaint/mask 落盘，拿到 path，再 POST /comfyui/inpaint/run。
			   蒙版绝不进 run 体（体上限 32 KiB）；run 体只带盘上路径。 ---- */
			/* 0.9.11 复测 [1]（队长裁定 D1 ③）：board.loading 只在【首屏那一次】参与闸门。首屏之后这张卡已经
			   拿到原图尺寸、画布也建起来了，board 刷新在飞时不再把「提交修改」禁掉几百毫秒（那几百毫秒里
			   按钮是灰的、点下去一个请求都不发，正是复测反馈 [1] 说的「按提交没反应」）。 */
			const boardSettled = board.loading === false || boardSettledRef.current === true;
			const ready = Boolean(size) && sourceReady === true && boardSettled && board.error === "" && busy === false;
			/* 禁用原因照实说：以前只有一个「原图信息读取中」，底图在解码、蒙版在播种都写成这一句。 */
			const submitBlockedTitle =
				board.error !== ""
					? board.error
					: sourceReady !== true
						? "原图还没取回来（底图正在解码，或取图票过期）"
						: Boolean(size)
							? "蒙版正在从库里重新播种（这一发读回来之前不能提交）"
							: "原图信息读取中";
			const submit = async () => {
				if (busy) {
					/* 0.9.11 复测 [1]：这一枚以前【一个字都不说】。busy 期间按钮写着「…」并且 disabled，
					   但用户看不出为什么点不动 —— 现在当场说一句。 */
					setNote("这一发已经在提交（蒙版落盘与 run 都在飞），插件不重复提交。");
					return;
				}
				/* 0.9.11 复测 [1]（队长裁定 D1 ②）：那行「还没有提交，要跑按「提交修改」」的强调回执，
				   从【任何】一条早退起就该撤掉。以前它排在 setBusy(true) 之后才清，于是前置条件挡住的时候，
				   卡上仍然挂着「要跑按「提交修改」」，用户照做又被挡 —— 看起来就是「按了没反应」。 */
				setRefineFeedback(null);
				/* 0.9.7 ⑬：这一发没有提示词就不提交，而且早退在导出与落盘【之前】⇒ 蒙版一次都没往盘上写、
				   run 一次都没 POST（真机要的是「插件不替用户造一句他没写过的话」）。
				   按钮不禁用（recon §4.1⑥：钉住 disabled 仍是 false），挡在 submit 最前，点了当场把原因写在表上。 */
				if (!inpaintPromptSubmittedOf(effectivePrompt)) {
					setNote("这条卡片没有提示词（那条工具调用里的 prompt 是空的），没有提交：插件不替你填一句，也不拿工作流图里挂着的字面默认词当你的指令。要跑这一发，请让模型带着 prompt 重新发起。");
					return;
				}
				if (!size || !masterRef.current) {
					setNote("原图信息还没读回来（尺寸未知），没有提交");
					return;
				}
				const exported = inpaintExportMaskOf(masterRef.current, size);
				if (exported.ink !== true || exported.dataUrl === "") {
					/* 0.9.11 复测 [1]：这一句以前只说「蒙版是空的」。刚按过「精确描述」的人看到的回执是
					   「蒙版也复制到了新的编辑区」，那句对他等于没说 ⇒ 指名「编辑区里现在没有可导出的画布内容」，
					   并给下一步（重新画 / 重开卡片让插件从本会话的库里捡回），仍然不代填库里那份。 */
					setNote("蒙版是空的（没有笔迹，也没有已播种的图层），没有提交：如果刚才那次「精确描述」说过「蒙版也复制到了新的编辑区」，那一份在盘上，但卡片这一格的画布是空的 —— 请重新画一块，或重开这张卡让插件从本会话的库里捡回；插件不拿库里那份替你补。");
					return;
				}
				/* 0.9.7 ⑨：提交前最后一道尺寸一致性闸（客户端侧的自证）：master 与导出画布都必须逐原图像素。
				   正常路径永远相等（master 就是按 /board 那份原图宽高建的）；不相等说明中间哪一层把尺寸弄歪了
				   ⇒ 不提交，两端数字都报出来（插件不替你缩放）。 */
				if (!exported.canvas || exported.canvas.width !== size.width || exported.canvas.height !== size.height) {
					setNote(
						`蒙版导出是 ${exported.canvas ? exported.canvas.width : "?"}×${exported.canvas ? exported.canvas.height : "?"}、原图是 ${size.width}×${size.height}，插件不替你缩放：没有提交（导出尺寸与原图不一致）`,
					);
					return;
				}
				setBusy(true);
				flushPrefs();
				/* 0.9.11 R1：那行回执写的是「还没有提交」，真提交出去了就不该继续挂在卡上。
				   0.9.11 复测 [1]：撤它的动作已经提到 submit 最前面（早退也要撤），这里不再重复。 */
				try {
					const maskBody = inpaintMaskSaveBodyOf({ sessionId, workflow: workflowArg, image }, exported.dataUrl);
					const maskSaved = await jsonPostStatus(INPAINT_FORM_MASK_ROUTE, maskBody);
					const maskPath = maskSaved && maskSaved.data && typeof maskSaved.data.path === "string" ? maskSaved.data.path : "";
					if (!maskSaved || maskSaved.ok !== true || maskPath === "") {
						setNote(`蒙版落盘失败（HTTP ${maskSaved ? maskSaved.status : "?"}）：${inpaintFormErrorOf(maskSaved ? maskSaved.status : 0, maskSaved ? maskSaved.data : null)}`);
						setBusy(false);
						return;
					}
					maskPathRef.current = maskPath;
					/* 0.9.7 ⑥：这一发的蒙版刚落盘，回执里带着 path/宽高和（能铸票时的）url ⇒ 画廊当场多一格。
					   0.9.7 ⑤：产物换了 ⇒ 上一轮的「取不到」标记跟着清掉，不然新产物会被旧标记压住。 */
					setMaskTile({
						url: maskSaved.data && typeof maskSaved.data.url === "string" ? maskSaved.data.url : "",
						path: maskPath,
						width: maskSaved.data && Number.isFinite(Number(maskSaved.data.width)) ? Number(maskSaved.data.width) : 0,
						height: maskSaved.data && Number.isFinite(Number(maskSaved.data.height)) ? Number(maskSaved.data.height) : 0,
					});
					setGalleryBroken({});
					seqRef.current += 1;
					const cardRun = inpaintCardRunOf(callId, seqRef.current, Date.now());
					const draft = {
						maskPath,
						prompt: effectivePrompt,
						negative: negativeArg,
						...optional,
					};
					const body = inpaintRunBodyOf({ sessionId, cwd, workflow: workflowArg, image }, draft, refs, cardRun);
					const run = await jsonPostStatus(INPAINT_FORM_RUN_ROUTE, body);
					const payload = run && run.data ? run.data : null;
					if (!run || run.ok !== true) {
						setNote(`提交失败（HTTP ${run ? run.status : "?"}）：${inpaintFormErrorOf(run ? run.status : 0, payload)}`);
						setBusy(false);
						return;
					}
					/* 0.9.7 真机验收补丁：run 回执的 files 是 lib/runtime.js 落盘后 push 进来的【路径字符串数组】
					   （lib/runtime.js 的 files.push(savedPath)），不是 { path } 行对象。0.9.7 初版按 file.path 取，
					   真实回执每项都取成空串 ⇒ nextFiles 恒为 []，画廊只剩蒙版那一格、产物一格都不出。
					   对象行仅在旧夹具里出现，这里两种形状都收；字符串形状才是服务端契约。 */
					const nextFiles =
						payload && Array.isArray(payload.files)
							? payload.files
									.map((file) => (typeof file === "string" ? file : file && typeof file.path === "string" ? file.path : ""))
									.filter((p) => p !== "")
							: [];
					setFiles(nextFiles);
					setMaskSavedAt(Date.now());
					/* 0.9.7 ⑪：提交回执里的三句技术说明同样不在编辑表下面念（服务端 notes 与日志一个字没少）。 */
					const notes = inpaintFormNoteKeepOf(payload && Array.isArray(payload.notes) ? payload.notes : []);
					setNote(notes.length > 0 ? notes.join("；") : `已提交（蒙版 ${exported.canvas.width}×${exported.canvas.height}）`);
					clearedRef.current = false;
					writePrefs({ maskPath, files: nextFiles });
				} catch (error) {
					setNote(`提交出错：${(error && error.message) || error}`);
				}
				setBusy(false);
			};

			/* ---- 0.9.10 需求③④（R4）「精确描述」：把蒙版那一小块按原图坐标裁出来，交给【这次会话正在用的那份
			   模型】换一句更贴的说法。这一发【不提交、不跑图】（/run 一次都不 POST），也不改蒙版本身；
			   失败一律保留原提示词并把原因写在表上（recon R4 §3 的状态机：idle → refining → refined，失败回 idle）。
			   成功后按 recon §5 的档1「复制到新编辑区」：把当前笔迹按提交口径落一次盘 → 清掉本地笔/层 →
			   回捡 effect 从蒙版库重新播种（这条链 0.9.6 就有，不新造状态机）。落盘不成功就【不清笔迹】——
			   不能拿「复制失败」当借口把用户的画弄没。 ---- */
			const refineDescription = async () => {
				/* 0.9.11 R1：挡下与失败都过这一枚 —— 同一句话既进卡上通用 note（0.9.10 老口径一个字不撤），
				   也进那一行强调回执。用户验收① 断的就是「按了看不出发生了什么」，所以当场就要有颜色。 */
				const refineGuard = (text) => {
					setNote(text);
					setRefineFeedback({ kind: "error", text: `${text}：提示词与蒙版都没有动` });
				};
				if (busy === true || refining === true) return;
				if (!size || !masterRef.current) {
					refineGuard("原图信息还没读回来（尺寸未知），没有做精确描述");
					return;
				}
				if (sourceReady !== true || !sourceImageRef.current) {
					refineGuard("原图取不回来（取图票过期或文件已移动）：精确描述要按原图像素裁那一小块，没有做");
					return;
				}
				const cropped = inpaintRefineCropOf(masterRef.current, sourceImageRef.current, size);
				if (cropped.error === "empty") {
					refineGuard("蒙版是空的（没有笔迹），没有做精确描述");
					return;
				}
				if (cropped.error === "pixels") {
					refineGuard("蒙版与原图的画布取不到像素（跨源被挡），没有做精确描述");
					return;
				}
				if (cropped.dataUrl === "") {
					refineGuard("裁好的那一小块导出成 PNG 失败，没有做精确描述");
					return;
				}
				const cropNote = cropped.rect ? `${cropped.rect.width}×${cropped.rect.height}` : "?×?";
				const seq = (refineSeqRef.current += 1);
				setRefining(true);
				/* 0.9.11 R1：按下去要立刻看见「正在跑」。这一发在本地模型上要等几十秒，
				   只靠按钮那 0.45 的灰加一个「…」根本传达不了 —— 用户就是在这里以为插件没反应。 */
				setRefineFeedback({ kind: "progress", text: `正在按蒙版那一小块改写提示词（裁块 ${cropNote}）：这一步只问这次会话的模型、不跑图。本地模型可能要几十秒，请等这一行给出结果。` });
				flushPrefs();
				try {
					const posted = await jsonPostStatus(INPAINT_REFINE_ROUTE, inpaintRefineBodyOf({ sessionId, workflow: workflowArg, image }, cropped, promptArg, maskPathRef.current));
					if (seq !== refineSeqRef.current) return;
					const payload = posted && posted.data ? posted.data : null;
					const refined = inpaintRefinePromptOf(payload);
					if (refined === "") {
						const failNote = inpaintRefineNoteOf(payload, posted ? posted.status : 0);
						setNote(failNote);
						setRefineFeedback({ kind: "error", text: `没改成：${failNote}（提示词仍是原句，蒙版也没有动）` });
						return;
					}
					const model = payload && payload.model && typeof payload.model.model === "string" ? payload.model.model : "";
					/* 模型原样交回（本地模型很常见 —— 服务端那句清洗本来就允许交回等义的一句）⇒ 「预览没变化」不是坏了。
					   这一句必须写在强调行上，否则用户看到的只是「按了没反应」。这一支不算改写：refinedPrompt 留空，
					   回显与提交都用原句，来源标记也不会误标成 refined。 */
					const unchanged = refined.trim() === String(promptArg ?? "").trim();
					setRefinedPrompt(unchanged === true ? "" : refined);
					/* 0.9.11 R1（裁定 D1）：改写好的那句【当场】落进本卡快照，不等那 400ms 的防抖 ——
					   按完立刻折叠卡片再刷新，回来看到的仍然是这一句（以前这里恰恰是回原句）。 */
					writePrefs({ refinedPrompt: unchanged === true ? "" : refined });
					let copied = false;
					let seedLayer = null;
					try {
						const exported = inpaintExportMaskOf(masterRef.current, size);
						if (exported.ink === true && exported.dataUrl !== "") {
							const maskSaved = await jsonPostStatus(INPAINT_FORM_MASK_ROUTE, inpaintMaskSaveBodyOf({ sessionId, workflow: workflowArg, image }, exported.dataUrl));
							if (maskSaved && maskSaved.ok === true && maskSaved.data && typeof maskSaved.data.path === "string" && maskSaved.data.path !== "") {
								maskPathRef.current = maskSaved.data.path;
								setMaskTile({
									url: typeof maskSaved.data.url === "string" ? maskSaved.data.url : "",
									path: maskSaved.data.path,
									width: Number.isFinite(Number(maskSaved.data.width)) ? Number(maskSaved.data.width) : 0,
									height: Number.isFinite(Number(maskSaved.data.height)) ? Number(maskSaved.data.height) : 0,
								});
								setGalleryBroken({});
								copied = true;
								seedLayer = inpaintSeedLayerOf(maskSaved.data, exported, size);
							}
						}
					} catch {
						// 落盘这一步失败不吞掉改写好的提示词：那才是用户按这枚按钮要拿的东西
					}
					if (copied === true) {
						strokesRef.current = [];
						layersRef.current = seedLayer === null ? [] : [seedLayer];
						redoRef.current = [];
						historyRef.current = [];
						clearedRef.current = false;
						setHistoryTick((n) => n + 1);
						/* 0.9.11 复测 [1]（队长裁定 D1 ①）：不再 bump boardTick 等回捡链，改成【就地换层】——
						   刚落盘那一份本来就是本会话刚写进库里的那张（inpaintMaskSaveBodyOf 带 sessionId），
						   直接当唯一图层接上：master 全程不空白，ready 也不因这次改写翻 false。
						   会话隔离（0.9.11 R4）不受影响：用的是自己刚写的那一份，不是库里旧会话那一份。
						   只有回执读不出宽高（seedLayer===null）才退回旧那条链，并且当场说清楚。 */
						if (seedLayer === null) {
							setBoardTick((n) => n + 1);
							setNote("蒙版已复制到新的编辑区，但落盘回执里读不出它的宽高，插件没有替这一格补层：画布现在是空的，请重新画一块，或重开这张卡让插件从本会话的库里捡回。");
						} else {
							loadMaskLayer(seedLayer.url);
						}
						setMasterBuild((n) => n + 1);
						setDisplayTick((n) => n + 1);
						/* 显式带上这两键：本闭包里的 refinedPrompt / maskPathRef 还是旧值，
						   让 inpaintSnapshotOf 自己去读会把刚改写好的那句又写回旧的。 */
						writePrefs({ refinedPrompt: unchanged === true ? "" : refined, maskPath: maskPathRef.current });
					}
					/* 0.9.11 R1：这一行就是用户「看得见的那一下」。灰字 note 照旧留（0.9.10 的口径一个字不撤），
					   但「改成了」与「模型没改成」各走一种强调色，文案直说该看哪里、这一发有没有提交。 */
					if (unchanged === true) {
						setNote(`模型把原句原样交回（它认为这一小块跟原句已经对得上）：提交用的还是那一句${model === "" ? "" : `（模型 ${model}）`}`);
						setRefineFeedback({
							kind: "warn",
							text: `没有改写：模型认为原句已经对得上 ⇒ 提交用的还是原句。想换个说法，就调整蒙版范围（或让模型把原句改一句）再按一次。${copied === true ? "蒙版已经复制到新的编辑区。" : "蒙版没复制成功：编辑区里还是你原本那份笔迹。"}`,
						});
					} else {
						setNote(
							`已按蒙版那一小块改写提示词（裁块 ${cropNote}${model === "" ? "" : `，模型 ${model}`}）；${copied === true ? "蒙版也复制到了新的编辑区" : "蒙版没复制成功：编辑区里还是你原本那份笔迹"}。没有提交，要跑仍然按「提交修改」。`,
						);
						setRefineFeedback({
							kind: "ok",
							text: `已改写（裁块 ${cropNote}${model === "" ? "" : `，模型 ${model}`}）：提示词那一行里【划掉的是原句】，后面那句是这一轮提交要用的新句。${copied === true ? "蒙版也复制到新的编辑区了。" : "蒙版没复制成功：编辑区里还是你原本那份笔迹。"}还没有提交，要跑按「提交修改」。`,
						});
					}
				} catch (error) {
					if (seq === refineSeqRef.current) {
						const failed = `精确描述出错：${(error && error.message) || error}`;
						setNote(failed);
						setRefineFeedback({ kind: "error", text: `${failed}（提示词与蒙版都没有动，可以再按一次重试）` });
					}
				} finally {
					/* 0.9.11 R7（t3 F1，high）：转圈【无条件】收尾。以前这一句写在 try/catch 之后，而流程里有两个
					   早退的 return（过期那一发 :17414、「没改成」那一支 :17421）—— try 里 return 会跳过 try/catch
					   之后的语句，于是降级那一发（没有视觉模型 / 没有 llm / no-vision / 409 / 超时）把 refining 永久
					   留成 true：按钮再也点不动、data-inpaint-refine-running 永久 "1"，用户只能刷新卡片才能再按一次。
					   seq 护栏照旧留在 finally 里：迟到的旧响应【不能】关掉新那一发的转圈。 */
					if (seq === refineSeqRef.current) setRefining(false);
				}
			};

			const shownZoom = inpaintZoomOf(view, { width: frame.width, height: frame.height }, size || { width: 1, height: 1 });
			/* 0.9.7 ③：光标圈的直径按 半径×当前倍率 现算（与落笔粗细同一份 inpaintStrokeGeomOf）：直径写在
			   render 里 ⇒ 改半径、滚轮缩放都跟着变（夹具就在树上读这个数）；位置由 pointermove 命令式写。
			   橡皮擦那圈白描边、画笔那圈跟着当前编辑色走，一眼看得出手里是哪把、圈多大。 */
			const ringPx = inpaintBrushRingDiameterOf(radius, shownZoom);
			const ringBorderCss = tool === "eraser" ? "rgba(255,255,255,0.9)" : inpaintColorCssOf(color);
			/* 0.9.7 ⑦：撤销按钮灰不灰看栈深。栈深在 ref 里（ref 不触发渲染），historyTick 就是那一下渲染；
			   顺手把深度挂到 data-inpaint-undo-depth 上，夹具直接读数，不用猜。 */
			const undoDepth = historyTick >= 0 ? historyRef.current.length : 0;
			/* 0.9.7 反馈轮 ④：撤销读数（第一行末位那枚「已撤销X/Y步」）。X = 连续撤销的步数
			   （撤销 +1 / 重做 −1 / 新笔或清空归零），Y = 本来能撤的总步数 = 现栈深 + 已撤的，封顶
			   INPAINT_FORM_HISTORY_CAP（30）—— 也就是 Y 永远不超过栈深上限，撤到底时 X 与 Y 相等。
			   X=0（没撤过，或撤完又画了新东西）⇒ 整枚【不渲染】：不显示「0/0」，也不给空位撑着。 */
			const undoneSteps = historyTick >= 0 ? undoneRef.current : 0;
			const undoTotal = Math.min(INPAINT_FORM_HISTORY_CAP, undoDepth + undoneSteps);
			const maskNote = maskSavedAt > 0 ? "蒙版已存" : inpaintMaskHasPathOf({ path: maskPathRef.current }) ? "已捡回上次蒙版" : "";
			/* 0.9.7 ⑥⑫：画廊那一格蒙版的取数与尺寸读数、⑫ 的提示词回显（都只读现成的数，不新发请求）。 */
			const maskTileBrokenKey = maskTile === null ? "" : maskTile.url || maskTile.path;
			const maskTileSrc = inpaintMaskTileSrcOf(maskTile);
			const maskTileDims = inpaintMaskTileSizeOf(maskTile);
			/* 0.9.10 需求③④：回显的真值是 effectivePrompt —— 「精确描述」改写成功就是改写后的那句，
			   否则就是那条工具调用带的原句。两者只差一个来源标记（data-inpaint-prompt-source），
			   免得用户以为卡片上自己有个提示词输入框。 */
			const promptEcho = inpaintPromptEchoTextOf(effectivePrompt);
			const promptRefined = refinedPrompt !== "" && refinedPrompt !== promptArg;

			return h(
				"div",
				{ "data-comfyui-inpaint-card": callId || "call", style: INPAINT_FORM_CARD_STYLE },
				/* 第一行：画笔 / 橡皮擦图案滑块 + 清空蒙版 */
				h(
					"div",
					{ "data-inpaint-row": "tools", style: INPAINT_FORM_ROW_STYLE },
					h(
						"div",
						{ "data-inpaint-tool-switch": tool, role: "radiogroup", title: "画笔 / 橡皮擦", style: INPAINT_FORM_SWITCH_STYLE },
						h("span", {
							"data-inpaint-switch-knob": tool,
							style: { ...INPAINT_FORM_SWITCH_KNOB_STYLE, transform: tool === "brush" ? "translateX(0)" : "translateX(100%)" },
						}),
						INPAINT_FORM_TOOLS.map((name) =>
							h(
								"button",
								{
									key: name,
									"data-inpaint-tool": name,
									type: "button",
									role: "radio",
									"aria-checked": tool === name,
									title: name === "brush" ? "画笔" : "橡皮擦",
									onClick: () => {
										setTool(name);
										writePrefs({ tool: name });
									},
									style: { ...INPAINT_FORM_SWITCH_ITEM_STYLE, ...(tool === name ? INPAINT_FORM_SWITCH_ITEM_ACTIVE_STYLE : null) },
								},
								ComfyInpaintToolGlyph(name),
							),
						),
					),
					h(
						"button",
						{
							/* 0.9.7 ⑦：撤销（图案按钮），按用户规格放在「清空蒙版」之前；重做不摆按钮，仍走 Ctrl+Y。 */
							"data-inpaint-undo": "1",
							"data-inpaint-undo-depth": String(undoDepth),
							type: "button",
							disabled: undoDepth === 0,
							title: "撤销上一步编辑（Ctrl+Z；清空蒙版也算一步，撤得回来）",
							"aria-label": "撤销",
							onClick: undo,
							style: { ...INPAINT_FORM_GLYPH_BTN_STYLE, ...(undoDepth === 0 ? INPAINT_FORM_DISABLED_STYLE : null) },
						},
						ComfyInpaintUndoGlyph(),
					),
					h(
						"button",
						{
							"data-inpaint-clear": "1",
							type: "button",
							title: "清空画布上的全部笔迹",
							onClick: clearMask,
							style: INPAINT_FORM_BUTTON_STYLE,
						},
						"清空蒙版",
					),
					maskNote === "" ? null : h("span", { "data-inpaint-mask-note": maskNote, style: INPAINT_FORM_NOTE_STYLE }, maskNote),
					/* 0.9.7 反馈轮 ④：撤销读数放在第一行【末位】（清空蒙版按钮之后），一句话讲完撤销进度：
					   「已撤销X/Y步」。撤销 / 重做 / 新笔都只动这一枚，不再在别处打一行长文案。 */
					undoneSteps === 0 ? null : h("span", { "data-inpaint-undo-readout": `${undoneSteps}/${undoTotal}`, style: INPAINT_FORM_READOUT_STYLE }, `已撤销${undoneSteps}/${undoTotal}步`),
				),
				/* 第二行：画笔半径 / 边缘羽化（默认 0）/ 蒙版不透明度（默认 100%） */
				h(
					"div",
					{ "data-inpaint-row": "brush", style: INPAINT_FORM_ROW_STYLE },
					h(
						"span",
						{ "data-inpaint-cell": "radius", style: INPAINT_FORM_CELL_STYLE },
						h("span", { "data-inpaint-label": "radius", style: INPAINT_FORM_LABEL_STYLE }, "画笔半径"),
						h("input", {
							"data-inpaint-slider": "radius",
							type: "range",
							min: String(INPAINT_FORM_RADIUS_MIN),
							max: String(INPAINT_FORM_RADIUS_MAX),
							step: "1",
							value: String(radius),
							title: "画笔半径（按原图像素）",
							"aria-label": "画笔半径",
							style: INPAINT_FORM_SLIDER_STYLE,
							onChange: (event) => setRadius(inpaintControlStateOf({ radius: event && event.target ? event.target.value : radius }).radius),
							onPointerUp: flushPrefs,
						}),
						h("span", { "data-inpaint-readout": "radius", style: INPAINT_FORM_READOUT_STYLE }, String(radius)),
					),
					h(
						"span",
						{ "data-inpaint-cell": "feather", style: INPAINT_FORM_CELL_STYLE },
						h("span", { "data-inpaint-label": "feather", style: INPAINT_FORM_LABEL_STYLE }, "羽化"),
						h("input", {
							"data-inpaint-slider": "feather",
							type: "range",
							min: String(INPAINT_FORM_FEATHER_MIN),
							max: String(INPAINT_FORM_FEATHER_MAX),
							step: "1",
							value: String(feather),
							title: "画笔边缘羽化（0 = 硬边）",
							"aria-label": "画笔边缘羽化",
							style: INPAINT_FORM_SLIDER_STYLE,
							onChange: (event) => setFeather(inpaintControlStateOf({ feather: event && event.target ? event.target.value : feather }).feather),
							onPointerUp: flushPrefs,
						}),
						h("span", { "data-inpaint-readout": "feather", style: INPAINT_FORM_READOUT_STYLE }, String(feather)),
					),
					h(
						"span",
						{ "data-inpaint-cell": "maskOpacity", style: INPAINT_FORM_CELL_STYLE },
						h("span", { "data-inpaint-label": "maskOpacity", style: INPAINT_FORM_LABEL_STYLE }, "蒙版不透明度"),
						h("input", {
							"data-inpaint-slider": "maskOpacity",
							type: "range",
							min: String(INPAINT_FORM_OPACITY_MIN),
							max: String(INPAINT_FORM_OPACITY_MAX),
							step: "1",
							value: String(maskOpacity),
							title: "蒙版不透明度（只影响编辑区显示，提交按逐像素黑白）",
							"aria-label": "蒙版不透明度",
							style: INPAINT_FORM_SLIDER_STYLE,
							onChange: (event) => setMaskOpacity(inpaintControlStateOf({ maskOpacity: event && event.target ? event.target.value : maskOpacity }).maskOpacity),
							onPointerUp: flushPrefs,
						}),
						h("span", { "data-inpaint-readout": "maskOpacity", style: INPAINT_FORM_READOUT_STYLE }, `${maskOpacity}%`),
					),
				),
				/* 第三行：红 / 绿 / 蓝 / 黄圆形颜色按钮（默认红）+ 预览蒙版最大不透明度（默认 80%） */
				h(
					"div",
					{ "data-inpaint-row": "color", style: INPAINT_FORM_ROW_STYLE },
					h(
						"span",
						{
							"data-inpaint-color-group": color,
							role: "radiogroup",
							"aria-label": "蒙版编辑色",
							style: INPAINT_FORM_CELL_STYLE,
						},
						INPAINT_FORM_COLORS.map((entry) =>
							h("button", {
								key: entry.key,
								"data-inpaint-color": entry.key,
								type: "button",
								role: "radio",
								"aria-checked": color === entry.key,
								"aria-label": entry.label,
								title: entry.label,
								onClick: () => {
									setColor(entry.key);
									writePrefs({ color: entry.key });
								},
								style: { ...INPAINT_FORM_COLOR_BTN_STYLE, background: entry.css, ...(color === entry.key ? INPAINT_FORM_COLOR_BTN_ACTIVE_STYLE : null) },
							}),
						),
					),
					h(
						"span",
						{ "data-inpaint-cell": "previewOpacity", style: INPAINT_FORM_CELL_STYLE },
						h("span", { "data-inpaint-label": "previewOpacity", style: INPAINT_FORM_LABEL_STYLE }, "预览蒙版不透明度"),
						h("input", {
							"data-inpaint-slider": "previewOpacity",
							type: "range",
							min: String(INPAINT_FORM_OPACITY_MIN),
							max: String(INPAINT_FORM_OPACITY_MAX),
							step: "1",
							value: String(previewOpacity),
							title: "预览蒙版最大不透明度（蒙版叠在原图上的上限）",
							"aria-label": "预览蒙版最大不透明度",
							style: INPAINT_FORM_SLIDER_STYLE,
							onChange: (event) => setPreviewOpacity(inpaintControlStateOf({ previewOpacity: event && event.target ? event.target.value : previewOpacity }).previewOpacity),
							onPointerUp: flushPrefs,
						}),
						h("span", { "data-inpaint-readout": "previewOpacity", style: INPAINT_FORM_READOUT_STYLE }, `${previewOpacity}%`),
					),
				),
				/* 0.9.10 需求⑥（R6）：画布【上方】一行提示，文案就是用户点名的那句原文，全卡片只印这一句。
				   滚轮怎么运作只写在 title 里（悬停看得见），不额外印一行 —— 免得印出来的话跟需求⑤ 的行为打架。 */
				h(
					"div",
					{
						"data-inpaint-hint": "pan",
						title: "按住鼠标右键在原图上拖拽 = 平移视图；滚轮在画布里只缩放视图，会话内容不跟着滚",
						style: INPAINT_FORM_NOTE_STYLE,
					},
					"按住鼠标右键拖拽画布",
				),
				/* 网格画布：拖空白处 / 右键拖 = 平移；滚轮或角上按钮 = 缩放；⤢ = 重置视图。
				   点在原图上 = 按当前画笔 / 橡皮状态涂上或清除。整个视口不印任何说明文字
				   （上面那行提示是视口的兄弟节点，不在视口里面）。
				   0.9.10 需求⑤：滚轮不再走这里的合成属性 —— 由上面那条原生非 passive 监听独占。 */
				h(
					"div",
					{
						"data-inpaint-viewport": "1",
						ref: viewportRef,
						tabIndex: 0,
						role: "group",
						"aria-label": "局部重绘蒙版画布",
						title: `原图 ${size ? `${size.width}×${size.height}` : "尺寸未读"} · 蒙版逐像素一致`,
						style: { ...INPAINT_FORM_VIEWPORT_STYLE, background: `${INPAINT_FORM_GRID_IMAGE}, ${INPAINT_FORM_CANVAS_BG}`, backgroundSize: `${INPAINT_FORM_GRID_PX}px ${INPAINT_FORM_GRID_PX}px, ${INPAINT_FORM_GRID_PX * 5}px ${INPAINT_FORM_GRID_PX * 5}px` },
						onPointerDown: onPointerDown,
						onPointerMove: onPointerMove,
						onPointerUp: onPointerUp,
						onPointerCancel: onPointerUp,
						onPointerLeave: onPointerLeave,
						onContextMenu: (event) => event.preventDefault(),
						onKeyDown,
					},
					h("canvas", { "data-inpaint-canvas": "mask", ref: maskCanvasRef, style: INPAINT_FORM_LAYER_STYLE }),
					/* 0.9.7 ③：光标圈（不是文字、不吃事件）。data-inpaint-brush-ring 的值 = 当前屏显直径 px，
					   夹具按它钉「圈随 半径×缩放 变」；left/top 由 pointermove 写，不在这份 style 里。 */
					h("span", {
						"data-inpaint-brush-ring": `${ringPx}px`,
						"aria-hidden": "true",
						ref: brushRingRef,
						style: { ...INPAINT_FORM_BRUSH_RING_STYLE, width: `${ringPx}px`, height: `${ringPx}px`, borderColor: ringBorderCss },
					}),
					h(
						"div",
						{ "data-inpaint-view-row": "1", "data-inpaint-ui": "1", style: INPAINT_FORM_VIEW_BTN_ROW_STYLE },
						h("span", { "data-inpaint-view-readout": `${Math.round(shownZoom * 100)}%`, style: INPAINT_FORM_READOUT_STYLE }, `${Math.round(shownZoom * 100)}%`),
						/* 0.9.7 ⑧：三枚按钮各带 onPointerDown → stopPropagation（再加 beginStroke / beginPan / onPointerDown
						   三处挡控件子树）：视口那条 onPointerDown 再也接不住这一下，click 才落得回按钮。 */
						h("button", { "data-inpaint-view": "out", type: "button", title: "缩小", onPointerDown: (event) => event.stopPropagation(), onClick: () => zoomBy(-1), style: INPAINT_FORM_VIEW_BTN_STYLE }, ComfyInpaintViewGlyph("out")),
						h("button", { "data-inpaint-view": "in", type: "button", title: "放大", onPointerDown: (event) => event.stopPropagation(), onClick: () => zoomBy(1), style: INPAINT_FORM_VIEW_BTN_STYLE }, ComfyInpaintViewGlyph("in")),
						h("button", { "data-inpaint-view": "reset", type: "button", title: "重置视图（适配窗口）", onPointerDown: (event) => event.stopPropagation(), onClick: resetView, style: INPAINT_FORM_VIEW_BTN_STYLE }, ComfyInpaintViewGlyph("reset")),
					),
				),
				refCount > 0 ? h("div", { "data-inpaint-refs": String(refCount), title: `这条调用带了 ${refCount} 张参考图（image2..image8），提交时一并交给工作流`, style: INPAINT_FORM_NOTE_STYLE }) : null,
				files.length > 0 || maskTile !== null
					? h(
							"div",
							{ "data-inpaint-files": String(files.length), style: INPAINT_FORM_GALLERY_ROW_STYLE },
							/* 0.9.7 ⑥：第一格是这一发提交出去的蒙版本身（不进 data-inpaint-files 的计数：
							   那个数说的是产物，蒙版格是编辑结果的自证）。 */
							maskTile === null
								? null
								: h(
										"div",
										{
											key: "mask-tile",
											"data-inpaint-mask-tile": "1",
											"data-inpaint-mask-size": maskTileDims,
											title: `本次提交给 ComfyUI 的蒙版${maskTileDims === "" ? "" : `（${maskTileDims}）`}：白=要重绘的那块`,
											style: INPAINT_FORM_MASK_TILE_STYLE,
										},
										maskTileSrc === "" || galleryBroken[maskTileBrokenKey] === true
											? h("span", { key: "mask-broken", "data-inpaint-mask-broken": "1", style: INPAINT_FORM_MASK_BROKEN_STYLE }) // 0.9.7 反馈轮 ②：虚线空位，一个字都不打（broken 状态仍在属性上，排查靠它）
											: h("img", {
													key: "mask-thumb",
													"data-inpaint-mask-thumb": "1",
													src: maskTileSrc,
													alt: "蒙版",
													loading: "lazy",
													style: INPAINT_FORM_MASK_THUMB_STYLE,
													onError: () => setGalleryBroken((current) => (current[maskTileBrokenKey] === true ? current : { ...current, [maskTileBrokenKey]: true })),
												}),
										h("span", { key: "mask-caption", "data-inpaint-mask-caption": "1", style: INPAINT_FORM_MASK_CAPTION_STYLE }, maskTileDims === "" ? "蒙版" : `蒙版 ${maskTileDims}`),
									),
							/* 0.9.7 ⑤：这一排的数据源是回执里的路径（不是资产行）⇒ 走 assetRawSrcOf，
							   0.9.6 在这里喂给 assetDisplaySrcOf 一个字符串，取回来的是空 path，缩略图一格都不出。
							   取不到就在那一格原位标出来，不整排消失。 */
							files.map((path, index) =>
								galleryBroken[path] === true
									? h("span", { key: `${path}-${index}`, "data-inpaint-gallery-broken": "1", style: INPAINT_FORM_GALLERY_BROKEN_STYLE }, "取不到这张")
									: h("img", {
											key: `${path}-${index}`,
											"data-inpaint-gallery-thumb": "1",
											src: assetRawSrcOf(path),
											alt: "",
											loading: "lazy",
											style: INPAINT_FORM_THUMB_STYLE,
											onError: () => setGalleryBroken((current) => (current[path] === true ? current : { ...current, [path]: true })),
										}),
							),
						)
					: null,
				note === "" ? null : h("div", { "data-inpaint-note": "1", style: INPAINT_FORM_NOTE_STYLE }, note),
				/* board 读失败时给一枚重试图标（无文字），点一下重拉一次原图信息。 */
				board.error === ""
					? null
					: h(
							"button",
							{
								"data-inpaint-board-retry": "1",
								type: "button",
								title: "重新读取原图信息",
								"aria-label": "重试",
								onClick: () => setBoardTick((n) => n + 1),
								style: INPAINT_FORM_BUTTON_STYLE,
							},
							ComfyInpaintViewGlyph("retry"),
						),
				/* 0.9.7 ⑫：本次提交给 ComfyUI 的提示词，只读回显。真值只有 promptArg：卡片上没有输入框、
				   不回落 defaults、不回落图里挂着的字面词，也不为此多发一个请求。空的时候把「这一发会被 ⑬ 挡下」
				   写在脸上，而不是让用户按下提交去撞错误。 */
				h(
					"div",
					{
						"data-inpaint-prompt-echo": "1",
						"data-inpaint-prompt-state": promptEcho === "" ? "empty" : "ok",
						/* 0.9.10 需求③④：这一句是从哪儿来的（args = 那条工具调用；refined = 按下的「精确描述」
						   改写过的）。只是标记 + title，不多印一行可见文字（0.9.6 ⑥「编辑器内不得有引导文字」）。 */
						"data-inpaint-prompt-source": promptRefined === true ? "refined" : "args",
						"data-inpaint-prompt-length": String(promptEcho.length),
						title:
							promptEcho === ""
								? "这条卡片没有提示词：提交会被插件挡下（0.9.7 ⑬），插件不替你填一句"
								: promptRefined === true
								? "本轮提交给 ComfyUI 的 prompt（只读）：这一句是按蒙版那一小块改写过的，划掉的那句是原句；它写回本卡，刷新 / 折叠回来仍然生效"
								: "本轮提交给 ComfyUI 的 prompt（只读，来自那条工具调用）",
						style: INPAINT_FORM_PROMPT_ROW_STYLE,
					},
					h("span", { "data-inpaint-prompt-label": "1", style: INPAINT_FORM_LABEL_STYLE }, "本轮提交用的提示词"),
					promptRefined === true ? h("span", { "data-inpaint-prompt-chip": "1", style: INPAINT_FORM_PROMPT_CHIP_STYLE }, "已改写") : null,
					/* 0.9.11 R1（用户验收① 要的「旧→新对照」）：旧句划掉留在旁边，新句仍然只此一枚
					   data-inpaint-prompt-text —— 0.9.7 ⑫「卡片上不产生第二个提示词真值」这条没动，
					   旧句是【回显】不是输入框，提交读的仍然是 effectivePrompt。 */
					promptRefined === true ? h("span", { "data-inpaint-prompt-before": "1", style: INPAINT_FORM_PROMPT_BEFORE_STYLE }, inpaintPromptEchoTextOf(promptArg)) : null,
					h(
						"span",
						{
							"data-inpaint-prompt-text": "1",
							style: promptEcho === "" ? { ...INPAINT_FORM_GALLERY_BROKEN_STYLE, whiteSpace: "pre-wrap", wordBreak: "break-word" } : INPAINT_FORM_PROMPT_TEXT_STYLE,
						},
						promptEcho === "" ? "（没有：提交会被挡下，插件不替你填）" : promptEcho,
					),
				),
				/* 0.9.11 R1：这一发的四态回执（正在跑 / 已改写 / 模型没改写 / 失败）。四态共用同一个位置
				   （在提示词回显与提交行之间），跑与不跑都不跳版；aria-live 让读屏也念得出这一句。
				   这是「看得见的那一下」：以前成功只有一行灰字 note、跑的时候只有按钮那点灰。 */
				refineFeedback === null
					? null
					: h(
							"div",
							{
								"data-inpaint-refine-feedback": refineFeedback.kind,
								"data-inpaint-refine-running": refining === true ? "1" : "0",
								"aria-live": "polite",
								style:
									refineFeedback.kind === "progress"
										? INPAINT_FORM_FEEDBACK_PROGRESS_STYLE
										: refineFeedback.kind === "ok"
										? INPAINT_FORM_FEEDBACK_OK_STYLE
										: refineFeedback.kind === "warn"
										? INPAINT_FORM_FEEDBACK_WARN_STYLE
										: INPAINT_FORM_FEEDBACK_ERROR_STYLE,
							},
							refineFeedback.text,
						),
				/* 底部：提交修改（插件把原图与蒙版交给对应工作流） */
				h(
					"div",
					{ "data-inpaint-row": "submit", style: INPAINT_FORM_ROW_STYLE },
					/* 0.9.10 需求③④（R4）：「精确描述」排在提交按钮【旁边】（用户规格：在提交修改按钮旁）。
					   它不提交、不跑图，只把蒙版那一小块裁给模型换一句说法；正在跑就禁用这一枚（不重复点），
					   提交在跑（busy）时同样禁用，免得两个请求打架。它不看 ready：读不回原图时按下去也会当场
					   说明原因（recon §4.1⑥ 同口径：不把按钮做成永远灰着的死壳）。 */
					h(
						"button",
						{
							"data-inpaint-refine": "1",
							type: "button",
							disabled: refining === true || busy === true,
							/* 0.9.11 R1：禁用 + 文案跟着状态走（0.45 那点灰不是反馈）。跑起来的字样写在按钮上，
							   强调行再补一句「在问模型、不跑图、可能要几十秒」。 */
							"aria-busy": refining === true ? "true" : "false",
							title:
								refining === true
									? "正在按蒙版那一小块改写提示词（这一步只问模型，不跑图；等它给出结果之前这一枚是禁用的）"
									: "把蒙版那一小块（四边各外扩 20 像素）裁给这次会话的模型，换一句更贴的提示词；不提交、不跑图，失败保留原句",
							"aria-label": "精确描述",
							onClick: refineDescription,
							style: { ...INPAINT_FORM_BUTTON_STYLE, ...(refining === true || busy === true ? INPAINT_FORM_DISABLED_STYLE : null) },
						},
						refining === true ? "改写中…" : "精确描述",
					),
					h(
						"button",
						{
							"data-inpaint-submit": "1",
							type: "button",
							disabled: !ready,
							title: ready ? "上传原图与蒙版并提交到对应工作流" : submitBlockedTitle,
							"aria-label": "提交修改",
							onClick: submit,
							style: { ...INPAINT_FORM_SUBMIT_STYLE, ...(ready ? null : INPAINT_FORM_DISABLED_STYLE) },
						},
						busy === true ? "…" : "提交修改",
					),
				),
			);
		}

		return {
			// Fiber-level service dependency: apply() runs only once the client
			// "slots" service exists (same gating pattern as dsh-cost-meter's
			// inject: ["remote"]). Without it the boot audit fired apply before
			// the shell provided slots → ctx.get("slots") === undefined.
			inject: ["slots", "remote", "sidebarRightTabs"],
			apply(ctx) {
				const slots = ctx.get("slots");
				if (slots === undefined || typeof slots.inject !== "function") {
					console.error("dsh-comfyui client: slots service unavailable; progress bar not registered");
					return;
				}
				/* Dock position comes from the host settings store
				(GET /comfyui/client-config → effective progressPosition):
				below → conversation.composer.dock, above → conversation.input.dock,
				sidebar → sidebar.footer.action. Register the default synchronously,
				then swap once the config lands. The plugin-card settings panel can
				swap the position live through liveLayoutListener. */
				let wiredSlot = null;
				let wiredDisposer;
				const wireLayout = (layout) => {
					const slotKey = SLOT_BY_LAYOUT[layout] || SLOT_BY_LAYOUT.below;
					if (wiredSlot === slotKey) return;
					if (typeof wiredDisposer === "function") {
						try {
							wiredDisposer();
						} catch {
							// ignore
						}
					}
					wiredSlot = slotKey;
					wiredDisposer = slots.inject(slotKey, () => {
						// t2-A：宿主对 conversation.* 这一族槽的 inject 会给当前会话 id（资产托盘
						// sidebar.right.pane.tab 那侧 inject:(sessionId) 已在用）。给了就转给组件去申报，
						// 没给（旧宿主 / 该槽形态未证实）就原样注册 —— 组件里会降级成继承模块 scope。
						const unregister = slots.register(
							{ name: slotKey, id: "comfyui.progress", order: 10, inject: (sessionId) => (typeof sessionId === "string" && sessionId !== "" ? { layout, sessionId } : { layout }) },
							ComfyProgress,
						);
						return unregister;
					});
				};
				ctx.effect(
					() => {
						wireLayout("below");
						/* 0.5.0 t16：位置缺省翻成 dialog（会话流内联画廊）。服务端 lib/settings.js 的
						缺省还是 "strip"，而它的 effective 把「没存值」和「存了 strip」压成同一个字符串 ⇒
						客户端按 stored 读：用户真存过的那个值优先，没存过就按客户端缺省。这条 effect 在
						apply() 阶段就跑，首帧的产物窗格已经在正确位置（不用等设置面板加载）。
						/comfyui/settings 不可用（老宿主 404）才退回 client-config —— 那条只有已解析值，
						分不出存值与缺省，只能整个照它。 */
						void window
							.fetch("/comfyui/settings", { cache: "no-store" })
							.then((response) => (response.status === 404 ? Promise.reject(new Error("404")) : response.ok ? response.json() : null))
							.then((payload) => {
								if (!payload || !payload.effective) return;
								if (typeof payload.effective.progressPosition === "string") wireLayout(payload.effective.progressPosition);
								setGalleryPosition(galleryPositionChoice(payload.stored ? payload.stored.galleryPosition : undefined));
							})
							.catch(() => {
								void window
									.fetch("/comfyui/client-config", { cache: "no-store" })
									.then((response) => (response.ok ? response.json() : null))
									.then((clientConfig) => {
										if (clientConfig && clientConfig.progressPosition) wireLayout(clientConfig.progressPosition);
										if (clientConfig && clientConfig.galleryPosition) setGalleryPosition(clientConfig.galleryPosition);
									})
									.catch(() => {});
							});
						const removeLiveWire = addLiveLayout(wireLayout);
						return () => {
							removeLiveWire();
							if (typeof wiredDisposer === "function") wiredDisposer();
						};
					},
					"comfyui: composer dock progress bar",
				);
				/* Plugin-card embedded settings panel (tabs/config area), same
				key-slot shape as dsh-cost-meter's plugins.bundle.config row. */
				ctx.effect(
					() => slots.inject("plugins.bundle.config", () => {
						const unregister = slots.register({ name: "plugins.bundle.config", key: "@mugencomic/dsh-comfyui" }, ComfySettings);
						return unregister;
					}),
					"comfyui: plugin card settings panel",
				);
				/* 0.9.5 #20（用户 m00001）：通用设置页里那两行「作业时间窗 · 图片档 / 视频档」。
				走 settings.general.item（kind list / scope root，options 只有 {id,order}，ownerProps 空
				⇒ 行自带 label、现读值与写路径全在我这边，见模块级那一节）。id 用 comfyui.timeout.* 命名空间：
				契约写着复用出厂 id 会把那一格顶掉，所以新 id 才是「加在旁边」。
				这里挂了【不】代表设置卡那份不挂：GeneralPanel 里那两行是无条件渲染的兜底，槽不可用
				（上面那条 `slots` 缺失就 console.error + return 的路径、或宿主没有这个 slot key）时用户照样能配。 */
				ctx.effect(() => registerComfyuiTimeoutRows(slots), "comfyui: general-settings timeout band rows");
				/* Asset viewport (SPEC-assets §6): a right-sidebar tab plus a
				session-header button that opens it. Both are optional — shells
				without the sidebarRightTabs service keep working unchanged. */
				const rightTabs = ctx.get("sidebarRightTabs");
				if (rightTabs && typeof rightTabs.register === "function") {
					const openAssets = () => {
						try {
							const sidebarRight = ctx.get("sidebarRight");
							if (sidebarRight && typeof sidebarRight.openTab === "function") sidebarRight.openTab("comfyui-assets");
							else console.warn("dsh-comfyui client: sidebarRight.openTab unavailable");
						} catch (error) {
							console.warn("dsh-comfyui client: failed to open assets tab", error);
						}
					};
					ctx.effect(
						/* 0.9.0 需求④：宿主开始页入口。guide 列出引导卡（契约 dsh-client-ui-sidebar-right
						README.zh.md:83；活样本 browser-skill lib/client.cjs:4778-4788——成员形状
						{order,title,description,icon}）。宿主不给
						entry.id 兜底，必须显式写 id；点击由宿主 openTab(selected.kind,{replaceTab:true})
						完成，本插件不写跳转。
						0.9.0 t31：icon 传的是【组件引用 ComfyLogoGlyph】，不是 {size:26} 那个对象 —— 宿主
						EntryBox 把 entry.icon 当 jsx 类型调用（jsx(Icon,{size:22|26})，sidebar-right
						lib/client.js:517-549），传对象会抛「Element type is invalid … got: object」，
						整棵 guide 树连带宿主五张卡一起白掉（真机：开始页一个按钮都没有）。 */
						() => rightTabs.register({
							id: "dsh-comfyui.assets",
							kind: "comfyui-assets",
							multiple: false,
							title: () => "ComfyUI 资产",
							guide: [{ id: "assets", order: 55, title: () => "ComfyUI 资产", description: () => "浏览本机 ComfyUI 生图 / 扩图 / TTS 产物。", icon: ComfyLogoGlyph }],
						}),
						"comfyui: assets tab type",
					);
					ctx.effect(
						() => slots.inject("sidebar.right.pane.tab", () => slots.register({ name: "sidebar.right.pane.tab", key: "dsh-comfyui.assets", inject: (sessionId) => ({ sessionId, sendUser: (text) => sendUserMessage(sessionId, text) }) }, AssetsPanel)),
						"comfyui: assets tab body",
					);
					ctx.effect(
						() => slots.inject("conversation.session.header.actions", () => slots.register({ name: "conversation.session.header.actions", id: "comfyui.assets", order: 60, inject: () => ({ open: openAssets }) }, AssetsButton)),
						"comfyui: assets header button",
					);
				} else {
					console.warn("dsh-comfyui client: sidebarRightTabs service unavailable; assets viewport disabled");
				}
				/* 0.9.11 t5：拖起手把【原图】路径按宿主 @ 引用的写法备好并尝试写进剪贴板。监听挂 document 捕获相，
				   托盘卡片 / 内联画廊 / 回合尾画廊那三处 <img> 一处都不改（它们各被一份夹具按固定注入名单求值），
				   认不出的地址一律不动 —— 「普通拖拽不被误加引用」是机制保证，不是约定。跟 rightTabs 在不在没关系：
				   托盘没开时这一发照样写剪贴板，等用户打开托盘，那一行「待引用」读到的是盒子里同一份值。 */
				ctx.effect(
					() => installAssetPathRefDragWatch(assetPathRefBox, typeof document === "undefined" ? null : document, undefined, {
						/* 0.9.11 t7 F9：抄不抄看宿主下发的两张表 —— 装载时先打一次 /comfyui/client-config
						   （attachmentNormalization = 归一化预算；imageLimits 已由模块级 assetDragLimitsBox 读好，
						   这里只给 getter 取现势值，不重复请求、也不在客户端猜任何阈值）。 */
						policyBox: assetPathRefPolicyBox,
						fetch: (route, init) => window.fetch(route, init),
						route: "/comfyui/client-config",
						limits: () => assetDragLimitsBox.value,
					}),
					"comfyui: 0.9.11 t5 拖起手备好原图路径引用",
				);
				/* 重抽按钮 (m01151-3): a turn-tail entry that submits the retry
				message through the session conversation service — the same
				path the composer uses, so the model sees a normal user turn. */
				const sendUserMessage = (sessionId, text) => {
					try {
						const sessions = typeof ctx.get === "function" ? ctx.get("sessions") : ctx.sessions;
						const actx = sessions && typeof sessions.scope === "function" ? sessions.scope(sessionId) : null;
						const conversation = actx && typeof actx.get === "function" ? actx.get("conversation") : null;
						if (conversation && typeof conversation.send === "function") {
							void conversation.send(text);
							return true;
						}
					} catch (error) {
						console.warn("dsh-comfyui client: retry send failed", error);
					}
					return false;
				};
				ctx.effect(
					() => slots.inject("conversation.chat.turnTail", () => {
						const unregister = slots.register(
							{ name: "conversation.chat.turnTail", id: "comfyui.retry", order: 80, inject: (sessionId) => ({ sessionId, sendUser: (text) => sendUserMessage(sessionId, text) }) },
							ComfyRetryActions,
						);
						return unregister;
					}),
					"comfyui: retry actions",
				);
				/* 问题② inline gallery: same slot, lower order so the artifact
				strip renders above the retry buttons. The host additionally
				hands turnTail components their store hooks (useChat) and the
				turn bounds, exactly like it does for comfyui.retry and
				dsh-cost-meter's cost-meter-turn. */
				ctx.effect(
					() => slots.inject("conversation.chat.turnTail", () => {
						const unregister = slots.register(
							/* 0.7.0 需求⑤：这一格也要能把「二采」那句话发进会话（与资产托盘 :7480 同一份
							发送通道）；宿主没给 sessionId 时不给 sendUser，组件那边就没有那枚按钮。 */
							{ name: "conversation.chat.turnTail", id: "comfyui.gallery", order: 70, inject: (sessionId) => ({ sessionId, sendUser: (text) => sendUserMessage(sessionId, text) }) },
							ComfyTurnGallery,
						);
						return unregister;
					}),
					"comfyui: turn gallery",
				);
				/* 0.5.0 t3（需求①）→ 真机第 44 轮升 A2：comfy_tts_form 的勾选表原先注册在
				tool.call.toolview。真机取证（lastTtsCard 有值、lastTtsError 为空、用户看不到表）证明
				宿主把 tool-call 行按 groupTree=process 折走，回合结束后表就没了 —— A1 结构上做不到
				「表一直在会话流里、随时能提交」。现在改由下面的 comfyTtsFormDefinition 在 tool/call
				那一刻 materialize 一个 groupTree:"turn" 的 chat 节点（kind=TTS_FORM_NODE_KIND），
				渲染器 ComfyTtsFormNode 里逐 call 复用同一张 ComfyTtsFormCard。toolview 那条注册因此
				撤掉（保留会一屏两张表）；卡片组件、清单拉取、勾选/次数/提交逻辑一行没动。 */
				/* 0.5.0 t4（需求②）：内联画廊走 A2，两半缺一不可。① 把插件自带的 conversation Definition
				（kind = GALLERY_NODE_KIND，target "chat"）注册进宿主的 uiConversation —— 回合事件一到在
				会话流里挂出那一格，anchorSeq = 首条 Match.seq + GALLERY_ANCHOR_OFFSET，落在用户输入行之
				后、助手行之前，所以「回合一开始就有画廊」；groupTree:"turn" 让它不进过程组，回合结束也不
				被 foldCompletedTurns 折走（A1 的 tool.call.toolview 做不到这件事，见文件上面那段裁决）。
				② 给宿主那条 keyed 子槽 conversation.chat.node（CHAT:13207-13221 里它被申报成
				conversation.chat.flow 的 keyed 子槽）注册同名 key 的渲染器。
				uiConversation 的取法（0.5.0 真机实测的坑）：ctx.get("uiConversation") 在插件 fiber 里恒为
				undefined —— 插件只看得见 apply 的 inject 里申报过的服务，服务挂在根上也没用（chat 包自己就是
				在 inject 里带 "uiConversation" 才拿到 ctx.uiConversation 的）。可把 uiConversation 塞进 apply
				的 inject 又不行：那是「服务就绪才 apply」的门禁，宿主不给就整个插件（连进度条）都不启动。
				于是用 cordis 的迟到注入 ctx.inject(["uiConversation"], scope => …)：宿主自己在 chat/tool 里
				也这么取 sidebarRightTabs / shortcuts / inputTriggers。apply 照常先跑，服务一到再挂画廊；
				宿主一直不给就 console.warn 并退回旧布局（ComfyProgress 在 dialog 下退在飞窗格、回合尾画廊
				继续挂实时行）：宁可退回旧布局，也不给出一片空白。 */
				const installInlineGallery = (scope, via) => {
					const uiConversation =
						scope && typeof scope === "object"
							? scope.uiConversation ??
								(typeof scope.get === "function" ? scope.get("uiConversation") : undefined)
							: undefined;
					if (!uiConversation || !uiConversation.events || typeof uiConversation.events.register !== "function") {
						console.warn(
							`dsh-comfyui client: 宿主未提供 uiConversation 服务（${via}），内联画廊退回旧布局（composer dock 在飞窗格 + 回合尾实时行）`,
						);
						return;
					}
					ctx.effect(
						() => {
							const definition = comfyGalleryDefinition();
							// 宿主要求 match 是一张【事件类型 → matcher】的表，只对表里那几种事件跑
							// （CONV:3398-3435），别用 exclusive:true。
							const disposeDefinition = uiConversation.events.register({
								kind: definition.kind,
								target: definition.target,
								match: {
									"turn/start": definition.match,
									"turn/end": definition.match,
									"tool/call": definition.match,
									"assistant/live-chunk": definition.match,
								},
								start: definition.start,
								update: definition.update,
								buildLocationData: definition.buildLocationData,
								buildViewNode: definition.buildViewNode,
							});
							const disposeRenderer = slots.inject("conversation.chat.node", () => {
								const unregister = slots.register(
									{
										name: "conversation.chat.node",
										key: GALLERY_NODE_KIND,
										/* 0.7.0 需求⑤：内联画廊的视频格也要出「二采」⇒ 同一份发送通道。
										宿主没给 sessionId 就原样注册（那一格本来也没有可发的会话）。 */
										inject: (sessionId) => (typeof sessionId === "string" && sessionId !== "" ? { sessionId, sendUser: (text) => sendUserMessage(sessionId, text) } : {}),
									},
									ComfyInlineGallery,
								);
								return unregister;
							});
							/* TTS 勾选表的 A2 两半（见上面那段裁决）：Definition 在 tool/call 时
							materialize 出 kind=TTS_FORM_NODE_KIND 的 chat 节点，渲染器挂在同 key 上。 */
							const ttsDefinition = comfyTtsFormDefinition();
							const disposeTtsDefinition = uiConversation.events.register({
								kind: ttsDefinition.kind,
								target: ttsDefinition.target,
								match: {
									"turn/start": ttsDefinition.match,
									"turn/end": ttsDefinition.match,
									"tool/call": ttsDefinition.match,
								},
								start: ttsDefinition.start,
								update: ttsDefinition.update,
								buildLocationData: ttsDefinition.buildLocationData,
								buildViewNode: ttsDefinition.buildViewNode,
							});
							const disposeTtsRenderer = slots.inject("conversation.chat.node", () => {
								const unregister = slots.register(
									{
										name: "conversation.chat.node",
										key: TTS_FORM_NODE_KIND,
										inject: (sessionId) => (typeof sessionId === "string" && sessionId !== "" ? { sessionId } : {}),
									},
									ComfyTtsFormNode,
								);
								return unregister;
							});
							/* 0.9.0 需求②（T3/C1）：扩图预览表的 A2 两半，与 TTS 同款但独立 kind/key。 */
							const outpaintDefinition = comfyOutpaintFormDefinition();
							const disposeOutpaintDefinition = uiConversation.events.register({
								kind: outpaintDefinition.kind,
								target: outpaintDefinition.target,
								match: {
									"turn/start": outpaintDefinition.match,
									"turn/end": outpaintDefinition.match,
									"tool/call": outpaintDefinition.match,
									/* 0.9.0 t31：订阅 tool/result —— 报错的那次调用被标 failed ⇒ 不出扩图表 */
									"tool/result": outpaintDefinition.match,
								},
								start: outpaintDefinition.start,
								update: outpaintDefinition.update,
								buildLocationData: outpaintDefinition.buildLocationData,
								buildViewNode: outpaintDefinition.buildViewNode,
							});
							const disposeOutpaintRenderer = slots.inject("conversation.chat.node", () => {
								const unregister = slots.register(
									{
										name: "conversation.chat.node",
										key: OUTPAINT_FORM_NODE_KIND,
										inject: (sessionId) => (typeof sessionId === "string" && sessionId !== "" ? { sessionId } : {}),
									},
									ComfyOutpaintFormNode,
								);
								return unregister;
							});
							/* 0.9.6 需求②（T7/C2）：局部重绘蒙版编辑器的 A2 两半，与扩图表同款但独立 kind/key。
							   编辑器只在带 preview=true 的 comfy_inpaint 调用下面出现；提交走 POST /comfyui/inpaint/run。 */
							const inpaintDefinition = comfyInpaintFormDefinition();
							const disposeInpaintDefinition = uiConversation.events.register({
								kind: inpaintDefinition.kind,
								target: inpaintDefinition.target,
								match: {
									"turn/start": inpaintDefinition.match,
									"turn/end": inpaintDefinition.match,
									"tool/call": inpaintDefinition.match,
									// 报错的那次调用标 failed ⇒ 不出编辑器（与扩图同一条闸）
									"tool/result": inpaintDefinition.match,
								},
								start: inpaintDefinition.start,
								update: inpaintDefinition.update,
								buildLocationData: inpaintDefinition.buildLocationData,
								buildViewNode: inpaintDefinition.buildViewNode,
							});
							const disposeInpaintRenderer = slots.inject("conversation.chat.node", () => {
								const unregister = slots.register(
									{
										name: "conversation.chat.node",
										key: INPAINT_FORM_NODE_KIND,
										inject: (sessionId) => (typeof sessionId === "string" && sessionId !== "" ? { sessionId } : {}),
									},
									ComfyInpaintFormNode,
								);
								return unregister;
							});
							setInlineGalleryRegistered(true);
							return () => {
								setInlineGalleryRegistered(false);
								// 逆序拆：后装的局部重绘编辑器先退，别把别人的订阅链打断
								if (typeof disposeInpaintRenderer === "function") disposeInpaintRenderer();
								if (typeof disposeInpaintDefinition === "function") disposeInpaintDefinition();
								if (typeof disposeOutpaintRenderer === "function") disposeOutpaintRenderer();
								if (typeof disposeOutpaintDefinition === "function") disposeOutpaintDefinition();
								if (typeof disposeTtsRenderer === "function") disposeTtsRenderer();
								if (typeof disposeTtsDefinition === "function") disposeTtsDefinition();
								if (typeof disposeRenderer === "function") disposeRenderer();
								if (typeof disposeDefinition === "function") disposeDefinition();
							};
						},
						"comfyui: inline chat gallery",
					);
				};
				if (typeof ctx.inject === "function") {
					// 迟到注入：服务晚到也能挂上；宿主永远不给时 cordis 不会再调我们，画廊就停在旧布局。
					ctx.inject(["uiConversation"], (scope) => {
						installInlineGallery(scope, "ctx.inject");
					});
				} else {
					installInlineGallery(ctx, "ctx.get");
				}
				/* 0.5.0 真机诊断入口：DevTools 里敲 __dshComfyDiag() 就能看到「工具卡/画廊渲染器到底
				   注册上没有、uiConversation 可不可见、最后一张 TTS 卡挂在哪个 callId」——比读源码猜快，
				   也不往正常控制台刷屏。 */
				/* 0.7.7 真机诊断：客户端挂载时先报一次「我是哪个版本」，服务端 GET /comfyui/client-report
				   就能区分「新包没装上 / 宿主还在跑旧 bundle」与「新包装上了但 File.type 仍不对」。 */
				try {
					reportClient({
						kind: "boot",
						version: CLIENT_DIAG_VERSION,
						note: typeof navigator === "object" && navigator ? String(navigator.userAgent).slice(0, 240) : "",
					});
				} catch {
					// 诊断失败不影响插件
				}
				try {
					const keysOf = (key) => {
						try {
							const rows = typeof slots.entriesOfSlot === "function" ? slots.entriesOfSlot(key) : [];
							return Array.isArray(rows)
								? rows.map((entry) => entry?.options?.key ?? entry?.options?.id ?? "?")
								: [];
						} catch {
							return [];
						}
					};
					window.__dshComfyDiag = () => ({
						version: CLIENT_DIAG_VERSION,
						toolviewKeys: keysOf("tool.call.toolview"),
						chatNodeKeys: keysOf("conversation.chat.node"),
						dockKeys: keysOf("conversation.composer.dock"),
						uiConversationVisible: !!(
							typeof ctx.get === "function" ? ctx.get("uiConversation") : ctx.uiConversation
						),
						inlineGalleryRegistered: inlineGalleryReady(),
						lastTtsCard: window.__dshComfyLastTtsCard ?? null,
						lastTtsError: window.__dshComfyTtsCardError ?? null,
						ttsFormMatch: window.__dshComfyTtsFormMatch ?? 0,
						ttsFormBuild: window.__dshComfyTtsFormBuild ?? 0,
						ttsFormLastMatchType: window.__dshComfyTtsFormLastMatchType ?? null,
						lastTtsFormNode: window.__dshComfyLastTtsFormNode ?? null,
					});
				} catch {
					// 诊断入口失败不影响插件本身
				}
			},
		};
	},
});
