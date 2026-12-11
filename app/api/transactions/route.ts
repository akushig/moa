import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

// 읽기 전용 거래/입출금 내역 조회. moa DB(Turso)에 쌓인 Transaction 을 그대로 준다.
// 소비자: 자산관리 미니앱 동기화 스크립트(`kb-sync/sync.py`, `moa-sync/sync.py`).
//   GET /api/transactions?exchange=upbit&side=deposit&since=2026-01-01&until=2026-12-31&limit=100
//   GET /api/transactions?summary=1   → 거래소·side 별 건수와 조회 가능 기간만
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_LIMIT = 1000;

function parseDate(v: string | null): Date | undefined {
  if (!v) return undefined;
  const d = new Date(v.length === 8 ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}T00:00:00Z` : v);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const exchange = (url.searchParams.get('exchange') || '').trim() || undefined;
  const side = (url.searchParams.get('side') || '').trim() || undefined;
  const symbol = (url.searchParams.get('symbol') || '').trim().toUpperCase() || undefined;
  const since = parseDate(url.searchParams.get('since'));
  const until = parseDate(url.searchParams.get('until'));
  const summaryOnly = url.searchParams.get('summary') === '1';
  const limit = Math.min(
    MAX_LIMIT,
    Math.max(1, Number(url.searchParams.get('limit') || (summaryOnly ? '0' : '100')) || 0) || 100,
  );
  const offset = Math.max(0, Number(url.searchParams.get('offset') || '0') || 0);

  const baseWhere = {
    source: 'exchange',
    ...(exchange ? { exchange } : {}),
    ...(symbol ? { assetSymbol: symbol } : {}),
    ...(since || until
      ? { timestamp: { ...(since ? { gte: since } : {}), ...(until ? { lt: until } : {}) } }
      : {}),
  };
  const where = { ...baseWhere, ...(side ? { side } : {}) };

  try {
    // 주의: libsql 어댑터에서 groupBy 의 _min/_max(timestamp) 가 숫자로 돌아와
    // "Inconsistent column data" 로 실패한다. 건수만 groupBy 로 세고,
    // 기간(first/last)은 거래소별 findFirst 두 번으로 구한다.
    const [groups, total, rows, exRows] = await Promise.all([
      prisma.transaction.groupBy({
        by: ['exchange', 'side'],
        where: baseWhere,
        _count: { _all: true },
      }),
      prisma.transaction.count({ where }),
      summaryOnly
        ? Promise.resolve([])
        : prisma.transaction.findMany({ where, orderBy: { timestamp: 'desc' }, take: limit, skip: offset }),
      prisma.transaction.findMany({
        where: baseWhere,
        select: { exchange: true },
        distinct: ['exchange'],
      }),
    ]);

    const exchanges = exRows.map((r) => String(r.exchange ?? '')).filter(Boolean);
    const spans = await Promise.all(
      exchanges.map(async (ex) => {
        const [first, last] = await Promise.all([
          prisma.transaction.findFirst({
            where: { ...baseWhere, exchange: ex },
            orderBy: { timestamp: 'asc' },
            select: { timestamp: true },
          }),
          prisma.transaction.findFirst({
            where: { ...baseWhere, exchange: ex },
            orderBy: { timestamp: 'desc' },
            select: { timestamp: true },
          }),
        ]);
        return {
          exchange: ex,
          first: first?.timestamp?.toISOString() ?? null,
          last: last?.timestamp?.toISOString() ?? null,
        };
      }),
    );

    const bySide = groups
      .map((g) => ({ exchange: g.exchange, side: g.side, count: g._count._all }))
      .sort((a, b) => String(a.exchange).localeCompare(String(b.exchange)) || a.side.localeCompare(b.side));

    const coverage: Record<string, { count: number; first: string | null; last: string | null; sides: string[] }> = {};
    for (const s of spans) {
      coverage[s.exchange] = { count: 0, first: s.first, last: s.last, sides: [] };
    }
    for (const g of bySide) {
      const ex = String(g.exchange ?? '');
      const c = (coverage[ex] ??= { count: 0, first: null, last: null, sides: [] });
      c.count += g.count;
      c.sides.push(g.side);
    }

    return NextResponse.json({
      ok: true,
      filter: {
        exchange: exchange ?? null,
        side: side ?? null,
        symbol: symbol ?? null,
        since: since?.toISOString() ?? null,
        until: until?.toISOString() ?? null,
      },
      total,
      returned: rows.length,
      limit,
      offset,
      coverage,
      by_side: bySide,
      rows: rows.map((t) => ({
        id: t.id,
        timestamp: t.timestamp.toISOString(),
        exchange: t.exchange,
        external_id: t.externalId,
        symbol: t.assetSymbol,
        side: t.side,
        qty: String(t.qty),
        price: String(t.price),
        fee: String(t.fee),
        currency: t.currency,
        note: t.note,
      })),
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}

export async function POST() {
  return NextResponse.json(
    { ok: false, error: '읽기 전용입니다. GET 으로 조회하세요. 적재는 POST /api/ingest.' },
    { status: 405 },
  );
}
