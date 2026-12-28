// #name Find Objects By Type
// #description Find all active instances of a type in the scene with key state info
// #tags inspection, debugging
// #args typeName: Type name to search for (e.g., "Mook", "TestVanDammeAnim", "Projectile")
// #args maxResults: Maximum results to return (default: 50)

public static class FindByType
{
    public static void Main()
    {
        var typeName = ScriptContext.GetArg("typeName");
        var maxStr = ScriptContext.GetArg("maxResults", "50");

        if (string.IsNullOrEmpty(typeName))
        {
            ScriptContext.Logger("Usage: provide typeName arg (e.g., typeName=Mook)");
            return;
        }

        int maxResults;
        if (!int.TryParse(maxStr, out maxResults))
            maxResults = 50;

        string refusal;
        var targetType = ReadPath.FindType(typeName, out refusal);
        if (targetType == null)
        {
            ScriptContext.Logger(refusal);
            var similar = ReadPath.TypesByName().Values.SelectMany(types => types).Concat(ReadPath.ScriptTypes()).Where(t => t.Name.Contains(typeName)).ToList();
            if (similar.Count == 0 || similar.Any(t => t.Name == typeName)) return;
            ScriptContext.Logger("Similar types:");
            foreach (var t in similar.Take(20))
                ScriptContext.Logger("  " + t.FullName);
            return;
        }

        if (!typeof(UnityEngine.Object).IsAssignableFrom(targetType))
        {
            ScriptContext.Logger(typeName + " is not a UnityEngine.Object subtype, cannot use FindObjectsOfType");
            return;
        }

        var objects = UnityEngine.Object.FindObjectsOfType(targetType);
        ScriptContext.Logger("Found " + objects.Length + " instances of " + targetType.FullName + ":");

        var count = 0;
        foreach (var obj in objects)
        {
            if (count >= maxResults)
            {
                ScriptContext.Logger("  ... and " + (objects.Length - maxResults) + " more");
                break;
            }

            var go = obj as GameObject;
            var comp = obj as Component;

            if (comp != null)
            {
                go = comp.gameObject;
            }

            if (go != null)
            {
                var pos = go.transform.position;
                var info = "  " + go.name + " (" + obj.GetType().Name + ")";
                info += " pos:(" + pos.x.ToString("F1") + ", " + pos.y.ToString("F1") + ")";
                info += go.activeSelf ? " [active]" : " [inactive]";

                if (obj is Unit)
                {
                    var unit = (Unit)obj;
                    info += " hp:" + unit.health;
                }

                ScriptContext.Logger(info);
            }
            else
            {
                ScriptContext.Logger("  " + obj.name + " (" + obj.GetType().Name + ")");
            }

            count++;
        }
    }

    // #include ReadPath
    // #include BroMakerIssues
}
