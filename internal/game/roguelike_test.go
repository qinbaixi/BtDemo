package game

import (
	"math"
	"math/rand"
	"slices"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/qinbaixi/BtDemo/internal/config"
	"github.com/qinbaixi/BtDemo/internal/game/attr"
	"github.com/qinbaixi/BtDemo/internal/game/combat"
	"github.com/qinbaixi/BtDemo/internal/game/core"
	"github.com/qinbaixi/BtDemo/internal/game/portal"
	"github.com/qinbaixi/BtDemo/internal/game/roguelike"
	"github.com/qinbaixi/BtDemo/internal/game/session"
	"github.com/qinbaixi/BtDemo/internal/pb"
)

func pushMsg(manager *Manager, client *Session, msg *pb.ClientMsg, ticks int) {
	client.Inbox.Push(msg)
	pump(manager, ticks)
}

func lastToast(msgs []*pb.ServerMsg) string {
	text := ""
	for _, msg := range msgs {
		if msg.GetToast() != nil {
			text = msg.GetToast().GetText()
		}
	}
	return text
}

func lastRunState(msgs []*pb.ServerMsg) *pb.RunState {
	var run *pb.RunState
	for _, msg := range msgs {
		if msg.GetRun() != nil {
			run = msg.GetRun()
		}
	}
	return run
}

func lastMetaState(msgs []*pb.ServerMsg) *pb.MetaState {
	var meta *pb.MetaState
	for _, msg := range msgs {
		if msg.GetMeta() != nil {
			meta = msg.GetMeta()
		}
	}
	return meta
}

func lastRunSummary(msgs []*pb.ServerMsg) *pb.RunSummary {
	var summary *pb.RunSummary
	for _, msg := range msgs {
		if msg.GetSummary() != nil {
			summary = msg.GetSummary()
		}
	}
	return summary
}

func lastTravel(msgs []*pb.ServerMsg) *pb.Travel {
	var tr *pb.Travel
	for _, msg := range msgs {
		if msg.GetTravel() != nil {
			tr = msg.GetTravel()
		}
	}
	return tr
}

// 1. 副本入口门（confirm=true）绝不自动驻留传送；InteractPortal 与 EnterDungeon 可顺滑进入，
// 并校验 Welcome 图鉴、PortalInfo 元数据、Travel 语义字段及 GateInfo 奖励提示。
func TestConfirmPortalAndDungeonEntry(t *testing.T) {
	manager := shippedManager(t)
	client := attachNow(t, manager, session.NewLink(), "")
	village := sceneOf(manager, client)
	msgs := sentMessages(t, client)
	welcome := lastWelcome(msgs)
	if welcome == nil {
		t.Fatal("missing initial Welcome")
	}
	if len(welcome.GetBoons()) != 22 || len(welcome.GetTalents()) != 7 ||
		len(welcome.GetDungeons()) != 2 || len(welcome.GetSynergies()) != 4 {
		t.Fatalf("unexpected Welcome catalogs: boons=%d talents=%d dungeons=%d synergies=%d",
			len(welcome.GetBoons()), len(welcome.GetTalents()),
			len(welcome.GetDungeons()), len(welcome.GetSynergies()))
	}
	sceneInfo := welcome.GetScene()
	if !sceneInfo.GetTown() || sceneInfo.GetSubtitle() != "庇护所" {
		t.Fatalf("village SceneInfo = %v", sceneInfo)
	}
	if lastMetaState(msgs) == nil {
		t.Fatal("initial join should push MetaState")
	}

	var fieldPortal, dungeonPortal *pb.PortalInfo
	for _, p := range sceneInfo.GetPortals() {
		switch p.GetTo() {
		case "graveyard":
			fieldPortal = p
		case "wolf_trail":
			dungeonPortal = p
		}
	}
	if fieldPortal == nil || fieldPortal.GetKind() != "field" || fieldPortal.GetConfirm() || fieldPortal.GetDwell() != int32(portal.Dwell) {
		t.Fatalf("field portal metadata = %v", fieldPortal)
	}
	if dungeonPortal == nil || dungeonPortal.GetKind() != "dungeon" || !dungeonPortal.GetConfirm() || dungeonPortal.GetDwell() != 0 || dungeonPortal.GetId() != "to_wolf_trail" {
		t.Fatalf("dungeon portal metadata = %v", dungeonPortal)
	}

	// 站在副本入口传送门正中超过 2 秒，绝不能自动传走
	player := client.Player
	moveTo(village, player, float64(dungeonPortal.GetX()), float64(dungeonPortal.GetY()))
	pump(manager, 40)
	if sceneOf(manager, client) != village {
		t.Fatal("standing on a confirm=true dungeon portal must NOT auto-dwell teleport")
	}

	// 走远后按交互应被拒绝
	moveTo(village, player, 520, 800)
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_InteractPortal{InteractPortal: &pb.InteractPortal{To: proto.String("wolf_trail")}},
	}, 2)
	if sceneOf(manager, client) != village || lastToast(sentMessages(t, client)) != reasonNoPortal {
		t.Fatal("InteractPortal far from portal should be refused")
	}

	// 未解锁进阶难度时，EnterDungeon tier=1 应被拒绝
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("wolf_trail"),
			Tier:  proto.Int32(1),
		}},
	}, 2)
	if sceneOf(manager, client) != village || lastToast(sentMessages(t, client)) != reasonTierLocked {
		t.Fatal("entering locked tier 1 should be refused")
	}

	// 靠近副本门（r + 50px <= r + 80px）交互进入，收到富 Travel 与新副本 Welcome
	moveTo(village, player, float64(dungeonPortal.GetX()), float64(dungeonPortal.GetY())+float64(dungeonPortal.GetR()+50))
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_InteractPortal{InteractPortal: &pb.InteractPortal{To: proto.String("wolf_trail")}},
	}, 4)

	dungeon := sceneOf(manager, client)
	if dungeon == nil || dungeon.Template.ID != "wolf_trail" {
		t.Fatalf("player should enter wolf_trail, got %v", dungeon)
	}
	if dungeon.State.Level.RunPhase != core.RunPhaseActive || dungeon.State.Level.RoomsTotal != 6 {
		t.Fatalf("dungeon level init = %+v", dungeon.State.Level)
	}
	if rec := player.EnsureMeta().EnsureRecord("wolf_trail"); rec.Attempts != 1 {
		t.Fatalf("wolf_trail attempts = %d, want 1", rec.Attempts)
	}

	arriveMsgs := sentMessages(t, client)
	tr := lastTravel(arriveMsgs)
	if tr == nil || tr.GetSceneId() != "wolf_trail" || tr.GetReason() != travelEnterDungeon || !tr.GetDungeon() || tr.GetSubtitle() != "单人肉鸽试炼" {
		t.Fatalf("rich Travel packet = %v", tr)
	}
	dw := lastWelcome(arriveMsgs)
	if dw == nil || !dw.GetResumed() || !dw.GetScene().GetDungeon() || dw.GetScene().GetTier() != 0 {
		t.Fatalf("dungeon Welcome = %v", dw)
	}
	// 检查副本门牌中文提示与出口门类型
	hints := map[string]string{}
	for _, g := range dw.GetScene().GetGates() {
		hints[g.GetId()] = g.GetRewardHint()
	}
	wantHints := map[string]string{
		"g_r1_in":  "祝福 3选1",
		"g_r1_out": "回复",
		"g_r2_a":   "稀有祝福",
		"g_r2_b":   "装备",
		"g_r5_out": "首领",
		"g_r6_out": "出口",
	}
	for id, want := range wantHints {
		if hints[id] != want {
			t.Errorf("gate %s reward_hint = %q, want %q", id, hints[id], want)
		}
	}
	for _, p := range dw.GetScene().GetPortals() {
		if p.GetKind() != "exit" || p.GetConfirm() || p.GetDwell() != int32(portal.Dwell) {
			t.Fatalf("dungeon exit portal = %v", p)
		}
	}
}

