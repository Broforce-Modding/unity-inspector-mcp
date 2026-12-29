    private static readonly Dictionary<int, int> presses = new Dictionary<int, int>();

    public static void Install(Harmony harmony)
    {
        presses.Clear();
        foreach (string read in new[] { "GetKey", "GetKeyDown", "GetKeyUp" })
            harmony.Patch(AccessTools.Method(typeof(Input), read, new[] { typeof(KeyCode) }), postfix: new HarmonyMethod(typeof(KeyPress), read == "GetKeyUp" ? "Up" : "Down") { priority = Priority.Last });
    }

    public static void Press(KeyCode key)
    {
        int frame;
        if (presses.TryGetValue((int)key, out frame) && frame >= Time.frameCount) throw new InvalidOperationException("KeyPress: " + key + " is still down");
        presses[(int)key] = Time.frameCount + 1;
    }

    private static void Down(KeyCode key, ref bool __result)
    {
        int frame;
        if (!__result && presses.TryGetValue((int)key, out frame)) __result = Time.frameCount == frame;
    }

    private static void Up(KeyCode key, ref bool __result)
    {
        int frame;
        if (!__result && presses.TryGetValue((int)key, out frame)) __result = Time.frameCount == frame + 1;
    }
