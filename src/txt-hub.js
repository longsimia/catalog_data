'use strict';

// TXT 集中頁的資料存在項目的 ockit-site/data.js：window.txtHub = {...};
// 只當成 JSON 讀取，不執行其中的程式。
const PREFIX = 'window.txtHub = ';

function parseHubData(text) {
  const raw = String(text || '').trim();
  if (!raw.startsWith(PREFIX)) return null;
  try {
    const data = JSON.parse(raw.slice(PREFIX.length).replace(/;$/, ''));
    return data && Array.isArray(data.db?.main?.tabs) ? data : null;
  } catch { return null; }
}

const isTextLine = block => block?.type === 'p' && !!block.html;
const isHubFile = block => block?.type === 'txt' || block?.type === 'html';
function safeHubUrl(value) {
  try { const url = new URL(String(value || '').trim()); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''; }
  catch { return ''; }
}

// 訪客看不到未公開的 TXT，也看不到緊接在下方的說明文字（規則與編輯器的預覽相同）。
function visibleBlocks(list, shared, seen) {
  const result = [];
  if (!Array.isArray(list)) return result;
  for (let i = 0; i < list.length; i++) {
    const block = list[i];
    if (!block || typeof block !== 'object') continue;
    if (isHubFile(block) && !shared.has(block.ref)) {
      while (i + 1 < list.length && isTextLine(list[i + 1])) i++;
      continue;
    }
    if (isHubFile(block)) seen.txts.add(block.ref);
    if (block.type === 'hub') seen.hubs.push(block.ref);
    for (const tag of Array.isArray(block.tags) ? block.tags : []) seen.tags.add(tag);
    const copy = { ...block };
    if (Array.isArray(block.kids)) copy.kids = visibleBlocks(block.kids, shared, seen);
    if (Array.isArray(block.cols)) copy.cols = block.cols.map(col => visibleBlocks(col, shared, seen));
    result.push(copy);
  }
  return result;
}

// shared：Map<TXT 編號, { locked }>。公開狀態以開啟當下為準，不寫死在存檔裡。
function publicHubData(data, shared) {
  const seen = { txts: new Set(), hubs: ['main'], tags: new Set() };
  const db = {};
  for (let i = 0; i < seen.hubs.length; i++) {
    const id = seen.hubs[i];
    if (Object.hasOwn(db, id) || !Object.hasOwn(data.db, id)) continue;
    const page = data.db[id];
    db[id] = {
      ...page,
      tabs: (Array.isArray(page.tabs) ? page.tabs : [])
        .map(tab => ({ ...tab, blocks: visibleBlocks(tab.blocks, shared, seen) }))
    };
  }
  db.main.tags = (Array.isArray(db.main.tags) ? db.main.tags : []).filter(tag => seen.tags.has(tag?.name));
  const content = JSON.stringify(db);
  const assets = {};
  for (const [id, asset] of Object.entries(data.assets || {})) {
    if (content.includes(JSON.stringify(id))) assets[id] = { path: asset.path, previewPath: asset.previewPath, name: asset.name, kind: asset.kind };
  }
  const txts = {};
  for (const id of seen.txts) txts[id] = { locked: !!shared.get(id).locked, kind: shared.get(id).kind || 'txt' };
  return { db, assets, txts };
}

function publicHubLinks(data) {
  const links = Object.create(null);
  const walk = list => { for (const block of Array.isArray(list) ? list : []) {
    if (!block || typeof block !== 'object') continue;
    const url = block.type === 'url' && safeHubUrl(block.url);
    if (url && typeof block.id === 'string' && block.id) links[block.id] = url;
    walk(block.kids); for (const col of Array.isArray(block.cols) ? block.cols : []) walk(col);
  } };
  for (const page of Object.values(data.db || {})) for (const tab of page.tabs || []) walk(tab.blocks);
  return links;
}

function serializeHubData(data) {
  return PREFIX + JSON.stringify(data).replace(/</g, '\\u003c') + ';\n';
}

module.exports = { parseHubData, publicHubData, serializeHubData, publicHubLinks, safeHubUrl };
