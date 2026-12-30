package combat

import (
	"math"

	"google.golang.org/protobuf/proto"

	"github.com/qinbaixi/BtDemo/internal/config"
	"github.com/qinbaixi/BtDemo/internal/game/core"
	"github.com/qinbaixi/BtDemo/internal/pb"
)

// 装备特效在战斗里的效果。特效的种类和参数见 config.ItemEffect；有概率的特效用 State.Luck 掷骰子。
// 触发时发的事件带 Event.proc = 特效名，客户端据此飘字和放特效。
// 特效自己造成的伤害走 damage，不再调用 afterHit，所以特效之间不会连锁（反伤不会再被反伤）。

// afterHit 在技能 skill 的一次命中（没被免疫）结算完之后，触发攻击者 src 和受击者 dst 的装备与祝福特效。
func (sys *System) afterHit(src, dst *core.Entity, skill *config.Skill, result damageResult) {
	srcMods := sys.boonMods(src)
	// 攻击者的特效
	if result.taken > 0 && src.Alive() {
		for _, effect := range src.Effects(config.EffectLifesteal) {
			sys.heal(src, config.ScaleBasisPoints(result.taken, effect.Pct), config.EffectLifesteal)
		}
		boonLifesteal := srcMods.LifestealBonus
		for i := range srcMods.Effects {
			if srcMods.Effects[i].Kind == config.EffectLifesteal {
				boonLifesteal += srcMods.Effects[i].Pct
			}
		}
		if boonLifesteal > 0 {
			sys.heal(src, config.ScaleBasisPoints(result.taken, boonLifesteal), config.EffectLifesteal)
		}
	}
	// 被完美格挡弹开的一下什么都没打着：攻击者的点燃、冰冻、多重射击、闪电链都不触发
	parried := result.outcome == pb.HitResult_PARRY
	if dst.Alive() && !parried {
		hadIgnite := false
		for _, effect := range src.Effects(config.EffectIgnite) {
			hadIgnite = true
			chance := min(config.OneHundredPercent, effect.Chance+srcMods.IgniteChanceBonus)
			ratio := effect.Ratio + srcMods.IgniteRatioBonus
			if dst.Alive() && sys.state.Lucky(chance) {
				sys.igniteWithRatio(src, dst, skill, src.Attr.Atk, ratio)
			}
		}
		for i := range srcMods.Effects {
			effect := &srcMods.Effects[i]
			if effect.Kind != config.EffectIgnite {
				continue
			}
			hadIgnite = true
			chance := min(config.OneHundredPercent, effect.Chance+srcMods.IgniteChanceBonus)
			ratio := effect.Ratio + srcMods.IgniteRatioBonus
			if dst.Alive() && sys.state.Lucky(chance) {
				sys.igniteWithRatio(src, dst, skill, max(src.Attr.Atk, src.Attr.MAtk), ratio)
			}
		}
		if !hadIgnite && srcMods.IgniteChanceBonus > 0 && srcMods.IgniteRatioBonus > 0 {
			if dst.Alive() && sys.state.Lucky(srcMods.IgniteChanceBonus) {
				sys.igniteWithRatio(src, dst, skill, max(src.Attr.Atk, src.Attr.MAtk), srcMods.IgniteRatioBonus)
			}
		}
		for _, effect := range src.Effects(config.EffectChill) {
			if dst.Alive() && sys.state.Lucky(effect.Chance) {
				event := sys.addBuff(dst, effect.Debuff)
				event.Proc = proto.String(config.EffectChill)
			}
		}
		for i := range srcMods.Effects {
			effect := &srcMods.Effects[i]
			if effect.Kind != config.EffectChill || effect.Debuff == nil {
				continue
			}
			if dst.Alive() && sys.state.Lucky(effect.Chance) {
				event := sys.addBuff(dst, effect.Debuff)
				event.Proc = proto.String(config.EffectChill)
			}
		}
	}
	if !parried && src.Alive() && srcMods.ChainChance > 0 {
		sys.chainLightning(src, dst, &srcMods)
	}
	if len(src.Skills) > 0 && src.Skills[0] == skill && !parried {
		for _, effect := range src.Effects(config.EffectMultishot) {
			if src.Alive() && sys.state.Lucky(effect.Chance) {
				sys.multishot(src, dst, skill)
			}
		}
		for i := range srcMods.Effects {
			effect := &srcMods.Effects[i]
			if effect.Kind != config.EffectMultishot {
				continue
			}
			if src.Alive() && sys.state.Lucky(effect.Chance) {
				sys.multishot(src, dst, skill)
			}
		}
	}
	// 受击者的特效
	if !dst.Alive() {
		return
	}
	dstMods := sys.boonMods(dst)
	if result.blocked > 0 {
		for _, effect := range dst.Effects(config.EffectBlockHeal) {
			sys.heal(dst, config.ScaleBasisPoints(dst.Attr.MaxHP, effect.Pct), config.EffectBlockHeal)
		}
		boonBlockHeal := 0
		for i := range dstMods.Effects {
			if dstMods.Effects[i].Kind == config.EffectBlockHeal {
				boonBlockHeal += dstMods.Effects[i].Pct
			}
		}
		if boonBlockHeal > 0 {
			sys.heal(dst, config.ScaleBasisPoints(dst.Attr.MaxHP, boonBlockHeal), config.EffectBlockHeal)
		}
	}
	if result.taken > 0 && src.Alive() && core.EdgeDist(src, dst) <= config.ThornsRange {
		for _, effect := range dst.Effects(config.EffectThorns) {
			if src.Alive() {
				sys.thorns(dst, src, result.taken, effect)
			}
		}
		boonThorns := 0
		for i := range dstMods.Effects {
			if dstMods.Effects[i].Kind == config.EffectThorns {
				boonThorns += dstMods.Effects[i].Pct
			}
		}
		if boonThorns > 0 && src.Alive() {
			sys.thornsPct(dst, src, result.taken, boonThorns)
		}
	}
}

