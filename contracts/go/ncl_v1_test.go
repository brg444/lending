package contractstest

import (
	"context"
	"encoding/hex"
	"fmt"
	"reflect"
	"testing"
	"unsafe"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

const testNclEmergencyDelay int64 = 2_591_744 // 5062 * 512s (~30 days BIP68 relative CSV)

// withClock pins the emulator VM's OP_CHECKTIME wall clock to a deterministic Unix timestamp
// (same pattern as Kukks/Arkade-Heroes packages/vmtest/exec.go).
func withClock(unix int64) arkade.ExecuteOption {
	return func(engine *arkade.Engine) {
		field := reflect.ValueOf(engine).Elem().FieldByName("currentTime")
		value := reflect.ValueOf(arkade.BigNumFromInt64(unix))
		if !field.IsValid() || field.Type() != value.Type() {
			panic("ncl_v1_test: arkade.Engine.currentTime changed; update withClock")
		}
		reflect.NewAt(field.Type(), unsafe.Pointer(field.UnsafeAddr())).Elem().Set(value)
	}
}

// mockAssetSource implements ark-lib's asset.AssetSource so tests validate BOTH
// ArkadeScript VM execution AND arkd's asset packet consensus rules.
type mockAssetSource struct {
	exists  map[string]bool
	control map[string]string
}

func (m *mockAssetSource) GetControlAsset(_ context.Context, assetID string) (string, error) {
	return m.control[assetID], nil
}

func (m *mockAssetSource) AssetExists(_ context.Context, assetID string) bool {
	return m.exists[assetID]
}

func makeAssetPacketTxOut(t *testing.T, pkt asset.Packet) *wire.TxOut {
	t.Helper()
	ext := extension.Extension{pkt}
	scr, err := ext.Serialize()
	if err != nil {
		t.Fatalf("serialize asset extension: %v", err)
	}
	return wire.NewTxOut(0, scr)
}

func nclVaultArgs(
	strike1, strike2, expiry int64,
	longAsset, shortAsset asset.AssetId,
	oraclePk, oracleB, oracleC, backupPkA, backupPkB *btcec.PublicKey,
) map[string][]byte {
	return map[string][]byte{
		"strike1":        int64Bytes(strike1),
		"strike2":        int64Bytes(strike2),
		"expiry":         int64Bytes(expiry),
		"longAsset.txid": append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx": int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx": int64Bytes(int64(shortAsset.Index)),
		"oraclePk":       schnorr.SerializePubKey(oraclePk),
		"oracleB":        schnorr.SerializePubKey(oracleB),
		"oracleC":        schnorr.SerializePubKey(oracleC),
		"backupPkA":      schnorr.SerializePubKey(backupPkA),
		"backupPkB":      schnorr.SerializePubKey(backupPkB),
		"emergencyDelay": int64Bytes(exitSequence(testNclEmergencyDelay)),
	}
}

func nclMintArgs(
	controlAsset, longAsset, shortAsset asset.AssetId,
	vaultScript []byte,
	expiry int64,
	backupPkA, backupPkB *btcec.PublicKey,
) map[string][]byte {
	return map[string][]byte{
		"controlAsset.txid":   append([]byte(nil), controlAsset.Txid[:]...),
		"controlAsset.gidx":   int64Bytes(int64(controlAsset.Index)),
		"longAsset.txid":      append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx":      int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid":     append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx":     int64Bytes(int64(shortAsset.Index)),
		"vaultScript.program": vaultScript[2:],
		"vaultScript.version": int64Bytes(1),
		"expiry":              int64Bytes(expiry),
		"backupPkA":           schnorr.SerializePubKey(backupPkA),
		"backupPkB":           schnorr.SerializePubKey(backupPkB),
		"emergencyDelay":      int64Bytes(exitSequence(testNclEmergencyDelay)),
	}
}

func nclOpenIntentArgs(
	userPk *btcec.PublicKey,
	userScript, mintScript, vaultScript, payoutScript []byte,
	longAsset, shortAsset asset.AssetId,
	collateral, payoutAmount int64,
	payoutAsset asset.AssetId,
	payoutAssetAmount, deadline int64,
) map[string][]byte {
	return map[string][]byte{
		"userPk":               schnorr.SerializePubKey(userPk),
		"userScript.program":   userScript[2:],
		"userScript.version":   int64Bytes(1),
		"mintScript.program":   mintScript[2:],
		"mintScript.version":   int64Bytes(1),
		"vaultScript.program":  vaultScript[2:],
		"vaultScript.version":  int64Bytes(1),
		"payoutScript.program": payoutScript[2:],
		"payoutScript.version": int64Bytes(1),
		"longAsset.txid":       append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx":       int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid":      append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx":      int64Bytes(int64(shortAsset.Index)),
		"collateral":           int64Bytes(collateral),
		"payoutAmount":         int64Bytes(payoutAmount),
		"payoutAsset.txid":     append([]byte(nil), payoutAsset.Txid[:]...),
		"payoutAsset.gidx":     int64Bytes(int64(payoutAsset.Index)),
		"payoutAssetAmount":    int64Bytes(payoutAssetAmount),
		"deadline":             int64Bytes(deadline),
		"exit":                 int64Bytes(exitSequence(testExitDelay)),
	}
}

func nclExitIntentArgs(
	userPk *btcec.PublicKey,
	userScript []byte,
	minBtcOut, deadline int64,
) map[string][]byte {
	return map[string][]byte{
		"userPk":             schnorr.SerializePubKey(userPk),
		"userScript.program": userScript[2:],
		"userScript.version": int64Bytes(1),
		"minBtcOut":          int64Bytes(minBtcOut),
		"deadline":           int64Bytes(deadline),
		"exit":               int64Bytes(exitSequence(testExitDelay)),
	}
}

type nclTestEnv struct {
	keys         contractKeys
	oraclePriv   *btcec.PrivateKey
	oracleBPriv  *btcec.PrivateKey
	oracleCPriv  *btcec.PrivateKey
	backupAPriv  *btcec.PrivateKey
	backupBPriv  *btcec.PrivateKey
	userPriv     *btcec.PrivateKey
	mmPriv       *btcec.PrivateKey
	userScript   []byte
	mmScript     []byte
	satoraScript []byte

	controlAsset asset.AssetId
	longAsset    asset.AssetId
	shortAsset   asset.AssetId
	usdAsset     asset.AssetId
	junkAsset    asset.AssetId
	assetSrc     *mockAssetSource

	vaultArt        artifactFile
	mintArt         artifactFile
	genesisVaultArt artifactFile
	openArt         artifactFile
	exitArt         artifactFile
}

func newNclTestEnv(t *testing.T) *nclTestEnv {
	t.Helper()
	serverPriv := privKeyFromByte(1)
	emulatorPriv := privKeyFromByte(2)
	oraclePriv := privKeyFromByte(10)
	oracleBPriv := privKeyFromByte(11)
	oracleCPriv := privKeyFromByte(12)
	backupAPriv := privKeyFromByte(13)
	backupBPriv := privKeyFromByte(14)
	userPriv := privKeyFromByte(20)
	mmPriv := privKeyFromByte(21)
	satoraPriv := privKeyFromByte(22)

	genesisTxidHex := "1111111111111111111111111111111111111111111111111111111111111111"
	usdTxidHex := "2222222222222222222222222222222222222222222222222222222222222222"
	junkTxidHex := "3333333333333333333333333333333333333333333333333333333333333333"

	ctrlId, err := asset.NewAssetId(genesisTxidHex, 0)
	if err != nil {
		t.Fatalf("ctrl asset id: %v", err)
	}
	longId, err := asset.NewAssetId(genesisTxidHex, 1)
	if err != nil {
		t.Fatalf("long asset id: %v", err)
	}
	shortId, err := asset.NewAssetId(genesisTxidHex, 2)
	if err != nil {
		t.Fatalf("short asset id: %v", err)
	}
	usdId, err := asset.NewAssetId(usdTxidHex, 0)
	if err != nil {
		t.Fatalf("usd asset id: %v", err)
	}
	junkId, err := asset.NewAssetId(junkTxidHex, 0)
	if err != nil {
		t.Fatalf("junk asset id: %v", err)
	}

	assetSrc := &mockAssetSource{
		exists: map[string]bool{
			ctrlId.String():  true,
			longId.String():  true,
			shortId.String(): true,
			usdId.String():   true,
			junkId.String():  true,
		},
		control: map[string]string{
			longId.String():  ctrlId.String(),
			shortId.String(): ctrlId.String(),
		},
	}

	return &nclTestEnv{
		keys: contractKeys{
			serverKey:   serverPriv.PubKey(),
			emulatorKey: emulatorPriv.PubKey(),
		},
		oraclePriv:      oraclePriv,
		oracleBPriv:     oracleBPriv,
		oracleCPriv:     oracleCPriv,
		backupAPriv:     backupAPriv,
		backupBPriv:     backupBPriv,
		userPriv:        userPriv,
		mmPriv:          mmPriv,
		userScript:      p2trScript(xOnlyPub(userPriv)),
		mmScript:        p2trScript(xOnlyPub(mmPriv)),
		satoraScript:    p2trScript(xOnlyPub(satoraPriv)),
		controlAsset:    *ctrlId,
		longAsset:       *longId,
		shortAsset:      *shortId,
		usdAsset:        *usdId,
		junkAsset:       *junkId,
		assetSrc:        assetSrc,
		vaultArt:        loadArtifact(t, "ncl_vault_v1.artifact.json"),
		mintArt:         loadArtifact(t, "ncl_mint_v1.artifact.json"),
		genesisVaultArt: loadArtifact(t, "ncl_genesis_vault_v1.artifact.json"),
		openArt:         loadArtifact(t, "ncl_open_intent_v1.artifact.json"),
		exitArt:         loadArtifact(t, "ncl_exit_intent_v1.artifact.json"),
	}
}

func (e *nclTestEnv) bindSeries(t *testing.T, strike1, strike2, expiry int64) (vault compiledContract, mint compiledContract) {
	t.Helper()
	vault = compileArtifact(t, e.vaultArt, nclVaultArgs(
		strike1, strike2, expiry,
		e.longAsset, e.shortAsset,
		e.oraclePriv.PubKey(), e.oracleBPriv.PubKey(), e.oracleCPriv.PubKey(),
		e.backupAPriv.PubKey(), e.backupBPriv.PubKey(),
	), e.keys)
	mint = compileArtifact(t, e.mintArt, nclMintArgs(
		e.controlAsset, e.longAsset, e.shortAsset, vault.pkScript, expiry,
		e.backupAPriv.PubKey(), e.backupBPriv.PubKey(),
	), e.keys)
	return vault, mint
}

func makeDiaQuorumWitness(
	t *testing.T,
	rec recordedDia,
	idx1 int64, signer1 *btcec.PrivateKey,
	idx2 int64, signer2 *btcec.PrivateKey,
) wire.TxWitness {
	t.Helper()
	digest := fixDigest(rec.expiry, rec.cents, rec.sampleTime)
	sig1, err := schnorr.Sign(signer1, digest)
	if err != nil {
		t.Fatalf("sign fixing 1: %v", err)
	}
	sig2, err := schnorr.Sign(signer2, digest)
	if err != nil {
		t.Fatalf("sign fixing 2: %v", err)
	}
	// Witness stack is reverse of function params:
	// redeem*(price, time, nonce, intentExpiry, diaKey, sig, idx1, sig1, idx2, sig2)
	return wire.TxWitness{
		sig2.Serialize(),
		int64Bytes(idx2),
		sig1.Serialize(),
		int64Bytes(idx1),
		mustHex(t, rec.sigHex),
		int64Bytes(rec.diaKey),
		int64Bytes(rec.intentExpiry),
		scriptNumBytes(mustBigInt(rec.nonce)),
		int64Bytes(rec.sampleTime),
		scriptNumBytes(mustBigInt(rec.rawPrice)),
	}
}

// -----------------------------------------------------------------------------
// 1. Series Genesis + Seal & NclGenesisVaultV1.bind()
// -----------------------------------------------------------------------------

func TestNclSeriesGenesisAndSeal(t *testing.T) {
	env := newNclTestEnv(t)
	expiry := recordedDiaPrimary.expiry
	_, mint := env.bindSeries(t, 2_500_000, 8_000_000, expiry)

	genesisIn := dummyOutPoint(1, 0)
	genesisPkt := asset.Packet{
		{
			Outputs: []asset.AssetOutput{
				{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 4},
			},
		},
		{
			ControlAsset: &asset.AssetRef{Type: asset.AssetRefByGroup, GroupIndex: 0},
			Outputs: []asset.AssetOutput{
				{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 1},
			},
		},
		{
			ControlAsset: &asset.AssetRef{Type: asset.AssetRefByGroup, GroupIndex: 0},
			Outputs: []asset.AssetOutput{
				{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 1},
			},
		},
	}
	genesisTx := wire.NewMsgTx(3)
	genesisTx.AddTxIn(wire.NewTxIn(&genesisIn, nil, nil))
	genesisTx.AddTxOut(wire.NewTxOut(1_000, env.mmScript))
	genesisTx.AddTxOut(wire.NewTxOut(330, env.mmScript))
	genesisTx.AddTxOut(makeAssetPacketTxOut(t, genesisPkt))

	src := &mockAssetSource{exists: map[string]bool{}, control: map[string]string{}}
	if err := asset.ValidateAssetTransaction(context.Background(), genesisTx, genesisPkt, nil, src); err != nil {
		t.Fatalf("genesis asset validation failed: %v", err)
	}

	ctrlID := asset.AssetId{Txid: genesisTx.TxHash(), Index: 0}
	longID := asset.AssetId{Txid: genesisTx.TxHash(), Index: 1}
	shortID := asset.AssetId{Txid: genesisTx.TxHash(), Index: 2}
	src.exists[ctrlID.String()] = true
	src.exists[longID.String()] = true
	src.exists[shortID.String()] = true
	src.control[longID.String()] = ctrlID.String()
	src.control[shortID.String()] = ctrlID.String()

	sealPkt := asset.Packet{
		{
			AssetId: &ctrlID,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 4}},
			Outputs: []asset.AssetOutput{
				{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1},
				{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 1},
				{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: 1},
				{Type: asset.AssetOutputTypeLocal, Vout: 3, Amount: 1},
			},
		},
		{
			AssetId: &longID,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
			Outputs: nil,
		},
		{
			AssetId: &shortID,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
			Outputs: nil,
		},
	}
	sealTx := wire.NewMsgTx(3)
	sealTx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: genesisTx.TxHash(), Index: 0}, nil, nil))
	sealTx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: genesisTx.TxHash(), Index: 1}, nil, nil))
	for range 4 {
		sealTx.AddTxOut(wire.NewTxOut(330, mint.pkScript))
	}
	sealTx.AddTxOut(makeAssetPacketTxOut(t, sealPkt))

	prevAssets := map[int][]asset.Asset{
		0: {{AssetId: ctrlID.String(), Amount: 4}},
		1: {{AssetId: longID.String(), Amount: 1}, {AssetId: shortID.String(), Amount: 1}},
	}
	if err := asset.ValidateAssetTransaction(context.Background(), sealTx, sealPkt, prevAssets, src); err != nil {
		t.Fatalf("seal asset validation failed: %v", err)
	}
}

