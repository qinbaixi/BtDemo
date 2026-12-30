// 场景平滑转场幕布与区域标题横幅：
//   Phase 1（合幕 ~280ms）：暗漆虹膜幕布伴随仿古金纹章收拢，播 portal.enter 并轻压音乐/环境声
//   Phase 2（保持 >=420ms）：始终保持到 onSceneReady 触发（Welcome + .tmj 地图与地表建完），彻底消除黑底闪烁
//   Phase 3（揭幕 ~420ms）：平滑散开、触发镜头入场缓动缩放、播 portal.arrive、淡入音乐环境声并滑出区域标题横幅

import '../styles/transition.css';

import { setAmbienceTransitionDuck } from '../audio/ambience';
import { play } from '../audio/engine';
import { setMusicTransitionDuck } from '../audio/music';
import { gameNow } from '../game/clock';
import { boonMap, RARITY_COLOR, TIER_INFO } from '../game/config';
import { hypot } from '../game/math';
import { onBoonPicked, onSceneReady, onTravelStart, posOf, state, type SceneReadyEvent } from '../game/state';
import { useCustomTransition } from '../game/sync';
import type { SceneInfo, TravelMsg, TravelReason } from '../net/types';
import { triggerArrivalZoom } from '../render/camera';
import { portalColorHex } from '../render/portals';

const CLOSE_MS = 280;
const MIN_HOLD_MS = 420;
const OPEN_MS = 420;
const REDUCED_MS = 100;
const BANNER_HOLD_MS = 2600;
const BANNER_OUT_MS = 520;
const FAILSAFE_MS = 9000;

const REASON_LABELS: Record<string, string> = {
  enter_dungeon: '踏入试炼',
  return_town: '返回庇护所',
  retry: '重启试炼',
  portal: '穿越裂隙',
  switch_line: '切换分线',
};

const SCENE_FALLBACK_SUB: Record<string, string> = {
  village: '庇护所',
  graveyard: '荒野墓地',
  wolf_trail: '单人肉鸽试炼',
  crypt: '单人肉鸽试炼',
};

const THEME_COLOR: Record<string, string> = {
  village: '#f0c45e',
  graveyard: '#a86ef5',
  wolf_trail: '#58d68d',
  crypt: '#56d8e8',
};

type Phase = 'idle' | 'closing' | 'holding' | 'opening';

let initialized = false;
let curtain: HTMLElement;
let reasonEl: HTMLElement;
let titleEl: HTMLElement;
let subEl: HTMLElement;

let banner: HTMLElement;
let bannerTitleEl: HTMLElement;
let bannerSubEl: HTMLElement;

let phase: Phase = 'idle';
let seq = 0;
let holdMinAt = 0;
let closeTimer = 0;
let openTimer = 0;
let doneTimer = 0;
let failsafeTimer = 0;
let bannerShowTimer = 0;
let bannerHideTimer = 0;
let bannerDoneTimer = 0;
let pickerObserver: MutationObserver | null = null;

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function clearTransitionTimers(): void {
  window.clearTimeout(closeTimer);
  window.clearTimeout(openTimer);
  window.clearTimeout(doneTimer);
  window.clearTimeout(failsafeTimer);
}

function clearBannerTimers(): void {
  window.clearTimeout(bannerShowTimer);
  window.clearTimeout(bannerHideTimer);
  window.clearTimeout(bannerDoneTimer);
}

function cancelDeferredBanner(): void {
  if (pickerObserver) {
    pickerObserver.disconnect();
    pickerObserver = null;
  }
}

function isPickerOpen(): boolean {
  if (state.pickerOpen) return true;
  const picker = document.getElementById('picker');
  return !!picker && !picker.classList.contains('hidden');
}

function reasonText(reason: TravelReason, dungeon: boolean): string {
  return REASON_LABELS[reason] || (dungeon ? '踏入试炼' : '前往新区域');
}

function themeOf(sceneId: string | undefined, dungeon?: boolean): string {
  if (sceneId === 'village' || sceneId === 'graveyard' || sceneId === 'wolf_trail' || sceneId === 'crypt') {
    return sceneId;
  }
  return dungeon ? 'wolf_trail' : 'village';
}

function formatCurtainSub(subtitle: string, sceneId: string, dungeon: boolean): string {
  return subtitle || SCENE_FALLBACK_SUB[sceneId] || (dungeon ? '单人肉鸽试炼' : '');
}

function accentForScene(scene: SceneInfo): string {
  if (scene.town || scene.id === 'village') return '#f0c45e';
  if (scene.id === 'wolf_trail') return '#58d68d';
  if (scene.id === 'crypt') return '#56d8e8';
  if (scene.id === 'graveyard') return '#a86ef5';
  return '#e8b65a';
}

