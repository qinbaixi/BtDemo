package config

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
)

// RoguelikeFile 是肉鸽祝福、羁绊、圣坛天赋、魂晶经济与难度档位配置文件。
const RoguelikeFile = "roguelike.yaml"

// 祝福流派标签（Boon.Tag、Synergy.Tag）。
const (
	TagFlame   = "flame"   // 炽焰
	TagFrost   = "frost"   // 寒霜
	TagStorm   = "storm"   // 疾雷
	TagBulwark = "bulwark" // 铁壁
)

// BoonTags 是全部合法的祝福流派标签，按展示顺序排列。
var BoonTags = []string{TagFlame, TagFrost, TagStorm, TagBulwark}

// 位移爆发种类（Boon.DashNovaKind）。
const (
	DashNovaFlame = "flame"
	DashNovaFrost = "frost"
)

// Scaled 返回将 bonus 各项属性放大 times 倍的结果（用于祝福多层叠加或圣坛天赋多级累计）。
func (bonus StatBonus) Scaled(times int) StatBonus {
	return StatBonus{
		Attrs: Attrs{
			Str: bonus.Attrs.Str * times,
			Agi: bonus.Attrs.Agi * times,
			Int: bonus.Attrs.Int * times,
			Vit: bonus.Attrs.Vit * times,
		},
		MaxHP:   bonus.MaxHP * times,
		Atk:     bonus.Atk * times,
		MAtk:    bonus.MAtk * times,
		Def:     bonus.Def * times,
		MDef:    bonus.MDef * times,
		Crit:    bonus.Crit * times,
		CritDmg: bonus.CritDmg * times,
		Speed:   bonus.Speed * times,
		CDR:     bonus.CDR * times,
	}
}

// Boon 是 config/roguelike.yaml 中的一条局内肉鸽祝福。
// 所有比例、概率、倍率字段均为万分比（BasisPoints，10000 = 100%），时间为毫秒（Millis），距离半径为像素。
type Boon struct {
	ID        string `yaml:"id"`
	Name      string `yaml:"name"`
	Desc      string `yaml:"desc"`
	Tag       string `yaml:"tag"`        // flame | frost | storm | bulwark
	Rarity    string `yaml:"rarity"`     // common | rare | epic
	MaxStack  int    `yaml:"max_stack"`  // 最大可叠加层数（默认 1）
	Cursed    bool   `yaml:"cursed"`     // 是否为诅咒契约（强收益伴随负面代价）
	Class     string `yaml:"class"`      // 限定职业 id；空 = 所有职业可用
	StatsHint string `yaml:"stats_hint"` // 卡片上的精简数值说明

	// 固定属性加成（键名同 items.yaml 的 StatNames），由 validateRoguelike 解析到 Bonus。
	Stats map[string]int `yaml:"stats"`
	Bonus StatBonus      `yaml:"-"`

	// 百分比属性与战斗修正（万分比；诅咒祝福允许 max_hp_pct / atk_pct / def_pct / speed_pct 为负）
	MaxHPPct      BasisPoints `yaml:"max_hp_pct"`
	AtkPct        BasisPoints `yaml:"atk_pct"`
	MAtkPct       BasisPoints `yaml:"matk_pct"`
	DefPct        BasisPoints `yaml:"def_pct"`
	MDefPct       BasisPoints `yaml:"mdef_pct"`
	SpeedPct      BasisPoints `yaml:"speed_pct"`
	DmgPct        BasisPoints `yaml:"dmg_pct"`         // 最终伤害加成
	VsChilledPct  BasisPoints `yaml:"vs_chilled_pct"`  // 对带有「冰冻」状态目标的额外伤害
	ExecutePct    BasisPoints `yaml:"execute_pct"`     // 对生命低于 35% 目标的斩杀额外伤害
	BerserkPct    BasisPoints `yaml:"berserk_pct"`     // 按已损失生命比例获得的最大额外伤害
	RoomShieldPct BasisPoints `yaml:"room_shield_pct"` // 进入战斗房间时获得的护盾（最大生命万分比）
	BonusMagic    BasisPoints `yaml:"bonus_magic"`     // 物理/技能命中追加 法强 × bonus_magic / 10000 魔法伤害

	// 特殊战斗钩子
	KillHealPct     BasisPoints `yaml:"kill_heal_pct"`     // 击杀回复最大生命万分比
	KillCDRMs       Millis      `yaml:"kill_cdr_ms"`       // 击杀缩减所有冷却（毫秒）
	KillNovaRatio   BasisPoints `yaml:"kill_nova_ratio"`   // 击杀爆炸伤害系数（万分比）
	KillNovaRadius  int         `yaml:"kill_nova_radius"`  // 击杀爆炸半径（像素）
	DashNovaRatio   BasisPoints `yaml:"dash_nova_ratio"`   // 位移落点爆发伤害系数（万分比）
	DashNovaRadius  int         `yaml:"dash_nova_radius"`  // 位移落点爆发半径（像素）
	DashNovaKind    string      `yaml:"dash_nova_kind"`    // "flame" | "frost"
	ParryNovaRatio  BasisPoints `yaml:"parry_nova_ratio"`  // 完美格挡震荡波伤害系数（万分比）
	ParryNovaRadius int         `yaml:"parry_nova_radius"` // 完美格挡震荡波半径（像素）
	ParryCDRMs      Millis      `yaml:"parry_cdr_ms"`      // 完美格挡缩减冷却（毫秒）
	ChainChance     BasisPoints `yaml:"chain_chance"`      // 闪电链触发概率（万分比）
	ChainRatio      BasisPoints `yaml:"chain_ratio"`       // 闪电链单次伤害系数（万分比）
	ChainTargets    int         `yaml:"chain_targets"`     // 闪电链跳跃目标数
	ChainRange      int         `yaml:"chain_range"`       // 闪电链跳跃半径（像素）

	// 复用装备特效（ignite / chill / lifesteal / thorns / block_heal / multishot / ambush / regen）
	Effects []*ItemEffect `yaml:"effects"`
}

