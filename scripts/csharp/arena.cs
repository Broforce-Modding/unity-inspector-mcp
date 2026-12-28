// #name Arena
// #description Turns the loaded level into a test arena near the map's top: a flat Steel floor between two Steel walls 6 cells high, cleared of everything but the level's background walls, with player 0's bro on its middle, plus any blocks and enemies asked for. Every live bro moves to the middle. Once no bro is alive, one with a life left comes back there; a second player who dies stays dead until then, as between a level's checkpoints. The last life lost restarts the level without the arena. Later steps read Arena.Floor, the middle of the floor's surface in world units, and Arena.Enemies, the spawned units in the order given. Unloading ends held and protect; only a level reload brings back the level's own blocks, enemies and triggers. Run it once the bro is in the level and no cutscene is playing
// #tags scenes, testing, levels
// #args width: Floor cells, 3 or more, the walls standing on the two end ones (default 40)
// #args blocks: Blocks to place, a JSON list of {"type", "at": [c0, r0, c1, r1]}: a GroundType, Empty for a hole, and the corners of the cells it fills ([c, r] is one cell; a cage fills 2x2 down and right from it, and rescuing its bro is saved and counts toward bro unlocks), counted from the floor's middle cell, row 0 the floor and row 1 the cells on it
// #args enemies: Enemies to spawn, a JSON list of {"type", "at": [c, r], "held"}: a type as spawn_entity names it and its cell. held: true keeps its AI off, while it still takes hits, stuns, knockback and death
// #args protect: true lets no hit land on any bro, so no blast moves a bro either, not even one of its own; a fall out of the map still kills (default false)

using Newtonsoft.Json.Linq;
using RocketLib.Utils;
using Unity_Inspector_Mod;

public static class Arena
{
    public static Vector2 Floor;
    public static List<Unit> Enemies = new List<Unit>();

    static readonly List<Unit> held = new List<Unit>();

