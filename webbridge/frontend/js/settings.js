const read = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // private mode
  }
};

export function remember(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* private mode */ }
}
export { read as recall };

const QUALITY_KEY = 'chiaki-web.settings';
const QUALITY = { resolution: '720p', fps: 60, codec: 'h264', bitrate: 0 };

export function loadQuality() {
  try {
    const { resolution, fps, codec, bitrate } = { ...QUALITY, ...JSON.parse(read(QUALITY_KEY)) };
    return { resolution, fps, codec, bitrate };
  } catch {
    return { ...QUALITY };
  }
}

export function saveQuality(change) {
  remember(QUALITY_KEY, JSON.stringify({ ...loadQuality(), ...change }));
}
