import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import type { Catalog, Media } from '../src/api';

const first: Media = { id: 'a'.repeat(64), library_id: 'library-1', library_name: 'Family movies', relative_path: 'First.Film.mp4', title: 'First Film', kind: 'Movies', demo: 0, extension: '.mp4', bytes: 20000, supported: 1, seconds: null, duration: null, completed: null };
const unsupported: Media = { ...first, id: 'b'.repeat(64), title: 'Archive', relative_path: 'Archive.mkv', extension: '.mkv', supported: 0 };
let saved: Catalog;
let failProgress = false;
let failState = false;
function configured() {
  saved.libraries = [{ id: 'library-1', name: 'Family movies', kind: 'Movies', path: '/media/films', demo: false, scan_status: 'ready', scanned_at: null, errors: [] }];
  saved.media = [{ ...first }, { ...unsupported }];
}
beforeEach(() => {
  saved = { settings: { serverName: 'My Video-IQ', databasePath: '/runtime/video-iq.sqlite' }, libraries: [], media: [] };
  failProgress = false; failState = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const data = init?.body ? JSON.parse(String(init.body)) : {};
    if (url === '/api/state' && failState) return new Response(JSON.stringify({ error: 'Server unavailable' }), { status: 503 });
    if (url === '/api/settings') saved.settings.serverName = data.serverName;
    if (url === '/api/libraries') configured();
    if (url.endsWith('/scan')) { saved.libraries[0].scan_status = 'ready'; saved.libraries[0].errors = []; }
    if (url.endsWith('/progress')) {
      if (failProgress) return new Response(JSON.stringify({ error: 'Disk unavailable' }), { status: 500 });
      const item = saved.media.find((media) => url.includes(media.id));
      if (!item) throw new Error('Unknown fixture media');
      Object.assign(item, data, { completed: data.completed ? 1 : 0 });
      return new Response(JSON.stringify({ saved: true }));
    }
    return new Response(JSON.stringify(saved));
  }));
});
async function home() { await screen.findByRole('heading', { name: 'Your media, all together.' }); }
function playback(video: HTMLVideoElement, seconds: number) {
  Object.defineProperty(video, 'duration', { configurable: true, value: 16 });
  video.currentTime = seconds;
}
describe('configured local media UI', () => {
  it('starts with real setup, configures a folder through the backend and saves server settings', async () => {
    const user = userEvent.setup();
    render(<App />); await home();
    expect(screen.getByText('Bring your media home.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open / })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Configure your first library/ }));
    await user.clear(screen.getByLabelText('Server name'));
    await user.type(screen.getByLabelText('Server name'), 'Living room');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Living room');
    await user.type(screen.getByLabelText('Library name'), 'Family movies');
    await user.type(screen.getByLabelText('Folder path'), '/media/films');
    await user.click(screen.getByRole('button', { name: 'Add library & scan' }));
    await screen.findByRole('heading', { name: 'Family movies' });
    expect(fetch).toHaveBeenCalledWith('/api/libraries', expect.objectContaining({ body: JSON.stringify({ name: 'Family movies', path: '/media/films', kind: 'Movies' }) }));
    await user.click(screen.getByRole('button', { name: 'Home' }));
    expect(screen.getByRole('button', { name: 'Open First Film' })).toBeInTheDocument();
  });
  it('searches catalog filenames and shows unsupported playback honestly', async () => {
    const user = userEvent.setup();
    configured(); render(<App />); await home();
    await user.type(screen.getByRole('searchbox', { name: 'Search media' }), 'ARCHIVE');
    expect(screen.queryByRole('button', { name: 'Open First Film' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open Archive' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Catalog only');
    expect(screen.queryByRole('button', { name: 'Play media' })).not.toBeInTheDocument();
  });
  it('persists progress through the API and resumes after reload, with completion and focus return', async () => {
    const user = userEvent.setup();
    configured(); const firstRender = render(<App />); await home();
    await user.click(screen.getByRole('button', { name: 'Open First Film' }));
    await user.click(screen.getByRole('button', { name: /Play media/ }));
    const video = screen.getByLabelText<HTMLVideoElement>('First Film video');
    expect(video).toHaveAttribute('src', `/api/media/${first.id}/stream`);
    playback(video, 6); fireEvent.timeUpdate(video);
    await waitFor(() => expect(saved.media[0].seconds).toBe(6));
    await user.click(screen.getByRole('button', { name: /Close details/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getAllByRole('button', { name: 'Open First Film' }).some((button) => button === document.activeElement)).toBe(true);
    firstRender.unmount(); render(<App />); await home();
    await user.click(screen.getByRole('button', { name: 'Continue watching' }));
    await user.click(screen.getByRole('button', { name: 'Open First Film' }));
    await user.click(screen.getByRole('button', { name: /Resume playback/ }));
    const resumed = screen.getByLabelText<HTMLVideoElement>('First Film video');
    playback(resumed, 0); fireEvent.loadedMetadata(resumed);
    expect(resumed.currentTime).toBe(6);
    playback(resumed, 16); fireEvent.ended(resumed);
    await user.click(screen.getByRole('button', { name: /Close details/ }));
    await screen.findByText('Nothing to resume yet.');
    expect(saved.media[0].completed).toBe(1);
  });
  it('keeps failed progress saves visible and reports decoder errors', async () => {
    const user = userEvent.setup();
    configured(); failProgress = true;
    render(<App />); await home();
    await user.click(screen.getByRole('button', { name: 'Open First Film' }));
    await user.click(screen.getByRole('button', { name: /Play media/ }));
    const video = screen.getByLabelText<HTMLVideoElement>('First Film video');
    playback(video, 5); fireEvent.timeUpdate(video);
    await screen.findByText(/Watch progress was not saved/);
    fireEvent.error(video);
    expect(screen.getByText(/This file could not be played/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Close details/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Close details/ })).not.toBeDisabled());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close without saving' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
  it('surfaces scan errors with rescan controls and retries unavailable backend', async () => {
    const user = userEvent.setup();
    configured(); saved.libraries[0].scan_status = 'errors'; saved.libraries[0].errors = ['Cannot read library folder'];
    failState = true; render(<App />);
    await screen.findByRole('alert');
    failState = false;
    await user.click(screen.getByRole('button', { name: 'Retry connection' }));
    await home();
    await user.click(screen.getByRole('button', { name: 'View scan details' }));
    expect(screen.getByText('Cannot read library folder')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rescan' }));
    await waitFor(() => expect(screen.queryByText('Cannot read library folder')).not.toBeInTheDocument());
  });
});
