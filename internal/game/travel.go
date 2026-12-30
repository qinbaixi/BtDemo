package game

import (
	"log"

	"google.golang.org/protobuf/proto"

	"github.com/qinbaixi/BtDemo/internal/config"
	"github.com/qinbaixi/BtDemo/internal/game/attr"
	"github.com/qinbaixi/BtDemo/internal/game/core"
	"github.com/qinbaixi/BtDemo/internal/game/portal"
	"github.com/qinbaixi/BtDemo/internal/game/roguelike"
	"github.com/qinbaixi/BtDemo/internal/pb"
)

// 换场景、换线（迁移）。
//
//	源场景（自己的 goroutine）                Manager（拿锁）            目标场景（自己的 goroutine）
//	1. 踩传送门 / 交互 / 进副本 / 回城 / 切线：检查条件
//	2. 发 Travel（客户端播放转场幕布与标题卡）
//	3. 打包：清掉只属于这个场景的状态（Buff、目标、仇恨、路径……），冷却换成“还剩几秒”
//	4. TakeOut：收回宠物，角色移出场景
//	5. depart ─────────────────────────────▶ 选目标线（副本按 tier 新开），角色进入迁移途中
//	6. target.Do(arrive) ─────────────────────────────────────────────▶ 7. arrived：角色归目标场景
//	                                                                    8. 冷却按新时钟还原，放到落点
//	                                                                    9. Bring：重新发全部东西（含 RunSummary）
//
// 角色实体对象本身跟着走（ID、等级、背包、装备、技能、元进度都不变）；第 4 步之后源场景不再碰它，
// 第 7 步之前只有 Manager（拿着锁）会碰这个会话，所以两个 goroutine 不会同时动同一个角色。
// 宠物在源场景收回，到了目标场景由宠物系统重新召唤。

// combatCooldown 是最近一次挨打或出手之后多少毫秒内算“在战斗中”，这期间不能切线、进副本或野外回城。
const combatCooldown config.Millis = 5000

// Travel.reason 的标准取值。
const (
	travelEnterDungeon = "enter_dungeon"
	travelReturnTown   = "return_town"
	travelRetry        = "retry"
	travelPortal       = "portal"
	travelSwitchLine   = "switch_line"
)

// 不能迁移的原因（以提示消息发给玩家）。
const (
	reasonDead           = "死亡时不能换线"
	reasonInCombat       = "战斗中不能换线"
	reasonSameLine       = "你已经在这条线了"
	reasonSingleScene    = "这里没有别的线"
	reasonDungeon        = "副本里不能换线"
	reasonNoPortal       = "请靠近传送门"
	reasonDeadPortal     = "死亡时不能使用传送门"
	reasonNotDungeon     = "目标不是副本"
	reasonBadTier        = "无效的副本难度"
	reasonTierLocked     = "该难度尚未解锁"
	reasonDeadEnter      = "死亡时不能进入副本"
	reasonInCombatEnter  = "战斗中不能进入副本"
	reasonAlreadyInTown  = "你已经在主城了"
	reasonDeadReturn     = "死亡时不能回城"
	reasonInCombatReturn = "战斗中不能回城"
	reasonRetryDungeon   = "只能在副本中重新挑战"
)

// travelOptions 描述一次场景迁移的附加语义（难度、原因、落点、回满血、重置肉鸽与撤退结算）。
type travelOptions struct {
	tier           int
	reason         string
	returnToSpawn  bool
	healFull       bool
	resetRun       bool
	pendingSummary *pb.RunSummary
}

// travelPack 是角色离开源场景时记下的、要按目标场景的时钟还原的东西。
type travelPack struct {
	cooldowns      map[string]config.Millis // 技能 ID -> 还要冷却多少毫秒
	petSwapIn      config.Millis            // 还要多少毫秒才能换宠物
	x, y           float64                  // 离开时的位置（换线时落在同一个位置）
	returnToSpawn  bool                     // 落在目标场景的出生点（回城/同副本重开）
	healFull       bool                     // 到达后回满生命并清空死亡状态
	resetRun       bool                     // 清理局内肉鸽状态
	pendingSummary *pb.RunSummary           // 撤退回城时携带，到达主城发完 Welcome 后安全推送
}

