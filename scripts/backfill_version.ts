/**
 * 一次性脚本：给「上线前就推进过、manifest 没有 version」的需求补版本号。
 *
 * 背景：`version` 是版本池推进时才写入的字段（promoteToVersion），
 * 在此之前推进的需求（现网 `知识库/需求池/待发布/` 那 6 条）没有它，
 * 于是「版本内需求」「能否完成版本」都算不到它们 —— 版本会永远差几条。
 *
 * 用法（在工作区根执行）：
 *   node --experimental-strip-types .pi/git/gitee.com/suveng/pi-feishu-bridge/scripts/backfill_version.ts          # 预演
 *   node --experimental-strip-types .../backfill_version.ts --apply                                              # 落盘（先备份）
 *   ... --version 1.3.6 --ids R-a,R-b                                                                             # 自定义清单
 *
 * 安全：--apply 前会把要改的 manifest 原样复制到 `知识库/需求池/.backup/<时间戳>/`，
 * 改错可以整目录拷回去；缺失的需求只提示不报错（上线过程中可能已经被归档）。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../src/feishu/atomic.ts";
import { ACTIVE_STAGE_DIRS } from "../src/feishu/release-tasks.ts";
import { ensureVersion } from "../src/feishu/versions.ts";

/** 现网实测的 6 条：都在 待发布/ 且 manifest 只有 stage，没有 version（2026-12-02 核实） */
export const DEFAULT_BACKFILL_IDS = [
  "R-20261128-最近礼物过滤失效礼物",
  "R-20261129-充值失败善后与防重",
  "R-20261130-H5资源错误兜底收口",
  "R-20261130-好友列表分页与商城选人修复",
  "R-20261130-移除调试HUD",
  "R-20261201-云汇支付方式按国家币种配置",
];

export type BackfillRow = {
  id: string;
  /** 找到它的阶段目录；找不到为 undefined */
  stage?: string;
  /** 改之前的 version（空串=没有） */
  before: string;
  changed: boolean;
  note?: string;
};

export function backfillVersion(
  poolRoot: string,
  input: { ids?: string[]; version: string; apply?: boolean; now?: Date } ,
): { rows: BackfillRow[]; backedUpTo?: string } {
  const ids = input.ids && input.ids.length > 0 ? input.ids : DEFAULT_BACKFILL_IDS;
  const now = input.now ?? new Date();
  const rows: BackfillRow[] = [];
  let backedUpTo: string | undefined;
  if (input.apply) {
    // 版本表里没有这个版本就先登记，否则补完 version 也点不了「完成版本」
    ensureVersion(poolRoot, input.version, now);
    backedUpTo = join(poolRoot, ".backup", `${now.toISOString().replace(/[:.]/g, "-")}`);
    mkdirSync(backedUpTo, { recursive: true });
  }
  for (const id of ids) {
    let stage: string | undefined;
    let manifestPath: string | undefined;
    for (const candidate of ACTIVE_STAGE_DIRS) {
      const file = join(poolRoot, candidate, id, "manifest.json");
      if (existsSync(file)) {
        stage = candidate;
        manifestPath = file;
        break;
      }
    }
    if (!manifestPath) {
      rows.push({ id, before: "", changed: false, note: "四个在途阶段里都没有这条需求（可能已归档，跳过）" });
      continue;
    }
    // 只补「待发布」：补版本号的目的是让它们能被「完成版本」算进去 ——
    // 还在分析/开发/测试阶段的需求，推进时会自己写 version，这里别抢
    if (stage !== "待发布") {
      const data = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const before = typeof data.version === "string" ? data.version : "";
      rows.push({ id, stage, before, changed: false, note: `当前 ${stage}，不是待发布，跳过` });
      continue;
    }
    const data = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const before = typeof data.version === "string" ? data.version : "";
    if (before) {
      rows.push({ id, stage, before, changed: false, note: `已有版本 ${before}，不改` });
      continue;
    }
    if (input.apply) {
      // 备份目录按需求ID 分层：一条需求一个文件，整目录拷回即可还原
      const backupFile = join(backedUpTo!, `${id}.manifest.json`);
      mkdirSync(dirname(backupFile), { recursive: true });
      copyFileSync(manifestPath, backupFile);
      data.version = input.version;
      data.updated_at = now.toISOString();
      writeFileAtomic(manifestPath, `${JSON.stringify(data, null, 2)}\n`);
    }
    rows.push({ id, stage, before, changed: true });
  }
  return { rows, backedUpTo };
}

function main(): void {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const versionArg = args.indexOf("--version");
  const idsArg = args.indexOf("--ids");
  const rootArg = args.indexOf("--root");
  // 默认按当前目录往上找 知识库/需求池：脚本常在工作区根执行，但 monorepo 里也可能在子目录
  let poolRoot = rootArg >= 0 ? resolve(args[rootArg + 1]) : "";
  if (!poolRoot) {
    let dir = process.cwd();
    while (dir !== dirname(dir) && !existsSync(join(dir, "知识库/需求池"))) dir = dirname(dir);
    poolRoot = join(dir, "知识库/需求池");
  }
  const version = versionArg >= 0 ? args[versionArg + 1] : "1.3.6";
  const ids = idsArg >= 0 ? (args[idsArg + 1] ?? "").split(",").filter(Boolean) : undefined;
  const { rows, backedUpTo } = backfillVersion(poolRoot, { ids, version, apply });
  console.log(`池根：${poolRoot}`);
  console.log(apply ? `模式：落盘（备份 ${backedUpTo}）` : "模式：预演（不写盘，加 --apply 落盘）");
  for (const row of rows) {
    const state = row.changed ? (apply ? "已写入" : "将写入") : "未改";
    console.log(`- ${row.id} · ${row.stage ?? "?"} · ${state}${row.note ? `（${row.note}）` : ""}`);
  }
  const changed = rows.filter((row) => row.changed).length;
  console.log(`合计：${changed} 条${apply ? "已补版本" : "待补版本"} → ${version}`);
}

if (process.argv[1] && process.argv[1].endsWith("backfill_version.ts")) main();
