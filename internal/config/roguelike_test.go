package config

import (
	"slices"
	"strings"
	"testing"
)

func shippedTrees() map[string]bool {
	return map[string]bool{
		"monster_melee":    true,
		"monster_ranged":   true,
		"monster_boss":     true,
		"monster_pack":     true,
		"alpha_wolf":       true,
		"wolf_king":        true,
		"skeleton_soldier": true,
		"skeleton_knight":  true,
		"bone_pile":        true,
		"bone_statue":      true,
		"blood_hammer":     true,
		"npc_guard":        true,
		"npc_villager":     true,
		"pet_melee":        true,
		"pet_caster":       true,
		"pet_healer":       true,
	}
}

func TestShippedRoguelike(t *testing.T) {
	cfg, err := Load("../../config", shippedTrees())
	if err != nil {
		t.Fatal(err)
	}
	r := &cfg.Roguelike
	if !r.Enabled() {
		t.Fatal("roguelike config should be enabled")
	}
	if len(r.Boons) != 22 {
		t.Fatalf("got %d boons, want 22", len(r.Boons))
	}

	expectedByTag := map[string][]string{
		TagFlame:   {"flame_blade", "ember_surge", "flame_nova", "blazing_dash", "inferno_heart"},
		TagFrost:   {"frost_touch", "shatter_edge", "glacial_ward", "frost_dash", "absolute_zero"},
		TagStorm:   {"chain_lightning", "quick_step", "kill_surge", "storm_conduit", "tempest_fury"},
		TagBulwark: {"vampiric_fang", "executioner", "iron_bastion", "parry_wave", "blood_frenzy", "blood_pact", "glass_cannon"},
	}
	for tag, ids := range expectedByTag {
		for _, id := range ids {
			boon := r.Boon(id)
			if boon == nil {
				t.Fatalf("missing boon %q", id)
			}
			if boon.Tag != tag {
				t.Errorf("boon %s has tag %q, want %q", id, boon.Tag, tag)
			}
			if boon.StatsHint == "" || boon.Desc == "" {
				t.Errorf("boon %s missing desc or stats_hint", id)
			}
		}
	}

	if !r.Boon("blood_pact").Cursed || !r.Boon("glass_cannon").Cursed {
		t.Fatal("blood_pact and glass_cannon must be marked cursed")
	}
	if r.Boon("flame_blade").Cursed {
		t.Fatal("flame_blade should not be cursed")
	}
	if !r.Boon("parry_wave").UsableBy("knight") || r.Boon("parry_wave").UsableBy("ranger") {
		t.Fatal("parry_wave class restriction wrong")
	}
	if !r.Boon("flame_blade").UsableBy("ranger") {
		t.Fatal("generic boon should be usable by all classes")
	}

	// Chill effects on frost boons should have their Debuff populated by checkEffect.
	for _, id := range []string{"frost_touch", "absolute_zero"} {
		boon := r.Boon(id)
		if len(boon.Effects) == 0 || boon.Effects[0].Debuff == nil || boon.Effects[0].Debuff.Name != ChillBuffName {
			t.Fatalf("boon %s chill debuff not initialized: %+v", id, boon.Effects)
		}
	}

	// 4 synergies.
	if len(r.Synergies) != 4 {
		t.Fatalf("got %d synergies, want 4", len(r.Synergies))
	}
	for _, tag := range BoonTags {
		syn := r.Synergy(tag)
		if syn == nil {
			t.Fatalf("missing synergy for tag %q", tag)
		}
		if syn.TierFor(0) != 0 || syn.TierFor(1) != 0 || syn.TierFor(2) != 2 || syn.TierFor(3) != 2 || syn.TierFor(4) != 4 || syn.TierFor(6) != 4 {
			t.Errorf("synergy %s TierFor mismatch", tag)
		}
		if syn.BonusFor(1) != (SynergyBonus{}) || syn.BonusFor(2) != syn.Tier2 || syn.BonusFor(4) != syn.Tier4 {
			t.Errorf("synergy %s BonusFor mismatch", tag)
		}
	}

	// 7 sanctuary talents.
	expectedTalents := []string{"vitality", "might", "fortitude", "swiftness", "fortune", "greed", "opening_boon"}
	if len(r.Talents) != len(expectedTalents) {
		t.Fatalf("got %d talents, want %d", len(r.Talents), len(expectedTalents))
	}
	for _, id := range expectedTalents {
		talent := r.Talent(id)
		if talent == nil {
			t.Fatalf("missing talent %q", id)
		}
		cost, ok := talent.CostForNext(0)
		if !ok || cost <= 0 {
			t.Errorf("talent %s CostForNext(0) = (%d, %v)", id, cost, ok)
		}
		if _, ok := talent.CostForNext(talent.MaxRank); ok {
			t.Errorf("talent %s CostForNext(MaxRank) should be false", id)
		}
	}
	if !r.Talent("opening_boon").OpeningBoon {
		t.Fatal("opening_boon talent should set OpeningBoon=true")
	}
	scaled := r.Talent("might").Bonus.Scaled(3)
	if scaled.Atk != 9 || scaled.MAtk != 9 {
		t.Fatalf("scaled might bonus = %+v, want atk=9 matk=9", scaled)
	}

	// Economy & salvage.
	if r.SalvageValue("common") != 10 || r.SalvageValue("rare") != 25 || r.SalvageValue("epic") != 60 {
		t.Fatalf("salvage values = %v", r.SalvageShards)
	}
	if r.SkipBoonShards != 15 || r.BaseRerolls != 1 || r.RoomClearShards != 12 ||
		r.NoDeathBonusShards != 25 || r.FirstClearBonusShards != 50 {
		t.Fatalf("economy rules unexpected: skip=%d rerolls=%d room=%d nodeath=%d first=%d",
			r.SkipBoonShards, r.BaseRerolls, r.RoomClearShards, r.NoDeathBonusShards, r.FirstClearBonusShards)
	}

	// 3 difficulty tiers.
	if len(r.Tiers) != 3 || r.MaxTier() != 2 {
		t.Fatalf("tiers = %+v, max = %d", r.Tiers, r.MaxTier())
	}
	wantTiers := []DifficultyTier{
		{Tier: 0, Name: "普通", HPMult: 10000, AtkMult: 10000, ShardMult: 10000, RareBonus: 0},
		{Tier: 1, Name: "进阶", HPMult: 13500, AtkMult: 12500, ShardMult: 15000, RareBonus: 1000},
		{Tier: 2, Name: "梦魇", HPMult: 18000, AtkMult: 15500, ShardMult: 22000, RareBonus: 2000},
	}
	for i, want := range wantTiers {
		got, ok := r.Tier(i)
		if !ok || got != want {
			t.Errorf("Tier(%d) = (%+v, %v), want (%+v, true)", i, got, ok, want)
		}
	}
	if def, ok := r.Tier(99); ok || def.HPMult != OneHundredPercent {
		t.Fatalf("unknown tier fallback = (%+v, %v)", def, ok)
	}
}

