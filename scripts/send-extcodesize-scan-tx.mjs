#!/usr/bin/env node
import fs from "node:fs";
import {
  Contract,
  Interface,
  JsonRpcProvider,
  Wallet,
  formatEther,
  formatUnits,
  parseUnits,
} from "ethers";

const DEFAULT_RPC_URL = "http://127.0.0.1:32946";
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
  "function reset()",
  "function reset(address start)",
  "function scanTo(address to) returns (uint256 visited,uint256 totalCodeBytes,uint256 mismatches)",
  "function scanTo(address to,uint256 stride) returns (uint256 visited,uint256 totalCodeBytes,uint256 mismatches)",
  "function aggregateVisited() view returns (uint256)",
  "function aggregateTotalCodeBytes() view returns (uint256)",
  "function aggregateMismatches() view returns (uint256)",
  "event CursorReset(address indexed nextContract)",
  "event ScanRangeComplete(uint256 indexed stride,address indexed fromContract,address indexed toContract,uint256 visited,uint256 totalCodeBytes,uint256 mismatches,address lastVisitedContract,address nextContract)",
];

const HELP = `
Send transactions that run ExtcodesizeScanner.scanTo(to, stride) in chunks.

Usage:
  npm run scan:scanner -- [options]
  node scripts/send-extcodesize-scan-tx.mjs [options]

Options:
  --rpc-url URL             RPC URL (env: RPC_URL, default: ${DEFAULT_RPC_URL})
  --private-key HEX         Sender private key (env: PRIVATE_KEY, default: first devnet prefund)
  --deployment PATH         Deployment JSON (default: ${DEFAULT_DEPLOYMENT})
  --contract ADDRESS        Contract address; overrides deployment file
  --to ADDRESS              Final inclusive bound (env: TO, default: contract LAST_CONTRACT)
  --chunk-size N            Address count covered per tx (env: CHUNK_SIZE, default: ${DEFAULT_CHUNK_SIZE})
  --stride N                Address increment inside each chunk (env: STRIDE, default: 1)
  --reset                   Reset cursor to FIRST_CONTRACT before sending chunks
  --start ADDRESS           Reset cursor to this address before sending chunks
  --gas-limit N             Tx gas limit per chunk (env: GAS_LIMIT, default: ${DEFAULT_GAS_LIMIT})
  --max-fee-gwei N          Fixed maxFeePerGas in gwei (env: MAX_FEE_GWEI, optional)
  --priority-fee-gwei N     Priority fee in gwei (env: PRIORITY_FEE_GWEI, default: 1)
  --confirmations N         Confirmations to wait for (env: CONFIRMATIONS, default: 1)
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

function normalizePrivateKey(value) {
  const prefixed = value.startsWith("0x") ? value : `0x${value}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) {
    throw new Error("private key must be 32 bytes hex");
  }
  return prefixed;
}

function normalizeAddress(value, name) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`${name} must be a 20-byte hex address`);
  }
  return value;
}

function addressToBigInt(address) {
  return BigInt(normalizeAddress(address, "address"));
}

function bigIntToAddress(value) {
  if (value < 0n || value >= ADDRESS_SPACE) {
    throw new Error(`address value out of range: ${value}`);
  }
  return `0x${value.toString(16).padStart(40, "0")}`;
}

function minBigInt(a, b) {
  return a < b ? a : b;
}

function loadDeployment(path) {
  if (!fs.existsSync(path)) return {};
  return JSON.parse(fs.readFileSync(path, "utf8"));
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
      maxFeePerGas: block.baseFeePerGas * 2n + priority,
      maxPriorityFeePerGas: priority,
    };
  }

  const feeData = await provider.getFeeData();
  return { gasPrice: feeData.gasPrice ?? priority };
}

function parseScanEvent(iface, receipt) {
  for (const log of receipt.logs) {
    try {
      const event = iface.parseLog(log);
      if (event?.name === "ScanRangeComplete") return event;
    } catch {
      // Ignore logs from other contracts.
    }
  }
  throw new Error(`ScanRangeComplete event missing from tx ${receipt.hash}`);
}

