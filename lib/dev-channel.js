/* 0.9.8 需求⑤（t6）：「开发通道」(dev channel)。
 *
 * 这是一条【只在仓库开发环境里存在】的只读通道：判据只有一枚 —— 包目录（index.js 同目录，即 BUNDLE_DIR）
 * 下有没有 `dev/channel.json`。生产包不带 dev/（package.json 的 `files` 是白名单，里面没有 dev），
 * ts 测试的临时复制包也只复制 index.js + lib/ + client/（看不到 dev/），所以两种形态下这条通道
 * 都是【关】的，插件行为与 0.9.7 完全一致：readDevChannel 回 { enabled:false }，两个 with* 包装器
 * 原样把传进来的 store 还回去，一个字节都不改。
 *
 * 三条硬语义（用户 m00246 的裁定，逐条对应 tests/verify-dev-channel.mjs）：
 *   1) 分类清单由配置文件写死：本轮 edit 只有一条 image_minimax_h3_image_edit（用户已上传的【非 _home、
 *      可设宽高】minimaxH3 版），其余分类【显式空数组 + kindNotes 写「待用户补充」】。本模块不去工作区
 *      找替代、也不会擅自补别的分类的夹具。
 *   2) 只读：list()/get()/graphOf()/getSkill() 这些读路径把内置副本叠在 store 上（同名时开发通道优先）；
 *      save()/remove()/updateMeta()/renameEntry()/putSkill()/delSkill() 命中开发通道条目一律拒 ——
 *      拒之前一个写盘动作都没有，store/index.json 与 dev/ 下的文件都不动。两种姿势（一种都不写盘）：
 *        · save / renameEntry / putSkill → 抛 DevChannelReadOnlyError：这三条路由（/workflows/save :971、
 *          /workflows/rename :1281、/workflows/skill :1386）自带 try/catch，而它认 WorkflowValidationError 这个基类
 *          ⇒ 面板收到 400 + 下面那句只读说明，不是 500 的陌生错误。
 *        · remove / updateMeta / delSkill → 回 store 自己的哨兵并写一行插件日志：remove 回 false（delete 路由
 *          先查 isDevChannelEntry ⇒ 回 400 + 只读说明，而不是 404「no stored workflow」），
 *          updateMeta 回 null（/workflows/order :1236 因此把这一行记进 ignored），delSkill 回
 *          { found:true, deleted:false }（条目确实在，但它按设计没有技能，比谎称「没这条目」准确）。
 *      后一组刻意不抛：/workflows/order 是【批量】调用（拖动排序会把这一 kind 全部可见条目——包括开发通道那条——
 *      一次性发来），在那儿抛会把「一行只读」炸成「整次排序失败」；哨兵让拒绝只落在这一行上。
 *      所以「设置页里把同名条目删掉」删的只是用户 store 那一格，开发通道那份照旧可用（验收 3）。
 *   3) 叠加而非替换：store 自己的条目照常可见、可删、可改（守卫只认开发通道条目的名字）。
 *   4) 对模型隐藏：comfy_inspect / 工作流目录段 / 技能与中文透传清单都过滤 source="dev"；
 *      自动选型（★ 默认、提示词点名）不选 dev 条目，只有该分类用户 store 为空时 pickWorkflow 才回退到它，
 *      显式传入开发通道条目名仍可执行（本地执行兜底）。设置页照旧显示只读徽标。
 *
 * baseUrl 的默认层也在这一层（withDevBaseUrl）：裁决序仍是【settings.json 显式值 > profile Config > 开发通道默认】
 * —— 开发通道只补在最后那一档，绝不盖掉用户已经存下的 baseUrl（用户裁定：显式设置优先）。
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { sanitizeEntrySettings } from "./settings.js";
import {
	DEFAULT_ORDER_BASE,
	NAME_RE,
	WorkflowValidationError,
	WORKFLOW_KINDS,
	isApiGraph,
	multiImageEntryFields,
	normalizeTags,
	orderEntries,
	sanitizeBypassMeta,
	sanitizeChainMeta,
	sanitizeInpaintMaskMeta,
} from "./workflows.js";

/** 开发通道目录名（相对 BUNDLE_DIR）。生产包里没有这一格 ⇒ 通道关。 */
export const DEV_DIR_NAME = "dev";
/** 开发通道配置文件名（相对 DEV_DIR_NAME）。这一枚文件的存在【就是】开关，没有用户设置项。 */
export const DEV_CHANNEL_FILENAME = "channel.json";
/** 用户裁定的开发默认 ComfyUI 地址（只在 settings.json 与 profile Config 都没给 baseUrl 时兜底）。 */
export const DEV_BASE_URL_DEFAULT = "http://127.0.0.1:8188";
/** 配置文件的格式版本；读到比本版高的 schema 只告警，不崩（前向兼容）。 */
export const DEV_CHANNEL_SCHEMA = 1;

