import { aiSettingsKey, emptyAISettings, normalizeAISettings, type AISettings } from "./ai";
import { emptySettings, normalizeSettings, settingsKey, type TranscribeSettings } from "./transcribe";
import { decryptCredential, encryptCredential, type EncryptedCredential } from "./credential-vault";

export type ConnectionSettings = AISettings | TranscribeSettings;
export const connectionKeys = [settingsKey, aiSettingsKey];
export const secretKey = (key: string) => "connectionSecret:" + key;
type StoredConnection = ConnectionSettings & { credentialVersion?: 1; credentialEpoch?: string; encryptedCredential?: EncryptedCredential };
type SessionSecret = { epoch: string; apiKey: string; url: string };
const credentialContext = (key: string, value: StoredConnection) => JSON.stringify([1, key, value.url, value.model ?? "", !!value.apiKeyRequired, value.credentialEpoch]);
const unavailableMessage = "已保存的 API key 无法解密或已丢失，请在扩展选项中重新填写并保存；不会自动改用无密钥请求。";
const initializations = new Map<string, Promise<void>>();
let writes = Promise.resolve();

async function storedConnection(key: string, settings: ConnectionSettings): Promise<StoredConnection> {
  const stored: StoredConnection = { url: settings.url, model: settings.model ?? "", apiKey: "", apiKeyRequired: !!settings.apiKey, credentialVersion: 1, credentialEpoch: crypto.randomUUID() };
  if (settings.url) stored.encryptedCredential = await encryptCredential(settings.apiKey, credentialContext(key, stored));
  return stored;
}

export function initializeConnectionStorage(key?: string): Promise<void> {
  if (key === undefined) return Promise.all(connectionKeys.map(connectionKey => initializeConnectionStorage(connectionKey))).then(() => {});
  assertKey(key);
  const pending = initializations.get(key);
  if (pending) return pending.then(() => chrome.storage.session.remove(secretKey(key)).catch(() => {}));
  const initialization = (async () => {
    const stored = await chrome.storage.local.get(key);
    const value = stored[key] as StoredConnection | undefined;
    let secret: SessionSecret | undefined;
    if (value && !value.credentialVersion && !value.encryptedCredential && !value.apiKey && value.apiKeyRequired && value.credentialEpoch) {
      await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      secret = (await chrome.storage.session.get(secretKey(key)))[secretKey(key)] as SessionSecret | undefined;
    }
    const legacyKey = !value?.credentialVersion && !value?.encryptedCredential ? value?.apiKey || (secret?.epoch === value?.credentialEpoch && secret?.url === value?.url ? secret?.apiKey : "") : "";
    if (value && !value.credentialVersion && !value.encryptedCredential && (legacyKey || !value.apiKeyRequired))
      await chrome.storage.local.set({ [key]: await storedConnection(key, { ...value, apiKey: legacyKey || "" }) });
    else if (value?.encryptedCredential && value.apiKey) await chrome.storage.local.set({ [key]: { ...value, apiKey: "" } });
    await chrome.storage.session.remove(secretKey(key)).catch(() => {});
  })().catch(error => { initializations.delete(key); throw error; });
  initializations.set(key, initialization);
  return initialization;
}

function assertKey(key: string) {
  if (!connectionKeys.includes(key)) throw new Error("不支持的服务配置。");
}

export async function readConnection(key: string, requireCredential = true): Promise<ConnectionSettings> {
  assertKey(key);
  try { await initializeConnectionStorage(key); }
  catch { if (requireCredential) throw new Error("本机密钥迁移失败，请在扩展选项中重新保存或清除连接；未改用无密钥请求。"); }
  await writes;
  const saved = (await chrome.storage.local.get(key))[key] as StoredConnection | undefined;
  if (!saved) return { ...(key === aiSettingsKey ? emptyAISettings : emptySettings) };
  const result: ConnectionSettings = { url: saved.url, model: saved.model ?? "", apiKey: "", apiKeyRequired: !!saved.apiKeyRequired || !!saved.apiKey };
  if (saved.credentialVersion === 1 && saved.encryptedCredential && saved.credentialEpoch) {
    try { result.apiKey = await decryptCredential(saved.encryptedCredential, credentialContext(key, saved)); }
    catch { result.apiKeyRequired = true; }
  } else if (result.url) result.apiKeyRequired = true;
  if (requireCredential && result.url && result.apiKeyRequired && !result.apiKey) throw new Error(unavailableMessage);
  return result;
}

export function saveConnection(key: string, settings: ConnectionSettings): Promise<void> {
  assertKey(key);
  const value = key === aiSettingsKey ? normalizeAISettings(settings as AISettings) : normalizeSettings(settings);
  const operation = writes.then(async () => {
    await initializeConnectionStorage(key).catch(error => { if (value.url) throw error; });
    await chrome.storage.local.set({ [key]: await storedConnection(key, value) });
  });
  writes = operation.catch(() => {});
  return operation;
}
