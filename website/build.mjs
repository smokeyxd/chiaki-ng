// Makes the page for the server out of the readable one: no comments, short names, a new file name for whatever changed.
//   node build.mjs <the bridge's page with the website's css and js on top, gets changed> <new folder>
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const [src, out] = process.argv.slice(2).map((dir) => path.resolve(dir));
const LICENSE = '/*! Couch, built on chiaki-ng. AGPL-3.0 with the OpenSSL exception. Source: https://github.com/smokeyxd/chiaki-ng/tree/gta6-bridge */';

/** @returns {Promise<Record<string, string>>} the new name of each file */
async function make(entryPoints) {
  const { metafile } = await build({
    absWorkingDir: src, entryPoints, outbase: src, outdir: out, entryNames: '[dir]/[name]-[hash]',
    bundle: true, minify: true, format: 'esm', external: ['*.woff2'], banner: { js: LICENSE, css: LICENSE }, metafile: true, logLevel: 'warning',
  });
  return Object.fromEntries(Object.entries(metafile.outputs)
    .map(([file, { entryPoint }]) => [entryPoint, path.relative(out, path.resolve(src, file)).replaceAll('\\', '/')]));
}

function edit(file, change) {
  const text = fs.readFileSync(path.join(src, file), 'utf8');
  fs.writeFileSync(path.join(src, file), change(text));
}
const swap = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error(`expected ${from} exactly once`);
  return text.replace(from, to);
};

// These are loaded by name while a game starts, so their new names have to be known before the rest is built.
const names = await make(['js/video-worker.js', 'js/pcm-player-worklet.js', 'css/app.css', 'css/site.css']);
edit('js/video.js', (text) => swap(text, "'./video-worker.js'", `'./${path.basename(names['js/video-worker.js'])}'`));
edit('js/ws-transport.js', (text) => swap(text, "'js/pcm-player-worklet.js'", `'${names['js/pcm-player-worklet.js']}'`));
Object.assign(names, await make(['js/app.js']));

edit('index.html', (text) => {
  let html = text.replace(/\s*<!--[^]*?-->/g, '');
  html = swap(html, '"js/app.js"', `"${names['js/app.js']}"`);
  html = swap(html, '"css/app.css"', `"${names['css/app.css']}"`);
  return swap(html, '</head>', `  <link rel="stylesheet" href="${names['css/site.css']}">\n</head>`);
});
const readable = fs.readdirSync(src, { recursive: true }).filter((file) => /\.(js|css)$/.test(file)).map((file) => path.basename(file));
fs.cpSync(src, out, { recursive: true, filter: (file) => !/\.(js|css|md)$/.test(file) });

// A file that the page learns to load by name later would be missing on the server only.
for (const file of ['index.html', ...Object.values(names)]) {
  const text = fs.readFileSync(path.join(out, file), 'utf8');
  const left = readable.find((name) => text.includes(name));
  if (left) throw new Error(`${file} still asks for ${left}`);
}
console.log('built ' + Object.values(names).join(', '));
