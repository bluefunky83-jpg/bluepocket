/**
 * 악보함 — Google Drive 폴더 목록 어댑터.
 *
 * 세 가지 모드:
 *  1) mock         : 샘플 트리(공개 미리보기 기본값). 실제 곡명은 넣지 않는다.
 *  2) apiKey       : Drive API v3 files.list + 브라우저에서 입력한 API 키.
 *                    (폴더가 "링크가 있는 모든 사용자 보기"면 키만으로 목록이 온다)
 *  3) appsScript   : Apps Script 웹앱(Code.gs)의 music.list 액션.
 *                    총무 구글 계정 권한으로 읽으므로 비공개 폴더도 된다.
 *
 * 어떤 모드에서도 저장소에 비밀키를 커밋하지 않는다. apiKey는 이 기기의
 * localStorage에만 있고, 화면에도 마스킹해서 보여 준다.
 */

const CACHE_KEY = 'bluepocket.driveCache.v1';
const CACHE_TTL_MS = 5 * 60 * 1000;

// 기본은 검수용 더미 폴더. 실제 밴드 폴더는 ID를 직접 넣는다.
export const DEFAULT_FOLDER_ID = '1yWdSBtbzhBEOx7MIdiwNtbceC_wYL2Ry';
export const REAL_BAND_FOLDER_ID = '1KpLorvLLL8Fot901JD7uTEuhFxxCmebB';

export function driveMode(settings) {
  if (settings.appsScriptUrl) return 'appsScript';
  if (settings.driveApiKey) return 'apiKey';
  return 'mock';
}

export function modeLabel(mode) {
  return {
    mock: '검수용 폴더',
    apiKey: '연결됨',
    appsScript: '연결됨',
  }[mode] || mode;
}

/**
 * 공유 폴더 링크/ID에서 폴더 ID만 뽑는다.
 *  - https://drive.google.com/drive/folders/<ID>?usp=sharing
 *  - https://drive.google.com/drive/u/0/folders/<ID>
 *  - https://drive.google.com/open?id=<ID>
 *  - 그냥 ID
 */
export function parseFolderId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    if (!/(^|\.)drive\.google\.com$/.test(url.hostname) && !/(^|\.)docs\.google\.com$/.test(url.hostname)) return null;
    const m = url.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,})/);
    if (m) return m[1];
    const id = url.searchParams.get('id');
    if (id && /^[A-Za-z0-9_-]{10,}$/.test(id)) return id;
  } catch (e) {
    return null;
  }
  return null;
}

function toNode(f) {
  const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
  return {
    id: f.id,
    name: f.name,
    type: isFolder ? 'folder' : 'file',
    mime: f.mimeType,
    size: f.size ? Number(f.size) : null,
    modified: (f.modifiedTime || '').slice(0, 10),
    real: true,
    downloadUrl: isFolder ? null : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(f.id)}`,
    viewUrl: isFolder
      ? `https://drive.google.com/drive/folders/${encodeURIComponent(f.id)}`
      : `https://drive.google.com/file/d/${encodeURIComponent(f.id)}/view`,
  };
}

function sortNodes(nodes) {
  return nodes.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name, 'ko');
  });
}

function cacheGet(key) {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const all = JSON.parse(raw);
    const hit = all[key];
    if (!hit) return null;
    if (Date.now() - hit.at > CACHE_TTL_MS) return null;
    return hit.list;
  } catch (e) { return null; }
}

function cacheSet(key, list) {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const all = raw ? JSON.parse(raw) : {};
    all[key] = { at: Date.now(), list };
    localStorage.setItem(CACHE_KEY, JSON.stringify(all));
  } catch (e) { /* 캐시 실패는 무시 */ }
}

export function clearCache() {
  try { localStorage.removeItem(CACHE_KEY); } catch (e) {}
}

