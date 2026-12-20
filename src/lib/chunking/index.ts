/**
 * Chunk 切分模块公共入口。
 *
 * - `splitIntoChunks(extracted, { maxTokens, overlapTokens })`：确定性切分，返回 ChunkDraft[]；
 * - `deduplicateChunks(chunks)`：仅合并规范化后文本完全相同的 chunk，保留全部来源位置；
 * - `countTokens` / `takeTokenTail` / `splitTextByTokens`：gpt-tokenizer o200k_base 真实计量；
 * - `chunkConfigHash`：配置 + tokenizer/chunker 版本的稳定短 hash（16 位 hex）；
 * - `makeChunkId`：直接再导出 domain/ids 的稳定 ID 实现。
 *
 * 偏移单位：UTF-16 code unit。`startOffset/endOffset` 仅当 chunk 完全落在一页的规范化
 * 文本（normalizeText 之后）内时给出，相对该页文本；跨页时不给，改由
 * metadata.sourceLocations[] 逐页记录 `startOffset/endOffset`。
 */
export {
  TOKENIZER_NAME,
  TOKENIZER_VERSION,
  TOKENIZER_ENCODING,
  countTokens,
  encodeTokens,
  decodeTokens,
  takeTokenTail,
  splitTextByTokens,
  type TokenSlice,
} from "./tokenizer";
export {
  CHUNKER_VERSION,
  DEFAULT_CHUNKING_CONFIG,
  PAGE_SEPARATOR,
  validateChunkingConfig,
  chunkConfigHash,
  splitIntoChunks,
  deduplicateChunks,
  makeChunkId,
  type ChunkingConfig,
} from "./split";