function formatBanner(scene: SceneInfo): { title: string; sub: string; accent: string } {
  const accent = accentForScene(scene);
  if (scene.dungeon) {
    const tierIdx = scene.tier ?? state.level?.tier ?? 0;
    const tierMeta = TIER_INFO[tierIdx] ?? TIER_INFO[0];
    const baseSub = scene.subtitle || '单人肉鸽试炼';
    return {
      title: scene.name,
      sub: `${baseSub} · ${tierMeta.name}`,
      accent: tierIdx > 0 ? tierMeta.color : accent,
    };
  }
  if (scene.town || scene.id === 'village') {
    const sub = scene.subtitle || '庇护所';
    return {
      title: scene.name,
      sub: scene.line ? `${sub} · ${scene.line} 线` : sub,
      accent,
    };
  }
  const sub = scene.subtitle || SCENE_FALLBACK_SUB[scene.id] || '野外区域';
  return {
    title: scene.name,
    sub: scene.line ? `${sub} · ${scene.line} 线` : sub,
    accent,
  };
}

function hideAreaBanner(): void {
  cancelDeferredBanner();
  clearBannerTimers();
  if (!banner) return;
  banner.classList.remove('is-visible', 'is-out');
  banner.classList.add('hidden');
}

function showAreaBanner(scene: SceneInfo | null, delayMs = 0): void {
  if (!scene || !banner) return;
  cancelDeferredBanner();
  clearBannerTimers();
  const run = () => {
    const { title, sub, accent } = formatBanner(scene);
    banner.style.setProperty('--ab-accent', accent);
    bannerTitleEl.textContent = title;
    bannerSubEl.textContent = sub;
    banner.classList.remove('hidden', 'is-out', 'is-visible');
    void banner.offsetWidth;
    banner.classList.add('is-visible');
    bannerHideTimer = window.setTimeout(() => {
      banner.classList.remove('is-visible');
      banner.classList.add('is-out');
      bannerDoneTimer = window.setTimeout(() => {
        banner.classList.add('hidden');
        banner.classList.remove('is-out');
      }, reducedMotion() ? REDUCED_MS : BANNER_OUT_MS);
    }, BANNER_HOLD_MS);
  };
  if (delayMs > 0) bannerShowTimer = window.setTimeout(run, delayMs);
  else run();
}

// 首次登录选技能面板盖在画面上时，延后到面板关闭后再滑出区域标题横幅，避免在遮罩后悄悄播完。
function deferAreaBannerUntilPickerCloses(scene: SceneInfo): void {
  cancelDeferredBanner();
  const picker = document.getElementById('picker');
  if (!picker || !isPickerOpen()) {
    showAreaBanner(scene, 120);
    return;
  }
  const sceneId = scene.id;
  pickerObserver = new MutationObserver(() => {
    if (isPickerOpen()) return;
    cancelDeferredBanner();
    if (phase === 'idle' && state.scene?.id === sceneId) {
      showAreaBanner(state.scene, 140);
    }
  });
  pickerObserver.observe(picker, { attributes: true, attributeFilter: ['class'] });
}

function spawnConfirmedPortalChannel(msg: TravelMsg): void {
  if (!state.fx) return;
  const now = gameNow();
  const me = state.ents.get(state.myId);
  const theme = themeOf(msg.sceneId, msg.dungeon);
  let color = THEME_COLOR[theme] || '#ffd97d';
  if (me) {
    const p = posOf(me, now);
    const matchedPortal = state.scene?.portals.find(
      (portal) => portal.to === msg.sceneId && hypot(p.x, p.y, portal.x, portal.y) <= portal.r + 120,
    );
    if (matchedPortal) {
      color = portalColorHex(matchedPortal);
      state.fx.portalChannel(matchedPortal.x, matchedPortal.y, color, now);
    }
    state.fx.portalChannel(p.x, p.y, color, now);
  }
}

function startTransition(msg: TravelMsg): void {
  const mySeq = ++seq;
  clearTransitionTimers();
  hideAreaBanner();

  const reduce = reducedMotion();
  const closeMs = reduce ? REDUCED_MS : CLOSE_MS;
  const holdMs = reduce ? 160 : MIN_HOLD_MS;

  phase = 'closing';
  holdMinAt = performance.now() + closeMs + holdMs;

  const sceneName = msg.scene || msg.sceneId || '未知区域';
  const sub = formatCurtainSub(msg.subtitle, msg.sceneId, msg.dungeon);
  curtain.dataset.theme = themeOf(msg.sceneId, msg.dungeon);
  reasonEl.textContent = reasonText(msg.reason, msg.dungeon);
  titleEl.textContent = sceneName;
  subEl.textContent = sub;
  subEl.classList.toggle('hidden', !sub);

  curtain.classList.remove('hidden', 'is-opening', 'is-holding', 'is-closing');
  void curtain.offsetWidth;
  curtain.classList.add('is-closing');

  spawnConfirmedPortalChannel(msg);
  play('portal.enter', { bus: 'ui' });
  setMusicTransitionDuck(true);
  setAmbienceTransitionDuck(true);

  closeTimer = window.setTimeout(() => {
    if (mySeq !== seq || phase !== 'closing') return;
    phase = 'holding';
    curtain.classList.remove('is-closing');
    curtain.classList.add('is-holding');
  }, closeMs);

  // 断线兜底：防止网络中断时幕布一直盖住屏幕
  failsafeTimer = window.setTimeout(() => {
    if (mySeq !== seq || phase === 'idle' || phase === 'opening') return;
    beginOpen(mySeq, null);
  }, FAILSAFE_MS);
}