func TestShippedScenesMetadata(t *testing.T) {
	cfg, err := Load("../../config", shippedTrees())
	if err != nil {
		t.Fatal(err)
	}
	village := cfg.Scenes.Scene("village")
	if village == nil || !village.Town || village.Subtitle != "庇护所" {
		t.Fatalf("village metadata = %+v", village)
	}
	if cfg.Scenes.TownScene() != village {
		t.Fatal("TownScene should return village")
	}
	graveyard := cfg.Scenes.Scene("graveyard")
	if graveyard == nil || graveyard.Town || graveyard.Subtitle != "荒野墓地" {
		t.Fatalf("graveyard metadata = %+v", graveyard)
	}

	dungeons := cfg.Scenes.Dungeons()
	if len(dungeons) != 2 || dungeons[0].ID != "wolf_trail" || dungeons[1].ID != "crypt" {
		t.Fatalf("dungeons = %v", dungeons)
	}

	offerRooms := []string{"r1", "r2", "r3a", "r3b", "r4", "r5"}
	for _, want := range []struct {
		id          string
		recLevel    int
		bossName    string
		shardReward int
		combatRooms int
		skins       []string
	}{
		{"wolf_trail", 1, "灰鬃狼王", 80, 6, nil},
		{"crypt", 4, "食人魔首领·血槌", 120, 5, []string{"boneguard", "gravewarden"}},
	} {
		scene := cfg.Scenes.Scene(want.id)
		if scene.Subtitle != "单人肉鸽试炼" || scene.Desc == "" ||
			scene.RecLevel != want.recLevel || scene.BossName != want.bossName ||
			scene.ShardReward != want.shardReward {
			t.Fatalf("%s metadata mismatch: %+v", want.id, scene)
		}
		if boss := scene.BossRoom(); boss == nil || boss.ID != "r6" {
			t.Fatalf("%s BossRoom = %v, want r6", want.id, boss)
		}
		if got := scene.CombatRoomCount(); got != want.combatRooms {
			t.Errorf("%s CombatRoomCount = %d, want %d", want.id, got, want.combatRooms)
		}
		if !slices.Equal(scene.DungeonSkins(), want.skins) {
			t.Errorf("%s DungeonSkins = %v, want %v", want.id, scene.DungeonSkins(), want.skins)
		}
		if !scene.Cfg.Roguelike.Enabled() {
			t.Errorf("%s scene.Cfg.Roguelike should be populated", want.id)
		}
		for _, rid := range offerRooms {
			room := scene.Room(rid)
			if room == nil || !room.BoonOffer {
				t.Errorf("%s room %s should have BoonOffer=true", want.id, rid)
			}
		}
	}
}

