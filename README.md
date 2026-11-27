# Two-Stain Color Unmixing

A client-side WebTiles plugin for estimating two stain vectors and viewing each unmixed channel independently.
It follows the HSD-space clustering approach described by Geijs et al. in
[Automatic color unmixing of IHC stained whole slide images](https://geertlitjens.nl/publication/geij-18/geij-18.pdf).

## Use

1. Load the plugin in WebTiles developer mode (see [AGENTS.md](AGENTS.md)).
2. Open a slide with two distinguishable stains.
3. Click **Estimate stain vectors** in the pane toolbar (or run the command). The plugin builds a slide-wide
   foreground mask at the coarsest pyramid level
   using Canny edges and morphological filtering, keeps its largest connected component, then selects distributed
   sampling patches only from that region. It estimates both stain directions from masked pixels and offers
   **Original**, **Stain A**, and **Stain B** to choose the displayed image.
4. Use the pane-toolbar **Show original**, **Show Stain A**, and **Show Stain B** buttons to switch views directly.
   You can also run **Select stain view** to choose from a list. Estimate the vectors before selecting either stain
   channel.

The method assumes two stains are present and distinguishable in the sampled regions. A and B are neutral labels
assigned consistently from their HSD chromaticities; they do not identify a particular stain chemistry. If the sample
does not contain two distinguishable colors, the plugin reports that and leaves the current view unchanged.

## Performance and privacy

Foreground extraction reads the entire coarsest pyramid level in bounded regions, respecting the slide backend's
per-read limit. Patch-based stain estimation then reads at most sixteen 128 × 128 foreground patches (at most
262,144 pixels total). Foreground extraction follows the Canny and morphology steps in
[background_filter.py](https://github.com/icgi/automatic-tumour-segmentation-in-WSIs/blob/b639df931cea85bbcccbef3924af4a492bb5c0d3/common/background_filter.py#L80).
Both foreground extraction and HSD chromaticity clustering run in a worker. The foreground mask is only used to
estimate stain vectors: applying the unmixing processes all viewer tiles, so the complete slide remains visible.
The plugin does not decode or retain the full-resolution slide. No pixels leave the browser.

## Development

Use Node 26 and follow [AGENTS.md](AGENTS.md). After installing dependencies, run:

```bash
npm run check
```

This runs linting, typechecking, tests, the production build, and the bundle contract.
