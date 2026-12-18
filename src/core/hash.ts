/**
 * 计算文件内容的 SHA-256 十六进制指纹，用于：
 * 1. 检测同名但内容不同的文件（防止串页）
 * 2. 重启重新授权或重选文件时验证内容是否变动（避免沿用旧索引）
 */
export async function computeContentHash(buffer: ArrayBuffer): Promise<string> {
  if (typeof crypto !== 'undefined' && 'subtle' in crypto) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // 兜底非安全上下文（极少数降级环境）：使用 FNV-1a 64-bit 双段哈希 + 字节长度
  const view = new Uint8Array(buffer);
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x100000001b3n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < view.length; i += 1) {
    const byte = BigInt(view[i] ?? 0);
    h1 = ((h1 ^ byte) * prime) & mask;
    h2 = ((h2 ^ (byte + BigInt(i & 0xff))) * prime) & mask;
  }
  return `fnv-${view.length.toString(16)}-${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`;
}

/**
 * 为文档生成稳定且区分路径与内容的唯一标识。
 */
export function buildDocumentId(relativePath: string, contentHash: string): string {
  return `${relativePath}::${contentHash.slice(0, 16)}`;
}
