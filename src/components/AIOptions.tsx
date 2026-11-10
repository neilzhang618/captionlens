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
    void readLocal(aiSettingsKey, emptyAISettings).then(value => {
      setSettings(value);
      setLoaded(true);
    }).catch(() => setError("无法读取 AI 设置，请重新打开本页。"));
  }, []);

  function change(field: keyof AISettings, value: string) {
    setSettings(previous => ({ ...previous, [field]: value }));
    if (field !== "model") setModels([]);
    setMessage("");
    setError("");
  }

  async function act(action: "save" | "test" | "models") {
    setError("");
    setMessage("");
    try {
      const value = normalizeAISettings(settings);
      if (action !== "save" && !value.url) throw new Error("请先填写 AI 服务地址。");
      if (action !== "models" && value.url) requireAISettings(value);
      if (!isExtension) throw new Error("请在 Chrome 扩展的选项页配置 AI 连接。");
      setBusy(action);
      // This call stays in the user gesture, before any asynchronous work.
      if (value.url && !await chrome.permissions.request({ origins: [aiServiceOrigin(value.url)] }))
        throw new Error("未获得 AI 服务的访问权限，设置尚未保存。");
      if (action === "save") {
        await writeLocal(aiSettingsKey, value);
        setSettings(value);
        setMessage(value.url ? "AI 连接已保存。在视频的「AI总结」页点击「生成总结」即可开始。" : "已关闭 AI 连接，已缓存的总结仍可查看。");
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
    <p className="intro">支持 OpenAI 兼容的 Chat Completions API。使用当前字幕生成 Markdown 分段总结，点击文中的时间链接可跳转到视频对应位置播放。</p>
    <form onSubmit={event => { event.preventDefault(); void act("save"); }}>
      <fieldset disabled={!loaded || !!busy}>
        <label htmlFor="ai-url">AI 服务地址</label>
        <input id="ai-url" type="url" placeholder="https://api.example.com/v1" value={settings.url} autoComplete="off" spellCheck={false}
          aria-describedby="ai-url-help" onChange={event => change("url", event.target.value)} />
        <p id="ai-url-help" className="hint">填写 API 基础地址（含版本或代理路径），也可粘贴完整的 /chat/completions 地址。仅填写域名时自动使用 /v1；留空并保存可关闭 AI 连接。</p>
        <label htmlFor="ai-key">AI API key <span className="optional">可选</span></label>
        <input id="ai-key" type="password" autoComplete="new-password" spellCheck={false} placeholder="无需鉴权时留空" value={settings.apiKey}
          aria-describedby="ai-key-help" onChange={event => change("apiKey", event.target.value)} />
        <p id="ai-key-help" className="hint">仅保存在当前浏览器，不同步；只在扩展后台发送给所配置的 AI 服务。</p>
        <label htmlFor="ai-model">总结模型</label>
        <input id="ai-model" list="ai-models" placeholder="选择或输入模型 ID" value={settings.model} autoComplete="off" spellCheck={false}
          aria-describedby="ai-model-help" onChange={event => change("model", event.target.value)} />
        <datalist id="ai-models">{models.map(model => <option value={model} key={model} />)}</datalist>
        <p id="ai-model-help" className="hint">可读取服务的模型列表，也可直接填写。请选择支持文本对话、上下文足以容纳视频字幕的模型。测试连接会发送一次简短模型请求，不发送视频字幕。</p>
        <div className="options-actions">
          <button type="button" className="secondary" onClick={() => void act("models")}><List size={17} aria-hidden="true" />{busy === "models" ? "读取中…" : "读取模型"}</button>
          <button type="button" className="secondary" onClick={() => void act("test")}><PlugZap size={17} aria-hidden="true" />{busy === "test" ? "测试中…" : "测试 AI 连接"}</button>
          <button type="submit"><Save size={17} aria-hidden="true" />{busy === "save" ? "保存中…" : "保存 AI 设置"}</button>
        </div>
      </fieldset>
    </form>
    <div role="status" className="success">{message}</div>
    {error && <p role="alert" className="options-error">{error}</p>}
  </section>;
}
