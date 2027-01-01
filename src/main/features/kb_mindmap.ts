import { MINDMAP_ARCHIVE_MAX_NODES, mindmapSvg, mindmapMarkdown } from '../../shared/mindmap-view';
/**
 * KB multi-level mind map (知识库多级脑图，本地化 notebooklm mind-map 协议).
 *
 * 改造自 `NotebookLM相关skill/notebooklm`：保留其 mind-map 的**层级 JSON 产物协议**
 * （`{"root":{"label","children":[…]}}`，供可视化工具），但数据源/执行引擎从
 * Google NotebookLM 云换为 CogSeed 本地——基于库内 ready 文档要点（与 kb_summary
 * 同源），由本地 LLM（DeepSeek）生成 2–3 层层级树，全程不上云。
 *
 * 只读管线：不写 chats/artifacts；库指纹缓存；失败降级为单节点。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createLogger } from '../logger';
import { maskId } from '../util/log-redact';
import { userLocalRoot } from '../paths';
import { collectReadyDocs } from './kb_summary';

const log = createLogger('kb-mindmap');
const CACHE_MAX = 50;
/** 基于对话文本生成时的输入截断（防止超长回答撑爆 LLM 上下文） */
const DOC_CHAR_CAP = 4000;
/** LLM 单次脑图生成超时（网络不可达/模型卡住时降级为单节点，避免 UI 无限等待）。
 *  注意该预算包含「模型 turn 排队等待 + 模型推理 + 流式输出」全程：实测
 *  DeepSeek 高峰期单次响应可达 60–90s，若用户同时跑 agent 长对话还会叠加排队，
 *  45s 会把正常请求误杀成单节点，故放宽到 120s。超时仍降级，且迟到结果会被缓存
 *  （见 runMindAttempt 的 late-cache），重试可秒出，不会每次都干等。
 *  2026-09-16：采样预算从 ~900 字放开到最多 30k 字（`kb_summary.collectReadyDocLines`），
 *  prefill 与输出（最多 120 节点）都显著变长，120s 会开始误杀正常请求 → 放宽到 180s，
 *  与 kb_summary 的 SUMMARY_LLM_TIMEOUT_MS 保持同一预算。 */
const MIND_LLM_TIMEOUT_MS = 180 * 1000;

/** 给 Promise 加超时：超时 reject（调用方 catch 后降级）。 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`LLM timeout after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

export interface KbMindNode {
  label: string;
  children: KbMindNode[];
  /** 节点内容主要来源文档名（溯源用，可选）。 */
  source?: string;
}

/** 脑图作用域。renderer 请求了哪个作用域，就必须收到同一个作用域的回执。 */
export type KbMindScope = 'doc' | 'docs' | 'dir' | 'space' | 'text';

export interface KbMindResult {
  root: KbMindNode;
  source: 'generated' | 'cached' | 'degraded';
  /** 降级原因（source='degraded' 时存在），供 UI 区分提示与重试引导：
   *  - empty        ：库内没有 ready 文档要点，根本没调 LLM；
   *  - not-found    ：指定了 `doc` 但库里找不到这个 ready 文件（没索引完/被移动）；
   *  - timeout      ：LLM 排队+推理超过 MIND_LLM_TIMEOUT_MS 被掐断；
   *  - model-failed ：模型调用返回失败（provider down / 解析失败等）。 */
  reason?: 'empty' | 'not-found' | 'timeout' | 'model-failed';
  fingerprint: string;
  /**
   * **本次实际作用域**（回执）。渲染层必须校验它：请求 `doc` 却拿到别的作用域，
   * 说明这个主进程版本没实现/忽略了 `doc` 参数——此时**必须丢弃结果并提示重启**，
   * 绝不能把整库脑图当成本文档脑图展示。
   *
   * 真机事故（2026-09-16）：渲染层已更新（传 `doc`）而主进程仍是旧代码（不认识
   * `doc`，静默退回"整库前 10 个文件"），于是一份"仅本文档"的 ECS 早会转写脑图里
   * 全是 `1/`、`11/16/`、`from-tasks/` 里别的文件的内容，用户完全看不出问题出在作用域。
   */
  scope: KbMindScope;
  /** 实际纳入 prompt 的文件相对路径。`scope='doc'` 时**必须恰好 1 个且等于请求值**。 */
  files: string[];
}

