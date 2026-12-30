// Package roguelike 负责副本内的肉鸽祝福三选一、重随、通关/撤退魂晶结算，
// 以及主城庇护圣坛天赋升级与装备分解。
// 所有随机抽取一律使用 core.State.Luck（绝不碰 Rand），保证既有战斗/AI 测试的确定性不受影响。
package roguelike

import (
	"fmt"
	"slices"

	"google.golang.org/protobuf/proto"

	"github.com/qinbaixi/BtDemo/internal/config"
	"github.com/qinbaixi/BtDemo/internal/game/attr"
	"github.com/qinbaixi/BtDemo/internal/game/core"
	"github.com/qinbaixi/BtDemo/internal/game/item"
	"github.com/qinbaixi/BtDemo/internal/pb"
)

// 操作被拒绝的原因（以 Toast 发给玩家）。
const (
	ReasonNoOffer        = "当前没有待选的祝福"
	ReasonBadBoon        = "该祝福不在当前候选中"
	ReasonNoRerolls      = "本局重随次数已用完"
	ReasonTownOnly       = "只能在主城庇护圣坛升级天赋"
	ReasonDead           = "死亡时无法进行此操作"
	ReasonBadTalent      = "未知的圣坛天赋"
	ReasonMaxRank        = "该天赋已达最高等级"
	ReasonNoShards       = "魂晶不足"
	ReasonCannotSalvage  = "这件物品无法分解"
	ReasonEquippedNoSalv = "已装备的物品不能直接分解"
)

// offerSize 是每次祝福三选一提供的最大候选数量。
const offerSize = 3

// System 管理单个场景内的肉鸽局内流程与元进度操作。
type System struct {
	state *core.State
	scene *config.Scene
}

// New 创建肉鸽系统。
func New(state *core.State, scene *config.Scene) *System {
	return &System{state: state, scene: scene}
}

// TryOpeningBoon 在玩家解锁「先祖赐福」天赋并进入活动副本时触发一次开局祝福三选一（位于 r0）。
// 每局副本最多触发一次（由 core.Level.OpeningOffered 守卫）。
func (sys *System) TryOpeningBoon(player *core.Entity) bool {
	if player == nil || !player.Alive() || sys.scene == nil || !sys.scene.Dungeon() {
		return false
	}
	if sys.state.Level.RunPhase != core.RunPhaseActive || sys.state.Level.OpeningOffered {
		return false
	}
	if player.PendingOffer != nil {
		return false
	}
	r := &sys.state.Cfg.Roguelike
	if !r.Enabled() || !hasOpeningBoon(player, r) {
		return false
	}
	sys.state.Level.OpeningOffered = true
	offer := sys.RollOffer(player, "r0", false, nil)
	if offer == nil {
		return false
	}
	player.PendingOffer = offer
	player.RunDirty = true
	return true
}

func hasOpeningBoon(player *core.Entity, r *config.Roguelike) bool {
	if player.TalentRank("opening_boon") > 0 {
		return true
	}
	for _, talent := range r.Talents {
		if talent.OpeningBoon && player.TalentRank(talent.ID) > 0 {
			return true
		}
	}
	return false
}

// OfferRoomBoon 在配了 boon_offer 的房间清完时调用：发放房间清理局内魂晶，并抽取 3 选 1 祝福。
// 若候选池里没有任何符合条件的祝福，返回 false（不阻塞出门，避免软锁）。
func (sys *System) OfferRoomBoon(player *core.Entity, room *config.LevelRoom) bool {
	if player == nil || !player.Alive() || room == nil {
		return false
	}
	r := &sys.state.Cfg.Roguelike
	if !r.Enabled() {
		return false
	}
	if r.RoomClearShards > 0 {
		player.RunShards += r.RoomClearShards
		player.RunDirty = true
	}
	guaranteedRare := room.Reward == config.RewardBoon
	offer := sys.RollOffer(player, room.ID, guaranteedRare, nil)
	if offer == nil {
		return false
	}
	player.PendingOffer = offer
	player.RunDirty = true
	return true
}

