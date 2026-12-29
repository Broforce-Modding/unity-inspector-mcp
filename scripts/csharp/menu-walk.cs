// #name Menu Walk
// #description Walks the game's menus by keyboard or gamepad presses alone, from a level, a pause, an open menu of the game or a mod, the join screen, Versus's bro selection, the world map or a campaign's end to the main menu, and from there into arcade, Versus, a custom campaign or a new IronBro run. It cannot leave the victory menu of a Steam workshop campaign, nor Rogueforce's choice before a run, which has no way back. Where it meets the custom campaign list it waits for the game's online server to answer or fail, which can take over 2 minutes. Poll MenuWalk.Done, then read MenuWalk.ReportJson: passed, pressed (the presses sent), and for a walk that stopped, stoppedIn and reason. After ironbro, MenuWalk.RestoreSlot(), called on the main menu before the game ends, empties the save slot again, unless another campaign has taken it since
// #tags menus, testing
// #args to: main, the main menu; or, offline, arcade, the first arcade level, versus, a deathmatch round, or custom, the first level of a custom campaign, each with every player's bro alive; or ironbro, the world map of a new IronBro run, or its first level with every bro alive where Utility Mod skips the helicopter; go_to_level then plays inside the run
// #args players: Each player's device in joining order, comma-separated: key1, key2 or pad (default key1, for versus key1,key2). The first drives the menus, but a pause, a join screen or a bro selection another device owns is left with that device
// #args hard: For arcade and ironbro, true picks hard difficulty (default false)
// #args file: For custom, the campaign's file in the game's Levels folder, with its .bfc or .bfg
// #args slot: For ironbro, the empty save slot to take, 1 to 5 from the left (default the first empty one)

using System.Collections;
using System.IO;
using Newtonsoft.Json.Linq;
using Unity_Inspector_Mod;
using UnityEngine.SceneManagement;
using UnityModManagerNet;

public static class MenuWalk
{
    public static bool Done;
    public static string ReportJson;

    static MenuWalkRunner runner;

