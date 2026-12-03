/**
 * 任务池面板各页的按钮与表单（2026-12-03 用户要求：任务池相关的斜杠命令只保留 /pool，
 * 其他命令都集成进面板）。
 *
 * 一个页只放一类操作，参数表单作为子视图出现（同一张卡里一次只渲染一个表单）：
 * 飞书的 `formValue` 是把整卡所有 form 的字段按 name 合并回传的，多个表单共用 v1/v2 会串味，
 * 所以「点按钮 → 只显示这一个表单 → 提交」是唯一不会踩坑的布局。
 */
import { buildArgFormElements, type ArgFormData } from "./arg-forms.ts";
import { buttonRow, panelButton } from "./pool-panel-ui.ts";
import {
  MAX_CARD_COLLECTIONS,
  NO_COLLECTION,
  POOL_PANEL_PAGES,
  pageOfForm,
  type PoolPanelFormKind,
  type PoolPanelPage,
  type PoolPanelStats,
} from "./pool-panel-types.ts";

/** 要渲染的表单：参数表单需要现读的选项数据，内建表单（建任务/阶段@人）不需要 */
export type PanelFormRender = { kind: PoolPanelFormKind; data?: ArgFormData };

/** 顶部导航：四个分组按钮，当前页用 primary 高亮 */
export function navRow(page: PoolPanelPage): Record<string, unknown> {
  return buttonRow(
    POOL_PANEL_PAGES.map((item) =>
      panelButton(item.label, { op: "page", page: item.page }, item.page === page ? "primary" : "default"),
    ),
  );
}

/**
 * 页头：一级分组（页签条）与二级操作区的分界。
 *
 * 用户反馈（2026-12-03）：「打开任务池面板时自动打开任务下面的二级菜单，
 * 一级菜单和二级菜单分界不明显，希望从 UI 层面解决」。所以用三层区分：
 * 分割线收住上方统计区 → 一行页签按钮（当前页 primary 实心，其余描边）→ 再一条分割线 →
 * 加粗的分组标题（组名 + 一句用途）；下面才是这一组的操作按钮，不再和页签混成一片。
 */
export function pageHeader(page: PoolPanelPage): Array<Record<string, unknown>> {
  const current = POOL_PANEL_PAGES.find((item) => item.page === page) ?? POOL_PANEL_PAGES[0];
  return [
    { tag: "hr" },
    navRow(page),
    { tag: "hr" },
    { tag: "markdown", content: `**${current.label}** · ${current.hint}` },
  ];
}

/** 任务页：清单、建任务、改任务、换池、归集、草稿入池、同步 */
function tasksElements(): Array<Record<string, unknown>> {
  return [
    ...pageHeader("tasks"),
    buttonRow([
      panelButton("看临时池", { op: "list", pool: "临时池", page: "tasks" }),
      panelButton("看版本池", { op: "list", pool: "版本池", page: "tasks" }),
      panelButton("看全部任务", { op: "list", page: "tasks" }),
      panelButton("推进到版本", { op: "push-card" }, "primary"),
    ]),
    buttonRow([
      panelButton("＋新建任务", { op: "form", kind: "new-task" }, "primary"),
      panelButton("改任务说明", { op: "form", kind: "pool-edit" }),
      panelButton("撤销推进", { op: "form", kind: "pool-undo" }),
      panelButton("任务换池", { op: "form", kind: "pool-move" }),
    ]),
    buttonRow([
      panelButton("移入任务集", { op: "form", kind: "task-move" }),
      panelButton("草稿入池", { op: "draft-open" }),
      panelButton("同步需求池", { op: "pool-sync" }),
    ]),
  ];
}

/** 版本页：清单、新建、关闭、完成 */
function versionsElements(options: { cwd?: string }): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [
    ...pageHeader("versions"),
    buttonRow([
      panelButton("新建版本", { op: "form", kind: "version-new" }),
      panelButton("关闭版本", { op: "form", kind: "version-close" }),
      panelButton("完成版本", { op: "form", kind: "version-complete" }, "primary"),
    ]),
  ];
  // 版本清单卡片要工作区根才能在回调里定位需求池；没有 cwd 就不出这个按钮
  if (options.cwd) {
    rows.push(buttonRow([panelButton("版本清单与发版审查", { op: "versions", cwd: options.cwd })]));
  }
  return rows;
}

