# KBO 144

KBO 리그 10개 구단의 시즌 누적 **승패마진**·**승률**과, 경기별 실시간 **승리확률**을 추적하는 풀스택 웹앱. 네이버 스포츠에서 경기 결과와 타석별 승리확률을 가져와 DB에 누적하고, 정적으로 생성된 페이지를 on-demand로 재검증해 갱신합니다.

- **Framework**: Next.js 16 (App Router) · React 19 · TypeScript · Tailwind CSS v4
- **DB**: Neon Postgres + Drizzle ORM
- **배포**: Vercel (정적 생성 + ISR), 데이터 수집은 상시 켜 둔 Mac에서 실행
- **데이터**: 네이버 스포츠 API (스케줄 + 중계 relay)

## 화면

| 경로                           | 내용                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `/[season]` (시즌)             | 시즌 누적 **승패마진**·**승률** 라인 차트. '상세' 토글 시 경기 중 승리확률 흐름까지 반영 |
| `/live`, `/live/[date]` (경기) | 날짜별 경기 카드 — 실시간/종료 경기의 양 팀 **승리확률** 그래프, 타석별 상세 툴팁        |

경기 화면은 정규시즌뿐 아니라 시범경기·올스타전·포스트시즌도 다룹니다. 시즌 화면의 차트와 순위에는 정규시즌만 반영됩니다.

## 아키텍처

```
네이버 스포츠 API ─┬─ lib/naver.ts    스케줄·relay 요청 공용 계층
                   └─ lib/scraper.ts  relay 엔드포인트에서 타석별 승리확률 크롤

   (수집기/스크립트가 스크래퍼 호출 → upsert → 사이트 캐시 갱신)
        ▼
   Neon Postgres ── lib/db/schema.ts: team_game_results, team_game_win_prob, game_plays
        ▼
   lib/data.ts  (DB 조회 + unstable_cache 캐싱, DB 없으면 data/*.json 폴백)
        ▼
   ChartPayload(lib/stats)   WinProbPayload(lib/winprob)   LiveGameCard(lib/live)
        ▼                          ▼                            ▼
   MarginChart                 DetailChart                  LiveBoard / LiveGameCard
```

### 디렉터리

| 위치                                             | 역할                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------- |
| `lib/naver.ts`                                   | 네이버 스포츠 공용 접근 계층 (헤더, 스케줄 열거, relay 요청)              |
| `lib/scraper.ts`                                 | 경기 결과 + 타석별 승리확률 크롤러 (relay → open/high/low/close + 시계열) |
| `lib/live.ts`                                    | 진행 중 경기 증분 크롤 (현재 이닝만 폴링 후 기존 시계열에 병합)           |
| `lib/plays.ts`                                   | 타석별 상세(타자·투수·카운트·주자·결과) — 툴팁용, `game_plays`에 저장     |
| `lib/collect.ts`                                 | 수집 1회분 실행 (실시간 승리확률·경기 결과·타석별 상세 저장)              |
| `lib/stats.ts`                                   | 경기 결과 → 누적 승패마진/승률, 순위                                      |
| `lib/winprob.ts`                                 | 승리확률 행 → 경기별 요약 (더블헤더 합성 포함)                            |
| `lib/chart.ts`                                   | 차트 공용 순수 로직 (지오메트리·눈금·포맷·호버 픽킹)                      |
| `lib/data.ts`                                    | DB/스냅샷 조회 + 캐싱 + upsert                                            |
| `lib/utils.ts`                                   | 유틸리티 함수                                                             |
| `lib/dates.ts`, `lib/seasons.ts`, `lib/teams.ts` | KST 날짜 헬퍼 · 시즌 개막일/크롤 범위 · 팀 코드/색상/표기                 |
| `components/charts/`                             | 시즌 화면 메인 컨테이너(`Dashboard`), SVG 차트(`MarginChart`, `DetailChart`), 시즌 전용 요소·훅 |
| `components/live/`                               | 경기 화면의 목록(`LiveBoard`), 경기 카드(`LiveGameCard`), 날짜 선택(`DatePicker`) |
| `components/ui/`                                 | 프로젝트 공용/범용 UI 컴포넌트 (`SiteNav`, `Segmented`, `RangeSlider` 등) |
| `app/api/cron/*`                                 | 수동 호출용 수집 라우트 (운영에서는 사용하지 않음)                        |
| `scripts/`                                       | 상시 수집기(`collector.ts`), 백필·스냅샷·진단 CLI                         |

### 갱신 방식 (상시 수집기)

크롤링은 Vercel이 아니라 상시 켜 둔 Mac에서 실행합니다. `scripts/collector.ts`가 데이터를 가져와 Neon에 저장하고, 사이트의 `/api/revalidate`를 호출해 캐시를 갱신합니다.

- **경기 중** (1분 간격): 최근 이닝만 요청해 기존 시계열에 병합하고, 종료된 경기는 결과까지 저장합니다.
- **경기가 없을 때**: 스케줄만 30분 간격(겨울에는 6시간)으로 확인하고 DB에는 접근하지 않아, Neon이 유휴 상태로 전환될 수 있습니다.
- **누락분 보충** (시작할 때와 매일 05시 KST 이후): 최근 7일을 다시 확인해 빠진 경기를 채웁니다.
- 요청이 실패하면 재시도 간격을 최대 30분까지 늘립니다.

#### 왜 Mac에서 직접 수집하나

원래는 외부 스케줄러가 Vercel의 크론 라우트를 호출해 수집했습니다. 그런데 2026년 10월 말부터 Vercel에서 네이버 스포츠 API로 보내는 요청이 모두 실패하기 시작했습니다. 같은 코드를 일반 가정용 인터넷에서 실행하면 정상적으로 응답이 오므로, 네이버가 클라우드 서버의 IP 대역을 차단한 것으로 추정합니다. 네이버가 공식적으로 밝힌 내용은 아닙니다.

