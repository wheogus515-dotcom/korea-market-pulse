# 증시 한눈에

코스피·코스닥, 미국 대표지수, 환율, 원자재를 한 화면에서 보는 아이폰 홈 화면용 웹앱(PWA).
사파리에서 열고 **공유 → 홈 화면에 추가**를 누르면 일반 앱처럼 전체 화면으로 열립니다.

## 구성

```
index.html           화면 (모바일 세로 최적화 · PC/태블릿 반응형 · 라이트/다크)
manifest.json        PWA 매니페스트
icon-180.png         iOS 홈 화면 아이콘
icon-192.png, icon-512.png
api/market.js        시세 API (Vercel Node.js 서버리스 함수)
vercel.json          함수 실행 시간 · 캐시 헤더
```

정적 파일을 저장소 루트에 두었습니다. Vercel의 무설정(zero-config) 배포에서
`/`·`/manifest.json`·`/icon-180.png`가 그대로 서빙되고, `/api/market`만 함수로 동작합니다.

## 표시 항목

| 구분 | 항목 |
| --- | --- |
| 국내 지수 | 코스피, 코스닥 |
| 미국 대표지수 | S&P 500, 나스닥 종합, 다우존스, 필라델피아 반도체 |
| 환율 | 원/달러, 달러인덱스, 엔/원 100엔 |
| 원자재 | WTI 원유, 금, 구리 |

엔/원 100엔은 `원/달러 ÷ 달러/엔 × 100`으로 계산합니다.

## 데이터

`/api/market`이 12종목을 병렬로 조회해 JSON으로 돌려줍니다.

1. **Yahoo Finance chart API** (`range=1mo&interval=1d`)를 먼저 시도합니다.
2. Yahoo가 429 등으로 막히면 **네이버 금융**(국내·미국 지수), **이스트머니**(환율·원자재),
   **시나**(원자재)로 자동 보완합니다. 응답의 `sources`에 실제 사용한 출처가 담깁니다.
3. 응답 헤더는 `Cache-Control: s-maxage=60, stale-while-revalidate=120`,
   함수 안에서도 55초 메모리 캐시를 둡니다.
4. 일부 종목 조회가 실패해도 전체 응답은 200으로 내려가고 그 카드만 비워 둡니다.

## 배포 (Vercel)

1. https://vercel.com/new 에서 이 저장소를 Import
2. Framework Preset: **Other**, Build Command 없음, Output Directory 기본값 그대로
3. Deploy → 나온 주소를 아이폰 사파리에서 열고 **공유 → 홈 화면에 추가**

## 로컬 확인

```bash
# 함수만 단독 실행 (Node 18+)
node -e "require('./api/market.js').build().then(d=>console.log(JSON.stringify(d,null,2)))"
```

## 참고

- 시세는 지연될 수 있습니다. 투자 판단의 근거로 쓰지 마세요.
- 외부 API(Yahoo·네이버·이스트머니·시나)의 정책이 바뀌면 값이 비어 보일 수 있습니다.
