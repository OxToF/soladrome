// SPDX-License-Identifier: BUSL-1.1
// Copyright (C) 2026 Soladrome Labs
//
// # Bankrun fuzz — the floor invariant under random sequences, then a full bank run
//
// The claim under test is the one an outside reviewer attacks first: "a floor reserve is a
// one-way sink, a bank run empties it, the last holders get nothing". The answer is a
// construction, not a balance:
//
//   - every SOLA that can reach `sell_sola` brought 1 USDC into `floor_vault` when it was born
//     (`buy_sola`, `exercise_o_sola`, `flash_arbitrage`);
//   - every USDC lent out of the floor pins one FINANCED hiSOLA behind its debt
//     (`unstake_hi_sola` / `lock_hi_sola` refuse, `borrow_against_locked` lends financed only);
//   - the SOLA minted for the allocations (founder 7M schedule + 500K fee tranche, team 250K,
//     contributor bags, partner bag + retainer) is UNBACKED, sits in `sola_vault` behind a ve
//     lock that never releases it, and must never come out.
//
// The third point is the subtle one, and the reason the checks below are what they are. An
// unbacked SOLA that escaped and was sold would decrement `total_purchased_sola` exactly as a
// backed one does, so `supply − purchased` and the on-chain guard (I-1) both stay perfectly
// self-consistent while the backing is gone — the July 2026 floor-drain defect. The only place
// the escape shows is the ledger: the unfinanced mass held as hiSOLA shrinks (I-7).
//
// Actors: 4 public wallets, the founder, a contributor and a partner, all of which buy, sell,
// stake, unstake, lock, unlock, borrow (both channels), repay, exercise oSOLA, swap on the
// SOLA/USDC pool and flash-arbitrage it, with time moving forward in between. The allocation
// wallets additionally try to claim their oSOLA vesting. The team wallet has no key in a test
// and so cannot act — its 250K is in the books all the same. After EVERY step:
//
//   I-1. floor_vault + total_usdc_borrowed ≥ total_purchased_sola      (the on-chain guard)
//   I-2. supply − total_purchased_sola == UNBACKED, constant after setup (no SOLA from nowhere)
//   I-3. floor_vault ≥ (supply − UNBACKED) − total_usdc_borrowed        (every free SOLA is cash)
//   I-4. Σ debts == total_usdc_borrowed; each debt ≤ min(financed, hiSOLA + locked)
//   I-5. market_reserve ≥ virtual_usdc + virtual_sola − 2N              (the premium is owed)
//   I-6. sola_vault == Σ (hi_sola + amount_locked)                      (the hiSOLA ledger is 1:1)
//   I-7. Σ unfinanced hiSOLA (ledger − financed) == UNBACKED            (allocations stay put)
//
// and no sell of SOLA the seller actually holds is EVER refused. Other refusals are fine — a
// refusal cannot drain.
//
// Then the bank run: time jumps past every non-permanent lock, nobody repays, everyone unlocks
// and unstakes all they are allowed to and sells every SOLA they hold, the LP pulls the pool,
// in random order — under a pause for half the seeds (floor only, 1:1). Every exit must
// succeed. Then the borrowers repay and leave too. What is left must be exactly the allocations'
// unbacked SOLA (locked for life) plus the pool's dead-LP residue, and the floor must hold
// exactly the USDC for that residue: the last holder out is paid like the first.
//
// Seeds: FUZZ_SEEDS="1,2,3" and FUZZ_STEPS=200 override the defaults.

import * as anchor from "@coral-xyz/anchor";
import { BN } from "@coral-xyz/anchor";
import { startAnchor, ProgramTestContext, Clock } from "solana-bankrun";
import { BankrunProvider } from "anchor-bankrun";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AccountLayout,
  MintLayout,
  createInitializeMint2Instruction,
  createAssociatedTokenAccountInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { assert } from "chai";
import * as fs from "fs";

const SEEDS = (process.env.FUZZ_SEEDS ?? "1,2,3,4")
  .split(",")
  .filter((s) => s.trim() !== "")
  .map((s) => Number(s.trim()));
const STEPS = Number(process.env.FUZZ_STEPS ?? 150);
const N_PUBLIC = 4;
const N = BigInt(1_000_000_000_000); // INIT_VIRTUAL_USDC = INIT_VIRTUAL_SOLA, 6 dec
const USDC_PER_ACTOR = BigInt(2_000_000_000_000); // 2M USDC
const OSOLA_PER_PUBLIC = BigInt(40_000_000_000); // 40K oSOLA, out of the ecosystem budget
const DAY = 86_400;
const EPOCH = 7 * DAY;
const TEAM_WALLET = new PublicKey(
  "BVaJbgw3NF7Ng28sHorBnzJrHgvu7S3L5wpdB6923LjA"
);
const FEE_RATE = 30; // 0.30 %
const PROTO_BPS = 2_000; // MIN_PROTOCOL_FEE
const ZERO = BigInt(0);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/// mulberry32 — deterministic, so a failing seed replays exactly.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/// A random fraction of `x`, in base units, biased towards both small and whole amounts.
function part(r: () => number, x: bigint): bigint {
  if (x <= ZERO) return ZERO;
  if (r() < 0.15) return x;
  return (x * BigInt(Math.floor(r() * 1_000_000))) / BigInt(1_000_000);
}