export interface KbMindDeps {
  complete: (opts: {
    userId: string;
    message: string;
    systemPrompt: string;
    sessionId: string;
  }) => Promise<{ ok: boolean; text: string; error: string }>;
}

/** 保存的脑图：作用域 key → 根节点 + 保存时间（用户 local 数据 JSON）。 */
export interface SavedMind {
  root: KbMindNode;
  savedAt: number;
}

const MIND_STORE_MAX = CACHE_MAX;
const MIND_KEY_MAX = 512;
const MIND_LABEL_MAX = 1_000;
const MIND_TREE_JSON_MAX = 2 * 1024 * 1024;
const SAFE_SPACE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SAFE_KEY_PATH = /^[^\u0000-\u001f]{1,500}$/;

const mindStoreFile = (userId: string) => path.join(userLocalRoot(userId), 'kb-mindmaps.json');

function readStore(userId: string): Record<string, SavedMind> {
  try {
    const store = JSON.parse(fs.readFileSync(mindStoreFile(userId), 'utf8'));
    if (!store || typeof store !== 'object' || Array.isArray(store)) return {};
    return Object.fromEntries(Object.entries(store as Record<string, unknown>)
      .flatMap(([key, value]): Array<[string, SavedMind]> => {
        if (!isValidMindKey(key) || !value || typeof value !== 'object' || Array.isArray(value)) return [];
        const item = value as SavedMind;
        return typeof item.savedAt === 'number' && isMindNode(item.root) ? [[key, item]] : [];
      })
      .slice(0, MIND_STORE_MAX));
  } catch { return {}; }
}
function writeStore(userId: string, store: Record<string, SavedMind>): void {
  const file = mindStoreFile(userId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = Object.entries(store)
    .sort(([, left], [, right]) => right.savedAt - left.savedAt)
    .slice(0, MIND_STORE_MAX);
  const payload = JSON.stringify(Object.fromEntries(rows), null, 2);
  if (payload.length > MIND_TREE_JSON_MAX * 4) throw new Error('mind map store too large');
  fs.writeFileSync(file, payload, 'utf8');
}

/** 作用域 key：`personal|doc:path` / `workspace:spaceId|doc:path`。分隔符固定两层，防止跨库歧义。 */
export function mindKey(
  scope?: { kind?: string; spaceId?: string | null } | null,
  dir?: string | null,
  doc?: string | null,
): string {
  const kind = scope?.kind === 'workspace' ? 'workspace' : 'personal';
  if (kind === 'workspace') {
    const spaceId = typeof scope?.spaceId === 'string' ? scope.spaceId : '';
    if (!SAFE_SPACE_ID.test(spaceId)) throw new Error('invalid mind map space id');
    return `workspace:${spaceId}|${targetKey(dir, doc)}`;
  }
  return `personal|${targetKey(dir, doc)}`;
}

function targetKey(dir?: string | null, doc?: string | null): string {
  const value = doc || dir || 'root';
  if (!SAFE_KEY_PATH.test(value)) throw new Error('invalid mind map key');
  return doc ? `doc:${value}` : `dir:${value}`;
}

export function isValidMindKey(key: string): boolean {
  if (typeof key !== 'string' || !key || key.length > MIND_KEY_MAX || key.includes('\0')) return false;
  if (key.startsWith('personal|')) return validTargetKey(key.slice('personal|'.length));
  if (key.startsWith('external|')) return validTargetKey(key.slice('external|'.length));
  if (!key.startsWith('workspace:')) return false;
  const separator = key.indexOf('|');
  if (separator < 0) return false;
  return SAFE_SPACE_ID.test(key.slice('workspace:'.length, separator))
    && validTargetKey(key.slice(separator + 1));
}

function validTargetKey(value: string): boolean {
  if (value === 'root') return true;
  const type = value.startsWith('doc:') ? 'doc' : value.startsWith('dir:') ? 'dir' : null;
  if (!type) return false;
  return SAFE_KEY_PATH.test(value.slice(type.length + 1));
}

function isMindNode(value: unknown, depth = 0, counter = { count: 0 }): boolean {
  if (depth > 8 || !value || typeof value !== 'object' || Array.isArray(value)) return false;
  const node = value as Record<string, unknown>;
  if (typeof node.label !== 'string' || !node.label || node.label.length > MIND_LABEL_MAX) return false;
  if (node.source !== undefined && (typeof node.source !== 'string' || node.source.length > MIND_LABEL_MAX)) return false;
  if (!Array.isArray(node.children)) return false;
  counter.count += 1;
  if (counter.count > MINDMAP_ARCHIVE_MAX_NODES) return false;
  return node.children.every(child => isMindNode(child, depth + 1, counter));
}

export function mindmapExportData(input: {root: unknown; layout: unknown; format: unknown; png?: unknown}) {
  const {root, layout, format, png} = input;
  if (!isMindNode(root) || (layout !== 'mind' && layout !== 'org')) throw new Error('invalid mind map');
  if (format === 'svg') return { extension: 'svg', bytes: Buffer.from(mindmapSvg(root as KbMindNode, layout)) };
  if (format === 'markdown') return { extension: 'md', bytes: Buffer.from(mindmapMarkdown(root as KbMindNode)) };
  if (format === 'png' && png instanceof Uint8Array && png.byteLength <= 32 * 1024 * 1024
    && Buffer.from(png.subarray(0,8)).toString('hex') === '89504e470d0a1a0a') {
    return { extension: 'png', bytes: Buffer.from(png) };
  }
  throw new Error('invalid export format');
}

export function saveMindmap(userId: string, key: string, root: KbMindNode): void {
  if (!isValidMindKey(key) || !isMindNode(root)) throw new Error('invalid mind map');
  const store = readStore(userId);
  store[key] = { root, savedAt: Date.now() };
  writeStore(userId, store);
}

export function listMindmaps(userId: string): Array<{ key: string; savedAt: number }> {
  return Object.entries(readStore(userId))
    .map(([key, item]) => ({ key, savedAt: item.savedAt }))
    .sort((a, b) => b.savedAt - a.savedAt);
}

export function loadMindmap(userId: string, key: string): KbMindNode | null {
  if (!isValidMindKey(key)) return null;
  const hit = readStore(userId)[key];
  return hit && isMindNode(hit.root) ? hit.root : null;
}

/** 删除一条存档（key 不存在返回 false）。会话历史删除时用于清理其脑图快照。 */
export function deleteMindmap(userId: string, key: string): boolean {
  if (!isValidMindKey(key)) return false;
  const store = readStore(userId);
  if (!(key in store)) return false;
  delete store[key];
  writeStore(userId, store);
  return true;
}

const MIND_SYSTEM_PROMPT = `你是知识库结构整理助手。根据提供的文档要点，输出一个层级思维导图 JSON（协议对齐 NotebookLM mind-map 的层级结构）：
{"root":{"label":"中心主题","children":[{"label":"分支1","children":[{"label":"子节点1a","children":[{"label":"叶子1a-1","children":[]}]}]}]}}
要求：
1. **必须有中心根主题**（root.label）：用一句话概括整个知识库/材料的主题，所有分支从根向外放射，严禁串成单链；
2. **必须覆盖材料的全部内容，不得只整理开头**：要点里出现的每一个一级章节/主题，都要成为一级分支，一个都不能漏、不能合并（例如要点里有「一、二、三…」或若干并列主题时，一级分支就要对应它们）；
3. 一级分支通常 **2–8 个**，按材料中实际存在的主题组织；短文档允许更少的分支；
4. 材料细节充分时展开到 **3–4 层**，最多 ${MINDMAP_ARCHIVE_MAX_NODES} 个节点。材料不足时保持简洁，叶子节点使用 "children":[]；
5. 节点 label 用**能独立看懂的中文短语**（建议 6–24 字，允许完整短语，但不要写成整段话）；完整的标题、文件路径、来源文档等信息放到该节点的 **source** 字段；
6. 数字、指标、专业名词（如 2 万家企业、Skills、Ontology、MaaS、KSTAR）要保留在对应节点的 label 里，不要丢掉；
7. 只输出一个合法 JSON 对象。键及字符串用双引号，末项后不能有逗号，不添加代码围栏或说明。`;

const cache = new Map<string, KbMindResult>();

/** 同一指纹的在途生成（single-flight）。用户连点生成 / 后台预热 + 手动点击并发时，
 *  只发起一次 LLM 调用，后到者复用同一 Promise 等待真实结果——避免重复请求
 *  挤占模型队列（此前"点击两次 = 两个 45s 排队超时"的根因之一）。 */
const inflight = new Map<string, Promise<KbMindResult>>();

function fingerprint(docLines: string[]): string {
  return createHash('sha256').update(docLines.join('\u0000')).digest('hex').slice(0, 16);
}

function mindNode(value: unknown): KbMindNode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid mind map node');
  const raw = value as Record<string, unknown>;
  const label = raw.label ?? raw.name ?? raw.title;
  if (typeof label !== 'string' || !label.trim() || (raw.children !== undefined && !Array.isArray(raw.children))) {
    throw new Error('Invalid mind map node');
  }
  const source = raw.source ?? raw.from ?? raw.doc;
  return {
    label: label.trim(),
    children: Array.isArray(raw.children) ? raw.children.map(mindNode) : [],
    ...(typeof source === 'string' && source.trim() ? { source: source.trim() } : {}),
  };
}

