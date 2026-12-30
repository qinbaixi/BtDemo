// 副本结算弹窗（z-index: 25）与撤退/回城确认对话框（z-index: 24）：
//   - 收到 RunSummary 后自动弹出结算：区分通关（探索完成）与撤退（撤退归来），展示用时、房间、击杀、阵亡、魂晶与本局祝福。
//   - 按 H 键 / 点击副本顶部退出按钮 / 设置面板「返回晨曦村」时：
//       * 主城中无动作；
//       * 野外直接传送回晨曦村；
//       * 副本已通关（runPhase === 'victory'）直接返回晨曦村；
//       * 副本进行中弹出撤退确认对话框（支持确认撤退 / 重新挑战本关 / 取消）。

import '../styles/roguelike.css';
import { play } from '../audio/engine';
import { BOON_TAG_INFO, boonMap, RARITY_COLOR, TIER_INFO } from '../game/config';
import { dismissSummary, onRunSummary, onSceneLoaded, state } from '../game/state';
import { sendEnterDungeon, sendReturnTown } from '../game/sync';
import type { RunSummary } from '../net/types';

const SWALLOW_KEYS = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'KeyJ', 'KeyK', 'KeyL', 'KeyU', 'KeyI', 'KeyO', 'Space',
  'KeyE', 'KeyF', 'KeyH', 'KeyT', 'KeyC', 'KeyN',
  'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
]);

let settlementModal: HTMLElement;
let settlementPanel: HTMLElement;
let settlementCrest: HTMLElement;
let settlementTitle: HTMLElement;
let settlementMeta: HTMLElement;
let settlementBadges: HTMLElement;
let settlementGrid: HTMLElement;
let settlementBoonsTitle: HTMLElement;
let settlementBoonsList: HTMLElement;
let settlementActions: HTMLElement;

let retreatModal: HTMLElement;
let retreatSummaryPill: HTMLElement;
let retreatConfirmBtn: HTMLButtonElement;
let retreatRetryBtn: HTMLButtonElement;
let retreatCancelBtn: HTMLButtonElement;

let initialized = false;
let retreatOpen = false;

export function initSettlementUI(): void {
  if (initialized) return;
  initialized = true;

  const hud = document.getElementById('hud')!;

  // 1. 副本结算弹窗 (z-index: 25)
  settlementModal = document.createElement('div');
  settlementModal.id = 'settlement-modal';
  settlementModal.className = 'rl-modal settlement-modal hidden';
  settlementModal.setAttribute('role', 'dialog');
  settlementModal.setAttribute('aria-modal', 'true');
  settlementModal.setAttribute('aria-label', '副本探索结算');
  settlementModal.innerHTML = `
    <div class="rl-panel settlement-panel">
      <div class="settlement-head">
        <div class="settlement-crest">✦</div>
        <div class="settlement-title"></div>
        <div class="settlement-meta"></div>
        <div class="settlement-badges"></div>
      </div>
      <div class="settlement-grid"></div>
      <div class="settlement-boons-sec">
        <div class="settlement-boons-title"></div>
        <div class="settlement-boons-list"></div>
      </div>
      <div class="settlement-actions"></div>
    </div>`;

  settlementPanel = settlementModal.querySelector('.settlement-panel')!;
  settlementCrest = settlementModal.querySelector('.settlement-crest')!;
  settlementTitle = settlementModal.querySelector('.settlement-title')!;
  settlementMeta = settlementModal.querySelector('.settlement-meta')!;
  settlementBadges = settlementModal.querySelector('.settlement-badges')!;
  settlementGrid = settlementModal.querySelector('.settlement-grid')!;
  settlementBoonsTitle = settlementModal.querySelector('.settlement-boons-title')!;
  settlementBoonsList = settlementModal.querySelector('.settlement-boons-list')!;
  settlementActions = settlementModal.querySelector('.settlement-actions')!;

  settlementModal.addEventListener('pointerdown', (e) => e.stopPropagation());

  // 2. 撤退确认对话框 (z-index: 24)
  retreatModal = document.createElement('div');
  retreatModal.id = 'retreat-modal';
  retreatModal.className = 'rl-modal retreat-modal hidden';
  retreatModal.setAttribute('role', 'dialog');
  retreatModal.setAttribute('aria-modal', 'true');
  retreatModal.setAttribute('aria-label', '确认撤退回城');
  retreatModal.innerHTML = `
    <div class="rl-panel retreat-panel">
      <div class="retreat-head">
        <span class="retreat-title">撤退返回晨曦村</span>
        <button type="button" class="bag-close retreat-close" title="取消（Esc）">×</button>
      </div>
      <div class="retreat-body">确认撤退返回晨曦村？已清房间将折算部分魂晶，背包战利品全部保留，关内祝福将清空。</div>
      <div class="retreat-summary-pill"></div>
      <div class="retreat-actions">
        <button type="button" class="rl-btn ghost retreat-cancel"><span class="rl-keycap">Esc</span> 取消</button>
        <button type="button" class="rl-btn retreat-retry"><span class="rl-keycap">R</span> 重新挑战本关</button>
        <button type="button" class="rl-btn danger retreat-confirm"><span class="rl-keycap">Enter</span> 确认撤退</button>
      </div>
    </div>`;

  retreatSummaryPill = retreatModal.querySelector('.retreat-summary-pill')!;
  retreatConfirmBtn = retreatModal.querySelector<HTMLButtonElement>('.retreat-confirm')!;
  retreatRetryBtn = retreatModal.querySelector<HTMLButtonElement>('.retreat-retry')!;
  retreatCancelBtn = retreatModal.querySelector<HTMLButtonElement>('.retreat-cancel')!;

  retreatModal.addEventListener('pointerdown', (e) => e.stopPropagation());
  retreatModal.addEventListener('click', (e) => {
    if (e.target === retreatModal) closeRetreatConfirm();
  });
  retreatModal.querySelector('.retreat-close')!.addEventListener('click', closeRetreatConfirm);
  retreatCancelBtn.addEventListener('click', closeRetreatConfirm);
  retreatConfirmBtn.addEventListener('click', () => {
    closeRetreatConfirm();
    sendReturnTown(false);
  });
  retreatRetryBtn.addEventListener('click', () => {
    closeRetreatConfirm();
    sendReturnTown(true);
  });

  hud.append(retreatModal, settlementModal);

  onRunSummary((summary) => renderSummary(summary));
  onSceneLoaded(() => closeRetreatConfirm());

  if (state.summary) renderSummary(state.summary);
}

