# Video-IQ

Video-IQ is an original educational media application for discovering, watching,
and revisiting learning videos. It draws on familiar media-library concepts
while developing its own interface, branding, and implementation.

## Current state

An interactive React and TypeScript web prototype is implemented with three
bundled original educational visual studies. It uses Vite and runs entirely in
the browser; no backend or external media service is needed.

## Working features

- Browse the sample library and filter by Space, Mathematics, or Design.
- Search titles, topics, and descriptions; combine search with topic filters.
- Open a study in an accessible modal with native browser video controls.
- Play, pause, seek, and replay the bundled silent H.264 MP4 clips.
- Save watch positions and completion in this browser's local storage.
- Resume unfinished studies through Continue learning, including after reload.
- See an explanatory takeaway and media credits for each study.
- Use the responsive layout on desktop and smaller screens.

Playback failures and unavailable or malformed storage produce visible messages.
If saving fails, viewing remains possible but progress may be lost on leaving.
Progress belongs to the browser and origin, not a cloud account; clearing site
data removes it. Completed studies replay from the beginning.

## Run locally

Use Node.js 24 or newer and npm. From the repository root:

```sh
npm ci
npm run dev
```

Open the local URL printed by Vite (normally `http://127.0.0.1:5173`).

```sh
npm test
npm run build
npm run preview
```

`npm test` runs focused Vitest and Testing Library behavioral tests.
`npm run build` type-checks the application and tests, then writes the production
site to `dist/`. `npm run preview` serves that build locally. These commands do
not deploy the site. GitHub Actions is configured to run tests and the build on
pushes and pull requests; configuration is not evidence of a hosted run.

## Originality and media rights

Video-IQ must use original code, branding, and visual assets. It must not copy
Plex proprietary code, logos, artwork, or interface assets, and is not affiliated
with Plex.

The three bundled 16-second, 640x360 clips were generated specifically for
Video-IQ with procedural FFmpeg drawing filters, without third-party footage,
audio, or artwork. They illustrate periodic motion, a traveling sine wave, and
additive color. They are silent illustrations rather than complete narrated
lessons or recordings of physical experiments. The interface artwork uses
original CSS and SVG geometry, with system-font fallbacks and no external asset
requests.

[Media attribution and CC0 dedication](public/media/ATTRIBUTION.txt) cover the
sample clips only, not a license for the entire application source.

Any future videos, thumbnails, or other assets must be original, public-domain,
or licensed for the intended use and redistribution. Verify permissions, record
sources and licenses, and retain required attribution and notices. Public
availability alone is not permission to reuse an asset.

## Prototype limits and next steps

This is a small sample library, not a production streaming product. It has no
authentication, uploads, transcoding, server-side library management, cloud sync,
or external-service integrations. The local profile label does not represent
a signed-in user. Browser H.264 support is required for these clips.

1. Review the library, search, playback, and resume interactions with learners.
2. Expand the educational content only after checking its accuracy and rights.
3. Decide whether a larger product needs a backend or cross-device progress
   before designing those capabilities.
4. Confirm hosted CI and any deployment separately from local validation.