/**
 * 抛这一枚的路由都有本地 try/catch（save / rename / skill），所以它继承 WorkflowValidationError 是有意的：
 * lib/routes/workflows.js 认这个基类 ⇒ 回答 400 并原样带上下面这句「只读」说明，而不是 500 的陌生错误。
 * 语义仍是「只读」而不是「参数不对」：`readOnly` 旗标留给调用方分支用。
 */
export class DevChannelReadOnlyError extends WorkflowValidationError {
	constructor(message) {
		super(message);
		this.name = "DevChannelReadOnlyError";
		this.readOnly = true;
	}
}

/** 开发通道目录与配置文件的绝对路径（只拼路径，不碰盘）。 */
export function devChannelPaths(bundleDir) {
	const devDir = join(bundleDir, DEV_DIR_NAME);
	return { devDir, channelPath: join(devDir, DEV_CHANNEL_FILENAME) };
}

function parseJsonFile(path) {
	try {
		const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { value: null, error: "not a JSON object" };
		return { value: parsed, error: null };
	} catch (error) {
		return { value: null, error: error instanceof Error ? error.message : String(error) };
	}
}

/** 条目自带的 file 必须是 dev/ 目录内的相对路径（绝对路径、`..` 逃逸、指向通道外一律拒）。 */
function devGraphPath(devDir, file) {
	if (typeof file !== "string" || file === "" || isAbsolute(file)) return null;
	const abs = resolve(devDir, file);
	const inside = abs === devDir || abs.startsWith(devDir + sep) || abs.startsWith(devDir + "/");
	return inside ? abs : null;
}

/**
 * 把配置里的一行条目记录洗成【与 lib/workflows.js 的 toMeta 同形】的 meta：
 * 键名、默认值、条件展开都照 store 的读法（消费方按同一份形状读，不会在这里多出一个键）。
 * skill 一律置 null —— 用户裁定开发通道条目不得含 skill 路径（技能是用户资产，不该由仓库夹具冒充）。
 * 返回 { meta, warnings } —— 校验不过时 meta 为 null，warnings 逐条说明这一行为什么被丢掉。
 */
