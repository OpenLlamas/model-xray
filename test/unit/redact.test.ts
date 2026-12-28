import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, redactUrl } from '../../src/redact.js';

test('redactUrl：抹掉 userinfo 与 query/hash，保留 origin + path', () => {
  assert.equal(redactUrl('https://relay.example.com/v1'), 'https://relay.example.com/v1');
  assert.equal(redactUrl('https://user:pass@relay.example.com/v1'), 'https://relay.example.com/v1');
  assert.equal(redactUrl('https://relay.example.com/v1?key=sk-secret#frag'), 'https://relay.example.com/v1');
  assert.equal(redactUrl('https://relay.example.com'), 'https://relay.example.com', '根路径不应凭空多出尾斜杠');
  assert.equal(redactUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
  // 非法 URL：退化为「砍掉 ?/# 之后」，仍不得回显凭据
  assert.equal(redactUrl('not-a-url?key=sk-secret'), 'not-a-url');
  assert.ok(!redactUrl('https://user:pass@relay.example.com/v1').includes('pass'));
  assert.ok(!redactUrl('https://relay.example.com/v1?key=sk-secret').includes('sk-secret'));
});

test('redactUrl：path 段里的 key 片段必须遮蔽（部分中转把 key 放在路径里）', () => {
  assert.equal(redactUrl('https://relay.example.com/sk-abcdef123456/v1'), 'https://relay.example.com/sk-***/v1');
  // 短片段不是 key：不动（避免把正常模型名/路径改掉）
  assert.equal(redactUrl('https://relay.example.com/v1/sk-abc'), 'https://relay.example.com/v1/sk-abc');
});

test('redactUrl：非 http(s) 方案（origin 恒为 "null"）不得输出 "null/path"', () => {
  // file: 与 mailto: 是 non-special scheme，URL.origin 恒为字符串 "null"，直接拼接会得到 "null/C:/x"。
  // ftp:/file: 里的 ftp 属 special scheme，origin 正常，不走这条分支。
  assert.equal(redactUrl('file:///C:/secrets/key.txt'), 'file:///C:/secrets/key.txt');
  assert.ok(!redactUrl('file:///C:/x').startsWith('null'));
  assert.equal(redactUrl('mailto:ops@relay.example.com?subject=sk-secret'), 'mailto:ops@relay.example.com');
  assert.equal(redactUrl('ftp://user:pass@files.example.com/x?y=1'), 'ftp://files.example.com/x');
});

test('redactUrl：userinfo 的各种形态都被抹掉（只有用户名／空密码）', () => {
  assert.equal(redactUrl('https://user@relay.example.com/v1'), 'https://relay.example.com/v1');
  assert.equal(redactUrl('https://user:@relay.example.com/v1'), 'https://relay.example.com/v1');
  assert.equal(redactUrl('https://:pass@relay.example.com/v1'), 'https://relay.example.com/v1');
  assert.equal(redactUrl('https://u:p@relay.example.com:8443/v1?k=sk-abcdef123456'), 'https://relay.example.com:8443/v1');
});

test('redactUrl：query 里的凭据整段丢弃（不靠猜哪个参数是 key）', () => {
  assert.equal(redactUrl('https://relay.example.com/v1?key=sk-abcdef123456'), 'https://relay.example.com/v1');
  assert.equal(redactUrl('https://relay.example.com/v1?token=abcdef123456&x=1'), 'https://relay.example.com/v1');
  assert.ok(!redactUrl('https://relay.example.com/v1?token=abcdef123456').includes('abcdef123456'));
  // 不可解析的串同样砍掉 ?/# 之后（query 里的凭据不留）
  assert.equal(redactUrl('weird host/v1?token=abcdef123456'), 'weird host/v1');
  assert.equal(redactUrl(' https://user:pass@bad host/v1'), ' https://bad host/v1');
  assert.equal(redactUrl(' \thttps://user:pass@bad host/sk-abcdef123456?key=sk-secret123456'), ' \thttps://bad host/sk-***');
});

test('redactSecrets：抹掉 sk- 形态 key、Bearer 头、JSON 凭据字段与运行期实际 key', () => {
  assert.equal(redactSecrets('invalid key sk-abcdef123456'), 'invalid key sk-***');
  assert.equal(redactSecrets('authorization: Bearer abcdef1234567890'), 'authorization: Bearer [redacted]');
  assert.equal(
    redactSecrets('{"api_key":"abcdef123456","model":"m"}'),
    '{"api_key":"[redacted]","model":"m"}',
  );
  assert.equal(redactSecrets('echo CUSTOMKEY-123456', ['CUSTOMKEY-123456']), 'echo [redacted]');
  // 幂等：已脱敏文本再脱敏不变
  assert.equal(redactSecrets('{"api_key":"[redacted]"}'), '{"api_key":"[redacted]"}');
  // 短串不得当 key（避免误伤正文）
  assert.equal(redactSecrets('token abc', ['abc']), 'token abc');
  // 非凭据文本原样返回
  assert.equal(redactSecrets('HTTP 503: system cpu overloaded'), 'HTTP 503: system cpu overloaded');
});

test('redactSecrets：Bearer 中段含 `=` 的 token 与扩展 JSON 凭据字段（password/refresh_token/client_secret）也必须抹掉', () => {
  assert.equal(redactSecrets('authorization: Bearer abc=def=ghi123456'), 'authorization: Bearer [redacted]');
  assert.equal(redactSecrets('{"password":"hunter2hunter2"}'), '{"password":"[redacted]"}');
  assert.equal(redactSecrets('{"refresh_token":"abcdef123456"}'), '{"refresh_token":"[redacted]"}');
  assert.equal(redactSecrets('{"client_secret":"abcdef123456"}'), '{"client_secret":"[redacted]"}');
  // 非凭据字段不动；裸 `token` 字段不得抹（logprobs 载荷里它是正常 token 文本）
  assert.equal(redactSecrets('{"model":"gpt-4o"}'), '{"model":"gpt-4o"}');
  assert.equal(
    redactSecrets('{"token":"longtokenvalue","logprob":-0.1}'),
    '{"token":"longtokenvalue","logprob":-0.1}',
  );
});

test('redactSecrets：运行期 key 无论长度都不得留在文本里（短 key 只替换独立词边界处）', () => {
  // 长 key：全量替换（与 extraSecrets 口径一致）
  assert.equal(redactSecrets('key=CUSTOMKEY-123456&x=1', [], { runtimeSecrets: ['CUSTOMKEY-123456'] }), 'key=[redacted]&x=1');
  // 短 key（<8）：独立词边界处必须抹掉——引号/空白/=/&/:/括号等分隔都算边界
  assert.equal(redactSecrets('invalid api key: k9', [], { runtimeSecrets: ['k9'] }), 'invalid api key: [redacted]');
  assert.equal(redactSecrets('{"api_key":"k9"}', [], { runtimeSecrets: ['k9'] }), '{"api_key":"[redacted]"}');
  assert.equal(redactSecrets('Authorization: Bearer k9', [], { runtimeSecrets: ['k9'] }), 'Authorization: Bearer [redacted]');
  assert.equal(redactSecrets('?key=k9&x=1', [], { runtimeSecrets: ['k9'] }), '?key=[redacted]&x=1');
  // 短 key 嵌在更长单词里不算回显凭证：不动，避免把正文打花
  assert.equal(redactSecrets('token k9x rejected', [], { runtimeSecrets: ['k9'] }), 'token k9x rejected');
  // 空串不得把整段文本打花
  assert.equal(redactSecrets('plain text', [], { runtimeSecrets: [''] }), 'plain text');
});
