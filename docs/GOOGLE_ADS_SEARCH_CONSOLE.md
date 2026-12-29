# Google Ads + Search Console — how to connect

Both live in **Extensions** in the OMS sidebar: `/extensions/google-ads` and `/extensions/search-console`.
Backend: `src/modules/extensions/extensions.service.ts`, routes: `src/routes/api-extensions.ts` (auth-gated, OAuth callback is public but protected by a single-use DB state).
Credentials are stored encrypted (AES-256-GCM) in the `Setting` table as `ext_config_google-ads` / `ext_config_search-console`. Set `EXTENSIONS_ENCRYPTION_KEY` in `.env` (see `.env.example`); never paste real tokens into this repo. Production does not get it yet: `deploy.yml` does not pass it, so credentials there are encrypted with `GMAIL_CLIENT_SECRET`.

## One-time Google Cloud setup (serves both)

1. [Google Cloud Console](https://console.cloud.google.com) → create/select a project.
2. **APIs & Services → Library**: enable **Google Ads API** and **Google Search Console API**.
3. **OAuth consent screen**: External, app name `Youthnic OMS`, then **Publish app** (status *In production*). Left in *Testing*, Google expires the refresh token after 7 days. Until Google verifies the app, sign-in shows an "unverified app" warning; continue through **Advanced**. (If a Google Workspace owns both the project and the sign-in account, choose *Internal* instead.)
4. **Credentials → Create OAuth client ID (Web application)** and add this **Authorized redirect URI**:
   `https://shopify.youthnic.shop/api/extensions/google/oauth/callback`
   (locally: `http://localhost:3000/api/extensions/google/oauth/callback` — must match `APP_BASE_URL` exactly).
5. Copy the **Client ID** (`….apps.googleusercontent.com`) and **Client Secret** (`GOCSPX-…`).

## Connect in the OMS (recommended: one-click)

1. Open `/extensions/google-ads`, paste **Client ID** + **Client Secret**, click **Save credentials**.
2. Click **Connect with Google** and sign in with the account that owns the Ads account and the Search Console property. One grant covers both scopes (`adwords` + `webmasters.readonly`) and fills the refresh token on **both** Google extensions.
3. Google Ads only: paste **Customer ID** (10 digits, dashes are stripped) and **Developer Token** (Google Ads → Tools → API Center). Add **Manager (MCC) ID** only if you access the account through a manager account. Save again.
   - A test-level Developer Token works only on test accounts. Apply for **Basic access** in the API Center for the live account, or Test connection will fail.
4. Search Console: open `/extensions/search-console` and paste the **exact Property URL** — `sc-domain:youthnic.com` for a Domain property or `https://youthnic.com/` for a URL-prefix property. The connected Google account needs at least Restricted viewer access to that property.
5. Click **Test connection** on each page. Google Ads verifies the customer is in your accessible list and reads its real name/currency; Search Console verifies the property appears in your site list.

Manual fallback: you can still paste a refresh token (`1//0g…`, generated with `access_type=offline&prompt=consent` for both scopes) into the form instead of using Connect with Google.

## What you see

- **Google Ads**: spend, impressions, clicks, CTR, conversions, conversion value and ROAS, top 20 campaigns by spend, 7/30-day window. Uses Google Ads API **v26** (v18 was sunset; bump the version constant yearly — sunset schedule: developers.google.com/google-ads/api/docs/sunset-dates).
- **Search Console**: total clicks/impressions/CTR/average position from a dimension-less totals query (not just the top queries) plus the top 25 queries. Data lags ~3 days, so the window is shifted back 3 days.

## Troubleshooting

| Error | Fix |
|---|---|
| `Authenticated account cannot access Google Ads customer …` | Wrong Customer ID, or add the MCC Manager ID. |
| Developer-token / quota errors | Token is still test-level; apply for Basic access. |
| `Authenticated account cannot access "<property>"` | Property string does not match exactly, or the connected account lacks access. |
| `Google did not return a refresh token` | Revoke the app at myaccount.google.com → Security → Third-party access, then Connect again. |
| Metrics show `—` after a Gmail secret rotation | `EXTENSIONS_ENCRYPTION_KEY` was unset and fell back to the Gmail secret; set it and re-save credentials. |

## Still to improve (backlog)

- Daily cron snapshot of Ads/GSC metrics into Prisma + blended ROAS (spend vs Shopify revenue, excluding exchange replacements) on Analytics/Dashboard. Today metrics are fetched live on page view.
- Search-terms report, device/country/page dimensions, custom date range, CSV export.
- Scheduled token health check so an expired refresh token alerts instead of silently showing `—`.
