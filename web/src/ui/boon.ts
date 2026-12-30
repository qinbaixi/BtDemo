// 肉鸽关内祝福 UI：
//   1. 祝福三选一弹窗（z-index: 22）：清完带祝福奖励的房间（或开局赐福）时弹出 3 张卡，
//      支持 1 / 2 / 3 快捷键选择、R 键重随、跳过换取魂晶，展示流派羁绊激活预告与诅咒标记。
//   2. 活跃祝福与流派羁绊条（挂在 #panel-self 正下方）：副本中实时展示已获取的祝福层数与羁绊档位，
//      悬停 / 点击显示详细说明与共鸣效果。

import '../styles/roguelike.css';
import { play } from '../audio/engine';
import { gameNow } from '../game/clock';
import {
  BOON_TAG_INFO, boonMap, RARITY_COLOR, RARITY_NAME, synergyMap, TIER_INFO,
} from '../game/config';
import { addFloat } from '../game/events';
import {
  onBoonPicked, onRunState, onSceneLoaded, posOf, state,
  type BoonPickedEvent,
} from '../game/state';
import { sendPickBoon, sendRerollBoon, sendSkipBoon } from '../game/sync';
import type { ActiveBoon, ActiveSynergy, BoonDef, BoonOffer, RunState } from '../net/types';
import { showToast } from './hud';

const SWALLOW_KEYS = new Set([
  'KeyJ', 'KeyK', 'KeyL', 'KeyU', 'KeyI', 'KeyO',
  'Space', 'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'KeyE', 'KeyF', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
  'Numpad4', 'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9',
]);

let modal: HTMLElement;
let titleGuarantee: HTMLElement;
let subtitleEl: HTMLElement;
let cardsEl: HTMLElement;
let rerollBtn: HTMLButtonElement;
let skipBtn: HTMLButtonElement;

let hudStrip: HTMLElement;
let hudCount: HTMLElement;
let synergyStrip: HTMLElement;
let chipList: HTMLElement;
let tipEl: HTMLElement;

let initialized = false;
let picking = false;
let hasSeenRunState = false;
let lastOfferRoom = '';
let lastOfferKey = '';
let lastSkipShards = 15;
let prevSynergyTiers = new Map<string, number>();
let tipAnchorKey = '';
let resizeObserver: ResizeObserver | null = null;

