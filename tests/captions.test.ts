import { describe, it, expect } from "vitest";
import {
  activeCue,
  nearbyCue,
  clock,
  exportCaptions,
  normalizeCues,
  parseCaptions,
  plainText,
  translationFor,
} from "../src/lib/captions";
describe("字幕互操作", () => {
  it("解析带 BOM、CRLF、多行文本和 HTML 的 SRT", () => {
    expect(
      parseCaptions(
        "\uFEFF1\r\n00:00:01,250 --> 00:00:03,000\r\n<i>Hello</i> &amp; welcome\r\n第二行\r\n",
      ),
    ).toEqual([{ start: 1.25, end: 3, text: "Hello & welcome\n第二行" }]);
  });
  it("跳过 WebVTT 样式、注释和定位设置", () => {
    expect(
      parseCaptions(
        "WEBVTT\n\nNOTE test\nnot a cue\n\nSTYLE\n::cue {color:red}\n\ncue-a\n00:01.000 --> 00:03.200 align:start\n<v Speaker>Hello</v>",
      ),
    ).toEqual([{ start: 1, end: 3.2, text: "Hello" }]);
  });
  it("解析平台字幕 JSON", () => {
    expect(
      parseCaptions(
        JSON.stringify({ body: [{ from: 0, to: 2, content: "你好" }] }),
      ),
    ).toEqual([{ start: 0, end: 2, text: "你好" }]);
    expect(
      parseCaptions(
        JSON.stringify({
          events: [
            {
              tStartMs: 1000,
              dDurationMs: 500,
              segs: [{ utf8: "hello " }, { utf8: "world" }],
            },
            { tStartMs: 0, dDurationMs: 0 },
          ],
        }),
      ),
    ).toEqual([{ start: 1, end: 1.5, text: "hello world" }]);
  });
  it("丢弃非法区间，去重并排序", () => {
    expect(
      normalizeCues([
        { start: 3, end: 4, text: "B" },
        { start: -1, end: 2, text: "bad" },
        { start: 1, end: 2, text: "A" },
        { start: 1, end: 2, text: "A" },
        { start: 3, end: 3, text: "zero" },
      ]),
    ).toEqual([
      { start: 1, end: 2, text: "A" },
      { start: 3, end: 4, text: "B" },
    ]);
  });
  it("不把错误时间和任意文本当成字幕", () => {
    expect(() =>
      parseCaptions("1\n00:61:00,000 --> 01:02:00,000\nInvalid"),
    ).toThrow();
    expect(() => parseCaptions("not subtitles")).toThrow();
  });
  it.each(["srt", "vtt"] as const)(
    "双语 %s 导出可重新导入，毫秒进位正确",
    (format) => {
      const cues = [{ start: 59.9998, end: 61.5, text: "Hello\n你好" }];
      const output = exportCaptions(cues, format);
      expect(parseCaptions(output)).toEqual([
        { start: 60, end: 61.5, text: "Hello\n你好" },
      ]);
      expect(output).not.toContain("00:00:60");
    },
  );
  it("文本导出不夹带时间戳", () =>
    expect(
      exportCaptions(
        [
          { start: 0, end: 1, text: "A" },
          { start: 2, end: 3, text: "B" },
        ],
        "txt",
      ),
    ).toBe("A\nB"));
  it.each(["srt", "vtt"] as const)("%s 导出往返保留尖括号和实体正文", format => {
    const cues = [{ start: 0, end: 2, text: "Use <div> & 2 < 3 > 1; literal &lt;tag&gt;" }];
    expect(parseCaptions(exportCaptions(cues, format))).toEqual(cues);
    expect(exportCaptions(cues, "txt")).toBe(cues[0].text);
  });
  it("恶意标记转为普通文本而不是执行", () =>
    expect(plainText("<img src=x onerror=alert(1)>x &lt;b&gt; &#x1F600;")).toBe(
      "x <b> 😀",
    ));
});
describe("播放与双语时间轴", () => {
  const cues = [
    { start: 0, end: 10, text: "long" },
    { start: 3, end: 4, text: "short" },
    { start: 12, end: 14, text: "end" },
  ];
  it("区分实际播放区间与空隙，支持重叠字幕", () => {
    expect(activeCue(cues, -1)).toBe(-1);
    expect(activeCue(cues, 3)).toBe(1);
    expect(activeCue(cues, 4)).toBe(0);
    expect(activeCue(cues, 10)).toBe(-1);
    expect(activeCue(cues, 12)).toBe(2);
    expect(activeCue(cues, 14)).toBe(-1);
  });
  it("将分段不同的译文按重叠匹配，不匹配仅接触边界的句子", () => {
    expect(
      translationFor({ start: 0, end: 4, text: "original" }, [
        { start: 0, end: 2, text: "甲" },
        { start: 2, end: 4, text: "乙" },
        { start: 4, end: 5, text: "丙" },
      ]),
    ).toBe("甲 乙");
  });
  it("格式化超过一小时与非法时长", () => {
    expect(clock(3605)).toBe("1:00:05");
    expect(clock(NaN)).toBe("00:00");
  });
  it("选中行保持到下一句开始，覆盖重叠、间隙、开头、结尾和向后跳转", () => {
    expect(nearbyCue([], 10)).toBe(-1);
    expect(nearbyCue(cues, -1)).toBe(0);
    expect(nearbyCue(cues, 2.99)).toBe(0);
    expect(nearbyCue(cues, 3)).toBe(1);
    expect(nearbyCue(cues, 4)).toBe(1);
    expect(nearbyCue(cues, 11)).toBe(1);
    expect(nearbyCue(cues, 12)).toBe(2);
    expect(nearbyCue(cues, 13)).toBe(2);
    expect(nearbyCue(cues, 14)).toBe(2);
    expect(nearbyCue(cues, 100)).toBe(2);
    expect(nearbyCue(cues, 1)).toBe(0);
  });
});
