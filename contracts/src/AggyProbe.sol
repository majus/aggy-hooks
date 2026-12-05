// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {IV4Quoter} from "v4-periphery/src/interfaces/IV4Quoter.sol";

interface IERC20Like {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title AggyProbe
/// @notice Quotes a swap with V4Quoter and performs the same swap for real in ONE transaction,
///         so both see the same pool state. It holds the probe currencies itself, so the
///         probe wallet gives no approvals. It never pays more than `amountIn` of the input
///         currency and never forwards more than `swapGasLimit` gas to the swap.
contract AggyProbe is IUnlockCallback {
    IPoolManager public immutable poolManager;
    IV4Quoter public immutable quoter;
    address public immutable owner;

    /// @dev Gas margin kept for the code after the swap (settle, take, event, revert-data copy).
    uint256 internal constant GAS_RESERVE = 100_000;

    error NotOwner();
    error NotPoolManager();
    error NotSelf();
    error InputExceeded(uint256 owed, uint256 max);
    error UnexpectedDelta();
    error InsufficientGas();
    error TransferFailed();

    event QuoteFailed();
    event Probed(uint256 quotedOut, uint256 realizedIn, uint256 realizedOut, uint256 swapGasUsed);
    event SwapReverted(uint256 quotedOut, bytes revertData, uint256 swapGasUsed);

    struct SwapCall {
        PoolKey key;
        bool zeroForOne;
        uint128 amountIn;
        bytes hookData;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IPoolManager _poolManager, IV4Quoter _quoter, address _owner) {
        poolManager = _poolManager;
        quoter = _quoter;
        owner = _owner;
    }

    receive() external payable {}

    /// @notice Quote, then swap exact input for real. Emits exactly one of
    ///         QuoteFailed, Probed or SwapReverted.
    function probe(PoolKey calldata key, bool zeroForOne, uint128 amountIn, bytes calldata hookData, uint256 swapGasLimit)
        external
        onlyOwner
    {
        // 63/64 rule: make sure the swap really gets `swapGasLimit`, otherwise a failure
        // could be misread as the hook running out of gas.
        if (gasleft() < (swapGasLimit * 64) / 63 + GAS_RESERVE) revert InsufficientGas();

        uint256 quotedOut;
        try quoter.quoteExactInputSingle(
            IV4Quoter.QuoteExactSingleParams({
                poolKey: key, zeroForOne: zeroForOne, exactAmount: amountIn, hookData: hookData
            })
        ) returns (
            uint256 out, uint256
        ) {
            quotedOut = out;
        } catch {}

        if (quotedOut == 0) {
            emit QuoteFailed();
            return;
        }

        uint256 gasBefore = gasleft();
        try this.executeSwap{gas: swapGasLimit}(SwapCall(key, zeroForOne, amountIn, hookData)) returns (
            uint256 realizedIn, uint256 realizedOut
        ) {
            emit Probed(quotedOut, realizedIn, realizedOut, gasBefore - gasleft());
        } catch (bytes memory reason) {
            emit SwapReverted(quotedOut, reason, gasBefore - gasleft());
        }
    }

    /// @dev Self-call so the whole unlock can be wrapped in try/catch with a gas cap.
    function executeSwap(SwapCall calldata c) external returns (uint256 realizedIn, uint256 realizedOut) {
        if (msg.sender != address(this)) revert NotSelf();
        bytes memory res = poolManager.unlock(abi.encode(c));
        (realizedIn, realizedOut) = abi.decode(res, (uint256, uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        SwapCall memory c = abi.decode(data, (SwapCall));

        BalanceDelta delta = poolManager.swap(
            c.key,
            SwapParams({
                zeroForOne: c.zeroForOne,
                amountSpecified: -int256(uint256(c.amountIn)), // negative = exact input
                sqrtPriceLimitX96: c.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            c.hookData
        );

        int256 inDelta = c.zeroForOne ? int256(delta.amount0()) : int256(delta.amount1());
        int256 outDelta = c.zeroForOne ? int256(delta.amount1()) : int256(delta.amount0());
        // Input must be owed (or untouched); output must be received (or untouched).
        if (inDelta > 0 || outDelta < 0) revert UnexpectedDelta();

        uint256 realizedIn = uint256(-inDelta);
        uint256 realizedOut = uint256(outDelta);
        if (realizedIn > c.amountIn) revert InputExceeded(realizedIn, c.amountIn);

        Currency inCur = c.zeroForOne ? c.key.currency0 : c.key.currency1;
        Currency outCur = c.zeroForOne ? c.key.currency1 : c.key.currency0;

        if (realizedIn > 0) _settle(inCur, realizedIn);
        if (realizedOut > 0) poolManager.take(outCur, address(this), realizedOut);

        return abi.encode(realizedIn, realizedOut);
    }

    function _settle(Currency cur, uint256 amount) internal {
        if (Currency.unwrap(cur) == address(0)) {
            poolManager.settle{value: amount}();
        } else {
            poolManager.sync(cur);
            if (!IERC20Like(Currency.unwrap(cur)).transfer(address(poolManager), amount)) revert TransferFailed();
            poolManager.settle();
        }
    }

    /// @notice Only the owner (probe wallet) can pull funds out. `token == address(0)` is native.
    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        if (token == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else if (!IERC20Like(token).transfer(to, amount)) {
            revert TransferFailed();
        }
    }
}
