#!/usr/bin/env node
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  JsonRpcProvider,
  Wallet,
  formatEther,
  formatUnits,
  getCreateAddress,
  parseUnits,
} from "ethers";

const DEFAULT_RPC_URL = "http://127.0.0.1:32769";
const DEFAULT_DEVNET_PRIVATE_KEY =
  "0xbcdf20249abf0ed6d944c0288fad489e33f66b3960d9e6229c1cd214ed3bbe31";

const HELP = `
Deploy many contracts whose deployed runtime code is exactly SIZE_KB KiB.

Defaults target the current bal-devnet3-64kb Kurtosis geth RPC.

Usage:
  npm run deploy -- [options]
  node deploy-63kb-contracts.mjs [options]

Options:
  --rpc-url URL             RPC URL (env: RPC_URL, default: ${DEFAULT_RPC_URL})
  --private-key HEX         Deployer private key (env: PRIVATE_KEY, default: first devnet prefund)
  --count N                 Number of contracts to deploy (env: COUNT, default: 60000)
  --size-kb N               Runtime bytecode size in KiB (env: SIZE_KB, default: 63)
  --gas-limit N             Gas limit per deployment (env: GAS_LIMIT, default: 80000000)
  --txs-per-block N         New txs to submit per observed block (env: TXS_PER_BLOCK, default: 1)
  --pending-window N        Max in-flight txs from this account (env: PENDING_WINDOW, default: 16)
  --confirmations N         Receipt confirmations to wait for (env: CONFIRMATIONS, default: 1)
  --fee-multiplier N        Multiplier applied to current base fee (env: FEE_MULTIPLIER, default: 2)
  --max-fee-gwei N          Fixed maxFeePerGas in gwei (env: MAX_FEE_GWEI, optional)
  --priority-fee-gwei N     Priority fee in gwei (env: PRIORITY_FEE_GWEI, default: 1)
  --verify-every N          Verify deployed code size every N receipts (env: VERIFY_EVERY, default: 1)
  --no-verify               Disable deployed code-size checks
  --progress-file PATH      JSONL progress output (env: PROGRESS_FILE, default: ./deploy-progress.jsonl)
  --dry-run                 Validate constructor output and print config without sending txs
  --help                    Show this help
`.trim();

function cliValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function readString(name, envName, defaultValue) {
  return cliValue(name) ?? process.env[envName] ?? defaultValue;
}

function readInt(name, envName, defaultValue) {
  const raw = readString(name, envName, String(defaultValue));
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer, got ${raw}`);
  }
  return value;
}

function readNumber(name, envName, defaultValue) {
  const raw = readString(name, envName, String(defaultValue));
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number, got ${raw}`);
  }
  return value;
}

