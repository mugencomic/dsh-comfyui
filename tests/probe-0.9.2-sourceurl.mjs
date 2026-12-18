/* probe-0.9.2-sourceurl.mjs — 0.9.2 T1 勘探探针（不进闸门）
   问题 ④「预览表画布里原图不渲染」的服务端那一半：board 载荷里的 source.url 由
   lib/routes/outpaint.js 的 outpaintSourceUrl 铸（:221），它的规则是
   「image 不是绝对路径 → null」+「扩展名不在白名单 / 不在盘上 / 不是常规文件 / >32MiB → null」。
   sourceUrl 为 null 时 lib/outpaint.js:2024 把 source.url 写成 null，
   卡片那侧 outpaintSourceImgPropsOf（client/index.js:9893）要求 sourceUrl 非空，于是只留「原图」占位。
   跑法：node tests/probe-0.9.2-sourceurl.mjs
   只读 lib/routes/outpaint.js 与仓库里的样例图，不改任何产品文件。
   〔0.9.2 收口（I1）〕只补口径、不改跑法：这张表打的是 outpaintSourceUrl() 铸票器【本身】的规则，
   board 路由那半边的「两套口径」已按 ④ 修掉（见文件末尾的要点），里面引的旧行号是 T1 当时的快照。 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const routes = await import(pathToFileURL(join(ROOT, "lib", "routes", "outpaint.js")).href);
const { outpaintSourceUrl, OUTPAINT_SOURCE_MIME_BY_EXT, OUTPAINT_SOURCE_MAX_BYTES, OUTPAINT_SOURCE_ROUTE_PATH } = routes;

console.log(`路由常量：${OUTPAINT_SOURCE_ROUTE_PATH}`);
console.log(`扩展名白名单：${[...OUTPAINT_SOURCE_MIME_BY_EXT.keys()].join(" ")}`);
console.log(`字节上限：${OUTPAINT_SOURCE_MAX_BYTES} (${OUTPAINT_SOURCE_MAX_BYTES / 1024 / 1024} MiB)`);

const PNG = join(ROOT, "tests", "fixtures", "hourglass-root-sample.png");
const MD = join(ROOT, "docs", "0.9.x-backlog.md");
const MISSING = join(ROOT, "nope", "does-not-exist.png");

const show = (label, arg) => {
	const url = outpaintSourceUrl({ image: arg, sessionId: "sess-1", cwd: ROOT });
	console.log(`${label}\n    image=${JSON.stringify(arg)}\n    → source.url = ${url === null ? "null（卡片只能留「原图」占位）" : url}`);
};

show("① 工具/模型常给的形式：资产相对路径（assets/… 或裸文件名）", "assets/in.png");
show("② 同上，裸文件名", "spacefighter_00100_clean.png");
show("③ 绝对路径 + 盘上真有 + 扩展名收（应当铸出票）", PNG);
show("④ 绝对路径但扩展名不在白名单（.md）", MD);
show("⑤ 绝对路径但不在盘上", MISSING);
show("⑥ 空串 / null", "");
show("⑦ 相对但确实指向盘上的样例图（board 路由 :549 会 resolve 它来读尺寸，:586 却不铸票）", join("tests", "fixtures", "hourglass-root-sample.png"));

console.log("\n0.9.1 当时的要点（本探针就是为它写的）：board 路由对同一个 image 值用两套口径 —— 读尺寸那侧 `const abs = resolve(imagePath)`（相对路径按进程 CWD 拼，拼不到就 404），铸票那侧 `outpaintSourceUrl({ image: imagePath, … })` 却要求 isAbsolute ⇒ 要么整表 404，要么尺寸正常但 source.url=null ⇒ ④ 的「灰块占位」。");
console.log("→ 0.9.2 已修（④ 的服务端半边）：board 路由把 imagePath 先 resolve 成一颗绝对路径，同一颗用于 existsSync / readImageSizeFromPath / 404 文案与 sourceUrl（lib/routes/outpaint.js:558 / :560-563 / :598）⇒ 上面那两套口径在 board 路不再存在。");
console.log("→ 上面那张表仍是刻意保留的对照：相对名直接喂给铸票器照样 null，只是路由在喂之前已经 resolve 过了。真机究竟命中哪一条（source.url 仍 null 还是字节取不到）未定，见 docs/0.9.2-verify.md §6 / §7。");
