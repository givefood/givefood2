import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	build: {
		command: "pnpm --filter @givefood/templates run precompile && pnpm --filter @givefood/site run build:assets",
		watchDir: [
			"../../packages/templates/templates",
			"../../packages/templates/locale",
			"./assets",
		],
	},
	assetsDirectory: "./dist/static",
});