function parseMindObject(text: string): KbMindNode {
  const value: unknown = JSON.parse(text);
  return mindNode(value && typeof value === 'object' && Object.hasOwn(value, 'root')
    ? (value as { root: unknown }).root : value);
}

/** The model can wrap its tree in a fence or follow it with other JSON. */
export function parseMindJson(text: string): KbMindNode {
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    try { return parseMindObject(match[1]); } catch { /* look for another tree */ }
  }
  const output = text.replace(/```[^\r\n]*[\r\n][\s\S]*?```/g, '');
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < output.length; index += 1) {
    const char = output[index];
    if (depth === 0) {
      if (char === '{' || char === '[') {
        start = index;
        depth = 1;
      }
    } else if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
    } else if (char === '{' || char === '[') {
      depth += 1;
    } else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) {
        try { return parseMindObject(output.slice(start, index + 1)); } catch { /* skip unrelated JSON */ }
      }
    }
  }
  throw new Error('No valid mind map tree in model response');
}

export async function kbMindmap(
  userId: string,
  opts: { dir?: string | null; spaceId?: string | null; doc?: string | null; docs?: string[] | null; force?: boolean; text?: string | null },
  deps: KbMindDeps,
): Promise<KbMindResult> {
  // 优先级：显式 text（对话回答 → 脑图）> docs（批量多文件脑图）> doc（单文档脑图）> dir/space（整库脑图）
  const isText = typeof opts?.text === 'string' && !!opts.text.trim();
  const requestedDocs = Array.isArray(opts?.docs)
    ? opts.docs.map((item) => String(item || '')).filter(Boolean)
    : null;
  const isBatchDocs = !!requestedDocs?.length;
  const doc = opts?.doc || null;
  /** 未命中留痕：这条路径不调模型、不写存档，没有日志就成了"点了没反应"。
   *  （真机 2026-09-16 排查 doc 级脑图失败时，日志里查不到任何痕迹。） */
  const onMiss = (spaceId: string | null) => ({ reason, candidates }: { reason: string; candidates: number }) =>
    log.warn('kb mindmap docs not found', {
      user_id: maskId(userId),
      requested_files: requestedDocs?.length ?? (doc ? 1 : 0),
      space_id: spaceId,
      reason,
      ready_candidates: candidates,
    });
  const resolvedSpaceId = opts.spaceId || null;
  const docs = isText ? [] : collectReadyDocs(userId, {
    dir: opts.dir || null,
    spaceId: resolvedSpaceId,
    doc,
    docs: requestedDocs,
    onMiss: onMiss(resolvedSpaceId),
  });
  const docLines = isText
    ? [opts.text!.trim().slice(0, DOC_CHAR_CAP * 8)]
    : docs.map((d) => d.text);
  const scope: KbMindScope = isText ? 'text' : isBatchDocs ? 'docs' : doc ? 'doc' : (opts?.spaceId ? 'space' : 'dir');
  /** 作用域回执：无论成功还是降级，都必须如实带上"这次读了哪些文件"。 */
  const files = isText ? [] : docs.map((d) => d.path);
  const expected = requestedDocs ? [...new Set(requestedDocs)] : doc ? [doc] : null;
  const fp = fingerprint([userId, scope, resolvedSpaceId ?? '', opts.dir ?? '', ...docLines]);
  if (!isText && expected && (files.length !== expected.length || !files.every(file =>
    expected.some(path => path.normalize('NFC') === file.normalize('NFC'))))) {
    return { root: { label: '知识库', children: [] }, source: 'degraded', reason: 'not-found', fingerprint: fp, scope, files };
  }

  const hit = cache.get(fp);
  if (hit && !opts?.force) return { ...hit, source: 'cached', scope, files };

  if (!docLines.length) {
    // 指定了 doc 却读不到 → 明确区分"这份文档没索引好"和"库是空的"，
    // 否则用户只会看到一句含糊的"当前知识库没有文档"。
    const reason = doc ? 'not-found' as const : 'empty' as const;
    return { root: { label: '知识库', children: [] }, source: 'degraded', reason, fingerprint: fp, scope, files };
  }

  const existing = inflight.get(fp);
  if (existing && !opts?.force) return existing;

  const attempt = runMindAttempt(userId, docLines, fp, deps, scope, files);
  inflight.set(fp, attempt);
  try {
    return await attempt;
  } finally {
    if (inflight.get(fp) === attempt) inflight.delete(fp);
  }
}

