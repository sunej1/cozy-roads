# Winter tire powder

The old particles calculated a noisy cloud thickness but drew each cloud on a single camera-facing plane. A door or snowbank could hide an entire column of powder the moment it crossed that plane. Several overlapping particles left particularly clear bands across the wagon doors, even in WebGL2 Standard.

The renderer now traces each viewing ray through a three-dimensional billow. The near plane and the scene depth at that pixel bound the visible segment. A separate pass adds the optical depths of overlapping billows and composites their color over the finished scene. The powder contributes to neither the shadow map nor the depth, motion, normal, reflection or weather masks used by Cinematic.

## Full-scene check

The paired captures use the Wayfarer, winter daylight, seed 17, station 35 m, and an 8.5 m offset onto the snowy shoulder. A fixed 22 m/s drive produced 131 live billows on both revisions. The cameras, wheel contacts and particle seeds match within each pair. The left column shows base revision `8a3a149`.

![Matched captures of the tire powder crossing the doors, wheels and ground](snow-powder-comparison.webp)

WebGPU Cinematic and WebGL2 Standard both showed continuous powder through side, rear-oblique, grazing, chase and close rear-wake views. Hiding the powder and then hiding the snow surface separately identified the straight foreground verge and the stamped grooves as ground geometry. A further 35 frames using the normal driving loop took both backends to station 47.06 m with 126 live billows.

These daylight checks cover one desktop and vehicle. Powder lighting still uses the time-of-day air tint.

## Snow spray while driving

The density shader samples six positions along each visible segment. Each position uses two frequencies of MaterialX Perlin noise. A gradient at a lattice corner `c` contributes `dot(g, p) - dot(g, c)`. Storing the three gradient components and the constant term together lets the GPU interpolate the eight corners in one lookup per frequency. The texture stores only the diagonal band reached by the plume seeds and ages. It uses about 1.48 MiB. Changing the seed range, particle lifetime or spatial frequencies requires checking those bounds.

The winter Cinematic pipeline draws an empty density pass on first use to prepare blending. The shader checks at `/test/trace-lighting.html` compare both frequencies with MaterialX and verify that two overlapping plumes build up more density than one and that the next empty frame clears.

### Winter hillside benchmark

On an Apple M2, the Wayfarer drove at dawn from station 1250 m on seed 83472. Each drive crossed the shoulder, reached about 13 m from the road center and returned to pavement. WebGPU Cinematic with Combined lighting used 2205 × 1434 output, 1456 × 947 scene shading and a 140 × 91 ray grid. Fog, rain, frame generation and video capture were off during timing.

| Off-road segment | Median powder pass before → after | Mean rendered FPS before → after |
| --- | ---: | ---: |
| Left | 5.66 → 1.15 ms | 24.6 → 27.6 |
| Right | 3.34 → 0.75 ms | 28.2 → 30.8 |

These are individual GPU timing runs of the original shader from `f0ba89c` and the trilinear version. Terrain and camera motion differ between sides. Both runs still had individual frames longer than 33.3 ms. For appearance, compare the spray and tracks with the full-lighting build `f60c31c` using the [driving checks](lighting-checks.md).