func TestNclGenesisVaultBindForbidsConcurrentReissuance(t *testing.T) {
	env := newNclTestEnv(t)
	expiry := recordedDiaPrimary.expiry
	_, mint := env.bindSeries(t, 2_500_000, 8_000_000, expiry)
	genVault := compileArtifact(t, env.genesisVaultArt, map[string][]byte{
		"publisherPk": schnorr.SerializePubKey(env.mmPriv.PubKey()),
		"exit":        int64Bytes(exitSequence(testExitDelay)),
	}, env.keys)

	op0 := dummyOutPoint(5, 0)
	carrier := int64(2_000)

	signBind := func(tx *wire.MsgTx, prev *mockPrevOuts, destScript []byte, signer *btcec.PrivateKey) wire.TxWitness {
		t.Helper()
		leafScr := genVault.leafScripts["bind"]
		sigHashes := txscript.NewTxSigHashes(tx, prev)
		digest, err := arkade.CalcArkadeScriptSignatureHash(
			sigHashes, txscript.SigHashDefault, tx, 0, prev, txscript.NewBaseTapLeaf(leafScr),
		)
		if err != nil {
			t.Fatalf("arkade sighash: %v", err)
		}
		sig, err := schnorr.Sign(signer, digest)
		if err != nil {
			t.Fatalf("sign bind: %v", err)
		}
		return wire.TxWitness{sig.Serialize(), int64Bytes(1), destScript[2:]}
	}

	// Happy path: bind moves controlAsset whole from NclGenesisVaultV1 -> NclMintV1 with NO other asset groups.
	bindPkt := asset.Packet{{
		AssetId: &env.controlAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}}
	bindTx := wire.NewMsgTx(3)
	bindTx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	bindTx.AddTxOut(wire.NewTxOut(carrier, mint.pkScript))
	bindTx.AddTxOut(makeAssetPacketTxOut(t, bindPkt))
	bindPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			op0: wire.NewTxOut(carrier, genVault.pkScript),
		},
	}
	prevAssets := map[int][]asset.Asset{
		0: {{AssetId: env.controlAsset.String(), Amount: 1}},
	}
	if err := asset.ValidateAssetTransaction(context.Background(), bindTx, bindPkt, prevAssets, env.assetSrc); err != nil {
		t.Fatalf("valid bind asset validation failed: %v", err)
	}
	wit := signBind(bindTx, bindPrev, mint.pkScript, env.mmPriv)
	if err := execArkadeLeaf(t, genVault, "bind", "bind", env.keys.emulatorKey, bindTx, 0, bindPrev, wit); err != nil {
		t.Fatalf("NclGenesisVaultV1.bind valid failed: %v", err)
	}

	// Negative 1: Reissuing unbacked Long tokens in the bind tx itself -> REJECTED by assetGroups.length == 1!
	sneakPkt := asset.Packet{
		bindPkt[0],
		{
			AssetId: &env.longAsset,
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 1_000_000}},
		},
	}
	sneakTx := wire.NewMsgTx(3)
	sneakTx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	sneakTx.AddTxOut(wire.NewTxOut(carrier, mint.pkScript))
	sneakTx.AddTxOut(wire.NewTxOut(330, env.mmScript))
	sneakTx.AddTxOut(makeAssetPacketTxOut(t, sneakPkt))
	sneakWit := signBind(sneakTx, bindPrev, mint.pkScript, env.mmPriv)
	if err := execArkadeLeaf(t, genVault, "bind", "bind", env.keys.emulatorKey, sneakTx, 0, bindPrev, sneakWit); err == nil {
		t.Fatal("expected NclGenesisVaultV1.bind to reject reissuing unbacked Long tokens")
	}

	// Negative 2: Wrong signer (userPriv instead of publisher mmPriv) -> REJECTED!
	badSigWit := signBind(bindTx, bindPrev, mint.pkScript, env.userPriv)
	if err := execArkadeLeaf(t, genVault, "bind", "bind", env.keys.emulatorKey, bindTx, 0, bindPrev, badSigWit); err == nil {
		t.Fatal("expected NclGenesisVaultV1.bind to reject wrong signer")
	}

	// Negative 3: L1 unilateral exit passes with publisher signature after CSV exit delay.
	l1Tx := wire.NewMsgTx(2)
	in := wire.NewTxIn(&op0, nil, nil)
	in.Sequence = uint32(exitSequence(testExitDelay))
	l1Tx.AddTxIn(in)
	l1Tx.AddTxOut(wire.NewTxOut(carrier, env.mmScript))
	if err := runL1TapscriptLeaf(t, genVault.leafScripts["unilateral"], l1Tx, wire.NewTxOut(carrier, nil), []*btcec.PrivateKey{env.mmPriv}); err != nil {
		t.Fatalf("NclGenesisVaultV1 L1 unilateral failed: %v", err)
	}
}

