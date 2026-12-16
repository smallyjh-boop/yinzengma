/**
 * 极简 YAML 子集解析器（零依赖）。
 * 支持：块映射、块序列、行内 flow 数组/对象、引号字符串、数字/布尔/null、注释、多行折叠不保证。
 * 不支持：锚点/别名、标签、多文档、复杂多行标量。够用于站点策略与规则包。
 */

type YMap = Record<string, unknown>;

export function parseYaml(src: string): unknown {
  const lines = normalize(src).split('\n');
  const root: YMap = {};
  const stack: Array<{ indent: number; container: any }> = [{ indent: -1, container: root }];
  let i = 0;

  const pushContainerFor = (parent: any, key: string | null, nextIsList: boolean): any => {
    const created: any = nextIsList ? [] : {};
    if (key === null) return created;
    parent[key] = created;
    return created;
  };

  while (i < lines.length) {
    const rawLine = lines[i];
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) {
      i++;
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = stripComment(rawLine.trim());

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].container;

    if (line.startsWith('- ')) {
      const value = line.slice(2).trim();
      if (!Array.isArray(parent)) throw new Error('YAML: list item under non-list at line ' + (i + 1));
      if (value === '') {
        const child = pushContainerFor(parent, null, true);
        parent.push(child);
        stack.push({ indent, container: child });
      } else if (looksLikeKeyValue(value)) {
        const obj: YMap = {};
        parent.push(obj);
        const [k, v] = splitKeyValue(value);
        if (v === '') {
          const child = pushContainerFor(obj, k, nextLineIsList(lines, i));
          stack.push({ indent: indent + 2, container: obj });
          stack.push({ indent: indent + 2, container: obj[k] as any });
          void child;
        } else {
          obj[k] = parseScalar(v);
          stack.push({ indent, container: obj });
        }
      } else {
        parent.push(parseScalar(value));
      }
      i++;
      continue;
    }

    const [key, value] = splitKeyValue(line);
    if (value === '') {
      const isList = nextLineIsList(lines, i);
      const child = pushContainerFor(parent, key, isList);
      stack.push({ indent, container: child });
    } else {
      parent[key] = parseScalar(value);
    }
    i++;
  }
  return root;
}

function normalize(src: string): string {
  return src.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
}

function stripComment(s: string): string {
  let inS = false;
  let inD = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === '#' && !inS && !inD) return s.slice(0, i).trimEnd();
  }
  return s;
}

function looksLikeKeyValue(s: string): boolean {
  const idx = findColon(s);
  return idx > 0;
}

function splitKeyValue(s: string): [string, string] {
  const idx = findColon(s);
  if (idx < 0) throw new Error('YAML: expected key: value, got: ' + s);
  const key = s.slice(0, idx).trim().replace(/^["']|["']$/g, '');
  const value = s.slice(idx + 1).trim();
  return [key, value];
}

function findColon(s: string): number {
  let inS = false;
  let inD = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    else if (c === ':' && !inS && !inD) {
      if (i + 1 >= s.length || s[i + 1] === ' ') return i;
    }
  }
  return -1;
}

function nextLineIsList(lines: string[], i: number): boolean {
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trimStart().startsWith('#')) continue;
    return l.trimStart().startsWith('- ');
  }
  return false;
}

function parseScalar(v: string): unknown {
  const s = v.trim();
  if (s === '') return null;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (s.startsWith('[') && s.endsWith(']')) return parseFlowList(s.slice(1, -1));
  if (s.startsWith('{') && s.endsWith('}')) return parseFlowMap(s.slice(1, -1));
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^-?\d*\.\d+$/.test(s)) return Number.parseFloat(s);
  return s;
}

function splitFlow(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  let inS = false;
  let inD = false;
  for (const c of s) {
    if (c === "'" && !inD) inS = !inS;
    else if (c === '"' && !inS) inD = !inD;
    if (!inS && !inD) {
      if (c === '[' || c === '{') depth++;
      if (c === ']' || c === '}') depth--;
      if (c === ',' && depth === 0) {
        parts.push(cur);
        cur = '';
        continue;
      }
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim()).filter((p) => p !== '');
}

function parseFlowList(s: string): unknown[] {
  return splitFlow(s).map((p) => parseScalar(p));
}

function parseFlowMap(s: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const part of splitFlow(s)) {
    const idx = findColon(part);
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim().replace(/^["']|["']$/g, '');
    out[k] = parseScalar(part.slice(idx + 1).trim());
  }
  return out;
}

export function isYamlFile(p: string): boolean {
  return /\.ya?ml$/i.test(p);
}

export function parseDocument(text: string, filePath: string): unknown {
  if (isYamlFile(filePath)) return parseYaml(text);
  return JSON.parse(text);
}