/** 任务集页：任务集是独立分组（不属于池），所以建集不再选池 */
function collectionsElements(): Array<Record<string, unknown>> {
  return [
    ...pageHeader("collections"),
    buttonRow([
      panelButton("看任务集", { op: "collections" }),
      panelButton("＋新建任务集", { op: "form", kind: "collection-new" }, "primary"),
      panelButton("集改名", { op: "form", kind: "collection-rename" }),
      panelButton("删除任务集", { op: "form", kind: "collection-delete" }),
    ]),
    buttonRow([panelButton("集内任务整体换池", { op: "form", kind: "collection-move" })]),
  ];
}

/** 设置页：阶段固定 @ 人（卡片里填姓名，后端解析 open_id）、命令说明 */
function settingsElements(): Array<Record<string, unknown>> {
  return [
    ...pageHeader("settings"),
    buttonRow([
      panelButton("阶段固定 @ 人", { op: "form", kind: "stage-owners" }),
      panelButton("解绑阶段 @ 人", { op: "form", kind: "stage-owners-clear" }),
      panelButton("命令说明", { op: "help" }),
    ]),
  ];
}

/** 组装某一页的按钮元素（不含统计、提示条、结果区、表单） */
export function pageElements(
  page: PoolPanelPage,
  options: { cwd?: string } = {},
): Array<Record<string, unknown>> {
  if (page === "versions") return versionsElements(options);
  if (page === "collections") return collectionsElements();
  if (page === "settings") return settingsElements();
  // 默认页就是任务页：面板一打开（以及旧卡回调里页名不可识别时）都落到这里
  return tasksElements();
}

/** 建任务表单：字段名 desc / pool / collection，与参数表单的 v1/v2 不冲突 */
function newTaskForm(stats: PoolPanelStats): Record<string, unknown> {
  const collectionOptions = (stats.collections ?? []).slice(0, MAX_CARD_COLLECTIONS).map((item) => ({
    text: { tag: "plain_text", content: item.name },
    value: item.name,
  }));
  const collectionSelect =
    collectionOptions.length > 0
      ? [
          {
            tag: "select_static",
            name: "collection",
            placeholder: { tag: "plain_text", content: "任务集（可不选 = 不归集）" },
            options: [
              { text: { tag: "plain_text", content: "不归集" }, value: NO_COLLECTION },
              ...collectionOptions,
            ],
          },
        ]
      : [];
  return {
    tag: "form",
    name: "pool_new_form",
    elements: [
      {
        tag: "input",
        name: "desc",
        placeholder: { tag: "plain_text", content: "新建任务：一句话说明要做什么" },
        max_length: 200,
      },
      {
        tag: "select_static",
        name: "pool",
        placeholder: { tag: "plain_text", content: "进哪个池（默认临时池）" },
        options: [
          { text: { tag: "plain_text", content: "临时池" }, value: "临时池" },
          { text: { tag: "plain_text", content: "版本池" }, value: "版本池" },
        ],
      },
      ...collectionSelect,
      {
        tag: "button",
        name: "pool_new_submit",
        text: { tag: "plain_text", content: "建任务" },
        type: "primary",
        // action_type 是 2.0 仍在沿用「历史属性」，form_action_type 才是 2.0 新写法，两个都写
        action_type: "form_submit",
        form_action_type: "submit",
        behaviors: [{ type: "callback", value: { op: "new", page: "tasks" } }],
      },
    ],
  };
}

