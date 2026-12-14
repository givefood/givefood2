import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "givefood2",
		compatibilityDate: "2026-12-01",
		entrypoint: "./src/index.ts",
		previewUrls: false,
		limits: {
			cpuMs: 30000,
		},
		cache: {
			enabled: true,
			crossVersionCache: true,
		},
		observability: {
			enabled: true,
			headSamplingRate: 0.1,
		},
		assets: {
			htmlHandling: "none",
			notFoundHandling: "none",
		},
		// Plain strings serve production only: the enabled: true,
		// previews_enabled: false that wrangler.jsonc pins to match live.
		domains: [
			"beta.givefood.org.uk",
			"www.givefood.org.uk",
		],
		triggers: [
			triggers.queue({
				deadLetterQueue: "cache-purge-dlq",
				maxBatchSize: 100,
				maxBatchTimeout: 30,
				maxRetries: 3,
				name: "cache-purge",
			}),
		],
		env: {
			SITE_DOMAIN: bindings.text("https://www.givefood.org.uk"),
			ACCESS_TEAM_DOMAIN: bindings.text("jasoncartwright.cloudflareaccess.com"),
			ACCESS_AUD: bindings.text("8b115cad380260ea72b484a5928c046cf9c749b8c474667e4e9ef9a8509d2ad1"),
			TURNSTILE_SITEKEY: bindings.text("0x4AAAAAAABxtIRWlPcEGwhj"),
			CF_ACCOUNT_ID: bindings.text("211195b9bf606f797a6d2dbc0bf41791"),
			GEMINI_API_KEY: bindings.secret(),
			OPENROUTER_KEY: bindings.secret(),
			GMAP_GEOCODE_KEY: bindings.secret(),
			VAPID_PUBLIC_KEY: bindings.secret(),
			TURNSTILE_SECRET: bindings.secret(),
			POSTMARK_TOKEN: bindings.secret(),
			SUBSCRIBER_SALT: bindings.secret(),
			CSRF_SECRET: bindings.secret(),
			WHATSAPP_WEBHOOKVERIFYTOKEN: bindings.secret(),
			FIVEBAR_TOKEN: bindings.secret(),
			SENTRY_DSN: bindings.secret(),
			WHATSAPP_APP_SECRET: bindings.secret(),
			MAPIT_KEY: bindings.secret(),
			GMAP_PLACES_KEY: bindings.secret(),
			GMAP_STATIC_KEY: bindings.secret(),
			CF_API_KEY: bindings.secret(),
			CF_ZONE_ID: bindings.secret(),
			HITS: bindings.analyticsEngineDataset({
				name: "foodbank_hits",
			}),
			// Migrations live in ../../packages/db/migrations, not ./migrations:
			// cf d1 migrations apply <id> --dir ../../packages/db/migrations
			DB: bindings.d1({
				name: "givefood",
				id: "1cae445f-9719-453d-9cf6-1060f8b3ea7e",
			}),
			DATA: bindings.kv({
				id: "c7dbe1c5cbe542efb91364675e081944",
			}),
			MEDIA: bindings.r2({
				name: "givefood-media",
			}),
			GEO: bindings.r2({
				name: "givefood-geo",
			}),
			STATIC_MEDIA: bindings.r2({
				name: "givefood-static",
			}),
			PURGE_Q: bindings.queue({
				name: "cache-purge",
			}),
			JOBS_Q: bindings.queue({
				name: "jobs",
			}),
			WHATSAPP_Q: bindings.queue({
				name: "whatsapp-hook",
			}),
			RENDER_Q: bindings.queue({
				name: "needcheck-render",
			}),
			ARTICLES_Q: bindings.queue({
				name: "articles",
			}),
			CHARITY_EW_Q: bindings.queue({
				name: "charity-ew",
			}),
			CHARITY_SCOTLAND_Q: bindings.queue({
				name: "charity-scotland",
			}),
			CHARITY_NI_Q: bindings.queue({
				name: "charity-ni",
			}),
			BROWSER: bindings.browser({
				dev: {
					remote: true,
				},
			}),
			IMAGES: bindings.images({}),
			CF_VERSION_METADATA: bindings.versionMetadata(),
			ASSETS: bindings.assets(),
		},
	},
});
