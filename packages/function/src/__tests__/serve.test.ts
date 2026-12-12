import { serve } from '@crossplane-org/function-sdk-typescript';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@crossplane-org/function-sdk-typescript', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@crossplane-org/function-sdk-typescript')>()),
  serve: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

it.each([
  [undefined, undefined, undefined],
  [undefined, '/legacy', '/legacy'],
  ['', '/legacy', '/legacy'],
  ['/standard', '/legacy', '/standard'],
])('resolves TLS_SERVER_CERTS_DIR=%s with TLS_DIR=%s', async (standard, legacy, expected) => {
  vi.stubEnv('TLS_SERVER_CERTS_DIR', standard);
  vi.stubEnv('TLS_DIR', legacy);

  await import('../serve.js');

  expect(process.env.TLS_SERVER_CERTS_DIR).toBe(expected);
  expect(serve).toHaveBeenCalledWith(
    expect.objectContaining({ RunFunction: expect.any(Function) }),
    { name: 'function-xplane' },
  );
});
