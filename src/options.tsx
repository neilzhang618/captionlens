import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Captions, List, LoaderCircle, PlugZap, Save } from "lucide-react";
import { isExtension, readLocal, send, writeLocal } from "./lib/bridge";
import { emptySettings, normalizeSettings, serviceOrigin, settingsKey, type TranscribeModels, type TranscribeSettings } from "./lib/transcribe";
import "./options.css";
import { AIOptions } from "./components/AIOptions";

function Options() {
  const [settings, setSettings] = useState<TranscribeSettings>(emptySettings);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState("");
  const [catalog, setCatalog] = useState<TranscribeModels | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!isExtension) { setLoaded(true); return; }
    void readLocal(settingsKey, emptySettings).then(value => { setSettings(value); setLoaded(true); })
      .catch(() => setError("无法读取或解密已保存的设置，连接已暂停，不会改用无密钥请求。本页尚未加载配置，请重新打开后重试；若仍失败，请检查扩展本地存储是否可用。"));
  }, []);
  function change(field: keyof TranscribeSettings, value: string) {
    setSettings(previous => ({ ...previous, [field]: value }));
    if (field !== "model") setCatalog(null);
    setMessage(""); setError("");
  }
  async function act(action: "test" | "save" | "models" | "clear") {
    setError(""); setMessage("");
    try {
      const value = action === "clear" ? { ...emptySettings } : normalizeSettings(settings);
      if (!isExtension) throw new Error("请在 Chrome 扩展的选项页配置转写连接；预览页不会保存服务凭据。");
      if (action !== "save" && action !== "clear" && !value.url) throw new Error("请先填写转写服务地址。");
      setBusy(action);
      // Request only the configured host, directly inside the button gesture.
      if (value.url && !await chrome.permissions.request({ origins: [serviceOrigin(value.url)] }))
        throw new Error("未获得该服务的访问权限，设置尚未保存。");
      if (action === "save" || action === "clear") {
        await writeLocal(settingsKey, value);
        setSettings(value);
        setCatalog(null);
        setMessage(value.url ? "已保存。没有网页字幕时将自动转写；已缓存的字幕会直接复用。" : "已清除保存的转写密钥并停用连接；已缓存的字幕仍可使用，主机授权未撤销，已发送请求和服务端任务不保证撤回。");
      } else if (action === "models") {
        setCatalog(null);
        if (!isExtension) throw new Error("请在 Chrome 扩展的选项页读取模型。");
        const info = await send<TranscribeModels>({ type: "listTranscribeModels", settings: value });
        setCatalog(info);
        setMessage(info.models.length ? "已读取 " + info.models.length + " 个模型，可在转写模型框中选择或填写；请保存设置。" : "服务未列出模型，可按服务文档手动填写模型 ID。");
      } else {
        if (!isExtension) throw new Error("请在 Chrome 扩展的选项页测试连接。");
        const kind = await send<"local" | "openai">({ type: "testTranscribe", settings: value });
        setMessage((kind === "local" ? "连接成功，Local Transcribe 的音频上传权限已验证。" : "连接成功，兼容 API 的音频上传接口已验证。") + "测试未上传音频，不验证模型实际转写能力；请保存设置。");
      }
    } catch (e) { setError((e instanceof Error ? e.message : "操作失败，请重试。") + (action === "models" ? " 无法读取列表时，仍可按服务文档手动填写转写模型 ID 并测试连接。" : "")); }
    finally { setBusy(""); }
  }
  return <main className="options-page">
    <header><span className="brand-icon"><Captions size={26} aria-hidden="true" /></span><span>CaptionLens</span></header>
    <section aria-labelledby="settings-title">
      <p className="eyebrow">字幕 · 自动转写</p>
      <h1 id="settings-title">让没有字幕的视频，也能阅读。</h1>
      <p className="intro">保存非空地址即启用自动转写：字幕栏打开且没有可读网页字幕时，会自动下载视频音频并将音频文件与模型 ID 上传到指定转写服务，无需逐次确认。密钥默认在本机加密记住，重启浏览器后自动解密使用；缺少解密密钥或解密失败时暂停连接，不会改用无密钥请求。转写结果缓存在当前浏览器。若 Local Transcribe 已配置 AI 校对，转写完成后还会自动请求校对，由该服务按其配置将字幕发送给校对模型服务；它可能是另一家远程服务，请先在 Local Transcribe 中确认接收方与数据处理规则。</p>
      <form onSubmit={event => { event.preventDefault(); void act("save"); }}>
        <fieldset disabled={!loaded || !!busy}>
          <label htmlFor="service-url">转写服务地址</label>
          <input id="service-url" type="url" placeholder="http://127.0.0.1:43187" value={settings.url} autoComplete="off" spellCheck={false}
            aria-describedby="url-help" onChange={event => change("url", event.target.value)} />
          <p id="url-help" className="hint">支持 Local Transcribe 与提供分段时间戳的 OpenAI 兼容转写 API。远程地址必须 HTTPS；HTTP 仅允许 localhost、127.0.0.0/8 或 [::1] 回环地址。留空并保存可关闭自动转写。</p>
          <label htmlFor="service-key">API key <span className="optional">可选</span></label>
          <input id="service-key" type="password" autoComplete="new-password" spellCheck={false} placeholder="无需鉴权时留空" value={settings.apiKey}
            aria-describedby="key-help" onChange={event => change("apiKey", event.target.value)} />
          <p id="key-help" className="hint">API key 默认使用 AES-GCM 加密，密文与地址、模型元数据保存在 chrome.storage.local；不可导出的 CryptoKey 保存在扩展 IndexedDB，跨重启自动解密，不使用 Chrome 同步存储。旧明文及暂存在 storage.session 的旧密钥自动迁移加密，失败暂停连接，不降级为明文保存或无密钥请求。这不是系统钥匙串保障，不能抵御完整浏览器 profile、设备或可信扩展上下文被攻陷。读取模型、测试连接和转写请求均以 Bearer 方式发送给指定服务。回环 HTTP 仍是明文连接。</p>
          {settings.apiKeyRequired && !settings.apiKey && <p className="hint">当前表单缺少可验证的凭据。请填写密钥；仅当服务确实无需鉴权时，<button type="button" className="secondary" onClick={() => setSettings(previous => ({ ...previous, apiKeyRequired: false }))}>确认此服务无需 API key</button>，然后保存。表单修改保存前不生效，后台仍按已保存配置运行；已保存凭据损坏时不会自动改用无密钥请求。</p>}
          <label htmlFor="service-model">转写模型 <span className="optional">可选</span></label>
          <input id="service-model" list="transcribe-models" placeholder="留空使用默认；也可选择或填写模型 ID" value={settings.model ?? ""} autoComplete="off" spellCheck={false}
            aria-describedby="model-help model-default" onChange={event => change("model", event.target.value)} />
          <datalist id="transcribe-models">{catalog?.models.map(model => <option value={model} key={model} />)}</datalist>
          <p id="model-help" className="hint">点击「读取转写模型」后选择，也可按服务文档手动填写。部分服务不提供列表；通用列表可能包含非转写模型，请确认所选模型支持 verbose_json 分段时间戳。</p>
          <p id="model-default" className="hint">{catalog?.kind === "local" && catalog.defaultModel ? "此服务当前默认模型：" + catalog.defaultModel + "。" : ""}留空时 Local Transcribe 跟随服务默认，兼容 API 使用 whisper-1。修改仅影响新的转写任务，已缓存字幕继续复用。</p>
          <div className="options-actions">
            <button type="button" className="secondary" onClick={() => void act("models")}><List size={17} aria-hidden="true" />{busy === "models" ? "读取中…" : "读取转写模型"}</button>
            <button type="button" className="secondary" onClick={() => void act("test")}><PlugZap size={17} aria-hidden="true" />{busy === "test" ? "测试中…" : "测试连接"}</button>
            <button type="submit"><Save size={17} aria-hidden="true" />{busy === "save" ? "保存中…" : "保存设置"}</button>
            <button type="button" className="secondary" disabled={!isExtension} onClick={() => void act("clear")}>{busy === "clear" ? "清除中…" : "清除转写密钥并停用连接"}</button>
          </div>
        </fieldset>
      </form>
      {busy && <LoaderCircle className="spin" size={18} aria-label="正在处理" />}
      <div role="status" className="success">{message}</div>
      {error && <p role="alert" className="options-error">{error}</p>}
    </section>
    <AIOptions />
    <footer>读取模型、测试和保存会为填写的服务主机申请访问权限；授权覆盖该主机的全部路径和端口。测试或读取模型不保存表单配置，但授权会保留；更换地址或关闭连接不会自动撤销旧授权，可在 Chrome 扩展管理中检查。生成或重新生成总结时，会发送视频标题、视频地址、带时间戳的当前字幕及逐条时间链接到 AI 服务；其他网站的视频地址可能保留查询参数。自动校对是转写服务的另一路径，不受「点击生成总结」限制。本机缓存最近使用的 20 份总结。</footer>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Options />);
