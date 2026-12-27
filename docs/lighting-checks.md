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

## Full seasonal run

Use one Chrome session with a fresh page per row. Keep the order fixed so the summer night drive comes after sustained GPU load. The Mac test used a 1470 × 956 viewport at device pixel ratio 2 and a 2205 × 1434 canvas. Check the actual output dimensions. Use Combined lighting, Cinematic quality, dry weather, the Wayfarer, FSR 1 Stabilized and no generated frames. The scene input can change between 1456 × 947 and 1306 × 849. The driving ray grid stays at 140 × 91.

Use the [summer night inputs](#sustained-summer-night-check) for left turns and the [spring meadow inputs](#dense-spring-meadow-check) for right turns. The spring dusk drive uses auto-drive to keep the pavement in view. Start the timer after reaching 10 km/h with the driving resolution active.

| Drive | Seed | Start (m) | First turn | Seconds |
| --- | ---: | ---: | --- | ---: |
| Summer day | 275 | 6330 | right | 29 |
| Winter day | 9596 | 4400 | left | 19 |
| Autumn day | 1001 | -6150 | right | 24 |
| Spring day | 83472 | 4600 | right | 23 |
| Winter dawn | 9596 | -100 | right | 25 |
| Summer dawn | 275 | 6570 | right | 21 |
| Spring dawn | 83472 | 4600 | right | 23 |
| Autumn dawn | 83472 | 6250 | right | 40 |
| Autumn night | 1001 | -6150 | right | 21 |
| Winter night | 83472 | 0 | right | 24 |
| Winter dusk | 50501 | 2950 | left | 25 |
| Spring dusk | 833 | 250 | auto | 30 |
| Autumn dusk | 83472 | 465 | left | 26 |
| Spring night | 83472 | 0 | right | 22 |
| Summer dusk | 275 | 19400 | left | 22 |
| Summer night | 83472 | 3426 | left | 100 |

Time the runs without video capture. Score from 0.3 seconds through the earlier of the last moving sample and 0.1 seconds before the end. For each set of 30 consecutive intervals, divide 30 by the elapsed seconds. Track main scene render starts and Chrome compositor swaps separately. Keep the lowest rate, when it occurred, the longest single gap and the number of gaps over 50 ms. Mark scene resolution changes on the same clock. A headless compositor trace cannot verify physical display timing.

Repeat the summer and spring night rows in alternation, starting and ending with summer for five drives total. Check the hillside at 47–53 seconds as well as the turn at 64–66 seconds. Keep driving through 94–97 seconds. In the fifth night repeat on the M2, a slow window began at 94.84 seconds even though the earlier hillside turn passed. At 95 seconds the car was off road near station 4864 m and world X 153 m. Match the pose as well as the clock because the timer starts after the car reaches 10 km/h.

For the shadow comparison, record consecutive frames from tick 330 of the sunlit summer forest drive and tick 655 of autumn dusk. Follow the moving boundary between light and shade on the verge and the car roof. Check that the orange canopy keeps its contrast against the sky. For a separate night comparison with `f60c31c`, use the summer hillside drive at tick 7860. Advance four ticks per frame. Watch the illuminated trunks above the beam and the wildflowers as the car passes them.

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

### Verify the night headlight return

For summer night, capture 18 consecutive frames near tick 7860 after driving from the start. Keep a separate fixed-step comparison against full lighting at the same output size. A jump directly to the turn can leave the scene cache at the starting position for the first few frames. Check the moving approach too.

The dipped beam should still cut off on the lower trunk. A weaker patch should move higher up the wood as the lit ground passes underneath. Check for abrupt changes, light leaking around nearby obstacles and bright spots on snow. The bounce reuses 16 first hits from each headlight. It approximates the path from the lit surface to the receiver without tracing a second visibility ray. The WebGPU test in `test/trace-lighting.html` checks the tint of the hit surface, its orientation, a blocker in front of the lamp and removal of stale samples after a miss.

### Verify terrain preparation on a water return

Follow the summer night drive through station 4304. The car approaches from about 116 m left of the road centre. Check the jump back to the lane around 58 seconds. Time `Horizon.update` separately from rendering and keep the next four updates in the measurement. Check for a gap both at the cut and in the frames that finish loading the horizon.

Run `node --test test/horizon-prefetch.test.js` to check the two detail upgrades and one skyline page outside the previous preparation range. The worker can prepare them before the return. The active meshes and the two-page publication limit should stay unchanged.

### Separate 40 FPS pacing experiment

Extend the summer night check to 100 seconds per drive. Run capped, uncapped, uncapped, then capped in the same browser session. Keep all four results, including the first run on a cool GPU. The 46-second check ends before the river return and the slow turn at 65 seconds.

Apply the cap in the test harness only. At the start of a visible driving animation callback, initialize the deadline to the current callback timestamp if unset. If the callback is more than 0.6 ms early, request another callback and return before updating the game. Otherwise set the next deadline to the later of the old deadline plus 25 ms and the current timestamp plus 9 ms. Clear it outside visible driving. Preserve elapsed time on the next rendered frame so skipped callbacks do not slow the car.

Log the scene input size and GPU performance state alongside the two frame rates. A cap can delay resolution recovery because the input controller includes the wait between frames. Compare the same positions and check for repeated frames, long gaps and lower input detail. A clock change can affect both averages and lows, so avoid attributing differences to pacing alone.

### M2 results for the 40 FPS experiment

The four runs on `f5b25ab` used the pacing build with the deadline replaced in the test harness. Disable the trial entirely for uncapped runs. For this comparison lock the input to 1456 × 947 in both modes. Keep the output at 2205 × 1434, the ray grid at 140 × 91 and frame generation off. Count main scene starts separately from headless Chrome compositor swaps. Each run spent about 84 seconds off road. Positions matched at the sampled simulation ticks.

| Run | Setting | Mean game FPS | Lowest game FPS¹ | Lowest browser FPS¹ | Browser gaps over 50 ms | GPU state at browser low |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| 1 | 40 FPS | 39.76 | 35.17 | 34.96 | 2 | P8 |
| 2 | Uncapped | 39.53 | 28.08 | 27.97 | 3 | P5 |
| 3 | Uncapped | 37.52 | 27.99 | 27.89 | 6 | P5 |
| 4 | 40 FPS | 36.20 | 28.52 | 28.61 | 8 | P5 |

¹ Lowest rate over 30 consecutive intervals. These measurements exclude screen refresh timing and input latency.

The GPU stayed at its highest observed state throughout the first run. On the three warm runs, the lowest browser rate occurred at 64.7–65.0 seconds near stations 4413–4419 m. The 40 FPS cap missed the 30 FPS target there and did not consistently reduce long gaps. The difference in GPU state makes the first run a poor estimate of sustained speed.

### Test the 31 ms deadline and frame slot check

Run `npm run dev -- --mode pacing` for a separate local trial. For production timings, build with `npm run build -- --mode pacing --outDir node_modules/.cache/pace-preview` and start `npm run preview -- --outDir node_modules/.cache/pace-preview`. Keep the regular build in a separate directory. Use `?lighting=hybrid&upscale=fsr1-aa` with frame generation off. Only the pacing build limits interactive driving. Ordinary builds stay uncapped.

This experiment targets about 32.26 real frames per second. The deadline advances by 31 ms, allowing at least 13.5 ms after a late callback. The resolution controller discounts only time after both a skipped callback and completion of the last GPU submission. The wait ends as soon as the next callback is accepted. Include the following physics, camera and terrain work in the frame budget. Pauses and game time still use the actual clock.

An intentional delay can push the rolling interval past the 31.25 ms threshold even with a free frame slot. Before waiting to read controls, check whether the older of two GPU submissions is still pending. The pacing trial can reduce detail only when this wait coincides with the existing slow-frame condition. Record the wait at callback entry, since the promise will have settled by the time the renderer decides on input size. A pause clears the pending submissions. Recovery still uses the ordinary fast-frame test.

For the 31 ms comparison, run the 16 routes twice. In the control run pass only the timestamp to `budget.update` in `PacingTrial.observe`. In the second run use the frame slot check. Keep the order and output unchanged. Log the input each frame and compare time at the smaller size as well as the slowest 30 intervals. For GPU speed, compare the time spent in each performance state.

Near a deep-water return the trial can use a callback that would otherwise be skipped. Only check while driving manually in shallow water. Project the current speed and heading forward by 1/30 second and compare the ground there with the local water level and the selected vehicle’s ford depth. If a return looks likely, allow the frame once 13.5 ms have elapsed. Keep the ordinary deadline subject to the same minimum spacing. The 120 Hz simulation still decides whether the car returns to the road.

Use the [full seasonal run](#full-seasonal-run) and the five night repeats. Record the percentage of each drive spent at 1306 × 849. Watch for an unnecessary drop in winter day, winter dusk or autumn night. A lower average frame rate is expected on easy roads. Compare the slowest 30 intervals, single-frame gaps over 50 ms and the grass in motion before deciding whether the pacing helps.

### M2 results for the 31 ms trial

These are headless Chromium runs on the M2 at 2205 × 1434, Combined, Cinematic, FSR 1 Stabilized, 140 × 91 rays and no generated frames. The control changed the driving deadline to 31 ms in the harness. The other runs used the pacing build at `bb7f282`. Each row covers a separate session. The two scene inputs were 1456 × 947 and 1306 × 849.

| Routes | Require a busy slot | Mean browser FPS | Lowest game FPS¹ | Lowest browser FPS¹ | Browser gaps over 50 ms | Time at smaller input | GPU samples at P8 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 16 dry routes | No | 32.27 | 31.73 | 31.48 | 1 | 44.97% | 470/470 |
| 16 dry routes | Yes | 32.27 | 31.73 | 31.41 | 4 | 0% | 440/469 |
| Five night repeats | Yes | 32.26 | 31.46 | 31.25 | 3 | 25.51% | 203/341 |

¹ Lowest rate over 30 consecutive intervals. The game column counts starts of the main scene pass. The browser column measures compositor swaps. Neither establishes physical display timing.

The slot check kept the larger input throughout the seasonal run. Both guarded sessions still had a long gap near the summer night hillside, with a maximum of 58.87 ms in the seasonal run and 60.00 ms in the repeats. The fourth and fifth night drives switched to the smaller input about 7.6 and 27 seconds into the drive respectively. The GPU spent 58 of 341 sampled seconds at P5 on the repeats. The different clock histories limit comparisons of the gap counts. Check the summer turn again after warming the GPU and measure visible fullscreen separately.

### Moving triangle storage and warm repeats

Use `node --test test/trace-scene.test.js` for triangle growth and reuse. The worker may return one buffer up to 3 MiB after a moving solve. Check the active triangle prefix against a fresh extraction after a smaller job. Check stationary and oversized solves separately. On the summer night drive the prototype reused storage 134 times and allocated no new triangle transfer buffers in the timed interval. The control allocated 99.75 MiB. That difference measures allocation traffic, not resident memory or FPS.

With the pacing build at `5e1dc89` the 16 dry routes included 562 buffer reuses. The same headless M2 configuration averaged 32.27 browser FPS. The lowest 30 intervals were 31.27 game FPS and 31.12 browser FPS. Four browser gaps exceeded 50 ms, with a maximum of 64.19 ms. Autumn dusk and spring and summer nights used the smaller scene input for part of the drive, accounting for 19.63% of the total measured time.

Repeat the 100-second summer night route four times. Change only the deadline in the harness. Record GPU state and compare the 64–66 second section on every run.

| Run | Deadline | Mean browser FPS | Lowest browser FPS over 30 intervals | Gaps over 50 ms | GPU state at low |
| --- | ---: | ---: | ---: | ---: | --- |
| 1 | 31 ms | 32.27 | 31.55 | 0 | P8 |
| 2 | 32 ms | 31.26 | 30.61 | 3 | P8 |
| 3 | 32 ms | 31.24 | 30.55 | 1 | P8 |
| 4 | 31 ms | 31.43 | 24.20 | 21 | P4 |

The last drive had 55 seconds at P4. The lowest window started at 64.83 seconds despite the lower input being active from 36.82 seconds. Neither deadline has demonstrated sustained 30 FPS at that GPU speed. Keep the trial separate from the uncapped build.

### Mountain strips across cameras

Run `node --test test/horizon-prefetch.test.js` and the horizon checks in `test/trace-lighting.html` on WebGPU and WebGL 2. At a strip boundary both adjacent strips must survive. Check a negative station, a strip covered by a local chunk, and all three page resolutions. A camera looking into a covered interval may need no mountain indices. After each draw, the shared geometry must again expose the current finite index count. A stale count can reveal triangles from an earlier level of detail in the next reflection.

For GPU timing, replay the same commands twice with the same uniforms, textures and cleared targets. Keep the page’s original full range on one replay. Use the clipped first index and count on the other. Alternate which goes first, record both GPU timestamps and average the two order-specific mean differences with equal weights. Include only passes with changed indices. Keep these extra draws out of the real-time FPS runs.

On the M2 with `2809303`, the summer night test used the smaller scene input after 40 seconds for the replay only. Over 187 affected cube faces, clipping removed about 38,800 triangles and saved 0.21 ms per face. Over 144 backdrop captures it removed about 34,300 triangles and saved 0.16 ms per capture. The lake result was inconclusive. Some passes overlap and each camera refreshes at a different rate, so these figures cannot be added to estimate frame time.

In separate real-time runs at 2205 × 1434, count the full and submitted index ranges of mountain pages per camera. In spring night the 59° views submitted 13.6% fewer mountain triangles and the reflection cube submitted 9.2% fewer. For summer night these figures were 9.5% and 9.0%. Inspect the ridges on the same routes as well as summer day by the river, winter dawn in snow, and autumn dusk through the trees. Compare to full lighting at `f60c31c` at the same output size.

The separate pacing build averaged 32.27 browser FPS across all 16 dry drives in headless Chrome at fullscreen size. The slowest 30 intervals measured 31.56 FPS. Four more 100-second summer night runs had a minimum of 31.27 FPS. All GPU samples for those drives were at P8. The longest browser gap across both sets was 60.90 ms. These measurements leave physical display timing and sustained speed at lower GPU clocks unresolved.

A separate harness tested 32 sampler cache buckets and one fallback bucket against the original Three.js cache. Each run lasted 155 seconds, with motion until about 127 seconds. The largest measured driving insertion fell from 21.3 ms at 78 seconds to 1.0 ms. The split trial reached 28.56 FPS over 30 browser intervals while the control stayed above 31 FPS. Only the split trial experienced reduced GPU clocks and a change of input size. There is no demonstrated overall speedup. The game keeps the original cache.

## Meadow streaming and frame gaps

Run `node --test test/meadow-impostor.test.js test/distant-shading.test.js`. When a near grass patch leaves the ring, its mesh can be reused during a one-cell step at the same quality. Compare the first `planted` transforms and colors against a newly planted patch. A hidden patch may retain the trimmed draw count from when it was last visible. Check its full bounds and compare the count when it reappears.

Use the [summer meadow](#summer-meadow-detail-check) and [spring night](#dense-spring-meadow-check) drives to check the shared flower draws. Compare each submitted stem's matrix, material and geometry with its source. The main camera groups visible stems by species and detail level. The lake and puddles still use complete patches. Force one group past 4096 stems and confirm the overflow patch still renders through the ordinary path.

For cache profiling, drive summer night for 100 seconds. Count new entries inside the renderer backend's `get` on a cache miss. Record the start and duration of insertions longer than 1 ms. In a separate count, group newly initialized render bindings by material and count sampler entries, excluding sampled textures. Compare with the longest browser swap intervals on the same clock. Fewer allocations can shift a stall to a later turn. Check all 100 seconds, then repeat without those counters.

### Distant grass and steep banks

On the same summer night route, count distinct distant grass plantings and new sampler entries in a fresh renderer. Compare a second run with page reuse disabled. For a deterministic check, replay the same positions over sloped terrain. Compare all transforms, colors, draw counts and bounds after a step and after a jump. Cancel a partially planted page and check that the next visible page has all nine tiles.

The M2 runs saw 222 distinct plantings each. Reusing detached meshes reduced new distant grass sampler entries from 3,328 to 1,443. A 17.4 ms insertion still occurred at 77.3 seconds. The GPU speed and input sizes differed between runs, so these counts alone cannot establish an FPS gain.

Run `node --test test/motion-rendering.test.js` for the terrain mask. On the hillside drive log invalidations from `mask.valid` separately from captures. A turn, a camera cut, elapsed time or travel can force a capture on the same frame. Check for stale terrain at 86–88 seconds and for an unobstructed view through gaps in a ridge.

With 1456 × 947 input and the GPU at P8 in both 100-second runs, checking the two triangle planes over the camera footprint reduced mask invalidations from 51 to 3 and captures from 398 to 372. Consecutive captures fell from 16 to zero. Both runs averaged 32.26 browser FPS. The longest gap increased from 53.57 to 58.91 ms.

In the separate 31 ms pacing build at `ece8035`, the 16 dry routes covered 467 seconds including 352 off road. At 2205 × 1434 output with Combined lighting, FSR 1 Stabilized and frame generation off, the browser averaged 32.27 FPS. The slowest 30 intervals measured 31.58 FPS for game renders and 31.47 FPS for browser swaps. One swap gap exceeded 50 ms (59.86 ms at 76.9 seconds on summer night). The scene stayed at 1456 × 947. P8 dominated every GPU sample. This headless run leaves sustained display timing under thermal load unverified.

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

## Distant lake reflection check

Follow the summer night hillside route from 3426 m. The first distant reflection normally appears near tick 1663. Repeat from the same start in spring daylight, autumn dusk and winter daylight. Use a second route for spring dawn with seed `83472`, start `4600` and the dense spring meadow controls. Record the first capture and subsequent captures separately. Time the CPU work inside `captureLake` and count new renderer bindings without GPU readbacks or extra renders.

For a separate image check, compare the ordinary capture with a second capture at the same pose using the full viewport for CPU culling. Keep the scissor and GPU projection unchanged. Save the original scene, camera, material and renderer **before** the first capture. Three.js can replace the camera on the shared node frame during nested rendering. Reusing that frame for the second capture can leave the first target untouched and produce a false match.

Copy the painted rectangle, including its one-pixel border, from the same virtual camera’s RGBA16F target after each draw. Compare all four channels. First hide the scene and set the second background to magenta for one pair. Verify the changed pixels before counting any matches. Exclude that pair from the comparison. If repeated draws differ, measure a same-version repeat at the same pose and check changed coordinates against the sample bounds for the current frame and every frame that reuses the capture.

Run `node --test test/motion-rendering.test.js` to check projected texel positions, depth and camera restoration when culling throws.

## Driving ray readback and recovery

Use the spring night drive above. Run `node --test test/trace-pass.test.js` and open `test/trace-lighting.html` on WebGPU. The partial-grid test exercises seven dispatches. For a 140 × 91 RGBA16F grid the active row is 1120 bytes, the WebGPU pitch is 1280 bytes and the staging buffer is 116480 bytes. On the M2 the same buffer handled seven successful maps and unmaps, followed by one destruction at disposal. A frame can skip the check while a previous map is pending. Exclude the test's own independent pixel reads from this count.

In a separate test run, reject one motion read after physics tick 420 and before the buffer is mapped. Leave the GPU dispatch and texture contents unchanged. The next moving frame should use the renderer’s blocking verification path exactly once. Check that the compute shader continues to run, then that concurrent checks resume. A missing pixel is a different failure. Its row still needs a retry, and the reduced budget needs 16 clean driving frames before recovery.

To compare contents, enqueue an ordinary renderer read from the same target immediately after the motion copy, before yielding to the next frame. Check all four half-float channels against the mapped buffer in each active row. Skip padding and any unused tail retained after a resize. Keep comparison reads and fault injection out of normal timing runs.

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

Compare the longest browser swap gap in a one-second window centred on the return with the longest gap from three seconds before it to half a second after it. Check submission times and GPU completion callbacks separately. Rendering on every callback throughout shallow water can fill the GPU queue and increase latency. Track the time from accepted callback to GPU completion across the same windows. This includes main-thread callback delay and does not measure input-to-display latency.

### Check streamed meshes and snow pipeline reuse

Run winter dusk for 25 seconds and summer night for at least 67 seconds. Use the crossings above and start each route with a fresh renderer. In the test harness, record retired snow tiles, water strips, non-instanced chunk meshes and mountain pages in a weak set just before their geometry is disposed. Include page replacements during a detail change. Record their geometries in another weak set to find reflection copies.

After the first snow update following the cut, inspect the Three.js r187 renderer’s `_objects._renderObjects` set in the harness. Count unique objects that are in the first set or use geometry in the second. Repeat at the end of each drive. Expect zero after cleanup. A detached mesh can still belong to a live reflection pass, so checking for a missing parent alone overcounts.

Watch `GPUDevice.createRenderPipeline` and `createRenderPipelineAsync` near ticks 2808–2820. When the entire snow grid changes, its previous meshes should leave the scene immediately. Keeping their renderer entries through the replacement draw prevents the last user of the snow pipeline from disappearing. Check that the next update or a season reset releases those entries. Compare the time from the accepted animation callback to submission and the browser swap gaps around the return. Run a separate video pass to check the new road view for stale tiles or tire marks.

Run `node --test test/horizon-prefetch.test.js test/seasonal-ground.test.js test/solid-shadow.test.js` and check that `test/trace-lighting.html` reports “Reflection meshes follow terrain retirement” on both WebGPU and WebGL 2.
