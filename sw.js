// 仅手动触发的离线缓存 Service Worker。
// 安装或普通浏览时不会自动缓存，只有在首页点击按钮后才写入本地缓存。
const CACHE_NAME = "rome-guide-offline-v1";
const META_PATH = "__rome_guide_meta__.json";
// 各页面当前版本的 SHA-256 短哈希与字节数，由 _build/sw_gen.py 在发布前自动写入。
const MANIFEST = {
  "index.html": {
    "hash": "7150179c6be13547",
    "bytes": 253709
  },
  "万神殿.html": {
    "hash": "e21fd547504373c2",
    "bytes": 6673532
  },
  "圣天使城堡.html": {
    "hash": "e820e6448ba24eb9",
    "bytes": 13182590
  },
  "梵蒂冈博物馆.html": {
    "hash": "bcd4f82ffa63cafe",
    "bytes": 726220
  }
};
const FILE_LIST = Object.keys(MANIFEST);

// 将逻辑文件名（如 "万神殿.html"）拼成当前作用域下的标准编码 URL，作为统一的缓存键。
function canonicalUrl(fileName) {
  return new URL(encodeURI(fileName), self.registration.scope).href;
}

// 返回元数据记录在 Cache Storage 中对应的虚拟 URL，用于保存各文件已缓存版本的哈希。
function metaUrl() {
  return new URL(META_PATH, self.registration.scope).href;
}

// 把请求 URL 解析为 MANIFEST 中的标准文件名；处理子路径、根路径 "/" 与中文 URL 编码。
// 若不是本站受管的四个 HTML 页面（例如 sw.js 或外部请求），返回 null 表示不拦截。
function resolveFileName(urlString) {
  const scopeUrl = new URL(self.registration.scope);
  const reqUrl = new URL(urlString);
  if (reqUrl.origin !== scopeUrl.origin) return null;
  let scopePath = scopeUrl.pathname;
  if (!scopePath.endsWith("/")) scopePath += "/";
  if (!reqUrl.pathname.startsWith(scopePath)) return null;
  let rel = reqUrl.pathname.slice(scopePath.length);
  try {
    rel = decodeURIComponent(rel);
  } catch (e) {
    return null;
  }
  if (rel === "" || rel === "index.html") return "index.html";
  if (Object.prototype.hasOwnProperty.call(MANIFEST, rel)) return rel;
  return null;
}

// 读取缓存中记录的已下载文件哈希表，用于和最新 MANIFEST 比对是否出现新版。
async function readMeta(cache) {
  const res = await cache.match(metaUrl());
  if (!res) return { hashes: {} };
  try {
    const data = await res.json();
    if (data && typeof data.hashes === "object" && data.hashes) return data;
  } catch (e) {}
  return { hashes: {} };
}

// 将更新后的文件哈希表写回缓存中的元数据条目。
async function writeMeta(cache, meta) {
  await cache.put(
    metaUrl(),
    new Response(JSON.stringify(meta), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    })
  );
}

// 汇总当前离线缓存状态：已缓存列表、缺失列表、有新版可更新列表，以及待下载字节数。
async function getStatus() {
  const hasCache = await caches.has(CACHE_NAME);
  const cachedFiles = [];
  const missingFiles = [];
  const changedFiles = [];
  let meta = { hashes: {} };

  if (hasCache) {
    const cache = await caches.open(CACHE_NAME);
    meta = await readMeta(cache);
    for (const file of FILE_LIST) {
      const hit = await cache.match(canonicalUrl(file));
      if (!hit) {
        missingFiles.push(file);
      } else {
        cachedFiles.push(file);
        if (meta.hashes[file] !== MANIFEST[file].hash) {
          changedFiles.push(file);
        }
      }
    }
  } else {
    for (const file of FILE_LIST) missingFiles.push(file);
  }

  let totalBytes = 0;
  let pendingBytes = 0;
  for (const file of FILE_LIST) totalBytes += MANIFEST[file].bytes;
  for (const file of missingFiles) pendingBytes += MANIFEST[file].bytes;
  for (const file of changedFiles) pendingBytes += MANIFEST[file].bytes;

  return {
    files: FILE_LIST,
    manifest: MANIFEST,
    cachedFiles,
    missingFiles,
    changedFiles,
    totalBytes,
    pendingBytes,
  };
}

// 手动下载并缓存单个页面：跳过 HTTP 缓存，先完整读完 arrayBuffer 确认下载成功后再替换旧缓存，
// 避免弱网中断时把用户原有的离线版本覆盖损坏。
async function cacheOne(file) {
  if (!Object.prototype.hasOwnProperty.call(MANIFEST, file)) {
    throw new Error("unknown file: " + file);
  }
  const url = canonicalUrl(file);
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error("HTTP " + res.status);
  }
  const buf = await res.arrayBuffer();
  if (!buf || buf.byteLength === 0) {
    throw new Error("empty response");
  }
  const cache = await caches.open(CACHE_NAME);
  await cache.put(
    url,
    new Response(buf, {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "text/html; charset=utf-8" },
    })
  );
  const meta = await readMeta(cache);
  meta.hashes[file] = MANIFEST[file].hash;
  await writeMeta(cache, meta);
  return { ok: true, file, bytes: buf.byteLength };
}

// 删除整个离线缓存仓库（包含所有已缓存页面和哈希元数据）。
async function clearAll() {
  await caches.delete(CACHE_NAME);
  return { ok: true };
}

// 安装阶段直接跳过等待，不做任何自动预缓存。
self.addEventListener("install", () => {
  self.skipWaiting();
});

// 激活阶段立即接管已打开的页面，且保留用户原有的离线缓存不被清空。
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// 拦截受管 HTML 的 GET 请求：命中离线缓存直接返回（缓存优先），未命中则直连网络且不自动写入缓存。
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const file = resolveFileName(event.request.url);
  if (!file) return;
  event.respondWith(
    (async () => {
      const hasCache = await caches.has(CACHE_NAME);
      if (hasCache) {
        const cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(canonicalUrl(file));
        if (hit) return hit;
      }
      return fetch(event.request);
    })()
  );
});

// 响应首页通过 MessageChannel 发来的控制指令：查询状态（STATUS）、缓存单页（CACHE_ONE）、清空缓存（CLEAR）。
self.addEventListener("message", (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];
  if (!port) return;
  event.waitUntil(
    (async () => {
      try {
        if (data.type === "STATUS") {
          port.postMessage({ ok: true, status: await getStatus() });
        } else if (data.type === "CACHE_ONE") {
          const result = await cacheOne(data.file);
          port.postMessage({ ok: true, result });
        } else if (data.type === "CLEAR") {
          await clearAll();
          port.postMessage({ ok: true });
        } else {
          port.postMessage({ ok: false, error: "unknown command" });
        }
      } catch (err) {
        port.postMessage({ ok: false, error: String(err && err.message ? err.message : err) });
      }
    })()
  );
});
