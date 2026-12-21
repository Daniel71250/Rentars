import { StrKey } from '@stellar/stellar-sdk';
import {
  NETWORK_PASSPHRASE,
  STELLAR_NETWORK,
  STELLAR_RPC_URL,
  PROPERTY_LISTING_CONTRACT_ID,
  BOOKING_CONTRACT_ID,
  REVIEW_CONTRACT_ID,
  getPassphraseForNetwork,
  type StellarNetworkName,
} from './config.js';

export interface StellarNetworkConfigError {
  field: string;
  message: string;
}

export interface StellarNetworkSettings {
  network: StellarNetworkName;
  passphrase: string;
  rpcUrl: string;
  propertyListingContractId?: string;
  bookingContractId?: string;
  reviewContractId?: string;
}

function validContractId(value: string): boolean {
  if (!value) return false;
  try {
    return StrKey.isValidContract(value);
  } catch {
    return false;
  }
}

function rpcUrlMatchesNetwork(url: URL, network: StellarNetworkName): boolean {
  const host = url.hostname.toLowerCase();
  if (network === 'testnet') {
    if (host === 'soroban.stellar.org') return false;
    return !host.includes('mainnet') || host.includes('testnet');
  }
  if (network === 'mainnet') return !host.includes('testnet');
  return true;
}

export function validateStellarNetworkSettings(settings: StellarNetworkSettings): StellarNetworkConfigError[] {
  const errors: StellarNetworkConfigError[] = [];
  if (settings.network !== 'testnet' && settings.network !== 'mainnet' && settings.network !== 'local') {
    errors.push({ field: 'STELLAR_NETWORK', message: `Unsupported network: ${settings.network}` });
  }

  if (settings.passphrase !== getPassphraseForNetwork(settings.network)) {
    errors.push({
      field: 'STELLAR_NETWORK_PASSPHRASE',
      message: 'Network passphrase does not match STELLAR_NETWORK',
    });
  }

  let rpc: URL | null = null;
  try {
    rpc = new URL(settings.rpcUrl);
  } catch {
    errors.push({ field: 'STELLAR_RPC_URL', message: 'RPC endpoint must be a valid URL' });
  }
  if (rpc) {
    const secure = rpc.protocol === 'https:' || (rpc.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(rpc.hostname));
    if (!secure) {
      errors.push({ field: 'STELLAR_RPC_URL', message: 'RPC endpoint must use HTTPS or localhost HTTP' });
    }
    if (!rpcUrlMatchesNetwork(rpc, settings.network)) {
      errors.push({ field: 'STELLAR_RPC_URL', message: `RPC endpoint appears to belong to a different network than ${settings.network}` });
    }
  }

  for (const [field, value] of [
    ['PROPERTY_LISTING_CONTRACT_ID', settings.propertyListingContractId ?? ''],
    ['BOOKING_CONTRACT_ID', settings.bookingContractId ?? ''],
    ['REVIEW_CONTRACT_ID', settings.reviewContractId ?? ''],
  ] as const) {
    if (value && !validContractId(value)) {
      errors.push({ field, message: 'Contract ID must be a valid Stellar contract address' });
    }
  }
  return errors;
}

export function validateStellarNetworkConfig(): StellarNetworkConfigError[] {
  return validateStellarNetworkSettings({
    network: STELLAR_NETWORK,
    passphrase: NETWORK_PASSPHRASE,
    rpcUrl: STELLAR_RPC_URL,
    propertyListingContractId: PROPERTY_LISTING_CONTRACT_ID,
    bookingContractId: BOOKING_CONTRACT_ID,
    reviewContractId: REVIEW_CONTRACT_ID,
  });
}
