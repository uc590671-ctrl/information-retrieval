import fs from "node:fs/promises";
import { AppError } from "@/lib/domain/errors";

/** 读取待解析文件字节；读取失败统一映射为 DOCUMENT_PARSE_FAILED（不暴露内部路径）。 */
export async function readFileBytes(filePath: string): Promise<Uint8Array> {
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(filePath);
  } catch (error) {
    throw new AppError("DOCUMENT_PARSE_FAILED", "无法读取待解析文件，请确认文件存在且可读。", {
      details: { cause: error instanceof Error ? error.message : String(error) },
    });
  }
  return new Uint8Array(buffer);
}