// -----------------------------------------------------------------------------
// 2. NclMintV1.mint() + NclOpenIntentV1.finalize() Atomic Loan Opening
// -----------------------------------------------------------------------------

func TestNclAtomicOpenRailABtcAndSatora(t *testing.T) {
	env := newNclTestEnv(t)
	expiry := recordedDiaPrimary.expiry
	now := expiry - 86_400
	deadline := now + 600
	collateral := int64(100_000_000) // 1.00 BTC
	payoutBtc := int64(45_000_000)
	overpay := int64(2_500)
	carrierSats := int64(330)

	vault, mint := env.bindSeries(t, 2_500_000, 8_000_000, expiry)
	openIntent := compileArtifact(t, env.openArt, nclOpenIntentArgs(
		env.userPriv.PubKey(),
		env.userScript, mint.pkScript, vault.pkScript, env.satoraScript,
		env.longAsset, env.shortAsset, collateral, payoutBtc,
		env.usdAsset, 0,
		deadline,
	), env.keys)

	buildOpenTx := func(
		mintedLong, mintedShort uint64,
		out1Script []byte, out1Val int64,
		out2Script []byte, out2Val int64,
		out3Script []byte, out3Val int64, out3Long uint64,
		extraVaultAsset bool,
		keepControlOnOut0 bool,
	) (*wire.MsgTx, *mockPrevOuts, asset.Packet, map[int][]asset.Asset) {
		ctrlOut := []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}}
		if !keepControlOnOut0 {
			ctrlOut = []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 4, Amount: 1}}
		}
		pkt := asset.Packet{
			{
				AssetId: &env.controlAsset,
				Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 1}},
				Outputs: ctrlOut,
			},
			{
				AssetId: &env.longAsset,
				Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 3, Amount: out3Long}},
			},
			{
				AssetId: &env.shortAsset,
				Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 4, Amount: mintedShort}},
			},
		}
		if mintedLong != out3Long {
			pkt[1].Outputs = append(pkt[1].Outputs, asset.AssetOutput{
				Type: asset.AssetOutputTypeLocal, Vout: 4, Amount: mintedLong - out3Long,
			})
		}
		if extraVaultAsset {
			pkt = append(pkt, asset.AssetGroup{
				AssetId: &env.junkAsset,
				Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 2, Amount: 10}},
				Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 10}},
			})
		}

		op0 := dummyOutPoint(10, 0)
		op1 := dummyOutPoint(11, 0)
		op2 := dummyOutPoint(12, 0)
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
		tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
		tx.AddTxIn(wire.NewTxIn(&op2, nil, nil))
		tx.AddTxOut(wire.NewTxOut(carrierSats, mint.pkScript))
		tx.AddTxOut(wire.NewTxOut(out1Val, out1Script))
		tx.AddTxOut(wire.NewTxOut(out2Val, out2Script))
		tx.AddTxOut(wire.NewTxOut(out3Val, out3Script))
		tx.AddTxOut(wire.NewTxOut(carrierSats, env.mmScript))
		tx.AddTxOut(makeAssetPacketTxOut(t, pkt))

		prev := &mockPrevOuts{
			outputs: map[wire.OutPoint]*wire.TxOut{
				op0: wire.NewTxOut(carrierSats, mint.pkScript),
				op1: wire.NewTxOut(collateral+overpay, openIntent.pkScript),
				op2: wire.NewTxOut(payoutBtc+2*carrierSats, env.mmScript),
			},
		}
		prevAssets := map[int][]asset.Asset{
			0: {{AssetId: env.controlAsset.String(), Amount: 1}},
		}
		if extraVaultAsset {
			prevAssets[2] = []asset.Asset{{AssetId: env.junkAsset.String(), Amount: 10}}
		}
		return tx, prev, pkt, prevAssets
	}

	// Happy path
	tx, prev, pkt, prevAssets := buildOpenTx(
		uint64(collateral), uint64(collateral),
		vault.pkScript, collateral,
		env.satoraScript, payoutBtc,
		env.userScript, carrierSats+overpay, uint64(collateral),
		false, true,
	)
	if err := asset.ValidateAssetTransaction(context.Background(), tx, pkt, prevAssets, env.assetSrc); err != nil {
		t.Fatalf("valid open asset tx failed consensus check: %v", err)
	}
	if err := execArkadeLeaf(t, mint, "mint", "mint", env.keys.emulatorKey, tx, 0, prev, nil, withClock(now)); err != nil {
		t.Fatalf("NclMintV1.mint valid open failed: %v", err)
	}
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", env.keys.emulatorKey, tx, 1, prev, nil, withClock(now)); err != nil {
		t.Fatalf("NclOpenIntentV1.finalize valid open failed: %v", err)
	}

	// Negative 1 (M3): Dust mint below MIN_MINT (9,999 sats < 10,000) -> NclMintV1 rejects!
	txDust, prevDust, _, _ := buildOpenTx(
		9_999, 9_999,
		vault.pkScript, 9_999,
		env.satoraScript, 4_000,
		env.userScript, carrierSats, 9_999,
		false, true,
	)
	if err := execArkadeLeaf(t, mint, "mint", "mint", env.keys.emulatorKey, txDust, 0, prevDust, nil, withClock(now)); err == nil {
		t.Fatal("expected NclMintV1.mint to reject dust mint below MIN_MINT (10,000 sats)")
	}
	// Exact MIN_MINT (10,000 sats) -> NclMintV1 passes!
	txMin, prevMin, _, _ := buildOpenTx(
		10_000, 10_000,
		vault.pkScript, 10_000,
		env.satoraScript, 4_000,
		env.userScript, carrierSats, 10_000,
		false, true,
	)
	if err := execArkadeLeaf(t, mint, "mint", "mint", env.keys.emulatorKey, txMin, 0, prevMin, nil, withClock(now)); err != nil {
		t.Fatalf("NclMintV1.mint at exact MIN_MINT failed: %v", err)
	}

	// Negative 2: Unbalanced mint -> rejects!
	txBad, prevBad, _, _ := buildOpenTx(
		uint64(collateral)+1, uint64(collateral),
		vault.pkScript, collateral,
		env.satoraScript, payoutBtc,
		env.userScript, carrierSats+overpay, uint64(collateral),
		false, true,
	)
	if err := execArkadeLeaf(t, mint, "mint", "mint", env.keys.emulatorKey, txBad, 0, prevBad, nil, withClock(now)); err == nil {
		t.Fatal("expected NclMintV1.mint to reject unbalanced Long/Short issuance")
	}

	// Negative 3: Control asset theft -> OP_TUNNEL rejects!
	txBad, prevBad, _, _ = buildOpenTx(
		uint64(collateral), uint64(collateral),
		vault.pkScript, collateral,
		env.satoraScript, payoutBtc,
		env.userScript, carrierSats+overpay, uint64(collateral),
		false, false,
	)
	if err := execArkadeLeaf(t, mint, "mint", "mint", env.keys.emulatorKey, txBad, 0, prevBad, nil, withClock(now)); err == nil {
		t.Fatal("expected NclMintV1.mint to reject controlAsset theft")
	}

	// Negative 4: Junk asset on vault output -> BOTH reject!
	txBad, prevBad, _, _ = buildOpenTx(
		uint64(collateral), uint64(collateral),
		vault.pkScript, collateral,
		env.satoraScript, payoutBtc,
		env.userScript, carrierSats+overpay, uint64(collateral),
		true, true,
	)
	if err := execArkadeLeaf(t, mint, "mint", "mint", env.keys.emulatorKey, txBad, 0, prevBad, nil, withClock(now)); err == nil {
		t.Fatal("expected NclMintV1.mint to reject junk asset on vault output")
	}
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", env.keys.emulatorKey, txBad, 1, prevBad, nil, withClock(now)); err == nil {
		t.Fatal("expected NclOpenIntentV1.finalize to reject junk asset on vault output")
	}

	// Negative 5: Skimmed Long tokens or shorted overpay change -> rejects!
	txBad, prevBad, _, _ = buildOpenTx(
		uint64(collateral), uint64(collateral),
		vault.pkScript, collateral,
		env.satoraScript, payoutBtc,
		env.userScript, carrierSats+overpay, uint64(collateral)-1,
		false, true,
	)
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", env.keys.emulatorKey, txBad, 1, prevBad, nil, withClock(now)); err == nil {
		t.Fatal("expected NclOpenIntentV1.finalize to reject skimmed Long tokens")
	}
	txBad, prevBad, _, _ = buildOpenTx(
		uint64(collateral), uint64(collateral),
		vault.pkScript, collateral,
		env.satoraScript, payoutBtc,
		env.userScript, carrierSats+overpay-1, uint64(collateral),
		false, true,
	)
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", env.keys.emulatorKey, txBad, 1, prevBad, nil, withClock(now)); err == nil {
		t.Fatal("expected NclOpenIntentV1.finalize to reject shorted overpayment change")
	}

	// Negative 6: Expired series / deadline -> rejects!
	if err := execArkadeLeaf(t, mint, "mint", "mint", env.keys.emulatorKey, tx, 0, prev, nil, withClock(expiry)); err == nil {
		t.Fatal("expected NclMintV1.mint to reject at/after series expiry")
	}
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", env.keys.emulatorKey, tx, 1, prev, nil, withClock(deadline)); err == nil {
		t.Fatal("expected NclOpenIntentV1.finalize to reject at/after deadline")
	}

	// Negative 7: Vault-recycling co-spend attempt -> rejects!
	recycleTx := wire.NewMsgTx(3)
	rOp0 := dummyOutPoint(90, 0)
	rOp1 := dummyOutPoint(91, 0)
	recycleTx.AddTxIn(wire.NewTxIn(&rOp0, nil, nil))
	recycleTx.AddTxIn(wire.NewTxIn(&rOp1, nil, nil))
	recycleTx.AddTxOut(wire.NewTxOut(carrierSats, mint.pkScript))
	recycleTx.AddTxOut(wire.NewTxOut(collateral, vault.pkScript))
	recyclePrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			rOp0: wire.NewTxOut(carrierSats, mint.pkScript),
			rOp1: wire.NewTxOut(collateral, vault.pkScript),
		},
	}
	if err := execArkadeLeaf(t, vault, "merge", "merge", env.keys.emulatorKey, recycleTx, 1, recyclePrev, nil); err == nil {
		t.Fatal("expected NclVaultV1.merge to reject co-spending with NclMintV1 at input 0")
	}
}

