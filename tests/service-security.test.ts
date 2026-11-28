import { afterEach, describe, expect, it, vi } from "vitest";
import { aiFetch, aiServiceOrigin, normalizeAISettings } from "../src/lib/ai";
import { normalizeSettings, serviceFetch, serviceOrigin } from "../src/lib/transcribe";
import { requireSecureServiceUrl, serviceRequestUrl } from "../src/lib/service-security";

const fixture = { apiKey: "fixture-only-key", model: "fixture-model" };
afterEach(() => vi.unstubAllGlobals());

describe.each([
  { name: "AI", normalize: normalizeAISettings, origin: aiServiceOrigin, request: aiFetch },
  { name: "transcription", normalize: normalizeSettings, origin: serviceOrigin, request: serviceFetch },
])("$name service transport security", ({ normalize, origin, request }) => {
  it.each([
    "http://service.test/v1", "http://localhost.evil/v1", "http://localhost.evil./v1",
    "http://192.168.1.20/v1", "http://10.0.0.1/v1", "http://172.16.0.1/v1",
    "http://0.0.0.0/v1", "http://[::]/v1", "http://[fe80::1]/v1",
    "http://127.0.0.1.evil/v1", "http://local.service/v1",
  ])("rejects remote HTTP before permissions or fetch: %s", async url => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(() => normalize({ ...fixture, url })).toThrow("HTTPS");
    expect(() => origin(url)).toThrow("HTTPS");
    await expect(request({ ...fixture, url }, "/models")).rejects.toThrow("HTTPS");
    await expect(request({ ...fixture, url, apiKey: "" }, "/models", {
      headers: { Authorization: "Bearer fixture-header-key" },
    })).rejects.toThrow("HTTPS");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    "http://127.0.0.1:43187/api", "http://127.0.0.2:43187/api",
    "http://127.255.255.254:43187/api", "http://localhost:43187/api",
    "http://[::1]:43187/api", "https://service.test:8443/api",
  ])("allows HTTPS and real loopback HTTP, keeping authentication confined: %s", async url => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ data: [] }));
    vi.stubGlobal("fetch", fetch);
    expect(normalize({ ...fixture, url }).url).toBe(url);
    await request({ ...fixture, url }, "/models", {
      credentials: "include", redirect: "follow", headers: { "X-Fixture": "test" },
    });
    const [target, init] = fetch.mock.calls[0];
    expect(target).toBe(url + "/models");
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + fixture.apiKey);
    expect(new Headers(init.headers).get("X-Fixture")).toBe("test");
    expect(target).not.toContain(fixture.apiKey);
    expect(origin(url)).toBe(new URL(url).protocol + "//" + new URL(url).hostname + "/*");
  });

  it.each(["", "https://fixture@service.test", "https://service.test/?key=fixture", "file:///tmp/fixture"])(
    "rejects unvalidated legacy settings at fetch boundary: %s", async url => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      await expect(request({ ...fixture, url }, "/models")).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("does not reveal fixture credentials in rejected HTTP errors", async () => {
    await expect(request({ ...fixture, url: "http://service.test" }, "/models"))
      .rejects.not.toThrow(fixture.apiKey);
  });

  it.each([
    ["http://2130706433/api", "http://127.0.0.1/api"],
    ["http://0x7f000001/api", "http://127.0.0.1/api"],
    ["http://0177.0.0.1/api", "http://127.0.0.1/api"],
    ["http://127.1/api", "http://127.0.0.1/api"],
    ["http://[0:0:0:0:0:0:0:1]/api", "http://[::1]/api"],
    ["http://%6cocalhost/api", "http://localhost/api"],
  ])("checks canonical loopback, not raw spelling: %s", async (url, canonical) => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ data: [] }));
    vi.stubGlobal("fetch", fetch);
    expect(normalize({ ...fixture, url }).url).toBe(canonical);
    await request({ ...fixture, url }, "/models");
    expect(fetch.mock.calls[0][0]).toBe(canonical + "/models");
  });

  it.each([
    "http://3232235777", "http://0xc0a80101", "http://0300.0250.0001.0001",
    "http://[::ffff:127.0.0.1]", "http://localhost.",
    "http://127.0.0.1@evil.test", "https://fixture-only-key@service.test",
    "https://fixture%2Donly%2Dkey:password@service.test",
  ])("rejects non-loopback aliases and credentials before fetch: %s", async url => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(request({ ...fixture, url }, "/models")).rejects.toThrow();
    await expect(request({ ...fixture, url }, "/models")).rejects.not.toThrow(fixture.apiKey);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ".evil.test/models", "@evil.test/models", ":8443/models", "https://evil.test/models",
    "//evil.test/models", "/\\evil.test/models", "/../models", "/%2e%2e/models",
    "/jobs/../../models", "/jobs/%2E./models", "/jobs/%2fmodels", "/jobs/%5cmodels",
    "/models?key=fixture", "/models#fragment", "/models\n", "/jobs/%00", "/jobs/%",
  ])("rejects unsafe suffix without transmitting headers: %s", async path => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const url of ["https://service.test", "https://service.test/proxy", "http://127.0.0.1"]) {
      await expect(request({ ...fixture, url }, path)).rejects.toThrow("路径无效");
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("shared service URL guard", () => {
  it.each(["https://user:fixture@service.test", "https://service.test/?key=fixture", "https://service.test/#fixture", "https://*.test"])(
    "rejects unsafe base URLs even when called directly: %s", base => {
      expect(() => requireSecureServiceUrl(new URL(base))).toThrow();
      expect(() => serviceRequestUrl(base, "/models")).toThrow();
    },
  );
  it("keeps job paths on the configured origin and path prefix", () => {
    expect(serviceRequestUrl("https://service.test:8443/proxy", "/api/jobs/job-123/proofread"))
      .toBe("https://service.test:8443/proxy/api/jobs/job-123/proofread");
  });
});
