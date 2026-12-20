import { describe, expect, it } from 'vitest';
import { readProgress, STORAGE_KEY, writeProgress } from '../src/progress';

describe('saved progress boundaries', () => {
  it('round-trips progress without replacing unrelated device data', () => {
    localStorage.setItem('another-app', 'keep me');
    const progress = { orbit: { seconds: 3.2, duration: 16, completed: false } };
    writeProgress(localStorage, progress);
    expect(readProgress(localStorage)).toEqual(progress);
    expect(localStorage.getItem('another-app')).toBe('keep me');
  });

  it.each(['null', '[]', 'false', '{', '{"orbit":{"seconds":18,"duration":16,"completed":false}}',
    '{"orbit":{"seconds":0,"duration":0,"completed":false}}',
    '{"orbit":{"seconds":"3","duration":16,"completed":false}}'])('rejects corrupt storage: %s', (raw) => {
    localStorage.setItem(STORAGE_KEY, raw);
    expect(() => readProgress(localStorage)).toThrow();
  });
});
