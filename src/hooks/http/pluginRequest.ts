import type {} from 'fastify';

/** Request-local marker set only after the Figma CORS hook validates a client token. */
export const figmaPluginAuthorization = Symbol('figmaPluginAuthorization');

declare module 'fastify' {
  interface FastifyRequest {
    [figmaPluginAuthorization]?: true;
  }
}
