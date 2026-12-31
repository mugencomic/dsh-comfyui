#!/usr/bin/env node
/* tests/verify-1.0.3-client-general-settings.mjs — 1.0.3 需求⑥（客户端）：通用设置分页「允许大模型读取生成图片」开关，默认开。
 *
 * 需求原文（用户）：通用设置加一个开关「允许大模型读取生成图片」，默认开启；关掉后，生成图片的回执里提醒模型不要读取图片。
 * 契约（docs/1.0.3-recon.md §6）：设置键 allowReadImages，服务端解析 stored.allowReadImages !== false ⇒ 开；
 *   客户端 GET /comfyui/settings 读信封、POST /comfyui/settings 只发这一键；信封里没这个键 ⇒ 按默认「开」显示（绝不显示成关）；
 *   不新开分页，挂在通用页（GeneralPanel）；保存失败要说清、不假装保存成功。
 * 手法：源码钉（挂载点 / 诊断键 / 键名 / 文案）+ 用一枚最小 hook 运行时真渲染组件（useState/useEffect 真跑、fetch/POST 用桩）。
 * 运行: node tests/verify-1.0.3-client-general-settings.mjs → 末行 ALL PASS
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = readFileSync(join(HERE, "..", "client", "index.js"), "utf8");

let assertions = 0;
const failures = [];
const ok = (what, cond, extra = "") => {
	assertions += 1;
	if (cond !== true) {
		const where = [...String(new Error().stack || "").matchAll(/verify-1\.0\.3-client-general-settings\.mjs:(\d+)/g)][1];
		failures.push(`FAIL${where ? ` (line ${where[1]})` : ""}: ${what}${extra === "" ? "" : ` —— ${extra}`}`);
		console.error(failures[failures.length - 1]);
	}
};
const eq = (what, actual, expected) => ok(what, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
const has = (what, haystack, needle) => ok(what, typeof haystack === "string" && haystack.includes(needle), `缺 ${JSON.stringify(needle)}`);
const hasNot = (what, haystack, needle) => ok(what, typeof haystack === "string" && !haystack.includes(needle), `不该有 ${JSON.stringify(needle)}`);
const section = (title) => console.log(`\n== ${title}`);

const blockStart = CLIENT.indexOf("/* ---- 1.0.3 需求⑥");
const blockEnd = CLIENT.indexOf("/* ---- 0.9.5 #20（用户 m00001）：通用设置里的【两档作业时间窗】");
ok("模块级有一段需求⑥（…需求⑥ … 两档作业时间窗 之前）", blockStart > 0 && blockEnd > blockStart);
const BLOCK = CLIENT.slice(blockStart, blockEnd);

/* ---------- §1 挂载点：通用页，不新开分页 ---------- */
section("§1 挂载点：GeneralPanel 里多挂一行；TABS 不新增分页");
const generalStart = CLIENT.indexOf("function GeneralPanel(");
const generalEnd = CLIENT.indexOf("\n\t\tfunction ", generalStart + 1);
const GENERAL = CLIENT.slice(generalStart, generalEnd > generalStart ? generalEnd : generalStart + 8000);
ok("GeneralPanel 存在", generalStart > 0);
has("通用页挂了 h(ComfyAllowReadImagesRow)", GENERAL, "h(ComfyAllowReadImagesRow),");
eqJsonCount("…只挂一次", GENERAL.split("h(ComfyAllowReadImagesRow),").length - 1, 1);
has("既有「ComfyUI 保存副本」那一行仍在（紧挨着放，同族布尔开关）", GENERAL, "saveCopies");
const tabsAt = CLIENT.indexOf("const TABS = ");
const TABS_BLOCK = CLIENT.slice(tabsAt, tabsAt + 600);
hasNot("TABS 不新增分页", TABS_BLOCK, "allowReadImages");
hasNot("…没有为它新开「读取图片」页", TABS_BLOCK, "读取图片");

