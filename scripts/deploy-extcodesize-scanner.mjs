#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import solc from "solc";
import {
  ContractFactory,
  JsonRpcProvider,
  Wallet,
  formatEther,
  formatUnits,
  parseUnits,
} from "ethers";

const DEFAULT_RPC_URL = "http://127.0.0.1:32946";
const DEFAULT_DEVNET_PRIVATE_KEY =
  "0xbcdf20249abf0ed6d944c0288fad489e33f66b3960d9e6229c1cd214ed3bbe31";
const DEFAULT_SOURCE = "contracts/ExtcodesizeScanner.sol";
const DEFAULT_OUTPUT = "extcodesize-scanner-deployment.json";

const HELP = `
Deploy ExtcodesizeScanner.

Usage:
  npm run deploy:scanner -- [options]
  node scripts/deploy-extcodesize-scanner.mjs [options]

Options:
  --rpc-url URL             RPC URL (env: RPC_URL, default: ${DEFAULT_RPC_URL})
  --private-key HEX         Deployer private key (env: PRIVATE_KEY, default: first devnet prefund)
  --source PATH             Solidity source file (default: ${DEFAULT_SOURCE})
  --output PATH             Deployment JSON output (default: ${DEFAULT_OUTPUT})
  --gas-limit N             Deployment gas limit (env: GAS_LIMIT, optional)
  --max-fee-gwei N          Fixed maxFeePerGas in gwei (env: MAX_FEE_GWEI, optional)
  --priority-fee-gwei N     Priority fee in gwei (env: PRIORITY_FEE_GWEI, default: 1)
  --dry-run                 Compile and print metadata without sending a tx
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

function readOptionalBigInt(name, envName) {
  const raw = cliValue(name) ?? process.env[envName] ?? "";
  if (!raw) return undefined;
  const value = BigInt(raw);
  if (value <= 0n) throw new Error(`${name} must be greater than zero`);
  return value;
}

function normalizePrivateKey(value) {
  const prefixed = value.startsWith("0x") ? value : `0x${value}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) {
    throw new Error("private key must be 32 bytes hex");
  }
  return prefixed;
}

function byteLength(hex) {
  return hex === "0x" ? 0 : (hex.length - 2) / 2;
}

function compile(sourcePath) {
  const absoluteSource = path.resolve(sourcePath);
  const sourceName = path.relative(process.cwd(), absoluteSource);
  const input = {
    language: "Solidity",
    sources: {
      [sourceName]: {
        content: fs.readFileSync(absoluteSource, "utf8"),
      },
    },
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
      outputSelection: {
        "*": {
          "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"],
        },
      },
    },
  };

  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  for (const diagnostic of output.errors ?? []) {
    const line = diagnostic.formattedMessage ?? diagnostic.message;
    if (diagnostic.severity === "error") {
      console.error(line);
    } else {
      console.warn(line);
    }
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

async function main() {
  if (hasFlag("help") || hasFlag("h")) {
    console.log(HELP);
    return;
  }

  const rpcUrl = readString("rpc-url", "RPC_URL", DEFAULT_RPC_URL);
  const privateKey = normalizePrivateKey(
    readString("private-key", "PRIVATE_KEY", DEFAULT_DEVNET_PRIVATE_KEY),
  );
  const sourcePath = readString("source", "SOURCE", DEFAULT_SOURCE);
  const outputPath = readString("output", "OUTPUT", DEFAULT_OUTPUT);
  const gasLimit = readOptionalBigInt("gas-limit", "GAS_LIMIT");
  const compiled = compile(sourcePath);

  console.log(`source=${compiled.sourceName}`);
  console.log(`solc=${compiled.solcVersion}`);
  console.log(`creationCodeBytes=${byteLength(compiled.bytecode)}`);
  console.log(`runtimeCodeBytes=${byteLength(compiled.deployedBytecode)}`);

  if (hasFlag("dry-run")) {
    console.log("dryRun=true; no transaction sent");
    return;
  }

  const provider = new JsonRpcProvider(rpcUrl);
  const wallet = new Wallet(privateKey, provider);
  const network = await provider.getNetwork();
  const balance = await provider.getBalance(wallet.address);
  const factory = new ContractFactory(compiled.abi, compiled.bytecode, wallet);
  const overrides = {
    ...(await feeOverrides(provider)),
    ...(gasLimit ? { gasLimit } : {}),
  };

  console.log(`rpcUrl=${rpcUrl}`);
  console.log(`chainId=${network.chainId}`);
  console.log(`deployer=${wallet.address}`);
  console.log(`balance=${formatEther(balance)} ETH`);

  const contract = await factory.deploy(overrides);
  const deploymentTx = contract.deploymentTransaction();
  console.log(`txHash=${deploymentTx.hash}`);

  const receipt = await deploymentTx.wait(1);
  const address = await contract.getAddress();
  const deployment = {
    chainId: network.chainId.toString(),
    rpcUrl,
    deployer: wallet.address,
    contractAddress: address,
    transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
    effectiveGasPrice: receipt.gasPrice?.toString(),
    effectiveGasPriceGwei: receipt.gasPrice ? formatUnits(receipt.gasPrice, "gwei") : undefined,
    source: compiled.sourceName,
    solcVersion: compiled.solcVersion,
    abi: compiled.abi,
  };

  fs.writeFileSync(outputPath, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log(`contract=${address}`);
  console.log(`gasUsed=${receipt.gasUsed}`);
  console.log(`wrote=${outputPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