func TestNclAtomicOpenRailBNativeArkadeUsd(t *testing.T) {
	env := newNclTestEnv(t)
	expiry := recordedDiaPrimary.expiry
	now := expiry - 86_400
	deadline := now + 600
	collateral := int64(50_000_000)
	usdPayout := uint64(2_000_000)
	carrier := int64(330)

	vault, mint := env.bindSeries(t, 2_500_000, 0, expiry)
	openIntent := compileArtifact(t, env.openArt, nclOpenIntentArgs(
		env.userPriv.PubKey(),
		env.userScript, mint.pkScript, vault.pkScript, env.userScript,
		env.longAsset, env.shortAsset, collateral, 0,
		env.usdAsset, int64(usdPayout),
		deadline,
	), env.keys)

	pkt := asset.Packet{
		{
			AssetId: &env.controlAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 1}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
		},
		{
			AssetId: &env.longAsset,
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 3, Amount: uint64(collateral)}},
		},
		{
			AssetId: &env.shortAsset,
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 4, Amount: uint64(collateral)}},
		},
		{
			AssetId: &env.usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 2, Amount: usdPayout}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: usdPayout}},
		},
	}

	op0 := dummyOutPoint(20, 0)
	op1 := dummyOutPoint(21, 0)
	op2 := dummyOutPoint(22, 0)
	tx := wire.NewMsgTx(3)
	tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
	tx.AddTxIn(wire.NewTxIn(&op2, nil, nil))
	tx.AddTxOut(wire.NewTxOut(carrier, mint.pkScript))
	tx.AddTxOut(wire.NewTxOut(collateral, vault.pkScript))
	tx.AddTxOut(wire.NewTxOut(carrier, env.userScript))
	tx.AddTxOut(wire.NewTxOut(carrier, env.userScript))
	tx.AddTxOut(wire.NewTxOut(carrier, env.mmScript))
	tx.AddTxOut(makeAssetPacketTxOut(t, pkt))

	prev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			op0: wire.NewTxOut(carrier, mint.pkScript),
			op1: wire.NewTxOut(collateral, openIntent.pkScript),
			op2: wire.NewTxOut(3*carrier, env.mmScript),
		},
	}
	prevAssets := map[int][]asset.Asset{
		0: {{AssetId: env.controlAsset.String(), Amount: 1}},
		2: {{AssetId: env.usdAsset.String(), Amount: usdPayout}},
	}
	if err := asset.ValidateAssetTransaction(context.Background(), tx, pkt, prevAssets, env.assetSrc); err != nil {
		t.Fatalf("Rail B asset consensus failed: %v", err)
	}
	if err := execArkadeLeaf(t, mint, "mint", "mint", env.keys.emulatorKey, tx, 0, prev, nil, withClock(now)); err != nil {
		t.Fatalf("Rail B NclMintV1.mint failed: %v", err)
	}
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", env.keys.emulatorKey, tx, 1, prev, nil, withClock(now)); err != nil {
		t.Fatalf("Rail B NclOpenIntentV1.finalize failed: %v", err)
	}

	// Negative (L3): payoutAsset aliasing shortAsset -> REJECTED!
	aliasShortIntent := compileArtifact(t, env.openArt, nclOpenIntentArgs(
		env.userPriv.PubKey(),
		env.userScript, mint.pkScript, vault.pkScript, env.userScript,
		env.longAsset, env.shortAsset, collateral, 0,
		env.shortAsset, collateral,
		deadline,
	), env.keys)
	aliasPkt := asset.Packet{
		pkt[0],
		pkt[1],
		{
			AssetId: &env.shortAsset,
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: uint64(collateral)}},
		},
	}
	aliasTx := tx.Copy()
	aliasTx.TxOut[len(aliasTx.TxOut)-1] = makeAssetPacketTxOut(t, aliasPkt)
	aliasPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			op0: wire.NewTxOut(carrier, mint.pkScript),
			op1: wire.NewTxOut(collateral, aliasShortIntent.pkScript),
			op2: wire.NewTxOut(3*carrier, env.mmScript),
		},
	}
	if err := execArkadeLeaf(t, aliasShortIntent, "finalize", "finalize", env.keys.emulatorKey, aliasTx, 1, aliasPrev, nil, withClock(now)); err == nil {
		t.Fatal("expected NclOpenIntentV1.finalize to reject payoutAsset aliasing shortAsset")
	}

	// Negative: short USD payout -> rejects!
	pktShort := asset.Packet{
		pkt[0], pkt[1], pkt[2],
		{
			AssetId: &env.usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 2, Amount: usdPayout}},
			Outputs: []asset.AssetOutput{
				{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: usdPayout - 1},
				{Type: asset.AssetOutputTypeLocal, Vout: 4, Amount: 1},
			},
		},
	}
	txShort := tx.Copy()
	txShort.TxOut[len(txShort.TxOut)-1] = makeAssetPacketTxOut(t, pktShort)
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", env.keys.emulatorKey, txShort, 1, prev, nil, withClock(now)); err == nil {
		t.Fatal("expected NclOpenIntentV1.finalize to reject short USD asset payout")
	}

	// Cancel / cancelAuto before & after deadline
	cancelOp := dummyOutPoint(23, 0)
	cancelTx := wire.NewMsgTx(3)
	cancelTx.AddTxIn(wire.NewTxIn(&cancelOp, nil, nil))
	cancelTx.AddTxOut(wire.NewTxOut(collateral, env.userScript))
	cancelPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			cancelOp: wire.NewTxOut(collateral, openIntent.pkScript),
		},
	}
	if err := execArkadeLeaf(t, openIntent, "cancel", "cancel", env.keys.emulatorKey, cancelTx, 0, cancelPrev, nil, withClock(deadline-1)); err == nil {
		t.Fatal("expected NclOpenIntentV1.cancel to reject before deadline")
	}
	if err := execArkadeLeaf(t, openIntent, "cancel", "cancel", env.keys.emulatorKey, cancelTx, 0, cancelPrev, nil, withClock(deadline)); err != nil {
		t.Fatalf("NclOpenIntentV1.cancel after deadline failed: %v", err)
	}
	if err := execArkadeLeaf(t, openIntent, "cancelAuto", "cancelCltv", env.keys.emulatorKey, cancelTx, 0, cancelPrev, nil, withClock(deadline)); err != nil {
		t.Fatalf("NclOpenIntentV1.cancelAuto after deadline failed: %v", err)
	}
}

