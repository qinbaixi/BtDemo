// 叠在 WebGL 画布上面的 2D 画布：头顶文字（名字、血条、气泡、飘字）、调试线条（碰撞体、AI 路径）和暗角。
// 这些在光照和后期处理之上，不发光、不调色，文字用 Canvas 2D 画更清晰。

import { ACT_NAMES, DISPLAY, FONT, NAME_COLOR } from '../game/config';
import { clamp, fmt, hypot } from '../game/math';
import { clearWaypoint, headY, posOf, state, type ClientEntity, type Point } from '../game/state';
import { drawGateRewards } from './gates';
import { drawPortalLabels, portalColorHex } from './portals';

let ctx: CanvasRenderingContext2D;
let canvas: HTMLCanvasElement;

export function initOverlay(c: HTMLCanvasElement): void {
  canvas = c;
  ctx = c.getContext('2d')!;
}

export function resizeOverlay(dpr: number): void {
  canvas.width = Math.round(window.innerWidth * dpr);
  canvas.height = Math.round(window.innerHeight * dpr);
}

/**
 * drawOverlay 画一帧叠加层。shake 是镜头冲击偏移，zoom 是缩放冲击，ents 是本帧可见实体和它们的绘制位置。
 * 顺序：目标连线 → 碰撞体 → AI 路径 → 头顶文字 → 气泡 → 飘字 → 调试跟踪标记 → 暗角 → 受伤红边 → 屏幕边缘路标 → 连击数。
 * 技能特效和环境粒子都在 Pixi 里画（world.ts 的 drawOverFx），这里只画文字和线条。
 */
export function drawOverlay(
  now: number, shake: Point, zoom: number, mp: Point | null, ents: { e: ClientEntity; p: Point }[], debugOpen: boolean,
): void {
  const { x: cx, y: cy, w: vw, h: vh } = state.cam;
  const dpr = state.dpr;
  // 世界坐标 → 屏幕：减去镜头、加上冲击，再以屏幕中心缩放（和 world.ts 的 Pixi 层一致）
  const s = dpr * zoom;
  const ox = ((vw / 2) * (1 - zoom) + (-cx + shake.x) * zoom) * dpr;
  const oy = ((vh / 2) * (1 - zoom) + (-cy + shake.y) * zoom) * dpr;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(s, 0, 0, s, ox, oy);
  const tgt = state.ents.get(state.target);
  if (tgt && mp && tgt.id !== state.myId) drawTargetLink(tgt, mp, now);
  if (state.showAOI) { drawObstacles(); drawAOILabel(mp); }
  if (debugOpen) drawAiPath(now);
  drawPortalLabels(ctx, state.scene?.portals ?? [], mp, now);
  drawGateRewards(ctx, state.scene?.gates ?? [], state.scene?.rooms ?? [], state.level, now);
  for (const it of ents) drawLabels(it.e, it.p, now);
  drawBubbles(now);
  drawFloats(now);
  if (state.debugWatch) drawWatchMark(ents, now);   // 画在名字、气泡、飘字上面，不会被挡住
  drawWaypointBeacon(mp, now);
  drawVignette();
  drawHurt(now);
  drawNavigationIndicators(mp, now);
  drawCombo(now);
}

