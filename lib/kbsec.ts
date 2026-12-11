// KB증권 Open API 공통 클라이언트 (읽기 전용 계좌 조회만).
//
// KB증권 API 는 해외 IP 를 차단하므로 Vercel 함수를 서울(icn1) 리전에 고정해
// 호출한다. 토큰은 함수 인스턴스 메모리에만 캐시하고 로그·파일에 남기지 않는다.
//
// dataHeader 의 ipAddr 는 TR 호출에서 검증된다(비우면 "입력 전문 [dataHeader.ipAddr]을 확인" 오류).
// 함수의 egress IP 를 조회해 넣고, 토큰 발급은 KB 공식 예제처럼 빈 값으로 먼저 시도한다.

const KB_BASE = (process.env.KB_BASE_URL || 'https://developer.kbsec.com:32484').replace(/\/+$/, '');
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
// 서버(Vercel)에는 NIC 가 없어 MAC 은 형식만 맞춰 고정값을 보낸다 (KB 는 형식을 검증).
const FAKE_MAC = '00-00-00-00-00-00';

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

/** Vercel 함수의 egress IP (토큰 발급이 IP를 요구할 때만 쓴다). 실패하면 ''. */
async function serverIp(): Promise<string> {
  if (ipCache && Date.now() - ipCache.at < 10 * 60 * 1000) return ipCache.ip;
  const urls = [
    'https://api.ipify.org?format=json',
    'https://ipinfo.io/ip',
    'https://ifconfig.me/ip',
  ];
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
  return '';
}

type KbRaw = { status: number; json: any; text: string };

async function kbPost(
  path: string,
  header: { ipAddr: string; macAddr: string },
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  timeoutMs = 15000,
): Promise<KbRaw> {
  const res = await fetch(`${KB_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ dataHeader: header, dataBody: body }),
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

function headerOf(r: KbRaw): Record<string, any> {
  const h = r.json?.dataHeader;
  return h && typeof h === 'object' ? (h as Record<string, any>) : {};
}

function errorText(r: KbRaw): string {
  const j = r.json;
  const h = headerOf(r);
  for (const src of [h, j]) {
    if (!src || typeof src !== 'object') continue;
    for (const k of ['processMessage', 'resultMessage', 'o_msg', 'msg', 'message', 'error_description', 'error']) {
      if (src[k]) return String(src[k]);
    }
  }
  const code = h.resultCode ?? h.errorCode;
  if (code) return `code ${String(code)}`;
  return (r.text || '').slice(0, 300);
}

/** HTTP 200 이어도 dataHeader.resultCode 가 200 이 아니면 업무 실패다. */
function isBusinessOk(r: KbRaw): boolean {
  const h = headerOf(r);
  const rc = h.resultCode ?? h.result_code;
  if (rc === undefined || rc === null || String(rc).trim() === '') return true;
  return ['200', '0', '0000'].includes(String(rc).trim());
}

async function issueToken(creds: KbCreds): Promise<{ token: string; ip: string }> {
  const attempts: Array<{ ipAddr: string; macAddr: string }> = [
    { ipAddr: '', macAddr: '' },
  ];
  const ip = ipCache?.ip || (await serverIp());
  if (ip) attempts.push({ ipAddr: ip, macAddr: '00-00-00-00-00-00' });
  let last: string = '';
  for (const header of attempts) {
    const r = await kbPost(
      '/oauth2/token',
      header,
      { appKey: creds.appKey, appSecret: creds.appSecret, grantType: 'client_credentials' },
      {},
      15000,
    );
    const data = r.json?.dataBody ?? r.json;
    const token = data?.access_token;
    if (r.status === 200 && token && isBusinessOk(r)) {
      const ttl = Number(data?.expires_in ?? 86400) || 86400;
      tokenCache = { token: String(token), exp: Date.now() + ttl * 1000, ip: header.ipAddr };
      return { token: String(token), ip: header.ipAddr };
    }
    last = `HTTP ${r.status}: ${errorText(r)}`;
  }
  throw new KbError(`토큰 발급 실패 (${last})`, 0);
}

export async function getToken(creds: KbCreds): Promise<{ token: string; ip: string }> {
  if (tokenCache && Date.now() < tokenCache.exp - TOKEN_MARGIN_MS) {
    return { token: tokenCache.token, ip: tokenCache.ip };
  }
  return issueToken(creds);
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
  const trIp = (await serverIp()) || '127.0.0.1';
  const trMac = FAKE_MAC;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { token } = await getToken(creds);
    const r = await kbPost(
      path,
      { ipAddr: trIp, macAddr: trMac },
      body,
      { Authorization: `bearer ${token}`, appKey: creds.appKey },
    );
    if ((r.status === 401 || r.status === 403) && attempt === 0) {
      invalidateToken();
      continue;
    }
    if (r.status >= 400) {
      throw new KbError(`KB증권 ${path} 실패 (HTTP ${r.status}): ${errorText(r)}`, r.status, r.json);
    }
    if (!isBusinessOk(r)) {
      throw new KbError(`KB증권 ${path} 오류: ${errorText(r)}`, r.status, r.json);
    }
    const data = r.json?.dataBody;
    if (data === undefined) {
      throw new KbError(`KB증권 ${path} 응답에 dataBody 가 없습니다: ${errorText(r)}`, r.status, r.json);
    }
    return data;
  }
  throw new KbError(`KB증권 ${path} 인증 실패`, 401);
}

/** dataBody 안에서 객체 배열을 찾는다 (응답 필드명이 문서화돼 있지 않아 재귀 탐색). */
export function findRows(data: any, maxDepth = 4): Record<string, any>[] {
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

function toNumber(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(String(v).replace(/[, ]/g, ''));
  return Number.isFinite(n) ? n : null;
}

export function numOf(row: Record<string, any>, keys: string[]): number | null {
  for (const k of keys) {
    const n = toNumber(row?.[k]);
    if (n !== null) return n;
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

/** 이름을 모를 때: 키 이름 조각으로 숫자 필드를 찾는다 (KB 필드는 축약형이 많다). */
export function fuzzyNum(
  row: Record<string, any>,
  include: string[],
  exclude: string[] = [],
): number | null {
  for (const [k, v] of Object.entries(row || {})) {
    const key = k.toLowerCase();
    if (!include.some((x) => key.includes(x))) continue;
    if (exclude.some((x) => key.includes(x))) continue;
    const n = toNumber(v);
    if (n !== null) return n;
  }
  return null;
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
