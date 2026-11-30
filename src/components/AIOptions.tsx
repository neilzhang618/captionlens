import { useEffect, useState } from "react";
import { List, PlugZap, Save } from "lucide-react";
import { aiServiceOrigin, aiSettingsKey, emptyAISettings, normalizeAISettings, requireAISettings, type AISettings } from "../lib/ai";
import { isExtension, readLocal, send, writeLocal } from "../lib/bridge";

export function AIOptions() {
  const [settings, setSettings] = useState<AISettings>(emptyAISettings);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!isExtension) { setLoaded(true); return; }
    void readLocal(aiSettingsKey, emptyAISettings).then(value => {
      setSettings(value);
      setLoaded(true);
    }).catch(() => setError("无法读取或解密 AI 设置，连接已暂停，不会改用无密钥请求。本页尚未加载配置，请重新打开后重试；若仍失败，请检查扩展本地存储是否可用。"));
  }, []);

  function change(field: keyof AISettings, value: string) {
    setSettings(previous => ({ ...previous, [field]: value }));
    if (field !== "model") setModels([]);
    setMessage("");
    setError("");
  }

  async function act(action: "save" | "test" | "models" | "clear") {
    setError("");
    setMessage("");
    try {
      const value = action === "clear" ? { ...emptyAISettings } : normalizeAISettings(settings);
      if (action !== "save" && action !== "clear" && !value.url) throw new Error("请先填写 AI 服务地址。");
      if (action !== "models" && value.url) requireAISettings(value);
      if (!isExtension) throw new Error("请在 Chrome 扩展的选项页配置 AI 连接。");
      setBusy(action);
      // This call stays in the user gesture, before any asynchronous work.
      if (value.url && !await chrome.permissions.request({ origins: [aiServiceOrigin(value.url)] }))
        throw new Error("未获得 AI 服务的访问权限，设置尚未保存。");
      if (action === "save" || action === "clear") {
        await writeLocal(aiSettingsKey, value);
        setSettings(value);
        setModels([]);
        setMessage(value.url ? "AI 连接已保存。生成总结时会发送视频标题、地址、带时间戳的字幕和时间链接。" : "已清除保存的 AI 密钥并停用连接，已缓存的总结仍可查看；主机授权未撤销，已发送请求不保证撤回，Local Transcribe 的自动校对配置不受此开关控制。");
      } else if (action === "models") {
        const ids = await send<string[]>({ type: "listAIModels", settings: value });
        setModels(ids);
        setMessage(ids.length ? "已读取 " + ids.length + " 个模型，请在模型输入框选择或填写模型 ID。" : "服务未列出模型，请手动填写模型 ID。");
      } else {
        await send({ type: "testAI", settings: value });
        setMessage("连接成功，所选模型已返回文本。请保存设置。");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "AI 设置操作失败，请重试。");
    } finally { setBusy(""); }
  }

  return <section aria-labelledby="ai-settings-title" id="ai-settings">
    <p className="eyebrow">AI · 视频总结</p>
    <h2 id="ai-settings-title">连接模型，整理视频要点。</h2>
    <p className="intro">支持 OpenAI 兼容的 Chat Completions API。点击生成或重新生成总结时，将视频标题、视频地址、带时间戳的当前字幕和逐条时间链接发送到此 AI 服务，生成 Markdown 分段总结；字幕也可能来自手动导入。其他网站的视频地址可能保留查询参数，请确认不包含敏感信息。此配置不控制 Local Transcribe 的自动校对。</p>
    <form onSubmit={event => { event.preventDefault(); void act("save"); }}>
      <fieldset disabled={!loaded || !!busy}>
        <label htmlFor="ai-url">AI 服务地址</label>
        <input id="ai-url" type="url" placeholder="https://api.example.com/v1" value={settings.url} autoComplete="off" spellCheck={false}
          aria-describedby="ai-url-help" onChange={event => change("url", event.target.value)} />
        <p id="ai-url-help" className="hint">填写 API 基础地址（含版本或代理路径），也可粘贴完整的 /chat/completions 地址。仅填写域名时自动使用 /v1；远程地址必须 HTTPS，HTTP 仅允许 localhost、127.0.0.0/8 或 [::1]。留空并保存可关闭此 AI 连接。</p>
        <label htmlFor="ai-key">AI API key <span className="optional">可选</span></label>
        <input id="ai-key" type="password" autoComplete="new-password" spellCheck={false} placeholder="无需鉴权时留空" value={settings.apiKey}
          aria-describedby="ai-key-help" onChange={event => change("apiKey", event.target.value)} />
        <p id="ai-key-help" className="hint">API key 默认使用 AES-GCM 加密，密文与地址、模型元数据保存在 chrome.storage.local；不可导出的 CryptoKey 保存在扩展 IndexedDB，跨重启自动解密，不使用 Chrome 同步存储。缺少解密密钥或解密失败时暂停连接，不会改用无密钥请求。旧明文及暂存在 storage.session 的旧密钥自动迁移加密，失败暂停连接，不降级为明文保存或无密钥请求。这不是系统钥匙串保障，不能抵御完整浏览器 profile、设备或可信扩展上下文被攻陷。读取模型、测试连接和总结请求均以 Bearer 方式发送给指定 AI 服务。回环 HTTP 仍是明文连接。</p>
        {settings.apiKeyRequired && !settings.apiKey && <p className="hint">当前表单缺少可验证的凭据。请填写密钥；仅当服务确实无需鉴权时，<button type="button" className="secondary" onClick={() => setSettings(previous => ({ ...previous, apiKeyRequired: false }))}>确认此服务无需 API key</button>，然后保存。表单修改保存前不生效，后台仍按已保存配置运行；已保存凭据损坏时不会自动改用无密钥请求。</p>}
        <label htmlFor="ai-model">总结模型</label>
        <input id="ai-model" list="ai-models" placeholder="选择或输入模型 ID" value={settings.model} autoComplete="off" spellCheck={false}
          aria-describedby="ai-model-help" onChange={event => change("model", event.target.value)} />
        <datalist id="ai-models">{models.map(model => <option value={model} key={model} />)}</datalist>
        <p id="ai-model-help" className="hint">可读取服务的模型列表，也可直接填写。请选择支持文本对话、上下文足以容纳视频字幕的模型。测试连接会发送一次简短模型请求，不发送视频字幕。</p>
        <div className="options-actions">
          <button type="button" className="secondary" onClick={() => void act("models")}><List size={17} aria-hidden="true" />{busy === "models" ? "读取中…" : "读取模型"}</button>
          <button type="button" className="secondary" onClick={() => void act("test")}><PlugZap size={17} aria-hidden="true" />{busy === "test" ? "测试中…" : "测试 AI 连接"}</button>
          <button type="submit"><Save size={17} aria-hidden="true" />{busy === "save" ? "保存中…" : "保存 AI 设置"}</button>
          <button type="button" className="secondary" disabled={!isExtension} onClick={() => void act("clear")}>{busy === "clear" ? "清除中…" : "清除 AI 密钥并停用连接"}</button>
        </div>
      </fieldset>
    </form>
    <div role="status" className="success">{message}</div>
    {error && <p role="alert" className="options-error">{error}</p>}
  </section>;
}