// drawAOILabel 在九宫格视野框的左上角写“AOI 视野”（网格和框在 WebGL 层画）。
function drawAOILabel(mp: Point | null): void {
  if (!mp) return;
  const c = state.cell;
  const x0 = clamp((Math.floor(mp.x / c) - 1) * c, 0, state.map.w);
  const y0 = clamp((Math.floor(mp.y / c) - 1) * c, 0, state.map.h);
  ctx.font = `bold 13px ${FONT}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = 'rgba(160,220,255,0.9)';
  ctx.fillText('AOI 视野', x0 + 8, y0 + 18);
}

function roundRect(x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawVignette(): void {
  const w = window.innerWidth;
  const h = window.innerHeight;
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  if (!state.vignette || state.vignette.w !== w || state.vignette.h !== h) {
    const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.hypot(w, h) * 0.6);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(6,2,12,0.7)');
    state.vignette = { w, h, g };
  }
  ctx.fillStyle = state.vignette.g;
  ctx.fillRect(0, 0, w, h);
}

// drawObstacles outlines the server's collision shapes (with the AOI grid, G).
function drawObstacles(): void {
  const v = state.cam;
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(255,96,72,0.95)';
  ctx.fillStyle = 'rgba(255,60,40,0.24)';
  for (const o of state.obstacles) {
    const r = o.r || 0;
    const x0 = Math.min(o.ax, o.bx ?? o.ax) - r;
    const x1 = Math.max(o.ax, o.bx ?? o.ax) + r;
    const y0 = Math.min(o.ay, o.by ?? o.ay) - r;
    const y1 = Math.max(o.ay, o.by ?? o.ay) + r;
    if (x1 < v.x || x0 > v.x + v.w || y1 < v.y || y0 > v.y + v.h) continue;
    ctx.beginPath();
    if (o.shape === 'rect') {
      ctx.rect(o.ax, o.ay, o.bx - o.ax, o.by - o.ay);
    } else if (o.shape === 'capsule') {
      const a = Math.atan2(o.by - o.ay, o.bx - o.ax);
      ctx.arc(o.ax, o.ay, r, a + Math.PI / 2, a + Math.PI * 1.5);
      ctx.arc(o.bx, o.by, r, a - Math.PI / 2, a + Math.PI / 2);
      ctx.closePath();
    } else {
      ctx.arc(o.ax, o.ay, r, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

// drawWatchMark 把调试面板正在跟踪的那个实体标出来：脚下一圈转动的青色虚线、四角的取景框、
// 头顶一个上下跳的箭头和“跟踪中”的牌子。开着行为树监视窗口时，一眼就能在场上找到它。
// 它走出屏幕时，在屏幕边上画一个指向它的箭头。
function drawWatchMark(ents: { e: ClientEntity; p: Point }[], now: number): void {
  const entity = state.ents.get(state.debugWatch);
  if (!entity) return;
  const shown = ents.find((it) => it.e.id === entity.id);
  const p = shown ? shown.p : posOf(entity, now);
  const color = '#5ff0ff';
  const cam = state.cam;
  const margin = 26;
  const offscreen = p.x < cam.x + margin || p.x > cam.x + cam.w - margin || p.y < cam.y + margin || p.y > cam.y + cam.h - margin;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (offscreen) {
    // 不在屏幕里：屏幕边上一个指向它的箭头
    const x = clamp(p.x, cam.x + margin, cam.x + cam.w - margin);
    const y = clamp(p.y, cam.y + margin, cam.y + cam.h - margin);
    const angle = Math.atan2(p.y - y, p.x - x);
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.translate(Math.sin(now / 160) * 3, 0);
    ctx.beginPath();
    ctx.moveTo(12, 0); ctx.lineTo(-8, -10); ctx.lineTo(-3, 0); ctx.lineTo(-8, 10);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.strokeStyle = '#0b0710';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fill();
    ctx.restore();
    return;
  }
  const r = (entity.r || 14) * 1.25;
  const top = headY(entity, p);
  const pulse = 0.5 + 0.5 * Math.sin(now / 220);

  // 脚下：一圈转动的虚线（压扁成地面上的椭圆）
  ctx.save();
  ctx.translate(p.x, p.y);
  ctx.scale(1, 0.45);
  ctx.setLineDash([9, 7]);
  ctx.lineDashOffset = -now / 30;
  ctx.lineWidth = 3;
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.arc(0, 0, r + 12 + pulse * 3, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // 身体四角的取景框，随呼吸一张一合
  const half = r + 10 + pulse * 3;
  const boxTop = top - 4 - pulse * 3;
  const boxBottom = p.y + 8 + pulse * 3;
  const arm = 9;
  const corner = (x: number, y: number, dx: number, dy: number) => {
    ctx.moveTo(x + dx * arm, y); ctx.lineTo(x, y); ctx.lineTo(x, y + dy * arm);
  };
  for (const [stroke, width] of [['#0b0710', 5.5], [color, 2.5]] as const) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.beginPath();
    corner(p.x - half, boxTop, 1, 1);
    corner(p.x + half, boxTop, -1, 1);
    corner(p.x - half, boxBottom, 1, -1);
    corner(p.x + half, boxBottom, -1, -1);
    ctx.stroke();
  }

  // 头顶：牌子和往下指的箭头（在名字和血条上面），一起上下跳
  const bob = Math.abs(Math.sin(now / 260)) * 6;
  const tipY = top - 34 - bob;
  ctx.font = `bold 11px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const text = '跟踪中';
  const tagWidth = ctx.measureText(text).width + 14;
  const tagY = tipY - 22;
  ctx.fillStyle = color;
  ctx.strokeStyle = '#0b0710';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.rect(p.x - tagWidth / 2, tagY - 9, tagWidth, 18);
  ctx.moveTo(p.x - 7, tagY + 9); ctx.lineTo(p.x, tipY); ctx.lineTo(p.x + 7, tagY + 9);
  ctx.stroke();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(p.x - 7, tagY + 8); ctx.lineTo(p.x, tipY); ctx.lineTo(p.x + 7, tagY + 8);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#0b0710';
  ctx.fillText(text, p.x, tagY + 0.5);
  ctx.restore();
}