// ignite 让 src 对 dst 追加一次 攻击 × ratio / 10000 的魔法伤害（按 dst 的法术防御减免，向下取整，最少 1）。
func (sys *System) ignite(
	src, dst *core.Entity,
	skill *config.Skill,
	effect *config.ItemEffect,
) {
	sys.igniteWithRatio(src, dst, skill, src.Attr.Atk, effect.Ratio)
}

func (sys *System) igniteWithRatio(
	src, dst *core.Entity,
	skill *config.Skill,
	power int,
	ratio config.BasisPoints,
) {
	amount := max(1, int(math.Floor(fraction(power, ratio)*mitigation(dst.Attr.MDef))))
	sys.damage(src, dst, amount, false, skill.ID, config.EffectIgnite)
}

// multishot 在普攻 skill 命中 dst 之后再射一箭：目标是射程内（边缘距离）离 src 最近的另一个敌人，
// 没有就再射 dst（dst 已经死了就不射）。先发 CAST（fx arrow），再按普攻正常算伤害。
func (sys *System) multishot(src, dst *core.Entity, skill *config.Skill) {
	var target *core.Entity
	bestDist := math.Inf(1)
	sys.grid.InRange(
		src.X,
		src.Y,
		float64(skill.Range)+src.Radius+core.MaxRadius,
		func(other *core.Entity) {
			if other == dst || !other.Alive() || !sys.state.Hostile(src, other) {
				return
			}
			dist := core.EdgeDist(src, other)
			if dist > float64(skill.Range) {
				return
			}
			// 距离相同时取 ID 小的，结果不依赖遍历顺序
			if dist < bestDist || dist == bestDist && other.ID < target.ID {
				target, bestDist = other, dist
			}
		},
	)
	if target == nil {
		if !dst.Alive() {
			return
		}
		target = dst
	}
	event := castEvent(src, target, skill)
	event.Fx = proto.String("arrow")
	event.Proc = proto.String(config.EffectMultishot)
	sys.state.Events.Emit(src, event)
	dmg, crit := sys.CalcDamage(src, target, skill)
	sys.damage(src, target, dmg, crit, skill.ID, config.EffectMultishot)
}

