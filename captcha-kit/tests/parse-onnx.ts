/**
 * 纯 TS 解析 ONNX 模型签名 + 字符集。
 *
 * ONNX 是 protobuf 格式，但我们只需要图结构的 input/output 字段，
 * 不需要完整 protobuf 库 —— 用 ONNX 文本化的已知字段偏移做启发式提取。
 * 更稳的做法：onnxruntime-web 加载后读 session.inputNames。
 *
 * 这里做两件事：
 *  1. 读 ddddocr 源码里的字符集 base64 → charset_old.json
 *  2. 用 Node 原生能力做 ONNX 文件头预检（魔数、protobuf 字段粗提）
 */

import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MODELS = join(import.meta.dirname, '..', 'models');

// ── 1. 字符集 ────────────────────────────────────────────────────────────
// ddddocr 1.6 的 charsets.py 直接是 Python 列表字面量：
//   CHARSET_OLD = ['', '掀', '袜', ...]
const charsetsPy = readFileSync(join(import.meta.dirname, '..', 'tests', 'charsets.py'), 'utf8');

/** 解析形如 VAR = [ 'a', 'b', ... ] 的字符串列表字面量 */
const decodeCharset = (src: string, varName: string): string[] => {
  const re = new RegExp(`${varName}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*(?:\\n|$)`);
  const m = re.exec(src);
  if (!m) return [];
  const body = m[1];
  const out: string[] = [];
  // 逐个提取单引号字符串（字符集元素都是单字符或空串）
  const itemRe = /'((?:[^'\\]|\\.)*)'/g;
  let it: RegExpExecArray | null;
  while ((it = itemRe.exec(body)) !== null) {
    out.push(it[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\'));
  }
  return out;
};

const oldList = decodeCharset(charsetsPy, 'CHARSET_OLD');
const betaList = decodeCharset(charsetsPy, 'CHARSET_BETA');

if (oldList.length > 0) {
  const obj = { word: oldList, channel: 1 };
  writeFileSync(join(MODELS, 'charset_old.json'), JSON.stringify(obj));
  console.log(`charset_old: ${oldList.length} 字符`);
  console.log(`  索引 0/1/2: ${JSON.stringify(oldList.slice(0, 3))}`);
}
if (betaList.length > 0) {
  writeFileSync(join(MODELS, 'charset_beta.json'), JSON.stringify({ word: betaList, channel: 1 }));
  console.log(`charset_beta: ${betaList.length} 字符`);
}

// ── 2. ONNX 签名预检（不依赖 protobuf 库） ──────────────────────────────
// ONNX = protobuf。graph.input 是 repeated ValueInfoProto。
// 每个 ValueInfoProto: field 1 = name (string), field 2 = type (TypeProto)
// TypeProto.tensor_type: field 1 = elem_type, field 2 = shape (TensorShapeProto)
// TensorShapeProto.dim: repeated Dimension, field 1 = dim_value (int64)
//
// 我们用 protobuf 的 varint / length-delimited 基本解码器。
function readVarint(buf: Uint8Array, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let p = pos;
  while (true) {
    const b = buf[p++];
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return { value: result, next: p };
}

function readTag(buf: Uint8Array, pos: number): { field: number; wireType: number; next: number } {
  const { value, next } = readVarint(buf, pos);
  return { field: value >>> 3, wireType: value & 7, next };
}

/** 解析 ModelProto 顶层，找到 field 7 (graph) */
function findGraph(buf: Uint8Array): Uint8Array | undefined {
  let pos = 0;
  while (pos < buf.length) {
    const { field, wireType, next } = readTag(buf, pos);
    if (wireType === 2) {
      const { value: len, next: dataStart } = readVarint(buf, next);
      if (field === 7) return buf.subarray(dataStart, dataStart + len);
      pos = dataStart + len;
    } else if (wireType === 0) {
      const r = readVarint(buf, next);
      pos = r.next;
    } else {
      break;
    }
  }
  return undefined;
}

/** 解析 GraphProto，提取 input(field 11) / output(field 12) 的 name 与 shape */
function parseValueInfos(buf: Uint8Array, fieldNo: number): Array<{ name: string; shape: number[]; dtype: number }> {
  const out: Array<{ name: string; shape: number[]; dtype: number }> = [];
  let pos = 0;
  while (pos < buf.length) {
    const { field, wireType, next } = readTag(buf, pos);
    if (wireType === 2) {
      const { value: len, next: dataStart } = readVarint(buf, next);
      const slice = buf.subarray(dataStart, dataStart + len);
      if (field === fieldNo) {
        // ValueInfoProto: 1=name, 2=type
        let p = 0;
        let name = '';
        let dtype = 0;
        let shape: number[] = [];
        while (p < slice.length) {
          const t = readTag(slice, p);
          if (t.wireType === 2) {
            const L = readVarint(slice, t.next);
            const inner = slice.subarray(L.next, L.next + L.value);
            if (t.field === 1) {
              name = Buffer.from(inner).toString('utf8');
            } else if (t.field === 2) {
              // TypeProto: field 1 = tensor_type
              let q = 0;
              while (q < inner.length) {
                const t2 = readTag(inner, q);
                if (t2.wireType === 2) {
                  const L2 = readVarint(inner, t2.next);
                  const tt = inner.subarray(L2.next, L2.next + L2.value);
                  if (t2.field === 1) {
                    // TensorTypeProto: 1=elem_type, 2=shape
                    let r = 0;
                    while (r < tt.length) {
                      const t3 = readTag(tt, r);
                      if (t3.wireType === 0 && t3.field === 1) {
                        dtype = readVarint(tt, t3.next).value;
                        r = readVarint(tt, t3.next).next;
                      } else if (t3.wireType === 2 && t3.field === 2) {
                        const L3 = readVarint(tt, t3.next);
                        const sh = tt.subarray(L3.next, L3.next + L3.value);
                        // TensorShapeProto: repeated dim (field 1)
                        let s = 0;
                        while (s < sh.length) {
                          const t4 = readTag(sh, s);
                          if (t4.wireType === 2 && t4.field === 1) {
                            const L4 = readVarint(sh, t4.next);
                            const dim = sh.subarray(L4.next, L4.next + L4.value);
                            let d = 0;
                            let val = -1;
                            while (d < dim.length) {
                              const t5 = readTag(dim, d);
                              if (t5.wireType === 0 && t5.field === 1) {
                                val = readVarint(dim, t5.next).value;
                                d = readVarint(dim, t5.next).next;
                              } else if (t5.wireType === 2) {
                                const L5 = readVarint(dim, t5.next);
                                d = L5.next + L5.value;
                              } else if (t5.wireType === 0) {
                                d = readVarint(dim, t5.next).next;
                              } else break;
                            }
                            shape.push(val);
                            if (shape.length > 8) break; // 防御：形状维度异常
                          } else if (t4.wireType === 2) {
                            const L4 = readVarint(sh, t4.next);
                            s = L4.next + L4.value;
                          } else if (t4.wireType === 0) {
                            s = readVarint(sh, t4.next).next;
                          } else break;
                        }
                        r = L3.next + L3.value;
                      } else if (t3.wireType === 2) {
                        const L3 = readVarint(tt, t3.next);
                        r = L3.next + L3.value;
                      } else if (t3.wireType === 0) {
                        r = readVarint(tt, t3.next).next;
                      } else break;
                    }
                  }
                  q = L2.next + L2.value;
                } else if (t2.wireType === 0) {
                  q = readVarint(inner, t2.next).next;
                } else break;
              }
            }
            p = L.next + L.value;
          } else if (t.wireType === 0) {
            p = readVarint(slice, t.next).next;
          } else break;
        }
        out.push({ name, shape, dtype });
      }
      pos = dataStart + len;
    } else if (wireType === 0) {
      pos = readVarint(buf, next).next;
    } else break;
  }
  return out;
}

console.log('\n== ONNX 模型签名 ==');
for (const f of readdirSync(MODELS).filter((x) => x.endsWith('.onnx'))) {
  const p = join(MODELS, f);
  const buf = new Uint8Array(readFileSync(p));
  const graph = findGraph(buf);
  if (!graph) {
    console.log(`  ${f}: 未找到 graph（可能不是 ONNX）`);
    continue;
  }
  const inputs = parseValueInfos(graph, 11);
  const outputs = parseValueInfos(graph, 12);
  console.log(`  ${f} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`    inputs : ${inputs.map((i) => `${i.name}${JSON.stringify(i.shape)}:t${i.dtype}`).join(' | ')}`);
  console.log(`    outputs: ${outputs.map((i) => `${i.name}${JSON.stringify(i.shape)}:t${i.dtype}`).join(' | ')}`);
}

void statSync;