    public static void Main()
    {
        Done = false;
        ReportJson = "";
        runner = null;

        string to = ScriptContext.GetArg("to", ""), hard = ScriptContext.GetArg("hard", "false"), file = ScriptContext.GetArg("file", ""), slot = ScriptContext.GetArg("slot", null);
        string[] players = ScriptContext.GetArg("players", to == "versus" ? "key1,key2" : "key1").Split(',').Select(p => p.Trim()).ToArray();
        string takes = to == "main" || to == "versus" ? "to, players" : to == "arcade" ? "to, players, hard" : to == "custom" ? "to, players, file" : to == "ironbro" ? "to, players, hard, slot" : null;
        if (takes == null) throw new ArgumentException("to must be main, arcade, versus, custom or ironbro, got '" + to + "'");
        string other = ScriptContext.Args.Keys.FirstOrDefault(a => !takes.Replace(" ", "").Split(',').Contains(a));
        if (other != null) throw new ArgumentException("to: '" + to + "' takes only " + takes + ", got " + other);
        if (hard != "true" && hard != "false") throw new ArgumentException("hard must be true or false, got '" + hard + "'");
        if (slot != null && (slot.Length != 1 || slot[0] < '1' || slot[0] > '5')) throw new ArgumentException("slot must be 1 to 5, got '" + slot + "'");
        if (to == "versus" && players.Length < 2) throw new ArgumentException("versus takes at least 2 players, got " + players.Length);
        if (players.Length > 4) throw new ArgumentException("players takes at most 4 devices, got " + players.Length);
        foreach (string player in players)
        {
            if (player != "key1" && player != "key2" && player != "pad") throw new ArgumentException("players takes key1, key2 and pad, got '" + player + "'");
            if (player != "pad" && players.Count(p => p == player) > 1) throw new ArgumentException("players names " + player + " twice");
            if (player != "pad" && Traverse.Create(PlayerOptions.Instance).Field("keyPlayer" + player.Substring(3) + "Fire").GetValue<KeyCode>() == KeyCode.None) throw new ArgumentException(player + " has no fire key bound, so it cannot join");
        }
        if (to == "custom")
        {
            string kind = Path.GetExtension(file);
            string[] files = kind == ".bfc" ? FileIO.FindCampaignFiles() : kind == ".bfg" ? FileIO.FindPublishedCampaignFiles() : new string[0];
            if (!files.Any(f => f + kind == file)) throw new ArgumentException("file must name a .bfc or .bfg campaign in " + Path.GetFullPath(FileIO.GetLevelsPath(true)) + ", got '" + file + "'");
        }
        var saves = PlayerProgress.Instance.saveSlots;
        int save = slot == null ? Array.IndexOf(saves, null) : slot[0] - '1';
        if (to == "ironbro")
        {
            var multiplayer = UnityModManager.FindMod("IronBro Multiplayer Mod");
            if (players.Length > 1 && (multiplayer == null || !multiplayer.Active)) throw new ArgumentException("ironbro takes 1 player unless IronBro Multiplayer Mod is active, got " + players.Length);
            int unlocked = HeroUnlockController.GetUnlockedHeroes().Count;
            if (unlocked < 20) throw new InvalidOperationException("IronBro needs 20 bros unlocked, and the save has " + unlocked);
            if (save < 0) throw new InvalidOperationException("ironbro takes an empty save slot, and all " + saves.Length + " are occupied");
            if (saves[save] != null) throw new InvalidOperationException("ironbro takes an empty save slot, and slot " + slot + " is occupied");
        }

        MenuWalkRunner.KeyPress.Install(ScriptContext.Harmony);
        var go = new GameObject("MenuWalk");
        go.tag = "Unpausable";
        UnityEngine.Object.DontDestroyOnLoad(go);
        ScriptContext.GameObjects.Add(go);
        runner = go.AddComponent<MenuWalkRunner>();
        runner.to = to;
        runner.players = players;
        runner.hard = hard == "true";
        runner.file = file;
        runner.slot = save;
    }

    public static void Unload()
    {
        if (runner == null) return;
        runner.enabled = false;
        InputSimulator.ReleaseOwner(runner);
    }

    public static string RestoreSlot()
    {
        int playing = PlayerProgress.currentWorldMapSaveSlot;
        if (playing >= 0) throw new InvalidOperationException("save slot " + (playing + 1) + " is in play, and the game would save over it: walk to main first");
        var kept = AppDomain.CurrentDomain.GetData(MenuWalkRunner.KeptSlot) as object[];
        if (kept == null) return "nothing to restore";
        var progress = PlayerProgress.Instance;
        var slots = (Dictionary<int, object[]>)kept[0];
        int[] own = slots.Keys.Where(s => progress.saveSlots[s] == null || ReferenceEquals(progress.saveSlots[s], slots[s][0])).ToArray();
        AppDomain.CurrentDomain.SetData(MenuWalkRunner.KeptSlot, null);
        if (own.Length == 0) return "nothing to restore";
        foreach (int slot in own)
        {
            progress.saveSlots[slot] = null;
            string picture = FileIO.GetPlatformDataPath("Saves/Slot Thumbnails/Slot" + slot + ".png");
            if (File.Exists(picture)) File.Delete(picture);
            foreach (var bros in (Dictionary<List<List<string>>, List<string>>)slots[slot][1]) bros.Key[slot] = bros.Value;
        }
        // A campaign that took a slot since has played with the truck and the bros
        if (own.Length == slots.Count)
        {
            progress.truckBloodSplatter = (int)kept[1];
            progress.lastMissionThatBloodiedTheTruck = (string)kept[2];
            progress.unlockedHeroes = (List<HeroType>)kept[3];
            progress.yetToBePlayedUnlockedHeroes = (List<HeroType>)kept[4];
        }
        // The run's own picture can still be waiting here for the game's next save
        var waiting = Traverse.Create(typeof(SaveSlotsMenu));
        if (own.Contains(waiting.Field("lastSaveSlot").GetValue<int>())) waiting.Field("lastSaveSlotThumbnail").SetValue(null);
        PlayerProgress.Save(true);
        return "emptied slot " + string.Join(", ", own.Select(s => s + 1 + "").ToArray());
    }
}

