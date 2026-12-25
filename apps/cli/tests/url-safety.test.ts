import { describe, expect, test } from "vitest";

import {
  decodePercentSequencesIteratively,
  hasForbiddenUrlComponents,
  hasForbiddenUrlParamText,
  hasForbiddenUrlPathname,
  hasForbiddenUrlSecretText,
  normalizeSafeExternalHttpUrl
} from "../src/lib/url-safety.js";

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.sigValue1234";
const FAKE_SK_PLAIN = ["sk", "1234567890abcdef1234"].join("-");
const FAKE_SK_PROJ = ["sk", "proj", "abcdef1234567890ghij"].join("-");
const BENIGN_SK_SLUG = ["sk", "spring", "film", "festival", "2026"].join("-");

describe("U-001: url-safety multi-round decoding, CDN/auth params, bare secrets & zero false positives", () => {
  test("decodePercentSequencesIteratively decodes up to 4 rounds and tolerates malformed percent escapes", () => {
    expect(decodePercentSequencesIteratively("%2574oken=secret")).toBe("token=secret");
    expect(decodePercentSequencesIteratively("%252574oken=secret")).toBe("token=secret");
    expect(decodePercentSequencesIteratively("%25252574oken=secret")).toBe("token=secret");
    expect(decodePercentSequencesIteratively("t%256fken=bad%E0%A4%A")).toBe("token=bad%E0%A4%A");
    expect(decodePercentSequencesIteratively("bad=%E0%A4%A&page=2")).toBe("bad=%E0%A4%A&page=2");
  });

  test.each([
    ["double-encoded param", "https://example.com/?%2574oken=secret"],
    ["triple-encoded param", "https://example.com/?%252574oken=secret"],
    ["encoded ampersand + equals", "https://example.com/?a=1%26token%3Dsecret"],
    ["nested redirect URL with token", "https://example.com/share?redirect=https%3A%2F%2Ffoo.example.com%2Fp%3Ftoken%3Dsecret"],
    ["leading percent space on key", "https://example.com/?%20token=secret"],
    ["trailing percent space on key", "https://example.com/?token%20=secret"],
    ["plus-padded key", "https://example.com/?+token+=secret"],
    ["semicolon delimiter at start", "https://example.com/?;token=secret"],
    ["semicolon delimiter after benign param", "https://example.com/?page=1;token=secret"],
    ["double-encoded key alongside malformed percent escape", "https://example.com/?t%256fken=bad%E0%A4%A"],
    ["ByteDance/Jimeng CDN x-signature + x-expires", "https://cdn.example.com/a.png?x-expires=1899999999&x-signature=abcdef"],
    ["ByteDance/Jimeng x-signature alone", "https://cdn.example.com/a.png?x-signature=abcdef"],
    ["ByteDance/Jimeng x-expires alone", "https://cdn.example.com/a.png?x-expires=1899999999"],
    ["Volcengine TOS x-tos-credential", "https://cdn.example.com/a.png?x-tos-credential=ak123"],
    ["Volcengine TOS x-tos-expires", "https://cdn.example.com/a.png?x-tos-expires=3600"],
    ["GCS X-Goog-Signature", "https://storage.example.com/a.png?X-Goog-Signature=deadbeef"],
    ["GCS X-Goog-Credential", "https://storage.example.com/a.png?X-Goog-Credential=sa%40proj"],
    ["GCS X-Goog-Algorithm", "https://storage.example.com/a.png?X-Goog-Algorithm=GOOG4-RSA-SHA256"],
    ["Tencent COS q-signature", "https://cos.example.com/a.png?q-signature=abc123"],
    ["Tencent COS q-ak", "https://cos.example.com/a.png?q-ak=AKID123"],
    ["Tencent COS q-sign-algorithm", "https://cos.example.com/a.png?q-sign-algorithm=sha1"],
    ["Tencent COS q-key-time", "https://cos.example.com/a.png?q-key-time=1700000000;1700003600"],
    ["CDN auth_key", "https://cdn.example.com/a.png?auth_key=1700000000-0-0-hash"],
    ["generic sign param", "https://cdn.example.com/a.png?sign=md5hash"],
    ["generic sig param", "https://cdn.example.com/a.png?sig=short"],
    ["jwt query param", "https://example.com/doc?jwt=abc"],
    ["session query param", "https://example.com/doc?session=abc"],
    ["sessionid query param", "https://example.com/doc?sessionid=abc"],
    ["bearer query param", "https://example.com/doc?bearer=abc"],
    ["cookie query param", "https://example.com/doc?cookie=sid%3D1"],
    ["password query param", "https://example.com/doc?password=secret"],
    ["ByteDance msToken param", "https://example.com/doc?msToken=byte123"],
    ["csrf_token param", "https://example.com/doc?csrf_token=csrf123"],
    ["matrix param in pathname", "https://example.com/files/doc;token=secret"],
    ["jsessionid matrix param in pathname", "https://example.com/app/page;jsessionid=ABC123"],
    ["encoded matrix param in pathname", "https://example.com/app/page%253Btoken%253Dsecret"],
    ["bare JWT in query value", `https://example.com/doc?state=${FAKE_JWT}`],
    ["bare JWT in hash", `https://example.com/doc#${FAKE_JWT}`],
    ["bare JWT in pathname", `https://example.com/files/${FAKE_JWT}/img.png`],
    ["bare sk- key in query value", `https://example.com/doc?q=${FAKE_SK_PLAIN}`],
    ["bare sk-proj- key in pathname", `https://example.com/api/${FAKE_SK_PROJ}`],
    ["bare sk- plain key in pathname", `https://example.com/api/${FAKE_SK_PLAIN}`],
    ["bare Bearer token in hash", "https://example.com/doc#Bearer%20secretValue123"],
    ["double-encoded Bearer token in hash", "https://example.com/doc#Bearer%2520secretValue123"]
  ])("blocks %s", (_label, url) => {
    expect(() => normalizeSafeExternalHttpUrl(url)).toThrow(/敏感签名或令牌|invalid-source-url/iu);
    expect(hasForbiddenUrlComponents(new URL(url))).toBe(true);
  });

  test.each([
    ["design and assignment params", "https://example.com/board?design=modern&assignment=scene-1&assign=director"],
    ["signal and author params", "https://example.com/article?signal=ok&significant=true&author=chen"],
    ["keyword and pagination token params", "https://example.com/search?keyword=rain&pageToken=CAEQAA&page_token=p2&next_page_token=p3&continuation_token=c4&sid=42"],
    ["malformed percent escape with benign param", "https://example.com/?bad=%E0%A4%A&page=2"],
    ["path containing auth/token/sign words without =", "https://example.com/wiki/token/auth/login/design/sign-off"],
    ["hyphenated sk- locale/article slug in pathname", `https://example.com/${BENIGN_SK_SLUG}`],
    ["task-prefixed slug in pathname", "https://example.com/items/task-00000000000000000000"],
    ["uppercase SKU code in query", "https://example.com/product?sku=SK-ORDER-2026-0001234567"],
    ["Bilibili and Zhihu reference URLs", "https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=15"],
    ["clean Jimeng canvas URL", "https://jimeng.jianying.com/ai-tool/canvas/canvas-ok"]
  ])("allows benign URL (%s) without false positives", (_label, url) => {
    const normalized = normalizeSafeExternalHttpUrl(url);
    expect(normalized).toBe(new URL(url).toString());
    expect(hasForbiddenUrlComponents(new URL(url))).toBe(false);
    expect(hasForbiddenUrlPathname(new URL(url).pathname)).toBe(false);
    expect(hasForbiddenUrlParamText(new URL(url).search)).toBe(false);
    expect(hasForbiddenUrlSecretText(new URL(url).pathname, { strictPathSlug: true })).toBe(false);
  });
});
