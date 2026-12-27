export interface TypeMembers { fields: Set<string>; methods: Set<string>; former: Set<string>; bases: Set<string>; serializable: boolean }

/** Blank out comments, preprocessor lines and literals, so braces and names inside them do not count. */
function maskCode(source: string) {
  // Raw strings first, then verbatim and ordinary ones. An unfinished literal ends at its line.
  const token = /"""+[\s\S]*?"""+|(?:\$@|@\$|@)"(?:[^"]|"")*"|\$?"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])+'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|^[ \t]*#[^\r\n]*/gm;
  return source.replace(token, match => /^\s*(\/|#)/.test(match) ? ' ' : `"${/^"\w+"$/.test(match) ? match.slice(1, -1) : ''}"`);
}

/** Remove balanced groups, such as attribute lists or generic arguments. */
function withoutGroups(text: string, open: string, close: string) {
  let depth = 0, result = '';
  for (const char of text) {
    if (char === open) depth++;
    else if (char === close && depth) depth--;
    else if (!depth) result += char;
  }
  return result;
}

const typeHeader = /\b(?:class|struct|interface|record(?:\s+(?:class|struct))?|enum)\s+([A-Za-z_]\w*)/;
const lastName = (text: string) => text.match(/([A-Za-z_]\w*)\s*$/)?.[1];

/** Read the members declared directly in each type. This is a scan by structure, not a compiler. */
export function readTypes(source: string): Map<string, TypeMembers> {
  const code = maskCode(source);
  const types = new Map<string, TypeMembers>();
  const stack: { kind: 'namespace' | 'type' | 'body' | 'initializer'; type?: TypeMembers; header: string }[] = [];
  let statement = '';

  const declare = (raw: string, type: TypeMembers | undefined, property: boolean) => {
    const attributes = raw.match(/\[[^\]]*\]/g)?.join(' ') ?? '';
    const text = withoutGroups(withoutGroups(raw, '[', ']'), '<', '>').trim();
    if (!type || !text || text.startsWith('=')) return;
    const head = text.split(/=>|=/)[0];
    if (head.includes('(')) {
      const name = lastName(head.slice(0, head.indexOf('(')));
      if (name) type.methods.add(name);
      return;
    }
    if (/\b(delegate|event)\b/.test(head) || /\b(using|return)\b/.test(head)) return;
    if (property || /^[^=]*=>/.test(text)) {
      const name = lastName(head);
      if (!name) return;
      type.methods.add(`set_${name}`);
      if (/\bfield\s*:/.test(attributes)) type.fields.add(`<${name}>k__BackingField`);
      return;
    }
    if (/\b(static|const|readonly)\b/.test(head) || /\bNonSerialized\b/.test(attributes)) return;
    // Commas inside initializers and calls are not separators between fields.
    const plain = withoutGroups(text, '(', ')');
    for (const [index, part] of plain.split(',').entries()) {
      const name = lastName(part.split('=')[0]);
      if (name && (index > 0 || /\S\s+\S/.test(part.split('=')[0].trim()))) type.fields.add(name);
    }
  };

  for (const char of code) {
    const top = stack.at(-1);
    if (char === '{') {
      const header = statement.trim();
      const outer = !top || top.kind === 'namespace' || top.kind === 'type';
      const plain = withoutGroups(withoutGroups(header, '[', ']'), '(', ')');
      const assigns = /=(?!>)/.test(plain) && !/\boperator\b/.test(plain);
      const found = outer && !assigns ? plain.match(typeHeader) : null;
      if (found) {
        const type = types.get(found[1]) ?? { fields: new Set(), methods: new Set(), former: new Set(), bases: new Set(), serializable: false };
        types.set(found[1], type);
        if (/\bSerializable\b/.test(header)) type.serializable = true;
        const bases = withoutGroups(withoutGroups(header, '[', ']'), '<', '>').split(/\bwhere\b/)[0].split(':').slice(1).join(':');
        for (const base of bases.split(',')) { const name = lastName(base); if (name) type.bases.add(name); }
        // Enum members look like fields, but Unity stores their numbers.
        stack.push(/\benum\s+\w+/.test(header) ? { kind: 'body', header: '' } : { kind: 'type', type, header: '' });
      } else if (outer && /\bnamespace\b/.test(header)) stack.push({ kind: 'namespace', header: '' });
      else if (top?.kind === 'type' && assigns) {
        stack.push({ kind: 'initializer', header: statement });
      } else {
        if (top?.kind === 'type') declare(statement, top.type, true);
        stack.push({ kind: 'body', header: '' });
      }
      statement = '';
    } else if (char === '}') {
      const closed = stack.pop();
      statement = closed?.kind === 'initializer' ? closed.header : '';
    } else if (char === ';') {
      if (top?.kind === 'type') declare(statement, top.type, false);
      statement = '';
    } else if (top?.kind !== 'body') {
      statement += char;
      if (char === '"' && top?.kind === 'type') {
        const old = statement.match(/\bFormerlySerializedAs(?:Attribute)?\s*\(\s*"(\w+)"$/)?.[1];
        if (old) top.type!.former.add(old);
      }
    }
  }
  return types;
}
