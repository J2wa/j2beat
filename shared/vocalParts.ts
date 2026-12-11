// Recognize descriptions and legacy "-sounding" labels without transferring
// a qualifier between different vocal roles or different timeline sections.
const gender = '(?:female|male)(?:[ -]sounding)?';
const role = 'lead|backing|background|harmony|rap|spoken';
const noun = 'vocals?|voices?|singers?|vocalists?';
const qualified = new RegExp(
  `\\b(${gender})(?:\\s+(?:and|&)\\s+(${gender}))?\\s+(?:(${role})\\s+)?(?:${noun})\\b`, 'gi',
);
const generic = new RegExp(`^(?:(${role})\\s+)?(?:${noun})$`, 'i');
const roleFirst = new RegExp(`\\b(${role})\\s+(?:${noun})\\s+(?:is|are|sounds?|are sung by|is sung by)\\s+(?:a |clearly )?(${gender})\\b`, 'gi');
const uncertain = /\b(?:no|not|without|possibly|perhaps|maybe|could be|unclear if|or)\s+(?:(?:any|a|the)\s+)?$/i;

function vocalRole(value = ''): string {
  const part = value.toLowerCase().replace(/^background$/, 'backing');
  return part ? part + ' vocals' : 'vocals';
}

function statedParts(text: string) {
  const parts = new Map<string, string>();
  for (const match of text.matchAll(qualified)) {
    if (uncertain.test(text.slice(0, match.index))) continue;
    const roleName = vocalRole(match[3]);
    for (const voice of [match[1], match[2]]) {
      if (!voice) continue;
      const prefix = /^female/i.test(voice) ? 'Female' : 'Male';
      parts.set(prefix + ' ' + roleName, roleName);
    }
  }
  for (const match of text.matchAll(roleFirst)) {
    if (uncertain.test(text.slice(0, match.index))) continue;
    const roleName = vocalRole(match[1]);
    const prefix = /^female/i.test(match[2]) ? 'Female' : 'Male';
    parts.set(prefix + ' ' + roleName, roleName);
  }
  return parts;
}

export function vocalInstrumentTags(description: string, instruments: string): string {
  const tags = instruments.split(',').map(tag => tag.trim()).filter(Boolean);
  const parts = statedParts(description);
  const qualifiedTags = new Set<string>();
  for (const tag of tags) {
    const match = tag.match(qualified);
    if (match?.[0] !== tag) continue;
    qualifiedTags.add(tag);
    for (const [label, roleName] of statedParts(tag)) parts.set(label, roleName);
  }
  if (!parts.size) return instruments;
  // Descriptions may say "female singer" while a tag already names her role.
  for (const label of parts.keys()) {
    if (parts.get(label) !== 'vocals') parts.delete(label.replace(/ .*/, ' vocals'));
  }
  const roles = new Set(parts.values());
  const taggedRoles = new Set(tags.map(tag => generic.exec(tag)?.[1]).filter(Boolean));
  // A single stated voice and a single tagged role identify the same part.
  if (parts.size === 1 && roles.has('vocals') && taggedRoles.size === 1) {
    const label = [...parts.keys()][0];
    const roleName = vocalRole([...taggedRoles][0]);
    parts.clear();
    parts.set(label.replace(/vocals$/, roleName), roleName);
    roles.add(roleName);
  }
  const result = tags.filter(tag => {
    if (qualifiedTags.has(tag)) return false;
    const match = generic.exec(tag);
    return !match || (Boolean(match[1]) && !roles.has(vocalRole(match[1])));
  });
  return [...result, ...parts.keys()].join(', ');
}

export function describesVocalTag(description: string, tag: string): boolean {
  const parts = statedParts(tag);
  if (!parts.size) return false;
  const described = statedParts(description);
  const describedRoles = new Set(described.values());
  return [...parts].every(([label, roleName]) => described.has(label) ||
    (described.size === 1 && described.has(label.replace(/ .*/, ' vocals'))) ||
    // Preserve an explicitly tagged role when its contribution is described
    // generically. A different explicitly described voice is separate evidence.
    (!describedRoles.has(roleName) && description.toLowerCase().includes(roleName)));
}
