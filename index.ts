// Vercel recognizes Hono apps from a root entrypoint importing the framework.
// Keep the cloud implementation isolated so the local filesystem/Git server is untouched.
import { Hono } from 'hono';
import cloudApp from './apps/writer/src/server/cloud-app.js';

const app: Hono = cloudApp;
// Retain the runtime import so Vercel's Hono entrypoint detector can identify this file.
void Hono;

export default app;
