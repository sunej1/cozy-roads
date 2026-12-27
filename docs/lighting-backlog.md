# Lighting backlog

## Active work on rendering speed and cast shadows

Measure real frames with frame generation off. The [sunlit forest drive](lighting-checks.md) shows the car shadow extending right over the white stripe and tree shadows crossing the road. The edge of the car shadow is softer than in the full lighting reference. At the summer meadow start, clouds can hide the direct sun. Check the forest too before diagnosing a missing shadow.

Posts, nearby shrubs and river boulders now cast onto solid surfaces. The ground under tree crowns uses a separate sky occlusion estimate from the leaf litter. Recheck the remaining cases below.

Start with the [winter hillside drive](lighting-checks.md) in Combined lighting. In the `32d8439` recording, the bare trunks meet the snow with little shading, and a directional car shadow is difficult to distinguish during the turn. Repeat at midday on sunlit snow to separate missing shadows from weak direct light at dawn. In autumn at dusk, check the bright patch of headlight illumination on the leaf litter as the car descends toward the river.

- [ ] **The car appears to have only a dark patch underneath it.** Check for a separate cast shadow from the body, wheels and mirrors. Drive across sunlit pavement, grass and slopes, then turn across the sun at midday and dusk. Check that the shadow projects away from the sun, changes length with sun elevation and stays attached to the tires.
- [ ] **Other objects may be missing shadows.** Inventory shadow casting and receiving for guardrails, posts, signs, rocks, vegetation, structures and terrain. Check each in direct sun and under headlights where applicable. Follow shadows across road edges, changing ground cover, reflection surfaces and lighting range boundaries on fast drives.
- [ ] Compare matched full-resolution videos with the full-lighting revision and check light direction independently, since the reference may share the problem. Include parked and moving views, on and off road, in all seasons. Record missing, detached, circular, flickering or abruptly disappearing shadows separately.

- [ ] **Tree shadows look like dark circles directly beneath the trunks.** Reproduce on the [spring woodland drive](lighting-checks.md). The `47d28a2` recording shows dark ovals beside the car at 4.0–5.8 seconds, particularly under the pale trunks between the car and the road. At 513 m the camera follows the car about 12 m right of center. Check whether the shadow follows the sun direction, canopy shape and terrain slope. Compare matched driving videos at midday and dusk in both open meadows and dense woodland. Look for contact near the trunk, light through canopy gaps and a softer shadow as the distance from the branches increases.

## Winter return from water

- [ ] In the [winter dusk recovery](lighting-checks.md#deep-water-recovery-check), compare the first road frame with the next six. The car and the tall tree on the right darken together several frames after the cut. This appeared both before and after keeping the snow pipeline warm. Check which lighting data arrives late, and compare against the full-lighting revision at the same ticks before changing exposure or history blending.

## Near-camera trees

- [ ] On the [summer meadow drive](lighting-checks.md), steer right and then return to the road at about 50 km/h. The camera can pass through two nearby trunks. The lower trunks fade while the crowns remain visible, making the branches appear to float. This also occurs with the original uncropped tree batches. Check the camera clearance fade in `forest.js` before changing shadow or tree visibility distances. Keep a clear view of the road when crossing under low branches.

- [ ] **Headlight bounce on nearby branches.** At tick 7860 of the [summer night drive](lighting-checks.md#full-seasonal-run), the light reaches farther up the trunks in `f60c31c`. Restoring exact headlamp visibility or removing the bark smoothing alone did not recover the glow. Four or eight nearby mesh directions plus a weaker filter restored some light on one branch, but the effect varied during the turn. Check for flicker before adopting a replacement.

## Adaptive frame generation

Press G or use `framegen=1` to compare during Cinematic WebGPU driving. Interpolation starts off. The steering and simulation loop runs independently of presentation. When a second real frame arrives before the first has been shown, the pending real frame gets the next display slot. The main counter reports the real loop. The separate generated count reports submissions over the previous second. A browser can combine adjacent submissions.

Check real frame rate, generated submissions, browser output and steering delay separately. A useful capture test is to tint a small corner of real and interpolated frames differently in the final display shader. Count the two colours in the original timestamped browser frames before encoding the video at a fixed frame rate. Record with the marker removed for visual checks. Capture adds overhead, so repeat timing with recording off.

The [AMD frame generation swapchain](https://gpuopen.com/manuals/fsr_sdk/techniques/frame-interpolation-swap-chain/) uses native DirectX 12 or Vulkan presentation. This browser experiment uses the game’s velocity buffer and two completed colour images. Inspect moving grass, close trunks, glass, hard turns and the road edge for double images. The interpolated view can add delay even when steering updates every tick.