// thorns 让 owner 把受到的 taken 点伤害按 pct 反弹给攻击者 attacker
// （物理伤害，按 attacker 的防御减免，向下取整，最少 1）。
func (sys *System) thorns(owner, attacker *core.Entity, taken int, effect *config.ItemEffect) {
	sys.thornsPct(owner, attacker, taken, effect.Pct)
}

func (sys *System) thornsPct(owner, attacker *core.Entity, taken int, pct config.BasisPoints) {
	amount := max(1, int(math.Floor(fraction(taken, pct)*mitigation(attacker.Attr.Def))))
	sys.damage(owner, attacker, amount, false, "", config.EffectThorns)
}

// heal 给 entity 回复 amount 点生命（不超过最大生命），回了血就发 HEAL 事件
// （proc 不空时写进事件，是触发它的特效名）。
func (sys *System) heal(entity *core.Entity, amount int, proc string) {
	amount = min(amount, entity.Attr.MaxHP-entity.HP)
	if amount <= 0 {
		return
	}
	entity.SetHP(entity.HP + amount)
	event := &core.Event{
		Kind:  pb.EventKind_HEAL.Enum(),
		Dst:   core.I32(entity.ID),
		Value: core.I32(amount),
	}
	if proc != "" {
		event.Proc = proto.String(proc)
	}
	sys.state.Events.Emit(entity, event)
}

// startAmbush 在 entity 放完位移技能后调用：有 ambush 特效时，接下来 dur 毫秒内的下一次伤害必定暴击。
func (sys *System) startAmbush(entity *core.Entity) {
	for _, effect := range entity.Effects(config.EffectAmbush) {
		entity.AmbushUntil = max(entity.AmbushUntil, sys.state.Now()+effect.Dur)
	}
	if len(entity.RunBoons) > 0 {
		mods := sys.boonMods(entity)
		for i := range mods.Effects {
			if mods.Effects[i].Kind == config.EffectAmbush {
				entity.AmbushUntil = max(entity.AmbushUntil, sys.state.Now()+mods.Effects[i].Dur)
			}
		}
	}
}

// regen 每帧给活着的 entity 回复 最大生命 × pct × 帧长（每秒合计 ⌊最大生命 × pct / 10000⌋），不发事件。
// 每帧的量常常不到 1 点，零头以万分之一点为单位攒在 RegenCarry 里，攒够 1 点才加到生命上。
func (sys *System) regen(entity *core.Entity) {
	effects := entity.Effects(config.EffectRegen)
	boonRegen := 0
	if len(entity.RunBoons) > 0 {
		mods := sys.boonMods(entity)
		for i := range mods.Effects {
			if mods.Effects[i].Kind == config.EffectRegen {
				boonRegen += mods.Effects[i].Pct
			}
		}
	}
	if (len(effects) == 0 && boonRegen == 0) || entity.HP >= entity.Attr.MaxHP {
		entity.RegenCarry = 0 // 满血时不攒，免得掉血后一下子回一大口
		return
	}
	for _, effect := range effects {
		// 万分之一点 / 帧 = 最大生命 × pct（万分比）× 帧长（毫秒）/ 1000
		entity.RegenCarry += int(int64(entity.Attr.MaxHP) * int64(effect.Pct) * sys.state.Clock.Dt / 1000)
	}
	if boonRegen > 0 {
		entity.RegenCarry += int(int64(entity.Attr.MaxHP) * int64(boonRegen) * sys.state.Clock.Dt / 1000)
	}
	whole := entity.RegenCarry / config.OneHundredPercent
	entity.RegenCarry %= config.OneHundredPercent
	entity.SetHP(min(entity.Attr.MaxHP, entity.HP+whole))
}