// 2. 清房触发 3 选 1 祝福提案并锁住出门；重随刷新候选；选祝福更新属性/羁绊并开门；跳过发魂晶；先祖赐福开局弹出且不锁 r0。
func TestBoonOfferRerollPickAndSkip(t *testing.T) {
	manager := shippedManager(t)
	client := attachNow(t, manager, session.NewLink(), "")
	player := client.Player
	// 赋予「先祖赐福」天赋验证开局祝福（r0 不被锁门）
	player.EnsureMeta().Talents["opening_boon"] = 1

	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("wolf_trail"),
			Tier:  proto.Int32(0),
		}},
	}, 4)
	scene := sceneOf(manager, client)
	if scene == nil || scene.Template.ID != "wolf_trail" {
		t.Fatal("failed to enter wolf_trail")
	}
	if !scene.State.Level.OpeningOffered || player.PendingOffer == nil || player.PendingOffer.RoomID != "r0" {
		t.Fatalf("opening_boon should open r0 offer, offered=%v offer=%+v", scene.State.Level.OpeningOffered, player.PendingOffer)
	}
	if !gateOpen(t, scene, "g_r1_in") {
		t.Fatal("opening boon in r0 must NOT lock g_r1_in")
	}
	// 先跳过开局祝福拿跳过魂晶
	skipShards := player.PendingOffer.SkipShards
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_PickBoon{PickBoon: &pb.PickBoon{Skip: proto.Bool(true)}},
	}, 2)
	if player.PendingOffer != nil || player.RunShards != skipShards {
		t.Fatalf("skipping opening boon: offer=%v runShards=%d want %d", player.PendingOffer, player.RunShards, skipShards)
	}

	// 进 r1 清两波
	moveTo(scene, player, 460, 2840)
	pump(manager, 1)
	for wave := 1; wave <= 2; wave++ {
		for _, m := range roomMonsters(scene, "r1") {
			scene.Combat.Kill(m, player)
		}
		pump(manager, 40)
	}
	if player.PendingOffer == nil || len(player.PendingOffer.Choices) != 3 {
		t.Fatalf("r1 clear should produce 3 boon choices, got %+v", player.PendingOffer)
	}
	if gateOpen(t, scene, "g_r1_out") {
		t.Fatal("g_r1_out must remain closed while r1 boon offer is pending")
	}
	if scene.State.Level.RoomsCleared != 1 {
		t.Fatalf("RoomsCleared = %d, want 1", scene.State.Level.RoomsCleared)
	}

	// 重随一次：扣除 1 次重随并尽量避开原候选
	beforeChoices := slices.Clone(player.PendingOffer.Choices)
	beforeRerolls := player.RunRerolls
	if beforeRerolls < 1 {
		t.Fatalf("base rerolls should be >= 1, got %d", beforeRerolls)
	}
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{Msg: &pb.ClientMsg_RerollBoon{RerollBoon: &pb.RerollBoon{}}}, 2)
	if player.RunRerolls != beforeRerolls-1 {
		t.Fatalf("RunRerolls = %d, want %d", player.RunRerolls, beforeRerolls-1)
	}
	for _, id := range player.PendingOffer.Choices {
		if slices.Contains(beforeChoices, id) {
			t.Fatalf("reroll should avoid previous choices %v, got %v", beforeChoices, player.PendingOffer.Choices)
		}
	}
	if run := lastRunState(sentMessages(t, client)); run == nil || run.GetOffer() == nil || run.GetRerolls() != int32(player.RunRerolls) {
		t.Fatalf("RunState after reroll = %v", run)
	}
	// 用光重随后再重随应被拒绝
	pushMsg(manager, client, &pb.ClientMsg{Msg: &pb.ClientMsg_RerollBoon{RerollBoon: &pb.RerollBoon{}}}, 2)
	if lastToast(sentMessages(t, client)) != roguelike.ReasonNoRerolls {
		t.Fatal("rerolling with 0 rerolls should return ReasonNoRerolls")
	}

	// 选第一个祝福 -> 立即开门并推送 RunState
	picked := player.PendingOffer.Choices[0]
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_PickBoon{PickBoon: &pb.PickBoon{BoonId: proto.String(picked)}},
	}, 2)
	if player.PendingOffer != nil || player.BoonStacks(picked) != 1 || !gateOpen(t, scene, "g_r1_out") {
		t.Fatalf("after pick: offer=%v stacks=%d g_r1_out=%v", player.PendingOffer, player.BoonStacks(picked), gateOpen(t, scene, "g_r1_out"))
	}
	if run := lastRunState(sentMessages(t, client)); run == nil || run.GetOffer() != nil || len(run.GetBoons()) != 1 {
		t.Fatalf("RunState after pick = %v", run)
	}

	// 验证同流派 2 层羁绊同步与诅咒祝福（blood_pact）的 HP 上限钳制
	baseAtk := player.Attr.Atk
	player.PendingOffer = &core.BoonOffer{
		RoomID:     "r2",
		Choices:    []string{"blood_pact", "iron_bastion", "executioner"},
		SkipShards: 15,
	}
	player.SetHP(player.Attr.MaxHP)
	oldMaxHP := player.Attr.MaxHP
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_PickBoon{PickBoon: &pb.PickBoon{BoonId: proto.String("blood_pact")}},
	}, 2)
	if player.Attr.MaxHP >= oldMaxHP || player.HP != player.Attr.MaxHP || player.Attr.Atk <= baseAtk {
		t.Fatalf("blood_pact should shrink MaxHP (clamp HP) and boost Atk: hp=%d/%d (was %d), atk=%d (was %d)",
			player.HP, player.Attr.MaxHP, oldMaxHP, player.Attr.Atk, baseAtk)
	}
	// 再选 1 层 bulwark 祝福激活 2 层铁壁羁绊
	player.PendingOffer = &core.BoonOffer{
		RoomID:     "r2",
		Choices:    []string{"iron_bastion"},
		SkipShards: 15,
	}
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_PickBoon{PickBoon: &pb.PickBoon{BoonId: proto.String("iron_bastion")}},
	}, 2)
	run := lastRunState(sentMessages(t, client))
	bulwarkTier := int32(0)
	for _, syn := range run.GetSynergies() {
		if syn.GetTag() == config.TagBulwark {
			bulwarkTier = syn.GetTier()
		}
	}
	if bulwarkTier != 2 {
		t.Fatalf("expected bulwark synergy tier 2 after 2 bulwark boons, got %+v", run.GetSynergies())
	}
}