export function initBoonUI(): void {
  if (initialized) return;
  initialized = true;

  const hud = document.getElementById('hud')!;

  // 1. 祝福三选一弹窗
  modal = document.createElement('div');
  modal.id = 'boon-modal';
  modal.className = 'rl-modal boon-modal hidden';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', '选择关内祝福');
  modal.innerHTML = `
    <div class="rl-panel boon-panel">
      <div class="boon-head">
        <div class="boon-head-row">
          <span class="boon-title">✦ 选择关内祝福</span>
          <span class="boon-guarantee hidden">保底稀有+</span>
        </div>
        <div class="boon-subtitle"></div>
      </div>
      <div class="boon-cards"></div>
      <div class="boon-foot">
        <span class="boon-foot-tip">按 1 / 2 / 3 或点击卡片选择祝福 · R 重随</span>
        <div class="boon-foot-actions">
          <button type="button" class="rl-btn boon-reroll"></button>
          <button type="button" class="rl-btn ghost boon-skip"></button>
        </div>
      </div>
    </div>`;

  titleGuarantee = modal.querySelector('.boon-guarantee')!;
  subtitleEl = modal.querySelector('.boon-subtitle')!;
  cardsEl = modal.querySelector('.boon-cards')!;
  rerollBtn = modal.querySelector<HTMLButtonElement>('.boon-reroll')!;
  skipBtn = modal.querySelector<HTMLButtonElement>('.boon-skip')!;

  modal.addEventListener('pointerdown', (e) => e.stopPropagation());
  rerollBtn.addEventListener('click', () => triggerReroll());
  skipBtn.addEventListener('click', () => triggerSkip());

  // 2. 活跃祝福与羁绊 HUD 条（紧贴 #panel-self 下方）
  hudStrip = document.createElement('section');
  hudStrip.id = 'boon-hud';
  hudStrip.className = 'boon-hud hidden';
  hudStrip.setAttribute('aria-label', '已获关内祝福');
  hudStrip.innerHTML = `
    <div class="boon-hud-head"><span>关内祝福</span><span class="boon-hud-count"></span></div>
    <div class="boon-synergy-strip"></div>
    <div class="boon-chip-list"></div>`;

  hudCount = hudStrip.querySelector('.boon-hud-count')!;
  synergyStrip = hudStrip.querySelector('.boon-synergy-strip')!;
  chipList = hudStrip.querySelector('.boon-chip-list')!;
  hudStrip.addEventListener('pointerdown', (e) => e.stopPropagation());

  // 3. 祝福/羁绊悬浮说明卡
  tipEl = document.createElement('div');
  tipEl.className = 'boon-tip hidden';

  hud.append(hudStrip, modal, tipEl);

  // 点击 HUD 条以外的区域时关闭触屏/点击固定的 tooltip
  window.addEventListener('pointerdown', (e) => {
    if (!tipAnchorKey) return;
    if (!(e.target as HTMLElement | null)?.closest('#boon-hud')) hideTip();
  });

  bindSelfPanelPosition();

  onRunState((run) => syncRunUI(run));
  onBoonPicked((info) => handleBoonPickedFeedback(info));
  onSceneLoaded(() => {
    if (!state.scene?.dungeon) {
      hasSeenRunState = false;
      prevSynergyTiers.clear();
      lastOfferRoom = '';
      lastOfferKey = '';
      picking = false;
      closeBoonModal();
      hudStrip.classList.add('hidden');
      hideTip();
    } else {
      syncRunUI(state.run);
    }
    positionHudStrip();
  });

  // 初始化时如果已经有状态则立刻同步
  syncRunUI(state.run);
}

// handleBoonKey 在三选一弹窗打开时接管键盘：1/2/3 选卡，R 重随，吞掉移动与战斗按键。
export function handleBoonKey(code: string): boolean {
  if (!state.boonOpen) return false;
  if (code === 'Digit1' || code === 'Numpad1') {
    pickCard(0);
    return true;
  }
  if (code === 'Digit2' || code === 'Numpad2') {
    pickCard(1);
    return true;
  }
  if (code === 'Digit3' || code === 'Numpad3') {
    pickCard(2);
    return true;
  }
  if (code === 'KeyR') {
    triggerReroll();
    return true;
  }
  if (SWALLOW_KEYS.has(code)) return true;
  return false;
}

function bindSelfPanelPosition(): void {
  const panelSelf = document.getElementById('panel-self');
  if (!panelSelf) return;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => positionHudStrip());
    resizeObserver.observe(panelSelf);
  }
  window.addEventListener('resize', positionHudStrip);
  positionHudStrip();
}

function positionHudStrip(): void {
  if (!hudStrip) return;
  const panelSelf = document.getElementById('panel-self');
  if (!panelSelf) return;
  const top = panelSelf.offsetTop + panelSelf.offsetHeight + 8;
  hudStrip.style.top = `${top}px`;
  hudStrip.style.left = `${panelSelf.offsetLeft}px`;
  if (panelSelf.offsetWidth > 0) hudStrip.style.width = `${panelSelf.offsetWidth}px`;
}

