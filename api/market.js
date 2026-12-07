'use strict';

/**
 * /api/market — "증시 한눈에" 시세 API (Vercel Node.js serverless function)
 *
 * - 1차: Yahoo Finance chart API (range=1mo&interval=1d) 12종목 병렬 조회
 * - Yahoo가 막히면(429 등) 네이버 금융 / 이스트머니 / 시나 차이나 순서로 보완
 * - 조회 실패한 종목이 있어도 전체 응답은 200으로 내려가고, 그 카드만 비워 둔다.
 */

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';

const SPECS = [
  // 국내 지수
  { id: 'kospi', name: '코스피', group: 'kr', decimals: 2, unit: '', yahoo: '^KS11', em: '100.KS11', naver: { kind: 'dom', code: 'KOSPI' } },
  { id: 'kosdaq', name: '코스닥', group: 'kr', decimals: 2, unit: '', yahoo: '^KQ11', naver: { kind: 'dom', code: 'KOSDAQ' } },
  // 미국 대표지수
  { id: 'spx', name: 'S&P 500', group: 'us', decimals: 2, unit: '', yahoo: '^GSPC', em: '100.SPX', naver: { kind: 'world', code: '.INX' }, sina: '.INX' },
  { id: 'ixic', name: '나스닥 종합', group: 'us', decimals: 2, unit: '', yahoo: '^IXIC', naver: { kind: 'world', code: '.IXIC' }, sina: '.IXIC' },
  { id: 'dji', name: '다우존스', group: 'us', decimals: 2, unit: '', yahoo: '^DJI', em: '100.DJIA', naver: { kind: 'world', code: '.DJI' }, sina: '.DJI' },
  { id: 'sox', name: '필라델피아 반도체', group: 'us', decimals: 2, unit: '', yahoo: '^SOX', naver: { kind: 'world', code: '.SOX' }, sina: '.SOX' },
  // 환율
  { id: 'usdkrw', name: '원/달러', group: 'fx', decimals: 2, unit: '원', yahoo: 'KRW=X', em: '119.USDKRW' },
  { id: 'dxy', name: '달러인덱스', group: 'fx', decimals: 2, unit: '', yahoo: 'DX-Y.NYB', em: '100.UDI' },
  { id: 'jpykrw', name: '엔/원 100엔', group: 'fx', decimals: 2, unit: '원', derived: ['usdkrw', 'usdjpy'], scale: 100 },
  // 원자재
  { id: 'wti', name: 'WTI 원유', group: 'cm', decimals: 2, unit: '$/bbl', yahoo: 'CL=F', em: '102.CL00Y', sina: 'hf_CL', sinaScale: 1 },
  { id: 'gold', name: '금', group: 'cm', decimals: 2, unit: '$/oz', yahoo: 'GC=F', em: '101.GC00Y', sina: 'hf_GC', sinaScale: 1 },
  { id: 'copper', name: '구리', group: 'cm', decimals: 3, unit: '$/lb', yahoo: 'HG=F', em: '101.HG00Y', sina: 'hf_HG', sinaScale: 0.01 },
];

// jpykrw 계산용(화면에는 안 나옴)
const HIDDEN = [{ id: 'usdjpy', name: '달러/엔', group: 'fx', decimals: 2, unit: '', yahoo: 'JPY=X', em: '119.USDJPY' }];

const GROUPS = [
  { id: 'kr', label: '국내 지수', note: '코스피 · 코스닥' },
  { id: 'us', label: '미국 대표지수', note: '간밤의 뉴욕' },
  { id: 'fx', label: '환율', note: '원화 가치' },
  { id: 'cm', label: '원자재', note: '유가 · 금속' },
];

const TZ_LABEL = {
  'Asia/Seoul': 'KST',
  'America/New_York': 'ET',
  'America/Chicago': 'CT',
  'Europe/London': 'GMT',
  'UTC': 'UTC',
};

/* ------------------------------------------------------------------ utils */

function num(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function round(v, d) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

function stamp(epochSec, tz) {
  if (!epochSec) return '';
  const zone = TZ_LABEL[tz] || (tz ? tz.split('/').pop().slice(0, 4).toUpperCase() : '');
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz || 'Asia/Seoul',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(epochSec * 1000));
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
    return `${get('month')}/${get('day')} ${get('hour')}:${get('minute')} ${zone}`.trim();
  } catch (e) {
    return '';
  }
}

