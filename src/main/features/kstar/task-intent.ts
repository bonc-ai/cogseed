import { createLogger } from '../../logger';

/**
 * task-intent.ts — deterministic task-shape detection used by the skip
 * audit (是否"任务形"消息但整轮没进 KSTAR 环的审计标记). Detection is
 * advisory only and never writes KStar state, never blocks anything, and
 * never routes a turn: the Commander decides result routing on its own.
 */

const log = createLogger('kstar.task-intent');

/** Message shapes that are NOT tasks (inverse detection). */
const TRIVIAL_PATTERNS = [
  // Greetings / politeness — word sequences with optional separators
  // ("谢谢，辛苦了", "好的收到", "嗯 好的" all trivial).
  /^(你好|您好|嗨|哈喽|hello|hi|hey|早上好|下午好|晚上好|谢谢|感谢|辛苦了|ok|好的|收到|明白|嗯|好|行|可以|再见|拜拜|谢谢[，,、]辛苦了)([\s。！!？?,.，、]*|$)/i,
  // Pure acknowledgements / single-word confirmations
  /^(嗯+|哦+|对|是|不是|对的对的|没问题|可以的?|就这样|继续|好的继续|接着来)[\s。！!？?,.，]*$/i,
  // Status queries ("where are we", "done?")
  /(到哪|进行到|完成了吗|结束了吗|好了吗|还在吗|在不在|什么状态|进度|现在.*阶段|还差|多久|什么时候好)/i,
  // Punctuation / emoji only
  /^[\s。！!？?,.，~～·、;；:："'""''（）()\[\]【】\-—…]+$/,
  /^[\p{Extended_Pictographic}\u200d]+$/u,
];

/** Task-shaped signals: goal verbs + deliverable nouns. */
const TASK_SIGNALS = [
  /(审查|分析|检查|修复|实现|开发|编写|创建|生成|总结|调研|评估|设计|重构|优化|迁移|部署|测试|验证|对比|梳理|整理|翻译|解释|排查|调试|构建|写|做|完成|处理|解决|研究|规划|评审|验收|输出|提交|推送|统计|汇总|盘点|核算|数一下|数一数)/,
  /(report|review|analy|fix|implement|build|create|write|design|refactor|optimize|migrate|deploy|test|verify|investigat|debug|summar|draft|prepare|audit|evaluate|research|plan|document|tally|calculat|count(s|ed|ing)?\b)/i,
];

/** 文档型研究请求：问句形态（「你看过…文件吗」「你看下这份文档」）同样是有
 *  交付物的任务——读完给结论。名词必须落在文件/文档类上，避免「看一下天气」
 *  这类随口问答被误当任务。 */
const RESEARCH_SIGNALS = [
  /(看|读|查|翻)(过|一下|下|一遍)?[^。！？\n]{0,40}(文件|文档|资料|目录|材料|报告|规范|说明|方案|文章)/,
  /(文件|文档|资料|目录|材料|报告|规范|说明|方案|文章)[^。！？\n]{0,20}(里|中)[^。！？\n]{0,20}(核心|要点|重点|结论|思想|思路|内容|怎么)/,
  /(read|look at|check|review|go through)[^.!?\n]{0,40}(file|document|doc|folder|material|report|spec|article)/i,
];

function hasTaskSignal(text: string): boolean {
  return TASK_SIGNALS.some((pattern) => pattern.test(text)) || RESEARCH_SIGNALS.some((pattern) => pattern.test(text));
}

const MIN_TASK_TEXT = 12;

export interface TaskIntentResult {
  /** True when the message looks like a real task, not trivia. */
  isTask: boolean;
  /** Short human-readable reason (for the hint line). */
  reason?: string;
}

/** Fast deterministic filter: is this message OBVIOUSLY trivial (greeting,
 *  politeness, pure confirmation, status query, punctuation/emoji)? Used by
 *  task-shape detection and the skip audit so both agree on what counts as
 *  trivia; it never routes a turn and never writes KStar state. */
export function isObviouslyTrivial(text: string | undefined): boolean {
  const trimmed = String(text || '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;
  if (!TRIVIAL_PATTERNS.some((pattern) => pattern.test(trimmed))) return false;
  // The status-query pattern is unanchored, so "进度" / "还差" / "多久" match
  // ANYWHERE — including inside a real request ("整理一下这个季度的进度报告",
  // "分析一下竞品的进度报告怎么写"). A message carrying a goal verb or a
  // deliverable noun is never OBVIOUSLY trivial: one extra judge round trip
  // is cheap, silently dropping the task's governance is not.
  return !hasTaskSignal(trimmed);
}

export function detectTaskIntent(text: string | undefined): TaskIntentResult {
  const trimmed = String(text || '').replace(/\s+/g, ' ').trim();
  if (isObviouslyTrivial(trimmed)) return { isTask: false };
  if (!hasTaskSignal(trimmed)) return { isTask: false };
  if (trimmed.length < MIN_TASK_TEXT) return { isTask: false };
  return { isTask: true, reason: 'task signal detected' };
}