// UsableBy 报告职业 classID 能否抽取和使用该祝福。
func (boon *Boon) UsableBy(classID string) bool {
	return boon.Class == "" || boon.Class == classID
}

// SynergyBonus 是流派羁绊在某一档位（2 层或 4 层）提供的数值加成（均为该档位总值，不重复叠加）。
type SynergyBonus struct {
	DmgPct        BasisPoints `yaml:"dmg_pct"`
	AtkPct        BasisPoints `yaml:"atk_pct"`
	DefPct        BasisPoints `yaml:"def_pct"`
	SpeedPct      BasisPoints `yaml:"speed_pct"`
	CDR           BasisPoints `yaml:"cdr"`
	Crit          BasisPoints `yaml:"crit"`
	IgniteChance  BasisPoints `yaml:"ignite_chance"`
	IgniteRatio   BasisPoints `yaml:"ignite_ratio"`
	VsChilledPct  BasisPoints `yaml:"vs_chilled_pct"`
	KillCDRMs     Millis      `yaml:"kill_cdr_ms"`
	ChainTargets  int         `yaml:"chain_targets"`
	RoomShieldPct BasisPoints `yaml:"room_shield_pct"`
	LifestealPct  BasisPoints `yaml:"lifesteal_pct"`
}

// Synergy 是某一流派标签达到 2 层 / 4 层总叠加时自动激活的羁绊配置。
type Synergy struct {
	Tag       string       `yaml:"tag"`
	Name      string       `yaml:"name"`
	Tier2Desc string       `yaml:"tier2_desc"`
	Tier4Desc string       `yaml:"tier4_desc"`
	Tier2     SynergyBonus `yaml:"tier2"`
	Tier4     SynergyBonus `yaml:"tier4"`
}

// TierFor 返回流派总层数 stacks 对应的激活档位：0、2 或 4。
func (synergy *Synergy) TierFor(stacks int) int {
	switch {
	case stacks >= 4:
		return 4
	case stacks >= 2:
		return 2
	default:
		return 0
	}
}

