import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import * as bs58 from 'bs58';
import { Button } from './ui/button';
import { formatTransactionError } from '@/lib/utils';
import { useEffect, useState } from 'react';
import * as multisig from '@sqds/multisig';
import { useWallet } from '@solana/wallet-adapter-react';
import { Message, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { Input } from './ui/input';
import { toast } from 'sonner';
import { simulateEncodedTransaction } from '@/lib/transaction/simulateEncodedTransaction';
import { importTransaction } from '@/lib/transaction/importTransaction';
import { importBatchTransactions } from '@/lib/transaction/importBatchTransactions';
import { useMultisigData } from '@/hooks/useMultisigData';
import { useAccess } from '@/hooks/useAccess';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import invariant from 'invariant';
import { VaultSelector } from './VaultSelector';
import TransactionNoteInput from './TransactionNoteInput';
import {
  decodeAndDeserialize,
  detectEphemeralSignersForBatchTransaction,
  detectEphemeralSignersForTransaction,
  parseEphemeralSigners,
  parseLookupTableAddresses,
} from '@/lib/transaction/decodeAndDeserialize';
import { useMultisig } from '@/hooks/useServices';

function parseTransactionMessages(input: string): string[] {
  return input
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function formatEphemeralSignerCounts(counts: number[]): string {
  return counts.length <= 1 ? String(counts[0] ?? 0) : counts.join(', ');
}

function parseEphemeralSignerCounts(value: string, expectedCount: number): number[] {
  const values = value
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);

  if (expectedCount === 0) {
    return [];
  }

  if (!values.length) {
    return Array(expectedCount).fill(0);
  }

  if (values.length === 1) {
    return Array(expectedCount).fill(parseEphemeralSigners(values[0]));
  }

  if (values.length !== expectedCount) {
    throw new Error(`Expected ${expectedCount} ephemeral signer counts, received ${values.length}`);
  }

  return values.map(parseEphemeralSigners);
}

function parseOptionalBatchIndex(value: string): bigint | null {
  const trimmedValue = value.trim();

  if (!trimmedValue) {
    return null;
  }

  if (!/^\d+$/.test(trimmedValue)) {
    throw new Error('Existing proposal/batch index must be a non-negative integer.');
  }

  return BigInt(trimmedValue);
}

const CreateTransaction = () => {
  const wallet = useWallet();
  const hasAccess = useAccess();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [tx, setTx] = useState('');
  const [open, setOpen] = useState(false);
  const [ephemeralSigners, setEphemeralSigners] = useState('0');
  const [ephemeralSignersManuallyEdited, setEphemeralSignersManuallyEdited] = useState(false);
  const [lookupTableAddresses, setLookupTableAddresses] = useState('');
  const [note, setNote] = useState('');
  const [isResumeBatchMode, setIsResumeBatchMode] = useState(false);
  const [resumeBatchIndexInput, setResumeBatchIndexInput] = useState('');
  const [detectedEphemeralSignerCounts, setDetectedEphemeralSignerCounts] = useState<number[]>([]);
  const [detectedEphemeralSignerIndexes, setDetectedEphemeralSignerIndexes] = useState<number[][]>([]);

  const { connection, multisigAddress, vaultIndex, programId } = useMultisigData();
  const { data: multisigInfo } = useMultisig();

  const nextTransactionIndex = multisigInfo
    ? BigInt(multisigInfo.transactionIndex.toString()) + BigInt(1)
    : null;
  const transactionMessages = parseTransactionMessages(tx);
  const isBatchImport = transactionMessages.length > 1 || isResumeBatchMode;

  useEffect(() => {
    let isCancelled = false;
    const messages = parseTransactionMessages(tx);

    let resumeBatchIndex: bigint | null = null;

    try {
      resumeBatchIndex = isResumeBatchMode ? parseOptionalBatchIndex(resumeBatchIndexInput) : null;
    } catch (error) {
      setDetectedEphemeralSignerCounts([]);
      setDetectedEphemeralSignerIndexes([]);
      if (!ephemeralSignersManuallyEdited) {
        setEphemeralSigners('0');
      }
      return;
    }

    const batchIndexForDetection = resumeBatchIndex ?? nextTransactionIndex;

    if (!messages.length || !multisigAddress || batchIndexForDetection == null) {
      setDetectedEphemeralSignerCounts([]);
      setDetectedEphemeralSignerIndexes([]);
      if (!ephemeralSignersManuallyEdited) {
        setEphemeralSigners('0');
      }
      return;
    }
    const resolvedBatchIndexForDetection = batchIndexForDetection;

    const updateEphemeralSignerDetection = async () => {
      try {
        const multisigPda = new PublicKey(multisigAddress);
        const additionalLookupTableAddresses = parseLookupTableAddresses(lookupTableAddresses);
        const decodedMessages = await Promise.all(
          messages.map((message) =>
            decodeAndDeserialize({
              tx: message,
              connection,
              additionalLookupTableAddresses,
            })
          )
        );

        const detections = decodedMessages.map(({ signerKeys }) => {
          if (messages.length === 1 && resumeBatchIndex == null) {
            return detectEphemeralSignersForTransaction({
              staticAccountKeys: signerKeys,
              multisigPda,
              transactionIndex: resolvedBatchIndexForDetection,
              programId,
            });
          }

          return detectEphemeralSignersForBatchTransaction({
            staticAccountKeys: signerKeys,
            multisigPda,
            batchIndex: resolvedBatchIndexForDetection,
            programId,
          });
        });
        const counts = detections.map((detection) => detection.ephemeralSigners);

        if (isCancelled) {
          return;
        }

        setDetectedEphemeralSignerCounts(counts);
        setDetectedEphemeralSignerIndexes(
          detections.map((detection) => detection.matchedEphemeralSignerIndexes)
        );
        if (!ephemeralSignersManuallyEdited) {
          setEphemeralSigners(formatEphemeralSignerCounts(counts));
        }
      } catch (error) {
        if (isCancelled) {
          return;
        }

        setDetectedEphemeralSignerCounts([]);
        setDetectedEphemeralSignerIndexes([]);
        if (!ephemeralSignersManuallyEdited) {
          setEphemeralSigners('0');
        }
      }
    };

    void updateEphemeralSignerDetection();

    return () => {
      isCancelled = true;
    };
  }, [
    connection,
    ephemeralSignersManuallyEdited,
    isResumeBatchMode,
    lookupTableAddresses,
    multisigAddress,
    nextTransactionIndex,
    programId,
    resumeBatchIndexInput,
    tx,
  ]);

  const getParsedImportOptions = () => {
    const messages = parseTransactionMessages(tx);

    if (!messages.length) {
      throw new Error('Paste at least one transaction message.');
    }

    const resumeBatchIndex = isResumeBatchMode ? parseOptionalBatchIndex(resumeBatchIndexInput) : null;

    if (isResumeBatchMode && resumeBatchIndex == null) {
      throw new Error('Enter an existing proposal/batch index, or turn off resume mode.');
    }

    return {
      transactionMessages: messages,
      additionalLookupTableAddresses: parseLookupTableAddresses(lookupTableAddresses),
      ephemeralSigners: parseEphemeralSignerCounts(ephemeralSigners, messages.length),
      resumeBatchIndex,
    };
  };

  const getDetectedEphemeralSignerDescription = () => {
    const hasMatchedSigner = detectedEphemeralSignerIndexes.some((indexes) => indexes.length > 0);

    if (!hasMatchedSigner) {
      return isBatchImport
        ? 'Auto-fills from the selected Squads batch PDA when imported messages match ephemeral signers.'
        : 'Auto-fills from the next Squads transaction PDA when the imported message matches an ephemeral signer.';
    }

    if (isBatchImport) {
      return `Auto-detected ephemeral signer counts per transaction: ${formatEphemeralSignerCounts(
        detectedEphemeralSignerCounts
      )}.`;
    }

    const indexes = detectedEphemeralSignerIndexes[0] ?? [];
    const count = detectedEphemeralSignerCounts[0] ?? 0;
    return `Auto-detected ${count} ephemeral signer${count === 1 ? '' : 's'} from signer index${
      indexes.length === 1 ? '' : 'es'
    } ${indexes.join(', ')}.`;
  };

  const getSampleMessage = async () => {
    invariant(programId, 'Program ID not found');
    invariant(multisigAddress, 'Multisig address not found. Please create a multisig first.');
    invariant(wallet.publicKey, 'Wallet ID not found');

    const memo = 'Hello from Solana land!';
    const vaultAddress = multisig.getVaultPda({
      index: vaultIndex,
      multisigPda: new PublicKey(multisigAddress),
      programId: programId,
    })[0];

    const dummyMessage = Message.compile({
      instructions: [
        new TransactionInstruction({
          keys: [
            {
              pubkey: wallet.publicKey,
              isSigner: true,
              isWritable: true,
            },
          ],
          data: Buffer.from(memo, 'utf-8'),
          programId: new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
        }),
      ],
      payerKey: vaultAddress,
      recentBlockhash: (await connection.getLatestBlockhash()).blockhash,
    });

    const encoded = bs58.default.encode(dummyMessage.serialize());

    setTx(encoded);
    setEphemeralSignersManuallyEdited(false);
  };

  return (
    <Dialog open={open} onOpenChange={setOpen} modal={false}>
      <DialogTrigger
        className={`h-10 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground ${!hasAccess ? `bg-primary/50 hover:bg-primary/50` : `hover:bg-primary/90`}`}
        disabled={!hasAccess}
      >
        Import Transaction
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import Transaction</DialogTitle>
          <DialogDescription>
            Propose one message as a transaction, or multiple messages as a batch proposal.
          </DialogDescription>
        </DialogHeader>
        <div className={`flex items-center justify-between gap-2`}>
          <p>Using Vault Index:</p>
          <VaultSelector />
        </div>
        <div className="space-y-2">
          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={isResumeBatchMode}
              onChange={(e) => {
                setIsResumeBatchMode(e.target.checked);
                setEphemeralSignersManuallyEdited(false);
                if (!e.target.checked) {
                  setResumeBatchIndexInput('');
                }
              }}
              className="h-3.5 w-3.5 accent-primary"
            />
            Resume an existing draft batch
          </label>
          <p className="text-xs text-muted-foreground">
            Leave off for unrelated new imports. Turn on only when continuing a draft batch proposal that already exists.
          </p>
          {isResumeBatchMode && (
            <div className="space-y-2">
              <label className="text-sm font-medium" htmlFor="import-existing-batch-index">
                Existing proposal/batch index
              </label>
              <Input
                id="import-existing-batch-index"
                type="text"
                placeholder={nextTransactionIndex ? `Current multisig index: ${multisigInfo?.transactionIndex.toString()}` : 'Example: 17'}
                value={resumeBatchIndexInput}
                onChange={(e) => {
                  setResumeBatchIndexInput(e.target.value);
                  setEphemeralSignersManuallyEdited(false);
                }}
              />
              <p className="text-xs text-muted-foreground">
                Enter the numeric proposal transaction index, not a batch transaction account or PDA.
              </p>
            </div>
          )}
        </div>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="import-transaction-message">
            Transaction messages
          </label>
          <textarea
            id="import-transaction-message"
            className="flex min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            placeholder="Paste one base58 encoded transaction message per line"
            value={tx}
            onChange={(e) => {
              setTx(e.target.value);
              setEphemeralSignersManuallyEdited(false);
            }}
          />
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label className="text-sm font-medium" htmlFor="import-transaction-ephemeral-signers">
              Ephemeral signers
            </label>
            <button
              type="button"
              className="text-xs text-muted-foreground underline hover:text-foreground"
              onClick={() => {
                setEphemeralSigners(formatEphemeralSignerCounts(detectedEphemeralSignerCounts));
                setEphemeralSignersManuallyEdited(false);
              }}
            >
              Use auto-detected {isBatchImport ? 'values' : 'value'}
            </button>
          </div>
          <Input
            id="import-transaction-ephemeral-signers"
            type="text"
            value={ephemeralSigners}
            onChange={(e) => {
              setEphemeralSigners(e.target.value);
              setEphemeralSignersManuallyEdited(true);
            }}
          />
          <p className="text-xs text-muted-foreground">{getDetectedEphemeralSignerDescription()}</p>
        </div>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="import-transaction-alts">
            Extra address lookup tables
          </label>
          <textarea
            id="import-transaction-alts"
            className="flex min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            placeholder="One lookup table address per line, space, or comma"
            value={lookupTableAddresses}
            onChange={(e) => setLookupTableAddresses(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            Existing lookup tables referenced by a v0 message are loaded automatically. Add extra
            lookup table addresses here to recompile the imported message against them before
            simulation and proposal.
          </p>
        </div>
        <TransactionNoteInput
          id="import-transaction-note"
          label="Note"
          value={note}
          onChange={setNote}
          description="Optional note/memo to include with the Squads transaction or batch proposal."
        />
        <div className="flex items-center justify-end gap-2">
          <Button
            disabled={isBatchImport}
            title={isBatchImport ? 'Batch messages may depend on earlier batch transactions.' : undefined}
            onClick={() => {
              toast('Note: Simulations may fail on alt-SVM', {
                description: 'Please verify via an explorer before submitting.',
              });
              toast.promise(
                (async () => {
                  const { transactionMessages: messages, additionalLookupTableAddresses } =
                    getParsedImportOptions();

                  for (const message of messages) {
                    await simulateEncodedTransaction({
                      tx: message,
                      connection,
                      wallet,
                      additionalLookupTableAddresses,
                    });
                  }
                })(),
                {
                  id: 'simulation',
                  loading: 'Building simulation...',
                  success: 'Simulation successful.',
                  error: (e) => formatTransactionError(e),
                }
              );
            }}
          >
            Simulate
          </Button>
          {multisigAddress && (
            <Button
              onClick={async () => {
                try {
                  const parsedOptions = getParsedImportOptions();
                  const memo = note.trim() || undefined;
                  const shouldImportBatch =
                    parsedOptions.transactionMessages.length > 1 ||
                    parsedOptions.resumeBatchIndex != null;
                  const signatures =
                    !shouldImportBatch
                      ? [
                          await importTransaction({
                            tx: parsedOptions.transactionMessages[0],
                            connection,
                            multisigPda: multisigAddress,
                            programId: programId.toBase58(),
                            vaultIndex,
                            wallet,
                            memo,
                            additionalLookupTableAddresses:
                              parsedOptions.additionalLookupTableAddresses,
                            ephemeralSigners: parsedOptions.ephemeralSigners[0],
                          }),
                        ]
                      : await importBatchTransactions({
                          txs: parsedOptions.transactionMessages,
                          connection,
                          multisigPda: multisigAddress,
                          programId: programId.toBase58(),
                          vaultIndex,
                          wallet,
                          memo,
                          additionalLookupTableAddresses:
                            parsedOptions.additionalLookupTableAddresses,
                          ephemeralSigners: parsedOptions.ephemeralSigners,
                          resumeBatchIndex: parsedOptions.resumeBatchIndex,
                        });

                  setNote('');
                  setResumeBatchIndexInput('');
                  setOpen(false);
                  toast.success(
                    !shouldImportBatch
                      ? `Transaction proposed. (${signatures[0]})`
                      : `Batch proposal ${parsedOptions.resumeBatchIndex ? 'resumed' : 'initiated'}. (${signatures.length} transactions)`,
                    { id: 'transaction' }
                  );
                  await Promise.all([
                    queryClient.invalidateQueries({ queryKey: ['transactions'] }),
                    queryClient.invalidateQueries({ queryKey: ['multisig', multisigAddress] }),
                  ]);
                  navigate('/transactions');
                } catch (e) {
                  toast.error(`Failed to propose: ${formatTransactionError(e)}`, {
                    id: 'transaction',
                  });
                }
              }}
            >
              {isBatchImport ? 'Import Batch' : 'Import'}
            </Button>
          )}
        </div>
        <button
          onClick={() => getSampleMessage()}
          disabled={!wallet || !wallet.publicKey}
          className="flex cursor-pointer justify-end text-xs text-stone-400 underline hover:text-stone-200"
        >
          Click to use a sample memo for testing
        </button>
      </DialogContent>
    </Dialog>
  );
};

export default CreateTransaction;
