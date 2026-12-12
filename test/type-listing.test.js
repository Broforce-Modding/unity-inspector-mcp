import './support/session.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { line, member } from './support/csharp-member.js';

const { readScriptSource } = await import('../lib/script-library.js');
const { classSource } = await import('../lib/script-include.js');

const SLOT_SCRIPTS = ['find-by-type', 'trace-method-calls', 'spawn-capture', 'dump-harmony-patches', 'scenario-level-run'];

const counted = async (script, name) => {
  const found = member((await readScriptSource(script)).source, 'static Type FindType(');
  assert.equal(found.split('assembly.GetTypes()').length, 2, `${script}'s FindType lists types in one place`);
  return `public static class ${name}
{
${found.replace(/^ {4}\w+ static Type FindType\(/m, '    public static Type FindType(').replace('assembly.GetTypes()', 'Listing.Of(assembly)')}
}
`;
};

const readPathCopy = (source) => `public static class PathCopy
{
${line(source, 'public const string SourceHash')}
${line(source, 'public const string TypeIndexSlot')}
${line(source, 'public const string AssemblyTypesSlot')}
${member(source, 'private static Dictionary<string, List<Type>> TypesByName(')}
${member(source, 'private static Dictionary<System.Reflection.Assembly, Type[]> AssemblyTypes(')}
${member(source, 'private static List<Type> TypesNamed(')}
${member(source, 'private static Type[] TypesOf(').replace('assembly.GetTypes()', 'Listing.Of(assembly)')}
    public static int Found(string name)
    {
        return TypesNamed(name, new List<Type>()).Count;
    }
}
`;

const levelSeedCopy = (source) => `public static class SeedCopy
{
${[...source.matchAll(/^ {4}public const string \w+ = "[^"]*";$/gm)].map((m) => m[0]).join('\n')}
${member(source, 'static List<Type> TypesOf(').replace(/^ {4}\w+ static List<Type> TypesOf\(/m, '    public static List<Type> TypesOf(').replace('assembly.GetTypes()', 'Listing.Of(assembly)')}
}
`;

const harness = async () => `using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
public static class Listing
{
    public static Dictionary<Assembly, int> Counts = new Dictionary<Assembly, int>();
    public static Type[] Of(Assembly assembly)
    {
        int n;
        Counts.TryGetValue(assembly, out n);
        Counts[assembly] = n + 1;
        return assembly.GetTypes();
    }
}
${await counted('trace-method-calls', 'TraceCopy')}
${await counted('spawn-capture', 'SpawnCopy')}
${readPathCopy(classSource('ReadPath'))}
${levelSeedCopy(classSource('LevelSeed'))}
public static class Harness
{
    public static void Main(string[] args)
    {
        Assembly broken = Assembly.LoadFrom(args[0]);
        AssemblyBuilder builder = AppDomain.CurrentDomain.DefineDynamicAssembly(new AssemblyName("Scripted"), AssemblyBuilderAccess.Run);
        builder.DefineDynamicModule("Scripted").DefineType("Scripted").CreateType();
        string refusal;
        var callers = new Dictionary<string, Func<string>>
        {
            { "trace", () => TraceCopy.FindType("Loose", out refusal) == null ? refusal : "found" },
            { "spawn", () => SpawnCopy.FindType("Loose", out refusal) == null ? refusal : "found" },
            { "readpath", () => "found " + PathCopy.Found("Loose") },
            { "seed", () => "found " + AppDomain.CurrentDomain.GetAssemblies().Sum(assembly => SeedCopy.TypesOf(assembly).Count(type => type.Name == "Loose")) },
        };
        Dictionary<Assembly, int> first = null;
        foreach (string caller in args[1].Split(','))
        {
            Console.WriteLine(caller + ": " + callers[caller]());
            if (first != null) continue;
            first = new Dictionary<Assembly, int>(Listing.Counts);
            Listing.Counts.Clear();
        }
        var second = Listing.Counts;
        Func<Dictionary<Assembly, int>, Assembly, int> count = (counts, assembly) => counts.ContainsKey(assembly) ? counts[assembly] : 0;
        var again = second.Keys.Where(a => !(a is AssemblyBuilder) && first.ContainsKey(a)).Select(a => a.GetName().Name).OrderBy(n => n).ToArray();
        Console.WriteLine("first call lists each assembly once: " + first.Values.All(n => n == 1));
        Console.WriteLine("script assembly listed: " + count(first, builder) + " then " + count(second, builder));
        Console.WriteLine("failing assembly listed: " + count(first, broken) + " then " + count(second, broken));
        Console.WriteLine("file assemblies listed again: " + (again.Length == 0 ? "none" : string.Join(", ", again)));
    }
}
`;

const skip = ['mono', 'mcs'].every((tool) => spawnSync('which', [tool]).status === 0) ? false : 'needs mono and mcs';

