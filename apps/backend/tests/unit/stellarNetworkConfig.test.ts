import { describe, expect, it } from 'bun:test';
import { Networks } from '@stellar/stellar-sdk';
import { validateStellarNetworkSettings } from '../../src/blockchain/networkConfig.js';

describe('validateStellarNetworkSettings', () => {
  it('rejects malformed RPC URLs', () => {
    const errors = validateStellarNetworkSettings({
      network: 'testnet',
      passphrase: Networks.TESTNET,
      rpcUrl: 'not-a-url',
    });
    expect(errors.some((error) => error.field === 'STELLAR_RPC_URL')).toBe(true);
  });

  it('rejects RPC endpoints for the wrong network', () => {
    const errors = validateStellarNetworkSettings({
      network: 'testnet',
      passphrase: Networks.TESTNET,
      rpcUrl: 'https://soroban.stellar.org',
    });
    expect(errors.some((error) => error.field === 'STELLAR_RPC_URL')).toBe(true);
  });

  it('rejects passphrase/network mismatches', () => {
    const errors = validateStellarNetworkSettings({
      network: 'testnet',
      passphrase: Networks.PUBLIC,
      rpcUrl: 'https://soroban-testnet.stellar.org',
    });
    expect(errors.some((error) => error.field === 'STELLAR_NETWORK_PASSPHRASE')).toBe(true);
  });

  it('allows an explicit localhost RPC for local development', () => {
    const errors = validateStellarNetworkSettings({
      network: 'local',
      passphrase: 'Standalone Network ; February 2017',
      rpcUrl: 'http://localhost:8000/soroban/rpc',
    });
    expect(errors).toHaveLength(0);
  });

  it('rejects malformed configured contract IDs', () => {
    const errors = validateStellarNetworkSettings({
      network: 'testnet',
      passphrase: Networks.TESTNET,
      rpcUrl: 'https://soroban-testnet.stellar.org',
      bookingContractId: 'not-a-contract',
    });
    expect(errors.some((error) => error.field === 'BOOKING_CONTRACT_ID')).toBe(true);
  });
});
