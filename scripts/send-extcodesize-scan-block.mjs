#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  Contract,
  Interface,
  JsonRpcProvider,
  Transaction,
  Wallet,
  formatEther,
  formatUnits,
  parseUnits,
} from "ethers";

const DEFAULT_RPC_URL = "http://127.0.0.1:33019";
const DEFAULT_DEVNET_PRIVATE_KEY =
  "0xbcdf20249abf0ed6d944c0288fad489e33f66b3960d9e6229c1cd214ed3bbe31";
const DEFAULT_DEPLOYMENT = "extcodesize-scanner-deployment.json";
const DEFAULT_GAS_LIMIT = 16_000_000n;
const DEFAULT_CHUNK_SIZE = 4_000;
const ADDRESS_SPACE = 1n << 160n;

const FALLBACK_ABI = [
  "function FIRST_CONTRACT() view returns (address)",
  "function LAST_CONTRACT() view returns (address)",
  "function nextContract() view returns (address)",
  "function reset(address start)",
  "function scanTo(address to,uint256 stride) returns (uint256 visited,uint256 totalCodeBytes,uint256 mismatches)",
  "function aggregateVisited() view returns (uint256)",
  "function aggregateTotalCodeBytes() view returns (uint256)",
  "function aggregateMismatches() view returns (uint256)",
  "event ScanRangeComplete(uint256 indexed stride,address indexed fromContract,address indexed toContract,uint256 visited,uint256 totalCodeBytes,uint256 mismatches,address lastVisitedContract,address nextContract)",
];

const HELP = `
Broadcast reset + all ExtcodesizeScanner.scanTo(to, stride) chunks together.

Usage:
  node scripts/send-extcodesize-scan-block.mjs [options]

Options:
  --rpc-url URL             RPC URL (env: RPC_URL, default: ${DEFAULT_RPC_URL})
  --private-key HEX         Sender private key (env: PRIVATE_KEY, default: first devnet prefund)
  --deployment PATH         Deployment JSON (default: ${DEFAULT_DEPLOYMENT})
  --contract ADDRESS        Contract address; overrides deployment file
  --to ADDRESS              Final inclusive bound (env: TO, default: contract LAST_CONTRACT)
  --chunk-size N            Address count covered per tx (env: CHUNK_SIZE, default: ${DEFAULT_CHUNK_SIZE})
  --stride N                Address increment inside each chunk (env: STRIDE, default: 1)
  --full-passes N           Full 20k scan passes to include (env: FULL_PASSES, default: 1)
  --partial-count N         Extra addresses to scan after full passes (env: PARTIAL_COUNT, default: 0)
  --gas-limit N             Tx gas limit per chunk/reset (env: GAS_LIMIT, default: ${DEFAULT_GAS_LIMIT})
  --auto-gas-limit          Size each tx gas limit from its address count
  --reset-gas-limit N       Reset tx gas limit with --auto-gas-limit (env: RESET_GAS_LIMIT, default: 100000)
  --scan-gas-per-address N  Auto gas per scanned address (env: SCAN_GAS_PER_ADDRESS, default: 2820)
  --scan-gas-padding N      Auto gas padding for non-first scan chunks (env: SCAN_GAS_PADDING, default: 100000)
  --first-scan-gas-padding N Auto gas padding for first scan chunk after reset (env: FIRST_SCAN_GAS_PADDING, default: 350000)
  --sequential-broadcast    Send txs one-by-one instead of pre-signing and broadcasting concurrently
  --max-fee-gwei N          Fixed maxFeePerGas in gwei (env: MAX_FEE_GWEI, optional)
  --priority-fee-gwei N     Priority fee in gwei (env: PRIORITY_FEE_GWEI, default: 1)
  --confirmations N         Confirmations to wait for (env: CONFIRMATIONS, default: 1)
  --no-wait-new-block       Do not wait for a fresh block before broadcasting
  --no-drop-caches          Do not run sync + drop_caches before broadcasting
  --help                    Show this help
`.trim();

function cliValue(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`--${name} requires a value`);
  return value;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function readString(name, envName, defaultValue) {
  return cliValue(name) ?? process.env[envName] ?? defaultValue;
}

function readOptionalString(name, envName) {
  return cliValue(name) ?? process.env[envName] ?? "";
}

function readBigInt(name, envName, defaultValue) {
  const raw = readString(name, envName, defaultValue.toString());
  const value = BigInt(raw);
  if (value <= 0n) throw new Error(`${name} must be greater than zero`);
  return value;
}