async function sendReset(contract, provider, start, gasLimit, confirmations) {
  const overrides = {
    gasLimit,
    ...(await feeOverrides(provider)),
  };
  const tx = await contract["reset(address)"](start, overrides);
  console.log(`resetTxHash=${tx.hash}`);
  const receipt = await tx.wait(confirmations);
  console.log(`resetBlockNumber=${receipt.blockNumber}`);
  console.log(`resetGasUsed=${receipt.gasUsed}`);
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
  const contractAddress = readString("contract", "CONTRACT", deployment.contractAddress ?? "");
  normalizeAddress(contractAddress, "contract");

  const stride = readBigInt("stride", "STRIDE", 1n);
  const chunkSize = readInt("chunk-size", "CHUNK_SIZE", DEFAULT_CHUNK_SIZE);
  const gasLimit = readBigInt("gas-limit", "GAS_LIMIT", DEFAULT_GAS_LIMIT);
  const confirmations = readInt("confirmations", "CONFIRMATIONS", 1);
  const abi = deployment.abi ?? FALLBACK_ABI;

  const provider = new JsonRpcProvider(rpcUrl);
  const wallet = new Wallet(privateKey, provider);
  const network = await provider.getNetwork();
  const balance = await provider.getBalance(wallet.address);
  const contract = new Contract(contractAddress, abi, wallet);
  const iface = new Interface(abi);

  const firstContract = await contract.FIRST_CONTRACT();
  const lastContract = await contract.LAST_CONTRACT();
  const requestedTo = readOptionalString("to", "TO");
  const finalTo = requestedTo ? normalizeAddress(requestedTo, "to") : lastContract;
  const start = readOptionalString("start", "START");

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
  console.log(`gasLimit=${gasLimit}`);

  if (hasFlag("reset") || start) {
    await sendReset(
      contract,
      provider,
      start ? normalizeAddress(start, "start") : firstContract,
      gasLimit,
      confirmations,
    );
  }

  let cursor = await contract.nextContract();
  let cursorValue = addressToBigInt(cursor);
  const finalToValue = addressToBigInt(finalTo);
  const lastValue = addressToBigInt(lastContract);

  if (finalToValue > lastValue) {
    throw new Error(`final to exceeds LAST_CONTRACT: ${finalTo}`);
  }
  if (cursorValue > finalToValue) {
    console.log(`nothingToScan=true cursor=${cursor} finalTo=${finalTo}`);
    return;
  }

  let chunks = 0;
  let totalVisited = 0n;
  let totalCodeBytes = 0n;
  let totalMismatches = 0n;
  let totalGasUsed = 0n;

  while (cursorValue <= finalToValue) {
    const chunkEndValue = minBigInt(finalToValue, cursorValue + BigInt(chunkSize) - 1n);
    const chunkEnd = bigIntToAddress(chunkEndValue);
    const overrides = {
      gasLimit,
      ...(await feeOverrides(provider)),
    };

    console.log(`chunk=${chunks} from=${cursor} to=${chunkEnd}`);
    const tx = await contract["scanTo(address,uint256)"](chunkEnd, stride, overrides);
    console.log(`chunk=${chunks} txHash=${tx.hash}`);

    const receipt = await tx.wait(confirmations);
    const event = parseScanEvent(iface, receipt);
    const visited = event.args.visited;
    const codeBytes = event.args.totalCodeBytes;
    const mismatches = event.args.mismatches;

    chunks++;
    totalVisited += visited;
    totalCodeBytes += codeBytes;
    totalMismatches += mismatches;
    totalGasUsed += receipt.gasUsed;
    cursor = event.args.nextContract;
    cursorValue = addressToBigInt(cursor);

    console.log(`chunk=${chunks - 1} status=${receipt.status}`);
    console.log(`chunk=${chunks - 1} blockNumber=${receipt.blockNumber}`);
    console.log(`chunk=${chunks - 1} gasUsed=${receipt.gasUsed}`);
    console.log(
      `chunk=${chunks - 1} effectiveGasPriceGwei=${
        receipt.gasPrice ? formatUnits(receipt.gasPrice, "gwei") : "n/a"
      }`,
    );
    console.log(`chunk=${chunks - 1} visited=${visited}`);
    console.log(`chunk=${chunks - 1} totalCodeBytes=${codeBytes}`);
    console.log(`chunk=${chunks - 1} mismatches=${mismatches}`);
    console.log(`chunk=${chunks - 1} nextContract=${cursor}`);
  }

  console.log(`doneChunks=${chunks}`);
  console.log(`doneVisited=${totalVisited}`);
  console.log(`doneTotalCodeBytes=${totalCodeBytes}`);
  console.log(`doneMismatches=${totalMismatches}`);
  console.log(`doneGasUsed=${totalGasUsed}`);
  console.log(`contractAggregateVisited=${await contract.aggregateVisited()}`);
  console.log(`contractAggregateTotalCodeBytes=${await contract.aggregateTotalCodeBytes()}`);
  console.log(`contractAggregateMismatches=${await contract.aggregateMismatches()}`);
  console.log(`contractNextContract=${await contract.nextContract()}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
