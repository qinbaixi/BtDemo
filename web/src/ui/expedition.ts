// 远征公告板 & 右上角主城枢纽栏：C 键或右上角「远征」打开，Esc / C 关闭。
// - 公告板展示全部肉鸽副本（推荐等级、房间数、首领、魂晶奖励、外观解锁、个人战绩、难度档位选择），
//   在非副本场景支持「直接出发」与「地图指引」（为当前场景对应传送门设置路标，配合边缘箭头导航）。
// - 右上角常驻魂晶计数器（点击打开圣坛）；位于晨曦村时显示「远征 [C]」「圣坛 [T]」和「职业技能」（canPick 时）。

import '../styles/hub.css';
import { play } from '../audio/engine';
import { dungeons, SKILL_KEYS, TIER_INFO } from '../game/config';
import {
  onMetaState, onSceneLoaded, onSelfUpdate, onWaypointChange, setWaypoint, state,
} from '../game/state';
import { sendEnterDungeon } from '../game/sync';
import type { DungeonDef, PortalInfo, SkinInfo } from '../net/types';
import { closeBag } from './bag';
import { showToast } from './hud';
import { closeLines } from './lines';
import { openPicker } from './picker';
import {
  closeSanctuary, hasAffordableTalent, openSanctuary, registerSanctuaryOpenHook, toggleSanctuary,
} from './sanctuary';
import { closeSettingsPanel } from './settings';

// 每个副本卡片的强调色（与传送门色系一致）
const DUNGEON_ACCENT: Record<string, string> = {
  wolf_trail: '#58d68d',
  crypt: '#56d8e8',
};

// 难度档位魂晶倍率（与 config/roguelike.yaml tiers.shard_mult 一致）
const TIER_SHARD_MULT: Record<number, number> = {
  0: 1.0,
  1: 1.5,
  2: 2.2,
};

// 跨场景中转路径：在晨曦村查亡者地穴时指引东侧亡者墓园传送门；在亡者墓园查黑松林道时指引晨曦村传送门
const INTERMEDIATE_PORTAL: Record<string, Record<string, string>> = {
  village: { crypt: 'graveyard' },
  graveyard: { wolf_trail: 'village' },
};

let modalRoot: HTMLElement | null = null;
let clearsEl: HTMLElement | null = null;
let modalShardsEl: HTMLElement | null = null;
let noticeEl: HTMLElement | null = null;
let gridEl: HTMLElement | null = null;

// 右上角枢纽栏元素
let hubBar: HTMLElement | null = null;
let shardBtn: HTMLButtonElement | null = null;
let shardNumEl: HTMLElement | null = null;
let townActionsEl: HTMLElement | null = null;
let sanctuaryDotEl: HTMLElement | null = null;
let classBtn: HTMLButtonElement | null = null;

const selectedTiers = new Map<string, number>();
let lastShards = 0;
let shardPulseTimer = 0;

// initExpeditionUI 挂载远征公告板与右上角枢纽/魂晶栏，并订阅状态总线。
export function initExpeditionUI(): void {
  if (modalRoot) return;
  const hud = document.getElementById('hud');
  if (!hud) return;

  registerSanctuaryOpenHook(() => closeExpedition());

  mountHubBar(hud);
  mountModal(hud);

  onMetaState(() => {
    const nextShards = state.meta.shards;
    const gained = nextShards > lastShards;
    lastShards = nextShards;
    renderHubBar(gained);
    if (state.expeditionOpen) renderModal();
  });

  onSceneLoaded(() => {
    renderHubBar(false);
    if (state.expeditionOpen) renderModal();
  });

  onSelfUpdate(() => {
    renderHubBar(false);
    if (state.expeditionOpen) renderModal();
  });

  onWaypointChange(() => {
    if (state.expeditionOpen) renderModal();
  });

  renderHubBar(false);
}

