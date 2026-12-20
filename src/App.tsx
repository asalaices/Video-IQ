import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Catalog, type Media } from './api';
import { formatTime } from './library';

function Poster({ media }: { media: Media }) {
  return <div className={`poster ${media.kind.toLowerCase()}`} aria-hidden="true"><div className="poster-lines" /><span className="poster-type">{media.demo ? 'DEMO STUDY' : media.kind.toUpperCase()}</span><span className="poster-glyph">{media.title.slice(0, 1).toUpperCase()}</span><span className="poster-name">{media.title}</span><span className="poster-format">{media.extension.slice(1).toUpperCase()}</span></div>;
}

function MediaDetail({ media, onClose, onSaved }: { media: Media; onClose: () => void; onSaved: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState('');
  const [progressError, setProgressError] = useState('');
  const initial = useRef(media);
  const queue = useRef(Promise.resolve(true));
  const lastSaved = useRef(-1);
  const [saving, setSaving] = useState(false);

  function save(element: HTMLVideoElement, force = false) {
    if (!Number.isFinite(element.duration) || element.duration <= 0 || !Number.isFinite(element.currentTime)) return queue.current;
    const seconds = Math.min(element.currentTime, element.duration);
    if (!force && Math.abs(seconds - lastSaved.current) < 2) return queue.current;
    lastSaved.current = seconds;
    const data = { seconds, duration: element.duration, completed: element.ended || seconds >= element.duration };
    queue.current = queue.current.then(async () => {
      try {
        await api(`/api/media/${media.id}/progress`, 'PUT', data);
        setProgressError('');
        return true;
      } catch (failure) {
        lastSaved.current = -1;
        setProgressError(`Watch progress was not saved: ${failure instanceof Error ? failure.message : String(failure)}`);
        return false;
      }
    });
    return queue.current;
  }
  async function close() {
    setSaving(true);
    if (video.current) { video.current.pause(); await save(video.current, true); }
    if (!await queue.current) { setSaving(false); return; }
    dialog.current?.close();
    onSaved();
    onClose();
  }

  return <dialog className="media-dialog" aria-labelledby="detail-title" ref={(element) => { dialog.current = element; if (element && !element.open) element.showModal(); }} onCancel={(event) => { event.preventDefault(); if (!saving) void close(); }}>
    <div className="detail-bar"><span>{media.library_name} / {media.demo ? 'Optional demo' : 'Local media'}</span><button autoFocus disabled={saving} aria-label="Close details" onClick={() => void close()}>{saving ? 'Saving...' : 'Close'} &times;</button></div>
    {playing ? <video ref={video} controls autoPlay playsInline preload="metadata" src={`/api/media/${media.id}/stream`} aria-label={`${media.title} video`}
      onLoadedMetadata={(event) => { const saved = initial.current; if (saved.seconds && !saved.completed && Number.isFinite(event.currentTarget.duration)) event.currentTarget.currentTime = Math.min(saved.seconds, Math.max(0, event.currentTarget.duration - .1)); }}
      onTimeUpdate={(event) => { void save(event.currentTarget); }}
      onPause={(event) => { void save(event.currentTarget, true); }}
      onEnded={(event) => { void save(event.currentTarget, true); }}
      onError={() => setPlaybackError('This file could not be played. Its codec may not be supported by your browser, or the file may have moved. Rescan the library; transcoding is not available.')} />
      : <div className="detail-hero"><Poster media={media} /><div><p className="eyebrow">{media.kind} / {media.extension.slice(1).toUpperCase()}</p><h2 id="detail-title">{media.title}</h2><p className="detail-path">{media.relative_path}</p><p>{(media.bytes / 1024 / 1024).toFixed(1)} MB &middot; {media.completed ? 'Watched' : media.seconds ? `Resume at ${formatTime(media.seconds)}` : 'Not watched yet'}</p>{media.supported ? <button className="primary-button" onClick={() => setPlaying(true)}>{media.completed ? 'Play again' : media.seconds ? 'Resume playback' : 'Play media'} <span aria-hidden="true">&#9654;</span></button> : <p role="alert" className="notice">Catalog only: {media.extension.toUpperCase()} is not enabled for direct browser playback. No transcoding is available.</p>}</div></div>}
    {playing && <h2 id="detail-title">{media.title}</h2>}
    {playbackError && <p role="alert" className="notice">{playbackError}</p>}
    {progressError && <div role="alert" className="notice">{progressError} <button className="text-button" onClick={() => { dialog.current?.close(); onClose(); }}>Close without saving</button></div>}
    <p className="detail-note">Playback is direct from your configured local folder. MP4/M4V, WebM and OGV containers are eligible; actual playback depends on the codecs supported by your browser.</p>
    {media.demo === 1 && <a href="/media/ATTRIBUTION.txt" target="_blank" rel="noreferrer">Original demo media &amp; CC0 credits</a>}
  </dialog>;
}

function Settings({ catalog, mutate, busy }: { catalog: Catalog; mutate: (path: string, method: string, data: unknown) => Promise<boolean>; busy: boolean }) {
  const [serverName, setServerName] = useState(catalog.settings.serverName);
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [kind, setKind] = useState('Movies');
  async function add(event: FormEvent) {
    event.preventDefault();
    if (await mutate('/api/libraries', 'POST', { name, path, kind })) { setName(''); setPath(''); }
  }
  return <section className="settings-page">
    <div className="settings-heading"><p className="eyebrow">LOCAL SERVER / CONFIGURATION</p><h1>Make it your library.</h1><p>Point Video-IQ at your media folders. Your files stay where they are.</p></div>
    <form className="settings-panel server-settings" onSubmit={(event) => { event.preventDefault(); void mutate('/api/settings', 'PUT', { serverName }); }}><h2>Server identity</h2><label>Server name<input required maxLength={120} value={serverName} onChange={(event) => setServerName(event.target.value)} /></label><button disabled={busy} className="secondary-button">Save settings</button><p>Single-user, loopback-only server. Configuration, catalog and progress are stored in SQLite on this machine.</p><p className="folder-path">Database: {catalog.settings.databasePath}</p></form>
    <form className="settings-panel" onSubmit={(event) => void add(event)}><h2>Add a media library</h2><p>Use an absolute path on the machine running the server, not a browser upload. Subfolders are scanned automatically; symbolic links are skipped.</p><div className="form-grid"><label>Library name<input required maxLength={120} placeholder="My movies" value={name} onChange={(event) => setName(event.target.value)} /></label><label>Library type<select value={kind} onChange={(event) => setKind(event.target.value)}><option>Movies</option><option>Shows</option><option>Videos</option></select></label></div><label>Folder path<input required placeholder="/absolute/path/to/media" value={path} onChange={(event) => setPath(event.target.value)} /></label><button disabled={busy} className="primary-button">{busy ? 'Working...' : 'Add library & scan'}</button></form>
    <section className="settings-panel"><h2>Configured libraries</h2>{catalog.libraries.length === 0 && <p>No folders configured yet.</p>}{catalog.libraries.map((library) => <div className="configured-library" key={library.id}><div><h3>{library.name} {library.demo && <span className="demo-badge">DEMO</span>}</h3><p className="folder-path">{library.path}</p><p>{library.kind} &middot; {catalog.media.filter((item) => item.library_id === library.id).length} files &middot; <strong>{library.scan_status}</strong>{library.scanned_at && ` · Last scan ${new Date(library.scanned_at).toLocaleString()}`}</p>{library.errors.length > 0 && <ul className="scan-errors" aria-label={`${library.name} scan errors`}>{library.errors.map((error, index) => <li key={index}>{error}</li>)}</ul>}</div><div className="library-actions"><button disabled={busy || library.scan_status === 'scanning'} className="secondary-button" onClick={() => void mutate(`/api/libraries/${library.id}/scan`, 'POST', {})}>{library.scan_status === 'scanning' ? 'Scanning...' : 'Rescan'}</button><button disabled={busy || library.scan_status === 'scanning'} className="text-button" onClick={() => void mutate(`/api/libraries/${library.id}`, 'DELETE', {})}>Remove catalog</button></div></div>)}<p>Removing a library deletes its catalog and saved progress, never the files in the folder. To change a folder, remove its catalog and add the new path.</p></section>
    <section className="settings-panel demo-panel"><div><h2>Optional sample library</h2><p>Three original visual studies for testing playback. Demo mode is off by default and is not your configured media collection.</p></div><button disabled={busy || catalog.libraries.some((library) => library.demo && library.scan_status === 'scanning')} className="secondary-button" onClick={() => void mutate('/api/demo', 'POST', { enabled: !catalog.libraries.some((library) => library.demo) })}>{catalog.libraries.some((library) => library.demo) ? 'Remove demo' : 'Enable optional demo'}</button></section>
  </section>;
}

export default function App() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState('home');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Media | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  async function refresh() {
    try { setCatalog(await api<Catalog>('/api/state')); setError(''); }
    catch (failure) { setError(`Cannot load the local server: ${failure instanceof Error ? failure.message : String(failure)}. Start npm run server and retry.`); }
  }
  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    if (!catalog?.libraries.some((library) => library.scan_status === 'scanning')) return;
    const timer = setTimeout(() => void refresh(), 700);
    return () => clearTimeout(timer);
  }, [catalog]);
  async function mutate(path: string, method: string, data: unknown) {
    setBusy(true); setError(''); setMessage('');
    try { setCatalog(await api<Catalog>(path, method, data)); setMessage('Saved to SQLite. Scans update the catalog when finished.'); return true; }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return false; }
    finally { setBusy(false); }
  }
  function open(media: Media, element: HTMLButtonElement) { opener.current = element; setSelected(media); }
  function navigate(next: string) { setView(next); setQuery(''); setMessage(''); }
  const libraries = catalog?.libraries ?? [];
  const items = catalog?.media ?? [];
  const continuing = items.filter((item) => item.seconds && !item.completed);
  const currentLibrary = libraries.find((library) => library.id === view);
  const title = view === 'continue' ? 'Continue watching' : currentLibrary?.name ?? 'Your media, all together.';
  const filtered = items.filter((item) => (view === 'continue' ? !!item.seconds && !item.completed : view === 'home' || item.library_id === view) &&
    `${item.title} ${item.library_name} ${item.relative_path}`.toLowerCase().includes(query.trim().toLowerCase()));
  const scanning = libraries.some((library) => library.scan_status === 'scanning');
  const scanErrors = libraries.some((library) => library.errors.length > 0);

  function cards(media: Media[]) {
    return <div className="media-grid">{media.map((item) => <article className="media-card" key={item.id}><button aria-label={`Open ${item.title}`} onClick={(event) => open(item, event.currentTarget)}><Poster media={item} /><h3>{item.title}</h3><p>{item.demo ? 'Optional demo' : item.library_name} &middot; {item.extension.slice(1).toUpperCase()}</p><span className="media-status">{!item.supported ? 'Catalog only · unsupported playback' : item.completed ? 'Watched · replay' : item.seconds ? `Resume at ${formatTime(item.seconds)}` : 'Ready for direct play'}</span></button>{item.duration && <progress aria-label={`${item.title} watch progress`} value={item.completed ? item.duration : item.seconds ?? 0} max={item.duration} />}</article>)}</div>;
  }
  return <div className="app-shell">
    <aside className="sidebar"><a className="brand" href="/" aria-label="Video-IQ home"><span className="brand-mark" aria-hidden="true">V</span>Video<span>IQ</span></a><div className="server-identity"><span className="online-dot" />{catalog?.settings.serverName ?? 'Connecting to server'}</div><p className="sidebar-label">YOUR SPACE</p><nav aria-label="Main navigation"><button className={view === 'home' ? 'nav-item active' : 'nav-item'} onClick={() => navigate('home')} aria-pressed={view === 'home'}><span aria-hidden="true">&#9638;</span> Home</button><button className={view === 'continue' ? 'nav-item active' : 'nav-item'} onClick={() => navigate('continue')} aria-pressed={view === 'continue'}><span aria-hidden="true">&#9654;</span> Continue watching</button></nav><p className="sidebar-label">LIBRARIES <span>{libraries.length}</span></p><nav aria-label="Media libraries">{libraries.map((library) => <button key={library.id} className={view === library.id ? 'nav-item active' : 'nav-item'} onClick={() => navigate(library.id)} aria-pressed={view === library.id}><span aria-hidden="true">&#9641;</span>{library.name}{library.demo && <small>DEMO</small>}</button>)}<button className="nav-item add-library" onClick={() => navigate('settings')}><span aria-hidden="true">+</span> Add library</button></nav><div className="sidebar-bottom"><button className={view === 'settings' ? 'nav-item active' : 'nav-item'} onClick={() => navigate('settings')} aria-pressed={view === 'settings'}><span aria-hidden="true">&#9881;</span> Settings</button><p>LOCAL SERVER &middot; SQLITE<br />Your files. Your collection.</p></div></aside>
    <main><header className="topbar"><span>{view === 'settings' ? 'Server settings' : 'Media library'}</span><label className="search"><span aria-hidden="true">&#9906;</span><input type="search" aria-label="Search media" placeholder="Search your library..." value={query} disabled={view === 'settings'} onChange={(event) => setQuery(event.target.value)} /></label><span className="local-badge">LOCAL <i /></span></header>
      {error && <div role="alert" className="notice">{error} <button className="text-button" onClick={() => void refresh()}>Retry connection</button></div>}
      {message && <p role="status" className="success-message">{message}</p>}
      {!catalog && !error && <p className="loading" role="status">Connecting to your local media server...</p>}
      {catalog && (view === 'settings' ? <Settings catalog={catalog} mutate={mutate} busy={busy} /> : <>
        <section className="welcome"><div><p className="eyebrow">{currentLibrary ? `${currentLibrary.kind.toUpperCase()} LIBRARY` : 'WELCOME TO VIDEO-IQ'}</p><h1>{title}</h1><p>{currentLibrary?.demo ? 'Optional demo collection — not a configured personal library.' : 'Browse your collection. Find a favorite. Pick up where you left off.'}</p></div><div className="library-summary"><strong>{items.length}</strong><span>media files<br />{libraries.filter((library) => !library.demo).length} configured libraries</span></div></section>
        {(scanning || scanErrors) && <div className="scan-banner" role="status">{scanning ? 'Scanning configured folders. The catalog will update automatically.' : 'Some library scans reported errors.'}<button className="text-button" onClick={() => navigate('settings')}>View scan details</button></div>}
        {libraries.length === 0 ? <section className="setup-empty"><div className="setup-symbol" aria-hidden="true">&#9641;</div><p className="eyebrow">YOUR COLLECTION STARTS HERE</p><h2>Bring your media home.</h2><p>Connect a folder of movies, shows or videos. Video-IQ catalogs the files and streams them directly from this machine.</p><button className="primary-button" onClick={() => navigate('settings')}>Configure your first library <span aria-hidden="true">&#8594;</span></button><small>No cloud accounts. No uploads. No demo enabled by default.</small></section> : <>
          {view === 'home' && !query && continuing.length > 0 && <section className="media-section"><div className="section-heading"><h2>Continue watching</h2><button className="text-button" onClick={() => navigate('continue')}>View all &rarr;</button></div>{cards(continuing.slice(0, 5))}</section>}
          <section className="media-section"><div className="section-heading"><h2>{query ? `Results for "${query}"` : view === 'home' ? 'All media' : 'In this collection'}</h2><span>{filtered.length} files</span></div>{cards(filtered)}{filtered.length === 0 && <div className="empty-state"><h3>{view === 'continue' ? 'Nothing to resume yet.' : 'No media found.'}</h3><p>{query ? 'Try a different title or filename.' : 'Add playable media to your folder and rescan in Settings. MP4, WebM and OGV are eligible for direct playback; other cataloged formats are labeled unsupported.'}</p></div>}</section>
        </>}
      </>)}
      <footer><strong>Video-IQ</strong><span>Original local media library &middot; Direct play, no transcoding</span><button className="text-button" onClick={() => navigate('settings')}>Server settings</button></footer>
    </main>
    {selected && <MediaDetail media={selected} onSaved={() => void refresh()} onClose={() => { setSelected(null); opener.current?.focus(); }} />}
  </div>;
}
