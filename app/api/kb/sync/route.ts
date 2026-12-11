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

// 읽기 전용 계좌 조회 TR 만 중계한다 (주문·정정·취소 TR 은 이 라우트로 나가지 않는다).
const KR_HOLDINGS_KEYS = [
  'stnd_is_cd', 'shrt_is_cd', 'symbl_is_cd', 'is_cd', 'is_no', 'pdno', 'shtn_pdno', 'shrt_cd',
];
const KR_NAME_KEYS = ['is_nm', 'is_nm_kor', 'hgrk_is_nm', 'prdt_name', 'is_nm_eng'];
const KR_QTY_KEYS = ['bal_q', 'hld_q', 'bal_qty', 'hldg_qty', 'acnt_bal_q', 'dps_q', 'jqtty', 'qty'];
const KR_AVG_KEYS = ['pchs_avg_prc', 'avg_prc', 'pchs_avg_pric', 'avg_unpr', 'fnnc_avg_prc', 'pchs_avg'];
const KR_PRICE_KEYS = ['now_prc', 'prsnt_prc', 'cur_prc', 'last_prc', 'evlu_prc'];
const KR_VALUE_KEYS = ['evlu_amt', 'vltn_amt', 'mkt_val_amt', 'evlu_amt_krw', 'eval_amt'];
const KR_UNREAL_KEYS = ['evlu_pfls_amt', 'vltn_pfls_amt', 'unrealized_pfls_amt'];

const US_SYMBOL_KEYS = ['stnd_is_cd', 'shrt_is_cd', 'symbl_is_cd', 'symbl_cd', 'shrt_cd', 'is_cd', 'sym_cd', 'ticker', 'is_no', 'pdno'];
const US_NAME_KEYS = ['is_nm', 'is_nm_kor', 'hgrk_is_nm', 'prdt_name', 'is_nm_eng'];
const US_QTY_KEYS = ['bal_q', 'hld_q', 'bal_qty', 'hldg_qty', 'cblc_q13', 'jqtty', 'qty'];
const US_AVG_KEYS = ['pchs_avg_prc', 'avg_unpr', 'avg_prc', 'pchs_avg_pric', 'fnnc_avg_prc'];
const US_PRICE_KEYS = ['now_prc', 'prsnt_prc', 'cur_prc', 'last_prc', 'evlu_prc'];
const US_VALUE_KEYS = ['evlu_amt', 'vltn_amt', 'mkt_val_amt', 'evlu_amt_krw', 'eval_amt'];
const US_UNREAL_KEYS = ['evlu_pfls_amt', 'vltn_pfls_amt', 'unrealized_pfls_amt'];
const US_CRNCY_KEYS = ['crncy_cd', 'tr_crncy_cd', 'stnd_crncy_cd', 'crncy', 'cur_cd', 'currency'];

const DEPOSIT_KEYS = ['dps_amt', 'dps', 'dnca', 'dpst_amt', 'dps_amt_sum', 'cash_amt', 'bal_amt', 'acnt_bal'];
const TOTAL_KEYS = ['tot_evlu_amt', 'tot_est_amt', 'tot_amt', 'tot_vltn_amt'];

type Row = Record<string, any>;

function normKr(rows: Row[]) {
  return rows
    .map((r) => {
      const qty = numOf(r, KR_QTY_KEYS) ?? fuzzyNum(r, ['bal_q', 'hld_q', 'hldg_qty'], ['psbl', 'ordr', 'sale']);
      const avg = numOf(r, KR_AVG_KEYS) ?? fuzzyNum(r, ['avg_prc', 'avg_prc', 'pchs_avg'], []);
      const value = numOf(r, KR_VALUE_KEYS) ?? fuzzyNum(r, ['evlu_amt', 'vltn_amt', 'eval_amt'], ['pfls', 'sum', 'prcs']);
      const price = numOf(r, KR_PRICE_KEYS) ?? (qty && value ? value / qty : null);
      const unreal = numOf(r, KR_UNREAL_KEYS) ?? fuzzyNum(r, ['pfls_amt'], ['rt', 'p2', 'p4']);
      const cost = avg && qty ? avg * qty : null;
      const rate = cost && unreal !== null ? (unreal / cost) * 100 : null;
      return {
        symbol: strOf(r, KR_HOLDINGS_KEYS),
        name: strOf(r, KR_NAME_KEYS),
        qty, avg, price, value, unreal, rate,
        currency: 'KRW',
      };
    })
    .filter((x) => x.symbol && (x.qty ?? 0) !== 0);
}

function normUs(rows: Row[], defaultCrncy: string) {
  return rows
    .map((r) => {
      const qty = numOf(r, US_QTY_KEYS) ?? fuzzyNum(r, ['bal_q', 'hld_q', 'hldg_qty'], ['psbl', 'ordr', 'sale']);
      const avg = numOf(r, US_AVG_KEYS) ?? fuzzyNum(r, ['avg_unpr', 'avg_prc', 'pchs_avg'], []);
      const value = numOf(r, US_VALUE_KEYS) ?? fuzzyNum(r, ['evlu_amt', 'vltn_amt', 'eval_amt'], ['pfls', 'sum', 'prcs']);
      const price = numOf(r, US_PRICE_KEYS) ?? (qty && value ? value / qty : null);
      const unreal = numOf(r, US_UNREAL_KEYS) ?? fuzzyNum(r, ['pfls_amt'], ['rt', 'p2', 'p4']);
      const cost = avg && qty ? avg * qty : null;
      const rate = cost && unreal !== null ? (unreal / cost) * 100 : null;
      return {
        symbol: strOf(r, US_SYMBOL_KEYS),
        name: strOf(r, US_NAME_KEYS),
        qty, avg, price, value, unreal, rate,
        currency: strOf(r, US_CRNCY_KEYS) || defaultCrncy,
      };
    })
    .filter((x) => x.symbol && (x.qty ?? 0) !== 0);
}