/* ---------- §2 源码钉：键名 / 文案 / 诊断键 ---------- */
section("§2 键名、文案与诊断键");
has("键名常量", BLOCK, 'COMFY_ALLOW_READ_IMAGES_KEY = "allowReadImages"');
has("开关标题（需求口径）", BLOCK, 'COMFY_ALLOW_READ_IMAGES_LABEL = "允许大模型读取生成图片"');
has("说明：关掉后回执提醒模型", BLOCK, "关掉后，插件会在四项生成工具的回执里提醒模型不要再对这一发的产物调用读取图片");
has("说明：生成图仍照常交付", BLOCK, "生成图仍照常交付给你看");
has("信封读法与服务端同口径（!== false ⇒ 开）", BLOCK, "stored[COMFY_ALLOW_READ_IMAGES_KEY] !== false");
has("开关诊断键 on|off", BLOCK, '"data-comfyui-allow-read-images": checked === true ? "on" : "off"');
has("复选框诊断键", BLOCK, '"data-allow-read-images": "1"');
has("未写过时按默认显示的标记", BLOCK, '"data-comfyui-allow-read-images-explicit"');
has("默认按「开」显示的说明字样", BLOCK, "（当前按默认：开）");
has("出错行诊断键", BLOCK, '"data-allow-read-images-note": "1"');
has("保存成功标记", BLOCK, '"data-allow-read-images-saved": "1"');
has("读走 GET /comfyui/settings 信封", BLOCK, '.fetch("/comfyui/settings"');
has("写只发这一键", BLOCK, 'jsonPostStatus("/comfyui/settings", { [COMFY_ALLOW_READ_IMAGES_KEY]: next })');
hasNot("不碰 saveCopies 那一行的键", BLOCK, '"saveCopies"');
hasNot("不把旧服务端的行为写死（400 还是忽略由服务端定）", BLOCK, "POST 会 400");

/* ---------- §3 纯函数 ---------- */
section("§3 comfyAllowReadImagesOf / comfyAllowReadImagesSaveNoteOf（纯函数）");
const P = new Function(`${BLOCK}\nreturn { comfyAllowReadImagesOf, comfyAllowReadImagesSaveNoteOf, COMFY_ALLOW_READ_IMAGES_KEY, COMFY_ALLOW_READ_IMAGES_LABEL, COMFY_ALLOW_READ_IMAGES_HINT };`)();
eq("键名", P.COMFY_ALLOW_READ_IMAGES_KEY, "allowReadImages");
eq("stored.allowReadImages=true ⇒ true", P.comfyAllowReadImagesOf({ stored: { allowReadImages: true } }), true);
eq("stored.allowReadImages=false ⇒ false", P.comfyAllowReadImagesOf({ stored: { allowReadImages: false } }), false);
eq("信封里没这个键 ⇒ null（调用方按默认「开」显示，不显示成关）", P.comfyAllowReadImagesOf({ stored: { saveCopies: true } }), null);
eq("stored 不是对象 ⇒ null", P.comfyAllowReadImagesOf({ stored: "x" }), null);
eq("载荷为 null ⇒ null，不抛", P.comfyAllowReadImagesOf(null), null);
eq("非布尔值（旧数据里的字符串 no）⇒ null，不当成 false", P.comfyAllowReadImagesOf({ stored: { allowReadImages: "no" } }), null);
eq("保存成功 ⇒ 空串（不啰嗦）", P.comfyAllowReadImagesSaveNoteOf({ ok: true, status: 200, data: {} }), "");
eq("HTTP 400 带原因 ⇒ 转述那句", P.comfyAllowReadImagesSaveNoteOf({ ok: false, status: 400, data: { error: "allowReadImages 只能是 true 或 false" } }), "没保存上（HTTP 400）：allowReadImages 只能是 true 或 false；这一键仍是上一次保存的值");
has("没拿到原因 ⇒ 有一句兜底", P.comfyAllowReadImagesSaveNoteOf({ ok: false, status: 500, data: null }), "服务端没收下这一键");
has("网络中断 ⇒ 说明仍是上一次的值", P.comfyAllowReadImagesSaveNoteOf(null), "上一次保存的值");

/* ---------- §4 最小 hook 运行时：真渲染组件 ---------- */
section("§4 真渲染 ComfyAllowReadImagesRow：默认开 → 读信封 → 拨动 → POST 体 / 失败回执");
function eqJsonCount(what, actual, expected) {
	eq(what, JSON.stringify(actual), JSON.stringify(expected));
}
/* 最小 React 桩：useState 按调用序号存值；useEffect 收集后在渲染后执行（带 cleanup）；setState 触发重渲染（同步、最多 20 次）。
   h() 只造 { tag, props, children } 树，用文本断言去读。 */
