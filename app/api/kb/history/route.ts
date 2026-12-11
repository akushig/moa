import { NextResponse } from 'next/server';
import { findRows, kbCall, nextKey, type KbCreds } from '@/lib/kbsec';

// KB증권 Open API 읽기 전용 내역 조회 중계 (서울 icn1 고정 — KB는 해외 IP 차단).
//
//   POST /api/kb/history
//   { "appKey":"…", "appSecret":"…", "tr":"swqa2301", "params":{...}, "pages":5, "debug":true }
//
// tr 은 아래 읽기 전용 TR 화이트리스트만 허용한다. 주문·정정·취소 TR 은 나가지 않는다.
// 응답: { ok, tr, path, pages, count, rows:[…], raw_keys:[…], raw?(debug) }
//   - rows 는 각 페이지 dataBody 에서 찾은 객체 배열을 이어 붙인 것.
//   - KB 응답 필드명이 문서화돼 있지 않아 raw/raw_keys 로 실제 필드를 확인한다.
export const runtime = 'nodejs';
export const preferredRegion = 'icn1';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type TrSpec = { path: string; required: string[]; allowed: string[] };

const TRS: Record<string, TrSpec> = {
  // 계좌 거래내역 (입출금·매매·배당 등 계좌 원장)
  swqa2301: {
    path: '/api/v1/swqa2301',
    required: ['strt_dt', 'end_dt'],
    allowed: ['strt_dt', 'end_dt', 'is_no', 'srt_clsf'],
  },
  // 거래내역 상세 (일자 단위)
  swqm2412: { path: '/api/v1/swqm2412', required: ['inq_dt'], allowed: ['inq_dt', 'dl_sq'] },
  // 일자별 실현손익 (국내)
  ssqm2442: {
    path: '/api/v1/ssqm2442',
    required: ['inq_strt_dt', 'inq_end_dt'],
    allowed: ['inq_strt_dt', 'inq_end_dt', 'is_cd'],
  },
  // 기간별 매매손익 (국내)
  ssqm2392: {
    path: '/api/v1/ssqm2392',
    required: ['ordr_dt_from', 'ordr_dt_to'],
    allowed: ['ordr_dt_from', 'ordr_dt_to', 'is_no'],
  },
  // 해외 주문체결
  spqm2103: {
    path: '/api/v1/spqm2103',
    required: ['ccls_clsf'],
    allowed: ['ccls_clsf', 'ordr_dt', 'dl_clsf'],
  },
  // 해외 당일 매매손익
  spqm2206: {
    path: '/api/v1/spqm2206',
    required: ['ordr_dt'],
    allowed: ['ordr_dt', 'stnd_is_cd', 'std_crncy_f', 'exch_r_aplc_f', 'frgn_stk_mgn_ccd', 'dl_clsf'],
  },
  // 해외 기간별 매매손익
  spqm2207: {
    path: '/api/v1/spqm2207',
    required: ['strt_ordr_dt', 'end_ordr_dt'],
    allowed: ['strt_ordr_dt', 'end_ordr_dt', 'stnd_is_cd', 'std_crncy_f', 'exch_r_aplc_f', 'frgn_stk_mgn_ccd', 'dl_clsf'],
  },
};

function cleanParams(spec: TrSpec, raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of spec.allowed) {
    const v = (raw as Record<string, unknown>)[k];
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s) out[k] = s;
  }
  return out;
}

export async function POST(req: Request) {
  let body: Record<string, any> = {};
  try {
    body = (await req.json()) as Record<string, any>;
  } catch {
    body = {};
  }
  const tr = String(body.tr || '').toLowerCase().trim();
  const spec = TRS[tr];
  if (!spec) {
    return NextResponse.json(
      { ok: false, error: `허용되지 않은 TR 입니다: ${tr || '(없음)'}`, allowed: Object.keys(TRS) },
      { status: 400 },
    );
  }
  const appKey = String(body.appKey || process.env.KB_APP_KEY || '').trim();
  const appSecret = String(body.appSecret || process.env.KB_APP_SECRET || '').trim();
  if (!appKey || !appSecret) {
    return NextResponse.json(
      { ok: false, error: 'appKey/appSecret 이 없습니다 (요청 body 또는 KB_APP_KEY/KB_APP_SECRET).' },
      { status: 400 },
    );
  }
  const params = cleanParams(spec, body.params);
  const missing = spec.required.filter((k) => !params[k]);
  if (missing.length) {
    return NextResponse.json(
      { ok: false, error: `필수 파라미터 누락: ${missing.join(', ')}`, required: spec.required },
      { status: 400 },
    );
  }
  const debug = body.debug === true || new URL(req.url).searchParams.get('debug') === '1';
  const maxPages = Math.min(50, Math.max(1, Number(body.pages || 5) || 5));
  const creds: KbCreds = { appKey, appSecret };

  const rows: Record<string, any>[] = [];
  const rawPages: any[] = [];
  const recordKeys: Record<string, number> = {};
  const firstRecords: Record<string, any[]> = {};
  let key = String(body.start_key || '').trim();
  let pages = 0;
  try {
    for (let i = 0; i < maxPages; i++) {
      const send: Record<string, unknown> = { ...params };
      if (key) {
        send.nxt_key = key;
        send.cn_f = '1';
      }
      const data = await kbCall(creds, spec.path, send);
      pages += 1;
      if (debug && rawPages.length === 0) rawPages.push(data);
      // Record1/Record2 처럼 dataBody 안에 배열이 둘 이상일 수 있다 (findRows 는 첫 배열만 준다).
      if (data && typeof data === 'object') {
        for (const [k, v] of Object.entries(data)) {
          if (Array.isArray(v)) {
            recordKeys[k] = Math.max(recordKeys[k] ?? 0, v.length);
            if (!firstRecords[k]) firstRecords[k] = v as any[];
          }
        }
      }
      const got = findRows(data);
      rows.push(...got);
      const next = nextKey(data);
      if (!next || next === key || got.length === 0) break;
      key = next;
    }
  } catch (e) {
    return NextResponse.json(
      {
        ok: false,
        tr,
        path: spec.path,
        params,
        pages,
        count: rows.length,
        rows,
        error: e instanceof Error ? e.message : String(e),
        ...(debug ? { raw: rawPages[0] ?? null } : {}),
      },
      { status: 502 },
    );
  }

  return NextResponse.json({
    ok: true,
    tr,
    path: spec.path,
    params,
    pages,
    count: rows.length,
    has_more: !!key,
    next_key: key || '',
    rows,
    record_keys: recordKeys,
    raw_keys: rows[0] ? Object.keys(rows[0]) : [],
    records: debug ? firstRecords : undefined,
    raw_keys_page: debug && rawPages[0] ? Object.keys(rawPages[0]) : undefined,
    raw: debug ? rawPages[0] : undefined,
  });
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    usage:
      'POST /api/kb/history  {appKey, appSecret, tr, params, pages?, debug?} — appKey/appSecret 생략 시 서버 env',
    trs: TRS,
  });
}