async function request(url, opts = {}) {
  const { headers = {}, timeout = 4500, json = false } = opts;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: '*/*', ...headers },
      signal: ctrl.signal,
      redirect: 'follow',
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (json) return await res.json();
    const buf = Buffer.from(await res.arrayBuffer());
    // 네이버 차트는 EUC-KR이지만 필요한 값은 전부 ASCII 숫자라 latin1로 읽어도 안전하다.
    return buf.toString('latin1');
  } finally {
    clearTimeout(timer);
  }
}

function settle(promise, fallback) {
  return promise.catch(() => fallback);
}

/** 시계열 마지막 값으로 등락/고저/1개월을 계산해 공통 필드를 채운다. */
function finish(spec, base) {
  const dec = spec.decimals === null || spec.decimals === undefined ? 2 : spec.decimals;
  const out = {
    id: spec.id,
    name: spec.name,
    group: spec.group,
    decimals: dec,
    unit: spec.unit || '',
    price: null,
    change: null,
    change_pct: null,
    high: null,
    low: null,
    month_pct: null,
    spark: [],
    market_time: null,
    market_label: '',
    source: base.source || '',
  };

  const price = num(base.price);
  if (price === null) return null;

  let series = Array.isArray(base.series) ? base.series.filter((r) => num(r[1]) !== null) : [];
  series = series.map((r) => [Number(r[0]), Number(r[1])]);
  if (base.market_time && (!series.length || series[series.length - 1][0] < base.market_time)) {
    series.push([base.market_time, price]);
  }

  let prev = num(base.prev_close);
  if (prev === null && series.length >= 2) prev = series[series.length - 2][1];

  let change = num(base.change);
  let pct = num(base.change_pct);
  if (change === null && prev !== null && prev !== 0) change = price - prev;
  if (pct === null && prev !== null && prev !== 0 && change !== null) pct = (change / prev) * 100;

  let monthPct = null;
  const first = series.length >= 2 ? series[0][1] : null;
  if (first !== null && first !== 0) monthPct = ((price - first) / first) * 100;

  const spark = series.slice(-25).map((r) => round(r[1], 6));

  out.price = round(price, dec + 1);
  out.change = round(change, dec + 1);
  out.change_pct = pct === null ? null : round(pct, 3);
  out.high = round(num(base.high), dec + 1);
  out.low = round(num(base.low), dec + 1);
  out.month_pct = monthPct === null ? null : round(monthPct, 3);
  out.spark = spark;
  out.market_time = base.market_time || (series.length ? series[series.length - 1][0] : null);
  out.market_label = base.market_label || stamp(out.market_time, base.tz);
  return out;
}

/* ------------------------------------------------------------------ Yahoo */

function parseYahoo(json, spec) {
  const res = json && json.chart && json.chart.result && json.chart.result[0];
  if (!res) return null;
  const meta = res.meta || {};
  const quote = ((res.indicators && res.indicators.quote) || [{}])[0];
  const ts = res.timestamp || [];
  const closes = quote.close || [];
  const highs = quote.high || [];
  const lows = quote.low || [];

  const series = [];
  for (let i = 0; i < ts.length; i += 1) {
    const c = num(closes[i]);
    if (c !== null) series.push([ts[i], c]);
  }

  let price = num(meta.regularMarketPrice);
  const mtime = num(meta.regularMarketTime) || (ts.length ? ts[ts.length - 1] : null);

  if (price !== null) {
    if (series.length && ts.length && series[series.length - 1][0] === ts[ts.length - 1]) {
      series[series.length - 1][1] = price;
    }
  } else if (series.length) {
    price = series[series.length - 1][1];
  }
  if (price === null) return null;

  const prev =
    series.length >= 2
      ? series[series.length - 2][1]
      : num(meta.chartPreviousClose) || num(meta.previousClose);

  let high = num(meta.regularMarketDayHigh);
  let low = num(meta.regularMarketDayLow);
  if (high === null && highs.length) high = num(highs[highs.length - 1]);
  if (low === null && lows.length) low = num(lows[lows.length - 1]);

  return finish(spec, {
    price,
    prev_close: prev,
    high,
    low,
    series,
    market_time: mtime,
    tz: meta.exchangeTimezoneName,
    source: 'yahoo',
  });
}