function mountHubBar(hud: HTMLElement): void {
  hubBar = document.createElement('div');
  hubBar.id = 'hub-bar';
  hubBar.className = 'hub-bar';
  hubBar.innerHTML = `
    <button type="button" class="hub-btn hub-shards" title="魂晶余额 · 点击打开庇护圣坛（T 键）">
      <span class="hub-gem">◆</span>
      <span class="hub-shards-num">0</span>
      <span class="hub-shards-unit">魂晶</span>
    </button>
    <div class="hub-town-actions hidden">
      <button type="button" class="hub-btn hub-exp-btn" title="远征公告板（C 键）">
        <span class="hub-action-glyph">⚔</span>
        <span class="hub-action-label">远征</span>
        <span class="hub-keycap">C</span>
      </button>
      <button type="button" class="hub-btn hub-sanc-btn" title="庇护圣坛（T 键）">
        <span class="hub-dot hidden" aria-hidden="true"></span>
        <span class="hub-action-glyph">✦</span>
        <span class="hub-action-label">圣坛</span>
        <span class="hub-keycap">T</span>
      </button>
      <button type="button" class="hub-btn hub-class-btn hidden" title="在主城随时切换职业、技能与外观">
        <span class="hub-action-glyph">◈</span>
        <span class="hub-action-label">职业技能</span>
      </button>
    </div>`;

  shardBtn = hubBar.querySelector('.hub-shards');
  shardNumEl = hubBar.querySelector('.hub-shards-num');
  townActionsEl = hubBar.querySelector('.hub-town-actions');
  sanctuaryDotEl = hubBar.querySelector('.hub-dot');
  classBtn = hubBar.querySelector('.hub-class-btn');

  hubBar.addEventListener('pointerdown', (event) => event.stopPropagation());
  shardBtn?.addEventListener('click', () => toggleSanctuary());
  hubBar.querySelector('.hub-exp-btn')?.addEventListener('click', () => toggleExpedition());
  hubBar.querySelector('.hub-sanc-btn')?.addEventListener('click', () => toggleSanctuary());
  classBtn?.addEventListener('click', () => {
    if (!state.self?.canPick) {
      showToast('当前无法更换职业或技能（战斗脱战后可在主城更换）');
      play('ui.deny', { bus: 'ui' });
      return;
    }
    closeExpedition();
    closeSanctuary();
    closeBag();
    closeLines();
    closeSettingsPanel();
    play('ui.toggle', { bus: 'ui' });
    openPicker('join');
  });

  hud.append(hubBar);
}

function mountModal(hud: HTMLElement): void {
  modalRoot = document.createElement('div');
  modalRoot.id = 'expedition-modal';
  modalRoot.className = 'hub-modal expedition-modal hidden';
  modalRoot.setAttribute('role', 'dialog');
  modalRoot.setAttribute('aria-modal', 'true');
  modalRoot.setAttribute('aria-label', '远征公告板');
  modalRoot.innerHTML = `
    <div class="hub-panel expedition-panel">
      <div class="hub-head">
        <div class="hub-head-left">
          <h2 class="hub-title">⚔ 远征公告板</h2>
        </div>
        <div class="hub-head-right">
          <span class="hub-stat-pill">累计通关 <b class="exp-clears">0</b> 次</span>
          <button type="button" class="hub-stat-pill clickable exp-shards-jump" title="前往庇护圣坛强化天赋（T 键）">
            <span class="hub-gem">◆</span>
            <b class="exp-shards">0</b>
            <span>魂晶</span>
          </button>
          <button type="button" class="bag-close exp-close" title="关闭（C / Esc）">×</button>
        </div>
      </div>
      <div class="hub-notice exp-notice hidden"></div>
      <div class="expedition-grid"></div>
      <div class="hub-foot">
        <span>通关当前最高难度自动解锁下一档位 · 难度越高魂晶与稀有祝福掉率越高</span>
        <span>C / Esc 关闭</span>
      </div>
    </div>`;

  clearsEl = modalRoot.querySelector('.exp-clears');
  modalShardsEl = modalRoot.querySelector('.exp-shards');
  noticeEl = modalRoot.querySelector('.exp-notice');
  gridEl = modalRoot.querySelector('.expedition-grid');

  modalRoot.querySelector('.exp-close')?.addEventListener('click', () => closeExpedition());
  modalRoot.querySelector('.exp-shards-jump')?.addEventListener('click', () => {
    closeExpedition();
    openSanctuary();
  });
  modalRoot.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    if (event.target === modalRoot) closeExpedition();
  });

  hud.append(modalRoot);
}