// packPlayer 清掉角色身上只属于源场景的状态，记下要带走的计时。
// 切场景时 Buff 和减益全部清掉（和多数 MMO 一样）。
func packPlayer(player *core.Entity, now config.Millis, opts travelOptions, r *config.Roguelike) travelPack {
	// 前摇、击退和韧性是源场景里的事（击退路线还是源场景的坐标），不带过去
	player.Windup, player.Knock = nil, nil
	player.PoiseTaken, player.PoiseHitAt = 0, 0
	player.StunUntil = 0
	player.Guard = core.Guard{}
	pack := travelPack{
		cooldowns:      map[string]config.Millis{},
		petSwapIn:      max(0, player.PetSwapAt-now),
		x:              player.X,
		y:              player.Y,
		returnToSpawn:  opts.returnToSpawn,
		healFull:       opts.healFull,
		resetRun:       opts.resetRun,
		pendingSummary: opts.pendingSummary,
	}
	for skillID, readyAt := range player.Cooldowns {
		if left := readyAt - now; left > 0 {
			pack.cooldowns[skillID] = left
		}
	}
	player.Buffs = nil
	player.PendingSummary = nil
	player.BindRoguelike(r)
	if opts.resetRun {
		player.ResetRunState(r)
	}
	attr.RecalcWith(player, r)
	if opts.healFull {
		player.Dead = false
		player.RespawnAt = 0
		player.HP = player.Attr.MaxHP
	}
	player.Target, player.LastAttacker = 0, 0
	player.LastHitAt, player.LastDealtAt, player.AmbushUntil = 0, 0, 0
	player.Steering = core.Steering{}
	player.Control = core.Control{}
	player.AITicks = nil
	player.Checkpoint = nil // 存档点只在这个场景里算
	player.Dirty = 0        // 进入目标场景时周围的玩家收到完整的 Enter
	return pack
}

// unpackPlayer 按目标场景的时钟 now 还原冷却和换宠物的计时。
func unpackPlayer(player *core.Entity, pack travelPack, now config.Millis) {
	player.Cooldowns = map[string]config.Millis{}
	for skillID, left := range pack.cooldowns {
		player.Cooldowns[skillID] = now + left
	}
	player.PetSwapAt = 0
	if pack.petSwapIn > 0 {
		player.PetSwapAt = now + pack.petSwapIn
	}
}

// inCombat 报告 player 最近 combatCooldown 毫秒内有没有挨打或出手。
func inCombat(player *core.Entity, now config.Millis) bool {
	hitRecently := player.LastHitAt > 0 && now-player.LastHitAt < combatCooldown
	dealtRecently := player.LastDealtAt > 0 && now-player.LastDealtAt < combatCooldown
	return hitRecently || dealtRecently
}

// clearDungeonRunState 在离开副本或进入主城时清掉局内肉鸽状态，不触发非副本场景下发空的 RunState。
func clearDungeonRunState(player *core.Entity) {
	player.RunBoons = nil
	player.RunBoonOrder = nil
	player.PendingOffer = nil
	player.RunShards = 0
	player.RunDirty = false
}

// travel 把会话 client 送去场景模板 templateID 的第 wantLine 线（0 = 让 Manager 选）。
// 在源场景 goroutine 上调用，调用之后这个场景不再碰 client。
func (scene *Scene) travel(client *Session, templateID string, wantLine int) {
	template := scene.manager.cfg.Scenes.Scene(templateID)
	reason := travelPortal
	switch {
	case wantLine > 0 || (templateID == scene.Template.ID && (template == nil || !template.Dungeon())):
		reason = travelSwitchLine
	case template != nil && template.Dungeon():
		reason = travelEnterDungeon
	case scene.Template.Dungeon() && template != nil && template.Town:
		reason = travelReturnTown
	}
	opts := travelOptions{
		reason:        reason,
		returnToSpawn: template != nil && template.Dungeon() && templateID == scene.Template.ID,
		healFull:      template != nil && (template.Dungeon() || template.Town),
		resetRun:      scene.Template.Dungeon() || (template != nil && template.Dungeon()),
	}
	scene.travelWith(client, templateID, wantLine, opts)
}

