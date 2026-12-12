import { serve } from '@crossplane-org/function-sdk-typescript';
import { CompositionHandler } from './handler.js';
import { DispatchLoader } from './loader/dispatch.js';

// Keep the legacy directory as a fallback without overriding the SDK's CLI flags.
if (!process.env.TLS_SERVER_CERTS_DIR && process.env.TLS_DIR) {
  process.env.TLS_SERVER_CERTS_DIR = process.env.TLS_DIR;
}

serve(new CompositionHandler(new DispatchLoader()), { name: 'function-xplane' });