// -----------------------------------------------------------------------------
// 3. NclVaultV1.burn() — Permissionless 1:1 Burn Anytime (Full & Partial)
// -----------------------------------------------------------------------------

func TestNclVaultBurnFullAndPartial(t *testing.T) {
	env := newNclTestEnv(t)
	expiry := recordedDiaPrimary.expiry
	vault, _ := env.bindSeries(t, 2_500_000, 8_000_000, expiry)

	locked := int64(100_000_000)
	burnAmt := int64(40_000_000)
	rem := locked - burnAmt
	carrier := int64(330)

	pkt := asset.Packet{
		{
			AssetId: &env.longAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(burnAmt)}},
		},
		{
			AssetId: &env.shortAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(burnAmt)}},
		},
	}
	op0 := dummyOutPoint(30, 0)
	op1 := dummyOutPoint(31, 0)
	tx := wire.NewMsgTx(3)
	tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
	tx.AddTxOut(wire.NewTxOut(rem, vault.pkScript))
	tx.AddTxOut(wire.NewTxOut(burnAmt+carrier, env.mmScript))
	tx.AddTxOut(makeAssetPacketTxOut(t, pkt))

	prev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			op0: wire.NewTxOut(locked, vault.pkScript),
			op1: wire.NewTxOut(carrier, env.mmScript),
		},
	}
	prevAssets := map[int][]asset.Asset{
		1: {
			{AssetId: env.longAsset.String(), Amount: uint64(burnAmt)},
			{AssetId: env.shortAsset.String(), Amount: uint64(burnAmt)},
		},
	}
	if err := asset.ValidateAssetTransaction(context.Background(), tx, pkt, prevAssets, env.assetSrc); err != nil {
		t.Fatalf("partial burn asset validation failed: %v", err)
	}
	if err := execArkadeLeaf(t, vault, "burn", "burn", env.keys.emulatorKey, tx, 0, prev, nil); err != nil {
		t.Fatalf("NclVaultV1.burn partial failed: %v", err)
	}

	// Over-withdraw by 1 sat -> rejects!
	txSteal := tx.Copy()
	txSteal.TxOut[0].Value = rem - 1
	txSteal.TxOut[1].Value = burnAmt + carrier + 1
	if err := execArkadeLeaf(t, vault, "burn", "burn", env.keys.emulatorKey, txSteal, 0, prev, nil); err == nil {
		t.Fatal("expected NclVaultV1.burn to reject 1-sat over-withdrawal")
	}

	// Unbalanced burn -> rejects!
	pktUnbal := asset.Packet{
		pkt[0],
		{
			AssetId: &env.shortAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(burnAmt)}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 1}},
		},
	}
	txUnbal := tx.Copy()
	txUnbal.TxOut[2] = makeAssetPacketTxOut(t, pktUnbal)
	if err := execArkadeLeaf(t, vault, "burn", "burn", env.keys.emulatorKey, txUnbal, 0, prev, nil); err == nil {
		t.Fatal("expected NclVaultV1.burn to reject unbalanced Long/Short burn")
	}

	// Junk asset on vault remainder -> OP_TUNNEL rejects!
	pktJunk := append(asset.Packet{}, pkt...)
	pktJunk = append(pktJunk, asset.AssetGroup{
		AssetId: &env.junkAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 5}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 5}},
	})
	txJunk := tx.Copy()
	txJunk.TxOut[2] = makeAssetPacketTxOut(t, pktJunk)
	if err := execArkadeLeaf(t, vault, "burn", "burn", env.keys.emulatorKey, txJunk, 0, prev, nil); err == nil {
		t.Fatal("expected NclVaultV1.burn to reject junk asset on vault change output")
	}

	// Full drain burn (rem == 0)
	fullTx := wire.NewMsgTx(3)
	fullTx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	fullTx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
	fullTx.AddTxOut(wire.NewTxOut(burnAmt+carrier, env.mmScript))
	fullTx.AddTxOut(makeAssetPacketTxOut(t, pkt))
	fullPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			op0: wire.NewTxOut(burnAmt, vault.pkScript),
			op1: wire.NewTxOut(carrier, env.mmScript),
		},
	}
	if err := execArkadeLeaf(t, vault, "burn", "burn", env.keys.emulatorKey, fullTx, 0, fullPrev, nil); err != nil {
		t.Fatalf("NclVaultV1.burn full drain failed: %v", err)
	}
}

// -----------------------------------------------------------------------------
// 4. NclVaultV1 Maturity Settlement — 2-of-3 Oracle Quorum across ALL 3 Payoff Regions (H1 fix)
// -----------------------------------------------------------------------------

