import { describe, expect, it, vi } from 'vitest';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { summarizeWork } from '../src/formatters.js';
import { CONFIG } from '../src/config.js';

const { get, use, register } = vi.hoisted(() => ({
  get: vi.fn(), use: vi.fn(), register: vi.fn(),
}));

vi.mock('axios', () => ({
  default: { create: () => ({ get, interceptors: { response: { use } } }) },
}));
vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: class {
    setRequestHandler = register;
    async connect() {}
  },
}));

import { OpenAlexClient } from '../src/openalex-client.js';
import '../src/index.js';

async function resolveBatch(ids: string[]) {
  const handler = register.mock.calls.find(([schema]) => schema === CallToolRequestSchema)![1];
  const reply = await handler({ params: { name: 'batch_resolve_references', arguments: { ids } } });
  expect(reply.content[0].text).not.toContain('PRIVATE');
  return JSON.parse(reply.content[0].text);
}

describe('batch_resolve_references', () => {
  it('keeps summaries in order and separates missing works from exhausted lookups', async () => {
    const work = { id: 'W900000000001', title: 'Synthetic work', publication_year: 2001 };
    const rejectResponse = use.mock.calls[0][1];
    get.mockImplementation(async (path: string) => {
      if (path === '/works/' + work.id) return { data: work };
      const error = new Error('PRIVATE request URL');
      if (path.endsWith('/timeout')) throw Object.assign(error, { code: 'ECONNABORTED' });
      if (path.endsWith('/unknown')) throw error;
      const status = Number(path.split('/').pop());
      return rejectResponse(Object.assign(error, {
        config: { _429RetryCount: CONFIG.API.RETRY.MAX_429_RETRIES },
        response: { status, data: 'PRIVATE response' },
      }));
    });

    vi.useFakeTimers();
    try {
      const ids = ['503', work.id, '404', '400', '429', 'timeout', '403', 'unknown', work.id]
        .map(id => id === work.id ? id : '10.99999/synthetic/' + id);
      const pending = resolveBatch(ids);
      await vi.runAllTimersAsync();
      expect(await pending).toEqual({
        requested: 9, resolved: 2,
        results: [
          { id: ids[0], error: 'Upstream error', status: 503 },
          summarizeWork(work),
          { id: ids[2], error: 'Not found', status: 404 },
          { id: ids[3], error: 'Invalid ID', status: 400 },
          { id: ids[4], error: 'Rate limited', status: 429 },
          { id: ids[5], error: 'Network error' },
          { id: ids[6], error: 'Lookup failed', status: 403 },
          { id: ids[7], error: 'Lookup failed' },
          summarizeWork(work),
        ],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits requests to 20 and never copies untrusted status or exception text', async () => {
    const ids = Array.from({ length: 21 }, (_, i) => '10.99999/boundary/' + i);
    const lookup = vi.spyOn(OpenAlexClient.prototype, 'getWork')
      .mockRejectedValueOnce({ response: { status: 429 } })
      .mockRejectedValueOnce({ response: { status: 'PRIVATE' } })
      .mockRejectedValueOnce({ request: { url: 'PRIVATE' } })
      .mockRejectedValue('PRIVATE 404');
    try {
      const batch = await resolveBatch(ids);
      expect(lookup).toHaveBeenCalledTimes(20);
      expect(batch.requested).toBe(20);
      expect(batch.resolved).toBe(0);
      expect(batch.results).toEqual([
        { id: ids[0], error: 'Rate limited', status: 429 },
        { id: ids[1], error: 'Lookup failed' },
        { id: ids[2], error: 'Network error' },
        ...ids.slice(3, 20).map(id => ({ id, error: 'Lookup failed' })),
      ]);
    } finally {
      lookup.mockRestore();
    }
  });
});
