import { PostMessageBodySchema } from '@jarvis/shared';
import type { FastifyPluginAsync } from 'fastify';
import type { Application } from '../../../application/index.js';
import { parse } from '../parse.js';

interface IdParams {
  id: string;
}

/** SLK-01, SLK-02, ADM-01: the chat's threads and the owner's messages. */
export function threadRoutes(app: Application): FastifyPluginAsync {
  return async (http) => {
    http.get('/providers', () => app.getProviders.execute());

    http.get('/threads', () => app.getThreads.execute());

    http.get<{ Params: IdParams }>('/threads/:id', (request) =>
      app.getThread.execute(request.params.id),
    );

    http.post('/threads', async (request, reply) => {
      const { text, attachmentIds, provider } = parse(PostMessageBodySchema, request.body);
      const posted = await app.postOwnerMessage.execute({
        text,
        attachmentIds,
        ...(provider === undefined ? {} : { provider }),
      });
      const thread = await app.getThread.execute(posted.threadId);
      return reply.code(201).send(thread);
    });

    http.post<{ Params: IdParams }>('/threads/:id/messages', async (request, reply) => {
      const { text, attachmentIds, provider } = parse(PostMessageBodySchema, request.body);
      // A message for an unknown thread is a 404, not a foreign-key failure.
      await app.getThread.execute(request.params.id);
      await app.postOwnerMessage.execute({
        threadId: request.params.id,
        text,
        attachmentIds,
        ...(provider === undefined ? {} : { provider }),
      });
      return reply.code(204).send();
    });

    // Archiving only hides a thread from the list; its task and runs go on as they are.
    http.post<{ Params: IdParams }>('/threads/:id/archive', async (request, reply) => {
      await app.archiveThread.execute({ threadId: request.params.id, archived: true });
      return reply.code(204).send();
    });

    http.post<{ Params: IdParams }>('/threads/:id/unarchive', async (request, reply) => {
      await app.archiveThread.execute({ threadId: request.params.id, archived: false });
      return reply.code(204).send();
    });

    // One message of a thread, for good; 409 while it is a card the owner has not answered.
    http.delete<{ Params: IdParams & { messageId: string } }>(
      '/threads/:id/messages/:messageId',
      async (request, reply) => {
        await app.deleteMessage.execute({
          threadId: request.params.id,
          messageId: request.params.messageId,
        });
        return reply.code(204).send();
      },
    );

    // Permanent: the thread, its tasks, runs and messages. 409 while a task or run is still going.
    http.delete<{ Params: IdParams }>('/threads/:id', async (request, reply) => {
      await app.deleteThread.execute(request.params.id);
      return reply.code(204).send();
    });

    // "Send now": a message waiting for a task's worker goes to the thread's dispatcher instead.
    http.post<{ Params: IdParams }>('/messages/:id/send-now', async (request, reply) => {
      await app.sendNow.execute(request.params.id);
      return reply.code(204).send();
    });
  };
}
