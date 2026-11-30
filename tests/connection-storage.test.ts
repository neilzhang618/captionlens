import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { settingsKey } from "../src/lib/transcribe";
import { aiSettingsKey } from "../src/lib/ai";
import { IDBFactory } from "fake-indexeddb";

let local: Record<string, any>;
let session: Record<string, any>;
let sessionAccess: ReturnType<typeof vi.fn>;
const area = (records: () => Record<string, any>) => ({
  get: vi.fn(async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, records()[key]]))),
  set: vi.fn(async (values: Record<string, any>) => { Object.assign(records(), structuredClone(values)); }),
  remove: vi.fn(async (key: string) => { delete records()[key]; }),
});

beforeEach(() => {
  vi.resetModules();
  local = {};
  session = {};
  sessionAccess = vi.fn(async () => {});
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("chrome", { storage: { local: area(() => local), session: { ...area(() => session), setAccessLevel: sessionAccess } } });
});
afterEach(() => vi.unstubAllGlobals());

describe("持久加密密钥", () => {
  it.each([settingsKey, aiSettingsKey])("%s 不持久化明文，浏览器会话结束后仍自动解密", async key => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(key, { url: "https://service.test", apiKey: "synthetic-session-key", model: "model" });
    expect(JSON.stringify(local)).not.toContain("synthetic-session-key");
    expect(sessionAccess).not.toHaveBeenCalled();
    expect((await storage.readConnection(key)).apiKey).toBe("synthetic-session-key");
    expect(session).toEqual({});
    session = {};
    vi.resetModules();
    expect((await (await import("../src/lib/connection-storage")).readConnection(key)).apiKey).toBe("synthetic-session-key");
  });
  it("主密钥丢失后拒绝请求，设置页仍可恢复地址但不返回旧密钥", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-session-key" });
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase("captionlens-credentials");
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    await expect(storage.readConnection(settingsKey)).rejects.toThrow("无法解密或已丢失");
    expect(await storage.readConnection(settingsKey, false)).toMatchObject({ apiKey: "", apiKeyRequired: true });
  });
  it("迁移旧明文到密文，不丢失现有连接", async () => {
    local[settingsKey] = { url: "https://service.test", apiKey: "synthetic-old-key", model: "old" };
    const storage = await import("../src/lib/connection-storage");
    await storage.initializeConnectionStorage();
    expect(JSON.stringify({ local, session })).not.toContain("synthetic-old-key");
    expect(local[settingsKey]).toMatchObject({ model: "old", apiKeyRequired: true, apiKey: "" });
    expect((await storage.readConnection(settingsKey)).apiKey).toBe("synthetic-old-key");
  });
  it("绑定配置代次，保存失败不能把新密钥用于旧地址", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://old.test", apiKey: "synthetic-old" });
    chrome.storage.local.set = vi.fn().mockRejectedValue(new Error("disk full"));
    await expect(storage.saveConnection(settingsKey, { url: "https://new.test", apiKey: "synthetic-new" })).rejects.toThrow("disk full");
    expect(await storage.readConnection(settingsKey)).toMatchObject({ url: "https://old.test", apiKey: "synthetic-old" });
  });
  it("迁移旧会话密钥前必须成功限制访问，否则不写入密钥", async () => {
    local[settingsKey] = { url: "https://service.test", apiKey: "", apiKeyRequired: true, credentialEpoch: "legacy" };
    sessionAccess.mockRejectedValue(new Error("access denied"));
    const storage = await import("../src/lib/connection-storage");
    await expect(storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-key" })).rejects.toThrow("access denied");
    expect(session).toEqual({});
  });
  it("旧session权限API故障不阻断健康vault的读取或保存", async () => {
    sessionAccess.mockRejectedValue(new Error("access denied"));
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-key" });
    vi.resetModules();
    const restarted = await import("../src/lib/connection-storage");
    expect((await restarted.readConnection(settingsKey)).apiKey).toBe("synthetic-key");
    await restarted.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-new" });
    expect((await restarted.readConnection(settingsKey)).apiKey).toBe("synthetic-new");
    expect(sessionAccess).not.toHaveBeenCalled();
  });
  it("允许显式无鉴权服务，关闭连接清除保存的密文", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "http://127.0.0.1:43187", apiKey: "" });
    expect((await storage.readConnection(settingsKey)).url).toBe("http://127.0.0.1:43187");
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-key" });
    await storage.saveConnection(settingsKey, { url: "", apiKey: "" });
    expect(session).toEqual({});
    expect((await storage.readConnection(settingsKey)).url).toBe("");
  });
  it("并发保存按顺序提交，最后配置和密钥配对", async () => {
    const storage = await import("../src/lib/connection-storage");
    await Promise.all([
      storage.saveConnection(settingsKey, { url: "https://first.test", apiKey: "synthetic-first" }),
      storage.saveConnection(settingsKey, { url: "https://last.test", apiKey: "synthetic-last" }),
    ]);
    expect(await storage.readConnection(settingsKey)).toMatchObject({ url: "https://last.test", apiKey: "synthetic-last" });
    expect(JSON.stringify(local)).not.toContain("synthetic-");
  });
  it.each(["url", "model", "apiKeyRequired", "credentialEpoch", "encryptedCredential"])("本地 %s 遭篡改时拒绝请求", async field => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://intended.test", apiKey: "synthetic-key" });
    local[settingsKey][field] = field === "apiKeyRequired" ? false : field === "encryptedCredential" ? undefined : "tampered";
    await expect(storage.readConnection(settingsKey)).rejects.toThrow("无法解密或已丢失");
    expect(await storage.readConnection(settingsKey, false)).toMatchObject({ apiKey: "", apiKeyRequired: true });
  });
  it("迁移失败保留旧明文，修复临时故障后可重试", async () => {
    local[settingsKey] = { url: "https://service.test", apiKey: "synthetic-old-key" };
    const storage = await import("../src/lib/connection-storage");
    const encrypt = vi.spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(new Error("temporary"));
    await expect(storage.initializeConnectionStorage()).rejects.toThrow("temporary");
    expect(local[settingsKey].apiKey).toBe("synthetic-old-key");
    await storage.initializeConnectionStorage();
    expect((await storage.readConnection(settingsKey)).apiKey).toBe("synthetic-old-key");
    encrypt.mockRestore();
  });
  it("迁移匹配的旧会话密钥，删除旧副本但不丢失连接", async () => {
    local[settingsKey] = { url: "https://service.test", apiKey: "", apiKeyRequired: true, credentialEpoch: "legacy" };
    session["connectionSecret:" + settingsKey] = { url: "https://service.test", epoch: "legacy", apiKey: "synthetic-legacy-key" };
    const storage = await import("../src/lib/connection-storage");
    expect((await storage.readConnection(settingsKey)).apiKey).toBe("synthetic-legacy-key");
    expect(session).toEqual({});
    expect(JSON.stringify(local)).not.toContain("synthetic-legacy-key");
  });
  it("不迁移地址不匹配的会话密钥，不将已丢失凭据静默改为无鉴权", async () => {
    local[settingsKey] = { url: "https://service.test", apiKey: "", apiKeyRequired: true, credentialEpoch: "legacy" };
    session["connectionSecret:" + settingsKey] = { url: "https://other.test", epoch: "legacy", apiKey: "synthetic-wrong-key" };
    const storage = await import("../src/lib/connection-storage");
    await expect(storage.readConnection(settingsKey)).rejects.toThrow("无法解密或已丢失");
  });
  it("同一CryptoKey不可导出，重复保存使用不同IV", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-key" });
    const previousIV = local[settingsKey].encryptedCredential.iv;
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-key" });
    expect(local[settingsKey].encryptedCredential.iv).not.toEqual(previousIV);
    const key = await new Promise<CryptoKey>((resolve, reject) => {
      const request = indexedDB.open("captionlens-credentials", 1);
      request.onsuccess = () => {
        const database = request.result;
        const transaction = database.transaction("keys");
        const read = transaction.objectStore("keys").get("master");
        transaction.oncomplete = () => { database.close(); resolve(read.result); };
        transaction.onerror = () => reject(transaction.error);
      };
    });
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
  });
  it("无鉴权模式同样认证服务地址和配置，损坏后不可发起请求", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "" });
    expect((await storage.readConnection(settingsKey)).apiKeyRequired).toBe(false);
    local[settingsKey].url = "https://other.test";
    await expect(storage.readConnection(settingsKey)).rejects.toThrow("无法解密或已丢失");
  });
  it("丢失密文的已迁移连接重载后仍不能降级成无鉴权", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-key" });
    delete local[settingsKey].encryptedCredential;
    local[settingsKey].apiKeyRequired = false;
    vi.resetModules();
    await expect((await import("../src/lib/connection-storage")).readConnection(settingsKey)).rejects.toThrow("无法解密或已丢失");
  });
  it("关闭连接后不因遗留会话密钥而复活", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-key" });
    const previous = structuredClone(local[settingsKey]);
    await storage.saveConnection(settingsKey, { url: "", apiKey: "" });
    session[storage.secretKey(settingsKey)] = { epoch: previous.credentialEpoch, url: previous.url, apiKey: "synthetic-key" };
    vi.resetModules();
    const restarted = await import("../src/lib/connection-storage");
    expect(await restarted.readConnection(settingsKey)).toMatchObject({ url: "", apiKey: "" });
    expect(session).toEqual({});
  });
  it("迁移提交后清理session失败不阻断连接，并重试清理且不覆盖密文", async () => {
    local[settingsKey] = { url: "https://service.test", apiKey: "", apiKeyRequired: true, credentialEpoch: "legacy" };
    session["connectionSecret:" + settingsKey] = { url: "https://service.test", epoch: "legacy", apiKey: "synthetic-legacy-key" };
    const storage = await import("../src/lib/connection-storage");
    vi.mocked(chrome.storage.session.remove).mockRejectedValueOnce(new Error("temporary cleanup failure"));
    await storage.initializeConnectionStorage(settingsKey);
    const committed = structuredClone(local[settingsKey]);
    session["connectionSecret:" + settingsKey].apiKey = "synthetic-wrong-key";
    await storage.initializeConnectionStorage(settingsKey);
    expect(local[settingsKey]).toEqual(committed);
    expect((await storage.readConnection(settingsKey)).apiKey).toBe("synthetic-legacy-key");
  });
  it("关闭保存失败保留旧连接，密文不能移到另一连接槽位", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(settingsKey, { url: "https://service.test", apiKey: "synthetic-key" });
    vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error("disk full"));
    await expect(storage.saveConnection(settingsKey, { url: "", apiKey: "" })).rejects.toThrow("disk full");
    expect((await storage.readConnection(settingsKey)).apiKey).toBe("synthetic-key");
    local[aiSettingsKey] = structuredClone(local[settingsKey]);
    await expect(storage.readConnection(aiSettingsKey)).rejects.toThrow("无法解密或已丢失");
  });
  it("旧配置迁移失败时仍可加载安全元数据并清除连接", async () => {
    local[settingsKey] = { url: "https://service.test", apiKey: "synthetic-old-key" };
    const encrypt = vi.spyOn(crypto.subtle, "encrypt").mockRejectedValue(new Error("unavailable"));
    const storage = await import("../src/lib/connection-storage");
    expect(await storage.readConnection(settingsKey, false)).toMatchObject({ url: "https://service.test", apiKey: "", apiKeyRequired: true });
    await expect(storage.readConnection(settingsKey)).rejects.toThrow("迁移失败");
    await storage.saveConnection(settingsKey, { url: "", apiKey: "" });
    expect(local[settingsKey]).toMatchObject({ url: "", apiKey: "" });
    expect(JSON.stringify(local)).not.toContain("synthetic-old-key");
    encrypt.mockRestore();
  });
  it("一类连接迁移失败不阻断另一类健康连接的读取与保存", async () => {
    const storage = await import("../src/lib/connection-storage");
    await storage.saveConnection(aiSettingsKey, { url: "https://ai.test/v1", apiKey: "synthetic-ai-key", model: "chat" });
    local[settingsKey] = { url: "https://transcribe.test", apiKey: "synthetic-legacy-key" };
    vi.resetModules();
    const restarted = await import("../src/lib/connection-storage");
    const encrypt = vi.spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(new Error("migration failed"));
    await expect(restarted.initializeConnectionStorage(settingsKey)).rejects.toThrow("migration failed");
    expect((await restarted.readConnection(aiSettingsKey)).apiKey).toBe("synthetic-ai-key");
    await restarted.saveConnection(aiSettingsKey, { url: "https://ai.test/v1", apiKey: "synthetic-ai-key-new", model: "chat" });
    expect((await restarted.readConnection(aiSettingsKey)).apiKey).toBe("synthetic-ai-key-new");
    encrypt.mockRestore();
  });
});
