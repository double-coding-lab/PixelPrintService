import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readCliIdentity } from './cliIdentity';
import { figmaPluginAuthorization } from './pluginRequest';

/** Figma UI has an opaque origin; authorization is bound to a verifier, never a Cookie. */
function pluginOrigin(request: FastifyRequest) {
  return (
    ['null', 'https://www.figma.com', 'https://figma.com'].includes(
      String(request.headers.origin),
    ) && request.headers.cookie === undefined
  );
}

const id = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const destinations = /^\/api\/d2c\/(?:teams|workspaces)$/;
const reads = [
  destinations,
  /^\/api\/d2c\/credentials\/model\/options$/,
  /^\/api\/d2c\/credentials\/(model|figma)\/status$/,
  new RegExp(`^/api/d2c/workspaces/${id}$`),
  new RegExp(`^/api/d2c/sessions/${id}(?:/timeline)?$`),
];
const writes = [
  destinations,
  /^\/api\/d2c\/workspaces\/cli$/,
  new RegExp(`^/api/d2c/workspaces/${id}/sessions$`),
];

function allowed(path: string, method: string) {
  return (method === 'GET' ? reads : method === 'POST' ? writes : []).some((r) => r.test(path));
}

/** Only the browser-authorized client token can use the cross-origin write exception. */
export function isAuthorizedFigmaRequest(request: FastifyRequest) {
  const token = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1];
  return (
    pluginOrigin(request) &&
    allowed(request.url.split('?')[0], request.method) &&
    Boolean(readCliIdentity(token))
  );
}

export function registerFigmaPluginCors(app: FastifyInstance) {
  app.addHook('onRequest', async (request, reply) => {
    if (!pluginOrigin(request)) return;
    const path = request.url.split('?')[0];
    const method =
      request.method === 'OPTIONS'
        ? String(request.headers['access-control-request-method'])
        : request.method;
    const login = method === 'POST' && /^\/api\/cli\/auth\/(start|poll)$/.test(path);
    if (!login && !allowed(path, method)) return;
    reply
      .header('Vary', 'Origin')
      .header('Access-Control-Allow-Origin', String(request.headers.origin))
      .header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      .header('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Requested-With')
      .header('Cache-Control', 'no-store');
    if (request.method === 'OPTIONS') return reply.code(204).send();
    if (!login && !isAuthorizedFigmaRequest(request))
      return reply.code(401).send({ success: false, message: '请先在浏览器授权插件' });
    if (!login) request[figmaPluginAuthorization] = true;
  });
}
