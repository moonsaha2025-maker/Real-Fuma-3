import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const distDir = path.join(rootDir, 'dist');
const distHtmlPath = path.join(distDir, 'index.html');
const outHtmlPath = path.join(rootDir, 'real-fuma.html');

if (!fs.existsSync(distHtmlPath)) {
  console.error('Missing dist/index.html. Run "npm run build" first.');
  process.exit(1);
}

let html = fs.readFileSync(distHtmlPath, 'utf8');

const cssMatch = html.match(/<link rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/);
if (cssMatch) {
  const cssRel = cssMatch[1].replace(/^\//, '');
  const cssPath = path.join(distDir, cssRel);
  const cssContent = fs.readFileSync(cssPath, 'utf8');
  html = html.replace(cssMatch[0], () => `<style>\n${cssContent}\n</style>`);
}

const scriptMatch = html.match(/<script type="module"[^>]*src="([^"]+)"[^>]*><\/script>/);
if (!scriptMatch) {
  console.error('Could not find built module script tag in dist/index.html.');
  process.exit(1);
}

const jsRel = scriptMatch[1].replace(/^\//, '');
const jsPath = path.join(distDir, jsRel);
let jsContent = fs.readFileSync(jsPath, 'utf8');

// Inline referenced local image assets as Base64 data URIs so the HTML works standalone
const mimeByExt = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const assetRefs = new Set([
  ...(jsContent.match(/\/assets\/[^"'`\s)]+\.(?:png|jpe?g|webp|svg)/gi) || []),
]);

for (const ref of assetRefs) {
  const rel = ref.replace(/^\//, '');
  const distAsset = path.join(distDir, rel);
  const publicAsset = path.join(rootDir, 'public', rel);
  const assetFile = fs.existsSync(distAsset)
    ? distAsset
    : fs.existsSync(publicAsset)
      ? publicAsset
      : null;
  if (!assetFile) continue;
  const ext = path.extname(assetFile).toLowerCase();
  const mime = mimeByExt[ext] || 'application/octet-stream';
  const dataUri = `data:${mime};base64,${fs.readFileSync(assetFile).toString('base64')}`;
  jsContent = jsContent.split(ref).join(dataUri);
  html = html.split(ref).join(dataUri);
}

// Escape literal </script sequences if any exist inside string literals
jsContent = jsContent.replace(/<\/script/gi, '<\\/script');

// Remove external script tag from <head> and place inline module at end of <body>
html = html.replace(scriptMatch[0], '');
html = html.replace('</body>', () => `  <script type="module">\n${jsContent}\n  </script>\n  </body>`);

fs.writeFileSync(outHtmlPath, html, 'utf8');
const mb = (fs.statSync(outHtmlPath).size / (1024 * 1024)).toFixed(2);
console.log(`Generated standalone HTML: ${outHtmlPath} (${mb} MB)`);