function syncRunUI(run: RunState | null): void {
  if (!initialized) return;

  if (!run || !state.scene?.dungeon) {
    closeBoonModal();
    hudStrip.classList.add('hidden');
    hideTip();
    hasSeenRunState = false;
    prevSynergyTiers.clear();
    lastOfferKey = '';
    lastOfferRoom = '';
    picking = false;
    return;
  }

  // 检测羁绊升级提示（首次同步 / 断线重连不重复播报）
  const nextTiers = new Map<string, number>();
  for (const s of run.synergies) {
    if (s.tier >= 2) nextTiers.set(s.tag, s.tier);
    if (hasSeenRunState) {
      const prevTier = prevSynergyTiers.get(s.tag) ?? 0;
      if (s.tier > prevTier && (s.tier === 2 || s.tier === 4)) {
        const tagInfo = BOON_TAG_INFO[s.tag];
        const tagName = tagInfo?.name ?? s.tag;
        const synDef = synergyMap.get(s.tag);
        const effectText = s.tier >= 4 ? synDef?.tier4Desc : synDef?.tier2Desc;
        addFloat(gameNow(), state.myId, `✦ ${tagName} ${s.tier}件共鸣!`, '#ffe169', 20, 1700, { pop: true, rise: 66 });
        showToast(`✦ ${tagName} ${s.tier}件共鸣已激活${effectText ? `：${effectText}` : ''}`);
      }
    }
  }
  prevSynergyTiers = nextTiers;
  hasSeenRunState = true;

  renderActiveHud(run);

  const offer = run.offer;
  if (offer && offer.choices.length > 0) {
    const key = `${offer.roomId}|${offer.guaranteedRare ? 1 : 0}|${offer.skipShards}|${offer.choices.join(',')}|${run.rerolls}`;
    const wasClosed = !state.boonOpen;
    const roomChanged = offer.roomId !== lastOfferRoom;
    lastSkipShards = offer.skipShards || 15;
    picking = false;
    state.boonOpen = true;
    modal.classList.remove('hidden');
    hideTip();

    if (key !== lastOfferKey || wasClosed) {
      renderOfferModal(run, offer, wasClosed || roomChanged);
      lastOfferKey = key;
      lastOfferRoom = offer.roomId;
      if (wasClosed || roomChanged) play('boon.open', { bus: 'ui' });
    }
  } else {
    closeBoonModal();
    lastOfferKey = '';
    lastOfferRoom = '';
    picking = false;
  }
}

function closeBoonModal(): void {
  state.boonOpen = false;
  modal?.classList.add('hidden');
}

function boonDefOf(id: string): BoonDef {
  return boonMap.get(id) ?? {
    id,
    name: id,
    desc: '神秘的关内祝福之力',
    tag: 'flame',
    rarity: 'common',
    maxStack: 1,
    cursed: false,
    statsHint: '',
  };
}

function currentTagStacks(run: RunState, tag: string): number {
  const syn = run.synergies.find((s) => s.tag === tag);
  if (syn) return syn.stacks;
  let total = 0;
  for (const b of run.boons) {
    if (boonMap.get(b.id)?.tag === tag) total += b.stacks;
  }
  return total;
}

function currentBoonStacks(run: RunState, id: string): number {
  return run.boons.find((b) => b.id === id)?.stacks ?? 0;
}

