    public const string HarmonyId = "unity-inspector-mcp.point-driver";
    public const string ResidentSlot = "UnityInspector.PointDriver.Resident";
    public const string SourceHash = "@source-hash@";
    private const int KeysOf = 1, HitOn = 2, SolidCells = 3;
    private static object[] resident;

    private const int BackstopSec = 240, HeldSec = 60, NoNearerSec = 60, NoProgressSec = 25, GrownCells = 10, MoveSec = 4, DigSec = 12, FloorGoneSec = 2, RescanSec = 1;
    private const int Up = 0, Down = 1, Left = 2, Right = 3, Fire = 4, Jump = 5, Melee = 6, Sprint = 7;
    private const float Gravity = 1100f, SecPerCell = 0.45f;
    private const int SolidBit = 1, PlatformBit = 2, LadderBit = 4;

    private struct State
    {
        public float X, Y, VX, VY, Blast, JumpLeft, DashM, DragLeft, Dt, UnderSpike;
        public bool Air, Drag, TouchL, TouchR, Dash, DelayedDash, Duck, WasJump, WasSprint, WallClimb, Dead;
        public int WasDir, SinceJump;
    }

    private struct Press
    {
        public int Dir;
        public bool Jump, Sprint;
    }

    private sealed class Plan
    {
        public bool Track, Jump, Sprint;
        public int Back, Run, Hold, Target, Dir;
        public float Thin;
    }

    private sealed class Node
    {
        public int C, R;
        public PathMoveMode Mode;
        public float Left;
        public bool Stand, Solid, Floor;
    }

    private static readonly System.Reflection.FieldInfo BladeOff = AccessTools.Field(typeof(SawBlade), "hasDetached"), CabMoving = AccessTools.Field(typeof(Elevator), "moving"),
        CabCeiling = AccessTools.Field(typeof(Elevator), "ceilingY"), CabFloor = AccessTools.Field(typeof(Elevator), "floorY"), ImpalerState = AccessTools.Field(typeof(ProctolSpike), "state"),
        ImpalerTimer = AccessTools.Field(typeof(ProctolSpike), "timer"), ImpalerRest = AccessTools.Field(typeof(ProctolSpike), "retractedPosition"), JumpTime = AccessTools.Field(typeof(TestVanDammeAnim), "jumpTime"),
        WallDrag = AccessTools.Field(typeof(TestVanDammeAnim), "wallDrag"), WallDragTime = AccessTools.Field(typeof(TestVanDammeAnim), "wallDragTime"), TouchLeft = AccessTools.Field(typeof(TestVanDammeAnim), "canTouchLeftWalls"),
        TouchRight = AccessTools.Field(typeof(TestVanDammeAnim), "canTouchRightWalls"), Ducking = AccessTools.Field(typeof(TestVanDammeAnim), "ducking"), DashSpeed = AccessTools.Field(typeof(TestVanDammeAnim), "dashSpeedM"),
        Delayed = AccessTools.Field(typeof(TestVanDammeAnim), "delayedDashing"), Recalling = AccessTools.Field(typeof(TestVanDammeAnim), "recalling");
    private static readonly PathAgentCapabilities Caps = new PathAgentCapabilities { canJump = true, canUseLadders = true, maxDropDistance = 5, jumpHeight = 4 };

    private int player, rate;
    private bool fight;
    private float goalX, goalY;
    private int goalC, goalR;
    private bool feet, still;

    private TestVanDammeAnim bro;
    private HeroController game;
    private string level;
    private bool[] keys = new bool[8], prev = new bool[8];
    private int frames = -1, clock, lastTick = -1, heldFor, goneFor, downUntil, downFor, clungFor, firedFor;
    private float x, y;
    private string hitType, hitBy;
    private bool done;
    private string result;

    private DoodadFloorGrating[] gratings;
    private Spikes[] spikes;
    private SawBlade[] blades;
    private ZipLine[] lines;
    private Elevator[] cabs;
    private Mine[] mines;
    private ProctolSpike[] impalers;
    private readonly List<Collider> platforms = new List<Collider>(), bodies = new List<Collider>();
    private readonly HashSet<int> solid = new HashSet<int>(), platform = new HashSet<int>(), spiked = new HashSet<int>(), mined = new HashSet<int>(), deadly = new HashSet<int>(), holding = new HashSet<int>();
    private readonly List<Vector2> bladeAt = new List<Vector2>(), freedAt = new List<Vector2>(), cagedAt = new List<Vector2>();
    private readonly List<Rect> strikes = new List<Rect>();
    private readonly List<float> strikeIn = new List<float>();
    private int freedKey, epoch;
    private byte[] cells;
    private int[] cellEpoch;

    private List<Node> route;
    private bool full, stale;
    private int cur;
    private readonly List<int[]> bans = new List<int[]>();
    private readonly Dictionary<string, int> fails = new Dictionary<string, int>();
    private int[] failed;
    private readonly Dictionary<long, int> digAt = new Dictionary<long, int>();
    private readonly Dictionary<long, Elevator> liftAt = new Dictionary<long, Elevator>();
    private readonly Dictionary<int, List<int[]>> leaps = new Dictionary<int, List<int[]>>();
    private bool mayDig, digging;
    private int digSince;

    private Plan plan;
    private int planAt, reachFor, lastJump = -100;
    private float planScore;
    private bool planFlown;

    private int[] move;
    private float moveLeft;
    private bool moveFlown;
    // By whether the route arrives: 0 for one that only comes near, 1 for one that does
    private readonly float[] nearest = { float.MaxValue, float.MaxValue }, best = { float.MaxValue, float.MaxValue }, stallLeft = { float.MaxValue, float.MaxValue };
    private float nearestX, nearestY, grown;
    private int nearFrame, bestFrame, stallFrame;

    public static PointDriver Arm(string plan, int rate)
    {
        Newtonsoft.Json.Linq.JObject given = Newtonsoft.Json.Linq.JObject.Parse(plan);
        PointDriver driver = new PointDriver();
        driver.rate = rate;
        driver.goalX = (float)given["goTo"]["x"];
        driver.goalY = (float)given["goTo"]["y"];
        driver.fight = given["fight"] == null || (bool)given["fight"];
        driver.player = given["player"] == null ? 0 : (int)given["player"];
        Harmony hook = new Harmony(HarmonyId);
        object[] slot = AppDomain.CurrentDomain.GetData(ResidentSlot) as object[];
        if (slot == null || (string)slot[0] != SourceHash)
        {
            if (slot != null)
            {
                foreach (System.Reflection.MethodBase original in hook.GetPatchedMethods().ToList()) hook.Unpatch(original, HarmonyPatchType.All, HarmonyId);
            }
            slot = new object[] { SourceHash, null, null, null };
            AppDomain.CurrentDomain.SetData(ResidentSlot, slot);
        }
        resident = slot;
        Patch(hook, AccessTools.Method(typeof(Player), "GetInput"), null, new HarmonyMethod(AccessTools.Method(typeof(PointDriver), "InputRead")) { priority = Priority.Last });
        Patch(hook, AccessTools.Method(typeof(Map), "IsBlockSolid", new[] { typeof(int), typeof(int) }), null, new HarmonyMethod(AccessTools.Method(typeof(PointDriver), "SolidRead")));
        Patch(hook, AccessTools.Method(typeof(Map), "IsBlockLadder", new[] { typeof(int), typeof(int) }), null, new HarmonyMethod(AccessTools.Method(typeof(PointDriver), "LadderRead")));
        Patch(hook, AccessTools.Method(typeof(TestVanDammeAnim), "Damage"), new HarmonyMethod(AccessTools.Method(typeof(PointDriver), "Damaged")), null);
        Patch(hook, AccessTools.Method(typeof(TestVanDammeAnim), "Gib"), new HarmonyMethod(AccessTools.Method(typeof(PointDriver), "Gibbed")), null);
        return driver;
    }

    private static void Patch(Harmony hook, System.Reflection.MethodBase original, HarmonyMethod prefix, HarmonyMethod postfix)
    {
        Patches patches = Harmony.GetPatchInfo(original);
        if (patches == null || !patches.Owners.Contains(HarmonyId)) hook.Patch(original, prefix, postfix);
    }

    private static void InputRead(Player __instance, ref bool up, ref bool down, ref bool left, ref bool right, ref bool fire, ref bool buttonJump, ref bool special, ref bool highFive, ref bool buttonGesture, ref bool sprint)
    {
        Func<Player, bool[]> read = (Func<Player, bool[]>)resident[KeysOf];
        bool[] pressed = read == null ? null : read(__instance);
        if (pressed == null) return;
        up = pressed[Up];
        down = pressed[Down];
        left = pressed[Left];
        right = pressed[Right];
        fire = pressed[Fire];
        buttonJump = pressed[Jump];
        highFive = pressed[Melee];
        sprint = pressed[Sprint];
        special = buttonGesture = false;
    }

    // The slot is filled only while this driver runs the game's own path search
    private static void SolidRead(int collumn, int row, ref bool __result)
    {
        HashSet<int> extra = (HashSet<int>)resident[SolidCells];
        if (extra != null) __result = extra.Contains(Key(collumn, row)) || (__result && !Map.IsBlockQuicksand(collumn, row));
    }

    // Map.IsBlockLadder answers from the level's data, broken ladders included
    private static void LadderRead(int collumn, int row, ref bool __result)
    {
        if (resident[SolidCells] == null) return;
        Block k = Map.GetBlock(collumn, row);
        __result = k is LadderBlock && k.NotBroken();
    }

    private static void Damaged(TestVanDammeAnim __instance, DamageType damageType, MonoBehaviour damageSender)
    {
        Action<TestVanDammeAnim, DamageType, MonoBehaviour> hit = (Action<TestVanDammeAnim, DamageType, MonoBehaviour>)resident[HitOn];
        if (hit != null) hit(__instance, damageType, damageSender);
    }

    private static void Gibbed(TestVanDammeAnim __instance, DamageType damageType)
    {
        Damaged(__instance, damageType, null);
    }

    private int Span(int thirtieths)
    {
        return Mathf.CeilToInt(thirtieths * rate / 30f);
    }

    private bool[] KeysFor(Player p)
    {
        return p.playerNum == player && Time.frameCount - lastTick <= 1 && HeldBy(p) == null ? keys : null;
    }

    private void Hit(TestVanDammeAnim unit, DamageType type, MonoBehaviour sender)
    {
        if (!ReferenceEquals(unit, bro) || unit.health <= 0) return;
        hitType = type.ToString();
        Projectile shot = sender as Projectile;
        hitBy = shot != null && shot.firedBy != null ? shot.firedBy.GetType().Name : sender == null ? null : sender.GetType().Name;
    }

    private static string HeldBy(Player p)
    {
        if (PauseController.pauseStatus != PauseStatus.UnPaused) return "a pause (" + PauseController.pauseStatus + ")";
        if (CutsceneController.InCutscene) return "a cutscene";
        if (!CutsceneController.PlayersCanMove()) return "a trigger that holds the players still";
        if (InputReader.IsBlocked || PauseController.DelayInput || p.controllerNum == NewChatController.ChatControlledBy || p.controllerNum == PauseController.pausedByController) return "a block on its input";
        return p.character != null && !p.character.enabled ? "the game, which has the bro switched off" : null;
    }

    public bool Done
    {
        get { return done; }
    }

    public string Result()
    {
        return result;
    }

    public void Release()
    {
        Unity_Inspector_Mod.InputSimulator.ReleaseOwner(this);
        Func<Player, bool[]> read = (Func<Player, bool[]>)resident[KeysOf];
        if (read != null && ReferenceEquals(read.Target, this)) resident[KeysOf] = resident[HitOn] = null;
        bro = null;
        game = null;
        gratings = null;
        spikes = null;
        blades = null;
        lines = null;
        cabs = null;
        mines = null;
        impalers = null;
        platforms.Clear();
        bodies.Clear();
        liftAt.Clear();
        done = true;
    }

    public void Tick()
    {
        if (done) return;
        lastTick = Time.frameCount;
        frames++;
        Player p = HeroController.players[player];
        TestVanDammeAnim now = p == null ? null : p.character;
        if (frames == 0)
        {
            if (now == null || !p.IsAliveAndSpawnedHero())
            {
                End("refused", "Player " + player + " has no live bro to drive: wait until it has one, then drive again");
                return;
            }
            if (now.pilottedUnit != null)
            {
                End("refused", "Player " + player + "'s bro pilots a " + now.pilottedUnit.GetType().Name + ", which takes the bro's input: get the bro out of it, then drive again");
                return;
            }
            bro = now;
            x = nearestX = bro.X;
            y = nearestY = bro.Y;
            game = HeroController.Instance;
            level = Level();
            // One FindObjectsOfType walks every loaded object, 10 ms and more
            MonoBehaviour[] all = UnityEngine.Object.FindObjectsOfType<MonoBehaviour>();
            gratings = all.OfType<DoodadFloorGrating>().ToArray();
            spikes = all.OfType<Spikes>().ToArray();
            blades = all.OfType<SawBlade>().ToArray();
            lines = all.OfType<ZipLine>().ToArray();
            cabs = all.OfType<Elevator>().ToArray();
            mines = all.OfType<Mine>().ToArray();
            impalers = all.OfType<ProctolSpike>().ToArray();
            Mark();
            if (!Aim()) return;
            resident[KeysOf] = (Func<Player, bool[]>)KeysFor;
            resident[HitOn] = (Action<TestVanDammeAnim, DamageType, MonoBehaviour>)Hit;
        }
        if (!ReferenceEquals(HeroController.Instance, game) || !LevelSelectionController.CurrentlyInGame)
        {
            End("level-changed", "The level " + level + " was left before the bro arrived", "from", level, "to", Level());
            return;
        }
        // The last life's death and the lost level come in one frame, and a won level takes the bro away alive
        bool won = GameModeController.IsLevelFinished() && GameModeController.GetLevelResult() == LevelResult.Success;
        if (!won && (now == null || (bro != null && !(bool)Recalling.GetValue(bro) && (bro.health <= 0 || bro.actionState == ActionState.Dead))))
        {
            End("died", "The bro died at " + At(x, y) + " of " + (hitType ?? "an unknown hit") + (hitBy == null ? "" : " from " + hitBy),
                "death", new Newtonsoft.Json.Linq.JObject { ["damageType"] = hitType, ["killer"] = hitBy });
            return;
        }
        if (GameModeController.IsLevelFinished())
        {
            End("level-changed", "The level " + level + " ended before the bro arrived", "from", level, "to", Level());
            return;
        }
        if (!ReferenceEquals(now, bro))
        {
            End("bro-changed", "Another bro, " + now.GetType().Name + ", took the driven one's place without a death: drive again to go on with the new one");
            return;
        }
        still = frames > 0 && Mathf.Max(Mathf.Abs(bro.X - x), Mathf.Abs(bro.Y - y)) * rate < 5f;
        x = bro.X;
        y = bro.Y;
        if (new Vector2(x - goalX, y - goalY).sqrMagnitude < new Vector2(nearestX - goalX, nearestY - goalY).sqrMagnitude)
        {
            nearestX = x;
            nearestY = y;
        }
        if (frames >= BackstopSec * rate)
        {
            End("time", "The drive ran its " + BackstopSec + " s without arriving; the nearest it came is " + At(nearestX, nearestY), "nearest", Place(nearestX, nearestY));
            return;
        }
        prev = keys;
        keys = new bool[8];
        string by = HeldBy(p);
        if (by != null)
        {
            if (++heldFor > HeldSec * rate) End("held", "The bro's input was held for " + HeldSec + " s by " + by + ": end that, then drive again");
            else if (PauseController.pauseStatus == PauseStatus.CutscenePause && heldFor % rate == 0)
                Unity_Inspector_Mod.InputSimulator.StartPlan(new Newtonsoft.Json.Linq.JObject { ["action"] = "start", ["duration"] = 1, ["player"] = player }, this);
            return;
        }
        heldFor = 0;
        clock++;
        Mark();
        digging = false;
        Drive();
        if (done) return;
        int ahead = keys[Left] == keys[Right] ? (bro.transform.localScale.x < 0f ? -1 : 1) : keys[Right] ? 1 : -1;
        if (fight && !digging && bro.attachedToZipline == null) Fight(ahead);
        if (keys[Fire] && OpensCage(ahead, true)) keys[Fire] = false;
        if (keys[Melee] && OpensCage(ahead, false)) keys[Melee] = false;
        // Some bros shoot only as Fire is let go
        if (!keys[Fire] || ++firedFor > Span(24))
        {
            keys[Fire] = false;
            firedFor = 0;
        }
        // The game lets go of a wall after 0.2 s, but some custom bros cling until Down
        clungFor = !(bool)WallDrag.GetValue(bro) || bro.yI > 1f ? 0 : bro.yI > -1f ? clungFor + 1 : clungFor;
        if (frames < downUntil || clungFor > Span(9)) keys[Down] = true;
        if (plan == null && Grounded() && Dies(new Press { Dir = keys[Left] == keys[Right] ? 0 : keys[Right] ? 1 : -1, Jump = keys[Jump], Sprint = keys[Sprint] }) && !Dies(new Press())) keys[Left] = keys[Right] = keys[Jump] = false;
        foreach (ZipLine z in lines)
        {
            if (plan == null || Grounded() || bro.yI >= 60f || z == null || (bro.X - z.fromAnchorPoint.x) * (bro.X - z.toAnchorPoint.x) >= 0f) continue;
            float at = Mathf.Lerp(z.fromAnchorPoint.y, z.toAnchorPoint.y, (bro.X - z.fromAnchorPoint.x) / (z.toAnchorPoint.x - z.fromAnchorPoint.x)) - 16f;
            // Down drops the bro through a platform or a ladder's top
            if (bro.Y > at && bro.Y < at + 32f && plan.Thin < at - 10f) keys[Down] = true;
        }
        if (keys[Jump] && !prev[Jump]) lastJump = clock;
    }

    private bool Dies(Press k)
    {
        State s = Read();
        for (int i = 0; i < Span(3); i++) Step(ref s, k);
        return s.Dead;
    }

    private static string Level()
    {
        return LevelSelectionController.currentCampaign == null ? "none" : LevelSelectionController.currentCampaign.name + " " + LevelSelectionController.CurrentLevelNum;
    }

    private static double Round(float value)
    {
        return System.Math.Round(value, 1);
    }

    private static string At(float atX, float atY)
    {
        return Round(atX).ToString(System.Globalization.CultureInfo.InvariantCulture) + "," + Round(atY).ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    private static Newtonsoft.Json.Linq.JObject Place(float atX, float atY)
    {
        return new Newtonsoft.Json.Linq.JObject { ["x"] = Round(atX), ["y"] = Round(atY) };
    }

    private void End(string cause, string error, params object[] named)
    {
        Newtonsoft.Json.Linq.JObject reply = new Newtonsoft.Json.Linq.JObject { ["success"] = cause == null };
        if (cause != null)
        {
            reply["error"] = error;
            reply["cause"] = cause;
            for (int i = 0; i < named.Length; i += 2) reply[(string)named[i]] = Newtonsoft.Json.Linq.JToken.FromObject(named[i + 1]);
            if (route != null) reply["cellsLeft"] = Round(route[cur].Left);
        }
        if (frames > 0 || bro != null)
        {
            reply["x"] = Round(x);
            reply["y"] = Round(y);
        }
        reply["seconds"] = System.Math.Round((double)frames / rate, 2);
        result = reply.ToString(Newtonsoft.Json.Formatting.None);
        Release();
    }

    private static int Key(int c, int r)
    {
        return (c << 16) | r;
    }

    private static long Edge(int c0, int r0, int c1, int r1)
    {
        return ((long)Key(c0, r0) << 32) | (uint)Key(c1, r1);
    }

    private static int Cell(float at)
    {
        return Mathf.FloorToInt((at + 8f) / 16f);
    }

    private void Mark()
    {
        if (frames % (RescanSec * rate) == 0)
        {
            platforms.Clear();
            bodies.Clear();
            Vector3 half = new Vector3(Map.Width * 8f, Map.Height * 8f, 1000f);
            foreach (Collider c in Physics.OverlapBox(new Vector3(half.x, half.y, 0f), half, Quaternion.identity, Map.platformLayer | Map.groundLayer, QueryTriggerInteraction.Ignore))
            {
                if (((1 << c.gameObject.layer) & Map.platformLayer) != 0) platforms.Add(c);
                else if (c.GetComponent<Block>() == null && c.GetComponentInParent<SawBlade>() == null) bodies.Add(c);
            }
        }
        epoch++;
        solid.Clear();
        platform.Clear();
        spiked.Clear();
        mined.Clear();
        deadly.Clear();
        bladeAt.Clear();
        strikes.Clear();
        strikeIn.Clear();
        foreach (DoodadFloorGrating g in gratings)
        {
            // An upright one breaks as the bro walks into it, one at its cell's top under a jump or a hop
            if (g != null && !g.isDead && Mathf.Abs(g.transform.up.x) < 0.5f) (g.transform.up.y > 0f ? platform : solid).Add(Key(g.collumn, g.row));
        }
        foreach (Collider c in platforms)
        {
            if (c == null || !c.enabled || !c.gameObject.activeInHierarchy) continue;
            Bounds b = c.bounds;
            int r = Cell(b.max.y - 1f);
            // Only a top level with a cell's top carries a bro at that row
            if (Mathf.Abs(b.max.y - (r * 16f + 8f)) > 3f) continue;
            for (int i = Cell(b.min.x + 2f); i <= Cell(b.max.x - 2f); i++) platform.Add(Key(i, r));
        }
        foreach (Collider c in bodies)
        {
            if (c != null && c.enabled && c.gameObject.activeInHierarchy && c.bounds.size.x >= 8f && c.bounds.size.y >= 8f) Fill(solid, c.bounds.min.x + 5f, c.bounds.min.y + 5f, c.bounds.max.x - 5f, c.bounds.max.y - 5f);
        }
        foreach (Elevator cab in cabs)
        {
            if (cab == null || !cab.gameObject.activeInHierarchy) continue;
            foreach (BoxCollider box in cab.GetComponentsInChildren<BoxCollider>())
            {
                if (!box.isTrigger && box.enabled && box.gameObject.layer == cab.gameObject.layer && box.bounds.size.x >= 8f) Fill(solid, box.bounds.min.x + 1f, box.bounds.center.y, box.bounds.max.x - 1f, box.bounds.center.y);
            }
        }
        foreach (Spikes s in spikes)
        {
            if (s != null && !s.destroyed && s.impaleHeroes) spiked.Add(Key(s.collumn, s.row));
        }
        foreach (Mine m in mines)
        {
            if (m == null || m.exploded || !m.gameObject.activeInHierarchy) continue;
            mined.Add(Key(Cell(m.X), Cell(m.Y)));
            deadly.Add(Key(Cell(m.X), Cell(m.Y) + 1));
        }
        foreach (ProctolSpike s in impalers)
        {
            if (s == null || s.destroyed || !s.gameObject.activeInHierarchy) continue;
            Vector3 rest = (Vector3)ImpalerRest.GetValue(s), low = rest + s.transform.up * 10f, high = rest + s.transform.up * 43f;
            strikes.Add(Rect.MinMaxRect(Mathf.Min(low.x, high.x) - 3f, Mathf.Min(low.y, high.y) - 3f, Mathf.Max(low.x, high.x) + 3f, Mathf.Max(low.y, high.y) + 3f));
            // Armed, triggered, warning, releasing, idle, retracting, settling: out of its sheath 0.25 s after a unit triggers it
            int state = Convert.ToInt32(ImpalerState.GetValue(s));
            strikeIn.Add(state < 2 || state > 5 ? 0.25f : state == 2 ? 0.25f - (float)ImpalerTimer.GetValue(s) : 0f);
        }
        foreach (SawBlade b in blades)
        {
            if (b == null || b.isDead || b.hidden || !b.gameObject.activeInHierarchy || (bool)BladeOff.GetValue(b)) continue;
            bladeAt.Add(new Vector2(b.X, b.Y));
            for (int c = Cell(b.X) - 2; c <= Cell(b.X) + 2; c++)
            {
                for (int r = Cell(b.Y) - 2; r <= Cell(b.Y) + 2; r++)
                {
                    if (Sawn(c * 16f, r * 16f - 8f, 3f)) deadly.Add(Key(c, r));
                }
            }
        }
        // The game swaps the bro for a freed one, with no press, once their feet are within 12 px both ways
        freedAt.Clear();
        cagedAt.Clear();
        int freed = 0;
        foreach (RescueBro m in HeroController.Instance.rescueBros)
        {
            if (m == null || !m.gameObject.activeSelf || m.rescueState != RescueBro.RescueState.Idle) continue;
            if (!m.freed) cagedAt.Add(new Vector2(m.X, m.Y));
            else if (Mathf.Abs(bro.X - m.X) >= 14f || Mathf.Abs(bro.Y - m.Y) >= 14f)
            {
                freedAt.Add(new Vector2(m.X, m.Y));
                freed = freed * 31 + Key(Cell(m.X), Cell(m.Y));
                for (int c = Cell(m.X - 14f); c <= Cell(m.X + 14f); c++)
                {
                    for (int r = Cell(m.Y - 14f); r <= Cell(m.Y + 22f); r++)
                    {
                        if (Mathf.Abs(c * 16f - m.X) < 14f && Mathf.Abs(r * 16f - 8f - m.Y) < 14f) deadly.Add(Key(c, r));
                    }
                }
            }
        }
        if (freed != freedKey) stale = true;
        freedKey = freed;
    }

    private static void Fill(HashSet<int> into, float x0, float y0, float x1, float y1)
    {
        for (int c = Cell(x0); c <= Cell(x1); c++)
        {
            for (int r = Cell(y0); r <= Cell(y1); r++) into.Add(Key(c, r));
        }
    }

    // SawBlade.Update's Map.HitUnits probes against a bro, by its feet
    private bool Sawn(float atX, float atY, float margin)
    {
        foreach (Vector2 b in bladeAt)
        {
            float dx = Mathf.Abs(atX - b.x) - margin, dy = atY - b.y;
            if (dx > 26f || dy < -29f - margin || dy > 13f + margin) continue;
            if ((dy > -23f - margin && dy < 9f + margin) || (dx < 16f && dy < -1f + margin) || (dx < 14f && dy > -11f - margin)) return true;
        }
        return false;
    }

    private int What(int c, int r)
    {
        if (r < 0) return 0;
        if (c < 0 || c >= Map.Width || r >= Map.Height) return SolidBit;
        if (cells == null || cells.Length != Map.Width * Map.Height)
        {
            cells = new byte[Map.Width * Map.Height];
            cellEpoch = new int[cells.Length];
        }
        int i = c * Map.Height + r;
        if (cellEpoch[i] == epoch) return cells[i];
        cellEpoch[i] = epoch;
        int k = Key(c, r);
        // A block of sand or skulls that breaks brings down the one below it
        Block block = Map.GetBlock(c, r);
        bool falls = block is SandBlock && Map.GetBlock(c, r + 1) is SandBlock && !Solid(c, r + 1);
        cells[i] = (byte)(((Map.IsBlockSolid(c, r) && !falls && !Map.IsBlockQuicksand(c, r)) || solid.Contains(k) ? SolidBit : 0) | (platform.Contains(k) ? PlatformBit : 0) | (block is LadderBlock && block.NotBroken() ? LadderBit : 0));
        return cells[i];
    }

    private bool Solid(int c, int r)
    {
        return (What(c, r) & SolidBit) != 0;
    }

    private bool Platform(int c, int r)
    {
        return (What(c, r) & PlatformBit) != 0;
    }

    private bool Ladder(int c, int r)
    {
        return (What(c, r) & LadderBit) != 0;
    }

    private bool Stand(int c, int r)
    {
        return r >= 1 && !Solid(c, r) && !Map.IsBlockQuicksand(c, r) && ((What(c, r - 1) & ~LadderBit) != 0 || (Ladder(c, r - 1) && (Ladder(c, r) || !Map.IsBlockLadder(c, r))));
    }

    private bool Feet(int c, int r)
    {
        return Stand(c, r) && ((What(c, r - 1) & ~LadderBit) != 0 || !Ladder(c, r));
    }

    private bool Grounded()
    {
        return bro.IsOnGround() && bro.actionState != ActionState.Jumping;
    }

    private State Read()
    {
        State s = new State();
        s.Dt = Mathf.Clamp(Time.deltaTime, 0.001f, 0.0334f);
        s.X = bro.X;
        s.Y = bro.Y;
        s.VX = bro.xI;
        s.VY = bro.yI;
        s.Blast = bro.xIBlast;
        s.JumpLeft = (float)JumpTime.GetValue(bro);
        s.DashM = (float)DashSpeed.GetValue(bro);
        s.Dash = bro.dashing;
        s.DelayedDash = (bool)Delayed.GetValue(bro);
        s.Drag = (bool)WallDrag.GetValue(bro);
        s.DragLeft = (float)WallDragTime.GetValue(bro);
        s.TouchL = (bool)TouchLeft.GetValue(bro);
        s.TouchR = (bool)TouchRight.GetValue(bro);
        s.Duck = (bool)Ducking.GetValue(bro);
        s.Air = !Grounded();
        s.WasJump = prev[Jump];
        s.WasDir = prev[Right] ? 1 : prev[Left] ? -1 : 0;
        s.WasSprint = prev[Sprint];
        s.SinceJump = clock - lastJump - 1;
        return s;
    }

    private void Step(ref State s, Press k)
    {
        float t = s.Dt, speed = bro.speed, lift = bro.jumpForce;
        int d = k.Dir;
        s.SinceJump++;
        if (k.Sprint && d != 0 && !s.Dash)
        {
            if (s.Air) s.DelayedDash = true;
            else
            {
                s.Dash = true;
                s.DashM = 1.33f;
                s.DelayedDash = false;
            }
        }
        if ((!k.Sprint && s.WasSprint) || (d == 0 && !s.Air)) s.Dash = false;
        if (!s.Dash && !s.Air) s.DashM = 1f;
        if (d != 0)
        {
            if (d != s.WasDir && s.VX * d < 10f) s.VX = 10f * d;
            bool fast = s.Dash && !s.Duck;
            float v = Mathf.Max(s.VX * d, 25f) + speed * (fast ? 4f : 2f) * t, max = speed * (fast ? s.DashM : 1f);
            if (v > max) v = max;
            else if (v < 50f) v += speed * 2.6f * t;
            s.VX = v * d;
        }
        else if (s.WasDir != 0) s.Dash = false;
        s.WallClimb = false;
        if (k.Jump)
        {
            if (s.Air && s.JumpLeft > 0f && s.VY < lift) s.VY = lift;
            if (!s.WasJump)
            {
                if (s.SinceJump > Span(3) && CanJump(ref s, d))
                {
                    s.VY = lift;
                    s.JumpLeft = bro.JUMP_TIME;
                    s.Air = true;
                    s.SinceJump = 0;
                }
                else if ((s.Drag && s.VY < 25f && d != 0) || (s.TouchL && d > 0) || (s.TouchR && d < 0))
                {
                    s.VY = lift;
                    s.JumpLeft = s.VX = 0f;
                    s.Air = true;
                    s.SinceJump = 0;
                }
            }
            else if (s.Drag)
            {
                s.WallClimb = true;
                if (s.VY < 5f) s.VY = 5f;
            }
        }
        float ground = GroundUnder(ref s);
        if (s.Air)
        {
            if (s.JumpLeft > 0f) s.JumpLeft = k.Jump ? s.JumpLeft - t : 0f;
            s.VY = Mathf.Max(s.VY - Gravity * t, bro.maxFallSpeed);
        }
        else if (s.Y > ground + 0.1f) s.Air = true;
        float dy = s.VY * t, head = s.Duck ? 13f : 18f;
        bool ceiling = false;
        if (s.VY >= 0f || s.Drag)
        {
            for (int side = -1; side <= 1; side += 2)
            {
                int c = Cell(s.X + side * 4f), r0 = Cell(s.Y + 1f), r = Solid(c, r0 + 1) ? r0 + 1 : r0 + 2;
                if (!Solid(c, r) || r * 16f - 8f >= s.Y + head + dy) continue;
                dy = r * 16f - 8f - head - s.Y;
                s.VY = s.JumpLeft = 0f;
                ceiling = true;
            }
        }
        float dx = (s.VX + s.Blast) * t;
        s.Blast *= 1f - t * 4f;
        bool dragged = s.Drag;
        s.TouchL = s.TouchR = s.Drag = false;
        s.DragLeft -= t;
        int cc = Cell(s.X), cr = Cell(s.Y + 8f);
        for (int side = -1; side <= 1; side += 2)
        {
            bool hit = false;
            for (int n = 0; n < 3 && !hit; n++)
            {
                float gap = (WallBeside(s.X, s.Y + (n == 0 ? (s.Duck ? 6f : 10f) : n == 1 ? (s.Duck ? 5f : 4f) : head - 3f), side) - (s.X + side * bro.HalfWidth)) * side;
                if (n < 2 && gap < 4f + dx * side)
                {
                    if (side < 0) s.TouchL = true;
                    else s.TouchR = true;
                }
                if (gap >= dx * side) continue;
                hit = true;
                bool slot = Solid(cc + side, cr - 1) && Solid(cc + side, cr + 1) && !Solid(cc + side, cr);
                if (n < 2 && s.Air && d == side)
                {
                    if (n == 1 || (WallBeside(s.X, s.Y + head - 6f, side) - s.X) * side > 21f)
                    {
                        // With nothing at head height the game lifts the bro onto the ledge
                        s.VY = 150f;
                        if (slot) s.Duck = true;
                    }
                    else if (bro.canWallClimb && (s.VY <= bro.maxWallClimbYI || s.WallClimb) && s.Y - ground > 6f)
                    {
                        s.Drag = true;
                        if (!dragged && s.VY < 0f) s.VY = dy = 0f;
                        if (!dragged || k.Jump) s.DragLeft = 0.2f;
                        if (s.DragLeft > 0f && !ceiling)
                        {
                            dy = Mathf.Max(dy, 0f);
                            s.VY = Mathf.Max(s.VY, 0f);
                        }
                        s.VY = Mathf.Max(s.VY, -40f);
                    }
                }
                else if (slot) s.Duck = true;
                s.VX = s.Blast = 0f;
                dx = gap * side;
            }
            if (hit) break;
        }
        s.X += dx;
        if (s.VY <= 0f && s.Y + dy <= ground)
        {
            if (s.Air)
            {
                s.Air = false;
                if (d != 0)
                {
                    if (s.VX != 0f) s.VX += s.VX > 0f ? 100f : -100f;
                    if (s.DelayedDash || s.Dash)
                    {
                        s.Dash = true;
                        s.DashM = 1.33f;
                        s.DelayedDash = false;
                    }
                }
                if (s.VY < -150f && spiked.Contains(Key(Cell(s.X), Cell(ground + 8f)))) s.Dead = true;
                s.VY = 0f;
            }
            dy = ground - s.Y;
        }
        s.Y += dy;
        if (!s.Air && d == 0) s.VX *= Mathf.Max(0f, 1f - t * 25f);
        if (!s.Air) s.Duck = Solid(Cell(s.X), Cell(s.Y + 19f)) || (d != 0 && !Solid(Cell(s.X) + d, Cell(s.Y + 8f)) && Solid(Cell(s.X + 8.5f * d), Cell(s.Y + 16.5f)));
        else if (s.Duck && !Solid(Cell(s.X), Cell(s.Y + 19f))) s.Duck = false;
        if (s.Y < 0f || Map.IsBlockQuicksand(s.X, s.Y + 1f) || (bladeAt.Count > 0 && Sawn(s.X, s.Y, 1.5f))) s.Dead = true;
        foreach (Vector2 f in freedAt)
        {
            if (Mathf.Abs(s.X - f.x) < 13f && Mathf.Abs(s.Y - f.y) < 13f) s.Dead = true;
        }
        // A foot within 10 px over a mine's block sets it off
        if (mined.Count > 0 && (mined.Contains(Key(Cell(s.X - 4f), Cell(s.Y - 11f))) || mined.Contains(Key(Cell(s.X + 4f), Cell(s.Y - 11f))))) s.Dead = true;
        float inStrike = 0f;
        for (int i = 0; i < strikes.Count; i++)
        {
            Rect z = strikes[i];
            if (s.X + 5f < z.xMin || s.X - 5f > z.xMax || s.Y + 18f < z.yMin || s.Y > z.yMax) continue;
            inStrike = s.UnderSpike + t;
            if (inStrike > strikeIn[i]) s.Dead = true;
        }
        s.UnderSpike = inStrike;
        s.WasJump = k.Jump;
        s.WasDir = d;
        s.WasSprint = k.Sprint;
    }

    private float GroundUnder(ref State s)
    {
        float ground = -200f;
        int top = Cell(s.Y - 0.1f), c1 = Cell(s.X + (s.VX < 0f ? 3f : 4f));
        for (int c = Cell(s.X - (s.VX > 0f ? 3f : 4f)); c <= c1; c++)
        {
            for (int i = top; i >= top - 4 && i >= 0; i--)
            {
                float at = i * 16f + 8f;
                if (at > s.Y + 8.1f || !(Solid(c, i) || (at <= s.Y + 4f && (Platform(c, i) || (Ladder(c, i) && !Map.IsBlockLadder(c, i + 1)))))) continue;
                ground = Mathf.Max(ground, at);
                break;
            }
        }
        return ground;
    }

    private float WallBeside(float atX, float atY, int side)
    {
        int r = Cell(atY), c = Cell(atX - side * 2f);
        return Solid(c + side, r) ? (c + side) * 16f - side * 8f : Solid(c + side * 2, r) ? (c + side * 2) * 16f - side * 8f : side * 1e6f;
    }

    // TestVanDammeAnim.CanJumpOffGround: ground within 2 px of the feet, or up to 13 px behind a running bro
    private bool CanJump(ref State s, int d)
    {
        for (int i = 0; i < 4; i++)
        {
            if (i == 3 && (d == 0 || (d > 0 ? s.TouchL : s.TouchR))) continue;
            int c = Cell(s.X + (i == 1 ? -3f : i == 2 ? 3f : i == 3 ? -13f * d : 0f));
            float high = s.Y + (i == 3 ? 12f : 14f), low = s.Y - (i == 3 ? 3f : 2f);
            for (int r = Cell(high) - 1; r >= 0 && r * 16f + 8f >= low; r--)
            {
                if (r * 16f + 8f <= high && (Solid(c, r) || Platform(c, r) || (Ladder(c, r) && !Map.IsBlockLadder(c, r + 1)))) return true;
            }
        }
        return false;
    }

    private Press Act(Plan p, int n, ref State s, int at)
    {
        Press k = new Press { Sprint = p.Sprint };
        if (!p.Track)
        {
            if (n < p.Back) return new Press { Dir = -p.Dir };
            n -= p.Back;
            if (n < p.Run)
            {
                k.Dir = p.Dir;
                return k;
            }
            Node to = route[p.Target];
            k.Dir = Toward(to.C * 16f, ref s);
            float up = to.R * 16f - 8f - s.Y;
            if (s.Air && s.JumpLeft > 0f && s.WasJump && up > -20f) k.Jump = true;
            if (s.Drag && up > -2f && s.VY < 25f && !s.WasJump && k.Dir != 0) k.Jump = true;
            if (p.Jump && n - p.Run < p.Hold) k.Jump = true;
            else if (p.Jump && p.Hold < Span(6) && !s.Drag) k.Jump = false;
            if (p.Jump && n == p.Run && k.Dir == 0) k.Dir = p.Dir;
            return k;
        }
        Node q = route[Mathf.Min(at + 1, route.Count - 1)];
        k.Dir = q.Mode == PathMoveMode.WallClimbLeft ? -1 : q.Mode == PathMoveMode.WallClimbRight ? 1 : Toward(q.C * 16f, ref s);
        if (q.R * 16f - 8f > s.Y + 1f || q.Mode == PathMoveMode.Jump) k.Jump = !s.Air ? !s.WasJump : s.WasJump ? s.JumpLeft > 0f : s.Drag && s.VY < 25f && k.Dir != 0;
        return k;
    }

    private static int Toward(float to, ref State s)
    {
        float dx = to - s.X;
        if (Mathf.Abs(dx) >= 4f) return dx > 0f ? 1 : -1;
        return s.Air && Mathf.Abs(s.VX) > 45f ? (s.VX > 0f ? -1 : 1) : 0;
    }

    private int Match(int c, int r, int from, bool near)
    {
        for (int i = from; i < route.Count; i++)
        {
            if (route[i].C == c && route[i].R == r) return i;
        }
        for (int i = route.Count - 1; near && i >= from; i--)
        {
            int dc = route[i].C - c, dr = route[i].R - r;
            if (Mathf.Abs(dc) <= 1 && Mathf.Abs(dr) <= 1 && route[i].Stand && (dr == 0 || (!Solid(c, r + dr) && !(dr < 0 && What(c, r - 1) != 0)))) return i;
        }
        return -1;
    }

    private float Eval(State s, Plan p, int n0, out int landed)
    {
        bool flown = s.Air;
        int at = cur, c0 = -1, r0 = -1;
        landed = -1;
        for (int i = 0; i < Span(100); i++)
        {
            Step(ref s, Act(p, n0 + i, ref s, at));
            if (s.Dead) return float.MaxValue;
            int c = Cell(s.X), r = Cell(s.Y + 8f);
            if (c != c0 || r != r0)
            {
                c0 = c;
                r0 = r;
                for (int j = at + 1; j < route.Count && j < at + 40; j++)
                {
                    if (route[j].C != c || route[j].R != r) continue;
                    at = j;
                    break;
                }
            }
            if (s.Air)
            {
                flown = true;
                continue;
            }
            if (!p.Track && n0 + i < p.Back + p.Run) continue;
            if (!flown && (p.Track ? i < Span(12) : i < Span(60) && Mathf.Abs(route[p.Target].C * 16f - s.X) >= 5f)) continue;
            p.Thin = Solid(c, r - 1) ? 0f : s.Y;
            landed = Match(c, r, cur, true);
            if (landed < 0) return route[cur].Left + 20f + i * 1.5f / rate;
            int side = s.X > c * 16f ? 1 : -1;
            float edge = Mathf.Abs(s.X - c * 16f) > 4f && !Stand(c + side, r) && !Solid(c + side, r) ? 0.6f : 0f;
            return route[landed].Left + Mathf.Abs(route[landed].C - c) + Mathf.Abs(route[landed].R - r) + edge + i * 1.2f / rate;
        }
        landed = at;
        return at == cur ? float.MaxValue : route[at].Left + 10f;
    }

    private bool Choose(State s, int a)
    {
        plan = null;
        planAt = 0;
        planFlown = s.Air;
        planScore = route[cur].Left + (s.Air && bro.attachedToZipline == null ? 30f : 5f);
        Try(s, new Plan { Track = true }, 0);
        Try(s, new Plan { Track = true, Sprint = true }, 0);
        List<int> targets = new List<int>();
        for (int m = a + 1; m < route.Count && m < a + 60 && targets.Count < 6; m++)
        {
            if (!Stand(route[m].C, route[m].R) || (Stand(route[m - 1].C, route[m - 1].R) && route[m - 1].R == route[m].R)) continue;
            if (targets.Count > 0 && Mathf.Abs(route[m].C - route[a].C) > 10) continue;
            targets.Add(m);
            if (m + 1 < route.Count && Stand(route[m + 1].C, route[m + 1].R) && route[m + 1].R == route[m].R) targets.Add(m + 1);
        }
        if (targets.Count == 0) targets.Add(route.Count - 1);
        foreach (int j in targets.OrderByDescending(m => m))
        {
            if (route[j].Left >= planScore) continue;
            int d = System.Math.Sign(route[j].C - route[a].C);
            foreach (bool sprint in new[] { false, true })
            {
                if (s.Air) Try(s, new Plan { Target = j, Dir = d, Sprint = sprint }, 0);
                for (int way = -1; way <= 1 && !s.Air; way += 2)
                {
                    if (d == -way) continue;
                    Try(s, new Plan { Target = j, Dir = way, Sprint = sprint }, 0);
                    int reach = Span(Mathf.CeilToInt(Mathf.Max(0f, (route[a].C * 16f - s.X) * way + 20f) / 3f) + 3);
                    for (int back = 0; back <= Span(sprint ? 24 : 8); back += Span(8))
                    {
                        State q = s;
                        for (int i = 0; i < back; i++) Step(ref q, new Press { Dir = -way });
                        for (int run = 0; run <= reach + back && !q.Dead; run += Span(1))
                        {
                            Try(q, new Plan { Target = j, Dir = way, Sprint = sprint, Back = back, Run = run, Jump = true, Hold = Span(6) }, back + run);
                            if (back == 0) Try(q, new Plan { Target = j, Dir = way, Sprint = sprint, Run = run, Jump = true, Hold = Span(sprint ? 3 : 1) }, run);
                            for (int i = 0; i < Span(1); i++) Step(ref q, new Press { Dir = way, Sprint = sprint });
                        }
                    }
                }
            }
        }
        return plan != null;
    }

    private void Try(State s, Plan p, int n)
    {
        int landed;
        float v = Eval(s, p, n, out landed) + n * 1.2f / rate + (p.Sprint ? 0.3f : 0f) + (p.Back > 0 ? 0.5f : 0f) + (p.Jump ? 0.2f : 0f);
        if (v >= planScore - 0.01f || (!planFlown && (landed < 0 || route[landed].Left > route[cur].Left - 0.4f))) return;
        planScore = v;
        plan = p;
    }

    private static Func<PathPoint, PathAgentCapabilities, IEnumerable<PathPoint>> accessible;
    private static List<PathPoint> gameOpen, gameClosed;

    private IEnumerable<PathPoint> Next(PathPoint p)
    {
        List<PathPoint> near;
        resident[SolidCells] = solid;
        try
        {
            near = accessible(p, Caps).ToList();
        }
        finally
        {
            resident[SolidCells] = null;
        }
        foreach (PathPoint n in near) yield return n;
        int c = p.collumn, r = p.row;
        if (Platform(c, r - 1) && !Solid(c, r - 1))
        {
            if (!Solid(c + 1, r)) yield return new PathPoint(new GridPoint(c + 1, r), p.gValue + 1f);
            if (!Solid(c - 1, r)) yield return new PathPoint(new GridPoint(c - 1, r), p.gValue + 1f);
        }
        foreach (PathPoint n in Lifts(p)) yield return n;
        if (mayDig)
        {
            foreach (PathPoint n in Digs(p)) yield return n;
        }
        if (p.moveMode != PathMoveMode.Normal || !Stand(c, r)) yield break;
        // The game's search takes no step up into an opening one cell high
        for (int d = -1; d <= 1; d += 2)
        {
            if (Solid(c + d, r) && !Solid(c + d, r + 1) && Solid(c + d, r + 2) && !Solid(c, r + 1)) yield return new PathPoint(new GridPoint(c + d, r + 1), p.gValue + 3f, PathMoveMode.Jump);
        }
        foreach (int[] l in Leaps(c, r))
            yield return new PathPoint(new GridPoint(l[0], l[1]), p.gValue + 2f + Mathf.Abs(l[0] - c) + 0.5f * Mathf.Abs(l[1] - r) + (l[3] == 1 ? 1.5f : 0f), l[2] == 0 ? PathMoveMode.Normal : l[2] < 0 ? PathMoveMode.WallClimbLeft : PathMoveMode.WallClimbRight);
    }

    private List<int[]> Leaps(int c, int r)
    {
        List<int[]> found;
        if (leaps.TryGetValue(Key(c, r), out found)) return found;
        leaps[Key(c, r)] = found = new List<int[]>();
        for (int d = -1; d <= 1; d += 2)
        {
            bool overMine = mined.Contains(Key(c + d, r - 1));
            if (Solid(c + d, r) || (Stand(c + d, r) && !overMine)) continue;
            float edge = overMine ? -10f : 12f;
            int run = 0;
            while (run < 4 && Stand(c - d * (run + 1), r)) run++;
            for (int sprint = 0; sprint < 2; sprint++)
            {
                for (int brake = 3; brake <= 40; brake += 3)
                {
                    State s = new State { Dt = 1f / rate, X = (c - d * run) * 16f - d * 4f, Y = r * 16f - 8f, DashM = 1f, SinceJump = Span(99) };
                    bool jumped = false;
                    for (int i = 0, a = 0; i < 3 * rate; i++)
                    {
                        if ((s.X - c * 16f) * d > edge || s.Air) jumped = true;
                        if (jumped) a++;
                        Step(ref s, new Press { Dir = a < Span(brake) ? d : Mathf.Abs(s.VX) > 45f ? -System.Math.Sign(s.VX) : 0, Sprint = sprint == 1, Jump = jumped && (s.SinceJump > Span(50) || s.JumpLeft > 0f) });
                        if (s.Dead) break;
                        if (!jumped || (s.Air && !s.Drag)) continue;
                        int nc = Cell(s.X), nr = Cell(s.Y + 8f), wall = s.Air ? d : 0;
                        if (Mathf.Abs(nc - c) >= 2 && (s.Air || Stand(nc, nr)) && !found.Any(f => f[0] == nc && f[1] == nr && f[2] == wall)) found.Add(new[] { nc, nr, wall, sprint });
                        break;
                    }
                }
            }
        }
        return found;
    }

    private IEnumerable<PathPoint> Lifts(PathPoint p)
    {
        foreach (Elevator cab in cabs)
        {
            if (cab == null || cab.isDead || cab is GiantElevator) continue;
            int cc = Cell(cab.X), stand = Cell(cab.Y + cab.elevatorBottom + 8f);
            if (Mathf.Abs(p.collumn - cc) > 1 || p.row != stand) continue;
            for (int way = 1; way >= -1; way -= 2)
            {
                // The stops Elevator.GoUpRPC and GoDownRPC choose, one per press
                float at = cab.Y, end = way > 0 ? (float)CabCeiling.GetValue(cab) - 48f : (float)CabFloor.GetValue(cab) + 40f;
                int row = Cell(cab.Y);
                for (int stop = 1; stop < 6 && (end - at) * way >= 0f; stop++)
                {
                    bool ledge = false;
                    do
                    {
                        at += way * 16f;
                        row += way;
                        for (int d = -2; d <= 2; d += 4) ledge |= Map.WasBlockOriginallySolid(cc + d, row - 1) && !Map.WasBlockOriginallySolid(cc + d, row);
                    }
                    while ((end - at) * way >= 0f && !ledge);
                    int to = stand + Mathf.RoundToInt((at - cab.Y) / 16f);
                    for (int d = -2; d <= 2; d += 4)
                    {
                        int r = Stand(cc + d, to) ? to : to + 1;
                        if (!Stand(cc + d, r) || Solid(cc + d, r + 1)) continue;
                        liftAt[Edge(p.collumn, p.row, cc + d, r)] = cab;
                        yield return new PathPoint(new GridPoint(cc + d, r), p.gValue + 6f + Mathf.Abs(to - stand) * 0.5f + stop * 2f);
                    }
                }
            }
        }
    }

    private IEnumerable<PathPoint> Digs(PathPoint p)
    {
        int c = p.collumn, r = p.row;
        if (What(c, r - 1) == 0) yield break;
        for (int d = -1; d <= 1; d += 2)
        {
            for (int up = 0; up <= 2 && (up == 0 || !Solid(c, r + up)); up++)
            {
                int row = r + up;
                float cost = DigCost(c + d, row);
                if (cost < 0f) continue;
                if (up < 2)
                {
                    digAt[Edge(c, r, c + d, row)] = Key(c + d, row);
                    yield return new PathPoint(new GridPoint(c + d, row), p.gValue + 6f + cost, up == 0 && What(c + d, row - 1) != 0 ? PathMoveMode.Normal : PathMoveMode.Jump);
                }
                // A block of earth above an opened one comes down with it
                if (DigCost(c + d, row + 1) < 0f || Solid(c + d, row + 2)) continue;
                digAt[Edge(c, r, c + d, row + 2)] = Key(c + d, row);
                yield return new PathPoint(new GridPoint(c + d, row + 2), p.gValue + 12f + cost, PathMoveMode.Jump);
            }
        }
    }

    private float DigCost(int c, int r)
    {
        if (c < 1 || r < 1 || c >= Map.Width - 1 || !Map.IsBlockSolid(c, r)) return -1f;
        Block k = Map.GetBlock(c, r);
        if (k == null || k.health > 60 || mined.Contains(Key(c, r)) || holding.Contains(Key(c, r))) return -1f;
        // Shots, or the floor lost under it, open a cage
        foreach (Vector2 m in cagedAt)
        {
            if (Mathf.Abs(c * 16f - m.x) < 72f && Mathf.Abs(r * 16f - m.y) < 56f) return -1f;
        }
        // A barrel above comes down, and one behind it is shot
        for (int i = c - 4; i <= c + 4; i++)
        {
            for (int j = r; j <= r + 3; j++)
            {
                if ((j == r || Mathf.Abs(i - c) <= 1) && Map.GetBlock(i, j) is BarrelBlock) return -1f;
            }
        }
        switch (k.groundType)
        {
            case GroundType.Earth: case GroundType.EarthTop: case GroundType.EarthMiddle: case GroundType.Sand: case GroundType.CaveEarth: case GroundType.HellEarth: case GroundType.DesertEarth: case GroundType.CityEarth:
            case GroundType.DesertSand: case GroundType.DesertCaveEarth: case GroundType.CaveRock: case GroundType.WoodenBlock: case GroundType.Brick: case GroundType.BrickTop:
                return 4f + k.health * 0.2f;
        }
        return -1f;
    }

    private bool Barred(PathPoint a, PathPoint b)
    {
        int k = Key(b.collumn, b.row);
        if (deadly.Contains(k) || Map.IsBlockQuicksand(b.collumn, b.row)) return true;
        if (spiked.Contains(k) && !(b.moveMode == PathMoveMode.Normal && b.row == a.row && Solid(a.collumn, a.row - 1))) return true;
        foreach (int[] x in bans)
        {
            if (Mathf.Abs(a.collumn - x[0]) <= 1 && a.row == x[1] && Mathf.Abs(b.collumn - x[2]) <= 1 && Mathf.Abs(b.row - x[3]) <= 1
                && System.Math.Sign(b.collumn - a.collumn) == System.Math.Sign(x[2] - x[0]) && System.Math.Sign(b.row - a.row) == System.Math.Sign(x[3] - x[1])) return true;
        }
        return false;
    }

    private List<PathPoint> Search(GridPoint from, out bool isFull)
    {
        isFull = false;
        if (accessible == null)
        {
            accessible = (Func<PathPoint, PathAgentCapabilities, IEnumerable<PathPoint>>)Delegate.CreateDelegate(typeof(Func<PathPoint, PathAgentCapabilities, IEnumerable<PathPoint>>), AccessTools.Method(typeof(PathfindingController), "GetAccessiblePoints"));
            gameOpen = (List<PathPoint>)AccessTools.Field(typeof(PathfindingController), "openSet").GetValue(null);
            gameClosed = (List<PathPoint>)AccessTools.Field(typeof(PathfindingController), "closedSet").GetValue(null);
        }
        Caps.canWallClimb = bro.canWallClimb;
        // GetAccessiblePoints drops cells the game's last search left in its static sets
        gameOpen.Clear();
        gameClosed.Clear();
        PathPoint start = new PathPoint(from, 0f), end = null;
        if (What(from.collumn, from.row - 1) == 0) start.moveMode = Solid(from.collumn + 1, from.row) ? PathMoveMode.WallClimbRight : Solid(from.collumn - 1, from.row) ? PathMoveMode.WallClimbLeft : PathMoveMode.Jump;
        start.fScore = start.fScoreHeuristic = Mathf.Abs(from.row - goalR) + Mathf.Abs(from.collumn - goalC);
        Func<PathPoint, long> key = p => ((long)Key(p.collumn, p.row) << 3) | (long)p.moveMode;
        List<PathPoint> queue = new List<PathPoint> { start }, seen = new List<PathPoint> { start };
        Dictionary<long, PathPoint> open = new Dictionary<long, PathPoint>();
        HashSet<long> closed = new HashSet<long>();
        open[key(start)] = start;
        while (queue.Count > 0)
        {
            PathPoint p = queue[queue.Count - 1], live;
            queue.RemoveAt(queue.Count - 1);
            if (!open.TryGetValue(key(p), out live) || !ReferenceEquals(live, p)) continue;
            if (p.collumn == goalC && p.row == goalR)
            {
                isFull = true;
                end = p;
                break;
            }
            open.Remove(key(p));
            closed.Add(key(p));
            foreach (PathPoint n in Next(p))
            {
                if (n.row <= 0 || n.collumn < 0 || n.collumn >= Map.Width || (!mayDig && solid.Contains(Key(n.collumn, n.row)))) continue;
                // Off a ladder's side only under room for the head
                if (n.collumn != p.collumn && n.row == p.row && Ladder(p.collumn, p.row) && (What(p.collumn, p.row - 1) & ~LadderBit) == 0 && Solid(n.collumn, n.row + 1)) continue;
                if (closed.Contains(key(n)) || Barred(p, n)) continue;
                n.previous = p;
                n.fScoreHeuristic = Mathf.Abs(n.row - goalR) + Mathf.Abs(n.collumn - goalC);
                n.fScore = n.gValue + n.fScoreHeuristic;
                if (open.TryGetValue(key(n), out live) && live.fScore <= n.fScore) continue;
                open[key(n)] = n;
                seen.Add(n);
                int low = 0, high = queue.Count;
                while (low < high)
                {
                    int middle = (low + high) / 2;
                    if (queue[middle].fScore > n.fScore) low = middle + 1;
                    else high = middle;
                }
                queue.Insert(low, n);
            }
        }
        if (!isFull) end = seen.Skip(1).Where(p => p.moveMode == PathMoveMode.Normal && p.previous.moveMode != PathMoveMode.Jump && What(p.collumn, p.row - 1) != 0).OrderBy(p => p.fScoreHeuristic).FirstOrDefault() ?? start;
        List<PathPoint> path = new List<PathPoint>();
        for (PathPoint p = end; p != null; p = p.previous) path.Add(p);
        path.Reverse();
        return path;
    }

    private void FindRoute(int row)
    {
        GridPoint from = new GridPoint(bro.collumn, row);
        // At a ledge the bro's feet can hold it from the next cell over
        if (What(from.collumn, from.row - 1) == 0 && bro.IsOnGround())
        {
            int side = bro.X > from.collumn * 16f ? 1 : -1;
            if (Stand(from.collumn + side, from.row)) from = new GridPoint(from.collumn + side, from.row);
            else if (Stand(from.collumn - side, from.row)) from = new GridPoint(from.collumn - side, from.row);
        }
        digAt.Clear();
        liftAt.Clear();
        leaps.Clear();
        digSince = 0;
        bool had = full;
        List<PathPoint> path = Search(from, out full);
        if (!full)
        {
            bool dugFull;
            holding.Clear();
            for (int r = 0; r < goalR; r++) holding.Add(Key(goalC, r));
            // Sand, skulls, bridges and roofs collapse with a block broken beside them, and a block comes down with the one under it
            List<int> loose = new List<int> { Key(goalC, goalR - 1) };
            for (int i = 0; i < loose.Count; i++)
            {
                int c = loose[i] >> 16, r = loose[i] & 0xffff;
                Block k = Map.GetBlock(c, r);
                if (!(k is SandBlock || k is BridgeBlock || k is RoofBlock) || !Solid(c, r)) continue;
                holding.Add(Key(c, r));
                for (int d = -1; d <= 1; d++)
                {
                    for (int q = d == 0 ? r - 1 : r; holding.Contains(Key(c + d, q)) || DigCost(c + d, q) >= 0f; q--) holding.Add(Key(c + d, q));
                }
                loose.AddRange(new[] { Key(c - 1, r), Key(c + 1, r), Key(c, r - 1), Key(c, r + 1) }.Except(loose));
            }
            mayDig = true;
            List<PathPoint> dug = Search(from, out dugFull);
            mayDig = false;
            if (dugFull || path.Count == 1 || dug[dug.Count - 1].fScoreHeuristic < path[path.Count - 1].fScoreHeuristic - 3f)
            {
                path = dug;
                full = dugFull;
            }
        }
        float cost = path[path.Count - 1].gValue + path[path.Count - 1].fScoreHeuristic;
        int kind = full ? 1 : 0;
        grown = Mathf.Max(route != null && had == full ? grown + Mathf.Min(0f, cost - route[cur].Left) : 0f, cost - nearest[kind]);
        if (cost > best[kind] + GrownCells)
        {
            best[kind] = stallLeft[kind] = cost;
            bestFrame = stallFrame = clock;
        }
        route = path.Select(p => new Node { C = p.collumn, R = p.row, Mode = p.moveMode, Left = cost - p.gValue, Stand = Stand(p.collumn, p.row), Solid = Solid(p.collumn, p.row), Floor = What(p.collumn, p.row - 1) != 0 }).ToList();
        cur = 0;
        plan = null;
        stale = false;
    }

    private bool Aim()
    {
        goalC = Cell(goalX);
        goalR = Cell(goalY + 4f);
        bool on = goalC >= 0 && goalC < Map.Width && goalR >= 1 && goalR < Map.Height;
        feet = on && Feet(goalC, goalR);
        Func<float, float, bool> struck = (px, py) => strikes.Any(z => px + 5f >= z.xMin && px - 5f <= z.xMax && py + 18f >= z.yMin && py <= z.yMax);
        bool kills = on && (deadly.Contains(Key(goalC, goalR)) || struck(goalX, goalY));
        if ((feet || (on && Ladder(goalC, goalR))) && !kills) return true;
        int bestC = -1, bestR = -1;
        float near = float.MaxValue;
        for (int c = 0; c < Map.Width; c++)
        {
            for (int r = 1; r < Map.Height; r++)
            {
                float dx = c * 16f - goalX, dy = r * 16f - 8f - goalY;
                if (dx * dx + dy * dy >= near || !Feet(c, r) || spiked.Contains(Key(c, r)) || deadly.Contains(Key(c, r)) || struck(c * 16f, r * 16f - 8f)) continue;
                near = dx * dx + dy * dy;
                bestC = c;
                bestR = r;
            }
        }
        float atX = bestC * 16f, atY = bestR * 16f - 8f;
        End("refused", "The point " + At(goalX, goalY) + " is " + (!on ? "off the map" : kills ? "in reach of a mine, a blade, an impaler or a freed bro" : Solid(goalC, goalR) ? "in solid ground" : Map.IsBlockQuicksand(goalC, goalR) || Map.IsBlockQuicksand(goalC, goalR - 1) ? "in quicksand" : "in the air") + ": drive to " + At(atX, atY) + ", the nearest place a bro can stand",
            "nearest", Place(atX, atY));
        return false;
    }

    private void Walk(float dx, float within)
    {
        if (Mathf.Abs(dx) > within) keys[dx > 0f ? Right : Left] = true;
    }

    private long EdgeAt(int i)
    {
        return i + 1 < route.Count ? Edge(route[i].C, route[i].R, route[i + 1].C, route[i + 1].R) : 0;
    }

    private bool Rung(int i)
    {
        if (i + 1 >= route.Count || route[i + 1].C != route[i].C) return false;
        Node to = route[i + 1];
        return to.R == route[i].R - 1 ? Ladder(to.C, to.R) : to.R == route[i].R + 1 && to.Mode == PathMoveMode.Normal && (Ladder(to.C, to.R) || Ladder(to.C, to.R - 1));
    }

    private void Begin(int a)
    {
        if (move != null || a + 1 >= route.Count) return;
        Node to = route[a + 1];
        move = new[] { route[a].C, route[a].R, to.C, to.R };
        moveLeft = route[a].Left;
        moveFlown = false;
        stallFrame = clock;
    }

    private bool ScreenHolds(int column)
    {
        // TestVanDammeAnim.ConstrainSpeedToSidesOfScreen
        float left = 0f, right = 0f, low = 0f, high = 0f;
        SetResolutionCamera.GetScreenExtents(ref left, ref right, ref low, ref high);
        int side = bro.X >= right - 8f ? 1 : bro.X <= left + 8f ? -1 : 0;
        if ((column * 16f - (side > 0 ? right - 8f : left + 8f)) * side > 0f)
        {
            Player other = HeroController.players.FirstOrDefault(p => p != null && p.playerNum != player && p.IsAliveAndSpawnedHero() && (side > 0 ? p.character.X < left + 24f : p.character.X > right - 24f));
            if (other != null)
            {
                End("blocked", "The screen's edge holds the bro at " + At(x, y) + ": the camera stays between it and player " + other.playerNum + "'s " + other.character.GetType().Name + " at " + At(other.character.X, other.character.Y));
                return true;
            }
        }
        return false;
    }

    private void Fail(bool ban)
    {
        if (move == null) return;
        string name = string.Join(",", move.Select(v => v.ToString()).ToArray());
        int tries;
        fails.TryGetValue(name, out tries);
        fails[name] = ++tries;
        failed = move.Concat(new[] { tries }).ToArray();
        if (ScreenHolds(move[2])) return;
        move = null;
        stale = true;
        if (tries < 2 && !ban) return;
        bans.Add(failed);
        best[0] = best[1] = stallLeft[0] = stallLeft[1] = float.MaxValue;
        bestFrame = clock;
    }

    private void Drive()
    {
        bool ladder = bro.actionState == ActionState.ClimbingLadder, ground = Grounded();
        if (bro.attachedToZipline == null && Mathf.Abs(bro.X - goalX) <= 8f && (feet ? ground && !ladder && bro.row == goalR && still && Mathf.Abs(bro.xI) < 5f : ladder && Mathf.Abs(bro.Y - goalY) <= 8f))
        {
            End(null, null);
            return;
        }
        goneFor = Feet(goalC, goalR) || Ladder(goalC, goalR) ? 0 : goneFor + 1;
        if (goneFor > FloorGoneSec * rate)
        {
            End("no-route", "Nothing holds a bro at " + At(goalX, goalY) + " any more: its floor is gone or a block fell on it");
            return;
        }
        if (goneFor > 0 && (ground || ladder)) return;
        if (cabs.Any(e => e != null && !e.isDead && (bool)CabMoving.GetValue(e) && Mathf.Abs(bro.X - e.X) < 24f && Mathf.Abs(bro.Y - (e.Y + e.elevatorBottom + 4f)) < 24f))
        {
            clock--;
            stale = true;
            return;
        }
        if (bro.actionState == ActionState.Hanging)
        {
            keys[Down] = true;
            return;
        }
        int c = bro.collumn, r = bro.row;
        if (bro.attachedToZipline != null)
        {
            clock--;
            while (r > 0 && What(c, r - 1) == 0) r--;
            if (r == 0) r = bro.row;
            if (route == null || stale || (!full && Match(c, r, 0, false) < 0) || (route.Count == 1 && frames % Span(10) == 0)) FindRoute(r);
            State z = Read();
            z.Air = true;
            z.VX = z.VY = 0f;
            z.Drag = false;
            // The line takes back a bro that falls within 6 px of it without Down held
            if (Choose(z, cur) && !prev[Down]) downUntil = frames + Span(plan.Thin > bro.Y - 24f ? 1 : 6);
            plan = null;
            return;
        }
        if (feet && ground && !ladder && r == goalR && Mathf.Abs(goalX - bro.X) <= 4f)
        {
            clock--;
            plan = null;
            return;
        }
        if (route != null)
        {
            if (full && cur >= route.Count - 1 && ground && (c != goalC || r != goalR)) stale = true;
            for (int i = cur; i < route.Count && !stale; i++) stale = Solid(route[i].C, route[i].R) != route[i].Solid || (What(route[i].C, route[i].R - 1) != 0) != route[i].Floor;
            int m = stale ? -1 : Match(c, r, cur, false);
            if (m > cur && (ground || ladder || m <= cur + 8)) cur = m;
            else if (m < 0 && !stale && ground && !(plan != null && planAt <= plan.Back) && Match(c, r, cur, true) < 0)
            {
                stale = true;
                Fail(false);
            }
        }
        if (done) return;
        if ((route == null || stale) && (ground || ladder)) FindRoute(r);
        if (route == null) return;

        float left = route[cur].Left;
        bool last = cur >= route.Count - 1;
        int kind = full ? 1 : 0;
        if (left < nearest[kind] - 0.5f)
        {
            nearFrame = clock;
            grown = 0f;
            failed = null;
        }
        nearest[kind] = Mathf.Min(nearest[kind], left);
        if (left < best[kind] - 0.9f)
        {
            best[kind] = left;
            bestFrame = clock;
        }
        if (left < stallLeft[kind] - 0.5f)
        {
            stallLeft[kind] = left;
            stallFrame = clock;
        }
        if (clock - bestFrame > NoProgressSec * rate && last && !full)
        {
            float endX = route[cur].C * 16f, endY = route[cur].R * 16f - 8f;
            End("no-route", "No route leads to " + At(goalX, goalY) + ": the nearest one ends at " + At(endX, endY) + ", " + left + " cells short", "routeEnd", Place(endX, endY));
            return;
        }
        if (clock - bestFrame > NoProgressSec * rate || (clock - nearFrame > (NoNearerSec + grown * SecPerCell) * rate && !last))
        {
            if (failed == null) End("blocked", "The bro got no nearer to the point from " + At(x, y));
            else End("blocked", "The bro got no nearer to the point: the move from " + At(failed[0] * 16f, failed[1] * 16f - 8f) + " to " + At(failed[2] * 16f, failed[3] * 16f - 8f) + (failed[4] > 1 ? " keeps failing" : " failed"),
                "move", new Newtonsoft.Json.Linq.JObject { ["from"] = Place(failed[0] * 16f, failed[1] * 16f - 8f), ["to"] = Place(failed[2] * 16f, failed[3] * 16f - 8f), ["tries"] = failed[4] });
            return;
        }
        if (digSince > 0) move = null;
        else if (!ground && !ladder)
        {
            Begin(cur);
            moveFlown = true;
        }
        else if (move != null && left < moveLeft - 0.4f) move = null;
        else if (move != null && moveFlown)
        {
            Fail(false);
            return;
        }
        int flat = cur;
        while (flat + 1 < route.Count && route[flat].Stand && route[flat + 1].Stand && route[flat].R == route[flat + 1].R && Mathf.Abs(route[flat].C - route[flat + 1].C) == 1 && route[flat + 1].Mode == PathMoveMode.Normal) flat++;
        int a = Mathf.Min(flat, cur + 5);
        long after = EdgeAt(a);
        bool walks = a > cur && (a - cur > 3 || a == route.Count - 1 || liftAt.ContainsKey(after) || digAt.ContainsKey(after) || Rung(a));
        if (digSince == 0 && clock - stallFrame > MoveSec * rate && !last && (ground || ladder || (bool)WallDrag.GetValue(bro)))
        {
            stallFrame = clock;
            if (walks && move == null)
            {
                if (ScreenHolds(route[cur + 1].C)) return;
            }
            else
            {
                Begin(flat);
                Fail(false);
                if (done) return;
            }
            stallLeft[0] = stallLeft[1] = float.MaxValue;
            FindRoute(r);
            return;
        }

        if (last)
        {
            plan = null;
            float dx = (full ? goalX : route[cur].C * 16f) - bro.X, dy = goalY - bro.Y;
            Walk(dx, 3f);
            if (!full) return;
            if (feet) keys[Solid(goalC, goalR - 1) ? Down : Jump] = ladder && !prev[Jump];
            else if (!ladder || dy > 3f) keys[Up] = true;
            else if (dy < -3f) keys[Down] = true;
            return;
        }
        // The top of a zipline's pole and the like lie off the grid
        if (ground && What(c, r - 1) == 0 && !Stand(c - 1, r) && !Stand(c + 1, r))
        {
            plan = null;
            keys[goalX > bro.X ? Right : Left] = true;
            return;
        }
        if (LiftStep(ground) || DigStep(ground) || LadderStep(c, r, ladder, ground))
        {
            plan = null;
            return;
        }

        Node next = route[cur + 1];
        if (ground && walks)
        {
            plan = null;
            Walk(next.C * 16f - bro.X, 0f);
            return;
        }
        if (ground && next.C == route[cur].C && next.R < route[cur].R && Mathf.Abs(bro.X - next.C * 16f) < 6f && !Solid(c, r - 1) && Platform(c, r - 1))
        {
            // Down drops the bro through a platform, and a hop breaks a closed hatch open
            plan = null;
            keys[Down] = ++downFor <= Span(6);
            keys[Jump] = !keys[Down] && !prev[Jump];
            if (keys[Jump]) downFor = 0;
            return;
        }
        State s = Read();
        if (plan != null)
        {
            int landed;
            float v = Eval(s, plan, planAt, out landed);
            if (v > planScore + 1.5f || (ground && planAt > (plan.Jump || planFlown ? plan.Back + plan.Run + Span(3) : Span(20)))) plan = null;
            else planScore = Mathf.Min(planScore, v + 0.3f);
        }
        Press k;
        if (plan == null && !Choose(s, a))
        {
            if (ground) Begin(a);
            k = Act(new Plan { Track = true }, 0, ref s, cur);
        }
        else
        {
            if (!ground) planFlown = true;
            k = Act(plan, planAt++, ref s, cur);
        }
        if (k.Dir != 0) keys[k.Dir > 0 ? Right : Left] = true;
        keys[Jump] = k.Jump;
        keys[Sprint] = k.Sprint;
    }

    private bool LadderStep(int c, int r, bool ladder, bool ground)
    {
        Node p = route[cur], q = route[cur + 1];
        float dx = q.C * 16f - bro.X;
        if (Rung(cur))
        {
            bool rise = q.R > p.R;
            if (rise && !ladder && !ground && !Ladder(c, r)) return false;
            Walk(dx, 3f);
            keys[rise ? Up : Down] = ladder || Mathf.Abs(dx) < 5f;
            return true;
        }
        if (!ladder) return false;
        Walk(dx, 2f);
        float top = q.R * 16f - 8f;
        if (bro.Y < top - 0.5f) keys[Up] = true;
        else keys[Down] = q.C == p.C || bro.Y > top + 6f;
        if (q.Mode == PathMoveMode.Jump && bro.Y >= top - 0.5f && !prev[Jump]) keys[Jump] = true;
        return true;
    }

    private bool LiftStep(bool ground)
    {
        Elevator cab;
        if (!liftAt.TryGetValue(EdgeAt(cur), out cab) || cab == null) return false;
        string way = route[cur + 1].R > route[cur].R ? "GoUp" : "GoDown";
        MobileSwitch at = cab.GetComponentsInChildren<MobileSwitch>().FirstOrDefault(w => w.methodName == way);
        float dx = Mathf.Clamp(at == null ? cab.X : at.transform.position.x - 3f, cab.X - 17f, cab.X + 17f) - bro.X;
        Walk(dx, 3f);
        if (Mathf.Abs(dx) <= 3f) keys[Melee] = ground && clock % Span(10) == 0;
        return true;
    }

    private bool DigStep(bool ground)
    {
        int k;
        Node p = route[cur];
        if (!digAt.TryGetValue(EdgeAt(cur), out k)) return false;
        int c = k >> 16, r = k & 0xffff, d = c > p.C ? 1 : -1;
        if (!Solid(c, r))
        {
            digSince = 0;
            stale = true;
            return false;
        }
        digging = true;
        if (digSince == 0) digSince = clock;
        if (clock - digSince > DigSec * rate)
        {
            digSince = 0;
            Begin(cur);
            Fail(true);
            return true;
        }
        // The wall's upper cells catch the head of a bro against it
        float dx = p.C * 16f - d * 3f - bro.X;
        bool faces = bro.transform.localScale.x < 0f == d < 0;
        if (ground && Mathf.Abs(dx) > (faces ? 6f : 3f)) Walk(dx, 0f);
        else if (!faces) Walk(d, 0f);
        else
        {
            keys[Fire] = bro.row == r;
            keys[Jump] = r > p.R && (ground ? !prev[Jump] : bro.yI > 0f && prev[Jump]);
        }
        return true;
    }

    private float ShotReach(int side, float max)
    {
        for (int i = 0; i * 16f <= max + 16f; i++)
        {
            int c = Cell(bro.X) + side * i;
            if (Solid(c, Cell(bro.Y + 8f))) return Mathf.Max(0f, (c * 16f - bro.X) * side - 8f);
        }
        return max;
    }

    private bool OpensCage(int side, bool shot)
    {
        foreach (Vector2 m in cagedAt)
        {
            float d = (m.x - bro.X) * side, gun = bro.Y + 8f;
            if (d >= -20f && d <= (shot ? 240f : 44f) && gun >= m.y - 20f && gun <= m.y + 52f && (!shot || d < 40f || ShotReach(side, d) >= d - 28f)) return true;
        }
        return false;
    }

    private void Fight(int side)
    {
        bool near = false, ahead = false;
        foreach (Unit u in Map.units)
        {
            if (u == null || u.health <= 0 || u.playerNum >= 0 || u.invulnerable || !u.IsEnemy || u is Animal) continue;
            float d = (u.X - bro.X) * side;
            if (d <= 0f || d > 205f) continue;
            if (d < 20f + u.width && Mathf.Abs(u.Y + u.height / 2f + 3f - bro.Y) < 16f + u.height) near = true;
            // Map.HitUnits' height test for a shot, which leaves 8 above the feet
            if (Mathf.Abs(u.Y + u.height / 2f - 4f - bro.Y) < 4f + u.height && ShotReach(side, d) >= d - 4f) ahead = true;
        }
        reachFor = near ? reachFor + 1 : 0;
        if (reachFor > 0 && (reachFor - 1) % Span(12) == 0)
        {
            keys[Melee] = true;
            return;
        }
        if (!ahead || (near && reachFor <= Span(24))) return;
        for (int i = 1; i <= 4; i++)
        {
            BarrelBlock keg = Map.GetBlock(bro.collumn + side * i, bro.row) as BarrelBlock;
            if (keg != null && !keg.Exploded) return;
        }
        keys[Fire] = true;
    }