async function fetchYahoo(allSpecs) {
  const out = {};
  await Promise.all(
    allSpecs
      .filter((s) => s.yahoo)
      .map(async (spec) => {
        for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
          try {
            const url =
              `https://${host}/v8/finance/chart/${encodeURIComponent(spec.yahoo)}` +
              '?range=1mo&interval=1d&includePrePost=false';
            const json = await request(url, { json: true, timeout: 3000, headers: { Accept: 'application/json' } });
            const item = parseYahoo(json, spec);
            if (item) {
              out[spec.id] = item;
              return;
            }
          } catch (e) {
            /* 다음 호스트 시도 */
          }
        }
      })
  );
  return out;
}

/* ------------------------------------------------------------------ Naver */

function parseNaverDomestic(row) {
  const price = num(row.closePriceRaw) !== null ? num(row.closePriceRaw) : num(row.closePrice);
  if (price === null) return null;
  return {
    price,
    change: num(row.compareToPreviousClosePriceRaw) !== null ? num(row.compareToPreviousClosePriceRaw) : num(row.compareToPreviousClosePrice),
    change_pct: num(row.fluctuationsRatioRaw) !== null ? num(row.fluctuationsRatioRaw) : num(row.fluctuationsRatio),
    high: num(row.highPriceRaw) !== null ? num(row.highPriceRaw) : num(row.highPrice),
    low: num(row.lowPriceRaw) !== null ? num(row.lowPriceRaw) : num(row.lowPrice),
    market_time: row.localTradedAt ? Math.floor(Date.parse(row.localTradedAt) / 1000) : null,
  };
}

function parseNaverWorld(json) {
  if (!json) return null;
  const price = num(json.closePriceRaw) !== null ? num(json.closePriceRaw) : num(json.closePrice);
  if (price === null) return null;
  return {
    price,
    change: num(json.compareToPreviousClosePriceRaw) !== null ? num(json.compareToPreviousClosePriceRaw) : num(json.compareToPreviousClosePrice),
    change_pct: num(json.fluctuationsRatioRaw) !== null ? num(json.fluctuationsRatioRaw) : num(json.fluctuationsRatio),
    high: num(json.highPriceRaw) !== null ? num(json.highPriceRaw) : num(json.highPrice),
    low: num(json.lowPriceRaw) !== null ? num(json.lowPriceRaw) : num(json.lowPrice),
    market_time: json.localTradedAt ? Math.floor(Date.parse(json.localTradedAt) / 1000) : null,
  };
}

async function fetchNaver(allSpecs) {
  const raw = {};
  const jobs = [];

  jobs.push(
    settle(
      request('https://polling.finance.naver.com/api/realtime/domestic/index/KOSPI,KOSDAQ', {
        json: true,
        timeout: 4000,
        headers: { Accept: 'application/json' },
      }).then((json) => {
        (json.datas || []).forEach((row) => {
          raw[`dom:${row.itemCode}`] = parseNaverDomestic(row);
        });
      }),
      null
    )
  );

  allSpecs
    .filter((s) => s.naver && s.naver.kind === 'world')
    .forEach((spec) => {
      jobs.push(
        settle(
          request(`https://api.stock.naver.com/index/${encodeURIComponent(spec.naver.code)}/basic`, {
            json: true,
            timeout: 4000,
            headers: { Accept: 'application/json', Referer: 'https://m.stock.naver.com/' },
          }).then((json) => {
            raw[`world:${spec.naver.code}`] = parseNaverWorld(json);
          }),
          null
        )
      );
    });

  await Promise.all(jobs);

  const out = {};
  allSpecs.forEach((spec) => {
    if (!spec.naver) return;
    const key = spec.naver.kind === 'dom' ? `dom:${spec.naver.code}` : `world:${spec.naver.code}`;
    const base = raw[key];
    if (!base) return;
    const tz = spec.group === 'kr' ? 'Asia/Seoul' : 'America/New_York';
    const item = finish(spec, { ...base, tz, source: 'naver' });
    if (item) out[spec.id] = item;
  });
  return out;
}

