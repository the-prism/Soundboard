import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { AccessCheck } from '../soundboard.js';

export interface SessionUser {
  id: string;
  name: string;
  avatarUrl: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

interface Session {
  user: SessionUser;
  expiresAt: number;
  checkedAt: number;
}

const SESSION_COOKIE = 'sb_session';
const STATE_COOKIE = 'sb_oauth_state';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How often to re-check that a logged-in person is still in the server / has the role. */
const RECHECK_MS = 10 * 60 * 1000;
const DISCORD_API = 'https://discord.com/api/v10';

/** Used for every request when DISABLE_AUTH=true. */
const LOCAL_USER: SessionUser = { id: 'local', name: 'Web panel', avatarUrl: null };

/**
 * "Log in with Discord" (OAuth2, scope `identify`). After login the bot checks that the
 * person is a member of the server (and has ALLOWED_ROLE_ID, if set).
 *
 * Sessions live in memory: restarting the bot logs everyone out, and logging back in
 * is one click because Discord remembers the approval.
 */
export function setupAuth(
  app: FastifyInstance,
  config: Config,
  checkAccess: (userId: string) => Promise<AccessCheck>,
) {
  const sessions = new Map<string, Session>();
  const redirectUri = `${config.publicUrl}/auth/callback`;
  const cookieOptions = {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.publicUrl.startsWith('https://'),
  };

  setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) if (session.expiresAt < now) sessions.delete(id);
  }, 60 * 60 * 1000).unref();

  async function currentUser(request: FastifyRequest): Promise<SessionUser | null> {
    if (config.disableAuth) return LOCAL_USER;

    const id = request.cookies[SESSION_COOKIE];
    const session = id ? sessions.get(id) : undefined;
    if (!id || !session) return null;
    if (session.expiresAt < Date.now()) {
      sessions.delete(id);
      return null;
    }
    if (Date.now() - session.checkedAt > RECHECK_MS) {
      const access = await checkAccess(session.user.id);
      if (!access.ok) {
        sessions.delete(id);
        return null;
      }
      session.user.name = access.displayName;
      session.checkedAt = Date.now();
    }
    return session.user;
  }

  /** Route hook: rejects the request with 401 unless someone is logged in. */
  async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
    request.user = await currentUser(request);
    if (!request.user) return reply.code(401).send({ error: 'Not logged in' });
  }

  app.get('/auth/login', async (_request, reply) => {
    if (config.disableAuth) return reply.redirect('/');
    const state = randomBytes(16).toString('hex');
    reply.setCookie(STATE_COOKIE, state, { ...cookieOptions, maxAge: 10 * 60 });
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'identify',
      state,
      prompt: 'none',
    });
    return reply.redirect(`https://discord.com/oauth2/authorize?${params}`);
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    '/auth/callback',
    async (request, reply) => {
      const { code, state, error } = request.query;
      const expectedState = request.cookies[STATE_COOKIE];
      reply.clearCookie(STATE_COOKIE, { path: '/' });

      if (error) return reply.redirect('/?login=cancelled');
      if (!code || !state || state !== expectedState) return reply.redirect('/?login=failed');

      try {
        const discordUser = await fetchDiscordUser(code);
        const access = await checkAccess(discordUser.id);
        if (!access.ok) return reply.redirect(`/?login=${access.reason}`);

        const sessionId = randomBytes(32).toString('base64url');
        sessions.set(sessionId, {
          user: {
            id: discordUser.id,
            name: access.displayName,
            avatarUrl: discordUser.avatar
              ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png?size=64`
              : null,
          },
          expiresAt: Date.now() + SESSION_TTL_MS,
          checkedAt: Date.now(),
        });
        reply.setCookie(SESSION_COOKIE, sessionId, { ...cookieOptions, maxAge: SESSION_TTL_MS / 1000 });
        return reply.redirect('/');
      } catch (err) {
        console.error('[web] login failed:', (err as Error).message);
        return reply.redirect('/?login=failed');
      }
    },
  );

  app.post('/auth/logout', async (request, reply) => {
    const id = request.cookies[SESSION_COOKIE];
    if (id) sessions.delete(id);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  async function fetchDiscordUser(code: string) {
    const tokenResponse = await fetch(`${DISCORD_API}/oauth2/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
    });
    if (!tokenResponse.ok) {
      throw new Error(`token exchange returned ${tokenResponse.status}: ${await tokenResponse.text()}`);
    }
    const { access_token } = (await tokenResponse.json()) as { access_token: string };

    const userResponse = await fetch(`${DISCORD_API}/users/@me`, {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    if (!userResponse.ok) throw new Error(`/users/@me returned ${userResponse.status}`);
    return (await userResponse.json()) as { id: string; username: string; avatar: string | null };
  }

  return { currentUser, requireAuth };
}
