import { NextResponse } from 'next/server';
import {
  findRows,
  fuzzyNum,
  kbCall,
  nextKey,
  numOf,
  strOf,
  type KbCreds,
} from '@/lib/kbsec';

// KB증권 Open API 는 해외 IP 를 차단한다. 서울 리전에서만 호출되도록 고정.
export const runtime = 'nodejs';
export const preferredRegion = 'icn1';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Row = Record<string, any>;

// 읽기 전용 계좌 조회 TR 만 중계한다 (주문·정정·취소 TR 은 이 라우트로 나가지 않는다).
//   SSQM0004 예수금내역 · SSQM2952 잔고현황(체결기준) · (폴백) SSQM1801 국내보유 · SPQM2226 해외보유
const DEPOSIT_KR_KEYS = ['nxt2_dy_tfnd', 'ndy_tfnd', 'tdy_tfnd_amt'];
const DEPOSIT_ORDR_KEYS = ['ordr_psbl_amt'];
const FX_CASH_KEYS = ['fcrncy_tfnd_krw_exch_amt'];
const TOTAL_KEYS = ['nt_asts_val_amt', 'val_amt_sum'];

function cleanSymbol(s: string) {
  const v = (s || '').trim();
  return /^A\d{6}$/.test(v) ? v.slice(1) : v;
}

/** SSQM2952 Record1 한 행 → 통일된 보유 종목 (평가액·손익은 KB가 원화로 준다). */
function mapBalanceRow(r: Row) {
  const currency = (strOf(r, ['crncy_cd', 'crncy', 'currency']) || 'KRW').toUpperCase();
  const qty = numOf(r, ['hld_q']) ?? (numOf(r, ['hld_q_p6']) !== null ? (numOf(r, ['hld_q_p6']) as number) / 1e6 : null);
  return {
    symbol: cleanSymbol(strOf(r, ['is_cd', 'is_no', 'stnd_is_cd'])),
    name: strOf(r, ['is_nm', 'is_nm_kor', 'prdt_name']),
    market: currency === 'KRW' ? 'KR' : 'US',
    currency,
    qty,
    avg: numOf(r, ['byng_avr_prc', 'pchs_avg_prc']),
    price: numOf(r, ['now_prc', 'prsnt_prc']),
    value_krw: numOf(r, ['val_amt']),
    unreal_krw: numOf(r, ['val_pl']),
    rate: numOf(r, ['val_yld']),
  };
}

async function paged(creds: KbCreds, path: string, base: Record<string, unknown>, maxPages = 5) {
  const rows: Row[] = [];
  const pages: any[] = [];
  let key = '';
  for (let i = 0; i < maxPages; i++) {
    const body: Record<string, unknown> = { ...base };
    if (key) {
      body.nxt_key = key;
      body.cn_f = '1';
    }
    const data = await kbCall(creds, path, body);
    pages.push(data);
    const got = findRows(data);
    rows.push(...got);
    const next = nextKey(data);
    if (!next || next === key || got.length === 0) break;
    key = next;
  }
  return { rows, pages };
}

