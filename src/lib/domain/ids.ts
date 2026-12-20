import { createHash, randomUUID } from "node:crypto";

/** 生成带前缀的随机 ID，例如 `doc_...`、`conv_...`。 */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * 稳定 chunk ID：同一文档、同一索引版本（manifestHash）、同一序号可复现；
 * 内容/配置/模型变化时 manifestHash 变化，旧向量不会误关联到新内容。
 * 形态：chk_ + 24 位十六进制。
 */
export function makeChunkId(
  documentId: string,
  chunkIndex: number,
  contentVersion: string,
): string {
  const digest = sha256Hex(`${documentId}|${contentVersion}|${chunkIndex}`);
  return `chk_${digest.slice(0, 24)}`;
}

/** 由文档 + manifestHash 推导确定性索引版本 ID。 */
export function makeIndexVersionId(documentId: string, manifestHash: string): string {
  const digest = sha256Hex(`${documentId}|${manifestHash}`);
  return `iv_${digest.slice(0, 24)}`;
}

/** 由 manifest 关键字段（稳定序列化）计算 manifestHash。 */
export function makeManifestHash(parts: Record<string, string | number>): string {
  const ordered = Object.keys(parts)
    .sort()
    .map((key) => `${key}=${String(parts[key])}`)
    .join("\n");
  return sha256Hex(ordered).slice(0, 32);
}

/** 查询哈希：用于检索追踪，默认不保存原始 query。 */
export function queryHash(query: string): string {
  return sha256Hex(`query:${query.trim()}`).slice(0, 24);
}
