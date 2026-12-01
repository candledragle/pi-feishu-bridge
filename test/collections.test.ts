/**
 * 任务集（第三层）用例：池 → 任务集 → 任务。
 * 覆盖：命令解析、建集、任务归集、任务集整体换池、清单文案。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlannedTask,
  moveCollectionToPool,
  moveTaskToCollection,
  parsePoolCommand,
  readPoolTasks,
  formatPoolList,
  runPoolCommand,
} from "../src/feishu/requirement-pool.ts";
import {
  ensureCollection,
  findCollection,
  formatCollectionList,
  readCollections,
} from "../src/feishu/collections.ts";
import { parseBotCommand } from "../src/feishu/messages.ts";

const roots: string[] = [];

/** 建一个临时需求池根目录，并预建各阶段目录 */
function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-collection-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return root;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-01T02:00:00.000Z");

test("TC-POOL-19 四层命令解析：建集/列集/任务归集/集换池", () => {
  assert.deepEqual(parsePoolCommand("/collection-new 1.4.0 版本池"), {
    kind: "collection-new",
    name: "1.4.0",
    pool: "版本池",
  });
  // 池缺省为临时池
  assert.deepEqual(parsePoolCommand("/collection-new 线上问题"), {
    kind: "collection-new",
    name: "线上问题",
    pool: "临时池",
  });
  assert.deepEqual(parsePoolCommand("/collection-list"), { kind: "collection-list" });
  // 任务集名字可以带空格
  assert.deepEqual(parsePoolCommand("/task-move R-20261201-某任务 1.4.0 灰度"), {
    kind: "task-move",
    id: "R-20261201-某任务",
    collection: "1.4.0 灰度",
  });
  assert.deepEqual(parsePoolCommand("/collection-move 1.4.0 灰度 版本池"), {
    kind: "collection-move",
    collection: "1.4.0 灰度",
    pool: "版本池",
  });
  // 集名允许带空格：末尾不是池名时整段都是名字（口径 2026-12-01 统一，见 TC-POOL-85）
  // 注意：池名写错时会被当成名字的一部分（「X 不存在池」这个集），在 /collection-list 里看得见、可改名
  assert.deepEqual(parsePoolCommand("/collection-new X 不存在池"), {
    kind: "collection-new",
    name: "X 不存在池",
    pool: "临时池",
  });
  // 缺参数、无前导斜杠都不认
  assert.equal(parsePoolCommand("/collection-move X 不存在池"), undefined);
  assert.equal(parsePoolCommand("/task-move R-1"), undefined);
  assert.equal(parsePoolCommand("/collection-move 1.4.0"), undefined);
  assert.equal(parsePoolCommand("collection-new X"), undefined);
  // 经 parseBotCommand 也能分发到任务池
  const routed = parseBotCommand("/collection-new 1.4.0");
  assert.equal(routed?.name, "requirement-pool");
});

test("TC-POOL-20 建任务集：重复建不报错，同名跨池要报错", () => {
  const root = makePool();
  const first = ensureCollection(root, "1.4.0", "版本池", NOW);
  assert.deepEqual(first, { ok: true, created: true });
  const again = ensureCollection(root, "1.4.0", "版本池", NOW);
  assert.deepEqual(again, { ok: true, created: false });
  const crossPool = ensureCollection(root, "1.4.0", "临时池", NOW);
  assert.equal(crossPool.ok, false);
  assert.ok((crossPool.error ?? "").includes("collection-move"));
  assert.equal(readCollections(root).length, 1);
  assert.equal(findCollection(root, "1.4.0")?.pool, "版本池");
  // 空名字与超长名字直接拒
  assert.equal(ensureCollection(root, "   ", "版本池", NOW).ok, false);
  assert.equal(ensureCollection(root, "长".repeat(31), "版本池", NOW).ok, false);
});

