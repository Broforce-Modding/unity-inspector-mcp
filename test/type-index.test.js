import './support/session.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { line, member } from './support/csharp-member.js';
import { SCRIPT_COMPILER } from './support/script-compiler.js';

const { classSource } = await import('../lib/script-include.js');

const WALK = 'foreach (Type type in types)';

// Each copy stands for one script's nested ReadPath; Cut counts its listings and throws where the harness cuts its index walk, as the run-limit stop does
const copy = (name, source) => {
  const index = member(source, 'public static Dictionary<string, List<Type>> TypesByName(');
  assert.equal(index.split(WALK).length, 2, 'TypesByName walks each listing in one loop');
  return `public static class ${name}
{
${line(source, 'public const string SourceHash')}
${line(source, 'public const string TypeIndexSlot')}
${line(source, 'public const string AssemblyTypesSlot')}
${index.replace(WALK, 'foreach (Type type in Cut.Walk(assembly, types))')}
${member(source, 'private static Dictionary<System.Reflection.Assembly, Type[]> AssemblyTypes(')}
${member(source, 'private static List<Type> TypesNamed(')}
${member(source, 'private static Type[] TypesOf(').replace('TypesOf(', 'AllTypesOf(')}
    private static Type[] TypesOf(System.Reflection.Assembly assembly)
    {
        Cut.Listed.Add(assembly);
        return AllTypesOf(assembly);
    }

    public static int Found(Type type)
    {
        return TypesNamed(type.Name, new List<Type>()).Count(each => each == type);
    }
}
`;
};

const CUT = `public static class Cut
{
    public sealed class Stop : Exception { }
    public static System.Reflection.Assembly In;
    public static int At;
    public static int Walked;
    public static List<System.Reflection.Assembly> Listed = new List<System.Reflection.Assembly>();

    public static IEnumerable<Type> Walk(System.Reflection.Assembly assembly, Type[] types)
    {
        int n = 0;
        foreach (Type type in types)
        {
            if (assembly == In && n++ == At)
            {
                In = null;
                throw new Stop();
            }
            Walked++;
            yield return type;
        }
    }
}`;

const harness = (source) => `using System;
using System.Collections.Generic;
using System.Linq;
${SCRIPT_COMPILER}${CUT}
${copy('CopyA', source)}
${copy('CopyB', source)}
${copy('CopyC', source)}
public static class Harness
{
    public static void Main()
    {
        Type[] corlib = typeof(object).Assembly.GetTypes();
        Type late = corlib[corlib.Length - 1];
        // A walk's GetTypes can load another assembly, which the next walk takes in
        CopyA.Found(typeof(string));
        Console.WriteLine("first copy found: " + CopyA.Found(typeof(string)));
        Cut.Walked = 0;
        Cut.Listed.Clear();
        Console.WriteLine("second copy found: " + CopyB.Found(typeof(string)) + " walking " + Cut.Walked + " types, listing " + Cut.Listed.Count + " assemblies");
        AppDomain.CurrentDomain.SetData(CopyA.TypeIndexSlot, null);
        Cut.In = typeof(object).Assembly;
        Cut.At = 100;
        try
        {
            CopyC.Found(late);
            Console.WriteLine("stopped: no");
        }
        catch (Cut.Stop)
        {
            Console.WriteLine("stopped: yes");
        }
        Cut.Listed.Clear();
        Console.WriteLine("after the stop found: " + CopyC.Found(late) + " late, " + CopyC.Found(corlib[0]) + " early, listing " + Cut.Listed.Count + " assemblies");
    }
}
`;

const RESOLVE = 'public static Reader Resolve(string name, string of, string path, string pick, Type thisType';

const resolveBody = (source) => member(source, RESOLVE);

// Each copy lists the loaded types with the lines Resolve's derived-type search builds its universe with
const listingCopy = (name, source) => {
  const resolve = resolveBody(source);
  const from = resolve.indexOf('universe = new HashSet<Type>();');
  const to = resolve.indexOf('foreach (Type each in ScriptTypes())', from);
  assert.ok(from >= 0 && to > from, 'the universe listing in Resolve');
  return copy(name, source).replace(/\n}\n$/, `
    public static List<Type> Universe()
    {
        HashSet<Type> universe;
        ${resolve.slice(from, to).trim()}
        return universe.ToList();
    }
}
`);
};

