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
for (const name of ['react', 'react-dom', 'lucide-react', 'scheduler', 'tailwindcss']) {
  const packagePath = require.resolve(name + '/package.json', { paths: [dirname(require.resolve('react-dom/package.json')), process.cwd()] });
  const metadata = JSON.parse(await readFile(packagePath, 'utf8'));
  const license = await readFile(join(dirname(packagePath), 'LICENSE'), 'utf8');
  notices.push('# ' + name + ' ' + metadata.version + '\n\n' + license);
}
await writeFile('dist/THIRD_PARTY_NOTICES.md', notices.join('\n\n---\n\n'));