// 3. 副本中途（战斗中且阵亡状态）撤退回城：发放部分魂晶、清掉局内祝福、复活回满血、回到晨曦村出生点，
// 并在 Welcome 之后安全推送 RunSummary{victory: false, can_continue: false}；同时验证野外回城规则。
func TestReturnTownMidFightAndWhileDead(t *testing.T) {
	manager := shippedManager(t)
	client := attachNow(t, manager, session.NewLink(), "")
	player := client.Player

	// 从晨曦村直接进亡者地穴（crypt 没有直接回 village 的物理门，测试 returnToSpawn 回到晨曦村出生点）
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("crypt"),
			Tier:  proto.Int32(0),
		}},
	}, 4)
	crypt := sceneOf(manager, client)
	if crypt == nil || crypt.Template.ID != "crypt" {
		t.Fatal("failed to enter crypt")
	}

	// 清 r1（第 2 波骷髅兵倒下会变骨堆，需要把骨堆也打散才算清房）并拿一个祝福
	player.HP = player.Attr.MaxHP * 100
	player.Attr.MaxHP = player.HP
	moveTo(crypt, player, 800, 620)
	pump(manager, 1)
	for round := 0; round < 6 && roomStatus(t, crypt, "r1").Phase != core.RoomClear; round++ {
		for _, m := range roomMonsters(crypt, "r1") {
			crypt.Combat.Kill(m, player)
		}
		pump(manager, 40)
	}
	if roomStatus(t, crypt, "r1").Phase != core.RoomClear || player.PendingOffer == nil {
		t.Fatalf("crypt r1 should clear and open a boon offer, phase=%v offer=%+v",
			roomStatus(t, crypt, "r1").Phase, player.PendingOffer)
	}
	chosen := player.PendingOffer.Choices[0]
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_PickBoon{PickBoon: &pb.PickBoon{BoonId: proto.String(chosen)}},
	}, 2)

	// 走进 r2 开打，然后让玩家直接阵亡（战斗中 + 阵亡）
	moveTo(crypt, player, 800, 1200)
	pump(manager, 1)
	crypt.Combat.Kill(player, nil)
	player.LastHitAt = crypt.State.Now()
	if !player.Dead || player.RespawnAt <= 0 {
		t.Fatal("player should be dead before retreating")
	}

	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_ReturnTown{ReturnTown: &pb.ReturnTown{Retry: proto.Bool(false)}},
	}, 4)

	village := sceneOf(manager, client)
	if village == nil || village.Template.ID != "village" {
		t.Fatalf("ReturnTown from crypt should land in village, got %v", village)
	}
	if player.Dead || player.RespawnAt != 0 || player.HP != player.Attr.MaxHP {
		t.Fatalf("retreating while dead must revive and heal full HP: dead=%v respawnAt=%d hp=%d/%d",
			player.Dead, player.RespawnAt, player.HP, player.Attr.MaxHP)
	}
	if len(player.RunBoons) != 0 || player.PendingOffer != nil || player.RunShards != 0 {
		t.Fatalf("run state should be cleared on return to town: boons=%v offer=%v shards=%d",
			player.RunBoons, player.PendingOffer, player.RunShards)
	}
	spawnPt := village.State.Cfg.World.Player.Spawn
	if dist := math.Hypot(player.X-float64(spawnPt.X), player.Y-float64(spawnPt.Y)); dist > float64(spawnPt.Spread+80) {
		t.Fatalf("should arrive at village spawn (%.0f, %.0f), got (%.0f, %.0f)",
			float64(spawnPt.X), float64(spawnPt.Y), player.X, player.Y)
	}
	// 清了 1 间战斗房：12（room_clear）+ 12（RunShards）= 24 魂晶
	if player.EnsureMeta().Shards != 24 {
		t.Fatalf("partial retreat shards = %d, want 24", player.EnsureMeta().Shards)
	}

	// 验证消息顺序：Travel(return_town) -> Welcome(village) -> RunSummary(victory=false)
	msgs := sentMessages(t, client)
	travelIdx, welcomeIdx, summaryIdx := -1, -1, -1
	var summary *pb.RunSummary
	for i, msg := range msgs {
		if msg.GetTravel() != nil && msg.GetTravel().GetReason() == travelReturnTown {
			travelIdx = i
		}
		if msg.GetWelcome() != nil && msg.GetWelcome().GetScene().GetId() == "village" {
			welcomeIdx = i
		}
		if msg.GetSummary() != nil {
			summaryIdx = i
			summary = msg.GetSummary()
		}
	}
	if travelIdx < 0 || welcomeIdx <= travelIdx || summaryIdx <= welcomeIdx {
		t.Fatalf("expected Travel(%d) < Welcome(%d) < RunSummary(%d)", travelIdx, welcomeIdx, summaryIdx)
	}
	if summary.GetVictory() || summary.GetCanContinue() || summary.GetSceneId() != "crypt" ||
		summary.GetRoomsCleared() != 1 || summary.GetShardsEarned() != 24 || summary.GetTotalShards() != 24 {
		t.Fatalf("unexpected retreat summary = %v", summary)
	}
	if len(summary.GetBoons()) != 1 || summary.GetBoons()[0].GetId() != chosen {
		t.Fatalf("retreat summary should include collected boons, got %v", summary.GetBoons())
	}

	// 野外（墓园）回城：战斗中被拒，脱战后回到晨曦村出生点
	village.Do(func() { village.travel(client, "graveyard", 0) })
	pump(manager, 4)
	graveyard := sceneOf(manager, client)
	if graveyard == nil || graveyard.Template.ID != "graveyard" {
		t.Fatal("failed to travel to graveyard")
	}
	player.LastHitAt = graveyard.State.Now()
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_ReturnTown{ReturnTown: &pb.ReturnTown{}},
	}, 2)
	if sceneOf(manager, client) != graveyard || lastToast(sentMessages(t, client)) != reasonInCombatReturn {
		t.Fatal("wilderness ReturnTown in combat should be refused")
	}
	player.LastHitAt, player.LastDealtAt = 0, 0
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_ReturnTown{ReturnTown: &pb.ReturnTown{}},
	}, 4)
	if cur := sceneOf(manager, client); cur == nil || cur.Template.ID != "village" {
		t.Fatalf("wilderness ReturnTown out of combat should return to village, got %v", cur)
	}
}

