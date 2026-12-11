// KB증권 Open API 공통 클라이언트 (읽기 전용 계좌 조회만).
//
// KB증권 API 는 해외 IP 를 차단하므로 Vercel 함수를 서울(icn1) 리전에 고정해
// 호출한다. 토큰은 함수 인스턴스 메모리에만 캐시하고 로그·파일에 남기지 않는다.

const KB_BASE = (process.env.KB_BASE_URL || 'https://developer.kbsec.com:32484').replace(/\/+$/, '');
const FAKE_MAC = '00-00-00-00-00-00';
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

export type KbCreds = { appKey: string; appSecret: string };

export class KbError extends Error {
  status: number;
  detail?: unknown;
  constructor(message: string, status = 0, detail?: unknown) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

let tokenCache: { token: string; exp: number; ip: string } | null = null;
let ipCache: { ip: string; at: number } | null = null;

/** Vercel 함수가 KB증권에 요청할 때 쓰는 egress IP. 실패하면 루프백. */
async function serverIp(): Promise<string> {
  if (ipCache && Date.now() - ipCache.at < 10 * 60 * 1000) return ipCache.ip;
  const urls = ['https://api.ipify.org?format=json', 'https://ifconfig.me/ip'];
  for (const url of urls) {
    try {
      const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(3000) });
      if (!res.ok) continue;
      const text = (await res.text()).trim();
      const ip = text.startsWith('{') ? String(JSON.parse(text)?.ip || '') : text;
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        ipCache = { ip, at: Date.now() };
        return ip;
      }
    } catch {
      // 다음 후보
    }
  }
  return '127.0.0.1';
}

type KbRaw = { status: number; json: any; text: string };

async function kbPost(
  path: string,
  ip: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  timeoutMs = 15000,
): Promise<KbRaw> {
  const res = await fetch(`${KB_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ dataHeader: { ipAddr: ip, macAddr: FAKE_MAC }, dataBody: body }),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

function errorText(r: KbRaw): string {
  const j = r.json;
  if (j && typeof j === 'object') {
    for (const k of ['o_msg', 'msg', 'message', 'error_description', 'error']) {
      if (j[k]) return String(j[k]);
    }
    const h = j.dataHeader;
    if (h && typeof h === 'object') {
      for (const k of ['o_msg', 'msg', 'message', 'result_msg']) {
        if (h[k]) return String(h[k]);
      }
    }
  }
  return (r.text || '').slice(0, 300);
}

export async function getToken(creds: KbCreds): Promise<{ token: string; ip: string }> {
  const ip = await serverIp();
  if (tokenCache && tokenCache.ip === ip && Date.now() < tokenCache.exp - TOKEN_MARGIN_MS) {
    return { token: tokenCache.token, ip };
  }
  const r = await kbPost(
    '/oauth2/token',
    ip,
    { appKey: creds.appKey, appSecret: creds.appSecret, grantType: 'client_credentials' },
    {},
    15000,
  );
  const data = r.json?.dataBody ?? r.json;
  const token = data?.access_token;
  if (r.status !== 200 || !token) {
    throw new KbError(`토큰 발급 실패 (HTTP ${r.status}): ${errorText(r)}`, r.status);
  }
  const ttl = Number(data?.expires_in ?? 86400) || 86400;
  tokenCache = { token: String(token), exp: Date.now() + ttl * 1000, ip };
  return { token: String(token), ip };
}

export function invalidateToken() {
  tokenCache = null;
}

/** 계좌 조회 TR 호출. dataBody 를 그대로 돌려준다. */
export async function kbCall(
  creds: KbCreds,
  path: string,
  body: Record<string, unknown> = {},
): Promise<any> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { token, ip } = await getToken(creds);
    const r = await kbPost(path, ip, body, {
      Authorization: `Bearer ${token}`,
      appKey: creds.appKey,
    });
    if (r.status === 401 && attempt === 0) {
      invalidateToken();
      continue;
    }
    if (r.status >= 400) {
      throw new KbError(`KB증권 ${path} 실패 (HTTP ${r.status}): ${errorText(r)}`, r.status, r.json);
    }
    const data = r.json?.dataBody;
    if (data === undefined) {
      throw new KbError(`KB증권 ${path} 응답에 dataBody 가 없습니다: ${errorText(r)}`, r.status, r.json);
    }
    const header = r.json?.dataHeader;
    // HTTP 200 이어도 dataHeader 에 실패 코드가 실려 오는 경우가 있다.
    const code = header && typeof header === 'object' ? String(header.result_code ?? header.rslt_cd ?? '') : '';
    if (code && !['0', '200', '0000', 'N'].includes(code) && header?.result_msg) {
      throw new KbError(`KB증권 ${path} 오류: ${header.result_msg}`, r.status, r.json);
    }
    return data;
  }
  throw new KbError(`KB증권 ${path} 인증 실패`, 401);
}

/** dataBody 안에서 객체 배열을 찾는다 (응답 필드명이 문서화돼 있지 않아 재귀 탐색). */
export function findRows(data: any, maxDepth = 3): Record<string, any>[] {
  if (!data || typeof data !== 'object') return [];
  const seen: any[] = [];
  const queue: Array<{ v: any; d: number }> = [{ v: data, d: 0 }];
  while (queue.length) {
    const { v, d } = queue.shift()!;
    if (!v || typeof v !== 'object' || d > maxDepth || seen.includes(v)) continue;
    seen.push(v);
    if (Array.isArray(v)) {
      const objs = v.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
      if (objs.length) return objs as Record<string, any>[];
      continue;
    }
    for (const val of Object.values(v)) {
      if (val && typeof val === 'object') queue.push({ v: val, d: d + 1 });
    }
  }
  return [];
}

export function numOf(row: Record<string, any>, keys: string[]): number | null {
  for (const k of keys) {
    const v = row?.[k];
    if (v === undefined || v === null || v === '') continue;
    const n = Number(String(v).replace(/[, ]/g, ''));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function strOf(row: Record<string, any>, keys: string[]): string {
  for (const k of keys) {
    const v = row?.[k];
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return '';
}

/** 응답의 다음 페이지 키(연속조회). 없으면 빈 문자열. */
export function nextKey(data: any): string {
  if (!data || typeof data !== 'object') return '';
  for (const k of ['nxt_key', 'nxtKey', 'next_key', 'nextKey']) {
    const v = data[k];
    if (v !== undefined && v !== null && String(v).trim()) return String(v).trim();
  }
  return '';
}
