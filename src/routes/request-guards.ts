import type { RequestHandler, RequestParamHandler } from 'express';
import logger from '../utils/logger';

/**
 * `:id` is a database id on every route but these: Shopify product ids and operator
 * ids are text, and the click-tracking link redirects by itself.
 */
export const databaseId: RequestParamHandler = (req, res, next, id) => {
  const textId = /^\/(products|settings\/users|communications\/track)\//.test(req.path);
  if (textId || (/^[1-9]\d*$/.test(id) && Number(id) <= 2_147_483_647)) return next();
  res.status(400).json({ error: 'Invalid id' });
};

/**
 * Routes answer a failure with the error's own message. A missing record becomes a 404,
 * and database messages (query text, server address) stay in the log.
 */
export const safeErrors: RequestHandler = (req, res, next) => {
  const send = res.json.bind(res);
  res.json = (body: any) => {
    const message: string = res.statusCode >= 400 && typeof body?.error === 'string' ? body.error : '';
    if (res.statusCode === 500 && /Record to \w+ not found|^Order\b.*\bnot found\b/i.test(message)) res.status(404);
    if (/prisma|database server/i.test(message)) {
      logger.error('Request failed', { method: req.method, path: req.baseUrl + req.path, error: message });
      body = { ...body, error: res.statusCode === 404 ? 'Record not found' : 'The database could not complete this request. Try again.' };
    }
    return send(body);
  };
  next();
};
