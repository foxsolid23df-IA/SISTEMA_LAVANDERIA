import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockRpc, mockGetSession, mockGetUser } = vi.hoisted(() => ({
  mockRpc: vi.fn(),
  mockGetSession: vi.fn(),
  mockGetUser: vi.fn(),
}));

vi.mock('../supabase', () => ({
  supabase: {
    rpc: mockRpc,
    auth: {
      getSession: mockGetSession,
      getUser: mockGetUser,
    },
    from: vi.fn(),
  },
}));

import { orderService } from '../services/orderService';

describe('orderService.createOrder (atomic & idempotent)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({
      data: { session: { user: { id: 'tenant-uuid-1' } } },
      error: null,
    });
  });

  it('creates an order via single create_pos_order RPC without extra getUser HTTP call', async () => {
    mockRpc.mockResolvedValueOnce({
      data: { id: 7001, folio: 16507, total: 150 },
      error: null,
    });

    const result = await orderService.createOrder({
      client_request_id: '11111111-2222-4333-8444-555555555555',
      customer_id: 'cust-1',
      total: 150,
      paid_amount: 150,
      payment_status: 'paid',
      payment_method: 'cash',
      items: [{ product_id: 10, product_name: 'ROPA x kilo', quantity: 5, price: 30, pricing_type: 'kg' }],
    });

    expect(result).toEqual({ id: 7001, folio: 16507, total: 150 });
    expect(mockGetUser).not.toHaveBeenCalled();
    expect(mockRpc).toHaveBeenCalledTimes(1);
    expect(mockRpc).toHaveBeenCalledWith('create_pos_order', {
      p_payload: expect.objectContaining({
        client_request_id: '11111111-2222-4333-8444-555555555555',
        total: 150,
        items: [
          expect.objectContaining({
            product_id: 10,
            product_name: 'ROPA x kilo',
            quantity: 5,
            price: 30,
            total: 150,
          }),
        ],
      }),
    });
  });

  it('reuses the exact same client_request_id when retrying after a Starlink timeout/AbortError', async () => {
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';

    mockRpc
      .mockRejectedValueOnce(abortErr)
      .mockResolvedValueOnce({
        data: { id: 7002, folio: 16508, total: 120 },
        error: null,
      });

    const result = await orderService.createOrder({
      customer_id: 'cust-2',
      total: 120,
      paid_amount: 120,
      items: [{ product_id: null, product_name: 'carga de ropa', quantity: 1, price: 120 }],
    });

    expect(result.folio).toBe(16508);
    expect(mockRpc).toHaveBeenCalledTimes(2);

    const firstReqId = mockRpc.mock.calls[0][1].p_payload.client_request_id;
    const secondReqId = mockRpc.mock.calls[1][1].p_payload.client_request_id;
    expect(firstReqId).toBeTruthy();
    expect(firstReqId).toBe(secondReqId);
  });

  it('rejects empty items before touching database RPC', async () => {
    await expect(
      orderService.createOrder({
        customer_id: 'cust-3',
        total: 0,
        items: [],
      }),
    ).rejects.toThrow(/al menos un servicio/i);

    expect(mockRpc).not.toHaveBeenCalled();
  });
});