/* -------------------------------------------------------------- Eastmoney */

async function fetchEastmoney(allSpecs) {
  const specs = allSpecs.filter((s) => s.em);
  if (!specs.length) return {};
  const secids = specs.map((s) => s.em).join(',');
  const url =
    'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f12,f13,f14,f2,f3,f4,f15,f16,f17,f18,f124' +
    `&secids=${encodeURIComponent(secids)}`;

  let json;
  try {
    json = await request(url, { json: true, timeout: 4500, headers: { Referer: 'https://quote.eastmoney.com/' } });
  } catch (e) {
    return {};
  }

  const rows = (json && json.data && json.data.diff) || [];
  const byKey = new Map();
  rows.forEach((row) => {
    byKey.set(`${row.f13}.${row.f12}`, row);
  });

  const out = {};
  specs.forEach((spec) => {
    const row = byKey.get(spec.em);
    if (!row) return;
    const item = finish(spec, {
      price: num(row.f2),
      change: num(row.f4),
      change_pct: num(row.f3),
      high: num(row.f15),
      low: num(row.f16),
      market_time: num(row.f124),
      tz: spec.group === 'kr' ? 'Asia/Seoul' : spec.group === 'us' ? 'America/New_York' : 'Asia/Seoul',
      source: 'eastmoney',
    });
    if (item) out[spec.id] = item;
  });
  return out;
}

/* ------------------------------------------------------------------- Sina */

function parseSina(text) {
  const map = {};
  const re = /var hq_str_([A-Za-z0-9_]+)="([^"]*)";/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    map[m[1]] = m[2].split(',');
  }
  return map;
}

async function fetchSina(allSpecs) {
  const specs = allSpecs.filter((s) => s.sina && s.sina.startsWith('hf_'));
  if (!specs.length) return {};
  let text;
  try {
    text = await request(`https://hq.sinajs.cn/rn=1&list=${specs.map((s) => s.sina).join(',')}`, {
      timeout: 4000,
      headers: { Referer: 'https://finance.sina.com.cn/' },
    });
  } catch (e) {
    return {};
  }
  const map = parseSina(text);
  const out = {};
  specs.forEach((spec) => {
    const f = map[spec.sina];
    if (!f || !f.length) return;
    const scale = spec.sinaScale || 1;
    const price = num(f[0]) === null ? null : num(f[0]) * scale;
    const prev = num(f[7]) === null ? null : num(f[7]) * scale;
    if (price === null) return;
    const item = finish(spec, {
      price,
      prev_close: prev,
      high: num(f[4]) === null ? null : num(f[4]) * scale,
      low: num(f[5]) === null ? null : num(f[5]) * scale,
      source: 'sina',
    });
    if (item) out[spec.id] = item;
  });
  return out;
}

/* -------------------------------------------------------------- 히스토리 */

/** 네이버 일봉(fchart) — 코스피/코스닥 */
async function naverDaily(symbol) {
  const text = await request(
    `https://fchart.stock.naver.com/sise.nhn?symbol=${encodeURIComponent(symbol)}&timeframe=day&count=26&requestType=0`,
    { timeout: 3500 }
  );
  const out = [];
  const re = /data="([^"]+)"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const p = m[1].split('|');
    const close = num(p[4]);
    const date = p[0];
    if (close !== null && date) {
      const t = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8))) / 1000;
      out.push([t, close]);
    }
  }
  return out.slice(-25);
}

/** 이스트머니 일봉 — 지수/환율/원자재 */
async function emDaily(secid) {
  const url =
    'https://push2his.eastmoney.com/api/qt/stock/kline/get?klt=101&fqt=0&lmt=26&end=20500101' +
    `&fields1=f1&fields2=f51,f52,f53,f54,f55&secid=${encodeURIComponent(secid)}`;
  const json = await request(url, { json: true, timeout: 3500, headers: { Referer: 'https://quote.eastmoney.com/' } });
  const lines = (json && json.data && json.data.klines) || [];
  const out = [];
  lines.forEach((line) => {
    const p = String(line).split(',');
    const close = num(p[2]);
    if (close !== null && p[0]) {
      const t = Math.floor(Date.parse(`${p[0]}T00:00:00Z`) / 1000);
      if (Number.isFinite(t)) out.push([t, close]);
    }
  });
  return out.slice(-25);
}

