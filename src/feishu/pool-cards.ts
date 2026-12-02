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
export const MAX_CARD_TASKS = 40;

/** 新建任务时可选的任务集个数上限（与参数卡片保持一致） */
export const MAX_CARD_COLLECTIONS = 20;

/** 任务集下拉里「不归集」的占位值：飞书下拉的空值不可靠，用显式标记 */
export const NO_COLLECTION = "__none__";

/** 推进卡片里可选的已登记版本个数上限（再多下拉就点不动，且卡片有体量上限） */
export const MAX_CARD_VERSIONS = 20;

/** 版本号格式：允许 1.2.0 / v1.2 / 2026.11 这类，最长 20 字 */
const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,20}$/;

export type PoolPushAction = { ids: string[]; version: string };

/**
 * 卡片提交回调的 value 解析；非法返回 undefined（回调侧要能静默忽略陌生人构造的垃圾）。
 *
 * 版本号有两条来源：下拉预选/选中的已有版本（version_pick）与手填的新版本号（version）。
 * 手填的优先 —— 用户肯手打说明就是要用它，不能被下拉的默认值盖掉。
 */
export function parsePoolPushActionValue(value: unknown): PoolPushAction | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  // form_submit 会把表单字段包在 value 里，也见过直接平铺的情况，两种都认
  const fields = (raw.form && typeof raw.form === "object" ? raw.form : raw) as Record<string, unknown>;
  const ids = Array.isArray(fields.ids) ? fields.ids.filter((v): v is string => typeof v === "string") : [];
  const typed = typeof fields.version === "string" ? fields.version.trim() : "";
  const picked = typeof fields.version_pick === "string" ? fields.version_pick.trim() : "";
  const version = typed || picked;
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
 *
 * openVersions：已登记且「进行中」的版本名，调用方按登记时间从新到旧传进来（用 versions.ts 的 openVersionNames）；
 * 传了就在表单里多一个下拉并预选第一个，让用户点一下就能推进，不用每次手打版本号。
 */