function devMetaFromRow(devDir, row, position, log) {
	const warnings = [];
	if (row === null || typeof row !== "object" || Array.isArray(row)) return { meta: null, warnings: ["entry must be an object"] };
	const name = typeof row.name === "string" ? row.name : "";
	if (!NAME_RE.test(name)) return { meta: null, warnings: [`entry name ${JSON.stringify(row.name)} must match ${NAME_RE}`] };
	if (!WORKFLOW_KINDS.includes(row.kind)) return { meta: null, warnings: [`entry "${name}" has an unknown kind ${JSON.stringify(row.kind)} — ignored`] };
	const abs = devGraphPath(devDir, row.file);
	if (abs === null) return { meta: null, warnings: [`entry "${name}" file ${JSON.stringify(row.file)} must be a path inside the dev/ dir`] };
	if (!existsSync(abs)) return { meta: null, warnings: [`entry "${name}" has no graph file at ${abs} — 开发通道夹具缺失`] };
	const parsed = parseJsonFile(abs);
	if (parsed.error !== null) return { meta: null, warnings: [`entry "${name}" graph ${abs} is not valid JSON: ${parsed.error}`] };
	if (!isApiGraph(parsed.value)) return { meta: null, warnings: [`entry "${name}" graph ${abs} is not a ComfyUI API-format graph — ignored`] };
	if (row.skill !== undefined && row.skill !== null && row.skill !== "") {
		warnings.push(`entry "${name}" carries a skill path (${JSON.stringify(row.skill)}) — 开发通道条目不带技能，已按无技能读`);
	}
	/* 图的真实多图能力以图为准（store 保存期也是从图推的）：配置里写没写都按图复核一遍，
	   这样「夹具被手改」不会被一个陈旧的 imageSlotMax 蒙混过去。 */
	const fields = multiImageEntryFields(parsed.value, row.kind);
	return {
		meta: {
			name,
			kind: row.kind,
			file: row.file,
			defaults: row.defaults !== null && typeof row.defaults === "object" && !Array.isArray(row.defaults) ? row.defaults : {},
			bindings: Array.isArray(row.bindings) ? row.bindings : [],
			updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : "",
			tags: normalizeTags(row.tags),
			order: Number.isFinite(row.order) ? row.order : DEFAULT_ORDER_BASE + position,
			skill: null,
			settings: sanitizeEntrySettings(row.settings, row.kind, log ?? null),
			rewriteBypass: sanitizeBypassMeta(row.rewriteBypass),
			...(fields.multiImageInput
				? { multiImageInput: true, imageSlotMax: Number.isInteger(row.imageSlotMax) && row.imageSlotMax >= 1 ? row.imageSlotMax : fields.imageSlotMax }
				: {}),
			...(() => {
				const chain = sanitizeChainMeta(row.outpaintChain);
				return chain === null ? {} : { outpaintChain: chain };
			})(),
			...(() => {
				const mask = sanitizeInpaintMaskMeta(row.inpaintMask);
				return mask === null ? {} : { inpaintMask: mask };
			})(),
		},
		warnings,
	};
}

/**
 * 读开发通道配置。【文件不存在 = 通道关】，这是生产包的正常形态，所以那种情况下安静返回
 * { enabled:false, source:"absent" }，连日志都不写（用户不该在正式安装里看到 dev 的噪音）。
 * 文件在但坏掉 ⇒ enabled:false + source:"invalid" + warnings，逐条 warn：
 * 宁可退回「与 0.9.7 一致」的正常形态，也不让一份坏夹具把插件的 store 层整个换掉。
 * @returns {{ enabled: boolean, source: "file"|"absent"|"invalid", devDir: string, channelPath: string,
 *   baseUrl: string, entries: object[], names: string[], kindCounts: Record<string, number>,
 *   kindNotes: Record<string, string>, warnings: string[] }}
 */
