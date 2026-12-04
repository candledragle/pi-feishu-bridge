import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchExistingVersion, normalizeVersionName, writeVersionsSafe } from "../src/feishu/versions.ts";

/**
 * 版本名归一匹配（2026-12-04 修：自然语言建任务卡识别出 1.3.6、登记表里是 v1.3.6，
 * `ensureVersion` 只做精确匹配，会把同一个版本登记成两条）。
 */
function withPoolRoot(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pi-versions-"));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("normalizeVersionName 去空白与前导 v", () => {
  assert.equal(normalizeVersionName(" v1.3.6 "), "1.3.6");
  assert.equal(normalizeVersionName("V1.3.6"), "1.3.6");
  assert.equal(normalizeVersionName("1.3.6"), "1.3.6");
});

test("matchExistingVersion：1.3.6 命中已登记 v1.3.6，返回登记表的原始写法", () => {
  withPoolRoot((root) => {
    writeVersionsSafe(root, [{ name: "v1.3.6", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" }]);
    assert.equal(matchExistingVersion(root, "1.3.6"), "v1.3.6");
    assert.equal(matchExistingVersion(root, "V1.3.6"), "v1.3.6");
    assert.equal(matchExistingVersion(root, "1.4.0"), undefined);
    assert.equal(matchExistingVersion(root, "   "), undefined);
  });
});

test("matchExistingVersion：已关闭版本同样命中，保留原名以便 isVersionClosed 拦住推进", () => {
  withPoolRoot((root) => {
    writeVersionsSafe(root, [{ name: "v1.3.6", state: "已关闭", created_at: "2026-12-01T00:00:00.000Z" }]);
    assert.equal(matchExistingVersion(root, "1.3.6"), "v1.3.6");
  });
});

test("matchExistingVersion：登记表不存在时返回 undefined，不抛异常", () => {
  withPoolRoot((root) => {
    assert.equal(matchExistingVersion(root, "1.3.6"), undefined);
  });
});