// BonusFor 返回流派总层数 stacks 对应的完整羁绊数值加成（4 层直接返回 Tier4，不与 Tier2 重复累加）。
func (synergy *Synergy) BonusFor(stacks int) SynergyBonus {
	switch synergy.TierFor(stacks) {
	case 4:
		return synergy.Tier4
	case 2:
		return synergy.Tier2
	default:
		return SynergyBonus{}
	}
}

// Talent 是一条主城庇护圣坛的永久天赋（使用魂晶升级，跨局生效）。
type Talent struct {
	ID        string `yaml:"id"`
	Name      string `yaml:"name"`
	Desc      string `yaml:"desc"`
	MaxRank   int    `yaml:"max_rank"`
	Costs     []int  `yaml:"costs"`      // 升至第 1..MaxRank 级各自消耗的魂晶数
	ValueHint string `yaml:"value_hint"` // 精简每级数值说明

	// 每级永久加成（实际加成 = 单级值 × 当前等级）
	Stats       map[string]int `yaml:"stats"`
	Bonus       StatBonus      `yaml:"-"`
	Rerolls     int            `yaml:"rerolls"`      // 每级增加的局内重随次数
	ShardPct    BasisPoints    `yaml:"shard_pct"`    // 每级增加的魂晶获取万分比
	OpeningBoon bool           `yaml:"opening_boon"` // 解锁后进入副本即获得一次初始 3 选 1 祝福
}

// CostForNext 返回从 currentRank 升到下一级所需的魂晶；若已满级或等级非法返回 (0, false)。
func (talent *Talent) CostForNext(currentRank int) (int, bool) {
	if currentRank < 0 || currentRank >= talent.MaxRank || currentRank >= len(talent.Costs) {
		return 0, false
	}
	return talent.Costs[currentRank], true
}

// DifficultyTier 是副本的一个难度档位（0 普通 / 1 进阶 / 2 梦魇）。
// 倍率与稀有加成均为万分比（10000 = 1.0x / 100%）。
type DifficultyTier struct {
	Tier      int         `yaml:"tier"`
	Name      string      `yaml:"name"`
	HPMult    BasisPoints `yaml:"hp_mult"`
	AtkMult   BasisPoints `yaml:"atk_mult"`
	ShardMult BasisPoints `yaml:"shard_mult"`
	RareBonus BasisPoints `yaml:"rare_bonus"`
}

// Roguelike 对应 config/roguelike.yaml。
type Roguelike struct {
	Boons                 []*Boon          `yaml:"boons"`
	Synergies             []*Synergy       `yaml:"synergies"`
	Talents               []*Talent        `yaml:"talents"`
	SalvageShards         map[string]int   `yaml:"salvage_shards"`
	BoonRarityWeights     map[string]int   `yaml:"boon_rarity_weights"`
	SkipBoonShards        int              `yaml:"skip_boon_shards"`
	BaseRerolls           int              `yaml:"base_rerolls"`
	RoomClearShards       int              `yaml:"room_clear_shards"`
	NoDeathBonusShards    int              `yaml:"no_death_bonus_shards"`
	FirstClearBonusShards int              `yaml:"first_clear_bonus_shards"`
	Tiers                 []DifficultyTier `yaml:"tiers"`

	boonsByID      map[string]*Boon
	synergiesByTag map[string]*Synergy
	talentsByID    map[string]*Talent
}

// Enabled 报告是否配置了肉鸽祝福池。
func (r *Roguelike) Enabled() bool { return len(r.Boons) > 0 }

// Boon 按 id 查找祝福，找不到返回 nil。
func (r *Roguelike) Boon(id string) *Boon { return r.boonsByID[id] }

// Synergy 按流派标签查找羁绊，找不到返回 nil。
func (r *Roguelike) Synergy(tag string) *Synergy { return r.synergiesByTag[tag] }

// Talent 按 id 查找圣坛天赋，找不到返回 nil。
func (r *Roguelike) Talent(id string) *Talent { return r.talentsByID[id] }

// SalvageValue 返回指定稀有度装备分解可获得的魂晶数。
func (r *Roguelike) SalvageValue(rarity string) int { return r.SalvageShards[rarity] }