export async function POST(req: Request) {
  const url = new URL(req.url);
  let body: Record<string, any> = {};
  try {
    body = (await req.json()) as Record<string, any>;
  } catch {
    body = {};
  }
  const debug = body.debug === true || url.searchParams.get('debug') === '1';

  const appKey = String(body.appKey || process.env.KB_APP_KEY || '').trim();
  const appSecret = String(body.appSecret || process.env.KB_APP_SECRET || '').trim();
  if (!appKey || !appSecret) {
    return NextResponse.json(
      {
        ok: false,
        error:
          'appKey/appSecret 이 없습니다. 요청 body 로 넘기거나 Vercel 환경변수 KB_APP_KEY/KB_APP_SECRET 을 설정하세요.',
      },
      { status: 400 },
    );
  }
  const creds: KbCreds = { appKey, appSecret };
  const errors: Record<string, string> = {};
  const raw: Record<string, any> = {};

  // 1) 예수금 (원화)
  let depData: any = null;
  try {
    depData = await kbCall(creds, '/api/v1/ssqm0004', {});
    if (debug) raw.ssqm0004 = depData;
  } catch (e) {
    errors.deposit = e instanceof Error ? e.message : String(e);
  }

  // 2) 잔고현황(체결기준) — 국내·해외 보유 종목을 원화 평가로 모두 준다
  let balData: any = null;
  let holdings: ReturnType<typeof mapBalanceRow>[] = [];
  try {
    balData = await kbCall(creds, '/api/v1/ssqm2952', { excg_mktpr_ccd: 'A' });
    holdings = findRows(balData)
      .map(mapBalanceRow)
      .filter((h) => h.symbol && (h.qty ?? 0) > 0);
    if (debug) raw.ssqm2952 = balData;
  } catch (e) {
    errors.balance = e instanceof Error ? e.message : String(e);
  }

  // 3) 폴백: 잔고현황이 비어 있으면 국내(SSQM1801)·해외(SPQM2226)를 따로 부른다
  if (holdings.length === 0) {
    try {
      const kr = await paged(creds, '/api/v1/ssqm1801', { inq_clsf: '0', mkt_tm_ccd: '1' });
      for (const r of kr.rows) {
        const qty = numOf(r, ['gnrl_q', 'bal_q', 'hld_q']);
        if (!qty) continue;
        holdings.push({
          symbol: cleanSymbol(strOf(r, ['is_no', 'is_cd'])),
          name: strOf(r, ['is_nm']),
          market: 'KR',
          currency: 'KRW',
          qty,
          avg: null,
          price: null,
          value_krw: null,
          unreal_krw: null,
          rate: null,
        });
      }
      if (debug) raw.ssqm1801 = kr.pages;
    } catch (e) {
      errors.holdings_kr = e instanceof Error ? e.message : String(e);
    }
    try {
      const us = await paged(creds, '/api/v1/spqm2226', { std_crncy_f: '1', exch_r_aplc_f: '2', fee_clsf: '0' });
      for (const r of us.rows) {
        const qty = numOf(r, ['frgn_hld_q_p6']) !== null
          ? (numOf(r, ['frgn_hld_q_p6']) as number) / 1e6
          : numOf(r, ['bal_q', 'hld_q']);
        if (!qty) continue;
        holdings.push({
          symbol: cleanSymbol(strOf(r, ['is_cd', 'stnd_is_cd'])),
          name: strOf(r, ['is_nm']),
          market: 'US',
          currency: (strOf(r, ['crncy_cd']) || 'USD').toUpperCase(),
          qty,
          avg: numOf(r, ['byng_avr_prc_p4']),
          price: numOf(r, ['now_prc_p4']),
          value_krw: numOf(r, ['krw_val_amt']),
          unreal_krw: numOf(r, ['krw_exch_val_pl']),
          rate: numOf(r, ['yld']),
        });
      }
      if (debug) raw.spqm2226 = us.pages;
    } catch (e) {
      errors.holdings_us = e instanceof Error ? e.message : String(e);
    }
  }

  // 4) 예수금 = 원화 예수금(D+2) + 외화예수금 원화환산
  const krwCash = depData ? numOf(depData, DEPOSIT_KR_KEYS) : null;
  const fxCashKrw = balData ? numOf(balData, FX_CASH_KEYS) ?? 0 : 0;
  const ordrPsbl = depData ? numOf(depData, DEPOSIT_ORDR_KEYS) : null;
  let depositKrw: number | null = null;
  if (krwCash !== null) depositKrw = krwCash + (fxCashKrw || 0);
  else if (balData) {
    const fromBal = numOf(balData, ['nxt2_dy_tfnd', 'ndy_tfnd', 'dy_tfnd']);
    if (fromBal !== null) depositKrw = fromBal + (fxCashKrw || 0);
  }

  const kr = holdings.filter((h) => h.market === 'KR');
  const us = holdings.filter((h) => h.market === 'US');
  const holdingsKrw = holdings.reduce((a, h) => a + (h.value_krw ?? 0), 0);
  const totalFromBalance = balData ? numOf(balData, TOTAL_KEYS) : null;
  const crossCheck =
    totalFromBalance !== null && depositKrw !== null
      ? Math.round(totalFromBalance - (holdingsKrw + depositKrw))
      : null;

  const ok =
    Object.keys(errors).length === 0 ||
    (holdings.length > 0 && !errors.balance);

  return NextResponse.json({
    ok,
    source: 'kbsec',
    as_of: new Date().toISOString(),
    accounts: 1,
    deposit: {
      krw: depositKrw,
      krw_cash: krwCash,
      fx_cash_krw: fxCashKrw || 0,
      orderable: ordrPsbl,
      count: depositKrw !== null ? 1 : 0,
    },
    holdings_kr: kr,
    holdings_us: us,
    totals: {
      holdings_krw: holdingsKrw,
      total_from_balance: totalFromBalance,
      cross_check_diff: crossCheck,
      count: holdings.length,
    },
    errors,
    raw: debug ? raw : undefined,
    raw_keys: debug
      ? {
          balance: Object.keys(balData ?? {}).slice(0, 40),
          balance_row: Object.keys(findRows(balData)[0] ?? {}),
          deposit: Object.keys(depData ?? {}),
        }
      : undefined,
  });
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    usage: 'POST /api/kb/sync  body: {"appKey":"…","appSecret":"…"} (생략 시 서버 환경변수 사용)',
    reads: ['SSQM0004 예수금', 'SSQM2952 잔고현황(국내·해외)', 'SSQM1801/SPQM2226 폴백'],
  });
}