// travelWith 按 opts 执行一次带完整语义的跨场景迁移。
func (scene *Scene) travelWith(client *Session, templateID string, wantLine int, opts travelOptions) {
	template := scene.manager.cfg.Scenes.Scene(templateID)
	if template == nil {
		return
	}
	player := client.Player
	pack := packPlayer(player, scene.State.Now(), opts, &scene.State.Cfg.Roguelike)
	reason := opts.reason
	if reason == "" {
		reason = travelPortal
	}
	scene.Sessions.SendTravel(client, &pb.Travel{
		Scene:    proto.String(template.Name),
		SceneId:  proto.String(template.ID),
		Subtitle: proto.String(template.Subtitle),
		Reason:   proto.String(reason),
		Dungeon:  proto.Bool(template.Dungeon()),
	})
	scene.Sessions.TakeOut(client)
	from := scene.Template.ID
	target := scene.manager.depart(client, templateID, wantLine, opts.tier)
	if target == nil {
		return // 正在停服：Manager 已经删掉角色、断开连接
	}
	accepted := target.Do(func() { target.arrive(client, player, pack, from) })
	if !accepted {
		scene.manager.lost(client)
	}
}

// arrive 在目标场景接收从场景模板 from 过来的角色。在目标场景 goroutine 上运行。
func (scene *Scene) arrive(client *Session, player *core.Entity, pack travelPack, from string) {
	scene.manager.arrived(client)
	r := &scene.State.Cfg.Roguelike
	player.BindRoguelike(r)

	x, y := pack.x, pack.y // 换线：落在原来的位置
	if pack.returnToSpawn {
		x, y = scene.State.ScatterAround(scene.State.Cfg.World.Player.Spawn)
	} else if from != scene.Template.ID {
		x, y = scene.Portals.Arrival(from, scene.State.Cfg.World.Player.Spawn)
	}
	unpackPlayer(player, pack, scene.State.Now())

	switch {
	case scene.Template.Dungeon():
		player.ResetRunState(r)
		player.Dead = false
		player.RespawnAt = 0
		player.Guard = core.Guard{}
		attr.RecalcWith(player, r)
		player.HP = player.Attr.MaxHP
		scene.State.Level.RunPhase = core.RunPhaseActive
		scene.State.Level.StartedAt = scene.State.Now()
		scene.State.Level.RoomsTotal = scene.Template.CombatRoomCount()
		scene.State.Level.Version++
		player.EnsureMeta().EnsureRecord(scene.Template.ID).Attempts++
		player.MetaDirty = true
		if scene.Roguelike != nil {
			scene.Roguelike.TryOpeningBoon(player)
		}
	case scene.Template.Town:
		clearDungeonRunState(player)
		player.Dead = false
		player.RespawnAt = 0
		player.Guard = core.Guard{}
		attr.RecalcWith(player, r)
		player.HP = player.Attr.MaxHP
	default:
		if pack.resetRun {
			clearDungeonRunState(player)
		}
		attr.RecalcWith(player, r)
		if pack.healFull {
			player.Dead = false
			player.RespawnAt = 0
			player.HP = player.Attr.MaxHP
		}
	}
	if pack.pendingSummary != nil {
		player.PendingSummary = pack.pendingSummary
	}

	scene.Sessions.Bring(client, player, x, y)
	log.Printf(
		"player %d: entered %s line %d at (%.0f, %.0f)",
		player.ID,
		scene.Template.ID,
		scene.Line,
		player.X,
		player.Y,
	)
}

// eachPlayer 对场景里每个连着的玩家调用 fn（传送门检查用；断线的角色原地站着，不会被传走）。
func (scene *Scene) eachPlayer(fn func(*core.Entity)) {
	if scene.manager == nil {
		return // 单独运行的场景没有别的场景可去
	}
	scene.Sessions.Each(func(client *Session) {
		if client.Link() != nil {
			fn(client.Player)
		}
	})
}