public class MenuWalkRunner : MonoBehaviour
{
    const float SettleSec = 0.35f, EffectSec = 1f, MenuSec = 20f, SceneSec = 60f, ListSec = 180f;
    internal const string KeptSlot = "UnityInspector.MenuWalkSlots";
    const string ListLoading = "scene MainMenu, its online campaign list loading";

    internal string to, file;
    internal string[] players;
    internal bool hard;
    internal int slot;
    readonly Stack<IEnumerator> steps = new Stack<IEnumerator>();
    readonly List<string> pressed = new List<string>();
    string scene, place;
    Menu menu;
    float inScene, inPlace, quiet;

    void Start()
    {
        steps.Push(Walk());
    }

    void Update()
    {
        try
        {
            float step = Time.captureFramerate > 0 && place != ListLoading ? 1f / Time.captureFramerate : Time.unscaledDeltaTime;
            if (place != ListLoading) inScene += step;
            inPlace += step;
            quiet += Mathf.Min(step, 0.1f);
            string now = SceneManager.GetActiveScene().name;
            if (now != scene) inScene = 0f;
            scene = now;
            now = Place();
            if (now != place) inPlace = quiet = 0f;
            place = now;
            if (inScene > SceneSec) throw new Exception("still in the same scene after " + SceneSec + " s");
            if (place == ListLoading && inPlace > ListSec) throw new Exception("no answer for the online campaign list after " + ListSec + " s");
            if (!place.StartsWith("scene ") && inPlace > MenuSec) throw new Exception("still in the same menu after " + MenuSec + " s");
            while (steps.Count > 0)
            {
                if (!steps.Peek().MoveNext()) { steps.Pop(); continue; }
                var inner = steps.Peek().Current as IEnumerator;
                if (inner == null) return;
                steps.Push(inner);
            }
            Finish(null);
        }
        catch (Exception e)
        {
            Finish(e.GetType() == typeof(Exception) ? e.Message : e.ToString());
        }
    }

    void Finish(string reason)
    {
        enabled = false;
        MenuWalk.ReportJson = new JObject
        {
            ["passed"] = reason == null, ["stoppedIn"] = reason == null ? null : place, ["reason"] = reason, ["pressed"] = new JArray(pressed.ToArray())
        }.ToString(Newtonsoft.Json.Formatting.None);
        MenuWalk.Done = true;
    }

    // PauseController.pauseStatus keeps the pause a walk to the main menu left through until the next level loads
    static bool Pausable { get { return LevelSelectionController.IsCampaignScene || LevelSelectionController.IsWorldMapScene; } }

    string Place()
    {
        menu = null;
        if (InputReader.IsBlocked) return "scene " + scene + ", which blocks input";
        bool main = LevelSelectionController.IsMainMenuScene;
        // The list's online answer throws once this scene is gone, and replaces whatever tab is open when it comes
        if (main && Traverse.Create(MainMenu.instance.customCampaignMenu).Field("isRefreshing").GetValue<bool>()) return ListLoading;
        if (!Pausable || PauseController.pauseStatus == PauseStatus.MenuPause || PauseController.pauseStatus == PauseStatus.ConfirmationPause)
        {
            if (OnlineOrOfflineMenu.instance != null && Traverse.Create(OnlineOrOfflineMenu.instance).Field("isOpen").GetValue<bool>()) return "OnlineOrOfflineMenu";
            if (MakeOnlineMenu.Instance != null && Traverse.Create(MakeOnlineMenu.Instance).Field("open").GetValue<bool>()) return "MakeOnlineMenu";
            if (main && SaveSlotsMenu.instance != null && Traverse.Create(SaveSlotsMenu.instance).Field("open").GetValue<bool>()) return "SaveSlotsMenu";
            if (main && MainMenu.instance.customCampaignMenu.isActiveAndEnabled) return "NewCustomCampaignMenu";
            if (main && MainMenu.instance.lobby.isActiveAndEnabled) return "Lobby";
            menu = FindObjectsOfType<Menu>().FirstOrDefault(m => m.isActiveAndEnabled && m.MenuActive && !(m is SaveSlotsMenu) && !(m is MainMenu && m.MasterItems == null));
            if (menu != null) return menu.GetType().Name;
            // RocketLib's FlexMenu is no Menu, and takes the main menu's place by switching it off
            if (main && !MainMenu.instance.gameObject.activeSelf) return "a mod's menu";
        }
        return "scene " + scene;
    }

