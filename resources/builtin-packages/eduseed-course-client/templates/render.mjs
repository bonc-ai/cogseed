#!/usr/bin/env node
/**
 * templates/render.mjs —— 看板渲染器
 *
 * 输入：角色（teacher/admin/superadmin）+ report.summary 返回的 data（JSON）
 * 输出：完整的 HTML 字符串
 *
 * 设计要点：
 *   · **样式不重写**：直接复用已定版模板里的 <head>（含全部 CSS）与 <script>
 *     （深浅切换 / 导出 PDF / 数字滚动），只重建 <body> 里的数据区；
 *   · 数字口径完全来自服务端，渲染器不做任何二次计算（除了把比率换成百分比）；
 *   · 没有数据来源的模块（如五维画像的"年级基准"）就不画，不编造。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const TPL = {
  teacher: "dashboard-teacher.html",
  org_admin: "dashboard-admin.html",
  platform_admin: "dashboard-superadmin.html",
};

const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const pct = (v) => `${Math.round(Number(v || 0) * 100)}%`;

const RANK_COLORS = ["#15803d", "#0f766e", "#b45309", "#7c3aed", "#be123c", "#0369a1", "#a16207"];

function kpis(items) {
  return `<div class="kpis">${items
    .map(
      (it) => `<div class="kpi${it.warn ? " warn" : ""}">
      <div class="kl">${esc(it.label)}</div>
      <div class="kv">${it.raw ? `${esc(it.value)}<small>${esc(it.unit || "")}</small>` : `<span class="count" data-to="${esc(it.value)}">${esc(it.value)}</span><small>${esc(it.unit || "")}</small>`}</div>
      <div class="kf">${esc(it.foot || "")}</div>
    </div>`,
    )
    .join("")}</div>`;
}

function ranking(items, unit) {
  const sorted = [...items].sort((a, b) => b.rate - a.rate);
  const badge = ["①", "②", "③"];
  return `<div class="rk" style="display:flex;flex-direction:column;gap:11px">${sorted
    .map((it, i) => {
      const no = i < 3 ? badge[i] : String(i + 1);
      const color = RANK_COLORS[i % RANK_COLORS.length];
      const w = Math.min(100, Math.max(2, Number(it.rate || 0) * 100)).toFixed(1);
      const done = it.done ?? it.submissions ?? 0;
      const total = it.total ?? it.students ?? 0;
      return `<div class="rk-row">
        <span class="rk-no" style="color:${color}">${no}</span>
        <span class="rk-main"><span class="rk-name" title="${esc(it.name)}">${esc(it.name)}</span>
        <span class="rk-track"><i class="rk-fill" style="--w:${w}%;animation-delay:${(i * 0.03).toFixed(2)}s"></i></span></span>
        <span class="rk-val">${done}/${total} ${unit} · ${pct(it.rate)}</span>
      </div>`;
    })
    .join("")}</div>`;
}

function heatmap(daily) {
  const byDate = new Map((daily || []).map((d) => [String(d.date), Number(d.count || 0)]));
  const max = Math.max(1, ...byDate.values());
  const weeks = 16;
  const days = weeks * 7;
  const end = new Date();
  const cells = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(end.getTime() - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    const n = byDate.get(key) ?? 0;
    const lv = n === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4));
    cells.push(
      `<span class="hm lv${lv}" style="--d:${((days - i) * 0.001).toFixed(3)}s" title="${key}：${n} 条提交"></span>`,
    );
  }
  const wd = ["一", "", "三", "", "五", "", "日"].map((x) => `<span class="hm-wd">${x}</span>`).join("");
  const wk = Array.from({ length: weeks }, (_, i) => `<span class="hm-wk">${i % 4 === 0 ? `W${i + 1}` : ""}</span>`).join("");
  return `<div class="hm-wrap"><div class="hm-y">${wd}</div>
    <div class="hm-body"><div class="hm-grid" style="grid-template-columns:repeat(${weeks},18px)">${cells.join("")}</div>
    <div class="hm-x" style="grid-template-columns:repeat(${weeks},18px)">${wk}</div></div></div>`;
}

function donut(segments, big, small) {
  const size = 180;
  const thickness = 26;
  const r = (size - thickness) / 2;
  const c = size / 2;
  const circ = 2 * Math.PI * r;
  const total = segments.reduce((n, s) => n + s.value, 0) || 1;
  let off = 0;
  const arcs = segments
    .map((s, i) => {
      const len = Math.max((circ * s.value) / total - 3, 0.8);
      const el = `<circle class="seg" cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${s.color}" stroke-width="${thickness}" stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" style="--len:${len.toFixed(2)};--gap:${(circ - len).toFixed(2)};animation-delay:${(i * 0.13).toFixed(2)}s"/>`;
      off += (circ * s.value) / total;
      return el;
    })
    .join("");
  return `<svg class="donut" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><g transform="rotate(-90 ${c} ${c})">${arcs}</g>
    <text x="${c}" y="${c - 2}" class="donut-big" text-anchor="middle">${esc(big)}</text>
    <text x="${c}" y="${c + 20}" class="donut-small" text-anchor="middle">${esc(small)}</text></svg>`;
}

function legend(segments, total, unit) {
  return `<ul class="legend">${segments
    .map(
      (s) =>
        `<li><i style="background:${s.color}"></i><span class="lg">${esc(s.label)}</span><b>${s.value}${unit}</b><em>${pct(s.value / total)}</em></li>`,
    )
    .join("")}</ul>`;
}

function radar(values, labels) {
  const size = 300;
  const c = size / 2;
  const r = 104;
  const n = labels.length;
  const pt = (i, ratio) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
    return [c + r * ratio * Math.cos(a), c + r * ratio * Math.sin(a)];
  };
  const rings = [0.25, 0.5, 0.75, 1]
    .map((ratio) => `<polygon points="${Array.from({ length: n }, (_, i) => pt(i, ratio).map((x) => x.toFixed(1)).join(",")).join(" ")}" class="rgrid"/>`)
    .join("");
  const spokes = Array.from({ length: n }, (_, i) => `<line x1="${c}" y1="${c}" x2="${pt(i, 1)[0].toFixed(1)}" y2="${pt(i, 1)[1].toFixed(1)}" class="rgrid"/>`).join("");
  const poly = `<polygon points="${values.map((v, i) => pt(i, Math.min(1, Math.max(0, v))).map((x) => x.toFixed(1)).join(",")).join(" ")}" fill="#15803d" fill-opacity=".22" stroke="#15803d" stroke-width="2" class="rpoly"/>`;
  const axis = labels.map((lb, i) => `<text x="${pt(i, 1.2)[0].toFixed(1)}" y="${pt(i, 1.2)[1].toFixed(1)}" class="raxis" text-anchor="middle">${esc(lb)}</text>`).join("");
  return `<div class="radar-box"><svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${rings}${spokes}${poly}${axis}</svg></div>`;
}

function insightFor(data, role) {
  const t = data.totals || {};
  const items = data.items || [];
  const worst = [...items].sort((a, b) => a.rate - b.rate)[0];
  if (t.submitted === 0) return "本学期还没有提交记录，先确认学生是否已经进入平台。";
  if (worst && t.submit_rate < 0.5) {
    return `整体提交率 <b>${pct(t.submit_rate)}</b>，其中「<b>${esc(worst.name)}</b>」仅 ${pct(worst.rate)}，建议优先跟进。`;
  }
  if (t.late > 0) return `整体提交率 <b>${pct(t.submit_rate)}</b>，共 <b>${t.late}</b> 条迟交，可提醒学生注意截止时间。`;
  return `整体提交率 <b>${pct(t.submit_rate)}</b>，共 <b>${t.submitted}</b> 条提交，暂无迟交。`;
}

function bodyFor(role, data) {
  const t = data.totals || {};
  const items = data.items || [];
  const unit = role === "teacher" ? "份" : "人";
  const title = role === "teacher" ? "我的教学看板" : role === "org_admin" ? "机构管理看板" : "平台运营看板";
  const sub =
    role === "teacher"
      ? `共 ${t.challenges ?? 0} 个挑战 · ${t.students ?? 0} 名学生`
      : role === "org_admin"
        ? `共 ${items.length} 个班级 · ${t.students ?? 0} 名学生`
        : `共 ${items.length} 个机构 · ${t.students ?? 0} 名学生`;

  const segments = [
    { label: "按时提交", value: t.on_time ?? 0, color: "#15803d" },
    { label: "迟交", value: t.late ?? 0, color: "#86efac" },
    { label: "未提交", value: t.missing ?? 0, color: "#dcfce7" },
  ];
  const segTotal = segments.reduce((n, s) => n + s.value, 0) || 1;

  const rates = items.map((i) => Number(i.rate || 0));
  const avg = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
  const spread = rates.length ? Math.sqrt(rates.reduce((a, b) => a + (b - avg) ** 2, 0) / rates.length) : 0;

  return `<div class="wrap">
  <div class="bar"><span class="sp"></span>
    <button class="tbtn" id="theme" type="button">☾ 深色</button>
    <button class="tbtn" id="pdf" type="button">⤓ 导出 PDF</button>
  </div>
  <section class="sec">
    <div class="head"><div><h1>${esc(title)}</h1><div class="sub">${esc(sub)} · 学期口径（开班至今）</div></div>
      <div class="meta">数据截至 ${esc(new Date().toISOString().slice(0, 10))}</div></div>
    <div class="insight"><span class="ic">!</span><span class="txt">${insightFor(data, role)}</span></div>
    ${kpis([
      { label: "学生", value: t.students ?? 0, unit: "人", foot: role === "teacher" ? `${t.challenges ?? 0} 个挑战` : `${items.length} 个单位` },
      { label: "应交", value: t.expected ?? 0, unit: "份", foot: "学生 × 挑战" },
      { label: "已交", value: t.submitted ?? 0, unit: "份", foot: `迟交 ${t.late ?? 0}` },
      { label: "提交率", value: Math.round((t.submit_rate ?? 0) * 100), unit: "%", foot: `${t.submitted ?? 0} / ${t.expected ?? 0}` },
      { label: "未提交", value: t.missing ?? 0, unit: "份", foot: "需要跟进", warn: (t.missing ?? 0) > 0 },
      t.avg_score == null
        ? { label: "平均分", value: "—", unit: "", foot: "暂无教师终审", raw: true }
        : { label: "平均分", value: t.avg_score, unit: "分", foot: `已评 ${t.scored ?? 0} 份（100 分制）` },
    ])}
    <div class="card" style="margin-bottom:16px">
      <h2>学期提交热力图</h2><p class="hint">每一格是一天，颜色越深提交越多</p>
      ${heatmap(data.daily)}
      <div class="hm-foot"><span>最近 16 周</span>
        <span class="hm-key">少<i style="background:var(--hm1)"></i><i style="background:var(--hm2)"></i><i style="background:var(--hm3)"></i><i style="background:var(--hm4)"></i>多</span>
      </div>
    </div>
    <div class="grid2">
      <div class="card"><h2>提交构成</h2><p class="hint">应交 ${t.expected ?? 0} 份</p>
        <div class="donut-wrap">${donut(segments, pct(t.submit_rate), "提交率")}${legend(segments, segTotal, " 份")}</div>
      </div>
      <div class="card"><h2>能力画像</h2><p class="hint">由提交数据推导，非评分</p>
        ${radar(
          [
            Number(t.submit_rate || 0),
            Number(t.submitted ? (t.on_time / t.submitted) : 0),
            items.length ? items.filter((i) => Number(i.rate) > 0).length / items.length : 0,
            Math.min(1, (data.weekly?.length ?? 0) / 16),
            Math.max(0, 1 - spread),
          ],
          ["完成度", "及时性", "覆盖", "活跃", "均衡"],
        )}
      </div>
    </div>
    <div class="card" style="margin-bottom:16px">
      <h2>${role === "teacher" ? "各挑战完成率" : role === "org_admin" ? "各班完成率排行" : "各机构完成率排行"}</h2>
      <p class="hint">共 ${items.length} 项，按完成率从高到低</p>
      ${ranking(items, unit)}
    </div>
    <div class="foot"><span>EduSeed 数据看板 · 学期口径</span><span>生成于 ${esc(new Date().toISOString().slice(0, 16).replace("T", " "))}</span></div>
  </section>
</div>`;
}

/** 用模板的 head（CSS）与 script，替换 body 的数据区。 */
export function renderDashboard(role, data) {
  const file = TPL[role];
  if (!file) throw new Error(`未知角色：${role}`);
  const tpl = readFileSync(join(HERE, file), "utf8");
  const headEnd = tpl.indexOf("</head>");
  if (headEnd < 0) throw new Error("模板缺少 </head>");
  const head = tpl.slice(0, headEnd + 7);
  const scriptStart = tpl.lastIndexOf("<script>");
  const script = scriptStart >= 0 ? tpl.slice(scriptStart) : "</body></html>";
  return `${head}\n<body>\n${bodyFor(role, data)}\n${script}`;
}

// 直接运行：node render.mjs <role> <data.json>
if (process.argv[1] && process.argv[1].endsWith("render.mjs")) {
  const [, , role, dataPath] = process.argv;
  const data = JSON.parse(readFileSync(dataPath, "utf8"));
  process.stdout.write(renderDashboard(role, data));
}
