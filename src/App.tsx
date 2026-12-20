import { useRef, useState } from 'react';
import { formatTime, lessons, type Lesson } from './library';
import { readProgress, writeProgress, type Progress } from './progress';

function Artwork({ lesson, large = false }: { lesson: Lesson; large?: boolean }) {
  return (
    <div className={`artwork ${lesson.motif} ${large ? 'large' : ''}`} aria-hidden="true">
      <div className="art-grid" />
      {lesson.motif === 'orbit' && <><div className="orbit-ring" /><div className="sun" /><div className="planet" /></>}
      {lesson.motif === 'wave' && <svg viewBox="0 0 400 180"><path d="M-20 90 C30 -20 70 -20 120 90 S210 200 260 90 S350 -20 400 90 S490 200 540 90" /></svg>}
      {lesson.motif === 'color' && <><div className="light red" /><div className="light green" /><div className="light blue" /></>}
      <span className="art-label">{lesson.category} / Visual study</span>
    </div>
  );
}

function Player({ lesson, saved, onProgress, onClose }: {
  lesson: Lesson;
  saved: Progress[string] | undefined;
  onProgress: (id: string, seconds: number, duration: number, completed: boolean) => void;
  onClose: () => void;
}) {
  const initial = useRef(saved);
  const [error, setError] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  function save(element: HTMLVideoElement, completed = false) {
    if (Number.isFinite(element.duration) && element.duration > 0 && Number.isFinite(element.currentTime)) {
      onProgress(lesson.id, Math.min(element.currentTime, element.duration), element.duration,
        completed || element.currentTime >= element.duration);
    }
  }

  function closePlayer() {
    if (video.current) {
      save(video.current, video.current.ended);
      video.current.pause();
    }
    dialog.current?.close();
    onClose();
  }

  return (
    <dialog className="player-dialog" aria-labelledby="player-title"
      ref={(element) => { dialog.current = element; if (element && !element.open) element.showModal(); }}
      onCancel={(event) => { event.preventDefault(); closePlayer(); }}>
      <div className="player-heading">
        <span className="eyebrow">NOW LEARNING / {lesson.category}</span>
        <button autoFocus className="icon-button" aria-label="Close player"
          onClick={closePlayer}>Close <span aria-hidden="true">&times;</span></button>
      </div>
      <h2 id="player-title">{lesson.title}</h2>
      <video ref={video} controls playsInline preload="metadata" src={lesson.source}
        aria-label={`${lesson.title} video`}
        onLoadedMetadata={(event) => {
          const element = event.currentTarget;
          const previous = initial.current;
          if (previous && !previous.completed && Number.isFinite(element.duration)) {
            element.currentTime = Math.min(previous.seconds, Math.max(0, element.duration - 0.1));
          }
        }}
        onTimeUpdate={(event) => save(event.currentTarget, event.currentTarget.ended)}
        onPause={(event) => save(event.currentTarget, event.currentTarget.ended)}
        onEnded={(event) => save(event.currentTarget, true)}
        onError={() => setError(true)} />
      {error && <p role="alert">This clip could not be loaded. Check that the bundled media is available, then close and reopen the player to retry.</p>}
      <p className="takeaway-label">THE IDEA TO TAKE WITH YOU</p>
      <p className="takeaway">{lesson.takeaway}</p>
      <p className="media-credit">Original Video-IQ visual study. Silent, illustrative sample clip. <a href="/media/ATTRIBUTION.txt" target="_blank" rel="noreferrer">Media attribution</a></p>
    </dialog>
  );
}