// 4. 首领房通关：设置 RunPhaseVictory、打开出口门、更新战绩并解锁进阶难度（tier 1）、发放全额魂晶并下发 RunSummary；
// 随后进入进阶难度（tier 1）验证怪物血量与攻击按配置倍率缩放。
func TestBossVictorySettlementAndTierScaling(t *testing.T) {
	manager := shippedManager(t)
	client := attachNow(t, manager, session.NewLink(), "")
	player := client.Player

	// 先查普通难度 r1 史莱姆的基础属性作对照
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("wolf_trail"),
			Tier:  proto.Int32(0),
		}},
	}, 4)
	t0Scene := sceneOf(manager, client)
	moveTo(t0Scene, player, 460, 2840)
	pump(manager, 1)
	t0Slimes := roomMonsters(t0Scene, "r1")
	if len(t0Slimes) == 0 {
		t.Fatal("tier 0 r1 should spawn slimes")
	}
	baseSlimeHP, baseSlimeAtk := t0Slimes[0].Attr.MaxHP, t0Slimes[0].Attr.Atk

	// 清掉 r1 全部两波拿 1 间房计数，再直接进 r6 击杀灰鬃狼王
	for wave := 1; wave <= 2; wave++ {
		for _, m := range roomMonsters(t0Scene, "r1") {
			t0Scene.Combat.Kill(m, player)
		}
		pump(manager, 40)
	}
	if player.PendingOffer != nil {
		chosen := player.PendingOffer.Choices[0]
		pushMsg(manager, client, &pb.ClientMsg{
			Msg: &pb.ClientMsg_PickBoon{PickBoon: &pb.PickBoon{BoonId: proto.String(chosen)}},
		}, 2)
	}

	sentMessages(t, client)
	player.HP = player.Attr.MaxHP * 100
	player.Attr.MaxHP = player.HP
	moveTo(t0Scene, player, 1200, 620)
	pump(manager, 1)
	for _, m := range roomMonsters(t0Scene, "r6") {
		t0Scene.Combat.Kill(m, player)
	}
	pump(manager, 40)

	if t0Scene.State.Level.RunPhase != core.RunPhaseVictory {
		t.Fatalf("RunPhase = %q, want %q", t0Scene.State.Level.RunPhase, core.RunPhaseVictory)
	}
	if !gateOpen(t, t0Scene, "g_r6_out") {
		t.Fatal("clearing boss room should open g_r6_out immediately")
	}
	rec := player.EnsureMeta().EnsureRecord("wolf_trail")
	if rec.Clears != 1 || rec.UnlockedTier != 1 || rec.BestKills < 1 {
		t.Fatalf("dungeon record after first clear = %+v", rec)
	}
	// 全额魂晶：(80 + 2*12 + 25 零阵亡 + 50 首通) * 1.0 + 12 (r1 RunShards) = 191
	wantShards := 80 + 2*12 + 25 + 50 + 12
	if player.Meta.Shards != wantShards {
		t.Fatalf("Meta.Shards = %d, want %d", player.Meta.Shards, wantShards)
	}
	msgs := sentMessages(t, client)
	summary := lastRunSummary(msgs)
	if summary == nil || !summary.GetVictory() || !summary.GetCanContinue() ||
		!summary.GetFirstClear() || !summary.GetNewRecord() ||
		summary.GetShardsEarned() != int32(wantShards) || summary.GetTotalShards() != int32(wantShards) {
		t.Fatalf("victory RunSummary = %v", summary)
	}
	if meta := lastMetaState(msgs); meta == nil || meta.GetShards() != int32(wantShards) {
		t.Fatalf("victory MetaState = %v", meta)
	}

	// 进入已解锁的 tier 1 进阶难度，校验怪物血量 1.35x、攻击 1.25x
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("wolf_trail"),
			Tier:  proto.Int32(1),
		}},
	}, 4)
	t1Scene := sceneOf(manager, client)
	if t1Scene == nil || t1Scene == t0Scene || t1Scene.State.Level.Tier != 1 {
		t.Fatalf("expected fresh tier 1 dungeon, got %v tier=%d", t1Scene, t1Scene.State.Level.Tier)
	}
	moveTo(t1Scene, player, 460, 2840)
	pump(manager, 1)
	t1Slimes := roomMonsters(t1Scene, "r1")
	if len(t1Slimes) == 0 {
		t.Fatal("tier 1 r1 should spawn slimes")
	}
	wantHP := config.ScaleBasisPoints(baseSlimeHP, 13500)
	wantAtk := config.ScaleBasisPoints(baseSlimeAtk, 12500)
	if t1Slimes[0].Attr.MaxHP != wantHP || t1Slimes[0].Attr.Atk != wantAtk {
		t.Fatalf("tier 1 slime hp=%d atk=%d, want hp=%d atk=%d",
			t1Slimes[0].Attr.MaxHP, t1Slimes[0].Attr.Atk, wantHP, wantAtk)
	}
}

