#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
from pathlib import Path


GENESIS_TARGETS = (
    ("genesis.json", "alloc"),
    ("besu.json", "alloc"),
    ("chainspec.json", "accounts"),
)

DEFAULT_BASE_ADDRESS = "0x6400000000000000000000000000000000000000"
MAX_ADDRESS = (1 << 160) - 1


def env_int(name, default):
    raw = os.environ.get(name, str(default))
    try:
        value = int(raw, 0)
    except ValueError as exc:
        raise SystemExit(f"{name} must be an integer, got {raw!r}") from exc
    if value < 0:
        raise SystemExit(f"{name} must be non-negative, got {raw!r}")
    return value


def env_string(name, default):
    return os.environ.get(name, default)


def normalize_address(value):
    address = value.lower()
    if address.startswith("0x"):
        address = address[2:]
    if len(address) != 40 or any(c not in "0123456789abcdef" for c in address):
        raise SystemExit(f"invalid base address: {value!r}")
    return int(address, 16)


def address_at(base, offset):
    value = base + offset
    if value > MAX_ADDRESS:
        raise SystemExit("generated address exceeds 160 bits")
    return f"0x{value:040x}"


def make_runtime_code(size_bytes, fill_byte):
    if fill_byte == "":
        raise SystemExit("fill byte must not be empty")
    fill = fill_byte.lower()
    if fill.startswith("0x"):
        fill = fill[2:]
    if len(fill) != 2 or any(c not in "0123456789abcdef" for c in fill):
        raise SystemExit(f"invalid fill byte: {fill_byte!r}")
    return "0x" + (fill * size_bytes)


def make_sparse_random_runtime_code(size_bytes, address, seed):
    if size_bytes <= 0:
        raise SystemExit("runtime code size must be greater than zero")

    address_bytes = bytes.fromhex(address[2:])
    seed_bytes = seed.encode("utf-8")
    marker = hashlib.sha256(seed_bytes + address_bytes).digest()
    code = bytearray(size_bytes)
    marker_size = min(len(marker), size_bytes)
    code[-marker_size:] = marker[:marker_size]
    return "0x" + code.hex()


def make_account_json(address, runtime_bytes, balance, fill_byte, random_seed):
    if fill_byte:
        runtime_code = make_runtime_code(runtime_bytes, fill_byte)
    else:
        runtime_code = make_sparse_random_runtime_code(runtime_bytes, address, random_seed)
    return json.dumps(
        {"balance": balance, "code": runtime_code, "storage": {}},
        separators=(",", ":"),
    )


def atomic_writer(path):
    tmp = path.with_suffix(path.suffix + ".tmp")
    return tmp, tmp.open("w", encoding="utf-8")


def write_addresses(
    path,
    addresses,
    count,
    runtime_bytes,
    base_address,
    balance,
    code_mode,
    random_seed,
):
    tmp, out = atomic_writer(path)
    with out:
        out.write("{")
        out.write(f'"count":{count},')
        out.write(f'"runtimeBytes":{runtime_bytes},')
        out.write(f'"baseAddress":{json.dumps(base_address)},')
        out.write(f'"balance":{json.dumps(balance)},')
        out.write(f'"codeMode":{json.dumps(code_mode)},')
        out.write(f'"randomSeed":{json.dumps(random_seed)},')
        out.write('"addresses":[')
        for index, address in enumerate(addresses):
            if index:
                out.write(",")
            out.write(json.dumps(address))
        out.write("]}\n")
    tmp.replace(path)


def stream_alloc_object(out, existing_alloc, addresses, account_json_for_address):
    out.write("{")
    first = True
    for address, account in existing_alloc.items():
        if not first:
            out.write(",")
        first = False
        out.write(json.dumps(address, separators=(",", ":")))
        out.write(":")
        json.dump(account, out, separators=(",", ":"))

    for address in addresses:
        if not first:
            out.write(",")
        first = False
        out.write(json.dumps(address, separators=(",", ":")))
        out.write(":")
        out.write(account_json_for_address(address))
    out.write("}")