그래서 네이버에 접속하는 일만 Mac이 맡고, 화면과 API는 그대로 Vercel에서 제공합니다. 사이트는 Neon에 저장된 데이터만 읽으므로, Mac이 꺼져 있으면 새 데이터가 들어오지 않을 뿐 기존 화면은 계속 볼 수 있습니다.

이 API는 공식 공개 API가 아니어서 언제든 형식이 바뀌거나 접근이 막힐 수 있습니다. 부담을 주지 않도록 요청 횟수를 필요한 만큼으로 제한합니다.

### 렌더링 & 캐싱

- 시즌 페이지: **정적 생성 + ISR**
  - `generateStaticParams`로 시즌별 사전 생성, `revalidate = 600`. DB가 비어 있거나 닿지 않으면 빈 셸을 렌더하고 다음 재생성 때 자동 복구.
  - `lib/data.ts`가 DB 조회를 `unstable_cache`(`chart-payload`/`winprob-payload` 태그)로 감싸고, 수집기가 `/api/revalidate`를 호출해 퍼지.
- 경기 페이지: `force-dynamic`
  - 클라이언트는 30초마다 `/api/live`를 폴링하며, 이 엔드포인트는 엣지 캐시(`s-maxage=20`)되어 동시 접속자가 늘어도 DB 부하가 커지지 않음.

### 승리확률 상세 차트

**상세** 토글을 켜면 타석별 실시간 승리확률 경로를 누적 승패마진/승률 축 위에 이어 그립니다. 한 경기 슬롯 안에서 승리확률 100%면 +1(승), 0%면 −1(패)에 도달하도록 선형 매핑하므로, 라인이 경기 중 얼마나 출렁였는지 그대로 보입니다. 호버하면 스코어·최고/최저 승리확률·이닝별 스파크라인 툴팁이 표시됩니다. 데이터는 `team_game_win_prob` 테이블로 라인 차트와 독립적이며 **2024 시즌부터** 제공됩니다.

## 로컬 실행

```bash
npm install

# 1) DB 없이 미리보기 (스냅샷 JSON)
npm run snapshot -- 2025                  # data/2025.json (경기 결과)
npm run snapshot:winprob -- 2025          # data/2025-winprob.json (승리확률)
npm run snapshot:winprob -- 2025 --mock   # 네트워크 없이 합성 데모 데이터
npm run dev                               # http://localhost:3000/2025

# 2) Neon DB 사용
cp .env.example .env.local        # DATABASE_URL, CRON_SECRET 입력
npm run db:push                   # 스키마 생성
npm run seed -- 2025              # 결과 백필 (생략 시 전 시즌)
npm run seed:winprob -- 2025      # 승리확률 백필 (2024+)
npm run dev
```

변경 사항은 아래 명령으로 검증합니다.

```bash
npm test                # 단위 테스트
npx tsc --noEmit        # 타입 검사
npm run lint            # oxlint (자동 수정: npm run lint:fix)
npm run fmt:check       # oxfmt (적용: npm run fmt)
```

## Vercel 배포

1. Neon 프로젝트 생성 → pooled `DATABASE_URL` 확보
2. Vercel 환경변수에 `DATABASE_URL`, `CRON_SECRET` 등록
3. 최초 1회 `npm run seed` / `npm run seed:winprob`로 과거 데이터 백필
4. 상시 켜 둔 Mac에 아래와 같이 수집기 설치

## 수집기 설치 (macOS)

저장소는 `~/Documents`, `~/Desktop`, `~/Downloads` 밖에 두세요. macOS가 이 폴더에 대한 백그라운드 접근을 막을 수 있습니다.

```bash
git clone https://github.com/leesj-dev/kbo-live-stats.git ~/kbo-live-stats
cd ~/kbo-live-stats
cp .env.example .env.local                # Vercel과 같은 DATABASE_URL, CRON_SECRET 입력
npm ci
npm run collect -- --once                 # 한 번만 실행해 확인
scripts/collector-launchd.sh install      # LaunchAgent 등록 (로그인 시 시작, 종료되면 재시작)
scripts/collector-launchd.sh status       # 상태와 최근 로그
scripts/collector-launchd.sh uninstall    # 제거
```

- 로그는 `~/Library/Logs/kbo-collector.log`에 쌓입니다.
- 다른 주소로 배포했다면 `.env.local`에 `SITE_URL`을 지정하세요.
- 자동 잠자기를 끄고, 재부팅 후에도 이어서 실행되도록 자동 로그인을 켜 두는 것이 좋습니다.
- 코드를 바꾼 뒤에는 `git pull && npm ci && scripts/collector-launchd.sh install`로 반영합니다. Node 버전을 바꿨을 때도 `install`을 다시 실행합니다.

## 조작

- **차트**: 기본(경기 결과) ↔ 상세(타석별 승리확률 경로)
- **가로축**: 날짜별 ↔ 경기별 · **세로축**: 승패마진 ↔ 승률
- 라인 호버 → 팀·수치·날짜 툴팁 (상세 모드는 스코어 + 최고/최저 승리확률 + 스파크라인)
- 우측 순위 클릭 → 팀 라인 토글 / 호버 → 하이라이트
- 하단 레인지 슬라이더로 구간 확대·재생, 상단 연도 선택으로 2015년 이후 시즌 전환 (`lib/seasons.ts`에 등록한 새 시즌은 개막일부터 표시)
- **경기** 탭 → 날짜별 경기 카드, 카드 그래프 호버 시 타석별 상세