// Tier 按难度等级查找难度配置；未找到时返回普通难度默认值与 false。
func (r *Roguelike) Tier(tier int) (DifficultyTier, bool) {
	if tier >= 0 && tier < len(r.Tiers) && r.Tiers[tier].Tier == tier {
		return r.Tiers[tier], true
	}
	for _, entry := range r.Tiers {
		if entry.Tier == tier {
			return entry, true
		}
	}
	return DifficultyTier{
		Tier:      0,
		Name:      "普通",
		HPMult:    OneHundredPercent,
		AtkMult:   OneHundredPercent,
		ShardMult: OneHundredPercent,
	}, false
}

// MaxTier 返回已配置的最高难度等级（无配置时为 0）。
func (r *Roguelike) MaxTier() int {
	if len(r.Tiers) == 0 {
		return 0
	}
	return r.Tiers[len(r.Tiers)-1].Tier
}

// loadRoguelike 读取 config/roguelike.yaml。文件不存在时静默跳过（兼容旧的单场景/测试配置）。
func loadRoguelike(dir string, out *Roguelike) error {
	path := filepath.Join(dir, RoguelikeFile)
	if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return readYAML(path, out)
}

// validateRoguelike 检查肉鸽祝福、羁绊、天赋、经济规则与难度档位，并建立查找索引。
func (cfg *Config) validateRoguelike() error {
	r := &cfg.Roguelike
	r.boonsByID = map[string]*Boon{}
	r.synergiesByTag = map[string]*Synergy{}
	r.talentsByID = map[string]*Talent{}

	empty := len(r.Boons) == 0 && len(r.Synergies) == 0 && len(r.Talents) == 0 &&
		len(r.Tiers) == 0 && len(r.SalvageShards) == 0 && len(r.BoonRarityWeights) == 0 &&
		r.SkipBoonShards == 0 && r.BaseRerolls == 0 && r.RoomClearShards == 0 &&
		r.NoDeathBonusShards == 0 && r.FirstClearBonusShards == 0
	if empty {
		return nil
	}

	if err := cfg.validateBoons(r); err != nil {
		return err
	}
	if err := validateSynergies(r); err != nil {
		return err
	}
	if err := validateTalents(r); err != nil {
		return err
	}
	return validateRoguelikeEconomy(r)
}

