package combat

import (
	"math"
	"slices"

	"google.golang.org/protobuf/proto"

	"github.com/qinbaixi/BtDemo/internal/config"
	"github.com/qinbaixi/BtDemo/internal/game/core"
	"github.com/qinbaixi/BtDemo/internal/pb"
)

// 肉鸽祝福与流派羁绊触发事件使用的 proc 名称（写入 Event.proc，供客户端飘字、特效与音效识别）。
const (
	ProcChainLightning = "chain_lightning"
	ProcFlameNova      = "flame_nova"
	ProcFrostNova      = "frost_nova"
	ProcParryNova      = "parry_nova"
	ProcKillHeal       = "kill_heal"
	ProcKillCDR        = "kill_cdr"
	ProcRoomShield     = "room_shield"
)

const (
	roomShieldBuffName = "入房护盾"
	// roomShieldDuration 足够覆盖单场战斗房间，护盾被打破时会由 absorb 自动移除。
	roomShieldDuration config.Millis = 60000
)

// dashFrostDebuff 是「霜影步」位移寒霜新星附加的减速状态，与冰冻特效同名以便互相刷新。
var dashFrostDebuff = &config.Buff{
	Name:     config.ChillBuffName,
	Duration: 2500,
	SpeedPct: -3500,
	Look:     "frost",
}

// GrantRoomShield 按玩家当前祝福与羁绊的 RoomShieldPct 授予入房吸收护盾，
// 护盾量 > 0 时发出带 proc="room_shield" 的 CAST 反馈事件（同步护盾特效、音效与飘字）。
func GrantRoomShield(s *core.State, e *core.Entity) {
	if s == nil || s.Cfg == nil || e == nil || !e.Alive() || len(e.RunBoons) == 0 {
		return
	}
	mods := core.ComputeBoonMods(e, &s.Cfg.Roguelike)
	if mods.RoomShieldPct <= 0 {
		return
	}
	absorb := config.ScaleBasisPoints(e.Attr.MaxHP, mods.RoomShieldPct)
	if absorb <= 0 {
		return
	}
	filterBuffs(e, func(buff *core.Buff) bool {
		return buff.Cfg == nil || buff.Cfg.Name != roomShieldBuffName
	})
	cfg := &config.Buff{
		Name:      roomShieldBuffName,
		Duration:  roomShieldDuration,
		ShieldPct: mods.RoomShieldPct,
	}
	e.Buffs = append(e.Buffs, &core.Buff{
		Cfg:    cfg,
		Until:  s.Now() + cfg.Duration,
		Absorb: absorb,
	})
	e.MarkDirty(core.DirtyShield | core.DirtyLooks)
	s.Events.Emit(
		e,
		&core.Event{
			Kind:  pb.EventKind_CAST.Enum(),
			Src:   core.I32(e.ID),
			Dst:   core.I32(e.ID),
			Fx:    proto.String(ProcRoomShield),
			Proc:  proto.String(ProcRoomShield),
			Dur:   core.I32(int(cfg.Duration)),
			Value: core.I32(absorb),
		},
	)
}

// GrantRoomShield 是包级函数 GrantRoomShield 的系统方法包装。
func (sys *System) GrantRoomShield(entity *core.Entity) {
	GrantRoomShield(sys.state, entity)
}

func (sys *System) roguelikeCfg() *config.Roguelike {
	if sys.state == nil || sys.state.Cfg == nil {
		return nil
	}
	return &sys.state.Cfg.Roguelike
}

// boonMods 返回 entity 的局内祝福与羁绊汇总；没有任何局内祝福时直接返回零值。
func (sys *System) boonMods(entity *core.Entity) core.BoonMods {
	if entity == nil || len(entity.RunBoons) == 0 {
		return core.BoonMods{}
	}
	return core.ComputeBoonMods(entity, sys.roguelikeCfg())
}

