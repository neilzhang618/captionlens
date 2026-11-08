// getRandomValues is available in isolated worlds on ordinary HTTP pages too.
export function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), word => word.toString(16).padStart(8, "0")).join("");
}