function renderOfferModal(run: RunState, offer: BoonOffer, animate: boolean): void {
  titleGuarantee.classList.toggle('hidden', !offer.guaranteedRare);

  const room = state.scene?.rooms.find((r) => r.id === offer.roomId);
  const roomTitle = room?.title || (offer.roomId === 'opening' ? '先祖赐福' : state.scene?.name || '副本试炼');
  const tierIdx = state.level?.tier ?? state.scene?.tier ?? 0;
  const tier = TIER_INFO[tierIdx] ?? TIER_INFO[0];

  subtitleEl.replaceChildren();
  const roomSpan = document.createElement('span');
  roomSpan.textContent = `${roomTitle} · 赐福三选一`;
  const tierPill = document.createElement('span');
  tierPill.className = 'boon-tier-pill';
  tierPill.style.setProperty('--tier-color', tier.color);
  tierPill.textContent = `${tier.name}难度`;
  subtitleEl.append(roomSpan, tierPill);

  const cards: HTMLElement[] = [];
  offer.choices.slice(0, 3).forEach((id, idx) => {
    const def = boonDefOf(id);
    const tagInfo = BOON_TAG_INFO[def.tag] ?? { name: def.tag, glyph: '✦', color: '#e8b65a', bg: 'rgba(232,182,90,0.14)' };
    const synDef = synergyMap.get(def.tag);
    const curTag = currentTagStacks(run, def.tag);
    const nextTag = curTag + 1;
    const triggersTier2 = curTag < 2 && nextTag >= 2;
    const triggersTier4 = curTag < 4 && nextTag >= 4;
    const triggers = triggersTier2 || triggersTier4;
    const curStacks = currentBoonStacks(run, def.id);

    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'boon-card' + (def.cursed ? ' cursed' : '');
    card.dataset.rarity = def.rarity || 'common';
    card.dataset.boonId = def.id;
    card.dataset.idx = String(idx);
    card.style.setProperty('--card-idx', String(idx));
    if (!animate) card.style.animation = 'none';

    // 顶部栏：稀有度、诅咒徽章、数字快捷键
    const top = document.createElement('div');
    top.className = 'boon-card-top';
    const badges = document.createElement('div');
    badges.className = 'boon-card-badges';
    const rarityBadge = document.createElement('span');
    rarityBadge.className = 'boon-rarity-tag';
    rarityBadge.textContent = RARITY_NAME[def.rarity] ?? def.rarity;
    badges.append(rarityBadge);
    if (def.cursed) {
      const cursedBadge = document.createElement('span');
      cursedBadge.className = 'boon-cursed-badge';
      cursedBadge.textContent = '诅咒契约';
      badges.append(cursedBadge);
    }
    const hotkey = document.createElement('span');
    hotkey.className = 'boon-hotkey';
    hotkey.textContent = String(idx + 1);
    top.append(badges, hotkey);

    // 标题与层数预览
    const nameBlock = document.createElement('div');
    nameBlock.className = 'boon-name-block';
    const nameEl = document.createElement('div');
    nameEl.className = 'boon-name';
    nameEl.textContent = def.name;
    const stackEl = document.createElement('div');
    stackEl.className = 'boon-stack-preview' + (curStacks > 0 ? ' upgrade' : '');
    if (curStacks > 0) {
      stackEl.textContent = `Lv.${curStacks} → Lv.${curStacks + 1} / ${def.maxStack}`;
    } else {
      stackEl.textContent = def.maxStack > 1 ? `新获得 · 上限 ${def.maxStack} 层` : '新获得 · 唯一';
    }
    nameBlock.append(nameEl, stackEl);

    // 流派羁绊指示器
    const synBox = document.createElement('div');
    synBox.className = 'boon-synergy-box' + (triggers ? ' trigger' : '');
    synBox.style.setProperty('--tag-color', tagInfo.color);
    synBox.style.setProperty('--tag-bg', tagInfo.bg);

    const synRow = document.createElement('div');
    synRow.className = 'boon-synergy-row';
    const glyph = document.createElement('span');
    glyph.className = 'boon-tag-glyph';
    glyph.textContent = tagInfo.glyph;
    const synText = document.createElement('span');
    synText.className = 'boon-synergy-text';
    if (triggersTier2) {
      synText.textContent = `${tagInfo.name} ${curTag}→${nextTag} · 将激活2件共鸣!`;
    } else if (triggersTier4) {
      synText.textContent = `${tagInfo.name} ${curTag}→${nextTag} · 将激活4件共鸣!`;
    } else if (curTag >= 4) {
      synText.textContent = `${tagInfo.name} ${curTag}→${nextTag} · 4件共鸣已激活`;
    } else if (curTag >= 2) {
      synText.textContent = `${tagInfo.name} ${curTag}→${nextTag} · 2件共鸣 (距4件差${4 - nextTag})`;
    } else {
      synText.textContent = `${tagInfo.name} ${curTag}→${nextTag} (2件激活共鸣)`;
    }
    synRow.append(glyph, synText);
    synBox.append(synRow);

    if (triggers && synDef) {
      const synDesc = document.createElement('div');
      synDesc.className = 'boon-synergy-desc';
      synDesc.textContent = triggersTier4 ? synDef.tier4Desc : synDef.tier2Desc;
      synBox.append(synDesc);
    }

    // 简明描述
    const descEl = document.createElement('div');
    descEl.className = 'boon-desc';
    descEl.textContent = def.desc;

    card.append(top, nameBlock, synBox, descEl);

    // 数值汇总条
    if (def.statsHint) {
      const hintEl = document.createElement('div');
      hintEl.className = 'boon-stats-hint';
      hintEl.textContent = def.statsHint;
      card.append(hintEl);
    }

    card.addEventListener('click', () => pickCard(idx));
    cards.push(card);
  });

  cardsEl.dataset.count = String(cards.length);
  cardsEl.replaceChildren(...cards);

  // 底部重随 / 放弃按钮
  const rerolls = Math.max(0, run.rerolls);
  rerollBtn.disabled = rerolls <= 0;
  rerollBtn.innerHTML = `<span class="rl-keycap">R</span> 重随祝福 (${rerolls})`;

  const skipVal = offer.skipShards > 0 ? offer.skipShards : 15;
  skipBtn.disabled = false;
  skipBtn.textContent = `放弃并换取 +${skipVal} 魂晶`;
}