test("TC-POOL-21 任务归集：移到任意任务集，集不存在自动建", () => {
  const root = makePool();
  const task = createPlannedTask(root, { desc: "登录页优化", pool: "版本池", now: NOW });
  assert.ok(task.id && task.dir);

  const moved = moveTaskToCollection(root, task.id!, "1.4.0 灰度", NOW);
  assert.equal(moved.ok, true);
  assert.equal(moved.createdCollection, true);
  const manifest = JSON.parse(readFileSync(join(task.dir!, "manifest.json"), "utf8"));
  assert.equal(manifest.collection, "1.4.0 灰度");
  // 自动建出来的集，池跟随任务
  assert.equal(findCollection(root, "1.4.0 灰度")?.pool, "版本池");

  // 再移一次到另一个集（已存在）
  ensureCollection(root, "下个版本", "版本池", NOW);
  const moved2 = moveTaskToCollection(root, task.id!, "下个版本", NOW);
  assert.equal(moved2.ok, true);
  assert.equal(moved2.createdCollection, false);

  // 任务不在池里（ID 不存在）
  const missing = moveTaskToCollection(root, "R-不存在", "下个版本", NOW);
  assert.equal(missing.ok, false);
});

test("TC-POOL-22 任务集换池：集与其下所有任务一起换", () => {
  const root = makePool();
  const a = createPlannedTask(root, { desc: "任务A", pool: "临时池", now: NOW });
  const b = createPlannedTask(root, { desc: "任务B", pool: "临时池", now: NOW });
  moveTaskToCollection(root, a.id!, "线上问题", NOW);
  moveTaskToCollection(root, b.id!, "线上问题", NOW);

  const moved = moveCollectionToPool(root, "线上问题", "版本池", NOW);
  assert.equal(moved.ok, true);
  assert.equal(moved.moved, 2);
  assert.equal(findCollection(root, "线上问题")?.pool, "版本池");
  const tasks = readPoolTasks(root);
  assert.equal(tasks.filter((t) => t.pool === "版本池").length, 2);
  // 集不存在
  assert.equal(moveCollectionToPool(root, "不存在的集", "版本池", NOW).ok, false);
});

test("TC-POOL-23 清单文案：显示所属任务集与未归集，集清单独列", () => {
  const root = makePool();
  const loose = createPlannedTask(root, { desc: "没归集的", pool: "临时池", now: NOW });
  const grouped = createPlannedTask(root, { desc: "归集的", pool: "临时池", now: NOW });
  moveTaskToCollection(root, grouped.id!, "线上问题", NOW);

  const listText = formatPoolList("临时池", readPoolTasks(root, "临时池"));
  assert.ok(listText.includes("线上问题"), "应显示任务集名");
  assert.ok(listText.includes("未归集"), "未归集任务要有标记");
  assert.ok(listText.includes(loose.id!));

  const collectionText = formatCollectionList(root, readPoolTasks(root));
  assert.ok(collectionText.includes("【临时池】"));
  assert.ok(collectionText.includes("线上问题（1 个任务）"));
  assert.ok(collectionText.includes("未归集：1 个任务"));
});

test("TC-POOL-24 runPoolCommand 串起来：建集 → 归集 → 换池 → 列集", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-collection-cwd-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  const created = runPoolCommand(base, { kind: "new", pool: "临时池", desc: "串起来验证" });
  assert.ok(created.includes("已加入临时池"), created);
  const id = /R-\d{8}-[\s\S]*/.exec(created)?.[0].trim();
  assert.ok(id, "要从回复里拿到需求ID");

  assert.ok(
    runPoolCommand(base, { kind: "collection-new", name: "线上问题", pool: "临时池" }).includes("已新建任务集"),
  );
  assert.ok(
    runPoolCommand(base, { kind: "task-move", id: id!.split("\n")[0], collection: "线上问题" }).includes("已把"),
  );
  const moved = runPoolCommand(base, { kind: "collection-move", collection: "线上问题", pool: "版本池" });
  assert.ok(moved.includes("其下 1 个任务一并换池"), moved);
  const listed = runPoolCommand(base, { kind: "collection-list" });
  assert.ok(listed.includes("【版本池】"), listed);
});
