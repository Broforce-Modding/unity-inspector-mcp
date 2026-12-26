import './support/session.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { member } from './support/csharp-member.js';

const { classSource } = await import('../lib/script-include.js');

const tool = (name) => spawnSync('which', [name], { encoding: 'utf-8' }).status === 0;
const mono = tool('mono') && tool('mcs');

const harness = (ranks) => `using System;
using System.Collections.Generic;
using System.Linq;
using UnityEngine;
namespace UnityEngine
{
    public struct Vector3
    {
        public float x, y, z;
        public Vector3(float x, float y, float z) { this.x = x; this.y = y; this.z = z; }
    }
    public struct Bounds
    {
        public static long Reads;
        public Vector3 center, extents;
        public Vector3 min { get { Reads++; return new Vector3(center.x - extents.x, center.y - extents.y, center.z - extents.z); } }
        public Vector3 max { get { Reads++; return new Vector3(center.x + extents.x, center.y + extents.y, center.z + extents.z); } }
    }
    public class Material { public int id, renderQueue = 2000; public int GetInstanceID() { return id; } }
    public class Renderer { public Bounds bounds; public Material sharedMaterial; }
    public static class Mathf
    {
        public static int Min(int a, int b) { return Math.Min(a, b); }
        public static int Max(int a, int b) { return Math.Max(a, b); }
    }
}
public static class Harness
{
${ranks}
    static int[] FullScan(List<Renderer> drawn, Func<Renderer, Renderer, bool> related)
    {
        int n = drawn.Count;
        int[] group = Enumerable.Range(0, n).ToArray();
        List<int[]> above = new List<int[]>();
        for (int i = 0; i < n; i++)
        {
            for (int k = 0; k < i; k++)
            {
                Bounds a = drawn[i].bounds, b = drawn[k].bounds;
                if (!(a.min.x < b.max.x && b.min.x < a.max.x && a.min.y < b.max.y && b.min.y < a.max.y) || !related(drawn[i], drawn[k])) continue;
                Material ma = drawn[i].sharedMaterial, mb = drawn[k].sharedMaterial;
                if (ma == null || mb == null || ma.renderQueue > 2500 || mb.renderQueue > 2500 || ma.id >= 0 || mb.id >= 0 || ma == mb) above.Add(new[] { i, k });
                else
                {
                    int from = Math.Max(group[i], group[k]), to = Math.Min(group[i], group[k]);
                    for (int g = 0; g < n; g++) if (group[g] == from) group[g] = to;
                }
            }
        }
        int[] ranks = new int[n];
        for (int g = 0; g < n; g++)
        {
            foreach (int[] pair in above)
            {
                int low = Math.Min(group[pair[0]], group[pair[1]]), high = Math.Max(group[pair[0]], group[pair[1]]);
                if (high == g && low != g) ranks[g] = Math.Max(ranks[g], ranks[low] + 1);
            }
        }
        return group.Select(g => ranks[g]).ToArray();
    }
    static readonly System.Random random = new System.Random(5);
    static float Pick(params float[] odd) { return random.Next(12) == 0 ? odd[random.Next(odd.Length)] : random.Next(16) * 0.5f; }
    public static void Main()
    {
        Func<Renderer, Renderer, bool> related = (a, b) => a.bounds.min.z <= b.bounds.max.z && b.bounds.min.z <= a.bounds.max.z;
        Material[] materials = { null, new Material { id = 7 }, new Material { id = -2 }, new Material { id = -4 }, new Material { id = -6 }, new Material { id = -8, renderQueue = 3000 } };
        int wrong = 0, highest = 0;
        for (int round = 0; round < 600; round++)
        {
            List<Renderer> drawn = Enumerable.Range(0, random.Next(40)).Select(_ => new Renderer
            {
                sharedMaterial = materials[random.Next(materials.Length)],
                bounds = new Bounds
                {
                    center = new Vector3(Pick(float.NaN, float.PositiveInfinity, float.NegativeInfinity), Pick(float.NaN, float.PositiveInfinity), random.Next(3)),
                    extents = new Vector3(random.Next(4) * 0.5f * (random.Next(12) == 0 ? float.PositiveInfinity : 1f), random.Next(4) * 0.5f, 0f),
                },
            }).ToList();
            int[] ranks = Ranks(drawn, related);
            if (!ranks.SequenceEqual(FullScan(drawn, related))) wrong++;
            highest = Math.Max(highest, ranks.Concat(new[] { 0 }).Max());
        }
        Console.WriteLine("wrong: " + wrong);
        Console.WriteLine("highest: " + highest);

        List<Renderer> row = Enumerable.Range(0, 2000).Select(i => new Renderer { bounds = new Bounds { center = new Vector3(i, 0f, 0f), extents = new Vector3(0.75f, 1f, 0f) } }).ToList();
        Bounds.Reads = 0;
        Ranks(row, related);
        Console.WriteLine("reads: " + Bounds.Reads);
    }
}
`;

test('the tie-break ranks as a scan of every pair does, without comparing every pair', { skip: mono ? false : 'needs mono and mcs' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tie-break-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'harness.cs'), harness(member(classSource('TieBreak'), 'private static int[] Ranks(')));
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: dir, encoding: 'utf-8' });
    assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  run('mcs', ['-r:System.Core.dll', `-out:${join(dir, 'harness.exe')}`, join(dir, 'harness.cs')]);
  const lines = Object.fromEntries(run('mono', [join(dir, 'harness.exe')]).trim().split('\n').map((line) => line.split(': ')));
  assert.equal(lines.wrong, '0', 'zero-width bounds, equal and touching edges, NaN and infinite bounds included');
  assert.ok(Number(lines.highest) > 3, `the generated bounds stack ${lines.highest} ranks high`);
  assert.ok(Number(lines.reads) < 200000, `ranking 2000 renderers in a row read their bounds' edges ${lines.reads} times`);
});