test('type-name misses through different scripts, ReadPath and LevelSeed list each file assembly once between them, a script-compiled one on each script and LevelSeed walk, and one whose types fail to load once, its loadable types found by ReadPath and LevelSeed alone', { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'type-listing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: dir, encoding: 'utf-8' });
    assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  mkdirSync(join(dir, 'gone'));
  writeFileSync(join(dir, 'gone.cs'), 'namespace Gone { public class Base { } }\n');
  writeFileSync(join(dir, 'broken.cs'), 'namespace Broken { public class Derived : Gone.Base { } public class Loose { } }\n');
  writeFileSync(join(dir, 'harness.cs'), await harness());
  run('mcs', ['-target:library', `-out:${join(dir, 'gone', 'Gone.dll')}`, join(dir, 'gone.cs')]);
  // Gone.dll stays out of the probe path, so Broken.dll's GetTypes throws ReflectionTypeLoadException
  run('mcs', ['-target:library', `-r:${join(dir, 'gone', 'Gone.dll')}`, `-out:${join(dir, 'Broken.dll')}`, join(dir, 'broken.cs')]);
  run('mcs', ['-r:System.Core.dll', `-out:${join(dir, 'harness.exe')}`, join(dir, 'harness.cs')]);
  const counts = ['first call lists each assembly once: True', 'failing assembly listed: 1 then 0', 'file assemblies listed again: none'];
  assert.deepEqual(run('mono', [join(dir, 'harness.exe'), join(dir, 'Broken.dll'), 'trace,readpath,spawn']).trim().split('\n'), [
    'trace: Type not found: Loose',
    'readpath: found 1',
    'spawn: Type not found: Loose',
    counts[0],
    'script assembly listed: 1 then 1',
    ...counts.slice(1),
  ]);
  assert.deepEqual(run('mono', [join(dir, 'harness.exe'), join(dir, 'Broken.dll'), 'readpath,trace']).trim().split('\n'), [
    'readpath: found 1',
    'trace: Type not found: Loose',
    counts[0],
    'script assembly listed: 0 then 1',
    ...counts.slice(1),
  ]);
  assert.deepEqual(run('mono', [join(dir, 'harness.exe'), join(dir, 'Broken.dll'), 'seed,readpath,trace']).trim().split('\n'), [
    'seed: found 1',
    'readpath: found 1',
    'trace: Type not found: Loose',
    counts[0],
    'script assembly listed: 1 then 1',
    ...counts.slice(1),
  ]);
});

test('ReadPath, LevelSeed and every library script listing types read and write the one AppDomain slot only under the same name and type', async () => {
  const slots = {};
  for (const script of SLOT_SCRIPTS) {
    const { source } = await readScriptSource(script);
    slots[script] = [
      ...[...source.matchAll(/\.GetData\("([^"]+)"\)(?: as ([^;]+);)?/g)].map((m) => `read ${m[1]}: ${m[2] ?? 'unchecked'}`),
      ...[...source.matchAll(/\.SetData\("([^"]+)"(?:, \w+ = new ([^;]+)\(\)\);)?/g)].map((m) => `write ${m[1]}: ${m[2] ?? 'unchecked'}`),
    ];
  }
  for (const include of ['ReadPath', 'LevelSeed']) {
    const source = classSource(include);
    const name = /public const string AssemblyTypesSlot = "([^"]+)";/.exec(source)?.[1];
    slots[include] = [
      ...[...source.matchAll(/\.GetData\(AssemblyTypesSlot\)(?: as ([^;]+);)?/g)].map((m) => `read ${name}: ${m[1] ?? 'unchecked'}`),
      ...[...source.matchAll(/\.SetData\(AssemblyTypesSlot(?:, \w+ = new ([^;]+)\(\)\);)?/g)].map((m) => `write ${name}: ${m[1] ?? 'unchecked'}`),
    ];
  }
  const [read] = slots[SLOT_SCRIPTS[0]];
  const slot = read?.replace(/^read /, '');
  assert.deepEqual(slots, Object.fromEntries([...SLOT_SCRIPTS, 'ReadPath', 'LevelSeed'].map((script) => [script, [`read ${slot}`, `write ${slot}`]])));
});

test('the server\'s game-side C#, the test scripts\' and the library scripts\' C# look a type up by name without Harmony\'s TypeByName, a source listing an assembly\'s types names the shared slot, and a step listing every assembly\'s types reads them from it', () => {
  const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
  const lib = fileURLToPath(new URL('../lib/', import.meta.url));
  const strings = (value) => (typeof value === 'string' ? [value] : Object.values(value ?? {}).flatMap((each) => (typeof each === 'object' || typeof each === 'string' ? strings(each) : [])));
  const sources = [
    ...readdirSync(join(scripts, 'csharp')).filter((file) => file.endsWith('.cs')).map((file) => [`csharp/${file}`, readFileSync(join(scripts, 'csharp', file), 'utf-8')]),
    ...readdirSync(lib, { recursive: true }).filter((file) => file.endsWith('.cs')).map((file) => [`lib/${file.replaceAll('\\', '/')}`, readFileSync(join(lib, file), 'utf-8')]),
    ...readdirSync(scripts, { recursive: true }).filter((file) => /^(tests|checks)\/.*\.json$/.test(file.replaceAll('\\', '/')))
      .flatMap((file) => strings(JSON.parse(readFileSync(join(scripts, file), 'utf-8'))).map((code) => [file, code])),
  ];
  const harmonyWalks = sources.filter(([, code]) => /AccessTools\.(TypeByName|AllTypes)\b/.test(code)).map(([file]) => file);
  const unslotted = sources.filter(([file, code]) => file.endsWith('.json') && /GetAssemblies\(\)[\s\S]*\.GetTypes\(\)/.test(code)
    && !code.includes('GetData("UnityInspector.AssemblyTypes") as Dictionary<System.Reflection.Assembly, Type[]>')).map(([file]) => file);
  const unshared = sources.filter(([file, code]) => file.endsWith('.cs') && code.split('\n').some((text) => text.includes('.GetTypes()') && !text.includes('Mono.Cecil'))
    && !code.includes('"UnityInspector.AssemblyTypes"')).map(([file]) => file);
  assert.deepEqual({ harmonyWalks, unslotted, unshared }, { harmonyWalks: [], unslotted: [], unshared: [] });
});