// 5. ReturnTown(retry=true) 以相同难度重启新副本实例，结算未通关部分魂晶、清掉局内祝福并复活回满血。
func TestReturnTownRetrySameTier(t *testing.T) {
	manager := shippedManager(t)
	client := attachNow(t, manager, session.NewLink(), "")
	player := client.Player
	player.EnsureMeta().EnsureRecord("wolf_trail").UnlockedTier = 1

	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("wolf_trail"),
			Tier:  proto.Int32(1),
		}},
	}, 4)
	firstRun := sceneOf(manager, client)
	if firstRun == nil || firstRun.State.Level.Tier != 1 {
		t.Fatal("should enter wolf_trail tier 1")
	}
	moveTo(firstRun, player, 460, 2840)
	pump(manager, 1)
	for wave := 1; wave <= 2; wave++ {
		for _, m := range roomMonsters(firstRun, "r1") {
			firstRun.Combat.Kill(m, player)
		}
		pump(manager, 40)
	}
	firstRun.Combat.Kill(player, nil)
	sentMessages(t, client)

	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_ReturnTown{ReturnTown: &pb.ReturnTown{Retry: proto.Bool(true)}},
	}, 4)

	secondRun := sceneOf(manager, client)
	if secondRun == nil || secondRun == firstRun || secondRun.Template.ID != "wolf_trail" || secondRun.State.Level.Tier != 1 {
		t.Fatalf("retry should open a fresh tier 1 instance: first=%p second=%p tier=%d", firstRun, secondRun, secondRun.State.Level.Tier)
	}
	if player.Dead || player.RespawnAt != 0 || player.HP != player.Attr.MaxHP || len(player.RunBoons) != 0 {
		t.Fatalf("retry should revive, heal full, and reset boons: dead=%v hp=%d/%d boons=%v",
			player.Dead, player.HP, player.Attr.MaxHP, player.RunBoons)
	}
	// tier 1 清理 1 间房：12 * 1.5 = 18 + 12 (RunShards) = 30 魂晶
	if player.Meta.Shards != 30 {
		t.Fatalf("retry partial shards = %d, want 30", player.Meta.Shards)
	}
	if rec := player.Meta.EnsureRecord("wolf_trail"); rec.Attempts != 2 {
		t.Fatalf("attempts after retry = %d, want 2", rec.Attempts)
	}
	msgs := sentMessages(t, client)
	if tr := lastTravel(msgs); tr == nil || tr.GetReason() != travelRetry {
		t.Fatalf("retry Travel packet = %v", tr)
	}
	if lastRunSummary(msgs) != nil {
		t.Fatal("retry=true should not pop a retreat RunSummary")
	}
}

