package core

import (
	"slices"

	"github.com/qinbaixi/BtDemo/internal/config"
	"github.com/qinbaixi/BtDemo/internal/pb"
)

// BoonOffer 是玩家当前待选择的局内祝福 3 选 1 提案。
type BoonOffer struct {
	RoomID         string
	Choices        []string
	GuaranteedRare bool
	SkipShards     int
}

// DungeonRecord 是玩家在某个副本中的历史战绩（跨局持久）。
type DungeonRecord struct {
	Clears       int
	Attempts     int
	BestTimeMs   int
	BestKills    int
	BestTier     int
	UnlockedTier int
}

// MetaState 是玩家跨局持久化的肉鸽元进度：魂晶、圣坛天赋等级与副本战绩。
type MetaState struct {
	Shards  int
	Talents map[string]int
	Records map[string]*DungeonRecord
}

// EnsureRecord 返回 sceneID 对应的副本战绩，不存在时自动创建。
func (meta *MetaState) EnsureRecord(sceneID string) *DungeonRecord {
	if meta.Records == nil {
		meta.Records = map[string]*DungeonRecord{}
	}
	rec := meta.Records[sceneID]
	if rec == nil {
		rec = &DungeonRecord{}
		meta.Records[sceneID] = rec
	}
	return rec
}

// Roguelike 是挂在玩家实体上的局内肉鸽构筑与跨局元进度状态。
// 非玩家实体保持零值，不产生任何属性或战斗修正。
type Roguelike struct {
	RunBoons       map[string]int // boonID -> 叠加层数
	RunBoonOrder   []string       // 按首次获得顺序记录的 boonID，保证遍历和下发顺序确定
	PendingOffer   *BoonOffer
	RunRerolls     int
	RunShards      int
	RunDirty       bool
	Meta           *MetaState
	MetaDirty      bool
	PendingSummary *pb.RunSummary // 撤退回城时携带，到达主城发完 Welcome 后安全下发
	// RoguelikeCfg 指向当前世界的肉鸽配置，供仅接收 *Entity 的 attr.Recalc 读取祝福与天赋数值。
	RoguelikeCfg *config.Roguelike
}

// BindRoguelike 将世界的肉鸽配置关联到实体上（r 为 nil 时忽略）。
func (entity *Entity) BindRoguelike(r *config.Roguelike) {
	if entity != nil && r != nil {
		entity.RoguelikeCfg = r
	}
}

// HasRoguelikeMods 报告 entity 是否存在任何肉鸽元进度或局内祝福。
// 为 false 时，属性计算与战斗结算必须与未引入肉鸽系统前完全一致。
func (entity *Entity) HasRoguelikeMods() bool {
	return entity != nil && (entity.Meta != nil || len(entity.RunBoons) > 0)
}

// EnsureMeta 返回 entity 的跨局元进度，尚未初始化时自动创建。
func (entity *Entity) EnsureMeta() *MetaState {
	if entity.Meta == nil {
		entity.Meta = &MetaState{
			Talents: map[string]int{},
			Records: map[string]*DungeonRecord{},
		}
	} else {
		if entity.Meta.Talents == nil {
			entity.Meta.Talents = map[string]int{}
		}
		if entity.Meta.Records == nil {
			entity.Meta.Records = map[string]*DungeonRecord{}
		}
	}
	return entity.Meta
}

// TalentRank 返回玩家圣坛天赋 id 的当前等级（未解锁为 0）。
func (entity *Entity) TalentRank(id string) int {
	if entity == nil || entity.Meta == nil || entity.Meta.Talents == nil {
		return 0
	}
	return entity.Meta.Talents[id]
}

// BoonStacks 返回玩家本局已拥有的祝福 id 层数（未拥有为 0）。
func (entity *Entity) BoonStacks(id string) int {
	if entity == nil || len(entity.RunBoons) == 0 {
		return 0
	}
	return entity.RunBoons[id]
}

// AddBoon 为玩家增加 1 层祝福 id（若 maxStack > 0 且已达上限则不再增加），返回操作后的层数。
func (entity *Entity) AddBoon(id string, maxStack int) int {
	if entity == nil || id == "" {
		return 0
	}
	if entity.RunBoons == nil {
		entity.RunBoons = map[string]int{}
	}
	cur := entity.RunBoons[id]
	if maxStack > 0 && cur >= maxStack {
		return cur
	}
	if cur == 0 && !slices.Contains(entity.RunBoonOrder, id) {
		entity.RunBoonOrder = append(entity.RunBoonOrder, id)
	}
	cur++
	entity.RunBoons[id] = cur
	entity.RunDirty = true
	return cur
}

