# Lighting checks while driving

The fullscreen target is 30 rendered FPS with both Fog and Rain off. Test every season and time of day, including clear nights with headlights. Keep distance haze and winter snow in scope. Record any runs with Fog or Rain enabled separately as experimental weather checks.

Include a manual off-road run alongside the on-road run. Auto-drive keeps the car on the road. Use the Wayfarer, Cinematic quality and Combined lighting for these routes.

| Route | Seed | Start in metres | Time | Turn | Watch for |
| --- | ---: | ---: | --- | --- | --- |
| Sunlit summer forest | 83472 | 7590 | Day | Right | Car shadow crossing the white stripe onto gravel, branch gaps on the road and post shadows |
| Summer meadow | 275 | 6330 | Day | Right | Grass between the wheels, wildflowers, contact shadows and reflections along the river |
| Spring woodland | 83472 | 485 | Dawn | Right | Circular dark patches at the base of trunks near 501–524 m, grass in tree shade and roadside posts |
| Autumn woodland | 83472 | 465 | Dusk | Left | Orange and gold crowns, headlights on leaf litter, flicker at the guardrail and tree trunks |
| Winter hillside | 83472 | 1250 | Dawn | Right | First powder spray at the road edge, terrain shadows, tire tracks and snow highlights |
| Summer hillside | 83472 | 3426 | Night | Left | Headlight reach, taillights and shadows on the slope |
| Spring pines | 275 | 3440 | Dusk | Left | Crown detail and the transition from the shoulder to the forest floor |
| Experimental summer hillside with rain and fog | 83472 | 3426 | Night | Left | Headlight reach on the slope, taillights, fog and reflections on wet grass |

Start on pavement, accelerate toward 50 km/h and steer across the gravel. Aim for about 13 m from the road center. Follow the slope for a few seconds and return to pavement. Check the game's surface label during the excursion. A run that reaches only gravel misses the grass and snow cases. Include a faster run when testing light volume updates.

Record the output size, internal shading resolution and ray grid. Compare driving videos with the full-lighting revision `f60c31c` at the same output resolution. For short synchronized runs, use a fixed simulation step and check the car and camera positions before comparing frames. Also inspect real-time recordings through the turns. Check the moving shadow beneath the car, the edges of newly visible ground and any lighting left behind on the grass.

Measure performance again with recording off. Track frame intervals through the shoulder crossing, the off-road section and the return separately. Include hitches even when the surface label still says pavement. Report generated frames separately from rendered frames.

For a sensitivity check, repeat a short drive with ray centers displaced by just under half a cell. Shift all surface, motion, soil and grass guide lookups with the rays, including the previous frame's reprojection. Hold the volume origin and update timing constant for the paired experiment. Look for spots that move when the sampling pattern changes. This test isolates dependence on ray position. Repeat with normal volume updates and actual frame timing to assess visible flicker.