// 6. 主城圣坛天赋（仅主城可用）、装备分解（仅背包物品可用）与主城脱战随时换职业/技能（Sync SelfInfo.CanPick）。
func TestTownTalentsSalvageAndLoadout(t *testing.T) {
	manager := shippedManager(t)
	client := attachNow(t, manager, session.NewLink(), "")
	village := sceneOf(manager, client)
	player := client.Player
	pump(manager, 4)

	rangerSkills := village.State.Cfg.World.Player.Class("ranger").Skills[1:]
	knightSkills := village.State.Cfg.World.Player.Class("knight").Skills[1:]

	// 放一次技能把 player.CanPick 置 false；脱战后在主城仍允许 Loadout，且 SelfInfo.CanPick == true
	player.CanPick = false
	player.LastHitAt, player.LastDealtAt = 0, 0
	sentMessages(t, client)
	// 进入战斗触发 SelfInfo.CanPick -> false，脱战再恢复 -> true
	player.LastHitAt = village.State.Now()
	pump(manager, 2)
	var sawCanPickFalse bool
	for _, msg := range sentMessages(t, client) {
		if self := msg.GetSelf(); self != nil && self.CanPick != nil && !self.GetCanPick() {
			sawCanPickFalse = true
		}
	}
	if !sawCanPickFalse {
		t.Fatal("entering combat in town should sync SelfInfo.CanPick=false")
	}
	// 主城战斗中不能换技能
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_Loadout{Loadout: &pb.Loadout{
			Class:  proto.String("ranger"),
			Skills: rangerSkills,
		}},
	}, 2)
	if player.Class != "knight" {
		t.Fatal("Loadout in town during combat should be refused")
	}

	// 脱战后 SelfInfo.CanPick 恢复为 true，可以随时换职业和技能
	player.LastHitAt = 0
	sentMessages(t, client)
	pump(manager, 2)
	var sawCanPickTrue bool
	for _, msg := range sentMessages(t, client) {
		if self := msg.GetSelf(); self != nil && self.CanPick != nil && self.GetCanPick() {
			sawCanPickTrue = true
		}
	}
	if !sawCanPickTrue {
		t.Fatal("leaving combat in town should sync SelfInfo.CanPick=true")
	}
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_Loadout{Loadout: &pb.Loadout{
			Class:  proto.String("ranger"),
			Skills: rangerSkills,
		}},
	}, 2)
	if player.Class != "ranger" {
		t.Fatalf("Loadout in town should switch class to ranger, got %q", player.Class)
	}

	// 分解背包装备：找一件背包物品和一件已装备物品
	if len(player.Items) == 0 {
		t.Fatal("player should have starter items")
	}
	bagUID := player.Items[0].UID
	bagRarity := player.Items[0].Cfg.Rarity
	wantSalvage := village.State.Cfg.Roguelike.SalvageValue(bagRarity)
	// 给背包补一件游侠可用装备再穿上，测试已装备物品拒绝分解
	var equipUID int
	for _, it := range village.State.Cfg.Items {
		if it.UsableBy(player.Class) {
			village.Items.Give(player, it)
			equipUID = player.Items[len(player.Items)-1].UID
			break
		}
	}
	if reason := village.Items.Equip(player, equipUID); reason != "" {
		t.Fatalf("equip failed: %s", reason)
	}
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_SalvageItem{SalvageItem: &pb.SalvageItem{Uid: proto.Int32(int32(equipUID))}},
	}, 2)
	if lastToast(sentMessages(t, client)) != roguelike.ReasonEquippedNoSalv {
		t.Fatal("salvaging an equipped item should be refused")
	}

	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_SalvageItem{SalvageItem: &pb.SalvageItem{Uid: proto.Int32(int32(bagUID))}},
	}, 2)
	if player.Owned(bagUID) != nil {
		t.Fatal("salvaged item should be removed from bag")
	}
	if player.EnsureMeta().Shards != wantSalvage {
		t.Fatalf("shards after salvage = %d, want %d", player.Meta.Shards, wantSalvage)
	}
	salvageMsgs := sentMessages(t, client)
	if lastMetaState(salvageMsgs) == nil {
		t.Fatal("SalvageItem should push updated MetaState")
	}

	// 主城圣坛买天赋：vitality 升 1 级（消耗 30 魂晶，最大生命 +25，血回满）
	player.Meta.Shards = 100
	player.SetHP(player.Attr.MaxHP / 2)
	oldMax := player.Attr.MaxHP
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_BuyTalent{BuyTalent: &pb.BuyTalent{TalentId: proto.String("vitality")}},
	}, 2)
	if player.TalentRank("vitality") != 1 || player.Meta.Shards != 70 {
		t.Fatalf("vitality rank=%d shards=%d, want 1 and 70", player.TalentRank("vitality"), player.Meta.Shards)
	}
	if player.Attr.MaxHP != oldMax+25 || player.HP != player.Attr.MaxHP {
		t.Fatalf("vitality should add +25 MaxHP and heal full: hp=%d/%d (was max %d)", player.HP, player.Attr.MaxHP, oldMax)
	}
	if lastMetaState(sentMessages(t, client)) == nil {
		t.Fatal("BuyTalent should push updated MetaState")
	}

	// 离开主城去墓园：圣坛升级必须被拒绝，非主城脱战且 CanPick=false 时 Loadout 也必须被拒绝
	village.Do(func() { village.travel(client, "graveyard", 0) })
	pump(manager, 4)
	if cur := sceneOf(manager, client); cur == nil || cur.Template.ID != "graveyard" {
		t.Fatal("should be in graveyard")
	}
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_BuyTalent{BuyTalent: &pb.BuyTalent{TalentId: proto.String("might")}},
	}, 2)
	if player.TalentRank("might") != 0 || lastToast(sentMessages(t, client)) != roguelike.ReasonTownOnly {
		t.Fatal("BuyTalent outside town should be refused")
	}
	player.CanPick = false
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_Loadout{Loadout: &pb.Loadout{
			Class:  proto.String("knight"),
			Skills: knightSkills,
		}},
	}, 2)
	if player.Class != "ranger" {
		t.Fatal("Loadout outside town when CanPick=false should be refused")
	}
}