    int PickingSlot()
    {
        if (place != "scene HeroSelect") return -1;
        int slot = Traverse.Create(typeof(HeroSelectController)).Field("selectingPlayer").GetValue<int>();
        return slot >= 0 && HeroController.IsPlayerPlaying(slot) && GameModeController.deathmatchHero[slot] == HeroType.None ? slot : -1;
    }

    IEnumerator Walk()
    {
        while (place != "MainMenu" || quiet < SettleSec)
        {
            string leave = menu == null || menu.MasterItems == null ? null : menu.MasterItems.Select(i => i.invokeMethod).FirstOrDefault(m => m == "ReturnToMenu" || m == "ConfirmReturnToMenu" || m == "ReturnToMainMenu");
            if (leave != null) yield return Choose(place, leave);
            else if (place == "scene " + LevelSelectionController.JoinScene || PickingSlot() >= 0)
            {
                int joined = HeroController.GetPlayersPlayingCount();
                yield return Press("cancel", () => HeroController.GetPlayersPlayingCount() != joined);
            }
            else if (place != "MainMenu" && !place.StartsWith("scene ") || !Pausable && FindObjectOfType<LoadNextCutscene>() != null) yield return Press("cancel");
            else if (place == "scene " + scene && Pausable)
                yield return PauseController.PauseIsAllowed() ? Press("start", () => !PauseController.PauseIsAllowed()) : Skip();
            else yield return null;
        }
        // Still set by a new run given up before its world map, it would start the next campaign on the map over
        GameState.Instance.startNewWorldMapGame = false;
        if (to == "main") yield break;

        if (to == "versus")
        {
            yield return Choose("MainMenu", "StartDeathMatch");
            yield return Choose("DeathmatchCampaignModeMenu", "DefaultDeathmatchOnly");
        }
        else if (to == "custom")
        {
            yield return Choose("MainMenu", "CustomCampaign");
            yield return Choose("DifficultyMenu", "Normal");
            while (place != "NewCustomCampaignMenu" || quiet < SettleSec) yield return null;
            var list = MainMenu.instance.customCampaignMenu;
            yield return Pick(6, () => list.highlightedTabIndex, at => "right", () => BrowseCampaigns.listingOptions.filter == WorkshopFilter.Offline);
            yield return Press("down", () => list.highlightState == NewCustomCampaignMenu.HighlightState.Listing);
            int entry = Traverse.Create(list).Field("entries").GetValue<List<CustomCampaignEntry>>().FindIndex(e => e.header != null && e.fileName + (e.header.isPublished ? ".bfg" : ".bfc") == file);
            if (entry < 0) throw new Exception("the list does not show " + file);
            var selected = Traverse.Create(list).Field("_selectectedIndex");
            yield return Pick(entry, () => selected.GetValue<int>(), at => at > entry ? "up" : "down");
        }
        else
        {
            yield return Choose("MainMenu", "GoToCampaignMenu");
            yield return Choose("WorldMapOrArcadeMenu", to == "arcade" ? "StartArcade" : "StartHardcore");
            if (to == "ironbro")
            {
                while (place != "SaveSlotsMenu") yield return null;
                var highlighted = Traverse.Create(SaveSlotsMenu.instance).Field("index");
                object[] taking = null;
                yield return Pick(slot, () => highlighted.GetValue<int>(), at => "right", null, () =>
                {
                    var progress = PlayerProgress.Instance;
                    if (progress.saveSlots[slot] != null) throw new Exception("save slot " + (slot + 1) + " is now occupied");
                    var kept = AppDomain.CurrentDomain.GetData(KeptSlot) as object[];
                    var slots = kept == null ? new Dictionary<int, object[]>() : (Dictionary<int, object[]>)kept[0];
                    int[] others = slots.Keys.Where(s => progress.saveSlots[s] != null && !ReferenceEquals(progress.saveSlots[s], slots[s][0])).ToArray();
                    foreach (int s in others) slots.Remove(s);
                    if (kept == null || others.Length > 0)
                        AppDomain.CurrentDomain.SetData(KeptSlot, new object[] { slots, progress.truckBloodSplatter, progress.lastMissionThatBloodiedTheTruck, progress.unlockedHeroes.ToList(), progress.yetToBePlayedUnlockedHeroes.ToList() });
                    if (!slots.ContainsKey(slot))
                    {
                        // BroMaker keeps the custom bros of each slot's IronBro run in its own settings, a lost run's too
                        var mod = UnityModManager.FindMod("BroMaker");
                        var bros = mod == null || mod.Assembly == null ? new List<List<string>>[0]
                            : new[] { "_notUnlockedBros", "_availableBros", "_unloadedNotUnlockedBros", "_unloadedAvailableBros" }.Select(f => Traverse.Create(mod.Assembly.GetType("BroMakerLib.Settings")).Field("instance").Field(f).GetValue<List<List<string>>>()).Where(l => l != null);
                        slots[slot] = new object[] { null, bros.ToDictionary(l => l, l => l[slot]) };
                    }
                    taking = slots[slot];
                });
                if (taking != null) taking[0] = PlayerProgress.Instance.saveSlots[slot];
            }
            yield return Choose("DifficultyMenu", hard ? "Hard" : "Normal");
            if (to == "arcade")
            {
                while (place != "ContinueMenu" && place != "OnlineOrOfflineMenu") yield return null;
                if (place == "ContinueMenu")
                {
                    var level = Traverse.Create(menu).Field("startingLevel");
                    yield return Pick(0, () => level.GetValue<int>(), at => at >= 5 ? "down" : "left");
                }
                while (place != "OnlineOrOfflineMenu") yield return null;
                var choice = Traverse.Create(OnlineOrOfflineMenu.instance).Field("selectionIndex");
                yield return Pick(0, () => choice.GetValue<int>(), at => "up");
            }
        }

        while (place != "scene " + LevelSelectionController.JoinScene) yield return null;
        for (int i = 0; i < players.Length; i++)
        {
            int joining = i;
            yield return Press("fire", () => HeroController.IsPlayerPlaying(joining), joining);
            if (!HeroController.IsPlayerPlaying(joining)) throw new Exception("the game started before player " + (joining + 1) + " joined");
        }
        // A bro's once-only intro starts a moment after the spawn
        for (float since = inScene; inScene - since < EffectSec;)
        {
            bool level = LevelSelectionController.IsCampaignScene, free = PauseController.PauseIsAllowed();
            // Utility Mod's helicopter skip takes a new run straight off the map into its first level, whose campaign is set before the map fades
            bool arrived = level ? HeroController.players.Take(players.Length).All(p => p != null && p.IsAliveAndSpawnedHero()) : to == "ironbro" && place == "scene " + LevelSelectionController.WorldMapScene && string.IsNullOrEmpty(GameState.Instance.campaignName);
            int picking = quiet < SettleSec ? -1 : PickingSlot();
            if (picking >= 0) yield return Press("fire", () => PickingSlot() != picking, picking);
            else yield return level && !free ? Skip() : null;
            if (!arrived || !free) since = inScene;
        }
    }