// leaveViaPortal 通过非副本目标传送门离开当前场景；若从进行中的副本撤离，补做撤退结算以免丢失魂晶。
func (scene *Scene) leaveViaPortal(client *Session, target *config.Scene) {
	reason := travelPortal
	var summary *pb.RunSummary
	if scene.Template.Dungeon() {
		if target.Town {
			reason = travelReturnTown
		}
		if scene.State.Level.RunPhase != core.RunPhaseVictory && scene.Roguelike != nil {
			summary = scene.Roguelike.SettleRetreat(client.Player)
		}
	}
	scene.travelWith(client, target.ID, 0, travelOptions{
		reason:         reason,
		healFull:       target.Town,
		resetRun:       scene.Template.Dungeon(),
		pendingSummary: summary,
	})
}

// enterPortal 在玩家 player 在无需确认的传送门里站够了 Dwell 毫秒时调用：送他去传送门通往的场景。
func (scene *Scene) enterPortal(player *core.Entity, p *config.Portal) {
	client := scene.Sessions.ByPlayer(player.ID)
	if client == nil || scene.manager == nil {
		return
	}
	target := scene.manager.cfg.Scenes.Scene(p.To)
	if target == nil {
		return
	}
	scene.leaveViaPortal(client, target)
}

// 下面是 session.Host：会话系统处理不了的、跨场景或肉鸽流程的事交给场景。

// IsTown 报告当前场景是不是主城。
func (scene *Scene) IsTown() bool {
	return scene.Template != nil && scene.Template.Town
}

// Gone 在角色被删除之后告诉 Manager。
func (scene *Scene) Gone(client *Session) {
	if scene.manager != nil {
		scene.manager.gone(client, scene)
	}
}

// Lines 回答玩家的线路列表请求：这个场景模板的全部线。
func (scene *Scene) Lines(client *Session) *pb.LineList {
	if scene.manager == nil {
		return nil
	}
	return scene.manager.lineList(scene)
}

// SwitchLine 让玩家换到这个场景的第 wantLine 线：要活着、不在战斗中、那条线存在且没满。
func (scene *Scene) SwitchLine(client *Session, wantLine int) string {
	now := scene.State.Now()
	switch {
	case scene.manager == nil:
		return reasonSingleScene
	case scene.Template.Dungeon():
		return reasonDungeon
	case wantLine == scene.Line:
		return reasonSameLine
	case client.Player.Dead:
		return reasonDead
	case inCombat(client.Player, now):
		return reasonInCombat
	}
	if reason := scene.manager.canEnter(scene.Template.ID, wantLine); reason != "" {
		return reason
	}
	scene.travelWith(client, scene.Template.ID, wantLine, travelOptions{reason: travelSwitchLine})
	return ""
}

// InteractPortal 校验玩家活着且在目标传送门半径 + 80px 内；
// 目标是副本则以难度 0 开新副本，否则通过传送门前往（从副本撤离时结算魂晶并带回 RunSummary）。
func (scene *Scene) InteractPortal(client *Session, to string) string {
	if scene.manager == nil {
		return reasonSingleScene
	}
	player := client.Player
	if player.Dead {
		return reasonDeadPortal
	}
	p := scene.Portals.FindNear(player, to, portal.InteractMargin)
	if p == nil {
		return reasonNoPortal
	}
	target := scene.manager.cfg.Scenes.Scene(p.To)
	if target == nil {
		return reasonNoPortal
	}
	if target.Dungeon() {
		return scene.EnterDungeon(client, target.ID, 0)
	}
	scene.leaveViaPortal(client, target)
	return ""
}

// EnterDungeon 校验副本与难度解锁状态，开一份新的单人副本实例并送玩家进入。
// 在主城或靠近对应物理传送门时允许无视战斗冷却进入（避免门边野怪擦伤卡住入口）；
// 在野外远程切入须活着且脱战；已在副本内时随时允许切换或重开。
func (scene *Scene) EnterDungeon(client *Session, sceneID string, tier int) string {
	if scene.manager == nil {
		return reasonSingleScene
	}
	target := scene.manager.cfg.Scenes.Scene(sceneID)
	if target == nil || !target.Dungeon() {
		return reasonNotDungeon
	}
	r := &scene.State.Cfg.Roguelike
	if tier < 0 || tier > r.MaxTier() {
		return reasonBadTier
	}
	player := client.Player
	rec := player.EnsureMeta().EnsureRecord(sceneID)
	if tier > 0 && tier > rec.UnlockedTier {
		return reasonTierLocked
	}
	if !scene.Template.Dungeon() {
		if player.Dead {
			return reasonDeadEnter
		}
		nearPortal := scene.Portals.FindNear(player, target.ID, portal.InteractMargin) != nil
		if !scene.Template.Town && !nearPortal && inCombat(player, scene.State.Now()) {
			return reasonInCombatEnter
		}
	}
	scene.travelWith(client, target.ID, 0, travelOptions{
		tier:          tier,
		reason:        travelEnterDungeon,
		returnToSpawn: scene.Template.ID == target.ID,
		healFull:      true,
		resetRun:      true,
	})
	return ""
}

