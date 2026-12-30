// 副本（关卡）的界面：
//   - 副本顶部常驻进度与撤退栏（难度徽章、实时用时、房间进度点、持有钥匙、本局魂晶、撤退/返回主城按钮）
//   - 走进房间时屏幕中间打出房间名和“第 1 / 2 波”，打完打出“清除”（结算弹窗打开时自动抑制重复横幅）
//   - 打着的时候挂一条当前房间进度（房间名 · 第几波 · 还剩几只）
// 门的开关画在 render/gates.ts，门上的奖励图标画在叠加层（drawGateRewards）。
//
// 服务端每次进度变了发整份 LevelState，这里和上一份比，找出“开打了 / 下一波 / 清完了”这些变化来演出。

import '../styles/roguelike.css';
import { gateSlam, levelClear } from '../feel/director';
import { gameNow } from '../game/clock';
import { TIER_INFO } from '../game/config';
import {
  onLevelUpdate, onRunState, onRunSummary, onSceneLoaded, posOf, state,
} from '../game/state';
import type { LevelMsg, RoomInfo, RoomState } from '../net/types';
import { formatDuration, openRetreatConfirm } from './settlement';

// 一个副本的进度。rooms 按房间 id；gateAt 是每扇门最近一次开关的时间（演出时钟），给开关门动画用。
export interface ClientLevel {
  rooms: Map<string, RoomState>;
  open: Set<string>;
  keys: Set<string>;
  gateAt: Map<string, number>;
}

const BANNER_MS = 2600;   // 房间名横幅停留多久

let hudEl: HTMLElement;
let banner: HTMLElement;
let bannerTitle: HTMLElement;
let bannerSub: HTMLElement;
let bannerTimer = 0;
let progress: HTMLElement;

let runBar: HTMLElement;
let tierEl: HTMLElement;
let timerEl: HTMLElement;
let roomsEl: HTMLElement;
let keysEl: HTMLElement;
let shardsEl: HTMLElement;
let exitBtn: HTMLButtonElement;

let frozenDuration: number | null = null;
let lastTierKey = '';
let lastTimerText = '';
let lastRoomsKey = '';
let lastKeysKey = '';
let lastShardsText = '';
let lastVictory: boolean | null = null;

export function initLevel(): void {
  hudEl = document.getElementById('hud')!;
  banner = document.createElement('div');
  banner.className = 'level-banner hidden';
  banner.setAttribute('role', 'status');
  banner.innerHTML = '<div class="level-banner-title"></div><div class="level-banner-sub"></div>';
  bannerTitle = banner.querySelector('.level-banner-title')!;
  bannerSub = banner.querySelector('.level-banner-sub')!;

  progress = document.createElement('div');
  progress.className = 'level-progress hidden';

  runBar = document.createElement('div');
  runBar.id = 'dungeon-bar';
  runBar.className = 'dungeon-bar hidden';
  runBar.setAttribute('aria-label', '副本进度');
  runBar.innerHTML = `
    <span class="dungeon-tier"></span>
    <span class="dungeon-timer">00:00</span>
    <span class="dungeon-sep"></span>
    <div class="dungeon-rooms"></div>
    <span class="dungeon-sep"></span>
    <span class="dungeon-stat keys" title="持有钥匙"></span>
    <span class="dungeon-stat shards" title="本局已积累魂晶"></span>
    <button type="button" class="dungeon-exit-btn"></button>`;

  tierEl = runBar.querySelector('.dungeon-tier')!;
  timerEl = runBar.querySelector('.dungeon-timer')!;
  roomsEl = runBar.querySelector('.dungeon-rooms')!;
  keysEl = runBar.querySelector('.dungeon-stat.keys')!;
  shardsEl = runBar.querySelector('.dungeon-stat.shards')!;
  exitBtn = runBar.querySelector<HTMLButtonElement>('.dungeon-exit-btn')!;

  runBar.addEventListener('pointerdown', (e) => e.stopPropagation());
  exitBtn.addEventListener('click', () => openRetreatConfirm());

  hudEl.append(runBar, banner, progress);

  onSceneLoaded(() => {
    syncDungeonMode();
    renderDungeonBar(gameNow());
  });
  onLevelUpdate(() => renderDungeonBar(gameNow()));
  onRunState(() => renderDungeonBar(gameNow()));
  onRunSummary((summary) => {
    if (summary) {
      hideBanner();
      if (summary.victory && state.scene?.dungeon) frozenDuration = summary.duration;
    }
    renderDungeonBar(gameNow());
  });
}

// resetLevel 在 welcome 时调用：换了场景，进度等服务端重新发。
export function resetLevel(): void {
  state.level = null;
  frozenDuration = null;
  lastTierKey = '';
  lastTimerText = '';
  lastRoomsKey = '';
  lastKeysKey = '';
  lastShardsText = '';
  lastVictory = null;
  progress?.classList.add('hidden');
  hideBanner();
  syncDungeonMode();
  if (runBar) renderDungeonBar(gameNow());
}

