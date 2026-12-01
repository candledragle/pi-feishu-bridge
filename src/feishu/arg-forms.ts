/**
 * 参数表单卡片：命令缺参数时不再只回「用法：…」，而是发一张带下拉/输入框的卡片。
 *
 * 卡片本身不做事：提交后把选项组装成等价的斜杠命令文本，再丢回 `parsePoolCommand` +
 * `runPoolCommand` 走同一条执行路径 —— 这样「卡片」与「打字」永远只有一份业务逻辑。
 *
 * 飞书卡片的能力边界（踩过）：下拉选项太多用户点不过来，卡片体量也有限，故任务最多列 40 条、
 * 任务集/版本最多列 20 条，超出部分提示改用序号或命令手输。
 */
import type { PoolTask } from "./requirement-pool.ts";
import { UNASSIGNED_COLLECTION } from "./pool-types.ts";

/** 一张参数卡片对应哪条命令 */
export type ArgFormKind =
  | "pool-move"
  | "task-move"
  | "collection-move"
  | "collection-rename"
  | "collection-delete"
  | "collection-new"
  | "pool-undo"
  | "version-new"
  | "version-close"
  | "pool-edit"
  | "pool-assign";

export const ARG_FORM_KINDS: ArgFormKind[] = [
  "pool-move",
  "task-move",
  "collection-move",
  "collection-rename",
  "collection-delete",
  "collection-new",
  "pool-undo",
  "version-new",
  "version-close",
  "pool-edit",
  "pool-assign",
];

export function isArgFormKind(value: string): value is ArgFormKind {
  return (ARG_FORM_KINDS as string[]).includes(value);
}

/** 卡片里最多列多少个选项 */
export const MAX_FORM_TASKS = 40;
export const MAX_FORM_ITEMS = 20;

export type ArgFormCollection = { name: string; pool: string };
export type ArgFormVersion = { name: string; state: string };
export type ArgFormPromoted = { id: string; name: string; stage: string };

export type ArgFormData = {
  planning: PoolTask[];
  promoted: ArgFormPromoted[];
  collections: ArgFormCollection[];
  versions: ArgFormVersion[];
};

/** 每张卡的标题与说明；`hint` 会渲染成正文字，写清「不填会怎样」 */
const FORM_META: Record<ArgFormKind, { title: string; hint: string }> = {
  "pool-move": { title: "任务换池", hint: "选一个规划中的任务，再选目标池。" },
  "task-move": { title: "任务归集", hint: "选一个规划中的任务，再选任务集（没有就先去建）。" },
  "collection-move": { title: "任务集换池", hint: "选任务集与目标池，集下任务会一起换池。" },
  "collection-rename": { title: "任务集改名", hint: "选任务集，填新名字（≤30 字）。" },
  "collection-delete": { title: "删除任务集", hint: "选任务集与删除方式；强删只把任务退回未归集，不删任务。" },
  "collection-new": { title: "新建任务集", hint: "填集名（≤30 字）并选它属于哪个池。" },
  "pool-undo": { title: "撤销推进", hint: "选一个已推进的任务，退回「规划中」并清空版本信息。" },
  "version-new": { title: "新建版本", hint: "填版本号（如 1.4.0），之后可往这个版本推进任务。" },
  "version-close": { title: "关闭版本", hint: "选一个进行中的版本；关掉后不能再往里推进。" },
  "pool-edit": {
    title: "补充需求说明",
    hint: "选一条任务，填要补充的内容；会追加到 01-需求.md 末尾的「补充说明」小节。",
  },
  "pool-assign": {
    title: "指派阶段负责人",
    hint: "选任务 → 选角色（产品 / 开发 / 测试）→ 填姓名。指派后状态流转时就会 @ 到这个人。",
  },
};

function plainOption(text: string, value: string) {
  return { text: { tag: "plain_text", content: text }, value };
}

function inputElement(name: string, label: string, placeholder: string, required: boolean) {
  return {
    tag: "input",
    name,
    label: { tag: "plain_text", content: label },
    placeholder: { tag: "plain_text", content: placeholder },
    max_length: 200,
    required,
  };
}

/** 任务下拉选项：用「序号」当值，和 /task-move 3 这类文本命令共用同一套寻址 */
function taskOptions(tasks: PoolTask[], promoted: ArgFormPromoted[]) {
  const options = tasks.slice(0, MAX_FORM_TASKS).map((task, index) =>
    plainOption(`${index + 1}. ${task.id} · ${task.name}`, String(index + 1)),
  );
  for (const item of promoted.slice(0, MAX_FORM_TASKS)) {
    options.push(plainOption(`${item.id} · ${item.name}（${item.stage}）`, item.id));
  }
  return options;
}

