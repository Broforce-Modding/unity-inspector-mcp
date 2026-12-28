    private static readonly Dictionary<int, int[]> named = new Dictionary<int, int[]>
    {
        { (int)KeyCode.Backspace, new[] { 0xFF08, 0x08 } }, { (int)KeyCode.Tab, new[] { 0xFF09, 0x09 } }, { (int)KeyCode.Return, new[] { 0xFF0D, 0x0D } },
        { (int)KeyCode.Escape, new[] { 0xFF1B, 0x1B } }, { (int)KeyCode.Delete, new[] { 0xFFFF, 0x2E } }, { (int)KeyCode.Insert, new[] { 0xFF63, 0x2D } },
        { (int)KeyCode.UpArrow, new[] { 0xFF52, 0x26 } }, { (int)KeyCode.DownArrow, new[] { 0xFF54, 0x28 } }, { (int)KeyCode.LeftArrow, new[] { 0xFF51, 0x25 } },
        { (int)KeyCode.RightArrow, new[] { 0xFF53, 0x27 } }, { (int)KeyCode.Home, new[] { 0xFF50, 0x24 } }, { (int)KeyCode.End, new[] { 0xFF57, 0x23 } },
        { (int)KeyCode.PageUp, new[] { 0xFF55, 0x21 } }, { (int)KeyCode.PageDown, new[] { 0xFF56, 0x22 } },
    };
    private static readonly Queue<IEnumerator<int>> steps = new Queue<IEnumerator<int>>();
    private static readonly List<int> heldButtons = new List<int>(), heldKeys = new List<int>();
    private static IEnumerator<int> current;
    private static string failure = "OsInput is not open";
    private static bool windows;
    private static IntPtr display, window;
    private static Action close;
    private static Host host;

    public static string Status { get { return failure != null ? "failed: " + failure : current != null || steps.Count > 0 ? "running" : "done"; } }

    public static void Open()
    {
        if (host != null) throw new InvalidOperationException("OsInput is already open");
        failure = "OsInput is not open";
        steps.Clear();
        current = null;
        window = IntPtr.Zero;
        int id = System.Diagnostics.Process.GetCurrentProcess().Id;
        System.IO.DirectoryInfo instance = System.IO.Directory.GetParent(System.IO.Directory.GetCurrentDirectory());
        string pidFile = instance == null ? null : System.IO.Path.Combine(instance.FullName, "game.pid");
        if (!System.IO.File.Exists(pidFile) || System.IO.File.ReadAllText(pidFile).Split()[0] != id.ToString())
            throw new InvalidOperationException("OsInput sends input only to an instance, and this game was not started as one by the configured launcher");
        windows = Application.platform == RuntimePlatform.WindowsPlayer;
        if (windows)
        {
            const string bios = @"HKEY_LOCAL_MACHINE\HARDWARE\DESCRIPTION\System\BIOS";
            string machine = Microsoft.Win32.Registry.GetValue(bios, "SystemManufacturer", "") + " " + Microsoft.Win32.Registry.GetValue(bios, "SystemProductName", "");
            if (!new[] { "VMware", "QEMU", "VirtualBox", "Virtual Machine" }.Any(machine.Contains))
                throw new InvalidOperationException("OsInput sends input on Windows only in a virtual machine, and this one is " + machine);
            FindWindow(id);
        }
        else OpenDisplay();
        GameObject holder = new GameObject("OsInput") { tag = "Unpausable" };
        UnityEngine.Object.DontDestroyOnLoad(holder);
        ScriptContext.GameObjects.Add(holder);
        host = holder.AddComponent<Host>();
        failure = null;
    }

    public static void Move(float x, float y) { Add(Moving(Mathf.RoundToInt(x), Mathf.RoundToInt(y))); }
    public static void Press(int button = 0) { Add(Pressing(button)); }
    public static void Release(int button = 0) { Add(Releasing(button)); }
    public static void Click(float x, float y, int button = 0) { Move(x, y); Press(button); Release(button); }
    public static void Wheel(int notches) { Add(Turning(notches)); }
    public static void Tap(KeyCode key, float seconds = 0.1f) { if (failure == null) Add(Tapping(CodeOf(key), seconds)); }

    public static void Type(string text)
    {
        if (failure != null) return;
        text.Select(c =>
        {
            bool shift;
            int code = CodeOf(c, out shift);
            return Stroking(code, shift);
        }).ToList().ForEach(Add);
    }

    private class Host : MonoBehaviour
    {
        void Update()
        {
            if (current == null && steps.Count > 0) current = steps.Dequeue();
            if (current == null) return;
            try { if (!current.MoveNext()) current = null; }
            catch (Exception e)
            {
                failure = e.Message;
                steps.Clear();
                current = null;
                LetGo();
            }
        }

        void OnDestroy()
        {
            LetGo();
            close();
        }
    }

    private static void Add(IEnumerator<int> step)
    {
        if (failure == null) steps.Enqueue(step);
    }

    private static void LetGo()
    {
        foreach (int button in heldButtons.ToArray()) Button(button, false);
        foreach (int code in heldKeys.ToArray()) Key(code, false);
    }

    private static IEnumerable<int> Until(Func<bool> done, float seconds, string otherwise)
    {
        float end = Time.realtimeSinceStartup + seconds;
        int frame = Time.frameCount + Mathf.CeilToInt(seconds * 30f);
        while (!done())
        {
            if (Time.realtimeSinceStartup >= end && Time.frameCount >= frame)
            {
                if (otherwise != null) throw new TimeoutException(otherwise);
                yield break;
            }
            yield return 0;
        }
    }

    private static IEnumerable<int> Wait(float seconds) { return Until(() => false, seconds, null); }

    private static IEnumerable<int> Front(bool underPointer)
    {
        return Until(() => !windows || InFront(underPointer), 3f, "another window stays in front of the game's");
    }

    private static IEnumerator<int> Moving(int x, int y)
    {
        foreach (int f in Front(false)) yield return f;
        // A move to where the pointer already is sends the game nothing
        MovePointer(x + 1, y);
        MovePointer(x, y);
        foreach (int f in Until(() => Mathf.Abs(Input.mousePosition.x - x) <= 1.5f && Mathf.Abs(Screen.height - Input.mousePosition.y - y) <= 1.5f, 5f, "the game does not read the pointer at " + x + "," + y + " after a move there")) yield return f;
        foreach (int f in Wait(0.08f)) yield return f;
    }

    private static IEnumerator<int> Pressing(int button)
    {
        foreach (int f in Front(true)) yield return f;
        Button(button, true);
        foreach (int f in Until(() => Input.GetMouseButton(button), 3f, "the game never read mouse button " + button + " down")) yield return f;
        foreach (int f in Wait(0.05f)) yield return f;
    }

    private static IEnumerator<int> Releasing(int button)
    {
        Button(button, false);
        foreach (int f in Until(() => !Input.GetMouseButton(button), 3f, "the game never read mouse button " + button + " up")) yield return f;
        foreach (int f in Wait(0.1f)) yield return f;
    }

    private static IEnumerator<int> Turning(int notches)
    {
        for (int i = 0; i < Mathf.Abs(notches); i++)
        {
            foreach (int f in Front(true)) yield return f;
            if (windows) Send(new INPUT { MouseFlags = 0x0800, Wheel = notches > 0 ? 120 : -120 }, true);
            else
            {
                XButton(notches > 0 ? 4u : 5u, true);
                XButton(notches > 0 ? 4u : 5u, false);
            }
            foreach (int f in Wait(0.08f)) yield return f;
        }
    }

    private static IEnumerator<int> Tapping(int code, float seconds)
    {
        foreach (int f in Front(false)) yield return f;
        Key(code, true);
        foreach (int f in Wait(seconds)) yield return f;
        Key(code, false);
        foreach (int f in Wait(0.08f)) yield return f;
    }

    // Down and up in one frame: a key held over a long frame repeats itself into the text
    private static IEnumerator<int> Stroking(int code, bool shift)
    {
        foreach (int f in Front(false)) yield return f;
        if (shift) Shift(true);
        Key(code, true);
        Key(code, false);
        if (shift) Shift(false);
        foreach (int f in Wait(0.08f)) yield return f;
    }

    private static int CodeOf(KeyCode key)
    {
        int[] codes;
        bool shift;
        if (!named.TryGetValue((int)key, out codes) && (int)key < 128) return CodeOf((char)key, out shift);
        int code = codes == null ? 0 : windows ? codes[1] : XCodeOf(codes[0], out shift);
        if (code == 0) throw new ArgumentException("OsInput has no key for " + key);
        return code;
    }

    private static int CodeOf(char c, out bool shift)
    {
        int code = windows ? WindowsCodeOf(c, out shift) : XCodeOf(c, out shift);
        if (code == 0) throw new ArgumentException("OsInput has no key for character " + (int)c);
        return code;
    }

    private static int WindowsCodeOf(char c, out bool shift)
    {
        short scan = VkKeyScan(c);
        shift = (scan & 0x100) != 0;
        return (scan & 0x600) == 0 ? scan & 0xFF : 0;
    }

    // The main keys have the lowest codes, and the game may read no text from a later key of the same symbol
    private static int XCodeOf(int symbol, out bool shift)
    {
        IntPtr keysym = new IntPtr(symbol);
        int code = Enumerable.Range(8, 248).FirstOrDefault(k => XKeycodeToKeysym(display, (byte)k, 0) == keysym || XKeycodeToKeysym(display, (byte)k, 1) == keysym);
        shift = XKeycodeToKeysym(display, (byte)code, 0) != keysym;
        return code;
    }

    private static void Button(int button, bool down)
    {
        heldButtons.Remove(button);
        if (down) heldButtons.Add(button);
        if (windows) Send(new INPUT { MouseFlags = (down ? 2u : 4u) << (2 * button) }, down);
        else XButton(button == 0 ? 1u : button == 1 ? 3u : 2u, down);
    }

    private static void Key(int code, bool down)
    {
        heldKeys.Remove(code);
        if (down) heldKeys.Add(code);
        if (windows) WindowsKey(code, down);
        else XKey(code, down);
    }

    // Mono looks up every import a method calls as it compiles the method, so none calls both systems'
    private static void WindowsKey(int code, bool down)
    {
        bool extended = code >= 0x21 && code <= 0x2E;
        // Unity tells left Shift from right by the scan code
        Send(new INPUT { Type = 1, Key = (ushort)code, Scan = (ushort)MapVirtualKey((uint)code, 0), KeyFlags = (extended ? 1u : 0u) | (down ? 0u : 2u) }, down);
    }

    private static void XKey(int code, bool down)
    {
        XTestFakeKeyEvent(display, (uint)code, down, IntPtr.Zero);
        XFlush(display);
    }

    private static void XButton(uint button, bool down)
    {
        XTestFakeButtonEvent(display, button, down, IntPtr.Zero);
        XFlush(display);
    }

    private static void Shift(bool down)
    {
        if (windows) Key(0xA0, down);
        else XShift(down);
    }

    // Xwayland's keyboard state ignores a Shift pressed through XTest
    private static void XShift(bool down)
    {
        XkbLockModifiers(display, 0x100, 1, down ? 1u : 0u);
        XFlush(display);
    }

    private static void MovePointer(int x, int y)
    {
        if (windows) WindowsPointer(x, y);
        else XPointer(x, y);
    }

    private static void XPointer(int x, int y)
    {
        XTestFakeMotionEvent(display, -1, x, y, IntPtr.Zero);
        XFlush(display);
    }

    private static void WindowsPointer(int x, int y)
    {
        POINT p = new POINT { X = x, Y = y };
        ClientToScreen(window, ref p);
        if (!SetCursorPos(p.X, p.Y)) throw new InvalidOperationException("Windows refused to move the pointer");
        Send(new INPUT { MouseFlags = 1 }, true);
    }

    private static void OpenDisplay()
    {
        display = XOpenDisplay(null);
        if (display == IntPtr.Zero) throw new InvalidOperationException("OsInput could not open the game's X display");
        int[] peer = new int[3];
        int size = 12;
        getsockopt(XConnectionNumber(display), 1, 17, peer, ref size);
        string file = "/proc/" + peer[0] + "/cmdline";
        string[] server = System.IO.File.Exists(file) ? System.IO.File.ReadAllText(file).Split('\0') : new[] { "" };
        string name = System.IO.Path.GetFileName(server[0]);
        close = () => XCloseDisplay(display);
        if (name == "Xvfb" || name == "kwin_wayland" && server.Contains("--virtual")) return;
        XCloseDisplay(display);
        throw new InvalidOperationException("OsInput sends input only on a headless display, Xvfb or KWin's --virtual, and this game's is served by " + (name == "" ? "an unknown process" : name));
    }

    private static void FindWindow(int id)
    {
        uint pid = 0;
        do
        {
            window = FindWindowEx(IntPtr.Zero, window, "UnityWndClass", null);
            if (window == IntPtr.Zero) throw new InvalidOperationException("OsInput found no visible window of the game");
            GetWindowThreadProcessId(window, out pid);
        }
        while (pid != id || !IsWindowVisible(window));
        close = () => SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, 0x13);
    }

    private static bool InFront(bool underPointer)
    {
        SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, 0x43);
        IntPtr front = GetForegroundWindow();
        if (front != window)
        {
            uint pid, mine = GetCurrentThreadId(), theirs = GetWindowThreadProcessId(front, out pid);
            // Windows lets only the foreground's own input thread hand the foreground over
            bool joined = theirs != 0 && theirs != mine && AttachThreadInput(theirs, mine, true);
            BringWindowToTop(window);
            SetForegroundWindow(window);
            if (joined) AttachThreadInput(theirs, mine, false);
        }
        POINT p;
        GetCursorPos(out p);
        return GetForegroundWindow() == window && (!underPointer || GetAncestor(WindowFromPoint(p), 2) == window);
    }

    private static void Send(INPUT input, bool must)
    {
        if (SendInput(1, ref input, System.Runtime.InteropServices.Marshal.SizeOf(typeof(INPUT))) != 1 && must) throw new InvalidOperationException("Windows refused the input");
    }

    private struct POINT { public int X, Y; }

    // Windows' INPUT in a 64-bit process, the mouse and key members sharing their bytes
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Explicit)]
    private struct INPUT
    {
        [System.Runtime.InteropServices.FieldOffset(0)] public uint Type;
        [System.Runtime.InteropServices.FieldOffset(8)] public ushort Key;
        [System.Runtime.InteropServices.FieldOffset(10)] public ushort Scan;
        [System.Runtime.InteropServices.FieldOffset(12)] public uint KeyFlags;
        [System.Runtime.InteropServices.FieldOffset(16)] public int Wheel;
        [System.Runtime.InteropServices.FieldOffset(20)] public uint MouseFlags;
        [System.Runtime.InteropServices.FieldOffset(32)] public long Extra;
    }

    [System.Runtime.InteropServices.DllImport("libc.so.6")] private static extern int getsockopt(int socket, int level, int option, [System.Runtime.InteropServices.In, System.Runtime.InteropServices.Out] int[] value, ref int size);
    [System.Runtime.InteropServices.DllImport("libX11.so.6")] private static extern IntPtr XOpenDisplay(string name);
    [System.Runtime.InteropServices.DllImport("libX11.so.6")] private static extern int XCloseDisplay(IntPtr d);
    [System.Runtime.InteropServices.DllImport("libX11.so.6")] private static extern int XConnectionNumber(IntPtr d);
    [System.Runtime.InteropServices.DllImport("libX11.so.6")] private static extern int XFlush(IntPtr d);
    [System.Runtime.InteropServices.DllImport("libX11.so.6")] private static extern IntPtr XKeycodeToKeysym(IntPtr d, byte code, int index);
    [System.Runtime.InteropServices.DllImport("libX11.so.6")] private static extern bool XkbLockModifiers(IntPtr d, uint device, uint affect, uint values);
    [System.Runtime.InteropServices.DllImport("libXtst.so.6")] private static extern int XTestFakeMotionEvent(IntPtr d, int screen, int x, int y, IntPtr delay);
    [System.Runtime.InteropServices.DllImport("libXtst.so.6")] private static extern int XTestFakeButtonEvent(IntPtr d, uint button, bool down, IntPtr delay);
    [System.Runtime.InteropServices.DllImport("libXtst.so.6")] private static extern int XTestFakeKeyEvent(IntPtr d, uint code, bool down, IntPtr delay);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern uint SendInput(uint count, ref INPUT input, int size);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT p);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string type, string title);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr h);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr h);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT p);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [System.Runtime.InteropServices.DllImport("user32.dll")] private static extern uint MapVirtualKey(uint code, uint type);
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)] private static extern short VkKeyScan(char c);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