// boonIDs 以确定性顺序返回所有有效祝福 ID：先按 RunBoonOrder，再补齐直接写入 RunBoons 的键（按字典序）。
func (entity *Entity) boonIDs() []string {
	if len(entity.RunBoons) == 0 {
		return nil
	}
	if len(entity.RunBoonOrder) == len(entity.RunBoons) {
		allMatch := true
		for _, id := range entity.RunBoonOrder {
			if entity.RunBoons[id] <= 0 {
				allMatch = false
				break
			}
		}
		if allMatch {
			return entity.RunBoonOrder
		}
	}
	ids := make([]string, 0, len(entity.RunBoons))
	seen := make(map[string]bool, len(entity.RunBoons))
	for _, id := range entity.RunBoonOrder {
		if entity.RunBoons[id] > 0 && !seen[id] {
			ids = append(ids, id)
			seen[id] = true
		}
	}
	var extra []string
	for id, stacks := range entity.RunBoons {
		if stacks > 0 && !seen[id] {
			extra = append(extra, id)
		}
	}
	slices.Sort(extra)
	return append(ids, extra...)
}

// SynergyCounts 统计玩家本局各流派标签的祝福总层数（tag -> 总层数）。
func (entity *Entity) SynergyCounts(r *config.Roguelike) map[string]int {
	counts := map[string]int{}
	if entity == nil || len(entity.RunBoons) == 0 {
		return counts
	}
	if r == nil {
		r = entity.RoguelikeCfg
	}
	if r == nil {
		return counts
	}
	for _, id := range entity.boonIDs() {
		stacks := entity.RunBoons[id]
		if stacks <= 0 {
			continue
		}
		if boon := r.Boon(id); boon != nil && boon.Tag != "" {
			counts[boon.Tag] += stacks
		}
	}
	return counts
}

// SynergyTier 返回玩家本局流派 tag 当前激活的羁绊档位（0、2 或 4）。
func (entity *Entity) SynergyTier(r *config.Roguelike, tag string) int {
	if entity == nil || len(entity.RunBoons) == 0 || tag == "" {
		return 0
	}
	if r == nil {
		r = entity.RoguelikeCfg
	}
	if r == nil {
		return 0
	}
	syn := r.Synergy(tag)
	if syn == nil {
		return 0
	}
	stacks := 0
	for _, id := range entity.boonIDs() {
		if n := entity.RunBoons[id]; n > 0 {
			if boon := r.Boon(id); boon != nil && boon.Tag == tag {
				stacks += n
			}
		}
	}
	return syn.TierFor(stacks)
}

// ResetRunState 清空本局肉鸽状态（祝福、提案、局内魂晶），按配置与圣坛天赋重置重随次数，并标记 RunDirty。
func (entity *Entity) ResetRunState(r *config.Roguelike) {
	if entity == nil {
		return
	}
	if r != nil {
		entity.RoguelikeCfg = r
	} else {
		r = entity.RoguelikeCfg
	}
	entity.RunBoons = nil
	entity.RunBoonOrder = nil
	entity.PendingOffer = nil
	entity.RunShards = 0
	rerolls := 0
	if r != nil {
		rerolls = r.BaseRerolls
		for _, talent := range r.Talents {
			if talent.Rerolls > 0 {
				rank := entity.TalentRank(talent.ID)
				if talent.MaxRank > 0 && rank > talent.MaxRank {
					rank = talent.MaxRank
				}
				if rank > 0 {
					rerolls += talent.Rerolls * rank
				}
			}
		}
	}
	entity.RunRerolls = rerolls
	entity.RunDirty = true
}

