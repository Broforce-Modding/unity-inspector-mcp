import './support/session.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { classSource } = await import('../lib/script-include.js');

const member = (source, signature) => {
  const at = source.indexOf(signature);
  assert.ok(at >= 0, signature);
  const start = source.lastIndexOf('\n', at) + 1;
  const end = source.indexOf('\n    }\n', start);
  return source.slice(start, end + '\n    }\n'.length);
};

const line = (source, text) => {
  const at = source.indexOf(text);
  assert.ok(at >= 0, text);
  return source.slice(source.lastIndexOf('\n', at) + 1, source.indexOf(';\n', at) + 2);
};

// Each copy stands for one script's nested ReadPath; its TypesOf throws where the harness cuts, as the run-limit stop does
const copy = (name, source) => `public static class ${name}
{
${line(source, 'public const string SourceHash')}
${line(source, 'public const string TypeIndexSlot')}
${member(source, 'private static Dictionary<string, List<Type>> TypesByName(')}
${member(source, 'private static List<Type> TypesNamed(')}
${member(source, 'private static IEnumerable<Type> TypesOf(').replace('TypesOf(', 'AllTypesOf(')}
    private static IEnumerable<Type> TypesOf(System.Reflection.Assembly assembly)
    {
        int n = 0;
        foreach (Type type in AllTypesOf(assembly))
        {
            if (assembly == Cut.In && n++ == Cut.At)
            {
                Cut.In = null;
                throw new Cut.Stop();
            }
            Cut.Walked++;
            yield return type;
        }
    }

    public static int Found(Type type)
    {
        return TypesNamed(type.Name, new List<Type>()).Count(each => each == type);
    }
}
`;

const harness = (source) => `using System;
using System.Collections.Generic;
using System.Linq;
public static class Cut
{
    public sealed class Stop : Exception { }
    public static System.Reflection.Assembly In;
    public static int At;
    public static int Walked;
}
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
        Console.WriteLine("second copy found: " + CopyB.Found(typeof(string)) + " walking " + Cut.Walked + " types");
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
        Console.WriteLine("after the stop found: " + CopyC.Found(late) + " late, " + CopyC.Found(corlib[0]) + " early");
    }
}
`;

const skip = ['mono', 'mcs'].every((tool) => spawnSync('which', [tool]).status === 0) ? false : 'needs mono and mcs';

test('every ReadPath copy finds a type through one index of the loaded types, which a walk the run-limit stop ends inside an assembly leaves to be finished, never marked whole', { skip }, (t) => {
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
    'second copy found: 1 walking 0 types',
    'stopped: yes',
    'after the stop found: 1 late, 1 early',
  ]);
});
