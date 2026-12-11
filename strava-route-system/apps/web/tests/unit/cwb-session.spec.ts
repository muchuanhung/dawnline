/**
 * 判讀輸入更新時，同一份 CWB 回應（全縣預報、全台雨量站、日出日落）只抓、只解析一次。
 * 每個行政區各自重抓重解析大型 JSON 是 Inngest 排程 CPU 的主要來源。
 */

import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";
import {
  CwbError,
  createCwbSession,
  getCountyRainfallStations,
  getDistrictWeather,
} from "@/lib/cwb/district-weather.server";

const loadFixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

const F_D0047 = loadFixture("cwb-f-d0047.json");
const O_A0002 = loadFixture("cwb-o-a0002.json");

/** 以 URL 分派 CWB 各資料集的回應，並記錄每次請求；forecastStatus 可模擬預報 API 失敗 */
function stubCwbFetch({ forecastStatus = 200 } = {}) {
  const original = globalThis.fetch;
  const originalKey = process.env.CWB_API_KEY;
  process.env.CWB_API_KEY = "test-key";
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url.includes("/F-D0047-") && forecastStatus !== 200) return new Response("boom", { status: forecastStatus });
    const body = url.includes("/F-D0047-") ? F_D0047 : url.includes("/O-A0002-") ? O_A0002 : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
      if (originalKey === undefined) delete process.env.CWB_API_KEY;
      else process.env.CWB_API_KEY = originalKey;
    },
  };
}

test.describe("CWB session：同一次更新共用回應", () => {
  test("同縣兩區＋縣市雨量站，請求數與只查一區相同，結果與不共用時一致", async () => {
    const single = stubCwbFetch();
    let alone: Awaited<ReturnType<typeof getDistrictWeather>>[];
    let aloneStations: Awaited<ReturnType<typeof getCountyRainfallStations>>;
    try {
      alone = [await getDistrictWeather("台北市", "士林區"), await getDistrictWeather("台北市", "北投區")];
      aloneStations = await getCountyRainfallStations("台北市");
    } finally {
      single.restore();
    }

    const one = stubCwbFetch();
    try {
      await getDistrictWeather("台北市", "士林區");
    } finally {
      one.restore();
    }

    const shared = stubCwbFetch();
    try {
      const session = createCwbSession();
      const [shilin, beitou, stations] = await Promise.all([
        getDistrictWeather("台北市", "士林區", { session }),
        getDistrictWeather("台北市", "北投區", { session }),
        getCountyRainfallStations("台北市", session),
      ]);
      expect(shared.calls.length).toBe(one.calls.length);
      expect({ ...shilin, stale: false }).toEqual({ ...alone[0]!, stale: false });
      expect({ ...beitou, stale: false }).toEqual({ ...alone[1]!, stale: false });
      expect(stations).toEqual(aloneStations);
    } finally {
      shared.restore();
    }
  });

  test("預報 API 失敗時，共用 session 的每一區都拋 CwbError，不會變成有資料", async () => {
    const stub = stubCwbFetch({ forecastStatus: 500 });
    try {
      const session = createCwbSession();
      const results = await Promise.allSettled([
        getDistrictWeather("台北市", "士林區", { session }),
        getDistrictWeather("台北市", "北投區", { session }),
      ]);
      for (const r of results) {
        expect(r.status).toBe("rejected");
        expect((r as PromiseRejectedResult).reason).toBeInstanceOf(CwbError);
      }
    } finally {
      stub.restore();
    }
  });
});