/** 发起一次真实的 LLM 脑图生成（带超时降级 + 迟到结果兜底缓存）。 */
async function runMindAttempt(
  userId: string,
  docLines: string[],
  fp: string,
  deps: KbMindDeps,
  scope: KbMindScope,
  files: string[],
): Promise<KbMindResult> {
  const startedAt = Date.now();
  const request = {
    userId,
    message: `请根据以下知识库文档要点生成层级思维导图：\n\n${docLines.join('\n\n')}`,
    systemPrompt: MIND_SYSTEM_PROMPT,
    sessionId: `aside-kbmind-${userId}`,
  };
  const completion = deps.complete(request).then(async (res) => {
    if (!res.ok) throw new Error(res.error || 'model failed');
    try {
      return parseMindJson(res.text);
    } catch (error) {
      if (Date.now() - startedAt >= MIND_LLM_TIMEOUT_MS) throw error;
      // One schema repair shares the original deadline and source selection.
      const retried = await deps.complete({
        ...request,
        systemPrompt: `${request.systemPrompt}\n按示例输出简洁的 JSON 树。每个节点必须有字符串 label 和数组 children。`,
      });
      if (!retried.ok) throw new Error(retried.error || 'model failed');
      return parseMindJson(retried.text);
    }
  });

  try {
    const root = await withTimeout(completion, MIND_LLM_TIMEOUT_MS);
    const result: KbMindResult = { root, source: 'generated', fingerprint: fp, scope, files };
    cache.set(fp, result);
    trimCache();
    return result;
  } catch (err) {
    const message = (err as Error).message || String(err);
    const reason = message.startsWith('LLM timeout') ? 'timeout' as const : 'model-failed' as const;
    log.warn('kb mindmap failed, degrading to single node', {
      user_id: maskId(userId),
      error: message,
      wait_ms: Date.now() - startedAt,
    });
    // 迟到结果兜底缓存：仅在超时降级时挂接——底层请求仍在跑，若最终成功就把结果
    // 写入缓存；用户随即重试（同指纹）即可命中秒出，而不是再等一次完整 LLM。
    if (reason === 'timeout') {
      completion.then(root => {
        cache.set(fp, { root, source: 'generated', fingerprint: fp, scope, files });
        trimCache();
        log.info('kb mindmap late result cached (arrived after timeout)', {
          user_id: maskId(userId),
          wait_ms: Date.now() - startedAt,
        });
      }).catch(() => { /* 底层请求失败已由降级路径覆盖 */ });
    }
    return { root: { label: '知识库', children: [] }, source: 'degraded', reason, fingerprint: fp, scope, files };
  }
}

function trimCache(): void {
  if (cache.size <= CACHE_MAX) return;
  const first = cache.keys().next().value;
  if (first) cache.delete(first);
}

export const _internals = {
  parseMindJson,
  fingerprint,
  clearCacheForTests: () => {
    cache.clear();
    inflight.clear();
  },
};
