import { describe, it, expect } from "vitest";
import request from "supertest";
import {
  PRICING,
  CACHE_WRITE_5M_MULTIPLIER,
  CACHE_WRITE_1H_MULTIPLIER,
  CACHE_READ_MULTIPLIER,
  knownModels,
  costOf,
} from "./pricing.js";
import { app } from "./index.js";

describe("GET /api/pricing", () => {
  it("200 を返し models と multipliers キーを持つ", async () => {
    const res = await request(app).get("/api/pricing");
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("models");
    expect(res.body).toHaveProperty("multipliers");
  });

  it("models が PRICING テーブルと一致する", async () => {
    const res = await request(app).get("/api/pricing");
    expect(res.body.models).toEqual(PRICING);
  });

  it("multipliers が正しいキャッシュ乗数を返す", async () => {
    const res = await request(app).get("/api/pricing");
    expect(res.body.multipliers).toEqual({
      cacheWrite5m: CACHE_WRITE_5M_MULTIPLIER,
      cacheWrite1h: CACHE_WRITE_1H_MULTIPLIER,
      cacheRead: CACHE_READ_MULTIPLIER,
    });
  });
});

describe("PRICING table", () => {
  it("各エントリが正の input と output を持つ", () => {
    for (const [model, price] of Object.entries(PRICING)) {
      expect(price.input, `${model}.input`).toBeGreaterThan(0);
      expect(price.output, `${model}.output`).toBeGreaterThan(0);
    }
  });

  it("knownModels() が PRICING のキー一覧と一致する", () => {
    expect(knownModels()).toEqual(Object.keys(PRICING));
  });

  it("CACHE_WRITE_5M_MULTIPLIER が 1.25", () => {
    expect(CACHE_WRITE_5M_MULTIPLIER).toBe(1.25);
  });

  it("CACHE_WRITE_1H_MULTIPLIER が 2", () => {
    expect(CACHE_WRITE_1H_MULTIPLIER).toBe(2);
  });

  it("CACHE_READ_MULTIPLIER が 0.1", () => {
    expect(CACHE_READ_MULTIPLIER).toBe(0.1);
  });

  it("claude-opus-4-8 の価格が input=5, output=25", () => {
    expect(PRICING["claude-opus-4-8"]).toEqual({ input: 5, output: 25 });
  });

  it("claude-sonnet-5 の価格が input=3, output=15", () => {
    expect(PRICING["claude-sonnet-5"]).toEqual({ input: 3, output: 15 });
  });

  it("claude-sonnet-4-5 の価格が input=3, output=15", () => {
    expect(PRICING["claude-sonnet-4-5"]).toEqual({ input: 3, output: 15 });
  });

  it("claude-haiku-4-5 の価格が input=1, output=5", () => {
    expect(PRICING["claude-haiku-4-5"]).toEqual({ input: 1, output: 5 });
  });

  it("claude-fable-5 の価格が input=10, output=50", () => {
    expect(PRICING["claude-fable-5"]).toEqual({ input: 10, output: 50 });
  });

  // Claude 3 / 3.5 シリーズ
  it("claude-3-5-sonnet の価格が input=3, output=15", () => {
    expect(PRICING["claude-3-5-sonnet"]).toEqual({ input: 3, output: 15 });
  });

  it("claude-3-5-haiku の価格が input=0.8, output=4", () => {
    expect(PRICING["claude-3-5-haiku"]).toEqual({ input: 0.8, output: 4 });
  });

  it("claude-3-opus の価格が input=15, output=75", () => {
    expect(PRICING["claude-3-opus"]).toEqual({ input: 15, output: 75 });
  });

  it("claude-3-haiku の価格が input=0.25, output=1.25", () => {
    expect(PRICING["claude-3-haiku"]).toEqual({ input: 0.25, output: 1.25 });
  });
});

