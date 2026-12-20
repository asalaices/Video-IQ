// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { lessons } from '../src/library';

describe('bundled playable media', () => {
  it.each(lessons)('ships an MP4 with media data for $title', (lesson) => {
    const bytes = readFileSync(new URL(`../public${lesson.source}`, import.meta.url));
    expect(bytes.subarray(4, 8).toString()).toBe('ftyp');
    expect(bytes.includes(Buffer.from('moov'))).toBe(true);
    expect(bytes.includes(Buffer.from('mdat'))).toBe(true);
    expect(bytes.length).toBeGreaterThan(1000);
  });
});
