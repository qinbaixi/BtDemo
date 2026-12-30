// 副本的门（Welcome.scene.gates）：一排削尖的木桩。门关着时木桩立起来、桩上的符文发红光；
// 开着时木桩沉进土里，只剩一截桩头。开关时用 GATE_MS 毫秒升降。
//
// 每根木桩是一张自己的小画布，放进角色和物件的深度层（按桩脚的 y 排序），竖着的门也能和人正确遮挡。
// 只在升降的时候重画。门通往的房间有奖励时，门上方浮一个奖励图标（drawGateRewards，画在叠加层）。

import type { Container } from 'pixi.js';
import { DISPLAY, FONT } from '../game/config';
import type { GateInfo, RoomInfo } from '../net/types';
import type { ClientLevel } from '../ui/level';
import { CanvasSprite } from './pixi/canvasSprite';

const GATE_MS = 380;      // 木桩升起 / 沉下用多久
const STAKE_GAP = 13;     // 木桩间距
const STAKE_H = 50;       // 立起来时露出地面的高度
const STUMP_H = 7;        // 沉下去以后剩的桩头
const STAKE_W = 9;
const TAU = Math.PI * 2;

interface Stake { sprite: CanvasSprite; x: number; y: number; seed: number; painted: number }

export class GateLayer {
  private stakes = new Map<string, Stake[]>();
  private sceneKey = '';

  constructor(private readonly depth: Container) {}

  // update 按副本进度画每扇门。gates 换了（换了场景）就全部重建；level 为 null（还没收到进度）时门都当开着。
  update(gates: GateInfo[], level: ClientLevel | null, now: number, res: number): void {
    const key = gates.map((gate) => `${gate.id}@${gate.x},${gate.y},${gate.w},${gate.h}`).join('|');
    if (key !== this.sceneKey) this.rebuild(gates, key);
    for (const gate of gates) {
      const shut = closedness(gate, level, now);
      for (const stake of this.stakes.get(gate.id) ?? []) {
        // 量化到 1/32，静止的门不重画
        const step = Math.round(shut * 32) / 32;
        if (step === stake.painted && stake.sprite.resolution === res) continue;
        stake.painted = step;
        paintStake(stake, step, res);
      }
    }
  }

  private rebuild(gates: GateInfo[], key: string): void {
    for (const list of this.stakes.values()) for (const stake of list) stake.sprite.destroy();
    this.stakes.clear();
    this.sceneKey = key;
    for (const gate of gates) {
      if (gate.bare) continue;   // 献祭坑的石柱：石柱自己就是样子，不立栅栏
      const across = gate.w >= gate.h;
      const length = across ? gate.w : gate.h;
      const count = Math.max(2, Math.round(length / STAKE_GAP));
      const list: Stake[] = [];
      for (let i = 0; i < count; i++) {
        const along = (i + 0.5) * (length / count);
        const x = across ? gate.x + along : gate.x + gate.w / 2;
        const y = across ? gate.y + gate.h / 2 + 4 : gate.y + along;
        const sprite = new CanvasSprite();
        sprite.position.set(x, y);
        sprite.zIndex = y;
        this.depth.addChild(sprite);
        list.push({ sprite, x, y, seed: hash(gate.id, i), painted: -1 });
      }
      this.stakes.set(gate.id, list);
    }
  }
}

// closedness 是门关上的程度：0 开着（沉下去）… 1 关着（立起来），开关途中按时间插值。
function closedness(gate: GateInfo, level: ClientLevel | null, now: number): number {
  if (!level) return 0;
  const shut = level.open.has(gate.id) ? 0 : 1;
  const since = now - (level.gateAt.get(gate.id) ?? -1e9);
  if (since >= GATE_MS) return shut;
  const t = easeOut(since / GATE_MS);
  return shut ? t : 1 - t;
}

function easeOut(t: number): number {
  return 1 - (1 - t) ** 3;
}

