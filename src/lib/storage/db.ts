import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getConfig } from "@/lib/config";
import { SCHEMA_SQL } from "./schema";

export type Db = DatabaseSync;

interface DbHolder {
  db: DatabaseSync;
  path: string;
}

declare global {
  // eslint-disable-next-line no-var
  var __docRagDbHolder: DbHolder | undefined;
}

function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  if (dbPath !== ":memory:") {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
    } catch {
      // WAL 不可用的文件系统上退回默认 journal 模式。
    }
  }
  db.exec(SCHEMA_SQL);
  ensureMigrations(db);
  return db;
}

/** 轻量、幂等的列迁移（CREATE TABLE IF NOT EXISTS 不会给旧表加列）。 */
function ensureMigrations(db: DatabaseSync): void {
  try {
    const cols = db.prepare(`PRAGMA table_info(jobs)`).all() as Array<{ name?: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === "request_id")) {
      db.exec(`ALTER TABLE jobs ADD COLUMN request_id TEXT`);
    }
  } catch {
    // 迁移失败不阻断启动；旧库上仅缺少 requestId 关联字段。
  }
}

/** 进程内单例数据库连接（按配置的 dbPath）。 */
export function getDb(): DatabaseSync {
  const config = getConfig();
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  const holder = globalThis.__docRagDbHolder;
  if (holder && holder.path === config.dbPath) {
    return holder.db;
  }
  if (holder) {
    try {
      holder.db.close();
    } catch {
      // ignore
    }
  }
  const db = openDatabase(config.dbPath);
  globalThis.__docRagDbHolder = { db, path: config.dbPath };
  return db;
}

/** 显式关闭连接（脚本/测试使用）。 */
export function closeDb(): void {
  const holder = globalThis.__docRagDbHolder;
  if (holder) {
    try {
      holder.db.close();
    } catch {
      // ignore
    }
    globalThis.__docRagDbHolder = undefined;
  }
}

/** 测试专用：关闭连接并清空全局状态。数据文件由调用方清理。 */
export function resetDbForTests(): void {
  closeDb();
}

/**
 * 同步事务。已在事务中时使用 SAVEPOINT 实现可嵌套事务。
 * 使用 BEGIN IMMEDIATE 先拿写锁，避免并发写冲突。
 */
export function withTransaction<T>(fn: () => T): T {
  const db = getDb();
  if (db.isTransaction) {
    const savepoint = `sp_${Math.random().toString(36).slice(2, 10)}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO ${savepoint}`);
        db.exec(`RELEASE ${savepoint}`);
      } catch {
        // ignore nested rollback failure; outer transaction will handle it
      }
      throw error;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw error;
  }
}

export type Row = Record<string, unknown>;

export function rows<T = Row>(sql: string, ...params: unknown[]): T[] {
  const stmt = getDb().prepare(sql);
  return stmt.all(...(params as never[])) as unknown as T[];
}

export function row<T = Row>(sql: string, ...params: unknown[]): T | undefined {
  const stmt = getDb().prepare(sql);
  return stmt.get(...(params as never[])) as unknown as T | undefined;
}

export function run(sql: string, ...params: unknown[]): { changes: number } {
  const stmt = getDb().prepare(sql);
  const result = stmt.run(...(params as never[]));
  return { changes: Number(result.changes ?? 0) };
}

export function asString(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

export function asNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

export function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseJsonColumn<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value === "") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function boolToInt(value: boolean): number {
  return value ? 1 : 0;
}