// BoonMods 汇总一个实体当前生效的全部肉鸽祝福、流派羁绊与主城圣坛天赋修正，
// 供 attr 与 combat 共享单一计算口径。
type BoonMods struct {
	// 属性与元进度汇总（圣坛天赋 + 局内祝福 + 羁绊）
	Bonus        config.StatBonus
	MaxHPPct     config.BasisPoints
	AtkPct       config.BasisPoints
	MAtkPct      config.BasisPoints
	DefPct       config.BasisPoints
	MDefPct      config.BasisPoints
	SpeedPct     config.BasisPoints
	ExtraRerolls int
	ShardPct     config.BasisPoints
	OpeningBoon  bool

	// 伤害与护盾修正（局内祝福 + 羁绊）
	DmgPct        config.BasisPoints
	VsChilledPct  config.BasisPoints
	ExecutePct    config.BasisPoints
	BerserkPct    config.BasisPoints
	RoomShieldPct config.BasisPoints
	BonusMagic    config.BasisPoints

	// 战斗触发钩子（局内祝福 + 羁绊）
	KillHealPct       config.BasisPoints
	KillCDRMs         config.Millis
	KillNovaRatio     config.BasisPoints
	KillNovaRadius    int
	DashNovaRatio     config.BasisPoints
	DashNovaRadius    int
	DashNovaKind      string
	DashFlameRatio    config.BasisPoints
	DashFlameRadius   int
	DashFrostRatio    config.BasisPoints
	DashFrostRadius   int
	ParryNovaRatio    config.BasisPoints
	ParryNovaRadius   int
	ParryCDRMs        config.Millis
	ChainChance       config.BasisPoints
	ChainRatio        config.BasisPoints
	ChainTargets      int
	ChainRange        int
	IgniteChanceBonus config.BasisPoints
	IgniteRatioBonus  config.BasisPoints
	LifestealBonus    config.BasisPoints

	// 已激活的流派羁绊档位（0、2 或 4）
	FlameTier   int
	FrostTier   int
	StormTier   int
	BulwarkTier int

	// 局内祝福附带的装备类特效（已按层数缩放后的副本）
	Effects []config.ItemEffect
}

// HasStatMods 报告 mods 是否包含任何会影响派生属性的固定值或百分比修正。
func (mods *BoonMods) HasStatMods() bool {
	return mods.Bonus != (config.StatBonus{}) ||
		mods.MaxHPPct != 0 || mods.AtkPct != 0 || mods.MAtkPct != 0 ||
		mods.DefPct != 0 || mods.MDefPct != 0 || mods.SpeedPct != 0
}

// SynergyTier 返回 mods 中对应流派标签的激活档位（0、2 或 4）。
func (mods *BoonMods) SynergyTier(tag string) int {
	switch tag {
	case config.TagFlame:
		return mods.FlameTier
	case config.TagFrost:
		return mods.FrostTier
	case config.TagStorm:
		return mods.StormTier
	case config.TagBulwark:
		return mods.BulwarkTier
	default:
		return 0
	}
}

