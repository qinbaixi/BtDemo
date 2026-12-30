// 传送门交互预览卡：靠近任意传送门（portal.r + 64px）时在技能栏上方浮现非阻塞信息卡，
// 副本门支持难度档位选择（普通 / 进阶 / 梦魇，按解锁进度加锁）与 [F] 踏入试炼确认；
// 野外/出口门支持 [F] 立即前往（同时保留原有踩上驻留自动传送）。

import '../styles/transition.css';

import { play } from '../audio/engine';
import { gameNow } from '../game/clock';
import { dungeonMap, TIER_INFO } from '../game/config';
import { hypot } from '../game/math';
import { hasBlockingModal, onMetaState, onSceneLoaded, posOf, state } from '../game/state';
import { sendEnterDungeon, sendInteractPortal } from '../game/sync';
import type { DungeonDef, PortalInfo } from '../net/types';
import { portalColorHex } from '../render/portals';

const PROXIMITY_PAD = 64;
const TRIGGER_COOLDOWN_MS = 650;
// 各难度魂晶倍率（与 config/roguelike.yaml tiers.shard_pct 对应：100% / 150% / 220%）
const TIER_SHARD_MULT = [1, 1.5, 2.2];

let initialized = false;
let card: HTMLElement;
let activePortal: PortalInfo | null = null;
let lastRenderKey = '';
let triggerLockUntil = 0;
let hideTimer = 0;
const selectedTiers = new Map<string, number>();

function isDungeonPortal(portal: PortalInfo): boolean {
  return portal.kind === 'dungeon' || portal.confirm || dungeonMap.has(portal.to);
}

function unlockedTierFor(sceneId: string): number {
  const rec = state.meta.records.get(sceneId);
  const raw = rec?.unlockedTier ?? 0;
  return Math.max(0, Math.min(TIER_INFO.length - 1, raw));
}

function selectedTierFor(sceneId: string): number {
  const maxUnlocked = unlockedTierFor(sceneId);
  const saved = selectedTiers.get(sceneId) ?? 0;
  const clamped = Math.max(0, Math.min(maxUnlocked, saved));
  selectedTiers.set(sceneId, clamped);
  return clamped;
}

function sceneBadgeText(portal: PortalInfo, dungeon: DungeonDef | undefined): string {
  if (dungeon || portal.kind === 'dungeon') return '单人肉鸽副本';
  if (portal.to === 'village') return '主城庇护所';
  if (portal.kind === 'exit') return '副本出口';
  return '野外区域';
}

function fallbackDesc(portal: PortalInfo): string {
  if (portal.to === 'village') return '返回晨曦村安全庇护所，可升级圣坛永久天赋、更换职业技能与分解多余装备。';
  if (portal.to === 'graveyard') return '荒野亡灵墓地，游荡着骷髅弓手与骑士，墓穴深处可进入「亡者地穴」试炼。';
  if (portal.kind === 'exit') return '离开当前副本区域，返回安全地带。';
  return '前往目标区域。按 F 立即出发，或在传送阵内驻留自动传送。';
}

function formatDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderCard(portal: PortalInfo): void {
  const dungeon = dungeonMap.get(portal.to);
  const record = state.meta.records.get(portal.to);
  const unlockedTier = unlockedTierFor(portal.to);
  const tier = selectedTierFor(portal.to);
  const accent = portalColorHex(portal);

  const key = [
    portal.id || portal.to,
    portal.to,
    portal.confirm ? '1' : '0',
    dungeon ? `${dungeon.recLevel}:${dungeon.rooms}:${dungeon.shardReward}` : '-',
    record ? `${record.clears}:${record.unlockedTier}:${Math.round(record.bestTime)}` : '-',
    tier,
  ].join('|');

  if (key === lastRenderKey && !card.classList.contains('hidden')) return;
  lastRenderKey = key;

  card.style.setProperty('--portal-accent', accent);
  const badge = sceneBadgeText(portal, dungeon);
  const title = escapeHtml(dungeon?.name || portal.toName);

  let bodyHtml = '';
  if (dungeon) {
    const mult = TIER_SHARD_MULT[tier] ?? 1;
    const rewardShards = Math.round(dungeon.shardReward * mult);
    const clears = record?.clears ?? 0;
    const best = record && record.bestTime > 0 ? ` · 最佳 ${formatDuration(record.bestTime)}` : '';
    const tierMeta = TIER_INFO[tier] ?? TIER_INFO[0];

    const tierButtons = TIER_INFO.map((t) => {
      const locked = t.tier > unlockedTier;
      const active = t.tier === tier;
      const cls = `pp-tier${active ? ' active' : ''}${locked ? ' locked' : ''}`;
      const tip = locked ? '通关上一难度解锁' : t.desc;
      return `<button type="button" class="${cls}" data-tier="${t.tier}" style="--tier-color:${t.color}" title="${escapeHtml(tip)}" aria-disabled="${locked ? 'true' : 'false'}">${locked ? '🔒 ' : ''}${escapeHtml(t.name)}</button>`;
    }).join('');

    bodyHtml = `
      <div class="pp-desc">${escapeHtml(dungeon.desc)}</div>
      <div class="pp-meta">
        <span class="pp-chip">推荐 Lv.${dungeon.recLevel}</span>
        <span class="pp-chip">${dungeon.rooms} 间房</span>
        <span class="pp-chip boss">☠ ${escapeHtml(dungeon.bossName)}</span>
        <span class="pp-chip gold">◆ ${rewardShards} 魂晶</span>
        <span class="pp-chip">已通关 ${clears} 次${escapeHtml(best)}</span>
      </div>
      <div class="pp-tiers-row">
        <span class="pp-tiers-label">试炼难度</span>
        <div class="pp-tiers">${tierButtons}</div>
      </div>
      <div class="pp-tier-note">${escapeHtml(tierMeta.desc)}</div>`;
  } else {
    bodyHtml = `<div class="pp-desc">${escapeHtml(fallbackDesc(portal))}</div>`;
  }

  const confirmDungeon = portal.confirm || isDungeonPortal(portal);
  const actionLabel = confirmDungeon ? '踏入试炼' : '立即前往';
  const footHint = dungeon
    ? (unlockedTier > 0 ? '[ / ] 切换难度 · 不会自动误入' : '需按 F 或点击确认进入')
    : '也可踩在阵中驻留自动传送';

  card.innerHTML = `
    <div class="pp-head">
      <span class="pp-title">${title}</span>
      <span class="pp-badge">${escapeHtml(badge)}</span>
    </div>
    ${bodyHtml}
    <div class="pp-foot">
      <span class="pp-hint">${escapeHtml(footHint)}</span>
      <button type="button" class="pp-action" data-action="enter">
        <span class="pp-action-key">F</span>
        <span>${actionLabel}</span>
      </button>
    </div>`;
}

