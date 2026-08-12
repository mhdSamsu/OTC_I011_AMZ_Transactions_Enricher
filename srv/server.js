'use strict';

/**
 * CAP server bootstrap.
 * Loads local .env in development for destination name / local destinations JSON.
 * SP-API LWA secrets come from BTP Destination (not user-provided env credentials).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import compression from 'compression';
import cds from '@sap/cds';
import { createXmlAcceptMiddleware } from './lib/http/xml-accept-middleware.js';

loadLocalEnvFile();

cds.on('bootstrap', (app) => {
  // Gzip/deflate only when the client sends Accept-Encoding (no forced compression).
  app.use(compression());
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'UP' });
  });
  // Accept: application/xml (or $format=xml) → JSON body converted to XML.
  // Enrich paths: convert slim by default; skip only responseDetail=full
  // (or XML_ACCEPT_ENRICH=false). See xml-accept-middleware.js.
  app.use(createXmlAcceptMiddleware());
});

function loadLocalEnvFile() {
  if (process.env.NODE_ENV === 'production') {
    return;
  }

  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) {
    return;
  }

  const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}
