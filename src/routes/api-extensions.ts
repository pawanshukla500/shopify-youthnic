import { Router, Request, Response } from 'express';
import {
  deleteExtension,
  fetchExtensionMetrics,
  getExtension,
  isExtensionKey,
  listExtensions,
  saveExtension,
  testExtension,
  createGoogleOAuthUrl,
  handleGoogleOAuthCallback,
} from '../modules/extensions/extensions.service';
import logger from '../utils/logger';
import { config } from '../config';

const router = Router();

// One-click Google connect (Ads + Search Console share one OAuth grant). Registered before /:key so "google" is not treated as an extension key.
router.get('/google/oauth/url', async (req: Request, res: Response) => {
  const key = String(req.query.key || 'google-ads');
  if (!isExtensionKey(key)) {
    res.status(404).json({ success: false, error: 'Unknown extension.' });
    return;
  }
  try {
    const { authUrl, redirectUri } = await createGoogleOAuthUrl(key);
    res.json({ success: true, authUrl, redirectUri });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/google/oauth/callback', async (req: Request, res: Response) => {
  const base = (config.appBaseUrl || '').replace(/\/+$/, '');
  const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const fallbackKey = state.startsWith('search-console.') ? 'search-console' : 'google-ads';
  if (oauthError) {
    res.redirect(302, `${base}/extensions/${fallbackKey}?google=error&reason=${encodeURIComponent(oauthError)}`);
    return;
  }
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  try {
    const { key } = await handleGoogleOAuthCallback(code, state);
    res.redirect(302, `${base}/extensions/${key}?google=connected`);
  } catch (err: any) {
    logger.warn('[Extensions] Google OAuth callback failed', { error: err.message });
    res.redirect(302, `${base}/extensions/${fallbackKey}?google=error&reason=${encodeURIComponent(err.message || 'OAuth failed')}`);
  }
});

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