// drawAiPath draws the route of the monster or NPC the debug drawer watches.
function drawAiPath(now: number): void {
  const ap = state.aiPath;
  if (!ap || now - ap.at > 1500) return;
  const e = state.ents.get(ap.id);
  const pts = ap.pts.slice();
  if (e) [pts[0], pts[1]] = [posOf(e, now).x, posOf(e, now).y];
  ctx.save();
  ctx.setLineDash([10, 7]);
  ctx.lineDashOffset = -now / 40;
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = 'rgba(120,230,255,0.9)';
  ctx.beginPath();
  ctx.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(120,230,255,0.95)';
  for (let i = 2; i < pts.length; i += 2) {
    ctx.beginPath();
    ctx.arc(pts[i], pts[i + 1], i === pts.length - 2 ? 6 : 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// drawTargetLink draws a faint dotted line from the player to the target.
function drawTargetLink(tgt: ClientEntity, mp: Point, now: number): void {
  const tp = posOf(tgt, now);
  ctx.save();
  ctx.setLineDash([2, 7]);
  ctx.lineDashOffset = -now / 40;
  ctx.lineCap = 'round';
  ctx.strokeStyle = tgt.kind === 'monster' ? 'rgba(255,120,100,0.45)' : 'rgba(140,210,255,0.45)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(mp.x, mp.y - 4);
  ctx.lineTo(tp.x, tp.y - 4);
  ctx.stroke();
  ctx.restore();
}

const GUARD_FADE_MS = 700;   // 架势回满后，架势条再留这么久才淡掉

// drawGuard 在 (x, y) 画格挡架势条：举盾或者架势没满时才出现，快空了闪橙色，回满后淡出。
// 返回画了没有（画了的话名字要往上让一让）。
// 怪物也有：持盾的骷髅兵、骷髅骑士（服务端只给会举盾的发架势，别的一直是满的，不会显示）。
function drawGuard(e: ClientEntity, x: number, y: number, w: number, now: number): boolean {
  const showing = e.blocking || e.guard < 1;
  const alpha = showing ? 1 : 1 - clamp((now - e.guardAt) / GUARD_FADE_MS, 0, 1);
  if (alpha <= 0) return false;
  const h = 3;
  const frac = clamp(e.guard, 0, 1);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = '#07040a';
  ctx.fillRect(x - 1, y - 1, w + 2, h + 2);
  const low = frac < 0.3;
  // 快破防时一闪一闪的橙色，平时是盾的冷蓝色
  const pulse = low ? 0.65 + 0.35 * Math.sin(now / 70) : 1;
  ctx.fillStyle = low ? `rgba(255,138,69,${pulse})` : '#9ad7ff';
  ctx.fillRect(x, y, w * frac, h);
  // 刻度：每 25% 一道，一眼看出还能挡几下
  ctx.fillStyle = 'rgba(7,4,10,0.8)';
  for (let i = 1; i < 4; i++) ctx.fillRect(x + (w * i) / 4 - 0.5, y, 1, h);
  ctx.restore();
  return true;
}

// 不画头顶名字和血条的模型：场景里的东西，玩家打不了
const UNLABELLED = new Set(['stone_pillar']);

// drawLabels draws name, level, HP bar, behaviour and aggro mark over a head.
function drawLabels(e: ClientEntity, p: Point, now: number): void {
  const dead = e.dead;
  const isSelf = e.id === state.myId;
  if (dead && !isSelf && e.id !== state.target) return;   // corpses stay unlabelled
  if (UNLABELLED.has(e.model)) return;                     // 场景里的东西（石柱）不挂名字和血条
  const top = headY(e, p);
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';

  let y = top - 6;
  if (!dead) {
    const bw = Math.max(40, (e.r || 14) * 2.6);
    const bh = 5;
    const bx = p.x - bw / 2;
    const by = y - bh;
    const frac = e.maxHp > 0 ? clamp(e.hp / e.maxHp, 0, 1) : 0;
    // slanted ink frame with a hairline of gold, like the HUD
    const slant = (x: number, w: number, yy: number, h: number) => {
      ctx.beginPath();
      ctx.moveTo(x + 3, yy); ctx.lineTo(x + w + 3, yy); ctx.lineTo(x + w, yy + h); ctx.lineTo(x, yy + h);
      ctx.closePath();
    };
    slant(bx - 2, bw + 4, by - 2, bh + 4);
    ctx.fillStyle = '#07040a';
    ctx.fill();
    ctx.strokeStyle = 'rgba(224,178,90,0.55)';
    ctx.lineWidth = 1;
    ctx.stroke();
    const c = isSelf ? '#e8b65a' : e.kind === 'monster' ? '#e0291f' : e.kind === 'npc' ? '#3fc6e8' : '#7bd88f';
    if (frac > 0) {
      slant(bx, bw * frac, by, bh);
      ctx.fillStyle = c;
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.3)';
      ctx.fillRect(bx + 2, by + 0.5, Math.max(0, bw * frac - 3), 1.3);
    }
    // 架势条在血条上面一点（血条下面紧挨着头）
    y = drawGuard(e, bx + 3, by - 7, bw - 6, now) ? by - 11 : by - 4;
  }

  ctx.font = `bold 12px ${DISPLAY}`;
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(0,0,0,0.7)';
  let nameColor = NAME_COLOR[e.kind] || '#ffffff';
  if (isSelf) nameColor = '#ffd54a';
  // 宠物：自己的宠物金色，别人的柔和的青绿色，不用敌对的红
  if (e.kind === 'pet') nameColor = e.owner === state.myId ? '#e6c46c' : '#9fd3a8';
  if (dead) nameColor = '#9aa39e';
  const name = e.name;
  const lv = `Lv${fmt(e.lv)}`;
  ctx.font = `bold 12px ${DISPLAY}`;
  const nw = ctx.measureText(name).width;
  ctx.font = `bold 10px ${FONT}`;
  const lw = ctx.measureText(lv).width;
  const x0 = p.x - (nw + lw + 4) / 2;
  ctx.textAlign = 'left';
  ctx.strokeText(lv, x0, y);
  ctx.fillStyle = dead ? '#7d857f' : '#c9d2cc';
  ctx.fillText(lv, x0, y);
  ctx.font = `bold 12px ${DISPLAY}`;
  ctx.strokeText(name, x0 + lw + 4, y);
  ctx.fillStyle = nameColor;
  ctx.fillText(name, x0 + lw + 4, y);
  ctx.textAlign = 'center';

  if (e.kind !== 'player' && e.act && !dead) {
    ctx.font = `11px ${FONT}`;
    ctx.lineWidth = 2.5;
    const label = ACT_NAMES[e.act] || e.act;
    ctx.strokeText(label, p.x, p.y + 15);
    ctx.fillStyle = 'rgba(214,224,218,0.85)';
    ctx.fillText(label, p.x, p.y + 15);
  }

  if (e.kind === 'monster' && e.tg === state.myId && !dead) {
    const bob = Math.sin(now / 140) * 2;
    ctx.font = `900 18px ${FONT}`;
    ctx.lineWidth = 4;
    ctx.strokeText('!', p.x, y - 16 + bob);
    ctx.fillStyle = '#ff3b3b';
    ctx.fillText('!', p.x, y - 16 + bob);
  }
  ctx.restore();
}

function drawBubbles(now: number): void {
  for (const [id, b] of state.bubbles) {
    if (now >= b.until) { state.bubbles.delete(id); continue; }
    const e = state.ents.get(id);
    if (!e) continue;
    const p = posOf(e, now);
    ctx.save();
    ctx.font = `13px ${FONT}`;
    const w = ctx.measureText(b.text).width + 16;
    const h = 24;
    const x = p.x - w / 2;
    const y = headY(e, p) - 48 - h;
    ctx.globalAlpha = clamp((b.until - now) / 400, 0, 1);
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    roundRect(x, y, w, h, 8);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(p.x - 6, y + h - 1);
    ctx.lineTo(p.x + 6, y + h - 1);
    ctx.lineTo(p.x, y + h + 6);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#1b2a20';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(b.text, p.x, y + h / 2);
    ctx.restore();
  }
}

// drawFloats 画飘字。伤害数字横着抛出去、先升后落；暴击数字金色渐变、粗描边、弹出时抖一下。
function drawFloats(now: number): void {
  state.floats = state.floats.filter((f) => now - f.born < f.life);
  for (const f of state.floats) {
    const t = (now - f.born) / f.life;
    if (t < 0) continue;   // 排在以后才冒出来的字（比如撞墙那一刻的“撞晕了”）
    const e = state.ents.get(f.anchor);
    const base = e ? posOf(e, now) : { x: f.x, y: f.y };
    // 横向：快速抛出然后停住；纵向：先升起，后半段略微下落（抛物线）
    const x = base.x + f.jx + f.drift * (1 - (1 - t) * (1 - t) * (1 - t));
    const rise = f.drift ? f.rise * (4 * t * (1 - t) * 0.9 + t * 0.35) : f.rise * (1 - (1 - t) * (1 - t));
    let y = base.y + f.oy - rise;
    const alpha = t < 0.65 ? 1 : clamp(1 - (t - 0.65) / 0.35, 0, 1);
    let scale = 1;
    if (f.pop) scale = t < 0.08 ? 0.6 + (t / 0.08) * 1.2 : t < 0.2 ? 1.8 - ((t - 0.08) / 0.12) * 0.8 : 1;
    let jitter = 0;
    if (f.crit && t < 0.18) { jitter = Math.sin(now / 16) * 2.5 * (1 - t / 0.18); y += Math.cos(now / 13) * 1.5 * (1 - t / 0.18); }
    const size = f.size * scale;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = `${f.crit ? 900 : 'bold'} ${size.toFixed(1)}px ${f.crit ? DISPLAY : FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    if (f.crit) {
      // 暗红外描边 + 黑色内描边 + 金色竖向渐变，下面一个小“暴击”
      ctx.lineWidth = 7;
      ctx.strokeStyle = 'rgba(90,10,0,0.85)';
      ctx.strokeText(f.text, x + jitter, y);
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = '#120804';
      ctx.strokeText(f.text, x + jitter, y);
      const g = ctx.createLinearGradient(0, y - size * 0.8, 0, y);
      g.addColorStop(0, '#fffbe0');
      g.addColorStop(0.45, '#ffd84a');
      g.addColorStop(1, '#ff8a1a');
      ctx.fillStyle = g;
      ctx.fillText(f.text, x + jitter, y);
      ctx.font = `bold 11px ${FONT}`;
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,0.8)';
      ctx.strokeText('暴击', x + jitter, y + 13);
      ctx.fillStyle = '#ffd84a';
      ctx.fillText('暴击', x + jitter, y + 13);
    } else {
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(0,0,0,0.8)';
      ctx.strokeText(f.text, x, y);
      ctx.fillStyle = f.color;
      ctx.fillText(f.text, x, y);
    }
    ctx.restore();
  }
}

// drawHurt 在自己掉血时屏幕边缘闪一下红；血量低于三成时边缘持续红色脉动，越低越急。
function drawHurt(now: number): void {
  const me = state.ents.get(state.myId);
  if (!me) return;
  const frac = me.maxHp > 0 ? me.hp / me.maxHp : 1;
  const flash = clamp(1 - (now - state.hurtAt) / 350, 0, 1);
  let low = 0;
  if (!me.dead && frac < 0.3) {
    const speed = 900 - (0.3 - frac) * 1500;   // 血越少跳得越快
    low = (0.2 + 0.25 * (0.5 + 0.5 * Math.sin((now / speed) * Math.PI * 2))) * (1 - (frac / 0.3) * 0.5);
  }
  const alpha = Math.max(flash * 0.5, low);
  if (alpha < 0.01) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.45, w / 2, h / 2, Math.hypot(w, h) * 0.6);
  g.addColorStop(0, 'rgba(160,0,0,0)');
  g.addColorStop(1, `rgba(170,8,8,${alpha.toFixed(3)})`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
}

// drawCombo 在屏幕右侧显示自己的连击数（2 连击起），每多一击弹一下，2 秒没打中就消失。
function drawCombo(now: number): void {
  const c = state.combo;
  const age = now - c.at;
  if (c.n < 2 || age > 2000) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  const pop = age < 120 ? 1 + 0.35 * (1 - age / 120) : 1;
  const alpha = age < 1600 ? 1 : 1 - (age - 1600) / 400;
  const x = w - 70;
  // 留出右上角主城功能栏（#hub-bar 底部约 292px）的垂直空间，避免连击数字与按钮重叠
  const y = Math.min(h - 80, Math.max(h * 0.5, 345));
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  ctx.scale(pop, pop);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';
  ctx.font = `900 40px ${DISPLAY}`;
  ctx.lineWidth = 6;
  ctx.strokeStyle = '#07040a';
  ctx.strokeText(String(c.n), 0, 0);
  const g = ctx.createLinearGradient(0, -32, 0, 0);
  g.addColorStop(0, '#fff3c0');
  g.addColorStop(1, '#e8a23a');
  ctx.fillStyle = g;
  ctx.fillText(String(c.n), 0, 0);
  ctx.font = `bold 14px ${FONT}`;
  ctx.lineWidth = 3;
  ctx.strokeText('连击', 0, 20);
  ctx.fillStyle = '#e8c78a';
  ctx.fillText('连击', 0, 20);
  // 剩余时间条：连击还能续多久
  const left = clamp(1 - age / 2000, 0, 1);
  ctx.fillStyle = 'rgba(7,4,10,0.8)';
  ctx.fillRect(-60, 28, 60, 3);
  ctx.fillStyle = '#e8b65a';
  ctx.fillRect(-60 * left, 28, 60 * left, 3);
  ctx.restore();
}

const WAYPOINT_CLEAR_DIST = 90;

// drawWaypointBeacon 在世界坐标下给可见的远征/路标目标画一道金色菱形信标，靠近 90px 自动清除。
function drawWaypointBeacon(mp: Point | null, now: number): void {
  const wp = state.waypoint;
  if (!wp) return;
  if (mp && hypot(mp.x, mp.y, wp.x, wp.y) <= WAYPOINT_CLEAR_DIST) {
    clearWaypoint();
    return;
  }
  const cam = state.cam;
  const margin = 24;
  if (wp.x < cam.x + margin || wp.x > cam.x + cam.w - margin || wp.y < cam.y + margin || wp.y > cam.y + cam.h - margin) {
    return; // 屏幕外由 drawNavigationIndicators 画边缘指向箭头
  }
  const bob = Math.sin(now / 260) * 5;
  const pulse = 0.5 + 0.5 * Math.sin(now / 220);
  ctx.save();
  // 地面光环
  ctx.save();
  ctx.translate(wp.x, wp.y);
  ctx.scale(1, 0.5);
  ctx.strokeStyle = `rgba(255,213,74,${(0.45 + 0.35 * pulse).toFixed(3)})`;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(0, 0, 22 + pulse * 6, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // 悬浮金色菱形指引标
  const y = wp.y - 46 + bob;
  ctx.translate(wp.x, y);
  ctx.beginPath();
  ctx.moveTo(0, -12);
  ctx.lineTo(9, 0);
  ctx.lineTo(0, 12);
  ctx.lineTo(-9, 0);
  ctx.closePath();
  ctx.fillStyle = '#ffd54a';
  ctx.strokeStyle = '#09060c';
  ctx.lineWidth = 2.6;
  ctx.stroke();
  ctx.fill();

  // 标牌文字
  if (wp.label) {
    ctx.font = `bold 12px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(7,4,10,0.92)';
    ctx.strokeText(wp.label, 0, -18);
    ctx.fillStyle = '#fbe9c0';
    ctx.fillText(wp.label, 0, -18);
  }
  ctx.restore();
}

interface NavTarget {
  x: number;
  y: number;
  label: string;
  color: string;
  priority?: boolean;
}

// drawNavigationIndicators 在屏幕空间画屏幕边缘方向箭头：
//   1. 激活中的 state.waypoint（远征公告板路标）
//   2. 晨曦村无路标时，指向屏幕外的「黑松林道」与「亡者墓园」传送门
//   3. 副本清完房间且无待选祝福时，指向屏幕外已解锁的前进门或出口传送门
function drawNavigationIndicators(mp: Point | null, now: number): void {
  const scene = state.scene;
  if (!scene || !mp) return;
  const targets: NavTarget[] = [];

  if (state.waypoint) {
    targets.push({
      x: state.waypoint.x,
      y: state.waypoint.y,
      label: state.waypoint.label || '目标指引',
      color: '#ffd54a',
      priority: true,
    });
  } else if (scene.town || scene.id === 'village') {
    for (const portal of scene.portals) {
      if (portal.to !== 'wolf_trail' && portal.to !== 'graveyard') continue;
      targets.push({
        x: portal.x,
        y: portal.y,
        label: portal.toName,
        color: portalColorHex(portal),
      });
    }
  } else if (scene.dungeon && state.level && !state.run?.offer && !state.boonOpen && !state.summaryOpen) {
    const level = state.level;
    const fighting = [...level.rooms.values()].some((r) => r.phase === 'fight');
    const anyCleared = [...level.rooms.values()].some((r) => r.phase === 'clear');
    const currentRoom = scene.rooms.find(
      (r) => mp.x >= r.x && mp.x <= r.x + r.w && mp.y >= r.y && mp.y <= r.y + r.h,
    );
    const inClearedOrSafe = !currentRoom || level.rooms.get(currentRoom.id)?.phase === 'clear' || currentRoom.waves === 0;

    if (!fighting && (anyCleared || level.runPhase === 'victory') && inClearedOrSafe) {
      // 找所有已打开且通往未探索房间的门（排除可破坏石柱 bare 门）
      const openForward = scene.gates.filter((g) => {
        if (g.bare || !g.to || !level.open.has(g.id)) return false;
        const rs = level.rooms.get(g.to);
        return rs?.phase === 'idle';
      });
      // 若同时存在主线门和密室门，优先指引主线门；岔路（r3a / r3b）可同时标出
      const mainForward = openForward.filter((g) => g.to !== 'secret');
      const pickGates = mainForward.length > 0 ? mainForward : openForward;
      pickGates.sort((a, b) => {
        const da = hypot(mp.x, mp.y, a.x + a.w / 2, a.y + a.h / 2);
        const db = hypot(mp.x, mp.y, b.x + b.w / 2, b.y + b.h / 2);
        return da - db;
      });
      for (const gate of pickGates.slice(0, 2)) {
        const room = scene.rooms.find((r) => r.id === gate.to);
        const isExitRoom = room?.id === 'r7' || (room?.waves === 0 && !room.reward);
        const label = gate.rewardHint
          ? gate.rewardHint
          : room?.boss
            ? '首领房'
            : isExitRoom
              ? '前往出口'
              : room?.title || '前方通路';
        targets.push({
          x: gate.x + gate.w / 2,
          y: gate.y + gate.h / 2,
          label,
          color: room?.boss ? '#ff6b5a' : isExitRoom ? '#ffd97d' : '#58d68d',
        });
      }
      // 所有战斗房间都已走完（或在出口房 r7 / 胜利状态）：指引出口传送门
      if (targets.length === 0) {
        const r7 = scene.rooms.find((r) => r.id === 'r7');
        const exitPortal = scene.portals.find((p) => p.kind === 'exit')
          || (r7 && scene.portals.find((p) => p.x >= r7.x - 80 && p.x <= r7.x + r7.w + 80 && p.y >= r7.y - 80 && p.y <= r7.y + r7.h + 80))
          || scene.portals[scene.portals.length - 1];
        if (exitPortal) {
          targets.push({
            x: exitPortal.x,
            y: exitPortal.y,
            label: `出口 · ${exitPortal.toName}`,
            color: '#ffd97d',
          });
        }
      }
    }
  }

  if (targets.length === 0) return;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const cam = state.cam;
  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  for (const target of targets) {
    drawEdgeIndicator(target, mp, cam, vw, vh, now);
  }
}

function drawEdgeIndicator(
  target: NavTarget,
  mp: Point,
  cam: { x: number; y: number; w: number; h: number },
  vw: number,
  vh: number,
  now: number,
): void {
  const sx = target.x - cam.x;
  const sy = target.y - cam.y;
  const padX = 48;
  const padTop = 64;
  const padBottom = 92;
  // 目标已经在视野内就不再画屏幕边缘箭头
  if (sx >= padX && sx <= vw - padX && sy >= padTop && sy <= vh - padBottom) return;

  const cx = vw / 2;
  const cy = vh / 2;
  const dx = sx - cx;
  const dy = sy - cy;
  const angle = Math.atan2(dy, dx);
  const halfW = Math.max(40, cx - padX);
  const halfH = Math.max(40, cy - Math.max(padTop, padBottom));
  const scaleX = Math.abs(dx) > 1e-3 ? halfW / Math.abs(dx) : Infinity;
  const scaleY = Math.abs(dy) > 1e-3 ? halfH / Math.abs(dy) : Infinity;
  const k = Math.min(scaleX, scaleY);
  const ex = clamp(cx + dx * k, padX, vw - padX);
  const ey = clamp(cy + dy * k, padTop, vh - padBottom);

  const distM = Math.max(1, Math.round(hypot(mp.x, mp.y, target.x, target.y) / 32));
  const bob = Math.sin(now / (target.priority ? 180 : 280)) * (target.priority ? 3.5 : 2.5);
  const alpha = target.priority ? 0.96 : 0.82;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // 金色/主题色菱形方向箭头
  ctx.save();
  ctx.translate(ex + Math.cos(angle) * bob, ey + Math.sin(angle) * bob);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(13, 0);
  ctx.lineTo(-4, -9);
  ctx.lineTo(-10, 0);
  ctx.lineTo(-4, 9);
  ctx.closePath();
  ctx.fillStyle = target.color;
  ctx.strokeStyle = '#09060c';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fill();
  // 中心亮芯
  ctx.beginPath();
  ctx.moveTo(6, 0);
  ctx.lineTo(-2, -3.5);
  ctx.lineTo(-5, 0);
  ctx.lineTo(-2, 3.5);
  ctx.closePath();
  ctx.fillStyle = '#fff9e6';
  ctx.fill();
  ctx.restore();

  // 文字标牌放在箭头往屏幕内侧缩进一点的位置，防止裁出屏幕
  const inwardX = ex - Math.cos(angle) * 26;
  const inwardY = ey - Math.sin(angle) * 22;
  const text = `${target.label} · ${distM}m`;
  ctx.font = `bold 12px ${FONT}`;
  const tw = ctx.measureText(text).width;
  const pillW = tw + 14;
  const pillH = 20;
  const px = clamp(inwardX, pillW / 2 + 12, vw - pillW / 2 - 12);
  const py = clamp(inwardY, padTop - 8, vh - padBottom + 8);

  const rx = px - pillW / 2;
  const ry = py - pillH / 2;
  const cut = 4;
  ctx.beginPath();
  ctx.moveTo(rx + cut, ry);
  ctx.lineTo(rx + pillW - cut, ry);
  ctx.lineTo(rx + pillW, ry + cut);
  ctx.lineTo(rx + pillW, ry + pillH - cut);
  ctx.lineTo(rx + pillW - cut, ry + pillH);
  ctx.lineTo(rx + cut, ry + pillH);
  ctx.lineTo(rx, ry + pillH - cut);
  ctx.lineTo(rx, ry + cut);
  ctx.closePath();
  ctx.fillStyle = 'rgba(9,6,12,0.88)';
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = target.color;
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fbe9c0';
  ctx.fillText(text, px, py + 0.5);
  ctx.restore();
}