export function readDevChannel(bundleDir, { log = console } = {}) {
	const { devDir, channelPath } = devChannelPaths(bundleDir);
	const blank = {
		enabled: false,
		source: "absent",
		devDir,
		channelPath,
		baseUrl: "",
		entries: [],
		names: [],
		kindCounts: Object.fromEntries(WORKFLOW_KINDS.map((kind) => [kind, 0])),
		kindNotes: {},
		warnings: [],
	};
	if (!existsSync(channelPath)) return blank;
	const parsed = parseJsonFile(channelPath);
	const warn = (line) => {
		log?.warn?.(`[comfyui] 开发通道 ${channelPath}: ${line}`);
	};
	if (parsed.error !== null) {
		warn(`配置读不出来（${parsed.error}）⇒ 本轮开发通道不启用`);
		return { ...blank, source: "invalid", warnings: [`config unreadable: ${parsed.error}`] };
	}
	const config = parsed.value;
	const warnings = [];
	if (Number.isFinite(config.schema) && config.schema > DEV_CHANNEL_SCHEMA) {
		warnings.push(`config schema ${config.schema} is newer than this build understands (${DEV_CHANNEL_SCHEMA})`);
	}
	const baseUrl = typeof config.baseUrl === "string" && /^https?:\/\//i.test(config.baseUrl) ? config.baseUrl.replace(/\/+$/, "") : "";
	if (baseUrl === "") warnings.push("config baseUrl missing or not an http(s) URL — 开发通道不提供 baseUrl 默认层");
	const rows = Array.isArray(config.entries) ? config.entries : [];
	if (!Array.isArray(config.entries)) warnings.push("config entries must be an array");
	const metas = [];
	const seen = new Set();
	rows.forEach((row, position) => {
		const { meta, warnings: rowWarnings } = devMetaFromRow(devDir, row, position, log);
		warnings.push(...rowWarnings);
		if (meta === null) return;
		if (seen.has(meta.name)) {
			warnings.push(`duplicate dev entry "${meta.name}" — 只取先出现的那一条`);
			return;
		}
		seen.add(meta.name);
		metas.push(meta);
	});
	/* kinds / kindNotes：分类清单由配置【显式写出来】，空分类也要在 kindNotes 里留话，
	   这样「这一类是有意留空」和「这一类忘了写」在配置里看得见、在测试里钉得住。 */
	const declared = config.kinds !== null && typeof config.kinds === "object" && !Array.isArray(config.kinds) ? config.kinds : null;
	if (declared === null) warnings.push("config kinds map missing — 分类清单没写（本轮只按 entries 记账）");
	const kindNotes = config.kindNotes !== null && typeof config.kindNotes === "object" && !Array.isArray(config.kindNotes) ? config.kindNotes : {};
	if (declared !== null) {
		for (const kind of WORKFLOW_KINDS) {
			if (!Object.hasOwn(declared, kind)) warnings.push(`config kinds 里没有 ${kind} 这一类 —— 用户裁定要【显式留空】，请写 [] 并补 kindNotes`);
		}
		for (const [kind, names] of Object.entries(declared)) {
			if (!WORKFLOW_KINDS.includes(kind)) {
				warnings.push(`config kinds 里的 ${JSON.stringify(kind)} 不是已知分类 — ignored`);
				continue;
			}
			const list = Array.isArray(names) ? names : [];
			if (!Array.isArray(names)) warnings.push(`config kinds.${kind} 必须是数组（空分类写 []）`);
			for (const n of list) {
				const hit = metas.find((meta) => meta.name === n);
				if (!hit) warnings.push(`config kinds.${kind} 声明了 "${n}"，但 entries 里没有这一条（或它被丢掉了）`);
				else if (hit.kind !== kind) warnings.push(`条目 "${n}" 的 kind 是 ${hit.kind}，却登记在 kinds.${kind} 下`);
			}
		}
	}
	const ordered = orderEntries(metas);
	const kindCounts = Object.fromEntries(WORKFLOW_KINDS.map((kind) => [kind, ordered.filter((meta) => meta.kind === kind).length]));
	const notedKinds = new Set(ordered.map((meta) => meta.kind));
	for (const kind of notedKinds) if (typeof kindNotes[kind] !== "string") warnings.push(`kindNotes 没给有条目的 ${kind} 这一类留话`);
	for (const kind of WORKFLOW_KINDS) {
		if (kindCounts[kind] === 0 && typeof kindNotes[kind] !== "string") warnings.push(`分类 ${kind} 是空的，kindNotes 里要写清（例如「待用户补充」）`);
	}
	const enabled = ordered.length > 0;
	if (!enabled) warnings.push("没有一条可用的开发通道条目 ⇒ 本轮不启用");
	const channel = {
		enabled,
		source: enabled ? "file" : "invalid",
		devDir,
		channelPath,
		baseUrl,
		entries: ordered,
		names: ordered.map((meta) => meta.name),
		kindCounts,
		kindNotes,
		warnings,
	};
	for (const line of warnings) warn(line);
	return channel;
}

/** apply() 日志用的一行摘要（只讲启用/关闭与条数，不念全量元数据）。 */
export function devChannelSummary(channel) {
	if (!channel?.enabled) return "开发通道：未启用（没有 dev/channel.json，行为与生产包一致）";
	const perKind = WORKFLOW_KINDS.filter((kind) => (channel.kindCounts?.[kind] ?? 0) > 0).map((kind) => `${kind}=${channel.kindCounts[kind]}`).join(" ");
	const emptyKinds = WORKFLOW_KINDS.filter((kind) => (channel.kindCounts?.[kind] ?? 0) === 0).join("/");
	return `开发通道：已启用（${channel.channelPath}；条目 ${channel.entries.length}${perKind ? ` [${perKind}]` : ""}${emptyKinds ? `；空分类 ${emptyKinds}` : ""}${channel.baseUrl ? `；baseUrl 默认 ${channel.baseUrl}` : ""}；只读，不写回 store)`;
}