function pickCard(index: number): void {
  const offer = state.run?.offer;
  if (!offer || picking) return;
  const id = offer.choices[index];
  if (!id) return;

  picking = true;
  const def = boonDefOf(id);
  play(def.rarity === 'epic' ? 'boon.pick.epic' : 'boon.pick', { bus: 'ui' });

  for (const el of cardsEl.querySelectorAll<HTMLButtonElement>('.boon-card')) {
    el.disabled = true;
    el.classList.add(Number(el.dataset.idx) === index ? 'picked' : 'picking');
  }
  rerollBtn.disabled = true;
  skipBtn.disabled = true;

  sendPickBoon(id, false);
}

function triggerReroll(): void {
  if (!state.boonOpen || picking) return;
  if (!state.run || state.run.rerolls <= 0) {
    showToast('本局祝福重随次数已用完');
    return;
  }
  picking = true;
  rerollBtn.disabled = true;
  skipBtn.disabled = true;
  play('boon.reroll', { bus: 'ui' });
  sendRerollBoon();
}

function triggerSkip(): void {
  if (!state.boonOpen || picking) return;
  picking = true;
  rerollBtn.disabled = true;
  skipBtn.disabled = true;
  play('ui.salvage', { bus: 'ui' });
  sendSkipBoon();
}

function handleBoonPickedFeedback(info: BoonPickedEvent): void {
  const now = gameNow();
  if (info.skipped) {
    addFloat(now, state.myId, `+${lastSkipShards} 魂晶`, '#ffd54a', 17, 1300, { pop: true, rise: 48 });
    return;
  }
  if (!info.boonId) return;
  const def = boonDefOf(info.boonId);
  const color = def.cursed ? '#ff4c60' : (RARITY_COLOR[def.rarity] ?? '#e8b65a');
  const label = `✦ ${def.name}${info.stacks > 1 ? ` Lv.${info.stacks}` : ''}`;
  addFloat(now, state.myId, label, color, def.rarity === 'epic' ? 21 : 18, 1500, { pop: true, rise: 56 });

  const me = state.ents.get(state.myId);
  if (me && state.fx) {
    const p = posOf(me, now);
    const fxAny = state.fx as {
      boonGain?: (x: number, y: number, color?: string) => void;
      levelUp?: (id: number, now: number) => void;
    };
    if (typeof fxAny.boonGain === 'function') fxAny.boonGain(p.x, p.y, color);
    else fxAny.levelUp?.(state.myId, now);
  }
}

// ---------- 活跃祝福与羁绊 HUD 条 ----------