    IEnumerator Choose(string at, string method)
    {
        while (place != at) yield return null;
        int item = Array.FindIndex(menu.MasterItems, i => i.invokeMethod == method);
        if (item < 0) throw new Exception("no " + method + " among its items' methods: " + string.Join(", ", menu.MasterItems.Select(i => i.invokeMethod).ToArray()));
        var from = menu;
        yield return Pick(item, () => from.Index, index => "down");
    }

    IEnumerator Pick(int target, Func<int> value, Func<int, string> toward, Func<bool> took = null, Action before = null)
    {
        string at = place;
        int left = int.MaxValue;
        while (true)
        {
            while (quiet < SettleSec) yield return null;
            if (place != at) yield break;
            int was = value();
            if (was == target) break;
            if (Mathf.Abs(target - was) < left) inScene = inPlace = 0f;
            left = Mathf.Min(left, Mathf.Abs(target - was));
            yield return Press(toward(was), () => value() != was);
        }
        if (before != null) before();
        yield return Press("accept", took);
    }

    // A cutscene or a finished level takes no pause, and moves on with a fire, a Versus round's score with every player's
    IEnumerator Skip()
    {
        foreach (int slot in Enumerable.Range(0, 4).Where(s => HeroController.playerControllerIDs[s] >= 0).DefaultIfEmpty(0)) Send("fire", slot);
        for (quiet = 0f; quiet < EffectSec;) yield return null;
    }

