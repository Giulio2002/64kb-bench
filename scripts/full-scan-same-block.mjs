#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import solc from "solc";
import {
  Contract,
  ContractFactory,
  Interface,
  JsonRpcProvider,
  Transaction,
  Wallet,
  formatEther,
  formatUnits,
  parseUnits,
} from "ethers";

const DEFAULT_ENCLAVE = "bal-devnet3-64kb";
const DEFAULT_DEPLOYMENT = "extcodesize-scanner-deployment.json";
const DEFAULT_SOURCE = "contracts/ExtcodesizeScanner.sol";
const DEFAULT_PRIVATE_KEY =
  "0xbcdf20249abf0ed6d944c0288fad489e33f66b3960d9e6229c1cd214ed3bbe31";
const DEFAULT_BASE_ADDRESS = "0x6400000000000000000000000000000000000000";
const DEFAULT_CONTRACT_COUNT = 40_000;
const DEFAULT_CHUNK_SIZE = 4_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const ADDRESS_SPACE = 1n << 160n;

const SERVICE_CANDIDATES = {
  geth: ["el-1-geth-lighthouse"],
  nethermind: ["el-2-nethermind-lighthouse"],
  reth: ["el-3-reth-lighthouse"],
  besu: ["el-4-besu-lighthouse"],
  erigon: ["el-5-erigon-lighthouse", "el-4-erigon-lighthouse"],
};

const HELP = `
Submit a full ExtcodesizeScanner scan and retry until all scan txs land in one block.

Usage:
  npm run scan:full-retry -- [options]
  node scripts/full-scan-same-block.mjs [options]

Options:
  --enclave NAME            Kurtosis enclave (env: ENCLAVE, default: ${DEFAULT_ENCLAVE})
  --rpc-url URL             Sender RPC URL; defaults to discovered geth RPC
  --private-key HEX         Sender private key (env: PRIVATE_KEY, default: first devnet prefund)
  --deployment PATH         Scanner deployment JSON (default: ${DEFAULT_DEPLOYMENT})
  --source PATH             Scanner source if deployment is missing/stale (default: ${DEFAULT_SOURCE})
  --contract ADDRESS        Scanner address; overrides deployment file
  --base-address ADDRESS    First preloaded contract (default: ${DEFAULT_BASE_ADDRESS})
  --contract-count N        Number of contracts to scan (env: CONTRACT_COUNT, default: ${DEFAULT_CONTRACT_COUNT})
  --chunk-size N            Contracts per scan tx (env: CHUNK_SIZE, default: ${DEFAULT_CHUNK_SIZE})
  --stride N                Address increment inside scanner (env: STRIDE, default: 1)
  --max-attempts N          Retry cap (env: MAX_ATTEMPTS, default: ${DEFAULT_MAX_ATTEMPTS})
  --auto-gas-limit          Auto-size scan tx gas (default: true)
  --no-auto-gas-limit       Use --gas-limit for every tx
  --gas-limit N             Fixed tx gas limit when auto gas is disabled (env: GAS_LIMIT, default: 16000000)
  --reset-gas-limit N       Reset tx gas limit with auto gas (env: RESET_GAS_LIMIT, default: 100000)
  --scan-gas-per-address N  Auto gas per scanned address (env: SCAN_GAS_PER_ADDRESS, default: 2820)
  --scan-gas-padding N      Auto gas padding per scan tx (env: SCAN_GAS_PADDING, default: 100000)
  --first-scan-gas-padding N Auto padding for first scan tx after reset (default: 350000)
  --max-fee-gwei N          Fixed maxFeePerGas in gwei (env: MAX_FEE_GWEI, optional)
  --priority-fee-gwei N     Priority fee in gwei (env: PRIORITY_FEE_GWEI, default: 1)
  --confirmations N         Confirmations to wait for (env: CONFIRMATIONS, default: 1)
  --log-lines N             Client log lines to inspect after success (env: LOG_LINES, default: 2000)
  --no-drop-before-retry    Do not sync/drop_caches after failed same-block attempt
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

function readInt(name, envName, defaultValue) {
  const raw = readString(name, envName, String(defaultValue));
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer, got ${raw}`);
  }
  return value;
}