func validRoguelikeConfig() *Config {
	cfg := itemsConfig()
	cfg.Roguelike = Roguelike{
		Boons: []*Boon{
			{
				ID:        "b1",
				Name:      "炽焰一",
				Tag:       TagFlame,
				Rarity:    "common",
				MaxStack:  2,
				Stats:     map[string]int{"atk": 3},
				StatsHint: "攻+3",
			},
			{
				ID:              "b2",
				Name:            "雷链",
				Tag:             TagStorm,
				Rarity:          "rare",
				ChainChance:     3000,
				ChainRatio:      6000,
				ChainTargets:    2,
				ChainRange:      200,
				DashNovaRatio:   8000,
				DashNovaRadius:  100,
				DashNovaKind:    DashNovaFlame,
				KillNovaRatio:   9000,
				KillNovaRadius:  120,
				ParryNovaRatio:  10000,
				ParryNovaRadius: 120,
				Effects:         []*ItemEffect{{Kind: EffectIgnite, Chance: 2000, Ratio: 5000}},
			},
		},
		Synergies: []*Synergy{
			{
				Tag:       TagFlame,
				Name:      "炽焰",
				Tier2Desc: "t2",
				Tier4Desc: "t4",
				Tier2:     SynergyBonus{IgniteChance: 1000},
				Tier4:     SynergyBonus{IgniteChance: 2000},
			},
		},
		Talents: []*Talent{
			{
				ID:        "vitality",
				Name:      "生命",
				MaxRank:   2,
				Costs:     []int{30, 50},
				Stats:     map[string]int{"max_hp": 25},
				ValueHint: "+25 HP",
			},
		},
		SalvageShards:         map[string]int{"common": 10, "rare": 25, "epic": 60},
		BoonRarityWeights:     map[string]int{"common": 6000, "rare": 3000, "epic": 1000},
		SkipBoonShards:        15,
		BaseRerolls:           1,
		RoomClearShards:       12,
		NoDeathBonusShards:    25,
		FirstClearBonusShards: 50,
		Tiers: []DifficultyTier{
			{Tier: 0, Name: "普通", HPMult: 10000, AtkMult: 10000, ShardMult: 10000, RareBonus: 0},
		},
	}
	return cfg
}

