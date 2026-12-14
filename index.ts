// Vercel recognizes a default-exported Hono app in the repository root.
// Static PWA assets are generated into /public by apps/writer/build-vercel-assets.mjs.
import app from './apps/writer/src/server/cloud-app.ts';

export default app;