async function paged(
  creds: KbCreds,
  path: string,
  base: Record<string, unknown>,
  maxPages = 5,
) {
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

function sumBy(rows: Row[], pick: (r: Row) => number | null) {
  return rows.reduce((acc, r) => acc + (pick(r) ?? 0), 0);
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

  // 1) 예수금
  let depositRows: Row[] = [];
  try {
    const data = await kbCall(creds, '/api/v1/ssqm0004', {});
    depositRows = findRows(data);
    if (debug) raw.ssqm0004 = data;
  } catch (e) {
    errors.deposit = e instanceof Error ? e.message : String(e);
  }

  // 2) 국내 보유주식 (정규시장 시세)
  let krRows: Row[] = [];
  try {
    const { rows, pages } = await paged(creds, '/api/v1/ssqm1801', {
      inq_clsf: '0',
      mkt_tm_ccd: '1',
    });
    krRows = rows;
    if (debug) raw.ssqm1801 = pages;
  } catch (e) {
    errors.holdings_kr = e instanceof Error ? e.message : String(e);
  }

  // 3) 해외 보유주식 (외화 기준 평가)
  let usRows: Row[] = [];
  try {
    const { rows, pages } = await paged(creds, '/api/v1/spqm2226', {
      std_crncy_f: '1',
      exch_r_aplc_f: '2',
      fee_clsf: '0',
    });
    usRows = rows;
    if (debug) raw.spqm2226 = pages;
  } catch (e) {
    errors.holdings_us = e instanceof Error ? e.message : String(e);
  }

  // 4) 잔고현황(체결기준) — 총자산·예수금 교차 확인용
  let balance: any = null;
  try {
    balance = await kbCall(creds, '/api/v1/ssqm2952', { excg_mktpr_ccd: 'A' });
    if (debug) raw.ssqm2952 = balance;
  } catch (e) {
    errors.balance = e instanceof Error ? e.message : String(e);
  }

  const kr = normKr(krRows);
  const us = normUs(usRows, 'USD');
  const deposits = depositRows.map((r) => ({
    currency: strOf(r, ['crncy_cd', 'crncy', 'cur_cd', 'currency', 'tr_crncy_cd']) || 'KRW',
    amount: numOf(r, DEPOSIT_KEYS) ?? fuzzyNum(r, ['dps_amt', 'dps', 'dnca'], ['rt', 'p2']),
    row: debug ? r : undefined,
  }));
  let depositKrw: number | null =
    deposits.filter((d) => d.currency === 'KRW' && d.amount !== null).map((d) => d.amount as number)[0] ?? null;
  const balanceBody = balance && typeof balance === 'object' ? balance : {};
  if (depositKrw === null) {
    // 예수금내역이 비어 있으면 잔고현황의 예수금 계열 값을 쓴다
    depositKrw =
      numOf(balanceBody, DEPOSIT_KEYS) ??
      fuzzyNum(balanceBody, ['dps_amt', 'dnca', 'dps'], ['rt', 'p2']);
  }
  const usByCurrency: Record<string, number> = {};
  for (const h of us) {
    const c = h.currency || 'USD';
    usByCurrency[c] = (usByCurrency[c] ?? 0) + (h.value ?? (h.qty ?? 0) * (h.price ?? 0));
  }

  const balRows = balance ? findRows(balance) : [];
  const totalFromBalance =
    numOf(balanceBody, TOTAL_KEYS) ??
    (balRows.length ? numOf(balRows[0], TOTAL_KEYS) : null) ??
    fuzzyNum(balanceBody, ['tot_evlu_amt', 'tot_amt'], ['pfls', 'rt']);
  const totals = {
    kr_value: sumBy(kr, (r) => r.value),
    us_value_by_currency: usByCurrency,
    deposit_krw: depositKrw,
    total_from_balance: totalFromBalance,
  };

  const ok = !errors.holdings_kr && !errors.holdings_us && (krRows.length > 0 || usRows.length > 0 || depositRows.length > 0);

  return NextResponse.json({
    ok,
    source: 'kbsec',
    as_of: new Date().toISOString(),
    accounts: 1,
    deposit: { rows: deposits, krw: depositKrw, count: depositRows.length },
    holdings_kr: kr,
    holdings_us: us,
    totals,
    balance: debug ? balance : undefined,
    errors,
    raw: debug ? raw : undefined,
    // 필드명을 못 알아봤을 때 바로 고칠 수 있게 원본 키만 보여 준다 (debug)
    raw_keys: debug
      ? {
          kr: Object.keys(krRows[0] ?? {}),
          us: Object.keys(usRows[0] ?? {}),
          deposit: Object.keys(depositRows[0] ?? {}),
          balance: Object.keys(balanceBody),
        }
      : undefined,
  });
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    usage: 'POST /api/kb/sync  body: {"appKey":"…","appSecret":"…"} (생략 시 서버 환경변수 사용)',
    reads: ['SSQM0004 예수금', 'SSQM1801 국내 보유주식', 'SPQM2226 해외 보유주식', 'SSQM2952 잔고현황'],
  });
}
