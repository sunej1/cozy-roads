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

## Summer meadow detail check

Use the summer meadow above and the right-turn inputs from the dense spring meadow check. Use Cinematic, Combined and FSR 1 Stabilized with no generated frames. At 2205 × 1434 output, compare 1456 × 947 and 1306 × 849 scene inputs with the same 140 × 91 lighting grid. Keep the full-lighting reference at 2205 × 1434.

- For a synchronized comparison, advance the car to tick 540, then render 24 consecutive frames, four physics steps per frame. Set the same animation clock for the two runs. Check positions and camera transforms before evaluating the footage. Exclude the first three frames from detail measurements to allow the history to settle.
- Check the slope left of the car, the track between the tires, the white flowers and the reflected shoreline. At this output size, a 510 × 510 rectangle starting at pixel (60, 716) covers nearby grass. Compare average luminance and the mean magnitude of the horizontal and vertical one-pixel luminance differences on uncompressed frames. Inspect the video too. A larger gradient can mean more texture or more noise.
- For a real-time check, start from rest. Inspect the shoulder crossing and the slope after tick 562. If the encoder drops frames, copy 18 consecutive output textures to separate readback buffers and encode them only after the last copy. Verify consecutive render numbers and record the elapsed time. Use a separate run with capture disabled for frame timing.

## Sustained summer night check

Use the summer hillside route above with FSR 1 Stabilized, frame generation off, and dry weather. Repeat four 46-second drives in one browser session with a fresh game load each time. Start timing once the car reaches 10 km/h and the driving resolution is active. Record each drive separately. A cold start can pass while the same route later falls below 30 FPS.

For repeatable steering, use a test harness that holds the throttle from the first driving physics step and applies the following inputs before calling `drive`. Count from tick zero at 120 Hz. Release each direction before the tick in the last column. Keep the normal wall clock for rendering.

| Direction | Press at tick | Release at tick |
| --- | ---: | ---: |
| Left | 294 | 339 |
| Right | 395 | 423 |
| Right | 793 | 850 |
| Left | 934 | 965 |

Sample station, world X, heading and speed every 12 ticks. Compare overlapping samples across runs. The Wayfarer should return to pavement and then leave it again, finishing with about 0.76 km on the distance display. Check that the final stretch from 22 seconds onward stays off road.

With recording off, collect browser compositor swap timestamps and real frame completions separately. Exclude the first 300 ms and last 100 ms from the 46-second timing window to avoid partial intervals. Report mean FPS, final off-road FPS, the longest gap and the lowest rate over any 30 consecutive intervals. For timestamps in milliseconds the latter is `30000 / max(t[i+30] - t[i])`. Keep startup and recovery hitches in a separate log. Compositor swaps measure browser output, which can differ from panel presentation.

## Dense spring meadow check

Use seed `83472`, start `0`, spring at night, dry weather, Wayfarer, Cinematic, Combined, FSR 1 Stabilized and frame generation off. Begin the drive from rest. Use the same 120 Hz tick convention and continuous throttle as the summer night check. Let rendering run in real time.

| Direction | Press at tick | Release at tick |
| --- | ---: | ---: |
| Right | 294 | 347 |
| Left | 395 | 422 |
| Left | 793 | 843 |
| Right | 934 | 963 |

Record at least 21 seconds. Immediately before tick 1920, the car should be off road near station 177.69 m, world X 131.17 m, heading 0.5091 radians and speed 14.45 m/s. Compare poses at 12-tick intervals through the turn. Small changes in steering duration can miss the dense part of the meadow even when both drives have the same speed and surface label.

Inspect the stretch between ticks 1920 and 2040 separately. Log flower indices submitted in the main scene, GPU time spent reconstructing lighting, and the slowest 30 browser display intervals. Compare the same camera path across builds. Repeat with the session warmed up before attributing a change in sustained FPS to a shader.

## Deep-water recovery check

Use the Wayfarer. For winter dusk follow the sustained summer night inputs, starting with a left turn at tick 294. For the other five drives follow the dense spring meadow inputs, starting with a right turn at tick 294. Keep dry weather, Cinematic, Combined, FSR 1 Stabilized and frame generation off. Continue holding the throttle after the camera returns to the road. The positions below bracket the jump at 12-tick sampling intervals, measured before each physics step.

| Season and light | Seed | Start (m) | Tick before | Tick after | World X before → after (m) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Summer dawn | 275 | 6570 | 864 | 876 | 4.86 → −28.57 |
| Autumn day and night | 1001 | −6150 | 1272 | 1284 | 66.73 → 14.20 |
| Summer day | 275 | 6330 | 2304 | 2316 | 35.55 → −9.86 |
| Winter dusk | 50501 | 2950 | 2808 | 2820 | 116.98 → 204.20 |
| Autumn dawn | 83472 | 6250 | 4176 | 4188 | −133.54 → −94.74 |

Test autumn day and night separately. At tick 1272 both should have station −6026.39 m and speed 13.45 m/s. The input sequence puts the car at the same crossing with different lighting costs.

For the summer hillside at night, extend the left-turn drive beyond the 46-second check. Around ticks 7032–7044 the car crosses deep water near station 4304 m and returns from world X near −72 m to 46 m. Continue beyond 65 seconds to include the next slow turn. Check both the three seconds approaching the jump and the return itself. Preparing hidden terrain can move work earlier. Record the scene input size and GPU performance state near each low.

Timestamp the position samples on the same clock as frame delivery. Separate the last frame in the water, the first roadside frame and the next two frames. Check for a gap overlapping the jump and measure the slowest 30 consecutive intervals across the approach and return. Include the jump in the route totals. Inspect real-time footage for missing geometry, stale reflections or shoreline history on the road. The HUD can show the recovery message for three seconds, so use the change in position to locate the cut.
