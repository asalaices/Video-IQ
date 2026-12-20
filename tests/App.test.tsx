import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { STORAGE_KEY } from '../src/progress';

function setPlayback(video: HTMLVideoElement, seconds: number, duration = 16) {
  Object.defineProperty(video, 'duration', { configurable: true, value: duration });
  video.currentTime = seconds;
}

describe('learning library', () => {
  it('searches titles, descriptions and topics, combines filters, and recovers from no results', async () => {
    const user = userEvent.setup();
    render(<App />);
    const search = screen.getByRole('searchbox', { name: 'Search studies' });
    await user.type(search, '  SINE ');
    expect(screen.getByRole('button', { name: 'Watch Meet the sine wave' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Watch When light adds up' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Design' }));
    expect(screen.getByText('No studies found.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Explore all studies' }));
    expect(screen.getByRole('button', { name: 'Watch When light adds up' })).toBeInTheDocument();
    await user.type(search, 'circular');
    expect(screen.getByRole('button', { name: 'Watch The rhythm of an orbit' })).toBeInTheDocument();
  });

  it('opens the selected clip, persists progress, restores it after remount and marks completion', async () => {
    const user = userEvent.setup();
    const first = render(<App />);
    await user.click(screen.getByRole('button', { name: 'Watch Meet the sine wave' }));
    const dialog = screen.getByRole('dialog', { name: 'Meet the sine wave' });
    const video = within(dialog).getByLabelText<HTMLVideoElement>('Meet the sine wave video');
    expect(video).toHaveAttribute('src', '/media/wave.mp4');
    setPlayback(video, 6);
    fireEvent.timeUpdate(video);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({
      wave: { seconds: 6, duration: 16, completed: false },
    });
    await user.click(within(dialog).getByRole('button', { name: 'Close player' }));
    expect(screen.getByRole('button', { name: 'Resume Meet the sine wave' })).toHaveFocus();
    first.unmount();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Continue learning' }));
    expect(screen.queryByRole('button', { name: 'Watch The rhythm of an orbit' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Resume Meet the sine wave' }));
    const resumed = screen.getByLabelText<HTMLVideoElement>('Meet the sine wave video');
    setPlayback(resumed, 0);
    fireEvent.loadedMetadata(resumed);
    expect(resumed.currentTime).toBe(6);
    setPlayback(resumed, 16);
    fireEvent.ended(resumed);
    await user.click(screen.getByRole('button', { name: 'Close player' }));
    expect(screen.getByText('Nothing to resume here yet.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Discover' }));
    await user.click(screen.getByRole('button', { name: 'Replay Meet the sine wave' }));
    const replay = screen.getByLabelText<HTMLVideoElement>('Meet the sine wave video');
    setPlayback(replay, 0);
    fireEvent.loadedMetadata(replay);
    expect(replay.currentTime).toBe(0);
  });

  it('shows storage errors without preventing playback and handles malformed saved data', async () => {
    const user = userEvent.setup();
    localStorage.setItem(STORAGE_KEY, '{"wave":{"seconds":-1}}');
    render(<App />);
    expect(screen.getByRole('alert')).toHaveTextContent('Saved progress could not be read');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });
    await user.click(screen.getByRole('button', { name: 'Watch When light adds up' }));
    const video = screen.getByLabelText<HTMLVideoElement>('When light adds up video');
    setPlayback(video, 3);
    fireEvent.timeUpdate(video);
    expect(screen.getByText(/Progress could not be saved on this device/)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.error(video);
    expect(screen.getByText(/This clip could not be loaded/)).toBeInTheDocument();
  });

  it('does not save unknown media duration and saves the last position on Escape', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Watch The rhythm of an orbit' }));
    const video = screen.getByLabelText<HTMLVideoElement>('The rhythm of an orbit video');
    setPlayback(video, 2, Number.NaN);
    fireEvent.timeUpdate(video);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    setPlayback(video, 4);
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { bubbles: false, cancelable: true }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).orbit.seconds).toBe(4);
    expect(screen.getByRole('button', { name: 'Resume The rhythm of an orbit' })).toHaveFocus();
  });
});