// ComputeBoonMods 汇总 e 当前生效的圣坛天赋、局内祝福（按层数）与流派羁绊（2 层 / 4 层）。
// 当 e.Meta == nil && len(e.RunBoons) == 0 时立即返回零值，无堆分配。
func ComputeBoonMods(e *Entity, r *config.Roguelike) BoonMods {
	var mods BoonMods
	if !e.HasRoguelikeMods() {
		return mods
	}
	if r == nil {
		r = e.RoguelikeCfg
	}
	if r == nil {
		return mods
	}

	// 1. 主城圣坛永久天赋
	if e.Meta != nil && len(e.Meta.Talents) > 0 {
		for _, talent := range r.Talents {
			rank := e.Meta.Talents[talent.ID]
			if rank <= 0 {
				continue
			}
			if talent.MaxRank > 0 && rank > talent.MaxRank {
				rank = talent.MaxRank
			}
			mods.Bonus.Add(talent.Bonus.Scaled(rank))
			mods.ExtraRerolls += talent.Rerolls * rank
			mods.ShardPct += talent.ShardPct * rank
			if talent.OpeningBoon {
				mods.OpeningBoon = true
			}
		}
	}

	// 2. 局内祝福（按层数聚合）
	if len(e.RunBoons) == 0 {
		return mods
	}
	var flameStacks, frostStacks, stormStacks, bulwarkStacks int
	for _, id := range e.boonIDs() {
		stacks := e.RunBoons[id]
		if stacks <= 0 {
			continue
		}
		boon := r.Boon(id)
		if boon == nil {
			continue
		}
		switch boon.Tag {
		case config.TagFlame:
			flameStacks += stacks
		case config.TagFrost:
			frostStacks += stacks
		case config.TagStorm:
			stormStacks += stacks
		case config.TagBulwark:
			bulwarkStacks += stacks
		}
		mods.Bonus.Add(boon.Bonus.Scaled(stacks))
		mods.MaxHPPct += boon.MaxHPPct * stacks
		mods.AtkPct += boon.AtkPct * stacks
		mods.MAtkPct += boon.MAtkPct * stacks
		mods.DefPct += boon.DefPct * stacks
		if boon.MDefPct != 0 {
			mods.MDefPct += boon.MDefPct * stacks
		} else if boon.DefPct != 0 {
			mods.MDefPct += boon.DefPct * stacks
		}
		mods.SpeedPct += boon.SpeedPct * stacks

		mods.DmgPct += boon.DmgPct * stacks
		mods.VsChilledPct += boon.VsChilledPct * stacks
		mods.ExecutePct += boon.ExecutePct * stacks
		mods.BerserkPct += boon.BerserkPct * stacks
		mods.RoomShieldPct += boon.RoomShieldPct * stacks
		mods.BonusMagic += boon.BonusMagic * stacks

		mods.KillHealPct += boon.KillHealPct * stacks
		mods.KillCDRMs += boon.KillCDRMs * config.Millis(stacks)
		if boon.KillNovaRatio > 0 {
			mods.KillNovaRatio += boon.KillNovaRatio * stacks
			mods.KillNovaRadius = max(mods.KillNovaRadius, boon.KillNovaRadius)
		}
		if boon.DashNovaRatio > 0 {
			ratio := boon.DashNovaRatio * stacks
			mods.DashNovaRatio += ratio
			mods.DashNovaRadius = max(mods.DashNovaRadius, boon.DashNovaRadius)
			if mods.DashNovaKind == "" {
				mods.DashNovaKind = boon.DashNovaKind
			}
			switch boon.DashNovaKind {
			case config.DashNovaFlame:
				mods.DashFlameRatio += ratio
				mods.DashFlameRadius = max(mods.DashFlameRadius, boon.DashNovaRadius)
			case config.DashNovaFrost:
				mods.DashFrostRatio += ratio
				mods.DashFrostRadius = max(mods.DashFrostRadius, boon.DashNovaRadius)
			}
		}
		if boon.ParryNovaRatio > 0 {
			mods.ParryNovaRatio += boon.ParryNovaRatio * stacks
			mods.ParryNovaRadius = max(mods.ParryNovaRadius, boon.ParryNovaRadius)
		}
		mods.ParryCDRMs += boon.ParryCDRMs * config.Millis(stacks)
		if boon.ChainChance > 0 {
			mods.ChainChance = min(config.OneHundredPercent, mods.ChainChance+boon.ChainChance*stacks)
			mods.ChainRatio = max(mods.ChainRatio, boon.ChainRatio)
			mods.ChainTargets += boon.ChainTargets * stacks
			mods.ChainRange = max(mods.ChainRange, boon.ChainRange)
		}
		for _, eff := range boon.Effects {
			if eff == nil {
				continue
			}
			scaled := *eff
			switch scaled.Kind {
			case config.EffectLifesteal, config.EffectThorns, config.EffectBlockHeal, config.EffectRegen:
				scaled.Pct *= stacks
			case config.EffectIgnite, config.EffectChill, config.EffectMultishot:
				scaled.Chance = min(config.OneHundredPercent, scaled.Chance*stacks)
			case config.EffectAmbush:
				scaled.Dur *= config.Millis(stacks)
			}
			mods.Effects = append(mods.Effects, scaled)
		}
	}

	// 3. 流派羁绊加成（4 层为该流派完整总值，不与 2 层叠加）
	applySynergy := func(tag string, stacks int) int {
		syn := r.Synergy(tag)
		if syn == nil {
			return 0
		}
		tier := syn.TierFor(stacks)
		if tier == 0 {
			return 0
		}
		sb := syn.BonusFor(stacks)
		mods.DmgPct += sb.DmgPct
		mods.AtkPct += sb.AtkPct
		mods.MAtkPct += sb.AtkPct
		mods.DefPct += sb.DefPct
		mods.MDefPct += sb.DefPct
		mods.SpeedPct += sb.SpeedPct
		mods.Bonus.CDR += sb.CDR
		mods.Bonus.Crit += sb.Crit
		mods.IgniteChanceBonus += sb.IgniteChance
		mods.IgniteRatioBonus += sb.IgniteRatio
		mods.VsChilledPct += sb.VsChilledPct
		mods.KillCDRMs += sb.KillCDRMs
		mods.ChainTargets += sb.ChainTargets
		mods.RoomShieldPct += sb.RoomShieldPct
		mods.LifestealBonus += sb.LifestealPct
		return tier
	}
	mods.FlameTier = applySynergy(config.TagFlame, flameStacks)
	mods.FrostTier = applySynergy(config.TagFrost, frostStacks)
	mods.StormTier = applySynergy(config.TagStorm, stormStacks)
	mods.BulwarkTier = applySynergy(config.TagBulwark, bulwarkStacks)
	return mods
}