export function openExpedition(): void {
  if (!modalRoot || state.boonOpen || state.summaryOpen || state.pickerOpen) return;
  closeBag();
  closeLines();
  closeSettingsPanel();
  closeSanctuary();
  state.expeditionOpen = true;
  modalRoot.classList.remove('hidden');
  play('ui.toggle', { bus: 'ui' });
  renderModal();
}

export function closeExpedition(): void {
  if (!modalRoot || !state.expeditionOpen) return;
  state.expeditionOpen = false;
  modalRoot.classList.add('hidden');
}

export function toggleExpedition(): void {
  if (state.expeditionOpen) closeExpedition();
  else openExpedition();
}

// handleExpeditionKey 处理远征板打开时的键盘事件；返回 true 表示已消费。
export function handleExpeditionKey(code: string): boolean {
  if (!state.expeditionOpen) return false;
  if (code === 'Escape' || code === 'KeyC') {
    closeExpedition();
    return true;
  }
  if (SKILL_KEYS.includes(code) || /^(?:Digit|Numpad)[1-9]$/.test(code) || code === 'Space') {
    return true;
  }
  return false;
}

function renderHubBar(gainedShards: boolean): void {
  if (!shardNumEl || !townActionsEl || !sanctuaryDotEl || !classBtn) return;

  shardNumEl.textContent = String(state.meta.shards);
  if (gainedShards && shardBtn) {
    shardBtn.classList.remove('pulse');
    void shardBtn.offsetWidth;
    shardBtn.classList.add('pulse');
    window.clearTimeout(shardPulseTimer);
    shardPulseTimer = window.setTimeout(() => shardBtn?.classList.remove('pulse'), 600);
  }

  const inTown = !!state.scene?.town;
  townActionsEl.classList.toggle('hidden', !inTown);
  sanctuaryDotEl.classList.toggle('hidden', !(inTown && hasAffordableTalent()));
  classBtn.classList.toggle('hidden', !(inTown && state.self?.canPick && state.skillPool.length > 0));
}

function renderModal(): void {
  if (!clearsEl || !modalShardsEl || !noticeEl || !gridEl) return;

  let totalClears = 0;
  for (const rec of state.meta.records.values()) totalClears += rec.clears;
  clearsEl.textContent = String(totalClears);
  modalShardsEl.textContent = String(state.meta.shards);

  const inDungeon = !!state.scene?.dungeon;
  noticeEl.classList.toggle('hidden', !inDungeon);
  if (inDungeon) {
    noticeEl.className = 'hub-notice exp-notice warn';
    noticeEl.textContent = '当前正处于副本试炼中，仅可查阅战绩；如需重选关卡请先撤退返回晨曦村。';
  }

  if (!dungeons.length) {
    gridEl.innerHTML = '<div class="hub-empty">远征名录尚未同步，请等待连接完成…</div>';
    return;
  }

  const cards = dungeons.map((d) => buildDungeonCard(d, inDungeon));
  gridEl.replaceChildren(...cards);
}