// isChilled 报告 entity 当前是否处于寒霜 / 冰冻减益下。
func isChilled(entity *core.Entity) bool {
	for _, buff := range entity.Buffs {
		if buff.Cfg != nil && (buff.Cfg.Look == "frost" || buff.Cfg.Name == config.ChillBuffName) {
			return true
		}
	}
	return false
}

// applyBoonDamageMods 将攻击者局内祝福与羁绊的附加法伤、全伤、碎冰、斩杀与狂战增伤应用到未暴击的 dmg 上。
// 当攻击者没有任何局内祝福时不做任何修改。
func (sys *System) applyBoonDamageMods(src, dst *core.Entity, dmg float64) float64 {
	if len(src.RunBoons) == 0 {
		return dmg
	}
	mods := sys.boonMods(src)
	if mods.BonusMagic > 0 {
		dmg += fraction(src.Attr.MAtk, mods.BonusMagic) * mitigation(dst.Attr.MDef)
	}
	bonusPct := mods.DmgPct
	if mods.VsChilledPct > 0 && isChilled(dst) {
		bonusPct += mods.VsChilledPct
	}
	if mods.ExecutePct > 0 && dst.Attr.MaxHP > 0 && dst.HP*100 < dst.Attr.MaxHP*35 {
		bonusPct += mods.ExecutePct
	}
	if mods.BerserkPct > 0 && src.Attr.MaxHP > 0 && src.HP < src.Attr.MaxHP {
		missingBP := (src.Attr.MaxHP - max(0, src.HP)) * config.OneHundredPercent / src.Attr.MaxHP
		bonusPct += config.ScaleBasisPoints(mods.BerserkPct, missingBP)
	}
	if bonusPct != 0 {
		dmg = dmg * float64(max(0, config.OneHundredPercent+bonusPct)) / config.OneHundredPercent
	}
	return dmg
}

// chainLightning 在玩家非特效命中时按 State.Luck 判定触发闪电链：
// 向主目标周围 ChainRange 内最近的至多 ChainTargets 个存活敌对目标弹射法术伤害，
// 直接走 sys.damage(..., ProcChainLightning)，严格不触发连锁特效。
func (sys *System) chainLightning(src, primary *core.Entity, mods *core.BoonMods) {
	if !src.Alive() || src.Kind != core.KindPlayer ||
		mods.ChainChance <= 0 || mods.ChainRatio <= 0 || mods.ChainTargets <= 0 || mods.ChainRange <= 0 {
		return
	}
	if !sys.state.Lucky(mods.ChainChance) {
		return
	}
	type candidate struct {
		entity *core.Entity
		dist   float64
	}
	var pool []candidate
	searchRadius := float64(mods.ChainRange) + primary.Radius + core.MaxRadius
	sys.grid.InRange(primary.X, primary.Y, searchRadius, func(other *core.Entity) {
		if other == primary || !other.Alive() || !sys.state.Hostile(src, other) {
			return
		}
		dist := core.EdgeDist(primary, other)
		if dist <= float64(mods.ChainRange) {
			pool = append(pool, candidate{entity: other, dist: dist})
		}
	})
	if len(pool) == 0 {
		return
	}
	slices.SortFunc(pool, func(a, b candidate) int {
		if a.dist != b.dist {
			if a.dist < b.dist {
				return -1
			}
			return 1
		}
		return a.entity.ID - b.entity.ID
	})
	limit := min(mods.ChainTargets, len(pool))
	power := max(src.Attr.Atk, src.Attr.MAtk)
	prevX, prevY := primary.X, primary.Y
	for i := range limit {
		if !src.Alive() {
			break
		}
		target := pool[i].entity
		if !target.Alive() {
			continue
		}
		sys.state.Events.Emit(
			target,
			&core.Event{
				Kind: pb.EventKind_CAST.Enum(),
				Src:  core.I32(src.ID),
				Dst:  core.I32(target.ID),
				Fx:   proto.String("lightning"),
				Proc: proto.String(ProcChainLightning),
				X:    core.FloorI32(prevX),
				Y:    core.FloorI32(prevY),
				Tx:   core.FloorI32(target.X),
				Ty:   core.FloorI32(target.Y),
			},
		)
		raw := fraction(power, mods.ChainRatio) * mitigation(target.Attr.MDef)
		if mods.DmgPct != 0 {
			raw = raw * float64(max(0, config.OneHundredPercent+mods.DmgPct)) / config.OneHundredPercent
		}
		dmg := max(1, int(math.Floor(raw)))
		sys.damage(src, target, dmg, false, "", ProcChainLightning)
		prevX, prevY = target.X, target.Y
	}
}

