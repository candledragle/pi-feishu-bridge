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
import { normalizeVersionName } from "./versions.ts";
import { VERSION_NAME_PATTERN } from "./release-tasks.ts";

/** 任务集下拉里「不归集」的占位值 */
const NO_COLLECTION = "__none__";
/** 版本下拉里「只建任务、暂不推进」的占位值 */
const NO_VERSION = "__skip__";
/** 单个下拉最多列多少项（卡片体量 + 可点性） */
const MAX_OPTIONS = 20;

/**
 * 任务集选项文案：必须带「（任务集）」后缀。
 * 版本池的任务集常按版本号命名（`v1.3.6`），不加后缀时它与下面的「版本」下拉长得一模一样，
 * 用户会以为出现了两个版本字段（2026-12-04 黄智样反馈）。
 */
function collectionLabel(name: string, kind: "existing" | "new"): string {
  const versionLike = VERSION_NAME_PATTERN.test(name.trim());
  if (kind === "new") return versionLike ? `${name}（新建任务集，不是版本）` : `${name}（新建任务集）`;
  return versionLike ? `${name}（任务集，不是版本）` : `${name}（任务集）`;
}

export type PoolIntentCardContext = {
  /** 已登记的任务集名称（任务集不属于池），用于下拉 */
  collections: Array<{ name: string }>;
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
    // 识别出的集名可能早已登记（同名集）：别把已有集错标成「新建」
    const registered = ctx.collections.some((item) => item.name === intent.collection);
    values.push({ label: collectionLabel(intent.collection, registered ? "existing" : "new"), value: intent.collection });
    seen.add(intent.collection);
  }
  for (const item of ctx.collections) {
    if (values.length >= MAX_OPTIONS) break;
    if (seen.has(item.name)) continue;
    values.push({ label: collectionLabel(item.name, "existing"), value: item.name });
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

/**
 * 识别出的版本能对上哪个已登记版本（归一后相等）；对不上返回 undefined。
 * `1.3.6` 与 `v1.3.6` 在登记表里是两条，对不上就会再登记一条重复版本。
 */
function matchRegisteredVersion(intent: PoolIntent, ctx: PoolIntentCardContext): string | undefined {
  const raw = intent.version?.trim();
  if (!raw) return undefined;
  const target = normalizeVersionName(raw);
  return ctx.versions.find((name) => normalizeVersionName(name) === target);
}

/** 版本下拉：只建不推进 + 进行中版本（归一后去重）；识别到的新版本交给下面的输入框 */
function versionSelect(intent: PoolIntent, ctx: PoolIntentCardContext) {
  const values: Array<{ label: string; value: string }> = [{ label: "只建任务，暂不推进", value: NO_VERSION }];
  const seen = new Set<string>([NO_VERSION]);
  const matched = matchRegisteredVersion(intent, ctx);
  // 先放命中的版本：它是 initial_option，被 MAX_OPTIONS 截掉会让飞书整卡拒收
  if (matched) {
    values.push({ label: matched, value: matched });
    seen.add(matched);
  }
  for (const name of ctx.versions) {
    if (values.length >= MAX_OPTIONS) break;
    if (seen.has(name)) continue;
    values.push({ label: name, value: name });
    seen.add(name);
  }
  return {
    tag: "select_static",
    name: "nl_version",
    placeholder: plain("推进到哪个版本（已有版本；新版本号在下面填）"),
    initial_option: matched ?? NO_VERSION,
    options: values.map((item) => selectOption(item.label, item.value)),
  };
}

/**
 * 新版本号输入框：识别出的版本不在登记表里时预填。
 * 与 `/pool` 的「推进任务到版本」卡同构 —— 一个下拉选已有版本、一个输入框填新版本号，手填优先。
 */
function versionInput(intent: PoolIntent, ctx: PoolIntentCardContext) {
  const matched = matchRegisteredVersion(intent, ctx) !== undefined;
  const prefill = intent.version && !matched ? intent.version.trim() : "";
  return {
    tag: "input",
    name: "nl_version_input",
    placeholder: plain("新版本号，例如 1.3.6（用已有版本就在上面下拉里选）"),
    max_length: 20,
    ...(prefill ? { default_value: prefill } : {}),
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
  const versionText = versionInput(intent, ctx);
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
          versionText,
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
