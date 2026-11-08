// Keep normal cue-to-cue following brief; layout changes and large jumps snap.
export function scrollTranscript(container: HTMLElement, top: number, animate: boolean) {
  const target = Math.max(0, Math.min(top, container.scrollHeight - container.clientHeight));
  const from = container.scrollTop;
  if (!animate || Math.abs(target - from) < 1) {
    container.scrollTo({ top: target, behavior: "instant" });
    return () => {};
  }
  const started = performance.now();
  let frame = 0;
  let cancelled = false;
  const step = (now: number) => {
    if (cancelled) return;
    const progress = Math.min(1, Math.max(0, (now - started) / 120));
    const eased = 1 - (1 - progress) ** 3;
    container.scrollTo({ top: from + (target - from) * eased, behavior: "instant" });
    if (progress < 1) frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
  return () => {
    cancelled = true;
    cancelAnimationFrame(frame);
  };
}
