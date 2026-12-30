// 庇护圣坛（主城永久天赋面板）：T 键或右上角「圣坛 / 魂晶」打开，Esc / T 关闭。
// 展示 config.ts 的全部 7 项永久天赋（等级刻度、效果简述、下一级魂晶消耗），在晨曦村可消耗魂晶升级，
// 在野外或副本中打开为只读预览。

import '../styles/hub.css';
import { play } from '../audio/engine';
import { SKILL_KEYS, talents } from '../game/config';
import { onMetaState, onSceneLoaded, state } from '../game/state';
import { sendBuyTalent } from '../game/sync';
import { closeBag } from './bag';
import { closeLines } from './lines';
import { closeSettingsPanel } from './settings';

// 每项天赋的铭文符号
const TALENT_GLYPHS: Record<string, string> = {
  vitality: '♥',
  might: '⚔',
  fortitude: '⛨',
  swiftness: '⚡',
  fortune: '⚄',
  greed: '◆',
  opening_boon: '✦',
};

let root: HTMLElement | null = null;
let shardsVal: HTMLElement | null = null;
let noticeEl: HTMLElement | null = null;
let gridEl: HTMLElement | null = null;
let prevRanks = new Map<string, number>();
let flashId = '';
let flashTimer = 0;

// 外部模块（expedition.ts）注册的互斥关闭回调，避免循环依赖
let onOpenHook: (() => void) | null = null;
export function registerSanctuaryOpenHook(fn: () => void): void {
  onOpenHook = fn;
}

// hasAffordableTalent 判断当前是否至少有一项永久天赋可用现有魂晶升级（用于主城圣坛红点/金点提示）。
export function hasAffordableTalent(): boolean {
  const shards = state.meta.shards;
  for (const t of talents) {
    const rank = state.meta.talents.get(t.id) ?? 0;
    if (rank >= t.maxRank) continue;
    const cost = t.costs[rank] ?? 0;
    if (cost > 0 && shards >= cost) return true;
  }
  return false;
}

// initSanctuaryUI 挂载庇护圣坛模态框并订阅元状态与场景加载事件。
export function initSanctuaryUI(): void {
  if (root) return;
  const hud = document.getElementById('hud');
  if (!hud) return;

  root = document.createElement('div');
  root.id = 'sanctuary-modal';
  root.className = 'hub-modal sanctuary-modal hidden';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', '庇护圣坛');
  root.innerHTML = `
    <div class="hub-panel sanctuary-panel">
      <div class="hub-head">
        <div class="hub-head-left">
          <h2 class="hub-title">✦ 庇护圣坛</h2>
        </div>
        <div class="hub-head-right">
          <span class="hub-stat-pill">
            <span class="hub-gem">◆</span>
            <b class="sanctuary-shards">0</b>
            <span>魂晶</span>
          </span>
          <button type="button" class="bag-close sanctuary-close" title="关闭（T / Esc）">×</button>
        </div>
      </div>
      <div class="hub-notice sanctuary-notice"></div>
      <div class="sanctuary-grid"></div>
      <div class="hub-foot">
        <span>通关副本、清理房间、跳过祝福或分解背包装备均可获得魂晶</span>
        <span>T / Esc 关闭</span>
      </div>
    </div>`;

  shardsVal = root.querySelector('.sanctuary-shards');
  noticeEl = root.querySelector('.sanctuary-notice');
  gridEl = root.querySelector('.sanctuary-grid');

  root.querySelector('.sanctuary-close')?.addEventListener('click', () => closeSanctuary());
  root.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    if (event.target === root) closeSanctuary();
  });

  hud.append(root);

  onMetaState(() => {
    // 检测哪项天赋等级提升了，用于卡片金光闪烁反馈
    for (const [id, rank] of state.meta.talents) {
      if (rank > (prevRanks.get(id) ?? 0)) {
        flashId = id;
        window.clearTimeout(flashTimer);
        flashTimer = window.setTimeout(() => {
          flashId = '';
          if (state.sanctuaryOpen) render();
        }, 700);
        break;
      }
    }
    prevRanks = new Map(state.meta.talents);
    if (state.sanctuaryOpen) render();
  });

  onSceneLoaded(() => {
    if (state.sanctuaryOpen) render();
  });
}

export function openSanctuary(): void {
  if (!root || state.boonOpen || state.summaryOpen || state.pickerOpen) return;
  closeBag();
  closeLines();
  closeSettingsPanel();
  if (onOpenHook) onOpenHook();
  state.sanctuaryOpen = true;
  root.classList.remove('hidden');
  play('ui.toggle', { bus: 'ui' });
  render();
}

