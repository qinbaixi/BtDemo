// 场景音乐：程序化合成，跟着场景与关卡局面平滑切换段落。
//
//   主城  晨曦村庇护所：温暖柔和的垫音和竖琴分解和弦，从紧张的副本回来立刻放松下来
//   探索  副本安全/探索：低沉的持续音（根音 + 五度，慢慢呼吸）加稀疏拨弦，节拍慢
//   战斗  房间锁门打起来时：拨弦变密，加上低沉的鼓点
//   首领  附近有活着的首领时：节拍更快，鼓更重，多一层高处的不和谐长音
//
// 每一关一套音阶和音色（MOODS）：晨曦村是温暖 D 大调五声竖琴；黑松林道是 D 小调、木质的拨弦；
// 亡者地穴是 D 弗里几亚、骨头般干脆的拨弦，尾巴带一点回声（地穴里的回响）。
// 切换场景时先平滑淡出再切调性并淡入（交叉淡变），不会出现刺耳的生硬切换或滑音；过场期间由 transition.ts 轻压音量。

import { BOSS_MODELS } from '../feel/profiles';
import { gameNow } from '../game/clock';
import { SETTINGS } from '../game/settings';
import { posOf, state } from '../game/state';
import { musicOutput } from './engine';
import { Kit } from './kit';

type Section = 'quiet' | 'town' | 'explore' | 'fight' | 'boss';

interface Mood {
  id: string;
  root: number;        // 根音（Hz）
  scale: number[];     // 音阶（相对根音的半音数）
  pluck: OscillatorType;
  bpm: Record<Exclude<Section, 'quiet'>, number>;
  echo: number;        // 回声的反馈量（0 = 没有回声）
  warm?: boolean;      // true：使用温暖主城垫音与轻柔竖琴，不用紧张锯齿持续音
  level?: number;      // 该场景相对音量系数
}

const MOODS: Record<string, Mood> = {
  village: {
    id: 'village',
    root: 146.83, // D3：明亮温暖的庇护所调性
    scale: [0, 2, 4, 7, 9, 12, 14, 16], // D 大调五声 + 延展
    pluck: 'sine',
    bpm: { town: 54, explore: 54, fight: 54, boss: 54 },
    echo: 0.28,
    warm: true,
    level: 0.72,
  },
  wolf_trail: {
    id: 'wolf_trail',
    root: 73.42,
    scale: [0, 3, 5, 7, 10, 12, 15],
    pluck: 'triangle',
    bpm: { town: 66, explore: 66, fight: 96, boss: 118 },
    echo: 0.18,
    level: 1,
  },
  crypt: {
    id: 'crypt',
    root: 73.42,
    scale: [0, 1, 5, 7, 8, 12, 13],
    pluck: 'square',
    bpm: { town: 58, explore: 58, fight: 92, boss: 112 },
    echo: 0.38,
    level: 1,
  },
};
const DEFAULT_MOOD = MOODS.wolf_trail;

const LOOKAHEAD = 0.2;       // 提前多少秒排音符
const BOSS_RANGE = 620;      // 和首领血条同一个距离
const MUSIC_LEVEL = 0.8;
const CROSSFADE_SEC = 0.32;  // 换场景时先淡出这么久再切调性，避免生硬跳变

// 副本拨弦走向：音阶里的第几个音，-1 是休止。探索时只弹偶数拍，战斗时每拍都弹。
const PATTERN = [0, -1, 2, 3, -1, 2, 4, 3, 0, -1, 2, 5, 4, -1, 3, 2];
// 晨曦村庇护所竖琴：舒缓流动的分解和弦，留足呼吸感
const TOWN_PATTERN = [0, 3, 5, -1, 4, -1, 2, 3, 0, -1, 4, 6, 5, -1, 3, -1];

interface Rig {
  out: GainNode;          // 音乐总出口（音量 = 设置 × 段落淡入淡出）
  sceneFade: GainNode;    // 切场景交叉淡变专用增益
  transition: GainNode;   // 转场幕布压低音量用增益
  drone: GainNode;        // 副本持续音
  droneOscs: OscillatorNode[];
  pad: GainNode;          // 主城温暖垫音（正弦+三角柔光和弦）
  padOscs: OscillatorNode[];
  high: GainNode;         // 首领战高处的不和谐长音
  highOsc: OscillatorNode;
  drums: GainNode;        // 鼓的出口（战斗、首领时打开）
  notes: GainNode;        // 拨弦的出口（进回声）
  kit: Kit;
  drumKit: Kit;
  echo: GainNode;         // 回声的反馈
  mood: Mood;
}