// onLevel 收下服务端的整份进度，和上一份比较后放演出。第一份（刚进副本、重连）只记下，不演出。
export function onLevel(m: LevelMsg): void {
  const now = gameNow();
  const prev = state.level;
  const next: ClientLevel = {
    rooms: new Map(m.rooms.map((room) => [room.id, room])),
    open: new Set(m.open),
    keys: new Set(m.keys),
    gateAt: new Map(prev?.gateAt ?? []),
  };
  for (const gate of state.scene?.gates ?? []) {
    const wasOpen = prev ? prev.open.has(gate.id) : next.open.has(gate.id);
    if (wasOpen !== next.open.has(gate.id)) {
      next.gateAt.set(gate.id, now);
      if (!next.open.has(gate.id)) gateSlam(gate.x + gate.w / 2, gate.y + gate.h / 2, now);
    }
  }
  state.level = next;
  if (!prev) return;
  for (const room of m.rooms) {
    const before = prev.rooms.get(room.id);
    const info = roomInfo(room.id);
    if (!before || !info) continue;
    if (before.phase === 'idle' && room.phase === 'fight') {
      showBanner(info.title, waveText(room.wave, info.waves));
    } else if (room.phase === 'fight' && room.wave > before.wave) {
      showBanner('', waveText(room.wave, info.waves));
    } else if (before.phase === 'fight' && room.phase === 'clear') {
      if (!info.boss) showBanner('清除', info.key ? `获得「${info.key}」` : rewardText(info.reward));
      levelClear(now);
    } else if (before.phase === 'idle' && room.phase === 'clear') {
      showBanner(info.title, '安全');
    } else if (before.phase === 'fight' && room.phase === 'idle') {
      showBanner('', '败退……房间已重置');
    }
  }
}

// renderLevelHud 每帧更新副本顶部栏和打着的房间的进度条（没在打就藏起来）。
export function renderLevelHud(): void {
  const now = gameNow();
  syncDungeonMode();
  renderDungeonBar(now);

  const level = state.level;
  const fighting = level ? [...level.rooms.values()].find((room) => room.phase === 'fight') : undefined;
  const info = fighting && roomInfo(fighting.id);
  if (!fighting || !info) {
    progress.classList.add('hidden');
    return;
  }
  let left = 0;
  let unlit = 0;    // 灵火回廊：还没点着的灵火盆
  for (const e of state.ents.values()) {
    if (e.dead || (e.kind !== 'monster' && e.model !== 'brazier')) continue;
    const p = posOf(e, now);
    if (p.x < info.x || p.x > info.x + info.w || p.y < info.y || p.y > info.y + info.h) continue;
    if (e.model === 'brazier') unlit++;
    else left++;
  }
  const count = unlit > 0 ? `还有 ${unlit} 个灵火盆没点亮` : `还剩 ${left} 只`;
  const text = `${info.title} · ${waveText(fighting.wave, info.waves)} · ${count}`;
  if (progress.textContent !== text) progress.textContent = text;
  progress.classList.remove('hidden');
}

function syncDungeonMode(): void {
  if (!hudEl) return;
  const inDungeon = !!state.scene?.dungeon;
  hudEl.classList.toggle('in-dungeon', inDungeon);
  runBar?.classList.toggle('hidden', !inDungeon);
}

