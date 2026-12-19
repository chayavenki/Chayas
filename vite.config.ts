import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/ws": {
        target: "ws://127.0.0.1:8787",
        ws: true,
        configure: (proxy) => proxy.on("proxyReqWs", (proxyRequest, request) => {
          proxyRequest.setHeader("x-forwarded-host", request.headers.host ?? "");
        }),
      },
    },
  },
});
