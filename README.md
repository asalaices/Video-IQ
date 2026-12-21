# Video-IQ

Video-IQ is an original, single-user local media-library application inspired by
the **functionality** of media-library products. It uses a React/TypeScript UI
and a Node.js backend with a real SQLite database. It does not copy Plex code,
branding, artwork, or proprietary assets and is not affiliated with Plex.

## What works

- Configure a server name and Movies, Shows, or Videos libraries in Settings.
- Add an absolute folder path on the server machine and scan its subfolders.
- Persist configuration, file catalog, and watch progress in SQLite.
- Browse libraries from the sidebar and search titles, filenames, and libraries.
- Open media details and stream eligible local files with native video controls.
- Seek using HTTP byte ranges, resume playback after reload/restart, and browse
  Continue watching. Completed files can be replayed.
- See scan status, per-path errors, missing-file errors, and unsupported formats.
- Rescan libraries or remove their catalog without deleting source media.
- Enable a clearly labeled, optional original sample library in Settings.
  Demo mode is **off by default**, not a replacement for your configured library.

This is a working first slice, not a full Plex replacement. The normalized
catalog API supports movie/show/season/episode relationships, versions and parts;
the current browser UI still displays the compatible filename-based collection,
not season/version selection. Shows are not automatically parsed from filenames.
The backend now has bounded delivery sessions and optional H.264/AAC HLS remuxing;
the browser UI still uses the original direct-file player and does not select
delivery sessions. There is no metadata-provider lookup, artwork download,
thumbnail extraction, transcoding, authentication, multiuser support, remote access, or deployment.
Posters are original generated interface geometry, not extracted film artwork.

## Run the local application

Use **Node.js 24 or newer** and npm. Node's built-in `node:sqlite` supplies SQLite;
no separate database service, Python, or SQLite package is required. Some Node
versions print an experimental SQLite warning.

```sh
npm ci
npm run build
npm start
```

Open **http://127.0.0.1:3001**. The backend serves the production UI and API
together and always binds to loopback. `npm run preview` is an alias for the
same full local server, not a frontend-only preview.

For frontend development, run these in two terminals:

```sh
# Terminal 1: SQLite API and media server
npm run server

# Terminal 2: React development server, proxying /api to port 3001
npm run dev
```

