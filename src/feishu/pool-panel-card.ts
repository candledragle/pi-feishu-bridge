/**
 * 任务池面板卡片（/pool）：统计 + 建任务表单 + 各类操作按钮 + 建任务集表单。
 *
 * 从 pool-cards.ts 拆出来：那个文件已经承载「推进到版本」「草稿入池」等多张卡，
 * 面板这张容量最大、还会继续长（原地更新后要放清单与命令说明），单放一处更好维护。
 */

/** 新建任务时可选的任务集个数上限（与参数卡片保持一致） */
export const MAX_CARD_COLLECTIONS = 20;

/** 任务集下拉里「不归集」的占位值：飞书下拉的空值不可靠，用显式标记 */
export const NO_COLLECTION = "__none__";

/** 面板要展示的统计（由调用方从需求池现算，卡片本身不读盘） */
export type PoolPanelStats = {
  tempCount: number;
  versionCount: number;
  collectionCount: number;
  /** 还没归集的任务数（引导用户去 /task-move） */
  looseCount: number;
  /** 现有任务集名称（任务集不属于池）：新建任务时下拉里可选，也可不选 */
  collections?: Array<{ name: string }>;
};

/** 面板上的按钮动作 */
export type PoolPanelAction =
  /** pool 缺省 = 两个池一起看（跨池筛选） */
  | { op: "list"; pool?: "临时池" | "版本池" }
  | { op: "push-card" }
  | { op: "help" }
  /** 看任务集：池里没任务时也能看见建过哪些集 */
  | { op: "collections" }
  /** 建任务集：名字为空时把空串交给上层报错，不要静默丢弃（任务集不属于池） */
  | { op: "collection-new"; name: string }
  | { op: "new"; pool: "临时池" | "版本池"; desc: string; /** 空串 = 不归集 */ collection: string };

/**
 * 任务池面板卡片：把「记命令名」换成「点按钮」。
 * 新建任务用 form（飞书表单里输入描述 + 选池），其余是普通按钮。
 */
export function buildPoolPanelCard(
  stats: PoolPanelStats,
  /** 带工作区根才出「版本与发版审查」按钮：卡片回调在 daemon 里跑，没有 cwd 就找不到需求池 */
  options: { cwd?: string } = {},
): Record<string, unknown> {
  const summary = [
    `临时池 ${stats.tempCount} 条 · 版本池 ${stats.versionCount} 条`,
    `任务集 ${stats.collectionCount} 个 · 未归集 ${stats.looseCount} 条`,
  ].join("\n");
  // 新建任务时可选任务集；没建过任何集就不出这个下拉（一个只有「不归集」的控件没意义）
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
    config: { wide_screen_mode: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "任务池面板" },
    },
    elements: [
      { tag: "markdown", content: summary },
      {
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
            action_type: "form_submit",
            value: { op: "new" },
          },
        ],
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "看临时池" },
            type: "default",
            value: { op: "list", pool: "临时池" },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "看版本池" },
            type: "default",
            value: { op: "list", pool: "版本池" },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "看全部任务" },
            type: "default",
            value: { op: "list" },
          },
        ],
      },
      {
        // 任务集单独一行：一行放 5 个按钮在窄屏会挤成一团
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "看任务集" },
            type: "default",
            value: { op: "collections" },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "推进到版本" },
            type: "primary",
            value: { op: "push-card" },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "全部命令" },
            type: "default",
            value: { op: "help" },
          },
          ...(options.cwd
            ? [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "版本管理" },
                  type: "default",
                  value: { op: "versions", cwd: options.cwd },
                },
              ]
            : []),
        ],
      },
      {
        // 建任务集用独立 form，字段名与建任务那个 form 完全错开（desc vs collection_name），
        // 因为飞书的 formValue 是把整张卡所有 form 字段按 name 合并后一起回传的，重名会串味。
        // 任务集已与池解耦（2026-12-03）：这里不再有「挂在哪个池」的下拉。
        tag: "form",
        name: "pool_collection_form",
        elements: [
          {
            tag: "input",
            name: "collection_name",
            placeholder: { tag: "plain_text", content: "新建任务集：集名（≤30 字）" },
            max_length: 30,
          },
          {
            tag: "button",
            name: "collection_new_submit",
            text: { tag: "plain_text", content: "建任务集" },
            type: "default",
            action_type: "form_submit",
            value: { op: "collection-new" },
          },
        ],
      },
    ],
  };
}

/**
 * 解析面板卡片的回调：
 * - 普通按钮：`action.value = { op, pool? }`
 * - 表单提交：`action.formValue = { desc, pool }`，按钮自己的 value 也带 `{ op:"new" }`
 */
export function parsePoolPanelActionValue(
  value: unknown,
  formValue?: unknown,
): PoolPanelAction | undefined {
  const raw = (value ?? {}) as Record<string, unknown>;
  const op = typeof raw.op === "string" ? raw.op : "";
  const poolOf = (input: unknown): "临时池" | "版本池" =>
    input === "版本池" ? "版本池" : "临时池";

  if (op === "new" && formValue && typeof formValue === "object") {
    const form = formValue as Record<string, unknown>;
    const desc = typeof form.desc === "string" ? form.desc.trim() : "";
    if (!desc) return undefined;
    // 任务集可留空：显式「不归集」标记与空值都归成空串
    const rawCollection = typeof form.collection === "string" ? form.collection : "";
    const collection =
      rawCollection && rawCollection !== NO_COLLECTION ? rawCollection.trim().slice(0, 30) : "";
    return { op: "new", pool: poolOf(form.pool), desc: desc.slice(0, 200), collection };
  }
  if (op === "list") {
    // 不带 pool = 看两个池（跨池筛选）；带了就只看那一个
    return raw.pool === undefined ? { op: "list" } : { op: "list", pool: poolOf(raw.pool) };
  }
  if (op === "collections") return { op: "collections" };
  if (op === "collection-new") {
    const form = (formValue && typeof formValue === "object" ? formValue : {}) as Record<string, unknown>;
    const name = typeof form.collection_name === "string" ? form.collection_name.trim().slice(0, 30) : "";
    // 名字为空不在这里丢弃：交给 ensureCollection 回一句「任务集名字不能为空」，
    // 否则用户点了按钮什么反应都没有，只能猜哪里错了。
    return { op: "collection-new", name };
  }
  if (op === "push-card") return { op: "push-card" };
  if (op === "help") return { op: "help" };
  return undefined;
}
