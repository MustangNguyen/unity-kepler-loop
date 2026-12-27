import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readTypes } from '../src/lite/csharp.js';
import { checkUnityIntegrity } from '../src/lite/unity-integrity.js';
import { liteDriver, liteProject } from './helpers/lite.js';

const guid = (letter: string) => letter.repeat(32);
const meta = (letter: string) => `fileFormatVersion: 2\nguid: ${guid(letter)}\n`;
const component = (script: string, body: string) => `%YAML 1.1\n--- !u!114 &1\nMonoBehaviour:\n  m_Script: {fileID: 11500000, guid: ${guid(script)}, type: 3}\n${body}`;

function unityProject(t: TestContext) {
  const p = liteProject(t);
  const asset = (path: string, content: string, letter: string) => { p.write(`Assets/${path}`, content); p.write(`Assets/${path}.meta`, meta(letter)); };
  p.write('ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.0.0f1');
  p.write('ProjectSettings/EditorSettings.asset', '  m_SerializationMode: 2\n');
  p.write('Assets/Code.meta', meta('0'));
  asset('Code/Enemy.cs', 'public class Enemy : MonoBehaviour {\n  public int speed = 1;\n  [SerializeField] Drop drop;\n  [field: SerializeField] public int Power { get; private set; }\n  public void OnHit() { int speed = 2; }\n}\n', 'a');
  asset('Code/Boss.cs', 'public class Boss\n  : Enemy\n{\n}\n', 'b');
  asset('Code/Drop.cs', '[System.Serializable]\npublic class Drop { public float rate; }\n', 'c');
  asset('enemy.prefab', component('a', '  speed: 3\n  <Power>k__BackingField: 4\n  drop:\n    rate: 1\n'), 'd');
  asset('boss.prefab', component('b', `  speed: 9\n  onClick:\n    m_PersistentCalls:\n      m_Calls:\n      - m_Target: {fileID: 1}\n        m_TargetAssemblyTypeName: Boss,\n          Assembly-CSharp\n        m_MethodName: OnHit\n`), 'e');
  asset('icon.png', 'image', 'f');
  asset('other.asset', component('9', `  speed: 1\n  icon: {fileID: 2, guid: ${guid('f')}, type: 3}\n`), '8');
  p.git('add', '-A');
  p.git('commit', '-q', '-m', 'Unity');
  const base = p.git('rev-parse', 'HEAD');
  /** Commit the current files and compare them with the first commit. */
  const compare = () => {
    p.git('add', '-A');
    p.git('commit', '-q', '--allow-empty', '-m', 'Change');
    return checkUnityIntegrity(p.checkout, base, p.git('rev-parse', 'HEAD'));
  };
  const reset = () => { p.git('reset', '-q', '--hard', base); };
  const move = (from: string, to: string) => {
    mkdirSync(dirname(join(p.checkout, 'Assets', to)), { recursive: true });
    for (const end of ['', '.meta']) renameSync(join(p.checkout, 'Assets', from + end), join(p.checkout, 'Assets', to + end));
  };
  return { ...p, asset, base, compare, reset, move };
}
const brief = (items: { code: string; files: string[] }[] | undefined) => items?.map(item => [item.code, ...item.files]);

test('GUID and .meta mistakes fail, while moving an asset with its .meta passes', t => {
  const p = unityProject(t);
  p.write('Game/code.txt', 'no Unity file\n');
  assert.equal(p.compare(), undefined);

  p.move('icon.png', 'Art/icon2.png');
  p.write('Assets/Art.meta', meta('7'));
  p.move('Code/Enemy.cs', 'Code/Foe.cs');
  assert.deepEqual(p.compare(), { status: 'PASS', failures: [], warnings: [], unverified: [] });
  p.reset();

  p.write('Assets/icon.png.meta', meta('1'));
  const regenerated = p.compare();
  assert.equal(regenerated?.status, 'FAIL');
  assert.deepEqual(brief(regenerated?.failures), [['GUID_LOST', 'Assets/other.asset']]);
  assert.match(regenerated!.failures[0].message, /icon.png has a new GUID/);
  p.reset();

  for (const end of ['', '.meta']) { rmSync(join(p.checkout, `Assets/icon.png${end}`)); rmSync(join(p.checkout, `Assets/boss.prefab${end}`)); }
  assert.deepEqual(brief(p.compare()?.failures), [['GUID_LOST', 'Assets/other.asset']], 'an unused asset may be deleted');
  p.reset();

  p.asset('copy.png', 'image', 'f');
  assert.deepEqual(brief(p.compare()?.failures), [['DUPLICATE_GUID', 'Assets/copy.png', 'Assets/icon.png']]);
  p.reset();

  rmSync(join(p.checkout, 'Assets/icon.png.meta'));
  const bare = p.compare();
  assert.deepEqual(brief(bare?.failures), [['GUID_LOST', 'Assets/other.asset'], ['META_MISSING', 'Assets/icon.png']]);
  assert.match(bare!.failures[0].message, /icon.png has no .meta file/);
  p.reset();

  p.write('Assets/New/file.txt', 'x');
  p.write('Assets/New/.hidden', 'x');
  p.write('Assets/Samples~/file.txt', 'x');
  rmSync(join(p.checkout, 'Assets/enemy.prefab.meta'));
  rmSync(join(p.checkout, 'Assets/boss.prefab'));
  const missing = p.compare();
  assert.deepEqual(brief(missing?.failures), [['META_MISSING', 'Assets/New', 'Assets/New/file.txt', 'Assets/enemy.prefab']]);
  assert.deepEqual(brief(missing?.warnings), [['META_ORPHANED', 'Assets/boss.prefab.meta']]);
});

