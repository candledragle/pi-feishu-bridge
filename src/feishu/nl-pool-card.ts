/**
 * 自然语言建任务卡片：把 `parsePoolIntent` 识别出的「池 / 任务集 / 版本」预填进一张表单卡片。
 *
 * 为什么是卡片而不是直接照做：池、任务集、版本三者一旦选错，任务会落到错的版本里、
 * 群也会拉错人，返工比确认一次贵得多。卡片只负责「把机器猜的选项摆出来让人改」，
 * 真正的建任务 + 推进 + 拉群在 card-actions.ts 的 `op: "nl-new"` 分支里执行。
 *
 * 飞书卡片约束（踩过）：下拉的 `initial_option` 必须是 options 里已存在的 value，
 * 所以「识别到但还没登记」的任务集/版本要作为选项一起塞进去；选项个数受卡片体量限制，最多 20 个。
 */
import type { PoolIntent } from "./nl-pool-intent.ts";

/** 任务集下拉里「不归集」的占位值 */
const NO_COLLECTION = "__none__";
/** 版本下拉里「只建任务、暂不推进」的占位值 */
const NO_VERSION = "__skip__";
/** 单个下拉最多列多少项（卡片体量 + 可点性） */
const MAX_OPTIONS = 20;

export type PoolIntentCardContext = {
  /** 已登记的任务集（名称 + 池），用于下拉 */
  collections: Array<{ name: string; pool: string }>;
  /** 进行中的版本名（从新到旧） */
  versions: string[];
  /** 本次对话是私聊还是群聊：决定确认后建群时拉不拉全公司 */
  sessionKind: "p2p" | "group";
  /** 发卡时所在的工作区根：会话可能切过工作区，回调里不能再用 daemon 的 process.cwd() */
  cwd: string;
};

function plain(content: string) {
  return { tag: "plain_text", content };
}

function selectOption(label: string, value: string) {
  return { text: plain(label), value };
}

/** 任务集下拉：不归集 + 已有集 + 识别到的新集（去重、截断） */
function collectionSelect(intent: PoolIntent, ctx: PoolIntentCardContext) {
  const values: Array<{ label: string; value: string }> = [{ label: "不归集", value: NO_COLLECTION }];
  const seen = new Set<string>([NO_COLLECTION]);
  if (intent.collection && !seen.has(intent.collection)) {
    values.push({ label: `${intent.collection}（新建）`, value: intent.collection });
    seen.add(intent.collection);
  }
  for (const item of ctx.collections) {
    if (values.length >= MAX_OPTIONS) break;
    if (seen.has(item.name)) continue;
    values.push({ label: `${item.name}（${item.pool}）`, value: item.name });
    seen.add(item.name);
  }
  const initial = intent.collection && seen.has(intent.collection) ? intent.collection : NO_COLLECTION;
  return {
    tag: "select_static",
    name: "nl_collection",
    placeholder: plain("任务集（可不选）"),
    initial_option: initial,
    options: values.map((item) => selectOption(item.label, item.value)),
  };
}

/** 版本下拉：只建不推进 + 进行中版本 + 识别到的新版本 */
function versionSelect(intent: PoolIntent, ctx: PoolIntentCardContext) {
  const values: Array<{ label: string; value: string }> = [{ label: "只建任务，暂不推进", value: NO_VERSION }];
  const seen = new Set<string>([NO_VERSION]);
  if (intent.version && !seen.has(intent.version)) {
    values.push({ label: `${intent.version}（新版本）`, value: intent.version });
    seen.add(intent.version);
  }
  for (const name of ctx.versions) {
    if (values.length >= MAX_OPTIONS) break;
    if (seen.has(name)) continue;
    values.push({ label: name, value: name });
    seen.add(name);
  }
  // 用户明确说了「并拉群 / 推进到 X」，默认就选中那个版本；否则默认不推进，避免手滑把任务推进错版本
  const initial = intent.version && seen.has(intent.version) ? intent.version : NO_VERSION;
  return {
    tag: "select_static",
    name: "nl_version",
    placeholder: plain("推进到哪个版本（可不选）"),
    initial_option: initial,
    options: values.map((item) => selectOption(item.label, item.value)),
  };
}

/** 识别结果说明行：让人一眼看出机器读到了什么，读错了改下拉即可 */
function recognizedMarkdown(intent: PoolIntent): string {
  const lines = [
    "**从你的话里识别出：**",
    `· 池：${intent.pool}`,
    `· 任务集：${intent.collection ?? "（未识别）"}`,
    `· 版本：${intent.version ?? "（未识别）"}`,
    `· 拉群：${intent.wantGroup ? "是" : "否"}`,
  ];
  if (intent.source) lines.push(`· 原话：「${intent.source}」`);
  lines.push("", "确认或改一下下面的选项，点「确认建任务」才会真的建。");
  return lines.join("\n");
}

/**
 * 卡片本体。没有正文时也出卡片（输入框留空让用户补），
 * 因为「建任务到 X 任务集并拉群」这类话本来就没写要做什么。
 */
export function buildPoolIntentCard(intent: PoolIntent, ctx: PoolIntentCardContext): Record<string, unknown> {
  const collection = collectionSelect(intent, ctx);
  const version = versionSelect(intent, ctx);
  return {
    config: { wide_screen_mode: true },
    header: { template: "turquoise", title: plain("确认建任务") },
    elements: [
      { tag: "markdown", content: recognizedMarkdown(intent) },
      {
        tag: "form",
        name: "nl_pool_form",
        elements: [
          {
            tag: "input",
            name: "nl_desc",
            placeholder: plain("一句话说明要做什么（必填）"),
            max_length: 200,
            default_value: intent.desc,
          },
          {
            tag: "select_static",
            name: "nl_pool",
            placeholder: plain("进哪个池"),
            initial_option: intent.pool,
            options: [selectOption("临时池", "临时池"), selectOption("版本池", "版本池")],
          },
          collection,
          version,
          {
            tag: "select_static",
            name: "nl_group",
            placeholder: plain("建完要不要拉个群"),
            initial_option: intent.wantGroup ? "yes" : "no",
            options: [selectOption("建群并拉人", "yes"), selectOption("不建群", "no")],
          },
          {
            tag: "button",
            name: "nl_submit",
            text: plain("确认建任务"),
            type: "primary",
            action_type: "form_submit",
            // sessionKind 与 cwd 跟着卡片走：群聊里点的卡片不该拉全公司；
            // 回调里也拿不到会话 key，只能靠卡片自带的工作区根找需求池
            value: { op: "nl-new", session: ctx.sessionKind, cwd: ctx.cwd },
          },
        ],
      },
    ],
  };
}