func TestRoguelikeValidation(t *testing.T) {
	if err := validRoguelikeConfig().validate(map[string]bool{"t": true}); err != nil {
		t.Fatalf("baseline roguelike config invalid: %v", err)
	}

	cases := map[string]struct {
		mutate func(cfg *Config)
		want   string
	}{
		"duplicate boon id": {
			func(cfg *Config) { cfg.Roguelike.Boons[1].ID = "b1" },
			"duplicate boon id",
		},
		"unknown boon tag": {
			func(cfg *Config) { cfg.Roguelike.Boons[0].Tag = "void" },
			"unknown tag",
		},
		"unknown boon rarity": {
			func(cfg *Config) { cfg.Roguelike.Boons[0].Rarity = "mythic" },
			"unknown rarity",
		},
		"unknown boon class": {
			func(cfg *Config) { cfg.Roguelike.Boons[0].Class = "wizard" },
			"unknown class",
		},
		"unknown boon stat": {
			func(cfg *Config) { cfg.Roguelike.Boons[0].Stats["luck"] = 5 },
			"unknown stat",
		},
		"negative max_hp_pct too low": {
			func(cfg *Config) { cfg.Roguelike.Boons[0].MaxHPPct = -10000 },
			"must be > -10000",
		},
		"kill nova missing radius": {
			func(cfg *Config) { cfg.Roguelike.Boons[1].KillNovaRadius = 0 },
			"kill_nova_radius",
		},
		"dash nova bad kind": {
			func(cfg *Config) { cfg.Roguelike.Boons[1].DashNovaKind = "poison" },
			"dash_nova_kind",
		},
		"parry nova missing radius": {
			func(cfg *Config) { cfg.Roguelike.Boons[1].ParryNovaRadius = 0 },
			"parry_nova_radius",
		},
		"chain missing targets": {
			func(cfg *Config) { cfg.Roguelike.Boons[1].ChainTargets = 0 },
			"chain_targets",
		},
		"bad boon effect": {
			func(cfg *Config) { cfg.Roguelike.Boons[1].Effects[0].Kind = "explode" },
			"unknown effect",
		},
		"duplicate synergy": {
			func(cfg *Config) {
				cfg.Roguelike.Synergies = append(cfg.Roguelike.Synergies, &Synergy{
					Tag: TagFlame, Name: "炽焰2", Tier2Desc: "a", Tier4Desc: "b",
				})
			},
			"duplicate synergy",
		},
		"talent costs length mismatch": {
			func(cfg *Config) { cfg.Roguelike.Talents[0].Costs = []int{30} },
			"costs length",
		},
		"talent unknown stat": {
			func(cfg *Config) { cfg.Roguelike.Talents[0].Stats["luck"] = 1 },
			"unknown stat",
		},
		"bad salvage rarity": {
			func(cfg *Config) { cfg.Roguelike.SalvageShards["legendary"] = 100 },
			"unknown rarity",
		},
		"zero rarity weights": {
			func(cfg *Config) { cfg.Roguelike.BoonRarityWeights = map[string]int{"common": 0} },
			"positive weight",
		},
		"non-consecutive tier": {
			func(cfg *Config) { cfg.Roguelike.Tiers[0].Tier = 1 },
			"consecutive",
		},
		"bad tier rare_bonus": {
			func(cfg *Config) { cfg.Roguelike.Tiers[0].RareBonus = 15000 },
			"rare_bonus",
		},
	}

	for name, tc := range cases {
		cfg := validRoguelikeConfig()
		tc.mutate(cfg)
		err := cfg.validate(map[string]bool{"t": true})
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: got err %v, want containing %q", name, err, tc.want)
		}
	}
}

func TestLevelMetadataValidation(t *testing.T) {
	cfg, err := Load("../../config", shippedTrees())
	if err != nil {
		t.Fatal(err)
	}
	dungeon := cfg.Scenes.Scene("wolf_trail")

	// Dungeon marked town should fail.
	dungeon.Town = true
	if err := cfg.validateLevel(dungeon, "test"); err == nil || !strings.Contains(err.Error(), "cannot be marked town") {
		t.Errorf("dungeon marked town: got %v", err)
	}
	dungeon.Town = false

	// Negative shard reward should fail.
	origShard := dungeon.ShardReward
	dungeon.ShardReward = -1
	if err := cfg.validateLevel(dungeon, "test"); err == nil || !strings.Contains(err.Error(), "shard_reward") {
		t.Errorf("negative shard_reward: got %v", err)
	}
	dungeon.ShardReward = origShard

	// Two boss rooms should fail.
	dungeon.Room("r5").Boss = true
	if err := cfg.validateLevel(dungeon, "test"); err == nil || !strings.Contains(err.Error(), "at most one room") {
		t.Errorf("two boss rooms: got %v", err)
	}
	dungeon.Room("r5").Boss = false

	// Boss room without waves should fail.
	dungeon.Room("r7").Boss = true
	dungeon.Room("r6").Boss = false
	if err := cfg.validateLevel(dungeon, "test"); err == nil || !strings.Contains(err.Error(), "has no waves") {
		t.Errorf("boss without waves: got %v", err)
	}
}
