# IHC Color Unmixing

A client-side WebTiles plugin for estimating two or three stain vectors and viewing any combination of unmixed stains.
It follows the HSD-space clustering approach described by Geijs et al. in
[Automatic color unmixing of IHC stained whole slide images](https://geertlitjens.nl/publication/geij-18/geij-18.pdf).

## Use

1. Load the plugin in WebTiles developer mode (see [AGENTS.md](AGENTS.md)).
2. Open a slide with two or three distinguishable stains.
3. Use the **2 / 3** toolbar toggle to switch the stain model; it estimates and saves vectors for that count. Toggle
   the circular **A**, **B** and, in three-stain mode, **C** controls to choose what to display. In two-stain mode,
   A and B are mutually exclusive; the original slide shows both stains together. In three-stain mode, any combination
   can be selected. In three-stain mode, **All** and **Original** share a button that switches between all three
   unmixed stains and the unmodified slide; in two-stain mode, that button shows the original slide.
4. **Estimate stain vectors** lets you choose the stain count and then opens a view chooser. **Select stain view**
   provides the same combinations as a list.

The method assumes the selected number of stains is present and distinguishable in the sampled regions. A, B and C
are neutral labels assigned consistently from their HSD chromaticities; they do not identify a particular stain
chemistry. If the sample does not contain enough distinguishable colors, the plugin reports that and leaves the
current view unchanged.

## Performance and privacy

Foreground extraction reads the entire coarsest pyramid level in bounded regions, respecting the slide backend's
per-read limit. Patch-based stain estimation then reads at most sixteen 128 × 128 foreground patches (at most
262,144 pixels total). Two- or three-vector HSD estimation and tile unmixing run in workers. Foreground extraction
follows the Canny and morphology steps in
[background_filter.py](https://github.com/icgi/automatic-tumour-segmentation-in-WSIs/blob/b639df931cea85bbcccbef3924af4a492bb5c0d3/common/background_filter.py#L80).
The foreground mask is only used to estimate stain vectors: applying the unmixing processes all viewer tiles, so the
complete slide remains visible.
The plugin does not decode or retain the full-resolution slide. No pixels leave the browser. Estimated stain vectors
are saved in per-slide plugin storage; slide pixel data itself is not stored.

## Development

Use Node 26 and follow [AGENTS.md](AGENTS.md). After installing dependencies, run:

```bash
npm run check
```

This runs linting, typechecking, tests, the production build, and the bundle contract.
