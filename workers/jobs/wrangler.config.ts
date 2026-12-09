import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	build: {
		command: "pnpm --filter @givefood/templates run precompile",
	},
});
