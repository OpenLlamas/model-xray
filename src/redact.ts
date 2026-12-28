/**
 * URL 脱敏：报告与错误回显里绝不能出现凭据。
 *
 * 中转站 baseUrl 可能被写成 https://user:pass@host/v1 或 https://host/v1?key=xxx，
 * 这些值会原样进入可分享的报告（JSON/MD/HTML）与日志回显——等于把凭据发到群里。
 * 脱敏口径：保留 origin + path（够认出是哪个站点），抹掉 userinfo、query、hash；
 * path 段里形如 sk-xxxxxxxx 的片段按 key 处理（个别中转把 key 放在路径里）。
 * query 整体丢弃（凭据最常藏在 query 里），不靠正则去猜哪个参数是 key。
 *
 * 解析失败（非法 URL）或方案非 special 且带 opaque 部分时 origin 恒为字符串 "null"
 * （mailto:/data:/javascript: 等；ftp:/file: 属 special scheme，origin 正常），
 * 这时退化为「砍掉 ?/# 之后 + 抹掉 user:pass@」，宁可信息少也不外泄。
 */
export function redactUrl(raw: string): string {
  const value = String(raw);
  const fallback = (): string => {
    const cut = value.split(/[?#]/)[0] ?? value;
    return cut
      .replace(/^(\s*[a-zA-Z][\w+.-]*:\/\/)[^/@]*@/, '$1')
      .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***');
  };
  let text: string;
  try {
    const parsed = new URL(value);
    if (parsed.origin === 'null') return fallback();
    // 根路径且无 query/hash 时不补尾斜杠：与用户原样书写的形态一致，避免报告里出现「凭空多出的 /」。
    const path = parsed.pathname === '/' && parsed.search === '' && parsed.hash === '' ? '' : parsed.pathname;
    text = `${parsed.origin}${path}`;
  } catch {
    return fallback();
  }
  return text.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***');
}

export interface RedactSecretsOptions {
  /**
   * 运行期实际使用的凭证（client 传入自己的 apiKey）：**无论长度都必须抹掉**——
   * 短 key 被上游回显后同样会随 error/raw 进入证据与可分享报告。
   * 长度 ≥8 时整串全量替换；更短时只替换「独立词边界」处的出现（引号/空白/=/&/:/括号等分隔），
   * 避免把 1–2 字符的短 key 当成普通字母把整段错误文本打花。
   */
  runtimeSecrets?: readonly string[];
}

/**
 * JSON 凭据字段名（大小写不敏感）：覆盖常见 key/token/secret/password 命名。
 * 不含裸 `token`：logprobs 载荷里 `token` 是正常字段（token 文本），抹掉会破坏证据。
 */
const CREDENTIAL_FIELD_SRC =
  '(?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password)';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 短 secret 只在独立词边界处替换（前后不是字母数字/下划线/连字符），避免误伤正文。 */
function redactDelimited(text: string, secret: string): string {
  const escaped = escapeRegExp(secret);
  return text.replace(new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, 'g'), '[redacted]');
}

/**
 * 文本凭据脱敏：错误体/响应体可能被上游原样回显（authorization 头、sk- 形态 key、JSON 凭据字段），
 * 这些字符串会进入 finding、证据与可分享报告。口径：按形态抹掉，不猜测语义；
 * extraSecrets 为「猜测是密钥的额外串」（长度 ≥8 才生效，避免把短串当噪声误伤正文）；
 * 运行期实际使用的 key 走 options.runtimeSecrets（任何长度都抹）。
 */
export function redactSecrets(
  text: string,
  extraSecrets: readonly string[] = [],
  options: RedactSecretsOptions = {},
): string {
  let out = String(text);
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join('[redacted]');
  }
  for (const secret of options.runtimeSecrets ?? []) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    out = secret.length >= 8 ? out.split(secret).join('[redacted]') : redactDelimited(out, secret);
  }
  // Bearer 的字符类含 `=`：中段带 `=` 的 token（部分 OAuth/JWT）旧实现只匹配前缀、会留下后缀。
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]');
  out = out.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***');
  out = out.replace(new RegExp(`("${CREDENTIAL_FIELD_SRC}"\\s*:\\s*")[^"]{6,}(")`, 'gi'), '$1[redacted]$2');
  return out;
}