function readBigInt(name, envName, defaultValue) {
  return BigInt(readInt(name, envName, Number(defaultValue)));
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

function stripAnsi(line) {
  return line.replace(/\x1b\[[0-9;]*m/g, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadJson(file) {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function byteLength(hex) {
  return hex === "0x" ? 0 : (hex.length - 2) / 2;
}

function compile(sourcePath) {
  const absoluteSource = path.resolve(sourcePath);
  const sourceName = path.relative(process.cwd(), absoluteSource);
  const input = {
    language: "Solidity",
    sources: { [sourceName]: { content: fs.readFileSync(absoluteSource, "utf8") } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  for (const diagnostic of output.errors ?? []) {
    const line = diagnostic.formattedMessage ?? diagnostic.message;
    if (diagnostic.severity === "error") console.error(line);
    else console.warn(line);
  }
  if (output.errors?.some((diagnostic) => diagnostic.severity === "error")) {
    throw new Error("solc compilation failed");
  }
  const contract = output.contracts[sourceName].ExtcodesizeScanner;
  return {
    abi: contract.abi,
    bytecode: `0x${contract.evm.bytecode.object}`,
    deployedBytecode: `0x${contract.evm.deployedBytecode.object}`,
    sourceName,
    solcVersion: solc.version(),
  };
}

function discoverRpcUrls(enclave) {
  const output = execFileSync("kurtosis", ["enclave", "inspect", enclave], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  const urls = {};
  let currentClient = "";
  for (const line of output.split("\n")) {
    for (const [client, services] of Object.entries(SERVICE_CANDIDATES)) {
      if (services.some((service) => line.includes(service))) currentClient = client;
    }
    if (!currentClient) continue;
    const match = line.match(/(?:rpc|ws-rpc):\s+8545\/tcp\s+->\s+127\.0\.0\.1:(\d+)/);
    if (match) urls[currentClient] = `http://127.0.0.1:${match[1]}`;
  }
  return urls;
}

async function feeOverrides(provider) {
  const priority = parseUnits(readString("priority-fee-gwei", "PRIORITY_FEE_GWEI", "1"), "gwei");
  const maxFeeGwei = readOptionalString("max-fee-gwei", "MAX_FEE_GWEI");
  if (maxFeeGwei) {
    return { type: 2, maxFeePerGas: parseUnits(maxFeeGwei, "gwei"), maxPriorityFeePerGas: priority };
  }
  const block = await provider.getBlock("latest");
  if (block?.baseFeePerGas != null) {
    return { type: 2, maxFeePerGas: block.baseFeePerGas * 4n + priority, maxPriorityFeePerGas: priority };
  }
  const feeData = await provider.getFeeData();
  return { gasPrice: feeData.gasPrice ?? priority };
}

async function ensureScanner(provider, wallet, options, deployment, contractOverride) {
  const network = await provider.getNetwork();
  const deployedAddress = contractOverride || deployment.contractAddress || "";
  if (deployedAddress) {
    normalizeAddress(deployedAddress, "contract");
    const code = await provider.getCode(deployedAddress);
    if (code !== "0x") {
      const abi = deployment.abi ?? compile(options.sourcePath).abi;
      return { address: deployedAddress, abi, deployed: false };
    }
    console.log(`scannerDeploymentStale=${deployedAddress}`);
  }

  const compiled = compile(options.sourcePath);
  const factory = new ContractFactory(compiled.abi, compiled.bytecode, wallet);
  const contract = await factory.deploy({ ...(await feeOverrides(provider)) });
  const tx = contract.deploymentTransaction();
  console.log(`deployScannerTx=${tx.hash}`);
  const receipt = await waitForReceipt(provider, tx.hash, options.confirmations);
  const address = await contract.getAddress();
  const nextDeployment = {
    chainId: network.chainId.toString(),
    rpcUrl: options.rpcUrl,
    deployer: wallet.address,
    contractAddress: address,
    transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
    source: compiled.sourceName,
    solcVersion: compiled.solcVersion,
    runtimeCodeBytes: byteLength(compiled.deployedBytecode),
    abi: compiled.abi,
  };
  fs.writeFileSync(options.deploymentPath, `${JSON.stringify(nextDeployment, null, 2)}\n`);
  console.log(`scanner=${address}`);
  console.log(`scannerGasUsed=${receipt.gasUsed}`);
  return { address, abi: compiled.abi, deployed: true };
}

function buildScanChunks(baseAddress, contractCount, chunkSize) {
  const first = addressToBigInt(baseAddress);
  const chunks = [];
  let offset = 0;
  while (offset < contractCount) {
    const count = Math.min(chunkSize, contractCount - offset);
    const from = first + BigInt(offset);
    chunks.push({
      index: chunks.length,
      from: bigIntToAddress(from),
      to: bigIntToAddress(from + BigInt(count - 1)),
      count,
      first: offset === 0,
    });
    offset += count;
  }
  return chunks;
}

function scanGasLimit(chunk, options) {
  if (!options.autoGasLimit) return options.gasLimit;
  const padding = chunk.first ? options.firstScanGasPadding : options.scanGasPadding;
  return BigInt(chunk.count) * options.scanGasPerAddress + padding;
}

async function waitForFreshBlock(provider) {
  const start = await provider.getBlockNumber();
  for (;;) {
    await sleep(200);
    const current = await provider.getBlockNumber();
    if (current > start) return current;
  }
}

async function waitForReceipt(provider, hash, confirmations, timeoutMs = 240_000) {
  const start = Date.now();
  for (;;) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${hash}`);
    let receipt = null;
    try {
      receipt = await provider.getTransactionReceipt(hash);
    } catch (error) {
      const message = error?.error?.message ?? error?.message ?? "";
      if (!message.includes("transaction indexing is in progress")) throw error;
    }
    if (receipt) {
      const current = await provider.getBlockNumber();
      if (current - receipt.blockNumber + 1 >= confirmations) return receipt;
    }
    await sleep(1000);
  }
}

function dropCaches() {
  execFileSync("sync", { stdio: "inherit" });
  fs.writeFileSync("/proc/sys/vm/drop_caches", "3\n");
  console.log("dropCaches=3");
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

async function submitAttempt(provider, wallet, contract, iface, chunks, options, attempt) {
  const network = await provider.getNetwork();
  const fees = await feeOverrides(provider);
  let nonce = await provider.getTransactionCount(wallet.address, "pending");
  const signed = [];

  const reset = await contract["reset(address)"].populateTransaction(options.baseAddress);
  const resetTx = {
    chainId: network.chainId,
    to: options.contractAddress,
    data: reset.data,
    gasLimit: options.autoGasLimit ? options.resetGasLimit : options.gasLimit,
    nonce: nonce++,
    ...fees,
  };
  const resetRaw = await wallet.signTransaction(resetTx);
  signed.push({ type: "reset", raw: resetRaw, hash: Transaction.from(resetRaw).hash });

  for (const chunk of chunks) {
    const populated = await contract["scanTo(address,uint256)"].populateTransaction(chunk.to, options.stride);
    const raw = await wallet.signTransaction({
      chainId: network.chainId,
      to: options.contractAddress,
      data: populated.data,
      gasLimit: scanGasLimit(chunk, options),
      nonce: nonce++,
      ...fees,
    });
    signed.push({ type: "scan", ...chunk, raw, hash: Transaction.from(raw).hash });
  }

  console.log(`attempt=${attempt} signedTxs=${signed.length} scanTxs=${chunks.length}`);
  console.log(
    `attempt=${attempt} maxFeePerGasGwei=${fees.maxFeePerGas ? formatUnits(fees.maxFeePerGas, "gwei") : "n/a"}`,
  );
  await waitForFreshBlock(provider);
  const sent = await Promise.all(
    signed.map(async (item) => ({ ...item, tx: await provider.broadcastTransaction(item.raw) })),
  );
  console.log(`attempt=${attempt} broadcastedTxs=${sent.length}`);

  const receipts = [];
  for (const item of sent) {
    receipts.push(await waitForReceipt(provider, item.hash, options.confirmations));
  }

  const scanBlocks = new Set();
  let totalVisited = 0n;
  let totalCodeBytes = 0n;
  let totalMismatches = 0n;
  let totalGasUsed = 0n;

  for (let i = 0; i < sent.length; i++) {
    const item = sent[i];
    const receipt = receipts[i];
    if (receipt.status !== 1) throw new Error(`tx failed: ${item.hash}`);
    totalGasUsed += receipt.gasUsed;
    if (item.type === "reset") {
      console.log(`attempt=${attempt} resetBlock=${receipt.blockNumber} resetGasUsed=${receipt.gasUsed}`);
      continue;
    }
    const event = parseScanEvent(iface, receipt);
    totalVisited += event.args.visited;
    totalCodeBytes += event.args.totalCodeBytes;
    totalMismatches += event.args.mismatches;
    scanBlocks.add(receipt.blockNumber);
    console.log(
      `attempt=${attempt} chunk=${item.index} block=${receipt.blockNumber} gasUsed=${receipt.gasUsed} visited=${event.args.visited} mismatches=${event.args.mismatches}`,
    );
  }

  return {
    ok: scanBlocks.size === 1,
    scanBlocks: [...scanBlocks].sort((a, b) => a - b),
    totalVisited,
    totalCodeBytes,
    totalMismatches,
    totalGasUsed,
  };
}

async function waitForClients(rpcUrls, blockNumber, blockHash) {
  const entries = Object.entries(rpcUrls);
  const deadline = Date.now() + 120_000;
  const seen = {};
  while (Date.now() < deadline) {
    await Promise.all(
      entries.map(async ([client, url]) => {
        if (seen[client]) return;
        try {
          const provider = new JsonRpcProvider(url);
          const block = await provider.getBlock(blockNumber);
          if (block?.hash?.toLowerCase() === blockHash.toLowerCase()) seen[client] = true;
        } catch {
          // Retry until deadline.
        }
      }),
    );
    if (Object.keys(seen).length === entries.length) return seen;
    await sleep(1000);
  }
  return seen;
}

function extractTimingLines(enclave, blockNumber, blockHash, logLines) {
  const shortHash = blockHash.slice(2, 8).toLowerCase();
  const byClient = {};
  for (const [client, services] of Object.entries(SERVICE_CANDIDATES)) {
    let output = "";
    let lastError = null;
    for (const service of services) {
      try {
        output = execFileSync("kurtosis", ["service", "logs", enclave, service, "-n", String(logLines)], {
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        });
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!output) {
      byClient[client] = [`logError=${lastError?.message ?? "no matching service"}`];
      continue;
    }
    const lines = output
      .split("\n")
      .map(stripAnsi)
      .filter((line) => {
        const lower = line.toLowerCase();
        return (
          lower.includes(blockHash.toLowerCase()) ||
          lower.includes(shortHash) ||
          lower.includes(`number=${blockNumber}`) ||
          lower.includes(`block=${blockNumber}`) ||
          lower.includes(`height=${blockNumber}`) ||
          lower.includes(`#${blockNumber}`) ||
          lower.includes(`block ${blockNumber}`)
        );
      });
    byClient[client] = lines.slice(-12);
  }
  return byClient;
}

async function main() {
  if (hasFlag("help") || hasFlag("h")) {
    console.log(HELP);
    return;
  }

  const enclave = readString("enclave", "ENCLAVE", DEFAULT_ENCLAVE);
  const rpcUrls = discoverRpcUrls(enclave);
  const rpcUrl = readOptionalString("rpc-url", "RPC_URL") || rpcUrls.geth;
  if (!rpcUrl) throw new Error("could not discover geth RPC; pass --rpc-url");

  const options = {
    enclave,
    rpcUrl,
    privateKey: normalizePrivateKey(readString("private-key", "PRIVATE_KEY", DEFAULT_PRIVATE_KEY)),
    deploymentPath: readString("deployment", "DEPLOYMENT", DEFAULT_DEPLOYMENT),
    sourcePath: readString("source", "SOURCE", DEFAULT_SOURCE),
    baseAddress: normalizeAddress(readString("base-address", "BASE_ADDRESS", DEFAULT_BASE_ADDRESS), "base-address"),
    contractCount: readInt("contract-count", "CONTRACT_COUNT", DEFAULT_CONTRACT_COUNT),
    chunkSize: readInt("chunk-size", "CHUNK_SIZE", DEFAULT_CHUNK_SIZE),
    stride: readBigInt("stride", "STRIDE", 1n),
    maxAttempts: readInt("max-attempts", "MAX_ATTEMPTS", DEFAULT_MAX_ATTEMPTS),
    autoGasLimit: !hasFlag("no-auto-gas-limit"),
    gasLimit: readBigInt("gas-limit", "GAS_LIMIT", 16_000_000n),
    resetGasLimit: readBigInt("reset-gas-limit", "RESET_GAS_LIMIT", 100_000n),
    scanGasPerAddress: readBigInt("scan-gas-per-address", "SCAN_GAS_PER_ADDRESS", 2_820n),
    scanGasPadding: readBigInt("scan-gas-padding", "SCAN_GAS_PADDING", 100_000n),
    firstScanGasPadding: readBigInt("first-scan-gas-padding", "FIRST_SCAN_GAS_PADDING", 350_000n),
    confirmations: readInt("confirmations", "CONFIRMATIONS", 1),
    logLines: readInt("log-lines", "LOG_LINES", 2000),
  };
  if (hasFlag("auto-gas-limit")) options.autoGasLimit = true;

  const provider = new JsonRpcProvider(rpcUrl);
  const wallet = new Wallet(options.privateKey, provider);
  const network = await provider.getNetwork();
  const balance = await provider.getBalance(wallet.address);
  const deployment = loadJson(options.deploymentPath);
  const scanner = await ensureScanner(
    provider,
    wallet,
    options,
    deployment,
    readOptionalString("contract", "CONTRACT"),
  );
  options.contractAddress = scanner.address;

  const contract = new Contract(scanner.address, scanner.abi, wallet);
  const iface = new Interface(scanner.abi);
  const chunks = buildScanChunks(options.baseAddress, options.contractCount, options.chunkSize);
  const lastAddress = bigIntToAddress(addressToBigInt(options.baseAddress) + BigInt(options.contractCount - 1));

  console.log(`enclave=${enclave}`);
  console.log(`rpcUrl=${rpcUrl}`);
  console.log(`chainId=${network.chainId}`);
  console.log(`sender=${wallet.address}`);
  console.log(`balance=${formatEther(balance)} ETH`);
  console.log(`scanner=${scanner.address}`);
  console.log(`baseAddress=${options.baseAddress}`);
  console.log(`lastAddress=${lastAddress}`);
  console.log(`contractCount=${options.contractCount}`);
  console.log(`chunkSize=${options.chunkSize}`);
  console.log(`scanTxs=${chunks.length}`);
  console.log(`autoGasLimit=${options.autoGasLimit}`);

  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    const result = await submitAttempt(provider, wallet, contract, iface, chunks, options, attempt);
    console.log(`attempt=${attempt} scanBlocks=${result.scanBlocks.join(",")}`);
    console.log(`attempt=${attempt} singleScanBlock=${result.ok}`);
    console.log(`attempt=${attempt} totalVisited=${result.totalVisited}`);
    console.log(`attempt=${attempt} totalCodeBytes=${result.totalCodeBytes}`);
    console.log(`attempt=${attempt} totalMismatches=${result.totalMismatches}`);
    console.log(`attempt=${attempt} totalGasUsed=${result.totalGasUsed}`);

    if (!result.ok) {
      if (attempt === options.maxAttempts) throw new Error("scan txs did not land in a single block");
      if (!hasFlag("no-drop-before-retry")) dropCaches();
      continue;
    }

    const blockNumber = result.scanBlocks[0];
    const block = await provider.getBlock(blockNumber);
    console.log(`successBlock=${blockNumber}`);
    console.log(`successBlockHash=${block.hash}`);
    await waitForClients(rpcUrls, blockNumber, block.hash);
    const timings = extractTimingLines(enclave, blockNumber, block.hash, options.logLines);
    for (const [client, lines] of Object.entries(timings)) {
      console.log(`client=${client} rpc=${rpcUrls[client] ?? "n/a"}`);
      if (lines.length === 0) {
        console.log(`client=${client} timingLine=none`);
      } else {
        for (const line of lines) console.log(`client=${client} timingLine=${line}`);
      }
    }
    return;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
