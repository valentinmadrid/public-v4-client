'use client';
import { toast } from 'sonner';
import { decodeAndDeserialize } from './decodeAndDeserialize';
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { WalletContextState } from '@solana/wallet-adapter-react';
import { getAccountsForSimulation } from './getAccountsForSimulation';

const SIMULATION_ACCOUNT_FETCH_CHUNK_SIZE = 100;
const SIMULATION_COMPUTE_UNIT_LIMIT = 1_400_000;

function isComputeUnitLimitInstruction(instruction: TransactionInstruction): boolean {
  return instruction.programId.equals(ComputeBudgetProgram.programId) && instruction.data[0] === 2;
}

async function getExistingAccountAddresses({
  connection,
  addresses,
}: {
  connection: Connection;
  addresses: string[];
}): Promise<string[]> {
  const uniqueAddresses = [...new Set(addresses)];
  const existingAddresses: string[] = [];

  for (let i = 0; i < uniqueAddresses.length; i += SIMULATION_ACCOUNT_FETCH_CHUNK_SIZE) {
    const chunk = uniqueAddresses.slice(i, i + SIMULATION_ACCOUNT_FETCH_CHUNK_SIZE);
    const accountInfos = await connection.getMultipleAccountsInfo(
      chunk.map((address) => new PublicKey(address)),
      'confirmed'
    );

    accountInfos.forEach((accountInfo, index) => {
      if (accountInfo) {
        existingAddresses.push(chunk[index]);
      }
    });
  }

  return existingAddresses;
}

export const simulateEncodedTransaction = async ({
  tx,
  connection,
  wallet,
  additionalLookupTableAddresses = [],
}: {
  tx: string;
  connection: Connection;
  wallet: WalletContextState;
  additionalLookupTableAddresses?: PublicKey[];
}) => {
  if (!wallet.publicKey) {
    throw 'Please connect your wallet.';
  }
  try {
    const { message, addressLookupTableAccounts } = await decodeAndDeserialize({
      tx,
      connection,
      additionalLookupTableAddresses,
    });

    const simulationMessage = new TransactionMessage({
      payerKey: message.payerKey,
      recentBlockhash: message.recentBlockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: SIMULATION_COMPUTE_UNIT_LIMIT }),
        ...message.instructions.filter((instruction) => !isComputeUnitLimitInstruction(instruction)),
      ],
    });

    const transaction = new VersionedTransaction(
      simulationMessage.compileToV0Message(addressLookupTableAccounts)
    );

    const keys = await getAccountsForSimulation(
      connection,
      transaction,
      false,
      addressLookupTableAccounts
    );

    const existingKeys = await getExistingAccountAddresses({
      connection,
      addresses: keys,
    });

    toast.loading('Simulating...', {
      id: 'simulation',
    });
    const { value } = await connection.simulateTransaction(transaction, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: 'confirmed',
      accounts: {
        encoding: 'base64',
        addresses: existingKeys,
      },
    });

    if (value.err) {
      throw 'Simulation failed';
    }
  } catch (error: unknown) {
    throw new Error(String(error));
  }
};
