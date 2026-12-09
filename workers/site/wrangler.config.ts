import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	build: {
		command: "pnpm --filter @givefood/templates run precompile",
		watchDir: [
			"../../packages/templates/templates",
			"../../packages/templates/locale",
		],
	},
	assetsDirectory: "./dist/static",
});