function readInt(name, envName, defaultValue) {
  const raw = readString(name, envName, String(defaultValue));
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer, got ${raw}`);
  }
  return value;
}

function readNonNegativeInt(name, envName, defaultValue) {
  const raw = readString(name, envName, String(defaultValue));
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer, got ${raw}`);
  }
  return value;
}

function normalizePrivateKey(value) {
  const prefixed = value.startsWith("0x") ? value : `0x${value}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) throw new Error("private key must be 32 bytes hex");
  return prefixed;
}

function normalizeAddress(value, name) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`${name} must be a 20-byte hex address`);
  return value;
}

function addressToBigInt(address) {
  return BigInt(normalizeAddress(address, "address"));
}

function bigIntToAddress(value) {
  if (value < 0n || value >= ADDRESS_SPACE) throw new Error(`address value out of range: ${value}`);
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function minBigInt(a, b) {
  return a < b ? a : b;
}

function loadDeployment(path) {
  if (!fs.existsSync(path)) return {};
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function feeOverrides(provider) {
  const priority = parseUnits(readString("priority-fee-gwei", "PRIORITY_FEE_GWEI", "1"), "gwei");
  const maxFeeGwei = readString("max-fee-gwei", "MAX_FEE_GWEI", "");
  if (maxFeeGwei) {
    return {
      type: 2,
      maxFeePerGas: parseUnits(maxFeeGwei, "gwei"),
      maxPriorityFeePerGas: priority,
    };
  }

  const block = await provider.getBlock("latest");
  if (block?.baseFeePerGas != null) {
    return {
      type: 2,
      maxFeePerGas: block.baseFeePerGas * 4n + priority,
      maxPriorityFeePerGas: priority,
    };
  }

  const feeData = await provider.getFeeData();
  return { gasPrice: feeData.gasPrice ?? priority };
}

async function waitForNewBlock(provider) {
  const start = await provider.getBlockNumber();
  console.log(`waitStartBlock=${start}`);
  for (;;) {
    await sleep(200);
    const current = await provider.getBlockNumber();
    if (current > start) {
      console.log(`waitEndBlock=${current}`);
      return current;
    }
  }
}

function dropCaches() {
  execFileSync("sync", { stdio: "inherit" });
  fs.writeFileSync("/proc/sys/vm/drop_caches", "3\n");
  console.log("droppedCaches=3");
}

function parseScanEvent(iface, receipt) {
  for (const log of receipt.logs) {
    try {
      const event = iface.parseLog(log);
      if (event?.name === "ScanRangeComplete") return event;
    } catch {
      // Ignore unrelated logs.
    }
  }
  throw new Error(`ScanRangeComplete event missing from tx ${receipt.hash}`);
}

function scanGasLimitForCount(
  count,
  isFirstInPass,
  gasPerAddress,
  scanGasPadding,
  firstScanGasPadding,
) {
  const margin = isFirstInPass ? firstScanGasPadding : scanGasPadding;
  return BigInt(count) * gasPerAddress + margin;
}

function buildScanPlan(firstValue, finalToValue, fullPasses, partialCount, chunkSize) {
  const totalContracts = Number(finalToValue - firstValue + 1n);
  if (partialCount > totalContracts) {
    throw new Error(`partial-count exceeds contract count: ${partialCount} > ${totalContracts}`);
  }

  const passes = [];
  for (let pass = 0; pass < fullPasses; pass++) {
    passes.push({ pass, count: totalContracts });
  }
  if (partialCount > 0) {
    passes.push({ pass: fullPasses, count: partialCount });
  }

  const plan = [];
  for (const { pass, count } of passes) {
    plan.push({ type: "reset", pass });

    let offset = 0;
    let chunk = 0;
    while (offset < count) {
      const size = Math.min(chunkSize, count - offset);
      const from = firstValue + BigInt(offset);
      const to = from + BigInt(size - 1);
      plan.push({
        type: "scan",
        pass,
        chunk,
        from: bigIntToAddress(from),
        to: bigIntToAddress(to),
        count: size,
        isFirstInPass: chunk === 0,
      });
      offset += size;
      chunk++;
    }
  }
  return plan;
}

async function main() {
  if (hasFlag("help") || hasFlag("h")) {
    console.log(HELP);
    return;
  }

  const rpcUrl = readString("rpc-url", "RPC_URL", DEFAULT_RPC_URL);
  const privateKey = normalizePrivateKey(
    readString("private-key", "PRIVATE_KEY", DEFAULT_DEVNET_PRIVATE_KEY),
  );
  const deploymentPath = readString("deployment", "DEPLOYMENT", DEFAULT_DEPLOYMENT);
  const deployment = loadDeployment(deploymentPath);
  const contractAddress = normalizeAddress(
    readString("contract", "CONTRACT", deployment.contractAddress ?? ""),
    "contract",
  );
  const stride = readBigInt("stride", "STRIDE", 1n);
  const chunkSize = readInt("chunk-size", "CHUNK_SIZE", DEFAULT_CHUNK_SIZE);
  const fullPasses = readNonNegativeInt("full-passes", "FULL_PASSES", 1);
  const partialCount = readNonNegativeInt("partial-count", "PARTIAL_COUNT", 0);
  const gasLimit = readBigInt("gas-limit", "GAS_LIMIT", DEFAULT_GAS_LIMIT);
  const resetGasLimit = readBigInt("reset-gas-limit", "RESET_GAS_LIMIT", 100_000n);
  const scanGasPerAddress = readBigInt("scan-gas-per-address", "SCAN_GAS_PER_ADDRESS", 2_820n);
  const scanGasPadding = readBigInt("scan-gas-padding", "SCAN_GAS_PADDING", 100_000n);
  const firstScanGasPadding = readBigInt(
    "first-scan-gas-padding",
    "FIRST_SCAN_GAS_PADDING",
    350_000n,
  );
  const autoGasLimit = hasFlag("auto-gas-limit");
  const confirmations = readInt("confirmations", "CONFIRMATIONS", 1);
  const abi = deployment.abi ?? FALLBACK_ABI;

  const provider = new JsonRpcProvider(rpcUrl);
  const wallet = new Wallet(privateKey, provider);
  const contract = new Contract(contractAddress, abi, wallet);
  const iface = new Interface(abi);
  const network = await provider.getNetwork();
  const balance = await provider.getBalance(wallet.address);
  const firstContract = await contract.FIRST_CONTRACT();
  const lastContract = await contract.LAST_CONTRACT();
  const finalTo = readOptionalString("to", "TO") || lastContract;
  const startValue = addressToBigInt(firstContract);
  const finalToValue = addressToBigInt(normalizeAddress(finalTo, "to"));
  const lastValue = addressToBigInt(lastContract);

  if (finalToValue > lastValue) throw new Error(`final to exceeds LAST_CONTRACT: ${finalTo}`);

  const plan = buildScanPlan(startValue, finalToValue, fullPasses, partialCount, chunkSize);
  const plannedScanTxs = plan.filter((item) => item.type === "scan");

  console.log(`rpcUrl=${rpcUrl}`);
  console.log(`chainId=${network.chainId}`);
  console.log(`sender=${wallet.address}`);
  console.log(`balance=${formatEther(balance)} ETH`);
  console.log(`contract=${contractAddress}`);
  console.log(`firstContract=${firstContract}`);
  console.log(`lastContract=${lastContract}`);
  console.log(`finalTo=${finalTo}`);
  console.log(`chunkSize=${chunkSize}`);
  console.log(`stride=${stride}`);
  console.log(`fullPasses=${fullPasses}`);
  console.log(`partialCount=${partialCount}`);
  console.log(`gasLimit=${gasLimit}`);
  console.log(`autoGasLimit=${autoGasLimit}`);
  console.log(`resetGasLimit=${resetGasLimit}`);
  console.log(`scanGasPerAddress=${scanGasPerAddress}`);
  console.log(`scanGasPadding=${scanGasPadding}`);
  console.log(`firstScanGasPadding=${firstScanGasPadding}`);
  console.log(`plannedScanTxs=${plannedScanTxs.length}`);
  console.log(`plannedResetTxs=${plan.length - plannedScanTxs.length}`);

  const fees = await feeOverrides(provider);
  let nonce = await provider.getTransactionCount(wallet.address, "pending");
  console.log(`startNonce=${nonce}`);
  console.log(
    `maxFeePerGasGwei=${fees.maxFeePerGas ? formatUnits(fees.maxFeePerGas, "gwei") : "n/a"}`,
  );
  console.log(
    `maxPriorityFeePerGasGwei=${
      fees.maxPriorityFeePerGas ? formatUnits(fees.maxPriorityFeePerGas, "gwei") : "n/a"
    }`,
  );

  const signed = [];
  for (const item of plan) {
    if (item.type === "reset") {
      const reset = await contract["reset(address)"].populateTransaction(firstContract);
      const tx = {
        chainId: network.chainId,
        to: contractAddress,
        data: reset.data,
        gasLimit: autoGasLimit ? resetGasLimit : gasLimit,
        nonce: nonce++,
        ...fees,
      };
      const raw = await wallet.signTransaction(tx);
      const hash = Transaction.from(raw).hash;
      signed.push({ ...item, raw, hash });
      console.log(`pass=${item.pass} resetTxHash=${hash}`);
      continue;
    }

    const populated = await contract["scanTo(address,uint256)"].populateTransaction(item.to, stride);
    const txGasLimit = autoGasLimit
      ? scanGasLimitForCount(
          item.count,
          item.isFirstInPass,
          scanGasPerAddress,
          scanGasPadding,
          firstScanGasPadding,
        )
      : gasLimit;
    const tx = {
      chainId: network.chainId,
      to: contractAddress,
      data: populated.data,
      gasLimit: txGasLimit,
      nonce: nonce++,
      ...fees,
    };
    const raw = await wallet.signTransaction(tx);
    const hash = Transaction.from(raw).hash;
    signed.push({ ...item, raw, hash });
    console.log(
      `pass=${item.pass} chunk=${item.chunk} count=${item.count} gasLimit=${txGasLimit} to=${item.to} txHash=${hash}`,
    );
  }

  if (!hasFlag("no-wait-new-block")) await waitForNewBlock(provider);
  if (!hasFlag("no-drop-caches")) dropCaches();

  const sent = hasFlag("sequential-broadcast")
    ? []
    : await Promise.all(
        signed.map(async (item) => ({ ...item, tx: await provider.broadcastTransaction(item.raw) })),
      );
  if (hasFlag("sequential-broadcast")) {
    for (const item of signed) {
      sent.push({ ...item, tx: await provider.broadcastTransaction(item.raw) });
    }
  }
  console.log(`broadcastedTxs=${sent.length}`);

  const receipts = [];
  for (const item of sent) {
    receipts.push(await provider.waitForTransaction(item.hash, confirmations, 240_000));
  }

  let totalVisited = 0n;
  let totalCodeBytes = 0n;
  let totalMismatches = 0n;
  let totalGasUsed = 0n;
  const scanBlocks = new Set();
  const allBlocks = new Set();

  for (let i = 0; i < sent.length; i++) {
    const item = sent[i];
    const receipt = receipts[i];
    totalGasUsed += receipt.gasUsed;
    allBlocks.add(receipt.blockNumber);

    if (item.type === "reset") {
      console.log(`pass=${item.pass} resetBlockNumber=${receipt.blockNumber}`);
      console.log(`pass=${item.pass} resetGasUsed=${receipt.gasUsed}`);
      continue;
    }

    const event = parseScanEvent(iface, receipt);
    const visited = event.args.visited;
    const codeBytes = event.args.totalCodeBytes;
    const mismatches = event.args.mismatches;
    totalVisited += visited;
    totalCodeBytes += codeBytes;
    totalMismatches += mismatches;
    scanBlocks.add(receipt.blockNumber);
    console.log(`pass=${item.pass} chunk=${item.chunk} status=${receipt.status}`);
    console.log(`pass=${item.pass} chunk=${item.chunk} blockNumber=${receipt.blockNumber}`);
    console.log(`pass=${item.pass} chunk=${item.chunk} gasUsed=${receipt.gasUsed}`);
    console.log(`pass=${item.pass} chunk=${item.chunk} visited=${visited}`);
    console.log(`pass=${item.pass} chunk=${item.chunk} totalCodeBytes=${codeBytes}`);
    console.log(`pass=${item.pass} chunk=${item.chunk} mismatches=${mismatches}`);
  }

  console.log(`allBlocks=${[...allBlocks].join(",")}`);
  console.log(`singleBlock=${allBlocks.size === 1}`);
  console.log(`scanBlocks=${[...scanBlocks].join(",")}`);
  console.log(`singleScanBlock=${scanBlocks.size === 1}`);
  console.log(`doneVisited=${totalVisited}`);
  console.log(`doneTotalCodeBytes=${totalCodeBytes}`);
  console.log(`doneMismatches=${totalMismatches}`);
  console.log(`doneGasUsedIncludingReset=${totalGasUsed}`);
  console.log(`contractAggregateVisited=${await contract.aggregateVisited()}`);
  console.log(`contractAggregateTotalCodeBytes=${await contract.aggregateTotalCodeBytes()}`);
  console.log(`contractAggregateMismatches=${await contract.aggregateMismatches()}`);
  console.log(`contractNextContract=${await contract.nextContract()}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
