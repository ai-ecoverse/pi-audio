import type { VoiceInfo } from '../models.ts';

const names =
  'Eve Ara Rex Sal Leo Altair Atlas Aurora Carina Castor Celeste Cosmo Helios Helix Iris Kepler Liora Lumen Luna Lux Naksh Orion Perseus Rigel Sirius Ursa Zagan Zenith';

export const voices: VoiceInfo[] = names
  .split(' ')
  .map((name) => ({ id: name.toLowerCase(), name }));
