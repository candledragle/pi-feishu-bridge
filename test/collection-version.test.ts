/**
 * 归集判定纯函数（TC-POOL-133 / 134）。
 *
 * 判定层不做任何 IO：这里只喂结构体、只看返回分支。
 * 八种动作顺序是需求口径（设计 D9），任何重排都会让「已关闭版本被写字段」「测试中退集漏拦」这类问题复活。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  isVersionCollection,
  planCollectionMove,
  type CollectionMoveInput,
} from "../src/feishu/collection-version.ts";

function input(patch: Partial<CollectionMoveInput>): CollectionMoveInput {
  return {
    collection: "",
    currentCollection: "",
    currentVersion: "",
    stage: "规划中",
    versionClosed: false,
    versionName: "",
    ...patch,
  };
}

test("TC-POOL-133 只有 x.y.z / vx.y.z 才算版本集（先 trim，大写 V 不算）", () => {
  assert.equal(isVersionCollection("1.3.7"), true);
  assert.equal(isVersionCollection("v1.3.7"), true);
  assert.equal(isVersionCollection(" 1.3.7 "), true);
  assert.equal(isVersionCollection("V1.3.7"), false);
  assert.equal(isVersionCollection("v1.3"), false);
  assert.equal(isVersionCollection("2026.11"), false);
  assert.equal(isVersionCollection("性能优化"), false);
});

test("TC-POOL-134 十一组状态各走唯一分支", () => {
  // 1. 非版本集、原本没有版本 → 普通归集
  assert.equal(planCollectionMove(input({ collection: "性能优化" })).kind, "plain");

  // 2. 规划中入版本集 → 推进
  assert.deepEqual(
    planCollectionMove(input({ collection: "v1.3.7", versionName: "v1.3.7", stage: "规划中" })),
    { kind: "promote", version: "1.3.7" },
  );

  // 3. 目标版本已关闭 → 拒绝（哪怕任务还在规划中）
  assert.deepEqual(
    planCollectionMove(
      input({ collection: "v1.3.7", versionName: "v1.3.7", versionClosed: true, stage: "规划中" }),
    ),
    { kind: "reject-closed", version: "1.3.7" },
  );

  // 4. 已发生产入版本集 → 拒绝改归属
  assert.equal(
    planCollectionMove(input({ collection: "v1.3.7", versionName: "v1.3.7", stage: "已发生产" })).kind,
    "reject-released",
  );

  // 5. 分析中从 v1.3.6 换到 v1.3.7 → 换版本
  assert.deepEqual(
    planCollectionMove(
      input({
        collection: "v1.3.7",
        versionName: "v1.3.7",
        currentVersion: "v1.3.6",
        currentCollection: "v1.3.6",
        stage: "分析中",
      }),
    ),
    { kind: "reassign", fromVersion: "1.3.6", toVersion: "1.3.7" },
  );

  // 6. 分析中同版本 → 无需重复
  assert.equal(
    planCollectionMove(
      input({ collection: "v1.3.7", versionName: "v1.3.7", currentVersion: "v1.3.7", stage: "分析中" }),
    ).kind,
    "noop-same-version",
  );

  // 7. 分析中退普通集 → 退出集（清版本号、群保留）
  assert.deepEqual(
    planCollectionMove(
      input({ collection: "性能优化", currentVersion: "v1.3.7", currentCollection: "v1.3.7", stage: "分析中" }),
    ),
    { kind: "leave", fromVersion: "1.3.7" },
  );

  // 8. 测试中退普通集 → 阶段门拦住（先退阶段）
  assert.deepEqual(
    planCollectionMove(
      input({ collection: "性能优化", currentVersion: "v1.3.7", currentCollection: "v1.3.7", stage: "测试中" }),
    ),
    { kind: "reject-stage", stage: "测试中" },
  );

  // 9. 测试中同版本 → 无需重复（noop 判定必须在阶段门之前）
  assert.equal(
    planCollectionMove(
      input({ collection: "v1.3.7", versionName: "v1.3.7", currentVersion: "v1.3.7", stage: "测试中" }),
    ).kind,
    "noop-same-version",
  );

  // 10. 存量「规划中 + 版本集」再入同集 → 补推进（规划中不能走 noop）
  assert.equal(
    planCollectionMove(
      input({ collection: "v1.3.7", versionName: "v1.3.7", currentCollection: "v1.3.7", stage: "规划中" }),
    ).kind,
    "promote",
  );

  // 11. 已发生产且目标是空串（退回未归集）→ 拒绝
  assert.equal(
    planCollectionMove(input({ collection: "", currentVersion: "v1.3.7", stage: "已发生产" })).kind,
    "reject-released",
  );
});

test("TC-POOL-158 测试中、无版本的任务入普通集 → 普通归集，不误判阶段门", () => {
  assert.equal(
    planCollectionMove(input({ collection: "性能优化", currentVersion: "", currentCollection: "", stage: "测试中" })).kind,
    "plain",
  );
});
