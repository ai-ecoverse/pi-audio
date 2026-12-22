import type { VoiceInfo } from '../models.ts';

const voicesByLanguage: Record<string, string> = {
  'en-US': 'Marin Gleam Meridian Delta Cinder',
  'ar-EG': 'Yomna Nader',
  'en-AU': 'Pearl Quartz Ripple',
  'en-GB': 'Halo Vesper',
  'en-IN': 'Aabha',
  'en-IE': 'Willow Stone',
  'pt-BR': 'Bossa Tempo',
  'en-PH': 'Beacon',
  'es-AR': 'Calandria Compás Hornero',
  'es-MX': 'Luciérnaga Destello',
  'es-ES': 'Senda Lino',
  de: 'Nuri Juni Flitz',
  fr: 'Brise Sillage',
  hi: 'Nira',
  ja: 'Harema Shida',
  ko: 'Noeul Sandeul',
  zh: 'Bailin Tanyang',
  tr: 'Yaz Orkun',
};

export const voices: VoiceInfo[] = Object.entries(voicesByLanguage).flatMap(([language, names]) =>
  names.split(' ').map((name) => ({
    id: name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(),
    name,
    languages: [language],
  }))
);
