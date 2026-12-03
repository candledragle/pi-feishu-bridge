/**
 * 任务池面板卡片（/pool）：统计 + 操作按钮 + 结果区（清单 / 命令说明）+ 两个表单。
 *
 * 从 pool-cards.ts 拆出来：那个文件已经承载「推进到版本」「草稿入池」等多张卡，
 * 面板这张容量最大、还会继续长，单放一处更好维护。
 *
 * 2026-12-03 改造（用户要求）：点面板上的按钮不再另发消息，而是**就地刷新本卡片**，
 * 结果用折叠面板展示。为此卡片升到 JSON 2.0：
 * - 2.0 不再支持 `action` 容器，按钮直接放进 `column_set` 分栏里（一行几个按钮）；
 * - 2.0 的 `form` 只能挂在根节点（body.elements），不能塞进折叠面板，所以两个表单留在根层；
 * - 2.0 若传了不支持的属性会直接报错（1.0 是静默忽略），故 `note` 之类 v1 组件一律不用。
 */

/** 新建任务时可选的任务集个数上限（与参数卡片保持一致） */
export const MAX_CARD_COLLECTIONS = 20;

/** 任务集下拉里「不归集」的占位值：飞书下拉的空值不可靠，用显式标记 */
export const NO_COLLECTION = "__none__";

/**
 * 结果区正文字符上限：清单/命令说明都是 markdown 单元，整卡有体积限制，
 * 超长就在这里截断并留一句提示，避免整张卡发不出去。
 */
const MAX_VIEW_CHARS = 3000;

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
 * 面板里的一块结果区（点按钮后就地展示，不再单独发一条消息）。
 * 标题与正文都是 markdown 纯文本，由调用方组装（卡片本身不查数据）。
 */
export type PoolPanelView = {
  /** 折叠面板标题，如「临时池（3 条）」 */
  title: string;
  /** 正文（markdown） */
  content: string;
};

/** 面板顶部的一次性结果提示（建任务成功/失败等） */
export type PoolPanelNotice = {
  level: "success" | "error" | "info";
  content: string;
};

const NOTICE_ICON: Record<PoolPanelNotice["level"], string> = {
  success: "✅",
  error: "⚠️",
  info: "ℹ️",
};

/** 面板按钮：2.0 的回传参数走 behaviors，不再有 `action` 容器 */
function panelButton(
  label: string,
  value: Record<string, unknown>,
  type: "default" | "primary" = "default",
): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content: label },
    type,
    behaviors: [{ type: "callback", value }],
  };
}

/**
 * 一行等宽按钮。2.0 没有 `action` 容器，用 column_set + weighted 列铺满整行；
 * 一行放 5 个以上在窄屏会挤，调用方自己分行。
 */
function buttonRow(buttons: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "flow",
    background_style: "default",
    columns: buttons.map((button) => ({
      tag: "column",
      width: "weighted",
      weight: 1,
      vertical_align: "center",
      elements: [button],
    })),
  };
}

