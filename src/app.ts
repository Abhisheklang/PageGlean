import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { VERSION, type AppConfig } from './config.js';
import { ScrapeError } from './guard/errors.js';
import { ScrapeService } from './scrape/service.js';

const scrapeRequest = z.object({
  url: z
    .string({ required_error: 'Send a JSON body with a url field.' })
    .min(1, 'The url field is empty. Send a full web address.')
    .max(4096, 'The url is longer than 4096 characters. Send a shorter address.'),
});

export function createApp(config: AppConfig): express.Express {
  const app = express();
  const service = new ScrapeService(config);

  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  const publicDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'public',
  );
  app.use(express.static(publicDir, { index: 'index.html' }));

  app.get('/health', (_request, response) => {
    response.json({ ok: true, version: VERSION });
  });

  app.post('/api/scrape', async (request: Request, response: Response, next: NextFunction) => {
    try {
      const parsed = scrapeRequest.safeParse(request.body);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        throw new ScrapeError('INVALID_REQUEST', first?.message ?? 'The request body was not valid.');
      }
      const result = await service.scrape(parsed.data.url);
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (error instanceof ScrapeError) {
      response.status(error.httpStatus).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof SyntaxError) {
      response.status(400).json({
        error: { code: 'INVALID_REQUEST', message: 'The request body was not valid JSON. Send a JSON object with a url field.' },
      });
      return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    response.status(500).json({
      error: { code: 'INTERNAL', message: `Something went wrong inside PageGlean (${detail}). Try again, and if it keeps happening, check the server log.` },
    });
  });

  return app;
}