// paintStake 画一根木桩：shut 为 1 时整根立着，0 时只剩桩头。
function paintStake(stake: Stake, shut: number, res: number): void {
  const lean = ((stake.seed % 7) - 3) * 0.6;           // 每根略微歪一点
  const height = STUMP_H + (STAKE_H - STUMP_H) * shut * (0.86 + (stake.seed % 5) * 0.035);
  const box = [-STAKE_W - 4, -STAKE_H - 14, STAKE_W + 4, 8];
  stake.sprite.paint(box, res, (ctx) => {
    // 地上的影子和翻起来的土
    ctx.fillStyle = 'rgba(0,0,0,0.38)';
    ctx.beginPath();
    ctx.ellipse(0, 1, STAKE_W, 3.5, 0, 0, TAU);
    ctx.fill();
    ctx.fillStyle = '#3a2a1c';
    ctx.beginPath();
    ctx.ellipse(0, 0, STAKE_W * 0.8, 2.6, 0, 0, TAU);
    ctx.fill();
    const top = -height;
    const half = STAKE_W / 2;
    const tipX = lean;
    // 桩身：暗面 + 亮面，墨线描边
    ctx.beginPath();
    ctx.moveTo(-half, 0);
    ctx.lineTo(-half + lean * 0.7, top + 6);
    ctx.lineTo(tipX, top - (shut > 0.5 ? 8 : 0));
    ctx.lineTo(half + lean * 0.7, top + 6);
    ctx.lineTo(half, 0);
    ctx.closePath();
    ctx.fillStyle = '#4a321e';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#0d0805';
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-half + 1.5, -1);
    ctx.lineTo(-half + 1.5 + lean * 0.7, top + 6);
    ctx.lineTo(tipX - 0.5, top - (shut > 0.5 ? 6 : 0));
    ctx.lineTo(-0.5 + lean * 0.5, top + 6);
    ctx.lineTo(-0.5, -1);
    ctx.closePath();
    ctx.fillStyle = '#7a5634';
    ctx.fill();
    if (height < 20) return;
    // 铁箍
    const band = -height * 0.55;
    ctx.fillStyle = '#2a2a30';
    ctx.fillRect(-half - 0.5 + lean * 0.35, band - 2, STAKE_W + 1, 4);
    ctx.fillStyle = '#6a6a74';
    ctx.fillRect(-half - 0.5 + lean * 0.35, band - 2, STAKE_W + 1, 1.2);
    // 符文：一道发红的刻痕，门关严了才亮
    if (shut > 0.9) {
      const runeY = -height * 0.3;
      ctx.strokeStyle = '#ff6a2a';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(-2 + lean * 0.2, runeY - 4);
      ctx.lineTo(1.5 + lean * 0.2, runeY);
      ctx.lineTo(-1.5 + lean * 0.2, runeY + 4);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,120,50,0.35)';
      ctx.beginPath();
      ctx.arc(lean * 0.2, runeY, 4.5, 0, TAU);
      ctx.fill();
    }
  });
}

function hash(id: string, i: number): number {
  let h = 2166136261;
  for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return Math.abs(Math.imul(h ^ i, 2654435761)) % 997;
}

type GateBadgeKind = 'boon' | 'rare_boon' | 'gear' | 'heal' | 'boss' | 'exit';

interface GateBadge {
  kind: GateBadgeKind;
  label: string;
  color: string;
}

const SYMBOL_RE = /^[✦◈♥☠⌂◆⚔]/;

function resolveGateBadge(gate: GateInfo, room: RoomInfo | undefined): GateBadge | null {
  const raw = (gate.rewardHint || '').trim();
  if (raw) {
    const low = raw.toLowerCase();
    const hasSym = SYMBOL_RE.test(raw);
    if (raw.includes('首领') || low.includes('boss')) {
      return { kind: 'boss', label: low === 'boss' ? '☠ 首领' : hasSym ? raw : `☠ ${raw}`, color: '#ff5e52' };
    }
    if (raw.includes('出口') || low.includes('exit')) {
      return { kind: 'exit', label: low === 'exit' ? '⌂ 出口' : hasSym ? raw : `⌂ ${raw}`, color: '#ffd97d' };
    }
    if (raw.includes('稀有') || low.includes('rare')) {
      return { kind: 'rare_boon', label: low === 'rare' || low === 'rare_boon' ? '✦ 稀有祝福' : hasSym ? raw : `✦ ${raw}`, color: '#c77dff' };
    }
    if (raw.includes('祝福') || low.includes('boon')) {
      return { kind: 'boon', label: low === 'boon' ? '✦ 祝福 3选1' : hasSym ? raw : `✦ ${raw}`, color: '#ffb347' };
    }
    if (raw.includes('装备') || low.includes('gear')) {
      return { kind: 'gear', label: low === 'gear' ? '◈ 装备' : hasSym ? raw : `◈ ${raw}`, color: '#ffd06a' };
    }
    if (raw.includes('回复') || raw.includes('回血') || raw.includes('治疗') || low.includes('heal')) {
      return { kind: 'heal', label: low === 'heal' ? '♥ 回复' : hasSym ? raw : `♥ ${raw}`, color: '#7dffb0' };
    }
    return { kind: 'boon', label: hasSym ? raw : `✦ ${raw}`, color: '#ffd54a' };
  }
  if (!room) return null;
  if (room.boss) return { kind: 'boss', label: '☠ 首领', color: '#ff5e52' };
  if (room.id === 'r7' || (room.waves === 0 && !room.reward && room.title.includes('出口'))) {
    return { kind: 'exit', label: '⌂ 出口', color: '#ffd97d' };
  }
  if (room.reward === 'boon') return { kind: 'rare_boon', label: '✦ 稀有祝福', color: '#c77dff' };
  if (room.reward === 'gear') return { kind: 'gear', label: '◈ 装备', color: '#ffd06a' };
  if (room.reward === 'heal') return { kind: 'heal', label: '♥ 回复', color: '#7dffb0' };
  if (room.boonOffer) return { kind: 'boon', label: '✦ 祝福 3选1', color: '#ffb347' };
  return null;
}

