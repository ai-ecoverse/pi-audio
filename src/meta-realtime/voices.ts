import type { VoiceInfo } from '../models.ts';

const voicesByLanguage: Record<string, string> = {
  'en-US':
    'jade album almanac amber anchor anthem apricot aspen autumn balloon banner barometer basalt basket bay bell bicycle birch blanket blues brass bronze brush cabin canoe canyon cape cello ceramic chess citrus clarinet clay clef cliff clock coast coat cobalt coffee concerto copper crimson crown cup cymbal dawn daylight denim desert diamond dome drum dusk easel emerald evergreen felt fern fireplace flagpole flare flint flute forest fort fountain frost garden gate glider gold groove grove guitar hammock harp haven haze hazel hearth heather hill holly honeycomb ink iris iron island ivy jazz kettle ladder lake landmark lantern laurel leaf leather legend letter linden linen lyric mandolin marina medal medley melody meridian merino midnight molecule moon moss mountain mural nebula nickel nocturne north oak oasis ocean olive opal orbit orchid palette peak pearl pen pendulum piano pillar planet plateau poppy prairie puzzle quartz rain rapids reef rhythm ridge river rowan ruler sail sand sapphire satellite saxophone sienna silk silver skyline snow solstice sonata spire stamp star station statue steel stone summer sun tambourine teal tent terrace thistle thunder tide timber tower trail truck tuba tugboat tulip turbine tweed valley velvet vinyl violin wagon walnut waltz wave whistle wind winter wool zenith',
  'zh-CN': 'bonfire chamomile facet lounge seashore summit sunrise',
  'fr-FR': 'cedar cove flannel redwood slate snowfall',
  'de-DE': 'bedrock canary canopy comet granite patio prism sage spruce',
  'hi-IN': 'atlas flash glacier lakeshore lighthouse nimbus rainfall ripple sequoia starlight',
  'it-IT': 'boulder moonlight',
  'ja-JP': 'andes cinder hawk lamp magnolia orchard pier podium robin spring swan',
  'ko-KR': 'bison cocoon crystal graphite hillside kite lakeside maple plume skateboard',
  'ms-MY': 'bolt chrome cobblestone cottage sunlight',
  'pt-BR': 'alloy aquamarine bluebird breeze countryside courtyard elm sandstone scooter',
  'pt-PT': 'clover fieldstone firework fjord marble mint riverbank tangerine woodland',
  'es-MX': 'dove monument quill skylark',
  'es-ES': 'cirrus cornerstone gravel juniper rocket seaside shelter sunshine',
};

export const voices: VoiceInfo[] = Object.entries(voicesByLanguage).flatMap(([language, names]) =>
  names.split(' ').map((name) => ({
    id: name,
    name,
    languages: [language],
  }))
);