// 7. 战斗内肉鸽祝福触发校验：chain_lightning、flame_nova、vs_chilled_pct、execute_pct 与入房护盾 room_shield。
func TestCombatBoonProcs(t *testing.T) {
	// (a) vs_chilled_pct 与 execute_pct：对比有无祝福/条件时的伤害
	calcWorld := shippedWorld(t)
	attacker := calcWorld.Join().Player
	attacker.BindRoguelike(&calcWorld.State.Cfg.Roguelike)
	attacker.Attr.Crit = 0
	target := calcWorld.Spawn.Template(calcWorld.State.Cfg.Templates["wolf"], attacker.X+40, attacker.Y)
	target.AI = nil
	slash := calcWorld.State.Cfg.Skills["slash"]

	// 固定 Rand 种子以稳定浮动，对比碎冰增伤
	calcWorld.State.Rand = rand.New(rand.NewSource(42))
	baseDmg, _ := calcWorld.Combat.CalcDamage(attacker, target, slash)
	attacker.AddBoon("shatter_edge", 3) // +25% vs chilled
	attr.RecalcWith(attacker, &calcWorld.State.Cfg.Roguelike)
	attacker.Attr.Crit = 0
	calcWorld.Combat.AddBuff(target, &config.Buff{Name: config.ChillBuffName, Duration: 5000, SpeedPct: -3000, Look: "frost"})
	calcWorld.State.Rand = rand.New(rand.NewSource(42))
	chilledDmg, _ := calcWorld.Combat.CalcDamage(attacker, target, slash)
	if chilledDmg <= baseDmg {
		t.Fatalf("vs_chilled_pct should boost damage against chilled target: chilled=%d base=%d", chilledDmg, baseDmg)
	}

	// execute_pct（目标生命 < 35%）
	attacker.ResetRunState(&calcWorld.State.Cfg.Roguelike)
	attacker.AddBoon("executioner", 3)
	attr.RecalcWith(attacker, &calcWorld.State.Cfg.Roguelike)
	attacker.Attr.Crit = 0
	target.Buffs = nil
	target.SetHP(target.Attr.MaxHP)
	calcWorld.State.Rand = rand.New(rand.NewSource(42))
	highHPDmg, _ := calcWorld.Combat.CalcDamage(attacker, target, slash)
	target.SetHP(target.Attr.MaxHP / 4) // 25% < 35%
	calcWorld.State.Rand = rand.New(rand.NewSource(42))
	lowHPDmg, _ := calcWorld.Combat.CalcDamage(attacker, target, slash)
	if lowHPDmg <= highHPDmg {
		t.Fatalf("execute_pct should boost damage below 35%% HP: low=%d high=%d", lowHPDmg, highHPDmg)
	}

	// (b) chain_lightning：主目标命中弹射到附近第二只怪并产生 proc="chain_lightning"
	chainWorld := shippedWorld(t)
	caster := chainWorld.Join().Player
	caster.BindRoguelike(&chainWorld.State.Cfg.Roguelike)
	// 叠加 2 层 chain_lightning (60%) + tempest_fury (45%) => 100% 必触发闪电链
	caster.AddBoon("chain_lightning", 2)
	caster.AddBoon("chain_lightning", 2)
	caster.AddBoon("tempest_fury", 1)
	attr.RecalcWith(caster, &chainWorld.State.Cfg.Roguelike)
	primary := chainWorld.Spawn.Template(chainWorld.State.Cfg.Templates["slime"], caster.X+40, caster.Y)
	secondary := chainWorld.Spawn.Template(chainWorld.State.Cfg.Templates["slime"], caster.X+110, caster.Y)
	primary.AI, secondary.AI = nil, nil
	secondaryHPBefore := secondary.HP
	chainWorld.State.Events.Clear()
	if err := chainWorld.Combat.Cast(caster, chainWorld.State.Cfg.Skills["slash"], primary.ID); err != nil {
		t.Fatalf("slash for chain_lightning: %v", err)
	}
	landWindup(chainWorld, caster)
	var sawChainDmg, sawChainArc bool
	for _, ev := range chainWorld.State.Events.List() {
		if ev.Event.GetKind() == pb.EventKind_DAMAGE && ev.Event.GetProc() == combat.ProcChainLightning && int(ev.Event.GetDst()) == secondary.ID {
			sawChainDmg = true
		}
		if ev.Event.GetKind() == pb.EventKind_CAST && ev.Event.GetProc() == combat.ProcChainLightning && ev.Event.GetFx() == "lightning" {
			sawChainArc = true
		}
	}
	if !sawChainDmg || !sawChainArc || secondary.HP >= secondaryHPBefore {
		t.Fatalf("chain_lightning failed: dmgEvent=%v arcEvent=%v secondaryHP=%d/%d",
			sawChainDmg, sawChainArc, secondary.HP, secondaryHPBefore)
	}

	// (c) flame_nova：击杀敌人引爆周围敌人产生 proc="flame_nova"
	novaWorld := shippedWorld(t)
	killer := novaWorld.Join().Player
	killer.BindRoguelike(&novaWorld.State.Cfg.Roguelike)
	killer.AddBoon("flame_nova", 2)
	attr.RecalcWith(killer, &novaWorld.State.Cfg.Roguelike)
	dying := novaWorld.Spawn.Template(novaWorld.State.Cfg.Templates["slime"], killer.X+40, killer.Y)
	nearby := novaWorld.Spawn.Template(novaWorld.State.Cfg.Templates["slime"], killer.X+90, killer.Y)
	dying.AI, nearby.AI = nil, nil
	nearbyBefore := nearby.HP
	novaWorld.State.Events.Clear()
	novaWorld.Combat.Kill(dying, killer)
	var sawFlameNova bool
	for _, ev := range novaWorld.State.Events.List() {
		if ev.Event.GetKind() == pb.EventKind_DAMAGE && ev.Event.GetProc() == combat.ProcFlameNova && int(ev.Event.GetDst()) == nearby.ID {
			sawFlameNova = true
		}
	}
	if !sawFlameNova || nearby.HP >= nearbyBefore {
		t.Fatalf("flame_nova failed: event=%v nearbyHP=%d/%d", sawFlameNova, nearby.HP, nearbyBefore)
	}

	// (d) room_shield：拥有 glacial_ward 进入战斗房间时自动授予入房护盾并产生 proc="room_shield"
	manager := shippedManager(t)
	client, dungeon := enterDungeon(t, manager)
	hero := client.Player
	hero.AddBoon("glacial_ward", 2)
	attr.RecalcWith(hero, &dungeon.State.Cfg.Roguelike)
	dungeon.State.Events.Clear()
	moveTo(dungeon, hero, 460, 2840) // 进 r1 触发开打
	dungeon.Step()
	if hero.Shield() <= 0 {
		t.Fatalf("entering combat room with glacial_ward should grant room shield, got %d", hero.Shield())
	}
	var sawShieldEvent bool
	for _, ev := range dungeon.State.Events.List() {
		if ev.Event.GetKind() == pb.EventKind_CAST && ev.Event.GetProc() == combat.ProcRoomShield {
			sawShieldEvent = true
		}
	}
	if !sawShieldEvent {
		t.Fatal("room_shield should emit a CAST event with proc=room_shield")
	}
}

// 回归测试 #1：在主城或靠近对应副本物理传送门时，即使刚挨打/刚出手处于战斗冷却中，
// 也能顺滑进入副本（避免门边野怪擦伤卡死入口）；野外远离传送门时战斗中仍拒绝。
func TestEnterDungeonInCombatAtPortalAndTown(t *testing.T) {
	manager := shippedManager(t)
	client := attachNow(t, manager, session.NewLink(), "")
	village := sceneOf(manager, client)
	player := client.Player
	pump(manager, 2)

	// (a) 主城晨曦村：战斗冷却中靠近黑松林道传送门按 F，应直接进入副本
	var wolfPortal config.Portal
	for _, p := range village.Portals.List() {
		if p.To == "wolf_trail" {
			wolfPortal = p
		}
	}
	moveTo(village, player, float64(wolfPortal.X), float64(wolfPortal.Y+20))
	player.LastHitAt = village.State.Now()
	player.LastDealtAt = village.State.Now()
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_InteractPortal{InteractPortal: &pb.InteractPortal{To: proto.String("wolf_trail")}},
	}, 4)
	if cur := sceneOf(manager, client); cur == nil || cur.Template.ID != "wolf_trail" {
		t.Fatalf("InteractPortal at town dungeon portal should succeed even in combat, got %v", cur)
	}

	// (b) 野外墓园：远离亡者地穴传送门且战斗中 -> 拒绝；靠近地穴传送门 -> 即使战斗中也放行
	cur := sceneOf(manager, client)
	cur.Do(func() { cur.travel(client, "graveyard", 0) })
	pump(manager, 4)
	graveyard := sceneOf(manager, client)
	if graveyard == nil || graveyard.Template.ID != "graveyard" {
		t.Fatal("should be in graveyard")
	}
	var cryptPortal config.Portal
	for _, p := range graveyard.Portals.List() {
		if p.To == "crypt" {
			cryptPortal = p
		}
	}
	moveTo(graveyard, player, 170, 870) // 远离 to_crypt (530, 592)
	player.LastHitAt = graveyard.State.Now()
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("crypt"),
			Tier:  proto.Int32(0),
		}},
	}, 2)
	if sceneOf(manager, client) != graveyard || lastToast(sentMessages(t, client)) != reasonInCombatEnter {
		t.Fatal("wilderness remote EnterDungeon while in combat should be refused")
	}

	moveTo(graveyard, player, float64(cryptPortal.X), float64(cryptPortal.Y+30))
	player.LastHitAt = graveyard.State.Now()
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("crypt"),
			Tier:  proto.Int32(0),
		}},
	}, 4)
	if cur := sceneOf(manager, client); cur == nil || cur.Template.ID != "crypt" {
		t.Fatalf("EnterDungeon near matching physical portal in wilderness should succeed even in combat, got %v", cur)
	}
}