// triggerAoENova 在 (centerX, centerY) 处对半径 radius 内的存活敌对目标造成一次特效范围伤害（不触发连锁特效）。
// physical 为 true 时按目标物防减免，否则按法防减免；debuff 非空时对未免疫且存活的目标附加该减益。
func (sys *System) triggerAoENova(
	src *core.Entity,
	centerX, centerY float64,
	radius int,
	ratio config.BasisPoints,
	dmgPct config.BasisPoints,
	physical bool,
	proc string,
	exclude *core.Entity,
	debuff *config.Buff,
) {
	if !src.Alive() || radius <= 0 || ratio <= 0 {
		return
	}
	sys.state.Events.Emit(
		src,
		&core.Event{
			Kind:   pb.EventKind_CAST.Enum(),
			Src:    core.I32(src.ID),
			Fx:     proto.String(proc),
			Proc:   proto.String(proc),
			X:      core.FloorI32(centerX),
			Y:      core.FloorI32(centerY),
			Radius: core.I32(radius),
		},
	)
	var victims []*core.Entity
	sys.grid.InRange(centerX, centerY, float64(radius+core.MaxRadius), func(other *core.Entity) {
		if other == exclude || !other.Alive() || !sys.state.Hostile(src, other) {
			return
		}
		if math.Max(0, math.Hypot(other.X-centerX, other.Y-centerY)-other.Radius) <= float64(radius) {
			victims = append(victims, other)
		}
	})
	if len(victims) == 0 {
		return
	}
	slices.SortFunc(victims, func(left, right *core.Entity) int { return left.ID - right.ID })
	power := max(src.Attr.Atk, src.Attr.MAtk)
	for _, victim := range victims {
		if !src.Alive() {
			break
		}
		if !victim.Alive() {
			continue
		}
		def := victim.Attr.MDef
		if physical {
			def = victim.Attr.Def
		}
		raw := fraction(power, ratio) * mitigation(def)
		if dmgPct != 0 {
			raw = raw * float64(max(0, config.OneHundredPercent+dmgPct)) / config.OneHundredPercent
		}
		dmg := max(1, int(math.Floor(raw)))
		result := sys.damage(src, victim, dmg, false, "", proc)
		if !result.immune && result.outcome != pb.HitResult_PARRY && victim.Alive() && debuff != nil {
			ev := sys.addBuff(victim, debuff)
			ev.Proc = proto.String(config.EffectChill)
		}
	}
}

// shaveCooldowns 将 entity 所有正在冷却中的技能剩余时间缩减 shave 毫秒，返回是否至少缩短了 1 个技能冷却。
func (sys *System) shaveCooldowns(entity *core.Entity, shave config.Millis) bool {
	if shave <= 0 || len(entity.Cooldowns) == 0 {
		return false
	}
	now := sys.state.Now()
	shaved := false
	for skillID, readyAt := range entity.Cooldowns {
		if readyAt <= now {
			continue
		}
		shaved = true
		if readyAt-shave <= now {
			delete(entity.Cooldowns, skillID)
		} else {
			entity.Cooldowns[skillID] = readyAt - shave
		}
	}
	return shaved
}