export function isRetreatConfirmOpen(): boolean {
  return retreatOpen;
}

export function openRetreatConfirm(): void {
  const scene = state.scene;
  if (!scene || scene.town) return;

  // 野外地图直接传送回晨曦村
  if (!scene.dungeon) {
    sendReturnTown(false);
    return;
  }

  // 副本已通关（victory）：直接返回主城，无需弹出中途撤退警告
  if (state.level?.runPhase === 'victory') {
    closeRetreatConfirm();
    if (state.summaryOpen) dismissSummary();
    sendReturnTown(false);
    return;
  }

  if (!retreatModal) return;
  retreatOpen = true;
  const cleared = state.level?.roomsCleared ?? 0;
  const total = state.level?.roomsTotal ?? 0;
  const shards = state.run?.runShards ?? 0;
  retreatSummaryPill.replaceChildren();
  const left = document.createElement('span');
  left.textContent = `已清房间 ${cleared} / ${total}`;
  const right = document.createElement('span');
  right.append(document.createTextNode('当前积累 '));
  const shardBold = document.createElement('b');
  shardBold.textContent = `◆ +${shards} 魂晶`;
  right.append(shardBold);
  retreatSummaryPill.append(left, right);
  retreatModal.classList.remove('hidden');
}

export function closeRetreatConfirm(): void {
  retreatOpen = false;
  retreatModal?.classList.add('hidden');
}

export function handleSettlementKey(code: string): boolean {
  // 撤退确认对话框优先
  if (retreatOpen) {
    if (code === 'Enter' || code === 'NumpadEnter') {
      closeRetreatConfirm();
      sendReturnTown(false);
      return true;
    }
    if (code === 'KeyR') {
      closeRetreatConfirm();
      sendReturnTown(true);
      return true;
    }
    if (code === 'Escape') {
      closeRetreatConfirm();
      return true;
    }
    if (SWALLOW_KEYS.has(code)) return true;
    return false;
  }

  // 副本结算弹窗
  if (state.summaryOpen && state.summary) {
    const summary = state.summary;
    if (code === 'Enter' || code === 'NumpadEnter') {
      const canContinue = summary.canContinue;
      dismissSummary();
      if (canContinue) sendReturnTown(false);
      return true;
    }
    if (code === 'KeyR') {
      const { canContinue, sceneId, tier } = summary;
      dismissSummary();
      if (canContinue) sendReturnTown(true);
      else sendEnterDungeon(sceneId, tier);
      return true;
    }
    if (code === 'Escape') {
      dismissSummary();
      return true;
    }
    if (SWALLOW_KEYS.has(code)) return true;
    return false;
  }

  return false;
}

