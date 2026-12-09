package contractstest

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	scriptlib "github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

type artifactFile struct {
	ContractName string             `json:"contractName"`
	Functions    []artifactFunction `json:"functions"`
}

type artifactFunction struct {
	Name   string          `json:"name"`
	Arkade *artifactArkade `json:"arkade,omitempty"`
	Leaves []artifactLeaf  `json:"leaves"`
}

type artifactArkade struct {
	Asm []string `json:"asm"`
}

type artifactLeaf struct {
	Name string   `json:"name"`
	Asm  []string `json:"asm"`
}

type compiledContract struct {
	arkadeScripts map[string][]byte
	leafScripts   map[string][]byte
	pkScript      []byte
	tapKey        *btcec.PublicKey
}

type contractKeys struct {
	serverKey   *btcec.PublicKey
	emulatorKey *btcec.PublicKey
}

func loadArtifact(t *testing.T, name string) artifactFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", name))
	if err != nil {
		t.Fatalf("read artifact %s: %v", name, err)
	}
	var art artifactFile
	if err := json.Unmarshal(raw, &art); err != nil {
		t.Fatalf("parse artifact %s: %v", name, err)
	}
	return art
}

func privKeyFromByte(b byte) *btcec.PrivateKey {
	var raw [32]byte
	raw[31] = b
	priv, _ := btcec.PrivKeyFromBytes(raw[:])
	return priv
}

func xOnlyPub(priv *btcec.PrivateKey) []byte {
	return schnorr.SerializePubKey(priv.PubKey())
}

func p2trScript(xOnlyKey []byte) []byte {
	out := make([]byte, 34)
	out[0] = txscript.OP_1
	out[1] = 0x20
	copy(out[2:], xOnlyKey)
	return out
}

func scriptNumBytes(v *big.Int) []byte {
	if v.Sign() == 0 {
		return nil
	}
	neg := v.Sign() < 0
	abs := new(big.Int).Abs(v).Bytes()
	out := make([]byte, len(abs))
	for i := range abs {
		out[i] = abs[len(abs)-1-i]
	}
	if out[len(out)-1]&0x80 != 0 {
		if neg {
			out = append(out, 0x80)
		} else {
			out = append(out, 0x00)
		}
	} else if neg {
		out[len(out)-1] |= 0x80
	}
	return out
}

func int64Bytes(n int64) []byte {
	return scriptNumBytes(big.NewInt(n))
}

func exitSequence(seconds int64) int64 {
	if seconds <= 0 || seconds%512 != 0 {
		panic(fmt.Sprintf("exit delay must be a positive multiple of 512: %d", seconds))
	}
	return 0x400000 | (seconds / 512)
}