Open the Vite URL (normally **http://127.0.0.1:5173**). Keep the backend on its
default port for this development proxy.

## Configure your real library

1. Open **Settings** or **Configure your first library**.
2. Choose a name and type, then enter an absolute media folder path on the
   machine running the server, for example `/absolute/path/to/Movies`.
3. Select **Add library & scan**. The UI shows scanning and automatically
   refreshes the catalog. Errors are listed under the library in Settings.
4. Browse the library, open a file, and choose **Play media** or **Resume playback**.
5. Use **Rescan** after adding, moving, or deleting files.

Only configured roots are scanned. Hidden entries and non-video files are
ignored. Symbolic links are skipped and reported; the filesystem root is not
accepted as a library. Scans are bounded to 10,000 entries and 32 nested levels.
On a scan with errors, existing catalog entries are retained rather than
silently deleted. A complete error-free scan removes missing catalog entries.
Missing files cannot be played even if retained in the catalog.

To change a folder, remove its catalog and add the new path. Removing a library
deletes that library's catalog and progress, **never its media files**.

## SQLite storage and settings

By default, the database is:

```text
~/.local/share/video-iq/video-iq.sqlite
```

Settings shows the actual database path. SQLite uses WAL mode, so companion
`-wal` and `-shm` files may exist while the server runs. Watch progress is written
through the API approximately every two playback seconds and on pause, end, or
closing details; it is not stored in browser localStorage. A failed save is
visible and offers an explicit close-without-saving action.

Override the runtime directory or production port when starting the server:

```sh
VIDEO_IQ_DATA_DIR=/absolute/path/to/runtime VIDEO_IQ_PORT=3002 npm start
```

The port must be 1–65535. Stop the server before backing up its database and
associated SQLite files. Protect the runtime directory with your normal local
filesystem permissions. The app is local-only but has no authentication;
other processes/users on the same machine may reach its loopback interface.
Do not expose it through a proxy, tunnel, or public network.

## Supported playback and honest limits

MP4/M4V, WebM, and OGV containers are eligible for direct browser playback.
**Actual codec support depends on your browser**; an MP4 containing an
unsupported codec will produce a visible playback error. H.264 MP4 is used for
the original test clips.

MKV, AVI, MOV, WMV, FLV, MPEG/MPG, and TS files are cataloged but explicitly
labeled **unsupported playback**. No transcoding is simulated or provided.
The stream API uses catalog IDs, checks file containment, rejects replaced
symbolic links, and supports single byte ranges (including suffix/open ranges),
HEAD, and unsatisfiable-range responses. Multiple ranges are rejected.

## Database upgrades and recovery

Startup applies ordered SQLite migrations using `PRAGMA user_version`.
Schema 1 adopts the original four-table catalog without reseeding existing
settings, library paths, media IDs or progress; schema 2 adds catalog/progress
query indexes. An empty database is initialized by the same migration path.
All pending steps run in a single transaction: a failed step rolls back the
schema and data, and startup reports the error instead of serving a partially
upgraded database. Schema 3 adds separate locations, metadata hierarchy, versions,
ordered parts, stream records and item-based watch state, mapping every legacy
media ID and watch position without deleting the old tables. Reopening schema 3
does not rerun those migrations. Schema 4 adds nullable probe capabilities and
preserves existing stream rows. Schema 5 persists playback session lifecycle and
probe source fingerprints. Reopening the current schema does not rerun
migrations. Databases from
a newer application schema are rejected; do not downgrade them in place.

Before upgrading a populated database, startup creates a consistent SQLite
snapshot alongside it named `video-iq.sqlite.pre-v5.<unique-id>.sqlite`.
This includes committed WAL-backed data. Snapshot failure blocks the upgrade.
Existing snapshots are never overwritten or automatically removed. A migration
failure reports the snapshot path; successful startup exposes it through the
local `/api/state` settings response for that run.

For recovery, stop **all** Video-IQ processes using the affected database.
Preserve the current database and its `-wal`/`-shm` companions before changing
anything. Copy the selected snapshot into a **new, empty runtime directory**
as `video-iq.sqlite`, then start with `VIDEO_IQ_DATA_DIR` pointing there.
Use the matching older application for the original schema, or the current
application to retry the transactional upgrade. Verify settings, catalog and
watch positions before switching runtime directories. Never mix old WAL/SHM
files with a restored snapshot or overwrite a database while a server is running.
Migration tests cover legacy preservation, injected rollback, future-version
rejection, idempotence and snapshot restore/re-upgrade.

## Normalized catalog API (VDEL3)

`GET /api/catalog` exposes local locations, metadata items, versions, ordered
parts, streams and item watch state. IDs are opaque; the original media ID is
retained as its part identity and remains usable through the existing stream API.
`POST /api/catalog` accepts JSON commands:

| `action` | Fields |
| --- | --- |
| `add-location` | `libraryId`, absolute `path` |
| `add-item` | `libraryId`, `type`, `title`; `parentId` and `ordinal` for season/episode |
| `add-version` | `itemId`, unique `label` |
| `attach-part` | existing `mediaId`, target `versionId`, nonnegative `ordinal` |
| `move-part` | existing `mediaId`, target `locationId`, relative `path` |

Additional locations are scanned on the next library rescan. Overlapping roots
are rejected as ambiguous. Items, versions and parts must remain in the same
library; seasons require a show parent, episodes require a season parent, and
sibling/part ordering must be unique. Stream rows reserve distinct video/audio/
subtitle indexes; actual probing and playback-track selection are separate work,
not claimed by the model itself.

For a known file move, move the file first, then call `move-part` **before**
rescanning. The new path must resolve to a regular nonsymlink file inside a
configured location in the same library. The operation preserves media/part/
item identity and watch state. Targets already cataloged under another identity
are rejected rather than silently merged. Unannounced moves are not guessed or
matched from filenames. `attach-part` provides explicit version/multipart
association, refusing occupied positions and conflicting watch states; it does
not automatically infer that two files are the same film.

## Optional bounded probing (VDEL4)

`POST /api/parts/<part-id>/probe` with an empty JSON object probes one authorized
catalog part using an already installed `ffprobe`. No tool is installed
automatically. It opens a validated local-file descriptor and passes an argument
array, without a shell, allowing only file/pipe protocols. Source media is never
rewritten. Successful results persist container, duration, bitrate and indexed
video/audio/subtitle capabilities, including codec, dimensions, language and
default/forced flags. Unknown fields remain `null`; bitmap/text/unknown subtitle
types are distinguished. Presence of a binary or a container extension alone
does not prove playback or transcoding support.

Defaults are a 15-second timeout and 1 MiB JSON output limit. Configure
`VIDEO_IQ_FFPROBE`, `VIDEO_IQ_PROBE_TIMEOUT_MS` (1–60000), and
`VIDEO_IQ_PROBE_MAX_BYTES` (1–8388608) when starting the server. Missing tools,
corrupt/unsupported media, malformed JSON, timeout and excessive output return
explicit errors and persist a non-ready probe status. Earlier stream evidence
is retained on failure, but its non-ready status must not be treated as a fresh
successful probe. Probing is manual through the API for now; automatic scan jobs,
client-capability negotiation and track-selection UI are separate work.

## Bounded delivery-session API (VDEL5)

Probe a part first, then `POST /api/sessions` with `partId`, optional nonnegative
`offset` in seconds, and `client` containing `containers`, `videoCodecs`,
`audioCodecs` string arrays and an `hls` boolean. For example, a client may declare
`{"containers":["mp4"],"videoCodecs":["h264"],"audioCodecs":["aac"],"hls":true}`.
Only declare capabilities that the actual client supports. Changed files and
probes from older schemas must be probed again before session creation.

The response contains an opaque `id`, `ownerToken`, mode and state. Send the token
in `X-Video-IQ-Owner` on every session request; do not log or share it. This is a
per-session capability, **not user authentication**. Session states are
`preparing`, `ready`, `playing`, `stopped`, `failed` and `expired`.

| Request under `/api/sessions/<id>` | Behavior |
| --- | --- |
| `GET` | Current state, mode and explicit failure |
| `POST /heartbeat` with `{"playing":true}` | Renew idle lease; ready becomes playing |
| `DELETE` | Cancel, reap the owned worker and remove its owned cache |
| `POST /replace` with `offset` and `client` | Stop old session and create a replacement for seeking |
| `GET`/`HEAD /stream` | Direct-play source with existing safe HTTP Range handling |
| `GET`/`HEAD /index.m3u8` or `/segment-000000.ts` | Ready, owned HLS output |

Known compatible MP4/M4V, WebM or OGV media uses direct play. A client needing HLS
can request direct stream for known H.264 video/AAC audio: installed FFmpeg
remuxes into MPEG-TS HLS without re-encoding. Output segments inherit the source
keyframe spacing. Other incompatible codecs select a transcode requirement but
return an explicit unavailable error: encoder profiles, subtitle handling and
authenticated adaptive transcoding belong to subsequent work. No FFmpeg install
or background host service is started automatically. Set `VIDEO_IQ_FFMPEG` to
an already installed binary when needed. Native browser HLS clients cannot add
these owner headers automatically; this API requires a header-capable client.

Defaults: two concurrent sessions, 15-second startup, 60-second idle lease,
two-hour lifetime, 256 MiB per-session output, 512 MiB aggregate owned output,
64 KiB worker log and 64 KiB manifest bounds. Override positive integer limits
using `VIDEO_IQ_STREAM_CONCURRENCY` (maximum 8), `VIDEO_IQ_STREAM_STARTUP_MS`,
`VIDEO_IQ_STREAM_IDLE_MS`, `VIDEO_IQ_STREAM_LIFETIME_MS`,
`VIDEO_IQ_STREAM_OUTPUT_BYTES`, `VIDEO_IQ_STREAM_CACHE_BYTES` and
`VIDEO_IQ_STREAM_LOG_BYTES`. Invalid/inconsistent limits reject startup.
Limits are monitored every 250 ms; temporary disk overshoot is possible between
checks. The cache is under `VIDEO_IQ_DATA_DIR/stream-cache`. Only directories
matching persisted sessions and their ownership markers are removed; foreign
entries are retained. Terminal history is retained for 24 hours, capped at
1,000 records with explicit admission refusal when full.

Cancellation, replacement, failure, expiry and shutdown stop/reap only owned
jobs. An IPC guardian terminates its FFmpeg process group if its server dies.
Restart marks previous active sessions failed and clears their owned cache;
it never revives old jobs or kills an unverified historical PID. Each HTTP Range
or HLS segment connection can close normally without cancelling playback;
clients must cancel explicitly or renew heartbeats, otherwise disconnect is
detected by idle expiry. Token-protected session APIs do not secure the existing
single-user catalog/legacy playback routes; do not expose this server remotely.

## Validation

```sh
npm test
npm run build
```

Tests use isolated temporary folders and SQLite databases. Behavioral coverage
includes restart persistence, configuration validation, recursive scans/errors,
catalog removal without deleting media, traversal/symlink boundaries, HTTP
Range/HEAD handling, optional demo mode, backend startup validation, and core
setup/search/player/progress UI flows. The build type-checks frontend, backend,
and tests. GitHub Actions runs these checks on pushes and pull requests;
configured CI is not proof of a hosted run.

## Original media and rights

The optional demo contains three original silent 16-second visual studies,
created with procedural FFmpeg drawing filters for Video-IQ, with no third-party
footage, music, logos, or artwork. [Attribution and CC0 dedication](public/media/ATTRIBUTION.txt)
apply to those clips only, not the entire application's source.

Only configure media you are authorized to access and use. Any future bundled
media or artwork must have verified permissions, source/license records, and
required attribution. Public availability alone is not permission to reuse it.
