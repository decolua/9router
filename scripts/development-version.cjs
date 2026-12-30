const stableTag = /^(?:development\/)?v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

module.exports = function developmentVersion(branch, tags) {
  const type = /^(feat|fix|cleanup|hotfix)\/.+/.exec(branch)?.[1];
  if (!type) return null;

  const [major, minor, patch] = tags.reduce((max, tag) => {
    const match = stableTag.exec(tag);
    if (!match) return max;
    const version = match.slice(1).map(BigInt);
    const index = version.findIndex((part, i) => part !== max[i]);
    return index >= 0 && version[index] > max[index] ? version : max;
  }, [0n, 0n, 0n]);
  return type === 'feat' ? `${major}.${minor + 1n}.0` : `${major}.${minor}.${patch + 1n}`;
};