func encodeScriptAsm(
	tokens []string,
	args map[string][]byte,
	keys contractKeys,
	arkadeScripts map[string][]byte,
) ([]byte, error) {
	b := txscript.NewScriptBuilder()
	for _, tok := range tokens {
		switch {
		case strings.HasPrefix(tok, "<") && strings.HasSuffix(tok, ">"):
			inner := tok[1 : len(tok)-1]
			switch {
			case inner == "SERVER_KEY":
				b.AddData(schnorr.SerializePubKey(keys.serverKey))
			case strings.HasPrefix(inner, "EMULATOR_KEY:"):
				fn := strings.TrimPrefix(inner, "EMULATOR_KEY:")
				scr, ok := arkadeScripts[fn]
				if !ok {
					return nil, fmt.Errorf("missing arkade script for %s", fn)
				}
				tweaked := arkade.ComputeArkadeScriptPublicKey(keys.emulatorKey, arkade.ArkadeScriptHash(scr))
				b.AddData(schnorr.SerializePubKey(tweaked))
			case strings.HasPrefix(inner, "TWEAK:"):
				parts := strings.Split(inner, ":")
				if len(parts) != 3 {
					return nil, fmt.Errorf("bad tweak placeholder %s", tok)
				}
				baseRaw, ok := args[parts[1]]
				if !ok {
					return nil, fmt.Errorf("missing tweak key arg %s", parts[1])
				}
				basePub, err := schnorr.ParsePubKey(baseRaw)
				if err != nil {
					return nil, fmt.Errorf("parse tweak key %s: %w", parts[1], err)
				}
				scr, ok := arkadeScripts[parts[2]]
				if !ok {
					return nil, fmt.Errorf("missing arkade script for %s", parts[2])
				}
				tweaked := arkade.ComputeArkadeScriptPublicKey(basePub, arkade.ArkadeScriptHash(scr))
				b.AddData(schnorr.SerializePubKey(tweaked))
			default:
				val, ok := args[inner]
				if !ok {
					return nil, fmt.Errorf("missing constructor arg %s", inner)
				}
				b.AddData(val)
			}
		case strings.HasPrefix(tok, "OP_"):
			op, ok := arkade.OpcodeByName[tok]
			if !ok {
				return nil, fmt.Errorf("unknown opcode %s", tok)
			}
			b.AddOp(op)
		case strings.HasPrefix(tok, "0x"):
			raw, err := hex.DecodeString(strings.TrimPrefix(tok, "0x"))
			if err != nil {
				return nil, fmt.Errorf("decode hex %s: %w", tok, err)
			}
			b.AddData(raw)
		default:
			n, ok := new(big.Int).SetString(tok, 10)
			if !ok {
				return nil, fmt.Errorf("unsupported asm token %q", tok)
			}
			b.AddData(scriptNumBytes(n))
		}
	}
	return b.Script()
}

func compileArtifact(t *testing.T, art artifactFile, args map[string][]byte, keys contractKeys) compiledContract {
	t.Helper()
	arkScripts := make(map[string][]byte)
	for _, fn := range art.Functions {
		if fn.Arkade == nil {
			continue
		}
		scr, err := encodeScriptAsm(fn.Arkade.Asm, args, keys, nil)
		if err != nil {
			t.Fatalf("compile %s.%s arkade: %v", art.ContractName, fn.Name, err)
		}
		arkScripts[fn.Name] = scr
	}
	leafScripts := make(map[string][]byte)
	var closures []scriptlib.Closure
	for _, fn := range art.Functions {
		for _, leaf := range fn.Leaves {
			scr, err := encodeScriptAsm(leaf.Asm, args, keys, arkScripts)
			if err != nil {
				t.Fatalf("compile %s.%s leaf: %v", art.ContractName, leaf.Name, err)
			}
			leafScripts[leaf.Name] = scr
			closure, err := scriptlib.DecodeClosure(scr)
			if err != nil {
				t.Fatalf("decode closure %s.%s: %v", art.ContractName, leaf.Name, err)
			}
			closures = append(closures, closure)
		}
	}
	vtxo := &scriptlib.TapscriptsVtxoScript{Closures: closures}
	tapKey, _, err := vtxo.TapTree()
	if err != nil {
		t.Fatalf("build tap tree for %s: %v", art.ContractName, err)
	}
	return compiledContract{
		arkadeScripts: arkScripts,
		leafScripts:   leafScripts,
		pkScript:      p2trScript(schnorr.SerializePubKey(tapKey)),
		tapKey:        tapKey,
	}
}

type mockPrevOuts struct {
	outputs map[wire.OutPoint]*wire.TxOut
	arkTxs  map[wire.OutPoint]*wire.MsgTx
	scripts map[wire.OutPoint][]byte
}

func (m *mockPrevOuts) FetchPrevOutput(op wire.OutPoint) *wire.TxOut {
	return m.outputs[op]
}

func (m *mockPrevOuts) FetchPrevOutArkTx(op wire.OutPoint) *wire.MsgTx {
	return m.arkTxs[op]
}

func (m *mockPrevOuts) FetchVtxoPrevOutPkScript(op wire.OutPoint) []byte {
	if s := m.scripts[op]; s != nil {
		return s
	}
	if out := m.outputs[op]; out != nil {
		return out.PkScript
	}
	return nil
}