function buildDungeonCard(d: DungeonDef, inDungeon: boolean): HTMLElement {
  const rec = state.meta.records.get(d.id);
  const unlockedTier = rec?.unlockedTier ?? 0;
  const savedTier = selectedTiers.get(d.id) ?? 0;
  const selectedTier = Math.min(Math.max(0, savedTier), unlockedTier);
  selectedTiers.set(d.id, selectedTier);

  const card = document.createElement('article');
  card.className = 'dungeon-card';
  card.style.setProperty('--dungeon-accent', DUNGEON_ACCENT[d.id] ?? '#e8b65a');

  // 头部：副本名 + 推荐等级 + 通关徽章
  const head = document.createElement('div');
  head.className = 'dungeon-head';
  const titleWrap = document.createElement('div');
  titleWrap.className = 'dungeon-title-wrap';
  const nameEl = document.createElement('span');
  nameEl.className = 'dungeon-name';
  nameEl.textContent = d.name;
  const lvEl = document.createElement('span');
  lvEl.className = 'dungeon-lv';
  lvEl.textContent = `Lv.${d.recLevel}`;
  titleWrap.append(nameEl, lvEl);

  const statusEl = document.createElement('span');
  const cleared = (rec?.clears ?? 0) > 0;
  statusEl.className = 'dungeon-status' + (cleared ? ' cleared' : '');
  statusEl.textContent = cleared ? `已通关 ${rec!.clears} 次` : '待探索';
  head.append(titleWrap, statusEl);

  const descEl = document.createElement('div');
  descEl.className = 'dungeon-desc';
  descEl.textContent = d.desc;

  // 副本静态概览：房间数 / 首领 / 当前难度预计魂晶
  const scaledReward = Math.round(d.shardReward * (TIER_SHARD_MULT[selectedTier] ?? 1));
  const metaRow = document.createElement('div');
  metaRow.className = 'dungeon-meta';
  metaRow.append(
    metaCell('试炼房间', `${d.rooms} 间`),
    metaCell('镇守首领', d.bossName || '未知'),
    metaCell('通关魂晶', `◆ ${scaledReward}`, true),
  );

  card.append(head, descEl, metaRow);

  // 可解锁外观芯片（对照 state.unlockedSkins 与 state.classes）
  if (d.skins.length > 0) {
    const skinsRow = document.createElement('div');
    skinsRow.className = 'dungeon-skins';
    const label = document.createElement('span');
    label.className = 'dungeon-skins-label';
    label.textContent = '外观奖励';
    skinsRow.append(label);
    for (const skinId of d.skins) {
      const info = findSkinInfo(skinId);
      const unlocked = state.unlockedSkins.has(skinId);
      const chip = document.createElement('span');
      chip.className = 'dungeon-skin-chip' + (unlocked ? ' unlocked' : '');
      chip.title = info?.desc || info?.name || skinId;
      const swatch = document.createElement('span');
      swatch.className = 'dungeon-skin-swatch';
      swatch.style.setProperty('--swatch', info?.color || '#e8b65a');
      const name = document.createElement('span');
      name.textContent = info?.name || skinId;
      const st = document.createElement('span');
      st.className = 'dungeon-skin-state';
      st.textContent = unlocked ? '✓ 已解锁' : '首通解锁';
      chip.append(swatch, name, st);
      skinsRow.append(chip);
    }
    card.append(skinsRow);
  }

  // 个人战绩（Chronicle）
  const chronicle = document.createElement('div');
  chronicle.className = 'dungeon-chronicle';
  chronicle.append(
    chronicleCell('通关次数', String(rec?.clears ?? 0), !cleared),
    chronicleCell('最佳用时', rec && rec.bestTime > 0 ? formatDuration(rec.bestTime) : '--:--', !(rec && rec.bestTime > 0)),
    chronicleCell('最高击杀', String(rec?.bestKills ?? 0), !(rec && rec.bestKills > 0)),
    chronicleCell('最高难度', cleared ? tierName(rec!.bestTier) : '未通关', !cleared),
  );
  card.append(chronicle);

  // 难度档位选择器
  const tierBox = document.createElement('div');
  tierBox.className = 'tier-box';
  const tierRow = document.createElement('div');
  tierRow.className = 'tier-row';
  for (const tierMeta of TIER_INFO) {
    const unlocked = tierMeta.tier <= unlockedTier;
    const active = tierMeta.tier === selectedTier;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tier-btn' + (active ? ' active' : '') + (!unlocked ? ' locked' : '');
    btn.style.setProperty('--tier-color', tierMeta.color);
    btn.disabled = !unlocked;
    btn.textContent = unlocked ? tierMeta.name : `🔒 ${tierMeta.name}`;
    btn.title = unlocked
      ? tierMeta.desc
      : `通关「${tierName(tierMeta.tier - 1)}」难度后解锁`;
    if (unlocked) {
      btn.addEventListener('click', () => {
        if (selectedTiers.get(d.id) === tierMeta.tier) return;
        selectedTiers.set(d.id, tierMeta.tier);
        play('ui.toggle', { bus: 'ui' });
        renderModal();
      });
    }
    tierRow.append(btn);
  }
  const activeTierMeta = TIER_INFO.find((t) => t.tier === selectedTier) ?? TIER_INFO[0];
  const tierDesc = document.createElement('div');
  tierDesc.className = 'tier-desc';
  tierDesc.textContent = activeTierMeta?.desc ?? '';
  tierBox.append(tierRow, tierDesc);
  card.append(tierBox);

  // 底部行动按钮（非副本场景提供「直接出发」与「地图指引」）
  const actions = document.createElement('div');
  actions.className = 'dungeon-actions';
  if (inDungeon) {
    const ro = document.createElement('div');
    ro.className = 'dungeon-readonly';
    ro.textContent = '试炼进行中 · 请先返回主城再发起新远征';
    actions.append(ro);
  } else {
    const launchBtn = document.createElement('button');
    launchBtn.type = 'button';
    launchBtn.className = 'hub-btn-primary';
    launchBtn.textContent = '⚔ 直接出发';
    const isDead = !!state.self?.dead;
    launchBtn.disabled = isDead;
    launchBtn.title = isDead ? '阵亡期间无法出发' : `以「${activeTierMeta?.name ?? '普通'}」难度直接进入${d.name}`;
    launchBtn.addEventListener('click', () => {
      if (state.self?.dead) return;
      play('ui.toggle', { bus: 'ui' });
      closeExpedition();
      sendEnterDungeon(d.id, selectedTier);
    });
    actions.append(launchBtn);

    const guide = findGuidePortal(d);
    if (guide) {
      const activeGuide = !!state.waypoint
        && Math.abs(state.waypoint.x - guide.portal.x) < 1
        && Math.abs(state.waypoint.y - guide.portal.y) < 1;
      const guideBtn = document.createElement('button');
      guideBtn.type = 'button';
      guideBtn.className = 'hub-btn-secondary' + (activeGuide ? ' guided' : '');
      guideBtn.textContent = activeGuide ? '◈ 指引中' : '◈ 地图指引';
      guideBtn.title = `在画面边缘标出通往「${guide.label}」的路线箭头`;
      guideBtn.addEventListener('click', () => {
        play('ui.toggle', { bus: 'ui' });
        setWaypoint({ x: guide.portal.x, y: guide.portal.y, label: guide.label });
        closeExpedition();
        showToast(`已标记指引：${guide.label}`);
      });
      actions.append(guideBtn);
    }
  }
  card.append(actions);

  return card;
}

