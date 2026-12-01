/**
 * 任务集 7 条命令的审计修复用例（2026-12-01）。
 * 覆盖：集名带空格口径统一、未登记集可改名/删除、已推进任务的集与池同步、
 * 同池移动不再谎报「已移动」、未归集按池分组。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  moveCollectionToPool,
  moveTaskToPool,
  parsePoolCommand,
  readPoolTasks,
  renameCollection,
  deleteCollection,
  runPoolCommand,
} from "../src/feishu/requirement-pool.ts";
import { formatCollectionList, readCollections, writeCollectionsSafe } from "../src/feishu/collections.ts";

const roots: string[] = [];
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-collections-"));
  roots.push(root);
  return root;
}
function poolOf(root: string): string {
  return join(root, "知识库", "需求池");
}
function writeTask(
  root: string,
  stage: string,
  id: string,
  extra: Record<string, unknown> = {},
): string {
  const dir = join(root, "知识库", "需求池", stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify({ id, name: `任务${id}`, stage, pool: "临时池", collection: "", created_at: "2026-12-01T00:00:00.000Z", ...extra }, null, 2)}\n`,
    "utf8",
  );
  return dir;
}
function readManifestOf(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}
test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("TC-POOL-85 /collection-new 集名可以带空格（不再静默失败）", () => {
  const cmd = parsePoolCommand("/collection-new 线上 问题");
  assert.deepEqual(cmd, { kind: "collection-new", name: "线上 问题", pool: "临时池" });
  const withPool = parsePoolCommand("/collection-new 线上 问题 版本池");
  assert.deepEqual(withPool, { kind: "collection-new", name: "线上 问题", pool: "版本池" });
  // 只给池名、没名字 → 当缺参数（而不是建一个叫「版本池」的集）
  assert.equal(parsePoolCommand("/collection-new 版本池"), undefined);
});

test("TC-POOL-86 /collection-rename 用 | 分隔两侧都能带空格，不写 | 仍兼容旧口径", () => {
  assert.deepEqual(parsePoolCommand("/collection-rename 线上问题 | 线上 问题"), {
    kind: "collection-rename",
    from: "线上问题",
    to: "线上 问题",
  });
  assert.deepEqual(parsePoolCommand("/collection-rename A B"), {
    kind: "collection-rename",
    from: "A",
    to: "B",
  });
});

test("TC-POOL-87 未登记的集也能改名，并顺手登记进清单", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeTask(root, "规划中", "R-a", { collection: "旧集" });
  const renamed = renameCollection(pool, "旧集", "新集", new Date("2026-12-01T10:00:00.000Z"));
  assert.equal(renamed.ok, true);
  assert.equal(renamed.moved, 1);
  const names = readCollections(pool).map((c) => c.name);
  assert.deepEqual(names, ["新集"]);
  assert.equal(readPoolTasks(pool)[0].collection, "新集");
});

test("TC-POOL-88 未登记的集也能删除（--force 退回未归集），找不到时文案说清", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  const dir = writeTask(root, "规划中", "R-b", { collection: "幽灵集" });
  const blocked = deleteCollection(pool, "幽灵集", false, new Date());
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? "", /还有 1 个任务/);
  const forced = deleteCollection(pool, "幽灵集", true, new Date());
  assert.equal(forced.ok, true);
  assert.equal(forced.released, 1);
  assert.equal(readManifestOf(dir).collection, "");
  assert.equal(deleteCollection(pool, "不存在", false, new Date()).ok, false);
});

test("TC-POOL-89 已推进的任务也能换池（原来只认规划中）", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  const dir = writeTask(root, "分析中", "R-c", { pool: "临时池" });
  const moved = moveTaskToPool(pool, "R-c", "版本池");
  assert.equal(moved.ok, true);
  assert.equal(readManifestOf(dir).pool, "版本池");
  assert.equal(moveTaskToPool(pool, "R-不存在", "版本池").ok, false);
});

test("TC-POOL-90 任务换池时集跟着走；集下还有别的任务就只把自己移出集", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeCollectionsSafe(pool, [{ name: "独苗集", pool: "临时池", created_at: "2026-12-01T00:00:00.000Z" }]);
  const only = writeTask(root, "规划中", "R-d", { collection: "独苗集" });
  const alone = moveTaskToPool(pool, "R-d", "版本池");
  assert.equal(alone.ok, true);
  assert.match(alone.note ?? "", /已一起换到版本池/);
  assert.equal(readManifestOf(only).collection, "独苗集");
  assert.equal(readCollections(pool).find((c) => c.name === "独苗集")?.pool, "版本池");

  writeCollectionsSafe(pool, [{ name: "多人群", pool: "临时池", created_at: "2026-12-01T00:00:00.000Z" }]);
  const one = writeTask(root, "规划中", "R-e", { collection: "多人群" });
  const sibling = writeTask(root, "规划中", "R-f", { collection: "多人群" });
  const split = moveTaskToPool(pool, "R-e", "版本池");
  assert.equal(split.ok, true);
  assert.match(split.note ?? "", /已把这条移出该集/);
  assert.equal(readManifestOf(one).collection, "");
  assert.equal(readManifestOf(sibling).collection, "多人群");
  assert.equal(readCollections(pool).find((c) => c.name === "多人群")?.pool, "临时池");
});

test("TC-POOL-91 同池移动不谎报变更；跨池时已推进任务的池也一起改", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeCollectionsSafe(pool, [{ name: "集X", pool: "临时池", created_at: "2026-12-01T00:00:00.000Z" }]);
  const planned = writeTask(root, "规划中", "R-g", { collection: "集X" });
  const promoted = writeTask(root, "测试中", "R-h", { collection: "集X" });
  const before = readManifestOf(planned).updated_at;

  const same = moveCollectionToPool(pool, "集X", "临时池", new Date("2026-12-01T11:00:00.000Z"));
  assert.equal(same.ok, true);
  assert.equal(same.already, true);
  assert.equal(same.moved, 0);
  assert.equal(readManifestOf(planned).updated_at, before, "同池不该写盘");

  const cross = moveCollectionToPool(pool, "集X", "版本池", new Date("2026-12-01T11:00:00.000Z"));
  assert.equal(cross.ok, true);
  assert.equal(cross.moved, 2, "规划中 + 已推进各一条");
  assert.equal(readManifestOf(planned).pool, "版本池");
  assert.equal(readManifestOf(promoted).pool, "版本池");
});

test("TC-POOL-92 /collection-list 的未归集按池分组显示", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeCollectionsSafe(pool, [{ name: "集Y", pool: "临时池", created_at: "2026-12-01T00:00:00.000Z" }]);
  writeTask(root, "规划中", "R-i", { collection: "集Y", pool: "临时池" });
  writeTask(root, "规划中", "R-j", { collection: "", pool: "临时池" });
  writeTask(root, "规划中", "R-k", { collection: "", pool: "版本池" });
  const text = formatCollectionList(pool, readPoolTasks(pool));
  assert.match(text, /【临时池】/);
  assert.match(text, /集Y（1 个任务）/);
  assert.match(text, /未归集：1 个任务/);
  assert.match(text, /【版本池】/);
  // 两个池各 1 条未归集 → 出现两次，而不是合计 2
  assert.equal(text.split("未归集：1 个任务").length - 1, 2);
});

test("TC-POOL-93 文本命令串起来：/pool-move 回带任务集说明，/collection-move 同池说清", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeTask(root, "规划中", "R-l", { collection: "" });
  const cwd = root;
  const moved = runPoolCommand(cwd, { kind: "move", id: "R-l", pool: "版本池" });
  assert.match(moved, /已把 R-l 移到版本池/);
  writeCollectionsSafe(pool, [{ name: "集Z", pool: "版本池", created_at: "2026-12-01T00:00:00.000Z" }]);
  const same = runPoolCommand(cwd, { kind: "collection-move", collection: "集Z", pool: "版本池" });
  assert.match(same, /本来就在版本池/);
});
