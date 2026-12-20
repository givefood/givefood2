import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "givefood2-jobs",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "./src/index.ts",
		workersDev: false,
		limits: {
			cpuMs: 300000,
		},
		observability: {
			enabled: true,
			headSamplingRate: 1,
		},
		triggers: [
			triggers.scheduled({
				schedule: "0 15 * * *",
			}),
			triggers.scheduled({
				schedule: "20 8-22/2 * * *",
			}),
			triggers.scheduled({
				schedule: "30 5 * * *",
			}),
			triggers.scheduled({
				schedule: "30 3 * * SUN",
			}),
			triggers.scheduled({
				schedule: "10 3 * * *",
			}),
			triggers.scheduled({
				schedule: "*/5 * * * *",
			}),
			triggers.scheduled({
				schedule: "30 4 * * *",
			}),
			triggers.scheduled({
				schedule: "7 * * * *",
			}),
			triggers.scheduled({
				schedule: "37 * * * *",
			}),
			triggers.scheduled({
				schedule: "50 2 * * *",
			}),
			triggers.queue({
				deadLetterQueue: "needcheck-render-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 30,
				maxConcurrency: 25,
				maxRetries: 3,
				name: "needcheck-render",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxRetries: 1,
				name: "needcheck-render-dlq",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxRetries: 1,
				name: "cache-purge-dlq",
			}),
			triggers.queue({
				deadLetterQueue: "jobs-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 30,
				maxRetries: 3,
				name: "jobs",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxRetries: 1,
				name: "jobs-dlq",
			}),
			triggers.queue({
				deadLetterQueue: "whatsapp-hook-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 10,
				maxConcurrency: 5,
				maxRetries: 3,
				name: "whatsapp-hook",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxRetries: 1,
				name: "whatsapp-hook-dlq",
			}),
			triggers.queue({
				deadLetterQueue: "articles-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 30,
				maxConcurrency: 15,
				maxRetries: 3,
				name: "articles",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxRetries: 1,
				name: "articles-dlq",
			}),
			triggers.queue({
				deadLetterQueue: "charity-ew-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 30,
				maxConcurrency: 10,
				maxRetries: 3,
				name: "charity-ew",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxRetries: 1,
				name: "charity-ew-dlq",
			}),
			triggers.queue({
				deadLetterQueue: "charity-scotland-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 30,
				maxConcurrency: 10,
				maxRetries: 3,
				name: "charity-scotland",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxRetries: 1,
				name: "charity-scotland-dlq",
			}),
			triggers.queue({
				deadLetterQueue: "charity-ni-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 30,
				maxConcurrency: 10,
				maxRetries: 3,
				name: "charity-ni",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxRetries: 1,
				name: "charity-ni-dlq",
			}),
		],
		env: {
			SITE_DOMAIN: bindings.text("https://www.givefood.org.uk"),
			CF_ACCOUNT_ID: bindings.text("211195b9bf606f797a6d2dbc0bf41791"),
			PLACE_REFRESH_BATCH: bindings.text("100"),
			OPENROUTER_KEY: bindings.secret(),
			GCP_TRANSLATE_KEY: bindings.secret(),
			POSTMARK_TOKEN: bindings.secret(),
			WHATSAPP_TOKEN: bindings.secret(),
			EW_CHARITY_KEY: bindings.secret(),
			SCOT_CHARITY_KEY: bindings.secret(),
			FIREBASE_SERVICE_ACCOUNT: bindings.secret(),
			VAPID_PRIVATE_KEY: bindings.secret(),
			VAPID_PUBLIC_KEY: bindings.secret(),
			VAPID_ADMIN_EMAIL: bindings.secret(),
			GMAP_STATIC_KEY: bindings.secret(),
			GMAP_PLACES_KEY: bindings.secret(),
			GMAP_GEOCODE_KEY: bindings.secret(),
			CF_API_KEY: bindings.secret(),
			CF_ZONE_ID: bindings.secret(),
			GEMINI_API_KEY: bindings.secret(),
			SENTRY_DSN: bindings.secret(),
			CF_VERSION_METADATA: bindings.versionMetadata(),
			HITS: bindings.analyticsEngineDataset({
				name: "foodbank_hits",
			}),
			CRAWLS: bindings.analyticsEngineDataset({
				name: "crawl_log",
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
			DUMPS: bindings.r2({
				name: "givefood-dumps",
			}),
			MEDIA: bindings.r2({
				name: "givefood-media",
			}),
			GEO: bindings.r2({
				name: "givefood-geo",
			}),
			OPS: bindings.r2({
				name: "givefood-ops",
			}),
			RENDER_Q: bindings.queue({
				name: "needcheck-render",
			}),
			PURGE_Q: bindings.queue({
				name: "cache-purge",
			}),
			JOBS_Q: bindings.queue({
				name: "jobs",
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
		},
	},
});
