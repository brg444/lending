package contractstest

import (
	"encoding/binary"
	"encoding/hex"
	"math/big"
	"testing"
	"time"

	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

const (
	testV4VoidAfter int64 = 7 * 86_400
	modeStandard    int64 = 0
	modeCollateral  int64 = 1
)

func optionIntentV2Args(
	userPk *btcec.PublicKey,
	userScript, solverScript, optionScript, payoutScript []byte,
	side, fundingMode, collateral, premium, payoutAmount, deadline int64,
) map[string][]byte {
	return map[string][]byte{
		"userPk":               schnorr.SerializePubKey(userPk),
		"userScript.program":   userScript[2:],
		"userScript.version":   int64Bytes(1),
		"solverScript.program": solverScript[2:],
		"solverScript.version": int64Bytes(1),
		"optionScript.program": optionScript[2:],
		"optionScript.version": int64Bytes(1),
		"payoutScript.program": payoutScript[2:],
		"payoutScript.version": int64Bytes(1),
		"side":                 int64Bytes(side),
		"fundingMode":          int64Bytes(fundingMode),
		"collateral":           int64Bytes(collateral),
		"premium":              int64Bytes(premium),
		"payoutAmount":         int64Bytes(payoutAmount),
		"deadline":             int64Bytes(deadline),
		"exit":                 int64Bytes(exitSequence(testExitDelay)),
	}
}

func optionVaultV4Args(
	kind int64,
	writerPk, holderPk, oraclePk, oracleB, oracleC, backupPk *btcec.PublicKey,
	writerScript, holderScript []byte,
	strike, limit, collateral, premium, expiry, voidAfter int64,
) map[string][]byte {
	return map[string][]byte{
		"kind":                 int64Bytes(kind),
		"writerPk":             schnorr.SerializePubKey(writerPk),
		"holderPk":             schnorr.SerializePubKey(holderPk),
		"writerScript.program": writerScript[2:],
		"writerScript.version": int64Bytes(1),
		"holderScript.program": holderScript[2:],
		"holderScript.version": int64Bytes(1),
		"strike":               int64Bytes(strike),
		"limit":                int64Bytes(limit),
		"collateral":           int64Bytes(collateral),
		"premium":              int64Bytes(premium),
		"expiry":               int64Bytes(expiry),
		"oraclePk":             schnorr.SerializePubKey(oraclePk),
		"oracleB":              schnorr.SerializePubKey(oracleB),
		"oracleC":              schnorr.SerializePubKey(oracleC),
		"backupPk":             schnorr.SerializePubKey(backupPk),
		"voidAfter":            int64Bytes(voidAfter),
		"fallbackDelay":        int64Bytes(exitSequence(testFallbackDelay)),
		"finalExitDelay":       int64Bytes(exitSequence(testFinalExitDelay)),
	}
}

func runL1TapscriptLeaf(
	t *testing.T,
	leafScript []byte,
	tx *wire.MsgTx,
	prevOut *wire.TxOut,
	signers []*btcec.PrivateKey,
) error {
	t.Helper()
	tapLeaf := txscript.NewBaseTapLeaf(leafScript)
	tree := txscript.AssembleTaprootScriptTree(tapLeaf)
	internalKey := privKeyFromByte(99).PubKey()
	tapHash := tree.RootNode.TapHash()
	outputKey := txscript.ComputeTaprootOutputKey(internalKey, tapHash[:])
	prevOut.PkScript = p2trScript(schnorr.SerializePubKey(outputKey))

	proof := tree.LeafMerkleProofs[0]
	ctrl := proof.ToControlBlock(internalKey)
	ctrlBytes, err := ctrl.ToBytes()
	if err != nil {
		t.Fatalf("control block: %v", err)
	}

	fetcher := txscript.NewCannedPrevOutputFetcher(prevOut.PkScript, prevOut.Value)
	sigHashes := txscript.NewTxSigHashes(tx, fetcher)
	sigHash, err := txscript.CalcTapscriptSignaturehash(sigHashes, txscript.SigHashDefault, tx, 0, fetcher, tapLeaf)
	if err != nil {
		t.Fatalf("tapscript sighash: %v", err)
	}

	wit := make(wire.TxWitness, 0, len(signers)+2)
	for _, s := range signers {
		sig, err := schnorr.Sign(s, sigHash)
		if err != nil {
			t.Fatalf("schnorr sign: %v", err)
		}
		wit = append(wit, sig.Serialize())
	}
	wit = append(wit, leafScript, ctrlBytes)
	tx.TxIn[0].Witness = wit

	vm, err := txscript.NewEngine(
		prevOut.PkScript,
		tx,
		0,
		txscript.StandardVerifyFlags,
		nil,
		sigHashes,
		prevOut.Value,
		fetcher,
	)
	if err != nil {
		return err
	}
	return vm.Execute()
}

func TestOptionIntentV2AllModesAndNegativeCases(t *testing.T) {
	user := privKeyFromByte(71)
	solver := privKeyFromByte(72)
	vaultKey := privKeyFromByte(73)
	satoraVhtlc := privKeyFromByte(74)
	server := privKeyFromByte(75)
	emulator := privKeyFromByte(76)
	keys := contractKeys{serverKey: server.PubKey(), emulatorKey: emulator.PubKey()}

	userScript := p2trScript(xOnlyPub(user))
	solverScript := p2trScript(xOnlyPub(solver))
	optionScript := p2trScript(xOnlyPub(vaultKey))
	payoutScript := p2trScript(xOnlyPub(satoraVhtlc))

	art := loadArtifact(t, "option_intent_v2.artifact.json")
	now := time.Now().Unix()
	openDeadline := now + 600
	pastDeadline := now - 60

	const col int64 = 40_000_000    // 0.40 BTC
	const prem int64 = 20_800_000   // 0.208 BTC (deep-ITM call stake)
	const advance int64 = 19_200_000 // 0.192 BTC (< 0.20 BTC Satora cap)

	runFill := func(bound compiledContract, locked, deskIn int64, outs []*wire.TxOut, inputIdx int) error {
		op0 := dummyOutPoint(80, 0)
		op1 := dummyOutPoint(81, 0)
		tx := wire.NewMsgTx(3)
		prevs := map[wire.OutPoint]*wire.TxOut{}
		if inputIdx == 0 {
			tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
			prevs[op0] = &wire.TxOut{Value: locked, PkScript: bound.pkScript}
			if deskIn > 0 {
				tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
				prevs[op1] = &wire.TxOut{Value: deskIn, PkScript: solverScript}
			}
		} else {
			tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
			tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
			prevs[op1] = &wire.TxOut{Value: deskIn, PkScript: solverScript}
			prevs[op0] = &wire.TxOut{Value: locked, PkScript: bound.pkScript}
		}
		for _, o := range outs {
			tx.AddTxOut(o)
		}
		return execArkadeLeaf(t, bound, "finalize", "finalize", emulator.PubKey(), tx, inputIdx, &mockPrevOuts{outputs: prevs}, nil)
	}

	// =========================================================================
	// 1. Arrangement B: side=1, fundingMode=1 (collateral-funded chained swap)
	// =========================================================================
	intentB := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, payoutScript,
		1, modeCollateral, col, prem, advance, openDeadline,
	), keys)

	// 1a. Exact deposit, exact advance to Satora VHTLC, desk float change at out[2]
	if err := runFill(intentB, col, 25_000_000, []*wire.TxOut{
		{Value: advance, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
		{Value: 25_000_000 - advance, PkScript: solverScript},
	}, 0); err != nil {
		t.Fatalf("Arrangement B exact fill should succeed: %v", err)
	}

	// 1b. Overfunded deposit (change > DUST returns to userScript at out[2], desk change at out[3])
	if err := runFill(intentB, col+10_000, 25_000_000, []*wire.TxOut{
		{Value: advance, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
		{Value: 10_000, PkScript: userScript},
		{Value: 25_000_000 - advance, PkScript: solverScript},
	}, 0); err != nil {
		t.Fatalf("Arrangement B overfunded fill should succeed: %v", err)
	}

	// 1c. Sub-dust overfunding (<= 330 sats) folds cleanly into vault output (no out[2] required)
	if err := runFill(intentB, col+200, advance, []*wire.TxOut{
		{Value: advance, PkScript: payoutScript},
		{Value: col + 200, PkScript: optionScript},
	}, 0); err != nil {
		t.Fatalf("Arrangement B sub-dust overfunding should succeed: %v", err)
	}

	// 1d. No-swap BTC-advance variant: payoutScript == userScript (exact AND overfunded with zero double-counting)
	intentBNoSwap := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, userScript,
		1, modeCollateral, col, prem, advance, openDeadline,
	), keys)
	if err := runFill(intentBNoSwap, col, advance, []*wire.TxOut{
		{Value: advance, PkScript: userScript},
		{Value: col, PkScript: optionScript},
	}, 0); err != nil {
		t.Fatalf("Arrangement B no-swap (payoutScript == userScript) exact fill should succeed: %v", err)
	}
	if err := runFill(intentBNoSwap, col+5_000, advance, []*wire.TxOut{
		{Value: advance, PkScript: userScript},
		{Value: col, PkScript: optionScript},
		{Value: 5_000, PkScript: userScript},
	}, 0); err != nil {
		t.Fatalf("Arrangement B no-swap overfunded fill should succeed: %v", err)
	}
	// Missing out[2] when overfunded on no-swap must STILL fail (out[0] cannot double-count change!)
	if err := runFill(intentBNoSwap, col+5_000, advance, []*wire.TxOut{
		{Value: advance, PkScript: userScript},
		{Value: col + 5_000, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B no-swap overfunded fill missing out[2] change must fail")
	}

	// 1e. Exact equality enforcement on out[0]: +1 sat OR -1 sat MUST fail (Satora clientinvalidfunded protection)
	if err := runFill(intentB, col, advance+1, []*wire.TxOut{
		{Value: advance + 1, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B payoutAmount + 1 sat must fail exact equality")
	}
	if err := runFill(intentB, col, advance, []*wire.TxOut{
		{Value: advance - 1, PkScript: payoutScript},
		{Value: col + 1, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B payoutAmount - 1 sat must fail exact equality")
	}

	// 1f. Script & aliasing rejections on Arrangement B
	if err := runFill(intentB, col, advance, []*wire.TxOut{
		{Value: advance, PkScript: userScript}, // wrong script (expected payoutScript)
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B wrong payout script must fail")
	}
	intentBAliasVault := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, optionScript,
		1, modeCollateral, col, prem, advance, openDeadline,
	), keys)
	if err := runFill(intentBAliasVault, col, advance, []*wire.TxOut{
		{Value: advance, PkScript: optionScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B payoutScript == optionScript must fail")
	}
	intentBAliasSolver := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, solverScript,
		1, modeCollateral, col, prem, advance, openDeadline,
	), keys)
	if err := runFill(intentBAliasSolver, col, advance, []*wire.TxOut{
		{Value: advance, PkScript: solverScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B payoutScript == solverScript must fail")
	}

	// 1g. Short collateral, short deposit, missing overfunding change, bad payout bounds, expired, wrong inputIdx
	if err := runFill(intentB, col, advance, []*wire.TxOut{
		{Value: advance, PkScript: payoutScript},
		{Value: col - 1, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B short vault collateral must fail")
	}
	if err := runFill(intentB, col-1, advance+1, []*wire.TxOut{
		{Value: advance, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B underfunded intent must fail")
	}
	if err := runFill(intentB, col+10_000, advance, []*wire.TxOut{
		{Value: advance, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
		{Value: 9_999, PkScript: userScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B short user change must fail")
	}
	if err := runFill(intentB, col, advance, []*wire.TxOut{
		{Value: advance, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
	}, 1); err == nil {
		t.Fatal("Arrangement B activeInputIndex != 0 must fail")
	}
	intentBZeroPayout := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, payoutScript,
		1, modeCollateral, col, prem, 0, openDeadline,
	), keys)
	if err := runFill(intentBZeroPayout, col, 0, []*wire.TxOut{
		{Value: 0, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B payoutAmount == 0 must fail")
	}
	intentBOverCap := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, payoutScript,
		1, modeCollateral, col, prem, col, openDeadline,
	), keys)
	if err := runFill(intentBOverCap, col, col, []*wire.TxOut{
		{Value: col, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B payoutAmount >= collateral must fail")
	}
	intentBExpired := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, payoutScript,
		1, modeCollateral, col, prem, advance, pastDeadline,
	), keys)
	if err := runFill(intentBExpired, col, advance, []*wire.TxOut{
		{Value: advance, PkScript: payoutScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement B expired intent fill must fail")
	}

	// =========================================================================
	// 2. Arrangement A: side=1, fundingMode=0, payoutAmount > 0 (buy call + swap)
	// =========================================================================
	intentA := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, payoutScript,
		1, modeStandard, col, prem, advance, openDeadline,
	), keys)
	if err := runFill(intentA, prem+advance, col, []*wire.TxOut{
		{Value: prem, PkScript: solverScript},
		{Value: col, PkScript: optionScript},
		{Value: advance, PkScript: payoutScript},
	}, 0); err != nil {
		t.Fatalf("Arrangement A exact fill should succeed: %v", err)
	}
	if err := runFill(intentA, prem+advance+5_000, col, []*wire.TxOut{
		{Value: prem, PkScript: solverScript},
		{Value: col, PkScript: optionScript},
		{Value: advance, PkScript: payoutScript},
		{Value: 5_000, PkScript: userScript},
	}, 0); err != nil {
		t.Fatalf("Arrangement A overfunded fill should succeed: %v", err)
	}
	if err := runFill(intentA, prem+advance+1, col, []*wire.TxOut{
		{Value: prem, PkScript: solverScript},
		{Value: col, PkScript: optionScript},
		{Value: advance + 1, PkScript: payoutScript},
	}, 0); err == nil {
		t.Fatal("Arrangement A payoutAmount + 1 must fail exact equality")
	}
	if err := runFill(intentA, prem+advance-1, col+1, []*wire.TxOut{
		{Value: prem, PkScript: solverScript},
		{Value: col, PkScript: optionScript},
		{Value: advance, PkScript: payoutScript},
	}, 0); err == nil {
		t.Fatal("Arrangement A short user deposit must fail")
	}
	intentAAliasVault := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, optionScript,
		1, modeStandard, col, prem, advance, openDeadline,
	), keys)
	if err := runFill(intentAAliasVault, prem+advance, col, []*wire.TxOut{
		{Value: prem, PkScript: solverScript},
		{Value: col, PkScript: optionScript},
		{Value: advance, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("Arrangement A payoutScript == optionScript must fail")
	}

	// =========================================================================
	// 3. Backwards-compatible OptionIntentV1 flows (fundingMode=0, payoutAmount=0)
	// =========================================================================
	intentSide0 := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, userScript,
		0, modeStandard, col, 1_500_000, 0, openDeadline,
	), keys)
	if err := runFill(intentSide0, col+4_000, 1_500_000, []*wire.TxOut{
		{Value: 1_500_000 + 4_000, PkScript: userScript},
		{Value: col, PkScript: optionScript},
	}, 0); err != nil {
		t.Fatalf("side 0 standard fill should succeed: %v", err)
	}
	intentSide0BadMode := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, payoutScript,
		0, modeCollateral, col, 1_500_000, 0, openDeadline,
	), keys)
	if err := runFill(intentSide0BadMode, col, 1_500_000, []*wire.TxOut{
		{Value: 1_500_000, PkScript: userScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("side 0 with fundingMode=1 must fail")
	}
	intentSide0BadPayout := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, payoutScript,
		0, modeStandard, col, 1_500_000, advance, openDeadline,
	), keys)
	if err := runFill(intentSide0BadPayout, col, 1_500_000, []*wire.TxOut{
		{Value: 1_500_000, PkScript: userScript},
		{Value: col, PkScript: optionScript},
	}, 0); err == nil {
		t.Fatal("side 0 with payoutAmount > 0 must fail")
	}

	intentSide1V1 := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, userScript,
		1, modeStandard, col, prem, 0, openDeadline,
	), keys)
	if err := runFill(intentSide1V1, prem+5_000, col, []*wire.TxOut{
		{Value: prem, PkScript: solverScript},
		{Value: col, PkScript: optionScript},
		{Value: 5_000, PkScript: userScript},
	}, 0); err != nil {
		t.Fatalf("side 1 payoutAmount=0 V1-compat fill should succeed: %v", err)
	}

	// =========================================================================
	// 4. Cancel & L1 exit paths ALWAYS pay userScript, never payoutScript
	// =========================================================================
	runCancel := func(bound compiledContract, fnName, leafName string, destScript []byte, extraInput bool) error {
		op0 := dummyOutPoint(82, 0)
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
		prevs := map[wire.OutPoint]*wire.TxOut{op0: {Value: col, PkScript: bound.pkScript}}
		if extraInput {
			op1 := dummyOutPoint(83, 0)
			tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
			prevs[op1] = &wire.TxOut{Value: 1_000, PkScript: solverScript}
		}
		tx.AddTxOut(wire.NewTxOut(col, destScript))
		return execArkadeLeaf(t, bound, fnName, leafName, emulator.PubKey(), tx, 0, &mockPrevOuts{outputs: prevs}, nil)
	}

	if err := runCancel(intentBExpired, "cancel", "cancel", userScript, false); err != nil {
		t.Fatalf("cancel after deadline to userScript should succeed: %v", err)
	}
	if err := runCancel(intentBExpired, "cancelAuto", "cancelCltv", userScript, false); err != nil {
		t.Fatalf("cancelAuto via cancelCltv leaf after deadline to userScript should succeed: %v", err)
	}
	if err := runCancel(intentBExpired, "cancel", "cancel", payoutScript, false); err == nil {
		t.Fatal("cancel to payoutScript (instead of userScript) must fail")
	}
	if err := runCancel(intentB, "cancel", "cancel", userScript, false); err == nil {
		t.Fatal("cancel before deadline must fail")
	}
	if err := runCancel(intentBExpired, "cancel", "cancel", userScript, true); err == nil {
		t.Fatal("multi-input cancel must fail")
	}

	// Deterministic pkScript parity fixture (fixed deadline = 1800000000, verified against TS contracts/index.test.ts)
	intentBParity := compileArtifact(t, art, optionIntentV2Args(
		user.PubKey(), userScript, solverScript, optionScript, payoutScript,
		1, modeCollateral, col, prem, advance, 1_800_000_000,
	), keys)
	const wantTsIntentV2PkScript = "5120004aadcb1840d8dc6b5d585c8c55573fba5d049d4f317b13f754e01b3f2c25f2"
	if got := hex.EncodeToString(intentBParity.pkScript); got != wantTsIntentV2PkScript {
		t.Fatalf("Go/TS OptionIntentV2 pkScript parity mismatch:\n  go=%s\n  ts=%s", got, wantTsIntentV2PkScript)
	}

	// Real Bitcoin L1 Tapscript validation for unilateral exit (older(exit))
	opUni := dummyOutPoint(84, 0)
	txUniEarly := wire.NewMsgTx(2)
	txUniEarly.AddTxIn(&wire.TxIn{PreviousOutPoint: opUni, Sequence: uint32(exitSequence(testExitDelay - 512))})
	txUniEarly.AddTxOut(wire.NewTxOut(col, userScript))
	if err := runL1TapscriptLeaf(t, intentB.leafScripts["unilateral"], txUniEarly, &wire.TxOut{Value: col}, []*btcec.PrivateKey{user}); err == nil {
		t.Fatal("L1 unilateral exit before CSV exit delay must fail")
	}
	txUniOk := wire.NewMsgTx(2)
	txUniOk.AddTxIn(&wire.TxIn{PreviousOutPoint: opUni, Sequence: uint32(exitSequence(testExitDelay))})
	txUniOk.AddTxOut(wire.NewTxOut(col, userScript))
	if err := runL1TapscriptLeaf(t, intentB.leafScripts["unilateral"], txUniOk, &wire.TxOut{Value: col}, []*btcec.PrivateKey{user}); err != nil {
		t.Fatalf("L1 unilateral exit at CSV exit delay should succeed: %v", err)
	}
}

func TestOptionVaultV4Kind7DiaBackupAndVoid(t *testing.T) {
	writer := privKeyFromByte(81)
	holder := privKeyFromByte(82)
	oracle := privKeyFromByte(83)
	oracleB := privKeyFromByte(84)
	oracleC := privKeyFromByte(85)
	backup := privKeyFromByte(86)
	stranger := privKeyFromByte(87)
	server := privKeyFromByte(88)
	emulator := privKeyFromByte(89)
	keys := contractKeys{serverKey: server.PubKey(), emulatorKey: emulator.PubKey()}

	writerScript := p2trScript(xOnlyPub(writer))
	holderScript := p2trScript(xOnlyPub(holder))

	artV4 := loadArtifact(t, "option_vault_v4.artifact.json")

	d1 := recordedDia1       // $58,728.26 (5_872_826 cents), diaKey=1
	d0 := recordedDiaPrimary // $52,950.25 (5_295_025 cents), diaKey=0
	p1 := mustBigInt(d1.rawPrice)
	sig1 := mustHex(t, d1.sigHex)
	p0 := mustBigInt(d0.rawPrice)
	sig0 := mustHex(t, d0.sigHex)

	const oneBtc int64 = 100_000_000
	const tenBtc int64 = 1_000_000_000 // Q_MAX
	const deepPrem int64 = 52_000_000  // deep-ITM call stake (~0.52 BTC)

	runPrimarySettle := func(
		v compiledContract,
		locked int64,
		outs []*wire.TxOut,
		d recordedDia,
		price *big.Int,
		diaSig []byte,
		oSigner *btcec.PrivateKey,
		extraInput bool,
	) error {
		op0 := dummyOutPoint(90, 0)
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
		prevs := map[wire.OutPoint]*wire.TxOut{op0: {Value: locked, PkScript: v.pkScript}}
		if extraInput {
			op1 := dummyOutPoint(91, 0)
			tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
			prevs[op1] = &wire.TxOut{Value: 1_000, PkScript: writerScript}
		}
		for _, o := range outs {
			tx.AddTxOut(o)
		}
		oSig, err := schnorr.Sign(oSigner, fixDigest(d.expiry, d.cents, d.sampleTime))
		if err != nil {
			t.Fatalf("oracle sign: %v", err)
		}
		wit := wire.TxWitness{
			oSig.Serialize(),
			diaSig,
			int64Bytes(d.diaKey),
			int64Bytes(d.intentExpiry),
			scriptNumBytes(mustBigInt(d.nonce)),
			int64Bytes(d.sampleTime),
			scriptNumBytes(price),
		}
		return execArkadeLeaf(t, v, "settle", "settle", emulator.PubKey(), tx, 0, &mockPrevOuts{outputs: prevs}, wit)
	}

	runDiaBackupSettle := func(
		v compiledContract,
		locked int64,
		outs []*wire.TxOut,
		d recordedDia,
		price *big.Int,
		diaSig []byte,
		backupIdx int64,
		bSigner *btcec.PrivateKey,
		extraInput bool,
	) error {
		op0 := dummyOutPoint(92, 0)
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&op0, nil, nil))
		prevs := map[wire.OutPoint]*wire.TxOut{op0: {Value: locked, PkScript: v.pkScript}}
		if extraInput {
			op1 := dummyOutPoint(93, 0)
			tx.AddTxIn(wire.NewTxIn(&op1, nil, nil))
			prevs[op1] = &wire.TxOut{Value: 1_000, PkScript: writerScript}
		}
		for _, o := range outs {
			tx.AddTxOut(o)
		}
		bSig, err := schnorr.Sign(bSigner, fixDigest(d.expiry, d.cents, d.sampleTime))
		if err != nil {
			t.Fatalf("backup oracle sign: %v", err)
		}
		// Witness stack order: reverse of function parameter order
		// (price, time, nonce, intentExpiry, diaKey, sig, backupIdx, backupSig)
		wit := wire.TxWitness{
			bSig.Serialize(),
			int64Bytes(backupIdx),
			diaSig,
			int64Bytes(d.diaKey),
			int64Bytes(d.intentExpiry),
			scriptNumBytes(mustBigInt(d.nonce)),
			int64Bytes(d.sampleTime),
			scriptNumBytes(price),
		}
		return execArkadeLeaf(t, v, "settleDiaBackup", "settleDiaBackup", emulator.PubKey(), tx, 0, &mockPrevOuts{outputs: prevs}, wit)
	}

	// =========================================================================
	// 1. Kind 7: BTC-settled capped call on full 1x collateral
	// =========================================================================
	// 1a. Mid-band (K=$30k, L=$80k, st=$58,728.26): identical to uncapped kind 0
	v7Mid := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 3_000_000, 8_000_000, oneBtc, deepPrem, d1.expiry, testV4VoidAfter,
	), keys)
	ph7Mid := (oneBtc * (d1.cents - 3_000_000)) / d1.cents
	if err := runPrimarySettle(v7Mid, oneBtc, []*wire.TxOut{
		{Value: ph7Mid, PkScript: holderScript},
		{Value: oneBtc - ph7Mid, PkScript: writerScript},
	}, d1, p1, sig1, oracle, false); err != nil {
		t.Fatalf("kind 7 mid-band primary settle should succeed: %v", err)
	}
	// Short-paying holder by 1 sat must fail
	if err := runPrimarySettle(v7Mid, oneBtc, []*wire.TxOut{
		{Value: ph7Mid - 1, PkScript: holderScript},
		{Value: oneBtc - ph7Mid + 1, PkScript: writerScript},
	}, d1, p1, sig1, oracle, false); err == nil {
		t.Fatal("kind 7 short holder payout must fail")
	}
	// Short-paying writer by 1 sat must fail
	if err := runPrimarySettle(v7Mid, oneBtc, []*wire.TxOut{
		{Value: ph7Mid + 1, PkScript: holderScript},
		{Value: oneBtc - ph7Mid - 1, PkScript: writerScript},
	}, d1, p1, sig1, oracle, false); err == nil {
		t.Fatal("kind 7 short writer payout must fail")
	}

	// 1b. Above cap (K=$25k, L=$50k, st=$58,728.26 > L): holder gets exact flat USD = Q * (L - K)
	v7Cap := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, d1.expiry, testV4VoidAfter,
	), keys)
	ph7Cap := (oneBtc * (5_000_000 - 2_500_000)) / d1.cents // 42_568_943 sats ($25,000 flat USD)
	uncappedPh := (oneBtc * (d1.cents - 2_500_000)) / d1.cents
	if ph7Cap >= uncappedPh || ph7Cap >= oneBtc {
		t.Fatalf("kind 7 above-cap payout sanity check failed: capped=%d uncapped=%d", ph7Cap, uncappedPh)
	}
	if err := runPrimarySettle(v7Cap, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, oracle, false); err != nil {
		t.Fatalf("kind 7 above-cap settle should succeed: %v", err)
	}
	// Paying uncapped kind-0 amount shorts writer and must fail
	if err := runPrimarySettle(v7Cap, oneBtc, []*wire.TxOut{
		{Value: uncappedPh, PkScript: holderScript},
		{Value: oneBtc - uncappedPh, PkScript: writerScript},
	}, d1, p1, sig1, oracle, false); err == nil {
		t.Fatal("kind 7 above-cap paying uncapped amount must fail")
	}

	// 1c. OTM (K=$65k, L=$90k, st=$58,728.26) -> 100% writer
	v7Otm := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 6_500_000, 9_000_000, oneBtc, 1_500_000, d1.expiry, testV4VoidAfter,
	), keys)
	if err := runPrimarySettle(v7Otm, oneBtc, []*wire.TxOut{
		{Value: oneBtc, PkScript: writerScript},
	}, d1, p1, sig1, oracle, false); err != nil {
		t.Fatalf("kind 7 OTM should pay 100%% writer: %v", err)
	}

	// 1d. Q_MAX (10 BTC) overflow safety on kind 7
	v7Max := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, tenBtc, 500_000_000, d1.expiry, testV4VoidAfter,
	), keys)
	ph7Max := (tenBtc * (5_000_000 - 2_500_000)) / d1.cents
	if err := runPrimarySettle(v7Max, tenBtc, []*wire.TxOut{
		{Value: ph7Max, PkScript: holderScript},
		{Value: tenBtc - ph7Max, PkScript: writerScript},
	}, d1, p1, sig1, oracle, false); err != nil {
		t.Fatalf("kind 7 Q_MAX settle should succeed without overflow: %v", err)
	}

	// 1e. Invalid kind 7 limit (limit <= strike)
	v7BadLimit := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 5_000_000, 5_000_000, oneBtc, deepPrem, d1.expiry, testV4VoidAfter,
	), keys)
	if err := runPrimarySettle(v7BadLimit, oneBtc, []*wire.TxOut{{Value: oneBtc, PkScript: writerScript}}, d1, p1, sig1, oracle, false); err == nil {
		t.Fatal("kind 7 with limit == strike must fail")
	}

	// =========================================================================
	// 2. Tier 1 settleDiaBackup (expiry + 6h, DIA EIP-712 + oracleB / oracleC)
	// =========================================================================
	// 2a. backupIdx=0 (oracleB) with real DIA secondary key (d1, diaKey=1)
	if err := runDiaBackupSettle(v7Cap, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, 0, oracleB, false); err != nil {
		t.Fatalf("settleDiaBackup with oracleB (idx=0) should succeed: %v", err)
	}

	// 2b. backupIdx=1 (oracleC) with real DIA primary key (d0, diaKey=0)
	v7CapD0 := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, d0.expiry, testV4VoidAfter,
	), keys)
	ph7CapD0 := (oneBtc * (5_000_000 - 2_500_000)) / d0.cents
	if err := runDiaBackupSettle(v7CapD0, oneBtc, []*wire.TxOut{
		{Value: ph7CapD0, PkScript: holderScript},
		{Value: oneBtc - ph7CapD0, PkScript: writerScript},
	}, d0, p0, sig0, 1, oracleC, false); err != nil {
		t.Fatalf("settleDiaBackup with oracleC (idx=1, primary DIA key) should succeed: %v", err)
	}

	// 2c. Negative cases on settleDiaBackup
	// Wrong signer for idx=0 (oracleC or primary oracle or stranger)
	if err := runDiaBackupSettle(v7Cap, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, 0, oracleC, false); err == nil {
		t.Fatal("settleDiaBackup idx=0 signed by oracleC must fail")
	}
	if err := runDiaBackupSettle(v7Cap, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, 0, oracle, false); err == nil {
		t.Fatal("settleDiaBackup idx=0 signed by primary oraclePk must fail")
	}
	if err := runDiaBackupSettle(v7Cap, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, 2, oracleB, false); err == nil {
		t.Fatal("settleDiaBackup out-of-range backupIdx=2 must fail")
	}
	// Tampered DIA signature with valid oracleB sig MUST fail (backup keys cannot fabricate a price!)
	badDiaSig := append([]byte(nil), sig1...)
	badDiaSig[0] ^= 0xff
	if err := runDiaBackupSettle(v7Cap, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, badDiaSig, 0, oracleB, false); err == nil {
		t.Fatal("settleDiaBackup with tampered DIA signature must fail")
	}
	// Too early (expiry + 6h not reached yet)
	now := time.Now().Unix()
	recentExp := (now - 3600) - ((now - 3600) % 300) // 1 hour ago (< 6h FALLBACK_DIA_DELAY)
	v7EarlyBackup := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, recentExp, testV4VoidAfter,
	), keys)
	dRecent := d1
	dRecent.expiry = recentExp
	if err := runDiaBackupSettle(v7EarlyBackup, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, dRecent, p1, sig1, 0, oracleB, false); err == nil {
		t.Fatal("settleDiaBackup before expiry + 6h must fail")
	}
	// Extra input on settleDiaBackup must fail
	if err := runDiaBackupSettle(v7Cap, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, 0, oracleB, true); err == nil {
		t.Fatal("settleDiaBackup with extra input must fail")
	}
	// Distinct & non-party oracle guards
	v7DupOracle := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracle.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, d1.expiry, testV4VoidAfter,
	), keys)
	if err := runDiaBackupSettle(v7DupOracle, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, 0, oracle, false); err == nil {
		t.Fatal("settleDiaBackup with oracleB == oraclePk must fail")
	}
	v7PartyOracle := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), writer.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, d1.expiry, testV4VoidAfter,
	), keys)
	if err := runPrimarySettle(v7PartyOracle, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, writer, false); err == nil {
		t.Fatal("primary settle with oraclePk == writerPk must fail")
	}
	v7PartyBackup := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), writer.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, d1.expiry, testV4VoidAfter,
	), keys)
	if err := runDiaBackupSettle(v7PartyBackup, oneBtc, []*wire.TxOut{
		{Value: ph7Cap, PkScript: holderScript},
		{Value: oneBtc - ph7Cap, PkScript: writerScript},
	}, d1, p1, sig1, 0, writer, false); err == nil {
		t.Fatal("settleDiaBackup with oracleB == writerPk must fail")
	}

	// =========================================================================
	// 3. Enforced MIN_VOID_AFTER >= 7 days on refund()
	// =========================================================================
	runRefund := func(v compiledContract, outs []*wire.TxOut) error {
		op := dummyOutPoint(94, 0)
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&op, nil, nil))
		for _, o := range outs {
			tx.AddTxOut(o)
		}
		prevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{op: {Value: oneBtc, PkScript: v.pkScript}}}
		return execArkadeLeaf(t, v, "refund", "refund", emulator.PubKey(), tx, 0, prevs, nil)
	}

	// 3a. 24h voidAfter MUST FAIL even after 2 days have passed (closes 24h void hole in script!)
	twoDaysAgo := (now - 2*86_400) - ((now - 2*86_400) % 300)
	v4ShortVoid := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, twoDaysAgo, 86_400,
	), keys)
	if err := runRefund(v4ShortVoid, []*wire.TxOut{
		{Value: deepPrem, PkScript: holderScript},
		{Value: oneBtc - deepPrem, PkScript: writerScript},
	}); err == nil {
		t.Fatal("OptionVaultV4 refund with 24h voidAfter (< 7d) must fail")
	}

	// 3b. 7d voidAfter called at day 6 MUST FAIL
	sixDaysAgo := (now - 6*86_400) - ((now - 6*86_400) % 300)
	v4EarlyVoid := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, sixDaysAgo, testV4VoidAfter,
	), keys)
	if err := runRefund(v4EarlyVoid, []*wire.TxOut{
		{Value: deepPrem, PkScript: holderScript},
		{Value: oneBtc - deepPrem, PkScript: writerScript},
	}); err == nil {
		t.Fatal("OptionVaultV4 refund before expiry + 7d must fail")
	}

	// 3c. 7d voidAfter called at day 8 SUCCEEDS, and short-paying either side fails
	eightDaysAgo := (now - 8*86_400) - ((now - 8*86_400) % 300)
	v4ValidVoid := compileArtifact(t, artV4, optionVaultV4Args(
		7, writer.PubKey(), holder.PubKey(), oracle.PubKey(), oracleB.PubKey(), oracleC.PubKey(), backup.PubKey(),
		writerScript, holderScript, 2_500_000, 5_000_000, oneBtc, deepPrem, eightDaysAgo, testV4VoidAfter,
	), keys)
	if err := runRefund(v4ValidVoid, []*wire.TxOut{
		{Value: deepPrem, PkScript: holderScript},
		{Value: oneBtc - deepPrem, PkScript: writerScript},
	}); err != nil {
		t.Fatalf("OptionVaultV4 refund after expiry + 7d should succeed: %v", err)
	}
	if err := runRefund(v4ValidVoid, []*wire.TxOut{
		{Value: deepPrem - 1, PkScript: holderScript},
		{Value: oneBtc - deepPrem + 1, PkScript: writerScript},
	}); err == nil {
		t.Fatal("OptionVaultV4 refund shorting holder premium must fail")
	}

	// =========================================================================
	// 4. Preserved V3 features on V4: close (with packet 33), reboard, L1 exits
	// =========================================================================
	// 4a. Cooperative close with packet(33) deadline
	opC := dummyOutPoint(95, 0)
	prevC := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{opC: {Value: oneBtc, PkScript: v7Cap.pkScript}}}
	closeLeaf := txscript.NewTapLeaf(txscript.BaseLeafVersion, v7Cap.leafScripts["close"])
	runClose := func(pkt33 []byte, signerA, signerB *btcec.PrivateKey) error {
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&opC, nil, nil))
		tx.AddTxOut(wire.NewTxOut(60_000_000, holderScript))
		tx.AddTxOut(wire.NewTxOut(40_000_000, writerScript))
		if pkt33 != nil {
			tx.AddTxOut(makeCloseDeadlineTxOut(t, pkt33))
		}
		sh, err := arkade.CalcArkadeScriptSignatureHash(txscript.NewTxSigHashes(tx, prevC), txscript.SigHashDefault, tx, 0, prevC, closeLeaf)
		if err != nil {
			t.Fatalf("close sighash: %v", err)
		}
		sA, _ := schnorr.Sign(signerA, sh)
		sB, _ := schnorr.Sign(signerB, sh)
		return execArkadeLeaf(t, v7Cap, "close", "close", emulator.PubKey(), tx, 0, prevC, wire.TxWitness{sB.Serialize(), sA.Serialize()})
	}
	fut := make([]byte, 8)
	binary.LittleEndian.PutUint64(fut, uint64(now+600))
	if err := runClose(fut, writer, holder); err != nil {
		t.Fatalf("V4 close with valid future packet(33) should succeed: %v", err)
	}
	past := make([]byte, 8)
	binary.LittleEndian.PutUint64(past, uint64(now-60))
	if err := runClose(past, writer, holder); err == nil {
		t.Fatal("V4 close with expired packet(33) must fail")
	}
	if err := runClose(nil, writer, stranger); err == nil {
		t.Fatal("V4 close with wrong holder sig must fail")
	}

	// 4b. Permissionless batch reboard (preserves script & value; rejects tampered script/value)
	opR0 := dummyOutPoint(96, 0)
	opR1 := dummyOutPoint(97, 0)
	proofTx := wire.NewMsgTx(2)
	proofTx.AddTxIn(wire.NewTxIn(&opR0, nil, nil))
	proofTx.AddTxIn(wire.NewTxIn(&opR1, nil, nil))
	proofTx.AddTxOut(wire.NewTxOut(oneBtc, v7Cap.pkScript))
	prevR := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opR0: {Value: 0, PkScript: writerScript},
			opR1: {Value: oneBtc, PkScript: v7Cap.pkScript},
		},
	}
	if err := execArkadeLeaf(t, v7Cap, "reboard", "reboard", emulator.PubKey(), proofTx, 1, prevR, nil,
		arkade.WithIntentMessage(`{"type":"register","onchain_output_indexes":[]}`),
	); err != nil {
		t.Fatalf("V4 reboard should succeed: %v", err)
	}
	badReb := proofTx.Copy()
	badReb.TxOut[0].PkScript = writerScript
	if err := execArkadeLeaf(t, v7Cap, "reboard", "reboard", emulator.PubKey(), badReb, 1, prevR, nil,
		arkade.WithIntentMessage(`{"type":"register","onchain_output_indexes":[]}`),
	); err == nil {
		t.Fatal("V4 reboard redirecting vault script must fail")
	}

	// 4c. Real Bitcoin L1 Tapscript validation for unilateral 2-of-2 exit
	opL1 := dummyOutPoint(98, 0)
	txL1Early := wire.NewMsgTx(2)
	txL1Early.AddTxIn(&wire.TxIn{PreviousOutPoint: opL1, Sequence: uint32(exitSequence(testFinalExitDelay - 512))})
	txL1Early.AddTxOut(wire.NewTxOut(oneBtc, writerScript))
	if err := runL1TapscriptLeaf(t, v7Cap.leafScripts["unilateral"], txL1Early, &wire.TxOut{Value: oneBtc}, []*btcec.PrivateKey{holder, writer}); err == nil {
		t.Fatal("V4 L1 unilateral exit before finalExitDelay must fail")
	}
	txL1Ok := wire.NewMsgTx(2)
	txL1Ok.AddTxIn(&wire.TxIn{PreviousOutPoint: opL1, Sequence: uint32(exitSequence(testFinalExitDelay))})
	txL1Ok.AddTxOut(wire.NewTxOut(oneBtc, writerScript))
	if err := runL1TapscriptLeaf(t, v7Cap.leafScripts["unilateral"], txL1Ok, &wire.TxOut{Value: oneBtc}, []*btcec.PrivateKey{holder, writer}); err != nil {
		t.Fatalf("V4 L1 unilateral exit at finalExitDelay should succeed: %v", err)
	}

	// Assert Go/TS OptionVaultV4 Taproot pkScript parity (verified against TS contracts/index.test.ts)
	const wantTsVaultV4PkScript = "5120e803ee2822dcf491d0cea7d6257b769bb03b55ac7d20169eef80f4e64934a5a7"
	if got := hex.EncodeToString(v7Cap.pkScript); got != wantTsVaultV4PkScript {
		t.Fatalf("Go/TS OptionVaultV4 pkScript parity mismatch:\n  go=%s\n  ts=%s", got, wantTsVaultV4PkScript)
	}
}
