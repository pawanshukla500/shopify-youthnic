import { Router, Request, Response } from 'express';
import { executeGraphql } from '../graphql/schema';

const router = Router();

router.post('/', async (req: Request, res: Response): Promise<void> => {
  const { query, variables, operationName } = req.body || {};
  if (!query || typeof query !== 'string') {
    res.status(400).json({ errors: [{ message: 'GraphQL query string is required.' }] });
    return;
  }
  const result = await executeGraphql({ query, variables, operationName });
  res.status(200).json(result);
});

export default router;