// 回归测试 #2：副本中途通过 r0 物理出口传送门离开（交互 F 或驻留 600ms），
// 必须补做撤退结算（发部分魂晶、清祝福，到达主城在 Welcome 后推送 RunSummary）；
// 首领通关后走 r7 出口不再重复结算。
func TestPhysicalExitPortalSettlesRetreat(t *testing.T) {
	manager := shippedManager(t)
	client := attachNow(t, manager, session.NewLink(), "")
	player := client.Player

	clearR1 := func(dungeon *Scene) {
		t.Helper()
		moveTo(dungeon, player, 460, 2840)
		pump(manager, 1)
		for wave := 1; wave <= 2; wave++ {
			for _, m := range roomMonsters(dungeon, "r1") {
				dungeon.Combat.Kill(m, player)
			}
			pump(manager, 40)
		}
		if player.PendingOffer != nil {
			chosen := player.PendingOffer.Choices[0]
			pushMsg(manager, client, &pb.ClientMsg{
				Msg: &pb.ClientMsg_PickBoon{PickBoon: &pb.PickBoon{BoonId: proto.String(chosen)}},
			}, 2)
		}
	}

	// (a) 清 r1 后靠近 r0 的 to_village 出口按 F（InteractPortal）离开
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("wolf_trail"),
			Tier:  proto.Int32(0),
		}},
	}, 4)
	d1 := sceneOf(manager, client)
	clearR1(d1)
	var exitPortal config.Portal
	for _, p := range d1.Portals.List() {
		if p.To == "village" {
			exitPortal = p
		}
	}
	moveTo(d1, player, float64(exitPortal.X), float64(exitPortal.Y-30))
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_InteractPortal{InteractPortal: &pb.InteractPortal{To: proto.String("village")}},
	}, 4)
	if cur := sceneOf(manager, client); cur == nil || cur.Template.ID != "village" {
		t.Fatalf("InteractPortal on to_village should return to village, got %v", cur)
	}
	if player.EnsureMeta().Shards != 24 || len(player.RunBoons) != 0 {
		t.Fatalf("after physical portal interact exit: shards=%d (want 24), boons=%v", player.Meta.Shards, player.RunBoons)
	}
	msgs1 := sentMessages(t, client)
	sum1 := lastRunSummary(msgs1)
	if sum1 == nil || sum1.GetVictory() || sum1.GetShardsEarned() != 24 || sum1.GetRoomsCleared() != 1 {
		t.Fatalf("expected retreat RunSummary after InteractPortal exit, got %v", sum1)
	}

	// (b) 再次进副本清 r1，站在 r0 的 to_village 出口驻留 600ms 自动离开
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("wolf_trail"),
			Tier:  proto.Int32(0),
		}},
	}, 4)
	d2 := sceneOf(manager, client)
	clearR1(d2)
	moveTo(d2, player, float64(exitPortal.X), float64(exitPortal.Y))
	sentMessages(t, client)
	pump(manager, 25) // 超过 600ms Dwell 并完成到达
	if cur := sceneOf(manager, client); cur == nil || cur.Template.ID != "village" {
		t.Fatalf("dwelling on to_village exit portal should return to village, got %v", cur)
	}
	if player.Meta.Shards != 48 {
		t.Fatalf("after physical portal dwell exit: shards=%d, want 48", player.Meta.Shards)
	}
	sum2 := lastRunSummary(sentMessages(t, client))
	if sum2 == nil || sum2.GetVictory() || sum2.GetShardsEarned() != 24 || sum2.GetTotalShards() != 48 {
		t.Fatalf("expected retreat RunSummary after dwell exit, got %v", sum2)
	}

	// (c) 首领通关后通过 r7 的 to_graveyard 出口离开：不应重复发魂晶或再弹结算
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_EnterDungeon{EnterDungeon: &pb.EnterDungeon{
			Scene: proto.String("wolf_trail"),
			Tier:  proto.Int32(0),
		}},
	}, 4)
	d3 := sceneOf(manager, client)
	player.HP = player.Attr.MaxHP * 100
	player.Attr.MaxHP = player.HP
	moveTo(d3, player, 1200, 620)
	pump(manager, 1)
	for _, m := range roomMonsters(d3, "r6") {
		d3.Combat.Kill(m, player)
	}
	pump(manager, 40)
	shardsAfterVictory := player.Meta.Shards
	var r7Exit config.Portal
	for _, p := range d3.Portals.List() {
		if p.To == "graveyard" {
			r7Exit = p
		}
	}
	moveTo(d3, player, float64(r7Exit.X), float64(r7Exit.Y))
	sentMessages(t, client)
	pushMsg(manager, client, &pb.ClientMsg{
		Msg: &pb.ClientMsg_InteractPortal{InteractPortal: &pb.InteractPortal{To: proto.String("graveyard")}},
	}, 4)
	if cur := sceneOf(manager, client); cur == nil || cur.Template.ID != "graveyard" {
		t.Fatalf("post-victory exit to graveyard failed, got %v", cur)
	}
	if player.Meta.Shards != shardsAfterVictory {
		t.Fatalf("post-victory exit must not double-award shards: got %d, want %d", player.Meta.Shards, shardsAfterVictory)
	}
	if sum3 := lastRunSummary(sentMessages(t, client)); sum3 != nil {
		t.Fatalf("post-victory exit must not send a duplicate RunSummary, got %v", sum3)
	}
}