test('renamed fields and event methods are reported where assets still use the old name', t => {
  const p = unityProject(t);
  const enemy = (body: string) => p.write('Assets/Code/Enemy.cs', `using UnityEngine.Serialization;\npublic class Enemy : MonoBehaviour {\n${body}\n}\n`);
  enemy('  // speed\n  public int moveSpeed; public Drop drop;\n  public int Power { get; set; }\n  void OnStruck() { int speed = 1; }');
  const renamed = p.compare()?.warnings;
  assert.match(renamed![0].message, /Enemy no longer declares speed, <Power>k__BackingField,/);
  assert.deepEqual(brief(renamed), [
    ['SERIALIZED_FIELD_LOST', 'Assets/boss.prefab', 'Assets/enemy.prefab'],
    ['EVENT_METHOD_LOST', 'Assets/boss.prefab'],
  ], 'other.asset has the same field name but another script');
  p.reset();

  enemy('  [FormerlySerializedAs("speed")] public int moveSpeed;\n  [SerializeField] Drop drop;\n  [field: SerializeField] public int Power { get; private set; }\n  public void OnHit() {}');
  assert.deepEqual(p.compare()?.warnings, []);
  p.reset();

  p.write('Assets/Code/Drop.cs', '[System.Serializable]\npublic class Drop { public float chance; }\n');
  p.asset('Code/Shop.cs', 'public class Shop : MonoBehaviour { public float rate; }\n', '6');
  p.asset('shop.prefab', component('6', '  rate: 5\n'), '3');
  assert.deepEqual(brief(p.compare()?.warnings), [['SERIALIZED_FIELD_LOST', 'Assets/enemy.prefab']], 'Shop has its own rate');
  p.reset();

  // A renamed class is still followed through the GUID of its script.
  p.move('Code/Enemy.cs', 'Code/Foe.cs');
  p.write('Assets/Code/Foe.cs', 'public class Foe : MonoBehaviour { [SerializeField] Drop drop; [field: SerializeField] public int Power { get; } public void OnHit() {} }');
  assert.deepEqual(brief(p.compare()?.warnings), [['SERIALIZED_FIELD_LOST', 'Assets/boss.prefab', 'Assets/enemy.prefab']]);
});

test('unreadable assets are UNVERIFIED instead of PASS', t => {
  const p = unityProject(t);
  p.write('Assets/big.prefab', 'version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 1\n');
  p.write('Assets/big.prefab.meta', meta('5'));
  p.write('ProjectSettings/EditorSettings.asset', '  m_SerializationMode: 0\n');
  const result = p.compare();
  assert.equal(result?.status, 'UNVERIFIED');
  assert.match(result!.unverified.join(' '), /not saved as text.*1 assets are Git LFS pointers/);
});

test('lite check fails on an integrity problem and hands warnings to the reviewer', async t => {
  const p = unityProject(t), d = liteDriver(p);
  await d.init({ target_paths: ['Game', 'Assets'] });
  p.write('Assets/icon.png.meta', meta('1'));
  p.write('Assets/Code/Drop.cs', '[System.Serializable]\npublic class Drop { public float chance; }\n');
  const broken = await d.check();
  assert.equal(broken.status, 'FAIL');
  assert.deepEqual(broken.problems.map(item => item.code), ['GUID_LOST']);
  p.write('Assets/icon.png.meta', meta('f'));
  const fixed = await d.check();
  assert.equal(fixed.status, 'PASS');
  assert.equal(fixed.checks.at(-1)?.name, 'unity-integrity');
  assert.deepEqual(d.status().review_needs?.warnings.map(item => item.id), ['W1']);
});

test('the C# scan reads members by structure', () => {
  const types = readTypes(`
#if UNITY_EDITOR
using System;
#endif
namespace A.B {
  [CreateAssetMenu(menuName = "x{")]
  public partial class One<T> : Base<T>, IThing where T : new()
  {
    // public int commented;
    public int a, b = 2;
    [Header("Text; {"), Range(0, 1)] [SerializeField] private float ratio = 0.5f;
    public List<Dictionary<int, string>> map = new() { { 1, "}" } };
    public Action callback = () => { int inner = 1; };
    public static int shared; const int Fixed = 1; [NonSerialized] public int skipped;
    [FormerlySerializedAs("old")] [FormerlySerializedAs("older")]
    public string text = $"{1}";
    public int Count { get; set; } = 5;
    [field: SerializeField] public int Saved { get; private set; }
    public int Short => a;
    public event Action Changed;
    char brace = '{';
    public void Do(int x = 1) { int local; if (x == 1) { } }
    public static bool operator ==(One<T> l, One<T> r) { return true; }
    public T Get<U>() where U : class => default;
    public int last;
    [Serializable] public struct Inner { public int deep; }
    enum Kind { First, Second }
  }
}`);
  const one = types.get('One')!;
  assert.deepEqual([...one.fields].sort(), ['<Saved>k__BackingField', 'a', 'b', 'brace', 'callback', 'last', 'map', 'ratio', 'text']);
  assert.deepEqual([...one.former].sort(), ['old', 'older']);
  assert.deepEqual([...one.bases], ['Base', 'IThing']);
  for (const method of ['Do', 'Get', 'set_Count', 'set_Saved']) assert.ok(one.methods.has(method), method);
  assert.deepEqual([[...types.get('Inner')!.fields], types.get('Inner')!.serializable, one.serializable], [['deep'], true, false]);
  assert.equal(types.get('Kind')!.fields.size, 0);
});
