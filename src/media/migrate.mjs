import { audioDefaults } from './audio.mjs';

export function migrateMedia(file) {
  if (!file) return false;
  const voice = file.voice || file.socialV2?.voice;
  const media = file.media ?? {};
  const order = media.kinds?.video?.transformers;
  const named = Array.isArray(order) && order.includes('ffmpeg');
  if (!voice && !media.derive && media.audio?.defaultVolume === undefined && !named && !media.transformers?.ffmpeg) return false;
  const settings = { ...file.socialV2?.voice, ...file.voice };
  file.media = media;
  if (voice) {
    media.audio ??= {};
    for (const key of Object.keys(audioDefaults)) if (settings[key] !== undefined) media.audio[key] ??= settings[key];
    delete file.voice;
    if (file.socialV2) delete file.socialV2.voice;
  }
  file.plugins ??= {};
  file.plugins.plugins ??= {};
  const entry = file.plugins.plugins['media-av'] ??= {};
  const config = entry.config ??= {};
  const frames = media.derive?.frames ?? media.transformers?.ffmpeg;
  const toolPath = media.derive?.ffmpegPath || settings.ffmpegPath;
  if (toolPath) config.toolPath ??= toolPath;
  if (frames?.count != null) config.frameCount ??= frames.count;
  if (frames?.width != null) config.frameWidth ??= frames.width;
  const volume = media.audio?.defaultVolume ?? settings.defaultVolume;
  if (volume != null) config.volume ??= Math.round(Number(volume) * 100);
  if (named) media.kinds.video.transformers = order.map(id => id === 'ffmpeg' ? 'media-av.frames' : id);
  delete media.derive;
  delete media.audio?.defaultVolume;
  delete media.transformers?.ffmpeg;
  return true;
}
