import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { listOntologyMd, type OntologyMdSummary } from '../api/cognitionOntology';
import {
  buildGrowthQueue,
  isSkillEvolutionPending,
  readCognitionGrowthCandidates,
  readCognitionInbox,
  readCognitionSkills,
  readNightlyStatus,
  readSkillEvolutionProposals,
} from '../api/cognitionWorkspace';
import { listKstarEpisodes } from '../api/kstar';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import './cognition-tree.css';

type T = ReturnType<typeof useI18n>['t'];
type AccountGeneration = { current: number };
type TreeStage = 'seed' | 'sprout' | 'sapling' | 'young' | 'mature';
type TreeZone = 'roots' | 'trunk' | 'canopy';
export type TreePortalDestination = 'activity' | 'ontology' | 'skill' | 'settings';

function treeStageOf(units: number): TreeStage {
  if (units < 1) return 'seed';
  if (units < 10) return 'sprout';
  if (units < 50) return 'sapling';
  if (units < 300) return 'young';
  return 'mature';
}

function stageLabel(t: T, stage: TreeStage): string {
  if (stage === 'seed') return t('cognition.tree_stage_seed', '种子期');
  if (stage === 'sprout') return t('cognition.tree_stage_sprout', '发芽期');
  if (stage === 'sapling') return t('cognition.tree_stage_sapling', '幼苗期');
  if (stage === 'young') return t('cognition.tree_stage_young', '成长期');
  return t('cognition.tree_stage_mature', '成熟期');
}

function ontologyRecordsCount(items: OntologyMdSummary[]): { modules: number; records: number } {
  const active = items.filter(item => item.status !== 'archived');
  let records = 0;
  for (const item of active) {
    const c = item.counts;
    records += Number(c.concepts || 0) + Number(c.entities || 0) + Number(c.rules || 0);
  }
  return { modules: active.length, records };
}

interface TreeSnapshot {
  modules: number;
  records: number;
  skills: number;
  pending: number;
  nightlyFailed: number;
}

interface LeafSpec {
  x: number;
  y: number;
  angle: number;
  sx: number;
  sy?: number;
  tone: 'light' | 'mid' | 'deep';
  opacity?: number;
}

