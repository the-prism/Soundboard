import { fileURLToPath } from 'node:url';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import type { Config } from '../config.js';
import { UserError, type Actor, type Soundboard } from '../soundboard.js';
import { SoundUploadError, SoundUploadTooLargeError, type SoundLibrary } from '../sounds.js';
import { setupAuth } from './auth.js';

/** The parts of the Soundboard the web panel uses. */
export type PanelBackend = Pick<
  Soundboard,
  'getState' | 'join' | 'leave' | 'play' | 'stop' | 'checkAccess' | 'on'
>;

const publicDir = fileURLToPath(new URL('../../public', import.meta.url));
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export async function startWebServer(
  soundboard: PanelBackend,
  sounds: Pick<SoundLibrary, 'uploadSound'>,
  config: Config,
) {
  const app = Fastify({ trustProxy: true });
  await app.register(fastifyCookie);
  if (config.enableFileUpload) {
    await app.register(fastifyMultipart, {
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0, parts: 1 },
    });
  }
  await app.register(fastifyWebsocket);
  await app.register(fastifyStatic, { root: publicDir });
  app.decorateRequest('user', null);

  const { currentUser, requireAuth } = setupAuth(app, config, (id) => soundboard.checkAccess(id));
  const actorOf = (request: FastifyRequest): Actor =>
    config.disableAuth || !request.user ? null : { id: request.user.id, name: request.user.name };

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof UserError) return reply.code(400).send({ error: error.message });
    if (error instanceof SoundUploadTooLargeError) return reply.code(413).send({ error: error.message });
    if (error instanceof SoundUploadError) return reply.code(400).send({ error: error.message });
    const errorCode = (error as { code?: string }).code;
    if (errorCode === 'FST_REQ_FILE_TOO_LARGE') {
      return reply.code(413).send({ error: 'The upload exceeds the 25 MB file limit.' });
    }
    if (errorCode === 'FST_FILES_LIMIT') {
      return reply.code(413).send({ error: 'Upload one sound file at a time.' });
    }
    const { statusCode, validation } = error as { statusCode?: number; validation?: unknown };
    if (validation || (statusCode && statusCode < 500)) {
      return reply.code(statusCode ?? 400).send({ error: 'Bad request' });
    }
    console.error('[web]', error);
    return reply.code(500).send({ error: 'Something went wrong. Check the bot logs.' });
  });

  // ------------------------------------------------------------------ API

  app.get('/api/me', async (request) => ({
    user: await currentUser(request),
    authDisabled: config.disableAuth,
    fileUploadEnabled: config.enableFileUpload,
  }));

  app.get('/api/state', { preValidation: requireAuth }, async (request) =>
    soundboard.getState(actorOf(request)),
  );

  const idBody = (field: string) => ({
    body: {
      type: 'object',
      required: [field],
      properties: { [field]: { type: 'string', minLength: 1, maxLength: 300 } },
    },
  });

  app.post<{ Body: { channelId: string } }>(
    '/api/join',
    { preValidation: requireAuth, schema: idBody('channelId') },
    async (request) => {
      await soundboard.join(request.body.channelId, actorOf(request));
      return { ok: true };
    },
  );

  app.post('/api/leave', { preValidation: requireAuth }, async (request) => {
    soundboard.leave(actorOf(request));
    return { ok: true };
  });

  app.post<{ Body: { soundId: string } }>(
    '/api/play',
    { preValidation: requireAuth, schema: idBody('soundId') },
    async (request) => {
      soundboard.play(request.body.soundId, actorOf(request));
      return { ok: true };
    },
  );

  app.post('/api/stop', { preValidation: requireAuth }, async (request) => {
    soundboard.stop(actorOf(request));
    return { ok: true };
  });

  if (config.enableFileUpload) {
    app.post('/api/sounds', { preValidation: requireAuth }, async (request) => {
      const file = await request.file();
      if (!file) throw new SoundUploadError('Choose an audio file to upload.');
      const sound = await sounds.uploadSound(file.filename, file.file);
      return { sound: { id: sound.id, name: sound.name, category: sound.category } };
    });
  }

  // ------------------------------------------------------------ live state

  // Each open panel gets the state pushed to it whenever something changes.
  const clients = new Map<WebSocket, Actor>();
  const sendState = (socket: WebSocket, actor: Actor) => {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify({ type: 'state', state: soundboard.getState(actor) }));
    }
  };

  app.get('/ws', { websocket: true, preValidation: requireAuth }, (socket, request) => {
    const actor = actorOf(request);
    clients.set(socket, actor);
    sendState(socket, actor);
    socket.on('close', () => clients.delete(socket));
  });

  // Several changes often happen at once (e.g. a voice channel filling up), so batch them.
  let pending: NodeJS.Timeout | undefined;
  soundboard.on('change', () => {
    pending ??= setTimeout(() => {
      pending = undefined;
      for (const [socket, actor] of clients) sendState(socket, actor);
    }, 50);
  });

  // Keep connections alive through proxies that close idle sockets.
  setInterval(() => {
    for (const socket of clients.keys()) socket.ping();
  }, 30_000).unref();

  await app.listen({ host: config.host, port: config.port });
  return app;
}
