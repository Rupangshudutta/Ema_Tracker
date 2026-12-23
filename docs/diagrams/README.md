# Diagrams

The prediction system's diagrams, shown in the main [README](../../README.md#the-diagrams).

| File | What |
| --- | --- |
| `diagram-*.mmd` | Mermaid source of each diagram; the README shows the same code under each picture |
| `diagram-*.svg` | Sharp picture (plain SVG text, no HTML inside, so it opens in any viewer) |
| `diagram-*.png` | Picture at twice the size, shown in the README |
| `ema-tracker-diagrams.pdf` | All diagrams with short notes and the function table, one PDF |
| `mermaid.config.json` | Drawing settings (labels wrap at spaces, never inside a name) |
| `sources.sha256` | Fingerprint of each `.mmd` when it was last drawn; `test/diagrams.test.ts` fails if a diagram changed and was not drawn again |

After changing a diagram, change it in both its `.mmd` file and the README, then draw again (needs internet once; it
uses `npx` and adds nothing to `package.json`):

```sh
node scripts/render-diagrams.ts            # add --no-sandbox when running as root (for example in a container)
```

The PDF is printed from the diagram page and is not redrawn by the script.
