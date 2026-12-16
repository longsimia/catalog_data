'use strict';

// Both project editors serialize their data as a JSON assignment. Never
// execute the project's JavaScript to discover image references.
function parseProjectData(text) {
  const match = /^\s*(?:\/\*[\s\S]*?\*\/\s*)?window\.(galleryAlbum|SITE)\s*=\s*/.exec(text);
  if (!match) return null;
  const start = match[0].length;
  if (text[start] !== '{') return null;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return { type: match[1], data: JSON.parse(text.slice(start, i + 1)) }; }
      catch { return null; }
    }
  }
  return null;
}

const isImage = value => typeof value === 'string' && /\.(?:jpe?g|png|gif|webp|avif|bmp|svg)$/i.test(value);
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const asArray = value => Array.isArray(value) ? value : [];

// Match a collection by a unique, persistent identifier, never by a title
// shared by multiple entries. An old ID that disappeared is a deletion.
function uniquePairs(before, after, identity) {
  const a = new Map(), b = new Map();
  for (const [list, map] of [[asArray(before), a], [asArray(after), b]]) {
    list.forEach((value, index) => {
      const id = identity(value);
      if (id) map.set(id, map.has(id) ? -1 : index);
    });
  }
  return [...a].flatMap(([id, i]) => i >= 0 && b.has(id) && b.get(id) >= 0 ? [[i, b.get(id)]] : []);
}

function albumPairs(before, after, add) {
  const oldWorks = asArray(before.works), newWorks = asArray(after.works);
  for (const [i, j] of uniquePairs(oldWorks, newWorks, w => w?.id)) {
    const old = oldWorks[i], next = newWorks[j];
    const a = [old, ...asArray(old.pages)], b = [next, ...asArray(next.pages)];
    // Pages have no persistent IDs. First match unchanged original paths;
    // only infer a replacement when exactly one page at the same position
    // changed and the number of pages is unchanged.
    const pairs = uniquePairs(a, b, h => h?.src);
    const left = a.map((_, index) => index).filter(index => !pairs.some(([x]) => x === index));
    const right = b.map((_, index) => index).filter(index => !pairs.some(([, y]) => y === index));
    if (a.length === b.length && left.length === 1 && right.length === 1 && left[0] === right[0]) pairs.push([left[0], right[0]]);
    for (const [x, y] of pairs) {
      const from = a[x], to = b[y];
      add(from.src, to.src);
      add(from.large, to.large || to.src);
      // A card thumbnail can disappear when a page moves or a smaller image
      // no longer needs a separate thumbnail. Preserve the underlying image.
      add(from.thumb, to.thumb || to.thumb1 || to.large || to.src);
      add(from.thumb1, to.thumb1 || to.thumb || to.large || to.src);
    }
  }
  add(before.favicon, after.favicon);
  const oldTabs = asArray(before.tabs), newTabs = asArray(after.tabs);
  function addTabThumb(old, next, key) {
    const oldWork = String(old[key + 'For'] || '').split('|')[0];
    const newWork = String(next[key + 'For'] || '').split('|')[0];
    if (!oldWork || !newWork || oldWork === newWork) add(old[key], next[key]);
  }
  for (const [i, j] of uniquePairs(oldTabs, newTabs, t => t?.id)) {
    const a = oldTabs[i], b = newTabs[j];
    addTabThumb(a, b, 'subAllCoverThumb');
    const oldSubs = asArray(a.subs), newSubs = asArray(b.subs);
    for (const [x, y] of uniquePairs(oldSubs, newSubs, t => t?.id)) addTabThumb(oldSubs[x], newSubs[y], 'coverThumb');
  }
}

// Character data has IDs for characters/pairs and user-defined labels for
// many nested sections. Do not infer identity from ordinal position when a
// named entry has been removed or renamed.
function characterIdentity(value) {
  if (!isObject(value)) return '';
  for (const field of ['id', 'label', 'name', 'title', 'caption']) {
    if (typeof value[field] === 'string' && value[field].trim()) return `${field}:${value[field]}`;
  }
  return '';
}

