/**
 * 原子写：先写同目录 `.tmp` 再 rename。
 *
 * 为什么单开一个模块：任务池、任务集、版本登记表等多处都要写 JSON，
 * 各写一份容易漏 `rmSync` 兜底；且 requirement-pool ↔ versions 互相 import 会成环。
 */
import { renameSync, rmSync, writeFileSync } from "node:fs";

export function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不影响主流程 */
    }
    throw err;
  }
}