/* 贴合 CogSeed 原生水彩植物插画气质：淡雅雾绿椭圆叶 + 自然对生/互生排列 */
const CANOPY_LEAVES: Record<TreeStage, LeafSpec[]> = {
  seed: [
    { x: 256, y: 218, angle: -42, sx: 0.72, tone: 'light', opacity: 0.92 },
    { x: 264, y: 217, angle: 44, sx: 0.72, tone: 'mid', opacity: 0.92 },
  ],
  sprout: [
    { x: 258, y: 184, angle: -56, sx: 1.42, sy: 1.24, tone: 'light', opacity: 0.94 },
    { x: 262, y: 184, angle: 56, sx: 1.42, sy: 1.24, tone: 'mid', opacity: 0.94 },
  ],
  sapling: [
    /* 左枝叶群（清透雾绿水彩感，紧贴纤细枝梢） */
    { x: 230, y: 162, angle: -84, sx: 1.1, sy: 1.02, tone: 'light', opacity: 0.9 },
    { x: 222, y: 149, angle: -56, sx: 1.04, sy: 1.0, tone: 'deep', opacity: 0.9 },
    { x: 214, y: 138, angle: -34, sx: 1.15, sy: 1.1, tone: 'mid', opacity: 0.94 },
    { x: 236, y: 158, angle: -12, sx: 1.04, sy: 1.06, tone: 'light', opacity: 0.92 },
    { x: 204, y: 154, angle: -72, sx: 0.94, sy: 0.94, tone: 'mid', opacity: 0.88 },
    /* 中央主梢嫩叶 */
    { x: 259, y: 144, angle: -44, sx: 0.92, sy: 0.94, tone: 'deep', opacity: 0.86 },
    { x: 258, y: 122, angle: -24, sx: 1.02, sy: 1.04, tone: 'light', opacity: 0.92 },
    { x: 263, y: 113, angle: 6, sx: 1.12, sy: 1.12, tone: 'mid', opacity: 0.95 },
    { x: 274, y: 128, angle: 34, sx: 0.98, sy: 1.0, tone: 'light', opacity: 0.9 },
    /* 右枝叶群 */
    { x: 284, y: 159, angle: 80, sx: 1.12, sy: 1.02, tone: 'mid', opacity: 0.92 },
    { x: 286, y: 151, angle: 12, sx: 1.04, sy: 1.06, tone: 'light', opacity: 0.92 },
    { x: 298, y: 136, angle: 36, sx: 1.16, sy: 1.12, tone: 'mid', opacity: 0.94 },
    { x: 304, y: 148, angle: 64, sx: 0.98, sy: 0.96, tone: 'deep', opacity: 0.9 },
    { x: 292, y: 144, angle: 10, sx: 0.98, sy: 1.04, tone: 'light', opacity: 0.88 },
  ],
  young: [
    /* 左下展开枝 */
    { x: 186, y: 170, angle: -86, sx: 0.96, tone: 'mid', opacity: 0.9 },
    { x: 170, y: 156, angle: -64, sx: 1.02, tone: 'light', opacity: 0.92 },
    { x: 154, y: 144, angle: -52, sx: 1.06, tone: 'deep', opacity: 0.92 },
    { x: 176, y: 142, angle: -32, sx: 0.96, tone: 'mid', opacity: 0.9 },
    { x: 204, y: 168, angle: -102, sx: 0.9, tone: 'deep', opacity: 0.88 },
    { x: 212, y: 152, angle: -24, sx: 0.94, tone: 'light', opacity: 0.92 },
    /* 左上枝 */
    { x: 196, y: 122, angle: -56, sx: 1.0, tone: 'light', opacity: 0.92 },
    { x: 204, y: 102, angle: -34, sx: 1.08, tone: 'mid', opacity: 0.94 },
    { x: 222, y: 112, angle: -12, sx: 0.96, tone: 'deep', opacity: 0.9 },
    { x: 230, y: 134, angle: -42, sx: 0.9, tone: 'light', opacity: 0.9 },
    /* 中央顶冠 */
    { x: 256, y: 116, angle: -36, sx: 0.96, tone: 'mid', opacity: 0.92 },
    { x: 260, y: 94, angle: -12, sx: 1.08, tone: 'light', opacity: 0.94 },
    { x: 263, y: 78, angle: 4, sx: 1.12, tone: 'mid', opacity: 0.96 },
    { x: 270, y: 104, angle: 26, sx: 1.02, tone: 'deep', opacity: 0.9 },
    { x: 248, y: 92, angle: -24, sx: 0.96, tone: 'deep', opacity: 0.88 },
    /* 右上枝 */
    { x: 294, y: 126, angle: 18, sx: 0.96, tone: 'light', opacity: 0.92 },
    { x: 310, y: 106, angle: 34, sx: 1.08, tone: 'mid', opacity: 0.94 },
    { x: 326, y: 120, angle: 56, sx: 1.0, tone: 'light', opacity: 0.92 },
    { x: 300, y: 140, angle: 48, sx: 0.9, tone: 'deep', opacity: 0.88 },
    /* 右下展开枝 */
    { x: 312, y: 164, angle: 96, sx: 0.92, tone: 'deep', opacity: 0.88 },
    { x: 334, y: 158, angle: 82, sx: 0.98, tone: 'mid', opacity: 0.92 },
    { x: 350, y: 144, angle: 58, sx: 1.04, tone: 'light', opacity: 0.92 },
    { x: 364, y: 138, angle: 48, sx: 1.06, tone: 'deep', opacity: 0.92 },
    { x: 336, y: 142, angle: 28, sx: 0.94, tone: 'mid', opacity: 0.9 },
  ],
  mature: [
    /* 左翼外展群 */
    { x: 144, y: 166, angle: -92, sx: 0.96, tone: 'mid', opacity: 0.9 },
    { x: 126, y: 148, angle: -72, sx: 1.02, tone: 'light', opacity: 0.92 },
    { x: 114, y: 134, angle: -56, sx: 1.04, tone: 'deep', opacity: 0.92 },
    { x: 146, y: 138, angle: -38, sx: 0.98, tone: 'mid', opacity: 0.9 },
    { x: 168, y: 164, angle: -104, sx: 0.92, tone: 'light', opacity: 0.88 },
    { x: 174, y: 146, angle: -44, sx: 0.96, tone: 'deep', opacity: 0.9 },
    /* 左上蓬松冠 */
    { x: 158, y: 112, angle: -64, sx: 1.0, tone: 'deep', opacity: 0.9 },
    { x: 174, y: 92, angle: -44, sx: 1.06, tone: 'light', opacity: 0.94 },
    { x: 196, y: 80, angle: -28, sx: 1.08, tone: 'mid', opacity: 0.94 },
    { x: 204, y: 108, angle: -18, sx: 0.96, tone: 'light', opacity: 0.92 },
    { x: 186, y: 126, angle: -52, sx: 0.94, tone: 'mid', opacity: 0.9 },
    { x: 222, y: 94, angle: -14, sx: 1.02, tone: 'deep', opacity: 0.9 },
    /* 顶冠中心 */
    { x: 242, y: 82, angle: -24, sx: 1.04, tone: 'light', opacity: 0.94 },
    { x: 258, y: 66, angle: -4, sx: 1.12, tone: 'mid', opacity: 0.96 },
    { x: 276, y: 74, angle: 16, sx: 1.06, tone: 'light', opacity: 0.94 },
    { x: 254, y: 102, angle: -18, sx: 0.98, tone: 'deep', opacity: 0.9 },
    { x: 272, y: 100, angle: 24, sx: 0.98, tone: 'mid', opacity: 0.92 },
    { x: 234, y: 122, angle: -34, sx: 0.92, tone: 'mid', opacity: 0.9 },
    { x: 288, y: 120, angle: 34, sx: 0.92, tone: 'light', opacity: 0.9 },
    /* 右上蓬松冠 */
    { x: 300, y: 82, angle: 28, sx: 1.06, tone: 'mid', opacity: 0.94 },
    { x: 322, y: 88, angle: 42, sx: 1.06, tone: 'light', opacity: 0.94 },
    { x: 340, y: 104, angle: 56, sx: 1.02, tone: 'deep', opacity: 0.92 },
    { x: 314, y: 114, angle: 22, sx: 0.96, tone: 'deep', opacity: 0.9 },
    { x: 334, y: 128, angle: 48, sx: 0.94, tone: 'mid', opacity: 0.9 },
    /* 右翼外展群 */
    { x: 348, y: 158, angle: 104, sx: 0.92, tone: 'light', opacity: 0.88 },
    { x: 368, y: 164, angle: 88, sx: 0.96, tone: 'mid', opacity: 0.9 },
    { x: 388, y: 148, angle: 66, sx: 1.02, tone: 'light', opacity: 0.92 },
    { x: 404, y: 136, angle: 54, sx: 1.04, tone: 'deep', opacity: 0.92 },
    { x: 372, y: 140, angle: 36, sx: 0.96, tone: 'mid', opacity: 0.9 },
    { x: 352, y: 146, angle: 68, sx: 0.9, tone: 'deep', opacity: 0.88 },
  ],
};

