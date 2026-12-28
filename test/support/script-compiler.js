export const SCRIPT_COMPILER = `namespace Unity_Inspector_Mod
{
    public static class ScriptCompiler
    {
        public static bool IsGenerated(System.Reflection.Assembly assembly) { return assembly.GetName().Name == "Scripted"; }
        internal static System.Type[] LatestEvalTypes() { return new System.Type[0]; }
    }
    public static class ScriptManager
    {
        internal static System.Collections.Generic.List<System.Reflection.Assembly> LoadedScriptAssemblies(string exceptName) { return new System.Collections.Generic.List<System.Reflection.Assembly>(); }
    }
}
`;
