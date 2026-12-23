import { getNetworkPassphrase } from '@/lib/network-utils';

// NOTE: This repo uses TrustlessWork for escrow creation/release.
// Freighter signing still signs a transaction that TrustlessWork expects.
// The exact operation set depends on the TrustlessWork flow and must match
// the backend/contract expectations.

const DEFAULT_NETWORK: 'testnet' | 'mainnet' = 'testnet';

/**
 * Load the Stellar SDK lazily and cache the module (#1199). Building escrow
 * transactions only happens inside the wallet/booking flow, so the SDK stays
 * out of the initial route bundles.
 */
let stellarSdkPromise: Promise<typeof import('@stellar/stellar-sdk')> | null = null;

async function loadStellarSdk(): Promise<typeof import('@stellar/stellar-sdk')> {
  if (!stellarSdkPromise) {
    stellarSdkPromise = import('@stellar/stellar-sdk');
  }
  return stellarSdkPromise;
}

type BuiltTransaction = { xdr: string; txHash: string };

export async function buildEscrowFundingTransaction(
  escrowId: string,
  amount: string | number,
  tenantPublicKey: string,
  network: 'testnet' | 'mainnet' = DEFAULT_NETWORK,
): Promise<BuiltTransaction> {
  const StellarSdk = await loadStellarSdk();

  // Minimal placeholder payment-like tx structure.
  // Replace with TrustlessWork required contract call / memo scheme.
  const passphrase = getNetworkPassphrase(network);
  const sourceAccount = new StellarSdk.Account(tenantPublicKey, '0');

  const fee = '100';
  const tx = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee,
    networkPassphrase: passphrase,
  })
    .setTimeout(30)
    .addMemo(StellarSdk.Memo.text(`escrow:${escrowId}`))
    .build();

  const xdr = tx.toXDR();
  const txHash = ''; // populated after sign/submit
  return { xdr, txHash };
}

export async function buildEscrowReleaseTransaction(
  escrowId: string,
  ownerPublicKey: string,
  network: 'testnet' | 'mainnet' = DEFAULT_NETWORK,
): Promise<BuiltTransaction> {
  const StellarSdk = await loadStellarSdk();

  const passphrase = getNetworkPassphrase(network);
  const sourceAccount = new StellarSdk.Account(ownerPublicKey, '0');

  const fee = '100';
  const tx = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee,
    networkPassphrase: passphrase,
  })
    .setTimeout(30)
    .addMemo(StellarSdk.Memo.text(`escrow-release:${escrowId}`))
    .build();

  const xdr = tx.toXDR();
  const txHash = '';
  return { xdr, txHash };
}