/** 시나 미국지수 일봉 */
async function sinaUSDaily(symbol) {
  const url = `https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20t=/US_MinKService.getDailyK?symbol=${encodeURIComponent(symbol)}&___qn=3`;
  const text = await request(url, { timeout: 4000, headers: { Referer: 'https://finance.sina.com.cn/' } });
  const m = text.match(/=\s*\((\[[\s\S]*\])\)\s*;?\s*$/);
  if (!m) return [];
  let arr;
  try {
    arr = JSON.parse(m[1]);
  } catch (e) {
    return [];
  }
  const out = [];
  arr.slice(-30).forEach((row) => {
    const close = num(row.c);
    if (close !== null && row.d) {
      const t = Math.floor(Date.parse(`${row.d}T00:00:00Z`) / 1000);
      if (Number.isFinite(t)) out.push([t, close]);
    }
  });
  return out.slice(-25);
}

const HISTORY_LOADERS = {
  kospi: () => naverDaily('KOSPI'),
  kosdaq: () => naverDaily('KOSDAQ'),
  spx: () => sinaUSDaily('.INX'),
  ixic: () => sinaUSDaily('.IXIC'),
  dji: () => sinaUSDaily('.DJI'),
  sox: () => sinaUSDaily('.SOX'),
  usdkrw: () => emDaily('119.USDKRW'),
  usdjpy: () => emDaily('119.USDJPY'),
  dxy: () => emDaily('100.UDI'),
  wti: () => emDaily('102.CL00Y'),
  gold: () => emDaily('101.GC00Y'),
  copper: () => emDaily('101.HG00Y'),
};

async function fillHistory(quotes, specs) {
  const need = specs.filter((s) => {
    const q = quotes[s.id];
    return q && (!q.spark || q.spark.length < 5) && HISTORY_LOADERS[s.id];
  });
  if (!need.length && !(quotes.jpykrw && (!quotes.jpykrw.spark || quotes.jpykrw.spark.length < 5))) return quotes;

  const wanted = new Set(need.map((s) => s.id));
  if (quotes.jpykrw) {
    wanted.add('usdkrw');
    wanted.add('usdjpy');
  }

  const series = {};
  await Promise.all(
    [...wanted].map(async (id) => {
      if (!HISTORY_LOADERS[id]) return;
      series[id] = await settle(HISTORY_LOADERS[id](), []);
    })
  );

  Object.keys(series).forEach((id) => {
    const q = quotes[id];
    const s = series[id];
    if (!q || !s || s.length < 5 || (q.spark && q.spark.length >= 5)) return;
    q.spark = s.map((r) => round(r[1], 6));
    if (q.month_pct === null && s.length >= 2 && s[0][1]) {
      q.month_pct = round(((q.price - s[0][1]) / s[0][1]) * 100, 3);
    }
  });

  // 엔/원 스파크라인 = (원/달러 ÷ 달러/엔) × 100, 날짜 맞춰 계산
  if (quotes.jpykrw && (!quotes.jpykrw.spark || quotes.jpykrw.spark.length < 5)) {
    const a = series.usdkrw || [];
    const b = series.usdjpy || [];
    const m = new Map(b.map((r) => [r[0], r[1]]));
    const merged = [];
    a.forEach((r) => {
      const v = m.get(r[0]);
      if (v) merged.push([r[0], (r[1] / v) * 100]);
    });
    if (merged.length >= 5) {
      quotes.jpykrw.spark = merged.slice(-25).map((r) => round(r[1], 4));
      if (quotes.jpykrw.month_pct === null && merged[0][1]) {
        quotes.jpykrw.month_pct = round(((quotes.jpykrw.price - merged[0][1]) / merged[0][1]) * 100, 3);
      }
    }
  }

  return quotes;
}

/* ---------------------------------------------------------------- assemble */