/** 生成参数卡片；数据不足时返回 undefined（调用方回退成文本用法提示） */
export function buildArgFormCard(kind: ArgFormKind, data: ArgFormData): Record<string, unknown> | undefined {
  const meta = FORM_META[kind];
  const elements: Array<Record<string, unknown>> = [
    { tag: "markdown", content: meta.hint },
  ];
  let select: Record<string, unknown> | undefined;

  switch (kind) {
    case "pool-assign": {
      // 指派可能发生在任何阶段，所以规划中 + 已推进都要列出来
      const options = taskOptions(data.planning, data.promoted);
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选任务" }, options, required: true };
      break;
    }
    case "pool-edit":
    case "pool-move":
    case "task-move": {
      const options = taskOptions(data.planning, []);
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选任务" }, options, required: true };
      break;
    }
    case "pool-undo": {
      const options = taskOptions([], data.promoted);
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选已推进任务" }, options, required: true };
      break;
    }
    case "collection-move":
    case "collection-rename": {
      const options = data.collections.slice(0, MAX_FORM_ITEMS).map((item) => plainOption(`${item.name}（${item.pool}）`, item.name));
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选任务集" }, options, required: true };
      break;
    }
    case "collection-delete": {
      const options = data.collections.slice(0, MAX_FORM_ITEMS).map((item) => plainOption(`${item.name}（${item.pool}）`, item.name));
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选任务集" }, options, required: true };
      break;
    }
    case "collection-new":
    case "version-new": {
      break;
    }
    case "version-close": {
      const options = data.versions
        .filter((item) => item.state === "进行中")
        .slice(0, MAX_FORM_ITEMS)
        .map((item) => plainOption(item.name, item.name));
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选版本" }, options, required: true };
      break;
    }
  }

  if (select) elements.push(select);

  // 第二参数：池 / 任务集 / 删除方式
  if (kind === "pool-move" || kind === "collection-move" || kind === "collection-new") {
    elements.push({
      tag: "select_static",
      name: "v2",
      placeholder: { tag: "plain_text", content: "选目标池（默认临时池）" },
      options: [plainOption("临时池", "临时池"), plainOption("版本池", "版本池")],
      required: kind !== "collection-new",
    });
  }
  if (kind === "task-move") {
    const options = data.collections.slice(0, MAX_FORM_ITEMS).map((item) => plainOption(item.name, item.name));
    if (options.length > 0) {
      elements.push({ tag: "select_static", name: "v2", placeholder: { tag: "plain_text", content: "选任务集" }, options, required: true });
    } else {
      elements.push(inputElement("v2", "任务集名", `没有现成任务集，填一个（含「${UNASSIGNED_COLLECTION}」会被忽略）`, true));
    }
  }
  if (kind === "collection-delete") {
    elements.push({
      tag: "select_static",
      name: "v2",
      placeholder: { tag: "plain_text", content: "选删除方式" },
      options: [plainOption("只删空集（有任务会拦下）", "only-empty"), plainOption("强删：任务退回未归集", "force")],
      required: true,
    });
  }
  if (kind === "collection-rename") {
    elements.push(inputElement("text", "新集名", "填新的任务集名字（≤30 字）", true));
  }
  if (kind === "collection-new") {
    elements.push(inputElement("text", "任务集名", "填集名（≤30 字）", true));
  }
  if (kind === "version-new") {
    elements.push(inputElement("text", "版本号", "如 1.4.0", true));
  }
  if (kind === "pool-edit") {
    elements.push(inputElement("text", "补充内容", "比如：上线范围、验收标准、关联模块…", true));
  }
  if (kind === "pool-assign") {
    elements.push({
      tag: "select_static",
      name: "v2",
      placeholder: { tag: "plain_text", content: "选角色" },
      options: [
        plainOption("产品负责人（分析阶段 @ 他）", "产品"),
        plainOption("开发负责人（开发阶段 @ 他）", "开发"),
        plainOption("测试负责人（测试阶段 @ 他）", "测试"),
      ],
      required: true,
    });
    elements.push(inputElement("text", "姓名", "填完整姓名（需在应用可见范围内）", true));
  }

  const truncated =
    data.planning.length > MAX_FORM_TASKS || data.promoted.length > MAX_FORM_TASKS || data.collections.length > MAX_FORM_ITEMS
      ? `\n\n> 选项过多，只列了前面一部分；其余请直接用命令手输（如 \`/${kind} …\`）。`
      : "";

  elements.push({
    tag: "action",
    actions: [
      {
        tag: "button",
        name: "arg_form_submit",
        text: { tag: "plain_text", content: "执行" },
        type: "primary",
        action_type: "form_submit",
        value: { op: "arg-form", form: kind },
      },
    ],
  });

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: meta.title },
    },
    elements: [
      { tag: "markdown", content: `**${meta.title}**\n${meta.hint}${truncated}` },
      {
        tag: "form",
        name: "arg_form",
        elements: elements.filter((el) => el.tag !== "action"),
      },
      elements[elements.length - 1],
    ],
  };
}

/** 把卡片提交值组装成等价斜杠命令文本；非法返回 undefined */
export function buildArgFormCommand(kind: ArgFormKind, formValue: Record<string, unknown> | undefined): string | undefined {
  const pick = (key: string): string => {
    const raw = formValue?.[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" ? value.trim() : "";
  };
  const v1 = pick("v1");
  const v2 = pick("v2");
  const text = pick("text");
  switch (kind) {
    case "pool-move":
      return v1 && v2 ? `/pool-move ${v1} ${v2}` : undefined;
    case "task-move":
      return v1 && v2 ? `/task-move ${v1} ${v2}` : undefined;
    case "collection-move":
      return v1 && v2 ? `/collection-move ${v1} ${v2}` : undefined;
    case "collection-rename":
      return v1 && text ? `/collection-rename ${v1} ${text}` : undefined;
    case "collection-delete":
      if (!v1 || !v2) return undefined;
      return v2 === "force" ? `/collection-delete ${v1} --force` : `/collection-delete ${v1}`;
    case "collection-new":
      return text ? `/collection-new ${text} ${v2 || "临时池"}` : undefined;
    case "pool-undo":
      return v1 ? `/pool-undo ${v1}` : undefined;
    case "version-new":
      return text ? `/version-new ${text}` : undefined;
    case "version-close":
      return v1 ? `/version-close ${v1}` : undefined;
    case "pool-edit":
      return v1 && text ? `/pool-edit ${v1} ${text}` : undefined;
    case "pool-assign":
      return v1 && v2 && text ? `/pool-assign ${v1} ${v2} ${text}` : undefined;
  }
}
