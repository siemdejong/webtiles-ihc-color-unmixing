# Two-Stain Color Unmixing

A client-side WebTiles plugin for estimating two stain vectors and viewing each unmixed channel independently.
It follows the HSD-space clustering approach described by Geijs et al. in
[Automatic color unmixing of IHC stained whole slide images](https://geertlitjens.nl/publication/geij-18/geij-18.pdf).

## Use

1. Load the plugin in WebTiles developer mode (see [AGENTS.md](AGENTS.md)).
2. Open a slide with two distinguishable stains.
3. Run **Estimate stain vectors**. The plugin samples the slide's coarsest pyramid level, estimates both stain
   directions, then offers **Original**, **Stain A**, and **Stain B** to choose the displayed image.
4. Run **Select stain view** at any time to choose among those three images again.

The method assumes two stains are present and distinguishable in the sampled regions. A and B are neutral labels
assigned consistently from their HSD chromaticities; they do not identify a particular stain chemistry. If the sample
does not contain two distinguishable colors, the plugin reports that and leaves the current view unchanged.

## Performance and privacy

Estimation reads at most sixteen distributed 128 × 128 patches from the coarsest available pyramid level (at most
262,144 pixels total); reads are sequential and respect the slide backend's per-read limit. HSD chromaticity
clustering runs in a worker. Applying the unmixing processes only the viewer's tiles, in the host-managed worker pool,
and does not decode or retain the full-resolution slide. No pixels leave the browser.

## Development

Use Node 26 and follow [AGENTS.md](AGENTS.md). After installing dependencies, run:

```bash
npm run check
```

This runs linting, typechecking, tests, the production build, and the bundle contract.