function metaCell(label: string, value: string, gold = false): HTMLElement {
  const cell = document.createElement('div');
  cell.className = 'dungeon-meta-item';
  const l = document.createElement('span');
  l.className = 'dungeon-meta-label';
  l.textContent = label;
  const v = document.createElement('span');
  v.className = 'dungeon-meta-val' + (gold ? ' gold' : '');
  v.textContent = value;
  cell.append(l, v);
  return cell;
}

function chronicleCell(label: string, value: string, muted = false): HTMLElement {
  const cell = document.createElement('div');
  cell.className = 'chronicle-cell';
  const l = document.createElement('span');
  l.className = 'chronicle-label';
  l.textContent = label;
  const v = document.createElement('span');
  v.className = 'chronicle-val' + (muted ? ' muted' : '');
  v.textContent = value;
  cell.append(l, v);
  return cell;
}

// findGuidePortal 查找当前场景中直达或通往目标副本的传送门（例如晨曦村的 to_wolf_trail 或经 to_graveyard 去地穴）。
function findGuidePortal(d: DungeonDef): { portal: PortalInfo; label: string } | null {
  const scene = state.scene;
  if (!scene || !scene.portals.length) return null;

  const direct = scene.portals.find((p) => p.to === d.id);
  if (direct) return { portal: direct, label: `${d.name}入口` };

  const via = INTERMEDIATE_PORTAL[scene.id]?.[d.id];
  if (via) {
    const hop = scene.portals.find((p) => p.to === via);
    if (hop) return { portal: hop, label: `${hop.toName} → ${d.name}` };
  }
  return null;
}

function findSkinInfo(skinId: string): SkinInfo | undefined {
  for (const cls of state.classes) {
    const found = cls.skins.find((s) => s.id === skinId);
    if (found) return found;
  }
  return undefined;
}

function tierName(tier: number): string {
  return TIER_INFO.find((t) => t.tier === tier)?.name ?? '普通';
}

function formatDuration(sec: number): string {
  const total = Math.max(0, Math.round(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