    public static void Main()
    {
        Enemies.Clear();
        held.Clear();

        string refusal = StateModifier.NotPlayingReason() ?? StateModifier.SlotRefusal(StateModifier.ReadSlot(0), true);
        if (refusal != null) throw new Exception(refusal);
        if (!Connect.IsOffline) throw new Exception("an online game cannot be turned into an arena");
        // The editor saves Map.MapData, which the arena changes, into the author's level
        if (LevelEditorGUI.levelEditorActive) throw new Exception("a level in the level editor cannot be turned into an arena");

        int width = int.Parse(ScriptContext.GetArg("width", "40"));
        if (width < 3) throw new Exception("a floor " + width + " wide cannot hold two walls and a floor between them: width is 3 or more");
        int middle = Map.Width / 2, floor = Map.Height - 22;
        int left = middle - width / 2, right = left + width - 1;
        if (left < 0 || right >= Map.Width || floor < 0)
            throw new Exception("a floor " + width + " wide does not fit this level, " + Map.Width + " by " + Map.Height + " cells");

        var plan = new SortedDictionary<int, GroundType>();
        for (int c = Mathf.Max(0, left - 1); c <= Mathf.Min(Map.Width - 1, right + 1); c++)
            for (int r = Mathf.Max(0, floor - 1); r < Map.Height; r++)
            {
                bool end = c == left || c == right;
                bool solid = c >= left && c <= right && (r == floor || end && r > floor && r <= floor + 6);
                plan[c * Map.Height + r] = solid ? GroundType.Steel : GroundType.Empty;
            }
        foreach (var b in JArray.Parse(ScriptContext.GetArg("blocks", "[]")))
        {
            var type = Ground((string)b["type"]);
            int[] at = b["at"].Select(v => (int)v).ToArray();
            int c1 = at[at.Length - 2], r1 = at[at.Length - 1];
            for (int c = middle + Mathf.Min(at[0], c1); c <= middle + Mathf.Max(at[0], c1); c++)
                for (int r = floor + Mathf.Min(at[1], r1); r <= floor + Mathf.Max(at[1], r1); r++)
                {
                    if (!Map.IsWithinBounds(c, r)) throw new Exception("the block '" + type + "' lies outside the map");
                    plan[c * Map.Height + r] = type;
                }
        }
        var enemies = JArray.Parse(ScriptContext.GetArg("enemies", "[]"));
        foreach (var e in enemies)
        {
            string type = (string)e["type"];
            var prefab = Prefab(type);
            if (prefab == null) throw new Exception("this level has no enemy of type '" + type + "'");
            if ((bool?)e["held"] == true && prefab.GetComponent<PolymorphicAI>() == null) throw new Exception("'" + type + "' has no PolymorphicAI, so it cannot be held");
            if (!Map.IsWithinBounds(middle + (int)e["at"][0], floor + (int)e["at"][1])) throw new Exception("the enemy '" + type + "' lies outside the map");
        }

        Floor = new Vector2(middle * 16f, floor * 16f + 8f);
        ClearLevel();
        ClearObjects((left - 1) * 16f - 8f, (right + 1) * 16f + 8f, (floor - 1) * 16f - 8f);
        Place(plan);
        StateModifier.TeleportPlayer(Floor.x, Floor.y, null, -1);
        HeroController.Instance.SetCheckPointInternal(Floor, -1);
        if (ScriptContext.GetArg("protect") == "true") HeroController.forceInvulnerability = true;
        foreach (var e in enemies)
        {
            var reply = JObject.FromObject(StateModifier.SpawnEntity((string)e["type"], Floor.x + (int)e["at"][0] * 16f, Floor.y + ((int)e["at"][1] - 1) * 16f, 0f, 0f, true));
            if (!(bool)reply["success"]) throw new Exception((string)reply["error"]);
            var unit = UnityEngine.Object.FindObjectsOfType<Unit>().First(u => u.gameObject.GetInstanceID() == (int)reply["instanceId"]);
            Enemies.Add(unit);
            if ((bool?)e["held"] != true) continue;
            held.Add(unit);
            var ai = unit.enemyAI.GetType();
            // Start only runs once the AI is on, and an animal or a tank throws without it
            var start = AccessTools.Method(ai, "Start");
            if (start != null) start.Invoke(unit.enemyAI, null);
            // Some AIs press keys of their own beside the queue's, such as a hidden ninja's jump
            var input = AccessTools.FindIncludingBaseTypes(ai, t => AccessTools.DeclaredMethod(t, "GetInput"));
            if (!ScriptContext.Harmony.GetPatchedMethods().Contains(input)) ScriptContext.Harmony.Patch(input, new HarmonyMethod(typeof(Arena), "NoInput"));
            // A unit spawned off camera starts disabled, and DisableWhenOffCamera turns the AI back on with the unit
            unit.enabled = true;
            var offCamera = unit.GetComponent<DisableWhenOffCamera>();
            if (offCamera != null) offCamera.canDisable = false;
        }
        if (held.Count > 0)
        {
            var go = new GameObject("ArenaHold");
            ScriptContext.GameObjects.Add(go);
            go.AddComponent<ArenaHold>();
            Hold();
        }
        ScriptContext.Logger("Floor middle at (" + Floor.x + ", " + Floor.y + "), enemies: " + string.Join(", ", Enemies.Select(u => u.name).ToArray()));
    }

    public static void Unload()
    {
        if (ScriptContext.GetArg("protect") == "true") HeroController.forceInvulnerability = false;
        foreach (var unit in held)
        {
            if (unit == null || unit.enemyAI == null || unit.health <= 0) continue;
            unit.enemyAI.enabled = true;
            var offCamera = unit.GetComponent<DisableWhenOffCamera>();
            if (offCamera != null) offCamera.canDisable = true;
        }
    }

    internal static void Hold()
    {
        foreach (var unit in held)
        {
            if (unit == null || unit.enemyAI == null || unit.health <= 0) continue;
            unit.enemyAI.enabled = false;
            unit.enemyAI.actionQueue.Clear();
            // Some mooks act on being alerted without their AI, such as a jetpack mook taking off
            unit.enemyAI.mentalState = MentalState.Idle;
        }
    }

    static bool NoInput(PolymorphicAI __instance, ref bool __0, ref bool __1, ref bool __2, ref bool __3, ref bool __4, ref bool __5, ref bool __6, ref bool __7, ref bool __8, ref bool __9, ref bool __10)
    {
        if (!held.Any(u => u != null && u.enemyAI == __instance)) return true;
        __0 = __1 = __2 = __3 = __4 = __5 = __6 = __7 = __8 = __9 = __10 = false;
        return false;
    }

