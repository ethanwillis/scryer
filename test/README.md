## Description

Behavioral checks for source admission, the public HTTP interface, authoring, and worker isolation.

## Contents

Run `npm test` for offline unit checks. `npm run test:integration` requires the actual running service and isolated broker; `npm run test:live` also requires upstream GitHub access.

The offline live-app cases exercise operator publication and revocation (`live-store.test.mjs`) and both read-only HTTP roles (`live-service.test.mjs`). For viewer acceptance, publish the reviewed Greeting desk and follow the [HTTPS preview instructions](../docs/README.md#publish-and-run-the-reviewed-live-app). Type a new name standalone and inside an independent HTTPS parent; the page staying in that parent distinguishes an inline interaction from a link opening a new tab.

For Family Feud, paste the example’s complete `try.scroll.surf/#…` URL in Studio. Check that **Copy interactive X link** works before rendering, that a changed score clears the match, and that an edited board still renders. In the live wrapper, guess “Towel”, award the 27 points to a team, and advance a round without leaving the parent page. A video of the opening board cannot pass that interaction check.
