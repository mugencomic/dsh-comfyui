#!/usr/bin/env node
/* verify-0.9.9-upscale.mjs — 0.9.9 需求②（comfy_upscale）专项验证的**汇总入口**。
   实现侧把判据拆成两套（服务端契约 verify-0.9.9-upscale-server.mjs：kind 注册、autoBind 新规则与
   R6/R7 守卫、开发通道范例与内联自定义节点夹具的形状、换算内核、settings 三把门与独立 mp 窗、runtime 的 upscale-target
   真跑、无抽数、回执事实行；客户端契约 verify-0.9.9-upscale-ui.mjs：页签与名单、无抽数表、目标分辨率
   控件与档位、词表分支、条目设置读写），这一枚只把它们跑齐并汇总退出码。
   刻意【一条断言也不在这里重写】—— 判据与负控都在那两套里，本 runner 只保证「专项清单一次跑完、
   任一红就非零」，这样发版前的 upscale 专项门要么指这一枚、要么指那两套，两者等价。
   为什么 spawn 而不是 import：那两套各自用 process.exitCode 表达结论、各自 mkdtemp 与 rmSync 自己的
   临时目录，同进程 import 会让两轮的 setSettingsStore 与临时目录生命周期互相踩；子进程最干净。
   为什么 stdio: "inherit"：受限 shell 里 spawn 抓子进程 stdio 会 EPERM（t26 现场撞到过，见
   tests/verify-0.9.6-inpaint-tool.mjs 的头注）⇒ 子套件的输出直接落到本进程控制台，runner 只取 exit code。
   运行: node tests/verify-0.9.9-upscale.mjs → 两套各自末行 PASS/FAIL 照打，本枚汇总；任一红 ⇒ exit 1。 */
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/* 名单就是这两套；新增专项套件就在这里加一行，别把断言搬到 runner 里。 */
const SUITES = ["verify-0.9.9-upscale-server.mjs", "verify-0.9.9-upscale-ui.mjs"];

const red = [];
for (const name of SUITES) {
	const path = join(ROOT, "tests", name);
	const child = spawnSync(process.execPath, [path], { cwd: ROOT, stdio: "inherit" });
	if (child.error) {
		red.push(`${name}（spawn 失败：${child.error.message}）`);
		continue;
	}
	if (child.status !== 0) {
		/* 子进程自己已经打印过失败明细；这里只把结论收进汇总，不重复、不吞。 */
		red.push(`${name}（exit ${child.status === null ? `signal ${child.signal}` : child.status}）`);
	}
}
console.log(red.length === 0 ? `verify-0.9.9-upscale: ${SUITES.length} 套专项全绿` : `verify-0.9.9-upscale: FAILED ${red.length}/${SUITES.length} → ${red.join("；")}`);
process.exitCode = red.length === 0 ? 0 : 1;
