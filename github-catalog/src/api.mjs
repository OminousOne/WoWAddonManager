import { createServer } from 'node:http';
import {
  catalogProjects, changesAfter, feedCursor, inReadSnapshot, isFlavor, isId, limits,
  normalizeQuery, readState, searchRows,
} from './store.mjs';

const CACHE = 'public, max-age=30, must-revalidate';
const entityTag = /(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/;
const entityTagList = new RegExp(`^\\s*${entityTag.source}(?:\\s*,\\s*${entityTag.source})*\\s*$`);
const routes = new Map([
  ['/healthz', []], ['/readyz', []], ['/v1/catalog', []],
  ['/v1/changes', ['since', 'limit']], ['/v1/search', ['q', 'flavor', 'limit', 'cursor']],
]);

class RequestError extends Error {
  constructor(status, code, headers) {
    super(code);
    Object.assign(this, { status, headers });
  }
}

function badRequest(code = 'invalid_query') {
  return new RequestError(400, code);
}

function resync() {
  return new RequestError(410, 'resync_required');
}

function send(response, status, body, headers = {}) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
  response.statusCode = status;
  if (status === 304) return response.end();
  const json = JSON.stringify(body);
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Content-Length', Buffer.byteLength(json));
  response.end(json);
}

function requestRoute(request) {
  const target = request.url;
  if (!target.startsWith('/') || target.startsWith('//') || /[^\x21-\x7e]|[#\\]/.test(target)) throw badRequest('invalid_target');
  if (target.length > 2_048) throw new RequestError(414, 'target_too_long');
  const separator = target.indexOf('?');
  const route = separator === -1 ? target : target.slice(0, separator);
  const allowed = routes.get(route);
  if (!allowed) throw new RequestError(404, 'not_found');
  const params = new Map();
  if (separator === -1 || separator === target.length - 1) return { route, params };
  for (const part of target.slice(separator + 1).split('&')) {
    const equals = part.indexOf('=');
    if (equals < 1) throw badRequest();
    let name, value;
    try {
      name = decodeURIComponent(part.slice(0, equals).replace(/\+/g, ' '));
      value = decodeURIComponent(part.slice(equals + 1).replace(/\+/g, ' '));
    } catch { throw badRequest(); }
    if (!allowed.includes(name) || params.has(name)) throw badRequest();
    params.set(name, value);
  }
  return { route, params };
}

function pageLimit(params) {
  if (!params.has('limit')) return 20;
  const raw = params.get('limit');
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > limits.page || String(limit) !== raw) throw badRequest();
  return limit;
}

function unpackCursor(raw, kind, length) {
  if (!raw || raw.length > 1_024 || !/^[a-z0-9_-]+$/i.test(raw)) throw badRequest('invalid_cursor');
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  if (Buffer.from(decoded).toString('base64url') !== raw) throw badRequest('invalid_cursor');
  let cursor;
  try { cursor = JSON.parse(decoded); } catch { throw badRequest('invalid_cursor'); }
  if (!Array.isArray(cursor) || cursor.length !== length || cursor[0] !== 1 || cursor[1] !== kind ||
      typeof cursor[2] !== 'string' || cursor[2].length !== 36 ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(cursor[2]) ||
      !Number.isSafeInteger(cursor[3]) || cursor[3] < 0) {
    throw badRequest('invalid_cursor');
  }
  return cursor;
}

function changesRequest(params) {
  return { since: unpackCursor(params.get('since'), 'c', 4), limit: pageLimit(params) };
}

function searchRequest(params) {
  const raw = params.get('q') ?? '';
  if (Buffer.byteLength(raw) > limits.queryBytes || /[\x00-\x1f\x7f]/.test(raw)) throw badRequest();
  const q = normalizeQuery(raw);
  if (Buffer.byteLength(q) > limits.queryBytes) throw badRequest();
  const flavor = params.get('flavor') ?? null;
  if (flavor !== null && !isFlavor(flavor)) throw badRequest();
  const cursor = params.has('cursor') ? unpackCursor(params.get('cursor'), 's', 8) : null;
  if (cursor) {
    const [, , , , cursorQuery, cursorFlavor, rank, projectId] = cursor;
    if (cursorQuery !== q || cursorFlavor !== flavor || !Number.isInteger(rank) || rank < 0 || rank > 3 || !isId(projectId)) {
      throw badRequest('invalid_cursor');
    }
  }
  return { q, flavor, cursor, limit: pageLimit(params) };
}

function matchesEtag(value, etag) {
  // Quoted entity-tags may themselves contain commas. Compare weakly for GET.
  if (value?.trim() === '*') return true;
  if (!value || !entityTagList.test(value)) return false;
  return value.match(new RegExp(entityTag.source, 'g')).some((tag) => tag.replace(/^W\//, '') === etag);
}

function catalogResponse(db, state, request) {
  const etag = `"catalog-v1-${state.epoch}-${state.revision}"`;
  const headers = { ETag: etag, 'Cache-Control': CACHE };
  if (matchesEtag(request.headers['if-none-match'], etag)) return [304, undefined, headers];
  return [200, { projects: catalogProjects(db), cursor: feedCursor(state) }, headers];
}

function changesResponse(db, state, { since, limit }) {
  const [, , epoch, revision] = since;
  if (epoch !== state.epoch || revision > state.revision || revision < state.revision - limits.history) throw resync();
  const rows = changesAfter(db, revision, limit + 1);
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  const cursor = hasMore ? feedCursor({ epoch, revision: rows.at(-1).revision }) : feedCursor(state);
  const changes = rows.map(({ id, type, json }) => type === 'upsert' ? { type, project: JSON.parse(json) } : { type, id });
  return [200, { changes, cursor, hasMore }];
}

function searchResponse(db, state, { q, flavor, cursor, limit }) {
  if (cursor && (cursor[2] !== state.epoch || cursor[3] !== state.revision)) throw resync();
  const rows = searchRows(db, q, flavor, cursor?.[6] ?? -1, cursor?.[7] ?? '', limit + 1);
  let nextCursor = null;
  if (rows.length > limit) {
    rows.pop();
    const { id, rank } = rows.at(-1);
    nextCursor = Buffer.from(JSON.stringify([1, 's', state.epoch, state.revision, q, flavor, rank, id])).toString('base64url');
  }
  return [200, { projects: rows.map(({ json }) => JSON.parse(json)), nextCursor }];
}

export function createApi(db) {
  const server = createServer({
    maxHeaderSize: 8 * 1024,
    headersTimeout: 5_000,
    requestTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
  }, (request, response) => {
    try {
      if (request.method !== 'GET') throw new RequestError(405, 'method_not_allowed', { Allow: 'GET', Connection: 'close' });
      const headers = request.headers;
      if (headers['transfer-encoding'] !== undefined || headers['content-type'] !== undefined ||
          headers['content-encoding'] !== undefined || (headers['content-length'] !== undefined && headers['content-length'] !== '0')) {
        throw new RequestError(400, 'content_not_allowed', { Connection: 'close' });
      }
      const { route, params } = requestRoute(request);
      if (route === '/healthz') return send(response, 200, { status: 'ok' });
      if (route === '/readyz') {
        let ready = false;
        try { ready = !!readState(db).ready; } catch { /* DB unavailable; liveness is independent. */ }
        return ready ? send(response, 200, { status: 'ready' }) : send(response, 503, { status: 'not_ready' });
      }
      const args = route === '/v1/changes' ? changesRequest(params) : route === '/v1/search' ? searchRequest(params) : undefined;
      const result = inReadSnapshot(db, () => {
        const state = readState(db);
        if (!state.ready) throw new RequestError(503, 'not_ready');
        if (route === '/v1/catalog') return catalogResponse(db, state, request);
        if (route === '/v1/changes') return changesResponse(db, state, args);
        return searchResponse(db, state, args);
      });
      return send(response, ...result);
    } catch (error) {
      if (error instanceof RequestError) return send(response, error.status, { error: error.message }, error.headers);
      if (error.errcode === 5 || error.errcode === 6) return send(response, 503, { error: 'service_unavailable' });
      return send(response, 500, { error: 'internal_error' });
    }
  });
  const rejectExpectation = (_request, response) => send(response, 417, { error: 'content_not_allowed' }, { Connection: 'close' });
  server.on('checkContinue', rejectExpectation);
  server.on('checkExpectation', rejectExpectation);
  return server;
}
