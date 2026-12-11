# moa

한국형 통합 자산 트래커 v0.1 (1-user dogfood).

암호화폐 다중 거래소 + 한국 자산(부동산/전세/대출/현금) 단일 대시보드.

## Architecture (Day 2)

```
┌────────────┐  POST /api/sync (shared secret)   ┌──────────────────────────┐
│  Vercel    │ ────────────────────────────────► │  GCP e2-micro VM         │
│  (Hobby)   │                                   │  (Reserved External IPv4)│
│            │ ◄──────── JSON 결과 ──────────── │  • Caddy + sslip.io      │
│  page.tsx  │                                   │  • moa-worker (Hono)     │
│  /api/sync │                                   │    └→ 업비트 / 빗썸     │
│            │                                   │    └→ Turso write       │
│  prisma    │ ◄──── read latest snapshot ────── │       BalanceSnapshot    │
│  read      │                                   └──────────────────────────┘
└────────────┘                                                  │
       ▲                                                        │
       └──────────────── Turso (libSQL, Marketplace) ──────────┘
```

- **Vercel:** UI + auth + DB read + sync API gateway. **거래소 직접 호출 X**
- **GCP 워커:** 거래소 호출 전용. 화이트리스트 IP = Reserved External IPv4 1개
- **워커 도메인:** `<external-ip>.sslip.io` — Caddy 자동 Let's Encrypt cert
- **Vercel ↔ 워커:** `x-moa-secret` header (constant-time 비교)
- **DB write:** 워커가 Turso `BalanceSnapshot` 에 직접 insert (Vercel 우회)
- **Sync 트리거:** 사용자 수동 클릭만 (cron 미사용)

## Stack

- **App:** Next.js 16 App Router + Tailwind v4 + React 19
- **DB:** Turso (libSQL) via Prisma `@prisma/adapter-libsql`
- **Worker:** Hono + `@hono/node-server` + `@libsql/client`
- **Test:** Vitest 2 + decimal.js
- **Auth (UI):** Next.js 16 `proxy.ts` + 단일 `BASIC_AUTH_PASSWORD` over Vercel HTTPS
- **거래소 키 보안:** read-only 권한 + IP 화이트리스트 (GCP Reserved IPv4) + Vercel/GCP env sensitive + 90일 키 rotation

## Setup

### 1. Vercel 프로젝트 + Turso

```bash
npx vercel link
```

- Vercel 대시보드 → Storage → Marketplace → Turso → Add Integration
- moa 프로젝트 connect, Custom Prefix `TURSO` → `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` 자동 등록

### 2. GCP 워커 배포

자세한 절차는 [worker/README.md](worker/README.md) 참고.

요약:
1. e2-micro / us-west1 / Debian 12 / 10GB pd-standard 1대 + Reserved External IPv4
2. firewall: 80(ACME), 443 inbound 허용
3. `gcloud compute scp ./worker/* <vm>:/tmp/worker/`
4. SSH 후 env export + `bash setup.sh`
5. 출력 `WORKER_URL` 을 Vercel env 에 등록

### 3. Vercel env 등록

```
TURSO_DATABASE_URL=...                          # Marketplace 자동
TURSO_AUTH_TOKEN=...                            # Marketplace 자동
WORKER_URL=https://<ip>.sslip.io
WORKER_SHARED_SECRET=<openssl rand -hex 32>     # 워커 env 와 동일 값
BASIC_AUTH_PASSWORD=...
```

### 4. 거래소 키 발급

