export interface Lesson {
  id: string;
  title: string;
  category: string;
  description: string;
  takeaway: string;
  source: string;
  motif: 'orbit' | 'wave' | 'color';
  duration: number;
}

export const lessons: Lesson[] = [
  {
    id: 'orbit',
    title: 'The rhythm of an orbit',
    category: 'Space',
    description: 'Follow a moving point around a circular path. A short visual introduction to periodic motion.',
    takeaway: 'Periodic motion repeats after a fixed interval. This illustration uses a circular path at constant speed; real planetary orbits are elliptical.',
    source: '/media/orbit.mp4',
    motif: 'orbit',
    duration: 16,
  },
  {
    id: 'wave',
    title: 'Meet the sine wave',
    category: 'Mathematics',
    description: 'Watch a smooth wave travel across the screen and discover the shape behind repeating patterns.',
    takeaway: 'A sine wave has a repeating peak and trough. Amplitude describes its height, while wavelength is the distance between adjacent peaks.',
    source: '/media/wave.mp4',
    motif: 'wave',
    duration: 16,
  },
  {
    id: 'color',
    title: 'When light adds up',
    category: 'Design',
    description: 'Explore overlapping red, green, and blue light in an original additive-color study.',
    takeaway: 'In additive color, red, green, and blue light combine. Equal full-intensity amounts make white; red plus green makes yellow.',
    source: '/media/color.mp4',
    motif: 'color',
    duration: 16,
  },
];

export function formatTime(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}