const listingHarness = (source) => `using System;
using System.Collections.Generic;
using System.Linq;
${SCRIPT_COMPILER}${CUT}
${listingCopy('CopyA', source)}
${listingCopy('CopyB', source)}
public static class Harness
{
    private static List<Type> Fresh()
    {
        List<Type> types = new List<Type>();
        foreach (System.Reflection.Assembly assembly in AppDomain.CurrentDomain.GetAssemblies())
        {
            if (Unity_Inspector_Mod.ScriptCompiler.IsGenerated(assembly)) continue;
            Type[] own;
            try { own = assembly.GetTypes(); }
            catch (System.Reflection.ReflectionTypeLoadException ex) { own = ex.Types; }
            types.AddRange(own.Where(type => type != null));
        }
        return types;
    }

    public static void Main()
    {
        // A walk's GetTypes can load another assembly, which the next walk takes in
        CopyA.Universe();
        Console.WriteLine("first listing as a fresh one: " + CopyA.Universe().SequenceEqual(Fresh()));
        Cut.Walked = 0;
        Cut.Listed.Clear();
        List<Type> again = CopyA.Universe();
        List<Type> other = CopyB.Universe();
        Console.WriteLine("later listings walking " + Cut.Walked + " types, listing " + Cut.Listed.Count + " assemblies, as a fresh one: " + (again.SequenceEqual(Fresh()) && other.SequenceEqual(Fresh())));
        AppDomain.CurrentDomain.SetData(CopyA.TypeIndexSlot, null);
        Cut.In = typeof(object).Assembly;
        Cut.At = 100;
        try
        {
            CopyA.Universe();
            Console.WriteLine("stopped: no");
        }
        catch (Cut.Stop)
        {
            Console.WriteLine("stopped: yes");
        }
        Cut.Listed.Clear();
        Console.WriteLine("after the stop as a fresh one: " + CopyB.Universe().SequenceEqual(Fresh()) + ", listing " + Cut.Listed.Count + " assemblies");
    }
}
`;

const skip = ['mono', 'mcs'].every((tool) => spawnSync('which', [tool]).status === 0) ? false : 'needs mono and mcs';

test('every ReadPath copy finds a type through one index of the loaded types, which a walk the run-limit stop ends inside an assembly leaves to be finished from the same listing, never marked whole or holding a type twice', { skip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'type-index-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'harness.cs'), harness(classSource('ReadPath')));
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: dir, encoding: 'utf-8' });
    assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  run('mcs', ['-r:System.Core.dll', `-out:${join(dir, 'harness.exe')}`, join(dir, 'harness.cs')]);
  assert.deepEqual(run('mono', [join(dir, 'harness.exe')]).trim().split('\n'), [
    'first copy found: 1',
    'second copy found: 1 walking 0 types, listing 0 assemblies',
    'stopped: yes',
    'after the stop found: 1 late, 1 early, listing 0 assemblies',
  ]);
});

test('the derived-type search in Resolve lists the loaded types as a fresh listing does, listing and walking each assembly once from any copy, and completes after the run-limit stop cuts its index walk short', { skip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'type-listing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'harness.cs'), listingHarness(classSource('ReadPath')));
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: dir, encoding: 'utf-8' });
    assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  run('mcs', ['-r:System.Core.dll', `-out:${join(dir, 'harness.exe')}`, join(dir, 'harness.cs')]);
  assert.deepEqual(run('mono', [join(dir, 'harness.exe')]).trim().split('\n'), [
    'first listing as a fresh one: True',
    'later listings walking 0 types, listing 0 assemblies, as a fresh one: True',
    'stopped: yes',
    'after the stop as a fresh one: True, listing 0 assemblies',
  ]);
});

test('the derived-type search in Resolve takes the loaded types from the shared type index, never a listing of its own', () => {
  const resolve = resolveBody(classSource('ReadPath'));
  assert.match(resolve, /TypesByName\(\);/);
  assert.doesNotMatch(resolve, /TypesOf\(|GetTypes\(/);
});