// onKill 在实体死亡时更新副本击杀 / 阵亡计数，并触发击杀者（含宠物归属的主人）的击杀类祝福效果。
// fromProc 为 true 时不触发烈焰爆葬（KillNova），避免特效击杀连锁引爆。
func (sys *System) onKill(victim, killer *core.Entity, fromProc bool) {
	if sys.state.Level.InDungeon() {
		switch victim.Kind {
		case core.KindMonster:
			sys.state.Level.Kills++
			sys.state.Level.Version++
		case core.KindPlayer:
			sys.state.Level.Deaths++
			sys.state.Level.Version++
		}
	}
	if killer == nil || !killer.Alive() || killer.Kind != core.KindPlayer ||
		victim.Kind != core.KindMonster || len(killer.RunBoons) == 0 {
		return
	}
	mods := sys.boonMods(killer)
	if mods.KillHealPct > 0 {
		sys.heal(killer, config.ScaleBasisPoints(killer.Attr.MaxHP, mods.KillHealPct), ProcKillHeal)
	}
	if mods.KillCDRMs > 0 && sys.shaveCooldowns(killer, mods.KillCDRMs) {
		sys.state.Events.Emit(
			killer,
			&core.Event{
				Kind: pb.EventKind_CAST.Enum(),
				Src:  core.I32(killer.ID),
				Dst:  core.I32(killer.ID),
				Fx:   proto.String(ProcKillCDR),
				Proc: proto.String(ProcKillCDR),
			},
		)
	}
	if !fromProc && mods.KillNovaRatio > 0 && mods.KillNovaRadius > 0 {
		sys.triggerAoENova(
			killer,
			victim.X,
			victim.Y,
			mods.KillNovaRadius,
			mods.KillNovaRatio,
			mods.DmgPct,
			false,
			ProcFlameNova,
			victim,
			nil,
		)
	}
}

// onDash 在玩家施放位移 / 冲锋技能后触发踏火瞬步与霜影步的落点新星爆发（特效伤害，不连锁）。
func (sys *System) onDash(entity *core.Entity) {
	if entity == nil || !entity.Alive() || entity.Kind != core.KindPlayer || len(entity.RunBoons) == 0 {
		return
	}
	mods := sys.boonMods(entity)
	if mods.DashFlameRatio > 0 && mods.DashFlameRadius > 0 {
		sys.triggerAoENova(
			entity,
			entity.X,
			entity.Y,
			mods.DashFlameRadius,
			mods.DashFlameRatio,
			mods.DmgPct,
			false,
			ProcFlameNova,
			nil,
			nil,
		)
	}
	if mods.DashFrostRatio > 0 && mods.DashFrostRadius > 0 {
		sys.triggerAoENova(
			entity,
			entity.X,
			entity.Y,
			mods.DashFrostRadius,
			mods.DashFrostRatio,
			mods.DmgPct,
			false,
			ProcFrostNova,
			nil,
			dashFrostDebuff,
		)
	}
}

// onParry 在玩家完成完美格挡时触发弹反震荡波（铁壁 4 层倍率翻倍）与冷却缩减。
func (sys *System) onParry(blocker *core.Entity) {
	if blocker == nil || !blocker.Alive() || blocker.Kind != core.KindPlayer || len(blocker.RunBoons) == 0 {
		return
	}
	mods := sys.boonMods(blocker)
	if mods.ParryCDRMs > 0 {
		sys.shaveCooldowns(blocker, mods.ParryCDRMs)
	}
	if mods.ParryNovaRatio > 0 && mods.ParryNovaRadius > 0 {
		ratio := mods.ParryNovaRatio
		if mods.BulwarkTier >= 4 {
			ratio *= 2
		}
		sys.triggerAoENova(
			blocker,
			blocker.X,
			blocker.Y,
			mods.ParryNovaRadius,
			ratio,
			mods.DmgPct,
			true,
			ProcParryNova,
			nil,
			nil,
		)
	}
}