const characterImageFields = new Set(['image', 'thumb', 'cover', 'file', 'standing', 'favicon', 'portraits']);

function characterPairs(before, after, add) {
  function walk(a, b, field) {
    if (typeof a === 'string' && typeof b === 'string') {
      if (characterImageFields.has(field)) add(a, b);
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const pairs = uniquePairs(a, b, characterIdentity);
      // Match unchanged rows, which also disambiguates repeated labels when
      // only one of those rows changed.
      const usedA = new Set(pairs.map(([i]) => i)), usedB = new Set(pairs.map(([, j]) => j));
      const left = a.map((_, i) => i).filter(i => !usedA.has(i));
      const right = b.map((_, j) => j).filter(j => !usedB.has(j));
      for (const [i, j] of uniquePairs(left.map(i => a[i]), right.map(j => b[j]), v => JSON.stringify(v))) {
        const x = left[i], y = right[j];
        pairs.push([x, y]); usedA.add(x); usedB.add(y);
      }
      const unmatchedA = left.filter(i => !usedA.has(i)), unmatchedB = right.filter(j => !usedB.has(j));
      for (const [i, j] of uniquePairs(unmatchedA.map(i => a[i]), unmatchedB.map(j => b[j]), characterIdentity)) {
        const x = unmatchedA[i], y = unmatchedB[j];
        pairs.push([x, y]); usedA.add(x); usedB.add(y);
      }
      // Allow a single anonymous slot replacement only when the rest of the
      // array is accounted for.
      const remainingA = unmatchedA.filter(i => !usedA.has(i)), remainingB = unmatchedB.filter(j => !usedB.has(j));
      if (a.length === b.length && remainingA.length === 1 && remainingB.length === 1 && remainingA[0] === remainingB[0] &&
          !characterIdentity(a[remainingA[0]]) && !characterIdentity(b[remainingB[0]])) {
        pairs.push([remainingA[0], remainingB[0]]);
      }
      for (const [i, j] of pairs) walk(a[i], b[j], field);
      return;
    }
    if (isObject(a) && isObject(b)) {
      for (const key of Object.keys(a)) if (Object.hasOwn(b, key)) walk(a[key], b[key], key);
    }
  }
  walk(before, after, '');
}

function replacementPaths(before, after, previousPaths, nextPaths) {
  const candidates = new Map();
  if (!before || !after || before.type !== after.type) return candidates;
  function add(old, next) {
    if (!isImage(old) || !isImage(next) || old === next || !previousPaths.has(old) || nextPaths.has(old) || !nextPaths.has(next)) return;
    if (!candidates.has(old)) candidates.set(old, new Set());
    candidates.get(old).add(next);
  }
  if (before.type === 'galleryAlbum') albumPairs(before.data, after.data, add);
  else if (before.type === 'SITE') characterPairs(before.data, after.data, add);
  return new Map([...candidates].flatMap(([old, values]) => values.size === 1 ? [[old, values.values().next().value]] : []));
}

function reconcilePreviewReferences(item, prefix, previousPaths, nextPaths, before, after) {
  const replacements = replacementPaths(before, after, previousPaths, nextPaths);
  const resolve = key => {
    if (typeof key !== 'string' || !key.startsWith(prefix)) return key;
    const relative = key.slice(prefix.length);
    if (nextPaths.has(relative)) return key;
    const replacement = replacements.get(relative);
    return replacement ? prefix + replacement : null;
  };
  const oldKeys = asArray(item.previewKeys);
  const keys = [...new Set(oldKeys.map(resolve).filter(Boolean))];
  const cover = resolve(item.coverKey);
  const coverRemoved = Boolean(item.coverKey) && !cover;
  if (keys.length !== oldKeys.length || keys.some((key, i) => key !== oldKeys[i])) item.previewKeys = keys;
  if (cover !== item.coverKey) item.coverKey = cover || keys[0] || null;
  if (coverRemoved && !item.coverKey) item.coverUrl = item.coverUrl || asArray(item.previewUrls)[0] || null;
  return item;
}

module.exports = { parseProjectData, reconcilePreviewReferences };
