import { webcrypto } from "node:crypto";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EncryptedCredential } from "../src/lib/credential-vault";

const context = JSON.stringify([1, "aiSettings:v1", "https://service.test/v1", "model", "credential", "epoch"]);
let factory: IDBFactory;

async function openDatabase(name: string, version = 1): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, version);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function readKeys(name: string): Promise<unknown[]> {
  const database = await openDatabase(name);
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("keys", "readonly");
      const request = transaction.objectStore("keys").getAll();
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    });
  } finally { database.close(); }
}

async function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("测试检测到未关闭的数据库连接。"));
  });
}

beforeEach(() => {
  vi.resetModules();
  factory = new IDBFactory();
  vi.stubGlobal("indexedDB", factory);
  vi.stubGlobal("crypto", webcrypto);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("凭据 vault 的真实 WebCrypto 与 IndexedDB 行为", () => {
  it("并发首次加密只提交一个主密钥，全部密文均可解密", async () => {
    const vault = await import("../src/lib/credential-vault");
    const plaintexts = Array.from({ length: 12 }, (_, index) => "synthetic-key-" + index);
    const envelopes = await Promise.all(plaintexts.map(plaintext => vault.encryptCredential(plaintext, context)));
    expect(await Promise.all(envelopes.map(envelope => vault.decryptCredential(envelope, context)))).toEqual(plaintexts);
    expect(await readKeys(vault.credentialDatabase)).toHaveLength(1);
    expect(new Set(envelopes.map(envelope => JSON.stringify(envelope.iv))).size).toBe(envelopes.length);
  });

  it("独立模块实例并发初始化不会覆盖彼此使用的密钥", async () => {
    const first = await import("../src/lib/credential-vault");
    vi.resetModules();
    const second = await import("../src/lib/credential-vault");
    const [left, right] = await Promise.all([
      first.encryptCredential("synthetic-left", context),
      second.encryptCredential("synthetic-right", context),
    ]);
    expect(await second.decryptCredential(left, context)).toBe("synthetic-left");
    expect(await first.decryptCredential(right, context)).toBe("synthetic-right");
    expect(await readKeys(first.credentialDatabase)).toHaveLength(1);
  });

  it("模块重载后仍从 IndexedDB 取得原密钥", async () => {
    const original = await import("../src/lib/credential-vault");
    const envelope = await original.encryptCredential("synthetic-persistent", context);
    vi.resetModules();
    const reloaded = await import("../src/lib/credential-vault");
    expect(await reloaded.decryptCredential(structuredClone(envelope), context)).toBe("synthetic-persistent");
    const another = await reloaded.encryptCredential("synthetic-another", context);
    expect(await original.decryptCredential(another, context)).toBe("synthetic-another");
  });

  it("缺少主密钥时解密失败且不自动生成新密钥", async () => {
    const vault = await import("../src/lib/credential-vault");
    const envelope = await vault.encryptCredential("synthetic-lost", context);
    await deleteDatabase(vault.credentialDatabase);
    const generate = vi.spyOn(webcrypto.subtle, "generateKey");
    await expect(vault.decryptCredential(envelope, context)).rejects.toThrow("本机加密密钥不可用");
    expect(generate).not.toHaveBeenCalled();
    expect(await readKeys(vault.credentialDatabase)).toEqual([]);
  });

  it("持久化的主密钥不可导出，且只允许加解密", async () => {
    const vault = await import("../src/lib/credential-vault");
    await vault.encryptCredential("synthetic-key", context);
    const keys = await readKeys(vault.credentialDatabase);
    expect(keys).toHaveLength(1);
    const key = keys[0] as webcrypto.CryptoKey;
    expect(Object.prototype.toString.call(key)).toBe("[object CryptoKey]");
    expect(key.type).toBe("secret");
    expect(key.extractable).toBe(false);
    expect(key.algorithm).toEqual({ name: "AES-GCM", length: 256 });
    expect([...key.usages].sort()).toEqual(["decrypt", "encrypt"]);
    await expect(webcrypto.subtle.exportKey("raw", key)).rejects.toThrow();
    await expect(webcrypto.subtle.exportKey("jwk", key)).rejects.toThrow();
  });

  it.each(["", "synthetic-key", "测试密钥🔑"])("可往返保存 %j，包括无鉴权使用的空字符串", async plaintext => {
    const vault = await import("../src/lib/credential-vault");
    const envelope = await vault.encryptCredential(plaintext, context);
    expect(envelope.version).toBe(1);
    expect(envelope.iv).toHaveLength(12);
    expect(envelope.ciphertext).toHaveLength(new TextEncoder().encode(plaintext).length + 16);
    expect(await vault.decryptCredential(envelope, context)).toBe(plaintext);
  });

  it.each(["ciphertext", "iv", "tag", "context"] as const)("拒绝 %s 篡改", async field => {
    const vault = await import("../src/lib/credential-vault");
    const envelope = await vault.encryptCredential("synthetic-authenticated-key", context);
    const changed = structuredClone(envelope);
    if (field === "iv") changed.iv[0] ^= 1;
    else if (field === "ciphertext") changed.ciphertext[0] ^= 1;
    else if (field === "tag") changed.ciphertext[changed.ciphertext.length - 1] ^= 1;
    await expect(vault.decryptCredential(changed, field === "context" ? context + "changed" : context)).rejects.toThrow();
    expect(await vault.decryptCredential(envelope, context)).toBe("synthetic-authenticated-key");
  });

  it.each([
    { version: 2, iv: Array(12).fill(0), ciphertext: Array(16).fill(0) },
    { version: 1, iv: Array(11).fill(0), ciphertext: Array(16).fill(0) },
    { version: 1, iv: [...Array(11).fill(0), 256], ciphertext: Array(16).fill(0) },
    { version: 1, iv: Array(12).fill(0), ciphertext: Array(15).fill(0) },
    { version: 1, iv: Array(12).fill(0), ciphertext: [...Array(16).fill(0), 0.5] },
  ])("拒绝损坏 envelope，且不打开数据库：%j", async envelope => {
    const vault = await import("../src/lib/credential-vault");
    const open = vi.spyOn(factory, "open");
    await expect(vault.decryptCredential(envelope as EncryptedCredential, context)).rejects.toThrow("密钥数据无效");
    expect(open).not.toHaveBeenCalled();
  });

  it("put 同步抛出 DataCloneError 时拒绝加密，不遗留密钥且可重试", async () => {
    const vault = await import("../src/lib/credential-vault");
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new DOMException("Synthetic CryptoKey clone failure", "DataCloneError");
    });
    const encrypt = vi.spyOn(webcrypto.subtle, "encrypt");
    await expect(vault.encryptCredential("synthetic-uncloneable", context)).rejects.toThrow("密钥存储操作失败");
    expect(put).toHaveBeenCalledTimes(1);
    expect(encrypt).not.toHaveBeenCalled();
    put.mockRestore();
    expect(await readKeys(vault.credentialDatabase)).toEqual([]);
    const envelope = await vault.encryptCredential("synthetic-retry", context);
    expect(await vault.decryptCredential(envelope, context)).toBe("synthetic-retry");
    expect(await readKeys(vault.credentialDatabase)).toHaveLength(1);
    await deleteDatabase(vault.credentialDatabase);
  });

  it("put 请求成功但事务随后 abort 时不能报告加密成功，且可重试", async () => {
    const vault = await import("../src/lib/credential-vault");
    const originalPut = IDBObjectStore.prototype.put;
    let requestSucceeded = false;
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      const request = originalPut.call(this, value, key);
      const transaction = this.transaction;
      request.addEventListener("success", () => {
        requestSucceeded = true;
        transaction.abort();
      });
      return request;
    });
    await expect(vault.encryptCredential("synthetic-aborted", context)).rejects.toThrow("密钥存储操作失败");
    expect(requestSucceeded).toBe(true);
    put.mockRestore();
    expect(await readKeys(vault.credentialDatabase)).toEqual([]);
    const envelope = await vault.encryptCredential("synthetic-retry", context);
    expect(await vault.decryptCredential(envelope, context)).toBe("synthetic-retry");
    await deleteDatabase(vault.credentialDatabase);
  });

  it("读取密钥请求成功但事务随后 abort 时也必须拒绝解密", async () => {
    const vault = await import("../src/lib/credential-vault");
    const envelope = await vault.encryptCredential("synthetic-original", context);
    const originalGet = IDBObjectStore.prototype.get;
    const get = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, query: IDBValidKey | IDBKeyRange) {
      const request = originalGet.call(this, query);
      const transaction = this.transaction;
      request.addEventListener("success", () => transaction.abort());
      return request;
    });
    await expect(vault.decryptCredential(envelope, context)).rejects.toThrow("密钥存储操作失败");
    get.mockRestore();
    expect(await vault.decryptCredential(envelope, context)).toBe("synthetic-original");
    await deleteDatabase(vault.credentialDatabase);
  });

  it("数据库版本错误应拒绝操作，而不是覆盖已有数据库", async () => {
    const vault = await import("../src/lib/credential-vault");
    const database = await openDatabase(vault.credentialDatabase, 2);
    database.close();
    await expect(vault.encryptCredential("synthetic-key", context)).rejects.toThrow("无法打开本机密钥存储");
    const unchanged = await openDatabase(vault.credentialDatabase, 2);
    expect(unchanged.version).toBe(2);
    unchanged.close();
    await deleteDatabase(vault.credentialDatabase);
  });
});
