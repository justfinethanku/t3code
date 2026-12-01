const remotePriority = (name: string) =>
  ["origin", "gitlab", "upstream"].indexOf(name.toLowerCase());

export function gitLabBaseMark(config: string, remoteNames: Iterable<string>) {
  const legacy = new Map<string, string>();
  const base = new Map<string, string>();
  for (const line of config.split(/\r?\n/u)) {
    const match = /^remote\.(.+)\.glab-resolved(-base)? (\S+)$/u.exec(line);
    if (!match?.[1] || !match[3]) continue;
    (match[2] ? base : legacy).set(match[1], match[3]);
  }

  // glab checks marks in remote priority order and reads both generations of config.
  const names = [...remoteNames].sort(
    (left, right) => remotePriority(right) - remotePriority(left),
  );
  for (const remoteName of names) {
    const current = base.get(remoteName);
    const previous = legacy.get(remoteName);
    const value = current === "base" || current?.startsWith("base:") ? current : previous;
    if (!value || value.startsWith("head")) continue;
    return {
      remoteName,
      repository: value === "base" ? null : value.replace(/^base:/u, ""),
    };
  }
  return null;
}
