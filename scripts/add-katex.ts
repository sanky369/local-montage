/**
 * Copy KaTeX (math typesetting) into a HyperFrames overlay folder so its page can render equations
 * offline, with no CDN.
 *
 *   npx tsx scripts/add-katex.ts <overlayDir> [<overlayDir> ...]
 *
 * Writes <overlayDir>/assets/katex/{katex.min.js,katex.min.css,fonts/*.woff2}. In the overlay's
 * index.html:
 *
 *   <link rel="stylesheet" href="assets/katex/katex.min.css" />
 *   <script src="assets/katex/katex.min.js"></script>
 *   ...
 *   <div id="eq1"></div>
 *   <script>katex.render(String.raw`E = h\nu`, document.getElementById("eq1"), { displayMode: true });</script>
 *
 * katex.render is synchronous and deterministic, so it is safe in a HyperFrames composition.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dist = path.join(path.dirname(require.resolve('katex/package.json')), 'dist');

const dirs = process.argv.slice(2);
if (!dirs.length) {
  console.error('usage: add-katex.ts <overlayDir> [<overlayDir> ...]');
  process.exit(2);
}
for (const dir of dirs) {
  if (!fs.existsSync(path.join(dir, 'index.html'))) {
    console.error(`skip ${dir}: no index.html`);
    process.exitCode = 1;
    continue;
  }
  const out = path.join(dir, 'assets', 'katex');
  fs.mkdirSync(path.join(out, 'fonts'), { recursive: true });
  fs.copyFileSync(path.join(dist, 'katex.min.js'), path.join(out, 'katex.min.js'));
  // Keep only the woff2 fonts (Chromium renders them) and drop the woff/ttf fallbacks from the CSS.
  const css = fs
    .readFileSync(path.join(dist, 'katex.min.css'), 'utf8')
    .replace(/,url\(fonts\/[^)]+\.woff\) format\("woff"\)/g, '')
    .replace(/,url\(fonts\/[^)]+\.ttf\) format\("truetype"\)/g, '');
  fs.writeFileSync(path.join(out, 'katex.min.css'), css);
  let n = 0;
  for (const f of fs.readdirSync(path.join(dist, 'fonts'))) {
    if (f.endsWith('.woff2')) {
      fs.copyFileSync(path.join(dist, 'fonts', f), path.join(out, 'fonts', f));
      n++;
    }
  }
  console.log(`KaTeX -> ${out} (${n} fonts)`);
}