function renderActiveHud(run: RunState): void {
  const activeSynergies = buildSynergyList(run);
  const hasContent = run.boons.length > 0 || activeSynergies.length > 0;
  hudStrip.classList.toggle('hidden', !hasContent);
  if (!hasContent) {
    hideTip();
    return;
  }

  const totalStacks = run.boons.reduce((sum, b) => sum + b.stacks, 0);
  hudCount.textContent = `${run.boons.length} 项 · ${totalStacks} 层`;

  // 羁绊徽章行
  synergyStrip.replaceChildren(...activeSynergies.map((syn) => {
    const tagInfo = BOON_TAG_INFO[syn.tag] ?? { name: syn.tag, glyph: '✦', color: '#e8b65a', bg: 'rgba(232,182,90,0.14)' };
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'boon-synergy-pill' + (syn.tier >= 4 ? ' lit-4' : syn.tier >= 2 ? ' lit-2' : '');
    pill.style.setProperty('--tag-color', tagInfo.color);
    const dot = document.createElement('span');
    dot.className = 'pill-dot';
    const label = document.createElement('span');
    label.textContent = `${tagInfo.name} ×${syn.stacks}`;
    pill.append(dot, label);

    const key = `syn:${syn.tag}`;
    pill.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'mouse') showSynergyTip(pill, key, syn);
    });
    pill.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' && tipAnchorKey === key) hideTip();
    });
    pill.addEventListener('click', () => {
      if (tipAnchorKey === key) hideTip();
      else showSynergyTip(pill, key, syn);
    });
    return pill;
  }));

  // 祝福芯片行
  chipList.replaceChildren(...run.boons.map((active) => {
    const def = boonDefOf(active.id);
    const tagInfo = BOON_TAG_INFO[def.tag] ?? { name: def.tag, glyph: '✦', color: '#e8b65a', bg: 'rgba(232,182,90,0.14)' };
    const rarityColor = def.cursed ? '#ff4c60' : (RARITY_COLOR[def.rarity] ?? RARITY_COLOR.common);

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'boon-chip' + (def.cursed ? ' cursed' : '');
    chip.style.setProperty('--rarity', rarityColor);
    chip.style.setProperty('--tag-color', tagInfo.color);

    const glyph = document.createElement('span');
    glyph.className = 'boon-chip-glyph';
    glyph.textContent = tagInfo.glyph;
    const name = document.createElement('span');
    name.className = 'boon-chip-name';
    name.textContent = def.name;
    chip.append(glyph, name);

    if (active.stacks > 1) {
      const st = document.createElement('span');
      st.className = 'boon-chip-stack';
      st.textContent = `×${active.stacks}`;
      chip.append(st);
    }

    const key = `boon:${active.id}`;
    chip.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'mouse') showBoonTip(chip, key, def, active, run);
    });
    chip.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' && tipAnchorKey === key) hideTip();
    });
    chip.addEventListener('click', () => {
      if (tipAnchorKey === key) hideTip();
      else showBoonTip(chip, key, def, active, run);
    });
    return chip;
  }));

  positionHudStrip();
}

function buildSynergyList(run: RunState): ActiveSynergy[] {
  const map = new Map<string, ActiveSynergy>();
  for (const s of run.synergies) {
    if (s.stacks > 0) map.set(s.tag, s);
  }
  if (map.size === 0 && run.boons.length > 0) {
    const counts = new Map<string, number>();
    for (const b of run.boons) {
      const tag = boonMap.get(b.id)?.tag;
      if (tag) counts.set(tag, (counts.get(tag) ?? 0) + b.stacks);
    }
    for (const [tag, stacks] of counts) {
      map.set(tag, { tag, stacks, tier: stacks >= 4 ? 4 : stacks >= 2 ? 2 : 0 });
    }
  }
  return [...map.values()].sort((a, b) => b.tier - a.tier || b.stacks - a.stacks);
}

