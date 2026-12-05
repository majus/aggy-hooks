import { DurableObject } from 'cloudflare:workers';
import { encodeFunctionData, parseEventLogs, toFunctionSelector } from 'viem';
import { CHAIN_MAP } from '../chains.js';
import { erc20Abi, probeAbi, quoterAbi } from '../abi.js';
import { probeWallet, publicClient } from '../chain-client.js';
import { loadConfig } from '../config.js';
import { settleRequest } from './credits.js';
import { deviationBps, revertReason, verdictFor } from './verdict.js';

const INPUT_EXCEEDED_SELECTOR = toFunctionSelector('InputExceeded(uint256,uint256)').toLowerCase();
const RECEIPT_WAIT_MS = 25_000;
const MAX_REPLACEMENTS = 3;
const MAX_JOB_ATTEMPTS = 3;
const NATIVE = '0x0000000000000000000000000000000000000000';

/** The probe wallet or probe contract lacks funds. Stops the request; remaining probes are `not_run`. */
class UnfundedError extends Error {}
/** The quote reverted or returned 0, so no swap is attempted. */
class QuoteFailure extends Error {}

const isRevert = (err) => {
  let found = false;
  err?.walk?.((e) => {
    if (/ContractFunctionRevertedError|ExecutionRevertedError/.test(e?.name ?? '')) found = true;
    return false;
  });
  return found || /execution reverted|revert/i.test(String(err?.shortMessage ?? err?.message ?? ''));
};

/**
 * One instance per chain (addressed by chain slug). It owns the probe wallet's nonce, so probes on a
 * chain run strictly one transaction at a time. Jobs are persisted, then processed from an alarm, so
 * a run completes even if the client disconnects and resumes after eviction (§5.4).
 */
export class ProbeRunner extends DurableObject {
  /** Called by the Worker after credits are reserved. Returns immediately; the alarm does the work. */
  async enqueue(job) {
    await this.ctx.storage.put(`job:${String(Date.now()).padStart(15, '0')}:${job.requestId}`, { ...job, attempts: 0 });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    for (;;) {
      const jobs = await this.ctx.storage.list({ prefix: 'job:', limit: 1 });
      const [key, job] = [...jobs.entries()][0] ?? [];
      if (!key) return;
      try {
        await this.processJob(job);
        await this.ctx.storage.delete(key);
      } catch (err) {
        job.attempts += 1;
        console.error(JSON.stringify({ level: 'error', msg: 'probe_job_failed', probe_request_id: job.requestId, attempt: job.attempts, error: String(err?.message ?? err) }));
        if (job.attempts >= MAX_JOB_ATTEMPTS) {
          await this.finish(job, 'upstream_unavailable');
          await this.ctx.storage.delete(key);
        } else {
          await this.ctx.storage.put(key, job);
          await this.ctx.storage.setAlarm(Date.now() + 2_000 * job.attempts);
          return;
        }
      }
    }
  }

  async processJob(job) {
    const env = this.env;
    const chain = CHAIN_MAP[job.chain];
    const cfg = loadConfig(env);
    let stop = null; // request-level failure code

    for (let position = 0; position < job.sizes.length; position++) {
      const row = await env.DB.prepare('SELECT status FROM probes WHERE probe_request_id = ? AND position = ?').bind(job.requestId, position).first();
      if (row && row.status !== 'pending') continue; // finished before an eviction
      if (stop) {
        await this.record(job, position, { status: 'not_run' });
        continue;
      }
      try {
        await this.record(job, position, await this.runOne(chain, cfg, job, position));
      } catch (err) {
        if (err instanceof QuoteFailure) {
          await this.record(job, position, { status: 'quote_failed' });
          continue;
        }
        stop = err instanceof UnfundedError ? 'probe_wallet_unfunded' : 'upstream_unavailable';
        console.error(JSON.stringify({ level: 'error', msg: 'probe_stopped', probe_request_id: job.requestId, code: stop, error: String(err?.shortMessage ?? err?.message ?? err).replace(/https?:\/\/\S+/g, '<url>') }));
        await this.record(job, position, { status: 'not_run', error: stop });
      }
    }
    await this.finish(job, stop);
  }

