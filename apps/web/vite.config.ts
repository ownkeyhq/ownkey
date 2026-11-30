import { sentryVitePlugin } from "@sentry/bundler-plugins/vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", ["SENTRY_AUTH_TOKEN", "VITE_SENTRY_RELEASE"]);
  const authToken = env.SENTRY_AUTH_TOKEN;
  return {
    plugins: [
      react(),
      tailwindcss(),
      authToken
        ? sentryVitePlugin({
            org: "devoice",
            project: "ownkey-web",
            authToken,
            telemetry: false,
            release: { name: env.VITE_SENTRY_RELEASE ?? "unknown" },
            sourcemaps: { filesToDeleteAfterUpload: "dist/**/*.map" },
          })
        : false,
    ],
    resolve: {
      tsconfigPaths: true,
    },
    build: {
      outDir: "dist",
      sourcemap: authToken ? "hidden" : false,
      emptyOutDir: true,
      rolldownOptions: {
        input: { account: "account.html", dashboard: "dashboard.html" },
      },
    },
  };
});