function normalizePrivateKey(value) {
  const prefixed = value.startsWith("0x") ? value : `0x${value}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) {
    throw new Error("private key must be 32 bytes hex");
  }
  return prefixed;
}

function pushInt(value) {
  if (value <= 0n) return "5f";
  let hex = value.toString(16);
  if (hex.length % 2 === 1) hex = `0${hex}`;
  const byteLength = hex.length / 2;
  if (byteLength > 32) {
    throw new Error(`integer too large for PUSH32: ${value}`);
  }
  return `${(0x5f + byteLength).toString(16).padStart(2, "0")}${hex}`;
}

function zeroRuntimeInitcode(sizeBytes) {
  if (sizeBytes <= 0) throw new Error("runtime size must be positive");
  // Return SIZE bytes from zero-initialized memory offset 0. The deployed code is all STOP opcodes.
  return `0x${pushInt(BigInt(sizeBytes))}6000f3`;
}

function byteLength(hex) {
  return hex === "0x" ? 0 : (hex.length - 2) / 2;
}

function appendJsonl(path, event) {
  fs.appendFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

function parseOptions() {
  if (hasFlag("help") || hasFlag("h")) {
    console.log(HELP);
    process.exit(0);
  }

  const verifyDisabled = hasFlag("no-verify") || process.env.VERIFY === "false";
  return {
    rpcUrl: readString("rpc-url", "RPC_URL", DEFAULT_RPC_URL),
    privateKey: normalizePrivateKey(
      readString("private-key", "PRIVATE_KEY", DEFAULT_DEVNET_PRIVATE_KEY),
    ),
    count: readInt("count", "COUNT", 60_000),
    sizeKb: readInt("size-kb", "SIZE_KB", 63),
    gasLimit: BigInt(readInt("gas-limit", "GAS_LIMIT", 80_000_000)),
    txsPerBlock: readInt("txs-per-block", "TXS_PER_BLOCK", 1),
    pendingWindow: readInt("pending-window", "PENDING_WINDOW", 16),
    confirmations: readInt("confirmations", "CONFIRMATIONS", 1),
    feeMultiplier: readNumber("fee-multiplier", "FEE_MULTIPLIER", 2),
    maxFeeGwei: readString("max-fee-gwei", "MAX_FEE_GWEI", ""),
    priorityFeeGwei: readString("priority-fee-gwei", "PRIORITY_FEE_GWEI", "1"),
    verify: !verifyDisabled,
    verifyEvery: readInt("verify-every", "VERIFY_EVERY", 1),
    progressFile: readString("progress-file", "PROGRESS_FILE", "./deploy-progress.jsonl"),
    dryRun: hasFlag("dry-run"),
    pollMs: readInt("poll-ms", "POLL_MS", 1000),
  };
}

async function feeOverrides(provider, options) {
  const priority = parseUnits(options.priorityFeeGwei, "gwei");
  if (options.maxFeeGwei) {
    return {
      type: 2,
      maxFeePerGas: parseUnits(options.maxFeeGwei, "gwei"),
      maxPriorityFeePerGas: priority,
    };
  }

  const block = await provider.getBlock("latest");
  if (block?.baseFeePerGas != null) {
    const multiplier = BigInt(Math.ceil(options.feeMultiplier * 1000));
    return {
      type: 2,
      maxFeePerGas: (block.baseFeePerGas * multiplier) / 1000n + priority,
      maxPriorityFeePerGas: priority,
    };
  }

  const feeData = await provider.getFeeData();
  return { gasPrice: feeData.gasPrice ?? parseUnits("1", "gwei") };
}

async function verifyRuntime(provider, address, expectedBytes, blockTag) {
  const code = await provider.getCode(address, blockTag);
  const actualBytes = byteLength(code);
  if (actualBytes !== expectedBytes) {
    throw new Error(`bad code size at ${address}: expected ${expectedBytes}, got ${actualBytes}`);
  }
}

async function main() {
  const options = parseOptions();
  if (options.count === 0) throw new Error("count must be greater than zero");
  if (options.txsPerBlock === 0) throw new Error("txs-per-block must be greater than zero");
  if (options.pendingWindow === 0) throw new Error("pending-window must be greater than zero");
  if (options.verify && options.verifyEvery === 0) {
    throw new Error("verify-every must be greater than zero when verification is enabled");
  }

  const provider = new JsonRpcProvider(options.rpcUrl);
  const wallet = new Wallet(options.privateKey, provider);
  const runtimeBytes = options.sizeKb * 1024;
  const initCode = zeroRuntimeInitcode(runtimeBytes);
  const network = await provider.getNetwork();
  const balance = await provider.getBalance(wallet.address);
  const latestBlock = await provider.getBlock("latest");

  if (latestBlock?.gasLimit && options.gasLimit * BigInt(options.txsPerBlock) > latestBlock.gasLimit) {
    console.warn(
      `warning: txs-per-block * gas-limit exceeds latest block gas limit (${latestBlock.gasLimit})`,
    );
  }

  console.log(`rpcUrl=${options.rpcUrl}`);
  console.log(`chainId=${network.chainId}`);
  console.log(`deployer=${wallet.address}`);
  console.log(`balance=${formatEther(balance)} ETH`);
  console.log(`count=${options.count}`);
  console.log(`runtimeBytes=${runtimeBytes}`);
  console.log(`initCode=${initCode}`);
  console.log(`gasLimit=${options.gasLimit}`);
  console.log(`txsPerBlock=${options.txsPerBlock}`);
  console.log(`pendingWindow=${options.pendingWindow}`);
  console.log(`verify=${options.verify} verifyEvery=${options.verifyEvery}`);

  if (options.dryRun) {
    console.log("dryRun=true; no transactions sent");
    return;
  }

  let nextNonce = await provider.getTransactionCount(wallet.address, "pending");
  let nextIndex = 0;
  let mined = 0;
  let failed = 0;
  let lastSubmissionBlock = -1;
  const pending = new Map();

  appendJsonl(options.progressFile, {
    event: "start",
    chainId: network.chainId.toString(),
    deployer: wallet.address,
    count: options.count,
    runtimeBytes,
    initCode,
  });

  async function sendOne(currentBlock) {
    const index = nextIndex++;
    const nonce = nextNonce++;
    const address = getCreateAddress({ from: wallet.address, nonce });
    const fees = await feeOverrides(provider, options);
    const tx = await wallet.sendTransaction({
      data: initCode,
      gasLimit: options.gasLimit,
      nonce,
      ...fees,
    });

    pending.set(tx.hash, { index, nonce, address, blockSubmitted: currentBlock });
    appendJsonl(options.progressFile, {
      event: "sent",
      index,
      nonce,
      address,
      hash: tx.hash,
      blockSubmitted: currentBlock,
      maxFeePerGas: tx.maxFeePerGas?.toString(),
      gasPrice: tx.gasPrice?.toString(),
    });
  }

  async function pollReceipts(currentBlock) {
    for (const [hash, info] of [...pending]) {
      const receipt = await provider.getTransactionReceipt(hash);
      if (!receipt) continue;
      const confirmations = currentBlock - receipt.blockNumber + 1;
      if (confirmations < options.confirmations) continue;

      pending.delete(hash);
      if (receipt.status !== 1) {
        failed++;
        appendJsonl(options.progressFile, {
          event: "failed",
          ...info,
          hash,
          blockNumber: receipt.blockNumber,
          gasUsed: receipt.gasUsed.toString(),
        });
        console.error(`failed index=${info.index} nonce=${info.nonce} hash=${hash}`);
        continue;
      }

      if (options.verify && (info.index % options.verifyEvery === 0 || info.index === options.count - 1)) {
        await verifyRuntime(provider, info.address, runtimeBytes, receipt.blockNumber);
      }

      mined++;
      appendJsonl(options.progressFile, {
        event: "mined",
        ...info,
        hash,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed.toString(),
      });
    }
  }

  while (mined + failed < options.count) {
    const blockNumber = await provider.getBlockNumber();
    await pollReceipts(blockNumber);

    if (blockNumber !== lastSubmissionBlock && nextIndex < options.count) {
      lastSubmissionBlock = blockNumber;
      let submittedThisBlock = 0;
      while (
        submittedThisBlock < options.txsPerBlock &&
        pending.size < options.pendingWindow &&
        nextIndex < options.count
      ) {
        await sendOne(blockNumber);
        submittedThisBlock++;
      }
    }

    const feeData = await provider.getFeeData();
    const feeText = feeData.gasPrice ? `${formatUnits(feeData.gasPrice, "gwei")} gwei` : "n/a";
    console.log(
      `block=${blockNumber} sent=${nextIndex}/${options.count} mined=${mined} failed=${failed} pending=${pending.size} gasPrice=${feeText}`,
    );
    await sleep(options.pollMs);
  }

  appendJsonl(options.progressFile, { event: "done", mined, failed });
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
