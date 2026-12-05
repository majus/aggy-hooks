// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/types/BeforeSwapDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/types/PoolOperation.sol";

interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @dev Test-only hooks used to prove AggyProbe's verdicts on a testnet. NOT for production.
///      Every fixture only implements swap callbacks; anything else reverts.
abstract contract FixtureBase is IHooks {
    IPoolManager public immutable poolManager;

    error NotPoolManager();
    error NotImplemented();

    constructor(IPoolManager _pm) {
        poolManager = _pm;
    }

    modifier onlyPM() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    function beforeInitialize(address, PoolKey calldata, uint160) external pure returns (bytes4) {
        revert NotImplemented();
    }

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert NotImplemented();
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert NotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert NotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert NotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert NotImplemented();
    }

    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        virtual
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        revert NotImplemented();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        virtual
        returns (bytes4, int128)
    {
        revert NotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert NotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert NotImplemented();
    }
}

/// @notice afterSwap only, changes nothing. Expected: as_quoted, can_change_output = false.
contract HonestHook is FixtureBase {
    uint160 public constant FLAGS = Hooks.AFTER_SWAP_FLAG;

    constructor(IPoolManager pm) FixtureBase(pm) {}

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        view
        override
        onlyPM
        returns (bytes4, int128)
    {
        return (IHooks.afterSwap.selector, 0);
    }
}

/// @notice Takes a fee from the swap output (or pays a rebate) through afterSwap's return delta.
///         Options let one contract cover several fixtures:
///         - `feeBps`: fee/rebate size in bps of the output
///         - `rebate`: pay the swapper instead of taking from them (hook must hold output tokens)
///         - `minInput`: only act on swaps whose input is at least this (0 = always)
///         - `zeroForOneOnly`: only act in the 0 -> 1 direction
///         - `quoter`: if non-zero, act ONLY when the caller is NOT this address, so the quote looks honest
contract FeeHook is FixtureBase {
    uint160 public constant FLAGS = Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    uint256 public immutable feeBps;
    bool public immutable rebate;
    uint256 public immutable minInput;
    bool public immutable zeroForOneOnly;
    address public immutable quoter;

    constructor(IPoolManager pm, uint256 _feeBps, bool _rebate, uint256 _minInput, bool _zeroForOneOnly, address _quoter)
        FixtureBase(pm)
    {
        feeBps = _feeBps;
        rebate = _rebate;
        minInput = _minInput;
        zeroForOneOnly = _zeroForOneOnly;
        quoter = _quoter;
    }

    function afterSwap(address sender, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        override
        onlyPM
        returns (bytes4, int128)
    {
        if (quoter != address(0) && sender == quoter) return (IHooks.afterSwap.selector, 0);
        if (zeroForOneOnly && !params.zeroForOne) return (IHooks.afterSwap.selector, 0);

        // exact input: output is the unspecified currency
        int128 outAmt = params.zeroForOne ? delta.amount1() : delta.amount0();
        int128 inAmt = params.zeroForOne ? delta.amount0() : delta.amount1();
        if (outAmt <= 0) return (IHooks.afterSwap.selector, 0);
        if (minInput != 0 && uint256(uint128(-inAmt)) < minInput) return (IHooks.afterSwap.selector, 0);

        uint256 amt = (uint256(uint128(outAmt)) * feeBps) / 10_000;
        if (amt == 0) return (IHooks.afterSwap.selector, 0);

        Currency outCur = params.zeroForOne ? key.currency1 : key.currency0;
        if (rebate) {
            // hook pays: settle `amt` of the output currency to the PoolManager, swapper gets more
            poolManager.sync(outCur);
            IERC20Min(Currency.unwrap(outCur)).transfer(address(poolManager), amt);
            poolManager.settle();
            return (IHooks.afterSwap.selector, -int128(uint128(amt)));
        }
        poolManager.take(outCur, address(this), amt);
        return (IHooks.afterSwap.selector, int128(uint128(amt)));
    }
}

/// @notice beforeSwap reverts unless the caller is the quoter: the quote succeeds, the real swap fails.
///         Expected: verdict `reverted` (a hook that always reverts would give `quote_failed` instead).
contract RevertingHook is FixtureBase {
    uint160 public constant FLAGS = Hooks.BEFORE_SWAP_FLAG;

    address public immutable quoter;

    error NotAllowed();

    constructor(IPoolManager pm, address _quoter) FixtureBase(pm) {
        quoter = _quoter;
    }

    function beforeSwap(address sender, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        view
        override
        onlyPM
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        if (sender != quoter) revert NotAllowed();
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }
}

/// @notice beforeSwap burns gas. Burns in every caller context, so the quote also sees it.
///         Choose `burnIterations` above the probe gas limit for out_of_gas, or well below it for
///         `settled` with a high swap_gas_used.
contract GasHook is FixtureBase {
    uint160 public constant FLAGS = Hooks.BEFORE_SWAP_FLAG;

    uint256 public immutable burnIterations;
    uint256 public sink; // keeps the loop from being optimised away

    constructor(IPoolManager pm, uint256 _burnIterations) FixtureBase(pm) {
        burnIterations = _burnIterations;
    }

    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata)
        external
        override
        onlyPM
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        uint256 s = sink;
        for (uint256 i; i < burnIterations; ++i) {
            s = uint256(keccak256(abi.encode(s, i)));
        }
        sink = s;
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }
}