async function listViaApiKey(folderId, apiKey) {
  const q = `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`;
  const params = new URLSearchParams({
    q,
    key: apiKey,
    pageSize: '200',
    orderBy: 'folder,name',
    fields: 'files(id,name,mimeType,size,modifiedTime),nextPageToken',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Drive API ${res.status}: ${body.slice(0, 180) || res.statusText}`);
  }
  const data = await res.json();
  return sortNodes((data.files || []).map(toNode));
}

async function listViaAppsScript(baseUrl, folderId) {
  const url = new URL(baseUrl);
  url.searchParams.set('action', 'music.list');
  url.searchParams.set('folderId', folderId);
  const res = await fetch(url.toString(), { method: 'GET', redirect: 'follow' });
  if (!res.ok) throw new Error(`Apps Script ${res.status}`);
  const data = await res.json();
  if (!data || data.ok === false) throw new Error((data && data.error) || 'Apps Script 응답 형식 오류');
  return sortNodes((data.files || []).map(toNode));
}

/**
 * @returns {Promise<{mode:string, source:string, notice:string|null, nodes:Array}>}
 */
export async function listFolder(folderId, settings, fallbackTree) {
  const mode = driveMode(settings);
  const fid = folderId || settings.driveFolderId || DEFAULT_FOLDER_ID;

  if (mode === 'mock') {
    return { mode, source: '샘플 트리', notice: '검수용 더미 드라이브 폴더입니다(실제 곡 아님). 파일을 누르면 실제로 내려받습니다. 실제 밴드 폴더는 관리 > 악보함 연결에서 Drive API 키 또는 Apps Script 주소를 넣으면 실시간으로 나옵니다.', nodes: fallbackChildren(fallbackTree) };
  }

  const cacheKey = `${mode}:${fid}`;
  const cached = cacheGet(cacheKey);
  if (cached) {
    return { mode, source: modeLabel(mode) + ' · 캐시', notice: null, nodes: cached };
  }

  try {
    const nodes = mode === 'apiKey'
      ? await listViaApiKey(fid, settings.driveApiKey)
      : await listViaAppsScript(settings.appsScriptUrl, fid);
    cacheSet(cacheKey, nodes);
    return { mode, source: modeLabel(mode), notice: null, nodes };
  } catch (e) {
    return {
      mode,
      source: modeLabel(mode) + ' · 실패',
      notice: `실시간 목록을 불러오지 못했습니다: ${e.message}. 샘플 목록을 대신 보여 줍니다.`,
      nodes: fallbackChildren(fallbackTree),
      failed: true,
    };
  }
}

function fallbackChildren(tree) {
  return sortNodes((tree && tree.children || []).map((c) => ({
    id: c.id,
    name: c.name,
    type: c.type,
    mime: c.mime || (c.type === 'folder' ? 'application/vnd.google-apps.folder' : ''),
    size: c.size || null,
    modified: c.modified || '',
    downloadUrl: c.type === 'folder' ? null : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(c.id)}`,
    viewUrl: '#',
    children: c.children || null,
    real: !!c.real,
    sample: !c.real,
  })));
}

/** 샘플 트리에서 하위 폴더의 자식 찾기 */
export function sampleChildren(tree, pathIds) {
  let node = tree;
  for (const id of pathIds) {
    const next = (node.children || []).find((c) => c.id === id);
    if (!next) return [];
    node = next;
  }
  return sortNodes((node.children || []).map((c) => ({
    id: c.id,
    name: c.name,
    type: c.type,
    mime: c.mime || (c.type === 'folder' ? 'application/vnd.google-apps.folder' : ''),
    size: c.size || null,
    modified: c.modified || '',
    downloadUrl: c.type === 'folder' ? null : `https://drive.google.com/uc?export=download&id=${encodeURIComponent(c.id)}`,
    viewUrl: `https://drive.google.com/drive/folders/${encodeURIComponent(c.id)}`,
    real: !!c.real,
    sample: !c.real,
  })));
}
