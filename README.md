# IHC Color Unmixing

A client-side WebTiles plugin for estimating two or three stain vectors and viewing any combination of unmixed stains.
It follows the HSD-space clustering approach described by Geijs et al. [1].

## Use

1. Load the plugin in WebTiles developer mode (see [AGENTS.md](AGENTS.md)).
2. Open a slide with two or three distinguishable stains.
3. Use the **2 / 3** toolbar toggle to switch the stain model; it estimates and saves vectors for that count. Toggle
   the circular **A**, **B** and, in three-stain mode, **C** controls to choose what to display. In two-stain mode,
   A and B are mutually exclusive; the original slide shows both stains together. In three-stain mode, selecting all
   three stains shows the original slide; the **Original** button always restores the unmodified slide.
4. **Estimate stain vectors** lets you choose the stain count and then opens a view chooser. **Select stain view**
   provides the same combinations as a list.

The method assumes the selected number of stains is present and distinguishable in the sampled regions. A, B and C
are neutral labels assigned consistently from their HSD chromaticities; they do not identify a particular stain
chemistry. If the sample does not contain enough distinguishable colors, the plugin reports that and leaves the
current view unchanged.

## Principles

Stain absorption is modeled in optical-density (OD) space, where the Beer–Lambert transform,
`-ln((intensity + 1) / 256)`, makes the contributions of mixed stains approximately additive. The estimator maps
tissue-pixel OD values to HSD chromaticities and clusters them to estimate two or three stain directions, following
Geijs et al. [1]. For each tile, it estimates each stain's contribution along those directions, retains the selected
stains, and converts their combined OD back to RGB.

For estimation, edge detection and morphological cleanup identify tissue foreground, following the approach described
by Skrede et al. [2]. This mask selects pixels for estimating stain vectors; unmixing still processes all viewer tiles.

## Performance and privacy

Foreground extraction reads the entire coarsest pyramid level in bounded regions, respecting the slide backend's
per-read limit. If no foreground is found and slide pixel-size metadata is available, segmentation is retried at
progressively finer levels through the available level nearest 5 µm/px, inclusive. Patch-based stain estimation then
reads at most sixteen 128 × 128 foreground patches (at most
262,144 pixels total). Two- or three-vector HSD estimation and tile unmixing run in workers.
The plugin does not decode or retain the full-resolution slide. No pixels leave the browser. Estimated stain vectors
are saved in per-slide plugin storage; slide pixel data itself is not stored.

## References

1. Daan J. Geijs et al., “[Automatic color unmixing of IHC stained whole slide images](https://geertlitjens.nl/publication/geij-18/geij-18.pdf),” in *Medical Imaging 2018: Digital Pathology*, vol. 10581, p. 105810L, 2018.
2. Ole-Johan Skrede et al., “[Generalisation of automatic tumour segmentation in histopathological whole-slide images across multiple cancer types](https://www.nature.com/articles/s41698-026-01311-6),” *npj Precision Oncology*, 2026.

## Development

Use Node 26 and follow [AGENTS.md](AGENTS.md). After installing dependencies, run:

```bash
npm run check
```

This runs linting, typechecking, tests, the production build, and the bundle contract.
