export const STORAGE_KEY = 'video-iq:progress:v1';

export interface WatchProgress {
  seconds: number;
  duration: number;
  completed: boolean;
}

export type Progress = Record<string, WatchProgress>;

export function readProgress(storage: Pick<Storage, 'getItem'>): Progress {
  const raw = storage.getItem(STORAGE_KEY);
  if (raw === null) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid saved progress');
  }
  const progress: Progress = {};
  for (const [id, value] of Object.entries(parsed)) {
    if (typeof value !== 'object' || value === null ||
        !('seconds' in value) || typeof value.seconds !== 'number' || !Number.isFinite(value.seconds) ||
        !('duration' in value) || typeof value.duration !== 'number' || !Number.isFinite(value.duration) ||
        !('completed' in value) || typeof value.completed !== 'boolean' ||
        value.seconds < 0 || value.duration <= 0 || value.seconds > value.duration) {
      throw new Error('Invalid saved progress');
    }
    progress[id] = { seconds: value.seconds, duration: value.duration, completed: value.completed };
  }
  return progress;
}

export function writeProgress(storage: Pick<Storage, 'setItem'>, progress: Progress): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(progress));
}