export function buildPoolPushCard(tasks: PoolTask[], openVersions: string[] = []): object | undefined {
  if (tasks.length === 0) return undefined;
  const shown = tasks.slice(0, MAX_CARD_TASKS);
  const options = shown.map((t) => ({
    text: { tag: "plain_text", content: `${t.id} · ${t.name}（${t.pool}）` },
    value: t.id,
  }));
  const more =
    tasks.length > MAX_CARD_TASKS ? `\n\n仅列出前 ${MAX_CARD_TASKS} 条（共 ${tasks.length} 条），其余请用 /pool-push <需求ID...> <版本号>` : "";
  // 版本下拉：去重后最多 MAX_CARD_VERSIONS 条，第一条是预选项（最近登记的进行中版本）
  const versions = [...new Set(openVersions.map((v) => v.trim()).filter(Boolean))].slice(0, MAX_CARD_VERSIONS);
  const defaultVersion = versions[0];
  const versionPicker =
    versions.length === 0
      ? []
      : [
          {
            tag: "select_static",
            name: "version_pick",
            placeholder: { tag: "plain_text", content: `选已有版本（默认 ${defaultVersion}）` },
            // v1 卡片的预选字段就叫 initial_option；它不生效时 placeholder 也会写明默认值
            initial_option: defaultVersion,
            options: versions.map((name) => ({ text: { tag: "plain_text", content: name }, value: name })),
          },
        ];
  const versionHint = defaultVersion
    ? `已预选最近进行中的版本 ${defaultVersion}；要开新版本就在下面的输入框里填新的版本号（手填优先）。`
    : "填写版本号后提交（推进时会自动登记该版本为进行中）。";
  return {
    config: { wide_screen_mode: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "推进任务到版本" },
    },
    elements: [
      {
        tag: "markdown",
        content: `勾选要推进的${PLANNING_STAGE_DIR}任务，选定版本号后提交；推进后状态变为「分析中」并自动建群。${more}`,
      },
      { tag: "markdown", content: versionHint },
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
          ...versionPicker,
          {
            tag: "input",
            name: "version",
            // 非必填：选了下拉就够；但两个都空时回调侧会提示「版本号必填」，不会静默推进
            placeholder: {
              tag: "plain_text",
              content: defaultVersion ? `新版本号，例如 1.2.0（留空用 ${defaultVersion}）` : "版本号，例如 1.2.0",
            },
            max_length: 20,
            required: false,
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

/** 面板要展示的统计（由调用方从需求池现算，卡片本身不读盘） */
export type PoolPanelStats = {
  tempCount: number;
  versionCount: number;
  collectionCount: number;
  /** 还没归集的任务数（引导用户去 /task-move） */
  looseCount: number;
  /** 现有任务集（名字 + 所属池）：新建任务时下拉里可选，也可不选 */
  collections?: Array<{ name: string; pool: string }>;
};

/** 面板上的按钮动作 */
export type PoolPanelAction =
  /** pool 缺省 = 两个池一起看（跨池筛选） */
  | { op: "list"; pool?: "临时池" | "版本池" }
  | { op: "push-card" }
  | { op: "help" }
  /** 看任务集：池里没任务时也能看见建过哪些集 */
  | { op: "collections" }
  /** 建任务集：名字为空时把空串交给上层报错，不要静默丢弃 */
  | { op: "collection-new"; pool: "临时池" | "版本池"; name: string }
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
    text: { tag: "plain_text", content: `${item.name}（${item.pool}）` },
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
        // 建任务集用独立 form，字段名与建任务那个 form 完全错开（pool/desc vs collection_pool/collection_name），
        // 因为飞书的 formValue 是把整张卡所有 form 字段按 name 合并后一起回传的，重名会串味。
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
            tag: "select_static",
            name: "collection_pool",
            placeholder: { tag: "plain_text", content: "挂在哪个池（默认临时池）" },
            options: [
              { text: { tag: "plain_text", content: "临时池" }, value: "临时池" },
              { text: { tag: "plain_text", content: "版本池" }, value: "版本池" },
            ],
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
    return { op: "collection-new", pool: poolOf(form.collection_pool), name };
  }
  if (op === "push-card") return { op: "push-card" };
  if (op === "help") return { op: "help" };
  return undefined;
}

/** 入池卡片提交后的动作：池 + 任务集 */
export type DraftIntakeAction = { pool: "临时池" | "版本池"; collection: string };

/**
 * 生成「草稿入池」卡片：把 agent 存下的草稿展示出来，让用户选池与任务集。
 * 为什么不直接入池：聊到一半的东西不该变成正式任务，得用户点头才落库。
 */
export function buildDraftIntakeCard(
  draft: { title: string; desc: string; doc?: string; pool?: string },
  stale: boolean,
  createdAt: string,
): Record<string, unknown> {
  const body: string[] = [`**草稿：**${draft.title}`, "", `**描述：**${draft.desc}`];
  if (draft.doc) {
    const flat = draft.doc.replace(/\s+/g, " ");
    body.push("", `**正文：**${flat.slice(0, 200)}${flat.length > 200 ? "…" : ""}`);
  } else {
    body.push("", "**正文：**（无，只有一句话描述；可先发 /pool-edit 补）");
  }
  if (stale) {
    body.push("", `> ⚠️ 这份草稿创建于 ${createdAt.slice(0, 10)}，可能已过时，落库前先看一眼。`);
  }
  const defaultPool = draft.pool === "版本池" ? "版本池" : "临时池";
  return {
    config: { wide_screen_mode: true },
    header: {
      template: "turquoise",
      title: { tag: "plain_text", content: "把需求草稿加入任务池" },
    },
    elements: [
      { tag: "markdown", content: body.join("\n") },
      {
        tag: "form",
        name: "draft_form",
        elements: [
          {
            tag: "select_static",
            name: "pool",
            // v1 卡片没有 defaultValue，默认值靠 placeholder 表达；未选时按临时池算
            placeholder: { tag: "plain_text", content: `进哪个池（默认${defaultPool}）` },
            options: [
              { text: { tag: "plain_text", content: "临时池" }, value: "临时池" },
              { text: { tag: "plain_text", content: "版本池" }, value: "版本池" },
            ],
          },
          {
            tag: "input",
            name: "collection",
            placeholder: { tag: "plain_text", content: "任务集（可留空，不存在会自动建）" },
            max_length: 30,
          },
          {
            tag: "button",
            name: "draft_submit",
            text: { tag: "plain_text", content: "确认入池" },
            type: "primary",
            action_type: "form_submit",
            value: { op: "draft-add" },
          },
        ],
      },
    ],
  };
}

/** 解析入池卡片回调；下拉未动时按临时池算，任务集可空 */
export function parseDraftIntakeValue(value: unknown, formValue?: unknown): DraftIntakeAction | undefined {
  const raw = (value ?? {}) as Record<string, unknown>;
  if (raw.op !== "draft-add") return undefined;
  const form = formValue && typeof formValue === "object" ? (formValue as Record<string, unknown>) : {};
  const pool = form.pool === "版本池" ? "版本池" : "临时池";
  const collection = typeof form.collection === "string" ? form.collection.trim().slice(0, 30) : "";
  return { pool, collection };
}

/** 面板与说明文案共用的命令清单（用户不用背，点「全部命令」就能看到） */
export function poolHelpText(): string {
  return [
    "【任务池：池 → 任务集 → 任务】",
    "· /pool — 打开按钮面板（新建 / 看池 / 推进 / 说明）",
    "· /pool-add — 把会话里聊出来的需求草稿入池（推荐：先看草稿再选池选集）",
    "· /stage-owners 开发中 @张三 @李四 — 绑定该阶段固定 @ 人（绑一次，之后所有任务自动 @）",
    "· /pool-new <描述> [临时池|版本池] — 建一条规划中任务（默认临时池）",
    "· /pool-edit <序号> <补充内容> — 把补充内容追加到该任务的 01-需求.md",
    "· 任何命令不带参数直接发（如 /pool-move）→ 会回一张参数卡片，选完点「执行」",
    "· /pool-temp、/pool-version — 看两个池的清单（每条带序号）",
    "· /pool-push — 勾选卡片推进到版本；也可 /pool-push 1,3 1.4.0",
    "· /pool-move <序号|ID> <临时池|版本池> — 换池（已推进的任务也能换；任务集归属会自动跟着走）",
    "· /pool-undo <序号|ID> — 撤销推进，退回规划中",
    "· /collection-new <名字> [池]、/collection-list — 任务集（名字可带空格）",
    "· /task-move <序号|ID> <任务集> — 归集（集不存在自动建）",
    "· /collection-move <任务集> <池> — 任务集整体换池",
    "· /version-new <版本号>、/version-close <版本号> — 建版本 / 关版本",
    "· /version-list — 版本需求数与状态分布",
    "· /collection-rename <旧集名> | <新集名>、/collection-delete <集> [--force] — 任务集改名 / 删除（名字带空格时用 | 分隔）",
    "· /pool-sync — 从 feedback 多维表格拉新问题入版本池",
    "序号就是 /pool-temp 列表里每条前面的数字，不用抄长 ID。",
  ].join("\n");
}