/** 结果区：默认展开的折叠面板，用户可收起把表单让回视口 */
function viewPanel(view: PoolPanelView): Record<string, unknown> {
  const content =
    view.content.length > MAX_VIEW_CHARS
      ? `${view.content.slice(0, MAX_VIEW_CHARS)}\n\n> 内容过长已截断，完整结果请用对应的斜杠命令查看。`
      : view.content;
  return {
    tag: "collapsible_panel",
    element_id: "pool_panel_view",
    expanded: true,
    header: {
      title: { tag: "plain_text", content: view.title },
      vertical_align: "center",
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements: [{ tag: "markdown", content: content || "（暂无内容）" }],
  };
}

/**
 * 任务池面板卡片：把「记命令名」换成「点按钮」，点完就地刷新这张卡。
 * 新建任务 / 新建任务集用 form（飞书表单里输入 + 选择），其余是普通按钮。
 */
export function buildPoolPanelCard(
  stats: PoolPanelStats,
  /** 带工作区根才出「版本与发版审查」按钮：卡片回调在 daemon 里跑，没有 cwd 就找不到需求池 */
  options: {
    cwd?: string;
    /** 结果区（看池 / 看任务集 / 全部命令）：有就在按钮下方展开显示 */
    view?: PoolPanelView;
    /** 一次性结果提示（建任务、建任务集的成败） */
    notice?: PoolPanelNotice;
  } = {},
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

  const elements: Array<Record<string, unknown>> = [
    { tag: "markdown", content: summary },
  ];

  if (options.notice) {
    elements.push({
      tag: "markdown",
      content: `${NOTICE_ICON[options.notice.level]} ${options.notice.content}`,
    });
  }

  elements.push(
    buttonRow([
      panelButton("看临时池", { op: "list", pool: "临时池" }),
      panelButton("看版本池", { op: "list", pool: "版本池" }),
      panelButton("看全部任务", { op: "list" }),
    ]),
    // 任务集单独一行：一行放 5 个按钮在窄屏会挤成一团
    buttonRow([
      panelButton("看任务集", { op: "collections" }),
      panelButton("推进到版本", { op: "push-card" }, "primary"),
      panelButton("全部命令", { op: "help" }),
      ...(options.cwd ? [panelButton("版本管理", { op: "versions", cwd: options.cwd })] : []),
    ]),
  );

  // 结果区挨着按钮放：用户点完不用滚到卡片最底部才看见结果
  if (options.view) elements.push(viewPanel(options.view));

  // 两个 form 必须留在根节点（2.0 限制），所以放在结果区之后
  elements.push(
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
          // action_type 是 2.0 仍在沿用「历史属性」，form_action_type 才是 2.0 新写法，两个都写
          action_type: "form_submit",
          form_action_type: "submit",
          behaviors: [{ type: "callback", value: { op: "new" } }],
        },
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
          form_action_type: "submit",
          behaviors: [{ type: "callback", value: { op: "collection-new" } }],
        },
      ],
    },
  );

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "任务池面板" },
    },
    body: { elements },
  };
}

/**
 * 解析面板卡片的回调：
 * - 普通按钮：`action.value = { op, pool? }`（2.0 里来自 behaviors[].value，回调结构不变）
 * - 表单提交：`action.formValue = { desc, pool }`，按钮自己的 value 也带 `{ op:"new" }`
 *
 * 表单这里额外按字段名兜底分派：官方 2.0 表单示例里提交按钮**不写 behaviors**，
 * 回调的 `action.value` 可能整个是空的，此时 `desc` / `collection_name` 字段名
 * 是唯一能判断「提交的是哪个表单」的依据。
 */
export function parsePoolPanelActionValue(
  value: unknown,
  formValue?: unknown,
): PoolPanelAction | undefined {
  const raw = (value ?? {}) as Record<string, unknown>;
  const form = (formValue && typeof formValue === "object" ? formValue : {}) as Record<string, unknown>;
  const rawOp = typeof raw.op === "string" ? raw.op : "";
  const op =
    rawOp ||
    (typeof form.desc === "string"
      ? "new"
      : typeof form.collection_name === "string"
        ? "collection-new"
        : "");
  const poolOf = (input: unknown): "临时池" | "版本池" =>
    input === "版本池" ? "版本池" : "临时池";

  if (op === "new") {
    const desc = typeof form.desc === "string" ? form.desc.trim() : "";
    // 说明为空不在这里丢弃：交给上层的 createPlannedTask 回一句「任务说明不能为空」，
    // 否则用户点了「建任务」没有任何反馈，只能猜哪里填错了。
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
    const name = typeof form.collection_name === "string" ? form.collection_name.trim().slice(0, 30) : "";
    // 名字为空不在这里丢弃：交给 ensureCollection 回一句「任务集名字不能为空」，
    // 否则用户点了按钮什么反应都没有，只能猜哪里错了。
    return { op: "collection-new", name };
  }
  if (op === "push-card") return { op: "push-card" };
  if (op === "help") return { op: "help" };
  return undefined;
}
