// Compare the numeric core first. A stable version supersedes its prereleases.
export function versionParts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
  if (!match) throw new Error('Invalid release version ' + version);
  const parts = [...match.slice(1, 4), ...(match[4]?.split('.') ?? [])];
  if (parts.some((part) => /^0\d+$/.test(part))) throw new Error('Invalid release version ' + version);
  return parts;
}

export function newer(next, previous) {
  for (let i = 0; i < Math.max(next.length, previous.length); i++) {
    const a = next[i], b = previous[i];
    if (a === b) continue;
    if (a === undefined || b === undefined) return i === 3 ? a === undefined : b === undefined;
    const numericA = /^\d+$/.test(a), numericB = /^\d+$/.test(b);
    if (numericA !== numericB) return numericB;
    return numericA ? BigInt(a) > BigInt(b) : a > b;
  }
  return false;
}