// drawGateRewards 在叠加层（已经是世界坐标）上，给开着、通往未探索房间或出口的门画奖励徽章与中文标签。
export function drawGateRewards(
  ctx: CanvasRenderingContext2D, gates: GateInfo[], rooms: RoomInfo[], level: ClientLevel | null, now: number,
): void {
  if (!level) return;
  for (const gate of gates) {
    if (gate.key && !level.keys.has(gate.key)) drawLock(ctx, gate, now);
    if (gate.bare || !level.open.has(gate.id)) continue;
    const room = rooms.find((candidate) => candidate.id === gate.to);
    const badge = resolveGateBadge(gate, room);
    if (!badge) continue;
    const phase = room ? level.rooms.get(room.id)?.phase : undefined;
    if (room && phase !== 'idle' && !(badge.kind === 'exit' && phase !== 'skipped')) continue;

    const color = badge.color;
    const x = gate.x + gate.w / 2;
    const y = gate.y + gate.h / 2 - 76 + Math.sin(now / 420 + x) * 4;
    ctx.save();
    ctx.translate(x, y);
    // 底下一道柔和光柱连到门上
    const beam = ctx.createLinearGradient(0, 0, 0, 72);
    beam.addColorStop(0, color + '66');
    beam.addColorStop(1, color + '00');
    ctx.fillStyle = beam;
    ctx.fillRect(-3.5, 0, 7, 72);

    // 外圈发光晕
    const pulse = 0.7 + 0.3 * Math.sin(now / 360 + x);
    ctx.beginPath();
    ctx.arc(0, 0, 19, 0, TAU);
    ctx.fillStyle = color + (pulse > 0.85 ? '2b' : '1d');
    ctx.fill();

    // 暗漆八角徽章底 + 彩金描边
    drawOctagon(ctx, 16);
    ctx.fillStyle = 'rgba(9,6,12,0.94)';
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = color;
    ctx.stroke();

    // 内圈细线
    drawOctagon(ctx, 12.5);
    ctx.lineWidth = 0.9;
    ctx.strokeStyle = 'rgba(232,182,90,0.45)';
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    drawRewardGlyph(ctx, badge.kind);

    // 徽章下方：清晰可读的中文奖励铭牌
    ctx.font = `bold 12px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const textW = ctx.measureText(badge.label).width;
    const pillW = textW + 16;
    const pillH = 20;
    const pillY = 27;
    drawChamferRect(ctx, -pillW / 2, pillY - pillH / 2, pillW, pillH, 4);
    ctx.fillStyle = 'rgba(9,6,12,0.92)';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = color + 'cc';
    ctx.stroke();
    ctx.fillStyle = '#fbe9c0';
    ctx.fillText(badge.label, 0, pillY + 0.5);
    ctx.restore();
  }
}

function drawOctagon(ctx: CanvasRenderingContext2D, r: number): void {
  const k = r * 0.42;
  ctx.beginPath();
  ctx.moveTo(-k, -r);
  ctx.lineTo(k, -r);
  ctx.lineTo(r, -k);
  ctx.lineTo(r, k);
  ctx.lineTo(k, r);
  ctx.lineTo(-k, r);
  ctx.lineTo(-r, k);
  ctx.lineTo(-r, -k);
  ctx.closePath();
}

function drawChamferRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, cut: number): void {
  ctx.beginPath();
  ctx.moveTo(x + cut, y);
  ctx.lineTo(x + w - cut, y);
  ctx.lineTo(x + w, y + cut);
  ctx.lineTo(x + w, y + h - cut);
  ctx.lineTo(x + w - cut, y + h);
  ctx.lineTo(x + cut, y + h);
  ctx.lineTo(x, y + h - cut);
  ctx.lineTo(x, y + cut);
  ctx.closePath();
}

// drawLock 在要钥匙的门上画一把挂锁，下面写要哪把钥匙；拿到钥匙后不画。
function drawLock(ctx: CanvasRenderingContext2D, gate: GateInfo, now: number): void {
  const x = gate.x + gate.w / 2;
  const y = gate.y - 26 + Math.sin(now / 500) * 2;
  ctx.save();
  ctx.translate(x, y);
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#0b0710';
  ctx.beginPath();
  ctx.arc(0, -6, 6, Math.PI, 0);
  ctx.stroke();
  ctx.lineWidth = 1.8;
  ctx.strokeStyle = '#c9b27a';
  ctx.stroke();
  ctx.fillStyle = '#0b0710';
  ctx.fillRect(-9, -7, 18, 15);
  ctx.fillStyle = '#b8954a';
  ctx.fillRect(-7.5, -5.5, 15, 12);
  ctx.fillStyle = '#2a1a10';
  ctx.beginPath();
  ctx.arc(0, -1, 2, 0, TAU);
  ctx.fill();
  ctx.fillRect(-0.9, -1, 1.8, 4.5);
  ctx.font = `bold 12px ${DISPLAY}`;
  ctx.textAlign = 'center';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(8,4,10,0.9)';
  ctx.strokeText(`需要「${gate.key}」`, 0, 22);
  ctx.fillStyle = '#f0dca0';
  ctx.fillText(`需要「${gate.key}」`, 0, 22);
  ctx.restore();
}

function drawRewardGlyph(ctx: CanvasRenderingContext2D, kind: GateBadgeKind): void {
  ctx.beginPath();
  if (kind === 'heal') {
    ctx.rect(-2.4, -7.5, 4.8, 15);
    ctx.rect(-7.5, -2.4, 15, 4.8);
    ctx.fill();
  } else if (kind === 'gear') {
    // 菱形护符 / 武器徽记
    ctx.moveTo(0, -8.5);
    ctx.lineTo(7, 0);
    ctx.lineTo(0, 8.5);
    ctx.lineTo(-7, 0);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#09060c';
    ctx.beginPath();
    ctx.moveTo(0, -3.5);
    ctx.lineTo(3, 0);
    ctx.lineTo(0, 3.5);
    ctx.lineTo(-3, 0);
    ctx.closePath();
    ctx.fill();
  } else if (kind === 'boss') {
    // 简洁骷髅徽记
    ctx.arc(0, -1.5, 6.2, Math.PI, 0);
    ctx.lineTo(5.2, 4.5);
    ctx.lineTo(2.4, 4.5);
    ctx.lineTo(2.4, 7.5);
    ctx.lineTo(-2.4, 7.5);
    ctx.lineTo(-2.4, 4.5);
    ctx.lineTo(-5.2, 4.5);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#09060c';
    ctx.beginPath();
    ctx.arc(-2.4, -1, 1.5, 0, TAU);
    ctx.arc(2.4, -1, 1.5, 0, TAU);
    ctx.fill();
  } else if (kind === 'exit') {
    // 出口拱门
    ctx.lineWidth = 2.2;
    ctx.arc(0, -1, 5.5, Math.PI, 0);
    ctx.lineTo(5.5, 7);
    ctx.lineTo(-5.5, 7);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, 5);
    ctx.lineTo(0, -3);
    ctx.moveTo(-2.8, -0.5);
    ctx.lineTo(0, -3.5);
    ctx.lineTo(2.8, -0.5);
    ctx.stroke();
  } else {
    // 祝福 / 稀有祝福：四角星芒
    const outer = kind === 'rare_boon' ? 9.5 : 8.5;
    const inner = kind === 'rare_boon' ? 3.2 : 2.6;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU - Math.PI / 2;
      const r = i % 2 === 0 ? outer : inner;
      if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    ctx.closePath();
    ctx.fill();
  }
}
