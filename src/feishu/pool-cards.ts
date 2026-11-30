/**
 * 任务池「推进到版本」交互卡片：多选任务 + 填版本号 + 提交。
 *
 * 为什么是卡片：斜杠命令只能发一段文本，没法勾选；勾选必须靠卡片控件。
 * 卡片结构用 v1 的 form + multi_select_static（多选）+ input（版本号）+ form_submit，
 * 提交后飞书会把表单字段原样放进回调 value。
 */
import type { PoolTask } from "./requirement-pool.ts";
import { PLANNING_STAGE_DIR } from "./requirement-pool.ts";

/** 卡片里最多能列多少个选项（再多用户也点不过来，且卡片有体量上限） */
export const MAX_CARD_TASKS = 20;

/** 版本号格式：允许 1.2.0 / v1.2 / 2026.11 这类，最长 20 字 */
const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,20}$/;

export type PoolPushAction = { ids: string[]; version: string };

/** 卡片提交回调的 value 解析；非法返回 undefined（回调侧要能静默忽略陌生人构造的垃圾） */
export function parsePoolPushActionValue(value: unknown): PoolPushAction | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  // form_submit 会把表单字段包在 value 里，也见过直接平铺的情况，两种都认
  const fields = (raw.form && typeof raw.form === "object" ? raw.form : raw) as Record<string, unknown>;
  const ids = Array.isArray(fields.ids) ? fields.ids.filter((v): v is string => typeof v === "string") : [];
  const version = typeof fields.version === "string" ? fields.version.trim() : "";
  if (ids.length === 0 || !VERSION_PATTERN.test(version)) return undefined;
  return { ids: [...new Set(ids)], version };
}

/** 校验用户手输的版本号（`/pool-push R-a 1.2.0` 也走这里） */
export function normalizeVersion(raw: string): string | undefined {
  const v = raw.trim();
  return VERSION_PATTERN.test(v) ? v : undefined;
}

/**
 * 生成推进卡片。
 * tasks 为空时不出卡片（上层改回文本提示），避免发一张点不动的空表。
 */
export function buildPoolPushCard(tasks: PoolTask[]): object | undefined {
  if (tasks.length === 0) return undefined;
  const shown = tasks.slice(0, MAX_CARD_TASKS);
  const options = shown.map((t) => ({
    text: { tag: "plain_text", content: `${t.id} · ${t.name}（${t.pool}）` },
    value: t.id,
  }));
  const more =
    tasks.length > MAX_CARD_TASKS ? `\n\n仅列出前 ${MAX_CARD_TASKS} 条（共 ${tasks.length} 条），其余请用 /pool-push <需求ID...> <版本号>` : "";
  return {
    config: { wide_screen_mode: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "推进任务到版本" },
    },
    elements: [
      {
        tag: "markdown",
        content: `勾选要推进的${PLANNING_STAGE_DIR}任务，填写版本号后提交；推进后状态变为「分析中」并自动建群。${more}`,
      },
      { tag: "hr" },
      {
        tag: "form",
        name: "pool_push_form",
        elements: [
          {
            tag: "multi_select_static",
            name: "ids",
            placeholder: { tag: "plain_text", content: "选择任务" },
            required: true,
            options,
          },
          {
            tag: "input",
            name: "version",
            placeholder: { tag: "plain_text", content: "版本号，例如 1.2.0" },
            max_length: 20,
            required: true,
          },
          {
            tag: "button",
            name: "submit",
            text: { tag: "plain_text", content: "确认推进" },
            type: "primary",
            action_type: "form_submit",
          },
        ],
      },
    ],
  };
}