// RollOffer 按职业限制、叠加上限、当前副本难度稀有度加权与保底稀有规则，
// 使用 State.Luck 抽取至多 3 个不重复祝福。exclude 用于重随尽量避开上一批候选。
func (sys *System) RollOffer(
	player *core.Entity,
	roomID string,
	guaranteedRare bool,
	exclude []string,
) *core.BoonOffer {
	r := &sys.state.Cfg.Roguelike
	if !r.Enabled() || player == nil {
		return nil
	}
	var preferred []*config.Boon
	var fallback []*config.Boon
	for _, boon := range r.Boons {
		if !boon.UsableBy(player.Class) {
			continue
		}
		if boon.MaxStack > 0 && player.BoonStacks(boon.ID) >= boon.MaxStack {
			continue
		}
		if slices.Contains(exclude, boon.ID) {
			fallback = append(fallback, boon)
		} else {
			preferred = append(preferred, boon)
		}
	}
	if len(preferred)+len(fallback) == 0 {
		return nil
	}

	weights := sys.rarityWeights()
	choices := make([]string, 0, offerSize)
	picked := map[string]bool{}

	for slot := 0; slot < offerSize; slot++ {
		onlyRare := slot == 0 && guaranteedRare
		chosen := sys.pickOne(preferred, picked, weights, onlyRare)
		if chosen == nil {
			chosen = sys.pickOne(fallback, picked, weights, onlyRare)
		}
		if chosen == nil && onlyRare {
			// 所有稀有/史诗祝福都已满层时降级为任意可选祝福，避免空选项
			chosen = sys.pickOne(preferred, picked, weights, false)
			if chosen == nil {
				chosen = sys.pickOne(fallback, picked, weights, false)
			}
		}
		if chosen == nil {
			break
		}
		picked[chosen.ID] = true
		choices = append(choices, chosen.ID)
	}
	if len(choices) == 0 {
		return nil
	}
	return &core.BoonOffer{
		RoomID:         roomID,
		Choices:        choices,
		GuaranteedRare: guaranteedRare,
		SkipShards:     r.SkipBoonShards,
	}
}

// rarityWeights 返回按当前副本难度档位（tierDef.RareBonus）偏移后的稀有度权重。
func (sys *System) rarityWeights() map[string]int {
	r := &sys.state.Cfg.Roguelike
	common := r.BoonRarityWeights["common"]
	rare := r.BoonRarityWeights["rare"]
	epic := r.BoonRarityWeights["epic"]
	if common == 0 && rare == 0 && epic == 0 {
		common, rare, epic = 6000, 3000, 1000
	}
	tierDef, _ := r.Tier(sys.state.Level.Tier)
	if bonus := tierDef.RareBonus; bonus > 0 {
		shift := min(common, bonus)
		common -= shift
		epicAdd := shift * 3 / 10
		rare += shift - epicAdd
		epic += epicAdd
	}
	return map[string]int{
		"common": common,
		"rare":   rare,
		"epic":   epic,
	}
}

// pickOne 从 pool 中按 weights 权重以 State.Luck 抽一个尚未在 picked 里的祝福。
// onlyRare 为 true 时只考虑 rare / epic。严格按 config.Rarities 与 pool 顺序遍历，不依赖 map 顺序。
func (sys *System) pickOne(
	pool []*config.Boon,
	picked map[string]bool,
	weights map[string]int,
	onlyRare bool,
) *config.Boon {
	byRarity := map[string][]*config.Boon{}
	for _, boon := range pool {
		if picked[boon.ID] {
			continue
		}
		if onlyRare && boon.Rarity == "common" {
			continue
		}
		byRarity[boon.Rarity] = append(byRarity[boon.Rarity], boon)
	}
	totalWeight := 0
	for _, rarity := range config.Rarities {
		if len(byRarity[rarity]) == 0 {
			continue
		}
		w := weights[rarity]
		if w <= 0 {
			w = 1
		}
		totalWeight += w
	}
	if totalWeight <= 0 {
		return nil
	}
	roll := sys.state.Luck.Intn(totalWeight)
	var chosenPool []*config.Boon
	for _, rarity := range config.Rarities {
		candidates := byRarity[rarity]
		if len(candidates) == 0 {
			continue
		}
		w := weights[rarity]
		if w <= 0 {
			w = 1
		}
		chosenPool = candidates
		if roll < w {
			break
		}
		roll -= w
	}
	if len(chosenPool) == 0 {
		return nil
	}
	return chosenPool[sys.state.Luck.Intn(len(chosenPool))]
}

