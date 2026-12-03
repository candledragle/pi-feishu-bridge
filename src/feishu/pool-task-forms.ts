/**
 * 单任务 CRUD 的三张表单（改名 / 移出任务集 / 删除）。
 *
 * 与 arg-forms.ts 的区别：那些表单是「斜杠命令的可视化外壳」，提交后要拼出命令文本再解析；
 * 这三张表单只服务面板，提交值直接带 op 与字段，走 pool-task-crud 的具体函数，不经过命令解析。
 * 任务下拉的值用**需求ID**（不是序号）：面板内部寻址没有「用户手输命令凑不上序号」的问题，
 * 用 ID 可以避免「表单渲染后池子变了导致序号错位」这类错删。
 */
import { MAX_FORM_TASKS } from "./arg-forms.ts";
import type { PoolTask } from "./requirement-pool.ts";
import type { PoolPanelFormKind } from "./pool-panel-types.ts";

/** 一张表单的组成（与 ArgFormElements 同形，卡片外壳由面板负责） */
export type TaskFormElements = {
  title: string;
  hint: string;
  elements: Array<Record<string, unknown>>;
};

function plainOption(text: string, value: string) {
  return { text: { tag: "plain_text", content: text }, value };
}

function taskSelect(planning: PoolTask[], placeholder: string): Record<string, unknown> {
  return {
    tag: "select_static",
    name: "task",
    placeholder: { tag: "plain_text", content: placeholder },
    options: planning
      .slice(0, MAX_FORM_TASKS)
      .map((task) => plainOption(`${task.id} · ${task.name}`, task.id)),
    required: true,
  };
}

/** 提交按钮：value 带 op，面板回调据此分派；cwd 由卡片自带，避免 daemon 的 cwd 与用户所在工作区不一致 */
function submitButton(op: string, label: string, options: { panel?: boolean; cwd?: string }): Record<string, unknown> {
  return {
    tag: "button",
    name: "task_form_submit",
    text: { tag: "plain_text", content: label },
    type: "primary",
    action_type: "form_submit",
    form_action_type: "submit",
    value: {
      op,
      ...(options.panel ? { panel: true } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    },
  };
}

const META: Record<Extract<PoolPanelFormKind, "task-rename" | "task-leave" | "task-delete">, { title: string; hint: string }> = {
  "task-rename": {
    title: "任务改名",
    hint: "选一条任务，填新名字（≤40 字）。只改清单显示名与 01-需求.md 的标题，需求ID 与目录不动。",
  },
  "task-leave": {
    title: "移出任务集",
    hint: "选一条任务，把它从当前任务集里移出（变成未归集）。任务集本身不删。",
  },
  "task-delete": {
    title: "删除任务",
    hint: "选一条**规划中**的任务，下一步会再确认一次；删除是移进回收站，可恢复。",
  },
};

/**
 * 生成三张表单之一。规划中任务为空时返回 undefined —— 调用方回一句
 * 「规划中池没有任务，先建一个」，而不是渲染一个没有选项的空下拉。
 */
export function buildTaskForm(
  kind: Extract<PoolPanelFormKind, "task-rename" | "task-leave" | "task-delete">,
  planning: PoolTask[],
  options: { panel?: boolean; cwd?: string } = {},
): TaskFormElements | undefined {
  if (planning.length === 0) return undefined;
  const meta = META[kind];
  const elements: Array<Record<string, unknown>> = [];
  if (kind === "task-rename") elements.push(taskSelect(planning, "选要改名的任务"));
  if (kind === "task-leave") elements.push(taskSelect(planning.filter((task) => task.collection), "选要移出任务集的任务"));
  if (kind === "task-delete") elements.push(taskSelect(planning, "选要删除的任务"));
  // 过滤后可能没有可选项（比如所有任务都未归集）
  const select = elements[0];
  const optionsCount = select && Array.isArray(select.options) ? (select.options as unknown[]).length : 0;
  if (optionsCount === 0) return undefined;
  if (kind === "task-rename") {
    elements.push({
      tag: "input",
      name: "new_name",
      label: { tag: "plain_text", content: "新名字" },
      placeholder: { tag: "plain_text", content: "40 字以内" },
      max_length: 40,
      required: true,
    });
  }
  elements.push(
    submitButton(
      kind === "task-rename" ? "task-rename-submit" : kind === "task-leave" ? "task-leave-submit" : "task-delete-submit",
      kind === "task-delete" ? "下一步" : "执行",
      options,
    ),
  );
  return { title: meta.title, hint: meta.hint, elements };
}
