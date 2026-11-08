import type { Cue } from "./types";
export const demoLines = [
  [
    "Attention is the beginning of everything we learn.",
    "注意力，是一切学习的起点。",
  ],
  [
    "But every day, a hundred little things ask for it.",
    "可每一天，都有无数琐事争夺它。",
  ],
  [
    "A notification. Another tab. One more quick check.",
    "一条通知，一个标签页，再快速看一眼。",
  ],
  [
    "What if we gave our attention a little more room?",
    "如果给注意力多留一点空间，会怎样？",
  ],
  [
    "Start with one thing. Something that matters to you.",
    "从一件事开始，一件真正对你重要的事。",
  ],
  [
    "Make your space quiet, and your next step clear.",
    "让环境安静下来，让下一步清晰起来。",
  ],
  [
    "You do not need a perfect plan to begin.",
    "开始之前，不必先有一个完美的计划。",
  ],
  [
    "Twenty minutes of focus can change your afternoon.",
    "二十分钟的专注，就能改变一个下午。",
  ],
  [
    "When your mind wanders, simply bring it back.",
    "当思绪飘走时，只需轻轻把它带回来。",
  ],
  [
    "That return is not a failure. It is the practice.",
    "回到当下不是失败，而是练习本身。",
  ],
  [
    "Take a breath. Notice what you have understood.",
    "深呼吸，看看自己已经理解了什么。",
  ],
  [
    "Write it in your own words. Make it yours.",
    "用自己的语言写下来，让知识属于你。",
  ],
  [
    "Small moments of clarity become lasting knowledge.",
    "微小而清晰的瞬间，慢慢积累成持久的知识。",
  ],
  [
    "Learn a little more deeply, one moment at a time.",
    "每一次，都学得更深入一点。",
  ],
];
export const demoCues: Cue[] = demoLines.map(([text], i) => ({
  start: i * 6,
  end: i * 6 + 5.8,
  text,
}));
export const demoTranslation: Cue[] = demoLines.map(([, text], i) => ({
  start: i * 6,
  end: i * 6 + 5.8,
  text,
}));