function deriveJpy(quotes) {
  const usd = quotes.usdkrw;
  const jpy = quotes.usdjpy;
  if (!usd || !usd.price || !jpy || !jpy.price) return null;
  const spec = SPECS.find((s) => s.id === 'jpykrw');
  const price = (usd.price / jpy.price) * 100;
  const prev = usd.change !== null && jpy.change !== null ? ((usd.price - usd.change) / (jpy.price - jpy.change)) * 100 : null;
  const item = finish(spec, {
    price,
    prev_close: prev,
    series: [],
    market_time: usd.market_time,
    tz: 'Asia/Seoul',
    source: `${usd.source}+${jpy.source}`,
  });
  return item;
}

async function build() {
  const visible = SPECS;
  const all = [...SPECS.filter((s) => !s.derived), ...HIDDEN];

  const [yahoo, naver, em, sina] = await Promise.all([
    settle(fetchYahoo(all), {}),
    settle(fetchNaver(all), {}),
    settle(fetchEastmoney(all), {}),
    settle(fetchSina(all), {}),
  ]);

  const merged = {};
  all.forEach((spec) => {
    const q = yahoo[spec.id] || naver[spec.id] || em[spec.id] || sina[spec.id];
    if (q) merged[spec.id] = q;
  });

  // 엔/원: 야후 시계열(원/달러 ÷ 달러/엔) 우선, 없으면 이스트머니 값으로 계산
  const jpySpec = SPECS.find((s) => s.id === 'jpykrw');
  if (yahoo.usdkrw && yahoo.usdjpy && yahoo.usdkrw.spark && yahoo.usdjpy.spark) {
    const yen = yahoo.usdjpy.spark;
    const spark = yahoo.usdkrw.spark.map((v, i) => (yen[i] ? (v / yen[i]) * 100 : null)).filter((v) => v !== null);
    const derived = deriveJpy(yahoo);
    if (derived) {
      if (spark.length >= 5) {
        derived.spark = spark.slice(-25).map((v) => round(v, 4));
        const first = spark[0];
        if (first) derived.month_pct = round(((derived.price - first) / first) * 100, 3);
      }
      merged.jpykrw = derived;
    }
  }
  if (!merged.jpykrw) {
    const usd = merged.usdkrw;
    const jpy = merged.usdjpy;
    if (usd && jpy && usd.price && jpy.price) {
      const price = (usd.price / jpy.price) * 100;
      const prev =
        usd.change !== null && jpy.change !== null
          ? ((usd.price - usd.change) / (jpy.price - jpy.change)) * 100
          : null;
      const item = finish(jpySpec, {
        price,
        prev_close: prev,
        market_time: usd.market_time,
        tz: 'Asia/Seoul',
        source: 'eastmoney',
      });
      if (item) merged.jpykrw = item;
    }
  }

  await fillHistory(merged, all);

  const groups = GROUPS.map((g) => ({
    id: g.id,
    label: g.label,
    note: g.note,
    items: SPECS.filter((s) => s.group === g.id)
      .map((s) => merged[s.id])
      .filter(Boolean),
  }));

  const got = groups.reduce((n, g) => n + g.items.length, 0);
  const sources = new Set();
  groups.forEach((g) => g.items.forEach((it) => sources.add(it.source.split('+')[0])));

  const now = new Date();
  return {
    ok: got > 0,
    total: SPECS.length,
    got,
    updated: new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Seoul',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now),
    updated_iso: now.toISOString(),
    sources: [...sources],
    groups,
  };
}

/* ----------------------------------------------------------------- handler */

const CACHE_TTL = 55000;
let memo = { at: 0, data: null };

module.exports = async function handler(req, res) {
  const url = new URL(req.url || '/api/market', 'http://localhost');
  const force = url.searchParams.has('refresh');

  try {
    let payload = null;
    if (!force && memo.data && Date.now() - memo.at < CACHE_TTL) payload = memo.data;
    if (!payload) {
      payload = await build();
      if (payload.ok) memo = { at: Date.now(), data: payload };
    }
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).send(JSON.stringify(payload));
  } catch (err) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).send(
      JSON.stringify({
        ok: false,
        error: String((err && err.message) || err),
        updated: '',
        groups: [],
      })
    );
  }
};

module.exports.build = build;
module.exports.SPECS = SPECS;