// PickBoon 处理玩家选择或跳过当前待选祝福；成功返回空串，失败返回提示原因。
func (sys *System) PickBoon(player *core.Entity, boonID string, skip bool) string {
	if player == nil || player.PendingOffer == nil {
		return ReasonNoOffer
	}
	offer := player.PendingOffer
	if skip {
		player.RunShards += offer.SkipShards
		player.PendingOffer = nil
		player.RunDirty = true
		player.Notices = append(player.Notices, fmt.Sprintf("跳过祝福，获得 %d 魂晶", offer.SkipShards))
		return ""
	}
	if !slices.Contains(offer.Choices, boonID) {
		return ReasonBadBoon
	}
	r := &sys.state.Cfg.Roguelike
	boon := r.Boon(boonID)
	if boon == nil {
		return ReasonBadBoon
	}
	oldMax := player.Attr.MaxHP
	oldHP := player.HP
	player.AddBoon(boon.ID, boon.MaxStack)
	attr.RecalcWith(player, r)
	if player.Alive() {
		if player.Attr.MaxHP > oldMax {
			player.SetHP(min(player.Attr.MaxHP, oldHP+(player.Attr.MaxHP-oldMax)))
		} else {
			player.SetHP(min(player.Attr.MaxHP, oldHP))
		}
	} else {
		player.SetHP(0)
	}
	player.PendingOffer = nil
	player.RunDirty = true
	player.Notices = append(player.Notices, fmt.Sprintf("获得祝福「%s」", boon.Name))
	return ""
}

// RerollBoon 消耗一次局内重随次数，重新抽取当前祝福提案的 3 个候选（尽量避开原候选）。
func (sys *System) RerollBoon(player *core.Entity) string {
	if player == nil || player.PendingOffer == nil {
		return ReasonNoOffer
	}
	if player.RunRerolls <= 0 {
		return ReasonNoRerolls
	}
	prev := player.PendingOffer
	next := sys.RollOffer(player, prev.RoomID, prev.GuaranteedRare, prev.Choices)
	if next == nil {
		return ReasonNoOffer
	}
	player.RunRerolls--
	player.PendingOffer = next
	player.RunDirty = true
	return ""
}

// SettleVictory 在首领房清完时调用：设置通关状态、更新副本战绩与解锁下一难度档位、
// 计算并发放全额魂晶，并写入 player.PendingSummary 供会话在本 tick 立即推送。
func (sys *System) SettleVictory(player *core.Entity) *pb.RunSummary {
	if player == nil || sys.scene == nil {
		return nil
	}
	level := &sys.state.Level
	r := &sys.state.Cfg.Roguelike
	level.RunPhase = core.RunPhaseVictory
	level.Version++

	meta := player.EnsureMeta()
	rec := meta.EnsureRecord(sys.scene.ID)
	rec.Clears++
	firstClear := rec.Clears == 1
	durationMs := int(max(0, sys.state.Now()-level.StartedAt))
	newRecord := firstClear
	if rec.BestTimeMs == 0 || (durationMs > 0 && durationMs < rec.BestTimeMs) {
		rec.BestTimeMs = durationMs
		newRecord = true
	}
	if level.Kills > rec.BestKills {
		rec.BestKills = level.Kills
	}
	if level.Tier > rec.BestTier {
		rec.BestTier = level.Tier
		newRecord = true
	}
	nextTier := min(r.MaxTier(), max(rec.UnlockedTier, level.Tier+1))
	rec.UnlockedTier = nextTier

	noDeathBonus := 0
	if level.Deaths == 0 {
		noDeathBonus = r.NoDeathBonusShards
	}
	firstClearBonus := 0
	if firstClear {
		firstClearBonus = r.FirstClearBonusShards
	}
	base := sys.scene.ShardReward + level.RoomsCleared*r.RoomClearShards + noDeathBonus + firstClearBonus
	shardsEarned := scaleShards(player, r, level.Tier, base) + player.RunShards
	meta.Shards += shardsEarned
	player.MetaDirty = true

	summary := &pb.RunSummary{
		SceneId:      proto.String(sys.scene.ID),
		SceneName:    proto.String(sys.scene.Name),
		Tier:         core.I32(level.Tier),
		Victory:      proto.Bool(true),
		DurationMs:   core.I32(durationMs),
		Kills:        core.I32(level.Kills),
		Deaths:       core.I32(level.Deaths),
		RoomsCleared: core.I32(level.RoomsCleared),
		RoomsTotal:   core.I32(level.RoomsTotal),
		ShardsEarned: core.I32(shardsEarned),
		FirstClear:   proto.Bool(firstClear),
		NewRecord:    proto.Bool(newRecord),
		Boons:        ActiveBoonsPB(player),
		CanContinue:  proto.Bool(true),
		TotalShards:  core.I32(meta.Shards),
	}
	player.PendingSummary = summary
	return summary
}