    // Places one in a scratch grid and takes it away again, since a type can lack its prefab in the level's theme
    static GroundType Ground(string name)
    {
        if (name == "Empty") return GroundType.Empty;
        var type = GroundType.Empty;
        var scratch = new Block[Map.Width, Map.Height];
        var behind = Map.backGroundBlocks[0, 0];
        Block trial = null;
        bool placed = false;
        try
        {
            // PlaceGround spawns a mook for this one and returns no block
            if (name != "Mook") type = (GroundType)Enum.Parse(typeof(GroundType), name);
            trial = Map.Instance.PlaceGround(type, 0, 0, ref scratch);
            placed = trial != null;
        }
        catch (Exception)
        {
            trial = scratch[0, 0];
        }
        if (Map.backGroundBlocks[0, 0] != behind) UnityEngine.Object.DestroyImmediate(Map.backGroundBlocks[0, 0].gameObject);
        Map.backGroundBlocks[0, 0] = behind;
        if (trial != null) UnityEngine.Object.DestroyImmediate(trial.gameObject);
        if (!placed) throw new Exception("this level has no block of type '" + name + "'");
        return type;
    }

    static Unit Prefab(string type)
    {
        const BindingFlags flags = BindingFlags.Static | BindingFlags.NonPublic;
        var resolve = typeof(StateModifier).GetMethod("ResolveUnitType", flags);
        var civilian = typeof(StateModifier).GetMethod("FindCivilianPrefab", flags);
        if (resolve == null || civilian == null)
            throw new Exception("this Unity Inspector Mod has no StateModifier." + (resolve == null ? "ResolveUnitType" : "FindCivilianPrefab") + " method, which the arena looks up enemy types with");
        var unitType = (UnitType)resolve.Invoke(null, new object[] { type });
        if (unitType == UnitType.None) return (Unit)civilian.Invoke(null, new object[] { type });
        try
        {
            return unitType.GetUnitPrefab();
        }
        catch (Exception)
        {
            return null;
        }
    }

    // Mods keep inactive copies of units outside the level's scene
    static bool InLevel(Component item)
    {
        return item.gameObject.scene == Map.Instance.gameObject.scene;
    }

    static void ClearLevel()
    {
        // Most worms never join Map.units
        foreach (var unit in Resources.FindObjectsOfTypeAll<Unit>())
        {
            if (!InLevel(unit)) continue;
            if (unit.IsHero)
            {
                unit.beingControlledByTriggerAction = false;
                continue;
            }
            Map.units.Remove(unit);
            var worm = unit as AlienSandWorm;
            if (worm != null) foreach (var ball in worm.wormBalls) UnityEngine.Object.Destroy(ball.gameObject);
            UnityEngine.Object.Destroy(unit.gameObject);
        }
        // This cage switches the bro inside on and off for a dead second player, and throws once that bro is destroyed
        foreach (var cage in Resources.FindObjectsOfTypeAll<CageTemporary>()) if (InLevel(cage)) UnityEngine.Object.Destroy(cage.gameObject);
        // A destroyed checkpoint still takes the respawn point from a bro beside it until the frame ends
        Map.checkPoints.Clear();
        foreach (var door in Map.mookDoors.ToArray())
        {
            if (door == null) continue;
            Map.RemoveMookDoor(door);
            UnityEngine.Object.Destroy(door.gameObject);
        }
        // The scripts of a boss built of parts throw once the parts are destroyed
        foreach (var type in new[] { typeof(BossBlockPiece), typeof(BossBlockWeapon), typeof(BossSlugFace) })
            foreach (var part in UnityEngine.Object.FindObjectsOfType(type))
            {
                var root = ((Component)part).transform;
                while (root.parent != null && root.parent != Map.Instance.transform) root = root.parent;
                root.gameObject.SetActive(false);
            }
        foreach (var field in UnityEngine.Object.FindObjectsOfType<SatanForceField>()) UnityEngine.Object.DestroyImmediate(field.gameObject);
        TriggerManager.Triggers.Clear();
        Map.enemyDeathListeners.Clear();
        TriggerManager.ClearActions();
        TriggerManager.bombardments.Clear();
        TriggerManager.DestroyOffscreenPlayers = false;
        CutsceneController.HoldPlayersStill(false);
        SortOfFollow.ReturnToNormal(0.1f);
    }

