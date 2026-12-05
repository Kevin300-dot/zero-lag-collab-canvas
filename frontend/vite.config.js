// Build the landing page and studio. In development, REST requests proxy to the
// integrated backend; the y-websocket provider connects directly to port 1234.
export default {
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:1234",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "../backend/public",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: "index.html",
        studio: "studio.html",
      },
    },
  },
};