function renderDungeonBar(now: number): void {
  if (!runBar || !state.scene?.dungeon) return;

  const level = state.level;
  const tierIdx = level?.tier ?? state.scene.tier ?? 0;
  const tier = TIER_INFO[tierIdx] ?? TIER_INFO[0];
  const tierKey = `${tier.tier}:${tier.name}`;
  if (tierKey !== lastTierKey) {
    lastTierKey = tierKey;
    tierEl.textContent = tier.name;
    tierEl.style.setProperty('--tier-color', tier.color);
    tierEl.title = tier.desc;
  }

  // 实时用时（通关后定格）
  const victory = level?.runPhase === 'victory';
  const startedAt = level?.startedAt ?? 0;
  if (victory && frozenDuration === null) {
    frozenDuration = state.summary?.victory
      ? state.summary.duration
      : startedAt > 0 ? Math.max(0, (now - startedAt) / 1000) : 0;
  }
  const elapsedSec = frozenDuration !== null
    ? frozenDuration
    : startedAt > 0 ? Math.max(0, (now - startedAt) / 1000) : 0;
  const timerText = formatDuration(elapsedSec);
  if (timerText !== lastTimerText) {
    lastTimerText = timerText;
    timerEl.textContent = timerText;
  }

  // 房间进度点（r0..r7 + 已发现的秘密房）
  const currentRoomId = findCurrentRoomId(now);
  const ordered = orderedStepperRooms(currentRoomId);
  const roomsKey = ordered.map((r) => {
    const phase = level?.rooms.get(r.id)?.phase ?? 'idle';
    const cur = r.id === currentRoomId ? '1' : '0';
    return `${r.id}:${phase}:${cur}:${r.boss ? 1 : 0}`;
  }).join('|');
  if (roomsKey !== lastRoomsKey) {
    lastRoomsKey = roomsKey;
    roomsEl.replaceChildren(...ordered.map((r) => {
      const phase = level?.rooms.get(r.id)?.phase ?? 'idle';
      const isCurrent = r.id === currentRoomId || phase === 'fight';
      const isSecret = !/^r\d+/i.test(r.id);
      const dot = document.createElement('span');
      dot.className = 'dungeon-room-dot'
        + (phase === 'clear' ? ' clear' : '')
        + (phase === 'skipped' ? ' skipped' : '')
        + (isCurrent ? ' current' : '')
        + (r.boss ? ' boss' : '')
        + (isSecret ? ' secret' : '');
      if (r.boss) dot.textContent = '☠';
      const statusText = phase === 'clear' ? '已清除'
        : phase === 'fight' ? '战斗中'
        : phase === 'skipped' ? '岔路已跳过'
        : isCurrent ? '当前位置' : '未探索';
      dot.title = `${r.title || r.id}${r.boss ? ' (首领)' : ''} · ${statusText}`;
      return dot;
    }));
  }

  // 钥匙数
  const keys = level ? [...level.keys] : [];
  const keysKey = `${keys.length}:${keys.join(',')}`;
  if (keysKey !== lastKeysKey) {
    lastKeysKey = keysKey;
    keysEl.textContent = `🔑 ${keys.length}`;
    keysEl.classList.toggle('has-keys', keys.length > 0);
    keysEl.title = keys.length > 0 ? `持有钥匙：${keys.join('、')}` : '当前未持有钥匙';
  }

  // 本局魂晶
  const shards = state.run?.runShards ?? 0;
  const shardsText = `◆ +${shards}`;
  if (shardsText !== lastShardsText) {
    lastShardsText = shardsText;
    shardsEl.textContent = shardsText;
  }

  // 撤退 / 返回主城按钮
  if (victory !== lastVictory) {
    lastVictory = victory;
    exitBtn.classList.toggle('victory', victory);
    exitBtn.textContent = victory ? '返回主城 [H]' : '撤退回城 [H]';
    exitBtn.title = victory ? '副本已通关，点击返回晨曦村（快捷键 H）' : '撤退并返回晨曦村（快捷键 H）';
  }
}

function findCurrentRoomId(now: number): string {
  const rooms = state.scene?.rooms;
  if (!rooms || rooms.length === 0) return '';
  const me = state.ents.get(state.myId);
  if (me) {
    const p = posOf(me, now);
    for (const r of rooms) {
      if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return r.id;
    }
  }
  const fighting = state.level ? [...state.level.rooms.values()].find((r) => r.phase === 'fight') : undefined;
  return fighting?.id ?? '';
}

function orderedStepperRooms(currentRoomId: string): RoomInfo[] {
  const rooms = state.scene?.rooms ?? [];
  const main: RoomInfo[] = [];
  const extras: RoomInfo[] = [];
  for (const r of rooms) {
    if (/^r\d+/i.test(r.id)) {
      main.push(r);
    } else {
      const phase = state.level?.rooms.get(r.id)?.phase;
      if (phase === 'clear' || phase === 'fight' || r.id === currentRoomId) extras.push(r);
    }
  }
  main.sort((a, b) => {
    const ma = /^r(\d+)([a-z]?)$/i.exec(a.id);
    const mb = /^r(\d+)([a-z]?)$/i.exec(b.id);
    if (!ma || !mb) return a.id.localeCompare(b.id);
    const diff = Number(ma[1]) - Number(mb[1]);
    return diff !== 0 ? diff : ma[2].localeCompare(mb[2]);
  });
  return [...main, ...extras];
}

// darkRoomAt 报告 (x, y) 在不在一间暗房里。
export function darkRoomAt(x: number, y: number): boolean {
  return !!state.scene?.rooms.some((room) => room.dark && x >= room.x && x <= room.x + room.w && y >= room.y && y <= room.y + room.h);
}

function roomInfo(id: string): RoomInfo | undefined {
  return state.scene?.rooms.find((room) => room.id === id);
}

function waveText(wave: number, waves: number): string {
  return `第 ${wave} / ${waves} 波`;
}

// REWARD_NAMES 是房间奖励的说法（门上的图标见 render/gates.ts 的 REWARD_LOOKS）
export const REWARD_NAMES: Record<string, string> = { heal: '回满生命', gear: '一件装备', boon: '关内祝福' };

function rewardText(reward: string): string {
  return reward ? `奖励：${REWARD_NAMES[reward] ?? reward}` : '前路已开';
}

function hideBanner(): void {
  window.clearTimeout(bannerTimer);
  banner?.classList.add('hidden', 'out');
}

function showBanner(title: string, sub: string): void {
  if (state.summaryOpen) return;
  bannerTitle.textContent = title;
  bannerTitle.classList.toggle('hidden', !title);
  bannerSub.textContent = sub;
  banner.classList.remove('hidden', 'out');
  // 重新播入场动画
  banner.style.animation = 'none';
  void banner.offsetWidth;
  banner.style.animation = '';
  window.clearTimeout(bannerTimer);
  bannerTimer = window.setTimeout(() => {
    banner.classList.add('out');
    bannerTimer = window.setTimeout(() => banner.classList.add('hidden'), 500);
  }, BANNER_MS);
}