const mkRuntime = () => {
	const state = { slots: [], effects: [], cursor: 0, renders: 0, dirty: false };
	const React = {
		useState: (initial) => {
			const index = state.cursor;
			state.cursor += 1;
			if (!(index in state.slots)) state.slots[index] = typeof initial === "function" ? initial() : initial;
			const set = (value) => {
				const next = typeof value === "function" ? value(state.slots[index]) : value;
				if (!Object.is(next, state.slots[index])) {
					state.slots[index] = next;
					state.dirty = true;
				}
			};
			return [state.slots[index], set];
		},
		useEffect: (fn, deps) => {
			state.effects.push({ fn, deps });
		},
	};
	const h = (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat(Infinity) });
	const render = (Component) => {
		state.cursor = 0;
		state.effects = [];
		state.renders += 1;
		const tree = Component();
		const pending = state.effects;
		state.effects = [];
	for (const one of pending) {
		if (one.deps === undefined || one.deps.length === 0) {
			/* 真 React：[] 依赖只在挂载那次跑；本桩按「首次渲染」等同（没有 deps 变化那一层）。 */
			if (state.renders === 1) one.fn();
		}
	}
		return tree;
	};
	const flush = (Component) => {
		let tree = render(Component);
		let guard = 0;
		while (state.dirty && guard < 20) {
			state.dirty = false;
			guard += 1;
			tree = render(Component);
		}
		return tree;
	};
	return { React, h, render, flush, state };
};
const textOf = (node) => {
	if (node === null || node === undefined || node === false || node === true) return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (typeof node === "object" && node.tag) return textOf(node.children);
	return "";
};
const findAll = (node, pred) => {
	const out = [];
	const walk = (n) => {
		if (n === null || n === undefined || typeof n !== "object") return;
		if (Array.isArray(n)) {
			n.forEach(walk);
			return;
		}
		if (n.tag) {
			if (pred(n)) out.push(n);
			walk(n.children);
		}
	};
	walk(node);
	return out;
};
const mkWorld = ({ getPayload, post }) => {
	const runtime = mkRuntime();
	const fetchCalls = [];
	const posts = [];
	const windowStub = {
		fetch: (url, init) => {
			fetchCalls.push({ url, init });
			if (getPayload instanceof Error) return Promise.reject(getPayload);
			return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(getPayload) });
		},
	};
	const Component = new Function(
		"React",
		"h",
		"window",
		"jsonPostStatus",
		"labelStyle",
		`${BLOCK}\nreturn ComfyAllowReadImagesRow;`,
	)(
		runtime.React,
		runtime.h,
		windowStub,
		(path, body) => {
			posts.push({ path, body });
			return post(body);
		},
		{ color: "label" },
	);
	return { ...runtime, fetchCalls, posts, Component };
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

