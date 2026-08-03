// 価格表（USD per 1M tokens）。input/output は実価格、cache 系は input から導出。
// cache write 5m = input × 1.25, cache write 1h = input × 2, cache read = input × 0.1。
// 価格を変えたいときはこの PRICING を編集するだけでダッシュボード全体に反映される。
//
// 出典: https://platform.claude.com/docs/en/about-claude/pricing
// 価格表がズレるとサマリ・予算予測・最適化アドバイスの節約額が同時に間違うため、
// 更新時は必ず上記の公式ページと突き合わせ、PRICING_LAST_VERIFIED も更新すること。
export const PRICING_SOURCE_URL = "https://platform.claude.com/docs/en/about-claude/pricing";
export const PRICING_LAST_VERIFIED = "2026-08-03";

export const CACHE_WRITE_5M_MULTIPLIER = 1.25; // cacheWrite 5m = input × 1.25
export const CACHE_WRITE_1H_MULTIPLIER = 2;    // cacheWrite 1h = input × 2
export const CACHE_READ_MULTIPLIER = 0.1;       // cacheRead = input × 0.1

export const PRICING = {
  // Claude 5 シリーズ
  "claude-fable-5": { input: 10, output: 50 },
  "claude-mythos-5": { input: 10, output: 50 },
  "claude-opus-5": { input: 5, output: 25 },
  // claude-sonnet-5 は期間限定の導入価格がある。DATED_PRICING を参照。
  // ここには通常価格（2026-09-01 以降）を置き、/api/pricing の代表値として使う。
  "claude-sonnet-5": { input: 3, output: 15 },
  // Claude 4 シリーズ
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-opus-4-5": { input: 5, output: 25 },
  "claude-opus-4-1": { input: 15, output: 75 },
  "claude-opus-4": { input: 15, output: 75 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-4-5": { input: 3, output: 15 },
  "claude-sonnet-4": { input: 3, output: 15 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  // Claude 3.5 シリーズ（claude-haiku-3-5 は新命名、claude-3-5-haiku は旧命名）
  "claude-haiku-3-5": { input: 0.8, output: 4 },
  "claude-3-5-sonnet": { input: 3, output: 15 },
  "claude-3-5-haiku": { input: 0.8, output: 4 },
  // Claude 3 シリーズ
  "claude-3-opus": { input: 15, output: 75 },
  "claude-3-haiku": { input: 0.25, output: 1.25 },
};

// 期間限定価格。同じモデル名でも日付によって単価が変わるものをここに置く。
// until / from は「その日を含む」境界（YYYY-MM-DD, UTC）。
export const DATED_PRICING = {
  "claude-sonnet-5": [
    { until: "2026-08-31", input: 2, output: 10 }, // 導入価格
    { from: "2026-09-01", input: 3, output: 15 },  // 通常価格
  ],
};

// Claude Code の設定で使われる短縮エイリアス。実ログに出現する。
// "sonnet" は "claude-sonnet-5" の接頭辞ではないため前方一致では解決できず、
// 明示マップが無いと FALLBACK（opus 相当）に落ちて haiku が 5 倍で計上される。
// 指す先は世代交代で変わるので、PRICING_LAST_VERIFIED と一緒に見直すこと。
export const MODEL_ALIASES = {
  sonnet: "claude-sonnet-5",
  opus: "claude-opus-5",
  haiku: "claude-haiku-4-5",
};

// 未知モデルのフォールバック単価（opus 相当）。使われたら isFallback=true を返す。
const FALLBACK = { input: 5, output: 25 };

const PER_TOKEN = 1 / 1_000_000;

// 期間限定価格を日付で解決する。ts が無い/壊れている場合は最新（通常）価格を使う。
// 過小計上より過大計上のほうが安全側（予算アラートが早く鳴る）という判断。
function rateFor(key, ts) {
  const schedule = DATED_PRICING[key];
  if (!schedule) return PRICING[key];
  const day = typeof ts === "string" && ts.length >= 10 ? ts.slice(0, 10) : null;
  if (!day) return schedule[schedule.length - 1];
  for (const tier of schedule) {
    if (tier.until && day <= tier.until) return tier;
    if (tier.from && day >= tier.from) return tier;
  }
  return schedule[schedule.length - 1];
}

// モデル名を価格表のキーに正規化。日付サフィックス（例 claude-haiku-4-5-20251001）を吸収。
// 解決順: 完全一致 → エイリアス → 前方一致 → FALLBACK。
// 前方一致は必ず長いキー優先。claude-opus-4（15/75）が claude-opus-4-8（5/25）を
// 食うと 3 倍の過大計上になるため、この順序は pricing.test.js で固定している。
function resolve(model, ts) {
  if (!model) return { key: "(unknown)", rate: FALLBACK, isFallback: true };
  if (PRICING[model]) return { key: model, rate: rateFor(model, ts), isFallback: false };
  const alias = MODEL_ALIASES[model];
  if (alias) return { key: alias, rate: rateFor(alias, ts), isFallback: false };
  const hit = Object.keys(PRICING)
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  if (hit) return { key: hit, rate: rateFor(hit, ts), isFallback: false };
  return { key: model, rate: FALLBACK, isFallback: true };
}

// usage: { input, output, cacheCreate, cacheCreate1h, cacheCreate5m, cacheRead, ts }
// 戻り: { total, input, output, cacheWrite, cacheWrite1h, cacheWrite5m, cacheRead, isFallback }（USD）
//
// usage は parser.js の正規化レコードそのものを受け取る前提。ts を内部で読むことで、
// 期間限定価格を呼び出し側の変更なしに適用できる（呼び出し 10 箇所すべてが r を渡している）。
//
// cacheWrite は 1h と 5m をトークン単位で按分する。boolean フラグ 1 個で全量に
// 1h 倍率を掛けると、5m 分まで ×2 になって過大計上になる。
// usage.cache1h はキャッシュ TTL 判定（aggregate.js）専用で、コスト計算には使わない。
export function costOf(model, usage) {
  const { rate, isFallback } = resolve(model, usage && usage.ts);
  const inUSD = rate.input * PER_TOKEN;
  const outUSD = rate.output * PER_TOKEN;
  const cacheReadUSD = inUSD * CACHE_READ_MULTIPLIER;

  const cacheCreate = (usage.cacheCreate || 0);
  const create1h = usage.cacheCreate1h || 0;
  // 5m は parser が cache_creation.ephemeral_5m_input_tokens から読む。
  // 内訳を持たない古いレコードは差分推定、1h も無ければ全量 5m 扱い（API のデフォルト TTL）。
  const create5m = usage.cacheCreate5m != null
    ? usage.cacheCreate5m
    : Math.max(0, cacheCreate - create1h);

  const input = (usage.input || 0) * inUSD;
  const output = (usage.output || 0) * outUSD;
  const cacheWrite1h = create1h * inUSD * CACHE_WRITE_1H_MULTIPLIER;
  const cacheWrite5m = create5m * inUSD * CACHE_WRITE_5M_MULTIPLIER;
  const cacheWrite = cacheWrite1h + cacheWrite5m;
  const cacheRead = (usage.cacheRead || 0) * cacheReadUSD;

  return {
    total: input + output + cacheWrite + cacheRead,
    input,
    output,
    cacheWrite,
    cacheWrite1h,
    cacheWrite5m,
    cacheRead,
    isFallback,
  };
}

export function knownModels() {
  return Object.keys(PRICING);
}