// SettleRetreat 在副本未通关时撤退或重开调用：计算部分魂晶并计入 Meta.Shards，
// 返回结算摘要（由调用方决定是否带回主城在 Welcome 后推送）。
func (sys *System) SettleRetreat(player *core.Entity) *pb.RunSummary {
	if player == nil || sys.scene == nil {
		return nil
	}
	level := &sys.state.Level
	r := &sys.state.Cfg.Roguelike
	level.RunPhase = core.RunPhaseRetreated
	level.Version++

	meta := player.EnsureMeta()
	durationMs := int(max(0, sys.state.Now()-level.StartedAt))
	base := level.RoomsCleared * r.RoomClearShards
	shardsEarned := scaleShards(player, r, level.Tier, base) + player.RunShards
	meta.Shards += shardsEarned
	player.MetaDirty = true

	return &pb.RunSummary{
		SceneId:      proto.String(sys.scene.ID),
		SceneName:    proto.String(sys.scene.Name),
		Tier:         core.I32(level.Tier),
		Victory:      proto.Bool(false),
		DurationMs:   core.I32(durationMs),
		Kills:        core.I32(level.Kills),
		Deaths:       core.I32(level.Deaths),
		RoomsCleared: core.I32(level.RoomsCleared),
		RoomsTotal:   core.I32(level.RoomsTotal),
		ShardsEarned: core.I32(shardsEarned),
		FirstClear:   proto.Bool(false),
		NewRecord:    proto.Bool(false),
		Boons:        ActiveBoonsPB(player),
		CanContinue:  proto.Bool(false),
		TotalShards:  core.I32(meta.Shards),
	}
}

// scaleShards 将基础魂晶 base 按副本难度倍率与玩家圣坛「魂晶聚灵」百分比放大（全部整数向下取整）。
func scaleShards(player *core.Entity, r *config.Roguelike, tier int, base int) int {
	if base <= 0 {
		return 0
	}
	tierDef, _ := r.Tier(tier)
	mods := core.ComputeBoonMods(player, r)
	scaled := config.ScaleBasisPoints(base, tierDef.ShardMult)
	scaled = config.ScaleBasisPoints(scaled, config.OneHundredPercent+mods.ShardPct)
	return scaled
}

// BuyTalent 在主城庇护圣坛消耗魂晶升级一条永久天赋，重算属性并回满生命。
func (sys *System) BuyTalent(player *core.Entity, talentID string) string {
	if sys.scene == nil || !sys.scene.Town {
		return ReasonTownOnly
	}
	if player == nil || !player.Alive() {
		return ReasonDead
	}
	r := &sys.state.Cfg.Roguelike
	talent := r.Talent(talentID)
	if talent == nil {
		return ReasonBadTalent
	}
	meta := player.EnsureMeta()
	rank := meta.Talents[talent.ID]
	cost, ok := talent.CostForNext(rank)
	if !ok {
		return ReasonMaxRank
	}
	if meta.Shards < cost {
		return ReasonNoShards
	}
	meta.Shards -= cost
	meta.Talents[talent.ID] = rank + 1
	attr.RecalcWith(player, r)
	player.SetHP(player.Attr.MaxHP)
	player.MetaDirty = true
	player.Notices = append(player.Notices, fmt.Sprintf("圣坛升级：「%s」Lv.%d", talent.Name, rank+1))
	return ""
}

// SalvageItem 分解玩家背包里的装备为魂晶（委托给 item.Salvage）。
func (sys *System) SalvageItem(player *core.Entity, uid int) string {
	if player == nil || !player.Alive() {
		return ReasonDead
	}
	if owned := player.Owned(uid); owned != nil && owned.Slot != "" {
		return ReasonEquippedNoSalv
	}
	shards, name, ok := item.Salvage(sys.state, player, uid)
	if !ok {
		return ReasonCannotSalvage
	}
	player.Notices = append(player.Notices, fmt.Sprintf("分解「%s」，获得 %d 魂晶", name, shards))
	return ""
}

// ActiveBoonsPB 按确定性顺序把玩家本局获得的祝福列表编码为 protobuf。
func ActiveBoonsPB(player *core.Entity) []*pb.ActiveBoon {
	if player == nil || len(player.RunBoons) == 0 {
		return nil
	}
	out := make([]*pb.ActiveBoon, 0, len(player.RunBoons))
	seen := make(map[string]bool, len(player.RunBoons))
	for _, id := range player.RunBoonOrder {
		if stacks := player.RunBoons[id]; stacks > 0 && !seen[id] {
			seen[id] = true
			out = append(out, &pb.ActiveBoon{
				Id:     proto.String(id),
				Stacks: core.I32(stacks),
			})
		}
	}
	var extra []string
	for id, stacks := range player.RunBoons {
		if stacks > 0 && !seen[id] {
			extra = append(extra, id)
		}
	}
	slices.Sort(extra)
	for _, id := range extra {
		out = append(out, &pb.ActiveBoon{
			Id:     proto.String(id),
			Stacks: core.I32(player.RunBoons[id]),
		})
	}
	return out
}