func TestNclVaultMaturityRedemptionsQuorumAndSolvency(t *testing.T) {
	env := newNclTestEnv(t)
	rec := recordedDiaPrimary // expiry=1796310900, st=$52,950.25 (5_295_025 cents)
	st := rec.cents
	settleTime := rec.expiry + 60
	carrier := int64(330)

	// All 3 valid 2-of-3 quorums: (0,1), (0,2), (1,2)
	wit01 := makeDiaQuorumWitness(t, rec, 0, env.oraclePriv, 1, env.oracleBPriv)
	wit02 := makeDiaQuorumWitness(t, rec, 0, env.oraclePriv, 2, env.oracleCPriv)
	wit12 := makeDiaQuorumWitness(t, rec, 1, env.oracleBPriv, 2, env.oracleCPriv)

	// Invalid quorum witnesses: duplicate index, reversed order, wrong signer2
	witDup := makeDiaQuorumWitness(t, rec, 0, env.oraclePriv, 0, env.oraclePriv)
	witRev := makeDiaQuorumWitness(t, rec, 1, env.oracleBPriv, 0, env.oraclePriv)
	witWrong2 := makeDiaQuorumWitness(t, rec, 0, env.oraclePriv, 2, env.oracleBPriv) // idx2=2 expects oracleC, signed by oracleB

	type regionCase struct {
		name      string
		strike1   int64
		strike2   int64
		q         int64
		wantLong  int64
		wantShort int64
	}
	cases := []regionCase{
		{
			name:      "below_strike1_long_zero_short_all",
			strike1:   6_000_000,
			strike2:   0,
			q:         100_000_000,
			wantLong:  0,
			wantShort: 100_000_000,
		},
		{
			name:      "uncapped_above_strike1",
			strike1:   2_500_000,
			strike2:   0,
			q:         100_000_000,
			wantLong:  (100_000_000 * (st - 2_500_000)) / st,
			wantShort: (100_000_000 * 2_500_000) / st,
		},
		{
			name:      "capped_within_cap",
			strike1:   2_500_000,
			strike2:   8_000_000,
			q:         100_000_000,
			wantLong:  (100_000_000 * (st - 2_500_000)) / st,
			wantShort: (100_000_000 * 2_500_000) / st,
		},
		{
			name:      "capped_above_cap",
			strike1:   2_500_000,
			strike2:   4_000_000,
			q:         100_000_000,
			wantLong:  (100_000_000 * (4_000_000 - 2_500_000)) / st,
			wantShort: (100_000_000 * (st - 4_000_000 + 2_500_000)) / st,
		},
	}

	for idx, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.wantLong+tc.wantShort > tc.q {
				t.Fatalf("solvency violated: long=%d + short=%d > q=%d", tc.wantLong, tc.wantShort, tc.q)
			}
			vault, _ := env.bindSeries(t, tc.strike1, tc.strike2, rec.expiry)

			op0 := dummyOutPoint(byte(40+idx), 0)
			op1 := dummyOutPoint(byte(50+idx), 0)
			longPkt := asset.Packet{{
				AssetId: &env.longAsset,
				Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(tc.q)}},
			}}
			longTx := wire.NewMsgTx(3)
			longTx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
			longTx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
			remAfterLong := tc.q - tc.wantLong
			if remAfterLong > 0 {
				longTx.AddTxOut(wire.NewTxOut(remAfterLong, vault.pkScript))
			}
			longTx.AddTxOut(wire.NewTxOut(tc.wantLong+carrier, env.userScript))
			longTx.AddTxOut(makeAssetPacketTxOut(t, longPkt))
			longPrev := &mockPrevOuts{
				outputs: map[wire.OutPoint]*wire.TxOut{
					op0: wire.NewTxOut(tc.q, vault.pkScript),
					op1: wire.NewTxOut(carrier, env.userScript),
				},
			}

			if tc.wantLong == 0 {
				if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", env.keys.emulatorKey, longTx, 0, longPrev, wit01, withClock(settleTime)); err == nil {
					t.Fatal("expected redeemLong to reject when longPayoff == 0")
				}
			} else {
				// All 3 valid 2-of-3 quorums succeed immediately after expiry + 60s!
				for qName, wit := range map[string]wire.TxWitness{"0+1": wit01, "0+2": wit02, "1+2": wit12} {
					if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", env.keys.emulatorKey, longTx, 0, longPrev, wit, withClock(settleTime)); err != nil {
						t.Fatalf("redeemLong quorum %s failed: %v", qName, err)
					}
				}
				// Invalid quorums MUST fail!
				for badName, wit := range map[string]wire.TxWitness{"dup(0,0)": witDup, "rev(1,0)": witRev, "wrong_sig2": witWrong2} {
					if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", env.keys.emulatorKey, longTx, 0, longPrev, wit, withClock(settleTime)); err == nil {
						t.Fatalf("expected redeemLong to reject invalid quorum %s", badName)
					}
				}
				// Over-claim by 1 sat MUST fail!
				badLong := longTx.Copy()
				badLong.TxOut[0].Value = remAfterLong - 1
				badLong.TxOut[1].Value = tc.wantLong + carrier + 1
				if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", env.keys.emulatorKey, badLong, 0, longPrev, wit01, withClock(settleTime)); err == nil {
					t.Fatal("expected redeemLong to reject 1-sat over-claim")
				}
			}

			// Sequential Short redemption from post-Long vault remainder
			vaultBalanceForShort := remAfterLong
			if tc.wantLong == 0 {
				vaultBalanceForShort = tc.q
			}
			remAfterShort := vaultBalanceForShort - tc.wantShort
			shortPkt := asset.Packet{{
				AssetId: &env.shortAsset,
				Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(tc.q)}},
			}}
			shortTx := wire.NewMsgTx(3)
			shortTx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
			shortTx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
			if remAfterShort > 0 {
				out0Val := remAfterShort
				if out0Val < 330 {
					out0Val = 330
				}
				shortTx.AddTxOut(wire.NewTxOut(out0Val, vault.pkScript))
			}
			shortTx.AddTxOut(wire.NewTxOut(tc.wantShort+carrier, env.mmScript))
			shortTx.AddTxOut(makeAssetPacketTxOut(t, shortPkt))
			shortPrev := &mockPrevOuts{
				outputs: map[wire.OutPoint]*wire.TxOut{
					op0: wire.NewTxOut(vaultBalanceForShort, vault.pkScript),
					op1: wire.NewTxOut(carrier, env.mmScript),
				},
			}
			if err := execArkadeLeaf(t, vault, "redeemShort", "redeemShort", env.keys.emulatorKey, shortTx, 0, shortPrev, wit12, withClock(settleTime)); err != nil {
				t.Fatalf("redeemShort quorum (1,2) failed: %v", err)
			}
			if err := execArkadeLeaf(t, vault, "redeemShort", "redeemShort", env.keys.emulatorKey, shortTx, 0, shortPrev, witWrong2, withClock(settleTime)); err == nil {
				t.Fatal("expected redeemShort to reject mismatched quorum signer")
			}
		})
	}
}

// -----------------------------------------------------------------------------
// 5. NclVaultV1.merge(), reboard(), 2-of-2 L1 emergencySweep() + NclMintV1.reboard() (M3, M4, H2 fixes)
// -----------------------------------------------------------------------------

