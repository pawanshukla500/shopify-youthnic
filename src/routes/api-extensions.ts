import { Router, Request, Response } from 'express';
import {
  deleteExtension,
  fetchExtensionMetrics,
  getExtension,
  isExtensionKey,
  listExtensions,
  saveExtension,
  testExtension,
} from '../modules/extensions/extensions.service';
import logger from '../utils/logger';

const router = Router();

router.get('/', async (_req: Request, res: Response) => {
  try {
    const extensions = await listExtensions();
    res.json({ success: true, extensions });
  } catch (err: any) {
    logger.error('Failed to list extensions', { error: err.message });
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/:key', async (req: Request, res: Response) => {
  const { key } = req.params;
  if (!isExtensionKey(key)) {
    res.status(404).json({ success: false, error: 'Unknown extension.' });
    return;
  }
  try {
    const extension = await getExtension(key);
    res.json({ success: true, extension });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/:key', async (req: Request, res: Response) => {
  const { key } = req.params;
  if (!isExtensionKey(key)) {
    res.status(404).json({ success: false, error: 'Unknown extension.' });
    return;
  }
  try {
    const extension = await saveExtension(key, req.body || {});
    res.json({ success: true, extension });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/:key/test', async (req: Request, res: Response) => {
  const { key } = req.params;
  if (!isExtensionKey(key)) {
    res.status(404).json({ success: false, error: 'Unknown extension.' });
    return;
  }
  try {
    const extension = await testExtension(key);
    res.json({ success: extension.status === 'CONNECTED', extension });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/:key/metrics', async (req: Request, res: Response) => {
  const { key } = req.params;
  if (!isExtensionKey(key)) {
    res.status(404).json({ success: false, error: 'Unknown extension.' });
    return;
  }
  const days = Number(req.query.days) === 7 ? 7 : 30;
  try {
    const data = await fetchExtensionMetrics(key, days);
    res.json(data);
  } catch (err: any) {
    const msg = err?.response?.data?.error?.message || err.message || 'Failed to fetch metrics.';
    res.status(502).json({ success: false, error: msg });
  }
});

router.delete('/:key', async (req: Request, res: Response) => {
  const { key } = req.params;
  if (!isExtensionKey(key)) {
    res.status(404).json({ success: false, error: 'Unknown extension.' });
    return;
  }
  try {
    await deleteExtension(key);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