export default function App() {
  const [initial] = useState<{ progress: Progress; error: string }>(() => {
    try { return { progress: readProgress(window.localStorage), error: '' }; }
    catch { return { progress: {}, error: 'Saved progress could not be read. Previous watch positions are unavailable; new progress will be saved if device storage permits.' }; }
  });
  const [progress, setProgress] = useState<Progress>(initial.progress);
  const [storageError, setStorageError] = useState(initial.error);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('All topics');
  const [view, setView] = useState('library');
  const [selected, setSelected] = useState<Lesson | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const hero = lessons[0];
  const categories = ['All topics', ...new Set(lessons.map((lesson) => lesson.category))];
  const visible = lessons.filter((lesson) => {
    const matches = `${lesson.title} ${lesson.category} ${lesson.description}`.toLowerCase().includes(query.trim().toLowerCase());
    const saved = progress[lesson.id];
    return matches && (category === 'All topics' || category === lesson.category) &&
      (view !== 'continue' || (saved && saved.seconds > 0 && !saved.completed));
  });
  const watched = lessons.filter((lesson) => progress[lesson.id]?.completed).length;

  function open(lesson: Lesson, button: HTMLButtonElement) {
    opener.current = button;
    setSelected(lesson);
  }
  function close() {
    setSelected(null);
    opener.current?.focus();
  }
  function save(id: string, seconds: number, duration: number, completed: boolean) {
    const next = { ...progress, [id]: { seconds, duration, completed } };
    setProgress(next);
    try { writeProgress(window.localStorage, next); setStorageError(''); }
    catch { setStorageError('Progress could not be saved on this device. You can keep watching, but progress may be lost when you leave.'); }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="/" aria-label="Video-IQ home"><span className="brand-mark" aria-hidden="true">v.</span>Video<span>IQ</span></a>
        <p className="sidebar-label">YOUR LEARNING SPACE</p>
        <nav aria-label="Library">
          <button className={view === 'library' ? 'nav-item active' : 'nav-item'} aria-pressed={view === 'library'} onClick={() => setView('library')}><span aria-hidden="true">&#9638;</span> Discover</button>
          <button className={view === 'continue' ? 'nav-item active' : 'nav-item'} aria-pressed={view === 'continue'} onClick={() => setView('continue')}><span aria-hidden="true">&#9654;</span> Continue learning</button>
        </nav>
        <div className="sidebar-note"><span className="note-symbol" aria-hidden="true">+</span><h3>A little, every day.</h3><p>Big ideas start with small moments of curiosity.</p></div>
        <div className="profile"><span className="avatar" aria-hidden="true">Y</span><div>You, the curious one<small>Local learning profile</small></div></div>
      </aside>
      <main>
        <header className="topbar"><span className="breadcrumb">Your library <span>/</span> {view === 'library' ? 'Discover' : 'Continue learning'}</span><span className="prototype-badge">PROTOTYPE <i /></span></header>
        <section className="welcome">
          <div><p className="eyebrow">MAKE ROOM FOR A NEW IDEA</p><h1>A little more curious.</h1><p>A small collection of big ideas. Pick a topic and press play.</p></div>
          <div className="learning-count"><strong>{String(watched).padStart(2, '0')}<span> / 03</span></strong><small>studies completed</small></div>
        </section>
        {storageError && <p className="notice" role="alert">{storageError}</p>}
        {view === 'library' && <section className="feature" aria-label="Featured study">
          <div className="feature-copy"><p className="eyebrow">THE SPOTLIGHT / SPACE</p><h2>Small orbit.<br />Big perspective.</h2><p>Some ideas are easier to see than explain.<br />Start with a little motion.</p><button className="primary-button" onClick={(event) => open(hero, event.currentTarget)}><span aria-hidden="true">&#9654;</span> {progress[hero.id]?.seconds && !progress[hero.id]?.completed ? 'Resume study' : 'Watch the study'}<span className="button-time">0:16</span></button><small className="feature-footnote">Original visual study &middot; No sound needed</small></div>
          <Artwork lesson={hero} large />
        </section>}
        <section className="collection" aria-labelledby="collection-title">
          <div className="collection-heading"><div><p className="eyebrow">FOLLOW YOUR CURIOSITY</p><h2 id="collection-title">{view === 'library' ? 'Explore the collection' : 'Pick up where you left off'}</h2></div><span className="result-count">{visible.length} {visible.length === 1 ? 'study' : 'studies'}</span></div>
          <div className="collection-tools"><div className="topics" aria-label="Filter by topic">{categories.map((topic) => <button key={topic} aria-pressed={category === topic} className={category === topic ? 'topic selected' : 'topic'} onClick={() => setCategory(topic)}>{topic}</button>)}</div><label className="search"><span aria-hidden="true">&#9906;</span><input type="search" placeholder="Find your next idea..." aria-label="Search studies" value={query} onChange={(event) => setQuery(event.target.value)} /></label></div>
          <div className="lesson-grid">{visible.map((lesson) => {
            const saved = progress[lesson.id];
            const percent = saved ? Math.min(100, Math.round(saved.seconds / saved.duration * 100)) : 0;
            return <article className="lesson-card" key={lesson.id}><button className="card-action" aria-label={`${saved?.completed ? 'Replay' : saved?.seconds ? 'Resume' : 'Watch'} ${lesson.title}`} onClick={(event) => open(lesson, event.currentTarget)}><div className="card-art"><Artwork lesson={lesson} /><span className="duration">{formatTime(lesson.duration)}</span><span className="play-indicator" aria-hidden="true">&#9654;</span></div><div className="card-copy"><span className="category">{lesson.category}</span><h3>{lesson.title}</h3><p>{lesson.description}</p><div className="card-footer"><span>{saved?.completed ? 'Completed - watch again' : saved?.seconds ? `Resume at ${formatTime(saved.seconds)}` : 'A fresh perspective'}</span><span aria-hidden="true">&#8599;</span></div></div></button>{saved && <progress aria-label={`${lesson.title} watch progress`} value={saved.completed ? 100 : percent} max={100} />}</article>;
          })}</div>
          {visible.length === 0 && <div className="empty-state"><h3>{view === 'continue' ? 'Nothing to resume here yet.' : 'No studies found.'}</h3><p>{view === 'continue' ? 'Watch part of a study, then return here. Try another topic or search if you already started one.' : 'Try a different title or choose All topics.'}</p><button className="topic" onClick={() => { setQuery(''); setCategory('All topics'); setView('library'); }}>Explore all studies</button></div>}
        </section>
        <footer><span className="footer-brand">Video-IQ</span><span>Made for curious minds, not endless scrolling.</span><a href="/media/ATTRIBUTION.txt" target="_blank" rel="noreferrer">Original media &amp; credits</a></footer>
      </main>
      {selected && <Player key={selected.id} lesson={selected} saved={progress[selected.id]} onProgress={save} onClose={close} />}
    </div>
  );
}