let rig: Rig | null = null;
let section: Section = 'quiet';
let nextBeatAt = 0;      // AudioContext 的秒
let beat = 0;
let transitionDucked = false;
let pendingMood: Mood | null = null;
let swapAt = 0;          // 切场景淡出完成后真正切调性的 AudioContext 时刻

// setMusicTransitionDuck 由 ui/transition.ts 调用：过场幕布合上时轻柔压低音乐，揭幕时平滑淡入。
export function setMusicTransitionDuck(ducked: boolean): void {
  transitionDucked = ducked;
  if (!rig) return;
  const output = musicOutput();
  if (!output) return;
  const t = output.ctx.currentTime;
  rig.transition.gain.setTargetAtTime(ducked ? 0.16 : 1, t, ducked ? 0.18 : 0.55);
}

// updateMusic 每帧调用：判断现在是哪一段，平滑交叉淡变场景情绪，调各层音量，把接下来的音符排进时间线。
export function updateMusic(): void {
  const output = musicOutput();
  if (!output) return;
  const { ctx } = output;
  const now = ctx.currentTime;
  const wantMood = moodForCurrentScene();

  if (!rig) {
    rig = buildRig(ctx, output.bus, output.noise, wantMood);
    rig.transition.gain.setValueAtTime(transitionDucked ? 0.16 : 1, now);
  }

  // 场景调性发生变化：先平滑淡出 sceneFade，等淡到很轻再无声切调性、重新淡入，消除生硬切断与怪异滑音
  if (wantMood !== rig.mood && wantMood !== pendingMood) {
    pendingMood = wantMood;
    swapAt = now + (section === 'quiet' ? 0.02 : CROSSFADE_SEC);
    rig.sceneFade.gain.setTargetAtTime(0.001, now, 0.12);
  }
  if (pendingMood && now >= swapAt) {
    retune(rig, pendingMood, now);
    pendingMood = null;
    beat = 0;
    nextBeatAt = now + 0.12;
  }
  if (!pendingMood) {
    rig.sceneFade.gain.setTargetAtTime(1, now, 0.55);
  }

  rig.transition.gain.setTargetAtTime(transitionDucked ? 0.16 : 1, now, transitionDucked ? 0.18 : 0.55);

  const next = currentSection();
  if (next !== section) {
    section = next;
    if (nextBeatAt < now) nextBeatAt = now + 0.08;
  }

  const playing = section !== 'quiet';
  const town = section === 'town';
  const targetOut = playing ? MUSIC_LEVEL * SETTINGS.music * (rig.mood.level ?? 1) : 0;
  rig.out.gain.setTargetAtTime(targetOut, now, playing ? 1.0 : 0.7);
  rig.drone.gain.setTargetAtTime(playing && !town ? (section === 'explore' ? 0.05 : 0.07) : 0, now, 1.2);
  rig.pad.gain.setTargetAtTime(town ? 0.065 : 0, now, 1.3);
  rig.drums.gain.setTargetAtTime(section === 'fight' ? 0.5 : section === 'boss' ? 0.8 : 0, now, 0.6);
  rig.high.gain.setTargetAtTime(section === 'boss' ? 0.012 : 0, now, 2);

  // 正在切场景淡出时先不排新音符，等调性切好再轻柔起音
  if (!playing || pendingMood) return;
  const bpm = rig.mood.bpm[section as Exclude<Section, 'quiet'>];
  const step = 60 / bpm / 2;   // 八分音符
  while (nextBeatAt < now + LOOKAHEAD) {
    playBeat(rig, nextBeatAt, beat, step);
    nextBeatAt += step;
    beat++;
  }
}

function moodForCurrentScene(): Mood {
  const scene = state.scene;
  if (!scene) return DEFAULT_MOOD;
  if (MOODS[scene.id]) return MOODS[scene.id];
  if (scene.town) return MOODS.village;
  return DEFAULT_MOOD;
}