function showBoonTip(anchor: HTMLElement, key: string, def: BoonDef, active: ActiveBoon, run: RunState): void {
  tipAnchorKey = key;
  const tagInfo = BOON_TAG_INFO[def.tag] ?? { name: def.tag, glyph: '✦', color: '#e8b65a', bg: '' };
  const border = def.cursed ? '#ff4c60' : (RARITY_COLOR[def.rarity] ?? '#e8b65a');
  const synDef = synergyMap.get(def.tag);
  const synStacks = currentTagStacks(run, def.tag);

  tipEl.replaceChildren();
  tipEl.style.setProperty('--tip-border', border);

  const title = document.createElement('div');
  title.className = 'boon-tip-title';
  const nameSpan = document.createElement('span');
  nameSpan.textContent = def.name;
  title.append(nameSpan);
  if (def.cursed) {
    const badge = document.createElement('span');
    badge.className = 'boon-cursed-badge';
    badge.textContent = '诅咒契约';
    title.append(badge);
  }

  const meta = document.createElement('div');
  meta.className = 'boon-tip-meta';
  meta.textContent = `${RARITY_NAME[def.rarity] ?? def.rarity} · ${tagInfo.name} · Lv.${active.stacks} / ${def.maxStack}`;

  const desc = document.createElement('div');
  desc.className = 'boon-tip-desc';
  desc.textContent = def.desc;

  tipEl.append(title, meta, desc);

  if (def.statsHint) {
    const stats = document.createElement('div');
    stats.className = 'boon-tip-stats';
    stats.textContent = def.statsHint;
    tipEl.append(stats);
  }

  if (synDef) {
    tipEl.append(buildSynergyTipSection(tagInfo.name, synStacks, synDef.tier2Desc, synDef.tier4Desc));
  }

  positionTip(anchor);
}

function showSynergyTip(anchor: HTMLElement, key: string, syn: ActiveSynergy): void {
  tipAnchorKey = key;
  const tagInfo = BOON_TAG_INFO[syn.tag] ?? { name: syn.tag, glyph: '✦', color: '#e8b65a', bg: '' };
  const synDef = synergyMap.get(syn.tag);

  tipEl.replaceChildren();
  tipEl.style.setProperty('--tip-border', syn.tier >= 2 ? '#e8b65a' : tagInfo.color);

  const title = document.createElement('div');
  title.className = 'boon-tip-title';
  title.textContent = `${tagInfo.glyph} ${tagInfo.name}共鸣`;

  const meta = document.createElement('div');
  meta.className = 'boon-tip-meta';
  meta.textContent = syn.tier >= 2
    ? `当前 ${syn.stacks} 层 · 已激活 ${syn.tier} 件共鸣`
    : `当前 ${syn.stacks} 层 · 再获 ${Math.max(1, 2 - syn.stacks)} 层激活 2 件共鸣`;

  tipEl.append(title, meta);

  if (synDef) {
    tipEl.append(buildSynergyTipSection(tagInfo.name, syn.stacks, synDef.tier2Desc, synDef.tier4Desc));
  }

  positionTip(anchor);
}

function buildSynergyTipSection(tagName: string, stacks: number, tier2Desc: string, tier4Desc: string): HTMLElement {
  const sec = document.createElement('div');
  sec.className = 'boon-tip-syn';
  const head = document.createElement('div');
  head.className = 'boon-tip-syn-head';
  head.textContent = `${tagName}羁绊 (${stacks} 层)`;

  const t2 = document.createElement('div');
  t2.className = 'boon-tip-syn-tier' + (stacks >= 2 && stacks < 4 ? ' active' : '');
  t2.textContent = `[2件] ${tier2Desc}`;

  const t4 = document.createElement('div');
  t4.className = 'boon-tip-syn-tier' + (stacks >= 4 ? ' active' : '');
  t4.textContent = `[4件] ${tier4Desc}`;

  sec.append(head, t2, t4);
  return sec;
}

function positionTip(anchor: HTMLElement): void {
  tipEl.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const w = tipEl.offsetWidth;
  const h = tipEl.offsetHeight;
  let left = rect.right + 10;
  if (left + w > window.innerWidth - 8) {
    left = Math.max(8, Math.min(rect.left, window.innerWidth - w - 8));
  }
  let top = rect.top;
  if (top + h > window.innerHeight - 8) {
    top = Math.max(8, window.innerHeight - h - 8);
  }
  tipEl.style.left = `${left}px`;
  tipEl.style.top = `${top}px`;
}

function hideTip(): void {
  tipAnchorKey = '';
  tipEl?.classList.add('hidden');
}
