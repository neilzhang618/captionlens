export const credentialDatabase = "captionlens-credentials";
export type EncryptedCredential = { version: 1; iv: number[]; ciphertext: number[] };

async function openVault(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let blocked = false;
    const request = indexedDB.open(credentialDatabase, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => {
      if (blocked) { request.result.close(); return; }
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(new Error("无法打开本机密钥存储，请检查浏览器存储设置。"));
    request.onblocked = () => {
      blocked = true;
      reject(new Error("本机密钥存储被占用，请关闭其他扩展设置页后重试。"));
    };
  });
}

async function vaultKey(create: boolean): Promise<CryptoKey> {
  const candidate = create ? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]) : undefined;
  const database = await openVault();
  try {
    return await new Promise<CryptoKey>((resolve, reject) => {
      const transaction = database.transaction("keys", create ? "readwrite" : "readonly");
      const store = transaction.objectStore("keys");
      const request = store.get("master");
      let result: CryptoKey | undefined;
      request.onsuccess = () => {
        result = request.result;
        if (!result && candidate) {
          result = candidate;
          try { store.put(candidate, "master"); }
          catch {
            result = undefined;
            transaction.abort();
          }
        }
      };
      transaction.oncomplete = () => result ? resolve(result) : reject(new Error("本机加密密钥不可用。"));
      transaction.onabort = transaction.onerror = () => reject(new Error("本机密钥存储操作失败，请检查可用空间后重试。"));
    });
  } finally { database.close(); }
}

export async function encryptCredential(apiKey: string, context: string): Promise<EncryptedCredential> {
  const key = await vaultKey(true);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) }, key, new TextEncoder().encode(apiKey));
  return { version: 1, iv: [...iv], ciphertext: [...new Uint8Array(ciphertext)] };
}

export async function decryptCredential(value: EncryptedCredential, context: string): Promise<string> {
  const validBytes = (bytes: unknown): bytes is number[] => Array.isArray(bytes) && bytes.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255);
  if (value.version !== 1 || !validBytes(value.iv) || value.iv.length !== 12 || !validBytes(value.ciphertext) || value.ciphertext.length < 16)
    throw new Error("已保存的密钥数据无效。请重新填写密钥并保存。");
  const key = await vaultKey(false);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(value.iv), additionalData: new TextEncoder().encode(context) }, key, new Uint8Array(value.ciphertext));
  return new TextDecoder().decode(plaintext);
}
