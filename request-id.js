// 内网 HTTP 不是安全上下文，Chrome 可能不提供 randomUUID；getRandomValues 在这里仍提供系统加密随机数。
export function requestId(source = globalThis.crypto) {
  if (source?.randomUUID) return source.randomUUID();
  if (!source?.getRandomValues) throw Error("浏览器无法生成请求编号，请换用较新的浏览器");
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const s = Array.from(bytes, n => n.toString(16).padStart(2,"0")).join("");
  return [s.slice(0,8),s.slice(8,12),s.slice(12,16),s.slice(16,20),s.slice(20)].join("-");
}
