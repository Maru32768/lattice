interface Track {
  lastY: number;
  anchorY: number;
  dir: -1 | 0 | 1;
}

export function startTrack(y: number): Track {
  return { lastY: y, anchorY: y, dir: 0 };
}

export function scrollBarStep(track: Track, y: number, { restoring, blocked }: { restoring: boolean; blocked: boolean }): { track: Track; visible?: boolean } {
  if (restoring) {
    return { track: startTrack(y) };
  }
  if (y <= 8) {
    return { track: startTrack(y), visible: true };
  }
  if (blocked) {
    return { track: startTrack(y) };
  }
  const dir = y > track.lastY ? 1 : y < track.lastY ? -1 : track.dir;
  const anchorY = dir === track.dir ? track.anchorY : track.lastY;
  if (dir > 0 && y > 48 && y - anchorY > 16) {
    return { track: { lastY: y, anchorY: y, dir }, visible: false };
  }
  if (dir < 0 && anchorY - y > 12) {
    return { track: { lastY: y, anchorY: y, dir }, visible: true };
  }
  return { track: { lastY: y, anchorY, dir } };
}