// ReturnTown 撤退回主城或重开当前副本：
//   - 在副本内随时可用（战斗中、死亡中、通关后均可）：未通关时结算部分魂晶；
//     retry=false 回到主城出生点并在 Welcome 后下发 RunSummary；retry=true 以同难度重开新副本。
//   - 在野外（如墓园）须活着且脱战，直接回到主城出生点。
func (scene *Scene) ReturnTown(client *Session, retry bool) string {
	if scene.manager == nil {
		return reasonSingleScene
	}
	player := client.Player
	if scene.Template.Dungeon() {
		var summary *pb.RunSummary
		if scene.State.Level.RunPhase != core.RunPhaseVictory && scene.Roguelike != nil {
			summary = scene.Roguelike.SettleRetreat(player)
		}
		if retry {
			scene.travelWith(client, scene.Template.ID, 0, travelOptions{
				tier:          scene.State.Level.Tier,
				reason:        travelRetry,
				returnToSpawn: true,
				healFull:      true,
				resetRun:      true,
			})
			return ""
		}
		town := scene.manager.cfg.Scenes.TownScene()
		if town == nil {
			return reasonSingleScene
		}
		scene.travelWith(client, town.ID, 0, travelOptions{
			reason:         travelReturnTown,
			returnToSpawn:  true,
			healFull:       true,
			resetRun:       true,
			pendingSummary: summary,
		})
		return ""
	}
	if retry {
		return reasonRetryDungeon
	}
	town := scene.manager.cfg.Scenes.TownScene()
	if town == nil || town.ID == scene.Template.ID {
		return reasonAlreadyInTown
	}
	if player.Dead {
		return reasonDeadReturn
	}
	if inCombat(player, scene.State.Now()) {
		return reasonInCombatReturn
	}
	scene.travelWith(client, town.ID, 0, travelOptions{
		reason:        travelReturnTown,
		returnToSpawn: true,
		healFull:      true,
	})
	return ""
}

// PickBoon 选择或跳过当前待选祝福，并立即刷新门开关状态解锁清完房间的出路。
func (scene *Scene) PickBoon(client *Session, boonID string, skip bool) string {
	if scene.Roguelike == nil {
		return roguelike.ReasonNoOffer
	}
	if reason := scene.Roguelike.PickBoon(client.Player, boonID, skip); reason != "" {
		return reason
	}
	scene.Level.RefreshGates()
	return ""
}

// RerollBoon 消耗一次局内重随次数刷新待选祝福。
func (scene *Scene) RerollBoon(client *Session) string {
	if scene.Roguelike == nil {
		return roguelike.ReasonNoOffer
	}
	return scene.Roguelike.RerollBoon(client.Player)
}

// BuyTalent 在主城圣坛升级永久天赋。
func (scene *Scene) BuyTalent(client *Session, talentID string) string {
	if scene.Roguelike == nil {
		return roguelike.ReasonTownOnly
	}
	return scene.Roguelike.BuyTalent(client.Player, talentID)
}

// SalvageItem 分解背包物品为魂晶。
func (scene *Scene) SalvageItem(client *Session, uid int) string {
	if scene.Roguelike == nil {
		return roguelike.ReasonCannotSalvage
	}
	return scene.Roguelike.SalvageItem(client.Player, uid)
}