function readOnlyMessage(methodName, name, channel) {
	return `开发通道条目 "${name}" 是仓库内置的只读副本（${channel.channelPath}），不能通过 ${methodName}() 改写、改名或删除 —— 要改请在 dev/ 里改那份夹具，或换个名字存进用户 store；store 里的同名条目会被开发通道条目遮住（见 dev/README.md）`;
}

/**
 * 把开发通道叠在 workflow store 上。通道关 ⇒ 【原对象原样返回】（生产包/无 dev 配置的形态零变化）。
 * 叠加规则：同名时开发通道优先（list/get/graphOf 都读内置副本），store 其余条目照常可见可写。
 * 写路径只守卫开发通道条目的名字：命中就拒，且【先拒后转发】—— 一次写盘都不会发生。
 * 抛 / 哨兵两种姿势的分工见文件头第 2 条（save / renameEntry / putSkill 抛；remove / updateMeta / delSkill 回哨兵）。
 */
export function withDevWorkflowStore(store, channel, { log = console } = {}) {
	if (!channel || channel.enabled !== true) return store;
	const byName = new Map(channel.entries.map((meta) => [meta.name, meta]));
	const isDev = (name) => (typeof name === "string" ? byName.get(name) ?? null : null);
	/** 各写路径的「名字」在第几枚参数上：save 的第一参数是 {name,kind,graph,…} 对象，renameEntry 两头都要查。 */
	const namesOf = (methodName, args) => {
		if (methodName === "save") return [typeof args[0]?.name === "string" ? args[0].name : ""];
		if (methodName === "renameEntry") return [args[0], args[1]];
		return [args[0]];
	};
	const graphCache = new Map();
	const devGraph = (meta) => {
		if (graphCache.has(meta.name)) return graphCache.get(meta.name);
		const abs = devGraphPath(channel.devDir, meta.file);
		let graph = null;
		if (abs !== null) {
			const parsed = parseJsonFile(abs);
			if (parsed.error !== null) log?.warn?.(`[comfyui] 开发通道条目 "${meta.name}" 的图读不出来 (${abs}): ${parsed.error}`);
			else if (!isApiGraph(parsed.value)) log?.warn?.(`[comfyui] 开发通道条目 "${meta.name}" 的图不是 API 格式 (${abs})`);
			else graph = parsed.value;
		} else {
			log?.warn?.(`[comfyui] 开发通道条目 "${meta.name}" 的 file ${JSON.stringify(meta.file)} 落在 dev/ 之外 —— 忽略`);
		}
		graphCache.set(meta.name, graph);
		return graph;
	};
	/** 抛姿势：调用点自带 try/catch（save / rename / skill 三条路由），面板因此收到 400 + 这句说明。 */
	const refusedThrow = (methodName) => (...args) => {
		for (const candidate of namesOf(methodName, args)) {
			if (isDev(candidate) !== null) throw new DevChannelReadOnlyError(readOnlyMessage(methodName, candidate, channel));
		}
		return store[methodName](...args);
	};
	/** 哨兵姿势：调用点按「没这东西」处理（delete 路由先认 dev 条目→400 只读；order→ignored；skill/delete→found:false），
	 *  批量路不会被一行只读炸掉；这里同时写一行插件日志，把「为什么这行没生效」留在诊断里。 */
	const refusedSentinel = (methodName, sentinel) => (...args) => {
		for (const candidate of namesOf(methodName, args)) {
			if (isDev(candidate) !== null) {
				log?.warn?.(`[comfyui] ${methodName}("${candidate}") 被拒：${readOnlyMessage(methodName, candidate, channel)}`);
				return typeof sentinel === "function" ? sentinel() : sentinel;
			}
		}
		return store[methodName](...args);
	};
	const overlay = {
		/* dir / indexPath 仍指用户 store：路由与回执拿它们做展示与落点，开发通道不该把「数据在哪」这条事实改掉。 */
		dir: store.dir,
		indexPath: store.indexPath,
		list: () => orderEntries([...store.list().filter((meta) => isDev(meta?.name) === null), ...channel.entries]),
		get: (name) => isDev(name) ?? store.get(name),
		graphOf: (name) => {
			const meta = isDev(name);
			return meta === null ? store.graphOf(name) : devGraph(meta);
		},
		getSkill: (name) => (isDev(name) === null ? store.getSkill(name) : null),
		save: refusedThrow("save"),
		renameEntry: refusedThrow("renameEntry"),
		putSkill: refusedThrow("putSkill"),
		remove: refusedSentinel("remove", false),
		updateMeta: refusedSentinel("updateMeta", null),
		/* 条目存在、但它没有技能可删（开发通道条目一律 skill:null）⇒ 照 store 自己的形状回话，
		   既不谎报「删掉了」，也不让这一行去动 store 的 skills/ 目录。 */
		delSkill: refusedSentinel("delSkill", () => ({ found: true, deleted: false })),
		/* 技能文件的读写是 store 级的（skills/ 目录），不针对某一条目名 ⇒ 原样转给 store；
		   开发通道条目本来就没有 skill，这条路不会被它引到 dev/ 里。 */
		listSkillFiles: () => store.listSkillFiles(),
		readSkillFile: (path) => store.readSkillFile(path),
		putSkillFile: (path, text) => store.putSkillFile(path, text),
		absOf: (file) => store.absOf(file),
		/* 让调用方能看见自己拿到的是叠加视图（回执/诊断用；不是 store 的既有键，故只这一个）。 */
		devChannel: { channelPath: channel.channelPath, entries: channel.entries.map((meta) => ({ name: meta.name, kind: meta.kind })) },
	};
	return overlay;
}