function renderBotanicalLeaf(leaf: LeafSpec, idx: number) {
  const fill = leaf.tone === 'light'
    ? 'url(#caLeafLight)'
    : leaf.tone === 'deep'
      ? 'url(#caLeafDeep)'
      : 'url(#caLeafMid)';
  const sy = leaf.sy ?? leaf.sx;
  return (
    <g
      key={idx}
      className="ca-svg-leaf"
      transform={`translate(${leaf.x} ${leaf.y}) rotate(${leaf.angle}) scale(${leaf.sx} ${sy})`}
      opacity={leaf.opacity ?? 0.93}
    >
      {/* 柔和椭圆水彩叶片，无生硬粗描边 */}
      <path
        d="M0,0 C-11.5,-7.5 -12.5,-24.5 0,-34 C12.5,-24.5 11.5,-7.5 0,0 Z"
        fill={fill}
        stroke="var(--ca-leaf-edge)"
        strokeWidth="0.7"
      />
      <path
        d="M0,-1.5 C-0.4,-11 0.4,-22 0,-30.5"
        fill="none"
        stroke="var(--ca-leaf-vein)"
        strokeWidth="0.9"
        strokeLinecap="round"
        opacity="0.62"
      />
    </g>
  );
}

function InteractiveTreeSvg({
  stage,
  hoveredZone,
  hasPending,
  onHover,
  onNavigate,
  t,
}: {
  stage: TreeStage;
  hoveredZone: TreeZone | null;
  hasPending: boolean;
  onHover: (zone: TreeZone | null) => void;
  onNavigate: (destination: TreePortalDestination) => void;
  t: T;
}) {
  const handleKey = (destination: TreePortalDestination) => (event: KeyboardEvent<SVGGElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onNavigate(destination);
    }
  };

  /* 树干与枝干：使用自然渐变收细的有机轮廓，贴合原画纤雅质感 */
  const trunkPaths = () => {
    if (stage === 'seed') {
      return (
        <>
          <path
            d="M260,214 C239,214 230,236 232,262 C233,272 244,279 260,279 C276,279 287,272 288,262 C290,236 281,214 260,214 Z"
            fill="url(#caSeedGrad)"
          />
          <path
            d="M260,215 C257.5,236 257.5,258 260,277 C262.5,258 262.5,236 260,215 Z"
            fill="var(--ca-seed-cleft)"
            opacity="0.82"
          />
        </>
      );
    }
    if (stage === 'sprout') {
      return (
        <>
          <path
            d="M256.5,278 C257.5,244 258,214 258.4,191 C258.5,187 256,184 253,182 L255.5,181 C258.2,182.5 259.6,184 260,186 C260.4,184 261.8,182.5 264.5,181 L267,182 C264,184 261.5,187 261.6,191 C262,214 262.5,244 263.5,278 Z"
            fill="url(#caTrunkGrad)"
          />
          <path
            d="M258.4,274 C258.8,244 259,216 259.3,192"
            fill="none"
            stroke="var(--ca-trunk-sheen)"
            strokeWidth="1.2"
            strokeLinecap="round"
            opacity="0.35"
          />
        </>
      );
    }
    if (stage === 'sapling') {
      return (
        <>
          {/* 扩大枝干透明命中层，轻扫枝丫也能平滑命中本体 */}
          <g stroke="transparent" strokeWidth="14" fill="none" strokeLinecap="round">
            <path d="M260,278 C260,236 260,204 260,176" />
            <path d="M260,192 C246,174 231,158 214,138" />
            <path d="M260,188 C275,172 287,156 298,136" />
            <path d="M260,180 C260,156 261,134 263,114" />
          </g>
          {/* 纤细优雅主干与自然收细的三股分枝 */}
          <path
            d="M254.5,278 C256.8,248 257.6,216 257.8,194 C250,182 238,168 228,158 C221,150 216,144 212,138 L214.2,137 C220,143 227,150 235,158 C243,167 251,176 257.8,184 C258.2,162 259,138 261.8,113 L263.8,113.5 C262,138 261.8,160 262.1,182 C269.5,172 278,161 286,151 C291,145 294.5,140 297.5,135 L299.5,136.4 C295.5,143 290,151 284,159 C275,171 267,181 262.2,193 C262.4,216 263.2,248 265.5,278 Z"
            fill="url(#caTrunkGrad)"
          />
          {/* 纤细次级小枝 */}
          <path d="M239,165 C226,161 215,158 204,154" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.2" strokeLinecap="round" />
          <path d="M282,161 C291,156 298,152 304,148" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.1" strokeLinecap="round" />
          <path d="M261,148 C258,136 258,128 258,122" fill="none" stroke="url(#caBranchGrad)" strokeWidth="1.9" strokeLinecap="round" />
          <path d="M262,146 C267,138 271,132 274,128" fill="none" stroke="url(#caBranchGrad)" strokeWidth="1.8" strokeLinecap="round" />
          {/* 柔和木纹高光 */}
          <path
            d="M258.2,273 C259,244 259.4,214 259.6,188"
            fill="none"
            stroke="var(--ca-trunk-sheen)"
            strokeWidth="1.35"
            strokeLinecap="round"
            opacity="0.34"
          />
        </>
      );
    }
    if (stage === 'young') {
      return (
        <>
          <g stroke="transparent" strokeWidth="14" fill="none" strokeLinecap="round">
            <path d="M260,279 L260,150" />
            <path d="M258,196 C224,174 188,160 156,144" />
            <path d="M262,192 C296,172 330,156 362,138" />
            <path d="M258,166 C238,140 220,120 205,102" />
            <path d="M262,162 C280,138 296,120 310,106" />
            <path d="M260,152 L263,80" />
          </g>
          {/* 优雅收细树干 */}
          <path
            d="M251,279 C254.5,244 255.8,208 256,172 C256,158 257,140 258.2,126 L262.4,126 C263.4,140 264,158 264,172 C264.2,208 265.5,244 269,279 Z"
            fill="url(#caTrunkGrad)"
          />
          {/* 有机曲线主枝 */}
          <path d="M258,198 C234,176 200,162 155,144" fill="none" stroke="url(#caBranchGrad)" strokeWidth="5.4" strokeLinecap="round" />
          <path d="M262,194 C288,174 322,158 363,138" fill="none" stroke="url(#caBranchGrad)" strokeWidth="5.2" strokeLinecap="round" />
          <path d="M258,168 C240,142 222,122 204,102" fill="none" stroke="url(#caBranchGrad)" strokeWidth="4.2" strokeLinecap="round" />
          <path d="M262,164 C280,140 296,122 310,106" fill="none" stroke="url(#caBranchGrad)" strokeWidth="4.2" strokeLinecap="round" />
          <path d="M260,142 C260.5,116 261.5,96 263,80" fill="none" stroke="url(#caBranchGrad)" strokeWidth="3.6" strokeLinecap="round" />
          {/* 纤细次枝 */}
          <path d="M214,168 C200,169 192,170 186,170" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M188,156 C181,148 178,144 176,142" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.1" strokeLinecap="round" />
          <path d="M228,132 C212,126 203,124 196,122" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.2" strokeLinecap="round" />
          <path d="M306,164 C320,160 328,159 334,158" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M330,152 C333,146 335,144 336,142" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.1" strokeLinecap="round" />
          <path d="M292,130 C308,125 318,122 326,120" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.2" strokeLinecap="round" />
          <path
            d="M256.8,274 C258,240 258.8,204 259,168"
            fill="none"
            stroke="var(--ca-trunk-sheen)"
            strokeWidth="1.6"
            strokeLinecap="round"
            opacity="0.32"
          />
        </>
      );
    }
    return (
      <>
        <g stroke="transparent" strokeWidth="16" fill="none" strokeLinecap="round">
          <path d="M260,280 L260,126" />
          <path d="M256,196 C214,174 166,158 116,134" />
          <path d="M264,192 C306,170 354,156 402,136" />
          <path d="M256,162 C226,128 206,104 194,80" />
          <path d="M264,158 C294,126 314,104 322,88" />
          <path d="M260,136 L258,68" />
        </g>
        {/* 成熟稳健主干 */}
        <path
          d="M245,280 C250.5,244 252.5,204 253,164 C253.5,146 255,130 256.5,114 L264.5,114 C266,130 267,146 267.5,164 C268,204 270,244 275.5,280 Z"
          fill="url(#caTrunkGrad)"
        />
        {/* 舒展主枝与冠层分杈 */}
        <path d="M255,198 C222,174 176,158 115,134" fill="none" stroke="url(#caBranchGrad)" strokeWidth="7" strokeLinecap="round" />
        <path d="M265,194 C298,172 344,156 403,136" fill="none" stroke="url(#caBranchGrad)" strokeWidth="6.8" strokeLinecap="round" />
        <path d="M256,166 C230,132 208,106 195,80" fill="none" stroke="url(#caBranchGrad)" strokeWidth="5.4" strokeLinecap="round" />
        <path d="M264,162 C290,130 308,106 322,88" fill="none" stroke="url(#caBranchGrad)" strokeWidth="5.2" strokeLinecap="round" />
        <path d="M260,132 C259,104 258.5,84 258,68" fill="none" stroke="url(#caBranchGrad)" strokeWidth="4.4" strokeLinecap="round" />
        {/* 精细侧枝 */}
        <path d="M188,166 C168,166 154,166 144,166" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.8" strokeLinecap="round" />
        <path d="M164,152 C154,144 150,140 146,138" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.5" strokeLinecap="round" />
        <path d="M214,118 C186,106 172,98 158,112" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.7" strokeLinecap="round" />
        <path d="M206,104 C190,98 180,94 174,92" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.4" strokeLinecap="round" />
        <path d="M332,164 C350,164 360,164 368,164" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.8" strokeLinecap="round" />
        <path d="M358,150 C366,144 370,142 372,140" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.5" strokeLinecap="round" />
        <path d="M306,116 C324,108 334,106 340,104" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.6" strokeLinecap="round" />
        <path d="M260,100 C250,90 245,84 242,82" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.4" strokeLinecap="round" />
        <path d="M260,96 C268,84 272,78 276,74" fill="none" stroke="url(#caBranchGrad)" strokeWidth="2.4" strokeLinecap="round" />
        <path
          d="M254.5,274 C256,238 257,198 257.8,156"
          fill="none"
          stroke="var(--ca-trunk-sheen)"
          strokeWidth="2"
          strokeLinecap="round"
          opacity="0.3"
        />
      </>
    );
  };

  /* 土壤丘陵与地下根系：柔和淡沙色土丘 + 向下自然渐隐的地下切面与有机须根 */
  const rootPaths = () => {
    const complex = stage === 'sapling' || stage === 'young' || stage === 'mature';
    const rich = stage === 'young' || stage === 'mature';
    return (
      <>
        {/* 扩大根区透明命中范围 */}
        <ellipse cx="260" cy="316" rx="158" ry="52" fill="transparent" />

        {/* 地下柔和土层切面（底部自然羽化渐隐，无生硬碗状黑框） */}
        <path
          d="M116,294 C172,276 348,276 404,294 C394,336 336,368 260,368 C184,368 126,336 116,294 Z"
          fill="url(#caSubsoilGrad)"
        />

        {/* 地表柔沙色微丘（复刻原画温润水彩沙丘） */}
        <path
          d="M126,295 C154,264 206,256 260,256 C314,256 366,264 394,295 C354,302 166,302 126,295 Z"
          fill="url(#caMoundGrad)"
        />
        {/* 土丘轻柔受光高光 */}
        <path
          d="M166,274 C204,260 254,258 302,265"
          fill="none"
          stroke="var(--ca-mound-highlight)"
          strokeWidth="2.2"
          strokeLinecap="round"
          opacity="0.55"
        />
        {/* 树干入土小凹影 */}
        <ellipse cx="260" cy="278" rx={stage === 'mature' ? 18 : stage === 'young' ? 14 : 11} ry="3.2" fill="var(--ca-collar-shadow)" opacity="0.55" />

        {/* 地下有机收细根系（主根与细密侧须） */}
        <g className="ca-svg-roots-net" fill="none" strokeLinecap="round">
          <path d="M256,280 C244,302 222,318 188,327" stroke="url(#caRootGrad)" strokeWidth={rich ? '4.8' : '3.6'} />
          <path d="M260,281 C260,306 258,326 255,347" stroke="url(#caRootGrad)" strokeWidth={rich ? '4.2' : '3.2'} />
          <path d="M264,280 C278,302 300,318 334,327" stroke="url(#caRootGrad)" strokeWidth={rich ? '4.8' : '3.6'} />
          <path d="M234,308 C220,322 211,332 204,342" stroke="url(#caRootGrad)" strokeWidth="2.3" opacity="0.88" />
          <path d="M286,308 C300,322 309,332 316,342" stroke="url(#caRootGrad)" strokeWidth="2.3" opacity="0.88" />
          {complex && (
            <>
              <path d="M214,318 C192,324 174,327 156,323" stroke="url(#caRootGrad)" strokeWidth="2.0" opacity="0.78" />
              <path d="M306,318 C328,324 346,327 364,323" stroke="url(#caRootGrad)" strokeWidth="2.0" opacity="0.78" />
              <path d="M260,318 C270,330 278,339 283,348" stroke="url(#caRootGrad)" strokeWidth="1.9" opacity="0.8" />
              <path d="M248,314 C238,328 232,337 228,346" stroke="url(#caRootGrad)" strokeWidth="1.6" opacity="0.72" />
            </>
          )}
          {rich && (
            <>
              <path d="M192,326 C180,335 170,341 160,344" stroke="url(#caRootGrad)" strokeWidth="1.5" opacity="0.68" />
              <path d="M328,326 C340,335 350,341 360,344" stroke="url(#caRootGrad)" strokeWidth="1.5" opacity="0.68" />
              <path d="M272,322 C284,332 292,340 298,348" stroke="url(#caRootGrad)" strokeWidth="1.5" opacity="0.68" />
            </>
          )}
        </g>

        {/* 有待审批养分时的根系微光点（严格锚定在根须节点，原地呼吸绝不漂移） */}
        {hasPending && (
          <g className="ca-svg-nutrients" aria-hidden="true">
            <circle className="ca-nutrient-halo" cx="192" cy="325" r="7" />
            <circle className="ca-nutrient-core" cx="192" cy="325" r="3" />
            <circle className="ca-nutrient-halo" cx="256" cy="336" r="7.5" />
            <circle className="ca-nutrient-core" cx="256" cy="336" r="3.2" />
            <circle className="ca-nutrient-halo" cx="328" cy="325" r="7" />
            <circle className="ca-nutrient-core" cx="328" cy="325" r="3" />
            <circle className="ca-nutrient-halo" cx="222" cy="314" r="5.5" />
            <circle className="ca-nutrient-core" cx="222" cy="314" r="2.4" />
            <circle className="ca-nutrient-halo" cx="298" cy="314" r="5.5" />
            <circle className="ca-nutrient-core" cx="298" cy="314" r="2.4" />
          </g>
        )}
      </>
    );
  };

  return (
    <svg
      className={`ca-tree-svg${hoveredZone ? ` has-hover is-hover-${hoveredZone}` : ''}`}
      viewBox="0 0 520 380"
      role="group"
      aria-label={t('cognition.tree_panel_title', '我的认知树')}
    >
      <defs>
        <linearGradient id="caMoundGrad" x1="0.35" y1="0" x2="0.65" y2="1">
          <stop offset="0%" stopColor="var(--ca-mound-top)" />
          <stop offset="62%" stopColor="var(--ca-mound-mid)" />
          <stop offset="100%" stopColor="var(--ca-mound-bottom)" />
        </linearGradient>
        <linearGradient id="caSubsoilGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--ca-subsoil-top)" stopOpacity="0.88" />
          <stop offset="68%" stopColor="var(--ca-subsoil-mid)" stopOpacity="0.45" />
          <stop offset="100%" stopColor="var(--ca-subsoil-bottom)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="caRootGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--ca-root-top)" />
          <stop offset="100%" stopColor="var(--ca-root-bottom)" />
        </linearGradient>
        <linearGradient id="caTrunkGrad" x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0%" stopColor="var(--ca-trunk-light)" />
          <stop offset="58%" stopColor="var(--ca-trunk-mid)" />
          <stop offset="100%" stopColor="var(--ca-trunk-dark)" />
        </linearGradient>
        <linearGradient id="caBranchGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="var(--ca-trunk-light)" />
          <stop offset="100%" stopColor="var(--ca-trunk-mid)" />
        </linearGradient>
        <radialGradient id="caSeedGrad" cx="38%" cy="34%" r="68%">
          <stop offset="0%" stopColor="var(--ca-trunk-light)" />
          <stop offset="58%" stopColor="var(--ca-trunk-mid)" />
          <stop offset="100%" stopColor="var(--ca-trunk-dark)" />
        </radialGradient>
        <linearGradient id="caLeafLight" x1="0.1" y1="0" x2="0.9" y2="1">
          <stop offset="0%" stopColor="var(--ca-leaf-light-a)" />
          <stop offset="100%" stopColor="var(--ca-leaf-light-b)" />
        </linearGradient>
        <linearGradient id="caLeafMid" x1="0.1" y1="0" x2="0.9" y2="1">
          <stop offset="0%" stopColor="var(--ca-leaf-mid-a)" />
          <stop offset="100%" stopColor="var(--ca-leaf-mid-b)" />
        </linearGradient>
        <linearGradient id="caLeafDeep" x1="0.1" y1="0" x2="0.9" y2="1">
          <stop offset="0%" stopColor="var(--ca-leaf-deep-a)" />
          <stop offset="100%" stopColor="var(--ca-leaf-deep-b)" />
        </linearGradient>
        <filter id="caZoneGlow" x="-22%" y="-22%" width="144%" height="144%">
          <feDropShadow dx="0" dy="0" stdDeviation="6.5" floodColor="var(--ca-glow-color)" floodOpacity="0.38" />
        </filter>
        <filter id="caRootsGlow" x="-22%" y="-22%" width="144%" height="144%">
          <feDropShadow dx="0" dy="0" stdDeviation="6" floodColor="var(--color-warning)" floodOpacity="0.36" />
        </filter>
        <filter id="caTrunkGlow" x="-22%" y="-22%" width="144%" height="144%">
          <feDropShadow dx="0" dy="0" stdDeviation="5.5" floodColor="var(--ca-trunk-mid)" floodOpacity="0.4" />
        </filter>
      </defs>

      {/* 1. 根部与土壤（审批） */}
      <g
        className={`ca-tree-zone is-roots${hoveredZone === 'roots' ? ' is-active' : ''}${hasPending ? ' has-pending' : ''}`}
        role="button"
        tabIndex={0}
        data-cognition-tree-portal="activity"
        aria-label={t('cognition.tree_zone_roots_aria', '根部：前往审批')}
        onMouseEnter={() => onHover('roots')}
        onMouseLeave={() => onHover(null)}
        onFocus={() => onHover('roots')}
        onBlur={() => onHover(null)}
        onClick={() => onNavigate('activity')}
        onKeyDown={handleKey('activity')}
      >
        {rootPaths()}
      </g>

      {/* 2. 树干与枝干（本体） */}
      <g
        className={`ca-tree-zone is-trunk${hoveredZone === 'trunk' ? ' is-active' : ''}`}
        role="button"
        tabIndex={0}
        data-cognition-tree-portal="ontology"
        aria-label={t('cognition.tree_zone_trunk_aria', '树干与枝干：前往本体')}
        onMouseEnter={() => onHover('trunk')}
        onMouseLeave={() => onHover(null)}
        onFocus={() => onHover('trunk')}
        onBlur={() => onHover(null)}
        onClick={() => onNavigate('ontology')}
        onKeyDown={handleKey('ontology')}
      >
        {trunkPaths()}
      </g>

      {/* 3. 树冠叶片（认知技能） */}
      <g
        className={`ca-tree-zone is-canopy${hoveredZone === 'canopy' ? ' is-active' : ''}`}
        role="button"
        tabIndex={0}
        data-cognition-tree-portal="skill"
        aria-label={t('cognition.tree_zone_canopy_aria', '树叶：前往认知技能')}
        onMouseEnter={() => onHover('canopy')}
        onMouseLeave={() => onHover(null)}
        onFocus={() => onHover('canopy')}
        onBlur={() => onHover(null)}
        onClick={() => onNavigate('skill')}
        onKeyDown={handleKey('skill')}
      >
        {/* 透明热区覆盖叶片群，避免叶片缝隙引起闪烁 */}
        <ellipse
          cx="260"
          cy={stage === 'seed' ? 202 : stage === 'sprout' ? 162 : stage === 'sapling' ? 132 : 118}
          rx={stage === 'seed' ? 36 : stage === 'sprout' ? 68 : stage === 'sapling' ? 88 : stage === 'young' ? 132 : 162}
          ry={stage === 'seed' ? 24 : stage === 'sprout' ? 36 : stage === 'sapling' ? 50 : stage === 'young' ? 68 : 76}
          fill="transparent"
        />
        {CANOPY_LEAVES[stage].map(renderBotanicalLeaf)}
      </g>
    </svg>
  );
}

