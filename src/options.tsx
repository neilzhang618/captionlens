import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Captions, LoaderCircle, PlugZap, Save } from "lucide-react";
import { isExtension, readLocal, send, writeLocal } from "./lib/bridge";
import { emptySettings, normalizeSettings, serviceOrigin, settingsKey, type TranscribeSettings } from "./lib/transcribe";
import "./options.css";

function Options() {
  const [settings, setSettings] = useState<TranscribeSettings>(emptySettings);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    void readLocal(settingsKey, emptySettings).then(value => { setSettings(value); setLoaded(true); })
      .catch(() => setError("无法读取已保存的设置，请重新打开本页。"));
  }, []);
  async function act(action: "test" | "save") {
    setError(""); setMessage("");
    try {
      const value = normalizeSettings(settings);
      if (action === "test" && !value.url) throw new Error("请先填写转写服务地址。");
      setBusy(action);
      // Request only the configured host, directly inside the button gesture.
      if (isExtension && value.url && !await chrome.permissions.request({ origins: [serviceOrigin(value.url)] }))
        throw new Error("未获得该服务的访问权限，设置尚未保存。");
      if (action === "save") {
        await writeLocal(settingsKey, value);
        setSettings(value);
        setMessage(value.url ? "已保存。没有网页字幕时将自动转写；已缓存的字幕会直接复用。" : "已关闭自动转写；已缓存的字幕仍可使用。");
      } else {
        if (!isExtension) throw new Error("请在 Chrome 扩展的选项页测试连接。");
        const kind = await send<"local" | "openai">({ type: "testTranscribe", settings: value });
        setMessage(kind === "local" ? "连接成功，Local Transcribe 的音频上传权限已验证。测试未上传音频或创建任务；请保存设置。" : "连接成功，兼容 Whisper 的音频上传接口已验证。请保存设置。");
      }
    } catch (e) { setError(e instanceof Error ? e.message : "操作失败，请重试。"); }
    finally { setBusy(""); }
  }
  return <main className="options-page">
    <header><span className="brand-icon"><Captions size={26} aria-hidden="true" /></span><span>CaptionLens</span></header>
    <section aria-labelledby="settings-title">
      <p className="eyebrow">字幕 · 自动转写</p>
      <h1 id="settings-title">让没有字幕的视频，也能阅读。</h1>
      <p className="intro">优先读取网页字幕；没有可读字幕时，将视频音频发送到指定服务生成字幕。转写结果保存在此浏览器，刷新页面无需重新转写。</p>
      <form onSubmit={event => { event.preventDefault(); void act("save"); }}>
        <fieldset disabled={!loaded || !!busy}>
          <label htmlFor="service-url">转写服务地址</label>
          <input id="service-url" type="url" placeholder="http://127.0.0.1:43187" value={settings.url} autoComplete="off" spellCheck={false}
            aria-describedby="url-help" onChange={event => { setSettings({ ...settings, url: event.target.value }); setMessage(""); setError(""); }} />
          <p id="url-help" className="hint">支持本地或远程 Local Transcribe，以及提供 whisper-1 和时间戳的 OpenAI 兼容 API。留空并保存可关闭自动转写。</p>
          <label htmlFor="service-key">API key <span className="optional">可选</span></label>
          <input id="service-key" type="password" autoComplete="new-password" spellCheck={false} placeholder="无需鉴权时留空" value={settings.apiKey}
            aria-describedby="key-help" onChange={event => { setSettings({ ...settings, apiKey: event.target.value }); setMessage(""); setError(""); }} />
          <p id="key-help" className="hint">仅保存在此浏览器，不同步；以 Bearer 方式发送给所配置服务。</p>
          <div className="options-actions">
            <button type="button" className="secondary" onClick={() => void act("test")}><PlugZap size={17} aria-hidden="true" />{busy === "test" ? "测试中…" : "测试连接"}</button>
            <button type="submit"><Save size={17} aria-hidden="true" />{busy === "save" ? "保存中…" : "保存设置"}</button>
          </div>
        </fieldset>
      </form>
      {busy && <LoaderCircle className="spin" size={18} aria-label="正在处理" />}
      <div role="status" className="success">{message}</div>
      {error && <p role="alert" className="options-error">{error}</p>}
    </section>
    <footer>仅为你填写的服务申请访问权限。音频下载完成后，转写可在后台继续。</footer>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Options />);
