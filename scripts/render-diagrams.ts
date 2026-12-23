// Renders every Mermaid diagram in docs/diagrams (*.mmd) to a sharp SVG and a PNG (twice the size), the pictures the
// README shows. Pictures always open, also in GitHub's phone app, where a live Mermaid block can fail with "Unable to
// render rich display". It also writes docs/diagrams/sources.sha256 so `npm test` notices a diagram that was edited
// but not drawn again. Needs internet once (npx downloads mermaid-cli and its Chrome); nothing is added to package.json.
// Run (Node 24, repo root):  node scripts/render-diagrams.ts            (add --no-sandbox when running as root)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = 'docs/diagrams';
const CLI = '@mermaid-js/mermaid-cli@12.2.0';
const files = readdirSync(DIR).filter(f => f.endsWith('.mmd')).sort();
const args = ['-y', CLI, '-q', '-c', join(DIR, 'mermaid.config.json'), '-b', 'white'];
let puppeteer = '';
if (process.argv.includes('--no-sandbox')) {
  puppeteer = join(tmpdir(), `mmdc-puppeteer-${process.pid}.json`);
  writeFileSync(puppeteer, JSON.stringify({ args: ['--no-sandbox', '--disable-setuid-sandbox'] }));
  args.push('-p', puppeteer);
}
try {
  for (const file of files) {
    const base = join(DIR, file.slice(0, -'.mmd'.length));
    execFileSync('npx', [...args, '-i', join(DIR, file), '-o', `${base}.svg`], { stdio: 'inherit' });
    execFileSync('npx', [...args, '-s', '2', '-i', join(DIR, file), '-o', `${base}.png`], { stdio: 'inherit' });
    console.log(`drawn ${file}`);
  }
} finally {
  if (puppeteer) rmSync(puppeteer, { force: true });
}
writeFileSync(join(DIR, 'sources.sha256'), files.map(f => `${sha256(readFileSync(join(DIR, f)))}  ${f}\n`).join(''));
console.log(`${files.length} diagrams drawn, ${DIR}/sources.sha256 updated`);

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