func execArkadeLeaf(
	t *testing.T,
	bound compiledContract,
	fnName string,
	leafName string,
	signerPub *btcec.PublicKey,
	tx *wire.MsgTx,
	inputIdx int,
	prevOuts *mockPrevOuts,
	witness wire.TxWitness,
	opts ...arkade.ExecuteOption,
) error {
	t.Helper()
	arkScr, ok := bound.arkadeScripts[fnName]
	if !ok {
		t.Fatalf("missing arkade script %s", fnName)
	}
	leafScr, ok := bound.leafScripts[leafName]
	if !ok {
		t.Fatalf("missing leaf script %s", leafName)
	}
	ptx, err := psbt.NewFromUnsignedTx(tx)
	if err != nil {
		t.Fatalf("new psbt: %v", err)
	}
	ptx.Inputs[inputIdx].TaprootLeafScript = []*psbt.TaprootTapLeafScript{{
		Script:      leafScr,
		LeafVersion: txscript.BaseLeafVersion,
	}}
	entry := arkade.EmulatorEntry{
		Vin:     uint16(inputIdx),
		Script:  arkScr,
		Witness: witness,
	}
	parsed, err := arkade.ReadArkadeScript(ptx, signerPub, entry)
	if err != nil {
		return err
	}
	return parsed.Execute(tx, prevOuts, inputIdx, opts...)
}

func dummyOutPoint(tag byte, vout uint32) wire.OutPoint {
	var h chainhash.Hash
	h[0] = tag
	return wire.OutPoint{Hash: h, Index: vout}
}

const (
	testFallbackDelay  int64 = 22_016
	testFinalExitDelay int64 = 108_032
	testExitDelay      int64 = 2_048
)

type recordedDia struct {
	expiry       int64
	rawPrice     string
	cents        int64
	sampleTime   int64
	nonce        string
	intentExpiry int64
	diaKey       int64
	sigHex       string
}

var (
	recordedDiaPrimary = recordedDia{
		expiry:       1796310900,
		rawPrice:     "52950249541040475209728",
		cents:        5295025,
		sampleTime:   1796310958,
		nonce:        "1795165907483585562",
		intentExpiry: 1796314558,
		diaKey:       0,
		sigHex:       "ba3cd638cde7b9f311a5e002a8a83919b5be13a86658572bdde23eb095c1568f65387e4f5995e8d589aacd2892a6ad162ebcb39d129ac03a756545908ea2e020",
	}
	recordedDia1 = recordedDia{
		expiry:       1795593000,
		rawPrice:     "58728258984125017358336",
		cents:        5872826,
		sampleTime:   1795593002,
		nonce:        "1793790301274586439",
		intentExpiry: 1795596602,
		diaKey:       1,
		sigHex:       "7980c73f7210211fd2887cc55bd0df6e049ccb57771131a81ed1bb655a6b52887fa15bb26be0e35f0de52badce56190ec3df541814e8652d0f9314a088c26280",
	}
)

func leUint64(n uint64) []byte {
	var b [8]byte
	binary.LittleEndian.PutUint64(b[:], n)
	return b[:]
}

func mustBigInt(s string) *big.Int {
	v, ok := new(big.Int).SetString(s, 10)
	if !ok {
		panic(s)
	}
	return v
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("decode hex %q: %v", s, err)
	}
	return b
}

func fixDigest(expiry, cents, sampleTime int64) []byte {
	h := sha256.New()
	h.Write([]byte("BTCUSD-FIX"))
	h.Write([]byte("fix"))
	h.Write(leUint64(uint64(expiry)))
	h.Write(leUint64(uint64(cents)))
	h.Write(leUint64(uint64(sampleTime)))
	return h.Sum(nil)
}

func makeCloseDeadlineTxOut(t *testing.T, payload []byte) *wire.TxOut {
	t.Helper()
	ext := extension.Extension{
		extension.UnknownPacket{
			PacketType: 33,
			Data:       payload,
		},
	}
	script, err := ext.Serialize()
	if err != nil {
		t.Fatalf("serialize extension packet 33: %v", err)
	}
	return wire.NewTxOut(0, script)
}