def patch_genesis_file(path, alloc_key, addresses, account_json_for_address):
    with path.open("r", encoding="utf-8") as inp:
        document = json.load(inp)

    existing_alloc = document.get(alloc_key)
    if not isinstance(existing_alloc, dict):
        raise SystemExit(f"{path} does not contain a JSON object at {alloc_key!r}")

    existing_addresses = {address.lower() for address in existing_alloc}
    collisions = [address for address in addresses if address.lower() in existing_addresses]
    if collisions:
        raise SystemExit(f"{path} generated address collision: {collisions[0]}")

    tmp, out = atomic_writer(path)
    with out:
        out.write("{")
        first = True
        for key, value in document.items():
            if not first:
                out.write(",")
            first = False
            out.write(json.dumps(key, separators=(",", ":")))
            out.write(":")
            if key == alloc_key:
                stream_alloc_object(out, existing_alloc, addresses, account_json_for_address)
            else:
                json.dump(value, out, separators=(",", ":"))
        out.write("}\n")
    tmp.replace(path)


def parse_args():
    parser = argparse.ArgumentParser(
        description="Add deterministic bulk contract allocations to EL genesis files.",
    )
    parser.add_argument(
        "--metadata-dir",
        default=env_string("BULK_PRELOADED_CONTRACT_METADATA_DIR", "/data/metadata"),
        help="Directory containing genesis.json, besu.json, and chainspec.json.",
    )
    parser.add_argument(
        "--count",
        type=int,
        default=env_int("BULK_PRELOADED_CONTRACT_COUNT", 0),
        help="Number of contracts to preload. Zero disables the script.",
    )
    parser.add_argument(
        "--size-kb",
        type=int,
        default=env_int("BULK_PRELOADED_CONTRACT_SIZE_KB", 63),
        help="Runtime bytecode size per contract in KiB.",
    )
    parser.add_argument(
        "--base-address",
        default=env_string("BULK_PRELOADED_CONTRACT_BASE_ADDRESS", DEFAULT_BASE_ADDRESS),
        help="First address used for generated contracts.",
    )
    parser.add_argument(
        "--balance",
        default=env_string("BULK_PRELOADED_CONTRACT_BALANCE", "0"),
        help="Genesis balance assigned to each generated contract.",
    )
    parser.add_argument(
        "--fill-byte",
        default=env_string("BULK_PRELOADED_CONTRACT_FILL_BYTE", ""),
        help="Single byte repeated to form the runtime code. Empty means deterministic sparse-random code.",
    )
    parser.add_argument(
        "--random-seed",
        default=env_string(
            "BULK_PRELOADED_CONTRACT_RANDOM_SEED",
            "bulk-preloaded-contract-v1",
        ),
        help="Seed used when generating deterministic random runtime code.",
    )
    parser.add_argument(
        "--addresses-file",
        default=env_string(
            "BULK_PRELOADED_CONTRACT_ADDRESSES_FILE",
            "/data/metadata/preloaded-contract-addresses.json",
        ),
        help="JSON file receiving the generated address list.",
    )
    return parser.parse_args()


def main():
    args = parse_args()
    if args.count <= 0:
        print("bulk contract alloc generation disabled")
        return
    if args.size_kb <= 0:
        raise SystemExit("--size-kb must be greater than zero")

    metadata_dir = Path(args.metadata_dir)
    runtime_bytes = args.size_kb * 1024
    base = normalize_address(args.base_address)
    addresses = [address_at(base, index) for index in range(args.count)]
    code_mode = "repeat-fill" if args.fill_byte else "deterministic-sparse-random"

    def account_json_for_address(address):
        return make_account_json(
            address,
            runtime_bytes,
            args.balance,
            args.fill_byte,
            args.random_seed,
        )

    print(
        "adding bulk contract alloc: "
        f"count={args.count} runtimeBytes={runtime_bytes} base={addresses[0]} codeMode={code_mode}"
    )
    for filename, alloc_key in GENESIS_TARGETS:
        patch_genesis_file(
            metadata_dir / filename,
            alloc_key,
            addresses,
            account_json_for_address,
        )

    write_addresses(
        Path(args.addresses_file),
        addresses,
        args.count,
        runtime_bytes,
        args.base_address,
        args.balance,
        code_mode,
        args.random_seed,
    )
    print(f"wrote {args.count} addresses to {args.addresses_file}")


if __name__ == "__main__":
    main()