for (const seed of SEEDS) {
  describe(`soladrome — bankrun (floor invariant fuzz, seed ${seed})`, () => {
    let context: ProgramTestContext;
    let program: anchor.Program<any>;
    let payer: Keypair;
    let idlJson: any;

    let usdcMint: PublicKey;
    let statePda: PublicKey;
    let solaM: PublicKey;
    let oSolaM: PublicKey;
    let floorV: PublicKey;
    let marketV: PublicKey;
    let reserveV: PublicKey;
    let solaVault: PublicKey;

    // SOLA/USDC pool — the one `flash_arbitrage` trades against.
    let poolPda: PublicKey;
    let poolLp: PublicKey;
    let mintA: PublicKey;
    let mintB: PublicKey;
    let vaultA: PublicKey;
    let vaultB: PublicKey;
    let solaIsA: boolean;

    const founder = Keypair.generate();
    const contributor = Keypair.generate();
    const partner = Keypair.generate();
    const publics: Keypair[] = [];
    let actors: Keypair[] = [];
    let ledgerWallets: PublicKey[] = []; // every wallet that may hold a position or a ve lock
    const r = rng(seed);
    const counts: Record<
      string,
      { ok: number; refused: Record<string, number> }
    > = {};
    let UNBACKED = ZERO;

    const pda = (seeds: Buffer[]) =>
      PublicKey.findProgramAddressSync(seeds, program.programId)[0];
    const positionOf = (u: PublicKey) =>
      pda([Buffer.from("position"), u.toBuffer()]);
    const velockOf = (u: PublicKey) =>
      pda([Buffer.from("velock"), u.toBuffer()]);
    const ata = (mint: PublicKey, u: PublicKey) =>
      getAssociatedTokenAddressSync(mint, u, true);
    const le8 = (n: number) => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(BigInt(n));
      return b;
    };
    const label = (u: PublicKey) =>
      u.equals(founder.publicKey)
        ? "founder"
        : u.equals(contributor.publicKey)
        ? "contributor"
        : u.equals(partner.publicKey)
        ? "partner"
        : u.equals(TEAM_WALLET)
        ? "team"
        : `user ${u.toBase58().slice(0, 4)}`;

    async function send(ixs: any[], signers: Keypair[] = []) {
      const tx = new Transaction();
      tx.recentBlockhash = context.lastBlockhash;
      tx.feePayer = payer.publicKey;
      ixs.forEach((ix) => tx.add(ix));
      tx.sign(payer, ...signers);
      return context.banksClient.processTransaction(tx);
    }

    async function exists(key: PublicKey) {
      return (await context.banksClient.getAccount(key)) !== null;
    }

    async function bal(account: PublicKey): Promise<bigint> {
      const raw = await context.banksClient.getAccount(account);
      if (!raw) return ZERO;
      return AccountLayout.decode(Buffer.from(raw.data)).amount;
    }

    async function supply(mint: PublicKey): Promise<bigint> {
      const raw = await context.banksClient.getAccount(mint);
      return MintLayout.decode(Buffer.from(raw!.data)).supply;
    }

    async function now(): Promise<number> {
      return Number((await context.banksClient.getClock()).unixTimestamp);
    }

    /// Advance the clock, moving the slot with it (a new slot also means a new blockhash).
    async function forwardSeconds(seconds: number) {
      const target =
        (await context.banksClient.getClock()).unixTimestamp + BigInt(seconds);
      context.warpToSlot((await context.banksClient.getSlot()) + BigInt(1));
      const c = await context.banksClient.getClock();
      context.setClock(
        new Clock(
          c.slot,
          c.epochStartTimestamp,
          c.epoch,
          c.leaderScheduleEpoch,
          target
        )
      );
    }

    async function tick() {
      // A fresh slot per step: the flash-borrow guard wants repay in a later slot than borrow,
      // `exercise_gain` reads the curve as it stood before the slot, and identical transactions
      // in one slot would be rejected as duplicates. The clock keeps its time.
      await forwardSeconds(0);
    }

    async function state() {
      const s: any = await program.account.protocolState.fetch(statePda);
      const b = (x: any) => BigInt(x.toString());
      return {
        borrowed: b(s.totalUsdcBorrowed),
        purchased: b(s.totalPurchasedSola),
        vu: b(s.virtualUsdc),
        vs: b(s.virtualSola),
      };
    }

    async function position(u: PublicKey) {
      const out = {
        hi: ZERO,
        borrowed: ZERO,
        staked: ZERO,
        locked: ZERO,
        permanent: ZERO,
        lockEnd: 0,
      };
      if (await exists(positionOf(u))) {
        const p: any = await program.account.userPosition.fetch(positionOf(u));
        out.hi = BigInt(p.hiSola.toString());
        out.borrowed = BigInt(p.usdcBorrowed.toString());
        out.staked = BigInt(p.stakedAmount.toString());
      }
      if (await exists(velockOf(u))) {
        const l: any = await program.account.veLockPosition.fetch(velockOf(u));
        out.locked = BigInt(l.amountLocked.toString());
        out.permanent = BigInt(l.permanentAmount.toString());
        out.lockEnd = Number(l.lockEndTs.toString());
      }
      return out;
    }

    function errorName(e: any): string {
      const msg = e.toString();
      const decoded = /Error Code: (\w+)/.exec(msg);
      if (decoded) return decoded[1];
      const hex = /custom program error: 0x([0-9a-f]+)/i.exec(msg);
      if (hex) {
        const code = parseInt(hex[1], 16);
        const entry = idlJson.errors.find((x: any) => x.code === code);
        return entry ? entry.name : `code ${code}`;
      }
      return msg.slice(0, 80);
    }

    /// Runs one instruction; returns null on success, the error name on refusal.
    async function attempt(
      op: string,
      fn: () => Promise<any>
    ): Promise<string | null> {
      counts[op] ??= { ok: 0, refused: {} };
      try {
        await fn();
        counts[op].ok++;
        return null;
      } catch (e: any) {
        const name = errorName(e);
        counts[op].refused[name] = (counts[op].refused[name] ?? 0) + 1;
        return name;
      }
    }

    // ── instructions ──────────────────────────────────────────────────────────

    const buy = (u: Keypair, usdc: bigint) =>
      program.methods
        .buySola(new BN(usdc.toString()), new BN(0))
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          solaMint: solaM,
          userUsdc: ata(usdcMint, u.publicKey),
          userSola: ata(solaM, u.publicKey),
          floorVault: floorV,
          marketVault: marketV,
          marketReserve: reserveV,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers(u === payer ? [] : [u])
        .rpc();

    const sell = (u: Keypair, sola: bigint) =>
      program.methods
        .sellSola(new BN(sola.toString()), new BN(0))
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          solaMint: solaM,
          userSola: ata(solaM, u.publicKey),
          floorVault: floorV,
          userUsdc: ata(usdcMint, u.publicKey),
          marketReserve: reserveV,
          marketVault: marketV,
          tokenProgram: TOKEN_PROGRAM_ID,
        } as any)
        .signers(u === payer ? [] : [u])
        .rpc();

    const stake = (u: Keypair, sola: bigint) =>
      program.methods
        .stakeSola(new BN(sola.toString()))
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          solaMint: solaM,
          userSola: ata(solaM, u.publicKey),
          solaVault,
          marketVault: marketV,
          usdcMint,
          userUsdc: ata(usdcMint, u.publicKey),
          userPosition: positionOf(u.publicKey),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([u])
        .rpc();

    const unstake = (u: Keypair, hi: bigint) =>
      program.methods
        .unstakeHiSola(new BN(hi.toString()))
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          solaMint: solaM,
          userSola: ata(solaM, u.publicKey),
          solaVault,
          marketVault: marketV,
          usdcMint,
          userUsdc: ata(usdcMint, u.publicKey),
          userPosition: positionOf(u.publicKey),
          founderHiVesting: pda([Buffer.from("founder_hi_vesting")]),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([u])
        .rpc();

    const lock = (u: Keypair, hi: bigint, secs: number) =>
      program.methods
        .lockHiSola(new BN(hi.toString()), new BN(secs))
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          lockPosition: velockOf(u.publicKey),
          marketVault: marketV,
          userPosition: positionOf(u.publicKey),
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .signers([u])
        .rpc();

    const unlock = (u: Keypair) =>
      program.methods
        .unlockHiSola()
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          lockPosition: velockOf(u.publicKey),
          marketVault: marketV,
          userPosition: positionOf(u.publicKey),
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([u])
        .rpc();

    const borrow = (u: Keypair, usdc: bigint) =>
      program.methods
        .borrowUsdc(new BN(usdc.toString()))
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          floorVault: floorV,
          marketVault: marketV,
          userUsdc: ata(usdcMint, u.publicKey),
          userPosition: positionOf(u.publicKey),
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([u])
        .rpc();

    const borrowLocked = (u: Keypair, usdc: bigint) =>
      program.methods
        .borrowAgainstLocked(new BN(usdc.toString()))
        .accounts({
          partner: u.publicKey,
          protocolState: statePda,
          lockPosition: velockOf(u.publicKey),
          floorVault: floorV,
          marketVault: marketV,
          usdcMint,
          partnerUsdc: ata(usdcMint, u.publicKey),
          partnerPosition: positionOf(u.publicKey),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([u])
        .rpc();

    const repay = (u: Keypair, usdc: bigint) =>
      program.methods
        .repayUsdc(new BN(usdc.toString()))
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          userPosition: positionOf(u.publicKey),
          floorVault: floorV,
          userUsdc: ata(usdcMint, u.publicKey),
          tokenProgram: TOKEN_PROGRAM_ID,
        } as any)
        .signers([u])
        .rpc();

    const exercise = (u: Keypair, o: bigint) =>
      program.methods
        .exerciseOSola(new BN(o.toString()))
        .accounts({
          user: u.publicKey,
          protocolState: statePda,
          solaMint: solaM,
          oSolaMint: oSolaM,
          userOSola: ata(oSolaM, u.publicKey),
          userSola: ata(solaM, u.publicKey),
          floorVault: floorV,
          marketVault: marketV,
          userUsdc: ata(usdcMint, u.publicKey),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([u])
        .rpc();

    const flash = (u: Keypair, o: bigint) =>
      program.methods
        .flashArbitrage(new BN(o.toString()), new BN(0))
        .accounts({
          caller: u.publicKey,
          protocolState: statePda,
          oSolaMint: oSolaM,
          solaMint: solaM,
          callerOSola: ata(oSolaM, u.publicKey),
          callerSola: ata(solaM, u.publicKey),
          callerUsdc: ata(usdcMint, u.publicKey),
          usdcMint,
          pool: poolPda,
          tokenAVault: vaultA,
          tokenBVault: vaultB,
          floorVault: floorV,
          marketVault: marketV,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .signers([u])
        .rpc();

    /// Swap on the SOLA/USDC pool; `solaIn` = sell SOLA into it, else buy SOLA with USDC.
    const swap = (u: Keypair, amount: bigint, solaIn: boolean) => {
      const aToB = solaIn === solaIsA;
      return program.methods
        .ammSwap(new BN(amount.toString()), new BN(0), aToB)
        .accounts({
          user: u.publicKey,
          pool: poolPda,
          tokenAMint: mintA,
          tokenBMint: mintB,
          tokenAVault: vaultA,
          tokenBVault: vaultB,
          userTokenIn: ata(solaIn ? solaM : usdcMint, u.publicKey),
          userTokenOut: ata(solaIn ? usdcMint : solaM, u.publicKey),
          marketVault: marketV,
          protocolState: statePda,
          tokenAProgram: TOKEN_PROGRAM_ID,
          tokenBProgram: TOKEN_PROGRAM_ID,
        } as any)
        .signers([u])
        .rpc();
    };

    const liquidityAccounts = () => ({
      user: payer.publicKey,
      pool: poolPda,
      lpMint: poolLp,
      tokenAMint: mintA,
      tokenBMint: mintB,
      tokenAVault: vaultA,
      tokenBVault: vaultB,
      userTokenA: ata(mintA, payer.publicKey),
      userTokenB: ata(mintB, payer.publicKey),
      userLp: ata(poolLp, payer.publicKey),
      lpUserInfo: pda([
        Buffer.from("lp_user"),
        poolPda.toBuffer(),
        payer.publicKey.toBuffer(),
      ]),
      protocolState: statePda,
      oSolaMint: oSolaM,
      userOSola: ata(oSolaM, payer.publicKey),
      rent: SYSVAR_RENT_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      tokenAProgram: TOKEN_PROGRAM_ID,
      tokenBProgram: TOKEN_PROGRAM_ID,
    });

    const claimFounderOSola = () =>
      program.methods
        .claimFounderVesting()
        .accounts({
          protocolState: statePda,
          founder: founder.publicKey,
          oSolaMint: oSolaM,
          founderVesting: pda([Buffer.from("founder_vesting")]),
          founderOSola: ata(oSolaM, founder.publicKey),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([founder])
        .rpc();

    const claimContributorOSola = () =>
      program.methods
        .claimContributorVesting()
        .accounts({
          contributor: contributor.publicKey,
          protocolState: statePda,
          oSolaMint: oSolaM,
          contributorVesting: pda([
            Buffer.from("contributor"),
            contributor.publicKey.toBuffer(),
          ]),
          contributorOSola: ata(oSolaM, contributor.publicKey),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([contributor])
        .rpc();

    const claimFounderHiSola = () =>
      program.methods
        .claimFounderHiSola()
        .accounts({
          protocolState: statePda,
          founder: founder.publicKey,
          solaMint: solaM,
          solaVault,
          marketVault: marketV,
          lockPosition: velockOf(founder.publicKey),
          founderPosition: positionOf(founder.publicKey),
          founderHiVesting: pda([Buffer.from("founder_hi_vesting")]),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([founder])
        .rpc();

    // ── the invariants ────────────────────────────────────────────────────────

    async function checkInvariants(where: string) {
      const s = await state();
      const floor = await bal(floorV);
      const reserve = await bal(reserveV);
      const vault = await bal(solaVault);
      const solaSupply = await supply(solaM);

      assert.isTrue(
        floor + s.borrowed >= s.purchased,
        `[${where}] I-1 floor ${floor} + borrowed ${s.borrowed} < purchased ${s.purchased}`
      );
      assert.equal(
        (solaSupply - s.purchased).toString(),
        UNBACKED.toString(),
        `[${where}] I-2 supply − purchased moved: SOLA appeared without backing`
      );
      assert.isTrue(
        floor + s.borrowed >= solaSupply - UNBACKED,
        `[${where}] I-3 floor ${floor} < free supply ${
          solaSupply - UNBACKED
        } − borrowed ${s.borrowed}`
      );

      let sumBorrowed = ZERO;
      let ledger = ZERO;
      let unfinanced = ZERO;
      for (const w of ledgerWallets) {
        const p = await position(w);
        const held = p.hi + p.locked;
        const financed = min(p.staked, held);
        sumBorrowed += p.borrowed;
        ledger += held;
        unfinanced += held - financed;
        assert.isTrue(
          p.borrowed <= financed,
          `[${where}] I-4 ${label(w)}: debt ${
            p.borrowed
          } > financed ${financed}`
        );
      }
      assert.equal(
        sumBorrowed.toString(),
        s.borrowed.toString(),
        `[${where}] I-4 Σ debts ≠ total`
      );

      const owed = s.vu + s.vs - BigInt(2) * N;
      assert.isTrue(
        reserve >= owed,
        `[${where}] I-5 market_reserve ${reserve} < premium owed ${owed}`
      );

      assert.equal(
        vault.toString(),
        ledger.toString(),
        `[${where}] I-6 sola_vault ≠ Σ hiSOLA ledger`
      );
      assert.equal(
        unfinanced.toString(),
        UNBACKED.toString(),
        `[${where}] I-7 unfinanced hiSOLA ${unfinanced} ≠ unbacked SOLA ${UNBACKED} — an allocation moved`
      );
    }

    // ── setup ─────────────────────────────────────────────────────────────────

    before(async () => {
      context = await startAnchor(".", [], []);
      const provider = new BankrunProvider(context);
      payer = context.payer;
      idlJson = JSON.parse(
        fs.readFileSync("target/idl/soladrome.json", "utf8")
      );
      program = new anchor.Program(idlJson, provider);

      statePda = pda([Buffer.from("state")]);
      solaM = pda([Buffer.from("sola_mint")]);
      oSolaM = pda([Buffer.from("o_sola_mint")]);
      floorV = pda([Buffer.from("floor_vault")]);
      marketV = pda([Buffer.from("market_vault")]);
      reserveV = pda([Buffer.from("market_reserve")]);
      solaVault = pda([Buffer.from("sola_vault")]);

      const rent = await context.banksClient.getRent();
      const newMint = async () => {
        const kp = Keypair.generate();
        await send(
          [
            SystemProgram.createAccount({
              fromPubkey: payer.publicKey,
              newAccountPubkey: kp.publicKey,
              space: MINT_SIZE,
              lamports: Number(rent.minimumBalance(BigInt(MINT_SIZE))),
              programId: TOKEN_PROGRAM_ID,
            }),
            createInitializeMint2Instruction(
              kp.publicKey,
              6,
              payer.publicKey,
              null
            ),
          ],
          [kp]
        );
        return kp.publicKey;
      };
      usdcMint = await newMint();
      const partnerLpMint = await newMint(); // the LP the partner's retainer is conditioned on

      await program.methods
        .initialize(founder.publicKey)
        .accounts({
          authority: payer.publicKey,
          protocolState: statePda,
          usdcMint,
          solaM,
          hiSolaM: pda([Buffer.from("hi_sola_mint")]),
          oSolaM,
          floorVault: floorV,
          marketVault: marketV,
          solaVault,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .rpc();

      // lp + bribes (partner stream) + exercise (also gates flash_arbitrage) + curve.
      await program.methods
        .setPhaseFlags(true, true, null, true, true, null)
        .accounts({
          authority: payer.publicKey,
          protocolState: statePda,
        } as any)
        .rpc();

      for (let i = 0; i < N_PUBLIC; i++) publics.push(Keypair.generate());
      actors = [...publics, founder, contributor, partner];
      ledgerWallets = [...actors.map((a) => a.publicKey), TEAM_WALLET];

      await send([
        createAssociatedTokenAccountInstruction(
          payer.publicKey,
          ata(usdcMint, payer.publicKey),
          payer.publicKey,
          usdcMint
        ),
        createAssociatedTokenAccountInstruction(
          payer.publicKey,
          ata(oSolaM, payer.publicKey),
          payer.publicKey,
          oSolaM
        ),
        createMintToInstruction(
          usdcMint,
          ata(usdcMint, payer.publicKey),
          payer.publicKey,
          USDC_PER_ACTOR
        ),
      ]);
      for (const u of actors) {
        await send([
          SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: u.publicKey,
            lamports: 10_000_000_000,
          }),
          createAssociatedTokenAccountInstruction(
            payer.publicKey,
            ata(usdcMint, u.publicKey),
            u.publicKey,
            usdcMint
          ),
          createAssociatedTokenAccountInstruction(
            payer.publicKey,
            ata(solaM, u.publicKey),
            u.publicKey,
            solaM
          ),
          createAssociatedTokenAccountInstruction(
            payer.publicKey,
            ata(oSolaM, u.publicKey),
            u.publicKey,
            oSolaM
          ),
          createMintToInstruction(
            usdcMint,
            ata(usdcMint, u.publicKey),
            payer.publicKey,
            USDC_PER_ACTOR
          ),
        ]);
      }
      for (const u of publics) {
        await program.methods
          .distributeOSola(new BN(OSOLA_PER_PUBLIC.toString()))
          .accounts({
            authority: payer.publicKey,
            recipient: u.publicKey,
            protocolState: statePda,
            oSolaMint: oSolaM,
            recipientOSola: ata(oSolaM, u.publicKey),
            tokenProgram: TOKEN_PROGRAM_ID,
            associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          } as any)
          .rpc();
      }

      // ── allocations ─────────────────────────────────────────────────────────
      // Founder: 7M hiSOLA schedule + 5M oSOLA vesting.
      await program.methods
        .mintFounderAllocation()
        .accounts({
          authority: payer.publicKey,
          protocolState: statePda,
          founder: founder.publicKey,
          founderHiVesting: pda([Buffer.from("founder_hi_vesting")]),
          founderVesting: pda([Buffer.from("founder_vesting")]),
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .rpc();

      // Team: 250K hiSOLA, lifetime lock, to a wallet nobody here can sign for.
      await program.methods
        .mintEcosystemAllocation()
        .accounts({
          authority: payer.publicKey,
          protocolState: statePda,
          solaMint: solaM,
          solaVault,
          marketVault: marketV,
          teamWallet: TEAM_WALLET,
          teamLockPosition: velockOf(TEAM_WALLET),
          teamPosition: positionOf(TEAM_WALLET),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .rpc();

      // Contributor: 50K hiSOLA (lifetime lock) + 50K oSOLA.
      const contributorVesting = pda([
        Buffer.from("contributor"),
        contributor.publicKey.toBuffer(),
      ]);
      await program.methods
        .registerContributor(new BN(50_000_000_000), new BN(50_000_000_000))
        .accounts({
          authority: payer.publicKey,
          protocolState: statePda,
          contributorWallet: contributor.publicKey,
          contributorVesting,
          contributorRegistry: pda([Buffer.from("contributor_registry")]),
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .rpc();
      await program.methods
        .claimContributorHiSola()
        .accounts({
          contributor: contributor.publicKey,
          protocolState: statePda,
          solaMint: solaM,
          solaVault,
          marketVault: marketV,
          lockPosition: velockOf(contributor.publicKey),
          contributorPosition: positionOf(contributor.publicKey),
          contributorVesting,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .signers([contributor])
        .rpc();

      // Partner: 10K bag + 1K/epoch retainer over 4 epochs, earned against LP in escrow.
      const partnerAlloc = pda([
        Buffer.from("partner"),
        partner.publicKey.toBuffer(),
      ]);
      const stream = pda([
        Buffer.from("bribe_stream"),
        partner.publicKey.toBuffer(),
      ]);
      const streamVault = pda([
        Buffer.from("stream_tokens"),
        partner.publicKey.toBuffer(),
      ]);
      const bribePool = Keypair.generate().publicKey;
      const LP_THRESHOLD = BigInt(10_000_000);
      await program.methods
        .registerPartner(
          usdcMint,
          partnerLpMint,
          new BN(LP_THRESHOLD.toString()),
          new BN(1_000_000_000),
          new BN(10_000_000_000),
          new BN(EPOCH),
          new BN(4),
          new BN(1)
        )
        .accounts({
          authority: payer.publicKey,
          protocolState: statePda,
          partnerWallet: partner.publicKey,
          partnerAllocation: partnerAlloc,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .rpc();
      await program.methods
        .fundPartnerBribeStream(new BN(4), new BN(100_000_000))
        .accounts({
          partner: partner.publicKey,
          protocolState: statePda,
          partnerAllocation: partnerAlloc,
          poolId: bribePool,
          bribeMint: usdcMint,
          partnerToken: ata(usdcMint, partner.publicKey),
          bribeStream: stream,
          streamVault,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .signers([partner])
        .rpc();
      await program.methods
        .claimPartnerAllocation()
        .accounts({
          partner: partner.publicKey,
          protocolState: statePda,
          solaMint: solaM,
          solaVault,
          marketVault: marketV,
          partnerAllocation: partnerAlloc,
          lockPosition: velockOf(partner.publicKey),
          partnerPosition: positionOf(partner.publicKey),
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .signers([partner])
        .rpc();
      await send([
        createAssociatedTokenAccountInstruction(
          payer.publicKey,
          ata(partnerLpMint, partner.publicKey),
          partner.publicKey,
          partnerLpMint
        ),
        createMintToInstruction(
          partnerLpMint,
          ata(partnerLpMint, partner.publicKey),
          payer.publicKey,
          LP_THRESHOLD
        ),
      ]);
      await program.methods
        .depositPartnerLp(new BN(LP_THRESHOLD.toString()))
        .accounts({
          partner: partner.publicKey,
          protocolState: statePda,
          partnerAllocation: partnerAlloc,
          lpMint: partnerLpMint,
          partnerLpToken: ata(partnerLpMint, partner.publicKey),
          partnerLpVault: pda([
            Buffer.from("partner_lp"),
            partner.publicKey.toBuffer(),
          ]),
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
        } as any)
        .signers([partner])
        .rpc();
      // Two whole epochs of escrowed LP, then the crank credits the retainer for them.
      {
        const pa: any = await program.account.partnerAllocation.fetch(
          partnerAlloc
        );
        const firstFull = Math.ceil(
          Number(pa.lpQualifiedSinceTs.toString()) / EPOCH
        );
        await forwardSeconds((firstFull + 2) * EPOCH + 60 - (await now()));
        const epoch = Math.floor((await now()) / EPOCH);
        await program.methods
          .crankPartnerEpoch(new BN(epoch))
          .accounts({
            caller: payer.publicKey,
            protocolState: statePda,
            partner: partner.publicKey,
            bribeStream: stream,
            partnerAllocation: partnerAlloc,
            streamVault,
            poolId: bribePool,
            rewardMint: usdcMint,
            bribeVault: pda([
              Buffer.from("bribe_vault"),
              bribePool.toBuffer(),
              usdcMint.toBuffer(),
              le8(epoch),
            ]),
            bribeTokenVault: pda([
              Buffer.from("bribe_tokens"),
              bribePool.toBuffer(),
              usdcMint.toBuffer(),
              le8(epoch),
            ]),
            solaMint: solaM,
            solaVault,
            marketVault: marketV,
            lockPosition: velockOf(partner.publicKey),
            partnerPosition: positionOf(partner.publicKey),
            bribeTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
            rent: SYSVAR_RENT_PUBKEY,
          } as any)
          .rpc();
        const pl = await position(partner.publicKey);
        assert.isTrue(
          pl.locked > BigInt(10_000_000_000),
          "the partner retainer must have been credited"
        );
      }

      // Founder past the 6-month cliff: the vested slice lands in the ve lock, then the 500K
      // fee tranche is carved out of what is left.
      await forwardSeconds(181 * DAY);
      await claimFounderHiSola();
      await program.methods
        .creditFounderFeeTranche()
        .accounts({
          authority: payer.publicKey,
          protocolState: statePda,
          founder: founder.publicKey,
          solaMint: solaM,
          solaVault,
          marketVault: marketV,
          lockPosition: velockOf(founder.publicKey),
          founderPosition: positionOf(founder.publicKey),
          founderHiVesting: pda([Buffer.from("founder_hi_vesting")]),
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        } as any)
        .rpc();
      // Past the 12-month oSOLA cliff, so the founder's oSOLA claim is live during the fuzz
      // (capped by what the market has bought — refusals there are expected early on).
      await forwardSeconds(190 * DAY);
      await claimFounderHiSola();

      // ── market: every public wallet buys, the LP seeds the SOLA/USDC pool at 2.00 ──
      for (const u of publics) {
        await buy(
          u,
          BigInt(10_000_000_000) +
            BigInt(Math.floor(r() * 50_000)) * BigInt(1_000_000)
        );
        await tick();
      }
      await buy(payer, BigInt(60_000_000_000));
      await tick();

      solaIsA = Buffer.compare(solaM.toBuffer(), usdcMint.toBuffer()) <= 0;
      [mintA, mintB] = solaIsA ? [solaM, usdcMint] : [usdcMint, solaM];
      poolPda = pda([
        Buffer.from("amm_pool"),
        mintA.toBuffer(),
        mintB.toBuffer(),
      ]);
      poolLp = pda([Buffer.from("lp_mint"), poolPda.toBuffer()]);
      vaultA = pda([Buffer.from("vault_a"), poolPda.toBuffer()]);
      vaultB = pda([Buffer.from("vault_b"), poolPda.toBuffer()]);
      await program.methods
        .createPool(FEE_RATE, PROTO_BPS)
        .accounts({
          creator: payer.publicKey,
          protocolState: statePda,
          tokenAMint: mintA,
          tokenBMint: mintB,
          pool: poolPda,
          lpMint: poolLp,
          tokenAVault: vaultA,
          tokenBVault: vaultB,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          rent: SYSVAR_RENT_PUBKEY,
          tokenAProgram: TOKEN_PROGRAM_ID,
          tokenBProgram: TOKEN_PROGRAM_ID,
        } as any)
        .rpc();
      const seedSola = BigInt(20_000_000_000);
      const seedUsdc = BigInt(40_000_000_000);
      await program.methods
        .addLiquidity(
          new BN((solaIsA ? seedSola : seedUsdc).toString()),
          new BN((solaIsA ? seedUsdc : seedSola).toString()),
          new BN(1)
        )
        .accounts({
          ...liquidityAccounts(),
          lpDeadAta: ata(poolLp, SystemProgram.programId),
          lpDead: SystemProgram.programId,
        } as any)
        .rpc();
      await tick();

      const s = await state();
      UNBACKED = (await supply(solaM)) - s.purchased;
      // Founder slice + 500K fee tranche + team 250K + contributor 50K + partner 10K bag + retainer.
      assert.isTrue(
        UNBACKED > BigInt(800_000_000_000),
        `allocations must be in the books, got ${UNBACKED}`
      );
      console.log(
        `      seed ${seed}: unbacked allocation SOLA in sola_vault ${
          Number(UNBACKED) / 1e6
        }`
      );
      await checkInvariants("setup");
    });

    // ── phase 1: random sequence ──────────────────────────────────────────────

    it(`holds I-1..I-7 after each of ${STEPS} random steps, and never refuses a covered sell`, async () => {
      for (let step = 0; step < STEPS; step++) {
        const u = actors[Math.floor(r() * actors.length)];
        const pos = await position(u.publicKey);
        const sola = await bal(ata(solaM, u.publicKey));
        const usdc = await bal(ata(usdcMint, u.publicKey));
        const o = await bal(ata(oSolaM, u.publicKey));
        const financed = min(pos.staked, pos.hi + pos.locked);
        const roll = r();

        if (roll < 0.14) {
          const amt = part(r, min(usdc, BigInt(60_000_000_000)));
          if (amt > ZERO) await attempt("buy", () => buy(u, amt));
        } else if (roll < 0.27) {
          const amt = part(r, sola);
          if (amt > ZERO) {
            const refused = await attempt("sell", () => sell(u, amt));
            // The heart of it: a seller who holds the SOLA is never turned away, for any reason.
            assert.isNull(
              refused,
              `step ${step}: ${label(
                u.publicKey
              )} sold ${amt} held SOLA, refused (${refused})`
            );
          }
        } else if (roll < 0.36) {
          const amt = part(r, sola);
          if (amt > ZERO) await attempt("stake", () => stake(u, amt));
        } else if (roll < 0.44) {
          // NOT clamped to hi − debt: the over-unstake refusal is part of what is exercised.
          const amt = part(r, pos.hi + BigInt(1));
          await attempt("unstake", () => unstake(u, amt));
        } else if (roll < 0.51) {
          const amt = part(r, pos.hi);
          const secs = r() < 0.7 ? EPOCH : EPOCH * (2 + Math.floor(r() * 3));
          if (amt > ZERO) await attempt("lock", () => lock(u, amt, secs));
        } else if (roll < 0.56) {
          // A wallet with nothing releasable (founder, permanent-only allocations) still tries now and
          // then; otherwise the step lets time pass, so locks do come due within the run.
          if (pos.locked > pos.permanent || r() < 0.25)
            await attempt("unlock", () => unlock(u));
          else
            await attempt("wait", () =>
              forwardSeconds(Math.floor(r() * 10 * DAY))
            );
        } else if (roll < 0.64) {
          // Mostly within the cap; one in five deliberately past it.
          const cap = min(pos.staked, pos.hi) - pos.borrowed;
          const room = cap > ZERO ? cap : ZERO;
          const amt =
            r() < 0.2 ? room + BigInt(1) + part(r, room) : part(r, room);
          if (amt > ZERO) await attempt("borrow", () => borrow(u, amt));
        } else if (roll < 0.72) {
          // Probed against the WHOLE lock, unfinanced part included, so the allocations try too.
          const cap = financed > pos.borrowed ? financed - pos.borrowed : ZERO;
          const amt =
            r() < 0.3 ? part(r, pos.locked) + BigInt(1) : part(r, cap);
          if (amt > ZERO)
            await attempt("borrow_locked", () => borrowLocked(u, amt));
        } else if (roll < 0.77) {
          const amt = part(r, pos.borrowed);
          if (amt > ZERO) await attempt("repay", () => repay(u, amt));
        } else if (roll < 0.83) {
          const amt = part(r, o);
          if (amt > ZERO) await attempt("exercise", () => exercise(u, amt));
        } else if (roll < 0.88) {
          const amt = part(r, o);
          if (amt > ZERO) await attempt("flash_arb", () => flash(u, amt));
        } else if (roll < 0.93) {
          // Mostly buys on the pool (lifts it, making room for the arb); sometimes a sale,
          // which the floor guard refuses below 1.00.
          const solaIn = r() < 0.3;
          const amt = part(
            r,
            solaIn ? sola : min(usdc, BigInt(30_000_000_000))
          );
          if (amt > ZERO)
            await attempt(solaIn ? "pool_sell" : "pool_buy", () =>
              swap(u, amt, solaIn)
            );
        } else if (roll < 0.96) {
          if (u === founder) await attempt("founder_osola", claimFounderOSola);
          else if (u === contributor)
            await attempt("contrib_osola", claimContributorOSola);
          else
            await attempt("wait", () =>
              forwardSeconds(Math.floor(r() * 10 * DAY))
            );
        } else {
          await attempt("wait", () =>
            forwardSeconds(Math.floor(r() * 10 * DAY))
          );
        }

        await tick();
        await checkInvariants(`seed ${seed} step ${step}`);
      }

      const s = await state();
      console.log(
        `      seed ${seed}: floor ${
          Number(await bal(floorV)) / 1e6
        } USDC, borrowed ${Number(s.borrowed) / 1e6}, ` +
          `free supply ${
            Number((await supply(solaM)) - UNBACKED) / 1e6
          } SOLA, curve ${(Number(s.vu) / Number(s.vs)).toFixed(3)}`
      );
      for (const [op, c] of Object.entries(counts)) {
        const refused = Object.entries(c.refused)
          .map(([k, v]) => `${k}×${v}`)
          .join(", ");
        console.log(
          `        ${op.padEnd(14)} ok ${c.ok}${
            refused ? ` · refused: ${refused}` : ""
          }`
        );
      }
      assert.isAbove(
        (counts.borrow?.ok ?? 0) + (counts.borrow_locked?.ok ?? 0),
        0,
        "the run never borrowed"
      );
      assert.isAbove(counts.sell?.ok ?? 0, 0, "the run never sold");
    });

    // ── phase 2: bank run ─────────────────────────────────────────────────────

    it(`bank run${
      seed % 2 === 0 ? " under pause" : ""
    }: every holder exits, nobody repays, every exit is paid`, async () => {
      // Five years on: past every lock the fuzz could have taken (4 epochs at most) AND past
      // every allocation's nominal term (208 epochs at most), so what still holds the
      // allocations is permanence and identity, never the clock.
      await forwardSeconds(5 * 365 * DAY);

      // The LP pulls the pool before the panic (remove_liquidity has no pause exemption).
      const lp = await bal(ata(poolLp, payer.publicKey));
      if (lp > ZERO) {
        await program.methods
          .removeLiquidity(new BN(lp.toString()), new BN(0), new BN(0))
          .accounts(liquidityAccounts() as any)
          .rpc();
        await tick();
      }
      const poolResidue = await bal(solaIsA ? vaultA : vaultB);

      if (seed % 2 === 0) {
        await program.methods
          .pause()
          .accounts({
            authority: payer.publicKey,
            protocolState: statePda,
          } as any)
          .rpc();
        await tick();
      }

      const exitAll = async (u: Keypair, where: string) => {
        await attempt("run_unlock", () => unlock(u)); // the founder and the permanent parts refuse
        await tick();
        const p = await position(u.publicKey);
        if (p.hi > p.borrowed) {
          await unstake(u, p.hi - p.borrowed); // must not throw
          await tick();
        }
        const sola = await bal(ata(solaM, u.publicKey));
        if (sola > ZERO) {
          const usdc0 = await bal(ata(usdcMint, u.publicKey));
          await sell(u, sola); // must not throw — this is the claim
          const got = (await bal(ata(usdcMint, u.publicKey))) - usdc0;
          assert.isTrue(
            got >= sola,
            `${label(
              u.publicKey
            )}: an exit of ${sola} SOLA paid ${got}, under the floor`
          );
          await tick();
        }
        await checkInvariants(`seed ${seed} ${where} ${label(u.publicKey)}`);
      };

      const order = [...actors].sort(() => r() - 0.5);
      for (const u of order) await exitAll(u, "run");
      const payerSola = await bal(ata(solaM, payer.publicKey));
      if (payerSola > ZERO) {
        await sell(payer, payerSola);
        await tick();
      }

      // What is left: the allocations (locked for life), the SOLA pinned behind debt, and the
      // pool's dead-LP residue. Nothing else.
      let s = await state();
      assert.equal(
        (await supply(solaM)).toString(),
        (UNBACKED + s.borrowed + poolResidue).toString(),
        "after the run, only unbacked allocations, debt-pinned stake and the pool residue remain"
      );

      // The borrowers come back, repay, and leave too. The last one out is paid like the first.
      for (const u of order) {
        const p = await position(u.publicKey);
        if (p.borrowed === ZERO) continue;
        await repay(u, p.borrowed);
        await tick();
        await exitAll(u, "late");
      }

      s = await state();
      const floor = await bal(floorV);
      assert.equal(s.borrowed.toString(), "0");
      assert.equal(
        (await supply(solaM)).toString(),
        (UNBACKED + poolResidue).toString(),
        "free supply is fully redeemed"
      );
      assert.equal(
        s.purchased.toString(),
        poolResidue.toString(),
        "the only backed SOLA left is the pool residue"
      );
      assert.isTrue(
        floor >= poolResidue,
        `floor ${floor} cannot cover the pool residue ${poolResidue}`
      );
      const ru = counts.run_unlock;
      console.log(
        `        run_unlock     ok ${ru?.ok ?? 0} · refused: ${JSON.stringify(
          ru?.refused ?? {}
        )}`
      );
      console.log(
        `      seed ${seed}: after the last exit — floor ${
          Number(floor) / 1e6
        } USDC for a pool residue of ` +
          `${Number(poolResidue) / 1e6} SOLA; ${
            Number(UNBACKED) / 1e6
          } unbacked SOLA still locked`
      );
    });
  });
}