function renderSummary(summary: RunSummary | null): void {
  if (!settlementModal) return;
  if (!summary) {
    state.summaryOpen = false;
    settlementModal.classList.add('hidden');
    return;
  }

  closeRetreatConfirm();
  state.summaryOpen = true;
  settlementModal.classList.remove('hidden');

  if (summary.victory) play('ui.victory', { bus: 'ui' });

  settlementPanel.classList.toggle('victory', summary.victory);
  settlementPanel.classList.toggle('retreat', !summary.victory);
  settlementCrest.textContent = summary.victory ? '✦' : '❖';
  settlementTitle.textContent = summary.victory ? '探索完成' : '撤退归来';

  // 副本地点 + 难度徽章
  const tier = TIER_INFO[summary.tier] ?? TIER_INFO[0];
  settlementMeta.replaceChildren();
  const sceneSpan = document.createElement('span');
  sceneSpan.className = 'settlement-scene';
  sceneSpan.textContent = summary.sceneName || summary.sceneId;
  const tierPill = document.createElement('span');
  tierPill.className = 'boon-tier-pill';
  tierPill.style.setProperty('--tier-color', tier.color);
  tierPill.textContent = tier.name;
  settlementMeta.append(sceneSpan, tierPill);

  // 首通 / 新纪录徽章
  const badges: HTMLElement[] = [];
  if (summary.firstClear) {
    const b = document.createElement('span');
    b.className = 'settlement-badge';
    b.textContent = '✦ 首通奖励!';
    badges.push(b);
  }
  if (summary.newRecord) {
    const b = document.createElement('span');
    b.className = 'settlement-badge record';
    b.textContent = '★ 新纪录!';
    badges.push(b);
  }
  settlementBadges.replaceChildren(...badges);
  settlementBadges.classList.toggle('hidden', badges.length === 0);

  // 6 格核心统计
  const flawless = summary.victory && summary.deaths === 0;
  const stats: { label: string; value: string; cls?: string }[] = [
    { label: '用时', value: formatDuration(summary.duration) },
    { label: '通关房间', value: `${summary.roomsCleared} / ${summary.roomsTotal}` },
    { label: '击杀数', value: String(summary.kills) },
    { label: '阵亡次数', value: flawless ? '0 · 无伤' : String(summary.deaths), cls: flawless ? 'flawless' : '' },
    { label: '本次获得魂晶', value: `◆ +${summary.shardsEarned}`, cls: 'highlight' },
    { label: '当前总魂晶', value: `◆ ${summary.totalShards}` },
  ];
  settlementGrid.replaceChildren(...stats.map((item) => {
    const cell = document.createElement('div');
    cell.className = 'settlement-stat' + (item.cls ? ` ${item.cls}` : '');
    const l = document.createElement('span');
    l.className = 'settlement-stat-label';
    l.textContent = item.label;
    const v = document.createElement('span');
    v.className = 'settlement-stat-val';
    v.textContent = item.value;
    cell.append(l, v);
    return cell;
  }));

  // 本局收集的祝福条
  const boons = summary.boons ?? [];
  settlementBoonsTitle.textContent = boons.length > 0 ? `本局祝福 (${boons.length})` : '本局祝福';
  if (boons.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'settlement-boons-empty';
    empty.textContent = '本局未获取关内祝福';
    settlementBoonsList.replaceChildren(empty);
  } else {
    settlementBoonsList.replaceChildren(...boons.map((b) => {
      const def = boonMap.get(b.id);
      const tagInfo = BOON_TAG_INFO[def?.tag ?? ''] ?? { name: '', glyph: '✦', color: '#e8b65a', bg: '' };
      const rarityColor = def?.cursed ? '#ff4c60' : (RARITY_COLOR[def?.rarity ?? 'common'] ?? RARITY_COLOR.common);
      const chip = document.createElement('span');
      chip.className = 'boon-chip' + (def?.cursed ? ' cursed' : '');
      chip.style.setProperty('--rarity', rarityColor);
      chip.style.setProperty('--tag-color', tagInfo.color);
      chip.title = def ? `${def.name}${def.statsHint ? ` · ${def.statsHint}` : ''}\n${def.desc}` : b.id;

      const glyph = document.createElement('span');
      glyph.className = 'boon-chip-glyph';
      glyph.textContent = tagInfo.glyph;
      const name = document.createElement('span');
      name.className = 'boon-chip-name';
      name.textContent = def?.name ?? b.id;
      chip.append(glyph, name);
      if (b.stacks > 1) {
        const st = document.createElement('span');
        st.className = 'boon-chip-stack';
        st.textContent = `×${b.stacks}`;
        chip.append(st);
      }
      return chip;
    }));
  }

  // 操作按钮
  settlementActions.replaceChildren();
  if (summary.canContinue) {
    const btnTown = makeBtn('primary', '返回晨曦村', 'Enter', () => {
      dismissSummary();
      sendReturnTown(false);
    });
    const btnRetry = makeBtn('', '再次挑战', 'R', () => {
      dismissSummary();
      sendReturnTown(true);
    });
    const btnContinue = makeBtn('ghost', '继续探索', 'Esc', () => {
      dismissSummary();
    });
    settlementActions.append(btnTown, btnRetry, btnContinue);
  } else {
    const { sceneId, tier: runTier } = summary;
    const btnOk = makeBtn('primary', '确认收下', 'Enter/Esc', () => {
      dismissSummary();
    });
    const btnRetry = makeBtn('', '再次挑战', 'R', () => {
      dismissSummary();
      sendEnterDungeon(sceneId, runTier);
    });
    settlementActions.append(btnOk, btnRetry);
  }
}

function makeBtn(variant: string, label: string, keyLabel: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'rl-btn' + (variant ? ` ${variant}` : '');
  const text = document.createTextNode(`${label} `);
  const cap = document.createElement('span');
  cap.className = 'rl-keycap';
  cap.textContent = keyLabel;
  btn.append(text, cap);
  btn.addEventListener('click', onClick);
  return btn;
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