func TestNclVaultMergeReboardMintReboardAndEmergencySweep(t *testing.T) {
	env := newNclTestEnv(t)
	expiry := recordedDiaPrimary.expiry
	vault, mint := env.bindSeries(t, 2_500_000, 8_000_000, expiry)

	// Confirm standalone `split` was removed (M3 anti-shattering hardening)
	if _, hasSplit := vault.leafScripts["split"]; hasSplit {
		t.Fatal("expected NclVaultV1 to omit standalone split leaf")
	}

	// 1. Pure-BTC Vault merge() (no asset packet)
	opA := dummyOutPoint(60, 0)
	opB := dummyOutPoint(61, 0)
	mergeTx := wire.NewMsgTx(3)
	mergeTx.AddTxIn(wire.NewTxIn(&opA, nil, nil))
	mergeTx.AddTxIn(wire.NewTxIn(&opB, nil, nil))
	mergeTx.AddTxOut(wire.NewTxOut(70_000, vault.pkScript))
	mergePrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opA: wire.NewTxOut(30_000, vault.pkScript),
			opB: wire.NewTxOut(40_000, vault.pkScript),
		},
	}
	if err := execArkadeLeaf(t, vault, "merge", "merge", env.keys.emulatorKey, mergeTx, 0, mergePrev, nil); err != nil {
		t.Fatalf("NclVaultV1.merge vin 0 failed: %v", err)
	}
	if err := execArkadeLeaf(t, vault, "merge", "merge", env.keys.emulatorKey, mergeTx, 1, mergePrev, nil); err != nil {
		t.Fatalf("NclVaultV1.merge vin 1 failed: %v", err)
	}
	mergeLeak := mergeTx.Copy()
	mergeLeak.TxOut[0].Value = 69_999
	if err := execArkadeLeaf(t, vault, "merge", "merge", env.keys.emulatorKey, mergeLeak, 0, mergePrev, nil); err == nil {
		t.Fatal("expected NclVaultV1.merge to reject 1-sat value leak")
	}

	// 2. Reboard (tx.version == 2 intent): NclVaultV1 AND NclMintV1
	intentMsg := `{"type":"register","onchain_output_indexes":[]}`
	toSpend := dummyOutPoint(62, 0)
	reboardOp := dummyOutPoint(63, 0)
	reboardVaultTx := wire.NewMsgTx(2)
	reboardVaultTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	reboardVaultTx.AddTxIn(wire.NewTxIn(&reboardOp, nil, nil))
	reboardVaultTx.AddTxOut(wire.NewTxOut(50_000, vault.pkScript))
	reboardVaultPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			toSpend:   wire.NewTxOut(0, env.mmScript),
			reboardOp: wire.NewTxOut(50_000, vault.pkScript),
		},
	}
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", env.keys.emulatorKey, reboardVaultTx, 1, reboardVaultPrev, nil, arkade.WithIntentMessage(intentMsg)); err != nil {
		t.Fatalf("NclVaultV1.reboard failed: %v", err)
	}

	// M4 PoC regression test: NclMintV1.reboard() WITHOUT an asset packet MUST BE REJECTED!
	reboardMintNoPktTx := wire.NewMsgTx(2)
	reboardMintNoPktTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	reboardMintNoPktTx.AddTxIn(wire.NewTxIn(&reboardOp, nil, nil))
	reboardMintNoPktTx.AddTxOut(wire.NewTxOut(330, mint.pkScript))
	reboardMintPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			toSpend:   wire.NewTxOut(0, env.mmScript),
			reboardOp: wire.NewTxOut(330, mint.pkScript),
		},
	}
	if err := execArkadeLeaf(t, mint, "reboard", "reboard", env.keys.emulatorKey, reboardMintNoPktTx, 1, reboardMintPrev, nil, arkade.WithIntentMessage(intentMsg)); err == nil {
		t.Fatal("expected NclMintV1.reboard to REJECT intent with no asset packet (M4)")
	}

	// Second-pass PoC regression: decoy packet listing junkAsset instead of controlAsset MUST BE REJECTED!
	decoyPkt := asset.Packet{{
		AssetId: &env.junkAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}}
	decoyTx := reboardMintNoPktTx.Copy()
	decoyTx.AddTxOut(makeAssetPacketTxOut(t, decoyPkt))
	if err := execArkadeLeaf(t, mint, "reboard", "reboard", env.keys.emulatorKey, decoyTx, 1, reboardMintPrev, nil, arkade.WithIntentMessage(intentMsg)); err == nil {
		t.Fatal("expected NclMintV1.reboard to REJECT decoy packet without exact controlAsset")
	}

	// NclMintV1.reboard() WITH controlAsset preserved on vin 1 -> vout 0 PASSES!
	mintReboardPkt := asset.Packet{{
		AssetId: &env.controlAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}}
	reboardMintTx := reboardMintNoPktTx.Copy()
	reboardMintTx.AddTxOut(makeAssetPacketTxOut(t, mintReboardPkt))
	if err := execArkadeLeaf(t, mint, "reboard", "reboard", env.keys.emulatorKey, reboardMintTx, 1, reboardMintPrev, nil, arkade.WithIntentMessage(intentMsg)); err != nil {
		t.Fatalf("NclMintV1.reboard preserving controlAsset failed: %v", err)
	}
	// Dropping controlAsset during NclMintV1.reboard -> OP_TUNNEL rejects!
	mintReboardBadPkt := asset.Packet{{
		AssetId: &env.controlAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
	}}
	reboardMintBadTx := reboardMintTx.Copy()
	reboardMintBadTx.TxOut[1] = makeAssetPacketTxOut(t, mintReboardBadPkt)
	if err := execArkadeLeaf(t, mint, "reboard", "reboard", env.keys.emulatorKey, reboardMintBadTx, 1, reboardMintPrev, nil, arkade.WithIntentMessage(intentMsg)); err == nil {
		t.Fatal("expected NclMintV1.reboard to reject burning controlAsset")
	}

	// 3. H2 fix: 30-day 2-of-2 L1 emergencySweep on BOTH NclVaultV1 and NclMintV1
	for name, bound := range map[string]compiledContract{"vault": vault, "mint": mint} {
		l1Tx := wire.NewMsgTx(2)
		in := wire.NewTxIn(&opA, nil, nil)
		in.Sequence = uint32(exitSequence(testNclEmergencyDelay))
		l1Tx.AddTxIn(in)
		l1Tx.AddTxOut(wire.NewTxOut(50_000, env.userScript))
		// CheckMultisig expects reverse stack order: [sigB, sigA] -> pass backupBPriv, backupAPriv
		if err := runL1TapscriptLeaf(t, bound.leafScripts["emergencySweep"], l1Tx, wire.NewTxOut(50_000, nil), []*btcec.PrivateKey{env.backupBPriv, env.backupAPriv}); err != nil {
			t.Fatalf("%s L1 2-of-2 emergencySweep failed: %v", name, err)
		}
		// Single key (backupAPriv twice) MUST FAIL!
		if err := runL1TapscriptLeaf(t, bound.leafScripts["emergencySweep"], l1Tx.Copy(), wire.NewTxOut(50_000, nil), []*btcec.PrivateKey{env.backupAPriv, env.backupAPriv}); err == nil {
			t.Fatalf("expected %s L1 emergencySweep to reject single backup key", name)
		}
		// Short CSV sequence (30d - 512s) MUST FAIL!
		shortTx := l1Tx.Copy()
		shortTx.TxIn[0].Sequence = uint32(exitSequence(testNclEmergencyDelay - 512))
		if err := runL1TapscriptLeaf(t, bound.leafScripts["emergencySweep"], shortTx, wire.NewTxOut(50_000, nil), []*btcec.PrivateKey{env.backupBPriv, env.backupAPriv}); err == nil {
			t.Fatalf("expected %s L1 emergencySweep to reject short CSV sequence", name)
		}
	}
}

// -----------------------------------------------------------------------------
// 6. NclExitIntentV1 — Atomic Early Exit (M1 locked-sats preservation + Cashless & USD Repayment)
// -----------------------------------------------------------------------------

