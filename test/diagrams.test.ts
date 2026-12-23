// The README's diagrams: each one is a picture (always opens, also in GitHub's phone app) plus its Mermaid code. The code
// lives once in docs/diagrams/*.mmd; these tests keep the README copy, the source file and the drawn pictures in step.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const DIR = 'docs/diagrams';
const readme = readFileSync('README.md', 'utf8');
const sources = readdirSync(DIR).filter(f => f.endsWith('.mmd')).sort();

describe('README diagrams', () => {
  it('every Mermaid block in the README is one diagram file, word for word', () => {
    const blocks = [...readme.matchAll(/<a href="docs\/diagrams\/([\w-]+\.mmd)">[^\n]*\n\n```mermaid\n([\s\S]*?)```/g)];
    const allBlocks = readme.match(/```mermaid\n/g) ?? [];
    assert.equal(blocks.length, allBlocks.length, 'a Mermaid block in the README has no source file link before it');
    assert.deepEqual(blocks.map(b => b[1]).sort(), sources, 'each diagram file appears once in the README');
    for (const [, file, code] of blocks) assert.equal(code, readFileSync(`${DIR}/${file}`, 'utf8'), `${file} differs from the README copy`);
  });

  it('every diagram has its SVG and PNG, and the README shows the PNG and links the SVG', () => {
    for (const file of sources) {
      const base = `${DIR}/${file.slice(0, -'.mmd'.length)}`;
      assert.ok(existsSync(`${base}.svg`) && existsSync(`${base}.png`), `${file} is not drawn: run node scripts/render-diagrams.ts`);
      assert.ok(readme.includes(`](${base}.png)](${base}.svg)`), `README does not show ${base}.png`);
    }
  });

  it('the pictures were drawn from the current diagram files', () => {
    const manifest = readFileSync(`${DIR}/sources.sha256`, 'utf8').trim().split('\n');
    const now = sources.map(f => `${createHash('sha256').update(readFileSync(`${DIR}/${f}`)).digest('hex')}  ${f}`);
    assert.deepEqual(manifest, now, 'a diagram changed since it was drawn: run node scripts/render-diagrams.ts');
  });
});
