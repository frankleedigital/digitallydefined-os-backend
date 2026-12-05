# DigitallyDefined Studio

One local app, two clear jobs:

1. **Brand up an existing tool** — pick any tool from your shelf, bring it to the
   DigitallyDefined standard (canonical header, `#FFFCF9` background, flat soft
   brutalism: no rounded corners, no shadows, no gradients). Your tool's actual
   logic is preserved — only the styling/brand layer changes.
2. **Build a new one** — type an idea in plain English, get a complete branded
   interactive tool.

## Run it

```bash
cd C:/Users/frank/Documents/DigitallyDefinedClean
node dd-studio/server.mjs
```

Then open **http://localhost:4173**

No install needed — no dependencies, no API keys. Node is all you need.

## What's behind each tab

| Tab | Engine | What it does |
|-----|--------|--------------|
| Brand up | `digital-products/design-system/migrate_digitallydefined.py` | In-place brand migration that preserves interactivity (inputs, scripts) and makes automatic `.bak` backups |
| Build | `tools/tool-factory/aiToolFactory.js` | Template-based generation: requirements → code → brand engine → template → validator → exporter |

## Where files go

- Branded tools: download from the UI (nothing is overwritten in your shelf).
- Built tools: `digital-products/shelf/html-tools/generated/`

## Note

The older `tools/tool-factory/ui/index.html` (Factory Studio) is a **simulation** —
it fakes the pipeline steps and doesn't build anything. This Studio replaces it.

## What was removed (and why)

The confusion was real. Two things were **deleted**, not archived, because they
caused more harm than good:

- ~~`tools/tool-factory/ui/index.html` (Factory Studio)~~
  **A simulation.** It faked the pipeline with a timer and built nothing. **Deleted.**
- ~~`tools/tool-transformer/`~~
  **It stripped interactivity.** Tested: a working calculator lost 5 inputs and both
  scripts when "branded." **Deleted** (it also dragged ~7MB of node_modules).

**Do not use either for branding live tools.** If you ever need a one-off transform
of a static page, ask me and I'll do it safely — not through the old transformer.

The real engines that power Studio are untouched and verified working:
- `digital-products/design-system/migrate_digitallydefined.py` (brand-up, logic-preserving)
- `tools/tool-factory/aiToolFactory.js` (build-new, template-based, no key needed)
