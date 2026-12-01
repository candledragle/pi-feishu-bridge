/**
 * 群头像状态同步的纯逻辑用例（不联网、不真调飞书）。
 * 覆盖：阶段→图片映射、图片资源存在、幂等计划、需求池扫描过滤。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GROUP_STAGES,
  avatarAssetPath,
  avatarCachePath,
  collectAvatarSyncItems,
  isGroupStage,
  planAvatarUpdates,
  applyGroupStageAvatar,
  type AvatarSyncItem,
} from "../src/feishu/group-stage.ts";

const roots: string[] = [];

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-avatar-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return root;
}

/** 临时目录（供缓存文件等用） */
function makeRoot(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-avatar-root-"));
  roots.push(base);
  return base;
}

function writeManifest(dir: string, data: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-POOL-25 四个阶段各有图片资源，且能定位到文件", () => {
  assert.deepEqual([...GROUP_STAGES], ["分析中", "开发中", "测试中", "待发布"]);
  for (const stage of GROUP_STAGES) {
    const file = avatarAssetPath(stage);
    assert.ok(file.endsWith(".png"), file);
    const size = statSync(file).size;
    assert.ok(size > 1000, `${stage} 图片疑似损坏：${size} 字节`);
  }
  // 四个阶段用的是四张不同的图
  const paths = new Set(GROUP_STAGES.map((stage) => avatarAssetPath(stage)));
  assert.equal(paths.size, 4);
  // 非法阶段名不算
  assert.equal(isGroupStage("规划中"), false);
  assert.equal(isGroupStage("已发生产"), false);
  assert.equal(isGroupStage("开发中"), true);
});

test("TC-POOL-26 幂等计划：只挑「头像阶段 ≠ 所在阶段」且有群的", () => {
  const items: AvatarSyncItem[] = [
    { dir: "/a", chatId: "oc_1", stage: "开发中", avatarStage: "分析中" },
    { dir: "/b", chatId: "oc_2", stage: "开发中", avatarStage: "开发中" },
    { dir: "/c", chatId: "oc_3", stage: "测试中" },
    { dir: "/d", chatId: "", stage: "测试中" },
  ];
  const plan = planAvatarUpdates(items);
  assert.deepEqual(
    plan.map((item) => item.dir),
    ["/a", "/c"],
  );
});

test("TC-POOL-27 扫需求池：只收有 group_chat_id 的，坏文件跳过", () => {
  const root = makePool();
  writeManifest(join(root, "分析中", "R-1"), { id: "R-1", group_chat_id: "oc_a", avatar_stage: "分析中" });
  writeManifest(join(root, "开发中", "R-2"), { id: "R-2", group_chat_id: "oc_b" });
  writeManifest(join(root, "测试中", "R-3"), { id: "R-3" }); // 没建群
  writeManifest(join(root, "待发布", "R-4"), { id: "R-4", group_chat_id: "" }); // 群已丢
  mkdirSync(join(root, "测试中", "R-坏"), { recursive: true });
  writeFileSync(join(root, "测试中", "R-坏", "manifest.json"), "{ 坏掉了", "utf8");

  const items = collectAvatarSyncItems(root);
  assert.deepEqual(
    items.map((item) => item.chatId).sort(),
    ["oc_a", "oc_b"],
  );
  assert.equal(items.find((item) => item.chatId === "oc_b")?.stage, "开发中");
  // 只有 R-2 需要换头像
  assert.deepEqual(
    planAvatarUpdates(items).map((item) => item.chatId),
    ["oc_b"],
  );
});

test("TC-POOL-28 image_key 缓存落在工作区 .pi/feishu 下", () => {
  assert.equal(avatarCachePath("/w/x"), "/w/x/.pi/feishu/group-avatars.json");
});

// TC-POOL-79：改群头像必须用 PUT（PATCH 实测 404，写了也白写）
test("TC-POOL-79 applyGroupStageAvatar 用 PUT 更新群信息并带上 image_key", async () => {
  const calls: { url: string; method: string; data?: unknown }[] = [];
  const fakeTransport = {
    requestApi: async (req: { url: string; method: string; data?: unknown }) => {
      calls.push(req);
      return {};
    },
  } as unknown as Parameters<typeof applyGroupStageAvatar>[0];
  const cwd = makeRoot();
  const cacheFile = join(cwd, "group-avatars.json");
  // 缓存里已有 key，避免真去上传图片
  const ok = await applyGroupStageAvatar(fakeTransport, "oc_demo", "开发中", cacheFile, { 开发中: "v3_fake_key" });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].url, "/open-apis/im/v1/chats/oc_demo");
  assert.deepEqual(calls[0].data, { avatar: "v3_fake_key" });
});