// currentSection 是现在该放哪一段：主城放温暖庇护所音乐；野外荒野留给环境声；副本按探索/战斗/首领切换。
function currentSection(): Section {
  const scene = state.scene;
  if (!scene) return 'quiet';
  if (scene.town || scene.id === 'village') return 'town';
  if (!scene.dungeon) return 'quiet';
  const me = state.ents.get(state.myId);
  if (me) {
    const now = gameNow();
    const mine = posOf(me, now);
    for (const entity of state.ents.values()) {
      if (entity.dead || !BOSS_MODELS.has(entity.model)) continue;
      const at = posOf(entity, now);
      if (Math.hypot(at.x - mine.x, at.y - mine.y) < BOSS_RANGE) return 'boss';
    }
  }
  const fighting = state.level && [...state.level.rooms.values()].some((room) => room.phase === 'fight');
  return fighting ? 'fight' : 'explore';
}

// playBeat 排第 index 个八分音符：主城竖琴 / 副本拨弦与鼓。
function playBeat(rig: Rig, t: number, index: number, step: number): void {
  const mood = rig.mood;
  if (section === 'town') {
    const slot = TOWN_PATTERN[index % TOWN_PATTERN.length];
    if (slot >= 0) {
      // 柔和的庇护所竖琴：高八度清亮正弦 + 淡淡的暖三角泛音
      const frequency = mood.root * 2 * Math.pow(2, mood.scale[slot % mood.scale.length] / 12);
      const accent = index % 8 === 0 ? 1 : index % 4 === 0 ? 0.8 : 0.58;
      rig.kit.tone(t, 'sine', frequency, frequency * 0.998, step * 3.1, 0.055 * accent, 0.012);
      rig.kit.tone(t, 'triangle', frequency * 2, frequency * 2, step * 1.4, 0.014 * accent, 0.008);
      if (index % 8 === 0) {
        // 每小节首拍轻轻垫一个低八度根音暖共鸣
        rig.kit.tone(t, 'sine', mood.root, mood.root, step * 4.5, 0.048, 0.04);
      }
    }
    return;
  }

  const slot = PATTERN[index % PATTERN.length];
  const sparse = section === 'explore' && index % 2 === 1;
  if (slot >= 0 && !sparse) {
    const octave = section === 'boss' && index % 8 === 6 ? 2 : 1;
    const frequency = mood.root * 2 * octave * Math.pow(2, mood.scale[slot % mood.scale.length] / 12);
    const accent = index % 4 === 0 ? 1 : 0.7;
    rig.kit.tone(t, mood.pluck, frequency, frequency * 0.995, step * 1.6, 0.06 * accent, 0.004);
    // 拨弦下面垫一个低八度的软音，声音厚一点
    rig.kit.tone(t, 'sine', frequency / 2, frequency / 2, step * 2.2, 0.05 * accent, 0.01);
  }
  if (section === 'explore') return;
  // 鼓：一小节八拍，第 1、5 拍重鼓，首领段第 7 拍再补一下；中间是轻的沙沙声
  const bar = index % 8;
  if (bar === 0 || bar === 4 || (section === 'boss' && bar === 7)) {
    rig.drumKit.tone(t, 'sine', 120, 42, 0.32, bar === 0 ? 0.9 : 0.65, 0.002);
    rig.drumKit.noise(t, 0.12, 'lowpass', 900, 200, 0.7, 0.25, 0.002);
  } else if (section === 'boss' || bar % 2 === 0) {
    rig.drumKit.noise(t, 0.04, 'highpass', 5000, 4000, 0.7, section === 'boss' ? 0.08 : 0.05, 0.001);
  }
}

