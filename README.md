# Cozy Roads

A Three.js driving game. **The Open Road** keeps generating a road through lake basins, pine forests, river valleys, alpine mountains, and coastal fjords as you drive. [Play Cozy Roads](https://sunej1.github.io/cozy-roads/)

## Run locally

Use Node.js 20.19 or later in the 20.x line, or Node.js 22.12 or later. The game opens in Cinematic on WebGPU and Standard on the automatic WebGL 2 fallback. Add `?renderer=webgl` to force the fallback for testing.

```sh
npm ci
npm run dev
```

Open the local URL printed by Vite. Use **W** to accelerate, **A/D** to steer, and **S** to brake. Hold **S** from a stop to reverse. The arrow keys and touch controls do the same. Hold **Space** for the handbrake. It slows the car in either direction. At a stop, tap Space to park on a grade. Press Space again or drive away to release it.

Starting or resuming with the mouse requests cursor capture. Move the mouse to orbit the car continuously, or swipe on a touchscreen. **Esc** pauses and releases the cursor for the menus. If capture is unavailable, mouse movement still turns the camera inside the scene. Click the scenery to retry. The view stays where you leave it while parked. While driving, including in reverse or on auto-drive, it eases forward after three seconds without look input. Manual steering works on and off the road. Gravity changes your speed on slopes. The suspension absorbs small crests. A fast drop can still lift all four tires, and steering takes effect again at contact. Choosing **Auto-drive** from a pause brings the car back to the road at its current point along the route.

Choose **Freecam** to park the car and explore. Fly with **WASD**, rise with **Space**, descend with **Ctrl**, and hold **Shift** to fly three times faster. **E/Q** also move up/down. Move the mouse or use the arrow keys to look around. Touchscreens have flight and height buttons and swipe to look. **Esc** pauses flight. Choose **Return to car** to continue driving from the same spot.

## Explore a world

The default seed is `83472`. Choose **New world** from the start or pause screen to generate another seed. Share or reload the resulting URL to reproduce its road and scenery. You can also enter a seed directly, for example `?seed=275`. Ordinary visits and **Restart** pick a random road position. Resume keeps your position, and the trip meter starts at zero for each new drive. Add `start` in metres to replay a particular departure, such as `?seed=83472&start=6050` for a fjord.

For the mixed deciduous woods, open `?seed=83472&start=465&season=autumn` and choose **Start drive**. At the starting bend, look left for a red maple and right for a copper oak beside a gold aspen. Watch the road ahead for a few seconds to see gusts lift the roadside litter and shake leaves from the crowns. Choose **Auto-drive** to travel through the stand.

Lupine, arnica, and pearly everlasting form patches wherever meadow grass grows in spring and summer, including grassy woodland openings, higher slopes, and verges. Beyond the individual blades and tufts, the renderer blends baked views of small grass patches out to 145 m on Standard and Cinematic or 90 m on Low.

Gravel pullouts overlook lakes and fjords. On the default seed, start at 90 m to approach a lakeside bench or at 4,920 m to follow a river. Auto-drive keeps to the right-hand lane. Double centerlines mark sharp bends and blind crests.

Landscape types blend along a continuous height field. Rivers descend from springs into lake basins. Alternating groups of landscapes include inland lakes and steep-sided fjords that run alongside the road. In long gaps between basins, the road leaves the valley, climbs a mountainside, crosses the drainage divide through a saddle and descends along a different tributary. Foam drifts through river bends and separates around exposed boulders. [Approach a mountain pass](https://sunej1.github.io/cozy-roads/?seed=83472&start=2280) · [Drive the fjord shore](https://sunej1.github.io/cozy-roads/?seed=83472&start=6050)

A Web Worker samples upcoming terrain in 128 m rows. Terrain streams in the direction you turn and extends sideways in bands as you move away from the road. The renderer releases meshes outside the active window. Farther ridges use streamed, elevation-derived geometry with detail selected by projected height error. Standard and Cinematic stream mountain pages out to 13.6 km and Low to 7.6 km. The outer ridgelines use coarser interiors and keep the detailed edges where neighbouring pages meet. Snow collects in sheltered bowls and gullies. [Terrain rendering research and implementation](docs/terrain-rendering.md)

The **Look** selector on the start and pause screens switches between **Cozy** (peach horizons, sage grass and softer rock detail) and **Classic**. It remembers your choice on this browser.

Use **Season**, **Time**, **Fog**, and **Rain** on the start or pause screen. Fog settles along the ground and catches the headlights. Rain darkens the asphalt and leaves glossy patches along the shoulders. Each weather option can be enabled independently and is included in the share URL. Dawn and dusk cast long shadows from opposite sides of the landscape. Headlights come on at dusk and at night. Winter roads are plowed, with frost at the asphalt edges and deeper snow beyond the shoulders. Off-road tires cut tracks, push snow into ridges, and throw plumes of powder. Returning to a recently driven area reveals the tracks again. Changing season away from winter, restarting, or reloading clears the snow history. Season and time are included in the share URL. [Winter at dawn](https://sunej1.github.io/cozy-roads/?seed=83472&start=2280&season=winter&time=dawn)

## Vehicles

Select a vehicle on the start or pause screen. The **Wayfarer** family wagon feels predictable on gravel. **Redline 92** is a retro coupe with quick turn-in. **Vela** pulls hardest on pavement but loses more traction on rough ground. The **Ridgeline 4×4** keeps climbing on steeper slopes and can cross deeper shallows. The **Porsche 911 Turbo (930)** has a low whale tail, flared arches and a short wheelbase. The **Porsche 911 GT3 RS** has an above-roof, twin-element rear wing, quicker steering and lower clearance. Entering water deeper than the vehicle can ford returns it to the nearby road and preserves the trip distance.

## Measure a drive

1. Open **Performance** and choose a quality preset.
2. Click **Run benchmark**. After the renderer warms up, the game drives the current seed's opening 600 m at 72 km/h for 30 seconds.
3. Click **Save JSON** to keep the frame samples, world seed, vehicle, season, time of day, preset, backend, output resolution, and range of internal render scales. Use the same seed, vehicle, viewport, and device pixel ratio to compare presets.

Use **Performance → Lighting** to compare local secondary lighting on the same drive. **L** cycles **Software rays**, **Voxel cones**, and **Combined** while driving or flying. **Current** restores the usual renderer. The selection is included in the URL (`?lighting=software`, `voxel`, or `hybrid`) and benchmark JSON.

For the highest sampling quality, select **Cinematic** and **Combined** on WebGPU. Try sunset at `/?seed=83472&start=465&season=autumn&time=dusk&lighting=hybrid`, sunlit woods at `/?seed=777&start=465&season=autumn&lighting=hybrid` and wet pavement at `/?seed=83472&start=3426&time=night&rain=on&lighting=hybrid`. Brake on a wet stretch to see the reflected tail lamps respond. Large windows can take seconds per frame. Standard and Low trace at half resolution. WebGL 2 needs floating-point render targets.

| Traced preset | Diffuse samples | Sun samples | Glossy samples | Resolve |
| --- | ---: | ---: | ---: | --- |
| Cinematic | 12 | 5 | 6 | Full internal resolution with motion history |
| Standard and Low | 4 | 1 | 2 | Half resolution with depth-aware reconstruction |

**Software rays** intersect triangles. **Voxel cones** sample a filtered grid. **Combined** traces the first five metres of a diffuse path against triangles, then gathers broader light from voxels on a miss. It uses triangles for the sun and glossy reflections. All three share mesh-based headlight visibility, detailed canopy shadows on Standard and Cinematic, and a 128 m local lighting volume that follows the camera. Low uses simplified tree shadows. The traced canopy map is 4096 square on WebGPU and 2048 square on WebGL 2. Inspired by [percentage-closer soft shadows](https://download.nvidia.com/developer/presentations/2005/SIGGRAPH/PCSS.pdf), the filter uses paired points across the sun. Depth comparisons separate six blocker ranges so near and far branches can cast different penumbrae on the same panel. Thin vegetation receives extra samples on the reverse hemisphere. Opaque paint with a [glTF clearcoat](https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_materials_clearcoat/README.md) receives a second glossy integral using the finish’s roughness. The light reaching the paint is reduced by Fresnel reflection at the film. Each layer estimates the fraction of light trapped between facets from the sampled normals. It reuses the diffuse rays for the [multiple-scattering contribution](https://jcgt.org/published/0008/01/03/). The current car assets share the base normal between layers. Transparent cabin windows use a [thin dielectric model](https://pbr-book.org/4ed/Reflection_Models/Dielectric_BSDF) with two reflecting interfaces. The asset opacity approximates absorption at normal incidence. The background stays in place as it would behind a thin parallel pane. A secondary ray can cross up to six vehicle surfaces in distance order. Each window reduces the remaining sunlight and visibility of the background. Window reflections inside a secondary ray use the local ambient light. The voxel approximation uses normal incidence and accumulates optical depth per covered area.

On WebGPU the lighting pass submits bands of pixels and waits for the GPU between them. This keeps especially expensive rays from leaving incomplete frames. All bands share one set of surface data and one lighting snapshot. Sampling density and output resolution stay the same.

A worker samples sunlight, cloud and mountain visibility, and open sky at triangle centres. It reuses eight cosine-weighted ray intersections per side for two rounds of diffuse color transfer. Leaf cutouts take their color from the visible texels in linear light. Each side has its own light samples. Reflection and transmission split the available energy, and a triangle hit reads the side facing the ray. The voxel grid averages both sides. The next volume is aimed along the view and ahead of the camera using measured travel and bake time. If the driver brakes or turns, a late update that would lose nearby coverage is discarded. Fast travel can still outrun a slow bake. The moving car has a separate hierarchy built from the imported meshes and lamp maps. Glossy rays that miss the local volume sample a six-sided HDR view of the surrounding terrain, including mountains behind the camera. The view includes the live sky and stores inverse distance to correct for the separation between the camera and each reflective surface. A single depth layer cannot reveal terrain hidden behind a ridge.

Traced modes use [log-average metering](https://dev.epicgames.com/documentation/unreal-engine/auto-exposure-in-unreal-engine?lang=en-US) with extra weight on the road. Exposure adjusts gradually, with less gain available at night. Cinematic night views meter the finished lighting, including headlight scatter in rain. AgX rolls off bright sky and lens bloom. A stationary Cinematic view accumulates 16 lighting samples over time with the weather, wind and simulation frozen, then stops rendering. Traced weather advances with the simulation so cloud shadows stay in place across a pause. The dawn and dusk sun now follows the valley in every mode. Clouds use light paths through their density field for both their own shading and the shadows below.

Each vehicle uses the positions of its own front lenses. The pavement and paint integrate 16 projected area samples per headlamp. Each sample has a separate path to the road so an occluder can hide only part of a lens. The visible emission follows the dipped beam, with a softer glow above the cutoff. Headlights illuminate secondary surfaces and can be blocked by nearby scenery. Painted lines, post reflectors and the amber faces of bend markers return extra light toward the lamps. The effect follows the [observation angle](https://highways.dot.gov/media/111806#page=3) between the camera and each lamp. Rain weakens the return from lane paint. The angular profiles are visual approximations. Rays follow the raised pavement, gaps in the paint and the gravel edge. Each road triangle averages 36 samples of the asphalt, wheel wear and seasonal surface colour. Rain streaks catch sky and lamp highlights. Sixteen samples across the projected area of each car’s tail lamps light wet pavement and nearby objects. In Cinematic a 32-step volume integration also checks the sunlight reaching the air along each viewing ray. In a shower, 48 [equiangular samples](https://blogs.autodesk.com/media-and-entertainment/wp-content/uploads/sites/162/egsr2012_volume.pdf#page=4) per headlight concentrate work near the lamps. Each camera ray is clipped to the dipped beam before sampling. Mirrored sample pairs reduce noise near the cutoff. The shaft ends at opaque geometry, and terrain can shadow individual samples. The segment weighting for sunlight follows [Frostbite’s single-scattering integration](https://media.contentapi.ea.com/content/dam/eacom/frostbite/files/s2016_pbs_frostbite_sky_clouds.pdf#page=37).

The shower uses the [ITU strong rain reference](https://www.itu.int/dms_pubrec/itu-r/rec/p/r-rec-p.1817-1-201202-i%21%21pdf-e.pdf#page=18) for its peak attenuation. A table of 8,192 equal-area rings through a spherical drop distributes lamp light by scattering angle. Each colour uses its own [water refractive index](https://refractiveindex.info/?shelf=main&book=H2O&page=Daimon-20.0C) and follows both polarisations through repeated internal reflections. The model treats unresolved forward diffraction as direct light and omits deformation of falling drops. The visible streaks and the Cinematic light shafts use the same table.

For shallow water, enter Freecam at `/?seed=777&start=120&season=summer&lighting=hybrid` and fly just above the left shore. On lakes, the wave normal steers both the local ray and the lookup into the mirrored view. Unresolved ripples broaden the reflected sun and the twelve-sample reflection filter. The view ray bends through the waves and intersects the local bed. River boulders cast shadows and appear in reflections, with the same rock texture continuing below the waterline. A four-evaluation Newton solve connects this point back to the sun through the surface. The area change of that projection focuses the light. This is a single-interface approximation inspired by [Manifold Next Event Estimation](https://doi.org/10.1111/cgf.12681). It follows one solution per bed sample, limits singular highlights and blends back to the regular water shader at the cache boundary.

Open `/test/trace-lighting.html` on the development server to exercise the compiled WebGPU and WebGL 2 shaders, including water refraction, sun visibility, vehicle intersections, headlight bounce, exposure and material packing.

Traced winter views use three scales of wind-shaped relief on nearby snow. A sparse field of ice facets reflects sunlight. Inspired by [glint filtering on anisotropic grids](https://diglib.eg.org/items/d3e19c8a-e9e3-424b-be75-8b984153b39b), the shader projects each pixel onto the snow and uses this footprint to filter the highlights. Tire compaction reduces the loose grain response. A 40 m square of measured snow heights follows the car or free camera. Short rays against this surface resolve shadows inside fresh tire tracks, including portions hidden from the camera. The transition to distant terrain blends the snow’s sky visibility toward that of the ground underneath.

These are approximations. Nearby tree branches use their mesh geometry. Fitted triangles approximate the coverage and centre of each cutout leaf patch. Low uses simpler crowns. The local volume includes posts, bend markers, benches, logs, parking stops and shoreline vegetation. Their voxel opacity depends on the area they cover, including in cells shared with the trees. The boulder batches follow the visible geometry. Mossy scans sample their base colour at each triangle centre. Smaller stones use their vertex and instance tints. The radiance cache updates in steps as terrain streams and cloud shadows move. It cannot follow individual moving leaves. Cinematic also checks short paths for visible grass, flowers, shrubs and loose leaves in the current frame. These can cast contact shadows and return diffuse light within about 1.3 m. Offscreen and hidden detail is missing from this pass. Short-lived mismatches can occur when a new region loads. The software traversal runs in shaders and requires no hardware ray tracing API.

The split between local intersections and distant filtered radiance draws on [Split Radiance Cascades](https://arxiv.org/abs/2607.20384). This implementation uses a voxel grid for the far interval. Glossy rays use the spherical-cap construction from [Dupuy and Benyoub](https://ggx-research.github.io/publication/2023/06/09/publication-ggx.html).

The measurements are elapsed time between browser animation callbacks. They include display pacing and browser overhead. The panel shows rolling FPS, median frame time, and p95 while driving. The benchmark also reports p99 and the count of frames longer than 33.3 ms. A tab switch or viewport resize cancels an in-progress run.

| Preset | Rendering |
| --- | --- |
| Standard | Surveyed mountain relief, slope-dependent snow, distant forest stands, volumetric clouds, terrain and cloud shadows, layered meadow grass that bends under the tires, wind-animated trees, softened planar reflections on lakes, and depth-dependent ripples that drift with the river current. |
| Cinematic | Traces short sun-contact rays and reflection rays against the visible depth buffer. Water and polished materials receive screen-space reflections. Planar water and environment reflections supply off-screen scenery. Also includes diffuse bounce, ambient occlusion, sunbeams and HDR bloom. Begins rendering at full resolution, can reduce each internal dimension to 90% under sustained load, and temporally reconstructs to the fixed output size. Requires WebGPU. |
| Low | Shorter draw distance, fewer trees, lower internal resolution, and simpler terrain, water, and lighting. |

The benchmark always begins at station zero on the selected seed and restores your drive afterward.

## Art credits

Cozy Roads blends public-domain USGS elevation samples from Mount Shuksan into its procedural world. The meadows, trees, rock faces and gravel shoulders use adapted Poly Haven assets. Poly Haven also supplies the asphalt and mossy boulders. Car paint, distant haze and water reflections share a lighting probe captured from the sky at the selected time of day. [USGS 3D Elevation Program](https://www.usgs.gov/3d-elevation-program/about-3dep-products-services) · [Art credits and sources](public/art-credits.txt) · [Poly Haven CC0 license](https://polyhaven.com/license)

The Wayfarer, Redline 92 and Ridgeline use Comrade1280’s *Generic passenger car pack*. Cozy Roads converts the meshes to glTF, adjusts scale and paint, and rigs the wheels and brake lights. [Original models](https://sketchfab.com/3d-models/generic-passenger-car-pack-20f9af9b8a404d5cb022ac6fe87f21f5) · [Source distribution](https://github.com/TUM-VT/Sumonity-PassengerCars) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

The Vela uses the *Collect Cars* hypercar by drcollect. Cozy Roads simplifies the geometry, changes the finish and lights, and rigs the wheels. [Original model](https://github.com/drcollect/collect-cars) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

The 1975 Turbo uses Lionsharp Studios’ 930, and the GT3 RS uses Black Snow’s 992 with mesh preparation from Gioele Dalla Pozza’s configurator. Cozy Roads simplifies the meshes and textures, adjusts finishes and fits the wheel and brake-light rigs. [1975 Turbo model](https://sketchfab.com/3d-models/free-1975-porsche-911-930-turbo-8568d9d14a994b9cae59499f0dbed21e) · [GT3 RS model](https://sketchfab.com/3d-models/porsche-gt3-rs-e738eae819c34d19a31dd066c45e0f3d) · [Configurator](https://github.com/gioeledallapozza/porsche-gt3rs-configurator) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

## Verify and build

```sh
npm test
npm run build
npm run preview
```