describe("costOf", () => {
  it("既知モデルで isFallback=false を返す", () => {
    const result = costOf("claude-opus-4-8", { input: 1_000_000, output: 0 });
    expect(result.isFallback).toBe(false);
  });

  it("未知モデルで isFallback=true を返す", () => {
    const result = costOf("claude-unknown-99", { input: 1_000_000, output: 0 });
    expect(result.isFallback).toBe(true);
  });

  it("日付サフィックス付きモデル名を吸収する", () => {
    const withSuffix = costOf("claude-haiku-4-5-20251001", { input: 1_000_000, output: 0 });
    const withoutSuffix = costOf("claude-haiku-4-5", { input: 1_000_000, output: 0 });
    expect(withSuffix.total).toBeCloseTo(withoutSuffix.total, 10);
    expect(withSuffix.isFallback).toBe(false);
  });

  it("claude-sonnet-5 が既知モデルとして計算される", () => {
    const result = costOf("claude-sonnet-5", { input: 1_000_000, output: 1_000_000 });
    expect(result.isFallback).toBe(false);
    expect(result.input).toBeCloseTo(3, 6);
    expect(result.output).toBeCloseTo(15, 6);
  });

  it("claude-3-5-sonnet-20241022 が claude-3-5-sonnet の価格で計算される", () => {
    const result = costOf("claude-3-5-sonnet-20241022", { input: 1_000_000, output: 0 });
    expect(result.isFallback).toBe(false);
    expect(result.input).toBeCloseTo(3, 6);
  });

  it("claude-3-5-haiku-20241022 が claude-3-5-haiku の価格で計算される", () => {
    const result = costOf("claude-3-5-haiku-20241022", { input: 1_000_000, output: 0 });
    expect(result.isFallback).toBe(false);
    expect(result.input).toBeCloseTo(0.8, 6);
  });

  it("claude-3-opus-20240229 が claude-3-opus の価格で計算される", () => {
    const result = costOf("claude-3-opus-20240229", { input: 1_000_000, output: 0 });
    expect(result.isFallback).toBe(false);
    expect(result.input).toBeCloseTo(15, 6);
  });

  it("claude-3-haiku-20240307 が claude-3-haiku の価格で計算される", () => {
    const result = costOf("claude-3-haiku-20240307", { input: 1_000_000, output: 0 });
    expect(result.isFallback).toBe(false);
    expect(result.input).toBeCloseTo(0.25, 6);
  });

  it("input 1M トークンのコストが rate.input / 1_000_000 × 1_000_000 = rate.input になる", () => {
    const result = costOf("claude-opus-4-8", { input: 1_000_000, output: 0 });
    // input: 5 USD/1Mトークン → 1M tokens = $5
    expect(result.input).toBeCloseTo(5, 6);
  });
});

// claude-opus-4（15/75）と claude-opus-4-8（5/25）のように、片方がもう片方の接頭辞に
// なっているキーが共存する。resolve() の「長いキー優先」ソートが壊れると opus-4-8 が
// 15/75 で計算され 3 倍の過大計上になるため、この不変条件をテストで固定する。
describe("前方一致の衝突", () => {
  it("claude-opus-4-8-20260101 が opus-4-8 の 5/25（opus-4 の 15/75 ではない）", () => {
    const result = costOf("claude-opus-4-8-20260101", { input: 1_000_000, output: 1_000_000 });
    expect(result.input).toBeCloseTo(5, 6);
    expect(result.output).toBeCloseTo(25, 6);
  });

  it("claude-opus-4-1-20250805 が opus-4-1 の 15/75", () => {
    const result = costOf("claude-opus-4-1-20250805", { input: 1_000_000, output: 1_000_000 });
    expect(result.input).toBeCloseTo(15, 6);
    expect(result.output).toBeCloseTo(75, 6);
  });

  it("claude-opus-4-20250514 が opus-4 の 15/75", () => {
    const result = costOf("claude-opus-4-20250514", { input: 1_000_000, output: 0 });
    expect(result.input).toBeCloseTo(15, 6);
  });

  it("claude-sonnet-4-6-20260101 が sonnet-4-6 の 3/15（sonnet-4 に落ちない）", () => {
    const result = costOf("claude-sonnet-4-6-20260101", { input: 1_000_000, output: 1_000_000 });
    expect(result.input).toBeCloseTo(3, 6);
    expect(result.output).toBeCloseTo(15, 6);
  });

  it("claude-haiku-4-5-20251001 が haiku-4-5 の 1/5", () => {
    const result = costOf("claude-haiku-4-5-20251001", { input: 1_000_000, output: 1_000_000 });
    expect(result.input).toBeCloseTo(1, 6);
    expect(result.output).toBeCloseTo(5, 6);
  });
});