func (cfg *Config) validateBoons(r *Roguelike) error {
	for i, boon := range r.Boons {
		owner := fmt.Sprintf("%s: boons[%d]", RoguelikeFile, i)
		if boon == nil || boon.ID == "" || boon.Name == "" {
			return fmt.Errorf("%s: boon needs an id and a name", owner)
		}
		owner = fmt.Sprintf("%s: boon %s", RoguelikeFile, boon.ID)
		if r.boonsByID[boon.ID] != nil {
			return fmt.Errorf("%s: duplicate boon id", owner)
		}
		r.boonsByID[boon.ID] = boon
		if !slices.Contains(BoonTags, boon.Tag) {
			return fmt.Errorf("%s has unknown tag %q", owner, boon.Tag)
		}
		if !slices.Contains(Rarities, boon.Rarity) {
			return fmt.Errorf("%s has unknown rarity %q", owner, boon.Rarity)
		}
		if boon.MaxStack == 0 {
			boon.MaxStack = 1
		}
		if boon.MaxStack < 0 {
			return fmt.Errorf("%s: max_stack must be positive", owner)
		}
		if boon.Class != "" && cfg.World.Player.Class(boon.Class) == nil {
			return fmt.Errorf("%s is for unknown class %q", owner, boon.Class)
		}
		if err := parseStatMap(owner, boon.Stats, &boon.Bonus); err != nil {
			return err
		}
		if boon.MaxHPPct <= -OneHundredPercent || boon.AtkPct <= -OneHundredPercent ||
			boon.MAtkPct <= -OneHundredPercent || boon.DefPct <= -OneHundredPercent ||
			boon.MDefPct <= -OneHundredPercent || boon.SpeedPct <= -OneHundredPercent {
			return fmt.Errorf("%s: negative stat pct must be > -10000", owner)
		}
		if boon.VsChilledPct < 0 || boon.ExecutePct < 0 || boon.BerserkPct < 0 ||
			boon.RoomShieldPct < 0 || boon.BonusMagic < 0 ||
			boon.KillHealPct < 0 || boon.KillCDRMs < 0 ||
			boon.KillNovaRatio < 0 || boon.KillNovaRadius < 0 ||
			boon.DashNovaRatio < 0 || boon.DashNovaRadius < 0 ||
			boon.ParryNovaRatio < 0 || boon.ParryNovaRadius < 0 || boon.ParryCDRMs < 0 ||
			boon.ChainChance < 0 || boon.ChainRatio < 0 || boon.ChainTargets < 0 || boon.ChainRange < 0 {
			return fmt.Errorf("%s: combat hook values must not be negative", owner)
		}
		if boon.KillNovaRatio > 0 && boon.KillNovaRadius <= 0 {
			return fmt.Errorf("%s: kill_nova_ratio requires a positive kill_nova_radius", owner)
		}
		if boon.DashNovaKind != "" && boon.DashNovaKind != DashNovaFlame && boon.DashNovaKind != DashNovaFrost {
			return fmt.Errorf("%s has unknown dash_nova_kind %q", owner, boon.DashNovaKind)
		}
		if boon.DashNovaRatio > 0 && (boon.DashNovaRadius <= 0 || boon.DashNovaKind == "") {
			return fmt.Errorf("%s: dash_nova_ratio requires dash_nova_radius and dash_nova_kind", owner)
		}
		if boon.ParryNovaRatio > 0 && boon.ParryNovaRadius <= 0 {
			return fmt.Errorf("%s: parry_nova_ratio requires a positive parry_nova_radius", owner)
		}
		if boon.ChainChance > OneHundredPercent {
			return fmt.Errorf("%s: chain_chance must be <= 10000", owner)
		}
		if boon.ChainChance > 0 && (boon.ChainRatio <= 0 || boon.ChainTargets <= 0 || boon.ChainRange <= 0) {
			return fmt.Errorf("%s: chain_chance requires positive chain_ratio, chain_targets and chain_range", owner)
		}
		for j, effect := range boon.Effects {
			if effect == nil {
				return fmt.Errorf("%s: effects[%d] is nil", owner, j)
			}
			if err := checkEffect(owner, effect); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateSynergies(r *Roguelike) error {
	for i, synergy := range r.Synergies {
		owner := fmt.Sprintf("%s: synergies[%d]", RoguelikeFile, i)
		if synergy == nil || !slices.Contains(BoonTags, synergy.Tag) {
			return fmt.Errorf("%s has unknown tag", owner)
		}
		owner = fmt.Sprintf("%s: synergy %s", RoguelikeFile, synergy.Tag)
		if r.synergiesByTag[synergy.Tag] != nil {
			return fmt.Errorf("%s: duplicate synergy tag", owner)
		}
		if synergy.Name == "" || synergy.Tier2Desc == "" || synergy.Tier4Desc == "" {
			return fmt.Errorf("%s needs name, tier2_desc and tier4_desc", owner)
		}
		for tierName, bonus := range map[string]SynergyBonus{"tier2": synergy.Tier2, "tier4": synergy.Tier4} {
			if bonus.DmgPct < 0 || bonus.AtkPct < 0 || bonus.DefPct < 0 || bonus.SpeedPct < 0 ||
				bonus.CDR < 0 || bonus.Crit < 0 || bonus.IgniteChance < 0 || bonus.IgniteRatio < 0 ||
				bonus.VsChilledPct < 0 || bonus.KillCDRMs < 0 || bonus.ChainTargets < 0 ||
				bonus.RoomShieldPct < 0 || bonus.LifestealPct < 0 {
				return fmt.Errorf("%s %s values must not be negative", owner, tierName)
			}
		}
		r.synergiesByTag[synergy.Tag] = synergy
	}
	return nil
}

func validateTalents(r *Roguelike) error {
	for i, talent := range r.Talents {
		owner := fmt.Sprintf("%s: talents[%d]", RoguelikeFile, i)
		if talent == nil || talent.ID == "" || talent.Name == "" {
			return fmt.Errorf("%s: talent needs an id and a name", owner)
		}
		owner = fmt.Sprintf("%s: talent %s", RoguelikeFile, talent.ID)
		if r.talentsByID[talent.ID] != nil {
			return fmt.Errorf("%s: duplicate talent id", owner)
		}
		if talent.MaxRank <= 0 {
			return fmt.Errorf("%s: max_rank must be positive", owner)
		}
		if len(talent.Costs) != talent.MaxRank {
			return fmt.Errorf("%s: costs length (%d) must equal max_rank (%d)", owner, len(talent.Costs), talent.MaxRank)
		}
		for rank, cost := range talent.Costs {
			if cost <= 0 {
				return fmt.Errorf("%s: costs[%d] must be positive", owner, rank)
			}
		}
		if talent.Rerolls < 0 || talent.ShardPct < 0 {
			return fmt.Errorf("%s: rerolls and shard_pct must not be negative", owner)
		}
		if err := parseStatMap(owner, talent.Stats, &talent.Bonus); err != nil {
			return err
		}
		r.talentsByID[talent.ID] = talent
	}
	return nil
}

func validateRoguelikeEconomy(r *Roguelike) error {
	if r.SkipBoonShards < 0 || r.BaseRerolls < 0 || r.RoomClearShards < 0 ||
		r.NoDeathBonusShards < 0 || r.FirstClearBonusShards < 0 {
		return fmt.Errorf("%s: shard rewards and base_rerolls must not be negative", RoguelikeFile)
	}
	for rarity, value := range r.SalvageShards {
		if !slices.Contains(Rarities, rarity) {
			return fmt.Errorf("%s: salvage_shards has unknown rarity %q", RoguelikeFile, rarity)
		}
		if value < 0 {
			return fmt.Errorf("%s: salvage_shards.%s must not be negative", RoguelikeFile, rarity)
		}
	}
	if len(r.BoonRarityWeights) == 0 && len(r.Boons) > 0 {
		r.BoonRarityWeights = map[string]int{"common": 6000, "rare": 3000, "epic": 1000}
	}
	if len(r.BoonRarityWeights) > 0 {
		total := 0
		for rarity, weight := range r.BoonRarityWeights {
			if !slices.Contains(Rarities, rarity) {
				return fmt.Errorf("%s: boon_rarity_weights has unknown rarity %q", RoguelikeFile, rarity)
			}
			if weight < 0 {
				return fmt.Errorf("%s: boon_rarity_weights.%s must not be negative", RoguelikeFile, rarity)
			}
			total += weight
		}
		if total <= 0 {
			return fmt.Errorf("%s: boon_rarity_weights needs at least one positive weight", RoguelikeFile)
		}
	}
	for i, tier := range r.Tiers {
		owner := fmt.Sprintf("%s: tiers[%d]", RoguelikeFile, i)
		if tier.Tier != i {
			return fmt.Errorf("%s: tier must be consecutive (%d, got %d)", owner, i, tier.Tier)
		}
		if tier.Name == "" {
			return fmt.Errorf("%s: tier needs a name", owner)
		}
		if tier.HPMult <= 0 || tier.AtkMult <= 0 || tier.ShardMult <= 0 {
			return fmt.Errorf("%s: hp_mult, atk_mult and shard_mult must be positive", owner)
		}
		if tier.RareBonus < 0 || tier.RareBonus > OneHundredPercent {
			return fmt.Errorf("%s: rare_bonus must be in 0..10000", owner)
		}
	}
	return nil
}

func parseStatMap(owner string, stats map[string]int, bonus *StatBonus) error {
	*bonus = StatBonus{}
	for name, value := range stats {
		field := bonus.statField(name)
		if field == nil {
			return fmt.Errorf("%s has unknown stat %q", owner, name)
		}
		*field = value
	}
	return nil
}
