import tls from "node:tls";

let attempted = false;

/**
 * 有些 macOS 环境把可用的根证书放在系统钥匙串里，而 Node 自带的是 Mozilla 根证书
 * 列表；直接 fetch 外部模型服务可能报 SELF_SIGNED_CERT_IN_CHAIN。
 *
 * Node 22.15+ 支持读取并合并系统 CA（getCACertificates / setDefaultCACertificates）。
 * 这里做一次 best-effort 合并；失败时保持 Node 默认证书列表不变。
 */
export function ensureSystemCaCertificates(): void {
  if (attempted) return;
  attempted = true;
  try {
    const defaults = tls.getCACertificates("default");
    const system = tls.getCACertificates("system");
    if (system.length === 0) return;
    const seen = new Set(defaults);
    const merged = [...defaults, ...system.filter((cert) => !seen.has(cert))];
    if (merged.length > defaults.length) {
      tls.setDefaultCACertificates(merged);
    }
  } catch {
    // 仅尽力而为：不支持该 API 或读取系统证书失败时，继续使用 Node 默认值。
  }
}
