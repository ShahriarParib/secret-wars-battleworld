# Verify a UI milestone in the browser

Use this after a UI change lands, before claiming the milestone is visually verified.

## 1. Build and serve the real artefact

Verify what ships, not a dev-only render path. Start the server you need, note the URL, and
stop it when you are done unless the user asked for it to stay up.

```bash
cd frontend
npm run build
npm run preview
```

## 2. Observe, do not assert

For each claim, capture what is actually on screen:

- the screen renders at the expected size, with no clipped or overlapping text
- the letterboxed 1280x720 canvas keeps its aspect ratio at the window sizes that matter
- the flow under test reaches the screen it should, through real interaction
- error and locked states show their message — the Doomstadt lock in particular

A check that reads a component's state instead of the screen is not a visual check.

## 3. Screenshot every state you claim

One screenshot per claimed state, taken after the UI has settled. A screenshot of the wrong
state, or of a loading frame, is not evidence.

If the browser tool reports that verification is unavailable, stop. Record the milestone as
**not visually verified** and say why. Do not substitute a jsdom test, a build artefact or a
rendered HTML dump for a screenshot, and do not describe any of them as a browser check.

## 4. Check the console

A clean render with a console error is not a pass. Note every error and warning the page
produced during the flow.

## 5. Stop the server

Kill the process you started. Leaving a preview server running blocks the session and hides
the fact that the check is finished.

## Report

State, per claimed state: observed or not observed, with the screenshot that shows it. Then
list anything that rendered differently from what the slice claims, and any console output.
If nothing could be observed, the report says so in the first line.