  /** Settle credits from what is recorded in D1. If nothing has a result, the request errors and is refunded. */
  async finish(job, stopCode) {
    const counts = await this.env.DB.prepare(
      `SELECT SUM(status IN ('settled','reverted')) AS charged, SUM(status IN ('settled','reverted','quote_failed')) AS results
       FROM probes WHERE probe_request_id = ?`,
    ).bind(job.requestId).first();
    // Probes still pending (job failed repeatedly) become not_run.
    await this.env.DB.prepare("UPDATE probes SET status = 'not_run' WHERE probe_request_id = ? AND status = 'pending'").bind(job.requestId).run();
    await settleRequest(this.env, {
      requestId: job.requestId,
      userId: job.userId,
      probeCredits: job.probeCredits,
      chargedProbes: counts?.charged ?? 0,
      errorCode: (counts?.results ?? 0) === 0 ? (stopCode ?? 'upstream_unavailable') : null,
    });
  }

  async record(job, position, r) {
    await this.env.DB.prepare(
      `UPDATE probes SET status = ?, probe_tx_hash = ?, block = ?, quoted_out = ?, realized_in = ?, realized_out = ?,
         deviation_bps = ?, verdict = ?, swap_gas_used = ?, revert_reason = ?, error = ?
       WHERE probe_request_id = ? AND position = ?`,
    ).bind(
      r.status, r.txHash ?? null, r.block ?? null, r.quotedOut ?? null, r.realizedIn ?? null, r.realizedOut ?? null,
      r.deviation ?? null, r.verdict ?? null, r.swapGasUsed ?? null, r.revertReason ?? null, r.error ?? null,
      job.requestId, position,
    ).run();
  }

  /** Runs one probe size end to end (§5.3). Returns the fields to store. */
  async runOne(chain, cfg, job, position) {
    const client = publicClient(this.env, chain);
    const { account, client: wallet } = probeWallet(this.env, chain);
    const size = BigInt(job.sizes[position]);
    const key = {
      currency0: job.pool.currency0, currency1: job.pool.currency1, fee: job.pool.fee,
      tickSpacing: job.pool.tickSpacing, hooks: job.pool.hooks,
    };
    const inputCurrency = job.zeroForOne ? key.currency0 : key.currency1;
    const inflightKey = `inflight:${job.requestId}:${position}`;
    let inflight = await this.ctx.storage.get(inflightKey);

    let quoteGas = 0n;
    if (!inflight) {
      // 1. Pre-check quote through eth_call. A revert or 0 means no transaction is sent.
      try {
        const sim = await client.simulateContract({
          address: chain.contracts.v4Quoter, abi: quoterAbi, functionName: 'quoteExactInputSingle',
          args: [{ poolKey: key, zeroForOne: job.zeroForOne, exactAmount: size, hookData: job.hookData }],
        });
        if (sim.result[0] === 0n) throw new QuoteFailure('zero quote');
        quoteGas = sim.result[1];
      } catch (err) {
        if (err instanceof QuoteFailure || isRevert(err)) throw new QuoteFailure('quote reverted');
        throw err;
      }

      // Funding checks before spending gas.
      const [walletBalance, held] = await Promise.all([
        client.getBalance({ address: account.address }),
        inputCurrency === NATIVE
          ? client.getBalance({ address: chain.contracts.aggyProbe })
          : client.readContract({ address: inputCurrency, abi: erc20Abi, functionName: 'balanceOf', args: [chain.contracts.aggyProbe] }),
      ]);
      if (walletBalance < chain.minWalletBalance) throw new UnfundedError('probe wallet has no gas');
      if (held < size) throw new UnfundedError('probe contract lacks the input currency');

      // 2. Probe transaction. The quote inside it runs outside the swap's gas cap, so the limit is
      // estimate + PROBE_GAS_LIMIT-sized headroom for the quote and a margin (§5.4).
      const data = encodeFunctionData({
        abi: probeAbi, functionName: 'probe', args: [key, job.zeroForOne, size, job.hookData, BigInt(cfg.probeGasLimit)],
      });
      const estimate = await client.estimateGas({ account: account.address, to: chain.contracts.aggyProbe, data });
      const margin = quoteGas * 2n > 500_000n ? quoteGas * 2n : 500_000n;
      const gas = estimate + margin;
      const fees = await client.estimateFeesPerGas();
      const nonce = await client.getTransactionCount({ address: account.address, blockTag: 'pending' });
      inflight = {
        data, gas: gas.toString(), nonce,
        maxFeePerGas: ((fees.maxFeePerGas * 125n) / 100n).toString(),
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas.toString(),
        hashes: [],
      };
      await this.ctx.storage.put(inflightKey, inflight);
    }

    // Resume if a hash is already mined; otherwise send, and replace with higher fees while stuck.
    let receipt = await this.findReceipt(client, inflight.hashes);
    while (!receipt && inflight.hashes.length <= MAX_REPLACEMENTS) {
      if (inflight.hashes.length > 0) {
        // Same nonce, fees +30% (the node requires at least +12.5%).
        inflight.maxFeePerGas = ((BigInt(inflight.maxFeePerGas) * 130n) / 100n).toString();
        inflight.maxPriorityFeePerGas = ((BigInt(inflight.maxPriorityFeePerGas) * 130n) / 100n + 1n).toString();
      }
      const hash = await wallet.sendTransaction({
        to: chain.contracts.aggyProbe, data: inflight.data, gas: BigInt(inflight.gas), nonce: inflight.nonce,
        maxFeePerGas: BigInt(inflight.maxFeePerGas), maxPriorityFeePerGas: BigInt(inflight.maxPriorityFeePerGas),
      });
      inflight.hashes.push(hash);
      await this.ctx.storage.put(inflightKey, inflight);
      console.log(JSON.stringify({ level: 'info', msg: 'probe_tx_sent', probe_request_id: job.requestId, position, tx_hash: hash, nonce: inflight.nonce }));
      receipt = await this.waitAny(client, inflight.hashes);
    }
    if (!receipt) throw new Error('probe transaction not mined after replacements');
    await this.ctx.storage.delete(inflightKey);

    return this.decode(chain, cfg, size, receipt);
  }

