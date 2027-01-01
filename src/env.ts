// Every environment variable the SvelteKit app reads must be declared here.
// Kit 3 only exposes declared variables through `$app/env/private` and
// `$app/env/public`; anything else is a type error there, not a silent
// `undefined`.
//
// All of them are optional at startup: each consumer keeps its own fallback
// (or its own "not configured" error), and `pnpm build` runs without any of
// them set. Values are read at runtime from process.env, never inlined, so
// one build works with any /etc/tokenstork/env.
//
// Variables read through `process.env` directly (the briefing job, the
// BlockBook pacer, lib/pg.ts) also run outside SvelteKit and don't belong here.

import { defineEnvVars } from '@sveltejs/kit/env';

const optional = (value: string | undefined) => value;

export const variables = defineEnvVars({
	BCHN_RPC_AUTH: { schema: optional },
	BCHN_RPC_URL: { schema: optional },
	BCMR_ADMIN_CASHADDRS: { schema: optional },
	BCMR_BACKUP_DIR: { schema: optional },
	CRYPTO_COMPARE_KEY: { schema: optional },
	DATABASE_URL: { schema: optional },
	EXTRA_ALLOWED_ORIGINS: { schema: optional },
	ICON_OUTPUT_DIR: { schema: optional },
	LOG_SALT: { schema: optional },
	PG_POOL_MAX: { schema: optional },
	PG_STATEMENT_TIMEOUT_MS: { schema: optional },
	PUBLIC_WALLETCONNECT_PROJECT_ID: { public: true, schema: optional },
	REPORT_WEBHOOK_SECRET: { schema: optional },
	REPORT_WEBHOOK_URL: { schema: optional },
	TRUSTED_PROXY_CIDRS: { schema: optional },
	TRUST_PROXY_HEADERS: { schema: optional },
	WALLET_MEMPOOL_CACHE_MS: { schema: optional }
});
