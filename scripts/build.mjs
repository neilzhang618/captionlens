import { build as viteBuild } from "vite";
import { build } from "esbuild";
import { readdir, readFile, writeFile } from "node:fs/promises";
await viteBuild();
await build({
  entryPoints: ["src/extension/background.ts"],
  outfile: "dist/background.js",
  bundle: true,
  format: "esm",
  target: "chrome116",
  minify: true,
});
await build({
  entryPoints: ["src/extension/auto.ts"],
  outfile: "dist/auto.js",
  bundle: true,
  format: "iife",
  target: "chrome116",
  minify: true,
});
const cssFiles = (await readdir("dist/assets")).filter((name) => name.endsWith(".css") && !name.startsWith("options-"));
const embeddedCss = (await Promise.all(cssFiles.map((name) => readFile("dist/assets/" + name, "utf8")))).join("\n");
await build({
  entryPoints: ["src/extension/embedded.tsx"],
  outfile: "dist/embedded.js",
  bundle: true,
  format: "iife",
  target: "chrome116",
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
    __CAPTIONLENS_CSS__: JSON.stringify(embeddedCss),
  },
});

// Ship license notices alongside the runtime bundle.
const { createRequire } = await import('node:module');
const { dirname, join } = await import('node:path');
const require = createRequire(import.meta.url);
const notices = [];
const licensed = new Set();
async function collectLicense(name, from = process.cwd()) {
  if (name.startsWith('@types/')) return;
  let directory = dirname(require.resolve(name, { paths: [from] }));
  let metadata;
  while (true) {
    metadata = await readFile(join(directory, 'package.json'), 'utf8').then(JSON.parse).catch(() => undefined);
    if (metadata?.name === name) break;
    const parent = dirname(directory);
    if (parent === directory) throw new Error('Cannot locate license package: ' + name);
    directory = parent;
  }
  const identity = name + '@' + metadata.version;
  if (licensed.has(identity)) return;
  licensed.add(identity);
  const filename = (await readdir(directory)).find(file => /^licen[cs]e(?:\..*)?$/i.test(file));
  if (!filename) throw new Error('Missing license notice for ' + identity);
  const license = await readFile(join(directory, filename), 'utf8');
  notices.push('# ' + name + ' ' + metadata.version + '\n\n' + license);
  for (const dependency of Object.keys(metadata.dependencies ?? {})) await collectLicense(dependency, directory);
}
for (const name of ['react', 'react-dom', 'lucide-react', 'tailwindcss', 'react-markdown', 'remark-gfm']) await collectLicense(name);
await writeFile('dist/THIRD_PARTY_NOTICES.md', notices.join('\n\n---\n\n'));