describe("モデルエイリアス", () => {
  it("haiku が haiku-4-5 の 1/5（導入前は FALLBACK の opus 単価 5/25 だった）", () => {
    const result = costOf("haiku", { input: 1_000_000, output: 1_000_000 });
    expect(result.input).toBeCloseTo(1, 6);
    expect(result.output).toBeCloseTo(5, 6);
  });

  it("haiku が isFallback=false（価格未登録の警告を出さない）", () => {
    expect(costOf("haiku", { input: 1 }).isFallback).toBe(false);
  });

  it("opus が opus-5 の 5/25", () => {
    const result = costOf("opus", { input: 1_000_000, output: 1_000_000 });
    expect(result.input).toBeCloseTo(5, 6);
    expect(result.output).toBeCloseTo(25, 6);
  });

  it("sonnet が sonnet-5 として期間限定価格も適用される", () => {
    const result = costOf("sonnet", { input: 1_000_000, ts: "2026-08-15T00:00:00.000Z" });
    expect(result.input).toBeCloseTo(2, 6);
  });

  it("エイリアスは PRICING 本体に混ざらない（/api/pricing の価格表を汚さない）", () => {
    expect(PRICING).not.toHaveProperty("sonnet");
    expect(PRICING).not.toHaveProperty("haiku");
  });
});

// Sonnet 5 は 2026-08-31 まで導入価格 $2/$10、2026-09-01 から通常価格 $3/$15。
// レコードの ts を見て切り替える。境界日は「その日を含む」。
describe("期間限定価格（claude-sonnet-5）", () => {
  it("2026-08-15 は導入価格 input=2", () => {
    const result = costOf("claude-sonnet-5", { input: 1_000_000, ts: "2026-08-15T10:00:00.000Z" });
    expect(result.input).toBeCloseTo(2, 6);
  });

  it("2026-08-31 は境界日を含み導入価格 input=2", () => {
    const result = costOf("claude-sonnet-5", { input: 1_000_000, ts: "2026-08-31T23:59:59.000Z" });
    expect(result.input).toBeCloseTo(2, 6);
  });

  it("2026-09-01 から通常価格 input=3", () => {
    const result = costOf("claude-sonnet-5", { input: 1_000_000, ts: "2026-09-01T00:00:00.000Z" });
    expect(result.input).toBeCloseTo(3, 6);
  });

  it("導入価格期間の output は 10", () => {
    const result = costOf("claude-sonnet-5", { output: 1_000_000, ts: "2026-08-15T10:00:00.000Z" });
    expect(result.output).toBeCloseTo(10, 6);
  });

  it("ts が無い場合は通常価格（高いほう）にフォールバックする", () => {
    expect(costOf("claude-sonnet-5", { input: 1_000_000 }).input).toBeCloseTo(3, 6);
  });

  it("日付サフィックス付き claude-sonnet-5-20260601 でも期間限定価格が効く", () => {
    const result = costOf("claude-sonnet-5-20260601", { input: 1_000_000, ts: "2026-08-15T10:00:00.000Z" });
    expect(result.input).toBeCloseTo(2, 6);
  });

  it("claude-opus-5 は日付に依存せず 5/25", () => {
    const aug = costOf("claude-opus-5", { input: 1_000_000, ts: "2026-08-15T10:00:00.000Z" });
    const sep = costOf("claude-opus-5", { input: 1_000_000, ts: "2026-09-15T10:00:00.000Z" });
    expect(aug.input).toBeCloseTo(5, 6);
    expect(sep.input).toBeCloseTo(5, 6);
  });

  it("claude-opus-5 が isFallback=false（価格未登録の警告を出さない）", () => {
    expect(costOf("claude-opus-5", { input: 1 }).isFallback).toBe(false);
  });
});