export function closeSanctuary(): void {
  if (!root || !state.sanctuaryOpen) return;
  state.sanctuaryOpen = false;
  root.classList.add('hidden');
}

export function toggleSanctuary(): void {
  if (state.sanctuaryOpen) closeSanctuary();
  else openSanctuary();
}

// handleSanctuaryKey 处理圣坛面板打开时的键盘事件；返回 true 表示已消费。
export function handleSanctuaryKey(code: string): boolean {
  if (!state.sanctuaryOpen) return false;
  if (code === 'Escape' || code === 'KeyT') {
    closeSanctuary();
    return true;
  }
  if (SKILL_KEYS.includes(code) || /^(?:Digit|Numpad)[1-9]$/.test(code) || code === 'Space') {
    return true;
  }
  return false;
}

function render(): void {
  if (!shardsVal || !noticeEl || !gridEl) return;

  const shards = state.meta.shards;
  const inTown = !!state.scene?.town;
  shardsVal.textContent = String(shards);

  let totalRank = 0;
  let totalMax = 0;
  for (const t of talents) {
    totalRank += state.meta.talents.get(t.id) ?? 0;
    totalMax += t.maxRank;
  }

  noticeEl.className = `hub-notice sanctuary-notice${inTown ? '' : ' warn'}`;
  if (inTown) {
    noticeEl.innerHTML = `<span>在晨曦村铭刻圣坛天赋，永久强化所有冒险局内与野外属性</span><span>总强化 ${totalRank} / ${totalMax}</span>`;
  } else {
    noticeEl.textContent = '仅可在晨曦村升级，当前为只读预览';
  }

  if (!talents.length) {
    gridEl.innerHTML = '<div class="hub-empty">圣坛铭文尚未同步，请等待连接完成…</div>';
    return;
  }

  const cards = talents.map((t) => {
    const rank = state.meta.talents.get(t.id) ?? 0;
    const isMax = rank >= t.maxRank;
    const cost = isMax ? 0 : (t.costs[rank] ?? 0);
    const affordable = !isMax && shards >= cost;
    const canBuy = inTown && affordable;

    const card = document.createElement('div');
    card.className = 'talent-card'
      + (isMax ? ' maxed' : canBuy ? ' affordable' : '')
      + (flashId === t.id ? ' flash' : '');

    // 顶部：符号 + 名称 + 等级比例
    const top = document.createElement('div');
    top.className = 'talent-top';
    const glyph = document.createElement('span');
    glyph.className = 'talent-glyph';
    glyph.textContent = TALENT_GLYPHS[t.id] ?? '✦';
    const headText = document.createElement('div');
    headText.className = 'talent-head-text';
    const nameEl = document.createElement('span');
    nameEl.className = 'talent-name';
    nameEl.textContent = t.name;
    const rankEl = document.createElement('span');
    rankEl.className = 'talent-rank-text';
    rankEl.textContent = `${rank}/${t.maxRank}`;
    headText.append(nameEl, rankEl);
    top.append(glyph, headText);

    // 等级方块刻度（■■□□□）
    const pips = document.createElement('div');
    pips.className = 'talent-pips';
    pips.setAttribute('aria-label', `等级 ${rank} / ${t.maxRank}`);
    for (let i = 0; i < t.maxRank; i++) {
      const pip = document.createElement('span');
      pip.className = 'talent-pip' + (i < rank ? ' on' : '');
      pips.append(pip);
    }

    const desc = document.createElement('div');
    desc.className = 'talent-desc';
    desc.textContent = t.desc;

    const hint = document.createElement('span');
    hint.className = 'talent-hint';
    hint.textContent = t.valueHint;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'talent-buy' + (isMax ? ' maxed' : '');
    if (isMax) {
      btn.textContent = '已满级';
      btn.disabled = true;
    } else {
      btn.textContent = `◆ ${cost} 升级`;
      btn.disabled = !canBuy;
      if (!inTown) {
        btn.title = '仅可在晨曦村升级';
      } else if (!affordable) {
        btn.title = `魂晶不足，还需 ${cost - shards} 魂晶`;
      } else {
        btn.title = `消耗 ${cost} 魂晶将「${t.name}」升至 ${rank + 1} 级`;
      }
      btn.addEventListener('click', () => {
        if (!inTown || shards < cost) return;
        play('ui.upgrade', { bus: 'ui' });
        sendBuyTalent(t.id);
      });
    }

    card.append(top, pips, desc, hint, btn);
    return card;
  });

  gridEl.replaceChildren(...cards);
}
