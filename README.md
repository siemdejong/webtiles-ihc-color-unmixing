# IHC Color Unmixing

A client-side WebTiles plugin for estimating two or three stain vectors and viewing any combination of unmixed stains.
It follows the HSD-space clustering approach described by Geijs et al. [1].

## Use

1. Download `webtiles-ihc-color-unmixing.zip` from the [latest GitHub Release](https://github.com/siemdejong/webtiles-ihc-color-unmixing/releases/latest), extract it, and load the extracted folder in WebTiles developer mode (see [AGENTS.md](AGENTS.md)).
2. Open a slide with two or three distinguishable stains.
3. Use **FOV estimate** to estimate from the current field of view without foreground segmentation, or **Auto
   estimate** to automatically segment tissue across the slide before estimating. The **2 / 3** toggle selects how
   many stain vectors to estimate; changing it resets the current unmixing view. Estimate again after changing the
   stain count. The circular **A**, **B** and, in three-stain mode, **C** controls only select among already estimated
   vectors; they do not start an estimate. In two-stain mode, A and B are mutually exclusive; the **Original** button
   restores the unmodified slide. In three-stain mode, selecting all three stains shows the original slide.
   **Select stain view** provides the available stain combinations as a list.

The method assumes the selected number of stains is present and distinguishable in the sampled regions. A, B and C
are neutral labels assigned consistently from their HSD chromaticities; they do not identify a particular stain
chemistry. If the sample does not contain enough distinguishable colors, the plugin reports that and leaves the
current view unchanged. FOV estimation samples patches from the visible image polygon and skips tissue foreground
segmentation. Auto estimation samples distributed patches across the slide and applies tissue foreground
segmentation.

## Principles

Stain absorption is modeled in optical-density (OD) space, where the Beer–Lambert transform,
`-ln((intensity + 1) / 256)`, makes the contributions of mixed stains approximately additive. The estimator maps
tissue-pixel OD values to HSD chromaticities and clusters them to estimate two or three stain directions, following
Geijs et al. [1]. For each tile, it estimates each stain's contribution along those directions, retains the selected
stains, and converts their combined OD back to RGB.

For Auto estimation, edge detection and morphological cleanup identify tissue foreground, following the approach
described by Skrede et al. [2]. Distributed patches are sampled across the slide; unmixing still processes all viewer
tiles.

## Performance and privacy

Estimation reads at most sixteen 128 × 128 patches from the current view or across the slide, respecting the slide
backend's per-read limit. FOV mode skips foreground segmentation; Auto mode segments tissue and retries at finer
pyramid levels when a sample is insufficient. Two- or three-vector HSD estimation and tile unmixing run in workers.
The plugin does not decode or retain the full-resolution slide. No pixels leave the browser. Estimated vectors are
saved per slide with the estimation mode and, for FOV estimates, the view signature; slide pixel data itself is not
stored.

## References

1. Daan J. Geijs et al., “[Automatic color unmixing of IHC stained whole slide images](https://geertlitjens.nl/publication/geij-18/geij-18.pdf),” in *Medical Imaging 2018: Digital Pathology*, vol. 10581, p. 105810L, 2018.
2. Ole-Johan Skrede et al., “[Generalisation of automatic tumour segmentation in histopathological whole-slide images across multiple cancer types](https://www.nature.com/articles/s41698-026-01311-6),” *npj Precision Oncology*, 2026.

## Development

Use Node 26 and follow [AGENTS.md](AGENTS.md). After installing dependencies, run:

```bash
npm run check
```

This runs linting, typechecking, tests, the production build, and the bundle contract.