// buildRig 搭好音乐的各层：主城暖垫音、副本持续音、首领长音、拨弦（带回声）和鼓。
function buildRig(ctx: AudioContext, bus: GainNode, noise: AudioBuffer, initialMood: Mood): Rig {
  const out = ctx.createGain();
  out.gain.value = 0;
  const sceneFade = ctx.createGain();
  sceneFade.gain.value = 1;
  const transition = ctx.createGain();
  transition.gain.value = 1;
  out.connect(sceneFade);
  sceneFade.connect(transition);
  transition.connect(bus);

  // 副本持续音：根音和五度两组略微走调的锯齿波，接一个慢慢开合的低通
  const drone = ctx.createGain();
  drone.gain.value = 0;
  const droneFilter = ctx.createBiquadFilter();
  droneFilter.type = 'lowpass';
  droneFilter.frequency.value = 260;
  droneFilter.Q.value = 2;
  const breath = ctx.createOscillator();
  const breathDepth = ctx.createGain();
  breath.frequency.value = 0.07;
  breathDepth.gain.value = 120;
  breath.connect(breathDepth);
  breathDepth.connect(droneFilter.frequency);
  breath.start();
  const droneOscs = [1, 1.004, 1.5, 1.497].map((ratio) => {
    const oscillator = ctx.createOscillator();
    oscillator.type = 'sawtooth';
    oscillator.frequency.value = initialMood.root * ratio;
    oscillator.connect(droneFilter);
    oscillator.start();
    return oscillator;
  });
  droneFilter.connect(drone);
  drone.connect(out);

  // 主城温暖垫音：根音、五度与大九度正弦/三角柔音，过低通缓慢呼吸
  const pad = ctx.createGain();
  pad.gain.value = 0;
  const padFilter = ctx.createBiquadFilter();
  padFilter.type = 'lowpass';
  padFilter.frequency.value = 540;
  padFilter.Q.value = 0.7;
  const padBreath = ctx.createOscillator();
  const padDepth = ctx.createGain();
  padBreath.frequency.value = 0.09;
  padDepth.gain.value = 140;
  padBreath.connect(padDepth);
  padDepth.connect(padFilter.frequency);
  padBreath.start();
  const padRatios: [number, OscillatorType][] = [
    [1, 'sine'],
    [1.5, 'sine'],
    [2.002, 'triangle'],
    [2.25, 'sine'], // 温暖的九度色彩
  ];
  const padOscs = padRatios.map(([ratio, type]) => {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = MOODS.village.root * ratio;
    osc.connect(padFilter);
    osc.start();
    return osc;
  });
  padFilter.connect(pad);
  pad.connect(out);

  // 首领段的高处长音：比根音高一个小二度的五个八度，很轻，听起来让人不安
  const high = ctx.createGain();
  high.gain.value = 0;
  const highOsc = ctx.createOscillator();
  highOsc.type = 'sine';
  highOsc.frequency.value = initialMood.root * 16 * Math.pow(2, 1 / 12);
  highOsc.connect(high);
  highOsc.start();
  high.connect(out);

  // 拨弦接回声：延迟 3/8 拍左右，反馈量看这一关（地穴里回声长、主城轻柔温暖）
  const notes = ctx.createGain();
  notes.connect(out);
  const delay = ctx.createDelay(1);
  delay.delayTime.value = 0.39;
  const echo = ctx.createGain();
  echo.gain.value = initialMood.echo;
  const echoTone = ctx.createBiquadFilter();
  echoTone.type = 'lowpass';
  echoTone.frequency.value = 1800;
  notes.connect(delay);
  delay.connect(echoTone);
  echoTone.connect(echo);
  echo.connect(delay);
  echo.connect(out);

  const drums = ctx.createGain();
  drums.gain.value = 0;
  drums.connect(out);

  return {
    out,
    sceneFade,
    transition,
    drone,
    droneOscs,
    pad,
    padOscs,
    high,
    highOsc,
    drums,
    notes,
    kit: new Kit(ctx, notes, null, noise),
    drumKit: new Kit(ctx, drums, null, noise),
    echo,
    mood: initialMood,
  };
}

// retune 换一关的音阶和回声（在 sceneFade 淡出谷底瞬间完成切换，随后重新淡入）。
function retune(rig: Rig, mood: Mood, t: number): void {
  rig.mood = mood;
  [1, 1.004, 1.5, 1.497].forEach((ratio, index) => rig.droneOscs[index].frequency.setValueAtTime(mood.root * ratio, t));
  [1, 1.5, 2.002, 2.25].forEach((ratio, index) => rig.padOscs[index].frequency.setValueAtTime(mood.root * ratio, t));
  rig.highOsc.frequency.setValueAtTime(mood.root * 16 * Math.pow(2, 1 / 12), t);
  rig.echo.gain.setTargetAtTime(mood.echo, t, 0.25);
}