/** 阶段固定 @ 人表单：飞书卡片不能 @ 人，所以填姓名由后端在可见成员里解析 */
function stageOwnersForm(): Record<string, unknown> {
  return {
    tag: "form",
    name: "pool_stage_owners_form",
    elements: [
      {
        tag: "select_static",
        name: "v1",
        placeholder: { tag: "plain_text", content: "选阶段" },
        options: [
          { text: { tag: "plain_text", content: "分析中" }, value: "分析中" },
          { text: { tag: "plain_text", content: "开发中" }, value: "开发中" },
          { text: { tag: "plain_text", content: "测试中" }, value: "测试中" },
          { text: { tag: "plain_text", content: "待发布" }, value: "待发布" },
        ],
        required: true,
      },
      {
        tag: "input",
        name: "v2",
        label: { tag: "plain_text", content: "姓名" },
        placeholder: { tag: "plain_text", content: "填姓名，多人用逗号分隔；填「所有人」= @所有人" },
        max_length: 200,
        required: true,
      },
      {
        tag: "button",
        name: "pool_stage_owners_submit",
        text: { tag: "plain_text", content: "绑定" },
        type: "primary",
        action_type: "form_submit",
        form_action_type: "submit",
        behaviors: [{ type: "callback", value: { op: "stage-owners-bind" } }],
      },
    ],
  };
}

const STAGE_OWNERS_HINT =
  "**绑定阶段固定 @ 人**\n绑一次，之后所有任务流转到该阶段都会自动 @ 他们。\n" +
  "· 填姓名（如 `张三`），多人用逗号分隔（`张三，李四`）；填 `所有人` 表示 @所有人。\n" +
  "· 重名会提示候选，请在输入里写得更完整。";

/** 解绑表单：只选阶段（飞书卡片不能 @ 人，这里只做“把绑定删掉”） */
function stageOwnersClearForm(): Record<string, unknown> {
  return {
    tag: "form",
    name: "pool_stage_owners_clear_form",
    elements: [
      {
        tag: "select_static",
        name: "v1",
        placeholder: { tag: "plain_text", content: "选要解绑的阶段" },
        options: [
          { text: { tag: "plain_text", content: "分析中" }, value: "分析中" },
          { text: { tag: "plain_text", content: "开发中" }, value: "开发中" },
          { text: { tag: "plain_text", content: "测试中" }, value: "测试中" },
          { text: { tag: "plain_text", content: "待发布" }, value: "待发布" },
        ],
        required: true,
      },
      {
        tag: "button",
        name: "pool_stage_owners_clear_submit",
        text: { tag: "plain_text", content: "解绑" },
        type: "danger",
        action_type: "form_submit",
        form_action_type: "submit",
        behaviors: [{ type: "callback", value: { op: "stage-owners-clear" } }],
      },
    ],
  };
}

/**
 * 表单子视图：一次只渲染一个表单。
 * 参数表单数据不足（比如还没有版本可选）时回一句可直接照做的提示，而不是空白卡。
 */
export function formElements(
  form: PanelFormRender,
  options: { cwd?: string; stats: PoolPanelStats },
): Array<Record<string, unknown>> {
  if (form.kind === "new-task") {
    return [
      { tag: "markdown", content: "**新建任务**\n一句话说明要做什么，选好池（可不归集）。" },
      newTaskForm(options.stats),
    ];
  }
  if (form.kind === "stage-owners") {
    return [{ tag: "markdown", content: STAGE_OWNERS_HINT }, stageOwnersForm()];
  }
  if (form.kind === "stage-owners-clear") {
    return [
      { tag: "markdown", content: "**解绑阶段固定 @ 人**\n选一个阶段，确认后这个阶段不再自动 @ 人。" },
      stageOwnersClearForm(),
    ];
  }
  const built = buildArgFormElements(form.kind, form.data ?? { planning: [], promoted: [], collections: [], versions: [] }, {
    panel: true,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
  if (!built) {
    return [
      {
        tag: "markdown",
        content: "现在没有可选项（比如还没有任务、任务集或进行中的版本），先建一个再回来。",
      },
    ];
  }
  // 提交按钮在 built.elements 末尾：飞书要求 form 容器里必须有 form_submit 按钮
  return [
    { tag: "markdown", content: `**${built.title}**\n${built.hint}` },
    { tag: "form", name: "pool_arg_form", elements: built.elements },
  ];
}

/** 表单下方的「返回」按钮：回到该表单所属的页 */
export function backRow(kind: PoolPanelFormKind): Record<string, unknown> {
  return buttonRow([panelButton("← 返回", { op: "page", page: pageOfForm(kind) })]);
}
