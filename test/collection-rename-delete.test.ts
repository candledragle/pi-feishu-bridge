/**
 * 任务集改名 / 删集的批量编排用例（TC-POOL-146/147/152/155/157/159）。
 *
 * 为什么单独成一个文件：改名与删集是「批量 + 逐条不同阶段口径」的组合动作，
 * 一旦写错就会出现「测试中的任务被静默改了版本号」或「已发生产的历史版本被清空」——
 * 这两类错都要靠逐字段断言才看得见。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCollectionDelete, applyCollectionRename } from "../src/feishu/collection-provision.ts";
import type { CollectionMember } from "../src/feishu/requirement-pool.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

type Call = { url: string; method: string; data?: unknown };

const roots: string[] = [];

function makeTransport(calls: Call[], failUrlPart?: string): FeishuTransport {
  return {
    requestApi: async (input: Call) => {
      calls.push({ url: input.url, method: input.method, data: input.data });
      if (failUrlPart && input.url.includes(failUrlPart)) return { code: 400, msg: "boom" };
      return { code: 0, msg: "success", data: { chat_id: `oc_${calls.length}` } };
    },
    uploadImageResource: async () => "img_key",
    sendText: async () => ({ ok: true }),
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;
}

function makeWorkspace(): { root: string; pool: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-collection-batch-"));
  roots.push(root);
  const pool = join(root, "知识库", "需求池");
  mkdirSync(pool, { recursive: true });
  writeFileSync(join(pool, "版本.json"), "[]\n", "utf8");
  writeFileSync(join(pool, "任务集.json"), "[]\n", "utf8");
  return { root, pool };
}

function addTask(pool: string, stage: string, manifest: Record<string, unknown>): CollectionMember {
  const dir = join(pool, stage, String(manifest.id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(join(dir, "01-需求.md"), "# 需求\n", "utf8");
  return {
    id: String(manifest.id),
    dir,
    stage,
    collection: String(manifest.collection ?? ""),
    version: String(manifest.version ?? ""),
  };
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("TC-POOL-146 集改名到新版本集：规划中推进、分析中换版本、测试中只改集", async () => {
  const { root, pool } = makeWorkspace();
  const planning = addTask(pool, "规划中", { id: "R-a", name: "甲", stage: "规划中", collection: "v1.3.7", version: "" });
  const analyzing = addTask(pool, "分析中", { id: "R-b", name: "乙", stage: "分析中", collection: "v1.3.7", version: "v1.3.7", group_chat_id: "oc_b" });
  const testing = addTask(pool, "测试中", { id: "R-c", name: "丙", stage: "测试中", collection: "v1.3.7", version: "v1.3.7", group_chat_id: "oc_c" });
  const calls: Call[] = [];
  const result = await applyCollectionRename({
    transport: makeTransport(calls),
    cwd: root,
    from: "v1.3.7",
    to: "v1.3.8",
    tasks: [planning, analyzing, testing],
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  // 规划中 → 推进到新版本（搬目录）
  const promoted = readManifest(join(pool, "分析中", "R-a"));
  assert.equal(promoted.version, "v1.3.8");
  assert.equal(promoted.collection, "v1.3.8");
  // 分析中 → 换版本但不搬阶段
  const reassigned = readManifest(join(pool, "分析中", "R-b"));
  assert.equal(reassigned.version, "v1.3.8");
  assert.equal(reassigned.collection, "v1.3.8");
  assert.equal(reassigned.stage, "分析中");
  // 测试中 → 只改集名（阶段门在这里不适用：改名不是用户改归属）
  const gated = readManifest(join(pool, "测试中", "R-c"));
  assert.equal(gated.collection, "v1.3.8");
  assert.equal(gated.version, "v1.3.7");
});

test("TC-POOL-147 集改名到非版本集：规划中/分析中/开发中清版本号、群保留并发说明", async () => {
  const { root, pool } = makeWorkspace();
  const planning = addTask(pool, "规划中", { id: "R-d", name: "丁", stage: "规划中", collection: "v1.3.7", version: "v1.3.7", group_chat_id: "oc_d" });
  const developing = addTask(pool, "开发中", { id: "R-e", name: "戊", stage: "开发中", collection: "v1.3.7", version: "v1.3.7", group_chat_id: "oc_e" });
  const calls: Call[] = [];
  const result = await applyCollectionRename({
    transport: makeTransport(calls),
    cwd: root,
    from: "v1.3.7",
    to: "性能优化",
    tasks: [planning, developing],
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  for (const [stage, id] of [["规划中", "R-d"], ["开发中", "R-e"]]) {
    const moved = readManifest(join(pool, stage, id));
    assert.equal(moved.collection, "性能优化");
    assert.equal(moved.version, "");
    assert.equal(typeof moved.group_chat_id, "string");
  }
  // 两条都要发群说明（不删群）
  const messages = calls.filter((call) => call.url.endsWith("/open-apis/im/v1/messages"));
  assert.equal(messages.length, 2);
});

test("TC-POOL-152 集改名到已关闭版本：整批拒绝，任务字段一个都不动", async () => {
  const { root, pool } = makeWorkspace();
  writeFileSync(
    join(pool, "版本.json"),
    `${JSON.stringify([{ name: "v1.3.8", state: "已关闭", created_at: "2026-12-01T00:00:00.000Z" }], null, 2)}\n`,
    "utf8",
  );
  const planning = addTask(pool, "规划中", { id: "R-f", name: "己", stage: "规划中", collection: "v1.3.7", version: "" });
  const analyzing = addTask(pool, "分析中", { id: "R-g", name: "庚", stage: "分析中", collection: "v1.3.7", version: "v1.3.7" });
  const before = [readManifest(planning.dir), readManifest(analyzing.dir)];
  const calls: Call[] = [];
  const result = await applyCollectionRename({
    transport: makeTransport(calls),
    cwd: root,
    from: "v1.3.7",
    to: "1.3.8",
    tasks: [planning, analyzing],
  });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0);
  assert.deepEqual([readManifest(planning.dir), readManifest(analyzing.dir)], before);
  assert.ok(result.lines.join("").includes("已关闭"), result.lines.join("|"));
});

test("TC-POOL-155 删集：规划中只清集、其余清两字段、已发生产保留版本号", async () => {
  const { root, pool } = makeWorkspace();
  // 登记过集记录才验得出「删完真的没了」（只清任务字段不删登记 = 面板删不掉）
  writeFileSync(
    join(pool, "任务集.json"),
    `${JSON.stringify([{ name: "v1.3.7", created_at: "2026-12-01T00:00:00.000Z" }], null, 2)}\n`,
    "utf8",
  );
  const planning = addTask(pool, "规划中", { id: "R-h", name: "辛", stage: "规划中", collection: "v1.3.7", version: "" });
  const testing = addTask(pool, "测试中", { id: "R-i", name: "壬", stage: "测试中", collection: "v1.3.7", version: "v1.3.7", group_chat_id: "oc_i" });
  const released = addTask(pool, "已发生产", { id: "R-j", name: "癸", stage: "已发生产", collection: "v1.3.7", version: "v1.3.7" });
  const calls: Call[] = [];
  const result = await applyCollectionDelete({
    transport: makeTransport(calls),
    cwd: root,
    name: "v1.3.7",
    force: true,
    tasks: [planning, testing, released],
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  assert.deepEqual(
    [readManifest(planning.dir).collection, readManifest(planning.dir).version],
    ["", ""],
  );
  assert.deepEqual(
    [readManifest(testing.dir).collection, readManifest(testing.dir).version],
    ["", ""],
  );
  assert.deepEqual(
    [readManifest(released.dir).collection, readManifest(released.dir).version],
    ["", "v1.3.7"],
  );
  // 集记录本身必须消失，否则「看任务集」页永远留着一条 0 任务的空集
  assert.equal(readFileSync(join(pool, "任务集.json"), "utf8").includes("v1.3.7"), false);
});

test("TC-POOL-157 改名到版本集时规划中任务真的建群（且只建一次）", async () => {
  const { root, pool } = makeWorkspace();
  const planning = addTask(pool, "规划中", { id: "R-k", name: "子", stage: "规划中", collection: "v1.3.7", version: "" });
  const calls: Call[] = [];
  await applyCollectionRename({
    transport: makeTransport(calls),
    cwd: root,
    from: "v1.3.7",
    to: "v1.3.8",
    tasks: [planning],
  });
  const creates = calls.filter((call) => call.url.endsWith("/open-apis/im/v1/chats"));
  assert.equal(creates.length, 1, JSON.stringify(calls.map((c) => c.url)));
  // 假 transport 的 chat_id 递增，这里只校验「真的写回了群号」
  assert.match(String(readManifest(join(pool, "分析中", "R-k")).group_chat_id), /^oc_/);
});

test("TC-POOL-159 批量里某条建群失败：该条退回规划中、不写 version，其余照常推进", async () => {
  const { root, pool } = makeWorkspace();
  const first = addTask(pool, "规划中", { id: "R-m", name: "丑", stage: "规划中", collection: "v1.3.7", version: "" });
  const second = addTask(pool, "规划中", { id: "R-n", name: "寅", stage: "规划中", collection: "v1.3.7", version: "" });
  const calls: Call[] = [];
  const result = await applyCollectionRename({
    transport: makeTransport(calls, "/open-apis/im/v1/chats"),
    cwd: root,
    from: "v1.3.7",
    to: "v1.3.8",
    tasks: [first, second],
  });
  // 设计 D10：失败者退回规划中、不写 version、collection 指向新集名，逐条回报原因
  assert.equal(result.ok, false, "有任务失败时整批不能报成功");
  assert.ok(result.lines.some((line) => line.includes("✗")), result.lines.join("|"));
  assert.ok(result.lines.every((line) => !line.includes("群已就绪")), result.lines.join("|"));
  for (const id of ["R-m", "R-n"]) {
    const kept = readManifest(join(pool, "规划中", id));
    assert.equal(kept.stage, "规划中", id);
    assert.equal(kept.version, "", id);
    assert.equal(kept.collection, "v1.3.8", id);
    assert.equal(existsSync(join(pool, "分析中", id)), false, `${id} 不该留在分析中`);
  }
});
