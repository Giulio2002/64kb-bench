package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const defaultBaseAddress = "0x6400000000000000000000000000000000000000"

type target struct {
	file     string
	allocKey string
}

var targets = []target{
	{"genesis.json", "alloc"},
	{"besu.json", "alloc"},
	{"chainspec.json", "accounts"},
}

func envString(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func envInt(name string, fallback int) int {
	raw := envString(name, strconv.Itoa(fallback))
	value, err := strconv.Atoi(raw)
	if err != nil || value < 0 {
		fatalf("%s must be a non-negative integer, got %q", name, raw)
	}
	return value
}

func fatalf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", args...)
	os.Exit(1)
}

func parseBaseAddress(raw string) []byte {
	addr := strings.TrimPrefix(strings.ToLower(raw), "0x")
	if len(addr) != 40 {
		fatalf("invalid base address %q", raw)
	}
	out, err := hex.DecodeString(addr)
	if err != nil {
		fatalf("invalid base address %q: %v", raw, err)
	}
	return out
}

func addressAt(base []byte, offset int) string {
	addr := append([]byte(nil), base...)
	carry := offset
	for i := len(addr) - 1; i >= 0 && carry > 0; i-- {
		sum := int(addr[i]) + (carry & 0xff)
		addr[i] = byte(sum)
		carry = (carry >> 8) + (sum >> 8)
	}
	if carry != 0 {
		fatalf("generated address exceeds 160 bits")
	}
	return "0x" + hex.EncodeToString(addr)
}

func writeCode(w *bufio.Writer, runtimeBytes int, address string, seed string) {
	w.WriteString(`"code":"0x`)
	addrBytes, err := hex.DecodeString(strings.TrimPrefix(address, "0x"))
	if err != nil {
		fatalf("invalid generated address %q: %v", address, err)
	}
	hash := sha256.New()
	hash.Write([]byte(seed))
	hash.Write(addrBytes)
	marker := hash.Sum(nil)
	markerSize := len(marker)
	if runtimeBytes < markerSize {
		markerSize = runtimeBytes
	}
	zeroBytes := runtimeBytes - markerSize
	for i := 0; i < zeroBytes; i++ {
		w.WriteString("00")
	}
	w.WriteString(hex.EncodeToString(marker[:markerSize]))
	w.WriteByte('"')
}

func writeGeneratedAccount(w *bufio.Writer, address string, runtimeBytes int, balance string, seed string) {
	w.WriteString(`{"balance":`)
	encodedBalance, _ := json.Marshal(balance)
	w.Write(encodedBalance)
	w.WriteByte(',')
	writeCode(w, runtimeBytes, address, seed)
	w.WriteString(`,"storage":{}}`)
}

func patchGenesisFile(path string, allocKey string, addresses []string, runtimeBytes int, balance string, seed string) {
	input, err := os.ReadFile(path)
	if err != nil {
		fatalf("read %s: %v", path, err)
	}
	var document map[string]json.RawMessage
	if err := json.Unmarshal(input, &document); err != nil {
		fatalf("parse %s: %v", path, err)
	}
	var alloc map[string]json.RawMessage
	if err := json.Unmarshal(document[allocKey], &alloc); err != nil {
		fatalf("parse %s.%s: %v", path, allocKey, err)
	}
	for _, address := range addresses {
		if _, exists := alloc[address]; exists {
			fatalf("%s generated address collision: %s", path, address)
		}
	}

	tmp := path + ".tmp"
	out, err := os.Create(tmp)
	if err != nil {
		fatalf("create %s: %v", tmp, err)
	}
	buffered := bufio.NewWriterSize(out, 1<<20)
	buffered.WriteByte('{')
	firstKey := true
	for key, value := range document {
		if !firstKey {
			buffered.WriteByte(',')
		}
		firstKey = false
		keyJSON, _ := json.Marshal(key)
		buffered.Write(keyJSON)
		buffered.WriteByte(':')
		if key != allocKey {
			buffered.Write(value)
			continue
		}
		buffered.WriteByte('{')
		firstAlloc := true
		for address, account := range alloc {
			if !firstAlloc {
				buffered.WriteByte(',')
			}
			firstAlloc = false
			addressJSON, _ := json.Marshal(address)
			buffered.Write(addressJSON)
			buffered.WriteByte(':')
			buffered.Write(account)
		}
		for _, address := range addresses {
			if !firstAlloc {
				buffered.WriteByte(',')
			}
			firstAlloc = false
			addressJSON, _ := json.Marshal(address)
			buffered.Write(addressJSON)
			buffered.WriteByte(':')
			writeGeneratedAccount(buffered, address, runtimeBytes, balance, seed)
		}
		buffered.WriteByte('}')
	}
	buffered.WriteString("}\n")
	if err := buffered.Flush(); err != nil {
		fatalf("flush %s: %v", tmp, err)
	}
	if err := out.Close(); err != nil {
		fatalf("close %s: %v", tmp, err)
	}
	if err := os.Rename(tmp, path); err != nil {
		fatalf("replace %s: %v", path, err)
	}
}