    static void ClearObjects(float minX, float maxX, float minY)
    {
        var nightLights = (List<SwitchOnAtNight>)AccessTools.Field(typeof(WeatherController), "onlyAtNightObjects").GetValue(null);
        foreach (var type in new[] { typeof(Doodad), typeof(CheckPoint), typeof(TargetableObject), typeof(Mine), typeof(ZipLine), typeof(ZiplinePoint), typeof(AlarmTrap), typeof(DeadManSwitchAlarmTrap), typeof(AlienEarthquakeTrap) })
            foreach (var found in Resources.FindObjectsOfTypeAll(type))
            {
                var item = (Component)found;
                var at = item.transform.position;
                if (!InLevel(item) || item.GetComponent<Block>() != null || item.GetComponentInParent<Unit>() != null) continue;
                // A zipline sits at its own middle, so one crossing the arena can lie outside it, and an alien spawner outside it sends aliens to the bro without end
                if (!(item is ZipLine || item is ZiplinePoint || item is AlienSpawner) && (at.x < minX || at.x > maxX || at.y < minY)) continue;
                foreach (var doodad in item.GetComponentsInChildren<Doodad>(true))
                {
                    Map.RemoveDestroyableDoodad(doodad);
                    Map.decalDoodads.Remove(doodad);
                    Map.grassAndBlood.Remove(doodad);
                    Map.staticDoodads.Remove(doodad);
                }
                foreach (var light in item.GetComponentsInChildren<SwitchOnAtNight>(true)) nightLights.Remove(light);
                UnityEngine.Object.Destroy(item.gameObject);
            }
    }

    static void Place(SortedDictionary<int, GroundType> plan)
    {
        int height = Map.Height;
        // The campaign hands the same MapData to the next load, and climbing reads its terrain, so this load gets its own
        var data = (MapData)typeof(object).GetMethod("MemberwiseClone", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(Map.MapData, null);
        data.foregroundBlocks = (TerrainType[,])data.foregroundBlocks.Clone();
        Map.MapData = data;

        var old = new HashSet<Block>();
        foreach (var cell in plan)
        {
            string name = cell.Value.ToString();
            data.foregroundBlocks[cell.Key / height, cell.Key % height] = Enum.IsDefined(typeof(TerrainType), name) ? (TerrainType)Enum.Parse(typeof(TerrainType), name) : TerrainType.Stone;
            old.Add(Map.blocks[cell.Key / height, cell.Key % height]);
        }
        old.Remove(null);
        for (int c = 0; c < Map.Width; c++)
            for (int r = 0; r < height; r++)
                if (old.Contains(Map.blocks[c, r])) Map.blocks[c, r] = null;
        foreach (var block in old) UnityEngine.Object.Destroy(block.gameObject);

        var placed = new SortedDictionary<int, Block>();
        var behind = new List<Block>();
        foreach (var cell in plan)
        {
            int c = cell.Key / height, r = cell.Key % height;
            var before = Map.backGroundBlocks[c, r];
            var block = Map.Instance.PlaceGround(cell.Value, c, r, ref Map.blocks);
            if (block != null && block != Map.backGroundBlocks[c, r]) placed.Add(cell.Key, block);
            if (Map.backGroundBlocks[c, r] == before) continue;
            behind.Add(Map.backGroundBlocks[c, r]);
            if (before != null) UnityEngine.Object.Destroy(before.gameObject);
        }
        foreach (var cell in placed)
        {
            int c = cell.Key / height, r = cell.Key % height;
            var block = cell.Value;
            if (!block.isSetup && block.size == 1)
            {
                var above = r < height - 1 ? Map.blocks[c, r + 1] : null;
                var below = r > 0 ? Map.blocks[c, r - 1] : null;
                if (c > 0 && Map.blocks[c - 1, r] != null) block.HideLeft();
                if (c < Map.Width - 1 && Map.blocks[c + 1, r] != null) block.HideRight();
                if (below != null) block.HideBelow();
                if (above != null) block.HideAbove();
                block.SetupBlock(r, c, above, below);
            }
            block.RegisterBlockOnNetwork();
        }
        foreach (var block in behind) block.RegisterBlockOnNetwork();
        foreach (var block in placed.Values) block.FirstFrame();
        foreach (var block in behind) block.FirstFrame();
        foreach (var block in placed.Values) block.SecondFrame();
    }
}

public class ArenaHold : MonoBehaviour
{
    void LateUpdate()
    {
        Arena.Hold();
    }
}