// SceneInfo 是欢迎消息里的场景信息：场景、线号、主城/副本元信息、地图地址、房间/门与传送门。
func (scene *Scene) SceneInfo() *pb.SceneInfo {
	info := &pb.SceneInfo{
		Id:       proto.String(scene.Template.ID),
		Name:     proto.String(scene.Template.Name),
		Line:     core.I32(scene.Line),
		Map:      proto.String(MapURL(scene.Template)),
		Town:     proto.Bool(scene.Template.Town),
		Tier:     core.I32(scene.State.Level.Tier),
		Subtitle: proto.String(scene.Template.Subtitle),
	}
	if template := scene.Template; template.Dungeon() {
		info.Dungeon = proto.Bool(true)
		for _, area := range template.Layout.Rooms {
			room := &pb.RoomInfo{
				Id:    proto.String(area.ID),
				Title: proto.String(area.Title),
				X:     core.I32(area.X),
				Y:     core.I32(area.Y),
				W:     core.I32(area.W),
				H:     core.I32(area.H),
			}
			if cfg := template.Room(area.ID); cfg != nil {
				room.Waves = core.I32(len(cfg.Waves))
				room.Reward = proto.String(cfg.Reward)
				room.Dark = proto.Bool(cfg.Dark)
				room.Boss = proto.Bool(cfg.Boss)
				room.BoonOffer = proto.Bool(cfg.BoonOffer)
				if cfg.Key != "" {
					room.Key = proto.String(cfg.Key)
				}
			}
			info.Rooms = append(info.Rooms, room)
		}
		for _, gate := range template.Layout.Gates {
			info.Gates = append(info.Gates, &pb.GateInfo{
				Id:         proto.String(gate.ID),
				X:          core.I32(gate.X),
				Y:          core.I32(gate.Y),
				W:          core.I32(gate.W),
				H:          core.I32(gate.H),
				To:         proto.String(gate.To),
				Key:        proto.String(gate.Key),
				Bare:       proto.Bool(gate.Bare()),
				RewardHint: proto.String(gateRewardHint(template, gate)),
			})
		}
	}
	for _, p := range scene.Portals.List() {
		toName := p.To
		var target *config.Scene
		if scene.manager != nil {
			target = scene.manager.cfg.Scenes.Scene(p.To)
		} else if scene.State.Cfg != nil {
			target = scene.State.Cfg.Scenes.Scene(p.To)
		}
		if target != nil {
			toName = target.Name
		}
		kind := "field"
		confirm := false
		dwell := int(portal.Dwell)
		if target != nil && target.Dungeon() {
			kind = "dungeon"
			confirm = true
			dwell = 0
		} else if scene.Template.Dungeon() {
			kind = "exit"
		}
		info.Portals = append(info.Portals, &pb.PortalInfo{
			X:       core.I32(p.X),
			Y:       core.I32(p.Y),
			R:       core.I32(p.Radius),
			To:      proto.String(p.To),
			ToName:  proto.String(toName),
			Id:      proto.String(p.Name),
			Kind:    proto.String(kind),
			Confirm: proto.Bool(confirm),
			Dwell:   core.I32(dwell),
		})
	}
	return info
}

// gateRewardHint 把门通往的房间奖励映射为门牌上的精简中文提示。
func gateRewardHint(template *config.Scene, gate config.Gate) string {
	if gate.Bare() || gate.To == "" {
		return ""
	}
	if roomCfg := template.Room(gate.To); roomCfg != nil {
		switch {
		case roomCfg.Boss:
			return "首领"
		case roomCfg.Reward == config.RewardBoon:
			return "稀有祝福"
		case roomCfg.Reward == config.RewardGear:
			return "装备"
		case roomCfg.Reward == config.RewardHeal:
			return "回复"
		case roomCfg.BoonOffer:
			return "祝福 3选1"
		}
	}
	if roomHasPortal(template, gate.To) {
		return "出口"
	}
	return ""
}

// roomHasPortal 报告副本房间 roomID 的矩形内是否包含出口传送门（如 r7）。
func roomHasPortal(template *config.Scene, roomID string) bool {
	for i := range template.Layout.Rooms {
		area := &template.Layout.Rooms[i]
		if area.ID != roomID {
			continue
		}
		for _, p := range template.Layout.Portals {
			if area.Contains(float64(p.X), float64(p.Y), 0) {
				return true
			}
		}
		return false
	}
	return false
}

// MapURL 是浏览器下载场景模板地图的地址。
func MapURL(template *config.Scene) string {
	if template.Map == config.MapFile {
		return "/map.tmj" // 旧的单场景配置
	}
	return "/maps/" + template.Map
}