function showCard(portal: PortalInfo): void {
  window.clearTimeout(hideTimer);
  renderCard(portal);
  if (card.classList.contains('hidden')) {
    card.classList.remove('hidden');
    void card.offsetWidth;
  }
  card.classList.add('is-open');
}

function hideCard(): void {
  if (!card || card.classList.contains('hidden')) return;
  card.classList.remove('is-open');
  window.clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => {
    if (!activePortal) card.classList.add('hidden');
  }, 180);
}

function triggerPortalEntry(portal: PortalInfo): void {
  const nowReal = performance.now();
  if (nowReal < triggerLockUntil) return;
  triggerLockUntil = nowReal + TRIGGER_COOLDOWN_MS;

  // 仅播轻脆按键反馈；portal.enter 音效与 portalChannel 聚能特效统一在服务端确认 Travel 时播放，避免重复或误播
  play('ui.toggle', { bus: 'ui' });

  if (portal.confirm || (portal.kind === 'dungeon' && dungeonMap.has(portal.to))) {
    const tier = selectedTierFor(portal.to);
    sendEnterDungeon(portal.to, tier);
  } else {
    sendInteractPortal(portal.to);
  }
}

function cycleTier(delta: number): boolean {
  if (!activePortal || !dungeonMap.has(activePortal.to)) return false;
  const maxUnlocked = unlockedTierFor(activePortal.to);
  if (maxUnlocked <= 0) {
    play('ui.deny', { bus: 'ui' });
    return true;
  }
  const cur = selectedTierFor(activePortal.to);
  const count = maxUnlocked + 1;
  const next = (cur + delta + count) % count;
  selectedTiers.set(activePortal.to, next);
  play('ui.toggle', { bus: 'ui' });
  renderCard(activePortal);
  return true;
}

export function initPortalPrompt(): void {
  if (initialized) return;
  initialized = true;

  const hud = document.getElementById('hud') ?? document.body;
  card = document.createElement('section');
  card.id = 'portal-prompt';
  card.className = 'portal-prompt hidden';
  card.setAttribute('aria-label', '传送门信息');
  card.addEventListener('pointerdown', (e) => e.stopPropagation());
  card.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const tierBtn = target.closest<HTMLButtonElement>('button[data-tier]');
    if (tierBtn && activePortal) {
      const wanted = Number(tierBtn.dataset.tier);
      const maxUnlocked = unlockedTierFor(activePortal.to);
      if (Number.isNaN(wanted) || wanted > maxUnlocked) {
        play('ui.deny', { bus: 'ui' });
        return;
      }
      if (selectedTierFor(activePortal.to) !== wanted) {
        selectedTiers.set(activePortal.to, wanted);
        play('ui.toggle', { bus: 'ui' });
        renderCard(activePortal);
      }
      return;
    }
    const actionBtn = target.closest<HTMLButtonElement>('button[data-action="enter"]');
    if (actionBtn && activePortal) {
      triggerPortalEntry(activePortal);
    }
  });

  hud.append(card);

  onMetaState(() => {
    lastRenderKey = '';
    if (activePortal) renderCard(activePortal);
  });
  onSceneLoaded(() => {
    activePortal = null;
    lastRenderKey = '';
    triggerLockUntil = 0;
    hideCard();
  });
}

export function updatePortalPrompt(_dt: number): void {
  if (!initialized) return;
  const portals = state.scene?.portals;
  const me = state.ents.get(state.myId);
  if (!portals?.length || !me || me.dead || state.self?.dead || hasBlockingModal()) {
    if (activePortal) {
      activePortal = null;
      hideCard();
    }
    return;
  }

  const mp = posOf(me, gameNow());
  let nearest: PortalInfo | null = null;
  let bestDist = Infinity;
  for (const portal of portals) {
    const dist = hypot(mp.x, mp.y, portal.x, portal.y);
    if (dist <= portal.r + PROXIMITY_PAD && dist < bestDist) {
      bestDist = dist;
      nearest = portal;
    }
  }

  if (!nearest) {
    if (activePortal) {
      activePortal = null;
      hideCard();
    }
    return;
  }

  activePortal = nearest;
  showCard(nearest);
}

export function handlePortalKey(code: string): boolean {
  if (!initialized || !activePortal || hasBlockingModal() || state.self?.dead) return false;
  if (code === 'KeyF') {
    triggerPortalEntry(activePortal);
    return true;
  }
  if (code === 'BracketLeft') return cycleTier(-1);
  if (code === 'BracketRight') return cycleTier(1);
  return false;
}
