'use client';
import * as multisig from '@sqds/multisig';
import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  TransactionSignature,
} from '@solana/web3.js';
import { WalletContextState } from '@solana/wallet-adapter-react';
import { toast } from 'sonner';
import { waitForConfirmation } from '~/lib/transactionConfirmation';
import { decodeAndDeserialize } from './decodeAndDeserialize';
import { sendRawWalletTransaction } from '@/lib/sendRawWalletTransaction';

function createWrapperTransaction({
  feePayer,
  recentBlockhash,
  instructions,
}: {
  feePayer: PublicKey;
  recentBlockhash: string;
  instructions: TransactionInstruction[];
}): Transaction {
  const transaction = new Transaction({ feePayer, recentBlockhash });
  transaction.add(...instructions);

  return transaction;
}

export const importBatchTransactions = async ({
  txs,
  connection,
  multisigPda,
  programId,
  vaultIndex,
  wallet,
  ephemeralSigners,
  additionalLookupTableAddresses = [],
  memo,
  resumeBatchIndex,
}: {
  txs: string[];
  connection: Connection;
  multisigPda: string;
  programId: string;
  vaultIndex: number;
  wallet: WalletContextState;
  ephemeralSigners: number[];
  additionalLookupTableAddresses?: PublicKey[];
  memo?: string;
  resumeBatchIndex?: bigint | null;
}): Promise<TransactionSignature[]> => {
  if (!wallet.publicKey) {
    throw 'Please connect your wallet.';
  }
  const member = wallet.publicKey;

  if (!wallet.signTransaction) {
    throw 'Connected wallet does not support transaction signing.';
  }

  if (txs.length < 2 && resumeBatchIndex == null) {
    throw 'Batch proposals require at least two transaction messages.';
  }

  if (txs.length !== ephemeralSigners.length) {
    throw 'Each batch transaction must have an ephemeral signer count.';
  }

  const multisigPublicKey = new PublicKey(multisigPda);
  const resolvedProgramId = programId ? new PublicKey(programId) : multisig.PROGRAM_ID;
  const decodedTransactions = await Promise.all(
    txs.map((tx) =>
      decodeAndDeserialize({
        tx,
        connection,
        additionalLookupTableAddresses,
      })
    )
  );

  const multisigInfo = await multisig.accounts.Multisig.fromAccountAddress(connection, multisigPublicKey);
  const batchIndex = resumeBatchIndex ?? BigInt(multisigInfo.transactionIndex.toString()) + BigInt(1);
  const blockhash = (await connection.getLatestBlockhash()).blockhash;

  const [proposalPda] = multisig.getProposalPda({
    multisigPda: multisigPublicKey,
    transactionIndex: batchIndex,
    programId: resolvedProgramId,
  });
  const [batchPda] = multisig.getTransactionPda({
    multisigPda: multisigPublicKey,
    index: batchIndex,
    programId: resolvedProgramId,
  });

  const transactions: Transaction[] = [];
  let existingBatchSize = 0;

  if (resumeBatchIndex != null) {
    const proposal = await multisig.accounts.Proposal.fromAccountAddress(connection, proposalPda);
    if (proposal.status.__kind !== 'Draft') {
      throw `Cannot resume batch ${batchIndex.toString()}: proposal is ${proposal.status.__kind}, not Draft.`;
    }

    const batch = await multisig.accounts.Batch.fromAccountAddress(connection, batchPda);
    if (!batch.creator.equals(member)) {
      throw `Cannot resume batch ${batchIndex.toString()}: connected wallet is not the batch creator ${batch.creator.toBase58()}.`;
    }
    existingBatchSize = batch.size;
  } else {
    const batchCreateIx = multisig.instructions.batchCreate({
      multisigPda: multisigPublicKey,
      creator: member,
      rentPayer: member,
      batchIndex,
      vaultIndex,
      memo,
      programId: resolvedProgramId,
    });
    const proposalCreateIx = multisig.instructions.proposalCreate({
      multisigPda: multisigPublicKey,
      creator: member,
      rentPayer: member,
      transactionIndex: batchIndex,
      isDraft: true,
      programId: resolvedProgramId,
    });

    transactions.push(
      createWrapperTransaction({
        feePayer: member,
        recentBlockhash: blockhash,
        instructions: [batchCreateIx, proposalCreateIx],
      })
    );
  }

  decodedTransactions.forEach(({ message, addressLookupTableAccounts }, index) => {
    const addTransactionIx = multisig.instructions.batchAddTransaction({
      vaultIndex,
      multisigPda: multisigPublicKey,
      member,
      rentPayer: member,
      batchIndex,
      transactionIndex: existingBatchSize + index + 1,
      ephemeralSigners: ephemeralSigners[index],
      transactionMessage: new TransactionMessage(message),
      addressLookupTableAccounts,
      programId: resolvedProgramId,
    });

    transactions.push(
      createWrapperTransaction({
        feePayer: member,
        recentBlockhash: blockhash,
        instructions: [addTransactionIx],
      })
    );
  });

  const proposalActivateIx = multisig.instructions.proposalActivate({
    multisigPda: multisigPublicKey,
    transactionIndex: batchIndex,
    member,
    programId: resolvedProgramId,
  });

  transactions.push(
    createWrapperTransaction({
      feePayer: member,
      recentBlockhash: blockhash,
      instructions: [proposalActivateIx],
    })
  );

  toast.loading('Waiting for wallet approval...', { id: 'transaction', duration: Infinity });
  const signatures: TransactionSignature[] = [];

  for (let i = 0; i < transactions.length; i += 1) {
    const transaction = transactions[i];
    toast.loading(`Signing batch proposal transaction ${i + 1}/${transactions.length}...`, {
      id: 'transaction',
      duration: Infinity,
    });
    const signature = await sendRawWalletTransaction(wallet, connection, transaction, {
      skipPreflight: true,
      preflightCommitment: 'confirmed',
    });
    signatures.push(signature);

    toast.loading(`Confirming batch proposal transaction ${i + 1}/${transactions.length}...`, {
      id: 'transaction',
      duration: Infinity,
    });
    const [confirmed] = await waitForConfirmation(connection, [signature]);
    if (!confirmed) {
      throw `Batch proposal transaction ${i + 1} failed or timed out. Check ${signature}`;
    }
  }

  toast.info(`Sent batch proposal: ${signatures.join(', ')}`, { duration: 6000 });

  return signatures;
};
