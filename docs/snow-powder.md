# Winter tire powder

The old particles calculated a noisy cloud thickness but drew each cloud on a single camera-facing plane. A door or snowbank could hide an entire column of powder the moment it crossed that plane. Several overlapping particles left particularly clear bands across the wagon doors, even in WebGL2 Standard.

The renderer now traces each viewing ray through a three-dimensional billow. The near plane and the scene depth at that pixel bound the visible segment. A separate pass adds the optical depths of overlapping billows and composites their color over the finished scene. The powder contributes to neither the shadow map nor the depth, motion, normal, reflection or weather masks used by Cinematic.

## Full-scene check

The paired captures use the Wayfarer, winter daylight, seed 17, station 35 m, and an 8.5 m offset onto the snowy shoulder. A fixed 22 m/s drive produced 131 live billows on both revisions. The cameras, wheel contacts and particle seeds match within each pair. The left column shows base revision `8a3a149`.

![Matched captures of the tire powder crossing the doors, wheels and ground](snow-powder-comparison.webp)

WebGPU Cinematic and WebGL2 Standard both showed continuous powder through side, rear-oblique, grazing, chase and close rear-wake views. Hiding the powder and then hiding the snow surface separately identified the straight foreground verge and the stamped grooves as ground geometry. A further 35 frames using the normal driving loop took both backends to station 47.06 m with 126 live billows.

The checks cover one desktop, vehicle and daylight setting. The rendering approximates powder lighting with the time-of-day air tint. It adds a density pass when powder is visible, and its frame-time cost has not been benchmarked.
