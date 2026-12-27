import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readTypes, type TypeMembers } from './csharp.js';
import { git, gitList, ignoredAmong } from './git.js';
import { unityProjects } from './runner.js';
import { changesBetween } from './snapshot.js';

/** Text files in which Unity can store a GUID, a field name or an event target. */
const serialized = ['unity', 'prefab', 'asset', 'mat', 'controller', 'overrideController', 'anim', 'playable', 'mask', 'preset', 'spriteatlas',
  'spriteatlasv2', 'shadergraph', 'shadersubgraph', 'vfx', 'terrainlayer', 'lighting', 'physicMaterial', 'physicsMaterial2D', 'renderTexture',
  'fontsettings', 'guiskin', 'mixer', 'signal', 'scenetemplate', 'asmdef', 'asmref', 'uxml', 'uss', 'tss', 'inputactions', 'meta'];
const yaml = serialized.filter(extension => !['meta', 'asmdef', 'asmref', 'uxml', 'uss', 'tss', 'inputactions', 'shadergraph', 'shadersubgraph'].includes(extension));
const pointer = 'version https://git-lfs.github.com/spec/';

export interface UnityFinding { code: string; message: string; files: string[] }
export interface UnityIntegrity { status: 'PASS' | 'FAIL' | 'UNVERIFIED'; failures: UnityFinding[]; warnings: UnityFinding[]; unverified: string[] }

