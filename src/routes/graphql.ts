import { Router, Request, Response } from 'express';
import { executeGraphql } from '../graphql/schema';
import logger from '../utils/logger';

const router = Router();

router.post('/', async (req: Request, res: Response): Promise<void> => {
  const { query, variables, operationName } = req.body || {};
  if (!query || typeof query !== 'string') {
    res.status(400).json({ errors: [{ message: 'GraphQL query string is required.' }] });
    return;
  }
  try {
    res.status(200).json(await executeGraphql({ query, variables, operationName }));
  } catch (error: any) {
    logger.error('GraphQL request failed', { error: error.message });
    res.status(500).json({ errors: [{ message: 'The query could not be run.' }] });
  }
});

export default router;
