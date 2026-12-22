import type { AppConfig } from "@/lib/config";
import { sha256Hex } from "@/lib/domain/ids";
import type { RewriteResult } from "@/lib/domain/types";

/** 缓存边界仅限查询变换。检索、索引兼容性、证据存活检查和答案每次都重新执行。 */
interface Values {
  rewrite: RewriteResult;
  hyde: string;
  embedding: number[];
}

interface Entry {
  value: Values[keyof Values] | Promise<Values[keyof Values]>;
  expiresAt: number;
}

// getConfig 在模型、端点、密钥或参数变化后返回新对象。旧配置的结果不能跨配置复用。
const stores = new WeakMap<AppConfig, Map<string, Entry>>();
const CAPACITY = 128;

export function queryCacheFor(config: AppConfig, knowledgeBaseId: string) {
  const ttl = config.retrieval.cacheTtlSeconds * 1000;
  const entries = stores.get(config) ?? new Map<string, Entry>();
  stores.set(config, entries);
  const hits: Array<keyof Values> = [];

  async function run<K extends keyof Values>(
    task: K,
    inputs: unknown[],
    produce: () => Promise<Values[K]>,
    accept: (value: Values[K]) => boolean = () => true,
  ): Promise<Values[K]> {
    if (!ttl) return produce();
    const key = sha256Hex(JSON.stringify([knowledgeBaseId, task, ...inputs]));
    const now = Date.now();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(id);
    }
    const cached = entries.get(key);
    if (cached) {
      entries.delete(key);
      entries.set(key, cached);
      hits.push(task);
      return cached.value as Promise<Values[K]>;
    }
    // 共享并发请求。成功后才开始计时，失败或校验不通过时允许立即重试。
    const pending = produce();
    const entry: Entry = { value: pending, expiresAt: Infinity };
    if (entries.size >= CAPACITY) entries.delete(entries.keys().next().value!);
    entries.set(key, entry);
    try {
      const value = await pending;
      if (accept(value)) {
        // 避免长期持有绑定到请求上下文的 Promise。
        entry.value = value;
        entry.expiresAt = Date.now() + ttl;
      }
      return value;
    } finally {
      if (entry.expiresAt === Infinity && entries.get(key) === entry) entries.delete(key);
    }
  }

  return { run, hits };
}
