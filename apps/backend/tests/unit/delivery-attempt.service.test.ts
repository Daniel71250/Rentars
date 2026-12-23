import { describe, expect, it } from 'bun:test';
import {
  classifyProviderError,
  type DeliveryClassification,
} from '../../src/services/delivery-attempt.service.js';

describe('delivery-attempt provider classification', () => {
  it('classifies timeout and network reset as transient', () => {
    expect(classifyProviderError({ code: 'ETIMEDOUT', message: 'timeout' })).toBe('transient');
    expect(classifyProviderError({ code: 'ECONNRESET', message: 'reset' })).toBe('transient');
  });

  it('classifies 429 and 5xx responses as transient', () => {
    expect(classifyProviderError({ status: 429 })).toBe('transient');
    expect(classifyProviderError({ status: 503 })).toBe('transient');
  });

  it('classifies permanent 4xx and credential failures as permanent', () => {
    expect(classifyProviderError({ status: 404 })).toBe('permanent');
    expect(classifyProviderError({ code: 'EAUTH', message: 'authentication failed' })).toBe(
      'permanent',
    );
  });

  it('uses bounded delivery classifications', () => {
    const classifications: DeliveryClassification[] = ['success', 'transient', 'permanent'];
    expect(classifications).toContain(classifyProviderError({ status: 503 }));
  });
});