/** Search the files on disk, because Git itself only holds LFS pointers for many assets. Use one pattern: Git tries several one by one. */
function searchDisk(root: string, extensions: string[], pattern: string, output: '-l' | '-o') {
  const temporary = mkdtempSync(join(tmpdir(), 'kepler-lite-grep-'));
  try {
    const file = join(temporary, 'pattern');
    writeFileSync(file, `${pattern}\n`);
    return git(root, ['grep', '--untracked', '--no-color', '-a', '-z', output, '-E', '-f', file, '--', ...extensions.map(item => `:(icase)*.${item}`)]);
  } catch (error) {
    if ((error as { status?: number }).status === 1) return '';
    throw error;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
const filesMatching = (root: string, extensions: string[], pattern: string) => searchDisk(root, extensions, pattern, '-l').split('\0').filter(Boolean);

/** Files that use each of the given GUIDs. */
function usersOf(root: string, wanted: Map<string, string>) {
  const users = new Map<string, Set<string>>();
  if (!wanted.size) return users;
  // Covers "guid: x" in YAML, "GUID:x" in asmdef, "guid=x" in UXML and escaped JSON in shader graphs.
  for (const line of searchDisk(root, serialized, '(guid|GUID)[^0-9A-Za-z]{1,6}[0-9a-fA-F]{32}', '-o').split('\n')) {
    const guid = line.slice(-32).toLowerCase();
    if (wanted.has(guid)) users.set(guid, (users.get(guid) ?? new Set()).add(line.slice(0, line.indexOf('\0'))));
  }
  return users;
}

/** GUID of every asset in a commit, keyed by asset path. .meta files are never large, so they stay out of LFS. */
function guidsIn(root: string, commit: string) {
  const guids = new Map<string, string>();
  let output = '';
  try { output = git(root, ['grep', '--no-color', '-a', '-z', '-E', '-e', '^guid: *[0-9a-fA-F]{32}', commit, '--', '*.meta']); }
  catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
  for (const line of output.split('\n')) {
    const end = line.indexOf('\0');
    const guid = line.slice(end + 1).match(/^guid: *([0-9a-f]{32})/i)?.[1];
    if (end > 0 && guid) guids.set(line.slice(commit.length + 1, end).slice(0, -'.meta'.length), guid.toLowerCase());
  }
  return guids;
}

function readBlobs(root: string, commit: string, paths: string[]) {
  const contents = new Map<string, string>();
  if (!paths.length) return contents;
  const output = execFileSync('git', ['cat-file', '--batch'], { cwd: root, input: paths.map(path => `${commit}:${path}\n`).join(''), maxBuffer: 512 * 1024 * 1024, windowsHide: true });
  let offset = 0;
  for (const path of paths) {
    const end = output.indexOf(10, offset);
    const [, type, size] = output.toString('utf8', offset, end).match(/ (\w+) (\d+)$/) ?? [];
    offset = end + 1;
    if (type !== 'blob') continue;
    contents.set(path, output.toString('utf8', offset, offset + Number(size)).replace(/^\uFEFF/, ''));
    offset += Number(size) + 1;
  }
  return contents;
}

/** Unity skips these names, so they never get a .meta file. */
const hidden = (path: string) => path.split('/').some(part => part.startsWith('.') || part.endsWith('~') || part.toLowerCase() === 'cvs') || path.toLowerCase().endsWith('.tmp');
const parents = (path: string) => path.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'));

const empty = (): TypeMembers => ({ fields: new Set(), methods: new Set(), former: new Set(), bases: new Set(), serializable: false });
function merge(target: TypeMembers, source: TypeMembers) {
  for (const key of ['fields', 'methods', 'former', 'bases'] as const) for (const item of source[key]) target[key].add(item);
  target.serializable ||= source.serializable;
  return target;
}

interface Script { path: string; guid?: string; types: Map<string, TypeMembers> }

/** Names an old type had and the new code no longer offers. Types are matched by name, then by script GUID. */
function lostMembers(before: Script[], after: Script[]) {
  const byName = new Map<string, TypeMembers>();
  for (const script of after) for (const [name, type] of script.types) byName.set(name, merge(byName.get(name) ?? empty(), type));
  const lost: { type: string; path: string; guids: Set<string>; serializable: boolean; fields: string[]; methods: string[] }[] = [];
  for (const script of before) {
    const successor = after.find(item => script.guid ? item.guid === script.guid : item.path === script.path);
    for (const [name, type] of script.types) {
      const now = byName.get(name) ?? (successor && [...successor.types.values()].reduce(merge, empty()));
      // A script that is gone altogether is reported through its GUID.
      if (!now) continue;
      const fields = [...type.fields].filter(field => !now.fields.has(field) && !now.former.has(field));
      const methods = [...type.methods].filter(method => !now.methods.has(method));
      if (fields.length || methods.length) {
        lost.push({ type: name, path: successor?.path ?? script.path, guids: new Set([script.guid, successor?.guid].filter(guid => guid !== undefined)), serializable: type.serializable, fields, methods });
      }
    }
  }
  return lost;
}

/** Every script in the project, read once, to follow inheritance. */
function inheritance(root: string, guids: Map<string, string>) {
  const children = new Map<string, { name: string; guid?: string }[]>();
  const declared = new Map<string, Set<string>>();
  for (const path of filesMatching(root, ['cs'], '(class|struct|record)')) {
    for (const [name, type] of readTypes(readFileSync(resolve(root, path), 'utf8'))) {
      const guid = guids.get(path);
      for (const base of type.bases) children.set(base, [...(children.get(base) ?? []), { name, guid }]);
      if (guid) declared.set(guid, new Set([...(declared.get(guid) ?? []), ...type.fields]));
    }
  }
  /** A type with everything derived from it. Derived scripts hold the inherited fields under their own GUID. */
  const familyOf = (start: string) => {
    const names = new Set([start]), found = new Set<string>();
    for (const name of names) {
      for (const child of children.get(name) ?? []) { names.add(child.name); if (child.guid) found.add(child.guid); }
    }
    return { names, guids: found };
  };
  return { familyOf, declared };
}

function memberWarnings(root: string, before: Script[], after: Script[], guids: Map<string, string>) {
  const lost = lostMembers(before, after);
  if (!lost.length) return [];
  const { familyOf, declared } = inheritance(root, guids);
  type Loss = { item: typeof lost[number]; member: string; scripts: Set<string>; names: Set<string>; files: Set<string> };
  const fields = new Map<string, Loss[]>(), methods = new Map<string, Loss[]>();
  const all: { code: string; loss: Loss }[] = [];
  for (const item of lost) {
    const family = familyOf(item.type);
    const scripts = new Set([...item.guids, ...family.guids]);
    const add = (code: string, index: Map<string, Loss[]>, member: string) => {
      const loss = { item, member, scripts, names: family.names, files: new Set<string>() };
      all.push({ code, loss });
      index.set(member, [...(index.get(member) ?? []), loss]);
    };
    for (const field of item.fields) add('SERIALIZED_FIELD_LOST', fields, field);
    for (const method of item.methods) add('EVENT_METHOD_LOST', methods, method);
  }
  const read = (path: string) => readFileSync(resolve(root, path), 'utf8').replaceAll('\r\n', '\n');
  if (fields.size) {
    for (const path of filesMatching(root, yaml, `^[ -]*(${[...fields.keys()].join('|')}):`)) {
      for (const block of read(path).split(/^--- /m)) {
        const script = block.match(/^ *m_Script: *\{[^}]*guid: *([0-9a-f]{32})/im)?.[1].toLowerCase();
        if (!script) continue;
        for (const [, key] of block.matchAll(/^[ -]*([A-Za-z_<][\w<>]*):/gm)) {
          // A plain serializable class is stored inside whichever component uses it, unless the component has such a field itself.
          for (const loss of fields.get(key) ?? []) {
            if (loss.scripts.has(script) || (loss.item.serializable && !declared.get(script)?.has(key))) loss.files.add(path);
          }
        }
      }
    }
  }
  if (methods.size) {
    for (const path of filesMatching(root, yaml, `(m_MethodName|functionName|value): *(${[...methods.keys()].join('|')})[ \r]*$`)) {
      const text = read(path);
      const note = (method: string, type?: string) => {
        for (const loss of methods.get(method) ?? []) if (!type || loss.names.has(type.split(/[.+/]/).at(-1)!)) loss.files.add(path);
      };
      for (const [, type, method] of text.matchAll(/(?:m_TargetAssemblyTypeName: *([^,\s]*)[^:]*?\s)?\s*m_MethodName: *(\w+)/g)) note(method, type);
      for (const [, method] of text.matchAll(/^[ -]*functionName: *(\w+)/gm)) note(method);
      for (const [, method] of text.matchAll(/propertyPath: *\S*m_MethodName\s+value: *(\w+)/g)) note(method);
    }
  }
  // One warning per type, so a reviewer answers for a change and not for every name in it.
  return lost.flatMap(item => (['SERIALIZED_FIELD_LOST', 'EVENT_METHOD_LOST'] as const).flatMap((code): UnityFinding[] => {
    const hits = all.filter(entry => entry.code === code && entry.loss.item === item && entry.loss.files.size).map(entry => entry.loss);
    if (!hits.length) return [];
    const names = hits.map(loss => loss.member);
    const shown = `${names.slice(0, 30).join(', ')}${names.length > 30 ? ` and ${names.length - 30} more` : ''}`;
    return [{ code, files: [...new Set(hits.flatMap(loss => [...loss.files]))].sort(),
      message: code === 'SERIALIZED_FIELD_LOST'
        ? `${item.path}: ${item.type} no longer declares ${shown}, but these files still hold values. They are lost unless the field moved to a base class or has FormerlySerializedAs.`
        : `${item.path}: ${item.type} no longer declares ${shown}, but these files call it by name.` }];
  }));
}

/** Compare the commit a task started from with a snapshot. Undefined means no Unity file changed. */
export function checkUnityIntegrity(root: string, base: string, snapshot: string): UnityIntegrity | undefined {
  const projects = unityProjects(root).map(project => project === '.' ? '' : `${project}/`);
  const inAssets = (path: string) => projects.some(project => path.startsWith(`${project}Assets/`) || path.startsWith(`${project}Packages/`));
  const needsMeta = (path: string) => projects.some(project => path.startsWith(`${project}Assets/`) && !hidden(path.slice(project.length)));
  const changes = changesBetween(root, base, snapshot).filter(item => inAssets(item.path));
  if (!changes.length) return;

  const failures: UnityFinding[] = [], warnings: UnityFinding[] = [], unverified: string[] = [];
  const oldGuids = guidsIn(root, base), newGuids = guidsIn(root, snapshot);
  const oldFiles = new Set(gitList(root, ['ls-tree', '-r', '--name-only', '-z', base])), newFiles = new Set(gitList(root, ['ls-tree', '-r', '--name-only', '-z', snapshot]));
  const foldersOf = (files: Set<string>) => new Set([...files].filter(inAssets).flatMap(parents));
  const oldFolders = foldersOf(oldFiles), newFolders = foldersOf(newFiles);

  const owners = new Map<string, string[]>();
  for (const [path, guid] of newGuids) owners.set(guid, [...(owners.get(guid) ?? []), path]);
  const shared = [...owners].filter(([guid, paths]) => paths.length > 1 && paths.some(path => oldGuids.get(path) !== guid));
  if (shared.length) failures.push({ code: 'DUPLICATE_GUID', message: 'Assets share a GUID, so Unity will replace one of them.', files: shared.flatMap(([, paths]) => paths).sort() });

  const gone = new Map<string, string>();
  for (const [path, guid] of oldGuids) if (!owners.has(guid)) gone.set(guid, path);
  const settings = projects.map(project => resolve(root, project, 'ProjectSettings/EditorSettings.asset'));
  if (settings.some(path => existsSync(path) && !/m_SerializationMode: *2/.test(readFileSync(path, 'utf8')))) {
    unverified.push('Assets are not saved as text, so references inside them cannot be read.');
  }
  if (gitList(root, ['ls-files', '-t', '-z']).some(row => row.startsWith('S ') && inAssets(row.slice(2)))) {
    unverified.push('This checkout leaves out some assets, so references inside them were not searched.');
  }
  const pointers = filesMatching(root, yaml, `^${pointer.replaceAll('.', '[.]')}`);
  if (pointers.length) unverified.push(`${pointers.length} assets are Git LFS pointers without content. Run git lfs pull.`);

  const users = usersOf(root, gone);
  for (const [guid, files] of users) {
    const path = gone.get(guid)!;
    failures.push({ code: 'GUID_LOST', files: [...files].sort(),
      message: `${path} ${!newFiles.has(path) && !newFolders.has(path) ? 'was removed' : newFiles.has(`${path}.meta`) ? 'has a new GUID' : 'has no .meta file'}, but these files still use ${guid}.` });
  }

  const present = (path: string) => newFiles.has(path) || newFolders.has(path);
  const added = [...newFiles, ...newFolders].filter(path => needsMeta(path) && !path.endsWith('.meta') && !newFiles.has(`${path}.meta`) &&
    (!(oldFiles.has(path) || oldFolders.has(path)) || oldFiles.has(`${path}.meta`)));
  const unseen = ignoredAmong(root, added.map(path => `${path}.meta`));
  const missing = added.filter(path => !unseen.has(`${path}.meta`));
  if (missing.length) failures.push({ code: 'META_MISSING', message: 'These assets have no .meta file. Open the project in Unity and commit the ones it creates.', files: missing.sort() });
  const orphans = [...newFiles].filter(path => needsMeta(path) && path.endsWith('.meta') && !present(path.slice(0, -5)) && !existsSync(resolve(root, path.slice(0, -5))) &&
    (!oldFiles.has(path) || oldFiles.has(path.slice(0, -5)) || oldFolders.has(path.slice(0, -5))));
  if (orphans.length) warnings.push({ code: 'META_ORPHANED', message: 'These .meta files no longer have an asset.', files: orphans.sort() });

  const code = changes.filter(item => /\.cs$/i.test(item.path));
  const scripts = (commit: string, paths: string[], guids: Map<string, string>): Script[] => [...readBlobs(root, commit, paths)].map(([path, text]) => {
    if (text.startsWith(pointer)) unverified.push(`${path} is stored in Git LFS, so its fields were not compared.`);
    return { path, guid: guids.get(path), types: readTypes(text) };
  });
  warnings.push(...memberWarnings(root, scripts(base, code.filter(item => item.status !== 'A').map(item => item.path), oldGuids),
    scripts(snapshot, code.filter(item => item.status !== 'D').map(item => item.path), newGuids), newGuids));
  return { status: failures.length ? 'FAIL' : unverified.length ? 'UNVERIFIED' : 'PASS', failures, warnings, unverified };
}