{
	const world = mkWorld({ getPayload: { stored: { saveCopies: true } }, post: () => Promise.resolve({ ok: true, status: 200, data: {} }) });
	const tree = world.flush(world.Component);
	const label = findAll(tree, (n) => n.props["data-comfyui-allow-read-images"] !== undefined)[0];
	const box = findAll(tree, (n) => n.props["data-allow-read-images"] === "1")[0];
	eq("首屏（信封还没回来）：开关为 on", label.props["data-comfyui-allow-read-images"], "on");
	eq("…勾选框 checked=true", box.props.checked, true);
	eq("…默认按「开」且标明是默认", label.props["data-comfyui-allow-read-images-explicit"], "0");
	has("…标题文案", textOf(label), "允许大模型读取生成图片");
	has("…默认说明字样", textOf(label), "（当前按默认：开）");
	await tick();
	const tree2 = world.flush(world.Component);
	const label2 = findAll(tree2, (n) => n.props["data-comfyui-allow-read-images"] !== undefined)[0];
	eq("信封里没有这一键（旧服务端 / 从没写过）⇒ 仍为 on（绝不显示成关）", label2.props["data-comfyui-allow-read-images"], "on");
	eq("…仍标明是默认", label2.props["data-comfyui-allow-read-images-explicit"], "0");
	eqJsonCount("GET 只打了一次", world.fetchCalls.length, 1);
	eq("GET 走 /comfyui/settings", world.fetchCalls[0].url, "/comfyui/settings");
}
{
	const world = mkWorld({ getPayload: { stored: { allowReadImages: false } }, post: () => Promise.resolve({ ok: true, status: 200, data: {} }) });
	world.flush(world.Component);
	await tick();
	const tree = world.flush(world.Component);
	const label = findAll(tree, (n) => n.props["data-comfyui-allow-read-images"] !== undefined)[0];
	const box = findAll(tree, (n) => n.props["data-allow-read-images"] === "1")[0];
	eq("信封说 false ⇒ 开关为 off", label.props["data-comfyui-allow-read-images"], "off");
	eq("…勾选框 checked=false", box.props.checked, false);
	eq("…标明是显式值（不再写「按默认」）", label.props["data-comfyui-allow-read-images-explicit"], "1");
	hasNot("…说明里去掉「按默认」字样", textOf(label), "按默认");
	/* 拨回开：POST 体只带这一键 */
	box.props.onChange({ target: { checked: true } });
	await tick();
	const tree2 = world.flush(world.Component);
	const box2 = findAll(tree2, (n) => n.props["data-allow-read-images"] === "1")[0];
	const saved = findAll(tree2, (n) => n.props["data-allow-read-images-saved"] === "1");
	eq("拨动后 POST 一次", world.posts.length, 1);
	eq("POST 走 /comfyui/settings", world.posts[0].path, "/comfyui/settings");
	eqJsonCount("POST 体只带 allowReadImages:true（补丁式，不整表覆盖）", world.posts[0].body, { allowReadImages: true });
	eq("…勾选框随之变 checked", box2.props.checked, true);
	eq("…保存成功有「已保存」标记", saved.length, 1);
	has("…用户能读到「已保存」", textOf(tree2), "已保存");
}
{
	const world = mkWorld({ getPayload: { stored: { allowReadImages: true } }, post: () => Promise.resolve({ ok: false, status: 400, data: { error: "allowReadImages（允许大模型读取生成图片）只能是 true 或 false" } }) });
	world.flush(world.Component);
	await tick();
	world.flush(world.Component);
	const box = findAll(world.flush(world.Component), (n) => n.props["data-allow-read-images"] === "1")[0];
	box.props.onChange({ target: { checked: false } });
	await tick();
	const tree = world.flush(world.Component);
	const note = findAll(tree, (n) => n.props["data-allow-read-images-note"] === "1");
	eq("服务端拒绝 ⇒ 有一行出错说明", note.length, 1);
	has("…转述服务端原因", textOf(note[0]), "只能是 true 或 false");
	has("…说明仍是上一次保存的值（不假装保存成功）", textOf(note[0]), "上一次保存的值");
	eqJsonCount("…没有「已保存」标记", findAll(tree, (n) => n.props["data-allow-read-images-saved"] === "1").length, 0);
}
{
	const world = mkWorld({ getPayload: { stored: { allowReadImages: true } }, post: () => Promise.reject(new Error("boom")) });
	world.flush(world.Component);
	await tick();
	const box = findAll(world.flush(world.Component), (n) => n.props["data-allow-read-images"] === "1")[0];
	box.props.onChange({ target: { checked: false } });
	await tick();
	const tree = world.flush(world.Component);
	const note = findAll(tree, (n) => n.props["data-allow-read-images-note"] === "1");
	eq("网络中断 ⇒ 有一行出错说明", note.length, 1);
	has("…说明是网络中断", textOf(note[0]), "网络中断");
}
{
	const world = mkWorld({ getPayload: new Error("ECONNREFUSED"), post: () => Promise.resolve({ ok: true, status: 200, data: {} }) });
	const tree = world.flush(world.Component);
	const label = findAll(tree, (n) => n.props["data-comfyui-allow-read-images"] !== undefined)[0];
	eq("GET 还没回来：开关为 on", label.props["data-comfyui-allow-read-images"], "on");
	await tick();
	const tree2 = world.flush(world.Component);
	const label2 = findAll(tree2, (n) => n.props["data-comfyui-allow-read-images"] !== undefined)[0];
	eq("GET 失败：开关仍为 on（读不到 ≠ 关）", label2.props["data-comfyui-allow-read-images"], "on");
	const note = findAll(tree2, (n) => n.props["data-allow-read-images-note"] === "1");
	eq("…有一行说明「读不到当前设置」", note.length, 1);
	has("…说明按默认「开」显示", textOf(note[0]), "按默认「开」显示");
}

console.log(`\n${failures.length === 0 ? "ALL PASS" : "FAILED"} (${assertions} assertions, ${failures.length} failures)`);
process.exit(failures.length === 0 ? 0 : 1);
