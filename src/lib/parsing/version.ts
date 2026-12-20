/**
 * 解析器版本。解析行为/输出结构变化时递增，并随 ExtractedDocument 写入索引 manifest。
 * 注意：此版本不包含 tokenizer / chunker 版本（分别由 chunking 模块管理）。
 */
export const PARSER_VERSION = "1.0.0";