// 旧実装は cache1h フラグ 1 個で cacheCreate 全量に ×2 を掛けており、
// 5m 分まで 1h 単価で計上していた。トークン単位の按分に変えた回帰を固定する。
describe("cacheWrite の 1h/5m 按分", () => {
  const INPUT_USD = 5 / 1_000_000; // claude-opus-4-8

  it("1h のみ: ×2", () => {
    const result = costOf("claude-opus-4-8", { cacheCreate: 1000, cacheCreate1h: 1000, cacheCreate5m: 0 });
    expect(result.cacheWrite).toBeCloseTo(1000 * INPUT_USD * 2, 10);
  });

  it("5m のみ: ×1.25", () => {
    const result = costOf("claude-opus-4-8", { cacheCreate: 1000, cacheCreate1h: 0, cacheCreate5m: 1000 });
    expect(result.cacheWrite).toBeCloseTo(1000 * INPUT_USD * 1.25, 10);
  });

  it("混在: 1h×2 + 5m×1.25 で按分する（旧実装は全量 ×2 だった）", () => {
    const result = costOf("claude-opus-4-8", { cacheCreate: 1000, cacheCreate1h: 400, cacheCreate5m: 600 });
    expect(result.cacheWrite).toBeCloseTo((400 * 2 + 600 * 1.25) * INPUT_USD, 10);
  });

  it("5m 内訳が無い旧レコードは cacheCreate - 1h で差分推定する", () => {
    const result = costOf("claude-opus-4-8", { cacheCreate: 1000, cacheCreate1h: 400 });
    expect(result.cacheWrite).toBeCloseTo((400 * 2 + 600 * 1.25) * INPUT_USD, 10);
  });

  it("内訳が全く無い場合は全量 5m 扱い（API のデフォルト TTL）", () => {
    const result = costOf("claude-opus-4-8", { cacheCreate: 1000 });
    expect(result.cacheWrite).toBeCloseTo(1000 * INPUT_USD * 1.25, 10);
  });

  it("cacheWrite1h + cacheWrite5m === cacheWrite", () => {
    const result = costOf("claude-opus-4-8", { cacheCreate: 1000, cacheCreate1h: 400, cacheCreate5m: 600 });
    expect(result.cacheWrite1h + result.cacheWrite5m).toBeCloseTo(result.cacheWrite, 10);
  });
});

// 実ログ（~/.claude/projects, 2026-07-20 以降）の claude-sonnet-5 実測値。
// 修正前の実装ではこれが $594.42 になっていた（導入価格未反映 + cacheWrite 全量 ×2）。
// 将来の価格表いじりで同じ過大計上が再発したら、このテストが落ちる。
describe("実データによる検算", () => {
  it("claude-sonnet-5 の実測トークンが導入価格期間で $356.85 になる", () => {
    const result = costOf("claude-sonnet-5", {
      ts: "2026-07-27T00:00:00.000Z",
      input: 664_672,
      output: 3_759_565,
      cacheCreate: 50_194_673,
      cacheCreate1h: 23_906_499,
      cacheCreate5m: 26_288_174,
      cacheRead: 782_890_316,
    });
    expect(result.total).toBeCloseTo(356.85, 1);
  });
});

describe("costOf の防御的挙動", () => {
  it("model が null でも throw せず FALLBACK で計算する", () => {
    const result = costOf(null, { input: 1_000_000 });
    expect(result.isFallback).toBe(true);
    expect(result.total).toBeGreaterThan(0);
  });

  it("model が undefined でも throw しない", () => {
    expect(() => costOf(undefined, {})).not.toThrow();
  });

  it("usage が空オブジェクトなら total=0", () => {
    expect(costOf("claude-opus-4-8", {}).total).toBe(0);
  });
});
