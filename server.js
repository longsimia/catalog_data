'use strict';
const express = require('express');
const multer  = require('multer');
const cors    = require('cors');
const path    = require('path');
const fs      = require('fs');
const os      = require('os');
const crypto  = require('crypto');
const zlib    = require('zlib');
const { TextDecoder } = require('util');
const { OAuth2Client } = require('google-auth-library');
const sharp   = require('sharp');
const iconv   = require('iconv-lite');
const WordExtractor = require('word-extractor');
const TxtFormat = require('./src/txt-format');
const { parseProjectData, reconcilePreviewReferences } = require('./src/ockit-preview-refs');
const { parseHubData, publicHubData, serializeHubData, publicHubLinks } = require('./src/txt-hub');

const app      = express();
const PORT     = process.env.PORT || 3000;
const ROOT     = __dirname;
const DEFAULT_DATA_DIR = path.join(os.homedir(), 'catalog_data');
const DATA     = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : DEFAULT_DATA_DIR;
const DEFAULT_INITIAL_ADMIN_USERNAME = 'admin';
const DEFAULT_INITIAL_ADMIN_PASSWORD = 'admin123456';
const BOOTSTRAP_ADMIN_USERNAME = String(process.env.BOOTSTRAP_ADMIN_USERNAME || '').trim();
const BOOTSTRAP_ADMIN_PASSWORD = String(process.env.BOOTSTRAP_ADMIN_PASSWORD || '');
const UPLOADS  = path.join(DATA, 'uploads');
const TEXT_HISTORY_DIR = path.join(DATA, 'text-history');
const TEXT_HISTORY_RETENTION_MS = 72 * 60 * 60 * 1000;
const TEXT_TOC_MAX_ENTRIES = 2000;
const TEXT_TOC_MAX_TEXT_LENGTH = 2000;
const TEXT_HISTORY_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const APP_TIME_ZONE = 'Asia/Taipei';
const DEFAULT_PUBLIC_SHARE_ORIGIN = 'https://share.rikastudio.com';
const OCKIT_EDITOR_ORIGIN = normalizeHttpOrigin(process.env.OCKIT_EDITOR_ORIGIN) || DEFAULT_PUBLIC_SHARE_ORIGIN;
const OCKIT_EDITOR_SHARE_TOKEN = 'ockitEd1';
// editor.html：相簿、角色頁編輯器；collection_editor.html：集中頁編輯器
const OCKIT_EDITOR_FILE = /^(?:collection_)?editor\.html$/i;
const THUMB_MAX_EDGE = 400;
const THUMB_QUALITY = 80;
const SCENARIO_LIGHTBOX_PREVIEW_MAX_EDGE = 1600;
const IMAGE_LIGHTBOX_PREVIEW_MAX_EDGE = 2048;
const LIGHTBOX_PREVIEW_QUALITY = 84;
const LIGHTBOX_PREVIEW_BACKFILL_DELAY_MS = 250;
const LIGHTBOX_PREVIEW_INTERACTIVE_PAUSE_MS = 1500;
const DOCX_PARSER_DEBUG = /^(?:1|true|yes|on)$/i.test(String(process.env.DOCX_PARSER_DEBUG || ''));
const PREVIEW_NOTO_FONT_LINKS = '<link rel="preconnect" href="https://fonts.googleapis.com">\n  <link href="https://fonts.googleapis.com/css2?family=Noto+Serif:wght@300;400;600;700&family=Noto+Serif+TC:wght@300;400;600;700&family=Noto+Serif+SC:wght@300;400;600;700&family=Noto+Serif+JP:wght@300;400;600;700&family=Noto+Serif+KR:wght@300;400;600;700&display=swap" rel="stylesheet">';
const PREVIEW_SERIF_FONT_STACK = 'Georgia,"Times New Roman","Noto Serif TC","Noto Serif SC","Noto Serif JP","Noto Serif KR","Noto Serif","Songti TC","PMingLiU",serif';
const DOCX_RUN_FALLBACK_SERIF_STACK = '"Noto Serif TC","Noto Serif SC","Noto Serif JP","Noto Serif KR","Noto Serif","Microsoft JhengHei","PingFang TC",serif';
const CAT_FILE = path.join(DATA, 'catalog.json');
const CFG_FILE = path.join(DATA, 'config.json');
const VALID_COLLECTION_MODES = new Set(['scenario', 'image']);
const ROLE_PERMISSION_KEYS = [
  'onlinePreview',
  'createPreviewShare',
  'downloadFiles',
  'uploadItems',
  'editCategories',
  'editTags',
  'editItemOrder',
  'editItemInfo',
  'editTxtAttachments',
  'deleteItems'
];
const DEFAULT_COLLECTIONS = [
  { key: 'scenario', label: '資料庫', mode: 'scenario' },
  { key: 'image', label: '圖庫', mode: 'image' }
];
const MANAGE_LOCK_TTL_MS = 45 * 1000;
const PREVIEW_SHARE_ACCESS_TTL_MS = 1000 * 60 * 60 * 12;
const managePageLocks = new Map();
const wordExtractor = new WordExtractor();

// 確保目錄存在
[DATA, UPLOADS].forEach(d => fs.mkdirSync(d, { recursive: true }));

const THUMB_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);

// ── 工具函式 ──────────────────────────────────────
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');

function normalizeHttpOrigin(raw = '') {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    return /^https?:$/.test(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

function normalizePublicShareSiteSlug(raw = '') {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .replace(/^-+|-+$/g, '');
}

function getDefaultInitialAuthUser() {
  return {
    id: 'default-admin',
    username: DEFAULT_INITIAL_ADMIN_USERNAME,
    passwordHash: sha256(DEFAULT_INITIAL_ADMIN_PASSWORD),
    role: 'owner'
  };
}

function getBootstrapAuthUser() {
  if (!BOOTSTRAP_ADMIN_USERNAME || !BOOTSTRAP_ADMIN_PASSWORD) return null;
  return {
    id: 'bootstrap-owner',
    username: BOOTSTRAP_ADMIN_USERNAME,
    passwordHash: sha256(BOOTSTRAP_ADMIN_PASSWORD),
    role: 'owner'
  };
}

function getActiveManagePageLock(collection = 'scenario') {
  const key = sanitizeCollectionKey(collection);
  const entry = managePageLocks.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    managePageLocks.delete(key);
    return null;
  }
  return entry;
}

function setManagePageLock(collection = 'scenario', payload = {}) {
  const key = sanitizeCollectionKey(collection);
  const entry = {
    ...payload,
    collection: key,
    updatedAt: Date.now(),
    expiresAt: Date.now() + MANAGE_LOCK_TTL_MS
  };
  managePageLocks.set(key, entry);
  return entry;
}

function clearManagePageLock(collection = 'scenario', sessionId = '') {
  const key = sanitizeCollectionKey(collection);
  const entry = getActiveManagePageLock(key);
  if (!entry) return false;
  if (sessionId && entry.sessionId !== sessionId) return false;
  managePageLocks.delete(key);
  return true;
}

function readJSON(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return def; }
}
function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function safeStatFsBytes(targetPath) {
  try {
    const stat = fs.statfsSync(targetPath);
    const blockSize = Number(stat.bsize || stat.frsize || 0);
    const totalBytes = Number(stat.blocks || 0) * blockSize;
    const freeBytes = Number(stat.bfree || 0) * blockSize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      totalBytes,
      freeBytes,
      usedBytes,
      usedPercent: totalBytes > 0 ? Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 1000) / 10)) : 0
    };
  } catch {
    return {
      totalBytes: 0,
      freeBytes: 0,
      usedBytes: 0,
      usedPercent: 0
    };
  }
}

function scanDirSize(absPath, visitFile) {
  if (!absPath || !fs.existsSync(absPath)) return 0;
  const stack = [absPath];
  let total = 0;
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) {
          stack.push(entryPath);
          continue;
        }
        if (!entry.isFile()) continue;
        const size = fs.statSync(entryPath).size;
        total += size;
        if (visitFile) visitFile(entryPath, size);
      } catch {}
    }
  }
  return total;
}

function getHostUsageSnapshot() {
  const volume = safeStatFsBytes(DATA);
  let uploadBytes = 0;
  let thumbBytes = 0;
  const uploadsBytes = scanDirSize(UPLOADS, (entryPath, size) => {
    const rel = path.relative(UPLOADS, entryPath).split(path.sep).join('/');
    if (
      rel.includes('/.thumbs/') || rel.startsWith('.thumbs/') ||
      rel.includes('/.previews/') || rel.startsWith('.previews/')
    ) thumbBytes += size;
    else uploadBytes += size;
  });

  let configBytes = 0;
  let otherDataBytes = 0;
  scanDirSize(DATA, (entryPath, size) => {
    const normalized = path.resolve(entryPath);
    if (normalized.startsWith(path.resolve(UPLOADS) + path.sep) || normalized === path.resolve(UPLOADS)) return;
    const rel = path.relative(DATA, entryPath).split(path.sep).join('/');
    const base = path.basename(entryPath);
    if (
      base === path.basename(CFG_FILE) ||
      base === path.basename(CAT_FILE) ||
      /^catalog-.*\.json$/i.test(base) ||
      /^trash(?:-.*)?\.json$/i.test(base) ||
      rel.startsWith('.update_state/')
    ) {
      configBytes += size;
    } else {
      otherDataBytes += size;
    }
  });

  const appBytes = uploadsBytes + configBytes + otherDataBytes;
  return {
    path: DATA,
    volume,
    app: {
      totalBytes: appBytes,
      uploadsBytes: uploadBytes,
      thumbsBytes: thumbBytes,
      configBytes,
      otherBytes: otherDataBytes
    }
  };
}

function decodeUploadFilename(name) {
  const raw = String(name || '');
  if (!raw) return '';
  if (!/[\u00C0-\u00FF]/.test(raw)) return raw;
  try {
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    if (/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(decoded)) return decoded;
    return decoded.includes('\uFFFD') ? raw : decoded;
  } catch {
    return raw;
  }
}

function normalizeDownloadFiles(item) {
  const list = Array.isArray(item.downloadFiles) ? item.downloadFiles : [];
  const normalized = list
    .filter(entry => entry && typeof entry.key === 'string' && entry.key.trim())
    .map(entry => ({
      key: entry.key,
      name: sanitizeDownloadName(decodeUploadFilename(entry.name || path.basename(entry.key)), path.basename(entry.key)),
      size: Number(entry.size) > 0 ? Number(entry.size) : undefined,
      relativePath: typeof entry.relativePath === 'string' && entry.relativePath.trim()
        ? entry.relativePath.trim().replace(/\\/g, '/')
        : undefined
    }));

  if (!normalized.length && item.downloadKey) {
    normalized.push({
      key: item.downloadKey,
      name: sanitizeDownloadName(decodeUploadFilename(item.downloadName || path.basename(item.downloadKey)), path.basename(item.downloadKey)),
      relativePath: path.basename(item.downloadKey)
    });
  }

  return normalized;
}

function normalizeDownloadFolderEntries(item) {
  const list = Array.isArray(item?.downloadFiles) ? item.downloadFiles : [];
  const normalized = [];
  const seen = new Set();
  list.forEach(entry => {
    if (!entry) return;
    const isFolder = entry.kind === 'folder' || (!entry.key && typeof entry.relativePath === 'string');
    if (!isFolder) return;
    const relativePath = normalizeRelativePath(entry.relativePath || entry.name || '', '');
    if (!relativePath || seen.has(relativePath)) return;
    seen.add(relativePath);
    normalized.push({
      kind: 'folder',
      name: path.posix.basename(relativePath),
      relativePath
    });
  });
  return normalized;
}

function normalizeDownloadEntries(item) {
  const fileMap = new Map(normalizeDownloadFiles(item).map(file => [`key:${file.key}`, file]));
  const folderMap = new Map(normalizeDownloadFolderEntries(item).map(folder => [`folder:${folder.relativePath}`, folder]));
  const ordered = [];
  const pushOrdered = (entry) => {
    if (!entry) return;
    const key = entry.kind === 'folder' ? `folder:${entry.relativePath}` : `key:${entry.key}`;
    if (ordered.some(current => (current.kind === 'folder' ? `folder:${current.relativePath}` : `key:${current.key}`) === key)) return;
    ordered.push(entry);
  };

  if (Array.isArray(item?.downloadFiles)) {
    item.downloadFiles.forEach(entry => {
      if (!entry) return;
      if (entry.kind === 'folder' || (!entry.key && typeof entry.relativePath === 'string')) {
        pushOrdered(folderMap.get(`folder:${normalizeRelativePath(entry.relativePath || entry.name || '', '')}`));
        return;
      }
      if (typeof entry.key === 'string' && entry.key.trim()) {
        pushOrdered(fileMap.get(`key:${entry.key}`));
      }
    });
  }

  normalizeDownloadFolderEntries(item).forEach(pushOrdered);
  normalizeDownloadFiles(item).forEach(pushOrdered);
  return ordered;
}

function listStoredItemFiles(collection = 'scenario', itemId = '') {
  const dir = collUploadDir(collection, itemId);
  if (!itemId || !fs.existsSync(dir)) return [];
  const results = [];
  const walk = (currentDir, relativeBase = '') => {
    let entries = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'))
      .forEach(entry => {
        if (!entry?.name || entry.name === '.thumbs' || entry.name === '.previews') return;
        const nextRelative = relativeBase ? `${relativeBase}/${entry.name}` : entry.name;
        const nextPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(nextPath, nextRelative);
          return;
        }
        if (!entry.isFile()) return;
        const normalizedRelative = normalizeRelativePath(nextRelative, entry.name);
        const storedKey = buildStoredKey(collection, itemId, normalizedRelative);
        let size;
        try {
          size = fs.statSync(nextPath).size;
        } catch {
          size = undefined;
        }
        results.push({
          key: storedKey,
          name: sanitizeDownloadName(decodeUploadFilename(path.posix.basename(normalizedRelative)), path.basename(normalizedRelative)),
          size,
          relativePath: normalizedRelative
        });
      });
  };
  walk(dir);
  return results;
}

function syncStoredItemFiles(item, collection = 'scenario', mode = 'scenario') {
  if (!item || !VALID_COLLECTION_MODES.has(mode) || !item.id) return item;
  const diskFiles = listStoredItemFiles(collection, item.id);
  const existingEntries = normalizeDownloadEntries(item);
  if (!diskFiles.length) {
    return existingEntries.length
      ? {
          ...item,
          downloadFiles: existingEntries,
          downloadName: item.downloadName || null
        }
      : item;
  }
  const existingFiles = normalizeDownloadFiles(item);
  const diskByRelativePath = new Map(
    diskFiles.map(file => [String(file.relativePath || file.key || '').replace(/\\/g, '/'), file])
  );
  const existingByRelativePath = new Map(
    existingFiles.map(file => [String(file.relativePath || file.key || '').replace(/\\/g, '/'), file])
  );
  const existingKeys = [...existingByRelativePath.keys()];
  const diskKeys = [...diskByRelativePath.keys()];
  const sameMembership = existingKeys.length === diskKeys.length
    && existingKeys.every(key => diskByRelativePath.has(key))
    && diskKeys.every(key => existingByRelativePath.has(key));

  const mergedFileByRelativePath = new Map(
    existingFiles.map(file => {
      const rel = String(file.relativePath || file.key || '').replace(/\\/g, '/');
      const diskFile = diskByRelativePath.get(rel);
      return [rel, diskFile ? { ...file, ...diskFile, relativePath: diskFile.relativePath || file.relativePath } : null];
    }).filter(([, value]) => !!value)
  );

  const mergedOrderedEntries = existingEntries
    .map(entry => {
      if (entry?.kind === 'folder') return entry;
      const rel = String(entry?.relativePath || entry?.key || '').replace(/\\/g, '/');
      return mergedFileByRelativePath.get(rel) || null;
    })
    .filter(Boolean);

  const extraDiskFiles = diskFiles.filter(file => {
    const rel = String(file.relativePath || file.key || '').replace(/\\/g, '/');
    return !existingByRelativePath.has(rel);
  });

  if (sameMembership && !extraDiskFiles.length) return {
    ...item,
    downloadFiles: mergedOrderedEntries,
    downloadName: item.downloadName || normalizeDownloadFiles({ downloadFiles: mergedOrderedEntries })[0]?.name || null
  };

  const nextEntries = [...mergedOrderedEntries, ...extraDiskFiles];
  const nextFiles = normalizeDownloadFiles({ downloadFiles: nextEntries });
  return {
    ...item,
    downloadKey: nextFiles.length === 1 && !normalizeDownloadFolderEntries({ downloadFiles: nextEntries }).length ? nextFiles[0].key : null,
    downloadName: nextFiles.length === 1 && !normalizeDownloadFolderEntries({ downloadFiles: nextEntries }).length
      ? nextFiles[0].name
      : `${sanitizeDownloadName(String(item.title || item.subtitle || 'download').replace(/\.zip$/i, ''), 'download')}.zip`,
    downloadFiles: nextEntries
  };
}

function getImageDownloadFiles(item = {}) {
  const downloadFileMap = new Map(normalizeDownloadFiles(item).map(file => [file.key, file]));
  const previewKeys = Array.isArray(item.previewKeys) ? item.previewKeys.filter(Boolean) : [];
  return previewKeys
    .map(key => ({
      key,
      name: sanitizeDownloadName(downloadFileMap.get(key)?.name || path.basename(key), path.basename(key)),
      relativePath: downloadFileMap.get(key)?.relativePath || downloadFileMap.get(key)?.name || path.basename(key),
      abs: path.join(UPLOADS, key)
    }))
    .filter(file => fs.existsSync(file.abs));
}

function getImageBundleFiles(item = {}) {
  const results = [];
  const seen = new Set();
  const push = file => {
    if (!file?.key || !file?.abs || seen.has(file.key) || !fs.existsSync(file.abs)) return;
    seen.add(file.key);
    results.push(file);
  };
  normalizeDownloadFiles(item).forEach(file => push({
    key: file.key,
    name: sanitizeDownloadName(file.name || path.basename(file.key), path.basename(file.key)),
    relativePath: file.relativePath || file.name || path.basename(file.key),
    abs: path.join(UPLOADS, file.key)
  }));
  getImageDownloadFiles(item).forEach(push);
  return results;
}

function getDownloadableFilesForItem(item = {}, mode = 'scenario') {
  if (mode === 'image') {
    return getImageBundleFiles(item).map((file, index) => ({
      index,
      key: file.key,
      name: sanitizeDownloadName(file.name || path.basename(file.key), path.basename(file.key)),
      relativePath: file.relativePath || path.basename(file.key),
      abs: file.abs
    }));
  }
  return normalizeDownloadFiles(item)
    .map((file, index) => ({
      index,
      key: file.key,
      name: sanitizeDownloadName(file.name || path.basename(file.key), path.basename(file.key)),
      relativePath: file.relativePath || path.basename(file.key),
      abs: path.join(UPLOADS, file.key)
    }))
    .filter(file => fs.existsSync(file.abs));
}

function getDownloadFolderPaths(item = {}) {
  return normalizeDownloadFolderEntries(item).map(entry => entry.relativePath).filter(Boolean);
}

function normalizeItemCategories(item) {
  if (Array.isArray(item.categories)) {
    return [...new Set(item.categories.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean))];
  }
  if (typeof item.category === 'string' && item.category.trim()) return [item.category.trim()];
  return [];
}

function normalizeCollectionMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return VALID_COLLECTION_MODES.has(mode) ? mode : 'scenario';
}

function normalizeCollectionLabel(value, mode = 'scenario') {
  const label = String(value || '').trim();
  if (label) return label;
  if (mode === 'image') return '圖庫';
  return '資料庫';
}

function makeCollectionKey(value, fallbackMode = 'scenario') {
  const raw = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (raw) return raw;
  return fallbackMode === 'scenario' ? 'scenario' : `${fallbackMode}-${Date.now().toString(36)}`;
}

function getDefaultCollectionsConfig() {
  return DEFAULT_COLLECTIONS.map(item => ({ ...item }));
}

function normalizeCollectionsConfig(rawCollections = []) {
  const source = Array.isArray(rawCollections) && rawCollections.length ? rawCollections : getDefaultCollectionsConfig();
  const list = [];
  const usedKeys = new Set();
  const scenarioSource = source.find(entry => String(entry?.key || '').trim().toLowerCase() === 'scenario')
    || source.find(entry => normalizeCollectionMode(entry?.mode) === 'scenario')
    || { key: 'scenario', label: '資料庫', mode: 'scenario', permission: 'public' };
  source.forEach(entry => {
    const rawKey = String(entry?.key || '').trim().toLowerCase();
    const requestedMode = normalizeCollectionMode(entry?.mode);
    const mode = rawKey === 'scenario'
      ? 'scenario'
      : requestedMode;
    const preferredKey = mode === 'scenario' && rawKey === 'scenario'
      ? 'scenario'
      : makeCollectionKey(entry?.key || entry?.label, mode);
    let key = preferredKey;
    let suffix = 2;
    while (usedKeys.has(key)) key = `${preferredKey}-${suffix++}`;
    usedKeys.add(key);
    list.push({
      key,
      label: normalizeCollectionLabel(entry?.label, mode),
      mode,
      permission: normalizeItemPermission(entry?.permission)
    });
  });
  if (!usedKeys.has('scenario')) {
    list.unshift({
      key: 'scenario',
      label: normalizeCollectionLabel(scenarioSource?.label, 'scenario'),
      mode: 'scenario',
      permission: normalizeItemPermission(scenarioSource?.permission)
    });
  }
  if (!list.length) list.push({ key: 'scenario', label: '資料庫', mode: 'scenario', permission: 'public' });
  return list;
}

function getCollectionsConfig(cfg = null) {
  if (cfg && Array.isArray(cfg.collections)) return normalizeCollectionsConfig(cfg.collections);
  const raw = readJSON(CFG_FILE, {});
  return normalizeCollectionsConfig(raw.collections);
}

function sanitizeCollectionKey(value, cfg = null) {
  const key = String(value || '').trim().toLowerCase();
  const collections = getCollectionsConfig(cfg);
  if (collections.some(item => item.key === key)) return key;
  return collections.find(item => item.key === 'scenario')?.key || (collections[0]?.key || 'scenario');
}

function getCollectionEntry(collection = 'scenario', cfg = null) {
  const collections = getCollectionsConfig(cfg);
  const key = sanitizeCollectionKey(collection, { collections });
  return collections.find(item => item.key === key) || collections[0] || { key: 'scenario', label: '資料庫', mode: 'scenario' };
}

function getCollectionConfig(collection = 'scenario', cfg = null) {
  const entry = getCollectionEntry(collection, cfg);
  const mode = normalizeCollectionMode(entry.mode);
  let catalogFile = CAT_FILE;
  if (entry.key === 'image') {
    catalogFile = path.join(DATA, 'catalog-image.json');
  } else if (entry.key !== 'scenario') {
    catalogFile = path.join(DATA, `catalog-${entry.key}.json`);
  }
  const label = normalizeCollectionLabel(entry.label, mode);
  return {
    key: entry.key,
    label,
    mode,
    permission: normalizeItemPermission(entry.permission),
    catalogFile,
    defaultSite: { title: label, subtitle: '', footer: `${label} · Powered by Oracle Cloud` }
  };
}

function isSubPath(target, root) {
  const rel = path.relative(root, target);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function deleteCollectionStorage(collectionKey, cfg = null) {
  const key = String(collectionKey || '').trim().toLowerCase();
  if (!key || key === 'scenario') return;
  const collCfg = getCollectionConfig(key, cfg);
  const catalogFile = path.resolve(collCfg.catalogFile);
  const uploadDir = path.resolve(path.join(UPLOADS, key));

  if (isSubPath(catalogFile, DATA) && fs.existsSync(catalogFile)) {
    fs.rmSync(catalogFile, { force: true });
  }
  if (isSubPath(uploadDir, UPLOADS) && fs.existsSync(uploadDir)) {
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
}

function canAccessCollectionByRole(collection, role = 'public', cfg = null) {
  const permission = normalizeItemPermission(getCollectionEntry(collection, cfg)?.permission);
  if (role === 'owner') return true;
  if (permission === 'public') return true;
  if (permission === 'authenticated') return role !== 'public';
  if (permission === 'owner_only') return false;
  if (permission.startsWith('role:')) return role === permission.slice(5);
  return false;
}

function ensureCollectionAccessOrNull(collection, role = 'public', cfg = null) {
  const resolvedCfg = cfg || readCfg();
  return canAccessCollectionByRole(collection, role, resolvedCfg)
    ? null
    : { error: '你沒有權限查看這個資料庫' };
}

function collFile(collection = 'scenario') {
  return getCollectionConfig(collection).catalogFile;
}

function trashFile(collection = 'scenario') {
  const key = sanitizeCollectionKey(collection);
  return key === 'scenario'
    ? path.join(DATA, 'trash.json')
    : path.join(DATA, `trash-${key}.json`);
}

function readTrash(collection = 'scenario') {
  const list = readJSON(trashFile(collection), []);
  const cfg = getCollectionConfig(collection);
  return Array.isArray(list)
    ? list
        .map(item => {
          const downloadFiles = normalizeDownloadFiles(item);
          const categories = normalizeItemCategories(item);
          return {
            ...normalizeItemSharedFields(item),
            permission: normalizeItemPermission(item.permission),
            categories,
            category: categories[0] || '',
            downloadFiles,
            downloadName: item.downloadName || downloadFiles[0]?.name || null,
            collection: cfg.key
          };
        })
        .sort((a, b) => Number(new Date(b?._deletedAt || 0)) - Number(new Date(a?._deletedAt || 0)))
    : [];
}

function saveTrash(items, collection = 'scenario') {
  writeJSON(trashFile(collection), Array.isArray(items) ? items : []);
}

function collUploadDir(collection = 'scenario', itemId = '') {
  const key = sanitizeCollectionKey(collection);
  return key === 'scenario'
    ? path.join(UPLOADS, itemId)
    : path.join(UPLOADS, key, itemId);
}

function buildStoredKey(collection = 'scenario', itemId = '', filename = '') {
  const key = sanitizeCollectionKey(collection);
  return key === 'scenario'
    ? `${itemId}/${filename}`
    : `${key}/${itemId}/${filename}`;
}

function isThumbEligibleImageKey(key = '') {
  return THUMB_IMAGE_EXTS.has(path.extname(String(key || '')).toLowerCase());
}

function buildThumbKey(sourceKey = '') {
  const normalized = String(sourceKey || '').replace(/\\/g, '/').trim();
  if (!normalized) return '';
  const dir = path.posix.dirname(normalized);
  const base = path.posix.basename(normalized);
  return path.posix.join(dir === '.' ? '' : dir, '.thumbs', `${base}.webp`);
}

function getThumbAbsPath(sourceKey = '') {
  const thumbKey = buildThumbKey(sourceKey);
  return thumbKey ? path.join(UPLOADS, thumbKey) : '';
}

function getThumbUrl(sourceKey = '') {
  const thumbKey = buildThumbKey(sourceKey);
  return thumbKey ? `/thumbs/${thumbKey}` : '';
}

function buildLightboxPreviewKey(sourceKey = '') {
  const normalized = String(sourceKey || '').replace(/\\/g, '/').trim();
  if (!normalized) return '';
  const dir = path.posix.dirname(normalized);
  const base = path.posix.basename(normalized);
  return path.posix.join(dir === '.' ? '' : dir, '.previews', `${base}.webp`);
}

function getLightboxPreviewAbsPath(sourceKey = '') {
  const previewKey = buildLightboxPreviewKey(sourceKey);
  return previewKey ? path.join(UPLOADS, previewKey) : '';
}

function getStoredKeyCollection(sourceKey = '') {
  const normalized = String(sourceKey || '').replace(/\\/g, '/').trim().replace(/^\/+/, '');
  const firstPart = normalized.split('/').filter(Boolean)[0] || '';
  const cfg = readCfg();
  const matched = getCollectionsConfig(cfg).find(entry => entry.key !== 'scenario' && entry.key === firstPart);
  return matched?.key || 'scenario';
}

function getLightboxPreviewMaxEdge(sourceKey = '', collection = '') {
  const collectionKey = collection ? sanitizeCollectionKey(collection) : getStoredKeyCollection(sourceKey);
  return getCollectionConfig(collectionKey).mode === 'image'
    ? IMAGE_LIGHTBOX_PREVIEW_MAX_EDGE
    : SCENARIO_LIGHTBOX_PREVIEW_MAX_EDGE;
}

function resolveThumbSourceFromRequestPath(rawPath = '') {
  const normalized = String(rawPath || '').replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (!normalized.toLowerCase().endsWith('.webp')) return '';
  const withoutExt = normalized.slice(0, -'.webp'.length);
  const marker = '/.thumbs/';
  const markerIndex = withoutExt.lastIndexOf(marker);
  if (markerIndex === -1) return '';
  const prefix = withoutExt.slice(0, markerIndex);
  const filename = withoutExt.slice(markerIndex + marker.length);
  if (!filename) return '';
  const sourceKey = prefix ? `${prefix}/${filename}` : filename;
  if (buildThumbKey(sourceKey) !== normalized) return '';
  return sourceKey;
}

function resolveLightboxPreviewSourceFromRequestPath(rawPath = '') {
  const normalized = String(rawPath || '').replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (!normalized.toLowerCase().endsWith('.webp')) return '';
  const withoutExt = normalized.slice(0, -'.webp'.length);
  const marker = '/.previews/';
  const markerIndex = withoutExt.lastIndexOf(marker);
  if (markerIndex === -1) return '';
  const prefix = withoutExt.slice(0, markerIndex);
  const filename = withoutExt.slice(markerIndex + marker.length);
  if (!filename) return '';
  const sourceKey = prefix ? `${prefix}/${filename}` : filename;
  if (buildLightboxPreviewKey(sourceKey) !== normalized) return '';
  return sourceKey;
}

async function ensureThumbForKey(sourceKey = '', options = {}) {
  const key = String(sourceKey || '').trim();
  if (!key || !isThumbEligibleImageKey(key)) return '';
  const sourceAbs = path.join(UPLOADS, key);
  if (!fs.existsSync(sourceAbs)) return '';
  const thumbAbs = getThumbAbsPath(key);
  if (!thumbAbs) return '';

  const sourceStat = fs.statSync(sourceAbs);
  if (!options.force && fs.existsSync(thumbAbs)) {
    const thumbStat = fs.statSync(thumbAbs);
    if (thumbStat.size > 0 && thumbStat.mtimeMs >= sourceStat.mtimeMs) return thumbAbs;
  }

  fs.mkdirSync(path.dirname(thumbAbs), { recursive: true });
  try {
    await sharp(sourceAbs, { failOn: 'none' })
      .rotate()
      .resize({
        width: THUMB_MAX_EDGE,
        height: THUMB_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true
      })
      .webp({ quality: THUMB_QUALITY })
      .toFile(thumbAbs);
  } catch (error) {
    try { fs.rmSync(thumbAbs, { force: true }); } catch {}
    const stderr = String(error?.message || '').trim();
    if (stderr) console.warn(`[thumb] ${key}: ${stderr}`);
    return '';
  }
  return thumbAbs;
}

const lightboxPreviewInFlight = new Map();
const lightboxPreviewBackfillQueue = [];
const lightboxPreviewBackfillQueued = new Set();
let lightboxPreviewBackfillRunning = false;
let lightboxPreviewLastInteractiveAt = 0;

async function ensureLightboxPreviewForKey(sourceKey = '', options = {}) {
  const key = String(sourceKey || '').trim();
  if (!key || !isThumbEligibleImageKey(key)) return '';
  const sourceAbs = path.join(UPLOADS, key);
  if (!fs.existsSync(sourceAbs)) return '';
  const previewAbs = getLightboxPreviewAbsPath(key);
  if (!previewAbs) return '';

  const existingTask = lightboxPreviewInFlight.get(previewAbs);
  if (existingTask) return existingTask;

  const sourceStat = fs.statSync(sourceAbs);
  if (!options.force && fs.existsSync(previewAbs)) {
    const previewStat = fs.statSync(previewAbs);
    if (previewStat.size > 0 && previewStat.mtimeMs >= sourceStat.mtimeMs) return previewAbs;
  }

  const task = (async () => {
    fs.mkdirSync(path.dirname(previewAbs), { recursive: true });
    const maxEdge = getLightboxPreviewMaxEdge(key, options.collection);
    const startedAt = Date.now();
    try {
      await sharp(sourceAbs, { failOn: 'none' })
        .rotate()
        .resize({
          width: maxEdge,
          height: maxEdge,
          fit: 'inside',
          withoutEnlargement: true
        })
        .webp({ quality: LIGHTBOX_PREVIEW_QUALITY })
        .toFile(previewAbs);
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= 2000) {
        console.log(`[lightbox-preview] generated ${key} (${maxEdge}px) in ${elapsedMs}ms`);
      }
      return previewAbs;
    } catch (error) {
      try { fs.rmSync(previewAbs, { force: true }); } catch {}
      const stderr = String(error?.message || '').trim();
      if (stderr) console.warn(`[lightbox-preview] ${key}: ${stderr}`);
      return '';
    }
  })();

  lightboxPreviewInFlight.set(previewAbs, task);
  try {
    return await task;
  } finally {
    if (lightboxPreviewInFlight.get(previewAbs) === task) {
      lightboxPreviewInFlight.delete(previewAbs);
    }
  }
}

async function ensureThumbsForKeys(keys = [], options = {}) {
  const seen = new Set();
  for (const key of (Array.isArray(keys) ? keys : [])) {
    const value = String(key || '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    await ensureThumbForKey(value, options);
  }
}

function scheduleNextLightboxPreviewBackfill() {
  if (lightboxPreviewBackfillRunning || !lightboxPreviewBackfillQueue.length) return;
  lightboxPreviewBackfillRunning = true;
  setTimeout(async () => {
    const interactiveWaitMs = LIGHTBOX_PREVIEW_INTERACTIVE_PAUSE_MS
      - (Date.now() - lightboxPreviewLastInteractiveAt);
    if (interactiveWaitMs > 0) {
      setTimeout(() => {
        lightboxPreviewBackfillRunning = false;
        scheduleNextLightboxPreviewBackfill();
      }, interactiveWaitMs);
      return;
    }
    const entry = lightboxPreviewBackfillQueue.shift();
    if (!entry) {
      lightboxPreviewBackfillRunning = false;
      return;
    }
    lightboxPreviewBackfillQueued.delete(entry.key);
    try {
      await ensureLightboxPreviewForKey(entry.key, entry.options);
    } catch (error) {
      console.warn(`[lightbox-preview] background generation failed for ${entry.key}:`, error?.message || error);
    } finally {
      lightboxPreviewBackfillRunning = false;
      scheduleNextLightboxPreviewBackfill();
    }
  }, LIGHTBOX_PREVIEW_BACKFILL_DELAY_MS);
}

function enqueueLightboxPreviewsForKeys(keys = [], options = {}) {
  for (const key of (Array.isArray(keys) ? keys : [])) {
    const value = String(key || '').trim();
    if (!value || !isThumbEligibleImageKey(value) || lightboxPreviewBackfillQueued.has(value)) continue;
    const previewAbs = getLightboxPreviewAbsPath(value);
    if (!previewAbs || lightboxPreviewInFlight.has(previewAbs)) continue;
    lightboxPreviewBackfillQueued.add(value);
    lightboxPreviewBackfillQueue.push({ key: value, options: { ...options } });
  }
  scheduleNextLightboxPreviewBackfill();
}

function collectThumbSourceKeys(item = {}) {
  const keys = new Set();
  (Array.isArray(item.previewKeys) ? item.previewKeys : []).forEach(key => {
    if (isThumbEligibleImageKey(key)) keys.add(key);
  });
  normalizeDownloadFiles(item).forEach(file => {
    if (isThumbEligibleImageKey(file?.key)) keys.add(file.key);
  });
  return [...keys];
}

async function backfillThumbsForCollection(collection = 'scenario') {
  const cat = readCat(collection, { syncFiles: false });
  const keys = new Set();
  (Array.isArray(cat.items) ? cat.items : []).forEach(item => {
    collectThumbSourceKeys(item).forEach(key => keys.add(key));
  });
  const sourceKeys = [...keys];
  await ensureThumbsForKeys(sourceKeys, { collection });
  enqueueLightboxPreviewsForKeys(sourceKeys, { collection });
}
function normalizeRelativePath(relativePath, fallback = 'download.bin') {
  const raw = String(relativePath || '').replace(/\\/g, '/').trim();
  const source = raw || fallback;
  if (/^[a-zA-Z]:/.test(source) || source.startsWith('/')) {
    throw new Error('Invalid relative path');
  }
  const parts = source.split('/').filter(Boolean);
  if (!parts.length) return sanitizeDownloadName(fallback, 'download.bin');
  const safeParts = parts.map((part, idx) => {
    const decoded = decodeUploadFilename(part);
    if (decoded === '.' || decoded === '..') throw new Error('Invalid relative path');
    const safe = sanitizeDownloadName(decoded, idx === parts.length - 1 ? fallback : 'folder').replace(/^\.+$/, '_');
    return safe || (idx === parts.length - 1 ? sanitizeDownloadName(fallback, 'download.bin') : 'folder');
  });
  const normalized = path.posix.normalize(safeParts.join('/'));
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error('Invalid relative path');
  }
  return normalized;
}
function resolveUploadTargetPath(uploadDir, relativePath) {
  const destPath = path.resolve(uploadDir, relativePath.split('/').join(path.sep));
  const rel = path.relative(uploadDir, destPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Invalid relative path');
  return destPath;
}

function withCollection(url, collection = 'scenario') {
  const key = sanitizeCollectionKey(collection);
  if (!url) return '';
  if (key === 'scenario') return url;
  return `${url}${url.includes('?') ? '&' : '?'}c=${encodeURIComponent(key)}`;
}

function getC(req) {
  const requested =
    req?.query?.c ||
    req?.body?.c ||
    req?.params?.c ||
    req?.headers?.['x-catalog-collection'];
  // Express returns repeated query parameters as an array. Older clients could
  // send `?c=image&c=image`; keep the server-generated first value instead of
  // coercing the array to the invalid key "image,image".
  const collection = Array.isArray(requested)
    ? requested.find(value => String(value || '').trim())
    : requested;
  return sanitizeCollectionKey(collection);
}

function normalizeItemSharedFields(item) {
  const subtitle = typeof item?.subtitle === 'string'
    ? item.subtitle.trim()
    : (typeof item?.translatedTitle === 'string' ? item.translatedTitle.trim() : '');
  const creator = typeof item?.creator === 'string'
    ? item.creator.trim()
    : (typeof item?.author === 'string' ? item.author.trim() : '');
  const sourceUrl = typeof item?.sourceUrl === 'string'
    ? item.sourceUrl.trim()
    : (typeof item?.originalUrl === 'string' ? item.originalUrl.trim() : '');
  const coverFocusX = Number.isFinite(Number(item?.coverFocusX)) ? Math.max(0, Math.min(100, Number(item.coverFocusX))) : 50;
  const coverFocusY = Number.isFinite(Number(item?.coverFocusY)) ? Math.max(0, Math.min(100, Number(item.coverFocusY))) : 50;
  return {
    ...item,
    subtitle,
    translatedTitle: subtitle,
    creator,
    author: creator,
    sourceUrl,
    originalUrl: sourceUrl,
    coverFocusX,
    coverFocusY
  };
}

function getDefaultCatalog(collection = 'scenario') {
  const cfg = getCollectionConfig(collection);
  return {
    items: [],
    tags: [],
    categories: [],
    sc: { ...cfg.defaultSite }
  };
}

const catalogSnapshotCache = new Map();
function getFileSnapshotVersion(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

const readCat = (collection = 'scenario', options = {}) => {
  const cfg = getCollectionConfig(collection);
  const catalogFile = collFile(cfg.key);
  const useSnapshot = options.syncFiles === false;
  const snapshotVersion = useSnapshot
    ? `${getFileSnapshotVersion(catalogFile)}|${getFileSnapshotVersion(CFG_FILE)}`
    : '';
  const cached = useSnapshot ? catalogSnapshotCache.get(cfg.key) : null;
  if (cached?.version === snapshotVersion) return cached.catalog;

  const cat = readJSON(catalogFile, getDefaultCatalog(cfg.key));
  cat.items = (cat.items || []).map(item => {
    const syncedItem = options.syncFiles === false
      ? item
      : syncStoredItemFiles(item, cfg.key, cfg.mode);
    const downloadFiles = normalizeDownloadEntries(syncedItem);
    const categories = normalizeItemCategories(item);
    return {
      ...normalizeItemSharedFields(syncedItem),
      permission: normalizeItemPermission(syncedItem.permission),
      categories,
      category: categories[0] || '',
      downloadFiles,
      downloadKey: syncedItem.downloadKey || null,
      downloadName: syncedItem.downloadName || normalizeDownloadFiles(syncedItem)[0]?.name || null,
      collection: cfg.key
    };
  });
  cat.tags = Array.isArray(cat.tags) ? cat.tags.filter(Boolean) : [];
  cat.categories = Array.isArray(cat.categories) ? cat.categories.filter(Boolean) : [];
  cat.sc = {
    ...cfg.defaultSite,
    ...(cat.sc && typeof cat.sc === 'object' ? cat.sc : {})
  };
  if (useSnapshot) catalogSnapshotCache.set(cfg.key, { version: snapshotVersion, catalog: cat });
  return cat;
};
const saveCat = (d, collection = 'scenario') => {
  const key = sanitizeCollectionKey(collection);
  writeJSON(collFile(key), d);
  catalogSnapshotCache.delete(key);
};
function normalizeUserUiPrefs(rawPrefs = {}) {
  const source = rawPrefs && typeof rawPrefs === 'object' ? rawPrefs : {};
  const normalized = {};
  Object.entries(source).forEach(([userId, prefs]) => {
    if (typeof userId !== 'string' || !userId.trim()) return;
    const manageDiscOrderByCollection = {};
    const rawOrders = prefs?.manageDiscOrderByCollection;
    if (rawOrders && typeof rawOrders === 'object') {
      Object.entries(rawOrders).forEach(([collectionKey, order]) => {
        const safeKey = sanitizeCollectionKey(collectionKey);
        if (!Array.isArray(order)) return;
        const ids = [...new Set(order.filter(id => typeof id === 'string' && id.trim()))];
        manageDiscOrderByCollection[safeKey] = ids;
      });
    }
    const galleryViewByCollection = {};
    const rawGalleryViews = prefs?.galleryViewByCollection;
    if (rawGalleryViews && typeof rawGalleryViews === 'object') {
      Object.entries(rawGalleryViews).forEach(([collectionKey, view]) => {
        if (view !== 'grid' && view !== 'list') return;
        galleryViewByCollection[sanitizeCollectionKey(collectionKey)] = view;
      });
    }
    const gallerySortDirByCollection = {};
    const rawGallerySortDirs = prefs?.gallerySortDirByCollection;
    if (rawGallerySortDirs && typeof rawGallerySortDirs === 'object') {
      Object.entries(rawGallerySortDirs).forEach(([collectionKey, dir]) => {
        if (dir !== 'asc' && dir !== 'desc') return;
        gallerySortDirByCollection[sanitizeCollectionKey(collectionKey)] = dir;
      });
    }
    const gallerySortDir = prefs?.gallerySortDir === 'desc' ? 'desc' : 'asc';
    normalized[userId.trim()] = {
      manageDiscOrderByCollection,
      galleryViewByCollection,
      gallerySortDirByCollection,
      gallerySortDir
    };
  });
  return normalized;
}

function getUserUiPrefs(cfg = null) {
  return normalizeUserUiPrefs(cfg?.userUiPrefs || {});
}

function makeAuthUserId() {
  return `usr-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function normalizeGoogleEmail(email) {
  const raw = String(email || '').trim().toLowerCase();
  if (!raw) return '';
  const at = raw.indexOf('@');
  if (at <= 0 || at === raw.length - 1) return raw;
  let local = raw.slice(0, at);
  let domain = raw.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') {
    local = local.split('+')[0].replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

function normalizeAuthUsers(rawUsers = [], fallbackPwdHash = '') {
  const list = Array.isArray(rawUsers) ? rawUsers : [];
  const normalized = list
    .map((user, idx) => ({
      id: typeof user?.id === 'string' && user.id.trim() ? user.id.trim() : `usr-legacy-${idx + 1}`,
      username: typeof user?.username === 'string' ? user.username.trim() : '',
      passwordHash: typeof user?.passwordHash === 'string' ? user.passwordHash : '',
      role: sanitizeRoleKey(user?.role) || (idx === 0 ? 'owner' : 'admin'),
      googleEmail: typeof user?.googleEmail === 'string' ? user.googleEmail.trim().toLowerCase() : '',
      googleOnly: !!user?.googleOnly
    }))
    .filter(user => user.username);
  if (normalized.some(user => user.passwordHash)) return normalized;
  if (typeof fallbackPwdHash === 'string' && fallbackPwdHash) {
    return [{
      ...getDefaultInitialAuthUser(),
      passwordHash: fallbackPwdHash
    }];
  }
  return [getDefaultInitialAuthUser()];
  if (normalized.length) return normalized;
  return [{
    id: 'default-admin',
    username: '管理員',
    passwordHash: typeof fallbackPwdHash === 'string' ? fallbackPwdHash : '',
    role: 'owner'
  }];
}

function normalizeItemPermission(value) {
  const raw = String(value || '').trim();
  if (!raw || raw === 'public' || raw === '公開') return 'public';
  if (raw === 'authenticated' || raw === '僅登入可見') return 'authenticated';
  if (raw === 'owner_admin' || raw === '僅站主及管理員可見' || raw === '僅群主及管理員可見') return 'role:admin';
  if (raw === 'owner_only' || raw === '僅站主可見' || raw === '僅群主可見') return 'owner_only';
  if (value === 'authenticated') return 'authenticated';
  if (value === 'owner_admin') return 'role:admin';
  if (value === 'owner_only') return 'owner_only';
  const roleKey = sanitizeRoleKey(raw.replace(/^role:/, ''));
  if (roleKey && roleKey !== 'owner') return `role:${roleKey}`;
  return 'public';
}

function getDefaultRoleConfig() {
  return {
    owner: {
      label: '群主',
      permissions: {
        onlinePreview: true,
        createPreviewShare: true,
        downloadFiles: true,
        uploadItems: true,
        editCategories: true,
        editTags: true,
        editItemOrder: true,
        editItemInfo: true,
        editTxtAttachments: true,
        deleteItems: true
      }
    },
    admin: {
      label: '管理員',
      permissions: {
        onlinePreview: true,
        createPreviewShare: true,
        downloadFiles: true,
        uploadItems: true,
        editCategories: true,
        editTags: true,
        editItemOrder: true,
        editItemInfo: true,
        editTxtAttachments: true,
        deleteItems: true
      }
    }
  };
}

function sanitizeRoleKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeRolePermissions(srcPermissions = {}, fallbackPermissions = getDefaultRoleConfig().admin.permissions) {
  return {
    onlinePreview: srcPermissions?.onlinePreview === undefined ? fallbackPermissions.onlinePreview : !!srcPermissions.onlinePreview,
    createPreviewShare: srcPermissions?.createPreviewShare === undefined ? fallbackPermissions.createPreviewShare : !!srcPermissions.createPreviewShare,
    downloadFiles: srcPermissions?.downloadFiles === undefined ? fallbackPermissions.downloadFiles : !!srcPermissions.downloadFiles,
    uploadItems: srcPermissions?.uploadItems === undefined ? fallbackPermissions.uploadItems : !!srcPermissions.uploadItems,
    editCategories: srcPermissions?.editCategories === undefined ? fallbackPermissions.editCategories : !!srcPermissions.editCategories,
    editTags: srcPermissions?.editTags === undefined ? fallbackPermissions.editTags : !!srcPermissions.editTags,
    editItemOrder: srcPermissions?.editItemOrder === undefined ? fallbackPermissions.editItemOrder : !!srcPermissions.editItemOrder,
    editItemInfo: srcPermissions?.editItemInfo === undefined ? fallbackPermissions.editItemInfo : !!srcPermissions.editItemInfo,
    editTxtAttachments: srcPermissions?.editTxtAttachments === undefined ? fallbackPermissions.editTxtAttachments : !!srcPermissions.editTxtAttachments,
    deleteItems: srcPermissions?.deleteItems === undefined ? fallbackPermissions.deleteItems : !!srcPermissions.deleteItems
  };
}

function normalizeRoleConfig(rawConfig = {}) {
  const defaults = getDefaultRoleConfig();
  const buildRole = (key, fallbackDef = defaults.admin) => {
    const src = rawConfig?.[key] && typeof rawConfig[key] === 'object' ? rawConfig[key] : {};
    const def = defaults[key] || fallbackDef;
    return {
      label: typeof src.label === 'string' && src.label.trim() ? src.label.trim() : def.label,
      permissions: normalizeRolePermissions(src.permissions, def.permissions)
    };
  };
  const normalized = {
    owner: buildRole('owner')
  };
  Object.keys(rawConfig || {}).forEach(key => {
    const roleKey = sanitizeRoleKey(key);
    if (!roleKey || roleKey === 'owner' || normalized[roleKey]) return;
    normalized[roleKey] = buildRole(roleKey, defaults[roleKey] || defaults.admin);
  });
  return normalized;
}

function getDefaultNonOwnerRoleKey(roleConfig = {}) {
  return Object.keys(roleConfig || {}).find(key => key !== 'owner') || '';
}

function getGlobalRoleConfig(cfg) {
  return normalizeRoleConfig(cfg?.roleConfig || {});
}

function getAccessibleRoleKeysForCollection(collection = 'scenario', cfg = null) {
  const resolvedCfg = cfg || readCfg();
  const global = getGlobalRoleConfig(resolvedCfg);
  const allKeys = Object.keys(global);
  const permission = normalizeItemPermission(getCollectionEntry(collection, resolvedCfg)?.permission);
  if (permission === 'public' || permission === 'authenticated') return allKeys;
  if (permission === 'owner_only') return ['owner'];
  if (permission.startsWith('role:')) {
    const role = permission.slice(5);
    return ['owner', ...allKeys.filter(key => key === role && key !== 'owner')];
  }
  return ['owner'];
}

function getRoleConfig(cfg, collection = 'scenario') {
  const resolvedCfg = cfg || readCfg();
  const global = getGlobalRoleConfig(resolvedCfg);
  const key = sanitizeCollectionKey(collection, { collections: getCollectionsConfig(resolvedCfg) });
  const rawByCollection = resolvedCfg?.collectionRoleConfig && typeof resolvedCfg.collectionRoleConfig === 'object'
    ? resolvedCfg.collectionRoleConfig[key]
    : null;
  if (!rawByCollection || typeof rawByCollection !== 'object') return global;
  const merged = {};
  const allRoleKeys = [...new Set([...Object.keys(global), ...Object.keys(rawByCollection || {})])];
  allRoleKeys.forEach(roleKey => {
    const globalRole = global[roleKey] || normalizeRoleConfig({ [roleKey]: rawByCollection[roleKey] || {} })[roleKey];
    const rawRole = rawByCollection?.[roleKey] && typeof rawByCollection[roleKey] === 'object' ? rawByCollection[roleKey] : {};
    merged[roleKey] = {
      label: globalRole?.label || rawRole?.label || roleKey,
      permissions: normalizeRolePermissions(rawRole.permissions, globalRole?.permissions || getDefaultRoleConfig().admin.permissions)
    };
  });
  return merged;
}

function getVisibleRoleConfig(cfg, collection = 'scenario') {
  const resolvedCfg = cfg || readCfg();
  const roleConfig = getRoleConfig(resolvedCfg, collection);
  const allowed = new Set(getAccessibleRoleKeysForCollection(collection, resolvedCfg));
  const filtered = {};
  Object.keys(roleConfig).forEach(roleKey => {
    if (allowed.has(roleKey)) filtered[roleKey] = roleConfig[roleKey];
  });
  return filtered;
}

function getVisibleRoleLabels(cfg, collection = 'scenario') {
  return Object.fromEntries(
    Object.entries(getVisibleRoleConfig(cfg, collection)).map(([role, entry]) => [
      role,
      String(entry?.label || role).trim() || role
    ])
  );
}

function canAccessItemByRole(item, role = 'public') {
  const permission = normalizeItemPermission(item?.permission);
  if (role === 'owner') return true;
  if (permission === 'public') return true;
  if (permission === 'authenticated') return role !== 'public';
  if (permission === 'owner_only') return false;
  if (permission.startsWith('role:')) return role === permission.slice(5);
  return false;
}

function hasRolePermission(user, permissionKey, collection = 'scenario') {
  if (!user) return false;
  if (user.role === 'owner') return true;
  const cfg = readCfg();
  const roleConfig = getVisibleRoleConfig(cfg, collection);
  return !!roleConfig[user.role]?.permissions?.[permissionKey];
}

function canEditTxtPreview(user, collection = 'scenario') {
  return hasRolePermission(user, 'editTxtAttachments', collection);
}

function getViewerRole(req) {
  const authUser = req?.authUser || verifyToken(getTokenFromReq(req));
  return authUser?.role || 'public';
}

const readCfg = ({ validatePreviewShares = true } = {}) => {
  const cfg = readJSON(CFG_FILE, {
    pwdHash: '',
    authSecret: '',
    users: [],
    roleConfig: getDefaultRoleConfig(),
    collectionRoleConfig: {},
    previewShareLinks: {},
    collections: getDefaultCollectionsConfig(),
    userUiPrefs: {},
    googleClientId: '',
    uploadOrigin: '',
    publicShareOrigin: '',
    publicShareSiteSlug: ''
  });
  let dirty = false;
  if (typeof cfg.pwdHash !== 'string') {
    cfg.pwdHash = '';
    dirty = true;
  }
  if (typeof cfg.googleClientId !== 'string') {
    cfg.googleClientId = '';
    dirty = true;
  }
  const normalizedUploadOrigin = normalizeHttpOrigin(cfg.uploadOrigin);
  if (cfg.uploadOrigin !== normalizedUploadOrigin) {
    cfg.uploadOrigin = normalizedUploadOrigin;
    dirty = true;
  }
  const normalizedPublicShareOrigin = normalizeHttpOrigin(cfg.publicShareOrigin)
    || normalizeHttpOrigin(process.env.PUBLIC_SHARE_ORIGIN);
  if (cfg.publicShareOrigin !== normalizedPublicShareOrigin) {
    cfg.publicShareOrigin = normalizedPublicShareOrigin;
    dirty = true;
  }
  const normalizedPublicShareSiteSlug = normalizePublicShareSiteSlug(cfg.publicShareSiteSlug)
    || normalizePublicShareSiteSlug(process.env.PUBLIC_SHARE_SITE_SLUG);
  if (cfg.publicShareSiteSlug !== normalizedPublicShareSiteSlug) {
    cfg.publicShareSiteSlug = normalizedPublicShareSiteSlug;
    dirty = true;
  }
  if (!cfg.authSecret) {
    cfg.authSecret = crypto.randomBytes(32).toString('hex');
    dirty = true;
  }
  const users = normalizeAuthUsers(cfg.users, cfg.pwdHash);
  if (JSON.stringify(cfg.users || []) !== JSON.stringify(users)) {
    cfg.users = users;
    dirty = true;
  }
  const roleConfig = getGlobalRoleConfig(cfg);
  if (JSON.stringify(cfg.roleConfig || {}) !== JSON.stringify(roleConfig)) {
    cfg.roleConfig = roleConfig;
    dirty = true;
  }
  if (!cfg.collectionRoleConfig || typeof cfg.collectionRoleConfig !== 'object' || Array.isArray(cfg.collectionRoleConfig)) {
    cfg.collectionRoleConfig = {};
    dirty = true;
  }
  if (!cfg.previewShareLinks || typeof cfg.previewShareLinks !== 'object' || Array.isArray(cfg.previewShareLinks)) {
    cfg.previewShareLinks = {};
    dirty = true;
  }
  const collections = getCollectionsConfig(cfg);
  if (JSON.stringify(cfg.collections || []) !== JSON.stringify(collections)) {
    cfg.collections = collections;
    dirty = true;
  }
  if (validatePreviewShares) {
    const previewShareLinks = normalizePreviewShareLinks(cfg.previewShareLinks, cfg);
    if (JSON.stringify(cfg.previewShareLinks) !== JSON.stringify(previewShareLinks)) {
      cfg.previewShareLinks = previewShareLinks;
      dirty = true;
    }
  }
  const userUiPrefs = getUserUiPrefs(cfg);
  if (JSON.stringify(cfg.userUiPrefs || {}) !== JSON.stringify(userUiPrefs)) {
    cfg.userUiPrefs = userUiPrefs;
    dirty = true;
  }
  if (dirty) writeJSON(CFG_FILE, cfg);
  return cfg;
};
const saveCfg = d => writeJSON(CFG_FILE, { ...readCfg(), ...d });

// ── Session Token（簽章式，後端重啟後仍可驗證）─
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 30;

function sign(body, secret) {
  return crypto.createHmac('sha256', secret).update(body).digest('base64url');
}

function safeEq(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function getAuthUserById(cfg, id) {
  const bootstrapUser = getBootstrapAuthUser();
  if (bootstrapUser && bootstrapUser.id === id) return bootstrapUser;
  return normalizeAuthUsers(cfg?.users, cfg?.pwdHash).find(user => user.id === id) || null;
}

function getAuthUserByUsername(cfg, username) {
  const target = String(username || '').trim();
  if (!target) return null;
  const bootstrapUser = getBootstrapAuthUser();
  if (bootstrapUser && bootstrapUser.username === target) return bootstrapUser;
  return normalizeAuthUsers(cfg?.users, cfg?.pwdHash).find(user => user.username === target) || null;
}

function getAuthUserByCredentials(cfg, username, password) {
  const user = getAuthUserByUsername(cfg, username);
  if (!user) return null;
  return user.passwordHash === sha256(password || '') ? user : null;
}

function makeToken(user) {
  const cfg = readCfg();
  const body = Buffer.from(JSON.stringify({
    iat: Date.now(),
    rnd: crypto.randomBytes(8).toString('hex'),
    uid: user?.id || '',
    username: user?.username || ''
  })).toString('base64url');
  const sig = sign(body, cfg.authSecret);
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const cfg = readCfg({ validatePreviewShares: false });
  const expected = sign(body, cfg.authSecret);
  if (!safeEq(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!(Number(payload.iat) > 0 && (Date.now() - Number(payload.iat)) <= TOKEN_TTL_MS)) return null;
    const user = getAuthUserById(cfg, payload.uid) || getAuthUserByUsername(cfg, payload.username);
    if (!user) return null;
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      iat: Number(payload.iat)
    };
  } catch {
    return null;
  }
}

function getPreviewStreamUrl(itemId, index, collection) {
  return withCollection(`/api/preview-stream/${encodeURIComponent(itemId)}/${index}`, collection);
}

async function sendOckitThumbnail(req, res, fileKey) {
  if (req.query.thumb !== '1' || !isThumbEligibleImageKey(fileKey)) return false;
  const thumb = await ensureThumbForKey(fileKey);
  if (!thumb) return false;
  res.type('image/webp').sendFile(thumb);
  return true;
}

function getTokenFromReq(req) {
  const h = req.headers['authorization'] || '';
  return h.startsWith('Bearer ')
    ? h.slice(7)
    : (req.headers['x-token'] || '');
}

const PREVIEW_LOGIN_COOKIE = 'catalog_preview_login';

function getPreviewLoginCookie(req) {
  const prefix = `${PREVIEW_LOGIN_COOKIE}=`;
  const entry = String(req.headers.cookie || '').split(';').map(value => value.trim())
    .find(value => value.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : '';
}

function previewLoginCookieOptions(req) {
  const protocol = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
  return { httpOnly: true, sameSite: 'lax', secure: protocol === 'https', path: '/' };
}

function setPreviewLoginCookie(req, res, token, iat) {
  if (token === getPreviewLoginCookie(req)) return;
  const maxAge = Math.max(0, TOKEN_TTL_MS - (Date.now() - iat));
  res.cookie(PREVIEW_LOGIN_COOKIE, token, { ...previewLoginCookieOptions(req), maxAge });
}

function getPreviewLoginUser(req) {
  return verifyToken(getTokenFromReq(req) || getPreviewLoginCookie(req));
}

function syncPreviewLoginCookie(req, res, next) {
  res.setHeader('Cache-Control', 'private, no-store');
  setPreviewLoginCookie(req, res, getTokenFromReq(req), req.authUser.iat);
  next();
}

function syncCatalogPreviewLogin(req, res, next) {
  const token = getTokenFromReq(req);
  const user = verifyToken(token);
  if (user) {
    req.authUser = user;
    res.setHeader('Cache-Control', 'private, no-store');
    setPreviewLoginCookie(req, res, token, user.iat);
  }
  next();
}

function canReadStoredAsset(req, sourceKey) {
  const key = sourceKey.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = key.split('/');
  if (parts.some(part => !part || part.startsWith('.') || /[:\0]/.test(part))) return false;
  const collection = getStoredKeyCollection(key);
  const itemId = parts[collection === 'scenario' ? 0 : 1];
  const item = readCat(collection, { syncFiles: false }).items.find(entry => entry.id === itemId);
  if (!item) return false;
  const catalogImage = item.coverKey === key || (Array.isArray(item.previewKeys) && item.previewKeys.includes(key));
  const ext = getExt(key);
  // Project assets are normally isolated from the catalog's static upload routes.
  // Only registered images may be used by the attachment preview picker, and
  // only images explicitly selected as catalog previews follow the public cover policy.
  if (parts.some(part => part.toLowerCase() === 'ockit-site')) {
    if (!(THUMB_IMAGE_EXTS.has(ext) || ext === '.svg' || ext === '.avif')) return false;
    if (!(Array.isArray(item.downloadFiles) && item.downloadFiles.some(file => file?.key === key))) return false;
    if (catalogImage) return true;
    const user = getPreviewLoginUser(req);
    return !!user && canAccessCollectionByRole(collection, user.role) &&
      canAccessItemByRole(item, user.role) && hasRolePermission(user, 'editItemInfo', collection);
  }
  if (catalogImage && (THUMB_IMAGE_EXTS.has(ext) || ext === '.svg' || ext === '.avif')) return true;
  if (catalogImage && canAccessCollectionByRole(collection, 'public') && canAccessItemByRole(item, 'public')) return true;
  const user = getPreviewLoginUser(req);
  if (!user || !canAccessCollectionByRole(collection, user.role) || !canAccessItemByRole(item, user.role)) return false;
  if (catalogImage || hasRolePermission(user, 'downloadFiles', collection)) return true;
  const previewable = ['.pdf', '.txt', '.doc', '.docx', '.html', '.htm'].includes(ext) || !!PREVIEWABLE_MEDIA_MIME[ext];
  return previewable && hasRolePermission(user, 'onlinePreview', collection);
}

function sanitizeCatalogForPublic(cat) {
  return {
    ...cat,
    items: (cat.items || []).map(item => ({
      ...item,
      downloadKey: null,
      downloadName: null,
      downloadFiles: [],
      downloadUrl: null
    }))
  };
}

function filterCatalogForViewer(cat, role = 'public') {
  const items = (cat.items || [])
    .filter(item => canAccessItemByRole(item, role))
    .map(item => ({
      ...item,
      permission: normalizeItemPermission(item.permission)
    }));

  const tagOrder = Array.isArray(cat.tags) ? cat.tags : [];
  const catOrder = Array.isArray(cat.categories) ? cat.categories : [];

  const rawTags = [...new Set(items.flatMap(item =>
    Array.isArray(item.tags) ? item.tags : []).filter(Boolean))];
  const rawCats = [...new Set(items.flatMap(item =>
    Array.isArray(item.categories) ? item.categories :
    (item.category ? [item.category] : [])).filter(Boolean))];

  const visibleTags = [
    ...tagOrder.filter(t => rawTags.includes(t)),
    ...rawTags.filter(t => !tagOrder.includes(t))
  ];
  const visibleCategories = [
    ...catOrder.filter(c => rawCats.includes(c)),
    ...rawCats.filter(c => !catOrder.includes(c))
  ];

  const result = {
    ...cat,
    items,
    tags: role === 'public'
      ? visibleTags
      : [...tagOrder, ...rawTags.filter(t => !tagOrder.includes(t))],
    categories: role === 'public'
      ? visibleCategories
      : [...catOrder, ...rawCats.filter(c => !catOrder.includes(c))]
  };

  // 只有未登入訪客才清除下載相關欄位
  if (role === 'public') return sanitizeCatalogForPublic(result);
  return result;
}

function compactCatalogForIndex(cat, collection = 'scenario') {
  const mode = getCollectionConfig(collection).mode;
  const previewableExts = new Set(['.pdf', '.txt', '.doc', '.docx', '.html', '.htm', ...Object.keys(PREVIEWABLE_MEDIA_MIME)]);
  return {
    items: (cat?.items || []).map(item => {
      const storedFiles = normalizeDownloadFiles(item);
      const previewKeys = Array.isArray(item.previewKeys) ? item.previewKeys.filter(Boolean) : [];
      const previewCandidates = mode === 'image'
        ? [...storedFiles.map(file => file.name || file.key), ...previewKeys]
        : storedFiles.map(file => file.name || file.key);
      const hasDownloadFiles = !!item.downloadUrl
        || storedFiles.length > 0
        || normalizeDownloadFolderEntries(item).length > 0
        || (mode === 'image' && previewKeys.length > 0);
      const hasPreviewFiles = previewCandidates.some(name => previewableExts.has(getExt(name)));
      return {
        id: item.id,
        title: item.title || '',
        creator: item.creator || item.author || '',
        subtitle: item.subtitle || item.translatedTitle || '',
        permission: normalizeItemPermission(item.permission),
        categories: normalizeItemCategories(item),
        tags: Array.isArray(item.tags) ? item.tags : [],
        description: item.description || '',
        sourceUrl: item.sourceUrl || item.originalUrl || '',
        originalUrl: item.sourceUrl || item.originalUrl || '',
        coverFocusX: Number.isFinite(Number(item.coverFocusX)) ? Number(item.coverFocusX) : 50,
        coverFocusY: Number.isFinite(Number(item.coverFocusY)) ? Number(item.coverFocusY) : 50,
        coverKey: item.coverKey || null,
        coverUrl: item.coverUrl || null,
        hasDownloadFiles,
        hasPreviewFiles,
        catalogIndexEntry: true
      };
    }),
    tags: Array.isArray(cat?.tags) ? cat.tags : [],
    categories: Array.isArray(cat?.categories) ? cat.categories : [],
    sc: cat?.sc && typeof cat.sc === 'object' ? cat.sc : {},
    compactIndex: true
  };
}

function normalizeCatalogQueryList(value) {
  const source = Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value]);
  return [...new Set(source.map(entry => String(entry || '').trim()).filter(Boolean))];
}

function applyCatalogLibraryOperations(values, operations) {
  let next = normalizeCatalogQueryList(values);
  (Array.isArray(operations) ? operations : []).forEach(operation => {
    const type = String(operation?.type || '');
    if (type === 'rename') {
      const from = String(operation?.from || '').trim();
      const to = String(operation?.to || '').trim();
      if (from && to) next = next.map(value => value === from ? to : value);
    } else if (type === 'remove') {
      const value = String(operation?.value || '').trim();
      if (value) next = next.filter(entry => entry !== value);
    }
    next = [...new Set(next)];
  });
  return next;
}

function sortCatalogLibraryValues(values, library) {
  const normalized = normalizeCatalogQueryList(values);
  const order = new Map(normalizeCatalogQueryList(library).map((value, index) => [value, index]));
  return normalized.sort((a, b) => {
    const ai = order.has(a) ? order.get(a) : Number.MAX_SAFE_INTEGER;
    const bi = order.has(b) ? order.get(b) : Number.MAX_SAFE_INTEGER;
    return ai === bi ? 0 : ai - bi;
  });
}

function filterCatalogItemsForPage(items = [], query = {}) {
  let filtered = Array.isArray(items) ? items : [];
  const q = String(query.q || '').trim().toLowerCase();
  const cats = normalizeCatalogQueryList(query.cats);
  const tags = normalizeCatalogQueryList(query.tags);
  const hasPrivateFilter = cats.includes('__private__');
  const selectedCats = cats.filter(cat => cat !== '__private__');

  if (q) {
    filtered = filtered.filter(item => [
      item?.title,
      item?.creator || item?.author,
      item?.subtitle || item?.translatedTitle,
      item?.description
    ].some(value => String(value || '').toLowerCase().includes(q)));
  }

  if (cats.length || tags.length) {
    filtered = filtered.filter(item => {
      const itemCats = normalizeItemCategories(item);
      const itemTags = Array.isArray(item?.tags) ? item.tags : [];
      const catMatch = (selectedCats.length > 0 && selectedCats.some(cat => itemCats.includes(cat)))
        || (hasPrivateFilter && normalizeItemPermission(item?.permission) !== 'public');
      const tagMatch = tags.length > 0 && tags.some(tag => itemTags.includes(tag));
      return catMatch || tagMatch;
    });
  }

  return filtered;
}

function paginateCatalogForRequest(catalog, query = {}) {
  const pageSize = Math.max(1, Math.min(100, Number.parseInt(query.pageSize, 10) || 20));
  const filteredItems = filterCatalogItemsForPage(catalog?.items || [], query);
  const totalItems = filteredItems.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const focusItemId = String(query.focusItem || '').trim();
  const focusIndex = focusItemId ? filteredItems.findIndex(item => String(item?.id || '') === focusItemId) : -1;
  const requestedPage = focusIndex >= 0
    ? Math.floor(focusIndex / pageSize) + 1
    : (Number.parseInt(query.page, 10) || 1);
  const page = Math.max(1, Math.min(totalPages, requestedPage));
  const start = (page - 1) * pageSize;
  const accessibleItems = Array.isArray(catalog?.items) ? catalog.items : [];
  const usedTags = [...new Set(accessibleItems.flatMap(item => Array.isArray(item?.tags) ? item.tags : []).filter(Boolean))];
  const usedCategories = [...new Set(accessibleItems.flatMap(item => normalizeItemCategories(item)).filter(Boolean))];
  const tagOrder = Array.isArray(catalog?.tags) ? catalog.tags : [];
  const categoryOrder = Array.isArray(catalog?.categories) ? catalog.categories : [];

  return {
    ...catalog,
    items: filteredItems.slice(start, start + pageSize),
    pagination: { page, pageSize, totalItems, totalPages },
    filterOptions: {
      tags: [...tagOrder.filter(tag => usedTags.includes(tag)), ...usedTags.filter(tag => !tagOrder.includes(tag))],
      categories: [...categoryOrder.filter(category => usedCategories.includes(category)), ...usedCategories.filter(category => !categoryOrder.includes(category))],
      hasPrivateItems: accessibleItems.some(item => normalizeItemPermission(item?.permission) !== 'public')
    }
  };
}

const auth = (req, res, next) => {
  const t = getTokenFromReq(req);
  const user = verifyToken(t);
  if (!user) return res.status(401).json({ error: '未授權，請重新登入' });
  req.authUser = user;
  next();
};

function getUploadItemId(req) {
  return req.params.itemId || req.params.id;
}

function getUploadCollection(req) {
  return getC(req);
}

function sanitizeDownloadName(name, fallback = 'download') {
  const raw = String(name || '').trim();
  const cleaned = raw.replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || fallback;
}

// TXT display names may contain punctuation not permitted in portable file paths.
// Keep the physical name separate so file keys, ZIP paths and share links stay safe.
function getTxtDisplayName(item, file) {
  const storedName = String(file?.name || path.posix.basename(file?.key || 'document.txt'));
  const displayName = item?.textEditMeta?.[file?.key]?.displayName;
  return typeof displayName === 'string' && /\.txt$/i.test(displayName) ? displayName : storedName;
}

function makeAsciiDownloadFallback(name) {
  const parsed = path.parse(String(name || 'download'));
  const asciiBase = parsed.name
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[<>:"/\\|?*]/g, '');
  const ext = parsed.ext || '';
  return `${asciiBase || 'download'}${ext}`;
}

function setDownloadHeaders(res, filename) {
  const safeName = sanitizeDownloadName(filename, 'download');
  const asciiFallback = makeAsciiDownloadFallback(safeName);
  const encoded = encodeURIComponent(safeName).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`);
}

function setInlinePdfHeaders(res, filename) {
  const safeName = sanitizeDownloadName(filename, 'preview.pdf').replace(/\.[^.]+$/, '') + '.pdf';
  const asciiFallback = makeAsciiDownloadFallback(safeName);
  const encoded = encodeURIComponent(safeName).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`);
}

function getExt(name) {
  return path.extname(String(name || '')).toLowerCase();
}

const PREVIEWABLE_MEDIA_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime'
};

function getPreviewMediaMimeType(ext = '') {
  return PREVIEWABLE_MEDIA_MIME[String(ext || '').toLowerCase()] || 'application/octet-stream';
}

function getPreviewableFiles(item, collection = 'scenario', cfg = null) {
  const mode = getCollectionConfig(collection, cfg).mode;
  const files = mode === 'image'
    ? getImageBundleFiles(item)
    : normalizeDownloadFiles(item).map(file => ({
        ...file,
        abs: path.join(UPLOADS, file.key)
      }));
  const results = [];
  const seen = new Set();
  const supported = new Set(['.pdf', '.txt', '.doc', '.docx', '.html', '.htm', ...Object.keys(PREVIEWABLE_MEDIA_MIME)]);

  files.forEach(file => {
    const ext = getExt(file.name || file.key);
    if (!supported.has(ext)) return;
    const key = file.key || `${file.name}:${ext}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      ...file,
      ...(ext === '.txt' ? { name: getTxtDisplayName(item, file), relativePath: file.relativePath || path.posix.basename(file.key) } : {}),
      ext,
      abs: file.abs || path.join(UPLOADS, file.key)
    });
  });
  return results;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function getZipEntryBuffer(zipPath, entryName, archiveBuffer = null) {
  const buf = Buffer.isBuffer(archiveBuffer) ? archiveBuffer : fs.readFileSync(zipPath);
  const centralSig = 0x02014b50;
  const localSig = 0x04034b50;
  const endSig = 0x06054b50;
  let endOffset = -1;

  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === endSig) {
      endOffset = i;
      break;
    }
  }
  if (endOffset < 0) throw new Error('Invalid docx zip structure.');

  const centralDirOffset = buf.readUInt32LE(endOffset + 16);
  const totalEntries = buf.readUInt16LE(endOffset + 10);
  let offset = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(offset) !== centralSig) throw new Error('Invalid central directory record.');
    const compression = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const fileNameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const fileName = buf.slice(offset + 46, offset + 46 + fileNameLength).toString('utf8');

    if (fileName === entryName) {
      if (buf.readUInt32LE(localHeaderOffset) !== localSig) throw new Error('Invalid local file header.');
      const localNameLength = buf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLength = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
      const compressed = buf.slice(dataStart, dataStart + compressedSize);
      if (compression === 0) return compressed;
      if (compression === 8) return zlib.inflateRawSync(compressed);
      throw new Error(`Unsupported docx compression method: ${compression}`);
    }

    offset += 46 + fileNameLength + extraLength + commentLength;
  }

  throw new Error(`Missing ${entryName} in docx file.`);
}

function extractDocxText(absPath) {
  const xml = getZipEntryBuffer(absPath, 'word/document.xml').toString('utf8');
  const paragraphs = [];
  const paragraphMatches = xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];

  paragraphMatches.forEach(block => {
    let text = block
      .replace(/<w:tab\b[^/>]*\/>/g, '\t')
      .replace(/<w:br\b[^/>]*\/>/g, '\n')
      .replace(/<w:cr\b[^/>]*\/>/g, '\n');
    const runs = text.match(/<w:t\b[^>]*>[\s\S]*?<\/w:t>/g) || [];
    const line = runs
      .map(run => decodeXmlEntities(run.replace(/<\/?w:t\b[^>]*>/g, '')))
      .join('');
    paragraphs.push(line);
  });

  return paragraphs.join('\n\n').trim();
}

function getDocxMimeType(target) {
  const ext = path.extname(String(target || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.bmp') return 'image/bmp';
  return 'application/octet-stream';
}

function getDocxRelationships(absPath, archiveBuffer = null) {
  try {
    const xml = getZipEntryBuffer(absPath, 'word/_rels/document.xml.rels', archiveBuffer).toString('utf8');
    const rels = {};
    const re = /<Relationship\b[^>]*Id="([^"]+)"[^>]*Type="([^"]+)"[^>]*Target="([^"]+)"(?:[^>]*TargetMode="([^"]+)")?[^>]*\/>/g;
    let match;
    while ((match = re.exec(xml))) {
      rels[match[1]] = {
        type: decodeXmlEntities(match[2]),
        target: decodeXmlEntities(match[3]),
        external: /External/i.test(match[4] || '')
      };
    }
    return rels;
  } catch {
    return {};
  }
}

function getDocxMediaMap(absPath, rels, archiveBuffer = null) {
  const images = {};
  Object.entries(rels || {}).forEach(([id, target]) => {
    if (!/media\//i.test(target?.target || '')) return;
    const normalized = target.target.replace(/^\/+/, '').replace(/^word\//, '');
    const entryName = `word/${normalized}`;
    try {
      const buf = getZipEntryBuffer(absPath, entryName, archiveBuffer);
      images[id] = `data:${getDocxMimeType(target.target)};base64,${buf.toString('base64')}`;
    } catch {}
  });
  return images;
}

function getDocxXmlSnippet(xml, center, radius = 180) {
  const source = String(xml || '');
  const start = Math.max(0, Number(center || 0) - radius);
  const end = Math.min(source.length, Number(center || 0) + radius);
  return source
    .slice(start, end)
    .replace(/\s+/g, ' ')
    .trim();
}

function collectTopLevelDocxBlock(source, start, tag) {
  const openMatch = source.slice(start).match(new RegExp(`^<w:${tag}\\b[^>]*\\/?>`, 'i'));
  if (!openMatch) return null;
  if (/\/>$/.test(openMatch[0])) {
    return { end: start + openMatch[0].length, malformed: false };
  }

  let depth = 1;
  let pos = start + openMatch[0].length;
  const tagRe = new RegExp(`<(/?)w:${tag}\\b[^>]*?(/?)>`, 'gi');
  tagRe.lastIndex = pos;
  let next;

  while (depth > 0 && (next = tagRe.exec(source))) {
    const isClosing = next[1] === '/';
    const isSelfClosing = next[2] === '/';
    if (isSelfClosing) {
      pos = tagRe.lastIndex;
      continue;
    }
    depth += isClosing ? -1 : 1;
    pos = tagRe.lastIndex;
  }

  if (depth !== 0) return { end: start + openMatch[0].length, malformed: true };
  return { end: pos, malformed: false };
}

function getTopLevelDocxBlocks(xml, tags = ['p', 'tbl'], diagnostics = null) {
  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const source = bodyMatch ? bodyMatch[1] : xml;
  const blocks = [];
  let i = 0;

  while (i < source.length) {
    const start = source.indexOf('<w:', i);
    if (start < 0) break;
    const tagMatch = source.slice(start).match(/^<w:(p|tbl)\b[^>]*>/);
    if (!tagMatch || !tags.includes(tagMatch[1])) {
      i = start + 3;
      continue;
    }

    const tag = tagMatch[1];
    const block = collectTopLevelDocxBlock(source, start, tag);
    if (block && !block.malformed) {
      blocks.push({ tag, xml: source.slice(start, block.end) });
      i = block.end;
    } else {
      if (Array.isArray(diagnostics)) {
        diagnostics.push({
          type: 'unclosed-top-level-block',
          tag,
          offset: start,
          blockCount: blocks.length,
          sourceLength: source.length,
          snippet: getDocxXmlSnippet(source, start)
        });
      }
      i = start + 3;
    }
  }

  return blocks;
}

function sanitizeDocxAnchor(name) {
  const raw = String(name || '').trim();
  if (!raw || raw.startsWith('_')) return '';
  return raw.replace(/[^\w\-:.]/g, '_');
}

function getDocxParagraphMeta(block) {
  const pPr = block.match(/<w:pPr\b[\s\S]*?<\/w:pPr>/)?.[0] || '';
  const heading = Number((pPr.match(/<w:pStyle\b[^>]*w:val="Heading([1-6])"/i) || [])[1] || 0);
  const styleName = (pPr.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i) || [])[1] || '';
  const align = (pPr.match(/<w:jc\b[^>]*w:val="([^"]+)"/i) || [])[1] || '';
  const indentLeftTwip = Number((pPr.match(/<w:ind\b[^>]*w:left="(\d+)"/i) || [])[1] || 0);
  const spacingBeforeTwip = Number((pPr.match(/<w:spacing\b[^>]*w:before="(\d+)"/i) || [])[1] || 0);
  const spacingAfterTwip = Number((pPr.match(/<w:spacing\b[^>]*w:after="(\d+)"/i) || [])[1] || 0);
  const lineTwip = Number((pPr.match(/<w:spacing\b[^>]*w:line="(\d+)"/i) || [])[1] || 0);
  return {
    heading: heading >= 1 && heading <= 6 ? heading : 0,
    align,
    isToc: /^TOC\d+$/i.test(styleName),
    indentLeftTwip,
    spacingBeforeTwip,
    spacingAfterTwip,
    lineTwip
  };
}

function getDocxRunStyle(runXml) {
  const rPr = runXml.match(/<w:rPr\b[\s\S]*?<\/w:rPr>/)?.[0] || '';
  const color = ((rPr.match(/<w:color\b[^>]*w:val="([0-9A-Fa-f]{6})"/) || [])[1] || '').toUpperCase();
  const fontAscii = (rPr.match(/<w:rFonts\b[^>]*w:ascii="([^"]+)"/) || [])[1] || '';
  const fontEastAsia = (rPr.match(/<w:rFonts\b[^>]*w:eastAsia="([^"]+)"/) || [])[1] || '';
  const fontHintRaw = fontEastAsia || fontAscii;
  const fontHint = ['新細明體', '宋体', 'MS PGothic'].includes(fontHintRaw) ? 'Georgia' : fontHintRaw;
  const sizeHalfPoints = Number((rPr.match(/<w:sz\b[^>]*w:val="(\d+)"/) || [])[1] || 0);
  const styles = [];
  if (isDocxTogglePropertyEnabled(rPr, 'b')) styles.push('font-weight:700');
  if (isDocxTogglePropertyEnabled(rPr, 'i')) styles.push('font-style:italic');
  if (/<w:u\b[^>]*w:val="(?!none)[^"]+"/.test(rPr) || /<w:u(?:\b[^>]*)?\/>/.test(rPr)) styles.push('text-decoration:underline');
  if (color) styles.push(`color:#${color}`);
  if (sizeHalfPoints > 0) styles.push(`font-size:${(sizeHalfPoints / 2).toFixed(1).replace(/\.0$/, '')}pt`);
  if (fontHint) styles.push(`font-family:${JSON.stringify(fontHint)},${DOCX_RUN_FALLBACK_SERIF_STACK}`);
  return styles.join(';');
}

function isDocxTogglePropertyEnabled(xml, tagName) {
  const re = new RegExp(`<w:${tagName}\\b([^>]*)/>|<w:${tagName}\\b([^>]*)>([\\s\\S]*?)</w:${tagName}>`, 'i');
  const match = re.exec(String(xml || ''));
  if (!match) return false;
  const attrs = `${match[1] || ''} ${match[2] || ''} ${match[3] || ''}`;
  const valMatch = attrs.match(/\bw:val="([^"]+)"/i);
  if (!valMatch) return true;
  return !/^(?:0|false|off)$/i.test(valMatch[1].trim());
}

function renderDocxRunInner(runXml, mediaMap) {
  const parts = [];
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^/>]*\/>|<w:br\b[^/>]*\/>|<w:cr\b[^/>]*\/>|<w:drawing\b[\s\S]*?<\/w:drawing>/g;
  let match;
  while ((match = tokenRe.exec(runXml))) {
    if (match[1] != null) {
      parts.push(escapeXml(decodeXmlEntities(match[1])));
      continue;
    }
    if (match[0].startsWith('<w:tab')) {
      parts.push('&nbsp;&nbsp;&nbsp;&nbsp;');
      continue;
    }
    if (match[0].startsWith('<w:br') || match[0].startsWith('<w:cr')) {
      parts.push('<br>');
      continue;
    }
    if (match[0].startsWith('<w:drawing')) {
      const embed = match[0].match(/r:embed="([^"]+)"/);
      const src = embed ? mediaMap[embed[1]] : '';
      if (src) parts.push(`<img class="docx-image" src="${src}" alt="">`);
    }
  }
  return parts.join('');
}

function renderDocxRun(runXml, mediaMap) {
  const inner = renderDocxRunInner(runXml, mediaMap);
  if (!inner) return '';
  const style = getDocxRunStyle(runXml);
  if (style) return `<span style="${escapeXml(style)}">${inner}</span>`;
  return inner;
}

function getDocxNodeInnerXml(xml, tagName) {
  const source = String(xml || '');
  const startRe = new RegExp(`^<${tagName}\\b[^>]*>`, 'i');
  const endRe = new RegExp(`</${tagName}>$`, 'i');
  return source.replace(startRe, '').replace(endRe, '');
}

function renderDocxHyperlink(xml, mediaMap, rels) {
  const anchor = sanitizeDocxAnchor((xml.match(/w:anchor="([^"]+)"/) || [])[1] || '');
  const relId = (xml.match(/r:id="([^"]+)"/) || [])[1] || '';
  const rel = rels[relId];
  const href = anchor ? `#${anchor}` : (rel?.target || '');
  const innerXml = getDocxNodeInnerXml(xml, 'w:hyperlink');
  if (!href) return renderDocxInline(innerXml, mediaMap, rels);
  const attrs = rel?.external ? ' target="_blank" rel="noopener noreferrer"' : '';
  const label = renderDocxInline(innerXml, mediaMap, rels) || escapeXml(href);
  return `<a class="docx-link" href="${escapeXml(href)}"${attrs}>${label}</a>`;
}

function renderDocxInline(xml, mediaMap, rels) {
  const parts = [];
  const tokenRe = /<w:bookmarkStart\b[^>]*w:name="([^"]+)"[^>]*\/>|<w:hyperlink\b[\s\S]*?<\/w:hyperlink>|<w:r\b[\s\S]*?<\/w:r>|<w:fldSimple\b[\s\S]*?<\/w:fldSimple>|<w:lastRenderedPageBreak\/>/g;
  let match;
  while ((match = tokenRe.exec(xml))) {
    const token = match[0];
    if (match[1] != null) {
      const id = sanitizeDocxAnchor(match[1]);
      if (id) parts.push(`<span id="${escapeXml(id)}" class="docx-anchor"></span>`);
      continue;
    }
    if (token.startsWith('<w:hyperlink')) {
      parts.push(renderDocxHyperlink(token, mediaMap, rels));
      continue;
    }
    if (token.startsWith('<w:fldSimple')) {
      parts.push(renderDocxInline(getDocxNodeInnerXml(token, 'w:fldSimple'), mediaMap, rels));
      continue;
    }
    if (token.startsWith('<w:lastRenderedPageBreak')) {
      parts.push('<span class="docx-page-divider" aria-hidden="true"></span>');
      continue;
    }
    parts.push(renderDocxRun(token, mediaMap));
  }
  return parts.join('');
}

function decodeDocxHtmlText(html) {
  return decodeXmlEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
  );
}

function renderDocxParagraphBlocks(block, mediaMap, rels) {
  const meta = getDocxParagraphMeta(block);
  const inlineHtml = renderDocxInline(block, mediaMap, rels);
  const tag = meta.heading ? `h${meta.heading}` : 'p';
  const classes = ['docx-paragraph'];
  if (!meta.heading) classes.push('docx-body-paragraph');
  if (meta.heading) classes.push(`docx-heading-${meta.heading}`);
  if (meta.isToc) classes.push('docx-toc-entry');
  if (meta.align) classes.push(`docx-align-${meta.align}`);
  const plainText = decodeDocxHtmlText(inlineHtml);
  const hasImage = /<img\b/i.test(inlineHtml);
  const isEmpty = !plainText.trim() && !hasImage;
  if (isEmpty) classes.push('docx-empty');
  const paragraphStyles = [];
  if (meta.indentLeftTwip > 0) paragraphStyles.push(`padding-left:${(meta.indentLeftTwip / 567).toFixed(3)}cm`);
  if (meta.spacingBeforeTwip > 0) paragraphStyles.push(`margin-top:${(meta.spacingBeforeTwip / 567).toFixed(3)}cm`);
  if (meta.spacingAfterTwip > 0) paragraphStyles.push(`margin-bottom:${(meta.spacingAfterTwip / 567).toFixed(3)}cm`);
  if (meta.lineTwip > 0) paragraphStyles.push(`line-height:${Math.max(1.2, meta.lineTwip / 240).toFixed(2)}`);
  const styleAttr = paragraphStyles.length ? ` style="${paragraphStyles.join(';')}"` : '';
  const html = `<${tag} class="${classes.join(' ')}" data-empty="${isEmpty ? 'true' : 'false'}"${styleAttr}>${inlineHtml || '&nbsp;'}</${tag}>`;
  return [{
    type: 'paragraph',
    html,
    splittable: false,
    meta: {
      ...meta,
      isEmpty,
      hasImage,
      textLength: plainText.trim().length,
      hasCustomSpacing: meta.spacingBeforeTwip > 0 || meta.spacingAfterTwip > 0 || meta.lineTwip > 0
    }
  }];
}

function renderDocxTable(block, mediaMap, rels) {
  const rows = block.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || [];
  const body = rows.map(row => {
    const cells = row.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
    const cols = cells.map(cell => {
      const innerBlocks = getTopLevelDocxBlocks(cell, ['p']);
      const html = innerBlocks
        .flatMap(entry => renderDocxParagraphBlocks(entry.xml, mediaMap, rels))
        .filter(entry => entry.type === 'paragraph')
        .map(entry => entry.html)
        .join('');
      return `<td>${html || '<p class="docx-paragraph docx-empty">&nbsp;</p>'}</td>`;
    }).join('');
    return `<tr>${cols}</tr>`;
  }).join('');
  return `<div class="docx-table-wrap"><table class="docx-table">${body}</table></div>`;
}

function getDominantRoundedMetric(values, step = 0.05) {
  const stats = new Map();
  values.forEach(value => {
    if (!Number.isFinite(value) || value <= 0) return;
    const rounded = Math.round(value / step) * step;
    const key = rounded.toFixed(2);
    stats.set(key, (stats.get(key) || 0) + 1);
  });
  let winner = 0;
  let count = 0;
  stats.forEach((value, key) => {
    if (value > count) {
      count = value;
      winner = Number(key);
    }
  });
  return { value: winner, count };
}

function detectDocxLayoutMode(blocks) {
  const paragraphs = (blocks || [])
    .filter(block => block?.type === 'paragraph' && block.meta)
    .map(block => block.meta);
  const bodyParagraphs = paragraphs.filter(meta =>
    !meta.heading &&
    !meta.isToc &&
    !meta.hasImage &&
    meta.textLength > 0
  );
  if (bodyParagraphs.length < 4) return 'preserve';

  const lineValues = bodyParagraphs
    .map(meta => meta.lineTwip > 0 ? Number((meta.lineTwip / 240).toFixed(2)) : 0)
    .filter(Boolean);
  const dominantLine = getDominantRoundedMetric(lineValues, 0.05);
  const matchingLineCount = bodyParagraphs.filter(meta => {
    if (!(meta.lineTwip > 0) || !(dominantLine.value > 0)) return true;
    const current = meta.lineTwip / 240;
    return Math.abs(current - dominantLine.value) <= 0.16;
  }).length;
  const customSpacingCount = bodyParagraphs.filter(meta =>
    meta.spacingBeforeTwip > 240 ||
    meta.spacingAfterTwip > 240 ||
    meta.indentLeftTwip > 720 ||
    (meta.align && meta.align !== 'left')
  ).length;
  const compactLineCount = bodyParagraphs.filter(meta => meta.lineTwip > 0 && (meta.lineTwip / 240) < 1.9).length;

  const lineConsistency = matchingLineCount / bodyParagraphs.length;
  const customSpacingRatio = customSpacingCount / bodyParagraphs.length;
  const compactLineRatio = compactLineCount / bodyParagraphs.length;

  if (
    lineConsistency >= 0.8 &&
    customSpacingRatio <= 0.18 &&
    compactLineRatio >= 0.55
  ) {
    return 'reading';
  }
  return 'preserve';
}

function extractDocxHtmlBlocks(absPath) {
  const archiveBuffer = fs.readFileSync(absPath);
  const documentXml = getZipEntryBuffer(absPath, 'word/document.xml', archiveBuffer).toString('utf8');
  const rels = getDocxRelationships(absPath, archiveBuffer);
  const mediaMap = getDocxMediaMap(absPath, rels, archiveBuffer);
  const blocks = [];
  const diagnostics = [];

  getTopLevelDocxBlocks(documentXml, ['p', 'tbl'], diagnostics).forEach(entry => {
    if (entry.tag === 'p') {
      blocks.push(...renderDocxParagraphBlocks(entry.xml, mediaMap, rels));
      return;
    }
    if (entry.tag === 'tbl') {
      blocks.push({ type: 'table', html: renderDocxTable(entry.xml, mediaMap, rels), splittable: false });
    }
  });

  if (diagnostics.length) {
    const first = diagnostics[0];
    console.warn(
      `[docx] block extraction truncated for ${path.basename(absPath)} after ${first.blockCount} blocks at offset ${first.offset}/${first.sourceLength} near: ${first.snippet}`
    );
  } else if (DOCX_PARSER_DEBUG) {
    console.log(`[docx] parsed ${path.basename(absPath)} into ${blocks.length} preview blocks`);
  }

  return {
    blocks,
    layoutMode: detectDocxLayoutMode(blocks),
    diagnostics
  };
}

const docxPreviewCache = new Map();
const DOCX_PREVIEW_CACHE_MAX_ENTRIES = 12;

function getCachedDocxHtmlBlocks(absPath) {
  const stat = fs.statSync(absPath);
  const version = `${stat.size}:${stat.mtimeMs}`;
  const cached = docxPreviewCache.get(absPath);
  if (cached?.version === version) {
    docxPreviewCache.delete(absPath);
    docxPreviewCache.set(absPath, cached);
    return cached.preview;
  }
  const preview = extractDocxHtmlBlocks(absPath);
  docxPreviewCache.set(absPath, { version, preview });
  while (docxPreviewCache.size > DOCX_PREVIEW_CACHE_MAX_ENTRIES) {
    const oldestKey = docxPreviewCache.keys().next().value;
    docxPreviewCache.delete(oldestKey);
  }
  return preview;
}

async function extractLegacyDocHtmlBlocks(absPath) {
  const document = await wordExtractor.extract(absPath);
  const body = String(document.getBody({ filterUnicode: false }) || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '');
  const lines = body.split('\n');
  while (lines.length > 1 && !lines[lines.length - 1].trim()) lines.pop();
  const readableLines = lines.some(line => line.trim())
    ? lines
    : ['這份文件沒有可顯示的文字內容。'];
  const blocks = readableLines.map(line => {
    const isEmpty = !line.trim();
    const classes = ['docx-paragraph', 'docx-body-paragraph'];
    if (isEmpty) classes.push('docx-empty');
    return {
      type: 'paragraph',
      text: line,
      splittable: true,
      html: `<p class="${classes.join(' ')}" data-empty="${isEmpty ? 'true' : 'false'}">${isEmpty ? '&nbsp;' : escapeXml(line)}</p>`
    };
  });
  return { blocks, layoutMode: 'reading', diagnostics: [] };
}

function decodeTextBuffer(buf) {
  if (!buf?.length) return { text: '', encoding: 'utf8', bom: null };
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { text: buf.slice(3).toString('utf8'), encoding: 'utf8', bom: 'utf8' };
  }
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return { text: buf.slice(2).toString('utf16le'), encoding: 'utf16le', bom: 'utf16le' };
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1] ?? 0;
      swapped[i - 1] = buf[i];
    }
    return { text: swapped.toString('utf16le'), encoding: 'utf16be', bom: 'utf16be' };
  }

  const utf8 = buf.toString('utf8');
  let utf8Strict = null;
  try {
    utf8Strict = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {}
  const replacementCount = (utf8.match(/\uFFFD/g) || []).length;
  const utf16ZeroCount = [...buf].filter((byte, idx) => idx % 2 === 1 && byte === 0).length;
  if (utf16ZeroCount > buf.length / 6) {
    return { text: buf.toString('utf16le').replace(/^\uFEFF/, ''), encoding: 'utf16le', bom: null };
  }
  // If the buffer is valid UTF-8, prefer it directly instead of letting
  // legacy encodings win via heuristic scoring on Japanese/CJK text.
  if (utf8Strict !== null) {
    return { text: utf8Strict.replace(/^\uFEFF/, ''), encoding: 'utf8', bom: null };
  }
  const COMMON_CJK_CHARS = [
    '的一是在不了有人我他這個們來到時大地為子中你說生國年著就那和要她出也得裡後自以會家可下而過天去能對小多然於心學之都好看起發當沒成只如事把還用第樣道想作種開美總從無情己面最女但現前些所同日手又行意動方期它頭經長兒回位分愛老因很給名法間斯知世什兩次使身者被高已親其進此話常與活正感以及让讓點應'
  ].join('');
  const COMMON_CJK_WORDS = [
    '機制', '設計', '說明', '規則', '資料', '角色', '場景', '內容',
    '檔案', '編輯', '歷史', '版本', '測試', '輸入', '輸出', '空白',
    '段落', '符號', '格式', '尋找', '取代'
  ];
  const COMMON_JP_WORDS = [
    'シナリオ', 'ハンドアウト', 'キャラクター', 'セッション', 'シーン', '情報',
    '探索者', '目星', '聞き耳', 'アイデア', 'SAN', '推奨', '概要',
    '導入', '終了', '秘匿', '公開', '技能', '時間', '人数'
  ];
  const COMMON_JP_KANJI = [
    '本', '文', '問', '死', '定', '義', '告', '知', '年', '月', '日', '時', '間',
    '人', '物', '場', '合', '前', '後', '上', '下', '中', '大', '小', '出', '入',
    '見', '行', '来', '気', '心', '名', '何', '事', '者', '生', '会', '話', '家',
    '手', '目', '耳', '情', '報', '探', '索', '者', '導', '入', '終', '了', '公',
    '開', '技', '能', '設', '定', '役', '割', '相', '手', '部', '屋', '扉', '声'
  ];
  const COMMON_JP_CHARS = 'のにをたがでてとしれさあるいるもするからなこととしていくられるへるやだですます';
  const COMMON_CJK_CHAR_RE = new RegExp('[' + COMMON_CJK_CHARS + ']', 'gu');
  const HAN_RE = /\p{Script=Han}/gu;
  const HIRAGANA_KATAKANA_RE = /[\u3040-\u30FF]/gu;
  const PRINTABLE_RE = /[\t\n\r\u0020-\u007E\u00A0-\u024F\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/gu;
  const SUSPICIOUS_RE = /[ □ ▲△◆◇○◎●☆★※〒→←↑↓╳╱╲]|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu;
  const MOJIBAKE_RE = /[螟譛縺繧繝莠蜈逕荳莉驛鬮鞜魍鮖籖]/gu;
  function scoreDecodedText(text, encoding) {
    const value = String(text || '');
    if (!value) return Number.NEGATIVE_INFINITY;
    const length = value.length || 1;
    const replacement = (value.match(/\uFFFD/g) || []).length;
    const suspicious = (value.match(SUSPICIOUS_RE) || []).length;
    const hanCount = (value.match(HAN_RE) || []).length;
    const kanaCount = (value.match(HIRAGANA_KATAKANA_RE) || []).length;
    const commonCharCount = (value.match(COMMON_CJK_CHAR_RE) || []).length;
    const commonJpCharCount = [...COMMON_JP_CHARS].reduce((count, char) => count + (value.includes(char) ? 1 : 0), 0);
    const commonJpKanjiCount = COMMON_JP_KANJI.reduce((count, char) => count + (value.includes(char) ? 1 : 0), 0);
    const commonWordCount = COMMON_CJK_WORDS.reduce((count, word) => count + (value.includes(word) ? 1 : 0), 0);
    const commonJpWordCount = COMMON_JP_WORDS.reduce((count, word) => count + (value.includes(word) ? 1 : 0), 0);
    const mojibakeCount = (value.match(MOJIBAKE_RE) || []).length;
    const printableCount = (value.match(PRINTABLE_RE) || []).length;
    const looksJapanese = kanaCount >= Math.max(2, length * 0.015) || commonJpWordCount > 0;
    const effectiveJpKanjiCount = looksJapanese ? commonJpKanjiCount : 0;
    const commonHanRatio = hanCount > 0 ? (commonCharCount + effectiveJpKanjiCount) / hanCount : 0;
    let score = 0;
    score += printableCount / length * 30;
    score += commonCharCount / Math.max(1, hanCount) * 34;
    score += commonWordCount * 3;
    score += Math.min(hanCount / length, 0.85) * 12;
    score += Math.min(kanaCount / length, 0.45) * 18;
    score += commonJpCharCount * 0.8;
    score += effectiveJpKanjiCount * 0.45;
    score += commonJpWordCount * 4;
    score -= replacement * 25;
    score -= suspicious * 6;
    score -= mojibakeCount * 1.6;
    if (/utf-?8|utf8/i.test(encoding) && replacementCount <= Math.max(1, Math.floor(buf.length / 160))) score += 8;
    if (/utf-?8|utf8/i.test(encoding) && utf8Strict !== null) score += 20;
    if (kanaCount >= Math.max(6, length * 0.05) && !/shift_jis|cp932|euc-jp|utf-?8/i.test(encoding)) score -= 18;
    if ((hanCount > 0 || kanaCount > 0) && commonCharCount === 0 && commonWordCount === 0 && commonJpWordCount === 0 && commonJpCharCount === 0) score -= 10;
    if (hanCount >= 24 && kanaCount <= 1 && commonWordCount === 0 && commonJpWordCount === 0 && commonHanRatio < 0.16) score -= 26;
    if (/big5|cp950|gb18030/i.test(encoding) && hanCount >= 24 && kanaCount <= 1 && commonHanRatio < 0.2) score -= 12;
    return score;
  }

  const candidates = [];
  function pushCandidate(text, encoding) {
    const decoded = String(text || '').replace(/^\uFEFF/, '');
    if (!decoded || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(decoded)) return;
    candidates.push({ text: decoded, encoding, bom: null, score: scoreDecodedText(decoded, encoding) });
  }

  pushCandidate(utf8Strict ?? utf8, 'utf8');
  for (const encoding of ['big5', 'cp950', 'gb18030', 'shift_jis', 'cp932', 'euc-jp', 'utf16le']) {
    try {
      pushCandidate(iconv.decode(buf, encoding), encoding);
    } catch {}
  }
  for (const encoding of ['big5', 'gb18030', 'shift_jis', 'euc-jp']) {
    try {
      pushCandidate(new TextDecoder(encoding, { fatal: true }).decode(buf), encoding);
    } catch {}
  }

  if (candidates.length) {
    candidates.sort((a, b) => b.score - a.score);
    const isJpEncoding = encoding => /shift_jis|cp932|euc-jp/i.test(String(encoding || ''));
    const isCnEncoding = encoding => /big5|cp950|gb18030/i.test(String(encoding || ''));
    const countKana = text => (String(text || '').match(HIRAGANA_KATAKANA_RE) || []).length;
    const countJpWords = text => COMMON_JP_WORDS.reduce((count, word) => count + (String(text || '').includes(word) ? 1 : 0), 0);
    const top = candidates[0];
    const bestJp = candidates.find(candidate => isJpEncoding(candidate.encoding));
    if (bestJp && isCnEncoding(top.encoding)) {
      const topKana = countKana(top.text);
      const jpKana = countKana(bestJp.text);
      const topJpWords = countJpWords(top.text);
      const jpJpWords = countJpWords(bestJp.text);
      const jpClearlyMoreJapanese =
        jpKana >= Math.max(6, topKana + 4) ||
        jpJpWords >= Math.max(2, topJpWords + 1);
      const scoreCloseEnough = bestJp.score >= top.score - 18;
      if (jpClearlyMoreJapanese && scoreCloseEnough) {
        return { text: bestJp.text, encoding: bestJp.encoding, bom: null };
      }
    }
    return { text: top.text, encoding: top.encoding, bom: null };
  }
  return { text: utf8.replace(/\uFFFD/g, ''), encoding: 'utf8', bom: null };
}

const MANUAL_TEXT_ENCODINGS = ['utf8', 'utf16le', 'utf16be', 'big5', 'cp950', 'gb18030', 'shift_jis', 'cp932', 'euc-jp'];
const TEXT_ENCODING_FAMILIES = ['jp-auto', 'zh-hant-auto', 'zh-hans-auto'];

function normalizeTextEncodingChoice(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'auto') return '';
  if (TEXT_ENCODING_FAMILIES.includes(raw)) return raw;
  if (raw === 'utf-8') return 'utf8';
  if (raw === 'utf-16le') return 'utf16le';
  if (raw === 'utf-16be') return 'utf16be';
  if (raw === 'sjis') return 'shift_jis';
  return MANUAL_TEXT_ENCODINGS.includes(raw) ? raw : '';
}

function decodeTextBufferWithEncoding(buf, encoding) {
  const normalizedEncoding = normalizeTextEncodingChoice(encoding);
  if (!normalizedEncoding) return decodeTextBuffer(buf);
  if (normalizedEncoding === 'jp-auto' || normalizedEncoding === 'zh-hant-auto' || normalizedEncoding === 'zh-hans-auto') {
    const candidates = normalizedEncoding === 'jp-auto'
      ? ['cp932', 'shift_jis', 'euc-jp']
      : normalizedEncoding === 'zh-hant-auto'
        ? ['cp950', 'big5']
        : ['gb18030'];
    const JP_WORDS = ['シナリオ', 'ハンドアウト', '探索者', '情報', '導入', '終了', '公開', '秘匿', '技能', '時間'];
    const JP_CHARS = 'のにをたがでてとしれさあるいるもするからなこととしていくられるへるやだですます';
    const CJK_WORDS = ['設定', '內容', '說明', '角色', '資料', '規則', '場景', '檔案', '編輯', '版本'];
    const PRINTABLE_RE = /[\t\n\r\u0020-\u007E\u00A0-\u024F\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/gu;
    const SUSPICIOUS_RE = /[ □ ▲△◆◇○◎●☆★※〒→←↑↓╳╱╲]|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/gu;
    const KANA_RE = /[\u3040-\u30FF]/gu;
    const scoreFamilyText = (text, family) => {
      const value = String(text || '');
      if (!value) return Number.NEGATIVE_INFINITY;
      const length = value.length || 1;
      const printable = (value.match(PRINTABLE_RE) || []).length;
      const suspicious = (value.match(SUSPICIOUS_RE) || []).length;
      if (family === 'jp-auto') {
        const kana = (value.match(KANA_RE) || []).length;
        const jpWords = JP_WORDS.reduce((count, word) => count + (value.includes(word) ? 1 : 0), 0);
        const jpChars = [...JP_CHARS].reduce((count, char) => count + (value.includes(char) ? 1 : 0), 0);
        return printable / length * 18 + kana * 1.8 + jpWords * 10 + jpChars * 0.6 - suspicious * 12;
      }
      const cjkWords = CJK_WORDS.reduce((count, word) => count + (value.includes(word) ? 1 : 0), 0);
      return printable / length * 18 + cjkWords * 6 - suspicious * 12;
    };
    let best = null;
    for (const candidate of candidates) {
      try {
        const text = iconv.decode(buf, candidate).replace(/^\uFEFF/, '');
        const score = scoreFamilyText(text, normalizedEncoding);
        if (!best || score > best.score) best = { text, encoding: candidate, bom: null, score };
      } catch {}
    }
    if (best) return { text: best.text, encoding: best.encoding, bom: best.bom };
  }
  if (normalizedEncoding === 'utf8') {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, '');
    const bom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF ? 'utf8' : null;
    return { text, encoding: 'utf8', bom };
  }
  if (normalizedEncoding === 'utf16le') {
    const hasBom = buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE;
    const text = (hasBom ? buf.slice(2) : buf).toString('utf16le').replace(/^\uFEFF/, '');
    return { text, encoding: 'utf16le', bom: hasBom ? 'utf16le' : null };
  }
  if (normalizedEncoding === 'utf16be') {
    const hasBom = buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF;
    const source = hasBom ? buf.slice(2) : buf;
    const swapped = Buffer.allocUnsafe(source.length);
    for (let i = 0; i < source.length; i += 2) {
      swapped[i] = source[i + 1] ?? 0;
      swapped[i + 1] = source[i] ?? 0;
    }
    return { text: swapped.toString('utf16le').replace(/^\uFEFF/, ''), encoding: 'utf16be', bom: hasBom ? 'utf16be' : null };
  }
  return { text: iconv.decode(buf, normalizedEncoding).replace(/^\uFEFF/, ''), encoding: normalizedEncoding, bom: null };
}

function readTextFile(absPath, preferredEncoding = '') {
  return decodeTextBufferWithEncoding(fs.readFileSync(absPath), preferredEncoding);
}

function ensureHtmlPreviewCharset(htmlText = '') {
  const html = String(htmlText || '');
  if (!html) return html;
  if (/<meta[^>]+charset\s*=/i.test(html) || /<meta[^>]+http-equiv\s*=\s*["']content-type["'][^>]*charset=/i.test(html)) {
    return html;
  }
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b([^>]*)>/i, match => `${match}\n<meta charset="utf-8">`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, match => `${match}\n<head><meta charset="utf-8"></head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`;
}

function encodeTextBuffer(text, meta = {}) {
  const normalized = String(text || '');
  if (meta.encoding === 'utf16be') {
    const le = Buffer.from(normalized, 'utf16le');
    const body = Buffer.allocUnsafe(le.length);
    for (let i = 0; i < le.length; i += 2) {
      body[i] = le[i + 1] ?? 0;
      body[i + 1] = le[i];
    }
    return meta.bom === 'utf16be' ? Buffer.concat([Buffer.from([0xFE, 0xFF]), body]) : body;
  }
  if (meta.encoding === 'utf16le') {
    const body = Buffer.from(normalized, 'utf16le');
    return meta.bom === 'utf16le' ? Buffer.concat([Buffer.from([0xFF, 0xFE]), body]) : body;
  }
  if (['big5', 'cp950', 'gb18030', 'cp932', 'shift_jis', 'euc-jp'].includes(meta.encoding)) {
    return iconv.encode(normalized, meta.encoding);
  }
  const body = Buffer.from(normalized, 'utf8');
  return meta.bom === 'utf8' ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), body]) : body;
}

function getFileTimeMeta(absPath) {
  const stat = fs.statSync(absPath);
  const createdAt = stat.birthtime instanceof Date && !Number.isNaN(stat.birthtime.getTime())
    ? stat.birthtime
    : (stat.ctime instanceof Date ? stat.ctime : stat.mtime);
  const updatedAt = stat.mtime instanceof Date ? stat.mtime : createdAt;
  return { createdAt, updatedAt };
}

function formatDateTimeToSecond(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: APP_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(date);
  const get = type => parts.find(part => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

function getTextEditMeta(item, fileKey, absPath) {
  const fileTimes = getFileTimeMeta(absPath);
  const savedMeta = item?.textEditMeta && typeof item.textEditMeta === 'object'
    ? item.textEditMeta[fileKey]
    : null;
  const savedAt = savedMeta?.savedAt ? new Date(savedMeta.savedAt) : fileTimes.updatedAt;
  const cfg = readCfg();
  const savedById = typeof savedMeta?.savedById === 'string' ? savedMeta.savedById.trim() : '';
  const savedByUser = savedById ? getAuthUserById(cfg, savedById) : null;
  return {
    createdAt: fileTimes.createdAt,
    createdAtLabel: normalizeTextCreatedAtDate(savedMeta?.createdAtDate) || formatDateTimeToSecond(fileTimes.createdAt).slice(0, 10),
    savedAt: Number.isNaN(savedAt?.getTime?.()) ? fileTimes.updatedAt : savedAt,
    savedBy: savedByUser?.username || (typeof savedMeta?.savedBy === 'string' ? savedMeta.savedBy.trim() : '')
  };
}

function normalizeTextCreatedAtDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return '';
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : '';
}

function getTextHistoryPath(collection, itemId, fileKey) {
  const collectionKey = sanitizeCollectionKey(collection || 'scenario');
  const itemKey = String(itemId || 'item').replace(/[^a-zA-Z0-9_-]+/g, '_') || 'item';
  const fileName = path.posix.basename(String(fileKey || 'document.txt'));
  const safeBase = sanitizeDownloadName(path.parse(fileName).name || 'document', 'document');
  const digest = sha256(`${collectionKey}:${itemKey}:${fileKey || ''}`).slice(0, 16);
  return path.join(TEXT_HISTORY_DIR, collectionKey, `${itemKey}__${safeBase}__${digest}.json`);
}

function normalizeTextTocEntry(entry, fallbackKind = 'manual') {
  if (!entry || typeof entry !== 'object' || typeof entry.label !== 'string') return null;
  const kind = entry.kind === 'auto' || entry.kind === 'hidden' || entry.kind === 'manual'
    ? entry.kind
    : fallbackKind;
  return {
    id: String(entry.id || `${kind}-${Date.now()}`).slice(0, 200),
    kind,
    label: String(entry.label || '未命名項目').slice(0, 500),
    start: Math.max(0, Number(entry.start) || 0),
    end: Math.max(0, Number(entry.end) || 0),
    sourceIndex: Math.max(0, Number(entry.sourceIndex) || 0),
    lineCount: Math.max(1, Number(entry.lineCount) || 1),
    text: String(entry.text || '').slice(0, TEXT_TOC_MAX_TEXT_LENGTH),
    anchorBefore: String(entry.anchorBefore || '').slice(0, 500),
    anchorAfter: String(entry.anchorAfter || '').slice(0, 500),
    removed: !!entry.removed
  };
}

function normalizeTextTocState(state) {
  if (!state || typeof state !== 'object') return null;
  if (!Array.isArray(state.manualTocEntries) && !Array.isArray(state.tocEntries)) return null;
  const manualTocEntries = (Array.isArray(state.manualTocEntries) ? state.manualTocEntries : [])
    .slice(0, TEXT_TOC_MAX_ENTRIES)
    .map(entry => normalizeTextTocEntry(entry, entry?.kind === 'hidden' ? 'hidden' : 'manual'))
    .filter(Boolean);
  const tocEntries = (Array.isArray(state.tocEntries) ? state.tocEntries : [])
    .slice(0, TEXT_TOC_MAX_ENTRIES)
    .map(entry => normalizeTextTocEntry(entry, entry?.kind === 'auto' ? 'auto' : 'manual'))
    .filter(Boolean);
  const savedAt = Number(state.savedAt);
  return {
    manualTocEntries,
    tocEntries,
    activeTocEntryId: typeof state.activeTocEntryId === 'string' ? state.activeTocEntryId.slice(0, 200) : '',
    tocOrderIds: (Array.isArray(state.tocOrderIds) ? state.tocOrderIds : [])
      .slice(0, TEXT_TOC_MAX_ENTRIES * 2)
      .map(id => String(id || '').slice(0, 200))
      .filter(Boolean),
    savedAt: Number.isFinite(savedAt) && savedAt > 0 ? savedAt : Date.now(),
    savedById: typeof state.savedById === 'string' ? state.savedById.slice(0, 200) : '',
    savedBy: typeof state.savedBy === 'string' ? state.savedBy.slice(0, 500) : ''
  };
}

function readTextHistoryData(collection, itemId, fileKey) {
  const historyPath = getTextHistoryPath(collection, itemId, fileKey);
  if (!fs.existsSync(historyPath)) return { versions: [], tocState: null };
  const raw = readJSON(historyPath, {});
  return {
    versions: Array.isArray(raw?.versions) ? raw.versions : [],
    tocState: normalizeTextTocState(raw?.tocState)
  };
}

function writeTextHistoryData(collection, itemId, fileKey, data = {}) {
  const historyPath = getTextHistoryPath(collection, itemId, fileKey);
  const versions = Array.isArray(data?.versions) ? data.versions : [];
  const tocState = normalizeTextTocState(data?.tocState);
  if (!versions.length && !tocState) {
    if (fs.existsSync(historyPath)) fs.unlinkSync(historyPath);
    return;
  }
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  writeJSON(historyPath, { versions, ...(tocState ? { tocState } : {}) });
}

function readTextHistoryVersions(collection, itemId, fileKey) {
  return readTextHistoryData(collection, itemId, fileKey).versions;
}

function writeTextHistoryVersions(collection, itemId, fileKey, versions) {
  const data = readTextHistoryData(collection, itemId, fileKey);
  writeTextHistoryData(collection, itemId, fileKey, { ...data, versions });
}

function readTextTocState(collection, itemId, fileKey) {
  return readTextHistoryData(collection, itemId, fileKey).tocState;
}

function writeTextTocState(collection, itemId, fileKey, state) {
  const tocState = normalizeTextTocState(state);
  if (!tocState) return null;
  const data = readTextHistoryData(collection, itemId, fileKey);
  writeTextHistoryData(collection, itemId, fileKey, { ...data, tocState });
  return tocState;
}

function appendTextHistoryVersion(collection, item, fileKey, entry) {
  const data = readTextHistoryData(collection, item?.id, fileKey);
  const versions = data.versions;
  const last = versions.length ? versions[versions.length - 1] : null;
  const tocState = normalizeTextTocState(entry.tocState) || data.tocState;
  const nextEntry = {
    id: crypto.randomUUID(),
    savedAt: entry.savedAt,
    savedById: entry.savedById || '',
    savedBy: entry.savedBy || '',
    mode: entry.mode === 'auto' ? 'auto' : 'manual',
    filename: entry.filename || path.posix.basename(fileKey || 'document.txt'),
    text: typeof entry.text === 'string' ? entry.text : '',
    ...(tocState ? { tocState } : {})
  };
  if (
    last &&
    last.text === nextEntry.text &&
    last.filename === nextEntry.filename
  ) {
    last.savedAt = nextEntry.savedAt;
    last.savedById = nextEntry.savedById;
    last.savedBy = nextEntry.savedBy;
    last.mode = nextEntry.mode;
    if (tocState) last.tocState = tocState;
    writeTextHistoryData(collection, item?.id, fileKey, { versions, tocState });
    return versions;
  }
  versions.push(nextEntry);
  writeTextHistoryData(collection, item?.id, fileKey, { versions, tocState });
  return versions;
}

function moveTextHistoryVersions(collection, itemId, fromFileKey, toFileKey) {
  if (!fromFileKey || !toFileKey || fromFileKey === toFileKey) return;
  const fromPath = getTextHistoryPath(collection, itemId, fromFileKey);
  if (!fs.existsSync(fromPath)) return;
  const data = readTextHistoryData(collection, itemId, fromFileKey);
  writeTextHistoryData(collection, itemId, toFileKey, data);
  if (fs.existsSync(fromPath)) fs.unlinkSync(fromPath);
}

function listTextHistoryFiles(dirPath = TEXT_HISTORY_DIR) {
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const abs = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTextHistoryFiles(abs));
      continue;
    }
    if (entry.isFile() && abs.toLowerCase().endsWith('.json')) files.push(abs);
  }
  return files;
}

function pruneExpiredTextHistoryFiles(now = Date.now()) {
  const removed = [];
  for (const historyPath of listTextHistoryFiles()) {
    const raw = readJSON(historyPath, {});
    const versions = Array.isArray(raw?.versions) ? raw.versions : [];
    const tocState = normalizeTextTocState(raw?.tocState);
    if (!versions.length) {
      if (tocState) continue;
      try { fs.unlinkSync(historyPath); removed.push(historyPath); } catch {}
      continue;
    }
    const lastVersion = versions[versions.length - 1] || {};
    const lastSavedAtMs = Number(new Date(lastVersion.savedAt || 0));
    if (!Number.isFinite(lastSavedAtMs) || now - lastSavedAtMs < TEXT_HISTORY_RETENTION_MS) continue;
    try {
      if (tocState) writeJSON(historyPath, { versions: [], tocState });
      else fs.unlinkSync(historyPath);
      removed.push(historyPath);
    } catch {}
  }
  return removed;
}

function formatReadOnlyMeta(options = {}) {
  const createdAtLabel = escapeXml(String(options.createdAtLabel || '').trim().slice(0, 10));
  const updatedAtLabel = escapeXml(options.updatedAtLabel || '');
  const updatedByLabel = escapeXml(options.updatedByLabel || '');
  if (!updatedAtLabel && !updatedByLabel) return '';
  return `<div class="meta-times">
    ${options.canEditCreatedAt && createdAtLabel ? `<button type="button" id="updatedAtText" class="created-at-trigger" data-created-date="${createdAtLabel}" data-created-at="建立時間：${createdAtLabel}" aria-label="修改建立時間" aria-haspopup="dialog">${updatedAtLabel}</button>` : `<time id="updatedAtText"${createdAtLabel ? ` data-created-at="建立時間：${createdAtLabel}"` : ''}>${updatedAtLabel}</time>`}
    <span class="meta-dot" id="updatedDot"${updatedAtLabel && updatedByLabel ? '' : ' style="display:none"'} aria-hidden="true"></span>
    <span id="updatedByWrap"${updatedByLabel ? '' : ' style="display:none"'}><span id="updatedByText">${updatedByLabel}</span></span>
  </div>`;
}

/*
function getPreviewSourceText(file) {
  if (!file?.abs || !fs.existsSync(file.abs)) throw new Error('找不到預覽來源檔案');
  if (file.ext === '.txt') {
    return fs.readFileSync(file.abs, 'utf8');
  }
  if (file.ext === '.docx') {
    return extractDocxText(file.abs);
  }
  throw new Error('這個檔案格式目前不支援線上閱覽');
}

function normalizePreviewText(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  return raw || '這份文件沒有可顯示的文字內容。';
}

*/
function getPreviewSourceText(file, preferredEncoding = '') {
  if (!file?.abs || !fs.existsSync(file.abs)) throw new Error('Preview source file was not found.');
  if (file.ext === '.txt') {
    return readTextFile(file.abs, preferredEncoding).text;
  }
  if (file.ext === '.docx') {
    return extractDocxText(file.abs);
  }
  throw new Error('This file type is not supported for online preview.');
}

function normalizePreviewText(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  return raw || 'This document does not contain readable text for preview.';
}

function renderDocxPreviewPage(item, file, blocks = [], options = {}) {
  const previewLabel = getPreviewLabel(file);
  const docxMainTitleRaw = path.parse(file?.name || path.basename(file?.key || 'document')).name || previewLabel;
  const docxMetaTitleRaw = item?.translatedTitle || item?.title || docxMainTitleRaw;
  const pageTitle = escapeXml(docxMainTitleRaw);
  const docxMetaTitle = escapeXml(docxMetaTitleRaw);
  const kind = 'Docx 文件閱覽';
  const docxLayoutMode = options.layoutMode === 'reading' ? 'reading' : 'preserve';
  const blockHtml = blocks.map((block, idx) => {
    if (block.type === 'pagebreak') return `<hr class="docx-page-divider" data-idx="${idx}">`;
    return `<div class="docx-block" data-kind="${escapeXml(block.type)}" data-idx="${idx}">${block.html}</div>`;
  }).join('');
  const scrollMemoryScript = renderPreviewScrollMemoryScript(options.scrollMemoryKey || '');

  const noContextMenuScript = options.disableContextMenu ? `\n  ${getNoContextMenuScript()}` : '';
  const openccScript = `\n  <script src="/vendor/opencc-js/full.js"></script>`;
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${pageTitle}</title>
  ${PREVIEW_NOTO_FONT_LINKS}
  <style>
    :root{
      --bg:#fff;--text:#222;--muted:#777;--line:#e8e8e8;--link:#2f6db5;
    }
    html[data-theme="dark"]{
      --bg:#111118;--text:#ece7df;--muted:#9a958d;--line:#2a2a34;--link:#8fb6ff;
    }
    *{box-sizing:border-box}
    html,body{margin:0;padding:0;background:var(--bg);color:var(--text)}
    body{
      font-family:${PREVIEW_SERIF_FONT_STACK};
      text-rendering:optimizeLegibility;
      -webkit-font-smoothing:antialiased;
      transition:background .2s ease,color .2s ease;
    }
    .page{width:min(100%,720px);margin:0 auto;padding:48px 24px 72px}
    .topbar{display:flex;align-items:center;justify-content:space-between;min-height:30px;gap:16px;margin-bottom:16px}
    .brand{height:30px;display:inline-flex;align-items:center;font-size:14px;line-height:1;letter-spacing:.08em;color:var(--muted);text-transform:uppercase;white-space:nowrap}
    .actions{height:30px;display:flex;align-items:center;gap:10px}
    .action-btn{
      border:none;background:transparent;color:var(--muted);padding:1px 2px 0;
      font:inherit;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;height:30px;line-height:1;appearance:none;-webkit-appearance:none
    }
    .action-btn:hover{color:var(--text)}
    .icon-btn{
      width:30px;height:30px;border:none;background:transparent;color:var(--muted);
      display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0
    }
    .icon-btn:hover{color:var(--text)}
    .icon{width:18px;height:18px;display:block}
    .meta{margin-bottom:18px}
    .title{margin:0;font-size:28px;line-height:1.32;font-weight:700;letter-spacing:.01em}
    .article{
      font-size:16px;line-height:1.92;letter-spacing:.01em;word-break:break-word;
    }
    .docx-block + .docx-block{margin-top:0}
.docx-paragraph{margin:0;white-space:pre-wrap;word-break:break-word;line-height:1.92;font-size:16px}
    .docx-heading-1,.docx-heading-2,.docx-heading-3,.docx-heading-4,.docx-heading-5,.docx-heading-6{font-family:inherit;font-weight:700;line-height:1.35}
    .docx-heading-1,.docx-heading-2{margin:2.4em 0 .9em;font-size:28px}
    .docx-heading-3{margin:2.1em 0 .85em;font-size:24px}
    .docx-heading-4{margin:1.8em 0 .8em;font-size:20px}
    .docx-heading-5,.docx-heading-6{font-size:1rem}
    .docx-align-center{text-align:center}
    .docx-align-right{text-align:right}
    .docx-align-both{text-align:justify}
    .docx-toc-entry{font-size:1rem}
    .docx-empty{opacity:.55}
    .docx-reading-layout .docx-body-paragraph{
      margin-top:0 !important;
      margin-bottom:0 !important;
      line-height:1.92 !important;
    }
    .docx-reading-layout .docx-body-paragraph[data-empty="true"]{
      min-height:1.92em;
    }
    .docx-image{display:block;max-width:100%;height:auto;margin:1.5em auto;border-radius:0;cursor:zoom-in}
    .docx-table-wrap{overflow-x:auto;margin:0 0 1.2em}
    .docx-table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:15px;line-height:1.7}
    .docx-table td,.docx-table th{border:1px solid var(--line);padding:10px 12px;vertical-align:top}
    .docx-table p{margin:0 0 .7em}
    .docx-table p:last-child{margin-bottom:0}
    .docx-link,.article a{color:var(--link);text-decoration:none}
    .docx-link:hover,.article a:hover{text-decoration:underline}
    .docx-anchor{display:block;position:relative;top:-8px;visibility:hidden}
    .docx-page-divider{border:none;border-top:1px solid var(--line);margin:2em 0}
    .article blockquote{margin:1.8em 0;padding-left:18px;border-left:3px solid #d7d7d7;color:#444}
    html[data-theme="dark"] .article blockquote{border-left-color:#8f8679;color:#d2cbc2}
    .docx-zoom{position:fixed;inset:0;display:none;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.72);z-index:999}
    .docx-zoom.on{display:flex}
    .docx-zoom img{max-width:min(96vw,1400px);max-height:92vh;object-fit:contain;border:1px solid rgba(255,255,255,.18);background:#000}
    .divider{height:1px;background:var(--line);margin:0 0 36px}
    .footer{margin-top:44px;padding-top:14px;border-top:1px solid var(--line);font-size:14px;color:var(--muted);text-align:center}
    @media (max-width: 720px){
      .page{padding:30px 20px 48px}
      .docx-heading-1,.docx-heading-2{font-size:24px}
      .docx-heading-3{font-size:20px}
      .docx-table{font-size:14px}
    }
  </style>
  <script>
    (() => {
      const mode = localStorage.getItem('theme-mode') === 'dark' ? 'dark' : 'light';
      document.documentElement.dataset.theme = mode;
      document.addEventListener('DOMContentLoaded', () => {
        document.body.dataset.theme = mode;
      });
    })();
  </script>
</head>
<body>
  <main class="page">
    <div class="topbar">
      <div class="brand">${docxMetaTitle}</div>
      <div class="actions">
        <button class="action-btn" id="docxCnToTwpBtn" type="button" title="简体中文 轉 繁體中文">简转繁</button>
        <button class="icon-btn" id="theme-btn" type="button" aria-label="切換顯示模式" title="切換顯示模式"></button>
      </div>
    </div>
    <header class="meta">
      <h1 class="title">${pageTitle}</h1>
    </header>
    <div class="divider" aria-hidden="true"></div>
    <article class="article ${docxLayoutMode === 'reading' ? 'docx-reading-layout' : 'docx-preserve-layout'}">${blockHtml || '<p class="docx-paragraph docx-empty">&nbsp;</p>'}</article>
    <div class="footer">Read-only preview.</div>
  </main>
  <div class="docx-zoom" id="docxZoom" aria-hidden="true"><img id="docxZoomImg" alt=""></div>
  ${openccScript}
  <script>
    const themeIcon = kind => kind === 'moon'
      ? '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>'
      : '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M21.5 12h-2.2M4.7 12H2.5M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6M18.7 18.7l-1.6-1.6M6.9 6.9 5.3 5.3"/></svg>';

    function applyTheme(theme) {
      const mode = theme === 'light' ? 'light' : 'dark';
      document.documentElement.dataset.theme = mode;
      document.body.dataset.theme = mode;
      localStorage.setItem('theme-mode', mode);
      const btn = document.getElementById('theme-btn');
      if (btn) btn.innerHTML = mode === 'light' ? themeIcon('moon') : themeIcon('sun');
    }

    function toggleTheme() {
      const next = (document.body.dataset.theme || 'dark') === 'light' ? 'dark' : 'light';
      applyTheme(next);
    }
    const zoom = document.getElementById('docxZoom');
    const zoomImg = document.getElementById('docxZoomImg');
    const article = document.querySelector('.article');
    const docxCnToTwpBtn = document.getElementById('docxCnToTwpBtn');
    const openccReady = typeof OpenCC !== 'undefined' && typeof OpenCC.Converter === 'function';
    const cnToTwp = openccReady ? OpenCC.Converter({ from: 'cn', to: 'twp' }) : null;
    let docxConverted = false;
    let docxTextNodes = null;

    function getDocxTextNodes() {
      if (docxTextNodes) return docxTextNodes;
      const nodes = [];
      if (!article) return nodes;
      const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        }
      });
      let current;
      while ((current = walker.nextNode())) {
        nodes.push({ node: current, original: current.nodeValue });
      }
      docxTextNodes = nodes;
      return nodes;
    }

    function toggleDocxCnToTwp() {
      if (!cnToTwp) {
        window.alert('繁簡轉換元件尚未載入。');
        return;
      }
      const nodes = getDocxTextNodes();
      nodes.forEach(entry => {
        entry.node.nodeValue = docxConverted ? entry.original : cnToTwp(entry.original);
      });
      docxConverted = !docxConverted;
      if (docxCnToTwpBtn) docxCnToTwpBtn.textContent = docxConverted ? '顯示原文' : '简转繁';
    }

    function openZoom(src) {
      if (!zoom || !zoomImg || !src) return;
      zoomImg.src = src;
      zoom.classList.add('on');
      zoom.setAttribute('aria-hidden', 'false');
    }

    function closeZoom() {
      if (!zoom || !zoomImg) return;
      zoom.classList.remove('on');
      zoom.setAttribute('aria-hidden', 'true');
      zoomImg.src = '';
    }

    docxCnToTwpBtn?.addEventListener('click', toggleDocxCnToTwp);
    document.getElementById('theme-btn')?.addEventListener('click', toggleTheme);
    applyTheme(localStorage.getItem('theme-mode') === 'dark' ? 'dark' : 'light');
    document.querySelectorAll('.docx-image').forEach(img => {
      img.addEventListener('click', () => openZoom(img.src));
    });
    zoom?.addEventListener('click', closeZoom);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeZoom();
    });
  </script>
  ${scrollMemoryScript}
  ${noContextMenuScript}
</body>
</html>`;
}

function splitTextNavigationBlocks(text = '') {
  const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const blocks = [];
  let paragraphIndex = 0;
  let offset = 0;
  let blockStart = -1;
  let blockLines = [];
  let blockEnd = -1;
  const pushBlock = () => {
    if (blockStart < 0 || !blockLines.length) return;
    const textValue = blockLines.join('\n');
    const firstLine = blockLines.find(line => line.trim()) || '';
    blocks.push({
      kind: 'text',
      index: paragraphIndex,
      start: blockStart,
      end: blockEnd,
      text: textValue,
      label: firstLine.replace(/\s+/g, ' ').trim() || `第 ${paragraphIndex + 1} 段`,
      lineCount: blockLines.length
    });
    paragraphIndex += 1;
    blockStart = -1;
    blockLines = [];
    blockEnd = -1;
  };
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineStart = offset;
    const hasBreak = idx < lines.length - 1;
    offset += line.length + (hasBreak ? 1 : 0);
    if (line.trim()) {
      if (blockStart < 0) blockStart = lineStart;
      blockLines.push(line);
      blockEnd = offset - (hasBreak ? 1 : 0);
      continue;
    }
    pushBlock();
    blocks.push({
      kind: 'blank',
      start: lineStart,
      end: offset - (hasBreak ? 1 : 0),
      text: line,
      lineCount: 1
    });
  }
  pushBlock();
  return blocks;
}

function renderTxtReadOnlyBlocksHtml(text = '') {
  const blocks = splitTextNavigationBlocks(text);
  if (!blocks.length) return `<div class="txt-block txt-block-empty" data-block-index="0"></div>`;
  return blocks.map(block => block.kind === 'blank'
    ? `<div class="txt-blank-line" aria-hidden="true">${escapeXml(block.text)}</div>`
    : `<section class="txt-block" data-block-index="${block.index}" data-toc-label="${escapeXml(TxtFormat.parse(block.label).text)}"><span class="txt-block-anchor" id="txt-block-${block.index}"></span>${TxtFormat.render(block.text)}</section>`).join('');
}

function renderPreviewScrollMemoryScript(storageKey, options = {}) {
  const key = String(storageKey || '').trim();
  if (!key) return '';
  return `<script>(()=>{const storageKey=${JSON.stringify(`preview-scroll:${key}`)},targetSelector=${JSON.stringify(options.targetSelector || '')};let saveTimer=0;function getTarget(){return targetSelector?document.querySelector(targetSelector):null}function readState(){try{const raw=sessionStorage.getItem(storageKey);return raw?JSON.parse(raw):null}catch{return null}}function writeState(){try{const payload={scrollY:window.scrollY||window.pageYOffset||0};const target=getTarget();if(target)payload.targetScrollTop=target.scrollTop||0;sessionStorage.setItem(storageKey,JSON.stringify(payload));}catch{}}function scheduleSave(){if(saveTimer)window.clearTimeout(saveTimer);saveTimer=window.setTimeout(writeState,80)}function restoreState(){const state=readState();if(!state)return;const target=getTarget();const targetScrollTop=Number(state?.targetScrollTop);const windowScrollY=Number(state?.scrollY);let attempts=0;function apply(){attempts+=1;if(target&&Number.isFinite(targetScrollTop))target.scrollTop=targetScrollTop;if(Number.isFinite(windowScrollY))window.scrollTo(0,Math.max(0,windowScrollY));if(attempts<8)requestAnimationFrame(apply)}requestAnimationFrame(apply)}window.addEventListener('scroll',scheduleSave,{passive:true});window.addEventListener('beforeunload',writeState);window.addEventListener('pagehide',writeState);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')writeState()});window.addEventListener('load',restoreState);restoreState();})();</script>`;
}

function getTxtEditorAssetVersion() {
  try {
    const bundle = fs.readFileSync(path.join(ROOT, 'public', 'vendor', 'txt-editor.js'));
    return crypto.createHash('sha256').update(bundle).digest('hex').slice(0, 12);
  } catch {
    return 'missing';
  }
}

function renderTextPreviewPage(item, file, text, options = {}) {
  const isTxt = file.ext === '.txt';
  const previewLabel = getPreviewLabel(file);
  const fileNameRaw = String(file?.name || path.basename(file?.key || 'document'));
  const txtMainTitleRaw = (isTxt ? fileNameRaw.replace(/\.txt$/i, '') : path.parse(fileNameRaw).name) || previewLabel;
  const pageTitle = escapeXml(isTxt ? txtMainTitleRaw : previewLabel);
  const normalizedText = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawBody = escapeXml(normalizedText);
  const displayBody = rawBody || escapeXml(normalizePreviewText(text));
  const canEditTxt = !!options.canEditTxt;
  const txtEditorScriptUrl = isTxt && canEditTxt ? `/vendor/txt-editor.js?v=${getTxtEditorAssetVersion()}` : '';
  const txtEditorTocStorageKey = 'preview-toc:' + (options.tocMemoryKey || `${String(item?.id || '')}:${String(file?.key || file?.relativePath || file?.name || '')}`);
  const inlineTocStateJson = JSON.stringify(options.tocState || null)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
  const txtReadOnlyBlocksHtml = isTxt && !canEditTxt ? renderTxtReadOnlyBlocksHtml(normalizedText) : '';
  const scrollMemoryScript = renderPreviewScrollMemoryScript(options.scrollMemoryKey || '', {
    targetSelector: ''
  });
  const metaHtml = formatReadOnlyMeta({
    createdAtLabel: canEditTxt ? (options.createdAtLabel || '') : '',
    canEditCreatedAt: isTxt && canEditTxt && !!options.createdAtUrl,
    updatedAtLabel: isTxt && !canEditTxt ? String(options.updatedAtLabel || '').slice(0, 10) : (options.updatedAtLabel || ''),
    updatedByLabel: options.updatedByLabel || ''
  });
  const noContextMenuScript = options.disableContextMenu ? `\n  ${getNoContextMenuScript()}` : '';
  const filenameValue = escapeXml((isTxt ? txtMainTitleRaw : path.parse(fileNameRaw).name) || fileNameRaw);
  const selectedEncoding = normalizeTextEncodingChoice(options.selectedEncoding) || 'auto';
  const detectedEncoding = normalizeTextEncodingChoice(options.detectedEncoding) || 'utf8';
  const getEncodingLabel = encoding => {
    switch (encoding) {
      case 'utf8': return 'UTF-8';
      case 'utf16le': return 'UTF-16 LE';
      case 'utf16be': return 'UTF-16 BE';
      case 'big5': return '繁體中文（Big5）';
      case 'cp950': return '繁體中文（CP950）';
      case 'gb18030': return '簡體中文（GB18030）';
      case 'shift_jis': return '日文（Shift_JIS）';
      case 'cp932': return '日文（CP932）';
      case 'euc-jp': return '日文（EUC-JP）';
      default: return String(encoding || '').toUpperCase();
    }
  };
  const getEncodingToggleLabel = encoding => encoding === 'auto'
    ? `自動偵測（${String(detectedEncoding || 'utf8').toUpperCase()}）`
    : getEncodingLabel(encoding);
  const encodingOptionsHtml = isTxt ? [
    `<option value="auto"${selectedEncoding === 'auto' ? ' selected' : ''}>自動偵測（${escapeXml(String(detectedEncoding || 'utf8').toUpperCase())}）</option>`,
    `<optgroup label="Unicode">`,
    ...['utf8', 'utf16le', 'utf16be'].map(encoding => `<option value="${escapeXml(encoding)}"${selectedEncoding === encoding ? ' selected' : ''}>${escapeXml(getEncodingLabel(encoding))}</option>`),
    `</optgroup>`,
    `<optgroup label="日文">`,
    ...['cp932', 'shift_jis', 'euc-jp'].map(encoding => `<option value="${escapeXml(encoding)}"${selectedEncoding === encoding ? ' selected' : ''}>${escapeXml(getEncodingLabel(encoding))}</option>`),
    `</optgroup>`,
    `<optgroup label="中文">`,
    ...['big5', 'cp950', 'gb18030'].map(encoding => `<option value="${escapeXml(encoding)}"${selectedEncoding === encoding ? ' selected' : ''}>${escapeXml(getEncodingLabel(encoding))}</option>`),
    `</optgroup>`
  ].join('') : '';
  const encodingMenuGroups = isTxt ? [
    {
      label: '',
      options: [
        { value: 'auto', label: getEncodingToggleLabel('auto') }
      ]
    },
    {
      label: 'Unicode',
      options: ['utf8', 'utf16le', 'utf16be'].map(encoding => ({ value: encoding, label: getEncodingLabel(encoding) }))
    },
    {
      label: '日文',
      options: ['cp932', 'shift_jis', 'euc-jp'].map(encoding => ({ value: encoding, label: getEncodingLabel(encoding) }))
    },
    {
      label: '中文',
      options: ['big5', 'cp950', 'gb18030'].map(encoding => ({ value: encoding, label: getEncodingLabel(encoding) }))
    }
  ] : [];
  const encodingMenuHtml = isTxt ? encodingMenuGroups.map(group => `
    <div class="encoding-menu-group">
      ${group.options.map(option => `<button type="button" class="encoding-menu-item${selectedEncoding === option.value ? ' is-active' : ''}" data-encoding-value="${escapeXml(option.value)}">${escapeXml(option.label)}</button>`).join('')}
    </div>
  `).join('') : '';
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${pageTitle}</title>
  ${PREVIEW_NOTO_FONT_LINKS}
  <style>
    :root{--bg:#fff;--text:#222;--muted:#777;--line:#e8e8e8;--link:#2f6db5;--panel:#fbfbfb}
    html[data-theme="dark"]{--bg:#111118;--text:#ece7df;--muted:#9a958d;--line:#2a2a34;--link:#8fb6ff;--panel:#171720}
    ${isTxt ? 'html[data-theme="dark"]{--bg:#313338;--text:#dbdee1;--muted:#949ba4}' : ''}
    *{box-sizing:border-box}
    html,body{margin:0;padding:0;background:var(--bg);color:var(--text)}
    body{font-family:${PREVIEW_SERIF_FONT_STACK};text-rendering:optimizeLegibility;-webkit-font-smoothing:antialiased;transition:background .2s ease,color .2s ease}
    .page{width:min(100%,760px);margin:0 auto;padding:58px 24px 72px}
    .meta{margin-bottom:18px}
    .meta-head{display:flex;align-items:stretch;justify-content:space-between;gap:24px}
    .meta-main{flex:1;min-width:0}
    .meta-side{display:flex;flex-direction:column;align-items:flex-end;justify-content:space-between;gap:18px}
    .title-wrap{flex:1;min-width:0}
    ${isTxt ? 'html[data-theme="dark"] .title-wrap{--text:#f2f3f5;color:var(--text)}' : ''}
    .title{margin:0;font-size:28px;line-height:1.32;font-weight:700;letter-spacing:.01em}
    .filename-input{width:100%;margin:0;padding:0;border:none;background:transparent;color:var(--text);font:inherit;font-size:28px;line-height:1.32;font-weight:700;letter-spacing:.01em;outline:none}
    .meta-times{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:18px;font-size:15px;color:var(--muted)}
    .meta-times time,.meta-times #updatedByWrap,.meta-times #updatedByText{display:inline;white-space:nowrap}
    .created-at-trigger{position:relative;display:inline;padding:0;border:0;background:transparent;color:inherit;font:inherit;white-space:nowrap;cursor:help}
    .created-at-trigger:focus-visible{outline:1px solid var(--link);outline-offset:4px;border-radius:3px}
    .meta-dot{width:3px;height:3px;border-radius:999px;background:currentColor;opacity:.55}
    @media (min-width: 721px){
      #updatedAtText[data-created-at]{position:relative;cursor:help}
      #updatedAtText[data-created-at]::after{content:attr(data-created-at);position:absolute;left:50%;bottom:calc(100% + 9px);z-index:20;padding:7px 10px;border-radius:8px;background:var(--text);color:var(--bg);box-shadow:0 8px 24px rgba(0,0,0,.2);font-size:12px;line-height:1.35;white-space:nowrap;pointer-events:none;opacity:0;transform:translate(-50%,4px);transition:opacity .16s ease,transform .16s ease}
      #updatedAtText[data-created-at]:hover::after{opacity:1;transform:translate(-50%,0)}
    }
    .actions{display:flex;gap:10px;align-items:center;justify-content:flex-end;flex-wrap:wrap}
    .icon-btn{width:30px;height:30px;border:none;background:transparent;color:var(--muted);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
    .icon-btn:hover{color:var(--text)}
    .icon{width:18px;height:18px;display:block}
    .action-btn{border:none;background:transparent;color:var(--muted);padding:0 2px;font:inherit;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;height:30px;line-height:1}
    .action-btn:hover{color:var(--text)}
    .action-btn:disabled{opacity:.55;cursor:default}
    .shortcut-tooltip{position:fixed;z-index:180;padding:7px 10px;border-radius:8px;background:var(--text);color:var(--bg);box-shadow:0 8px 24px rgba(0,0,0,.2);font-size:12px;line-height:1.35;white-space:nowrap;pointer-events:none;visibility:hidden;opacity:0;transform:translate(-50%,4px);transition:opacity .16s ease,transform .16s ease}
    .shortcut-tooltip.is-visible{visibility:visible;opacity:1;transform:translate(-50%,0)}
    .shortcut-tooltip.is-below{transform:translate(-50%,-4px)}
    .shortcut-tooltip.is-below.is-visible{transform:translate(-50%,0)}
    .encoding-field{display:flex;align-items:center;gap:10px;margin:2px 0 10px}
    .encoding-field label{font-size:15px;line-height:1.9;color:var(--muted);white-space:nowrap}
    .encoding-menu-wrap{position:relative;display:inline-block;width:156px;max-width:100%}
    .encoding-toggle{display:inline-flex;align-items:center;gap:5px;width:100%;max-width:100%;border:none;background:transparent;color:var(--muted);padding:0;font:inherit;font-size:15px;line-height:1.35;text-align:left;cursor:pointer}
    .encoding-toggle:hover,.encoding-toggle[aria-expanded="true"]{color:var(--text)}
    .encoding-toggle-caret{display:inline-block;font-size:11px;line-height:1;transform:translateY(1px) rotate(0deg);transition:transform .22s ease;order:-1}
    .encoding-toggle[aria-expanded="true"] .encoding-toggle-caret{transform:translateY(1px) rotate(180deg)}
    .encoding-select{position:absolute;pointer-events:none;opacity:0;width:1px;height:1px;inset:auto}
    .encoding-menu{position:fixed;top:0;left:0;width:var(--encoding-menu-width,160px);padding:10px 12px;border:1px solid var(--line);border-radius:12px;background:var(--bg);box-shadow:0 18px 48px rgba(0,0,0,.18);z-index:140;opacity:0;transform:translateY(-6px);transform-origin:top left;max-height:0;overflow:hidden;pointer-events:none;transition:opacity .2s ease,transform .22s ease,max-height .22s ease,padding-top .22s ease,padding-bottom .22s ease,border-color .22s ease}
    .encoding-menu.is-open{opacity:1;transform:translateY(0);max-height:520px;pointer-events:auto}
    .encoding-menu-group + .encoding-menu-group{margin-top:8px;padding-top:8px;border-top:1px solid var(--line)}
    .encoding-menu-item{display:block;width:100%;border:none;background:transparent;color:var(--muted);padding:4px 0;font:inherit;font-size:12px;line-height:1.35;text-align:left;cursor:pointer}
    .encoding-menu-item:hover,.encoding-menu-item.is-active{color:var(--text)}
    .article{font-size:16px;line-height:1.92;letter-spacing:.01em;word-break:break-word}
    .article-body,.editor{margin:0;white-space:pre-wrap;word-break:break-word;line-height:1.92;font-size:16px;font-family:inherit;letter-spacing:.01em}
    .txt-body{display:grid;gap:0}
    .txt-block{position:relative;white-space:pre-wrap;word-break:break-word;scroll-margin-top:28px}
    .txt-blank-line{min-height:1.92em;white-space:pre-wrap}
    .txt-block-empty{min-height:1.92em}
    .txt-block-anchor{display:block;position:relative;top:-12px;visibility:hidden}
    .editor{display:block;width:100%;min-height:0;border:none;outline:none;resize:none;overflow:hidden;background:transparent;color:inherit;padding:0;field-sizing:content}
    .editor[hidden]{display:none}
    .txt-editor-load-error{margin:0 0 14px;padding:10px 14px;border:1px solid #b76f68;border-radius:6px;color:#a5453d;font-size:14px;line-height:1.6}
    .txt-editor-load-error[hidden]{display:none}
    .editor-host{display:block;width:100%;min-height:1.92em;margin:0;color:inherit;font:inherit;font-size:16px;line-height:1.92;letter-spacing:.01em}
    .editor-host[hidden]{display:none}
    .editor-host .cm-editor{width:100%;min-height:1.92em;background:transparent;color:inherit;font:inherit;font-family:inherit;font-size:16px;line-height:1.92;letter-spacing:.01em}
    .editor-host .cm-editor.cm-focused{outline:none}
    .editor-host .cm-scroller{height:auto;overflow:visible!important;font-family:inherit;line-height:inherit}
    .editor-host .cm-content{min-height:1.92em;padding:0;caret-color:var(--text);font-family:inherit;line-height:inherit}
    .editor-host .cm-line{padding:0}
    .txt-format-bold{font-weight:700}
    .txt-format-italic{font-style:italic}
    .txt-format-underline,.txt-body u{text-decoration:underline;text-underline-offset:.19em}
    .txt-format-strike,.txt-body s{text-decoration:line-through;text-decoration-thickness:1px}
    .txt-body .txt-format-lines{margin:0;white-space:pre-wrap}
    .txt-body blockquote.txt-format-quote{margin:0;padding:0 0 0 18px;border-left:3px solid #c7c2b8;color:var(--muted);white-space:pre-wrap;min-height:1.92em}
    .editor-host.txt-markdown-mode .cm-line.txt-format-quote{padding-left:18px;border-left:3px solid #c7c2b8;color:var(--muted)}
    html[data-theme="dark"] .txt-body blockquote.txt-format-quote,html[data-theme="dark"] .editor-host.txt-markdown-mode .cm-line.txt-format-quote{border-left-color:#686374;color:var(--muted)}
    .txt-format-quote strong,.txt-format-quote b,.txt-format-quote .txt-format-bold{color:inherit}
    .article .txt-format-link{color:var(--link);text-decoration:none;border-bottom:1px solid color-mix(in srgb,var(--link) 42%,transparent);cursor:pointer}
    .article .txt-format-link:hover{border-bottom-color:var(--link);text-decoration:none}
    .txt-format-toolbar{position:fixed;z-index:160;display:flex;align-items:center;padding:6px;border-radius:9px;background:var(--text);color:var(--bg);box-shadow:0 6px 24px rgba(0,0,0,.2);opacity:0;visibility:hidden;transform:translate(-50%,4px);transition:opacity .14s ease,transform .14s ease;user-select:none;font-family:inherit}
    .txt-format-toolbar.is-open{visibility:visible;opacity:1;transform:translate(-50%,0)}
    .txt-format-toolbar.is-below{transform:translate(-50%,-4px)}
    .txt-format-toolbar.is-below.is-open{transform:translate(-50%,0)}
    .txt-format-buttons{display:flex;align-items:center;gap:3px}
    .txt-format-button{display:flex;align-items:center;justify-content:center;width:34px;height:32px;padding:0;border:0;border-radius:5px;background:transparent;color:inherit;cursor:pointer}
    .txt-format-button:hover,.txt-format-button[aria-pressed="true"]{background:color-mix(in srgb,var(--bg) 18%,transparent)}
    .txt-format-button:focus-visible{outline:1px solid currentColor;outline-offset:1px}
    .txt-format-button svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
    .txt-format-separator{width:1px;height:20px;margin:0 3px;background:currentColor;opacity:.22}
    .txt-link-form{display:flex;align-items:center;gap:5px;width:300px;padding:0 2px}
    .txt-link-input{flex:1;min-width:0;height:32px;border:0;border-bottom:1px solid currentColor;outline:none;background:transparent;color:inherit;font-family:inherit;font-size:12px;caret-color:currentColor}
    .txt-link-input::placeholder{color:inherit;opacity:.55}
    .txt-link-form .txt-format-button{flex-shrink:0;width:30px}
    .txt-link-preview{position:fixed;z-index:165;display:flex;align-items:center;gap:12px;width:min(380px,calc(100vw - 24px));padding:12px 14px;border:1px solid var(--line);border-radius:9px;background:var(--bg);box-shadow:0 8px 26px rgba(0,0,0,.13);font-size:12px;line-height:1.35}
    .txt-link-preview a{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--link)}
    .txt-link-preview button{flex-shrink:0;background:transparent;border:0;padding:0;color:var(--muted);font:inherit;cursor:pointer}
    .txt-format-hint{position:fixed;z-index:180;pointer-events:none;padding:7px 10px;border-radius:8px;background:var(--text);color:var(--bg);box-shadow:0 8px 24px rgba(0,0,0,.2);font-size:12px;line-height:1.35;white-space:nowrap;transform:translateX(-50%)}
    .txt-format-buttons[hidden],.txt-link-form[hidden],.txt-link-preview[hidden],.txt-format-hint[hidden]{display:none}
    @media(max-width:720px){.txt-format-toolbar{padding:5px}.txt-format-buttons{gap:1px}.txt-format-button{width:36px;height:36px}.txt-link-form{width:min(285px,calc(100vw - 34px))}}
    .status{display:inline-flex;align-items:center;height:30px;margin:0;color:var(--muted);font-size:14px;line-height:1;white-space:nowrap}
    .status:empty{display:none}
    .status[data-state="error"]{color:#a33d2d}
    .status[data-state="success"]{color:#2d7a54}
    .modal{position:fixed;inset:0;display:none;align-items:center;justify-content:center;z-index:60}
    .modal.on{display:flex}
    .modal-bg{position:absolute;inset:0;background:rgba(0,0,0,.65)}
    .modal-card{position:relative;z-index:1;width:min(92vw,420px);max-height:calc(100dvh - 32px);overflow:auto;background:var(--bg);border:1px solid var(--line);padding:20px 22px;border-radius:18px}
    .modal-card h3{margin:0 0 10px;font-size:20px;line-height:1.35;color:var(--text)}
    .modal-card p{margin:0;color:var(--muted);font-size:14px;line-height:1.7}
    .floating-modal{display:none;pointer-events:none;align-items:stretch;justify-content:stretch}
    .floating-modal.on{display:block}
    .floating-modal .modal-bg{display:none}
    .floating-window{position:fixed;top:96px;right:40px;left:auto;transform:none;z-index:80;width:min(88vw,280px);border:1px solid var(--line);border-radius:14px;background:var(--bg);box-shadow:0 18px 48px rgba(0,0,0,.18);pointer-events:auto;overflow:visible}
    .floating-window.dragging{user-select:none}
    .window-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 14px;border-bottom:1px solid var(--line);cursor:move;background:var(--panel)}
    .window-head h3{margin:0;font-size:16px;line-height:1.3}
    .window-close{border:none;background:transparent;color:var(--muted);font:inherit;font-size:20px;line-height:1;cursor:pointer;padding:0 2px}
    .window-close:hover{color:var(--text)}
    .window-body{padding:14px 16px 16px}
    .format-modal-card{width:min(88vw,260px)}
    .format-grid{display:grid;grid-template-columns:max-content;gap:10px;margin-top:6px;justify-content:start}
    .toc-window{width:min(88vw,336px);min-width:min(260px,calc(100vw - 24px));max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px)}
    .toc-window.has-custom-height{display:flex;flex-direction:column;min-height:min(220px,calc(100dvh - 24px))}
    .toc-window.has-custom-height>.window-head{flex:0 0 auto}
    .toc-window.has-custom-height>.window-body{display:flex;flex:1 1 auto;min-height:0;flex-direction:column;overflow:hidden}
    .toc-window.has-custom-height .toc-list{flex:1 1 auto;min-height:0;max-height:none}
    .toc-resize-handle{position:absolute;inset:0 auto 0 -7px;z-index:3;width:14px;cursor:ew-resize;touch-action:none;outline:none}
    .toc-resize-handle::before{content:"";position:absolute;left:6px;top:18px;bottom:18px;width:2px;border-radius:999px;background:var(--muted);opacity:0;transition:opacity .16s ease}
    .toc-window:hover>.toc-resize-handle::before,.toc-resize-handle:focus-visible::before,.toc-window.is-resizing>.toc-resize-handle::before{opacity:.45}
    body.toc-window-resizing{cursor:ew-resize;user-select:none}
    .toc-height-resize-handle{position:absolute;inset:auto 0 -7px;z-index:4;height:14px;cursor:ns-resize;touch-action:none;outline:none}
    .toc-height-resize-handle::before{content:"";position:absolute;left:18px;right:18px;top:6px;height:2px;border-radius:999px;background:var(--muted);opacity:0;transition:opacity .16s ease}
    .toc-window:hover>.toc-height-resize-handle::before,.toc-height-resize-handle:focus-visible::before,.toc-window.is-height-resizing>.toc-height-resize-handle::before{opacity:.45}
    body.toc-window-height-resizing{cursor:ns-resize;user-select:none}
    .toc-list{display:grid;gap:6px;max-height:min(62dvh,520px);overflow:auto;padding-right:2px}
    .toc-entry{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:10px;width:100%;border:none;background:transparent;color:var(--text);text-align:left;padding:2px 0;cursor:grab;transition:color .18s ease,opacity .18s ease}
    .toc-entry:hover .toc-entry-title,.toc-entry.is-active .toc-entry-title{color:var(--link)}
    .toc-entry.dragging{opacity:.45}
    .toc-entry-main{min-width:0;text-align:left}
    .toc-entry-title{display:block;font-size:14px;line-height:1.6;word-break:break-word}
    .toc-entry-actions{display:flex;align-items:center;gap:4px;opacity:.72}
    .toc-entry:hover .toc-entry-actions,.toc-entry.is-active .toc-entry-actions{opacity:1}
    .toc-entry-actions button{border:none;background:transparent;color:var(--muted);padding:2px 4px;font:inherit;font-size:12px;line-height:1.2;cursor:pointer}
    .toc-entry-actions button:hover{color:var(--text)}
    .toc-entry-actions .toc-delete-btn:hover{color:#a33d2d}
    .toc-empty{color:var(--muted);font-size:14px;line-height:1.7}
    .toc-save-status{color:var(--muted);font-size:12px;line-height:1.5;margin-top:8px;overflow-wrap:anywhere;flex-shrink:0}
    .format-action-btn{display:inline-block;justify-self:start;align-self:start;width:auto;min-height:auto;padding:0;border:none;background:transparent;color:var(--muted);font:inherit;font-size:15px;line-height:1.9;text-align:left;cursor:pointer;transition:color .18s ease}
    .format-action-btn:hover{color:var(--text);background:transparent}
    .format-action-btn-wide{grid-column:1 / -1}
    .modal-actions{display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;margin-top:18px}
    .modal-actions button{border:1px solid var(--line);background:transparent;color:var(--text);border-radius:999px;padding:8px 14px;font:inherit;cursor:pointer}
    #createdAtDialog{width:min(92vw,320px);margin:auto;color:var(--text)}
    #createdAtDialog::backdrop{background:rgba(0,0,0,.65)}
    #createdAtDialog input{color-scheme:light}
    html[data-theme="dark"] #createdAtDialog input{color-scheme:dark}
    .created-at-field{position:relative;display:flex;align-items:center;gap:8px}
    .created-at-field #createdAtInput{flex:1;min-width:0}
    .created-at-field #createdAtPick{flex:none;align-self:stretch;border:1px solid var(--line);border-radius:12px;padding:0 12px;background:var(--panel);color:var(--text);font:inherit;cursor:pointer}
    .created-at-field #createdAtPicker{position:absolute;right:0;bottom:0;width:1px;height:1px;padding:0;border:0;opacity:0;pointer-events:none}
    .created-at-field.is-native-fallback{flex-wrap:wrap}
    .created-at-field.is-native-fallback #createdAtPicker{position:static;width:100%;height:auto;padding:10px 12px;border:1px solid var(--line);opacity:1;pointer-events:auto}
    #createdAtDialog .modal-actions button{font-size:14px;padding:8px 12px}
    #createdAtDialog .modal-actions button:disabled{opacity:.55;cursor:default}
    #createdAtError{color:#a33d2d;margin-top:8px}
    .confirm-actions{display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;margin-top:18px}
    .confirm-actions button{border:1px solid var(--line);background:transparent;color:var(--text);border-radius:999px;padding:8px 14px;font:inherit;cursor:pointer}
    .confirm-actions .confirm-danger{background:var(--text);border-color:var(--text);color:var(--bg)}
    .confirm-actions .confirm-danger:hover{opacity:.92}
    .find-actions{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;flex-wrap:nowrap}
    .find-actions button{min-width:0;padding:8px 10px;font-size:14px;white-space:nowrap}
    .toc-actions{display:flex;justify-content:flex-start;gap:8px;flex-wrap:wrap}
    .toc-actions button{min-width:0;white-space:nowrap;flex:0 0 auto}
    .modal-actions.toc-actions button{padding:8px 10px !important;font-size:14px !important;line-height:1.2;flex:0 0 auto}
    .modal-actions.toc-actions #tocClearBtn,.modal-actions.toc-actions #tocRefreshBtn{width:76.8px;height:37.6px;box-sizing:border-box}
    .modal-actions.toc-actions #tocAddBtn{width:132.8px;height:37.6px;box-sizing:border-box}
    .find-grid{display:grid;gap:12px;margin-top:18px}
    .find-grid label{display:grid;gap:6px;font-size:14px;color:var(--muted)}
    .find-grid input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:12px;background:var(--panel);color:var(--text);font:inherit;outline:none}
    .find-grid input:focus{border-color:var(--link)}
    #findReplaceWindow{width:min(94vw,380px);right:min(3vw,40px);top:min(10vh,96px);max-height:88dvh;display:flex;flex-direction:column;overflow:hidden}
    #findReplaceWindow .window-body{overflow:auto}
    #findReplaceWindow .find-actions{grid-template-columns:1fr auto 1fr}
    #findReplaceWindow .find-actions button{padding-inline:6px}
    .find-results-head,.find-result{display:flex;align-items:center;gap:8px;border-top:1px solid var(--line);padding:8px 0}
    .find-results-head{margin-top:12px;font-size:14px}
    .find-results-head label{display:flex;align-items:center;gap:4px;cursor:pointer}
    #findResults input{accent-color:var(--link);cursor:pointer;width:16px;height:16px;flex:none}
    #findResults button{flex:1;min-width:0;text-align:left;background:none;color:var(--text);font:inherit;border:0;cursor:pointer;padding:4px;border-radius:6px;overflow-wrap:anywhere}
    #findResults button:hover,.find-result.active{background:color-mix(in srgb,var(--link) 12%,transparent)}
    #findResultsList{max-height:min(32dvh,320px);overflow:auto;overscroll-behavior:contain;font-size:14px}
    .find-result small{display:block;color:var(--muted);margin-bottom:4px}
    .find-result span{white-space:pre-wrap}
    .find-result mark{background:#ffdf87;color:#352500;border-radius:3px}
    .history-modal-card{width:min(96vw,1080px)}
    .history-detail-modal-card{width:min(96vw,1080px);padding:0;overflow:hidden}
    .history-layout{display:grid;grid-template-columns:260px minmax(0,1fr);gap:16px;margin-top:18px;align-items:start}
    .history-list{border:1px solid var(--line);border-radius:16px;padding:8px;background:var(--panel);overflow:auto;max-height:min(64dvh,520px)}
    .history-entry{width:100%;border:none;background:transparent;color:var(--text);text-align:left;padding:12px 10px;border-radius:12px;cursor:pointer}
    .history-entry:hover,.history-entry.active{background:rgba(127,127,127,.12)}
    .history-entry small{display:block;color:var(--muted);margin-top:4px}
    .history-view{display:grid;gap:12px}
    .history-detail-shell{display:flex;flex-direction:column;max-height:calc(100dvh - 32px);background:var(--bg)}
    .history-detail-topbar{display:flex;align-items:center;gap:12px;padding:16px 18px;background:#050505;color:#fff}
    .history-detail-topbar h3{margin:0;font-size:20px;line-height:1.35;color:inherit}
    .history-back-btn{border:none;background:transparent;color:inherit;font:inherit;font-size:30px;line-height:1;cursor:pointer;padding:0 4px}
    .history-detail-body{flex:1;overflow:auto;padding:18px;background:var(--bg)}
    .history-detail-footer{padding:16px 18px 18px;border-top:1px solid var(--line);background:var(--bg)}
    .history-restore-btn{display:block;width:100%;border:none;border-radius:10px;padding:15px 18px;background:#2f95e8;color:#fff;font:inherit;font-size:15px;cursor:pointer;box-shadow:0 10px 24px rgba(47,149,232,.22)}
    .history-restore-btn:disabled{opacity:.55;cursor:default;box-shadow:none}
    .history-meta{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center}
    .history-meta strong{font-size:16px}
    .history-record-pane{border:1px solid var(--line);border-radius:16px;background:var(--panel);overflow:hidden}
    .history-inline-view{display:grid;gap:12px}
    .history-compare-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px}
    .history-compare-pane{display:grid}
    .history-pane-title{padding:10px 14px;border-bottom:1px solid var(--line);font-size:14px;color:var(--muted)}
    .diff-pane{border:1px solid var(--line);border-radius:16px;background:var(--panel);overflow:hidden}
    .diff-head{padding:10px 14px;border-bottom:1px solid var(--line);font-size:14px;color:var(--muted)}
    .diff-body{max-height:min(52dvh,460px);overflow:auto;padding:12px 14px;font-family:"Cascadia Mono","Consolas","Courier New",monospace;font-size:13px;line-height:1.7;white-space:pre-wrap;word-break:break-word}
    .history-record-body{max-height:none;min-height:min(52dvh,460px);padding:18px 18px 22px;font-family:inherit;font-size:16px;line-height:1.92;white-space:pre-wrap;word-break:break-word;color:var(--text)}
    .diff-line{display:block;padding:1px 4px;border-radius:6px}
    .diff-line-with-sign{display:grid;grid-template-columns:24px minmax(0,1fr);align-items:start;column-gap:8px}
    .diff-sign{display:inline-block;font-weight:700;color:var(--muted);text-align:center;line-height:1.92}
    .diff-line-with-sign .diff-mark,.diff-line-with-sign .diff-plain{display:block}
    .diff-plain{display:block}
    .diff-compare{display:grid;gap:8px}
    .diff-compare-current{display:grid;grid-template-columns:24px minmax(0,1fr);column-gap:8px;align-items:start;color:var(--muted)}
    .diff-compare-label{display:inline-block;text-align:center;line-height:1.92}
    .diff-mark{background:rgba(255,215,0,.22);border-radius:5px;padding:0 1px}
    .diff-empty{color:var(--muted)}
    .history-ellipsis{display:block;padding:8px 4px;color:var(--muted);font-size:28px;line-height:1;letter-spacing:.18em}
    .divider{height:1px;background:var(--line);margin:0 0 36px}
    .txt-editable-page.is-stuck .meta-side-editable{position:fixed;inset:0 0 auto;z-index:50;min-height:50px;padding:calc(10px + env(safe-area-inset-top)) max(24px,calc((100vw - 760px)/2 + 24px)) 10px;background:var(--bg);align-items:stretch}
    .txt-editable-page.is-stuck .editable-actions{width:100%;justify-content:flex-end;flex-wrap:nowrap;overflow-x:auto;white-space:nowrap;scrollbar-width:none}
    .txt-editable-page.is-stuck .editable-actions::-webkit-scrollbar{display:none}
    .txt-editable-page.is-stuck>.divider{position:fixed;inset:calc(50px + env(safe-area-inset-top)) 0 auto;z-index:49;margin:0}
    .txt-editable-page.is-stuck>.article{padding-top:37px}
    .footer{margin-top:44px;padding-top:14px;border-top:1px solid var(--line);font-size:14px;color:var(--muted);text-align:center}
    .article blockquote{margin:1.8em 0;padding-left:18px;border-left:3px solid #d7d7d7;color:#444}
    html[data-theme="dark"] .article blockquote{border-left-color:#8f8679;color:#d2cbc2}
    .article a{color:var(--link);text-decoration:none}
    .article a:hover{text-decoration:underline}
    @media (max-width: 720px){.history-layout{grid-template-columns:minmax(0,1fr)}.history-inline-view{display:none}.history-detail-modal{align-items:stretch;justify-content:stretch}.history-detail-modal .modal-bg{display:none}.history-detail-modal-card{width:100vw;max-height:100dvh;border:none;border-radius:0}.history-detail-shell{max-height:100dvh}.history-detail-topbar{padding:18px 18px 16px}.history-detail-body{padding:16px 16px 24px}.history-detail-footer{padding:14px 16px calc(18px + env(safe-area-inset-bottom))}.history-meta{display:grid;gap:6px;align-items:start}.history-record-body{padding:16px 16px 20px;font-size:16px;line-height:1.88}}
    @media (max-width: 720px){.page{padding:40px 20px 48px}.meta-head{gap:12px;flex-direction:column}.meta-side{width:100%;align-items:flex-start;gap:12px}.actions{width:100%;justify-content:flex-start}.encoding-field{flex-wrap:wrap;align-items:flex-start}.encoding-toggle,.encoding-menu-item{font-size:12px}.article,.article-body,.editor{font-size:16px;line-height:1.88}.format-grid{grid-template-columns:max-content}.format-action-btn-wide{grid-column:auto}}
    @media (max-width: 720px){.txt-editable-page.is-stuck .meta-head::after{content:"";display:block;height:50px}.txt-editable-page.is-stuck .meta-side-editable{padding-right:20px;padding-left:20px}.txt-editable-page.is-stuck .editable-actions{justify-content:flex-start}}
  </style>
  <script>
    (() => {
      const mode = localStorage.getItem('theme-mode') === 'dark' ? 'dark' : 'light';
      document.documentElement.dataset.theme = mode;
      document.addEventListener('DOMContentLoaded', () => { document.body.dataset.theme = mode; });
    })();
  </script>
</head>
<body>
  <main class="page${isTxt && canEditTxt ? ' txt-editable-page' : ''}">
    <header class="meta">
      <div class="meta-head">
        <div class="meta-main">
          <div class="title-wrap">
            ${isTxt && canEditTxt ? `<input id="filenameInput" class="filename-input" type="text" value="${filenameValue}" spellcheck="false" aria-label="TXT 檔名">` : `<h1 class="title">${pageTitle}</h1>`}
          </div>
          ${metaHtml}
        </div>
        <div class="meta-side${isTxt && canEditTxt ? ' meta-side-editable' : ''}">
          <div class="actions${isTxt && canEditTxt ? ' editable-actions' : ''}">
            ${isTxt && canEditTxt ? `<div class="status" id="saveStatus" aria-live="polite"></div>` : ''}
            ${isTxt && canEditTxt ? `<button type="button" class="action-btn" id="redoBtn" aria-label="重做" data-shortcut="Ctrl+Shift+Z" style="display:none">重做</button>` : ''}
            ${isTxt && canEditTxt ? `<button type="button" class="action-btn" id="undoBtn" aria-label="復原" data-shortcut="Ctrl+Z" style="display:none">復原</button>` : ''}
            ${isTxt && canEditTxt ? `<span id="historySlot"></span>` : ''}
            ${isTxt && !canEditTxt ? `<button type="button" class="action-btn" id="tocBtn" aria-label="目錄" data-shortcut="Ctrl+J">目錄</button>` : ''}
            ${isTxt && canEditTxt ? `<button type="button" class="action-btn" id="formatBtn" aria-label="格式化排版" data-shortcut="Ctrl+M">格式化</button>` : ''}
            ${isTxt && canEditTxt ? `<button type="button" class="action-btn" id="saveBtn" aria-label="儲存目前變更" data-shortcut="Ctrl+S">儲存</button>` : ''}
            <button class="icon-btn" id="theme-btn" type="button" aria-label="切換顯示模式" title="切換顯示模式"></button>
          </div>
        </div>
      </div>
    </header>
    <div class="divider" aria-hidden="true"></div>
    <article class="article">
      ${isTxt ? (canEditTxt ? `<p id="txtEditorLoadError" class="txt-editor-load-error" role="alert" hidden>文字格式工具載入失敗，請重新整理頁面。若仍無法使用，請聯絡管理員。</p><textarea id="editor" class="editor" spellcheck="false">${rawBody}</textarea><div id="editorHost" class="editor-host" hidden></div>` : `<div class="article-body txt-body" id="txtBody">${txtReadOnlyBlocksHtml || displayBody}</div>`) : `<pre class="article-body">${displayBody}</pre>`}
    </article>
    ${isTxt && !canEditTxt ? `<script id="txtSourceData" type="application/json">${JSON.stringify(normalizedText).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')}</script>` : ''}
    <div class="footer">${canEditTxt ? 'Editable preview.' : 'Read-only preview.'}</div>
  </main>
  ${isTxt && canEditTxt && options.createdAtUrl ? `<dialog id="createdAtDialog" class="modal-card" aria-labelledby="createdAtTitle">
    <form id="createdAtForm">
      <h3 id="createdAtTitle">建立時間</h3>
      <div class="find-grid"><label for="createdAtInput">日期</label><div class="created-at-field"><input type="text" id="createdAtInput" inputmode="numeric" placeholder="YYYY-MM-DD" maxlength="10" autocomplete="off" required><button type="button" id="createdAtPick" aria-label="開啟日曆">日曆</button><input type="date" id="createdAtPicker" min="0001-01-01" max="9999-12-31" tabindex="-1" aria-label="日曆日期"></div></div>
      <p id="createdAtError" role="alert" hidden></p>
      <div class="modal-actions"><button type="button" id="createdAtReset">還原</button><button type="button" id="createdAtCancel">取消</button><button type="submit">儲存</button></div>
    </form>
  </dialog>
  <script>(() => {
    const trigger = document.getElementById('updatedAtText'), dialog = document.getElementById('createdAtDialog');
    const form = document.getElementById('createdAtForm'), input = document.getElementById('createdAtInput'), error = document.getElementById('createdAtError');
    const picker = document.getElementById('createdAtPicker'), pick = document.getElementById('createdAtPick');
    if (!trigger || !dialog || !form || !input) return;
    let busy = false;
    function normalizeInputDate(value) {
      const raw = String(value || '').trim();
      const date = /^[0-9]{8}$/.test(raw) ? raw.slice(0,4)+'-'+raw.slice(4,6)+'-'+raw.slice(6,8) : raw.replaceAll('/','-');
      if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date) || date.startsWith('0000-')) return '';
      const parsed = new Date(date+'T00:00:00.000Z');
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10) === date ? date : '';
    }
    input.addEventListener('input', () => {
      input.setCustomValidity('');
      const normalized = normalizeInputDate(input.value);
      if (normalized) picker.value = normalized;
    });
    pick.addEventListener('click', () => {
      picker.value = normalizeInputDate(input.value) || trigger.dataset.createdDate || '';
      try { picker.showPicker(); } catch {
        picker.parentElement.classList.add('is-native-fallback');
        picker.tabIndex = 0;
        picker.focus();
      }
    });
    picker.addEventListener('change', () => {
      if (!picker.value) return;
      input.value = picker.value;
      input.setCustomValidity('');
    });
    trigger.addEventListener('click', () => {
      if (dialog.open) return;
      input.value = trigger.dataset.createdDate || '';
      picker.value = input.value;
      input.setCustomValidity('');
      error.hidden = true;
      dialog.showModal();
    });
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    document.getElementById('createdAtCancel').addEventListener('click', () => { if (!busy) dialog.close(); });
    async function updateDate(createdAtDate) {
      if (busy) return;
      busy = true;
      error.hidden = true;
      const controls = Array.from(form.querySelectorAll('button,input'));
      controls.forEach(control => { control.disabled = true; });
      try {
        const response = await fetch(${JSON.stringify(options.createdAtUrl)}, {
          method: 'PUT', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (localStorage.getItem('adm-token') || '') },
          body: JSON.stringify({ createdAtDate })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.createdAtLabel) throw new Error(data.error || '建立時間儲存失敗。');
        trigger.dataset.createdDate = data.createdAtLabel;
        trigger.dataset.createdAt = '建立時間：' + data.createdAtLabel;
        dialog.close();
      } catch (err) {
        error.textContent = err.message || '建立時間儲存失敗。';
        error.hidden = false;
      } finally {
        busy = false;
        controls.forEach(control => { control.disabled = false; });
      }
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      const normalized = normalizeInputDate(input.value);
      if (!normalized) { input.setCustomValidity('請輸入有效日期，例如 20261229。'); input.reportValidity(); return; }
      input.value = normalized;
      updateDate(normalized);
    });
    document.getElementById('createdAtReset').addEventListener('click', () => updateDate(null));
  })();</script>` : ''}
  ${isTxt ? `<div class="modal floating-modal" id="tocModal" aria-hidden="true"><div class="modal-bg" id="tocModalBg"></div><section class="floating-window toc-window" id="tocWindow" role="dialog" aria-labelledby="tocModalTitle"><div class="toc-resize-handle" id="tocResizeHandle" role="separator" aria-label="調整目錄寬度" aria-orientation="vertical" tabindex="0"></div><div class="window-head" id="tocDragHandle"><h3 id="tocModalTitle">目錄</h3><button type="button" class="window-close" id="tocCloseBtn" aria-label="關閉" data-shortcut="Esc">×</button></div><div class="window-body"><div id="tocEmpty" class="toc-empty" style="display:none">目前沒有可跳轉的目錄項目。</div><div id="tocList" class="toc-list"></div><div id="tocSaveStatus" class="toc-save-status" role="status" hidden></div><div class="modal-actions toc-actions" style="margin-top:14px"><button type="button" id="tocClearBtn">清空</button><button type="button" id="tocRefreshBtn">掃描</button>${canEditTxt ? `<button type="button" id="tocAddBtn">新增目前段落</button>` : ''}</div></div></section></div>` : ''}
  ${isTxt && canEditTxt ? `<div class="modal floating-modal" id="formatModal" aria-hidden="true"><div class="modal-bg" id="formatModalBg"></div><section class="floating-window format-modal-card" id="formatWindow" role="dialog" aria-labelledby="formatModalTitle"><div class="window-head" id="formatDragHandle"><h3 id="formatModalTitle">格式化排版</h3><button type="button" class="window-close" id="formatCloseBtn" aria-label="關閉" data-shortcut="Esc">×</button></div><div class="window-body"><div class="encoding-field"><label for="encodingToggleBtn">切換編碼</label><div class="encoding-menu-wrap"><button type="button" id="encodingToggleBtn" class="encoding-toggle" aria-haspopup="true" aria-expanded="false" aria-controls="encodingMenu"><span id="encodingToggleLabel">${escapeXml(getEncodingToggleLabel(selectedEncoding))}</span><span class="encoding-toggle-caret" aria-hidden="true">▾</span></button><select id="encodingSelect" class="encoding-select" aria-label="TXT 編碼" tabindex="-1">${encodingOptionsHtml}</select><div id="encodingMenu" class="encoding-menu" role="menu">${encodingMenuHtml}</div></div></div><div class="encoding-field display-mode-field"><label for="displayModeToggleBtn">顯示模式</label><div class="encoding-menu-wrap"><button type="button" id="displayModeToggleBtn" class="encoding-toggle" aria-haspopup="true" aria-expanded="false" aria-controls="displayModeMenu"><span id="displayModeToggleLabel">Markdown 模式</span><span class="encoding-toggle-caret" aria-hidden="true">▾</span></button><div id="displayModeMenu" class="encoding-menu" role="menu" aria-label="顯示模式"><button type="button" class="encoding-menu-item is-active" data-display-mode="markdown" role="menuitemradio" aria-checked="true">Markdown 模式</button><button type="button" class="encoding-menu-item" data-display-mode="plain" role="menuitemradio" aria-checked="false">純文字模式</button></div></div></div><div class="format-grid"><button type="button" class="format-action-btn format-action-btn-wide" data-action="open_toc" data-shortcut="Ctrl+J">目錄</button><button type="button" class="format-action-btn format-action-btn-wide" data-action="find_replace" data-shortcut="Ctrl+H">尋找與取代</button><button type="button" class="format-action-btn" data-action="indent_add">插入段首縮排</button><button type="button" class="format-action-btn" data-action="indent_remove">去除段首縮排</button><button type="button" class="format-action-btn" data-action="add_blank_line">在段落與段落間新增一個空行</button><button type="button" class="format-action-btn" data-action="trim_blank_lines">去除段落與段落間所有的空行</button><button type="button" class="format-action-btn" data-action="punct_fullwidth">半形符號轉全形符號</button><button type="button" class="format-action-btn" data-action="cn_to_twp">简体中文 轉 繁體中文</button><button type="button" class="format-action-btn" data-action="t_to_cn">繁體中文 轉 简体中文</button><button type="button" class="format-action-btn" data-action="cjk_spacing">在中英文之間插入空白</button></div></div></section></div>` : ''}
  ${isTxt && canEditTxt ? `<div class="modal floating-modal" id="findReplaceModal" aria-hidden="true"><div class="modal-bg" id="findReplaceModalBg"></div><section class="floating-window" id="findReplaceWindow" role="dialog" aria-labelledby="findReplaceTitle"><div class="window-head" id="findDragHandle"><h3 id="findReplaceTitle">尋找與取代</h3><button type="button" class="window-close" id="findReplaceCloseBtn" aria-label="關閉" data-shortcut="Esc">×</button></div><div class="window-body"><div class="find-grid"><label>尋找<input id="findInput" type="text" autocomplete="off" spellcheck="false"></label><label>取代成<input id="replaceInput" type="text" autocomplete="off" spellcheck="false"></label></div><p id="findSummary" class="diff-empty" style="margin:10px 0 0">請先輸入要尋找的文字。</p><div class="modal-actions find-actions"><button type="button" id="findNextBtn">下一筆</button><button type="button" id="replaceOneBtn">取代</button><button type="button" id="replaceAllBtn">全取代</button></div>
    <div id="findResults" hidden>
      <div class="find-results-head">
        <button type="button" id="findToggle" aria-expanded="true" aria-controls="findResultsList">符合的段落</button>
        <label><input type="checkbox" id="findSelectAll">全部選取</label>
      </div>
      <div id="findResultsList"></div>
    </div>
  </div></section></div>` : ''}
  ${isTxt && canEditTxt ? `<div class="modal" id="historyModal" aria-hidden="true"><div class="modal-bg" id="historyModalBg"></div><div class="modal-card history-modal-card" role="dialog" aria-modal="true" aria-labelledby="historyModalTitle"><h3 id="historyModalTitle">編輯記錄</h3><p>桌機可直接查看版本記錄；手機點擊版本後會開啟詳情。</p><div class="history-layout"><div class="history-list" id="historyList"></div><div class="history-inline-view"><div class="history-meta"><strong id="historyInlineVersionTitle">尚未選擇版本</strong><span id="historyInlineVersionMeta" class="diff-empty"></span></div><div class="history-compare-grid"><section class="history-record-pane history-compare-pane"><div class="history-pane-title">版本記錄</div><div class="history-record-body" id="historyInlineVersionDiff"></div></section><section class="history-record-pane history-compare-pane"><div class="history-pane-title">目前內文</div><div class="history-record-body" id="historyInlineCurrentDiff"></div></section></div><div class="modal-actions" style="margin-top:0"><button type="button" id="historyInlineRestoreBtn">還原到此版本</button></div></div></div><div class="modal-actions"><button type="button" id="historyClearBtn">清空編輯記錄</button><button type="button" id="historyCloseBtn" data-shortcut="Esc">關閉</button></div></div></div>` : ''}
  ${isTxt && canEditTxt ? `<div class="modal history-detail-modal" id="historyDetailModal" aria-hidden="true"><div class="modal-bg" id="historyDetailModalBg"></div><div class="modal-card history-detail-modal-card" role="dialog" aria-modal="true" aria-labelledby="historyDetailModalTitle"><div class="history-detail-shell"><div class="history-detail-topbar"><button type="button" class="history-back-btn" id="historyDetailCloseBtn" aria-label="返回" data-shortcut="Esc">←</button><h3 id="historyDetailModalTitle">歷史詳情</h3></div><div class="history-detail-body"><div class="history-view"><div class="history-meta"><strong id="historyVersionTitle">尚未選擇版本</strong><span id="historyVersionMeta" class="diff-empty"></span></div><section class="history-record-pane"><div class="diff-head">版本記錄</div><div class="history-record-body" id="historyVersionDiff"></div></section></div></div><div class="history-detail-footer"><button type="button" class="history-restore-btn" id="historyRestoreBtn">還原到此版本</button></div></div></div></div>` : ''}
  ${isTxt && canEditTxt ? `<div class="modal" id="historyClearConfirmModal" aria-hidden="true"><div class="modal-bg" id="historyClearConfirmModalBg"></div><div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="historyClearConfirmTitle"><h3 id="historyClearConfirmTitle">清空編輯記錄</h3><p>確定要清空這份 TXT 的全部編輯記錄嗎？</p><div class="confirm-actions"><button type="button" id="historyClearCancelBtn" data-shortcut="Esc">取消</button><button type="button" class="confirm-danger" id="historyClearConfirmBtn">確定</button></div></div></div>` : ''}
  ${isTxt && canEditTxt ? `<div class="modal" id="leaveModal" aria-hidden="true"><div class="modal-bg" id="leaveModalBg"></div><div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="leaveModalTitle"><h3 id="leaveModalTitle">尚未儲存變更</h3><p>這份 TXT 還有尚未儲存的內容。若現在離開，本次修改可能不會保留。</p><div class="modal-actions"><button type="button" id="leaveStayBtn" data-shortcut="Esc">留在此頁</button><button type="button" id="leaveConfirmBtn">仍要離開</button></div></div></div>` : ''}
  ${isTxt ? `<div class="shortcut-tooltip" id="shortcutTooltip" role="tooltip" aria-hidden="true"></div>` : ''}
  <script>
    const themeIcon = kind => kind === 'moon'
      ? '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>'
      : '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M21.5 12h-2.2M4.7 12H2.5M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6M18.7 18.7l-1.6-1.6M6.9 6.9 5.3 5.3"/></svg>';
    function escapeHtml(value){return String(value||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
    function applyTheme(theme){const mode=theme==='light'?'light':'dark';document.documentElement.dataset.theme=mode;document.body.dataset.theme=mode;localStorage.setItem('theme-mode',mode);const btn=document.getElementById('theme-btn');if(btn)btn.innerHTML=mode==='light'?themeIcon('moon'):themeIcon('sun');}
    function toggleTheme(){const next=(document.body.dataset.theme||'dark')==='light'?'dark':'light';applyTheme(next);}
    document.getElementById('theme-btn')?.addEventListener('click',toggleTheme);
    applyTheme(localStorage.getItem('theme-mode')==='dark'?'dark':'light');
  </script>
  ${isTxt ? `<script>
    (()=>{const tooltip=document.getElementById('shortcutTooltip');if(!tooltip)return;let activeTarget=null,focusFromTab=false;function getShortcutTarget(node){return node instanceof Element?node.closest('[data-shortcut]'):null;}function hideShortcut(){activeTarget=null;tooltip.classList.remove('is-visible','is-below');tooltip.setAttribute('aria-hidden','true');}function showShortcut(target){const text=String(target?.dataset?.shortcut||'').trim();if(!text)return;activeTarget=target;tooltip.textContent=text;tooltip.setAttribute('aria-hidden','false');tooltip.classList.remove('is-visible','is-below');const targetRect=target.getBoundingClientRect(),tooltipRect=tooltip.getBoundingClientRect(),gap=9,edge=8,minCenter=edge+tooltipRect.width/2,maxCenter=window.innerWidth-edge-tooltipRect.width/2,left=Math.max(minCenter,Math.min(maxCenter,targetRect.left+targetRect.width/2)),preferBelow=!!target.closest('.actions.editable-actions');let top=targetRect.top-tooltipRect.height-gap;if(preferBelow||top<edge){top=Math.max(edge,Math.min(window.innerHeight-tooltipRect.height-edge,targetRect.bottom+gap));tooltip.classList.add('is-below');}tooltip.style.left=Math.round(left)+'px';tooltip.style.top=Math.round(top)+'px';requestAnimationFrame(()=>{if(activeTarget===target)tooltip.classList.add('is-visible');});}document.addEventListener('keydown',event=>{focusFromTab=event.key==='Tab';},true);document.addEventListener('pointerdown',()=>{focusFromTab=false;hideShortcut();},true);document.addEventListener('mouseover',event=>{const target=getShortcutTarget(event.target);if(!target||target.contains(event.relatedTarget))return;showShortcut(target);});document.addEventListener('mouseout',event=>{const target=getShortcutTarget(event.target);if(!target||target.contains(event.relatedTarget))return;if(activeTarget===target)hideShortcut();});document.addEventListener('focusin',event=>{const target=getShortcutTarget(event.target),showForKeyboard=focusFromTab;focusFromTab=false;if(target&&showForKeyboard)showShortcut(target);else hideShortcut();});document.addEventListener('focusout',event=>{const target=getShortcutTarget(event.target);if(target&&activeTarget===target)hideShortcut();});window.addEventListener('scroll',hideShortcut,true);window.addEventListener('resize',hideShortcut);})();
  </script>` : ''}
  ${isTxt && canEditTxt ? `<script src="/vendor/opencc-js/full.js"></script>` : ''}
  ${isTxt && canEditTxt ? `<script src="${txtEditorScriptUrl}"></script><script>
    (() => {
      const textarea = document.getElementById('editor');
      const host = document.getElementById('editorHost');
      const message = document.getElementById('txtEditorLoadError');
      if (!textarea || !host) return;
      let retried = false;
      function fail(error) {
        host.dataset.editorState = 'failed';
        if (message) message.hidden = false;
        console.error('TXT editor failed to initialize:', error);
      }
      function start() {
        const factory = window.createTxtEditor;
        if (typeof factory !== 'function' || factory.formattingVersion !== 1) {
          if (retried) { fail(new Error('The formatting editor script is unavailable or outdated.')); return; }
          retried = true;
          const retry = document.createElement('script');
          retry.src = ${JSON.stringify(txtEditorScriptUrl)} + '&reload=' + Date.now();
          retry.onload = start;
          retry.onerror = () => fail(new Error('The formatting editor script could not be loaded.'));
          document.head.appendChild(retry);
          return;
        }
        try {
          const bridge = factory(textarea, host, { tocStorageKey: ${JSON.stringify(txtEditorTocStorageKey)} });
          if (!bridge) throw new Error('The formatting editor did not start.');
          window.txtEditorBridge = bridge;
          if (bridge.scrollPositionIntoView) window.scrollTxtEditorPositionIntoView = position => bridge.scrollPositionIntoView(position);
          host.dataset.editorState = 'ready';
          if (message) message.hidden = true;
        } catch (error) { fail(error); }
      }
      start();
    })();
  </script>` : ''}
  ${scrollMemoryScript}
  ${isTxt ? `<script>(()=>{const tocBtn=document.getElementById('tocBtn'),tocModal=document.getElementById('tocModal'),tocModalBg=document.getElementById('tocModalBg'),tocCloseBtn=document.getElementById('tocCloseBtn'),tocList=document.getElementById('tocList'),tocEmpty=document.getElementById('tocEmpty'),tocRefreshBtn=document.getElementById('tocRefreshBtn'),tocClearBtn=document.getElementById('tocClearBtn'),tocAddBtn=document.getElementById('tocAddBtn'),tocWindow=document.getElementById('tocWindow'),tocDragHandle=document.getElementById('tocDragHandle'),editor=document.getElementById('editor'),txtBody=document.getElementById('txtBody');const tocStorageKey='preview-toc:'+${JSON.stringify(options.tocMemoryKey || `${String(item?.id || '')}:${String(file?.key || file?.relativePath || file?.name || '')}`)},legacyTocStorageKeys=['preview-toc:'+${JSON.stringify(options.scrollMemoryKey || '')},'preview-toc:'+${JSON.stringify(`${String(item?.id || '')}:${String(file?.key || file?.relativePath || file?.name || '')}`)},'preview-toc:'+location.pathname+'?'+location.search,'preview-toc:'+location.pathname].filter(Boolean).filter((key,index,list)=>key!==tocStorageKey&&list.indexOf(key)===index);const serverTocState=${inlineTocStateJson},tocSaveUrlRaw=${JSON.stringify(options.tocSaveUrl || '')},tocSaveUrl=tocSaveUrlRaw?new URL(tocSaveUrlRaw,window.location.origin).toString():'';let tocEntries=[],activeTocEntryId='',manualTocEntries=[],tocOrderIds=[],draggedTocEntryId='',tocSaveTimer=0,tocSaveInFlight=false,tocSaveQueued=false,tocPendingRaw='',tocPendingStored=false;const tocPendingStorageKey=tocStorageKey+':pending';function normalizeTocText(text){return String(text||'').replace(/\\r\\n/g,'\\n').replace(/\\r/g,'\\n');}function buildRawTocEntries(text){const normalized=normalizeTocText(text);const lines=normalized.split('\\n');const entries=[];let offset=0,start=-1,entryLines=[],end=-1;function pushEntry(){if(start<0||!entryLines.length)return;const rawFirstLine=(entryLines.find(line=>line.trim())||'').replace(/\\s+/g,' ').trim();const firstLine=window.TxtFormat?window.TxtFormat.parse(rawFirstLine).text:(txtBody?.querySelector('[data-block-index="'+entries.length+'"]')?.dataset.tocLabel||rawFirstLine);entries.push({sourceIndex:entries.length,start,end,label:firstLine||('第 '+(entries.length+1)+' 段'),lineCount:entryLines.length,text:entryLines.join('\\n')});start=-1;entryLines=[];end=-1;}for(let idx=0;idx<lines.length;idx+=1){const line=lines[idx],lineStart=offset,hasBreak=idx<lines.length-1;offset+=line.length+(hasBreak?1:0);if(line.trim()){if(start<0)start=lineStart;entryLines.push(line);end=offset-(hasBreak?1:0);continue;}pushEntry();}pushEntry();return entries;}function isExcludedLabel(label){const text=String(label||'').trim();if(!text)return true;if(/^[【《「〔\\(（][^【《「〔\\(（\\]】》」〕\\)）]*[】》」〕\\)）]$/.test(text))return true;if(/^[\\s　]*[【《「〔\\(（]/.test(text))return true;return false;}function isSceneLikeLabel(label){const text=String(label||'').trim();if(!text||isExcludedLabel(text))return false;const solidSymRe=/^[\\s　]*[■□●○◆◇★☆▲△▼▽▶▷◀◁◉◈◦•※✦✧✩✪✫✬✭✮✯✰◐◑◒◓◔◕⬛⬜🔲🔳▪▫◎〇]/u;const dateRe=/\\d{1,2}[\\s　]*[月\\/\\-.]\\s*\\d{1,2}|\\d{4}[\\/\\-.]\\d{1,2}[\\/\\-.]\\d{1,2}|星期[一二三四五六七日天]|週[一二三四五六日天]|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon\\.?|Tue\\.?|Wed\\.?|Thu\\.?|Fri\\.?|Sat\\.?|Sun\\.?|(?:^|\\s)(?:[AP]M)(?:\\s|$)|午前|午後|深夜|早朝|夜明け/iu;return solidSymRe.test(text)||dateRe.test(text);}function buildAutoTocEntries(text){const rawEntries=buildRawTocEntries(text);const strictEntries=rawEntries.filter(entry=>isSceneLikeLabel(entry.label));const fallbackEntries=rawEntries.filter(entry=>entry.label.replace(/[\\s　]/g,'').length>=1);const picked=(strictEntries.length?strictEntries:fallbackEntries).filter(entry=>!isExcludedLabel(entry.label)||!strictEntries.length);return picked.map(entry=>({...entry,id:'auto-'+entry.sourceIndex,kind:'auto'}));}function getSourceText(){if(editor)return editor.value||'';const sourceData=document.getElementById('txtSourceData');if(sourceData){try{return JSON.parse(sourceData.textContent||'""');}catch{}}if(txtBody)return Array.from(txtBody.querySelectorAll('[data-block-index]')).map(node=>node.textContent||'').join('\\n\\n');return '';}function getRawEntries(){return buildRawTocEntries(getSourceText());}function findEntryByPosition(position){const rawEntries=getRawEntries();return rawEntries.find(entry=>position>=entry.start&&position<=entry.end)||rawEntries.find(entry=>position<entry.start)||rawEntries[rawEntries.length-1]||null;}function measureEditorCaret(position){if(!editor)return null;const style=window.getComputedStyle(editor);const mirror=document.createElement('div');mirror.style.position='absolute';mirror.style.visibility='hidden';mirror.style.pointerEvents='none';mirror.style.inset='0 auto auto -999999px';mirror.style.whiteSpace='pre-wrap';mirror.style.wordBreak='break-word';mirror.style.overflowWrap='break-word';mirror.style.boxSizing=style.boxSizing;mirror.style.width=editor.getBoundingClientRect().width+'px';mirror.style.padding=style.padding;mirror.style.border=style.border;mirror.style.font=style.font;mirror.style.lineHeight=style.lineHeight;mirror.style.letterSpacing=style.letterSpacing;mirror.style.tabSize=style.tabSize||'8';mirror.style.textIndent=style.textIndent;mirror.style.textTransform=style.textTransform;mirror.style.fontKerning=style.fontKerning;mirror.style.fontVariantLigatures=style.fontVariantLigatures;mirror.style.fontFeatureSettings=style.fontFeatureSettings;mirror.textContent=(editor.value||'').slice(0,Math.max(0,position));const marker=document.createElement('span');marker.textContent='\\u200b';mirror.appendChild(marker);document.body.appendChild(mirror);const top=marker.offsetTop;const height=marker.offsetHeight||(parseFloat(style.lineHeight)||parseFloat(style.fontSize)*1.8||28);mirror.remove();return Number.isFinite(top)?{top,height}:null;}function getCurrentContextEntry(){if(editor)return findEntryByPosition(editor.selectionStart??0);const visibleBlock=Array.from(txtBody?.querySelectorAll('[data-block-index]')||[]).find(node=>{const rect=node.getBoundingClientRect();return rect.top<=window.innerHeight*0.35&&rect.bottom>=window.innerHeight*0.2;});if(visibleBlock){const sourceIndex=Number(visibleBlock.getAttribute('data-block-index'));const rawEntries=getRawEntries();return rawEntries.find(entry=>entry.sourceIndex===sourceIndex)||rawEntries[0]||null;}return getRawEntries()[0]||null;}function clipLabel(label){return label.length>34?label.slice(0,34)+'…':label;}function normalizeStoredTocEntry(entry,fallbackKind='manual'){if(!entry||typeof entry.label!=='string')return null;const kind=entry.kind==='auto'||entry.kind==='hidden'||entry.kind==='manual'?entry.kind:fallbackKind;return{id:String(entry.id||(kind+'-'+Date.now())),kind,label:String(entry.label||'未命名項目'),start:Number(entry.start||0),end:Number(entry.end||0),sourceIndex:Number(entry.sourceIndex||0),lineCount:Number(entry.lineCount||1),text:String(entry.text||''),anchorBefore:String(entry.anchorBefore||''),anchorAfter:String(entry.anchorAfter||''),removed:!!entry.removed}}function removeLegacyTocState(){legacyTocStorageKeys.forEach(key=>{try{localStorage.removeItem(key)}catch{}})}function serializeTocEntry(entry){return{...entry,text:String(entry?.text||'').slice(0,2000)}}function getTocStatePayload(){return{manualTocEntries:manualTocEntries.slice(0,2000).map(serializeTocEntry),activeTocEntryId,tocOrderIds:tocOrderIds.slice(0,4000),tocEntries:tocEntries.slice(0,2000).map(serializeTocEntry),savedAt:Date.now()}}
    function setTocSaveStatus(message){const el=document.getElementById('tocSaveStatus');if(el){el.textContent=message;el.hidden=!message;}}
    function rememberPendingTocState(state){
      tocPendingRaw=JSON.stringify(state);tocPendingStored=false;
      try{localStorage.setItem(tocPendingStorageKey,tocPendingRaw);tocPendingStored=true;}catch{}
    }
    async function syncTocState(){
      if(!tocSaveUrl||!tocPendingRaw)return;
      if(tocSaveInFlight){tocSaveQueued=true;return;}
      tocSaveInFlight=true;
      const submitted=tocPendingRaw;
      try{
        const res=await fetch(tocSaveUrl,{method:'PUT',headers:{'Content-Type':'application/json','Authorization':'Bearer '+(localStorage.getItem('adm-token')||'')},body:JSON.stringify({tocState:JSON.parse(submitted)})});
        if(!res.ok){const data=await res.json().catch(()=>({}));throw new Error(data.error||'目錄儲存失敗');}
        if(tocPendingRaw===submitted){
          tocPendingRaw='';tocPendingStored=false;
          try{if(localStorage.getItem(tocPendingStorageKey)===submitted)localStorage.removeItem(tocPendingStorageKey);}catch{}
        }
        setTocSaveStatus('');
      }catch(err){
        const detail=err?.message||'目錄儲存失敗';
        setTocSaveStatus((tocPendingStored?'目錄尚未同步，已保留於此瀏覽器：':'目錄未能儲存：')+detail);
        console.warn(detail);
      }finally{
        tocSaveInFlight=false;
        if(tocSaveQueued){tocSaveQueued=false;scheduleTocStateSave();}
      }
    }
    function scheduleTocStateSave(){if(!tocSaveUrl||!tocPendingRaw)return;if(tocSaveTimer)window.clearTimeout(tocSaveTimer);tocSaveTimer=window.setTimeout(()=>{tocSaveTimer=0;syncTocState();},250);}
    function persistTocState(pruneLegacy=false,syncServer=true,refreshAnchors=true){
      const state=getTocStatePayload();
      try{localStorage.setItem(tocStorageKey,JSON.stringify(state));if(pruneLegacy)removeLegacyTocState();}catch{}
      if(refreshAnchors)window.txtEditorBridge?.refreshTocAnchors?.(state);
      if(syncServer&&tocSaveUrl){rememberPendingTocState(state);scheduleTocStateSave();}
    }
    function parseStoredTocState(raw){if(!raw)return null;const parsed=typeof raw==='string'?JSON.parse(raw):raw;if(!parsed||typeof parsed!=='object'||(!Array.isArray(parsed.manualTocEntries)&&!Array.isArray(parsed.tocEntries)))return null;const restoredManuals=Array.isArray(parsed?.manualTocEntries)?parsed.manualTocEntries.map(entry=>normalizeStoredTocEntry(entry,entry?.kind==='hidden'?'hidden':'manual')).filter(Boolean):[];const restoredEntries=Array.isArray(parsed?.tocEntries)?parsed.tocEntries.map(entry=>normalizeStoredTocEntry(entry,entry?.kind==='auto'?'auto':'manual')).filter(Boolean):[];const savedAt=Number(parsed?.savedAt||0);return{manualTocEntries:restoredManuals,tocEntries:Array.isArray(parsed.tocEntries)?restoredEntries.filter(entry=>entry.kind!=='hidden'):restoredManuals.filter(entry=>entry.kind==='manual'),activeTocEntryId:typeof parsed?.activeTocEntryId==='string'?parsed.activeTocEntryId:'',tocOrderIds:Array.isArray(parsed?.tocOrderIds)?parsed.tocOrderIds.map(id=>String(id||'')).filter(Boolean):[],savedAt:Number.isFinite(savedAt)?savedAt:0}}function applyRestoredTocState(restored){const restoredManualEntries=restored.manualTocEntries.length?restored.manualTocEntries:restored.tocEntries.filter(entry=>entry.kind==='manual').map(entry=>({...entry}));manualTocEntries=restoredManualEntries;tocEntries=restored.tocEntries.filter(entry=>entry.kind!=='hidden'&&!(entry.kind==='auto'&&restoredManualEntries.some(hidden=>hidden.kind==='hidden'&&hidden.id==='hidden-'+entry.id)));activeTocEntryId=restored.activeTocEntryId;tocOrderIds=restored.tocOrderIds;}
    function restoreTocState(){
      // A pending edit is written synchronously before the debounced request.
      // Reloading while that request is pending must not restore the older server snapshot.
      if(tocSaveUrl){
        try{
          const pending=parseStoredTocState(localStorage.getItem(tocPendingStorageKey));
          if(pending){applyRestoredTocState(pending);return 'pending';}
        }catch{}
      }
      try{
        const restoredServerState=parseStoredTocState(serverTocState);
        if(restoredServerState){applyRestoredTocState(restoredServerState);return 'server';}
      }catch{}
      const readStoredState=key=>{try{return parseStoredTocState(localStorage.getItem(key));}catch{return null;}};
      const current=readStoredState(tocStorageKey);
      if(current){applyRestoredTocState(current);return 'local';}
      const legacy=legacyTocStorageKeys.map((key,index)=>({index,state:readStoredState(key)})).filter(candidate=>candidate.state)
        .sort((left,right)=>(right.state.savedAt-left.state.savedAt)||(left.index-right.index))[0];
      if(legacy){applyRestoredTocState(legacy.state);return 'local';}
      return '';
    }
    function applyExternalTocState(state,syncServer=true){const restored=parseStoredTocState(state);if(restored){applyRestoredTocState(restored);syncTocOrder();if(!tocEntries.some(entry=>entry.id===activeTocEntryId))activeTocEntryId=tocEntries[0]?.id||'';renderToc();if(tocBtn)tocBtn.style.display=(tocEntries.length||tocSaveUrl)?'inline-flex':'none';persistTocState(false,syncServer);return true;}manualTocEntries=[];tocEntries=[];activeTocEntryId='';tocOrderIds=[];rebuildToc(false,syncServer);return false;}function mergeExternalTocAnchors(state){const restored=parseStoredTocState(state);if(!restored)return false;const anchors=new Map([...restored.tocEntries,...restored.manualTocEntries].map(entry=>[entry.id,entry]));const mergeEntries=entries=>entries.forEach(entry=>{const anchor=anchors.get(entry.id);if(anchor)Object.assign(entry,{start:anchor.start,end:anchor.end,sourceIndex:anchor.sourceIndex,text:anchor.text,anchorBefore:anchor.anchorBefore,anchorAfter:anchor.anchorAfter,removed:anchor.removed});});mergeEntries(tocEntries);mergeEntries(manualTocEntries);persistTocState(false,false,false);return true;}function setActiveTocEntry(entryId,syncServer=false){activeTocEntryId=typeof entryId==='string'?entryId:'';tocList?.querySelectorAll('[data-toc-id]').forEach(btn=>btn.classList.toggle('is-active',btn.dataset.tocId===activeTocEntryId));persistTocState(false,syncServer,false);}function renameTocEntry(entryId){const entry=tocEntries.find(item=>item.id===entryId);if(!entry)return;const nextLabel=(window.prompt('重新命名目錄：',entry.label||'')||'').trim();if(!nextLabel)return;entry.label=nextLabel;if(entry.kind==='manual'){const manual=manualTocEntries.find(item=>item.id===entryId);if(manual)manual.label=nextLabel;}renderToc();setActiveTocEntry(entryId);persistTocState();}function deleteTocEntry(entryId){const entry=tocEntries.find(item=>item.id===entryId);if(!entry)return;if(!window.confirm('要刪除這個目錄項目嗎？'))return;if(entry.kind==='manual'){manualTocEntries=manualTocEntries.filter(item=>item.id!==entryId);}else{manualTocEntries.push({...entry,id:'hidden-'+entry.id,kind:'hidden',label:entry.label});}tocOrderIds=tocOrderIds.filter(id=>id!==entryId);rebuildToc(false);}function isHiddenAutoEntry(entry){return manualTocEntries.some(item=>item.kind==='hidden'&&item.id==='hidden-'+entry.id);}function syncTocOrder(){const validIds=tocEntries.map(entry=>entry.id);tocOrderIds=tocOrderIds.filter(id=>validIds.includes(id));validIds.forEach(id=>{if(!tocOrderIds.includes(id))tocOrderIds.push(id);});const orderMap=new Map(tocOrderIds.map((id,index)=>[id,index]));tocEntries.sort((left,right)=>(orderMap.get(left.id)??Number.MAX_SAFE_INTEGER)-(orderMap.get(right.id)??Number.MAX_SAFE_INTEGER));}function moveTocEntry(dragId,targetId){if(!dragId||!targetId||dragId===targetId)return;const nextOrder=tocOrderIds.filter(id=>id!==dragId);const targetIndex=nextOrder.indexOf(targetId);if(targetIndex<0)return;nextOrder.splice(targetIndex,0,dragId);tocOrderIds=nextOrder;rebuildToc(false);}function renderToc(){if(!tocList||!tocEmpty)return;tocEmpty.style.display=tocEntries.length?'none':'block';tocList.innerHTML=tocEntries.map(entry=>'<div class=\"toc-entry'+(entry.id===activeTocEntryId?' is-active':'')+'\" data-toc-id=\"'+escapeHtml(entry.id)+'\" draggable=\"true\"><button type=\"button\" class=\"toc-entry-main\" data-role=\"jump\"><span class=\"toc-entry-title\">'+escapeHtml(clipLabel(entry.label))+'</span></button><div class=\"toc-entry-actions\"><button type=\"button\" data-role=\"rename\">改名</button><button type=\"button\" class=\"toc-delete-btn\" data-role=\"delete\">刪除</button></div></div>').join('');tocList.querySelectorAll('[data-toc-id]').forEach(row=>{const entryId=row.getAttribute('data-toc-id')||'';row.querySelector('[data-role=\"jump\"]')?.addEventListener('click',()=>navigateToTocEntry(entryId));row.querySelector('[data-role=\"rename\"]')?.addEventListener('click',event=>{event.stopPropagation();renameTocEntry(entryId)});row.querySelector('[data-role=\"delete\"]')?.addEventListener('click',event=>{event.stopPropagation();deleteTocEntry(entryId)});row.addEventListener('dragstart',event=>{draggedTocEntryId=entryId;row.classList.add('dragging');if(event.dataTransfer){event.dataTransfer.effectAllowed='move';try{event.dataTransfer.setData('text/plain',entryId)}catch{}}});row.addEventListener('dragend',()=>{draggedTocEntryId='';row.classList.remove('dragging')});row.addEventListener('dragover',event=>{if(!draggedTocEntryId||draggedTocEntryId===entryId)return;event.preventDefault();if(event.dataTransfer)event.dataTransfer.dropEffect='move';});row.addEventListener('drop',event=>{if(!draggedTocEntryId||draggedTocEntryId===entryId)return;event.preventDefault();moveTocEntry(draggedTocEntryId,entryId);});});}function openToc(){if(!tocModal)return;tocModal.classList.add('on');tocModal.setAttribute('aria-hidden','false');tocCloseBtn?.focus();}function closeToc(){if(!tocModal)return;tocModal.classList.remove('on');tocModal.setAttribute('aria-hidden','true');}function scrollEditorPositionIntoView(position){if(!editor)return;const metrics=measureEditorCaret(position);if(!metrics)return;const rect=editor.getBoundingClientRect();const pageTarget=window.scrollY+rect.top+metrics.top-window.innerHeight*0.32;const maxPageScroll=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);window.scrollTo({top:Math.max(0,Math.min(pageTarget,maxPageScroll)),behavior:'smooth'});}function centerEditorSelection(position){if(window.txtEditorBridge?.scrollPositionIntoView){window.txtEditorBridge.scrollPositionIntoView(position);return;}scrollEditorPositionIntoView(position);}function finalizeManualTocChange(entryId){syncTocOrder();renderToc();if(tocBtn)tocBtn.style.display=(tocEntries.length||tocSaveUrl)?'inline-flex':'none';if(entryId)activeTocEntryId=entryId;setActiveTocEntry(activeTocEntryId);persistTocState();}function navigateToTocEntry(entryId){const entry=tocEntries.find(item=>item.id===entryId);if(!entry)return;setActiveTocEntry(entry.id);if(editor){editor.focus();editor.setSelectionRange(entry.start,entry.start,'forward');centerEditorSelection(entry.start);}else{const target=document.getElementById('txt-block-'+entry.sourceIndex)||document.querySelector('[data-block-index=\"'+entry.sourceIndex+'\"]');target?.scrollIntoView({behavior:'smooth',block:'start'});}}function rebuildToc(includeAuto=false,syncServer=true){const keptManuals=manualTocEntries.filter(entry=>entry.kind==='manual');const autoEntries=includeAuto?buildAutoTocEntries(getSourceText()).filter(entry=>!isHiddenAutoEntry(entry)):tocEntries.filter(entry=>entry.kind==='auto'&&!isHiddenAutoEntry(entry));tocEntries=[...keptManuals,...autoEntries];syncTocOrder();if(!tocEntries.some(entry=>entry.id===activeTocEntryId))activeTocEntryId=tocEntries[0]?.id||'';renderToc();if(tocBtn)tocBtn.style.display=(tocEntries.length||tocSaveUrl)?'inline-flex':'none';persistTocState(false,syncServer);}function addManualTocEntry(){const baseEntry=getCurrentContextEntry();if(!baseEntry){window.alert('目前找不到可加入的段落。');return;}const suggested=baseEntry.label||'未命名段落';const label=(window.prompt('新增目錄名稱：',suggested)||'').trim();if(!label)return;const newId='manual-'+Date.now()+'-'+manualTocEntries.length;const manualEntry={...baseEntry,id:newId,kind:'manual',label,lineCount:baseEntry.lineCount||1};manualTocEntries.push(manualEntry);tocEntries.push(manualEntry);tocOrderIds.push(newId);finalizeManualTocChange(newId);}function clearAllTocEntries(){if(!tocEntries.length){window.alert('目前沒有可清空的目錄項目。');return;}if(!window.confirm('確定要清空所有目錄項目嗎？'))return;manualTocEntries=[];activeTocEntryId='';tocOrderIds=[];tocEntries=[];rebuildToc(false);}function makeWindowDraggable(windowEl,handleEl){if(!windowEl||!handleEl)return;let drag=null;const onMove=event=>{if(!drag)return;const nextLeft=Math.min(Math.max(12,event.clientX-drag.offsetX),window.innerWidth-windowEl.offsetWidth-12);const nextTop=Math.min(Math.max(12,event.clientY-drag.offsetY),window.innerHeight-windowEl.offsetHeight-12);windowEl.style.left=nextLeft+'px';windowEl.style.top=nextTop+'px';windowEl.style.right='auto';windowEl.classList.add('dragging');};const onUp=()=>{drag=null;windowEl.classList.remove('dragging');window.removeEventListener('pointermove',onMove);window.removeEventListener('pointerup',onUp);};handleEl.addEventListener('pointerdown',event=>{if(event.target.closest('button'))return;const rect=windowEl.getBoundingClientRect();drag={offsetX:event.clientX-rect.left,offsetY:event.clientY-rect.top};windowEl.style.left=rect.left+'px';windowEl.style.top=rect.top+'px';windowEl.style.right='auto';window.addEventListener('pointermove',onMove);window.addEventListener('pointerup',onUp);});}tocBtn?.addEventListener('click',openToc);tocModalBg?.addEventListener('click',closeToc);tocCloseBtn?.addEventListener('click',closeToc);tocRefreshBtn?.addEventListener('click',()=>{if(!tocEntries.length)manualTocEntries=manualTocEntries.filter(entry=>entry.kind!=='hidden');rebuildToc(true);});tocClearBtn?.addEventListener('click',clearAllTocEntries);tocAddBtn?.addEventListener('click',addManualTocEntry);document.addEventListener('keydown',event=>{const key=event.key.toLowerCase();if(event.key==='Escape'&&tocModal?.classList.contains('on')){event.preventDefault();closeToc();return;}if(event.ctrlKey&&!event.shiftKey&&!event.metaKey&&(!event.altKey||!event.getModifierState?.('AltGraph'))&&key==='j'){event.preventDefault();if(tocModal?.classList.contains('on'))closeToc();else openToc();return;}});makeWindowDraggable(tocWindow,tocDragHandle);if(txtBody&&'IntersectionObserver'in window){const observer=new IntersectionObserver(entries=>{const visible=entries.filter(entry=>entry.isIntersecting).sort((a,b)=>b.intersectionRatio-a.intersectionRatio)[0];if(!visible)return;const sourceIndex=Number(visible.target.getAttribute('data-block-index'));const matched=tocEntries.find(entry=>entry.sourceIndex===sourceIndex&&entry.kind==='auto')||tocEntries.find(entry=>entry.sourceIndex===sourceIndex&&entry.kind==='manual');if(matched)setActiveTocEntry(matched.id);},{root:null,rootMargin:'-20% 0px -60% 0px',threshold:[0.15,0.35,0.55]});txtBody.querySelectorAll('[data-block-index]').forEach(node=>observer.observe(node));}const restoredTocSource=restoreTocState();if(restoredTocSource){syncTocOrder();if(!tocEntries.some(entry=>entry.id===activeTocEntryId))activeTocEntryId=tocEntries[0]?.id||'';renderToc();if(tocBtn)tocBtn.style.display=(tocEntries.length||tocSaveUrl)?'inline-flex':'none';persistTocState(restoredTocSource==='local',restoredTocSource==='local'||restoredTocSource==='pending');}else rebuildToc(false,false);window.getTxtTocState=getTocStatePayload;window.applyTxtTocState=applyExternalTocState;window.updateTxtTocAnchors=mergeExternalTocAnchors;window.refreshTxtToc=()=>{};window.scrollTxtEditorPositionIntoView=scrollEditorPositionIntoView;})();</script>` : ''}
  ${isTxt ? `<script>
    (()=>{const tocWindowEl=document.getElementById('tocWindow'),resizeHandle=document.getElementById('tocResizeHandle');if(!tocWindowEl||!resizeHandle)return;const widthStorageKey='preview-toc-window-width';let resizeState=null;function getMinWidth(){return Math.min(260,Math.max(180,window.innerWidth-24));}function clampWidth(value,rightEdge){const min=getMinWidth(),max=Math.max(min,Math.min(window.innerWidth-24,rightEdge-12));return Math.max(min,Math.min(max,Number(value)||336));}function storeWidth(value){try{sessionStorage.setItem(widthStorageKey,String(Math.round(value)));}catch{}}function applyWidth(value,rightEdge=null,persist=false){const rect=tocWindowEl.getBoundingClientRect(),resolvedRight=Number.isFinite(rightEdge)?rightEdge:(rect.width?rect.right:window.innerWidth-40),next=clampWidth(value,resolvedRight);tocWindowEl.style.width=next+'px';if(Number.isFinite(rightEdge)){tocWindowEl.style.left=Math.round(resolvedRight-next)+'px';tocWindowEl.style.right='auto';}if(persist)storeWidth(next);return next;}try{const storedWidth=Number(sessionStorage.getItem(widthStorageKey));if(Number.isFinite(storedWidth)&&storedWidth>0)applyWidth(storedWidth);}catch{}function stopResize(){if(!resizeState)return;resizeState=null;tocWindowEl.classList.remove('is-resizing');document.body.classList.remove('toc-window-resizing');storeWidth(tocWindowEl.getBoundingClientRect().width);window.removeEventListener('pointermove',moveResize);window.removeEventListener('pointerup',stopResize);window.removeEventListener('pointercancel',stopResize);}function moveResize(event){if(!resizeState)return;event.preventDefault();applyWidth(resizeState.startWidth+resizeState.startX-event.clientX,resizeState.right);}resizeHandle.addEventListener('pointerdown',event=>{if(event.button!==0)return;event.preventDefault();event.stopPropagation();const rect=tocWindowEl.getBoundingClientRect();resizeState={startX:event.clientX,startWidth:rect.width,right:rect.right};tocWindowEl.classList.add('is-resizing');document.body.classList.add('toc-window-resizing');window.addEventListener('pointermove',moveResize,{passive:false});window.addEventListener('pointerup',stopResize);window.addEventListener('pointercancel',stopResize);});resizeHandle.addEventListener('keydown',event=>{if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return;event.preventDefault();const rect=tocWindowEl.getBoundingClientRect(),step=event.shiftKey?48:16,delta=event.key==='ArrowLeft'?step:-step;applyWidth(rect.width+delta,rect.right,true);});window.addEventListener('resize',()=>{const rect=tocWindowEl.getBoundingClientRect();if(!rect.width)return;applyWidth(rect.width,Math.min(rect.right,window.innerWidth-12));});})();
  </script>` : ''}
  ${isTxt ? `<script>
    (()=>{const tocWindowEl=document.getElementById('tocWindow');if(!tocWindowEl)return;const heightHandle=document.createElement('div');heightHandle.className='toc-height-resize-handle';heightHandle.id='tocHeightResizeHandle';heightHandle.setAttribute('role','separator');heightHandle.setAttribute('aria-label','調整目錄高度');heightHandle.setAttribute('aria-orientation','horizontal');heightHandle.tabIndex=0;tocWindowEl.prepend(heightHandle);const heightStorageKey='preview-toc-window-height';let resizeState=null;function getMinHeight(){return Math.min(220,Math.max(160,window.innerHeight-24));}function clampHeight(value,topEdge){const min=getMinHeight(),max=Math.max(min,window.innerHeight-topEdge-12);return Math.max(min,Math.min(max,Number(value)||420));}function storeHeight(value){try{sessionStorage.setItem(heightStorageKey,String(Math.round(value)));}catch{}}function applyHeight(value,topEdge=null,persist=false){const rect=tocWindowEl.getBoundingClientRect(),resolvedTop=Number.isFinite(topEdge)?topEdge:(rect.height?rect.top:96),next=clampHeight(value,resolvedTop);tocWindowEl.classList.add('has-custom-height');tocWindowEl.style.height=next+'px';if(persist)storeHeight(next);return next;}try{const storedHeight=Number(sessionStorage.getItem(heightStorageKey));if(Number.isFinite(storedHeight)&&storedHeight>0)applyHeight(storedHeight);}catch{}function stopResize(){if(!resizeState)return;resizeState=null;tocWindowEl.classList.remove('is-height-resizing');document.body.classList.remove('toc-window-height-resizing');storeHeight(tocWindowEl.getBoundingClientRect().height);window.removeEventListener('pointermove',moveResize);window.removeEventListener('pointerup',stopResize);window.removeEventListener('pointercancel',stopResize);}function moveResize(event){if(!resizeState)return;event.preventDefault();applyHeight(resizeState.startHeight+event.clientY-resizeState.startY,resizeState.top);}heightHandle.addEventListener('pointerdown',event=>{if(event.button!==0)return;event.preventDefault();event.stopPropagation();const rect=tocWindowEl.getBoundingClientRect();resizeState={startY:event.clientY,startHeight:rect.height,top:rect.top};tocWindowEl.classList.add('is-height-resizing');document.body.classList.add('toc-window-height-resizing');window.addEventListener('pointermove',moveResize,{passive:false});window.addEventListener('pointerup',stopResize);window.addEventListener('pointercancel',stopResize);});heightHandle.addEventListener('keydown',event=>{if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return;event.preventDefault();const rect=tocWindowEl.getBoundingClientRect(),step=event.shiftKey?48:16,delta=event.key==='ArrowDown'?step:-step;applyHeight(rect.height+delta,rect.top,true);});window.addEventListener('resize',()=>{const rect=tocWindowEl.getBoundingClientRect();if(!rect.height||!tocWindowEl.classList.contains('has-custom-height'))return;applyHeight(rect.height,Math.max(12,rect.top));});})();
  </script>` : ''}
  ${isTxt && canEditTxt ? `<script>if(window.txtEditorBridge?.scrollPositionIntoView)window.scrollTxtEditorPositionIntoView=position=>window.txtEditorBridge.scrollPositionIntoView(position);</script>` : ''}
  ${isTxt ? `<script>(()=>{const previewEditor=document.getElementById('editor');const previewFilenameInput=document.getElementById('filenameInput');if(previewEditor)previewEditor.value=previewEditor.defaultValue;if(previewFilenameInput)previewFilenameInput.value=previewFilenameInput.defaultValue;const hasNativeContentSizing=typeof CSS!=='undefined'&&CSS.supports?.('field-sizing','content');let resizeFrame=0;function resizeEditorNow(){resizeFrame=0;if(!previewEditor||hasNativeContentSizing)return;previewEditor.style.height='auto';const nextHeight=previewEditor.scrollHeight;previewEditor.style.height=nextHeight+'px';}window.resizeEditor=function(){if(!previewEditor||hasNativeContentSizing||resizeFrame)return;resizeFrame=requestAnimationFrame(resizeEditorNow);};if(hasNativeContentSizing&&previewEditor)previewEditor.style.height='';else resizeEditorNow();window.addEventListener('load',window.resizeEditor);window.addEventListener('resize',window.resizeEditor);previewEditor?.addEventListener('input',window.resizeEditor);})();</script>` : ''}
  ${isTxt && canEditTxt ? `<script>
    const INDENT='\\u3000\\u3000',AUTOSAVE_MS=300000,UNDO_GROUP_IDLE_MS=900,editor=document.getElementById('editor'),formatBtn=document.getElementById('formatBtn'),undoBtn=document.getElementById('undoBtn'),redoBtn=document.getElementById('redoBtn'),historySlot=document.getElementById('historySlot'),formatModal=document.getElementById('formatModal'),formatModalBg=document.getElementById('formatModalBg'),formatWindow=document.getElementById('formatWindow'),formatDragHandle=document.getElementById('formatDragHandle'),formatCloseBtn=document.getElementById('formatCloseBtn'),formatActionBtns=Array.from(document.querySelectorAll('.format-action-btn')),tocModal=document.getElementById('tocModal'),tocCloseBtn=document.getElementById('tocCloseBtn'),findReplaceModal=document.getElementById('findReplaceModal'),findReplaceModalBg=document.getElementById('findReplaceModalBg'),findReplaceWindow=document.getElementById('findReplaceWindow'),findDragHandle=document.getElementById('findDragHandle'),findReplaceCloseBtn=document.getElementById('findReplaceCloseBtn'),findInput=document.getElementById('findInput'),replaceInput=document.getElementById('replaceInput'),findSummary=document.getElementById('findSummary'),findNextBtn=document.getElementById('findNextBtn'),replaceOneBtn=document.getElementById('replaceOneBtn'),replaceAllBtn=document.getElementById('replaceAllBtn'),historyModal=document.getElementById('historyModal'),historyModalBg=document.getElementById('historyModalBg'),historyCloseBtn=document.getElementById('historyCloseBtn'),historyClearBtn=document.getElementById('historyClearBtn'),historyDetailModal=document.getElementById('historyDetailModal'),historyDetailModalBg=document.getElementById('historyDetailModalBg'),historyDetailCloseBtn=document.getElementById('historyDetailCloseBtn'),historyRestoreBtn=document.getElementById('historyRestoreBtn'),historyInlineRestoreBtn=document.getElementById('historyInlineRestoreBtn'),historyList=document.getElementById('historyList'),historyVersionTitle=document.getElementById('historyVersionTitle'),historyVersionMeta=document.getElementById('historyVersionMeta'),historyVersionDiff=document.getElementById('historyVersionDiff'),historyInlineVersionTitle=document.getElementById('historyInlineVersionTitle'),historyInlineVersionMeta=document.getElementById('historyInlineVersionMeta'),historyInlineVersionDiff=document.getElementById('historyInlineVersionDiff'),historyInlineCurrentDiff=document.getElementById('historyInlineCurrentDiff'),historyClearConfirmModal=document.getElementById('historyClearConfirmModal'),historyClearConfirmModalBg=document.getElementById('historyClearConfirmModalBg'),historyClearCancelBtn=document.getElementById('historyClearCancelBtn'),historyClearConfirmBtn=document.getElementById('historyClearConfirmBtn'),filenameInput=document.getElementById('filenameInput'),previewPage=document.querySelector('.txt-editable-page'),saveBtn=document.getElementById('saveBtn'),status=document.getElementById('saveStatus'),encodingSelect=document.getElementById('encodingSelect'),encodingToggleBtn=document.getElementById('encodingToggleBtn'),encodingToggleLabel=document.getElementById('encodingToggleLabel'),encodingMenu=document.getElementById('encodingMenu'),encodingMenuItems=Array.from(document.querySelectorAll('[data-encoding-value]')),saveUrlRaw=${JSON.stringify(options.saveUrl || '')},saveUrl=saveUrlRaw?new URL(saveUrlRaw,window.location.origin).toString():'',historyUrlRaw=${JSON.stringify(options.historyUrl || '')},historyUrl=historyUrlRaw?new URL(historyUrlRaw,window.location.origin).toString():'',txtReloadUrlRaw=${JSON.stringify(options.txtReloadUrl || '')},txtReloadUrl=txtReloadUrlRaw?new URL(txtReloadUrlRaw,window.location.origin).toString():'',leaveModal=document.getElementById('leaveModal'),leaveModalBg=document.getElementById('leaveModalBg'),leaveStayBtn=document.getElementById('leaveStayBtn'),leaveConfirmBtn=document.getElementById('leaveConfirmBtn'),openccReady=typeof OpenCC!=='undefined'&&typeof OpenCC.Converter==='function',cnToTwp=openccReady?OpenCC.Converter({from:'cn',to:'twp'}):null,tToCn=openccReady?OpenCC.Converter({from:'t',to:'cn'}):null;let currentEncoding=${JSON.stringify(selectedEncoding)},lastSavedText=editor?editor.value:'',lastSavedFilename=filenameInput?filenameInput.value:'',dirtyState=false,allowLeave=false,leaveViaHistory=false,saveInFlight=false,suspendTracking=false,selectedHistoryId='',historyVersions=[],undoStack=[],redoStack=[],pendingInputState=null,inputGroupState=null,inputGroupTarget='',inputGroupTimer=0,stickyFrame=0,isComposing=false,historyClearConfirmResolve=null;
    let saveStatusTimer=0;
    function setStatusMessage(message,state=''){
      if(!status)return;
      if(saveStatusTimer){window.clearTimeout(saveStatusTimer);saveStatusTimer=0;}
      status.dataset.state=state;
      status.textContent=message||'';
      if(state==='success'&&(message==='已儲存。'||message==='已自動儲存。')){
        saveStatusTimer=window.setTimeout(()=>{
          saveStatusTimer=0;
          if(status.dataset.state!=='success'||status.textContent!==message)return;
          setStatusMessage(computeUnsavedChanges()?'尚有未儲存的變更。':'');
        },10000);
      }
    }
    function normalizeLineEndings(text){return String(text||'').replace(/\\r\\n/g,'\\n').replace(/\\r/g,'\\n');}
    function syncStickyActions(){stickyFrame=0;if(!previewPage||!filenameInput)return;previewPage.classList.toggle('is-stuck',filenameInput.getBoundingClientRect().bottom<=0);}
    function scheduleStickySync(){if(stickyFrame)return;stickyFrame=window.requestAnimationFrame(syncStickyActions);}
    function snapshotState(){return{text:editor?editor.value:'',filename:filenameInput?filenameInput.value:'',selectionStart:editor?.selectionStart??0,selectionEnd:editor?.selectionEnd??0};}
    function statesEqual(a,b){return(a?.text||'')===(b?.text||'')&&(a?.filename||'')===(b?.filename||'');}
    function computeUnsavedChanges(){return (!!editor&&editor.value!==lastSavedText)||(!!filenameInput&&filenameInput.value!==lastSavedFilename);}
    function hasUnsavedChanges(){return dirtyState;}
    function markDirtyState(){dirtyState=true;if(!status||status.dataset.state==='error')return;if(status.textContent!=='尚有未儲存的變更。'||status.dataset.state)setStatusMessage('尚有未儲存的變更。');}
    function syncDirtyState(){dirtyState=computeUnsavedChanges();if(!status||status.dataset.state==='error')return;if(dirtyState)setStatusMessage('尚有未儲存的變更。');else if(status.textContent==='尚有未儲存的變更。')setStatusMessage('');}
    function updateRedoVisibility(){if(!redoBtn)return;redoBtn.style.display=redoStack.length?'inline-flex':'none';}
    function updateUndoButtons(){if(undoBtn){const canUndo=undoStack.length>0;const keepUndoVisible=canUndo||redoStack.length>0;undoBtn.disabled=!canUndo;undoBtn.style.display=keepUndoVisible?'inline-flex':'none';}updateRedoVisibility();}
    function rememberUndoState(previousState,allowCurrent=false){if(!previousState||(!allowCurrent&&statesEqual(previousState,snapshotState())))return;const top=undoStack.length?undoStack[undoStack.length-1]:null;if(top&&statesEqual(top,previousState))return;undoStack.push(previousState);if(undoStack.length>200)undoStack.shift();redoStack=[];updateUndoButtons();}
    function clearInputGroupTimer(){if(inputGroupTimer){window.clearTimeout(inputGroupTimer);inputGroupTimer=0;}}
    function commitPendingInputGroup(){clearInputGroupTimer();if(!inputGroupState)return;rememberUndoState(inputGroupState);inputGroupState=null;inputGroupTarget='';syncDirtyState();}
    function getFieldKey(target){if(target===filenameInput)return'filename';return'editor';}
    function isGroupedInputType(inputType){return /^(insertText|insertCompositionText|insertFromComposition|deleteContentBackward|deleteContentForward|deleteByCut|deleteByDrag)$/.test(String(inputType||''));}
    function beginInputGroup(target){const fieldKey=getFieldKey(target);if(inputGroupState&&inputGroupTarget!==fieldKey)commitPendingInputGroup();if(!inputGroupState){inputGroupState=snapshotState();inputGroupTarget=fieldKey;}}
    function scheduleInputGroupCommit(){clearInputGroupTimer();inputGroupTimer=window.setTimeout(()=>{if(isComposing)return;commitPendingInputGroup();},UNDO_GROUP_IDLE_MS);}
    function applyState(state,{focusEditor=true}={}){clearInputGroupTimer();inputGroupState=null;inputGroupTarget='';pendingInputState=null;suspendTracking=true;if(editor){editor.value=state?.text||'';const start=Number(state?.selectionStart),end=Number(state?.selectionEnd);if(Number.isFinite(start)&&Number.isFinite(end))editor.setSelectionRange(start,end,'forward');}if(filenameInput)filenameInput.value=state?.filename||'';resizeEditor();suspendTracking=false;syncDirtyState();updateUndoButtons();updateFindSummary();if(focusEditor)editor?.focus();}
    function applyTrackedState(nextState,successMessage,unchangedMessage='目前內容沒有變化。'){commitPendingInputGroup();const before=snapshotState();if(statesEqual(before,nextState)){setStatusMessage(unchangedMessage);return false;}rememberUndoState(before,true);applyState(nextState);setStatusMessage(successMessage,'success');return true;}
    function handleFieldBeforeInput(event){if(suspendTracking)return;if(event?.inputType==='historyUndo'||event?.inputType==='historyRedo')return;if(isComposing||event?.isComposing||isGroupedInputType(event?.inputType)){beginInputGroup(event?.target||editor);scheduleInputGroupCommit();pendingInputState=null;return;}commitPendingInputGroup();pendingInputState=snapshotState();}
    function handleEditorInput(){if(suspendTracking)return;if(!isComposing&&pendingInputState){const current=snapshotState();if(!statesEqual(pendingInputState,current))rememberUndoState(pendingInputState);}pendingInputState=null;if(inputGroupState)scheduleInputGroupCommit();resizeEditor();markDirtyState();if(findReplaceModal?.classList.contains('on'))updateFindSummary();}
    function handleFilenameInput(){if(suspendTracking)return;if(!isComposing&&pendingInputState){const current=snapshotState();if(!statesEqual(pendingInputState,current))rememberUndoState(pendingInputState);}pendingInputState=null;if(inputGroupState)scheduleInputGroupCommit();markDirtyState();}
    function handleCompositionStart(event){if(suspendTracking)return;isComposing=true;beginInputGroup(event?.target||editor);clearInputGroupTimer();}
    function handleCompositionEnd(){isComposing=false;scheduleInputGroupCommit();}
    function undoAction(){commitPendingInputGroup();if(!undoStack.length)return;pendingInputState=null;const current=snapshotState();const previous=undoStack.pop();redoStack.push(current);applyState(previous);setStatusMessage('已復原。','success');}
    function redoAction(){commitPendingInputGroup();if(!redoStack.length)return;pendingInputState=null;const current=snapshotState();const next=redoStack.pop();undoStack.push(current);applyState(next);setStatusMessage('已重做。','success');}
    function formatParagraphIndent(text){if(window.TxtFormat)return window.TxtFormat.indent(text,true,INDENT);return normalizeLineEndings(text).split('\\n').map(line=>{if(!line.trim())return line;return line.startsWith(INDENT)?line:INDENT+line;}).join('\\n');}
    function stripParagraphIndent(text){if(window.TxtFormat)return window.TxtFormat.indent(text,false,INDENT);return normalizeLineEndings(text).replace(/(^|\\n)\\u3000\\u3000/g,'$1');}
    function addBlankLineBetweenParagraphs(text){if(window.TxtFormat)return window.TxtFormat.blankLines(text,true);return normalizeLineEndings(text).split('\\n').join('\\n\\n');}
    function trimExtraBlankLines(text){if(window.TxtFormat)return window.TxtFormat.blankLines(text,false);return normalizeLineEndings(text).split('\\n').filter(line=>line.trim()).join('\\n');}
    function addCjkSpacing(text){if(window.TxtFormat)return window.TxtFormat.addCjkSpacing(text);const convert=value=>{let next=value;next=next.replace(/([\\p{Script=Han}])([A-Za-z0-9@#&%+\\-=*_\\/\\\\|]+)/gu,'$1 $2');next=next.replace(/([A-Za-z0-9@#&%+\\-=*_\\/\\\\|]+)([\\p{Script=Han}])/gu,'$1 $2');return next.replace(/ {2,}/g,' ');};return window.TxtFormat?window.TxtFormat.transformText(normalizeLineEndings(text),convert):convert(normalizeLineEndings(text));}
    function halfwidthPunctuationToFullwidth(text){const convert=value=>Array.from(value).map(ch=>{const code=ch.charCodeAt(0);if(code>=0x21&&code<=0x7E&&!/[A-Za-z0-9]/.test(ch))return String.fromCharCode(code+0xFEE0);return ch;}).join('');return window.TxtFormat?window.TxtFormat.transformText(normalizeLineEndings(text),convert):convert(normalizeLineEndings(text));}
    function openModal(modal){if(!modal)return;modal.classList.add('on');modal.setAttribute('aria-hidden','false');}
    function closeModal(modal){if(!modal)return;modal.classList.remove('on');modal.setAttribute('aria-hidden','true');}
    function makeFloatingWindowDraggable(windowEl,handleEl){if(!windowEl||!handleEl)return;let drag=null;const onMove=event=>{if(!drag)return;const nextLeft=Math.min(Math.max(12,event.clientX-drag.offsetX),window.innerWidth-windowEl.offsetWidth-12);const nextTop=Math.min(Math.max(12,event.clientY-drag.offsetY),window.innerHeight-windowEl.offsetHeight-12);windowEl.style.left=nextLeft+'px';windowEl.style.top=nextTop+'px';windowEl.style.right='auto';windowEl.classList.add('dragging');};const onUp=()=>{drag=null;windowEl.classList.remove('dragging');window.removeEventListener('pointermove',onMove);window.removeEventListener('pointerup',onUp);};handleEl.addEventListener('pointerdown',event=>{if(event.target.closest('button'))return;const rect=windowEl.getBoundingClientRect();drag={offsetX:event.clientX-rect.left,offsetY:event.clientY-rect.top};windowEl.style.left=rect.left+'px';windowEl.style.top=rect.top+'px';windowEl.style.right='auto';window.addEventListener('pointermove',onMove);window.addEventListener('pointerup',onUp);});}
    function closeFormatModal(){closeEncodingMenu();closeModal(formatModal);}
    function openFormatModal(){openModal(formatModal);formatCloseBtn?.focus();}
    function getEncodingDisplayLabel(value){return value==='auto'?'自動偵測（'+String(${JSON.stringify(String(detectedEncoding || 'utf8').toUpperCase())})+'）':String(encodingSelect?.querySelector('option[value="'+CSS.escape(value)+'"]')?.textContent||value);}
    function syncEncodingMenuState(value){if(encodingSelect)encodingSelect.value=value;if(encodingToggleLabel)encodingToggleLabel.textContent=getEncodingDisplayLabel(value);encodingMenuItems.forEach(item=>item.classList.toggle('is-active',(item.dataset.encodingValue||'')===value));}
    function positionEncodingMenu(){if(!encodingMenu||!encodingToggleBtn)return;const rect=encodingToggleBtn.getBoundingClientRect();const menuWidth=Math.ceil(rect.width);encodingMenu.style.setProperty('--encoding-menu-width',menuWidth+'px');encodingMenu.style.left=Math.round(rect.left)+'px';encodingMenu.style.top=Math.round(rect.bottom+6)+'px';}
    function closeEncodingMenu(){if(encodingMenu)encodingMenu.classList.remove('is-open');if(encodingToggleBtn)encodingToggleBtn.setAttribute('aria-expanded','false');}
    function openEncodingMenu(){if(!encodingMenu||!encodingToggleBtn)return;positionEncodingMenu();encodingMenu.classList.add('is-open');encodingToggleBtn.setAttribute('aria-expanded','true');}
    function toggleEncodingMenu(){if(encodingMenu?.classList.contains('is-open'))closeEncodingMenu();else openEncodingMenu();}
    function closeFindReplaceModal(){
      closeModal(findReplaceModal);
      checkedLines.clear();
      findRows=[];
      findNeedle='';
      findSource='';
      findList.replaceChildren();
      findResults.hidden=true;
      syncFindControls();
    }
    function openFindReplaceModal(){openModal(findReplaceModal);updateFindSummary();setTimeout(()=>findInput?.focus(),0);findInput?.select();}
    function closeHistoryModal(){closeModal(historyModal);}
    function closeHistoryDetailModal(){closeModal(historyDetailModal);}
    function isMobileHistoryLayout(){return window.matchMedia('(max-width: 720px)').matches;}
    function closeHistoryClearConfirm(result=false){closeModal(historyClearConfirmModal);const resolve=historyClearConfirmResolve;historyClearConfirmResolve=null;if(typeof resolve==='function')resolve(!!result);}
    function openHistoryClearConfirm(){if(!historyClearConfirmModal)return Promise.resolve(false);openModal(historyClearConfirmModal);setTimeout(()=>historyClearCancelBtn?.focus(),0);return new Promise(resolve=>{historyClearConfirmResolve=resolve;});}
    async function openHistoryModal(){await loadHistoryVersions();openModal(historyModal);historyCloseBtn?.focus();}
    function renderHistoryButton(){if(!historySlot)return;historySlot.innerHTML='<button type="button" class="action-btn" id="historyBtn" aria-label="編輯記錄" data-shortcut="Ctrl+R">編輯記錄</button>';document.getElementById('historyBtn')?.addEventListener('click',openHistoryModal);}
    function formatHistoryMode(mode){return mode==='auto'?'自動儲存':'手動儲存';}
    function getHistorySavedAtLabel(version){return String(version?.savedAtLabel||version?.savedAt||'');}
    function countMatches(text,needle){if(!needle)return 0;let count=0,start=0;while(true){const idx=String(text||'').indexOf(needle,start);if(idx<0)break;count+=1;start=idx+Math.max(needle.length,1);}return count;}
    function getMatchOrdinal(text,needle,index){if(!needle||index<0)return 0;let count=0,start=0;while(true){const idx=String(text||'').indexOf(needle,start);if(idx<0||idx>index)break;count+=1;if(idx===index)break;start=idx+Math.max(needle.length,1);}return count;}
    function getFindText(){return editor?.getVisibleText?.()??editor?.value??'';}
    const findResults=document.getElementById('findResults');
    const findList=document.getElementById('findResultsList');
    const findToggle=document.getElementById('findToggle');
    const findSelectAll=document.getElementById('findSelectAll');
    let findRows=[], findSource='', findNeedle='', findMode='';
    const checkedLines=new Set();

    function syncFindControls(){
      const count=checkedLines.size;
      findSelectAll.checked=count>0 && count===findRows.length;
      findSelectAll.indeterminate=count>0 && count<findRows.length;
      replaceOneBtn.textContent=count?'取代已選（'+count+'）':'取代';
      replaceOneBtn.title=count?'取代勾選段落中所有符合的文字':'取代目前這一筆';
      findToggle.textContent=(findList.hidden?'▸ ':'▾ ')+'符合的段落（'+findRows.length+'）';
      findToggle.setAttribute('aria-expanded',String(!findList.hidden));
    }
    findToggle?.addEventListener('click',()=>{
      findList.hidden=!findList.hidden;
      syncFindControls();
      fitFindWindow();
    });
    function fitFindWindow(){
      if(!findReplaceWindow.style.top)return;
      const rect=findReplaceWindow.getBoundingClientRect();
      if(rect.bottom>window.innerHeight-12){
        findReplaceWindow.style.top=Math.max(0,window.innerHeight-rect.height-12)+'px';
      }
    }
    findSelectAll?.addEventListener('change',()=>{
      checkedLines.clear();
      for(const row of findRows){
        row.box.checked=findSelectAll.checked;
        if(row.box.checked)checkedLines.add(row.line);
      }
      syncFindControls();
    });
    function createFindRow(line,text,start,first){
      const row=document.createElement('div'),box=document.createElement('input');
      const jump=document.createElement('button'),label=document.createElement('small'),preview=document.createElement('span');
      row.className='find-result';
      box.type='checkbox';
      box.setAttribute('aria-label','選取第 '+(line+1)+' 行');
      box.addEventListener('change',()=>{
        if(box.checked)checkedLines.add(line);
        else checkedLines.delete(line);
        syncFindControls();
      });
      jump.type='button';
      jump.title='跳至第 '+(line+1)+' 行';
      jump.addEventListener('click',()=>findNextMatch(start+first));
      const end=Math.min(text.length,first+findNeedle.length+64);
      const positions=[];
      let pos=Math.max(0,first-32);
      if(pos)preview.append('…');
      for(let at=first;at>=0;at=text.indexOf(findNeedle,at+findNeedle.length)){
        positions.push(at);
        if(at+findNeedle.length>end)continue;
        const mark=document.createElement('mark');
        mark.textContent=findNeedle;
        preview.append(text.slice(pos,at),mark);
        pos=at+findNeedle.length;
      }
      preview.append(text.slice(pos,end)+(end<text.length?'…':''));
      label.textContent='第 '+(line+1)+' 行 · '+positions.length+' 處';
      jump.append(label,preview);
      row.append(box,jump);
      return {line,start,end:start+text.length,positions,box,row};
    }
    function updateFindSummary(activeIndex=-1){
      if(!findReplaceModal?.classList.contains('on'))return;
      const needle=findInput.value,mode=editor.getDisplayMode?.();
      if(needle!==findNeedle || findSource!==editor.value || mode!==findMode){
        findSource=editor.value;
        findMode=mode;
        findNeedle=needle;
        checkedLines.clear();
        findRows=[];
        const fragment=document.createDocumentFragment();
        if(needle){
          let start=0;
          getFindText().split('\\n').forEach((text,line)=>{
            const first=text.indexOf(needle);
            if(first>=0){
              const result=createFindRow(line,text,start,first);
              findRows.push(result);
              fragment.append(result.row);
            }
            start+=text.length+1;
          });
        }
        findList.replaceChildren(fragment);
        findList.scrollTop=0;
        findResults.hidden=!findRows.length;
      }
      syncFindControls();
      const total=findRows.reduce((sum,item)=>sum+item.positions.length,0);
      findSummary.textContent=!needle?'請先輸入要尋找的文字。':!total?'目前找不到符合結果。':
        '共 '+total+' 筆符合結果。'+(activeIndex>=0?'目前選到第 '+getMatchOrdinal(getFindText(),needle,activeIndex)+' 筆。':'');
      fitFindWindow();
      for(const item of findRows){
        const active=activeIndex>=item.start && activeIndex<item.end;
        item.row.classList.toggle('active',active);
        if(active&&!findList.hidden)item.row.scrollIntoView({block:'nearest'});
      }
    }
    function replaceCheckedLines(){
      if(findSource!==editor.value || findMode!==editor.getDisplayMode?.() || findNeedle!==findInput.value){
        updateFindSummary();
        setStatusMessage('內容已變更，請重新勾選段落。','error');
        return false;
      }
      const lines=findSource.split('\\n'),replacement=replaceInput.value;
      let total=0;
      for(const {line,positions} of findRows){
        if(!checkedLines.has(line))continue;
        total+=positions.length;
        if(findMode!=='markdown'){
          lines[line]=lines[line].split(findNeedle).join(replacement);
          continue;
        }
        // 由後往前套用可見文字座標，保留該行的 Markdown 格式。
        for(let i=positions.length-1;i>=0;i--){
          const at=positions[i];
          lines[line]=window.TxtFormat.replaceVisible(lines[line],at,at+findNeedle.length,replacement).text;
        }
      }
      return applyTrackedState({text:lines.join('\\n'),filename:filenameInput?.value||''},
        '已取代勾選的 '+checkedLines.size+' 個段落，共 '+total+' 處。');
    }
    replaceInput?.addEventListener('keydown',event=>{
      if(event.key==='Enter'&&!event.isComposing){event.preventDefault();replaceCurrentMatch();}
    });
    function centerSelectionInEditor(index){if(!editor)return;if(typeof window.scrollTxtEditorPositionIntoView==='function'){window.scrollTxtEditorPositionIntoView(index);return;}const textBefore=(editor.value||'').slice(0,Math.max(0,index));const style=window.getComputedStyle(editor);const lineHeight=parseFloat(style.lineHeight)||parseFloat(style.fontSize)*1.8||28;const lineCount=textBefore.split('\\n').length-1;const lineOffset=lineCount*lineHeight;const rect=editor.getBoundingClientRect();const pageTarget=window.scrollY+rect.top+lineOffset-window.innerHeight/2+lineHeight;const maxPageScroll=Math.max(0,document.documentElement.scrollHeight-window.innerHeight);window.scrollTo({top:Math.max(0,Math.min(pageTarget,maxPageScroll)),behavior:'smooth'});}
    function splitHistoryParagraphs(text){return normalizeLineEndings(text).split('\\n').map(line=>String(line??''));}
    function splitHistoryBlocks(text){const lines=normalizeLineEndings(text).split('\\n').map(line=>String(line??''));const blocks=[];let current=[];const flush=()=>{if(!current.length)return;blocks.push(current.join('\\n'));current=[];};for(const line of lines){if(String(line).trim()){current.push(line);continue;}flush();}flush();return blocks;}
    function splitHistoryCompareBlocks(text){return normalizeLineEndings(text).split('\\n').map(line=>String(line??'')).filter(line=>String(line).trim());}
    function buildLcsMatchedIndices(left,right){const rows=Array.from({length:left.length+1},()=>Array(right.length+1).fill(0));for(let i=left.length-1;i>=0;i-=1){for(let j=right.length-1;j>=0;j-=1){rows[i][j]=left[i]===right[j]?rows[i+1][j+1]+1:Math.max(rows[i+1][j],rows[i][j+1]);}}const leftMatched=new Set(),rightMatched=new Set(),pairs=[];let i=0,j=0;while(i<left.length&&j<right.length){if(left[i]===right[j]){leftMatched.add(i);rightMatched.add(j);pairs.push([i,j]);i+=1;j+=1;continue;}if(rows[i+1][j]>=rows[i][j+1])i+=1;else j+=1;}return{leftMatched,rightMatched,pairs};}
    function isSubsequenceText(shorter,longer){let pointer=0;for(const ch of String(longer||'')){if(pointer<String(shorter||'').length&&ch===String(shorter||'')[pointer])pointer+=1;}return pointer===String(shorter||'').length;}
    function getHistoryBlockChangeSign(sourceBlock,targetBlock){const source=String(sourceBlock||'');const target=String(targetBlock||'');if(!source||!target)return'';if(source===target)return'';if(source.length<target.length&&isSubsequenceText(source,target))return'-';if(source.length>target.length&&isSubsequenceText(target,source))return'+';return'';}
    function renderHistoryBlock(sourceBlock,sign='',compareBlock=''){const lines=String(sourceBlock??'').split('\\n');const diffHtml=(sign==='+'||sign==='-')?lines.map((line,index)=>'<span class="diff-line diff-line-with-sign"><span class="diff-sign">'+(index===0?sign:'')+'</span><mark class="diff-mark">'+escapeHtml(line||' ')+'</mark></span>').join(''):lines.map(line=>'<span class="diff-line"><mark class="diff-mark">'+escapeHtml(line||' ')+'</mark></span>').join('');const compareText=String(compareBlock||'').trim();if(!compareText)return diffHtml;return '<div class="diff-compare">'+diffHtml+'<div class="diff-compare-current"><span class="diff-compare-label">現</span><span class="diff-plain">'+escapeHtml(compareText)+'</span></div></div>';}
    function renderHighlightedHistoryHtml(sourceText,targetText){const left=splitHistoryCompareBlocks(sourceText);const right=splitHistoryCompareBlocks(targetText);const{leftMatched,rightMatched,pairs}=buildLcsMatchedIndices(left,right);const rightByLeft=new Map(pairs.map(([li,ri])=>[li,ri]));const pairLefts=pairs.map(([li])=>li);function findCompareBlock(leftIndex){let before=-1,after=-1;for(const pairLeft of pairLefts){if(pairLeft<leftIndex)before=pairLeft;if(pairLeft>leftIndex){after=pairLeft;break;}}const beforeRight=before>=0?(rightByLeft.get(before)??-1):-1;const afterRight=after>=0?(rightByLeft.get(after)??-1):-1;if(beforeRight>=0&&afterRight>=0&&afterRight-beforeRight===2)return right[beforeRight+1]||'';if(beforeRight>=0&&beforeRight+1<right.length&&!rightMatched.has(beforeRight+1))return right[beforeRight+1]||'';if(afterRight>0&&!rightMatched.has(afterRight-1))return right[afterRight-1]||'';for(let idx=0;idx<right.length;idx+=1){if(!rightMatched.has(idx))return right[idx]||'';}return'';}const parts=[];let collapsed=false;for(let idx=0;idx<left.length;idx+=1){if(leftMatched.has(idx)){if(!collapsed){parts.push('<span class="history-ellipsis">…</span>');collapsed=true;}continue;}collapsed=false;const compareBlock=findCompareBlock(idx);parts.push(renderHistoryBlock(left[idx],getHistoryBlockChangeSign(left[idx],compareBlock),compareBlock));}const html=parts.join('');return html.trim()?html:'<div class="diff-empty">沒有內容</div>';}
    function buildHistoryCompareContext(sourceText,targetText){const left=splitHistoryCompareBlocks(sourceText);const right=splitHistoryCompareBlocks(targetText);const{leftMatched,rightMatched,pairs}=buildLcsMatchedIndices(left,right);const leftVisible=new Set(),rightVisible=new Set();const rightByLeft=new Map(pairs.map(([li,ri])=>[li,ri]));const pairLefts=pairs.map(([li])=>li);function addWindow(set,length,center){if(length<=0||center<0)return;for(let pointer=Math.max(0,center-1);pointer<=Math.min(length-1,center+1);pointer+=1)set.add(pointer);}for(let idx=0;idx<left.length;idx+=1){if(leftMatched.has(idx))continue;addWindow(leftVisible,left.length,idx);let anchorRight=-1;if(pairLefts.length){let before=-1,after=-1;for(const leftIdx of pairLefts){if(leftIdx<idx)before=leftIdx;if(leftIdx>idx){after=leftIdx;break;}}if(before>=0&&after>=0){anchorRight=Math.max(0,Math.min(right.length-1,Math.round((rightByLeft.get(before)+rightByLeft.get(after))/2)));}else if(before>=0){anchorRight=Math.min(right.length-1,(rightByLeft.get(before)??0)+1);}else if(after>=0){anchorRight=Math.max(0,(rightByLeft.get(after)??0)-1);}}if(anchorRight<0&&right.length)anchorRight=0;addWindow(rightVisible,right.length,anchorRight);}for(let idx=0;idx<right.length;idx+=1){if(rightMatched.has(idx))continue;addWindow(rightVisible,right.length,idx);let anchorLeft=-1;if(pairs.length){let before=-1,after=-1;for(const[,rightIdx]of pairs){if(rightIdx<idx)before=rightIdx;if(rightIdx>idx){after=rightIdx;break;}}if(before>=0&&after>=0){const beforePair=pairs.find(([,ri])=>ri===before);const afterPair=pairs.find(([,ri])=>ri===after);anchorLeft=Math.max(0,Math.min(left.length-1,Math.round(((beforePair?.[0]??0)+(afterPair?.[0]??0))/2)));}else if(before>=0){const beforePair=pairs.find(([,ri])=>ri===before);anchorLeft=Math.min(left.length-1,(beforePair?.[0]??0)+1);}else if(after>=0){const afterPair=pairs.find(([,ri])=>ri===after);anchorLeft=Math.max(0,(afterPair?.[0]??0)-1);}}if(anchorLeft<0&&left.length)anchorLeft=0;addWindow(leftVisible,left.length,anchorLeft);}if(!leftVisible.size&&!rightVisible.size){return{leftHtml:'<div class="diff-empty">此版本與目前內文相同。</div>',rightHtml:'<div class="diff-empty">此版本與目前內文相同。</div>'};}function renderBlocks(blocks,visible,matched){const parts=[];let collapsed=false;for(let idx=0;idx<blocks.length;idx+=1){if(!visible.has(idx)){if(!collapsed){parts.push('<span class="history-ellipsis">…</span>');collapsed=true;}continue;}collapsed=false;const block=blocks[idx]||'';const highlighted=!matched.has(idx);parts.push(highlighted?'<span class="diff-line"><mark class="diff-mark">'+escapeHtml(block||' ')+'</mark></span>':'<span class="diff-line">'+escapeHtml(block||' ')+'</span>');}const html=parts.join('');return html.trim()?html:'<div class="diff-empty">沒有內容</div>';}return{leftHtml:renderBlocks(left,leftVisible,leftMatched),rightHtml:renderBlocks(right,rightVisible,rightMatched)};}
    function openHistoryDetail(versionId){selectedHistoryId=versionId||selectedHistoryId;renderHistoryList();renderHistoryDiff();if(isMobileHistoryLayout()){openModal(historyDetailModal);historyDetailCloseBtn?.focus();}}
    function renderHistoryList(){if(!historyList)return;historyList.innerHTML=[...historyVersions].reverse().map(version=>'<button type="button" class="history-entry'+(version.id===selectedHistoryId?' active':'')+'" data-history-id="'+escapeHtml(version.id)+'"><div>'+escapeHtml(version.filename||'未命名 TXT')+'</div><small>'+escapeHtml(getHistorySavedAtLabel(version))+' ・ '+escapeHtml(formatHistoryMode(version.mode))+(version.savedBy?' ・ '+escapeHtml(version.savedBy):'')+'</small></button>').join('');historyList.querySelectorAll('[data-history-id]').forEach(btn=>btn.addEventListener('click',()=>openHistoryDetail(btn.getAttribute('data-history-id')||'')));}
    function renderHistoryDiff(){const version=historyVersions.find(entry=>entry.id===selectedHistoryId)||historyVersions[historyVersions.length-1]||null;const emptyHtml='<div class="diff-empty">沒有可比較的編輯記錄。</div>';if(!version){if(historyVersionTitle)historyVersionTitle.textContent='尚未選擇版本';if(historyVersionMeta)historyVersionMeta.textContent='';if(historyVersionDiff)historyVersionDiff.innerHTML=emptyHtml;if(historyInlineVersionTitle)historyInlineVersionTitle.textContent='尚未選擇版本';if(historyInlineVersionMeta)historyInlineVersionMeta.textContent='';if(historyInlineVersionDiff)historyInlineVersionDiff.innerHTML=emptyHtml;if(historyInlineCurrentDiff)historyInlineCurrentDiff.innerHTML=emptyHtml;if(historyRestoreBtn)historyRestoreBtn.disabled=true;if(historyInlineRestoreBtn)historyInlineRestoreBtn.disabled=true;return;}selectedHistoryId=version.id;const metaText=[getHistorySavedAtLabel(version),formatHistoryMode(version.mode),version.savedBy||''].filter(Boolean).join(' ・ ');const mobileHtml=renderHighlightedHistoryHtml(version.text||'',editor?.value||'');const desktopCompare=buildHistoryCompareContext(version.text||'',editor?.value||'');if(historyVersionTitle)historyVersionTitle.textContent=version.filename||'未命名 TXT';if(historyVersionMeta)historyVersionMeta.textContent=metaText;if(historyVersionDiff)historyVersionDiff.innerHTML=mobileHtml;if(historyInlineVersionTitle)historyInlineVersionTitle.textContent=version.filename||'未命名 TXT';if(historyInlineVersionMeta)historyInlineVersionMeta.textContent=metaText;if(historyInlineVersionDiff)historyInlineVersionDiff.innerHTML=desktopCompare.leftHtml;if(historyInlineCurrentDiff)historyInlineCurrentDiff.innerHTML=desktopCompare.rightHtml;if(historyRestoreBtn)historyRestoreBtn.disabled=false;if(historyInlineRestoreBtn)historyInlineRestoreBtn.disabled=false;}
    async function loadHistoryVersions(){if(!historyUrl)return;try{const res=await fetch(historyUrl,{headers:{'Authorization':'Bearer '+(localStorage.getItem('adm-token')||'')}});const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.error||'讀取編輯記錄失敗');historyVersions=Array.isArray(data.versions)?data.versions:[];if(!historyVersions.some(entry=>entry.id===selectedHistoryId))selectedHistoryId=historyVersions.length?historyVersions[historyVersions.length-1].id:'';renderHistoryButton();renderHistoryList();renderHistoryDiff();}catch(err){setStatusMessage(err.message||'讀取編輯記錄失敗','error');}}
    async function clearHistoryVersions(){if(!historyUrl)return;const confirmed=await openHistoryClearConfirm();if(!confirmed)return;try{const res=await fetch(historyUrl,{method:'DELETE',headers:{'Authorization':'Bearer '+(localStorage.getItem('adm-token')||'')}});const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.error||'清空編輯記錄失敗');historyVersions=[];selectedHistoryId='';renderHistoryButton();closeHistoryDetailModal();closeHistoryModal();setStatusMessage('已清空編輯記錄。','success');}catch(err){setStatusMessage(err.message||'清空編輯記錄失敗','error');}}
    function restoreHistoryVersion(){const version=historyVersions.find(entry=>entry.id===selectedHistoryId);if(!version)return;applyTrackedState({text:version.text||'',filename:(version.filename||filenameInput?.value||'').replace(/\\.txt$/i,'')},'已還原選取的編輯記錄。','目前內容與選取版本相同。');window.applyTxtTocState?.(version.tocState||null,false);renderHistoryDiff();}
    function runFormatAction(action){if(!editor)return;const value=editor.value||'';switch(action){case 'open_toc':tocModal?.classList.add('on');tocModal?.setAttribute('aria-hidden','false');tocCloseBtn?.focus();return;case 'add_blank_line':applyTrackedState({text:addBlankLineBetweenParagraphs(value),filename:filenameInput?.value||''},'已在每個段落之間新增一個空列。','目前沒有可新增空列的段落間隔。');return;case 'trim_blank_lines':applyTrackedState({text:trimExtraBlankLines(value),filename:filenameInput?.value||''},'已移除段落間所有空列。','目前段落間沒有空列。');return;case 'cjk_spacing':applyTrackedState({text:addCjkSpacing(value),filename:filenameInput?.value||''},'已在中英文之間補上空白。','目前不需要調整中英文空白。');return;case 'indent_add':applyTrackedState({text:formatParagraphIndent(value),filename:filenameInput?.value||''},'已在每一行行首插入兩個全形空格。','目前每一行都已有段首縮排。');return;case 'indent_remove':applyTrackedState({text:stripParagraphIndent(value),filename:filenameInput?.value||''},'已移除段首縮排。','目前沒有可移除的段首縮排。');return;case 'cn_to_twp':if(!cnToTwp){setStatusMessage('繁簡轉換元件尚未載入。','error');return;}applyTrackedState({text:window.TxtFormat?window.TxtFormat.transformText(value,cnToTwp):cnToTwp(value),filename:filenameInput?.value||''},'已轉成繁體中文（台灣）。');return;case 't_to_cn':if(!tToCn){setStatusMessage('繁簡轉換元件尚未載入。','error');return;}applyTrackedState({text:window.TxtFormat?window.TxtFormat.transformText(value,tToCn):tToCn(value),filename:filenameInput?.value||''},'已轉成簡體中文。');return;case 'punct_fullwidth':applyTrackedState({text:halfwidthPunctuationToFullwidth(value),filename:filenameInput?.value||''},'已將半形符號轉為全形符號。','目前沒有需要轉換的半形符號。');return;case 'find_replace':openFindReplaceModal();return;default:return;}}
    function findNextMatch(startIndex=null){if(!editor)return false;const needle=String(findInput?.value||'');if(!needle){updateFindSummary();setStatusMessage('請先輸入要尋找的文字。','error');return false;}const haystack=getFindText();const total=countMatches(haystack,needle);if(!total){updateFindSummary();setStatusMessage('找不到符合的文字。','error');return false;}const from=startIndex===null?(editor.getVisibleSelection?.()?.to??editor.selectionEnd??0):startIndex;let idx=haystack.indexOf(needle,from);if(idx<0&&from>0)idx=haystack.indexOf(needle,0);if(idx<0){updateFindSummary();setStatusMessage('找不到符合的文字。','error');return false;}const ordinal=getMatchOrdinal(haystack,needle,idx),range=editor.visibleRangeToSource?.(idx,idx+needle.length)||{from:idx,to:idx+needle.length};editor.focus();editor.setSelectionRange(range.from,range.to,'forward');requestAnimationFrame(()=>centerSelectionInEditor(range.from));updateFindSummary(idx);setStatusMessage('已找到第 '+ordinal+' / '+total+' 筆。','success');return true;}
    function replaceCurrentMatch(){if(checkedLines.size)return replaceCheckedLines();if(!editor)return false;const needle=String(findInput?.value||''),replacement=String(replaceInput?.value||'');if(!needle){updateFindSummary();setStatusMessage('請先輸入要尋找的文字。','error');return false;}const visibleSelection=editor.getVisibleSelection?.()||{from:editor.selectionStart??0,to:editor.selectionEnd??0},selected=getFindText().slice(visibleSelection.from,visibleSelection.to);if(selected!==needle&&!findNextMatch(visibleSelection.to))return false;const start=editor.selectionStart??0,end=editor.selectionEnd??start;commitPendingInputGroup();pendingInputState=null;rememberUndoState(snapshotState(),true);editor.setRangeText(replacement,start,end,'end');resizeEditor();syncDirtyState();editor.focus();const remaining=countMatches(getFindText(),needle);updateFindSummary();setStatusMessage('已取代 1 筆，剩餘 '+remaining+' 筆符合結果。','success');return true;}
    function replaceAllMatches(){if(!editor)return;const needle=String(findInput?.value||''),replacement=String(replaceInput?.value||'');if(!needle){updateFindSummary();setStatusMessage('請先輸入要尋找的文字。','error');return;}const total=countMatches(getFindText(),needle);if(!total){updateFindSummary();setStatusMessage('找不到符合的文字。','error');return;}const changed=applyTrackedState({text:editor.replaceAllVisibleMatches?.(needle,replacement)??editor.value.split(needle).join(replacement),filename:filenameInput?.value||''},'已取代 '+total+' 筆結果。','目前沒有找到要取代的文字。');if(changed)window.alert('已取代'+total+'筆結果。');}
    function insertIndentAtCursor(event){if(!editor||event.key!=='Tab'||event.shiftKey||event.altKey||event.ctrlKey||event.metaKey)return false;event.preventDefault();commitPendingInputGroup();rememberUndoState(snapshotState(),true);const start=editor.selectionStart??0,end=editor.selectionEnd??start;editor.setRangeText(INDENT,start,end,'end');resizeEditor();syncDirtyState();return true;}
    function prepareEnterInput(event){if(!editor||event.key!=='Enter'||event.altKey||event.ctrlKey||event.metaKey)return;if(isComposing||event.isComposing||editor.readOnly)return;commitPendingInputGroup();pendingInputState=snapshotState();}
    function closeLeaveModal(){closeModal(leaveModal);leaveViaHistory=false;}
    function showLeaveModal(viaHistory=false){leaveViaHistory=viaHistory;openModal(leaveModal);leaveStayBtn?.focus();}
    function confirmLeave(){allowLeave=true;closeLeaveModal();if(leaveViaHistory)history.back();else window.close();}
    function getSelectedEncoding(){return String(encodingSelect?.value||'auto');}
    function buildUrlWithEncoding(rawUrl,encodingValue){if(!rawUrl)return'';const url=new URL(rawUrl,window.location.origin);if(encodingValue&&encodingValue!=='auto')url.searchParams.set('encoding',encodingValue);else url.searchParams.delete('encoding');return url.toString();}
    async function refreshTxtWithEncoding(encodingValue){if(!txtReloadUrl||!editor)return false;const res=await fetch(buildUrlWithEncoding(txtReloadUrl,encodingValue),{cache:'no-store',headers:{'Authorization':'Bearer '+(localStorage.getItem('adm-token')||'')}});const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.error||'重新載入 TXT 失敗');commitPendingInputGroup();undoStack=[];redoStack=[];pendingInputState=null;inputGroupState=null;inputGroupTarget='';clearInputGroupTimer();suspendTracking=true;editor.value=typeof data.text==='string'?data.text:'';editor.defaultValue=editor.value;if(filenameInput&&typeof data.filename==='string'&&data.filename){const nextName=data.filename.replace(/\\.txt$/i,'');filenameInput.value=nextName;filenameInput.defaultValue=nextName;document.title=nextName;}suspendTracking=false;lastSavedText=editor.value;lastSavedFilename=filenameInput?filenameInput.value:'';currentEncoding=String(data.selectedEncoding||encodingValue||'auto');syncEncodingMenuState(currentEncoding);resizeEditor();updateUndoButtons();updateFindSummary();const updatedAtText=document.getElementById('updatedAtText');if(updatedAtText)updatedAtText.textContent=data.updatedAtLabel||'';const metaDotPrimary=document.getElementById('metaDotPrimary'),updatedByText=document.getElementById('updatedByText'),updatedByWrap=document.getElementById('updatedByWrap'),updatedDot=document.getElementById('updatedDot');if(updatedByText)updatedByText.textContent=data.updatedByLabel||'';if(metaDotPrimary)metaDotPrimary.style.display=data.updatedAtLabel?'':'none';if(updatedByWrap)updatedByWrap.style.display=data.updatedByLabel?'':'none';if(updatedDot)updatedDot.style.display=(data.updatedAtLabel&&data.updatedByLabel)?'':'none';const pageUrl=new URL(window.location.href);if(currentEncoding&&currentEncoding!=='auto')pageUrl.searchParams.set('encoding',currentEncoding);else pageUrl.searchParams.delete('encoding');window.history.replaceState({},'',pageUrl.toString());setStatusMessage('已切換為 '+(data.encoding||currentEncoding||'auto')+'。','success');syncDirtyState();return true;}
    async function handleEncodingChange(forcedEncoding=''){const nextEncoding=String(forcedEncoding||getSelectedEncoding()||'auto');if(nextEncoding===currentEncoding){syncEncodingMenuState(currentEncoding);return;}if(hasUnsavedChanges()&&!window.confirm('目前還有尚未儲存的內容，切換編碼會重新載入文字內容。要繼續嗎？')){syncEncodingMenuState(currentEncoding);return;}setStatusMessage('正在套用編碼…');try{await refreshTxtWithEncoding(nextEncoding);}catch(err){syncEncodingMenuState(currentEncoding);setStatusMessage(err.message||'切換編碼失敗','error');}}
    async function saveText(mode='manual'){if(!saveUrl||saveInFlight)return false;if(mode==='auto'&&!hasUnsavedChanges())return false;commitPendingInputGroup();saveInFlight=true;if(saveBtn)saveBtn.disabled=true;setStatusMessage(mode==='auto'?'自動儲存中…':'儲存中…');try{const res=await fetch(buildUrlWithEncoding(saveUrl,getSelectedEncoding()),{method:'PUT',headers:{'Content-Type':'application/json','Authorization':'Bearer '+(localStorage.getItem('adm-token')||'')} ,body:JSON.stringify({text:editor.value,filename:filenameInput?.value||'',saveMode:mode,encoding:getSelectedEncoding(),tocState:window.getTxtTocState?.()||null})});const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.error||'儲存失敗');if(filenameInput&&typeof data.filename==='string'&&data.filename){filenameInput.value=data.filename.replace(/\\.txt$/i,'');document.title=data.filename.replace(/\\.txt$/i,'');}lastSavedText=editor.value;lastSavedFilename=filenameInput?filenameInput.value:'';setStatusMessage(mode==='auto'?'已自動儲存。':'已儲存。','success');const updatedAtText=document.getElementById('updatedAtText');if(updatedAtText&&data.updatedAtLabel)updatedAtText.textContent=data.updatedAtLabel;const metaDotPrimary=document.getElementById('metaDotPrimary'),updatedByText=document.getElementById('updatedByText'),updatedByWrap=document.getElementById('updatedByWrap'),updatedDot=document.getElementById('updatedDot');if(updatedByText&&data.updatedByLabel)updatedByText.textContent=data.updatedByLabel;if(metaDotPrimary)metaDotPrimary.style.display=data.updatedAtLabel?'':'none';if(updatedByWrap)updatedByWrap.style.display=data.updatedByLabel?'':'none';if(updatedDot)updatedDot.style.display=(data.updatedAtLabel&&data.updatedByLabel)?'':'none';await loadHistoryVersions();syncDirtyState();return true;}catch(err){setStatusMessage(err.message||'儲存失敗','error');return false;}finally{saveInFlight=false;if(saveBtn)saveBtn.disabled=false;}}
    function handleBeforeUnload(event){if(allowLeave||!hasUnsavedChanges())return;event.preventDefault();event.returnValue='';}
    function handleUndoRedoKey(event){const key=event.key.toLowerCase();if(event.ctrlKey&&!event.shiftKey&&!event.altKey&&!event.metaKey&&key==='z'){event.preventDefault();event.stopPropagation();undoAction();return true;}if(event.ctrlKey&&event.shiftKey&&!event.altKey&&!event.metaKey&&key==='z'){event.preventDefault();event.stopPropagation();redoAction();return true;}return false;}
    makeFloatingWindowDraggable(formatWindow,formatDragHandle);makeFloatingWindowDraggable(findReplaceWindow,findDragHandle);syncEncodingMenuState(currentEncoding);editor?.addEventListener('beforeinput',handleFieldBeforeInput);editor?.addEventListener('input',handleEditorInput);editor?.addEventListener('compositionstart',handleCompositionStart);editor?.addEventListener('compositionend',handleCompositionEnd);editor?.addEventListener('keydown',event=>{if(handleUndoRedoKey(event))return;if(insertIndentAtCursor(event))return;prepareEnterInput(event);});filenameInput?.addEventListener('beforeinput',handleFieldBeforeInput);filenameInput?.addEventListener('input',handleFilenameInput);filenameInput?.addEventListener('compositionstart',handleCompositionStart);filenameInput?.addEventListener('compositionend',handleCompositionEnd);filenameInput?.addEventListener('keydown',handleUndoRedoKey);encodingToggleBtn?.addEventListener('click',event=>{event.preventDefault();toggleEncodingMenu();});encodingMenuItems.forEach(item=>item.addEventListener('click',()=>{const nextEncoding=String(item.dataset.encodingValue||'auto');closeEncodingMenu();syncEncodingMenuState(nextEncoding);handleEncodingChange(nextEncoding);}));formatBtn?.addEventListener('click',openFormatModal);undoBtn?.addEventListener('click',undoAction);redoBtn?.addEventListener('click',redoAction);formatModalBg?.addEventListener('click',closeFormatModal);formatCloseBtn?.addEventListener('click',closeFormatModal);formatActionBtns.forEach(btn=>btn.addEventListener('click',()=>runFormatAction(btn.dataset.action||'')));findReplaceModalBg?.addEventListener('click',closeFindReplaceModal);findReplaceCloseBtn?.addEventListener('click',closeFindReplaceModal);findInput?.addEventListener('input',()=>updateFindSummary());findNextBtn?.addEventListener('click',()=>findNextMatch());replaceOneBtn?.addEventListener('click',replaceCurrentMatch);replaceAllBtn?.addEventListener('click',replaceAllMatches);historyModalBg?.addEventListener('click',closeHistoryModal);historyCloseBtn?.addEventListener('click',closeHistoryModal);historyClearBtn?.addEventListener('click',clearHistoryVersions);historyDetailModalBg?.addEventListener('click',closeHistoryDetailModal);historyDetailCloseBtn?.addEventListener('click',closeHistoryDetailModal);historyRestoreBtn?.addEventListener('click',restoreHistoryVersion);historyInlineRestoreBtn?.addEventListener('click',restoreHistoryVersion);historyClearConfirmModalBg?.addEventListener('click',()=>closeHistoryClearConfirm(false));historyClearCancelBtn?.addEventListener('click',()=>closeHistoryClearConfirm(false));historyClearConfirmBtn?.addEventListener('click',()=>closeHistoryClearConfirm(true));saveBtn?.addEventListener('click',()=>saveText('manual'));leaveModalBg?.addEventListener('click',closeLeaveModal);leaveStayBtn?.addEventListener('click',closeLeaveModal);leaveConfirmBtn?.addEventListener('click',confirmLeave);window.addEventListener('resize',()=>{scheduleStickySync();if(encodingMenu?.classList.contains('is-open'))positionEncodingMenu();});window.addEventListener('scroll',()=>{scheduleStickySync();if(encodingMenu?.classList.contains('is-open'))positionEncodingMenu();},{passive:true});
    document.addEventListener('click',event=>{if(!encodingMenu||!encodingToggleBtn)return;if(encodingMenu.contains(event.target)||encodingToggleBtn.contains(event.target))return;closeEncodingMenu();});
    editor?.addEventListener('txt-format-beforechange',()=>{commitPendingInputGroup();pendingInputState=snapshotState();});
    window.addEventListener('txt-display-mode-change',()=>updateFindSummary());
    document.addEventListener('keydown',event=>{const key=event.key.toLowerCase();if(event.ctrlKey&&!event.shiftKey&&!event.metaKey&&(!event.altKey||!event.getModifierState?.('AltGraph'))&&key==='r'){event.preventDefault();if(historyModal?.classList.contains('on')){if(historyClearConfirmModal?.classList.contains('on'))closeHistoryClearConfirm(false);if(historyDetailModal?.classList.contains('on'))closeHistoryDetailModal();closeHistoryModal();}else openHistoryModal();}});
    document.addEventListener('keydown',event=>{const key=event.key.toLowerCase();if(event.ctrlKey&&!event.shiftKey&&!event.metaKey&&(!event.altKey||!event.getModifierState?.('AltGraph'))&&key==='m'){event.preventDefault();if(formatModal?.classList.contains('on'))closeFormatModal();else openFormatModal();return;}if(event.ctrlKey&&!event.shiftKey&&!event.metaKey&&(!event.altKey||!event.getModifierState?.('AltGraph'))&&key==='h'){event.preventDefault();if(findReplaceModal?.classList.contains('on'))closeFindReplaceModal();else openFindReplaceModal();return;}if(event.ctrlKey&&!event.shiftKey&&!event.metaKey&&(!event.altKey||!event.getModifierState?.('AltGraph'))&&key==='s'){event.preventDefault();saveText('manual');return;}if(event.ctrlKey&&!event.shiftKey&&!event.altKey&&!event.metaKey&&key==='z'){event.preventDefault();undoAction();return;}if(event.ctrlKey&&event.shiftKey&&!event.altKey&&!event.metaKey&&key==='z'){event.preventDefault();redoAction();return;}if(event.key==='Escape'&&encodingMenu?.classList.contains('is-open')){event.preventDefault();closeEncodingMenu();return;}if(event.key==='Escape'&&historyClearConfirmModal?.classList.contains('on')){event.preventDefault();closeHistoryClearConfirm(false);return;}if(event.key==='Escape'&&historyDetailModal?.classList.contains('on')){event.preventDefault();closeHistoryDetailModal();return;}if(event.key==='Escape'&&historyModal?.classList.contains('on')){event.preventDefault();closeHistoryModal();return;}if(event.key==='Escape'&&findReplaceModal?.classList.contains('on')){event.preventDefault();closeFindReplaceModal();return;}if(event.key==='Escape'&&formatModal?.classList.contains('on')){event.preventDefault();closeFormatModal();return;}if(event.key==='Escape'&&leaveModal?.classList.contains('on')){event.preventDefault();closeLeaveModal();}});
    syncStickyActions();renderHistoryButton();updateUndoButtons();loadHistoryVersions();window.setInterval(()=>{if(hasUnsavedChanges())saveText('auto');},AUTOSAVE_MS);window.addEventListener('beforeunload',handleBeforeUnload);history.pushState({txtPreviewGuard:true},'');window.addEventListener('popstate',()=>{if(allowLeave||!hasUnsavedChanges())return;history.pushState({txtPreviewGuard:true},'');showLeaveModal(true);});
  </script>` : ''}
  ${noContextMenuScript}
</body>
</html>`;
}

function getPreviewLabel(file) {
  const baseName = file?.name || path.basename(file?.key || 'document');
  if (file?.ext === '.pdf') return baseName;
  return baseName;
}

function getPreviewHubLabel(file) {
  return file?.name || path.basename(file?.key || 'document');
}

function buildPreviewPdf(text, title) {
  const safeTitle = String(title || 'preview');
  const lines = normalizePreviewText(text).split('\n');
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const marginX = 56;
  const marginTop = 72;
  const marginBottom = 60;
  const fontSize = 12;
  const lineHeight = 18;
  const usableWidth = pageWidth - marginX * 2;
  const maxChars = Math.max(24, Math.floor(usableWidth / (fontSize * 0.56)));
  const maxLinesPerPage = Math.max(10, Math.floor((pageHeight - marginTop - marginBottom) / lineHeight));

  const wrapped = [];
  for (const rawLine of lines) {
    const line = rawLine.replace(/\t/g, '    ');
    if (!line) {
      wrapped.push('');
      continue;
    }
    let rest = line;
    while (rest.length > maxChars) {
      wrapped.push(rest.slice(0, maxChars));
      rest = rest.slice(maxChars);
    }
    wrapped.push(rest);
  }
  /*
  if (!wrapped.length) wrapped.push('這份文件沒有可顯示的文字內容。');

  */
  if (!wrapped.length) wrapped.push('This document does not contain readable text for preview.');

  const pages = [];
  for (let i = 0; i < wrapped.length; i += maxLinesPerPage) {
    pages.push(wrapped.slice(i, i + maxLinesPerPage));
  }

  const objects = [];
  const addObject = body => {
    objects.push(body);
    return objects.length;
  };
  const pdfHexText = value => {
    const hex = [];
    for (const ch of String(value || '')) {
      const cp = ch.codePointAt(0);
      if (cp <= 0xFFFF) {
        hex.push(cp.toString(16).padStart(4, '0'));
      } else {
        const n = cp - 0x10000;
        const hi = 0xD800 + (n >> 10);
        const lo = 0xDC00 + (n & 0x3FF);
        hex.push(hi.toString(16).padStart(4, '0'));
        hex.push(lo.toString(16).padStart(4, '0'));
      }
    }
    return hex.join('').toUpperCase();
  };

  const cidFontId = addObject('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /MSungStd-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 7 >> /DW 1000 >>');
  const fontId = addObject(`<< /Type /Font /Subtype /Type0 /BaseFont /MSungStd-Light /Encoding /UniCNS-UTF16-H /DescendantFonts [${cidFontId} 0 R] >>`);
  const pageIds = [];

  pages.forEach((pageLines, pageIndex) => {
    const content = ['BT', `/F1 ${fontSize} Tf`, `${marginX} ${pageHeight - marginTop} Td`];
    pageLines.forEach((line, idx) => {
      if (idx > 0) content.push(`0 -${lineHeight} Td`);
      content.push(`<${pdfHexText(line)}> Tj`);
    });
    content.push('ET');
    const contentStream = content.join('\n');
    const contentId = addObject(`<< /Length ${Buffer.byteLength(contentStream, 'utf8')} >>\nstream\n${contentStream}\nendstream`);
    const pageId = addObject(`<< /Type /Page /Parent PAGES_ID 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    pageIds.push(pageId);
  });

  const pagesId = addObject(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  pageIds.forEach(id => {
    objects[id - 1] = objects[id - 1].replace('PAGES_ID', String(pagesId));
  });

  const titleHex = Buffer.from(safeTitle, 'utf16le').toString('hex').toUpperCase();
  const infoId = addObject(`<< /Title <FEFF${titleHex}> /Producer (Catalog Server Preview) >>`);
  const catalogId = addObject(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, idx) => {
    offsets[idx + 1] = Buffer.byteLength(pdf, 'utf8');
    pdf += `${idx + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf, 'utf8');
}

function resolvePreview(item, previewIndex = 0, collection = 'scenario', preferredEncoding = '') {
  const files = getPreviewableFiles(item, collection);
  const file = files[Number(previewIndex)];
  if (!file) return null;
  if (!fs.existsSync(file.abs)) return null;
  if (PREVIEWABLE_MEDIA_MIME[file.ext]) {
    return {
      type: 'media',
      filename: file.name,
      label: getPreviewLabel(file),
      mimeType: getPreviewMediaMimeType(file.ext),
      file,
      abs: file.abs
    };
  }
  if (file.ext === '.pdf') {
    return {
      type: 'pdf',
      filename: getPreviewLabel(file),
      label: getPreviewLabel(file),
      file,
      buffer: null,
      abs: file.abs
    };
  }
  if (file.ext === '.doc') {
    return {
      type: 'html',
      filename: `${path.parse(file.name).name}.html`,
      label: getPreviewLabel(file),
      file,
      blocks: null,
      layoutMode: 'reading',
      html: '',
      abs: null
    };
  }
  if (file.ext === '.docx') {
    const docxPreview = getCachedDocxHtmlBlocks(file.abs);
    return {
      type: 'html',
      filename: `${path.parse(file.name).name}.html`,
      label: getPreviewLabel(file),
      file,
      blocks: docxPreview.blocks,
      layoutMode: docxPreview.layoutMode,
      html: '',
      abs: null
    };
  }
  const selectedEncoding = normalizeTextEncodingChoice(preferredEncoding);
  const textMeta = file.ext === '.txt'
    ? readTextFile(file.abs, selectedEncoding)
    : null;
  if (file.ext === '.html' || file.ext === '.htm') {
    return {
      type: 'html-file',
      filename: file.name,
      label: getPreviewLabel(file),
      file,
      text: ensureHtmlPreviewCharset(readTextFile(file.abs).text),
      html: '',
      abs: null
    };
  }
  const text = file.ext === '.txt' ? (textMeta?.text || '') : getPreviewSourceText(file, selectedEncoding);
  return {
    type: 'html',
    filename: `${file.ext === '.txt' ? file.name.replace(/\.txt$/i, '') : path.parse(file.name).name}.html`,
    label: getPreviewLabel(file),
    file,
    text,
    textEncoding: textMeta?.encoding || '',
    selectedEncoding: selectedEncoding || 'auto',
    html: '',
    abs: null
  };
}

function resolvePreviewFileIndexByShare(item, share = {}, files = getPreviewableFiles(item, share.collection || 'scenario')) {
  if (item.ockitSite && share.relativePath === OCKIT_SHARE_PATH) {
    const entryPath = OCKIT_FOLDER + '/' + getOckitEntry(item);
    return files.findIndex(file => file.relativePath === entryPath);
  }
  const idx = files.findIndex(file => {
    if (share.fileKey && file?.key === share.fileKey) return true;
    if (share.relativePath && String(file?.relativePath || '').replace(/\\/g, '/') === share.relativePath) return true;
    return false;
  });
  return idx;
}

function getPreviewShareEntry(cfg, token = '') {
  const key = String(token || '').trim();
  if (!key) return null;
  const source = cfg?.previewShareLinks?.[key];
  if (!source || typeof source !== 'object') return null;
  return {
    token: key,
    collection: sanitizeCollectionKey(source.collection, { collections: getCollectionsConfig(cfg) }),
    itemId: String(source.itemId || '').trim(),
    fileKey: String(source.fileKey || '').trim(),
    relativePath: String(source.relativePath || '').replace(/\\/g, '/').trim(),
    createdAt: Number(source.createdAt) || Date.now(),
    enabled: source.enabled !== false,
    passwordHash: typeof source.passwordHash === 'string' ? source.passwordHash : ''
  };
}

function resolveSharedPreview(cfg, token = '') {
  const share = getPreviewShareEntry(cfg, token);
  if (!share?.itemId) return null;
  const cat = readCat(share.collection, { syncFiles: false });
  const storedItem = (cat.items || []).find(entry => entry.id === share.itemId);
  if (!storedItem) return null;
  const item = syncStoredItemFiles(storedItem, share.collection, getCollectionConfig(share.collection, cfg).mode);
  const previewIndex = resolvePreviewFileIndexByShare(item, share);
  if (previewIndex < 0) return null;
  const preview = resolvePreview(item, previewIndex, share.collection);
  if (!preview || isOckitEditor(preview)) return null;
  return { share, item, preview, previewIndex };
}

function normalizePreviewShareLinks(existingLinks = {}, cfg = null) {
  const sourceLinks = existingLinks && typeof existingLinks === 'object' && !Array.isArray(existingLinks) ? existingLinks : {};
  const collections = getCollectionsConfig(cfg);
  const catCache = new Map();
  const seenTargets = new Set();
  const orderedEntries = Object.entries(sourceLinks)
    .map(([token, entry], index) => ({
      token: String(token || '').trim(),
      entry,
      index,
      createdAt: Number(entry?.createdAt) || 0
    }))
    .sort((a, b) => {
      if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      if (a.createdAt && !b.createdAt) return -1;
      if (!a.createdAt && b.createdAt) return 1;
      return a.index - b.index;
    });
  const normalized = {};

  for (const { token, entry } of orderedEntries) {
    if (!token || !entry || typeof entry !== 'object') continue;
    const rawCollection = String(entry.collection || '').trim().toLowerCase();
    const collection = sanitizeCollectionKey(rawCollection || 'scenario', { collections });
    if (rawCollection && collection !== rawCollection) continue;
    const share = {
      collection,
      itemId: String(entry.itemId || '').trim(),
      fileKey: String(entry.fileKey || '').trim(),
      relativePath: String(entry.relativePath || '').replace(/\\/g, '/').trim(),
      createdAt: Number(entry.createdAt) || Date.now(),
      enabled: entry.enabled !== false,
      passwordHash: typeof entry.passwordHash === 'string' ? entry.passwordHash : ''
    };
    if (!share.itemId || (!share.fileKey && !share.relativePath)) continue;
    const targetKey = [collection, share.itemId, share.fileKey || share.relativePath].join('::');
    if (seenTargets.has(targetKey)) continue;

    if (!catCache.has(collection)) {
      catCache.set(collection, readCat(collection, { syncFiles: false }));
    }
    const cat = catCache.get(collection);
    const item = (cat?.items || []).find(candidate => candidate.id === share.itemId);
    if (!item) continue;
    const files = getPreviewableFiles(item, collection, cfg);
    const file = files[resolvePreviewFileIndexByShare(item, share, files)];
    if (!file || !fs.existsSync(file.abs)) continue;

    seenTargets.add(targetKey);
    normalized[token] = share;
  }

  return normalized;
}

function cleanupPreviewShareLinksInConfig(cfg = null) {
  const currentCfg = cfg && typeof cfg === 'object' ? cfg : readCfg();
  const normalizedLinks = normalizePreviewShareLinks(currentCfg.previewShareLinks || {}, currentCfg);
  if (JSON.stringify(currentCfg.previewShareLinks || {}) !== JSON.stringify(normalizedLinks)) {
    currentCfg.previewShareLinks = normalizedLinks;
    writeJSON(CFG_FILE, currentCfg);
  }
  return currentCfg;
}

function getPublicShareOrigin(cfg = null) {
  return DEFAULT_PUBLIC_SHARE_ORIGIN;
}

function getPublicShareSiteSlug(cfg = null) {
  return normalizePublicShareSiteSlug(process.env.PUBLIC_SHARE_SITE_SLUG) || normalizePublicShareSiteSlug(cfg?.publicShareSiteSlug);
}

function buildPreviewSharePath(token = '', cfg = null) {
  const encodedToken = encodeURIComponent(String(token || '').trim());
  const siteSlug = getPublicShareSiteSlug(cfg);
  if (siteSlug) return `/${siteSlug}/${encodedToken}`;
  return `/preview-share/${encodedToken}`;
}

function buildPreviewShareUrl(req, token = '', cfg = null) {
  const resolvedCfg = cfg || readCfg();
  const sharePath = buildPreviewSharePath(token, resolvedCfg);
  const publicShareOrigin = getPublicShareOrigin(resolvedCfg);
  return {
    sharePath,
    shareUrl: publicShareOrigin
      ? new URL(sharePath, `${publicShareOrigin}/`).toString()
      : `${req.protocol}://${req.get('host')}${sharePath}`
  };
}

function isTrustedPublicShareRequest(req, cfg = null) {
  const publicShareOrigin = getPublicShareOrigin(cfg);
  const siteSlug = getPublicShareSiteSlug(cfg);
  if (!publicShareOrigin || !siteSlug) return true;
  const forwardedHost = String(req?.headers['x-forwarded-host'] || '').trim().toLowerCase();
  const sharedSlug = normalizePublicShareSiteSlug(req?.headers['x-share-site-slug'] || '');
  let publicShareHost = '';
  try {
    publicShareHost = new URL(publicShareOrigin).host.toLowerCase();
  } catch {}
  return !!publicShareHost && forwardedHost === publicShareHost && sharedSlug === siteSlug;
}

function ensureTrustedPublicShareRequest(req, res, cfg = null, responseType = 'html') {
  if (isTrustedPublicShareRequest(req, cfg)) return true;
  if (responseType === 'json') {
    res.status(404).json({ error: 'Not found' });
  } else {
    res.status(404).send('Not found');
  }
  return false;
}

function getPreviewSharePasswordVersion(cfg, share = {}) {
  return sign(String(share?.passwordHash || ''), cfg?.authSecret || '');
}

function makePreviewShareAccessToken(cfg, share = {}) {
  const body = Buffer.from(JSON.stringify({
    iat: Date.now(),
    rnd: crypto.randomBytes(8).toString('hex'),
    token: String(share?.token || '').trim(),
    pv: getPreviewSharePasswordVersion(cfg, share)
  })).toString('base64url');
  const sig = sign(body, cfg.authSecret);
  return `${body}.${sig}`;
}

function verifyPreviewShareAccessToken(cfg, share = {}, token = '') {
  if (!token || !token.includes('.')) return false;
  const [body, sig] = token.split('.');
  if (!body || !sig) return false;
  const expected = sign(body, cfg.authSecret);
  if (!safeEq(sig, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!(Number(payload.iat) > 0 && (Date.now() - Number(payload.iat)) <= PREVIEW_SHARE_ACCESS_TTL_MS)) return false;
    if (String(payload.token || '').trim() !== String(share?.token || '').trim()) return false;
    if (String(payload.pv || '') !== getPreviewSharePasswordVersion(cfg, share)) return false;
    return true;
  } catch {
    return false;
  }
}

function getPreviewShareAccessTokenFromReq(req) {
  const headerToken = String(req.headers['x-preview-share-access'] || '').trim();
  if (headerToken) return headerToken;
  const queryToken = String(req.query?.access || '').trim();
  return queryToken;
}

function getPreviewShareAccessState(cfg, share = {}, req = null) {
  if (!share?.token) return { ok: false, status: 404, error: '找不到分享的線上閱覽檔案' };
  if (share.enabled === false) return { ok: false, status: 403, error: '此公開連結目前已取消公開' };
  if (!share.passwordHash) return { ok: true, requiresPassword: false };
  const accessToken = req ? getPreviewShareAccessTokenFromReq(req) : '';
  if (verifyPreviewShareAccessToken(cfg, share, accessToken)) return { ok: true, requiresPassword: true };
  return {
    ok: false,
    status: 401,
    error: '此公開連結需要密碼',
    requiresPassword: true
  };
}

function listPreviewSharesForCollection(cfg, collection = 'scenario', req = null) {
  const cat = readCat(collection);
  const itemMap = new Map((cat.items || []).map(item => [item.id, item]));
  return Object.keys(cfg?.previewShareLinks || {})
    .map(token => {
      const share = getPreviewShareEntry(cfg, token);
      if (!share || share.collection !== collection) return null;
      const item = itemMap.get(share.itemId);
      if (!item) return null;
      const previewIndex = resolvePreviewFileIndexByShare(item, share);
      if (previewIndex < 0) return null;
      const preview = resolvePreview(item, previewIndex, share.collection);
      if (!preview) return null;
      const shareUrlInfo = req
        ? buildPreviewShareUrl(req, token, cfg)
        : { sharePath: buildPreviewSharePath(token, cfg), shareUrl: '' };
      return {
        token,
        itemId: item.id,
        itemTitle: item.translatedTitle || item.title || item.subtitle || '未命名項目',
        previewLabel: preview.label || preview.filename || preview.file?.name || '',
        previewFilename: preview.filename || preview.file?.name || '',
        createdAt: Number(share.createdAt) || Date.now(),
        createdAtLabel: formatDateTimeToSecond(share.createdAt),
        enabled: share.enabled !== false,
        hasPassword: !!share.passwordHash,
        sharePath: shareUrlInfo.sharePath,
        shareUrl: shareUrlInfo.shareUrl
      };
    })
    .filter(Boolean)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

function findExistingPreviewShareToken(existingLinks = {}, target = {}) {
  const collection = sanitizeCollectionKey(target.collection || 'scenario');
  const itemId = String(target.itemId || '').trim();
  const fileKey = String(target.fileKey || '').trim();
  const relativePath = String(target.relativePath || '').replace(/\\/g, '/').trim();
  if (!itemId || (!fileKey && !relativePath)) return '';
  for (const [token, rawEntry] of Object.entries(existingLinks || {})) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const entryCollection = sanitizeCollectionKey(rawEntry.collection || 'scenario');
    if (entryCollection !== collection) continue;
    if (String(rawEntry.itemId || '').trim() !== itemId) continue;
    const entryFileKey = String(rawEntry.fileKey || '').trim();
    const entryRelativePath = String(rawEntry.relativePath || '').replace(/\\/g, '/').trim();
    if ((fileKey && entryFileKey === fileKey) || (relativePath && entryRelativePath === relativePath)) {
      return token;
    }
  }
  return '';
}

function remapPreviewShareFileLocations(cfg, collection = 'scenario', itemId = '', moves = []) {
  if (!cfg || typeof cfg !== 'object' || !itemId || !Array.isArray(moves) || !moves.length) return false;
  const links = cfg.previewShareLinks && typeof cfg.previewShareLinks === 'object' ? cfg.previewShareLinks : {};
  const normalizedCollection = sanitizeCollectionKey(collection, { collections: getCollectionsConfig(cfg) });
  const byFileKey = new Map();
  const byRelativePath = new Map();

  moves.forEach(move => {
    const fromFileKey = String(move?.fromFileKey || '').trim();
    const fromRelativePath = String(move?.fromRelativePath || '').replace(/\\/g, '/').trim();
    const toFileKey = String(move?.toFileKey || '').trim();
    const toRelativePath = String(move?.toRelativePath || '').replace(/\\/g, '/').trim();
    if ((!fromFileKey && !fromRelativePath) || (!toFileKey && !toRelativePath)) return;
    const normalizedMove = { toFileKey, toRelativePath };
    if (fromFileKey) byFileKey.set(fromFileKey, normalizedMove);
    if (fromRelativePath) byRelativePath.set(fromRelativePath, normalizedMove);
  });

  let changed = false;
  Object.entries(links).forEach(([token, rawEntry]) => {
    if (!rawEntry || typeof rawEntry !== 'object') return;
    const entryCollection = sanitizeCollectionKey(rawEntry.collection || 'scenario', { collections: getCollectionsConfig(cfg) });
    if (entryCollection !== normalizedCollection || String(rawEntry.itemId || '').trim() !== String(itemId).trim()) return;
    const entryFileKey = String(rawEntry.fileKey || '').trim();
    const entryRelativePath = String(rawEntry.relativePath || '').replace(/\\/g, '/').trim();
    const move = (entryFileKey && byFileKey.get(entryFileKey)) || (entryRelativePath && byRelativePath.get(entryRelativePath));
    if (!move) return;
    links[token] = {
      ...rawEntry,
      fileKey: move.toFileKey,
      relativePath: move.toRelativePath
    };
    changed = true;
  });

  if (changed) cfg.previewShareLinks = links;
  return changed;
}

// 建立或重新啟用某個附件的公開連結；同一個檔案沿用原本的網址和密碼。
function enablePreviewShare(cfg, target) {
  cfg.previewShareLinks = cfg.previewShareLinks && typeof cfg.previewShareLinks === 'object' ? cfg.previewShareLinks : {};
  const shareEntry = { ...target, createdAt: Date.now(), enabled: true, passwordHash: '' };
  let token = findExistingPreviewShareToken(cfg.previewShareLinks, shareEntry);
  if (!token) token = createPreviewShareToken(cfg.previewShareLinks);
  const previous = cfg.previewShareLinks[token] && typeof cfg.previewShareLinks[token] === 'object' ? cfg.previewShareLinks[token] : {};
  cfg.previewShareLinks[token] = {
    ...previous,
    ...shareEntry,
    enabled: true,
    passwordHash: typeof previous.passwordHash === 'string' ? previous.passwordHash : ''
  };
  return token;
}

function createPreviewShareToken(existingLinks = {}) {
  for (let i = 0; i < 8; i += 1) {
    const token = crypto.randomBytes(6).toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    if (token && token !== OCKIT_EDITOR_SHARE_TOKEN && !existingLinks[token]) return token;
  }
  return crypto.randomBytes(12).toString('hex');
}

function getNoContextMenuScript() {
  return `<script>document.addEventListener('contextmenu', event => event.preventDefault());</script>`;
}

function applyNoContextMenuToHtml(html = '') {
  const script = getNoContextMenuScript();
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${script}</body>`);
  return `${html}${script}`;
}

function getRequestOrigin(req, cfg = null) {
  const publicShareOrigin = getPublicShareOrigin(cfg);
  if (publicShareOrigin && isTrustedPublicShareRequest(req, cfg)) return publicShareOrigin;
  const uploadOrigin = String(cfg?.uploadOrigin || '').trim();
  if (uploadOrigin) return uploadOrigin;
  return `${req.protocol}://${req.get('host')}`;
}

function buildAbsoluteUrl(req, targetPath = '', cfg = null) {
  return new URL(String(targetPath || ''), `${getRequestOrigin(req, cfg)}/`).toString();
}

function escapeMetaContent(value) {
  return escapeXml(String(value || '')).replace(/\r?\n/g, ' ').trim();
}

function getPreviewShareEmbedImagePath(cfg, { item, preview, share }) {
  if (!share.enabled || share.passwordHash) return '';
  const imageExts = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
  const previewFile = preview?.file || null;
  if (previewFile?.key && imageExts.has(String(previewFile.ext || '').toLowerCase())) {
    return getPublicPreviewContentUrl(cfg, share.token);
  }
  if (!canAccessCollectionByRole(share.collection, 'public', cfg) || !canAccessItemByRole(item, 'public')) return '';
  const key = [item.coverKey, ...(item.previewKeys || [])].find(isThumbEligibleImageKey);
  return key ? getThumbUrl(key) : '';
}

function getPreviewShareMeta(req, cfg, resolved) {
  const item = resolved?.item || {};
  const preview = resolved?.preview || {};
  const token = String(resolved?.share?.token || '').trim();
  const itemTitle = item.translatedTitle || item.title || preview.label || preview.filename || '公開閱覽';
  const rawFileLabel = String(preview.label || preview.filename || '附件');
  const fileLabel = isOckitIndex(resolved)
    ? (String(item.ockitSite.title || '').trim() || itemTitle)
    : rawFileLabel.replace(/\.txt$/i, '') || rawFileLabel;
  const url = buildAbsoluteUrl(req, buildPreviewSharePath(token, cfg), cfg);
  const imagePath = getPreviewShareEmbedImagePath(cfg, resolved);
  const imageUrl = imagePath ? buildAbsoluteUrl(req, imagePath, cfg) : '';
  const isImageShare = preview?.type === 'media' && String(preview?.mimeType || '').toLowerCase().startsWith('image/');
  return {
    title: isImageShare ? itemTitle : fileLabel,
    pageTitle: isImageShare ? `${itemTitle}｜公開閱覽` : fileLabel,
    description: '',
    url,
    imageUrl,
    isImageShare
  };
}

function renderPreviewHubPageV2(item, previews) {
  const safeTitle = escapeXml(item?.translatedTitle || item?.title || '線上閱覽');
  const cards = previews.map(file => {
    const href = escapeXml(file.url);
    const label = escapeXml(file?.name || path.basename(file?.key || 'document'));
    return `
      <a class="doc-card" href="${href}" target="_blank" rel="noopener">
        <strong>${label}</strong>
      </a>
    `;
  }).join('');

  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}｜線上閱覽</title>
  <style>
    :root{
      --bg:#111118;--bg2:#1a1a22;--card:#1d1d26;--panel:#15151d;
      --text:#e8e2d6;--muted:#8e8a98;--gold:#c9a84c;--gdim:#7a6230;
      --gglow:rgba(201,168,76,.12);--border:#28283a;
      --shadow:0 10px 30px rgba(0,0,0,.24), 0 0 0 1px rgba(201,168,76,.05);
      --shadow-hover:0 18px 34px rgba(0,0,0,.34), 0 0 0 1px rgba(201,168,76,.14);
      --bg-top:#07070f;--bg-glow:rgba(201,168,76,.07);
      --radius:7px;
    }
    html{color-scheme:dark}
    html[data-theme="light"],body[data-theme="light"]{
      color-scheme:light;
      --bg:#ffffff;--bg2:#f8f5ef;--card:#ffffff;--panel:#fdfbf8;
      --text:#3b342d;--muted:#9b9084;
      --gold:#a18d79;--gdim:#d8cec2;--gglow:rgba(161,141,121,.07);
      --border:#ece5db;
      --shadow:0 18px 34px rgba(87,72,56,.09), 0 0 0 1px rgba(120,98,75,.06);
      --shadow-hover:0 24px 40px rgba(87,72,56,.13), 0 0 0 1px rgba(120,98,75,.10);
      --bg-top:#fdfbf7;--bg-glow:rgba(161,141,121,.04);
    }
    *{box-sizing:border-box}
    body{
      margin:0;
      font-family:"Noto Sans TC",sans-serif;
      background:transparent;
      color:var(--text);
      min-height:100vh;
      transition:background .25s ease,color .25s ease;
    }
    .wrap{padding:18px}
    .shell{
      width:min(540px,100%);
      margin:0 auto;
      padding:1.25rem;
      background:var(--panel);
      border:1px solid var(--border);
      border-radius:var(--radius);
      box-shadow:var(--shadow);
    }
    h1{
      margin:0 0 10px;
      font-family:"Noto Serif TC",serif;
      font-size:1.22rem;
      font-weight:600;
      letter-spacing:.06em;
      color:var(--gold);
    }
    body[data-theme="light"] h1{color:#8d6a43}
    p{margin:0 0 16px;color:var(--muted);line-height:1.7;font-size:.82rem}
    .grid{display:grid;gap:10px}
    .doc-card{
      display:block;
      padding:14px 16px;
      border:1px solid var(--border);
      border-radius:var(--radius);
      background:linear-gradient(180deg,var(--card),var(--bg2));
      text-decoration:none;
      color:inherit;
      box-shadow:var(--shadow);
      transition:transform .24s ease,border-color .24s ease,box-shadow .24s ease;
    }
    .doc-card:hover{
      transform:translateY(-1px);
      border-color:var(--gold);
      box-shadow:var(--shadow-hover);
    }
    strong{
      display:block;
      font-family:"Noto Serif TC",serif;
      font-size:1rem;
      font-weight:600;
      line-height:1.45;
      color:var(--text);
      word-break:break-word;
    }
  </style>
  <script>
    (() => {
      const mode = localStorage.getItem('theme-mode') === 'dark' ? 'dark' : 'light';
      document.documentElement.dataset.theme = mode;
      document.addEventListener('DOMContentLoaded', () => {
        document.body.dataset.theme = mode;
      });
    })();
  </script>
</head>
<body>
  <main class="wrap">
    <section class="shell">
      <h1>${safeTitle}</h1>
      <p>請選擇欲開啟線上閱覽的附件。</p>
      <section class="grid">${cards}</section>
    </section>
  </main>
</body>
</html>`;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (const b of buf) crc = CRC32_TABLE[(crc ^ b) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function toDosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const dosTime = ((d.getHours() & 0x1F) << 11) | ((d.getMinutes() & 0x3F) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1F);
  const dosDate = (((year - 1980) & 0x7F) << 9) | (((d.getMonth() + 1) & 0x0F) << 5) | (d.getDate() & 0x1F);
  return { dosTime, dosDate };
}

function makeUniqueZipEntryNames(files) {
  const counts = new Map();
  return files.map((file, idx) => {
    const fallback = `file-${idx + 1}.bin`;
    const normalized = normalizeRelativePath(file.relativePath || file.originalname || fallback, fallback);
    const parsed = path.posix.parse(normalized);
    const base = sanitizeDownloadName(parsed.name, `file-${idx + 1}`);
    const ext = parsed.ext || '';
    const dir = parsed.dir ? `${parsed.dir}/` : '';
    const dedupeKey = `${dir}${base}${ext}`;
    const seen = counts.get(dedupeKey) || 0;
    counts.set(dedupeKey, seen + 1);
    const name = seen ? `${base} (${seen + 1})${ext}` : `${base}${ext}`;
    return `${dir}${name}`;
  });
}

function buildItemZipEntries(item, files = []) {
  const entryNames = makeUniqueZipEntryNames(files.map(file => ({
    relativePath: file.relativePath || file.name
  })));
  const directoryNames = [];
  const seenDirectories = new Set();
  const addDirectories = (relativePath, includeLeaf = false) => {
    const normalized = normalizeRelativePath(relativePath, '');
    if (!normalized) return;
    const parts = normalized.split('/').filter(Boolean);
    const end = includeLeaf ? parts.length : Math.max(0, parts.length - 1);
    for (let index = 1; index <= end; index += 1) {
      const directoryName = `${parts.slice(0, index).join('/')}/`;
      if (seenDirectories.has(directoryName)) continue;
      seenDirectories.add(directoryName);
      directoryNames.push(directoryName);
    }
  };

  getDownloadFolderPaths(item).forEach(relativePath => addDirectories(relativePath, true));
  entryNames.forEach(relativePath => addDirectories(relativePath, false));

  return [
    ...directoryNames.map(name => ({ name, isDirectory: true })),
    ...files.map((file, index) => ({ path: file.abs, name: entryNames[index] }))
  ];
}

function itemDownloadRequiresZip(item, files = []) {
  if (files.length !== 1 || getDownloadFolderPaths(item).length) return true;
  const relativePath = normalizeRelativePath(files[0]?.relativePath || files[0]?.name || '', 'download.bin');
  return relativePath.includes('/');
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  entries.forEach(entry => {
    const isDirectory = !!entry?.isDirectory;
    const zipName = String(entry.name || '').replace(/\\/g, '/');
    const finalName = isDirectory && !zipName.endsWith('/') ? `${zipName}/` : zipName;
    const nameBuf = Buffer.from(finalName, 'utf8');
    const data = isDirectory ? Buffer.alloc(0) : fs.readFileSync(entry.path);
    const stat = isDirectory
      ? { mtime: new Date() }
      : fs.statSync(entry.path);
    const { dosTime, dosDate } = toDosDateTime(stat.mtime);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(isDirectory ? 0x10 : 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  });

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, end]);
}

function persistDownloadFiles(itemId, files, preferredBaseName, collection = 'scenario', options = {}) {
  const orderEntries = Array.isArray(options.orderEntries) ? options.orderEntries : [];
  if (!files?.length && !orderEntries.length) return { downloadKey: null, downloadName: null, downloadFiles: [] };

  const dir = collUploadDir(collection, itemId);
  const legacyZipPath = path.join(dir, 'dl.zip');
  fs.mkdirSync(dir, { recursive: true });

  const sourceFiles = files.map((file, idx) => {
    const fallbackName = decodeUploadFilename(file.name || file.originalname || path.basename(file.key || `file-${idx + 1}.bin`));
    return {
      ...file,
      relativePath: normalizeRelativePath(file.relativePath || fallbackName, fallbackName || `file-${idx + 1}.bin`)
    };
  });
  const uniqueRelativePaths = makeUniqueZipEntryNames(sourceFiles.map(file => ({ relativePath: file.relativePath })));
  const normalizedFiles = sourceFiles.map((file, idx) => {
    const relativePath = uniqueRelativePaths[idx];
    const finalKey = buildStoredKey(collection, itemId, relativePath);
    const finalPath = resolveUploadTargetPath(dir, relativePath);
    let currentPath = file.path || (file.key ? path.join(UPLOADS, file.key) : finalPath);
    const previousKey = typeof file.key === 'string' ? file.key : '';
    if (file.path) {
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      if (path.resolve(currentPath) !== finalPath) {
        if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
        fs.renameSync(currentPath, finalPath);
      }
      currentPath = finalPath;
      if (previousKey && previousKey !== finalKey) {
        const prevThumb = getThumbAbsPath(previousKey);
        if (prevThumb && fs.existsSync(prevThumb)) fs.rmSync(prevThumb, { force: true });
        const prevLightboxPreview = getLightboxPreviewAbsPath(previousKey);
        if (prevLightboxPreview && fs.existsSync(prevLightboxPreview)) fs.rmSync(prevLightboxPreview, { force: true });
      }
    }
    return {
      key: file.path ? finalKey : (file.key || finalKey),
      path: currentPath,
      name: sanitizeDownloadName(decodeUploadFilename(path.posix.basename(relativePath)), `file-${idx + 1}`),
      size: Number(file.size) > 0 ? Number(file.size) : (fs.existsSync(currentPath) ? fs.statSync(currentPath).size : undefined),
      relativePath
    };
  });

  const normalizedMeta = [];
  const fileQueue = [...normalizedFiles];
  const seenFolders = new Set();
  const pushFolder = (relativePath = '') => {
    const normalizedPath = normalizeRelativePath(relativePath, '');
    if (!normalizedPath || seenFolders.has(normalizedPath)) return;
    seenFolders.add(normalizedPath);
    normalizedMeta.push({
      kind: 'folder',
      name: path.posix.basename(normalizedPath),
      relativePath: normalizedPath
    });
  };

  if (orderEntries.length) {
    orderEntries.forEach(entry => {
      if (entry?.type === 'folder') {
        pushFolder(entry.value || entry.relativePath || '');
        return;
      }
      const file = fileQueue.shift();
      if (!file) return;
      normalizedMeta.push({
        key: file.key,
        name: file.name,
        size: file.size,
        relativePath: file.relativePath
      });
    });
  }

  normalizedFiles.forEach(file => {
    if (normalizedMeta.some(entry => entry?.key === file.key)) return;
    normalizedMeta.push({
      key: file.key,
      name: file.name,
      size: file.size,
      relativePath: file.relativePath
    });
  });

  if (normalizedFiles.length === 1 && !normalizedMeta.some(entry => entry?.kind === 'folder')) {
    if (fs.existsSync(legacyZipPath)) fs.rmSync(legacyZipPath, { force: true });
    const file = normalizedFiles[0];
    return {
      downloadKey: file.key,
      downloadName: file.name,
      downloadFiles: normalizedMeta
    };
  }

  const zipBase = sanitizeDownloadName(String(preferredBaseName || 'download').replace(/\.zip$/i, ''), 'download');
  if (fs.existsSync(legacyZipPath)) fs.rmSync(legacyZipPath, { force: true });
  return {
    downloadKey: null,
    downloadName: normalizedMeta.length ? `${zipBase}.zip` : null,
    downloadFiles: normalizedMeta
  };
}

// ── Multer（依 itemId 分資料夾）────────────────────
const storage = multer.diskStorage({
  destination(req, file, cb) {
    const id  = getUploadItemId(req);
    const dir = collUploadDir(getUploadCollection(req), id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const ext = (path.extname(file.originalname) || '.bin').toLowerCase();
    if (file.fieldname === 'cover')    return cb(null, 'cover' + ext);
    if (file.fieldname === 'file' || file.fieldname === 'files') {
      req._fc = req._fc ?? 0;
      return cb(null, `dl-src-${Date.now()}-${req._fc++}${ext}`);
    }
    if (file.fieldname === 'previews') {
      req._pc = req._pc ?? 0;
      return cb(null, `prev-${Date.now()}-${req._pc++}${ext}`);
    }
    cb(null, Date.now() + ext);
  }
});

const ATTACHMENT_SIZE_LIMIT = 2 * 1024 * 1024 * 1024;
const upload = multer({
  storage,
  limits: { fileSize: ATTACHMENT_SIZE_LIMIT }
});
function removeStoredFile(key) {
  if (!key) return;
  const abs = path.join(UPLOADS, key);
  if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
  const thumbAbs = getThumbAbsPath(key);
  if (thumbAbs && fs.existsSync(thumbAbs)) fs.rmSync(thumbAbs, { force: true });
  const lightboxPreviewAbs = getLightboxPreviewAbsPath(key);
  if (lightboxPreviewAbs && fs.existsSync(lightboxPreviewAbs)) fs.rmSync(lightboxPreviewAbs, { force: true });
}

// ── 中介層 ────────────────────────────────────────
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(ROOT, 'public')));
app.use('/vendor/opencc-js', express.static(path.join(ROOT, 'node_modules', 'opencc-js', 'dist', 'umd')));
app.use('/uploads',
  (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const relativePath = decodeURIComponent(req.path);
    const segments = relativePath.toLowerCase().split('/');
    const editorPath = path.resolve(UPLOADS, '.' + relativePath);
    if (!canReadStoredAsset(req, relativePath) || (OCKIT_EDITOR_FILE.test(segments.at(-1)) &&
        isSubPath(editorPath, UPLOADS) && fs.existsSync(editorPath) &&
        isOckitEditor({ type: 'html-file', filename: 'editor.html', text: readTextFile(editorPath).text })) ||
        path.basename(relativePath).toLowerCase().startsWith('dl.')) {
      return res.status(403).json({ error: 'Direct upload access is not allowed here.' });
    }
    if (/\.(?:svg|html?)$/i.test(relativePath)) res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  },
  express.static(UPLOADS, { cacheControl: false })
);
app.get('/thumbs/*', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const sourceKey = resolveThumbSourceFromRequestPath(req.params[0] || '');
  if (!sourceKey || path.basename(sourceKey).toLowerCase().startsWith('dl.') || !canReadStoredAsset(req, sourceKey)) {
    return res.status(404).end();
  }
  const thumbAbs = await ensureThumbForKey(sourceKey);
  if (!thumbAbs || !fs.existsSync(thumbAbs)) {
    return res.status(404).end();
  }
  res.type('image/webp');
  return res.sendFile(thumbAbs);
});

app.get('/lightbox-previews/*', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const sourceKey = resolveLightboxPreviewSourceFromRequestPath(req.params[0] || '');
  if (!sourceKey || path.basename(sourceKey).toLowerCase().startsWith('dl.') || !canReadStoredAsset(req, sourceKey)) {
    return res.status(404).end();
  }
  lightboxPreviewLastInteractiveAt = Date.now();
  const previewAbs = await ensureLightboxPreviewForKey(sourceKey, { collection: getC(req) });
  if (!previewAbs || !fs.existsSync(previewAbs)) {
    return res.status(404).end();
  }
  res.type('image/webp');
  return res.sendFile(previewAbs);
});

// ══════════════════════════════════════════════════
//  PUBLIC API
// ══════════════════════════════════════════════════

// 取得目錄（公開）
app.get('/api/catalog', syncCatalogPreviewLogin, (req, res) => {
  const collection = getC(req);
  const role = getViewerRole(req);
  const cfg = readCfg();
  if (!canAccessCollectionByRole(collection, role, cfg)) return res.status(403).json({ error: '你沒有權限查看這個資料庫' });
  const shouldSyncFiles = req.query?.all === '1' && role !== 'public';
  const cat = readCat(collection, { syncFiles: shouldSyncFiles });
  const visibleCatalog = filterCatalogForViewer(cat, role);
  if (req.query?.all === '1' && role !== 'public') return res.json(visibleCatalog);
  res.json(paginateCatalogForRequest(visibleCatalog, req.query || {}));
});

// 精簡目錄索引：一次載入後由瀏覽器在本機完成搜尋、篩選與分頁。
app.get('/api/catalog-index', syncCatalogPreviewLogin, (req, res) => {
  const collection = getC(req);
  const role = getViewerRole(req);
  const cfg = readCfg({ validatePreviewShares: false });
  if (!canAccessCollectionByRole(collection, role, cfg)) return res.status(403).json({ error: '你沒有權限查看這個資料庫' });
  const cat = readCat(collection, { syncFiles: false });
  return res.json({
    ...compactCatalogForIndex(filterCatalogForViewer(cat, role), collection),
    roleLabels: role === 'public' ? {} : getVisibleRoleLabels(cfg, collection)
  });
});

// 匿名索引使用可快取路徑；登入後資料不會進入共享快取。
app.get('/api/catalog-index.js', (req, res) => {
  const collection = getC(req);
  const cfg = readCfg({ validatePreviewShares: false });
  if (!canAccessCollectionByRole(collection, 'public', cfg)) {
    return res.status(403).json({ error: '你沒有權限查看這個資料庫' });
  }
  const cat = readCat(collection, { syncFiles: false });
  res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
  res.setHeader('CDN-Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
  res.setHeader('Vary', 'Accept-Encoding');
  return res.json(compactCatalogForIndex(filterCatalogForViewer(cat, 'public'), collection));
});

// 匿名公開分頁：使用 .js 路徑讓 CDN 視為可快取靜態資源，但內容仍是 JSON。
// 登入後的資料與完整管理清單一律維持走 /api/catalog，不進入共享快取。
app.get('/api/catalog-page.js', (req, res) => {
  const collection = getC(req);
  const cfg = readCfg();
  if (!canAccessCollectionByRole(collection, 'public', cfg)) {
    return res.status(403).json({ error: '你沒有權限查看這個資料庫' });
  }
  const cat = readCat(collection, { syncFiles: false });
  const visibleCatalog = filterCatalogForViewer(cat, 'public');
  res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
  res.setHeader('CDN-Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
  res.setHeader('Vary', 'Accept-Encoding');
  return res.json(paginateCatalogForRequest(visibleCatalog, req.query || {}));
});

app.get('/api/ping', (req, res) => {
  res.json({ ok: true });
});

app.get('/api/cfg-public', (req, res) => {
  try {
    const cfg = readCfg({ validatePreviewShares: false });
    res.json({
      googleClientId: cfg.googleClientId || null,
      uploadOrigin: cfg.uploadOrigin || null
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/host-usage', auth, (req, res) => {
  try {
    const snapshot = getHostUsageSnapshot();
    res.json(snapshot);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/cfg-upload-origin', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') return res.status(403).json({ error: '只有站主可以設定上傳網域' });
    const rawUploadOrigin = String(req.body?.uploadOrigin || '').trim();
    let uploadOrigin = '';
    if (rawUploadOrigin) {
      try {
        const url = new URL(rawUploadOrigin);
        if (!/^https?:$/.test(url.protocol)) throw new Error('invalid-protocol');
        uploadOrigin = url.origin;
      } catch {
        return res.status(400).json({ error: '上傳網域格式錯誤，請填入完整網址，例如 https://upload.example.com' });
      }
    }
    saveCfg({ uploadOrigin });
    res.json({ ok: true, uploadOrigin: uploadOrigin || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/auth/google', async (req, res) => {
  try {
    const cfg = readCfg();
    const clientId = cfg.googleClientId;
    if (!clientId) return res.status(503).json({ error: '尚未設定 Google Client ID，請站主至後台設定頁填入' });

    const client = new OAuth2Client(clientId);
    const ticket = await client.verifyIdToken({ idToken: req.body.credential, audience: clientId });
    const payload = ticket.getPayload();
    const googleEmail = normalizeGoogleEmail(payload?.email || '');
    if (!googleEmail) return res.status(401).json({ error: '無法取得 Google 帳號信箱' });

    const allUsers = normalizeAuthUsers(cfg.users, cfg.pwdHash);
    const user = allUsers.find(u => normalizeGoogleEmail(u.googleEmail) === googleEmail);
    if (user && !user.googleOnly) {
      cfg.users = allUsers.map(entry => entry.id === user.id ? { ...entry, googleOnly: true } : entry);
      saveCfg(cfg);
      user.googleOnly = true;
    }
    if (!user) return res.status(401).json({ error: `此 Google 帳號（${googleEmail}）尚未綁定任何使用者，請站主至後台帳號管理填入對應信箱` });

    const token = makeToken(user);
    setPreviewLoginCookie(req, res, token, Date.now());
    res.json({
      token,
      expiresInMs: TOKEN_TTL_MS,
      user: { id: user.id, username: user.username, role: user.role }
    });
  } catch (e) { res.status(401).json({ error: 'Google 登入失敗: ' + e.message }); }
});

app.post('/api/login', (req, res) => {
  const cfg = readCfg();
  const targetUser = getAuthUserByUsername(cfg, req.body.username || '');
  if (targetUser?.googleOnly) return res.status(403).json({ error: '此帳號已停用帳號密碼登入，請改用 Google 登入' });
  const user = getAuthUserByCredentials(cfg, req.body.username || '', req.body.password || '');
  if (!user) return res.status(401).json({ error: '用戶名或密碼錯誤' });
  const token = makeToken(user);
  setPreviewLoginCookie(req, res, token, Date.now());
  res.json({
    token,
    expiresInMs: TOKEN_TTL_MS,
    user: { id: user.id, username: user.username, role: user.role }
  });
});

// 登出
app.post('/api/logout', (req, res) => {
  res.clearCookie(PREVIEW_LOGIN_COOKIE, previewLoginCookieOptions(req));
  res.json({ ok: true });
});

app.get('/api/manage-page-lock', auth, (req, res) => {
  const collection = getC(req);
  const lock = getActiveManagePageLock(collection);
  if (!lock) return res.json({ ok: true, locked: false });
  res.json({
    ok: true,
    locked: true,
    lock: {
      username: lock.username,
      role: lock.role,
      collection: lock.collection,
      expiresAt: lock.expiresAt
    }
  });
});

app.post('/api/manage-page-lock/acquire', auth, (req, res) => {
  const collection = getC(req);
  const sessionId = String(req.body?.sessionId || '').trim();
  if (!sessionId) return res.status(400).json({ error: '缺少編輯識別' });
  const current = getActiveManagePageLock(collection);
  if (current && current.sessionId !== sessionId) {
    return res.status(409).json({
      error: `目前「${current.username}」正在編輯資料清單，請稍後再試`,
      locked: true,
      lock: {
        username: current.username,
        role: current.role,
        collection: current.collection,
        expiresAt: current.expiresAt
      }
    });
  }
  const lock = setManagePageLock(collection, {
    sessionId,
    userId: req.authUser.id,
    username: req.authUser.username,
    role: req.authUser.role
  });
  res.json({
    ok: true,
    locked: true,
    lock: {
      username: lock.username,
      role: lock.role,
      collection: lock.collection,
      expiresAt: lock.expiresAt
    }
  });
});

app.post('/api/manage-page-lock/heartbeat', auth, (req, res) => {
  const collection = getC(req);
  const sessionId = String(req.body?.sessionId || '').trim();
  if (!sessionId) return res.status(400).json({ error: '缺少編輯識別' });
  const current = getActiveManagePageLock(collection);
  if (!current) return res.status(409).json({ error: '編輯鎖已失效', locked: false });
  if (current.sessionId !== sessionId) {
    return res.status(409).json({
      error: `目前「${current.username}」正在編輯資料清單，請稍後再試`,
      locked: true,
      lock: {
        username: current.username,
        role: current.role,
        collection: current.collection,
        expiresAt: current.expiresAt
      }
    });
  }
  const lock = setManagePageLock(collection, {
    sessionId,
    userId: req.authUser.id,
    username: req.authUser.username,
    role: req.authUser.role
  });
  res.json({
    ok: true,
    locked: true,
    lock: {
      username: lock.username,
      role: lock.role,
      collection: lock.collection,
      expiresAt: lock.expiresAt
    }
  });
});

app.post('/api/manage-page-lock/release', auth, (req, res) => {
  const collection = getC(req);
  const sessionId = String(req.body?.sessionId || '').trim();
  if (!sessionId) return res.status(400).json({ error: '缺少編輯識別' });
  clearManagePageLock(collection, sessionId);
  res.json({ ok: true, locked: false });
});

// 精簡索引未包含預覽及附件清單；開啟燈箱或編輯視窗時只補取該項目的完整資料。
app.get('/api/items/:id/catalog-detail', (req, res) => {
  try {
    const collection = getC(req);
    const role = getViewerRole(req);
    const cfg = readCfg();
    if (!canAccessCollectionByRole(collection, role, cfg)) return res.status(403).json({ error: '你沒有權限查看這個資料庫' });
    const cat = readCat(collection, { syncFiles: false });
    const storedItem = (cat.items || []).find(entry => entry.id === req.params.id);
    if (!storedItem) return res.status(404).json({ error: '項目不存在' });
    if (!canAccessItemByRole(storedItem, role)) return res.status(403).json({ error: '你沒有權限查看這個項目' });
    const item = role === 'public'
      ? storedItem
      : syncStoredItemFiles(storedItem, collection, getCollectionConfig(collection, cfg).mode);
    const visibleItem = role === 'public'
      ? sanitizeCatalogForPublic({ items:[item] }).items[0]
      : item;
    return res.json({ item: { ...visibleItem, catalogIndexEntry:false } });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.get('/api/items/:id/download', auth, (req, res) => {
  const collection = getC(req);
  const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
  if (collectionDenied) return res.status(403).json(collectionDenied);
  if (!hasRolePermission(req.authUser, 'downloadFiles', collection)) return res.status(403).json({ error: '你沒有下載檔案的權限。' });
  const cat = readCat(collection);
  const collCfg = getCollectionConfig(collection);
  const item = (cat.items || []).find(i => i.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到項目。' });
  if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
  const folderPaths = getDownloadFolderPaths(item);
  if (collCfg.mode === 'image' && getImageBundleFiles(item).length) return res.json({ url: withCollection(`/api/download/${item.id}`, collection) });
  if (item.downloadUrl) return res.json({ url: item.downloadUrl });
  if (getDownloadableFilesForItem(item, collCfg.mode).length || folderPaths.length) return res.json({ url: withCollection(`/api/download/${item.id}`, collection) });
  if (item.downloadKey) return res.json({ url: withCollection(`/api/download/${item.id}`, collection) });
  return res.json({ url: '' });
});

function isDownloadGridMedia(key) {
  const ext = getExt(key);
  return Boolean(PREVIEWABLE_MEDIA_MIME[ext]) || ['.avif', '.bmp', '.ico'].includes(ext);
}

function buildDownloadListData(item, collection, mode = 'scenario') {
  const files = getDownloadableFilesForItem(item, mode).map(file => {
    const downloadPath = `/api/download/${encodeURIComponent(item.id)}/files/${file.index}`;
    const projectMedia = file.key?.toLowerCase().split('/').includes('ockit-site') && isDownloadGridMedia(file.key);
    const mediaPath = downloadPath + '?media=1';
    return {
      index: file.index,
      name: getExt(file.key) === '.txt' ? getTxtDisplayName(item, file) : path.posix.basename(String(file.relativePath || file.name || path.basename(file.key || 'download')).replace(/\\/g, '/')),
      relativePath: file.relativePath || file.name,
      url: withCollection(downloadPath, collection),
      key: file.key || '',
      mediaUrl: projectMedia ? withCollection(mediaPath, collection) : file.key ? withCollection(`/uploads/${file.key}`, collection) : '',
      thumbUrl: isThumbEligibleImageKey(file.key)
        ? (projectMedia ? withCollection(mediaPath + '&thumb=1', collection) : getThumbUrl(file.key)) : ''
    };
  });
  const folderPaths = getDownloadFolderPaths(item);
  if (files.length || folderPaths.length) {
    return {
      files,
      allUrl: withCollection(`/api/download/${item.id}`, collection),
      allName: item.downloadName || `${sanitizeDownloadName(String(item.title || item.subtitle || 'download')).replace(/\.zip$/i, '')}.zip`
    };
  }
  if (item.downloadUrl) {
    const name = sanitizeDownloadName(item.downloadName || item.title || item.subtitle || 'download');
    return {
      files: [{ index: 0, name, url: item.downloadUrl, external: true }],
      allUrl: item.downloadUrl,
      allName: name,
      externalAll: true
    };
  }
  return { files: [], allUrl: '', allName: '' };
}

function buildPreviewListData(item, collection, cfg) {
  const files = getPreviewableFiles(item, collection, cfg)
    .map((file, index) => ({ ...file, index }))
    .filter(file => fs.existsSync(file.abs));
  if (!files.length) return { supported: false, url: '', count: 0, files: [], itemId: item.id };
  const previews = files.map(file => {
    const { index } = file;
    const isMedia = !!PREVIEWABLE_MEDIA_MIME[file.ext];
    const streamUrl = isMedia && file.relativePath?.startsWith(OCKIT_FOLDER + '/')
      ? getPreviewStreamUrl(item.id, index, collection)
      : '';
    const relativePath = file.relativePath || file.name || path.basename(file.key || 'document');
    const openPath = `/preview-open/${encodeURIComponent(item.id)}/${index}`;
    return {
      index,
      name: file.ext === '.txt' ? file.name : path.posix.basename(String(relativePath).replace(/\\/g, '/')),
      relativePath,
      url: withCollection(openPath, collection),
      mediaUrl: streamUrl || (isMedia
        ? withCollection(`/uploads/${file.key}`, collection)
        : withCollection(`/api/preview/${item.id}/${index}`, collection)),
      thumbUrl: isMedia && isThumbEligibleImageKey(file.key)
        ? (streamUrl ? streamUrl + '&thumb=1' : getThumbUrl(file.key))
        : ''
    };
  });
  return {
    supported: true,
    url: previews.length === 1 ? previews[0].url : withCollection(`/preview-hub/${item.id}`, collection),
    count: previews.length,
    itemId: item.id,
    title: item.translatedTitle || item.title || '線上閱覽',
    files: previews
  };
}

app.get('/api/lightbox-lists', auth, syncPreviewLoginCookie, (req, res) => {
  try {
    const collection = getC(req);
    const cfg = readCfg();
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, cfg);
    if (collectionDenied) return res.status(403).json(collectionDenied);
    const ids = [...new Set(String(req.query.ids || '').split(',').map(value => value.trim()).filter(Boolean))].slice(0, 50);
    if (!ids.length) return res.json({ items: [] });
    const cat = readCat(collection, { syncFiles: false });
    const mode = getCollectionConfig(collection, cfg).mode;
    const itemById = new Map((cat.items || []).map(item => [
      String(item.id),
      ids.includes(String(item.id)) ? syncStoredItemFiles(item, collection, mode) : item
    ]));
    const canDownload = hasRolePermission(req.authUser, 'downloadFiles', collection);
    const canPreview = hasRolePermission(req.authUser, 'onlinePreview', collection);
    const items = ids.flatMap(id => {
      const item = itemById.get(id);
      if (!item || !canAccessItemByRole(item, req.authUser?.role)) return [];
      return [{
        id,
        downloadData: canDownload ? buildDownloadListData(item, collection, mode) : { files: [], allUrl: '', allName: '' },
        previewData: canPreview ? buildPreviewListData(item, collection, cfg) : { supported: false, url: '', count: 0, files: [], itemId: id }
      }];
    });
    return res.json({ items });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.get('/api/items/:id/download-files', auth, syncPreviewLoginCookie, (req, res) => {
  const collection = getC(req);
  const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
  if (collectionDenied) return res.status(403).json(collectionDenied);
  if (!hasRolePermission(req.authUser, 'downloadFiles', collection)) return res.status(403).json({ error: '你沒有下載檔案的權限。' });
  const cat = readCat(collection, { syncFiles: false });
  const collCfg = getCollectionConfig(collection);
  const storedItem = (cat.items || []).find(i => i.id === req.params.id);
  if (!storedItem) return res.status(404).json({ error: '找不到項目。' });
  if (!canAccessItemByRole(storedItem, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
  const item = syncStoredItemFiles(storedItem, collection, collCfg.mode);
  return res.json(buildDownloadListData(item, collection, collCfg.mode));
});

app.get('/api/items/:id/preview', auth, syncPreviewLoginCookie, (req, res) => {
  try {
    const collection = getC(req);
    const cfg = readCfg();
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, cfg);
    if (collectionDenied) return res.status(403).json(collectionDenied);
    if (!hasRolePermission(req.authUser, 'onlinePreview', collection)) return res.status(403).json({ error: '你沒有權限使用線上閱覽。' });
    const cat = readCat(collection, { syncFiles: false });
    const storedItem = (cat.items || []).find(i => i.id === req.params.id);
    if (!storedItem) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(storedItem, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const item = syncStoredItemFiles(storedItem, collection, getCollectionConfig(collection).mode);
    return res.json(buildPreviewListData(item, collection, cfg));
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.post('/api/items/:id/preview-share', auth, (req, res) => {
  try {
    const cfg = readCfg();
    const collection = getC(req);
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, cfg);
    if (collectionDenied) return res.status(403).json(collectionDenied);
    if (!hasRolePermission(req.authUser, 'onlinePreview', collection)) return res.status(403).json({ error: '你沒有權限使用線上閱覽。' });
    if (!hasRolePermission(req.authUser, 'createPreviewShare', collection)) return res.status(403).json({ error: '你沒有建立預覽分享的權限。' });
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const files = getPreviewableFiles(item, collection).filter(file => fs.existsSync(file.abs));
    const previewIndex = Number(req.body?.index);
    const file = files[previewIndex];
    if (!file) return res.status(404).json({ error: '找不到可預覽的檔案。' });
    if (OCKIT_EDITOR_FILE.test(file.name) && isOckitEditor(resolvePreview(item, previewIndex, collection))) {
      return res.status(403).json({ error: '編輯器請透過項目的線上閱覽開啟。' });
    }
    const isSite = isOckitIndex({ item, preview: { file } });
    const token = enablePreviewShare(cfg, {
      collection,
      itemId: item.id,
      fileKey: isSite ? '' : String(file.key || '').trim(),
      relativePath: isSite ? OCKIT_SHARE_PATH : String(file.relativePath || file.name || '').replace(/\\/g, '/').trim()
    });
    saveCfg(cfg);
    const { sharePath, shareUrl } = buildPreviewShareUrl(req, token, cfg);
    return res.json({
      ok: true,
      sharePath,
      shareUrl
    });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
});

app.post('/api/preview-share/:token/auth', (req, res) => {
  try {
    const cfg = readCfg();
    if (!ensureTrustedPublicShareRequest(req, res, cfg, 'json')) return;
    const share = getPreviewShareEntry(cfg, req.params.token);
    if (!share) return res.status(404).json({ error: '找不到分享的線上閱覽檔案' });
    if (share.enabled === false) return res.status(403).json({ error: '此公開連結目前已取消公開' });
    if (!share.passwordHash) return res.json({ ok: true, accessToken: '' });
    const password = String(req.body?.password || '');
    if (!password || !safeEq(sha256(password), share.passwordHash)) {
      return res.status(401).json({ error: '密碼錯誤', requiresPassword: true });
    }
    return res.json({
      ok: true,
      accessToken: makePreviewShareAccessToken(cfg, share)
    });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
});

app.get('/api/download/:id', auth, (req, res) => {
  const collection = getC(req);
  const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
  if (collectionDenied) return res.status(403).json(collectionDenied);
    if (!hasRolePermission(req.authUser, 'downloadFiles', collection)) return res.status(403).json({ error: '你沒有下載檔案的權限。' });
  const cat = readCat(collection);
  const collCfg = getCollectionConfig(collection);
  const item = (cat.items || []).find(i => i.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到項目。' });
  if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
  if (collCfg.mode === 'image') {
    const files = getImageBundleFiles(item);
    const folderPaths = getDownloadFolderPaths(item);
    if (!files.length && !folderPaths.length) return res.status(404).json({ error: '找不到可下載的檔案。' });
    if (!itemDownloadRequiresZip(item, files)) {
      setDownloadHeaders(res, files[0].name);
      return res.sendFile(files[0].abs);
    }
    const zipBase = sanitizeDownloadName(String(item.title || item.subtitle || 'media').replace(/\.zip$/i, ''), 'media');
    const zipBuffer = buildZipBuffer(buildItemZipEntries(item, files));
    setDownloadHeaders(res, `${zipBase}.zip`);
    return res.end(zipBuffer);
  }
  const files = getDownloadableFilesForItem(item, collCfg.mode);
  const folderPaths = getDownloadFolderPaths(item);
  if (files.length || folderPaths.length) {
    if (!itemDownloadRequiresZip(item, files)) {
      setDownloadHeaders(res, files[0].name);
      return res.sendFile(files[0].abs);
    }
    const zipBase = sanitizeDownloadName(String(item.downloadName || item.title || item.subtitle || 'download').replace(/\.zip$/i, ''), 'download');
    const zipBuffer = buildZipBuffer(buildItemZipEntries(item, files));
    setDownloadHeaders(res, `${zipBase}.zip`);
    return res.end(zipBuffer);
  }
  if (item.downloadKey) {
    const abs = path.join(UPLOADS, item.downloadKey);
    if (!fs.existsSync(abs)) return res.status(404).json({ error: '找不到檔案。' });
    setDownloadHeaders(res, item.downloadName || path.basename(abs));
    return res.sendFile(abs);
  }
  return res.status(404).json({ error: '找不到檔案。' });
});

app.get('/api/download/:id/files/:index', (req, res, next) => {
  if (req.query.media !== '1') return auth(req, res, next);
  res.setHeader('Cache-Control', 'private, no-store');
  req.authUser = getPreviewLoginUser(req);
  if (!req.authUser) return res.sendStatus(401);
  next();
}, (req, res, next) => {
  const collection = getC(req);
  const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
  if (collectionDenied) return res.status(403).json(collectionDenied);
  if (!hasRolePermission(req.authUser, 'downloadFiles', collection)) return res.status(403).json({ error: '你沒有下載檔案的權限。' });
  const inlineMedia = req.query.media === '1';
  const cat = readCat(collection, { syncFiles: !inlineMedia });
  const collCfg = getCollectionConfig(collection);
  const item = (cat.items || []).find(i => i.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到項目。' });
  if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
  const index = Number(req.params.index);
  if (!Number.isSafeInteger(index) || index < 0) return res.sendStatus(404);
  const file = inlineMedia && collCfg.mode !== 'image'
    ? normalizeDownloadFiles(item)[index]
    : getDownloadableFilesForItem(item, collCfg.mode).find(entry => entry.index === index);
  if (!file) return res.status(404).json({ error: '找不到檔案。' });
  if (inlineMedia) {
    if (!isDownloadGridMedia(file.key)) return res.sendStatus(415);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    return sendOckitThumbnail(req, res, file.key).then(sent => {
      if (!sent) res.sendFile(file.key, { root: UPLOADS, cacheControl: false });
    }).catch(next);
  }
  setDownloadHeaders(res, file.name || path.basename(file.abs));
  return res.sendFile(file.abs);
});

app.get('/preview-hub/:id', (req, res) => {
  try {
    req.authUser = getPreviewLoginUser(req);
    if (!req.authUser) return res.sendStatus(401);
    const collection = getC(req);
    const cfg = readCfg();
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, cfg);
    if (collectionDenied) return res.status(403).send(collectionDenied.error);
    if (!hasRolePermission(req.authUser, 'onlinePreview', collection)) return res.status(403).send('你沒有權限使用線上閱覽。');
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).send('Item not found');
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).send('Forbidden');
    const { files } = buildPreviewListData(item, collection, cfg);
    if (!files.length) return res.status(404).send('No previewable files');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(renderPreviewHubPageV2(item, files));
  } catch (e) {
    return res.status(500).send(e.message);
  }
});

function renderPreviewOpenShell(itemId, previewIndex, collection = 'scenario') {
  const safeId = escapeXml(itemId);
  const safeIndex = escapeXml(String(previewIndex));
  const safeCollection = escapeXml(sanitizeCollectionKey(collection));
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>線上閱覽</title>
  <style>
    :root{--bg:#111118;--panel:#15151d;--text:#e8e2d6;--muted:#8e8a98;--border:#28283a;--gold:#c9a84c}
    html{color-scheme:dark}
    html[data-theme="light"],body[data-theme="light"]{
      color-scheme:light;
      --bg:#e6e6e6;--panel:#ffffff;--text:#3b342d;--muted:#9b9084;--border:#ece5db;--gold:#a18d79;
    }
    html[data-theme="light"] .pw-form button,body[data-theme="light"] .pw-form button{color:#5E4F36}
    html[data-theme="light"] .pw-form button:hover,body[data-theme="light"] .pw-form button:hover{color:#140f00}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;background:var(--bg);color:var(--text);font-family:"Noto Sans TC","Microsoft JhengHei",sans-serif}
    .state{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center}
    .card{background:var(--panel);border:1px solid var(--border);padding:24px 28px;max-width:520px;width:100%}
    h1{margin:0 0 10px;font-family:"Noto Serif TC",serif;font-size:1.25rem}
    p{margin:0;color:var(--muted);line-height:1.7}
    .pw-form{display:none;gap:10px;margin-top:18px}
    .pw-form.on{display:grid}
    .pw-form input{width:100%;padding:12px 14px;border-radius:12px;border:1px solid var(--border);background:rgba(255,255,255,.03);color:var(--text);font:inherit;outline:none}
    .pw-form input:focus{border-color:#c9a84c}
    .pw-form button{padding:12px 14px;border:none;border-radius:12px;background:#c9a84c;color:#17120a;font:inherit;cursor:pointer}
    .pw-hint{display:none;margin-top:10px;font-size:.92rem}
    .pw-hint.on{display:block}
    iframe,embed{display:block;border:none;width:100%;height:100vh}
    .media-wrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
    .media-wrap img,.media-wrap video{display:block;max-width:min(100%,1200px);max-height:calc(100vh - 40px);border:none}
    .media-wrap audio{width:min(720px,100%)}
  </style>
</head>
<body>
  <div class="state" id="state" style="display:none">
    <div class="card">
      <h1>線上閱覽</h1>
      <p id="msg" role="status"></p>
    </div>
  </div>
  <script src="/ockit-host.js?v=6"></script>
  <script>
    (() => {
      const mode = localStorage.getItem('theme-mode') === 'dark' ? 'dark' : 'light';
      document.documentElement.dataset.theme = mode;
      document.body.dataset.theme = mode;
    })();
    const itemId = ${JSON.stringify(itemId)};
    const previewIndex = ${JSON.stringify(String(previewIndex))};
    const collection = ${JSON.stringify(sanitizeCollectionKey(collection))};
    const token = localStorage.getItem('adm-token') || '';
    const msg = document.getElementById('msg');
    const state = document.getElementById('state');

    function showError(message) {
      msg.textContent = message;
      state.style.display = '';
    }

    async function openPreview() {
      if (!token) {
        showError('請先登入後再開啟線上閱覽。');
        return;
      }
      function applyMediaViewerTheme() {
        document.documentElement.dataset.theme = 'dark';
        document.body.dataset.theme = 'dark';
        document.documentElement.style.background = '#111118';
        document.body.style.background = '#111118';
      }
      function mountStreamPreview(type, streamUrl) {
        const mimeType = String(type || '').toLowerCase();
        if (mimeType.includes('application/pdf')) {
          const embed = document.createElement('embed');
          embed.src = streamUrl;
          embed.type = 'application/pdf';
          document.body.innerHTML = '';
          document.body.appendChild(embed);
          return true;
        }
        if (!mimeType.startsWith('audio/') && !mimeType.startsWith('video/') && !mimeType.startsWith('image/')) return false;
        const wrap = document.createElement('div');
        wrap.className = 'media-wrap';
        applyMediaViewerTheme();
        let media;
        if (mimeType.startsWith('audio/')) {
          media = document.createElement('audio');
          media.controls = true;
          media.autoplay = true;
          media.preload = 'metadata';
        } else if (mimeType.startsWith('video/')) {
          media = document.createElement('video');
          media.controls = true;
          media.autoplay = true;
          media.playsInline = true;
          media.preload = 'metadata';
        } else {
          media = document.createElement('img');
          media.alt = '';
        }
        media.src = streamUrl;
        document.body.innerHTML = '';
        wrap.appendChild(media);
        document.body.appendChild(wrap);
        return true;
      }
      const params = new URLSearchParams(window.location.search);
      params.delete('ticket');
      if (collection !== 'scenario') params.set('c', collection); else params.delete('c');
      const queryString = params.toString();
      const apiPath = '/api/preview/' + encodeURIComponent(itemId) + '/' + encodeURIComponent(previewIndex);
      const url = apiPath + (queryString ? ('?' + queryString) : '');
      const ticketUrl = apiPath + '/stream-ticket' + (queryString ? ('?' + queryString) : '');
      try {
        const ticketResp = await fetch(ticketUrl, {
          headers: { Authorization: 'Bearer ' + token }
        });
        if (ticketResp.ok) {
          const ticketData = await ticketResp.json().catch(() => ({}));
          if (ticketData.streamable && ticketData.streamUrl && mountStreamPreview(ticketData.mimeType, ticketData.streamUrl)) return;
        }
      } catch {}
      const editorPreviewUrl = new URL(url, location.origin);
      editorPreviewUrl.searchParams.set('ockitOrigin', location.origin);
      const resp = await fetch(editorPreviewUrl, {
        headers: { Authorization: 'Bearer ' + token }
      });
      if (!resp.ok) {
        let text = '無法載入檔案';
        try {
          const data = await resp.json();
          text = data.error || text;
        } catch {}
        showError(text);
        return;
      }
      const type = (resp.headers.get('content-type') || '').toLowerCase();
      if (type.startsWith('audio/')) {
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const wrap = document.createElement('div');
        wrap.className = 'media-wrap';
        applyMediaViewerTheme();
        const audio = document.createElement('audio');
        audio.src = url;
        audio.controls = true;
        audio.autoplay = true;
        document.body.innerHTML = '';
        wrap.appendChild(audio);
        document.body.appendChild(wrap);
        return;
      }
      if (type.startsWith('video/')) {
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const wrap = document.createElement('div');
        wrap.className = 'media-wrap';
        applyMediaViewerTheme();
        const video = document.createElement('video');
        video.src = url;
        video.controls = true;
        video.autoplay = true;
        video.playsInline = true;
        document.body.innerHTML = '';
        wrap.appendChild(video);
        document.body.appendChild(wrap);
        return;
      }
      if (type.startsWith('image/')) {
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const wrap = document.createElement('div');
        wrap.className = 'media-wrap';
        applyMediaViewerTheme();
        const img = document.createElement('img');
        img.src = url;
        img.alt = '';
        document.body.innerHTML = '';
        wrap.appendChild(img);
        document.body.appendChild(wrap);
        return;
      }
      if (type.includes('application/pdf')) {
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const embed = document.createElement('embed');
        embed.src = url;
        embed.type = 'application/pdf';
        document.body.innerHTML = '';
        document.body.appendChild(embed);
        return;
      }
      const html = await resp.text();
      if (resp.headers.get('x-ockit-published-file') === '1') {
        showError('請在編輯器內預覽，或對此檔案使用公開閱覽。');
        return;
      }
      if (resp.headers.get('x-ockit-editor') === '1') {
        const editorUrl = '/api/items/' + encodeURIComponent(itemId) + '/ockit-site';
        window.mountOckitEditor(html, editorUrl + (queryString ? '?' + queryString : ''), token,
          resp.headers.get('x-ockit-host-url'));
        return;
      }
      document.open();
      document.write(html);
      document.close();
    }

    openPreview().catch(() => {
      showError('載入預覽失敗，請稍後再試。');
    });
  </script>
</body>
</html>`;
}

// 密碼解鎖後的通行碼只留在這個瀏覽器分頁：頁面一開啟就從網址移除，
// 複製網址給別人仍需輸入密碼；重新整理或返回時再自動帶回。
const SHARE_UNLOCKED_SCRIPT = `<script>(() => {
  const url = new URL(location.href), access = url.searchParams.get('access');
  if (!access) return;
  try { sessionStorage.setItem('preview-access:' + location.pathname, access); } catch {}
  url.searchParams.delete('access');
  history.replaceState(history.state, '', url.href);
})();</script>`;
const SHARE_LOCKED_SCRIPT = `<script>(() => {
  const key = 'preview-access:' + location.pathname, url = new URL(location.href);
  let saved = '';
  try { saved = sessionStorage.getItem(key) || ''; } catch {}
  if (url.searchParams.has('access')) {
    try { sessionStorage.removeItem(key); } catch {}
    url.searchParams.delete('access');
    history.replaceState(history.state, '', url.href);
  } else if (saved) {
    document.documentElement.style.visibility = 'hidden';
    url.searchParams.set('access', saved);
    location.replace(url.href);
  }
})();</script>`;

function renderPreviewShareMetaTags(meta) {
  const safeTitle = escapeMetaContent(meta.title || meta.pageTitle || '公開閱覽');
  const safeDescription = escapeMetaContent(meta.description || '');
  const safeUrl = escapeMetaContent(meta.url || '');
  const safeImageUrl = escapeMetaContent(meta.imageUrl || '');
  const isImageShare = !!meta.isImageShare && !!safeImageUrl;
  return `${isImageShare ? '' : `<meta property="og:title" content="${safeTitle}">`}
  ${!isImageShare && safeDescription ? `<meta property="og:description" content="${safeDescription}">` : ''}
  <meta property="og:type" content="${isImageShare ? 'image' : 'website'}">
  ${isImageShare ? '' : `<meta property="og:site_name" content="公開閱覽">`}
  ${safeUrl ? `<meta property="og:url" content="${safeUrl}">` : ''}
  ${safeImageUrl ? `<meta property="og:image" content="${safeImageUrl}">` : ''}
  <meta name="twitter:card" content="${safeImageUrl ? 'summary_large_image' : 'summary'}">
  ${isImageShare ? '' : `<meta name="twitter:title" content="${safeTitle}">`}
  ${!isImageShare && safeDescription ? `<meta name="twitter:description" content="${safeDescription}">` : ''}
  ${safeImageUrl ? `<meta name="twitter:image" content="${safeImageUrl}">` : ''}${meta.accessScript || ''}`;
}

function addPreviewShareMetadata(html, meta) {
  const title = /<title\b/i.test(html) ? '' : `<title>${escapeMetaContent(meta.pageTitle)}</title>`;
  const headContent = `${title}${renderPreviewShareMetaTags(meta)}`;
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, head => `${head}${headContent}`);
  }
  // Keep an existing doctype first, even for attachments without a head tag.
  return html.replace(/^(\s*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>\s*)?)/i,
    prefix => `${prefix}<head>${headContent}</head>`);
}

function getPublicPreviewContentUrl(cfg, token, accessToken = '') {
  const params = new URLSearchParams();
  const site = getPublicShareSiteSlug(cfg);
  if (site) params.set('site', site);
  if (accessToken) params.set('access', accessToken);
  const query = params.toString();
  return `/api/preview-share/${encodeURIComponent(token)}${query ? '?' + query : ''}`;
}

function renderPreviewShareDocument(meta, styles, content, headExtra = '') {
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeMetaContent(meta.pageTitle || meta.title || '公開閱覽')}</title>
  ${renderPreviewShareMetaTags(meta)}
  ${headExtra}
  <style>${styles}</style>
</head>
<body>${content}${getNoContextMenuScript()}</body>
</html>`;
}

function renderPreviewSharePassword(token, site, meta) {
  const url = '/api/preview-share/' + encodeURIComponent(token) + '/auth';
  const authUrl = site ? url + '?site=' + encodeURIComponent(site) : url;
  return renderPreviewShareDocument(meta, `
    :root{color-scheme:dark;--bg:#111118;--panel:#15151d;--text:#e8e2d6;--border:#28283a;--accent:#c9a84c}
    :root[data-theme="light"]{color-scheme:light;--bg:#e6e6e6;--panel:#fff;--text:#3b342d;--border:#ece5db}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:16px "Microsoft JhengHei",sans-serif}
    main{width:min(100%,520px);padding:24px 28px;border:1px solid var(--border);background:var(--panel)}
    h1{margin:0 0 16px;font-size:1.25rem} form{display:grid;gap:10px}
    input,button{min-height:44px;padding:0 12px;border:1px solid var(--border);border-radius:7px;font:inherit}
    input{background:var(--bg);color:var(--text)} button{background:var(--accent);color:#140f00;cursor:pointer}
    #hint:empty{display:none}
    main>button{margin-top:8px;padding:0;border:0;background:none;color:var(--text);opacity:.75}
  `, `<main>
    <h1>此公開連結需要密碼</h1>
    <form id="password-form" method="post" action="${escapeXml(authUrl)}">
      <input name="password" type="password" aria-label="閱覽密碼" placeholder="請輸入閱覽密碼" autocomplete="current-password" required autofocus>
      <button type="submit">送出密碼</button>
    </form>
    <p id="hint" role="status"></p>
  </main>
  <script>
    document.documentElement.dataset.theme = localStorage.getItem('theme-mode') === 'dark' ? 'dark' : 'light';
    const form = document.getElementById('password-form');
    const button = form.querySelector('button');
    const hint = document.getElementById('hint');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      button.disabled = true;
      hint.textContent = '';
      try {
        const response = await fetch(${JSON.stringify(authUrl)}, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: new FormData(form).get('password') })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || '密碼驗證失敗');
        const target = new URL(location.href);
        target.searchParams.delete('access');
        if (data.accessToken) target.searchParams.set('access', data.accessToken);
        location.replace(target.href);
      } catch (error) {
        hint.textContent = error.message || '密碼驗證失敗';
        button.disabled = false;
      }
    });
  </script>`);
}

function renderSharedMediaPreview(preview, meta, url) {
  const src = escapeXml(url);
  const type = String(preview.mimeType || '').toLowerCase();
  let content;
  if (preview.type === 'pdf') {
    content = `<iframe src="${src}" title="PDF 閱覽"></iframe>`;
  } else if (type.startsWith('audio/')) {
    content = `<audio src="${src}" controls autoplay preload="metadata"></audio>`;
  } else if (type.startsWith('video/')) {
    content = `<video src="${src}" controls autoplay playsinline preload="metadata"></video>`;
  } else {
    content = `<img src="${src}" alt="${escapeXml(preview.label || preview.filename)}">`;
  }
  return renderPreviewShareDocument(meta, `
    html{color-scheme:dark}
    body{margin:0;background:#111118;min-height:100vh;display:grid;place-items:center}
    img,video{display:block;max-width:min(calc(100vw - 40px),1200px);max-height:calc(100vh - 40px)}
    audio{width:min(calc(100vw - 40px),720px)}
    iframe{display:block;width:100%;height:100vh;border:0}
  `, content);
}

// 項目沒有記錄分頁圖示時，從網站的 data.js 找出設定的圖示路徑
function ockitFaviconFromData(collection, item) {
  try {
    const text = fs.readFileSync(path.join(collUploadDir(collection, item.id), OCKIT_FOLDER, 'data.js'), 'utf8');
    const value = (text.match(/"favicon"\s*:\s*"([^"\\]+)"/) || [])[1];
    if (value && item.ockitSite.paths.includes(value) && /\.(?:ico|png|svg|webp|gif|jpe?g)$/i.test(value)) return value;
  } catch {}
  return '';
}
const DEFAULT_HUB_FAVICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciCiAgd2lkdGg9IjI0IgogIGhlaWdodD0iMjQiCiAgdmlld0JveD0iMCAwIDI0IDI0IgogIGZpbGw9Im5vbmUiCiAgc3Ryb2tlPSJjdXJyZW50Q29sb3IiCiAgc3Ryb2tlLXdpZHRoPSIxLjUiCiAgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIgogIHN0cm9rZS1saW5lam9pbj0icm91bmQiCj4KICA8Y2lyY2xlIGN4PSIxMiIgY3k9IjEyIiByPSIxMCIgLz4KICA8cGF0aCBkPSJNMTIgMmExNC41IDE0LjUgMCAwIDAgMCAyMCAxNC41IDE0LjUgMCAwIDAgMC0yMCIgLz4KICA8cGF0aCBkPSJNMiAxMmgyMCIgLz4KPC9zdmc+Cg==';
function renderSharedOckitSite(cfg, resolved, meta, accessToken) {
  const { item, share } = resolved;
  const origin = normalizeHttpOrigin(item.ockitSite.origin) || getPublicShareOrigin(cfg);
  const url = new URL(getPublicPreviewContentUrl(cfg, share.token), origin);
  url.pathname += '/site/' + encodeURIComponent(accessToken || '-') + '/index.html';
  const revision = getOckitRevision(item);
  if (revision) url.searchParams.set('rev', revision);
  const favicon = item.ockitSite.favicon || ockitFaviconFromData(share.collection, item);
  let icon = '';
  if (favicon) {
    // 直接把圖示內嵌成 data URL，瀏覽器不必再另外下載（避免跨網域、密碼、快取等問題）
    try {
      const file = path.join(collUploadDir(share.collection, item.id), OCKIT_FOLDER, ockitRelativePath(favicon));
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat && stat.isFile() && stat.size <= 256 * 1024) {
        const ext = path.extname(favicon).toLowerCase();
        const type = ext === '.ico' ? 'image/x-icon' : getPreviewMediaMimeType(ext);
        icon = `<link rel="icon" type="${type}" href="data:${type};base64,${fs.readFileSync(file).toString('base64')}">`;
      }
    } catch {}
    if (!icon) {
      const faviconUrl = new URL(favicon.split('/').map(encodeURIComponent).join('/'), url);
      faviconUrl.search = url.search;
      icon = `<link rel="icon" href="${escapeXml(faviconUrl.href)}">`;
    }
  }
  const src = JSON.stringify(url.href).replace(/</g, '\\u003c');
  const hub = readTxtHub(share.collection, item);
  if (hub) {
    const hubIcon = !favicon || favicon === 'hub/default-favicon.png' || !icon
      ? `<link rel="icon" type="image/svg+xml" href="${DEFAULT_HUB_FAVICON}">` : icon;
    return renderSharedTxtHub(cfg, resolved, meta, src, hubIcon, hub);
  }
  return renderPreviewShareDocument(meta, 'body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}',
    `<iframe id="site" title="角色頁" sandbox="allow-scripts allow-popups" referrerpolicy="no-referrer"></iframe>
    <script>document.getElementById('site').src = ${src} + location.hash;</script>`, icon);
}

// 集中頁前往附件時，由外層驗證公開權限後開啟新分頁；外部網址仍保留原本返回狀態。
function renderSharedTxtHub(cfg, { item, share }, meta, src, icon, hub) {
  const urls = {};
  const files = listHubTxts(cfg, share.collection, item).filter(file => file.id && file.shared);
  const visible = publicHubData(hub, new Map(files.map(file => [file.id, file])));
  for (const txt of files) {
    if (!Object.hasOwn(visible.txts, txt.id)) continue;
    if (txt.id && txt.shared) urls[txt.id] = buildPreviewSharePath(txt.token, cfg);
  }
  return renderPreviewShareDocument(meta, 'body{margin:0}iframe{display:block;width:100%;height:100vh;height:100dvh;border:0}',
    `<iframe id="site" title="TXT 集中頁" sandbox="allow-scripts allow-popups" referrerpolicy="no-referrer"></iframe>
    <script>(() => {
      const site = document.getElementById('site');
      const urls = ${JSON.stringify(urls).replace(/</g, '\\u003c')};
      const links = ${JSON.stringify(publicHubLinks(visible)).replace(/</g, '\\u003c')};
      const read = key => { try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; } };
      const write = (key, value) => { try { sessionStorage.setItem(key, JSON.stringify(value)); } catch {} };
      const clear = () => { try { sessionStorage.removeItem('txt-hub-state'); } catch {} };
      addEventListener('message', event => {
        const message = event.data;
        if (event.source !== site.contentWindow || !message) return;
        if (message.type === 'txt-hub-ready') {
          const saved = read('txt-hub-state');
          clear();
          site.contentWindow.postMessage({ type: 'txt-hub-init',
            state: saved && saved.hub === location.pathname ? saved.state : null }, '*');
        }
        if (message.type === 'txt-hub-open' && Object.prototype.hasOwnProperty.call(urls, message.id)) {
          window.open(urls[message.id], '_blank', 'noopener,noreferrer');
        }
        if (message.type === 'txt-hub-open-url' && Object.prototype.hasOwnProperty.call(links, message.id)) {
          write('txt-hub-state', { hub: location.pathname, state: message.state });
          location.href = links[message.id];
        }
      });
      addEventListener('pageshow', event => {
        if (event.persisted) clear();
      });
      site.src = ${src} + location.hash;
    })();</script>`, icon);
}

async function sendResolvedPreview(res, item, preview, previewIndex, options = {}) {
  const collection = options.collection || 'scenario';
  const canEditTxt = !!options.canEditTxt;
  const disableContextMenu = !!options.disableContextMenu;
  const scrollMemoryKey = `${sanitizeCollectionKey(collection)}:${String(item?.id || '')}:${String(previewIndex)}:${String(preview.file?.key || preview.filename || preview.file?.name || preview.type || 'preview')}`;
  const tocMemoryKey = `${sanitizeCollectionKey(collection)}:${String(item?.id || '')}:${String(preview.file?.key || preview.file?.relativePath || preview.filename || preview.file?.name || preview.type || 'preview')}`;
  const previewSavePath = canEditTxt ? withCollection(`/api/preview/${encodeURIComponent(item.id)}/${previewIndex}`, collection) : '';
  if (preview.type === 'media') {
    if (preview.file?.ext === '.svg') {
      res.setHeader('Content-Security-Policy', 'sandbox');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    res.type(preview.mimeType || getPreviewMediaMimeType(path.extname(preview.filename || '')));
    if (preview.abs) return res.sendFile(preview.abs);
  }
  if (preview.type === 'pdf') {
    setInlinePdfHeaders(res, preview.filename);
    if (preview.abs) return res.sendFile(preview.abs);
  }
  if (preview.type === 'html-file') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(disableContextMenu ? applyNoContextMenuToHtml(preview.text || '') : (preview.text || ''));
  }
  const textEditMeta = preview.file?.ext === '.txt'
    ? getTextEditMeta(item, preview.file.key, preview.file.abs)
    : null;
  const previewHistoryPath = canEditTxt ? withCollection(`/api/preview/${encodeURIComponent(item.id)}/${previewIndex}/history`, collection) : '';
  const previewTocPath = canEditTxt ? withCollection(`/api/preview/${encodeURIComponent(item.id)}/${previewIndex}/toc`, collection) : '';
  const tocState = preview.file?.ext === '.txt'
    ? readTextTocState(collection, item?.id, preview.file.key)
    : null;
  const txtReloadPath = canEditTxt && preview.file?.ext === '.txt'
    ? withCollection(`/api/preview/${encodeURIComponent(item.id)}/${previewIndex}/text`, collection)
    : '';
  if (preview.file?.ext === '.doc' && !Array.isArray(preview.blocks)) {
    const docPreview = await extractLegacyDocHtmlBlocks(preview.file.abs);
    preview.blocks = docPreview.blocks;
    preview.layoutMode = docPreview.layoutMode;
  }
  preview.html = preview.file?.ext === '.docx' || preview.file?.ext === '.doc'
      ? renderDocxPreviewPage(item, preview.file, preview.blocks || [], {
          disableContextMenu,
          layoutMode: preview.layoutMode,
          scrollMemoryKey
        })
    : renderTextPreviewPage(item, preview.file, preview.text, {
        saveUrl: previewSavePath,
        historyUrl: previewHistoryPath,
        createdAtLabel: textEditMeta?.createdAtLabel || '',
        createdAtUrl: canEditTxt && textEditMeta ? withCollection(`/api/preview/${encodeURIComponent(item.id)}/${previewIndex}/created-at`, collection) : '',
        updatedAtLabel: textEditMeta ? formatDateTimeToSecond(textEditMeta.savedAt) : '',
        updatedByLabel: textEditMeta?.savedBy || '',
        selectedEncoding: preview.selectedEncoding || 'auto',
        detectedEncoding: preview.textEncoding || '',
        txtReloadUrl: txtReloadPath,
        scrollMemoryKey,
        tocMemoryKey,
        tocState,
        tocSaveUrl: previewTocPath,
        canEditTxt,
        disableContextMenu
      });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (!options.shareMeta) return res.send(preview.html);
  return res.send(addPreviewShareMetadata(preview.html, options.shareMeta));
}

function sendTxtPreviewPayload(res, item, preview, options = {}) {
  const textEditMeta = preview.file?.ext === '.txt'
    ? getTextEditMeta(item, preview.file.key, preview.file.abs)
    : null;
  return res.json({
    ok: true,
    text: preview.text || '',
    filename: preview.file?.name || '',
    encoding: preview.textEncoding || 'utf8',
    selectedEncoding: preview.selectedEncoding || 'auto',
    updatedAtLabel: textEditMeta ? formatDateTimeToSecond(textEditMeta.savedAt) : '',
    updatedByLabel: textEditMeta?.savedBy || ''
  });
}

app.get('/preview-open/:id/:index', async (req, res) => {
  if (req.params.index === 'list') {
    return res.status(404).send('Not found');
  }
  try {
    const collection = getC(req);
    const { id, index } = req.params;
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const user = getPreviewLoginUser(req);
    if (!user) return res.type('html').send(renderPreviewOpenShell(id, index, collection));

    const previewIndex = Number(index);
    if (!Number.isSafeInteger(previewIndex) || previewIndex < 0) return res.sendStatus(404);
    const cfg = readCfg();
    const role = user.role;
    const denied = ensureCollectionAccessOrNull(collection, role, cfg);
    if (denied) return res.status(403).send(denied.error);
    if (!hasRolePermission(user, 'onlinePreview', collection)) return res.sendStatus(403);
    const cat = readCat(collection, { syncFiles: false });
    const storedItem = (cat.items || []).find(item => item.id === id);
    if (!storedItem) return res.sendStatus(404);
    if (!canAccessItemByRole(storedItem, role)) return res.sendStatus(403);

    const item = syncStoredItemFiles(storedItem, collection, getCollectionConfig(collection, cfg).mode);
    const file = getPreviewableFiles(item, collection, cfg)[previewIndex];
    if (!file) return res.sendStatus(404);
    const preview = resolvePreview(item, previewIndex, collection, req.query.encoding);
    if (!preview) return res.sendStatus(404);
    if (isOckitEditor(preview)) {
      if (!hasRolePermission(user, 'editItemInfo', collection)) return res.sendStatus(403);
      const protocol = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
      const origin = normalizeHttpOrigin(`${protocol}://${req.get('host')}`);
      if (!origin || origin === OCKIT_EDITOR_ORIGIN) return res.sendStatus(400);
      const hostUrl = getOckitEditorHostUrl(origin, cfg);
      const saveUrl = withCollection(`/api/items/${encodeURIComponent(id)}/ockit-site`, collection);
      return res.type('html').send(renderOckitEditorPreview(preview.text, saveUrl, hostUrl));
    }
    if (preview.type === 'html-file' && file.relativePath?.startsWith(OCKIT_FOLDER + '/')) {
      return res.status(403).send('請在編輯器內預覽，或使用公開閱覽開啟角色頁。');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (file.relativePath?.startsWith(OCKIT_FOLDER + '/')) res.setHeader('Content-Security-Policy', 'sandbox');
    return await sendResolvedPreview(res, item, preview, previewIndex, {
      collection,
      canEditTxt: file.ext === '.txt' && canEditTxtPreview(user, collection)
    });
  } catch (e) {
    return res.status(500).send(e.message);
  }
});

app.get('/preview-share/:token', async (req, res) => {
  try {
    const cfg = readCfg();
    if (!ensureTrustedPublicShareRequest(req, res, cfg)) return;
    if (req.params.token === OCKIT_EDITOR_SHARE_TOKEN && req.query.ticket !== undefined) {
      return sendOckitEditorHost(req, res, cfg);
    }
    const resolved = resolveSharedPreview(cfg, req.params.token);
    if (!resolved) return res.status(404).send('找不到分享的線上閱覽檔案');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const access = getPreviewShareAccessState(cfg, resolved.share, req);
    if (!access.ok && !access.requiresPassword) return res.status(access.status).send(access.error);
    const meta = getPreviewShareMeta(req, cfg, resolved);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (access.requiresPassword) meta.accessScript = access.ok ? SHARE_UNLOCKED_SCRIPT : SHARE_LOCKED_SCRIPT;
    if (!access.ok) return res.send(renderPreviewSharePassword(req.params.token, getPublicShareSiteSlug(cfg), meta));
    const accessToken = access.requiresPassword ? getPreviewShareAccessTokenFromReq(req) : '';
    if (isOckitIndex(resolved)) {
      return res.send(renderSharedOckitSite(cfg, resolved, meta, accessToken));
    }
    if (resolved.preview.type === 'html-file') {
      const html = addPreviewShareMetadata(applyNoContextMenuToHtml(resolved.preview.text), meta);
      return res.send(html);
    }
    if (resolved.preview.type === 'media' || resolved.preview.type === 'pdf') {
      const url = getPublicPreviewContentUrl(cfg, req.params.token, accessToken);
      return res.send(renderSharedMediaPreview(resolved.preview, meta, url));
    }
    return await sendResolvedPreview(res, resolved.item, resolved.preview, resolved.previewIndex, {
      collection: resolved.share.collection,
      disableContextMenu: true,
      shareMeta: meta
    });
  } catch (e) {
    return res.status(500).send(e.message);
  }
});

const OCKIT_FOLDER = 'ockit-site';
const OCKIT_SHARE_PATH = OCKIT_FOLDER + '/index.html';
const OCKIT_ASSET = /\.(?:html?|css|js|mjs|json|png|jpe?g|gif|webp|svg|avif|bmp|ico|mp3|wav|ogg|oga|m4a|aac|mp4|m4v|webm|ogv|mov|woff2?|ttf|otf)$/i;

function isOckitEditor(preview) {
  return preview?.type === 'html-file' && OCKIT_EDITOR_FILE.test(preview.filename)
    && preview.text.includes('name="ockit-project-editor"');
}

function isOckitIndex(resolved) {
  return Array.isArray(resolved?.item?.ockitSite?.paths)
    && resolved.preview?.file?.relativePath === OCKIT_FOLDER + '/' + getOckitEntry(resolved.item);
}

function getOckitEntry(item) {
  return item.ockitSite?.entry || 'index.html';
}

function getOckitRevision(item) {
  const revision = item.ockitSite?.revision;
  return typeof revision === 'string' && /^[\da-f-]{36}$/i.test(revision) ? revision : '';
}

function ockitRelativePath(value) {
  if (typeof value !== 'string' || value !== normalizeRelativePath(value, '') ||
      value.split('/').some(part => !part || part.startsWith('.')) ||
      OCKIT_EDITOR_FILE.test(path.posix.basename(value)) || !OCKIT_ASSET.test(value)) {
    throw new Error('網站附件路徑無效');
  }
  return value;
}

function ockitProject(req, res, next) {
  const collection = getC(req);
  const denied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
  if (denied) return res.status(403).json(denied);
  if (!hasRolePermission(req.authUser, 'onlinePreview', collection) ||
      !hasRolePermission(req.authUser, 'editItemInfo', collection)) return res.sendStatus(403);
  const catalog = readCat(collection);
  const item = catalog.items.find(entry => entry.id === req.params.id);
  if (!item) return res.sendStatus(404);
  if (!canAccessItemByRole(item, req.authUser?.role)) return res.sendStatus(403);
  req.ockitProject = { collection, catalog, item };
  next();
}

function ockitProjectFiles(item) {
  const files = new Map();
  const attachments = normalizeDownloadFiles(item);
  for (const file of attachments) {
    const name = file.relativePath || file.name;
    if (!name.startsWith(OCKIT_FOLDER + '/')) files.set(name, { ...file, saved: false });
  }
  for (const file of attachments) {
    if (file.relativePath?.startsWith(OCKIT_FOLDER + '/')) {
      files.set(file.relativePath.slice(OCKIT_FOLDER.length + 1), { ...file, saved: true });
    }
  }
  for (const name of files.keys()) {
    try { ockitRelativePath(name); }
    catch { files.delete(name); }
  }
  return files;
}

function readOckitPreviewData(dir) {
  const file = path.join(dir, 'data.js');
  try {
    // A large or custom data.js must not prevent an otherwise valid save.
    if (fs.statSync(file).size > 32 * 1024 * 1024) return null;
    return parseProjectData(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
}

function discardOckitImageCaches(dir, name) {
  if (!isThumbEligibleImageKey(name)) return;
  const parent = path.posix.dirname(name);
  const basename = path.posix.basename(name) + '.webp';
  for (const cache of ['.thumbs', '.previews']) {
    fs.rmSync(resolveUploadTargetPath(dir, path.posix.join(parent, cache, basename)), { force: true });
  }
}

function readTxtHub(collection, item) {
  const file = path.join(collUploadDir(collection, item.id), OCKIT_FOLDER, 'data.js');
  try { return parseHubData(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// 列出這個項目自己的 TXT 附件與目前的公開狀態（不含其他項目）。
// item.txtRefs 讓集中頁用固定編號指向 TXT，檔案改名或移動後仍找得到。
function listHubTxts(cfg, collection, item) {
  const refs = Object.entries(item.txtRefs || {});
  const files = getPreviewableFiles(item, collection, cfg)
    .map((file, index) => ({ file, index }))
    .filter(({ file }) => ['.txt', '.html', '.htm'].includes(file.ext) && fs.existsSync(file.abs))
    .map(({ file, index }) => ({ file, index, path: String(file.relativePath || file.name || '').replace(/\\/g, '/').trim() }))
    .filter(({ file, path: filePath }) => {
      if (filePath.startsWith(OCKIT_FOLDER + '/')) return false;
      if (file.ext === '.txt' || !OCKIT_EDITOR_FILE.test(file.name)) return true;
      try { return !isOckitEditor({ type: 'html-file', filename: file.name, text: readTextFile(file.abs).text }); }
      catch { return false; }
    });
  const keys = new Set(files.map(entry => entry.file.key));
  return files.map(({ file, index, path: filePath }) => {
    const id = (refs.find(([, ref]) => ref.key === file.key) ||
      refs.find(([, ref]) => ref.path === filePath && !keys.has(ref.key)) || [''])[0];
    const token = findExistingPreviewShareToken(cfg.previewShareLinks, {
      collection, itemId: item.id, fileKey: file.key, relativePath: filePath
    });
    const share = getPreviewShareEntry(cfg, token);
    return {
      id, index, token, key: file.key, path: filePath,
      name: file.name.replace(/\.(?:txt|html?)$/i, ''), kind: file.ext === '.txt' ? 'txt' : 'html',
      shared: !!share?.enabled,
      locked: !!share?.passwordHash
    };
  });
}

function remapTxtRefs(item, moves = []) {
  let changed = false;
  const byKey = new Map(moves.map(move => [move.fromFileKey, move]));
  for (const ref of Object.values(item.txtRefs || {})) {
    const move = byKey.get(ref.key);
    if (!move) continue;
    ref.key = move.toFileKey;
    ref.path = move.toRelativePath;
    changed = true;
  }
  return changed;
}

function hubTxtsResponse(req) {
  const { collection, catalog, item } = req.ockitProject;
  const cfg = readCfg();
  const txts = listHubTxts(cfg, collection, item);
  let dirty = false;
  for (const txt of txts) {
    if (!txt.id) txt.id = 't' + crypto.randomBytes(8).toString('hex');
    const ref = item.txtRefs?.[txt.id];
    if (ref?.key === txt.key && ref.path === txt.path) continue;
    item.txtRefs = { ...item.txtRefs, [txt.id]: { key: txt.key, path: txt.path } };
    dirty = true;
  }
  if (dirty) saveCat(catalog, collection);
  return {
    canPublish: hasRolePermission(req.authUser, 'createPreviewShare', collection),
    canUnpublish: req.authUser?.role === 'owner',
    txts: txts.map(({ id, index, name, path, shared, locked, kind }) => ({
      id, name, path, shared, locked, kind,
      openUrl: withCollection(`/preview-open/${encodeURIComponent(item.id)}/${index}`, collection)
    }))
  };
}

app.get('/api/items/:id/hub-txts', auth, ockitProject, (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    return res.json(hubTxtsResponse(req));
  } catch (error) { return res.status(400).json({ error: error.message }); }
});

app.put('/api/items/:id/hub-txts', auth, ockitProject, (req, res) => {
  try {
    const { collection, item } = req.ockitProject;
    const { ids, shared } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || typeof shared !== 'boolean') return res.status(400).json({ error: '資料格式不正確。' });
    if (shared && !hasRolePermission(req.authUser, 'createPreviewShare', collection)) {
      return res.status(403).json({ error: '你沒有建立預覽分享的權限。' });
    }
    if (!shared && req.authUser?.role !== 'owner') return res.status(403).json({ error: '只有站主可以取消公開。' });
    const cfg = readCfg();
    const txts = new Map(listHubTxts(cfg, collection, item).filter(txt => txt.id).map(txt => [txt.id, txt]));
    if (!ids.every(id => txts.has(id))) return res.status(404).json({ error: '找不到這個 TXT 或 HTML 附件，請重新開啟編輯器。' });
    for (const id of ids) {
      const txt = txts.get(id);
      if (shared && !txt.shared) {
        enablePreviewShare(cfg, { collection, itemId: item.id, fileKey: txt.key, relativePath: txt.path });
      } else if (!shared && txt.shared) {
        cfg.previewShareLinks[txt.token] = { ...cfg.previewShareLinks[txt.token], enabled: false };
      }
    }
    saveCfg(cfg);
    return res.json(hubTxtsResponse(req));
  } catch (error) { return res.status(400).json({ error: error.message }); }
});

app.get('/api/items/:id/ockit-site', auth, ockitProject, (req, res) => {
  const { item } = req.ockitProject;
  const files = ockitProjectFiles(item);
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.file !== undefined) {
    const file = files.get(req.query.file);
    if (!file) return res.sendStatus(404);
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.sendFile(file.key, { root: UPLOADS });
  }
  return res.json({
    revision: item.ockitSite?.revision || '',
    entry: getOckitEntry(item),
    files: [...files].map(([path, file]) => ({ path, saved: file.saved }))
  });
});

const ockitUpload = multer({
  dest: DATA,
  limits: { fileSize: ATTACHMENT_SIZE_LIMIT, files: 500, fields: 505 }
}).array('files', 500);

app.put('/api/items/:id/ockit-site', auth, ockitProject, ockitUpload, ockitProject, (req, res) => {
  const { collection, catalog, item } = req.ockitProject;
  let staging;
  let backup;
  let installed = false;
  let committed = false;
  const destination = path.join(collUploadDir(collection, item.id), OCKIT_FOLDER);
  try {
    if (req.body.revision !== (item.ockitSite?.revision || '')) {
      return res.status(409).json({ error: '項目已有新版，請重新開啟編輯器後再儲存。' });
    }
    const paths = [...new Set(JSON.parse(req.body.paths).map(ockitRelativePath))];
    const names = [req.body.relativePaths].flat().map(ockitRelativePath);
    const entry = ockitRelativePath(req.body.entry ?? 'index.html');
    const title = typeof req.body.title === 'string' ? req.body.title.trim().slice(0, 200) : (item.ockitSite?.title || '');
    const favicon = req.body.favicon === undefined
      ? paths.includes(item.ockitSite?.favicon) ? item.ockitSite.favicon : ''
      : req.body.favicon;
    if (favicon && (favicon !== ockitRelativePath(favicon) || !paths.includes(favicon) || !/\.(?:ico|png|svg|webp|gif|jpe?g)$/i.test(favicon))) {
      return res.status(400).json({ error: '分頁圖示必須是本次儲存的圖片附件。' });
    }
    if (names.length !== req.files.length || new Set(names.map(name => name.toLowerCase())).size !== names.length ||
        new Set(paths.map(name => name.toLowerCase())).size !== paths.length ||
        entry.includes('/') || !/\.html$/i.test(entry) ||
        ![entry, 'style.css', 'data.js'].every(name => paths.includes(name)) ||
        (entry !== 'index.html' && paths.includes('index.html')) ||
        !names.every(name => paths.includes(name))) {
      return res.status(400).json({ error: '網站附件清單不完整或有重複路徑。' });
    }
    const uploads = new Map(names.map((name, index) => [name, req.files[index].path]));
    const existing = ockitProjectFiles(item);
    staging = fs.mkdtempSync(path.join(DATA, 'ockit-'));
    const next = path.join(staging, 'next');
    fs.mkdirSync(next);
    if (fs.existsSync(destination)) fs.cpSync(destination, next, { recursive: true });
    const nextPaths = new Set(paths);
    for (const name of item.ockitSite?.paths || []) {
      if (!nextPaths.has(name)) {
        fs.rmSync(resolveUploadTargetPath(next, ockitRelativePath(name)), { force: true });
        discardOckitImageCaches(next, name);
      }
    }
    for (const name of paths) {
      const existingFile = existing.get(name);
      if (!uploads.has(name) && existingFile?.saved) continue;
      const source = uploads.get(name) || (existingFile && path.join(UPLOADS, existingFile.key));
      if (!source || !fs.existsSync(source)) {
        return res.status(400).json({ error: '找不到網站附件：' + name });
      }
      const target = resolveUploadTargetPath(next, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
      discardOckitImageCaches(next, name);
    }
    // Covers and preview images reference the actual project attachment key.
    // Update removed paths from the old/new data.js before the atomic swap,
    // so a replacement and its catalog references are committed together.
    const prefix = buildStoredKey(collection, item.id, OCKIT_FOLDER + '/');
    const projectPreviewKeys = [item.coverKey, ...(Array.isArray(item.previewKeys) ? item.previewKeys : [])]
      .filter(key => typeof key === 'string' && key.startsWith(prefix));
    if (projectPreviewKeys.length) {
      const isPresent = name => nextPaths.has(name) && fs.existsSync(resolveUploadTargetPath(next, name));
      if (projectPreviewKeys.some(key => !isPresent(key.slice(prefix.length)))) {
        const presentPaths = new Set(paths.filter(isPresent));
        reconcilePreviewReferences(item, prefix, new Set(item.ockitSite?.paths || []), presentPaths,
          readOckitPreviewData(destination), readOckitPreviewData(next));
      }
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (fs.existsSync(destination)) {
      backup = path.join(staging, 'previous');
      fs.renameSync(destination, backup);
    }
    fs.renameSync(next, destination);
    installed = true;
    const revision = crypto.randomUUID();
    const origin = normalizeHttpOrigin(req.get('origin')) || normalizeHttpOrigin(req.get('referer')) || item.ockitSite?.origin;
    item.ockitSite = { revision, paths, origin, entry, title, favicon };
    catalog.items[catalog.items.indexOf(item)] = syncStoredItemFiles(item, collection, getCollectionConfig(collection).mode);
    const stagedCatalog = path.join(staging, 'catalog.json');
    writeJSON(stagedCatalog, catalog);
    fs.renameSync(stagedCatalog, collFile(collection));
    catalogSnapshotCache.delete(collection);
    committed = true;
    return res.json({ revision });
  } catch (error) {
    return res.status(400).json({ error: error.message || '儲存網站失敗' });
  } finally {
    try {
      if (!committed && installed) fs.renameSync(destination, path.join(staging, 'failed'));
      if (!committed && backup && fs.existsSync(backup)) fs.renameSync(backup, destination);
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
    } finally {
      for (const file of req.files) fs.rmSync(file.path, { force: true });
    }
  }
});

function getOckitEditorHostUrl(origin, cfg) {
  const ticket = Buffer.from(JSON.stringify({ scope: 'ockit-editor', origin, expires: Date.now() + 60000 })).toString('base64url');
  const url = new URL(buildPreviewSharePath(OCKIT_EDITOR_SHARE_TOKEN, cfg), OCKIT_EDITOR_ORIGIN);
  url.searchParams.set('ticket', ticket + '.' + sign(ticket, cfg.authSecret));
  return url.href;
}

function renderOckitEditorPreview(html, saveUrl, hostUrl) {
  const args = JSON.stringify([html, saveUrl, hostUrl]).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${/name="ockit-project-editor"\s+content="txt-hub"/.test(html) ? '集中頁編輯器' : '角色頁面編輯器'}</title>
  <style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style>
  <script src="/ockit-host.js?v=6"></script>
</head>
<body>
  <script>
    const [html, saveUrl, hostUrl] = ${args};
    const token = localStorage.getItem('adm-token') || '';
    try {
      if (!token) throw new Error('請先登入再開啟角色編輯器。');
      window.mountOckitEditor(html, saveUrl, token, hostUrl);
    } catch (error) {
      const message = document.createElement('p');
      message.textContent = error.message;
      document.body.replaceChildren(message);
    }
  </script>
</body>
</html>`;
}

function sendOckitEditorHost(req, res, cfg) {
  const [body, signature] = String(req.query.ticket || '').split('.');
  if (!body || !signature || !safeEq(sign(body, cfg.authSecret), signature)) return res.sendStatus(403);
  let parentOrigin;
  try {
    const ticket = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    parentOrigin = normalizeHttpOrigin(ticket.origin);
    if (ticket.scope !== 'ockit-editor' || !parentOrigin || Date.now() >= ticket.expires) return res.sendStatus(403);
  } catch { return res.sendStatus(403); }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', 'frame-ancestors ' + parentOrigin);
  return res.type('html').send(`<!doctype html><meta charset="utf-8"><script>
    const editorParentOrigin = ${JSON.stringify(parentOrigin)};
    addEventListener('message', function init(event) {
      if (event.source !== parent || event.origin !== editorParentOrigin || event.origin === location.origin ||
          event.data?.type !== 'ockit-init' || typeof event.data.html !== 'string') return;
      removeEventListener('message', init);
      const html = event.data.html
        .replace('<script src="data.js"><' + '/script>', '')
        .replace(/<head\\b[^>]*>/i, head =>
          head + '<meta name="ockit-host" content="' + encodeURIComponent(event.origin) + '">');
      document.open(); document.write(html); document.close();
    });
    if (parent !== window) parent.postMessage({ type: 'ockit-ready' }, editorParentOrigin);
  </script>`);
}

app.get('/api/preview-share/:token/site/:access/*', async (req, res, next) => {
  const cfg = readCfg();
  const share = getPreviewShareEntry(cfg, req.params.token);
  if (!share || share.relativePath !== OCKIT_SHARE_PATH) return res.sendStatus(404);
  if (!share.enabled) return res.sendStatus(403);
  if (share.passwordHash && !verifyPreviewShareAccessToken(cfg, share, req.params.access)) {
    return res.sendStatus(401);
  }
  const catalog = readCat(share.collection, { syncFiles: false });
  const item = catalog.items.find(entry => entry.id === share.itemId);
  if (!item) return res.sendStatus(404);
  const root = path.join(collUploadDir(share.collection, item.id), OCKIT_FOLDER);
  const entry = getOckitEntry(item);
  const name = req.params[0] === 'index.html' ? entry : req.params[0];
  if (!item.ockitSite?.paths?.includes(name) || !fs.existsSync(path.join(root, entry))) return res.sendStatus(404);
  const hub = name === 'data.js' ? readTxtHub(share.collection, item) : null;
  const isImage = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i.test(name);
  const revision = getOckitRevision(item);
  const freshImage = isImage && revision && req.query.rev === revision && !share.passwordHash;
  const cache = freshImage ? 'max-age=300' : isImage ? 'no-cache' : 'no-store';
  res.setHeader('Cache-Control', `private, ${cache}, no-transform`);
  if (isImage && revision) {
    res.setHeader('ETag', `W/"${revision}"`);
  }
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-popups');
  if (hub) {
    const shared = new Map(listHubTxts(cfg, share.collection, item)
      .filter(txt => txt.id && txt.shared).map(txt => [txt.id, txt]));
    return res.type('application/javascript').send(serializeHubData(publicHubData(hub, shared)));
  }
  try {
    const key = path.relative(UPLOADS, path.join(root, name)).split(path.sep).join('/');
    if (await sendOckitThumbnail(req, res, key)) return;
    if (req.query.preview === '1' && /\.(?:jpe?g|png|bmp)$/i.test(name)) {
      const source = fs.statSync(path.join(root, name), { throwIfNoEntry: false });
      if (source && source.size > 256 * 1024) {
        const preview = await ensureLightboxPreviewForKey(key, { collection: share.collection });
        const optimized = preview && fs.statSync(preview, { throwIfNoEntry: false });
        if (optimized && optimized.size < source.size) return res.type('image/webp').sendFile(preview);
      }
    }
  } catch (error) {
    return next(error);
  }
  return res.sendFile(name, { root });
});

app.get('/api/preview-share/:token', async (req, res) => {
  try {
    const cfg = readCfg();
    if (!ensureTrustedPublicShareRequest(req, res, cfg, 'json')) return;
    const resolved = resolveSharedPreview(cfg, req.params.token);
    if (!resolved) return res.status(404).json({ error: '找不到分享的線上閱覽檔案' });
    const accessState = getPreviewShareAccessState(cfg, resolved.share, req);
    if (!accessState.ok) {
      return res.status(accessState.status || 403).json({
        error: accessState.error || '無法存取這個公開連結',
        requiresPassword: !!accessState.requiresPassword
      });
    }
    if (isOckitIndex(resolved)) {
      res.setHeader('X-Ockit-Site', '1');
      const origin = normalizeHttpOrigin(resolved.item.ockitSite?.origin);
      if (origin) res.setHeader('X-Ockit-Site-Origin', origin);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(204).end();
    }
    const mimeType = String(resolved.preview.mimeType || '').toLowerCase();
    const isAudioVideo = resolved.preview.type === 'media'
      && (mimeType.startsWith('audio/') || mimeType.startsWith('video/'));
    if (isAudioVideo) {
      // Recheck share permissions on every media request, including range requests.
      res.setHeader('Cache-Control', 'private, no-store, no-transform');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    return await sendResolvedPreview(res, resolved.item, resolved.preview, resolved.previewIndex, {
      collection: resolved.share.collection,
      canEditTxt: false,
      disableContextMenu: true
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.get('/api/preview/:id/:index/stream-ticket', auth, syncPreviewLoginCookie, (req, res) => {
  try {
    const collection = getC(req);
    const cfg = readCfg();
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, cfg);
    if (collectionDenied) return res.status(403).json(collectionDenied);
    if (!hasRolePermission(req.authUser, 'onlinePreview', collection)) return res.status(403).json({ error: '你沒有權限使用線上閱覽。' });
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const previewIndex = Number(req.params.index) || 0;
    const files = getPreviewableFiles(item, collection);
    const file = files[previewIndex];
    if (!file || !fs.existsSync(file.abs)) return res.status(415).json({ error: '這個檔案類型不支援線上閱覽。' });
    const streamable = file.ext === '.pdf' || !!PREVIEWABLE_MEDIA_MIME[file.ext];
    if (!streamable) return res.json({ streamable: false });
    return res.json({
      streamable: true,
      mimeType: file.ext === '.pdf' ? 'application/pdf' : getPreviewMediaMimeType(file.ext),
      streamUrl: getPreviewStreamUrl(item.id, previewIndex, collection)
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.get('/api/preview-stream/:id/:index', async (req, res) => {
  try {
    const user = getPreviewLoginUser(req);
    if (!user) return res.sendStatus(401);
    const collection = getC(req);
    const previewIndex = Number(req.params.index);
    if (!Number.isSafeInteger(previewIndex) || previewIndex < 0) return res.sendStatus(404);
    const cfg = readCfg();
    const collectionDenied = ensureCollectionAccessOrNull(collection, user.role, cfg);
    if (collectionDenied) return res.status(403).json(collectionDenied);
    if (!hasRolePermission(user, 'onlinePreview', collection)) return res.status(403).json({ error: '你沒有權限使用線上閱覽。' });
    const cat = readCat(collection, { syncFiles: false });
    const storedItem = (cat.items || []).find(i => i.id === req.params.id);
    if (!storedItem) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(storedItem, user.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const item = syncStoredItemFiles(storedItem, collection, getCollectionConfig(collection, cfg).mode);
    const file = getPreviewableFiles(item, collection)[previewIndex];
    if (!file || !fs.existsSync(file.abs)) {
      return res.status(404).json({ error: '找不到可閱覽的檔案。' });
    }
    if (file.ext !== '.pdf' && !PREVIEWABLE_MEDIA_MIME[file.ext]) {
      return res.status(415).json({ error: '這個檔案不支援串流閱覽。' });
    }
    res.setHeader('Cache-Control', 'private, no-store, no-transform');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (file.relativePath?.startsWith(OCKIT_FOLDER + '/')) {
      res.setHeader('Content-Security-Policy', 'sandbox');
      if (await sendOckitThumbnail(req, res, file.key)) return;
    }
    if (file.ext === '.pdf') setInlinePdfHeaders(res, file.name);
    else res.type(getPreviewMediaMimeType(file.ext));
    return res.sendFile(file.abs);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.get('/api/preview/:id/:index', auth, async (req, res) => {
  try {
    const collection = getC(req);
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
    if (collectionDenied) return res.status(403).json(collectionDenied);
    if (!hasRolePermission(req.authUser, 'onlinePreview', collection)) return res.status(403).json({ error: '你沒有權限使用線上閱覽。' });
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const previewIndex = Number(req.params.index) || 0;
    const preview = resolvePreview(item, previewIndex, collection, req.query?.encoding);
    if (!preview) return res.status(415).json({ error: '這個檔案類型不支援線上閱覽。' });
    if (isOckitEditor(preview)) {
      if (!hasRolePermission(req.authUser, 'editItemInfo', collection)) return res.sendStatus(403);
      const origin = normalizeHttpOrigin(req.query.ockitOrigin);
      if (!origin || origin === OCKIT_EDITOR_ORIGIN) return res.sendStatus(400);
      const cfg = readCfg();
      res.setHeader('X-Ockit-Editor', '1');
      res.setHeader('X-Ockit-Host-Url', getOckitEditorHostUrl(origin, cfg));
      res.setHeader('Content-Security-Policy', 'sandbox');
      res.setHeader('Cache-Control', 'no-store');
    } else if (preview.type === 'html-file' && preview.file?.relativePath?.startsWith(OCKIT_FOLDER + '/')) {
      res.setHeader('X-Ockit-Published-File', '1');
      res.setHeader('Content-Security-Policy', 'sandbox');
    }
    return await sendResolvedPreview(res, item, preview, previewIndex, {
      collection,
      canEditTxt: preview.file?.ext === '.txt' && canEditTxtPreview(req.authUser, collection)
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.get('/api/preview/:id/:index/text', auth, (req, res) => {
  try {
    const collection = getC(req);
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
    if (collectionDenied) return res.status(403).json(collectionDenied);
    if (!canEditTxtPreview(req.authUser, collection)) return res.status(403).json({ error: '你沒有編輯 TXT 的權限。' });
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const previewIndex = Number(req.params.index) || 0;
    const preview = resolvePreview(item, previewIndex, collection, req.query?.encoding);
    if (!preview || preview.file?.ext !== '.txt') return res.status(415).json({ error: '這個檔案不是可切換編碼的 TXT。' });
    return sendTxtPreviewPayload(res, item, preview, { collection });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

function renameTxtPreviewFile(collection, item, file, requestedName = '') {
  const raw = String(requestedName || '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!raw) return { key: file.key, name: file.name, abs: file.abs };
  const currentStoredName = path.posix.basename(file.key || 'document.txt');
  const currentExt = path.posix.extname(currentStoredName) || '.txt';
  const displayBase = raw.replace(/\.txt$/i, '').trim();
  if (!displayBase) return { key: file.key, name: file.name, abs: file.abs };
  const displayName = `${displayBase}${currentExt}`;
  if (displayName === file.name) return { key: file.key, name: file.name, abs: file.abs };
  let nextBase = sanitizeDownloadName(displayBase, currentStoredName.slice(0, -currentExt.length) || 'document');
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(nextBase)) nextBase = `_${nextBase}`;
  let finalName = `${nextBase}${currentExt}`;
  const currentDir = path.posix.dirname(file.key || '');
  const keyFor = name => (currentDir && currentDir !== '.') ? path.posix.join(currentDir, name) : name;
  let nextKey = keyFor(finalName);
  let nextAbs = path.join(UPLOADS, nextKey);
  // Different display names can resolve to the same portable filename.
  if (finalName !== displayName && nextKey !== file.key && fs.existsSync(nextAbs)) {
    finalName = `${nextBase}-${sha256(displayName).slice(0, 8)}${currentExt}`;
    nextKey = keyFor(finalName);
    nextAbs = path.join(UPLOADS, nextKey);
  }
  function saveDisplayName(key, storedName) {
    item.textEditMeta = item.textEditMeta && typeof item.textEditMeta === 'object' ? item.textEditMeta : {};
    const meta = { ...item.textEditMeta[key] };
    if (displayName !== storedName) meta.displayName = displayName;
    else delete meta.displayName;
    item.textEditMeta[key] = meta;
  }
  if (nextKey === file.key) {
    saveDisplayName(file.key, currentStoredName);
    return { key: file.key, name: displayName, abs: file.abs };
  }
  if (fs.existsSync(nextAbs)) throw new Error('已存在同名 TXT 檔案，請改用其他檔名。');
  fs.renameSync(file.abs, nextAbs);

  const downloadEntries = normalizeDownloadEntries(item);
  item.downloadFiles = downloadEntries.map(entry => {
    if (entry?.kind === 'folder') return entry;
    if (entry.key !== file.key) return entry;
    const currentRel = typeof entry.relativePath === 'string' && entry.relativePath.trim()
      ? entry.relativePath.trim().replace(/\\/g, '/')
      : '';
    const nextRelativePath = currentRel
      ? path.posix.join(path.posix.dirname(currentRel), finalName).replace(/^\.\/+/, '')
      : finalName;
    return { ...entry, key: nextKey, name: finalName, relativePath: nextRelativePath };
  });
  if (item.downloadKey === file.key) item.downloadKey = nextKey;
  if (item.downloadName === currentStoredName || item.downloadFiles.length === 1) item.downloadName = finalName;
  if (item.textEditMeta && typeof item.textEditMeta === 'object' && item.textEditMeta[file.key]) {
    item.textEditMeta[nextKey] = item.textEditMeta[file.key];
    delete item.textEditMeta[file.key];
  }
  saveDisplayName(nextKey, finalName);
  moveTextHistoryVersions(collection, item?.id, file.key, nextKey);
  return { key: nextKey, name: displayName, abs: nextAbs };
}

app.put('/api/preview/:id/:index', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!canEditTxtPreview(req.authUser, collection)) return res.status(403).json({ error: '你沒有編輯 TXT 的權限。' });
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
    if (collectionDenied) return res.status(403).json(collectionDenied);
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const file = getPreviewableFiles(item, collection)[Number(req.params.index) || 0];
    if (!file || file.ext !== '.txt') {
      return res.status(415).json({ error: '目前只能編輯 TXT 預覽檔案。' });
    }
    if (!fs.existsSync(file.abs)) return res.status(404).json({ error: '找不到 TXT 檔案。' });
    const hasSubmittedTocState = Object.prototype.hasOwnProperty.call(req.body || {}, 'tocState');
    const submittedTocState = hasSubmittedTocState ? normalizeTextTocState(req.body?.tocState) : null;
    if (hasSubmittedTocState && !submittedTocState) {
      return res.status(400).json({ error: '目錄資料格式不正確。' });
    }
    // 要在檔案改名前讀取公開連結；改名後 readCfg() 會把找不到檔案的連結清掉。
    const shareCfg = readCfg();
    const renamedFile = renameTxtPreviewFile(collection, item, file, req.body?.filename);
    const renamedEntry = normalizeDownloadFiles(item).find(entry => entry.key === renamedFile.key);
    const shareMoves = renamedFile.key === file.key ? [] : [{
      fromFileKey: file.key,
      fromRelativePath: String(file.relativePath || file.name || '').replace(/\\/g, '/').trim(),
      toFileKey: renamedFile.key,
      toRelativePath: String(renamedEntry?.relativePath || renamedFile.name).replace(/\\/g, '/').trim()
    }];
    remapTxtRefs(item, shareMoves);
    const requestedEncoding = normalizeTextEncodingChoice(req.body?.encoding);
    const sourceMeta = readTextFile(renamedFile.abs, requestedEncoding);
    const nextText = typeof req.body?.text === 'string' ? req.body.text : '';
    const writeMeta = requestedEncoding
      ? {
          encoding: requestedEncoding,
          bom: sourceMeta.encoding === requestedEncoding ? sourceMeta.bom : null
        }
      : sourceMeta;
    fs.writeFileSync(renamedFile.abs, encodeTextBuffer(nextText, writeMeta));
    item.textEditMeta = item.textEditMeta && typeof item.textEditMeta === 'object' ? item.textEditMeta : {};
    const savedAt = new Date();
    const currentTocState = submittedTocState
      ? {
          ...submittedTocState,
          savedAt: savedAt.getTime(),
          savedById: req.authUser?.id || '',
          savedBy: req.authUser?.username || ''
        }
      : readTextTocState(collection, item?.id, renamedFile.key);
    const historyVersions = appendTextHistoryVersion(collection, item, renamedFile.key, {
      savedAt: savedAt.toISOString(),
      savedById: req.authUser?.id || '',
      savedBy: req.authUser?.username || '',
      mode: req.body?.saveMode === 'auto' ? 'auto' : 'manual',
      filename: renamedFile.name,
      text: nextText,
      tocState: currentTocState
    });
    item.textEditMeta[renamedFile.key] = {
      ...item.textEditMeta[renamedFile.key],
      savedAt: savedAt.toISOString(),
      savedById: req.authUser?.id || '',
      savedBy: req.authUser?.username || ''
    };
    saveCat(cat, collection);
    if (remapPreviewShareFileLocations(shareCfg, collection, item.id, shareMoves)) writeJSON(CFG_FILE, shareCfg);
    return res.json({
      ok: true,
      filename: renamedFile.name,
      encoding: writeMeta.encoding || sourceMeta.encoding || 'utf8',
      historyCount: historyVersions.length,
      updatedAt: savedAt.toISOString(),
      updatedAtLabel: formatDateTimeToSecond(savedAt),
      updatedByLabel: req.authUser?.username || ''
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.put('/api/preview/:id/:index/created-at', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!canEditTxtPreview(req.authUser, collection)) return res.status(403).json({ error: '你沒有編輯 TXT 的權限。' });
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
    if (collectionDenied) return res.status(403).json(collectionDenied);
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const file = getPreviewableFiles(item, collection)[Number(req.params.index) || 0];
    if (!file || file.ext !== '.txt') return res.status(415).json({ error: '目前只支援修改 TXT 的建立時間。' });
    if (!fs.existsSync(file.abs)) return res.status(404).json({ error: '找不到 TXT 檔案。' });
    const requestedDate = req.body?.createdAtDate;
    const createdAtDate = normalizeTextCreatedAtDate(requestedDate);
    if (requestedDate !== null && !createdAtDate) return res.status(400).json({ error: '請輸入有效的日期。' });
    item.textEditMeta = item.textEditMeta && typeof item.textEditMeta === 'object' ? item.textEditMeta : {};
    const meta = { ...item.textEditMeta[file.key] };
    if (createdAtDate) meta.createdAtDate = createdAtDate;
    else delete meta.createdAtDate;
    if (Object.keys(meta).length) item.textEditMeta[file.key] = meta;
    else delete item.textEditMeta[file.key];
    const createdAtLabel = createdAtDate || formatDateTimeToSecond(getFileTimeMeta(file.abs).createdAt).slice(0, 10);
    saveCat(cat, collection);
    return res.json({ ok: true, createdAtLabel });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.put('/api/preview/:id/:index/toc', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!canEditTxtPreview(req.authUser, collection)) return res.status(403).json({ error: '你沒有編輯 TXT 的權限。' });
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
    if (collectionDenied) return res.status(403).json(collectionDenied);
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const file = getPreviewableFiles(item, collection)[Number(req.params.index) || 0];
    if (!file || file.ext !== '.txt') return res.status(415).json({ error: '目前只能儲存 TXT 的目錄。' });
    const normalizedTocState = normalizeTextTocState(req.body?.tocState);
    if (!normalizedTocState) return res.status(400).json({ error: '目錄資料格式不正確。' });
    const tocState = writeTextTocState(collection, item.id, file.key, {
      ...normalizedTocState,
      savedAt: Date.now(),
      savedById: req.authUser?.id || '',
      savedBy: req.authUser?.username || ''
    });
    return res.json({ ok: true, tocState });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════════════
//  ADMIN API（需要 Bearer token）
// ══════════════════════════════════════════════════

// 取得 TXT 編輯記錄
app.get('/api/preview/:id/:index/history', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!canEditTxtPreview(req.authUser, collection)) return res.status(403).json({ error: '你沒有編輯 TXT 的權限。' });
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
    if (collectionDenied) return res.status(403).json(collectionDenied);
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const file = getPreviewableFiles(item, collection)[Number(req.params.index) || 0];
    if (!file || file.ext !== '.txt') return res.status(415).json({ error: '目前只能讀取 TXT 的編輯記錄。' });
    return res.json({ versions: readTextHistoryVersions(collection, item.id, file.key).map(version => ({ ...version, savedAtLabel: formatDateTimeToSecond(version.savedAt) })) });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.delete('/api/preview/:id/:index/history', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!canEditTxtPreview(req.authUser, collection)) return res.status(403).json({ error: '你沒有編輯 TXT 的權限。' });
    const collectionDenied = ensureCollectionAccessOrNull(collection, req.authUser?.role, readCfg());
    if (collectionDenied) return res.status(403).json(collectionDenied);
    const cat = readCat(collection);
    const item = (cat.items || []).find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: '找不到項目。' });
    if (!canAccessItemByRole(item, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限存取這個項目。' });
    const file = getPreviewableFiles(item, collection)[Number(req.params.index) || 0];
    if (!file || file.ext !== '.txt') return res.status(415).json({ error: '目前只能清除 TXT 的編輯記錄。' });
    writeTextHistoryVersions(collection, item.id, file.key, []);
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.put('/api/password', auth, (req, res) => {
  try {
    const cfg = readCfg();
    cfg.pwdHash = sha256(req.body.password || '');
    saveCfg(cfg);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/auth-users', auth, (req, res) => {
  try {
    const cfg = readCfg();
    const roleConfig = getGlobalRoleConfig(cfg);
    const allUsers = normalizeAuthUsers(cfg.users, cfg.pwdHash);
    const users = (req.authUser?.role === 'owner' ? allUsers : allUsers.filter(user => user.id === req.authUser?.id)).map(user => ({
      id: user.id,
      username: user.username,
      role: user.role,
      roleLabel: roleConfig[user.role]?.label || user.role,
      hasPassword: !!user.passwordHash,
      googleEmail: user.googleEmail || '',
      googleOnly: !!user.googleOnly
    }));
    res.json({
      users,
      currentUser: req.authUser ? { id: req.authUser.id, username: req.authUser.username, role: req.authUser.role } : null
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/auth-users', auth, (req, res) => {
  try {
    const cfg = readCfg();
    const roleConfig = getGlobalRoleConfig(cfg);
    const allowedRoles = new Set(Object.keys(roleConfig));
    const defaultNonOwnerRole = getDefaultNonOwnerRoleKey(roleConfig);
    const incoming = Array.isArray(req.body?.users) ? req.body.users : [];
    const existingUsers = normalizeAuthUsers(cfg.users, cfg.pwdHash);
    const existingMap = new Map(existingUsers.map(user => [user.id, user]));
    let nextUsers = [];
    if (req.authUser?.role === 'owner') {
      if (!incoming.length) return res.status(400).json({ error: '至少要保留一位使用者。' });
      const seenNames = new Set();
      nextUsers = incoming.map((entry, idx) => {
        const username = String(entry?.username || '').trim();
        if (!username) throw new Error(`第 ${idx + 1} 位使用者的名稱不得為空白。`);
        if (seenNames.has(username)) throw new Error(`使用者名稱「${username}」重複，請改用其他名稱。`);
        seenNames.add(username);
        const id = typeof entry?.id === 'string' && entry.id.trim() ? entry.id.trim() : makeAuthUserId();
        const previous = existingMap.get(id);
        const password = typeof entry?.password === 'string' ? entry.password : '';
        const passwordHash = password ? sha256(password) : (previous?.passwordHash || '');
        if (!passwordHash) throw new Error(`第 ${idx + 1} 位使用者需要設定密碼。`);
        const requestedRole = sanitizeRoleKey(entry?.role);
        let role = requestedRole && allowedRoles.has(requestedRole)
          ? requestedRole
          : (idx === 0 ? 'owner' : defaultNonOwnerRole);
        if (idx > 0 && !role) throw new Error('請為這位使用者設定有效的角色。');
        const googleEmail = String(entry?.googleEmail || '').trim().toLowerCase();
        const googleEmailNormalized = normalizeGoogleEmail(googleEmail);
        const googleOnly = !!entry?.googleOnly;
        if (googleOnly && !googleEmail) throw new Error(`第 ${idx + 1} 個帳號已設為僅限 Google 登入，不能清空 Google 信箱`);
        if (googleEmailNormalized && incoming.some((other, otherIdx) => otherIdx !== idx && normalizeGoogleEmail(other?.googleEmail || '') === googleEmailNormalized)) {
          throw new Error(`第 ${idx + 1} 位使用者的 Google 信箱已被其他使用者使用。`);
        }
        return {
          id,
          username,
          passwordHash,
          role,
          googleEmail,
          googleOnly
        };
      });
      if (nextUsers[0]?.role !== 'owner') throw new Error('第一組帳號必須固定為群主');
      const ownerCount = nextUsers.filter(user => user.role === 'owner').length;
      if (ownerCount !== 1) throw new Error('必須且只能保留一位擁有者。');
    } else {
      if (incoming.length !== 1) return res.status(400).json({ error: '你只能修改自己的帳號資料' });
      const self = existingUsers.find(user => user.id === req.authUser?.id);
      if (!self) return res.status(403).json({ error: '找不到目前登入的使用者。' });
      const entry = incoming[0] || {};
      if (String(entry?.id || '') !== self.id) return res.status(403).json({ error: '你只能修改自己的帳號資料' });
      const username = String(entry?.username || '').trim();
      if (!username) throw new Error('使用者名稱不得為空白。');
      if (existingUsers.some(user => user.id !== self.id && user.username === username)) throw new Error(`使用者名稱「${username}」已被使用。`);
      const password = typeof entry?.password === 'string' ? entry.password : '';
      const passwordHash = password ? sha256(password) : self.passwordHash;
      const googleEmail = String(entry?.googleEmail || '').trim().toLowerCase();
      const googleEmailNormalized = normalizeGoogleEmail(googleEmail);
      if (!passwordHash) throw new Error('請設定密碼。');
      if (self.googleOnly && !googleEmail) throw new Error('此帳號目前僅限 Google 登入，不能清空 Google 信箱');
      if (googleEmailNormalized && existingUsers.some(user => user.id !== self.id && normalizeGoogleEmail(user.googleEmail) === googleEmailNormalized)) {
        throw new Error('此 Google 信箱已被其他帳號綁定');
      }
      nextUsers = existingUsers.map(user => user.id === self.id ? {
        ...user,
        username,
        passwordHash,
        googleEmail
      } : user);
    }
    cfg.users = nextUsers;
    saveCfg(cfg);
    const currentUser = nextUsers.find(user => user.id === req.authUser?.id) || null;
    res.json({
      ok: true,
      users: (req.authUser?.role === 'owner' ? nextUsers : nextUsers.filter(user => user.id === req.authUser?.id)).map(user => ({ id: user.id, username: user.username, role: user.role, roleLabel: roleConfig[user.role]?.label || user.role, hasPassword: !!user.passwordHash, googleEmail: user.googleEmail || '', googleOnly: !!user.googleOnly })),
      currentUser: currentUser ? { id: currentUser.id, username: currentUser.username, role: currentUser.role } : null
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/role-config', auth, (req, res) => {
  try {
    const cfg = readCfg();
    const collection = getC(req);
    res.json({
      roleConfig: getVisibleRoleConfig(cfg, collection),
      allRoleConfig: getGlobalRoleConfig(cfg),
      currentUser: req.authUser ? { id: req.authUser.id, username: req.authUser.username, role: req.authUser.role } : null
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/role-config', auth, (req, res) => {
  try {
    const cfg = readCfg();
    const collection = getC(req);
    const current = getRoleConfig(cfg, collection);
    const currentVisible = getVisibleRoleConfig(cfg, collection);
    const incoming = normalizeRoleConfig(req.body?.roleConfig || {});
    const incomingAll = normalizeRoleConfig(req.body?.allRoleConfig || cfg.roleConfig || {});
    const visibleKeys = new Set(getAccessibleRoleKeysForCollection(collection, cfg));
    const role = req.authUser?.role || 'admin';
    const globalRoleConfig = getGlobalRoleConfig(cfg);
    if (role === 'owner') {
      cfg.roleConfig = incomingAll;
      cfg.collectionRoleConfig = cfg.collectionRoleConfig && typeof cfg.collectionRoleConfig === 'object' ? cfg.collectionRoleConfig : {};
      const nextCollectionRoles = { ...(cfg.collectionRoleConfig[collection] || {}) };
      Object.keys(currentVisible).forEach(roleKey => {
        if (!visibleKeys.has(roleKey)) return;
        const source = incoming[roleKey] || current[roleKey] || globalRoleConfig[roleKey];
        if (!source) return;
        nextCollectionRoles[roleKey] = {
          label: (incomingAll[roleKey]?.label || globalRoleConfig[roleKey]?.label || source.label || '').trim(),
          permissions: normalizeRolePermissions(source.permissions, globalRoleConfig[roleKey]?.permissions || getDefaultRoleConfig().admin.permissions)
        };
      });
      Object.keys(incoming).forEach(roleKey => {
        if (!visibleKeys.has(roleKey)) return;
        const source = incoming[roleKey];
        if (!source) return;
        nextCollectionRoles[roleKey] = {
          label: (incomingAll[roleKey]?.label || source.label || '').trim(),
          permissions: normalizeRolePermissions(source.permissions, globalRoleConfig[roleKey]?.permissions || getDefaultRoleConfig().admin.permissions)
        };
      });
      cfg.collectionRoleConfig[collection] = nextCollectionRoles;
      saveCfg(cfg);
      return res.json({
        ok: true,
        roleConfig: getVisibleRoleConfig(cfg, collection),
        allRoleConfig: getGlobalRoleConfig(cfg)
      });
    }
    if (!currentVisible[role]) return res.status(403).json({ error: '找不到目前身份組' });
    const nextGlobal = getGlobalRoleConfig(cfg);
    nextGlobal[role].label = incomingAll[role]?.label || incoming[role]?.label || nextGlobal[role].label;
    cfg.roleConfig = nextGlobal;
    saveCfg(cfg);
    return res.json({
      ok: true,
      roleConfig: getVisibleRoleConfig(cfg, collection),
      allRoleConfig: getGlobalRoleConfig(cfg)
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/ui-preferences', auth, (req, res) => {
  try {
    const cfg = readCfg();
    const allPrefs = getUserUiPrefs(cfg);
    const userId = req.authUser?.id || '';
    res.json({
      currentUser: req.authUser ? {
        id: req.authUser.id,
        username: req.authUser.username,
        role: req.authUser.role
      } : null,
      uiPreferences: allPrefs[userId] || {
        manageDiscOrderByCollection: {},
        galleryViewByCollection: {},
        gallerySortDirByCollection: {},
        gallerySortDir: 'asc'
      }
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/ui-preferences', auth, (req, res) => {
  try {
    const cfg = readCfg();
    const allPrefs = getUserUiPrefs(cfg);
    const userId = req.authUser?.id || '';
    if (!userId) return res.status(400).json({ error: '找不到目前登入帳號' });
    const incoming = req.body?.uiPreferences || {};
    const next = normalizeUserUiPrefs({ [userId]: { ...(allPrefs[userId] || {}), ...incoming } });
    allPrefs[userId] = next[userId] || {
      manageDiscOrderByCollection: {},
      galleryViewByCollection: {},
      gallerySortDirByCollection: {},
      gallerySortDir: 'asc'
    };
    cfg.userUiPrefs = allPrefs;
    saveCfg(cfg);
    res.json({ ok: true, uiPreferences: allPrefs[userId] });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/collections', (req, res) => {
  try {
    const cfg = readCfg({ validatePreviewShares: false });
    const role = getViewerRole(req);
    const collections = getCollectionsConfig(cfg)
      .filter(item => canAccessCollectionByRole(item.key, role, cfg))
      .map(item => ({
      key: item.key,
      label: item.label,
      mode: normalizeCollectionMode(item.mode),
      permission: normalizeItemPermission(item.permission)
    }));
    res.json({ collections });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/collections-config', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') {
      return res.status(403).json({ error: '你沒有權限管理資料夾頁籤' });
    }
    const cfg = readCfg();
    res.json({ collections: getCollectionsConfig(cfg) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/preview-share-links', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') {
      return res.status(403).json({ error: '只有站主可以管理公開連結' });
    }
    const cfg = readCfg();
    const collection = getC(req);
    return res.json({
      shares: listPreviewSharesForCollection(cfg, collection, req)
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/preview-share-links/:token/status', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') {
      return res.status(403).json({ error: '只有站主可以管理公開連結' });
    }
    const cfg = readCfg();
    const collection = getC(req);
    const share = getPreviewShareEntry(cfg, req.params.token);
    if (!share || share.collection !== collection) return res.status(404).json({ error: '找不到這筆公開連結' });
    cfg.previewShareLinks[share.token] = {
      ...(cfg.previewShareLinks[share.token] || {}),
      enabled: req.body?.enabled !== false
    };
    saveCfg(cfg);
    return res.json({
      ok: true,
      shares: listPreviewSharesForCollection(readCfg(), collection, req)
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.put('/api/preview-share-links/:token/password', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') {
      return res.status(403).json({ error: '只有站主可以管理公開連結' });
    }
    const cfg = readCfg();
    const collection = getC(req);
    const share = getPreviewShareEntry(cfg, req.params.token);
    if (!share || share.collection !== collection) return res.status(404).json({ error: '找不到這筆公開連結' });
    const password = String(req.body?.password || '');
    if (!password) return res.status(400).json({ error: '請輸入密碼' });
    cfg.previewShareLinks[share.token] = {
      ...(cfg.previewShareLinks[share.token] || {}),
      passwordHash: sha256(password)
    };
    saveCfg(cfg);
    return res.json({
      ok: true,
      shares: listPreviewSharesForCollection(readCfg(), collection, req)
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/preview-share-links/:token/password', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') {
      return res.status(403).json({ error: '只有站主可以管理公開連結' });
    }
    const cfg = readCfg();
    const collection = getC(req);
    const share = getPreviewShareEntry(cfg, req.params.token);
    if (!share || share.collection !== collection) return res.status(404).json({ error: '找不到這筆公開連結' });
    cfg.previewShareLinks[share.token] = {
      ...(cfg.previewShareLinks[share.token] || {}),
      passwordHash: ''
    };
    saveCfg(cfg);
    return res.json({
      ok: true,
      shares: listPreviewSharesForCollection(readCfg(), collection, req)
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/preview-share-links/:token', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') {
      return res.status(403).json({ error: '只有站主可以管理公開連結' });
    }
    const cfg = readCfg();
    const collection = getC(req);
    const share = getPreviewShareEntry(cfg, req.params.token);
    if (!share || share.collection !== collection) return res.status(404).json({ error: '找不到這筆公開連結' });
    delete cfg.previewShareLinks[share.token];
    saveCfg(cfg);
    return res.json({
      ok: true,
      shares: listPreviewSharesForCollection(readCfg(), collection, req)
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.put('/api/collections-config', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') {
      return res.status(403).json({ error: '你沒有權限管理資料夾頁籤' });
    }
    const cfg = readCfg();
    const incoming = Array.isArray(req.body?.collections) ? req.body.collections : [];
    const nextCollections = normalizeCollectionsConfig(incoming);
    if (!nextCollections.length) return res.status(400).json({ error: '至少需要保留一個資料庫頁籤' });
    if (!nextCollections.some(item => item.key === 'scenario')) return res.status(400).json({ error: '至少需要保留資料庫頁籤' });
    const currentCollections = getCollectionsConfig(cfg);
    const currentMap = new Map(currentCollections.map(item => [item.key, item]));
    const invalidModeChange = nextCollections.find(item => currentMap.has(item.key) && currentMap.get(item.key).mode !== item.mode);
    if (invalidModeChange) return res.status(400).json({ error: `資料庫「${invalidModeChange.label}」建立後不可變更模式` });
    const removedCollections = currentCollections
      .filter(item => item.key !== 'scenario' && !nextCollections.some(next => next.key === item.key))
      .map(item => item.key);
    cfg.collections = nextCollections;
    saveCfg(cfg);
    removedCollections.forEach(key => deleteCollectionStorage(key, { collections: currentCollections }));
    cleanupPreviewShareLinksInConfig();
    res.json({ ok: true, collections: cfg.collections });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 儲存前台設定（標題、副標題、頁尾）
app.put('/api/site', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') return res.status(403).json({ error: '只有站主可以編輯前台外觀' });
    const collection = getC(req);
    const cat = readCat(collection);
    cat.sc = req.body;
    saveCat(cat, collection);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/cfg-google', auth, (req, res) => {
  try {
    if (req.authUser?.role !== 'owner') return res.status(403).json({ error: '只有站主可以設定 Google Client ID' });
    const googleClientId = String(req.body?.googleClientId || '').trim();
    saveCfg({ googleClientId });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 上傳新項目 POST /api/upload/:itemId
app.put('/api/tags', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'editTags', collection)) return res.status(403).json({ error: '你沒有權限編輯標籤庫' });
    const cat = readCat(collection);
    cat.tags = normalizeCatalogQueryList(req.body.tags);
    if (Array.isArray(req.body.items)) {
      const tagMap = new Map(req.body.items.map(item => [item.id, Array.isArray(item.tags) ? item.tags : []]));
      cat.items = (cat.items || []).map(item => tagMap.has(item.id)
        ? { ...item, tags: tagMap.get(item.id) }
        : item);
    }
    cat.items = (cat.items || []).map(item => ({
      ...item,
      tags: sortCatalogLibraryValues(
        applyCatalogLibraryOperations(item.tags || [], req.body.operations),
        cat.tags
      )
    }));
    saveCat(cat, collection);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/categories', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'editCategories', collection)) return res.status(403).json({ error: '你沒有權限編輯類別庫' });
    const cat = readCat(collection);
    cat.categories = normalizeCatalogQueryList(req.body.categories);
    if (Array.isArray(req.body.items)) {
      const catMap = new Map(req.body.items.map(item => [
        item.id,
        Array.isArray(item.categories)
          ? item.categories.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean)
          : (typeof item.category === 'string' && item.category.trim() ? [item.category.trim()] : [])
      ]));
      cat.items = (cat.items || []).map(item => catMap.has(item.id)
        ? { ...item, categories: catMap.get(item.id), category: catMap.get(item.id)[0] || '' }
        : item);
    }
    cat.items = (cat.items || []).map(item => {
      const categories = sortCatalogLibraryValues(
        applyCatalogLibraryOperations(normalizeItemCategories(item), req.body.operations),
        cat.categories
      );
      return { ...item, categories, category: categories[0] || '' };
    });
    saveCat(cat, collection);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/upload/:itemId', auth,
  upload.fields([
    { name: 'previews', maxCount: 30 },
    { name: 'file',     maxCount: 1  },
    { name: 'files',    maxCount: 500 }
  ]),
  async (req, res) => {
    try {
      const collection = getC(req);
      if (!hasRolePermission(req.authUser, 'uploadItems', collection)) return res.status(403).json({ error: '你沒有權限使用上傳功能' });
      const id  = req.params.itemId;
      const prs = req.files?.previews || [];
      const relativePaths = Array.isArray(req.body?.['relativePaths[]'])
        ? req.body['relativePaths[]']
        : (Array.isArray(req.body?.relativePaths) ? req.body.relativePaths : (req.body?.['relativePaths[]'] ? [req.body['relativePaths[]']] : (req.body?.relativePaths ? [req.body.relativePaths] : [])));
      const dlFiles = [...(req.files?.files || []), ...(req.files?.file || [])].map((file, idx) => ({
        key: buildStoredKey(collection, id, file.filename),
        path: file.path,
        name: file.originalname,
        size: file.size,
        relativePath: relativePaths[idx] || file.originalname
      }));
      const previewKeys = prs.map(f => buildStoredKey(collection, id, f.filename));
      const subtitle = String(req.body.subtitle || req.body.translatedTitle || '').trim();
      const creator = String(req.body.creator || req.body.author || '').trim();
      const sourceUrl = String(req.body.sourceUrl || req.body.originalUrl || '').trim();
      const coverFocusX = Number.isFinite(Number(req.body.coverFocusX)) ? Math.max(0, Math.min(100, Number(req.body.coverFocusX))) : 50;
      const coverFocusY = Number.isFinite(Number(req.body.coverFocusY)) ? Math.max(0, Math.min(100, Number(req.body.coverFocusY))) : 50;
      const download = persistDownloadFiles(id, dlFiles, subtitle || req.body.title || 'download', collection);

      let tags = [];
      try { tags = JSON.parse(req.body.tags || '[]'); } catch {}
      let categories = [];
      try { categories = JSON.parse(req.body.categories || '[]'); } catch {}
      if (!Array.isArray(categories)) categories = [];
      categories = categories.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean);

      const item = {
        id,
        title:       req.body.title       || '',
        creator,
        author:      creator,
        subtitle,
        translatedTitle: subtitle,
        permission: normalizeItemPermission(req.body.permission),
        categories,
        category:    categories[0] || req.body.category || '',
        tags,
        description: req.body.description || '',
        sourceUrl,
        originalUrl: sourceUrl,
        coverFocusX,
        coverFocusY,
        coverKey:    previewKeys[0] || null,
        previewKeys,
        downloadKey: download.downloadKey,
        downloadName: download.downloadName,
        downloadFiles: download.downloadFiles,
        downloadUrl: download.downloadKey ? null : (req.body.downloadUrl || null),
        createdAt:   new Date().toISOString()
      };

      const derivedImageKeys = [...previewKeys, ...normalizeDownloadFiles({ downloadFiles: download.downloadFiles }).map(file => file.key)];
      await ensureThumbsForKeys(derivedImageKeys, { collection });
      enqueueLightboxPreviewsForKeys(derivedImageKeys, { collection });

      const cat = readCat(collection);
      cat.items.push(item);
      saveCat(cat, collection);
      res.json({ ok: true, item });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  }
);

// 編輯項目 metadata
app.put('/api/items/:id', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'editItemInfo', collection)) return res.status(403).json({ error: '你沒有權限編輯項目資訊' });
    const cat = readCat(collection);
    const it  = cat.items.find(i => i.id === req.params.id);
    if (!it) return res.status(404).json({ error: '項目不存在' });
    if (!canAccessItemByRole(it, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限修改這個項目' });

    const { title, creator, author, subtitle, translatedTitle, category, categories, tags, description, sourceUrl, originalUrl, permission, coverFocusX, coverFocusY } = req.body;
    const nextCategories = Array.isArray(categories)
      ? categories.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean)
      : (typeof category === 'string' && category.trim() ? [category.trim()] : it.categories || []);
    const nextCreator = String(creator || author || '').trim();
    const nextSubtitle = String(subtitle || translatedTitle || '').trim();
    const nextSourceUrl = String(sourceUrl || originalUrl || '').trim();
    const nextCoverFocusX = Number.isFinite(Number(coverFocusX)) ? Math.max(0, Math.min(100, Number(coverFocusX))) : (Number.isFinite(Number(it.coverFocusX)) ? Number(it.coverFocusX) : 50);
    const nextCoverFocusY = Number.isFinite(Number(coverFocusY)) ? Math.max(0, Math.min(100, Number(coverFocusY))) : (Number.isFinite(Number(it.coverFocusY)) ? Number(it.coverFocusY) : 50);
    Object.assign(it, {
      title,
      creator: nextCreator,
      author: nextCreator,
      subtitle: nextSubtitle,
      translatedTitle: nextSubtitle,
      permission: normalizeItemPermission(permission || it.permission),
      categories: nextCategories,
      category: nextCategories[0] || '',
      tags: tags || it.tags,
      description,
      sourceUrl: nextSourceUrl,
      originalUrl: nextSourceUrl,
      coverFocusX: nextCoverFocusX,
      coverFocusY: nextCoverFocusY
    });

    saveCat(cat, collection);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/items/:id/previews', auth, upload.array('previews', 30), async (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'editItemInfo', collection)) return res.status(403).json({ error: '你沒有權限編輯項目資訊' });
    const cat = readCat(collection);
    const it  = cat.items.find(i => i.id === req.params.id);
    if (!it) return res.status(404).json({ error: '項目不存在' });
    if (!canAccessItemByRole(it, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限修改這個項目' });

    let order = [];
    try { order = JSON.parse(req.body.order || '[]'); } catch {}
    if (!Array.isArray(order)) order = [];

    const newFiles = req.files || [];
    const newKeys = newFiles.map(f => buildStoredKey(collection, req.params.id, f.filename));
    const keptPreviewKeys = [];
    const keptPreviewUrls = [];
    const usedNewKeys = new Set();
    const downloadFileKeys = normalizeDownloadFiles(it).map(file => file.key).filter(Boolean);

    const allowedKeySet = new Set([...(it.previewKeys || []), it.coverKey, ...downloadFileKeys].filter(Boolean));
    const allowedUrlSet = new Set([...(it.previewUrls || []), it.coverUrl].filter(Boolean));

    order.forEach(entry => {
      if (!entry || typeof entry !== 'object') return;
      if (entry.type === 'key' && allowedKeySet.has(entry.value)) keptPreviewKeys.push(entry.value);
      if (entry.type === 'url' && allowedUrlSet.has(entry.value)) keptPreviewUrls.push(entry.value);
      if (entry.type === 'new') {
        const key = newKeys[Number(entry.value)];
        if (key) {
          keptPreviewKeys.push(key);
          usedNewKeys.add(key);
        }
      }
    });

    const removedKeys = (it.previewKeys || []).filter(key => !keptPreviewKeys.includes(key) && !downloadFileKeys.includes(key));
    removedKeys.forEach(removeStoredFile);
    newKeys.filter(key => !usedNewKeys.has(key)).forEach(removeStoredFile);

    it.previewKeys = keptPreviewKeys;
    it.previewUrls = keptPreviewUrls;
    it.coverKey = keptPreviewKeys[0] || null;
    it.coverUrl = it.coverKey ? null : (keptPreviewUrls[0] || null);

    await ensureThumbsForKeys(keptPreviewKeys, { collection });
    enqueueLightboxPreviewsForKeys(keptPreviewKeys, { collection });

    saveCat(cat, collection);
    cleanupPreviewShareLinksInConfig();
    res.json({ ok: true, item: it });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/items/:id/file/replace', auth, upload.single('file'), (req, res) => {
  const uploadedAbs = req.file?.path || '';
  let targetAbs = '';
  let backupAbs = '';
  let replacementInstalled = false;
  const removeUploadedTemp = () => {
    if (uploadedAbs && fs.existsSync(uploadedAbs)) fs.rmSync(uploadedAbs, { force: true });
  };
  const reject = (status, message) => {
    removeUploadedTemp();
    return res.status(status).json({ error: message });
  };

  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'editTxtAttachments', collection)) {
      return reject(403, '你沒有權限編輯附件檔案');
    }
    if (!req.file) return reject(400, '請選擇要更新的檔案');

    const cat = readCat(collection);
    const it = cat.items.find(item => item.id === req.params.id);
    if (!it) return reject(404, '項目不存在');
    if (!canAccessItemByRole(it, req.authUser?.role)) return reject(403, '你沒有權限修改這個項目');

    const targetKey = String(req.body?.targetKey || '').trim();
    const targetFile = normalizeDownloadFiles(it).find(file => file.key === targetKey);
    if (!targetFile) return reject(404, '找不到要更新的附件');

    const targetExt = path.extname(targetFile.name || targetFile.key || '').toLowerCase();
    const uploadedExt = path.extname(decodeUploadFilename(req.file.originalname || '')).toLowerCase();
    const replaceableExts = new Set(['.html', '.htm', '.doc', '.docx']);
    if (!replaceableExts.has(targetExt)) return reject(415, '只有 HTML、HTM、DOC 或 DOCX 附件可以使用更新功能');
    const targetFamily = ['.html', '.htm'].includes(targetExt) ? 'html' : targetExt;
    const uploadedFamily = ['.html', '.htm'].includes(uploadedExt) ? 'html' : uploadedExt;
    if (!replaceableExts.has(uploadedExt) || uploadedFamily !== targetFamily) {
      const expectedLabel = targetFamily === 'html' ? 'HTML 或 HTM' : targetExt.slice(1).toUpperCase();
      return reject(415, `請選擇 ${expectedLabel} 檔案`);
    }

    targetAbs = path.resolve(path.join(UPLOADS, targetFile.key));
    if (!isSubPath(targetAbs, path.resolve(UPLOADS))) return reject(400, '附件路徑不正確');
    if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isFile()) return reject(404, '找不到原始 HTML 附件');

    backupAbs = path.join(os.tmpdir(), `catalog-attachment-replace-${crypto.randomUUID()}.tmp`);
    fs.copyFileSync(targetAbs, backupAbs);
    try {
      fs.renameSync(uploadedAbs, targetAbs);
    } catch (renameError) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(renameError?.code)) throw renameError;
      fs.rmSync(targetAbs, { force: true });
      try {
        fs.renameSync(uploadedAbs, targetAbs);
      } catch (installError) {
        fs.copyFileSync(backupAbs, targetAbs);
        throw installError;
      }
    }
    replacementInstalled = true;

    const updatedSize = fs.statSync(targetAbs).size;
    it.downloadFiles = normalizeDownloadEntries(it).map(entry => {
      if (entry?.kind === 'folder' || entry?.key !== targetFile.key) return entry;
      return { ...entry, size: updatedSize };
    });
    saveCat(cat, collection);

    try {
      if (fs.existsSync(backupAbs)) fs.rmSync(backupAbs, { force: true });
    } catch (cleanupError) {
      console.warn('[attachment-replace] 無法清理暫存備份:', cleanupError?.message || cleanupError);
    }
    return res.json({
      ok: true,
      file: {
        key: targetFile.key,
        name: targetFile.name,
        relativePath: targetFile.relativePath,
        size: updatedSize
      },
      item: it
    });
  } catch (e) {
    if (replacementInstalled && targetAbs && backupAbs && fs.existsSync(backupAbs)) {
      try {
        if (fs.existsSync(targetAbs)) fs.rmSync(targetAbs, { force: true });
        fs.renameSync(backupAbs, targetAbs);
      } catch (restoreError) {
        console.error('[attachment-replace] 無法還原原始附件:', restoreError);
      }
    } else if (backupAbs && fs.existsSync(backupAbs)) {
      try {
        fs.rmSync(backupAbs, { force: true });
      } catch (cleanupError) {
        console.warn('[attachment-replace] 無法清理失敗操作的暫存備份:', cleanupError?.message || cleanupError);
      }
    }
    removeUploadedTemp();
    return res.status(500).json({ error: e.message });
  }
});

app.post('/api/items/:id/file', auth, upload.fields([
  { name: 'file',  maxCount: 1  },
  { name: 'files', maxCount: 500 }
]), async (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'editItemInfo', collection)) return res.status(403).json({ error: '你沒有權限編輯項目資訊' });
    const cat = readCat(collection);
    const it  = cat.items.find(i => i.id === req.params.id);
    if (!it) return res.status(404).json({ error: '項目不存在' });
    if (!canAccessItemByRole(it, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限修改這個項目' });
    let keptKeys = [];
    try { keptKeys = JSON.parse(req.body.keptKeys || '[]'); } catch {}
    if (!Array.isArray(keptKeys)) keptKeys = [];
    let order = [];
    try { order = JSON.parse(req.body.order || '[]'); } catch {}
    if (!Array.isArray(order)) order = [];
    const relativePaths = Array.isArray(req.body?.['relativePaths[]'])
      ? req.body['relativePaths[]']
      : (Array.isArray(req.body?.relativePaths) ? req.body.relativePaths : (req.body?.['relativePaths[]'] ? [req.body['relativePaths[]']] : (req.body?.relativePaths ? [req.body.relativePaths] : [])));

    const existingFiles = normalizeDownloadFiles(it);
    const uploadFiles = [...(req.files?.files || []), ...(req.files?.file || [])].map((file, idx) => ({
      key: buildStoredKey(collection, req.params.id, file.filename),
      path: file.path,
      name: file.originalname,
      size: file.size,
      relativePath: relativePaths[idx] || file.originalname
    }));
    const existingMap = new Map(existingFiles.map(file => [file.key, file]));
    let nextFiles = [];
    const normalizedOrder = order.map(entry => {
      if (!entry || typeof entry !== 'object') return null;
      if (entry.type === 'folder') {
        const relativePath = normalizeRelativePath(entry.value || entry.relativePath || '', '');
        return relativePath ? { type: 'folder', value: relativePath } : null;
      }
      return entry;
    }).filter(Boolean);

    if (normalizedOrder.length) {
      const usedExisting = new Set();
      const usedUploads = new Set();
      nextFiles = normalizedOrder.map(entry => {
        if (entry?.type === 'key' && typeof entry.value === 'string') {
          const file = existingMap.get(entry.value);
          if (!file || usedExisting.has(file.key)) return null;
          usedExisting.add(file.key);
          const nextRelativePath = typeof entry.relativePath === 'string' && entry.relativePath.trim()
            ? normalizeRelativePath(entry.relativePath, file.name || path.basename(file.key))
            : (file.relativePath || file.name || path.basename(file.key));
          const shouldMove = String(nextRelativePath).replace(/\\/g, '/') !== String(file.relativePath || file.name || '').replace(/\\/g, '/');
          return shouldMove
            ? { ...file, relativePath: nextRelativePath, path: path.join(UPLOADS, file.key) }
            : file;
        }
        if (entry?.type === 'folder') return null;
        if (entry?.type === 'new' && Number.isInteger(entry.value) && entry.value >= 0 && entry.value < uploadFiles.length) {
          if (usedUploads.has(entry.value)) return null;
          usedUploads.add(entry.value);
          return uploadFiles[entry.value];
        }
        return null;
      }).filter(Boolean);
      uploadFiles.forEach((file, idx) => {
        if (!usedUploads.has(idx)) nextFiles.push(file);
      });
    } else {
      const keptExisting = existingFiles.filter(file => keptKeys.includes(file.key));
      nextFiles = [...keptExisting, ...uploadFiles];
    }

    const keptKeySet = new Set(nextFiles.filter(file => existingMap.has(file.key)).map(file => file.key));
    const protectedPreviewKeys = new Set([
      it.coverKey,
      ...(Array.isArray(it.previewKeys) ? it.previewKeys : [])
    ].filter(Boolean));
    const removedExisting = existingFiles.filter(file => !keptKeySet.has(file.key));

    removedExisting.forEach(file => {
      if (!protectedPreviewKeys.has(file.key)) removeStoredFile(file.key);
    });
    if (it.downloadKey && !keptKeySet.has(it.downloadKey) && !protectedPreviewKeys.has(it.downloadKey)) {
      removeStoredFile(it.downloadKey);
    }

    const previousFileLocations = nextFiles.map(file => {
      const originalFile = existingMap.get(file?.key);
      return {
        fileKey: String(originalFile?.key || file?.key || '').trim(),
        relativePath: String(originalFile?.relativePath || originalFile?.name || file?.relativePath || file?.name || '').replace(/\\/g, '/').trim()
      };
    });
    // Capture the share registry while the old file paths still resolve. readCfg()
    // prunes broken shares, so reading it after the physical move would lose the
    // very entries that need to be remapped.
    const shareCfg = readCfg();
    const download = persistDownloadFiles(
      req.params.id,
      nextFiles,
      it.subtitle || it.translatedTitle || it.title || 'download',
      collection,
      { orderEntries: normalizedOrder }
    );
    it.downloadKey = download.downloadKey;
    it.downloadName = download.downloadName;
    it.downloadFiles = download.downloadFiles;
    it.downloadUrl = null;

    const derivedImageKeys = normalizeDownloadFiles({ downloadFiles: download.downloadFiles }).map(file => file.key);
    await ensureThumbsForKeys(derivedImageKeys, { collection });
    enqueueLightboxPreviewsForKeys(derivedImageKeys, { collection });

    saveCat(cat, collection);
    const persistedFiles = normalizeDownloadFiles({ downloadFiles: download.downloadFiles });
    const shareFileMoves = previousFileLocations.map((previous, index) => {
      const persisted = persistedFiles[index];
      if (!persisted) return null;
      const toFileKey = String(persisted.key || '').trim();
      const toRelativePath = String(persisted.relativePath || persisted.name || '').replace(/\\/g, '/').trim();
      if (previous.fileKey === toFileKey && previous.relativePath === toRelativePath) return null;
      return {
        fromFileKey: previous.fileKey,
        fromRelativePath: previous.relativePath,
        toFileKey,
        toRelativePath
      };
    }).filter(Boolean);
    if (remapPreviewShareFileLocations(shareCfg, collection, req.params.id, shareFileMoves)) writeJSON(CFG_FILE, shareCfg);
    if (remapTxtRefs(it, shareFileMoves)) saveCat(cat, collection);
    cleanupPreviewShareLinksInConfig(shareCfg);
    res.json({ ok: true, item: it });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/items/:id/file', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'editItemInfo', collection)) return res.status(403).json({ error: '你沒有權限編輯項目資訊' });
    const cat = readCat(collection);
    const it  = cat.items.find(i => i.id === req.params.id);
    if (!it) return res.status(404).json({ error: '項目不存在' });
    if (!canAccessItemByRole(it, req.authUser?.role)) return res.status(403).json({ error: '你沒有權限修改這個項目' });

    removeStoredFile(it.downloadKey);
    normalizeDownloadFiles(it).forEach(file => removeStoredFile(file.key));
    it.downloadKey = null;
    it.downloadName = null;
    it.downloadFiles = [];
    it.downloadUrl = null;

    saveCat(cat, collection);
    cleanupPreviewShareLinksInConfig();
    res.json({ ok: true, item: it });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 刪除項目（含上傳的檔案）
app.delete('/api/items/:id', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'deleteItems', collection)) return res.status(403).json({ error: '你沒有權限刪除項目' });
    const cat = readCat(collection);
    const idx = cat.items.findIndex(i => i.id === req.params.id);
    if (idx < 0) return res.status(404).json({ error: '項目不存在' });
    if (!canAccessItemByRole(cat.items[idx], req.authUser?.role)) return res.status(403).json({ error: '你沒有權限刪除這個項目' });

    const [removed] = cat.items.splice(idx, 1);
    saveCat(cat, collection);
    const trash = readTrash(collection);
    trash.unshift({
      ...removed,
      _deletedIndex: idx,
      _deletedAt: new Date().toISOString()
    });
    saveTrash(trash, collection);
    cleanupPreviewShareLinksInConfig();
    res.json({ ok: true, item: removed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/items/batch-delete', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'deleteItems', collection)) return res.status(403).json({ error: '你沒有權限刪除項目' });
    const ids = Array.isArray(req.body?.ids)
      ? [...new Set(req.body.ids.filter(id => typeof id === 'string' && id.trim()))]
      : [];
    if (!ids.length) return res.status(400).json({ error: '缺少要刪除的項目' });
    const cat = readCat(collection);
    const idSet = new Set(ids);
    const removed = [];

    cat.items = cat.items.filter((item, idx) => {
      if (!idSet.has(item.id)) return true;
      if (!canAccessItemByRole(item, req.authUser?.role)) return true;
      removed.push({ ...item, _deletedIndex: idx });
      return false;
    });

    if (!removed.length) return res.status(404).json({ error: '找不到可刪除的項目' });

    saveCat(cat, collection);
    const now = new Date().toISOString();
    const trash = readTrash(collection);
    trash.unshift(...removed.map(item => ({
      ...item,
      _deletedAt: now
    })));
    saveTrash(trash, collection);
    cleanupPreviewShareLinksInConfig();
    res.json({ ok: true, count: removed.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/trash', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'deleteItems', collection)) return res.status(403).json({ error: '你沒有權限查看回收桶' });
    const trash = readTrash(collection).filter(item => canAccessItemByRole(item, req.authUser?.role));
    res.json({ ok: true, trash });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/trash/restore', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'deleteItems', collection)) return res.status(403).json({ error: '你沒有權限復原項目' });
    const ids = Array.isArray(req.body?.ids)
      ? [...new Set(req.body.ids.filter(id => typeof id === 'string' && id.trim()))]
      : [];
    if (!ids.length) return res.status(400).json({ error: '缺少要復原的項目' });
    const trash = readTrash(collection);
    const idSet = new Set(ids);
    const restoreItems = [];
    const keepTrash = [];

    trash.forEach(item => {
      if (idSet.has(item.id) && canAccessItemByRole(item, req.authUser?.role)) restoreItems.push(item);
      else keepTrash.push(item);
    });

    if (!restoreItems.length) return res.status(404).json({ error: '找不到可復原的項目' });

    const cat = readCat(collection);
    const existingIds = new Set(cat.items.map(item => item.id));
    const keptDeletedIndexes = keepTrash
      .map(item => Number(item?._deletedIndex))
      .filter(idx => Number.isInteger(idx))
      .sort((a, b) => a - b);
    restoreItems
      .sort((a, b) => Number(a?._deletedIndex ?? Infinity) - Number(b?._deletedIndex ?? Infinity))
      .forEach(item => {
      const restored = { ...item };
      delete restored._deletedAt;
      const targetIdx = Number.isInteger(restored._deletedIndex) ? restored._deletedIndex : cat.items.length;
      const missingBefore = keptDeletedIndexes.filter(idx => idx < targetIdx).length;
      const adjustedIdx = targetIdx - missingBefore;
      delete restored._deletedIndex;
      if (!existingIds.has(restored.id)) {
        const insertIdx = Math.max(0, Math.min(cat.items.length, adjustedIdx));
        cat.items.splice(insertIdx, 0, restored);
        existingIds.add(restored.id);
      }
    });

    saveCat(cat, collection);
    saveTrash(keepTrash, collection);
    res.json({ ok: true, count: restoreItems.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/trash', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'deleteItems', collection)) return res.status(403).json({ error: '你沒有權限永久刪除項目' });
    const requestedIds = Array.isArray(req.body?.ids)
      ? [...new Set(req.body.ids.filter(id => typeof id === 'string' && id.trim()))]
      : null;
    const idSet = requestedIds ? new Set(requestedIds) : null;
    const trash = readTrash(collection);
    const purgeItems = [];
    const keepTrash = [];

    trash.forEach(item => {
      const match = !idSet || idSet.has(item.id);
      if (match && canAccessItemByRole(item, req.authUser?.role)) purgeItems.push(item);
      else keepTrash.push(item);
    });

    purgeItems.forEach(item => {
      const dir = collUploadDir(collection, item.id);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    saveTrash(keepTrash, collection);
    res.json({ ok: true, count: purgeItems.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 儲存排序
app.put('/api/order', auth, (req, res) => {
  try {
    const collection = getC(req);
    if (!hasRolePermission(req.authUser, 'editItemOrder', collection)) return res.status(403).json({ error: '你沒有權限編輯項目清單' });
    const cat = readCat(collection);
    const ids = req.body.ids;
    if (Array.isArray(ids)) {
      const map = new Map(cat.items.map(i => [i.id, i]));
      cat.items = ids.map(id => map.get(id)).filter(Boolean);
    }
    saveCat(cat, collection);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.use((err, req, res, next) => {
  if (!err) return next();
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_UNEXPECTED_FILE'
      ? '上傳檔案數量超出限制'
      : (err.code === 'LIMIT_FILE_SIZE' ? '單一檔案大小超出限制' : err.message);
    return res.status(400).json({ error: msg });
  }
  return res.status(500).json({ error: err.message || 'Upload failed' });
});

// ── 啟動 ──────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n✅  素材庫後端已啟動`);
  console.log(`    本機：http://localhost:${PORT}`);
  console.log(`    外部：http://<你的VM-IP>:${PORT}\n`);
  setTimeout(() => {
    try {
      const removed = pruneExpiredTextHistoryFiles();
      if (removed.length) console.log(`[text-history] 已自動清理 ${removed.length} 份逾期編輯記錄`);
    } catch (err) {
      console.warn('[text-history] cleanup failed:', err?.message || err);
    }
  }, 0);
  setInterval(() => {
    try {
      const removed = pruneExpiredTextHistoryFiles();
      if (removed.length) console.log(`[text-history] 已自動清理 ${removed.length} 份逾期編輯記錄`);
    } catch (err) {
      console.warn('[text-history] cleanup failed:', err?.message || err);
    }
  }, TEXT_HISTORY_SWEEP_INTERVAL_MS);
  setTimeout(() => {
    (async () => {
      try {
        for (const entry of getCollectionsConfig()) {
          await backfillThumbsForCollection(entry.key);
        }
      } catch (err) {
        console.warn('[thumb] backfill failed:', err?.message || err);
      }
    })();
  }, 0);
});