  async findReceipt(client, hashes) {
    for (const hash of hashes) {
      try {
        return await client.getTransactionReceipt({ hash });
      } catch {
        // not mined yet
      }
    }
    return null;
  }

  async waitAny(client, hashes) {
    const deadline = Date.now() + RECEIPT_WAIT_MS;
    while (Date.now() < deadline) {
      const r = await this.findReceipt(client, hashes);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 1_000));
    }
    return null;
  }

  decode(chain, cfg, size, receipt) {
    const base = { txHash: receipt.transactionHash, block: Number(receipt.blockNumber) };
    if (receipt.status !== 'success') throw new Error('probe transaction reverted');
    const logs = parseEventLogs({
      abi: probeAbi, logs: receipt.logs.filter((l) => l.address.toLowerCase() === chain.contracts.aggyProbe.toLowerCase()),
    });
    const ev = logs[0];
    if (!ev) throw new Error('probe transaction emitted no AggyProbe event');
    if (ev.eventName === 'QuoteFailed') return { ...base, status: 'quote_failed' };
    if (ev.eventName === 'SwapReverted') {
      const { quotedOut, revertData, swapGasUsed } = ev.args;
      return {
        ...base, status: 'reverted', verdict: 'reverted', quotedOut: quotedOut.toString(), swapGasUsed: Number(swapGasUsed),
        revertReason: revertReason(revertData, Number(swapGasUsed), cfg.probeGasLimit, INPUT_EXCEEDED_SELECTOR),
      };
    }
    const { quotedOut, realizedIn, realizedOut, swapGasUsed } = ev.args;
    const deviation = deviationBps(quotedOut, realizedIn, realizedOut, size);
    return {
      ...base, status: 'settled', quotedOut: quotedOut.toString(), realizedIn: realizedIn.toString(),
      realizedOut: realizedOut.toString(), deviation, verdict: verdictFor(deviation, cfg.toleranceBps), swapGasUsed: Number(swapGasUsed),
    };
  }
}