func TestNclExitIntentCashlessAndUsdRepayment(t *testing.T) {
	env := newNclTestEnv(t)
	now := int64(1_795_000_000)
	deadline := now + 600
	carrier := int64(330)
	extraUserSats := int64(5_000) // e.g., user's Long coin carries opening overpay change!
	lockedSats := carrier + extraUserSats

	// Flow 1: Cashless Early Settle (0.50 Long + 5,330 user sats -> 0.21 BTC + 5,330 sats back to user!)
	q := uint64(50_000_000)
	netBtc := int64(21_000_000)
	cashlessIntent := compileArtifact(t, env.exitArt, nclExitIntentArgs(
		env.userPriv.PubKey(), env.userScript, netBtc, deadline,
	), env.keys)

	op0 := dummyOutPoint(70, 0)
	op1 := dummyOutPoint(71, 0)
	cashlessPkt := asset.Packet{{
		AssetId: &env.longAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: q}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: q}},
	}}
	cashlessTx := wire.NewMsgTx(3)
	cashlessTx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	cashlessTx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
	cashlessTx.AddTxOut(wire.NewTxOut(netBtc+lockedSats, env.userScript))
	cashlessTx.AddTxOut(wire.NewTxOut(carrier, env.mmScript))
	cashlessTx.AddTxOut(makeAssetPacketTxOut(t, cashlessPkt))
	cashlessPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			op0: wire.NewTxOut(lockedSats, cashlessIntent.pkScript),
			op1: wire.NewTxOut(netBtc+carrier, env.mmScript),
		},
	}
	cashlessPrevAssets := map[int][]asset.Asset{
		0: {{AssetId: env.longAsset.String(), Amount: q}},
	}
	if err := asset.ValidateAssetTransaction(context.Background(), cashlessTx, cashlessPkt, cashlessPrevAssets, env.assetSrc); err != nil {
		t.Fatalf("cashless early exit asset validation failed: %v", err)
	}
	if err := execArkadeLeaf(t, cashlessIntent, "finalize", "finalize", env.keys.emulatorKey, cashlessTx, 0, cashlessPrev, nil, withClock(now)); err != nil {
		t.Fatalf("cashless NclExitIntentV1.finalize failed: %v", err)
	}

	// Negative (M1): MM tries to keep user's locked sats (pays only netBtc instead of netBtc + lockedSats) -> REJECTED!
	stealLocked := cashlessTx.Copy()
	stealLocked.TxOut[0].Value = netBtc
	stealLocked.TxOut[1].Value = carrier + lockedSats
	if err := execArkadeLeaf(t, cashlessIntent, "finalize", "finalize", env.keys.emulatorKey, stealLocked, 0, cashlessPrev, nil, withClock(now)); err == nil {
		t.Fatal("expected NclExitIntentV1.finalize to reject MM pocketing user's locked sats (M1)")
	}
	// Even 1 sat short of netBtc + lockedSats -> REJECTED!
	stealOne := cashlessTx.Copy()
	stealOne.TxOut[0].Value = netBtc + lockedSats - 1
	stealOne.TxOut[1].Value = carrier + 1
	if err := execArkadeLeaf(t, cashlessIntent, "finalize", "finalize", env.keys.emulatorKey, stealOne, 0, cashlessPrev, nil, withClock(now)); err == nil {
		t.Fatal("expected NclExitIntentV1.finalize to reject 1-sat short payout")
	}

	// Negative: junk asset attached to user's BTC payout out[0] -> REJECTED!
	badJunkPkt := asset.Packet{
		cashlessPkt[0],
		{
			AssetId: &env.junkAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
		},
	}
	badJunk := cashlessTx.Copy()
	badJunk.TxOut[2] = makeAssetPacketTxOut(t, badJunkPkt)
	if err := execArkadeLeaf(t, cashlessIntent, "finalize", "finalize", env.keys.emulatorKey, badJunk, 0, cashlessPrev, nil, withClock(now)); err == nil {
		t.Fatal("expected NclExitIntentV1.finalize to reject junk asset on BTC payout output")
	}

	// Flow 2: Atomic USD Early Repayment (0.50 Long + $13,000 USD + carrier -> full 0.50 BTC + carrier back to user!)
	repayUsd := uint64(1_300_000)
	repayIntent := compileArtifact(t, env.exitArt, nclExitIntentArgs(
		env.userPriv.PubKey(), env.userScript, int64(q), deadline,
	), env.keys)

	repayPkt := asset.Packet{
		{
			AssetId: &env.longAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: q}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: q}},
		},
		{
			AssetId: &env.usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: repayUsd}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: repayUsd}},
		},
	}
	repayTx := wire.NewMsgTx(3)
	repayTx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	repayTx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
	repayTx.AddTxOut(wire.NewTxOut(int64(q)+carrier, env.userScript))
	repayTx.AddTxOut(wire.NewTxOut(carrier, env.mmScript))
	repayTx.AddTxOut(makeAssetPacketTxOut(t, repayPkt))
	repayPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			op0: wire.NewTxOut(carrier, repayIntent.pkScript),
			op1: wire.NewTxOut(int64(q)+carrier, env.mmScript),
		},
	}
	repayPrevAssets := map[int][]asset.Asset{
		0: {
			{AssetId: env.longAsset.String(), Amount: q},
			{AssetId: env.usdAsset.String(), Amount: repayUsd},
		},
	}
	if err := asset.ValidateAssetTransaction(context.Background(), repayTx, repayPkt, repayPrevAssets, env.assetSrc); err != nil {
		t.Fatalf("USD early repayment asset validation failed: %v", err)
	}
	if err := execArkadeLeaf(t, repayIntent, "finalize", "finalize", env.keys.emulatorKey, repayTx, 0, repayPrev, nil, withClock(now)); err != nil {
		t.Fatalf("USD early repayment NclExitIntentV1.finalize failed: %v", err)
	}

	// Cancel / cancelAuto on unfilled USD Repayment intent refunds 100% of sats + Long + USD via OP_TUNNEL!
	refundPkt := asset.Packet{
		{
			AssetId: &env.longAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: q}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: q}},
		},
		{
			AssetId: &env.usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: repayUsd}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: repayUsd}},
		},
	}
	refundTx := wire.NewMsgTx(3)
	refundTx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
	refundTx.AddTxOut(wire.NewTxOut(carrier, env.userScript))
	refundTx.AddTxOut(makeAssetPacketTxOut(t, refundPkt))
	refundPrev := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			op0: wire.NewTxOut(carrier, repayIntent.pkScript),
		},
	}
	if err := asset.ValidateAssetTransaction(context.Background(), refundTx, refundPkt, repayPrevAssets, env.assetSrc); err != nil {
		t.Fatalf("USD repayment refund asset validation failed: %v", err)
	}
	if err := execArkadeLeaf(t, repayIntent, "cancel", "cancel", env.keys.emulatorKey, refundTx, 0, refundPrev, nil, withClock(deadline)); err != nil {
		t.Fatalf("NclExitIntentV1.cancel full asset refund failed: %v", err)
	}
	if err := execArkadeLeaf(t, repayIntent, "cancelAuto", "cancelCltv", env.keys.emulatorKey, refundTx, 0, refundPrev, nil, withClock(deadline)); err != nil {
		t.Fatalf("NclExitIntentV1.cancelAuto full asset refund failed: %v", err)
	}

	// Negative: drop USD tokens during cancel -> OP_TUNNEL rejects!
	badRefundPkt := asset.Packet{
		refundPkt[0],
		{
			AssetId: &env.usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: repayUsd}},
		},
	}
	badRefund := refundTx.Copy()
	badRefund.TxOut[1] = makeAssetPacketTxOut(t, badRefundPkt)
	if err := execArkadeLeaf(t, repayIntent, "cancel", "cancel", env.keys.emulatorKey, badRefund, 0, refundPrev, nil, withClock(deadline)); err == nil {
		t.Fatal("expected NclExitIntentV1.cancel OP_TUNNEL to reject missing USD refund")
	}

	// L1 unilateral exit
	l1Exit := wire.NewMsgTx(2)
	in := wire.NewTxIn(&op0, nil, nil)
	in.Sequence = uint32(exitSequence(testExitDelay))
	l1Exit.AddTxIn(in)
	l1Exit.AddTxOut(wire.NewTxOut(carrier, env.userScript))
	if err := runL1TapscriptLeaf(t, repayIntent.leafScripts["unilateral"], l1Exit, wire.NewTxOut(carrier, nil), []*btcec.PrivateKey{env.userPriv}); err != nil {
		t.Fatalf("NclExitIntentV1 L1 unilateral exit failed: %v", err)
	}
	_ = fmt.Sprintf("verified NCL V1 exit pkScript=%x", repayIntent.pkScript)
}

// -----------------------------------------------------------------------------
// 7. Cross-Language Golden Vector Test (verified by protocol/ncl.test.ts!)
// -----------------------------------------------------------------------------

func TestNclGoldenTaprootScripts(t *testing.T) {
	env := newNclTestEnv(t)
	expiry := int64(1796310900)
	deadline := int64(1796300000)

	vault, mint := env.bindSeries(t, 2_500_000, 8_000_000, expiry)
	genVault := compileArtifact(t, env.genesisVaultArt, map[string][]byte{
		"publisherPk": schnorr.SerializePubKey(env.mmPriv.PubKey()),
		"exit":        int64Bytes(exitSequence(testExitDelay)),
	}, env.keys)
	openIntent := compileArtifact(t, env.openArt, nclOpenIntentArgs(
		env.userPriv.PubKey(),
		env.userScript, mint.pkScript, vault.pkScript, env.satoraScript,
		env.longAsset, env.shortAsset, 100_000_000, 45_000_000,
		env.usdAsset, 0,
		deadline,
	), env.keys)
	exitIntent := compileArtifact(t, env.exitArt, nclExitIntentArgs(
		env.userPriv.PubKey(), env.userScript, 21_000_000, deadline,
	), env.keys)

	t.Logf("GOLDEN_VAULT_PKSCRIPT=%x", vault.pkScript)
	t.Logf("GOLDEN_MINT_PKSCRIPT=%x", mint.pkScript)
	t.Logf("GOLDEN_GENESIS_VAULT_PKSCRIPT=%x", genVault.pkScript)
	t.Logf("GOLDEN_OPEN_PKSCRIPT=%x", openIntent.pkScript)
	t.Logf("GOLDEN_EXIT_PKSCRIPT=%x", exitIntent.pkScript)
	t.Logf("GOLDEN_LONG_ASSET_ID=%s", env.longAsset.String())
	t.Logf("GOLDEN_SHORT_ASSET_ID=%s", env.shortAsset.String())

	seen := map[string]string{}
	for name, scr := range map[string][]byte{
		"vault":        vault.pkScript,
		"mint":         mint.pkScript,
		"genesisVault": genVault.pkScript,
		"open":         openIntent.pkScript,
		"exit":         exitIntent.pkScript,
	} {
		h := hex.EncodeToString(scr)
		if len(scr) != 34 || scr[0] != txscript.OP_1 || scr[1] != 0x20 {
			t.Fatalf("%s invalid P2TR script: %s", name, h)
		}
		if prevName, dup := seen[h]; dup {
			t.Fatalf("duplicate pkScript between %s and %s", prevName, name)
		}
		seen[h] = name
	}
}