func writeAddresses(path string, addresses []string, runtimeBytes int, base string, balance string, seed string) {
	out, err := os.Create(path + ".tmp")
	if err != nil {
		fatalf("create addresses file: %v", err)
	}
	w := bufio.NewWriter(out)
	fmt.Fprintf(w, `{"count":%d,"runtimeBytes":%d,"baseAddress":%q,"balance":%q,"codeMode":"deterministic-sparse-random","randomSeed":%q,"addresses":[`, len(addresses), runtimeBytes, base, balance, seed)
	for i, address := range addresses {
		if i != 0 {
			w.WriteByte(',')
		}
		encoded, _ := json.Marshal(address)
		w.Write(encoded)
	}
	w.WriteString("]}\n")
	if err := w.Flush(); err != nil {
		fatalf("flush addresses file: %v", err)
	}
	if err := out.Close(); err != nil {
		fatalf("close addresses file: %v", err)
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		fatalf("replace addresses file: %v", err)
	}
}

func main() {
	metadataDir := flag.String("metadata-dir", envString("BULK_PRELOADED_CONTRACT_METADATA_DIR", "/data/metadata"), "directory containing EL genesis files")
	count := flag.Int("count", envInt("BULK_PRELOADED_CONTRACT_COUNT", 0), "number of contracts")
	sizeKB := flag.Int("size-kb", envInt("BULK_PRELOADED_CONTRACT_SIZE_KB", 63), "runtime code size in KiB")
	baseAddress := flag.String("base-address", envString("BULK_PRELOADED_CONTRACT_BASE_ADDRESS", defaultBaseAddress), "first generated address")
	balance := flag.String("balance", envString("BULK_PRELOADED_CONTRACT_BALANCE", "0"), "contract account balance")
	seed := flag.String("random-seed", envString("BULK_PRELOADED_CONTRACT_RANDOM_SEED", "bulk-preloaded-contract-v1"), "deterministic code seed")
	addressesFile := flag.String("addresses-file", envString("BULK_PRELOADED_CONTRACT_ADDRESSES_FILE", ""), "address metadata output")
	flag.Parse()

	if *count <= 0 {
		fmt.Println("bulk contract alloc generation disabled")
		return
	}
	if *sizeKB <= 0 {
		fatalf("--size-kb must be greater than zero")
	}
	base := parseBaseAddress(*baseAddress)
	addresses := make([]string, *count)
	for i := range addresses {
		addresses[i] = addressAt(base, i)
	}
	runtimeBytes := *sizeKB * 1024
	fmt.Printf("adding bulk contract alloc: count=%d runtimeBytes=%d base=%s codeMode=deterministic-sparse-random\n", *count, runtimeBytes, addresses[0])
	for _, target := range targets {
		patchGenesisFile(filepath.Join(*metadataDir, target.file), target.allocKey, addresses, runtimeBytes, *balance, *seed)
	}
	if *addressesFile != "" {
		writeAddresses(*addressesFile, addresses, runtimeBytes, *baseAddress, *balance, *seed)
		fmt.Printf("wrote %d addresses to %s\n", *count, *addressesFile)
	}
}