- **업비트** [open_api_management](https://upbit.com/mypage/open_api_management): 자산조회 / 주문조회. **IP = GCP Reserved IPv4 1개**
- **빗썸:** 잔고/거래내역. IP 화이트리스트 동일 IP

### 5. DB 스키마 push

```bash
npm install
npm run db:push
```

### 6. 로컬 dev (선택)

```bash
cp manual_assets.example.json manual_assets.json
npm run dev          # http://localhost:3000
```

로컬 dev 시 sync 버튼은 운영 GCP 워커를 호출. 로컬 워커 띄우려면 `cd worker && npm install && npm run dev` (포트 8080).

### 7. Deploy

```bash
git push     # main → Vercel 자동 production
```

## KB증권 Open API 중계 (`/api/kb/sync`)

KB증권 Open API 는 해외 IP 를 차단하고 호출 포트가 32484 라서, 서울(`icn1`)
리전에 고정된 이 앱이 대신 호출해 준다. 소비자는 `asset-manager` 미니앱(로컬 백엔드가
`kb-sync` 스크립트로 호출).

- `POST /api/kb/sync` — body `{"appKey":"…","appSecret":"…"}` (없으면
  Vercel env `KB_APP_KEY`/`KB_APP_SECRET`). 기존 `proxy.ts` Basic 인증(`MOA_PASSWORD`).
- 읽기 전용 계좌 TR 만 중계한다:
  - `SSQM0004` 예수금내역 → 원화 예수금(`nxt2_dy_tfnd`)
  - `SSQM2952` 잔고현황(체결기준) → 국내·해외 전체 보유 종목(원화 평가액·손익) + 외화예수금 원화환산
  - 폴백: `SSQM1801` 국내보유 · `SPQM2226` 해외보유 (잔고현황이 비었을 때만)
  - 주문·정정·취소 TR 은 나가지 않는다.
- 응답 요약: `deposit.krw`, `holdings_kr[]`·`holdings_us[]`(symbol·name·qty·avg·price·value_krw·unreal_krw·rate·currency),
  `totals`(holdings_krw·total_from_balance·cross_check_diff).
- `dataHeader.ipAddr` 는 함수의 egress IP, `macAddr` 는 형식값을 넣는다(빈 값은 KB가 거부).
- `debug: true` 로 호출하면 원본 `dataBody` 와 응답 필드 키를 함께 돌려준다(필드 확인용).
- 토큰은 함수 인스턴스 메모리에만 캐시하고 로그·파일에 남기지 않는다.

```bash
curl -u "agent:$MOA_PASSWORD" -X POST https://moa-a.vercel.app/api/kb/sync \
  -H 'Content-Type: application/json' \
  -d '{"appKey":"…","appSecret":"…","debug":true}'
```


## 읽기 전용 내역 API (2026-12 추가)

자산관리 미니앱이 거래·입출금·배당·실현손익을 가져갈 때 쓰는 두 라우트. 둘 다 `proxy.ts`
Basic 인증을 그대로 쓰고, 쓰기(적재)는 하지 않는다.

### `GET /api/transactions`
Exchange `Transaction` 테이블 조회.
`?exchange=upbit|bithumb|binance&side=buy|sell|deposit|withdraw&symbol=BTC&since=&until=&limit=&offset=`
- `coverage`: 거래소별 건수와 조회 가능 기간(first/last) — **데이터가 쌓인 범위**다.
- 2026-12-11 기준 실제 범위: 업비트 2022-05-18~, 빗썸 2024-04-14~, 바이낸스 2022-09-08~ / 총 1,485건.
- 원화 입출금(KRW)은 현재 워커 ingest 가 코인 전송만 적재하므로 **행이 없다**(원금 산출 불가).

### `POST /api/kb/history`
KB증권 읽기 전용 내역 TR 중계(icn1 고정). body: `{appKey, appSecret, tr, params, pages?, start_key?, debug?}`
- 허용 TR: `swqa2301`(계좌 원장: 입출금·배당·매매), `swqm2412`, `ssqm2442`(일자별 실현손익),
  `ssqm2392`, `spqm2103`, `spqm2206`, `spqm2207`, `srqm3051`(권리·배당).
- `start_key` 로 다음 페이지부터 이어 받는다(원장은 6행/페이지라 1년치를 월·연 단위로 나눠 호출).
- `debug:true` 면 `records`(Record1/Record2 원본 배열)와 `raw_keys` 를 함께 준다.
- 실제 확인(2026-12-11): 원장은 2020-03-15 까지 조회됨(2,444행). `SSQM2442` 는 국내 매도 실현손익을
  주고, `SPQM2207`(해외 기간별 매매손익)은 이 계좌에 값이 없어(0) 해외 실현손익은 원장 매매로 계산한다.

## Test

```bash
npm test
```

## v0.1 Scope

- ✅ Day 1: 업비트 잔고 → KRW 환산, 단일 대시보드
- ✅ Day 2: 빗썸 잔고 + GCP 워커 + sslip.io + shared secret + 수동 sync 버튼
- ⏳ Day 3: `/v1/orders` + `/v1/deposits` ingestion → Transaction 테이블 → 진짜 평균단가 + 한국은행 fx live fetch + 30s 메모리 캐시
- ⏳ Day 4-5: time-to-answer 스톱워치 측정 + 본인 dogfood

## Locked-in 결정

- Recharts → v0.5 (HTML/Tailwind only)
- price_snapshots / fx_rates → v0.5
- 진짜 평균단가 (Day 3 /v1/orders ingestion)
- Prisma Decimal qty / Decimal price + decimal.js 계산
- 빗썸 v1 HMAC 직접 구현 (막히면 CCXT fallback 검토)
- Hosting: Vercel + Turso + GCP Free Tier 워커 + sslip.io

자세한 내용: `~/.gstack/projects/moa/akushi-main-design-20260503-153749.md`
