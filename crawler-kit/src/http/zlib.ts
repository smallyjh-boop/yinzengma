/** 复用 node:zlib，集中导出（便于替换/打桩）。 */
import { gunzipSync, inflateSync, brotliDecompressSync, gzipSync, deflateSync, brotliCompressSync } from 'node:zlib';

export const zlibSync = { gunzipSync, inflateSync, brotliDecompressSync, gzipSync, deflateSync, brotliCompressSync };
