import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionResult, zeroAddress, type Address } from 'viem';
import { v4QuoterAbi, v4StateViewAbi } from './abis.js';
import { decodeV4PoolState, quoteV4WithBatch, readV4PoolStatesWithBatch, readV4TicksWithBatch, v4DepthWordPositions, v4PoolStateCalls, type V4BatchTransport } from './batch.js';

const address: Address = '0x0000000000000000000000000000000000000010';
const id = `0x${'11'.repeat(32)}` as const;
const otherId = `0x${'22'.repeat(32)}` as const;
const key = { currency0: zeroAddress, currency1: address, fee: 10000, tickSpacing: 200, hooks: zeroAddress };

describe('multicall host integration', () => {
  it('keeps quote order, direction, zero and malformed/reverted results distinct', async () => {
    const transport: V4BatchTransport = async calls => calls.map((call, i) => {
      const decoded = decodeFunctionData({ abi: v4QuoterAbi, data: call.callData });
      expect(decoded.args?.[0]).toMatchObject({ zeroForOne: i !== 1, hookData: '0x1234', exactAmount: BigInt(i) });
      if (i === 1) return { success: false, returnData: '0x' };
      if (i === 2) return { success: true, returnData: '0x1234' };
      return { success: true, returnData: encodeFunctionResult({ abi: v4QuoterAbi, functionName: 'quoteExactInputSingle', result: [0n, 99n] }) };
    });
    const result = await quoteV4WithBatch(transport, address, key, [0n, 1n, 2n].map(amountIn => ({ currencyIn: amountIn === 1n ? address : zeroAddress, amountIn, hookData: '0x1234' })));
    expect(result[0]).toEqual({ status: 'success', amountOut: 0n, gasEstimate: 99n });
    expect(result.slice(1).every(item => item.status === 'failure')).toBe(true);
  });
  it('bounds multicalls and rejects response count drift', async () => {
    const sizes: number[] = [];
    const transport: V4BatchTransport = async calls => {
      sizes.push(calls.length);
      return calls.map(() => ({ success: false, returnData: '0x' }));
    };
    await quoteV4WithBatch(transport, address, key, Array.from({ length: 513 }, () => ({ currencyIn: address, amountIn: 1n, hookData: '0x' })));
    expect(sizes).toEqual([256, 256, 1]);
    await expect(quoteV4WithBatch(async () => [], address, key, [{ currencyIn: address, amountIn: 1n, hookData: '0x' }])).rejects.toMatchObject({ code: 'RPC_ERROR' });
  });
  it('combines standard pool state calls without changing slot ordering or zero-state probing', async () => {
    const transport: V4BatchTransport = async calls => calls.map(call => {
      expect(call.target).toBe(address);
      const decoded = decodeFunctionData({ abi: v4StateViewAbi, data: call.callData });
      const initialized = decoded.args?.[0] === otherId;
      return { success: true, returnData: decoded.functionName === 'getSlot0'
        ? encodeFunctionResult({ abi: v4StateViewAbi, functionName: 'getSlot0', result: initialized ? [1n << 96n, 7, 0, 500] : [0n, 0, 1000, 10000] })
        : encodeFunctionResult({ abi: v4StateViewAbi, functionName: 'getLiquidity', result: initialized ? 500n : 0n }) };
    });
    expect(await readV4PoolStatesWithBatch(transport, address, [id, otherId])).toEqual([
      { sqrtPriceX96: 0n, tick: 0, protocolFee: 1000, lpFee: 10000, liquidity: 0n },
      { sqrtPriceX96: 1n << 96n, tick: 7, protocolFee: 0, lpFee: 500, liquidity: 500n },
    ]);
    expect(v4PoolStateCalls(address, id).every(call => !call.allowFailure)).toBe(true);
    expect(() => decodeV4PoolState([{ success: false, returnData: '0x' }])).toThrow();
  });
  it('retains full-range boundary ticks and marks incomplete bitmap reads partial', async () => {
    const words = v4DepthWordPositions(800, 200, 2);
    expect(words).toContain(-18); expect(words).toContain(17);
    const result = await readV4TicksWithBatch(async calls => calls.map(call => {
      const decoded = decodeFunctionData({ abi: v4StateViewAbi, data: call.callData });
      if (decoded.functionName === 'getTickBitmap') return { success: decoded.args[1] !== -18, returnData: encodeFunctionResult({ abi: v4StateViewAbi, functionName: 'getTickBitmap', result: 0n }) };
      throw new Error('No initialized ticks should be queried');
    }), address, id, 200, words);
    expect(result).toMatchObject({ ticks: [], failedWords: [-18], partial: true });
  });
  it('marks a scan of every usable word partial only when a word or tick read fails', async () => {
    const scan = (failed: { word?: number; tick?: number } = {}) => readV4TicksWithBatch(async calls => calls.map(call => {
      const decoded = decodeFunctionData({ abi: v4StateViewAbi, data: call.callData });
      if (decoded.functionName === 'getTickBitmap') return { success: decoded.args[1] !== failed.word, returnData: encodeFunctionResult({ abi: v4StateViewAbi, functionName: 'getTickBitmap', result: decoded.args[1] === 0 ? 3n : 0n }) };
      if (decoded.functionName === 'getTickLiquidity') return { success: decoded.args[1] !== failed.tick, returnData: encodeFunctionResult({ abi: v4StateViewAbi, functionName: 'getTickLiquidity', result: [5n, 5n] }) };
      throw new Error('Unexpected call');
    }), address, id, 200, v4DepthWordPositions(800, 200, 400));
    const ticks = [0, 200].map(tick => ({ tick, liquidityGross: 5n, liquidityNet: 5n }));
    expect(await scan()).toEqual({ ticks, failedWords: [], failedTicks: [], partial: false });
    expect(await scan({ word: 3 })).toEqual({ ticks, failedWords: [3], failedTicks: [], partial: true });
    expect(await scan({ tick: 200 })).toEqual({ ticks: ticks.slice(0, 1), failedWords: [], failedTicks: [200], partial: true });
  });
});

it('bounds actual bitmap windows after clipping to usable ticks', () => {
  expect(v4DepthWordPositions(800, 200, 400)).toHaveLength(36);
  expect(() => v4DepthWordPositions(0, 1, 400)).toThrow('at most 257');
  expect(() => v4DepthWordPositions(0, 200, -1)).toThrow('nonnegative');
});
