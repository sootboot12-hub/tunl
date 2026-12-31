# tunl.ac — AI Agent Guide: Build, Push to GitHub Pages & Open a PR on `sootboot12-hub/tunl`

You have been asked to **build an HTML5/WebGL browser game, deploy it to GitHub Pages, and automatically open a Pull Request on `sootboot12-hub/tunl`** so it runs directly inside **`https://tunl.ac`** with 1-tap launch and zero splash screens.

---

## Step 1 — Build an Embed-Ready Static Web Game

Place the game in a folder (e.g. `./<slug>/`) with:
- **`index.html`** at the root (plus an empty `.nojekyll` file).
- **Relative paths only** (`./game.js`, `./style.css`, `./assets/...` — never `/game.js`, so project sites at `https://<user>.github.io/<repo>/` work cleanly).
- **Instant full-viewport start:** Fill `100vw × 100dvh`, `margin: 0; overflow: hidden; touch-action: none;`. Launch directly into gameplay or a 1-tap title canvas with desktop + mobile touch controls. Resume `AudioContext` on first pointer/key event.
- **No frame-busting:** Never write to `top.location` or `parent.location` (tunl.ac sandboxes third-party GitHub Pages iframes without `allow-top-navigation`).
- **Optional artwork in repo root:** `icon.png` / `icon.webp` (square) and `screen.webp` / `screen.png` (16:9 screenshot) — auto-detected by `publish-game.mjs`.

---

## Step 2 — Push to GitHub Pages & Automatically Open the PR on `sootboot12-hub/tunl`

Download the zero-dependency publisher script (`Node.js 18+`, requires authenticated `git` + `gh` CLI):

```bash
mkdir -p .tunl && curl -fsSL https://tunl.ac/publish-game.mjs -o .tunl/publish-game.mjs
```

Run one command to deploy to GitHub Pages, wait for HTTPS `200`, fork `sootboot12-hub/tunl`, update `public/play/catalog.json`, run `npm run build:play`, and open the PR automatically:

```bash
node .tunl/publish-game.mjs all \
  --dir ./<game-dir> \
  --repo <slug> \
  --title "<Game Title>" \
  --category "Shooter" \
  --description "<Short 1-2 sentence description>" \
  --tags "3d,arcade,github-pages"
```

- Valid `--category` values: `Arena & PvP`, `Parkour & Rage`, `Racing & Drift`, `Sandbox & World`, `Shooter`, `Puzzle`, `Co-op & Party`, `Showcase & 3D`.
- Add `--multiplayer` if the game supports multiplayer.
- Add `--dry-run` to preview the repo, URLs, and catalog JSON without pushing or opening a PR.
- If the game is **already live** on `https://<user>.github.io/<repo>/`, run only the PR step:
  ```bash
  node .tunl/publish-game.mjs pr \
    --url "https://<user>.github.io/<repo>/" \
    --title "<Game Title>" \
    --category "Showcase & 3D" \
    --description "<Short description>"
  ```

---

## Step 3 — PR Rules (Checked Automatically by GitHub Actions on `sootboot12-hub/tunl`)

Every PR to `sootboot12-hub/tunl` is checked automatically by CI:
1. Only `public/play/catalog.json`, `public/play/<slug>/index.html`, `public/index.html`, and `public/sitemap.xml` are modified.
2. `provider` is `"GitHub Pages"` and `url` is a valid `https://<user>.github.io/...` URL returning HTTP `200` without blocking iframe headers (`X-Frame-Options` / `frame-ancestors`).
3. `npm run build:play` produces **zero diff** (all generated files match `public/play/catalog.json` exactly).

---

## Step 4 — Reply to the User With All 3 Links

1. **Play immediately on tunl.ac (works right now, even before PR merge):**
   `https://tunl.ac/play/gh/?url=https://<user>.github.io/<repo>/`
2. **GitHub Pages URL:** `https://<user>.github.io/<repo>/`
3. **Pull Request on `sootboot12-hub/tunl`:** `https://github.com/sootboot12-hub/tunl/pull/<N>`

Full skill file: `https://tunl.ac/skills/tunl-publish-game/SKILL.md`