    IEnumerator Press(string action, Func<bool> took = null, int player = -1)
    {
        string at = place;
        for (int tries = 0; ; tries++)
        {
            while (quiet < SettleSec) yield return null;
            if (place != at) yield break;
            if (tries == 4) throw new Exception(action + " did nothing in " + tries + " presses");
            Send(action, player);
            for (quiet = 0f; quiet < EffectSec;)
            {
                yield return null;
                if (place != at) yield break;
                if (took == null || !took()) continue;
                quiet = 0f;
                yield break;
            }
        }
    }

    void Send(string action, int player)
    {
        pressed.Add(place + ": " + action);
        int[] controllers = HeroController.playerControllerIDs;
        // A pause reads only the device that opened it, and a join screen lets only a joined device or Escape leave
        int owner = player >= 0 ? controllers[player]
            : Pausable && (PauseController.pauseStatus == PauseStatus.MenuPause || PauseController.pauseStatus == PauseStatus.ConfirmationPause) ? PauseController.pausedByController
            : scene == LevelSelectionController.JoinScene ? controllers.Where(c => c >= 0).DefaultIfEmpty(-1).First()
            : PickingSlot() >= 0 ? controllers[PickingSlot()] : -1;
        string device = owner < 0 ? players[Mathf.Max(player, 0)] : owner < 4 ? "key" + (owner + 1) : "pad";
        if (device == "pad")
        {
            int slot = owner < 0 ? Mathf.Max(player, 0) : Array.IndexOf(controllers, owner);
            var plan = new JObject { ["action"] = action == "accept" ? "fire" : action, ["duration"] = 1, ["player"] = slot >= 0 ? slot : Array.FindIndex(controllers, c => c < 4) };
            var reply = JObject.FromObject(InputSimulator.StartPlan(plan, this));
            if ((bool?)reply["success"] == false) throw new Exception((string)reply["error"]);
            return;
        }
        KeyPress.Press(player >= 0 ? Traverse.Create(PlayerOptions.Instance).Field("keyPlayer" + device.Substring(3) + "Fire").GetValue<KeyCode>() : action == "accept" ? KeyCode.Return : action == "up" ? KeyCode.UpArrow : action == "down" ? KeyCode.DownArrow
            : action == "left" ? KeyCode.LeftArrow : action == "right" ? KeyCode.RightArrow : KeyCode.Escape);
    }

    // #include KeyPress
}