function beginOpen(mySeq: number, info: SceneReadyEvent | null): void {
  if (mySeq !== seq || phase === 'idle' || phase === 'opening') return;
  clearTransitionTimers();
  phase = 'opening';

  curtain.classList.remove('is-closing', 'is-holding');
  curtain.classList.add('is-opening');

  triggerArrivalZoom();
  play('portal.arrive', { bus: 'ui' });
  setMusicTransitionDuck(false);
  setAmbienceTransitionDuck(false);

  const scene = info?.scene ?? state.scene;
  const openMs = reducedMotion() ? REDUCED_MS : OPEN_MS;
  showAreaBanner(scene, reducedMotion() ? 40 : 160);

  doneTimer = window.setTimeout(() => {
    if (mySeq !== seq) return;
    curtain.classList.add('hidden');
    curtain.classList.remove('is-opening');
    phase = 'idle';
  }, openMs);
}

function handleSceneReady(info: SceneReadyEvent): void {
  if (phase === 'closing' || phase === 'holding') {
    const mySeq = seq;
    // 用加载完成的权威场景名与副标题补全幕布文字
    if (info.scene) {
      const sub = formatCurtainSub(info.scene.subtitle, info.scene.id, info.scene.dungeon);
      titleEl.textContent = info.scene.name;
      subEl.textContent = sub;
      subEl.classList.toggle('hidden', !sub);
    }
    const wait = Math.max(0, holdMinAt - performance.now());
    window.clearTimeout(openTimer);
    if (wait <= 12) {
      beginOpen(mySeq, info);
    } else {
      openTimer = window.setTimeout(() => beginOpen(mySeq, info), wait);
    }
    return;
  }

  // 初次进入游戏（首次 Welcome 地图加载完）或无幕布重连：若选技能面板开着则等关掉后再展示区域横幅
  if (info.scene) {
    if (isPickerOpen()) deferAreaBannerUntilPickerCloses(info.scene);
    else showAreaBanner(info.scene, 120);
  }
}

export function initTransition(): void {
  if (initialized) return;
  initialized = true;
  useCustomTransition(true);

  const hud = document.getElementById('hud') ?? document.body;

  curtain = document.createElement('div');
  curtain.id = 'scene-transition';
  curtain.className = 'scene-transition hidden';
  curtain.setAttribute('role', 'status');
  curtain.setAttribute('aria-live', 'polite');
  curtain.innerHTML = `
    <div class="st-veil"></div>
    <div class="st-frame"></div>
    <div class="st-content">
      <div class="st-crest" aria-hidden="true">
        <span class="st-crest-ring"></span>
        <span class="st-crest-ring inner"></span>
        <span class="st-crest-gem"></span>
      </div>
      <div class="st-reason"></div>
      <div class="st-title"></div>
      <div class="st-sub"></div>
      <div class="st-loader" aria-hidden="true"></div>
    </div>`;
  curtain.addEventListener('pointerdown', (e) => e.stopPropagation());
  reasonEl = curtain.querySelector('.st-reason')!;
  titleEl = curtain.querySelector('.st-title')!;
  subEl = curtain.querySelector('.st-sub')!;

  banner = document.createElement('div');
  banner.id = 'area-banner';
  banner.className = 'area-banner hidden';
  banner.setAttribute('role', 'status');
  banner.innerHTML = `
    <div class="ab-rule top" aria-hidden="true"></div>
    <div class="ab-title"></div>
    <div class="ab-sub"></div>
    <div class="ab-rule" aria-hidden="true"></div>`;
  bannerTitleEl = banner.querySelector('.ab-title')!;
  bannerSubEl = banner.querySelector('.ab-sub')!;

  hud.append(banner, curtain);

  onTravelStart(startTransition);
  onSceneReady(handleSceneReady);

  // 获得关内祝福时在玩家脚下升起一道稀有度光柱与火花环
  onBoonPicked((ev) => {
    if (ev.skipped || !ev.boonId) return;
    const me = state.ents.get(state.myId);
    if (!me || !state.fx) return;
    const now = gameNow();
    const p = posOf(me, now);
    const def = boonMap.get(ev.boonId);
    const color = RARITY_COLOR[def?.rarity || ''] || '#ffd54a';
    state.fx.boonGain(p.x, p.y, color, now);
  });
}