/** 某个名字是不是叠加视图里的开发通道只读条目（生产 store 没有 devChannel 键 ⇒ 恒 false）。 */
export function isDevChannelEntry(store, name) {
	const entries = store?.devChannel?.entries;
	return Array.isArray(entries) && typeof name === "string" && entries.some((meta) => meta?.name === name);
}

/** 面板/路由给开发通道只读条目的统一说明（删除、改名、改写都指向同一份夹具）。 */
export function devChannelReadOnlyMessage(store, name, action = "删除") {
	const channelPath = store?.devChannel?.channelPath ?? "dev/channel.json";
	return `开发通道条目 "${name}" 是仓库内置的只读副本（${channelPath}），不能在设置页${action}或改写 —— 要改请在 dev/ 里改那份夹具，或换个名字存进用户 store；store 里的同名条目会被开发通道条目遮住（见 dev/README.md）`;
}

/**
 * baseUrl 的开发通道默认层（用户裁定：开发通道启用且用户没在 settings.json 里显式设 baseUrl 时，默认走本机 8188；
 * 用户显式存过的值【永远优先】，所以这一层只插在 profile Config 之前，不盖 settings.json）：
 *   settings.json 显式值 > 开发通道默认 > profile Config > ""。
 * 通道关或配置没给 baseUrl ⇒ 【原对象原样返回】。其余解析器与属性全部原样转给真 store，
 * 所以设置页的读写、超时档、张数档走的还是同一份 settings.json —— 只改 baseUrl 这一条的兜底值。
 * （照 lib/settings.js:1040 的同一条裁决式重写，只是把 channel.baseUrl 塞在 configBaseUrl 前面。）
 */
export function withDevBaseUrl(store, channel) {
	if (!channel || channel.enabled !== true || channel.baseUrl === "") return store;
	// 普通对象字面量而不是 Object.create(null)：调用方里有 `hasOwnProperty` / in 的用法，别把原型链抽掉。
	const wrapped = {};
	for (const key of Object.keys(store)) {
		const value = store[key];
		wrapped[key] = typeof value === "function" ? value.bind(store) : value;
	}
	wrapped.resolveBaseUrl = (configBaseUrl) => store.readStored()?.baseUrl || channel.baseUrl || configBaseUrl || "";
	return wrapped;
}