export function CognitionTree({ t, accountGeneration, onNavigate, pendingCount, onPendingCountChange }: {
  t: T;
  accountGeneration: AccountGeneration;
  onNavigate: (destination: TreePortalDestination) => void;
  pendingCount?: number;
  onPendingCountChange?: (count: number) => void;
}) {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [hovered, setHovered] = useState<TreeZone | null>(null);
  const [snapshot, setSnapshot] = useState<TreeSnapshot>({
    modules: 0, records: 0, skills: 0, pending: 0, nightlyFailed: 0,
  });
  const mounted = useRef(false);
  const token = useRef(0);

  const load = useCallback(async (background = false) => {
    const req = ++token.current;
    const account = accountGeneration.current;
    const current = () => mounted.current && token.current === req && account === accountGeneration.current;
    if (!background) {
      setPhase('loading');
      setError('');
    }
    try {
      const [ontologies, skills, candidates, inbox, evolution, episodes, nightly] = await Promise.all([
        listOntologyMd(true),
        readCognitionSkills().catch(() => []),
        readCognitionGrowthCandidates().catch(() => []),
        readCognitionInbox().catch(() => []),
        readSkillEvolutionProposals().catch(() => []),
        listKstarEpisodes(50).then(res => res.episodes).catch(() => []),
        readNightlyStatus().catch(() => null),
      ]);
      if (!current()) return;
      const { modules, records } = ontologyRecordsCount(ontologies);
      const activeSkills = skills.filter(skill => skill.status === 'active').length;
      const queue = buildGrowthQueue(candidates, inbox);
      const pendingEvolution = evolution.filter(isSkillEvolutionPending).length;
      const pendingReviews = episodes.filter(ep => ep.canConfirm === true).length;
      const pending = queue.attention.length + queue.inboxRows.length + pendingEvolution + pendingReviews;
      const nightlyFailed = nightly?.lastRun?.failed ?? nightly?.recentRuns?.[0]?.failed ?? 0;
      setSnapshot({
        modules,
        records,
        skills: activeSkills,
        pending,
        nightlyFailed,
      });
      onPendingCountChange?.(pending);
      setPhase('ready');
    } catch (cause) {
      if (!current()) return;
      if (!background) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setPhase('error');
      }
    }
  }, [accountGeneration, onPendingCountChange]);

  useEffect(() => {
    mounted.current = true;
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = window.cogseed?.onPushEvent?.('cognition:changed', () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void load(true), 260);
    });
    return () => {
      mounted.current = false;
      token.current += 1;
      if (timer) clearTimeout(timer);
      stop?.();
    };
  }, [load]);

  const displayPending = pendingCount ?? snapshot.pending;
  const stage = treeStageOf(snapshot.records + snapshot.skills);
  const summaryText = stage === 'seed'
    ? t('cognition.tree_hint_seed', '还没有本体记录和认知技能。把鼠标移到树的不同部位，可以直接探索或处理待吸收的新知。')
    : t('cognition.tree_hint_growing', '当前 {m} 个本体、{r} 条记录、{s} 个认知技能。点击树叶、枝干或根部，可直达对应页面。', {
      m: String(snapshot.modules),
      r: String(snapshot.records),
      s: String(snapshot.skills),
    });

  const hoverCard = hovered === 'roots'
    ? {
      tone: 'roots' as const,
      title: t('cognition.tab_approval', '审批'),
      stat: displayPending > 0
        ? t('cognition.tree_portal_approval_pending', '{n} 条待处理', { n: String(displayPending) })
        : t('cognition.tree_portal_approval_clear', '暂无待处理'),
      desc: t('cognition.tree_hover_roots_desc', '从近期对话与任务复盘里吸收待确认的新养分'),
    }
    : hovered === 'trunk'
      ? {
        tone: 'trunk' as const,
        title: t('cognition.tab_ontology', '本体'),
        stat: snapshot.records > 0
          ? t('cognition.tree_portal_ontology_count', '{m} 个 · {r} 条', { m: String(snapshot.modules), r: String(snapshot.records) })
          : t('cognition.tree_portal_ontology_empty', '暂无记录'),
        desc: t('cognition.tree_hover_trunk_desc', '概念边界、实体关系与约束规则构成知识骨架'),
      }
      : hovered === 'canopy'
        ? {
          tone: 'canopy' as const,
          title: t('cognition.tab_skill', '认知技能'),
          stat: t('cognition.tree_portal_skills_count', '{n} 个', { n: String(snapshot.skills) }),
          desc: t('cognition.tree_hover_canopy_desc', '沉淀为可反复调用的执行流程与工作技能'),
        }
        : null;

  return (
    <section className="recall-kstar cognition-workspace-view cognition-tree-page" data-cognition-tree>
      {phase === 'error' ? (
        <div className="cognition-tree-stage is-error" data-cognition-tree-stage="error">
          <div className="state-card plugin-error" role="alert">
            <Icon name="x-circle" />
            <div>
              <strong>{t('cognition.tree_load_failed', '认知树暂时画不出来')}</strong>
              <p>{error || t('cognition.tree_load_failed_hint', '本体数据没有读到，这不代表你还没有本体。')}</p>
            </div>
            <button type="button" className="text-button" onClick={() => void load()}>
              {t('common.retry', '重试')}
            </button>
          </div>
        </div>
      ) : (
        <div className={`cognition-tree-stage${phase === 'loading' ? ' is-loading' : ''}`} data-cognition-tree-stage={stage}>
          <header className="cognition-tree-top">
            <div className="cognition-tree-heading">
              <div className="cognition-tree-title-row">
                <h2>{t('cognition.tree_panel_title', '我的认知树')}</h2>
                <span className="cognition-pill cognition-tree-stage-pill">{stageLabel(t, stage)}</span>
              </div>
              <p className="cognition-tree-subtitle">{summaryText}</p>
            </div>
            <button
              type="button"
              className="icon-button"
              disabled={phase === 'loading'}
              onClick={() => void load()}
              title={t('common.refresh', '刷新')}
              aria-label={t('common.refresh', '刷新')}
            >
              <Icon name="refresh" />
            </button>
          </header>

          <div className="cognition-tree-canvas">
            <div className={`cognition-tree-tooltip${hoverCard ? ` is-visible is-${hoverCard.tone}` : ''}`} aria-live="polite">
              {hoverCard ? (
                <>
                  <div className="cognition-tree-tooltip-head">
                    <strong>{hoverCard.title}</strong>
                    <span>{hoverCard.stat}</span>
                  </div>
                  <p>{hoverCard.desc}</p>
                </>
              ) : (
                <p className="cognition-tree-tooltip-idle">
                  {t('cognition.tree_hover_idle', '将鼠标悬停在树叶、树干或根部，查看并直达对应认知模块')}
                </p>
              )}
            </div>

            <div className="cognition-tree-svg-wrap">
              <InteractiveTreeSvg
                stage={stage}
                hoveredZone={hovered}
                hasPending={displayPending > 0}
                onHover={setHovered}
                onNavigate={onNavigate}
                t={t}
              />
            </div>
          </div>

          <footer className="cognition-tree-foot">
            <nav className="cognition-tree-guide" aria-label={t('cognition.tree_guide_aria', '认知树部位导航')}>
              <button
                type="button"
                className={`cognition-tree-guide-item is-roots${hovered === 'roots' ? ' is-active' : ''}${displayPending > 0 ? ' has-pending' : ''}`}
                onMouseEnter={() => setHovered('roots')}
                onMouseLeave={() => setHovered(null)}
                onClick={() => onNavigate('activity')}
              >
                <span className="cognition-tree-legend-dot is-roots" aria-hidden="true" />
                <span>{t('cognition.tree_guide_roots', '根部 · 审批')}</span>
                {displayPending > 0 && <strong>{displayPending}</strong>}
              </button>
              <span className="cognition-tree-guide-sep" aria-hidden="true">·</span>
              <button
                type="button"
                className={`cognition-tree-guide-item is-trunk${hovered === 'trunk' ? ' is-active' : ''}`}
                onMouseEnter={() => setHovered('trunk')}
                onMouseLeave={() => setHovered(null)}
                onClick={() => onNavigate('ontology')}
              >
                <span className="cognition-tree-legend-dot is-trunk" aria-hidden="true" />
                <span>{t('cognition.tree_guide_trunk', '树干 · 本体')}</span>
                <strong>{snapshot.records}</strong>
              </button>
              <span className="cognition-tree-guide-sep" aria-hidden="true">·</span>
              <button
                type="button"
                className={`cognition-tree-guide-item is-canopy${hovered === 'canopy' ? ' is-active' : ''}`}
                onMouseEnter={() => setHovered('canopy')}
                onMouseLeave={() => setHovered(null)}
                onClick={() => onNavigate('skill')}
              >
                <span className="cognition-tree-legend-dot is-crown" aria-hidden="true" />
                <span>{t('cognition.tree_guide_canopy', '树叶 · 认知技能')}</span>
                <strong>{snapshot.skills}</strong>
              </button>
            </nav>

            <button
              type="button"
              className={`cognition-tree-control-link${snapshot.nightlyFailed > 0 ? ' is-alert' : ''}`}
              data-cognition-tree-portal="settings"
              onClick={() => onNavigate('settings')}
            >
              {snapshot.nightlyFailed > 0
                ? t('cognition.tree_nightly_failed_link', '最近整理有 {n} 项失败 · 查看原因', { n: String(snapshot.nightlyFailed) })
                : t('cognition.tree_go_control', '前往运行总控台')}
              <Icon name="chevron-right" />
            </button>
          </footer>
        </div>
      )}
    </section>
  );
}
