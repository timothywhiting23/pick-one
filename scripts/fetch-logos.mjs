#!/usr/bin/env node
/**
 * Download an optimised logo for every item into public/logos/, then write
 * public/logos/manifest.json so the server knows each item's file extension.
 *
 *   node scripts/fetch-logos.mjs            # fetch what is missing
 *   node scripts/fetch-logos.mjs --force    # re-fetch everything
 *
 * Sources, in order:
 *   1. the school's official NCAA logo (SVG) when the item defines `ncaa`
 *   2. the brand's own favicon from its domain (PNG)
 * Items that fail both simply render as a coloured monogram in the app — the UI
 * never shows a broken image.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORIES } from '../config/categories.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'public', 'logos');
const FORCE = process.argv.includes('--force');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

async function fetchBin(url) {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'image/*,*/*' }, redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 200) throw new Error(`too small (${buf.length}b, ${type})`);
  return { buf, type };
}

async function tryNcaa(slug) {
  const { buf, type } = await fetchBin(`https://www.ncaa.com/sites/default/files/images/logos/schools/bgl/${slug}.svg`);
  const text = buf.toString('utf8', 0, 400);
  if (!/svg/i.test(type) && !text.includes('<svg')) throw new Error('not an svg');
  return { buf, ext: 'svg' };
}

async function tryFavicon(domain) {
  const { buf, type } = await fetchBin(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`);
  if (!/image\//.test(type)) throw new Error(`not an image (${type})`);
  const ext = type.includes('svg') ? 'svg' : type.includes('jpeg') ? 'jpg' : 'png';
  return { buf, ext };
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const manifest = {};
  const failures = [];
  let fetched = 0;

  for (const category of CATEGORIES) {
    for (const item of category.items) {
      const candidates = [];
      if (item.ncaa) candidates.push(['ncaa', () => tryNcaa(item.ncaa)]);
      if (item.domain) candidates.push(['favicon', () => tryFavicon(item.domain)]);

      let saved = null;
      for (const [ext, existing] of [['svg', 'svg'], ['png', 'png'], ['jpg', 'jpg']]) {
        const file = join(OUT, `${item.id}.${ext}`);
        if (!FORCE && existsSync(file)) {
          saved = ext;
          break;
        }
      }
      if (saved) {
        manifest[item.id] = saved;
        continue;
      }

      let done = false;
      for (const [label, fn] of candidates) {
        try {
          const { buf, ext } = await fn();
          await writeFile(join(OUT, `${item.id}.${ext}`), buf);
          manifest[item.id] = ext;
          fetched += 1;
          done = true;
          process.stdout.write(`  ✓ ${category.id}/${item.id} (${label}, ${buf.length}b)\n`);
          break;
        } catch (err) {
          process.stdout.write(`  · ${category.id}/${item.id} ${label} failed: ${err.message}\n`);
        }
      }
      if (!done) failures.push(`${category.id}/${item.id}`);
    }
  }

  await writeFile(join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const files = await readdir(OUT);
  console.log(`\n${Object.keys(manifest).length} logos available, ${fetched} downloaded this run, ${files.length} files in public/logos`);
  if (failures.length) console.log(`No logo (monogram fallback): ${failures.join(', ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
